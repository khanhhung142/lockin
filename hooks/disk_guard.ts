/**
 * Block deleting the Go module cache, and the build cache while Go builds or tests run. Shared by Claude Code, Cursor and pi.
 *
 * The user's rule (~/AGENTS.md, Disk Cleanup): never run `go clean -modcache` or delete ~/go/pkg/mod.
 * The build cache (~/Library/Caches/go-build) may be cleared (the user, 2026-12-02), but only while no other Go build or
 * test runs: implementers wiped it mid-run three times in one grind, and two rechecks beside them failed with
 * "could not import ... go-build/...: no such file or directory" (retro 2026-12-05).
 *
 * Modes (stdin = the tool's hook JSON), same contract as test_guard.ts:
 *   --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
 *   --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
 *   --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
 *   --selftest run the asserts below
 */
import { spawnSync } from "node:child_process";
import { type Block, runGuard, splitlines } from "./overrides.ts";

// shortcut: regex over the command string; a deletion hidden in a script file passes.
const RULES: [RegExp, string][] = [
	[/\bgo\s+clean\b[^;&|]*\s-modcache\b/, "go clean -modcache"],
	[/\b(?:rm|trash|find)\b[^;&|]*go\/pkg\/mod\b/, "deleting the Go module cache"],
];
const BUILD_CACHE = /\bgo\s+clean\b[^;&|]*\s-cache\b|\b(?:rm|trash|find)\b[^;&|]*Caches\/go-build\b/;
// A process reading the build cache: the go command building or testing, its compiler, linker and vet, a test binary
// (built under $TMPDIR/go-build*), golangci-lint. gopls is left out: an editor keeps it running for hours.
// Matched on the executable and its first argument, so a shell that only mentions `go test` in its script text is not one.
export const GO_BUSY =
	/^\d+\s+(?:\S*\/)?(?:go\s+(?:build|test|vet|run|install|generate)\b|\S*\/go-build\d+\/\S*|\S*\/pkg\/tool\/[^/\s]+\/(?:compile|link|vet|asm|cgo)\b|golangci-lint\b)/;
const HINT =
	"The Go module cache stays (~/AGENTS.md, Disk Cleanup); refetching it costs hours. " +
	"Free space elsewhere: worktrees, code-tier Docker leftovers, pnpm/npm/yarn/brew caches, ~/Library app caches.";

/** Lines `pid command` of the processes that read the Go build cache now. */
function goBusy(): string[] {
	const r = spawnSync("ps", ["-Ao", "pid=,command="], { encoding: "utf8", timeout: 5000 });
	if (r.error) return []; // a timeout or a missing ps: Python caught the same exceptions
	return splitlines(r.stdout ?? "").map((l) => l.trim()).filter((l) => GO_BUSY.test(l));
}

/** What the command would delete, or null to allow. */
export function verdict(cmd: string, busy: () => string[] = goBusy): string | null {
	for (const [rx, what] of RULES) if (rx.test(cmd)) return what;
	if (BUILD_CACHE.test(cmd)) {
		const procs = busy();
		if (procs.length) {
			const cut = (p: string) => [...p].slice(0, 160).join("");
			return "clearing the Go build cache while Go builds or tests run:\n  " + procs.slice(0, 6).map(cut).join("\n  ");
		}
	}
	return null;
}

function message(what: string): string {
	if (what.startsWith("clearing the Go build cache")) {
		return (
			`disk-guard: blocked ${what}\nThose builds read the cache and fail with "could not import ... go-build/...: ` +
			`no such file or directory" once it is gone; another agent's recheck or test may be one of them. ` +
			`Free space without the cache (remove finished worktrees, code-tier Docker leftovers, pnpm/npm caches), ` +
			`or wait until no Go build or test runs, then clear it.`
		);
	}
	return `disk-guard: blocked ${what}. ${HINT}`;
}

function block(cmd: string): Block | null {
	const what = verdict(cmd);
	return what ? { agent: message(what), user: `disk-guard: ${what}` } : null;
}

/** The block message `--check` prints, or null to allow; pi's guards extension calls it in process. */
export function check(cmd: string): string | null {
	return block(cmd)?.agent ?? null;
}

function selftest(): number {
	const fail = (what: string): never => {
		throw new Error(what);
	};
	const block = ["go clean -modcache", "rm -rf $HOME/go/pkg/mod", "find ~/go/pkg/mod -delete"];
	const allow = [
		"go clean -testcache",
		"go clean",
		"du -sh ~/Library/Caches/go-build ~/go/pkg/mod",
		"ls ~/go/pkg/mod",
		"rm -rf node_modules",
		"go env GOCACHE",
		"go clean -cache",
		"rm -rf ~/Library/Caches/go-build",
	];
	const idle = () => [];
	for (const c of block) if (!verdict(c, idle)) fail(`should block: ${c}`);
	for (const c of allow) if (verdict(c, idle)) fail(`should allow: ${c} (got ${verdict(c, idle)})`);
	// build cache beside running Go work: the rechecks that broke (retro 2026-12-05)
	const running = () => [
		"17740 /opt/homebrew/Cellar/go/1.27.3/libexec/bin/go test -count=1 -timeout 30m ./test/harness/ -run ^TestWallet",
		"17812 /tmp/T/go-build3141592/b001/harness.test -test.run=^TestWallet",
	];
	const busyBlock = ["go clean -cache", "GOWORK=off go clean -cache && git worktree add x", "rm -rf ~/Library/Caches/go-build", "go clean -cache -testcache"];
	for (const c of busyBlock) if (!verdict(c, running)) fail(`should block while Go runs: ${c}`);
	for (const c of ["go clean -testcache", "go build ./...", "du -sh ~/Library/Caches/go-build", "ls ~/Library/Caches/go-build"]) {
		if (verdict(c, running)) fail(`should allow while Go runs: ${c}`);
	}
	for (const [l, want] of [
		["123 /opt/homebrew/bin/go test -run ^TestX$ ./internal/x", true],
		["9 /usr/local/go/pkg/tool/darwin_arm64/compile -o x", true],
		["5 /Users/h/go/bin/golangci-lint run ./...", true],
		["7 /Users/h/go/bin/gopls serve", false],
		["8 vim go.mod", false],
		["71440 go test -count=1 -run ^TestSlow$ .", true],
		["4 /bin/zsh -c cd go && make", false],
		["71594 /bin/bash -c cd hooks && python3 - <<EOF go test -count=1", false], // allow-python: test data, a ps line
	] as const) {
		if (GO_BUSY.test(l) !== want) fail(`GO_BUSY on ${JSON.stringify(l)}`);
	}
	console.log(`selftest ok: ${block.length} blocked, ${allow.length} allowed, ${busyBlock.length} blocked while Go runs`);
	return 0;
}

if (import.meta.main) process.exitCode = runGuard(block, selftest);
