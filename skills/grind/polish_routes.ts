// Routes to POLISH.md that land on an item which does not carry them; grind.sh check and set done call it.
//
// A DECISIONS.md line routed "-> POLISH N", or a QUESTIONS.md answer sending its build to "POLISH N", must find item N
// carrying it: one run renumbered POLISH.md mid-run, and six follow-ups and two answers then pointed at unrelated,
// finished items, so nobody built them (retro 2026-12-05).
//
// An item carries a line when its source (the words before the first " - ", after a leading "(status)") is the line's id,
// the item says "also <id>" (or "QUESTIONS <n>" for an answer), or it quotes the line (a backticked name, four words in a row).
// Prints each miss with the item it landed on; exit 1 when there is one.
import { readFileSync } from "node:fs";
import { escapeRe } from "../../hooks/overrides.ts";

// A word boundary over Unicode letters and digits, so a quoted name with accents or digits matches whole (JS \b knows only ASCII).
const W = "[\\p{L}\\p{N}_]";
const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;

// The file's lines, split at every line break (\v, \f, U+2028 and the like too); null when the file is missing
function lines(p: string): string[] | null {
  let s: string;
  try {
    s = readFileSync(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const x = s.replace(/\r\n?/g, "\n").split(/[\n\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (x[x.length - 1] === "") x.pop();
  return x;
}

const cut = (s: string, n: number) => [...s].slice(0, n).join("");
const norm = (x: string) => x.trim().toLowerCase().replace(/[-_\s]+/gu, " ");

function key(x: string): string {
  const m = x.match(/\d+/);
  return m ? BigInt(m[0]).toString() : norm(x);
}

function source(item: string): string {
  const m = item.replace(/^\([^)]*\)\s*/u, "").match(/^(.+?) - /);
  return m ? m[1] : "";
}

// The item quotes the line: a backticked name, or four words in a row, of the line's text after its first colon.
function shares(line: string, item: string): boolean {
  const c = line.indexOf(":");
  const text = c < 0 ? line : line.slice(c + 1);
  if ([...text.matchAll(/`([^`]+)`/g)].some(([, t]) => [...t].length >= 4 && item.includes(`\`${t}\``))) return true;
  const w = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const iw = " " + (item.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(" ") + " ";
  for (let i = 0; i + 3 < w.length; i++) if (iw.includes(` ${w.slice(i, i + 4).join(" ")} `)) return true;
  return false;
}

function main(d: string): number {
  const pol = lines(`${d}/POLISH.md`);
  const dec = pol && lines(`${d}/DECISIONS.md`);
  if (!pol || !dec) return 0;
  const items = new Map<number, string[]>();
  for (const l of pol) {
    const m = l.match(/^(\d+)\.\s+(.*)/u);
    if (m) items.set(Number(m[1]), [...(items.get(Number(m[1])) ?? []), m[2]]);
  }
  const landed = (its: string[]) => (its.length ? cut(its[0], 70) : "no such item");
  let bad = 0;
  dec.forEach((l, i0) => {
    const m = l.match(/^- (.+?) - /);
    if (!m) return;
    const lid = m[1];
    const ids = [lid, ...[...lid.matchAll(/\(([^)]+)\)/g)].map((x) => x[1])]; // "POLISH 36 (polish-b)" is also "polish-b"
    for (const [, n] of l.matchAll(/-> *POLISH (\d+)/g)) {
      const its = items.get(Number(n)) ?? [];
      const ok = its.some((it) => ids.some((x) => key(source(it)) === key(x) || norm(source(it)) === norm(x)
        || new RegExp(`(?<!${W})also ${escapeRe(norm(x))}${B}`, "u").test(norm(it)))) || its.some((it) => shares(l, it));
      if (!ok) {
        bad = 1;
        console.log(`${i0 + 1}: ${cut(l, 140)}  [POLISH ${n}: ${landed(its)}]`);
      }
    }
  });
  // An answer in QUESTIONS.md that sends its build to "POLISH N" (not a question citing its source, "N. (POLISH M) ...").
  const qs = lines(`${d}/QUESTIONS.md`) ?? [];
  let answers = false;
  qs.forEach((l, i0) => {
    if (l.startsWith("#")) {
      answers = l.toLowerCase().includes("answer");
      return;
    }
    const m = l.match(/^(\d+)\. (?!\(POLISH)/);
    if (!(answers && m)) return;
    for (const [, n] of l.matchAll(/POLISH (\d+)/g)) {
      const its = items.get(Number(n)) ?? [];
      const q = new RegExp(`(?<!${W})QUESTIONS ${m[1]}(?!${W})`, "u");
      if (!its.some((it) => q.test(it) || shares(l, it))) {
        bad = 1;
        console.log(`QUESTIONS.md ${i0 + 1}: ${cut(l, 140)}  [POLISH ${n}: ${landed(its)}]`);
      }
    }
  });
  return bad;
}

process.exitCode = main(process.argv[2]);
