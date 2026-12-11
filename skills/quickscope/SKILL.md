---
name: quickscope
description: "Answers a question about how a feature behaves (an edge case, 'what happens when', 'will it', 'is this a bug') from the code that is actually deployed, fast, cited, with a paste-ready reply for whoever asked. Use for /quickscope, or a feature question pasted or forwarded from a colleague."
---

# Quickscope

One question, one precise answer, in minutes.
The answer describes the code the asker actually runs, every claim carries its evidence level, and the reply can be pasted back to them as is.

## Steps

1. **Pin the ref.**
   Decide which environment the asker sees: a forwarded colleague message means prod unless it says otherwise; "will it", "after the release" means the current release branch.
   Map the environment to a branch from the project `AGENTS.md` (branch rules), run `git fetch -q origin` in each repo involved, and note `origin/<branch>` with its short SHA.
   Read at that ref without checking out: `git grep -n '<pattern>' origin/<branch> -- <path>` and `git show origin/<branch>:<file>`.
   Then run `git diff --stat origin/<deployed> origin/<release> -- <paths you read>`; when the release branch changes the behaviour in question, the answer says so ("on prod today X; v1.3 changes it to Y").
   Done when every repo you read has one named ref and SHA.
2. **Turn each question into a scenario with a checkable outcome.**
   Restate it as "when `<trigger>`, does `<observable result>` happen?", using the terms in the project glossary and the labels the asker sees in the UI.
   When the asker states their own model ("so X gets disabled, right?"), split it into its separate claims; each claim gets its own verdict.
3. **Trace each scenario to the decision.**
   Start from what the asker touches (UI label, API field, header) and follow the call to the code that decides the outcome, citing `file:line` at the pinned ref.
   Before calling a scenario answered, settle each edge that applies:
   - **Threshold**: the exact number, what counts toward it, and what resets it.
   - **Scope**: per what (key, provider, target, tenant, server instance), and whether state lives in memory or the database.
   - **Timing**: when it takes effect, and when and how it recovers.
   - **Failure path**: what the asker sees when a dependency errors or times out.
   - **Config**: the code default against the deployed config (config templates, env); say which one you could not see.
   A negative claim ("never", "only", "just at startup", "no retry") needs proof of absence: the search that finds every writer or caller of the state in question, quoted with its command; an unproven negative is **inferred**.
   Done when every claim from step 2 has a citation or is marked inferred.
4. **Raise the evidence where the answer hinges on it.**
   Levels, weakest to strongest: **inferred** (reasoning, external behaviour you did not test) < **code** (cited line) < **test** (an existing test that pins the scenario, run with a targeted command) < **live** (driven on the real stack with the project's `verify-<app>` skill at the pinned ref).
   Grep the test files for the scenario first; a passing targeted test is the cheapest upgrade from code.
   Go live only when the asker's decision depends on runtime data, timing or config, or when the question is a bug report; a bug report follows the `bug-fix` playbook from its first line (it asks the hotfix question of a critical flow before reproducing) after the behaviour answers are written.
   Behaviour of an outside system (a provider's API) stays **inferred** unless you checked its docs or called it; say which.
5. **Cross-check before replying.**
   Spawn one fresh subagent (model `opus`) with only the pinned refs, the repo roots and your claim list (each claim with its citation), not your reasoning.
   Its brief: "Try to refute each claim from the code at the given ref. For each, return confirmed, wrong (with the citation that shows it) or unproven. Search for writers, callers and config overrides the citation may have missed."
   Open every citation it returns for a claim it disputes; fix wrong claims, downgrade unproven ones to **inferred**, and list what changed under Evidence.
   Done when every claim in the paste-ready answer is confirmed or worded as inferred.
6. **Reply** in the shape below.
7. **Record the case** in `<project>/.scratch/quickscope/cases/` with `Status: unconfirmed`, in the shape of `references/case-format.md`: the question, the pinned SHAs, and each claim with its citation and level.
   When the user later confirms the answer, set `Status: confirmed`; when they correct it, fix the claim, add the wrong one under Traps, and confirm.

To measure the skill itself against the confirmed cases, run `references/eval.md`.

## Speed

Work inline with parallel tool calls and `git grep`/`rg` over whole-file reads.
Fan out `source-reader` subagents (pointing them at the pinned ref) only when the question spans three or more independent subsystems.
Follow-up questions reuse the pinned ref and what you already read.

## Reply

1. **Paste-ready answer**, in the asker's language (English for an English message), for a reader who never sees code:
   - The first line is the verdict: yes, no, or "partly" with the condition.
   - When their model is off, a table `You assumed | What actually happens`, one row per claim.
   - UI labels and glossary terms, numbers with units, no file paths or function names.
   - Anything inferred is worded as such ("probably", "not tested").
2. **Evidence**, for the user: `repo@ref (sha)`, then each claim with its `file:line` and level.
3. **Found along the way**: bugs or risks the trace exposed, each with a one-line proposed fix and an offer to file a ticket; leave the code unchanged.
4. **Not checked**: what would raise the weakest claim, in one line.
