# Solution step (the user approves the how before anything is built)

The step writes `.scratch/<feature>/SOLUTION.md` (`.scratch/<slug>/` on a genre route) and ends at the Solution gate.
Once approved, the spec, the tickets and every implementer take the how from it.

## Which routes run it

- lockin: after Gate 1, before sizing and the spec (`~/.claude/skills/lockin/SKILL.md`, "Tactics phase").
- genre `feature`, `perf-issue` and `refactoring`: in their design step.
- genre `bug-fix`: only for a bug on a critical flow, after the cause is confirmed; an ordinary bug states its cause and fix and goes on without stopping.
  A hotfix (production broken) on a critical flow asks the user first, as the first line of `~/.claude/skills/genre/playbooks/bug-fix.md` says; its quick path is this step with the ordinary template and no huddle, so its Load section is the ordinary arithmetic and it ships on targeted tests with no Budget run; its full path is this step as written, the Budget run included.
- Any route skips it when the dir already holds a `SOLUTION.md` with `Approved: yes`, so no route runs it twice.

Log each technical decision of this step as `- T:<feature>#00 - <question> - <decision> - <why>` in the dir's `DECISIONS.md`; `#00` is the Link ID for "before any ticket", accepted without a ticket file.

## 1. Classify

Read `## Critical flows` in the project `AGENTS.md` and decide whether the task touches one.
Every `SOLUTION.md`, ordinary or critical, opens with that line and its reason:

```text
Critical: yes - <the flow> - <what the task changes in it>
Critical: no - <why no listed flow is touched>
```

When the project has no `## Critical flows`, classify from the task itself, add `(no list: judged from the task)` to the line, and propose the flow for that list at the gate; a missing list never silently means "not critical".

## 2. Load

Decide first whether the change has a request path: code that serves requests, or a job that takes production traffic.
Without one, the Load section is one line: `Load: n/a - <reason>`.

With one, read each touched service's rows in the project's `docs/resource-budget.md`.
A missing service, or a row measured more than 30 days ago, is measured now through `~/.claude/skills/warmup/references/resource-budget.md`, before any number below is used.
Without Grafana, or when Grafana has no numbers for the service, the Load section starts `no budget`, then states the four values you assume (CPU limit, RAM limit, RAM peak, traffic per pod), each line marked `assumption:`, for the user to approve at the gate.
The Load section is never left out silently.

- **Ordinary task**: arithmetic from the budget, one line per check, each showing its sum:
  - RAM: the `ram-peak` row (its 30-day RAM peak) + the memory the change adds per request x requests in flight per pod (2 x the `traffic-per-pod` row x the request's duration) = total, at most 80% of the pod's RAM limit (condition 2 of the Budget run);
  - every unbounded read (a list without a limit, a whole-table scan), each N+1 loop, and the pool sizes the change draws on.
- **Critical task**: each huddle seat runs the "Budget run" of `~/.claude/skills/grind/references/perf-gate.md` on its prototype; the Load section gives the pick's five conditions and points to the evidence table, and any miss goes to the gate with its numbers.
  A new path or job has no baseline, so the Load section proposes its error rate and p99 absolutes as `assumption:` lines when the spec names none.
  With `no budget`, the seats run the Budget run on the `assumption:` values, marked as assumed in the Evidence table, and the user approves them at the gate.

## 3. Write SOLUTION.md

An ordinary task (`Critical: no`) gets the template below, written by you, with no huddle and no prototype; its Options table is prose, no numbers.
A critical task runs `/huddle` (`~/.claude/skills/huddle/SKILL.md`) on "how do we build this", and its `SOLUTION.md` is the template plus the critical additions below.

In both, recommend among the options that pass the budget the simple one: easiest to maintain, easiest for a person to read, fewest new parts.
A faster or richer but more complex option stays in the table beside it, so the user always sees the tradeoff.

```markdown
# Solution: <feature>

Critical: <yes|no> - <reason>
Approved: no

## Approach
<the how in plain words>

## Data shape
<the organizing structure, and which module or service owns each piece of state>

## Modules touched
<one line each, with what changes>

## Options
| Option | How | Gives | Costs |
| --- | --- | --- | --- |
<2-3 rows>

## Pick
<option> - <why>.
Simplest that works: <one line on why nothing smaller does the job>.

## Risks
<what could break for current users or data, and how it would show>

## Load
<section 2>
```

The critical additions, each its own section after Options:

- **Designs**: one row per seat, its approach in a line.
- **Evidence**: one row per seat: the command, the raw output path under the dir's `huddle/<seat>/`, and its numbers against the budget.
  The Options table then has one row per seat with numbers the huddle's shared `measure.sh` counted from that seat's prototype diff, never estimated: lines added and removed, files touched, Markdown words, new files and any other new concept the question turns on (types, config keys, dependencies), and the measured performance against the budget.
- **Judges**: each judge's score per seat.
- **Synthesis**: the winning design with each part taken from another seat, the seat and the reason; it is the Pick.

## 4. Solution gate

1. Get a readback of the dir for this gate, as "Readback" in `~/.claude/skills/lockin/SKILL.md` says (genre routes too).
2. Show the user the readback, the `Critical:` line, the Options table, the recommended pick and the Load section, then one numbered question in tactics format for each `assumption:`, each budget miss and each proposed critical flow.
3. Wait.
   The user says ok to the pick or picks another option, approves or rejects each assumption and miss, and may raise or lower the class.
   Raised to critical: run the huddle, rewrite `SOLUTION.md`, then open this gate again.
   Lowered to ordinary: rewrite the `Critical:` line with the user's reason.
4. Set `Approved: yes (<YYYY-MM-DD>, user: "<their words>")`, and add an accepted flow to the project's `## Critical flows`.

`grep -q '^Approved: yes' SOLUTION.md` tells an approved file from a draft.
A deviation the user accepts later rewrites the lines it concerns in place ("Deviation" in `~/.claude/skills/grind/SKILL.md`); the `Approved:` line stays.

## After the gate

The spec's Implementation Decisions summarise `SOLUTION.md` and point to it, and the tickets take their how from it; a detail it leaves open stays with the implementer.
An implementer that would build it another way returns a `deviation` instead ("Deviation" in `~/.claude/skills/grind/SKILL.md`); on a genre route you are that orchestrator and log to `.scratch/<slug>/DECISIONS.md`.
