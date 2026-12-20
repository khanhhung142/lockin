// Stub-harness tests for index.ts: a fake ExtensionAPI plus fixtures/fake-pi.mjs as the child process.
// Run: node --test index.test.mjs
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import childProcess, { spawnSync } from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

delete process.env.LOCKIN_SUBAGENT_DEPTH; // the suite may itself run inside a subagent, which would shift every depth

const here = path.dirname(new URL(import.meta.url).pathname);
// pi's own dependencies: the managed install (~/.pi/agent/install/releases/<version>/node_modules,
// flat) or a global npm install (<node prefix>/lib/node_modules/@earendil-works/pi-coding-agent/node_modules).
function findPiModules() {
	const candidates = [];
	try {
		const root = path.join(os.homedir(), ".pi", "agent", "install");
		const version = fs.readFileSync(path.join(root, "current-version"), "utf8").trim();
		candidates.push(path.join(root, "releases", version, "node_modules"));
	} catch {}
	candidates.push(path.join(path.dirname(path.dirname(process.execPath)), "lib", "node_modules", "@earendil-works", "pi-coding-agent", "node_modules"));
	const found = candidates.find((dir) => fs.existsSync(path.join(dir, "typebox")));
	if (!found) throw new Error(`pi dependencies not found; looked in:\n${candidates.join("\n")}`);
	return found;
}
const piModules = findPiModules();
registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "typebox") return next(pathToFileURL(path.join(piModules, "typebox", "build", "index.mjs")).href, context);
		if (specifier === "@earendil-works/pi-tui") return next(pathToFileURL(path.join(piModules, "@earendil-works", "pi-tui", "dist", "index.js")).href, context);
		return next(specifier, context);
	},
});

// Isolate ~/.pi/agent/agents and ~/.agents/lockin/models.json.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lockin-home-"));
process.env.HOME = home;
const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "lockin-fakepi-"));
process.env.FAKE_PI_DIR = fakeDir;
process.env.LOCKIN_BOARD_QUIET_MS = "1500"; // the Board's quiet period, 10 min in a real session

const ext = await import(path.join(here, "index.ts"));

/** Runs fn with env var `name` set to `value` (undefined unsets it), then restores the host's value, so a test never depends on or leaks the shell's env. */
async function withEnv(name, value, fn) {
	const saved = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	try {
		return await fn();
	} finally {
		if (saved === undefined) delete process.env[name];
		else process.env[name] = saved;
	}
}

const stale = () => {
	throw new Error("This extension ctx is stale after session replacement or reload.");
};

function harness() {
	const h = { handlers: {}, tools: {}, commands: {}, entries: [], sent: [], messages: [], status: {}, notes: [], widgets: {} };
	ext.default({
		on: (name, fn) => (h.handlers[name] = fn),
		registerTool: (tool) => (h.tools[tool.name] = tool),
		registerCommand: (name, cmd) => (h.commands[name] = cmd),
		appendEntry: (customType, data) => h.entries.push({ type: "custom", customType, data }),
		sendUserMessage: (text, opts) => h.sent.push({ text, opts }),
		sendMessage: (message, opts) => {
			// pi throws on a captured pi once its session is torn down (a reload, /new, /resume, /fork or quit)
			if (h.stale) stale();
			h.messages.push({ message, opts });
		},
	});
	h.ctx = (extra = {}) => ({
		hasUI: true,
		cwd: extra.cwd ?? home,
		model: { provider: "parentprov", id: "parent-model" },
		modelRegistry: { getAvailable: () => [{ provider: "anthropic", id: "claude-opus-5-5" }, { provider: "anthropic", id: "claude-sonnet-5" }] },
		sessionManager: { getBranch: () => extra.branch ?? h.entries, getEntries: () => extra.branch ?? h.entries, getSessionId: () => (h.stale ? stale() : (extra.sessionId ?? "parent-1234")) },
		isIdle: () => true,
		getContextUsage: () => undefined,
		ui: { setStatus: (k, v) => (h.status[k] = v), notify: (m) => h.notes.push(m), confirm: async () => extra.confirm ?? true, setWidget: (k, v) => (h.widgets[k] = v) },
		...extra,
	});
	return h;
}

test("registers subagent tool, lockin command and the needed events", () => {
	const h = harness();
	assert.ok(h.tools.subagent);
	assert.ok(h.commands["lockin"]);
	for (const e of ["session_start", "input", "before_agent_start", "tool_call", "turn_end", "agent_start", "agent_settled", "session_shutdown", "tool_execution_start"]) assert.equal(typeof h.handlers[e], "function");
	// guards.ts owns shell-command guards (shared with Claude Code and Cursor); lockin's tool_call only reads the session
	// (the unloaded-playbook gate), so it never judges a command on its own
	assert.equal(h.handlers.tool_call({ toolName: "bash", input: { command: "go test ./..." } }, h.ctx({ branch: [] })), undefined, "no guard duplication: guards.ts owns shell guards");
});

test("lockin mode: on with task, sticky reminder, off", async () => {
	const h = harness();
	const ctx = h.ctx();
	h.handlers.session_start({}, ctx);
	assert.equal(h.handlers.before_agent_start({ messageType: "user", prompt: "hi" }, { cwd: home }), undefined);

	await h.commands["lockin"].handler("fix the login bug", ctx);
	assert.deepEqual(h.entries.at(-1).data, { enabled: true });
	assert.deepEqual(h.sent, [{ text: "fix the login bug", opts: undefined }]);
	assert.equal(h.status.lockin, "lockin");

	const first = h.handlers.before_agent_start({ messageType: "user", prompt: "fix the login bug" }, { cwd: home });
	assert.equal(first.message.customType, "lockin-reminder");
	assert.equal(first.message.display, false);
	assert.match(first.message.content, /<lockin_skill>\n---\nname: lockin\n[\s\S]*<\/lockin_skill>/);
	assert.match(first.message.content, /<playbook_rules>\n## Rules for every playbook\n/);
	assert.match(first.message.content, /<docs_check>\n[\s\S]*<\/docs_check>/);
	assert.match(first.message.content, /LOCKIN MODE ACTIVE/);

	const second = h.handlers.before_agent_start({ messageType: "user", prompt: "next" }, { cwd: home });
	assert.doesNotMatch(second.message.content, /just turned on/);
	assert.match(second.message.content, /^LOCKIN MODE ACTIVE\. Route this message per the lockin skill \(.*SKILL\.md\): classify, log, follow the playbook or \/grind, todo first\.$/);
	assert.equal(h.handlers.before_agent_start({ messageType: "custom", message: {} }), undefined);

	// Re-running /lockin while on does not ask for another skill read.
	await h.commands["lockin"].handler("another task", ctx);
	assert.doesNotMatch(h.handlers.before_agent_start({ messageType: "user" }, { cwd: home }).message.content, /just turned on/);

	await h.commands["lockin"].handler("off", ctx);
	assert.deepEqual(h.entries.at(-1).data, { enabled: false });
	assert.equal(h.status.lockin, undefined);
	assert.equal(h.handlers.before_agent_start({ messageType: "user", prompt: "x" }, { cwd: home }), undefined);
});

test("lockin mode: no task just arms it; resume restores it; busy agent gets followUp", async () => {
	const h = harness();
	const ctx = h.ctx();
	await h.commands["lockin"].handler("", ctx);
	assert.equal(h.sent.length, 0);
	assert.match(h.notes.at(-1), /Lockin mode on/);

	const resumed = harness();
	resumed.handlers.session_start({}, resumed.ctx({ branch: [{ type: "custom", customType: "lockin-mode", data: { enabled: true } }] }));
	assert.equal(resumed.status.lockin, "lockin");
	assert.match(resumed.handlers.before_agent_start({ messageType: "user" }, { cwd: home }).message.content, /just turned on/);

	const busy = harness();
	await busy.commands["lockin"].handler("task while busy", busy.ctx({ isIdle: () => false }));
	assert.deepEqual(busy.sent[0].opts, { deliverAs: "followUp" });

	const viaSkill = harness();
	viaSkill.handlers.input({ text: "/skill:lockin do x" }, viaSkill.ctx());
	const injected = viaSkill.handlers.before_agent_start({ messageType: "user" }, { cwd: home }).message.content;
	assert.doesNotMatch(injected, /just turned on/, "skill command already loads the skill");
	assert.match(injected, /LOCKIN MODE ACTIVE/);
});

test("request record: a typed prompt goes verbatim to the bound dir's REQUEST.md, an extension's message does not", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lockin-req-"));
	fs.mkdirSync(path.join(home, ".agents/lockin/requests"), { recursive: true });
	fs.writeFileSync(path.join(home, ".agents/lockin/requests/req-1"), JSON.stringify({ dir, hidden: "" }));
	const h = harness();
	await h.handlers.input({ text: "make it blue", source: "interactive" }, h.ctx({ sessionId: "req-1" }));
	await h.handlers.input({ text: "a reminder", source: "extension" }, h.ctx({ sessionId: "req-1" }));
	const doc = fs.readFileSync(path.join(dir, "REQUEST.md"), "utf8");
	assert.match(doc, /, message 1\n\n> make it blue\n$/);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("cold compaction: a typed prompt after the cache expired compacts a 100k+ context first, and never blocks the prompt", async () => {
	const h = harness();
	const old = new Date(Date.now() - 40 * 60_000).toISOString();
	const branch = [{ type: "message", timestamp: old, message: { role: "assistant" } }];
	const compactions = [];
	const ctx = (tokens, fail) => h.ctx({ branch, model: { provider: "anthropic", id: "claude-opus-5-5", promptCache: { short: 300, long: 3600 } }, getContextUsage: () => ({ tokens }), compact: (o) => { compactions.push(o); setTimeout(() => (fail ? o.onError(new Error("Nothing to compact")) : o.onComplete({})), 10); } });
	// The 5 min cache: under the host's PI_CACHE_RETENTION=long the 1 h cache would still be warm at 40 min.
	await withEnv("PI_CACHE_RETENTION", undefined, async () => {
		let settled = false;
		const run = h.handlers.input({ text: "next", source: "interactive" }, ctx(412_000)).then((r) => ((settled = true), r));
		await new Promise((r) => setTimeout(r, 1));
		assert.equal(settled, false, "the prompt waits for the compaction");
		assert.deepEqual(await run, { action: "continue" });
		assert.equal(compactions.length, 1);
		assert.match(h.notes[0], /cache expired \(40 min idle\).*412k tokens/);
		for (const [event, tokens] of [[{ text: "x", source: "extension" }, 412_000], [{ text: "x", source: "interactive", streamingBehavior: "steer" }, 412_000], [{ text: "x", source: "interactive" }, 50_000]]) {
			assert.deepEqual(await h.handlers.input(event, ctx(tokens)), { action: "continue" });
		}
		assert.equal(compactions.length, 1, "extension messages, mid-run steering and small contexts never compact");
		assert.deepEqual(await h.handlers.input({ text: "x", source: "interactive" }, ctx(412_000, true)), { action: "continue" }, "a failed compaction (pi reports it) still sends the prompt");
		assert.equal(compactions.length, 2);
	});
});

test("cache counter: the footer shows the session's cache and dollars once a reply exists, and follows each turn", () => {
	const h = harness();
	const branch = [];
	const ctx = h.ctx({ branch });
	h.handlers.session_start({}, ctx);
	assert.equal(h.status["lockin-cache"], undefined, "nothing before the first reply");
	branch.push({ type: "message", message: { role: "assistant", usage: { input: 0, cacheRead: 9000, cacheWrite: 1000, cost: { total: 0.25, cacheWrite: 0.005 } } } });
	h.handlers.turn_end({ outcome: "completed", toolResults: [{}] }, ctx);
	assert.equal(h.status["lockin-cache"], "main 90% hit · 0 lost $0.00 · $0.25");
	branch.push({ type: "usage", kind: "cache_warm", usage: { cacheRead: 10000, cost: { total: 0.01 } } });
	h.handlers.cache_warming_decision({ action: "warm" }, ctx);
	assert.equal(h.status["lockin-cache"], "main 90% hit · 0 lost $0.00 · $0.26", "idle warming counts before the next turn");
});

test("plan limits: each response's rate limit headers update the footer; the ledger gets a row per change", () => {
	const h = harness();
	const ctx = h.ctx();
	const headers = (five) => ({ "anthropic-ratelimit-unified-5h-utilization": String(five), "anthropic-ratelimit-unified-5h-reset": "1796712000",
		"anthropic-ratelimit-unified-7d-utilization": "0.09", "anthropic-ratelimit-unified-7d-reset": "1797062400", "anthropic-ratelimit-unified-status": "allowed" });
	h.handlers.after_provider_response({ status: 200, headers: { "content-type": "text/plain" } }, ctx);
	assert.equal(h.status["lockin-cache"], undefined, "no plan headers, no limits");
	for (const five of [0.85, 0.85, 0.86]) h.handlers.after_provider_response({ status: 200, headers: headers(five) }, ctx);
	assert.match(h.status["lockin-cache"], /^5h 86% →\d\d:\d\d · week 9% →\w{3} \d\d:\d\d$/);
	h.entries.push({ type: "message", message: { role: "assistant", usage: { input: 0, cacheRead: 9000, cacheWrite: 1000, cost: { total: 0.25 } } } });
	h.handlers.turn_end({ outcome: "completed", toolResults: [{}] }, ctx);
	assert.match(h.status["lockin-cache"], /^5h 86% .* │ main 90% hit · 0 lost \$0\.00 · \$0\.25$/, "one status: limits first, then the cache");
	const d = new Date(), month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
	const rows = fs.readFileSync(path.join(home, ".agents", "lockin", "limits", `${month}.tsv`), "utf8").trim().split("\n");
	assert.deepEqual(rows.map((r) => r.split("\t")[1]), ["5h", "0.85", "0.86"], "a header, then one row per change");
});

test("keep awake: an agent run holds one caffeinate -w <pi pid>, a child process never does, shutdown releases it", { skip: process.platform !== "darwin" && "macOS only" }, async () => {
	const { execFileSync } = await import("node:child_process");
	const held = () => {
		try {
			return execFileSync("pgrep", ["-f", `^caffeinate -i -w ${process.pid}$`], { encoding: "utf8" }).trim().split("\n").length;
		} catch {
			return 0;
		}
	};
	const settle = () => new Promise((r) => setTimeout(r, 300));
	const child = harness();
	process.env.LOCKIN_SUBAGENT_DEPTH = "1";
	try {
		child.handlers.agent_start({}, child.ctx());
		await settle();
		assert.equal(held(), 0, "a subagent runs inside its parent's run, which holds it");
	} finally {
		delete process.env.LOCKIN_SUBAGENT_DEPTH;
	}
	const h = harness();
	h.handlers.agent_start({}, h.ctx());
	h.handlers.agent_start({}, h.ctx());
	await settle();
	// This Mac may be on battery under 30%, where the user's rule releases it; core.holdAwake covers that case.
	const { parsePower, holdAwake } = await import("./core.ts");
	const power = parsePower(execFileSync("pmset", ["-g", "batt"], { encoding: "utf8" }));
	const want = holdAwake({ running: true, now: Date.now(), power }) ? 1 : 0;
	assert.equal(held(), want, `one caffeinate for the process (power ${JSON.stringify(power)})`);
	h.handlers.agent_settled({ aborted: false }, h.ctx());
	await settle();
	assert.equal(held(), want, "kept for 2 min after the run settles");
	h.handlers.session_shutdown({ reason: "quit" }, h.ctx());
	await settle();
	assert.equal(held(), 0);
});

// ---------------------------------------------------------------- subagent, via fake pi children
function setupProject() {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "lockin-repo-"));
	const agents = path.join(repo, ".pi", "agents");
	fs.mkdirSync(agents, { recursive: true });
	fs.writeFileSync(path.join(agents, "scout.md"), "---\nname: scout\ndescription: reads\nmodel: sonnet\ntools: Read, Grep, Glob\n---\nYou scout.\n");
	fs.writeFileSync(path.join(agents, "builder.md"), "---\nname: builder\ndescription: builds\nmodel: fable\n---\nYou build.\n");
	fs.mkdirSync(path.join(repo, "wt"));
	return repo;
}

async function run(h, params, ctx) {
	const original = process.argv[1];
	process.argv[1] = path.join(here, "fixtures", "fake-pi.mjs");
	try {
		return await h.tools.subagent.execute("id", params, undefined, () => {}, ctx);
	} finally {
		process.argv[1] = original;
	}
}

test("subagent single: agent prompt, read-only tools, alias model, config created", async () => {
	const h = harness();
	const repo = setupProject();
	const ctx = h.ctx({ cwd: repo, hasUI: false });
	const res = await withEnv("PI_CACHE_RETENTION", "long", () => run(h, { agent: "scout", task: "look around", confirmProjectAgents: false }, ctx));
	const echo = JSON.parse(res.content[0].text);
	assert.equal(echo.task, "look around");
	assert.equal(echo.cacheRetention, null, "a child keeps the 5 min cache: its requests come seconds apart, and 1 h writes cost more");
	assert.equal(echo.model, "anthropic/claude-sonnet-5");
	assert.equal(echo.tools, "read,grep,find");
	assert.match(echo.prompt, /^You scout\.\n\nYou are a read-only agent/);
	assert.equal(echo.depth, "1");
	assert.equal(res.usage.totalTokens, 12);
	assert.equal(echo.noSession, false, "children keep their session (retro 2026-12-07)");
	assert.equal(echo.sessionDir, path.join(home, ".pi", "agent", "sessions", "subagents", "parent-1234"));
	assert.match(echo.sessionId, /^scout-[0-9a-f]{8}$/);
	assert.equal(echo.name, "scout");
	const cfg = JSON.parse(fs.readFileSync(path.join(home, ".agents", "lockin", "models.json"), "utf8"));
	assert.equal(cfg.aliases.fable, "anthropic/claude-opus-5-5", "no fable model known: falls back to opus");
});

test("subagent: a read-only agent's brief that asks for a file fails before any child starts (retro 2026-12-06)", async () => {
	const h = harness();
	const repo = setupProject();
	const ctx = h.ctx({ cwd: repo, hasUI: false });
	const brief = "Audit it. Write your table to /tmp/x/spec-coverage.md and return the summary.";
	await assert.rejects(run(h, { tasks: [{ agent: "builder", task: "build" }, { agent: "scout", task: brief }], confirmProjectAgents: false }, ctx), /read-only agent's brief asks it to write a file \(scout: "Write your table to \/tmp\/x\/spec-coverage\.md"\)/);
	const res = await run(h, { agent: "builder", task: brief, confirmProjectAgents: false }, ctx);
	assert.equal(JSON.parse(res.content[0].text).task, brief, "an agent that may write gets the brief as is");
});

test("subagent: no agent inherits parent model; per-task cwd", async () => {
	const h = harness();
	const repo = setupProject();
	const res = await run(h, { task: "plain", cwd: "wt" }, h.ctx({ cwd: repo }));
	const echo = JSON.parse(res.content[0].text);
	assert.equal(echo.model, "parentprov/parent-model");
	assert.equal(echo.prompt, null);
	assert.match(echo.sessionId, /^default-[0-9a-f]{8}$/);
	assert.equal(echo.name, "default");
	assert.equal(fs.realpathSync(echo.cwd), fs.realpathSync(path.join(repo, "wt")));
});

test("subagent parallel: 8 tasks, max 4 concurrent, 9 rejected", async () => {
	const h = harness();
	const repo = setupProject();
	fs.rmSync(path.join(fakeDir, "peaks"), { force: true });
	const tasks = Array.from({ length: 8 }, (_, i) => ({ task: `t${i}` }));
	const res = await run(h, { tasks }, h.ctx({ cwd: repo }));
	assert.equal((res.content[0].text.match(/completed/g) ?? []).length, 8);
	const peak = Math.max(...fs.readFileSync(path.join(fakeDir, "peaks"), "utf8").trim().split("\n").map(Number));
	assert.ok(peak <= 4 && peak >= 2, `peak concurrency ${peak}`);
	await assert.rejects(run(h, { tasks: [...tasks, { task: "t8" }] }, h.ctx({ cwd: repo })), /At most 8/);
});

test("subagent chain: {previous} carries the prior final output; failure stops the chain", async () => {
	const h = harness();
	const repo = setupProject();
	const res = await run(h, { chain: [{ task: "step one" }, { task: "got: {previous}" }] }, h.ctx({ cwd: repo }));
	const last = JSON.parse(res.content[0].text);
	assert.equal(JSON.parse(last.task.slice("got: ".length)).task, "step one");

	const failed = await run(h, { chain: [{ task: "FAIL" }, { task: "never" }] }, h.ctx({ cwd: repo }));
	assert.equal(failed.isError, true);
	assert.match(failed.content[0].text, /Chain step 1 .* failed: boom/);
	assert.equal(failed.details.results.length, 1);
});

test("subagent: project agents need trust; unknown agent lists available", async () => {
	const h = harness();
	const repo = setupProject();
	await assert.rejects(run(h, { agent: "scout", task: "x" }, h.ctx({ cwd: repo, hasUI: false })), /need confirmation/);
	await assert.rejects(run(h, { agent: "scout", task: "x" }, h.ctx({ cwd: repo, confirm: false })), /not approved/);
	const ok = await run(h, { agent: "builder", task: "x" }, h.ctx({ cwd: repo, confirm: true }));
	assert.equal(JSON.parse(ok.content[0].text).model, "anthropic/claude-opus-5-5");
	await assert.rejects(run(h, { agent: "nope", task: "x" }, h.ctx({ cwd: repo })), /Unknown agent\(s\): nope\. Available: .*scout/);
});

test("subagent: a child that never exits after agent_settled is stopped and counts as success", async () => {
	const h = harness();
	const started = Date.now();
	const res = await run(h, { task: "HANG" }, h.ctx({ cwd: setupProject() }));
	assert.equal(res.isError, undefined);
	assert.equal(JSON.parse(res.content[0].text).task, "HANG");
	assert.equal(res.details.results[0].exitCode, 0);
	assert.ok(Date.now() - started < 6000);
});

test("subagent live view: running updates carry stats, renderers draw Claude Code-style rows", async () => {
	const h = harness();
	const updates = [];
	const original = process.argv[1];
	process.argv[1] = path.join(here, "fixtures", "fake-pi.mjs");
	let res;
	try {
		res = await h.tools.subagent.execute("id", { task: "look around" }, undefined, (u) => updates.push(u), h.ctx({ hasUI: false }));
	} finally {
		process.argv[1] = original;
	}
	const live = updates.map((u) => u.details).find((d) => d?.running && d.results[0]?.toolUses === 1);
	assert.ok(live, "a running update reports the tool use");
	assert.equal(live.results[0].activity, "read src/app.ts");

	const theme = { fg: (_c, s) => s, bold: (s) => s };
	const draw = (c) => c.render(1000).join("\n").replace(/ +$/gm, "");
	assert.match(draw(h.tools.subagent.renderCall({ task: "look around\nmore" }, theme)), /Subagent\(pi\) look around$/);
	assert.match(draw(h.tools.subagent.renderResult({ details: live }, { expanded: false }, theme, { args: {} })), /⎿  read src\/app\.ts\n\s+1 tool use · 0 tokens · \d+s/);
	const done = draw(h.tools.subagent.renderResult(res, { expanded: false }, theme, { args: {} }));
	assert.match(done, /⎿  Done \(1 tool use · 12 tokens · \d+s\)/);
	assert.match(done, /ctrl\+o to expand/);
	assert.match(draw(h.tools.subagent.renderResult(res, { expanded: true }, theme, { args: {} })), /"task":"look around"/);

	// each row stays one terminal line at any width (pi-tui's own cell count), the expanded output still wraps
	const { visibleWidth } = await import("@earendil-works/pi-tui");
	const wide = "漢字".repeat(40); // allow-lang: test data, wide characters
	const tasks = [{ task: `review ${wide}` }, { agent: "implementer" }];
	const running = { running: true, results: [{ ...live.results[0], activity: `bash: sleep 45 && echo ${wide}` }, { ...res.details.results[0], endedAt: undefined, startedAt: 0 }] };
	for (const width of [40, 56, 80, 200]) {
		const rows = h.tools.subagent.renderResult({ details: running }, { expanded: false }, theme, { args: { tasks } }).render(width);
		assert.equal(rows.length, 4, `width ${width}: two lines per running child`);
		const call = h.tools.subagent.renderCall({ agent: "implementer", task: `${wide} more` }, theme).render(width);
		assert.equal(call.length, 1, `width ${width}: one call line`);
		for (const row of [...rows, ...call]) assert.ok(visibleWidth(row) <= width, `width ${width}: ${JSON.stringify(row)} is ${visibleWidth(row)} cells`);
	}
	const expanded = h.tools.subagent.renderResult({ ...res, content: [{ type: "text", text: `${"word ".repeat(30)}end` }] }, { expanded: true }, theme, { args: {} }).render(40);
	assert.ok(expanded.length > 3 && expanded.every((l) => visibleWidth(l) <= 40) && expanded.at(-1).includes("end"), "the expanded output wraps, nothing cut");
});

test("tool_call: a call from a message whose status line names an unloaded playbook is blocked before it runs (a synthetic session shaped like the real one, replay 2026-12-15)", () => {
	const h = harness();
	const branch = fs.readFileSync(path.join(here, "fixtures", "unloaded-playbook-first-call.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const out = h.handlers.tool_call({ toolName: "read", input: {} }, h.ctx({ branch }));
	assert.equal(out?.block, true, "the first tool call of the claiming message is blocked");
	assert.match(out.reason, /genre\.sh show bug-fix/);
	const status = branch[1].message.content[0];
	const show = { type: "toolCall", name: "bash", arguments: { command: "~/.claude/skills/genre/genre.sh show bug-fix" } };
	const withShow = [branch[0], { type: "message", message: { role: "assistant", content: [status, show, branch[1].message.content[1]] } }];
	assert.equal(h.handlers.tool_call({ toolName: "bash", input: {} }, h.ctx({ branch: withShow })), undefined, "the same message loads it");
	const after = [branch[0], { type: "message", message: { role: "assistant", content: [show] } }, branch[1]];
	assert.equal(h.handlers.tool_call({ toolName: "read", input: {} }, h.ctx({ branch: after })), undefined, "loaded earlier");
	const direct = [branch[0], { type: "message", message: { role: "assistant", content: [{ type: "text", text: "lockin · direct" }, branch[1].message.content[1]] } }];
	assert.equal(h.handlers.tool_call({ toolName: "read", input: {} }, h.ctx({ branch: direct })), undefined, "no playbook named");
});

test("turn_end: a final reply claiming an unloaded playbook gets one nudge per name (a synthetic session shaped like the real one, replay 2026-12-07)", () => {
	const h = harness();
	const branch = fs.readFileSync(path.join(here, "fixtures", "unloaded-playbook.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const ctx = h.ctx({ branch });
	const done = { outcome: "completed", toolResults: [], entries: [] };
	assert.equal(h.handlers.turn_end({ ...done, toolResults: [{}] }, ctx), undefined, "mid-run turns are skipped");
	const out = h.handlers.turn_end(done, ctx);
	assert.equal(out.continue, true);
	assert.equal(out.entries[0].customType, "lockin-unloaded-playbook");
	assert.match(out.entries[0].content, /genre\.sh show prod-triage/);
	assert.equal(h.handlers.turn_end(done, ctx), undefined, "one nudge per name");
});

test("turn_end: a run that queried Grafana and ends on a reply with no Grafana link gets one nudge, whatever the route (replay 2026-12-13, session 01a25eda)", () => {
	const h = harness();
	const session = fs.readFileSync(path.join(here, "fixtures", "grafana-no-link.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const run = session.slice(0, session.findIndex((e, i) => i > 0 && e.message?.role === "user"));
	const done = { outcome: "completed", toolResults: [], entries: [] };
	assert.equal(h.handlers.turn_end({ ...done, toolResults: [{}] }, h.ctx({ branch: run })), undefined, "mid-run turns are skipped");
	const out = h.handlers.turn_end(done, h.ctx({ branch: run }));
	assert.equal(out?.continue, true, "the `lockin · direct` reply with no link is nudged");
	assert.deepEqual(out.entries.map((e) => e.customType), ["lockin-grafana-link"]);
	assert.match(out.entries[0].content, /no Grafana link/);
	assert.equal(h.handlers.turn_end(done, h.ctx({ branch: [...run, out.entries[0]] })), undefined, "one nudge per run");
	assert.equal(harness().handlers.turn_end(done, h.ctx({ branch: session })), undefined, "a reply with Explore links passes");
});

// ---------------------------------------------------------------- background subagents and the stall watchdog (`until` is below, with the Board's)

test("subagent background: returns at once; each child's answer arrives as its own turn-starting message when it finishes; aborting the call does not stop them", async () => {
	const h = harness();
	const repo = setupProject();
	const call = new AbortController();
	const original = process.argv[1];
	process.argv[1] = path.join(here, "fixtures", "fake-pi.mjs");
	h.handlers.session_start({ reason: "startup" }, h.ctx({ cwd: repo }));
	try {
		const res = await h.tools.subagent.execute("call-1", { tasks: [{ task: "SLOW" }, { task: "quick" }], background: true }, call.signal, () => {}, h.ctx({ cwd: repo }));
		assert.equal(h.messages.length, 0, "nothing has finished when the call returns");
		const n = Number(res.details.handle.slice(2)); // handles count per pi process, so earlier tests' calls shift them
		assert.match(res.content[0].text, new RegExp(`^Started 2 subagents in the background as bg${n}\\.`));
		assert.equal(res.details.background, true);
		call.abort(); // the user interrupts the parent's run: background children go on
		await until("both results", () => h.messages.length === 2, 10_000);
		const [first, second] = h.messages;
		assert.match(first.message.content, new RegExp(`^Background subagent bg${n}, task 2 of 2, \\(default\\) in .*, finished:\n\n\\{"task":"quick"`), "the quick child does not wait for the slow one");
		assert.match(second.message.content, new RegExp(`^Background subagent bg${n}, task 1 of 2, \\(default\\) in .*, finished:\n\n\\{"task":"SLOW"`));
		assert.deepEqual(first.opts, { triggerTurn: true, deliverAs: "followUp" });
		assert.deepEqual([first.message.customType, first.message.display, first.message.details.usage.totalTokens], ["lockin-subagent-result", true, 12]);
		assert.equal(typeof first.message.details.lastEventAt, "number", "a child's clock goes up to its parent, for the watchdog over nested calls");
		const second2 = await h.tools.subagent.execute("call-2", { task: "x", background: true }, undefined, () => {}, h.ctx({ cwd: repo }));
		assert.match(second2.content[0].text, new RegExp(`as bg${n + 1}\\.`), "each call gets its own handle");
		await until("the next call's result", () => h.messages.length === 3);
		assert.match(h.messages[2].message.content, new RegExp(`^Background subagent bg${n + 1}, \\(default\\) in `));
		await withEnv("LOCKIN_SUBAGENT_DEPTH", "1", () => assert.rejects(h.tools.subagent.execute("c", { task: "x", background: true }, undefined, () => {}, h.ctx({ cwd: repo })), /background needs an interactive parent/));
	} finally {
		process.argv[1] = original;
	}
});

test("stall watchdog: a child silent past the limit posts one stalled message naming its last tool call and pings `notify.ts say grind`; shutdown stops it", async () => {
	const h = harness();
	const repo = setupProject();
	const original = { spawn: childProcess.spawn, argv: process.argv[1] };
	const pings = [];
	childProcess.spawn = (cmd, args, opts) => {
		if (!String(args?.[0]).endsWith("notify.ts")) return original.spawn(cmd, args, opts);
		const p = { args, text: "" };
		pings.push(p);
		return { on() {}, unref() {}, stdin: { end: (t) => (p.text = t) } };
	};
	syncBuiltinESMExports();
	process.argv[1] = path.join(here, "fixtures", "fake-pi.mjs");
	const pidFile = path.join(fakeDir, "silent-pid");
	fs.rmSync(pidFile, { force: true });
	h.handlers.session_start({ reason: "startup" }, h.ctx({ cwd: repo }));
	try {
		const call = withEnv("LOCKIN_STALL_MS", "800", () => h.tools.subagent.execute("call-s", { task: "SILENT", background: true }, undefined, () => {}, h.ctx({ cwd: repo })));
		assert.ok(await Promise.race([call, new Promise((r) => setTimeout(r, 3000))]), "a background call returns at once, before its silent child ends");
		const stall = await until("the stalled message", () => h.messages.find((m) => m.message.customType === "lockin-subagent-stalled"));
		assert.match(stall.message.content, /^Subagent bg\d+, \(default\) in .*, has had no tool call and no message for \ds\. Its last tool call, \ds ago: `bash: curl -s http:\/\/127\.0\.0\.1:9\/hang`\./);
		assert.deepEqual(stall.opts, { triggerTurn: true, deliverAs: "followUp" });
		assert.equal(pings.length, 1);
		assert.deepEqual(pings[0].args.slice(1), ["say", "grind"]);
		assert.equal(pings[0].text, stall.message.content);
		await new Promise((r) => setTimeout(r, 1200));
		assert.equal(h.messages.length, 1, "once per silence, and no result yet");
		const pid = Number(fs.readFileSync(pidFile, "utf8"));
		h.handlers.session_shutdown({ reason: "quit" }, h.ctx({ cwd: repo }));
		const cut = h.messages[1];
		assert.match(cut?.message.content ?? "", /^Background subagent bg\d+ was stopped when this session closed \(quit\), before it finished: \(default\) in .* \(SILENT\)\. No result will arrive for it; check its worktree and rerun it\.$/);
		assert.deepEqual([cut.message.customType, cut.opts], ["lockin-subagent-cut", { triggerTurn: false }], "recorded in the session it belongs to, for the orchestrator that resumes it");
		h.stale = true;
		await until("the silent child to stop", () => {
			try {
				process.kill(pid, 0);
				return false;
			} catch {
				return true;
			}
		});
		await new Promise((r) => setTimeout(r, 200));
		assert.equal(h.messages.length, 2, "a child stopped by shutdown sends no result into a closed session");
	} finally {
		try {
			process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL"); // a failed run must not leave the silent child holding the suite open
		} catch {}
		childProcess.spawn = original.spawn;
		syncBuiltinESMExports();
		process.argv[1] = original.argv;
	}
});

test("stall watchdog: while the parent's run goes on, a stall waits, one per child, and reaches the session only if it still holds, from the newest events (replay 2026-12-20)", async () => {
	const h = harness();
	const repo = setupProject();
	const original = childProcess.spawn;
	const pings = [];
	childProcess.spawn = (cmd, args, opts) => {
		if (!String(args?.[0]).endsWith("notify.ts")) return original(cmd, args, opts);
		pings.push(args);
		return { on() {}, unref() {}, stdin: { end() {} } };
	};
	syncBuiltinESMExports();
	let idle = false; // the parent's run is busy, as one stuck on its own model request across a sleep was
	const ctx = () => h.ctx({ cwd: repo, isIdle: () => idle });
	const stalls = () => h.messages.filter((m) => m.message.customType === "lockin-subagent-stalled");
	const settle = () => {
		idle = true;
		h.handlers.agent_settled({ aborted: false }, ctx());
	};
	h.handlers.session_start({ reason: "startup" }, ctx());
	try {
		await withFakePi(async () => {
			await withEnv("LOCKIN_STALL_MS", "800", () => h.tools.subagent.execute("t", { task: "TWICE", background: true }, undefined, () => {}, ctx()));
			const child = [...globalThis[Symbol.for("lockin.background")].running.values()].find((r) => r.task === "TWICE");
			await until("the first stall", () => pings.length === 1);
			assert.equal(stalls().length, 0, "a busy parent gets no message yet: pi would queue it until the run ends");
			await until("the child's next call", () => /again/.test(child.lastTool ?? ""));
			settle();
			assert.equal(stalls().length, 0, "the child moved on before the run ended: that stall is over, no message");
			idle = false;
			await until("the second stall", () => pings.length === 2);
			await new Promise((r) => setTimeout(r, 600)); // three more ticks while busy
			assert.equal(stalls().length, 0);
			settle();
			assert.equal(stalls().length, 1, "on the run's end, one message for the stall that holds");
			assert.match(stalls()[0].message.content, /no message for \ds\. Its last tool call, \ds ago: `bash: curl -s http:\/\/127\.0\.0\.1:9\/again`\./, "its text from the newest call");
			await new Promise((r) => setTimeout(r, 600));
			assert.equal(stalls().length, 1, "once per stall");
			h.handlers.session_shutdown({ reason: "quit" }, ctx());
		});
	} finally {
		childProcess.spawn = original;
		syncBuiltinESMExports();
	}
});

/** Runs fn with the fake pi as the child, then SIGKILLs a silent child it left (its pid in silent-pid), so a failure never holds the suite open. */
async function withFakePi(fn) {
	const original = process.argv[1];
	process.argv[1] = path.join(here, "fixtures", "fake-pi.mjs");
	const pidFile = path.join(fakeDir, "silent-pid");
	fs.rmSync(pidFile, { force: true });
	try {
		return await fn(pidFile);
	} finally {
		try {
			process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
		} catch {}
		process.argv[1] = original;
	}
}

test("background children survive /reload: their answers arrive through the reloaded extension, never the stale one (review 1, L3)", async () => {
	const repo = setupProject();
	const old = harness();
	old.handlers.session_start({ reason: "startup" }, old.ctx({ cwd: repo }));
	await withFakePi(async () => {
		const res = await old.tools.subagent.execute("c", { tasks: [{ task: "SLOW" }, { task: "two" }, { task: "three" }, { task: "four" }, { task: "queued past the cap" }], background: true }, undefined, () => {}, old.ctx({ cwd: repo }));
		const n = Number(res.details.handle.slice(2));
		old.handlers.session_shutdown({ reason: "reload" }, old.ctx({ cwd: repo }));
		old.stale = true; // pi invalidates the old instance's pi and ctx
		const fresh = harness();
		fresh.handlers.session_start({ reason: "reload" }, fresh.ctx({ cwd: repo }));
		await until("all five results", () => fresh.messages.length === 5, 10_000);
		assert.equal(old.messages.length, 0);
		assert.ok(fresh.messages.every((m) => new RegExp(`^Background subagent bg${n}, task \\d of 5, .*, finished:`).test(m.message.content)), fresh.messages.map((m) => m.message.content.slice(0, 60)).join("\n"));
		assert.match(fresh.messages.find((m) => /task 5 of 5/.test(m.message.content)).message.content, /"task":"queued past the cap"/, "a task queued before the reload starts after it");
		const next = await fresh.tools.subagent.execute("d", { task: "x", background: true }, undefined, () => {}, fresh.ctx({ cwd: repo }));
		assert.equal(next.details.handle, `bg${n + 1}`, "handles go on across a reload");
		await until("its result", () => fresh.messages.length === 6);
	});
});

test("background: a child stopping after its session closed never calls the stale pi, even when its stall falls due meanwhile (review 1, L3)", async () => {
	const h = harness();
	const repo = setupProject();
	const thrown = [];
	const catcher = (error) => thrown.push(error);
	process.on("uncaughtException", catcher);
	h.handlers.session_start({ reason: "startup" }, h.ctx({ cwd: repo }));
	try {
		await withFakePi(async (pidFile) => {
			await withEnv("LOCKIN_STALL_MS", "1000", () => h.tools.subagent.execute("s", { task: "STUBBORN", background: true }, undefined, () => {}, h.ctx({ cwd: repo })));
			await until("the child to start", () => fs.existsSync(pidFile));
			h.handlers.session_shutdown({ reason: "quit" }, h.ctx({ cwd: repo }));
			h.stale = true;
			await new Promise((r) => setTimeout(r, 1600)); // past the stall limit; the child ignores SIGTERM until its SIGKILL at 5 s
			process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0); // still alive: the window the review names
		});
		assert.deepEqual(thrown.map(String), []);
		assert.deepEqual(h.messages.map((m) => m.message.customType), ["lockin-subagent-cut"]);
	} finally {
		process.off("uncaughtException", catcher);
	}
});

test("background: at most 4 children at once across all background calls, the rest queued (review 1, L3)", async () => {
	const h = harness();
	const repo = setupProject();
	h.handlers.session_start({ reason: "startup" }, h.ctx({ cwd: repo }));
	fs.rmSync(path.join(fakeDir, "peaks"), { force: true });
	await withFakePi(async () => {
		const three = Array.from({ length: 3 }, () => ({ task: "SLOW" }));
		await h.tools.subagent.execute("a", { tasks: three, background: true }, undefined, () => {}, h.ctx({ cwd: repo }));
		await h.tools.subagent.execute("b", { tasks: three, background: true }, undefined, () => {}, h.ctx({ cwd: repo }));
		await until("all six results", () => h.messages.length === 6, 10_000);
	});
	const peak = Math.max(...fs.readFileSync(path.join(fakeDir, "peaks"), "utf8").trim().split("\n").map(Number));
	assert.equal(peak, 4);
});

// ---------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------

const until = async (what, check, ms = 8000) => {
	const end = Date.now() + ms;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 25));
	}
};

function grindProject() {
	const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lockin-board-")));
	const issues = path.join(project, ".scratch", "feat", "issues");
	fs.mkdirSync(issues, { recursive: true });
	fs.writeFileSync(path.join(issues, "01-a.md"), "**Status:** done\n**Blocked by:** None\n");
	fs.writeFileSync(path.join(issues, "02-b.md"), "**Status:** ready-for-agent\n**Blocked by:** 01\n");
	fs.writeFileSync(path.join(issues, "03-c.md"), "**Status:** needs-human\n**Blocked by:** None\n");
	fs.mkdirSync(path.join(project, ".worktrees", "app", "feat-02-b"), { recursive: true });
	return { project, issues };
}

function boardView(h) {
	const factory = h.widgets["lockin-board"];
	if (!factory) return undefined;
	const renders = { n: 0 };
	const component = factory({ requestRender: () => renders.n++ }, { fg: (_c, t) => t });
	return { render: (width = 120) => component.render(width), renders };
}

test("board: a grind.sh command shows the Board, a ticket file change refreshes it, a subagent's ticket gets a line", async () => {
	const h = harness();
	const { project, issues } = grindProject();
	const ctx = h.ctx({ cwd: project });
	h.handlers.tool_execution_start({ toolName: "bash", args: { command: "ls .scratch/feat" } }, ctx);
	assert.equal(h.widgets["lockin-board"], undefined, "no grind, no Board");
	h.handlers.tool_execution_start({ toolName: "bash", args: { command: "~/.claude/skills/grind/grind.sh status .scratch/feat" } }, ctx);
	const view = boardView(h);
	assert.ok(view, "the Board is shown");
	assert.deepEqual(await until("status", () => (view.render()[0].includes("done") ? view.render() : undefined)), [
		"grind feat · 1/3 done · 1 ready · 1 needs you · ETA unknown", // the needs-human ticket is not ready
	]);

	fs.writeFileSync(path.join(issues, "02-b.md"), "**Status:** done\n**Blocked by:** 01\n");
	await until("refresh on a ticket file change", () => view.render()[0].includes("2/3 done"));
	assert.equal(view.render()[0], "grind feat · 2/3 done · 0 ready · 1 needs you · no buildable ticket left");

	const seen = [];
	const original = process.argv[1];
	process.argv[1] = path.join(here, "fixtures", "fake-pi.mjs");
	try {
		await h.tools.subagent.execute("call-1", { tasks: [{ task: "build 02", cwd: path.join(project, ".worktrees", "app", "feat-02-b") }, { task: "review the wave" }] }, undefined, () => seen.push(view.render(60)), ctx);
	} finally {
		process.argv[1] = original;
	}
	const line = seen.flat().find((l) => / 02 fg\d+\.1 · /.test(l));
	assert.match(line ?? "", /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] 02 fg\d+\.1 · pi · parent-model · \d+s · (starting…|read src\/app\.ts|\{.*)$/, "the child's ticket, id, agent, model, time and activity");
	assert.ok(seen.flat().some((l) => / fg\d+\.2 · pi · /.test(l)), "the reviewer matches no ticket and still gets its line");
	assert.ok(seen.every((lines) => lines.length <= 3 && lines.every((l) => l.length <= 60)), "every line fits");
	assert.ok(view.renders.n > 0, "updates rerender the widget in place");
	assert.equal(view.render().length, 1, "a finished subagent leaves the Board");
	h.handlers.session_shutdown({}, ctx);
	assert.equal(h.widgets["lockin-board"], undefined, "shutdown clears it");
});

test("board: /lockin board toggles it; it goes once nothing runs, no ticket is in progress and the dir stops changing", async () => {
	const h = harness();
	const { project, issues } = grindProject();
	fs.writeFileSync(path.join(issues, "02-b.md"), "**Status:** in-progress\n**Blocked by:** 01\n");
	const ctx = h.ctx({ cwd: project });
	h.handlers.tool_execution_start({ toolName: "bash", args: { command: `bash ~/.claude/skills/grind/grind.sh set ${issues}/02-b.md in-progress` } }, ctx);
	assert.ok(h.widgets["lockin-board"]);
	await h.commands.lockin.handler("board", ctx);
	assert.equal(h.widgets["lockin-board"], undefined);
	assert.match(h.notes.at(-1), /^Board off/);
	await h.commands.lockin.handler("board", ctx);
	assert.ok(h.widgets["lockin-board"]);
	assert.equal(h.notes.at(-1), "Board on.");
	assert.equal(h.entries.length, 0, "toggling the Board leaves lockin mode alone");

	const view = boardView(h);
	await until("status", () => view.render()[0].includes("done"), 15_000);
	// a slow host only delays the quiet stop, so waiting past the 1.5 s quiet period cannot fail a correct Board
	await new Promise((r) => setTimeout(r, 2500));
	assert.ok(h.widgets["lockin-board"], "a ticket in progress keeps it past the quiet period");
	fs.writeFileSync(path.join(issues, "02-b.md"), "**Status:** done\n**Blocked by:** 01\n");
	await until("the Board to go once no ticket is in progress and the dir is quiet", () => h.widgets["lockin-board"] === undefined, 15_000);

	await h.commands.lockin.handler("board", ctx);
	await h.commands.lockin.handler("board", ctx);
	assert.equal(h.notes.at(-1), "Board on; it shows while a subagent or a grind of this session runs.");

	// after the quiet stop, a grind command through variables an earlier command assigned brings it back
	h.handlers.tool_execution_start({ toolName: "bash", args: { command: "G=~/.claude/skills/grind/grind.sh; F=.scratch/feat; I=.worktrees/app" } }, ctx);
	assert.equal(h.widgets["lockin-board"], undefined, "assignments alone run no grind");
	h.handlers.tool_execution_start({ toolName: "bash", args: { command: "for n in 02; do t=$(ls $F/issues/$n-*.md); bash \"$G\" recheck $t $I 2>&1 | tail -3; done" } }, ctx);
	assert.ok(h.widgets["lockin-board"], "back on the next grind command");
	h.handlers.session_shutdown({}, ctx);
});

test("board: every running subagent shows outside a grind, foreground and background, any mode, past a /reload, and goes when it ends", async () => {
	const repo = setupProject();
	const old = harness();
	old.handlers.session_start({ reason: "startup" }, old.ctx({ cwd: repo }));
	assert.equal(old.widgets["lockin-board"], undefined, "nothing runs, no grind: no Board");
	await withFakePi(async () => {
		const res = await old.tools.subagent.execute("b", { tasks: [{ task: "SLOW" }, { agent: "scout", task: "SLOW" }], background: true, confirmProjectAgents: false }, undefined, () => {}, old.ctx({ cwd: repo }));
		const handle = res.details.handle;
		const lines = await until("both background children on the Board", () => {
			const out = boardView(old)?.render(120) ?? [];
			return out.length === 2 ? out : undefined;
		});
		assert.match(lines[0], new RegExp(`^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ${handle}\\.1 · pi · parent-model · \\d+s · `), "a background child of a parallel call: id, agent, model, elapsed, activity");
		assert.match(lines[1], new RegExp(`^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ${handle}\\.2 · scout · claude-sonnet-5 · \\d+s · `));

		// a /reload while they run: the next instance shows them
		old.handlers.session_shutdown({ reason: "reload" }, old.ctx({ cwd: repo }));
		assert.equal(old.widgets["lockin-board"], undefined, "the closing instance lets go of its widget");
		old.stale = true;
		const h = harness();
		h.handlers.session_start({ reason: "reload" }, h.ctx({ cwd: repo }));
		assert.equal(boardView(h)?.render(120).length, 2, "the reloaded instance shows the children that go on");

		// a foreground single child beside them, seen from its own progress updates
		const seen = [];
		await h.tools.subagent.execute("f", { task: "one" }, undefined, () => seen.push(boardView(h)?.render(120) ?? []), h.ctx({ cwd: repo }));
		assert.ok(seen.flat().some((l) => /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] fg\d+ · pi · parent-model · \d+s · /.test(l)), `a foreground child gets its line: ${JSON.stringify(seen.at(-1))}`);
		assert.ok(!(boardView(h)?.render(120) ?? []).some((l) => / fg\d+ · /.test(l)), "its line goes when it ends");

		await until("both background answers", () => h.messages.filter((m) => m.message.customType === "lockin-subagent-result").length === 2, 10_000);
		await until("the Board to go once no child runs", () => h.widgets["lockin-board"] === undefined);
		h.handlers.session_shutdown({}, h.ctx({ cwd: repo }));
	});
});

/** Every `grind.sh status --json` the Board starts: the count, and a promise for the next one started from now to call back. */
function statusReads(reply) {
	const original = childProcess.execFile;
	const reads = { n: 0, waiters: [] };
	reads.next = () => new Promise((r) => reads.waiters.push({ after: reads.n, r }));
	childProcess.execFile = (file, args, opts, done) => {
		if (!args?.includes("--json")) return original(file, args, opts, done);
		const n = ++reads.n;
		const back = (...a) => {
			done(...a);
			const due = reads.waiters.filter((w) => w.after < n);
			reads.waiters = reads.waiters.filter((w) => w.after >= n);
			for (const w of due) w.r();
		};
		if (!reply) return original(file, args, opts, back);
		process.nextTick(() => back(...reply(n)));
		return {};
	};
	syncBuiltinESMExports();
	reads.restore = () => {
		childProcess.execFile = original;
		syncBuiltinESMExports();
	};
	return reads;
}

test("board: the ETA stays what grind.sh live prints", async () => {
	const h = harness();
	const { project, issues } = grindProject();
	const fd = path.dirname(issues);
	// 2 done in the last 24 h, the first 12 h ago, 1 buildable left: ~360 min, one minute more every 2 min
	const stamp = (ago) => new Date(Date.now() - ago * 1000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 19); // local time
	fs.writeFileSync(path.join(issues, "04-d.md"), "**Status:** done\n**Blocked by:** None\n");
	for (const [n, ago] of [["01", 43_200], ["04", 3600]]) {
		fs.mkdirSync(path.join(fd, "evidence", n), { recursive: true });
		fs.writeFileSync(path.join(fd, "evidence", n, "recheck.log"), `# recheck ${stamp(ago)} main@abc in /w\nexit=0\n`);
	}
	// live prints this line (`node status.ts eta`); its own process scan is slow and adds nothing to the ETA
	const live = () => spawnSync("node", [path.join(here, "../../../skills/grind/status.ts"), "eta", fd], { encoding: "utf8" }).stdout.match(/^ETA: (~\d+ min)/)?.[1];
	const reads = statusReads();
	try {
		const ctx = h.ctx({ cwd: project });
		let view;
		// the ETA moves with the clock, so the Board's read is compared with live only when live printed the same before and after it
		for (let tries = 0; ; tries++) {
			const before = live();
			const read = reads.next();
			h.handlers.tool_execution_start({ toolName: "bash", args: { command: "G=~/.claude/skills/grind/grind.sh; $G status .scratch/feat" } }, ctx);
			await read;
			view ??= boardView(h);
			if (before === live() || tries === 3) {
				assert.equal(view.render(200)[0].match(/ETA (~\d+ min)/)?.[1], before);
				break;
			}
		}
	} finally {
		reads.restore();
		h.handlers.session_shutdown({}, h.ctx({ cwd: project }));
	}
});

test("board: status is reread when its ETA next changes, never while hidden, and backs off while it fails", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000_000_000 });
	const sec = () => Math.trunc(Date.now() / 1000);
	const h = harness();
	// no ticket file: macOS reports files created just before a watch starts, which would add a read the test did not ask for
	const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lockin-board-")));
	const issues = path.join(project, ".scratch", "feat", "issues");
	fs.mkdirSync(issues, { recursive: true });
	let failing = false;
	const json = (minutes) => JSON.stringify({ feature: "feat", tickets: [{ number: "02", status: "in-progress", blockers: [] }], counts: { done: 1, total: 3, ready: 1, blocked: 0, needsHuman: 0 }, frontier: ["02"], eta: { left: 1, recent: 2, minutes, next: sec() + 60 } });
	let minutes = 95;
	const reads = statusReads(() => (failing ? [new Error("exit 1"), "", "status.ts: cannot read issues\nat ..."] : [null, json(minutes++), ""]));
	const settle = () => new Promise((r) => setImmediate(r));
	try {
		const ctx = h.ctx({ cwd: project });
		h.handlers.tool_execution_start({ toolName: "bash", args: { command: `~/.claude/skills/grind/grind.sh status ${path.dirname(issues)}` } }, ctx);
		await settle();
		const view = boardView(h);
		const head = () => view.render(200)[0];
		assert.equal(reads.n, 1);
		assert.match(head(), /ETA ~95 min$/);
		t.mock.timers.tick(59_000);
		await settle();
		assert.equal(reads.n, 1, "no reread before the ETA changes");
		t.mock.timers.tick(1_100);
		await settle();
		assert.equal(reads.n, 2, "reread when status said the ETA next changes");
		assert.match(head(), /ETA ~96 min$/);

		await h.commands.lockin.handler("board", ctx);
		t.mock.timers.tick(600_000);
		await settle();
		assert.equal(reads.n, 2, "no reread while hidden");
		await h.commands.lockin.handler("board", ctx);
		await settle();
		assert.equal(reads.n, 3, "a fresh read when shown again");
		assert.match(boardView(h).render(200)[0], /ETA ~97 min$/);

		failing = true;
		t.mock.timers.tick(60_100);
		await settle();
		assert.equal(reads.n, 4);
		assert.equal(boardView(h).render(200)[0], "grind feat · status failed: status.ts: cannot read issues", "the failure, not a stale ETA");
		const gaps = [];
		for (let last = Date.now(), n = reads.n; gaps.length < 9; ) {
			t.mock.timers.tick(1000);
			await settle();
			if (reads.n > n) (gaps.push((Date.now() - last) / 1000), (last = Date.now()), (n = reads.n));
		}
		assert.deepEqual(gaps, [2, 4, 8, 16, 32, 64, 128, 256, 300], "each failure doubles the wait, up to 5 min");
		failing = false;
		t.mock.timers.tick(300_000);
		await settle();
		assert.match(boardView(h).render(200)[0], /ETA ~98 min$/, "back to the ETA once status answers");
	} finally {
		reads.restore();
		h.handlers.session_shutdown({}, h.ctx({ cwd: project }));
	}
});

test("stopped grind runs: a banner at session start while the run's last session is gone, a ping when this session's turn ends on an error", () => {
	const lockin = path.join(home, ".agents", "lockin");
	const log = path.join(home, "proj", ".scratch", ".wave-review", "feat", "EVENTS.tsv");
	fs.mkdirSync(path.dirname(log), { recursive: true });
	fs.copyFileSync(path.join(here, "fixtures", "grind-stopped-EVENTS.tsv"), log);
	fs.mkdirSync(lockin, { recursive: true });
	fs.writeFileSync(path.join(lockin, "event-logs.txt"), log + "\n");
	const last = "22222222-bbbb-7000-8000-000000000002";
	const original = childProcess.spawn;
	const pings = [];
	childProcess.spawn = (cmd, args) => {
		const p = { args, text: "" };
		pings.push(p);
		return { on() {}, unref() {}, stdin: { end: (t) => (p.text = t) } };
	};
	syncBuiltinESMExports();
	try {
		const h = harness();
		h.handlers.session_start({}, h.ctx());
		assert.deepEqual(h.notes, [`Grind run feat (${path.join(home, "proj")}) stopped with 3 tickets in progress (82, 86, 90); its last session is not running. Resume: pi --session ${last}`]);
		// the orchestrator's own session: it marks itself live, so a second session shows no banner
		const run = harness();
		const ctx = run.ctx({ sessionId: last });
		run.handlers.session_start({}, ctx);
		const other = harness();
		other.handlers.session_start({}, other.ctx());
		assert.deepEqual(other.notes, []);
		run.handlers.turn_end({ outcome: "error", message: { errorMessage: "403 forbidden" }, toolResults: [], entries: [] }, ctx);
		run.handlers.agent_settled({ aborted: false }, ctx);
		assert.equal(pings.length, 1);
		assert.deepEqual(pings[0].args.slice(1), ["say", "grind"]);
		assert.match(pings[0].text, new RegExp(`^Grind run feat \\(.*\\) stopped: 403 forbidden\\. 3 tickets in progress \\(82, 86, 90\\)\\. Resume: pi --session ${last}$`));
		run.handlers.turn_end({ outcome: "completed", toolResults: [], entries: [] }, ctx);
		run.handlers.agent_settled({ aborted: false }, ctx);
		assert.equal(pings.length, 1, "a run that settles normally sends nothing");
		h.handlers.turn_end({ outcome: "error", message: { errorMessage: "x" }, toolResults: [], entries: [] }, h.ctx());
		h.handlers.agent_settled({ aborted: false }, h.ctx());
		assert.equal(pings.length, 1, "a session that never drove the run sends nothing");
		run.handlers.session_shutdown({}, ctx);
		assert.ok(!fs.existsSync(path.join(lockin, "live", last)), "shutdown drops the live mark");
	} finally {
		childProcess.spawn = original;
		syncBuiltinESMExports();
		fs.rmSync(path.join(lockin, "event-logs.txt"));
	}
});

// ---------------------------------------------------------------------------
// /reload and render failures
// ---------------------------------------------------------------------------

test("board: a render that throws shows its error as the Board's line instead of ending pi", async () => {
	const h = harness();
	const { project } = grindProject();
	const ctx = h.ctx({ cwd: project });
	h.handlers.tool_execution_start({ toolName: "bash", args: { command: "~/.claude/skills/grind/grind.sh status .scratch/feat" } }, ctx);
	const view = boardView(h);
	await until("status", () => view.render()[0].includes("done"));
	// pi draws widgets from a timer, where a throw is an uncaught exception: a theme without a color, or a core export
	// the running index.ts expects and an older core lacks (the /reload crash)
	const { visibleWidth } = await import("@earendil-works/pi-tui");
	const broken = h.widgets["lockin-board"]({ requestRender() {} }, { fg: () => { throw new TypeError("core.runningRows is not a function"); } });
	assert.deepEqual(broken.render(80), ["lockin board: render failed: core.runningRows is not a function"]);
	assert.ok(visibleWidth(broken.render(20)[0]) <= 20, "the error line fits the width too");
	h.handlers.session_shutdown({}, ctx);
});

test("/reload runs index.ts against the core on disk, through pi's own loader (jiti, moduleCache off)", async () => {
	// pi loads extensions with jiti and moduleCache: false: a .ts module is transpiled and run again on every /reload, but
	// jiti hands a .mjs or .js module to Node's import(), whose cache no /reload clears, so a reloaded index.ts once ran
	// against the core.mjs of the session's start and crashed pi on the first Board render (core.runningRows is not a function).
	const { createJiti } = await import(pathToFileURL(path.join(piModules, "jiti", "lib", "jiti.mjs")).href);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lockin-reload-"));
	fs.cpSync(path.join(here, "../../../hooks"), path.join(root, "hooks"), { recursive: true });
	const dir = path.join(root, "pi", "extensions", "lockin");
	fs.mkdirSync(dir, { recursive: true });
	const index = path.join(dir, "index.ts");
	fs.copyFileSync(path.join(here, "index.ts"), index);
	const coreName = fs.readFileSync(index, "utf8").match(/^import \* as core from "\.\/(core\.[a-z]+)";$/m)?.[1];
	assert.ok(coreName, "index.ts imports its core as `import * as core from \"./core.<ext>\"`");
	const coreFile = path.join(dir, coreName);
	fs.copyFileSync(path.join(here, coreName), coreFile);
	const alias = {
		typebox: path.join(piModules, "typebox", "build", "index.mjs"),
		"@earendil-works/pi-tui": path.join(piModules, "@earendil-works", "pi-tui", "dist", "index.js"),
	};
	const load = () => createJiti(import.meta.url, { moduleCache: false, fsCache: false, alias }).import(index);
	assert.equal(typeof (await load()).default, "function", "the session's start");
	// a commit lands while pi runs: core gains an export and index.ts calls it, as 9741835 did with runningRows
	fs.appendFileSync(coreFile, '\nexport function reloadProbe() {\n\treturn "the new core";\n}\n');
	fs.appendFileSync(index, "\nexport const reloadProbe = () => core.reloadProbe();\n");
	assert.equal((await load()).reloadProbe(), "the new core", "the /reload");
	fs.rmSync(root, { recursive: true, force: true });
});

test("every module a pi extension imports by a relative path is TypeScript, so /reload loads it again", () => {
	// Follows static imports and literal import() of relative paths from every extension file. Not followed: an import() of
	// a computed path (guards' `${g}.ts` under ~/.agents/hooks, notify's NOTIFY), each of which names a .ts file in its code.
	const extensions = path.join(here, "..");
	const queue = fs.readdirSync(extensions, { recursive: true }).map(String).filter((f) => /\.ts$/.test(f) && !f.includes("fixtures")).map((f) => path.join(extensions, f));
	const seen = new Set();
	const bad = [];
	while (queue.length) {
		const file = queue.pop();
		if (seen.has(file)) continue;
		seen.add(file);
		for (const [, spec] of fs.readFileSync(file, "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^import\s*)["'](\.{1,2}\/[^"']+)["']/gm)) {
			const target = path.resolve(path.dirname(file), spec);
			if (/\.ts$/.test(target)) queue.push(target);
			else bad.push(`${path.relative(extensions, file)} imports ${spec}`);
		}
	}
	assert.ok(seen.size > 4, `the walk reached the extensions and their imports: ${[...seen].length}`);
	assert.deepEqual(bad, [], "jiti hands a non-.ts module to Node's import(), whose cache outlives /reload; make it .ts");
});
