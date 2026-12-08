#!/usr/bin/env node
/*
tokens.ts - what agent tokens cost, where the prompt cache is lost, and what a setting would save, from pi and Claude
Code session logs (read through sessions.ts).

    tokens.ts cost     [--since 7d | --from YYYY-MM-DD --to YYYY-MM-DD] [--home <dir>]
    tokens.ts limits   [--since 7d] [--home <dir>]
    tokens.ts misses   [--since 7d] [--home <dir>]
    tokens.ts simulate [--since 7d] [--home <dir>]
    tokens.ts save     [YYYY-MM] [--home <dir>]
    tokens.ts --selftest

cost: API-equivalent dollars by source (pi main, pi subagent, pi cache warming, Claude Code), model, project, and day
(week past 31 days), the token split (cache read, cache write, output), and per main session its own cost, cache hit and
lost re-writes next to the subagents it ran. pi logs its own price; Claude Code's is
computed from pi's price table for Anthropic models (1 h cache writes at twice the input price). Dates are local; --to
is exclusive. Claude Code deletes logs older than `cleanupPeriodDays` (default 30), so an older range is a floor.
misses: every request that re-wrote 5k+ tokens of a cached prefix, split by when (after a user prompt, or mid-run while
a tool ran) and cause (thread_not_found = the cache expired, compaction, prefix_binding_mismatch), the tool a mid-run
miss waited on, gaps over 5 min mid-run, and whether cache warming paid for itself.
simulate: pi sessions replayed under other settings: auto-compaction thresholds, compacting on a prompt after the cache
expired, and 1 h cache retention; a "model of today" row shows how close the model prices what was paid.
limits: a subscription's 5 hour and weekly usage from the ledger the lockin pi extension writes: windows that hit 100%,
peaks, time on usage credits.
save: all four for a calendar month (default: the last one) into <home>/.agents/lockin/tokens/<YYYY-MM>.md, kept after
the logs are gone; session-trends.ts runs it in its monthly job. Prints the file and the month's total.
*/
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Call, readSession, sessionFiles, sessionRoots } from "./sessions.ts";

type Price = { input: number; output: number; cacheRead: number; cacheWrite: number }; // dollars per million tokens
type Req = Call & { t: number; usd: number; src: string; proj: string; file: string };
/** `parent` is the session id a pi subagent's file sits under (sessions/subagents/<parent id>/). */
type Sess = { file: string; src: string; proj: string; id: string; parent: string; reqs: Req[] };

const MISS = 5000; // a re-write of fewer tokens is normal growth, not a lost cache
const TTL = 300e3; // Anthropic's default cache lifetime

/** pi's Anthropic price table, from its managed install under home. */
export function prices(home: string): Record<string, Price> {
	try {
		const root = path.join(home, ".pi/agent/install");
		const v = fs.readFileSync(path.join(root, "current-version"), "utf8").trim();
		const data = JSON.parse(fs.readFileSync(path.join(root, "releases", v, "node_modules/@earendil-works/pi-ai/dist/providers/data/anthropic.json"), "utf8"));
		return Object.fromEntries(Object.values(data["anthropic-messages"] ?? {}).map((m: any) => [m.id, m.cost]));
	} catch {
		return {};
	}
}

const priceOf = (table: Record<string, Price>, model: string) => table[model] ?? table[model.replace(/-\d{8}$/, "")];

export function dollars(c: Call, p: Price | undefined): number {
	if (c.cost !== undefined) return c.cost;
	if (!p) return 0;
	const w5 = c.cacheWrite - c.cacheWrite1h;
	return (c.input * p.input + c.output * p.output + c.cacheRead * p.cacheRead + w5 * p.cacheWrite + c.cacheWrite1h * 2 * p.input) / 1e6;
}

export function load(home: string, from: number, to: number): { sessions: Sess[]; unpriced: Set<string>; table: Record<string, Price> } {
	const table = prices(home), unpriced = new Set<string>(), sessions: Sess[] = [];
	for (const root of sessionRoots(home)) {
		const pi = root.includes(".pi");
		for (const file of sessionFiles(root)) {
			if (fs.statSync(file).mtimeMs < from) continue;
			const s = readSession(file);
			const sub = file.split(path.sep).includes("subagents");
			const proj = s.cwd.replace(home, "~") || "?";
			const reqs: Req[] = [];
			for (const c of s.calls) {
				const t = Date.parse(c.at);
				if (!(t >= from && t < to)) continue;
				const p = priceOf(table, c.model);
				if (c.cost === undefined && !p && ctx(c) + c.output > 0) unpriced.add(c.model);
				const src = pi ? (c.warm ? "pi cache warming" : sub ? "pi subagent" : "pi main") : c.sidechain ? "claude code subagent" : "claude code";
				reqs.push({ ...c, t, usd: dollars(c, p), src, proj, file });
			}
			const parts = file.split(path.sep), parent = sub ? parts[parts.indexOf("subagents") + 1] ?? "" : "";
			if (reqs.length) sessions.push({ file, src: pi ? (sub ? "pi subagent" : "pi main") : "claude code", proj, id: s.id, parent, reqs });
		}
	}
	return { sessions, unpriced, table };
}

const usd = (n: number) => "$" + n.toFixed(n < 10 ? 2 : 0);
const mtok = (n: number) => (n / 1e6).toFixed(1) + "M";
const ctx = (c: Call) => c.input + c.cacheRead + c.cacheWrite;
const localDay = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

function table(title: string, head: string[], rows: (string | number)[][]): string {
	return `\n## ${title}\n| ${head.join(" | ")} |\n|${head.map(() => "---").join("|")}|\n${rows.map((r) => `| ${r.join(" | ")} |`).join("\n")}\n`;
}

function grouped(reqs: Req[], key: (r: Req) => string, top = 12): (string | number)[][] {
	const g = new Map<string, { usd: number; n: number }>();
	for (const r of reqs) { const a = g.get(key(r)) ?? { usd: 0, n: 0 }; a.usd += r.usd; a.n++; g.set(key(r), a); }
	const total = reqs.reduce((s, r) => s + r.usd, 0) || 1;
	return [...g].sort((a, b) => b[1].usd - a[1].usd).slice(0, top).map(([k, a]) => [k, a.n, usd(a.usd), `${Math.round((a.usd / total) * 100)}%`]);
}

export function cost(home: string, from: number, to: number): string {
	const { sessions, unpriced, table: t } = load(home, from, to);
	const reqs = sessions.flatMap((s) => s.reqs);
	const total = reqs.reduce((s, r) => s + r.usd, 0);
	const span = (to - from) / 86400e3;
	const when = (r: Req) => (span <= 31 ? localDay(r.t) : `week of ${localDay(r.t - (new Date(r.t).getDay() || 7) * 86400e3 + 86400e3)}`);
	const split = (f: (r: Req, p: Price) => number) => usd(reqs.reduce((s, r) => { const p = priceOf(t, r.model); return s + (p ? f(r, p) : 0); }, 0));
	const H = ["key", "requests", "cost", "share"];
	let out = `API-equivalent cost ${localDay(from)} to ${localDay(to - 1)}: ${usd(total)} over ${reqs.length} requests\n`;
	out += `tokens: cache read ${mtok(reqs.reduce((s, r) => s + r.cacheRead, 0))} (${split((r, p) => (r.cacheRead * p.cacheRead) / 1e6)}), cache write ${mtok(reqs.reduce((s, r) => s + r.cacheWrite, 0))} (${split((r, p) => ((r.cacheWrite - r.cacheWrite1h) * p.cacheWrite + r.cacheWrite1h * 2 * p.input) / 1e6)}), output ${mtok(reqs.reduce((s, r) => s + r.output, 0))} (${split((r, p) => (r.output * p.output) / 1e6)})\n`;
	if (unpriced.size) out += `unpriced models (counted as $0): ${[...unpriced].join(", ")}\n`;
	out += table("By source", H, grouped(reqs, (r) => r.src));
	out += table("By model", H, grouped(reqs, (r) => r.model));
	out += table("By project", H, grouped(reqs, (r) => r.proj));
	out += table("By session: the main session, then the subagents it ran", ["session", "project", "main", "main cache hit", "main lost", "subagents", "subagents cost", "subagents cache hit", "total"], bySession(sessions));
	out += table(span <= 31 ? "By day" : "By week", H, grouped(reqs, when, 400).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
	return out;
}

const hit = (rs: Req[]) => { const r = rs.filter((x) => !x.warm); const p = r.reduce((a, x) => a + ctx(x), 0); return p ? `${Math.round((100 * r.reduce((a, x) => a + x.cacheRead, 0)) / p)}%` : "-"; };
const sum$ = (rs: Req[]) => rs.reduce((a, r) => a + r.usd, 0);

/**
 * Each main session (pi or Claude Code) with its own cost, cache hit and lost re-writes, and the pi subagents it ran,
 * theirs included (a subagent's children sit under subagents/<its session id>/).
 */
function bySession(sessions: Sess[], top = 15): (string | number)[][] {
	const byId = new Map(sessions.filter((s) => s.parent).map((s) => [s.id, s]));
	const root = (s: Sess) => { let p = s.parent; for (let i = 0; i < 10 && byId.has(p); i++) p = byId.get(p)!.parent; return p; };
	const subs = new Map<string, Sess[]>();
	for (const s of sessions) if (s.parent) subs.set(root(s), [...(subs.get(root(s)) ?? []), s]);
	const rows = sessions.filter((s) => !s.parent).map((m) => {
		const kids = subs.get(m.id) ?? [];
		subs.delete(m.id);
		const kidReqs = kids.flatMap((k) => k.reqs), lost = findMisses([m], {}).misses.length;
		return { m, kids, kidReqs, total: sum$(m.reqs) + sum$(kidReqs), lost };
	});
	const out = rows.sort((a, b) => b.total - a.total).slice(0, top).map(({ m, kids, kidReqs, total, lost }) =>
		[`${m.src} ${m.reqs[0].at.slice(0, 16)} ${m.id.slice(0, 8)}`, m.proj, usd(sum$(m.reqs)), hit(m.reqs), lost, kids.length, usd(sum$(kidReqs)), hit(kidReqs), usd(total)]);
	const orphans = [...subs.values()].flat();
	if (orphans.length) { const r = orphans.flatMap((k) => k.reqs); out.push(["subagents whose main session is outside the range", "-", "-", "-", "-", orphans.length, usd(sum$(r)), hit(r), usd(sum$(r))]); }
	return out;
}

type Miss = { when: string; who: string; cause: string; tool: string; gap: number; lost: number; at: string; file: string };

/** Each request that re-wrote MISS+ tokens of what the previous request had cached, with the gap and its cause. */
export function findMisses(sessions: Sess[], table: Record<string, Price>): { misses: Miss[]; gaps: { gap: number; missed: boolean; warmed: boolean }[]; warming: { hitSpent: number; avoided: number; missSpent: number } } {
	const misses: Miss[] = [], gaps: { gap: number; missed: boolean; warmed: boolean }[] = [];
	const warming = { hitSpent: 0, avoided: 0, missSpent: 0 };
	for (const s of sessions) {
		let prev: Req | undefined, warmSpent = 0;
		for (const r of s.reqs) {
			if (r.warm) { warmSpent += r.usd; continue; }
			if (r.compacted) prev = undefined;
			if (prev) {
				const lost = ctx(prev) - r.cacheRead, missed = lost > MISS && r.cacheWrite > MISS, gap = r.t - prev.t;
				if (missed) {
					const cause = r.diags.length ? r.diags.join("+") : gap > TTL ? "idle past cache lifetime" : "other";
					misses.push({ when: r.prompt ? "after a user prompt" : "mid-run (a tool ran)", who: s.src, cause, tool: prev.tools.join("+") || "-", gap, lost, at: r.at, file: s.file });
				}
				if (!r.prompt && gap > TTL) gaps.push({ gap, missed, warmed: warmSpent > 0 });
				if (warmSpent) {
					if (missed) warming.missSpent += warmSpent;
					else {
						const p = priceOf(table, r.model);
						warming.hitSpent += warmSpent;
						warming.avoided += p ? (r.cacheRead * (p.cacheWrite - p.cacheRead)) / 1e6 : 0;
					}
				}
			}
			prev = r;
			warmSpent = 0;
		}
	}
	return { misses, gaps, warming };
}

export function misses(home: string, from: number, to: number): string {
	const { sessions, table: t } = load(home, from, to);
	const { misses: ms, gaps, warming } = findMisses(sessions, t);
	const rows = (key: (m: Miss) => string, top = 12, list = ms) => {
		const g = new Map<string, Miss[]>();
		for (const m of list) g.set(key(m), [...(g.get(key(m)) ?? []), m]);
		const sum = (v: Miss[]) => v.reduce((s, m) => s + m.lost, 0);
		return [...g].sort((a, b) => sum(b[1]) - sum(a[1])).slice(0, top).map(([k, v]) => [k, v.length, mtok(sum(v)), usd(sum(v) * 5e-6)]);
	};
	const H = ["key", "misses", "tokens re-written", "about"];
	let out = `cache misses ${localDay(from)} to ${localDay(to - 1)}: ${ms.length} (re-writes priced at $5/M)\n`;
	out += table("When", H, rows((m) => `${m.when} / ${m.who}`));
	out += table("Cause", H, rows((m) => m.cause));
	out += table("Mid-run misses by the tool the agent waited on", H, rows((m) => m.tool, 10, ms.filter((m) => m.when.startsWith("mid-run"))));
	const bucket = (g: number) => (g < 600e3 ? "5-10 min" : g < 1800e3 ? "10-30 min" : g < 3600e3 ? "30-60 min" : "over 1 h");
	out += table("Mid-run gaps over 5 min (a tool ran that long)", ["gap", "gaps", "missed", "warmed during the gap"],
		["5-10 min", "10-30 min", "30-60 min", "over 1 h"].map((b) => { const v = gaps.filter((g) => bucket(g.gap) === b); return [b, v.length, v.filter((g) => g.missed).length, v.filter((g) => g.warmed).length]; }));
	out += `\ncache warming: ${usd(warming.hitSpent)} spent before a hit avoided ${usd(warming.avoided)} of re-writes; ${usd(warming.missSpent)} spent before a miss anyway\n`;
	out += "\nlargest misses:\n" + [...ms].sort((a, b) => b.lost - a.lost).slice(0, 8).map((m) => `${m.at} ${m.who} ${m.when} gap ${Math.round(m.gap / 60e3)} min, ${Math.round(m.lost / 1e3)}k re-written, ${m.cause}, waited on ${m.tool}  ${m.file.replace(home, "~")}`).join("\n") + "\n";
	return out;
}

/**
 * Input-side dollars of pi sessions replayed under a policy: auto-compaction at `at` tokens, compaction on a prompt that
 * finds the cache expired with `coldAt`+ tokens, and `long` (1 h) retention. Growth per request is what the log shows;
 * a compaction reads the context uncached plus 5k output and leaves 55k (system prompt, summary, recent turns).
 * `follow` keeps the logged context instead (the "model of today" check).
 */
export function replay(sessions: Sess[], table: Record<string, Price>, o: { at?: number; coldAt?: number; long?: boolean; follow?: boolean }): number {
	let total = 0;
	for (const s of sessions) {
		if (!s.src.startsWith("pi")) continue;
		let size = 0, logged = 0, last = 0, warm = 0;
		for (const r of s.reqs) {
			const p = priceOf(table, r.model);
			if (!p) continue;
			if (r.warm) { warm += o.long ? 0 : (r.cacheRead / Math.max(logged, 1)) * size * p.cacheRead / 1e6; continue; }
			const W = o.long ? 2 * p.input : p.cacheWrite, R = p.cacheRead, grow = Math.max(0, ctx(r) - logged), gap = r.t - last;
			// 5 min: the log says whether the cache was lost; 1 h: the gap does (and a compaction always re-writes)
			const expired = last > 0 && (r.compacted || (o.long ? gap > (r.prompt ? 60 : 114) * 60e3 : logged - r.cacheRead > MISS && r.cacheWrite > MISS));
			const compact = (o.at !== undefined && size + grow > o.at && size > 0) || (expired && r.prompt && o.coldAt !== undefined && size > o.coldAt);
			if (o.follow) size = ctx(r) - grow;
			if (compact) { total += (size * p.input + 5000 * p.output) / 1e6; size = 55e3 + grow; total += (size * W) / 1e6; }
			else if (expired || last === 0) { size += grow; total += (size * W) / 1e6; }
			else { total += (size * R + grow * W) / 1e6 + (o.long && !r.prompt && gap > 54 * 60e3 ? (size * R) / 1e6 : 0); size += grow; }
			total += warm; warm = 0;
			logged = ctx(r); last = r.t;
			if (o.follow) size = logged;
		}
	}
	return total;
}

export function simulate(home: string, from: number, to: number): string {
	const { sessions, table: t } = load(home, from, to);
	const pi = sessions.filter((s) => s.src.startsWith("pi"));
	const paid = pi.flatMap((s) => s.reqs).reduce((sum, r) => { const p = priceOf(t, r.model); return sum + (r.warm ? r.usd : p ? (r.cacheRead * p.cacheRead + r.cacheWrite * p.cacheWrite) / 1e6 : 0); }, 0);
	const base = replay(pi, t, { follow: true });
	const row = (name: string, o: Parameters<typeof replay>[2]) => { const v = replay(pi, t, o); return [name, usd(v), `${Math.round((v / base - 1) * 100)}%`]; };
	let out = `pi input-side cost (cache reads, writes, warming, compactions) ${localDay(from)} to ${localDay(to - 1)}; paid ${usd(paid)}\n`;
	out += table("Compaction", ["policy", "cost", "vs model of today"], [
		["model of today", usd(base), "-"],
		row("compact at 400k", { at: 400e3 }), row("compact at 300k", { at: 300e3 }), row("compact at 200k", { at: 200e3 }),
		row("compact on a prompt after the cache expired, 100k+", { coldAt: 100e3 }),
		row("both: 300k and cold 100k+", { at: 300e3, coldAt: 100e3 }),
	]);
	const main = pi.filter((s) => s.src === "pi main"), sub = pi.filter((s) => s.src === "pi subagent");
	const ret = (name: string, ss: Sess[]) => { const a = replay(ss, t, { follow: true }), b = replay(ss, t, { follow: true, long: true }); return [name, usd(a), usd(b), `${Math.round((b / (a || 1) - 1) * 100)}%`]; };
	out += table("Cache retention (PI_CACHE_RETENTION=long: writes at 2x input, warming every 54 min, live 1 h idle and 114 min mid-run)", ["sessions", "5 min + warming", "1 h", "change"], [ret("pi main", main), ret("pi subagent", sub)]);
	return out;
}

function selftest(): number {
	const t = fs.mkdtempSync(path.join(os.tmpdir(), "tokens-"));
	const jl = (p: string, rows: unknown[]) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, rows.map((r) => JSON.stringify(r) + "\n").join("")); };
	const rel = path.join(t, ".pi/agent/install/releases/9.9.9/node_modules/@earendil-works/pi-ai/dist/providers/data");
	fs.mkdirSync(rel, { recursive: true });
	fs.writeFileSync(path.join(t, ".pi/agent/install/current-version"), "9.9.9\n");
	fs.writeFileSync(path.join(rel, "anthropic.json"), JSON.stringify({ "anthropic-messages": { "chat:big": { id: "big", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } } } }));
	const at = (min: number) => new Date(Date.UTC(2026, 0, 5, 9, 0) + min * 60e3).toISOString();
	const reply = (min: number, cr: number, cw: number, extra: Record<string, unknown> = {}) => ({ type: "message", timestamp: at(min), message: {
		role: "assistant", model: "big", usage: { input: 0, output: 100, cacheRead: cr, cacheWrite: cw, cost: { total: (cr * 0.2 + cw * 5 + 100 * 20) / 1e6 } }, content: [], ...extra } });
	const user = (min: number) => ({ type: "message", timestamp: at(min), message: { role: "user", content: "go" } });
	const subagent = { content: [{ type: "toolCall", id: "s1", name: "subagent", arguments: {} }] };
	jl(path.join(t, ".pi/agent/sessions/--w-p--/a.jsonl"), [
		{ type: "session", id: "a", timestamp: at(0), cwd: "/w/p" },
		user(0), reply(1, 0, 200e3), reply(2, 200e3, 10e3, subagent),
		{ type: "usage", kind: "cache_warm", timestamp: at(6), model: "big", usage: { cacheRead: 210e3, output: 1, cost: { total: 0.042 } } },
		reply(80, 0, 215e3), // the orchestrator waited 78 min on a subagent: a mid-run miss
		user(130), reply(130, 0, 220e3, { diagnostics: [{ type: "anthropic_thread_fallback", details: { reason: "thread_not_found" } }] }),
		user(131), reply(132, 220e3, 1e3),
		...Array.from({ length: 30 }, (_, i) => reply(133 + i, 221e3 + i * 1e3, 1e3)), // the work after it reads what the prompt left
	]);
	jl(path.join(t, ".pi/agent/sessions/subagents/a/k.jsonl"), [{ type: "session", id: "impl-1", timestamp: at(3), cwd: "/w/p" }, reply(3, 0, 20e3), reply(4, 20e3, 1e3)]);
	jl(path.join(t, ".pi/agent/sessions/subagents/impl-1/g.jsonl"), [reply(5, 0, 1e3)]); // a subagent's own subagent
	fs.mkdirSync(path.join(t, ".agents/lockin/limits"), { recursive: true });
	fs.writeFileSync(path.join(t, ".agents/lockin/limits/2026-01.tsv"), ["time\t5h\tweek\toverage\tstatus\tclaim\t5h_reset\tweek_reset",
		`${at(1)}\t0.4\t0.1\t0\tallowed\tfive_hour\tR1\tW1`, `${at(60)}\t1\t0.2\t0.05\tallowed\tfive_hour\tR1\tW1`, `${at(400)}\t0.3\t0.25\t0\tallowed\tfive_hour\tR2\tW1`].join("\n") + "\n");
	jl(path.join(t, ".claude/projects/-w-q/b.jsonl"), [
		{ type: "user", sessionId: "b", cwd: "/w/q", timestamp: at(0), message: { role: "user", content: "go" } },
		{ type: "assistant", requestId: "q1", timestamp: at(1), message: { id: "r1", model: "big-20260101", role: "assistant", content: [{ type: "text", text: "x" }],
			usage: { input_tokens: 1e6, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1e6, cache_creation: { ephemeral_1h_input_tokens: 1e6 } } } },
		{ type: "assistant", requestId: "q1", timestamp: at(1), message: { id: "r1", model: "big-20260101", role: "assistant", content: [{ type: "text", text: "y" }],
			usage: { input_tokens: 1e6, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1e6, cache_creation: { ephemeral_1h_input_tokens: 1e6 } } } },
	]);
	const bad: string[] = [];
	const check = (name: string, ok: boolean, got: unknown) => { if (!ok) bad.push(`${name}: ${JSON.stringify(got)}`); };
	const from = Date.UTC(2026, 0, 4), to = Date.UTC(2026, 0, 7);
	const { sessions, table: tbl } = load(t, from, to);
	const cc = sessions.find((s) => s.src === "claude code")!;
	check("Claude Code: one request per reply, priced from pi's table, 1 h writes at 2x input", cc.reqs.length === 1 && cc.reqs[0].usd === 4 + 8, cc.reqs);
	const pi = sessions.find((s) => s.src === "pi main")!;
	check("pi: its own logged cost, the warming refresh as its own source", pi.reqs.length === 36 && pi.reqs.filter((r) => r.src === "pi cache warming").length === 1, pi.reqs.map((r) => r.src));
	const m = findMisses(sessions, tbl);
	const got = m.misses.map((x) => `${x.when}|${x.cause}|${x.tool}|${Math.round(x.gap / 60e3)}`).join(" ; ");
	check("misses: a mid-run wait on a subagent, then a prompt after the cache expired", got === "mid-run (a tool ran)|idle past cache lifetime|subagent|78 ; after a user prompt|thread_not_found|-|50", got);
	check("gaps: the 78 min mid-run gap missed though warmed", m.gaps.length === 1 && m.gaps[0].missed && m.gaps[0].warmed, m.gaps);
	check("warming that preceded a miss is counted as spent anyway", Math.abs(m.warming.missSpent - 0.042) < 1e-9 && m.warming.hitSpent === 0, m.warming);
	const c = cost(t, from, to);
	check("cost: total, sources and the project", /: \$1\d over 40 requests/.test(c) && /\| pi cache warming \| 1 \|/.test(c) && /\| ~?\/w\/q \|/.test(c), c);
	const today = replay(sessions, tbl, { follow: true }), long = replay(sessions, tbl, { follow: true, long: true });
	check("simulate: 1 h retention keeps the 78 min mid-run wait cached", long < today, [today, long]);
	check("simulate: a cold prompt with 100k+ compacts", replay(sessions, tbl, { coldAt: 100e3 }) < replay(sessions, tbl, {}), "");
	const bs = bySession(sessions).map((r) => r.join("|"));
	check("by session: the main session with its subagents beside it, a subagent's own children included", bs.some((r) => /^pi main 2026-01-05T09:01 a\|\/w\/p\|.*\|2\|2\|\$0\.\d\d\|4\d%\|/.test(r)) && !bs.some((r) => /outside the range/.test(r)), bs);
	const lim = limits(t, from, to);
	check("limits: windows, the one that hit 100%, peaks and time on credits", /\| 5 hour \| 2 \| 1 \| 100% \| 100% \|/.test(lim) && /\| week \| 1 \| 0 \| 25% \|/.test(lim) && /on usage credits: 1 readings, first .*, peak 5% of the spend limit/.test(lim), lim);
	check("simulate prints both tables", /## Compaction/.test(simulate(t, from, to)) && /## Cache retention/.test(simulate(t, from, to)), "");
	const saved = save(t, "2026-01"), file = path.join(t, ".agents/lockin/tokens/2026-01.md");
	const md = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
	check("save: the month's three reports in the tokens dir, file and total printed", saved.startsWith(file) && /\$1\d over 40 requests/.test(saved) && /## Plan limits/.test(md) && /^# Tokens 2026-01/.test(md) && /## Cause/.test(md) && /## Compaction/.test(md), saved);
	fs.rmSync(t, { recursive: true, force: true });
	if (bad.length) {
		console.log("selftest FAIL: " + bad.join("; "));
		return 1;
	}
	console.log("selftest ok: 12 checks");
	return 0;
}

/**
 * The plan limit ledger the lockin pi extension writes (<home>/.agents/lockin/limits/<YYYY-MM>.tsv, a row per change of a
 * subscription's 5 hour or weekly usage): readings, peaks, how many 5 hour windows and weeks hit their limit, and the
 * time spent on usage credits (a limit at 100%).
 */
export function limits(home: string, from: number, to: number): string {
	const dir = path.join(home, ".agents/lockin/limits");
	const rows = (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d\d\.tsv$/.test(f)).sort() : [])
		.flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").slice(1).filter(Boolean))
		.map((l) => { const [t, five, week, overage, status, , fiveReset, weekReset] = l.split("\t"); return { t: Date.parse(t), five: +five, week: +week, overage: +overage, status, fiveReset, weekReset }; })
		.filter((r) => r.t >= from && r.t < to);
	if (!rows.length) return `\n## Plan limits\nno readings ${localDay(from)} to ${localDay(to - 1)} (the lockin pi extension logs them from a subscription's responses)\n`;
	const windows = (key: "fiveReset" | "weekReset", v: "five" | "week") => {
		const g = new Map<string, number>();
		for (const r of rows) g.set(r[key], Math.max(g.get(r[key]) ?? 0, r[v]));
		return [...g.values()];
	};
	const five = windows("fiveReset", "five"), week = windows("weekReset", "week");
	const credits = rows.filter((r) => r.five >= 1 || r.week >= 1);
	const pct = (x: number) => `${Math.round(x * 100)}%`;
	return table(`Plan limits ${localDay(from)} to ${localDay(to - 1)} (${rows.length} readings)`, ["limit", "windows seen", "reached 100%", "peak", "median peak"], [
		["5 hour", five.length, five.filter((x) => x >= 1).length, pct(Math.max(...five)), pct([...five].sort((a, b) => a - b)[five.length >> 1])],
		["week", week.length, week.filter((x) => x >= 1).length, pct(Math.max(...week)), pct([...week].sort((a, b) => a - b)[week.length >> 1])],
	]) + `on usage credits: ${credits.length} readings${credits.length ? `, first ${new Date(credits[0].t).toISOString()}, peak ${pct(Math.max(...credits.map((r) => r.overage)))} of the spend limit` : ""}\n`;
}

/** The three reports of a calendar month, saved where a later month's analysis finds them. */
export function save(home: string, month: string): string {
	const [y, m] = month.split("-").map(Number);
	const from = new Date(y, m - 1, 1).getTime(), to = new Date(y, m, 1).getTime();
	const body = [cost(home, from, to), limits(home, from, to), misses(home, from, to), simulate(home, from, to)].join("\n");
	const file = path.join(home, ".agents/lockin/tokens", `${month}.md`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `# Tokens ${month}\n\n${body}`);
	return `${file}\n${body.split("\n")[0]}\n`;
}

function usage(why: string): number {
	console.error(`tokens.ts: ${why}\nusage: tokens.ts save [YYYY-MM] | cost|limits|misses|simulate [--since <N>d | --from YYYY-MM-DD --to YYYY-MM-DD] [--home <dir>] | --selftest`);
	return 2;
}

function main(a: string[]): number {
	if (a[0] === "--selftest") return selftest();
	if (a[0] === "save") {
		const o = a.slice(1), at = o.indexOf("--home"), home = path.resolve(at >= 0 ? o[at + 1] ?? "" : os.homedir());
		const rest = at >= 0 ? [...o.slice(0, at), ...o.slice(at + 2)] : o;
		const d = new Date(), last = new Date(d.getFullYear(), d.getMonth() - 1, 1);
		const month = rest[0] ?? `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, "0")}`;
		if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || rest.length > 1) return usage("save takes YYYY-MM");
		process.stdout.write(save(home, month));
		return 0;
	}
	const run = { cost, misses, simulate, limits }[a[0] as "cost"];
	if (!run) return usage("pick a command");
	const o = new Map<string, string>();
	for (let i = 1; i < a.length; i += 2) {
		if (!["--since", "--from", "--to", "--home"].includes(a[i]) || i + 1 >= a.length) return usage(`unknown argument ${a[i]}`);
		o.set(a[i], a[i + 1]);
	}
	const day = (s: string) => { const m = s.match(/^(\d{4})-(\d\d)-(\d\d)$/); return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : NaN; };
	const since = o.get("--since") ?? "7d";
	if (!/^\d+d$/.test(since)) return usage("--since takes days, like 30d");
	const from = o.has("--from") ? day(o.get("--from")!) : Date.now() - parseInt(since) * 86400e3;
	const to = o.has("--to") ? day(o.get("--to")!) : Date.now() + 1;
	if (Number.isNaN(from) || Number.isNaN(to) || from >= to) return usage("--from and --to take YYYY-MM-DD, --from before --to");
	process.stdout.write(run(path.resolve(o.get("--home") ?? os.homedir()), from, to));
	return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
