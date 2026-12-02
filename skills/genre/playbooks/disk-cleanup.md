# Disk cleanup

**You own the disk you free and every byte of work and cache you keep.**
This is the one playbook that deletes user state with no code review to catch a slip, so the gates below are the review.
It runs for "check disk", "free up space", a full disk blocking a build, and worktree pruning.

1. Inventory the whole volume, not just `~`.
   Record `df -h /` and `docker system df`, then size the big buckets in the background: `~/Library` (Caches, Application Support, Containers), the Docker VM disk, worktrees, `node_modules`, package-manager caches, and `.scratch` or log directories.
   When `df` used and the `du` total disagree by more than 10%, explain the gap before deleting anything: APFS snapshots (`tmutil listlocalsnapshots /`), Preboot or VM volumes, and the Docker VM disk that does not shrink without `fstrim`.
2. Compare with the last run.
   Diff against the newest `~/.agents/disk/<date>.txt` and name what grew since then, because "where did the space go" is half of every ask.
   Save this run's inventory as `~/.agents/disk/<YYYY-MM-DD>.txt`.
3. Never delete the keep-list: the "Disk Cleanup" section of `~/AGENTS.md` (the Go build and module caches, every shared-infra or infra-tier container, image and volume).
   The `disk_guard` hook blocks the Go cache deletions; do not route around it.
4. Audit worktrees per repo with `~/.claude/skills/genre/scripts/worktree-audit.sh [-b <base-ref>] [repo-path]`, in the background since the transcript scan is slow.
   Pass `-b origin/<branch>` when MRs target a branch other than `origin/HEAD` (for example `origin/stable`).
   The script reads paths from `git worktree list`, never hand-typed paths, and classifies each worktree by size, age, merge state, uncommitted work, remote branch, and the newest agent session that touched it.
   Treat its bucket as advice, not permission: ask the user which sessions are still active, and the active set wins.
   For every `verify-recent-chat` row, or any you doubt, have `sonnet` subagents read the matching transcripts and report whether that session is ongoing and which worktrees it touches; an active session's subagents use sibling worktrees whose names never appear in its main thread.
5. Show the plan as one table, bucket by bucket (path, size, what it is, safe to delete or not), and get the user's choice per bucket.
   `wip:N` worktrees mean N tracked uncommitted edits: show the diff, since that work is gone once removed.
   `scratch:N` is untracked files: name them.
6. Delete the chosen buckets.
   Worktrees: `git worktree remove --force <path>` per path, `rm -rf` the dir if ignored build artifacts keep it alive, then `git worktree prune`; branch refs survive.
   Docker per `~/shared-infra/DOCKER_RULES.md`: code-tier containers, images and build cache (`docker ps -a --filter label=tier=code`, `docker builder prune`), then list dangling or unlabeled volumes for the user.
   Other caches the user approved: pnpm, yarn, npm, brew, app caches under `~/Library/Caches`, `node_modules` in pruned trees.
7. Confirm with `df -h /`, `docker system df`, and a fresh `git worktree list`.

**Reply:** `df -h /` before and after with space reclaimed, what grew since the last run, each bucket deleted or kept with a one-line reason.
