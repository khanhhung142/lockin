/**
 * Override prefixes shared by the guards: `ALLOW_<X>="<reason>" <command>`, plus the log helpers every guard uses.
 *
 * A bare `ALLOW_LOW_DISK=1` became a habit (retro 2026-12-07: five implementers prefixed it, then the disk ran out),
 * so an override names its reason in words, and every override a guard honours is appended to
 * ~/.agents/hooks/overrides.log as `<iso time>\t<cwd>\t<reason>\t<command>` for the replay to count.
 *
 * Also the guards' shared plumbing: the guard list (`GUARDS`), each guard's `main()` (`runGuard`), and the Python
 * path functions their rules were written against (`os.path.join`, `normpath`, `expanduser`), plus the small file and
 * text helpers the pack's other scripts import from here.
 *
 * Not a hook: guards import it (`node overrides.ts --selftest` runs its asserts).
 */
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let LOG = join(homedir(), ".agents", "hooks", "overrides.log");

/** Every guard (`hooks/<name>.ts`), in the order the tools run them and pi reports the first block: wire-hooks.ts wires
 * these into Claude Code and Cursor, and pi's guards extension imports these, so a new guard is one more name here. */
export const GUARDS = ["test_guard", "mr_guard", "worktree_guard", "checkout_guard", "disk_guard", "phone_guard", "wait_guard"];

/** A guard's block: the message the agent reads (stderr, Cursor's `agent_message`, pi's reason) and Cursor's short
 * `user_message`. */
export type Block = { agent: string; user: string };

/** A guard's `main()`, the same for every guard: `--selftest` runs `selftest`; `--claude` and `--check` block with exit 2
 * and the message on stderr; `--cursor` prints Cursor's JSON reply and exits 0. Malformed input passes: a guard must
 * never break the agent's shell. */
export function runGuard(decide: (cmd: string, cwd?: string) => Block | null, selftest: () => number): number {
	const mode = process.argv[2] ?? "--check";
	if (mode === "--selftest") return selftest();
	const input = hookInput(mode);
	if (!input) return 0;
	const block = decide(input.cmd, input.cwd);
	if (mode === "--cursor") {
		console.log(pyJson(block ? { permission: "deny", agent_message: block.agent, user_message: block.user } : { permission: "allow" }));
		return 0;
	}
	if (!block) return 0;
	process.stderr.write(block.agent + "\n");
	return 2;
}

/** Point the overrides log elsewhere (selftests use /dev/null or a temp file). */
export function setLog(path: string): void {
	LOG = path;
}

/** The value of `VAR=...` set in the command (quotes stripped), "" when set empty, or null when not set. */
export function reason(cmd: string, v: string): string | null {
	const m = new RegExp(`(?:^|[\\s;&|(])${escapeRe(v)}=(?:"([^"]*)"|'([^']*)'|([^\\s;&|)]*))`).exec(cmd);
	if (!m) return null;
	return (m[1] ?? m[2] ?? m[3]).trim();
}

/** Words that hold a reason's place without being one: a flag (`true`), a template's slot (`<reason>`, `tbd`). */
const PLACEHOLDERS = new Set(["true", "yes", "tbd", "tba", "todo", "fixme", "xxx", "placeholder", "reason", "why", "none", "null", "undefined", "foo", "bar", "baz", "here", "something", "whatever", "later", "test", "testing"]);

/** A reason is words, not a flag: it needs a word of 3 or more letters that is not a placeholder (`1`, `true`, `tbd`,
 * `<reason>`), outside any variable or substitution (`$REASON`, `${WHY}`, `$(cat f)`), which the guard sees unexpanded.
 * shortcut: a nested `$(... $(...))` leaves its outer tail as words; no override in the logs nests one. */
export function valid(why: string): boolean {
	const words = why.replace(/\$\{[^}]*\}|\$\([^)]*\)|`[^`]*`|\$\w+/g, " ").toLowerCase().match(/[a-z]{3,}/g) ?? [];
	return words.some((w) => !PLACEHOLDERS.has(w));
}

export function record(why: string, cmd: string): void {
	try {
		const oneLine = [...cmd.split(/\s+/).filter(Boolean).join(" ")].slice(0, 500).join("");
		appendFileSync(LOG, `${stamp(true)}\t${process.cwd()}\t${why}\t${oneLine}\n`);
	} catch {}
}

/** `s` as a regex matching it literally, outside a character class; valid with the `u` flag too. */
export function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Local time as Python's `time.strftime('%Y-%m-%dT%H:%M:%S' + ('%z' if zone))`, so the log lines keep their form. */
export function stamp(zone = false): string {
	const d = new Date();
	const p = (n: number) => String(Math.abs(n)).padStart(2, "0");
	const s = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
	if (!zone) return s;
	const off = -d.getTimezoneOffset();
	return `${s}${off < 0 ? "-" : "+"}${p(Math.trunc(off / 60))}${p(off % 60)}`;
}

/** Python's `repr()` of a string: the hook logs quote commands this way, and the replay scorer reads them back with
 * `ast.literal_eval`. shortcut: escapes Latin-1 non-printables only, not other non-printable Unicode (U+2028 and the like). */
export function pyRepr(s: string): string {
	const q = s.includes("'") && !s.includes('"') ? '"' : "'";
	let out = q;
	for (const ch of s) {
		const c = ch.codePointAt(0)!;
		if (ch === "\\" || ch === q) out += "\\" + ch;
		else if (ch === "\n") out += "\\n";
		else if (ch === "\r") out += "\\r";
		else if (ch === "\t") out += "\\t";
		else if (c < 0x20 || (c >= 0x7f && c <= 0xa0) || c === 0xad) out += "\\x" + c.toString(16).padStart(2, "0");
		else out += ch;
	}
	return out + q;
}

/** The command a guard checks, and the cwd the tool sent: `--check` takes argv[3] (or stdin), every other mode the tool's
 * JSON on stdin (`--claude`: `tool_input.command`). null on malformed JSON: fail open, never break the agent's shell. */
export function hookInput(mode: string): { cmd: string; cwd?: string } | null {
	if (mode === "--check") return { cmd: process.argv.length > 3 ? process.argv[3] : readFileSync(0, "utf8") };
	try {
		const data = JSON.parse(readFileSync(0, "utf8"));
		const cmd = mode === "--claude" ? (data.tool_input || {}).command : data.command;
		return { cmd: typeof cmd === "string" ? cmd : "", cwd: typeof data.cwd === "string" && data.cwd ? data.cwd : undefined };
	} catch {
		return null;
	}
}

/** Python's `json.dumps` of a flat object of strings (`, ` and `: ` separators, ASCII only), so Cursor sees the same bytes. */
export function pyJson(o: Record<string, string>): string {
	const ascii = (s: string) => JSON.stringify(s).replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
	return "{" + Object.entries(o).map(([k, v]) => `${ascii(k)}: ${ascii(v)}`).join(", ") + "}";
}

/** Python's `os.path.join` of two parts: an absolute second part replaces the first. */
export function pyJoin(a: string, b: string): string {
	return b.startsWith("/") || !a ? b : a.endsWith("/") ? a + b : `${a}/${b}`;
}

/** Python's `os.path.normpath`: no trailing slash, `..` kept only above a relative start, a leading `//` kept. */
export function normpath(p: string): string {
	if (!p) return ".";
	const lead = p.startsWith("//") && !p.startsWith("///") ? 2 : p.startsWith("/") ? 1 : 0;
	const out: string[] = [];
	for (const c of p.split("/")) {
		if (!c || c === ".") continue;
		if (c !== ".." || (!lead && !out.length) || out.at(-1) === "..") out.push(c);
		else out.pop();
	}
	return "/".repeat(lead) + out.join("/") || ".";
}

/** Python's `os.path.expanduser` for `~` and `~/...` ($HOME, trailing slashes dropped).
 * shortcut: `~user` stays as written (Python looks the user up); no command in the logs uses it. */
export function expandUser(p: string): string {
	if (p !== "~" && !p.startsWith("~/")) return p;
	return (process.env.HOME ?? "").replace(/\/+$/, "") + p.slice(1) || "/";
}

/** Python's `str.splitlines()`: every line boundary Python knows (`\r\n`, `\r`, `\v`, `\f`, `\x1c`-`\x1e`, `\x85`,
 * U+2028, U+2029 besides `\n`), no empty last line after a final break, `[]` for "". */
export function splitlines(s: string): string[] {
	const lines = s.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

export function isDir(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** A JSON object (not null, not an array). */
export function isDict(x: unknown): x is Record<string, any> {
	return !!x && typeof x === "object" && !Array.isArray(x);
}

/** A text file's lines with universal newlines (`\r\n`, `\r`, `\n`), no empty last line after a final break. */
export function fileLines(f: string): string[] {
	const lines = readFileSync(f, "utf8").split(/\r\n|\r|\n/);
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

function selftest(): number {
	const eq = (a: unknown, b: unknown, what: string) => {
		if (a !== b) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
	};
	eq(reason('ALLOW_LOW_DISK="ticket 3 hotfix, 8 GB is enough" git worktree add x', "ALLOW_LOW_DISK"), "ticket 3 hotfix, 8 GB is enough", "double quotes");
	eq(reason("cd a && ALLOW_SLEEP='deploy needs 2 min' sleep 120", "ALLOW_SLEEP"), "deploy needs 2 min", "single quotes");
	eq(reason("ALLOW_LOW_DISK=1 git worktree add x", "ALLOW_LOW_DISK"), "1", "bare value");
	eq(reason("ALLOW_LOW_DISK= git worktree add x", "ALLOW_LOW_DISK"), "", "empty value");
	eq(reason("git worktree add x", "ALLOW_LOW_DISK"), null, "not set");
	eq(reason("XALLOW_LOW_DISK=1 git worktree add x", "ALLOW_LOW_DISK"), null, "longer name");
	for (const bad of ["1", "", "true", "YES", "ok", "0"]) eq(valid(bad), false, `invalid ${bad}`);
	// an unexpanded variable: the guard sees the text, not what the shell would put there
	for (const bad of ["$REASON", "${REASON}", "${WHY:-later}", "$(cat why.txt)", "`cat why.txt`", "$REASON $DETAIL"]) eq(valid(bad), false, `variable ${bad}`);
	// a placeholder word, alone or with other placeholders and punctuation
	for (const bad of ["tbd", "TBD", "todo", "<reason>", "reason", "n/a", "placeholder", "xxx", "fixme", "TODO: tbd", "reason here", "none"]) eq(valid(bad), false, `placeholder ${bad}`);
	for (const good of ["hotfix", "one-off docs worktree", "8 GB left, single ticket", "wait for $SVC to restart, no health endpoint", "deploy reason: no signal"]) eq(valid(good), true, `valid ${good}`);
	eq(pyRepr("it's \"x\"\n\\"), "'it\\'s \"x\"\\n\\\\'", "repr both quotes");
	eq(pyRepr("it's"), '"it\'s"', "repr single quote");
	eq(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d{4}$/.test(stamp(true)), true, "stamp with zone");
	eq(pyJson({ permission: "deny", m: "é \"x\"" }), '{"permission": "deny", "m": "\\u00e9 \\"x\\""}', "json.dumps form"); // allow-lang: test data, a non-ASCII letter
	for (const flags of ["", "u"]) eq(new RegExp(`^${escapeRe("a-b/c.*+?^${}()|[]\\")}$`, flags).test("a-b/c.*+?^${}()|[]\\"), true, `escapeRe /${flags}`);
	for (const [a, b, want] of [["/a", "b", "/a/b"], ["/a/", "b", "/a/b"], ["/a", "/b", "/b"], ["/a", "", "/a/"], ["", "b", "b"]]) eq(pyJoin(a, b), want, `join ${a} ${b}`);
	for (const [s, want] of [["", []], ["a", ["a"]], ["a\n", ["a"]], ["a\r\nb\rc\u2028d", ["a", "b", "c", "d"]], ["\n\n", ["", ""]], ["a\x0bb", ["a", "b"]]] as const) eq(JSON.stringify(splitlines(s)), JSON.stringify(want), `splitlines ${JSON.stringify(s)}`);
	for (const [p, want] of [["/a/./b/../c/", "/a/c"], ["/..", "/"], ["../a/..", ".."], ["a/../..", ".."], ["//a//b", "//a/b"], ["///a", "/a"], ["", "."], ["a/..", "."]]) eq(normpath(p), want, `normpath ${p}`);
	console.log("selftest ok: reason parsing and validation");
	return 0;
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	process.exitCode = args.length === 1 && args[0] === "--selftest" ? selftest() : 2;
}
