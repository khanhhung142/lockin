/**
 * Wrapper around `rtk hook <tool>`, rtk's command rewrite for token savings. Shared by Claude Code and Cursor
 * (pi uses rtk's own extension).
 *
 *   --claude    PreToolUse JSON on stdin; prints `rtk hook claude`'s answer
 *   --cursor    preToolUse JSON on stdin; prints `rtk hook cursor`'s answer
 *   --selftest  run the asserts below
 *
 * Skips the rewrite in auto permission mode: there the server reviews the Bash call first, and a hook that changes the
 * input afterwards gets the call refused or re-classified (one extra model turn, far more than the ~100 tokens rtk
 * saves). See rtk-ai/rtk#4627.
 * Fail-open, exit 0 always: any problem (no `rtk` binary, an rtk error, bad JSON) means no rewrite, so the original
 * command runs untouched; Claude Code gets no output, Cursor gets `{}`, the answer rtk itself gives for no rewrite.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export function rewrite(raw: string, tool: "claude" | "cursor", rtk = "rtk"): string {
	const none = tool === "cursor" ? "{}\n" : "";
	try {
		if (JSON.parse(raw)?.permission_mode === "auto") return none;
		const r = spawnSync(rtk, ["hook", tool], { input: raw, encoding: "utf8", timeout: 10_000 });
		return r.status === 0 && r.stdout ? r.stdout : none;
	} catch {
		return none;
	}
}

function selftest(): number {
	const eq = (got: unknown, want: unknown, what: string) => {
		if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
	};
	const T = mkdtempSync(join(tmpdir(), "rtk-"));
	const fake = (name: string, body: string) => {
		const p = join(T, name);
		writeFileSync(p, `#!/bin/sh\n${body}\n`);
		chmodSync(p, 0o755);
		return p;
	};
	// Echoes its args and stdin back, so the test sees what rtk was asked.
	const echo = fake("rtk-echo", `printf '%s|' "$@"; cat`);
	const called = join(T, "called");
	const spy = fake("rtk-spy", `touch '${called}'; echo rewritten`);
	const failing = fake("rtk-fail", "echo partial; exit 1");
	const silent = fake("rtk-silent", "exit 0");
	const input = JSON.stringify({ tool_input: { command: "git status" }, permission_mode: "default" });

	eq(rewrite(input, "claude", echo), `hook|claude|${input}`, "claude: rtk hook claude gets stdin, its output passes through");
	eq(rewrite(input, "cursor", echo), `hook|cursor|${input}`, "cursor: rtk hook cursor");
	const auto = JSON.stringify({ tool_input: { command: "git status" }, permission_mode: "auto" });
	eq(rewrite(auto, "claude", spy), "", "auto mode: no rewrite");
	eq(rewrite(auto, "cursor", spy), "{}\n", "auto mode, cursor: {}");
	let ran = true;
	try {
		readFileSync(called);
	} catch {
		ran = false;
	}
	eq(ran, false, "auto mode never runs rtk");
	eq(rewrite(input, "claude", join(T, "no-such-rtk")), "", "no rtk binary: no output");
	eq(rewrite(input, "cursor", join(T, "no-such-rtk")), "{}\n", "no rtk binary, cursor: {}");
	eq(rewrite(input, "claude", failing), "", "rtk error: no output, even when it printed");
	eq(rewrite(input, "claude", silent), "", "rtk says nothing: nothing");
	eq(rewrite("not json", "claude", echo), "", "bad JSON: no output");
	eq(rewrite("", "cursor", echo), "{}\n", "empty stdin, cursor: {}");
	// As a real process with no rtk on PATH: exit 0, no output.
	const p = spawnSync(process.execPath, [import.meta.filename, "--claude"], { input, encoding: "utf8", env: { ...process.env, PATH: T } });
	eq([p.status, p.stdout, p.stderr], [0, "", ""], "process without rtk on PATH");
	rmSync(T, { recursive: true, force: true });
	console.log("selftest ok: pass-through, auto mode, missing rtk, rtk error, bad JSON");
	return 0;
}

function main(): number {
	const mode = process.argv[2];
	if (mode === "--selftest") return selftest();
	let raw = "";
	try {
		raw = readFileSync(0, "utf8");
	} catch {}
	process.stdout.write(rewrite(raw, mode === "--cursor" ? "cursor" : "claude"));
	return 0;
}

if (import.meta.main) process.exitCode = main();
