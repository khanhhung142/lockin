/**
 * Block branch switches in a repo's main checkout. Shared by Claude Code, Cursor and pi.
 *
 * The main checkout (the repo dir itself, not a linked worktree) is the one the user works in and `make dev` runs from.
 * Agents read other branches with `git show <ref>:<path>`, and build or merge in a worktree under <project>/.worktrees/.
 * Past mistakes: grind runs switched two repos off the user's branch to read code and to merge into a feature branch
 * (2026-11-23).
 *
 * Blocks `git checkout <branch|commit>`, `git checkout -b/-B/--detach/--orphan`, `git switch ...` when the target dir is a
 * main checkout and the branch would change. Allows file restores (`git checkout -- f`, `git checkout <ref> <path>`),
 * linked worktrees, no-ops (already on that branch), and an explicit `ALLOW_CHECKOUT=1` prefix (the user asked for it).
 *
 * Also blocks `git stash` (push, pop, apply, drop, clear...; `list` and `show` pass) in a repo with more than one worktree:
 * the stash is one stack for every worktree, so a pop can take another agent's entry (one grind ticket popped another's,
 * 2026-12-05) or lint-staged's backup. `ALLOW_STASH=1` lets it through.
 *
 * Modes (stdin = the tool's hook JSON), same contract as test_guard.ts and worktree_guard.ts:
 *   --claude   PreToolUse:  {"tool_input": {"command": ...}, "cwd": ...} -> exit 2 + stderr to block
 *   --cursor   beforeShellExecution: {"command": ..., "cwd": ...} -> stdout {"permission": ...}
 *   --check    plain command string as argv[2], cwd = process cwd; exit 2 + stderr reason to block (pi)
 *   --selftest run the asserts below
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Block, expandUser, isDir, normpath, pyJoin, runGuard } from "./overrides.ts";
import { shlexSplit } from "./test_guard.ts";

const SWITCH_FLAGS = new Set(["-b", "-B", "--orphan", "--detach", "-c", "-C", "--create", "--force-create"]);
const VALUE_FLAGS = new Set(["-b", "-B", "--orphan", "-c", "-C", "--create", "--force-create", "--conflict", "--pathspec-from-file"]);

type Hit = { kind: "stash"; repo: string; sub: string } | { kind: "switch"; repo: string; current: string | null; sub: string };

/** git's trimmed stdout, or null when it fails; a git that cannot run throws, and the hook then fails open. */
function git(d: string, ...args: string[]): string | null {
	const r = spawnSync("git", ["-C", d, ...args], { encoding: "utf8", timeout: 5000 });
	if (r.error) throw r.error;
	return r.status === 0 ? r.stdout.trim() : null;
}

function expand(word: string, env: Map<string, string>): string | null {
	// shortcut: expands only $VAR / ${VAR} set earlier in the same command and ~; anything else stays unresolved.
	const w = expandUser(word).replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, k) => env.get(k) ?? m);
	return w.includes("$") ? null : w;
}

function dropRedirects(toks: string[]): string[] {
	const out: string[] = [];
	let skip = false;
	for (const t of toks) {
		if (skip) skip = false;
		else if (/^\d*>>?/.test(t) || t === "<") skip = /^(?:\d*>>?|<)$/.test(t); // bare operator: the file is the next token
		else out.push(t);
	}
	return out;
}

function isMainCheckout(d: string): boolean {
	const gd = git(d, "rev-parse", "--absolute-git-dir");
	const cd = git(d, "rev-parse", "--path-format=absolute", "--git-common-dir");
	return gd !== null && gd === cd;
}

function worktrees(d: string): number {
	return (git(d, "worktree", "list", "--porcelain") ?? "").split(/\r?\n|\r/).filter((l) => l.startsWith("worktree ")).length;
}

/** The ref the command would switch to ("" for a new or detached branch), or null when it changes no branch. */
function switchTarget(sub: string, args: string[], d: string): string | null {
	if (args.includes("--")) return null;
	const pos: string[] = [];
	let isNew = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (SWITCH_FLAGS.has(a)) isNew = true;
		if (VALUE_FLAGS.has(a)) {
			i++;
			continue;
		}
		if (!a.startsWith("-")) pos.push(a);
	}
	if (isNew) return "";
	if (sub === "checkout" && (pos.length !== 1 || git(d, "rev-parse", "--verify", "--quiet", pos[0] + "^{commit}") === null)) {
		return null; // `git checkout <path>` or `git checkout <ref> <path>` restores files
	}
	return pos.length ? pos[0] : null;
}

/** What the command would do to a main checkout or a shared stash, or null to allow. */
export function verdict(cmd: string, dir: string): Hit | null {
	let cwd: string | null = normpath(pyJoin(process.cwd(), dir));
	const env = new Map<string, string>();
	// shortcut: splits on ; & | and newlines without honouring quotes; a separator inside a quoted arg may misparse.
	for (const seg of cmd.replace(/\d*>&\d+/g, " ").split(/[;&|\n]+/)) {
		let toks: string[];
		try {
			toks = dropRedirects(shlexSplit(seg));
		} catch {
			continue;
		}
		while (toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) {
			const t = toks.shift()!;
			env.set(t.slice(0, t.indexOf("=")), t.slice(t.indexOf("=") + 1));
		}
		if (!toks.length) continue;
		if (toks[0] === "cd" && toks.length > 1) {
			const p = expand(toks[1], env);
			cwd = p && cwd ? normpath(pyJoin(cwd, p)) : null;
			continue;
		}
		if (toks[0] !== "git" || cwd === null) continue;
		let j = 1;
		let d: string | null = cwd;
		while (j < toks.length && toks[j].startsWith("-")) {
			// git's own options
			if (toks[j] === "-C" && j + 1 < toks.length) {
				const p = expand(toks[j + 1], env);
				d = p && d ? normpath(pyJoin(d, p)) : null;
				j += 2;
				continue;
			}
			j += ["-c", "--git-dir", "--work-tree"].includes(toks[j]) ? 2 : 1;
		}
		if (toks[j] === "stash" && d && isDir(d) && env.get("ALLOW_STASH") !== "1") {
			const sub = toks.slice(j + 1).find((t) => !t.startsWith("-")) ?? "push";
			if (sub !== "list" && sub !== "show" && worktrees(d) > 1) {
				return { kind: "stash", repo: git(d, "rev-parse", "--show-toplevel") || d, sub: toks.slice(j).join(" ") };
			}
			continue;
		}
		if (env.get("ALLOW_CHECKOUT") === "1") continue;
		if ((toks[j] !== "checkout" && toks[j] !== "switch") || !d || !isDir(d)) continue;
		const target = switchTarget(toks[j], toks.slice(j + 1), d);
		if (target === null || !isMainCheckout(d)) continue;
		const current = git(d, "symbolic-ref", "--quiet", "--short", "HEAD");
		if (target && target === current) continue;
		return { kind: "switch", repo: git(d, "rev-parse", "--show-toplevel") || d, current, sub: toks.slice(j).join(" ") };
	}
	return null;
}

function message(hit: Hit): string {
	if (hit.kind === "stash") {
		return (
			`checkout-guard: \`git ${hit.sub}\` in ${hit.repo}: the stash is one stack shared by every worktree of the repo, so a pop ` +
			"can take another agent's entry or lint-staged's backup. Park work as a wip commit on your own branch, or " +
			"`git diff > /tmp/<name>.patch && git checkout -- .` and `git apply` it later; to run old code, " +
			"`git worktree add --detach /tmp/<name> <ref>`. If the user asked for the stash, prefix the command with ALLOW_STASH=1."
		);
	}
	return (
		`checkout-guard: \`git ${hit.sub}\` would switch ${hit.repo} off \`${hit.current || "its HEAD"}\`; that is the user's main checkout. ` +
		"Read another branch with `git show <ref>:<path>` or `git grep <pattern> <ref>`; build, test or merge in a worktree " +
		'(`git -C <repo> worktree add "$PWD/.worktrees/<repo>/<name>" <branch>`, or the integration branch\'s existing worktree in `git worktree list`). ' +
		"If the user asked for this switch, prefix the command with ALLOW_CHECKOUT=1."
	);
}

function judge(cmd: string, cwd?: string): Hit | null {
	try {
		return verdict(cmd, cwd || process.cwd());
	} catch {
		return null; // fail open: a guard bug must never block the agent's shell
	}
}

function block(cmd: string, cwd?: string): Block | null {
	const hit = judge(cmd, cwd);
	if (!hit) return null;
	return { agent: message(hit), user: "checkout-guard: " + (hit.kind === "stash" ? "git stash in a repo with worktrees" : "branch switch in a main checkout") };
}

/** The block message `--check` prints, or null to allow; pi's guards extension calls it in process. */
export function check(cmd: string, cwd?: string): string | null {
	return block(cmd, cwd)?.agent ?? null;
}

function selftest(): number {
	const fail = (what: string): never => {
		throw new Error(what);
	};
	const proj = mkdtempSync(join(tmpdir(), "checkout-guard-"));
	const run = (d: string, ...a: string[]) => {
		const r = spawnSync(a[0], a.slice(1), { cwd: d, encoding: "utf8" });
		if (r.status !== 0) fail(`${a.join(" ")}: ${r.stderr}`);
	};
	try {
		for (const [repo, branch] of [["api-server", "dev"], ["web-frontend", "release/v1.0"]]) {
			const r = join(proj, repo);
			mkdirSync(r);
			run(r, "git", "init", "-q", "-b", branch);
			run(r, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
			for (const b of ["version/v1.2", "dev", "feature/bulk-edit", "feature/bulk-edit-01"]) if (b !== branch) run(r, "git", "branch", b);
			mkdirSync(join(r, "src"));
			writeFileSync(join(r, "src", "routeTree.gen.ts"), "");
		}
		const fe = join(proj, "web-frontend");
		const wt = join(proj, ".worktrees", "web-frontend", "bulk-edit");
		run(fe, "git", "worktree", "add", "-q", wt, "feature/bulk-edit");
		const block: [string, string][] = [
			// the real mistakes, paths moved into the temp project
			[`cd ${proj}/api-server; git checkout -q version/v1.2 2>&1; git status -sb | head -2`, proj],
			[`cd ${proj}/web-frontend; git checkout -q dev && git status -sb | head -1`, proj],
			[`cd ${proj}; git -C api-server status --short | head -3; git -C api-server checkout -q version/v1.2 && git -C web-frontend checkout -q dev`, proj],
			[`cd ${proj}; R=web-frontend; git -C $R checkout -q feature/bulk-edit-01 2>&1 || true; git -C $R branch --show-current`, proj],
			["git switch dev", fe],
			["git checkout -b chore/x", fe],
			["git checkout --detach dev", fe],
			["git -C web-frontend switch -c tmp", proj],
			// stash in a repo with worktrees: the evidence's forms
			["git stash", wt],
			["git stash -q -- ent/ && go test ./internal/ ; git stash pop -q", fe],
			[`cd ${wt} && git stash -q 2>/dev/null; git checkout -q 4f783a7 -- src`, proj],
			["git -C web-frontend stash pop", proj],
			["git stash apply stash@{1}", wt],
		];
		const allow: [string, string][] = [
			["git checkout -q release/v1.0", fe], // already there
			["git checkout src/routeTree.gen.ts", fe],
			["git checkout -q -- .", fe],
			["git checkout dev -- src/routeTree.gen.ts", fe],
			["git checkout -q -B tmp-flake", wt],
			[`cd ${wt}; git checkout -q --detach dev`, proj],
			["ALLOW_CHECKOUT=1 git -C web-frontend checkout dev", proj],
			["git -C $r checkout dev", proj], // unresolved: fail open
			["git -C web-frontend show dev:src/routeTree.gen.ts", proj],
			["grep -n 'git checkout dev' notes.md", proj],
			["git stash list", wt],
			["git -C web-frontend stash show -p stash@{0}", proj],
			["git -C api-server stash", proj], // one worktree only
			["ALLOW_STASH=1 git stash pop", wt],
		];
		for (const [c, d] of block) if (!verdict(c, d)) fail(`should block: ${c}`);
		for (const [c, d] of allow) if (verdict(c, d)) fail(`should allow: ${c} (got ${JSON.stringify(verdict(c, d))})`);
		console.log(`selftest ok: ${block.length} blocked, ${allow.length} allowed`);
		return 0;
	} finally {
		rmSync(proj, { recursive: true, force: true });
	}
}

if (import.meta.main) process.exitCode = runGuard(block, selftest);
