#!/usr/bin/env node
/*
tui.ts - drive a real pi TUI in kitty, with a scripted fake model, to see and screenshot the pack's pi extensions.

    tui.ts start <state-dir> [--cwd <dir>] [--home <dir>] [--size <cols>x<rows>] [--env K=V]... [-- <pi args>...]
    tui.ts send  <state-dir> <text>                       type the text and press Enter
    tui.ts keys  <state-dir> <key>...                     press keys (kitty names: enter, escape, ctrl+c, up)
    tui.ts wait  <state-dir> <regex> [--timeout <s>]      until the screen text matches (default 30 s)
    tui.ts text  <state-dir>                              print the screen text
    tui.ts shot  <state-dir> <out.png> [--size <c>x<r>]   resize first, write <out>.ansi and render <out.png>
    tui.ts stop  <state-dir>                              close kitty and the fake model; the state dir stays
    tui.ts --selftest

`start` runs `pi --provider fake --model fake <pi args>` in a new kitty window (default 120x40 cells) with HOME set to
<state-dir>/home, or to --home (a seeded temporary home; never the real one, since pi writes sessions and settings
there). Load the extension under test with `-- -ne -e <worktree>/pi/extensions/<name>/index.ts`.
The fake model answers pi from <state-dir>/scripts/<name>.json once a user message says `script:<name>`: a JSON array
with one step per model turn after that message, `{"text": "..."}`, `{"bash": "<command>"}` or
`{"tools": [{"name": "subagent", "args": {...}}]}`, each with an optional `"delay": <ms>` before the turn ends and `"promptTokens": <n>` as the context size it reports (default 100).
A fake model seeded in --home's models.json keeps its extra fields, such as `promptCache`; <state-dir>/headers.json, when
present, adds its response headers to every answer (a subscription's rate limit headers, say).
A message without `script:` gets the text "no script".
Screenshots render kitty's own screen buffer (`kitten @ get-text --ansi`) with Playwright's chrome-headless-shell
(TUI_CHROME overrides the path), so they work with the display locked, where screencapture returns black frames.
*/
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer, type Server } from "node:http";
import * as os from "node:os";
import * as path from "node:path";

const KITTY_APP = "/Applications/kitty.app/Contents/MacOS";
const which = (name: string) => {
	const r = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
	return r.status === 0 ? r.stdout.trim() : "";
};
const kittyBin = (name: string) => which(name) || path.join(KITTY_APP, name);

function die(msg: string): never {
	console.error(`tui.ts: ${msg}`);
	process.exit(2);
}

// A unix socket path must stay under about 104 bytes, so it lives in /tmp, named after the state dir.
const sockOf = (state: string) => `/tmp/pi-tui-${createHash("sha1").update(path.resolve(state)).digest("hex").slice(0, 10)}.sock`;

function kitten(state: string, ...args: string[]): string {
	const r = spawnSync(kittyBin("kitten"), ["@", "--to", `unix:${sockOf(state)}`, ...args], { encoding: "utf8", timeout: 10000 });
	if (r.status !== 0) die(`kitten @ ${args[0]}: ${(r.stderr || r.error?.message || "").trim()} (is the window running? tui.ts start)`);
	return r.stdout;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll the screen text until test passes; the last text, or null on timeout. */
async function until(state: string, test: (s: string) => boolean, ms: number): Promise<string | null> {
	const end = Date.now() + ms;
	for (;;) {
		const s = kitten(state, "get-text");
		if (test(s)) return s;
		if (Date.now() > end) return null;
		await pause(300);
	}
}

function size(v: string | undefined): [number, number] | null {
	if (v === undefined) return null;
	const m = v.match(/^(\d+)x(\d+)$/);
	if (!m) die(`--size takes <cols>x<rows>, like 120x40: ${v}`);
	return [Number(m[1]), Number(m[2])];
}

const cells = (state: string): [number, number] => {
	const w = JSON.parse(kitten(state, "ls"))[0].tabs[0].windows[0];
	return [w.columns, w.lines];
};

async function resize(state: string, s: [number, number]): Promise<void> {
	if (cells(state).join("x") === s.join("x")) return;
	const before = kitten(state, "get-text");
	// the OS window's cells include kitty's padding, so correct by what the window got
	let [w, h] = s;
	for (let i = 0; i < 3; i++) {
		const was = cells(state).join("x");
		if (i && was === s.join("x")) break;
		kitten(state, "resize-os-window", "--width", String(w), "--height", String(h), "--unit", "cells");
		const end = Date.now() + 2000; // the window takes its new size a moment after the call returns
		while (cells(state).join("x") === was && Date.now() < end) await pause(100);
		const [c, r] = cells(state);
		[w, h] = [w + s[0] - c, h + s[1] - r];
	}
	// the TUI redraws after the resize: wait for two equal reads after a change (or 3 s)
	let last = before;
	await until(state, (t) => { const same = t === last && t !== before; last = t; return same; }, 3000);
}

/** The temporary home pi runs under: models.json with the fake provider, settings with the real theme. */
export function seedHome(home: string, port: number): void {
	if (path.resolve(home) === path.resolve(os.homedir())) die("--home must not be the real home: pi writes sessions and settings there");
	const agent = path.join(home, ".pi/agent");
	fs.mkdirSync(agent, { recursive: true });
	const modelsFile = path.join(agent, "models.json");
	const models = fs.existsSync(modelsFile) ? JSON.parse(fs.readFileSync(modelsFile, "utf8")) : {};
	models.providers = { ...models.providers, fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "fake",
		models: [{ id: "fake", contextWindow: 200000, maxTokens: 8000, ...models.providers?.fake?.models?.[0] }] } };
	fs.writeFileSync(modelsFile, JSON.stringify(models, null, 2) + "\n");
	const settings = path.join(agent, "settings.json");
	if (!fs.existsSync(settings)) {
		let real: Record<string, unknown> = {};
		try {
			real = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi/agent/settings.json"), "utf8"));
		} catch { /* no real settings: pi's defaults */ }
		// the theme the user sees, and no changelog screen on start
		fs.writeFileSync(settings, JSON.stringify({ theme: real.theme ?? "dark", lastChangelogVersion: real.lastChangelogVersion }, null, 2) + "\n");
	}
}

const textOf = (c: unknown): string =>
	typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (p && typeof p === "object" && "text" in p ? String(p.text) : "")).join("\n") : "";

/** The fake OpenAI chat-completions endpoint; it plays <state>/scripts/<name>.json. */
export function fakeModel(state: string): Server {
	let n = 0;
	return createServer((req, res) => {
		let body = "";
		req.on("data", (d) => (body += d)).on("end", () => {
			const msgs: { role: string; content: unknown }[] = JSON.parse(body || "{}").messages ?? [];
			const at = msgs.findLastIndex((m) => m.role === "user" && /script:[\w-]+/.test(textOf(m.content)));
			const name = at < 0 ? null : textOf(msgs[at].content).match(/script:([\w-]+)/)![1];
			let steps: Record<string, unknown>[] = [{ text: "no script" }];
			if (name) {
				try {
					steps = JSON.parse(fs.readFileSync(path.join(state, "scripts", `${name}.json`), "utf8"));
				} catch (err) {
					steps = [{ text: `script ${name}: ${(err as Error).message}` }];
				}
			}
			const i = at < 0 ? 0 : msgs.slice(at).filter((m) => m.role === "assistant").length;
			const step = steps[i] ?? { text: "done" };
			fs.appendFileSync(path.join(state, "model.log"), `${new Date().toISOString()} ${name} step ${i} ${JSON.stringify(step).slice(0, 160)}\n`);
			let extra: Record<string, string> = {};
			try {
				extra = JSON.parse(fs.readFileSync(path.join(state, "headers.json"), "utf8"));
			} catch { /* no extra headers */ }
			res.writeHead(200, { ...extra, "content-type": "text/event-stream" });
			const chunk = (delta: unknown, finish: string | null = null, usage?: unknown) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk",
				created: 0, model: "fake", choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
			const tools = (step.bash ? [{ name: "bash", args: { command: step.bash } }] : step.tools) as { name: string; args: unknown }[] | undefined;
			if (tools) {
				tools.forEach((t, k) => chunk({ role: "assistant", tool_calls: [{ index: k, id: `call_${++n}`, type: "function",
					function: { name: t.name, arguments: JSON.stringify(t.args) } }] }));
				chunk({}, "tool_calls");
			} else {
				chunk({ role: "assistant", content: String(step.text ?? "") });
				chunk({}, "stop");
			}
			const prompt = Number(step.promptTokens ?? 100);
			chunk(null, null, { prompt_tokens: prompt, completion_tokens: 10, total_tokens: prompt + 10 });
			setTimeout(() => res.end("data: [DONE]\n\n"), Number(step.delay ?? 0));
		});
	});
}

const P16 = ["#000000", "#cc0403", "#19cb00", "#cecb00", "#0d73cc", "#cb1ed1", "#0dcdcd", "#dddddd",
	"#767676", "#f2201f", "#23fd00", "#fffd00", "#1a8fff", "#fd28ff", "#14ffff", "#ffffff"]; // kitty's default palette
const c256 = (n: number) => {
	if (n < 16) return P16[n];
	if (n < 232) {
		const v = (x: number) => (x ? x * 40 + 55 : 0);
		n -= 16;
		return `rgb(${v(Math.floor(n / 36))},${v(Math.floor(n / 6) % 6)},${v(n % 6)})`;
	}
	const g = (n - 232) * 10 + 8;
	return `rgb(${g},${g},${g})`;
};

/** kitty's `get-text --ansi` as an HTML page of <cols> cells (SGR colours and styles; other escapes dropped). */
export function render(ansi: string, cols: number): string {
	const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	let st: Record<string, string | boolean | undefined> = {};
	const span = (t: string) => {
		if (!t) return "";
		let [fg, bg] = [st.fg, st.bg];
		if (st.inv) [fg, bg] = [bg ?? "#000000", fg ?? "#dddddd"];
		const css = [fg && `color:${fg}`, bg && `background:${bg}`, st.bold && "font-weight:bold", st.dim && "opacity:.6",
			st.it && "font-style:italic", st.ul && "text-decoration:underline"].filter(Boolean);
		return css.length ? `<span style="${css.join(";")}">${esc(t)}</span>` : esc(t);
	};
	const text = ansi.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\n+$/, "");
	const re = /\x1b\[([0-9;:]*)m|\x1b\[[0-9;?]*[A-Za-z]/g;
	let html = "", last = 0;
	for (const m of text.matchAll(re)) {
		html += span(text.slice(last, m.index));
		last = m.index + m[0].length;
		if (m[1] === undefined) continue;
		const a = m[1].split(/[;:]/).map((x) => (x === "" ? 0 : Number(x)));
		for (let i = 0; i < a.length; i++) {
			const v = a[i];
			if (v === 0) st = {};
			else if (v === 1) st.bold = true;
			else if (v === 2) st.dim = true;
			else if (v === 3) st.it = true;
			else if (v === 4) st.ul = true;
			else if (v === 7) st.inv = true;
			else if (v === 22) st.bold = st.dim = false;
			else if (v === 23) st.it = false;
			else if (v === 24) st.ul = false;
			else if (v === 27) st.inv = false;
			else if (v >= 30 && v <= 37) st.fg = P16[v - 30];
			else if (v >= 90 && v <= 97) st.fg = P16[v - 82];
			else if (v === 39) st.fg = undefined;
			else if (v >= 40 && v <= 47) st.bg = P16[v - 40];
			else if (v >= 100 && v <= 107) st.bg = P16[v - 92];
			else if (v === 49) st.bg = undefined;
			else if (v === 38 || v === 48) {
				const k = v === 38 ? "fg" : "bg";
				if (a[i + 1] === 2) [st[k], i] = [`rgb(${a[i + 2]},${a[i + 3]},${a[i + 4]})`, i + 4];
				else if (a[i + 1] === 5) [st[k], i] = [c256(a[i + 2]), i + 2];
			}
		}
	}
	html += span(text.slice(last));
	return `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#000;color:#ddd}` +
		`span{padding:1px 0}pre{margin:0;padding:8px;font:13px/17px Menlo,monospace;width:${cols}ch;white-space:pre;overflow:hidden}</style><pre>${html}</pre>`;
}

function chrome(): string {
	if (process.env.TUI_CHROME) return process.env.TUI_CHROME;
	for (const [root, sub] of [[path.join(os.homedir(), "Library/Caches/ms-playwright"), "chrome-headless-shell-mac-arm64"],
		[path.join(os.homedir(), ".cache/ms-playwright"), "chrome-headless-shell-linux64"]]) {
		const dirs = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse() : [];
		for (const d of dirs) {
			const p = path.join(root, d, sub, "chrome-headless-shell");
			if (fs.existsSync(p)) return p;
		}
	}
	return "";
}

async function shot(state: string, out: string, s: [number, number] | null): Promise<void> {
	if (s) await resize(state, s);
	const [cols, rows] = cells(state);
	const ansi = kitten(state, "get-text", "--ansi");
	const base = out.replace(/\.png$/, "");
	fs.writeFileSync(`${base}.ansi`, ansi);
	fs.writeFileSync(`${base}.html`, render(ansi, cols));
	const bin = chrome();
	if (!bin) die(`wrote ${base}.ansi and ${base}.html; no chrome-headless-shell for the PNG (npx playwright install chromium-headless-shell, or TUI_CHROME)`);
	const r = spawnSync(bin, ["--headless", "--hide-scrollbars", `--user-data-dir=${path.join(state, "chrome")}`, `--screenshot=${path.resolve(out)}`,
		`--window-size=${Math.ceil(cols * 7.83) + 16},${rows * 17 + 16}`, "--force-device-scale-factor=2", `file://${path.resolve(base)}.html`],
		{ encoding: "utf8", timeout: 60000 });
	if (r.status !== 0 || !fs.existsSync(out)) die(`chrome-headless-shell failed: ${(r.stderr || "").trim().split("\n").at(-1)}`);
	console.log(`${out} (${cols}x${rows})`);
}

async function start(state: string, a: string[]): Promise<void> {
	const piArgs = a.includes("--") ? a.slice(a.indexOf("--") + 1) : [];
	const own = a.includes("--") ? a.slice(0, a.indexOf("--")) : a;
	const env: string[] = [];
	const opts = new Map<string, string>();
	for (let i = 0; i < own.length; i += 2) {
		if (own[i + 1] === undefined || !["--cwd", "--home", "--size", "--env"].includes(own[i])) die(`unknown or incomplete option ${own[i]}`);
		if (own[i] === "--env") env.push(own[i + 1]);
		else opts.set(own[i], own[i + 1]);
	}
	const [cols, rows] = size(opts.get("--size")) ?? [120, 40];
	if (fs.existsSync(sockOf(state))) die(`a window already runs for ${state}: tui.ts stop ${state} first`);
	fs.mkdirSync(path.join(state, "scripts"), { recursive: true });
	const home = path.resolve(opts.get("--home") ?? path.join(state, "home"));
	if (home === path.resolve(os.homedir())) die("--home must not be the real home: pi writes sessions and settings there");
	// the fake model runs as its own process, so it outlives this command
	fs.rmSync(path.join(state, "port"), { force: true });
	const server = spawn(process.execPath, [import.meta.filename, "serve", state], { detached: true, stdio: "ignore" });
	server.unref();
	fs.writeFileSync(path.join(state, "model.pid"), String(server.pid));
	const end = Date.now() + 10000;
	while (!fs.existsSync(path.join(state, "port")) && Date.now() < end) await pause(100);
	if (!fs.existsSync(path.join(state, "port"))) die("the fake model did not start");
	seedHome(home, Number(fs.readFileSync(path.join(state, "port"), "utf8")));
	const pi = process.env.TUI_PI || which("pi") || die("no pi on PATH (TUI_PI names it)");
	const kitty = spawn(kittyBin("kitty"), ["--listen-on", `unix:${sockOf(state)}`, "-o", "allow_remote_control=yes", "-o", "remember_window_size=no",
		"-o", `initial_window_width=${cols}c`, "-o", `initial_window_height=${rows}c`, "--directory", path.resolve(opts.get("--cwd") ?? "."),
		"env", `HOME=${home}`, ...env, pi, "--provider", "fake", "--model", "fake", ...piArgs],
	{ detached: true, stdio: ["ignore", fs.openSync(path.join(state, "kitty.log"), "a"), fs.openSync(path.join(state, "kitty.log"), "a")] });
	kitty.unref();
	fs.writeFileSync(path.join(state, "kitty.pid"), String(kitty.pid));
	while (!fs.existsSync(sockOf(state)) && Date.now() < end + 20000) await pause(200);
	if (!fs.existsSync(sockOf(state))) die(`kitty did not open its socket; see ${path.join(state, "kitty.log")}`);
	await resize(state, [cols, rows]);
	if (!(await until(state, (s) => s.trim() !== "", 20000))) die("pi drew nothing in 20 s");
	console.log(`pi runs in kitty (${cols}x${rows}), HOME=${home}; model scripts go in ${path.join(state, "scripts")}/<name>.json`);
}

function stop(state: string): void {
	if (fs.existsSync(sockOf(state))) spawnSync(kittyBin("kitten"), ["@", "--to", `unix:${sockOf(state)}`, "close-window"], { timeout: 5000 });
	for (const f of ["kitty.pid", "model.pid"]) {
		const p = path.join(state, f);
		if (!fs.existsSync(p)) continue;
		try {
			process.kill(Number(fs.readFileSync(p, "utf8")));
		} catch { /* already gone */ }
		fs.rmSync(p);
	}
	fs.rmSync(sockOf(state), { force: true });
	console.log(`stopped; ${state} stays (remove it when done)`);
}

async function selftest(): Promise<number> {
	const bad: string[] = [];
	const check = (name: string, ok: boolean, got: unknown) => { if (!ok) bad.push(`${name}: ${JSON.stringify(got)}`); };
	const html = render("a\x1b[1;38;5;196mB<\x1b[0m \x1b[7mI\x1b[27m\x1b[38;2;1;2;3mT\x1b[39m\x1b[2K\x1b]8;;http://x\x1b\\L\n\n", 9);
	check("render: 256 colour, bold, escaped", html.includes('<span style="color:rgb(255,0,0);font-weight:bold">B&lt;</span>'), html);
	check("render: inverse swaps default colours", html.includes('<span style="color:#000000;background:#dddddd">I</span>'), html);
	check("render: true colour, other escapes dropped, trailing blank lines cut", html.includes('<span style="color:rgb(1,2,3)">T</span>L</pre>'), html);
	check("render: width in cells", html.includes("width:9ch"), html);

	const t = fs.mkdtempSync(path.join(os.tmpdir(), "tui-"));
	fs.mkdirSync(path.join(t, "scripts"));
	fs.writeFileSync(path.join(t, "scripts/demo.json"), JSON.stringify([{ bash: "ls" }, { text: "hi", promptTokens: 150000 }]));
	const server = fakeModel(t);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	const ask = async (messages: unknown[]) => {
		const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ messages }) });
		return (await r.text()).split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
	};
	const first = await ask([{ role: "user", content: [{ type: "text", text: "go script:demo" }] }]);
	const call = first[0]?.choices[0]?.delta?.tool_calls?.[0]?.function;
	check("model: step 0 of the script calls bash", call?.name === "bash" && JSON.parse(call.arguments).command === "ls" && first[1].choices[0].finish_reason === "tool_calls", first);
	const second = await ask([{ role: "user", content: "go script:demo" }, { role: "assistant", content: "" }, { role: "tool", content: "a" }]);
	check("model: step 1 after one assistant turn answers", second[0]?.choices[0]?.delta?.content === "hi" && second.at(-1)?.usage?.total_tokens === 150010, second);
	const none = await ask([{ role: "user", content: "hello" }]);
	check("model: a message without a script", none[0]?.choices[0]?.delta?.content === "no script", none);
	const missing = await ask([{ role: "user", content: "script:nope" }]);
	check("model: a missing script says so", /^script nope: /.test(missing[0]?.choices[0]?.delta?.content ?? ""), missing);
	server.close();

	const h = path.join(t, "home");
	fs.mkdirSync(path.join(h, ".pi/agent"), { recursive: true });
	fs.writeFileSync(path.join(h, ".pi/agent/models.json"), JSON.stringify({ providers: { fake: { models: [{ id: "fake", promptCache: { short: 3 } }] } } }));
	seedHome(h, 4321);
	const models = JSON.parse(fs.readFileSync(path.join(h, ".pi/agent/models.json"), "utf8"));
	check("home: models.json names the fake provider", models.providers.fake.baseUrl === "http://127.0.0.1:4321/v1", models);
	check("home: a seeded fake model keeps its extra fields", models.providers.fake.models[0].promptCache?.short === 3 && models.providers.fake.models[0].contextWindow === 200000, models);
	const real = spawnSync(process.execPath, [import.meta.filename, "start", t, "--home", os.homedir()], { encoding: "utf8" });
	check("start refuses the real home", real.status === 2 && /must not be the real home/.test(real.stderr), real.stderr);
	fs.rmSync(t, { recursive: true, force: true });
	if (bad.length) {
		console.log("selftest FAIL: " + bad.join("; "));
		return 1;
	}
	console.log("selftest ok: 12 checks");
	return 0;
}

async function main(a: string[]): Promise<number> {
	const [cmd, state] = a;
	if (cmd === "--selftest") return selftest();
	if (!state) die("usage: tui.ts start|send|keys|wait|text|shot|stop <state-dir> ... | --selftest (see the header of pi/tui.ts)");
	const rest = a.slice(2);
	if (cmd === "serve") {
		const server = fakeModel(state);
		server.listen(0, "127.0.0.1", () => fs.writeFileSync(path.join(state, "port"), String((server.address() as { port: number }).port)));
		return new Promise(() => {}); // serves until stop kills it
	}
	if (cmd === "start") await start(state, rest);
	else if (cmd === "send") {
		kitten(state, "send-text", rest.join(" "));
		await pause(300); // the editor takes the text before Enter submits it
		kitten(state, "send-key", "enter");
	} else if (cmd === "keys") kitten(state, "send-key", ...rest);
	else if (cmd === "wait") {
		const i = rest.indexOf("--timeout");
		const secs = i < 0 ? 30 : Number(rest[i + 1]);
		const re = new RegExp(rest[0] ?? die("wait needs a regex"), "m");
		const s = await until(state, (x) => re.test(x), secs * 1000);
		if (s === null) {
			console.log(kitten(state, "get-text").trimEnd());
			die(`no /${re.source}/ on the screen after ${secs} s (screen above)`);
		}
	} else if (cmd === "text") process.stdout.write(kitten(state, "get-text"));
	else if (cmd === "shot") {
		const i = rest.indexOf("--size");
		await shot(state, rest[0] ?? die("shot needs <out.png>"), size(i < 0 ? undefined : rest[i + 1]));
	} else if (cmd === "stop") stop(state);
	else die(`unknown command ${cmd}`);
	return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
