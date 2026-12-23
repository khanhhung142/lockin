#!/usr/bin/env node
/*
trace.ts - where the time of a grind feature went, from its records, so the dev workflow can be watched week by week.

    trace.ts feature <feature-dir>                     one summary line, then every part with its source
    trace.ts week [--project <dir>] [--days 7] [--telegram] [--now <ISO time>]   one row per feature with grind events in the window
    trace.ts alerts <feature-dir> [--telegram]         a run past 2x its estimate, or more tickets outside the spec than inside;
                                                       quick (no session logs, no pmset), for grind.sh status and live;
                                                       --telegram sends each kind once per run (stamped in the ledger's ALERTS)
    trace.ts schedule [--off]                          launchd lockin.workflow-trace: `week --telegram` Mondays 09:00
    trace.ts --selftest

Lead time runs from the request (REQUEST.md's first message, timed by the run's session holding it) to the ship: the
last final gate once `deploy` is recorded; until then the feature is open and ends at its last Event log line.
Every moment of the lead time gets one part, the first of these that holds:
  1. waiting on the host: asleep  pmset -g log, Sleep to Wake
  2. waiting on the user          15+ min with no agent activity in the run's sessions and their subagents, a user message ending it
  3. waiting on the host: idle    the same gap ended by anything else (load, a stuck call; no load history is kept)
  4. spec build                   a ticket with Origin `spec` (or none) from `set in-progress` to its next `set`
  5. rework: <kind>               any other ticket in progress: sync, polish, flaky, fix from gate <g>, user answer, follow-up
  6. gate <g>                     from the previous gate's last record (the first: the last ticket done before it) to its own
  7. shaping (spec.md's birth splits tactics from spec and tickets) before the run's start, orchestration after it
Test run time overlaps those parts: rechecks (a recheck.log header to its Event log line) and suites under
evidence/suite (a job log's start/end lines, else Playwright `passed (Xm)`, vitest `Duration`, the slowest go `ok`).
Caught per mechanism: the per-wave reports in the ledger (metrics.ts findings), spar/findings.md, and the tickets whose
Origin names a gate. The estimate is the spec ticket count x the project's median ticket wall time, since grind.sh
live prints its ETA and stores none. What the records cannot tell prints `unknown (<why>)`, never a guess.
TRACE_HOME (sessions, bindings, notify) and TRACE_PMSET (a pmset log file, or `none`) override the inputs in tests.
*/
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileLines, isDir } from "../../hooks/overrides.ts";
import { readSession, sessionFiles, sessionRoots } from "../replay/scripts/sessions.ts";
import { eventsOf, features, findings, homeOf, isRefusal, ledgerDir, spar, statusWord, tickets } from "./metrics.ts";

const M = 60e3, H = 60 * M;
const IDLE = 15 * M;
const GATES = ["static", "review", "coverage", "verify", "fixwave", "suite", "deploy", "journeys", "replay"];
const SHIPPED = new Set(["deploy", "journeys", "replay"]);
const LABEL = "lockin.workflow-trace";
const SELF = import.meta.filename;
const home = () => process.env.TRACE_HOME || os.homedir();

type At = { at: number | null; source: string };
type Ev = { at: number; cmd: string; t: string; code: string; err: string; sid: string };
type Span = { from: number; to: number; label: string; p: number };
type Row = { name: string; ms: number | null; source: string };
type Ticket = { n: string; name: string; status: string; origin: string; kind: string };
type Caught = { mech: string; bug: number; polish: number; source: string };
export type Trace = {
	feature: string; dir: string;
	request: At; spec: At; start: At; end: At & { shipped: boolean; gate: string };
	parts: Row[]; gates: Row[]; tests: Row[];
	tickets: Ticket[]; flaky: number; caught: Caught[];
	questions: string; estimate: { ms: number | null; source: string; short: string };
	unknown: string[];
	partial: string[]; // part prefixes whose time is a lower bound: their input misses part of the lead time
};

const p2 = (n: number) => String(n).padStart(2, "0");
/** Local wall time, as the user reads it. */
export const stamp = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };
export function dur(ms: number | null): string {
	if (ms === null) return "unknown";
	const m = Math.round(ms / M);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	return h < 48 ? `${h}h${p2(m % 60)}m` : `${Math.floor(h / 24)}d${p2(h % 24)}h`;
}
const lines = (f: string) => (fs.existsSync(f) ? fileLines(f) : []);
const read = (f: string) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const born = (f: string) => { try { const s = fs.statSync(f); return Math.min(s.birthtimeMs || Infinity, s.mtimeMs); } catch { return null; } };
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export function events(fd: string): Ev[] {
	return lines(eventsOf(fd)).map((l) => l.split("\t")).filter((r) => r.length >= 4 && Date.parse(r[0]))
		.map(([at, cmd, t, code, err = "", sid = ""]) => ({ at: Date.parse(at), cmd, t, code, err, sid })).sort((a, b) => a.at - b.at);
}

/** The Origin line of a ticket; "" when it has none. */
const originOf = (f: string) => {
	for (const l of lines(f)) { const m = /^\**Origin:\**\s*(.*)$/i.exec(l); if (m) return m[1].replaceAll("*", "").trim(); }
	return "";
};
export function kindOf(name: string, origin: string): string {
	if (!origin || /^spec\b/i.test(origin)) return "spec";
	if (/sync|remerge/i.test(name)) return "sync";
	if (/polish/i.test(name) || /^gate fixwave/i.test(origin)) return "polish";
	if (/flak/i.test(name)) return "flaky";
	const g = /^gate (\w+)/i.exec(origin);
	if (g) return `fix from gate ${g[1].toLowerCase()}`;
	return /^Q:/.test(origin) ? "user answer" : "follow-up";
}

// ---- host sleep (grind.sh live's rule: from the first "Entering Sleep" to the next full Wake, dark wakes inside)
const pmsetCache = new Map<string, { text: string; why: string }>(); // pmset -g log takes ~15 s: once per process
function pmsetLog(): { text: string; why: string } {
	const f = process.env.TRACE_PMSET ?? "";
	if (!pmsetCache.has(f)) {
		const r = f ? null : spawnSync("pmset", ["-g", "log"], { encoding: "utf8", maxBuffer: 1 << 30 });
		pmsetCache.set(f, f === "none" ? { text: "", why: "TRACE_PMSET=none" } : f ? { text: read(f), why: `no lines in ${f}` }
			: { text: r!.status === 0 ? r!.stdout : "", why: r!.error ? "pmset not found (not macOS)" : `pmset -g log exit ${r!.status}` });
	}
	return pmsetCache.get(f)!;
}
export function sleeps(text: string): { from: number | null; spans: [number, number][] } {
	const at = (l: string) => { const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d)/.exec(l); return m ? Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`) : NaN; };
	let first: number | null = null, open: number | null = null;
	const spans: [number, number][] = [];
	for (const l of text.split("\n")) {
		const t = at(l);
		if (Number.isNaN(t)) continue;
		first ??= t;
		const w = l.split(/\s+/);
		if (w[3] === "Sleep" && /Entering Sleep/.test(l)) open ??= t;
		else if (((w[3] === "Wake" && w[4] !== "Requests") || /to FullWake/.test(l)) && open !== null) { spans.push([open, t]); open = null; }
	}
	if (open !== null) spans.push([open, Date.now()]);
	return { from: first, spans };
}

// ---- agent activity in the run's sessions
type Sess = { points: number[]; spans: [number, number][]; users: { at: number; text: string }[] };
const sessCache = new Map<string, Sess>();
let filesCache: string[] | null = null;
function sessionData(file: string): Sess {
	let s = sessCache.get(file);
	if (s) return s;
	const r = readSession(file);
	const t = (x: string) => Date.parse(x) || 0;
	const points = [...r.calls.map((c) => t(c.at)), ...r.tools.map((x) => t(x.at)), ...[...r.results.values()].map((x) => t(x.at)), ...r.asks.map((a) => t(a.at))].filter(Boolean);
	const spans = r.tools.map((x) => [t(x.at), t(r.results.get(x.id)?.at ?? "")] as [number, number]).filter(([a, b]) => a && b > a);
	const users = r.asks.filter((a) => !a.sidechain && t(a.at)).map((a) => ({ at: t(a.at), text: a.text }));
	s = { points, spans, users };
	sessCache.set(file, s);
	return s;
}
/** The run's session ids: the Event log's, plus the sessions whose REQUEST.md binding names this dir. */
function sessionIds(fd: string, ev: Ev[]): string[] {
	const ids = new Set(ev.map((e) => e.sid).filter(Boolean));
	const dir = path.join(home(), ".agents/lockin/requests");
	for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
		try { if (fs.realpathSync(JSON.parse(read(path.join(dir, f))).dir) === fs.realpathSync(fd)) ids.add(f); } catch { /* a gone dir */ }
	}
	return [...ids];
}
type Activity = { clusters: [number, number][]; users: { at: number; text: string }[]; found: string[]; missing: string[] };
function activity(ids: string[]): Activity {
	filesCache ??= sessionRoots(home()).flatMap(sessionFiles);
	const found = new Set<string>(), main: string[] = [], sub: string[] = [];
	for (const f of filesCache) {
		const b = path.basename(f);
		const id = ids.find((x) => b === `${x}.jsonl` || b.endsWith(`_${x}.jsonl`));
		if (id && !f.includes("/subagents/")) { main.push(f); found.add(id); }
		else if (ids.some((x) => f.includes(`/subagents/${x}/`) || f.includes(`/${x}/subagents/`))) sub.push(f);
	}
	const spans: [number, number][] = [];
	const users: { at: number; text: string }[] = [];
	for (const f of [...main, ...sub]) {
		const s = sessionData(f);
		for (const p of s.points) spans.push([p, p]);
		spans.push(...s.spans);
		if (main.includes(f)) users.push(...s.users);
	}
	spans.sort((a, b) => a[0] - b[0]);
	const clusters: [number, number][] = [];
	for (const [a, b] of spans) {
		const last = clusters.at(-1);
		if (last && a - last[1] < IDLE) last[1] = Math.max(last[1], b);
		else clusters.push([a, b]);
	}
	return { clusters, users: users.sort((a, b) => a.at - b.at), found: [...found], missing: ids.filter((x) => !found.has(x)) };
}

// ---- tests
function recheckTime(fd: string, ev: Ev[]): Row {
	let ms = 0, runs = 0, lost = 0;
	const dir = path.join(fd, "evidence");
	for (const n of isDir(dir) ? fs.readdirSync(dir) : []) {
		const d = path.join(dir, n);
		if (!isDir(d)) continue;
		for (const f of fs.readdirSync(d).filter((x) => /^recheck.*\.log$/.test(x))) {
			for (const l of lines(path.join(d, f))) {
				const m = /^# recheck (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\b/.exec(l);
				if (!m) continue;
				const start = Date.parse(m[1]); // local time, as grind.sh writes it
				const end = ev.find((e) => /^recheck( --fresh)?$/.test(e.cmd) && e.t === n && e.at >= start - M && e.at - start <= 6 * H);
				if (end) { ms += Math.max(0, end.at - start); runs++; } else lost++;
			}
		}
	}
	return { name: "rechecks", ms, source: `${runs} runs, evidence/<NN>/recheck*.log header to its EVENTS.tsv recheck line` + (lost ? `; ${lost} runs unknown (no recheck line within 6 h)` : "") };
}
function suiteTime(fd: string): Row {
	const root = path.join(fd, "evidence", "suite");
	const files: string[] = [];
	const walk = (d: string) => { for (const e of isDir(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) (e.isDirectory() ? walk : (p: string) => p.endsWith(".log") && files.push(p))(path.join(d, e.name)); };
	walk(root);
	if (!files.length) return { name: "suites", ms: 0, source: "no evidence/suite/*.log" };
	const tod = (s: string) => { const [h, m, x] = s.split(":").map(Number); return ((h * 60 + m) * 60 + x) * 1000; };
	let ms = 0, steps = 0, logs = 0;
	const covered = new Set<string>();
	for (const f of files) {
		const open = new Map<string, number>();
		for (const l of lines(f)) {
			const s = /^=+ (?:(\d\d:\d\d:\d\d) START (\S+)|(\S+) start (\d\d:\d\d:\d\d))/.exec(l);
			const e = /^=+ (?:(\d\d:\d\d:\d\d) END (\S+)|(\S+) exit=\S+ end (\d\d:\d\d:\d\d))/.exec(l);
			if (s) open.set(s[2] ?? s[3], tod(s[1] ?? s[4]));
			else if (e && open.has(e[2] ?? e[3])) {
				const name = e[2] ?? e[3];
				ms += (tod(e[1] ?? e[4]) - open.get(name)! + 86400e3) % 86400e3; // past midnight
				steps++;
				covered.add(path.join(path.dirname(f), `suite-${name}.log`));
				open.delete(name);
			}
		}
	}
	for (const f of files) {
		if (covered.has(f)) continue;
		const text = read(f);
		const unit = { ms: 1, s: 1e3, m: M, h: H } as Record<string, number>;
		let t = 0;
		for (const m of text.matchAll(/\d+ passed \(([\d.]+)(ms|s|m|h)\)/g)) t += Number(m[1]) * unit[m[2]];
		for (const m of text.matchAll(/^\s*Duration\s+([\d.]+)s/gm)) t += Number(m[1]) * 1e3;
		const go = [...text.matchAll(/^(?:ok|FAIL)\s+\S+\s+([\d.]+)s$/gm)].map((m) => Number(m[1]) * 1e3);
		if (go.length) t += Math.max(...go);
		if (t) { ms += t; logs++; }
	}
	return { name: "suites", ms, source: `${steps} job steps (a job log's start/end lines, every step it ran)` + (logs ? ` + ${logs} logs (passed (Xm), Duration, slowest go ok: go packages overlap, so a lower bound)` : "") + " under evidence/suite" };
}

// ---- the trace
/** The request's time, never after the run's start: a REQUEST.md backfilled from a later session holds a later copy. */
function requestAt(fd: string, act: Activity, start: number | null): At {
	const before = (x: number) => start === null || x <= start;
	const doc = read(path.join(fd, "REQUEST.md"));
	const m = /^## [^\n]*message 1\b[^\n]*\n+((?:>[^\n]*\n?)+)/m.exec(doc);
	const first = m ? norm(m[1].split("\n").map((l) => l.replace(/^> ?/, "")).join("\n")).slice(0, 80) : "";
	const hit = first ? act.users.find((u) => before(u.at) && norm(u.text).startsWith(first)) : undefined;
	if (hit) return { at: hit.at, source: "REQUEST.md message 1, timed by the run's session holding it" };
	const files = ["REQUEST.md", "QUESTIONS.md", "READBACK-gate1.md", "SOLUTION.md", "spec.md"].map((f) => born(path.join(fd, f))).filter((x): x is number => x !== null && before(x));
	if (files.length) return { at: Math.min(...files), source: `earliest birth of REQUEST.md, QUESTIONS.md, READBACK-gate1.md, SOLUTION.md, spec.md (${first ? "message 1 is in none of the run's sessions before its start" : "no REQUEST.md message 1"})` };
	return { at: null, source: "unknown (no request message or shaping file older than the run's start; lead time counts from the run's start)" };
}

/** The final time of each gate recorded: the Event log's last success, else GATES.tsv (local time). */
function gateTimes(fd: string, ev: Ev[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const e of ev) if (/^gate( skip)?$/.test(e.cmd) && e.code === "0" && GATES.includes(e.t)) out.set(e.t, e.at);
	for (const l of lines(path.join(ledgerDir(fd), "GATES.tsv"))) {
		const [g, , at] = l.split("\t");
		if (GATES.includes(g) && !out.has(g) && Date.parse(at)) out.set(g, Date.parse(at));
	}
	return out;
}

/** Median wall time of a done ticket (first set in-progress to last set done) over every feature of the project. */
function projectMedian(fd: string): { ms: number | null; source: string } {
	const project = homeOf(fd); // the project folder; a feature dir inside a worktree maps to the main checkout
	const fds = features(project);
	if (!fds.some((f) => fs.realpathSync(f) === fs.realpathSync(fd))) fds.push(fd);
	const walls: number[] = [];
	let n = 0;
	for (const f of fds) {
		const start = new Map<string, number>(), done = new Map<string, number>();
		for (const e of events(f)) {
			if (e.code !== "0" || !/^\d+$/.test(e.t)) continue;
			if (e.cmd === "set in-progress" && !start.has(e.t)) start.set(e.t, e.at);
			if (/^set .*done/.test(e.cmd)) done.set(e.t, e.at);
		}
		let any = false;
		for (const [t, at] of done) if (start.has(t) && start.get(t)! <= at) { walls.push(at - start.get(t)!); any = true; }
		if (any) n++;
	}
	const ms = median(walls);
	return { ms, source: ms === null ? "unknown (no done ticket in the project's Event logs)" : `median of ${walls.length} done tickets in ${n} features of ${path.basename(project)} (EVENTS.tsv first set in-progress to last set done)` };
}

/** quick: no session logs and no pmset (seconds saved for grind.sh status and live): no parts, the request from file times. */
export function trace(fd0: string, quick = false): Trace {
	const fd = fs.realpathSync(fd0);
	const ev = events(fd);
	const unknown: string[] = [], partial: string[] = [];
	const ids = sessionIds(fd, ev);
	const act: Activity = quick ? { clusters: [], users: [], found: [], missing: [] } : activity(ids);
	if (act.missing.length) unknown.push(`activity of sessions ${act.missing.join(", ")} (named in EVENTS.tsv or a binding, no session file found)`);
	const runLine = lines(path.join(ledgerDir(fd), "RUN")).find((l) => l.startsWith("started\t"));
	const firstIn = ev.find((e) => e.cmd === "set in-progress" && e.code === "0");
	const start: At = runLine ? { at: Date.parse(runLine.split("\t")[1]), source: "RUN started" }
		: firstIn ? { at: firstIn.at, source: "EVENTS.tsv first set in-progress (no RUN file)" } : { at: null, source: "unknown (no RUN file, no set in-progress)" };
	const request = requestAt(fd, act, start.at);
	const gt = gateTimes(fd, ev);
	const shipped = [...SHIPPED].some((g) => gt.has(g));
	const lastGate = [...gt].sort((a, b) => a[1] - b[1]).at(-1);
	const end = shipped && lastGate ? { at: lastGate[1], source: `gate ${lastGate[0]} (the last gate recorded)`, shipped, gate: lastGate[0] }
		: { at: ev.at(-1)?.at ?? null, source: `open: last EVENTS.tsv line${lastGate ? `, last gate ${lastGate[0]}` : ", no gate yet"}`, shipped, gate: lastGate?.[0] ?? "" };
	const specBorn = born(path.join(fd, "spec.md"));
	const spec: At = specBorn !== null && request.at !== null && start.at !== null && specBorn > request.at && specBorn < start.at
		? { at: specBorn, source: "spec.md birth time (its mtime when earlier)" }
		: { at: null, source: specBorn === null ? "unknown (no spec.md)" : "unknown (spec.md born outside request..run start: rewritten later)" };

	// a ticket with no Origin that RUN does not list was filed mid-run before grind asked for one: outside the spec
	const planned = lines(path.join(ledgerDir(fd), "RUN")).find((l) => l.startsWith("tickets\t"))?.split("\t")[1].split(" ");
	const tk: Ticket[] = tickets(fd).map((f) => {
		const name = path.basename(f, ".md"), origin = originOf(f), n = name.split("-")[0];
		return { n, name, status: statusWord(f), origin, kind: !origin && planned && !planned.includes(n) ? "no Origin (filed mid-run)" : kindOf(name, origin) };
	});
	if (!planned) unknown.push("which tickets were planned (no RUN file): a ticket without an Origin line counts in the spec");
	const kind = new Map(tk.map((t) => [t.n, t.kind]));

	const parts: Row[] = [], gates: Row[] = [];
	const w0 = request.at ?? start.at, w1 = end.at;
	if (quick) unknown.push("the parts (quick trace: no session logs, no pmset)");
	else if (w0 !== null && w1 !== null && w1 > w0) {
		const spans: Span[] = [];
		const add = (from: number, to: number, label: string, p: number) => { const a = Math.max(from, w0), b = Math.min(to, w1); if (b > a) spans.push({ from: a, to: b, label, p }); };
		const s0 = start.at ?? w1;
		if (spec.at !== null) { add(w0, spec.at, "shaping: tactics", 6); add(spec.at, s0, "shaping: spec and tickets", 6); }
		else add(w0, s0, "shaping", 6);
		add(s0, w1, "orchestration", 6);
		// tickets in progress
		const open = new Map<string, number>();
		for (const e of ev) {
			if (e.code !== "0" || !/^\d+$/.test(e.t) || !e.cmd.startsWith("set ")) continue;
			if (e.cmd === "set in-progress") { if (!open.has(e.t)) open.set(e.t, e.at); continue; }
			if (open.has(e.t)) {
				const k = kind.get(e.t) ?? "follow-up";
				add(open.get(e.t)!, e.at, k === "spec" ? "spec build" : `rework: ${k}`, k === "spec" ? 3 : 4);
				open.delete(e.t);
			}
		}
		for (const [t, at] of open) { const k = kind.get(t) ?? "follow-up"; add(at, w1, k === "spec" ? "spec build" : `rework: ${k}`, k === "spec" ? 3 : 4); }
		// gates
		const order = GATES.filter((g) => gt.has(g));
		if (order.length) {
			const firstGate = Math.min(...order.map((g) => gt.get(g)!));
			let prev = Math.max(s0, ...ev.filter((e) => /^set .*done/.test(e.cmd) && e.code === "0" && e.at <= firstGate).map((e) => e.at));
			for (const g of order) { add(prev, gt.get(g)!, `gate ${g}`, 5); prev = Math.max(prev, gt.get(g)!); }
		}
		// idle gaps, inside the sessions' cover only
		const cl = act.clusters;
		for (let i = 1; i < cl.length; i++) {
			const [a, b] = [cl[i - 1][1], cl[i][0]];
			const byUser = act.users.some((u) => Math.abs(u.at - b) < 2000);
			add(a, b, byUser ? "waiting on the user" : "waiting on the host: idle", byUser ? 1 : 2);
		}
		if (!cl.length || cl[0][0] > w0 + IDLE) partial.push("waiting on the user", "waiting on the host");
		if (!cl.length) unknown.push("agent activity (no session of the run found): no idle time is split out");
		else if (cl[0][0] > w0 + IDLE) unknown.push(`agent activity before ${stamp(cl[0][0])} (the run's first session line); that time counts as ${spec.at !== null && cl[0][0] > spec.at ? "shaping" : "its phase"}`);
		// host sleep
		const pm = pmsetLog(), sl = sleeps(pm.text);
		for (const [a, b] of sl.spans) add(a, b, "waiting on the host: asleep", 0);
		if (sl.from === null || sl.from > w0) partial.push("waiting on the host");
		if (sl.from === null) unknown.push(`host sleep (${pm.why}): asleep time counts in the parts it fell in`);
		else if (sl.from > w0) unknown.push(`host sleep before ${stamp(sl.from)} (where pmset -g log starts)`);
		unknown.push("host load: not recorded over time; an idle gap no user message ended counts as waiting on the host: idle");
		const others = features(homeOf(fd)).filter((f) => fs.realpathSync(f) !== fd && events(f).some((e) => ids.includes(e.sid) && e.at >= w0 && e.at <= w1));
		if (others.length) unknown.push(`which feature the run's sessions worked on: they also ran ${others.map((f) => path.basename(f)).join(", ")}, so time this feature had no ticket in progress counts in the gate or orchestration part it fell in, even while the session worked on another`);

		// one part per moment: the lowest p covering it
		const cuts = [...new Set([w0, w1, ...spans.flatMap((s) => [s.from, s.to])])].sort((a, b) => a - b);
		const sum = new Map<string, number>();
		for (let i = 1; i < cuts.length; i++) {
			const [a, b] = [cuts[i - 1], cuts[i]];
			let best: Span | null = null;
			for (const s of spans) if (s.from <= a && s.to >= b && (!best || s.p < best.p)) best = s;
			if (best) sum.set(best.label, (sum.get(best.label) ?? 0) + b - a);
		}
		const src = (l: string) =>
			l === "waiting on the host: asleep" ? "pmset -g log, Sleep to Wake"
			: l === "waiting on the user" ? `15+ min with no agent activity in ${act.found.length} session${act.found.length === 1 ? "" : "s"} and their subagents, ended by a user message`
			: l === "waiting on the host: idle" ? "15+ min with no agent activity, ended by no user message"
			: l === "spec build" ? "EVENTS.tsv set in-progress to next set, tickets with Origin spec or none"
			: l.startsWith("rework") ? "EVENTS.tsv set in-progress to next set, tickets with another Origin"
			: l.startsWith("gate ") ? "EVENTS.tsv gate lines (GATES.tsv when missing): previous gate's last record to this one's"
			: l === "shaping: tactics" ? `request (${request.source}) to spec.md birth`
			: l === "shaping: spec and tickets" ? "spec.md birth to RUN started"
			: l === "shaping" ? `request (${request.source}) to RUN started`
			: "after RUN started, no ticket, gate or wait: merges, rechecks, wave checks, the orchestrator's turns";
		const ORDER = ["shaping: tactics", "shaping", "spec build", "rework", "gate", "orchestration", "waiting on the user", "waiting on the host"];
		const rank = (l: string) => ORDER.findIndex((o) => l.startsWith(o));
		const gi = (l: string) => GATES.indexOf(l.slice(5));
		for (const [l, ms] of [...sum].sort((x, y) => rank(x[0]) - rank(y[0]) || gi(x[0]) - gi(y[0]) || (x[0] < y[0] ? -1 : 1))) {
			if (ms < M / 2) continue; // prints as 0m
			if (l.startsWith("gate ")) gates.push({ name: l, ms, source: src(l) });
			parts.push({ name: l, ms, source: src(l) });
		}
		for (const g of GATES.filter((g) => gt.has(g))) if (!gates.some((r) => r.name === `gate ${g}`)) gates.push({ name: `gate ${g}`, ms: 0, source: "every minute of its span went to a part above it" });
		gates.sort((a, b) => GATES.indexOf(a.name.slice(5)) - GATES.indexOf(b.name.slice(5)));
	} else unknown.push(`lead time (${request.at === null ? request.source : end.source})`);

	// caught per mechanism
	const caught: Caught[] = [];
	const ledger = ledgerDir(fd);
	const reports = (fs.existsSync(ledger) ? fs.readdirSync(ledger) : []).filter((f) => f.endsWith(".md")).map((f) => path.join(ledger, f)).filter((f) => (read(f).match(/\n/g) ?? []).length > 5);
	const wf = reports.flatMap((r) => findings(r));
	caught.push({ mech: "wave check", bug: wf.filter((x) => x === "bug").length, polish: wf.filter((x) => x === "polish").length, source: `${reports.length} per-wave reports in the run's ledger` }); // never the hidden review's name: this output may reach RETRO.md
	const byOrigin = (g: string, mech: string) => {
		const ts = tk.filter((t) => new RegExp(`^gate ${g}\\b`, "i").test(t.origin));
		caught.push({ mech, bug: ts.filter((t) => t.kind !== "polish").length, polish: ts.filter((t) => t.kind === "polish").length, source: `tickets with Origin gate ${g}` });
	};
	byOrigin("review", "final review");
	caught.push({ mech: "spar", bug: spar(path.join(fd, "spar", "findings.md")), polish: 0, source: "spar/findings.md, verified findings (some also filed as final review tickets)" });
	byOrigin("coverage", "coverage");
	byOrigin("verify", "verify");
	byOrigin("suite", "suite");
	byOrigin("journeys", "journeys");
	const bench = tk.filter((t) => /bench/i.test(t.name));
	caught.push({ mech: "bench", bug: bench.length, polish: 0, source: "tickets named *bench*" });
	caught.push({ mech: "stale gate", bug: ev.filter((e) => isRefusal(e.cmd, e.code, e.err) && /still asserting text/.test(e.err)).length, polish: 0, source: "EVENTS.tsv refusals: a test still asserting removed text" });
	byOrigin("fixwave", "polish pass");

	// questions: grind.sh ask to the user's next message in the run's sessions
	const asked = ev.filter((e) => e.cmd === "ask" && e.code === "0");
	const waits = asked.map((e) => act.users.find((u) => u.at >= e.at)).map((u, i) => (u ? u.at - asked[i].at : null));
	const known = waits.filter((x): x is number => x !== null);
	const questions = asked.length
		? `${asked.length} sent by grind.sh ask; answered after median ${dur(median(known))}, longest ${dur(known.length ? Math.max(...known) : null)} (ask to the user's next message)` + (known.length < asked.length ? `; ${asked.length - known.length} unknown (no later user message)` : "")
		: "none sent by grind.sh ask (questions asked in chat show only as waiting on the user)";

	const med = projectMedian(fd);
	const nSpec = tk.filter((t) => t.kind === "spec").length;
	const estimate = med.ms === null || !nSpec ? { ms: null, source: med.ms === null ? med.source : "unknown (no spec ticket)", short: "" }
		: { ms: nSpec * med.ms, source: `${nSpec} spec tickets x ${dur(med.ms)}, the ${med.source}`, short: `${nSpec} spec tickets x ${dur(med.ms)}, the project's median ticket` };
	return {
		feature: path.basename(fd), dir: fd, request, spec, start, end, parts, gates, partial: [...new Set(partial)],
		tests: [recheckTime(fd, ev), suiteTime(fd)], tickets: tk,
		flaky: lines(path.join(fd, "FLAKY.md")).filter((l) => /^(- |[0-9]+\. )/.test(l)).length,
		caught, questions, estimate, unknown,
	};
}

// ---- the alert (answer 11): pure over a trace
/** Messages for an open run past 2x its estimate, or with more tickets outside the spec than inside; [] otherwise. */
export function alerts(t: Trace, now = Date.now()): string[] {
	if (t.end.shipped) return [];
	const out: string[] = [];
	const ask = "Lock scope (new findings go to needs-triage or the after-MR list), or go on?";
	if (t.start.at !== null && t.estimate.ms !== null && now - t.start.at > 2 * t.estimate.ms)
		out.push(`${t.feature}: the run is at ${dur(now - t.start.at)}, past 2x its estimate of ${dur(t.estimate.ms)} (${t.estimate.short}). ${ask}`);
	const inside = t.tickets.filter((x) => x.kind === "spec").length, outside = t.tickets.length - inside;
	if (outside > inside) out.push(`${t.feature}: ${outside} tickets outside the spec against ${inside} inside (${kinds(t)}). ${ask}`);
	return out;
}
const kinds = (t: Trace) => {
	const c = new Map<string, number>();
	for (const x of t.tickets) if (x.kind !== "spec") c.set(x.kind, (c.get(x.kind) ?? 0) + 1);
	return [...c].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");
};

// ---- output
const group = (t: Trace, prefix: string) => t.parts.filter((p) => p.name.startsWith(prefix)).reduce((s, p) => s + (p.ms ?? 0), 0);
/** A part's time, ">=" when its input misses part of the lead time (unknown says why). */
const gdur = (t: Trace, prefix: string) => (t.partial.some((p) => p.startsWith(prefix) || prefix.startsWith(p)) ? ">=" : "") + dur(group(t, prefix));
const lead = (t: Trace) => (t.request.at ?? t.start.at) !== null && t.end.at !== null ? t.end.at! - (t.request.at ?? t.start.at)! : null;

export function summary(t: Trace): string {
	const inside = t.tickets.filter((x) => x.kind === "spec").length;
	const tests = t.tests.reduce((s, r) => s + (r.ms ?? 0), 0);
	const head = `${t.feature}: lead ${dur(lead(t))} (${t.end.shipped ? `shipped at gate ${t.end.gate}` : "open"}, ${t.end.at ? stamp(t.end.at) : "unknown"})`;
	if (!t.parts.length) return `${head}; parts unknown`;
	return `${head}: shaping ${gdur(t, "shaping")}, spec build ${gdur(t, "spec build")}, rework ${gdur(t, "rework")}, ` +
		`gates ${gdur(t, "gate ")}, orchestration ${gdur(t, "orchestration")}, waiting on the user ${gdur(t, "waiting on the user")}, ` +
		`on the host ${gdur(t, "waiting on the host")}; tests ${dur(tests)}; ${t.tickets.length - inside} of ${t.tickets.length} tickets outside the spec`;
}

const table = (head: string[], rows: string[][], right: number[] = []) => {
	const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
	const fmt = (r: string[]) => r.map((c, i) => (i === r.length - 1 ? c : right.includes(i) ? c.padStart(w[i]) : c.padEnd(w[i]))).join("  ").trimEnd();
	return [fmt(head), ...rows.map(fmt)].join("\n");
};

export function report(t: Trace): string {
	const L = lead(t);
	const pct = (ms: number | null) => (ms === null || !L ? "" : `${Math.round((100 * ms) / L)}%`);
	const out = [summary(t), ""];
	out.push(`request ${t.request.at ? stamp(t.request.at) : "unknown"} (${t.request.source}); spec ${t.spec.at ? stamp(t.spec.at) : t.spec.source}; run start ${t.start.at ? stamp(t.start.at) : "unknown"} (${t.start.source}); end ${t.end.at ? stamp(t.end.at) : "unknown"} (${t.end.source})`, "");
	if (t.parts.length) out.push(table(["part", "time", "share", "source"], [...t.parts.map((p) => [p.name, (t.partial.some((x) => p.name.startsWith(x)) ? ">=" : "") + dur(p.ms), pct(p.ms), p.source]), ["lead time", dur(L), "100%", "request to end"]], [1, 2]), "");
	if (t.gates.length) out.push(table(["gate", "time", "source"], t.gates.map((g) => [g.name.slice(5), dur(g.ms), g.source]), [1]), "");
	out.push("tests (overlap the parts above)", table(["kind", "time", "source"], t.tests.map((r) => [r.name, dur(r.ms), r.source]), [1]), "");
	const inside = t.tickets.filter((x) => x.kind === "spec").length;
	out.push(`tickets: ${inside} in the spec, ${t.tickets.length - inside} outside (${t.tickets.length ? Math.round((100 * (t.tickets.length - inside)) / t.tickets.length) : 0}%): ${kinds(t) || "none"}; source issues/*.md **Origin:** lines (none or spec: in the spec) and names (sync, remerge, polish, flaky)`);
	out.push(`flaky: ${t.flaky} FLAKY.md entries`, "");
	out.push(table(["caught by", "bug", "polish", "source"], t.caught.map((c) => [c.mech, String(c.bug), String(c.polish), c.source]), [1, 2]), "");
	out.push(`questions: ${t.questions}`);
	out.push(`estimate: ${dur(t.estimate.ms)} (${t.estimate.source})`);
	for (const a of alerts(t)) out.push(`ALERT ${a}`);
	out.push(...t.unknown.map((u) => `unknown: ${u}`));
	return out.join("\n");
}

/** Feature dirs of every project an Event log names (GRIND_EVENT_LOGS, ~/.agents/lockin/event-logs.txt), metrics --all's discovery. */
function projects(): string[] {
	const reg = process.env.GRIND_EVENT_LOGS || path.join(home(), ".agents/lockin/event-logs.txt");
	const out = new Set<string>();
	for (const l of lines(reg)) {
		const i = l.indexOf("/.scratch/.wave-review/");
		if (i > 0 && isDir(l.slice(0, i)) && !l.startsWith(os.tmpdir()) && !/^\/(private\/)?(tmp|var\/folders)\//.test(l)) out.add(fs.realpathSync(l.slice(0, i)));
	}
	return [...out].sort();
}

export function week(projs: string[], days: number, now: number): { text: string; alerts: string[] } {
	const from = now - days * 86400e3;
	const rows: string[][] = [], al: string[] = [];
	let n = 0;
	for (const p of projs) {
		for (const fd of features(p)) {
			const ev = events(fd);
			if (!ev.some((e) => e.at >= from && e.at <= now)) continue;
			const t = trace(fd);
			n++;
			const inside = t.tickets.filter((x) => x.kind === "spec").length;
			rows.push([`${path.basename(p)}/${t.feature}`, t.end.shipped ? `shipped ${stamp(t.end.at!).slice(5, 10)}` : "open", dur(lead(t)),
				...["shaping", "spec build", "rework", "gate ", "orchestration", "waiting on the user", "waiting on the host"].map((g) => (t.parts.length ? gdur(t, g) : "unknown")),
				dur(t.tests.reduce((s, r) => s + (r.ms ?? 0), 0)), `${t.tickets.length - inside}/${inside}`,
				`${t.caught.reduce((s, c) => s + c.bug, 0)}/${t.caught.reduce((s, c) => s + c.polish, 0)}`]);
			al.push(...alerts(t, now));
		}
	}
	if (!n) return { text: `workflow trace, last ${days} days: no feature with grind events`, alerts: [] };
	const head = ["feature", "state", "lead", "shaping", "spec", "rework", "gates", "orch", "user", "host", "tests", "out/in", "bug/polish"];
	return {
		text: [`workflow trace, last ${days} days to ${stamp(now)}: ${n} features with grind events`, table(head, rows, [2, 3, 4, 5, 6, 7, 8, 9, 10]),
			"user/host: waiting on the user / on the host; tests overlap the other parts; out/in: tickets outside/inside the spec; sources: trace.ts feature <dir>",
			...al.map((a) => `ALERT ${a}`)].join("\n"),
		alerts: al,
	};
}

function say(text: string): boolean {
	const ts = path.join(home(), ".agents/hooks/notify.ts");
	if (!fs.existsSync(ts)) { console.error("trace: no ~/.agents/hooks/notify.ts; printed only"); return false; }
	return spawnSync(process.execPath, [ts, "say", "trace"], { input: text, stdio: ["pipe", "inherit", "inherit"] }).status === 0;
}

/** Sends each alert kind once per run; the stamps live in the ledger's ALERTS, outside the feature dir. */
function sendAlerts(t: Trace, msgs: string[]) {
	const f = path.join(ledgerDir(t.dir), "ALERTS");
	const sent = new Set(lines(f).map((l) => l.split("\t")[0]));
	for (const m of msgs) {
		const k = /past 2x/.test(m) ? "estimate" : "scope";
		if (sent.has(k) || !say(m)) continue;
		fs.appendFileSync(f, `${k}\t${new Date().toISOString()}\n`);
	}
}

function plist(args: string[], log: string): string {
	const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${LABEL}</string>
	<key>ProgramArguments</key><array>${args.map((a) => `<string>${esc(a)}</string>`).join("")}</array>
	<key>StartCalendarInterval</key><dict><key>Weekday</key><integer>1</integer><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
	<key>EnvironmentVariables</key><dict><key>HOME</key><string>${esc(os.homedir())}</string><key>PATH</key><string>${esc(process.env.PATH ?? "/usr/bin:/bin")}</string></dict>
	<key>StandardOutPath</key><string>${esc(log)}</string>
	<key>StandardErrorPath</key><string>${esc(log)}</string>
</dict>
</plist>
`;
}

function schedule(on: boolean) {
	const gui = `gui/${process.getuid!()}`, file = path.join(os.homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
	const log = path.join(os.homedir(), ".agents/lockin/maintain/workflow-trace.log");
	spawnSync("launchctl", ["bootout", gui, file], { stdio: "ignore" });
	if (!on) { fs.rmSync(file, { force: true }); return console.log(`removed ${LABEL}`); }
	fs.mkdirSync(path.dirname(log), { recursive: true });
	fs.writeFileSync(file, plist([process.execPath, SELF, "week", "--telegram"], log));
	if (spawnSync("launchctl", ["bootstrap", gui, file], { stdio: "inherit" }).status !== 0) throw new Error(`launchctl bootstrap ${file} failed`);
	console.log(`scheduled ${LABEL}: week --telegram, Mondays 09:00 (a missed run fires on wake); log ${log}`);
}

// ---- selftest: a synthetic feature whose every part is known
function selftest(): number {
	const t0 = Date.parse("2026-01-05T00:00:00Z"), at = (h: number) => t0 + h * H, iso = (h: number) => new Date(at(h)).toISOString();
	const local = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`; };
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trace-")));
	const proj = path.join(tmp, "proj"), fd = path.join(proj, ".scratch", "feat"), led = path.join(proj, ".scratch", ".wave-review", "feat"), hm = path.join(tmp, "home");
	const put = (f: string, s: string) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
	put(path.join(fd, "REQUEST.md"), "# Request\n\n## 2026-01-05, message 1\n\n> build the export\n> page, please\n");
	put(path.join(fd, "spec.md"), "# spec\n");
	fs.utimesSync(path.join(fd, "spec.md"), new Date(at(2)), new Date(at(2)));
	const tickets: [string, string, string][] = [["01-a", "", "done"], ["02-b", "spec", "done"], ["03-sync-v2", "T:feat#00", "done"],
		["04-polish-console", "gate fixwave", "done"], ["05-fix-range", "gate review", "done"], ["06-flaky-401", "gate suite", "needs-triage"], ["07-late", "", "needs-triage"]]; // 07: no Origin, not in RUN
	for (const [n, o, s] of tickets) put(path.join(fd, "issues", `${n}.md`), `# ${n}\n\n**Status:** ${s}\n${o ? `**Origin:** ${o}\n` : ""}`);
	put(path.join(fd, "FLAKY.md"), "# Flaky\n- one\n");
	put(path.join(fd, "spar", "findings.md"), "## Verified\n1. a\n## Dropped\n2. b\n");
	put(path.join(fd, "evidence", "01", "recheck.log"), `# recheck ${local(at(3) + 50 * M)} feature/feat@abc in /w tests.sh=1\n$ go test ./x\nok  \tx\t(cached)\nrecheck: pass\n`);
	put(path.join(fd, "evidence", "suite", "suites.log"), "== server start 10:00:00\n== server exit=0 end 11:30:00\n== e2e start 23:50:00\n== e2e exit=0 end 00:10:00\n");
	put(path.join(fd, "evidence", "suite", "suite-server.log"), "ok  \tx\t5000.0s\n");
	put(path.join(fd, "evidence", "suite", "extra-e2e.log"), "  12 passed (2.5m)\n");
	put(path.join(led, "RUN"), `started\t${iso(3)}\ntickets\t01 02\n`);
	put(path.join(led, "wave-1.md"), "# Wave 1\n\n## Findings\n### 1. bug: crash\n### 2. polish: gap\n### 3. polish: words\n\n");
	const E = (h: number, cmd: string, t: string, code = "0", err = "") => [iso(h), cmd, t, code, err, "s1"].join("\t");
	put(path.join(led, "EVENTS.tsv"), [
		E(3, "set in-progress", "01"), E(3, "set in-progress", "02"), E(4, "recheck", "01"), E(4, "set done", "01"),
		E(4.5, "recheck", "02", "1", "recheck: refused, a test still asserting text this ticket removed is not in its targeted set"),
		E(5, "set done", "02"), E(6, "gate", "review"), E(6 + 1 / 6, "gate", "coverage"), E(7, "gate", "verify"),
		E(7, "set in-progress", "05"), E(8, "set done", "05"), E(8, "set in-progress", "03"), E(9, "set done", "03"),
		E(9, "set in-progress", "04"), E(10, "set done", "04"), E(10, "gate", "fixwave"), E(11, "ask", "1"),
		E(14, "gate", "suite"), E(15, "gate", "deploy"),
	].join("\n") + "\n");
	put(path.join(led, "GATES.tsv"), "review\tx\t2025-01-01T00:00\n"); // the Event log wins over GATES.tsv
	// sessions: the orchestrator s1 and its implementer; busy() writes an assistant reply every 5 min
	const msg = (h: number, role: string, text: string) => ({ type: "message", timestamp: iso(h), message: { role, content: [{ type: "text", text }], ...(role === "assistant" ? { usage: { input: 1, output: 1 } } : {}) } });
	const busy = (a: number, b: number) => { const r = []; for (let h = a; h <= b + 1e-9; h += 1 / 12) r.push(msg(h, "assistant", "working")); return r; };
	const tool = (h0: number, h1: number) => [
		{ type: "message", timestamp: iso(h0), message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "make test" } }], usage: { input: 1, output: 1 } } },
		{ type: "message", timestamp: iso(h1), message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "ok" }] } }];
	const jl = (f: string, rows: unknown[]) => put(f, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
	jl(path.join(hm, ".pi/agent/sessions/--proj--/2026-01-05T00-00-00-000Z_s1.jsonl"), [
		{ type: "session", id: "s1", timestamp: iso(0), cwd: proj },
		msg(0, "user", "build the export page, please"), ...busy(0, 1), // 1h-2h idle, ended by the user: waiting on the user
		msg(2, "user", "ok, go"), ...busy(2, 3.25), ...busy(4.75, 11), // 3.25h-4.75h: only the implementer works
		msg(12, "user", "yes"), ...busy(12, 12.5), // 11h-12h idle after the ask; 12.5h-13.5h asleep
		...tool(13.5, 14), ...busy(14.5, 15), // a 30 min tool call is activity; 14h-14.5h idle, ended by no user: the host
	]);
	jl(path.join(hm, ".pi/agent/sessions/subagents/s1/2026-01-05T03-00-00-000Z_implementer-x.jsonl"), [msg(3, "user", "brief"), ...busy(3, 5)]);
	put(path.join(tmp, "pmset.log"), "2026-01-04 00:00:00 +0000 Wake               \tWake from Deep Idle\n" +
		"2026-01-05 12:30:00 +0000 Sleep               \tEntering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using AC\n" +
		"2026-01-05 12:40:00 +0000 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to RTC/Maintenance Using AC\n" +
		"2026-01-05 12:50:00 +0000 Wake Requests       \t[process=dasd request=SleepService]\n" +
		"2026-01-05 13:30:00 +0000 Wake                \tWake from Deep Idle [CDNP] : due to UserActivity Using AC\n");
	process.env.TRACE_HOME = hm;
	process.env.TRACE_PMSET = path.join(tmp, "pmset.log");
	const bad: string[] = [];
	const check = (what: string, ok: boolean, got: unknown) => { if (!ok) bad.push(`${what}: ${typeof got === "string" ? got : JSON.stringify(got)}`); };
	try {
		const t = trace(fd);
		const part = (n: string) => t.parts.find((p) => p.name === n)?.ms ?? 0;
		const hours = (n: string) => Math.round((part(n) / H) * 100) / 100;
		check("request timed by its session message", t.request.at === at(0) && /session/.test(t.request.source), t.request);
		check("spec split by spec.md's time", t.spec.at === at(2), t.spec);
		check("shipped at the last gate", t.end.shipped && t.end.at === at(15) && t.end.gate === "deploy", t.end);
		const want: Record<string, number> = {
			"shaping: tactics": 1, "waiting on the user": 2, "shaping: spec and tickets": 1, "spec build": 2, "gate review": 1,
			"gate coverage": 1 / 6, "gate verify": 5 / 6, "rework: fix from gate review": 1, "rework: sync": 1, "rework: polish": 1,
			"gate suite": 2, "waiting on the host: asleep": 1, "waiting on the host: idle": 0.5, "gate deploy": 0.5,
		};
		for (const [n, h] of Object.entries(want)) check(`part ${n}`, Math.abs(hours(n) - h) < 0.01, `${hours(n)} h, want ${h}`);
		check("the parts sum to the lead time", t.parts.reduce((s, p) => s + p.ms!, 0) === 15 * H, t.parts);
		check("no orchestration time left over", part("orchestration") === 0, part("orchestration"));
		check("a gate fully covered by rework shows 0", t.gates.find((g) => g.name === "gate fixwave")?.ms === 0, t.gates);
		check("recheck time: header to its Event log line", t.tests[0].ms === 10 * M && /1 runs/.test(t.tests[0].source), t.tests[0]);
		check("suite time: job steps past midnight, the covered step log skipped, Playwright added", t.tests[1].ms === 110 * M + 2.5 * M, t.tests[1]);
		check("tickets: 2 in the spec, 5 outside by kind", t.tickets.filter((x) => x.kind === "spec").length === 2 && kinds(t).split(", ").sort().join() === "fix from gate review 1,flaky 1,no Origin (filed mid-run) 1,polish 1,sync 1", kinds(t));
		const late = requestAt(fd, { clusters: [], users: [{ at: at(5), text: "build the export page, please" }], found: [], missing: [] }, at(3));
		check("a request message later than the run's start is a backfilled copy: shaping files' birth instead", late.at === at(2) && /earliest birth/.test(late.source), late);
		const c = Object.fromEntries(t.caught.map((x) => [x.mech, `${x.bug}/${x.polish}`]));
		check("caught per mechanism", c["wave check"] === "1/2" && c["final review"] === "1/0" && c.spar === "1/0" && c["stale gate"] === "1/0" && c["polish pass"] === "0/1" && c.suite === "1/0", c);
		check("questions answered by the next user message", /1 sent by grind.sh ask; answered after median 1h00m/.test(t.questions), t.questions);
		check("estimate: spec tickets x median ticket time", t.estimate.ms === 2 * H, t.estimate);
		check("no alert once shipped", alerts(t).length === 0, alerts(t));
		const open = { ...t, end: { ...t.end, shipped: false } };
		const a = alerts(open, at(10));
		check("alerts on an open run: past 2x, more outside than inside", a.length === 2 && /past 2x its estimate of 2h00m/.test(a[0]) && /5 tickets outside the spec against 2 inside/.test(a[1]), a);
		const q = trace(fd, true);
		check("the quick trace (no sessions, no pmset) has what alerts need", !q.parts.length && q.estimate.ms === t.estimate.ms && alerts({ ...q, end: { ...q.end, shipped: false } }, at(10)).join() === a.join(), alerts(q, at(10)));
		check("not past 2x at 2x", alerts(open, at(7)).filter((x) => /past 2x/.test(x)).length === 0, alerts(open, at(7)));
		const r = report(t);
		check("the report never names the hidden review", !/wave[- ]?review/i.test(r), r);
		check("summary line", r.startsWith("feat: lead 15h00m (shipped at gate deploy") && /5 of 7 tickets outside the spec$/m.test(r.split("\n")[0]), r.split("\n")[0]);
		const w = week([proj], 7, at(20));
		check("week: one row per feature with events in the window", /1 features with grind events/.test(w.text) && /proj\/feat\s+shipped \d\d-\d\d\s+15h00m/.test(w.text), w.text);
		check("week: nothing in a window without events", /no feature/.test(week([proj], 7, at(24 * 30)).text), "");
		check("sleeps: dark wakes and wake requests stay inside", JSON.stringify(sleeps(read(process.env.TRACE_PMSET!)).spans) === JSON.stringify([[at(12.5), at(13.5)]]), sleeps(read(process.env.TRACE_PMSET!)));
		process.env.TRACE_PMSET = "none";
		const blind = trace(fd);
		check("without a sleep log the host part is a lower bound, and says why", /on the host >=1h30m;/.test(summary(blind)) && blind.unknown.some((u) => /host sleep \(TRACE_PMSET=none\)/.test(u)), summary(blind));
		const pl = path.join(tmp, "x.plist");
		fs.writeFileSync(pl, plist([process.execPath, SELF, "week", "--telegram"], "/tmp/x.log"));
		const lint = spawnSync("plutil", ["-lint", pl], { encoding: "utf8" });
		check("the launchd plist lints", !!lint.error || lint.status === 0, lint.stdout);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
	if (bad.length) { console.log("selftest FAIL:\n" + bad.join("\n")); return 1; }
	console.log("selftest ok: trace.ts");
	return 0;
}

function main(a: string[]): number {
	const flag = (n: string) => { const i = a.indexOf(n); return i < 0 ? undefined : a[i + 1]; };
	const usage = () => { console.error("usage: trace.ts feature <feature-dir> | week [--project <dir>] [--days 7] [--telegram] [--now <ISO>] | alerts <feature-dir> [--telegram] | schedule [--off] | --selftest"); return 2; };
	const fdArg = () => { const fd = a[1]; if (!fd || !isDir(path.join(fd, "issues"))) { console.error(`not a feature dir (no issues/): ${fd}`); return null; } return fd; };
	if (a[0] === "--selftest") return selftest();
	if (a[0] === "feature") { const fd = fdArg(); if (!fd) return 1; console.log(report(trace(fd))); return 0; }
	if (a[0] === "alerts") {
		const fd = fdArg(); if (!fd) return 1;
		const t = trace(fd, true), msgs = alerts(t);
		for (const m of msgs) console.log(m);
		if (a.includes("--telegram")) sendAlerts(t, msgs);
		return 0;
	}
	if (a[0] === "week") {
		const p = flag("--project"), days = Number(flag("--days") ?? 7), now = flag("--now") ? Date.parse(flag("--now")!) : Date.now();
		if (!(days > 0) || Number.isNaN(now) || (p && !isDir(p))) return usage();
		const w = week(p ? [fs.realpathSync(p)] : projects(), days, now);
		console.log(w.text);
		if (a.includes("--telegram")) say(w.text);
		return 0;
	}
	if (a[0] === "schedule") { schedule(!a.includes("--off")); return 0; }
	return usage();
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
