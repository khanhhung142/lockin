---
name: huddle
description: "Design council: seats on different models prototype one design question, one script measures them, blind judges score the rest, and the user picks."
disable-model-invocation: true
---

# Huddle

The Solution step (`~/.claude/skills/grind/references/solution-step.md`) runs it for a critical task.
Anyone runs `/huddle <design question>` directly, in the dir `.scratch/<slug>/` (`~/.claude/skills/grind/grind.sh init .scratch/<slug>` creates it).
Its technical decisions go to `<dir>/DECISIONS.md` as `T:<feature>#00` lines.

## 1. Frame, before any seat starts

Before fan-out, so no draft shapes them, write in `<dir>/huddle/`:

- `BRIEF.md`, the one brief every seat gets: the question, what to read (`REQUEST.md`, `SYSTEM.md`, `QUESTIONS.md`, `DECISIONS.md`, each when present), the constraints (budget rows, what must keep working), and what to deliver:
  - the prototype, committed on the seat's branch;
  - `<dir>/huddle/<label>/DESIGN.md`: approach, data shape, modules touched, reuse, tradeoffs, risks;
  - `<dir>/huddle/<label>/evidence.sh <worktree>`: the seat's own evidence script for what only its design claims, printing raw numbers and `PASS` or `FAIL` per check, with the "Budget run" of `~/.claude/skills/grind/references/perf-gate.md` when `solution-step.md` asks for one.

  It says: read only the files named here, write only in your worktree and your `huddle/<label>/`, never name your model.
- `measure.sh`, the one ruler: the template below, each `run TODO-...` line replaced by one of the project's checks (typecheck, lint, targeted tests).
- `RUBRIC.md`: 3-6 criteria scored 1 to 5, the first always "the simplest design that passes the evidence", weighted highest; seats never see it.

```bash
#!/usr/bin/env bash
# measure.sh <worktree> <base>: counts the committed diff, then PASS or FAIL per check.
set -euo pipefail; export LC_ALL=C # a UTF-8 awk stops at a non-UTF-8 line
trap 'echo "FAIL measure.sh line $LINENO"' ERR
cd "${1:?worktree}"
git rev-parse -q --verify "${2:?base}^{commit}" >/dev/null || { echo "FAIL no base $2"; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "FAIL uncommitted changes"; exit 1; }
r="$2...HEAD"
added() { git diff -U0 "$r" -- "$@" | awk '/^diff --git/{h=1} /^@@/{h=0; next} !h && /^\+/{print substr($0, 2)}'; }
removed() { git diff -U0 "$r" -- "$@" | awk '/^diff --git/{h=1} /^@@/{h=0; next} !h && /^-/{print substr($0, 2)}'; }
la=$(added . | wc -l); lr=$(removed . | wc -l); ft=$(git diff --name-only "$r" | wc -l)
wa=$(added '*.md' | wc -w); wr=$(removed '*.md' | wc -w)
new() { git diff --name-only --diff-filter=A "$r"; }; nn=$(new | wc -l)
printf '## Size\nlines added: %d\nlines removed: %d\nfiles touched: %d\nMarkdown words added: %d\nMarkdown words removed: %d\n' "$la" "$lr" "$ft" "$wa" "$wr"
echo "## New files"; new | sed 's/^/  + /'
echo "new files: $((nn))"
echo "## Checks"
run() { if out=$("$@" 2>&1); then echo "PASS $*"; else echo "FAIL $*"; printf '%s\n' "$out" | tail -15 | sed 's/^/    /'; fi; }
run TODO-typecheck
run TODO-targeted-tests
```

Count any other concept the question turns on as one more line before `## Checks`: `echo "<name>: $(added . | grep -c '<pattern>' || true)"`.

## 2. Seats

Three seats, named `A`, `B` and `C` from the start, so nothing a judge reads names a model.
Models: `opus`, `fable` and `sonnet`; when `pi --list-models` lists models not made by Anthropic, one seat per such vendor (as `<provider>/<model>`), Claude models filling the rest.
Write the map at once to `.scratch/.huddle/<slug>/LABELS.txt` of the main checkout (`A=<model> B=<model> C=<model>`).

Fan out the seats as `implementer` agents, as Phase B of `~/.claude/skills/grind/references/arena.md` does, each with this brief:

> You are a huddle seat, not a grind ticket: `<dir>/huddle/BRIEF.md` overrides the ticket parts of your role (no ticket file, no tdd, no `evidence/<id>/` files, no DECISIONS.md lines), and the feature's `SOLUTION.md`, when present, is input, not a constraint.
> Label: `<label>`. Worktree: `<project>/.worktrees/<repo>/<slug>-huddle-<label>` on branch `<slug>-huddle-<label>`, off `<base>`.

A seat that fails, or returns `blocked` on anything but a business question, drops out; say so in the result.
A seat's business question goes to the user; before section 3, send the answer to every seat, relaunching any that already returned.

## 3. Measure

Run `measure.sh <worktree> <base>` and the seat's `evidence.sh <worktree>` yourself on each seat, one after another, saving the raw output as `<dir>/huddle/<label>/measure.txt` and `evidence.txt`.
On `FAIL uncommitted changes`, send the seat back to commit or remove them, then measure again.
Save the prototype as `<dir>/huddle/<label>/prototype.patch` (`git -C <worktree> diff --binary <base>...HEAD`).

Measured numbers decide first: a seat with a `FAIL` in `measure.txt` or `evidence.txt`, or a budget condition missed, ranks below every seat that passes.
When no seat passes, stop and give the user the numbers.

## 4. Judge

Launch three `judge` agents in one message on the seats' models (with another vendor: models of at least two vendors), `model` passed explicitly.
Each gets pointers only: `RUBRIC.md`, `BRIEF.md` as the goal, the base ref, and each seat still in as its label, worktree, commit and `<dir>/huddle/<label>/`; none is told which model sat where.
Only after all three return, copy the label-to-model map to `<dir>/huddle/LABELS.txt`.

## 5. Synthesize

The base is the seat passing the numbers with the highest summed judges' score, a tie going to the smaller Size numbers.
Add the parts of other seats the judges named in their `grafts` that you take, naming each part, its seat and why; a judge whose own base lost offers that base's distinctive parts as graft candidates, in place of its own `grafts`.
Seats that disagree on what the feature does, not how, raise a business question: ask the user before proposing anything.
Write the result as the critical sections of `SOLUTION.md` ("The critical additions" in `solution-step.md`), or, called directly, the same sections in `<dir>/huddle/RESULT.md`.

## 6. Drop the prototypes

The prototypes are thrown away, since the build starts from the approved `SOLUTION.md`: remove each seat's worktree and branch, the hidden `.scratch/.huddle/<slug>/`, and any container a Budget run created.
Everything in `<dir>/huddle/` stays.
To rerun a seat's numbers: `git -C <repo> worktree add --detach <path> <base>`, `git -C <path> apply --index <dir>/huddle/<label>/prototype.patch`, commit, then `bash <dir>/huddle/measure.sh <path> <base>`.

From the Solution step, go on to its gate; called directly, show the user `RESULT.md` and stop.
