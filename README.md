# lockin

**Go deep first, then let agents build unattended behind gates that prove the work.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Works with Claude Code, pi and Cursor](https://img.shields.io/badge/works%20with-Claude%20Code%20%7C%20pi%20%7C%20Cursor-black)
![Node 22.18+](https://img.shields.io/badge/node-22.18%2B-green)

lockin is an agent workflow in one pack: skills, subagents, safety hooks and small tools for Claude Code, pi and Cursor.
You type `/lockin <task>` once.
From then on every message goes through one flow: settle what to build, agree how to build it, write the spec and tickets, build them unattended, prove them in the real app, ship, and learn from the mistakes.
The agent stops at a few gates where you decide, and decides everything else on its own.

## How it works

An abridged session, from idea to merge request:

```text
You:    /lockin add CSV export to the orders page
Agent:  lockin · tactics · 1/3
        1. Which columns go in the file?
        -> The columns the table shows, in the same order.
        2. Does the export follow the filters on screen?
        -> Yes, it exports exactly what the user sees.
You:    ok
Agent:  [a fresh subagent reads back the behaviour from the files alone]
        Gate 1: is this the behaviour you want?
You:    yes
Agent:  [SOLUTION.md: three options with tradeoffs, picks the simplest]
        Solution gate: this approach?
You:    go
Agent:  [one spec, read back by a fresh subagent]
        Gate 2: review the spec.
You:    ok
Agent:  [4 tickets with blockers]
        Gate 3: start the build?
You:    go, I'm off to bed
Agent:  [grind builds wave by wave in worktrees, reruns each ticket's tests
        itself, drives the real app, pings your phone if a question blocks]
        Done 4/4. REVIEW.html walks you through testing what was built.
        Gate 4: test it, then say go to push and open the MR.
```

Business questions (what users see, do or pay) always go to you and are never defaulted.
Technical questions are decided by the agent and logged in one line, so you can review them later.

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
```

## The flow

```text
warmup ─► lockin ─► tactics ─► solution ─► /to-spec ─► /to-tickets ─► grind ───► ship (MR) ─► replay
 (once)   (mode)    gate 1     gate (how)  gate 2      gate 3         unattended gate 4       (learn)
```

| Step | What happens | Gate (you decide) |
| --- | --- | --- |
| `warmup` | One-time project setup so agents need no setup conversation. | - |
| `tactics` | Round-by-round questions until the core behaviour is clear. | Gate 1: the behaviour is right. |
| Solution step | The how in `.scratch/<feature>/SOLUTION.md`: 2-3 options with their tradeoffs and the simplest pick; a task on a critical flow runs `huddle` for measured numbers. | Solution gate: the approach. |
| `/to-spec` | One authoritative spec; business questions settled, not defaulted. | Gate 2: the spec. |
| `/to-tickets` | The spec split into tickets with blockers under `.scratch/<feature>/issues/`. | Gate 3: go to build. |
| `grind` | Builds the tickets wave by wave in worktrees, each proven once, then reconciles the whole spec. | Business questions block only their own ticket. |
| ship | The stack runs locally on test data and `REVIEW.html` walks you through testing what was built; the MR never goes into `main`/`master`. | Gate 4: you verify, then give the go to push and open the MR. |
| `replay` | Finds repeated mistakes and fixes their cause (lint rule, hook, test, skill), with backups. | - |

Single-owner work (a bug, a refactor, a perf issue, an investigation) skips the ticket flow and goes to `genre`, which picks one of 26 step-by-step playbooks.

## What it fixes

**The agent builds the wrong thing.**
`tactics` asks short rounds of questions, each with a recommended answer, and a fresh subagent reads the behaviour back from the files before anything is built.

**The agent quietly decides what the product does.**
Business questions always go to you, with your earlier answers to similar questions shown beside each recommendation (`lore`), so "ok" never reverses an old decision silently.

**"Done" without proof.**
Each ticket's tests are rerun by the orchestrator, not trusted from the implementer's report, and the result is proven in the real app through the project's `verify-<app>` skill.

**Expensive accidents.**
Hooks block whole-suite test runs, pushes to `main`, worktrees in the wrong place, branch switches in your checkout, deleting the Go caches, and blind long sleeps, mechanically instead of by prose.

**The same mistake, again and again.**
`replay` mines sessions for repeated mistakes and fixes each at the highest level that works (architecture, lint, hook, test, skill edit, docs last), then scores whether the fix actually stopped it.

## What's inside

### Skills

| Skill | What it does |
| --- | --- |
| `lockin` | Sticky mode and router; every message goes through the flow above. |
| `warmup` | One-time project setup: project and repo `AGENTS.md`, glossary and ADRs, test database seed, a `verify-<project>` skill, `design-rules.md`. |
| `tactics` | Shapes a plan or feature with you, one round of questions at a time, each with a recommended answer. |
| `grind` | Resumable multi-ticket orchestrator: waves, worktrees, per-ticket recheck, UI and perf gates, spec coverage; `grind.sh metrics` counts fix rounds and escaped defects; a static scan (dead code, dependency vulnerabilities, new ones only) runs before the final review, and `metrics.ts --checks` traces what each check caught. |
| `genre` | Classifies single-owner work into one of 26 genres, each with a step-by-step playbook. |
| `replay` | Fixes the cause of repeated agent mistakes; `recur.ts` scores each logged fix as STOPPED, BLOCKED or RECURRED. |
| `lore` | Why something is the way it is, cited from commits, MRs, ADRs and decision logs; `precedent.ts` finds your earlier answers to a question. |
| `quickscope` | How a feature behaves in a given case, answered fast from the deployed code, with a paste-ready reply for whoever asked. |
| `splash` | What a change could break outside its diff, with the one safety fact proven by running code. |
| `spar` | Adversaries on different models try to break a change; a finding survives only when a command proves it. |
| `huddle` | Design council: seats on different models prototype in their own worktrees, one script measures every diff, blind judges score the rest. |
| `scout` | Generates a project `verify-<app>` skill that drives the real app, plus a feature map and scripted journeys. |
| `rescout` | Keeps the verify skill, feature map and journeys honest; runs scoped after a grind and fully every week. |
| `ref` | Turns prose rules (AGENTS.md, docs, design rules) into fast deterministic tests or lint rules. |

Building blocks the skills above call:

| Skill | What it does |
| --- | --- |
| `to-spec` | Turns the settled conversation into one spec. |
| `to-tickets` | Splits a spec into tickets with blocking edges. |
| `tdd` | Red-green loop and what makes a test worth keeping. |
| `diagnosing-bugs` | Builds a tight loop that goes red on the bug, then bisects to the cause. |
| `code-review` | Reviews a diff against the repo's standards and the spec, plus up to four specialist seats picked from the diff. |
| `research` | Investigates a question against primary sources and writes the findings down. |
| `domain-modeling` | Keeps the glossary and ADRs sharp while designing. |
| `resolving-merge-conflicts` | Resolves an in-progress merge or rebase conflict. |
| `writing-for-agents` | How to write skills, `AGENTS.md` and other documents agents read. |

### Subagents

`implementer`, `source-reader`, `judge`, `adversary`, `claim-checker` and `spec-auditor` in `agents/`: each file carries one role's stable rules and return shape, so a skill spawns it with a short brief.

### Hooks

| Hook | Blocks |
| --- | --- |
| `test_guard` | Whole-suite test runs, unless prefixed with `FULL=1`. |
| `mr_guard` | Pushes and MRs into `main`/`master`. |
| `worktree_guard` | Worktrees inside the repo, worktrees named by a bare ticket number, Go worktrees on a nearly full disk. |
| `checkout_guard` | Branch switches in a repo's main checkout, and `git stash` beside other worktrees. |
| `disk_guard` | Deleting the Go module cache, and clearing the build cache while a build runs. |
| `phone_guard` | Raw `adb shell input` to a real phone. |
| `wait_guard` | Blind sleeps of 60 s or more and polling loops with no deadline; `bin/waitfor.sh` waits for the condition instead. |

Plus `lockin_mode` (keeps `/lockin` sticky in Claude Code), `notify` (optional Telegram pings when a long turn ends or an agent waits on you) and `rtk` (optional token-saving Bash rewrite).

### pi extensions

pi gets what Claude Code has natively: a `subagent` tool with background children, sticky `/lockin`, the same guards, a `questionnaire` tool, and a footer with plan usage and cache cost.
While a subagent runs, foreground or background, the Board above the editor shows what each one is doing; during a grind it also shows progress and the ETA (`/lockin board` toggles it).

Every hook, extension and tool in full: [docs/reference.md](docs/reference.md).

## Updating

```sh
git pull && ./install.sh  # then restart pi and open new Claude Code and Cursor sessions
```

Everything is a symlink back into this repo, so most edits are live in the next agent session.
Rerun `./install.sh` after every pull anyway: it links added or renamed files, rewires the hooks and removes dangling links ([details](docs/reference.md#upgrading-in-detail)).

## Requirements

- macOS or Linux with `bash` and `node` 22.18 or later, which runs the TypeScript hooks directly (launchd scheduling is macOS only).
- At least one of Claude Code, pi or Cursor.
- Optional: Telegram pings from `hooks/notify.ts`; create a bot with BotFather and write `{"token": "<bot token>", "chat": "<your chat id>"}` to `~/.agents/hooks/telegram.json` (`chmod 600`), outside this repo.
- Optional: [rtk](https://github.com/rtk-ai/rtk) in `PATH` for the Bash rewrite (pi uses rtk's own extension).
- Optional companions: the `caveman` and `ponytail` Claude Code plugins, and `ui-ux-pro-max` (grind's UI gate prefers it).

## Principles

- **Gates over trust.** The user decides behaviour, approach, spec, the go to build and the go to ship; agents decide the rest and log it.
- **Evidence over claims.** A subagent's report is a claim; a rerun command or the real app is evidence.
- **Machines over prose.** A rule a hook, test or lint can enforce goes there first.
- **Fix the cause.** A repeated mistake is fixed where the system first went wrong, not patched where it showed.

## Contributing

Read [AGENTS.md](AGENTS.md) before changing anything; it explains the moving parts, the names that must stay stable, and the checks to run.
`./install.sh --check` runs the pack rules: TypeScript only, English only, nothing private.

## Credits

lockin stands on the work of others, adapted under the MIT license.
Thank you.

- **[Skills For Real Engineers](https://github.com/mattpocock/skills)** by [Matt Pocock](https://github.com/mattpocock): the base of `to-spec`, `to-tickets`, `tdd`, `diagnosing-bugs`, `code-review`, `research`, `domain-modeling`, `resolving-merge-conflicts`, `writing-for-agents`, `replay` and `tactics`, and the agent-docs references of `warmup`.
- **[pstack](https://github.com/cursor/plugins/tree/main/pstack)** by Lauren Tan ([poteto](https://x.com/poteto)): the "go deep first" idea in lockin's tagline, and the base of `genre`, `lore`, `splash`, `spar`, `scout`, `rescout` and `replay`.
- **[pi-pstack](https://github.com/kkgogogo17/pi-pstack)**, the pi port of pstack: the subagent runner, concurrency limiter, agent discovery and pi invocation in `pi/extensions/lockin`.

Each copyright notice is kept in [NOTICE.md](NOTICE.md).

## License

MIT, see [LICENSE](LICENSE).
