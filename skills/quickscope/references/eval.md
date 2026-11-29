# Quickscope eval

Replays a project's confirmed cases through the skill and scores the answers, so a change to the skill is measured, not guessed.
Run it after editing `SKILL.md`, after switching the model that answers questions, or when the user doubts an answer.

## Steps

1. List the cases: `grep -l '^Status: confirmed' <project>/.scratch/quickscope/cases/*.md`.
   Done when you have at least one; with none, say so and stop.
2. For each case, spawn one fresh subagent with: the path `~/.claude/skills/quickscope/SKILL.md`, the project folder, the question text, and "the deployed ref is `<repo>@<sha>`" for each ref in the case.
   Withhold the case file, its expected claims and its traps.
   Note the wall time from spawn to answer.
   Run up to four at once.
3. Score each answer yourself against its case file, claim by claim:
   - **hit**: the paste-ready answer states the expected claim, in any words.
   - **miss**: the answer leaves it out.
   - **wrong**: the answer contradicts it.
   - **trap**: the answer makes a claim listed under Traps.
   A case passes with no wrong and no trap.
4. Write `<project>/.scratch/quickscope/eval-<yyyymmdd>.md`: the skill's commit (`git -C <lockin repo> rev-parse --short HEAD`), then one row per case with hits, misses, wrong, traps and wall time, then one line per failure quoting the answer.
5. Compare with the previous `eval-*.md`; a case that passed before and fails now blocks the skill change until fixed or explained.

## Reply

The table from step 4, the pass count against the previous run, and each failure with its likely cause in the skill.
