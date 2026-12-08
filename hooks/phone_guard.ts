/**
 * Block raw input to a real Android phone. Shared by Claude Code, Cursor and pi.
 *
 * The user's phone is in their hands while agents test on it: a raw `adb shell input keyevent BACK` once landed in a
 * chat app while they used it. Input goes through the project's driver (for example a verify skill's `app-driver`), which
 * refuses when another app is in front. Emulators (`-s emulator-N`, `ANDROID_SERIAL=emulator-N`) are exempt.
 *
 * Modes (stdin = the tool's hook JSON), same contract as test_guard.ts:
 *   --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
 *   --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
 *   --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
 *   --selftest run the asserts below
 */
import { type Block, runGuard, splitlines } from "./overrides.ts";

// adb in command position (line start, after ;&|( or `do`/`then`, an env assignment, or a path such as
// ~/Library/Android/sdk/platform-tools/adb), then `input <event>` anywhere in the rest of that command, quotes included.
// shortcut: `$ADB shell input ...` and input sent from a script file pass; add them if an agent starts doing that.
const RAW_INPUT = new RegExp(
	String.raw`(?:^|[;&|(\n]|\b(?:do|then|else|xargs|exec|time)\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*[^\s;&|()'"]*\badb\b([^;&|\n]*?)` +
		String.raw`\binput\s+(?:keyevent|tap|swipe|text|motionevent|draganddrop|press|roll|keycombination)\b`,
);
const EMULATOR = /(?:-s\s+|ANDROID_SERIAL=)['"]?emulator-\d+/;
const HINT =
	"Raw adb input can land in whatever app the phone's owner has open. " +
	"Drive the phone through the project's driver, which checks the app in front first, for example " +
	"a verify skill's `.agents/skills/verify-<app>/scripts/<driver> tap|tap-text|type|key|swipe` (see that skill's SKILL.md).";

/** What the command would send to a phone, or null to allow. */
export function verdict(cmd: string): string | null {
	const lines = splitlines(cmd);
	for (const line of lines.length ? lines : [cmd]) {
		if (RAW_INPUT.test(line) && !EMULATOR.test(line)) return "raw `adb shell input` to a phone";
	}
	return null;
}

function message(what: string): string {
	return `phone-guard: blocked ${what}. ${HINT}`;
}

function block(cmd: string): Block | null {
	const what = verdict(cmd);
	return what ? { agent: message(what), user: `phone-guard: ${what}` } : null;
}

/** The block message `--check` prints, or null to allow; pi's guards extension calls it in process. */
export function check(cmd: string): string | null {
	return block(cmd)?.agent ?? null;
}

function selftest(): number {
	const fail = (what: string): never => {
		throw new Error(what);
	};
	const block = [
		"adb shell input keyevent 4",
		"adb -s 5950ecd4 shell input keyevent KEYCODE_BACK",
		"ANDROID_SERIAL=5950ecd4 adb shell input tap 540 1200",
		"~/Library/Android/sdk/platform-tools/adb -s 5950ecd4 shell input swipe 540 2000 540 600 300",
		"adb shell 'input keyevent 4; sleep 1; input keyevent 4'",
		"for i in 1 2; do adb -s 5950ecd4 shell input keyevent BACK; sleep 1; done",
		"cd /tmp && adb shell input text HBNFHYAJ0Z",
		"adb shell am start -W -n x/.Main && adb shell input keyevent 4",
	];
	const allow = [
		"adb -s emulator-5554 shell input keyevent 4",
		"ANDROID_SERIAL=emulator-5554 adb shell input tap 1 2",
		"adb -s 5950ecd4 exec-out screencap -p > shot.png",
		"adb shell dumpsys input_method | grep mInputShown",
		"adb shell am start -W -n com.example.app/.MainActivity",
		"grep -n 'adb shell input' .agents/skills/verify-app/features/theme.md",
		'rg "adb_ shell input tap" scripts/app-driver',
		"H=.agents/skills/verify-app/scripts/app-driver; $H key back",
		"adb shell settings put system font_scale 1.3",
	];
	for (const c of block) if (!verdict(c)) fail(`should block: ${c}`);
	for (const c of allow) if (verdict(c)) fail(`should allow: ${c} (got ${verdict(c)})`);
	console.log(`selftest ok: ${block.length} blocked, ${allow.length} allowed`);
	return 0;
}

if (import.meta.main) process.exitCode = runGuard(block, selftest);
