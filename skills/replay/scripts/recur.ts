#!/usr/bin/env node
/*
recur.ts - did each mistake class in the replay log come back after its fix?

    recur.ts [--log <log.md>] [--home <dir>]     score every class that carries a Signature
    recur.ts --selftest

The log is ~/.agents/lockin/retro/log.md: a `## YYYY-MM-DD ...` heading gives the fix date of the `- Class:` bullets
under it, and a class carries an indented `Signature: <regex>` line (backticks around the regex are optional) or, when
no regex can see its mistake, `no-regex: <reason>`; the classes with neither are listed after the scores, and so
are the unanchored ones: a Signature but no fix commit named, so they score from their section's date.
A Signature is a JavaScript regex; a leading `(?i)`, `(?m)` or `(?s)` sets that flag.
For each class with a signature it scans the entries after its fix: the earliest `backups/<YYYYMMDD-HHMMSS>` the
section names on its own date (backups are taken just before the edit), else the end of the heading's day; times are
local, as the log is written. A class whose text names its fix commit (7 to 40 hex characters, found in a repo the log
names; a session id is skipped) starts no earlier than when that commit reached a branch other than replay/* or
retro/*: the earliest reflog entry of such a branch holding it (a fast-forward counts at the merge), else its commit
date when such a branch holds it now; a commit only replay/* holds changes nothing. It scans:
  - bash commands and the user's messages in pi sessions (<home>/.pi/agent/sessions/**\/*.jsonl, subagents included)
    and Claude Code sessions (<home>/.claude/projects/**\/*.jsonl), both read by sessions.ts.
    Skipped: user messages of subagent sessions (briefs),
    everything from a user message that names replay or retro, or a tool call opening the replay skill or log, on
    (replay's own proofs), heredoc bodies that are data (not fed to a shell, not a script the command then runs:
    the hooks' rule, hooks/test_guard.ts dropHeredocs), and commands that run a guard script (guard tests);
  - BLOCK lines in the hook logs (<home>/.agents/hooks/*.log);
  - refusals in grind's Event logs (<parent>/.wave-review/<feature>/EVENTS.tsv of every `.scratch/<feature>`
    dir a scanned bash command names, and every Event log of a bare `.scratch` dir it names (`cd <repo>/.scratch`), by
    absolute path or relative to its session's cwd; and every one grind.sh registered in $GRIND_EVENT_LOGS, by default
    <home>/.agents/lockin/event-logs.txt, so `cd <repo>; F=.scratch/<feature>` from a session started elsewhere counts),
    read as `grind.sh <command> <ticket> [<status>]: <first stderr line>`, e.g. `grind.sh set 07 done: 07-x.md: 2 acceptance boxes still open`.
    A refusal is a line with exit not 0 and its reason: a recheck whose commands ran and failed is the mistake running,
    not a block (no reason, or a `FAIL (<code>): <cmd>` line); an Event log it cannot read is skipped with a warning.
    A session's grind.sh call is refused, as a guard's block is, when a refusal fits it: the refusal was logged while the
    call ran, by the call's session (its session id: pi's session header, Claude Code's sessionId; a refusal with no
    session id instead needs the call to name its feature dir's path), and the call runs its command (and status).
    Arguments are read as shell words, with the hooks' quoting and `sh -c` unwrapping (`"## Wave 4"` is one word,
    `bash -c '<cmd>'` runs <cmd>, `--fresh` is skipped); the ticket is the file's
    number (set, tick, recheck) or the argument after the feature dir (a gate, a wave heading, a branch), and it and the
    feature dir's name count only when the call writes them literally (`.../feat/issues/07-x.md`, `.../feat/07-x.md`,
    `$(ls .../07-*.md)`, `gate $F review`, `cd .scratch; $G set feat/issues/07-x.md`), not through a variable (`T=...; $G set $T done`, a
    loop's `t=$(ls $F/issues/$n-*.md)`, `$G gate $PWD suite`); no path is resolved, so `cd`, `$PWD`, `$HOME` and
    `$P/.scratch/...` fit as well; the exit status alone does not decide, as a piped or chained call
    (`... 2>&1 | tail -3`, `...; echo`) hides it.
    Each refusal counts for one call: a refused one (exit not 0, or the refusal's stderr line in its output) before an
    accepted one, then one writing its ticket literally before one through a variable, then one no other refusal took,
    then the one started nearest before it, so a concurrent call's refusal is not counted twice.
Verdict: RECURRED (a match that ran), BLOCKED-N (every match was refused by a guard or a grind gate), STOPPED (no match).
Then it lists replay/* and retro/* branches, in every repo the log names, whose tip is in no other branch:
a fix nobody merged.
*/
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { escapeRe, fileLines, isDir, splitlines } from "../../../hooks/overrides.ts";
import { dropHeredocs, QUOTED, shlexSplit, unwrapShellC } from "../../../hooks/test_guard.ts";
import { isRefusal } from "../../grind/metrics.ts";
import { readSession, sessionFiles, sessionRoots } from "./sessions.ts";

// A guard's refusal in a tool result: a lockin hook (`test-guard: blocked ...`, also inside Claude Code's
// "PreToolUse:Bash hook error: [...]: mr-guard: ..."), or a project script's die line (`x: ...`).
const BLOCK_RE = /\b[a-z]+[-_]guard: |^x: /m;
// Replay's own work (proofs, evidence greps, guard tests) starts at the user message that names it, or, for an
// automatic run, at the first tool call that opens the replay skill or the retro log.
// The word edges count any letter as a word character, so a word glued to non-ASCII text is not a match.
const REPLAY_RE = /(?<![\p{L}\p{N}_])(?:replay|retro)(?![\p{L}\p{N}_])/iu;
const REPLAY_TOOL_RE = /skills\/(?:replay|retro)\/|lockin\/retro\/|"skill": ?"(?:replay|retro)"/;
// A command that runs a guard (`test_guard.ts --check "<cmd>"`) tests the guard; its quoted command never ran.
const GUARD_TEST_RE = /\b[a-z]+_guard\.(?:py|ts)\b/;
const PATH_RE = /(?:~|\/Users\/[^/\s]+)\/[^\s`'"),;]+/g;
// A feature dir a command names (`.scratch/<feature>`); none through a variable (`$F/.scratch/x`).
const FEATURE_RE = /(?<![^\s'"`=(:])[^\s'"`;&|()<>=:$]*?\.scratch\/[\w.-]+/g;
// A bare `.scratch` dir a command names (`cd <repo>/.scratch; $G set feat/...`): all its Event logs.
const SCRATCH_RE = /(?<![^\s'"`=(:])[^\s'"`;&|()<>=:$]*?\.scratch(?=\/?(?:$|[\s'"`;&|)<>]))/g;
const GRIND_RE = /\bgrind\.sh\b/;
// Whitespace as a whitespace-split counts it (str.isspace), so a squeezed command reads the same as before the port.
const SPACE_RUN = /[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;

// A session's grind.sh call: its simple commands as shell words, when it ran (epoch ms of its call and its result),
// its session id, whether it failed and its output, and the Event logs it names, to find the Event log line it wrote.
type Span = [start: number, end: number];
type Call = { words: string[][]; span: Span; logs: string[]; session: string; err: boolean; out: string };
type Event = [line: number, at: string, kind: "bash" | "ask", text: string, blocked: boolean, call?: Call];
// An Event log refusal: `cmd` is its command line's verb and status (`set done`), `log` the Event log's path,
// `feature` its feature dir's name, `err` its first stderr line, `session` the session id it carries ("" for none).
type Refusal = { at: string; ms: number; text: string; log: string; feature: string; cmd: string; ticket: string; err: string; session: string };
type Cls = {
	date: string; sec: number; name: string; line: number; text: string; sig: string | null; noRegex: string | null; since: string;
	re?: RegExp | null; error?: string; ran: [where: string, kind: string, text: string, call?: Call][]; blocked: number; logged: number;
};

const cpSlice = (s: string, n: number) => (s.length <= n ? s : Array.from(s.slice(0, 2 * n)).slice(0, n).join(""));

function compile(sig: string): RegExp {
	const m = sig.match(/^\(\?([ims]+)\)/);
	return m ? new RegExp(sig.slice(m[0].length), m[1]) : new RegExp(sig);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** YYYY-MM-DDTHH:MM:SS in local time; session timestamps are UTC ISO, hook logs already local. */
function localTime(ts: string): string {
	if (ts.endsWith("Z") || ts.slice(10).includes("+")) {
		const d = new Date(ts);
		if (!Number.isNaN(d.getTime())) {
			return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
		}
	}
	return ts.slice(0, 19);
}

/** Classes in file order. */
function parseLog(text: string): Cls[] {
	const classes: Cls[] = [];
	const since = new Map<number, string>();
	let date: string | null = null, cur: Cls | null = null, sec = 0;
	splitlines(text).forEach((line, i) => {
		const n = i + 1;
		const h = line.match(/^## (\d{4}-\d{2}-\d{2})/);
		if (h) {
			[date, cur, sec] = [h[1], null, n];
			return;
		}
		for (const [, d, t] of line.matchAll(/backups\/(\d{8})-(\d{6})/g)) {
			const at = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4)}`;
			const was = since.get(sec);
			if (date && at.slice(0, 10) === date) since.set(sec, was !== undefined && was < at ? was : at);
		}
		if (/^- Class\b/.test(line)) {
			const name = line.replace(/^- Class[^:]*:\s*/, "").split(/(?<=[^.])\. /)[0];
			cur = { date: date ?? "", sec, name: cpSlice(name.replace(/\.+$/, ""), 90), line: n, text: line, sig: null, noRegex: null, since: "", ran: [], blocked: 0, logged: 0 };
			classes.push(cur);
			return;
		}
		if (cur && /^\s/.test(line)) cur.text += "\n" + line;
		const s = line.match(/^\s+Signature:\s*(.+?)\s*$/);
		const nr = line.match(/^\s+no-regex:\s*(.+?)\s*$/);
		if (nr && cur) {
			cur.noRegex = nr[1];
		} else if (s && cur) {
			const sig = s[1];
			cur.sig = sig.length > 1 && sig[0] === "`" && sig.at(-1) === "`" ? sig.slice(1, -1) : sig;
		} else if (!line.startsWith(" ") && !line.startsWith("\t") && line.trim()) {
			cur = null;
		}
	});
	for (const c of classes) c.since = since.get(c.sec) || c.date + "T99"; // no backup: from the next day on
	return classes;
}

const realOr = (p: string) => {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p); // a dir since removed: its path as named
	}
};

/** Where grind.sh's ledger_dir keeps a `.scratch` dir's run records: the same dir name in the checkout that owns
 * .worktrees/, so a feature dir inside an integration worktree has its records outside it. */
function ledgerRoot(scratch: string): string {
	const real = realOr(scratch), proj = path.dirname(real);
	let q = proj; // a worktree since removed: ask the repo around it
	while (!fs.existsSync(q) && path.dirname(q) !== q) q = path.dirname(q);
	const r = spawnSync("git", ["-C", q, "rev-parse", "--git-common-dir"], { encoding: "utf8" });
	const home = r.status === 0 ? realOr(path.join(path.resolve(q, r.stdout.trim()), "..")) : proj;
	return path.join(home, path.basename(real), ".wave-review");
}

const logPaths = new Map<string, string>();
/** The Event log of a feature dir, where grind.sh places it. */
function eventLog(fd: string): string {
	let p = logPaths.get(fd);
	if (p) return p;
	const real = realOr(fd);
	p = path.join(ledgerRoot(path.dirname(real)), path.basename(real), "EVENTS.tsv");
	logPaths.set(fd, p);
	return p;
}

/** Every Event log of a `.scratch` dir's features. */
function scratchLogs(dir: string): string[] {
	try {
		const d = ledgerRoot(dir);
		return fs.readdirSync(d).map((f) => path.join(d, f, "EVENTS.tsv")).filter((f) => fs.existsSync(f));
	} catch {
		return []; // no such dir, or no Event log yet
	}
}

/** Events of one session file, up to replay's first user message; adds the Event logs its commands name to `logs`. */
function events(file: string, sub: boolean, home: string, logs: Set<string>): Event[] {
	const { cwd, id: sid, tools, results, asks } = readSession(file);
	sub = sub || asks.some((a) => a.sidechain);
	const toolReplay = Math.min(1 << 30, ...tools.filter((t) => REPLAY_TOOL_RE.test(JSON.stringify(t.args ?? null))).map((t) => t.line));
	const replayAt = Math.min(asks.find((a) => REPLAY_RE.test(a.text))?.line ?? 1 << 30, toolReplay);
	const out: Event[] = [];
	for (const { id: cid, line: n, at: ts, command: cmd } of tools) {
		if (cmd === null) continue;
		const at = (m: string) => m.startsWith("~/") ? [home + m.slice(1)] : m.startsWith("/") || cwd ? [path.resolve(cwd, m)] : [];
		const named = [...new Set([...(cmd.match(FEATURE_RE) ?? []).flatMap(at).map(eventLog),
			...(cmd.match(SCRATCH_RE) ?? []).flatMap(at).flatMap(scratchLogs)])];
		named.forEach((l) => logs.add(l));
		if (GUARD_TEST_RE.test(cmd)) continue;
		const { error: err, output: res, at: end } = results.get(cid) ?? { error: false, output: "", at: ts }; // no result: the session ended while it ran
		const s = dropHeredocs(cmd);
		const span: Span = [Math.floor(Date.parse(ts) / 1000) * 1000, Date.parse(end)]; // the Event log keeps whole seconds
		out.push([n, localTime(ts), "bash", s, err && BLOCK_RE.test(cpSlice(res, 2000)), GRIND_RE.test(cmd) ? { words: shellWords(unwrapShellC(s)), span, logs: named, session: sid, err, out: res } : undefined]);
	}
	if (!sub) for (const a of asks) out.push([a.line, localTime(a.at), "ask", a.text, false]);
	return out.filter((e) => e[0] < replayAt);
}

/** A Python string literal as the hook logs write commands (repr); null when it is not exactly one literal. */
function pyString(s: string): string | null {
	const q = s[0];
	if (s.length < 2 || s.at(-1) !== q) return null;
	const simple: Record<string, string> = { "\\": "\\", "'": "'", '"': '"', n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", "\n": "" };
	const hex: Record<string, number> = { x: 2, u: 4, U: 8 };
	let out = "";
	for (let i = 1; i < s.length - 1; i++) {
		const c = s[i];
		if (c === q) return null;
		if (c !== "\\") {
			out += c;
			continue;
		}
		if (++i >= s.length - 1) return null; // the backslash escapes the closing quote
		const d = s[i];
		if (d in simple) out += simple[d];
		else if (d in hex) {
			const h = s.slice(i + 1, i + 1 + hex[d]);
			if (!new RegExp(`^[0-9a-fA-F]{${hex[d]}}$`).test(h) || parseInt(h, 16) > 0x10ffff) return null;
			out += String.fromCodePoint(parseInt(h, 16));
			i += hex[d];
		} else if (/[0-7]/.test(d)) {
			const o = s.slice(i, s.length - 1).match(/^[0-7]{1,3}/)![0];
			out += String.fromCodePoint(parseInt(o, 8));
			i += o.length - 1;
		} else out += "\\" + d; // an unknown escape stays as written
	}
	return out;
}

/** [iso time, command] for every BLOCK line in the hook logs. */
function hookBlocks(hooks: string): [string, string][] {
	const out: [string, string][] = [];
	const logs = fs.existsSync(hooks) ? fs.readdirSync(hooks).filter((f) => f.endsWith(".log")).sort() : [];
	for (const log of logs) {
		for (const line of splitlines(fs.readFileSync(path.join(hooks, log), "utf8"))) {
			const f = line.split("\t");
			if (f.length < 3 || !f.slice(1, -1).includes("BLOCK")) continue;
			let cmd = f.at(-1)!;
			if (cmd === "" || cmd[0] === "'" || cmd[0] === '"') cmd = pyString(cmd) ?? cmd;
			out.push([localTime(f[0]), cmd]);
		}
	}
	return out;
}

/** Every refusal in the Event logs `logs`: exit not 0 and a reason; an unreadable log is skipped with one warning. */
function grindRefusals(logs: Set<string>): Refusal[] {
	const out: Refusal[] = [];
	for (const log of [...logs].sort()) {
		if (!fs.existsSync(log)) continue;
		let lines: string[];
		try {
			lines = fileLines(log);
		} catch (e) {
			console.error(`recur: skipped Event log ${log}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
			continue;
		}
		for (const line of lines) {
			const [time, cmd = "", ticket = "", code = "0", err = "", session = ""] = line.split("\t");
			if (!isRefusal(cmd, code, err)) continue;
			const [verb, ...rest] = cmd.split(" ");
			const flags = rest.filter((w) => w.startsWith("--")), status = rest.filter((w) => !w.startsWith("--"));
			// as on the command line: a flag before the ticket (`recheck --fresh 05`), a status after it (`set 07 done`)
			const text = ["grind.sh", verb, ...flags, ticket, ...status].filter(Boolean).join(" ") + ": " + err;
			out.push({ at: localTime(time), ms: Date.parse(time), text, log, feature: path.basename(path.dirname(log)), cmd, ticket, err, session });
		}
	}
	return out;
}

/** The index just past the substitution (`$(...)` or a backquoted one) that opens at `i` of the masked line `m`. */
function substitutionEnd(m: string, i: number): number {
	if (m[i] === "`") {
		const j = m.indexOf("`", i + 1);
		return j < 0 ? m.length : j + 1;
	}
	for (let j = i + 1, depth = 0; j < m.length; j++) {
		if (m[j] === "(") depth++;
		else if (m[j] === ")" && --depth === 0) return j + 1;
	}
	return m.length;
}

/** A shell line's simple commands, each as its words, read with the hooks' quoting (QUOTED spans, shlexSplit): quotes
 * removed (a quoted string is one word), `$(...)` and backquotes kept as one word, redirections (`2>&1`, `> f`) and
 * comments dropped; `(` and `)` end a command, so a `bash -c (<body>)` that unwrapShellC opened is commands of its own. */
function shellWords(line: string): string[][] {
	// quoted text masked to the same length, so a separator, `#`, `>` or `$(` inside quotes is never seen
	const m = line.replace(QUOTED, (q) => q[0] + "x".repeat(q.length - 2) + q.at(-1));
	const cmds: string[][] = [], subs: string[] = [];
	let seg = ""; // the current command's text, substitutions as placeholders, redirections left out
	const end = () => {
		let words: string[];
		try {
			words = shlexSplit(seg);
		} catch {
			words = seg.split(/\s+/).filter(Boolean); // an unclosed quote: the shell would refuse it anyway
		}
		words = words.map((w) => w.replace(/\uE000(\d+)\uE001/g, (_, n: string) => subs[Number(n)]));
		if (words.length) cmds.push(words);
		seg = "";
	};
	// the end of the word that starts at i: through quoted spans, substitutions and escapes
	const wordEnd = (i: number) => {
		while (i < m.length && !/[\s;&|()<>]/.test(m[i])) {
			const q = m[i] === "'" || m[i] === '"' ? m.indexOf(m[i], i + 1) : -1;
			i = q >= 0 ? q + 1 : m[i] === "`" || m.startsWith("$(", i) ? substitutionEnd(m, i) : i + (m[i] === "\\" ? 2 : 1);
		}
		return i;
	};
	for (let i = 0; i < m.length; i++) {
		const c = m[i];
		if (c === "'" || c === '"') {
			const j = m.indexOf(c, i + 1);
			const k = j < 0 ? m.length : j + 1;
			seg += line.slice(i, k);
			i = k - 1;
		} else if (c === "\\") {
			seg += line.slice(i, i + 2);
			i++;
		} else if (c === "`" || m.startsWith("$(", i)) {
			const j = substitutionEnd(m, i);
			seg += `\uE000${subs.push(line.slice(i, j)) - 1}\uE001`;
			i = j - 1;
		} else if (c === "#" && /(?:^|\s)$/.test(seg)) {
			const nl = m.indexOf("\n", i);
			i = (nl < 0 ? m.length : nl) - 1;
		} else if (c === ">" || c === "<" || (c === "&" && m[i + 1] === ">")) {
			seg = seg.replace(/(^|\s)\d+$/, "$1"); // the fd of `2>&1`
			while (/[<>&|]/.test(m[i + 1] ?? "")) i++; // `>>`, `>&`, `&>`, `<<`, `>|`
			let j = i + 1;
			while (j < m.length && /[ \t]/.test(m[j])) j++;
			i = wordEnd(j) - 1; // the target
			seg += " ";
		} else if (/[;&|()\n]/.test(c)) {
			end();
		} else {
			seg += c;
		}
	}
	end();
	return cmds;
}

// The commands whose first argument is a ticket file, as grind.sh's usage lists them: the Event log keeps the file's
// number; for the others (a feature dir first) it keeps the next argument: a gate, a wave heading, a slug, a branch.
const FILE_VERBS = new Set(["set", "tick", "recheck", "merge"]);

/** How the session's grind.sh call fits the Event log line `r`: 2 writing its ticket literally, 1 through a variable, 0 not. */
function fit(call: Call, r: Refusal): number {
	if (!(r.ms >= call.span[0] && r.ms <= call.span[1])) return 0;
	if (r.session ? call.session !== r.session : !call.logs.includes(r.log)) return 0; // no session id: the path it names
	const verb = r.cmd.split(" ")[0];
	const any = (word: string) => word.includes("$"); // a variable or a substitution: could be anything
	let best = 0;
	for (const words of call.words) {
		for (let i = words.indexOf(verb); i >= 0; i = words.indexOf(verb, i + 1)) {
			const fresh = words[i + 1] === "--fresh";
			const [a = "", b = "", c = ""] = words.slice(i + (fresh ? 2 : 1));
			// the command line as grind.sh logs it: set carries its status, a skipped gate is `gate skip`, recheck its
			// --fresh (logs written before it kept the flag log a --fresh call as plain `recheck`)
			const logged = verb === "set" ? `set ${b}` : verb === "gate" && c.startsWith("skip:") ? "gate skip" : fresh ? "recheck --fresh" : verb;
			if (logged !== r.cmd && !(fresh && r.cmd === "recheck")) continue;
			// the feature dir's name, when written: `<fd>/issues/07-x.md` or `<fd>/07-x.md` (also in `$(ls ...)`), or the dir argument
			const dirs = a.replace(/\/+$/, "").split("/").slice(0, FILE_VERBS.has(verb) ? -1 : undefined);
			if (FILE_VERBS.has(verb) && dirs.at(-1) === "issues") dirs.pop(); // grind.sh's feature_of
			const fd = dirs.at(-1) ?? "";
			if (/^[\w.-]+$/.test(fd) && fd !== "." && fd !== ".." && fd !== r.feature) continue;
			const ticket = FILE_VERBS.has(verb) ? a.match(/(?<![\w.$-])(\d+)-[^/]*$/)?.[1] ?? (any(a) ? null : "") : any(b) ? null : b;
			if (ticket === null) best = Math.max(best, 1);
			else if (ticket === r.ticket) best = 2;
		}
	}
	return best;
}

/** The calls the Event log refused: each refusal counts for one call that fits it, a refused one (exit not 0, or the
 * refusal's stderr line in its output) before an accepted one, then one writing its ticket literally before one through
 * a variable, then one no other refusal counted for (a loop's call may take several), then the one started nearest before it. */
function refusedCalls(calls: Call[], refusals: Refusal[]): Set<Call> {
	const out = new Set<Call>();
	for (const r of refusals) {
		let best: Call | undefined, key: number[] = [];
		for (const c of calls) {
			const f = fit(c, r);
			const k = [c.err || (r.err !== "" && c.out.includes(r.err)) ? 1 : 0, f, out.has(c) ? 0 : 1, c.span[0]];
			if (f && (!best || (k[0] - key[0] || k[1] - key[1] || k[2] - key[2] || k[3] - key[3]) > 0)) [best, key] = [c, k];
		}
		if (best) out.add(best);
	}
	return out;
}

function git(...args: string[]): string | null {
	const r = spawnSync("git", args, { encoding: "utf8" });
	return r.status === 0 ? r.stdout.trim() : null;
}

// Paths as a path library normalizes them: no empty or `.` parts, `..` kept.
const norm = (p: string) => "/" + p.split("/").filter((s) => s && s !== ".").join("/");
const parent = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";

const branchLogs = new Map<string, [old: string, now: string, at: number][]>();
/** Every move of the repo's branches, local and remote-tracking, replay/* and retro/* left out, from the reflog files
 * (`<old> <new> <who> <unix time> <zone>\t<message>`); a branch's creation (old all zeros) is left out too, and so is
 * every reflog that is no branch's (refs/stash, refs/bisect, refs/notes). */
function branchLog(repo: string): [string, string, number][] {
	let out = branchLogs.get(repo);
	if (out) return out;
	out = [];
	const common = git("-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
	const walk = (d: string, name: string): void => {
		for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
			const sub = name ? `${name}/${e.name}` : e.name;
			if (e.isDirectory()) walk(path.join(d, e.name), sub);
			else if (/^(?:heads|remotes\/[^/]+)\/(?!(?:replay|retro)\/)/.test(sub) && !/^remotes\/[^/]+\/HEAD$/.test(sub)) {
				for (const line of fileLines(path.join(d, e.name))) {
					const m = line.match(/^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [^\t]*?(\d+) [+-]\d{4}(?:\t|$)/);
					if (m && !/^0+$/.test(m[1])) out!.push([m[1], m[2], Number(m[3])]);
				}
			}
		}
	};
	if (common) walk(path.join(common, "logs", "refs"), "");
	branchLogs.set(repo, out);
	return out;
}

/** When the commit reached a branch other than replay/* or retro/* (local time): the earliest reflog entry that moved
 * such a branch, local or remote-tracking, from a commit without it to one with it, so a fast-forward counts at the
 * merge and a branch created with it already (a ticket branch, a fresh checkout) says nothing; with no such entry
 * (reflog expired), its commit date when such a branch holds it now; else null (never merged). */
function landedAt(repo: string, sha: string): string | null {
	const log = branchLog(repo);
	const r = spawnSync("git", ["-C", repo, "rev-list", "--ancestry-path", "--stdin"], {
		input: [`^${sha}`, ...new Set(log.map(([, now]) => now))].join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 28 });
	const holds = new Set(r.status === 0 ? splitlines(r.stdout) : []).add(sha);
	const first = Math.min(...log.filter(([old, now]) => holds.has(now) && !holds.has(old)).map(([, , at]) => at));
	if (first < Infinity) return localTime(new Date(first * 1000).toISOString());
	const refs = (git("-C", repo, "for-each-ref", "--contains", sha, "--format=%(refname)", "refs/heads", "refs/remotes") ?? "").split("\n");
	if (!refs.some((ref) => ref && !/^refs\/(?:heads|remotes\/[^/]+)\/(?:replay|retro)\/|^refs\/remotes\/[^/]+\/HEAD$/.test(ref))) return null;
	const at = git("-C", repo, "log", "-1", "--format=%ct", sha); // unix time: localTime reads no zone behind UTC
	return at ? localTime(new Date(Number(at) * 1000).toISOString()) : null;
}

/** When the fix of a class went live: the latest landing (landedAt) of the commits its text names (7 to 40 hex
 * characters, a session id excepted) in the repos the log names, or null when it names none that landed. */
/** The commit words a class's text names: 7 to 40 hex characters with a digit and a letter, a session id excepted. */
const commitWords = (text: string) => [...new Set(text.match(/(?<![\w./-])(?<!sessions? )(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w-])/g) ?? [])];

function fixLive(text: string, repos: string[]): string | null {
	const words = commitWords(text);
	if (!words.length) return null;
	let live: string | null = null;
	for (const repo of repos) {
		const r = spawnSync("git", ["-C", repo, "cat-file", "--batch-check"], { input: words.join("\n") + "\n", encoding: "utf8" });
		for (const line of r.status === 0 ? splitlines(r.stdout) : []) {
			const [sha, type] = line.split(" ");
			const at = type === "commit" ? landedAt(repo, sha) : null;
			if (at && (live === null || at > live)) live = at;
		}
	}
	return live;
}

/** Git repos (main checkouts) under the paths the log names; a non-git project folder adds its child repos. */
function reposNamed(text: string, home: string): string[] {
	const repos = new Set<string>();
	for (const raw of [...new Set(text.match(PATH_RE) ?? [])].sort()) {
		let p = norm(raw.startsWith("~") ? home + raw.slice(1) : raw);
		if (p.startsWith(home + "/.agents")) continue;
		while (!fs.existsSync(p) && p !== parent(p)) p = parent(p);
		let d = isDir(p) ? p : parent(p);
		const common = git("-C", d, "rev-parse", "--path-format=absolute", "--git-common-dir");
		if (common) {
			repos.add(common.endsWith("/.git") ? parent(common) : common);
			continue;
		}
		while (d !== home && d !== parent(d)) { // project folder: its child repos
			let kids: string[] = [];
			try {
				kids = isDir(d) ? fs.readdirSync(d).map((c) => path.join(d, c)).filter((c) => fs.existsSync(path.join(c, ".git"))) : [];
			} catch { /* unreadable folder: no child repos */ }
			if (kids.length) {
				kids.forEach((k) => repos.add(k));
				break;
			}
			d = parent(d);
		}
	}
	return [...repos].sort();
}

/** [branch, short sha, date] for replay/* and retro/* branches whose tip no other branch holds. */
function unmerged(repo: string): [string, string, string][] {
	const out: [string, string, string][] = [];
	const refs = git("-C", repo, "for-each-ref", "--format=%(refname:short) %(objectname:short) %(committerdate:short)",
		"refs/heads/replay/", "refs/heads/retro/") ?? "";
	for (const line of splitlines(refs)) {
		const [name, sha, date] = line.split(/\s+/);
		const holders = (git("-C", repo, "for-each-ref", "--contains", sha, "--format=%(refname:short)", "refs/heads", "refs/remotes") ?? "")
			.split(/\s+/).filter(Boolean);
		if (!holders.some((h) => ![name, `origin/${name}`, "origin/HEAD", "origin"].includes(h))) out.push([name, sha, date]);
	}
	return out;
}

const mdate = (p: string) => new Date(fs.statSync(p).mtimeMs).toISOString().slice(0, 10);

function run(log: string, homeArg: string, registry: string): string {
	const home = norm(path.resolve(homeArg));
	const out: string[] = [];
	const text = fs.readFileSync(log, "utf8");
	const classes = parseLog(text);
	const scored = classes.filter((c) => c.sig);
	for (const c of scored) {
		try {
			c.re = compile(c.sig!);
		} catch (err) {
			[c.re, c.error] = [null, (err as Error).message];
		}
	}
	const repos = reposNamed(text, home);
	for (const c of scored) {
		const live = fixLive(c.text, repos);
		if (live !== null && live > c.since) c.since = live;
	}
	const dates = scored.map((c) => c.date).filter(Boolean).sort();
	const first = dates.length ? new Date(Date.parse(dates[0] + "T00:00:00Z") - 86400000).toISOString().slice(0, 10) : "9999";
	const logs = new Set<string>();
	const calls: Call[] = [];
	for (const root of sessionRoots(home)) {
		for (const file of sessionFiles(root)) {
			if (mdate(file) <= first) continue; // not written since the oldest fix
			const rel = path.relative(root, file);
			for (const [n, at, kind, s, blocked, call] of events(file, rel.split("/").includes("subagents"), home, logs)) {
				if (call && !blocked) calls.push(call);
				for (const c of scored) {
					if (c.re && at > c.since && c.re.test(s)) {
						if (blocked) c.blocked++;
						else c.ran.push([`${rel}:${n}`, kind, s, call]);
					}
				}
			}
		}
	}
	for (const [at, cmd] of hookBlocks(path.join(home, ".agents/hooks"))) {
		for (const c of scored) if (c.re && at > c.since && c.re.test(cmd)) c.logged++;
	}
	try {
		for (const l of splitlines(fs.readFileSync(registry, "utf8"))) if (l) logs.add(l);
	} catch { /* no registry yet */ }
	const refusals = grindRefusals(logs);
	const refusedCall = refusedCalls(calls, refusals);
	for (const c of scored) {
		const refused = c.ran.filter(([, , , call]) => call && refusedCall.has(call));
		c.blocked += refused.length;
		c.ran = c.ran.filter((r) => !refused.includes(r));
		for (const r of refusals) if (c.re && r.at > c.since && c.re.test(r.text)) c.logged++;
	}

	out.push("STATUS       SINCE             LOG  CLASS");
	for (const c of scored) {
		const status = c.error ? "BAD-REGEX"
			: c.ran.length ? "RECURRED"
			: c.blocked || c.logged ? `BLOCKED-${Math.max(c.blocked, c.logged)}` // a block shows in the session and the hook log
			: "STOPPED";
		const since = c.since.replaceAll("T99", " +1d").replaceAll("T", " ").slice(0, 16);
		out.push(`${status.padEnd(12)} ${since.padEnd(16)}  L${String(c.line).padEnd(3)} ${c.name}`);
		if (c.error) out.push(`  regex error: ${c.error}`);
		for (const [where, kind, s] of c.ran.slice(0, 5)) out.push(`  ${where}  ${kind}: ${cpSlice(s.split(SPACE_RUN).filter(Boolean).join(" "), 140)}`);
		if (c.ran.length > 5) out.push(`  ... ${c.ran.length - 5} more`);
	}
	const bare = classes.filter((c) => !c.sig && !c.noRegex);
	const unscored = classes.length - scored.length;
	out.push(`no Signature: ${unscored} of ${classes.length} classes, ${unscored - bare.length} with no-regex, ${bare.length} with neither${bare.length ? ":" : ""}`);
	for (const c of bare) out.push(`  L${String(c.line).padEnd(3)} ${c.date}  ${c.name}`);
	// a Signature without its fix commit scores from its section's date: calls made before the fix went live count
	const loose = scored.filter((c) => !commitWords(c.text).length);
	out.push(`unanchored: ${loose.length} of ${scored.length} classes with a Signature name no fix commit (\`commit <sha>\`), so they score from their section's date${loose.length ? ":" : ""}`);
	for (const c of loose) out.push(`  L${String(c.line).padEnd(3)} ${c.date}  ${c.name}`);

	out.push("", "UNMERGED replay/retro branches (tip in no other branch)");
	let found = false;
	for (const repo of repos) {
		for (const [name, sha, date] of unmerged(repo)) {
			found = true;
			out.push(`  ${repo}  ${name}  ${sha}  ${date}`);
		}
	}
	if (!found) out.push("  none");
	return out.join("\n") + "\n";
}

function selftest(): number {
	const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "recur-")));
	const repo = path.join(t, "home", "proj", "app");
	const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
	const sh = (...a: string[]) => {
		const r = spawnSync("git", ["-C", repo, ...a], { env, encoding: "utf8" });
		if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
	};
	fs.mkdirSync(repo, { recursive: true });
	sh("init", "-q", "-b", "main");
	sh("commit", "-q", "--allow-empty", "-m", "base");
	sh("branch", "replay/merged");
	sh("checkout", "-q", "-b", "replay/lost");
	sh("commit", "-q", "--allow-empty", "-m", "fix");
	sh("checkout", "-q", "main");
	// a fix committed on 01-21 that reached main by fast-forward on 01-25 (the reflog keeps the committer date)
	const gitAt = (d: string, ...a: string[]) => {
		const r = spawnSync("git", ["-C", repo, ...a], { env: { ...env, GIT_COMMITTER_DATE: d, GIT_AUTHOR_DATE: d }, encoding: "utf8" });
		if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
		return r.stdout.trim();
	};
	// a commit as a log names it: at least `min` hex characters, with a digit and a letter, as fixLive reads one (an
	// all-digit --short=7 is no commit word, and the base commit's time makes every hash differ per run)
	const short = (ref: string, min: number) => {
		const sha = gitAt("2026-01-21T00:00:00Z", "rev-parse", ref);
		let n = min;
		while (!/\d/.test(sha.slice(0, n)) || !/[a-f]/.test(sha.slice(0, n))) n++;
		return sha.slice(0, n);
	};
	gitAt("2026-01-21T00:00:00Z", "checkout", "-q", "-b", "replay/landed");
	gitAt("2026-01-21T00:00:00Z", "commit", "-q", "--allow-empty", "-m", "fix that landed");
	const landed = short("HEAD", 7);
	gitAt("2026-01-25T00:00:00Z", "checkout", "-q", "main");
	gitAt("2026-01-25T00:00:00Z", "merge", "-q", "--ff-only", "replay/landed");
	const lost = short("replay/lost", 8);
	// review 1: a stash is no branch; the second stash (on replay/lost) moves refs/stash onto `lost` on 01-21
	fs.writeFileSync(path.join(repo, "u1"), "x");
	gitAt("2026-01-21T00:00:00Z", "stash", "-q", "-u");
	gitAt("2026-01-21T00:00:00Z", "checkout", "-q", "replay/lost");
	fs.writeFileSync(path.join(repo, "u2"), "x");
	gitAt("2026-01-21T00:00:00Z", "stash", "-q", "-u");
	gitAt("2026-01-21T00:00:00Z", "checkout", "-q", "main");
	// review 1: a commit dated in a zone behind UTC (01-21 20:00 -05:00 is 01-22 10:00 at +09) on a branch created on
	// it, so no reflog line moves a branch onto it and its commit date is the landing
	gitAt("2026-01-21T20:00:00-05:00", "checkout", "-q", "-b", "replay/west");
	gitAt("2026-01-21T20:00:00-05:00", "commit", "-q", "--allow-empty", "-m", "fix from the west");
	const west = short("HEAD", 9);
	gitAt("2026-01-21T20:00:00-05:00", "branch", "west-kept");
	gitAt("2026-01-21T20:00:00-05:00", "checkout", "-q", "main");
	const log = path.join(t, "log.md");
	fs.writeFileSync(log, String.raw`
## 2026-01-10 - /replay (fixture)

- Class: override by habit. Evidence: x. Level: hook. Revert: git -C ~/proj/app branch -D replay/lost
  Signature: ${"`"}ALLOW_LOW_DISK=1${"`"}
- Class: stash across worktrees. Evidence: y.
  Signature: git( -C \S+)? stash( |$)(?!list|show)
- Class: asked again. Evidence: z.
  Signature: (?i)${"h\u1ecfi l\u1ea1i"}
- Class: prose only, no signature.
- Class: heredoc fed to a shell.
  Signature: rm -rf /fixture
- Class: automatic replay.
  Signature: auto-marker
- Class: late the same UTC day is the next local day.
  Signature: late-utc-marker
- Class: done with open boxes.
  Signature: acceptance boxes still open
- Class: set done by hand.
  Signature: grind\.sh set \S+ done
- Class: a judgment call.
  no-regex: no command or message shows it
- Class: set through a variable.
  Signature: \$G set\b
- Class: quoted heading.
  Signature: #q1
- Class: gate or heading written literally.
  Signature: #q2
- Class: another project or a concurrent call.
  Signature: #q3
- Class: recheck --fresh.
  Signature: #fresh
- Class: a call naming its dir through cd or a variable.
  Signature: #cd
- Class: refused before accepted.
  Signature: #q4
- Class: another feature written literally.
  Signature: #q5
- Class: a refusal with no session id.
  Signature: #q6
- Class: a ticket directly in its feature dir.
  Signature: #flat
- Class: a log only the registry names.
  Signature: #reg
- Class: a recheck that ran and failed.
  Signature: #rf
- Class: a refusal's text carries its status.
  Signature: ^grind\.sh set 09 done: 09-x\.md: 2 acceptance
- Class: a grind call inside sh -c.
  Signature: #shc

## 2026-01-20 - later

- Class: never seen again.
  Signature: nothing-matches-this
- Class: fixed by a commit that reached main later. Evidence: session 0123abcd; commit ${landed} on replay/landed.
  Signature: landed-marker
- Class: fixed by a commit nobody merged. Evidence: commits ${lost}.
  Signature: lost-marker
- Class: fixed by a commit dated behind UTC. Evidence: commit ${west}.
  Signature: west-marker
- Class: broken.
  Signature: (unclosed

## 2026-01-30 - a fix with a backup

Backup of every edited file: ~/.agents/lockin/retro/backups/20260130-101114.

- Class: fixed mid-morning.
  Signature: backup-marker
`);

	const jl = (p: string, rows: unknown[]) => {
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, rows.map((r) => JSON.stringify(r) + "\n").join(""));
	};
	const piBash = (i: string, ts: string, cmd: string, err = false, res = "ok", done = ts) => [
		{ type: "message", timestamp: ts, message: { role: "assistant", content: [{ type: "toolCall", id: i, name: "bash", arguments: { command: cmd } }] } },
		{ type: "message", timestamp: done, message: { role: "toolResult", toolCallId: i, isError: err, content: [{ type: "text", text: res }] } },
	];
	const piUser = (ts: string, txt: string) => ({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: txt }] } });

	const s = path.join(t, "home/.pi/agent/sessions");
	jl(path.join(s, "--p--/a.jsonl"), [piUser("2026-01-05T00:00:00Z", "/lockin build it"),
		...piBash("1", "2026-01-05T00:00:00Z", "ALLOW_LOW_DISK=1 git worktree add ../w"), // before the fix
		...piBash("2", "2026-01-12T00:00:00Z", "ALLOW_LOW_DISK=1 git worktree add ../w2"),
		...piBash("3", "2026-01-12T00:00:00Z", "git stash -q", true, "checkout-guard: `git stash` in /r ..."),
		...piBash("6", "2026-01-12T00:00:00Z", "cat > n.md <<'EOF'\nALLOW_LOW_DISK=1 git worktree add x\nEOF\nwc -l n.md"), // data
		...piBash("7", "2026-01-12T00:00:00Z", "node ~/.agents/hooks/worktree_guard.ts --check 'ALLOW_LOW_DISK=1 git worktree add x'"),
		...piBash("7a", "2026-01-12T00:00:00Z", "python3 ~/.agents/hooks/worktree_guard.py --check 'ALLOW_LOW_DISK=1 git worktree add y'"), // allow-python: test data, a pre-port guard test
		...piBash("8", "2026-01-12T00:00:00Z", "bash <<'EOF'\nrm -rf /fixture\nEOF"),
		...piBash("8a", "2026-01-12T00:00:00Z", "cat > /tmp/r.sh <<'EOF'\nrm -rf /fixture/2\nEOF\nnohup bash /tmp/r.sh > l 2>&1 &"),
		...piBash("8b", "2026-01-12T00:00:00Z", "cat > /tmp/notes.sh <<'EOF'\nrm -rf /fixture/3\nEOF\nwc -l /tmp/notes.sh"),
		...piBash("9", "2026-01-10T10:00:00Z", "echo late-utc-marker"), // 19:00 at +09, the fix day
		...piBash("10", "2026-01-10T20:00:00Z", "echo late-utc-marker"), // 05:00 the next day at +09
		...piBash("12", "2026-01-30T00:00:00Z", "echo backup-marker"), // 09:00 at +09, before the backup
		...piBash("13", "2026-01-30T02:00:00Z", "echo backup-marker"), // 11:00, after it
		...piBash("14", "2026-01-22T00:00:00Z", "echo landed-marker"), // after its section, before the fix reached main
		...piBash("15", "2026-01-26T00:00:00Z", "echo landed-marker"),
		...piBash("16", "2026-01-22T00:00:00Z", "echo lost-marker"),
		...piBash("17", "2026-01-22T00:30:00Z", "echo west-marker #before"), // 09:30 at +09, before the commit
		...piBash("18", "2026-01-22T02:00:00Z", "echo west-marker #after"), // 11:00 at +09
		piUser("2026-01-13T00:00:00Z", "now /replay this session"),
		...piBash("11", "2026-01-13T00:00:00Z", "ALLOW_LOW_DISK=1 git worktree add ../proof")]);
	jl(path.join(s, "--p--/replay.jsonl"), [piUser("2026-01-12T00:00:00Z", "/replay --since 2w"),
		...piBash("4", "2026-01-12T00:00:00Z", "git stash -q")]);
	jl(path.join(s, "subagents/parent/implementer.jsonl"), [piUser("2026-01-12T00:00:00Z", "brief: never say hỏi lại"), // allow-lang: test data, the user's words
		...piBash("5", "2026-01-12T00:00:00Z", "git stash list")]);
	jl(path.join(s, "--p--/auto.jsonl"), [piUser("2026-01-12T00:00:00Z", "/grind x"),
		{ type: "message", timestamp: "2026-01-12T00:00:00Z", message: { role: "assistant", content: [
			{ type: "toolCall", id: "r1", name: "read", arguments: { path: "~/.claude/skills/replay/SKILL.md" } }] } },
		...piBash("20", "2026-01-12T00:00:00Z", "echo auto-marker")]);
	const c = path.join(t, "home/.claude/projects/-p");
	jl(path.join(c, "b.jsonl"), [{ type: "user", timestamp: "2026-01-15T00:00:00Z", message: { role: "user", content: "Hỏi lại đi" } }, // allow-lang: test data, the user's words
		{ type: "assistant", timestamp: "2026-01-15T00:00:00Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git -C r stash" } }] } },
		{ type: "user", timestamp: "2026-01-15T00:00:00Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true,
			content: "PreToolUse:Bash hook error: [node checkout_guard.ts --claude]: checkout-guard: `git stash` ..." }] } }]);
	const hooks = path.join(t, "home/.agents/hooks");
	fs.mkdirSync(hooks, { recursive: true });
	fs.writeFileSync(path.join(hooks, "test-guard.log"), "2026-01-12T01:00:00\tBLOCK\t/r\t'git stash -q'\n2026-01-12T01:00:00\tFULL\t/r\t'git stash'\n");
	// Event logs: one found through a feature dir a pi session names by absolute path, one through a relative path
	// and a Claude Code session's cwd (an integration worktree), one no session names.
	const app = path.join(t, "home/proj/app");
	const evlog = (fd: string, rows: string[][]) => {
		const p = path.join(path.dirname(fd), ".wave-review", path.basename(fd), "EVENTS.tsv");
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, rows.map((r) => r.join("\t") + "\n").join(""));
	};
	const open = (n: string) => `${n}-x.md: 2 acceptance boxes still open`;
	evlog(path.join(app, ".scratch/feat"), [
		["2026-01-05T00:00:00Z", "set done", "07", "1", open("07"), "s1"], // before the fix
		["2026-01-12T00:00:00Z", "set done", "07", "1", open("07"), "s1"],
		["2026-01-12T00:00:00Z", "set done", "07", "1", open("07"), "s1p"], // two sessions' calls refused in that second
		["2026-01-12T00:00:00Z", "set done", "08", "0", "", "s1p"], // accepted
		["2026-01-12T01:00:02Z", "set done", "11", "1", open("11"), "s1p"],
		["2026-01-12T05:00:00Z", "set done", "12", "1", open("12"), "s1p"]]); // hours after the session's call
	// the session names .worktrees/w/.scratch/feat2; grind.sh keeps its log in the main checkout, outside the worktree
	evlog(path.join(app, ".scratch/feat2"), [["2026-01-12T00:00:00Z", "set done", "09", "1", open("09"), "s2"]]);
	evlog(path.join(app, ".scratch/unnamed"), [["2026-01-12T00:00:00Z", "set done", "10", "1", open("10"), "s3"]]);
	jl(path.join(s, "--p--/grind.jsonl"), [{ type: "session", id: "s1", cwd: "/elsewhere" }, piUser("2026-01-12T00:00:00Z", "/grind feat"),
		...piBash("30", "2026-01-12T00:00:00Z", `G=~/.claude/skills/grind/grind.sh; $G set ${app}/.scratch/feat/issues/07-x.md done`, true, open("07"))]);
	// grind.sh calls whose pipe or chain hides the exit status: refused (07 piped, the call made in the second the Event
	// log names; 11 chained) or run (08 accepted; 12 refused at another time; 07 of another feature, written literally).
	const done = (n: string, tail: string, at: string, end: string, f = "feat") =>
		piBash(`${f}${n}`, `2026-01-12T${at}Z`, `grind.sh set .scratch/${f}/issues/${n}-x.md done${tail}`, false, open(n), `2026-01-12T${end}Z`);
	jl(path.join(s, "--p--/pipe.jsonl"), [{ type: "session", id: "s1p", cwd: app }, piUser("2026-01-12T00:00:00Z", "/grind feat"),
		...done("07", " 2>&1 | tail -3", "00:00:00.500", "00:00:02"), ...done("11", '; echo "exit $?"', "01:00:00", "01:00:03"),
		...done("08", " | tail -1", "00:00:00", "00:00:02"), ...done("12", " | cat", "02:00:00", "02:00:01"),
		...done("07", " 2>&1 | tail -1", "00:00:00", "00:00:02", "other")]);
	// The ticket file named through a variable (each shape piped, chained and plain with its error result) meets any
	// refusal of its feature, command and status in its run; a literal ticket file meets only its own.
	const vr: string[][] = [];
	const vcalls: unknown[] = [];
	const vcall = (m: number, cmd: string, refuse: [ticket: string, cmd?: string, sec?: number, session?: string] | null, err = false) => {
		const at = (s: number) => `2026-01-12T06:${pad(m)}:${pad(s)}Z`;
		if (refuse) vr.push([at(refuse[2] ?? 1), refuse[1] ?? "set done", refuse[0], "1", `${refuse[0]}-x.md: not done`, refuse[3] ?? "s4"]);
		vcalls.push(...piBash(`v${m}`, at(0), `G=~/g/grind.sh; ${cmd}`, err, `${refuse?.[0]}-x.md: not done`, at(2)));
	};
	const shapes = [(n: string) => `D=.scratch/vars; T=$D/issues/${n}-x.md; $G set $T done`,
		(n: string) => `F=.scratch/vars; for n in ${n}; do t=$(ls $F/issues/$n-*.md); $G set $t done; done`,
		(n: string) => `$G set $(ls .scratch/vars/issues/${n}-*.md) done`];
	shapes.forEach((shape, i) => [" 2>&1 | tail -3", '; echo "exit $?"', ""].forEach((tail, j) => {
		const n = String(i * 3 + j + 1).padStart(2, "0");
		vcall(i * 3 + j, shape(n) + tail, [n], !tail);
	}));
	vcall(20, "D=.scratch/vars; T=$D/issues/20-x.md; $G set $T in-progress", ["20"]); // another status
	vcall(21, "$G set $(ls .scratch/vars/issues/21-*.md) done | tail -1", ["22"]); // another ticket
	vcall(22, "D=.scratch/other; T=$D/issues/23-x.md; $G set $T done", ["23", "set done", 1, "s9"]); // a concurrent session's
	vcall(23, "D=.scratch/vars; T=$D/issues/24-x.md; $G set $T done | tail -1 #late", ["24", "set done", 3]); // after its run
	evlog(path.join(app, ".scratch/vars"), vr);
	jl(path.join(s, "--p--/vars.jsonl"), [{ type: "session", id: "s4", cwd: app }, piUser("2026-01-12T06:00:00Z", "/grind vars"), ...vcalls]);
	// A feature dir r3 in app and in another project; each call runs 5 s, its refusal (if any) logged in that window.
	const at3 = (m: number, sec: number) => `2026-01-12T07:${pad(m)}:${pad(sec)}Z`;
	const r3: string[][] = [], r3other: string[][] = [], r3calls: unknown[] = [];
	const r3call = (m: number, sec: number, cmd: string, refuse?: [cmd: string, ticket: string, sec: number, rows?: string[][], session?: string],
		err = false, res = "refused") => {
		if (refuse) (refuse[3] ?? r3).push([at3(m, refuse[2]), refuse[0], refuse[1], "1", "refused", refuse[4] ?? "s5"]);
		r3calls.push(...piBash(`r${m}-${sec}`, at3(m, sec), `G=~/g/grind.sh; ${cmd}`, err, res, at3(m, sec + 5)));
	};
	r3call(0, 0, '$G reviewed .scratch/r3 "## Wave 4" r.md #q1', ["reviewed", "## Wave 4", 1, r3, ""]); // no session id: by path
	r3call(1, 0, "F=.scratch/r3; $G reviewed $F '## Wave 4' r.md 2>&1 | tail -1 #q1", ["reviewed", "## Wave 4", 1]);
	r3call(10, 0, "$G finish .scratch/r3 2>&1 | tail -2 #q1", ["finish", "", 1]); // a redirection is no argument
	r3call(11, 0, "$G finish .scratch/r3 #q1", ["finish", "", 1]); // nor is a comment
	r3call(2, 0, "F=.scratch/r3; $G gate $F review x.log | tail -1 #q2 review", ["gate", "review", 1]);
	r3call(3, 0, "F=.scratch/r3; $G gate $F review x.log #q2 another gate", ["gate", "verify", 1]);
	r3call(4, 0, 'F=.scratch/r3; $G reviewed $F "## Wave 4" r.md; echo #q2 another heading', ["reviewed", "## Wave 5", 1]);
	r3call(5, 0, 'F=.scratch/r3; $G gate $F suite "skip: no suite" #q2 skipped', ["gate skip", "suite", 1]);
	r3call(6, 0, "D=.scratch/r3; T=$D/issues/30-x.md; $G tick $T 1 p #q3 other project", ["tick", "30", 1, r3other, ""]);
	r3call(7, 0, "D=.scratch/r3; T=$D/issues/31-x.md; $G tick $T 1 p #q3 started first");
	r3call(7, 2, "D=.scratch/r3; T=$D/issues/32-x.md; $G tick $T 1 p #q3 started nearest", ["tick", "32", 3]);
	r3call(8, 0, "$G tick .scratch/r3/issues/33-x.md 1 p #q3 literal", ["tick", "33", 3]);
	r3call(8, 2, "D=.scratch/r3; T=$D/issues/34-x.md; $G tick $T 1 p #q3 variable");
	// two calls of one session refused in one second: each takes one refusal, not both the nearest
	r3call(19, 0, "D=.scratch/r3; T=$D/issues/45-x.md; $G tick $T 1 p #q3 both refused", ["tick", "45", 2]);
	r3call(19, 1, "D=.scratch/r3; T=$D/issues/46-x.md; $G tick $T 1 p #q3 both refused", ["tick", "46", 2]);
	r3call(9, 0, '$G recheck --fresh .scratch/r3/issues/05-x.md "$PWD" | tail -2 #fresh', ["recheck --fresh", "05", 1]);
	// One session's two calls in one window: the refused one (non-zero exit, or the refusal in its output) takes the
	// refusal, though the accepted one started nearer.
	r3call(12, 0, "D=.scratch/r3; T=$D/issues/36-x.md; $G tick $T 1 p > /dev/null 2>&1 #q4 exit", ["tick", "36", 2], true, "");
	r3call(12, 1, "D=.scratch/r3; T=$D/issues/36-x.md; $G tick $T 2 p | tail -1 #q4 accepted", undefined, false, "ticked 36 box 2");
	r3call(13, 0, "D=.scratch/r3; T=$D/issues/37-x.md; $G tick $T 1 p 2>&1 | tail -1 #q4 text", ["tick", "37", 2]);
	r3call(13, 1, "D=.scratch/r3; T=$D/issues/37-x.md; $G tick $T 2 p | tail -1 #q4 accepted", undefined, false, "ticked 37 box 2");
	// The feature dir's name, when the call writes it, must be the refusal's; also a variable dir named `.` or `$PWD`.
	r3call(14, 0, "$G tick .scratch/r5/issues/38-x.md 1 p | tail -1 #q5 another feature", ["tick", "38", 1]);
	r3call(15, 0, "cd .scratch/r3/issues && $G tick 39-x.md 1 p #q5 no dir", ["tick", "39", 1]);
	r3call(16, 0, '$G gate "$PWD" suite x.log #q5 pwd', ["gate", "suite", 1]);
	// No session id (a log line from before grind.sh wrote one): the call must name the refusal's feature dir path.
	r3call(17, 0, "D=.scratch/r3; T=$D/issues/40-x.md; $G tick $T 1 p #q6 no session, same project", ["tick", "40", 1, r3, ""]);
	r3call(18, 0, "D=.scratch/r3; T=$D/issues/41-x.md; $G tick $T 1 p #q6 no session, path not named", ["tick", "41", 1, r3other, ""]);
	// A ticket directly in its feature dir (no issues/): its feature is that dir, not `.scratch`.
	const flat: string[][] = [];
	r3call(20, 0, "\"$G\" set .scratch/flat/51-x.md done | tail -1 #flat", ["set done", "51", 1, flat]);
	r3call(21, 0, "\"$G\" set .scratch/flat2/52-x.md done | tail -1 #flat another feature", ["set done", "52", 1, flat]);
	evlog(path.join(app, ".scratch/flat"), flat);
	evlog(path.join(app, ".scratch/r3"), r3);
	const otherProj = path.join(t, "home/proj/other");
	evlog(path.join(otherProj, ".scratch/r3"), r3other);
	jl(path.join(s, "--p--/r3.jsonl"), [{ type: "session", id: "s5", cwd: app }, piUser("2026-01-12T07:00:00Z", "/grind r3"), ...r3calls]);
	jl(path.join(s, "--o--/r3.jsonl"), [{ type: "session", id: "s5o", cwd: otherProj }, piUser("2026-01-12T08:00:00Z", "/grind r3"),
		...piBash("o1", "2026-01-12T08:00:00Z", "grind.sh status .scratch/r3")]);
	// Calls that name the feature dir through `cd` or a variable fit by session id; the Event log is found through the
	// bare `.scratch` dir the first one names. One runs in Claude Code (its sessionId).
	const cdp = path.join(t, "home/proj/cdp");
	const at5 = (m: number, sec: number) => `2026-01-12T09:${pad(m)}:${pad(sec)}Z`;
	const cdRows: string[][] = [], cdCalls: unknown[] = [];
	const cdShapes: [cmd: string, logged: string, ticket: string][] = [
		[`cd ${cdp}/.scratch && $G set feat5/issues/41-x.md done 2>&1 | tail -1`, "set done", "41"],
		["cd .scratch; $G set feat5/issues/42-x.md done", "set done", "42"],
		["$G set $PWD/.scratch/feat5/issues/43-x.md done; echo", "set done", "43"],
		["$G gate $HOME/proj/cdp/.scratch/feat5 suite x.log", "gate", "suite"],
		['P=~/proj/cdp; $G reviewed $P/.scratch/feat5 "## Wave 2" r.md | tail -1', "reviewed", "## Wave 2"]];
	cdShapes.forEach(([cmd, logged, ticket], m) => {
		cdRows.push([at5(m, 1), logged, ticket, "1", "refused", "s6"]);
		cdCalls.push(...piBash(`cd${m}`, at5(m, 0), `G=~/g/grind.sh; ${cmd} #cd`, false, "refused", at5(m, 3)));
	});
	cdRows.push([at5(9, 1), "tick", "44", "1", "refused", "s7"]);
	evlog(path.join(cdp, ".scratch/feat5"), cdRows);
	jl(path.join(s, "--cdp--/cd.jsonl"), [{ type: "session", id: "s6", cwd: cdp }, piUser(at5(0, 0), "/grind feat5"), ...cdCalls]);
	jl(path.join(c, "cd.jsonl"), [{ type: "user", timestamp: at5(9, 0), sessionId: "s7", cwd: cdp, message: { role: "user", content: "/grind feat5" } },
		{ type: "assistant", timestamp: at5(9, 0), sessionId: "s7", cwd: cdp, message: { role: "assistant", content: [
			{ type: "tool_use", id: "cd9", name: "Bash", input: { command: "cd $PWD/.scratch/feat5 && ~/g/grind.sh tick issues/44-x.md 1 p #cd" } }] } },
		{ type: "user", timestamp: at5(9, 2), sessionId: "s7", cwd: cdp, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "cd9", is_error: true, content: "refused" }] } }]);
	// The orchestrator's shape from a session started elsewhere names no path that resolves to its Event log: the
	// registry grind.sh writes names it (a registered log since removed is skipped).
	const orch = path.join(t, "home/proj/orch"), registry = path.join(t, "home/.agents/lockin/event-logs.txt");
	evlog(path.join(orch, ".scratch/feat9"), [["2026-01-12T10:00:01Z", "set done", "50", "1", "refused", "s8"]]);
	fs.mkdirSync(path.dirname(registry), { recursive: true });
	fs.writeFileSync(registry, `${path.join(t, "gone/.scratch/.wave-review/x/EVENTS.tsv")}\n${path.join(orch, ".scratch/.wave-review/feat9/EVENTS.tsv")}\n`);
	jl(path.join(s, "--home--/orch.jsonl"), [{ type: "session", id: "s8", cwd: path.join(t, "home") }, piUser("2026-01-12T10:00:00Z", "/grind feat9"),
		...piBash("reg", "2026-01-12T10:00:00Z", `cd ${orch}; F=.scratch/feat9; G=~/g/grind.sh; "$G" set $F/issues/50-x.md done 2>&1 | tail -1 #reg`, false, "refused", "2026-01-12T10:00:02Z")]);
	// A recheck whose commands ran and failed is no refusal: its Event log line has no reason (or, from grind.sh versions
	// that print it there, a `FAIL (<code>): <cmd>` line); only a refusal with a reason blocks.
	const rf = path.join(t, "home/proj/rf"), at6 = (m: number, sec: number) => `2026-01-12T11:${pad(m)}:${pad(sec)}Z`;
	const rfRows: string[][] = [], rfCalls: unknown[] = [];
	([["60", "", "FAIL (2): FULL=1 make test\nrecheck: fail"], ["61", "FAIL (2): FULL=1 make test", "FAIL (2): FULL=1 make test"],
		["62", "test-guard: blocked make test (whole suite)", "recheck: refused"]] as const).forEach(([n, err, res], m) => {
		rfRows.push([at6(m, 1), "recheck", n, "1", err, "s10"]);
		rfCalls.push(...piBash(`rf${n}`, at6(m, 0), `bash ~/g/grind.sh recheck .scratch/rf/issues/${n}-x.md . 'FULL=1 make test' #rf ${n}`, true, res, at6(m, 3)));
	});
	// a grind call a `bash -c` body makes is read as the hooks read that body
	rfRows.push([at6(5, 1), "tick", "63", "1", "63-x.md: box 9 not found (1 boxes)", "s10"]);
	rfCalls.push(...piBash("shc", at6(5, 0), "bash -c 'cd . && ~/g/grind.sh tick .scratch/rf/issues/63-x.md 9 p' | tail -1 #shc", false, "refused", at6(5, 3)));
	evlog(path.join(rf, ".scratch/rf"), rfRows);
	jl(path.join(s, "--rf--/rf.jsonl"), [{ type: "session", id: "s10", cwd: rf }, piUser(at6(0, 0), "/grind rf"), ...rfCalls]);
	jl(path.join(c, "g.jsonl"), [{ type: "user", timestamp: "2026-01-12T00:00:00Z", cwd: path.join(app, ".worktrees/w"), message: { role: "user", content: "/grind feat2" } },
		{ type: "assistant", timestamp: "2026-01-12T00:00:00Z", cwd: path.join(app, ".worktrees/w"), message: { role: "assistant", content: [
			{ type: "tool_use", id: "g1", name: "Bash", input: { command: "grind.sh status .scratch/feat2" } }] } }]);
	const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
	for (const p of walk(path.join(t, "home")).filter((p) => p.endsWith(".jsonl"))) fs.utimesSync(p, 2e9, 2e9); // newer than every fixture fix date

	process.env.TZ = "Asia/Tokyo"; // a fixed zone ahead of UTC with no DST, so UTC and local days differ
	const got = run(log, path.join(t, "home"), registry);
	const checks: [RegExp, string][] = [
		[/RECURRED +2026-01-10 \+1d +L\d+ +override by habit\n {2}--p--\/a\.jsonl:\d+ {2}bash: ALLOW_LOW_DISK=1 git worktree add \.\.\/w2\n(?! {2})/, "override recurred once, after the fix; guard tests (.py and .ts) skipped"],
		[/BLOCKED-2 +2026-01-10 .*stash across worktrees/, "stash blocked twice (pi + claude), replay session skipped, `stash list` ignored"],
		[/RECURRED +2026-01-10 .*asked again\n {2}-p\/b\.jsonl:1 {2}ask: H\u1ecfi l\u1ea1i \u0111i\n(?! {2})/, "the user's ask counts, a subagent brief does not"],
		[/STOPPED +2026-01-20 .*never seen again/, "no match is STOPPED"],
		[/RECURRED +2026-01-25 09:00 +L\d+ +fixed by a commit that reached main later\n {2}--p--\/a\.jsonl:\d+ {2}bash: echo landed-marker\n(?! {2})/,
			"a class naming its fix commit scores from when the commit reached a branch other than replay/* (a fast-forward at the merge), not from its section; a session id is no commit"],
		[/RECURRED +2026-01-20 \+1d +L\d+ +fixed by a commit nobody merged\n {2}--p--\/a\.jsonl:\d+ {2}bash: echo lost-marker\n/,
			"a named commit no branch but replay/* holds keeps the section's time; a stash holding it is no branch"],
		[/RECURRED +2026-01-22 10:00 +L\d+ +fixed by a commit dated behind UTC\n {2}--p--\/a\.jsonl:\d+ {2}bash: echo west-marker #after\n(?! {2})/,
			"a commit date in a zone behind UTC is read in local time"],
		[/BAD-REGEX .*broken/, "a bad regex is reported"],
		[/RECURRED +2026-01-30 10:11 +L\d+ +fixed mid-morning\n {2}--p--\/a\.jsonl:2\d {2}bash: echo backup-marker\n(?! {2})/, "the section's backup time is the fix time"],
		[/no Signature: 2 of 30 classes, 1 with no-regex, 1 with neither:\n {2}L\d+ +2026-01-10 {2}prose only, no signature\n(?! {2})/, "a class with neither Signature nor no-regex is listed, a no-regex one is not"],
		[/unanchored: 25 of 28 classes with a Signature name no fix commit \(`commit <sha>`\), so they score from their section's date:\n {2}L\d+ +2026-01-10 {2}override by habit\n/,
			"a class with a Signature and no commit word is listed as unanchored"],
		[/^(?![\s\S]*unanchored:[\s\S]*fixed by a commit that reached main later)/, "a class naming its fix commit is not listed as unanchored"],
		[/BLOCKED-5 +2026-01-10 .*done with open boxes/, "Event log refusals after the fix block, in every log a session names: not before the fix, not accepted, not unnamed"],
		[/RECURRED +2026-01-10 .*set done by hand\n(?: {2}--p--\/pipe\.jsonl:\d+ {2}bash: grind\.sh set \.scratch\/(?:feat\/issues\/08-x\.md done \| tail -1|feat\/issues\/12-x\.md done \| cat|other\/issues\/07-x\.md done 2>&1 \| tail -1)\n){3}(?! {2})/,
			"a session's grind call the Event log refused (same feature, command, ticket, a time in its run) is a block, piped or chained; one accepted, refused at another time or of another feature ran"],
		[/RECURRED +2026-01-10 .*set through a variable\n {2}--p--\/vars\.jsonl:\d+ {2}bash: .*\$G set \$T in-progress\n {2}.*21-\*\.md\) done \| tail -1\n {2}.*\.scratch\/other;.*\n {2}.*#late\n(?! {2})/,
			"a grind call naming its ticket through a variable ($T, a loop's $(ls ...)) meets a refusal of its feature, command and status in its run, piped, chained or plain; a literal ticket ($(ls .../07-*.md)) only its own"],
		[/BLOCKED-4 +2026-01-10 .*quoted heading\n/, "a quoted argument is one word: a refused `reviewed .scratch/r3 \"## Wave 4\"`, or `reviewed $F '## Wave 4'`, meets its logged heading; `2>&1` and a comment are no arguments"],
		[/RECURRED +2026-01-10 .*gate or heading written literally\n {2}.*#q2 another gate\n {2}.*#q2 another heading\n(?! {2})/,
			"with the feature dir a variable, a gate or wave heading the call writes must be the refused one (`gate $F review` is not a refused verify)"],
		[/RECURRED +2026-01-10 .*another project or a concurrent call\n {2}.*#q3 other project\n {2}.*#q3 started first\n {2}.*#q3 variable\n(?! {2})/,
			"a refusal counts for one call of its session: not a same-named feature dir's of another project; a literal ticket's call, then one not yet refused (two refused in one second each take one), else the call started nearest before it"],
		[/BLOCKED-1 +2026-01-10 .*recheck --fresh\n/, "`recheck --fresh <file>` reads the file after --fresh"],
		[/BLOCKED-6 +2026-01-10 .*a call naming its dir through cd or a variable\n/,
			"a refusal fits a call of its session by session id (pi's header, Claude Code's sessionId), no path resolved: `cd <repo>/.scratch`, `cd .scratch`, `$PWD`, `$HOME`, `$P/.scratch/...`; the Event log found through a bare `.scratch` dir"],
		[/RECURRED +2026-01-10 .*refused before accepted\n {2}.*#q4 accepted\n {2}.*#q4 accepted\n(?! {2})/,
			"of one session's calls fitting a refusal, the refused one (non-zero exit, or the refusal in its output) takes it, not the accepted one started nearer"],
		[/RECURRED +2026-01-10 .*another feature written literally\n {2}.*#q5 another feature\n(?! {2})/,
			"a feature dir name the call writes must be the refusal's; none written (`cd .scratch/r3/issues; $G tick 39-x.md`, `\"$PWD\"`) fits"],
		[/RECURRED +2026-01-10 .*a refusal with no session id\n {2}.*#q6 no session, path not named\n(?! {2})/,
			"a refusal with no session id fits a call naming its feature dir's path, not another project's"],
		[/RECURRED +2026-01-10 .*a ticket directly in its feature dir\n {2}.*#flat another feature\n(?! {2})/,
			"a ticket directly in its feature dir (`.scratch/flat/51-x.md`) reads its feature as that dir, not `.scratch`; another dir's does not fit"],
		[/BLOCKED-1 +2026-01-10 .*a log only the registry names\n/,
			"an Event log only grind.sh's registry names (`cd <repo>; F=.scratch/feat9` from a session started elsewhere) is read"],
		[/RECURRED +2026-01-10 .*a recheck that ran and failed\n {2}.*#rf 60\n {2}.*#rf 61\n(?! {2})/,
			"a recheck whose commands ran and failed (no reason, or a FAIL line) ran the mistake; only a refusal with its reason blocks"],
		[/BLOCKED-1 +2026-01-10 .*a refusal's text carries its status\n/, "a refusal reads `grind.sh set 09 done: <reason>`, its status after the ticket"],
		[/BLOCKED-1 +2026-01-10 .*a grind call inside sh -c\n/, "a grind call in a `bash -c` body is read as the hooks unwrap it"],
		[/RECURRED .*heredoc fed to a shell\n {2}.*bash: bash <<'EOF' rm -rf \/fixture EOF\n {2}.*\/tmp\/r\.sh <<'EOF' rm -rf \/fixture\/2.*\n(?! {2})/,
			"a heredoc fed to bash, or written to a script the command runs, is a command; a note is not"],
		[/STOPPED .*automatic replay/, "an automatic replay is cut at the replay skill read"],
		[/RECURRED .*next local day\n {2}--p--\/a\.jsonl:\d+ {2}bash: echo late-utc-marker\n(?! {2})/, "days compare in local time"],
		[/app {2}replay\/lost {2}\w+/, "unmerged replay branch listed"],
	];
	const bad = checks.filter(([re]) => !re.test(got)).map(([, why]) => why);
	if (got.includes("replay/merged")) bad.push("a merged replay branch is listed");
	// The command line: the default registry is <home>/.agents/lockin/event-logs.txt, and an entry it cannot read (a
	// folder, no permission) is skipped with one warning each.
	const noRead = path.join(t, "noread.tsv");
	fs.writeFileSync(noRead, "x\n");
	fs.chmodSync(noRead, 0);
	fs.appendFileSync(registry, `${t}\n${noRead}\n`);
	const cliEnv = { ...process.env, TZ: "Asia/Tokyo" };
	delete cliEnv.GRIND_EVENT_LOGS;
	const cli = spawnSync(process.execPath, [import.meta.filename, "--log", log, "--home", path.join(t, "home")], { env: cliEnv, encoding: "utf8" });
	if (cli.status !== 0 || !/BLOCKED-1 +2026-01-10 .*a log only the registry names\n/.test(cli.stdout)) bad.push(`the command line reads <home>/.agents/lockin/event-logs.txt by default: exit ${cli.status}\n${cli.stdout}${cli.stderr}`);
	const warned = cli.stderr.split("\n").filter(Boolean);
	if (warned.length !== 2 || !warned[0].includes(t) || !warned[1].includes(noRead)) bad.push(`an unreadable Event log is skipped with one warning each: ${cli.stderr}`);
	const literals: [string, string | null][] = [["'git stash -q'", "git stash -q"], [String.raw`"it's \\ a\tb \x41\u00e9"`, "it's \\ a\tb Aé"], [String.raw`'a\'`, null], ["'a'b'", null]]; // allow-lang: test data, a \u escape
	for (const [lit, want] of literals) if (pyString(lit) !== want) bad.push(`hook log literal ${lit} reads as ${JSON.stringify(pyString(lit))}`);
	fs.rmSync(t, { recursive: true, force: true });
	if (bad.length) {
		console.log(got);
		console.log("selftest FAIL: " + bad.join("; "));
		return 1;
	}
	console.log(`selftest ok: ${checks.length + 1 + literals.length} checks`);
	return 0;
}

const a = process.argv.slice(2);
if (a[0] === "--selftest") process.exit(selftest());
const opts = new Map<string, string>();
for (let i = 0; i + 1 < a.length; i += 2) opts.set(a[i], a[i + 1]);
const home = opts.get("--home") ?? os.homedir();
process.stdout.write(run(opts.get("--log") ?? path.join(os.homedir(), ".agents/lockin/retro/log.md"), home,
	process.env.GRIND_EVENT_LOGS || path.join(home, ".agents/lockin/event-logs.txt")));
