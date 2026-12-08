// The pi subagent sessions written in the last 2 h, for grind.sh live: agent, parent session, age of its last entry,
// its last tool call. pi saves them as <dir>/<parent session id>/<time>_<agent>-<rand>.jsonl.
//
// usage: node subagents.ts <sessions dir> | --selftest
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const WINDOW_MS = 2 * 3600_000;
const cut = (s: string, n: number) => [...s].slice(0, n).join("");
const pad = (s: string, n: number, right = false) => {
  const p = " ".repeat(Math.max(0, n - [...s].length));
  return right ? p + s : s + p;
};

type Row = { age: number | null; agent: string; parent: string; tool: string };

function row(file: string, now: number): Row {
  const b = basename(file);
  const agent = b.slice(b.indexOf("_") + 1).replace(/(-[0-9a-f]{8})?\.jsonl$/, "");
  let last: string | null = null, tool = "-";
  for (const line of readFileSync(file, "utf8").split("\n")) {
    let o;
    try { o = JSON.parse(line); } catch { continue; } // a line still being written
    if (!o || typeof o !== "object") continue;
    if ("timestamp" in o) last = o.timestamp;
    for (const c of o.message?.content ?? []) {
      if (c?.type !== "toolCall") continue;
      const a = c.arguments ?? {};
      const s = typeof a.command === "string" ? a.command : JSON.stringify(a);
      tool = `${c.name ?? "?"}: ${cut(s.split(/\s+/).filter(Boolean).join(" "), 80)}`;
    }
  }
  const ms = last === null ? NaN : now - Date.parse(last);
  return { age: Number.isNaN(ms) ? null : Math.floor(ms / 60000), agent, parent: cut(basename(dirname(file)), 12), tool };
}

function list(dir: string, now = Date.now()): string {
  let names: string[];
  try { names = readdirSync(dir, { recursive: true }) as string[]; } catch { return ""; }
  const rows = names.filter((n) => n.endsWith(".jsonl")).map((n) => join(dir, n))
    .filter((f) => { try { return now - statSync(f).mtimeMs < WINDOW_MS; } catch { return false; } })
    .map((f) => row(f, now));
  rows.sort((x, y) => (x.age ?? Infinity) - (y.age ?? Infinity)); // newest first, an unknown age last
  return rows.map((r) => `${pad(r.agent, 16)} parent ${pad(r.parent, 12)} last entry ${pad(r.age === null ? "?" : String(r.age), 4, true)} min ago  ${r.tool}\n`).join("");
}

function selftest(): void {
  const t = mkdtempSync(join(tmpdir(), "subagents-"));
  const fails: string[] = [];
  try {
    const now = Date.now(), iso = (minAgo: number) => new Date(now - minAgo * 60000).toISOString();
    const put = (rel: string, lines: unknown[], mtimeMinAgo = 0) => {
      const f = join(t, rel);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
      const at = (now - mtimeMinAgo * 60000) / 1000;
      utimesSync(f, at, at);
    };
    const call = (min: number, name: string, args: unknown) => ({ type: "message", timestamp: iso(min), message: { role: "assistant", content: [{ type: "toolCall", name, arguments: args }] } });
    put("0199abcd-parent/2026-12-07T08-00-00-000Z_implementer-1a2b3c4d.jsonl", [
      { type: "session", timestamp: iso(30) }, call(20, "read", { path: "a.ts" }), "{broken", call(5, "bash", { command: `go   test\n./x ${"y".repeat(100)}` })]);
    put("0199abcd-parent/2026-12-07T08-10-00-000Z_reviewer-0f0f0f0f.jsonl", [call(1, "edit", { path: "b.ts", edits: [{ oldText: "a" }] })]);
    put("0299/2026-12-07T09-00-00-000Z_judge.jsonl", [{ type: "session" }]);
    put("0399/2026-12-07T01-00-00-000Z_old-aaaaaaaa.jsonl", [call(200, "bash", { command: "ls" })], 121);
    const got = list(t, now).split("\n").filter(Boolean);
    const want = [
      `reviewer         parent 0199abcd-par last entry    1 min ago  edit: {"path":"b.ts","edits":[{"oldText":"a"}]}`,
      `implementer      parent 0199abcd-par last entry    5 min ago  bash: ${cut(`go test ./x ${"y".repeat(100)}`, 80)}`,
      "judge            parent 0299         last entry    ? min ago  -",
    ];
    if (got.join("\n") !== want.join("\n")) fails.push(`listing:\n${got.join("\n")}\nwant:\n${want.join("\n")}`);
    if (list(join(t, "missing")) !== "") fails.push("a missing dir prints nothing");
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
  if (fails.length) {
    console.log(fails.join("\n"));
    process.exit(1);
  }
  console.log("selftest ok");
}

const [arg] = process.argv.slice(2);
if (arg === "--selftest") selftest();
else if (arg && !arg.startsWith("-")) process.stdout.write(list(arg));
else {
  process.stderr.write("usage: node subagents.ts <sessions dir> | --selftest\n");
  process.exit(2);
}
