# Tools

One line per helper the lockin pack ships: its path, what it answers, and words to grep it by.
Before writing an ad-hoc script, run `grep -i <word> ~/.claude/skills/lockin/TOOLS.md` and read only the lines it prints; a tool's usage is in its header (`sed -n 2,25p <path>`).
A new tool gets its line here in the same commit; `pack-check.ts` fails on a tool missing here and on a line naming a file that is gone.

- `~/.claude/skills/replay/scripts/tokens.ts` - token cost in dollars by source, model, project, day and main session beside its subagents, cache misses by cause and by the tool an agent waited on, a subscription's 5 hour and weekly limit history, simulated savings of compaction and cache retention settings, and a saved monthly report (`save`); keywords: tokens, cost, money, bill, spend, cache, miss, warming, compaction, retention, month, subagents, quota, plan limit, 5 hour, weekly, usage credits.
- `~/.claude/skills/replay/scripts/sessions.ts` - the one reader of pi and Claude Code session logs: every bash call as JSON lines, the user's messages of named sessions (`asks`), and the parser other scripts import (tool calls, results, prompts, token usage); keywords: sessions, transcripts, logs, bash history, corpus, user messages.
- `~/.claude/skills/tactics/scripts/request.ts` - keeps a task's REQUEST.md by machine: `bind <session> <dir>` (grind.sh runs it) backfills the session's messages, the prompt hooks append each new one; keywords: request, verbatim, user messages, shared record.
- `~/.claude/skills/replay/scripts/recur.ts` - whether each mistake class in the replay log came back after its fix; keywords: replay, retro, regression, recurred, signature.
- `~/.claude/skills/replay/scripts/session-trends.ts` - monthly prompts per day, agent hours, turn length, steady projects and pack size; keywords: trends, monthly, usage, hours, productivity.
- `~/.claude/skills/replay/scripts/ram.ts` - host RAM samples and GB-hours per owner, orphans, swap pressure; keywords: memory, ram, swap, slow machine, orphan processes.
- `~/.claude/skills/grind/grind.sh` - ticket state for a grind run: status, frontier, live progress and ETA, set, check, metrics, rechecks of several tickets in the background (`recheck --bg`), a wave's checkpoint and worktrees (`wave`), a ticket's merge into the integration branch (`merge`), each repo's integration tip (`tips`), a question sent to the user by Telegram and stamped (`ask`), the user's fix-round pace (`pace`), a batch the user approved mid-run added to the run (`plan`), tests still asserting text a ticket removed (`stale`); keywords: grind, tickets, progress, eta, stuck, frontier, recheck, background, wave, merge, tip, sha, ask, question, telegram, pace, fix round, stale test, plan, phase 2, origin.
- `~/.claude/skills/grind/status.ts` - fast ticket table, frontier, JSON and ETA of a feature dir (grind.sh calls it); keywords: tickets, status, eta.
- `~/.claude/skills/grind/metrics.ts` - gate metrics per feature: fix rounds, rechecks, flaky lines, waves; keywords: grind metrics, fix rounds, flaky.
- `~/.claude/skills/grind/links.ts` - checks Q: and T: references between DECISIONS.md and QUESTIONS.md records; keywords: links, decisions, questions, references.
- `~/.claude/skills/grind/questions.ts` - QUESTIONS.md by machine (grind.sh calls it): open questions unsent or 12 h stale, an item's text, its `asked` stamp, answered or not, answers naming a prerequisite no ticket cites; keywords: questions, asked, stale, unanswered, prerequisite.
- `~/.claude/skills/grind/stale.ts` - tests and journeys still asserting the text a ticket removed, and whether its targeted set covers them (`grind.sh stale`, `recheck`); keywords: stale test, old text, locale, rename, targeted set.
- `~/.claude/skills/grind/findings.ts` - files a review report (`grind.sh findings`): each bug into its ticket's fix round, each polish into POLISH.md; under the deadline pace, a ticket's stale tests as known bugs in POLISH.md (`grind.sh recheck`); keywords: review, findings, fix round, polish, known bug.
- `~/.claude/skills/grind/polish_routes.ts` - checks that a "-> POLISH N" route finds the POLISH.md item carrying it; keywords: polish, routes.
- `~/.claude/skills/grind/subagents.ts` - pi subagent sessions of a parent with each child's last tool call; keywords: subagents, children, what is it doing.
- `~/.claude/skills/genre/genre.sh` - loads a genre playbook (`show <name>`) and counts its uses; keywords: playbook, genre, usage count.
- `~/.claude/skills/genre/scripts/repos.sh` - one branch operation (merge, status) across a project's repos in throwaway worktrees; keywords: merge, branch sync, multi-repo, release status.
- `~/.claude/skills/genre/scripts/release-diff.sh` - commits, migrations and config changes between two refs per repo; keywords: release, deploy, sql, migrations, changelog.
- `~/.claude/skills/genre/scripts/worktree-audit.sh` - read-only worktree prune audit by size, age and merge state; keywords: worktrees, disk, cleanup, prune.
- `~/.claude/skills/lore/scripts/precedent.ts` - earlier answers to a question from the project's records, and what depends on one; keywords: precedent, earlier answer, decision, reversal.
- `~/.claude/skills/lore/scripts/fold.ts` - folds case and accents for matching (imported, not run); keywords: fold, accents, normalize.
- `~/.claude/skills/warmup/scripts/check-project-docs.mjs` - wrong facts and stale signs in a project's agent docs; keywords: docs check, stale docs, AGENTS.md, critical flows.
- `~/.claude/skills/scout/scripts/check-feature-map.mjs` - checks a verify skill's feature map shape; keywords: feature map, verify skill, journeys.
- `~/.claude/skills/rescout/scripts/weekly.sh` - weekly verify skill pass on each repo's base branch, schedulable with launchd; keywords: weekly, rescout, launchd.
- `~/.claude/skills/diagnosing-bugs/scripts/hitl-loop.template.sh` - template for a reproduction loop where the user performs steps; keywords: human in the loop, repro, manual steps.
- `~/.agents/bin/waitfor.sh` - waits for a pid, a log line or a port instead of a blind sleep; keywords: wait, sleep, poll, timeout, port, log.
- `~/.agents/bin/pause-session.ts` - pauses one agent session's subagents and tests so another session gets the host, and resumes them by itself once that session idles or exits (`pause`, `resume`, `status`); keywords: pause, suspend, sigstop, priority, resources, overloaded, two grinds, resume, night.
- `<lockin repo>/pi/tui.ts` - drives a real pi TUI in kitty with a scripted fake model and takes screenshots; keywords: pi, tui, screenshot, e2e, extension test.
