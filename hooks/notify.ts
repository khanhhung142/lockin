/**
 * Telegram ping when an agent stops after a long turn. Shared by Claude Code, Cursor and pi.
 *
 *   notify.ts start <tool>   stdin = hook JSON; remembers when this session's turn began
 *   notify.ts stop <tool>    stdin = hook JSON; pings if the turn ran >= NOTIFY_MIN_SECONDS (default 300)
 *   notify.ts now <tool>     stdin = hook JSON; pings immediately (permission prompt, blocked agent)
 *   notify.ts say <who>      stdin = plain text; sends it as is (a skill reporting to the user, e.g. grind)
 *   notify.ts --selftest     run the asserts below, no network
 *
 * Session key: session_id (Claude Code) | conversation_id (Cursor) | key (pi).
 * Message: last_assistant_message | message | last assistant text in transcript_path.
 * State: one file per session under ~/.agents/hooks/.turns/ holding the turn's start time.
 * Credentials: ~/.agents/hooks/telegram.json {"token": ..., "chat": ...}, never in this repo; without it nothing is sent.
 * Always exits 0: a failed ping never fails the agent.
 */
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";

type Json = Record<string, unknown>;
type Post = (url: string, body: URLSearchParams) => Promise<{ ok: boolean; status: number }>;
type Note = (line: string) => void;
export type Opts = { dir?: string; now?: () => number; min?: number; cwd?: string; post?: Post; note?: Note };

const DIR = join(homedir(), ".agents", "hooks");
const stderr: Note = (line) => process.stderr.write(`notify: ${line}\n`);
// Node tries IPv6 then IPv4 with 250 ms per address; api.telegram.org answers slower than that here, so every
// attempt timed out (ETIMEDOUT) while curl worked (2026-12-18).
setDefaultAutoSelectFamilyAttemptTimeout(2000);
const telegram: Post = (url, body) => fetch(url, { method: "POST", body, signal: AbortSignal.timeout(10_000) });

// Code points, not UTF-16 units, so an emoji is never cut in half (Python's str slicing).
const head = (s: string, n: number) => Array.from(s).slice(0, n).join("");
const tail = (s: string, n: number) => Array.from(s).slice(-n).join("");
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

export function keyOf(d: Json): string {
	const k = d.session_id || d.conversation_id || d.key || "default";
	return head(String(k).replace(/[^\p{L}\p{N}_-]/gu, ""), 80) || "default";
}

export function fmt(sec: number): string {
	const m = Math.floor((sec % 3600) / 60);
	return sec >= 3600 ? `${Math.floor(sec / 3600)}h${String(m).padStart(2, "0")}m` : `${Math.floor(sec / 60)}m`;
}

/** The last assistant text: the hook's own field, else the newest assistant line in the transcript's last 200 kB. */
export function lastText(d: Json): string {
	const msg = d.last_assistant_message || d.message;
	if (msg) return String(msg);
	const path = d.transcript_path;
	if (typeof path !== "string" || !existsSync(path)) return "";
	let lines: string[];
	try {
		const fd = openSync(path, "r");
		const size = fstatSync(fd).size;
		const buf = Buffer.alloc(Math.min(size, 200_000));
		readSync(fd, buf, 0, buf.length, size - buf.length);
		closeSync(fd);
		lines = buf.toString("utf8").split(/\r\n|\n|\r/);
	} catch {
		return "";
	}
	for (const line of lines.reverse()) {
		let e: Json;
		try {
			e = obj(JSON.parse(line));
		} catch {
			continue;
		}
		const m = obj(e.message);
		if ((e.type || e.role || m.role) !== "assistant") continue;
		const c = m.content ?? "";
		const texts = typeof c === "string" ? [c] : Array.isArray(c) ? c.map(obj).filter((x) => x.type === "text").map((x) => String(x.text ?? "")) : [];
		const t = texts.filter(Boolean).join("\n").trim();
		if (t) return t;
	}
	return "";
}

/** Send to the user's Telegram bot; silent without credentials, a note (stderr by default) when the send fails. */
export async function send(text: string, dir = DIR, post: Post = telegram, note: Note = stderr): Promise<void> {
	const creds = join(dir, "telegram.json");
	if (!existsSync(creds)) return;
	try {
		const cfg = obj(JSON.parse(readFileSync(creds, "utf8")));
		if (!cfg.token || !cfg.chat) throw new Error(`${creds} needs "token" and "chat"`);
		const r = await post(`https://api.telegram.org/bot${cfg.token}/sendMessage`, new URLSearchParams({ chat_id: String(cfg.chat), text: head(text, 4000) }));
		if (!r.ok) throw new Error(`HTTP ${r.status}`);
	} catch (e) {
		note((e as Error).message);
	}
}

/** NOTIFY_MIN_SECONDS in seconds: unset is 300, and so is an empty or invalid value, with one note saying so. */
export function minSeconds(v: string | undefined, note: Note = stderr): number {
	if (v === undefined) return 300;
	const n = Number(v);
	if (v.trim() !== "" && Number.isFinite(n) && n >= 0) return n;
	note(`NOTIFY_MIN_SECONDS=${JSON.stringify(v)} is not a number of seconds; using 300`);
	return 300;
}

/** Run one hook call; returns what goes to stdout. */
export async function run(args: string[], stdin: string, o: Opts = {}): Promise<string> {
	const dir = o.dir ?? DIR;
	const now = o.now ?? (() => Date.now() / 1000);
	const cwd0 = o.cwd ?? process.cwd();
	const say = (text: string) => send(text, dir, o.post, o.note);
	const [mode = "now", tool = "agent"] = args;
	if (mode === "say") {
		const text = stdin.trim();
		if (text) await say(`📋 ${tool} - ${basename(cwd0)}\n\n${text}`);
		return "";
	}
	let d: Json = {};
	try {
		d = obj(JSON.parse(stdin));
	} catch {}
	const state = join(dir, ".turns");
	mkdirSync(state, { recursive: true });
	const stamp = join(state, keyOf(d));
	const cwd = String(d.cwd || (Array.isArray(d.workspace_roots) && d.workspace_roots[0]) || cwd0);
	const where = basename(cwd.replace(/\/+$/, "")) || cwd;

	if (mode === "start") writeFileSync(stamp, String(now()));
	else if (mode === "stop") {
		let began: number;
		try {
			began = parseFloat(readFileSync(stamp, "utf8"));
		} catch {
			return ""; // no start mark: short or unknown turn, stay quiet
		}
		rmSync(stamp, { force: true });
		const took = now() - began;
		if (took >= (o.min ?? minSeconds(process.env.NOTIFY_MIN_SECONDS, o.note))) await say(`🤖 ${tool} stopped after ${fmt(took)} - ${where}\n\n${tail(lastText(d), 1500)}`);
	} else await say(`⏸ ${tool} waiting - ${where}\n\n${tail(lastText(d), 1500)}`);
	// Cursor reads JSON on stdout; beforeSubmitPrompt needs continue=true.
	return tool === "cursor" ? JSON.stringify(mode === "start" ? { continue: true } : {}) + "\n" : "";
}

async function selftest(): Promise<number> {
	globalThis.fetch = () => Promise.reject(new Error("selftest must not touch the network"));
	const eq = (got: unknown, want: unknown, what: string) => {
		if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
	};
	const T = mkdtempSync(join(tmpdir(), "notify-"));
	const dir = join(T, "hooks");
	mkdirSync(dir);
	writeFileSync(join(dir, "telegram.json"), JSON.stringify({ token: "TOKEN", chat: 42 }));
	const sent: { url: string; chat: string | null; text: string | null }[] = [];
	const post: Post = async (url, body) => (sent.push({ url, chat: body.get("chat_id"), text: body.get("text") }), { ok: true, status: 200 });
	let clock = 1000;
	const o: Opts = { dir, post, now: () => clock, min: 300, cwd: "/work/proj" };
	const texts = () => sent.splice(0).map((s) => s.text);

	// Session key from each harness's JSON.
	eq(keyOf({ session_id: "abc-123" }), "abc-123", "Claude Code session_id");
	eq(keyOf({ conversation_id: "conv_9" }), "conv_9", "Cursor conversation_id");
	eq(keyOf({ key: "pi-77" }), "pi-77", "pi key");
	eq(keyOf({}), "default", "no key");
	eq(keyOf({ session_id: "../a/b:c" }), "abc", "path characters dropped");
	eq(keyOf({ session_id: "x".repeat(100) }).length, 80, "key capped at 80");

	// start/stop timing: a short turn stays quiet and clears its mark, a long one pings once with the message.
	const claude = JSON.stringify({ session_id: "s1", cwd: "/work/shop/", last_assistant_message: "All green." });
	eq(await run(["start", "claude"], claude, o), "", "claude start prints nothing");
	eq(existsSync(join(dir, ".turns", "s1")), true, "start leaves a mark");
	clock += 299;
	await run(["stop", "claude"], claude, o);
	eq(texts(), [], "a 299 s turn stays quiet");
	eq(existsSync(join(dir, ".turns", "s1")), false, "stop clears the mark");
	await run(["stop", "claude"], claude, o);
	eq(texts(), [], "stop without a start mark stays quiet");
	await run(["start", "claude"], claude, o);
	clock += 360;
	await run(["stop", "claude"], claude, o);
	eq(texts(), ["🤖 claude stopped after 6m - shop\n\nAll green."], "a 6-minute turn pings");
	eq(sent.length, 0, "one ping");
	await run(["start", "claude"], claude, o);
	clock += 3720;
	await run(["stop", "claude"], claude, o);
	eq(texts(), ["🤖 claude stopped after 1h02m - shop\n\nAll green."], "hours format");
	await run(["start", "claude"], claude, { ...o, min: 60 });
	clock += 61;
	await run(["stop", "claude"], claude, { ...o, min: 60 });
	eq(texts().length, 1, "NOTIFY_MIN_SECONDS lowers the bar");
	const warned: string[] = [];
	const warn = (l: string) => warned.push(l);
	eq([minSeconds(undefined, warn), minSeconds("60", warn), minSeconds("0", warn), minSeconds("90.5", warn)], [300, 60, 0, 90.5], "NOTIFY_MIN_SECONDS values");
	eq([minSeconds("", warn), minSeconds(" ", warn), minSeconds("5m", warn), minSeconds("-1", warn)], [300, 300, 300, 300], "empty or invalid: the default");
	eq(warned, ['NOTIFY_MIN_SECONDS="" is not a number of seconds; using 300', 'NOTIFY_MIN_SECONDS=" " is not a number of seconds; using 300', 'NOTIFY_MIN_SECONDS="5m" is not a number of seconds; using 300', 'NOTIFY_MIN_SECONDS="-1" is not a number of seconds; using 300'], "one note per invalid value");

	// Cursor: JSON on stdout, folder from workspace_roots, keyed by conversation_id.
	const cursor = JSON.stringify({ conversation_id: "c1", workspace_roots: ["/work/app"] });
	eq(await run(["start", "cursor"], cursor, o), '{"continue":true}\n', "cursor start answers continue");
	eq(existsSync(join(dir, ".turns", "c1")), true, "cursor mark keyed by conversation_id");
	clock += 400;
	eq(await run(["stop", "cursor"], cursor, o), "{}\n", "cursor stop answers {}");
	eq(texts(), ["🤖 cursor stopped after 6m - app\n\n"], "cursor ping names the workspace");

	// pi: keyed by key, message passed in.
	await run(["start", "pi"], JSON.stringify({ key: "pi-5", cwd: "/work/pi" }), o);
	eq(existsSync(join(dir, ".turns", "pi-5")), true, "pi mark keyed by key");

	// now: pings at once, last assistant text from the transcript (Claude Code and Cursor line shapes), capped at 1500.
	const tr = join(T, "t.jsonl");
	writeFileSync(tr, [
		{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "older" }] } },
		{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Need your OK " + "x".repeat(2000) }, { type: "tool_use" }] } },
		{ type: "user", message: { role: "user", content: "later user line" } },
		"not json",
	].map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
	await run(["now", "claude"], JSON.stringify({ session_id: "s2", cwd: "/work/shop", transcript_path: tr }), o);
	const [waiting] = texts();
	eq(waiting!.startsWith("⏸ claude waiting - shop\n\n"), true, "now pings at once");
	eq(Array.from(waiting!.split("\n\n")[1]).length, 1500, "message tail capped at 1500");
	eq(lastText({ transcript_path: tr }).startsWith("Need your OK"), true, "newest assistant text");
	writeFileSync(tr, JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "cursor says" }] } }));
	eq(lastText({ transcript_path: tr }), "cursor says", "Cursor line shape");
	eq(lastText({ transcript_path: join(T, "missing") }), "", "missing transcript");
	await run([], "not json", o);
	eq(texts(), ["⏸ agent waiting - proj\n\n"], "no args, bad JSON: now, agent, cwd");

	// say: plain text as is, from the current folder; empty text sends nothing.
	await run(["say", "grind"], "  run done\n", o);
	eq(texts(), ["📋 grind - proj\n\nrun done"], "say");
	await run(["say", "grind"], " \n", o);
	eq(texts(), [], "empty say sends nothing");
	eq(sent.length, 0, "nothing left");

	// The message goes to the configured chat, capped at 4000 code points.
	await send("🙂".repeat(5000), dir, post);
	const [one] = sent.splice(0);
	eq([one.url, one.chat, Array.from(one.text!).length], ["https://api.telegram.org/botTOKEN/sendMessage", "42", 4000], "send");

	// Missing credentials: nothing sent, no network, exit 0 and silent, also as a real process under a bare HOME.
	rmSync(join(dir, "telegram.json"));
	await run(["say", "grind"], "hi", o);
	await send("hi", dir, post);
	eq(sent.length, 0, "no credentials, no send");
	const home = join(T, "home");
	mkdirSync(home);
	for (const [args, input] of [[["say", "x"], "hello"], [["now", "claude"], "{}"], [["start", "cursor"], "{}"]] as const) {
		const p = spawnSync(process.execPath, [import.meta.filename, ...args], { input, encoding: "utf8", env: { ...process.env, HOME: home } });
		eq([p.status, p.stderr], [0, ""], `process ${args.join(" ")} without credentials`);
	}
	// A broken credentials file or a refused send is a note on stderr, never a failure.
	const notes: string[] = [];
	const note = (l: string) => notes.push(l.replace(/\/\S+\//, ""));
	writeFileSync(join(dir, "telegram.json"), JSON.stringify({ token: "T" }));
	await send("hi", dir, post, note);
	writeFileSync(join(dir, "telegram.json"), JSON.stringify({ token: "T", chat: 1 }));
	await send("hi", dir, async () => ({ ok: false, status: 401 }), note);
	await run(["now", "claude"], "{}", { ...o, post: () => Promise.reject(new Error("offline")), note });
	eq(sent.length, 0, "an incomplete file sends nothing");
	eq(notes, ['telegram.json needs "token" and "chat"', "HTTP 401", "offline"], "failure notes");
	rmSync(T, { recursive: true, force: true });
	console.log("selftest ok: key, timing, cursor, pi, now, say, credentials");
	return 0;
}

async function main(): Promise<number> {
	if (process.argv[2] === "--selftest") return selftest();
	try {
		process.stdout.write(await run(process.argv.slice(2), readFileSync(0, "utf8")));
	} catch (e) {
		stderr((e as Error).message); // never fail the agent because a ping failed
	}
	return 0;
}

if (import.meta.main) process.exitCode = await main();
