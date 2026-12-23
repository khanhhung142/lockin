// Static scan of a diff: the dead code and dependency vulnerabilities a change adds, never the debt it found.
//
//   node static.ts <repo-dir> <base-ref>   one line per new finding "<class> <kind> <key> - <detail>", then "skip: " lines
//   node static.ts --selftest
//
// Each check runs on <repo-dir> as it is and on a `git archive` copy of <base-ref> in a temp dir; a finding whose key
// the base copy also has is old and not printed. Keys carry no line numbers, so code that only moved stays old.
// A check runs only when the diff (git diff <base-ref>, untracked files included) touches its files; a missing tool
// prints "skip: <tool> not installed" and a failing one "skip: <tool> failed ...", never a silent pass.
// Kinds and classes (SOLUTION.md of the static-checks feature): dead code (`deadcode -test`, knip) is polish; a
// vulnerability (osv-scanner, only when a lockfile or go.mod changed) is bug at CVSS 7 or more or unscored, else polish.
// The base copy has no node_modules: the head's are linked in, so knip resolves the same packages on both sides.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";

type Kind = "dead-code" | "vulnerability";
type Finding = { kind: Kind; key: string; class: "bug" | "polish"; detail: string };
type Check = { kind: Kind; tool: string; touches: RegExp; root: string; run: (dir: string) => Finding[] };

class Missing extends Error {}

function exec(tool: string, args: string[], cwd: string) {
	const r = spawnSync(tool, args, { cwd, encoding: "utf8", maxBuffer: 256 << 20 });
	if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Missing(tool);
	if (r.error) throw new Error(r.error.message);
	return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

const firstLine = (s: string) => s.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? "no output";
const json = (s: string): any => { try { return JSON.parse(s); } catch { return undefined; } };
const rel = (dir: string, f: string) => (isAbsolute(f) ? relative(dir, f) : f);

function deadcode(dir: string): Finding[] {
	const r = exec("deadcode", ["-test", "-json", "./..."], dir);
	const j = json(r.out);
	if (r.code !== 0 || j === undefined) throw new Error(firstLine(r.err || r.out));
	return (j ?? []).flatMap((p: any) => (p.Funcs ?? []).map((f: any): Finding => ({
		kind: "dead-code", key: `${rel(dir, f.Position.File)}:${f.Name}`, class: "polish", detail: "unreachable func (deadcode -test)",
	})));
}

const KNIP_TYPES: Record<string, string> = { files: "unused file", exports: "unused export", types: "unused type", dependencies: "unused dependency", devDependencies: "unused devDependency", optionalPeerDependencies: "unused optional peer dependency" };
function knip(dir: string): Finding[] {
	const r = exec("knip", ["--reporter", "json", "--include", "files,exports,types,dependencies", "--no-config-hints", "--no-progress"], dir);
	// exit 2 is a knip error (a config file it could not load); its JSON still lists what it found, the same on both
	// sides, so new-only stays meaningful: only output that is no JSON at all is a failure
	const j = json(r.out);
	if (!j?.issues) throw new Error(firstLine(r.err || r.out));
	return j.issues.flatMap((i: any) => Object.entries(KNIP_TYPES).flatMap(([t, what]) => (i[t] ?? []).map((x: any): Finding => ({
		kind: "dead-code", key: t === "files" ? x.name : `${i.file}:${x.name}`, class: "polish", detail: `${what} (knip)`,
	}))));
}

// osv-scanner's max_severity is a CVSS base score as text, "" when unscored: unknown severity takes the safe side
export const vulnClass = (sev: string): Finding["class"] => (sev.trim() === "" || Number(sev) >= 7 ? "bug" : "polish");
function osv(dir: string): Finding[] {
	const r = exec("osv-scanner", ["scan", "source", "-r", "--format", "json", "."], dir);
	if (r.code === 128 && /No package sources found/.test(r.err)) return []; // a go.mod without requirements, an empty base
	const j = json(r.out);
	if (!j || !Array.isArray(j.results ?? [])) throw new Error(firstLine(r.err || r.out));
	return (j.results ?? []).flatMap((res: any) => (res.packages ?? []).flatMap((p: any) => (p.groups ?? []).map((g: any): Finding => {
		const sev = String(g.max_severity ?? "");
		const ids = [...new Set([...(g.ids ?? []), ...(g.aliases ?? [])])];
		return {
			kind: "vulnerability", key: `${p.package.name}:${g.ids[0]}`, class: vulnClass(sev),
			detail: `${p.package.ecosystem} ${p.package.name}@${p.package.version} in ${rel(dir, res.source?.path ?? "?")}, severity ${sev || "unscored"}, ids ${ids.join(" ")}`,
		};
	})));
}

const LOCKFILES = /(^|\/)(go\.mod|go\.sum|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|pubspec\.lock|gradle\.lockfile)$/;
export const CHECKS: Check[] = [
	{ kind: "dead-code", tool: "deadcode", touches: /(\.go|(^|\/)go\.mod)$/, root: "go.mod", run: deadcode },
	{ kind: "dead-code", tool: "knip", touches: /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$|(^|\/)package\.json$/, root: "package.json", run: knip },
	{ kind: "vulnerability", tool: "osv-scanner", touches: LOCKFILES, root: "", run: osv },
];

const lines = (s: string) => s.split("\n").filter(Boolean);
function git(repo: string, ...args: string[]): string {
	const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 << 20 });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${firstLine(r.stderr)}`);
	return r.stdout;
}

// The dirs a check runs in: each Go module (`./...` stops at a nested go.mod), each package.json dir no other one
// holds (knip runs a root's workspaces itself); osv-scanner scans the whole repo once.
// shortcut: a package.json nested in a package dir that is no workspace of it is never scanned; run per dir when one shows up.
function roots(c: Check, files: string[]): string[] {
	if (!c.root) return ["."];
	const ds = [...new Set(files.filter((f) => (f === c.root || f.endsWith(`/${c.root}`)) && !/(^|\/)(vendor|testdata|node_modules)\//.test(f)).map((f) => dirname(f)))].sort();
	return c.tool !== "knip" ? ds : ds.filter((d) => !ds.some((o) => o !== d && (o === "." || d.startsWith(`${o}/`))));
}

// node_modules dirs of the head, at most 4 levels down, linked into the base copy where their parent exists
function linkModules(repo: string, base: string, d = "", depth = 0): void {
	let es;
	try { es = readdirSync(join(repo, d), { withFileTypes: true }); } catch { return; }
	for (const e of es) {
		if (!e.isDirectory() || e.name === ".git") continue;
		const p = join(d, e.name);
		if (e.name === "node_modules") { if (existsSync(join(base, d)) && !existsSync(join(base, p))) symlinkSync(join(repo, p), join(base, p)); }
		else if (depth < 4) linkModules(repo, base, p, depth + 1);
	}
}

export function scan(repo: string, baseRef: string): string[] {
	git(repo, "rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`);
	const changed = [...lines(git(repo, "diff", "--name-only", "--no-renames", baseRef)), ...lines(git(repo, "ls-files", "--others", "--exclude-standard"))];
	const due = CHECKS.filter((c) => changed.some((f) => c.touches.test(f)));
	if (!due.length) return [];
	const files = [...lines(git(repo, "ls-files")), ...lines(git(repo, "ls-files", "--others", "--exclude-standard"))];
	const tmp = mkdtempSync(join(tmpdir(), "static-"));
	const out: Finding[] = [], skips: string[] = [];
	try {
		const base = join(tmp, "base");
		mkdirSync(base);
		git(repo, "archive", "--format=tar", "-o", join(tmp, "base.tar"), baseRef);
		const t = spawnSync("tar", ["-xf", join(tmp, "base.tar"), "-C", base], { encoding: "utf8" });
		if (t.status !== 0) throw new Error(`tar: ${firstLine(t.stderr ?? String(t.error))}`);
		linkModules(repo, base);
		for (const c of due) {
			const rs = roots(c, files);
			if (!rs.length) { skips.push(`skip: ${c.tool} - no ${c.root} in the repo`); continue; }
			let side = "head";
			try {
				const head: Finding[] = [], old = new Set<string>();
				for (const r of rs) {
					const pre = r === "." ? "" : `${r}/`;
					side = `head${r === "." ? "" : ` in ${r}`}`;
					for (const f of c.run(join(repo, r))) head.push({ ...f, key: pre + f.key });
					side = `base${r === "." ? "" : ` in ${r}`}`;
					// a module or package the base lacks has no old findings (and its tool would fail there)
					if (existsSync(join(base, r, c.root))) for (const f of c.run(join(base, r))) old.add(pre + f.key);
				}
				const seen = new Set<string>();
				for (const f of head) if (!old.has(f.key) && !seen.has(f.key)) { seen.add(f.key); out.push(f); }
			} catch (e) {
				skips.push(e instanceof Missing ? `skip: ${c.tool} not installed` : `skip: ${c.tool} failed on ${side}: ${(e as Error).message}`);
			}
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	const rank = (f: Finding) => `${f.class === "bug" ? 0 : 1} ${f.kind} ${f.key}`;
	return [...out.sort((a, b) => (rank(a) < rank(b) ? -1 : 1)).map((f) => `${f.class} ${f.kind} ${f.key} - ${f.detail}`), ...skips];
}

// --- selftest ---

function assert(ok: unknown, msg: string): asserts ok {
	if (!ok) throw new Error(msg);
}

// A tool that answers from a canned file in the dir it runs in, in the tool's own JSON shape; "exit N" in the file fails
// the run with code N; like the real ones, deadcode fails without a go.mod and knip without a package.json.
const STUB = `#!/bin/sh
f=".stub/$(basename "$0").json"
case $(basename "$0") in deadcode) [ -f go.mod ] || exit 1 ;; knip) [ -f package.json ] || exit 2 ;; esac
[ -f "$f" ] || { case $(basename "$0") in deadcode) echo null ;; knip) echo '{"issues":[]}' ;; *) echo '{"results":[]}' ;; esac; exit 0; }
case $(head -1 "$f") in exit*) echo "boom: cannot load" >&2; exit $(head -1 "$f" | cut -d' ' -f2) ;; esac
cat "$f"
`;

function selftest(): void {
	const t = mkdtempSync(join(tmpdir(), "static-test-"));
	const self = import.meta.filename;
	try {
		const which = (b: string) => spawnSync("sh", ["-c", `command -v ${b}`], { encoding: "utf8" }).stdout.trim();
		// bin: only what static.ts needs besides the tools, so a tool left out is missing whatever this host has installed
		const bin = join(t, "bin"), stubs = join(t, "stubs");
		mkdirSync(bin); mkdirSync(stubs);
		for (const b of ["git", "tar", "sh", "cat", "head", "cut", "basename"]) symlinkSync(which(b), join(bin, b));
		for (const b of ["deadcode", "knip", "osv-scanner"]) { writeFileSync(join(stubs, b), STUB); chmodSync(join(stubs, b), 0o755); }
		const run = (repo: string, base: string, path: string) => {
			const r = spawnSync(process.execPath, [self, repo, base], { encoding: "utf8", env: { ...process.env, PATH: path } });
			assert(r.status === 0, `static.ts exit ${r.status}: ${r.stderr}`);
			return r.stdout;
		};
		const repo = join(t, "repo");
		const put = (f: string, s: string) => { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), s); };
		const g = (...a: string[]) => git(repo, ...a);
		mkdirSync(repo);
		g("init", "-q", "-b", "main");
		for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) g("config", k, v);
		// base: a Go module and a TS app, each with dead code already there, and a lockfile with one old vulnerability
		put("go.mod", "module example.com/s\n\ngo 1.22\n");
		put("main.go", "package main\n\nfunc main() { used() }\n\nfunc used() {}\n\nfunc oldDead() {}\n");
		put("package.json", '{"name":"s","version":"1.0.0","private":true,"type":"module"}\n');
		put("src/index.ts", 'import { used } from "./a.ts";\nconsole.log(used);\n');
		put("src/a.ts", "export const used = 1;\nexport const oldUnused = 2;\n");
		put("package-lock.json", '{"lockfileVersion":3}\n');
		put("tools/README.md", "later a Go module\n");
		const vuln = (name: string, ids: string[], sev: string) => ({ package: { name, version: "1.0.0", ecosystem: "npm" }, groups: [{ ids, aliases: ids, max_severity: sev }] });
		const osvOut = (...pk: object[]) => JSON.stringify({ results: [{ source: { path: join(repo, "package-lock.json"), type: "lockfile" }, packages: pk }] });
		put(".stub/osv-scanner.json", osvOut(vuln("old-pkg", ["GHSA-old1-old1-old1"], "9.8")));
		put(".stub/deadcode.json", JSON.stringify([{ Name: "main", Path: "example.com/s", Funcs: [{ Name: "oldDead", Position: { File: "main.go", Line: 7, Col: 6 } }] }]));
		put(".stub/knip.json", JSON.stringify({ issues: [{ file: "src/a.ts", files: [], exports: [{ name: "oldUnused", line: 2 }], types: [], dependencies: [] }] }));
		g("add", "-A"); g("commit", "-qm", "base");
		const stubPath = [stubs, bin].join(delimiter);
		assert(run(repo, "HEAD", stubPath) === "", "no diff: nothing to scan");
		put("README.md", "docs\n");
		g("add", "-A"); g("commit", "-qm", "docs");
		assert(run(repo, "HEAD~1", bin) === "", "a diff touching no Go, TS or lockfile runs no tool, so no skip line either");
		// head: one new dead function, one new unused export (moved lines keep old keys), three new vulnerabilities
		put("main.go", "package main\n\nfunc main() { used() }\n\nfunc oldDead() {}\n\nfunc used() {}\n\nfunc newDead() {}\n");
		put("src/a.ts", "export const oldUnused = 2;\nexport const used = 1;\nexport function newUnused() {}\n");
		put("package-lock.json", '{"lockfileVersion":3,"packages":{}}\n');
		put(".stub/osv-scanner.json", osvOut(vuln("old-pkg", ["GHSA-old1-old1-old1"], "9.8"), vuln("hi-pkg", ["GHSA-hhhh-hhhh-hhhh", "CVE-2026-1"], "9.8"),
			vuln("@scope/none", ["GO-2026-0001"], ""), vuln("lo-pkg", ["GHSA-llll-llll-llll"], "5.3")));
		put(".stub/deadcode.json", JSON.stringify([{ Name: "main", Path: "example.com/s", Funcs: [
			{ Name: "oldDead", Position: { File: "main.go", Line: 5, Col: 6 } }, { Name: "newDead", Position: { File: join(repo, "main.go"), Line: 9, Col: 6 } }] }]));
		put(".stub/knip.json", JSON.stringify({ issues: [{ file: "src/a.ts", files: [], exports: [{ name: "oldUnused", line: 1 }, { name: "newUnused", line: 3 }], types: [], dependencies: [] }] }));
		g("add", "-A"); g("commit", "-qm", "head");
		const want = [
			"bug vulnerability @scope/none:GO-2026-0001 - npm @scope/none@1.0.0 in package-lock.json, severity unscored, ids GO-2026-0001",
			"bug vulnerability hi-pkg:GHSA-hhhh-hhhh-hhhh - npm hi-pkg@1.0.0 in package-lock.json, severity 9.8, ids GHSA-hhhh-hhhh-hhhh CVE-2026-1",
			"polish dead-code main.go:newDead - unreachable func (deadcode -test)",
			"polish dead-code src/a.ts:newUnused - unused export (knip)",
			"polish vulnerability lo-pkg:GHSA-llll-llll-llll - npm lo-pkg@1.0.0 in package-lock.json, severity 5.3, ids GHSA-llll-llll-llll",
		].join("\n") + "\n";
		let out = run(repo, "HEAD~1", stubPath);
		assert(out === want, `new findings only, bug first, classed by severity:\n${out}\nwant:\n${want}`);
		assert(vulnClass("7.0") === "bug" && vulnClass("6.9") === "polish" && vulnClass(" ") === "bug", "CVSS 7 or more, or unscored, is a bug");
		out = run(repo, "HEAD~1", bin);
		assert(out === "skip: deadcode not installed\nskip: knip not installed\nskip: osv-scanner not installed\n", `a missing tool is a skip line, never a silent pass:\n${out}`);
		writeFileSync(join(repo, ".stub/osv-scanner.json"), "exit 3\n"); // uncommitted: the scan reads the working tree
		out = run(repo, "HEAD~1", stubPath);
		assert(out.endsWith("skip: osv-scanner failed on head: boom: cannot load\n") && !out.includes("vulnerability"), `a failing tool is a skip line with its error:\n${out}`);
		g("checkout", "-q", ".");
		// a module only the head has (its dir, tools/, is in the base): its dead code is all new; a nested package.json is
		// covered by its parent's knip run
		put("tools/go.mod", "module example.com/gen\n\ngo 1.22\n");
		put("tools/.stub/deadcode.json", JSON.stringify([{ Name: "main", Path: "example.com/gen", Funcs: [{ Name: "Gen", Position: { File: "gen.go", Line: 3, Col: 6 } }] }]));
		put("tools/gen.go", "package main\n\nfunc Gen() {}\n\nfunc main() {}\n");
		put("src/sub/package.json", "{}\n");
		out = run(repo, "HEAD~1", stubPath);
		assert(out.includes("polish dead-code tools/gen.go:Gen - unreachable func (deadcode -test)\n") && !out.includes("skip:"), `a new module's findings carry its dir:\n${out}`);
		for (const f of ["tools/go.mod", "tools/.stub", "tools/gen.go", "src/sub"]) rmSync(join(repo, f), { recursive: true });
		// the real tools, when this host has them: their output today parses into the same findings
		const real = ["deadcode", "knip", "go"].filter((b) => which(b));
		if (real.length === 3) {
			const realPath = [stubs.replace(/stubs$/, "real"), bin, ...real.map((b) => dirname(which(b))), dirname(process.execPath)].join(delimiter);
			mkdirSync(join(t, "real"));
			symlinkSync(join(stubs, "osv-scanner"), join(t, "real", "osv-scanner"));
			out = run(repo, "HEAD~1", realPath);
			for (const l of ["polish dead-code main.go:newDead - unreachable func (deadcode -test)", "polish dead-code src/a.ts:newUnused - unused export (knip)"])
				assert(out.includes(`${l}\n`), `real deadcode and knip: ${l}\n${out}`);
			assert(!/oldDead|oldUnused/.test(out), `real tools: old findings stay out:\n${out}`);
			console.log("real deadcode and knip parsed");
		} else console.log(`real tools not checked: ${["deadcode", "knip", "go"].filter((b) => !which(b)).join(", ")} not installed`);
	} finally {
		rmSync(t, { recursive: true, force: true });
	}
	console.log("selftest ok");
}

if (import.meta.main) {
	const a = process.argv.slice(2);
	if (a.length === 1 && a[0] === "--selftest") selftest();
	else if (a.length === 2 && existsSync(a[0])) {
		try {
			const out = scan(a[0], a[1]);
			if (out.length) console.log(out.join("\n"));
		} catch (e) {
			process.stderr.write(`static.ts: ${(e as Error).message}\n`);
			process.exitCode = 1;
		}
	} else {
		process.stderr.write("usage: static.ts <repo-dir> <base-ref> | --selftest\n");
		process.exitCode = 2;
	}
}
