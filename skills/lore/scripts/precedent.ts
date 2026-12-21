#!/usr/bin/env node
// precedent.ts - earlier answers (Precedents) for a new question, from the current project's Realm.
//
//   precedent.ts <terms>...              up to three records containing every term: the user's answered questions
//                                        first, newest first, then agent decisions in the places left, newest first
//   precedent.ts deps Q:<feature>#<n>    every record citing that question (cites) and every Reversal of it (reverses)
//   precedent.ts check <feature-dir>    each Reversal in the dir's QUESTIONS.md that omits a record deps reports for the
//                                        question it reverses, or reverses a question not found; exit 1 (grind.sh check)
//   precedent.ts --selftest
//
// Records are the `.scratch/<feature>/QUESTIONS.md` and `DECISIONS.md` files of a project, read as plain text.
// The current project is the git toplevel of the working directory (the working directory outside git), a worktree
// copy resolved to the folder above its `.worktrees`; never an ancestor found by its `.scratch`.
// Realms come from ~/.agents/lockin/realms.json, {"<realm>": ["<folder>", ...]}, a relative folder taken from the
// config's own folder; a project belongs to the Realm whose folder contains it (the deepest one when folders nest), and
// a Realm folder inside a git repo decides the Realm of what it holds. Folders compare by their real on-disk path, so a
// folder typed in another letter case is the same folder. The search covers every project in that Realm;
// a project in no Realm, or no config, searches only itself. `.worktrees` copies are never read.
// In a multi-repo project with no Realm config, run it from the project folder (or add a Realm): from inside one repo
// it sees only that repo's records.
// Read-only; prints nothing and exits 0 when nothing matches.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { escapeRe } from "../../../hooks/overrides.ts";
import { fold } from "./fold.ts";
import { answersHeading } from "../../grind/questions.ts";

const USAGE =
  "usage: precedent.ts <terms>... | deps Q:<feature>#<n> | check <feature-dir> | --selftest\n" +
  "  In a multi-repo project with no Realm config, run it from the project folder (or add a Realm): from inside one repo\n" +
  "  it sees only that repo's records.\n";
const CAP = 3;
const RECORD_FILES = [["QUESTIONS.md", "Q"], ["DECISIONS.md", "D"]] as const;
const DATE = /\b(20\d\d-\d\d-\d\d)\b/;
// An answer on a record's own lines: `-> ...` or `Answer: ...` / `Answer (who, date): ...`.
const ANSWER = /(^|\s)->\s|\banswer\b(\s*\([^)]*\))?\s*:/i;
// An answer's own date: right after its `->`, or inside its `Answer (...)`; a date elsewhere in its text is content.
const ANSWER_DATE = /(?:^|\s)->\s*(20\d\d-\d\d-\d\d)\b|\banswer\b\s*\([^)]*?\b(20\d\d-\d\d-\d\d)\b[^)]*\)/i;
// `reverses Q:<feature>#<n>` in any letter case, with an optional colon or brackets (`Reverses: [Q:billing#2]`).
const REVERSES = /\breverses\b\s*:?\s*\[?\s*([Qq]:[\w.-]+#[1-9]\d*)(?!\d)/gi;
// Folders never holding a project's own `.scratch` worth reading: dependencies, build output, worktree copies.
const SKIP = new Set(["node_modules", "vendor", "dist", "build", "target", "Pods"]);
// shortcut: projects deeper than this below a Realm folder are not found; raise it if a Realm nests deeper.
const MAX_DEPTH = 6;

type Rec = {
  file: string;
  kind: "Q" | "D"; // the user's answer (QUESTIONS.md) or an agent decision (DECISIONS.md)
  line: number; // 1-based line where the record starts
  link: string | null; // Q:<feature>#<n> or a leading T:<feature>#<NN>
  project: string; // the project folder whose .scratch holds the file
  date: string; // YYYY-MM-DD from the answer's own date or its section heading, "" when undated
  answer: string; // the line shown to the user
  answered: boolean;
  text: string; // every line of the record, its Answers-section answer included
  mtime: number;
};

function main(argv: string[]): number {
  if (argv[0] === "--selftest") return selftest();
  if (argv[0] === "deps") {
    const id = argv[1] ?? "";
    if (argv.length !== 2 || !/^Q:[\w.-]+#\d+$/.test(id)) {
      process.stderr.write(USAGE);
      return 2;
    }
    const root = projectRoot(process.cwd());
    for (const d of deps(id, scope(root, real(process.cwd())), root)) process.stdout.write(`${d.kind}\t${d.ref}\t${d.rec.answer}\n`);
    return 0;
  }
  if (argv[0] === "check") {
    if (argv.length !== 2 || !fs.existsSync(argv[1])) {
      process.stderr.write(USAGE);
      return 2;
    }
    return checkReversals(argv[1]);
  }
  // Whole words of the folded text, so "dai" never matches "daily".
  const terms = argv.map(fold).filter(Boolean).map((t) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(t)}(?![\\p{L}\\p{N}])`, "u"));
  if (!terms.length) {
    process.stderr.write(USAGE);
    return 2;
  }
  const hits = scope(projectRoot(process.cwd()), real(process.cwd()))
    .filter((r) => r.answered && terms.every((t) => t.test(fold(r.text))))
    .sort((a, b) => Number(a.kind === "D") - Number(b.kind === "D") || Number(!a.date) - Number(!b.date) || b.date.localeCompare(a.date) || b.mtime - a.mtime || b.line - a.line)
    .slice(0, CAP);
  for (const r of hits) process.stdout.write(`${r.date ? r.date + " " : ""}${r.link ? r.link + " " : ""}${where(r)} - ${r.answer}\n`);
  return 0;
}

const reversed = (text: string) => [...text.replace(/`[^`]*`/g, " ").matchAll(REVERSES)].map((m) => m[1]).filter((id) => id.startsWith("Q:"));

// The projects of recs holding the question id; the one it names from root is root's own when root holds it, else the
// only holder, else none (ambiguous: several projects of the Realm share the feature name).
function holders(id: string, recs: Rec[], root: string) {
  const all = [...new Set(recs.filter((r) => r.link === id).map((r) => r.project))].sort();
  return { all, target: all.includes(root) ? root : all.length === 1 ? all[0] : null };
}

// Every record citing id (cites) or reversing it (reverses), by Link ID, else file:line. A record means its own project's
// question when its project holds one, else the only holder's; when that cannot be told, it is kept and reported.
function deps(id: string, recs: Rec[], root: string) {
  const cite = new RegExp(`${escapeRe(id)}(?!\\d)`);
  const h = holders(id, recs, root);
  if (!h.all.length) process.stderr.write(`precedent: ${id} not found in this Realm (dangling link)\n`);
  else if (!h.target) process.stderr.write(`precedent: ${id} names a question in several projects of this Realm (${h.all.map(tilde).join(", ")}); every record citing it is listed\n`);
  const out: { kind: string; ref: string; rec: Rec }[] = [];
  for (const r of recs) {
    if (r.link === id || !cite.test(r.text)) continue;
    const means = h.all.includes(r.project) ? r.project : h.all.length === 1 ? h.all[0] : null;
    if (h.target && means && means !== h.target) continue;
    const ref = r.link ?? where(r);
    if (h.target && !means) process.stderr.write(`precedent: ${ref} cites ${id}, which names a question in several projects of this Realm; listed in case it means this one\n`);
    out.push({ kind: reversed(r.text).includes(id) ? "reverses" : "cites", ref, rec: r });
  }
  return out;
}

// A Reversal is a QUESTIONS.md item whose text carries `reverses Q:<feature>#<n>`, outside inline code; it must list
// every other record deps reports for that question that existed before it (an earlier line of the same file, or a date
// not after its own; an undated one counts), so the user decides on each one, while a record written later never
// fails an old Reversal. A dependent with a Link ID is listed by it; one without, by its file:line or a quoted phrase of
// its text ("..."), since its line number moves.
// The dir's own files are read, not the main checkout's copy, since a feature dir may live in an integration worktree.
function checkReversals(dir: string): number {
  const d = real(dir);
  const feature = path.basename(d);
  const root = ownProject(path.dirname(path.dirname(d)));
  const mainCopy = path.join(root, ".scratch", feature) + path.sep;
  const recs = scope(root, root).filter((r) => !r.file.startsWith(mainCopy));
  for (const [name, kind] of RECORD_FILES) if (fs.existsSync(path.join(d, name))) recs.push(...parse(path.join(d, name), feature, kind, root));
  const out: string[] = [];
  for (const r of recs) {
    if (r.kind !== "Q" || path.dirname(r.file) !== d) continue;
    const text = r.text.replace(/`[^`]*`/g, " ");
    const quotes = [...text.matchAll(/"([^"]{4,})"/g)].map((m) => fold(m[1]));
    const me = r.link ?? where(r);
    for (const id of reversed(r.text)) {
      const h = holders(id, recs, root);
      if (!h.all.length) {
        out.push(`QUESTIONS.md:${r.line}: ${me} reverses ${id}, which is not found in this project or its Realm`);
        continue;
      }
      if (!h.target) {
        out.push(`QUESTIONS.md:${r.line}: ${me} reverses ${id}, which names a question in several projects of this Realm (${h.all.map(tilde).join(", ")}); ask the user which one it means`);
        continue;
      }
      const before = (x: Rec) => (x.file === r.file ? x.line < r.line : !x.date || !r.date || x.date <= r.date);
      const listed = (x: Rec, ref: string) => new RegExp(`${escapeRe(ref)}(?!\\d)`).test(text) || (!x.link && quotes.some((q) => fold(x.text).includes(q)));
      const missing = [...new Set(deps(id, recs, root).filter((x) => x.rec !== r && before(x.rec) && !listed(x.rec, x.ref)).map((x) => x.ref))].sort();
      if (missing.length) out.push(`QUESTIONS.md:${r.line}: ${me} reverses ${id} but does not list ${missing.join(", ")}`);
    }
  }
  for (const l of out) process.stdout.write(l + "\n");
  return out.length ? 1 : 0;
}

const where = (r: Rec) => `${tilde(r.file)}:${r.line}`;
const tilde = (p: string) => {
  const h = os.homedir();
  return p.startsWith(h + path.sep) ? "~" + p.slice(h.length) : p;
};
// The native realpath returns the on-disk letter case, so a folder typed in another case compares equal.
const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);

// ---- scope: the projects whose records this project may see ----

// here: the working folder, whose deepest Realm folder decides the Realm even inside a git repo that is the project.
function scope(root: string, here: string): Rec[] {
  const realms = loadRealms();
  const mine = realmOf(inside(here, root) && !here.split(path.sep).includes(".worktrees") ? here : root, realms);
  const projects = new Set<string>([root]);
  if (mine) {
    for (const [name, folder] of realms) if (name === mine) walk(folder, 0, projects);
    for (const p of projects) if (realmOf(p, realms) !== mine) projects.delete(p);
  }
  const recs: Rec[] = [];
  for (const p of projects) {
    const scratch = path.join(p, ".scratch");
    let features: fs.Dirent[] = [];
    try {
      features = fs.readdirSync(scratch, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of features) {
      if (!f.isDirectory() || f.name.startsWith(".")) continue;
      for (const [name, kind] of RECORD_FILES) {
        const file = path.join(scratch, f.name, name);
        if (fs.existsSync(file)) recs.push(...parse(file, f.name, kind, p));
      }
    }
  }
  return recs;
}

// The git toplevel of cwd, or cwd outside git; a worktree copy (`<project>/.worktrees/...`) resolves to its project.
// Never an ancestor holding a `.scratch`: that ancestor may be another project, in another Realm or none.
function projectRoot(cwd: string): string {
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  return ownProject(git.status === 0 && git.stdout.trim() ? git.stdout.trim() : cwd);
}
const ownProject = (dir: string) => {
  const p = real(dir).split(path.sep);
  const wt = p.indexOf(".worktrees");
  return (wt > 0 ? p.slice(0, wt) : p).join(path.sep);
};

// [realm, folder] pairs; a missing or broken config means no Realms, so every project sees only itself.
function loadRealms(): [string, string][] {
  const file = path.join(os.homedir(), ".agents/lockin/realms.json");
  if (!fs.existsSync(file)) return [];
  try {
    const cfg = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const out: [string, string][] = [];
    for (const [name, folders] of Object.entries(cfg)) {
      if (!Array.isArray(folders)) throw new Error(`realm ${name} is not a list of folders`);
      for (const f of folders) out.push([name, real(path.resolve(path.dirname(file), String(f).replace(/^~(?=\/|$)/, os.homedir())))]);
    }
    return out;
  } catch (e) {
    process.stderr.write(`precedent: ignoring ${tilde(file)} (${(e as Error).message}); searching this project only\n`);
    return [];
  }
}

// The Realm of the deepest folder containing p, so a folder nested in another Realm's folder keeps its own Realm.
function realmOf(p: string, realms: [string, string][]): string | null {
  let best: [string, string] | null = null;
  for (const r of realms) if (inside(p, r[1]) && (!best || r[1].length > best[1].length)) best = r;
  return best ? best[0] : null;
}

function walk(dir: string, depth: number, out: Set<string>) {
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (ents.some((e) => e.name === ".scratch" && e.isDirectory())) out.add(dir);
  if (depth >= MAX_DEPTH) return;
  // Dirent.isDirectory() is false for symlinks, so links are not followed; dot folders hold .worktrees and .git.
  for (const e of ents) if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) walk(path.join(dir, e.name), depth + 1, out);
}

// ---- parse: one file into records, by plain text ----
// A record starts at an unindented line and runs on over indented lines and `->` lines, until a blank line or heading.
// In QUESTIONS.md, a numbered item under an "Answers" heading answers the question with the same number.

// A record's date is its answer's own date or its section heading's, never a date its text mentions or the file's
// time; decisions carry no date field, so only a dated heading dates them.
// Answers batched under one item ("Answer: 7 A ...", "Answer: 8 A ...") go to the questions their numbers name.
function parse(file: string, feature: string, kind: "Q" | "D", project: string): Rec[] {
  const mtime = fs.statSync(file).mtimeMs;
  type Block = { line: number; lines: string[]; num: number | null; inAnswers: boolean; headingDate: string | null };
  const blocks: Block[] = [];
  let cur: Block | null = null;
  let inAnswers = false;
  let headingDate: string | null = null;
  fs.readFileSync(file, "utf8").split("\n").forEach((raw, i) => {
    if (/^#/.test(raw)) {
      headingDate = DATE.exec(raw)?.[1] ?? null;
      inAnswers = kind === "Q" && answersHeading(raw);
      cur = null;
    } else if (!raw.trim()) cur = null;
    else if (cur && (/^\s/.test(raw) || /^->/.test(raw))) cur.lines.push(raw.trim());
    else {
      const n = /^(\d+)[.)]\s/.exec(raw) ?? (inAnswers ? /^[-*]\s*(\d+)\b/.exec(raw) : null);
      cur = { line: i + 1, lines: [raw.trim()], num: n ? Number(n[1]) : null, inAnswers, headingDate };
      blocks.push(cur);
    }
  });

  const recs: Rec[] = [];
  const byNum = new Map<number, Rec>();
  const questions = new Set(blocks.filter((b) => !b.inAnswers && b.num !== null).map((b) => b.num));
  const batched: [number, string][] = [];
  const answerDate = (l: string) => {
    const m = ANSWER_DATE.exec(l);
    return m ? (m[1] ?? m[2]) : null;
  };
  const rec = (b: Block, lines: string[], answerLine: string | null): Rec => {
    const link = kind === "Q" ? (b.num !== null ? `Q:${feature}#${b.num}` : null) : (/^(?:(?:[-*+]|\d+[.)])\s*)?(T:[\w.-]+#\d+)/.exec(b.lines[0])?.[1] ?? null);
    const date = (answerLine && answerDate(answerLine)) ?? b.headingDate ?? "";
    return { file, kind, line: b.line, link, project, date, answer: short(answerLine ?? b.lines[0], link), answered: kind === "D" || answerLine !== null, text: lines.join("\n"), mtime };
  };
  for (const b of blocks) {
    const q = b.num !== null ? byNum.get(b.num) : undefined;
    if (kind === "Q" && b.inAnswers && q) {
      // The latest Answers round for a question wins; its date is the round's heading date.
      Object.assign(q, { answer: short(b.lines[0], null), answered: true, text: q.text + "\n" + b.lines.join("\n"), date: answerDate(b.lines[0]) ?? b.headingDate ?? q.date });
      continue;
    }
    if (kind === "Q" && b.inAnswers) {
      recs.push(rec(b, b.lines, b.lines[0]));
      continue;
    }
    let lines = b.lines;
    if (kind === "Q" && b.lines.filter((l) => ANSWER.test(l)).length > 1) {
      const foreign = (l: string) => ((n) => n !== null && n !== b.num && questions.has(n))(namedNumber(l));
      for (const l of lines) if (foreign(l)) batched.push([namedNumber(l)!, l]);
      lines = lines.filter((l) => !foreign(l));
    }
    const r = rec(b, lines, kind === "Q" ? (lines.find((l) => ANSWER.test(l)) ?? null) : null);
    recs.push(r);
    if (kind === "Q" && b.num !== null) byNum.set(b.num, r);
  }
  for (const [n, l] of batched) {
    const q = byNum.get(n)!;
    Object.assign(q, { answer: short(l, null), answered: true, text: q.text + "\n" + l, date: answerDate(l) ?? q.date });
  }
  return recs;
}

// The question number an answer line opens with, after its marker and date: "Answer (2026-12-07): 7 A, ..." names 7.
function namedNumber(l: string): number | null {
  const m = ANSWER.exec(l);
  if (!m) return null;
  const rest = l.slice(m.index + m[0].length).replace(/^\s*(20\d\d-\d\d-\d\d)?:?\s*/, "");
  const n = /^(?:Q\s*)?(\d+)(?=[\s.,:)]|$)/i.exec(rest);
  return n ? Number(n[1]) : null;
}

// One screen line: strip the item number (and a decision's Link ID, printed before it already), cut long answers.
const short = (s: string, link: string | null) => {
  let t = s.replace(/^(\d+[.)]|[-*+])\s+/, "");
  if (link && t.startsWith(link)) t = t.slice(link.length).replace(/^\s*-?\s*/, "");
  return t.length > 200 ? t.slice(0, 197) + "..." : t;
};

// ---- selftest: drives the command itself on a temp tree with two Realms ----

function selftest(): number {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "precedent-")));
  const home = path.join(tmp, "home");
  const put = (rel: string, body: string) => {
    const f = path.join(home, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  };
  const config = path.join(home, ".agents/lockin/realms.json");
  // beta also owns two projects with no `.scratch` nested in alpha, one in git and one not; delta's folder is itself a project.
  // gamma's folder is relative, so it resolves against the config's folder (home/.agents/lockin), never the working one.
  // epsilon's folder sits inside the git repo mono, so it decides the Realm of what it holds although mono is the project.
  const realms = {
    alpha: ["~/alpha"],
    beta: ["~/beta", "~/alpha/nested-beta", "~/alpha/b/newproj", "~/alpha/b/gitproj"],
    delta: ["~/delta"],
    gamma: ["../../gamma"],
    epsilon: ["~/mono/team"],
    theta: ["~/theta"],
  };
  const writeConfig = () => put(".agents/lockin/realms.json", JSON.stringify(realms));
  writeConfig();

  // Realm alpha: project one (single repo) and project two (multi-repo, with a worktree copy of its records).
  put("alpha/one/.scratch/billing/QUESTIONS.md", [
    "# Questions",
    "",
    "1. Show the wallet note to customers? -> 2026-01-02: no, the note stays internal.",
    "2. Refund the wallet fee on handoff?",
    "   -> 2026-01-05: yes, refund it.",
    "3. Wallet colour on the invoice? (no answer yet)",
    "4. Card expiry rule? -> 2026-01-03: cards expire on 2031-01-01.",
    "5. Charge again? -> 2026-01-08: Reverses Q:billing#1",
    "6. Charge twice? -> 2026-01-08: no; reverses: Q:billing#1",
    "7. Charge thrice? -> 2026-01-08: no; REVERSES [Q:billing#1]",
    "",
  ].join("\n"));
  // Decisions carry no date field: only a dated heading dates them, never a date in their text.
  put("alpha/one/.scratch/billing/DECISIONS.md", [
    "# Decisions",
    "",
    "- handoff note - undated, its text names 2030-05-05 - kept for the order test",
    "",
    "## Wave 2 (2026-01-09)",
    "",
    "- T:billing#03 - wallet cache - in memory - the 10 ms gate (Q:billing#2)",
    "- T:billing#04 - wallet rounding - banker's rounding on handoff - matches the ledger, unrelated to Q:billing#20",
    "",
  ].join("\n"));
  // Vietnamese answers, written with their marks (d with stroke too), found by terms typed without them. (allow-lang: test data)
  put("alpha/one/.scratch/shop/QUESTIONS.md", [
    "1. Ho\u00e0n ti\u1ec1n cho kh\u00e1ch? -> 2026-01-06: \u0111\u1ed3ng \u00fd, ho\u00e0n ti\u1ec1n trong 7 ng\u00e0y.",
    "2. \u0110\u1ed5i m\u00e0u v\u00ed? -> 2026-01-06: kh\u00f4ng \u0111\u1ed5i.",
    "3. Send a daily digest? -> 2026-01-06: yes, a daily digest.",
    "",
  ].join("\n"));
  // Two answers batched under the second of two questions: each goes to the question its number names.
  put("alpha/one/.scratch/batch/QUESTIONS.md", [
    "7. Matcher for refusals: A session id, B paths?",
    "   Recommended: A.",
    "8. Unpushed commits carry a private fixture: A rewrite them, B keep?",
    "   Recommended: A.",
    "   Answer (2026-01-06): 7 A, match by session id.",
    "   Answer (2026-01-06): 8 A, rewrite the unpushed commits.",
    "",
  ].join("\n"));
  put("gamma/g1/.scratch/g/QUESTIONS.md", "1. Gamma one? -> 2026-01-01: gammaone.\n");
  put("gamma/g2/.scratch/g/QUESTIONS.md", "1. Gamma two? -> 2026-01-01: gammatwo.\n");
  put("mono/team/svc1/.scratch/s/QUESTIONS.md", "1. Svc one? -> 2026-01-01: svcone.\n");
  put("mono/team/svc2/.scratch/s/QUESTIONS.md", "1. Svc two? -> 2026-01-01: svctwo.\n");
  put("mono/.scratch/m/QUESTIONS.md", "1. Mono root? -> 2026-01-01: monoroot.\n");
  put("alpha/two/.scratch/wallet-v2/QUESTIONS.md", [
    "# Questions",
    "",
    "1. Wallet top-up limit per day?",
    "",
    "## Answers (2026-01-07)",
    "",
    "1. No wallet limit for now.",
    "2. Wallet refunds stop on handoff; reverses Q:billing#2 (dependents: T:billing#03).",
    "",
  ].join("\n"));
  put("alpha/two/.worktrees/repo/wallet-v2-07/.scratch/wallet-v2/QUESTIONS.md", "1. Wallet copy in a worktree? -> 2026-02-01: wallet worktree copy.\n");
  // Realm beta: a project, and one nested inside an alpha folder (deepest folder wins).
  put("beta/three/.scratch/payroll/QUESTIONS.md", "1. Payroll wallet export format? -> 2026-03-01: CSV, betasecret.\n");
  put("alpha/nested-beta/four/.scratch/tax/DECISIONS.md", "- wallet tax rule - nestedsecret - beta realm only (2026-03-02)\n");
  // No Realm: a project outside every folder.
  put("loose/five/.scratch/misc/QUESTIONS.md", "1. Loose wallet question? -> 2026-04-01: loosesecret.\n");
  // An ancestor of every project holds a `.scratch` of its own (genre run from a parent folder); nobody below sees it.
  put(".scratch/parent-task/QUESTIONS.md", "1. Ancestor wallet refund rule? -> 2026-05-01: ancestorsecret.\n");
  put("delta/.scratch/d/QUESTIONS.md", "1. Delta rule? -> 2026-05-02: deltasecret.\n");
  // Working folders with no `.scratch`: beta's newproj (not git) and gitproj (git), loose six (not git) and seven (git),
  // loose five's src (git, so its project is five), a folder below delta.
  for (const d of ["alpha/b/newproj", "alpha/b/gitproj/src", "loose/six", "loose/seven/src", "loose/five/src", "delta/sub", "gamma/g1/sub"]) fs.mkdirSync(path.join(home, d), { recursive: true });
  for (const d of ["alpha/b/gitproj", "loose/seven", "loose/five", "mono"]) spawnSync("git", ["init", "-q", path.join(home, d)]);

  const run = (cwd: string, ...args: string[]) => {
    // The ceiling keeps a temp dir that happens to sit in a git checkout from lending its toplevel to the non-git cases.
    const env = { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: tmp };
    const r = spawnSync(process.execPath, [process.argv[1], ...args], { cwd: path.join(home, cwd), env, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  let failed = 0;
  const check = (name: string, ok: boolean, got: unknown) => {
    if (ok) return;
    failed++;
    process.stderr.write(`FAIL ${name}\n  got: ${JSON.stringify(got)}\n`);
  };
  const lines = (out: string) => out.split("\n").filter(Boolean);

  // Cap and order: six answered wallet records in alpha (worktree copy excluded); the user's four answers outrank the
  // two decisions, even the newest record of all (T:billing#04, 2026-01-09), and only the newest three answers show.
  let r = run("alpha/one", "wallet");
  let l = lines(r.out);
  check("cap: three lines", r.code === 0 && l.length === 3, r);
  check("answers first, newest first: 2026-01-07, 2026-01-07, 2026-01-05", l[0]?.startsWith("2026-01-07 Q:wallet-v2#") && l[1]?.startsWith("2026-01-07 Q:wallet-v2#") && l[2]?.startsWith("2026-01-05 Q:billing#2 "), l);
  check("line carries file:line", /alpha\/one\/\.scratch\/billing\/QUESTIONS\.md:4 - /.test(l[2] ?? ""), l[2]);
  // Fewer than three answers: decisions fill the places left, after the answers although newer.
  r = run("alpha/one", "handoff");
  l = lines(r.out);
  // A dated decision outranks an undated one whose text names a later date; the Link ID shows once.
  check("decisions fill after answers", l.length === 3 && l[0].startsWith("2026-01-07 Q:wallet-v2#2 ") && l[1].startsWith("2026-01-05 Q:billing#2 ") && /^2026-01-09 T:billing#04 \S*DECISIONS\.md:8 - wallet rounding /.test(l[2]), l);
  r = run("alpha/one", "handoff", "note");
  check("undated record: no date shown, none taken from its text", lines(r.out).length === 1 && /^~\/alpha\/one\/\.scratch\/billing\/DECISIONS\.md:3 - handoff note /.test(r.out), r.out);
  r = run("alpha/one", "expiry");
  check("an answer's date is its own, not a date in its text", r.out.startsWith("2026-01-03 Q:billing#4 "), r.out);

  // Accents and d with stroke fold away; terms match whole words only.
  check("folded: d with stroke", lines(run("alpha/one", "dong", "y").out).length === 1 && lines(run("alpha/one", "doi", "mau").out).length === 1, "no match");
  check("folded: other marks", lines(run("alpha/one", "hoan", "tien").out).length === 1, "no match");
  check("whole words: dai is not daily", run("alpha/one", "dai").out === "" && lines(run("alpha/one", "daily").out).length === 1, "partial word matched");

  // Batched answers: each question shows the answer naming its number, and only that one.
  r = run("alpha/one", "unpushed", "commits");
  check("batched: Q#8 shows its own answer", lines(r.out).length === 1 && r.out.includes("Q:batch#8") && r.out.includes("8 A, rewrite"), r.out);
  r = run("alpha/one", "session", "id");
  check("batched: Q#7 gets the answer naming it, and Q#8 not", lines(r.out).length === 1 && r.out.includes("Q:batch#7") && r.out.includes("7 A, match by session id"), r.out);

  // Every term must appear; question text and its answer both count; diacritics and case are ignored.
  r = run("alpha/one", "REFUND", "handoff", "fee");
  l = lines(r.out);
  check("terms: one match", l.length === 1 && l[0].startsWith("2026-01-05 Q:billing#2 ") && l[0].endsWith("-> 2026-01-05: yes, refund it."), l);
  r = run("alpha/one", "wället", "top-up"); // allow-lang: test data, an accented spelling
  check("answers section joins its question", lines(r.out).length === 1 && lines(r.out)[0].includes("Q:wallet-v2#1") && r.out.includes("No wallet limit for now."), r.out);

  // An unanswered question is no Precedent.
  r = run("alpha/one", "colour");
  check("unanswered question skipped", r.code === 0 && r.out === "", r);

  // Worktree copies are never read, also when the command runs inside a worktree.
  r = run("alpha/one", "worktree");
  check("worktree copy skipped", r.code === 0 && r.out === "", r);
  r = run("alpha/two/.worktrees/repo/wallet-v2-07", "top-up");
  check("inside a worktree: the project's own records, once", lines(r.out).length === 1 && !r.out.includes(".worktrees"), r.out);

  // Realm isolation, both ways, including a beta folder nested inside an alpha folder.
  check("alpha does not see beta", run("alpha/one", "betasecret").out === "" && run("alpha/one", "nestedsecret").out === "", "beta leaked");
  check("beta does not see alpha", run("beta/three", "refund").out === "", "alpha leaked");
  check("beta sees its nested folder", lines(run("beta/three", "nestedsecret").out).length === 1, "nested beta missing");
  check("no Realm sees nobody", run("loose/five", "refund").out === "" && lines(run("loose/five", "loosesecret").out).length === 1, "loose");
  check("nobody sees a project in no Realm", run("alpha/one", "loosesecret").out === "", "loose leaked");
  check("relative Realm folder: resolved from the config's folder", lines(run("gamma/g1/sub", "gammatwo").out).length === 1, "gamma not one Realm");
  check("Realm folder inside a git repo decides the Realm of what it holds", lines(run("mono/team/svc1", "svctwo").out).length === 1, "svc2 missing");
  check("the repo around that Realm folder is not in it", run("mono/team/svc1", "monoroot").out === "", "mono root leaked");
  // A folder written in another letter case is the same folder on a case-insensitive disk; it must not drop out of
  // its Realm and so leak into the Realm around it.
  if (fs.existsSync(path.join(home, "ALPHA"))) {
    put("alpha/work/acme/.scratch/pay/QUESTIONS.md", "1. Refund the client? -> 2026-01-02: worksecret.\n");
    fs.writeFileSync(config, JSON.stringify({ ...realms, work: ["~/ALPHA/Work"] }));
    check("Realm folder in another letter case: same Realm isolation", run("alpha/one", "worksecret").out === "" && lines(run("alpha/work/acme", "worksecret").out).length === 1, "case leak");
    fs.rmSync(path.join(home, "alpha/work"), { recursive: true });
    writeConfig();
  }

  // The current project is the git toplevel or the working folder, never an ancestor that holds a `.scratch`.
  const ancestorAndAlpha = (cwd: string) => run(cwd, "ancestorsecret").out + run(cwd, "refund").out;
  const projectCases = () => {
    for (const cwd of ["alpha/b/newproj", "alpha/b/gitproj/src"]) {
      check(`${cwd}: beta project nested in alpha, no .scratch, sees beta only`, ancestorAndAlpha(cwd) === "" && lines(run(cwd, "betasecret").out).length === 1, cwd);
    }
    for (const cwd of ["loose/six", "loose/seven/src"]) check(`${cwd}: no Realm, no .scratch, sees nothing`, ancestorAndAlpha(cwd) === "" && run(cwd, "loosesecret").out === "", cwd);
    check("git subfolder: project is the toplevel", lines(run("loose/five/src", "loosesecret").out).length === 1 && run("loose/five/src", "ancestorsecret").out === "", "five/src");
    check("ancestor that is a project in the same Realm is searched", lines(run("delta/sub", "deltasecret").out).length === 1 && run("delta/sub", "ancestorsecret").out === "", "delta");
  };
  projectCases();

  // No config, or a broken one: each project searches only itself, nobody sees an ancestor's `.scratch`.
  for (const body of [null, "{", JSON.stringify({ alpha: "~/alpha" })]) {
    const label = body === null ? "no config" : `broken config ${body}`;
    if (body === null) fs.rmSync(config);
    else fs.writeFileSync(config, body);
    r = run("alpha/one", "refund");
    check(`${label}: own records`, lines(r.out).length === 1 && r.err.includes(body === null ? "" : "ignoring"), r);
    check(`${label}: no other project`, run("alpha/one", "top-up").out === "", "other project leaked");
    for (const cwd of ["alpha/b/newproj", "alpha/b/gitproj/src", "loose/six", "loose/seven/src", "delta/sub"]) {
      check(`${label}: ${cwd} sees nothing`, ancestorAndAlpha(cwd) === "" && run(cwd, "betasecret").out === "" && run(cwd, "deltasecret").out === "", cwd);
    }
    check(`${label}: git subfolder sees its toplevel`, lines(run("loose/five/src", "loosesecret").out).length === 1, "five/src");
  }
  writeConfig();

  // deps: citing records and Reversals, never a longer number, never another Realm.
  r = run("alpha/one", "deps", "Q:billing#2");
  l = lines(r.out);
  check("deps lists the citing decision", l.some((x) => x.startsWith("cites\tT:billing#03\t")), l);
  check("deps lists the Reversal", l.some((x) => x.startsWith("reverses\tQ:wallet-v2#2\t")), l);
  check("deps: exactly those two", r.code === 0 && l.length === 2, l);
  r = run("alpha/one", "deps", "Q:billing#1");
  check("deps: a Reversal in any letter case, with a colon or brackets", lines(r.out).length === 3 && lines(r.out).every((x) => x.startsWith("reverses\t")), r.out);
  r = run("alpha/one", "deps", "Q:billing#9");
  check("deps of a dangling link: nothing on stdout, a notice on stderr", r.code === 0 && r.out === "" && r.err.includes("Q:billing#9"), r);
  check("deps rejects a malformed link", run("alpha/one", "deps", "billing#2").code === 2, "malformed accepted");

  // Reversal check (theta): only records that existed before the Reversal are required, an ID resolves in the current
  // project first, a citing record that cannot tell which project's question it means is required, not dropped, and a
  // record with no Link ID is listed by a quoted phrase of it, since its line number moves.
  put("theta/tA/.scratch/dup/QUESTIONS.md", [
    "# Questions",
    "",
    "1. Refund rule? -> 2026-02-01: yes",
    "2. Early reliance on Q:dup#1? -> 2026-02-02: noted",
    "3. Refund rule again?",
    "   -> 2026-02-10: no; Reverses: [Q:dup#1]",
    '   dependents: T:dup#01 (keep), "theta undated phrase" (keep)',
    "4. Later reliance on Q:dup#1? -> 2026-02-11: noted",
    "",
  ].join("\n"));
  put("theta/tA/.scratch/dup/DECISIONS.md", "- T:dup#01 - cache - relies on Q:dup#1\n");
  put("theta/tA/.scratch/other/QUESTIONS.md", "1. Later other? -> 2026-03-01: relies on Q:dup#1\n2. Older other? -> 2026-01-15: relies on Q:dup#1\n");
  put("theta/tA/.scratch/notes/DECISIONS.md", "\n\n- theta undated phrase, relies on Q:dup#1\n");
  put("theta/tB/.scratch/dup/QUESTIONS.md", "1. B's own refund? -> 2026-01-01: yes\n");
  put("theta/tB/.scratch/dup/DECISIONS.md", "- T:dup#05 - B cache - relies on Q:dup#1\n");
  put("theta/tC/.scratch/c/DECISIONS.md", "- T:c#01 - C relies on Q:dup#1\n");
  r = run("theta/tA", "check", path.join(home, "theta/tA/.scratch/dup"));
  check("check: earlier, undated and ambiguous dependents required; later ones, another project's and quoted ones not", r.code === 1 && r.out === "QUESTIONS.md:5: Q:dup#3 reverses Q:dup#1 but does not list Q:dup#2, Q:other#2, T:c#01\n", r);
  const qa = path.join(home, "theta/tA/.scratch/dup/QUESTIONS.md");
  fs.writeFileSync(qa, fs.readFileSync(qa, "utf8").replace("(keep)\n", "(keep), Q:dup#2, Q:other#2, T:c#01 (keep)\n"));
  r = run("theta/tA", "check", path.join(home, "theta/tA/.scratch/dup"));
  check("check: a complete Reversal passes", r.code === 0 && r.out === "", r);
  r = run("theta/tA", "deps", "Q:dup#1");
  check("deps: resolved in the current project, another project's citation left out", !r.out.includes("T:dup#05") && r.out.includes("T:c#01") && r.err.includes("T:c#01"), r);
  r = run("theta/tC", "deps", "Q:dup#1");
  check("deps: an ID several projects hold is reported ambiguous, its citations kept", r.out.includes("T:dup#05") && r.out.includes("T:dup#01") && /ambiguous|several projects/.test(r.err), r);
  put("theta/tC/.scratch/c/QUESTIONS.md", "1. C reversal? -> 2026-02-20: no; reverses Q:dup#1\n");
  r = run("theta/tC", "check", path.join(home, "theta/tC/.scratch/c"));
  check("check: a Reversal of an ambiguous ID fails, naming the projects", r.code === 1 && r.out.includes("QUESTIONS.md:1: Q:c#1 reverses Q:dup#1, which names a question in several projects") && r.out.includes("~/theta/tA") && r.out.includes("~/theta/tB"), r);

  // No match: nothing at all.
  r = run("alpha/one", "zebra");
  check("no match: empty, exit 0", r.code === 0 && r.out === "" && r.err === "", r);

  fs.rmSync(tmp, { recursive: true, force: true });
  if (failed) {
    process.stderr.write(`precedent selftest: ${failed} failed\n`);
    return 1;
  }
  process.stdout.write("precedent selftest: ok\n");
  return 0;
}

process.exitCode = main(process.argv.slice(2));
