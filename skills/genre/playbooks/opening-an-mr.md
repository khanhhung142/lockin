# Opening an MR

**You own a reviewable MR for one finished feature. Everything up to the push is yours; the push is the user's call.**
Code playbooks end here, but this playbook opens an MR only when the gate in step 1 passes.
When the forge has no CLI (`gh`, `glab`), use its REST API.

1. **Gate: is the whole feature done?**
   An MR carries one finished feature (or one finished bug fix, refactor or perf change that stands on its own), never a ticket, a phase or a work-in-progress slice of one.
   With a grind run, "done" means every ticket is `done` and the final gates passed.
   Otherwise it means every acceptance criterion of the spec or the request is met and verified on the real surface.
   If the feature is not done, stop here: keep the work as local commits on the feature branch, and report what remains.
   Do not open a draft MR as a substitute.
   A feature that spans several repos is one feature: every touched repo gets its MR only when the whole feature is done, and steps 2-8 run once per repo (`~/.claude/skills/grind/references/multi-repo.md`).
2. **Pick the base: never `main` or `master`.**
   First check how the repo lands: `git config lockin.land` set to `merge` means the user merges directly into the target branch, `main` included, without an MR.
   Then steps 3-5 and 7 still run, step 6 shrinks to the commit list, and step 8 is `git merge --no-ff` into the target and a push, on the user's go.
   Only the user sets that key; when they say a repo lands by direct merge, ask them to run `git config lockin.land merge` in it.
   Otherwise read the repo table in the project `AGENTS.md` first.
   The base is the repo's MR target from that table (for a pattern such as `version/<xx>`, the version the spec names).
   Without a table, it is the branch this feature branched from, when that is not `main`/`master`, or the repo's convention (`dev`, `stage`, `stable` and so on; check `git branch -r` and recent merge commits).
   If the only candidate is `main`/`master`, or two candidates are plausible, ask the user which branch to target.
   The `mr_guard` hook (`~/.agents/hooks/mr_guard.ts`, wired into Claude Code, pi and Cursor) blocks any push to `main`/`master`, any `merge_request.target=main|master`, and `glab mr create --target-branch`/`-b` or `gh pr create --base`/`-B` naming `main`/`master`, unless the repo lands by direct merge.
3. Work in a git worktree off the base branch, holding only this feature.
4. Rebase into small, ordered, landable commits: a failing test before its fix, a subtraction before a reshape.
   Commit messages follow `type(scope): subject`, naming a real symbol when one carries the change, with no agent co-author line.
5. Run the `simplify` skill over the diff, then the targeted tests and lint for the touched paths.
6. Write the MR description to `.scratch/<feature>/MR.md`: a title line `type(scope): subject`, then a one-minute briefing under 40 lines with these `##` headings in order, dropping empty ones: `## Why`, `## What changed`, `## Scope`, `## Tradeoffs` (only rejected alternatives a reviewer would ask about), `## Blast Radius`, `## Verification`.
   Multi-repo: one `MR-<repo>.md` per repo, each with a `## Related MRs` heading that lists the sibling MRs and the merge order (contract providers first).
   Fill Blast Radius from the `splash` skill and Verification with the commands you ran and their output.
7. **Hand the user a review page, then ask for the go.**
   The user checks the work themselves before anything is pushed, so give them a running app and a guide instead of a diff.
   - Launch the whole stack (frontend and backend) from the feature branch with the project's `verify-<app>` skill on its test seed data, detached so it outlives your turn, and health-check every service.
     It runs on the verify stack's own database, never the user's dev database; only the final hand-over starts the dev stack (`make dev`).
   - Write `.scratch/<feature>/REVIEW.html`: one self-contained page in the user's language, readable by someone who never saw the code.
     Top: what was built in two sentences, the local URLs, the seeded test accounts (seed data only, never a real secret), and each repo's branch and commit.
     Body: one section per requirement of the spec or request, each with the steps to try it (clicks, or a copyable command), and the expected result; no screenshots, which the user does not open (`grind.sh gate` refuses a page with an image).
     Bottom: decisions you made alone that the user may want to reverse, open questions, what you did not verify, the items of `.scratch/<feature>/POLISH.md` by number for the user to pick which get built (none is built unpicked), and the command that stops the stack.
     With a grind run, "what you did not verify" starts with every final gate `grind.sh gate <feature-dir>` (`~/.claude/skills/grind/grind.sh`) prints as `skip: <reason>`, each with its reason, then every `skip:` line of `<feature-dir>/evidence/static/static.md` (a scanner missing or failed), and names the gates not recorded yet.
     Update that list whenever a later gate is recorded, so the page the user approves shows every step that was skipped.
   - With a grind run, once the POLISH items the user picked are built, run `grind.sh static <feature-dir>` once more before the push: it rewrites `static.md`, so `metrics.ts --checks` counts the static findings the polish fixed against the first report, and update the page's skip lines from it.
   - Walk every step on the page yourself against the running stack before you send it; a step you could not prove says so.
   - Ask for the go with the REVIEW.html path, the branch, base, commit list and the MR.md path (for multi-repo, all repos in one ask).
     The stack keeps running until the user's go or their stop; then remove it per the Docker rules.
8. On the user's go, push and create the MR in one step: `git push -o merge_request.create -o merge_request.target=<base> -o merge_request.title="<title>" -u origin <branch>`.
   Paste the description from MR.md into the MR page, or have the user do it, since push options do not carry a multi-line body.

Opening an MR does not start a babysit.

**Reply:** either "not done, no MR" with what remains, or branch, base, commits, the MR.md path, and the MR link once pushed.
