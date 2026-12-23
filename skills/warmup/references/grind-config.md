# Grind config per project

Three files fit a grind run to the project; `/warmup` writes them and `/rescout` keeps them true.

- `.agents/critical-paths`: `grind.sh tier` calls a run `critical` (wave reviews, spar, the multi-seat final review) when its diff touches one of these globs, and `standard` otherwise; with no file every run is critical and pays every check.
- `.agents/suite-budgets`: `grind.sh suite` times each final suite step against its line and files an overrun in POLISH.md; with no line a step runs untimed.
- `.agents/checks`: `grind.sh recheck` refuses a ticket's `tests.sh` that lacks the typecheck or lint command of a glob its diff touches; with no file nothing is required.

All three live in the grind home, the checkout a run's ledgers sit in (`.scratch/.wave-review/`): the project folder of a multi-repo project, the repo itself in a single-repo project, each repo that ran grind in a folder of unrelated repos.
`grind.sh budgets <project>` prints each home's path.
In a repo home, treat the files as the repo already treats `.agents/`: committed on the warmup branch beside a tracked verify skill, otherwise left untracked like `.scratch/`.

`check-project-docs.mjs` warns when a home that ran grind lacks one of them, when a glob matches no tracked file, and when a measured suite step has no budget line.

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

## checks

1. Read each repo's typecheck and lint commands from the repo itself: its `AGENTS.md` first, then what its CI runs (`.gitlab-ci.yml`, `.github/workflows/`), `package.json` scripts, the `Makefile`, `.golangci.yml`.
   Never guess a command: a repo that runs no typecheck or lint today gets no line, and a comment says so.
2. One line per glob and command, `<glob> <command>`: the glob as in `critical-paths` (`<repo>/<path>` in a multi-repo home, `*` matching across `/`), the command exactly as an implementer runs it from that repo's root, every prefix it needs kept.
   A repo-wide command takes the repo's source globs (`api/*.go go vet ./...`; `web/*.ts pnpm typecheck` and `web/*.tsx pnpm typecheck`); a command that covers one module takes that module's path (`feature/dict/*.kt ./x check dict`).
   A glob names only files its command checks: a doc linter that reads `agents/*.md` gets that glob, not `*.md`, and a module check gets its code files, not the module's README; a Go build compiles no `_test.go` file, so a test-only diff asks for one cheap needless build.
   A lint the repo scopes to the packages a change touches (`golangci-lint run ./internal/<pkg>/...`) gets no line, and a comment says so: recheck compares whole lines, and implementers lint several packages in one line.
   A `#` comment above each group names the repo and where its commands came from; comments are whole lines, since a command may hold a `#`.
3. Run each command once on the base branch: one that is red there gets fixed with the repo's owner first, or every ticket touching its glob starts red.
4. Stale means a command the repo no longer runs (its `AGENTS.md` or CI changed it) or a glob matching no tracked file; fix both in the same pass.
