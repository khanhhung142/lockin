/**
 * Block MRs into main/master and direct pushes to main/master. Shared by Claude Code, Cursor and pi.
 *
 * The user's rule: an MR is opened only when a whole feature is done, and never into main/master.
 * Its base is the repo's integration branch (dev / stage / stable ...).
 * A repo the user lands by direct merge (personal repos, some work projects) opts out once, locally:
 * `git config lockin.land merge`. Only the user decides that; the guard then allows every push in that repo.
 *
 * Modes (stdin = the tool's hook JSON), same contract as test_guard.ts:
 *   --claude   PreToolUse:  {"tool_input": {"command": ...}, "cwd": ...} -> exit 2 + stderr to block
 *   --cursor   beforeShellExecution: {"command": ..., "cwd": ...} -> stdout {"permission": ...}
 *   --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
 *   --selftest run the asserts below
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Block, expandUser, pyJoin, runGuard } from "./overrides.ts";
import { dropHeredocs, QUOTED, shlexSplit, unwrapShellC } from "./test_guard.ts";

const PROTECTED = "(?:main|master)";
// ponytail: regex over the command string, not a git argv parser; a push hidden in a script file passes.
const PUSH = /\bgit\s+(?:-\S+\s+(?:\S+\s+)?)*push\b([^;&|]*)/g;
const MR_TARGET = new RegExp(`merge_request\\.target=['"]?${PROTECTED}(?=['"\\s]|$)`);
// refspec `main`, `HEAD:main`, `x:refs/heads/main`, `+main` as a standalone push argument
const REFSPEC = new RegExp(`(?:^|\\s)\\+?(?:[^\\s:]*:)?(?:refs/heads/)?${PROTECTED}(?=\\s|$)`);
const CD = /(?:^|[;&|(]\s*)cd\s+([^\s;&|)]+)/g;
const GIT_C = /\bgit\s+-C\s+(\S+)/;
const VALUE_OPTS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
// `glab mr create` and `gh pr create`; found outside quotes and data heredocs, so a note or a test string naming one is not a call.
// Its words end at a shell operator, a `)` closing a subshell, or a newline not escaped by `\`.
const CREATE = /\b(glab\s+mr|gh\s+pr)\s+create\b((?:[^;&|)\n\\]|\\[\s\S])*)/g;
// the flags that name the target branch: `gh pr create -b` is the body, glab has no `-B`
const TARGET_FLAGS: Record<string, string[]> = { glab: ["--target-branch", "-b"], gh: ["--base", "-B"] };

const HINT =
	"Open an MR only when the whole feature is done, targeting the repo's integration branch " +
	"(dev / stage / stable), never main/master. See the opening-an-mr playbook. " +
	"If the user says this repo lands by direct merge, ask them to run `git config lockin.land merge` in it.";

function git(d: string, ...args: string[]): string {
	const r = spawnSync("git", ["-C", d, ...args], { encoding: "utf8", timeout: 5000 });
	return r.error ? "" : (r.stdout ?? "").trim();
}

function repoDir(cmd: string, m: RegExpMatchArray, cwd: string): string {
	let d = cwd;
	for (const c of cmd.slice(0, m.index!).matchAll(CD)) d = pyJoin(d, expandUser(c[1]));
	const c = GIT_C.exec(m[0]);
	return c ? pyJoin(d, expandUser(c[1])) : d;
}

/** `git push`, `git push origin`, `git push origin HEAD` push the checked-out branch; block when that is main. */
function pushesCurrentMain(args: string, d: string): boolean {
	let toks: string[];
	try {
		toks = shlexSplit(args);
	} catch {
		toks = args.split(/\s+/).filter(Boolean);
	}
	const pos: string[] = [];
	let skip = false;
	for (const t of toks) {
		if (skip) skip = false;
		else if (VALUE_OPTS.has(t)) skip = true;
		else if (t === "--all" || t === "--mirror") return true;
		else if (t === "--tags" || t.startsWith("-") || t.includes(">")) continue;
		else pos.push(t);
	}
	if (toks.includes("--tags") && pos.length < 2) return false;
	if (pos.length >= 2 && !pos.slice(1).some((p) => ["HEAD", "@", "+HEAD"].includes(p))) return false;
	return new RegExp(`^${PROTECTED}$`).test(git(d, "symbolic-ref", "--short", "-q", "HEAD"));
}

/** An MR with no target opens into the repo's default branch: true when that is main/master. */
function defaultIsMain(d: string): boolean {
	const head = git(d, "symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD");
	if (head) return new RegExp(`^origin/${PROTECTED}$`).test(head);
	// shortcut: origin/HEAD unset (repo not cloned) counts origin/main or origin/master as the default; an explicit target flag gets past it.
	return git(d, "for-each-ref", "refs/remotes/origin/main", "refs/remotes/origin/master") !== "";
}

/** The target named by `--base x`, `--base=x`, `-Bx` or `-B=x` (both CLIs read `=x` as the value) in one create call, or null if none. */
function createTarget(tool: string, args: string): string | null {
	let toks: string[];
	try {
		toks = shlexSplit(args);
	} catch {
		toks = args.split(/\s+/).filter(Boolean);
	}
	const [long, short] = TARGET_FLAGS[tool];
	let target: string | null = null; // the last one wins, as in both CLIs
	for (const [i, t] of toks.entries()) {
		if (t === long || t === short) target = toks[i + 1] ?? "";
		else if (t.startsWith(`${long}=`)) target = t.slice(long.length + 1);
		else if (t.startsWith(short)) target = t.slice(2).replace(/^=/, "");
	}
	return target;
}

/** What the command would push into main/master, or null to allow. */
export function verdict(cmd: string, cwd?: string): string | null {
	const here = cwd || process.cwd();
	for (const m of cmd.matchAll(PUSH)) {
		const args = m[1];
		const d = repoDir(cmd, m, here);
		if (git(d, "config", "--get", "lockin.land") === "merge") continue;
		if (MR_TARGET.test(args)) return "MR targeting main/master";
		if (/merge_request\.create/.test(args) && !/merge_request\.target=/.test(args) && defaultIsMain(d)) {
			return "MR into the default branch main/master (no merge_request.target)";
		}
		if (REFSPEC.test(args)) return "push to main/master";
		if (pushesCurrentMain(args, d)) return "push of the checked-out main/master";
	}
	const code = unwrapShellC(dropHeredocs(cmd));
	const masked = code.replace(QUOTED, (q) => q[0] + "x".repeat(q.length - 2) + q[q.length - 1]);
	for (const m of masked.matchAll(CREATE)) {
		const start = m.index + m[0].length - m[2].length;
		const target = createTarget(m[1].split(/\s/)[0], code.slice(start, start + m[2].length));
		if (target !== null && !new RegExp(`^${PROTECTED}$`).test(target)) continue;
		const d = repoDir(code, m, here);
		if (git(d, "config", "--get", "lockin.land") === "merge") continue;
		const kind = m[1].startsWith("gh") ? "PR" : "MR";
		if (target !== null) return `${kind} targeting main/master`;
		if (defaultIsMain(d)) return `${kind} into the default branch main/master (no target flag)`;
	}
	return null;
}

function message(what: string): string {
	return `mr-guard: blocked ${what}. ${HINT}`;
}

function block(cmd: string, cwd?: string): Block | null {
	const what = verdict(cmd, cwd);
	return what ? { agent: message(what), user: `mr-guard: ${what}` } : null;
}

/** The block message `--check` prints, or null to allow; pi's guards extension calls it in process. */
export function check(cmd: string, cwd?: string): string | null {
	return block(cmd, cwd)?.agent ?? null;
}

function selftest(): number {
	const fail = (what: string): never => {
		throw new Error(what);
	};
	const run = (...a: string[]) => {
		const r = spawnSync("git", a, { encoding: "utf8" });
		if (r.status !== 0) fail(`git ${a.join(" ")}: ${r.stderr}`);
	};
	const tmp = mkdtempSync(join(tmpdir(), "mr-guard-")); // not a repo: static cases see no config and no current branch
	try {
		const block = [
			"git push -o merge_request.create -o merge_request.target=main -u origin feat/x",
			"git push -o merge_request.create -o merge_request.target=master origin feat/x",
			"git push -o 'merge_request.target=main' origin feat/x",
			"git push origin main",
			"git push origin HEAD:main",
			"git push -f origin feat/x:refs/heads/master",
			"cd srv && git push origin +main",
			"git -C api-server push origin main",
			"glab mr create --target-branch main --fill",
			"glab mr create -b master --title 'a; b'",
			"glab mr create --target-branch=main",
			"cd api && glab mr create -bmain -y",
			"gh pr create --base main --fill",
			"gh pr create -B master -t x -b 'body'",
			"gh pr create --base=main",
			"gh pr create -B=main",
			"gh pr create -B=master --fill",
			"glab mr create -b=main",
			'bash -c "gh pr create -B main"',
			"gh pr create --fill \\\n  --base main",
		];
		const allow = [
			"git push -o merge_request.create -o merge_request.target=dev -u origin feat/x",
			"git push -o merge_request.target=stable origin feat/main-menu",
			"git push -u origin feat/x",
			"git push origin dev",
			"git pull origin main",
			"git fetch origin main",
			"git rebase origin/main",
			"git log main..HEAD",
			"git checkout main",
			"grep -n 'merge_request.target=main' notes.md",
			"glab mr create --target-branch dev --fill",
			"glab mr create -b stable -s main",
			"glab mr create --target-branch main-next",
			"gh pr create --base dev",
			"gh pr create -B=dev",
			"gh pr create -B stable -b main",
			"gh pr create --title 'fix --base main' --base dev",
			"glab mr list --target-branch main",
			"gh pr create --fill\ngh pr list --base main",
			"gh pr list --base main",
			'node mr_guard.ts --check "glab mr create -b main"',
			"cat > t.md <<'EOF'\nrun `gh pr create --base main` never\nEOF",
		];
		for (const c of block) if (!verdict(c, tmp)) fail(`should block: ${c}`);
		for (const c of allow) if (verdict(c, tmp)) fail(`should allow: ${c} (got ${verdict(c, tmp)})`);

		const repo = join(tmp, "repo");
		run("init", "-q", "-b", "main", repo);
		const onMainBlock = [
			"git push -u origin HEAD",
			"git push",
			"git push origin",
			"git push --all origin",
			"git push -o merge_request.title='fix the thing' origin HEAD 2>&1",
			`cd ${repo} && git push -u origin HEAD`,
		];
		const onMainAllow = ["git push origin feat/x", "git push --tags origin", "git push origin v1.2.0"];
		for (const c of onMainBlock) if (!verdict(c, repo)) fail(`should block on main: ${c}`);
		if (!verdict(`git -C ${repo} push origin HEAD`, tmp)) fail("git -C must resolve the repo");
		for (const c of onMainAllow) if (verdict(c, repo)) fail(`should allow on main: ${c} (got ${verdict(c, repo)})`);
		run("-C", repo, "checkout", "-q", "-b", "feat/x");
		if (verdict("git push -u origin HEAD", repo)) fail("HEAD on a feature branch is fine");

		// no target flag: the MR opens into the default branch
		const noTarget = ["gh pr create --fill", "glab mr create -y", "git push -o merge_request.create -u origin feat/x"];
		for (const c of noTarget) if (verdict(c, tmp)) fail(`no origin, should allow: ${c}`);
		run("-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
		run("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD");
		run("-C", repo, "update-ref", "refs/remotes/origin/dev", "HEAD");
		for (const c of noTarget) if (!verdict(c, repo)) fail(`origin/main without origin/HEAD, should block: ${c}`);
		run("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
		for (const c of noTarget) if (!verdict(c, repo)) fail(`default main, should block: ${c}`);
		if (!verdict(`cd ${repo} && gh pr create --fill`, tmp)) fail("cd must resolve the repo for the default branch");
		const explicitDev = ["gh pr create --fill --base dev", "glab mr create -b dev -y", "git push -o merge_request.create -o merge_request.target=dev origin feat/x"];
		for (const c of explicitDev) if (verdict(c, repo)) fail(`explicit dev target, should allow: ${c}`);
		run("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dev");
		for (const c of noTarget) if (verdict(c, repo)) fail(`default dev, should allow: ${c}`);
		run("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
		run("-C", repo, "config", "lockin.land", "merge");
		const merged = ["git push origin main", "git push origin HEAD:main", `cd ${repo} && git push origin main`];
		merged.push("glab mr create -b main", "gh pr create --base master", `cd ${repo} && gh pr create -B main`, ...noTarget);
		for (const c of merged) {
			if (verdict(c, c.startsWith("cd") ? tmp : repo)) fail(`lockin.land=merge should allow: ${c}`);
		}
		const blocked = block.length + onMainBlock.length + 1 + noTarget.length * 2 + 1;
		const allowed = allow.length + onMainAllow.length + merged.length + 1 + noTarget.length * 2 + explicitDev.length;
		console.log(`selftest ok: ${blocked} blocked, ${allowed} allowed`);
		return 0;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

if (import.meta.main) process.exitCode = runGuard(block, selftest);
