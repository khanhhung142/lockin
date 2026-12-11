/**
 * Keep /lockin sticky in Claude Code: UserPromptSubmit hook.
 *
 * `/lockin [task]` turns the mode on for this session, `/lockin off` turns it off.
 * While on, every prompt gets a one-line reminder injected as context (stdout, exit 0).
 * State is one empty file per session id under ~/.agents/lockin/state/.
 *
 * Modes:
 *   --claude    stdin = UserPromptSubmit JSON {"session_id", "prompt", ...}
 *
 * Every prompt, lockin on or off, also goes verbatim to the REQUEST.md of the dir this session last named in a grind.sh
 * command (skills/tactics/scripts/request.ts).
 *   --selftest  run the asserts below
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { append } from "../skills/tactics/scripts/request.ts";

const STATE = join(homedir(), ".agents", "lockin", "state");
const SKILL = "~/.claude/skills/lockin/SKILL.md";
export const REMINDER =
	`LOCKIN MODE ACTIVE. Route this message per the lockin skill (${SKILL}): ` +
	"open with the `lockin · <route> · <step>` status line, keep the todo list in sync, " +
	"stop at gates for the user. Turn off with /lockin off.";
const CMD = /^\s*\/(?:lockin:)?lockin(?![\w-])(.*)$/s;

/** [new active, text to inject or null]. */
export function decide(prompt: string, active: boolean): [boolean, string | null] {
	const m = CMD.exec(prompt || "");
	if (m) {
		if (m[1].trim().toLowerCase() === "off") return [false, "Lockin mode is now OFF for this session. Drop the status line and stop routing."];
		return [true, null]; // the skill itself loads on the slash command
	}
	return [active, active ? REMINDER : null];
}

function main(): number {
	if (process.argv[2] === "--selftest") return selftest();
	let data: { session_id?: unknown; prompt?: unknown };
	try {
		data = JSON.parse(readFileSync(0, "utf8"));
	} catch {
		return 0; // fail open
	}
	const sid = String(data?.session_id || "").replace(/[^\w.-]/g, "_");
	if (!sid) return 0;
	const flag = join(STATE, sid);
	const active = existsSync(flag);
	const [newActive, text] = decide(String(data.prompt ?? ""), active);
	if (newActive !== active) {
		if (newActive) {
			mkdirSync(STATE, { recursive: true });
			writeFileSync(flag, "");
		} else rmSync(flag);
	}
	append(String(data.session_id), String(data.prompt ?? ""));
	if (text) console.log(text);
	return 0;
}

function selftest(): number {
	const cases: [string, boolean, [boolean, string | null] | boolean][] = [
		["/lockin build the pricing page", false, [true, null]],
		["/lockin", false, [true, null]],
		["/lockin:lockin go", false, [true, null]],
		["/lockin off", true, false],
		["  /lockin OFF ", true, false],
		["fix the login bug", true, [true, REMINDER]],
		["fix the login bug", false, [false, null]],
		["what does /lockin do?", false, [false, null]],
		["/lockin-mode go", false, [false, null]],
	];
	for (const [prompt, active, want] of cases) {
		const got = decide(prompt, active);
		const ok = typeof want === "boolean" ? got[0] === want : got[0] === want[0] && got[1] === want[1];
		if (!ok) throw new Error(`decide(${JSON.stringify(prompt)}, ${active}) = ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
	}
	console.log(`selftest ok: ${cases.length} cases`);
	return 0;
}

if (import.meta.main) process.exitCode = main();
