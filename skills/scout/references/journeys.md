# Journeys: scripted regression beside agent verify

A journey is one scripted user path through the real stack, from the first action to the end state a user or caller observes.
It runs the same way every time, so it catches regressions on paths nobody thought to look at.
Agent verify (an agent driving the app by hand with the verify skill) catches what a script cannot judge: new behaviour, how the screen looks, and the paths nobody scripted.
A project uses both, and each owns a different job, so they never fight over the same check.
This file is the one place the rules live; every skill and agent that runs or edits journeys points here.

## Who owns what

| Check | Owner |
| --- | --- |
| Behaviour that shipped and must keep working (the steps and the end state) | the journey |
| New or changed behaviour that has no journey yet | agent verify, then a journey in the same ticket |
| How it looks: layout, pixels, wording, themes, viewports | agent verify |
| Edge cases, error branches, every enum value | unit, integration and mocked e2e tests, not journeys |
| Exploring around a change for what nobody listed | agent verify |

Agent verify never drives by hand what a green journey already proves: it cites the journey run as evidence and spends its time on what the table gives it.
Inside a grind run no journey has run yet when agent verify drives (see "When journeys run"), so it drives every path itself.
It still looks at the screens a journey passes through when the change touches how they look.

## What gets a journey

- The main path of each sub-feature in the feature map.
- Every path that moves money, grants or checks permissions, signs in, or can lose data.
- Every defect agent verify found on one of the paths above, once fixed: the assertion that would have caught it (see "When they disagree").

A journey asserts the observable end state (what the user sees, what the caller gets back, the stored side effect read through the product) and nothing about how the code got there.

## Where journeys live

- In the repo that owns the surface the journey starts from (the UI repo for a screen, the server repo for an API or gateway call), under `journeys/`, one file per journey, named `<feature>-<journey>`, where `<feature>` is the feature file's name in the map.
  Versioned beside the code, so every worktree has its own copy, a merge treats it like code, and an MR shows behaviour changes as a journey diff.
- The journeys of a feature are every `<repo>/journeys/<feature>-*` file across the project's repos, so a journey a ticket adds counts from its merge on.
  The feature file names them in its Driving section, right after `Preconditions:`: `Journeys: <path>, <path>`, paths from the project folder (from the repo root in a single-repo project), or `Journeys: none - <reason>`; docs sync and rescout add the ones a run created.
  `check-feature-map.mjs` refuses a feature file without that line, an entry that is not a file, or a `none` without a reason.
- Written with that repo's own test tools, with its own config, separate from mocked tests: retries 0, base URLs from the verify skill's environment.
- The verify skill ships the runner, `<project>/.agents/skills/verify-<app>/scripts/journeys.sh <path>...`, paths as the map writes them.
  It always launches a slot and database of its own, never reuses a running instance, runs each journey from the checkout `VERIFY_<REPO>_DIR` names (the main checkout by default), sets `JOURNEY_RUN_ID`, cleans up, and exits non-zero on any red.
  `FULL=1 journeys.sh` with no path runs every journey; without `FULL=1`, the runner refuses a call that names no journey file before it launches anything (it sees what `$F` expands to; the `test-guard` hook only stops two `FULL=1` suites side by side).

## When journeys run

A grind run proves them all once, at its end, as a normal final gate (step 7), without asking: the full set takes minutes.
Inside the run:

- an implementer runs the journeys its unit adds or changes, once, after its change, and any other journey that proves its unit;
- the merge recheck, spar and the final verify run none;
- a red journey found at the end is handled as "When they disagree" says.

## Writing a journey that stays green for the right reason

- Find elements the way a user does: ARIA role and accessible name, label text, route paths; never CSS classes, DOM position or coordinates.
- Make your own data with names unique to the run (`j-<journey>-<JOURNEY_RUN_ID>`), and assert only on rows you made: never on a global count, an order you did not create, or a seed row another journey may change.
- Wait for observable state (a heading, a row, a response), never a fixed sleep; a wait has a timeout that fails with what was missing.
- One journey, one path: a journey that needs another to run first is two halves of one journey.
- Journeys and agent verify never share an instance: a journey's data would show up in the agent's screenshots, and the agent's clicks would change what the journey asserts.

## Flaky journeys

A journey that fails once and passes on a rerun is a defect, not noise, and is never skipped quietly.
It gets one line in the feature dir's `FLAKY.md` and a `needs-triage` ticket with the cause found so far.
Quarantine it (the test tool's skip, with the ticket number in the reason) only when the cause is outside the work at hand; every report that runs all journeys lists the quarantined ones.

## When they disagree

The journey and the agent look at the same path and say different things.
The journey is the record of what the product promises, and a disagreement is resolved in code or in a ticket, never by editing whichever side is inconvenient.

- **Journey red, agent says the path works.**
  The journey wins until a ticket says otherwise.
  Either the code regressed (fix the code), or the behaviour changed on purpose: then the ticket that changed it updates the journey in the same commit, and its acceptance names the old and new behaviour.
  Never edit a journey to turn it green without that ticket line, and never skip a red journey to pass a gate.
- **Journey green, agent finds a defect on that path.**
  The journey has a gap.
  The fix first adds the assertion that catches the defect to the journey and shows it red on the old code, then fixes the code; the defect cannot come back silently.
- **Agent finds a defect on a path with no journey.**
  The fix adds a journey when the path is one "What gets a journey" lists; otherwise the fix ships with the repo's usual tests.

## When two changes touch the same journey

- Two tickets that change the behaviour one journey asserts are two builds on one assumption, so they never run side by side: one waits until the other has merged.
- A merge conflict in a journey is resolved by behaviour, not by side: the merged journey asserts both intended changes, and whoever resolves it runs that journey on the merged branch.
- A ticket edits only the journeys whose behaviour it changes.
  A journey a ticket's change turns red without meaning to is a regression: the run's final journeys find it, and a fix ticket fixes the code.
- A ticket whose intended change turns red a journey in another repo cannot edit that repo: the journey's update is a ticket in the owning repo, blocked by the change.
  Until that ticket merges, the journey is expected red: it is named in the changing ticket's report, and nothing else may be red.

## A project without journeys yet

When the verify skill has no `scripts/journeys.sh`, or `check-feature-map.mjs` exits 3 (no feature file names journeys), every journey step in these skills is skipped and the report says so; tickets carry no journey boxes.
A project adopts journeys for the whole map at once with `/scout` step 3b: the map's `Journeys:` lines land only once the journey files are on the base branches.
