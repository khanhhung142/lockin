#!/usr/bin/env python3
"""Monthly trends of how the user works with agents, from Claude Code and pi session logs, plus the lockin pack's size.

  session-trends.py [--months N] [--pack <lockin repo>] [--telegram [--remind]]
  session-trends.py --install [day of month] [hour]   launchd job lockin.session-trends (default day 1, 09:00)
  session-trends.py --uninstall

Per month: prompts per active day, agent hours per day (summed across parallel sessions), P50/P90 minutes from a
prompt to the agent's last message before the next prompt, projects worked on 5+ days, and the pack's Markdown lines
at month end. Subagent work is not counted: Claude Code sidechains are skipped, and pi saves subagent sessions under
sessions/subagents/<parent>/, outside the sessions/*/*.jsonl glob.
Then a `grind.sh metrics --all` table (gate metrics of grind runs) per project folder with .scratch/*/issues that a
session worked in during those months.
--telegram also sends the table through ~/.agents/hooks/notify.py say (the user's Telegram bot); --remind adds a line asking
for the prune pass (the monthly launchd job uses it).
"""
import argparse
import glob
import json
import os
import subprocess
import sys
from collections import defaultdict
from datetime import datetime

MAX_TURN = 6 * 3600  # a gap longer than this is the user away, not the agent working
LABEL = "lockin.session-trends"
PLIST = os.path.expanduser(f"~/Library/LaunchAgents/{LABEL}.plist")


def schedule(install, day=1, hour=9):
    import plistlib
    gui = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", gui, PLIST], capture_output=True)
    if not install:
        if os.path.exists(PLIST):
            os.remove(PLIST)
        print(f"removed {LABEL}")
        return
    log = os.path.expanduser("~/.agents/lockin/maintain/session-trends.log")
    os.makedirs(os.path.dirname(log), exist_ok=True)
    with open(PLIST, "wb") as f:
        plistlib.dump({
            "Label": LABEL,
            "ProgramArguments": ["/usr/bin/env", "python3", os.path.realpath(__file__), "--telegram", "--remind"],
            "StartCalendarInterval": {"Day": day, "Hour": hour, "Minute": 0},
            "EnvironmentVariables": {"HOME": os.path.expanduser("~"), "PATH": os.environ.get("PATH", "/usr/bin:/bin")},
            "StandardOutPath": log, "StandardErrorPath": log,
        }, f)
    subprocess.run(["launchctl", "bootstrap", gui, PLIST], check=True)
    print(f"scheduled {LABEL}: day {day} of each month at {hour}:00 (a missed run fires on wake); log {log}")


def ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def text_of(c):
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return " ".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text")
    return ""


def turns_of(events):
    """events: (time, 'prompt'|'agent', project) in file order -> [(start, seconds, project)]."""
    out, cur, last = [], None, None
    for t, kind, proj in events + [(None, "prompt", None)]:
        if kind == "prompt":
            if cur and last and 0 <= (last - cur[0]).total_seconds() < MAX_TURN:
                out.append((cur[0], (last - cur[0]).total_seconds(), cur[1]))
            cur, last = (t, proj), None
        elif cur:
            last = t
    return out


def claude_turns():
    out = []
    for f in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")):
        proj, ev = f.split("/")[-2], []
        for line in open(f, errors="ignore"):
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if o.get("isSidechain") or o.get("isMeta") or "timestamp" not in o:
                continue
            if o.get("type") == "assistant":
                ev.append((ts(o["timestamp"]), "agent", proj))
            elif o.get("type") == "user":
                c = o.get("message", {}).get("content")
                if isinstance(c, list) and any(isinstance(x, dict) and x.get("type") == "tool_result" for x in c):
                    ev.append((ts(o["timestamp"]), "agent", proj))
                    continue
                txt = text_of(c)
                if txt and not txt.startswith("<") and not o.get("isCompactSummary"):
                    ev.append((ts(o["timestamp"]), "prompt", proj))
        out += turns_of(ev)
    return out


def pi_turns():
    out = []
    for f in glob.glob(os.path.expanduser("~/.pi/agent/sessions/*/*.jsonl")):
        proj, ev = f.split("/")[-2], []
        for line in open(f, errors="ignore"):
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if o.get("type") != "message":
                continue
            role = o["message"].get("role")
            if role == "user":
                txt = text_of(o["message"].get("content"))
                if txt and not txt.startswith("The conversation history before this point"):
                    ev.append((ts(o["timestamp"]), "prompt", proj))
            elif role in ("assistant", "toolResult"):
                ev.append((ts(o["timestamp"]), "agent", proj))
        out += turns_of(ev)
    return out


def pack_lines(repo, month):
    """Markdown lines under skills/ and agents/ at the last commit of the month."""
    if not repo:
        return ""
    y, m = map(int, month.split("-"))
    end = f"{y + m // 12}-{m % 12 + 1:02d}-01"
    rev = subprocess.run(["git", "-C", repo, "rev-list", "-1", f"--before={end}", "HEAD"],
                         capture_output=True, text=True).stdout.strip()
    if not rev:
        return "-"
    files = subprocess.run(["git", "-C", repo, "ls-tree", "-r", "--name-only", rev, "skills", "agents"],
                           capture_output=True, text=True).stdout.split()
    n = 0
    for f in files:
        if f.endswith(".md"):
            n += subprocess.run(["git", "-C", repo, "show", f"{rev}:{f}"], capture_output=True, text=True).stdout.count("\n")
    return str(n)


def session_cwds(since):
    """Working dirs of the Claude Code and pi sessions written since <since> (epoch seconds)."""
    out = set()
    for f in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")) + \
            glob.glob(os.path.expanduser("~/.pi/agent/sessions/*/*.jsonl")):
        if os.path.getmtime(f) < since:
            continue
        with open(f, errors="ignore") as fh:
            for i, line in enumerate(fh):
                if i > 50:
                    break
                if '"cwd"' in line:
                    try:
                        out.add(json.loads(line)["cwd"])
                        break
                    except (ValueError, KeyError):
                        continue
    return out


def grind_projects(cwds):
    """Project folders holding .scratch/<feature>/issues: a session in a worktree or a child repo counts for its project."""
    out = set()
    stop = os.path.expanduser("~")
    for d in cwds:
        d = d.split("/.worktrees/")[0]
        while d and d != stop and d != "/":
            if glob.glob(os.path.join(d, ".scratch", "*", "issues")):
                out.add(d)
                break
            d = os.path.dirname(d)
    return sorted(out)


def grind_metrics(months):
    """grind.sh metrics --all per project worked on since the first shown month; empty when there is none."""
    if not months:
        return ""
    grind = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "..", "grind", "grind.sh")
    since = datetime.strptime(months[0], "%Y-%m").timestamp()
    parts = []
    for proj in grind_projects(session_cwds(since)):
        r = subprocess.run(["bash", grind, "metrics", "--all", proj], capture_output=True, text=True)
        if r.returncode == 0 and not r.stdout.rstrip().splitlines()[-1].startswith("0 features"):
            parts.append(f"grind metrics: {proj.replace(os.path.expanduser('~'), '~')}\n{r.stdout.rstrip()}")
    return "\n\n".join(parts)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--months", type=int, default=6)
    ap.add_argument("--pack", default=os.path.expanduser("~/Desktop/myprj/lockin"))
    ap.add_argument("--telegram", action="store_true")
    ap.add_argument("--remind", action="store_true")
    ap.add_argument("--install", nargs="*", type=int, metavar="DAY HOUR")
    ap.add_argument("--uninstall", action="store_true")
    a = ap.parse_args()
    if a.install is not None or a.uninstall:
        return schedule(a.install is not None, *(a.install or []))
    pack = a.pack if os.path.isdir(os.path.join(a.pack, ".git")) or os.path.isfile(os.path.join(a.pack, ".git")) else ""

    by = defaultdict(list)
    for start, sec, proj in claude_turns() + pi_turns():
        by[start.strftime("%Y-%m")].append((start, sec, proj))
    rows = ["month    prompts/day  agent-h/day  p50m  p90m  projects5d  pack-lines"]
    shown = sorted(by)[-a.months:]
    for m in shown:
        t = by[m]
        days = len({x[0].date() for x in t})
        d = sorted(x[1] for x in t)
        q = lambda p: d[min(len(d) - 1, int(p * len(d)))] / 60  # noqa: E731
        pdays = defaultdict(set)
        for x in t:
            pdays[x[2]].add(x[0].date())
        steady = sum(1 for s in pdays.values() if len(s) >= 5)
        rows.append(f"{m}  {len(t) / days:11.0f}  {sum(d) / 3600 / days:11.1f}  {q(.5):4.1f}  {q(.9):4.1f}"
                    f"  {steady:10}  {pack_lines(pack, m):>10}")
    report = "\n".join(rows)
    gm = grind_metrics(shown)
    if gm:
        report += "\n\n" + gm
    print(report)
    if a.telegram:
        notify = os.path.expanduser("~/.agents/hooks/notify.py")
        if os.path.exists(notify):
            note = "\n\nPrune pass: open an agent in ~/Desktop/myprj/lockin and run /replay trends." if a.remind else ""
            subprocess.run([sys.executable, notify, "say", "session-trends"], input=report + note, text=True)


if __name__ == "__main__":
    main()
