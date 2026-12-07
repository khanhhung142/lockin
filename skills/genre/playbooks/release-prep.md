# Release prep

**You own everything the user needs to deploy a version: one SQL block, the config and secret changes, the services to rebuild, and the release notes.**
The deploy itself, the migration run and any announcement are the user's.

1. Find the range: the version or environment branch against what runs there now (`git log origin/<deployed>..origin/<release>`), per repo in the project's repo table.
   Ask which commit runs on the environment when nothing on disk says so; never infer it from branch state alone.
   Start with `~/.claude/skills/genre/scripts/repos.sh status --base origin/<deployed> <release> [repo...]`: per repo, how far the release branch is ahead, the open MRs into it, and the recent `feature/*` branches with commits it lacks.
   Work in an open MR or a feature branch is not in the release yet: name it in the reply and ask whether it ships, rather than reading two equal branches as an empty release.
   `~/.claude/skills/genre/scripts/release-diff.sh --sql .scratch/release-<version>.sql origin/<deployed> origin/<release> [repo...]` lists per repo the commits, the migrations added in apply order, migrations edited in place, and the config template diff; build steps 2, 4 and 6 on its output.
2. Collect schema changes into one copy-paste SQL block in the reply, in apply order, one section per database, and keep the `--sql` file as the one file to run.
   Plain `ALTER TABLE` and `CREATE TABLE`; no `ALGORITHM` or `LOCK` clause unless the server version is checked and supports it for that exact change.
   Make each statement safe to rerun where the engine allows it (`IF NOT EXISTS`, guarded `ALTER`).
3. Backfill only when the environment already holds rows the new code reads wrongly.
   A needed backfill ships as an idempotent `/backfill` endpoint behind a secret key, dry-run first on a copy with before and after counts, never as a hand-run script.
4. Diff config and secrets between the range ends: new keys, renamed keys, removed keys, per service and environment.
   For each new secret, say how to generate it (for example `openssl rand -hex 32`) and where it goes.
5. List the images to rebuild and the services to restart, in order; skip CI instructions, the user knows the pipeline.
6. Write the release notes from the merged changes, grouped by what users see, in English unless the user names another language, using the project's template when one exists.
   Business wording, no file names or internals.
7. After the user deploys, smoke-test the environment through its real surface (the project's verify skill or curl against it) and report VERIFIED or not.

**Reply:** the SQL block, the config and secret table, the rebuild and restart order, the release notes, and what is still unverified.
