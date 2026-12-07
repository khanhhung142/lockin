#!/usr/bin/env python3
"""recur.py - did each mistake class in the replay log come back after its fix?

    recur.py [--log <log.md>] [--home <dir>]     score every class that carries a Signature
    recur.py --selftest

The log is ~/.agents/lockin/retro/log.md: a `## YYYY-MM-DD ...` heading gives the fix date of the `- Class:` bullets
under it, and a class may carry an indented `Signature: <regex>` line (backticks around the regex are optional).
For each class with a signature it scans the entries after its fix: the earliest `backups/<YYYYMMDD-HHMMSS>` the
section names on its own date (backups are taken just before the edit), else the end of the heading's day; times are
local, as the log is written:
  - bash commands and the user's messages in pi sessions (<home>/.pi/agent/sessions/**/*.jsonl, subagents included)
    and Claude Code sessions (<home>/.claude/projects/**/*.jsonl). Skipped: user messages of subagent sessions (briefs),
    everything from a user message that names replay or retro, or a tool call opening the replay skill or log, on
    (replay's own proofs), heredoc bodies that are data (not fed to a shell, not a script the command then runs),
    and commands that run a guard script (guard tests);
  - BLOCK lines in the hook logs (<home>/.agents/hooks/*.log).
Verdict: RECURRED (a match that ran), BLOCKED-N (every match was refused by a guard), STOPPED (no match).
Then it lists replay/* and retro/* branches, in every repo the log names, whose tip is in no other branch:
a fix nobody merged.
"""
import ast
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

# A guard's refusal in a tool result: a lockin hook (`test-guard: blocked ...`, also inside Claude Code's
# "PreToolUse:Bash hook error: [...]: mr-guard: ..."), or a project script's die line (hanbubble `x: ...`).
BLOCK_RE = re.compile(r"\b[a-z]+[-_]guard: |^x: ", re.M)
# Replay's own work (proofs, evidence greps, guard tests) starts at the user message that names it, or, for an
# automatic run, at the first tool call that opens the replay skill or the retro log.
REPLAY_RE = re.compile(r"(?i)\b(replay|retro)\b")
REPLAY_TOOL_RE = re.compile(r"skills/(?:replay|retro)/|lockin/retro/|\"skill\": ?\"(?:replay|retro)\"")
# A heredoc body is data (a note, a ticket) unless its line feeds a shell or the same command runs the file it wrote
# (`cat > /tmp/r.sh <<EOF ... EOF; nohup bash /tmp/r.sh`); test_guard.py has the first half of this rule.
HEREDOC_RE = re.compile(r"<<-?[ \t]*(['\"]?)(\w+)\1([^\n]*)\n.*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|\Z)", re.S)
SHELL_FED_RE = re.compile(r"(?:^|[\s;&|(/])(?:bash|sh|zsh|dash|ksh|ssh)(?![\w.-])[^|;&\n]*$|\|\s*(?:bash|sh|zsh)\b")
# A command that runs a guard (`test_guard.py --check "<cmd>"`) tests the guard; its quoted command never ran.
GUARD_TEST_RE = re.compile(r"\b[a-z]+_guard\.py\b")
PATH_RE = re.compile(r"(?:~|/Users/[^/\s]+)/[^\s`'\"),;]+")


def drop_heredocs(cmd):
    def keep(m):
        before = cmd[cmd.rfind("\n", 0, m.start()) + 1:m.start()]
        if SHELL_FED_RE.search(before) or SHELL_FED_RE.search(m.group(3)):
            return m.group(0)
        f = re.search(r">\s*(\S+)\s*$", before)
        runs = f and re.search(r"(?:\b(?:bash|sh|zsh|source|nohup|exec|do|then)\s+|(?:^|[;&|])\s*)" + re.escape(f.group(1)) + r"(?=[\s;&|)]|$)",
                               cmd[m.end():], re.M)
        return m.group(0) if runs else "<<" + m.group(3) + "\n"
    return HEREDOC_RE.sub(keep, cmd)


def local_time(ts):
    """YYYY-MM-DDTHH:MM:SS in local time; session timestamps are UTC ISO, hook logs already local."""
    if ts.endswith("Z") or "+" in ts[10:]:
        try:
            return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%dT%H:%M:%S")
        except ValueError:
            pass
    return ts[:19]


def parse_log(text):
    """Classes in file order: {date, name, line, sig}."""
    classes, date, cur, sec, since = [], None, None, 0, {}
    for n, line in enumerate(text.splitlines(), 1):
        m = re.match(r"## (\d{4}-\d{2}-\d{2})", line)
        if m:
            date, cur, sec = m.group(1), None, n
            continue
        for d, t in re.findall(r"backups/(\d{8})-(\d{6})", line):
            at = f"{d[:4]}-{d[4:6]}-{d[6:]}T{t[:2]}:{t[2:4]}:{t[4:]}"
            if date and at[:10] == date:
                since[sec] = min(since.get(sec, at), at)
        if re.match(r"- Class\b", line):
            name = re.sub(r"^- Class[^:]*:\s*", "", line)
            name = re.split(r"(?<=[^.])\. ", name, maxsplit=1)[0]
            cur = {"date": date or "", "sec": sec, "name": name.rstrip(".")[:90], "line": n, "sig": None}
            classes.append(cur)
            continue
        m = re.match(r"\s+Signature:\s*(.+?)\s*$", line)
        if m and cur is not None:
            sig = m.group(1)
            cur["sig"] = sig[1:-1] if len(sig) > 1 and sig[0] == sig[-1] == "`" else sig
        elif not line.startswith((" ", "\t")) and line.strip():
            cur = None
    for c in classes:
        c["since"] = since.get(c["sec"]) or (c["date"] + "T99")  # no backup: from the next day on
    return classes


def _text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text", "") if isinstance(b, dict) else str(b) for b in content)
    return ""


def events(path, sub):
    """(line, local day, 'bash'|'ask', text, blocked) for one session file, up to replay's first user message."""
    calls, results, asks, tool_replay = {}, {}, [], 1 << 30
    with open(path, errors="replace") as f:
        for n, raw in enumerate(f, 1):
            try:
                e = json.loads(raw)
            except ValueError:
                continue
            ts, m = e.get("timestamp") or "", e.get("message") or {}
            if not isinstance(m, dict):
                continue
            role, content = m.get("role"), m.get("content")
            if e.get("type") == "message":  # pi
                if role == "assistant" and isinstance(content, list):
                    for b in content:
                        if b.get("type") == "toolCall" and b.get("name") == "bash":
                            calls[b.get("id")] = (n, ts, str((b.get("arguments") or {}).get("command", "")))
                        if b.get("type") == "toolCall" and REPLAY_TOOL_RE.search(json.dumps(b.get("arguments"))):
                            tool_replay = min(tool_replay, n)
                elif role == "toolResult":
                    results[m.get("toolCallId")] = (bool(m.get("isError")), _text(content))
                elif role == "user":
                    asks.append((n, ts, _text(content)))
            elif e.get("type") == "assistant" and isinstance(content, list):  # Claude Code
                for b in content:
                    if b.get("type") == "tool_use" and b.get("name") == "Bash":
                        calls[b.get("id")] = (n, ts, str((b.get("input") or {}).get("command", "")))
                    if b.get("type") == "tool_use" and REPLAY_TOOL_RE.search(json.dumps(b.get("input"))):
                        tool_replay = min(tool_replay, n)
            elif e.get("type") == "user":
                if isinstance(content, list) and any(b.get("type") == "tool_result" for b in content if isinstance(b, dict)):
                    for b in content:
                        if isinstance(b, dict) and b.get("type") == "tool_result":
                            results[b.get("tool_use_id")] = (bool(b.get("is_error")), _text(b.get("content")))
                elif not e.get("isMeta") and (e.get("origin") or {}).get("kind", "human") == "human":
                    asks.append((n, ts, _text(content)))
                    sub = sub or bool(e.get("isSidechain"))
    replay_at = min(next((n for n, _, t in asks if REPLAY_RE.search(t)), 1 << 30), tool_replay)
    out = []
    for cid, (n, ts, cmd) in calls.items():
        if GUARD_TEST_RE.search(cmd):
            continue
        err, res = results.get(cid, (False, ""))
        out.append((n, local_time(ts), "bash", drop_heredocs(cmd), err and bool(BLOCK_RE.search(res[:2000]))))
    if not sub:
        out += [(n, local_time(ts), "ask", t, False) for n, ts, t in asks]
    return [e for e in out if e[0] < replay_at]


def hook_blocks(hooks):
    """(iso time, command) for every BLOCK line in the hook logs."""
    out = []
    for log in sorted(Path(hooks).glob("*.log")):
        for line in log.read_text(errors="replace").splitlines():
            f = line.split("\t")
            if len(f) < 3 or "BLOCK" not in f[1:-1]:
                continue
            cmd = f[-1]
            if cmd[:1] in "'\"":
                try:
                    cmd = ast.literal_eval(cmd)
                except (ValueError, SyntaxError):
                    pass
            out.append((local_time(f[0]), cmd))
    return out


def git(*args):
    r = subprocess.run(["git", *args], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def repos_named(text, home):
    """Git repos (main checkouts) under the paths the log names; a non-git project folder adds its child repos."""
    repos = set()
    for p in sorted(set(PATH_RE.findall(text))):
        p = Path(p.replace("~", str(home), 1) if p.startswith("~") else p)
        if str(p).startswith(str(Path(home) / ".agents")):
            continue
        while not p.exists() and p != p.parent:
            p = p.parent
        d = p if p.is_dir() else p.parent
        common = git("-C", str(d), "rev-parse", "--path-format=absolute", "--git-common-dir")
        if common:
            repos.add(str(Path(common).parent) if common.endswith("/.git") else common)
            continue
        while d != Path(home) and d != d.parent:  # project folder: its child repos
            kids = [c for c in d.iterdir() if (c / ".git").exists()] if d.is_dir() else []
            if kids:
                repos.update(str(c) for c in kids)
                break
            d = d.parent
    return sorted(repos)


def unmerged(repo):
    """(branch, short sha, date) for replay/* and retro/* branches whose tip no other branch holds."""
    out = []
    refs = git("-C", repo, "for-each-ref", "--format=%(refname:short) %(objectname:short) %(committerdate:short)",
               "refs/heads/replay/", "refs/heads/retro/") or ""
    for line in refs.splitlines():
        name, sha, date = line.split()
        holders = (git("-C", repo, "for-each-ref", "--contains", sha, "--format=%(refname:short)", "refs/heads", "refs/remotes") or "").split()
        if not [h for h in holders if h not in (name, f"origin/{name}", "origin/HEAD", "origin")]:
            out.append((name, sha, date))
    return out


def run(log, home, out=sys.stdout):
    home = Path(home)
    text = Path(log).read_text()
    classes = parse_log(text)
    scored = [c for c in classes if c["sig"]]
    for c in scored:
        try:
            c["re"] = re.compile(c["sig"])
        except re.error as err:
            c["re"], c["error"] = None, str(err)
        c.update(ran=[], blocked=0, logged=0)
    first = min((c["date"] for c in scored if c["date"]), default="9999")
    first = (datetime.strptime(first, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d") if first != "9999" else first
    roots = [(home / ".pi/agent/sessions", "subagents"), (home / ".claude/projects", "subagents")]
    for root, subdir in roots:
        for path in sorted(root.glob("**/*.jsonl")) if root.exists() else []:
            if _mdate(path) <= first:  # not written since the oldest fix
                continue
            for n, at, kind, s, blocked in events(path, subdir in path.relative_to(root).parts):
                for c in scored:
                    if c["re"] and at > c["since"] and c["re"].search(s):
                        if blocked:
                            c["blocked"] += 1
                        else:
                            c["ran"].append((f"{path.relative_to(root)}:{n}", kind, s))
    for at, cmd in hook_blocks(home / ".agents/hooks"):
        for c in scored:
            if c["re"] and at > c["since"] and c["re"].search(cmd):
                c["logged"] += 1

    print("STATUS       SINCE             LOG  CLASS", file=out)
    for c in scored:
        if c.get("error"):
            status = "BAD-REGEX"
        elif c["ran"]:
            status = "RECURRED"
        elif c["blocked"] or c["logged"]:
            status = f"BLOCKED-{max(c['blocked'], c['logged'])}"  # a block shows in the session and the hook log
        else:
            status = "STOPPED"
        since = c["since"].replace("T99", " +1d").replace("T", " ")[:16]
        print(f"{status:<12} {since:<16}  L{c['line']:<3} {c['name']}", file=out)
        if c.get("error"):
            print(f"  regex error: {c['error']}", file=out)
        for where, kind, s in c["ran"][:5]:
            print(f"  {where}  {kind}: {' '.join(s.split())[:140]}", file=out)
        if len(c["ran"]) > 5:
            print(f"  ... {len(c['ran']) - 5} more", file=out)
    print(f"no Signature: {len(classes) - len(scored)} of {len(classes)} classes", file=out)

    print("\nUNMERGED replay/retro branches (tip in no other branch)", file=out)
    found = False
    for repo in repos_named(text, home):
        for name, sha, date in unmerged(repo):
            found = True
            print(f"  {repo}  {name}  {sha}  {date}", file=out)
    if not found:
        print("  none", file=out)


def _mdate(path):
    return datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).strftime("%Y-%m-%d")


def selftest():
    import io
    t = Path(tempfile.mkdtemp(prefix="recur-"))
    repo = t / "home" / "proj" / "app"
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
    sh = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True, env=env)
    repo.mkdir(parents=True)
    sh("init", "-q", "-b", "main")
    sh("commit", "-q", "--allow-empty", "-m", "base")
    sh("branch", "replay/merged")
    sh("checkout", "-q", "-b", "replay/lost")
    sh("commit", "-q", "--allow-empty", "-m", "fix")
    sh("checkout", "-q", "main")
    log = t / "log.md"
    log.write_text("""
## 2026-01-10 - /replay (fixture)

- Class: override by habit. Evidence: x. Level: hook. Revert: git -C ~/proj/app branch -D replay/lost
  Signature: `ALLOW_LOW_DISK=1`
- Class: stash across worktrees. Evidence: y.
  Signature: git( -C \\S+)? stash( |$)(?!list|show)
- Class: asked again. Evidence: z.
  Signature: (?i)hỏi lại
- Class: prose only, no signature.
- Class: heredoc fed to a shell.
  Signature: rm -rf /fixture
- Class: automatic replay.
  Signature: auto-marker
- Class: late the same UTC day is the next local day.
  Signature: late-utc-marker

## 2026-01-20 - later

- Class: never seen again.
  Signature: nothing-matches-this
- Class: broken.
  Signature: (unclosed

## 2026-01-30 - a fix with a backup

Backup of every edited file: ~/.agents/lockin/retro/backups/20260130-101114.

- Class: fixed mid-morning.
  Signature: backup-marker
""")

    def jl(path, rows):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(json.dumps(r) + "\n" for r in rows))

    def pi_bash(i, ts, cmd, err=False, res="ok"):
        return [{"type": "message", "timestamp": ts, "message": {"role": "assistant", "content": [{"type": "toolCall", "id": i, "name": "bash", "arguments": {"command": cmd}}]}},
                {"type": "message", "timestamp": ts, "message": {"role": "toolResult", "toolCallId": i, "isError": err, "content": [{"type": "text", "text": res}]}}]

    def pi_user(ts, text):
        return {"type": "message", "timestamp": ts, "message": {"role": "user", "content": [{"type": "text", "text": text}]}}

    s = t / "home/.pi/agent/sessions"
    jl(s / "--p--/a.jsonl", [pi_user("2026-01-05T00:00:00Z", "/lockin build it"),
                             *pi_bash("1", "2026-01-05T00:00:00Z", "ALLOW_LOW_DISK=1 git worktree add ../w"),  # before the fix
                             *pi_bash("2", "2026-01-12T00:00:00Z", "ALLOW_LOW_DISK=1 git worktree add ../w2"),
                             *pi_bash("3", "2026-01-12T00:00:00Z", "git stash -q", True, "checkout-guard: `git stash` in /r ..."),
                             *pi_bash("6", "2026-01-12T00:00:00Z", "cat > n.md <<'EOF'\nALLOW_LOW_DISK=1 git worktree add x\nEOF\nwc -l n.md"),  # data
                             *pi_bash("7", "2026-01-12T00:00:00Z", "python3 ~/.agents/hooks/worktree_guard.py --check 'ALLOW_LOW_DISK=1 git worktree add x'"),
                             *pi_bash("8", "2026-01-12T00:00:00Z", "bash <<'EOF'\nrm -rf /fixture\nEOF"),
                             *pi_bash("8a", "2026-01-12T00:00:00Z", "cat > /tmp/r.sh <<'EOF'\nrm -rf /fixture/2\nEOF\nnohup bash /tmp/r.sh > l 2>&1 &"),
                             *pi_bash("8b", "2026-01-12T00:00:00Z", "cat > /tmp/notes.sh <<'EOF'\nrm -rf /fixture/3\nEOF\nwc -l /tmp/notes.sh"),
                             *pi_bash("9", "2026-01-10T10:00:00Z", "echo late-utc-marker"),  # 17:00 at +07, the fix day
                             *pi_bash("10", "2026-01-10T20:00:00Z", "echo late-utc-marker"),  # 03:00 the next day at +07
                             *pi_bash("12", "2026-01-30T02:00:00Z", "echo backup-marker"),  # 09:00 at +07, before the backup
                             *pi_bash("13", "2026-01-30T04:00:00Z", "echo backup-marker"),  # 11:00, after it
                             pi_user("2026-01-13T00:00:00Z", "now /replay this session"),
                             *pi_bash("11", "2026-01-13T00:00:00Z", "ALLOW_LOW_DISK=1 git worktree add ../proof")])
    jl(s / "--p--/replay.jsonl", [pi_user("2026-01-12T00:00:00Z", "/replay --since 2w"),
                                  *pi_bash("4", "2026-01-12T00:00:00Z", "git stash -q")])
    jl(s / "subagents/parent/implementer.jsonl", [pi_user("2026-01-12T00:00:00Z", "brief: never say hỏi lại"),
                                                   *pi_bash("5", "2026-01-12T00:00:00Z", "git stash list")])
    jl(s / "--p--/auto.jsonl", [pi_user("2026-01-12T00:00:00Z", "/grind x"),
                                {"type": "message", "timestamp": "2026-01-12T00:00:00Z", "message": {"role": "assistant", "content": [
                                    {"type": "toolCall", "id": "r1", "name": "read", "arguments": {"path": "~/.claude/skills/replay/SKILL.md"}}]}},
                                *pi_bash("20", "2026-01-12T00:00:00Z", "echo auto-marker")])
    c = t / "home/.claude/projects/-p"
    jl(c / "b.jsonl", [{"type": "user", "timestamp": "2026-01-15T00:00:00Z", "message": {"role": "user", "content": "Hỏi lại đi"}},
                       {"type": "assistant", "timestamp": "2026-01-15T00:00:00Z", "message": {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "git -C r stash"}}]}},
                       {"type": "user", "timestamp": "2026-01-15T00:00:00Z", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "is_error": True,
                        "content": "PreToolUse:Bash hook error: [python3 checkout_guard.py --claude]: checkout-guard: `git stash` ..."}]}}])
    hooks = t / "home/.agents/hooks"
    hooks.mkdir(parents=True)
    (hooks / "test-guard.log").write_text("2026-01-12T01:00:00\tBLOCK\t/r\t'git stash -q'\n2026-01-12T01:00:00\tFULL\t/r\t'git stash'\n")
    for p in (t / "home").rglob("*.jsonl"):
        os.utime(p, (2e9, 2e9))  # newer than every fixture fix date

    os.environ["TZ"] = "Asia/Ho_Chi_Minh"
    time.tzset()
    buf = io.StringIO()
    run(log, t / "home", buf)
    got = buf.getvalue()
    checks = [
        (r"RECURRED +2026-01-10 \+1d +L\d+ +override by habit\n  --p--/a\.jsonl:\d+  bash: ALLOW_LOW_DISK=1 git worktree add \.\./w2\n(?!  )", "override recurred once, after the fix"),
        (r"BLOCKED-2 +2026-01-10 .*stash across worktrees", "stash blocked twice (pi + claude), replay session skipped, `stash list` ignored"),
        (r"RECURRED +2026-01-10 .*asked again\n  -p/b\.jsonl:1  ask: Hỏi lại đi\n(?!  )", "Hung's ask counts, a subagent brief does not"),
        (r"STOPPED +2026-01-20 .*never seen again", "no match is STOPPED"),
        (r"BAD-REGEX .*broken", "a bad regex is reported"),
        (r"RECURRED +2026-01-30 10:11 +L\d+ +fixed mid-morning\n  --p--/a\.jsonl:2\d  bash: echo backup-marker\n(?!  )", "the section's backup time is the fix time"),
        (r"no Signature: 1 of 10 classes", "classes without a signature counted"),
        (r"RECURRED .*heredoc fed to a shell\n  .*bash: bash <<'EOF' rm -rf /fixture EOF\n  .*/tmp/r\.sh <<'EOF' rm -rf /fixture/2.*\n(?!  )",
         "a heredoc fed to bash, or written to a script the command runs, is a command; a note is not"),
        (r"STOPPED .*automatic replay", "an automatic replay is cut at the replay skill read"),
        (r"RECURRED .*next local day\n  --p--/a\.jsonl:\d+  bash: echo late-utc-marker\n(?!  )", "days compare in local time"),
        (r"app  replay/lost  \w+", "unmerged replay branch listed"),
    ]
    bad = [why for pat, why in checks if not re.search(pat, got)]
    if "replay/merged" in got:
        bad.append("a merged replay branch is listed")
    if bad:
        print(got)
        print("selftest FAIL: " + "; ".join(bad))
        return 1
    print(f"selftest ok: {len(checks) + 1} checks")
    return 0


if __name__ == "__main__":
    a = sys.argv[1:]
    if a[:1] == ["--selftest"]:
        sys.exit(selftest())
    opts = dict(zip(a[::2], a[1::2]))
    run(opts.get("--log", str(Path.home() / ".agents/lockin/retro/log.md")), opts.get("--home", str(Path.home())))
