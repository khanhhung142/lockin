# lockin

An agent workflow as one pack, for Claude Code, pi and Cursor.
Go deep first, then let agents run unattended behind gates that prove the work.

You type `/lockin <task>` once.
From then on every message is routed through one gated flow: settle what to build, agree how to build it, write the spec and tickets, build them unattended, prove them in the real app, ship, and learn from the mistakes.
The mode stays on until `/lockin off`.

## Quick start

```sh
git clone https://github.com/khanhhung142/lockin.git
cd lockin
./install.sh --check       # report what is installed or missing, change nothing
./install.sh               # symlink skills, agents, hooks and pi extensions; wire the hooks
```

Then open a new agent session in a project folder:

```text
/warmup                    # once per project: AGENTS.md, glossary, seed data, verify skill, design rules
/lockin add CSV export     # start working; every later message is routed
/lockin off                # leave the mode
/lockin board              # pi: hide or show the grind Board
```

## Upgrading

```sh
git pull && ./install.sh  # then restart pi
```

Run `./install.sh` right after every pull, then restart pi and open new Claude Code and Cursor sessions.
Everything is a symlink back into this repo, so an edit is live in the next agent session, but a pull that adds, renames or removes a file (a skill, an agent, a hook, an extension) needs `./install.sh` to link the new names, rewire the hooks in Claude Code and Cursor, and remove dangling links.
pi loads its extensions and guards once per process, so it runs the old code until it restarts.
Until you rerun `./install.sh`, a hook the pull removed stops running but blocks nothing: Claude Code and Cursor block only when a hook exits 2 (Cursor also on a malformed reply), and `node` exits 1 on a missing file and prints no reply (`install.test.ts` proves it).
A session started before the install keeps the hook commands it started with: while one lives, `./install.sh` turns each removed hook or `bin/` path into a forwarding shim to its renamed file (or a no-op), and a later install drops the shim once no session older than it lives.

## The flow

```text
warmup ─► lockin ─► tactics ─► solution ─► /to-spec ─► /to-tickets ─► grind ───► ship (MR) ─► replay
 (once)   (mode)    gate 1     gate (how)  gate 2      gate 3         unattended gate 4       (learn)
```

| Step | What happens | Gate (the user decides) |
| --- | --- | --- |
| `warmup` | One-time project setup so agents need no setup conversation. | - |
| `tactics` | Round-by-round questions until the core behaviour is clear. | Gate 1: the behaviour is right. |
| Solution step | The how in `.scratch/<feature>/SOLUTION.md`: 2-3 options with their tradeoffs and the simplest pick; a task on a critical flow runs `huddle` for measured numbers. | Solution gate: the approach. |
| `/to-spec` | One authoritative spec; business questions settled, not defaulted. | Gate 2: the spec. |
| `/to-tickets` | The spec split into tickets with blockers under `.scratch/<feature>/issues/`. | Gate 3: go to build. |
| `grind` | Builds the tickets wave by wave in worktrees, each proven once, then reconciles the whole spec. | Business questions block only their own ticket. |
| ship | `opening-an-mr` playbook: the stack runs locally on test data and `REVIEW.html` walks the user through testing what was built; the MR never goes into `main`/`master`. | Gate 4: the user verifies, then the go to push and open the MR. |
| `replay` | Finds repeated mistakes and fixes their cause (lint rule, hook, test, skill), with backups. | - |

Single-owner work (a bug, a refactor, a perf issue, an investigation) skips the ticket flow and goes to `genre`.

## Skills

| Skill | What it does |
| --- | --- |
| `lockin` | Sticky mode and router; every message goes through the flow above. |
| `warmup` | One-time project setup: project and repo `AGENTS.md`, glossary and ADRs, shared-infra DB seed, a `verify-<project>` skill, `design-rules.md`. |
| `tactics` | Shapes a plan or feature with the user, one round of questions at a time, each with a recommended answer. |
| `grind` | Resumable multi-ticket orchestrator: waves, worktrees, per-ticket recheck, UI and perf gates, arena, spar, spec coverage, replay report; `grind.sh metrics` counts fix rounds and defects that got past the per-ticket gates, and reads each run's Event log for refusals per gate and wall time per ticket. |
| `genre` | Classifies single-owner work into one of 26 genres, each with a step-by-step playbook, with usage logging for pruning (`genre.sh report`). |
| `replay` | Mines sessions for repeated mistakes and fixes each at the highest level that works; `recur.ts` scores whether each logged fix stopped its mistake (STOPPED, BLOCKED, RECURRED) and lists fix branches nobody merged. |
| `lore` | Why something is the way it is, cited from commits, MRs, ADRs and decision logs; `precedent.ts` finds the user's earlier answers to a question (at most three, within the project's Realm from `~/.agents/lockin/realms.json`), which `tactics`, `grind` and `genre` show beside each recommendation. |
| `quickscope` | How a feature behaves in a given case, answered fast from the deployed code, with a paste-ready reply for the asker. |
| `splash` | What a change could break outside its diff, with the one safety fact proven by running code. |
| `spar` | Adversaries on different models try to break a change; a finding survives only when a command proves it. |
| `huddle` | Design council: seats on different models prototype in their own worktrees, one script measures every diff, numbers decide first and blind judges score the rest, and the synthesis names what it took from each seat. |
| `scout` | Generates a project `verify-<app>` skill that drives the real app, plus a feature map and scripted journeys (regression on the real stack, beside agent verify). |
| `rescout` | Keeps the verify skill, feature map and journeys honest; runs scoped after a grind and fully every week. |
| `ref` | Turns prose rules (AGENTS.md, docs, design rules) into fast deterministic tests or lint rules. |

Building blocks the skills above call:

| Skill | What it does |
| --- | --- |
| `to-spec` | Turns the settled conversation into one spec on the issue tracker. |
| `to-tickets` | Splits a spec into tickets with blocking edges. |
| `tdd` | Red-green loop and what makes a test worth keeping. |
| `diagnosing-bugs` | Builds a tight loop that goes red on the bug, then bisects to the cause. |
| `code-review` | Reviews a diff on two axes, the repo's standards and the spec, plus up to four specialist seats picked from the diff. |
| `research` | Investigates a question against primary sources and writes the findings down. |
| `domain-modeling` | Keeps the glossary and ADRs sharp while designing. |
| `resolving-merge-conflicts` | Resolves an in-progress merge or rebase conflict. |
| `writing-for-agents` | How to write skills, `AGENTS.md` and other documents agents read. |

## Other parts

| Path | What |
| --- | --- |
| `agents/` | Named subagents the skills spawn: `implementer`, `adversary`, `judge`, `claim-checker`, `source-reader`, `spec-auditor`. |
| `hooks/test_guard.ts` | Blocks whole-suite test runs (also inside `sh -c '...'`) unless prefixed with `FULL=1`, and full suites (every journey included) started side by side; `journeys.sh` itself refuses a run that names no journey file without `FULL=1`. |
| `hooks/mr_guard.ts` | Blocks pushes and MRs into `main`/`master`, including pushing a checked-out `main` as `HEAD` and `glab mr create`/`gh pr create` targeting it, or with no target flag (or `-o merge_request.create` with no `merge_request.target`) when the repo's default branch is `main`/`master`; a repo the user lands by direct merge opts out with `git config lockin.land merge`. |
| `hooks/worktree_guard.ts` | Blocks `git -C <repo> worktree add <relative path>`, which would land the worktree inside the repo, a worktree named by a bare ticket number (`12-usage`, which another feature's ticket 12 shares), and a worktree of a Go repo (`go.mod` at the toplevel or one level down, or a `go.work` above) below 10 GB free disk; that override names its reason, `ALLOW_LOW_DISK="<reason>"` (a bare `1`, a placeholder such as `tbd` or an unexpanded `$REASON` is refused), and is logged to `~/.agents/hooks/overrides.log`. |
| `hooks/checkout_guard.ts` | Blocks branch switches in a repo's main checkout (agents read other branches with `git show` or a worktree), and `git stash` in a repo with more than one worktree (one stack for all of them). |
| `hooks/disk_guard.ts` | Blocks `go clean -modcache` and deleting `~/go/pkg/mod`, and clearing the Go build cache (`go clean -cache`, `~/Library/Caches/go-build`) while a Go build or test runs, since that run then fails to import. |
| `hooks/phone_guard.ts` | Blocks raw `adb shell input` (keyevent, tap, swipe, text) to a real phone, which can land in the owner's open app; emulators are exempt, and the project's driver (for example a verify skill's tap script) checks the app in front first. |
| `hooks/wait_guard.ts` | Blocks waits that can outlast what they wait for: a blind `sleep N` of 60 s or more; a `curl` or `grpcurl` with no max time while `kill -STOP` holds a process; a `while`/`until` loop with a `sleep` and no deadline (a counter it compares, `timeout N bash -c`, or a clock check beside its condition), loops over input and background loops excepted; a `while True` poll with `sleep()` and no clock in a heredoc script the command runs. `bin/waitfor.sh` waits for the condition instead, and a blind wait with nothing to watch names its reason (a `kill -STOP` has none), `ALLOW_SLEEP="<reason>"` (refused like `ALLOW_LOW_DISK`), logged to `~/.agents/hooks/overrides.log`. |
| `bin/waitfor.sh` | `waitfor.sh --pid <pid> \| --log <file> --until <regex> \| --port <n> --timeout <s>`: returns as soon as the process exits, the line appears or the port answers, prints the elapsed time and the log tail; exit 124 on timeout. Linked to `~/.agents/bin/`. |
| `hooks/overrides.ts` | Not a hook: the guard list, the `ALLOW_<X>="<reason>"` override parsing, the `overrides.log` writer and the `main()` the guards share. |
| `hooks/lockin_mode.ts` | Keeps `/lockin` sticky in Claude Code, and appends each prompt to the task's `REQUEST.md`. |
| `hooks/notify.ts` | Pings your Telegram when an agent turn of 5 minutes or more ends (`NOTIFY_MIN_SECONDS`), when Claude Code waits on a permission prompt, and when a skill reports (`node ~/.agents/hooks/notify.ts say <who>`, text on stdin); silent until you create the credentials file (see Requirements). |
| `hooks/rtk.ts` | Rewrites Bash calls through [rtk](https://github.com/rtk-ai/rtk) to save tokens in Claude Code and Cursor, except in Claude Code's auto permission mode; does nothing without the `rtk` binary. |
| `pi/extensions/lockin` | pi: the `subagent` tool (single, parallel, chain; a model per agent; `background: true` returns at once and each child's answer arrives later as its own message that starts a turn, at most 4 background children at once, surviving a `/reload`, while another session close stops them and records which tasks were cut; a child with no tool call and no message for 20 min posts a stalled message naming its last tool call, secrets masked, and pings Telegram) and sticky `/lockin`, which inlines the lockin skill, the playbook rules and the docs check on activation so turning it on costs one model call; a reply whose status line names a genre playbook that `genre.sh show` never loaded is sent back once to load it, and the last reply of a run that called a Grafana MCP tool is sent back once when it carries no Grafana Explore or dashboard link. The footer shows the subscription's 5 hour and weekly usage with their reset times (from Anthropic's rate limit headers, logged on change to `~/.agents/lockin/limits/<YYYY-MM>.tsv`), then the main session's cache hit share, the replies that re-wrote the cache and its cost, then its subagents' hit share and cost. A prompt after the prompt cache expired (no reply or cache warming refresh within the cache lifetime) compacts a context of 100k+ tokens first: re-caching it costs about as much, and every later request then reads a small context. Subagent sessions are saved under `~/.pi/agent/sessions/subagents/<parent id>/` and start without `PI_CACHE_RETENTION`, so `export PI_CACHE_RETENTION=long` gives the 1 h cache to the sessions you run (worth it for one that waits long on subagents) and not to subagents, whose requests come seconds apart, and the Mac is kept awake (`caffeinate -i`) while agents run, on battery only above 30%. While the session runs a grind, the Board, at most six lines above the editor, shows done of total, ready tickets, how many need you and `grind.sh live`'s ETA, then each ticket a subagent works on with its current activity; `/lockin board` toggles it. A grind run that stops mid-run is announced: a turn ending on an error or abort in the session that drives it pings Telegram (`notify.ts say grind`) with the resume command, and a pi session start shows a banner for each run with tickets in progress whose last session no longer runs. |
| `pi/extensions/guards/` | pi: runs the seven guard hooks before every bash call, like Claude Code and Cursor, loaded into pi's own process instead of one process per guard. |
| `pi/extensions/notify.ts` | pi: the same Telegram ping when a long turn settles. |
| `pi/extensions/questionnaire.ts` | pi: the `questionnaire` tool (options UI, tabs, returns "no answer" after `timeoutMinutes`); grind asks blocking questions through it. |
| `install.sh` | Symlinks everything into `~/.claude`, `~/.pi/agent`, `~/.cursor`, `~/.agents/hooks` and `~/.agents/bin`, and wires the hooks (`wire-hooks.ts`); `--check` changes nothing, reports what is missing and runs `pack-check.ts`. |
| `pack-check.ts` | The pack's writing rules as checks: no Python, English only, and no word from your private deny list (`~/.agents/lockin/deny-list.txt`, one word or phrase per line, kept outside the repo) or token by its shape; and every tool listed in `skills/lockin/TOOLS.md`. |
| `skills/lockin/TOOLS.md` | One grep-able line per tool the pack ships (path, what it answers, keywords), such as `replay/scripts/tokens.ts` for token cost, cache misses and setting simulations; agents grep it before writing an ad-hoc script. |

## Keeping project docs true

Project docs (`AGENTS.md`, glossary, ADRs, design rules, the verify skill's feature map) rot as code moves.
`skills/warmup/scripts/check-project-docs.mjs <project>` fails on provably wrong facts (dead paths, missing branches, a feature map off the feature-map shape).
It warns on staleness (build config changed after a repo `AGENTS.md`, a week since the last full `/rescout` while code moved), and on a project `AGENTS.md` without a `## Critical flows` section.
The check runs when `/lockin` turns on, in grind's docs-sync gate, and at the end of `/warmup`.
A weekly full `/rescout` pass runs unattended on each repo's latest base branch (`skills/rescout/scripts/weekly.sh --install <project>`, launchd).
Who updates which file is the "Keeping it true" table in `skills/warmup/SKILL.md`.

## Requirements

- macOS or Linux with `bash` and `node` 22.18 or later, which runs the TypeScript hooks directly (launchd scheduling is macOS only).
- At least one of Claude Code, pi or Cursor.
- Optional: Telegram pings from `hooks/notify.ts`; create a bot with BotFather and write `{"token": "<bot token>", "chat": "<your chat id>"}` to `~/.agents/hooks/telegram.json` (`chmod 600`), outside this repo.
- Optional: [rtk](https://github.com/rtk-ai/rtk) in `PATH` for the Bash rewrite (pi uses rtk's own extension).
- Optional companions: the `caveman` and `ponytail` Claude Code plugins, and `ui-ux-pro-max` (grind's UI gate prefers it).

## Development

Read `AGENTS.md` before changing anything; it explains the moving parts, the names that must stay stable, and the checks to run.

## License

MIT, see `LICENSE`; notices for adapted work are in `NOTICE.md`.
