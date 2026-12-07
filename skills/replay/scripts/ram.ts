/**
 * Host RAM history, so "the machine keeps running out of memory" can be traced across sessions.
 *
 *   node ram.ts sample                 one sample: swap, free %, the 40 heaviest processes, each with an owner
 *   node ram.ts report [--since 7d] [--telegram]   GB-hours per owner, peaks, orphans, who led under pressure
 *   node ram.ts schedule [--off]       launchd: sample every 5 min, report every Monday 09:00 to Telegram
 *   node ram.ts --selftest
 *
 * Owners: `agent:<project>` (under a coding agent process), `orphan:<project>` (re-parented to launchd, started
 * from a directory under $HOME, so a tool an agent or a script left running), `vm:qemu` / `vm:vz` (virtual
 * machines: Android emulators, colima/lima), otherwise the app or command name.
 * Memory is the physical footprint `top` reports (compressed pages included), not RSS, which hides swapped pages.
 * Samples hold no command-line arguments, so no secret passed on a command line is stored.
 * Data: $RAM_DIR or ~/.agents/lockin/ram/<date>.jsonl, kept 90 days.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
const DIR = process.env.RAM_DIR || path.join(HOME, ".agents/lockin/ram");
const KEEP_DAYS = 90;
const TOP_N = 40;
const AGENTS = new Set(["pi", "claude", "codex", "cursor-agent", "opencode", "gemini"]);
const SELF = new URL(import.meta.url).pathname;

export type Proc = { pid: number; ppid: number; age: number; comm: string };
export type Row = { pid: number; name: string; owner: string; mb: number; cmprsMB: number; age: number };
export type Sample = { t: string; memGB: number; freePct: number; swapMB: number; swapTotalMB: number; compressorMB: number; procs: Row[] };

const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20 });

/** "6628M", "512K", "2G", "1234M+" -> MB */
export function toMB(s: string): number {
	const m = /^([\d.]+)([BKMG])?/.exec(s.trim());
	if (!m) return 0;
	const n = Number(m[1]);
	return { B: n / 2 ** 20, K: n / 1024, M: n, G: n * 1024 }[(m[2] ?? "B") as "B"] ?? 0;
}

/** ps etime "[[dd-]hh:]mm:ss" -> seconds */
export function etime(s: string): number {
	const [d, rest] = s.includes("-") ? s.split("-") : ["0", s];
	return rest.split(":").map(Number).reduce((a, x) => a * 60 + x, 0) + Number(d) * 86400;
}

/** The outermost .app bundle, else the executable's basename. */
export function appName(comm: string): string {
	const m = /\/([^/]+)\.app\//.exec(comm);
	return m ? m[1] : path.basename(comm.trim());
}

/** A directory -> its project: the part before `/.worktrees/`, then its basename; $HOME itself is "~";
 * a tool's dot-directory under $HOME (~/.gradle/daemon/9.0) is that dot-directory. */
export function project(cwd: string, home = HOME): string {
	const root = cwd.split("/.worktrees/")[0].replace(/\/+$/, "");
	if (root === home) return "~";
	const first = root.startsWith(home + "/") ? root.slice(home.length + 1).split("/")[0] : "";
	return first.startsWith(".") ? first : path.basename(root);
}

/** Who a process belongs to; `cwd` holds the working directory of any pid in its ancestor chain. */
export function owner(pid: number, procs: Map<number, Proc>, cwd: Map<number, string>, home = HOME): string {
	const p = procs.get(pid);
	if (!p) return "?";
	if (/qemu-system/.test(p.comm)) return "vm:qemu";
	if (/Virtualization\.VirtualMachine/.test(p.comm)) return "vm:vz";
	const chain: Proc[] = [];
	for (let q: Proc | undefined = p; q && q.pid > 1 && chain.length < 40; q = procs.get(q.ppid)) chain.push(q);
	const agent = chain.find((q) => AGENTS.has(path.basename(q.comm.trim())));
	if (agent) return `agent:${project(cwd.get(agent.pid) ?? "?", home)}`;
	const top = chain[chain.length - 1];
	const dir = top && cwd.get(top.pid);
	if (top && top.ppid === 1 && !top.comm.includes(".app/") && dir && (dir === home || dir.startsWith(home + "/")))
		return `orphan:${project(dir, home)}`;
	const app = [...chain].reverse().find((q) => q.comm.includes(".app/")); // an editor's language servers count as the editor
	return appName((app ?? p).comm);
}

function cwds(pids: number[]): Map<number, string> {
	const out = new Map<number, string>();
	if (!pids.length) return out;
	const r = spawnSync("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], { encoding: "utf8" });
	let cur = 0;
	for (const l of (r.stdout ?? "").split("\n")) {
		if (l[0] === "p") cur = Number(l.slice(1));
		else if (l[0] === "n" && cur) out.set(cur, l.slice(1));
	}
	return out;
}

export function sample(): Sample {
	const procs = new Map<number, Proc>();
	for (const l of sh("ps", ["-axo", "pid=,ppid=,etime=,comm="]).split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l);
		if (m) procs.set(+m[1], { pid: +m[1], ppid: +m[2], age: etime(m[3]), comm: m[4] });
	}
	const heavy: { pid: number; mb: number; cmprsMB: number }[] = [];
	for (const l of sh("top", ["-l", "1", "-o", "mem", "-n", String(TOP_N), "-stats", "pid,mem,cmprs"]).split("\n")) {
		const m = /^\s*(\d+)\s+(\S+)\s+(\S+)\s*$/.exec(l);
		if (m && procs.has(+m[1])) heavy.push({ pid: +m[1], mb: toMB(m[2]), cmprsMB: toMB(m[3]) });
	}
	const need = new Set<number>();
	for (const h of heavy) for (let q = procs.get(h.pid); q && q.pid > 1 && !need.has(q.pid); q = procs.get(q.ppid)) need.add(q.pid);
	const dirs = cwds([...need]);
	const swap = sh("sysctl", ["-n", "vm.swapusage"]);
	const vm = sh("vm_stat", []);
	const page = Number(/page size of (\d+)/.exec(vm)?.[1] ?? 16384);
	return {
		t: new Date().toISOString(),
		memGB: Math.round(Number(sh("sysctl", ["-n", "hw.memsize"])) / 2 ** 30),
		freePct: Number(sh("sysctl", ["-n", "kern.memorystatus_level"])),
		swapMB: toMB(/used = (\S+)/.exec(swap)?.[1] ?? "0"),
		swapTotalMB: toMB(/total = (\S+)/.exec(swap)?.[1] ?? "0"),
		compressorMB: Math.round((Number(/occupied by compressor:\s+(\d+)/.exec(vm)?.[1] ?? 0) * page) / 2 ** 20),
		procs: heavy.filter((h) => h.mb >= 50).map((h) => {
			const p = procs.get(h.pid)!;
			return { pid: h.pid, name: appName(p.comm), owner: owner(h.pid, procs, dirs), mb: Math.round(h.mb), cmprsMB: Math.round(h.cmprsMB), age: p.age };
		}),
	};
}

function writeSample(s: Sample) {
	fs.mkdirSync(DIR, { recursive: true });
	fs.appendFileSync(path.join(DIR, `${s.t.slice(0, 10)}.jsonl`), JSON.stringify(s) + "\n");
	const cut = Date.now() - KEEP_DAYS * 86400e3;
	for (const f of fs.readdirSync(DIR)) {
		const d = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
		if (d && Date.parse(d[1]) < cut) fs.rmSync(path.join(DIR, f));
	}
}

function load(sinceDays: number): Sample[] {
	if (!fs.existsSync(DIR)) return [];
	const cut = Date.now() - sinceDays * 86400e3;
	const out: Sample[] = [];
	for (const f of fs.readdirSync(DIR).filter((f) => f.endsWith(".jsonl")).sort())
		for (const l of fs.readFileSync(path.join(DIR, f), "utf8").split("\n"))
			if (l.trim()) try { const s = JSON.parse(l) as Sample; if (Date.parse(s.t) >= cut) out.push(s); } catch { /* torn line */ }
	return out.sort((a, b) => a.t.localeCompare(b.t));
}

/** Under pressure: macOS reports 25% or less memory free, or swap is 80% full. */
const pressured = (s: Sample) => s.freePct <= 25 || (s.swapTotalMB > 0 && s.swapMB >= 0.8 * s.swapTotalMB);

export function report(samples: Sample[], since: string): string {
	if (!samples.length) return `ram: no samples in the last ${since} (run \`node ${SELF} schedule\`)`;
	const own = new Map<string, { gbh: number; peak: number }>();
	const orphans = new Map<string, { mb: number; age: number }>();
	const leaders = new Map<string, number>();
	let hours = 0, pressN = 0;
	samples.forEach((s, i) => {
		const next = samples[i + 1];
		const w = Math.min(next ? (Date.parse(next.t) - Date.parse(s.t)) / 3600e3 : 5 / 60, 10 / 60); // a gap is sleep, not usage
		hours += w;
		const sum = new Map<string, number>();
		for (const p of s.procs) {
			sum.set(p.owner, (sum.get(p.owner) ?? 0) + p.mb);
			if (p.owner.startsWith("orphan:")) {
				const k = `${p.owner} ${p.name}`, o = orphans.get(k) ?? { mb: 0, age: 0 };
				orphans.set(k, { mb: Math.max(o.mb, p.mb), age: Math.max(o.age, p.age) });
			}
		}
		for (const [k, mb] of sum) {
			const o = own.get(k) ?? { gbh: 0, peak: 0 };
			own.set(k, { gbh: o.gbh + (mb / 1024) * w, peak: Math.max(o.peak, mb / 1024) });
		}
		if (pressured(s)) {
			pressN++;
			const lead = [...sum].sort((a, b) => b[1] - a[1])[0];
			if (lead) leaders.set(lead[0], (leaders.get(lead[0]) ?? 0) + 1);
		}
	});
	const last = samples[samples.length - 1];
	const g = (n: number) => n.toFixed(1);
	const lines = [
		`RAM, last ${since}: ${samples.length} samples over ${g(hours)} h on a ${last.memGB} GB host; ` +
			`under pressure in ${pressN} (${Math.round((100 * pressN) / samples.length)}%); now swap ${g(last.swapMB / 1024)}/${g(last.swapTotalMB / 1024)} GB, ${last.freePct}% free`,
		"",
		"owner                          avg GB  peak GB  GB-h",
		...[...own].sort((a, b) => b[1].gbh - a[1].gbh).slice(0, 12)
			.map(([k, o]) => `${k.slice(0, 30).padEnd(30)} ${g(o.gbh / hours).padStart(6)}  ${g(o.peak).padStart(7)}  ${o.gbh.toFixed(0).padStart(4)}`),
	];
	if (leaders.size) lines.push("", "heaviest owner while under pressure: " +
		[...leaders].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => `${k} ${Math.round((100 * n) / pressN)}%`).join(", "));
	const long = [...orphans].filter(([, o]) => o.age >= 3600).sort((a, b) => b[1].mb - a[1].mb).slice(0, 8);
	if (long.length) lines.push("", "orphans alive 1 h or more (re-parented to launchd; stop them or make their tool stop them):",
		...long.map(([k, o]) => `  ${k}: up to ${g(o.mb / 1024)} GB, oldest ${g(o.age / 3600)} h`));
	return lines.join("\n");
}

function notify(text: string) {
	const ts = path.join(HOME, ".agents/hooks/notify.ts"), py = path.join(HOME, ".agents/hooks/notify.py");
	const [cmd, file] = fs.existsSync(ts) ? ["node", ts] : fs.existsSync(py) ? ["python3", py] : [];
	if (!cmd) return console.error("ram: no ~/.agents/hooks/notify.ts or notify.py; report printed only");
	spawnSync(cmd, [file!, "say", "ram"], { input: text, stdio: ["pipe", "inherit", "inherit"] });
}

function plist(label: string, args: string[], when: string, log: string): string {
	const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${label}</string>
	<key>ProgramArguments</key><array>${args.map((a) => `<string>${esc(a)}</string>`).join("")}</array>
	${when}
	<key>EnvironmentVariables</key><dict><key>HOME</key><string>${esc(HOME)}</string><key>PATH</key><string>${esc(process.env.PATH ?? "/usr/bin:/bin")}</string></dict>
	<key>StandardOutPath</key><string>${esc(log)}</string>
	<key>StandardErrorPath</key><string>${esc(log)}</string>
</dict>
</plist>
`;
}

function schedule(on: boolean) {
	const gui = `gui/${process.getuid!()}`, log = path.join(DIR, "launchd.log");
	const jobs: [string, string[], string][] = [
		["lockin.ram-sample", ["sample"], "<key>StartInterval</key><integer>300</integer>"],
		["lockin.ram-report", ["report", "--since", "7d", "--telegram"],
			"<key>StartCalendarInterval</key><dict><key>Weekday</key><integer>1</integer><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>"],
	];
	fs.mkdirSync(DIR, { recursive: true });
	for (const [label, args, when] of jobs) {
		const file = path.join(HOME, "Library/LaunchAgents", `${label}.plist`);
		spawnSync("launchctl", ["bootout", gui, file], { stdio: "ignore" });
		if (!on) { fs.rmSync(file, { force: true }); console.log(`removed ${label}`); continue; }
		fs.writeFileSync(file, plist(label, [process.execPath, SELF, ...args], when, log));
		if (spawnSync("launchctl", ["bootstrap", gui, file], { stdio: "inherit" }).status !== 0) throw new Error(`launchctl bootstrap ${file} failed`);
		console.log(`scheduled ${label} (${args.join(" ")}); log ${log}`);
	}
}

function selftest() {
	const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
	eq([toMB("6628M"), toMB("512K"), toMB("2G"), toMB("1234M+")], [6628, 0.5, 2048, 1234], "toMB");
	eq([etime("05:25"), etime("04:36:32"), etime("2-01:00:00")], [325, 16592, 176400], "etime");
	eq(appName("/Applications/Chat.app/Contents/Frameworks/Chat Helper.app/Contents/MacOS/Chat Helper"), "Chat", "appName");
	const H = "/home/u";
	eq([project(`${H}/code/shop/.worktrees/api/fix-1`, H), project(`${H}/code/shop`, H), project(H, H), project(`${H}/.gradle/daemon/9.0`, H)],
		["shop", "shop", "~", ".gradle"], "project");
	const procs = new Map<number, Proc>([
		[10, { pid: 10, ppid: 1, age: 9, comm: "/usr/bin/zsh" }],
		[11, { pid: 11, ppid: 10, age: 9, comm: "pi" }],
		[12, { pid: 12, ppid: 11, age: 9, comm: "/opt/bin/node" }],
		[20, { pid: 20, ppid: 1, age: 9, comm: "/opt/jdk/bin/java" }],
		[21, { pid: 21, ppid: 20, age: 9, comm: "/opt/jdk/bin/java" }],
		[30, { pid: 30, ppid: 1, age: 9, comm: "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless" }],
		[40, { pid: 40, ppid: 1, age: 9, comm: "/Applications/Chat.app/Contents/MacOS/Chat" }],
		[50, { pid: 50, ppid: 1, age: 9, comm: "/usr/libexec/syspolicyd" }],
		[41, { pid: 41, ppid: 40, age: 9, comm: "/Applications/Chat.app/Contents/Frameworks/Chat Helper.app/Contents/MacOS/Chat Helper" }],
		[42, { pid: 42, ppid: 41, age: 9, comm: "/home/u/go/bin/gopls" }],
	]);
	const cwd = new Map([[11, `${H}/code/shop/.worktrees/api/t1`], [20, `${H}/code/app`], [40, `${H}`], [50, "/"]]);
	eq([12, 20, 21, 30, 40, 42, 50].map((p) => owner(p, procs, cwd, H)),
		["agent:shop", "orphan:app", "orphan:app", "vm:qemu", "Chat", "Chat", "syspolicyd"], "owner");
	const s = (t: string, free: number, procs: Row[]): Sample => ({ t, memGB: 16, freePct: free, swapMB: 0, swapTotalMB: 4096, compressorMB: 0, procs });
	const r = (owner: string, mb: number, age = 7200): Row => ({ pid: 1, name: "java", owner, mb, cmprsMB: 0, age });
	const out = report([
		s("2026-01-01T00:00:00Z", 50, [r("vm:qemu", 6144), r("orphan:app", 3072)]),
		s("2026-01-01T00:05:00Z", 20, [r("vm:qemu", 6144), r("orphan:app", 3072)]),
		s("2026-01-01T09:00:00Z", 20, [r("vm:qemu", 6144)]), // after 9 h asleep: counts 10 min, not 9 h
	], "1d");
	for (const want of ["3 samples over 0.3 h", "under pressure in 2 (67%)", "vm:qemu                           6.0      6.0     2",
		"heaviest owner while under pressure: vm:qemu 100%", "orphan:app java: up to 3.0 GB, oldest 2.0 h"])
		if (!out.includes(want)) throw new Error(`report lacks "${want}":\n${out}`);
	console.log("ram.ts selftest ok");
}

const [cmd, ...rest] = process.argv.slice(2);
const flag = (n: string) => { const i = rest.indexOf(n); return i < 0 ? undefined : rest[i + 1]; };
if (cmd === "--selftest") selftest();
else if (cmd === "sample") writeSample(sample());
else if (cmd === "report") {
	const since = flag("--since") ?? "7d";
	const text = report(load(parseFloat(since)), since);
	console.log(text);
	if (rest.includes("--telegram")) notify(text);
} else if (cmd === "schedule") schedule(!rest.includes("--off"));
else { console.error("usage: node ram.ts sample | report [--since 7d] [--telegram] | schedule [--off] | --selftest"); process.exit(2); }
