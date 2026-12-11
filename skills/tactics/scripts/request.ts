#!/usr/bin/env node
/*
request.ts - keeps a task's REQUEST.md (tactics "Shared record") by machine, so no agent copies the user's words by hand.

    request.ts bind <session id> <feature dir> [<hidden dir>]   grind.sh runs it for every command that names a dir
    request.ts --selftest

`bind` points the session at that dir (the latest bind wins) and, when the dir has no REQUEST.md yet, creates it with
the session's earlier messages read from its transcript. After that, `append` (called by the prompt hooks: Claude Code
`hooks/lockin_mode.ts`, the pi lockin extension) adds each message the user sends, verbatim, numbered.
A message naming the hidden per-wave check goes whole to <hidden dir>/REQUEST.md, and the feature dir gets only its
heading (grind's wave-review.md "Secrecy"), since implementers read the feature dir.
REQUEST_HOME overrides the home dir for the bindings and transcripts (tests).
*/
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readSession } from "../../replay/scripts/sessions.ts";

type Binding = { dir: string; hidden: string };

const home = () => process.env.REQUEST_HOME || os.homedir();
const bindingFile = (sid: string) => path.join(home(), ".agents", "lockin", "requests", sid.replace(/[^\w.-]/g, "_"));
const HIDDEN = /wave[- ]?review/i;
const REMINDER = /\n*LOCKIN MODE ACTIVE\.[^\n]*$/; // pi's injected reminder, if a transcript ever folds it into the message
const HEADING = /^## .*, message (\d+)\b.*$/gm;

const today = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
const quote = (text: string) => text.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");

/** The text of the last entry, unquoted, or null. */
function lastEntry(doc: string): string | null {
	const at = [...doc.matchAll(HEADING)].at(-1);
	if (!at) return null;
	return doc.slice((at.index ?? 0) + at[0].length).trim().split("\n").map((l) => l.replace(/^> ?/, "")).join("\n");
}

/** Appends one message to <dir>/REQUEST.md (or its hidden copy); a message equal to the last entry is not added twice. */
export function write(b: Binding, text: string, at = new Date()): boolean {
	const msg = text.replace(REMINDER, "").replace(/\s+$/, "");
	if (!msg.trim()) return false;
	const file = path.join(b.dir, "REQUEST.md");
	const doc = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "# Request (the user's messages, verbatim)\n";
	const hide = HIDDEN.test(msg) && b.hidden;
	if (!hide && lastEntry(doc) === msg) return false;
	const n = Math.max(0, ...[...doc.matchAll(HEADING)].map((m) => Number(m[1]))) + 1;
	const head = `## ${today(at)}, message ${n}`;
	if (hide) {
		fs.mkdirSync(b.hidden, { recursive: true });
		fs.appendFileSync(path.join(b.hidden, "REQUEST.md"), `\n${head}\n\n${quote(msg)}\n`);
	}
	fs.appendFileSync(file, `${doc.endsWith("\n") ? "" : "\n"}${fs.existsSync(file) ? "" : doc}\n${head}\n\n${hide ? "> (kept outside the feature dir)" : quote(msg)}\n`);
	return true;
}

/** The session's transcript: pi `<root>/<project>/<time>_<id>.jsonl`, Claude Code `<root>/<project>/<id>.jsonl`. */
function transcript(sid: string): string | null {
	for (const root of [path.join(home(), ".pi/agent/sessions"), path.join(home(), ".claude/projects")]) {
		let dirs: string[] = [];
		try { dirs = fs.readdirSync(root); } catch { continue; }
		for (const d of dirs) {
			let files: string[] = [];
			try { files = fs.readdirSync(path.join(root, d)); } catch { continue; }
			const f = files.find((x) => x === `${sid}.jsonl` || x.endsWith(`_${sid}.jsonl`));
			if (f) return path.join(root, d, f);
		}
	}
	return null;
}

export function bind(sid: string, dir: string, hidden = ""): void {
	if (!sid || !fs.existsSync(dir)) return;
	const b = { dir: path.resolve(dir), hidden: hidden && path.resolve(hidden) };
	fs.mkdirSync(path.dirname(bindingFile(sid)), { recursive: true });
	fs.writeFileSync(bindingFile(sid), JSON.stringify(b));
	if (fs.existsSync(path.join(b.dir, "REQUEST.md"))) return;
	const t = transcript(sid);
	const asks = t ? readSession(t).asks.filter((a) => !a.sidechain) : [];
	for (const a of asks) write(b, a.text, new Date(Date.parse(a.at) || Date.now()));
}

/** The prompt hooks' entry: the message goes to the dir this session last bound; no binding, nothing happens. */
export function append(sid: string, text: string): boolean {
	try {
		const b = JSON.parse(fs.readFileSync(bindingFile(sid), "utf8")) as Binding;
		return fs.existsSync(b.dir) ? write(b, text) : false;
	} catch {
		return false; // never block a prompt
	}
}

function selftest(): number {
	const t = fs.mkdtempSync(path.join(os.tmpdir(), "request-"));
	process.env.REQUEST_HOME = t;
	const fails: string[] = [];
	const check = (name: string, ok: boolean) => { if (!ok) fails.push(name); };
	const dir = path.join(t, "proj/.scratch/feat"), hidden = path.join(t, "proj/.scratch/.hidden/feat");
	fs.mkdirSync(dir, { recursive: true });
	const proj = path.join(t, ".pi/agent/sessions/--proj--");
	fs.mkdirSync(proj, { recursive: true });
	const msg = (at: string, text: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] } });
	fs.writeFileSync(path.join(proj, "2026-01-02T03-04-05-000Z_s1.jsonl"), [msg("2026-01-02T03:04:05Z", "build the page\n\nwith two lines"), msg("2026-01-02T03:05:00Z", "ok")].join("\n") + "\n");

	check("no binding: nothing written", !append("s1", "hello") && !fs.existsSync(path.join(dir, "REQUEST.md")));
	bind("s1", dir, hidden);
	let doc = fs.readFileSync(path.join(dir, "REQUEST.md"), "utf8");
	check("bind backfills the earlier messages, verbatim and numbered", doc.includes("## 2026-01-02, message 1\n\n> build the page\n>\n> with two lines\n") && doc.includes("message 2\n\n> ok\n"));
	check("append adds the next number", append("s1", "make it blue") && fs.readFileSync(path.join(dir, "REQUEST.md"), "utf8").includes(", message 3\n\n> make it blue\n"));
	check("the same message twice in a row is kept once", !append("s1", "make it blue\n"));
	check("an empty message is skipped", !append("s1", "  \n"));
	append("s1", "fix the login\n\nLOCKIN MODE ACTIVE. Route this message per the lockin skill (x).");
	doc = fs.readFileSync(path.join(dir, "REQUEST.md"), "utf8");
	check("the injected lockin reminder is cut", doc.includes("> fix the login\n") && !doc.includes("LOCKIN MODE"));
	append("s1", "skip the wave review this time");
	doc = fs.readFileSync(path.join(dir, "REQUEST.md"), "utf8");
	check("a message naming the hidden check stays out of the feature dir", !HIDDEN.test(doc) && doc.includes(", message 5\n\n> (kept outside the feature dir)\n")
		&& fs.readFileSync(path.join(hidden, "REQUEST.md"), "utf8").includes(", message 5\n\n> skip the wave review this time\n"));
	const other = path.join(t, "proj/.scratch/other");
	fs.mkdirSync(other);
	fs.writeFileSync(path.join(other, "REQUEST.md"), "# Request\n\n## 2026-01-01, message 7\n\n> old\n");
	bind("s1", other);
	check("a later bind moves the session and keeps an existing file", append("s1", "next") && fs.readFileSync(path.join(other, "REQUEST.md"), "utf8").endsWith(", message 8\n\n> next\n"));
	bind("s2", path.join(t, "proj/.scratch/new"));
	check("bind to a missing dir does nothing", !append("s2", "x"));
	fs.mkdirSync(path.join(t, "proj/.scratch/new"));
	bind("s2", path.join(t, "proj/.scratch/new"));
	check("bind with no transcript creates no file until a message comes", !fs.existsSync(path.join(t, "proj/.scratch/new/REQUEST.md")) && append("s2", "hi") && fs.readFileSync(path.join(t, "proj/.scratch/new/REQUEST.md"), "utf8").startsWith("# Request"));
	fs.rmSync(t, { recursive: true, force: true });
	if (fails.length) { for (const f of fails) console.log(`FAIL ${f}`); return 1; }
	console.log("selftest ok: 11 cases");
	return 0;
}

if (import.meta.main) {
	const [cmd, ...a] = process.argv.slice(2);
	if (cmd === "--selftest") process.exitCode = selftest();
	else if (cmd === "bind" && a.length >= 2) bind(a[0], a[1], a[2]);
	else { console.error("usage: request.ts bind <session id> <feature dir> [<hidden dir>] | --selftest"); process.exitCode = 2; }
}
