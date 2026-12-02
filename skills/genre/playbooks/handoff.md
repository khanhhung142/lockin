# Handoff

**You own a clean stop and a prompt a cold-start agent can resume from.**
This runs when the user asks to stop, to move to a new session, or for a prompt to give another agent.
"Keep going", "going to bed, keep going", or "don't stop" mean do not pause.

1. Stop at a safe boundary: finish the current atomic step or back out of it, start nothing new, and stop any background subagents.
2. Take no irreversible action to hand off: no push and no MR unless one was already out.
3. Make the work durable.
   Commit uncommitted edits as one `wip:` commit on the current branch; if the tree is broken, say so in one line of the commit body.
   For a grind run, set each in-flight ticket's `Status:` line to match reality so `/grind` resumes it cleanly.
4. Write the handoff prompt in the reply, not to a file, unless the user asks for a file.
   It stands alone: the goal, what is done and verified, current state (repo, branch, worktree, running containers), the next steps, decisions already made with the user, key file paths to read, gotchas, and how to check the work is done.
   Point at existing `.scratch/<feature>/` files (`DECISIONS.md`, tickets, `trail.md`) instead of copying them.
   Name the model or agent it is for when the user named one.
5. When the user asked to stop rather than for a prompt, also save the same text as `.scratch/<feature>/RESUME.md`, so `session-pickup` finds it.
6. Leave no code-tier containers running; shared-infra stays up.

**Reply:** the handoff prompt in one fenced block ready to paste, then the commits made and whether the tree is clean.
