# Corpus gate (code that reads what people or agents wrote, or data the build reads)

A matcher, parser or classifier proven only on inputs you made up passes its tests and misses the shapes real input takes.
Each later fix then patches the shapes someone happened to report and breaks others it never saw.
The corpus is the real input: measure on it before you write code and after every change.

## When a ticket gets the corpus gate

The orchestrator marks the ticket `Corpus: required (<the real input>)` in the wave checkpoint (see SKILL.md step 3) when its code decides something from input written outside its tests:

- commands agents ran (a guard, command detection, a scorer over sessions);
- session logs, hook logs, Event logs;
- records people write by hand (DECISIONS.md, QUESTIONS.md, tickets, notes);
- config files the user edits;
- data the build or the app reads (dictionary sources, lesson content, imported tables): a rule that rewrites or classifies it;
- a port of any such code to another language (the old code is the baseline).

Otherwise the ticket is `Corpus: n/a - <reason>`, and the implementer skips this file.

A gated ticket carries this acceptance box, written by `/to-tickets` or added by the orchestrator when it marks the line:

```markdown
- [ ] Corpus: <the real input>, <N> of <M> handled, residual <pattern>: <n>, every verdict that differs from the branch tip listed (`evidence/<NN>/corpus.md`)
```

`grind.sh set done` refuses while it is open, and once ticked without its `residual <pattern>: <n>`.

## The four steps

1. **Collect** before writing code, read-only.
   Commands and messages agents typed: `node ~/.claude/skills/replay/scripts/sessions.ts bash --grep '<regex>' --since 90d --output > <tmp>/corpus.jsonl` (one JSON line per bash call of every pi and Claude Code session, with its session id, cwd, error flag and output).
   Records: copies of every real feature dir that holds the file (`find <projects dir> -path '*/.scratch/*' -name DECISIONS.md`).
   Configs: copies seeded into a temporary `HOME`.
   Write down M and the shapes it holds, most frequent first (through a variable, after a `cd`, piped, chained, in a heredoc, in a loop, quoted).
   For data, inventory every wording the defect takes in it, each with its count (`also written X`, `variant of X`, a raw `X|Y` pair, a bracketed `[X]`), found by searching for the defect, not for the wording the ticket names.
2. **Baseline**: run the branch tip's code over the whole corpus and keep each item's verdict.
3. **Treatment**: run your code over the same corpus.
   Write `evidence/<NN>/corpus.md`: the collect command, M, N handled, each verdict that changed from the baseline with why, and each miss grouped by shape with its count.
   A changed verdict the ticket did not ask for is a regression: fix it, or list it as a question for the human.
   Then count the **residual**: the defect over the whole output (for data, the built asset, not the rule's input; for a matcher, every item of the corpus), with a pattern broader than the rule; it is 0, or each remaining item is listed in `corpus.md` with why it stays.
   Changed verdicts cannot show a match the rule never made; the residual can.
4. **Keep the script** that runs steps 2 and 3 in `evidence/<NN>/`, so a fix round reruns the whole comparison instead of only the case it names.

The corpus and its outputs hold real data: they stay in the feature dir or a temp dir, never in git.
Tests in the repo use synthetic fixtures that copy the corpus's shapes, one case per shape.

## When misses remain

Before adding a parsing rule per missed shape, ask whether the program that wrote the input already knows the fact you are guessing (a session id, a path, a ticket number).
If it does, have it record that fact where it writes (a field in its log line, a registry) and match on that key; a key recorded at the writer replaces every guess.
A shape you leave unhandled goes in `corpus.md` with its count and in a DECISIONS.md line.
