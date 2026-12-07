#!/usr/bin/env python3
"""Block raw input to a real Android phone. Shared by Claude Code, Cursor and pi.

Hung's phone is in his hands while agents test on it: a raw `adb shell input keyevent BACK` once landed in Lark
while he used it. Input goes through the project's driver (HanBubble: verify-hanbubble's `hb`), which refuses
when another app is in front. Emulators (`-s emulator-N`, `ANDROID_SERIAL=emulator-N`) are exempt.

Modes (stdin = the tool's hook JSON), same contract as test_guard.py:
  --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
  --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
  --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
  --selftest run the asserts below
"""
import json
import re
import sys

# adb in command position (line start, after ;&|( or `do`/`then`, an env assignment, or a path such as
# ~/Library/Android/sdk/platform-tools/adb), then `input <event>` anywhere in the rest of that command, quotes included.
# shortcut: `$ADB shell input ...` and input sent from a script file pass; add them if an agent starts doing that.
RAW_INPUT = re.compile(
    r"(?:^|[;&|(\n]|\b(?:do|then|else|xargs|exec|time)\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*[^\s;&|()'\"]*\badb\b([^;&|\n]*?)"
    r"\binput\s+(?:keyevent|tap|swipe|text|motionevent|draganddrop|press|roll|keycombination)\b")
EMULATOR = re.compile(r"(?:-s\s+|ANDROID_SERIAL=)['\"]?emulator-\d+")
HINT = (
    "Raw adb input can land in whatever app the phone's owner has open. "
    "Drive the phone through the project's driver, which checks the app in front first: for HanBubble "
    "`.agents/skills/verify-hanbubble/scripts/hb tap|tap-text|type|key|swipe` (see that skill's SKILL.md)."
)


def verdict(cmd: str):
    for line in cmd.splitlines() or [cmd]:
        m = RAW_INPUT.search(line)
        if m and not EMULATOR.search(line):
            return "raw `adb shell input` to a phone"
    return None


def message(what):
    return f"phone-guard: blocked {what}. {HINT}"


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "--check"
    if mode == "--selftest":
        return selftest()
    if mode == "--check":
        cmd = sys.argv[2] if len(sys.argv) > 2 else sys.stdin.read()
    else:
        try:
            data = json.load(sys.stdin)
        except Exception:
            return 0  # fail open on malformed input: never break the agent's shell
        cmd = (data.get("tool_input") or {}).get("command", "") if mode == "--claude" else data.get("command", "")
    what = verdict(cmd or "")
    if mode == "--cursor":
        out = {"permission": "deny", "agent_message": message(what), "user_message": f"phone-guard: {what}"} if what else {"permission": "allow"}
        print(json.dumps(out))
        return 0
    if what:
        sys.stderr.write(message(what) + "\n")
        return 2
    return 0


def selftest():
    block = [
        "adb shell input keyevent 4",
        "adb -s 5950ecd4 shell input keyevent KEYCODE_BACK",
        "ANDROID_SERIAL=5950ecd4 adb shell input tap 540 1200",
        "~/Library/Android/sdk/platform-tools/adb -s 5950ecd4 shell input swipe 540 2000 540 600 300",
        "adb shell 'input keyevent 4; sleep 1; input keyevent 4'",
        "for i in 1 2; do adb -s 5950ecd4 shell input keyevent BACK; sleep 1; done",
        "cd /tmp && adb shell input text HBNFHYAJ0Z",
        "adb shell am start -W -n x/.Main && adb shell input keyevent 4",
    ]
    allow = [
        "adb -s emulator-5554 shell input keyevent 4",
        "ANDROID_SERIAL=emulator-5554 adb shell input tap 1 2",
        "adb -s 5950ecd4 exec-out screencap -p > shot.png",
        "adb shell dumpsys input_method | grep mInputShown",
        "adb shell am start -W -n com.khanhhung.hanbubble/.MainActivity",
        "grep -n 'adb shell input' .agents/skills/verify-hanbubble/features/theme.md",
        "rg \"adb_ shell input tap\" scripts/hb",
        "H=.agents/skills/verify-hanbubble/scripts/hb; $H key back",
        "adb shell settings put system font_scale 1.3",
    ]
    for c in block:
        assert verdict(c), f"should block: {c}"
    for c in allow:
        assert not verdict(c), f"should allow: {c} (got {verdict(c)})"
    print(f"selftest ok: {len(block)} blocked, {len(allow)} allowed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
