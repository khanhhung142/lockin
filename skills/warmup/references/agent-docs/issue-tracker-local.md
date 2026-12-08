# Issue tracker: Local Markdown

Issues and specs for this repo live as markdown files in `.scratch/`.

## Conventions

- One feature per directory: `.scratch/<feature-slug>/`
- The spec is `.scratch/<feature-slug>/spec.md`
- Implementation issues are one file per ticket at `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`, never a single combined tickets file; file a new one with `~/.claude/skills/grind/grind.sh new .scratch/<feature-slug> <slug>`, which takes the next free number even when another session files at the same time
- Triage state is recorded as a `Status:` line near the top of each issue file (see `triage-labels.md` for the role strings)
- Comments and conversation history append to the bottom of the file under a `## Comments` heading

## When a skill says "publish to the issue tracker"

Create a new file under `.scratch/<feature-slug>/`.
Create a missing directory with `~/.claude/skills/grind/grind.sh init .scratch/<feature-slug>`, which opts it into Link IDs from its first line.

## When a skill says "fetch the relevant ticket"

Read the file at the referenced path.
The user will normally pass the path or the issue number directly.
