/**
 * Notify - Telegram ping when a pi turn that ran >= NOTIFY_MIN_SECONDS (default 5 min) settles, through the shared hook
 * ~/.agents/hooks/notify.ts, loaded in this process (credentials in ~/.agents/hooks/telegram.json; without them nothing
 * is sent).
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const NOTIFY = join(homedir(), ".agents", "hooks", "notify.ts");

export default async function (pi: ExtensionAPI) {
	if (!existsSync(NOTIFY)) return;
	const { run } = (await import(NOTIFY)) as typeof import("../../hooks/notify.ts");
	// A failed ping stays quiet (stderr would draw over the TUI) and never fails the turn.
	const notify = (mode: string, d: object) => run([mode, "pi"], JSON.stringify(d), { note: () => {} }).catch(() => {});
	// One pi process = one session. Start the clock on user input, not agent_start:
	// retries and compaction start extra agent runs inside one user turn.
	const key = `pi-${process.pid}`;
	pi.on("input", () => {
		notify("start", { key, cwd: process.cwd() });
	});
	pi.on("agent_settled", (_e, ctx) => {
		let message = "";
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type !== "message" || e.message.role !== "assistant") continue;
			const c = (e.message as { content: unknown }).content;
			const parts = Array.isArray(c) ? c.filter((x: any) => x?.type === "text").map((x: any) => x.text) : [String(c ?? "")];
			if (parts.join("").trim()) message = parts.join("\n");
		}
		// Not awaited: the send may wait on the network for up to 10 s while pi takes the next prompt.
		notify("stop", { key, cwd: process.cwd(), message });
	});
}
