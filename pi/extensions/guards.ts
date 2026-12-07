/**
 * Guards - the same shell guards Claude Code and Cursor run, from the shared scripts in ~/.agents/hooks.
 *
 * - test_guard.py: blocks whole-suite test runs (`go test ./...`, bare Playwright/e2e, `make test`) unless prefixed FULL=1,
 *   and one command that starts several FULL=1 suites side by side.
 * - mr_guard.py: blocks MRs into main/master and direct pushes to main/master, unless the repo set `git config lockin.land merge`.
 * - worktree_guard.py: blocks `git -C <repo> worktree add <relative path>`, which lands the worktree inside the repo,
 *   a worktree named by a bare ticket number (`12-usage`, shared with other features), and a Go repo's worktree add below 10 GB free disk
 *   (override `ALLOW_LOW_DISK="<reason>"`, logged to ~/.agents/hooks/overrides.log).
 * - checkout_guard.py: blocks branch switches (`git checkout <branch>`, `git switch`) in a repo's main checkout, and
 *   `git stash` in a repo with more than one worktree.
 * - disk_guard.py: blocks deleting the Go module cache, and the build cache while a Go build or test runs.
 * - phone_guard.py: blocks raw `adb shell input` to a real phone; the project's driver checks the app in front first.
 * - wait_guard.py: blocks a blind `sleep N` of 60 s or more; ~/.agents/bin/waitfor.sh waits for a pid, log line or port instead
 *   (override `ALLOW_SLEEP="<reason>"`, logged to ~/.agents/hooks/overrides.log).
 * Rules live in the Python scripts, not here; a new global guard is one more name in GUARDS.
 */

import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HOOKS = join(homedir(), ".agents", "hooks");
const GUARDS = ["test_guard.py", "mr_guard.py", "worktree_guard.py", "checkout_guard.py", "disk_guard.py", "phone_guard.py", "wait_guard.py"];

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event) => {
		if (event.toolName !== "bash") return undefined;
		const cmd = String(event.input.command ?? "");
		for (const guard of GUARDS) {
			const r = spawnSync("python3", [join(HOOKS, guard), "--check", cmd], { encoding: "utf8", timeout: 15000 });
			if (r.status === 2) return { block: true, reason: (r.stderr ?? "").trim() };
		}
		return undefined;
	});
}
