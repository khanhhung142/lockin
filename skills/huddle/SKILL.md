---
name: huddle
description: "Council for a design question: three seats on different models each design and prototype an answer in their own worktree under a neutral label, one shared script measures every prototype's diff and checks, each seat proves its own claims with its own evidence script, numbers decide first and three blind judges score the rest against a rubric written before fan-out, and a synthesis names each part taken from another seat. Use for /huddle <design question>, and from the Solution step for a task on a critical flow."
disable-model-invocation: true
---

# Huddle

Several models design the same thing apart, one script measures them all, blind judges score what numbers cannot, and you propose one synthesis; the user decides.
Huddle compares designs before anything is built.
Arena (`~/.claude/skills/grind/references/arena.md`) compares finished code for one ticket inside a run; huddle reuses its worktree fan-out, the `implementer` agent as seats and the `judge` agent.
It costs about three prototypes and three judges, so it is for a critical flow or a design question worth that.

Two callers:

- The Solution step (`~/.claude/skills/grind/references/solution-step.md`) runs it for a critical task on "how do we build this", and the result becomes that `SOLUTION.md`'s critical sections.
- Anyone runs `/huddle <design question>` directly; the dir is `.scratch/<slug>/` (create a missing one with `~/.claude/skills/grind/grind.sh init .scratch/<slug>`), and the result goes to `.scratch/<slug>/huddle/RESULT.md`.

Everything the huddle keeps lives in `<dir>/huddle/`, and its technical decisions go to `<dir>/DECISIONS.md` as `- T:<feature>#00 - <question> - <decision> - <why>`.

## 1. Frame, before any seat starts

Write three files in `<dir>/huddle/`, all before fan-out, so nothing in them is shaped by a draft:

- `BRIEF.md`, the one brief every seat gets: the question; what to read (`REQUEST.md`, `SYSTEM.md`, `QUESTIONS.md`, `DECISIONS.md` and the confirmed readback, each when present); the constraints (the budget rows the design must hold, what must keep working); and what to deliver:
  - the prototype, committed on the seat's branch;
  - `<dir>/huddle/<label>/DESIGN.md`: approach in plain words, data shape, modules touched, what it reuses and what is new, why nothing smaller works, tradeoffs, risks;
  - `<dir>/huddle/<label>/evidence.sh <worktree>`: the seat's own evidence script for what only its design claims (a benchmark, a probe, a query plan), printing raw numbers and `PASS` or `FAIL` per check.
  - A critical task with code on a request path or a job that takes prod traffic adds the "Budget run" of `~/.claude/skills/grind/references/perf-gate.md` on the prototype to that script; its lock keeps the seats' load runs one at a time.
  The brief says: read only the files it names, write only in your worktree and your own `huddle/<label>/`, and never name your model in any file.
- `measure.sh`, the one ruler, from the template below: it counts every seat's diff the same way and runs the project's checks.
- `RUBRIC.md`: 3-6 criteria the judges score 1 to 5, the first always "the simplest design that passes the evidence" (fewest lines, files, new files and Markdown words for the behaviour delivered; reuse scores up), weighted highest.
  Never name it in `BRIEF.md`; seats never see it.

`measure.sh` starts from this template; replace each `run TODO-...` line with one of the project's checks (typecheck, lint, the targeted tests of what the question touches), the same lines for every seat:

```bash
#!/usr/bin/env bash
# measure.sh <worktree> <base>: one ruler for every seat; numbers from the diff, then PASS or FAIL per check.
set -euo pipefail
export LC_ALL=C # a UTF-8 awk stops at a non-UTF-8 line, undercounting
trap 'echo "FAIL measure.sh line $LINENO"' ERR
cd "${1:?worktree}"
git rev-parse -q --verify "${2:?base}^{commit}" >/dev/null || { echo "FAIL no base $2"; exit 1; }
range="$2...HEAD"
added() { git diff -U0 "$range" -- "$@" | awk '/^diff --git/{h=1} /^@@/{h=0; next} !h && /^\+/{print substr($0, 2)}'; }
removed() { git diff -U0 "$range" -- "$@" | awk '/^diff --git/{h=1} /^@@/{h=0; next} !h && /^-/{print substr($0, 2)}'; }
la=$(added . | wc -l); lr=$(removed . | wc -l); ft=$(git diff --name-only "$range" | wc -l)
wa=$(added '*.md' | wc -w); wr=$(removed '*.md' | wc -w)
new=$(git diff --name-only --diff-filter=A "$range"); nn=$(git diff --name-only --diff-filter=A "$range" | wc -l)
echo "## Size"
echo "lines added: $((la))"
echo "lines removed: $((lr))"
echo "files touched: $((ft))"
echo "Markdown words added: $((wa))"
echo "Markdown words removed: $((wr))"
echo "## New files"
[ -z "$new" ] || printf '%s\n' "$new" | sed 's/^/  + /'
echo "new files: $((nn))"
echo "## Checks"
run() { if out=$("$@" 2>&1); then echo "PASS $*"; else echo "FAIL $*"; printf '%s\n' "$out" | tail -15 | sed 's/^/    /'; fi; }
run TODO-typecheck
run TODO-targeted-tests
```

Add a count for any other concept the question turns on (new types, dependency or config lines), as one more `echo` line from `added`, the same for every seat.

## 2. Seats

Three seats, named `A`, `B` and `C` from the start, so no path, branch or file a judge reads carries a model name.

- No other vendor configured: `opus`, `fable`, `sonnet`.
- Another vendor configured (pi): one seat per vendor, Claude models filling the rest.
  Another vendor is configured when `pi --list-models` lists a model not made by Anthropic; pass it as `<provider>/<model>` from that list.

Assign the models to the labels and write the map at once to `.scratch/.huddle/<slug>/LABELS.txt` of the main checkout (`A=<model> B=<model> C=<model>`), outside every path a judge gets, so a lost context can rebuild it.
Fan out as arena's Phase B does: all seats in one message, in the background, each as `subagent_type: implementer` with its `model` passed explicitly and this brief:

> You are a huddle seat, not a grind ticket: `<dir>/huddle/BRIEF.md` overrides the ticket parts of your role (no ticket file, no tdd, no `evidence/<id>/` files, no DECISIONS.md lines), and the feature's `SOLUTION.md`, when present, is input, not a constraint.
> Label: `<label>`. Worktree: `<project>/.worktrees/<repo>/<slug>-huddle-<label>` on branch `<slug>-huddle-<label>`, off `<base>`.

A seat never sees another seat's work.
A seat that fails, or returns `blocked` on anything but a business question, drops out; go on with the rest and say so in the result.
A seat's business question goes to the user, as in section 5.
Relaunch that seat with the answer before section 3.

## 3. Measure

Run `measure.sh <worktree> <base>` and the seat's `evidence.sh <worktree>` yourself on each seat, one after another, and save their raw output as `<dir>/huddle/<label>/measure.txt` and `evidence.txt`; a seat's own account of its numbers is a claim, not the record.
Then save the prototype as `<dir>/huddle/<label>/prototype.patch` (`git -C <worktree> diff --binary <base>...HEAD`), so every number can be rerun after the worktrees are gone.

Measured numbers decide first: a seat with a `FAIL` in `measure.txt` or `evidence.txt`, or a budget condition missed, ranks below every seat that passes them all, whatever the judges say.
When no seat passes, stop and give the user the numbers; accepting a miss is theirs to decide.

## 4. Judge

Launch three `subagent_type: judge` in one message, on the seats' models (with another vendor: models of at least two vendors), each with `model` passed explicitly.
Each gets pointers only: `RUBRIC.md`, `BRIEF.md` as the goal, the base ref, and every seat still in as its label with its worktree path, commit and `<dir>/huddle/<label>/`.
Every judge scores every seat; none is told which model sat where.
Only after all three return, copy the label-to-model map to `<dir>/huddle/LABELS.txt`.

## 5. Synthesize

Read the measured numbers and the judges' returns, not the diffs.
The base is the seat with the highest summed judges' score among those that pass the numbers; a tie goes to the smaller Size numbers.
The synthesis is the base plus the parts of other seats the judges named in their `grafts` that you take, each named in a table; a judge whose own base lost offers that base's distinctive parts as graft candidates, in place of its own `grafts`:

| Taken from | Part | Why |
| --- | --- | --- |
| `<label>` | `<the part, specific enough to build from>` | `<the defect it fixes or the behaviour it adds>` |

Say `consensus` when every seat converged on one design.
When seats disagree on what the feature does rather than how it is built, that is a business question: ask the user before proposing anything.

Write the result:

- From the Solution step: the critical sections of `SOLUTION.md` ("The critical additions" in `solution-step.md`): Designs, Evidence (the commands are `measure.sh` and each seat's `evidence.sh`, the raw outputs their `.txt` files), the Options table with the measured numbers, Judges and Synthesis.
- Called directly: the same sections in `<dir>/huddle/RESULT.md`.

## 6. Drop the prototypes

The prototypes are thrown away; the build starts from the approved `SOLUTION.md`, never from a seat's branch.
Remove each seat's worktree and branch, the hidden `.scratch/.huddle/<slug>/`, and any container a Budget run created.
What stays, per seat in `<dir>/huddle/<label>/`: `DESIGN.md`, `evidence.sh`, `evidence.txt`, `measure.txt` and `prototype.patch`; beside them `BRIEF.md`, `measure.sh`, `RUBRIC.md` and `LABELS.txt`.
To rerun a seat's numbers: `git -C <repo> worktree add --detach <path> <base>`, `git -C <path> apply --index <dir>/huddle/<label>/prototype.patch`, commit, then `bash <dir>/huddle/measure.sh <path> <base>`.

From the Solution step, go on to its gate; called directly, show the user the tables and the recommended synthesis, and stop.
