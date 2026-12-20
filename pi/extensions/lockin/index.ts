/**
 * lockin - pi extension for the lockin skill pack.
 * To see it in a real pi (screenshots, narrow widths): node pi/tui.ts, see its header.
 *
 * - `subagent` tool: runs each child as a separate `pi --mode json --print` process, its session saved
 *   under ~/.pi/agent/sessions/subagents/<parent session id>/, and returns only the child's final text; a child starts
 *   without PI_CACHE_RETENTION, so a parent's 1 h cache never doubles its children's cache writes. Single, parallel (max 8, 4 at once)
 *   and chain (`{previous}`) modes. Agents are markdown files from <repo>/agents,
 *   ~/.pi/agent/agents and the nearest project .pi/agents (later wins).
 *   Claude Code model aliases map through ~/.agents/lockin/models.json.
 *   `background: true` returns at once; each child's final answer arrives later as its own message that starts a turn
 *   (parallel: each as it finishes). At most 4 background children run at once across all calls, the rest queued. They
 *   survive a /reload (their answers arrive through the reloaded extension); any other session close (quit, /new, /resume,
 *   /fork) stops them and records in the closing session which tasks were cut. Stall watchdog: a child with no tool call
 *   and no message for 20 min awake (sleep excluded; a nested subagent's own children count; a running call with its own
 *   timeout gets that and a minute) pings `notify.ts say grind` and posts one stalled message naming its last tool call,
 *   secrets masked; while the parent's run goes on it waits, and goes on idle only if the silence still holds.
 *   Live view like Claude Code's Task tool: per child the current activity plus
 *   `N tool uses · Xk tokens · elapsed`, ticking every second; ctrl+o expands final output.
 * - `/lockin [task]` / `/lockin off`: sticky mode that injects a routing reminder
 *   into every user-started run (before_agent_start) and shows a footer status.
 * - Unloaded playbook (turn_end): a final reply whose status line says `lockin · genre/<name>` while no
 *   `genre.sh show <name>` ran in the session gets one nudge per name to load it and redo the reply.
 * - Grafana proof (turn_end): the last reply of a run that called an `mcp__grafana__*` tool with no Grafana Explore,
 *   dashboard or short link gets one nudge per run, whatever its status line says (core.grafanaUnproven).
 * - Stopped grind runs: a turn that ends on an error or abort in a session whose grind run has tickets in progress sends
 *   `notify.ts say grind` with the resume command; each session start shows a banner per such run whose last session
 *   is gone (core.grindRuns over ~/.agents/lockin/event-logs.txt, live marks in ~/.agents/lockin/live/).
 *
 * - Board: a widget of at most 6 lines above the editor while a subagent of this process runs (foreground or background,
 *   any mode, after a /reload too) or this session runs a grind (a `grind.sh` command on a feature dir, also through a
 *   shell variable). A grind adds a head line: done of total, ready, needs-you and live's ETA from
 *   `grind.sh status --json` (rerun when a ticket file changes, and while shown when its ETA next changes; a failure
 *   shows instead of the counts and is retried after 2 s, doubling up to 5 min). Then one line per running child:
 *   spinner, the ticket it works on (matched by its worktree), its id (`bg2`, `fg3.1`), agent, model, elapsed and last
 *   activity, redrawn each second; a child's line goes when it ends. The grind part goes once no subagent runs, no ticket
 *   is in progress and the feature dir has not changed for 10 min; `/lockin board` toggles the widget.
 * - Cold compaction (input): a prompt that starts a run after the prompt cache expired (no reply or cache warming
 *   refresh within the model's cache lifetime) compacts a context of 100k+ tokens first (core.coldCompact).
 * - Cache counter (footer): the main session's cache hit share, replies that re-wrote the cache and their cost, its dollars
 *   with cache warming, then its subagents' hit share and dollars (core.cacheStats), per turn and before each warming refresh.
 * - Plan limits (footer, after_provider_response): a subscription's 5 hour and weekly usage with their reset times, from
 *   Anthropic's unified rate limit headers, logged on change to ~/.agents/lockin/limits/<YYYY-MM>.tsv.
 * - Keep awake (macOS): one `caffeinate -i -w <pi pid>` while an agent run or a background subagent of this process is
 *   active or ended under 2 min ago; on battery only above 30% (core.holdAwake).
 *
 * Guards (test_guard, mr_guard) live in ../guards/index.ts, not here.
 */

import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
// @ts-ignore -- plain .mjs core, no types needed
import * as core from "./core.ts";

const REPO_ROOT = path.resolve(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), "../../..");
const LOCKIN_AGENTS_DIR = path.join(REPO_ROOT, "agents");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "lockin", "SKILL.md");
const GENRE_SKILL_PATH = path.join(REPO_ROOT, "skills", "genre", "SKILL.md");
const DOCS_CHECK = path.join(REPO_ROOT, "skills", "warmup", "scripts", "check-project-docs.mjs");
const GRIND = path.join(REPO_ROOT, "skills", "grind", "grind.sh");
const BOARD_WIDGET = "lockin-board";
// How long a feature dir may stay unchanged, with no subagent running, before the Board goes; the env is for tests.
const BOARD_QUIET_MS = Number(process.env.LOCKIN_BOARD_QUIET_MS) || 10 * 60_000;
// A failing `grind.sh status --json` is retried after 2 s, then 4 s, doubling up to 5 min.
const BOARD_RETRY_MS = 2000;
const BOARD_RETRY_MAX_MS = 5 * 60_000;
const USER_AGENTS_DIR = path.join(os.homedir(), ".pi", "agent", "agents");
const MODELS_CONFIG = path.join(os.homedir(), ".agents", "lockin", "models.json");
const DEPTH_ENV = "LOCKIN_SUBAGENT_DEPTH";
const MAX_DEPTH = 3;
// How long a child may linger after agent_settled before it is stopped.
const SETTLE_GRACE_MS = 2_000;

/**
 * A component whose lines core already fit to the width; truncateToWidth only catches a cell pi-tui counts differently.
 * pi renders widgets from a timer, where a throw is an uncaught exception that ends pi, so a failing render shows its
 * error as the component's one line instead.
 */
const fitted = (what: string, lines: (width: number) => string[]) => ({
	render: (width: number) => {
		let out: string[];
		try {
			out = lines(width);
		} catch (e) {
			out = [`lockin ${what}: render failed: ${(e as Error)?.message ?? e}`];
		}
		return out.map((line) => truncateToWidth(line, width));
	},
	invalidate() {},
});

const TaskSchema = Type.Object({
	agent: Type.Optional(Type.String()),
	task: Type.String({ description: "Self-contained; point to files rather than inlining big payloads." }),
	model: Type.Optional(Type.String({ description: "opus|sonnet|haiku|fable|inherit or provider/id" })),
	cwd: Type.Optional(Type.String()),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String()),
	task: Type.Optional(Type.String()),
	model: Type.Optional(Type.String({ description: "opus|sonnet|haiku|fable|inherit or provider/id" })),
	cwd: Type.Optional(Type.String()),
	tasks: Type.Optional(Type.Array(TaskSchema)),
	chain: Type.Optional(Type.Array(TaskSchema)),
	agentScope: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("project"), Type.Literal("all")], { description: "default all; project overrides user" })),
	confirmProjectAgents: Type.Optional(Type.Boolean({ description: "default true; false only for trusted repos without UI" })),
	background: Type.Optional(Type.Boolean({ description: "return at once; each child's final answer arrives later as its own message that starts a turn (parallel: each as it finishes)" })),
});

type ChildResult = {
	agent: string;
	source: string;
	task: string;
	cwd: string;
	model?: string;
	exitCode: number;
	turns: number;
	usage: ReturnType<typeof core.emptyUsage>;
	text?: string;
	stopReason?: string;
	errorMessage?: string;
	settled?: boolean;
	stderr: string;
	startedAt?: number;
	endedAt?: number;
	toolUses?: number;
	contextTokens?: number;
	activity?: string;
	lastEventAt?: number;
};

type Post = { customType: string; content: string; display: boolean; details?: unknown };
type BackgroundCall = { controller: AbortController; total: number; open: Map<number, { index: number; agent: string; cwd: string; task: string }> };
/**
 * Background calls outlive a /reload, which loads a new instance of this extension and makes the old one's pi and ctx throw:
 * the calls, the handle counter, the 4-at-once cap across calls and the way into the session live on the process.
 * `post` is the current instance's sendMessage, unset between a session's close and the next session_start; a message
 * that finds none waits in `outbox`.
 */
const backgroundState: {
	seq: number;
	calls: Map<string, BackgroundCall>;
	limit: <T>(fn: () => Promise<T>) => Promise<T>;
	post?: (message: Post) => void;
	outbox: Post[];
	lastBusyAt?: number;
	// Every running child of this process by id, foreground and background, for the Board; `changed` is the current
	// instance's redraw, so a background child that outlives a /reload shows through the next instance.
	running: Map<string, ChildResult>;
	fgSeq: number;
	changed?: () => void;
	// The current instance's ctx.isIdle; a stalled message waits in `stalls` (one per child, its post with the time) while
	// the parent's run goes on, since pi would queue it as a follow-up and deliver it stale after the run (replay 2026-12-20).
	idle?: () => boolean;
	stalls: Map<ChildResult, (now: number) => void>;
} = ((globalThis as any)[Symbol.for("lockin.background")] ??= { seq: 0, calls: new Map(), limit: core.limiter(core.MAX_CONCURRENCY), outbox: [] });
// a process whose state an older instance made, before the Board listed every child
backgroundState.running ??= new Map();
backgroundState.fgSeq ??= 0;
backgroundState.stalls ??= new Map();

/** Posts each waiting stall whose silence still holds, its text from the child's newest events, once the parent is idle. */
function flushStalls(now = Date.now()) {
	try {
		if (!backgroundState.stalls.size || !backgroundState.idle?.()) return;
	} catch {
		return; // the instance went stale mid-reload: the next one flushes
	}
	for (const [r, post] of backgroundState.stalls) {
		backgroundState.stalls.delete(r);
		if (core.stallOpen(r)) post(now);
	}
}

function runningChanged() {
	try {
		backgroundState.changed?.();
	} catch {} // the instance went stale mid-reload: the next one redraws
}

/** A background child's message into the session that started it: now, or at the next session_start after a reload. */
function postBackground(message: Post) {
	try {
		if (backgroundState.post) return backgroundState.post(message);
	} catch {} // the instance went stale mid-reload: the next one sends it
	backgroundState.outbox.push(message);
}

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	if (script && fs.existsSync(script) && !script.startsWith("/$bunfs/root/")) return { command: process.execPath, args: [script, ...args] };
	const executable = path.basename(process.execPath).toLowerCase();
	return /^(node|bun)(\.exe)?$/.test(executable) ? { command: "pi", args } : { command: process.execPath, args };
}

function parentModel(ctx: ExtensionContext): string | undefined {
	return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
}

/** Read alias config; create it from the models pi knows when missing. */
function loadAliases(ctx: ExtensionContext): Record<string, string> {
	const existing = core.readModelConfig(MODELS_CONFIG);
	if (existing) return existing.aliases;
	const models = ctx.modelRegistry.getAvailable().map((model) => ({ provider: model.provider, id: model.id }));
	const aliases = core.defaultAliases(models, ctx.model?.provider ?? "anthropic");
	if (!fs.existsSync(MODELS_CONFIG)) {
		try {
			core.writeModelConfig(MODELS_CONFIG, { version: 1, aliases });
		} catch {
			// Config is a convenience; fall back to the computed map.
		}
	}
	return aliases;
}

async function runChild(
	agent: any | undefined,
	task: { agent?: string; task: string; cwd?: string },
	model: string | undefined,
	parentCwd: string,
	parentSessionId: string | undefined,
	signal: AbortSignal | undefined,
	onProgress: (result: ChildResult) => void,
	onStall: (result: ChildResult) => void,
): Promise<ChildResult> {
	const cwd = task.cwd ? path.resolve(parentCwd, task.cwd) : parentCwd;
	const result: ChildResult = {
		agent: agent?.name ?? task.agent ?? "(default)",
		source: agent?.source ?? "none",
		task: task.task,
		cwd,
		model,
		exitCode: 0,
		turns: 0,
		usage: core.emptyUsage(),
		stderr: "",
		startedAt: Date.now(),
	};
	if (task.agent && !agent) {
		result.exitCode = 1;
		result.errorMessage = `Unknown agent ${JSON.stringify(task.agent)}.`;
		return result;
	}
	if (!fs.existsSync(cwd)) {
		result.exitCode = 1;
		result.errorMessage = `cwd does not exist: ${cwd}`;
		return result;
	}
	if (signal?.aborted) {
		Object.assign(result, { exitCode: 1, stopReason: "aborted", endedAt: Date.now() });
		return result;
	}

	let tempDir: string | undefined;
	try {
		const sessionsRoot = path.join(os.homedir(), ".pi", "agent", "sessions");
		const args = ["--mode", "json", "--print", ...core.sessionArgs(sessionsRoot, parentSessionId, agent?.name, randomUUID().slice(0, 8))];
		if (agent) {
			const prompt = [agent.systemPrompt, agent.readonly ? core.READONLY_NOTE : ""].filter(Boolean).join("\n\n");
			if (prompt) {
				tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-lockin-agent-"));
				const file = path.join(tempDir, `${agent.name.replace(/[^a-z0-9_.-]/gi, "_")}.md`);
				await fsp.writeFile(file, prompt, { encoding: "utf8", mode: 0o600 });
				args.push("--append-system-prompt", file);
			}
			args.push(...core.toolArgs(agent));
		}
		if (model) args.push("--model", model);
		args.push("--", task.task);

		onProgress(result); // show the row (starting…, clock running) before the first child event
		await new Promise<void>((resolve) => {
			const invocation = piInvocation(args);
			const depth = Number(process.env[DEPTH_ENV] ?? 0) + 1;
			// A 1 h cache pays off for a parent that waits long on its children, not for a child whose requests come
			// seconds apart: 1 h writes cost 2x input (tokens.ts simulate: parent sessions -18%, children +19%).
			const { PI_CACHE_RETENTION: _parentOnly, ...env } = process.env;
			const child = spawn(invocation.command, invocation.args, {
				cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...env, [DEPTH_ENV]: String(depth) },
			});
			let buffer = "";
			let aborted = false;
			let stoppedAfterSettle = false;
			let settleTimer: ReturnType<typeof setTimeout> | undefined;
			// A child stuck on a call with no timeout looks busy forever; the env shortens the 20 min for tests.
			const stallMs = Number(process.env.LOCKIN_STALL_MS) || core.STALL_MS;
			const tick = Math.min(60_000, stallMs / 4);
			const watchdog = setInterval(() => {
				// stopped: the session may be closing, and a stopped child is no stall
				if (!aborted && core.stalled(result, Date.now(), stallMs, tick)) onStall(result);
				flushStalls();
			}, tick);
			watchdog.unref();
			child.stdout.on("data", (chunk) => {
				buffer += chunk.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) if (core.applyEventLine(result, line)) onProgress(result);
				if (result.settled && !settleTimer) {
					settleTimer = setTimeout(() => {
						stoppedAfterSettle = true;
						child.kill("SIGTERM");
						setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
					}, SETTLE_GRACE_MS);
					settleTimer.unref();
				}
			});
			child.stderr.on("data", (chunk) => {
				result.stderr = (result.stderr + chunk.toString()).slice(-8192);
			});
			child.on("error", (error) => {
				result.exitCode = 1;
				result.stderr += error.message;
			});
			child.on("close", (code) => {
				if (buffer.trim()) core.applyEventLine(result, buffer);
				// pi warns that each new --session-id is new; that is the point, so keep it out of failure text.
				result.stderr = result.stderr.replace(/^Warning: No project session found with id .*\n?/m, "");
				if (settleTimer) clearTimeout(settleTimer);
				clearInterval(watchdog);
				backgroundState.stalls.delete(result);
				result.exitCode = stoppedAfterSettle ? 0 : (code ?? 1);
				result.endedAt = Date.now();
				if (aborted) result.stopReason = "aborted";
				resolve();
			});
			const kill = () => {
				aborted = true;
				child.kill("SIGTERM");
				setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
			};
			if (signal?.aborted) kill();
			else signal?.addEventListener("abort", kill, { once: true });
		});
	} finally {
		if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true });
	}
	result.endedAt ??= Date.now();
	return result;
}

function summary(result: ChildResult) {
	const { agent, source, cwd, model, exitCode, turns, usage, stopReason, errorMessage, startedAt, endedAt, toolUses, contextTokens, activity, lastEventAt } = result;
	return { agent, source, cwd, model, exitCode, turns, usage, stopReason, errorMessage, startedAt, endedAt, toolUses, contextTokens, activity, lastEventAt, failed: core.isFailure(result), stderrTail: result.stderr.slice(-2000) };
}

/** `notify.ts say grind <text>`: a push to the user's phone; never blocks or fails the caller. */
function notifyGrind(text: string, cwd: string) {
	const child = spawn("node", [path.join(REPO_ROOT, "hooks", "notify.ts"), "say", "grind"], { cwd, stdio: ["pipe", "ignore", "ignore"] });
	child.on("error", () => {});
	child.stdin?.end(text);
	child.unref();
}

/**
 * Names only, skill-style: `dir/{a,b}.md`. The model reads an agent's file (frontmatter says
 * when to use it, body is its prompt) only when it considers delegating to that agent.
 */
function agentCatalog(): string {
	const agents = core.discoverAgents({ lockin: LOCKIN_AGENTS_DIR, user: USER_AGENTS_DIR }, "user");
	if (!agents.length) return `No agents yet (${LOCKIN_AGENTS_DIR}, ${USER_AGENTS_DIR}); omit agent for a plain child.`;
	const byDir = new Map<string, string[]>();
	for (const agent of agents) {
		const dir = path.dirname(agent.filePath).replace(os.homedir(), "~");
		byDir.set(dir, [...(byDir.get(dir) ?? []), agent.name]);
	}
	const files = [...byDir].map(([dir, names]) => `${dir}/${names.length > 1 ? `{${names.join(",")}}` : names[0]}.md`);
	return `Agents: ${files.join(" ")} (project .pi/agents too). Read an agent's file before delegating to it; omit agent for a plain child.`;
}

export default function (pi: ExtensionAPI) {
	// ------------------------------------------------------------------- board
	// No polling: the status reruns on a ticket file change and, while shown, when its ETA next changes; while a child runs,
	// a 1 s ticker moves the spinner and the elapsed times.
	const board: {
		enabled: boolean;
		dir?: string;
		status?: any;
		error?: string;
		ctx?: ExtensionContext;
		tick?: ReturnType<typeof setInterval>;
		tui?: { requestRender(): void };
		watcher?: fs.FSWatcher;
		lastChange: number;
		debounce?: ReturnType<typeof setTimeout>;
		quiet?: ReturnType<typeof setTimeout>;
		eta?: ReturnType<typeof setTimeout>;
		reading?: boolean;
		again?: boolean;
		failures: number; // status reads failed in a row
		vars: Record<string, string>; // shell variables the session's bash commands assigned, for grindDir
	} = { enabled: true, lastChange: 0, vars: {}, failures: 0 };

	const boardState = () => ({
		status: board.dir ? board.status : undefined,
		feature: path.basename(board.dir ?? ""),
		error: board.dir ? board.error : undefined,
		rows: core.runningRows([...backgroundState.running].map(([id, r]) => ({ ...r, id })), board.dir ? board.status : undefined),
		now: Date.now(),
	});
	const boardShow = () => {
		const ui = board.ctx?.hasUI ? board.ctx.ui : undefined;
		if (!ui) return;
		const visible = board.enabled && (board.dir || backgroundState.running.size > 0);
		if (visible && backgroundState.running.size) {
			board.tick ??= setInterval(() => board.tui?.requestRender(), 1000);
			board.tick.unref?.();
		} else {
			clearInterval(board.tick);
			board.tick = undefined;
		}
		if (!visible) {
			ui.setWidget(BOARD_WIDGET, undefined);
			board.tui = undefined;
		} else if (board.tui) board.tui.requestRender();
		else
			ui.setWidget(BOARD_WIDGET, (tui: any, theme: any) => {
				board.tui = tui;
				return fitted("board", (width) => core.boardLines(boardState(), width, (color: string, text: string) => theme.fg(color, text)));
			});
	};
	const boardStop = () => {
		board.watcher?.close();
		clearTimeout(board.debounce);
		clearTimeout(board.quiet);
		clearTimeout(board.eta);
		Object.assign(board, { dir: undefined, status: undefined, error: undefined, watcher: undefined, failures: 0 });
		boardShow();
	};
	const boardRead = () => {
		const dir = board.dir;
		if (!dir) return;
		if (board.reading) return void (board.again = true);
		board.reading = true;
		execFile("bash", [GRIND, "status", "--json", dir], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
			board.reading = false;
			if (board.dir === dir) {
				try {
					board.status = JSON.parse(stdout);
					board.error = undefined;
					board.failures = 0;
				} catch {
					// the last status still matches subagents to tickets; the head line shows the failure instead of its counts
					board.error = String(stderr).trim() || error?.message || "no JSON from grind.sh status --json";
					board.failures++;
				}
				boardShow();
				boardArmEta();
				boardArmQuiet(); // a ticket that left in-progress lets the quiet period start
			}
			if (board.again) {
				board.again = false;
				boardRead();
			}
		});
	};
	// The ETA moves with time alone: reread when status says it next changes, so it stays what `grind.sh live` prints;
	// after a failure, retry with a doubling wait.
	const boardArmEta = () => {
		clearTimeout(board.eta);
		const next = board.status?.eta?.next;
		if (!board.enabled || !board.dir) return; // hidden: no rereads
		if (board.failures) board.eta = setTimeout(boardRead, Math.min(BOARD_RETRY_MAX_MS, BOARD_RETRY_MS * 2 ** (board.failures - 1)));
		else if (typeof next === "number") board.eta = setTimeout(boardRead, Math.max(1000, next * 1000 + 50 - Date.now()));
		else return;
		board.eta.unref?.();
	};
	const boardArmQuiet = () => {
		clearTimeout(board.quiet);
		// re-armed when the last subagent call ends, or a status read shows no ticket in progress
		if (!board.dir || backgroundState.running.size || core.inProgress(board.status)) return;
		board.quiet = setTimeout(() => (Date.now() - board.lastChange >= BOARD_QUIET_MS ? boardStop() : boardArmQuiet()), Math.max(0, board.lastChange + BOARD_QUIET_MS - Date.now()));
		board.quiet.unref?.();
	};
	const boardStart = (dir: string, ctx: ExtensionContext) => {
		board.ctx = ctx;
		if (board.dir !== dir) {
			boardStop();
			board.dir = dir;
			const ticket = new RegExp(`^${fs.existsSync(path.join(dir, "issues")) ? "issues/" : ""}[0-9][^/]*\\.md$`);
			try {
				board.watcher = fs.watch(dir, { recursive: true }, (_event, name) => {
					board.lastChange = Date.now();
					boardArmQuiet();
					if (!name || !ticket.test(String(name).split(path.sep).join("/"))) return;
					clearTimeout(board.debounce); // an editor or git writes a file in bursts
					board.debounce = setTimeout(boardRead, 200);
				});
				board.watcher.on("error", () => {});
				board.watcher.unref?.();
			} catch {
				// no watch, no refresh: the next grind.sh command reads the status again
			}
		}
		board.lastChange = Date.now();
		boardArmQuiet();
		boardRead();
		boardShow();
	};
	// a child started, changed or ended: redraw, and once none runs let the grind part's quiet period start
	const boardChildren = () => {
		boardShow();
		boardArmQuiet();
	};
	backgroundState.changed = boardChildren;
	const boardHide = () => {
		if (backgroundState.changed === boardChildren) backgroundState.changed = undefined;
		clearInterval(board.tick);
		board.tick = undefined;
		if (board.ctx?.hasUI) board.ctx.ui.setWidget(BOARD_WIDGET, undefined);
		Object.assign(board, { ctx: undefined, tui: undefined });
	};

	pi.on("tool_execution_start", (event, ctx) => {
		if (event.toolName !== "bash" || !ctx.hasUI) return;
		const dir = core.grindDir((event.args as any)?.command, ctx.cwd, os.homedir(), board.vars);
		if (dir && fs.existsSync(dir)) boardStart(dir, ctx);
	});

	// ---------------------------------------------------------------- subagent
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate isolated work to child pi processes; only each final answer comes back. Children do not see this conversation: write self-contained tasks.",
			"background: true returns at once; each final answer arrives later as its own message that starts a turn (parallel: each child's as it finishes), so you stay free for the user meanwhile. At most 4 background children run at once across calls, the rest queued; they survive /reload, and any other session close stops them. A child silent for 20 min awake gets a stalled message.",
			`Exactly one mode: single {agent?, task}, parallel {tasks} (max ${core.MAX_PARALLEL_TASKS}, ${core.MAX_CONCURRENCY} at once), chain {chain} ({previous} = prior output); a top-level agent, model or cwd is the default for every task.`,
			agentCatalog(),
		].join("\n"),
		parameters: SubagentParams,
		async execute(id, params, signal, onUpdate, ctx) {
			const depth = Number(process.env[DEPTH_ENV] ?? 0);
			if (depth >= MAX_DEPTH) throw new Error(`Subagent nesting limit (${MAX_DEPTH}) reached; do the work directly.`);
			// A child runs in print mode and is stopped once its run settles, so its own background children's answers would be lost.
			if (params.background && depth > 0) throw new Error("background needs an interactive parent: a subagent's run ends before its children could answer; run them in the foreground.");
			const { mode, tasks } = core.normalizeRequest(params);
			const scope = params.agentScope ?? "all";
			const projectDir = core.findProjectAgentsDir(ctx.cwd);
			const agents: any[] = core.discoverAgents({ lockin: LOCKIN_AGENTS_DIR, user: USER_AGENTS_DIR, project: projectDir }, scope);
			const byName = new Map(agents.map((agent) => [agent.name, agent]));

			const unknown = tasks.filter((task: any) => task.agent && !byName.has(task.agent)).map((task: any) => task.agent);
			if (unknown.length) throw new Error(`Unknown agent(s): ${[...new Set(unknown)].join(", ")}. Available: ${agents.map((a) => a.name).join(", ") || "none"}.`);

			// A read-only agent cannot write the file its brief asks for; fail before any child starts.
			const writes = tasks.flatMap((task: any) => {
				const agent = byName.get(task.agent);
				const ask = agent?.readonly ? core.writeAsk(task.task) : undefined;
				return ask ? [`${agent.name}: "${ask}"`] : [];
			});
			if (writes.length) throw new Error(`A read-only agent's brief asks it to write a file (${writes.join("; ")}). It cannot, so the file would never appear: drop that ask and save its returned text yourself.`);

			const projectAgents = [...new Set(tasks.map((task: any) => byName.get(task.agent)).filter((agent: any) => agent?.source === "project").map((agent: any) => agent.name))];
			if (projectAgents.length && params.confirmProjectAgents !== false) {
				if (!ctx.hasUI) throw new Error(`Project-local agents (${projectAgents.join(", ")}) need confirmation, and there is no UI. Pass confirmProjectAgents: false only if this repo is trusted.`);
				const approved = await ctx.ui.confirm("Run project-local pi agents?", `Agents: ${projectAgents.join(", ")}\nSource: ${projectDir}`);
				if (!approved) throw new Error("Project-local agents were not approved.");
			}

			const aliases = loadAliases(ctx);
			const parent = parentModel(ctx);
			// read now: after a /reload a queued background child starts with this ctx stale
			const cwd = ctx.cwd;
			const sessionId = ctx.sessionManager.getSessionId();
			// Background children outlive this call: their own controller, not the call's signal, so an interrupt of the parent's
			// run (the user's feedback) does not lose them; a session close other than /reload stops them.
			const bg = params.background
				? {
						handle: `bg${++backgroundState.seq}`,
						controller: new AbortController(),
						total: tasks.length,
						open: new Map(tasks.map((task: any, index: number) => [index, { index, agent: task.agent ?? "(default)", cwd: task.cwd ? path.resolve(cwd, task.cwd) : cwd, task: task.task }])),
					}
				: undefined;
			const announce = (r: ChildResult, index: number, details: unknown = summary(r)) => {
				if (!bg || bg.controller.signal.aborted) return;
				if (mode === "chain") bg.open.clear();
				else bg.open.delete(index);
				postBackground({ customType: core.BACKGROUND_RESULT, content: core.backgroundResultText(bg.handle, r, index, tasks.length), display: true, details });
			};
			// The ping goes at once; the message waits for an idle parent (flushStalls).
			const stall = (r: ChildResult) => {
				const now = Date.now();
				if (!depth) notifyGrind(core.stalledText(r, bg?.handle ?? "", now), cwd);
				backgroundState.stalls.set(r, (at) => {
					const message = { customType: core.STALLED, content: core.stalledText(r, bg?.handle ?? "", at), display: true };
					if (bg) postBackground(message);
					else {
						try {
							pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
						} catch {} // the session is closing; its abort stops this child
					}
				});
				flushStalls(now);
			};
			// The Board lists every running child by id: the background handle, or fg<n>, with .<k> per task of a parallel or chain call.
			if (ctx.hasUI) board.ctx ??= ctx;
			const base = bg ? bg.handle : `fg${++backgroundState.fgSeq}`;
			const start = (task: any, index: number, onProgress: (result: ChildResult) => void) => {
				const agent = task.agent ? byName.get(task.agent) : undefined;
				const model = core.resolveModel({ requested: task.model, agentModel: agent?.model, aliases, parentModel: parent });
				const key = tasks.length > 1 ? `${base}.${index + 1}` : base;
				const shown = (r: ChildResult) => {
					backgroundState.running.set(key, r);
					runningChanged();
					onProgress(r);
				};
				const gone = () => backgroundState.running.delete(key) && runningChanged();
				const run = () => runChild(agent, task, model, cwd, sessionId, bg ? bg.controller.signal : signal, shown, stall).finally(gone);
				return bg ? backgroundState.limit(run) : run();
			};
			const update = bg ? undefined : onUpdate; // a returned call's row no longer updates
			let latest: (ChildResult | undefined)[] = [];
			const progress = (results: (ChildResult | undefined)[]) => {
				latest = results;
				update?.({
					content: [{ type: "text", text: results.map((r, i) => (r ? `${r.agent}: ${r.activity ?? "starting"} (${core.statsLine(r)})` : `task ${i + 1}: queued`)).join("\n") }],
					details: { mode, running: true, total: tasks.length, results: Array.from({ length: tasks.length }, (_, i) => (results[i] ? summary(results[i]!) : undefined)) },
				});
			};
			const ticker = update ? setInterval(() => latest.length && progress(latest), 1000) : undefined;
			ticker?.unref?.();
			const usage = (results: ChildResult[]) => results.reduce((total, r) => core.addUsage(total, r.usage), core.emptyUsage());

			const work = async (): Promise<any> => {
				if (mode === "chain") {
					const live: ChildResult[] = [];
					const { results, failedAt } = await core.runChain(tasks, (step: any, index: number) =>
						start(step, index, (current) => {
							live[index] = current;
							progress(live);
						}),
					);
					const details = { mode, results: results.map(summary) };
					announce(results.at(-1)!, results.length - 1, { ...summary(results.at(-1)!), usage: usage(results) });
					if (failedAt !== undefined) {
						const failed = results[failedAt];
						return { content: [{ type: "text", text: `Chain step ${failedAt + 1} (${failed.agent}) failed: ${core.finalText(failed)}` }], details, usage: usage(results), isError: true };
					}
					return { content: [{ type: "text", text: core.truncate(core.finalText(results.at(-1))) }], details, usage: usage(results) };
				}

				if (mode === "parallel") {
					const live: (ChildResult | undefined)[] = new Array(tasks.length);
					const results: ChildResult[] = await core.runLimited(tasks, core.MAX_CONCURRENCY, (task: any, index: number) =>
						start(task, index, (current) => {
							live[index] = current;
							progress(live);
						}).then((r) => (announce(r, index), r)),
					);
					const report = results
						.map((r, i) => `### ${i + 1}. ${r.agent} ${core.isFailure(r) ? "FAILED" : "completed"}\n\n${core.finalText(r)}`)
						.join("\n\n---\n\n");
					const allFailed = results.every((r) => core.isFailure(r));
					return { content: [{ type: "text", text: core.truncate(report) }], details: { mode, results: results.map(summary) }, usage: usage(results), isError: allFailed };
				}

				const result = await start(tasks[0], 0, (current) => progress([current]));
				announce(result, 0);
				const details = { mode, results: [summary(result)] };
				if (core.isFailure(result)) {
					return { content: [{ type: "text", text: `${result.agent} failed: ${core.finalText(result)}` }], details, usage: result.usage, isError: true };
				}
				return { content: [{ type: "text", text: core.truncate(core.finalText(result)) }], details, usage: result.usage };
			};
			const done = () => {
				if (ticker) clearInterval(ticker);
			};
			if (!bg) return await work().finally(done);
			backgroundState.calls.set(bg.handle, bg);
			void work()
				.catch((error) => {
					if (bg.controller.signal.aborted) return;
					bg.open.clear();
					postBackground({ customType: core.BACKGROUND_RESULT, content: `Background subagent ${bg.handle} failed: ${error?.message ?? error}`, display: true });
				})
				.finally(() => {
					backgroundState.calls.delete(bg.handle);
					backgroundState.lastBusyAt = Date.now(); // the Mac stays awake 2 min past the last child, as past a run
					done();
				});
			const n = tasks.length;
			return {
				content: [{ type: "text", text: `Started ${n} subagent${n === 1 ? "" : "s"} in the background as ${bg.handle}. Each final answer arrives as its own message${mode === "parallel" ? ", each as soon as its child finishes" : ""}; do not wait or poll for it.` }],
				details: { mode, background: true, handle: bg.handle, total: n },
			};
		},

		// Every row is one terminal line at any width, cut like the Board (core.liveLines); only the expanded output wraps.
		renderCall(args: any, theme: any) {
			const paint = (color: string, text: string) => theme.fg(color, color === "toolTitle" ? theme.bold(text) : text);
			return fitted("subagent call", (width) => [core.liveCallLine(args, width, paint)]);
		},

		renderResult(result: any, { expanded }: { expanded: boolean }, theme: any, context: any) {
			const details = result.details;
			if (!details?.results) {
				const t = result.content?.[0];
				return new Text(theme.fg("dim", t?.type === "text" ? t.text : "(no output)"), 0, 0);
			}
			const list: any[] = context?.args?.chain ?? context?.args?.tasks ?? [];
			const body = !details.running && result.content?.[0]?.type === "text" ? result.content[0].text : "";
			const output = expanded && body ? new Text(body, 0, 0) : undefined;
			return fitted("subagent result", (width) => {
				const lines = core.liveLines(details, list, width, (color: string, text: string) => theme.fg(color, text));
				if (output) return [...lines, "", ...output.render(width)];
				return body ? [...lines, `     ${theme.fg("muted", "(ctrl+o to expand)")}`] : lines;
			});
		},
	});

	// ------------------------------------------------------------- keep awake
	// The Mac idle-slept mid-run, even on AC, and long runs lost hours (retro 2026-12-07).
	// Subagents run inside the parent's agent run (a tool call), so the parent's hold covers them; children skip it.
	// Background children outlive the run, so they hold it too.
	const awake: { running: boolean; lastBusyAt?: number; power?: { ac: boolean; percent?: number }; powerAt: number; child?: ChildProcess; timer?: ReturnType<typeof setInterval> } = { running: false, powerAt: 0 };
	const awakeTick = () => {
		const now = Date.now();
		const running = awake.running || backgroundState.calls.size > 0;
		const lastBusyAt = Math.max(awake.lastBusyAt ?? 0, backgroundState.lastBusyAt ?? 0) || undefined;
		const busy = core.holdAwake({ running, lastBusyAt, now, power: { ac: true } });
		if (busy && now - awake.powerAt >= core.POWER_RECHECK_MS) {
			const r = spawnSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 5_000 });
			awake.power = core.parsePower(r.error ? "" : r.stdout);
			awake.powerAt = now;
		}
		const hold = core.holdAwake({ running, lastBusyAt, now, power: awake.power ?? { ac: true } });
		if (hold && !awake.child) {
			const child = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
			const gone = () => awake.child === child && (awake.child = undefined);
			child.on("exit", gone).on("error", gone);
			child.unref();
			awake.child = child;
		} else if (!hold && awake.child) {
			awake.child.kill();
			awake.child = undefined;
		}
		if (!busy && awake.timer) {
			clearInterval(awake.timer);
			awake.timer = undefined;
		}
	};
	const awakeApplies = () => process.platform === "darwin" && !Number(process.env[DEPTH_ENV] ?? 0);
	const awakeArm = () => {
		awakeTick();
		awake.timer ??= setInterval(awakeTick, 30_000);
		awake.timer.unref?.();
	};
	pi.on("agent_start", () => {
		if (!awakeApplies()) return;
		awake.running = true;
		awakeArm();
	});
	// ------------------------------------------------------------ cache counter
	// One footer status, plan limits first so a narrow terminal keeps them: `5h 86% →13:40 · week 9% →Sat 15:00 │ main 96% hit · …`.
	const footer = { limits: "", cache: "" };
	const showFooter = (ctx: ExtensionContext) => {
		if (ctx.hasUI) ctx.ui.setStatus(core.CACHE_STATUS, [footer.limits, footer.cache].filter(Boolean).join(" │ ") || undefined);
	};
	const showCache = (ctx: ExtensionContext) => {
		footer.cache = core.cacheStatusText(core.cacheStats(ctx.sessionManager.getEntries())) ?? "";
		showFooter(ctx);
	};
	// Plan limits: the footer shows the subscription's 5 hour and weekly usage after each response, and a ledger keeps a
	// row per change (at most one per 10 min when nothing moves) in ~/.agents/lockin/limits/<YYYY-MM>.tsv for tokens.ts.
	const ledger = { key: "", at: 0 };
	pi.on("after_provider_response", (event, ctx) => {
		const l = core.planLimits(event.headers);
		if (!l) return;
		footer.limits = core.limitsStatusText(l);
		showFooter(ctx);
		const now = Date.now(), key = [l.fiveHour, l.week, l.overage, l.status].join("|");
		if (key === ledger.key && now - ledger.at < 10 * 60_000) return;
		Object.assign(ledger, { key, at: now });
		const d = new Date(now), dir = path.join(os.homedir(), ".agents", "lockin", "limits");
		const file = path.join(dir, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}.tsv`);
		try {
			fs.mkdirSync(dir, { recursive: true });
			if (!fs.existsSync(file)) fs.writeFileSync(file, core.LIMITS_HEADER + "\n");
			fs.appendFileSync(file, core.limitsRow(l, now) + "\n");
		} catch {
			// a ledger that cannot be written never blocks a request
		}
	});

	// Before each warming refresh: the one before it is in the session by then, so idle warming shows too.
	pi.on("cache_warming_decision", (_event, ctx) => void showCache(ctx));

	// ------------------------------------------------------------ stopped grind runs
	// A grind orchestrator that stops mid-run is announced: a ping when this session's turn ends on an error or abort while
	// a run it drove has tickets in progress, and a banner at session start for each such run whose last session is gone.
	// A top-level session marks itself live in ~/.agents/lockin/live/<session id> (its pid) so a banner can tell the two.
	// shortcut: a Claude Code orchestrator writes no mark and reads as stopped; add a Claude Code hook if runs move there.
	const liveDir = () => path.join(os.homedir(), ".agents", "lockin", "live");
	const topLevel = () => !Number(process.env[DEPTH_ENV] ?? 0);
	const live = { mark: "" };
	const unmarkLive = () => {
		if (live.mark) fs.rmSync(live.mark, { force: true });
		live.mark = "";
	};
	const markLive = (id: string) => {
		unmarkLive();
		try {
			fs.mkdirSync(liveDir(), { recursive: true });
			fs.writeFileSync((live.mark = path.join(liveDir(), id)), String(process.pid));
		} catch {} // without the mark this session reads as stopped to others: a wrong banner, never a block
	};
	const isLive = (id: string) => {
		try {
			process.kill(Number(fs.readFileSync(path.join(liveDir(), id), "utf8")), 0);
			return true;
		} catch (e: any) {
			return e?.code === "EPERM";
		}
	};
	const readGrindRuns = () => {
		let files: string[] = [];
		try {
			files = fs.readFileSync(path.join(os.homedir(), ".agents", "lockin", "event-logs.txt"), "utf8").split("\n").filter(Boolean);
		} catch {}
		// <project>/.scratch/.wave-review/<feature>/EVENTS.tsv -> the ticket <project>/.scratch/<feature>[/issues]/<nn>-*.md
		const statusOf = (log: string, ticket: string) => {
			const fd = path.join(path.dirname(log), "..", "..", path.basename(path.dirname(log)));
			for (const dir of [path.join(fd, "issues"), fd]) {
				try {
					const name = fs.readdirSync(dir).find((n) => n.startsWith(`${ticket}-`) && n.endsWith(".md"));
					if (name) return core.ticketStatus(fs.readFileSync(path.join(dir, name), "utf8"));
				} catch {}
			}
			return undefined;
		};
		return core.grindRuns(files.flatMap((file) => {
			try {
				return [{ file, text: fs.readFileSync(file, "utf8") }];
			} catch {
				return [];
			}
		}), statusOf);
	};
	let grindStop: string | undefined; // why this session's last turn ended early, until the run settles
	const pingStoppedGrind = (ctx: ExtensionContext, why: string) => {
		const id = ctx.sessionManager.getSessionId();
		for (const r of readGrindRuns()) if (r.inProgress.length && r.sessions.has(id)) notifyGrind(core.grindStopText(r, why, id), ctx.cwd);
	};

	pi.on("agent_settled", (event, ctx) => {
		const why = grindStop ?? (event.aborted ? "aborted" : undefined);
		grindStop = undefined;
		if (why && topLevel()) pingStoppedGrind(ctx, why);
		flushStalls();
		showCache(ctx);
		if (!awake.running) return;
		awake.running = false;
		awake.lastBusyAt = Date.now();
	});
	pi.on("session_shutdown", (event) => {
		backgroundState.post = backgroundState.idle = undefined;
		// A /reload keeps the session: background children go on and answer through the next instance. Any other close stops
		// them, and the closing session records what was cut, so the orchestrator that resumes it reruns those tasks.
		if (event?.reason !== "reload") {
			const record = (message: Post) => {
				try {
					pi.sendMessage(message, { triggerTurn: false });
				} catch {} // a record that fails never blocks the close
			};
			for (const message of backgroundState.outbox.splice(0)) record(message);
			for (const [handle, call] of backgroundState.calls) {
				call.controller.abort();
				if (call.open.size) record({ customType: core.BACKGROUND_CUT, content: core.backgroundCutText(handle, event?.reason ?? "quit", [...call.open.values()], call.total), display: true });
			}
			backgroundState.calls.clear();
		}
		unmarkLive();
		boardStop();
		boardHide(); // after a /reload the next instance shows the children that go on
		// this instance lets go of the Mac; the next one holds it again while background children run
		awake.running = false;
		clearInterval(awake.timer);
		awake.timer = undefined;
		awake.child?.kill();
		awake.child = undefined;
	});

	// ------------------------------------------------------------ lockin mode
	const state = { enabled: false, pendingActivation: false };

	const showStatus = (ctx: ExtensionContext) => {
		if (ctx.hasUI) ctx.ui.setStatus(core.LOCKIN_STATUS, state.enabled ? "lockin" : undefined);
	};
	const setEnabled = (enabled: boolean, ctx: ExtensionContext) => {
		// Ask for the skill read only on an off -> on transition (or while one is still owed).
		state.pendingActivation = enabled && (state.pendingActivation || !state.enabled);
		state.enabled = enabled;
		pi.appendEntry(core.LOCKIN_ENTRY, { enabled });
		showStatus(ctx);
	};

	pi.on("session_start", (_event, ctx) => {
		backgroundState.post = (message) => pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
		backgroundState.idle = () => ctx.isIdle();
		for (const message of backgroundState.outbox.splice(0)) postBackground(message);
		backgroundState.changed = boardChildren;
		if (ctx.hasUI) board.ctx = ctx;
		boardShow(); // children that survived a /reload
		if (backgroundState.calls.size && awakeApplies()) awakeArm(); // children that survived a /reload
		showCache(ctx);
		state.enabled = core.lockinFromEntries(ctx.sessionManager.getBranch());
		// A resumed lockin session re-reads the skill once in this process.
		state.pendingActivation = state.enabled;
		showStatus(ctx);
		if (!topLevel()) return;
		markLive(ctx.sessionManager.getSessionId());
		if (ctx.hasUI) for (const r of core.stoppedRuns(readGrindRuns(), isLive)) ctx.ui.notify(core.stoppedRunText(r), "warning");
	});

	/** A prompt after the prompt cache expired would re-write the whole context; a 100k+ one is compacted first. */
	const compactIfCold = async (ctx: ExtensionContext) => {
		const cache = ctx.model?.promptCache;
		const ttl = (process.env.PI_CACHE_RETENTION === "long" ? cache?.long : cache?.short) ?? 300;
		const cold = core.coldCompact(ctx.sessionManager.getBranch(), Date.now(), ttl, ctx.getContextUsage()?.tokens);
		if (!cold) return;
		if (ctx.hasUI) ctx.ui.notify(`Prompt cache expired (${cold.idleMin} min idle): compacting ${Math.round(cold.tokens / 1000)}k tokens before this prompt instead of re-caching them.`, "info");
		// pi shows a failed compaction itself; the prompt goes out either way.
		await new Promise<void>((resolve) => ctx.compact({ onComplete: () => resolve(), onError: () => resolve() }));
	};

	pi.on("input", async (event, ctx) => {
		// `/skill:lockin` loads the skill itself, so only the sticky reminder is needed.
		if (/^\/skill:lockin(?:\s|$)/.test(event.text)) {
			setEnabled(true, ctx);
			state.pendingActivation = false;
		}
		// The user's words go verbatim to the REQUEST.md of the dir this session last named in a grind.sh command.
		if (event.source !== "extension") {
			try {
				const request = await import(path.join(REPO_ROOT, "skills", "tactics", "scripts", "request.ts"));
				request.append(ctx.sessionManager.getSessionId(), event.text);
			} catch {} // a record that fails never blocks the prompt
		}
		// Only a prompt that starts a run: an extension's message or a steer into a running turn keeps the context.
		if (event.source !== "extension" && !event.streamingBehavior) await compactIfCold(ctx);
		return { action: "continue" } as const;
	});

	/** Everything the first lockin run would otherwise spend tool round trips on: the skill, the playbook rules, the docs check. */
	const activationInline = (cwd: string) => {
		const r = spawnSync("node", [DOCS_CHECK, cwd], { encoding: "utf8", timeout: 20_000 });
		return {
			skillText: fs.readFileSync(SKILL_PATH, "utf8"),
			rulesText: core.rulesSection(fs.readFileSync(GENRE_SKILL_PATH, "utf8")),
			docsCheck: r.error ? undefined : `${r.stdout ?? ""}${r.stderr ?? ""}`,
		};
	};

	pi.on("before_agent_start", (event, ctx) => {
		const inline = state.enabled && state.pendingActivation && event.messageType === "user" ? activationInline(ctx.cwd) : undefined;
		const text = core.injectionFor(state, event.messageType, SKILL_PATH, inline);
		if (!text) return undefined;
		state.pendingActivation = false;
		return { message: { customType: "lockin-reminder", content: text, display: false } };
	});

	const knownPlaybooks = () => fs.readdirSync(path.join(REPO_ROOT, "skills", "genre", "playbooks")).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));

	// Before any work: a tool call from a message whose status line names a playbook never loaded is blocked, so the
	// playbook's first steps (a hotfix path question, the end-to-end repro) are not skipped; the turn_end nudge below came
	// only after the reply and the mistake kept recurring under it (replay 2026-12-15).
	pi.on("tool_call", (_event, ctx) => {
		const name = core.unloadedPlaybook(ctx.sessionManager.getBranch(), knownPlaybooks());
		return name ? { block: true, reason: core.unloadedPlaybookBlockText(name) } : undefined;
	});

	// A final reply whose status line names a playbook that was never loaded gets one nudge per name to load it and redo the reply;
	// one that ends a run which queried Grafana, with no Grafana link in it, gets one nudge per run (core.grafanaUnproven).
	const nudged = new Set<string>();
	const grafanaNudged = new Set<string | number>();
	pi.on("turn_end", (event, ctx) => {
		showCache(ctx);
		grindStop = event.outcome === "completed" ? undefined : event.outcome === "aborted" ? "aborted" : (event.message as any)?.errorMessage || "error";
		if (event.outcome !== "completed" || event.toolResults.length > 0) return undefined;
		const branch = ctx.sessionManager.getBranch();
		const nudges = [];
		const name = core.unloadedPlaybook(branch, knownPlaybooks());
		if (name && !nudged.has(name)) {
			nudged.add(name);
			nudges.push({ type: "custom_message" as const, customType: "lockin-unloaded-playbook", content: core.unloadedPlaybookText(name), display: true });
		}
		const run = core.grafanaUnproven(branch);
		if (run !== undefined && !grafanaNudged.has(run)) {
			grafanaNudged.add(run);
			nudges.push({ type: "custom_message" as const, customType: "lockin-grafana-link", content: core.grafanaLinkText(), display: true });
		}
		return nudges.length ? { entries: [...event.entries, ...nudges], continue: true } : undefined;
	});

	pi.registerCommand("lockin", {
		description: "Sticky lockin mode for this session. Usage: /lockin [task] | /lockin off | /lockin board (toggle the grind Board)",
		handler: async (args, ctx) => {
			const parsed = core.parseLockinArgs(args);
			if (parsed.action === "board") {
				board.enabled = !board.enabled;
				board.ctx ??= ctx;
				boardShow();
				if (board.enabled) boardRead(); // fresh after being hidden; it arms the ETA reread
				else boardArmEta();
				const why = board.enabled && !board.dir && !backgroundState.running.size ? "; it shows while a subagent or a grind of this session runs" : "";
				if (ctx.hasUI) ctx.ui.notify(`Board ${board.enabled ? "on" : "off"}${why}.`, "info");
				return;
			}
			if (parsed.action === "off") {
				setEnabled(false, ctx);
				if (ctx.hasUI) ctx.ui.notify("Lockin mode off.", "info");
				return;
			}
			setEnabled(true, ctx);
			if (parsed.task) pi.sendUserMessage(parsed.task, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
			else if (ctx.hasUI) ctx.ui.notify("Lockin mode on. Your next message is routed through the lockin skill.", "info");
		},
	});
}
