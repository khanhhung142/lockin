/**
 * Block waits that can outlast what they wait for. Shared by Claude Code, Cursor and pi.
 *
 * - A blind long sleep (`sleep N`, N >= 60 s) keeps waiting after the thing it waits for has finished or failed: an
 *   implementer slept 1700 s after its test had already failed, and four sessions slept 120-295 s at a time (retro 2026-12-07).
 * - A `kill -STOP` with a `curl` or `grpcurl` and no max time while the process is stopped can wait forever: a reviewer
 *   stopped a fake server, then curled that same process; the call hung 5 h 14 min (retro 2026-12-12).
 * - A `while`/`until` poll loop with a `sleep` and no deadline (a counter it compares, `timeout N` around the command
 *   that runs it, or a clock check beside its condition) waits forever when its condition never comes:
 *   `until [ "$(date -u +%H%M)" -ge 0900 ]; do sleep 50; done`, and so does a `while True` poll in a heredoc script
 *   the same command runs in the foreground, with no clock or compared counter (`hold.py`, retro 2026-12-12).
 *
 * `~/.agents/bin/waitfor.sh` returns as soon as a process exits, a log line appears or a port answers, and gives up at
 * its `--timeout`. Sleeps under 60 s pass, and so do loops over input (`while read`) and loops sent to the background.
 * A blind wait with nothing to watch names its reason: `ALLOW_SLEEP="<reason>" <command>`, logged to
 * ~/.agents/hooks/overrides.log; a `kill -STOP` has no override, since `curl -m <s>` costs nothing.
 *
 * Modes (stdin = the tool's hook JSON), same contract as test_guard.ts:
 *   --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
 *   --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
 *   --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
 *   --selftest run the asserts below
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type Block, escapeRe, pyRepr, reason, record, runGuard, setLog, stamp, valid } from "./overrides.ts";
import { dropHeredocs, HEREDOC, QUOTED, unwrapShellC } from "./test_guard.ts";

let LOG = join(homedir(), ".agents", "hooks", "wait-guard.log");
const LIMIT = 60;
// Command position: line start, after ;&|(){} or do/then/else/!, env assignments, a launcher.
const AT = String.raw`(?:^|[;&|(){}\n]|\b(?:do|then|else|time|nohup|exec|command|sudo)\s|!\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*`;
// sleep in command position with literal durations only: `sleep $N` cannot be judged from the text and passes.
// Each duration is matched atomically (`(?=(x))\2`, JavaScript has no possessive `x++`): split freely, a long run of
// digits before a letter took exponential time, and pi runs the guards in its own process with no time limit.
const SLEEP =
	/(?:^|[;&|(){}\n]|\b(?:do|then|else|time|nohup|exec|command)\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*sleep\s+((?:(?=(\d+(?:\.\d+)?[smhd]?))\2\s*)+)(?=$|[;&|)}\n])/g;
const UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };
const EXAMPLE = "go test ./internal/x/... > /tmp/t.log 2>&1 & ~/.agents/bin/waitfor.sh --pid $! --log /tmp/t.log --timeout 1800";
// Any sleep, literal or not, in command position: a loop body that has one polls.
const ANY_SLEEP = new RegExp(`${AT}(?:\\S*/)?sleep\\b`);
const SIGNAL = (sig: string) => new RegExp(`${AT}(?:\\S*/)?(?:kill|pkill|killall)\\s+[^;&|\\n)]*?(?:-(?:SIG)?${sig}|-s\\s+(?:SIG)?${sig})\\b`, "g");
const STOP = SIGNAL("STOP");
const CONT = SIGNAL("CONT");
const CURL = new RegExp(`${AT}(?:\\S*/)?(curl|grpcurl)\\b`, "g");
// curl's `-m 5`, `-sSm5`, `-m "$T"`, `--max-time 5`, grpcurl's `-max-time 5`; `--connect-timeout` is no limit on a
// stopped server, whose kernel still accepts the connection.
const MAX_TIME = /(?:^|\s)(?:--?max-time(?:[=\s]|$)|-[A-Za-z]*m\s*[\d$"'])/;
// `timeout [-k 5] [--signal=KILL] 30 ` in command position: whatever command follows has a deadline.
const TIMEOUT = String.raw`${AT}g?timeout\s+(?:-[ks]\s+\S+\s+|-\S+\s+)*[\d.]+[smhd]?\s+`;
const TIMEOUT_BEFORE = new RegExp(`${TIMEOUT}$`);
// ... and a group (an unwrapped `sh -c` body) opening later in that command runs under it:
// `timeout 60 docker exec db sh -c (`
const TIMEOUT_WRAP = new RegExp(`${TIMEOUT}[^;&|\\n(){}]*$`);
const KEYWORD = /(?<=(?:^|[;&|(){}\n])[ \t]*|\b(?:do|then|else)\s+)(while|until|for|select|do|done)\b/g;
const READ = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*read\b/;
// after a loop or group: redirections, then a lone `&` (not &&, &>, >&)
const BACKGROUND = /^(?:\s*\d*(?:<|>>?)&?\s*[^\s;&|()]+)*\s*&(?![&>])/;
const CLOCK = /\$\{?SECONDS\b|\bdate\s+(?:-u\s+)?["']?\+%s/;
const EXIT = new RegExp(`${AT}(?:break|exit|return)\\b`);
const PY_POLL = /^\s*while\s+(?:True|1)\s*:/m;
const PY_DEADLINE = /\btime\.(?:time|monotonic|perf_counter)\(|\b(?:monotonic|perf_counter)\(|\bdeadline\b|signal\.alarm\(|datetime\.now\(/i;
const RUNS_SCRIPT = new RegExp(String.raw`(?:^|[\s;&|(/])(?:python3?|node|ruby|perl|bash|sh|zsh)(?![\w.-])[^|;&\n]*$`); // allow-python: "the interpreters a heredoc script runs under"

export type Finding =
	| { rule: "sleep"; seconds: number }
	| { rule: "stop"; call: string }
	| { rule: "loop"; loop: string }
	| { rule: "poll"; script: string };

function seconds(args: string): number {
	let s = 0;
	for (const [, n, u] of args.matchAll(/(\d+(?:\.\d+)?)([smhd]?)/g)) s += Number(n) * UNIT[u];
	return s;
}

/** `s` with the quoted spans `which` picks masked to x, same length so indices line up with `s`. */
function mask(s: string, which = (_q: string) => true): string {
	return s.replace(QUOTED, (q) => (which(q) ? q[0] + "x".repeat(q.length - 2) + q.at(-1) : q));
}

/** The end of the simple command that starts at `i` of `s` (single-quoted spans masked): the first `;`, `&`, `|` or
 * newline outside double quotes and `$(...)`, or a `)` that closes what was open before `i`. */
function commandEnd(s: string, i: number): number {
	let dq = false, depth = 0;
	for (; i < s.length; i++) {
		const c = s[i];
		if (c === "\\") i++;
		else if (c === '"') dq = !dq;
		else if (dq) continue;
		else if (c === "(") depth++;
		else if (c === ")" && depth-- === 0) return i;
		else if (depth === 0 && /[;&|\n]/.test(c) && !(c === "&" && (/[<>]/.test(s[i - 1]) || s[i + 1] === ">"))) return i; // `2>&1`, `&>f` redirect
	}
	return s.length;
}

/** Whether the pipeline whose command ends at `i` of the masked `s` is sent to the background with a lone `&`. */
function backgrounded(s: string, i: number): boolean {
	let e = commandEnd(s, i);
	while (s[e] === "|" && s[e + 1] !== "|") e = commandEnd(s, e + 1);
	return s[e] === "&" && s[e + 1] !== "&";
}

/** Matching `(...)` and `{ ...; }` pairs of the masked code, as [open, close]. */
function groups(code: string): [number, number][] {
	const out: [number, number][] = [], open: [string, number][] = [];
	for (let i = 0; i < code.length; i++) {
		const c = code[i];
		if (c === "(" || (c === "{" && /\s/.test(code[i + 1] ?? "") && code[i - 1] !== "$")) open.push([c, i]);
		else if ((c === ")" && open.at(-1)?.[0] === "(") || (c === "}" && open.at(-1)?.[0] === "{")) out.push([open.pop()![1], i]);
	}
	return out;
}

/** The first `kill -STOP` call that can hang: a curl or grpcurl with no max time while a process is stopped (after a
 * `kill -STOP`, before the next `kill -CONT`), or in a function such a stretch calls. shortcut: a curl inside a sourced
 * helper or a variable (`$G -plaintext ...`) is not seen; the real hang curled in the command itself. */
function stoppedCall(cmd: string): string | null {
	const code = mask(cmd, (q) => q[0] === "'"); // double quotes kept: `"$(curl ...)"` runs a curl
	const masked = mask(cmd);
	const stops = [...masked.matchAll(STOP)].map((m) => m.index + m[0].length);
	if (!stops.length) return null;
	const conts = [...masked.matchAll(CONT)].map((m) => m.index);
	const stopped = (p: number) => stops.some((s) => s <= p && !conts.some((c) => c > s && c < p));
	const pairs = groups(masked);
	const fns = [...masked.matchAll(/(?:^|[;&|\n{(])\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{/g)].map((m) => {
		const open = m.index + m[0].length - 1;
		return { name: m[1], open, close: pairs.find(([o]) => o === open)?.[1] ?? code.length };
	});
	const calledWhileStopped = (name: string) =>
		[...masked.matchAll(new RegExp(`${AT}${escapeRe(name)}(?=\\s|$|[;&|)])`, "g"))].some((m) => stopped(m.index + m[0].length));
	for (const m of code.matchAll(CURL)) {
		const at = m.index + m[0].length - m[1].length;
		const call = code.slice(at, commandEnd(code, at));
		if (MAX_TIME.test(call) || TIMEOUT_BEFORE.test(masked.slice(0, at))) continue;
		if (pairs.some(([o, c]) => o < at && at < c && TIMEOUT_WRAP.test(masked.slice(0, o)))) continue; // `timeout 60 bash -c 'curl ...'`
		const fn = fns.find((f) => f.open < at && at < f.close);
		if (fn ? calledWhileStopped(fn.name) : stopped(at)) return cmd.slice(at, at + call.length);
	}
	return null;
}

/** The first `while`/`until` poll loop with no deadline, as written, or null. A poll has a `sleep` in its body; a
 * deadline is a counter the loop changes and compares, a `timeout [opts] N` around the command that holds it
 * (`timeout 60 docker exec db sh -c ...`), or a clock check (`$SECONDS`, `date +%s`) beside another way out. A clock check alone is a blind wait until a time. Passes: `while read` (input
 * ends it) and a loop in the background (`done &`, `( ... ) &`), which never holds the call; a background loop that
 * never ends leaks a process instead. */
function blindLoop(cmd: string, code: string): string | null {
	const loops: { kind: string; start: number; doAt: number; end: number }[] = [], stack: typeof loops = [];
	for (const m of code.matchAll(KEYWORD)) {
		const top = stack.at(-1);
		if (m[1] === "do") {
			if (top && top.doAt < 0) top.doAt = m.index + 2;
		} else if (m[1] === "done") {
			const l = stack.pop();
			if (l && l.doAt >= 0) loops.push({ ...l, end: m.index });
		} else stack.push({ kind: m[1], start: m.index, doAt: -1, end: -1 });
	}
	const pairs = groups(code);
	for (const l of loops) {
		if (l.kind !== "while" && l.kind !== "until") continue;
		const cond = code.slice(l.start + l.kind.length, l.doAt - 2), body = code.slice(l.doAt, l.end);
		if (!ANY_SLEEP.test(body) || READ.test(cond)) continue;
		const around = pairs.filter(([o, c]) => o < l.start && c >= l.end + 4);
		if (BACKGROUND.test(code.slice(l.end + 4)) || around.some(([, c]) => BACKGROUND.test(code.slice(c + 1)))) continue;
		if (around.some(([o]) => TIMEOUT_WRAP.test(code.slice(0, o)))) continue;
		const text = cmd.slice(l.start, l.end + 4); // unmasked: `[ "$n" -ge 60 ]` compares inside quotes
		const counted = [...text.matchAll(/\b([A-Za-z_]\w*)=\$\(\(\s*\$?\{?([A-Za-z_]\w*)\}?\s*[-+]|\(\(\s*\$?([A-Za-z_]\w*)\s*(?:\+\+|--|[-+]=)|\(\(\s*(?:\+\+|--)\s*([A-Za-z_]\w*)|\blet\s+"?([A-Za-z_]\w*)\s*(?:\+\+|--|[-+]=)|\$\(\(\s*([A-Za-z_]\w*)\s*(?:\+\+|--|[-+]=)/g)]
			.map((m) => (m[1] && m[1] === m[2] ? m[1] : m[3] ?? m[4] ?? m[5] ?? m[6]))
			.filter(Boolean)
			.some((v) => new RegExp(String.raw`\$\{?${v}\}?"?\s*(?:-(?:ge|gt|le|lt|eq|ne)\b|[<>]=?)|(?:-(?:ge|gt|le|lt|eq|ne)|[<>]=?)\s*"?\$\{?${v}\b|\(\([^()]*\b${v}\b\s*(?:[<>]=?|==|!=)|\(\([^()]*(?:[<>]=?|==|!=)\s*\$?${v}\b`).test(text));
		if (counted) continue;
		if (CLOCK.test(text) && (/\|\||&&/.test(cond.replace(CLOCK, "")) || EXIT.test(body))) continue;
		return text;
	}
	return null;
}

/** A Python counter the poll changes (`n += 1`) and compares (`if n > 30: break`), the bash rule's counted deadline. */
function pyCounted(body: string): boolean {
	return [...body.matchAll(/^\s*([A-Za-z_]\w*)\s*[-+]=\s*\d/gm)].some(([, v]) =>
		new RegExp(String.raw`\b${v}\s*(?:[<>]=?|==|!=)|(?:[<>]=?|==|!=)\s*${v}\b`).test(body));
}

/** A heredoc script the command runs (fed to an interpreter, or written to a file the command then names) that polls
 * with `while True:` and `sleep(`, reads no clock or deadline, compares no counter, and is not sent to the background.
 * shortcut: Python only, the shape seen (`hold.py`). */
function blindPoll(cmd: string): string | null {
	for (const m of cmd.matchAll(HEREDOC)) {
		const bodyStart = m.index + m[0].length;
		const end = new RegExp(`^${m[1] ? "\\t*" : ""}${escapeRe(m[3])}[ \\t]*$`, "m").exec(cmd.slice(bodyStart));
		const body = cmd.slice(bodyStart, end ? bodyStart + end.index : cmd.length);
		if (!PY_POLL.test(body) || !/\bsleep\(/.test(body) || PY_DEADLINE.test(body) || pyCounted(body)) continue;
		const before = cmd.slice(cmd.lastIndexOf("\n", m.index - 1) + 1, m.index);
		if (RUNS_SCRIPT.test(before)) { // fed to an interpreter; a `> f` after the tag redirects its output
			if (!backgrounded(mask(m[4]), 0)) return "a heredoc script";
			continue;
		}
		const file = (before.match(/>\s*([^\s;&|<>]+)\s*$/) ?? m[4].match(/^[^;&|]*?>\s*([^\s;&|<>]+)/))?.[1];
		const after = end ? mask(cmd.slice(bodyStart + end.index + end[0].length)) : "";
		const name = file?.split("/").at(-1);
		const run = name && new RegExp(String.raw`(?:\b(?:python3?|node|ruby|perl|bash|sh|zsh)(?:\s+-\S+)*\s+|(?:^|[\s;&|(])\./)(?:\S*/)?${escapeRe(name)}(?=[\s;&|)]|$)`, "m").exec(after); // allow-python: "the interpreters a written script runs under"
		if (run && !backgrounded(after, run.index + run[0].length)) return file!; // allow-python: "`python3 srv.py &` holds nothing, as `done &`"
	}
	return null;
}

/** What makes the command a wait with no end, or null; a reasoned ALLOW_SLEEP covers every rule but `kill -STOP`. */
export function verdict(cmd: string): Finding | null {
	const call = stoppedCall(unwrapShellC(dropHeredocs(cmd)));
	if (call !== null) return { rule: "stop", call };
	// Quoted text is masked, not dropped, so `echo "sleep 600"` stays an argument.
	const bare = unwrapShellC(dropHeredocs(cmd));
	const code = mask(bare);
	let longest = 0;
	for (const m of code.matchAll(SLEEP)) longest = Math.max(longest, seconds(m[1]));
	const loop = blindLoop(bare, code);
	const script = loop === null ? blindPoll(cmd) : null;
	const found: Finding | null = longest >= LIMIT ? { rule: "sleep", seconds: longest }
		: loop !== null ? { rule: "loop", loop }
		: script !== null ? { rule: "poll", script }
		: null;
	if (found === null) return null;
	const why = reason(cmd, "ALLOW_SLEEP");
	if (why !== null && valid(why)) {
		record(why, cmd);
		return null;
	}
	return found;
}

/** Python's `f"{x:g}"`: 6 significant digits rounded half to even, trailing zeros dropped, exponent form below 1e-4
 * or from 1e6 (`1e+06`). */
export function pyG(x: number): string {
	if (!Number.isFinite(x)) return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
	if (x === 0) return Object.is(x, -0) ? "-0" : "0";
	const [m, e] = Math.abs(x).toExponential(99).split("e"); // every digit of the double, up to 100
	const all = m.replace(".", "");
	let digits = all.slice(0, 6);
	let exp = Number(e);
	const rest = all.slice(6);
	if (rest[0] > "5" || (rest[0] === "5" && (/[1-9]/.test(rest.slice(1)) || Number(digits.at(-1)) % 2 === 1))) {
		digits = String(Number(digits) + 1);
		if (digits.length > 6) [digits, exp] = [digits.slice(0, 6), exp + 1];
	}
	const strip = (s: string) => s.replace(/0+$/, "").replace(/\.$/, "");
	let out: string;
	if (exp < -4 || exp >= 6) {
		const mant = strip(digits[0] + "." + digits.slice(1));
		out = `${mant}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
	} else {
		const s = exp >= 0 ? digits.slice(0, exp + 1) + "." + digits.slice(exp + 1) : "0." + "0".repeat(-exp - 1) + digits;
		out = strip(s);
	}
	return (x < 0 ? "-" : "") + out;
}

function message(f: Finding, cmd = ""): string {
	const why = reason(cmd, "ALLOW_SLEEP");
	const refused = why !== null && f.rule !== "stop" ? `\`ALLOW_SLEEP=${why}\` is not a reason. ` : "";
	const waitfor = `waitfor.sh returns as soon as it holds, gives up at its \`--timeout\` and prints the log tail: \`${EXAMPLE}\` ` +
		`(also \`--log <file> --until 'PASS|FAIL|panic'\`, \`--port <n>\`; exit 124 on timeout).`;
	const allow = (what: string, sep = " ") => `With nothing to watch, name the reason: \`ALLOW_SLEEP="<reason>"${sep}${what}\` (logged to ~/.agents/hooks/overrides.log).`;
	if (f.rule === "stop") {
		return `wait-guard: \`${f.call.slice(0, 120)}\` runs while a process is stopped by \`kill -STOP\` and has no max time, so it waits ` +
			`forever when it reaches the stopped process, directly or through the service it calls (retro 2026-12-12: a reviewer ` +
			`curled the fake server it had stopped, and the call hung 5 h 14 min). Give every curl or grpcurl a max time ` +
			`(\`curl -m 10\`, \`grpcurl -max-time 10\`, or \`timeout 10 curl ...\`), or \`kill -CONT\` before calling. ` +
			`To wait for something while it is stopped, use ~/.agents/bin/waitfor.sh with its \`--timeout\`.`;
	}
	if (f.rule === "loop") {
		return `wait-guard: ${refused}the poll loop \`${f.loop.replace(/\s+/g, " ").slice(0, 120)}\` has no deadline, so it waits forever ` +
			`when its condition never comes, and a clock check alone is a blind sleep until that time (retro 2026-12-12: a reviewer's ` +
			`\`until [ "$(date -u +%H%M)" -ge 0900 ]; do sleep 50; done\`). Wait with ~/.agents/bin/waitfor.sh instead; ${waitfor} ` +
			`Or bound the loop: a counter (\`for i in $(seq 60); do <check> && break; sleep 5; done\`), or \`timeout 300 bash -c '<loop>'\`. ` +
			allow("; <loop>", "");
	}
	if (f.rule === "poll") {
		return `wait-guard: ${refused}${f.script} polls with \`while True:\` and \`sleep()\` and reads no clock, so it waits forever ` +
			`when what it polls for never comes (retro 2026-12-12: \`hold.py\` polled a stopped fake server until killed by hand). ` +
			`Give it a deadline (\`end = time.monotonic() + 60\` and \`if time.monotonic() > end: sys.exit("timed out")\`), or wait ` +
			`with ~/.agents/bin/waitfor.sh. ${allow("<command>")}`;
	}
	return (
		`wait-guard: ${refused}a blind \`sleep ${pyG(f.seconds)}\` keeps waiting after what you wait for has finished or failed ` +
		`(retro 2026-12-07: an implementer slept 1700 s after its test had failed). Wait for the condition instead; ${waitfor} ` +
		`A polling loop with \`sleep\` under ${LIMIT} s and a deadline passes. ${allow(`sleep ${pyG(f.seconds)}`)}`
	);
}

const SHORT: Record<Finding["rule"], (f: any) => string> = {
	sleep: (f) => `blind sleep ${pyG(f.seconds)}s`,
	stop: () => "kill -STOP then a call with no max time",
	loop: () => "poll loop with no deadline",
	poll: () => "while True poll with no deadline",
};

function log(cmd: string): void {
	try {
		appendFileSync(LOG, `${stamp()}\tBLOCK\t${process.cwd()}\t${pyRepr([...cmd].slice(0, 300).join(""))}\n`);
	} catch {}
}

function block(cmd: string): Block | null {
	const f = verdict(cmd);
	if (f === null) return null;
	log(cmd);
	return { agent: message(f, cmd), user: `wait-guard: ${SHORT[f.rule](f)}` };
}

/** The block message `--check` prints, or null to allow, logging as the hook does; pi's guards extension calls it in process. */
export function check(cmd: string): string | null {
	return block(cmd)?.agent ?? null;
}

// Selftest cases, exported so a run of the previous wait_guard.ts can show which ones it got wrong.
export const CASES: { block: [Finding["rule"], string][]; allow: string[] } = {
	block: [
		// the real ones (retro 2026-12-07)
		["sleep", "sleep 1700"],
		["sleep", "sleep 240; tail -20 /tmp/x.log"],
		["sleep", "cd srv && sleep 295 && tail -5 test.log"],
		["sleep", "sleep 120\ntail /tmp/a.log"],
		["sleep", "ls; sleep 150"],
		["sleep", "sleep 2m"],
		["sleep", "sleep 1m 30s"],
		["sleep", "sleep 60"],
		["sleep", "(sleep 90; tail x.log)"],
		["sleep", "while ! grep -q DONE x.log; do sleep 120; done"],
		["sleep", "for i in 1 2 3; do curl -s localhost:8080 && break; sleep 300; done"],
		["sleep", "nohup sleep 600"],
		["sleep", "X=1 sleep 61"],
		["sleep", "bash -c 'sleep 600; tail x.log'"],
		["sleep", "ALLOW_SLEEP=1 sleep 300"],
		["sleep", "ALLOW_SLEEP= sleep 300"],
		["sleep", 'ALLOW_SLEEP="$REASON" sleep 300'], // an unexpanded variable
		["sleep", "ALLOW_SLEEP='tbd' sleep 300"], // a placeholder word
		// kill -STOP, then a call with no max time while stopped (retro 2026-12-12, the evidence's shape)
		["stop", '. env.sh; { echo "## held"; kill -STOP $RTPID; turns $C\nURL=$(curl -s "$FRT/_control/executes?id=2" | jq -r .url)\ncurl -s -X POST "$URL" --data-binary @n.json\nkill -CONT $RTPID; sleep 3; } 2>&1 | tee out.txt'],
		["stop", "kill -STOP $GB; grpcurl -plaintext -d '{}' 127.0.0.1:19714 svc/SendInput; kill -CONT $GB"],
		["stop", "kill -SIGSTOP 4242; curl --connect-timeout 2 localhost:1/x; kill -SIGCONT 4242"], // connect-timeout is no max time
		["stop", "pkill -STOP -f fakeserver && curl -s localhost:9/x"],
		["stop", "kill -s STOP $P\necho \"code $(curl -s -o /dev/null -w '%{http_code}' $API/x)\"\nkill -s CONT $P"],
		["stop", "c() { echo \"$1 $(curl -s $API$2)\"; }\nc ok /a\nkill -STOP $P\nc down /b\nkill -CONT $P"], // a function called while stopped
		["stop", "ALLOW_SLEEP='the fake server is stopped on purpose' kill -STOP $P; curl -s x; kill -CONT $P"], // no override
		["stop", "kill -STOP $P; timeout 60 bash -c 'echo up'; curl -s x; kill -CONT $P"], // the timeout wraps another command
		// poll loops with no deadline (retro 2026-12-12 and the 30-day corpus)
		["loop", 'until [ "$(date -u +%H%M)" -ge 0900 ]; do sleep 50; done; date -u'],
		["loop", "while [ $(date -u +%s) -lt $T ]; do sleep 30; done"], // a clock alone is a blind wait
		["loop", "until curl -sf localhost:8080/health; do sleep 5; done"],
		["loop", "while kill -0 $PID 2>/dev/null; do sleep 30; done; tail x.log"],
		["loop", "while pgrep -f recheck.sh >/dev/null; do sleep 30; done"],
		["loop", 'until grep -qE "PASS|FAIL" /tmp/t.out 2>/dev/null; do sleep 5; done'],
		["loop", "while :; do grep -q DONE x.log && break; sleep 0.1; done"],
		["loop", "until [ -s a.out ] && [ -s b.out ]; do sleep 2; done; tail a.out b.out"],
		["loop", "i=0; while ! grep -q ok x.log; do i=$((i+1)); sleep 2; done"], // counted, never compared
		["loop", "bash -c 'until grep -q ok x.log; do sleep 2; done'"],
		["loop", "ALLOW_SLEEP=tbd; until grep -q ok x.log; do sleep 2; done"],
		["loop", "timeout 60 docker exec db sh -c 'pg_isready'; until grep -q ok x.log; do sleep 2; done"], // the timeout wraps another command
		// a while True poll in a heredoc script the command runs (retro 2026-12-12: hold.py)
		["poll", "cat > $D/hold.py <<'PY'\nimport time, urllib.request\nwhile True:\n    if urllib.request.urlopen(U, timeout=2).read(): break\n    time.sleep(0.005)\nPY\npython3 $D/hold.py 12 $PID > /tmp/h.txt"],
		["poll", "python3 - <<'EOF'\nimport os, time\nwhile True:\n    if os.path.exists('/tmp/done'): break\n    time.sleep(1)\nEOF"], // allow-python: "test data, a heredoc script"
		["poll", "python3 - <<'PY' > h.txt\nimport time\nwhile True:\n    time.sleep(1)\nPY"], // allow-python: "test data, its output redirected, not the script written"
		["poll", "cat > s.py <<'PY'\nwhile True:\n    time.sleep(1)\nPY\npython3 s.py 2>&1 | tee s.log"], // allow-python: "test data, a redirect's & is no background"
		["poll", "python3 - <<'PY'\nimport time\nn = 0\nwhile True:\n    n += 1\n    print(n)\n    time.sleep(1)\nPY"], // allow-python: "test data, counted but never compared"
	],
	allow: [
		"sleep 5",
		"sleep 59",
		"sleep 0.5; curl localhost:8080",
		"sleep $N",
		"grep -n 'sleep 300' scripts/*.sh",
		'echo "sleep 600"',
		"git commit -m 'drop sleep 120 from the wait loop'",
		"python3 -c 'import time; time.sleep(300)'", // allow-python: test data, a sleep the guard passes
		"cat > notes.md <<'EOF'\nsleep 300\nEOF",
		"rg -n sleep src | head",
		'ALLOW_SLEEP="rate limit resets in 2 min, no signal to watch" sleep 120',
		"~/.agents/bin/waitfor.sh --pid 123 --timeout 1800",
		// kill -STOP with every call bounded, or after the resume
		"kill -STOP $P; curl -s -m 3 localhost:9/x; kill -CONT $P",
		"kill -STOP $P; curl -sSm5 localhost:9/x; curl --max-time=5 x; grpcurl -max-time 20 -plaintext h:1 s/M; kill -CONT $P",
		"kill -STOP $P; timeout 10 curl -s x; kill -CONT $P",
		"kill -STOP $P; timeout 60 bash -c 'curl -s x'; kill -CONT $P", // review 1: a timeout around the shell that runs the curl
		"kill -STOP $P; timeout -k 5 10 curl -s x; kill -CONT $P",
		"kill -STOP $P; curl -s x 2>&1 -m 5; kill -CONT $P", // a redirect's & does not end the call
		'kill -STOP $P; curl -m "$T" x; curl -sm $T y; curl -m \'5\' z; kill -CONT $P', // review 1: a quoted or variable max time
		"kill -STOP 46657; node focus.mjs light 1440; kill -CONT 46657; curl -s -m 3 http://127.0.0.1:19710/bot && echo alive",
		"curl -s $API/before; kill -STOP $P; node probe.mjs; kill -CONT $P; curl -s $API/after",
		"c() { curl -s $API$1; }; c /a; kill -STOP $P; node x.mjs; kill -CONT $P; c /b", // the function runs only while resumed
		"cat > s.mjs <<'EOF'\nexecSync('kill -STOP 2882'); await fetch(u)\nEOF\nnode s.mjs", // a script's own waits are its business
		"grep -n 'kill -STOP' notes.md; curl -s x",
		// loops with a deadline, over input, or in the background
		"for i in $(seq 1 60); do grep -q ok x.log && break; sleep 5; done",
		"n=0; until curl -sf localhost:8080/health || [ $n -ge 60 ]; do n=$((n+1)); sleep 2; done",
		'i=0; while ! grep -q ok x.log; do ((i++)); [ "$i" -gt 30 ] && break; sleep 2; done',
		"END=$(( $(date +%s) + 300 )); until grep -q ok x.log || [ $(date +%s) -gt $END ]; do sleep 5; done",
		"until grep -q ok x.log; do [ $SECONDS -gt 300 ] && break; sleep 5; done",
		"timeout 300 bash -c 'until curl -sf localhost:8080/health; do sleep 5; done'",
		"timeout 60 docker exec db sh -c 'until pg_isready; do sleep 1; done'", // review 1: a timeout around the command that holds the loop
		"timeout -k 5 30 bash -c 'until curl -sf x; do sleep 2; done'",
		"timeout --signal=KILL 30 bash -c 'until curl -sf x; do sleep 2; done' 2>&1 | tail -3",
		"while read -r f; do adb pull $f; sleep 1; done < files.txt",
		"ls | while IFS= read -r f; do echo $f; sleep 0.2; done",
		"( while [ ! -f /tmp/stop ]; do uptime >> load.log; sleep 30; done ) & echo started",
		"while [ ! -f /tmp/stop ]; do uptime >> load.log; sleep 30; done > /dev/null 2>&1 &",
		"while true; do x=$x$x; done", // no sleep: not a wait
		'ALLOW_SLEEP="quota window opens at 09:00 UTC, nothing to watch"; until [ "$(date -u +%H%M)" -ge 0900 ]; do sleep 50; done',
		"echo 'until grep -q ok x; do sleep 5; done' >> notes.md",
		// heredoc scripts that bound their poll, do not poll, or are not run
		"python3 - $PID <<'PY'\nimport os, time\nt = time.time()\nwhile True:\n    if time.time() - t > 40: break\n    time.sleep(0.05)\nPY", // allow-python: "test data, a heredoc script"
		"python3 - <<'EOF'\ndef b36(n):\n    while True:\n        n //= 36\nEOF", // allow-python: "test data, a heredoc script"
		"cat > notes.py <<'EOF'\nwhile True:\n    time.sleep(1)\nEOF\nwc -l notes.py",
		// review 1: a script run in the background, as bash `done &` passes
		"cat > srv.py <<'PY'\nwhile True:\n    time.sleep(1)\nPY\npython3 srv.py &\nsleep 2; curl -s -m 3 localhost:9", // allow-python: "test data, a written script run in the background"
		"cat > srv.py <<'PY'\nwhile True:\n    time.sleep(1)\nPY\nnohup python3 srv.py > srv.log 2>&1 & echo $!", // allow-python: "test data, a written script run in the background"
		"python3 - <<'PY' > s.log 2>&1 &\nwhile True:\n    time.sleep(1)\nPY", // allow-python: "test data, a heredoc script in the background"
		// review 1: a Python counter compared against a limit, as the bash rule takes one
		"python3 - <<'PY'\nimport time\nn = 0\nwhile True:\n    n += 1\n    if n > 30: break\n    time.sleep(1)\nPY", // allow-python: "test data, a counted poll"
	],
};

function selftest(): number {
	const fail = (what: string): never => {
		throw new Error(what);
	};
	LOG = "/dev/null";
	setLog("/dev/null");
	for (const [rule, c] of CASES.block) if (verdict(c)?.rule !== rule) fail(`should block as ${rule}: ${JSON.stringify(c)} (got ${JSON.stringify(verdict(c))})`);
	for (const c of CASES.allow) if (verdict(c) !== null) fail(`should allow: ${JSON.stringify(c)} (got ${JSON.stringify(verdict(c))})`);
	const secs = (c: string) => (verdict(c) as { seconds?: number } | null)?.seconds;
	if (secs("sleep 1m 30s") !== 90 || secs("sleep 2m") !== 120) fail("durations add up");
	const t0 = performance.now();
	if (verdict(`sleep ${"1".repeat(40)}x`) !== null) fail("a duration followed by a letter is not a sleep");
	const long = `while ${"x ".repeat(3000)}; do ${"y; ".repeat(3000)} sleep 1; done; kill -STOP 1; ${"curl -s x; ".repeat(300)}`;
	if (verdict(long) === null) fail("a long loop and many curls are still read");
	if (performance.now() - t0 > 300) fail(`long inputs took ${Math.round(performance.now() - t0)} ms: a pattern backtracks`);
	const m = message({ rule: "sleep", seconds: 300 }, "ALLOW_SLEEP=1 sleep 300");
	if (!(m.includes("waitfor.sh") && m.includes("is not a reason") && m.includes('ALLOW_SLEEP="<reason>"'))) fail(`message: ${m}`);
	const first = (rule: Finding["rule"]) => CASES.block.find(([r]) => r === rule)![1];
	for (const c of [first("stop"), first("loop"), first("poll")]) {
		if (!check(c)?.includes("waitfor.sh")) fail(`every refusal names waitfor.sh: ${check(c)}`);
	}
	if (!check(first("stop"))!.includes("curl -s")) fail("the stop refusal names the call");
	// f"{x:g}" as Python prints it, ties half to even
	for (const [x, want] of [[90, "90"], [1700, "1700"], [60.5, "60.5"], [66.00000000000001, "66"], [1e6, "1e+06"], [1234565, "1.23456e+06"], [1234575, "1.23458e+06"], [123456.5, "123456"], [99999950, "1e+08"], [Infinity, "inf"]] as const) {
		if (pyG(x) !== want) fail(`pyG(${x}) = ${pyG(x)}, want ${want}`);
	}
	const dir = mkdtempSync(join(tmpdir(), "wait-guard-"));
	try {
		setLog(join(dir, "overrides.log"));
		if (verdict("ALLOW_SLEEP='deploy has no health endpoint' sleep 120") !== null) fail("a reasoned override passes");
		if (readFileSync(join(dir, "overrides.log"), "utf8").split("\t")[2] !== "deploy has no health endpoint") fail("override logged");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	console.log(`selftest ok: ${CASES.block.length} blocked, ${CASES.allow.length} allowed, override logged`);
	return 0;
}

if (import.meta.main) process.exitCode = runGuard(block, selftest);
