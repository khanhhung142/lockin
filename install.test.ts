// install.sh under a temporary HOME: the hook configs are rewired before any old hook link goes, so a failed or
// interrupted rewire never leaves a config calling a hook link that install.sh removed.
// usage: node --test install.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GUARDS } from "./hooks/overrides.ts";

const ROOT = dirname(fileURLToPath(import.meta.url));
// Hook files a pre-port install linked, now deleted.
const OLD = ["test_guard.py", "lockin_mode.py", "overrides.py", "disk_guard.py", "phone_guard.py", "wait_guard.py", "py_shared.py"];
const HOST = ["disk_guard", "phone_guard", "wait_guard"]; // the last guards ported (ticket 03)

/** A HOME as an install from before the TypeScript port left it: Python entries and dangling links to deleted .py. */
function oldHome(extraClaude: object[] = []) {
	const T = mkdtempSync(join(tmpdir(), "lockin-install-"));
	const py = (h: string, n: string, f: string) => `python3 ${h}/.agents/hooks/${n}.py ${f}`; // allow-python: a pre-port entry
	const claude = {
		model: "kept",
		hooks: {
			PreToolUse: [
				{
					matcher: "Bash",
					hooks: [
						{ type: "command", command: py("$HOME", "test_guard", "--claude") },
						{ type: "command", command: "echo mine" },
						...HOST.map((g) => ({ type: "command", command: py("$HOME", g, "--claude") })),
					],
				},
			],
			UserPromptSubmit: [{ hooks: [{ type: "command", command: py("$HOME", "lockin_mode", "--claude") }] }],
			...Object.fromEntries(extraClaude.map((e, i) => [`Extra${i}`, [e]])),
		},
	};
	const cursor = { version: 1, hooks: { beforeShellExecution: ["test_guard", ...HOST].map((g) => ({ command: py(T, g, "--cursor") })) } };
	mkdirSync(join(T, ".claude"));
	mkdirSync(join(T, ".cursor"));
	mkdirSync(join(T, ".agents/hooks"), { recursive: true });
	writeFileSync(join(T, ".claude/settings.json"), JSON.stringify(claude, null, 2) + "\n");
	writeFileSync(join(T, ".cursor/hooks.json"), JSON.stringify(cursor, null, 2) + "\n");
	for (const f of OLD) symlinkSync(join(ROOT, "hooks", f), join(T, ".agents/hooks", f));
	return T;
}
const settings = (T: string) => join(T, ".claude/settings.json");
const cursor = (T: string) => join(T, ".cursor/hooks.json");
const read = (p: string) => readFileSync(p, "utf8");
/** A dir holding a `ps` that lists these processes (`lstart comm` lines), for install.sh's check for older agent sessions. */
function fakePs(lines: string[]) {
	const d = mkdtempSync(join(tmpdir(), "lockin-ps-"));
	writeFileSync(join(d, "ps"), `#!/bin/sh\nprintf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")}\n`, { mode: 0o755 });
	return d;
}
const NO_AGENTS = fakePs(["Mon Dec  7 10:00:00 2026     /usr/sbin/cron"]); // the host's real pi sessions stay out of the tests
const install = (T: string, path = process.env.PATH, ps = NO_AGENTS) =>
	spawnSync("bash", [join(ROOT, "install.sh")], { env: { ...process.env, HOME: T, PATH: `${ps}:${path}` }, encoding: "utf8" });
const linksLeft = (T: string) => OLD.filter((f) => { try { return lstatSync(join(T, ".agents/hooks", f)).isSymbolicLink(); } catch { return false; } });
/** Every pack hook a config calls has a link under ~/.agents/hooks (dangling or not): nothing a config names was removed. */
function everyCalledLinkKept(T: string) {
	for (const p of [settings(T), cursor(T)])
		for (const [, f] of read(p).matchAll(/\.agents\/hooks\/(\w+\.(?:py|ts))/g))
			assert.ok(lstatSync(join(T, ".agents/hooks", f)), `${p} calls ${f}, its link is gone`);
}
function rewired(p: string) {
	const s = read(p);
	for (const g of ["test_guard", ...HOST]) assert.equal(s.match(new RegExp(`node \\S+/\\.agents/hooks/${g}\\.ts`, "g"))?.length, 1, `${p}: ${g}.ts once`);
	assert.doesNotMatch(s, new RegExp("python3|hooks/\\w+\\.py")); // allow-python: asserts none is left
}
function finishedClean(T: string) {
	rewired(settings(T));
	rewired(cursor(T));
	assert.match(read(settings(T)), /lockin_mode\.ts/);
	assert.match(read(settings(T)), /echo mine/);
	assert.deepEqual(linksLeft(T), [], "old links removed once no config calls them");
}

test("rewire succeeds: configs call the .ts hooks first, then the old links go", () => {
	const T = oldHome();
	const r = install(T);
	assert.equal(r.status, 0, r.stderr);
	assert.ok(r.stdout.indexOf("hook wiring") < r.stdout.indexOf("stale links"), "wiring runs before link removal");
	finishedClean(T);
	rmSync(T, { recursive: true, force: true });
});

for (const [name, files] of [
	["Claude Code only", [settings]],
	["Cursor only", [cursor]],
	["both", [settings, cursor]],
] as const) {
	test(`rewire fails for ${name}: every old link and entry stays, exit non-zero with the reason; a rerun finishes`, () => {
		const T = oldHome();
		const failing = files.map((f) => f(T));
		const before = failing.map(read);
		for (const p of failing) chmodSync(p, 0o444);
		const r = install(T);
		assert.notEqual(r.status, 0);
		for (const p of failing) assert.match(r.stderr, new RegExp(`FAILED ${p} \\(left unchanged\\): EACCES`));
		assert.match(r.stderr, new RegExp(`hook wiring failed for ${failing.map((p) => `${p} \\(EACCES[^)]*\\)`).join(" and ")}: `));
		for (const p of failing) assert.doesNotMatch(r.stdout, new RegExp(`replaced ${/settings/.test(p) ? "Claude Code" : "Cursor"}`), "nothing reported for a file not written");
		assert.deepEqual(failing.map(read), before, "the failed file keeps its old entries");
		assert.deepEqual(linksLeft(T), OLD, "no old link removed");
		everyCalledLinkKept(T);
		for (const p of [settings(T), cursor(T)]) if (!failing.includes(p)) rewired(p); // the other tool still rewires
		for (const p of failing) chmodSync(p, 0o644);
		assert.equal(install(T).status, 0);
		finishedClean(T);
		rmSync(T, { recursive: true, force: true });
	});
}

test("interrupted right after the rewire: links kept, a rerun completes", () => {
	const T = oldHome();
	// A `node` that rewires and then kills install.sh, the moment before its stale-link step.
	const bin = join(T, "shim");
	mkdirSync(bin);
	writeFileSync(join(bin, "node"), `#!/bin/sh\n"${process.execPath}" "$@" || exit $?\nkill -9 $PPID\n`, { mode: 0o755 });
	const r = install(T, `${bin}:${process.env.PATH}`);
	assert.equal(r.signal, "SIGKILL");
	rewired(settings(T));
	rewired(cursor(T));
	assert.deepEqual(linksLeft(T), OLD);
	assert.equal(install(T).status, 0);
	finishedClean(T);
	rmSync(T, { recursive: true, force: true });
});

test("a session older than the install keeps calling a removed hook path: a shim forwards it until no such session lives", () => {
	// The TypeScript port's install: pi sessions started before it still ran `python3 ~/.agents/hooks/test_guard.py`. allow-python: "the old call"
	const T = oldHome();
	const r = install(T, process.env.PATH, fakePs(["Mon Dec  7 10:00:00 2026     pi"]));
	assert.equal(r.status, 0, r.stderr);
	const shim = join(T, ".agents/hooks/test_guard.py");
	assert.match(r.stdout, new RegExp(`shimmed ${shim}: `));
	assert.ok(!lstatSync(shim).isSymbolicLink(), "the dangling link became a file");
	const old = (cmd: string) => spawnSync("python3", [shim, "--check", cmd], { encoding: "utf8" }); // allow-python: "the old call"
	const ok = old("ls");
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(old("go test ./...").status, 2, "it forwards to test_guard.ts, which still blocks");
	assert.equal(spawnSync("python3", [join(T, ".agents/hooks/py_shared.py")]).status, 0, "a hook gone with no successor allows"); // allow-python: "the old call"
	// A later install drops the shims once only sessions started after them live.
	const r2 = install(T, process.env.PATH, fakePs(["Fri Dec 31 10:00:00 2100     pi"]));
	assert.equal(r2.status, 0, r2.stderr);
	assert.match(r2.stdout, new RegExp(`removed ${shim}\n`));
	assert.ok(!existsSync(shim));
	assert.deepEqual(readdirSync(join(T, ".agents/hooks")).filter((f) => f.endsWith(".py")), []);
	rmSync(T, { recursive: true, force: true });
});

test("the guards are wired in the order of GUARDS, the list pi's guards extension loads", () => {
	const T = mkdtempSync(join(tmpdir(), "lockin-install-"));
	assert.equal(install(T).status, 0);
	const bash = commands(JSON.parse(read(settings(T))).hooks.PreToolUse[0].hooks).filter((c) => /_guard\.ts/.test(c));
	assert.deepEqual(bash.map((c) => c.match(/(\w+)\.ts --claude/)![1]), GUARDS);
	const shell = JSON.parse(read(cursor(T))).hooks.beforeShellExecution.map((h: any) => h.command.match(/(\w+)\.ts --cursor/)[1]);
	assert.deepEqual(shell, GUARDS);
	assert.doesNotMatch(read(join(ROOT, "pi/extensions/guards/index.ts")), /"(?:test|mr|worktree|checkout|disk|phone|wait)_guard"/, "pi's extension keeps no list of its own");
	rmSync(T, { recursive: true, force: true });
});

test("a dangling hook link only a permission rule mentions is removed: only hook entries keep a link", () => {
	const T = oldHome();
	const s = JSON.parse(read(settings(T)));
	s.permissions = { allow: ["Bash(python3 ~/.agents/hooks/overrides.py:*)"] }; // allow-python: a mention outside the hooks
	writeFileSync(settings(T), JSON.stringify(s, null, 2) + "\n");
	const r = install(T);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /removed \S+\/overrides\.py\n/);
	assert.deepEqual(linksLeft(T), []);
	rmSync(T, { recursive: true, force: true });
});

test("a dangling hook link some config still calls is kept, not removed", () => {
	const T = oldHome([{ hooks: [{ type: "command", command: "python3 $HOME/.agents/hooks/overrides.py --x" }] }]); // allow-python: a pre-port entry
	const r = install(T);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /KEPT \S+\/overrides\.py: a hook config still calls it/);
	assert.deepEqual(linksLeft(T), ["overrides.py"]);
	assert.ok(!existsSync(join(T, ".agents/hooks/test_guard.py")));
	rmSync(T, { recursive: true, force: true });
});

/** A HOME with notify and rtk as they were kept by hand before they joined the pack: Python entries, real files. */
function handKeptHome() {
	const T = oldHome();
	const s = JSON.parse(read(settings(T)));
	const py = (n: string, a = "") => ({ type: "command", command: `python3 $HOME/.agents/hooks/${n}.py${a}` }); // allow-python: a pre-port entry
	s.hooks.PreToolUse[0].hooks.splice(1, 0, py("rtk_claude"));
	s.hooks.UserPromptSubmit[0].hooks.unshift(py("notify", " start claude"));
	s.hooks.Stop = [{ hooks: [py("notify", " stop claude")] }];
	s.hooks.Notification = [{ matcher: "permission_prompt", hooks: [py("notify", " now claude")] }];
	writeFileSync(settings(T), JSON.stringify(s, null, 2) + "\n");
	const c = JSON.parse(read(cursor(T)));
	Object.assign(c.hooks, {
		beforeSubmitPrompt: [{ command: `python3 ${T}/.agents/hooks/notify.py start cursor` }], // allow-python: a pre-port entry
		stop: [{ command: `python3 ${T}/.agents/hooks/notify.py stop cursor` }], // allow-python: a pre-port entry
		preToolUse: [{ command: "rtk hook cursor", matcher: "Shell" }],
	});
	writeFileSync(cursor(T), JSON.stringify(c, null, 2) + "\n");
	mkdirSync(join(T, ".pi/agent/extensions"), { recursive: true });
	for (const f of [".agents/hooks/notify.py", ".agents/hooks/rtk_claude.py", ".pi/agent/extensions/notify.ts"]) writeFileSync(join(T, f), "# hand-kept\n");
	return T;
}
const node = (home: string, hook: string) => `env NODE_COMPILE_CACHE=${home}/.agents/lockin/node-cache node ${home}/.agents/hooks/${hook}`;
const commands = (hooks: { command?: string }[]) => hooks.map((h) => h.command);

test("notify and rtk: Python entries become the .ts hooks in place, hand-kept copies move to a backup", () => {
	const T = handKeptHome();
	const r = install(T);
	assert.equal(r.status, 0, r.stderr);
	const s = JSON.parse(read(settings(T))).hooks;
	assert.deepEqual(commands(s.PreToolUse[0].hooks).slice(0, 3), [node("$HOME", "test_guard.ts --claude"), node("$HOME", "rtk.ts --claude"), "echo mine"]);
	assert.deepEqual(commands(s.UserPromptSubmit[0].hooks), [node("$HOME", "notify.ts start claude"), node("$HOME", "lockin_mode.ts --claude")]);
	assert.deepEqual(commands(s.Stop[0].hooks), [node("$HOME", "notify.ts stop claude")]);
	assert.deepEqual(s.Notification, [{ matcher: "permission_prompt", hooks: [{ type: "command", command: node("$HOME", "notify.ts now claude") }] }]);
	const c = JSON.parse(read(cursor(T))).hooks;
	assert.deepEqual(c.beforeSubmitPrompt, [{ command: node(T, "notify.ts start cursor") }]);
	assert.deepEqual(c.stop, [{ command: node(T, "notify.ts stop cursor") }]);
	assert.deepEqual(c.preToolUse, [{ command: node(T, "rtk.ts --cursor"), matcher: "Shell" }]);
	for (const p of [settings(T), cursor(T)]) assert.doesNotMatch(read(p), new RegExp('python3 \\S+/(notify|rtk_claude)\\.py|"rtk hook')); // allow-python: asserts none is left
	const [backup] = readdirSync(join(T, ".agents/lockin/backup"));
	assert.deepEqual(readdirSync(join(T, ".agents/lockin/backup", backup)).sort(), ["notify.py", "notify.ts", "rtk_claude.py"]);
	for (const f of ["notify.py", "rtk_claude.py"]) assert.ok(!existsSync(join(T, ".agents/hooks", f)), `${f} moved`);
	assert.equal(readlinkSync(join(T, ".pi/agent/extensions/notify.ts")), join(ROOT, "pi/extensions/notify.ts"));
	for (const f of ["notify.ts", "rtk.ts"]) assert.equal(readlinkSync(join(T, ".agents/hooks", f)), join(ROOT, "hooks", f));
	const check = spawnSync("bash", [join(ROOT, "install.sh"), "--check"], { env: { ...process.env, HOME: T }, encoding: "utf8" });
	assert.doesNotMatch(check.stdout, /MISSING|STALE|LOCAL|SKIP/, "a rerun finds nothing to do");
	assert.equal(check.status, 0, check.stdout + check.stderr);
	assert.match(check.stdout, /pack rules\n {2}ok typescript\n {2}ok english\n/, "--check runs the pack rules, and the pack passes them");
	rmSync(T, { recursive: true, force: true });
});

test("--check reports a hand-kept file once, as LOCAL, not also as SKIP", () => {
	const T = handKeptHome();
	const r = spawnSync("bash", [join(ROOT, "install.sh"), "--check"], { env: { ...process.env, HOME: T }, encoding: "utf8" });
	const ext = join(T, ".pi/agent/extensions/notify.ts");
	assert.deepEqual(r.stdout.split("\n").filter((l) => l.includes(ext)), [`  LOCAL ${ext}: ./install.sh moves it to ~/.agents/lockin/backup/`]);
	rmSync(T, { recursive: true, force: true });
});

test("a failed rewire keeps the hand-kept notify and rtk files the old entries still call", () => {
	const T = handKeptHome();
	chmodSync(settings(T), 0o444);
	assert.notEqual(install(T).status, 0);
	for (const f of ["notify.py", "rtk_claude.py"]) assert.ok(existsSync(join(T, ".agents/hooks", f)), `${f} kept`);
	chmodSync(settings(T), 0o644);
	rmSync(T, { recursive: true, force: true });
});

/** Every hook command a tool's config runs: Claude Code's settings.json, or Cursor's hooks.json. */
const wiredCommands = (T: string): string[] => [
	...Object.values(JSON.parse(read(settings(T))).hooks).flat().flatMap((e: any) => commands(e.hooks)),
	...Object.values(JSON.parse(read(cursor(T))).hooks).flat().map((h: any) => h.command),
];

test("a hook file missing after a pull blocks nothing: no wired command exits 2 or replies (QUESTIONS 2)", () => {
	const T = mkdtempSync(join(tmpdir(), "lockin-install-"));
	assert.equal(install(T).status, 0);
	// A call the guards block, so a hook that still ran would answer it. Run from the temp HOME: this repo lands by direct merge (lockin.land), which mr_guard allows.
	const push = JSON.stringify({ session_id: "s", tool_input: { command: "git push origin main" }, command: "git push origin main" });
	const run = (cmd: string) => spawnSync("/bin/sh", ["-c", cmd], { input: push, cwd: T, env: { HOME: T, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }, encoding: "utf8" });
	const guard = wiredCommands(T).filter((c) => /mr_guard\.ts --claude/.test(c));
	assert.equal(guard.length, 1);
	assert.equal(run(guard[0]).status, 2, "with its file, the guard blocks this call");
	rmSync(join(T, ".agents/hooks"), { recursive: true }); // every hook file gone, as after a pull that renamed them
	const wired = wiredCommands(T);
	assert.equal(wired.length, 22, wired.join("\n"));
	for (const cmd of wired) {
		const p = run(cmd);
		// Claude Code and Cursor block on exit 2; Cursor also on exit 0 with a malformed reply.
		assert.notEqual(p.status, 2, cmd);
		assert.notEqual(p.status, 0, cmd);
		assert.equal(p.stdout, "", cmd);
		assert.match(p.stderr, /Cannot find module/, cmd);
	}
	rmSync(T, { recursive: true, force: true });
});

test("--check fails on a pack rule: a .py file in the pack exits 1 naming it", () => {
	const T = mkdtempSync(join(tmpdir(), "lockin-install-"));
	const pack = join(T, "pack");
	mkdirSync(pack);
	mkdirSync(join(pack, "hooks"));
	mkdirSync(join(pack, "skills/lore/scripts"), { recursive: true });
	for (const f of ["install.sh", "pack-check.ts", "wire-hooks.ts", "hooks/overrides.ts", "skills/lore/scripts/fold.ts"]) writeFileSync(join(pack, f), read(join(ROOT, f)));
	writeFileSync(join(pack, "tool.py"), "print(1)\n");
	const r = spawnSync("bash", [join(pack, "install.sh"), "--check"], { env: { ...process.env, HOME: join(T, "home") }, encoding: "utf8" });
	assert.equal(r.status, 1, r.stdout + r.stderr);
	assert.match(r.stdout, /FAIL typescript tool\.py: a Python file/);
	assert.match(r.stderr, /pack rules failed/);
	rmSync(T, { recursive: true, force: true });
});

test("fresh HOME: every wired notify and rtk command runs and stays silent without credentials or rtk", () => {
	const T = mkdtempSync(join(tmpdir(), "lockin-install-"));
	assert.equal(install(T).status, 0);
	const s = JSON.parse(read(settings(T))).hooks;
	const c = JSON.parse(read(cursor(T))).hooks;
	const wired = [...Object.values(s).flat().flatMap((e: any) => commands(e.hooks)), ...Object.values(c).flat().map((h: any) => h.command)]
		.filter((x: string) => /\/(notify|rtk)\.ts /.test(x));
	assert.equal(wired.length, 7, wired.join("\n"));
	const bin = dirname(process.execPath); // node only, no rtk
	for (const cmd of wired) {
		const p = spawnSync("/bin/sh", ["-c", cmd], { input: JSON.stringify({ session_id: "s", tool_input: { command: "git status" } }), env: { HOME: T, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
		assert.equal(p.status, 0, `${cmd}: ${p.stderr}`);
		assert.equal(p.stderr, "", cmd);
		assert.equal(p.stdout, / start cursor$/.test(cmd) ? '{"continue":true}\n' : /cursor$/.test(cmd) ? "{}\n" : "", cmd);
	}
	rmSync(T, { recursive: true, force: true });
});

test("the hooks folder's Python bytecode cache goes once no Python hook is left, and stays beside one", () => {
	const T = oldHome();
	const cache = join(T, ".agents/hooks/__pycache__");
	mkdirSync(cache);
	writeFileSync(join(cache, "test_guard.cpython-312.pyc"), "");
	const check = spawnSync("bash", [join(ROOT, "install.sh"), "--check"], { env: { ...process.env, HOME: T }, encoding: "utf8" });
	assert.match(check.stdout, new RegExp(`STALE ${cache}\\n`));
	assert.ok(existsSync(cache), "--check changes nothing");
	// a hand-kept Python hook a config still calls keeps its cache
	const kept = oldHome([{ hooks: [{ type: "command", command: "python3 $HOME/.agents/hooks/mine.py" }] }]); // allow-python: a user's own hook
	writeFileSync(join(kept, ".agents/hooks/mine.py"), "# mine\n");
	mkdirSync(join(kept, ".agents/hooks/__pycache__"));
	assert.equal(install(kept).status, 0);
	assert.ok(existsSync(join(kept, ".agents/hooks/__pycache__")), "a Python hook is left: its cache stays");
	const r = install(T);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, new RegExp(`removed ${cache}\\n`));
	assert.ok(!existsSync(cache), "removed once the old .py links are gone");
	for (const h of [T, kept]) rmSync(h, { recursive: true, force: true });
});
