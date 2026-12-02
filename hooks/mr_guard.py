#!/usr/bin/env python3
"""Block MRs into main/master and direct pushes to main/master. Shared by Claude Code, Cursor and pi.

The user's rule: an MR is opened only when a whole feature is done, and never into main/master.
Its base is the repo's integration branch (dev / stage / stable ...).
A repo the user lands by direct merge (personal repos, some work projects) opts out once, locally:
`git config lockin.land merge`. Only the user decides that; the guard then allows every push in that repo.

Modes (stdin = the tool's hook JSON), same contract as test_guard.py:
  --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
  --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
  --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
  --selftest run the asserts below
"""
import json
import os
import re
import shlex
import subprocess
import sys

PROTECTED = r"(?:main|master)"
# ponytail: regex over the command string, not a git argv parser; a push hidden in a script file passes.
PUSH = re.compile(r"\bgit\s+(?:-\S+\s+(?:\S+\s+)?)*push\b([^;&|]*)")
MR_TARGET = re.compile(r"merge_request\.target=['\"]?" + PROTECTED + r"(?=['\"\s]|$)")
# refspec `main`, `HEAD:main`, `x:refs/heads/main`, `+main` as a standalone push argument
REFSPEC = re.compile(r"(?:^|\s)\+?(?:[^\s:]*:)?(?:refs/heads/)?" + PROTECTED + r"(?=\s|$)")
CD = re.compile(r"(?:^|[;&|(]\s*)cd\s+([^\s;&|)]+)")
GIT_C = re.compile(r"\bgit\s+-C\s+(\S+)")
VALUE_OPTS = {"-o", "--push-option", "--repo", "--receive-pack", "--exec"}

HINT = (
    "Open an MR only when the whole feature is done, targeting the repo's integration branch "
    "(dev / stage / stable), never main/master. See the opening-an-mr playbook. "
    "If the user says this repo lands by direct merge, ask them to run `git config lockin.land merge` in it."
)


def git(d, *args):
    try:
        return subprocess.run(["git", "-C", d, *args], capture_output=True, text=True, timeout=5).stdout.strip()
    except Exception:
        return ""


def repo_dir(cmd, m, cwd):
    d = cwd
    for c in CD.finditer(cmd[: m.start()]):
        d = os.path.join(d, os.path.expanduser(c.group(1)))
    c = GIT_C.search(m.group(0))
    return os.path.join(d, os.path.expanduser(c.group(1))) if c else d


def pushes_current_main(args, d):
    """`git push`, `git push origin`, `git push origin HEAD` push the checked-out branch; block when that is main."""
    try:
        toks = shlex.split(args)
    except ValueError:
        toks = args.split()
    pos, skip = [], False
    for t in toks:
        if skip:
            skip = False
        elif t in VALUE_OPTS:
            skip = True
        elif t in ("--all", "--mirror"):
            return True
        elif t == "--tags" or t.startswith("-") or ">" in t:
            continue
        else:
            pos.append(t)
    if "--tags" in toks and len(pos) < 2:
        return False
    if len(pos) >= 2 and not any(p in ("HEAD", "@", "+HEAD") for p in pos[1:]):
        return False
    return re.fullmatch(PROTECTED, git(d, "symbolic-ref", "--short", "-q", "HEAD")) is not None


def verdict(cmd: str, cwd=None):
    cwd = cwd or os.getcwd()
    for m in PUSH.finditer(cmd):
        args = m.group(1)
        d = repo_dir(cmd, m, cwd)
        if git(d, "config", "--get", "lockin.land") == "merge":
            continue
        if MR_TARGET.search(args):
            return "MR targeting main/master"
        if REFSPEC.search(args):
            return "push to main/master"
        if pushes_current_main(args, d):
            return "push of the checked-out main/master"
    return None


def message(what):
    return f"mr-guard: blocked {what}. {HINT}"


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
    what = verdict(cmd or "", (data.get("cwd") if mode != "--check" else None) or None)
    if mode == "--cursor":
        out = {"permission": "deny", "agent_message": message(what), "user_message": f"mr-guard: {what}"} if what else {"permission": "allow"}
        print(json.dumps(out))
        return 0
    if what:
        sys.stderr.write(message(what) + "\n")
        return 2
    return 0


def selftest():
    import tempfile
    tmp = tempfile.mkdtemp()  # not a repo: static cases see no config and no current branch
    block = [
        "git push -o merge_request.create -o merge_request.target=main -u origin feat/x",
        "git push -o merge_request.create -o merge_request.target=master origin feat/x",
        "git push -o 'merge_request.target=main' origin feat/x",
        "git push origin main",
        "git push origin HEAD:main",
        "git push -f origin feat/x:refs/heads/master",
        "cd srv && git push origin +main",
        "git -C api-server push origin main",
    ]
    allow = [
        "git push -o merge_request.create -o merge_request.target=dev -u origin feat/x",
        "git push -o merge_request.target=stable origin feat/main-menu",
        "git push -u origin feat/x",
        "git push origin dev",
        "git pull origin main",
        "git fetch origin main",
        "git rebase origin/main",
        "git log main..HEAD",
        "git checkout main",
        "grep -n 'merge_request.target=main' notes.md",
    ]
    for c in block:
        assert verdict(c, tmp), f"should block: {c}"
    for c in allow:
        assert not verdict(c, tmp), f"should allow: {c} (got {verdict(c, tmp)})"

    repo = os.path.join(tmp, "repo")
    subprocess.run(["git", "init", "-q", "-b", "main", repo], check=True)
    on_main_block = ["git push -u origin HEAD", "git push", "git push origin", "git push --all origin",
                     "git push -o merge_request.title='fix the thing' origin HEAD 2>&1",
                     f"cd {repo} && git push -u origin HEAD"]
    on_main_allow = ["git push origin feat/x", "git push --tags origin", "git push origin v1.2.0"]
    for c in on_main_block:
        assert verdict(c, repo), f"should block on main: {c}"
    assert verdict(f"git -C {repo} push origin HEAD", tmp), "git -C must resolve the repo"
    for c in on_main_allow:
        assert not verdict(c, repo), f"should allow on main: {c} (got {verdict(c, repo)})"
    subprocess.run(["git", "-C", repo, "checkout", "-q", "-b", "feat/x"], check=True)
    assert not verdict("git push -u origin HEAD", repo), "HEAD on a feature branch is fine"
    subprocess.run(["git", "-C", repo, "config", "lockin.land", "merge"], check=True)
    for c in ("git push origin main", "git push origin HEAD:main", f"cd {repo} && git push origin main"):
        assert not verdict(c, repo if not c.startswith("cd") else tmp), f"lockin.land=merge should allow: {c}"
    subprocess.run(["rm", "-rf", tmp])
    n = len(block) + len(on_main_block) + 1
    print(f"selftest ok: {n} blocked, {len(allow) + len(on_main_allow) + 4} allowed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
