// Link IDs in a feature dir's Decision records; grind.sh check calls it for dirs carrying the .link-ids marker.
//
// References between records (question numbers, tickets, commits, sessions) lived only as prose, so no script could
// follow them and earlier answers were asked again. In an opted-in dir every decision start in DECISIONS.md (a top-level list bullet or numbered item, or a
// line starting with T:) starts with its ticket's T:<feature>#<NN>; continuation lines (one sentence per line), nested
// bullets, table rows, quotes and fenced blocks are not decision starts. T:<feature>#00 is no ticket: it starts a decision
// made before any ticket exists (tactics, the Solution step), so it needs no ticket file; every other number does.
// Every Q: or T: reference in DECISIONS.md and QUESTIONS.md has the form Q:<feature>#<n> or
// T:<feature>#<NN>, except inside code (spans and fenced blocks, paired as CommonMark pairs them) and URLs or paths.
// An unclosed fence is reported, since it hides every line after it.
// Commit shas and session ids carry no prefix to check.
// Whether a cited question or ticket exists in another feature is precedent.ts's job (it reports dangling links).
// Prints one line per problem, naming the file, line and expected form; exit 1 when there is one.
import { readFileSync, readdirSync, realpathSync, existsSync } from "node:fs";
import { basename } from "node:path";

const T_FORM = "T:<feature>#<NN> (the ticket number as its file name writes it, two digits or more)";
const Q_FORM = "Q:<feature>#<n> (the QUESTIONS.md item number)";
const WELL = { T: /^T:[\w.-]+#\d{2,}(?![\p{L}\p{N}_#])/u, Q: /^Q:[\w.-]+#[1-9]\d*(?![\p{L}\p{N}_#])/u };
// A reference starts at a Q or T alone at a word start, right before a colon and a non-space: "Q: why" is prose; after a
// slash it is a path segment ("wiki.test/T:Page", a URL written without its scheme), not a link.
const REF = /(?<![\p{L}\p{N}_/])[QT]:(?=\S)/gu;
// Inline code spans quote a form, as in `Q:<feature>#<n>`, rather than link; they are not checked. A span opens with a
// run of backticks and closes at the next run of the same length, so ``a `b` c`` is one span.
const CODE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
// A URL's path or query may hold "/T:" (a wiki page); it is an address, not a link.
const URL = /\b[a-z][a-z\d+.-]*:\/\/\S+/gi;
// A fence: three or more backticks or tildes; it closes at a line of the same character, at least as long, and nothing else.
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

const cut = (s: string, n = 140) => [...s].slice(0, n).join("");
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").replace(/\r\n?/g, "\n").split("\n") : []);

function main(dir: string): number {
  const feature = basename(realpathSync(dir));
  const issues = existsSync(`${dir}/issues`) ? `${dir}/issues` : dir;
  const tickets = new Set(readdirSync(issues).filter((f) => /^\d+-.*\.md$/.test(f)).map((f) => f.match(/^\d+/)![0]));
  const out: string[] = [];
  const say = (file: string, i: number, why: string, l: string) => out.push(`${file}:${i + 1}: ${why}: ${cut(l)}`);
  for (const file of ["DECISIONS.md", "QUESTIONS.md"]) {
    let open: { fence: string; i: number; l: string } | null = null;
    read(`${dir}/${file}`).forEach((l, i) => {
      const f = l.match(FENCE);
      if (open) {
        if (f && f[1][0] === open.fence[0] && f[1].length >= open.fence.length && !f[2].trim()) open = null;
        return; // everything inside a fence, its closing line too
      }
      if (f && !(f[1][0] === "`" && f[2].includes("`"))) {
        open = { fence: f[1], i, l };
        return;
      }
      const text = l.replace(CODE, (c) => " ".repeat(c.length)).replace(URL, (u) => " ".repeat(u.length));
      for (const m of text.matchAll(REF)) {
        const k = m[0][0] as "Q" | "T";
        if (!WELL[k].test(text.slice(m.index))) {
          const tok = text.slice(m.index).match(/^\S+/)![0];
          say(file, i, `malformed link "${tok}", expected ${k === "T" ? T_FORM : Q_FORM}`, l);
        }
      }
      if (file !== "DECISIONS.md" || !/^(?:[-*+] |\d+[.)] |T:)/.test(l)) return;
      const lead = l.match(/^(?:(?:[-*+]|\d+[.)]) +)?T:([\w.-]+)#(\d+)/);
      if (!lead) say(file, i, `does not start with its ticket's Link ID, expected "- T:${feature}#<NN> - <question> - <decision> - <why>"`, l);
      else if (lead[1] !== feature) say(file, i, `starts with another feature's ticket, expected T:${feature}#<NN>`, l);
      else if (lead[2] !== "00" && !tickets.has(lead[2]) && WELL.T.test(`T:${feature}#${lead[2]}`)) say(file, i, `no ticket ${lead[2]} in ${feature}, expected the T: ID of a ticket file here`, l);
    });
    if (open) say(file, open.i, `unclosed code fence, so no line after it is checked; close it with a line of ${open.fence}`, open.l);
  }
  for (const l of out) console.log(l);
  return out.length ? 1 : 0;
}

process.exitCode = main(process.argv[2]);
