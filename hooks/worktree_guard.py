#!/usr/bin/env python3
"""Block `git -C <repo> worktree add <relative path>`, a worktree named by a bare ticket number (`12-usage`),
and any `git worktree add` on a nearly full disk.
Shared by Claude Code, Cursor and pi.

With `-C <repo>`, git resolves a relative worktree path against <repo>, not the shell's cwd,
so `git -C api-server worktree add .worktrees/api-server/x` lands inside the repo
(api-server/.worktrees/api-server/x). Project worktrees belong at <project>/.worktrees/<repo>/<name>.

Every worktree that builds Go adds its own copy of the module's packages to the build cache (its path is part of
the cache key), and Go trims entries only after 5 days unused: a two-feature grind run took the disk from 4.9 GB to
0.2 GB free and stopped a verify run (retro 2026-11-29). Below WORKTREE_MIN_FREE_GB (default 10) free, a new worktree
waits until space is freed; prefix ALLOW_LOW_DISK=1 to add one anyway.

Modes (stdin = the tool's hook JSON), same contract as test_guard.py and mr_guard.py:
  --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
  --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
  --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
  --selftest run the asserts below
"""
import json
import os
import re
import shlex
import shutil
import sys

# worktree add options that take a value; every other option is a flag.
VALUE_OPTS = {"-b", "-B", "--reason"}


def _worktree_adds(cmd: str):
    """Yield (repo, toks after `worktree add`) for each `git [-C repo] worktree add` in the command."""
    # shortcut: splits on ; & | and newlines without honouring quotes; a separator inside a quoted arg may misparse.
    for seg in re.split(r"[;&|\n]+", cmd):
        try:
            toks = shlex.split(seg)
        except ValueError:
            continue
        for i, t in enumerate(toks):
            if t != "git":
                continue
            j, repo = i + 1, None
            while j < len(toks) and toks[j].startswith("-"):  # git's own options
                if toks[j] == "-C" and j + 1 < len(toks):
                    repo = toks[j + 1]; j += 2; continue
                j += 2 if toks[j] in ("-c", "--git-dir", "--work-tree") else 1
            if toks[j:j + 2] == ["worktree", "add"]:
                yield repo, toks[j + 2:]


def _path(rest):
    """The worktree path among the tokens after `worktree add`, or None."""
    k = 0
    while k < len(rest) and rest[k].startswith("-"):
        k += 2 if rest[k] in VALUE_OPTS else 1
    return rest[k] if k < len(rest) else None


def verdict(cmd: str):
    for repo, rest in _worktree_adds(cmd):
        if repo in (None, "."):
            continue
        path = _path(rest)
        if not path or path.startswith(("/", "~", "$", "..")):
            continue
        return repo, path
    return None


# A worktree named by ticket number alone (`.worktrees/<repo>/12-usage`) collides with every other feature's ticket 12
# in that repo; a cleanup filtered on `^[0-9]{2}-` then removed another feature's ten worktrees (retro 2026-12-04).
NUMBERED = re.compile(r"^\d{1,3}-")


def numbered(cmd: str):
    """The path of a `worktree add` whose last path segment starts with a bare ticket number, else None."""
    for _, rest in _worktree_adds(cmd):
        path = _path(rest)
        if path and NUMBERED.match(os.path.basename(path.rstrip("/"))):
            return path
    return None


def numbered_message(path):
    leaf = os.path.basename(path.rstrip("/"))
    return (f"worktree-guard: `{leaf}` starts with a bare ticket number, which another feature's ticket of the same number "
            f"shares in this repo, so a cleanup by name removes the other feature's worktrees too. "
            f"Name it after the feature: `<feature>-{leaf}` (grind: `<project>/.worktrees/<repo>/<feature>-<NN>-<slug>`).")


def free_gb():
    return shutil.disk_usage(os.getcwd() if os.path.isdir(os.getcwd()) else "/").free / 1e9


def low_disk(cmd: str, free=free_gb):
    """Free GB when the command adds a worktree below the floor, else None."""
    if "ALLOW_LOW_DISK=1" in cmd or not any(True for _ in _worktree_adds(cmd)):
        return None
    floor = float(os.environ.get("WORKTREE_MIN_FREE_GB", "10"))
    gb = free()
    return gb if gb < floor else None


def disk_message(gb):
    return (f"worktree-guard: only {gb:.1f} GB free; a grind wave on Go repos fills several GB (each worktree "
            f"compiles its own copy of the module into ~/Library/Caches/go-build), and a full disk stops builds, "
            f"seeds and verify runs mid-wave. Free space first: remove finished worktrees and code-tier Docker leftovers; "
            f"then `go clean -cache` once no Go build or test runs (disk_guard refuses it beside one: other agents' rechecks "
            f"read that cache; never -modcache). Prefix ALLOW_LOW_DISK=1 to add this one anyway.")


def message(hit):
    repo, path = hit
    return (f"worktree-guard: `git -C {repo} worktree add {path}` resolves {path} against {repo}, "
            f"so the worktree would land inside the repo ({repo.rstrip('/')}/{path}). "
            f"Pass an absolute path, e.g. \"$PWD/{path}\" from the project folder (worktrees go at <project>/.worktrees/<repo>/<name>).")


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
    hit = verdict(cmd or "")
    msg = message(hit) if hit else None
    if not msg:
        path = numbered(cmd or "")
        msg = numbered_message(path) if path else None
    if not msg:
        gb = low_disk(cmd or "")
        msg = disk_message(gb) if gb is not None else None
    if mode == "--cursor":
        out = {"permission": "deny", "agent_message": msg, "user_message": "worktree-guard: " + msg.split(": ", 1)[1][:80]} if msg else {"permission": "allow"}
        print(json.dumps(out))
        return 0
    if msg:
        sys.stderr.write(msg + "\n")
        return 2
    return 0


def selftest():
    block = [
        # the two real mistakes (two grind runs, 2026-11-19 and 2026-11-23)
        "cd /home/me/work/shop; git -C api-server worktree add -q -b feature/ui-fixes .worktrees/api-server/ui-fixes version/v1.1 && git -C web-frontend worktree add -q -b feature/ui-fixes .worktrees/web-frontend/ui-fixes dev",
        "cd /home/me/work/shop; for r in api-server web-frontend; do git -C $r worktree add -q --detach .worktrees/$r/final-gate feature/price-sheet 2>&1 | tail -1; done",
        "git -C repo worktree add wt/x",
        "git -C repo worktree add --reason 'why' -B tmp .worktrees/x origin/dev",
    ]
    allow = [
        "git -C api-server worktree add ../.worktrees/api-server/lockin-prep -b chore/lockin-prep dev",
        "git -C $r worktree add -q --detach $PWD/.worktrees/$r/final-gate feature/price-sheet",
        'git -C api-server worktree add -q -b chore/x "$PWD/.worktrees/api-server/x" version/v1.2',
        "git -C /abs/repo worktree add /abs/project/.worktrees/repo/x",
        "git -C $r worktree add -q $w chore/lockin-prep",
        "git -C . worktree add -q .worktrees/15-translate -b t15 app-v1",  # numbered: blocked by numbered(), below
        "git worktree add -q .worktrees/34-unlock-polish -b t34 app-v1",
        "git -C repo worktree remove --force .worktrees/repo/x",
        "git -C repo worktree list",
        "git -C repo log --oneline -1",
        "grep -n 'git -C repo worktree add .worktrees/x' notes.md",
    ]
    for c in block:
        assert verdict(c), f"should block: {c}"
    for c in allow:
        assert not verdict(c), f"should allow: {c} (got {verdict(c)})"
    # bare ticket numbers: the journeys and calls-archive grind runs both made .worktrees/ai-ops-server/01-... (retro 2026-12-04)
    numbered_block = [
        "cd /w/ai-ops && git -C ai-ops-server worktree add -q -b journeys-01-server-foundation "
        "/w/ai-ops/.worktrees/ai-ops-server/01-server-foundation chore/journeys",
        'git -C ai-ops-server worktree add "$PWD/.worktrees/ai-ops-server/13-list-filters" -b ca13 feature/calls-archive',
        "git -C . worktree add -q .worktrees/15-translate -b t15 app-v1",
        "git worktree add -q .worktrees/34-unlock-polish/ -b t34 app-v1",
    ]
    numbered_allow = [
        "git -C ai-ops-server worktree add -q -b journeys-01-x /w/ai-ops/.worktrees/ai-ops-server/journeys-01-server-foundation v",
        'git -C ai-ops-server worktree add "$PWD/.worktrees/ai-ops-server/cw55-wallet-deadlock" feature/customer-wallet',
        "git -C r worktree add /w/.worktrees/r/2026-12-04-snapshot main",
        "git -C $r worktree add -q $w chore/lockin-prep",
        "git -C r worktree remove /w/.worktrees/r/01-server-foundation",
        "ls .worktrees/ai-ops-server/01-server-foundation",
    ]
    for c in numbered_block:
        assert numbered(c), f"should block a numbered worktree: {c}"
    for c in numbered_allow:
        assert not numbered(c), f"should allow: {c} (got {numbered(c)})"
    # disk floor: the strict-model run created its integration worktrees at 4.9 GB free (retro 2026-11-29)
    past = ('cd /w/ai-ops; P=$PWD; git -C ai-ops-server worktree add -q $P/.worktrees/ai-ops-server/integration-strict-model '
            'feature/strict-model && git -C ai-ops-admin-frontend worktree add -q $P/.worktrees/ai-ops-admin-frontend/x feature/strict-model')
    low, high = (lambda: 4.9), (lambda: 41.0)
    assert low_disk(past, low) == 4.9, "should block a worktree add at 4.9 GB free"
    assert low_disk("git worktree add -q .worktrees/34-x -b t34 app-v1", low) == 4.9
    assert low_disk(past, high) is None, "should allow at 41 GB free"
    assert low_disk("ALLOW_LOW_DISK=1 " + past, low) is None, "override"
    for c in ("git -C repo worktree remove --force .worktrees/repo/x", "git -C repo worktree list", "go build ./...",
              "grep -n 'git -C repo worktree add .worktrees/x' notes.md"):
        assert low_disk(c, low) is None, f"no worktree add: {c}"
    print(f"selftest ok: {len(block)} blocked, {len(allow)} allowed, {len(numbered_block)} numbered names blocked, disk floor ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
