// Wire the pack's hooks into Claude Code (~/.claude/settings.json) and Cursor (~/.cursor/hooks.json); install.sh calls it.
// usage: node wire-hooks.ts [--check]    rewire both configs (--check: report what is MISSING or STALE, change nothing)
//        node wire-hooks.ts --calls <f>  exit 0 when a hook command in either config runs ~/.agents/hooks/<basename of f>
//        node wire-hooks.ts --selftest
// Every hook runs under Node; an entry from before the port (a Python `.../<hook>.py`) is rewritten in place.
// One tool's failure (an unwritable or unparseable file) leaves its file as it was and does not stop the other tool; the
// run then names each failed file with its reason and exits 3.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { escapeRe, GUARDS, isDict } from "./hooks/overrides.ts";

type Hook = { command?: string; [k: string]: unknown };
type Entry = { matcher?: string; hooks?: Hook[]; [k: string]: unknown };

const H = homedir();
const CONFIGS = [`${H}/.claude/settings.json`, `${H}/.cursor/hooks.json`];
const load = (p: string) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {});
function save(p: string, d: unknown) {
	if (existsSync(p) && !existsSync(p + ".bak-lockin")) copyFileSync(p, p + ".bak-lockin");
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, JSON.stringify(d, null, 2) + "\n");
}
// `node <home>/.agents/hooks/<name>.ts <flag>`. The compile cache keeps Node from loading its TypeScript stripper on
// every call: 64 -> 35 ms per hook (DECISIONS.md, 01). `env` sets it without a shell, in case a tool runs the command directly.
function command(home: string, name: string, args: string) {
	return `env NODE_COMPILE_CACHE=${home}/.agents/lockin/node-cache node ${home}/.agents/hooks/${name}.ts ${args}`;
}
// Any entry that runs this hook, in either language and under any home spelling; `sub` tells notify's start, stop and
// now apart, since each is its own entry.
const runs = (name: string, sub = "") => new RegExp(`\\.agents/hooks/${name}\\.(?:py|ts)${sub ? `\\s+${sub}(?=\\s|$)` : "(?=\\s|$)"}`);
// The rtk wrapper replaces the Python wrapper it was (rtk_claude.py) and a bare `rtk hook <tool>` entry.
const RTK = /\.agents\/hooks\/rtk(?:_claude)?\.(?:py|ts)(?=\s|$)|^rtk hook (?:claude|cursor)$/;

/** One hook entry a tool must have: under `event` (and `matcher`), `hooks/<name>` run with `args`; `same` matches every
 * entry, old or new, that is this hook. A `local` hook is the pack's only in its own group: notify's entries the user
 * added on other events or matchers (a SubagentStop ping) are theirs and stay. A guard or rtk runs once per call, so
 * a copy anywhere else in the config goes. */
type Want = { event: string; matcher?: string; name: string; args: string; same: RegExp; local: boolean };
const want = (event: string, matcher: string | undefined, name: string, args: string, same = runs(name), local = false): Want => ({ event, matcher, name, args, same, local });
const notify = (event: string, matcher: string | undefined, sub: string, tool: string) => want(event, matcher, "notify", `${sub} ${tool}`, runs("notify", sub), true);
const CLAUDE: Want[] = [
	...GUARDS.map((g) => want("PreToolUse", "Bash", g, "--claude")),
	want("PreToolUse", "Bash", "rtk", "--claude", RTK),
	notify("UserPromptSubmit", undefined, "start", "claude"),
	want("UserPromptSubmit", undefined, "lockin_mode", "--claude"),
	notify("Stop", undefined, "stop", "claude"),
	notify("Notification", "permission_prompt", "now", "claude"),
];
const CURSOR: Want[] = [
	...GUARDS.map((g) => want("beforeShellExecution", undefined, g, "--cursor")),
	notify("beforeSubmitPrompt", undefined, "start", "cursor"),
	notify("stop", undefined, "stop", "cursor"),
	want("preToolUse", "Shell", "rtk", "--cursor", RTK),
];

/** Make `lists` hold `cmd` exactly once: the first entry in `home` that runs the same hook becomes `cmd` (a ported hook
 * keeps its slot and extra fields), every other entry that runs it goes, and `add(cmd)` is appended when none was found.
 * Each change is pushed to `notes` as `[check word, done word, what]`. */
function wire(lists: Hook[][], home: Hook[], same: RegExp, cmd: string, add: (c: string) => Hook, notes: string[][]) {
	let kept = false;
	for (const list of lists) {
		for (let i = 0; i < list.length; i++) {
			const c = list[i].command ?? "";
			if (!same.test(c)) continue;
			if (list === home && !kept) {
				kept = true;
				if (c !== cmd) {
					notes.push(["STALE", "replaced", `${c} -> ${cmd}`]);
					list[i].command = cmd;
				}
				continue;
			}
			notes.push(["STALE", "removed", c]);
			list.splice(i--, 1);
		}
	}
	if (!kept) {
		notes.push(["MISSING", "added", cmd]);
		home.push(add(cmd));
	}
}

// Claude Code matches every tool when a group's matcher is missing, "" or "*", so those groups are one slot.
const matcherOf = (m: unknown) => (m === undefined || m === "" || m === "*" ? undefined : m);

/** Claude Code: guards and rtk on Bash, sticky lockin and the turn clock on every prompt, a ping on stop and permission prompts. */
function claude(d: any, notes: Record<string, string[][]>) {
	const hooks: Record<string, Entry[]> = (d.hooks ??= {});
	for (const { event, matcher, name, args, same, local } of CLAUDE) {
		const entries = (hooks[event] ??= []);
		const fits = entries.filter((e) => matcherOf(e.matcher) === matcher);
		// The group that already runs this hook keeps it, so a hook is rewritten in place, never moved.
		let entry = fits.find((e) => e.hooks?.some((h) => same.test(h.command ?? ""))) ?? fits[0];
		if (!entry) entries.push((entry = matcher ? { matcher, hooks: [] } : { hooks: [] }));
		const home = (entry.hooks ??= []);
		const lists = local ? [home] : Object.values(hooks).flatMap((es) => es.map((e) => e.hooks ?? []));
		wire(lists, home, same, command("$HOME", name, args), (c) => ({ type: "command", command: c }), (notes[`Claude Code ${event}`] ??= []));
	}
	// Drop the groups a removal emptied, so no `{"hooks": []}` is left behind.
	for (const [event, entries] of Object.entries(hooks)) hooks[event] = entries.filter((e) => !Array.isArray(e.hooks) || e.hooks.length);
}

/** Cursor: guards before shell commands, rtk before the Shell tool, the turn clock on every prompt, a ping on stop. */
function cursor(d: any, notes: Record<string, string[][]>) {
	if (!Object.keys(d).length) Object.assign(d, { version: 1, hooks: {} });
	const hooks: Record<string, Hook[]> = (d.hooks ??= {});
	for (const { event, matcher, name, args, same, local } of CURSOR) {
		const home = (hooks[event] ??= []);
		const lists = local ? [home] : Object.values(hooks).filter(Array.isArray);
		wire(lists, home, same, command(H, name, args), (c) => (matcher ? { command: c, matcher } : { command: c }), (notes[`Cursor ${event}`] ??= []));
	}
}

/** Rewire both configs; a file's changes are printed only once it is written (or, with `check`, as what a run would do). */
function rewire(check: boolean): number {
	const failed: string[] = [];
	for (const [p, rewire] of [[CONFIGS[0], claude], [CONFIGS[1], cursor]] as const) {
		const notes: Record<string, string[][]> = {};
		try {
			const d = load(p);
			rewire(d, notes);
			const changed = Object.values(notes).some((n) => n.length);
			if (changed && !check) save(p, d);
		} catch (e) {
			const why = (e as Error).message;
			console.error(`  FAILED ${p} (left unchanged): ${why}`);
			failed.push(`${p} (${why})`);
			continue;
		}
		for (const [tool, list] of Object.entries(notes)) for (const [inCheck, done, what] of list) console.log(`  ${check ? inCheck : done} ${tool}: ${what}`);
	}
	if (!failed.length) return 0;
	console.error(`hook wiring failed for ${failed.join(" and ")}: each keeps its old hook entries, and every hook link stays. Fix the reason and rerun ./install.sh.`);
	return 3;
}

/** The command of every hook entry in a config: Claude Code's `hooks.<event>[].hooks[]`, Cursor's `hooks.<event>[]`. */
function hookCommands(d: unknown): string[] {
	const out: string[] = [];
	if (!isDict(d) || !isDict(d.hooks)) return out;
	for (const entries of Object.values(d.hooks)) {
		if (!Array.isArray(entries)) continue;
		for (const e of entries) for (const h of isDict(e) && Array.isArray(e.hooks) ? e.hooks : [e]) if (isDict(h) && typeof h.command === "string") out.push(h.command);
	}
	return out;
}

/** Does a hook command in either config run ~/.agents/hooks/<basename of f>? Only hook entries keep a link alive: a
 * mention elsewhere (a `permissions.allow` rule) does not. A config that cannot be read counts as calling it, so a
 * link is never removed on a guess. */
function calls(f: string): boolean {
	const rx = new RegExp(`/\\.agents/hooks/${escapeRe(basename(f))}(?=\\s|$|["'])`);
	for (const p of CONFIGS) {
		let d: unknown;
		try {
			d = load(p);
		} catch {
			return true;
		}
		if (hookCommands(d).some((c) => rx.test(c))) return true;
	}
	return false;
}

function selftest(): number {
	const fail = (what: string): never => {
		throw new Error(what);
	};
	const T = mkdtempSync(join(tmpdir(), "wire-hooks-"));
	const run = (...args: string[]) => spawnSync(process.execPath, [import.meta.filename, ...args], { env: { ...process.env, HOME: T }, encoding: "utf8" });
	const settings = join(T, ".claude/settings.json");
	const hooksJson = join(T, ".cursor/hooks.json");
	const write = (p: string, d: unknown) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, JSON.stringify(d, null, 2) + "\n"));
	const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
	const cmds = (hs: Hook[]) => hs.map((h) => h.command);
	try {
		// A fresh HOME gets every hook once; a rerun changes nothing.
		let r = run();
		if (r.status !== 0) fail(`fresh install: ${r.stderr}`);
		const fresh = read(settings);
		if (cmds(fresh.hooks.PreToolUse[0].hooks).join("\n") !== [...GUARDS.map((g) => command("$HOME", g, "--claude")), command("$HOME", "rtk", "--claude")].join("\n")) fail("Bash group: the guards in GUARDS order, then rtk");
		r = run();
		if (r.stdout !== "" || r.status !== 0) fail(`a rerun changes nothing: ${r.stdout}`);

		// lockin_mode in a group written with "matcher": "" is rewritten in place, not moved to a new group (POLISH 5).
		const py = (n: string, a: string) => `python3 $HOME/.agents/hooks/${n}.py ${a}`; // allow-python: a pre-port entry
		write(settings, { hooks: { UserPromptSubmit: [{ matcher: "", hooks: [{ type: "command", command: "echo mine" }, { type: "command", command: py("lockin_mode", "--claude") }] }] } });
		run();
		const ups = read(settings).hooks.UserPromptSubmit;
		if (ups.length !== 1 || ups[0].matcher !== "" || cmds(ups[0].hooks).join("\n") !== ["echo mine", command("$HOME", "lockin_mode", "--claude"), command("$HOME", "notify", "start claude")].join("\n"))
			fail(`lockin_mode rewritten in its "" group: ${JSON.stringify(ups)}`);

		// The user's own notify entries on other events or matchers stay; the pack's are rewritten in place (POLISH 11).
		const s = read(settings);
		s.hooks.SubagentStop = [{ hooks: [{ type: "command", command: command("$HOME", "notify", "stop claude") }] }];
		s.hooks.Notification.push({ matcher: "idle_prompt", hooks: [{ type: "command", command: command("$HOME", "notify", "now claude") }] });
		s.hooks.Stop[0].hooks[0].command = py("notify", "stop claude");
		write(settings, s);
		const c = read(hooksJson);
		c.hooks.afterAgentResponse = [{ command: command(T, "notify", "stop cursor") }];
		write(hooksJson, c);
		r = run();
		const after = read(settings).hooks;
		if (JSON.stringify(after.SubagentStop) !== JSON.stringify(s.hooks.SubagentStop)) fail("a SubagentStop notify entry stays");
		if (after.Notification.length !== 2 || after.Notification[1].matcher !== "idle_prompt") fail(`a second Notification matcher stays: ${JSON.stringify(after.Notification)}`);
		if (cmds(after.Stop[0].hooks).join() !== command("$HOME", "notify", "stop claude")) fail("the pack's Stop entry rewritten in place");
		if (read(hooksJson).hooks.afterAgentResponse?.length !== 1) fail("a Cursor notify entry on another event stays");
		if (r.stdout.trim().split("\n").length !== 1 || !r.stdout.includes("replaced Claude Code Stop")) fail(`only the pack's entry changed: ${r.stdout}`);

		// --calls: a hook command keeps a link alive, a permissions.allow mention does not (POLISH 7).
		const p = read(settings);
		p.permissions = { allow: ["Bash(python3 ~/.agents/hooks/old_guard.py:*)"] }; // allow-python: a mention outside the hooks
		write(settings, p);
		if (run("--calls", "/x/old_guard.py").status !== 1) fail("a permissions.allow mention does not keep a link"); // allow-python: test data
		if (run("--calls", "/x/notify.ts").status !== 0) fail("a hook command keeps its link");
		if (run("--calls", "/x/notify.t").status !== 1) fail("a link name is matched whole");

		// A failed file is named with its reason and prints no "replaced" line; the other file is still written (POLISH 6, 8).
		const d = read(settings);
		d.hooks.Stop[0].hooks[0].command = py("notify", "stop claude");
		write(settings, d);
		writeFileSync(hooksJson, "{ not json");
		chmodSync(settings, 0o444);
		r = run();
		if (r.status !== 3) fail(`a failed file exits 3: ${r.status}`);
		if (/replaced Claude Code/.test(r.stdout)) fail(`no "replaced" for a file not written: ${r.stdout}`);
		if (!r.stderr.includes(`FAILED ${settings} (left unchanged): EACCES`) || !r.stderr.includes(`FAILED ${hooksJson} (left unchanged): `)) fail(`each failed file named: ${r.stderr}`);
		if (!new RegExp(`hook wiring failed for ${escapeRe(settings)} \\(EACCES[^)]*\\) and ${escapeRe(hooksJson)} \\(`).test(r.stderr)) fail(`the summary names both files and their reasons: ${r.stderr}`);
		if (run("--calls", "/x/anything.ts").status !== 0) fail("an unreadable config keeps every link");
		chmodSync(settings, 0o644);
		rmSync(hooksJson);
		r = run("--check");
		if (!/MISSING Cursor beforeShellExecution/.test(r.stdout) || !/STALE Claude Code Stop/.test(r.stdout) || existsSync(hooksJson)) fail(`--check reports and writes nothing: ${r.stdout}`);
	} finally {
		rmSync(T, { recursive: true, force: true });
	}
	console.log("selftest ok: fresh wiring, rerun, in-place rewrite, the user's notify entries, --calls, failed files");
	return 0;
}

if (import.meta.main) {
	const [a, b] = process.argv.slice(2);
	if (a === "--selftest") process.exitCode = selftest();
	else if (a === "--calls" && b) process.exitCode = calls(b) ? 0 : 1;
	else if (a === undefined || a === "--check") process.exitCode = rewire(a === "--check");
	else {
		console.error("usage: node wire-hooks.ts [--check] | --calls <file> | --selftest");
		process.exitCode = 2;
	}
}
