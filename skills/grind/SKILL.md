---
name: grind
description: "Resumable orchestrator for a spec's tickets. Runs the frontier one wave at a time with slim context, checkpoints to disk after every ticket so you can stop and continue on another machine, reruns each ticket's targeted tests itself after the merge instead of trusting the implementer, gates UI on design quality, and reconciles the whole spec at the end. Use after /to-spec + /to-tickets to build a feature; invoke again anytime to resume or check progress."
disable-model-invocation: true
---

# Grind

Build a spec's tickets to completion as a **resumable, slim-context** run.

Composes the `to-spec`, `to-tickets`, `tdd` and `code-review` skills. It expects tickets already published as local files under `.scratch/<feature>/issues/NN-*.md` (what `/to-tickets` produces). If none exist, tell the user to run `/to-tickets` first.

## Core ideas

- **Checkpoint**: the ground truth of progress is on disk, never in this context. Each ticket file carries a `Status:` line; each finished ticket is its own commit. A fresh agent on any machine reconstructs the full state by reading ticket statuses + git log.
- **Frontier**: the set of tickets whose blockers are all `done`. Grind works one **wave** (the current frontier) at a time, not the whole graph at once.
- **Verify, then recheck**: the implementer runs its own typecheck + **targeted** tests (only those covering the files it changed) and reports the exact commands. The orchestrator **does not trust that report**: after merging the ticket it reruns those same commands itself on the integration branch with `grind.sh recheck`, and `grind.sh set ... done` refuses a ticket without a passing recheck. Twice per ticket, targeted, never more. The full suite runs exactly once, at the end: the `test-guard` hook blocks whole-suite runs unless prefixed `FULL=1`, and only the final gate uses it.
- **Gate**: a ticket is not `done` until it passes its gate. UI tickets gate on design quality, not just field presence.
- **Slim context**: the orchestrator holds pointers (spec path, ticket numbers, commit SHAs), never subagent transcripts. Subagents return a one-screen structured result, nothing more.

## Modes

Invoked with no argument, Grind is **idempotent**: it reads current state and does the right thing (start fresh, resume, or report all-done). Explicit modes:

- `/grind` or `/grind <feature>` - start or resume the run.
- `/grind status` - progress report only, dispatch nothing.

## Helper script

The mechanical state ops run as bash, not LLM work - call `grind.sh` (next to this file) instead of reasoning about progress:

- `grind.sh status <feature-dir>` - progress table + `done N/M` + the current frontier.
- `grind.sh frontier <feature-dir>` - ready ticket numbers (blockers all `done`), one per line - this IS the next wave.
- `grind.sh tick <ticket-file> <n> <proof>` - tick acceptance box `n` (file order) and write its `Proof:` line, copied from the implementer's `acceptance` field.
- `grind.sh recheck <ticket-file> <integration worktree> '<cmd>' ...` - rerun the implementer's `tests` commands (and typecheck/lint) in the integration worktree after the merge; writes `evidence/<NN>/recheck.log` and refuses a whole-suite command (test-guard).
- `grind.sh set <ticket-file> done` - stamp a ticket's `Status:` line after it merges; it refuses a ticket without a passing `recheck`, an open `- [ ]` box, a ticked box without a `Proof:` line, and any feature-dir file that mentions the hidden wave review.
- `grind.sh repos <feature-dir>` - repos the tickets touch; `grind.sh check <feature-dir>` - fails unless every ticket names exactly one existing repo (multi-repo projects).
- `check` and `set ... done` also fail on a DECISIONS.md line an implementer left for others (`follow-up for <repo|Hung|docs>`, older `found, not fixed`) until you route it and end the line with `-> ticket NN`, `-> POLISH N`, `-> QUESTIONS N` or `-> docs sync`; a defect outside the spec gets a `needs-triage` ticket ("Scope" below).

## Steps

### 1. Locate the run

Find the feature dir under `.scratch/`. If the user named one, use it; else if exactly one has `issues/`, use it; else list candidates and ask. Read the spec and every ticket file. Build the ticket graph from the `Blocked by` lines.

**Multi-repo projects** (the project folder holding `.scratch/` is not itself a git repo): run `grind.sh check <feature-dir>` and fix every ticket it flags before any wave, then follow `references/multi-repo.md` for branches, worktrees, gates and MRs.

### 2. Report state, then (unless `status`) confirm the plan

Print the **progress table**: each ticket, its `Status:`, its blockers. Summarize: N done, M ready (frontier), K blocked. For `status` mode, stop here.

Otherwise state the next wave (the current frontier) and how many implementers you'll launch in parallel, then proceed.

### 3. Run the frontier, one wave at a time

**Wave checkpoint first.** Before launching a wave, append a section `## Wave <n>` to `.scratch/<feature>/WAVES.md` with these four items, always all four. An item that genuinely does not apply keeps its line as `n/a: <reason>`; it is never dropped.

1. **Blocking first steps**: what must land before fan-out (a migration, a shared type, a generated client, a contract change in the repo that owns it). Run it as its own one-ticket wave first.
2. **Independent workstreams**: which frontier tickets touch disjoint files, services, or layers. Read each ticket's named files; those run in parallel. Tickets that change logic in the same file or component, or where one ticket changes what a value means and another reads that value, or two tickets change the behaviour one journey asserts (`~/.claude/skills/scout/references/journeys.md`), serialize into the next wave; "orchestrator resolves at merge" fixes text conflicts, not two builds made on different assumptions.
3. **Shared mutable state**: append-only files where each ticket adds its own entries (route registry, mock db, migration numbering, i18n bundle, OpenAPI spec). Default to splitting the target (one file per ticket, or the blocking step creates the slots) instead of serializing. Serialize only for a real invariant. Also the runtime: name the services and repos no ticket in the wave changes; implementers share one instance of each at its current commit instead of each building its own (implementer `Infra`), and a one-of-a-kind resource (an emulator, a device) is held per command, not per ticket.
4. **Smallest safe decomposition**: per ticket, `Mode: single` or `Mode: arena` (see `references/arena.md`), and `Perf: required` or `Perf: n/a - <reason>` (see `references/perf-gate.md`). If the whole wave is better as one implementer, say why.

The checkpoint is on disk, so a resumed run reuses it instead of re-deciding.

For each ticket in the current frontier, launch an **implementer subagent** (`subagent_type: implementer`, parallel across the wave), or an arena for `Mode: arena` tickets. The agent definition holds the stable rules; `references/implementer-brief.md` is the per-ticket brief, pointers only; it names the ticket's gate (UI: `references/ui-gate.md`, `Perf: required`: `references/perf-gate.md`).

When an implementer returns, merge its worktree commit into the integration branch (of that ticket's repo), then recheck before anything else: `grind.sh recheck <ticket> <integration worktree> '<cmd>' ...` with every command of its `tests` field plus the repo's typecheck or lint of the touched packages, run as written (no `cd` into the implementer's worktree), with `VERIFY_<REPO>_DIR` of every other repo exported to its integration worktree for the whole run (recheck sets the ticket's own repo, and refuses a command that sets one). On a fail, rerun the whole recheck once (reruns append to the log, and `set done` refuses a last run that dropped a command); red again means the report was wrong: undo the merge (`git reset --hard ORIG_HEAD`), put the command and the log's tail under `## Fix round` in the ticket, and relaunch the implementer on its worktree. Green on the second run only is a flake: one line in `FLAKY.md`, a flaky journey also gets the ticket `~/.claude/skills/scout/references/journeys.md` asks for, and the ticket goes on. After a fix round, `recheck --fresh` starts the log over. Then tick each box its `acceptance` field proves with `grind.sh tick`, set its ticket `Status: done`, and record the SHA in the ticket file. Read the merge commit's SHA only after the merge has committed; a conflicted merge is resolved and committed first. A merge conflict or a `blocked` result flips the ticket to `Status: needs-human` with the reason - do not silently default past it; whoever resolves a conflict follows the `resolving-merge-conflicts` skill. An implementer that died without its return (a network drop, a killed session: the subagent reports an error or abort, not `blocked`) is resumed, not escalated: commit whatever its worktree still holds as `wip <ticket>: snapshot after implementer died`, then launch a fresh implementer on that worktree with `Resume in worktree <path>: a previous implementer died; continue from its wip commits.`

**Checkpoint discipline**: update the ticket file (and commit it when `.scratch/` is inside a git repo) *immediately* when each ticket finishes, before launching the next wave. The run must be safe to kill at any instant.

**Shared runtime cleanup**: once every ticket of the wave has merged, remove the shared code-tier containers and images (`docker ps -a --filter label=project=<project> --filter label=shared=true`) whose commit the next wave no longer needs; keep the ones still at a current tip.

**Wave review**: once every ticket of the wave has merged, run `references/wave-review.md` before the next wave starts. It is hidden from implementers; follow its secrecy rules exactly. Its `bug` findings are fixed inside the wave (one fix round at most), its `polish` findings collect in `POLISH.md` for one pass at the end; no finding becomes a new ticket.

### Questions (business asks, technical decides)

Split every open question into one of two kinds:

- **Business**: anything that changes what a user or customer sees, does, or pays, or what the domain means. Scope, product behaviour, UX/IA choices, pricing and money rules, data meaning, permissions and security policy, accepting a perf/SLA budget miss, dropping or deferring a requirement. **Always ask the human. Never default a business question.**
- **Technical**: how to build it. Library, structure, naming, query shape, test strategy, refactor, a perf fix that keeps the budget. **Decide it yourself**, append one line to `.scratch/<feature>/DECISIONS.md` (`ticket - question - decision - why`), and keep going. The human reads DECISIONS.md at the end and can reverse anything there.

When a business question comes up, it blocks **only its own ticket**: set that ticket `Status: needs-human` with the question in the file, ask the human right away, and keep every other ready ticket running. Batch questions that arrive in the same wave into one ask. Never end a turn idle while unblocked tickets remain, and never park a business question until the end of the run.

Ask without waiting: launch the next wave first, then ask, or ask in the message that reports the wave. A blocking question tool (pi `questionnaire`, which returns "no answer" after `timeoutMinutes`, default 10) is only for a question that blocks every ready ticket; on a timeout, keep going and ask again when the turn ends.

### Scope (findings outside the spec)

Implementers, reviewers and verify passes find defects the spec never asked for. Only these run in this grind run:

- the unfinished part of an in-scope ticket that had to be split (a contract field first, then the server, then the console);
- a fix the final gates require (a review or spar finding on code this run wrote, a broken test);
- a wave review finding, handled by `references/wave-review.md` (fix round or `POLISH.md`, never a new ticket).

Every other finding becomes a ticket with `Status: needs-triage` and a `Found by:` line, and waits. At the end of the run, list them in one ask with a one-line "what and why" each, so the human picks what to build. (Building every finding once grew a run from 14 tickets to 58.)

### 4. Recompute the frontier and repeat

New tickets become ready as blockers reach `done`. Launch the next wave. Continue until no ready tickets remain. If tickets are left `needs-human`, stop and report them - the way forward needs a decision.

### 5. Final gates (once, at the end)

Only when every ticket is `done` and every journey is green (a journey left red for another repo's follow-up is green once that ticket merged).
The light and read-only gates run first and their fixes land before the one full suite, so the code the suite proves is the code that ships.

1. Call the `code-review` skill on the integration branch (standards + spec, judgement only). In parallel, run **spar** per `references/spar.md`: adversaries on different models try to break the branch, and only findings a rerun command proves survive.
2. Run the **spec-coverage reconciliation** in `references/spec-coverage.md`: an independent `spec-auditor` subagent re-reads the whole spec (and the source PRD/mocks if referenced) and maps every requirement to a done ticket or shipped code, listing anything with no home.
3. Verify the whole stack end to end with the project's verify skill (every touched repo at its integration branch), by a subagent that did not build it: first every journey (`FULL=1 scripts/journeys.sh`, its own slot), then by hand one scenario per spec behaviour no green journey proves, and the look of every screen the run changed; a disagreement between the two follows `journeys.md` "When they disagree". The verdict is VERIFIED, NOT VERIFIED or INCONCLUSIVE, and lists every quarantined journey.
4. Fix any gap, review finding, verified spar finding or verify defect in one more implementer wave (each spar finding's repro command is that ticket's failing test; a verify defect on a user path gets the journey assertion that catches it, red on the old code), together with one ticket for everything in `POLISH.md` (its `## Cleanup` section included: unused assets, leftover Docker images, worktrees, merged branches, scratch files). Review that wave once and rerun the verify scenarios it touched; report what is left instead of filing more.
5. Run the **full** test/e2e suite once on the integration branch (once per touched repo), prefixed `FULL=1` (the `test-guard` hook blocks it otherwise), after every adversary, verify stack and implementer of steps 1-4 has stopped: five runs saw suites fail from host load and pass alone. Run the repos' suites one after another in one background job (`test-guard` refuses a command that starts two side by side), then every journey (`FULL=1 scripts/journeys.sh`) on the final code, and the system-wide perf benchmarks / p95 checks in the same job, one at a time (per-ticket probes already ran in the perf gate); a budget miss is a business question for the human, not a reason to loop. A failure gets a fix ticket proven by its targeted test, then this step once more; then report the integration branch.
   While that job runs, write `.scratch/<feature>/REVIEW.html` as the `opening-an-mr` playbook describes it (`~/.claude/skills/genre/genre.sh show opening-an-mr`), from the step 3 verify evidence and screenshots, and send the user its path and a three-line summary (`~/.agents/hooks/notify.py say grind`, when it exists): the human, whose attention paces the run, reads what was built while the suite proves it, instead of after. Launch no stack for it now (the suite runs alone); `opening-an-mr` launches the stack, walks the page and updates it rather than starting over.
6. **Docs sync** (`~/.claude/skills/warmup/SKILL.md`, "Keeping it true"): run `/rescout` limited to the features the run touched (new surface: new feature file), add new domain terms to `GLOSSARY.md` and any hard-to-reverse decision as an ADR, update the project `AGENTS.md` for new repos, branches, contracts or data, then `node ~/.claude/skills/warmup/scripts/check-project-docs.mjs <project>` must print no `FAIL`.
7. Run `/replay grind <feature>` (the `replay` skill, automatic run): it applies its Accepted changes with backups and logs them to `~/.agents/lockin/retro/log.md`; also write its Accepted / Rejected / Backlog to `.scratch/<feature>/RETRO.md`. RETRO.md sits in the feature dir, so it keeps the wave review's secrecy: what concerns the review goes only to the log; `grind.sh check` must pass afterwards.

## Resume & progress (the stop/continue contract)

Tell the user they can `/grind status` anytime (even mid-run from another terminal) for a progress read, and that killing the run loses at most the one in-flight wave, which re-runs cleanly on next `/grind`.

## Reference

- Agents (`~/.claude/agents/`, from the lockin pack): `implementer`, `adversary`, `judge`, `claim-checker`, `spec-auditor`. Spawn them by `subagent_type` and pass only pointers.
