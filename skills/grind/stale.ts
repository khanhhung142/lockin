// Tests that still assert text a ticket removed from the code, and whether the ticket's targeted set runs them.
//
// A run changed user-visible strings, routes and locale values in its tickets while the tests and journeys asserting the
// old text stayed out of each ticket's targeted set: the final full suite found 5 server tests, 9 console tests and 10
// journeys red on the old rule, two extra waves (an 86-ticket run, retro 2026-12-13; the same class on 2026-12-05). The
// implementer's prose rule ("grep the tests for the old value") had failed, so grind.sh stale and recheck run this.
//
//   stale.ts <repo> <base> <tip> [--range <base> <tip>]... --tests <file> --evidence <dir> --decisions <file>
//            [--other <repo dir>=<ref>]... [--upstream <base> <tip>]...
//
// --upstream: a range an upstream merge brought in (a sync ticket merged the moved release branch); the text it removed
// is the upstream's, whose own run tested it: a sync ticket was refused over 46 tests of the release's module rename.
//
// Old text: string literals ("...", '...', `...` without ${}), text between tags (>text<) and locale keys on the lines
// the ticket removed (<base>...<tip>, and each --range: a ticket merged twice, a fix round after its first merge, is
// checked over both; test, doc, lock and generated files aside), plus each fragment a changed literal lost against its
// paired new line (a run of words, a single word too: "price_missing" from "Calls are refused (price_missing)").
// A test line asserts a text when it holds it whole: a one-word text as a whole literal (quotes, tag or regex slashes
// around it), a longer one at word boundaries ("Later" is no hit in "Later system.").
// A hit counts only when its text is gone from the code (test and Markdown files aside) of the ticket's repo at <tip>
// and of the repo the test lives in, also as the output of a template or format string (`weights[${i}].weight`,
// "weights[%d].weight"), since text still shipped keeps its tests right; a lost fragment counts in the ticket's own
// repo even while it ships elsewhere, since the element that showed it no longer does (a row's "price_missing" moved
// into a paragraph left its row assertion red, an 86-ticket run); a false hit costs one more test in tests.sh.
// A test file of the repo at <tip> holding one outside a comment line is covered when a targeted command (--tests) that
// is no journeys.sh line names its repo-relative path or its directory; a journey (journeys/), which recheck skips, only
// when an evidence file other than tests.sh and recheck.log names its path (the run's command and log, or the
// acceptance.tsv row proving it).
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
  // a comment line holds no literal: two apostrophes in prose ("the agent's ... the tool's note") read as one; in Go a single quote is a rune, never a string
  if (/^\s*(\/\/|\/\*|\*)/.test(line)) return out;
  const q = path.endsWith(".go") ? /"((?:[^"\\]|\\.)*)"|(?!)()|`([^`$]*)`/g : /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`([^`$]*)`/g;
  for (const m of line.matchAll(q)) out.push(...good((m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, "$1")));
  for (const m of line.matchAll(/>([^<>{}]+)</g)) out.push(...good(m[1]));
  if (LOCALE.test(path)) {
    const k = line.match(/^\s*["']?([A-Za-z_][\w.-]{3,})["']?\s*:/);
    if (k) out.push(k[1]);
  }
  return out;
}

// The fragments the old line has and the new one lost: each run of words and punctuation (a longest common subsequence
// of those tokens) holding a word, as the old line writes it; a single word only when it reads as a code or a term
// (in brackets or quotes, or holding _, a digit or an inner capital): a plain word a sentence lost ('that') is rewording.
export function lostRuns(old: string, now: string): string[] {
  const tok = (s: string) => [...s.matchAll(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu)].map((m) => ({ t: m[0], i: m.index, e: m.index + m[0].length }));
  const a = tok(old), b = tok(now);
  const L = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i][j] = a[i].t === b[j].t ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const runs: string[] = [];
  let run: typeof a = [];
  const flush = () => {
    const words = run.filter((x) => /[\p{L}\p{N}_]/u.test(x.t));
    if (words.length > 1 || (words.length === 1 && (/^[(\[{"'`<]/.test(run[0].t) || /[_\d]|\p{Ll}\p{Lu}/u.test(words[0].t)))) runs.push(...good(old.slice(run[0].i, run.at(-1)!.e).replace(/^[\s"'`(,.;:]+|[\s"'`),.;:]+$/g, "")));
    run = [];
  };
  for (let i = 0, j = 0; i < a.length;) {
    if (j < b.length && a[i].t === b[j].t) { flush(); i++; j++; }
    else if (j < b.length && L[i][j + 1] >= L[i + 1][j]) j++;
    else run.push(a[i++]);
  }
  flush();
  return runs;
}

const SQL = /\b(SELECT|FROM|WHERE|JOIN|GROUP BY|ORDER BY|INSERT INTO|UPDATE|DELETE FROM)\b/;

// lost, when given, receives the fragments lostRuns found (they count while still shipped elsewhere, see the header).
export function oldText(diff: string, lost?: Set<string>): Set<string> {
  const out = new Set<string>();
  // a whole literal a line lost that the diff writes again as a whole literal elsewhere moved (a value into a shared
  // constant), so it is no lost fragment; a fragment of a longer label stays one
  const whole = new Set<string>(), added = new Set<string>();
  let path = "", rem: string[] = [], add: string[] = [];
  const hunk = () => {
    if (!notCode(path)) {
      for (const l of add) for (const x of literals(l, path)) added.add(x);
      const moved = new Set(add.map((l) => l.trim()));
      rem.forEach((l, i) => {
        const lits = literals(l, path);
        for (const x of lits) out.add(x);
        // only words inside a literal: a reworded code comment is no text a test asserts (it matched test comments);
        // a line the hunk adds again (indented anew) lost nothing, whatever line its index pairs it with
        // a fragment of SQL text is no text a test asserts (a rewritten query lost "created_at" and 9
        // gateway tests asserting the JSON field were flagged)
        if (i < add.length && !moved.has(l.trim())) for (const x of lostRuns(l, add[i])) if (lits.some((y) => y.includes(x) && !SQL.test(y))) { out.add(x); (lits.includes(x) ? whole : lost)?.add(x); }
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
  for (const x of whole) if (!added.has(x)) lost?.add(x);
  return out;
}

type Hit = { repo: string; own: boolean; path: string; line: string; text: string };

// Whether a test line holds the text whole (see the header); a substring inside a longer word or literal is no hit.
export function holds(line: string, t: string): boolean {
  const w = /[\p{L}\p{N}_]/u, lit = /["'`>\/]/, end = /["'`<\/]/;
  const multi = /\s/.test(t);
  for (let i = line.indexOf(t); i >= 0; i = line.indexOf(t, i + 1)) {
    const a = line[i - 1] ?? "", b = line[i + t.length] ?? "";
    if (multi ? !w.test(a) && !w.test(b) : lit.test(a) && end.test(b)) return true;
  }
  return false;
}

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

const CODE = [".", ...TESTS.map((p) => p.replace(":(glob)", ":(exclude,glob)")), ":(exclude,glob)**/*.md", ":(exclude,glob)**/*.mdx"];
// A template or format string's output as a pattern: `weights[${i}].weight` and "weights[%d].weight" both give
// /^weights\[.+?\]\.weight$/; null for a plain literal.
export function templateRe(lit: string): RegExp | null {
  const hole = /\$\{[^}]*\}|%[-+#0]*\d*(?:\.\d+)?[sdvqxXfgeEcbtTuoUp]/g;
  if (!hole.test(lit)) return null;
  const parts = lit.replace(/%%/g, "\u0000").split(hole).map((p) => escapeRe(p.replace(/\u0000/g, "%")));
  return new RegExp(`^${parts.join(".+?")}$`, "s");
}

export function shipped(repo: string, ref: string, text: string): boolean {
  if (spawnSync("git", ["-C", repo, "grep", "-q", "-F", "-I", "-e", text, ref, "--", ...CODE]).status === 0) return true;
  // the code may build it from a template: its literals on lines holding the text's longest run of letters
  const anchor = (text.match(/\p{L}{3,}/gu) ?? []).sort((a, b) => b.length - a.length)[0];
  if (!anchor) return false;
  const r = spawnSync("git", ["-C", repo, "grep", "-h", "-F", "-I", "-e", anchor, ref, "--", ...CODE], { encoding: "utf8", maxBuffer: 1 << 28 });
  for (const l of (r.stdout ?? "").split("\n")) {
    if (!l.includes("${") && !l.includes("%")) continue;
    for (const m of l.matchAll(/`([^`]*)`|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)) {
      const re = templateRe((m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, "$1"));
      if (re?.test(text)) return true;
    }
  }
  return false;
}

function readAll(p: string): string {
  if (!existsSync(p)) return "";
  if (!statSync(p).isDirectory()) return /\.(png|jpe?g|gif|webp|mp4|webm|zip|gz|apk|aab|pdf)$/i.test(p) ? "" : readFileSync(p, "utf8");
  return readdirSync(p).map((n) => readAll(join(p, n))).join("\n");
}

// tests: the targeted commands, one per line; evidence: the text of the evidence files that prove a journey (tests.sh
// and recheck.log left out: recheck skips a journeys.sh line, so naming one there proves nothing).
export function covered(h: Hit, tests: string, evidence: string, decisions: string): boolean {
  const name = basename(h.path), dir = dirname(h.path);
  if (!h.own) return decisions.split("\n").some((l) => /follow-up for/i.test(l) && l.includes(name));
  // the repo-relative path, after a repo or ./ prefix at most: a bare file name (index.test.tsx) is in many folders
  const p = new RegExp(`(^|[\\s'"=(]|${h.path.includes("/") ? "/" : "\\./"})${escapeRe(h.path)}(?=[\\s'":),]|$)`, "m");
  if (/(^|\/)journeys\//.test(h.path)) return p.test(evidence);
  // a one-segment directory only as ./dir: a bare word such as e2e is a script name ("pnpm e2e") as often as a path
  const d = dir.includes("/") ? `(?:\\./)?${escapeRe(dir)}` : `\\./${escapeRe(dir)}`;
  const inDir = new RegExp(`(^|[\\s'"=])${d}(/\\.\\.\\.)?/?(?=[\\s'"]|$)`, "m");
  return tests.split("\n").some((c) => !/journeys\.sh/.test(c) && (p.test(c) || (dir !== "." && inDir.test(c))));
}

export function run(a: string[]): { out: string; code: number } {
  const [repo, base, tip] = a;
  const opt = (k: string) => a.flatMap((x, i) => (x === k && a[i + 1] !== undefined ? [a[i + 1]] : []));
  const ranges = [[base, tip], ...a.flatMap((x, i) => (x === "--range" && a[i + 2] !== undefined ? [[a[i + 1], a[i + 2]]] : []))];
  const tmp = mkdtempSync(join(tmpdir(), "stale-"));
  try {
    const lost = new Set<string>();
    const diff = (b: string, t: string) => git(repo, ["diff", "--no-color", "--no-ext-diff", "--no-renames", "-U0", `${b}...${t}`]);
    const ups = a.flatMap((x, i) => (x === "--upstream" && a[i + 2] !== undefined ? [[a[i + 1], a[i + 2]]] : []));
    const upLost = new Set<string>(), upText = new Set(ups.flatMap(([b, t]) => [...oldText(diff(b, t), upLost)]));
    const texts = [...new Set(ranges.flatMap(([b, t]) => [...oldText(diff(b, t), lost)]))].filter((t) => !upText.has(t) && !upLost.has(t));
    for (const t of upText) lost.delete(t);
    for (const t of upLost) lost.delete(t);
    const live = new Map<string, boolean>();
    const ships = (r: string, ref: string, t: string) => {
      const k = `${r}\0${ref}\0${t}`;
      if (!live.has(k)) live.set(k, shipped(r, ref, t));
      return live.get(k)!;
    };
    const hits: Hit[] = [];
    const scan = (r: string, ref: string, own: boolean) => {
      const seen = new Set<string>();
      const gone = (t: string) => (own && lost.has(t)) || (!ships(repo, tip, t) && (own || !ships(r, ref, t)));
      for (const l of testHits(r, ref, texts, tmp)) {
        if (seen.has(l.path)) continue;
        const t = texts.filter((x) => holds(l.content, x)).sort((x, y) => y.length - x.length).find(gone);
        if (t) { seen.add(l.path); hits.push({ repo: basename(r), own, path: l.path, line: l.line, text: t }); }
      }
    };
    scan(repo, tip, true);
    for (const o of opt("--other")) {
      const i = o.lastIndexOf("=");
      scan(o.slice(0, i), o.slice(i + 1), false);
    }
    if (!hits.length) return { out: "", code: 0 };
    const evDir = opt("--evidence")[0] ?? "";
    const ev = existsSync(evDir) && statSync(evDir).isDirectory()
      ? readdirSync(evDir).filter((n) => n !== "tests.sh" && n !== "recheck.log").map((n) => readAll(join(evDir, n))).join("\n") : "";
    const tests = readAll(opt("--tests")[0] ?? ""), dec = readAll(opt("--decisions")[0] ?? "");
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
  const r1 = lostRuns("    refused: 'Calls are refused (price_missing)',", "    refused: 'Calls are refused',");
  ok("lostRuns: a single word a literal lost, its brackets cut", JSON.stringify(r1) === '["price_missing"]', r1);
  const r2 = lostRuns("'keep that path'", "'keep the path'");
  ok("lostRuns: a plain word a sentence lost is rewording, no fragment", r2.length === 0, r2);
  const mv = (more: string) => { const l = new Set<string>(); oldText(`diff --git a/c/w.go b/c/w.go\n@@ -1 +1 @@\n-var t = map[string]string{"": "normal", K: "handoff"}\n+var t = map[string]string{"": "normal", K: C}\n${more}`, l); return l; };
  ok("oldText: a whole literal moved into a constant the diff adds is no lost fragment; dropped outright it is",
    !mv('diff --git a/k/k.go b/k/k.go\n@@ -0,0 +1 @@\n+const C = "handoff"\n').has("handoff") && mv("").has("handoff"), [...mv("")]);
  const sq = new Set<string>();
  oldText('diff --git a/c/q.go b/c/q.go\n@@ -1 +1 @@\n-q := "(SELECT c.created_at FROM orders c WHERE c.id = ?"\n+q := "(SELECT m.id FROM items m WHERE m.at = ?"\n', sq);
  ok("literals: a comment line and a Go apostrophe pair hold none",
    literals("// the agent's note, the tool's note", "c/r.go").length === 0 && literals("x := f('a', \"Shown text\") // it's", "c/r.go").join() === "Shown text",
    [literals("// the agent's note, the tool's note", "c/r.go"), literals("x := f('a', \"Shown text\") // it's", "c/r.go")]);
  ok("oldText: a fragment a SQL literal lost is no lost fragment", !sq.has("created_at"), [...sq]);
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
  // naming a journey in tests.sh or recheck.log proves nothing: recheck skips journeys.sh lines (review of an 86-ticket run)
  rmSync(join(t, "ev/journeys.log"));
  writeFileSync(join(t, "ev/tests.sh"), ".agents/skills/verify/scripts/journeys.sh journeys/j.spec.ts\n");
  writeFileSync(join(t, "ev/recheck.log"), "skipped, journeys run at the final gates: journeys.sh journeys/j.spec.ts\n");
  writeFileSync(join(t, "tests.sh"), "pnpm e2e e2e/a.spec.ts\n.agents/skills/verify/scripts/journeys.sh journeys/j.spec.ts\n");
  x = run([t, "main", "ticket", "--tests", join(t, "tests.sh"), "--evidence", join(t, "ev"), "--decisions", join(t, "D.md")]);
  ok("a journey named only in tests.sh, the evidence dir's tests.sh or recheck.log is not covered", x.code === 1 && /journeys\/j\.spec\.ts:1 .* - MISSING: run it/.test(x.out), x);
  writeFileSync(join(t, "ev/acceptance.tsv"), "1\tjourneys.sh app/journeys/j.spec.ts GREEN on int 1a2b3c4\n");
  x = run([t, "main", "ticket", "--tests", join(t, "tests.sh"), "--evidence", join(t, "ev"), "--decisions", join(t, "D.md")]);
  ok("a journey proven by an acceptance.tsv row naming its path: covered", x.code === 0, x);
  // a bare file name is in many folders: src/features/b/index.test.tsx runs nothing of src/features/a/index.test.tsx
  ok("covered matches the repo-relative path, not a file name another folder shares",
    !covered({ repo: "a", own: true, path: "src/features/a/index.test.tsx", line: "1", text: "x" }, "pnpm vitest run src/features/b/index.test.tsx", "", "")
    && covered({ repo: "a", own: true, path: "src/features/a/index.test.tsx", line: "1", text: "x" }, "pnpm vitest run src/features/a/index.test.tsx", "", "")
    && !covered({ repo: "a", own: true, path: "src/a.test.ts", line: "1", text: "x" }, "journeys.sh src/a.test.ts", "", ""));

  // a one-word text is a hit only as a whole literal: admin ticket 07 removed the label "Later", and a server test's
  // "Later system." was flagged; a text the code still builds from a template is no hit (39r3: `weights[${i}].weight`,
  // fmt.Sprintf("weights[%d].weight", i)); another repo's test is a hit only when that repo's code lost the text too
  const o = mkdtempSync(join(tmpdir(), "stale-other-"));
  const go = (...y: string[]) => git(o, y);
  go("init", "-q", "-b", "main");
  for (const [k, v] of Object.entries({ "user.name": "t", "user.email": "t@t", "commit.gpgsign": "false" })) go("config", k, v);
  mkdirSync(join(o, "internal"));
  writeFileSync(join(o, "internal/a_test.go"), 'msg := "Later system."\nwant := "weights[0].weight"\nif got != "Agents and their keys" {}\nif got != "Shown by the server too" {}\n');
  writeFileSync(join(o, "internal/keys.go"), 'field(fmt.Sprintf("weights[%d].weight", i))\nconst s = "Shown by the server too"\n');
  go("add", "-A");
  go("commit", "-qm", "o");
  g("checkout", "-q", "main");
  writeFileSync(join(t, "src/f.ts"), "export const f = { later: 'Later', w: 'weights[0].weight', s: 'Shown by the server too' }\n");
  writeFileSync(join(t, "e2e/f.spec.ts"), "expect(x).toEqual(['weights[0].weight'])\nexpect(b).toHaveText('Later')\n");
  g("add", "-A");
  g("commit", "-qm", "f");
  g("checkout", "-qb", "t2");
  writeFileSync(join(t, "src/f.ts"), "export const f = { w: (i: number) => `weights[${i}].weight` }\n");
  g("commit", "-qam", "t2");
  x = run([t, "main", "t2", "--tests", join(t, "none.sh"), "--evidence", join(t, "none"), "--decisions", join(t, "D.md"), "--other", `${o}=main`]);
  ok("one word only as a whole literal; a text a template still builds, here or in the other repo, is no hit; another repo's test only when its code lost the text too",
    x.code === 1 && /e2e\/f\.spec\.ts:2 asserts "Later"/.test(x.out) && !/a_test\.go/.test(x.out) && !/weights/.test(x.out) && (x.out.match(/^  /gm) ?? []).length === 1, x);
  // a fix round merged after the first merge: the range of the first merge still counts (its removed text stays checked)
  g("checkout", "-q", "main");
  g("merge", "-q", "--no-ff", "-m", "merge t2", "t2");
  const m1 = g("rev-parse", "HEAD").trim();
  g("checkout", "-q", "t2");
  writeFileSync(join(t, "src/g.ts"), "export const g = 1\n");
  g("add", "-A");
  g("commit", "-qm", "fix round");
  x = run([t, m1, "t2", "--tests", join(t, "none.sh"), "--evidence", join(t, "none"), "--decisions", join(t, "D.md")]);
  const y = run([t, m1, "t2", "--range", `${m1}^1`, `${m1}^2`, "--tests", join(t, "none.sh"), "--evidence", join(t, "none"), "--decisions", join(t, "D.md")]);
  ok("--range adds an earlier merge's diff: the fix round alone finds nothing, with the first merge's range the old text is back",
    x.code === 0 && y.code === 1 && /"Later"/.test(y.out), [x, y]);
  // a code moved out of a row's label into a paragraph (a 12-ticket round): the row's test still asserts it, and the
  // code still ships in the paragraph; the fragment the label lost counts, in the ticket's own repo only
  g("checkout", "-q", "main");
  writeFileSync(join(t, "src/p.ts"), "export const p = {\n  refused: 'Calls are refused (price_missing)',\n  body: 'No price: calls are refused (price_missing).',\n}\n");
  writeFileSync(join(t, "e2e/prices.spec.ts"), "await expect(row).toContainText('price_missing')\n");
  writeFileSync(join(o, "internal/p_test.go"), 'want := "price_missing"\n');
  writeFileSync(join(o, "internal/p.go"), 'const code = "price_missing"\n');
  go("add", "-A");
  go("commit", "-qm", "p");
  g("add", "-A");
  g("commit", "-qm", "p");
  g("checkout", "-qb", "t3");
  writeFileSync(join(t, "src/p.ts"), "export const p = {\n  refused: 'Calls are refused',\n  body:\n    'No price: calls are refused with <code>price_missing</code>.',\n}\n");
  g("commit", "-qam", "t3");
  writeFileSync(join(t, "t3.sh"), "pnpm e2e e2e/other.spec.ts\n");
  x = run([t, "main", "t3", "--tests", join(t, "t3.sh"), "--evidence", join(t, "none"), "--decisions", join(t, "D.md"), "--other", `${o}=main`]);
  ok("a fragment a changed literal lost is a hit while the code still ships it elsewhere, in the ticket's own repo only",
    x.code === 1 && /e2e\/prices\.spec\.ts:1 asserts "price_missing" - MISSING from the targeted commands/.test(x.out) && !/p_test\.go/.test(x.out), x);
  // a sync ticket merged the moved release branch, which dropped a label itself: the upstream's removed text is no hit
  g("checkout", "-q", "main");
  writeFileSync(join(t, "src/r.ts"), "export const r = 'Release only label'\n");
  writeFileSync(join(t, "e2e/r.spec.ts"), "expect(b).toHaveText('Release only label')\n");
  g("add", "-A");
  g("commit", "-qm", "r");
  g("checkout", "-qb", "rel");
  writeFileSync(join(t, "src/r.ts"), "export const r = 1\n");
  g("commit", "-qam", "release drops the label");
  g("checkout", "-q", "main");
  g("checkout", "-qb", "sync");
  g("merge", "-q", "--no-ff", "-X", "theirs", "-m", "sync", "rel");
  x = run([t, "main", "sync", "--tests", join(t, "none.sh"), "--evidence", join(t, "none"), "--decisions", join(t, "D.md")]);
  const u = run([t, "main", "sync", "--upstream", "main", "rel", "--tests", join(t, "none.sh"), "--evidence", join(t, "none"), "--decisions", join(t, "D.md")]);
  ok("--upstream drops the text the merged release branch removed", x.code === 1 && /"Release only label"/.test(x.out) && u.code === 0, [x, u]);
  rmSync(o, { recursive: true, force: true });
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
