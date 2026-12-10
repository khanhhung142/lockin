#!/usr/bin/env node
/*
sessions.ts - the one reader of pi and Claude Code session logs (recur.ts scores through it), and the real-input
corpus for code that parses what agents typed.

    sessions.ts bash [--grep <regex>] [--since <N>d] [--output] [--home <dir>]
    sessions.ts asks [--after <ISO time>] [--home <dir>] <session id>...
    sessions.ts --selftest

`bash` prints one JSON line per bash call in every session under <home>/.pi/agent/sessions and
<home>/.claude/projects (subagents included): {file, line, at, session, cwd, sub, command, error}, plus `output` (the
result's first 2000 characters) with --output. --grep keeps the calls whose command matches a JavaScript regex,
--since keeps the session files written in the last N days. stderr ends with `<calls> calls in <files> session files`.
`asks` prints the user's own messages in the sessions with those ids (a pi file named `<time>_<id>.jsonl`, a Claude Code
file `<id>.jsonl`), oldest first, sent at or after --after: one line each, `<time> <session id> <text>`, the text on one
line and cut to 300 characters. grind.sh status shows a run's with it, so a resumed orchestrator reads what the user asked.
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
/**
 * One model request with its token usage: a reply, or a pi cache warming refresh (`warm`). `prompt` marks the first reply
 * after a user message, `compacted` the first after a compaction; `tools` are the reply's tool calls (bash as
 * `bash:<first two words>`), `diags` pi's request diagnostics (thread_not_found, prefix_binding_mismatch). `cost` is pi's
 * own price; Claude Code logs none, and `sidechain` marks its subagent lines.
 */
export type Call = {
	line: number; at: string; model: string; input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number;
	cost?: number; warm: boolean; prompt: boolean; compacted: boolean; sidechain: boolean; tools: string[]; diags: string[];
};
export type Session = { cwd: string; id: string; tools: Tool[]; results: Map<unknown, Result>; asks: Ask[]; calls: Call[] };

const toolName = (name: string, command: string | null) =>
	command === null ? name : "bash:" + command.replace(/^cd \S+ *(&&|;) */, "").split(/\s+/).slice(0, 2).join(" ").slice(0, 40);

/** The text of a message or tool result content. */
export function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((b) => (isDict(b) ? (b.text ?? "") : String(b))).join("\n");
	return "";
}

/** One session file, pi's or Claude Code's: its cwd and id (pi's header, Claude Code's first entry), tool calls in
 * order, results by call id, and the user's own messages. */
export function readSession(file: string): Session {
	const s: Session = { cwd: "", id: "", tools: [], results: new Map(), asks: [], calls: [] };
	let prompt = false, compacted = false;
	const seen = new Set<string>(); // Claude Code repeats a reply's usage on every content block's line
	const call = (n: number, at: string, model: unknown, u: any, extra: Partial<Call>) => {
		s.calls.push({
			line: n, at, model: String(model ?? ""), warm: false, prompt, compacted, sidechain: false, tools: [], diags: [], ...extra,
			input: u.input ?? u.input_tokens ?? 0, output: u.output ?? u.output_tokens ?? 0,
			cacheRead: u.cacheRead ?? u.cache_read_input_tokens ?? 0, cacheWrite: u.cacheWrite ?? u.cache_creation_input_tokens ?? 0,
			cacheWrite1h: u.cacheWrite1h ?? u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
		});
		if (!extra.warm) prompt = compacted = false;
	};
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
		if (e.type === "compaction" || (e.type === "system" && e.subtype === "compact_boundary")) compacted = true;
		if (e.type === "usage" && isDict(e.usage)) call(n, at, e.model, e.usage, { warm: true, cost: e.usage.cost?.total });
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
			}
			if (role === "assistant" && isDict(m.usage)) {
				const tools = Array.isArray(content) ? content.filter((b) => b?.type === "toolCall").map((b) => toolName(b.name, b.name === "bash" ? String((b.arguments || {}).command ?? "") : null)) : [];
				const diags = (m.diagnostics ?? []).flatMap((d: any) => d.details?.transformations?.map((x: any) => x.reason) ?? [d.details?.reason ?? d.type]);
				call(n, at, m.model, m.usage, { cost: m.usage.cost?.total, tools, diags: [...new Set<string>(diags)] });
			} else if (role === "toolResult") {
				s.results.set(m.toolCallId, { error: Boolean(m.isError), output: text(content), at });
			} else if (role === "user") {
				prompt = true;
				s.asks.push({ line: n, at, text: text(content), sidechain: false });
			}
		} else if (e.type === "assistant" && Array.isArray(content)) { // Claude Code
			const tools: string[] = [];
			for (const b of content) {
				if (b?.type !== "tool_use") continue;
				const command = b.name === "Bash" ? String((b.input || {}).command ?? "") : null;
				s.tools.push({ line: n, at, id: b.id, name: b.name, args: b.input, command });
				tools.push(toolName(b.name, command));
			}
			const key = `${m.id}:${e.requestId}`;
			if (isDict(m.usage) && !seen.has(key)) {
				seen.add(key);
				call(n, at, m.model, m.usage, { sidechain: Boolean(e.isSidechain), tools });
			} else if (tools.length) s.calls.at(-1)?.tools.push(...tools);
		} else if (e.type === "user") {
			if (Array.isArray(content) && content.some((b) => isDict(b) && b.type === "tool_result")) {
				for (const b of content) {
					if (isDict(b) && b.type === "tool_result") s.results.set(b.tool_use_id, { error: Boolean(b.is_error), output: text(b.content), at });
				}
			} else {
				const origin = e.origin || {};
				if (!e.isMeta && ("kind" in origin ? origin.kind : "human") === "human") {
					prompt = true;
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

function asks(a: string[]): number {
	let from = 0, home = os.homedir();
	const ids: string[] = [];
	for (let i = 0; i < a.length; i++) {
		if (a[i] === "--after" && i + 1 < a.length) from = Date.parse(a[++i]) || 0;
		else if (a[i] === "--home" && i + 1 < a.length) home = path.resolve(a[++i]);
		else if (a[i].startsWith("--")) return usage(`unknown argument ${a[i]}`);
		else ids.push(a[i]);
	}
	if (!ids.length) return usage("asks needs a session id");
	const rows: [string, string, string][] = [];
	for (const root of sessionRoots(home)) {
		for (const file of sessionFiles(root)) {
			const id = ids.find((x) => path.basename(file) === `${x}.jsonl` || path.basename(file).endsWith(`_${x}.jsonl`));
			if (!id) continue;
			for (const q of readSession(file).asks) {
				const t = q.text.replace(/\s+/g, " ").trim();
				if (!q.sidechain && t && (Date.parse(q.at) || 0) >= from) rows.push([q.at, id, t.length > 300 ? t.slice(0, 297) + "..." : t]);
			}
		}
	}
	for (const r of rows.sort((x, y) => (x[0] < y[0] ? -1 : 1))) console.log(r.join(" "));
	return 0;
}

function usage(why: string): number {
	console.error(`sessions.ts: ${why}\nusage: sessions.ts bash [--grep <regex>] [--since <N>d] [--output] [--home <dir>] | asks [--after <ISO time>] [--home <dir>] <session id>... | --selftest`);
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
			{ type: "toolCall", id: "c2", name: "read", arguments: { path: "x.md" } }], model: "m1",
			usage: { input: 1, output: 2, cacheRead: 100, cacheWrite: 10, cost: { total: 0.5 } },
			diagnostics: [{ type: "anthropic_thread_fallback", details: { reason: "thread_not_found" } }] } },
		{ type: "usage", kind: "cache_warm", timestamp: "2026-01-05T00:04:00Z", model: "m1", usage: { cacheRead: 110, output: 1, cost: { total: 0.01 } } },
		{ type: "message", timestamp: "2026-01-05T00:00:03Z", message: { role: "toolResult", toolCallId: "c1", isError: true, content: [{ type: "text", text: "07-x.md: not done" }] } },
		"not json",
	]);
	jl(path.join(t, ".claude/projects/-p/b.jsonl"), [
		{ type: "user", sessionId: "cc-1", cwd: "/w/q", timestamp: "2026-01-06T00:00:00Z", message: { role: "user", content: "go" } },
		{ type: "assistant", sessionId: "cc-1", requestId: "q1", timestamp: "2026-01-06T00:00:01Z", message: { id: "r1", model: "m2", role: "assistant", content: [{ type: "text", text: "listing" }],
			usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 50, cache_creation_input_tokens: 20, cache_creation: { ephemeral_1h_input_tokens: 20 } } } },
		{ type: "assistant", sessionId: "cc-1", requestId: "q1", timestamp: "2026-01-06T00:00:01Z", message: { id: "r1", model: "m2", role: "assistant", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "ls -la" } }],
			usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 50, cache_creation_input_tokens: 20, cache_creation: { ephemeral_1h_input_tokens: 20 } } } },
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
	const c = s.calls.map((x) => [x.warm, x.prompt, x.cacheRead, x.cacheWrite, x.cost, x.tools.join(","), x.diags.join(",")].join(":")).join(" ");
	check("pi usage: the reply after a prompt with its tools and diagnostics, then a warming refresh", c === "false:true:100:10:0.5:bash:\$G set,read:thread_not_found true:false:110:0:0.01::", c);
	const cc = readSession(path.join(t, ".claude/projects/-p/b.jsonl")).calls;
	check("Claude Code usage once per reply, its 1 h cache writes and tools from every line", cc.length === 1 && cc[0].prompt && cc[0].cacheWrite1h === 20 && cc[0].input === 3 && cc[0].cost === undefined && cc[0].tools.join() === "bash:ls -la", cc);

	const run = (...a: string[]) => spawnSync(process.execPath, [import.meta.filename, "bash", "--home", t, ...a], { encoding: "utf8" });
	const rows = (r: ReturnType<typeof run>) => r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
	const all = run();
	check("bash lists both harnesses' calls, subagents marked", all.status === 0 && rows(all).map((r) => `${r.command}:${r.session}:${r.cwd}:${r.error}:${r.sub}`).join(" ")
		=== "$G set $T done:pi-1:/w/p:true:false echo old:::null:true ls -la:cc-1:/w/q:false:false", rows(all));
	check("bash counts on stderr", /3 calls in 3 session files\n$/.test(all.stderr), all.stderr);
	const g = run("--grep", "set \\$T", "--output");
	check("--grep and --output", rows(g).length === 1 && rows(g)[0].output === "07-x.md: not done", rows(g));
	const since = run("--since", "30000d");
	const recent = run("--since", "1d");
	check("--since drops old session files", rows(since).length === 3 && rows(recent).length === 2, [rows(since).length, rows(recent).length]);
	const u = run("--since", "2w");
	check("a bad --since is a usage error", u.status === 2 && /usage:/.test(u.stderr), u.stderr);
	jl(path.join(t, ".pi/agent/sessions/--p--/2026-01-07T00-00-00-000Z_pi-9.jsonl"), [
		{ type: "session", id: "pi-9", timestamp: "2026-01-07T00:00:00Z", cwd: "/w/p" },
		{ type: "message", timestamp: "2026-01-07T00:00:01.500Z", message: { role: "user", content: [{ type: "text", text: "too early" }] } },
		{ type: "message", timestamp: "2026-01-07T00:00:02.500Z", message: { role: "user", content: [{ type: "text", text: "skip the\n review page" }] } },
	]);
	const q = spawnSync(process.execPath, [import.meta.filename, "asks", "--home", t, "--after", "2026-01-07T00:00:02Z", "pi-9", "cc-1"], { encoding: "utf8" });
	check("asks: the named sessions' user messages from --after on, one line each, oldest first", q.stdout === "2026-01-07T00:00:02.500Z pi-9 skip the review page\n", q.stdout + q.stderr);
	fs.rmSync(t, { recursive: true, force: true });
	if (bad.length) {
		console.log("selftest FAIL: " + bad.join("; "));
		return 1;
	}
	console.log("selftest ok: 12 checks");
	return 0;
}

if (import.meta.main) {
	const a = process.argv.slice(2);
	process.exitCode = a[0] === "--selftest" ? selftest() : a[0] === "bash" ? bash(a.slice(1)) : a[0] === "asks" ? asks(a.slice(1)) : usage("pick a command");
}
