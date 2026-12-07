#!/usr/bin/env python3
"""Block blind long sleeps (`sleep N`, N >= 60 s). Shared by Claude Code, Cursor and pi.

A fixed sleep keeps waiting after the thing it waits for has finished or failed: an implementer slept 1700 s after its
test had already failed, and four sessions slept 120-295 s at a time (retro 2026-12-07). `~/.agents/bin/waitfor.sh`
returns as soon as a process exits, a log line appears or a port answers. Sleeps under 60 s (a polling loop's
`sleep 5`) pass. A wait with nothing to watch names its reason: `ALLOW_SLEEP="<reason>" sleep N`, logged to
~/.agents/hooks/overrides.log.

Modes (stdin = the tool's hook JSON), same contract as test_guard.py:
  --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
  --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
  --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
  --selftest run the asserts below
"""
import json
import os
import re
import sys
import time

import overrides
from test_guard import QUOTED, _drop_heredocs, _unwrap_shell_c

LOG = os.path.expanduser("~/.agents/hooks/wait-guard.log")
LIMIT = 60
# sleep in command position (line start, after ;&|(){ or do/then/else, env assignments, a launcher), with literal
# durations only: `sleep $N` cannot be judged from the text and passes.
SLEEP = re.compile(r"(?:^|[;&|(){}\n]|\b(?:do|then|else|time|nohup|exec|command)\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*"
                   r"sleep\s+((?:\d+(?:\.\d+)?[smhd]?\s*)+)(?=$|[;&|)}\n])")
UNIT = {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}
EXAMPLE = "go test ./internal/x/... > /tmp/t.log 2>&1 & ~/.agents/bin/waitfor.sh --pid $! --log /tmp/t.log --timeout 1800"


def seconds(args: str) -> float:
    return sum(float(n) * UNIT[u] for n, u in re.findall(r"(\d+(?:\.\d+)?)([smhd]?)", args))


def verdict(cmd: str):
    """The longest blind sleep in seconds when it is >= LIMIT and no reasoned ALLOW_SLEEP covers it, else None."""
    code = QUOTED.sub(lambda q: q.group()[0] + "x" * (len(q.group()) - 2) + q.group()[-1], _unwrap_shell_c(_drop_heredocs(cmd)))
    longest = max((seconds(m.group(1)) for m in SLEEP.finditer(code)), default=0)
    if longest < LIMIT:
        return None
    why = overrides.reason(cmd, "ALLOW_SLEEP")
    if why is not None and overrides.valid(why):
        overrides.record(why, cmd)
        return None
    return longest


def message(n, cmd=""):
    why = overrides.reason(cmd, "ALLOW_SLEEP")
    refused = f"`ALLOW_SLEEP={why}` is not a reason. " if why is not None else ""
    return (f"wait-guard: {refused}a blind `sleep {n:g}` keeps waiting after what you wait for has finished or failed "
            f"(retro 2026-12-07: an implementer slept 1700 s after its test had failed). Wait for the condition instead; "
            f"waitfor.sh returns as soon as it holds and prints the log tail: `{EXAMPLE}` "
            f"(also `--log <file> --until 'PASS|FAIL|panic'`, `--port <n>`; exit 124 on timeout). "
            f"A polling loop with `sleep` under {LIMIT} s passes. With nothing to watch, name the reason: "
            f"`ALLOW_SLEEP=\"<reason>\" sleep {n:g}` (logged to ~/.agents/hooks/overrides.log).")


def _log(cmd):
    try:
        with open(LOG, "a") as f:
            f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')}\tBLOCK\t{os.getcwd()}\t{cmd[:300]!r}\n")
    except OSError:
        pass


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
    cmd = cmd or ""
    n = verdict(cmd)
    msg = message(n, cmd) if n is not None else None
    if msg:
        _log(cmd)
    if mode == "--cursor":
        print(json.dumps({"permission": "deny", "agent_message": msg, "user_message": f"wait-guard: blind sleep {n:g}s"} if msg else {"permission": "allow"}))
        return 0
    if msg:
        sys.stderr.write(msg + "\n")
        return 2
    return 0


def selftest():
    global LOG
    LOG = overrides.LOG = os.devnull
    block = [
        # the real ones (retro 2026-12-07)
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
    ]
    allow = [
        "sleep 5",
        "sleep 59",
        "sleep 0.5; curl localhost:8080",
        "until curl -sf localhost:8080/health; do sleep 5; done",
        "while kill -0 $PID 2>/dev/null; do sleep 30; done; tail x.log",
        "sleep $N",
        "grep -n 'sleep 300' scripts/*.sh",
        "echo \"sleep 600\"",
        "git commit -m 'drop sleep 120 from the wait loop'",
        "python3 -c 'import time; time.sleep(300)'",
        "cat > notes.md <<'EOF'\nsleep 300\nEOF",
        "rg -n sleep src | head",
        "ALLOW_SLEEP=\"rate limit resets in 2 min, no signal to watch\" sleep 120",
        "~/.agents/bin/waitfor.sh --pid 123 --timeout 1800",
    ]
    for c in block:
        assert verdict(c) is not None, f"should block: {c!r}"
    for c in allow:
        assert verdict(c) is None, f"should allow: {c!r} (got {verdict(c)})"
    assert verdict("sleep 1m 30s") == 90 and verdict("sleep 2m") == 120
    m = message(300, "ALLOW_SLEEP=1 sleep 300")
    assert "waitfor.sh" in m and "is not a reason" in m and 'ALLOW_SLEEP="<reason>"' in m
    import tempfile
    with tempfile.NamedTemporaryFile("r") as log:
        overrides.LOG = log.name
        assert verdict("ALLOW_SLEEP='deploy has no health endpoint' sleep 120") is None
        assert log.read().split("\t")[2] == "deploy has no health endpoint"
    print(f"selftest ok: {len(block)} blocked, {len(allow)} allowed, override logged")
    return 0


if __name__ == "__main__":
    sys.exit(main())
