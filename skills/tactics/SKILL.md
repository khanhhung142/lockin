---
name: tactics
description: "Shape a plan, feature or decision with the user before anything is built: short numbered rounds of questions, each with a recommended answer, until the core behaviour is confirmed, recording new terms and decisions in the glossary and ADRs. Use in the lockin Tactics phase, for /tactics, or when a task's behaviour, scope or business rules are still open."
---

# Tactics

Ask the user questions until you both agree on what to build.
Track the open decisions as a tree: each decision unlocks the ones that depend on it.

Work in rounds.
Each round, ask every question you can ask now without guessing an answer you have not heard yet, then wait.
A question that depends on another question in the same round waits for the next round.

Keep a round short and plain:

```text
1. <question in one sentence>?
-> <recommended answer>
2. <question>: A / B / C?
-> B, <reason in a few words>; reverses Q:billing#2
   precedent: 2026-01-05 Q:billing#2 ~/<project>/.scratch/billing/QUESTIONS.md:4 - A, keep it simple

Reply "ok" to take every recommendation, or name the numbers to change.
```

- Each question is one numbered line, with the recommendation on the next line after `->`.
- Add one sentence of context only when the question cannot be understood without it.
- No emoji, headings, separators or bold titles per question.
- List options inline only when the choice is between named options.
- Before recommending, search the user's earlier answers: `node ~/.claude/skills/lore/scripts/precedent.ts <two or three distinctive words>`.
  Show each line it prints (at most three) under the recommendation as `precedent: <line>`, and show nothing when it prints nothing.
  A Precedent informs the recommendation and never answers for the user: the question is still asked, even when a Precedent matches it exactly.
- A recommendation that contradicts a Precedent you show ends with `reverses Q:<feature>#<n>` on its `->` line, so "ok" never reverses an earlier answer silently.
- Before the first line you write to a feature's `QUESTIONS.md`, create a missing feature dir with `~/.claude/skills/grind/grind.sh init .scratch/<feature>`, so it is opted into Link IDs and `grind.sh check` checks its Reversals.
- When an answer contradicts a Precedent, it is a Reversal: record it in the feature's `QUESTIONS.md` with `reverses Q:<feature>#<n>`, run `node ~/.claude/skills/lore/scripts/precedent.ts deps Q:<feature>#<n>`, and list every record it prints on the item's `dependents:` line (form in `~/.claude/skills/grind/SKILL.md`, "Reversal").
  Ask about each dependent in the next round, one numbered question each (keep it, or what changes), and write each answer beside its ID.

Each answer can open or close other decisions; recompute what is askable and ask the next round.

Facts are your job, decisions are the user's.
When a question needs a fact from the code, files or tools, send a subagent to find it instead of asking.
Only the questions that depend on that fact wait for it; ask the rest of the round now.

A reading is not a fact.
When you interpret someone else's words (a PM's message, a forwarded request), offer your reading as one option and ask which they meant; never build the next questions on it.
A behaviour you found in docs or code may be switched off in production by config or a flag: say where you read it and ask whether it is live before a question depends on it.

When a new term, a shifted meaning or a hard-to-reverse decision comes up, record it with the `domain-modeling` skill (glossary, ADR) in the same round.

You are done when no decision is left open and nothing is silently assumed.
Do not build anything until the user confirms the shared understanding.

## Shared record

Every task (lockin route, genre playbook, tactics session) keeps one record the user and every agent read.
At the task's first message, run `~/.claude/skills/grind/grind.sh init .scratch/<slug>`.

- `REQUEST.md` holds every message the user sends about the task, unedited, under `## <YYYY-MM-DD>, message <n>` with each line quoted with `>`.
  It is kept by machine (`~/.claude/skills/tactics/scripts/request.ts`): `init`, like any `grind.sh` command naming the dir, starts it with the session's messages so far, and the prompt hooks (Claude Code, pi) append each later one.
  Append by hand only a message missing from its tail.
  Your reading of a message never goes here.
- A task that changes code gets `SYSTEM.md`: only the part of the system the task touches, written by the main agent before the first plan it shows the user (Gate 1 in lockin) or the first subagent it briefs.
  Read fresh code: `git fetch`, then `origin/<base branch>`.
  Its first lines name the commit read, `<repo> <sha>` per repo, and every claim line cites `file:line` at that commit.
- A decision logged before any ticket exists takes the Link ID `T:<feature>#00`.
