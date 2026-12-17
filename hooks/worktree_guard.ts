/**
 * Block `git -C <repo> worktree add <relative path>`, a worktree named by a bare ticket number (`12-usage`),
 * and any `git worktree add` on a nearly full disk.
 * Shared by Claude Code, Cursor and pi.
 *
 * With `-C <repo>`, git resolves a relative worktree path against <repo>, not the shell's cwd,
 * so `git -C api-server worktree add .worktrees/api-server/x` lands inside the repo
 * (api-server/.worktrees/api-server/x). Project worktrees belong at <project>/.worktrees/<repo>/<name>.
 *
 * Every worktree that builds Go adds its own copy of the module's packages to the build cache (its path is part of
 * the cache key), and Go trims entries only after 5 days unused: a two-feature grind run took the disk from 4.9 GB to
 * 0.2 GB free and stopped a verify run (retro 2026-11-29). Below WORKTREE_MIN_FREE_GB (default 10) free, a new worktree
 * of a Go repo (go.mod at its toplevel or in a direct subdirectory, or a go.work above it) waits until space is freed.
 * Other repos pass: the floor on one-off Node and docs worktrees taught agents to prefix the override by habit, and five
 * implementers then filled the disk (retro 2026-12-07). The override names its reason, `ALLOW_LOW_DISK="<reason>"`
 * (a bare 1 is refused), and is logged to ~/.agents/hooks/overrides.log.
 *
 * Modes (stdin = the tool's hook JSON), same contract as test_guard.ts and mr_guard.ts:
 *   --claude   PreToolUse:  {"tool_input": {"command": ...}} -> exit 2 + stderr to block
 *   --cursor   beforeShellExecution: {"command": ...} -> stdout {"permission": ...}
 *   --check    plain command string as argv[2]; exit 2 + stderr reason to block (pi)
 *   --selftest run the asserts below
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Block, expandUser, isDir, normpath, pyJoin, reason, record, runGuard, setLog, valid } from "./overrides.ts";
import { shlexSplit } from "./test_guard.ts";

// worktree add options that take a value; every other option is a flag.
const VALUE_OPTS = new Set(["-b", "-B", "--reason"]);

type Add = { repo: string | null; rest: string[]; dir: string | null };

/** Each `git [-C repo] worktree add` in the command: the -C repo, the tokens after `worktree add`, and the directory git
 * runs in (cwd moved by each `cd` before it, joined with `-C repo`); dir is null when a `$var`, `cd -` or similar makes
 * it unknowable from the text. */
function worktreeAdds(cmd: string, cwd?: string): Add[] {
	// shortcut: splits on ; & | and newlines without honouring quotes; a separator inside a quoted arg may misparse.
	const adds: Add[] = [];
	let here: string | null = cwd || process.cwd();
	// `w=.worktrees/$r/x; git -C $r worktree add $w` hid the relative path behind a variable the guard let pass (v15-bugs,
	// 2026-12-17): `NAME=value` words in the command give the paths after `worktree add` their value.
	const vars = new Map<string, string>();
	const expand = (t: string) => t.replace(/\$(?:\{(\w+)\}|(\w+))/g, (m, a, b) => vars.get(a ?? b) ?? m);
	for (const seg of cmd.split(/[;&|\n]+/)) {
		let toks: string[];
		try {
			toks = shlexSplit(seg);
		} catch {
			continue;
		}
		if (toks[0] === "cd") {
			const to = toks.length > 1 ? toks[1] : "~";
			here = here === null || to.includes("$") || to === "-" ? null : normpath(pyJoin(here, expandUser(to)));
		}
		for (const t of toks) {
			const a = /^([A-Za-z_]\w*)=(.*)$/s.exec(t);
			if (a) vars.set(a[1], expand(a[2]));
			else if (!["do", "then", "else", "{", "("].includes(t)) break;
		}
		toks.forEach((t, i) => {
			if (t !== "git") return;
			let j = i + 1;
			let repo: string | null = null;
			while (j < toks.length && toks[j].startsWith("-")) {
				// git's own options
				if (toks[j] === "-C" && j + 1 < toks.length) {
					repo = toks[j + 1];
					j += 2;
					continue;
				}
				j += ["-c", "--git-dir", "--work-tree"].includes(toks[j]) ? 2 : 1;
			}
			if (toks[j] === "worktree" && toks[j + 1] === "add") {
				const r = expandUser(repo ?? "");
				const dir = r.includes("$") || (here === null && !r.startsWith("/")) ? null : normpath(pyJoin(here ?? "/", r));
				adds.push({ repo, rest: toks.slice(j + 2).map(expand), dir });
			}
		});
	}
	return adds;
}

/** The worktree path among the tokens after `worktree add`, or null. */
function pathOf(rest: string[]): string | null {
	let k = 0;
	while (k < rest.length && rest[k].startsWith("-")) k += VALUE_OPTS.has(rest[k]) ? 2 : 1;
	return k < rest.length ? rest[k] : null;
}

const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const rstripSlash = (p: string) => p.replace(/\/+$/, "");

/** [repo, path] of a `git -C <repo> worktree add <relative path>`, or null. */
export function verdict(cmd: string): [string, string] | null {
	for (const { repo, rest } of worktreeAdds(cmd)) {
		if (repo === null || repo === ".") continue;
		const path = pathOf(rest);
		if (!path || ["/", "~", "$", ".."].some((p) => path.startsWith(p))) continue;
		return [repo, path];
	}
	return null;
}

// A worktree named by ticket number alone (`.worktrees/<repo>/12-usage`) collides with every other feature's ticket 12
// in that repo; a cleanup filtered on `^[0-9]{2}-` then removed another feature's ten worktrees (retro 2026-12-04).
const NUMBERED = /^\d{1,3}-/;

/** The path of a `worktree add` whose last path segment starts with a bare ticket number, else null. */
export function numbered(cmd: string): string | null {
	for (const { rest } of worktreeAdds(cmd)) {
		const path = pathOf(rest);
		if (path && NUMBERED.test(basename(rstripSlash(path)))) return path;
	}
	return null;
}

function numberedMessage(path: string): string {
	const leaf = basename(rstripSlash(path));
	return (
		`worktree-guard: \`${leaf}\` starts with a bare ticket number, which another feature's ticket of the same number ` +
		"shares in this repo, so a cleanup by name removes the other feature's worktrees too. " +
		`Name it after the feature: \`<feature>-${leaf}\` (grind: \`<project>/.worktrees/<repo>/<feature>-<NN>-<slug>\`).`
	);
}

function freeGb(): number {
	let d = "/";
	try {
		if (isDir(process.cwd())) d = process.cwd();
	} catch {}
	const s = statfsSync(d);
	return (s.bavail * s.bsize) / 1e9;
}

const isFile = (p: string) => {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
};

/** True when the repo at d builds Go: go.mod at its toplevel or one directory down, or a go.work at or above it.
 * An unknown or missing directory counts as Go, so the floor holds when the text does not say which repo. */
function buildsGo(d: string | null): boolean {
	if (d === null || !isDir(d)) return true;
	let top = d;
	while (!existsSync(join(top, ".git")) && dirname(top) !== top) top = dirname(top);
	if (!existsSync(join(top, ".git"))) top = d;
	let subdirs: string[] = [];
	try {
		subdirs = readdirSync(top).filter((n) => !n.startsWith(".")).map((n) => join(top, n)).filter(isDir);
	} catch {}
	if ([top, ...subdirs].some((x) => isFile(join(x, "go.mod")))) return true;
	for (;;) {
		if (isFile(join(top, "go.work"))) return true;
		if (dirname(top) === top) return false;
		top = dirname(top);
	}
}

/** Python's float() of WORKTREE_MIN_FREE_GB: a value it refuses stops the hook, as the Python version crashed. */
function floorGb(): number {
	const v = (process.env.WORKTREE_MIN_FREE_GB ?? "10").trim();
	const n = Number(v);
	if (!v || Number.isNaN(n)) throw new Error(`could not convert string to float: '${v}'`);
	return n;
}

/** Free GB when the command adds a Go repo's worktree below the floor without a reasoned override, else null. */
export function lowDisk(cmd: string, free: () => number = freeGb, cwd?: string): number | null {
	if (!worktreeAdds(cmd, cwd).some((a) => buildsGo(a.dir))) return null;
	const floor = floorGb();
	const gb = free();
	if (gb >= floor) return null;
	const why = reason(cmd, "ALLOW_LOW_DISK");
	if (why !== null && valid(why)) {
		record(why, cmd);
		return null;
	}
	return gb;
}

/** Python's `f"{x:.1f}"`. Both round the exact binary value; only an exact tie differs, and a double holds a one-decimal
 * tie exactly only at .25 and .75 (x * 4 odd), where Python rounds half to even and toFixed rounds up. */
function fixed1(x: number): string {
	const q = x * 4;
	if (Number.isInteger(q) && q % 2 !== 0) {
		const t = Math.floor(x * 10);
		return ((t % 2 === 0 ? t : t + 1) / 10).toFixed(1);
	}
	return x.toFixed(1);
}

function diskMessage(gb: number, cmd = ""): string {
	const why = reason(cmd, "ALLOW_LOW_DISK");
	const refused = why !== null ? `\`ALLOW_LOW_DISK=${why}\` is not a reason. ` : "";
	return (
		`worktree-guard: ${refused}only ${fixed1(gb)} GB free; a grind wave on Go repos fills several GB (each worktree ` +
		"compiles its own copy of the module into ~/Library/Caches/go-build), and a full disk stops builds, " +
		"seeds and verify runs mid-wave. Free space first: remove finished worktrees and code-tier Docker leftovers; " +
		"then `go clean -cache` once no Go build or test runs (disk_guard refuses it beside one: other agents' rechecks " +
		"read that cache; never -modcache). To add this one anyway, prefix the reason it cannot wait, " +
		'`ALLOW_LOW_DISK="<reason>" git ...` (logged to ~/.agents/hooks/overrides.log).'
	);
}

function message([repo, path]: [string, string]): string {
	return (
		`worktree-guard: \`git -C ${repo} worktree add ${path}\` resolves ${path} against ${repo}, ` +
		`so the worktree would land inside the repo (${rstripSlash(repo)}/${path}). ` +
		`Pass an absolute path, e.g. "$PWD/${path}" from the project folder (worktrees go at <project>/.worktrees/<repo>/<name>).`
	);
}

/** The block message `--check` prints, or null to allow; pi's guards extension calls it in process. */
export function check(cmd: string): string | null {
	const hit = verdict(cmd);
	if (hit) return message(hit);
	const path = numbered(cmd);
	if (path) return numberedMessage(path);
	const gb = lowDisk(cmd);
	return gb !== null ? diskMessage(gb, cmd) : null;
}

function block(cmd: string): Block | null {
	const msg = check(cmd);
	return msg ? { agent: msg, user: "worktree-guard: " + [...msg.slice(msg.indexOf(": ") + 2)].slice(0, 80).join("") } : null;
}

function selftest(): number {
	const fail = (what: string): never => {
		throw new Error(what);
	};
	const block = [
		// the two real mistakes (two grind runs, 2026-11-19 and 2026-11-23)
		"cd /home/me/work/shop; git -C api-server worktree add -q -b feature/feature-x .worktrees/api-server/feature-x version/v1.1 && git -C web-frontend worktree add -q -b feature/feature-x .worktrees/web-frontend/feature-x dev",
		"cd /home/me/work/shop; for r in api-server web-frontend; do git -C $r worktree add -q --detach .worktrees/$r/final-gate feature/price-sheet 2>&1 | tail -1; done",
		"git -C repo worktree add wt/x",
		// 2026-12-17 (v15-bugs): the relative path sat in a variable the guard did not look into
		'cd /w/p && for r in srv web; do for b in dev stage; do w=.worktrees/$r/merge-$b; git -C $r worktree add -q --detach $w origin/$b; done; done',
		"w=.worktrees/srv/x; git -C srv worktree add $w -b x main",
		"git -C repo worktree add --reason 'why' -B tmp .worktrees/x origin/dev",
	];
	const allow = [
		"git -C api-server worktree add ../.worktrees/api-server/lockin-prep -b chore/lockin-prep dev",
		"git -C $r worktree add -q --detach $PWD/.worktrees/$r/final-gate feature/price-sheet",
		'git -C api-server worktree add -q -b chore/x "$PWD/.worktrees/api-server/x" version/v1.2',
		"git -C /abs/repo worktree add /abs/project/.worktrees/repo/x",
		"git -C $r worktree add -q $w chore/lockin-prep",
		'w=$PWD/.worktrees/srv/x; git -C srv worktree add $w -b x main',
		"cd /w/p && for r in srv; do w=/w/p/.worktrees/$r/x; git -C $r worktree add -q --detach $w origin/dev; done",
		"git -C . worktree add -q .worktrees/15-translate -b t15 app-v1", // numbered: blocked by numbered(), below
		"git worktree add -q .worktrees/34-unlock-polish -b t34 app-v1",
		"git -C repo worktree remove --force .worktrees/repo/x",
		"git -C repo worktree list",
		"git -C repo log --oneline -1",
		"grep -n 'git -C repo worktree add .worktrees/x' notes.md",
	];
	for (const c of block) if (!verdict(c)) fail(`should block: ${c}`);
	for (const c of allow) if (verdict(c)) fail(`should allow: ${c} (got ${verdict(c)})`);
	// bare ticket numbers: two grind runs both made .worktrees/<repo>/01-... (retro 2026-12-04)
	const numberedBlock = [
		"cd /w/proj && git -C proj-server worktree add -q -b journeys-01-server-foundation " +
			"/w/proj/.worktrees/proj-server/01-server-foundation chore/journeys",
		'git -C proj-server worktree add "$PWD/.worktrees/proj-server/13-list-filters" -b ca13 feature/list-archive',
		"git -C . worktree add -q .worktrees/15-translate -b t15 app-v1",
		"git worktree add -q .worktrees/34-unlock-polish/ -b t34 app-v1",
	];
	const numberedAllow = [
		"git -C proj-server worktree add -q -b journeys-01-x /w/proj/.worktrees/proj-server/journeys-01-server-foundation v",
		'git -C proj-server worktree add "$PWD/.worktrees/proj-server/ab12-feature-x" feature/x',
		"git -C r worktree add /w/.worktrees/r/2026-12-04-snapshot main",
		"git -C $r worktree add -q $w chore/lockin-prep",
		"git -C r worktree remove /w/.worktrees/r/01-server-foundation",
		"ls .worktrees/proj-server/01-server-foundation",
	];
	for (const c of numberedBlock) if (!numbered(c)) fail(`should block a numbered worktree: ${c}`);
	for (const c of numberedAllow) if (numbered(c)) fail(`should allow: ${c} (got ${numbered(c)})`);
	// disk floor: a grind run created its integration worktrees at 4.9 GB free (retro 2026-11-29)
	const past =
		"cd /w/proj; P=$PWD; git -C proj-server worktree add -q $P/.worktrees/proj-server/integration-strict-mode " +
		"feature/strict-mode && git -C proj-admin-frontend worktree add -q $P/.worktrees/proj-admin-frontend/x feature/strict-mode";
	const low = () => 4.9;
	const high = () => 41.0;
	setLog("/dev/null");
	if (lowDisk(past, low) !== 4.9) fail("should block a worktree add at 4.9 GB free (repo unknown: floor holds)");
	if (lowDisk("git -C $r worktree add -q $w x", low) !== 4.9) fail("unknown repo: floor holds");
	if (lowDisk(past, high) !== null) fail("should allow at 41 GB free");
	// retro 2026-12-07: a bare 1 became a habit; the override names its reason and is logged
	if (lowDisk("ALLOW_LOW_DISK=1 " + past, low) !== 4.9) fail("bare 1 is refused");
	if (lowDisk('ALLOW_LOW_DISK="$REASON" ' + past, low) !== 4.9) fail("an unexpanded variable is refused");
	if (lowDisk("ALLOW_LOW_DISK='tbd' " + past, low) !== 4.9) fail("a placeholder word is refused");
	if (!diskMessage(4.9, "ALLOW_LOW_DISK=1 " + past).includes("is not a reason") || !diskMessage(4.9).includes('ALLOW_LOW_DISK="<reason>"')) fail("disk message");
	if (fixed1(4.25) !== "4.2" || fixed1(4.75) !== "4.8" || fixed1(0.15) !== "0.1" || fixed1(4.9) !== "4.9" || fixed1(0.04) !== "0.0") fail("one decimal as Python formats it");
	const p = mkdtempSync(join(tmpdir(), "worktree-guard-"));
	try {
		const log = join(p, "overrides.log");
		setLog(log);
		const ok = 'ALLOW_LOW_DISK="single hotfix worktree, wave done" ' + past;
		if (lowDisk(ok, low) !== null) fail("a reasoned override passes");
		const line = readFileSync(log, "utf8").replace(/\n$/, "").split("\t");
		if (!(line[2] === "single hotfix worktree, wave done" && line[3].startsWith("ALLOW_LOW_DISK=") && line.length === 4)) fail(`logged line: ${line}`);
		setLog("/dev/null");
		// the floor applies to Go repos only (retro 2026-12-07: it blocked one-off Node and docs worktrees)
		for (const [repo, marker] of [["srv", "go.mod"], ["mono", "server/go.mod"], ["web", "package.json"], ["docs", null]] as const) {
			mkdirSync(join(p, repo, ".git"), { recursive: true });
			if (marker) {
				mkdirSync(dirname(join(p, repo, marker)), { recursive: true });
				writeFileSync(join(p, repo, marker), "");
			}
		}
		mkdirSync(join(p, "ws", "svc", ".git"), { recursive: true });
		writeFileSync(join(p, "ws", "go.work"), "");
		const add = (r: string) => `git -C ${r} worktree add -q ${p}/.worktrees/${r}/feat-x -b feat-x main`;
		for (const r of ["srv", "mono", "ws/svc"]) if (lowDisk(`cd ${p} && ` + add(r), low) !== 4.9) fail(`Go repo ${r}: floor`);
		for (const r of ["web", "docs"]) {
			if (lowDisk(`cd ${p} && ` + add(r), low) !== null) fail(`non-Go repo ${r}: no floor`);
			if (lowDisk(add(`${p}/${r}`), low) !== null) fail(`non-Go repo ${r} by absolute -C: no floor`);
		}
		if (lowDisk("git worktree add ../x -b x main", low, join(p, "web")) !== null) fail("cwd is a non-Go repo");
		if (lowDisk("git worktree add ../x -b x main", low, join(p, "srv")) !== 4.9) fail("cwd is a Go repo");
	} finally {
		rmSync(p, { recursive: true, force: true });
	}
	for (const c of [
		"git -C repo worktree remove --force .worktrees/repo/x",
		"git -C repo worktree list",
		"go build ./...",
		"grep -n 'git -C repo worktree add .worktrees/x' notes.md",
	]) {
		if (lowDisk(c, low) !== null) fail(`no worktree add: ${c}`);
	}
	console.log(
		`selftest ok: ${block.length} blocked, ${allow.length} allowed, ${numberedBlock.length} numbered names blocked, ` +
			"disk floor ok (Go repos only, reasoned override logged)",
	);
	return 0;
}

if (import.meta.main) process.exitCode = runGuard(block, selftest);
