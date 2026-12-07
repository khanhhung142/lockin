#!/usr/bin/env python3
"""Block deleting the Go module cache, and the build cache while Go builds or tests run. Shared by Claude Code, Cursor and pi.

The user's rule (~/AGENTS.md, Disk Cleanup): never run `go clean -modcache` or delete ~/go/pkg/mod.
The build cache (~/Library/Caches/go-build) may be cleared (Hung, 2026-12-02), but only while no other Go build or test
runs: implementers wiped it mid-run three times in one grind, and two rechecks beside them failed with
"could not import ... go-build/...: no such file or directory" (customer-wallet 82 and 83, retro 2026-12-05).

Modes (stdin = the tool's hook JSON), same contract as test_guard.py:
  --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
  --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
  --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
  --selftest run the asserts below
"""
import json
import re
import subprocess
import sys

# shortcut: regex over the command string; a deletion hidden in a script file passes.
RULES = [
    (re.compile(r"\bgo\s+clean\b[^;&|]*\s-modcache\b"), "go clean -modcache"),
    (re.compile(r"\b(?:rm|trash|find)\b[^;&|]*go/pkg/mod\b"), "deleting the Go module cache"),
]
BUILD_CACHE = re.compile(r"\bgo\s+clean\b[^;&|]*\s-cache\b|\b(?:rm|trash|find)\b[^;&|]*Caches/go-build\b")
# A process reading the build cache: the go command building or testing, its compiler, linker and vet, a test binary
# (built under $TMPDIR/go-build*), golangci-lint. gopls is left out: an editor keeps it running for hours.
# Matched on the executable and its first argument, so a shell that only mentions `go test` in its script text is not one.
GO_BUSY = re.compile(r"^\d+\s+(?:\S*/)?(?:go\s+(?:build|test|vet|run|install|generate)\b|\S*/go-build\d+/\S*|\S*/pkg/tool/[^/\s]+/(?:compile|link|vet|asm|cgo)\b|golangci-lint\b)")
HINT = (
    "The Go module cache stays (~/AGENTS.md, Disk Cleanup); refetching it costs hours. "
    "Free space elsewhere: worktrees, code-tier Docker leftovers, pnpm/npm/yarn/brew caches, ~/Library app caches."
)


def go_busy():
    """Lines `pid command` of the processes that read the Go build cache now."""
    try:
        out = subprocess.run(["ps", "-Ao", "pid=,command="], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return []
    return [l.strip() for l in out.splitlines() if GO_BUSY.search(l)]


def verdict(cmd: str, busy=go_busy):
    for rx, what in RULES:
        if rx.search(cmd):
            return what
    if BUILD_CACHE.search(cmd):
        procs = busy()
        if procs:
            return "clearing the Go build cache while Go builds or tests run:\n  " + "\n  ".join(p[:160] for p in procs[:6])
    return None


def message(what):
    if what.startswith("clearing the Go build cache"):
        return (f"disk-guard: blocked {what}\nThose builds read the cache and fail with \"could not import ... go-build/...: "
                f"no such file or directory\" once it is gone; another agent's recheck or test may be one of them. "
                f"Free space without the cache (remove finished worktrees, code-tier Docker leftovers, pnpm/npm caches), "
                f"or wait until no Go build or test runs, then clear it.")
    return f"disk-guard: blocked {what}. {HINT}"


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "--check"
    if mode == "--selftest":
        return selftest()
    if mode == "--check":
        cmd = sys.argv[2] if len(sys.argv) > 2 else sys.stdin.read()
    else:
        try:
            data = json.load(sys.stdin)
        except Exception:
            return 0  # fail open on malformed input: never break the agent's shell
        cmd = (data.get("tool_input") or {}).get("command", "") if mode == "--claude" else data.get("command", "")
    what = verdict(cmd or "")
    if mode == "--cursor":
        out = {"permission": "deny", "agent_message": message(what), "user_message": f"disk-guard: {what}"} if what else {"permission": "allow"}
        print(json.dumps(out))
        return 0
    if what:
        sys.stderr.write(message(what) + "\n")
        return 2
    return 0


def selftest():
    block = [
        "go clean -modcache",
        "rm -rf $HOME/go/pkg/mod",
        "find ~/go/pkg/mod -delete",
    ]
    allow = [
        "go clean -testcache",
        "go clean",
        "du -sh ~/Library/Caches/go-build ~/go/pkg/mod",
        "ls ~/go/pkg/mod",
        "rm -rf node_modules",
        "go env GOCACHE",
        "go clean -cache",
        "rm -rf ~/Library/Caches/go-build",
    ]
    idle = lambda: []
    for c in block:
        assert verdict(c, idle), f"should block: {c}"
    for c in allow:
        assert not verdict(c, idle), f"should allow: {c} (got {verdict(c, idle)})"
    # build cache beside running Go work: the customer-wallet rechecks that broke (retro 2026-12-05)
    running = lambda: ["17740 /opt/homebrew/Cellar/go/1.27.3/libexec/bin/go test -count=1 -timeout 30m ./test/harness/ -run ^TestWallet",
                       "17812 /var/folders/dz/T/go-build3141592/b001/harness.test -test.run=^TestWallet"]
    busy_block = ["go clean -cache", "GOWORK=off go clean -cache && git worktree add x", "rm -rf ~/Library/Caches/go-build",
                  "go clean -cache -testcache"]
    for c in busy_block:
        assert verdict(c, running), f"should block while Go runs: {c}"
    for c in ("go clean -testcache", "go build ./...", "du -sh ~/Library/Caches/go-build", "ls ~/Library/Caches/go-build"):
        assert not verdict(c, running), f"should allow while Go runs: {c}"
    for l, want in (("123 /opt/homebrew/bin/go test -run ^TestX$ ./internal/x", True), ("9 /usr/local/go/pkg/tool/darwin_arm64/compile -o x", True),
                    ("5 /Users/h/go/bin/golangci-lint run ./...", True), ("7 /Users/h/go/bin/gopls serve", False),
                    ("8 vim go.mod", False), ("71440 go test -count=1 -run ^TestSlow$ .", True), ("4 /bin/zsh -c cd go && make", False),
                    ("71594 /bin/bash -c cd hooks && python3 - <<EOF go test -count=1", False)):
        assert bool(GO_BUSY.search(l)) == want, f"GO_BUSY on {l!r}"
    print(f"selftest ok: {len(block)} blocked, {len(allow)} allowed, {len(busy_block)} blocked while Go runs")
    return 0


if __name__ == "__main__":
    sys.exit(main())
