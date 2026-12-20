#!/usr/bin/env node
/*
Monthly trends of how the user works with agents, from Claude Code and pi session logs, plus the lockin pack's size.

  session-trends.ts [--months N] [--pack <lockin repo>] [--telegram [--remind]]
  session-trends.ts --install [day of month] [hour]   launchd job lockin.session-trends (default day 1, 09:00)
  session-trends.ts --uninstall
  session-trends.ts --selftest

Per month (UTC): prompts per active day, agent hours per day (summed across parallel sessions), P50/P90 minutes from a
prompt to the agent's last message before the next prompt, projects worked on 5+ days, and the pack's Markdown lines
at month end. Subagent work is not counted: Claude Code sidechains are skipped, and pi saves subagent sessions under
sessions/subagents/<parent>/, outside the sessions/*\/*.jsonl glob.
Then a `grind.sh metrics --all` table (gate metrics of grind runs) per project folder with .scratch/*\/issues that a
session worked in during those months, and its workflow trace of the last 31 days (`grind/trace.ts week`: where each
feature's lead time went).
--pack defaults to the repo this script sits in.
--telegram also sends the table through the notify hook's `say` (the user's Telegram bot); --remind adds a line asking
for the prune pass and saves last month's token report (`tokens.ts save`, its path and total in the message); the
monthly launchd job uses both.
*/
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileLines, isDict, isDir } from "../../../hooks/overrides.ts";

const MAX_TURN = 6 * 3600 * 1000; // ms; a gap longer than this is the user away, not the agent working
const LABEL = "lockin.session-trends";
const SCRIPT = fs.realpathSync(process.argv[1]);
const HOME = os.homedir();

type Turn = { start: number; ms: number; proj: string };
type Ev = [t: number, kind: "prompt" | "agent", proj: string];
type Plist = string | number | Plist[] | { [k: string]: Plist };

// Non-hidden entries, as a shell glob `*` sees them.
const visible = (d: string) => {
	try {
		return fs.readdirSync(d).filter((n) => !n.startsWith(".")).sort().map((n) => path.join(d, n));
	} catch {
		return [];
	}
};
/** <root>/*\/*.jsonl, top level only. */
const sessionFiles = (root: string) => visible(root).filter(isDir).flatMap((d) => visible(d).filter((f) => f.endsWith(".jsonl")));
const dirname = (d: string) => { // a parent that ends at "" for a relative path, so a walk up stops
	const head = d.slice(0, d.lastIndexOf("/") + 1);
	return /^\/+$/.test(head) ? head : head.replace(/\/+$/, "");
};
const month = (t: number) => new Date(t).toISOString().slice(0, 7);
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
// Fixed point with ties to even, so a count of 2.5 per day prints 2 as it always has.
const fixed = (x: number, f: number) => (f === 0 && x % 1 === 0.5 ? String(2 * Math.round(x / 2)) : x.toFixed(f));

function plistXml(v: Plist, ind = ""): string {
	const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	if (typeof v === "string") return `${ind}<string>${esc(v)}</string>\n`;
	if (typeof v === "number") return `${ind}<integer>${v}</integer>\n`;
	if (Array.isArray(v)) return `${ind}<array>\n${v.map((x) => plistXml(x, ind + "\t")).join("")}${ind}</array>\n`;
	return `${ind}<dict>\n${Object.keys(v).sort().map((k) => `${ind}\t<key>${esc(k)}</key>\n${plistXml(v[k], ind + "\t")}`).join("")}${ind}</dict>\n`;
}

/** The launchd job that runs this script monthly with --telegram --remind. */
function writePlist(file: string, log: string, dayOfMonth: number, hour: number) {
	const job: Plist = {
		Label: LABEL,
		ProgramArguments: ["/usr/bin/env", "node", SCRIPT, "--telegram", "--remind"],
		StartCalendarInterval: { Day: dayOfMonth, Hour: hour, Minute: 0 },
		EnvironmentVariables: { HOME, PATH: process.env.PATH ?? "/usr/bin:/bin" },
		StandardOutPath: log, StandardErrorPath: log,
	};
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ' +
		'"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n' + plistXml(job) + "</plist>\n");
}

function schedule(install: boolean, dayOfMonth = 1, hour = 9) {
	const plist = path.join(HOME, "Library/LaunchAgents", `${LABEL}.plist`);
	const gui = `gui/${process.getuid!()}`;
	spawnSync("launchctl", ["bootout", gui, plist], { stdio: "ignore" });
	if (!install) {
		fs.rmSync(plist, { force: true });
		console.log(`removed ${LABEL}`);
		return;
	}
	const log = path.join(HOME, ".agents/lockin/maintain/session-trends.log");
	fs.mkdirSync(path.dirname(log), { recursive: true });
	writePlist(plist, log, dayOfMonth, hour);
	if (spawnSync("launchctl", ["bootstrap", gui, plist], { stdio: "inherit" }).status !== 0) {
		console.error(`launchctl bootstrap ${gui} ${plist} failed`);
		process.exit(1);
	}
	console.log(`scheduled ${LABEL}: day ${dayOfMonth} of each month at ${hour}:00 (a missed run fires on wake); log ${log}`);
}

function textOf(c: unknown): string {
	if (typeof c === "string") return c;
	if (Array.isArray(c)) return c.filter((x) => isDict(x) && x.type === "text").map((x) => x.text ?? "").join(" ");
	return "";
}

/** Events in file order -> turns from each prompt to the agent's last message before the next prompt. */
function turnsOf(events: Ev[]): Turn[] {
	const out: Turn[] = [];
	let cur: [number, string] | null = null, last: number | null = null;
	for (const [t, kind, proj] of [...events, [NaN, "prompt", ""] as Ev]) {
		if (kind === "prompt") {
			if (cur && last !== null && last - cur[0] >= 0 && last - cur[0] < MAX_TURN) out.push({ start: cur[0], ms: last - cur[0], proj: cur[1] });
			[cur, last] = [[t, proj], null];
		} else if (cur) last = t;
	}
	return out;
}

function records(f: string): Record<string, any>[] {
	const out = [];
	for (const line of fileLines(f)) {
		try {
			const o = JSON.parse(line);
			if (isDict(o)) out.push(o);
		} catch { /* a torn line */ }
	}
	return out;
}

function claudeTurns(): Turn[] {
	return sessionFiles(path.join(HOME, ".claude/projects")).flatMap((f) => {
		const proj = path.basename(path.dirname(f)), ev: Ev[] = [];
		for (const o of records(f)) {
			if (o.isSidechain || o.isMeta || !("timestamp" in o)) continue;
			if (o.type === "assistant") ev.push([Date.parse(o.timestamp), "agent", proj]);
			else if (o.type === "user") {
				const c = (o.message ?? {}).content;
				if (Array.isArray(c) && c.some((x) => isDict(x) && x.type === "tool_result")) {
					ev.push([Date.parse(o.timestamp), "agent", proj]);
					continue;
				}
				const txt = textOf(c);
				if (txt && !txt.startsWith("<") && !o.isCompactSummary) ev.push([Date.parse(o.timestamp), "prompt", proj]);
			}
		}
		return turnsOf(ev);
	});
}

function piTurns(): Turn[] {
	return sessionFiles(path.join(HOME, ".pi/agent/sessions")).flatMap((f) => {
		const proj = path.basename(path.dirname(f)), ev: Ev[] = [];
		for (const o of records(f)) {
			if (o.type !== "message") continue;
			const role = (o.message ?? {}).role;
			if (role === "user") {
				const txt = textOf(o.message.content);
				if (txt && !txt.startsWith("The conversation history before this point")) ev.push([Date.parse(o.timestamp), "prompt", proj]);
			} else if (role === "assistant" || role === "toolResult") ev.push([Date.parse(o.timestamp), "agent", proj]);
		}
		return turnsOf(ev);
	});
}

const git = (repo: string, ...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 30 }).stdout ?? "";

/** Markdown lines under skills/ and agents/ at the last commit of the month. */
function packLines(repo: string, m: string): string {
	if (!repo) return "";
	const [y, mo] = m.split("-").map(Number);
	const end = `${y + Math.floor(mo / 12)}-${String((mo % 12) + 1).padStart(2, "0")}-01`;
	const rev = git(repo, "rev-list", "-1", `--before=${end}`, "HEAD").trim();
	if (!rev) return "-";
	let n = 0;
	for (const f of git(repo, "ls-tree", "-r", "--name-only", rev, "skills", "agents").split(/\s+/).filter(Boolean)) {
		if (f.endsWith(".md")) n += (git(repo, "show", `${rev}:${f}`).match(/\r\n|\r|\n/g) ?? []).length;
	}
	return String(n);
}

/** Working dirs of the Claude Code and pi sessions written since <since> (epoch ms). */
function sessionCwds(since: number): Set<string> {
	const out = new Set<string>();
	for (const f of [...sessionFiles(path.join(HOME, ".claude/projects")), ...sessionFiles(path.join(HOME, ".pi/agent/sessions"))]) {
		if (fs.statSync(f).mtimeMs < since) continue;
		for (const line of fileLines(f).slice(0, 51)) {
			if (!line.includes('"cwd"')) continue;
			try {
				const o = JSON.parse(line);
				if (isDict(o) && "cwd" in o) {
					out.add(o.cwd);
					break;
				}
			} catch { /* not JSON: keep looking */ }
		}
	}
	return out;
}

/** Project folders holding .scratch/<feature>/issues: a session in a worktree or a child repo counts for its project. */
function grindProjects(cwds: Set<string>): string[] {
	const out = new Set<string>();
	for (let d of cwds) {
		d = d.split("/.worktrees/")[0];
		while (d && d !== HOME && d !== "/") {
			if (visible(path.join(d, ".scratch")).some((f) => fs.existsSync(path.join(f, "issues")))) {
				out.add(d);
				break;
			}
			d = dirname(d);
		}
	}
	return [...out].sort();
}

/** grind.sh metrics --all and the workflow trace of the last 31 days (grind/trace.ts week) per project worked on since
 * the first shown month; empty when there is none. */
function grindMetrics(months: string[]): string {
	if (!months.length) return "";
	const grind = path.join(path.dirname(SCRIPT), "..", "..", "grind", "grind.sh");
	const trace = path.join(path.dirname(grind), "trace.ts");
	const [y, m] = months[0].split("-").map(Number);
	const parts = [];
	for (const proj of grindProjects(sessionCwds(new Date(y, m - 1, 1).getTime()))) {
		const r = spawnSync("bash", [grind, "metrics", "--all", proj], { encoding: "utf8" });
		const out = (r.stdout ?? "").trimEnd();
		if (r.status === 0 && out && !out.split("\n").at(-1)!.startsWith("0 features")) parts.push(`grind metrics: ${proj.replaceAll(HOME, "~")}\n${out}`);
		const tr = spawnSync(process.execPath, [trace, "week", "--project", proj, "--days", "31"], { encoding: "utf8" });
		const tt = (tr.stdout ?? "").trimEnd();
		if (tr.status === 0 && tt && !tt.includes("no feature with grind events")) parts.push(`workflow trace: ${proj.replaceAll(HOME, "~")}\n${tt}`);
	}
	return parts.join("\n\n");
}

function report(months: number, pack: string): string {
	const by = new Map<string, Turn[]>();
	for (const t of [...claudeTurns(), ...piTurns()]) {
		if (!by.has(month(t.start))) by.set(month(t.start), []);
		by.get(month(t.start))!.push(t);
	}
	const rows = ["month    prompts/day  agent-h/day  p50m  p90m  projects5d  pack-lines"];
	const shown = [...by.keys()].sort().slice(-months);
	for (const m of shown) {
		const t = by.get(m)!;
		const days = new Set(t.map((x) => day(x.start))).size;
		const d = t.map((x) => x.ms).sort((a, b) => a - b);
		const q = (p: number) => d[Math.min(d.length - 1, Math.floor(p * d.length))] / 1000 / 60;
		const pdays = new Map<string, Set<string>>();
		for (const x of t) pdays.set(x.proj, (pdays.get(x.proj) ?? new Set()).add(day(x.start)));
		const steady = [...pdays.values()].filter((s) => s.size >= 5).length;
		const hours = d.reduce((a, b) => a + b, 0) / 1000 / 3600 / days;
		rows.push(`${m}  ${fixed(t.length / days, 0).padStart(11)}  ${fixed(hours, 1).padStart(11)}  ${fixed(q(0.5), 1).padStart(4)}  ${fixed(q(0.9), 1).padStart(4)}` +
			`  ${String(steady).padStart(10)}  ${packLines(pack, m).padStart(10)}`);
	}
	const gm = grindMetrics(shown);
	return rows.join("\n") + (gm ? "\n\n" + gm : "");
}

/** The notify hook's `say`, which sends to the user's Telegram bot. */
function say(text: string) {
	const notify = path.join(HOME, ".agents/hooks/notify.ts");
	if (fs.existsSync(notify)) spawnSync(process.execPath, [notify, "say", "session-trends"], { input: text, stdio: ["pipe", "inherit", "inherit"] });
}

function selftest(): number {
	const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-trends-")));
	const home = path.join(t, "home"), pack = path.join(t, "pack"), proj = path.join(t, "proj");
	const jl = (p: string, rows: unknown[]) => {
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, rows.map((r) => JSON.stringify(r) + "\n").join(""));
	};
	const cc = (type: string, ts: string, content: unknown, extra = {}) => ({ type, timestamp: ts, cwd: path.join(t, "elsewhere"), message: { role: type, content }, ...extra });
	const pi = (role: string, ts: string, text: string) => ({ type: "message", timestamp: ts, message: { role, content: [{ type: "text", text }] } });
	const result = [{ type: "tool_result", tool_use_id: "1", content: "ok" }];
	// January, Claude Code: turns of 5 and 30 minutes on Jan 5, 1 minute on Jan 6; a sidechain, a meta line, a command
	// echo and a 7-hour gap add nothing.
	jl(path.join(home, ".claude/projects/-p/a.jsonl"), [
		cc("user", "2026-01-05T10:00:00.000Z", "build it"),
		cc("assistant", "2026-01-05T10:02:00.000Z", []),
		cc("user", "2026-01-05T10:04:00.000Z", result),
		cc("assistant", "2026-01-05T10:05:00.000Z", [], { isSidechain: false }),
		cc("assistant", "2026-01-05T10:50:00.000Z", [], { isSidechain: true }),
		cc("user", "2026-01-05T11:00:00.000Z", [{ type: "text", text: "now test it" }]),
		cc("user", "2026-01-05T11:10:00.000Z", "<command-name>/clear</command-name>"),
		cc("user", "2026-01-05T11:20:00.000Z", "caveat", { isMeta: true }),
		cc("assistant", "2026-01-05T11:30:00.000Z", []),
		cc("user", "2026-01-06T01:00:00.000Z", "ship"),
		cc("assistant", "2026-01-06T01:01:00.000Z", []),
		cc("user", "2026-01-06T02:00:00.000Z", "come back later"),
		cc("assistant", "2026-01-06T09:00:00.000Z", []),
	]);
	// January, pi in a worktree of the grind project: turns of 2 and 1 minutes on Jan 6, a compaction summary that is no
	// prompt; a subagent session stays out.
	jl(path.join(home, ".pi/agent/sessions/--p--/b.jsonl"), [
		{ type: "session", timestamp: "2026-01-06T03:00:00.000Z", cwd: path.join(proj, ".worktrees/app/feat") },
		pi("user", "2026-01-06T03:00:00.000Z", "fix it"),
		pi("assistant", "2026-01-06T03:01:00.000Z", "on it"),
		pi("user", "2026-01-06T03:01:30.000Z", "The conversation history before this point was compacted"),
		pi("toolResult", "2026-01-06T03:02:00.000Z", "ok"),
		pi("user", "2026-01-06T03:05:00.000Z", "and this"),
		pi("assistant", "2026-01-06T03:06:00.000Z", "done"),
	]);
	jl(path.join(home, ".pi/agent/sessions/subagents/parent/c.jsonl"), [pi("user", "2026-01-06T04:00:00.000Z", "brief"), pi("assistant", "2026-01-06T05:00:00.000Z", "done")]);
	// December, before the pack's first commit: one 10-minute turn. February: one 12-minute turn.
	jl(path.join(home, ".pi/agent/sessions/--p--/d.jsonl"), [pi("user", "2025-12-31T23:00:00.000Z", "plan"), pi("assistant", "2025-12-31T23:10:00.000Z", "done"),
		pi("user", "2026-02-02T00:00:00.000Z", "again"), pi("assistant", "2026-02-02T00:12:00.000Z", "done")]);
	// The pack: 3 Markdown lines committed in January, none before.
	const g = (...a: string[]) => spawnSync("git", ["-C", pack, ...a], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@t", GIT_AUTHOR_DATE: "2026-01-20T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-20T00:00:00Z" } });
	fs.mkdirSync(path.join(pack, "skills/x"), { recursive: true });
	fs.writeFileSync(path.join(pack, "skills/x/SKILL.md"), "a\nb\nc\n");
	fs.writeFileSync(path.join(pack, "skills/x/notes.txt"), "not markdown\n");
	g("init", "-q", "-b", "main");
	g("add", ".");
	g("commit", "-qm", "pack");
	// A grind project the sessions worked in, with the 5 tickets grind metrics counts a feature from.
	fs.mkdirSync(path.join(proj, ".scratch/feat/issues"), { recursive: true });
	for (const n of [1, 2, 3, 4, 5]) fs.writeFileSync(path.join(proj, `.scratch/feat/issues/0${n}-a.md`), `# 0${n}: a\n\n**Status:** ready-for-agent\n\n- [ ] it works\n`);
	// a grind event this month, so the workflow trace lists the feature
	fs.mkdirSync(path.join(proj, ".scratch/.wave-review/feat"), { recursive: true });
	fs.writeFileSync(path.join(proj, ".scratch/.wave-review/feat/EVENTS.tsv"), `${new Date(Date.now() - 3600e3).toISOString()}\tset in-progress\t01\t0\t\ts9\n`);

	const r = spawnSync(process.execPath, [SCRIPT, "--months", "3", "--pack", pack], { env: { ...process.env, HOME: home, TRACE_PMSET: "none" }, encoding: "utf8" });
	const got = r.stdout + r.stderr;
	// Dec: before the pack's first commit. Jan: 5 turns on 2 days (2.5 a day prints 2, ties go to even), 5+30+1+2+1 = 39
	// minutes (0.325 h a day prints 0.3, the 7-hour gap is no turn); sorted 1, 1, 2, 5, 30: p50 is d[2] (2.0), p90 d[4] (30.0).
	const checks: [RegExp | string, string][] = [
		["month    prompts/day  agent-h/day  p50m  p90m  projects5d  pack-lines\n" +
			"2025-12            1          0.2  10.0  10.0           0           -\n" +
			"2026-01            2          0.3   2.0  30.0           0           3\n" +
			"2026-02            1          0.2  12.0  12.0           0           3\n", "the monthly table"],
		[new RegExp(`grind metrics: ${proj.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\nfeature`), "a project with grind issues gets its metrics, worktree sessions included"],
		[new RegExp(`workflow trace: ${proj.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\nworkflow trace, last 31 days to .*: 1 features with grind events\\nfeature +state`), "a project with a grind run in the last 31 days gets its workflow trace table"],
	];
	const bad = checks.filter(([want]) => (typeof want === "string" ? !got.includes(want) : !want.test(got))).map(([, why]) => why);

	const plist = path.join(t, "LaunchAgents", `${LABEL}.plist`);
	writePlist(plist, path.join(t, "trends.log"), 1, 9);
	const xml = fs.readFileSync(plist, "utf8");
	const args = "<key>ProgramArguments</key>\n\t<array>\n\t\t<string>/usr/bin/env</string>\n\t\t<string>node</string>\n" +
		`\t\t<string>${SCRIPT}</string>\n\t\t<string>--telegram</string>\n\t\t<string>--remind</string>\n\t</array>`;
	if (!xml.includes(args) || !SCRIPT.endsWith("session-trends.ts")) bad.push("the launchd job runs this .ts script with node");
	if (!xml.includes("<key>Day</key>\n\t\t<integer>1</integer>\n\t\t<key>Hour</key>\n\t\t<integer>9</integer>")) bad.push("the launchd job runs on day 1 at 9:00");
	const lint = spawnSync("plutil", ["-lint", plist], { encoding: "utf8" });
	if (!lint.error && lint.status !== 0) bad.push(`plutil rejects the plist: ${lint.stdout}`);
	fs.rmSync(t, { recursive: true, force: true });
	if (bad.length) {
		console.log(got);
		console.log("selftest FAIL: " + bad.join("; "));
		return 1;
	}
	console.log(`selftest ok: ${checks.length + 3} checks`);
	return 0;
}

function main() {
	const a = process.argv.slice(2);
	const opt = { months: 6, pack: path.resolve(path.dirname(SCRIPT), "../../.."), telegram: false, remind: false };
	const num = (s: string | undefined) => {
		if (!/^-?\d+$/.test(s ?? "")) throw new Error(`not a number: ${s}`);
		return Number(s);
	};
	for (let i = 0; i < a.length; i++) {
		const f = a[i];
		if (f === "--selftest") process.exit(selftest());
		else if (f === "--install") return schedule(true, ...a.slice(i + 1).map(num));
		else if (f === "--uninstall") return schedule(false);
		else if (f === "--months") opt.months = num(a[++i]);
		else if (f === "--pack") opt.pack = a[++i] ?? "";
		else if (f === "--telegram") opt.telegram = true;
		else if (f === "--remind") opt.remind = true;
		else {
			console.error(`usage: session-trends.ts [--months N] [--pack <lockin repo>] [--telegram [--remind]] | --install [day] [hour] | --uninstall | --selftest\nunknown argument: ${f}`);
			process.exit(2);
		}
	}
	const pack = fs.existsSync(path.join(opt.pack, ".git")) ? opt.pack : "";
	const text = report(opt.months, pack);
	console.log(text);
	if (opt.telegram) {
		const tokens = opt.remind ? spawnSync(process.execPath, [path.join(path.dirname(SCRIPT), "tokens.ts"), "save"], { encoding: "utf8" }).stdout.trim() : "";
		const note = opt.remind ? `\n\nPrune pass: open an agent in ${opt.pack.replaceAll(HOME, "~")} and run /replay trends.${tokens ? `\nTokens: ${tokens.replaceAll(HOME, "~").replace("\n", " - ")}` : ""}` : "";
		say(text + note);
	}
}

main();
