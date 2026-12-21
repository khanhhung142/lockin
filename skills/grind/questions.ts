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
// ("## Answers (date)", answersHeading) an item answers the question of its number, and an "Answer (<date>): <n> ..."
// line under a later item answers item <n> (one batched reply).
// Answered: a "->" starting a line or ending a sentence or a route ("...? -> Keep; ...", "Routed -> ticket 53"), dated or
// not ("-> 2026-03-01: yes", "-> Keep; ..."), a line starting
// "Answer"/"Answered" (also "(b) answered"), or "Answer (" / "Answered," / "Answer:" anywhere; except a recommendation:
// "-> recommend: ...", "Recommended: ...", or a "->" line the tactics form follows with "precedent:" lines (a question
// the agent asked and built as recommended, still unanswered).
// An item that records the user's own words, not a question (its first line names a speaker and a date, "Hung
// 2026-12-09 \"go\": ...", "Routing (Hung 2026-12-09): ...", and asks nothing), is answered.
// A stamp is its own line "asked <YYYY-MM-DDTHH:MM[:SS]Z>"; the prose "asked 2026-12-09" of older items is none.
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { escapeRe, fileLines } from "../../hooks/overrides.ts";

// block: the answer block, from the first answer on (the line's own text before it cut), stamps, precedent and
// recommendation lines aside, then the item's lines under an Answers heading
type Item = { n: number; start: number; end: number; lines: string[]; answers: string[]; block: string[]; stamps: number[]; record: boolean };

const ANSWER_LINE = /^\s*(?:[-*]\s+)?(?:\([a-z0-9]+\)\s*)?answer(?:ed)?\b/i;
const ANSWER_ANY = /\bAnswer(?:ed)?\s*[(:,]|->\s*\d{4}-\d{2}-\d{2}\b/;
const STAMP = /^\s*asked (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z)\b/;
const ARROW = /(?:^|\s)->/g;
const REC_ARROW = /^\s*(?:recommend|recommended|recommendation|proposal|proposed|propose)\b/i;
const REC_LINE = /^\s*(?:[-*]\s+)?recommend(?:ed|ation)?\s*:/i;
const PRECEDENT = /^\s*precedent:/i;
// A heading opening a section of answers ("## Answers (date)", "## Round 1, explicit answers"); the file's title
// "# Questions (business answers, ...)" is none: read as one, every item became an answer and no question was left
// (retro 2026-12-21). precedent.ts reads QUESTIONS.md with this one rule too.
export function answersHeading(l: string): boolean {
  return /^#{1,6}\s/.test(l) && /\banswers?\b/i.test(l) && !/^#{1,6}\s+questions?\b/i.test(l);
}
// A batched reply under a later item: "Answer (2026-12-07): 7 A, ..." answers item 7.
const BATCHED = /^\s*answer(?:ed)?\s*(?:\([^)]*\))?\s*[:,]?\s*(\d+)\s+\p{L}/iu;
// The user's own words recorded as an item: a capitalised speaker and a date on its first line, which asks nothing.
const SPEAKER = /(?:^|[\s(,])\p{Lu}\p{L}+,? \(?20\d\d-\d\d-\d\d\b/u;
const STALE_H = 12;
// Words of an answer naming a merge, deploy or another ticket that must happen before this run ships: "merge ticket 74
// into v1.5 before this feature's MR", "merge that branch first". An order inside the run's own work ("drops first, then
// the ETA", "merge and install first, push last", "build something for QC first") is none.
// shortcut: English plus the user's Vietnamese "before"/"first"; another language needs its own pattern here.
const ACT = String.raw`\b(?:merge|merging|merged|land|landing|deploy|deploying|deployed|migrate|migrating|apply|applying|ticket\s+\d+)\b`;
const SHIP = String.raw`(?:MR|PR|merge request|pull request|ship|shipping|release|deploy|deploying|deployment|launch|go-live|hand-?over)`;
// a sentence's words: a dot inside a name (v1.5, a.b) is no end
const W = String.raw`(?:[^.;\n]|\.(?=\S))`;
const VI_BEFORE = "tr\u01b0\u1edbc"; // the Vietnamese "before"/"first" as escapes: the pack is English
const PREREQ = [
  new RegExp(`${ACT}${W}{0,80}?\\bbefore\\b${W}{0,40}?\\b${SHIP}\\b`, "i"),
  new RegExp(`\\b(?:merge|land)\\b${W}{0,60}?\\b(?:ticket\\s+\\d+|branch|feature|version/\\S+|PR|MR)${W}{0,60}?(?:\\bfirst\\b|${VI_BEFORE}(?![\\p{L}]))`, "iu"),
  new RegExp(`${ACT}${W}{0,80}?${VI_BEFORE} (?:khi )?(?:deploy|ship|release|MR|PR|l\u00ean prod|go-live)`, "i"),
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
      inAnswers = answersHeading(l);
      return;
    } else {
      const m = l.match(/^(\d+)\.\s/);
      if (m) {
        close(i);
        if (inAnswers) {
          ans = Number(m[1]);
          answersOf.set(ans, [...(answersOf.get(ans) ?? []), l]);
        } else {
          cur = { n: Number(m[1]), start: i, end: ls.length, lines: [], answers: [], block: [], stamps: [], record: false };
          out.push(cur);
        }
      } else if (ans !== null) answersOf.get(ans)!.push(l);
    }
    if (cur) {
      cur.lines.push(l);
      const s = l.match(STAMP);
      if (s) cur.stamps.push(Date.parse(s[1].length === 17 ? s[1].replace("Z", ":00Z") : s[1]));
    }
  });
  close(ls.length);
  const byN = new Map(out.map((it) => [it.n, it]));
  for (const it of out) {
    const first = it.lines[0].replace(/^\d+\.\s+/, "");
    it.record = SPEAKER.test(first) && !first.includes("?") && !/^\s*asked\b/i.test(first);
    it.lines.forEach((l, i) => {
      const at = answerAt(it.lines, i);
      if (at < 0) return;
      it.answers.push(l.slice(at));
      if (!it.block.length) it.block.push(l.slice(at), ...it.lines.slice(i + 1).filter((x) => !STAMP.test(x) && !PRECEDENT.test(x) && !REC_LINE.test(x)));
      const b = BATCHED.exec(l);
      const to = b && Number(b[1]) < it.n ? byN.get(Number(b[1])) : undefined;
      if (to) to.answers.push(l.trim());
    });
    const sec = answersOf.get(it.n) ?? [];
    it.answers.push(...sec);
    it.block.push(...sec);
  }
  return out;
}

// Where the answer on line i of an item starts, or -1 (see the header for what counts).
function answerAt(lines: string[], i: number): number {
  const l = lines[i];
  if (STAMP.test(l) || PRECEDENT.test(l) || REC_LINE.test(l)) return -1;
  const a = ANSWER_LINE.exec(l) ?? ANSWER_ANY.exec(l);
  if (a) return a.index;
  const next = lines.slice(i + 1).find((x) => x.trim());
  for (const m of l.matchAll(ARROW)) {
    const at = m.index + m[0].indexOf("->");
    if (REC_ARROW.test(l.slice(at + 2))) continue;
    const before = l.slice(0, at).trim();
    if (!before && next !== undefined && PRECEDENT.test(next)) continue; // the tactics recommendation form
    // inside a line only after a sentence ("...? -> Keep") or a route: an idiom quoted with "-> <its translation>" is the question's own text
    if (before && !/(?:[.?!:)]|\brouted)$/i.test(before)) continue;
    return at;
  }
  return -1;
}

const find = (its: Item[], n: number) => its.find((x) => x.n === n);
const answered = (it: Item) => it.answers.length > 0 || it.record;
const feature = (dir: string) => basename(realpathSync(dir));
const head = (it: Item, k = 90) => [...it.lines[0].replace(/^\d+\.\s+/, "")].slice(0, k).join("");

function open(dir: string, floor: number, now: number): string[] {
  const f = feature(dir);
  return items(dir).filter((it) => it.n > floor && !answered(it)).flatMap((it) => {
    if (!it.stamps.length) return [`Q:${f}#${it.n} never sent: ${head(it)}`];
    const last = Math.max(...it.stamps);
    const h = (now - last / 1000) / 3600;
    return h > STALE_H ? [`Q:${f}#${it.n} sent ${new Date(last).toISOString().slice(0, 16)}Z, ${Math.floor(h)} h ago, no answer and no ask since: ${head(it)}`] : [];
  });
}

// The live tickets of the dir (issues/ or the dir itself), name -> text: a wontfix or cancelled one builds nothing (one
// run closed the ticket citing its prerequisite answer as a duplicate, and the merge waited for the MR step). A ticket
// builds an answer when its **Origin:** line cites it: a ticket that only asked the question (its body names the Q:)
// builds nothing of it.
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
    const hit = it.block.find((a) => PREREQ.some((r) => r.test(a)));
    if (!hit || it.lines.some((l) => NO_PREREQ.test(l))) return [];
    const cite = new RegExp(`^\\**Origin:\\**.*\\bQ:${escapeRe(f)}#${it.n}(?!\\d)`, "im");
    if ([...tk.values()].some((t) => cite.test(t))) return [];
    const routed = [...it.block.join(" ").matchAll(/->\s*tickets?\s+(\d+)/gi)].some(([, n]) => [...tk.keys()].some((k) => Number(k.match(/^\d+/)![0]) === Number(n)));
    if (routed) return [];
    return [`Q:${f}#${it.n}: "${[...hit.trim()].slice(0, 120).join("")}" names a prerequisite, and no ticket's **Origin:** line cites Q:${f}#${it.n}`];
  });
}

// The question and its recommendation, for one Telegram message (cut at 4000 characters by notify.ts): its asked
// stamps and precedent lines left out (a resend carried every old stamp), the question cut before the recommendation is.
const MESSAGE_MAX = 3600;
export function message(it: Item): string {
  const ls = it.lines.filter((l) => !STAMP.test(l) && !PRECEDENT.test(l));
  while (ls.length && !ls.at(-1)!.trim()) ls.pop();
  const rec = ls.filter((l, i) => i > 0 && (REC_LINE.test(l) || /(?:^|\s)->/.test(l)));
  const all = ls.join("\n").trim();
  if ([...all].length <= MESSAGE_MAX) return all;
  const q = ls.filter((l) => !rec.includes(l)).join("\n").trim(), room = MESSAGE_MAX - [...rec.join("\n")].length - rec.length - 3;
  return [`${[...q].slice(0, Math.max(200, room)).join("")}...`, ...rec].join("\n");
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
      return find(its, nums[0]) && answered(find(its, nums[0])!) ? 0 : 1;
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
        return !Number.isInteger(n) ? [`'${rest[ns.indexOf(n)]}' is no item number`] : !it ? [`no item ${n} in ${dir}/QUESTIONS.md`] : answered(it) ? [`item ${n} is answered already`] : [];
      });
      if (!ns.length || bad.length) {
        console.error(bad.join("\n") || "no item number given");
        return 1;
      }
      if (cmd === "stamp") stamp(dir, rest[0], ns);
      else console.log(ns.map((n) => message(find(its, n)!)).join("\n\n"));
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
  // an Answers round, an open item past the floor, one sent 13 h ago, one 2 h ago, a fence holding a fake item; undated
  // "-> <answer>" lines (one project's whole QUESTIONS.md), the user's words recorded as items, the tactics form "-> <rec>"
  // with its precedent lines (asked, built as recommended, unanswered), a batched "Answer (<date>): <n> ..." reply
  writeFileSync(join(d, "QUESTIONS.md"), [
    "# Questions", "",
    "1. Scope: old customers too?", "   Recommended: no.", "   Answer: the user 2026-03-01: yes.",
    "2. asked 2026-03-01 (from T:feat#04): a conversation in progress when its Agent is switched Off.", "    -> both engines the same.", "    Answered, the user 2026-03-01: yes, as recommended.",
    "3. Keep the rule? -> recommend: keep. Answer (the user, 2026-03-01): ok, as recommended. Routed -> nothing to build.",
    "4. Merge the seed? -> 2026-03-01: merge ticket 74 into v1.5 before this feature's MR.",
    "5. asked 2026-03-01 (from ticket 09; blocks nothing, built as recommended): two readings.", "    -> yes to both.", "    precedent: Q:feat#1 - old customers too.", "",
    "6. Second fix round on 85?", "   -> recommend: yes.", "   asked 2026-03-01T23:00Z", "",
    "7. The lost create answer, editing the name: what then?", "   -> recommend: stop on the weights step.", "   asked 2026-03-01T22:00Z", "   asked 2026-03-02T10:00Z",
    "8. Undo?", "```", "9. not an item", "```",
    "10. Order? -> 2026-03-01: ok go - merge and install first, push last",
    "11. Seed? -> 2026-03-01: build the seed first, then the screens.",
    "12. Credits row of the new table: it opens the licence page. Keep that? -> Keep; it changes when the repo goes public.",
    "22. Translation quality: ML Kit is rough on idioms (\u4e00\u4e3e\u4e24\u5f97 -> \"the approach is two.\"). Label it?",
    "13. Where does the signing key live?", "   -> On the user's Mac only, never in the repo.",
    "14. Hung 2026-03-01 \"go\": start the grind run (wave 1: tickets 02, 04).",
    "15. Routing (Hung 2026-03-01): one API set for every Agent; who holds the flag is asked in round 3.",
    "16. Seed data for the wallet?", "    -> yes, follow the seed with a note;", "    merge the wallet feature's ticket 74 into version/v1.5 before this feature's MR.",
    "17. Path matching misses cd: a fourth fix round?", "   Recommended: A.",
    "18. Rewrite the unpushed commits?", "   Recommended: A.", "   Answer (2026-03-01): 17 A, match by session id.", "   Answer (2026-03-01): 18 A, rewrite them.",
    "19. Board wording? -> 2026-03-01: keep; at narrow widths the activity drops first, then the ETA.",
    "20. Build a CS triage tool? -> 2026-03-01: No. Build something for the QC team first.",
    "21. When does the billing fix land? -> 2026-03-01: merge ticket 9 tr\u01b0\u1edbc khi deploy.",
    "## Answers (2026-03-02)", "8. no", "",
  ].join("\n") + "\n");
  writeFileSync(join(d, "issues", "12-seed.md"), "# 12\n\n**Origin:** Q:feat#11\n");
  writeFileSync(join(d, "issues", "14-dup.md"), "# 14\n\n**Status:** wontfix\n**Origin:** Q:feat#4\n\nDuplicate of Q:feat#4.\n");
  writeFileSync(join(d, "issues", "15-asked.md"), "# 15\n\n**Status:** done\n**Origin:** gate review\n\nAsked Q:feat#16 while building the wallet card.\n");
  const o = open(d, 4, now);
  ok("open lists past the floor: never sent, sent over 12 h ago; skips answered, an Answers round, a fresh send, a fenced line",
    o.length === 3 && o[0].startsWith("Q:feat#5 never sent: asked 2026-03-01") && o[1].startsWith("Q:feat#6 sent 2026-03-01T23:00Z, 13 h ago") && o[2].startsWith("Q:feat#22 never sent"), o);
  ok("open with no floor sees the earlier items as answered", open(d, 0, now).length === 3, open(d, 0, now));
  const its = items(d), yes = (n: number) => answered(find(its, n)!);
  ok("answered: Answer:, Answered,, inline Answer (, -> <date>, an Answers round", [1, 2, 3, 4, 8].every(yes), its.map((x) => [x.n, x.answers.length]));
  ok("answered: an undated -> line, inline or on its own line; a batched 'Answer (<date>): 17 A' under item 18",
    [12, 13, 16, 17].every(yes), its.map((x) => [x.n, x.answers.length]));
  ok("a record of the user's words is no open question", [14, 15].every(yes) && main(["answered", d, "14"]) === 0, its.map((x) => [x.n, x.record]));
  ok("unanswered: -> recommend:, Recommended:, a -> line with its precedent lines (the tactics form), a -> inside the question's text", ![5, 6, 7, 22].some(yes), its.map((x) => [x.n, x.answers]));
  ok("max is the highest item, a fenced number aside", Math.max(...its.map((x) => x.n)) === 22);
  const p = prereqs(d);
  ok("prereqs: a merge before the MR (inline, and on an undated answer's continuation line) and the Vietnamese 'before deploy'; a wontfix ticket or one only asking it clears nothing; an order inside the run is none",
    p.length === 3 && p[0].startsWith("Q:feat#4: \"-> 2026-03-01: merge ticket 74 into v1.5 before this feature's MR.\" names a prerequisite")
      && p[1].startsWith("Q:feat#16: \"merge the wallet feature's ticket 74") && p[2].startsWith("Q:feat#21:"), p);
  writeFileSync(join(d, "issues", "13-trial.md"), "# 13\n\n**Status:** ready\n**Origin:** Q:feat#4\n\nMerges ticket 74 first.\n");
  writeFileSync(join(d, "issues", "16-wallet.md"), "# 16\n\n**Status:** done\n**Origin:** Q:feat#16, Q:feat#21\n");
  ok("prereqs: a live ticket whose Origin line cites the answer clears it", prereqs(d).length === 0, prereqs(d));
  ok("text refuses an answered item", main(["text", d, "5", "2"]) === 1);
  stamp(d, "2026-03-02T12:00Z", [5, 6]);
  const q = readFileSync(join(d, "QUESTIONS.md"), "utf8");
  ok("stamp adds the line under each item, before its blank line, at its text's indent",
    q.includes("    precedent: Q:feat#1 - old customers too.\n   asked 2026-03-02T12:00Z\n\n6.") && q.includes("   asked 2026-03-01T23:00Z\n   asked 2026-03-02T12:00Z\n\n7."), q);
  ok("a stamp clears open", open(d, 4, now).length === 1, open(d, 4, now));
  ok("prose 'asked <date>' on the item line is no stamp", find(items(d), 2)!.stamps.length === 0);
  // a resend carried every old "asked" line, and notify cuts at 4000 characters: the question and its recommendation only
  const m6 = message(find(items(d), 6)!);
  ok("the message is the question and its recommendation, no asked stamp", m6 === "6. Second fix round on 85?\n   -> recommend: yes.", m6);
  const long: Item = { n: 9, start: 0, end: 0, lines: [`9. ${"why ".repeat(1500)}?`, "   -> recommend: keep it.", "   asked 2026-03-01T23:00Z"], answers: [], block: [], stamps: [], record: false };
  const ml = message(long);
  ok("a long question is cut before its recommendation is", [...ml].length <= 3600 && ml.endsWith("...\n   -> recommend: keep it."), ml.slice(-60));
  // the title of one run's file named answers, so every item read as an answer: max 0, and no Origin cited an answered one
  const d2 = join(t, "titled");
  mkdirSync(d2);
  writeFileSync(join(d2, "QUESTIONS.md"), [
    "# Questions (business answers, Precedents for later questions)", "",
    "1. Who sees it?", "   -> 2026-03-01: Staff only.", "2. Which release?", "3. Which page?", "",
    "## Round 2, explicit answers (2026-03-02)", "2. v1.5", "",
  ].join("\n") + "\n");
  const its2 = items(d2);
  ok("a title naming answers is no Answers heading; a later one is",
    its2.length === 3 && answered(find(its2, 1)!) && answered(find(its2, 2)!) && !answered(find(its2, 3)!),
    its2.map((x) => [x.n, x.answers]));
  ok("answersHeading", answersHeading("## Answers (Hung, 2026-12-02)") && answersHeading("## Answer (Hung): ok")
    && !answersHeading("# Questions (business answers from the user)") && !answersHeading("Answers: none"));
  rmSync(t, { recursive: true, force: true });
  console.log(bad ? `selftest: ${bad} failed` : "selftest ok");
  return bad ? 1 : 0;
}

// run as a script, not when precedent.ts imports answersHeading
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
