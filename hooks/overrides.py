#!/usr/bin/env python3
"""Override prefixes shared by the guards: `ALLOW_<X>="<reason>" <command>`.

A bare `ALLOW_LOW_DISK=1` became a habit (retro 2026-12-07: five implementers prefixed it, then the disk ran out),
so an override names its reason in words, and every override a guard honours is appended to
~/.agents/hooks/overrides.log as `<iso time>\t<cwd>\t<reason>\t<command>` for the replay to count.

Not a hook: guards import it (`python3 overrides.py --selftest` runs its asserts).
"""
import os
import re
import sys
import time

LOG = os.path.expanduser("~/.agents/hooks/overrides.log")


def reason(cmd: str, var: str):
    """The value of `VAR=...` set in the command (quotes stripped), "" when set empty, or None when not set."""
    m = re.search(r"(?:^|[\s;&|(])" + re.escape(var) + r"""=(?:"([^"]*)"|'([^']*)'|([^\s;&|)]*))""", cmd)
    if not m:
        return None
    return next(g for g in m.groups() if g is not None).strip()


def valid(why: str) -> bool:
    """A reason is words, not a flag: `1`, `true`, `yes` and anything without a 3-letter word are refused."""
    return bool(re.search(r"[A-Za-z]{3}", why)) and why.lower() not in ("true", "yes")


def record(why: str, cmd: str):
    try:
        with open(LOG, "a") as f:
            one_line = " ".join(cmd.split())[:500]
            f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S%z')}\t{os.getcwd()}\t{why}\t{one_line}\n")
    except OSError:
        pass


def selftest():
    assert reason('ALLOW_LOW_DISK="ticket 3 hotfix, 8 GB is enough" git worktree add x', "ALLOW_LOW_DISK") == "ticket 3 hotfix, 8 GB is enough"
    assert reason("cd a && ALLOW_SLEEP='deploy needs 2 min' sleep 120", "ALLOW_SLEEP") == "deploy needs 2 min"
    assert reason("ALLOW_LOW_DISK=1 git worktree add x", "ALLOW_LOW_DISK") == "1"
    assert reason("ALLOW_LOW_DISK= git worktree add x", "ALLOW_LOW_DISK") == ""
    assert reason("git worktree add x", "ALLOW_LOW_DISK") is None
    assert reason("XALLOW_LOW_DISK=1 git worktree add x", "ALLOW_LOW_DISK") is None
    for bad in ("1", "", "true", "YES", "ok", "0"):
        assert not valid(bad), bad
    for good in ("hotfix", "one-off docs worktree", "8 GB left, single ticket"):
        assert valid(good), good
    print("selftest ok: reason parsing and validation")
    return 0


if __name__ == "__main__":
    sys.exit(selftest() if sys.argv[1:] == ["--selftest"] else 2)
