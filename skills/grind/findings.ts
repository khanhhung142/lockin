// Files a review report's findings: each `bug` into its ticket's fix round, each `polish` into POLISH.md.
//
//     node findings.ts <feature-dir> <report>        (grind.sh findings <feature-dir> <report>)
//     node findings.ts polish <feature-dir> <NN>     stale.ts lines on stdin into POLISH.md (grind.sh recheck, deadline pace)
//     node findings.ts note <feature-dir> <mark> <text>  one item into POLISH.md, once per mark (grind.sh suite, a test budget)
//
// The orchestrator copied findings by hand and folded polish into fix rounds; the longer rewrites drew 2-3 new bugs per
// round, three rounds on four tickets (a 15-ticket run). A fix round now carries bugs only, and polish waits in
// POLISH.md for the user's pick at Gate 4 (wave-review.md "Orchestrator, after the report").
//
// A finding is a heading `### <n>. \`bug\` <title>` (or `polish`) whose body has a line `- Ticket: <NN>`; the body runs
// to the next heading. Lines naming the hidden review dir are dropped (copy cited evidence with grind.sh evidence) and
// printed. A rerun adds nothing twice: each filed finding carries `(finding <report file>#<n>)`.
// Exit 1, writing nothing, when a bug names no ticket or a ticket file that does not exist.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

type Finding = { n: string; tag: "bug" | "polish"; title: string; ticket: string; body: string[] };

const HIDDEN = /wave[- ]?review/i;
// The cleanup template has one home, wave-review.md; a new POLISH.md ends with it.
const CLEANUP = (readFileSync(join(dirname(import.meta.filename), "references/wave-review.md"), "utf8").split("cleanup template")[1] ?? "").match(/```markdown\n([\s\S]*?)```/)?.[1] ?? "## Cleanup\n";

export function parse(report: string): Finding[] {
	const out: Finding[] = [];
	let cur: Finding | null = null;
	for (const line of report.split("\n")) {
		const h = line.match(/^###\s+(\d+)\.\s+`(bug|polish)`\s+(?:[-:]\s+)?(.*)$/);
		if (h) {
			cur = { n: h[1], tag: h[2] as Finding["tag"], title: h[3].trim(), ticket: "", body: [] };
			out.push(cur);
			continue;
		}
		if (/^#{1,3}\s/.test(line)) { cur = null; continue; }
		if (!cur) continue;
		const t = line.match(/^\s*(?:-\s*)?Ticket:\s*(\d+)/i);
		if (t && !cur.ticket) cur.ticket = t[1].padStart(2, "0");
		else cur.body.push(line);
	}
	for (const f of out) while (f.body.length && !f.body.at(-1)!.trim()) f.body.pop();
	return out;
}

const ticketFile = (dir: string, nn: string) => {
	for (const d of [join(dir, "issues"), dir]) {
		if (!existsSync(d)) continue;
		const f = readdirSync(d).find((x) => new RegExp(`^0*${Number(nn)}-.*\\.md$`).test(x));
		if (f) return join(d, f);
	}
	return null;
};

export function file(dir: string, reportPath: string): { lines: string[]; code: number } {
	const src = basename(reportPath);
	const found = parse(readFileSync(reportPath, "utf8"));
	const log: string[] = [];
	const bad = found.filter((f) => f.tag === "bug" && (!f.ticket || !ticketFile(dir, f.ticket)));
	if (bad.length) return { code: 1, lines: bad.map((f) => `${src} #${f.n} (bug): ${f.ticket ? `no ticket file ${f.ticket}` : "no `- Ticket: <NN>` line"}`) };
	const clean = (f: Finding) => f.body.filter((l) => !HIDDEN.test(l) || (log.push(`dropped from #${f.n}: ${l.trim()}`), false));
	const mark = (f: Finding) => `(finding ${src}#${f.n})`;

	const bugs = new Map<string, Finding[]>();
	for (const f of found.filter((x) => x.tag === "bug")) bugs.set(f.ticket, [...(bugs.get(f.ticket) ?? []), f]);
	for (const [nn, fs] of bugs) {
		const tf = ticketFile(dir, nn)!;
		let doc = readFileSync(tf, "utf8");
		const fresh = fs.filter((f) => !doc.includes(mark(f)));
		if (!fresh.length) continue;
		const round = (doc.match(/^## Fix round\b/gm) ?? []).length + 1;
		doc = doc.replace(/\s*$/, "\n");
		doc += `\n## Fix round${round > 1 ? ` ${round}` : ""}\n\n`;
		for (const f of fresh) doc += `### ${f.title} ${mark(f)}\n\n${clean(f).join("\n").trim()}\n\n`;
		doc += fresh.map((f) => `- [ ] Fixed: ${f.title}; its check in the ticket's tests.sh`).join("\n") + "\n";
		writeFileSync(tf, doc);
		log.push(`bug -> ticket ${nn}, fix round ${round}: ${fresh.map((f) => `#${f.n}`).join(" ")}`);
	}

	const added = addPolish(dir, found.filter((f) => f.tag === "polish").map((f) => ({ ticket: f.ticket, title: f.title, mark: mark(f), body: clean(f) })));
	if (added.length) log.push(`polish -> POLISH ${added[0]}${added.length > 1 ? `-${added.at(-1)}` : ""}`);
	if (!found.length) log.push(`${src}: no \`### <n>. \`bug\`\` or \`polish\` headings`);
	return { code: 0, lines: log };
}

// Append items to POLISH.md before its Cleanup section, numbered on; an item whose mark the file holds is not added
// again. Returns the numbers added.
export function addPolish(dir: string, items: { ticket: string; title: string; mark: string; body: string[] }[]): number[] {
	if (!items.length) return [];
	const pf = join(dir, "POLISH.md");
	const doc = existsSync(pf) ? readFileSync(pf, "utf8") : `# Polish\n\n${CLEANUP}`;
	const at = doc.search(/^## Cleanup\b/m);
	let head = at < 0 ? doc : doc.slice(0, at);
	const tail = at < 0 ? `\n${CLEANUP}` : doc.slice(at);
	let n = Math.max(0, ...[...head.matchAll(/^(\d+)\.\s/gm)].map((m) => Number(m[1])));
	const added: number[] = [];
	for (const f of items.filter((x) => !doc.includes(x.mark))) {
		n++;
		added.push(n);
		const body = f.body.map((l) => (l.trim() ? `   ${l.trim()}` : "")).join("\n").trim();
		head = head.replace(/\s*$/, "\n\n") + `${n}. ${f.ticket ? `Ticket ${f.ticket}. ` : ""}${f.title} ${f.mark}\n${body ? `   ${body}\n` : ""}`;
	}
	if (added.length) writeFileSync(pf, `${head.replace(/\s*$/, "\n\n")}${tail}`);
	return added;
}

// Stale tests a ticket in a fix round leaves under the deadline pace (grind.sh recheck), one per stdin line
// as stale.ts prints it ("<path>:<line> asserts \"<text>\" - MISSING ..."), filed as known bugs; prints "POLISH <n>, ..."
// with each item's number, the ones already filed included.
export function polishStale(dir: string, nn: string, lines: string[]): string {
	const items = lines.filter((l) => l.trim()).map((l) => {
		const where = l.split(" asserts ")[0].trim();
		return { ticket: nn, title: `Stale test ${l.trim().replace(/ - MISSING.*$/, "")}, text ticket ${nn} removed; accepted as a known bug under the deadline pace.`, mark: `(stale ${where}, ticket ${nn})`, body: [] };
	});
	addPolish(dir, items);
	const doc = readFileSync(join(dir, "POLISH.md"), "utf8");
	return items.map((x) => `POLISH ${doc.split("\n").find((l) => l.includes(x.mark))?.match(/^(\d+)\./)?.[1] ?? "?"}`).join(", ");
}

function selftest(): number {
	const t = mkdtempSync(join(tmpdir(), "findings-"));
	const dir = join(t, ".scratch/feat");
	mkdirSync(join(dir, "issues"), { recursive: true });
	writeFileSync(join(dir, "issues/05-x.md"), "# 05\n\n**Status:** done\n\n- [x] it works\n");
	const report = join(t, "wave-3.md");
	writeFileSync(report, [
		"# Review", "", "## Findings", "",
		"### 1. `bug` Save drops the last row", "- Ticket: 05", "- Steps: save twice", "- Evidence: .scratch/.wave-review/feat/shot.png", "",
		"### 2. `polish` - Button 2 px low", "Ticket: 5", "- Where: the header", "",
		"## Out of scope", "", "### 3. not a finding",
	].join("\n"));
	const fails: string[] = [];
	const ok = (name: string, c: boolean) => { if (!c) fails.push(name); };
	let r = file(dir, report);
	const tk = readFileSync(join(dir, "issues/05-x.md"), "utf8");
	ok("a bug lands in its ticket's fix round with an open box", r.code === 0 && tk.includes("## Fix round\n\n### Save drops the last row (finding wave-3.md#1)\n\n- Steps: save twice") && tk.includes("- [ ] Fixed: Save drops the last row"));
	ok("a line naming the hidden dir is dropped and reported", !HIDDEN.test(tk) && r.lines.some((l) => l.startsWith("dropped from #1")));
	const pol = readFileSync(join(dir, "POLISH.md"), "utf8");
	ok("polish goes to POLISH.md before Cleanup", /^1\. Ticket 05\. Button 2 px low \(finding wave-3\.md#2\)\n   - Where: the header\n/m.test(pol) && pol.indexOf("## Cleanup") > pol.indexOf("1. Ticket"));
	ok("a new POLISH.md ends with the cleanup template of wave-review.md", pol.trimEnd().endsWith("checked by name and date so nothing of another project is touched.") && pol.includes("\n1. Repo: images"));
	r = file(dir, report);
	ok("a rerun files nothing twice", r.lines.length === 0 && readFileSync(join(dir, "issues/05-x.md"), "utf8") === tk);
	writeFileSync(report, "### 1. `bug` Crash\n- Steps: open\n\n### 2. `polish` Gap\n- Ticket: 05\n");
	r = file(dir, report);
	ok("a bug with no ticket line fails and writes nothing", r.code === 1 && r.lines[0].includes("no `- Ticket") && readFileSync(join(dir, "POLISH.md"), "utf8") === pol);
	writeFileSync(join(t, "fix-2.md"), "### 1. `bug` Still drops\n- Ticket: 05\n- Steps: x\n\n### 2. `polish` Gap\n- Ticket: 05\n");
	file(dir, join(t, "fix-2.md"));
	ok("a second report opens fix round 2 and numbers polish on", readFileSync(join(dir, "issues/05-x.md"), "utf8").includes("## Fix round 2\n") && /^2\. Ticket 05\. Gap/m.test(readFileSync(join(dir, "POLISH.md"), "utf8")));
	const st = polishStale(dir, "05", ["e2e/a.spec.ts:3 asserts \"Old title\" - MISSING from the targeted commands"]);
	ok("a stale test is filed once as a known bug numbered on", st === "POLISH 3" && polishStale(dir, "05", ["e2e/a.spec.ts:3 asserts \"Old title\" - MISSING from the targeted commands"]) === "POLISH 3"
		&& /^3\. Ticket 05\. Stale test e2e\/a\.spec\.ts:3 asserts "Old title", text ticket 05 removed; accepted as a known bug under the deadline pace\. \(stale e2e\/a\.spec\.ts:3, ticket 05\)$/m.test(readFileSync(join(dir, "POLISH.md"), "utf8")));
	rmSync(t, { recursive: true, force: true });
	for (const f of fails) console.log(`FAIL ${f}`);
	if (!fails.length) console.log("selftest ok: 8 cases");
	return fails.length ? 1 : 0;
}

if (import.meta.main) {
	const a = process.argv.slice(2);
	if (a[0] === "--selftest") process.exitCode = selftest();
	else if (a[0] === "note" && a.length === 4 && existsSync(a[1])) console.log(`POLISH ${addPolish(a[1], [{ ticket: "", title: a[3], mark: a[2], body: [] }])[0] ?? "(already filed)"}`);
	else if (a[0] === "polish" && a.length === 3 && existsSync(a[1])) console.log(polishStale(a[1], a[2], readFileSync(0, "utf8").split("\n")));
	else if (a.length === 2 && existsSync(a[0]) && existsSync(a[1])) {
		const r = file(a[0], a[1]);
		for (const l of r.lines) (r.code ? console.error : console.log)(l);
		process.exitCode = r.code;
	} else { console.error("usage: findings.ts <feature-dir> <report> | polish <feature-dir> <NN> < stale.ts lines | note <feature-dir> <mark> <text> | --selftest"); process.exitCode = 2; }
}
