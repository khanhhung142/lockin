/**
 * Guards - the same shell guards Claude Code and Cursor run, from the shared scripts in ~/.agents/hooks, loaded into
 * pi's own process: each guard's `check(command)` returns the message its `--check` mode prints, or null to allow.
 *
 * - test_guard.ts: blocks whole-suite test runs (`go test ./...`, bare Playwright/e2e, `make test`) unless prefixed FULL=1,
 *   and one command that starts several FULL=1 suites side by side.
 * - mr_guard.ts: blocks MRs into main/master and direct pushes to main/master, unless the repo set `git config lockin.land merge`.
 * - worktree_guard.ts: blocks `git -C <repo> worktree add <relative path>`, which lands the worktree inside the repo,
 *   a worktree named by a bare ticket number (`12-usage`, shared with other features), and a Go repo's worktree add below 10 GB free disk
 *   (override `ALLOW_LOW_DISK="<reason>"`, logged to ~/.agents/hooks/overrides.log).
 * - checkout_guard.ts: blocks branch switches (`git checkout <branch>`, `git switch`) in a repo's main checkout, and
 *   `git stash` in a repo with more than one worktree.
 * - disk_guard.ts: blocks deleting the Go module cache, and the build cache while a Go build or test runs.
 * - phone_guard.ts: blocks raw `adb shell input` to a real phone; the project's driver checks the app in front first.
 * - wait_guard.ts: blocks waits with no end: a blind `sleep N` of 60 s or more, a curl or grpcurl with no max time while
 *   `kill -STOP` holds a process, a `while`/`until` sleep loop or heredoc `while True` poll with no deadline;
 *   ~/.agents/bin/waitfor.sh waits for a pid, log line or port instead
 *   (override, except for `kill -STOP`: `ALLOW_SLEEP="<reason>"`, logged to ~/.agents/hooks/overrides.log).
 * Rules live in the hook scripts, not here; the guard list is `GUARDS` in hooks/overrides.ts, which install.sh wires too.
 * A guard edited on disk takes effect after `/reload` (or in the next pi process), which imports the guards again.
 * Test: `node --test` in this directory.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HOOKS = join(homedir(), ".agents", "hooks");

type Check = (cmd: string) => string | null;

export default async function (pi: ExtensionAPI) {
	const checks: Check[] = [];
	let guards: string[] = [];
	try {
		guards = ((await import(join(HOOKS, "overrides.ts"))) as { GUARDS: string[] }).GUARDS;
	} catch {} // no overrides.ts, no guard: every guard imports it
	for (const g of guards) {
		try {
			checks.push(((await import(join(HOOKS, `${g}.ts`))) as { check: Check }).check);
		} catch {} // a guard that is not installed or does not load is skipped, as its failed process was
	}
	pi.on("tool_call", async (event) => {
		if (event.toolName !== "bash") return undefined;
		const cmd = String(event.input.command ?? "");
		for (const check of checks) {
			let msg: string | null = null;
			try {
				msg = check(cmd);
			} catch {} // fail open, as a guard process that crashed did: a guard bug must never block the agent's shell
			if (msg) return { block: true, reason: msg.trim() };
		}
		return undefined;
	});
}
