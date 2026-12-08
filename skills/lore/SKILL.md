---
name: lore
description: "Use for 'why does X work this way', 'why did we pick Y', design rationale, regressions, postmortems, or data-backed thresholds. Returns a cited read on decisions and tradeoffs from the record (commits, MRs, ADRs, decision logs), not from reading the code. For what the code does at runtime, read the code or use Explore instead."
disable-model-invocation: true
---

# Lore

Answer from the record, not the code.
Read the commits that introduced the target and each later change to it, then the other records if the trail is thin.
Cite what the authors wrote, mark your own inferences as inferences, and say what the record does not answer.

## Where the record lives

Search in this order and stop when the answer is cited:

1. Git history of the target: `git log --follow -p -- <file>`, `git log -S '<symbol>' --oneline`, `git blame -w -C <file>` on the lines in question, and the full message of each commit found.
2. MR discussions: when the forge has no CLI here, take the MR id from merge commits (`git log --merges --grep '<symbol or branch>'`) and say the discussion was not read when you cannot open it.
3. Decision logs: `.scratch/<feature>/DECISIONS.md`, `.scratch/<feature>/` specs and tickets, ADRs (`docs/adr/`), the glossary or context file, project wikis, and the repo's own `docs/`.
4. Product docs: PRDs and technical docs through whatever docs tool the workspace has (an MCP server, a wiki export) when the question is about behaviour users see.
5. Past agent sessions: the `session_search` tool in pi, or grep `~/.claude/projects/<path>/*.jsonl`, when the decision was made with an agent.

## Precedents

`node ~/.claude/skills/lore/scripts/precedent.ts <terms>` prints at most three earlier records containing every term as a whole word (case and accents ignored, `d` for the Vietnamese d with stroke too), as `<date> <Link ID> <file:line> - <answer line>`.
The user's answered questions come first, newest first; agent decisions fill the places left, newest first.
A record's date is its answer's own (`-> <date>:` or `Answer (<date>):`) or its section heading's; an undated record shows no date and sorts after the dated ones.
When several answers are batched under one item, each goes to the question whose number it names (`Answer (2026-12-07): 7 A, ...`).
It reads every `.scratch/<feature>/QUESTIONS.md` and `DECISIONS.md` as plain text, so feature dirs from before Link IDs count too, and never reads `.worktrees` copies.
`precedent.ts deps Q:<feature>#<n>` prints one tab-separated line per record citing that question (`cites`) or reversing it (`reverses`), with the record's Link ID or file:line; a question it cannot find is reported on stderr as a dangling link.
When projects of one Realm share a feature name, the ID means the current project's question; a citation that cannot tell which project's question it means, or an ID only other projects hold in several copies, is listed and reported on stderr as ambiguous, never dropped.
Both print nothing and exit 0 when nothing matches.

To answer why something was reversed or undone, find the question behind it (`precedent.ts <terms>`, or the `Q:` ID a record cites) and run `precedent.ts deps` on it.
Each `reverses` line is a Reversal: open its QUESTIONS.md item for the new answer, its date and its `dependents:` line, which records the user's call on each record that relied on the old answer.
The `cites` lines are the records built on the old answer; read the ones marked as changing to see what the reversal undid.
`grind.sh check` uses the same `deps` list to fail a Reversal that omits a dependent.

The search stays inside the current project's Realm.
The current project is the git toplevel of the working directory, or the working directory outside git (a `.worktrees` copy counts as the project above it); a parent folder's `.scratch` is never searched unless that folder is a project in the same Realm.
Realms live in `~/.agents/lockin/realms.json`, outside the pack, as `{"<realm>": ["<folder>", ...]}` (for example `{"employer": ["~/work"], "personal": ["~/code"]}`); a project belongs to the Realm of the deepest folder containing it.
A relative folder is read from the config's own folder, folders compare by their real path on disk (so another letter case is the same folder), and a Realm folder inside a git repo decides the Realm of what it holds.
A project in no Realm, or a machine with no config, sees only its own records.
In a multi-repo project (a project folder holding `.scratch`, each repo its own git repo) with no Realm config, run the search from the project folder, or add a Realm that covers it: from inside one repo it sees only that repo's records.

`tactics`, grind and `genre` run the search before recommending an answer to a business question and show its lines under the recommendation.
A Precedent informs the user and never answers for them: the question is still asked.

## Reply

- **Answer**: the reason, in two or three sentences.
- **Evidence**: each claim with its source (commit SHA and subject, file and line of a doc, MR id), quoted where short.
- **Inferences**: what you concluded without a written source, marked as such.
- **Not in the record**: what remains unanswered, and who or what could answer it.
