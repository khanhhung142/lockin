# Branch sync

**You own every branch you move and the proof that each one holds exactly what the user asked for.**
This covers merging one branch into others, syncing environment branches (dev, stage, version, main), hotfix branches, cherry-picks and backports, across one or several repos.
Every push needs the user's go.

1. `git fetch` every repo involved, and work only from `origin/<branch>`; the local checkout of a shared branch is stale or dirty until proven otherwise.
   `~/.claude/skills/genre/scripts/repos.sh status [--base <ref>] <target> [repo...]` shows per repo what the target holds against its base, the open MRs into it and the recent `feature/*` branches with commits it lacks; put those in the plan as moves or as known gaps.
2. Write the plan as one table and confirm it with the user before moving anything: repo, source, target, method (merge, cherry-pick, new branch from), and the base a new branch starts from.
   A new branch, a hotfix included, starts from the branch that runs where the fix goes (usually `origin/main` for prod), never from the current checkout.
3. Do each move in a worktree off the target.
   A plain merge of one branch into another, in one repo or several: `~/.claude/skills/genre/scripts/repos.sh merge <src> <dst> [repo...]` does the fetch, the throwaway worktree, the conflict report and the local `<dst>` update, and leaves no worktree behind.
   Cherry-pick or backport: dry-run the picks first and sort the commits into clean picks and ones that need a hand port.
   A hotfix carries only the bug fix; list every commit and show that none brings a feature or business change.
4. Resolve conflicts with the `resolving-merge-conflicts` skill.
5. Make each result build: `go mod tidy` and the shared-library version or tag check for Go repos, the lockfile for JS, then the targeted tests of the touched paths.
6. Before a push to a production branch, scan the diff for leaked keys and secrets.
7. Show the user, per repo, `git log --oneline origin/<target>..<result>` and the diff stat, then push on their go (after `repos.sh merge`, rerun it with `--push`).
   A merge into a protected branch goes through an MR unless the repo lands by direct merge (`git config lockin.land` is `merge`).
   When CI needs a trigger and there is nothing to change, an empty commit (`git commit --allow-empty`) does it.
8. Read each target back after the push: `git log -1 origin/<target>` matches what you showed.

**Reply:** the table from step 2 with the final commit per target, the checks run, and anything left unsynced with the reason.
