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

- `grind.sh status <feature-dir>` - progress table + `done N/M` + the current frontier, then the user's messages in the run's sessions since it began (from the Event log's session ids); a resumed run reads them and carries out each ask still open, since the session that took it is gone.
  `grind.sh status --json <feature-dir>` (or `<feature-dir> --json`) prints the same as JSON (feature, each ticket's number, status, repo and blockers, the done, total, ready, blocked and needsHuman counts, the frontier, and `eta`: buildable tickets left, tickets done in the last 24 h, the minutes `live` prints, null while unknown, and `next`, the epoch second those minutes next change with time alone) for scripts and the pi Board; read it instead of parsing ticket files.
- `grind.sh frontier <feature-dir>` - ready ticket numbers (buildable, that is not done, `needs-human`, `needs-triage`, wontfix or cancelled, with blockers all `done`), one per line - this IS the next wave; the ready count of `status --json` and the ETA count the same buildable tickets.
- `grind.sh wave <feature-dir> <NN>...` - start a wave: append `## Wave <n>` to WAVES.md with its ticket list and the four checkpoint items as `TODO` lines, add each ticket's worktree `<feature>-<NN>-<slug>` (the slug from its file name) off its repo's integration branch, create `evidence/<NN>/`, set each ticket `in-progress` (one Event log line each), and print the `tests.sh` rules; it refuses before any of that a missing ticket, a finished one (done, wontfix, cancelled: a fix round reopens a ticket with `set`), a repo without its integration branch, and whatever `set <ticket> in-progress` refuses.
  It writes the heading last, and a rerun on the newest wave while it has no review adds no second heading; a ticket branch that already exists is reused where it points, which it prints against the integration branch.
- `grind.sh merge <ticket-file>` - merge the ticket worktree's branch `--no-ff` into the checkout holding its repo's integration branch and print the merge commit's SHA, only once committed; it refuses a conflict (and aborts it, naming the files; an abort that fails is said, with the tree left mid-merge), an `index.lock`, uncommitted changes there (the feature dir's own ticket edits aside), uncommitted or untracked files in the ticket's worktree, a merge already in progress there (someone else's, left as it is), a branch already merged, and a fix round the pace refuses, and a failing git (a red hook) exits with git's code and prints no SHA.
- `grind.sh tips <feature-dir>` - `<repo> <integration branch> <tip>` per repo, exit 1 when a repo has no integration branch; the one source of tip SHAs: REVIEW.html, DEPLOY.md and suite reports paste its output, never a SHA copied or `sed`-ed from another file, and `gate suite`, `gate deploy` and `finish` refuse while the artifact, DEPLOY.md or the newest `REVIEW*.html` lacks a repo's current tip.
- `grind.sh ask <feature-dir> <n>...` - send each open QUESTIONS.md item, its recommendation included, to the user's phone (`notify.ts say grind`, one message each) and stamp `asked <UTC time>` under it; a failed send stamps nothing, and without Telegram credentials it prints the questions for your reply and stamps them `(in chat only)`.
  `check` and `set <ticket> in-progress` refuse while a question of the run (numbered past the run's start) has no answer and no stamp, or only a stamp over 12 h old: send it again with `ask`.
- `grind.sh pace <feature-dir> night|deadline|ask` - record the fix-round pace the user set for this run (default `ask`), which `status` and `live` print; `night` lasts until the next 08:00 local time (`status` prints until when), then reads as `ask`.
  `set <ticket> in-progress`, `merge` and `recheck` on a ticket with a second or later `## Fix round` then run it (`night`, which marks the round `Pace: night (<time>)` so the morning's `ask` lets it finish), refuse it (`deadline`: route the finding to POLISH.md or a needs-triage ticket) or want an answered `Q:` cited in that round (`ask`).
  Under `deadline`, `recheck` never refuses for the pace, and a ticket in a fix round gets each stale test it finds filed in POLISH.md as a known bug.
- `grind.sh plan <feature-dir> <NN>...` - add the tickets of a batch the user approved mid-run (a second `/to-tickets`: a phase 2, a spec change) to the run's planned tickets, so they start without an `**Origin:**` line; it refuses a `needs-triage` ticket, which waits for the user's pick.
- `grind.sh stale <ticket-file>` - the tests and journeys that still assert text the ticket removed from the code (a string, a route, a locale value; whole, not inside a longer string) and that no repo's code still ships (a fragment a changed literal lost, such as a code moved out of a label, counts in the ticket's repo even while it ships elsewhere), over every merge of the ticket (a fix round's re-merge included), across the run's repos, each `covered` (run by a `tests.sh` line naming its repo-relative path; a journey proven by an evidence file other than `tests.sh` and `recheck.log`, such as its `acceptance.tsv` row; another repo's in a DECISIONS.md follow-up line) or `MISSING`; `recheck` refuses while one is missing.
- `grind.sh tick <ticket-file> --from-evidence` - tick every box the implementer proved, from its `evidence/<NN>/acceptance.tsv`, each with its `Proof:` line; `tick <ticket-file> <n> <proof>` ticks one box by hand.
  A corpus box still holding `<N> of <M>` or `residual <pattern>: <n>` gets the counts from its row (`238 of 238`, `residual <pattern>: 0`; of several counts, the one followed by the box's word after `<M>`), and a row without them ticks nothing.
- `grind.sh recheck <ticket-file> <integration worktree>` - rerun the implementer's `evidence/<NN>/tests.sh` (its `tests` field, typecheck and lint included) in the integration worktree after the merge, each line as written (it refuses any other dir, naming that worktree), and refuses a `tests.sh` lacking a line of `<grind home>/.agents/checks` whose glob the ticket's diff touches (stderr `recheck refused: tests.sh lacks .agents/checks`); writes `evidence/<NN>/recheck.log` and refuses a whole-suite command (test-guard, `~/.agents/hooks/test_guard.ts`; with that file missing it refuses to run at all, so run `./install.sh` in the lockin repo).
  In a vitest repo it also runs `pnpm vitest related --run` over the ticket's changed `src/` files, so a test that imports what the ticket changed but asserts behaviour, not text (an address, a redirect), runs without being named (v15-bugs 19 left `overview.test.tsx` red until 22).
  Commands given after the worktree replace the file, and a failing command's `FAIL (<exit>): <command>` goes to stderr, so the Event log keeps it as the reason.
  Each run's header carries the hash of `tests.sh`, and `set done` compares only runs of the same `tests.sh`: a fix round that rewrites it starts the comparison over, while a rerun of part of it is still refused, and so is a new `tests.sh` without a command that was red in the last run of the old one (or before `--fresh`), unless the latest fix round names that command and why.
  Its refusals print the `tests.sh` rules; a bad line goes back to the implementer as a fix round.
- `grind.sh set <ticket-file> done` - stamp a ticket's `Status:` line after it merges; it refuses a ticket without a passing `recheck`, an open `- [ ]` box, a ticked box without a `Proof:` line, and any feature-dir file that mentions the hidden wave review; once stamped, it removes the ticket's own worktree (`<feature>-<NN>-*`, or `<feature>-<NN>` with no slug) when clean and merged, and keeps the branch; every side effect lands before it prints, so `| head -1` cuts only output.
- `grind.sh reviewed <feature-dir> "<## Wave heading>"|<n> <report | "skip: <reason>">` - record a wave's review (a plain number, `Wave <n>` or `## Wave <n>` names its `## Wave <n>` heading) on the ledger beside its report (outside the feature dir); `set ... done` refuses while a wave before the newest has none, and on a `standard` run records `skip: tier standard` for them itself.
- `grind.sh sync <feature-dir> [--base <branch>] [--force "<reason>"] [<repo>...]` - merge `origin/<base>` (the MR target; `--base` once records it) into each integration branch: a clean merge is committed and the tests its diff touches run (`vitest related`, the Go packages), with no ticket, implementer or wave review; a conflict or a red test undoes it and asks for a sync ticket.
- `grind.sh suite <feature-dir> <repo>:<step>=<cmd>...` - the final suites (step 5.5), one after another in the background, each in its integration worktree; `evidence/suite/suite.log` gets each step's exit and minutes against `<project>/.agents/suite-budgets` (`<repo> <step> <minutes>`), and an overrun pings the user; `recheck` waits meanwhile.
- `grind.sh budgets <project-dir>` - the proposed `.agents/suite-budgets` per grind home, from the suite times already measured (`budgets.ts`): the file's lines as written, a line per measured step it lacks (the median green run + 25%), hand-built runs as `# unmapped` comments; nothing measured, no line; read-only (`warmup/references/grind-config.md`).
- `grind.sh tier <feature-dir>` - `standard` or `critical` with why (the user, 2026-12-20): `critical` when the run's diff touches a glob of `<project>/.agents/critical-paths` (`warmup` and `rescout` write it, `warmup/references/grind-config.md`; none means critical) or adds a screen.
- `grind.sh evidence <feature-dir> <dest> <file>...` - copy the review evidence a Fix round or POLISH item cites into `evidence/<dest>/` (for example `05/fix`), the hidden review's paths cut from text files; cite the paths it prints.
- `grind.sh findings <feature-dir> <report>` - file a review report: each `bug` into its ticket's `## Fix round`, each `polish` into POLISH.md, never twice; run it on every review report instead of copying findings by hand.
- `grind.sh new <feature-dir> <slug>` - file a ticket (yours or a defect in another feature's dir) at the next free number, safe when another session files at the same time; prints the path to fill in.
  Filing the first ticket of a dir also writes the `.link-ids` marker, which opts the dir into Link IDs, when the dir's records already pass the link check (an older dir whose lines would fail stays out); `/to-tickets` files local tickets this way.
- `grind.sh init <feature-dir>` - create a feature dir opted into Link IDs; `tactics`, `to-spec` and `genre` run it before the dir's first line, since they record answers before any ticket exists.
- `grind.sh live <feature-dir>` - what runs right now: every process inside the project's worktrees with its age and command, each busy worktree's branch and last commit, the Mac's sleep periods since the oldest of them started (work stood still then, it was not slow), each pi subagent session written in the last 2 h with its last tool call, ticket counts, needs-human tickets and a rough ETA. Run it first for any "what is it doing", "why is it slow or stuck" or "how long left" question, from this run or another session, and build the answer on its output.
- `grind.sh static <feature-dir>` - the static scan of step 5: each repo's integration worktree against the run's diff base (`static.ts`, dead code and dependency vulnerabilities, new ones only), one `evidence/static/static.md` with keys `<repo>/`-prefixed in a multi-repo home, the first report kept as `first.md`, each `polish` line filed in POLISH.md once.
- `grind.sh gate <feature-dir> <gate> <artifact | "skip: <reason>">` - record one final gate (step 5) beside the ledger, in this order: `static`, `review`, `coverage`, `verify`, `fixwave`, `suite`, `deploy`, `journeys`, `replay`; `fixwave` refuses while a ticket is `in-progress`, and `static` a `bug` line no ticket names; a run that recorded `review` before `static` existed is not due for it. Any grind.sh command that fails ends its output with `grind.sh <command> <ticket> failed (exit <n>): <reason>`, so `| tail -1` still shows the refusal.
  It refuses any gate while an answered question names a prerequisite ("before the MR", "X first") that no ticket cites by its `Q:` (`questions.ts prereqs`; `prerequisite: none - <why>` in the item clears one that orders nothing), a gate while an earlier one is missing, naming the one due, and an artifact path that does not exist; recording a gate again (after the fix wave loops back) replaces it and clears every later gate, so `finish` refuses until they are recorded again.
  `grind.sh gate <feature-dir>` alone prints each gate's artifact or skip reason and the next due; read it to resume the final gates after a restart.
- `grind.sh finish <feature-dir> [branch]` - refuse while a final gate is missing, naming them; then remove the integration worktree (branch `feature/<feature>` or `<feature>`, or the one named) and done tickets' worktrees once clean and idle, so the human can check the branch out; branches stay, and `git worktree add` resumes.
- When a pack file changed since the run loaded it (pi loads skills once per session), `status` and `set` print a `NOTICE` on stderr, and `frontier` and `set <ticket> in-progress` refuse (exit 1) until you re-read each file it names, follow the new text from then on, and run `grind.sh reread <feature-dir>`.
- `grind.sh metrics <feature-dir>... | --all <project-dir>` - gate metrics per feature (tickets, done, fix rounds, rechecks and failing ones, flaky, waves, review findings by tag, spar findings, needs-human, questions), totals, bug/done and fix/done; counts only, so the hidden review stays hidden.
  `node ~/.claude/skills/grind/metrics.ts --checks <feature-dir>...` prints each static check's effect per run (found, fixed, open, escaped), which `replay`'s grind retro reads.
  A feature with an Event log also gets its refusals per gate and the wall time of each done ticket, from its first `set in-progress` to its last `set done`.
- The Event log: every state command (all but the read-only `status`, `frontier`, `metrics`, `repos`, `check`, `live`, `tips`, `stale`, `tier`, `selftest` and `gate <feature-dir>` alone) appends one tab-separated line to `.scratch/.wave-review/<feature>/EVENTS.tsv` beside the ledger, in the main checkout (outside the feature dir, and outside an integration worktree that holds it, so `finish` neither trips on it nor deletes it): UTC time, command (`set` with its status, `recheck --fresh` with its flag), ticket number (`reviewed`: the wave heading, `gate`: the gate, its command `gate skip` for a skip), exit status, first stderr line (a refusal's reason, cut to 300 characters), and the session id of the harness running the command (its nearest ancestor process named `claude` or `pi`: `CLAUDE_CODE_SESSION_ID` or `PI_SESSION_ID`, so a Claude Code started from a pi shell logs its own) when it sets one.
  grind.sh also adds each Event log's absolute path, once, to `~/.agents/lockin/event-logs.txt` (`GRIND_EVENT_LOGS` overrides it; its selftest sets it), where the replay scorer finds every log however the commands named the feature dir.
  Refusals and usage errors are logged too (a mistyped ticket path under an existing feature dir included), and `finish` exits 1 with the reason on stderr when it keeps a worktree.
  Recording a gate again prints the later gates it cleared on stderr, so the Event log names them.
  Read-only commands write nothing, and a failed write never changes a command's exit status.
- The first `set <ticket> in-progress` writes `RUN` beside the ledger: the run's start, each repo's integration tip, its tickets and its highest question.
  A batch the user approved mid-run (a second `/to-tickets`) joins it with `grind.sh plan <feature-dir> <NN>...`.
  From then on `set <ticket> in-progress` refuses a ticket filed later and not planned so without an `**Origin:**` line naming `T:<feature>#<NN>` (split from it), `Q:<feature>#<n>` (an answer or the user's pick) or `gate <name>` (a final gate's fix), and a ticket marked "older than this run" whose Origin cites no answered `Q:`; `new` writes the Origin template into a ticket filed mid-run.
- `grind.sh repos <feature-dir>` - repos the tickets touch; `grind.sh check <feature-dir>` - fails unless every ticket names exactly one existing repo (multi-repo projects), or two tickets share a number.
- `check` and `set ... done` also fail on a DECISIONS.md line an implementer left for others (`follow-up for <repo|the user|docs>`, older `found, not fixed`) until you route it and end the line with `-> ticket NN`, `-> POLISH N`, `-> QUESTIONS N` or `-> docs sync`; a defect outside the spec gets a `needs-triage` ticket ("Scope" below).
  In a dir carrying `.link-ids` ("Link IDs" below), `check` also fails on a top-level DECISIONS.md bullet that does not start with its ticket's `T:<feature>#<NN>` and on any malformed `Q:` or `T:` link in DECISIONS.md or QUESTIONS.md (code and URLs aside), naming the line and the expected form; a dir without the marker is checked as before.
  They also fail on a route to `POLISH N` (a DECISIONS.md line, or a QUESTIONS.md answer) whose item N does not carry it, so POLISH numbers are permanent: append, never renumber.

## Steps

### 1. Locate the run

Find the feature dir under `.scratch/`. If the user named one, use it; else if exactly one has `issues/`, use it; else list candidates and ask. Read the spec and every ticket file. Build the ticket graph from the `Blocked by` lines.

**Multi-repo projects** (the project folder holding `.scratch/` is not itself a git repo): run `grind.sh check <feature-dir>` and fix every ticket it flags before any wave, then follow `references/multi-repo.md` for branches, worktrees, gates and MRs.

### 2. Report state, then (unless `status`) confirm the plan

Print the **progress table**: each ticket, its `Status:`, its blockers. Summarize: N done, M ready (frontier), K blocked. For `status` mode, stop here.

Otherwise state the next wave (the current frontier) and how many implementers you'll launch in parallel, then proceed.

### 3. Run the frontier, one wave at a time

**Wave checkpoint first.** Before launching a wave, decide these four items, run `grind.sh wave <feature-dir> <NN>...` with the wave's tickets (it appends `## Wave <n>` to `.scratch/<feature>/WAVES.md` with the four items as `TODO` lines), and replace each `TODO` with its decision, always all four. An item that genuinely does not apply keeps its line as `n/a: <reason>`; it is never dropped.

1. **Blocking first steps**: what must land before fan-out (a migration, a shared type, a generated client, a contract change in the repo that owns it). Run it as its own one-ticket wave first.
2. **Independent workstreams**: which frontier tickets touch disjoint files, services, or layers. Read each ticket's named files; those run in parallel. Tickets that change logic in the same file or component, or where one ticket changes what a value means and another reads that value, or two tickets change the behaviour one journey asserts (`~/.claude/skills/scout/references/journeys.md`), serialize into the next wave; "orchestrator resolves at merge" fixes text conflicts, not two builds made on different assumptions.
3. **Shared mutable state**: append-only files where each ticket adds its own entries (route registry, mock db, migration numbering, i18n bundle, OpenAPI spec). Default to splitting the target (one file per ticket, or the blocking step creates the slots) instead of serializing. Serialize only for a real invariant. Also the runtime: name the services and repos no ticket in the wave changes; implementers share one instance of each at its current commit instead of each building its own (implementer `Infra`), and a one-of-a-kind resource (an emulator, a device) is held per command, not per ticket. Tickets whose checks need such a resource run at most its count plus one at a time; the rest go to the next wave, because more only queue on it (one emulator, a 12-implementer wave: 9.5 h, with 36 agent-hours spent waiting for the device).
4. **Smallest safe decomposition**: per ticket, `Mode: single` or `Mode: arena` (see `references/arena.md`), `Perf: required` or `Perf: n/a - <reason>` (see `references/perf-gate.md`), and `Corpus: required (<the real input>)` or `Corpus: n/a - <reason>` (see `references/corpus-gate.md`: code deciding from input written outside its tests, including a rule over data the build or the app reads); a `Corpus: required` ticket without its corpus box gets it now, with its residual count (`residual <pattern>: <n>`, the defect counted over the whole output). If the whole wave is better as one implementer, say why.

The checkpoint is on disk, so a resumed run reuses it instead of re-deciding.

**Device tickets wait for a quiet host.** Never start a ticket that needs a phone or emulator while another grind run is live (`grind.sh live` on each project with a run under way): its device work waits, and you ask the user to plug the phone in (`node ~/.agents/hooks/notify.ts say grind`), since the user, not a lock, frees the device (the user, 2026-12-13).
The run's other tickets go on.

Run `grind.sh live <feature-dir>` first; when the host is overloaded `frontier` lists only half the ready tickets by itself, so launch what it lists and note the cut in WAVES.md.

`grind.sh wave` has created each ticket's worktree and set it `in-progress` (the Event log times the ticket from there); launch an **implementer subagent** per ticket, its brief naming that worktree (`subagent_type: implementer`, parallel across the wave), or an arena for `Mode: arena` tickets.
In pi, launch them with `background: true` and end your turn: the call returns at once, and each implementer's return arrives later as its own message (`Background subagent bg<n>, task <i> of <n>, implementer in <worktree>, ...`) that starts a turn.
A foreground call held the orchestrator for up to 2 h: the user's messages waited 98 min unread, and finished tickets waited for the wave's slowest one.
Handle each arriving return at once, as below, without waiting for the rest of its wave; meanwhile answer the user.
A `stalled` message (a child with no tool call and no message for 20 min awake, or past its running call's own timeout and a minute; also pinged to the user's phone) names its last tool call: run `grind.sh live`, find what that call waits on (a paused process, a request with no timeout), and resume or stop it.
Background children survive a `/reload`; quitting pi, `/new`, `/resume` or `/fork` stops them and leaves a `Background subagent bg<n> was stopped when this session closed` message naming each task cut: relaunch its implementer on the ticket's existing worktree, as a resume.
At most 4 background children run at once across calls; the rest wait their turn, so launch the whole frontier.
The agent definition holds the stable rules; `references/implementer-brief.md` is the per-ticket brief, pointers only; it names the ticket's gate (UI: `references/ui-gate.md`, `Perf: required`: `references/perf-gate.md`, `Corpus: required`: `references/corpus-gate.md`).

When an implementer returns `done`, merge it with `grind.sh merge <ticket>` (never a `git merge` loop of your own: one piped through `| tail` committed over a red hook, one printed a SHA after an `index.lock` failure; nor a commit of your own on the integration branch, which `merge`, `recheck`, `gate` and `finish` refuse until it is filed as a ticket and built through `grind.sh wave`), then recheck before anything else: `grind.sh recheck <ticket> <integration worktree>`, which first refuses while a test still asserting text the ticket removed is outside its set (`grind.sh stale <ticket>`: a fix round adds each to `tests.sh`) and while `tests.sh` lacks a line of `<grind home>/.agents/checks` whose glob the ticket's diff touches (a fix round copies it in), then runs every line of the implementer's `evidence/<NN>/tests.sh` as written (several merged tickets at once: `grind.sh recheck --bg <log> <integration worktree> <ticket>...` in the background, then `~/.agents/bin/waitfor.sh --log <log> --until 'RECHECK DONE' --timeout <s>`; never a runner script or polling loop of your own); you never edit `tests.sh`: when it lacks the repo's typecheck or lint of the touched packages, send the ticket back as a fix round so the implementer writes the whole set, and never copy its commands into a script of your own (a retyped command dropped an `ANDROID_HOME=` prefix and reported a false red), with `VERIFY_<REPO>_DIR` of every other repo exported to its integration worktree for the whole run (recheck sets the ticket's own repo, and refuses a command that sets one).
On a fail, rerun the whole recheck once (reruns append to the log, and `set done` refuses a last run that dropped a command); red again means the report was wrong: undo the merge (`git reset --hard ORIG_HEAD`), put the command and the log's tail under `## Fix round` in the ticket, and relaunch the implementer on its worktree.
**Fix-round pace is the user's call per run.** The user sets it in chat (going to bed: `night`; a deadline: `deadline`), and you record it at once with `grind.sh pace <feature-dir> night|deadline|ask`; until then it is `ask`.
Under `ask`, send the question with `grind.sh ask`, then write `Asked for by the user (Q:<feature>#<n>).` into that round.
Every fix round passes the gate: write `## Fix round` into the ticket before you relaunch the implementer, since a red recheck's round relaunches a ticket still `in-progress` with no `set` call; `merge` and `recheck` then enforce the pace like `set <ticket> in-progress`.
Green on the second run only is a flake: one line in `FLAKY.md` naming the traces `recheck` kept from the red run (`evidence/<NN>/red-<n>/`) and what they show, which `set done` waits for, a flaky journey also gets the ticket `~/.claude/skills/scout/references/journeys.md` asks for, and the ticket goes on.
A fix round that rewrites `tests.sh` starts the dropped-command comparison over by itself; `recheck --fresh` empties the log.
Then tick the boxes it proved with `grind.sh tick <ticket> --from-evidence`, set its ticket `Status: done`, and record the SHA in the ticket file.
The SHA to record is the one `grind.sh merge` prints; on a conflict it aborts and prints none, so resolve the conflict and commit it first, then read the SHA.
A merge conflict or a `blocked` result flips the ticket to `Status: needs-human` with the reason (its worktree stays), except a `deviation` ("Deviation" below) - do not silently default past it; whoever resolves a conflict follows the `resolving-merge-conflicts` skill.
An implementer that died without its return (a network drop, a killed session: the subagent reports an error or abort, not `blocked`) is resumed, not escalated: commit whatever its worktree still holds as `wip <ticket>: snapshot after implementer died`, then launch a fresh implementer on that worktree with `Resume in worktree <path>: a previous implementer died; continue from its wip commits.`

**Base moves** (the MR target moved, a hotfix landed in it) come in only through `grind.sh sync`, at most once a day; a conflict or a red test it reports becomes a sync ticket (`**Origin:** gate sync`), built and rechecked like any ticket.
A commit it lists that changes security policy (where a token or secret lives, who can read it) is a business question, even when it is already deployed.
Features that touch the same screen or table run as one grind or one after another, never side by side: each base move meant syncing three such features and re-merging them into each other (the user, 2026-12-20).

**Checkpoint discipline**: update the ticket file (and commit it when `.scratch/` is inside a git repo) *immediately* when each ticket finishes, before launching the next wave. The run must be safe to kill at any instant.

**Shared runtime cleanup**: once every ticket of the wave has merged, remove the shared code-tier containers and images (`docker ps -a --filter label=project=<project> --filter label=shared=true`) whose commit the next wave no longer needs; keep the ones still at a current tip.

**Wave review**: once every ticket of the wave has merged, run `grind.sh tier <feature-dir>`; `standard`: nothing to run or record (`set ... done` records `skip: tier standard` for each earlier wave), else run `references/wave-review.md`. Wave N+1 may start beside it when none of its tickets touches a file the review reads (the wave's diff and the screens it walks); otherwise the next wave waits for it (the user, 2026-12-13). It is hidden from implementers; follow its secrecy rules exactly. Its `bug` findings are fixed inside the wave (one fix round at most), its `polish` findings collect in `POLISH.md`, an after-MR list the user picks from at Gate 4; no finding becomes a new ticket.

### Questions (business asks, technical decides)

Split every open question into one of two kinds:

- **Business**: anything that changes what a user or customer sees, does, or pays, or what the domain means. Scope, product behaviour, UX/IA choices, pricing and money rules, data meaning, permissions and security policy, accepting a perf/SLA budget miss, dropping or deferring a requirement. **Always ask the human. Never default a business question.**
- **Technical**: how to build it, except departing from an approved `SOLUTION.md` ("Deviation" below).
  Library, structure, naming, query shape, test strategy, refactor, a perf fix that keeps the budget.
  **Decide it yourself**, append one line to `.scratch/<feature>/DECISIONS.md` (`- T:<feature>#<NN> - question - decision - why`, see "Link IDs" below), and keep going.
  The human reads DECISIONS.md at the end and can reverse anything there.

Before recommending an answer to a business question, run `node ~/.claude/skills/lore/scripts/precedent.ts <two or three distinctive words>` and show the lines it prints (at most three) under the recommendation as `precedent: <line>`; it searches the user's earlier answers within the project's Realm and prints nothing when none match.
A Precedent never answers for the user: the question still goes to the human, even when a Precedent matches it exactly.
A recommendation that contradicts a Precedent you show ends with `reverses Q:<feature>#<n>` on its `->` line, so "ok" never reverses an earlier answer silently.
A recommendation names what it would change outside the project's own repos (another team's schema, contract or service) and any standing rule it would break (a memory, an `AGENTS.md` line).
An answer whose build turns out to need such a change goes back to the human with that cost before any ticket builds it, and no ticket builds an option while the question that picks between options is open.
Route each answer the moment it arrives, on its answer line in `QUESTIONS.md`: the ticket that builds it, a `POLISH.md` item that quotes `QUESTIONS N`, or "nothing to build".

When a business question comes up, it blocks **only its own ticket**: set that ticket `Status: needs-human` with the question in the file, ask the human right away with `grind.sh ask <feature-dir> <n>...` (Telegram, then its `asked` stamp; writing `asked` by hand left questions unseen for 11 to 16 h), and keep every other ready ticket running. Batch questions that arrive in the same wave into one ask. Never end a turn idle while unblocked tickets remain, and never park a business question until the end of the run.

Ask without waiting: launch the next wave first, then ask, or ask in the message that reports the wave. A blocking question tool (pi `questionnaire`, which returns "no answer" after `timeoutMinutes`, default 10) is only for when the frontier is empty and every ready ticket waits on the question; on a timeout, keep going and send it with `grind.sh ask`.
An unanswered question sent 12 h ago is sent again with `ask`: until then `check` and `set <ticket> in-progress` refuse.
An ask to another team (a contract change, a deploy, a merge on their side) stays one line in the ticket that waits on it (`**Waits on:** <team> - <the ask>`) and in your reply to the user; never write a separate file of paste-ready messages for other teams (the user, 2026-12-13).

### Deviation

A `deviation` does not flip its ticket to `needs-human` at once: first check its reason against `SOLUTION.md` and the code it cites.

- **The reason does not hold**: log `- T:<feature>#<NN> - deviation refused - <its reason> - <why it fails>` to DECISIONS.md, and relaunch the implementer on its worktree with `Follow SOLUTION.md: <why>. A deviation may come back only with new evidence.`
- **It holds, or it is any `deviation` after a refusal (yours or the user's)**: set the ticket `needs-human` and ask the user as for a business question, with a `## Deviation` section in its file holding six parts: the approved solution, what the implementer hit with its evidence, the change it proposes, your assessment (quoting any earlier refusal), the tickets it affects (`done` and running ones included), and your recommendation.
  Set each affected ticket not `done` and not running `needs-human` with `waits on the deviation in T:<feature>#<NN> (was <status>)`; a running one is treated as `done` when it returns.
- **The user accepts**: rewrite the `SOLUTION.md` lines concerned, with the answer's `Q:<feature>#<n>` and date, before relaunching that ticket or any affected one; an affected `done` ticket the new way changes gets a fix round.
- **The user keeps the approved way**: relaunch the ticket on its worktree with the answer's `Q:<feature>#<n>` and `A deviation may come back only with new evidence.`, and restore each affected ticket to the status its `waits on` line names.

### Link IDs

Records cite each other by Link ID, so scripts (`grind.sh check`, `precedent.ts deps`) can follow them:

- `T:<feature>#<NN>`: a ticket, `<feature>` the feature dir's name and `<NN>` its number as the file name writes it (`T:billing#03`).
  Every top-level DECISIONS.md bullet or numbered item starts with its ticket's ID right after the bullet's dash (`- T:billing#03 - ...`), the orchestrator's own decisions included (the ticket they concern); its continuation lines, nested bullets, tables and fenced blocks need none.
- `Q:<feature>#<n>`: the QUESTIONS.md item numbered `<n>` (`Q:billing#2`); cite an earlier answer this way, and name the ticket a question came from as `(from T:<feature>#<NN>)`.
- Optional, at the end of a line: `commit <sha>` (7 to 40 hex characters) and `session <id>` (`PI_SESSION_ID` or `CLAUDE_CODE_SESSION_ID`).

`grind.sh init` opts a new dir in from its first line, and `grind.sh new` with its first ticket when its records already pass the link check (the `.link-ids` marker); `check` enforces the forms there, reports an unclosed code fence (it would hide every line after it), and leaves older dirs alone.
It checks the form only; whether a cited question or ticket exists in another feature is `precedent.ts`'s report.

### Reversal

When the user's answer contradicts a Precedent or an earlier answer, it is a Reversal: record it in the same QUESTIONS.md item as `reverses Q:<feature>#<n>` (any letter case, `reverses: Q:...` and `reverses [Q:...]` count too), then run `node ~/.claude/skills/lore/scripts/precedent.ts deps Q:<feature>#<n>` from the project.
Every line it prints (other than the new answer itself) is a record that relied on the old answer; list each one's Link ID on a `dependents:` line of the item, and a record without one by its file:line and a quoted phrase of its text (`"wallet tax rule"`), since its line number moves.
Present the dependents to the user one by one, a numbered question each with your recommendation (keep, or what changes), and write each call beside its ID:

```text
5. Refund the wallet fee on handoff?
   -> 2026-02-01: no, keep the fee; reverses Q:billing#2
   dependents: T:billing#03 (keep), T:billing#04 (changes -> ticket 09)
```

A dependent that changes is routed like any answer (a ticket, a `POLISH.md` item or "nothing to build").
In a dir carrying `.link-ids`, `check` (and so the run's start) fails while a Reversal omits a dependent `deps` reports that existed before it (an earlier line of the same file, or a date not after its own; an undated record counts), naming the missing IDs, or reverses a question it cannot find, or one that several projects of the Realm share (the same feature name), which needs the user's word on which one it means.
A record written after the Reversal never fails it.

### Scope (findings outside the spec)

Implementers, reviewers and verify passes find defects the spec never asked for. Only these run in this grind run:

- the unfinished part of an in-scope ticket that had to be split (a contract field first, then the server, then the console);
- a fix the final gates require (a review or spar finding on code this run wrote, a broken test);
- a wave review finding, handled by `references/wave-review.md` (fix round or `POLISH.md`, never a new ticket).

Every other finding becomes a ticket with `Status: needs-triage` and a `Found by:` line, and waits; one that fixes a defect older than this run also says `older than this run`.
A ticket filed after the run started carries `**Origin:**` naming where it came from: `T:<feature>#<NN>` (split from it), `Q:<feature>#<n>` (an answer, or the user's pick of a needs-triage ticket) or `gate <name>` (a final gate's fix), which `set <ticket> in-progress` enforces, an older-than-this-run ticket's citing the user's pick. At the end of the run, list them in one ask with a one-line "what and why" each, so the human picks what to build. (Building every finding once grew a run from 14 tickets to 58.)

### 4. Recompute the frontier and repeat

New tickets become ready as blockers reach `done`. Launch the next wave. Continue until no ready tickets remain. If tickets are left `needs-human`, stop and report them - the way forward needs a decision.

### 5. Final gates (once, at the end)

Only when every ticket is `done`.
The light and read-only gates run first and their fixes land before the one full suite, so the code the suite proves is the code that ships.
Each step ends with its `grind.sh gate <feature-dir> <gate> <artifact>`, the artifact being the file the step produced; a step that does not apply records `"skip: <reason>"` instead (no UI, no journeys), and REVIEW.html lists every skip.
The script refuses a gate out of order and `finish` refuses while one is missing, so run `grind.sh gate <feature-dir>` first when resuming.
A run started before `grind.sh gate` existed records each final step it already ran, in order, with that step's existing artifact, or `"skip: <reason>"` when the step left none.

First, each **prerequisite**: an answer that orders something done before this feature ships ("merge ticket 74 into v1.5 before the MR", "X first") has a ticket citing its `Q:`, filed when the answer arrived (`grind.sh gate` refuses every gate until one does).
Trial-merge each such prerequisite into the integration branches now (`git merge --no-commit --no-ff`, then `git merge --abort`), and file each conflict as a fix ticket of step 4: one run met three hours of conflicts only at its MR step.

Then the **static scan**, before the review reads the code: `grind.sh static <feature-dir>` scans each repo's integration worktree against the run's diff base and writes `evidence/static/static.md`, the dead code and dependency vulnerabilities the run added (`static.ts`), with a `skip:` line per tool that is missing or failed.
Its `polish` lines go to POLISH.md by themselves; each `bug` line (a new vulnerability scored 7 or more, or unscored) gets a fix ticket of step 4 with `**Origin:** gate static` naming its ID, which `govulncheck` may close as not reachable.
Then `grind.sh gate <feature-dir> static <feature-dir>/evidence/static/static.md`, which refuses a `bug` line no ticket names; a report of `skip:` lines alone passes, and REVIEW.html lists them.

1. Call the `code-review` skill on the integration branch (standards + spec, judgement only, plus the specialist seats its step 4b picks; tier `standard`: standards + spec in one seat, no specialists, no spar).
   Append each specialist `polish` to `POLISH.md` in the polish entry shape of `references/wave-review.md`, creating the file with its `## Cleanup` section.
   In parallel, on a `critical` run, run **spar** per `references/spar.md`: adversaries on different models try to break the branch, and only findings a rerun command proves survive; their repro commands are tests, curl or scripts, never `journeys.sh`.
   Then `grind.sh gate <feature-dir> review <the review and spar report>`.
2. Run the **spec-coverage reconciliation** in `references/spec-coverage.md`: an independent `spec-auditor` subagent re-reads the whole spec (and the source PRD/mocks if referenced) and maps every requirement to a done ticket or shipped code, listing anything with no home.
   Then `grind.sh gate <feature-dir> coverage <the auditor's report>`.
3. Verify the whole stack end to end with the project's verify skill (every touched repo at its integration branch), by a subagent that did not build it, all by hand: one scenario per spec behaviour, and the look of every screen the run changed. The verdict is VERIFIED, NOT VERIFIED or INCONCLUSIVE.
   Then `grind.sh gate <feature-dir> verify <the verify report>`.
4. Fix each `bug` (a spec gap, a review or verified spar bug, a verify defect) in one more implementer wave (each spar finding's repro command is that ticket's failing test; a verify defect on a user path gets the journey assertion that catches it, red on the old code), with one ticket for `POLISH.md`'s `## Cleanup` section (unused assets, leftover Docker images, worktrees, merged branches, scratch files). Review that wave once and rerun the verify scenarios it touched; report what is left instead of filing more.
   `polish` waits for the user's pick at Gate 4 (`set <ticket> in-progress` refuses it unpicked).
   Each fix ticket's `**Origin:**` names `gate <name>` (the gate that found it), so `set <ticket> in-progress` accepts it.
   Then `grind.sh gate <feature-dir> fixwave <that wave's WAVES.md>`, or `"skip: nothing to fix"`; when a later step sends a fix back, record `fixwave` again, which clears the later gates, then rerun and record them in order.
5. Run the **full** suites once, after the last `grind.sh sync` and once every adversary, verify stack and implementer of steps 1-4 has stopped, through `grind.sh suite <feature-dir> <repo>:<step>='FULL=1 <command>'...` (locally, no CI yet: each step runs at nice 10 with `SUITE_JOBS`, half the cores, so cap the command's workers with it, e.g. `HARNESS_JOBS=$SUITE_JOBS`, `--workers=$SUITE_JOBS`): each touched repo's suite, then the system-wide perf benchmarks / p95 checks, one step each, never a runner script of your own.
   `test-guard` holds a `FULL=1` command while the load average is over twice the CPU count, so wait first with `~/.agents/bin/waitfor.sh --load-below <limit> --timeout 3600`.
   A perf budget miss is a business question for the human, not a reason to loop; a failure gets a fix ticket proven by its targeted test, then this step once more.
   While that job runs, write `.scratch/<feature>/REVIEW.html` as the `opening-an-mr` playbook describes it (`~/.claude/skills/genre/genre.sh show opening-an-mr`), from the step 3 verify evidence (no screenshots), its tips pasted from `grind.sh tips <feature-dir>` (so is every suite report's), and send the user its path and a three-line summary (`node ~/.agents/hooks/notify.ts say grind`, when it exists): the human, whose attention paces the run, reads what was built while the suite proves it, instead of after.
   Launch no stack for it now (the suite runs alone); `opening-an-mr` launches the stack, walks the page and updates it rather than starting over.
   Then, once `SUITE DONE` names no fail, `grind.sh gate <feature-dir> suite <feature-dir>/evidence/suite/suite.log`.
6. Write `.scratch/<feature>/DEPLOY.md`, the deploy guide (`~/.claude/skills/genre/scripts/release-diff.sh --sql` gathers the migrations into one file and the config diff, per repo): per repo the integration branch and tip (`grind.sh tips <feature-dir>`, pasted as printed), the merge order, each migration to apply, new config, env and secrets, data steps, every test fix of the run whose test is also red on the base branch (run it there; each listed for a cherry-pick onto the base, or noted as red there until this ships), how to check the deploy worked and how to roll back, every command runnable as written; deploying waits for the human's go.
   Then **docs sync** (`~/.claude/skills/warmup/SKILL.md`, "Keeping it true"): run `/rescout` limited to the features the run touched (new surface: new feature file), its live pass without the journey run (step 7 owns it), add new domain terms to `GLOSSARY.md` and any hard-to-reverse decision as an ADR, update the project `AGENTS.md` for new repos, branches, contracts or data, then `node ~/.claude/skills/warmup/scripts/check-project-docs.mjs <project>` must print no `FAIL`.
   Then `grind.sh gate <feature-dir> deploy <feature-dir>/DEPLOY.md`.
7. **Journeys**, without asking (the full set takes minutes): after everything else has stopped, `FULL=1 scripts/journeys.sh` on the integration branches, its own slot. A red journey follows `journeys.md` "When they disagree": a fix ticket proven by its targeted test and that journey, then rerun the journeys that were red. Report every red, fixed and quarantined journey, and update REVIEW.html.
   Then `grind.sh gate <feature-dir> journeys <the journey run's log>`, or `"skip: <reason>"` when the project has no journeys or the user's answer (cited `Q:<feature>#<n>`) skips them, and update REVIEW.html's skipped gates.
8. Run `grind.sh metrics <feature-dir>` and `node ~/.claude/skills/grind/trace.ts feature <feature-dir>` (where the lead time went), then `/replay grind <feature>` (the `replay` skill, automatic run) with its table as the run's numbers: it applies its Accepted changes with backups and logs them to `~/.agents/lockin/retro/log.md`; also write its Accepted / Rejected / Backlog to `.scratch/<feature>/RETRO.md`. RETRO.md sits in the feature dir, so it keeps the wave review's secrecy: what concerns the review goes only to the log; `grind.sh check` must pass afterwards.
   Then `grind.sh gate <feature-dir> replay <feature-dir>/RETRO.md`.
9. Run `grind.sh finish <feature-dir>` (it refuses while a gate above is missing) and report any worktree it kept, with the reason.

## Resume & progress (the stop/continue contract)

Tell the user they can `/grind status` anytime (even mid-run from another terminal) for a progress read, and that killing the run loses at most the one in-flight wave, which re-runs cleanly on next `/grind`.

## Reference

- Agents (`~/.claude/agents/`, from the lockin pack): `implementer`, `adversary`, `judge`, `claim-checker`, `spec-auditor`. Spawn them by `subagent_type` and pass only pointers.
