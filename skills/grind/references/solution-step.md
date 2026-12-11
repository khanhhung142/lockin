# Solution step

The step writes `.scratch/<feature>/SOLUTION.md` (`.scratch/<slug>/` on a genre route) and ends at the Solution gate.

## Which routes run it

- lockin: after Gate 1, before sizing and the spec.
- genre `feature`, `perf-issue` and `refactoring`: in their design step.
- genre `bug-fix`: a bug on a critical flow, after the cause is confirmed; a hotfix's quick path is in `~/.claude/skills/genre/playbooks/bug-fix.md`.

A route that finds an approved `SOLUTION.md` in its dir skips this step.

## 1. Classify

Read `## Critical flows` in the project `AGENTS.md` and decide whether the task touches one.
Every `SOLUTION.md` opens with that line and its reason:

```text
Critical: yes - <the flow> - <what the task changes in it>
Critical: no - <why no listed flow is touched>
```

Without that section, classify from the task, add `(no list: judged from the task)`, and propose the flow for the list at the gate.

## 2. Load

A change with no code serving requests or job taking production traffic gets `Load: n/a - <reason>`.

Otherwise read each touched service's rows in `docs/resource-budget.md`; a missing service, or a row measured more than 30 days ago, is measured first (`~/.claude/skills/warmup/references/resource-budget.md`).
Without numbers, the Load section starts `no budget` and states the four values you assume (CPU limit, RAM limit, RAM peak, traffic per pod), each marked `assumption:`.

- **Ordinary task**: one line per check, each with its sum:
  - RAM: the `ram-peak` row + the memory the change adds per request x requests in flight per pod (2 x the `traffic-per-pod` row x the request's duration) = total, at most 80% of the pod's RAM limit;
  - every unbounded read, each N+1 loop, and the pool sizes the change draws on.
- **Critical task**: each huddle seat runs the "Budget run" of `~/.claude/skills/grind/references/perf-gate.md` on its prototype (on the `assumption:` values under `no budget`); the Load section gives the pick's five conditions and points to the Evidence table.
  A new path or job without absolutes in the spec proposes its error rate and p99 as `assumption:` lines.

## 3. Write SOLUTION.md

An ordinary task gets the template below; its Options table is prose, no numbers.
A critical task runs `/huddle` (`~/.claude/skills/huddle/SKILL.md`) on "how do we build this" and adds the critical sections.
Among the options that pass the budget, recommend the simple one: easiest to maintain, easiest for a person to read, fewest new parts; the faster or richer ones stay in the table, so the user sees the tradeoff.

```markdown
# Solution: <feature>

Critical: <yes|no> - <reason>
Approved: no

## Approach
<the how in plain words>

## Data shape
<the organizing structure, and who owns each piece of state>

## Modules touched
<one line each, with what changes>

## Options
| Option | How | Gives | Costs |
| --- | --- | --- | --- |
<2-3 rows>

## Pick
<option> - <why>.
Simplest that works: <why nothing smaller does the job>.

## Risks
<what could break for users or data, and how it would show>

## Load
<section 2>
```

The critical additions, each its own section after Options:

- **Designs**: one row per seat, its approach in a line.
- **Evidence**: one row per seat: the command, the raw output path under the dir's `huddle/<seat>/`, and its numbers against the budget.
  Options gets one row per seat, with numbers `measure.sh` counted from that seat's prototype diff, never estimated, beside its measured performance.
- **Judges**: each judge's score per seat.
- **Synthesis**: the winning design with each part taken from another seat, and why; it is the Pick.

## 4. Solution gate

1. Get a readback of the dir, as "Readback" in `~/.claude/skills/lockin/SKILL.md` says (genre routes too).
2. Show the readback, the `Critical:` line, the Options, the pick and the Load section, with one numbered question in tactics format per `assumption:`, budget miss and proposed critical flow.
3. Wait for the user to take the pick or another, approve or reject each assumption and miss, and maybe raise or lower the class.
   Raised to critical: run the huddle, rewrite `SOLUTION.md`, then open this gate again; lowered: rewrite the `Critical:` line with their reason.
4. Set `Approved: yes (<YYYY-MM-DD>, user: "<their words>")`, and add an accepted flow to the project's `## Critical flows`.

## After the gate

Only a `SOLUTION.md` with `Approved: yes` binds (`grep -q '^Approved: yes' SOLUTION.md`); a draft (`Approved: no`) is context only, and its gate comes before any spec or ticket (`grind.sh check` refuses them beside a draft).
The spec's Implementation Decisions summarise it and point to it, and the tickets take their how from it; a detail it leaves open stays with the implementer.
An implementer that would build it another way returns a `deviation` ("Deviation" in `~/.claude/skills/grind/SKILL.md`); on a genre route you are that orchestrator, check your own reason the same way, and log to `.scratch/<slug>/DECISIONS.md`.
An accepted deviation rewrites the lines it concerns in place; the `Approved:` line stays.
