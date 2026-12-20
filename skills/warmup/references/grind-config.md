# Grind config per project

Two files size a grind run to the project; `/warmup` writes them and `/rescout` keeps them true.

- `.agents/critical-paths`: `grind.sh tier` calls a run `critical` (wave reviews, spar, the multi-seat final review) when its diff touches one of these globs, and `standard` otherwise; with no file every run is critical and pays every check.
- `.agents/suite-budgets`: `grind.sh suite` times each final suite step against its line and files an overrun in POLISH.md; with no line a step runs untimed.

Both live in the grind home, the checkout a run's ledgers sit in (`.scratch/.wave-review/`): the project folder of a multi-repo project, the repo itself in a single-repo project, each repo that ran grind in a folder of unrelated repos.
`grind.sh budgets <project>` prints each home's path.
In a repo home, treat the files as the repo already treats `.agents/`: committed on the warmup branch beside a tracked verify skill, otherwise left untracked like `.scratch/`.

`check-project-docs.mjs` warns when a home that ran grind lacks either file, when a glob matches no tracked file, and when a measured suite step has no budget line.

## critical-paths

1. Read the `## Critical flows` section of the project `AGENTS.md`.
   Only the user adds or drops a flow there.
2. No section, or one that says the flows are not decided: ask the user one business question and never guess the answer:
   "Which flows move money or data that cannot be rebuilt (payments, balances, billing, records nothing can re-derive, deletes)?"
   Offer the candidates the code suggests, each with its paths, and a recommendation.
   Write their answer into the section first, then the globs.
   While the question waits, write no file: a missing file keeps every run critical, the safe side.
   An answer of "none" is a file holding only a comment that cites it.
3. Map each flow to the code that carries it, read from the code, not from names: the writer, its tables' migrations, the jobs that move, archive or drop its data.
   One glob per line, `<repo>/<path>` in a multi-repo home and `<path>` in a repo home, `*` matching across `/` (bash `[[ == ]]`); a `#` comment above each group names its flow and where the list came from.
   `new <glob>` lines add paths whose new files count as new screens.
4. Stale means a glob matching no tracked file (the code moved: find where it went) or a flow in the section with no glob yet; fix both in the same pass.

## suite-budgets

1. Run `~/.claude/skills/grind/grind.sh budgets <project>`; it is read-only.
   Per home it prints the file's lines as they are, then one line `<repo> <step> <minutes>` per measured step the file lacks (the median green run plus 25%, whole minutes), then comments: `# measured` beside a step the file already budgets, `# unmapped` for a hand-built runner's step, which names no repo.
2. Add the new lines as printed.
   Never lower or raise an existing line to match a measurement: a budget below the measured time is the user's target for cutting tests.
3. An `# unmapped` step gets a line only when its runner script in the same `evidence/suite/` names the repo and the command; that is a technical mapping, logged with the pass's other decisions.
4. Nothing measured means no line: write the file with its format comment alone (`# <repo> <step> <minutes>; grind.sh budgets proposes lines once grind.sh suite measured a step`), and the check warns again once a step is measured.
