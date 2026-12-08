// pack-check.ts - the pack's three writing rules as checks (AGENTS.md "Writing rules") and its tools index, run by
// `./install.sh --check`.
//
//   typescript  no `.py`, `.pyw` or `.pyi` file (any case) and no `python` call (`python`, `python3`, `Python3`, (allow-python: the rule)
//               `uv run`, `uvx`): the pack needs Node only, and new tools are TypeScript; the word Python in prose passes (allow-python: the rule)
//   english     no non-ASCII letter or combining mark (Vietnamese or other non-English prose) in any file, comments and
//               docs included; lines are NFC-normalized first, so text stored decomposed (an accent as its own mark)
//               fails too; an emoji's variation selector or keycap mark is no letter
//   private     no entry of the user's deny list, ~/.agents/lockin/deny-list.txt, kept outside the repo so the check
//               reveals nothing (one word or phrase per line, a line starting with `#` is a comment), and no token or
//               chat id by its shape, listed or not (a bot token, `chat_id = <number>`, GitHub, GitLab, AWS, Slack or
//               `sk-` keys); without the deny list, or with comments only, its entries pass with a notice
//   tools       every tool (bin/*, pi/*.ts, skills/<s>/*.sh|ts|mjs, skills/<s>/scripts/*, tests aside) has a line in
//               skills/lockin/TOOLS.md under its installed path, and every path a line names is a file of the pack
//
// A deny-list entry matches as a whole word with case, accents and separators ignored: both sides are folded (NFD,
// marks dropped, lowercased), and the entry's parts (split at spaces, `-`, `_`, `.` and case changes) may be joined by
// any run of those separators or none, line breaks included, so "Acme Corp" finds acme-corp, ACME_CORP, AcmeCorp and a
// phrase wrapped across lines. A word ends at any other character, at a case change (AcmeDriver) and at a letter-digit
// change (acme2), so VERIFY_ACME_DIR is found and acmecorporate is not.
//
// A line that must quote a `python` command or another language (test data, the user's own words) carries (allow-python: the rule)
// `allow-python: <why>` or `allow-lang: <why>`, and the quoted text sits in a quoted span on it ("...", '...' or `...`);
// the marker excuses nothing outside those spans, and the private check has no marker.
// Scans the files git lists (tracked and untracked, ignored ones such as .scratch and .worktrees skipped), or every
// file under <dir> outside git: each path, each file's lines and each symlink's target. Prints one line per finding;
// exit 1 on any.
//
// usage: node pack-check.ts [<dir>] | --selftest
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fold } from "./skills/lore/scripts/fold.ts";

// lower-case `python` words, `python2` and `python3` in any case (a disk that ignores case runs `Python3`), uv's runners; (allow-python: the rule)
// not the marker word (allow-python)
const PYTHON = new RegExp("(?<![\\w-])(?:python[23]?|[Pp][Yy][Tt][Hh][Oo][Nn][23])(?![\\w-])|\\buv\\s+run\\b|\\buvx\\b"); // allow-python: "the rule"
const PYTHON_FILE = /\.py[wi]?$/i;
const ALLOW_PYTHON = /\ballow-python:\s*\S/;
const FOREIGN = /(?=[\p{L}\p{M}])[^\x00-\x7f]/u; // run on NFC text; a mark left over has no composed form
const ALLOW_LANG = /\ballow-lang:\s*\S/;
// What a marker excuses: "...", `...`, and '...' that no letter touches (an apostrophe opens no span).
const SPANS = /"[^"\n]*"|`[^`\n]*`|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu;
// Secrets by shape: a bot token, a chat id given a value, and the common API key prefixes.
const TOKENS = [/\b\d{8,10}:[\w-]{35}(?![\w-])/, /\bchat[_ ]?id\b["']?\s*[:=]\s*["']?-?\d{6,}/i, /\bgh[pousr]_[A-Za-z0-9]{36}\b/,
	/\bglpat-[\w-]{20,}/, /\bsk-(?:ant-)?[\w-]{20,}/, /\bAKIA[0-9A-Z]{16}\b/, /\bxox[abprs]-[\w-]{10,}/];
const DENY_LIST = "~/.agents/lockin/deny-list.txt";
const TOOLS_INDEX = "skills/lockin/TOOLS.md";
const TOOL = /^(?:bin\/[^/]+|pi\/[^/]+\.ts|skills\/[^/]+\/[^/]+\.(?:sh|ts|mjs)|skills\/[^/]+\/scripts\/[^/]+)$/;
const installedPath = (f: string) => (f.startsWith("skills/") ? `~/.claude/${f}` : f.startsWith("bin/") ? `~/.agents/${f}` : `<lockin repo>/${f}`);

/** Tools without a TOOLS.md line, and TOOLS.md lines naming a path that is no file of the pack. */
function toolsIndex(root: string, list: string[]): string[] {
	const tools = list.filter((f) => TOOL.test(f) && !/\.test\./.test(f));
	if (!tools.length) return [];
	if (!list.includes(TOOLS_INDEX)) return [`${TOOLS_INDEX}: missing, and ${tools.length} tools need a line there`];
	const index = readFileSync(join(root, TOOLS_INDEX), "utf8");
	const out = tools.filter((f) => !index.includes("`" + installedPath(f) + "`")).map((f) => `${TOOLS_INDEX}: no line for ${installedPath(f)}`);
	for (const [, p] of index.matchAll(/`((?:~\/\.claude\/skills|~\/\.agents\/bin|<lockin repo>)\/[^`\s]+)`/g)) {
		if (!list.includes(p.replace(/^(?:~\/\.claude|~\/\.agents|<lockin repo>)\//, ""))) out.push(`${TOOLS_INDEX}: ${p} names no file of the pack`);
	}
	return out;
}
// Outside git: never the VCS dir, grind's private feature dirs and worktrees, or dependencies.
const SKIP = new Set([".git", ".scratch", ".worktrees", "node_modules"]);

function files(root: string): string[] {
	try {
		const out = execFileSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		return out.split("\0").filter(Boolean);
	} catch {
		const walk = (d: string): string[] =>
			readdirSync(join(root, d), { withFileTypes: true }).flatMap((e) => (SKIP.has(e.name) ? [] : e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
		return walk("");
	}
}

/** A line with its quoted spans blanked: what a marker leaves to check. */
const unquoted = (line: string) => line.replace(SPANS, (s) => " ".repeat(s.length));
/** An emoji's presentation selector and a keycap's mark dropped, the symbol or digit they follow kept. */
const emojiFree = (line: string) => line.replace(/([0-9#*])\uFE0F?\u20E3/gu, "$1").replace(/([\p{S}\p{Extended_Pictographic}])[\uFE0E\uFE0F]/gu, "$1");

// ---- the deny list ----
type Entry = { re: RegExp; head: boolean; tail: boolean };
const SEP = "[\\s_.\\-]*";
const CASE_CUT = /(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u;
const isWord = (c: string) => /[\p{L}\p{N}]/u.test(c);

/** The entries of the deny list, or null when it is missing; a line starting with `#` is a comment. */
function denyList(path: string): Entry[] | null {
	if (!existsSync(path)) return null;
	return readFileSync(path, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((e) => {
		const parts = e.split(/[\s_.-]+/).flatMap((p) => p.split(CASE_CUT)).filter(Boolean).map(fold);
		const re = new RegExp(parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(SEP), "gu");
		return { re, head: isWord(parts[0][0]), tail: isWord(parts.at(-1)!.at(-1)!) };
	});
}

/** A word edge between the characters at `a` and `b` of `text` (-1 or text.length past either end). */
function edge(text: string, a: number, b: number): boolean {
	if (a < 0 || b >= text.length) return true;
	const p = String.fromCodePoint(text.codePointAt(a)!), c = String.fromCodePoint(text.codePointAt(b)!);
	if (!isWord(p) || !isWord(c) || /\p{N}/u.test(p) !== /\p{N}/u.test(c)) return true;
	if (/\p{Ll}/u.test(p) && /\p{Lu}/u.test(c)) return true; // acmeDriver
	const next = text.slice(b + c.length).match(/^\p{M}*(.)/u)?.[1] ?? "";
	return /\p{Lu}/u.test(p) && /\p{Lu}/u.test(c) && /\p{Ll}/u.test(next); // ACMEDriver
}

/** [offset in text, folded word] of every deny-list entry in text. */
function denyHits(text: string, entries: Entry[]): [number, string][] {
	let f = "";
	const from: number[] = []; // the index in text of the character each folded unit came from
	for (let i = 0; i < text.length; ) {
		const ch = String.fromCodePoint(text.codePointAt(i)!), x = fold(ch);
		for (let k = 0; k < x.length; k++) from.push(i);
		f += x;
		i += ch.length;
	}
	// the character before folded unit k (skipping the marks folded away), and the one it starts
	const before = (k: number) => (k === 0 ? -1 : from[k - 1]);
	const at = (k: number) => (k === f.length ? text.length : from[k]);
	const out: [number, string][] = [];
	for (const e of entries) {
		e.re.lastIndex = 0;
		for (let m; (m = e.re.exec(f)); ) {
			const s = m.index, end = s + m[0].length;
			if ((!e.head || edge(text, before(s), at(s))) && (!e.tail || edge(text, before(end), at(end)))) out.push([from[s], m[0]]);
			else e.re.lastIndex = s + 1;
		}
	}
	return out;
}

function run(root: string): number {
	const deny = denyList(join(homedir(), ".agents/lockin/deny-list.txt"));
	const list = files(root);
	const found: Record<string, string[]> = { typescript: [], english: [], private: [], tools: toolsIndex(root, list) };
	for (const f of list) {
		let st;
		try { st = lstatSync(join(root, f)); } catch { continue; } // a tracked file deleted in the work tree
		let body = "", where = (n: number) => `${f}:${n}`;
		if (st.isSymbolicLink()) [body, where] = [readlinkSync(join(root, f)), () => `${f}: link target`]; // git stores the target
		else if (!st.isFile()) continue;
		else body = readFileSync(join(root, f), "utf8");
		if (body.includes("\0")) body = ""; // binary: its path only
		if (PYTHON_FILE.test(f)) found.typescript.push(`${f}: a Python file`);
		const units: [string, string][] = [[f, f], ...(body ? body.split("\n") : []).map((l, i): [string, string] => [where(i + 1), l])];
		for (const [at, line] of units) {
			if (PYTHON.test(line) && (!ALLOW_PYTHON.test(line) || PYTHON.test(unquoted(line)))) found.typescript.push(`${at}: a python call outside a quoted span of an allow-python: line`); // allow-python: "the message"
			const t = emojiFree(line.normalize("NFC"));
			const ch = (ALLOW_LANG.test(line) ? unquoted(t) : t).match(FOREIGN);
			if (ch) found.english.push(`${at}: "${ch[0]}", non-English text outside a quoted span of an allow-lang: line`);
			const tok = TOKENS.map((re) => line.match(re)?.[0]).find(Boolean);
			if (tok) found.private.push(`${at}: a token shape ("${tok.slice(0, 6)}...")`);
		}
		// the path, then the body as one text, so a phrase wrapped across lines is found; one finding per line
		const lines = new Map<string, string>();
		for (const [, w] of denyHits(f, deny ?? [])) if (!lines.has(f)) lines.set(f, w);
		for (const [i, w] of denyHits(body, deny ?? [])) {
			const at = where(body.slice(0, i).split("\n").length);
			if (!lines.has(at)) lines.set(at, w.replace(/\s+/g, " "));
		}
		for (const [at, w] of lines) found.private.push(`${at}: "${w}" is on the deny list`);
	}
	console.log("pack rules");
	for (const [check, hits] of Object.entries(found)) {
		if (check === "private" && !deny) console.log(`  NOTICE private: no deny list at ${DENY_LIST}, skipped (one word or phrase per line)`);
		else if (check === "private" && !deny.length) console.log(`  NOTICE private: the deny list at ${DENY_LIST} has no entry, skipped (one word or phrase per line)`);
		else if (!hits.length) console.log(`  ok ${check}`);
		for (const h of hits) console.log(`  FAIL ${check} ${h}`);
	}
	return Object.values(found).some((h) => h.length) ? 1 : 0;
}

// ---- selftest: runs the command on temp trees with a temp HOME holding the deny list ----
function selftest(): number {
	const t = mkdtempSync(join(tmpdir(), "pack-check-"));
	const put = (p: string, s: string) => {
		mkdirSync(dirname(join(t, p)), { recursive: true });
		writeFileSync(join(t, p), s);
	};
	const check = (dir: string) => {
		const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), join(t, dir)], { env: { ...process.env, HOME: join(t, "home") }, encoding: "utf8" });
		return { code: r.status, out: r.stdout + r.stderr };
	};
	let bad = 0;
	const ok = (cond: boolean, what: string, out: string) => {
		if (!cond) {
			bad++;
			console.log(`FAIL ${what}\n${out}`);
		}
	};
	const vi = "Xin ch\u00e0o, h\u1ecfi l\u1ea1i"; // Vietnamese, escaped so this file stays ASCII

	put("clean/README.md", "Plain English, a dash - and an arrow \u2192 and a box \u2500 are not letters.\n");
	put("clean/run.sh", `node x.ts # "python3 x.py" was here  allow-python: a note on the old call\n`); // allow-python: test data
	put("clean/notes.md", `The user said "${vi}" <!-- allow-lang: the user's words -->\n`);
	let r = check("clean");
	ok(r.code === 0 && /ok typescript/.test(r.out) && /ok english/.test(r.out), "a clean tree passes, marked lines included", r.out);
	ok(/NOTICE private: no deny list at ~\/\.agents\/lockin\/deny-list\.txt/.test(r.out), "no deny list: a notice, and a pass", r.out);

	put("bad/tool.py", "print(1)\n");
	put("bad/run.sh", "#!/bin/sh\nport=$(python3 -c 'print(1)')\n"); // allow-python: test data
	put("bad/skill.md", `# Skill\n\n${vi}\n`);
	put("bad/code.ts", `const w = "\u6f22\u5b57"; // allow-python: the wrong marker\n`);
	put("bad/AcmeCorp/x.md", "A plan for the acmecorp launch and /home/jdoe/src, not acmecorporate.\n");
	put("home/.agents/lockin/deny-list.txt", "# private words\nAcmeCorp\n# a private path\n/home/jdoe\n\n");
	r = check("bad");
	ok(r.code === 1, "a finding exits 1", r.out);
	ok(/FAIL typescript tool\.py: a Python file/.test(r.out), "a .py file fails", r.out);
	ok(r.out.includes("FAIL typescript run.sh:2: a python call"), "a python3 call fails", r.out); // allow-python: test data
	ok(/FAIL english skill\.md:3: "\u00e0"/.test(r.out), "Vietnamese in a skill fails", r.out);
	ok(/FAIL english code\.ts:1: "\u6f22"/.test(r.out), "CJK in code fails, another check's marker does not allow it", r.out);
	ok(/FAIL private AcmeCorp\/x\.md: "acmecorp"/.test(r.out), "a denied word in a path fails, reported folded", r.out);
	ok(/FAIL private AcmeCorp\/x\.md:1: "acmecorp"/.test(r.out), "a denied word fails, any case", r.out);
	ok((r.out.match(/FAIL private/g) ?? []).length === 2, "one finding per line, whole words only (acmecorporate passes)", r.out);
	ok(!/ok private/.test(r.out) && !/NOTICE/.test(r.out), "with a deny list the check runs", r.out);
	// accents: Vietnamese stored decomposed (the accent its own mark), names written with accents the deny list has not
	put("accents/skill.md", "Xin cha\u0300o\n");
	put("accents/notes.md", "Met Jos\u00e9 <!-- allow-lang: the user's words -->\nthen Jose\u0301 again\nand \u0110\u00d4NG too\n");
	put("home/.agents/lockin/deny-list.txt", "# private words\nAcmeCorp\n# a private path\n/home/jdoe\njose\ndong\n");
	r = check("accents");
	ok(/FAIL english skill\.md:1: "\u00e0"/.test(r.out), "decomposed Vietnamese fails, read as NFC", r.out);
	ok(/FAIL private notes\.md:1: "jose"/.test(r.out), "an accented form of a listed word fails, on an allow-lang: line too", r.out);
	ok(/FAIL private notes\.md:2: "jose"/.test(r.out), "a decomposed accented form fails", r.out);
	ok(/FAIL private notes\.md:3: "dong"/.test(r.out), "d with stroke, any case, folds to d", r.out);
	// a denied name glued to _, a digit or a case change, spelled with other separators, or wrapped across lines
	put("glued/x.md", "export VERIFY_ACMECORP_DIR=/srv\nbash acmecorp_driver.sh\nclass AcmecorpDriver {}\nthe acmecorp2 stack\nmyAcmecorp and ACMECORPDriver\nacme-corp\nacmecorporate, xacmecorp, acmecorpus and team pass\nblue_kite, bluekite, Blue Kite\nthe night\n  owl   labs team\nteam#7\nZoe\n");
	put("home/.agents/lockin/deny-list.txt", "# private words\nAcmeCorp\nblue-kite\nnight owl labs\nteam#7\nZo\u00eb\n");
	r = check("glued");
	const at = (ns: number[]) => ns.every((n) => new RegExp(`FAIL private x\\.md:${n}: `).test(r.out));
	ok(at([1, 2, 3, 4, 5]), "a denied name glued to _, a digit or a case change fails", r.out);
	ok(at([6, 8]), "separators fold: acme-corp for AcmeCorp, blue_kite, bluekite and Blue Kite for blue-kite", r.out);
	ok(!/x\.md:7:/.test(r.out), "inside a longer word it passes", r.out);
	ok(/FAIL private x\.md:9: "night owl labs"/.test(r.out), "a phrase matches across a line break and runs of spaces", r.out);
	ok(at([11]), "a # inside an entry is part of it", r.out);
	ok(at([12]), "an entry written with accents is folded too", r.out);
	put("home/.agents/lockin/deny-list.txt", "# only comments\n\n");
	r = check("glued");
	ok(r.code === 0 && /NOTICE private: the deny list at ~\/\.agents\/lockin\/deny-list\.txt has no entry/.test(r.out), "a comments-only list is reported empty", r.out);
	// a link target is content git stores; a token or chat id fails by its shape, listed or not
	put("home/.agents/lockin/deny-list.txt", "/home/jdoe\n");
	put("tokens/notes.md", `bot ${"123456789"}:${"A1b2".repeat(8)}xyz\nchat_id = ${"-100"}987654321\nchat id 42 and port 123456789 pass\n`); // built, so this file has no token shape
	symlinkSync("/home/jdoe/private", join(t, "tokens/link"));
	r = check("tokens");
	ok(/FAIL private link: link target: "\/home\/jdoe"/.test(r.out), "a symlink target is checked", r.out);
	ok(/FAIL private notes\.md:1: a token shape/.test(r.out) && /FAIL private notes\.md:2: a token shape/.test(r.out) && !/notes\.md:3/.test(r.out), "a bot token and a chat id fail by shape", r.out);
	// a marker excuses only a quoted span; Python files and calls of every spelling; an emoji with a variation selector
	const py = "python"; // allow-python: "test data"
	put("marks/a.md", `said "${vi}" <!-- allow-lang: the user's words -->\n${vi} <!-- allow-lang: not quoted -->\nrun \`${py}3 x\` allow-${py}: quoted\n${py}3 x # allow-${py}: not quoted\n`);
	for (const f of ["b.pyw", "c.pyi", "D.PY"]) put(`marks/${f}`, "1\n");
	put("marks/e.sh", `P${py.slice(1)}3 x\nuv run x.py\nthe P${py.slice(1)} language\n`);
	put("marks/f.md", "warn \u26a0\ufe0f ok \u2714\ufe0f 1\ufe0f\u20e3 \u2764\ufe0f\nq\u0301\n");
	r = check("marks");
	ok(!/a\.md:1:/.test(r.out) && /FAIL english a\.md:2:/.test(r.out), "allow-lang: excuses a quoted span only", r.out);
	ok(!/a\.md:3:/.test(r.out) && /FAIL typescript a\.md:4:/.test(r.out), "allow-python: excuses a quoted span only", r.out); // allow-python: "the test name"
	ok(["b.pyw", "c.pyi", "D.PY"].every((n) => r.out.includes(`FAIL typescript ${n}: a Python file`)), ".pyw, .pyi and .PY files fail", r.out);
	ok(/FAIL typescript e\.sh:1:/.test(r.out) && /FAIL typescript e\.sh:2:/.test(r.out) && !/e\.sh:3:/.test(r.out), "Python3 and uv run fail, the word Python in prose passes", r.out); // allow-python: "the test name"
	ok(!/f\.md:1:/.test(r.out), "an emoji with a variation selector or keycap passes", r.out);
	ok(/FAIL english f\.md:2: "\u0301"/.test(r.out), "a combining mark NFC cannot compose fails", r.out);
	// the tools index: a tool needs a line under its installed path, a line needs its file
	put("tools/bin/w.sh", "#!/bin/sh\n");
	put("tools/skills/x/scripts/a.ts", "1\n");
	put("tools/skills/x/scripts/a.test.ts", "1\n");
	r = check("tools");
	ok(/FAIL tools skills\/lockin\/TOOLS\.md: missing, and 2 tools need a line there/.test(r.out), "tools without an index fail", r.out);
	put("tools/skills/lockin/TOOLS.md", "- `~/.agents/bin/w.sh` - waits\n- `~/.claude/skills/x/scripts/gone.ts` - gone\n");
	r = check("tools");
	ok(/FAIL tools skills\/lockin\/TOOLS\.md: no line for ~\/\.claude\/skills\/x\/scripts\/a\.ts/.test(r.out) && !/a\.test\.ts/.test(r.out) && !/w\.sh/.test(r.out), "a tool without a line fails, tests aside", r.out);
	ok(/FAIL tools skills\/lockin\/TOOLS\.md: ~\/\.claude\/skills\/x\/scripts\/gone\.ts names no file/.test(r.out), "a line naming a gone file fails", r.out);
	put("clean/.scratch/x/DECISIONS.md", "AcmeCorp\n");
	r = check("clean");
	ok(r.code === 0 && /ok private/.test(r.out), "skipped dirs (.scratch) are not the pack", r.out);

	rmSync(t, { recursive: true, force: true });
	console.log(bad ? `selftest: ${bad} failed` : "selftest ok: clean pass, Python files and calls, non-English text, decomposed text, emoji selectors, deny list (words, paths, case, accents, separators, glued names, wrapped phrases, link targets, token shapes, missing or empty file), markers on quoted spans only, skipped dirs, tools index"); // allow-python: "test name"
	return bad ? 1 : 0;
}

const arg = process.argv[2];
process.exitCode = arg === "--selftest" ? selftest() : run(arg ?? dirname(fileURLToPath(import.meta.url)));
