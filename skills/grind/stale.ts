// Tests that still assert text a ticket removed from the code, and whether the ticket's targeted set runs them.
//
// A run changed user-visible strings, routes and locale values in its tickets while the tests and journeys asserting the
// old text stayed out of each ticket's targeted set: the final full suite found 5 server tests, 9 console tests and 10
// journeys red on the old rule, two extra waves (an 86-ticket run, retro 2026-12-13; the same class on 2026-12-05). The
// implementer's prose rule ("grep the tests for the old value") had failed, so grind.sh stale and recheck run this.
//
//   stale.ts <repo> <base> <tip> --tests <file> --evidence <dir> --decisions <file> [--other <repo dir>=<ref>]...
//
// Old text: string literals ("...", '...', `...` without ${}), text between tags (>text<) and locale keys on the lines
// the ticket removed (<base>...<tip>, test, doc, lock and generated files aside), plus each run of two or more words a
// changed literal lost against its paired new line; kept only when it is gone from the repo's code at <tip> (test and
// Markdown files aside), since text still shipped keeps its tests right.
// A test file of the repo at <tip> holding one outside a comment line is covered when the targeted commands (--tests) name its path, its file
// name or its directory; a journey (journeys/) also when the ticket's evidence dir names it, since recheck skips journeys.
// A test file of another repo (its integration branch) is covered by a DECISIONS.md follow-up line naming its file.
// Prints each test file with its first hit and whether it is covered; exit 1 when one is not, 0 otherwise.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { escapeRe } from "../../hooks/overrides.ts";

const TESTS = [
  ":(glob)**/e2e/**", ":(glob)**/journeys/**", ":(glob)**/__tests__/**", ":(glob)**/*.test.*", ":(glob)**/*.spec.*",
  ":(glob)**/*_test.go", ":(glob)**/androidTest/**", ":(glob)**/src/test/**",
];
const isTest = (p: string) => /(^|\/)(e2e|journeys|__tests__|androidTest)\//.test(p) || /(^|\/)src\/test\//.test(p)
  || /\.(test|spec)\.[^/]+$/.test(p) || /_test\.go$/.test(p);
const notCode = (p: string) => isTest(p) || /(^|\/)(generated|dist|build|vendor|node_modules|\.scratch)\//.test(p)
  || /(\.lock|-lock\.json|-lock\.yaml|go\.sum|\.snap|\.min\.\w+|\.svg|\.map|\.md|\.mdx)$/.test(p);
const LOCALE = /(^|\/)(i18n|locales?|lang|strings|translations?)(\/|\.)|\.json$/i;

function git(repo: string, args: string[], ok = [0]): string {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (!ok.includes(r.status ?? -1)) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim() || `exit ${r.status}`}`);
  return r.stdout;
}

const good = (s: string) => {
  const t = s.trim();
  return [...t].length >= 4 && [...t].length <= 300 && /\p{L}/u.test(t) ? [t] : [];
};

export function literals(line: string, path: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`([^`$]*)`/g)) out.push(...good((m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, "$1")));
  for (const m of line.matchAll(/>([^<>{}]+)</g)) out.push(...good(m[1]));
  if (LOCALE.test(path)) {
    const k = line.match(/^\s*["']?([A-Za-z_][\w.-]{3,})["']?\s*:/);
    if (k) out.push(k[1]);
  }
  return out;
}

// The runs of two or more words the old line has and the new one lost (a longest common subsequence of words).
export function lostRuns(old: string, now: string): string[] {
  const a = old.trim().split(/\s+/), b = now.trim().split(/\s+/);
  const L = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const runs: string[] = [];
  let run: string[] = [];
  const flush = () => {
    const t = run.join(" ").replace(/^[\s"'`(,.;:]+|[\s"'`),.;:]+$/g, "");
    if (run.length >= 2) runs.push(...good(t));
    run = [];
  };
  for (let i = 0, j = 0; i < a.length;) {
    if (j < b.length && a[i] === b[j]) { flush(); i++; j++; }
    else if (j < b.length && L[i][j + 1] >= L[i + 1][j]) j++;
    else run.push(a[i++]);
  }
  flush();
  return runs;
}

export function oldText(diff: string): Set<string> {
  const out = new Set<string>();
  let path = "", rem: string[] = [], add: string[] = [];
  const hunk = () => {
    if (!notCode(path)) {
      rem.forEach((l, i) => {
        const lits = literals(l, path);
        for (const x of lits) out.add(x);
        // only words inside a literal: a reworded code comment is no text a test asserts (it matched test comments)
        if (i < add.length) for (const x of lostRuns(l, add[i])) if (lits.some((y) => y.includes(x))) out.add(x);
      });
    }
    rem = []; add = [];
  };
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) { hunk(); path = l.replace(/^diff --git a\/.* b\//, ""); }
    else if (l.startsWith("@@")) hunk();
    else if (l.startsWith("-") && !l.startsWith("---")) rem.push(l.slice(1));
    else if (l.startsWith("+") && !l.startsWith("+++")) add.push(l.slice(1));
  }
  hunk();
  return out;
}

type Hit = { repo: string; own: boolean; path: string; line: string; text: string };

// Test lines at <ref> holding any of the texts: one git grep -F over every text.
function testHits(repo: string, ref: string, texts: string[], tmp: string): { path: string; line: string; content: string }[] {
  if (!texts.length) return [];
  const pf = join(tmp, "patterns");
  writeFileSync(pf, texts.join("\n") + "\n");
  const out = git(repo, ["grep", "-F", "-n", "-I", "--no-color", "-f", pf, ref, "--", ...TESTS], [0, 1]);
  return out.split("\n").filter(Boolean).map((l) => {
    const m = l.slice(ref.length + 1).match(/^(.*?):(\d+):(.*)$/)!;
    return { path: m[1], line: m[2], content: m[3] };
  }).filter((h) => !/^\s*(\/\/|\/\*|\*|#)/.test(h.content)); // a comment asserts nothing
}

function shipped(repo: string, ref: string, text: string): boolean {
  const ex = [...TESTS.map((p) => p.replace(":(glob)", ":(exclude,glob)")), ":(exclude,glob)**/*.md", ":(exclude,glob)**/*.mdx"];
  return spawnSync("git", ["-C", repo, "grep", "-q", "-F", "-I", "-e", text, ref, "--", ".", ...ex]).status === 0;
}

function readAll(p: string): string {
  if (!existsSync(p)) return "";
  if (!statSync(p).isDirectory()) return readFileSync(p, "utf8");
  return readdirSync(p).map((n) => readAll(join(p, n))).join("\n");
}

export function covered(h: Hit, tests: string, evidence: string, decisions: string): boolean {
  const name = basename(h.path), dir = dirname(h.path);
  if (!h.own) return decisions.split("\n").some((l) => /follow-up for/i.test(l) && l.includes(name));
  // a one-segment directory only as ./dir: a bare word such as e2e is a script name ("pnpm e2e") as often as a path
  const d = dir.includes("/") ? `(?:\\./)?${escapeRe(dir)}` : `\\./${escapeRe(dir)}`;
  const named = (t: string) => t.includes(h.path) || t.includes(name)
    || (dir !== "." && new RegExp(`(^|[\\s'"=])${d}(/\\.\\.\\.)?/?(?=[\\s'"]|$)`, "m").test(t));
  return named(tests) || (/(^|\/)journeys\//.test(h.path) && named(evidence));
}

export function run(a: string[]): { out: string; code: number } {
  const [repo, base, tip] = a;
  const opt = (k: string) => a.flatMap((x, i) => (x === k && a[i + 1] !== undefined ? [a[i + 1]] : []));
  const tmp = mkdtempSync(join(tmpdir(), "stale-"));
  try {
    const texts = [...oldText(git(repo, ["diff", "--no-color", "--no-ext-diff", "--no-renames", "-U0", `${base}...${tip}`]))];
    const live = new Map<string, boolean>();
    const gone = (t: string) => (live.has(t) ? !live.get(t) : (live.set(t, shipped(repo, tip, t)), !live.get(t)));
    const hits: Hit[] = [];
    const scan = (r: string, ref: string, own: boolean) => {
      const seen = new Set<string>();
      for (const l of testHits(r, ref, texts, tmp)) {
        if (seen.has(l.path)) continue;
        const t = texts.filter((x) => l.content.includes(x)).sort((x, y) => y.length - x.length).find(gone);
        if (t) { seen.add(l.path); hits.push({ repo: basename(r), own, path: l.path, line: l.line, text: t }); }
      }
    };
    scan(repo, tip, true);
    for (const o of opt("--other")) {
      const i = o.lastIndexOf("=");
      scan(o.slice(0, i), o.slice(i + 1), false);
    }
    if (!hits.length) return { out: "", code: 0 };
    const tests = readAll(opt("--tests")[0] ?? ""), ev = readAll(opt("--evidence")[0] ?? ""), dec = readAll(opt("--decisions")[0] ?? "");
    let bad = 0;
    const lines = hits.map((h) => {
      const c = covered(h, tests, ev, dec);
      if (!c) bad++;
      const where = `${h.own ? "" : `[${h.repo}] `}${h.path}:${h.line}`;
      const quote = `"${[...h.text].slice(0, 70).join("")}${[...h.text].length > 70 ? "..." : ""}"`;
      return `  ${where} asserts ${quote} - ${c ? "covered" : h.own ? (/(^|\/)journeys\//.test(h.path) ? "MISSING: run it and prove it in the evidence dir" : "MISSING from the targeted commands") : `MISSING: a DECISIONS.md "follow-up for ${h.repo}" line naming ${basename(h.path)}`}`;
    });
    return { out: [`${hits.length} test file(s) still assert text this ticket removed from the code (${bad} not covered):`, ...lines].join("\n"), code: bad ? 1 : 0 };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function selftest(): number {
  let bad = 0;
  const ok = (what: string, c: boolean, got?: unknown) => {
    if (!c) bad++;
    console.log(`${c ? "ok  " : "FAIL"} ${what}${c ? "" : `: ${JSON.stringify(got)}`}`);
  };
  ok("literals: quotes, escaped quotes, tag text, a locale key; short or letterless ones dropped",
    JSON.stringify(literals(`  storedKey: "The provider refused this account's \\"key\\"", x: 'ab', n: '1234', <b>Retry now</b>`, "src/i18n/en.ts"))
      === JSON.stringify([`The provider refused this account's "key"`, "Retry now", "storedKey"]), literals(`  storedKey: "The provider refused this account's \\"key\\"", x: 'ab', n: '1234', <b>Retry now</b>`, "src/i18n/en.ts"));
  // the shape of a real line pair of an 86-ticket run, whose old words stayed asserted in a journey
  const r = lostRuns("'A chat is Handed off when the bot calls the transfer_agent tool, when the relay hands it to a person.',",
    "'A chat is Handed off when the bot asks for a person, when the relay hands it to a person.',");
  ok("lostRuns: the words a changed sentence lost", r.some((x) => x.includes("transfer_agent tool")), r);
  ok("oldText skips test, doc and generated files", oldText("diff --git a/e2e/a.spec.ts b/e2e/a.spec.ts\n@@ -1 +1 @@\n-'Old title here'\ndiff --git a/README.md b/README.md\n@@ -1 +1 @@\n-'Old title here'\ndiff --git a/src/api/generated/x.ts b/src/api/generated/x.ts\n@@ -1 +1 @@\n-'Old title here'\n").size === 0);
  ok("covered: path, file name or directory in the commands; a journey in the evidence; another repo by a follow-up",
    covered({ repo: "a", own: true, path: "internal/calllog/query_test.go", line: "1", text: "x" }, "GOWORK=off go test ./internal/calllog/ -run TestX", "", "")
    && !covered({ repo: "a", own: true, path: "e2e/a.spec.ts", line: "1", text: "x" }, "pnpm e2e e2e/b.spec.ts", "", "")
    && covered({ repo: "a", own: true, path: "journeys/j.spec.ts", line: "1", text: "x" }, "true", "journeys.sh a/journeys/j.spec.ts: 3 passed", "")
    && !covered({ repo: "a", own: true, path: "e2e/j.spec.ts", line: "1", text: "x" }, "true", "ran e2e/j.spec.ts", "")
    && covered({ repo: "web", own: false, path: "e2e/m.spec.ts", line: "1", text: "x" }, "", "", "- T:f#01 - follow-up for web: e2e/m.spec.ts asserts the old menu"));
  // end to end on a temp repo: a locale value changes, an e2e spec and a journey still assert it
  const t = mkdtempSync(join(tmpdir(), "stale-self-"));
  const g = (...x: string[]) => git(t, x);
  g("init", "-q", "-b", "main");
  mkdirSync(join(t, "src"));
  mkdirSync(join(t, "e2e"));
  mkdirSync(join(t, "journeys"));
  writeFileSync(join(t, "src/en.ts"), "export const en = {\n  title: 'Agents and their keys',\n  keep: 'Still shown text',\n}\n");
  writeFileSync(join(t, "e2e/a.spec.ts"), "// Agents and their keys, a comment\nexpect(page).toHaveText('Agents and their keys')\nexpect(page).toHaveText('Still shown text')\n");
  writeFileSync(join(t, "journeys/j.spec.ts"), "- heading: Agents and their keys\n");
  for (const [k, v] of Object.entries({ "user.name": "t", "user.email": "t@t", "commit.gpgsign": "false" })) g("config", k, v);
  g("add", "-A");
  g("commit", "-qm", "base");
  g("checkout", "-qb", "ticket");
  writeFileSync(join(t, "src/en.ts"), "export const en = {\n  title: 'Agents',\n  keep: 'Still shown text',\n}\n");
  g("commit", "-qam", "rename");
  writeFileSync(join(t, "tests.sh"), "pnpm e2e e2e/a.spec.ts\n");
  let x = run([t, "main", "ticket", "--tests", join(t, "tests.sh"), "--evidence", join(t, "ev"), "--decisions", join(t, "D.md")]);
  ok("a spec in the commands is covered, a journey not proven is missing; text still shipped is no hit",
    x.code === 1 && /e2e\/a\.spec\.ts:2 asserts "Agents and their keys" - covered/.test(x.out) && /journeys\/j\.spec\.ts:1 .* - MISSING: run it/.test(x.out) && !/Still shown/.test(x.out), x);
  mkdirSync(join(t, "ev"));
  writeFileSync(join(t, "ev/journeys.log"), "journeys.sh journeys/j.spec.ts: 1 passed\n");
  x = run([t, "main", "ticket", "--tests", join(t, "tests.sh"), "--evidence", join(t, "ev"), "--decisions", join(t, "D.md")]);
  ok("the journey proven in the evidence dir: exit 0", x.code === 0 && /2 test file/.test(x.out), x);
  rmSync(t, { recursive: true, force: true });
  console.log(bad ? `selftest: ${bad} failed` : "selftest ok");
  return bad ? 1 : 0;
}

if (import.meta.main) {
  const a = process.argv.slice(2);
  if (a[0] === "--selftest") process.exitCode = selftest();
  else if (a.length < 3) {
    console.error("usage: stale.ts <repo> <base> <tip> --tests <file> --evidence <dir> --decisions <file> [--other <repo dir>=<ref>]... | --selftest");
    process.exitCode = 2;
  } else {
    const r = run(a);
    if (r.out) console.log(r.out);
    process.exitCode = r.code;
  }
}
