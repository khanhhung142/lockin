/**
 * Block blind long sleeps (`sleep N`, N >= 60 s). Shared by Claude Code, Cursor and pi.
 *
 * A fixed sleep keeps waiting after the thing it waits for has finished or failed: an implementer slept 1700 s after its
 * test had already failed, and four sessions slept 120-295 s at a time (retro 2026-12-07). `~/.agents/bin/waitfor.sh`
 * returns as soon as a process exits, a log line appears or a port answers. Sleeps under 60 s (a polling loop's
 * `sleep 5`) pass. A wait with nothing to watch names its reason: `ALLOW_SLEEP="<reason>" sleep N`, logged to
 * ~/.agents/hooks/overrides.log.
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
import { type Block, pyRepr, reason, record, runGuard, setLog, stamp, valid } from "./overrides.ts";
import { dropHeredocs, QUOTED, unwrapShellC } from "./test_guard.ts";

let LOG = join(homedir(), ".agents", "hooks", "wait-guard.log");
const LIMIT = 60;
// sleep in command position (line start, after ;&|(){ or do/then/else, env assignments, a launcher), with literal
// durations only: `sleep $N` cannot be judged from the text and passes.
// Each duration is matched atomically (`(?=(x))\2`, JavaScript has no possessive `x++`): split freely, a long run of
// digits before a letter took exponential time, and pi runs the guards in its own process with no time limit.
const SLEEP =
	/(?:^|[;&|(){}\n]|\b(?:do|then|else|time|nohup|exec|command)\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*sleep\s+((?:(?=(\d+(?:\.\d+)?[smhd]?))\2\s*)+)(?=$|[;&|)}\n])/g;
const UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };
const EXAMPLE = "go test ./internal/x/... > /tmp/t.log 2>&1 & ~/.agents/bin/waitfor.sh --pid $! --log /tmp/t.log --timeout 1800";

function seconds(args: string): number {
	let s = 0;
	for (const [, n, u] of args.matchAll(/(\d+(?:\.\d+)?)([smhd]?)/g)) s += Number(n) * UNIT[u];
	return s;
}

/** The longest blind sleep in seconds when it is >= LIMIT and no reasoned ALLOW_SLEEP covers it, else null. */
export function verdict(cmd: string): number | null {
	// Quoted text is masked, not dropped, so `echo "sleep 600"` stays an argument.
	const code = unwrapShellC(dropHeredocs(cmd)).replace(QUOTED, (q) => q[0] + "x".repeat([...q].length - 2) + q.at(-1));
	let longest = 0;
	for (const m of code.matchAll(SLEEP)) longest = Math.max(longest, seconds(m[1]));
	if (longest < LIMIT) return null;
	const why = reason(cmd, "ALLOW_SLEEP");
	if (why !== null && valid(why)) {
		record(why, cmd);
		return null;
	}
	return longest;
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

function message(n: number, cmd = ""): string {
	const why = reason(cmd, "ALLOW_SLEEP");
	const refused = why !== null ? `\`ALLOW_SLEEP=${why}\` is not a reason. ` : "";
	return (
		`wait-guard: ${refused}a blind \`sleep ${pyG(n)}\` keeps waiting after what you wait for has finished or failed ` +
		`(retro 2026-12-07: an implementer slept 1700 s after its test had failed). Wait for the condition instead; ` +
		`waitfor.sh returns as soon as it holds and prints the log tail: \`${EXAMPLE}\` ` +
		`(also \`--log <file> --until 'PASS|FAIL|panic'\`, \`--port <n>\`; exit 124 on timeout). ` +
		`A polling loop with \`sleep\` under ${LIMIT} s passes. With nothing to watch, name the reason: ` +
		`\`ALLOW_SLEEP="<reason>" sleep ${pyG(n)}\` (logged to ~/.agents/hooks/overrides.log).`
	);
}

function log(cmd: string): void {
	try {
		appendFileSync(LOG, `${stamp()}\tBLOCK\t${process.cwd()}\t${pyRepr([...cmd].slice(0, 300).join(""))}\n`);
	} catch {}
}

function block(cmd: string): Block | null {
	const n = verdict(cmd);
	if (n === null) return null;
	log(cmd);
	return { agent: message(n, cmd), user: `wait-guard: blind sleep ${pyG(n)}s` };
}

/** The block message `--check` prints, or null to allow, logging as the hook does; pi's guards extension calls it in process. */
export function check(cmd: string): string | null {
	return block(cmd)?.agent ?? null;
}

function selftest(): number {
	const fail = (what: string): never => {
		throw new Error(what);
	};
	LOG = "/dev/null";
	setLog("/dev/null");
	const block = [
		// the real ones (retro 2026-12-07)
		"sleep 1700",
		"sleep 240; tail -20 /tmp/x.log",
		"cd srv && sleep 295 && tail -5 test.log",
		"sleep 120\ntail /tmp/a.log",
		"ls; sleep 150",
		"sleep 2m",
		"sleep 1m 30s",
		"sleep 60",
		"(sleep 90; tail x.log)",
		"while ! grep -q DONE x.log; do sleep 120; done",
		"for i in 1 2 3; do curl -s localhost:8080 && break; sleep 300; done",
		"nohup sleep 600",
		"X=1 sleep 61",
		"bash -c 'sleep 600; tail x.log'",
		"ALLOW_SLEEP=1 sleep 300",
		"ALLOW_SLEEP= sleep 300",
		'ALLOW_SLEEP="$REASON" sleep 300', // an unexpanded variable
		"ALLOW_SLEEP='tbd' sleep 300", // a placeholder word
	];
	const allow = [
		"sleep 5",
		"sleep 59",
		"sleep 0.5; curl localhost:8080",
		"until curl -sf localhost:8080/health; do sleep 5; done",
		"while kill -0 $PID 2>/dev/null; do sleep 30; done; tail x.log",
		"sleep $N",
		"grep -n 'sleep 300' scripts/*.sh",
		'echo "sleep 600"',
		"git commit -m 'drop sleep 120 from the wait loop'",
		"python3 -c 'import time; time.sleep(300)'", // allow-python: test data, a sleep the guard passes
		"cat > notes.md <<'EOF'\nsleep 300\nEOF",
		"rg -n sleep src | head",
		'ALLOW_SLEEP="rate limit resets in 2 min, no signal to watch" sleep 120',
		"~/.agents/bin/waitfor.sh --pid 123 --timeout 1800",
	];
	for (const c of block) if (verdict(c) === null) fail(`should block: ${JSON.stringify(c)}`);
	for (const c of allow) if (verdict(c) !== null) fail(`should allow: ${JSON.stringify(c)} (got ${verdict(c)})`);
	if (verdict("sleep 1m 30s") !== 90 || verdict("sleep 2m") !== 120) fail("durations add up");
	const t0 = performance.now();
	if (verdict(`sleep ${"1".repeat(40)}x`) !== null) fail("a duration followed by a letter is not a sleep");
	if (performance.now() - t0 > 100) fail(`40 digits and a letter took ${Math.round(performance.now() - t0)} ms: the pattern backtracks`);
	const m = message(300, "ALLOW_SLEEP=1 sleep 300");
	if (!(m.includes("waitfor.sh") && m.includes("is not a reason") && m.includes('ALLOW_SLEEP="<reason>"'))) fail(`message: ${m}`);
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
	console.log(`selftest ok: ${block.length} blocked, ${allow.length} allowed, override logged`);
	return 0;
}

if (import.meta.main) process.exitCode = runGuard(block, selftest);
