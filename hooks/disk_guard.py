#!/usr/bin/env python3
"""Block deleting the Go module cache. Shared by Claude Code, Cursor and pi.

The user's rule (~/AGENTS.md, Disk Cleanup): never run `go clean -modcache` or delete ~/go/pkg/mod.
The build cache (~/Library/Caches/go-build) may be cleared (Hung, 2026-12-02).

Modes (stdin = the tool's hook JSON), same contract as test_guard.py:
  --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
  --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
  --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
  --selftest run the asserts below
"""
import json
import re
import sys

# shortcut: regex over the command string; a deletion hidden in a script file passes.
RULES = [
    (re.compile(r"\bgo\s+clean\b[^;&|]*\s-modcache\b"), "go clean -modcache"),
    (re.compile(r"\b(?:rm|trash|find)\b[^;&|]*go/pkg/mod\b"), "deleting the Go module cache"),
]
HINT = (
    "The Go module cache stays (~/AGENTS.md, Disk Cleanup); refetching it costs hours. "
    "Free space elsewhere: worktrees, code-tier Docker leftovers, pnpm/npm/yarn/brew caches, ~/Library app caches."
)


def verdict(cmd: str):
    for rx, what in RULES:
        if rx.search(cmd):
            return what
    return None


def message(what):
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
    for c in block:
        assert verdict(c), f"should block: {c}"
    for c in allow:
        assert not verdict(c), f"should allow: {c} (got {verdict(c)})"
    print(f"selftest ok: {len(block)} blocked, {len(allow)} allowed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
