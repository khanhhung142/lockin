# lockin

The vocabulary of lockin's gated agent workflow: what the skills, scripts and hooks record and check.

## Decisions and links

**Decision record**:
One line in a feature's `DECISIONS.md` (a technical decision an agent made) or `QUESTIONS.md` (a business question and the user's answer).
_Avoid_: ledger entry, decision trace

**Link ID**:
A fixed-format reference inside a decision record that a script can follow: `Q:<feature>#<n>` for a question, `T:<feature>#<nn>` for a ticket, a commit sha, or a session id.
_Avoid_: ref, pointer

**Precedent**:
An earlier answer from the user, found by Link ID or search, shown beside a new recommendation; it informs the user and never answers for them.
Precedents never cross a Realm boundary.
_Avoid_: default, prior answer

**Realm**:
A named group of project folders, set in a local config outside the pack, inside which Precedents are shared; a project in no Realm shares with nobody.
_Avoid_: workspace, scope

**Reversal**:
A new answer from the user that contradicts a precedent; it names the question it reverses, and every decision record that relied on the reversed answer is listed for the user to decide on.
_Avoid_: override

## Grind

**Final gate**:
One of grind's ordered end-of-run steps (review and spar, spec coverage, verify, fix wave, full suite, deploy guide, journeys, replay), recorded with an artifact or `skip: <reason>`; `finish` refuses while one is missing or out of order.
_Avoid_: final step

**Event log**:
The append-only record of every grind state command (each command but the read-only ones: set, tick, recheck, reviewed, new, evidence, finish, reread, gate), including refusals, kept beside the wave-review ledger outside the feature dir.
_Avoid_: audit log, trace

**Board**:
The pi widget, at most 6 lines, showing every running subagent (foreground or background) and, while a grind runs, its progress and the ticket each subagent works on.
_Avoid_: graph view, dashboard
