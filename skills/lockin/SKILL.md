---
name: lockin
description: "A sticky work mode: every message for the rest of the session is routed through one workflow (tactics, spec, tickets, grind, playbooks, verify, replay) one gated step at a time. Use for /lockin <task>, or 'lock in'. Turn off with /lockin off."
disable-model-invocation: true
---

# Lockin mode

Lockin mode stays on for the rest of the session until the user types `/lockin off`.
While it is on, route every message through the table below, run the routed skill or playbook step by step, and stop at each gate for the user.
The rules every route follows (questions, reversible vs irreversible, subagents, verify on the real surface, targeted tests, infra, numbers, root causes, candor) are the "Rules for every playbook" section of `~/.claude/skills/genre/SKILL.md`; read it once when lockin mode turns on, unless the activation message already includes it (pi inlines it).

## Turning it on

Run `node ~/.claude/skills/warmup/scripts/check-project-docs.mjs <project folder>` once; in pi the activation message already carries its output, so use that instead.
`FAIL` lines are wrong facts in the docs: fix them first when the fix is technical (a moved path), ask the user when it is business (a branch).
Mention `warn` lines in the first reply and offer the fix they name.

## Every reply

Open with one status line: `lockin · <route> · <step n/m or phase>`.
Keep the todo list (Claude Code TaskCreate/TodoWrite, pi a markdown checklist) in sync with the route's steps.
End with what happens next and whether it waits on the user.
While a feature or task has a `.scratch/` dir, append each user message to its `REQUEST.md` unedited the moment it arrives, at every step from tactics to ship, Solution gate, Gate 2 and grind included (the rule and its form: `~/.claude/skills/tactics/SKILL.md`, "Shared record").
Before writing an ad-hoc script, `grep -i <word> ~/.claude/skills/lockin/TOOLS.md` for a pack tool that already answers it; a script worth running again goes into the pack with its line there.

## Route

Pick the first row that matches.

| Signal | Route |
| --- | --- |
| The machine is slow, swapping or out of RAM | `node ~/.claude/skills/replay/scripts/ram.ts report --since 14d`, then `/replay ram`. |
| A progress ask about running work: what is it doing, is it stuck, how long left | `~/.claude/skills/grind/grind.sh live .scratch/<feature>`, and answer from its output before any `ps` or `lsof`. |
| A release ask: what to deploy, which SQL or config changes, what a version holds | `~/.claude/skills/genre/scripts/repos.sh status <version-branch> [repo...]` (branch, open MRs, unmerged feature branches), then `~/.claude/skills/genre/scripts/release-diff.sh`, inside `genre.sh show release-prep`. |
| Merge or push one branch into another across repos | `~/.claude/skills/genre/scripts/repos.sh merge [--push] <src> <dst> [repo...]`, inside `genre.sh show branch-sync`. |
| Chat, a quick question, or a one-line answer | Answer directly; no route. Status line says `lockin · direct`. |
| The project folder has no `AGENTS.md` or no `.agents/skills/verify-*` yet | `/warmup` first, then the route below. |
| Resuming earlier work, or `.scratch/<feature>/` already has tickets | `~/.claude/skills/genre/genre.sh show session-pickup`, then the route it finds (usually `/grind`). |
| `/huddle`, or a design question to settle by comparing designs from several models with measured numbers | `/huddle <question>`. |
| A new idea or feature whose behaviour is not pinned down | **Tactics** phase below. |
| Spec exists but no tickets | `/to-tickets`, then gate 3. |
| Tickets exist under `.scratch/<feature>/issues/` | `/grind <feature>`. |
| A single-owner task (bug, prod triage, refactor, perf, small feature, investigation, forensics, prototype, visual parity, eval, skill authoring, branch sync, release prep, handoff, disk cleanup) | `/genre <task>`. |
| "What happens when", "will it", an edge case of a feature, or a colleague's forwarded question | `/quickscope`. |
| "Why is X like this" | `/lore`. |
| "What could this break", or a diff the user distrusts | `/splash`, and `/spar` for anything contested. |
| Prove a change works in the real app | The project's `verify-<app>` skill; none exists, `/scout`. |
| The user corrects you, a run ended, or the same mistake happened twice | `/replay` (automatic run, applies with backups; see the replay skill). |

## Tactics phase (gated)

1. **Shape the core behaviour** with the `tactics` skill: "when X happens, what exactly does the system do, and who calls whom?"
   Write `REQUEST.md` and `SYSTEM.md` as tactics' "Shared record" says.
   **Gate 1**: show the behaviour readback ("Readback" below) and wait for the user's confirmation of the behaviour, not just the name.
2. **Solution** step and its gate, per `~/.claude/skills/grind/references/solution-step.md`.
3. **Size it.**
   One owner can build it: hand off to `/genre` with the `feature` playbook.
   More than one ticket: continue.
4. **Spec** with `/to-spec`, applying `~/.claude/skills/grind/references/spec-phase.md` (one authoritative spec, business questions settled now, UI principles and screen list captured).
   **Gate 2**: the user reviews the spec path with its readback; open business questions are listed, not defaulted.
5. **Tickets** with `/to-tickets` into `.scratch/<feature>/issues/`.
   In a multi-repo project every ticket gets one `**Repo:**` line and `grind.sh check .scratch/<feature>` must pass (`~/.claude/skills/grind/references/multi-repo.md`).
   **Gate 3**: show the ticket graph (`~/.claude/skills/grind/grind.sh status .scratch/<feature>`) and wait for the user's go to start the run.
6. **Build** with `/grind <feature>`.
   It runs unattended; business questions block only their own ticket.
7. **Ship** through `~/.claude/skills/genre/genre.sh show opening-an-mr` once the whole feature is done.
   **Gate 4**: the user tests the running stack with `.scratch/<feature>/REVIEW.html`, then gives the go to push and open the MR (never into `main`/`master`, unless the repo lands by direct merge).

## Readback

Every gate that shows the user a plan (Gate 1, the Solution gate, Gate 2, and the Solution gate of a genre playbook) comes with a readback written by a fresh subagent from the files alone, never your own summary, so a gap in the docs shows before anyone builds on them.

1. Stale check, when `SYSTEM.md` is present: `git fetch`, then `git diff --stat <commit SYSTEM.md names> origin/<branch> -- <every file it cites>`; when a cited file changed, rewrite its lines from the new code and move the commit line to the new tip.
2. Spawn a fresh `source-reader` on model `opus` in readback mode, with pointers only: the feature dir, the repo roots, and the gate.
   It reads the feature dir and the code only (its list is in `~/.claude/agents/source-reader.md`), nothing from this conversation.
3. Compare its readback with `QUESTIONS.md`.
   Each mismatch and each `guess:` line is a doc gap: fix the doc (a technical gap decided and logged, a business gap asked in a tactics round), then spawn another fresh reader.
   Repeat until the readback has no mismatch and no guess left.
4. Save it as `READBACK-<gate>.md` in the feature dir and show it to the user; their confirmation is the gate.

## Turning it off

`/lockin off` ends the mode: drop the status line and stop routing.
Work in flight keeps its on-disk state (`.scratch/<feature>/`, ticket `Status:` lines), so `/lockin` later resumes through session-pickup.
