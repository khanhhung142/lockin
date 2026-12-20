// Proposed <home>/.agents/suite-budgets from the suite times already measured (`grind.sh budgets <project>`); read-only.
//
//     node budgets.ts <project-dir>     the proposed file per grind home, on stdout
//     node budgets.ts --selftest
//
// Only one project had budgets, written by hand; warmup and rescout now propose them from measurements instead of
// guessing (replay 2026-12-20). A home is the checkout holding `.scratch/.wave-review/` (grind's ledgers): the project
// folder of a multi-repo project, the repo of a single-repo one, or a repo inside a folder of unrelated repos.
// Measured, green runs only:
//   - `grind.sh suite`'s `evidence/suite/suite.log` lines `<name> exit=0 took <m> min`, <name> being <repo>:<step>
//     (<step> alone in a single-repo home, whose repo is the home);
//   - `<home>/.scratch/.wave-review/SUITE_TIMES` (`<repo> <step>\t<seconds>`, the last green run), for steps no suite.log
//     still holds;
//   - a hand-built runner's `== <name> start HH:MM:SS` ... `== <name> exit=0 end HH:MM:SS` pairs, which name no repo:
//     printed as `# unmapped` comments, never as lines.
// The output is the file to write: the existing lines as they are (a budget there is the user's call, even under the
// measured time), then a line `<repo> <step> <minutes>` per measured step it lacks (the median + 25%, whole minutes),
// then comments with what was measured. Nothing measured means no new line.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { isDir } from "../../hooks/overrides.ts";

export const HEADROOM = 1.25;
type Sample = { key: string; min: number; from: string };
type Unmapped = { name: string; min: number; from: string };

const kids = (d: string) => { try { return readdirSync(d).filter((x) => !x.startsWith(".") || x === ".worktrees").map((x) => join(d, x)).filter(isDir); } catch { return []; } };
const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };

/** A dir holding grind's ledgers, or a feature dir with waves or tickets (runs from before the ledgers moved out). */
export function ranGrind(home: string): boolean {
	const s = join(home, ".scratch");
	if (isDir(join(s, ".wave-review"))) return true;
	return kids(s).some((f) => existsSync(join(f, "WAVES.md")) || (isDir(join(f, "issues")) && readdirSync(join(f, "issues")).some((x) => /^\d+-.*\.md$/.test(x))));
}

/** The grind homes of a project folder: itself when it ran grind (or is the only candidate), else each child that did. */
export function homes(project: string): string[] {
	if (ranGrind(project) || existsSync(join(project, ".git"))) return [project];
	const c = kids(project).filter((d) => basename(d) !== ".worktrees" && ranGrind(d));
	return c.length ? c : [project];
}

/** Every file under each feature dir's evidence/suite/, the feature dirs a home may hold (its own .scratch, a repo's,
 * a worktree's tracked copy). */
function suiteLogs(home: string): { feature: string; file: string }[] {
	const parents = [join(home, ".scratch"), ...kids(home).map((d) => join(d, ".scratch"))];
	for (const w of kids(join(home, ".worktrees"))) parents.push(join(w, ".scratch"), ...kids(w).map((d) => join(d, ".scratch")));
	const out: { feature: string; file: string }[] = [];
	const walk = (feature: string, d: string) => {
		for (const x of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, x.name);
			if (x.isDirectory()) walk(feature, p);
			else if (x.name.endsWith(".log")) out.push({ feature, file: p });
		}
	};
	for (const p of parents) for (const f of kids(p)) if (basename(f) !== ".wave-review" && isDir(join(f, "evidence/suite"))) walk(basename(f), join(f, "evidence/suite"));
	return out;
}

// The two hand-built runner shapes seen: `== <name> start <time>` / `== <name> exit=0 end <time>`, and
// `=== <time> START <name>` / `=== <time> END <name> exit=0`.
const T = "(\\d\\d:\\d\\d:\\d\\d)";
const START = new RegExp(`^==+ (?:(\\S+) start ${T}|${T} START (\\S+))\\s*$`);
const END = new RegExp(`^==+ (?:(\\S+) exit=0 end ${T}|${T} END (\\S+) exit=0)\\s*$`);
const secs = (t: string) => { const [h, m, s] = t.split(":").map(Number); return h * 3600 + m * 60 + s; };

export function measure(home: string): { samples: Sample[]; unmapped: Unmapped[] } {
	const samples: Sample[] = [], unmapped: Unmapped[] = [], seen = new Set<string>();
	const repo = basename(home);
	for (const { feature, file } of suiteLogs(home)) {
		const text = read(file);
		// one run's lines are the same in every copy of its feature dir (a worktree's tracked .scratch)
		const run = text.match(/^# suite (\S+), tips:/m)?.[1] ?? `${feature}/${relative(home, file)}`;
		const starts = new Map<string, string>();
		for (const line of text.split("\n")) {
			const r = line.match(/^([A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?) exit=0 took ([\d.]+) min/);
			if (r) {
				const name = r[1], key = name.includes(":") ? name.replace(":", " ") : `${repo} ${name}`;
				if (!seen.has(`${run}|${name}`)) { seen.add(`${run}|${name}`); samples.push({ key, min: Number(r[2]), from: feature }); }
				continue;
			}
			const s = line.match(START);
			if (s) { starts.set(s[1] ?? s[4], s[2] ?? s[3]); continue; }
			const e = line.match(END);
			const name = e && (e[1] ?? e[4]), end = e && (e[2] ?? e[3]);
			if (name && end && starts.has(name)) {
				const a = starts.get(name)!, d = (secs(end) - secs(a) + 86400) % 86400; // a run past midnight
				const id = `${name}|${a}|${end}`; // one run copied into several feature dirs counts once
				if (!seen.has(id)) { seen.add(id); unmapped.push({ name, min: d / 60, from: `${feature} ${basename(file)}` }); }
			}
		}
	}
	const have = new Set(samples.map((s) => s.key));
	for (const line of read(join(home, ".scratch/.wave-review/SUITE_TIMES")).split("\n")) {
		const m = line.match(/^(\S+ \S+)\t(\d+)$/);
		if (m && !have.has(m[1])) samples.push({ key: m[1], min: Number(m[2]) / 60, from: "SUITE_TIMES" });
	}
	return { samples, unmapped };
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
export const budget = (m: number) => Math.max(1, Math.ceil(m * HEADROOM));
const fmt = (m: number) => m.toFixed(1);
const runs = (n: number) => `${n} green run${n === 1 ? "" : "s"}`;

/** The proposed suite-budgets of one home: the file's lines, the new lines, the comments. */
export function propose(home: string): { file: string; kept: string[]; added: string[]; notes: string[] } {
	const file = join(home, ".agents/suite-budgets");
	const kept = read(file).split("\n").filter((l, i, a) => l !== "" || i < a.length - 1);
	const budgets = new Map<string, string>();
	for (const l of kept) { const f = l.replace(/#.*/, "").trim().split(/\s+/); if (f.length >= 3) budgets.set(`${f[0]} ${f[1]}`, f[2]); }
	const { samples, unmapped } = measure(home);
	const byKey = new Map<string, Sample[]>();
	for (const s of samples) byKey.set(s.key, [...(byKey.get(s.key) ?? []), s]);
	const added: string[] = [], notes: string[] = [];
	for (const [key, ss] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
		const m = median(ss.map((s) => s.min)), from = [...new Set(ss.map((s) => s.from))].join(", ");
		if (budgets.has(key)) notes.push(`# measured: ${key} median ${fmt(m)} min over ${runs(ss.length)} (${from}), budget ${budgets.get(key)} kept`);
		else added.push(`${key} ${budget(m)}  # median ${fmt(m)} min over ${runs(ss.length)} (${from}) + 25%`);
	}
	const byName = new Map<string, Unmapped[]>();
	for (const u of unmapped) byName.set(u.name, [...(byName.get(u.name) ?? []), u]);
	for (const [name, us] of [...byName].sort(([a], [b]) => a.localeCompare(b)))
		notes.push(`# unmapped: ${name} median ${fmt(median(us.map((u) => u.min)))} min over ${runs(us.length)} (${us.map((u) => u.from).join(", ")}); a hand-built runner, no <repo>:<step>`);
	if (!samples.length && !unmapped.length) notes.push("# nothing measured: no green suite run recorded (grind.sh suite), so no line");
	return { file, kept, added, notes };
}

export function render(project: string): string {
	return homes(project).map((h) => {
		const p = propose(h);
		const head = `# ${p.file} (${existsSync(p.file) ? "exists; its lines stay as written" : "missing"}), proposed by grind.sh budgets: <repo> <step> <minutes>, a new line being the median green run + 25%`;
		return [head, ...p.kept, ...p.added, ...p.notes].join("\n");
	}).join("\n\n");
}

function selftest(): number {
	const t = mkdtempSync(join(tmpdir(), "budgets-")), fails: string[] = [];
	const check = (name: string, ok: boolean, got: string) => { if (!ok) fails.push(`${name}\n${got}`); };
	const put = (p: string, s: string) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, s); };
	// a multi-repo project: two runs of the runner, one copy of a run in a worktree's tracked .scratch, a red step, a
	// hand-built runner, SUITE_TIMES for a step no suite.log holds, and an existing budget below its measured time
	const p = join(t, "proj");
	mkdirSync(join(p, ".scratch/.wave-review"), { recursive: true });
	const log = (ts: string, srv: number, e2e: number) => `# suite ${ts}, tips:\nsrv feature/a 1234567\n== srv:test start 10:00:00: make test\nsrv:test exit=0 took ${srv} min (budget 15 min)\n== web:e2e start 10:10:00: pnpm e2e\nweb:e2e exit=0 took ${e2e} min (no budget in x)\nweb:lint exit=2 took 99.0 min (no budget in x)\nSUITE DONE: 2 pass, 1 fail (web:lint)\n`;
	put(join(p, ".scratch/a/evidence/suite/suite.log"), log("2026-01-01T10:00Z", 10, 8));
	put(join(p, ".scratch/b/evidence/suite/suite.log"), log("2026-01-02T10:00Z", 12, 12));
	put(join(p, ".worktrees/srv/b/.scratch/b/evidence/suite/suite.log"), log("2026-01-02T10:00Z", 12, 12));
	put(join(p, ".scratch/b/evidence/suite/run1/suites.log"), "tips: x\n== admin-e2e start 23:30:00\n== admin-e2e exit=0 end 00:51:00\n== bench start 00:51:00\n== bench exit=1 end 01:00:00\n");
	put(join(p, ".scratch/a/evidence/suite/run4/suites-run4.log"), "=== 05:00:00 START admin-e2e\n=== 06:00:00 END admin-e2e exit=0\n=== 06:00:00 START bench\n=== 06:10:00 END bench exit=1\n");
	put(join(p, ".scratch/b/evidence/suite/run4/suites-run4.log"), "=== 05:00:00 START admin-e2e\n=== 06:00:00 END admin-e2e exit=0\n=== 06:00:00 START bench\n=== 06:10:00 END bench exit=1\n"); // the same run copied into another feature dir
	put(join(p, ".scratch/.wave-review/SUITE_TIMES"), "srv test\t660\nweb unit\t200\n");
	put(join(p, ".agents/suite-budgets"), "# repo step minutes\nsrv test 5\n");
	let out = render(p);
	check("keeps the existing lines and adds none for a step they budget", out.includes("# repo step minutes\nsrv test 5\n") && !/^srv test \d+ /m.test(out), out);
	check("the median of green runs, one per run however many copies of its feature dir", /^# measured: srv test median 11\.0 min over 2 green runs \(a, b\), budget 5 kept$/m.test(out), out);
	check("a new line: median + 25%, rounded up", /^web e2e 13 {2}# median 10\.0 min over 2 green runs \(a, b\) \+ 25%$/m.test(out), out);
	check("SUITE_TIMES for a step no suite.log holds", /^web unit 5 {2}# median 3\.3 min over 1 green run \(SUITE_TIMES\)/m.test(out), out);
	check("a red step is no measurement", !/lint/.test(out) && !/bench/.test(out), out);
	check("a hand-built runner's step (either shape) is a comment, timed across midnight", /^# unmapped: admin-e2e median 70\.5 min over 2 green runs \(a suites-run4\.log, b suites\.log\)/m.test(out), out);
	// a folder of unrelated repos: each repo that ran grind is its own home; nothing measured means no line
	const f = join(t, "folder");
	mkdirSync(join(f, "app/.scratch/.wave-review"), { recursive: true }); mkdirSync(join(f, "other"), { recursive: true });
	put(join(f, "app/.scratch/feat/WAVES.md"), "## Wave 1\n");
	out = render(f);
	check("a folder of repos: the repo that ran grind is the home", out.startsWith(`# ${join(f, "app/.agents/suite-budgets")} (missing)`) && !out.includes("other"), out);
	check("nothing measured: no line", out.split("\n").filter((l) => l && !l.startsWith("#")).length === 0 && out.includes("# nothing measured"), out);
	// a single-repo home: a bare <step> belongs to the repo
	const s = join(t, "solo");
	put(join(s, ".git/HEAD"), "ref: refs/heads/main\n");
	put(join(s, ".scratch/feat/evidence/suite/suite.log"), "# suite 2026-01-03T10:00Z, tips:\ne2e exit=0 took 2.0 min (no budget in x)\n");
	out = render(s);
	check("a single-repo home: <step> is <repo> <step>", /^solo e2e 3 {2}# median 2\.0 min/m.test(out), out);
	rmSync(t, { recursive: true, force: true });
	for (const x of fails) console.log(`FAIL ${x}`);
	if (!fails.length) console.log("selftest ok: 9 cases");
	return fails.length ? 1 : 0;
}

if (import.meta.main) {
	const a = process.argv.slice(2);
	if (a[0] === "--selftest") process.exitCode = selftest();
	else if (a.length === 1 && isDir(a[0])) console.log(render(a[0].replace(/\/+$/, "")));
	else { console.error("usage: budgets.ts <project-dir> | --selftest"); process.exitCode = 2; }
}
