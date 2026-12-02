# Spec-coverage reconciliation

A final gate, run once after every ticket is `done`, beside code-review and before the fix wave and the full suite (SKILL.md step 5). It catches the failure the per-ticket checks structurally cannot: a requirement that was dropped between spec and tickets, or never ticketed at all.

## How

Dispatch a fresh `subagent_type: spec-auditor` (it must not be an implementer that already "knows" what it built). The agent definition carries the task and the return table; give it only pointers:

- the spec path, and the source PRD / mocks / ADRs the spec references;
- the list of ticket files and their `done` commits;
- the integration branch name, and in a multi-repo project every touched repo path.

It returns a table of requirement -> satisfied-by (ticket + `file:line`) | **NOT FOUND**, adversarial about NOT FOUND, plus every gap.

## Then

- Any `NOT FOUND` goes into the step 5.4 fix wave; what is left after it is reported, not refiled.
