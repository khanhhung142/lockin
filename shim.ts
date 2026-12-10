// Forwarding shims for hook and bin paths an install removes while an older agent session may still call them: pi and
// Claude Code keep the hook commands they started with, so a path gone under them breaks every call they make.
// usage: node shim.ts write <dangling link>  replace the link with a shim while a pi or Claude Code process lives;
//                                            exit 1 (writing nothing) when none does, so install.sh removes the link
//        node shim.ts stale <dir>...         print each shim in the dirs that no process older than it still needs
// A shim forwards to the pack file of the same name with another extension (test_guard.py -> test_guard.ts), or exits
// 0 when the pack has none. It is written in the language its old callers run the path with: Python for `.py`, Node for
// `.ts`, `.mjs` and `.js`, and a shell script for anything else (run directly).
import { spawnSync } from "node:child_process";
import { chmodSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

const MARK = "lockin shim";
const AGENTS = new Set(["pi", "claude"]);
const NODE = new Set([".ts", ".mjs", ".js"]);

/** Start times (ms) of the live pi and Claude Code processes. */
function agentStarts(): number[] {
	const ps = spawnSync("ps", ["-axo", "lstart=,comm="], { encoding: "utf8" });
	if (ps.status !== 0) throw new Error(`ps failed: ${ps.stderr}`);
	const starts: number[] = [];
	for (const line of ps.stdout.split("\n")) {
		const m = line.match(/^\s*(\w{3} \w{3} +\d+ [\d:]+ \d{4})\s+(.+?)\s*$/);
		if (m && AGENTS.has(basename(m[2]))) starts.push(new Date(m[1]).getTime());
	}
	return starts;
}

const stem = (f: string) => basename(f, extname(f));

function write(link: string): number {
	if (agentStarts().length === 0) return 1;
	const target = readlinkSync(link);
	let next: string | undefined;
	try {
		next = readdirSync(dirname(target)).find((f) => f !== basename(target) && stem(f) === stem(target));
	} catch {} // the whole pack dir is gone: nothing to forward to
	const run = next ? (NODE.has(extname(next)) ? [process.execPath, join(dirname(target), next)] : [join(dirname(target), next)]) : [];
	const ext = extname(link);
	const q = JSON.stringify;
	let body: string;
	if (ext === ".py") body = `# ${MARK}\n` + (run.length ? `import os, sys\nos.execv(${q(run[0])}, ${q(run)} + sys.argv[1:])\n` : "");
	else if (NODE.has(ext))
		body = `// ${MARK}\n` + (run.length ? `import { spawnSync } from "node:child_process";\nprocess.exit(spawnSync(${q(run[0])}, [...${q(run.slice(1))}, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1);\n` : "");
	else body = `#!/bin/sh\n# ${MARK}\n` + (run.length ? `exec ${run.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ")} "$@"\n` : "exit 0\n");
	rmSync(link);
	writeFileSync(link, body);
	chmodSync(link, 0o755);
	return 0;
}

function stale(dirs: string[]): number {
	const starts = agentStarts();
	for (const dir of dirs) {
		let names: string[] = [];
		try { names = readdirSync(dir); } catch { continue; }
		for (const n of names) {
			const f = join(dir, n);
			try {
				const st = statSync(f);
				if (!st.isFile() || st.size > 4096 || !readFileSync(f, "utf8").slice(0, 200).includes(MARK)) continue;
				if (!starts.some((s) => s < st.mtimeMs)) console.log(f);
			} catch {}
		}
	}
	return 0;
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "write" && args.length === 1) process.exit(write(args[0]));
else if (cmd === "stale") process.exit(stale(args));
else {
	console.error("usage: node shim.ts write <dangling link> | stale <dir>...");
	process.exit(2);
}
