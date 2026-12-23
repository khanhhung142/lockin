# Working on lockin

This file is for agents changing this repo, and is written so a human can follow it too.
`CLAUDE.md` is a symlink to this file.
For what lockin is and how to install it, read `README.md` first.

## The idea in plain terms

lockin is a set of instructions (skills), helper agents, safety hooks and small tools that make coding agents work the way the user does.
A human types `/lockin <task>`, and the `lockin` skill decides which step comes next: plan (`tactics`), spec, tickets, build (`grind`), prove, ship, learn (`replay`).
Agents may decide technical questions alone and log them; business questions (what users see, do or pay) always go to the user.
Gates are points where the agent stops and waits for the user: behaviour confirmed, spec reviewed, go to build, go to push.
Hooks stop the most expensive mistakes mechanically instead of trusting prose: whole-suite test runs, pushes to `main`, worktrees in the wrong place, branch switches in the user's checkout, deleting the Go caches, blind long sleeps and waits with no deadline.

## How the pieces connect

- **Skills** (`skills/<name>/SKILL.md`) are Markdown instructions an agent loads by name, as `/name` or when its `description` matches the task.
  The frontmatter `name:` must equal the directory name.
- **Agents** (`agents/*.md`) are subagent roles the skills spawn with a short brief; each file carries the role's stable rules and its return shape.
- **Hooks** (`hooks/*.ts`) are TypeScript scripts shared by Claude Code, Cursor and pi, run as `node <hook>.ts` with Node's built-in type stripping (Node 22.18 or later): no build step, no dependency, erasable syntax only (no enums, namespaces or parameter properties).
  Each guard supports `--claude`, `--cursor`, `--check <command>` and `--selftest`, and exports `check(command)`, which returns the message `--check` prints (or null to allow) with the same logging; pi's guards extension imports every guard into pi's own process and calls it, so a new guard exports one too and gets one more name in `GUARDS` of `hooks/overrides.ts`, the one guard list `wire-hooks.ts` and pi's guards extension both read.
  Two hooks are not guards and never block: `hooks/notify.ts` (`start`, `stop`, `now`, `say <who>`) pings the user's Telegram after a long turn, when an agent waits, or when a skill reports, and `hooks/rtk.ts` (`--claude`, `--cursor`) passes a Bash call through `rtk hook` to save tokens; both do nothing and exit 0 without their credentials file or the `rtk` binary.
  The notify credentials live in `~/.agents/hooks/telegram.json` (`{"token": ..., "chat": ...}`), never in this repo.
  `hooks/overrides.ts` is their shared module for reasoned overrides (`ALLOW_LOW_DISK="<reason>"`, `ALLOW_SLEEP="<reason>"`), logged to `~/.agents/hooks/overrides.log`, and for the plumbing every guard needs: `runGuard` (a guard's whole `main()`: `--selftest`, the hook input, Cursor's reply, exit 2), the log line helpers, and `pyJoin`/`normpath`/`expandUser`/`splitlines` (Python's path and line rules the guards were written against).
  Its small file and text helpers (`splitlines`, `fileLines`, `isDir`, `isDict`, `escapeRe`) are the pack's only copy: scripts under `skills/` import them from `hooks/overrides.ts` by relative path instead of keeping their own.
  Guards that split a command into shell words import `shlexSplit` from `hooks/test_guard.ts`, and those that read only the code outside quotes and data heredocs import `QUOTED`, `dropHeredocs` and `unwrapShellC` from it.
- **bin** (`bin/*`) are helper commands agents call directly, linked into `~/.agents/bin` (`waitfor.sh`, `pause-session.ts`).
- **pi extensions** (`pi/extensions/`) give pi what Claude Code has natively: subagents, sticky mode, guards, a questions UI.
  To see one in a real pi (a screenshot, a narrow terminal, a key press), run `node pi/tui.ts`: kitty, a scripted fake model and PNGs of kitty's own screen buffer, so it works with the display locked; never build that harness by hand.
- **`pack-check.ts`** checks the three pack rules under "Writing rules" (TypeScript, English, public) and the tools index; `./install.sh --check` runs it.
- **`skills/lockin/TOOLS.md`** lists every tool (`bin/*`, `pi/*.ts`, a skill's root scripts and `scripts/*`) on one grep-able line under its installed path; agents grep it before writing an ad-hoc script, and `pack-check.ts` fails on a tool without a line or a line naming a gone file.
  It folds case and accents with `skills/lore/scripts/fold.ts`, the one folding `precedent.ts` searches with too; change both through that file.
- **`install.sh`** symlinks every skill into `~/.claude/skills`, `~/.pi/agent/skills` and `~/.cursor/skills`, agents into `~/.claude/agents` and `~/.cursor/agents`, hooks into `~/.agents/hooks`, and extensions into `~/.pi/agent/extensions`.
  It wires the hooks into `~/.claude/settings.json` and `~/.cursor/hooks.json` through `wire-hooks.ts` (one table per tool, `CLAUDE` and `CURSOR`), and removes dangling links that point into this repo once no hook entry of a config runs them (`wire-hooks.ts --calls`), then the old Python hooks' `__pycache__` once no `.py` is left in `~/.agents/hooks`.
  While a pi or Claude Code session older than the install lives, a removed hook or `bin/` path becomes a forwarding shim instead of going (`shim.ts`), since that session still calls the paths it started with; a later install drops the shim once no session older than it lives.
  Hand-kept copies of what the pack now ships (`notify.py` and `rtk_claude.py` in `~/.agents/hooks`, `~/.pi/agent/extensions/notify.ts`) move to `~/.agents/lockin/backup/<time>/`, a hook file only once no config calls it.
  Because everything is a symlink, an edit here is live in the next agent session; only adding, renaming or removing a file needs `./install.sh` again.
- Skills reference each other by the installed path, `~/.claude/skills/<name>/...`, never by this repo's path.

## Critical flows

A change to one runs the Solution step as critical.

- The guard hooks (`hooks/*.ts`) and their shared module `hooks/overrides.ts`.
- `install.sh` and `wire-hooks.ts`.

## Skill names

The names follow a "locked in" sports and gaming theme.
Older sessions, logs and project notes still use the names from before the rename (2026-11-25).

| Skill | Old name | One line |
| --- | --- | --- |
| `lockin` | `lockin-mode` | Sticky mode and router. |
| `warmup` | `lockin-prep` | One-time project setup. |
| `tactics` | `shape` | Settle the behaviour with the user before building. |
| `grind` | `drive` | Unattended multi-ticket orchestrator (`grind.sh` was `drive.sh`). |
| `genre` | `playbook` | Classify a single-owner task by genre and run its playbook (`genre.sh` was `playbook.sh`). |
| `replay` | `retro` | Fix the cause of repeated agent mistakes. |
| `lore` | `why` | Design rationale from the record. |
| `quickscope` | - | Feature behaviour questions, answered from the deployed code. |
| `to-spec` | - | Settled conversation to one spec. |
| `to-tickets` | - | Spec to tickets with blockers. |
| `tdd` | - | Red-green loop and test quality. |
| `diagnosing-bugs` | - | Tight red loop, then bisect to the cause. |
| `code-review` | - | Standards, spec and specialist review of a diff. |
| `research` | - | Primary-source research written to a file. |
| `domain-modeling` | - | Glossary and ADRs. |
| `resolving-merge-conflicts` | - | In-progress merge or rebase conflicts. |
| `writing-for-agents` | - | How to write documents agents read. |
| `splash` | `blast-radius` | What a change breaks beyond its diff. |
| `spar` | `interrogate` | Cross-model adversarial review (`grind/references/spar.md` was `interrogate.md`). |
| `huddle` | - | Design council: seats on several models, measured by one script, judged blind. |
| `scout` | `create-verification-skill` | Generate a project `verify-<app>` skill, feature map and journeys. |
| `rescout` | `maintain-verification-skill` | Keep that verify skill honest, scoped and weekly. |
| `ref` | `structural-tests` | Turn prose rules into tests and lint rules. |

## Names that must not change

These are data formats on disk or in other tools, not skill names.
Renaming them silently orphans existing data, so they kept their old names on purpose.

| Name | Where | Why it stays |
| --- | --- | --- |
| `LOCKIN_ENTRY = "lockin-mode"` | `pi/extensions/lockin/core.ts` | Session entry type stored in pi sessions; resumed sessions look it up. |
| `~/.agents/lockin/retro/` | `replay` log and backups | Holds the existing change log and the backups used to revert. |
| `~/.agents/lockin/event-logs.txt` | Event log registry: `grind.sh` appends, `replay/scripts/recur.ts` reads | Lists every grind Event log; replay scores refusals from the logs it names. |
| `~/.agents/lockin/maintain/` | `rescout/scripts/weekly.sh` logs | Existing weekly run logs. |
| `lockin.rescout.<project>` | launchd label | Installed plists in `~/Library/LaunchAgents`. |
| `lockin.ram-sample`, `lockin.ram-report`, `~/.agents/lockin/ram/` | launchd labels, samples | `replay/scripts/ram.ts schedule`; the report reads every past sample there. |
| `lockin.workflow-trace` | launchd label | Weekly `grind/trace.ts week --telegram` (`trace.ts schedule`), Mondays 09:00. |
| `lockin.session-trends` | launchd label | Monthly `replay/scripts/session-trends.ts --telegram --remind`, which also runs `tokens.ts save`. |
| `~/.agents/lockin/limits/<YYYY-MM>.tsv` | Plan limit ledger: the pi lockin extension appends, `replay/scripts/tokens.ts limits` reads | Holds the 5 hour and weekly usage history; its columns are its header line. |
| `~/.agents/lockin/tokens/<YYYY-MM>.md` | `replay/scripts/tokens.ts save` | Monthly token reports kept after the session logs are gone. |
| `maintain-<date>.md` | rescout notes in each project's `.scratch/verify-<app>/` | `check-project-docs.mjs` dates the last full pass from these files. |
| `<project>/.worktrees/<repo>/maintain-weekly` | weekly worktrees | Reused between runs. |
| `~/.agents/hooks/telegram.json`, `~/.agents/hooks/.turns/` | `hooks/notify.ts` | The credentials file and turn start marks the hand-kept `notify.py` used; an install keeps working with them. |
| `hooks/lockin_mode.ts` | hook file | Referenced from `~/.claude/settings.json` (was `lockin_mode.py`; `install.sh` rewrites the entry in place). |
| `~/.agents/playbook-usage.tsv`, `PLAYBOOK_LOG` | `genre/genre.sh` usage log | Holds the usage counts that decide which playbooks get pruned. |

`NOTICE.md` carries the MIT notices for adapted work; when a skill listed there is renamed or deleted, update its row, and never drop the permission notice.

## Renaming or removing a skill

1. Move the directory and set `name:` in its frontmatter.
2. Update every reference in this repo: `~/.claude/skills/<name>/` paths, `/name` commands, backticked names, and prose that names the skill.
   Plain English words are not references: "drive the app", "the shape of the data" and "why" stay as they are.
3. Run `./install.sh`; it links the new name and removes the dangling old link in all three tools.
4. Update references outside the repo: `~/AGENTS.md` (also `~/.claude/CLAUDE.md` and `~/.pi/agent/AGENTS.md`, which link to it), launchd plists that call a script, and project docs that cite a skill path (`grep -r "skills/<old>/" <projects dir> --include=*.md`).
5. Add the old name to the table above.

## Writing rules

- One full sentence per physical line in Markdown; `.markdownlint-cli2.jsonc` turns off the line-length rule for that reason.
- Never use the em dash; use a plain dash.
- A skill's `description` says what it does and when to use it, because agents pick skills by description.
- Put a rule where a machine can enforce it (hook, test, lint) before writing it as prose.
- New tools are TypeScript, run as `node <file>.ts` (erasable syntax only, as for hooks); shell scripts stay shell, and logic they need beyond a few lines goes in a `.ts` file they call.
  `pack-check.ts` fails on a `.py`, `.pyw` or `.pyi` file and on a `python` call (`python3`, `Python3`, `uv run`); a line that must quote one (test data, a pre-port config entry) carries `allow-python: <why>` and keeps the call inside a quoted span (`"..."`, `'...'` or a code span), since the marker excuses nothing else on its line.
- The pack is written in English.
  Another language appears only in the user's quoted words and in test data, and each such line carries `allow-lang: <why>` with those words inside a quoted span; `pack-check.ts` fails on a non-ASCII letter or combining mark anywhere else, decomposed text included (an emoji's variation selector is no letter).
- The pack is public: it names no person, private project, private path or real session.
  Retro notes and examples say "the user", "the maintainer", "a project" or "a 93-ticket run", and test fixtures are synthetic, with the structure of the real data they stand for.
  `pack-check.ts` fails on any entry of the maintainer's deny list, `~/.agents/lockin/deny-list.txt` (one word or phrase per line, a line starting with `#` is a comment), kept outside the repo so the check reveals nothing; without the file it passes with a notice.
  An entry matches as a whole word with case, accents and separators ignored, so `Acme Corp` also finds `acme-corp`, `ACME_CORP_DIR`, `AcmeCorpDriver` and the phrase wrapped across lines, but not `acmecorporate`.
  The same check fails on a token or chat id by its shape (a bot token, `chat_id = <number>`, GitHub, GitLab, AWS, Slack or `sk-` keys), listed or not.
- Keep `README.md`, `docs/reference.md` and the tables in this file in sync when a skill, agent or hook is added, renamed or removed.

## Checks after a change

Run the ones that cover what you touched.

```sh
node hooks/<hook>.ts --selftest                          # each hook you changed
(cd pi/extensions/lockin && node --test)                 # pi extension
(cd pi/extensions/guards && node --test)                 # pi guards
node pi/tui.ts --selftest                                # pi TUI harness: screen render, fake model
bash skills/grind/grind.sh selftest && node skills/grind/metrics.ts --selftest && node skills/grind/trace.ts --selftest   # grind (status.ts, links.ts, subagents.ts, budgets.ts and static.ts --selftest run inside the selftest)
node skills/replay/scripts/recur.ts --selftest && node skills/replay/scripts/sessions.ts --selftest && node skills/replay/scripts/session-trends.ts --selftest && node skills/replay/scripts/tokens.ts --selftest   # replay scripts
node skills/lore/scripts/precedent.ts --selftest         # precedent search
node skills/tactics/scripts/request.ts --selftest       # REQUEST.md kept by machine: bind, backfill, append, the hidden split
node skills/warmup/scripts/check-project-docs.mjs --selftest   # project docs check: the critical flows warning, grind config warnings
bash skills/genre/scripts/repos.sh --selftest && bash skills/genre/scripts/release-diff.sh --selftest
bin/waitfor.sh --selftest
node bin/pause-session.ts --selftest                     # pause a session's children, resume on idle, exit or resume
for f in install.sh skills/*/*.sh skills/*/scripts/*.sh; do bash -n "$f"; done   # shell syntax
node skills/scout/scripts/check-feature-map.mjs skills/scout/references/feature-map-example --root skills/scout/references/journey-example
node wire-hooks.ts --selftest                            # hook wiring under a temp HOME: in-place rewrites, the user's own notify entries, --calls, failed files
node --test install.test.ts                              # install.sh under temp HOMEs: rewire before removing hook links, a shim for a removed hook path while an older session lives, the stale Python bytecode cache, notify and rtk wiring, a missing hook file blocks nothing, --check runs the pack rules
node pack-check.ts --selftest                            # pack rules (the real run is part of install.sh --check)
./install.sh --check                                     # nothing MISSING or STALE, and the pack rules pass
grep -rn "skills/<old-name>/" . ~/AGENTS.md             # after a rename: no hits
```

## Committing

Commit each change locally on `main` with a message naming what it fixes, and list what changed and what you did not check.
Never push without the maintainer's go.
