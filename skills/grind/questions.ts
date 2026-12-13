// QUESTIONS.md items for grind.sh: which questions were really sent, which answers name a prerequisite.
//
// A run marked questions "asked" in prose while the user never saw them: one answer came 14 h later, a ticket was built on
// a guess and dropped, and three were built "as recommended" with no answer (an 86-ticket run, retro 2026-12-13). Prose had
// failed twice, so `grind.sh ask` sends each question through Telegram and stamps it, and grind.sh refuses to start
// tickets while a question of the run is unsent or its last send is over 12 h old with no answer.
// The same run's answer "merge ticket 74 ... before this feature's MR" got no ticket until the MR step, 3 h lost at ship
// time; `prereqs` lists such answers until a ticket cites them.
//
//   questions.ts open <feature-dir> <floor> [<now epoch s>]  items numbered above <floor>, unanswered, never sent or last
//                                                            sent over 12 h ago; exit 1 with one line each
//   questions.ts text <feature-dir> <n>...                   each item's text, for the message; exit 1 on a missing or
//                                                            answered one (nothing printed then)
//   questions.ts stamp <feature-dir> <utc> <n>...            add "asked <utc>" under each item
//   questions.ts answered <feature-dir> <n>                  exit 0 when item n is answered
//   questions.ts max <feature-dir>                           the highest item number, 0 without a file
//   questions.ts prereqs <feature-dir>                       answers naming a prerequisite no ticket cites; exit 1 with
//                                                            one line each
//   questions.ts --selftest
//
// An item is a top-level "<n>. " line and what follows up to the next item or heading; under a heading naming answers
// ("## Answers (date)") an item answers the question of its number. Answered: a "-> <date>" answer, a line starting
// "Answer"/"Answered" (also "(b) answered"), or "Answer (" / "Answered," / "Answer:" anywhere. A stamp is its own line
// "asked <YYYY-MM-DDTHH:MM[:SS]Z>"; the prose "asked 2026-12-09" of older items is none.
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileLines } from "../../hooks/overrides.ts";

type Item = { n: number; start: number; end: number; lines: string[]; answers: string[]; stamps: number[] };

const ANSWER_LINE = /^\s*(?:[-*]\s+)?(?:\([a-z0-9]+\)\s*)?answer(?:ed)?\b/i;
const ANSWER_ANY = /\bAnswer(?:ed)?\s*[(:,]|->\s*\d{4}-\d{2}-\d{2}\b/;
const STAMP = /^\s*asked (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z)\b/;
const STALE_H = 12;
// Words of an answer that order something before this run's end: "before the MR", "merge X first", "first, then".
// shortcut: English plus the user's Vietnamese "before"; another language's word needs its own pattern here.
const PREREQ = [
  /\bbefore (?:the |this |our |that |its |any )?[\w' -]{0,30}?\b(?:MR|PR|merge|merging|ship|shipping|release|deploy|deploying|launch|go-live)\b/i,
  /\b(?:merge|land|ship|deploy|install|build|fix|run|do|finish|apply|migrate)\b[^.;]{0,60}\bfirst\b/i,
  /\bfirst,? then\b/i,
  new RegExp("tr\u01b0\u1edbc (?:ti\u00ean|khi|MR|PR|merge|ship|deploy|release)", "i"), // the Vietnamese "before" as escapes: the pack is English
];
const NO_PREREQ = /^\s*prerequisite: none\b/i;

function items(dir: string): Item[] {
  const f = join(dir, "QUESTIONS.md");
  if (!existsSync(f)) return [];
  const ls = fileLines(f);
  const out: Item[] = [];
  const answersOf = new Map<number, string[]>();
  let cur: Item | null = null;
  let inAnswers = false;
  let fence = "";
  let ans: number | null = null;
  const close = (i: number) => {
    if (cur) cur.end = i;
    cur = null;
    ans = null;
  };
  ls.forEach((l, i) => {
    const fm = l.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length) fence = "";
    } else if (fm) fence = fm[1];
    else if (/^#{1,6}\s/.test(l)) {
      close(i);
      inAnswers = /\banswers?\b/i.test(l);
      return;
    } else {
      const m = l.match(/^(\d+)\.\s/);
      if (m) {
        close(i);
        if (inAnswers) {
          ans = Number(m[1]);
          answersOf.set(ans, [...(answersOf.get(ans) ?? []), l]);
        } else {
          cur = { n: Number(m[1]), start: i, end: ls.length, lines: [], answers: [], stamps: [] };
          out.push(cur);
        }
      } else if (ans !== null) answersOf.get(ans)!.push(l);
    }
    if (cur) {
      cur.lines.push(l);
      const s = l.match(STAMP);
      if (s) cur.stamps.push(Date.parse(s[1].length === 17 ? s[1].replace("Z", ":00Z") : s[1]));
      const a = ANSWER_LINE.exec(l) ?? ANSWER_ANY.exec(l);
      if (a) cur.answers.push(l.slice(a.index));
    }
  });
  close(ls.length);
  for (const it of out) it.answers.push(...(answersOf.get(it.n) ?? []));
  return out;
}

const find = (its: Item[], n: number) => its.find((x) => x.n === n);
const feature = (dir: string) => basename(realpathSync(dir));
const head = (it: Item, k = 90) => [...it.lines[0].replace(/^\d+\.\s+/, "")].slice(0, k).join("");

function open(dir: string, floor: number, now: number): string[] {
  const f = feature(dir);
  return items(dir).filter((it) => it.n > floor && !it.answers.length).flatMap((it) => {
    if (!it.stamps.length) return [`Q:${f}#${it.n} never sent: ${head(it)}`];
    const last = Math.max(...it.stamps);
    const h = (now - last / 1000) / 3600;
    return h > STALE_H ? [`Q:${f}#${it.n} sent ${new Date(last).toISOString().slice(0, 16)}Z, ${Math.floor(h)} h ago, no answer and no ask since: ${head(it)}`] : [];
  });
}

// The live tickets of the dir (issues/ or the dir itself), name -> text: a wontfix or cancelled one builds nothing (one
// run closed the ticket citing its prerequisite answer as a duplicate, and the merge waited for the MR step).
function tickets(dir: string): Map<string, string> {
  const d = existsSync(join(dir, "issues")) ? join(dir, "issues") : dir;
  const m = new Map<string, string>();
  for (const n of readdirSync(d)) {
    if (!/^\d+-.*\.md$/.test(n)) continue;
    const t = readFileSync(join(d, n), "utf8");
    if (!/^\**Status:\**[^\n]*\b(?:wontfix|cancel+ed)\b/im.test(t)) m.set(n, t);
  }
  return m;
}

function prereqs(dir: string): string[] {
  const f = feature(dir);
  const tk = tickets(dir);
  return items(dir).flatMap((it) => {
    const hit = it.answers.find((a) => PREREQ.some((r) => r.test(a)));
    if (!hit || it.lines.some((l) => NO_PREREQ.test(l))) return [];
    const cite = new RegExp(`\\bQ:${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#${it.n}(?!\\d)`);
    if ([...tk.values()].some((t) => cite.test(t))) return [];
    const routed = [...it.answers.join(" ").matchAll(/->\s*tickets?\s+(\d+)/gi)].some(([, n]) => [...tk.keys()].some((k) => Number(k.match(/^\d+/)![0]) === Number(n)));
    if (routed) return [];
    return [`Q:${f}#${it.n}: "${[...hit.trim()].slice(0, 120).join("")}" names a prerequisite, and no ticket cites Q:${f}#${it.n}`];
  });
}

function stamp(dir: string, utc: string, ns: number[]): void {
  const file = join(dir, "QUESTIONS.md");
  const ls = fileLines(file);
  const its = items(dir);
  // last first, so earlier insertions keep their line numbers
  for (const n of [...ns].sort((a, b) => b - a)) {
    const it = find(its, n)!;
    let at = it.end;
    while (at > it.start + 1 && ls[at - 1].trim() === "") at--;
    const indent = " ".repeat(it.lines[0].match(/^\d+\.\s+/)![0].length);
    ls.splice(at, 0, `${indent}asked ${utc}`);
  }
  writeFileSync(file, ls.join("\n") + "\n");
}

function main(a: string[]): number {
  const [cmd, dir, ...rest] = a;
  if (cmd === "--selftest") return selftest();
  if (!dir) return usage();
  const its = items(dir);
  const nums = rest.map(Number);
  switch (cmd) {
    case "open": {
      const r = open(dir, Number(rest[0] ?? 0), Number(rest[1] ?? Date.now() / 1000));
      if (r.length) console.log(r.join("\n"));
      return r.length ? 1 : 0;
    }
    case "max":
      console.log(Math.max(0, ...its.map((x) => x.n)));
      return 0;
    case "answered":
      return find(its, nums[0])?.answers.length ? 0 : 1;
    case "prereqs": {
      const r = prereqs(dir);
      if (r.length) console.log(r.join("\n"));
      return r.length ? 1 : 0;
    }
    case "text":
    case "stamp": {
      const ns = cmd === "stamp" ? nums.slice(1) : nums;
      const bad = ns.flatMap((n) => {
        const it = find(its, n);
        return !Number.isInteger(n) ? [`'${rest[ns.indexOf(n)]}' is no item number`] : !it ? [`no item ${n} in ${dir}/QUESTIONS.md`] : it.answers.length ? [`item ${n} is answered already`] : [];
      });
      if (!ns.length || bad.length) {
        console.error(bad.join("\n") || "no item number given");
        return 1;
      }
      if (cmd === "stamp") stamp(dir, rest[0], ns);
      else console.log(ns.map((n) => find(its, n)!.lines.join("\n").trim()).join("\n\n"));
      return 0;
    }
  }
  return usage();
}

function usage(): number {
  console.error("usage: questions.ts open <dir> <floor> [now] | text <dir> <n>... | stamp <dir> <utc> <n>... | answered <dir> <n> | max <dir> | prereqs <dir> | --selftest");
  return 2;
}

function selftest(): number {
  let bad = 0;
  const ok = (what: string, c: boolean, got?: unknown) => {
    if (!c) bad++;
    console.log(`${c ? "ok  " : "FAIL"} ${what}${c ? "" : `: ${JSON.stringify(got)}`}`);
  };
  const t = mkdtempSync(join(tmpdir(), "questions-"));
  const d = join(t, "feat");
  mkdirSync(join(d, "issues"), { recursive: true });
  const now = Date.parse("2026-03-02T12:00:00Z") / 1000;
  // the shapes of real runs: prose "asked <date>" items, "Answered, <who> <date>:", inline "Answer (...)", "-> <date>:",
  // an Answers round, an open item past the floor, one sent 13 h ago, one 2 h ago, a fence holding a fake item
  writeFileSync(join(d, "QUESTIONS.md"), [
    "# Questions", "",
    "1. Scope: old customers too?", "   Recommended: no.", "   Answer: the user 2026-03-01: yes.",
    "2. asked 2026-03-01 (from T:feat#04): a conversation in progress when its Agent is switched Off.", "    -> both engines the same.", "    Answered, the user 2026-03-01: yes, as recommended.",
    "3. Keep the rule? -> recommend: keep. Answer (the user, 2026-03-01): ok, as recommended. Routed -> nothing to build.",
    "4. Merge the seed? -> 2026-03-01: merge ticket 74 into v1.5 before this feature's MR.",
    "5. asked 2026-03-01 (from ticket 09; blocks nothing, built as recommended): two readings.", "    -> yes to both.", "",
    "6. Second fix round on 85?", "   -> yes.", "   asked 2026-03-01T23:00Z", "",
    "7. The lost create answer, editing the name: what then?", "   -> stop on the weights step.", "   asked 2026-03-01T22:00Z", "   asked 2026-03-02T10:00Z",
    "8. Undo?", "```", "9. not an item", "```",
    "10. Order? -> 2026-03-01: ok go - merge and install first, push last", "    prerequisite: none - the order inside this run's own push",
    "11. Seed? -> 2026-03-01: build the seed first, then the screens.",
    "## Answers (2026-03-02)", "8. no", "",
  ].join("\n") + "\n");
  writeFileSync(join(d, "issues", "12-seed.md"), "# 12\n\n**Origin:** Q:feat#11\n");
  writeFileSync(join(d, "issues", "14-dup.md"), "# 14\n\n**Status:** wontfix\n\nDuplicate of Q:feat#4.\n");
  const o = open(d, 4, now);
  ok("open lists past the floor: never sent, sent over 12 h ago; skips answered, an Answers round, a fresh send, a fenced line",
    o.length === 2 && o[0].startsWith("Q:feat#5 never sent: asked 2026-03-01") && o[1].startsWith("Q:feat#6 sent 2026-03-01T23:00Z, 13 h ago"), o);
  ok("open with no floor sees the earlier items as answered", open(d, 0, now).length === 2, open(d, 0, now));
  ok("answered: Answer:, Answered,, inline Answer (, -> <date>, an Answers round", [1, 2, 3, 4, 8].every((n) => find(items(d), n)!.answers.length > 0) && !find(items(d), 5)!.answers.length, items(d).map((x) => [x.n, x.answers.length]));
  ok("max is the highest item, a fenced number aside", Math.max(...items(d).map((x) => x.n)) === 11);
  const p = prereqs(d);
  ok("prereqs: \"before this feature's MR\" with no ticket citing it; skips one a ticket cites and one marked prerequisite: none; a wontfix ticket citing it counts for nothing",
    p.length === 1 && p[0].startsWith("Q:feat#4: \"-> 2026-03-01: merge ticket 74 into v1.5 before this feature's MR.\" names a prerequisite"), p);
  writeFileSync(join(d, "issues", "13-trial.md"), "# 13\n\nMerges ticket 74 first (Q:feat#4).\n");
  ok("prereqs: a ticket citing the answer clears it", prereqs(d).length === 0, prereqs(d));
  ok("text refuses an answered item", main(["text", d, "5", "2"]) === 1);
  stamp(d, "2026-03-02T12:00Z", [5, 6]);
  const q = readFileSync(join(d, "QUESTIONS.md"), "utf8");
  ok("stamp adds the line under each item, before its blank line, at its text's indent",
    q.includes("    -> yes to both.\n   asked 2026-03-02T12:00Z\n\n6.") && q.includes("   asked 2026-03-01T23:00Z\n   asked 2026-03-02T12:00Z\n\n7."), q);
  ok("a stamp clears open", open(d, 4, now).length === 0, open(d, 4, now));
  ok("prose 'asked <date>' on the item line is no stamp", find(items(d), 2)!.stamps.length === 0);
  rmSync(t, { recursive: true, force: true });
  console.log(bad ? `selftest: ${bad} failed` : "selftest ok");
  return bad ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
