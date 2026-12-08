#!/usr/bin/env node
/*
sessions.ts - the one reader of pi and Claude Code session logs (recur.ts scores through it), and the real-input
corpus for code that parses what agents typed.

    sessions.ts bash [--grep <regex>] [--since <N>d] [--output] [--home <dir>]
    sessions.ts --selftest

`bash` prints one JSON line per bash call in every session under <home>/.pi/agent/sessions and
<home>/.claude/projects (subagents included): {file, line, at, session, cwd, sub, command, error}, plus `output` (the
result's first 2000 characters) with --output. --grep keeps the calls whose command matches a JavaScript regex,
--since keeps the session files written in the last N days. stderr ends with `<calls> calls in <files> session files`.
Example: every grind.sh call of the last 30 days, with its result:
    node sessions.ts bash --grep 'grind\.sh' --since 30d --output > /tmp/grind-calls.jsonl
*/
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileLines, isDict } from "../../../hooks/overrides.ts";

/** A tool call: its line (1-based), time, call id, tool name, arguments, and the command when it is a bash call. */
export type Tool = { line: number; at: string; id: unknown; name: string; args: unknown; command: string | null };
export type Result = { error: boolean; output: string; at: string };
/** A message the user typed; `sidechain` marks a Claude Code subagent's brief. */
export type Ask = { line: number; at: string; text: string; sidechain: boolean };
export type Session = { cwd: string; id: string; tools: Tool[]; results: Map<unknown, Result>; asks: Ask[] };

/** The text of a message or tool result content. */
export function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((b) => (isDict(b) ? (b.text ?? "") : String(b))).join("\n");
	return "";
}

/** One session file, pi's or Claude Code's: its cwd and id (pi's header, Claude Code's first entry), tool calls in
 * order, results by call id, and the user's own messages. */
export function readSession(file: string): Session {
	const s: Session = { cwd: "", id: "", tools: [], results: new Map(), asks: [] };
	fileLines(file).forEach((raw, i) => {
		const n = i + 1;
		let e: any;
		try {
			e = JSON.parse(raw);
		} catch {
			return;
		}
		if (!isDict(e)) return;
		const at: string = e.timestamp || "";
		if (!s.cwd && typeof e.cwd === "string") s.cwd = e.cwd;
		const id = e.type === "session" ? e.id : e.sessionId;
		if (!s.id && typeof id === "string") s.id = id;
		const m = e.message || {};
		if (!isDict(m)) return;
		const { role, content } = m;
		if (e.type === "message") { // pi
			if (role === "assistant" && Array.isArray(content)) {
				for (const b of content) {
					if (b?.type !== "toolCall") continue;
					const command = b.name === "bash" ? String((b.arguments || {}).command ?? "") : null;
					s.tools.push({ line: n, at, id: b.id, name: b.name, args: b.arguments, command });
				}
			} else if (role === "toolResult") {
				s.results.set(m.toolCallId, { error: Boolean(m.isError), output: text(content), at });
			} else if (role === "user") {
				s.asks.push({ line: n, at, text: text(content), sidechain: false });
			}
		} else if (e.type === "assistant" && Array.isArray(content)) { // Claude Code
			for (const b of content) {
				if (b?.type !== "tool_use") continue;
				const command = b.name === "Bash" ? String((b.input || {}).command ?? "") : null;
				s.tools.push({ line: n, at, id: b.id, name: b.name, args: b.input, command });
			}
		} else if (e.type === "user") {
			if (Array.isArray(content) && content.some((b) => isDict(b) && b.type === "tool_result")) {
				for (const b of content) {
					if (isDict(b) && b.type === "tool_result") s.results.set(b.tool_use_id, { error: Boolean(b.is_error), output: text(b.content), at });
				}
			} else {
				const origin = e.origin || {};
				if (!e.isMeta && ("kind" in origin ? origin.kind : "human") === "human") {
					s.asks.push({ line: n, at, text: text(content), sidechain: Boolean(e.isSidechain) });
				}
			}
		}
	});
	return s;
}

/** Every *.jsonl under root, not through symlinked folders, ordered part by part. */
export function sessionFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.name.endsWith(".jsonl")) out.push(p);
		}
	};
	if (fs.existsSync(root)) walk(root);
	const parts = (p: string) => path.relative(root, p).split("/");
	return out.sort((a, b) => {
		const [x, y] = [parts(a), parts(b)];
		for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
		return x.length - y.length;
	});
}

/** The session roots of both harnesses under a home. */
export const sessionRoots = (home: string) => [path.join(home, ".pi/agent/sessions"), path.join(home, ".claude/projects")];

function bash(a: string[]): number {
	const opts = new Map<string, string>();
	for (let i = 0; i < a.length; i++) {
		if (a[i] === "--output") opts.set("--output", "1");
		else if (["--grep", "--since", "--home"].includes(a[i]) && i + 1 < a.length) opts.set(a[i], a[++i]);
		else return usage(`unknown argument ${a[i]}`);
	}
	let re: RegExp | null = null;
	try {
		re = opts.has("--grep") ? new RegExp(opts.get("--grep")!) : null;
	} catch (err) {
		return usage(`--grep: ${(err as Error).message}`);
	}
	const since = opts.get("--since");
	if (since && !/^\d+d$/.test(since)) return usage("--since takes days, like 30d");
	const after = since ? Date.now() - Number(since.slice(0, -1)) * 86400000 : 0;
	const home = path.resolve(opts.get("--home") ?? os.homedir());
	let calls = 0, files = 0;
	for (const root of sessionRoots(home)) {
		for (const file of sessionFiles(root)) {
			if (fs.statSync(file).mtimeMs < after) continue;
			files++;
			const s = readSession(file);
			const sub = file.split(path.sep).includes("subagents") || s.asks.some((x) => x.sidechain);
			for (const t of s.tools) {
				if (t.command === null || (re && !re.test(t.command))) continue;
				const r = s.results.get(t.id);
				const row: Record<string, unknown> = { file, line: t.line, at: t.at, session: s.id, cwd: s.cwd, sub, command: t.command, error: r?.error ?? null };
				if (opts.has("--output")) row.output = r ? Array.from(r.output.slice(0, 4000)).slice(0, 2000).join("") : null;
				process.stdout.write(JSON.stringify(row) + "\n");
				calls++;
			}
		}
	}
	console.error(`${calls} calls in ${files} session files`);
	return 0;
}

function usage(why: string): number {
	console.error(`sessions.ts: ${why}\nusage: sessions.ts bash [--grep <regex>] [--since <N>d] [--output] [--home <dir>] | --selftest`);
	return 2;
}

function selftest(): number {
	const t = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-"));
	const jl = (p: string, rows: unknown[]) => {
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, rows.map((r) => JSON.stringify(r) + "\n").join(""));
	};
	jl(path.join(t, ".pi/agent/sessions/--p--/a.jsonl"), [
		{ type: "session", id: "pi-1", timestamp: "2026-01-05T00:00:00Z", cwd: "/w/p" },
		{ type: "message", timestamp: "2026-01-05T00:00:01Z", message: { role: "user", content: [{ type: "text", text: "build it" }] } },
		{ type: "message", timestamp: "2026-01-05T00:00:02Z", message: { role: "assistant", content: [
			{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "$G set $T done" } },
			{ type: "toolCall", id: "c2", name: "read", arguments: { path: "x.md" } }] } },
		{ type: "message", timestamp: "2026-01-05T00:00:03Z", message: { role: "toolResult", toolCallId: "c1", isError: true, content: [{ type: "text", text: "07-x.md: not done" }] } },
		"not json",
	]);
	jl(path.join(t, ".claude/projects/-p/b.jsonl"), [
		{ type: "user", sessionId: "cc-1", cwd: "/w/q", timestamp: "2026-01-06T00:00:00Z", message: { role: "user", content: "go" } },
		{ type: "assistant", sessionId: "cc-1", timestamp: "2026-01-06T00:00:01Z", message: { role: "assistant", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "ls" } }] } },
		{ type: "user", sessionId: "cc-1", timestamp: "2026-01-06T00:00:02Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "a\nb" }] } },
	]);
	jl(path.join(t, ".pi/agent/sessions/subagents/pi-1/old.jsonl"), [
		{ type: "message", timestamp: "2025-01-01T00:00:00Z", message: { role: "assistant", content: [{ type: "toolCall", id: "o1", name: "bash", arguments: { command: "echo old" } }] } },
	]);
	const old = path.join(t, ".pi/agent/sessions/subagents/pi-1/old.jsonl");
	fs.utimesSync(old, new Date("2025-01-01"), new Date("2025-01-01"));
	const bad: string[] = [];
	const check = (name: string, ok: boolean, got: unknown) => { if (!ok) bad.push(`${name}: ${JSON.stringify(got)}`); };

	const s = readSession(path.join(t, ".pi/agent/sessions/--p--/a.jsonl"));
	check("pi header gives cwd and id", s.cwd === "/w/p" && s.id === "pi-1", [s.cwd, s.id]);
	check("pi tools in order, bash command only for bash", s.tools.map((x) => x.command).join("|") === "$G set $T done|", s.tools);
	check("pi result by call id", s.results.get("c1")?.error === true && s.results.get("c1")?.output === "07-x.md: not done", [...s.results]);
	check("pi user message", s.asks.length === 1 && s.asks[0].text === "build it" && s.asks[0].line === 2, s.asks);

	const run = (...a: string[]) => spawnSync(process.execPath, [import.meta.filename, "bash", "--home", t, ...a], { encoding: "utf8" });
	const rows = (r: ReturnType<typeof run>) => r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
	const all = run();
	check("bash lists both harnesses' calls, subagents marked", all.status === 0 && rows(all).map((r) => `${r.command}:${r.session}:${r.cwd}:${r.error}:${r.sub}`).join(" ")
		=== "$G set $T done:pi-1:/w/p:true:false echo old:::null:true ls:cc-1:/w/q:false:false", rows(all));
	check("bash counts on stderr", /3 calls in 3 session files\n$/.test(all.stderr), all.stderr);
	const g = run("--grep", "set \\$T", "--output");
	check("--grep and --output", rows(g).length === 1 && rows(g)[0].output === "07-x.md: not done", rows(g));
	const since = run("--since", "30000d");
	const recent = run("--since", "1d");
	check("--since drops old session files", rows(since).length === 3 && rows(recent).length === 2, [rows(since).length, rows(recent).length]);
	const u = run("--since", "2w");
	check("a bad --since is a usage error", u.status === 2 && /usage:/.test(u.stderr), u.stderr);
	fs.rmSync(t, { recursive: true, force: true });
	if (bad.length) {
		console.log("selftest FAIL: " + bad.join("; "));
		return 1;
	}
	console.log("selftest ok: 9 checks");
	return 0;
}

if (import.meta.main) {
	const a = process.argv.slice(2);
	process.exitCode = a[0] === "--selftest" ? selftest() : a[0] === "bash" ? bash(a.slice(1)) : usage("pick a command");
}
