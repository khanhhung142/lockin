#!/usr/bin/env python3
"""Block full-suite test runs in the inner loop. Shared by Claude Code, Cursor and pi.

Full suites (`go test ./...`, `make test|e2e`, bare Playwright / `pnpm e2e`) run once,
in the final gate, prefixed with FULL=1. Everything else must be targeted.

Modes (stdin = the tool's hook JSON):
  --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
  --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
  --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
  --selftest run the asserts below
"""
import json
import os
import re
import shlex
import sys
import time

LOG = os.path.expanduser("~/.agents/hooks/test-guard.log")

TARGETED_HINT = (
    "Run only the tests covering what you changed: "
    "`go test ./internal/<pkg>/...` (or `-run '^TestX$'`), "
    "`playwright test e2e/<file>.spec.ts` / `--only-changed` / `-g '<name>'`. "
    "Full suite runs ONCE in the final gate, after every ticket is done, as `FULL=1 <cmd>`."
)

# Quoted strings are dropped before matching, so `pgrep -f "playwright test"` passes; the body of `sh -c '...'`
# (bash, zsh, dash, ksh; behind nohup, env, timeout or caffeinate) is unwrapped first, since a shell runs it.
QUOTED = re.compile(r"'[^']*'|\"(?:[^\"\\]|\\.)*\"")
# The text between the previous quote and a quoted word ends in `<shell> [-flags] -c ` (`-lc`, `-ec` included).
SHELL_C = re.compile(r"(?:^|[\s;&|(])(?:[\w./-]*/)?(?:ba|z|da|k)?sh\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*c\s+$")
DQ_ESCAPE = re.compile(r'\\(["\\$`])')
RULES = [
    (re.compile(r"\bgo\s+test\b[^;&|]*(?:^|\s)\./\.\.\.(?=\s|$|[;&|)])"), "go test ./... (whole module)"),
    (re.compile(r"\bmake\s+(?:[^;&|]*\s)?(?:test|e2e|test-all|test-e2e)(?=\s|$|[;&|)])"), "make test/e2e (whole suite)"),
]
PW = re.compile(r"\bplaywright\s+test\b([^;&|]*)")
# The verify skill's journey runner (scout/references/journeys.md). The runner itself refuses a call that names no
# journey file without FULL=1 (it sees the expanded arguments, the hook does not), so the hook only counts an
# untargeted FULL=1 call as a whole suite for the side-by-side rule. journeys.sh where it runs (command position:
# line start, after ;&|( , an env assignment or a launcher word), not as an argument of grep, ls or `bash -n`, the
# tail of `launch.sh`, or the value of `J=.../journeys.sh` (retro 2026-12-04: 16 blocks in one grind run).
JOURNEYS = re.compile(r"(?:^|[;&|(\n]|(?<![\w./-])(?:nohup|bash|sh|zsh|env|time|exec|caffeinate(?:\s+-\w+)*)\s|[A-Za-z_]\w*=\S*\s)"
                      r"\s*[^\s;&|()=]*journeys\.sh\b([^;&|\n]*)")
# One journey file: a plain path (no glob, no substitution) ending in .spec.<ext>, .test.<ext> or _test.<ext>.
JOURNEY_FILE = re.compile(r"[^\s*?\[\]$`<>]+(?:\.spec\.|\.test\.|_test\.)\w+")
REDIRECT = re.compile(r"^\d*(?:>>?|<|&>)")
PKG_E2E = re.compile(r"\b(?:pnpm|npm|yarn|bun)\s+(?:-\S+\s+)*(?:run\s+)?(?:e2e|test:e2e)\b([^;&|]*)")
TARGETING = re.compile(r"(?:\.spec\.|\.test\.|\be2e/\S|\s-g\s|--grep|--only-changed|--last-failed|:\d+)")
FULL = re.compile(r"(?:^|[\s;&|(])FULL=1\b")
# A heredoc body is data (a ticket, notes, findings that quote test commands), unless its line feeds a shell.
HEREDOC = re.compile(r"<<(-?)\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\2[^\n]*\n")
SHELL_FED = re.compile(r"(?:^|[\s|;&(])(?:bash|sh|zsh|dash|ksh|ssh)(?=\s|$)")
CD = re.compile(r"(?:^|[;&|(]\s*)cd\s+([^\s;&|)]+)")
GO_ALL = RULES[0][0]
# Whole suites, counted only to keep FULL=1 runs from sharing the host (quoted `sh -c '...'` bodies included).
SUITE = [GO_ALL, RULES[1][0], re.compile(r"\b(?:pnpm|npm|yarn|bun)\s+(?:-\S+\s+)*(?:run\s+)?(?:test|e2e|test:e2e)\b(?![:\w-])([^;&|'\"]*)"),
         re.compile(r"\b(?:vitest|playwright\s+test)\b([^;&|'\"]*)")]
# A background `&` (not &&, >&, &>, |&, 2>&1) ends a job that runs beside what follows it.
BG = re.compile(r"(?<![&>|<])&(?![&>])")
PARALLEL_NOTE = (
    "this command starts {n} full suites at once. Full suites that share the host fail from load "
    "(context deadline, 503s, e2e timeouts) and then pass alone: FLAKY.md of bifrost-datasheet, model-split, "
    "ui-fixes, agency-itoken and strict-model. Chain them in ONE background job so they run one after another: "
    "`(cd <server> && FULL=1 make test > a.log 2>&1; cd <web> && FULL=1 pnpm e2e > b.log 2>&1) &`, "
    "and start reviewers, adversaries or verify stacks only after they finish."
)
FULL_GO_NOTE = (
    "FULL=1 go test ./... in a repo whose Makefile has a `test` target: run `FULL=1 make test` instead. "
    "It carries the suite's own flags (timeout, GOWORK); bare `go test ./...` dies at the 10 min default timeout "
    "and leaves the harness half-cleaned (retro 2026-11-20)."
)


def _drop_heredocs(cmd: str) -> str:
    """Remove heredoc bodies that are data; keep the ones a shell runs (`bash <<EOF`, `cat <<EOF | sh`)."""
    out, pos = [], 0
    for m in HEREDOC.finditer(cmd):
        if m.start() < pos:
            continue  # an `<<` inside a body already dropped
        line_start = cmd.rfind("\n", 0, m.start()) + 1
        body_start = m.end()
        end = re.compile(r"(?m)^" + (r"\t*" if m.group(1) else "") + re.escape(m.group(3)) + r"[ \t]*$").search(cmd, body_start)
        body_end = end.start() if end else len(cmd)
        if SHELL_FED.search(cmd[line_start:body_start]):
            continue
        out.append(cmd[pos:body_start])
        pos = body_end
    out.append(cmd[pos:])
    return "".join(out)


def _unwrap_shell_c(cmd: str, depth=0) -> str:
    """Replace each quoted `-c` body of a shell with `(body)`, so the rules see the command it runs
    (retro 2026-12-07: `FULL=1 nohup sh -c 'GOWORK=off go test ./...'` passed and died at the 10 min timeout).
    shortcut: an unquoted one-word body (`sh -c make`) and `$'...'` bodies stay opaque; nobody wraps tests that way yet."""
    if depth > 3:
        return cmd
    out, pos, prev = [], 0, 0
    for q in QUOTED.finditer(cmd):
        shell_c, prev = SHELL_C.search(cmd[prev:q.start()]), q.end()
        if not shell_c:
            continue
        body = q.group()[1:-1]
        if q.group()[0] == '"':
            body = DQ_ESCAPE.sub(r"\1", body)
        out.append(cmd[pos:q.start()] + "(" + _unwrap_shell_c(body, depth + 1) + ")")
        pos = q.end()
    out.append(cmd[pos:])
    return "".join(out)


def verdict(cmd: str):
    """Return a block reason, or None to allow."""
    cmd = _unwrap_shell_c(_drop_heredocs(cmd))
    bare = QUOTED.sub("''", cmd)
    # FULL=1 counts only outside quotes: `grep "a|FULL=1" x; go test ./...` once passed as a final-gate run.
    if FULL.search(bare):
        if GO_ALL.search(bare) and "-timeout" not in bare and _makefile_has_test(_target_dir(bare)):
            return "FULL_GO"
        n = _parallel_suites(cmd)
        if n > 1:
            return f"PARALLEL:{n}"
        _log("FULL", cmd)
        return None
    cmd = QUOTED.sub("''", cmd)
    for rx, what in RULES:
        if rx.search(cmd):
            return what
    for rx, what in ((PW, "playwright test (whole suite)"), (PKG_E2E, "e2e script (whole suite)")):
        for m in rx.finditer(cmd):
            if not TARGETING.search(m.group(1) + " "):
                return what
    return None


def _journey_files(args):
    """Journey files named among the arguments of one journeys.sh call: positional words only, so a redirect target,
    a glob or a substitution never counts (retro 2026-12-02: `journeys.sh > journeys/out.log` passed as targeted)."""
    try:
        words = shlex.split(args)
    except ValueError:
        return 0
    files, skip = 0, False
    for w in words:
        if skip:
            skip = False
            continue
        r = REDIRECT.match(w)
        if r:
            skip = r.end() == len(w)  # `> file` takes the next word; `>file` and `2>&1` do not
            continue
        if not w.startswith("-") and JOURNEY_FILE.fullmatch(w):
            files += 1
    return files


def _journeys_targeted(cmd):
    """False when a journeys.sh call names no journey file. Calls are found with quoted text masked (same length), so
    journeys.sh inside a string is not a call; arguments are read from the raw text, so a quoted path is a path."""
    masked = QUOTED.sub(lambda q: q.group()[0] + "x" * (len(q.group()) - 2) + q.group()[-1], cmd)
    return all(_journey_files(cmd[m.start(1):m.end(1)]) for m in JOURNEYS.finditer(masked))


def _parallel_suites(cmd):
    """How many `&`-separated jobs of the command run a whole suite; >1 means suites run side by side.
    shortcut: a `for ...; do ... & done` loop is one job here, though its iterations run in parallel."""
    jobs = 0
    for job in BG.split(cmd):
        if not _journeys_targeted(job):
            jobs += 1
            continue
        for rx in SUITE:
            m = rx.search(job)
            if m and not (m.groups() and TARGETING.search(m.group(1) + " ")):
                jobs += 1
                break
    return jobs


def _target_dir(cmd):
    """The directory the command runs in: cwd, moved by every `cd <dir>` before the test."""
    d = os.getcwd()
    for m in CD.finditer(cmd):
        d = os.path.normpath(os.path.join(d, os.path.expanduser(m.group(1))))
    return d


def _makefile_has_test(d):
    """True when the nearest Makefile up to the repo root defines a `test:` target."""
    while True:
        mk = os.path.join(d, "Makefile")
        if os.path.isfile(mk):
            try:
                return re.search(r"(?m)^test\s*:", open(mk).read()) is not None
            except OSError:
                return False
        if os.path.exists(os.path.join(d, ".git")) or os.path.dirname(d) == d:
            return False
        d = os.path.dirname(d)


def _log(kind, cmd):
    try:
        with open(LOG, "a") as f:
            f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')}\t{kind}\t{os.getcwd()}\t{cmd[:300]!r}\n")
    except OSError:
        pass


def message(what):
    if what == "FULL_GO":
        return f"test-guard: blocked. {FULL_GO_NOTE}"
    if what.startswith("PARALLEL:"):
        return "test-guard: blocked: " + PARALLEL_NOTE.format(n=what.split(":")[1])
    return f"test-guard: blocked {what}. {TARGETED_HINT}"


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
    if what:
        _log("BLOCK", cmd)
    if mode == "--cursor":
        out = {"permission": "deny", "agent_message": message(what), "user_message": f"test-guard: {what}"} if what else {"permission": "allow"}
        print(json.dumps(out))
        return 0
    if what:
        sys.stderr.write(message(what) + "\n")
        return 2
    return 0


def selftest():
    global LOG
    LOG = os.devnull
    block = [
        "go test ./...",
        "cd srv && GOWORK=off go test -count=1 ./... 2>&1 | tail",
        "go test -race ./... -run X",
        "make test",
        "make -C srv e2e",
        "pnpm -s e2e --workers=2",
        "npm run e2e",
        "pnpm exec playwright test",
        "npx playwright test --reporter=line",
        "bash <<'EOF'\ncd srv && make test\nEOF",
        "cat <<EOF | sh\npnpm e2e\nEOF",
        "cat > notes.md <<'EOF'\nmake test\nEOF\nmake test",
        "cat <<-EOF > x\n\tFULL=1 is in the note\n\tEOF\nmake test",
        "grep -E \"a|FULL=1\" x; go test ./...",
        "git commit -m 'FULL=1 make test passed' && make test",
        # a whole suite inside `sh -c` (retro 2026-12-07): the quoted body is a command too
        "bash -c \"go test ./...\"",
        "nohup sh -c 'GOWORK=off go test ./... -count=1' > /tmp/x.log 2>&1 &",
        "env CI=1 caffeinate -i timeout 900 zsh -lc 'cd web && pnpm e2e'",
        "/bin/bash -e -c \"make -C srv test\"",
        "sh -c 'echo start; sh -c \"make test\"'",
    ]
    allow = [
        "go test ./internal/middleware/ -run '^TestTraceHeader$'",
        "go test ./internal/usage/...",
        "go build ./... && go vet ./...",
        "FULL=1 go test ./...",
        "cd w; FULL=1 nohup sh -c 'FULL=1 make test; echo done' > a.log 2>&1 &",
        "grind.sh tick 01.md 1 \"FULL=1 make test exit 0 (logs/full.log)\"",
        "FULL=1 pnpm e2e",
        "pnpm exec playwright test e2e/access.spec.ts -g 'side menu'",
        "pnpm e2e e2e/usage.spec.ts",
        "playwright test --only-changed",
        "playwright test -g 'login'",
        "make build",
        "make gen-api",
        "vitest run",
        "pnpm test",
        "git commit -m 'make tests faster'",
        "until ! pgrep -f \"playwright test\" >/dev/null; do sleep 5; done",
        "grep -n 'go test ./...' Makefile",
        # heredoc bodies are data (retro 2026-11-27: three orchestrator writes of notes and tickets blocked)
        "cd .scratch/f; cat > spar/findings.md <<'EOF'\nFull suites: `FULL=1 pnpm e2e` 230/230, server `make test` green\nEOF\nls",
        "cat >> DECISIONS.md <<EOF\n- 14 - run make test with -tags bench\nEOF",
        "python3 - <<'PY'\nprint('pnpm e2e')\nPY",
        ".agents/skills/verify-x/scripts/journeys.sh web/journeys/wallet-top-up.spec.ts",
        "S/journeys.sh server/journeys/gateway_call_test.go web/journeys/llm-keys-create.spec.ts",
        "FULL=1 .agents/skills/verify-x/scripts/journeys.sh",
        "S/journeys.sh \"web/journeys/a.spec.ts\"",
        "S/journeys.sh 'web/journeys/a.spec.ts' > j.log 2>&1",
        "S/journeys.sh --slot 2 web/journeys/a.spec.ts",
        "grep -n journeys.sh README.md",
        "python3 hooks/test_guard.py --check '(cd srv && FULL=1 make test; FULL=1 S/journeys.sh > j.log) &'",
        "bash -n .agents/skills/verify-x/scripts/journeys.sh && chmod +x scripts/journeys.sh",
        # The runner refuses a call with no journey file unless FULL=1 (scout journeys.md); it sees what `$F` expands to.
        "S/journeys.sh $F > j.log 2>&1",
        "F=$(ls web/journeys/a-*.spec.ts); VERIFY_X_DIR=$W .agents/skills/verify-x/scripts/journeys.sh $F",
        # retro 2026-12-04: blocked in the journeys grind run though nothing ran the runner
        "cd scripts; grep -n 'MYSQL_USER' lib.sh launch.sh journeys.sh | head -20; bash -n lib.sh launch.sh",
        "cd scripts && for f in launch.sh journeys.sh; do echo \"== $f\"; grep -n TZ \"$f\"; done",
        "cd /w && W=$PWD/.worktrees; J=$PWD/.agents/skills/verify-x/scripts/journeys.sh; ls $W/a/journeys",
        "cd /w; J=.agents/skills/verify-x/scripts/journeys.sh\n($J srv/journeys/runner-smoke_test.go > a.log 2>&1) &\nwait",
        "ls; wc -l launch.sh journeys.sh; grep -n -i 'disk' launch.sh journeys.sh",
        "sh -c 'go test ./internal/x/... -run TestY'",
        "git commit -m 'never run bash -c \"go test ./...\" again'",
        "ssh -c aes128-ctr host 'uptime'",
        "FULL=1 nohup sh -c 'GOWORK=off go test ./... -count=1' > /tmp/x.log 2>&1 &",  # no Makefile test target in cwd
    ]
    for c in block:
        assert verdict(c), f"should block: {c}"
    for c in allow:
        assert not verdict(c), f"should allow: {c} (got {verdict(c)})"
    import tempfile
    with tempfile.TemporaryDirectory() as repo, tempfile.TemporaryDirectory() as bare_repo:
        os.mkdir(os.path.join(repo, ".git"))
        os.mkdir(os.path.join(bare_repo, ".git"))
        os.makedirs(os.path.join(repo, "internal", "x"))
        with open(os.path.join(repo, "Makefile"), "w") as f:
            f.write("build:\n\tgo build ./...\n\ntest:\n\tGOWORK=off go test -timeout 30m ./...\n")
        # The command that died at 10 min in the ui-fixes run, then left a 2.6 GB benchmark DB behind.
        past = f"cd {repo} && (FULL=1 GOWORK=off nohup go test ./... -count=1 > /tmp/x.log 2>&1; echo done)"
        assert verdict(past) == "FULL_GO", f"should block bare full go test: {verdict(past)}"
        assert verdict(f"cd {repo}/internal/x && FULL=1 go test ./...") == "FULL_GO"
        # The same run wrapped in `sh -c` exited 0 here and died at 10 min in ai-ops-server (retro 2026-12-07).
        wrapped = f"cd {repo} && FULL=1 nohup sh -c 'GOWORK=off go test ./... -count=1' > /tmp/x.log 2>&1 &"
        assert verdict(wrapped) == "FULL_GO", f"should block wrapped full go test: {verdict(wrapped)}"
        for ok in (f"cd {repo} && FULL=1 make test", f"cd {repo} && FULL=1 go test -timeout 30m ./...",
                   f"cd {bare_repo} && FULL=1 go test ./..."):
            assert not verdict(ok), f"should allow: {ok} (got {verdict(ok)})"
    # Full suites side by side (retro 2026-11-29): the strict-model gate started two or three at once; under load
    # TestConversationPage, TestHandoff and 6 e2e specs failed, then passed alone.
    w = "/w/ai-ops"
    parallel = [
        f"cd {w}; L=$PWD/g; mkdir -p $L\n(cd srv && FULL=1 nohup make test > $L/server-full.log 2>&1 &)\n"
        f"(cd web && FULL=1 nohup sh -c 'FULL=1 pnpm test; echo \"VITEST EXIT $?\"; FULL=1 E2E_PORT=4290 pnpm e2e; echo \"E2E EXIT $?\"' > $L/fe-full.log 2>&1 &)\nsleep 5; tail -2 $L/server-full.log",
        f"cd {w}; (cd srv && FULL=1 nohup sh -c 'FULL=1 make test; echo \"MAKE EXIT $?\"' > a.log 2>&1 &)\n"
        f"(cd web && FULL=1 nohup sh -c 'FULL=1 pnpm test; FULL=1 E2E_PORT=4290 pnpm e2e' > b.log 2>&1 &)\n"
        f"(cd web2 && FULL=1 nohup sh -c 'FULL=1 pnpm test; FULL=1 E2E_PORT=4291 pnpm e2e' > c.log 2>&1 &)\necho started",
        "FULL=1 make test & FULL=1 pnpm e2e",
        "FULL=1 make test & FULL=1 S/journeys.sh",
        "FULL=1 make test & FULL=1 bash S/journeys.sh > j.log",
    ]
    for c in parallel:
        assert (verdict(c) or "").startswith("PARALLEL:"), f"should block parallel suites: {c!r} (got {verdict(c)})"
    for ok in (
        "(cd srv && FULL=1 make test > a.log 2>&1; cd ../web && FULL=1 pnpm test > b.log 2>&1; FULL=1 pnpm e2e > c.log 2>&1) &",
        f"cd {w}; A=g; (cd srv && FULL=1 nohup sh -c 'FULL=1 make test; echo \"MAKE EXIT $?\"' > $A/server-full.log 2>&1 &); sed -n '/^### S/,/^## a/p' notes.md",
        "(cd web && FULL=1 nohup pnpm e2e > e.log 2>&1 &); pnpm vitest run src/x.test.ts",
        "FULL=1 pnpm e2e 2>&1 | tail -5 &",
    ):
        assert not verdict(ok), f"should allow: {ok!r} (got {verdict(ok)})"
    print(f"selftest ok: {len(block)} blocked, {len(allow)} allowed, FULL go test rule ok, {len(parallel)} parallel-suite commands blocked")
    return 0


if __name__ == "__main__":
    sys.exit(main())
