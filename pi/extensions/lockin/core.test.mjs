// Run: node --test core.test.mjs
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import * as core from "./core.ts";

test("frontmatter: Claude Code agent with comma tools and Cursor keys", () => {
	const text = `---
name: reviewer
description: "Reviews code: finds bugs"
model: sonnet
tools: Read, Grep, Glob, Bash
readonly: true
is_background: false
---
You review code.
`;
	const agent = core.parseAgent(text, "/x/reviewer.md", "lockin");
	assert.equal(agent.name, "reviewer");
	assert.equal(agent.description, "Reviews code: finds bugs");
	assert.equal(agent.model, "sonnet");
	assert.deepEqual(agent.tools, ["read", "grep", "find", "bash"]);
	assert.equal(agent.readonly, true);
	assert.equal(agent.systemPrompt, "You review code.");
});

test("frontmatter: missing model means inherit, no tools means unrestricted", () => {
	const agent = core.parseAgent("---\nname: worker\ndescription: does work\n---\nBody", "f", "user");
	assert.equal(agent.model, "inherit");
	assert.equal(agent.tools, undefined);
	assert.equal(agent.readonly, false);
	assert.deepEqual(core.toolArgs(agent), []);
});

test("frontmatter: CRLF, block scalar description, YAML list tools, inline list", () => {
	const crlf = "---\r\nname: a\r\ndescription: >\r\n  line one\r\n  line two\r\nmodel: 'opus'\r\ntools:\r\n  - Read\r\n  - Edit\r\n---\r\nhi\r\n";
	const a = core.parseAgent(crlf, "f", "user");
	assert.equal(a.description, "line one line two");
	assert.equal(a.model, "opus");
	assert.deepEqual(a.tools, ["read", "edit"]);
	assert.equal(a.readonly, false);
	const b = core.parseAgent("---\nname: b\ntools: [Read, WebFetch, mcp__chat__x]\n---\n", "f", "user");
	assert.deepEqual(b.tools, ["read", "mcp__chat__x"]);
	assert.deepEqual(b.droppedTools, ["WebFetch"]);
});

test("frontmatter: no name or no frontmatter is skipped, garbage never throws", () => {
	assert.equal(core.parseAgent("---\ndescription: x\n---\n", "f", "user"), undefined);
	assert.equal(core.parseAgent("just markdown", "f", "user"), undefined);
	assert.deepEqual(core.parseFrontmatter(undefined).frontmatter, {});
});

test("tools: read-only inferred from a list without Edit/Write, and tool args", () => {
	assert.equal(core.isReadonly(undefined, ["read", "grep"]), true);
	assert.equal(core.isReadonly(undefined, ["read", "write"]), false);
	assert.deepEqual(core.toolArgs({ tools: ["read", "grep"], readonly: true }), ["--tools", "read,grep"]);
	// readonly: true wins over a list that includes Edit
	assert.deepEqual(core.toolArgs({ tools: ["read", "edit"], readonly: true }), ["--tools", "read"]);
	assert.deepEqual(core.toolArgs({ tools: undefined, readonly: true }), ["--exclude-tools", "edit,write"]);
	assert.deepEqual(core.toolArgs({ tools: ["read", "edit", "write", "bash"], readonly: false }), ["--tools", "read,edit,write,bash"]);
});

test("discovery: lockin < user < project precedence, scope filter", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lockin-agents-"));
	const mk = (dir, name, desc) => {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\ndescription: ${desc}\n---\n`);
	};
	const dirs = { lockin: path.join(root, "l"), user: path.join(root, "u"), project: path.join(root, "repo", ".pi", "agents") };
	mk(dirs.lockin, "a", "from lockin");
	mk(dirs.user, "a", "from user");
	mk(dirs.user, "b", "user b");
	mk(dirs.project, "b", "project b");
	fs.writeFileSync(path.join(dirs.lockin, "notes.txt"), "ignored");
	const all = Object.fromEntries(core.discoverAgents(dirs, "all").map((a) => [a.name, a.description]));
	assert.deepEqual(all, { a: "from user", b: "project b" });
	const user = Object.fromEntries(core.discoverAgents(dirs, "user").map((a) => [a.name, a.description]));
	assert.deepEqual(user, { a: "from user", b: "user b" });
	fs.mkdirSync(path.join(root, "repo", "src", "deep"), { recursive: true });
	assert.equal(core.findProjectAgentsDir(path.join(root, "repo", "src", "deep")), dirs.project);
	assert.deepEqual(core.loadAgentDir(path.join(root, "missing"), "user"), []);
});

test("aliases: newest per family, provider preference, fable and haiku fallbacks", () => {
	const ids = ["claude-opus-4-8", "claude-opus-5", "claude-opus-5-5", "claude-sonnet-5", "claude-sonnet-4-6", "claude-haiku-4-5-20251001", "claude-haiku-5-5", "claude-fable-5", "claude-fable-5-1"];
	const models = [...ids.map((id) => ({ provider: "anthropic", id })), { provider: "other", id: "claude-opus-9" }];
	assert.deepEqual(core.defaultAliases(models, "anthropic"), {
		opus: "anthropic/claude-opus-5-5",
		sonnet: "anthropic/claude-sonnet-5",
		haiku: "anthropic/claude-haiku-5-5",
		fable: "anthropic/claude-fable-5-1",
	});
	const noFable = core.defaultAliases([{ provider: "p", id: "claude-opus-4-7" }, { provider: "p", id: "claude-sonnet-4-6" }], "p");
	assert.equal(noFable.fable, "p/claude-opus-4-7");
	assert.equal(noFable.haiku, "p/claude-sonnet-4-6");
	assert.deepEqual(core.defaultAliases([], "p"), { opus: "inherit", sonnet: "inherit", haiku: "inherit", fable: "inherit" });
});

test("aliases: resolveModel precedence and inherit", () => {
	const aliases = { opus: "anthropic/claude-opus-5-5", sonnet: "anthropic/claude-sonnet-5", haiku: "inherit" };
	const parentModel = "deepseek/deepseek-flash";
	assert.equal(core.resolveModel({ agentModel: "opus", aliases, parentModel }), "anthropic/claude-opus-5-5");
	assert.equal(core.resolveModel({ requested: "sonnet", agentModel: "opus", aliases, parentModel }), "anthropic/claude-sonnet-5");
	assert.equal(core.resolveModel({ agentModel: "inherit", aliases, parentModel }), parentModel);
	assert.equal(core.resolveModel({ aliases, parentModel }), parentModel);
	assert.equal(core.resolveModel({ agentModel: "haiku", aliases, parentModel }), parentModel);
	assert.equal(core.resolveModel({ requested: "openai/gpt-x", aliases, parentModel }), "openai/gpt-x");
	assert.equal(core.resolveModel({ agentModel: "inherit", aliases }), undefined);
});

test("config: read/write round trip, invalid file returns undefined", () => {
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lockin-cfg-")), "sub", "models.json");
	assert.equal(core.readModelConfig(file), undefined);
	core.writeModelConfig(file, { version: 1, aliases: { opus: "a/b" } });
	assert.deepEqual(core.readModelConfig(file), { version: 1, aliases: { opus: "a/b" } });
	fs.writeFileSync(file, "{nope");
	assert.equal(core.readModelConfig(file), undefined);
});

test("request: exactly one mode, parallel cap of 8, empty task rejected", () => {
	assert.equal(core.normalizeRequest({ task: "x" }).mode, "single");
	assert.equal(core.normalizeRequest({ tasks: [{ task: "a" }] }).mode, "parallel");
	assert.equal(core.normalizeRequest({ chain: [{ task: "a" }] }).mode, "chain");
	assert.throws(() => core.normalizeRequest({}), /exactly one mode/);
	assert.throws(() => core.normalizeRequest({ task: "x", tasks: [{ task: "y" }] }), /exactly one mode/);
	const nine = Array.from({ length: 9 }, (_, i) => ({ task: `t${i}` }));
	assert.throws(() => core.normalizeRequest({ tasks: nine }), /At most 8/);
	assert.equal(core.normalizeRequest({ tasks: nine.slice(0, 8) }).tasks.length, 8);
	assert.throws(() => core.normalizeRequest({ chain: [{ task: "a" }, { task: " " }] }), /Task 2 has an empty task/);
});

test("request: top-level agent, model and cwd are every task's default (retro 2026-12-04)", () => {
	// the journeys run's call shape: every child ran as (default) instead of implementer
	const { tasks } = core.normalizeRequest({ agent: "implementer", tasks: [{ model: "opus", task: "a" }, { agent: "judge", task: "b" }] });
	assert.deepEqual(tasks.map((t) => [t.agent, t.model]), [["implementer", "opus"], ["judge", undefined]]);
	const chain = core.normalizeRequest({ agent: "source-reader", model: "sonnet", cwd: "/w", chain: [{ task: "a" }, { model: "opus", task: "b" }] }).tasks;
	assert.deepEqual(chain.map((t) => [t.agent, t.model, t.cwd]), [["source-reader", "sonnet", "/w"], ["source-reader", "opus", "/w"]]);
	assert.deepEqual(core.normalizeRequest({ agent: "judge", task: "x", model: "opus" }).tasks, [{ task: "x", agent: "judge", model: "opus", cwd: undefined }]);
});

test("runLimited: never more than 4 in flight, keeps order", async () => {
	let inFlight = 0;
	let peak = 0;
	const out = await core.runLimited([1, 2, 3, 4, 5, 6, 7, 8], core.MAX_CONCURRENCY, async (n) => {
		inFlight++;
		peak = Math.max(peak, inFlight);
		await new Promise((r) => setTimeout(r, 10 + (n % 3) * 5));
		inFlight--;
		return n * 10;
	});
	assert.equal(peak, 4);
	assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70, 80]);
});

test("chain: {previous} interpolation and stop on failure", async () => {
	const seen = [];
	const ok = (text) => ({ exitCode: 0, text });
	const { results, failedAt } = await core.runChain(
		[{ task: "first" }, { task: "second got [{previous}]" }, { task: "third {previous} {previous}" }],
		async (step) => {
			seen.push(step.task);
			return ok(`out(${step.task})`);
		},
	);
	assert.equal(failedAt, undefined);
	assert.deepEqual(seen, ["first", "second got [out(first)]", "third out(second got [out(first)]) out(second got [out(first)])"]);
	assert.equal(results.length, 3);

	const calls = [];
	const failed = await core.runChain([{ task: "a" }, { task: "b" }, { task: "c" }], async (step, i) => {
		calls.push(step.task);
		return i === 1 ? { exitCode: 1, stderr: "bad" } : ok("fine");
	});
	assert.equal(failed.failedAt, 1);
	assert.deepEqual(calls, ["a", "b"]);
});

test("child events: final assistant text, usage sum, error without text is failure", () => {
	const r = { exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "" };
	assert.equal(core.applyEventLine(r, "garbage"), false);
	assert.equal(core.applyEventLine(r, JSON.stringify({ type: "message_end", message: { role: "user", content: "x" } })), false);
	const msg = (text, extra = {}) => JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "p", model: "m", content: text ? [{ type: "text", text }] : [{ type: "toolCall" }], usage: { input: 3, output: 1, totalTokens: 4, cost: { total: 0.5 } }, stopReason: "stop", ...extra } });
	core.applyEventLine(r, msg("thinking out loud"));
	core.applyEventLine(r, msg(""));
	core.applyEventLine(r, msg("final answer"));
	assert.equal(core.finalText(r), "final answer");
	assert.equal(r.turns, 3);
	assert.equal(r.usage.input, 9);
	assert.equal(r.usage.cost.total, 1.5);
	assert.equal(r.model, "p/m");
	assert.equal(core.isFailure(r), false);

	const e = { exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "" };
	core.applyEventLine(e, JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "403 Insufficient account balance" } }));
	assert.equal(core.isFailure(e), true);
	assert.equal(core.finalText(e), "403 Insufficient account balance");
});

test("live progress: tool events set activity, stats line reads like Claude Code", () => {
	const r = { exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "", startedAt: 0 };
	assert.equal(core.applyEventLine(r, JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "go  test ./x" } })), true);
	assert.equal(r.activity, "bash: go test ./x");
	core.applyEventLine(r, JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "a.ts" } }));
	assert.equal(r.activity, "read a.ts");
	core.applyEventLine(r, JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "\nFound it.\nmore" }], usage: { totalTokens: 12_400 } } }));
	assert.equal(r.activity, "Found it.");
	assert.equal(core.statsLine(r, 65_000), "2 tool uses · 12k tokens · 1m 5s");
	r.endedAt = 3_000;
	assert.equal(core.statsLine({ ...r, toolUses: 1, contextTokens: 999 }, 99_999), "1 tool use · 999 tokens · 3s");
	assert.equal(core.formatTokens(1_250), "1.3k");
	assert.equal(core.formatTokens(0), "0");
	assert.equal(core.formatDuration(3_725_000), "1h 2m");
	assert.equal(core.describeTool("grep", { pattern: "x".repeat(100) }).length, 80);
	assert.equal(core.describeTool("todo", {}), "todo");
});

test("truncate: byte limit with marker", () => {
	assert.equal(core.truncate("short", 100), "short");
	const t = core.truncate("é".repeat(100), 51); // allow-lang: test data, a two-byte letter
	assert.ok(Buffer.byteLength(t.split("\n\n[")[0]) <= 51 && t.includes("[Output truncated"));
});

test("lockin: args, entries, injection", () => {
	assert.deepEqual(core.parseLockinArgs(" off "), { action: "off" });
	assert.deepEqual(core.parseLockinArgs("STOP"), { action: "off" });
	assert.deepEqual(core.parseLockinArgs(""), { action: "on", task: "" });
	assert.deepEqual(core.parseLockinArgs("fix the login bug"), { action: "on", task: "fix the login bug" });
	const entry = (enabled) => ({ type: "custom", customType: core.LOCKIN_ENTRY, data: { enabled } });
	assert.equal(core.lockinFromEntries([]), false);
	assert.equal(core.lockinFromEntries([entry(true), { type: "message" }]), true);
	assert.equal(core.lockinFromEntries([entry(true), entry(false)]), false);
	const skill = "/repo/skills/lockin/SKILL.md";
	assert.equal(core.injectionFor({ enabled: false }, "user", skill), undefined);
	assert.equal(core.injectionFor({ enabled: true }, "custom", skill), undefined);
	assert.equal(
		core.injectionFor({ enabled: true, pendingActivation: false }, "user", skill),
		`LOCKIN MODE ACTIVE. Route this message per the lockin skill (${skill}): classify, log, follow the playbook or /grind, todo first.`,
	);
	const first = core.injectionFor({ enabled: true, pendingActivation: true }, "user", skill);
	assert.match(first, /^Lockin mode was just turned on/);
	assert.match(first, /use the read tool to load \/repo\/skills\/lockin\/SKILL.md/);
	assert.match(first, /LOCKIN MODE ACTIVE/);
	const inlined = core.injectionFor({ enabled: true, pendingActivation: true }, "user", skill, { skillText: "# Lockin mode\nRULES\n" });
	assert.match(inlined, /<lockin_skill>\n# Lockin mode\nRULES\n<\/lockin_skill>/);
	assert.match(inlined, /do not read it again/);
	assert.doesNotMatch(inlined, /use the read tool/);
	const genre = "# Genre\n\n## Playbooks\nT\n\n## Rules for every playbook\n\n- R1\n- R2\n\n## Skills\nX\n";
	assert.equal(core.rulesSection(genre), "## Rules for every playbook\n\n- R1\n- R2");
	assert.equal(core.rulesSection("## Rules for every playbook\n- last section\n"), "## Rules for every playbook\n- last section");
	assert.equal(core.rulesSection("no rules"), "");
	const both = core.injectionFor({ enabled: true, pendingActivation: true }, "user", skill, { skillText: "S", rulesText: core.rulesSection(genre), docsCheck: "docs ok\n" });
	assert.match(both, /<playbook_rules>\n## Rules for every playbook\n\n- R1\n- R2\n<\/playbook_rules>/);
	assert.match(both, /<docs_check>\ndocs ok\n<\/docs_check>/);
	assert.doesNotMatch(inlined, /docs_check/);
});

test("writeAsk: a brief asking for a file, the briefs five spec-auditor runs got (retro 2026-12-06)", () => {
	for (const brief of [
		"read the branch with git show/grep, not a working tree. Write your table to /home/me/work/shop/.scratch/checkout-refresh/spec-coverage.md and return the summary and every NOT FOUND.",
		"Write your table to /home/me/work/shop/.scratch/metrics/spec-coverage.md and return it.",
		"Write the table to /home/me/work/shop/.scratch/strict-mode/spec-coverage.md and return it.",
		"Write your table also to /home/me/work/shop/.scratch/storefront/spec-coverage.md.",
		"Write the table and gaps also to /home/me/work/shop/.scratch/journeys/spec-coverage.md.",
		"save the report into `out/report.json`",
	]) assert.ok(core.writeAsk(brief), brief);
	for (const brief of [
		"Return the table and gap list in your usual one-screen shape (counts at the end). Do not edit any file.",
		"Do not write files; never write to /tmp/x.md either.",
		"Do not edit code or tickets; write the report and clean up your slot.",
		"write findings as plain defects into the ticket",
	]) assert.equal(core.writeAsk(brief), undefined, brief);
});

test("sessionArgs: each child saves its session under subagents/<parent id>, named and id'd after its agent", () => {
	const root = "/h/.pi/agent/sessions";
	assert.deepEqual(core.sessionArgs(root, "019a-parent", "spec-auditor", "ab12cd34"), [
		"--session-dir", "/h/.pi/agent/sessions/subagents/019a-parent",
		"--session-id", "spec-auditor-ab12cd34",
		"--name", "spec-auditor",
	]);
	assert.deepEqual(core.sessionArgs(root, undefined, undefined, "ab12cd34"), [
		"--session-dir", "/h/.pi/agent/sessions/subagents/no-parent",
		"--session-id", "default-ab12cd34",
		"--name", "default",
	]);
	// pi refuses a session id outside [A-Za-z0-9._-] or not starting and ending alphanumeric; a parent id never escapes the dir.
	const odd = core.sessionArgs(root, "../x y", "_my agent!", "ab12cd34");
	assert.equal(odd[1], "/h/.pi/agent/sessions/subagents/x-y");
	assert.equal(odd[3], "my-agent-ab12cd34");
	assert.equal(odd[5], "_my agent!");
	assert.equal(core.sessionArgs(root, "", "", "ab12cd34")[1], "/h/.pi/agent/sessions/subagents/no-parent");
});

test("parsePower: pmset -g batt on AC, on battery, and on a Mac without a battery", () => {
	assert.deepEqual(core.parsePower("Now drawing from 'AC Power'\n -InternalBattery-0 (id=22544483)\t100%; charged; 0:00 remaining present: true\n"), { ac: true, percent: 100 });
	assert.deepEqual(core.parsePower("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=22544483)\t27%; discharging; 1:02 remaining present: true\n"), { ac: false, percent: 27 });
	assert.deepEqual(core.parsePower("Now drawing from 'AC Power'\n"), { ac: true, percent: undefined });
	assert.deepEqual(core.parsePower(""), { ac: true, percent: undefined }, "unreadable pmset: assume plugged in");
});

test("holdAwake: busy (a run now, or one within 2 min) and on AC or battery above 30% (the user's rule, retro 2026-12-07)", () => {
	const now = 10 * 60_000;
	const ac = { ac: true, percent: 12 };
	const at = (percent) => ({ ac: false, percent });
	const idle = { running: false, lastBusyAt: undefined, now };
	const busy = { running: true, lastBusyAt: now, now };
	for (const [state, power, want] of [
		[busy, ac, true],
		[busy, at(31), true],
		[busy, at(30), false],
		[busy, at(5), false],
		[busy, { ac: false, percent: undefined }, true],
		[idle, ac, false],
		[{ running: false, lastBusyAt: now - 119_000, now }, ac, true],
		[{ running: false, lastBusyAt: now - 120_000, now }, ac, false],
		[{ running: false, lastBusyAt: now - 60_000, now }, at(20), false],
	]) assert.equal(core.holdAwake({ ...state, power }), want, JSON.stringify({ state, power }));
});

test("unloadedPlaybook: a status line naming a playbook that genre.sh show never loaded (replay 2026-12-07)", () => {
	const known = ["prod-triage", "investigation", "bug-fix"];
	const session = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "unloaded-playbook.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(core.unloadedPlaybook(session, known), "prod-triage", "a synthetic prod-triage session shaped like the real one (replay 2026-12-07)");
	const reply = (text, calls = []) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }, ...calls.map((command) => ({ type: "toolCall", name: "bash", arguments: { command } }))] } });
	const show = (n) => reply("loading", [`~/.claude/skills/genre/genre.sh show ${n}`]);
	assert.equal(core.unloadedPlaybook([show("prod-triage"), reply("lockin · genre/prod-triage · step 2/5")], known), undefined);
	assert.equal(core.unloadedPlaybook([reply("lockin · genre/bug-fix · 1/6", ["~/.claude/skills/genre/genre.sh show bug-fix"])], known), undefined, "same message");
	assert.equal(core.unloadedPlaybook([show("bug-fix"), reply("lockin · genre/bug-fix-x")], known), undefined, "unknown name");
	assert.equal(core.unloadedPlaybook([show("bug-fix"), reply("lockin · genre · investigation")], known), "investigation");
	assert.equal(core.unloadedPlaybook([reply("lockin · direct")], known), undefined);
	assert.equal(core.unloadedPlaybook([reply("lockin · genre/prod-triage · 1/5"), reply("done, no status line")], known), undefined, "only the last reply counts");
	assert.equal(core.unloadedPlaybook([], known), undefined);
	assert.match(core.unloadedPlaybookText("prod-triage"), /genre\.sh show prod-triage/);
});

test("grafanaUnproven: a run that queried Grafana and ends on a reply with no Grafana link, whatever the route (replay 2026-12-13, session 01a25eda)", () => {
	// trimmed from the real session: `lockin · direct`, 13 mcp__grafana__ calls, a final reply with no link, then the user asks for one
	const session = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "grafana-no-link.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const ask = session.findIndex((e, i) => i > 0 && e.message?.role === "user");
	const run = session.slice(0, ask);
	assert.equal(core.grafanaUnproven(run), run[0].id ?? 0, "the run's start keys its one nudge");
	assert.equal(core.grafanaUnproven(session), undefined, "the reply that carries Explore links passes");

	const user = (text) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
	const call = (name) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name, arguments: {} }] } });
	const reply = (text) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
	const grafana = call("mcp__grafana__Grafana_query_prometheus");
	assert.equal(core.grafanaUnproven([user("q"), grafana, reply("see https://grafana.example.com/d/abc12/api-latency?orgId=1")]), undefined, "a dashboard link counts");
	assert.equal(core.grafanaUnproven([user("q"), grafana, reply("see [Explore](https://grafana.example.com/explore?left=x)")]), undefined, "a markdown Explore link counts");
	assert.equal(core.grafanaUnproven([user("q"), grafana, reply("short link https://grafana.example.com/goto/aB3?orgId=1")]), undefined, "a short link counts");
	assert.equal(core.grafanaUnproven([user("q"), grafana, reply("lockin · genre/prod-triage\n\nsee https://github.com/x/y")]), 0, "any other URL does not");
	assert.equal(core.grafanaUnproven([user("q"), call("bash"), reply("no grafana here")]), undefined, "a run with no Grafana call");
	assert.equal(core.grafanaUnproven([user("a"), grafana, reply("x"), user("b"), call("read"), reply("y")]), undefined, "an earlier run's calls do not count");
	const nudge = { type: "custom_message", customType: "lockin-grafana-link", content: "add a link" };
	assert.equal(core.grafanaUnproven([user("a"), grafana, reply("x"), nudge, reply("still none")]), 0, "a nudge does not start a run, so the key stays the same");
	const result = { type: "custom_message", id: "r1", customType: "lockin-subagent-result", content: "done" };
	assert.equal(core.grafanaUnproven([user("a"), grafana, reply("x"), result, grafana, reply("y")]), "r1", "a background result starts a run");
	assert.equal(core.grafanaUnproven([user("q"), call("mcp__grafana-prod__query_loki_logs"), reply("no link")]), 0, "a Grafana server under another name counts");
	assert.equal(core.grafanaUnproven([user("q"), call("mcp__grafana_eu__search_dashboards"), reply("no link")]), 0);
	assert.equal(core.grafanaUnproven([]), undefined);
	assert.match(core.grafanaLinkText(), /generate_deeplink/);
});

test("stall watchdog: only a tool call or a message moves a child's clock; a silent child is reported once per silence", () => {
	const r = { agent: "implementer", cwd: "/w/feat-03", exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "", startedAt: 0 };
	const min = 60_000;
	assert.equal(core.stalled(r, 19 * min, 20 * min), false);
	assert.equal(core.stalled(r, 20 * min, 20 * min), true, "silent since start");
	assert.equal(core.stalled(r, 25 * min, 20 * min), false, "reported once");
	core.applyEventLine(r, JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "curl -s http://127.0.0.1:8080/health" } }), 30 * min);
	core.applyEventLine(r, JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Waiting." }] } }), 31 * min);
	for (const noise of [{ type: "usage", kind: "cache_warm" }, { type: "cache_warm" }, { type: "message_update", message: { role: "assistant" } }, { type: "tool_execution_update" }]) core.applyEventLine(r, JSON.stringify(noise), 45 * min);
	assert.equal(core.stalled(r, 50 * min, 20 * min), false, "usage, cache_warm and streaming events do not count as activity, the message at 31 min does");
	assert.equal(core.stalled(r, 51 * min, 20 * min), true, "a new silence is reported again");
	assert.equal(
		core.stalledText(r, "bg2", 51 * min),
		"Subagent bg2, implementer in /w/feat-03, has had no tool call and no message for 20m 0s. Its last tool call, 21m 0s ago: `bash: curl -s http://127.0.0.1:8080/health`. It may wait on a process with no timeout: check it (`grind.sh live`), then stop or resume what it waits on.",
	);
	r.endedAt = 52 * min;
	assert.equal(core.stalled(r, 90 * min, 20 * min), false, "an ended child is never stalled");
	assert.match(core.stalledText({ agent: "x", cwd: "/c", startedAt: 0 }, "", 20 * min), /x in \/c, has had no tool call and no message for 20m 0s\. It made no tool call yet\./);
});

test("stall watchdog: the machine asleep is no silence: a gap between two ticks well past the tick is sleep (replay 2026-12-20)", () => {
	const min = 60_000;
	const r = { agent: "implementer", cwd: "/w", exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "", startedAt: 0 };
	core.applyEventLine(r, JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "make bench" } }), 0);
	const tick = (t) => core.stalled(r, t, 20 * min, min);
	for (let t = 1; t <= 5; t++) assert.equal(tick(t * min), false);
	assert.equal(tick(245 * min), false, "4 h asleep, 5 min awake: no stall on wake");
	for (let t = 246; t < 259; t++) assert.equal(tick(t * min), false, `awake ${t - 239} min`);
	assert.equal(tick(259 * min), true, "20 min awake: the same child is stalled after all");
	assert.match(core.stalledText(r, "bg2", 259 * min), /no tool call and no message for 20m 0s awake \(the machine also slept 3h 59m\)\. Its last tool call, 4h 19m ago: `bash: make bench`\./);

	// The incident: the machine sleeps after a tool call; each dark wake (2-6 s every ~16 min) runs a tick, and on some of
	// them the child's model request fails (a message_end), so each silence spanned 30 min of wall time but seconds awake.
	const d = { agent: "implementer", cwd: "/w", exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "", startedAt: 0 };
	core.applyEventLine(d, JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "date; uptime" } }), 0);
	const reports = [];
	for (let t = 1; t <= 6; t++) core.stalled(d, t * min, 20 * min, min) && reports.push(t);
	for (const [wake, error] of [[16, true], [32, false], [48, true], [64, false], [80, false], [96, true], [112, false], [128, true], [144, false]]) {
		const at = wake * min + 2_000;
		if (core.stalled(d, at, 20 * min, min)) reports.push(wake); // the timers run first on wake
		if (error) core.applyEventLine(d, JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Request timed out." } }), at + 500);
	}
	assert.deepEqual(reports, [], "dark wakes add seconds of silence, not the 16 min between them");

	// An event that arrives on wake, just before the tick, leaves the sleep before it out of its silence.
	const e = { agent: "implementer", cwd: "/w", exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "", startedAt: 0 };
	core.stalled(e, min, 20 * min, min);
	core.applyEventLine(e, JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } }), 100 * min);
	assert.equal(core.stalled(e, 100 * min + 1_000, 20 * min, min), false);
	for (let t = 101; t < 120; t++) assert.equal(core.stalled(e, t * min + 1_000, 20 * min, min), false);
	assert.equal(core.stalled(e, 120 * min + 1_000, 20 * min, min), true, "20 min awake after the call: reported on time");
});

test("stall watchdog: a call with its own timeout is no stall before that timeout and a minute pass (replay 2026-12-20)", () => {
	const min = 60_000;
	const child = (args) => {
		const r = { agent: "implementer", cwd: "/w", exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "", startedAt: 0 };
		core.applyEventLine(r, JSON.stringify({ type: "tool_execution_start", toolName: "bash", args }), 0);
		return (t) => core.stalled(r, t * min, 20 * min, min);
	};
	const firstReport = (args) => {
		const tick = child(args);
		for (let t = 1; t <= 300; t++) if (tick(t)) return t;
	};
	assert.equal(firstReport({ command: "E=/x; ~/.agents/bin/waitfor.sh --pid $(cat $E/bench-1.pid) --log $E/bench-1.log --timeout 5400 | tail -15; uptime" }), 91, "waitfor.sh's 90 min, then a minute");
	assert.equal(firstReport({ command: "~/.agents/bin/waitfor.sh --pid 1 --timeout 5400", timeout: 3000 }), 51, "bash's own timeout caps the command's");
	assert.equal(firstReport({ command: "sleep 1", timeout: 5500 }), 93);
	assert.equal(firstReport({ command: "cd srv && GOWORK=off go test -count=1 -timeout 1h30m ./test/harness/ -run TestBench" }), 91, "go's -timeout");
	assert.equal(firstReport({ command: "caffeinate -i timeout -k 5 45m make bench" }), 46, "timeout(1)'s duration");
	assert.equal(firstReport({ command: "waitfor.sh --pid 1 --timeout 1800; waitfor.sh --port 8080 --timeout 1800" }), 61, "waits in a row add up");
	assert.equal(firstReport({ command: "go test -timeout 5m ./x" }), 20, "a timeout under the limit changes nothing");
	assert.equal(firstReport({ command: "curl -s http://127.0.0.1:9/hang" }), 20, "no timeout: the 20 min");

	const r = { agent: "implementer", cwd: "/w", exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "", startedAt: 0 };
	core.applyEventLine(r, JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "waitfor.sh --pid 1 --timeout 5400" } }), 0);
	core.applyEventLine(r, JSON.stringify({ type: "message_end", message: { role: "toolResult", content: [] } }), 10 * min);
	assert.equal(core.stalled(r, 30 * min, 20 * min), true, "the call ended: its timeout no longer holds the silence after it");
});

test("stall watchdog: a child waiting on its own foreground subagent lives as long as its grandchildren do (review 1, L3)", () => {
	const r = { agent: "reviewer", cwd: "/w", exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "", startedAt: 0 };
	const min = 60_000;
	const update = (toolName, lastEventAt) => JSON.stringify({ type: "tool_execution_update", toolName, args: {}, partialResult: { details: { running: true, results: [{ startedAt: min, lastEventAt }, undefined] } } });
	core.applyEventLine(r, JSON.stringify({ type: "tool_execution_start", toolName: "subagent", args: { task: "review" } }), min);
	core.applyEventLine(r, update("subagent", 25 * min), 25 * min);
	assert.equal(r.lastEventAt, 25 * min, "a grandchild's tool call or message keeps its parent alive");
	assert.equal(core.stalled(r, 30 * min, 20 * min), false);
	core.applyEventLine(r, update("subagent", 25 * min), 50 * min);
	assert.equal(core.stalled(r, 45 * min, 20 * min), true, "the 1 s ticker's updates alone do not: a stalled grandchild stalls its parent");
	core.applyEventLine(r, JSON.stringify({ type: "tool_execution_update", toolName: "subagent", partialResult: { details: { results: [{ startedAt: 60 * min }] } } }), 60 * min);
	assert.equal(r.lastEventAt, 60 * min, "a grandchild that just started counts from its start");
	core.applyEventLine(r, update("bash", 90 * min), 90 * min);
	assert.equal(r.lastEventAt, 60 * min, "another tool's streamed output is not life");
});

test("secrets are masked in a child's tool line, so a stalled message and its Telegram ping carry none (review 1, L3)", () => {
	const cases = [
		['curl -s -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig" https://api.x/v1', 'curl -s -H "Authorization: Bearer ***" https://api.x/v1'],
		["curl -H 'X-Itoken: 7f3a9c' -H 'api-key: abc123' http://h/x", "curl -H 'X-Itoken: ***' -H 'api-key: ***' http://h/x"],
		["curl 'https://h/x?token=s3cr3t&page=2'", "curl 'https://h/x?token=***&page=2'"],
		["GITHUB_TOKEN=ghp_abc mysql -u root --password=hunter2 db", "GITHUB_TOKEN=*** mysql -u root --password=*** db"],
		["curl -u admin:hunter2 http://h", "curl -u admin:*** http://h"],
		['echo {"password": "hunter2"}', 'echo {"password": "***"}'],
		['fetch(u, {headers: {"Authorization": "abc123"}})', 'fetch(u, {headers: {"Authorization": "***"}})'],
		[`export K=${"sk-"}ant-api03-${"AbCdEf0123456789xYz".repeat(2)}`, "export K=***"], // built, so this file has no token shape
	];
	for (const [command, masked] of cases) assert.equal(core.describeTool("bash", { command }, 400), `bash: ${masked}`);
	const kept = "git log 0123456789abcdef0123456789abcdef01234567 -- pi/extensions/lockin/index.ts && cat 5f0c2a1e-8d3b-4c6e-9a7f-1b2c3d4e5f60.jsonl";
	assert.equal(core.describeTool("bash", { command: kept }, 400), `bash: ${kept}`, "commit SHAs, uuids and paths stay");
	const r = { agent: "implementer", cwd: "/w", exitCode: 0, turns: 0, usage: core.emptyUsage(), stderr: "", startedAt: 0 };
	core.applyEventLine(r, JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: 'curl -H "Authorization: Bearer tok_live_9f8e7d" http://127.0.0.1:9/hang' } }), 0);
	assert.doesNotMatch(core.stalledText(r, "bg1", 20 * 60_000) + r.activity, /tok_live/);
});

test("limiter: at most n at once across callers, the rest queued in order", async () => {
	const limit = core.limiter(2);
	let running = 0, peak = 0;
	const order = [];
	const job = (name) => limit(async () => {
		running++;
		peak = Math.max(peak, running);
		order.push(name);
		await new Promise((r) => setTimeout(r, 10));
		running--;
		return name;
	});
	const a = Promise.all([job("a1"), job("a2"), job("a3")]);
	const b = Promise.all([job("b1"), job("b2")]);
	assert.deepEqual([await a, await b], [["a1", "a2", "a3"], ["b1", "b2"]]);
	assert.equal(peak, 2);
	assert.deepEqual(order, ["a1", "a2", "a3", "b1", "b2"]);
	await assert.rejects(limit(async () => { throw new Error("x"); }), /x/);
	assert.equal(await limit(async () => "next"), "next", "a failed job frees its slot");
});

test("background cut: a call stopped with its session names its handle and every unreported task", () => {
	const text = core.backgroundCutText("bg3", "quit", [{ index: 1, agent: "implementer", cwd: "/w/feat-04", task: "Unit 04\nmore" }], 3);
	assert.equal(text, "Background subagent bg3 was stopped when this session closed (quit), before it finished: task 2 of 3, implementer in /w/feat-04 (Unit 04). No result will arrive for it; check its worktree and rerun it.");
});

test("background result: one message per child, naming the handle, the task's place, the agent and its worktree", () => {
	const ok = { agent: "implementer", cwd: "/w/feat-03", exitCode: 0, text: "- ticket: 03\n- result: done" };
	assert.equal(core.backgroundResultText("bg1", ok, 2, 3), "Background subagent bg1, task 3 of 3, implementer in /w/feat-03, finished:\n\n- ticket: 03\n- result: done");
	assert.equal(core.backgroundResultText("bg1", { ...ok, exitCode: 1, text: undefined, errorMessage: "boom" }, 0, 1), "Background subagent bg1, implementer in /w/feat-03, FAILED:\n\nboom");
	const s = core.cacheStats([{ type: "custom_message", customType: core.BACKGROUND_RESULT, details: { usage: { input: 0, cacheRead: 90, cacheWrite: 10, cost: { total: 1.5 } } } }]);
	assert.deepEqual([s.subagents, s.subUsd, s.subReads], [1, 1.5, 90], "a background child's dollars count like a foreground one's");
});

// ---------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------

const STATUS = {
	feature: "graph-engineering",
	tickets: ["08 in-progress", "14 ready-for-agent", "15 ready-for-agent", "16 needs-human"].map((t) => ({ number: t.split(" ")[0], status: t.split(" ")[1] })),
	// as status --json prints it: the frontier and ready count leave out 16, which waits on the user
	counts: { done: 12, total: 18, ready: 3, blocked: 3, needsHuman: 1 },
	frontier: ["08", "14", "15"],
	eta: { left: 5, recent: 4, minutes: 42 },
};
const child = (cwd, extra = {}) => ({ cwd, task: "build it", activity: "bash: node --test core.test.mjs", startedAt: 0, ...extra });
const plain = (_color, text) => text;

test("board: grind detection from a bash command, each layout and form the session writes", () => {
	const home = "/Users/u";
	const p = "/Users/u/proj";
	const dir = (command, cwd = p) => core.grindDir(command, cwd, home);
	assert.equal(dir("~/.claude/skills/grind/grind.sh status .scratch/feat"), `${p}/.scratch/feat`);
	assert.equal(dir("bash ~/.claude/skills/grind/grind.sh status --json /Users/u/proj/.scratch/feat/"), `${p}/.scratch/feat`);
	assert.equal(dir("G=x; ~/.claude/skills/grind/grind.sh set '.scratch/feat/issues/03-a b.md' done"), `${p}/.scratch/feat`);
	assert.equal(dir("~/.claude/skills/grind/grind.sh tick .scratch/feat/03-flat.md 1 ok"), `${p}/.scratch/feat`, "flat layout: tickets beside the spec");
	assert.equal(dir('cd /Users/u/other && "$HOME/.claude/skills/grind/grind.sh" recheck .scratch/f2/issues/01-x.md .worktrees/f2'), "/Users/u/other/.scratch/f2");
	assert.equal(dir("cd .scratch && ~/.claude/skills/grind/grind.sh frontier feat"), `${p}/.scratch/feat`);
	assert.equal(dir("git status && ~/.claude/skills/grind/grind.sh live .scratch/feat | tail -5"), `${p}/.scratch/feat`);
	assert.equal(dir("~/.claude/skills/grind/grind.sh selftest"), undefined, "no feature dir");
	assert.equal(dir("cat ~/.claude/skills/grind/grind.sh .scratch/feat/spec.md"), undefined, "reading the script is not running it");
	assert.equal(dir("grep -n status .scratch/feat/issues/01-a.md"), undefined);
	assert.equal(dir(undefined), undefined);
});

test("board: grind detection through shell variables and indirection, as orchestrator sessions write it", () => {
	const home = "/Users/u";
	const p = "/Users/u/proj";
	const fd = `${p}/.scratch/feat`;
	const dir = (command, vars = {}, cwd = p) => core.grindDir(command, cwd, home, vars);
	// the shapes real orchestrator sessions write (a third of their grind commands went undetected before)
	const set = "cd ~/proj; G=skills/grind/grind.sh; F=.scratch/feat; I=.worktrees/app/feat";
	assert.equal(dir(`${set}; bash $G check $F 2>&1 | cut -c1-300`), fd, "bash $G");
	assert.equal(dir(`${set}; $G set $F/issues/03-*.md done 2>&1 | head -5`), fd, "$G as the command");
	assert.equal(dir(`${set}; "$G" status --json "$F"`), fd, "quoted");
	assert.equal(dir(`${set}; bash "\${G}" live "\${F}/"`), fd, "braced");
	assert.equal(dir(`${set}\nfor n in 01 05; do t=$(ls $F/issues/$n-*.md); echo "== $n"; bash $G recheck $t $I 2>&1 | tail -4; done`), fd, "a ticket file from $(ls ...) in a loop");
	assert.equal(dir("cd ~/proj && G=~/.claude/skills/grind/grind.sh; f=$(ls .scratch/feat/issues/06-*)\n$G tick $f 1 \"proof: a; b\""), fd);
	assert.equal(dir("S=$PWD/.scratch; G=~/.claude/skills/grind/grind.sh; f61=$S/feat/issues/61-x.md; $G tick $f61 1 ok"), fd, "$PWD");
	assert.equal(dir("cd ~/proj/.scratch; G=~/.claude/skills/grind/grind.sh; for f in feat other; do $G status $f; done"), fd, "a loop over feature names");
	assert.equal(dir("G=~/.claude/skills/grind/grind.sh; nohup sh -c \"$G recheck .scratch/feat/issues/09-x.md . './x check'\" > /tmp/r.log 2>&1 &"), fd, "sh -c");
	assert.equal(dir("nohup bash -c 'cd ~/proj && ~/.claude/skills/grind/grind.sh recheck .scratch/feat/issues/33-*.md $PWD/.worktrees/a' &", {}, "/"), fd, "bash -c");
	assert.equal(dir(`${set}; out=$($G status --json $F); echo "$out" | head`), fd, "inside $(...)");
	assert.equal(dir(`${set}; (cd $I && git merge -q x); $G set $F/issues/01-a.md done`), fd, "a subshell's cd stays inside it");
	assert.equal(dir(`${set}\ncat >> $F/QUESTIONS.md <<'EOF'\nit's the other's: grind.sh status .scratch/other\nEOF\n$G check $F`), fd, "a heredoc body is not run");
	assert.equal(dir("G=skills/grind/grind.sh \\\n  && $G frontier .scratch/feat"), fd, "a backslash-newline continues the line");

	// variables assigned by an earlier command of the session
	const session = {};
	assert.equal(dir("cd ~/proj; G=~/.claude/skills/grind/grind.sh; export F=$PWD/.scratch/feat", session), undefined);
	assert.equal(dir("$G status $F", session, "/elsewhere"), fd);
	assert.equal(dir("bash $G set $F/issues/02-b.md in-progress", session), fd);

	// every subcommand that takes a feature dir or a ticket file
	for (const args of ["status $F", "status --json $F", "reread $F", "metrics $F", "live $F", "finish $F main", "frontier $F", "new $F slug",
		"reviewed $F 'Wave 1' report.md", "set $F/issues/01-a.md done", "tick $F/issues/01-a.md 2 proof", "tick $F/issues/01-a.md --from-evidence",
		"recheck --fresh $F/issues/01-a.md $I 'go test ./x'", "repos $F", "check $F"])
		assert.equal(dir(`${set}; $G ${args}`), fd, args);

	assert.equal(dir(`${set}; $G metrics --all ~/proj`), undefined, "no feature dir");
	assert.equal(dir(`${set}; echo "$G status $F"`), undefined, "printing a command is not running it");
	assert.equal(dir(`${set}; G=other.sh $G status $F`), fd, "a prefix assignment applies to the command's env, not its words");
	assert.equal(dir("$G status $F"), undefined, "unknown variables expand to nothing");
});

test("board: grind detection never throws into pi and caps its work per command", () => {
	const time = (command) => {
		const start = performance.now();
		const found = core.grindDir(command, "/p", "/h", {});
		return { found, ms: performance.now() - start };
	};
	assert.equal(time(`x=${"$(".repeat(10_000)}`).found, undefined, "10,000 nested $( overflowed the stack");
	assert.equal(time(`grind.sh status .scratch/f; x=${"$(echo ".repeat(2000)}${")".repeat(2000)}`).found, "/p/.scratch/f", "deep but closed nesting still finds the grind");
	const heredocs = Array.from({ length: 8000 }, (_, i) => `cat <<E${i}\nx y\n`).join("").slice(0, 160 * 1024);
	// the bound is 50x what the cap costs on a quiet host, so a loaded host stays far under it
	for (const command of [heredocs, `x=${"$(echo ".repeat(2000)}`, "x".repeat(160 * 1024)]) assert.ok(time(command).ms < 250, `${command.slice(0, 20)}... took ${time(command).ms} ms`);
	assert.equal(core.grindDir(`${"echo x; ".repeat(5000)}grind.sh status .scratch/f`, "/p", "/h"), undefined, "past the first 32 KB nothing is read");
});

test("board: grind detection reads heredocs, quoting and bash -c as the hooks do", () => {
	const dir = (command) => core.grindDir(command, "/p", "/h", {});
	assert.equal(dir("bash <<'EOF'\ngrind.sh status .scratch/f\nEOF"), "/p/.scratch/f", "a heredoc a shell runs is run");
	assert.equal(dir("cat > run.sh <<'EOF'\ngrind.sh status .scratch/f\nEOF"), undefined, "a heredoc that is data is not");
	assert.equal(dir("zsh -lc 'grind.sh status .scratch/f'"), "/p/.scratch/f", "every shell -c the hooks unwrap");
	assert.equal(dir(`echo 'a; grind.sh status .scratch/f'`), undefined, "a separator inside quotes splits nothing");
	assert.equal(dir(`t="$(ls "/p/.scratch/f/issues"/01-*.md)"; grind.sh set $t done`), "/p/.scratch/f", "quotes nested in a quoted $(...)");
});

test("board: tickets matched by the child's working directory, then the worktree its brief names", () => {
	const f = "graph-engineering";
	assert.equal(core.ticketOfChild(child("/p/.worktrees/lockin/graph-engineering-15-pi-board"), f), "15");
	assert.equal(core.ticketOfChild(child("/p/.worktrees/graph-engineering-08-x/sub/dir"), f), "08", "single-repo layout, a subdir of the worktree");
	assert.equal(core.ticketOfChild(child("/p", { task: "Ticket 15: ...\nRepo: /p/lockin (worktree at /p/.worktrees/lockin/graph-engineering-15-pi-board)." }), f), "15");
	assert.equal(core.ticketOfChild(child("/p/.worktrees/lockin/graph-engineering"), f), undefined, "the integration worktree is no ticket");
	assert.equal(core.ticketOfChild(child("/p/.worktrees/lockin/graph-engineering-v2-03-x"), f), undefined, "another feature");
	assert.equal(core.ticketOfChild(child("/p/.worktrees/lockin/other-03-x"), f), undefined);
	assert.equal(core.ticketOfChild(child("/p", { task: "review wave 3" }), f), undefined);
	assert.equal(core.ticketOfChild(child("/p/.worktrees/a.b-07-x"), "a.b"), "07", "the feature name is matched literally");
	assert.equal(core.ticketOfChild(child("/p/.worktrees/axb-07-x"), "a.b"), undefined);

});

test("board: a row per running child, with or without a ticket or a grind, oldest first", () => {
	const children = [
		child("/p/.worktrees/lockin/graph-engineering-15-pi-board", { id: "bg2", agent: "implementer", model: "anthropic/claude-sonnet-4-5", activity: "edit core.mjs", startedAt: 5_000 }),
		child("/p/.worktrees/lockin/graph-engineering-8-x", { id: "fg1", agent: "(default)", activity: "read a.ts", startedAt: 1_000 }),
		child("/p/.worktrees/lockin/graph-engineering-14-y", { id: "fg0", endedAt: 9 }),
		child("/p", { id: "bg3.2", agent: "spec-auditor", task: "spec audit", activity: undefined, startedAt: 7_000 }),
		undefined,
	];
	assert.deepEqual(core.runningRows(children, STATUS), [
		{ id: "fg1", number: "08", agent: "pi", model: undefined, activity: "read a.ts", startedAt: 1_000 },
		{ id: "bg2", number: "15", agent: "implementer", model: "claude-sonnet-4-5", activity: "edit core.mjs", startedAt: 5_000 },
		{ id: "bg3.2", number: undefined, agent: "spec-auditor", model: undefined, activity: undefined, startedAt: 7_000 },
	], "running children only; the one with no ticket keeps its row; a plain child reads as pi");
	assert.deepEqual(core.runningRows(children, undefined).map((r) => [r.id, r.number]), [["fg1", undefined], ["bg2", undefined], ["bg3.2", undefined]], "no grind: every running child, no ticket numbers");

	const rows = core.runningRows(children, undefined);
	assert.deepEqual(core.boardLines({ rows, now: 65_000 }, 120, plain), [
		"⠴ fg1 · pi · 1m 4s · read a.ts",
		"⠴ bg2 · implementer · claude-sonnet-4-5 · 1m 0s · edit core.mjs",
		"⠴ bg3.2 · spec-auditor · 58s · starting…",
	], "outside a grind: no head line, one line per child with id, agent, model, elapsed and last activity");
	assert.deepEqual(core.boardLines({ status: STATUS, rows: core.runningRows(children, STATUS), now: 65_000 }, 120, plain), [
		"grind graph-engineering · 12/18 done · 3 ready · 1 needs you · ETA ~42 min",
		"⠴ 08 fg1 · pi · 1m 4s · read a.ts",
		"⠴ 15 bg2 · implementer · claude-sonnet-4-5 · 1m 0s · edit core.mjs",
		"⠴ bg3.2 · spec-auditor · 58s · starting…",
	], "in a grind: the head line, then every child, its ticket first when it has one");
	assert.equal(core.boardLines({ rows: rows.slice(1, 2), now: 65_000 }, 40, plain)[0], "⠴ bg2 · implementer · 1m 0s · edit core…", "narrow: the model goes first, then the agent");
	assert.deepEqual(core.boardLines({ rows: [], now: 0 }, 80, plain), [], "nothing runs, no grind: no lines");
	const many = Array.from({ length: 8 }, (_, i) => ({ id: `bg${i}`, startedAt: 0 }));
	assert.deepEqual(core.boardLines({ rows: many, now: 0 }, 80, plain).slice(4), ["⠋ bg4 · 0s · starting…", "  +3 more"], "no head line: six child lines at most");
});

test("board: the progress line carries done of total, ready, needs you and live's ETA", () => {
	const [line] = core.boardLines({ status: STATUS, rows: [], now: 0 }, 120, plain);
	assert.equal(line, "grind graph-engineering · 12/18 done · 3 ready · 1 needs you · ETA ~42 min");
	const eta = (e) => core.boardLines({ status: { ...STATUS, eta: e }, rows: [], now: 0 }, 120, plain)[0].split(" · ").at(-1);
	const ready = (n) => core.boardLines({ status: { ...STATUS, counts: { ...STATUS.counts, ready: n } }, rows: [], now: 0 }, 120, plain)[0].split(" · ")[2];
	assert.equal(ready(0), "0 ready", "status --json's ready count as is: grind.sh selftest E checks it counts only buildable tickets");
	assert.equal(eta({ left: 5, recent: 1, minutes: null }), "ETA unknown");
	assert.equal(eta({ left: 0, recent: 3, minutes: null }), "no buildable ticket left");
	assert.deepEqual(core.boardLines({ feature: "feat", rows: [], now: 0 }, 80, plain), ["grind feat · reading status…"], "before the first status answers");
	assert.deepEqual(core.boardLines({ feature: "feat", error: "status.ts: boom\nmore", rows: [], now: 0 }, 80, plain), ["grind feat · status failed: status.ts: boom"]);
	assert.deepEqual(core.boardLines({ status: STATUS, error: "boom", rows: [], now: 0 }, 80, plain), ["grind graph-engineering · status failed: boom"], "a failed reread shows instead of the last counts and ETA");
	const crash = "node:fs:441\n    return binding.readFileUtf8(path);\n                   ^\n\nError: EACCES: permission denied, open '/p/issues/09-t.md'\n    at readFileSync (node:fs:441:20)";
	assert.deepEqual(core.boardLines({ feature: "feat", error: crash, rows: [], now: 0 }, 200, plain), ["grind feat · status failed: Error: EACCES: permission denied, open '/p/issues/09-t.md'"], "a Node crash shows its error line, not the source line above it");
	assert.equal(core.inProgress(STATUS), true);
	assert.equal(core.inProgress({ ...STATUS, tickets: STATUS.tickets.slice(1) }), false);
	assert.equal(core.inProgress(undefined), false);
	const painted = core.boardLines({ status: STATUS, rows: [], now: 0 }, 120, (c, t) => `<${c}>${t}</${c}>`)[0];
	assert.match(painted, /<dim> · <\/dim><warning>1 needs you<\/warning>/, "the count that needs the user stands out, its separator stays dim");
	assert.match(core.boardLines({ status: { ...STATUS, counts: { ...STATUS.counts, needsHuman: 0 } }, rows: [], now: 0 }, 120, (c, t) => `<${c}>${t}</${c}>`)[0], /<dim> · <\/dim><dim>0 need you<\/dim>/);
});

test("board: one line per active ticket with a spinner that moves each second", () => {
	const tickets = [{ number: "08", activity: "read a.ts", startedAt: 0 }];
	const at = (now) => core.boardLines({ status: STATUS, rows: tickets, now }, 120, plain)[1];
	assert.equal(at(65_000), "⠴ 08 · 1m 5s · read a.ts");
	assert.notEqual(at(65_000)[0], at(66_000)[0], "the frame follows the clock");
	assert.equal(at(65_999)[0], at(65_000)[0], "one frame per second");
	assert.equal(core.boardLines({ status: STATUS, rows: [{ number: "09", startedAt: 0 }], now: 0 }, 120, plain)[1], "⠋ 09 · 0s · starting…");
});

test("board: six lines at most, +N more past five active tickets", () => {
	const many = (n) => Array.from({ length: n }, (_, i) => ({ number: String(i + 1).padStart(2, "0"), activity: "bash: x", startedAt: 0 }));
	const lines = (n) => core.boardLines({ status: STATUS, rows: many(n), now: 0 }, 100, plain);
	assert.equal(lines(0).length, 1);
	assert.equal(lines(5).length, 6);
	assert.equal(lines(5).at(-1), "⠋ 05 · 0s · bash: x");
	assert.equal(lines(6).length, 6);
	assert.deepEqual(lines(6).slice(4), ["⠋ 04 · 0s · bash: x", "  +2 more"]);
	assert.equal(lines(8).at(-1), "  +4 more");
});

test("board: every line fits narrow and wide widths, the least needed part goes first", () => {
	const tickets = [{ number: "15", activity: `bash: ${"x".repeat(200)} 漢字漢字`, startedAt: 0 }, ...Array.from({ length: 7 }, (_, i) => ({ number: String(i), activity: "漢字".repeat(60), startedAt: 0 }))]; // allow-lang: test data, wide characters
	for (let width = 0; width <= 220; width++) {
		const out = core.boardLines({ status: STATUS, rows: tickets, now: 3_725_000 }, width, plain);
		assert.ok(out.length <= 6);
		for (const line of out) assert.ok(core.cellWidth(line) <= width, `width ${width}: ${JSON.stringify(line)} is ${core.cellWidth(line)} cells`);
	}
	const at = (w) => core.boardLines({ status: STATUS, rows: tickets.slice(0, 1), now: 3_725_000 }, w, plain);
	assert.equal(at(60)[0], "grind · 12/18 done · 3 ready · 1 needs you · ETA ~42 min", "the feature name goes first");
	assert.equal(at(40)[0], "grind · 12/18 done · 1 needs you", "then the ETA, then ready");
	assert.equal(at(20)[0], "grind · 12/18 done");
	assert.equal(at(12)[0], "grind · 12/…");
	assert.equal(at(40)[1], `⠴ 15 · 1h 2m · bash: ${"x".repeat(18)}…`);
	assert.equal(at(14)[1], "⠴ 15 · bash: …", "the elapsed time goes before the activity");
	assert.equal(core.cellWidth("漢字a\u0301"), 5, "wide CJK and combining marks"); // allow-lang: test data, wide characters
	const painted = core.boardLines({ status: STATUS, rows: tickets.slice(0, 1), now: 0 }, 30, (c, t) => `<${c}>${t}</${c}>`);
	assert.ok(painted.every((l) => core.cellWidth(l.replace(/<\/?\w+>/g, "")) <= 30), "colour wraps the fitted text, never adds cells");
});

test("subagent live view: every row fits one line at any width, cut with an ellipsis like the Board", () => {
	const wide = "漢字".repeat(40); // allow-lang: test data, wide characters
	const tasks = [{ task: `script:child review ${wide}\nmore` }, { agent: "implementer" }, { task: "x".repeat(90) }, { task: "queued one" }];
	const details = {
		running: true,
		results: [
			{ activity: `bash: sleep 45 && echo ${wide}`, toolUses: 1, contextTokens: 12_400, startedAt: 0 },
			{ toolUses: 0, startedAt: 0 },
			{ failed: true, errorMessage: `403 balance\n${"y".repeat(200)}`, toolUses: 2, startedAt: 0, endedAt: 3_000 },
			undefined,
		],
	};
	const done = { running: false, results: [{ toolUses: 1, contextTokens: 110, startedAt: 0, endedAt: 49_000 }] };
	const call = (args, w) => core.liveCallLine(args, w, plain);
	for (let width = 0; width <= 220; width++) {
		const lines = [...core.liveLines(details, tasks, width, plain, 65_000), ...core.liveLines(done, [], width, plain), call({ tasks }, width), call({ agent: "implementer", task: `${wide} ${"z".repeat(100)}` }, width)];
		assert.equal(lines.length, 9, `width ${width}: two lines per running child, one per ended or queued child, one call line each`);
		for (const line of lines) assert.ok(!line.includes("\n") && core.cellWidth(line) <= width, `width ${width}: ${JSON.stringify(line)} is ${core.cellWidth(line)} cells`);
	}
	const at = (w) => core.liveLines(details, tasks, w, plain, 65_000);
	assert.deepEqual(at(56), [
		"  ⎿  1. script:child revi… · bash: sleep 45 && echo 漢…", // allow-lang: test data, wide characters; the next one needs 2 cells, 1 is left
		"     1 tool use · 12k tokens · 1m 5s",
		"  ⎿  2. implementer · starting…",
		"     0 tool uses · 0 tokens · 1m 5s",
		`  ⎿  3. ${"x".repeat(17)}… · Failed: 403 balance ${"y".repeat(6)}…`,
		"  ⎿  4. queued one · queued",
	], "the label takes at most a third of the width, the rest goes to the activity");
	assert.equal(at(200)[0], `  ⎿  1. script:child review ${"漢字".repeat(4)}漢… · bash: sleep 45 && echo ${"漢字".repeat(31)}漢…`, "a wide terminal keeps the 40-cell label, counted in cells"); // allow-lang: test data, wide characters
	assert.deepEqual(core.liveLines(done, [], 41, plain), ["  ⎿  Done (1 tool use · 110 tokens · 49s)"]);
	assert.deepEqual(core.liveLines(done, [], 30, plain), ["  ⎿  Done (1 tool use · 110 t…"]);
	assert.equal(call({ agent: "implementer", task: "look around\nmore" }, 200), "Subagent(implementer) look around");
	assert.equal(call({ chain: [{}, {}] }, 200), "Subagent(chain · 2)");
	assert.equal(call({ task: "z".repeat(100) }, 30), `Subagent(pi) ${"z".repeat(16)}…`);
	const painted = core.liveLines(details, tasks, 56, (c, t) => `<${c}>${t}</${c}>`, 65_000);
	assert.ok(painted.every((l) => core.cellWidth(l.replace(/<\/?\w+>/g, "")) <= 56), "colour wraps the fitted text, never adds cells");
	assert.match(painted[0], /<accent>1\. script:child revi… · <\/accent>bash: /);
	assert.match(painted[1], /^     <dim>1 tool use/);
});

test("board: /lockin board toggles, other args unchanged", () => {
	assert.deepEqual(core.parseLockinArgs("board"), { action: "board" });
	assert.deepEqual(core.parseLockinArgs(" Board "), { action: "board" });
	assert.deepEqual(core.parseLockinArgs("board the train"), { action: "on", task: "board the train" });
});

test("coldCompact: compact first only when the prompt cache expired and the context is 100k+ tokens", () => {
	const at = (min) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
	const now = Date.parse(at(40));
	const reply = (min) => ({ type: "message", timestamp: at(min), message: { role: "assistant" } });
	const warm = (min) => ({ type: "usage", kind: "cache_warm", timestamp: at(min) });
	const user = (min) => ({ type: "message", timestamp: at(min), message: { role: "user" } });
	assert.deepEqual(core.coldCompact([reply(0), user(1)], now, 300, 412_000), { idleMin: 40, tokens: 412_000 }, "40 min after the last request");
	assert.equal(core.coldCompact([reply(0)], now, 300, 99_999), undefined, "a small context is cheap to re-cache");
	assert.equal(core.coldCompact([reply(0)], now, 300, undefined), undefined, "unknown context size");
	assert.equal(core.coldCompact([reply(0), warm(36)], now, 300, 412_000), undefined, "cache warming kept it alive 4 min ago");
	assert.deepEqual(core.coldCompact([reply(0), warm(30)], now, 300, 412_000), { idleMin: 10, tokens: 412_000 }, "warming stopped 10 min ago");
	assert.equal(core.coldCompact([reply(0)], now, 3600, 412_000), undefined, "a 1 h cache is still alive at 40 min");
	assert.equal(core.coldCompact([user(0)], now, 300, 412_000), undefined, "nothing was ever sent");
});

test("cacheStats: hit share of reply prompts, requests that re-wrote the cache, own dollars with warming, subagents' dollars", () => {
	const reply = (cacheRead, cacheWrite, total, cw = cacheWrite * 5e-6) => ({ type: "message", message: { role: "assistant", usage: { input: 0, cacheRead, cacheWrite, cost: { total, cacheWrite: cw } } } });
	const entries = [
		reply(0, 100_000, 0.5),
		reply(100_000, 2_000, 0.03),
		{ type: "usage", kind: "cache_warm", usage: { cacheRead: 102_000, cost: { total: 0.02 } } },
		reply(0, 104_000, 0.52), // the cache expired: re-written
		{ type: "message", message: { role: "toolResult", toolName: "subagent", details: { results: [{ usage: { input: 0, cacheRead: 90_000, cacheWrite: 10_000, cost: { total: 1.5 } } }, { usage: { input: 0, cacheRead: 0, cacheWrite: 100_000, cost: { total: 0.5 } } }] } } },
		{ type: "compaction" },
		reply(4_000, 30_000, 0.15), // a compaction re-writes by design: no miss
	];
	const s = core.cacheStats(entries);
	assert.deepEqual({ misses: s.misses, missUsd: s.missUsd, subagents: s.subagents }, { misses: 1, missUsd: 0.52, subagents: 2 });
	assert.ok(Math.abs(s.usd - 1.2) < 1e-9 && Math.abs(s.subUsd - 2) < 1e-9 && s.warmUsd === 0.02);
	assert.equal(Math.round((100 * s.reads) / s.prompt), 31);
	assert.equal(core.cacheStatusText(s), "main 31% hit · 1 lost $0.52 · $1.22 │ 2 subs 45% hit · $2.00");
	assert.equal(core.cacheStatusText(core.cacheStats(entries.slice(0, 2))), "main 50% hit · 0 lost $0.00 · $0.53", "no subagent part without subagents");
	assert.equal(core.cacheStatusText(core.cacheStats([])), undefined, "nothing sent yet");
});

test("plan limits: Anthropic's unified rate limit headers -> footer text and a ledger row", () => {
	const reset5 = Date.UTC(2026, 11, 8, 7, 0) / 1000, reset7 = Date.UTC(2026, 11, 14, 2, 0) / 1000;
	const h = {
		"anthropic-ratelimit-unified-5h-utilization": "0.85", "anthropic-ratelimit-unified-5h-reset": String(reset5), "anthropic-ratelimit-unified-5h-status": "allowed",
		"anthropic-ratelimit-unified-7d-utilization": "0.09", "anthropic-ratelimit-unified-7d-reset": String(reset7), "anthropic-ratelimit-unified-7d-status": "allowed",
		"anthropic-ratelimit-unified-overage-utilization": "0.0", "anthropic-ratelimit-unified-overage-status": "allowed",
		"anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-representative-claim": "five_hour",
	};
	const l = core.planLimits(h);
	assert.deepEqual(l, { fiveHour: 0.85, fiveHourReset: reset5 * 1000, week: 0.09, weekReset: reset7 * 1000, overage: 0, status: "allowed", claim: "five_hour" });
	const local = (ms, o) => new Date(ms).toLocaleString("en-GB", { hour12: false, ...o });
	assert.equal(core.limitsStatusText(l), `5h 85% →${local(reset5 * 1000, { hour: "2-digit", minute: "2-digit" })} · week 9% →${local(reset7 * 1000, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`);
	assert.match(core.limitsStatusText({ ...l, fiveHour: 1, status: "allowed_warning", overage: 0.12 }), /^5h 100% .* · credits 12% of limit$/);
	assert.equal(core.planLimits({ "content-type": "text/event-stream" }), undefined, "an API key or another provider has no plan limits");
	assert.equal(core.limitsRow(l, Date.UTC(2026, 11, 8, 3, 0)), `2026-12-08T03:00:00.000Z\t0.85\t0.09\t0\tallowed\tfive_hour\t${new Date(reset5 * 1000).toISOString()}\t${new Date(reset7 * 1000).toISOString()}`);
});

test("grind runs: a run stopped with tickets in progress and its last session gone (a synthetic Event log shaped like a stopped run's)", () => {
	const file = "/p/.scratch/.wave-review/feat/EVENTS.tsv";
	const text = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "grind-stopped-EVENTS.tsv"), "utf8");
	const [run] = core.grindRuns([{ file, text }]);
	const first = "11111111-aaaa-7000-8000-000000000001", last = "22222222-bbbb-7000-8000-000000000002";
	assert.deepEqual(run.inProgress, ["82", "86", "90"], "a refused set done leaves its ticket in progress");
	assert.deepEqual([...run.sessions], [first, last]);
	assert.equal(run.last, last);
	assert.deepEqual(core.stoppedRuns([run], () => false), [run]);
	assert.deepEqual(core.stoppedRuns([run], (id) => id === last), [], "its last session still runs");
	const finished = core.grindRuns([{ file, text: text + ["82", "86", "90"].map((t) => `2026-03-03T04:00:00Z\tset done\t${t}\t0\t\t${last}\n`).join("") }]);
	assert.deepEqual(core.stoppedRuns(finished, () => false), [], "nothing in progress, nothing to resume");
	const merged = core.grindRuns([{ file, text: text + `2026-03-03T04:00:00Z\tset done (merged abc1234)\t82\t0\t\t${last}\n` }]);
	assert.deepEqual(merged[0].inProgress, ["86", "90"], "a status with a note after it is still that status");
	const files = { 86: "# 86\n\n**Status:** done (merged abc1234)\n", 90: "# 90\n\n**Status:** wontfix\n" };
	const read = core.grindRuns([{ file, text }], (log, t) => (log === file && files[t] ? core.ticketStatus(files[t]) : undefined));
	assert.deepEqual(read[0].inProgress, ["82"], "the ticket file wins: a set that died of SIGPIPE after writing, or a status set by hand");
	assert.equal(core.ticketStatus("Status: In-Progress"), "in-progress");
	assert.equal(core.ticketStatus("# no status"), undefined);
	assert.equal(core.stoppedRunText(run), `Grind run feat (/p) stopped with 3 tickets in progress (82, 86, 90); its last session is not running. Resume: pi --session ${last}`);
	assert.equal(core.grindStopText(run, "Request aborted", last), `Grind run feat (/p) stopped: Request aborted. 3 tickets in progress (82, 86, 90). Resume: pi --session ${last}`);
});
