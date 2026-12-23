// Gate metrics of grind runs, read-only; grind.sh metrics calls it.
//
//   node metrics.ts <feature-dir>...      one row per feature dir
//   node metrics.ts --all <project-dir>   every feature with 5+ tickets under <project>/.scratch/ and <project>/.worktrees/*/.scratch/
//   node metrics.ts --checks <feature-dir>... | --checks --all <project-dir>   each static check's effect per run: found,
//                                         fixed, open and escaped (replay's grind retro judges each check by them)
//   node metrics.ts --selftest
//
// Counts per feature: tickets, done, tickets with a fix round, recheck logs and failing ones, FLAKY.md lines, waves,
// wave-review reports with their bug / polish / untagged findings, spar findings, needs-human or triage tickets and
// QUESTIONS.md questions; then totals, bug/done and fix/done.
// Then, per feature with an Event log (grind.sh logged), refusals per gate and wall time per done ticket from its lines.
// The hidden wave-review reports are read from the run's ledger dir (grind.sh ledger_dir) and only counted, so nothing
// of them reaches the feature dir or the output beyond numbers.
// Counting rules: ~/.agents/lockin/retro/20261207/metrics-commands.md (replay 2026-12-07).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { isDir, splitlines } from "../../hooks/overrides.ts";

const COLS = ["tickets", "done", "fix", "rechk", "rfail", "flaky", "waves", "reports", "bug", "polish", "untag", "spar", "human", "quest"] as const;
type Col = (typeof COLS)[number];
type Metrics = Record<Col, number>;

function read(p: string): string {
  try {
    return readFileSync(p, "utf8").replace(/\r\n?/g, "\n");
  } catch {
    return "";
  }
}

const lines = (p: string) => splitlines(read(p));

const count = (p: string, rx: RegExp) => lines(p).filter((x) => rx.test(x)).length;
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1); // "dir/" has none
const width = (s: string) => [...s].length;
const pad = (s: string, w: number, right = false) => (right ? " ".repeat(Math.max(0, w - width(s))) + s : s + " ".repeat(Math.max(0, w - width(s))));
const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
const sortStr = (a: string[]) => a.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));

// entries not starting with a dot: .wave-review and other hidden dirs are no feature
function star(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => !n.startsWith(".")).map((n) => join(dir, n));
  } catch {
    return [];
  }
}

// The checkout that owns .worktrees/ (grind.sh home_of): a feature dir inside a worktree maps to the main one.
export function homeOf(fd: string): string {
  const p = real(join(fd, "..", ".."));
  const r = spawnSync("git", ["-C", p, "rev-parse", "--git-common-dir"], { encoding: "utf8" });
  if (r.status !== 0) return p;
  return real(join(resolve(p, r.stdout.trim()), ".."));
}

// The run's records outside the feature dir (grind.sh ledger_dir): <home>/.scratch/.wave-review/<feature>, so removing
// an integration worktree that holds the feature dir never takes them along.
export const ledgerDir = (fd: string) => join(homeOf(fd), basename(dirname(real(fd))), ".wave-review", basename(real(fd)));

export const tickets = (fd: string) => sortStr(star(join(fd, "issues")).filter((f) => f.endsWith(".md") && basename(f) !== "00-index.md"));

export function statusWord(f: string): string {
  for (const x of lines(f)) {
    if (/^\**Status:/i.test(x)) {
      const m = x.replace(/^\**Status:\**\s*/i, "").replaceAll("*", "").trim().toLowerCase().match(/^[a-z-]+/);
      return m ? m[0] : "";
    }
  }
  return "";
}

// bug / polish / untagged / skip per finding heading or numbered tagged line under a Findings section.
export function findings(report: string): string[] {
  const out: string[] = [];
  let inf = false;
  const excl = /[Oo]ut.of.scope|Known|not findings|Not findings|Notes|Cleared|Older/;
  const skip = /not (a )?defect|not findings|observations|^### notes?[ ,:]|note for|^### note|question for|^### q[0-9]/;
  for (const x of lines(report)) {
    const low = x.toLowerCase();
    if (x.startsWith("## ")) {
      inf = /^## .*Findings/.test(x) && !excl.test(x);
      continue;
    }
    if (!inf || !(/^#{3,4} /.test(x) || /^[0-9]+\. [*`]*(bug|polish)/.test(low))) continue;
    const b = low.match(/(^|[^a-z])bug([^a-z]|$)/);
    const p = low.match(/(^|[^a-z])polish([^a-z]|$)/);
    if (b && (!p || b.index! <= p.index!)) out.push("bug");
    else if (p) out.push("polish");
    else out.push(skip.test(low) ? "skip" : "untagged");
  }
  return out;
}

export function spar(p: string): number {
  let n = 0, s = false;
  for (const x of lines(p)) {
    if (x.startsWith("## ")) s = /Dropped|Business|Intent/.test(x);
    if (x.startsWith("Dropped")) s = true;
    if (!s && (/^[0-9]+\. /.test(x) || /^V[0-9]+\. /.test(x) || /^\| S[0-9]+ \|/.test(x))) n++;
  }
  return n;
}

// files under fd, not descending into symlinked dirs: a link to a shared dir would count its files in every feature
function walk(dir: string, out: string[] = []): string[] {
  let es;
  try {
    es = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of es) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (!e.isSymbolicLink() || !isDir(p)) out.push(p);
  }
  return out;
}

function metrics(fd0: string): Metrics {
  const fd = real(fd0);
  const t = tickets(fd);
  const st = t.map(statusWord);
  const m = Object.fromEntries(COLS.map((c) => [c, 0])) as Metrics;
  m.tickets = t.length;
  m.done = st.filter((s) => s === "done" || s === "resolved").length;
  m.human = st.filter((s) => ["needs-human", "needs-triage", "ready-for-human"].includes(s)).length;
  m.fix = t.filter((f) => lines(f).some((x) => /^#{2,4} +fix round/i.test(x))).length;
  const logs = walk(fd).filter((f) => f.slice(fd.length).includes("/evidence/") && /^recheck.*\.log$/.test(basename(f)));
  m.rechk = logs.length;
  m.rfail = logs.filter((f) => lines(f).some((x) => x.startsWith("recheck: fail"))).length;
  m.flaky = count(join(fd, "FLAKY.md"), /^(- |[0-9]+\. )/);
  m.waves = count(join(fd, "WAVES.md"), /^## wave/i);
  m.quest = count(join(fd, "QUESTIONS.md"), /^[0-9]+\. /);
  m.spar = spar(join(fd, "spar", "findings.md"));
  const w = ledgerDir(fd);
  for (const r of sortStr(star(w).filter((f) => f.endsWith(".md")))) {
    if ((read(r).match(/\n/g) ?? []).length <= 5) continue; // a skip stub
    m.reports++;
    const f = findings(r);
    m.bug += f.filter((x) => x === "bug").length;
    m.polish += f.filter((x) => x === "polish").length;
    m.untag += f.filter((x) => x === "untagged").length;
  }
  return m;
}

// Feature dirs with 5+ tickets; a feature in several checkouts counts once, the copy with the newest ticket edit.
export function features(project0: string): string[] {
  const project = real(project0);
  const best = new Map<string, [number, string]>();
  const issues = [
    ...star(join(project, ".scratch")).map((d) => join(d, "issues")),
    ...star(join(project, ".worktrees")).flatMap((w) => star(join(w, ".scratch")).map((d) => join(d, "issues"))),
  ].filter(existsSync);
  for (const i of issues) {
    const fd = i.slice(0, -"/issues".length);
    const t = tickets(fd);
    if (t.length < 5) continue;
    const mt = Math.max(...t.map((f) => statSync(f).mtimeMs));
    const name = basename(fd);
    if (!best.has(name) || mt > best.get(name)![0]) best.set(name, [mt, fd]);
  }
  return sortStr([...best.keys()]).map((k) => best.get(k)![1]);
}

// a / b to two decimals, half to even, computed on integers so no float error moves a digit
function rate(a: number, b: number): string {
  if (!b) return "-";
  let q = Math.floor((100 * a) / b);
  const r = 100 * a - q * b;
  if (2 * r > b || (2 * r === b && q % 2 === 1)) q++;
  return `${Math.floor(q / 100)}.${String(q % 100).padStart(2, "0")}`;
}

function table(fds: string[], project?: string): string {
  const rows = fds.map((fd) => [project ? relative(project, real(fd)) : fd, metrics(fd)] as const);
  const tot = Object.fromEntries(COLS.map((c) => [c, rows.reduce((s, r) => s + r[1][c], 0)])) as Metrics;
  const w = Math.max(width("feature"), ...rows.map((r) => width(basename(r[0]))));
  const fmt = (name: string, m: Metrics) => pad(name, w) + COLS.map((c) => " " + pad(String(m[c]), 7, true)).join("");
  const out = [pad("feature", w) + COLS.map((c) => " " + pad(c, 7, true)).join("")];
  for (const [path, m] of rows) out.push(fmt(basename(path), m));
  out.push(fmt("total", tot));
  out.push(`${rows.length} features   bug/done ${rate(tot.bug, tot.done)}   fix/done ${rate(tot.fix, tot.done)}`);
  return out.join("\n");
}

// The Event log grind.sh writes beside the ledger (grind.sh events_of): time, command, ticket, exit, first stderr line, session.
export const eventsOf = (fd: string) => join(ledgerDir(fd), "EVENTS.tsv");

// Whether an Event log line is a refusal, for this report and replay's recur.ts alike: exit not 0, except a recheck whose
// commands ran and failed, which is the mistake running, not a block (no reason: older grind.sh printed its FAIL line on
// stdout; newer prints `FAIL (<code>): <cmd>` on stderr).
export const isRefusal = (cmd: string, code: string, err: string) => code !== "0" && !(/^recheck\b/.test(cmd) && (err === "" || /^FAIL \(\d+\): /.test(err)));

// Which gate refused, from the first stderr line grind.sh printed; a line no rule knows is shown as written.
const GATES: [RegExp, string][] = [
  [/hidden wave review/, "secrecy"],
  [/no review on record/, "unreviewed wave"],
  [/follow-up with no route/, "unrouted follow-up"],
  [/does not carry it/, "POLISH misroute"],
  [/acceptance boxes still open/, "open box"],
  [/no passing recheck/, "no passing recheck"],
  [/left out commands/, "recheck dropped a command"],
  [/without a Proof/, "box without proof"],
  [/box \S* ?not found/, "no such box"],
  [/^test-guard: blocked/, "test guard"],
  [/no test guard at/, "no test guard"],
  [/sets VERIFY_/, "sets VERIFY_<REPO>_DIR"],
  [/^usage:/, "usage"],
  [/^missing: /, "missing file"],
  [/^not copied, it still names/, "names the review"],
  [/^kept /, "worktree kept"],
  [/^no lockin git repo/, "no lockin repo"],
  [/^finish refused, final gates not recorded/, "final gates missing"],
  [/^gate \S+ refused: \S+ is due first/, "gate out of order"],
  [/^no artifact at /, "missing artifact"],
  [/^a skip needs its reason/, "skip without reason"],
  [/^no gate '/, "unknown gate"],
  [/acceptance\.tsv \(the implementer writes/, "no acceptance.tsv"],
  [/acceptance\.tsv: rows need/, "bad acceptance.tsv row"],
  [/^no heading '.*WAVES\.md/, "no such wave heading"],
  [/^no report at /, "missing report"],
  [/^no commands given and no /, "no tests.sh"],
  [/tests\.sh has no command$/, "empty tests.sh"],
  [/^test guard refused/, "test guard"],
  [/^no feature dir /, "no feature dir"],
  [/^gate static refused: a bug line/, "static bug without a ticket"],
];
// absolute paths, cut before grouping: one refusal at two paths is one gate
const noPaths = (s: string) => s.replace(/(^|[\s('"])\/[^\s)'"]*/g, "$1<path>");
function gate(cmd: string, err: string): string {
  const g = GATES.find(([rx]) => rx.test(err))?.[1] ?? (err ? noPaths(err.replace(/^\S+\.md: /, "")).slice(0, 60) : "failed");
  return `${cmd.split(" ")[0]}: ${g.replace(/wave[- ]?review/gi, "review")}`; // the output may reach RETRO.md in the feature dir
}

function dur(s: number): string {
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

// Refusals per gate and wall time per done ticket, per feature dir with an Event log; "" when none has one.
function eventReport(fds: string[]): string {
  const out: string[] = [];
  for (const fd of fds) {
    const ev = lines(eventsOf(fd)).map((x) => x.split("\t")).filter((r) => r.length >= 4);
    if (!ev.length) continue;
    // a ticket's wall time runs from its first set in-progress (the implementer starts) to its last set done
    const refused = new Map<string, number>(), start = new Map<string, number>(), done = new Map<string, number>();
    for (const [time, cmd, t, code, err = ""] of ev) {
      const at = Date.parse(time) / 1000;
      if (isRefusal(cmd, code, err)) refused.set(gate(cmd, err), (refused.get(gate(cmd, err)) ?? 0) + 1);
      if (!/^\d+$/.test(t) || code !== "0") continue;
      if (/^set in-progress$/i.test(cmd) && !start.has(t)) start.set(t, at);
      if (/^set .*done/i.test(cmd)) done.set(t, at);
    }
    const n = [...refused.values()].reduce((a, b) => a + b, 0);
    out.push("", `== ${basename(real(fd))} event log: ${ev.length} commands, ${n} refused`);
    if (n) out.push("refusals per gate");
    const byCount = [...refused].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    for (const [g, k] of byCount) out.push(`${pad(String(k), 8, true)}  ${g}`);
    out.push("wall time per done ticket (set in-progress to set done)");
    if (!done.size) out.push("       -  no ticket done yet");
    for (const [t, at] of [...done].sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const s0 = start.get(t);
      out.push(`${pad(s0 === undefined || s0 > at ? "-" : dur(at - s0), 8, true)}  ${t}`); // "-": never set in-progress before it
    }
  }
  return out.join("\n");
}

// --- each check's effect per run (Q:static-checks#10) ---
// found: the lines of a kind in the scan's first report (evidence/static/first.md, grind.sh static), or for `checks` the
// rechecks refused for a tests.sh lacking a line of .agents/checks; fixed / open: a first-report key the latest scan
// (static.md) no longer prints, or a vulnerability a done `**Origin:** gate static` ticket names, is fixed, the rest open;
// a refused recheck is fixed once a later recheck of its ticket passes. A run from before the scan shows found 0.
const CHECKS = ["dead-code", "vulnerability", "checks"] as const;
type Check = (typeof CHECKS)[number];
// escaped: review findings naming what a check owns, so the check let them through. Each kind's words were measured on
// 20 past runs (2026-12-23), every match judged true or false; a kind under 80% true has no entry and prints "-":
// dead-code (unused, unreachable, dead code, never called...) was 3 of 33 true, checks (golangci, eslint, gofmt, tsc...)
// 1 of 17, both mostly passing checks and words like "an unreachable host"; vulnerability IDs matched nothing false.
export const ESCAPE: Partial<Record<Check, RegExp>> = {
  vulnerability: /\bCVE-|\bGHSA-|\bGO-20\d\d-|vulnerab/i,
};
// POLISH.md's cleanup line asked for dead code by hand in every run before grind.sh static; quoted in a report, it is no finding
const CLEANUP_LINE = /dead code and strings the run's changes orphaned/;
const REFUSED_CHECKS = /^recheck refused: tests\.sh lacks \.agents\/checks/;

// The findings of a review report: under each "## " section but Cleanup, each "###" heading with its body when the
// section has such headings, else each list item or numbered line with its indented continuation lines.
export function reviewUnits(text: string): string[] {
  const out: string[] = [];
  const sections = text.replace(/\r\n?/g, "\n").split(/^(?=## )/m);
  for (const s of sections) {
    if (/^## +Cleanup\b/.test(s)) continue;
    const ls = s.split("\n");
    if (ls.some((l) => /^#{3,} /.test(l))) {
      let on = false;
      for (const l of ls) {
        if (/^#{3,} /.test(l)) { out.push(l); on = true; }
        else if (/^#{1,2} /.test(l)) on = false;
        else if (on) out[out.length - 1] += "\n" + l;
      }
    } else {
      let open = false;
      for (const l of ls) {
        if (/^(?:[-*]|\d+\.) \S/.test(l)) { out.push(l); open = true; }
        else if (open && /^\s+\S/.test(l)) out[out.length - 1] += "\n" + l;
        else open = false;
      }
    }
  }
  return out.map((u) => u.trim()).filter((u) => u && !CLEANUP_LINE.test(u));
}

// The run's final review report (GATES.tsv's review artifact) and the reports beside it that it names, the run's own
// records aside (POLISH.md also holds the wave reviews' polish); a path into a worktree since removed is looked up again
// under the feature dir.
const RECORDS = /^(SYSTEM|SOLUTION|REQUEST|DECISIONS|QUESTIONS|POLISH|WAVES|EVIDENCE|RETRO|FLAKY|DEPLOY|GLOSSARY|spec|READBACK\b.*)\.md$/;
function finalReviews(fd: string): string[] {
  const a = lines(join(ledgerDir(fd), "GATES.tsv")).map((l) => l.split("\t")).find((r) => r[0] === "review")?.[1] ?? "";
  if (!a || a.startsWith("skip:")) return [];
  const at = existsSync(a) ? a : join(fd, a.split(`/.scratch/${basename(real(fd))}/`)[1] ?? "-");
  if (!existsSync(at) || isDir(at)) return [];
  const t = read(at);
  return [at, ...star(dirname(at)).filter((f) => f !== at && f.endsWith(".md") && !RECORDS.test(basename(f)) && t.includes(basename(f)))];
}

// Every escape match of a run: the kind, the report it is in, the finding's text.
export function escapes(fd0: string, words: Partial<Record<Check, RegExp>> = ESCAPE): { kind: Check; source: string; text: string }[] {
  const fd = real(fd0);
  const reports = [
    ...sortStr(star(ledgerDir(fd)).filter((f) => f.endsWith(".md"))).filter((r) => (read(r).match(/\n/g) ?? []).length > 5),
    ...finalReviews(fd),
  ];
  return reports.flatMap((r) => reviewUnits(read(r)).flatMap((text) =>
    CHECKS.filter((k) => words[k]?.test(text)).map((kind) => ({ kind, source: basename(r), text }))));
}

type Effect = { found: number; fixed: number; open: number; escaped: number | "-" };
const scanKeys = (p: string) => lines(p).map((l) => l.match(/^(bug|polish) (\S+) (\S+) - .*/)).filter((m) => m !== null).map((m) => ({ kind: m![2], key: m![3], line: m![0] }));

export function effects(fd0: string): Record<Check, Effect> {
  const fd = real(fd0);
  const first = scanKeys(join(fd, "evidence", "static", "first.md"));
  const latest = existsSync(join(fd, "evidence", "static", "static.md")) ? new Set(scanKeys(join(fd, "evidence", "static", "static.md")).map((f) => f.key)) : null;
  const doneStatic = tickets(fd).filter((t) => ["done", "resolved"].includes(statusWord(t)) && lines(t).some((l) => /^\**Origin:\**.*\bgate static\b/i.test(l))).map(read).join("\n");
  const ticketed = (line: string, key: string) => [key.slice(key.lastIndexOf(":") + 1), ...(line.split(" ids ")[1] ?? "").split(/\s+/)].some((id) => id && doneStatic.includes(id));
  const esc = escapes(fd);
  const out = {} as Record<Check, Effect>;
  for (const k of CHECKS) {
    let found = 0, fixed = 0;
    if (k === "checks") {
      const ev = lines(eventsOf(fd)).map((x) => x.split("\t"));
      ev.forEach(([, cmd, t, code, err = ""], i) => {
        if (!/^recheck\b/.test(cmd) || code === "0" || !REFUSED_CHECKS.test(err)) return;
        found++;
        if (ev.slice(i + 1).some((r) => /^recheck\b/.test(r[1]) && r[2] === t && r[3] === "0")) fixed++;
      });
    } else {
      for (const f of first.filter((x) => x.kind === k)) {
        found++;
        if ((latest && !latest.has(f.key)) || (k === "vulnerability" && ticketed(f.line, f.key))) fixed++;
      }
    }
    out[k] = { found, fixed, open: found - fixed, escaped: ESCAPE[k] ? esc.filter((e) => e.kind === k).length : "-" };
  }
  return out;
}

function checksTable(fds: string[]): string {
  const cols = ["found", "fixed", "open", "escaped"] as const;
  const w = Math.max(width("feature"), ...fds.map((f) => width(basename(real(f)))));
  const row = (a: string, b: string, v: string[]) => pad(a, w) + " " + pad(b, 13) + v.map((x) => " " + pad(x, 7, true)).join("");
  const out = [row("feature", "check", [...cols])];
  const tot = Object.fromEntries(CHECKS.map((k) => [k, { found: 0, fixed: 0, open: 0, escaped: ESCAPE[k] ? 0 : "-" }])) as Record<Check, Effect>;
  for (const fd of fds) {
    const e = effects(fd);
    for (const k of CHECKS) {
      out.push(row(basename(real(fd)), k, cols.map((c) => String(e[k][c]))));
      for (const c of cols) if (typeof e[k][c] === "number") (tot[k][c] as number) += e[k][c] as number;
    }
  }
  for (const k of CHECKS) out.push(row("total", k, cols.map((c) => String(tot[k][c]))));
  out.push(`${fds.length} runs; escaped: review findings naming what the check owns ("-": its words were under 80% true on the corpus)`);
  return out.join("\n");
}

function assert(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg);
}

function selftest(): void {
  const t = mkdtempSync(join(tmpdir(), "metrics-"));
  try {
    const p = join(t, "proj");
    const fd = join(p, ".scratch", "feat");
    const wr = join(p, ".scratch", ".wave-review", "feat");
    for (const d of [join(fd, "issues"), join(fd, "evidence", "01"), join(fd, "spar"), wr]) mkdirSync(d, { recursive: true });
    const put = (f: string, s: string) => writeFileSync(join(fd, f), s);
    const st = ["**Status:** done", "Status: Resolved (abc)", "**Status:** needs-human", "**Status:** in-progress", "**Status:** done"];
    st.forEach((s, i) => put(`issues/0${i + 1}-x.md`, `# ${i + 1}\n\n${s}\n` + (i === 0 ? "\n### Fix round 1\n" : "")));
    put("issues/00-index.md", "index\n");
    put("evidence/01/recheck.log", "recheck: fail\nrecheck: pass\n");
    put("evidence/01/recheck-old.log", "recheck: pass\n");
    put("FLAKY.md", "# Flaky\n- a\n1. b\n");
    put("WAVES.md", "## Wave 1\n## wave 2 (x)\n### Wave 3\n");
    put("QUESTIONS.md", "1. q\n2. q\nx\n");
    put("spar/findings.md", "## Verified\n1. a\nV2. b\n| S3 | c |\n## Dropped\n4. d\n## Other\nDropped:\n5. e\n");
    writeFileSync(join(wr, "wave-1.md"),
      "# Wave 1\n\n## Findings\n### 1. bug: crash\n### 2. polish: gap\n3. Polish then bug\n### 4. spacing\n" +
      "### Notes for later\n## Out of scope findings\n### 5. bug: not counted\n");
    writeFileSync(join(wr, "wave-2.md"), "# skip\n\nskip: nothing visible\n");
    const m = metrics(fd);
    const want: Metrics = { tickets: 5, done: 3, fix: 1, rechk: 2, rfail: 1, flaky: 2, waves: 2, reports: 1, bug: 1, polish: 2, untag: 1, spar: 3, human: 1, quest: 2 };
    const bad = COLS.filter((k) => m[k] !== want[k]).map((k) => `${k}: ${m[k]}, want ${want[k]}`);
    assert(!bad.length, `got, want: ${bad.join("; ")}`);
    const fs = features(p);
    assert(fs.length === 1 && fs[0] === real(fd), String(fs));
    const out = table(fs, real(p));
    assert(out.includes("1 features   bug/done 0.33   fix/done 0.33"), out);
    assert(rate(1, 8) === "0.12" && rate(3, 8) === "0.38" && rate(5, 4) === "1.25" && rate(0, 3) === "0.00", "rate rounds half to even");
    assert(eventReport([fd]) === "", "no Event log, no report");
    const ev = (...r: string[][]) => writeFileSync(join(p, ".scratch", ".wave-review", "feat", "EVENTS.tsv"), r.map((x) => x.join("\t") + "\n").join(""));
    ev(
      ["2026-12-01T09:00:00Z", "new", "01", "0", "", "s1"], // filed long before work starts: not wall time
      ["2026-12-01T10:00:00Z", "set in-progress", "01", "0", "", "s1"],
      ["2026-12-01T10:30:00Z", "set done", "01", "1", "01-x.md: not done, acceptance boxes still open:", "s1"],
      ["2026-12-01T10:40:00Z", "set done", "01", "1", "feature dir mentions the hidden wave review; implementers read these files:", ""],
      ["2026-12-01T10:50:00Z", "recheck", "01", "1", "", ""], // its commands ran and failed: no refusal
      ["2026-12-01T11:00:00Z", "set done", "01", "1", "01-x.md: not done, acceptance boxes still open:", ""],
      ["2026-12-01T11:05:00Z", "set done", "01", "0", "", ""],
      ["2026-12-01T11:06:00Z", "tick", "02", "1", "02-x.md: box 9 not found (1 boxes)", ""],
      ["2026-12-01T12:00:00Z", "set done", "05", "0", "", ""],
      ["2026-12-01T12:01:00Z", "set needs-human", "03", "0", "", ""],
      ["2026-12-01T12:02:00Z", "reviewed", "## Wave 1", "1", "some new refusal at /a/b", ""],
      ["2026-12-01T12:02:10Z", "reviewed", "## Wave 2", "1", "some new refusal at /c/d", ""],
      ["2026-12-01T12:02:20Z", "reviewed", "## Wave 9", "1", "no heading '## Wave 9' in /p/.scratch/feat/WAVES.md (copy it whole)", ""],
      ["2026-12-01T12:02:30Z", "tick", "02", "1", "no /p/.scratch/feat/evidence/02/acceptance.tsv (the implementer writes one row)", ""],
      ["2026-12-01T12:02:40Z", "recheck --fresh", "02", "1", "FAIL (2): make lint", ""], // the same, its reason on stderr
      ["2026-12-01T12:03:00Z", "finish", "", "1", "kept /p/.worktrees/feat: uncommitted or untracked files", ""],
      ["2026-12-01T12:04:00Z", "gate", "suite", "1", "gate suite refused: review is due first (gates in order: review coverage)", ""],
      ["2026-12-01T12:05:00Z", "gate skip", "review", "0", "", ""],
      ["2026-12-01T12:06:00Z", "finish", "", "1", "finish refused, final gates not recorded: coverage verify", ""],
    );
    const r = eventReport([fd]);
    const wantR = [
      "", "== feat event log: 19 commands, 11 refused", "refusals per gate",
      "       2  reviewed: some new refusal at <path>", "       2  set: open box", "       1  finish: final gates missing", "       1  finish: worktree kept", "       1  gate: gate out of order",
      "       1  reviewed: no such wave heading", "       1  set: secrecy", "       1  tick: no acceptance.tsv",
      "       1  tick: no such box",
      "wall time per done ticket (set in-progress to set done)", "   1h05m  01", "       -  05",
    ].join("\n");
    assert(r === wantR, `event report:\n${r}\nwant:\n${wantR}`);
    assert(!/wave[- ]?review/i.test(r), "the report never names the hidden review");
    ev(["2026-12-01T10:00:00Z", "set in-progress", "01", "0", "", ""], ["2026-12-01T10:30:00Z", "set done", "01", "0", "", ""]);
    const quiet = eventReport([fd]);
    assert(quiet === "\n== feat event log: 2 commands, 0 refused\nwall time per done ticket (set in-progress to set done)\n     30m  01", `no refusal, no header:\n${quiet}`);
    checksSelftest(t);
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
  console.log("selftest ok");
}

// --checks: found, fixed and open from the scan's reports, the refused rechecks and the done static tickets; escaped from
// the per-wave reports and the final review with the reports it names
function checksSelftest(t: string): void {
  const p = join(t, "proj2"), fd = join(p, ".scratch", "run"), led = join(p, ".scratch", ".wave-review", "run");
  for (const d of [join(fd, "issues"), join(fd, "evidence", "static"), join(fd, "review"), led]) mkdirSync(d, { recursive: true });
  const put = (f: string, s: string) => writeFileSync(f, s);
  const vuln = (key: string, ids: string) => `bug vulnerability ${key} - Go x@1 in go.mod, severity unscored, ids ${ids}`;
  put(join(fd, "evidence", "static", "first.md"), ["# Static scan", "", "- api: feature/run at a, from b", "", vuln("api/x:GO-2026-1", "GO-2026-1 CVE-2026-11"), vuln("api/y:GO-2026-2", "GO-2026-2"),
    "polish dead-code api/a.go:Old - unreachable func (deadcode -test)", "polish dead-code web/src/a.ts:gone - unused export (knip)", "skip: knip not installed (web)", ""].join("\n"));
  put(join(fd, "evidence", "static", "static.md"), ["# Static scan", "", vuln("api/x:GO-2026-1", "GO-2026-1 CVE-2026-11"), vuln("api/y:GO-2026-2", "GO-2026-2"),
    "polish dead-code api/a.go:Old - unreachable func (deadcode -test)", ""].join("\n"));
  put(join(fd, "issues", "01-a.md"), "# a\n\n**Status:** done\n");
  put(join(fd, "issues", "02-bump-x.md"), "# bump x\n\n**Status:** done\n**Origin:** gate static\n\nCVE-2026-11 is not reachable (govulncheck).\n");
  put(join(fd, "issues", "03-bump-y.md"), "# bump y\n\n**Status:** in-progress\n**Origin:** gate static\n\nGO-2026-2\n");
  const E = (t: string, cmd: string, nn: string, code: string, err = "") => [t, cmd, nn, code, err, ""].join("\t");
  const lacks = "recheck refused: tests.sh lacks .agents/checks lines for its diff:";
  put(join(led, "EVENTS.tsv"), [E("1", "recheck", "01", "1", lacks), E("2", "recheck --fresh", "01", "1", lacks), E("3", "recheck", "01", "0"),
    E("4", "recheck", "03", "1", lacks), E("5", "recheck", "03", "1", "FAIL (1): make lint"), E("6", "recheck", "01", "1", "FAIL (2): go test"), ""].join("\n"));
  put(join(led, "wave-1.md"), ["# Wave 1", "", "## Findings", "", "### 1. `polish` golang.org/x/net carries GO-2026-5023", "- Ticket: 01", "- also CVE-2026-5", "",
    "### 2. `polish` an unused helper", "", "## Cleanup", "", "1. GHSA-xxxx-yyyy-zzzz in the cleanup", ""].join("\n"));
  put(join(fd, "review", "REPORT.md"), "# Final review\n\n- Seats: `seat.md`, polish appended to `POLISH.md`.\n- nothing here\n");
  put(join(fd, "review", "seat.md"), "# Seat\n\n## Findings\n\n- [bug] a new dependency with GHSA-aaaa-bbbb-cccc\n  still open\n- [polish] unrelated\n");
  put(join(fd, "review", "POLISH.md"), "1. GHSA-dddd-eeee-ffff\n");
  put(join(led, "GATES.tsv"), `static\t${join(fd, "evidence", "static", "static.md")}\t2026-12-23T10:00\nreview\t${join(p, ".worktrees", "gone", ".scratch", "run", "review", "REPORT.md")}\t2026-12-23T11:00\n`);
  const e = effects(fd);
  const got = JSON.stringify(e), want = JSON.stringify({
    "dead-code": { found: 2, fixed: 1, open: 1, escaped: "-" }, vulnerability: { found: 2, fixed: 1, open: 1, escaped: 2 }, checks: { found: 3, fixed: 2, open: 1, escaped: "-" } });
  assert(got === want, `effects:\n${got}\nwant:\n${want}`);
  const u = reviewUnits("# R\n\n## A\n\n### 1. x\nbody\n- item\n\n## B\n\n- one\n  two\n\n3. three\nloose\n\n## Cleanup\n\n1. dead code and more\n");
  assert(JSON.stringify(u) === JSON.stringify(["### 1. x\nbody\n- item", "- one\n  two", "3. three"]), `units: ${JSON.stringify(u)}`);
  assert(!reviewUnits("- 1. Repo: images; dead code and strings the run's changes orphaned.\n").length, "the cleanup template line quoted elsewhere is no finding");
  const tab = checksTable([fd]).split("\n");
  assert(tab[0] === "feature check           found   fixed    open escaped" && tab[2] === "run     vulnerability       2       1       1       2" && tab.at(-1)!.startsWith("1 runs; "), tab.join("\n"));
}

function die(msg: string): never {
  process.stderr.write(msg + "\n");
  process.exit(1);
}

function main(a: string[]): void {
  if (a.length === 1 && a[0] === "--selftest") return selftest();
  if (a[0] === "--checks") {
    const fs = a[1] === "--all" && a.length === 3 ? features(a[2]) : a.slice(1);
    if (!fs.length || fs.some((f) => !isDir(f))) die("usage: metrics.ts --checks <feature-dir>... | --checks --all <project-dir>");
    return void console.log(checksTable(fs));
  }
  if (a.length === 2 && a[0] === "--all") {
    if (!isDir(a[1])) die(`no dir ${a[1]}`);
    const fs = features(a[1]);
    return void console.log(table(fs, real(a[1])) + eventReport(fs));
  }
  if (!a.length || a[0].startsWith("-")) die("usage: grind.sh metrics <feature-dir>... | --all <project-dir> | --checks <feature-dir>... | --checks --all <project-dir> | --selftest");
  for (const fd of a) if (!isDir(join(fd, "issues"))) die(`not a feature dir (no issues/): ${fd}`);
  console.log(table(a) + eventReport(a));
}

if (import.meta.main) main(process.argv.slice(2));
