// Stub-harness test for index.ts: a fake ExtensionAPI and a temp HOME whose ~/.agents/hooks links this repo's hooks, as install.sh does.
// Run: node --test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const here = path.dirname(new URL(import.meta.url).pathname);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "guards-home-"));
const hooks = path.resolve(here, "../../../hooks");
fs.mkdirSync(path.join(home, ".agents", "hooks"), { recursive: true }); // a real dir, so the guards' logs stay out of the repo
for (const f of fs.readdirSync(hooks)) fs.symlinkSync(path.join(hooks, f), path.join(home, ".agents", "hooks", f));
process.env.HOME = home; // read when index.ts loads
process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
const ext = await import(path.join(here, "index.ts"));

const handlers = {};
await ext.default({ on: (name, fn) => (handlers[name] = fn) });
const bash = (command) => handlers.tool_call({ toolName: "bash", input: { command } });

test("the TypeScript test_guard blocks a whole-suite run", async () => {
	const r = await bash("cd srv && go test ./...");
	assert.equal(r?.block, true);
	assert.match(r.reason, /^test-guard: blocked go test \.\/\.\.\. \(whole module\)\. Run only the tests covering what you changed/);
});

test("the TypeScript git guards block their cases", async () => {
	// `cd` out of this repo first: it sets `git config lockin.land merge`, which lets every push through mr_guard.
	const push = await bash(`cd ${home} && git push origin main`);
	assert.equal(push?.block, true);
	assert.match(push.reason, /^mr-guard: blocked push to main\/master\. /);
	const pr = await bash(`cd ${home} && gh pr create --base main --fill`);
	assert.equal(pr?.block, true);
	assert.match(pr.reason, /^mr-guard: blocked PR targeting main\/master\. /);
	const wt = await bash("git -C repo worktree add wt/x");
	assert.equal(wt?.block, true);
	assert.match(wt.reason, /^worktree-guard: `git -C repo worktree add wt\/x` resolves wt\/x against repo, /);
	const repo = path.join(home, "repo");
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	const co = await bash(`git -C ${repo} checkout -b chore/x`);
	assert.equal(co?.block, true);
	assert.match(co.reason, /^checkout-guard: `git checkout -b chore\/x` would switch .*repo off `main`; that is the user's main checkout\. /);
	assert.equal(await bash(`git -C ${repo} checkout -- .`), undefined);
});

test("a targeted run and a FULL=1 final-gate run pass every guard", async () => {
	assert.equal(await bash("go test ./internal/x/... -run TestY"), undefined);
	assert.equal(await bash("cd /nowhere && FULL=1 pnpm e2e"), undefined);
});

test("the TypeScript host guards block their cases", async () => {
	for (const [command, rx] of [
		["go clean -modcache", /^disk-guard: blocked go clean -modcache\. /],
		["adb -s 5950ecd4 shell input keyevent 4", /^phone-guard: blocked raw `adb shell input` to a phone\. /],
		["sleep 120", /^wait-guard: a blind `sleep 120` keeps waiting /],
		["until curl -sf localhost:1/health; do sleep 5; done", /^wait-guard: the poll loop `until curl/],
		["kill -STOP $P; curl -s localhost:1/x; kill -CONT $P", /^wait-guard: `curl -s localhost:1\/x` runs while a process is stopped/],
	]) {
		const r = await bash(command);
		assert.equal(r?.block, true, command);
		assert.match(r.reason, rx);
	}
	assert.equal(await bash("adb -s emulator-5554 shell input keyevent 4; sleep 5"), undefined);
});

test("the guards run in pi's process, not one process each", async () => {
	// A spawned guard writes its override to ~/.agents/hooks/overrides.log; the module pi loaded writes where it is pointed.
	const overrides = await import(path.join(home, ".agents", "hooks", "overrides.ts"));
	const log = path.join(home, "in-process.log");
	overrides.setLog(log);
	try {
		assert.equal(await bash('ALLOW_SLEEP="deploy has no health endpoint" sleep 120'), undefined);
	} finally {
		overrides.setLog(path.join(home, ".agents", "hooks", "overrides.log"));
	}
	assert.match(fs.readFileSync(log, "utf8"), /\tdeploy has no health endpoint\tALLOW_SLEEP=/);
	assert.ok(!fs.existsSync(path.join(home, ".agents", "hooks", "overrides.log")));
});

test("other tools are not checked", async () => {
	assert.equal(await handlers.tool_call({ toolName: "read", input: { path: "go test ./..." } }), undefined);
});
