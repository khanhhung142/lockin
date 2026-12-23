# lockin reference

The details behind the [README](../README.md): every hook, the pi extensions, the helper tools, how upgrades behave, and how project docs stay true.

## Hooks

Hooks block the most expensive agent mistakes mechanically instead of trusting prose.
Claude Code and Cursor run them as `node <hook>.ts`; pi runs the same guards inside its own process.

| Hook | What it blocks or does |
| --- | --- |
| `test_guard.ts` | Blocks whole-suite test runs (also inside `sh -c '...'`) unless prefixed with `FULL=1`, and full suites (every journey included) started side by side; `journeys.sh` itself refuses a run that names no journey file without `FULL=1`. |
| `mr_guard.ts` | Blocks pushes and MRs into `main`/`master`, including pushing a checked-out `main` as `HEAD` and `glab mr create`/`gh pr create` targeting it, or with no target flag (or `-o merge_request.create` with no `merge_request.target`) when the repo's default branch is `main`/`master`; a repo the user lands by direct merge opts out with `git config lockin.land merge`. |
| `worktree_guard.ts` | Blocks `git -C <repo> worktree add <relative path>`, which would land the worktree inside the repo, a worktree named by a bare ticket number (`12-usage`, which another feature's ticket 12 shares), and a worktree of a Go repo (`go.mod` at the toplevel or one level down, or a `go.work` above) below 10 GB free disk; that override names its reason, `ALLOW_LOW_DISK="<reason>"` (a bare `1`, a placeholder such as `tbd` or an unexpanded `$REASON` is refused), and is logged to `~/.agents/hooks/overrides.log`. |
| `checkout_guard.ts` | Blocks branch switches in a repo's main checkout (agents read other branches with `git show` or a worktree), and `git stash` in a repo with more than one worktree (one stack for all of them). |
| `disk_guard.ts` | Blocks `go clean -modcache` and deleting `~/go/pkg/mod`, and clearing the Go build cache (`go clean -cache`, `~/Library/Caches/go-build`) while a Go build or test runs, since that run then fails to import. |
| `phone_guard.ts` | Blocks raw `adb shell input` (keyevent, tap, swipe, text) to a real phone, which can land in the owner's open app; emulators are exempt, and the project's driver (for example a verify skill's tap script) checks the app in front first. |
| `wait_guard.ts` | Blocks waits that can outlast what they wait for: a blind `sleep N` of 60 s or more; a `curl` or `grpcurl` with no max time while `kill -STOP` holds a process; a `while`/`until` loop with a `sleep` and no deadline (a counter it compares, `timeout N bash -c`, or a clock check beside its condition), loops over input and background loops excepted; a `while True` poll with `sleep()` and no clock in a heredoc script the command runs. `bin/waitfor.sh` waits for the condition instead, and a blind wait with nothing to watch names its reason (a `kill -STOP` has none), `ALLOW_SLEEP="<reason>"` (refused like `ALLOW_LOW_DISK`), logged to `~/.agents/hooks/overrides.log`. |
| `lockin_mode.ts` | Keeps `/lockin` sticky in Claude Code, and appends each prompt to the task's `REQUEST.md`. |
| `notify.ts` | Pings your Telegram when an agent turn of 5 minutes or more ends (`NOTIFY_MIN_SECONDS`), when Claude Code waits on a permission prompt, and when a skill reports (`node ~/.agents/hooks/notify.ts say <who>`, text on stdin); silent until you create the credentials file (see Requirements in the README). |
| `rtk.ts` | Rewrites Bash calls through [rtk](https://github.com/rtk-ai/rtk) to save tokens in Claude Code and Cursor, except in Claude Code's auto permission mode; does nothing without the `rtk` binary. |
| `overrides.ts` | Not a hook: the guard list, the `ALLOW_<X>="<reason>"` override parsing, the `overrides.log` writer and the `main()` the guards share. |

## pi extensions

pi gets what Claude Code has natively from four extensions under `pi/extensions/`.

### `lockin`

- The `subagent` tool: single, parallel or chain, with a model per agent.
  `background: true` returns at once, and each child's answer arrives later as its own message that starts a turn.
  At most 4 background children run at once; they survive a `/reload`, while another session close stops them and records which tasks were cut.
  A child with no tool call and no message for 20 min awake (the machine asleep does not count; a running call with its own timeout gets that timeout and a minute) pings Telegram and posts a stalled message naming its last tool call, secrets masked.
  While the parent's run goes on, that message waits, one per child, and goes when the run ends only if the child is still silent, its text from the newest events.
  Subagent sessions are saved under `~/.pi/agent/sessions/subagents/<parent id>/`.
- Sticky `/lockin`, which inlines the lockin skill, the playbook rules and the docs check on activation, so turning it on costs one model call.
  A tool call from a message whose status line names a genre playbook that `genre.sh show` never loaded is blocked until it is loaded, and a final reply with the same miss is sent back once.
  The last reply of a run that called a Grafana MCP tool is sent back once when it carries no Grafana Explore or dashboard link.
- The footer shows the subscription's 5 hour and weekly usage with their reset times, from Anthropic's rate limit headers, logged on change to `~/.agents/lockin/limits/<YYYY-MM>.tsv`.
  It then shows the main session's cache hit share, the replies that re-wrote the cache and its cost, then its subagents' hit share and cost.
- A prompt sent after the prompt cache expired compacts a context of 100k+ tokens first: re-caching it costs about as much, and every later request then reads a small context.
- Subagents start without `PI_CACHE_RETENTION`, so `export PI_CACHE_RETENTION=long` gives the 1 h cache to the sessions you run (worth it for one that waits long on subagents) and not to subagents, whose requests come seconds apart.
- The Mac is kept awake (`caffeinate -i`) while agents run, on battery only above 30%.
- While a subagent runs (foreground or background, any mode) or the session runs a grind, the Board, at most six lines above the editor, shows one line per running subagent: its ticket when it has one, its id (`bg2`, `fg3.1`), agent, model, elapsed time and current activity.
  A grind adds a head line: done of total, ready tickets, how many need you and `grind.sh live`'s ETA.
  `/lockin board` toggles it.
- A grind run that stops mid-run is announced: a turn ending on an error or abort in the session that drives it pings Telegram (`notify.ts say grind`) with the resume command.
  A pi session start shows a banner for each run with tickets in progress whose last session no longer runs.

### `guards`

Runs the seven guard hooks before every bash call, like Claude Code and Cursor, loaded into pi's own process instead of one process per guard.

### `notify.ts`

The same Telegram ping as `hooks/notify.ts` when a long turn settles.

### `questionnaire.ts`

The `questionnaire` tool: an options UI with tabs that returns "no answer" after `timeoutMinutes`; grind asks blocking questions through it.

## Tools

| Path | What |
| --- | --- |
| `agents/` | Named subagents the skills spawn: `implementer`, `adversary`, `judge`, `claim-checker`, `source-reader`, `spec-auditor`. |
| `bin/waitfor.sh` | `waitfor.sh --pid <pid> \| --log <file> --until <regex> \| --port <n> --timeout <s>`: returns as soon as the process exits, the line appears or the port answers, prints the elapsed time and the log tail; exit 124 on timeout. Linked to `~/.agents/bin/`. |
| `bin/pause-session.ts` | `pause-session.ts pause <pid> --until-idle <pid> [--pi-session <id>]`: SIGSTOPs every descendant of one session (never the session's own process, which its terminal's job control would keep stopped) and leaves a detached watcher that resumes them once the other session has been idle 20 minutes, exits, or 12 hours pass; `resume <pid>` and `status`. Linked to `~/.agents/bin/`. |
| `install.sh` | Symlinks everything into `~/.claude`, `~/.pi/agent`, `~/.cursor`, `~/.agents/hooks` and `~/.agents/bin`, and wires the hooks (`wire-hooks.ts`); `--check` changes nothing, reports what is missing and runs `pack-check.ts`. |
| `pack-check.ts` | The pack's writing rules as checks: no Python, English only, and no word from your private deny list (`~/.agents/lockin/deny-list.txt`, one word or phrase per line, kept outside the repo) or token by its shape; and every tool listed in `skills/lockin/TOOLS.md`. |
| `skills/grind/static.ts` | `static.ts <repo-dir> <base-ref>`: the dead code (`deadcode -test`, `knip`) and dependency vulnerabilities (`osv-scanner`, when a lockfile or `go.mod` changed) a diff adds, base findings subtracted by key; a missing tool prints `skip: <tool> not installed`. grind runs it as `grind.sh static` and its first final gate `static`; `code-review` runs it in step 1; `metrics.ts --checks` counts each check's found, fixed, open and escaped findings per run for `replay`. |
| `skills/lockin/TOOLS.md` | One grep-able line per tool the pack ships (path, what it answers, keywords), such as `replay/scripts/tokens.ts` for token cost, cache misses and setting simulations; agents grep it before writing an ad-hoc script. |

## Upgrading in detail

Run `./install.sh` right after every pull, then restart pi and open new Claude Code and Cursor sessions.
Everything is a symlink back into this repo, so an edit is live in the next agent session.
A pull that adds, renames or removes a file (a skill, an agent, a hook, an extension) needs `./install.sh` to link the new names, rewire the hooks in Claude Code and Cursor, and remove dangling links.
pi loads its extensions and guards once per process, so it runs the old code until it restarts.

Until you rerun `./install.sh`, a hook the pull removed stops running but blocks nothing.
Claude Code and Cursor block only when a hook exits 2 (Cursor also on a malformed reply), and `node` exits 1 on a missing file and prints no reply (`install.test.ts` proves it).
A session started before the install keeps the hook commands it started with.
While one lives, `./install.sh` turns each removed hook or `bin/` path into a forwarding shim to its renamed file (or a no-op), and a later install drops the shim once no session older than it lives.

## Keeping project docs true

Project docs (`AGENTS.md`, glossary, ADRs, design rules, the verify skill's feature map) rot as code moves.
`skills/warmup/scripts/check-project-docs.mjs <project>` fails on provably wrong facts (dead paths, missing branches, a feature map off the feature-map shape).
It warns on staleness (build config changed after a repo `AGENTS.md`, a week since the last full `/rescout` while code moved), and on a project `AGENTS.md` without a `## Critical flows` section, and on a grind home (the checkout holding grind's ledgers) without `.agents/critical-paths`, `.agents/suite-budgets` or `.agents/checks`, a glob there matching no tracked file, or a measured suite step without a budget line (`skills/warmup/references/grind-config.md`).
The check runs when `/lockin` turns on, in grind's docs-sync gate, and at the end of `/warmup`.
A weekly full `/rescout` pass runs unattended on each repo's latest base branch (`skills/rescout/scripts/weekly.sh --install <project>`, launchd).
Who updates which file is the "Keeping it true" table in `skills/warmup/SKILL.md`.
