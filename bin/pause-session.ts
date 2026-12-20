#!/usr/bin/env node
/*
pause-session.ts - pause one agent session's work so another gets the host, and resume it by itself once the other
goes idle or exits.

    pause-session.ts pause <pid> --until-idle <pid> [--watch <path>]... [--pi-session <id>]... [--idle-min <n>] [--max-hours <n>]
    pause-session.ts resume <pid>
    pause-session.ts status
    pause-session.ts --selftest

pause      SIGSTOPs every descendant of <pid> (subagents, tests, builds; `caffeinate` kept so the host stays awake) and
           leaves a detached watcher that stops each new descendant and SIGCONTs them all when the --until-idle session
           has been idle for --idle-min minutes (default 20), when it exits, or after --max-hours (default 12), so a
           session is never left paused. Idle: no descendant doing work (agent harnesses, MCP servers and caffeinate
           aside) and no write to a --watch path (a file, or any file under a dir). --pi-session <id> watches that pi
           session's log and its subagents' logs.
           <pid> itself is never stopped: a stopped foreground process hands its terminal back to the shell, and on
           SIGCONT the shell's job control stops it again the moment it touches the terminal, so only `fg` typed in
           that terminal could wake it.
resume     SIGCONTs the paused descendants now and ends the watcher. Killing the watcher resumes too.
status     each watcher with its paused and priority pid.

State and logs: ~/.agents/pause-session/<pid>.json and <pid>.log (PAUSE_SESSION_DIR overrides). The watcher polls every
300 s (PAUSE_SESSION_INTERVAL, in seconds, overrides for tests). Exit 2 on bad usage, 1 when there is nothing to resume.
example: pause-session.ts pause 6799 --until-idle 2122 --pi-session <session-id>
*/
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const DIR = process.env.PAUSE_SESSION_DIR || join(homedir(), ".agents", "pause-session");
const INTERVAL_MS = Number(process.env.PAUSE_SESSION_INTERVAL || 300) * 1000;
const KEEP_RUNNING = /^(\S*\/)?caffeinate(\s|$)/; // never stopped
const NOT_WORK = /^(\S*\/)?(pi|claude|caffeinate)(\s|$)|mcp/; // a harness waiting on its model is not work

type Proc = { pid: number; ppid: number; stat: string; command: string };
type State = { watcher: number; target: number; prio: number; started: number };

function usage(): never {
  process.stderr.write(readFileSync(SELF, "utf8").split("\n").slice(2, 25).join("\n") + "\n");
  process.exit(2);
}

function procs(): Proc[] {
  const out = execFileSync("ps", ["-Ao", "pid=,ppid=,stat=,command="], { encoding: "utf8" });
  return out.split("\n").flatMap((l) => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return m ? [{ pid: +m[1], ppid: +m[2], stat: m[3], command: m[4].trim() }] : [];
  });
}

function descendants(root: number, all = procs()): Proc[] {
  const out: Proc[] = [];
  const walk = (p: number) => all.filter((c) => c.ppid === p).forEach((c) => { out.push(c); walk(c.pid); });
  walk(root);
  return out;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);
const logTo = (target: number, msg: string) => appendFileSync(join(DIR, `${target}.log`), `${stamp()} ${msg}\n`);

function signalTree(target: number, sig: "SIGSTOP" | "SIGCONT"): number[] {
  const hit: number[] = [];
  for (const p of descendants(target)) {
    if (KEEP_RUNNING.test(p.command)) continue;
    if (sig === "SIGSTOP" && p.stat.startsWith("T")) continue;
    try { process.kill(p.pid, sig); hit.push(p.pid); } catch { /* exited meanwhile */ }
  }
  return hit;
}

function newestWrite(paths: string[]): number {
  let newest = 0;
  const visit = (p: string) => {
    let s;
    try { s = statSync(p); } catch { return; }
    if (s.isDirectory()) { for (const e of readdirSync(p)) visit(join(p, e)); } else newest = Math.max(newest, s.mtimeMs);
  };
  paths.forEach(visit);
  return newest;
}

function piSessionPaths(id: string): string[] {
  const root = join(homedir(), ".pi", "agent", "sessions");
  const found: string[] = [];
  for (const d of existsSync(root) ? readdirSync(root) : []) {
    const full = join(root, d);
    if (d === "subagents") { if (existsSync(join(full, id))) found.push(join(full, id)); continue; }
    try { for (const f of readdirSync(full)) if (f.includes(id) && f.endsWith(".jsonl")) found.push(join(full, f)); } catch { /* a file */ }
  }
  if (!found.length) { process.stderr.write(`pause-session: no pi session log matches ${id}\n`); process.exit(2); }
  return found;
}

function readState(target: number): State | null {
  try { return JSON.parse(readFileSync(join(DIR, `${target}.json`), "utf8")); } catch { return null; }
}

function resumeNow(target: number, why: string) {
  const hit = signalTree(target, "SIGCONT");
  logTo(target, `SIGCONT ${hit.length} processes (${why})`);
  try { unlinkSync(join(DIR, `${target}.json`)); } catch { /* already gone */ }
  const top = procs().find((p) => p.pid === target);
  if (top?.stat.startsWith("T")) logTo(target, `pid ${target} itself is stopped by its terminal's job control: type fg in that terminal`);
}

async function watch(target: number, prio: number, paths: string[], idleMs: number, maxMs: number) {
  const started = Date.now();
  writeFileSync(join(DIR, `${target}.json`), JSON.stringify({ watcher: process.pid, target, prio, started } satisfies State));
  let lastActive = started;
  let done = false;
  const finish = (why: string) => { if (!done) { done = true; resumeNow(target, why); } process.exit(0); };
  process.on("SIGTERM", () => finish("watcher stopped"));
  process.on("SIGINT", () => finish("watcher stopped"));
  logTo(target, `SIGSTOP ${signalTree(target, "SIGSTOP").length} processes; resume when ${prio} idles ${idleMs / 60000} min or exits`);
  for (;;) {
    await new Promise((r) => setTimeout(r, INTERVAL_MS));
    if (!alive(target)) { logTo(target, `pid ${target} exited`); finish("target gone"); }
    const stopped = signalTree(target, "SIGSTOP");
    if (stopped.length) logTo(target, `SIGSTOP ${stopped.length} new processes`);
    if (!alive(prio)) finish(`${prio} exited`);
    const now = Date.now();
    if (descendants(prio).some((p) => !NOT_WORK.test(p.command))) lastActive = now;
    lastActive = Math.max(lastActive, newestWrite(paths));
    if (now - lastActive >= idleMs) finish(`${prio} idle ${Math.round((now - lastActive) / 60000)} min`);
    if (now - started >= maxMs) finish(`max ${maxMs / 3600000} h reached`);
  }
}

function pause(args: string[]) {
  const target = Number(args[0]);
  let prio = 0, idleMin = 20, maxHours = 12;
  const paths: string[] = [];
  for (let i = 1; i < args.length; i += 2) {
    const v = args[i + 1];
    if (v === undefined) usage();
    if (args[i] === "--until-idle") prio = Number(v);
    else if (args[i] === "--watch") paths.push(v);
    else if (args[i] === "--pi-session") paths.push(...piSessionPaths(v));
    else if (args[i] === "--idle-min") idleMin = Number(v);
    else if (args[i] === "--max-hours") maxHours = Number(v);
    else usage();
  }
  if (!(target > 0 && prio > 0 && idleMin > 0 && maxHours > 0) || target === prio) usage();
  if (!alive(target) || !alive(prio)) { process.stderr.write("pause-session: both pids must be alive\n"); process.exit(2); }
  if (readState(target)) { process.stderr.write(`pause-session: ${target} is already paused (status)\n`); process.exit(2); }
  mkdirSync(DIR, { recursive: true });
  // detached: its own session, so closing the caller's terminal or killing its process group leaves it running
  const child = spawn(process.execPath, [SELF, "--watch-loop", String(target), String(prio), String(idleMin * 60000), String(maxHours * 3600000), ...paths],
    { detached: true, stdio: "ignore" });
  child.unref();
  console.log(`paused the descendants of ${target}; watcher ${child.pid} resumes them when ${prio} idles ${idleMin} min or exits (max ${maxHours} h)`);
  console.log(`log: ${join(DIR, `${target}.log`)}`);
}

function resume(target: number) {
  const s = readState(target);
  if (s && alive(s.watcher)) {
    process.kill(s.watcher, "SIGTERM");
    for (let i = 0; i < 50 && readState(target); i++) spawnSync("sleep", ["0.1"]);
    console.log(`resumed the descendants of ${target}`);
  } else if (alive(target)) {
    resumeNow(target, "resume without a watcher");
    console.log(`resumed the descendants of ${target} (no watcher was running)`);
  } else { process.stderr.write(`pause-session: nothing to resume for ${target}\n`); process.exit(1); }
  if (procs().find((p) => p.pid === target)?.stat.startsWith("T")) console.log(`pid ${target} itself is stopped by its terminal: type fg there`);
}

function status() {
  const files = existsSync(DIR) ? readdirSync(DIR).filter((f) => f.endsWith(".json")) : [];
  const rows = files.flatMap((f) => { const s = readState(Number(f.slice(0, -5))); return s ? [s] : []; });
  if (!rows.length) return console.log("no paused session");
  for (const s of rows) {
    const mins = Math.round((Date.now() - s.started) / 60000);
    console.log(`paused ${s.target} for ${mins} min until ${s.prio} idles; watcher ${s.watcher}${alive(s.watcher) ? "" : " (dead: run resume)"}`);
  }
}

async function selftest() {
  const dir = mkdtempSync(join(tmpdir(), "pause-session-"));
  const env = { ...process.env, PAUSE_SESSION_DIR: dir, PAUSE_SESSION_INTERVAL: "0.2" };
  const run = (...a: string[]) => spawnSync(process.execPath, [SELF, ...a], { env, encoding: "utf8" });
  const sh = (cmd: string) => { const p = spawn("bash", ["-c", cmd], { stdio: "ignore" }); return p.pid!; };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const stats = (pid: number) => descendants(pid).map((p) => p.stat[0]).join("");
  const fail = (m: string) => { console.log(`FAIL ${m}`); process.exit(1); };
  const waitFor = async (cond: () => boolean, ms: number) => { for (let t = 0; t < ms; t += 100) { if (cond()) return true; await sleep(100); } return cond(); };
  const killAll = (...pids: number[]) => pids.forEach((p) => { descendants(p).forEach((c) => { try { process.kill(c.pid, "SIGKILL"); } catch {} }); try { process.kill(p, "SIGKILL"); } catch {} });

  // the target's children stop, the target does not; the busy priority session goes idle and the children run again
  let target = sh("sleep 300 & sleep 300 & wait");
  let prio = sh("sleep 1.5; exec sleep 300");
  await sleep(300);
  let r = run("pause", String(target), "--until-idle", String(prio), "--idle-min", "0.02");
  if (r.status !== 0) fail(`pause exit ${r.status}: ${r.stderr}`);
  if (!(await waitFor(() => stats(target) === "TT", 2000))) fail(`children not stopped: ${stats(target)}`);
  if (procs().find((p) => p.pid === target)!.stat.startsWith("T")) fail("the target itself was stopped");
  if (run("pause", String(target), "--until-idle", String(prio)).status !== 2) fail("a second pause of the same pid passed");
  if (!run("status").stdout.includes(`paused ${target}`)) fail("status misses the paused pid");
  await sleep(800);
  if (stats(target) !== "TT") fail("resumed while the priority session was still busy");
  if (!(await waitFor(() => !stats(target).includes("T"), 5000))) fail(`not resumed after idle: ${stats(target)}`);
  if (!readFileSync(join(dir, `${target}.log`), "utf8").includes("idle")) fail("log does not say idle");
  if (existsSync(join(dir, `${target}.json`))) fail("state left after resume");
  killAll(target, prio);

  // a busy priority session keeps it paused; resume ends it at once
  target = sh("sleep 300 & wait");
  prio = sh("sleep 300; true");
  await sleep(300);
  run("pause", String(target), "--until-idle", String(prio), "--idle-min", "0.01");
  if (!(await waitFor(() => stats(target) === "T", 2000))) fail("not stopped (busy case)");
  await sleep(1500);
  if (stats(target) !== "T") fail("resumed while a priority child was working");
  r = run("resume", String(target));
  if (r.status !== 0 || stats(target) !== "S") fail(`resume: exit ${r.status}, ${stats(target)}`);
  if (!run("status").stdout.includes("no paused session")) fail("watcher still listed after resume");

  // the priority session exiting resumes it
  run("pause", String(target), "--until-idle", String(prio), "--idle-min", "60");
  if (!(await waitFor(() => stats(target) === "T", 2000))) fail("not stopped (exit case)");
  killAll(prio);
  if (!(await waitFor(() => stats(target) === "S", 5000))) fail("not resumed after the priority session exited");
  killAll(target);

  if (run("pause", "1").status !== 2) fail("missing --until-idle passed");
  if (run("resume", "999999").status !== 1) fail("resume of a gone pid passed");
  rmSync(dir, { recursive: true, force: true });
  console.log("selftest ok: stop children not the target, resume on idle, busy holds, resume, priority exit, usage");
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "--selftest") await selftest();
else if (cmd === "--watch-loop") {
  const [t, p, idle, max, ...paths] = rest;
  await watch(+t, +p, paths, +idle, +max);
} else if (cmd === "pause") pause(rest);
else if (cmd === "resume" && rest[0]) resume(Number(rest[0]));
else if (cmd === "status") status();
else usage();
