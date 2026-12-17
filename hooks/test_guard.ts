/**
 * Block full-suite test runs in the inner loop. Shared by Claude Code, Cursor and pi.
 *
 * Full suites (`go test ./...`, `make test|e2e`, bare Playwright / `pnpm e2e`) run once,
 * in the final gate, prefixed with FULL=1. Everything else must be targeted.
 *
 * Modes (stdin = the tool's hook JSON):
 *   --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
 *   --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
 *   --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
 *   --selftest run the asserts below
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, homedir, loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Block, escapeRe, pyRepr, reason, record, runGuard, setLog, stamp, valid } from "./overrides.ts";

let LOG = join(homedir(), ".agents", "hooks", "test-guard.log");

const TARGETED_HINT =
	"Run only the tests covering what you changed: " +
	"`go test ./internal/<pkg>/...` (or `-run '^TestX$'`), " +
	"`playwright test e2e/<file>.spec.ts` / `--only-changed` / `-g '<name>'`. " +
	"Full suite runs ONCE in the final gate, after every ticket is done, as `FULL=1 <cmd>`.";

// Quoted strings are dropped before matching, so `pgrep -f "playwright test"` passes; the body of `sh -c '...'`
// (bash, zsh, dash, ksh; behind nohup, env, timeout or caffeinate) is unwrapped first, since a shell runs it.
// Every pattern a loop runs over carries the g flag; test() and exec() callers reset nothing, so those patterns have none.
export const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
// The text between the previous quote and a quoted word ends in `<shell> [-flags] -c ` (`-lc`, `-ec` included).
const SHELL_C = /(?:^|[\s;&|(])(?:[\w./-]*\/)?(?:ba|z|da|k)?sh\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*c\s+$/;
const DQ_ESCAPE = /\\(["\\$`])/g;
const GO_ALL = /\bgo\s+test\b[^;&|]*(?:^|\s)\.\/\.\.\.(?=\s|$|[;&|)])/;
const MAKE_ALL = /\bmake\s+(?:[^;&|]*\s)?(?:test|e2e|test-all|test-e2e)(?=\s|$|[;&|)])/;
const RULES: [RegExp, string][] = [
	[GO_ALL, "go test ./... (whole module)"],
	[MAKE_ALL, "make test/e2e (whole suite)"],
];
const PW = /\bplaywright\s+test\b([^;&|]*)/g;
// The verify skill's journey runner (scout/references/journeys.md). The runner itself refuses a call that names no
// journey file without FULL=1 (it sees the expanded arguments, the hook does not), so the hook only counts an
// untargeted FULL=1 call as a whole suite for the side-by-side rule. journeys.sh where it runs (command position:
// line start, after ;&|( , an env assignment or a launcher word), not as an argument of grep, ls or `bash -n`, the
// tail of `launch.sh`, or the value of `J=.../journeys.sh` (retro 2026-12-04: 16 blocks in one grind run).
const JOURNEYS =
	/(?:^|[;&|(\n]|(?<![\w./-])(?:nohup|bash|sh|zsh|env|time|exec|caffeinate(?:\s+-\w+)*)\s|[A-Za-z_]\w*=\S*\s)\s*[^\s;&|()=]*journeys\.sh\b([^;&|\n]*)/g;
// One journey file: a plain path (no glob, no substitution) ending in .spec.<ext>, .test.<ext> or _test.<ext>.
const JOURNEY_FILE = /^[^\s*?[\]$`<>]+(?:\.spec\.|\.test\.|_test\.)\w+$/;
const REDIRECT = /^\d*(?:>>?|<|&>)/;
const PKG_E2E = /\b(?:pnpm|npm|yarn|bun)\s+(?:-\S+\s+)*(?:run\s+)?(?:e2e|test:e2e)\b([^;&|]*)/g;
const TARGETING = /(?:\.spec\.|\.test\.|\be2e\/\S|\s-g\s|--grep|--only-changed|--last-failed|:\d+)/;
const FULL = /(?:^|[\s;&|(])FULL=1\b/;
// A heredoc body is data (a ticket, notes, findings that quote test commands), unless a shell runs it: its line feeds a
// shell, or the command writes it to a file it then runs. The replay scorer reads commands through the same rule.
export const HEREDOC = /<<(-?)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2([^\n]*)\n/g;
// Before the `<<`: a shell (`bash`, `/bin/bash`, `ssh host`) whose simple command reaches it; after the tag: a pipe into one.
const SHELL_FED = /(?:^|[\s;&|(/])(?:bash|sh|zsh|dash|ksh|ssh)(?![\w.-])[^|;&\n]*$|\|\s*(?:bash|sh|zsh|dash|ksh)(?![\w.-])/;
const CD = /(?:^|[;&|(]\s*)cd\s+([^\s;&|)]+)/g;
// Whole suites, counted only to keep FULL=1 runs from sharing the host (quoted `sh -c '...'` bodies included).
const SUITE = [
	GO_ALL,
	MAKE_ALL,
	/\b(?:pnpm|npm|yarn|bun)\s+(?:-\S+\s+)*(?:run\s+)?(?:test|e2e|test:e2e)\b(?![:\w-])([^;&|'"]*)/,
	/\b(?:vitest|playwright\s+test)\b([^;&|'"]*)/,
];
// A background `&` (not &&, >&, &>, |&, 2>&1) ends a job that runs beside what follows it.
const BG = /(?<![&>|<])&(?![&>])/;
const PARALLEL_NOTE = (n: string) =>
	`this command starts ${n} full suites at once. Full suites that share the host fail from load ` +
	"(context deadline, 503s, e2e timeouts) and then pass alone: FLAKY.md of five runs. " +
	"Chain them in ONE background job so they run one after another: " +
	"`(cd <server> && FULL=1 make test > a.log 2>&1; cd <web> && FULL=1 pnpm e2e > b.log 2>&1) &`, " +
	"and start reviewers, adversaries or verify stacks only after they finish.";
const FULL_GO_NOTE =
	"FULL=1 go test ./... in a repo whose Makefile has a `test` target: run `FULL=1 make test` instead. " +
	"It carries the suite's own flags (timeout, GOWORK); bare `go test ./...` dies at the 10 min default timeout " +
	"and leaves the harness half-cleaned (retro 2026-11-20).";

/** Remove heredoc bodies that are data; keep the ones a shell runs (`bash <<EOF`, `cat <<EOF | sh`, and
 * `cat > /tmp/r.sh <<EOF ... EOF; nohup bash /tmp/r.sh`). */
export function dropHeredocs(cmd: string): string {
	const out: string[] = [];
	let pos = 0;
	for (const m of cmd.matchAll(HEREDOC)) {
		if (m.index < pos) continue; // an `<<` inside a body already dropped
		const before = cmd.slice(cmd.lastIndexOf("\n", m.index - 1) + 1, m.index);
		const bodyStart = m.index + m[0].length;
		const end = new RegExp(`^${m[1] ? "\\t*" : ""}${escapeRe(m[3])}[ \\t]*$`, "gm");
		end.lastIndex = bodyStart;
		const found = end.exec(cmd);
		const bodyEnd = found ? found.index : cmd.length;
		if (SHELL_FED.test(before) || SHELL_FED.test(m[4])) continue;
		// the file it is written to (`cat > f <<EOF` or `cat <<EOF > f`), run later by a shell, `source`, or by its path
		const file = (before.match(/>\s*([^\s;&|<>]+)\s*$/) ?? m[4].match(/^[^;&|]*?>\s*([^\s;&|<>]+)/))?.[1];
		const runs = file && new RegExp(String.raw`(?:\b(?:bash|sh|zsh|source|nohup|exec|do|then)\s+|(?:^|[;&|])\s*)(?:\./)?` +
			escapeRe(file.replace(/^\.\//, "")) + String.raw`(?=[\s;&|)]|$)`, "m");
		if (runs && runs.test(cmd.slice(found ? found.index + found[0].length : cmd.length))) continue;
		out.push(cmd.slice(pos, bodyStart));
		pos = bodyEnd;
	}
	out.push(cmd.slice(pos));
	return out.join("");
}

/** Replace each quoted `-c` body of a shell with `(body)`, so the rules see the command it runs
 * (retro 2026-12-07: `FULL=1 nohup sh -c 'GOWORK=off go test ./...'` passed and died at the 10 min timeout).
 * shortcut: an unquoted one-word body (`sh -c make`) and `$'...'` bodies stay opaque; nobody wraps tests that way yet. */
export function unwrapShellC(cmd: string, depth = 0): string {
	if (depth > 3) return cmd;
	const out: string[] = [];
	let pos = 0;
	let prev = 0;
	for (const q of cmd.matchAll(QUOTED)) {
		const shellC = SHELL_C.test(cmd.slice(prev, q.index));
		prev = q.index + q[0].length;
		if (!shellC) continue;
		let body = q[0].slice(1, -1);
		if (q[0][0] === '"') body = body.replace(DQ_ESCAPE, "$1");
		out.push(cmd.slice(pos, q.index) + "(" + unwrapShellC(body, depth + 1) + ")");
		pos = prev;
	}
	out.push(cmd.slice(pos));
	return out.join("");
}

/** A block reason, or null to allow. */
export function verdict(raw: string): string | null {
	const cmd = unwrapShellC(dropHeredocs(raw));
	const bare = cmd.replace(QUOTED, "''");
	// FULL=1 counts only outside quotes: `grep "a|FULL=1" x; go test ./...` once passed as a final-gate run.
	if (FULL.test(bare)) {
		if (GO_ALL.test(bare) && !bare.includes("-timeout") && makefileHasTest(targetDir(bare))) return "FULL_GO";
		const n = parallelSuites(cmd);
		if (n > 1) return `PARALLEL:${n}`;
		log("FULL", cmd);
		return null;
	}
	for (const [rx, what] of RULES) if (rx.test(bare)) return what;
	for (const [rx, what] of [[PW, "playwright test (whole suite)"], [PKG_E2E, "e2e script (whole suite)"]] as const) {
		for (const m of bare.matchAll(rx)) if (!TARGETING.test(m[1] + " ")) return what;
	}
	return null;
}

/** POSIX `shlex.split`: words split on blanks, quotes removed, backslash escapes; throws on an unclosed quote. */
export function shlexSplit(s: string): string[] {
	const words: string[] = [];
	let word: string | null = null;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (" \t\r\n".includes(c)) {
			if (word !== null) words.push(word);
			word = null;
		} else if (c === "'") {
			const end = s.indexOf("'", i + 1);
			if (end < 0) throw new Error("No closing quotation");
			word = (word ?? "") + s.slice(i + 1, end);
			i = end;
		} else if (c === '"') {
			word ??= "";
			for (i++; ; i++) {
				if (i >= s.length) throw new Error("No closing quotation");
				if (s[i] === '"') break;
				if (s[i] === "\\" && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === "\\")) i++;
				word += s[i];
			}
		} else if (c === "\\") {
			if (++i >= s.length) throw new Error("No escaped character");
			word = (word ?? "") + s[i];
		} else word = (word ?? "") + c;
	}
	if (word !== null) words.push(word);
	return words;
}

/** Journey files named among the arguments of one journeys.sh call: positional words only, so a redirect target,
 * a glob or a substitution never counts (retro 2026-12-02: `journeys.sh > journeys/out.log` passed as targeted). */
function journeyFiles(args: string): number {
	let words: string[];
	try {
		words = shlexSplit(args);
	} catch {
		return 0;
	}
	let files = 0;
	let skip = false;
	for (const w of words) {
		if (skip) {
			skip = false;
			continue;
		}
		const r = REDIRECT.exec(w);
		if (r) {
			skip = r[0].length === w.length; // `> file` takes the next word; `>file` and `2>&1` do not
			continue;
		}
		if (!w.startsWith("-") && JOURNEY_FILE.test(w)) files++;
	}
	return files;
}

/** False when a journeys.sh call names no journey file. Calls are found with quoted text masked (same length), so
 * journeys.sh inside a string is not a call; arguments are read from the raw text, so a quoted path is a path. */
function journeysTargeted(cmd: string): boolean {
	const masked = cmd.replace(QUOTED, (q) => q[0] + "x".repeat(q.length - 2) + q[q.length - 1]);
	for (const m of masked.matchAll(JOURNEYS)) {
		const start = m.index + m[0].length - m[1].length;
		if (!journeyFiles(cmd.slice(start, start + m[1].length))) return false;
	}
	return true;
}

/** How many `&`-separated jobs of the command run a whole suite; >1 means suites run side by side.
 * shortcut: a `for ...; do ... & done` loop is one job here, though its iterations run in parallel. */
function parallelSuites(cmd: string): number {
	let jobs = 0;
	for (const job of cmd.split(BG)) {
		if (!journeysTargeted(job)) {
			jobs++;
			continue;
		}
		for (const rx of SUITE) {
			const m = rx.exec(job);
			if (m && !(m.length > 1 && TARGETING.test(m[1] + " "))) {
				jobs++;
				break;
			}
		}
	}
	return jobs;
}

/** The directory the command runs in: cwd, moved by every `cd <dir>` before the test. */
function targetDir(cmd: string): string {
	let d = process.cwd();
	for (const m of cmd.matchAll(CD)) d = resolve(d, m[1].replace(/^~(?=\/|$)/, homedir()));
	return d;
}

/** True when the nearest Makefile up to the repo root defines a `test:` target. */
function makefileHasTest(d: string): boolean {
	for (;;) {
		const mk = join(d, "Makefile");
		if (isFile(mk)) {
			try {
				return /^test\s*:/m.test(readFileSync(mk, "utf8"));
			} catch {
				return false;
			}
		}
		if (existsSync(join(d, ".git")) || dirname(d) === d) return false;
		d = dirname(d);
	}
}

function isFile(p: string): boolean {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
}

function log(kind: string, cmd: string): void {
	try {
		appendFileSync(LOG, `${stamp()}\t${kind}\t${process.cwd()}\t${pyRepr([...cmd].slice(0, 300).join(""))}\n`);
	} catch {}
}

// Other agent sessions share the host: a final gate's full suite started at load 30 to 170 failed with timeouts and 503s
// that passed alone at load 3 to 13, in three runs (v15-bugs FLAKY.md; retro 2026-11-29 for side-by-side suites).
// Default limit: twice the CPU count; TEST_GUARD_MAX_LOAD overrides it (the hook's environment).
const maxLoad = () => Number(process.env.TEST_GUARD_MAX_LOAD) || 2 * cpus().length;

/** "LOADED:<load>:<limit>" for a FULL=1 suite started while the 1-minute load average is over the limit and the command
 * carries no `ALLOW_LOADED_FULL="<reason>"`, else null. */
export function loadedFull(cmd: string, load: number = loadavg()[0], limit: number = maxLoad()): string | null {
	const c = unwrapShellC(dropHeredocs(cmd));
	if (!FULL.test(c.replace(QUOTED, "''")) || parallelSuites(c) < 1 || load <= limit) return null;
	const why = reason(c, "ALLOW_LOADED_FULL");
	if (why !== null && valid(why)) {
		record(why, cmd);
		return null;
	}
	return `LOADED:${load.toFixed(0)}:${limit}`;
}

function message(what: string): string {
	if (what.startsWith("LOADED:")) {
		const [, load, limit] = what.split(":");
		return (
			`test-guard: blocked: the host's load average is ${load} (limit ${limit}), so a full suite started now fails from load ` +
			"(timeouts, 503s) and passes alone, as three final gates did. Wait for it to fall, then rerun the same command: " +
			`\`~/.agents/bin/waitfor.sh --load-below ${limit} --timeout 3600\`; \`grind.sh live <feature-dir>\` names who is loading it. ` +
			'If it cannot wait, prefix `ALLOW_LOADED_FULL="<reason>"` (logged to ~/.agents/hooks/overrides.log) and name each red as load only after its trace says so.'
		);
	}
	if (what === "FULL_GO") return `test-guard: blocked. ${FULL_GO_NOTE}`;
	if (what.startsWith("PARALLEL:")) return "test-guard: blocked: " + PARALLEL_NOTE(what.split(":")[1]);
	return `test-guard: blocked ${what}. ${TARGETED_HINT}`;
}

/** The verdict, with a block logged as the hook logs it. */
function judge(cmd: string): string | null {
	const what = verdict(cmd) ?? loadedFull(cmd);
	if (what) log("BLOCK", cmd);
	return what;
}

function block(cmd: string): Block | null {
	const what = judge(cmd);
	return what ? { agent: message(what), user: `test-guard: ${what}` } : null;
}

/** The block message `--check` prints, or null to allow; pi's guards extension calls it in process. */
export function check(cmd: string): string | null {
	return block(cmd)?.agent ?? null;
}

function selftest(): number {
	LOG = "/dev/null";
	const block = [
		"go test ./...",
		"cd srv && GOWORK=off go test -count=1 ./... 2>&1 | tail",
		"go test -race ./... -run X",
		"make test",
		"make -C srv e2e",
		"pnpm -s e2e --workers=2",
		"npm run e2e",
		"pnpm exec playwright test",
		"npx playwright test --reporter=line",
		"bash <<'EOF'\ncd srv && make test\nEOF",
		"cat <<EOF | sh\npnpm e2e\nEOF",
		"cat > notes.md <<'EOF'\nmake test\nEOF\nmake test",
		"cat <<-EOF > x\n\tFULL=1 is in the note\n\tEOF\nmake test",
		// a heredoc a shell runs: fed to a shell named by its path, or written to a script the command then runs
		"/bin/bash <<'EOF'\nmake test\nEOF",
		"cat > /tmp/r.sh <<'EOF'\nmake test\nEOF\nnohup bash /tmp/r.sh > r.log 2>&1 &",
		"cat <<'EOF' > run.sh\npnpm e2e\nEOF\nchmod +x run.sh; ./run.sh",
		'grep -E "a|FULL=1" x; go test ./...',
		"git commit -m 'FULL=1 make test passed' && make test",
		// a whole suite inside `sh -c` (retro 2026-12-07): the quoted body is a command too
		'bash -c "go test ./..."',
		"nohup sh -c 'GOWORK=off go test ./... -count=1' > /tmp/x.log 2>&1 &",
		"env CI=1 caffeinate -i timeout 900 zsh -lc 'cd web && pnpm e2e'",
		'/bin/bash -e -c "make -C srv test"',
		"sh -c 'echo start; sh -c \"make test\"'",
	];
	const allow = [
		"go test ./internal/middleware/ -run '^TestTraceHeader$'",
		"go test ./internal/usage/...",
		"go build ./... && go vet ./...",
		"FULL=1 go test ./...",
		"cd w; FULL=1 nohup sh -c 'FULL=1 make test; echo done' > a.log 2>&1 &",
		'grind.sh tick 01.md 1 "FULL=1 make test exit 0 (logs/full.log)"',
		"FULL=1 pnpm e2e",
		"pnpm exec playwright test e2e/access.spec.ts -g 'side menu'",
		"pnpm e2e e2e/usage.spec.ts",
		"playwright test --only-changed",
		"playwright test -g 'login'",
		"make build",
		"make gen-api",
		"vitest run",
		"pnpm test",
		"git commit -m 'make tests faster'",
		'until ! pgrep -f "playwright test" >/dev/null; do sleep 5; done',
		"grep -n 'go test ./...' Makefile",
		// heredoc bodies are data (retro 2026-11-27: three orchestrator writes of notes and tickets blocked)
		"cd .scratch/f; cat > spar/findings.md <<'EOF'\nFull suites: `FULL=1 pnpm e2e` 230/230, server `make test` green\nEOF\nls",
		"cat >> DECISIONS.md <<EOF\n- 14 - run make test with -tags bench\nEOF",
		"python3 - <<'PY'\nprint('pnpm e2e')\nPY", // allow-python: test data, a heredoc is data
		"bash -n x.sh; cat > notes.md <<'EOF'\nmake test\nEOF", // a shell earlier on the line does not read the heredoc
		"cat > /tmp/notes.sh <<'EOF'\nmake test\nEOF\nwc -l /tmp/notes.sh", // written, never run
		".agents/skills/verify-x/scripts/journeys.sh web/journeys/wallet-top-up.spec.ts",
		"S/journeys.sh server/journeys/gateway_call_test.go web/journeys/llm-keys-create.spec.ts",
		"FULL=1 .agents/skills/verify-x/scripts/journeys.sh",
		'S/journeys.sh "web/journeys/a.spec.ts"',
		"S/journeys.sh 'web/journeys/a.spec.ts' > j.log 2>&1",
		"S/journeys.sh --slot 2 web/journeys/a.spec.ts",
		"grep -n journeys.sh README.md",
		"node hooks/test_guard.ts --check '(cd srv && FULL=1 make test; FULL=1 S/journeys.sh > j.log) &'",
		"bash -n .agents/skills/verify-x/scripts/journeys.sh && chmod +x scripts/journeys.sh",
		// The runner refuses a call with no journey file unless FULL=1 (scout journeys.md); it sees what `$F` expands to.
		"S/journeys.sh $F > j.log 2>&1",
		"F=$(ls web/journeys/a-*.spec.ts); VERIFY_X_DIR=$W .agents/skills/verify-x/scripts/journeys.sh $F",
		// retro 2026-12-04: blocked in the journeys grind run though nothing ran the runner
		"cd scripts; grep -n 'MYSQL_USER' lib.sh launch.sh journeys.sh | head -20; bash -n lib.sh launch.sh",
		'cd scripts && for f in launch.sh journeys.sh; do echo "== $f"; grep -n TZ "$f"; done',
		"cd /w && W=$PWD/.worktrees; J=$PWD/.agents/skills/verify-x/scripts/journeys.sh; ls $W/a/journeys",
		"cd /w; J=.agents/skills/verify-x/scripts/journeys.sh\n($J srv/journeys/runner-smoke_test.go > a.log 2>&1) &\nwait",
		"ls; wc -l launch.sh journeys.sh; grep -n -i 'disk' launch.sh journeys.sh",
		"sh -c 'go test ./internal/x/... -run TestY'",
		"git commit -m 'never run bash -c \"go test ./...\" again'",
		"ssh -c aes128-ctr host 'uptime'",
		"FULL=1 nohup sh -c 'GOWORK=off go test ./... -count=1' > /tmp/x.log 2>&1 &", // no Makefile test target in cwd
	];
	const fail = (what: string) => {
		throw new Error(what);
	};
	for (const c of block) if (!verdict(c)) fail(`should block: ${c}`);
	for (const c of allow) if (verdict(c)) fail(`should allow: ${c} (got ${verdict(c)})`);
	const repo = mkdtempSync(join(tmpdir(), "test-guard-"));
	const bareRepo = mkdtempSync(join(tmpdir(), "test-guard-"));
	try {
		mkdirSync(join(repo, ".git"));
		mkdirSync(join(bareRepo, ".git"));
		mkdirSync(join(repo, "internal", "x"), { recursive: true });
		writeFileSync(join(repo, "Makefile"), "build:\n\tgo build ./...\n\ntest:\n\tGOWORK=off go test -timeout 30m ./...\n");
		// The command that died at 10 min in a past run, then left a 2.6 GB benchmark DB behind.
		const past = `cd ${repo} && (FULL=1 GOWORK=off nohup go test ./... -count=1 > /tmp/x.log 2>&1; echo done)`;
		if (verdict(past) !== "FULL_GO") fail(`should block bare full go test: ${verdict(past)}`);
		if (verdict(`cd ${repo}/internal/x && FULL=1 go test ./...`) !== "FULL_GO") fail("should block full go test below the Makefile");
		// The same run wrapped in `sh -c` exited 0 here and died at 10 min in a project's server (retro 2026-12-07).
		const wrapped = `cd ${repo} && FULL=1 nohup sh -c 'GOWORK=off go test ./... -count=1' > /tmp/x.log 2>&1 &`;
		if (verdict(wrapped) !== "FULL_GO") fail(`should block wrapped full go test: ${verdict(wrapped)}`);
		for (const ok of [`cd ${repo} && FULL=1 make test`, `cd ${repo} && FULL=1 go test -timeout 30m ./...`, `cd ${bareRepo} && FULL=1 go test ./...`]) {
			if (verdict(ok)) fail(`should allow: ${ok} (got ${verdict(ok)})`);
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
		rmSync(bareRepo, { recursive: true, force: true });
	}
	// Full suites side by side (retro 2026-11-29): one run's final gate started two or three at once; under load
	// TestConversationPage, TestHandoff and 6 e2e specs failed, then passed alone.
	const w = "/w/shop";
	const parallel = [
		`cd ${w}; L=$PWD/g; mkdir -p $L\n(cd srv && FULL=1 nohup make test > $L/server-full.log 2>&1 &)\n` +
			`(cd web && FULL=1 nohup sh -c 'FULL=1 pnpm test; echo "VITEST EXIT $?"; FULL=1 E2E_PORT=4290 pnpm e2e; echo "E2E EXIT $?"' > $L/fe-full.log 2>&1 &)\nsleep 5; tail -2 $L/server-full.log`,
		`cd ${w}; (cd srv && FULL=1 nohup sh -c 'FULL=1 make test; echo "MAKE EXIT $?"' > a.log 2>&1 &)\n` +
			`(cd web && FULL=1 nohup sh -c 'FULL=1 pnpm test; FULL=1 E2E_PORT=4290 pnpm e2e' > b.log 2>&1 &)\n` +
			`(cd web2 && FULL=1 nohup sh -c 'FULL=1 pnpm test; FULL=1 E2E_PORT=4291 pnpm e2e' > c.log 2>&1 &)\necho started`,
		"FULL=1 make test & FULL=1 pnpm e2e",
		"FULL=1 make test & FULL=1 S/journeys.sh",
		"FULL=1 make test & FULL=1 bash S/journeys.sh > j.log",
	];
	for (const c of parallel) if (!(verdict(c) ?? "").startsWith("PARALLEL:")) fail(`should block parallel suites: ${JSON.stringify(c)} (got ${verdict(c)})`);
	for (const ok of [
		"(cd srv && FULL=1 make test > a.log 2>&1; cd ../web && FULL=1 pnpm test > b.log 2>&1; FULL=1 pnpm e2e > c.log 2>&1) &",
		`cd ${w}; A=g; (cd srv && FULL=1 nohup sh -c 'FULL=1 make test; echo "MAKE EXIT $?"' > $A/server-full.log 2>&1 &); sed -n '/^### S/,/^## a/p' notes.md`,
		"(cd web && FULL=1 nohup pnpm e2e > e.log 2>&1 &); pnpm vitest run src/x.test.ts",
		"FULL=1 pnpm e2e 2>&1 | tail -5 &",
	]) {
		if (verdict(ok)) fail(`should allow: ${JSON.stringify(ok)} (got ${verdict(ok)})`);
	}
	// a final gate's suite at load 116 (v15-bugs run 1): blocked over the limit, allowed under it or with a reason
	const gate = "cd srv && FULL=1 GOWORK=off go test -timeout 150m ./...";
	if (!loadedFull(gate, 116, 16)?.startsWith("LOADED:116:16")) fail("should block a full suite at load 116");
	if (loadedFull(gate, 3, 16) !== null) fail("should allow a full suite at load 3");
	if (loadedFull("go test ./internal/x/", 116, 16) !== null) fail("a targeted run is not held for load");
	setLog("/dev/null");
	if (loadedFull('ALLOW_LOADED_FULL="gate cannot wait, load is from my own run" ' + gate, 116, 16) !== null) fail("a reasoned override passes");
	if (loadedFull("ALLOW_LOADED_FULL=1 " + gate, 116, 16) === null) fail("a bare 1 is no reason");
	console.log(`selftest ok: ${block.length} blocked, ${allow.length} allowed, FULL go test rule ok, ${parallel.length} parallel-suite commands blocked`);
	return 0;
}

if (import.meta.main) process.exitCode = runGuard(block, selftest);
