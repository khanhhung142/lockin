#!/usr/bin/env python3
"""Gate metrics of grind runs, read-only; grind.sh metrics calls it.

  metrics.py <feature-dir>...      one row per feature dir
  metrics.py --all <project-dir>   every feature with 5+ tickets under <project>/.scratch/ and <project>/.worktrees/*/.scratch/
  metrics.py --selftest

Counts per feature: tickets, done, tickets with a fix round, recheck logs and failing ones, FLAKY.md lines, waves,
wave-review reports with their bug / polish / untagged findings, spar findings, needs-human or triage tickets and
QUESTIONS.md questions; then totals, bug/done and fix/done.
The hidden wave-review reports are read from <home>/.scratch/.wave-review/<feature>/ (home: the checkout that owns
.worktrees/) and only counted, so nothing of them reaches the feature dir or the output beyond numbers.
Counting rules: ~/.agents/lockin/retro/20261207/metrics-commands.md (replay 2026-12-07).
"""
import glob
import os
import re
import subprocess
import sys
import tempfile

COLS = ["tickets", "done", "fix", "rechk", "rfail", "flaky", "waves", "reports", "bug", "polish", "untag", "spar", "human", "quest"]


def read(p):
    try:
        with open(p, errors="ignore") as f:
            return f.read()
    except OSError:
        return ""


def lines(p):
    return read(p).splitlines()


def count(p, rx, flags=0):
    r = re.compile(rx, flags)
    return sum(1 for x in lines(p) if r.search(x))


def home_of(fd):
    """The checkout that owns .worktrees/ (grind.sh home_of): a feature dir inside a worktree maps to the main one."""
    p = os.path.realpath(os.path.join(fd, "..", ".."))
    r = subprocess.run(["git", "-C", p, "rev-parse", "--git-common-dir"], capture_output=True, text=True)
    if r.returncode:
        return p
    return os.path.realpath(os.path.join(p, r.stdout.strip(), ".."))


def tickets(fd):
    return sorted(f for f in glob.glob(os.path.join(fd, "issues", "*.md")) if os.path.basename(f) != "00-index.md")


def status_word(f):
    for x in lines(f):
        if re.match(r"\**Status:", x, re.I):
            m = re.match(r"[a-z-]+", re.sub(r"^\**Status:\**\s*", "", x, flags=re.I).replace("*", "").strip().lower())
            return m.group() if m else ""
    return ""


def findings(report):
    """bug / polish / untagged / skip per finding heading or numbered tagged line under a Findings section."""
    out, inf = [], False
    excl = re.compile(r"[Oo]ut.of.scope|Known|not findings|Not findings|Notes|Cleared|Older")
    skip = re.compile(r"not (a )?defect|not findings|observations|^### notes?[ ,:]|note for|^### note|question for|^### q[0-9]")
    for x in lines(report):
        low = x.lower()
        if x.startswith("## "):
            inf = bool(re.match(r"## .*Findings", x)) and not excl.search(x)
            continue
        if not inf or not (re.match(r"#{3,4} ", x) or re.match(r"[0-9]+\. [*`]*(bug|polish)", low)):
            continue
        b = re.search(r"(^|[^a-z])bug([^a-z]|$)", low)
        p = re.search(r"(^|[^a-z])polish([^a-z]|$)", low)
        if b and (not p or b.start() <= p.start()):
            out.append("bug")
        elif p:
            out.append("polish")
        else:
            out.append("skip" if skip.search(low) else "untagged")
    return out


def spar(p):
    n, s = 0, False
    for x in lines(p):
        if x.startswith("## "):
            s = bool(re.search(r"Dropped|Business|Intent", x))
        if x.startswith("Dropped"):
            s = True
        if not s and (re.match(r"[0-9]+\. ", x) or re.match(r"V[0-9]+\. ", x) or re.match(r"\| S[0-9]+ \|", x)):
            n += 1
    return n


def metrics(fd):
    fd = os.path.realpath(fd)
    t = tickets(fd)
    st = [status_word(f) for f in t]
    m = dict.fromkeys(COLS, 0)
    m["tickets"] = len(t)
    m["done"] = sum(s in ("done", "resolved") for s in st)
    m["human"] = sum(s in ("needs-human", "needs-triage", "ready-for-human") for s in st)
    m["fix"] = sum(1 for f in t if any(re.match(r"#{2,4} +fix round", x, re.I) for x in lines(f)))
    logs = [os.path.join(r, f) for r, _, fs in os.walk(fd) for f in fs
            if "/evidence/" in os.path.join(r, f)[len(fd):] and re.fullmatch(r"recheck.*\.log", f)]
    m["rechk"] = len(logs)
    m["rfail"] = sum(1 for f in logs if any(x.startswith("recheck: fail") for x in lines(f)))
    m["flaky"] = count(os.path.join(fd, "FLAKY.md"), r"^(- |[0-9]+\. )")
    m["waves"] = count(os.path.join(fd, "WAVES.md"), r"^## wave", re.I)
    m["quest"] = count(os.path.join(fd, "QUESTIONS.md"), r"^[0-9]+\. ")
    m["spar"] = spar(os.path.join(fd, "spar", "findings.md"))
    w = os.path.join(home_of(fd), ".scratch", ".wave-review", os.path.basename(fd))
    for r in sorted(glob.glob(os.path.join(w, "*.md"))):
        if read(r).count("\n") <= 5:  # a skip stub
            continue
        m["reports"] += 1
        f = findings(r)
        m["bug"] += f.count("bug")
        m["polish"] += f.count("polish")
        m["untag"] += f.count("untagged")
    return m


def features(project):
    """Feature dirs with 5+ tickets; a feature in several checkouts counts once, the copy with the newest ticket edit."""
    project = os.path.realpath(project)
    best = {}
    for issues in glob.glob(os.path.join(project, ".scratch", "*", "issues")) + \
            glob.glob(os.path.join(project, ".worktrees", "*", ".scratch", "*", "issues")):
        fd = os.path.dirname(issues)
        t = tickets(fd)
        if len(t) < 5:
            continue
        mt = max(os.path.getmtime(f) for f in t)
        name = os.path.basename(fd)
        if name not in best or mt > best[name][0]:
            best[name] = (mt, fd)
    return [best[k][1] for k in sorted(best)]


def table(fds, project=None):
    rows = [(os.path.relpath(fd, project) if project else fd, metrics(fd)) for fd in fds]
    tot = {c: sum(r[1][c] for r in rows) for c in COLS}
    w = max([len("feature")] + [len(os.path.basename(r[0])) for r in rows])
    fmt = lambda name, m: f"{name:<{w}}" + "".join(f" {m[c]:>7}" for c in COLS)  # noqa: E731
    out = [f"{'feature':<{w}}" + "".join(f" {c:>7}" for c in COLS)]
    for path, m in rows:
        out.append(fmt(os.path.basename(path), m))
    out.append(fmt("total", tot))
    rate = lambda a, b: f"{a / b:.2f}" if b else "-"  # noqa: E731
    out.append(f"{len(rows)} features   bug/done {rate(tot['bug'], tot['done'])}   fix/done {rate(tot['fix'], tot['done'])}")
    return "\n".join(out)


def selftest():
    with tempfile.TemporaryDirectory() as t:
        p = os.path.join(t, "proj")
        fd = os.path.join(p, ".scratch", "feat")
        wr = os.path.join(p, ".scratch", ".wave-review", "feat")
        os.makedirs(os.path.join(fd, "issues"))
        os.makedirs(os.path.join(fd, "evidence", "01"))
        os.makedirs(os.path.join(fd, "spar"))
        os.makedirs(wr)
        st = ["**Status:** done", "Status: Resolved (abc)", "**Status:** needs-human", "**Status:** in-progress", "**Status:** done"]
        for i, s in enumerate(st, 1):
            body = f"# {i}\n\n{s}\n" + ("\n### Fix round 1\n" if i == 1 else "")
            open(os.path.join(fd, "issues", f"0{i}-x.md"), "w").write(body)
        open(os.path.join(fd, "issues", "00-index.md"), "w").write("index\n")
        open(os.path.join(fd, "evidence", "01", "recheck.log"), "w").write("recheck: fail\nrecheck: pass\n")
        open(os.path.join(fd, "evidence", "01", "recheck-old.log"), "w").write("recheck: pass\n")
        open(os.path.join(fd, "FLAKY.md"), "w").write("# Flaky\n- a\n1. b\n")
        open(os.path.join(fd, "WAVES.md"), "w").write("## Wave 1\n## wave 2 (x)\n### Wave 3\n")
        open(os.path.join(fd, "QUESTIONS.md"), "w").write("1. q\n2. q\nx\n")
        open(os.path.join(fd, "spar", "findings.md"), "w").write(
            "## Verified\n1. a\nV2. b\n| S3 | c |\n## Dropped\n4. d\n## Other\nDropped:\n5. e\n")
        open(os.path.join(wr, "wave-1.md"), "w").write(
            "# Wave 1\n\n## Findings\n### 1. bug: crash\n### 2. polish: gap\n3. Polish then bug\n### 4. spacing\n"
            "### Notes for later\n## Out of scope findings\n### 5. bug: not counted\n")
        open(os.path.join(wr, "wave-2.md"), "w").write("# skip\n\nskip: nothing visible\n")
        m = metrics(fd)
        want = dict(tickets=5, done=3, fix=1, rechk=2, rfail=1, flaky=2, waves=2, reports=1, bug=1, polish=2, untag=1,
                    spar=3, human=1, quest=2)
        bad = {k: (m[k], v) for k, v in want.items() if m[k] != v}
        assert not bad, f"got, want: {bad}"
        assert features(p) == [os.path.realpath(fd)], features(p)
        out = table(features(p), p)
        assert "1 features   bug/done 0.33   fix/done 0.33" in out, out
    print("selftest ok")


def main(a):
    if a == ["--selftest"]:
        return selftest()
    if len(a) == 2 and a[0] == "--all":
        if not os.path.isdir(a[1]):
            sys.exit(f"no dir {a[1]}")
        return print(table(features(a[1]), os.path.realpath(a[1])))
    if not a or a[0].startswith("-"):
        sys.exit("usage: grind.sh metrics <feature-dir>... | --all <project-dir> | --selftest")
    for fd in a:
        if not os.path.isdir(os.path.join(fd, "issues")):
            sys.exit(f"not a feature dir (no issues/): {fd}")
    print(table(a))


if __name__ == "__main__":
    main(sys.argv[1:])
