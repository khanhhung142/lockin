// Stand-in for `pi --mode json --print --session-dir ...` used by index.test.mjs.
// Echoes its argv back as one assistant message_end event and tracks concurrency in FAKE_PI_DIR.
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
const task = args[args.indexOf("--") + 1];
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const dir = process.env.FAKE_PI_DIR;
const me = path.join(dir, `running-${process.pid}`);
fs.writeFileSync(me, "");
const running = fs.readdirSync(dir).filter((f) => f.startsWith("running-")).length;
fs.appendFileSync(path.join(dir, "peaks"), `${running}\n`);
// SILENT: one tool call, then nothing (a bash call waiting on a curl with no timeout); STUBBORN also ignores SIGTERM, so it
// lives on 5 s past a stop until its SIGKILL; SLOW finishes after the others; TWICE is SILENT with a second call at 1.5 s.
if (task === "STUBBORN") process.on("SIGTERM", () => {});
if (task === "SILENT" || task === "STUBBORN" || task === "TWICE") {
	fs.rmSync(me); // out of the concurrency count: it outlives its test until session_shutdown
	fs.writeFileSync(path.join(dir, "silent-pid"), String(process.pid));
	console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "c0", toolName: "bash", args: { command: "curl -s http://127.0.0.1:9/hang" } }));
	console.log(JSON.stringify({ type: "usage", kind: "cache_warm" }));
	if (task === "TWICE") setTimeout(() => console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "curl -s http://127.0.0.1:9/again" } })), 1500);
	setInterval(() => {}, 1000);
	await new Promise(() => {});
}
await new Promise((r) => setTimeout(r, task === "SLOW" ? 1200 : 150));
fs.rmSync(me);

const prompt = flag("--append-system-prompt");
const echo = {
	task,
	model: flag("--model") ?? null,
	tools: flag("--tools") ?? null,
	exclude: flag("--exclude-tools") ?? null,
	prompt: prompt ? fs.readFileSync(prompt, "utf8") : null,
	cwd: process.cwd(),
	depth: process.env.LOCKIN_SUBAGENT_DEPTH,
	cacheRetention: process.env.PI_CACHE_RETENTION ?? null,
	sessionDir: flag("--session-dir") ?? null,
	sessionId: flag("--session-id") ?? null,
	name: flag("--name") ?? null,
	noSession: args.includes("--no-session"),
};
if (task === "FAIL") {
	console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" } }));
	process.exit(1);
}
console.log("not json noise from some extension");
console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "src/app.ts" } }));
console.log(
	JSON.stringify({
		type: "message_end",
		message: { role: "assistant", provider: "fake", model: "m", content: [{ type: "text", text: JSON.stringify(echo) }], stopReason: "stop", usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } } },
	}),
);
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
// Simulates an extension holding a handle open (an MCP launcher spawning its server does this).
if (task === "HANG") setInterval(() => {}, 1000);
