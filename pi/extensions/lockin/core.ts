// Pure logic for the lockin pi extension. No pi imports, so `node --test` runs it directly.
import * as fs from "node:fs";
import * as path from "node:path";
import { dropHeredocs, QUOTED, shlexSplit, unwrapShellC } from "../../../hooks/test_guard.ts";

export const MAX_PARALLEL_TASKS = 8;
export const MAX_CONCURRENCY = 4;
export const MAX_RESULT_BYTES = 50 * 1024;
export const LOCKIN_ENTRY = "lockin-mode"; // session entry type; kept so pre-rename sessions resume
export const LOCKIN_STATUS = "lockin";
export const ALIASES = ["opus", "sonnet", "haiku", "fable"];

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

function unquote(value) {
	const v = value.trim();
	if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
	return v;
}

function scalar(value) {
	const v = unquote(value);
	if (/^(true|yes)$/i.test(value.trim())) return true;
	if (/^(false|no)$/i.test(value.trim())) return false;
	if (value.trim().startsWith("[") && value.trim().endsWith("]")) {
		return value
			.trim()
			.slice(1, -1)
			.split(",")
			.map((item) => unquote(item))
			.filter(Boolean);
	}
	return v;
}

/**
 * Minimal YAML frontmatter reader for agent files: `key: value`, quoted values,
 * booleans, inline `[a, b]` lists, `- item` lists and `|` / `>` block scalars.
 * Returns { frontmatter: {}, body } and never throws.
 */
export function parseFrontmatter(text) {
	const normalized = String(text ?? "").replace(/^﻿/, "").replace(/\r\n/g, "\n");
	const match = normalized.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
	if (!match) return { frontmatter: {}, body: normalized };
	const lines = match[1].split("\n");
	const frontmatter = {};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const kv = line.match(/^([A-Za-z0-9_-]+):[ \t]*(.*)$/);
		if (!kv) continue;
		const [, key, raw] = kv;
		if (/^[|>][+-]?$/.test(raw.trim())) {
			const folded = raw.trim().startsWith(">");
			const block = [];
			while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === "")) block.push(lines[++i].trim());
			frontmatter[key] = block.join(folded ? " " : "\n").trim();
			continue;
		}
		if (raw.trim() === "") {
			const items = [];
			while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) items.push(unquote(lines[++i].replace(/^\s*-\s+/, "")));
			frontmatter[key] = items.length ? items : "";
			continue;
		}
		frontmatter[key] = scalar(raw);
	}
	return { frontmatter, body: normalized.slice(match[0].length) };
}

// ---------------------------------------------------------------------------
// Tools: Claude Code names -> pi names
// ---------------------------------------------------------------------------

const TOOL_MAP = {
	read: "read",
	grep: "grep",
	glob: "find",
	find: "find",
	ls: "ls",
	bash: "bash",
	edit: "edit",
	multiedit: "edit",
	notebookedit: "edit",
	write: "write",
	agent: "subagent",
	task: "subagent",
	subagent: "subagent",
};

const MUTATING_TOOLS = new Set(["edit", "write"]);

/**
 * Map a Claude Code `tools` list onto pi tool names.
 * Returns { tools: string[] | undefined, dropped: string[] }.
 * `tools` is undefined when the agent did not restrict tools.
 * mcp__* names pass through unchanged; names with no pi equivalent (WebFetch, TodoWrite, ...) are dropped.
 */
export function mapTools(list) {
	if (list === undefined || list === null || list === "") return { tools: undefined, dropped: [] };
	const items = Array.isArray(list) ? list : String(list).split(",");
	const tools = [];
	const dropped = [];
	for (const raw of items) {
		const name = String(raw).trim();
		if (!name) continue;
		const mapped = name.startsWith("mcp__") ? name : TOOL_MAP[name.toLowerCase()];
		if (!mapped) dropped.push(name);
		else if (!tools.includes(mapped)) tools.push(mapped);
	}
	return { tools, dropped };
}

/** An agent is read-only when it says so, or when it lists tools and none of them mutates files. */
export function isReadonly(frontmatterReadonly, tools) {
	if (frontmatterReadonly === true) return true;
	if (!tools) return false;
	return !tools.some((tool) => MUTATING_TOOLS.has(tool));
}

/**
 * pi CLI flags for an agent's tool restriction.
 * Explicit tool lists become a `--tools` allowlist; read-only agents without a usable list
 * get `--exclude-tools edit,write`. Bash cannot be made read-only by pi, so the prompt says so too.
 */
export function toolArgs(agent) {
	if (!agent) return [];
	if (agent.tools?.length) {
		const tools = agent.readonly ? agent.tools.filter((tool) => !MUTATING_TOOLS.has(tool)) : agent.tools;
		if (tools.length) return ["--tools", tools.join(",")];
	}
	if (agent.readonly) return ["--exclude-tools", "edit,write"];
	return [];
}

export const READONLY_NOTE =
	"You are a read-only agent. Do not create, modify or delete files, including through bash redirection, sed -i, git commands that change the tree, or any other side channel. Report findings instead.";

/**
 * The words of a brief that ask the agent to write a file ("Write your table to <dir>/spec-coverage.md"), or undefined.
 * A read-only agent cannot, so its caller waits for a file that never appears (five spec-auditor briefs, retro 2026-12-06).
 */
export function writeAsk(task) {
	const re = /\b(write|save)\b[^.\n]{0,60}?\b(to|into|at)\s+[`'"]?[\w~./-]*\.(md|json|txt|html|csv|log|ya?ml)\b/gi;
	for (const m of String(task).matchAll(re)) {
		if (!/\b(not|never|n't)\s*$/i.test(task.slice(Math.max(0, m.index - 12), m.index))) return m[0];
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

/** Parse one agent markdown file. Returns undefined when it lacks a name. */
export function parseAgent(text, filePath, source) {
	const { frontmatter, body } = parseFrontmatter(text);
	const name = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : undefined;
	if (!name) return undefined;
	const { tools, dropped } = mapTools(frontmatter.tools);
	const model = typeof frontmatter.model === "string" && frontmatter.model.trim() ? frontmatter.model.trim() : "inherit";
	return {
		name,
		description: typeof frontmatter.description === "string" ? frontmatter.description : "",
		model,
		tools,
		droppedTools: dropped,
		readonly: isReadonly(frontmatter.readonly, tools),
		systemPrompt: body.trim(),
		source,
		filePath,
	};
}

export function loadAgentDir(directory, source) {
	let entries;
	try {
		entries = fs.readdirSync(directory, { withFileTypes: true });
	} catch {
		return [];
	}
	const agents = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.name.endsWith(".md") || (!entry.isFile() && !entry.isSymbolicLink())) continue;
		const filePath = path.join(directory, entry.name);
		try {
			const agent = parseAgent(fs.readFileSync(filePath, "utf8"), filePath, source);
			if (agent) agents.push(agent);
		} catch {
			// One broken agent file must not take the others down.
		}
	}
	return agents;
}

/** Nearest `.pi/agents` directory walking up from cwd. */
export function findProjectAgentsDir(cwd) {
	let directory = path.resolve(cwd);
	while (true) {
		const candidate = path.join(directory, ".pi", "agents");
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			// keep walking
		}
		const parent = path.dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

/**
 * Discover agents in precedence order: lockin repo, then user, then project.
 * A later source overrides an earlier agent with the same name.
 * `dirs` = { lockin, user, project } (any may be undefined); scope filters sources.
 */
export function discoverAgents(dirs, scope = "all") {
	const byName = new Map();
	const add = (list) => list.forEach((agent) => byName.set(agent.name, agent));
	if (scope !== "project" && dirs.lockin) add(loadAgentDir(dirs.lockin, "lockin"));
	if (scope !== "project" && dirs.user) add(loadAgentDir(dirs.user, "user"));
	if ((scope === "all" || scope === "project") && dirs.project) add(loadAgentDir(dirs.project, "project"));
	return [...byName.values()];
}

// ---------------------------------------------------------------------------
// Model aliases
// ---------------------------------------------------------------------------

function familyVersion(id, family) {
	const m = id.match(new RegExp(`^claude-${family}-(\\d+)(?:-(\\d{1,2}))?$`));
	return m ? [Number(m[1]), Number(m[2] ?? 0)] : undefined;
}

function newest(models, family, provider) {
	let best;
	for (const model of models) {
		if (provider && model.provider !== provider) continue;
		const version = familyVersion(model.id, family);
		if (!version) continue;
		if (!best || version[0] > best.version[0] || (version[0] === best.version[0] && version[1] > best.version[1])) {
			best = { model, version };
		}
	}
	return best ? `${best.model.provider}/${best.model.id}` : undefined;
}

/**
 * Default alias map from the models pi knows: newest claude opus/sonnet/haiku/fable,
 * preferring `provider`. fable falls back to opus, haiku to sonnet; anything still missing is "inherit".
 */
export function defaultAliases(models, provider) {
	const pick = (family) => newest(models, family, provider) ?? newest(models, family);
	const aliases = { opus: pick("opus"), sonnet: pick("sonnet"), haiku: pick("haiku"), fable: pick("fable") };
	aliases.fable ??= aliases.opus;
	aliases.haiku ??= aliases.sonnet;
	for (const key of ALIASES) aliases[key] ??= "inherit";
	return aliases;
}

export function readModelConfig(file) {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!parsed || typeof parsed.aliases !== "object" || !parsed.aliases) return undefined;
		const aliases = {};
		for (const [key, value] of Object.entries(parsed.aliases)) if (typeof value === "string") aliases[key] = value;
		return { version: 1, aliases };
	} catch {
		return undefined;
	}
}

export function writeModelConfig(file, config) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * Resolve the pi model for a child.
 * Precedence: explicit task model, then the agent's frontmatter model, then inherit.
 * Aliases go through config; "inherit" (or an alias mapped to it) means the parent model.
 * Anything else is passed to `pi --model` unchanged. Returns undefined when nothing is known.
 */
export function resolveModel({ requested, agentModel, aliases = {}, parentModel }) {
	const value = (requested ?? agentModel ?? "inherit").trim();
	const mapped = Object.hasOwn(aliases, value) ? aliases[value] : value;
	if (!mapped || mapped === "inherit") return parentModel;
	return mapped;
}

// ---------------------------------------------------------------------------
// Child sessions
// ---------------------------------------------------------------------------

/** A pi session id: only [A-Za-z0-9._-], starting and ending alphanumeric. */
function sessionSlug(value) {
	return String(value ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
}

/**
 * pi flags that save a child's session as `<sessionsRoot>/subagents/<parent id>/<time>_<agent>-<rand>.jsonl`,
 * named after its agent, so a long run stays replayable (a grind run left 54 subagent-hours with no transcript, retro 2026-12-07).
 * session-trends.ts globs `sessions/*\/*.jsonl` (top level only), so these children stay out of the user's per-day numbers.
 */
export function sessionArgs(sessionsRoot, parentId, agentName, rand) {
	const name = agentName || "default";
	const dir = path.join(sessionsRoot, "subagents", sessionSlug(parentId) || "no-parent");
	return ["--session-dir", dir, "--session-id", `${sessionSlug(name) || "default"}-${rand}`, "--name", name];
}

// ---------------------------------------------------------------------------
// Keep the Mac awake while agents run
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Cold compaction: a prompt after the prompt cache expired re-writes the whole context at the cache-write price,
// so a big context is compacted first (tokens.ts simulate prices what it saves on real sessions).
// ---------------------------------------------------------------------------

export const COLD_COMPACT_MIN_TOKENS = 100_000;

// ---------------------------------------------------------------------------
// Cache counter: the session's prompt cache and dollars in the footer (tokens.ts reads the same logs for a month).
// ---------------------------------------------------------------------------

export const CACHE_STATUS = "lockin-cache";
const CACHE_MISS_TOKENS = 5000; // tokens.ts MISS: a smaller re-write is normal growth

/**
 * A session's entries -> { reads, prompt } (cache-read and all prompt tokens of its replies), misses (replies that re-wrote
 * 5k+ tokens the previous reply had cached, a compaction aside) with missUsd (their cache-write dollars), usd (its replies),
 * warmUsd (cache warming refreshes), and subagents with subReads, subPrompt and subUsd (each subagent tool result's
 * children, from the usage the tool reports, and each background child's result message).
 */
export function cacheStats(entries) {
	const s = { reads: 0, prompt: 0, misses: 0, missUsd: 0, usd: 0, warmUsd: 0, subagents: 0, subReads: 0, subPrompt: 0, subUsd: 0 };
	let prev;
	for (const e of entries) {
		if (e.type === "compaction") prev = undefined;
		if (e.type === "usage") s.warmUsd += e.usage?.cost?.total ?? 0;
		const m = e.type === "message" ? e.message : undefined;
		const subs = m?.role === "toolResult" && m.toolName === "subagent" ? m.details?.results : e.type === "custom_message" && e.customType === BACKGROUND_RESULT && e.details ? [e.details] : undefined;
		if (subs) {
			for (const r of subs) {
				const u = r.usage ?? {};
				s.subagents++;
				s.subUsd += u.cost?.total ?? 0;
				s.subReads += u.cacheRead ?? 0;
				s.subPrompt += (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
			}
		}
		if (m?.role !== "assistant" || !m.usage) continue;
		const u = m.usage, ctx = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
		s.usd += u.cost?.total ?? 0;
		s.reads += u.cacheRead ?? 0;
		s.prompt += ctx;
		if (prev !== undefined && prev - (u.cacheRead ?? 0) > CACHE_MISS_TOKENS && (u.cacheWrite ?? 0) > CACHE_MISS_TOKENS) {
			s.misses++;
			s.missUsd += u.cost?.cacheWrite ?? 0;
		}
		prev = ctx;
	}
	return s;
}

/** `main 96% hit · 2 lost $1.10 · $14.20 │ 3 subs 98% hit · $5.40`, or undefined before the first reply; short, as the
 * footer joins every status on one line. */
export function cacheStatusText(s) {
	if (!s.prompt) return undefined;
	const usd = (n) => `$${n.toFixed(2)}`, pct = (a, b) => `${Math.round((100 * a) / (b || 1))}%`;
	const subs = s.subagents ? ` │ ${s.subagents} sub${s.subagents === 1 ? "" : "s"} ${pct(s.subReads, s.subPrompt)} hit · ${usd(s.subUsd)}` : "";
	return `main ${pct(s.reads, s.prompt)} hit · ${s.misses} lost ${usd(s.missUsd)} · ${usd(s.usd + s.warmUsd)}${subs}`;
}

// ---------------------------------------------------------------------------
// Plan limits: a Claude subscription's 5 hour and weekly usage, from the unified rate limit headers Anthropic sends on
// every response to a subscription (OAuth) request; an API key gets none.
// ---------------------------------------------------------------------------

export const LIMITS_HEADER = "time\t5h\tweek\toverage\tstatus\tclaim\t5h_reset\tweek_reset";
const H = "anthropic-ratelimit-unified-";

/** Response headers -> { fiveHour, week, overage (shares, 1 = the limit), resets in ms, status, claim }, or undefined. */
export function planLimits(headers) {
	const num = (k) => (headers?.[H + k] === undefined ? NaN : Number(headers[H + k]));
	if (Number.isNaN(num("5h-utilization")) || Number.isNaN(num("7d-utilization"))) return undefined;
	return {
		fiveHour: num("5h-utilization"), fiveHourReset: num("5h-reset") * 1000, week: num("7d-utilization"), weekReset: num("7d-reset") * 1000,
		overage: Number.isNaN(num("overage-utilization")) ? 0 : num("overage-utilization"), status: headers[H + "status"] ?? "", claim: headers[H + "representative-claim"] ?? "",
	};
}

/** `5h 85% →14:00 · week 9% →Mon 09:00` (usage, then the local reset time), plus the usage credits share once a limit is spent. */
export function limitsStatusText(l) {
	const at = (ms, o) => new Date(ms).toLocaleString("en-GB", { hour12: false, ...o });
	const pct = (x) => `${Math.round(x * 100)}%`;
	const credits = l.fiveHour >= 1 || l.week >= 1 ? ` · credits ${pct(l.overage)} of limit` : "";
	return `5h ${pct(l.fiveHour)} →${at(l.fiveHourReset, { hour: "2-digit", minute: "2-digit" })} · week ${pct(l.week)} →${at(l.weekReset, { weekday: "short", hour: "2-digit", minute: "2-digit" })}${credits}`;
}

/** One ledger row (LIMITS_HEADER columns) for a reading at `now`. */
export function limitsRow(l, now) {
	const iso = (ms) => new Date(ms).toISOString();
	return [iso(now), l.fiveHour, l.week, l.overage, l.status, l.claim, iso(l.fiveHourReset), iso(l.weekReset)].join("\t");
}

/**
 * { idleMin, tokens } when the next prompt should compact first: the last request to the provider (a reply or a
 * cache warming refresh) is older than the cache lifetime `ttlSec` and the context holds 100k+ tokens; else undefined.
 */
export function coldCompact(branch, now, ttlSec, tokens) {
	if (!(tokens >= COLD_COMPACT_MIN_TOKENS)) return undefined;
	const last = branch.findLast((e) => e.type === "usage" || (e.type === "message" && e.message?.role === "assistant"));
	const idle = last ? now - Date.parse(last.timestamp) : NaN;
	return idle > ttlSec * 1000 ? { idleMin: Math.round(idle / 60_000), tokens } : undefined;
}

export const AWAKE_IDLE_RELEASE_MS = 2 * 60_000;
export const POWER_RECHECK_MS = 5 * 60_000;
export const BATTERY_FLOOR_PERCENT = 30;

/** `pmset -g batt` -> { ac, percent }. Anything but 'Battery Power' counts as plugged in; no battery line leaves percent undefined. */
export function parsePower(text) {
	const m = String(text ?? "").match(/(\d+)%/);
	return { ac: !/'Battery Power'/.test(text ?? ""), percent: m ? Number(m[1]) : undefined };
}

/**
 * Hold `caffeinate -i` while an agent runs or ran within the last 2 min, the Mac idle-slept mid-run even on AC (retro 2026-12-07).
 * The user's rule: on battery only while the charge is above 30%.
 */
export function holdAwake({ running, lastBusyAt, now, power }) {
	const busy = running || (lastBusyAt !== undefined && now - lastBusyAt < AWAKE_IDLE_RELEASE_MS);
	return Boolean(busy && (power.ac || power.percent === undefined || power.percent > BATTERY_FLOOR_PERCENT));
}

// ---------------------------------------------------------------------------
// Request shape and scheduling
// ---------------------------------------------------------------------------

/** Validate tool params and normalize to { mode, tasks }. Throws on bad input. */
export function normalizeRequest(params) {
	const single = typeof params.task === "string" && params.task.trim() !== "";
	const parallel = Array.isArray(params.tasks) && params.tasks.length > 0;
	const chain = Array.isArray(params.chain) && params.chain.length > 0;
	const modes = Number(single) + Number(parallel) + Number(chain);
	if (modes !== 1) throw new Error("Provide exactly one mode: task (single), tasks (parallel) or chain.");
	if (parallel && params.tasks.length > MAX_PARALLEL_TASKS) {
		throw new Error(`At most ${MAX_PARALLEL_TASKS} parallel tasks are allowed, got ${params.tasks.length}.`);
	}
	// Top-level agent, model and cwd are every task's default: a journeys grind run sent 13 parallel waves as
	// `{agent: "implementer", tasks: [...]}` and all 40 children ran as the default agent, without the role's rules (retro 2026-12-04).
	const items = single ? [{ task: params.task }] : parallel ? params.tasks : params.chain;
	const list = items.map((task) => ({
		...task,
		agent: task.agent ?? params.agent,
		model: task.model ?? params.model,
		cwd: task.cwd ?? params.cwd,
	}));
	for (const [index, task] of list.entries()) {
		if (typeof task.task !== "string" || !task.task.trim()) throw new Error(`Task ${index + 1} has an empty task.`);
	}
	return { mode: single ? "single" : parallel ? "parallel" : "chain", tasks: list };
}

/** Run callback over items with at most `limit` in flight. Results keep input order. */
export async function runLimited(items, limit, callback) {
	const results = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) {
				const index = next++;
				results[index] = await callback(items[index], index);
			}
		}),
	);
	return results;
}

export function interpolatePrevious(task, previous) {
	return task.replaceAll("{previous}", previous);
}

/**
 * Run chain steps in order, feeding each step's final text into the next step's `{previous}`.
 * `run(step, index)` resolves to a child result. Stops at the first failure.
 */
export async function runChain(steps, run) {
	const results = [];
	let previous = "";
	for (const [index, step] of steps.entries()) {
		const result = await run({ ...step, task: interpolatePrevious(step.task, previous) }, index);
		results.push(result);
		if (isFailure(result)) return { results, failedAt: index };
		previous = finalText(result);
	}
	return { results, failedAt: undefined };
}

// ---------------------------------------------------------------------------
// Child results
// ---------------------------------------------------------------------------

export function emptyUsage() {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

export function addUsage(total, usage) {
	if (!usage) return total;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) total[key] += usage[key] ?? 0;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"]) total.cost[key] += usage.cost?.[key] ?? 0;
	return total;
}

/**
 * Fold one `pi --mode json` stdout line into a child result. Ignores non-JSON noise.
 * A tool call or a finished message moves `lastEventAt` (the stall watchdog's clock); usage, cache_warm and streaming events do not,
 * except a running subagent call's updates, which carry its children's clocks: a child that waits on its grandchildren lives as
 * long as they do, and stalls with them.
 */
export function applyEventLine(result, line, now = Date.now()) {
	if (!line.trim()) return false;
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		return false;
	}
	// agent_settled is the last event of a print run. Extensions that keep handles open
	// (e.g. a spawned MCP server) can stop the child from exiting, so the runner stops it.
	if (event?.type === "agent_settled") {
		result.settled = true;
		return false;
	}
	if (event?.type === "tool_execution_start") {
		result.toolUses = (result.toolUses ?? 0) + 1;
		result.activity = describeTool(event.toolName, event.args);
		result.lastTool = describeTool(event.toolName, event.args, 400); // long enough to show the call it waits on past a cd and a source
		result.lastEventAt = result.lastToolAt = now;
		result.callTimeoutMs = callTimeout(event.toolName, event.args);
		return true;
	}
	if (event?.type === "tool_execution_update" && event.toolName === "subagent") {
		const clocks = (event.partialResult?.details?.results ?? []).map((r) => r?.lastEventAt ?? r?.startedAt).filter(Number.isFinite);
		if (clocks.length) result.lastEventAt = Math.max(result.lastEventAt ?? 0, ...clocks);
		return false;
	}
	if (event?.type === "message_end") result.lastEventAt = now;
	if (event?.type !== "message_end" || event.message?.role !== "assistant") return false;
	const message = event.message;
	result.turns += 1;
	addUsage(result.usage, message.usage);
	if (message.usage?.totalTokens) result.contextTokens = message.usage.totalTokens;
	result.stopReason = message.stopReason;
	result.errorMessage = message.errorMessage;
	if (message.model) result.model = message.provider ? `${message.provider}/${message.model}` : message.model;
	const text = (Array.isArray(message.content) ? message.content : [])
		.filter((part) => part?.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
	if (text) {
		result.text = text;
		result.activity = maskSecrets(text.split("\n").find((line) => line.trim())?.trim() ?? "").slice(0, 80);
	}
	return true;
}

// ---------------------------------------------------------------------------
// Live progress display (Claude Code-style: activity + tool uses · tokens · time)
// ---------------------------------------------------------------------------

// A secret's value after a name that says it holds one (header, flag, env var, query or JSON key), a bearer token, curl's
// -u password, and a long token-like run (upper, lower and digit, so commit SHAs, uuids and paths stay).
const SECRETS = [
	[/([\w-]*(?:token|secret|passw(?:or)?d|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization)[\w-]*["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s'"&,;}]+/gi, "$1***"],
	[/\b(bearer\s+)(?!\*\*\*)[^\s'"]+/gi, "$1***"],
	[/((?:^|\s)(?:-u|--user)\s+["']?[^:\s'"]+:)[^\s'"]+/g, "$1***"],
	[/(?<![\w-])(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{32,}(?![\w-])/g, "***"],
];

/** Text with secret values replaced by `***`: what a child runs reaches the live view, a stalled message and a Telegram ping. */
export function maskSecrets(text) {
	return SECRETS.reduce((out, [pattern, to]) => out.replace(pattern, to), text);
}

/** One-line summary of a tool call, secrets masked: `read src/a.ts`, `bash: go test ./x`. */
export function describeTool(name, args, max = 80) {
	const a = args ?? {};
	const key = a.path ?? a.file_path ?? a.command ?? a.pattern ?? a.query ?? a.url ?? a.task;
	const detail = typeof key === "string" ? maskSecrets(key.replace(/\s+/g, " ").trim()) : "";
	const line = detail ? `${name}${a.command ? ":" : ""} ${detail}` : String(name);
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function formatTokens(n) {
	if (!n) return "0";
	return n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
}

export function formatDuration(ms) {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** `3 tool uses · 12.4k tokens · 1m 5s`; tokens = the child's latest context size. */
export function statsLine(r, now = Date.now()) {
	const uses = r.toolUses ?? 0;
	const end = r.endedAt ?? now;
	const parts = [`${uses} tool use${uses === 1 ? "" : "s"}`, `${formatTokens(r.contextTokens ?? 0)} tokens`];
	if (r.startedAt != null) parts.push(formatDuration(end - r.startedAt));
	return parts.join(" · ");
}

export function finalText(result) {
	return result.text || result.errorMessage || result.stderr?.trim() || "(no output)";
}

export function isFailure(result) {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted" || Boolean(result.errorMessage && !result.text);
}

// ------------------------------------------------------------ background children and the stall watchdog
// A foreground `subagent` call held the orchestrator for up to 2 h: the user's messages waited 98 min, finished tickets
// waited behind a slow one, and a child stuck 5 h on a curl with no timeout went unnoticed (replay 2026-12-13).

export const BACKGROUND_RESULT = "lockin-subagent-result";
export const BACKGROUND_CUT = "lockin-subagent-cut";
export const STALLED = "lockin-subagent-stalled";
export const STALL_MS = 20 * 60_000;

/**
 * True once per silence: a running child with no tool call and no message for `ms` of time awake, called every `tick` ms.
 * A gap between two calls well past the tick is the machine asleep (a child frozen with it is no stall; replay 2026-12-20:
 * a 4 h sleep read as silence, each dark wake reporting the child again), and of the gap at most one tick was awake.
 */
export function stalled(result, now, ms, tick = ms) {
	const since = result.lastEventAt ?? result.startedAt ?? now;
	if (result.sleptSince !== since) Object.assign(result, { sleptSince: since, slept: 0 });
	const gap = now - (result.tickAt ?? now);
	result.tickAt = now;
	// an event inside the gap came on wake, after the sleep: only the gap's part after the event counts
	if (gap > 2 * tick) result.slept += Math.max(0, Math.min(gap - tick, now - since - tick));
	if (result.endedAt != null || silentMs(result, now) < stallLimit(result, ms) || result.stallReportedFor === since) return false;
	result.stallReportedFor = since;
	return true;
}

/** The child's silence in time awake: since its last tool call or message, less the sleep the watchdog saw since. */
function silentMs(result, now) {
	const since = result.lastEventAt ?? result.startedAt ?? now;
	return now - since - (result.sleptSince === since ? result.slept : 0);
}

/** `ms`, or a running call's own limit and a minute when that is longer: a wait with a timeout is no stall before it. */
function stallLimit(result, ms) {
	const running = result.callTimeoutMs != null && result.lastEventAt === result.lastToolAt;
	return running ? Math.max(ms, result.callTimeoutMs + 60_000) : ms;
}

/** True while the silence a stall was reported for goes on: no event since, the child still running. */
export function stallOpen(result) {
	return result.endedAt == null && result.stallReportedFor === (result.lastEventAt ?? result.startedAt);
}

const DURATION = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * The longest a tool call runs by its own limits, in ms, or undefined: the sum of the timeouts its command sets
 * (`waitfor.sh --timeout <s>`, `timeout <n>[smhd] <cmd>`, go's `-timeout 1h30m`), capped by bash's own `timeout` (s).
 */
export function callTimeout(name, args) {
	const own = name === "bash" && Number(args?.timeout) > 0 ? Number(args.timeout) * 1_000 : undefined;
	const command = typeof args?.command === "string" && name === "bash" ? args.command : "";
	let sum = 0;
	for (const m of command.matchAll(/waitfor(?:\.sh)?\b[^;&|\n]*?\s--timeout[ =](\d+)/g)) sum += Number(m[1]) * 1_000;
	for (const m of command.matchAll(/(?:^|[\s;&|(])g?timeout\s+(?:-[ks]\s+\S+\s+|--?[a-z][\w=-]*\s+)*(\d+(?:\.\d+)?)([smhd]?)\s/g)) sum += Number(m[1]) * DURATION[m[2] || "s"];
	for (const m of command.matchAll(/\s-(?:test\.)?timeout[ =]((?:\d+(?:\.\d+)?[hms])+)(?=[\s;&|)]|$)/g)) {
		for (const [, n, unit] of m[1].matchAll(/(\d+(?:\.\d+)?)([hms])/g)) sum += Number(n) * DURATION[unit];
	}
	if (!sum) return own;
	return own ? Math.min(own, sum) : sum;
}

export function stalledText(result, handle, now) {
	const since = result.lastEventAt ?? result.startedAt ?? now;
	const slept = result.sleptSince === since && result.slept >= 60_000 ? ` awake (the machine also slept ${formatDuration(result.slept)})` : "";
	const last = result.lastTool ? `Its last tool call, ${formatDuration(now - result.lastToolAt)} ago: \`${result.lastTool}\`.` : "It made no tool call yet.";
	return `Subagent ${handle ? `${handle}, ` : ""}${result.agent} in ${result.cwd}, has had no tool call and no message for ${formatDuration(silentMs(result, now))}${slept}. ${last} It may wait on a process with no timeout: check it (\`grind.sh live\`), then stop or resume what it waits on.`;
}

/** The message a background child's final answer arrives as; `index` of `total` tasks in its call. */
export function backgroundResultText(handle, result, index, total) {
	const place = total > 1 ? `, task ${index + 1} of ${total}` : "";
	return `Background subagent ${handle}${place}, ${result.agent} in ${result.cwd}, ${isFailure(result) ? "FAILED" : "finished"}:\n\n${truncate(finalText(result))}`;
}

/**
 * The message a background call leaves in its session when the session closes (quit, /new, /resume, /fork) before every
 * child reported; `open` lists those children ({index, agent, cwd, task}) of `total` tasks.
 */
export function backgroundCutText(handle, reason, open, total) {
	const items = open.map((t) => {
		const brief = maskSecrets(t.task.split("\n")[0].trim());
		return `${total > 1 ? `task ${t.index + 1} of ${total}, ` : ""}${t.agent} in ${t.cwd} (${brief.length > 60 ? `${brief.slice(0, 59)}…` : brief})`;
	});
	return `Background subagent ${handle} was stopped when this session closed (${reason}), before it finished: ${items.join("; ")}. No result will arrive for it; check its worktree and rerun it.`;
}

/** `limit(fn)`: runs fn with at most `n` running across all callers, the rest queued in order. */
export function limiter(n) {
	let running = 0;
	const queue = [];
	const next = () => {
		while (running < n && queue.length) {
			const { fn, resolve, reject } = queue.shift();
			running++;
			Promise.resolve()
				.then(fn)
				.then(resolve, reject)
				.finally(() => {
					running--;
					next();
				});
		}
	};
	return (fn) => new Promise((resolve, reject) => (queue.push({ fn, resolve, reject }), next()));
}

export function truncate(text, limit = MAX_RESULT_BYTES) {
	if (Buffer.byteLength(text) <= limit) return text;
	let output = text.slice(0, limit);
	while (Buffer.byteLength(output) > limit) output = output.slice(0, -1);
	return `${output}\n\n[Output truncated at ${limit} bytes.]`;
}

// ---------------------------------------------------------------------------
// Lockin mode
// ---------------------------------------------------------------------------

/** `/lockin off|disable|stop` turns off, `/lockin board` toggles the Board; anything else turns on with that text as the task. */
export function parseLockinArgs(args) {
	const text = String(args ?? "").trim();
	if (/^(off|disable|stop)$/i.test(text)) return { action: "off" };
	if (/^board$/i.test(text)) return { action: "board" };
	return { action: "on", task: text };
}

/** Last lockin entry on the branch wins. */
export function lockinFromEntries(entries) {
	let enabled = false;
	for (const entry of entries ?? []) {
		if (entry?.type === "custom" && entry.customType === LOCKIN_ENTRY) enabled = Boolean(entry.data?.enabled);
	}
	return enabled;
}

/**
 * The playbook the last assistant reply claims in its status line (`lockin · genre/<name>`) when no
 * `genre.sh show <name>` ran in the session, else undefined. Only names in `known` count.
 */
export function unloadedPlaybook(entries, known) {
	const messages = (entries ?? []).filter((e) => e?.type === "message" && e.message?.role === "assistant").map((e) => e.message.content ?? []);
	const text = (messages.at(-1) ?? []).filter((c) => c?.type === "text").map((c) => c.text).join("\n");
	const name = text.match(/lockin · genre[/ ·]+([a-z][\w-]*)/)?.[1];
	if (!name || !known.includes(name)) return undefined;
	const shown = messages.flat().some((c) => c?.type === "toolCall" && new RegExp(`genre\\.sh show ${name}(?![\\w-])`).test(JSON.stringify(c.arguments ?? {})));
	return shown ? undefined : name;
}

export function unloadedPlaybookBlockText(name) {
	return `Blocked: your status line names the genre playbook \`${name}\`, but this session never loaded it, so this call did not run. Run \`~/.claude/skills/genre/genre.sh show ${name}\` first, then start from its first step.`;
}

export function unloadedPlaybookText(name) {
	return `Your status line names the genre playbook \`${name}\`, but this session never loaded it. Run \`~/.claude/skills/genre/genre.sh show ${name}\` now, then redo your reply following its steps and its Reply shape.`;
}

// ------------------------------------------------------------ Grafana proof
// A prod question answered from 26 Grafana calls with no link to them; the user had to ask for the proof. The 12-07 guard
// keyed on a playbook name in the status line and missed a reply routed `lockin · direct` (replay 2026-12-13, #11).

const GRAFANA_LINK = /https?:\/\/[^\s)<>\]]+\/(?:explore|d|d-solo|goto|dashboards?)(?:[/?#]|$|[\s)<>\]])/i;
// Messages that start a run besides the user's: the extension's own triggerTurn messages.
const RUN_STARTS = new Set([BACKGROUND_RESULT, STALLED]);
// mcp__<server>__<tool> of a server named grafana, grafana-prod, grafana_eu, ...
const GRAFANA_TOOL = /^mcp__grafana[\w-]*?__/i;

/**
 * The key of the current run (its starting entry's id, else its index) when that run called an `mcp__grafana__*` tool
 * and its last reply has no Grafana Explore, dashboard or short link; else undefined.
 */
export function grafanaUnproven(entries) {
	const list = entries ?? [];
	let start = list.length;
	while (start-- > 0) {
		const e = list[start];
		if ((e?.type === "message" && e.message?.role === "user") || (e?.type === "custom_message" && RUN_STARTS.has(e.customType))) break;
	}
	if (start < 0) return undefined;
	const replies = list.slice(start + 1).filter((e) => e?.type === "message" && e.message?.role === "assistant").map((e) => (Array.isArray(e.message.content) ? e.message.content : []));
	if (!replies.flat().some((c) => c?.type === "toolCall" && GRAFANA_TOOL.test(String(c.name)))) return undefined;
	const text = (replies.at(-1) ?? []).filter((c) => c?.type === "text").map((c) => c.text).join("\n");
	return GRAFANA_LINK.test(text) ? undefined : (list[start].id ?? start);
}

export function grafanaLinkText() {
	return "You queried Grafana in this run, but your reply has no Grafana link. Make an Explore or dashboard link for each finding the data backs (the Grafana MCP's generate_deeplink tool, the query and time range you used), then redo your reply with them.";
}

// ------------------------------------------------------------ stopped grind runs
// A grind orchestrator that stopped mid-run (a provider error, an abort) waited until the user happened to look: 12 h
// once (retro 2026-12-10). The Event logs (`<time>\t<command>\t<ticket>\t<exit>\t<error>\t<session>`) say which runs
// still have tickets in progress and which session ran them.

/** Per Event log: tickets an accepted `set` left in progress, every session that ran a command, and the last one. */
export function grindRuns(logs, statusOf = () => undefined) {
	return logs.map(({ file, text }) => {
		const status = new Map(), sessions = new Set();
		let last = "";
		for (const line of text.split("\n")) {
			const [, command = "", ticket = "", exit, , session = ""] = line.split("\t");
			if (session) sessions.add((last = session));
			const set = command.match(/^set (\S+)/); // `set done (merged <sha>)` is done
			if (set && exit === "0") status.set(ticket, set[1]);
		}
		// The ticket file wins over the log: a status written by hand, or a `set` that wrote it and then died of SIGPIPE
		// (exit 141, its caller piped stdout to head), left a finished run of 35 tickets reading as stopped.
		const inProgress = [...status].filter(([t, s]) => (statusOf(file, t) ?? s) === "in-progress").map(([t]) => t);
		return { file, inProgress, sessions, last };
	});
}

/** A ticket file's status, its first word lowercased (`done (merged <sha>)` is `done`); undefined without a Status line. */
export function ticketStatus(text) {
	return text.match(/^\**Status:\**[ \t]*(\S+)/im)?.[1].replace(/\*/g, "").toLowerCase();
}

/** Runs with tickets in progress whose last session no longer runs. */
export function stoppedRuns(runs, isLive) {
	return runs.filter((r) => r.inProgress.length && r.last && !isLive(r.last));
}

/** `feat (/project)` from `<project>/.scratch/.wave-review/<feature>/EVENTS.tsv`. */
function runName(file) {
	const feature = file.split("/").at(-2);
	const project = file.split("/.scratch/")[0];
	return `${feature} (${project})`;
}
const ticketsText = (r) => `${r.inProgress.length} ticket${r.inProgress.length === 1 ? "" : "s"} in progress (${r.inProgress.join(", ")})`;

export function stoppedRunText(r) {
	return `Grind run ${runName(r.file)} stopped with ${ticketsText(r)}; its last session is not running. Resume: pi --session ${r.last}`;
}

export function grindStopText(r, error, session) {
	return `Grind run ${runName(r.file)} stopped: ${error}. ${ticketsText(r)}. Resume: pi --session ${session}`;
}

export function reminderText(skillPath) {
	return `LOCKIN MODE ACTIVE. Route this message per the lockin skill (${skillPath}): classify, log, follow the playbook or /grind, todo first.`;
}

/**
 * First-run text. Whatever the extension could prepare is inlined (`skillText`, `rulesText`, `docsCheck`),
 * so turning lockin on costs no extra model round trips; without `skillText` the agent reads the path.
 */
export function activationText(skillPath, { skillText, rulesText, docsCheck } = {}) {
	if (!skillText) {
		return `Lockin mode was just turned on for this session. Before doing anything else, use the read tool to load ${skillPath} in full; it defines the lockin workflow you must follow from now on.`;
	}
	const parts = [
		`Lockin mode was just turned on for this session. The lockin skill (${skillPath}) is below in full; it defines the workflow you must follow from now on, so do not read it again.`,
		`<lockin_skill>\n${skillText.trim()}\n</lockin_skill>`,
	];
	if (rulesText) parts.push(`The "Rules for every playbook" section it tells you to read is included too, so do not read it either.\n\n<playbook_rules>\n${rulesText.trim()}\n</playbook_rules>`);
	if (docsCheck) parts.push(`The "Turning it on" docs check already ran; its output is below, so do not run it again.\n\n<docs_check>\n${docsCheck.trim()}\n</docs_check>`);
	return parts.join("\n\n");
}

/** The "## Rules for every playbook" section of the genre skill, up to the next "## " heading. */
export function rulesSection(genreSkillText) {
	const m = String(genreSkillText ?? "").match(/^## Rules for every playbook\n[\s\S]*?(?=^## |(?![\s\S]))/m);
	return m ? m[0].trim() : "";
}

export function injectionFor(state, messageType, skillPath, inline) {
	if (!state.enabled || messageType !== "user") return undefined;
	const parts = [];
	if (state.pendingActivation) parts.push(activationText(skillPath, inline));
	parts.push(reminderText(skillPath));
	return parts.join("\n\n");
}

// ---------------------------------------------------------------------------
// Board: a running grind's progress and active tickets, at most 6 lines near the editor
// ---------------------------------------------------------------------------

export const BOARD_MAX_LINES = 6;
export const BOARD_SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

// Grind detection runs on every bash command of the session, so its work per command is capped: real commands stay
// under 34 KB (12,000 commands of local sessions, grind ones under 17 KB), and nesting deeper than 8 `$(...)` is no grind.
const DETECT_MAX_CHARS = 32 * 1024;
const DETECT_MAX_DEPTH = 8;
const SUB = /\uE000(\d+)\uE001/y; // a placeholder for an unquoted substitution, kept whole through word splitting
const SPECIAL = /[\\`$#&\n;|()]/g; // the characters shellSegments acts on

/** The index of the `)` closing the `(` before `from` (or of the backtick closing one), or the end of `s`. */
function closing(s, from, tick) {
	if (tick) {
		const j = s.indexOf("`", from);
		return j < 0 ? s.length : j;
	}
	for (let depth = 1, i = from; i < s.length; i++) {
		if (s[i] === "\\") i++;
		else if (s[i] === "(") depth++;
		else if (s[i] === ")" && --depth === 0) return i;
	}
	return s.length;
}

/**
 * The simple commands of a script as words (quotes removed by the hooks' shlexSplit), `(` and `)` between them, and the
 * inner text of each unquoted `$(...)` or backtick span its words name by placeholder; comments dropped. Heredocs and
 * `sh -c` bodies are the caller's: it runs the hooks' dropHeredocs and unwrapShellC first.
 */
function shellSegments(s) {
	// quoted text masked to the same length, so a separator or `$(` inside quotes is never seen
	const m = s.replace(QUOTED, (q) => q[0] + "x".repeat(q.length - 2) + q[q.length - 1]);
	const segments = [];
	const subs = [];
	let text = "";
	let from = 0;
	const end = (i) => {
		text += s.slice(from, i);
		let words;
		try {
			words = shlexSplit(text);
		} catch {
			words = text.split(/\s+/).filter(Boolean); // an unclosed quote: the shell would refuse it anyway
		}
		if (words.length) segments.push(words);
		text = "";
	};
	for (let i = 0; i < m.length; i++) {
		SPECIAL.lastIndex = i; // jump over ordinary characters, most of a command
		if (!SPECIAL.exec(m)) break;
		i = SPECIAL.lastIndex - 1;
		const c = m[i];
		if (c === "\\") i++;
		else if (c === "`" || m.startsWith("$(", i)) {
			const tick = c === "`";
			const j = closing(m, i + (tick ? 1 : 2), tick);
			text += `${s.slice(from, i)}\uE000${subs.push(s.slice(i + (tick ? 1 : 2), j)) - 1}\uE001`;
			from = Math.min(j + 1, m.length);
			i = from - 1;
		} else if (c === "#" && (i === 0 || /[\s;&|()]/.test(m[i - 1]))) {
			end(i);
			const newline = m.indexOf("\n", i);
			from = newline < 0 ? m.length : newline; // the newline still ends the command
			i = from - 1;
		} else if (c === "&" && (m[i - 1] === ">" || m[i + 1] === ">")) continue; // 2>&1, &>
		else if (c === "\n" || c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
			end(i);
			if (c === "(" || c === ")") segments.push(c); // a subshell's cd stays inside it
			from = i + 1;
		}
	}
	end(m.length);
	return { segments, subs };
}

/** A word's value: `~`, `$NAME`, `${NAME}`, `${NAME:-x}` through `get` (unset is empty), substitutions through `subst`. */
function expandWord(word, get, subst, subs) {
	let out = "";
	for (let i = 0; i < word.length; ) {
		const c = word[i];
		SUB.lastIndex = i;
		const sub = c === "\uE000" && SUB.exec(word);
		if (sub) {
			out += subst(subs[Number(sub[1])]);
			i += sub[0].length;
		} else if (c === "`" || word.startsWith("$(", i)) {
			// a quoted substitution, its quotes removed by shlexSplit with the word's
			const tick = c === "`";
			const j = closing(word, i + (tick ? 1 : 2), tick);
			out += subst(word.slice(i + (tick ? 1 : 2), j));
			i = j + 1;
		} else if (c === "~" && i === 0 && /^~(\/|$)/.test(word)) {
			out += get("HOME");
			i++;
		} else {
			const m = c === "$" && word.slice(i).match(/^\$(?:\{([A-Za-z_]\w*)(?::?-([^}]*))?\}|([A-Za-z_]\w*)|[0-9@*#?$!-])/);
			if (m) {
				const name = m[1] ?? m[3];
				out += (name && get(name)) || (m[2] ?? "");
				i += m[0].length;
			} else out += word[i++];
		}
	}
	return out;
}

const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const LAUNCHER = /^(bash|sh|zsh|env|exec|time|command|nohup)$/;
// most words name no .scratch path, and resolving each one was a fifth of the detection time
const scratchOf = (base, word) => ((word.includes(".scratch") || base.includes(".scratch")) && /\.scratch\/[^/]/.test(path.resolve(base, word)) ? path.resolve(base, word) : undefined);

/**
 * The feature dir (`<project>/.scratch/<feature>`, absolute) a bash command runs `grind.sh` on, or undefined; it never throws.
 * `grind.sh` may be named directly, through `bash`, or through a shell variable; `vars` carries the session's
 * assignments from one command to the next (it is updated). Follows `cd`, `for x in`, and `$(...)` values that name a
 * path under `.scratch/` (`t=$(ls $F/issues/03-*.md)`); the first argument after the subcommand under `.scratch/<name>` wins.
 * shortcut: single-quoted `$NAME` expands like a double-quoted one, as quotes are gone after shlexSplit; no grind command depends on it.
 */
export function grindDir(command, cwd, home, vars = {}) {
	if (typeof command !== "string") return undefined;
	let base = cwd;
	let found;
	// runs each simple command of text; returns the first `.scratch` path an argument names, a substitution's value
	const run = (text, depth) => {
		if (depth > DETECT_MAX_DEPTH) return undefined;
		let named;
		const subshell = (inner) => {
			const outer = base;
			const value = run(inner, depth + 1);
			base = outer;
			return value;
		};
		const { segments, subs } = shellSegments(text);
		const get = (name) => (name in vars ? vars[name] : name === "HOME" ? home : name === "PWD" ? base : "");
		const exp = (w) => expandWord(w, get, (inner) => subshell(inner) ?? "", subs);
		const bases = [];
		for (const raw of segments) {
			if (raw === "(") bases.push(base);
			if (raw === ")") base = bases.pop() ?? base;
			if (typeof raw === "string") continue;
			let k = 0;
			while (/^(do|then|else|elif|if|while|until|!|\{|\})$/.test(raw[k] ?? "")) k++;
			if (raw[k] === "for" && raw[k + 2] === "in") {
				vars[raw[k + 1]] = raw[k + 3] === undefined ? "" : exp(raw[k + 3]); // the first item stands for the loop
				continue;
			}
			const declare = /^(export|local|declare|readonly|typeset)$/.test(raw[k] ?? "");
			if (declare || raw.slice(k).every((w) => ASSIGNMENT.test(w))) {
				for (const w of raw.slice(k)) if (ASSIGNMENT.test(w)) vars[w.slice(0, w.indexOf("="))] = exp(w.slice(w.indexOf("=") + 1));
				continue;
			}
			while (ASSIGNMENT.test(raw[k] ?? "")) k++; // env for this command only
			const words = raw.slice(k).map(exp);
			if (words[0] === "cd" && words[1]) {
				base = path.resolve(base, words[1]);
				continue;
			}
			const at = words.findIndex((w) => path.basename(w) === "grind.sh");
			if (at >= 0 && (at === 0 || LAUNCHER.test(path.basename(words[0])))) {
				const dir = words.slice(at + 2).filter((w) => !w.startsWith("-")).map((w) => scratchOf(base, w)).find(Boolean);
				found ??= dir?.match(/^(.*?\/\.scratch\/[^/]+)/)[1];
			}
			named ??= words.slice(1).map((w) => scratchOf(base, w)).find(Boolean);
		}
		return named;
	};
	try {
		// a backslash-newline continues the line; heredocs and `sh -c` bodies are read as the hooks read them
		run(unwrapShellC(dropHeredocs(command.slice(0, DETECT_MAX_CHARS).replace(/\\\n/g, " "))), 0);
	} catch {
		return undefined; // a parser bug must never reach pi
	}
	return found;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The ticket a subagent works on: `.worktrees/[<repo>/]<feature>-<NN>-<slug>` in its working directory,
 * else the first such worktree its brief names (implementers create their worktree, so they start elsewhere).
 */
export function ticketOfChild(child, feature) {
	if (!child || !feature) return undefined;
	const re = new RegExp(`\\.worktrees/(?:[^\\s/'"\`]+/)*?${escapeRe(feature)}-(\\d+)(?=[-/\\s'"\`).,]|$)`);
	return (String(child.cwd ?? "").match(re) ?? String(child.task ?? "").match(re))?.[1];
}

/**
 * The Board's rows: every running child (`{ id, agent, model, cwd, task, activity, startedAt }`, foreground or background,
 * any mode), oldest first, with the status's ticket number when a grind status is known and the child works on a ticket.
 * A child that maps to no ticket still gets its row (a run that showed only ticket children hid reviewers and background work).
 */
export function runningRows(children, status) {
	const numbers = new Map((status?.tickets ?? []).map((t) => [Number(t.number), t.number]));
	return (children ?? [])
		.filter((c) => c && !c.endedAt)
		.map((c) => {
			const n = status ? ticketOfChild(c, status.feature) : undefined;
			const agent = c.agent === "(default)" ? "pi" : c.agent; // as the call line names a plain child
			return { id: c.id, number: n === undefined ? undefined : numbers.get(Number(n)), agent, model: c.model?.split("/").pop(), activity: c.activity, startedAt: c.startedAt ?? 0 };
		})
		.sort((a, b) => a.startedAt - b.startedAt);
}

const segmenter = new Intl.Segmenter();
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** Terminal cells of plain text: wide CJK and emoji 2, combining marks 0. */
export function cellWidth(text) {
	let n = 0;
	for (const { segment } of segmenter.segment(String(text))) n += WIDE.test(segment) ? 2 : /^\p{M}+$/u.test(segment) ? 0 : 1;
	return n;
}

/**
 * Fit one line's segments into width: drop optional segments (highest `drop` first) while the rest, a `shrink` segment
 * counted at its minimum, is too wide; then cut the end with an ellipsis. Returns the kept segments.
 */
function fit(segments, width) {
	let kept = segments.filter((s) => s.text);
	const need = (list) => list.reduce((n, s) => n + (s.shrink ? Math.min(cellWidth(s.text), s.shrink) : cellWidth(s.text)), 0);
	while (need(kept) > width && kept.some((s) => s.drop)) {
		const top = Math.max(...kept.map((s) => s.drop ?? 0));
		kept = kept.filter((s) => s.drop !== top);
	}
	if (need(kept.map((s) => ({ text: s.text }))) <= width) return kept;
	const out = [];
	let left = width - 1; // room for the ellipsis
	for (const s of kept) {
		let text = "";
		for (const { segment } of segmenter.segment(s.text)) {
			const w = cellWidth(segment);
			if (w > left) break;
			text += segment;
			left -= w;
		}
		const full = text === s.text;
		out.push({ ...s, text: full ? text : `${text}…` });
		if (!full) return width > 0 ? out : [];
	}
	return out;
}

const fitLine = (segments, width, paint) => fit(segments, width).map((s) => (s.color ? paint(s.color, s.text) : s.text)).join("");

/** The subagent tool's call line, `Subagent(<agent or parallel · n>) <first task line>`, fit into width. */
export function liveCallLine(args, width, paint) {
	const list = args?.chain ?? args?.tasks ?? [];
	const head = list.length ? `${args.chain ? "chain" : "parallel"} · ${list.length}` : args?.agent || "pi";
	const first = list.length ? "" : String(args?.task ?? "").split("\n")[0];
	return fitLine([{ text: "Subagent", color: "toolTitle" }, { text: `(${head})`, color: "accent" }, { text: first && ` ${first}`, color: "dim" }], width, paint);
}

/**
 * The subagent live view: per child `  ⎿  <label><activity>` with its stats below while it runs, `Done (<stats>)` or
 * `Failed: <error>` once it ended, `queued` before it starts. `list` = the call's chain or tasks, labels only when it has any.
 * Every line fits `width` terminal cells, cut with an ellipsis like the Board; the label takes at most a third of it.
 */
export function liveLines(details, list, width, paint, now = Date.now()) {
	const cap = Math.max(10, Math.min(40, Math.floor(width / 3)));
	const line = (...segments) => fitLine([{ text: "  ⎿  " }, ...segments], width, paint);
	return details.results.flatMap((r, i) => {
		const t = list[i];
		const what = t?.agent ?? String(t?.task ?? "").replace(/\s+/g, " ").trim();
		const label = list.length ? `${i + 1}. ${fit([{ text: what }], cap)[0]?.text ?? ""} · ` : "";
		if (!r) return [line({ text: `${label}queued`, color: "muted" })];
		const stats = statsLine(r, now);
		if (details.running && !r.endedAt)
			return [line({ text: label, color: "accent" }, { text: r.activity ?? "starting…" }), fitLine([{ text: "     " }, { text: stats, color: "dim" }], width, paint)];
		const error = r.errorMessage ? `: ${r.errorMessage.replace(/\s+/g, " ").trim()}` : "";
		return [line({ text: label, color: "accent" }, r.failed ? { text: `Failed${error}`, color: "error" } : { text: "Done", color: "success" }, { text: ` (${stats})`, color: "dim" })];
	});
}

/** Whether a ticket of the status is in progress: the Board stays while one is, however quiet the feature dir. */
export function inProgress(status) {
	return (status?.tickets ?? []).some((t) => /in-progress/i.test(t.status ?? ""));
}

function etaText(eta) {
	if (!eta || eta.left === 0) return "no buildable ticket left";
	return eta.minutes === null || eta.minutes === undefined ? "ETA unknown" : `ETA ~${eta.minutes} min`;
}

/**
 * The Board's lines, at most 6: the grind progress line while a grind runs, then one line per running child
 * (`+N more` past the room left). `state` = { status (grind.sh status --json, the last one that answered), feature,
 * error (the last read failed), rows (runningRows), now }; `paint(color, text)` applies a theme colour.
 * Every line fits `width` terminal cells.
 */
export function boardLines(state, width, paint) {
	const { status, rows: children = [], now = Date.now() } = state;
	const grind = Boolean(status || state.feature || state.error);
	const feature = status?.feature ?? state.feature ?? "";
	const head = [{ text: "grind", color: "accent" }, { text: ` ${feature}`, color: "muted", drop: 5 }];
	if (state.error) {
		// a Node crash prints the source line first and its `Error: ...` line below; anything else leads with its message
		const lines = String(state.error).split("\n").map((l) => l.trim()).filter(Boolean);
		head.push({ text: ` · status failed: ${lines.find((l) => /^\w*Error\b/.test(l)) ?? lines[0] ?? ""}`, color: "error" });
	} else if (status) {
		const c = status.counts;
		head.push(
			{ text: ` · ${c.done}/${c.total} done`, color: "text" },
			{ text: ` · ${status.counts.ready} ready`, color: "muted", drop: 3 },
			{ text: ` · ${c.needsHuman} need${c.needsHuman === 1 ? "s" : ""} you`, color: c.needsHuman ? "warning" : "dim", drop: 2 },
			{ text: ` · ${etaText(status.eta)}`, color: "muted", drop: 4 },
		);
	} else head.push({ text: " · reading status…", color: "dim" });

	const frame = BOARD_SPINNER[Math.floor(now / 1000) % BOARD_SPINNER.length];
	const room = BOARD_MAX_LINES - (grind ? 1 : 0);
	const shown = children.length > room ? children.slice(0, room - 1) : children;
	// narrow: the model goes first, then the agent, then the elapsed time; the activity shrinks last
	const rows = shown.map((t) => [
		{ text: frame, color: "accent" },
		{ text: t.number === undefined ? "" : ` ${t.number}`, color: "accent" },
		{ text: t.id ? ` ${t.id}` : "", color: "accent" },
		{ text: t.agent ? ` · ${t.agent}` : "", color: "text", drop: 2 },
		{ text: t.model ? ` · ${t.model}` : "", color: "muted", drop: 3 },
		{ text: ` · ${formatDuration(now - t.startedAt)}`, color: "dim", drop: 1 },
		{ text: ` · ${t.activity ?? "starting…"}`, color: "text", shrink: 10 },
	]);
	if (shown.length < children.length) rows.push([{ text: `  +${children.length - shown.length} more`, color: "dim" }]);
	// the " · " a segment starts with stays dim, so only its value carries the colour
	const painted = (s) => (s.text.startsWith(" · ") ? paint("dim", " · ") + (s.text.length > 3 ? paint(s.color, s.text.slice(3)) : "") : paint(s.color, s.text));
	return [...(grind ? [head] : []), ...rows].map((segments) => fit(segments, width).map(painted).join(""));
}
