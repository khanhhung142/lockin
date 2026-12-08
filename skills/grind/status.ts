// One pass over a feature dir's tickets for grind.sh status, frontier and status --json, so the three never disagree.
//
// usage: node status.ts table|frontier|json|eta <feature-dir>
// The shell version ran a grep pipeline per field per ticket: 5.8 s on a 93-ticket run, too slow to poll.
// Field rules match grind.sh's status_of and repo_of, which set, live, check and finish still use on single files.
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

type Ticket = { number: string; status: string; repo: string | null; blockers: string[] };

// The first line starting with "<key>:" (any case, optional leading **), its key and ** stripped as grind.sh's sed does.
function field(lines: string[], key: string): string | undefined {
  const line = lines.find((l) => new RegExp(`^\\**${key}:`, "i").test(l));
  if (line === undefined) return undefined;
  return line.replace(new RegExp(`^\\**${key}:\\**\\s*`), "");
}
const squash = (s: string) => s.trim().split(/\s+/).filter(Boolean).join(" ");

function parse(file: string): Ticket {
  const lines = readFileSync(file, "utf8").split("\n").map((l) => l.replace(/\r$/, ""));
  const s = field(lines, "Status");
  const r = field(lines, "Repo");
  const b = lines.find((l) => /^\**Blocked by:/i.test(l)) ?? "";
  return {
    number: basename(file).match(/^[0-9]+/)![0],
    status: s === undefined ? "?" : squash(s.replace(/\*/g, "")),
    repo: r === undefined ? null : squash(r.replace(/[*`]/g, "")) || null,
    blockers: /none/i.test(b) ? [] : (b.match(/[0-9]+/g) ?? []),
  };
}

const isDone = (t: Ticket) => /done/i.test(t.status);
// What an implementer can build: not done, not waiting on the user or on triage, not dropped. One rule for the frontier
// (and so the ready count) and the ETA, which once disagreed: ready counted needs-human and needs-triage tickets.
const isBuildable = (t: Ticket) => !isDone(t) && !/human|triage|wontfix|won.t|cancel/i.test(t.status);

// ETA from the pace of the last 24 h: each done ticket's last recheck time (recheck runs right before set done).
// One rule for grind.sh live (eta mode) and status --json (the pi Board); minutes is null while unknown.
function eta(fd: string, tickets: Ticket[], now = Math.trunc(Date.now() / 1000)) {
  let left = 0, recent = 0, first = Infinity;
  for (const t of tickets) {
    if (!isDone(t)) {
      if (isBuildable(t)) left++;
      continue;
    }
    let log = "";
    try { log = readFileSync(join(fd, "evidence", t.number, "recheck.log"), "utf8"); } catch { continue; } // older tickets have no log
    const stamp = log.split("\n").filter((l) => l.startsWith("# recheck ")).at(-1)?.split(/\s+/)[2];
    const at = stamp && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(stamp) ? Math.trunc(new Date(stamp).getTime() / 1000) : NaN; // local time, as date -j read it
    if (Number.isNaN(at) || now - at >= 86400) continue;
    recent++;
    first = Math.min(first, at);
  }
  const span = now - first;
  const minutes = left > 0 && recent >= 2 && span > 0 ? Math.trunc(Math.trunc((left * span) / recent) / 60) : null;
  // next: the epoch second time alone next changes minutes (the minute rolls over, or the oldest done ticket leaves the
  // 24 h window), null when it cannot; the Board rereads then instead of polling
  const roll = minutes === null ? first + 1 : first + Math.ceil((60 * (minutes + 1) * recent) / left);
  return { left, recent, minutes, next: left > 0 && recent >= 2 ? Math.min(roll, first + 86400) : null };
}

function etaLine(e: ReturnType<typeof eta>): string {
  if (e.left === 0) return "ETA: no buildable ticket left (final gates, or waiting on needs-human)";
  if (e.minutes !== null) return `ETA: ~${e.minutes} min for ${e.left} buildable tickets at the last 24 h pace (${e.recent} done), final gates not included`;
  return `ETA: unknown, fewer than 2 tickets done in the last 24 h (${e.left} buildable left)`;
}

function load(dir: string) {
  const fd = resolve(dir);
  const issues = existsSync(join(fd, "issues")) ? join(fd, "issues") : fd;
  const names = readdirSync(issues)
    .filter((n) => /^[0-9].*\.md$/.test(n) && statSync(join(issues, n)).isFile())
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // byte order, as the shell glob listed them
  const tickets = names.map((n) => parse(join(issues, n)));
  // blockers compare as numbers: "Blocked by: 5" waits on 05-*.md
  const doneNums = new Set(tickets.filter(isDone).map((t) => Number(t.number)));
  const frontier = tickets.filter((t) => isBuildable(t) && t.blockers.every((b) => doneNums.has(Number(b)))).map((t) => t.number);
  const done = tickets.filter(isDone).length;
  const featureDir = basename(fd) === "issues" ? dirname(fd) : fd;
  return {
    feature: basename(featureDir),
    tickets,
    counts: {
      done,
      total: tickets.length,
      ready: frontier.length,
      blocked: tickets.length - done - frontier.length,
      needsHuman: tickets.filter((t) => /human/i.test(t.status)).length,
    },
    frontier,
    eta: eta(featureDir, tickets),
  };
}

function table(s: ReturnType<typeof load>): string {
  const row = (n: string, st: string, r: string, b: string) => `${n.padEnd(4)} ${st.padEnd(16)} ${r.padEnd(24)} ${b}`;
  const out = [row("NN", "STATUS", "REPO", "BLOCKED-BY")];
  for (const t of s.tickets) out.push(row(t.number, t.status, t.repo ?? "-", t.blockers.join(",") || "none"));
  out.push("---");
  const c = s.counts;
  out.push(`done ${c.done} / ${c.total}   ready(frontier): ${s.frontier.join(" ") || "none"}   blocked: ${c.blocked}`);
  return out.join("\n") + "\n";
}

const [mode, dir] = process.argv.slice(2);
if (!["table", "frontier", "json", "eta"].includes(mode ?? "") || !dir) {
  process.stderr.write("usage: node status.ts table|frontier|json|eta <feature-dir>\n");
  process.exit(2);
}
const s = load(dir);
const out = { table: () => table(s), json: () => JSON.stringify(s, null, 2) + "\n", eta: () => etaLine(s.eta) + "\n", frontier: () => s.frontier.map((n) => n + "\n").join("") };
process.stdout.write(out[mode as keyof typeof out]());
