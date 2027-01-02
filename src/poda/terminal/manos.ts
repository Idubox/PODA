/**
 * PODA terminal — the user's hands: direct edit, undo and approved tests by `idu_do`, with no agent.
 *
 * In PODA it is on from the start and `/manos no` turns it off in a folder; the screen says it for each turn through
 * `PODA_DO_MANOS`, and without that it is off. The project cannot change it: permissions and test approvals live under
 * `<IDU_HOME>/poda`. Every direct action is recorded as `direct`, never as a
 * delegation or an agent run.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { safeGitEnv } from "../../git-safe.js";
import { renameOver } from "../../json-file.js";
import { unwrapCmdExecutable } from "../../cmdline.js";
import { buildWorkerSpawnEnv } from "../../runner.js";
import { cleanupRunTmp, prepareRunTmp } from "../../run-tmp.js";
import { redactSecretsInText, scanFileContent } from "../../security-scan.js";
import type { PodaDelegationLedger } from "./delegations.js";
import { killChildTreeAsync } from "./process-kill.js";
import { auditContainedPath, isAllowedGitIgnoredForAudit, isSensitivePath, KEY_FILE, safeInspectEntrySync, safeReadProjectFileSync, sensitiveInParts, sensitivePathReason } from "./safe-read.js";
import { hashTaskContent } from "./task-recovery.js";

export { auditContainedPath, isAllowedGitIgnoredForAudit, isSensitivePath, KEY_FILE, sensitivePathReason };

export const MANOS_ENV = "PODA_DO_MANOS";
export const MANOS_TEST_TIMEOUT_MS = 10 * 60 * 1000;
export const MANOS_TEST_MAX_CHARS = 6_000;
const MAX_TEST_FILES = 20;
export const MANOS_ACTIONS: ReadonlySet<string> = new Set(["edit", "undo", "test"]);
const MAX_PATH_CHARS = 500;
const MAX_CAPTURE = 200_000;
/** What the output of a test already stopped is waited for, before saying that something may still hold it. */
const STOPPED_OUTPUT_MS = 2_000;
const NO_PERMISSION = "Direct actions are off: the user can turn them on with /manos in PODA.";
const NO_AGENT = "An agent is writing right now: try the direct action when it finishes.";
const NO_TEST = "A test is running right now: try again when it finishes.";

export interface PodaDirectOptions {
	readonly workingDir: string;
	readonly parent?: string | null;
	readonly ledger?: PodaDelegationLedger;
	readonly busy?: Map<string, number>;
	readonly writing?: { count: number };
	readonly port?: { list(dir: string): readonly { readonly slot: string; readonly canWrite: boolean }[] };
	readonly manos?: boolean;
	readonly testTimeoutMs?: number;
	/** Test seam only: runs after the file was read and before it is checked again. */
	readonly beforeEditWrite?: (target: string) => void;
	/** Test seam only: runs just before the temporary file replaces the target. */
	readonly beforeRename?: (target: string) => void;
	/** Test seam only: whether stopping the test process tree was confirmed. */
	readonly stopTree?: (child: ChildProcess) => Promise<boolean>;
	/** Shared while an approved test is running, so no writer starts meanwhile. */
	readonly testing?: { count: number };
}

export type ManosOutcome = "done" | "rejected" | "failed" | "cancelled" | "uncertain";

export interface ManosEffect {
	readonly file: string;
	readonly before: string;
	readonly after: string;
}

/** Called after validation and before the effect: a reason stops the action with no effect. */
export type ManosBeforeEffect = (effect: ManosEffect | null) => string | null;

export interface ManosReply {
	readonly text: string;
	readonly isError: boolean;
	readonly outcome: ManosOutcome;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
const fail = (text: string, outcome: "rejected" | "failed" | "cancelled" | "uncertain" = "rejected"): ManosReply => ({ text, isError: true, outcome });
const okay = (text: string): ManosReply => ({ text, isError: false, outcome: "done" });

function safeReadAt(workingDir: string, target: string, opts: { readonly maxBytes?: number; readonly verifyStable?: boolean } = {}) {
	const rel = relative(resolve(workingDir), target).replace(/\\/g, "/");
	return safeReadProjectFileSync(workingDir, rel, { isSensitive: isSensitivePath, ...opts });
}

function safeInspectAt(workingDir: string, target: string) {
	const rel = relative(resolve(workingDir), target).replace(/\\/g, "/");
	return safeInspectEntrySync(workingDir, rel, isSensitivePath);
}

/** Whether the target matches the expected bytes; null means it could not be read. */
function targetMatches(workingDir: string, target: string, expected: Buffer | null): boolean | null {
	const inspected = safeInspectAt(workingDir, target);
	if (expected === null) return inspected.status === "missing";
	if (inspected.status !== "file") return false;
	const read = safeReadAt(workingDir, target);
	return read.ok ? read.buffer.equals(expected) : null;
}
const keyOf = (workingDir: string): string => {
	let full = resolve(workingDir);
	try {
		full = realpathSync(full);
	} catch {
		// A folder that is not there is still its lexical path.
	}
	return process.platform === "win32" ? full.toLowerCase() : full;
};

export function manosEnabled(options: Pick<PodaDirectOptions, "manos">): boolean {
	return options.manos ?? process.env[MANOS_ENV] === "1";
}

function podaDir(home = getIduHome()): string {
	return join(home, "poda");
}

function atomicJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = join(dirname(path), `.${basename(path)}.${process.pid}-${randomBytes(5).toString("hex")}.tmp`);
	try {
		writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
		renameOver(temp, path);
	} finally {
		try {
			rmSync(temp, { force: true });
		} catch {
			// Already renamed.
		}
	}
}

function readJsonFile(path: string): Record<string, unknown> | null {
	try {
		// direct-read-exempt: IDU_HOME manos/pruebas state, never a project file
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** What `/manos` says of each folder, under `<IDU_HOME>/poda/manos.json`, never in the project. */
export function manosSavedPath(home = getIduHome()): string {
	return join(podaDir(home), "manos.json");
}

/** On unless the user turned it off in this folder. A file that is there and cannot be read may hold a `no`: it counts as one. */
export function isManosOn(workingDir: string, home = getIduHome()): boolean {
	const path = manosSavedPath(home);
	if (!existsSync(path)) return true;
	const folders = readJsonFile(path)?.folders;
	return isRecord(folders) && folders[keyOf(workingDir)] !== false;
}

export function setManos(workingDir: string, enabled: boolean, home = getIduHome()): void {
	const path = manosSavedPath(home);
	const exists = existsSync(path);
	const saved = exists ? readJsonFile(path) : null;
	if (exists && (saved === null || (saved.folders !== undefined && !isRecord(saved.folders)))) {
		throw new Error(`${path} existe y no se puede leer: no lo sobrescribo para no perder las decisiones de otras carpetas.`);
	}
	const folders: Record<string, boolean> = {};
	if (isRecord(saved?.folders)) for (const [key, value] of Object.entries(saved.folders)) if (typeof value === "boolean") folders[key] = value;
	folders[keyOf(workingDir)] = enabled;
	atomicJson(path, { version: 1, folders });
}

export interface PackageScript {
	readonly name: string;
	readonly script: string;
}

export function readPackageScripts(workingDir: string): readonly PackageScript[] {
	return readPackageScriptsData(workingDir).list;
}

function readPackageJson(workingDir: string): unknown {
	const read = safeReadAt(workingDir, join(workingDir, "package.json"), { maxBytes: 2_000_000 });
	if (!read.ok) throw new Error(`Could not read package.json (${read.reason})`);
	return JSON.parse(read.buffer.toString("utf8"));
}

function readPackageScriptsData(workingDir: string): { readonly list: readonly PackageScript[]; readonly complete: ScriptsObject | null } {
	const parsed: unknown = readPackageJson(workingDir);
	return { list: scriptsOf(parsed), complete: scriptsObjectOf(parsed) };
}

function readPackageScriptsObject(workingDir: string): ScriptsObject | null {
	return scriptsObjectOf(readPackageJson(workingDir));
}

function scriptsOf(parsed: unknown): readonly PackageScript[] {
	if (!isRecord(parsed) || !isRecord(parsed.scripts)) return [];
	return Object.entries(parsed.scripts)
		.filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[0].length > 0 && entry[0].length <= 200)
		.map(([name, script]) => ({ name, script }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

type ScriptsObject = Readonly<Record<string, string>>;

/** The complete `scripts` object: all entries sorted, and only when it is a plain object of strings. */
function scriptsObjectOf(parsed: unknown): ScriptsObject | null {
	if (!isRecord(parsed) || !isRecord(parsed.scripts)) return null;
	const scripts = parsed.scripts;
	const proto = Object.getPrototypeOf(scripts);
	if (proto !== Object.prototype && proto !== null) return null;
	const entries = Object.entries(scripts);
	if (entries.some(([, script]) => typeof script !== "string")) return null;
	const sorted: Record<string, string> = {};
	for (const [name, script] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) sorted[name] = script as string;
	return sorted;
}

export function scriptFingerprint(script: string): string {
	return createHash("sha256").update(JSON.stringify({ v: 2, script })).digest("hex");
}

const MAX_FINGERPRINT_SCRIPTS = 64;
const MAX_FINGERPRINT_DEPTH = 8;

/** Script names a package script runs through npm/pnpm/yarn/bun. */
function invokedScriptNames(script: string): string[] {
	const names: string[] = [];
	for (const raw of script.split(/&&|\|\||[;\n|]/)) {
		const cleaned = raw.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "");
		if (!cleaned) continue;
		const tokens = cleaned.match(/"[^"]*"|'[^']*'|\S+/g)?.map((token) => token.replace(/^['"]|['"]$/g, "")) ?? [];
		let index = 0;
		if (tokens[index]?.toLowerCase() === "corepack") index += 1;
		const manager = tokens[index]?.toLowerCase();
		if (!manager || !["npm", "pnpm", "yarn", "bun"].includes(manager)) continue;
		const sub = tokens[index + 1]?.toLowerCase();
		if (sub === "run" || sub === "run-script") {
			const name = tokens[index + 2];
			if (name && !name.startsWith("-")) names.push(name);
		} else if ((manager === "npm" || manager === "pnpm" || manager === "yarn" || manager === "bun") && (sub === "test" || (manager === "npm" && sub === "t"))) {
			names.push("test");
		}
	}
	return names;
}

function fingerprintOfScripts(scripts: ReadonlyMap<string, string>, root: string): string {
	const entries: [string, string][] = [];
	const seen = new Set<string>();
	const queue: { name: string; depth: number }[] = [{ name: root, depth: 0 }];
	while (queue.length > 0 && entries.length < MAX_FINGERPRINT_SCRIPTS) {
		const { name, depth } = queue.shift()!;
		if (seen.has(name)) continue;
		const text = scripts.get(name);
		if (text === undefined) continue;
		seen.add(name);
		entries.push([name, text]);
		if (depth >= MAX_FINGERPRINT_DEPTH) continue;
		const next = [invokedScriptNames(text), scripts.has(`pre${name}`) ? [`pre${name}`] : [], scripts.has(`post${name}`) ? [`post${name}`] : []].flat();
		for (const dependency of next) if (!seen.has(dependency) && scripts.has(dependency)) queue.push({ name: dependency, depth: depth + 1 });
	}
	entries.sort(([a], [b]) => a.localeCompare(b));
	return createHash("sha256").update(JSON.stringify({ v: 2, scripts: entries })).digest("hex");
}

function scriptMapOf(scripts: readonly PackageScript[]): Map<string, string> {
	return new Map(scripts.map((entry) => [entry.name, entry.script]));
}

function fingerprintOfName(scripts: readonly PackageScript[], name: string): string | null {
	const map = scriptMapOf(scripts);
	if (!map.has(name)) return null;
	return fingerprintOfScripts(map, name);
}

export function pruebasSavedPath(home = getIduHome()): string {
	return join(podaDir(home), "pruebas.json");
}

function readPruebas(home = getIduHome()): Record<string, Record<string, string>> {
	const saved = readJsonFile(pruebasSavedPath(home));
	const folders = saved?.folders;
	const out: Record<string, Record<string, string>> = {};
	if (!isRecord(folders)) return out;
	for (const [folder, tests] of Object.entries(folders)) {
		if (!isRecord(tests)) continue;
		const clean: Record<string, string> = {};
		for (const [name, hash] of Object.entries(tests)) if (typeof hash === "string") clean[name] = hash;
		out[folder] = clean;
	}
	return out;
}

export function approvedTestNames(workingDir: string, home = getIduHome()): Readonly<Record<string, string>> {
	return readPruebas(home)[keyOf(workingDir)] ?? {};
}

export function isScriptApproved(workingDir: string, name: string, home = getIduHome()): boolean {
	try {
		const scripts = readPackageScripts(workingDir);
		const fingerprint = fingerprintOfName(scripts, name);
		if (fingerprint === null) return false;
		return approvedTestNames(workingDir, home)[name] === fingerprint || isFactoryScript(workingDir, name, scripts);
	} catch {
		return false;
	}
}

/** Names that only check the project, and words that say a script does something else. */
const CHECK_NAME = /^(?:tests?|type-?check|tsc|lint|check|verify|build)(?:[:._-][A-Za-z0-9._:-]+)?$/i;
const NOT_A_CHECK = /(?:watch|deploy|publish|release|install|fix|update|write|push|clean)/i;

const GIT_REPO_POINTERS: ReadonlySet<string> = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]);

/** Environment for git: safe from the repository and without pointers that would read another repository. */
function factoryGitEnv(workingDir: string): NodeJS.ProcessEnv {
	const env = safeGitEnv(workingDir);
	for (const key of Object.keys(env)) if (GIT_REPO_POINTERS.has(key.toUpperCase())) delete env[key];
	return env;
}

/** The complete scripts object of package.json in HEAD, or null when there is no git, commit, package.json or valid scripts object in it. */
function readCommittedScripts(workingDir: string): ScriptsObject | null {
	try {
		const committed = execFileSync("git", ["show", "HEAD:./package.json"], {
			cwd: workingDir,
			env: factoryGitEnv(workingDir),
			encoding: "utf8",
			timeout: 3_000,
			windowsHide: true,
			maxBuffer: 2_000_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return scriptsObjectOf(JSON.parse(committed));
	} catch {
		return null;
	}
}

const scriptsKey = (scripts: ScriptsObject): string => JSON.stringify(Object.keys(scripts).sort().map((name) => [name, scripts[name]]));

/**
 * A script that checks the project runs without `/pruebas` only while the whole `scripts` object of package.json is the same as
 * in HEAD: nothing it calls can be new. A `package.json` edited during the work cannot bring a new command in this way.
 */
export function isFactoryScript(workingDir: string, name: string, scripts: readonly PackageScript[] = readPackageScripts(workingDir)): boolean {
	if (!CHECK_NAME.test(name) || NOT_A_CHECK.test(name)) return false;
	let current: ScriptsObject | null;
	try {
		current = readPackageScriptsObject(workingDir);
	} catch {
		return false;
	}
	const committed = readCommittedScripts(workingDir);
	return current !== null && committed !== null && scriptsKey(committed) === scriptsKey(current);
}

/** Every script that runs without approval right now: approved by fingerprint or committed as a check with the same whole scripts object. */
export function approvedScripts(workingDir: string, home = getIduHome(), scripts?: readonly PackageScript[]): Set<string> {
	const approved = new Set<string>();
	let list: readonly PackageScript[];
	let current: ScriptsObject | null;
	if (scripts) {
		list = scripts;
		try {
			current = readPackageScriptsObject(workingDir);
		} catch {
			current = null;
		}
	} else {
		try {
			const data = readPackageScriptsData(workingDir);
			list = data.list;
			current = data.complete;
		} catch {
			return approved;
		}
	}
	const saved = approvedTestNames(workingDir, home);
	const map = scriptMapOf(list);
	const factoryCandidates: string[] = [];
	for (const entry of list) {
		const fingerprint = fingerprintOfScripts(map, entry.name);
		if (saved[entry.name] === fingerprint) approved.add(entry.name);
		else if (CHECK_NAME.test(entry.name) && !NOT_A_CHECK.test(entry.name)) factoryCandidates.push(entry.name);
	}
	if (factoryCandidates.length > 0) {
		const committed = readCommittedScripts(workingDir);
		if (current !== null && committed !== null && scriptsKey(committed) === scriptsKey(current)) for (const name of factoryCandidates) approved.add(name);
	}
	return approved;
}

/** `/pruebas`: approves the script as it is now, with the fingerprint of its text, pre/post and invoked scripts. */
export function approveTest(workingDir: string, name: string, home = getIduHome()): string {
	const scripts = readPackageScripts(workingDir);
	const script = scripts.find((entry) => entry.name === name)?.script;
	const fingerprint = fingerprintOfName(scripts, name);
	if (script === undefined || fingerprint === null) throw new Error(`No existe el script "${name}" en package.json.`);
	const folders = readPruebas(home);
	const key = keyOf(workingDir);
	folders[key] = { ...(folders[key] ?? {}), [name]: fingerprint };
	atomicJson(pruebasSavedPath(home), { version: 1, folders });
	return script;
}

function inside(root: string, path: string): boolean {
	const from = relative(root, path);
	return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

/** A file path inside the project: links and junctions resolved, including those of the parent. */
export function containedPath(workingDir: string, file: string): string | null {
	if (file.length > MAX_PATH_CHARS || /[\x00-\x1f\x7f]/.test(file)) return null;
	const base = resolve(workingDir);
	const target = resolve(base, file);
	if (!inside(base, target)) return null;
	if (!existsSync(base)) return target;
	try {
		let existing = target;
		while (!existsSync(existing)) {
			const parent = dirname(existing);
			if (parent === existing) return null;
			existing = parent;
		}
		if (!inside(realpathSync(base), realpathSync(existing))) return null;
	} catch {
		return null;
	}
	return target;
}

const LOCKFILES: ReadonlySet<string> = new Set([
	"pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb",
	"cargo.lock", "poetry.lock", "pipfile.lock", "composer.lock", "gemfile.lock",
]);

function realTargetPath(target: string): string {
	const missing: string[] = [];
	let current = resolve(target);
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) return resolve(target);
		missing.unshift(basename(current));
		current = parent;
	}
	try {
		const real = realpathSync(current);
		return missing.length ? join(real, ...missing) : real;
	} catch {
		return resolve(target);
	}
}

function pathPartsOf(base: string, target: string): string[] | null {
	const rel = relative(resolve(base), target).replace(/\\/g, "/");
	if (!rel || rel.startsWith("../") || isAbsolute(rel)) return null;
	return rel.split("/").filter(Boolean);
}

function shortNameChanges(base: string, parts: readonly string[]): boolean {
	let current = resolve(base);
	for (const part of parts) {
		current = join(current, part);
		if (!/~\d+/.test(part) || !existsSync(current)) continue;
		try {
			const realName = basename(realpathSync(current));
			const same = process.platform === "win32" ? realName.toLowerCase() === part.toLowerCase() : realName === part;
			if (!same) return true;
		} catch {
			// A name that cannot be resolved is checked by its lexical path.
		}
	}
	return false;
}

function auditForbiddenInParts(parts: readonly string[]): string | null {
	const lower = parts.map((part) => part.toLowerCase());
	if (lower.some((part) => part.includes(":"))) return "paths with ':' are not allowed";
	if (parts.some((part) => /[. ]$/.test(part))) return "trailing dot or space";
	if (lower.includes(".git")) return ".git";
	return sensitiveInParts(parts);
}

/** Resolves parent realpath without following the final entry if it is a symlink/junction (for read-only auditing). */
function realAuditEntryPath(target: string): string {
	const abs = resolve(target);
	const inspected = safeInspectEntrySync(dirname(abs), basename(abs), isSensitivePath);
	if (inspected.status === "symlink") {
		const parent = dirname(abs);
		return join(realTargetPath(parent), basename(abs));
	}
	return realTargetPath(abs);
}

/**
 * Why a path may not be read/shown for an audit, or null when it may.
 * Separate from `forbiddenReason` (which guards direct editing): allows reading lockfiles,
 * `src/hooks/*`, `.github/workflows`, and external symlinks (audited as link target text, never followed)
 * while never opening sensitive files or `.git`.
 */
export function auditForbiddenReason(workingDir: string, target: string): string | null {
	const base = resolve(workingDir);
	const written = pathPartsOf(base, target);
	if (!written) return "outside the project";
	const writtenReason = auditForbiddenInParts(written);
	if (writtenReason) return writtenReason;
	if (shortNameChanges(base, written)) return "short names that resolve to another name";
	const realBase = (() => {
		try {
			return realpathSync(base);
		} catch {
			return base;
		}
	})();
	const real = pathPartsOf(realBase, realAuditEntryPath(target));
	if (!real) return "outside the project";
	const realReason = auditForbiddenInParts(real);
	if (realReason) return realReason;
	if (shortNameChanges(realBase, real)) return "short names that resolve to another name";
	return null;
}

function forbiddenInParts(parts: readonly string[]): string | null {
	const lower = parts.map((part) => part.toLowerCase());
	const base = lower[lower.length - 1] ?? "";
	const has = (name: string): boolean => lower.includes(name);
	if (lower.some((part) => part.includes(":"))) return "paths with ':' are not allowed";
	if (parts.some((part) => /[. ]$/.test(part))) return "trailing dot or space";
	if (has(".git")) return ".git";
	if (has(".idu")) return ".idu";
	if (has("node_modules")) return "node_modules";
	if (has("dist")) return "dist";
	const sensitive = sensitiveInParts(parts);
	if (sensitive) return sensitive;
	if (LOCKFILES.has(base)) return "lockfiles";
	if (has(".claude")) return ".claude";
	if (has(".husky")) return ".husky";
	if (lower.some((part) => part.startsWith(".mcp"))) return ".mcp*";
	if (lower.some((part, index) => part === ".github" && lower[index + 1] === "workflows")) return ".github/workflows";
	for (let index = 0; index < parts.length; index++) {
		const part = parts[index]!;
		if (!part.startsWith(".")) continue;
		if (part.toLowerCase() === ".github") continue;
		if (index < parts.length - 1) return part;
	}
	if (has("hooks") || /^hooks(?:\.[a-z0-9_-]+)?$/i.test(base)) return "hooks";
	return null;
}

/** Why a path may not be edited, or null when it may: used by edit and by what PODA predicts of the project. */
export function forbiddenReason(workingDir: string, target: string): string | null {
	const base = resolve(workingDir);
	const written = pathPartsOf(base, target);
	if (!written) return "outside the project";
	const writtenReason = forbiddenInParts(written);
	if (writtenReason) return writtenReason;
	if (shortNameChanges(base, written)) return "short names that resolve to another name";
	const realBase = (() => {
		try {
			return realpathSync(base);
		} catch {
			return base;
		}
	})();
	const real = pathPartsOf(realBase, realTargetPath(target));
	if (!real) return "outside the project";
	const realReason = forbiddenInParts(real);
	if (realReason) return realReason;
	if (shortNameChanges(realBase, real)) return "short names that resolve to another name";
	return null;
}

/**
 * The paths of the project (relative, with `/`) that may be edited: what `forbiddenReason` says of each one, asking the
 * disk once per folder and not several times per file. What is not a plain file there (a link, a short name, a file that
 * is gone) is asked whole. Nothing is kept for another call.
 */
export function allowedPaths(workingDir: string, paths: readonly string[], goOn: () => boolean = () => true): string[] {
	const base = resolve(workingDir);
	let realBase = base;
	try {
		realBase = realpathSync(base);
	} catch {
		// The same as `forbiddenReason`: the folder as it is written.
	}
	const folders = new Map<string, { readonly real: readonly string[]; readonly files: ReadonlySet<string> } | null>();
	const read = (folder: string): { readonly real: readonly string[]; readonly files: ReadonlySet<string> } | null => {
		try {
			const at = join(base, folder);
			const real = folder === "" ? [] : pathPartsOf(realBase, realpathSync(at));
			if (!real || real.some((part) => /~\d/.test(part))) return null;
			return { real, files: new Set(readdirSync(at, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name)) };
		} catch {
			return null;
		}
	};
	const allowed: string[] = [];
	for (const path of paths) {
		if (!goOn()) break;
		const written = path.split("/").filter(Boolean);
		if (written.length === 0 || forbiddenInParts(written)) continue;
		const name = written[written.length - 1]!;
		const folder = written.slice(0, -1).join("/");
		let known = folders.get(folder);
		if (known === undefined) folders.set(folder, (known = read(folder)));
		const plain = known?.files.has(name) === true && !written.some((part) => /~\d/.test(part));
		if (plain ? forbiddenInParts([...known!.real, name]) === null : forbiddenReason(workingDir, join(base, path)) === null) allowed.push(path);
	}
	return allowed;
}

interface DirectEdit {
	readonly target: string;
	readonly rel: string;
	readonly before: Buffer | null;
	readonly after: Buffer;
}

interface DirectState {
	readonly history: DirectEdit[];
	/** Files edited in this turn, and whether each had uncommitted changes before its first edit. */
	readonly dirty: Map<string, boolean>;
}

const STATES = new WeakMap<object, DirectState>();

function stateOf(options: PodaDirectOptions): DirectState {
	let state = STATES.get(options);
	if (!state) {
		state = { history: [], dirty: new Map() };
		STATES.set(options, state);
	}
	return state;
}

const FALLBACK_TESTING = new WeakMap<object, { count: number }>();

/** The count of the tests at work of these options. A copy of them has to carry it, or it counts apart. */
export function testingState(options: object & { readonly testing?: { count: number } }): { count: number } {
	if (options.testing) return options.testing;
	let state = FALLBACK_TESTING.get(options);
	if (!state) {
		state = { count: 0 };
		FALLBACK_TESTING.set(options, state);
	}
	return state;
}

/** Whether an approved test is running right now in this turn. */
export function testInProgress(options: object & { readonly testing?: { count: number } }): boolean {
	return testingState(options).count > 0;
}

function writerBusy(options: PodaDirectOptions): boolean {
	if ((options.writing?.count ?? 0) > 0) return true;
	const busy = options.busy;
	if (!busy || busy.size === 0) return false;
	let agents: readonly { readonly slot: string; readonly canWrite: boolean }[];
	try {
		agents = options.port?.list(options.workingDir) ?? [];
	} catch {
		return true;
	}
	return [...busy.entries()].some(([slot, count]) => count > 0 && agents.some((agent) => agent.slot === slot && agent.canWrite));
}

/** Whether a file has uncommitted changes now. Without git, or when it does not answer, nothing is claimed. */
function hasUncommitted(workingDir: string, rel: string): boolean {
	try {
		const out = execFileSync("git", ["--literal-pathspecs", "status", "--porcelain=v1", "--ignore-submodules=dirty", "--", rel], { cwd: workingDir, env: safeGitEnv(workingDir), encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
		return out.trim() !== "";
	} catch {
		return false;
	}
}

function recordDirect(
	options: PodaDirectOptions,
	fields: { readonly direct: "edit" | "undo" | "test"; readonly ok?: boolean; readonly file?: string; readonly dirty?: boolean; readonly testName?: string; readonly durationMs?: number },
): void {
	try {
		options.ledger?.record({
			v: 1,
			at: new Date().toISOString(),
			kind: "direct",
			parent: options.parent ?? null,
			asked: fields.testName ?? "",
			slot: null,
			words: [],
			needHash: "",
			files: 0,
			labels: [],
			direct: fields.direct,
			...(fields.ok !== undefined ? { ok: fields.ok } : {}),
			...(fields.file ? { file: fields.file, changed: [fields.file], wrote: true, ...(fields.dirty ? { dirty: [fields.file] } : {}) } : {}),
			...(fields.testName ? { testName: fields.testName } : {}),
			...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
		});
	} catch {
		// The record never decides an action.
	}
}

const looksRedacted = (text: string): boolean =>
	redactSecretsInText(text) !== text || /\[REDACTED(?:_[A-Z_]+)?\]|[A-Za-z0-9]{4}\*{4}[A-Za-z0-9]{4}/.test(text);

const seemsSecret = (rel: string, text: string): boolean =>
	redactSecretsInText(text) !== text || scanFileContent(rel, text, { includeTests: true }).some((finding) => finding.category === "secret");

/**
 * What an edit answers: where the new text is and how many lines changed, never the text, which the model just wrote.
 * `file:from-to` is what `look` takes, so the content is one call away when it is really needed.
 */
function editedLine(rel: string, textBefore: string, oldText: string, newText: string): string {
	const count = (text: string): number => (text === "" ? 0 : text.replace(/\r\n|\r/g, "\n").replace(/\n$/, "").split("\n").length);
	const added = count(newText);
	const from = textBefore.split(/\r\n|\r|\n/).length;
	return `edited ${rel}:${from}${added > 1 ? `-${from + added - 1}` : ""} (+${added} -${count(oldText)})`;
}

function detectEol(text: string): string {
	const crlf = (text.match(/\r\n/g) ?? []).length;
	const cr = (text.match(/\r(?!\n)/g) ?? []).length;
	const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
	if (crlf > 0 && crlf >= lf && crlf >= cr) return "\r\n";
	if (cr > lf && cr > 0) return "\r";
	return "\n";
}

const withEol = (text: string, eol: string): string => text.replace(/\r\n|\r|\n/g, eol);

function atomicWrite(target: string, data: Buffer, beforeRename?: (target: string) => void): void {
	const dir = dirname(target);
	mkdirSync(dir, { recursive: true });
	const temp = join(dir, `.${basename(target)}.${process.pid}-${randomBytes(5).toString("hex")}.tmp`);
	let existingMode: number | null = null;
	const inspected = safeInspectEntrySync(dirname(target), basename(target), isSensitivePath);
	if (inspected.status === "file" && inspected.stats) existingMode = Number(inspected.stats.mode & 0o7777n);
	try {
		if (existingMode !== null) {
			writeFileSync(temp, data, { flag: "wx", mode: existingMode });
			try {
				chmodSync(temp, existingMode);
			} catch {
				// Windows only keeps the read-only bit.
			}
			let cleared = false;
			if (process.platform === "win32" && (existingMode & 0o200) === 0) {
				// Windows will not replace a read-only file: clear the bit only for the rename.
				try {
					chmodSync(target, existingMode | 0o200);
					cleared = true;
				} catch {
					// Let rename report the real problem.
				}
			}
			try {
				beforeRename?.(target);
				renameOver(temp, target);
			} catch (err) {
				if (cleared) {
					try {
						chmodSync(target, existingMode);
					} catch {
						// Keep the rename error.
					}
				}
				throw err;
			}
			if (process.platform === "win32") {
				try {
					chmodSync(target, existingMode);
				} catch {
					// The mode was already set on the temporary file.
				}
			}
		} else {
			writeFileSync(temp, data, { flag: "wx" });
			beforeRename?.(target);
			renameOver(temp, target);
		}
	} catch (err) {
		try {
			rmSync(temp, { force: true });
		} catch {
			// Nothing was written.
		}
		throw err;
	}
}

function editFields(input: Record<string, unknown>, edit: unknown): { file: string; old: string; new: string } | string {
	if (!isRecord(edit)) return "`edit` must be {file, old, new}.";
	const extra = Object.keys(edit).filter((key) => !["file", "old", "new"].includes(key) && !isEmpty(edit[key]));
	if (extra.length > 0) return `\`edit\` takes only file, old and new: ${extra.join(", ")} not expected.`;
	const { file, old, new: replacement } = edit;
	if (typeof file !== "string" || !file.trim() || file.length > MAX_PATH_CHARS || /[\x00-\x1f\x7f]/.test(file)) return "`edit.file` must be a path inside the project.";
	if (typeof old !== "string") return "`edit.old` must be a string.";
	if (typeof replacement !== "string") return "`edit.new` must be a string.";
	const allowed = ["action", "edit"];
	const notAllowed = Object.keys(input).filter((key) => !allowed.includes(key) && !isEmpty(input[key]));
	if (notAllowed.length > 0) return `\`edit\` takes only \`edit\`: ${notAllowed.join(", ")} not expected.`;
	return { file, old, new: replacement };
}

async function directEdit(input: Record<string, unknown>, options: PodaDirectOptions, beforeEffect?: ManosBeforeEffect): Promise<ManosReply> {
	const fields = editFields(input, input.edit);
	if (typeof fields === "string") return fail(fields);
	const { file, old, new: replacement } = fields;
	if (testInProgress(options)) return fail(NO_TEST);
	if (writerBusy(options)) return fail(NO_AGENT);
	const target = containedPath(options.workingDir, file);
	if (!target) return fail("`edit.file` must be inside the folder of the project.");
	const forbidden = forbiddenReason(options.workingDir, target);
	if (forbidden) return fail(`Cannot edit ${file}: ${forbidden} paths are not allowed.`);
	if (looksRedacted(old)) return fail("`edit.old` contains redacted text: read the real text again with `look` before editing.");
	const rel = relative(resolve(options.workingDir), target).replace(/\\/g, "/");
	if (seemsSecret(rel, replacement)) return fail("The new text looks like it contains a secret: not written.");
	// No quota of edits or lines: stopping in the middle of a change leaves the project broken. What protects it is above.
	const state = stateOf(options);
	// Asked before the file is read, so that nothing slow stands between checking it and writing it.
	if (!state.dirty.has(rel)) state.dirty.set(rel, hasUncommitted(options.workingDir, rel));

	let beforeRaw: Buffer | null = null;
	let afterRaw: Buffer;
	let textBefore = "";
	if (old === "") {
		if (existsSync(target)) return fail(`${rel} already exists: use \`old\` text to edit it.`);
		const parent = dirname(target);
		afterRaw = Buffer.from(replacement, "utf8");
		options.beforeEditWrite?.(target);
		// Durable start before the last check, so no slow write sits between the check and the rename. Its folder is an effect too.
		const refusal = beforeEffect?.({ file: rel, before: hashTaskContent(null), after: hashTaskContent(afterRaw) });
		if (refusal !== null && refusal !== undefined) return fail(refusal);
		try {
			mkdirSync(parent, { recursive: true });
		} catch (err) {
			return fail(`Could not create the folder for ${rel}: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (!containedPath(options.workingDir, relative(resolve(options.workingDir), parent))) return fail("The parent folder leaves the project.");
		if (existsSync(target)) return fail(`${rel} changed while it was being edited: not written.`);
	} else {
		if (!existsSync(target)) return fail(`${rel} does not exist.`);
		const inspected = safeInspectAt(options.workingDir, target);
		if (inspected.status === "missing") return fail(`${rel} could not be read.`);
		if (inspected.status !== "file") return fail(`${rel} is not a regular file.`);
		{
			const read = safeReadAt(options.workingDir, target);
			if (!read.ok) return fail(`${rel} could not be read: ${read.detail}`);
			beforeRaw = read.buffer;
		}
		const bom = beforeRaw.length >= 3 && beforeRaw[0] === 0xef && beforeRaw[1] === 0xbb && beforeRaw[2] === 0xbf ? Buffer.from([0xef, 0xbb, 0xbf]) : null;
		const bodyBytes = beforeRaw.subarray(bom ? 3 : 0);
		const body = bodyBytes.toString("utf8");
		if (!Buffer.from(body, "utf8").equals(bodyBytes)) return fail(`${rel} is not valid UTF-8: not edited.`);
		const eol = /[\r\n]/.test(body) ? detectEol(body) : /[\r\n]/.test(replacement) ? detectEol(replacement) : "\n";
		const oldText = withEol(old, eol);
		let at = body.indexOf(oldText);
		if (at < 0) return fail(`\`edit.old\` was not found in ${rel}.`);
		const next = body.indexOf(oldText, at + 1);
		if (next >= 0) return fail(`\`edit.old\` appears more than once in ${rel}: include more context.`);
		const newBody = `${body.slice(0, at)}${withEol(replacement, eol)}${body.slice(at + oldText.length)}`;
		textBefore = body.slice(0, at);
		afterRaw = Buffer.concat([...(bom ? [bom] : []), Buffer.from(newBody, "utf8")]);
		options.beforeEditWrite?.(target);
		// Durable start before the last check, so no slow write sits between the check and the rename.
		const refusal = beforeEffect?.({ file: rel, before: hashTaskContent(beforeRaw), after: hashTaskContent(afterRaw) });
		if (refusal !== null && refusal !== undefined) return fail(refusal);
		const nowRead = safeReadAt(options.workingDir, target);
		if (!nowRead.ok) return fail(`${rel} changed while it was being edited: not written.`);
		if (!nowRead.buffer.equals(beforeRaw)) return fail(`${rel} changed while it was being edited: read it again and repeat the edit.`);
	}

	try {
		atomicWrite(target, afterRaw, options.beforeRename);
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		const warning = basename(rel).toLowerCase() === "package.json" ? "\nNote: package.json changed; /pruebas approvals of its scripts may need approving again." : "";
		if (targetMatches(options.workingDir, target, beforeRaw) === true) return fail(`Could not write ${rel}: ${reason}`, "failed");
		if (targetMatches(options.workingDir, target, afterRaw) === true) {
			// The write threw after replacing the file: the edit did happen and undo must know it.
			state.history.push({ target, rel, before: beforeRaw, after: afterRaw });
			recordDirect(options, { direct: "edit", ok: true, file: rel, ...(state.dirty.get(rel) ? { dirty: true } : {}) });
			return okay(`${editedLine(rel, textBefore, old, replacement)}${warning}`);
		}
		return fail(`Could not write ${rel}: ${reason}. The file could not be read or is neither as before nor as expected: read ${rel} before continuing.`, "uncertain");
	}
	state.history.push({ target, rel, before: beforeRaw, after: afterRaw });
	recordDirect(options, { direct: "edit", ok: true, file: rel, ...(state.dirty.get(rel) ? { dirty: true } : {}) });
	const warning = basename(rel).toLowerCase() === "package.json" ? "\nNote: package.json changed; /pruebas approvals of its scripts may need approving again." : "";
	return okay(`${editedLine(rel, textBefore, old, replacement)}${warning}`);
}

function directUndo(options: PodaDirectOptions, beforeEffect?: ManosBeforeEffect): ManosReply {
	const state = stateOf(options);
	const last = state.history[state.history.length - 1];
	if (!last) return fail("There is no direct edit of this turn to undo.");
	if (testInProgress(options)) return fail(NO_TEST);
	if (writerBusy(options)) return fail(NO_AGENT);
	const target = containedPath(options.workingDir, last.rel);
	if (!target) return fail(`${last.rel} is no longer inside the project: not undone.`);
	const forbidden = forbiddenReason(options.workingDir, target);
	if (forbidden) return fail(`Cannot undo ${last.rel}: ${forbidden} paths are not allowed.`);
	if (!existsSync(target)) return fail(`Cannot undo ${last.rel}: it is no longer there.`);
	const currentRead = safeReadAt(options.workingDir, target);
	if (!currentRead.ok) return fail(`Cannot undo ${last.rel}: it could not be read.`);
	const current = currentRead.buffer;
	if (!current.equals(last.after)) return fail(`Cannot undo ${last.rel}: it changed after the direct edit.`);
	const refusal = beforeEffect?.({
		file: last.rel,
		before: hashTaskContent(current),
		after: hashTaskContent(last.before),
	});
	if (refusal !== null && refusal !== undefined) return fail(refusal);
	// Recording the start may wait for the lock of the task log: whoever wrote meanwhile is not overwritten.
	if (targetMatches(options.workingDir, target, current) !== true) return fail(`Cannot undo ${last.rel}: it changed after the direct edit.`);
	try {
		if (last.before === null) unlinkSync(target);
		else atomicWrite(target, last.before, options.beforeRename);
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		if (targetMatches(options.workingDir, target, current) === true) return fail(`Could not undo ${last.rel}: ${reason}`, "failed");
		if (targetMatches(options.workingDir, target, last.before) === true) {
			// The unlink or write threw after changing the file: the undo did happen.
			state.history.pop();
			recordDirect(options, { direct: "undo", ok: true, file: last.rel });
			return okay(`undid the direct edit of ${last.rel}${last.before === null ? " (file removed)" : ""}`);
		}
		return fail(`Could not undo ${last.rel}: ${reason}. The file could not be read or is neither as before nor as expected: read ${last.rel} before continuing.`, "uncertain");
	}
	state.history.pop();
	recordDirect(options, { direct: "undo", ok: true, file: last.rel });
	return okay(`undid the direct edit of ${last.rel}${last.before === null ? " (file removed)" : ""}`);
}

/** Test files of the project named in a call, as the script gets them, or why they are not taken. No option nor anything a shell reads gets through. */
function testFiles(workingDir: string, given: unknown): { readonly files: readonly string[] } | { readonly error: string } {
	if (isEmpty(given)) return { files: [] };
	if (!Array.isArray(given) || given.length > MAX_TEST_FILES || given.some((file) => typeof file !== "string")) return { error: `\`files\` of \`test\` must be up to ${MAX_TEST_FILES} test files of the project.` };
	const files: string[] = [];
	for (const file of given as string[]) {
		// Written with either slash, also where a backslash separates nothing.
		const rel = file.trim().replaceAll("\\", "/");
		const target = containedPath(workingDir, rel);
		if (!target || safeInspectAt(workingDir, target).status !== "file") return { error: `There is no file ${file} in the project.` };
		if (!/test|spec/i.test(rel)) return { error: `${file} is not a test file.` };
		if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(rel)) return { error: `${file} cannot be passed to the script: send it a path relative to the project, without spaces or symbols.` };
		files.push(rel);
	}
	return { files };
}

function testCommand(workingDir: string, name: string, files: readonly string[]): { readonly command: string; readonly args: string[] } | { readonly error: string } {
	const has = (file: string): boolean => existsSync(join(workingDir, file));
	const manager = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
	const args = ["run", name, ...(files.length > 0 && manager === "npm" ? ["--"] : []), ...files];
	if (manager === "npm") {
		const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
		if (existsSync(npmCli)) return { command: process.execPath, args: [npmCli, ...args] };
	}
	try {
		const resolved = unwrapCmdExecutable(manager, args);
		return { command: resolved.command, args: resolved.args };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

function pickOutput(text: string, failed: boolean): string {
	const clean = redactSecretsInText(text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""));
	const all = clean.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line !== "");
	if (!failed) return all.slice(-40).join("\n");
	// A test that passed is not what failed, whatever its name says. Keep the lines after a failure too: the diff lives there.
	const keep = new Set<number>();
	for (let i = 0; i < all.length; i++) {
		const line = all[i]!;
		if (/^\s*(?:✔|ok \d)/.test(line)) continue;
		if (!/(?:error|fail|exception|assert|expected|received|not ok|timed? ?out|✗|✖)/i.test(line)) continue;
		keep.add(i);
		for (let j = i + 1; j < all.length && j <= i + 10; j++) {
			const next = all[j]!;
			if (/^\s*(?:✔|ok \d)/.test(next) || /^\s*ℹ (?:tests|pass|fail|suites|cancelled|skipped|todo|duration_ms)/.test(next)) break;
			keep.add(j);
		}
	}
	const failures = [...keep].sort((a, b) => a - b).map((index) => all[index]!);
	const chosen = (failures.length > 0 ? failures : all).slice(-40);
	return chosen.join("\n");
}

interface TestMarker {
	readonly type?: string;
	readonly phase?: string;
	readonly reason?: string;
	readonly lastFinished?: string | null;
	readonly lastFinishedFile?: string | null;
	readonly unfinished?: readonly string[];
	readonly counts?: { readonly pass?: number; readonly fail?: number; readonly skipped?: number };
	readonly failed?: readonly { readonly name?: string; readonly error?: string }[];
}
const TEST_PHASES = new Set(["compilación", "pruebas", "cierre"]);
function testMarkersOf(text: string): TestMarker[] {
	const markers: TestMarker[] = [];
	for (const line of text.split(/\r?\n/)) {
		const at = line.indexOf("[poda-test] ");
		if (at < 0) continue;
		try {
			const parsed = JSON.parse(line.slice(at + "[poda-test] ".length)) as unknown;
			if (isRecord(parsed)) markers.push(parsed as TestMarker);
		} catch {
			// A cut marker is not a marker.
		}
	}
	return markers;
}
const lastMarker = (markers: readonly TestMarker[], test: (marker: TestMarker) => boolean): TestMarker | null => {
	for (let i = markers.length - 1; i >= 0; i--) if (test(markers[i]!)) return markers[i]!;
	return null;
};
/** Last test line of the usual reporters, for a run killed before its own summary. */
function lastTestLine(text: string): string | null {
	let last: string | null = null;
	for (const line of text.split(/\r?\n/)) {
		const match = /^\s*(?:✔|✖|﹣|ok \d+ -|not ok \d+ -)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?\s*$/.exec(line);
		if (match) last = match[1]!.replace(/\s+#\s.*$/, "").trim();
	}
	return last;
}
/** `node --test` summary when the script does not use PODA's launcher markers. */
function summaryPassCount(text: string): number | null {
	let tests: number | null = null;
	let pass: number | null = null;
	for (const line of text.split(/\r?\n/)) {
		const match = /^\s*(?:ℹ|#)\s+(tests|pass)\s+(\d+)\s*$/.exec(line);
		if (!match) continue;
		if (match[1] === "tests") tests = Number(match[2]);
		else pass = Number(match[2]);
	}
	return pass ?? tests;
}
const CODE_FILE_PATH_RE = /\.(?:[cm]?[jt]sx?|py|pyw|go|rs|java|kts?|scala|cs|c|h|cc|cpp|cxx|hpp|hh|sh|bash|zsh|ps1|psm1|bat|cmd|rb|php|swift|dart|lua|r|sql|vue|svelte|astro|groovy|pl|ex|exs|erl|clj|fs|fsx|vb|asm|s|sol|zig|nim|d|m|mm)$/i;
const looksLikeCodeFile = (name: string): boolean => {
	const clean = name.replace(/\\\\/g, "\\").replace(/\\/g, "/").trim();
	return !/\s/.test(clean) && CODE_FILE_PATH_RE.test(clean);
};

/** Effective folders that a script enters with `cd <folder>` before running its command. */
function scriptFolders(script: string, workingDir: string): string[] {
	const folders: string[] = [];
	const queue: string[] = [resolve(workingDir)];
	for (const match of script.matchAll(/(?:^|[;&|]\s*|\n\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
		const target = (match[1] ?? match[2] ?? match[3] ?? "").trim();
		if (!target || target === "-" || /\$/.test(target)) continue;
		const next = resolve(queue.at(-1) ?? workingDir, target);
		folders.push(next);
		queue.push(next);
	}
	return folders;
}

/**
 * Node reports a file without tests as one passed test whose name is the path of the file. It is known by that file being there
 * and being one that Node runs, whatever its name; the ending only serves for a script that runs in another folder.
 */
function onlyFilePasses(text: string, workingDir: string, context: { readonly script?: string; readonly files?: readonly string[] } = {}): boolean {
	const dirs = [resolve(workingDir), ...scriptFolders(context.script ?? "", workingDir)];
	const passed = (context.files ?? []).map((file) => file.replace(/\\/g, "/"));
	const ranFile = (name: string): boolean => {
		// TAP writes each backslash twice.
		const path = name.replace(/\\\\/g, "\\");
		// With spaces it may be what a test says of itself, "accepts x.test.ts": then the file has to be there.
		if (!/\s/.test(path) && /\.test\.[cm]?[jt]s$/i.test(path)) return true;
		if (!/(?:\.[cm]?[jt]sx?|(?:^|[\\/])[^.\\/]+)$/i.test(path)) return false;
		const normalized = path.replace(/\\/g, "/");
		const candidates: string[] = [];
		if (isAbsolute(path)) candidates.push(path);
		else {
			for (const dir of dirs) candidates.push(resolve(dir, path));
			for (const file of passed) {
				if (file === normalized || file.endsWith(`/${normalized}`) || normalized.endsWith(`/${file}`)) candidates.push(resolve(workingDir, file));
			}
		}
		for (const candidate of new Set(candidates)) {
			const rel = relative(resolve(workingDir), candidate).replace(/\\/g, "/");
			if (!rel || rel.startsWith("../") || isAbsolute(rel)) continue;
			if (safeInspectEntrySync(workingDir, rel, isSensitivePath).status === "file") return true;
		}
		return false;
	};
	const names = [...text.matchAll(/^\s*(?:✔|ok \d+\s*-)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?\s*$/gm)]
		.map((match) => match[1]!.replace(/\s+#\s.*$/, "").trim())
		.filter(Boolean);
	if (names.length === 0) return false;
	if (names.every(ranFile)) return true;
	// Where the script ran cannot be known: a list made only of code file paths is the synthetic pass of a file with no tests.
	return names.every((name) => ranFile(name) || looksLikeCodeFile(name));
}

async function runApprovedTest(input: Record<string, unknown>, options: PodaDirectOptions, signal?: AbortSignal, beforeEffect?: ManosBeforeEffect): Promise<ManosReply> {
	const extra = Object.keys(input).filter((key) => key !== "action" && key !== "run" && key !== "files" && !isEmpty(input[key]));
	if (extra.length > 0) return fail(`\`test\` takes only \`run\` and \`files\`: ${extra.join(", ")} not expected.`);
	const name = typeof input.run === "string" ? input.run.trim() : "";
	if (!name) return fail("`test` needs `run`: the name of a user-approved script of package.json.");
	if (name.length > 200 || name.startsWith("-") || /[\x00-\x1f\x7f]/.test(name)) return fail("`run` must be a script name.");
	let scripts: readonly PackageScript[];
	try {
		scripts = readPackageScripts(options.workingDir);
	} catch {
		return fail("Could not read package.json in the project: no approved script can run.");
	}
	const script = scripts.find((entry) => entry.name === name);
	if (!script) return fail(`There is no script "${name}" in package.json.`);
	const approved = approvedTestNames(options.workingDir)[name];
	const fingerprint = fingerprintOfName(scripts, name);
	if (fingerprint === null || (approved !== fingerprint && !isFactoryScript(options.workingDir, name, scripts))) {
		return fail(approved ? `Script "${name}" changed since it was approved: the user must approve it again with /pruebas in PODA.` : `Script "${name}" is not approved: only checks committed in git run by themselves; the user can approve it with /pruebas in PODA.`);
	}
	if (testInProgress(options)) return fail(NO_TEST);
	if (writerBusy(options)) return fail(NO_AGENT);
	const only = testFiles(options.workingDir, input.files);
	if ("error" in only) return fail(only.error);
	const resolved = testCommand(options.workingDir, name, only.files);
	if ("error" in resolved) return fail(`Could not run script "${name}": ${resolved.error}`);
	const refusal = beforeEffect?.(null);
	if (refusal !== null && refusal !== undefined) return fail(refusal);

	const runId = `IDU-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-poda-test-${randomBytes(4).toString("hex")}`;
	const prepared = prepareRunTmp(runId);
	if (!prepared.dir) return fail(`Could not prepare the temporary folder for "${name}": ${prepared.error ?? "unknown error"}`);
	const timeoutMs = Math.max(1, options.testTimeoutMs ?? MANOS_TEST_TIMEOUT_MS);
	const startedAt = Date.now();
	let stdout = "";
	let stderr = "";
	let markerText = "";
	const cleanEnv: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		const upper = key.toUpperCase();
		if (upper.startsWith("PODA_")) continue;
		// A test launched by `node --test` is its own run, not a nested test of the caller.
		if (upper === "NODE_TEST_CONTEXT") continue;
		// The runner's own limit may be lowered by a test, and it needs to know which folder of PATH is the engram shim to take it
		// out before the tests see it; the rest of IDU_* belongs to the agent.
		if (upper.startsWith("IDU_") && upper !== "IDU_HOME" && upper !== "IDU_TEST_RUN_LIMIT_MS" && upper !== "IDU_ENGRAM_SHIM_DIR") continue;
		cleanEnv[key] = value;
	}
	const childEnv = buildWorkerSpawnEnv({ harness: "poda-test", args: [], env: {} }, cleanEnv, undefined, undefined, prepared.dir);
	const testing = testingState(options);
	testing.count += 1;
	let released = false;
	const releaseTesting = (): void => {
		if (released) return;
		released = true;
		testing.count = Math.max(0, testing.count - 1);
	};
	const stopState = { child: null as ChildProcess | null, closed: false, confirmed: true };
	const stopTree = options.stopTree ?? killChildTreeAsync;
	let retryTimer: NodeJS.Timeout | null = null;
	let watching = false;
	const checkRelease = (): void => {
		if (released) return;
		if (stopState.closed && stopState.confirmed) {
			releaseTesting();
			cleanupRunTmp(runId);
			if (retryTimer) {
				clearTimeout(retryTimer);
				retryTimer = null;
			}
		}
	};
	const scheduleRetry = (): void => {
		if (released || retryTimer) return;
		retryTimer = setTimeout(() => {
			retryTimer = null;
			if (released) return;
			checkRelease();
			if (released) return;
			const current = stopState.child;
			if (!current) {
				scheduleRetry();
				return;
			}
			void Promise.resolve(stopTree(current)).then((reached) => {
				if (reached) stopState.confirmed = true;
				checkRelease();
				if (!released) scheduleRetry();
			}, () => {
				if (!released) scheduleRetry();
			});
		}, 1_000);
		retryTimer.unref?.();
	};
	type TestOutcome = { code: number | null; timedOut: boolean; aborted: boolean; error?: string; treeStopped: boolean; startFailed: boolean };
	let outcome: TestOutcome | null = null;
	try {
		outcome = await new Promise<TestOutcome>((done) => {
			let settled = false;
			let timedOut = false;
			let aborted = false;
			let startFailed = false;
			let fallback: NodeJS.Timeout | null = null;
			let retry: NodeJS.Timeout | null = null;
			let treeStopped = true;
			let killCheck: Promise<boolean> | null = null;
			let exit: { readonly code: number | null } | null = null;
			let drain: NodeJS.Timeout | null = null;
			const finish = (result: { code: number | null; error?: string }): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (drain) clearTimeout(drain);
				if (fallback) clearTimeout(fallback);
				if (retry) clearTimeout(retry);
				signal?.removeEventListener("abort", onAbort);
				done({ ...result, timedOut, aborted, treeStopped, startFailed });
			};
			const child = (() => {
				try {
					return spawn(resolved.command, resolved.args, {
						cwd: options.workingDir,
						env: childEnv,
						stdio: ["ignore", "pipe", "pipe"],
						windowsHide: true,
						detached: process.platform !== "win32",
					});
				} catch (err) {
					startFailed = true;
					done({ code: null, timedOut: false, aborted: false, error: err instanceof Error ? err.message : String(err), treeStopped: true, startFailed });
					return null;
				}
			})();
			if (!child) return;
			stopState.child = child;
			const append = (which: "out" | "err", chunk: Buffer | string): void => {
				const text = String(chunk);
				if (which === "out") stdout = (stdout + text).slice(-MAX_CAPTURE);
				else stderr = (stderr + text).slice(-MAX_CAPTURE);
				// Markers are tiny and may fall out of the tail of a long output; keep them apart.
				for (const match of text.matchAll(/\[poda-test\] \{[^\r\n]*\}/g)) markerText = (markerText + match[0] + "\n").slice(-20_000);
			};
			// All that was seen of the test is gone and its output is still open: something that it started, and that nobody saw, holds the
			// other end. That is no confirmed stop. It is not waited for either: it stays open, and when it closes nothing is left.
			const letGo = (): void => {
				for (const output of [child.stdout, child.stderr]) (output as { unref?: () => void } | null)?.unref?.();
				child.unref();
			};
			const leaveOpen = (): void => {
				treeStopped = false;
				letGo();
				finish({ code: exit?.code ?? null, error: "something that it started still holds its output" });
			};
			const stopIsOver = (): void => {
				if (settled || drain || !killCheck || !treeStopped || !exit) return;
				drain = setTimeout(leaveOpen, STOPPED_OUTPUT_MS);
			};
			const kill = (): void => {
				treeStopped = false;
				stopState.confirmed = false;
				killCheck = Promise.resolve(stopTree(child)).catch(() => false);
				void killCheck.then((reached) => {
					if (reached) {
						treeStopped = true;
						stopState.confirmed = true;
						stopIsOver();
					}
				});
				retry = setTimeout(() => {
					if (settled) return;
					// Once the child is gone there is no tree to find any more: a first try that was not confirmed stays so.
					void killCheck!.then((first) => (first || child.exitCode !== null || child.signalCode !== null ? first : stopTree(child))).then((reached) => {
						if (reached) {
							treeStopped = true;
							stopState.confirmed = true;
							stopIsOver();
						}
					}).catch(() => false);
				}, 3_000);
				retry.unref?.();
				// The stop has a deadline of its own, longer than this on a machine at full load: until it answers nothing is known, and
				// saying that it was not confirmed would be to answer for it.
				fallback = setTimeout(() => {
					void killCheck!.then(() => {
						if (settled) return;
						fallback = setTimeout(giveUp, STOPPED_OUTPUT_MS);
						fallback.unref?.();
					});
				}, 8_000);
				fallback.unref?.();
			};
			const giveUp = (): void => {
				if (treeStopped && exit) return leaveOpen();
				// Its output is not closed from here: Node would then say that nobody holds it, which is what tells that something is left.
				letGo();
				treeStopped = false;
				finish({ code: null, error: "process tree did not close after being stopped" });
			};
			// One stop is enough: what asked for it first is what ended the test.
			const onAbort = (): void => {
				if (killCheck) return;
				aborted = true;
				kill();
			};
			const timer = setTimeout(() => {
				if (killCheck) return;
				timedOut = true;
				kill();
			}, timeoutMs);
			timer.unref?.();
			child.stdout?.on("data", (chunk: Buffer) => append("out", chunk));
			child.stderr?.on("data", (chunk: Buffer) => append("err", chunk));
			// Its output may outlive this call: an error in it with nobody listening would end PODA.
			for (const output of [child.stdout, child.stderr]) output?.on("error", () => undefined);
			child.on("error", (err) => {
				// Once it has started, this says that an order to end it failed: neither that it did not start nor that it is over.
				if (child.pid !== undefined) return;
				// Nothing was started, so nothing is left, also when it was cancelled at that very moment; and `close` never comes.
				startFailed = true;
				treeStopped = true;
				stopState.confirmed = stopState.closed = true;
				finish({ code: null, error: err.message });
			});
			child.once("exit", (code) => {
				exit = { code };
				stopIsOver();
			});
			child.once("close", (code) => {
				stopState.closed = true;
				if (watching) checkRelease();
				if (killCheck && !treeStopped) {
					void killCheck.then((reached) => {
						if (reached) {
							treeStopped = true;
							stopState.confirmed = true;
						}
						finish(reached ? { code } : { code, error: "process tree did not close after being stopped" });
					});
				} else finish({ code });
			});
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	} catch (err) {
		releaseTesting();
		throw err;
	} finally {
		if (outcome) {
			if (outcome.treeStopped) releaseTesting();
			else {
				watching = true;
				checkRelease();
				if (!released) scheduleRetry();
			}
		}
	}
	const result = outcome!;
	if (result.treeStopped) cleanupRunTmp(runId);
	const durationMs = Date.now() - startedAt;
	const passed = !result.timedOut && !result.aborted && !result.error && result.code === 0;
	const replyOutcome: ManosOutcome = result.startFailed
		? "rejected"
		: !result.treeStopped
			? "uncertain"
			: result.timedOut
				? "failed"
				: result.aborted
					? "cancelled"
					: result.error || result.code !== 0
						? "failed"
						: "done";
	const combined = `${stdout}${stderr}`;
	const markers = testMarkersOf(`${markerText}\n${combined}`);
	const cut = lastMarker(markers, (marker) => marker.type === "cut");
	const resultMarker = lastMarker(markers, (marker) => marker.type === "result");
	const launcherError = lastMarker(markers, (marker) => marker.type === "launcher-error");
	const phaseMarker = lastMarker(markers, (marker) => marker.type === "phase" && TEST_PHASES.has(String(marker.phase)));
	const testPhaseSeen = Boolean(
		markers.some((marker) => ["start", "phase", "result", "cut"].includes(String(marker.type))) || /^\s*(?:✔|✖|ℹ tests \d+)/m.test(combined),
	);
	const timedOutTest = /test timed out after|timed out after \d+\s*ms|Error: test timed out/i.test(combined) || markers.some((marker) => marker.failed?.some((one) => /timed out after/i.test(one.error ?? "")));
	const assertionSeen = /AssertionError|ERR_ASSERTION|not ok \d+|^\s*✖|ℹ fail [1-9]|failing tests:/m.test(combined) || Boolean((cut ?? resultMarker)?.failed?.length);
	const compileSignature = /error TS\d+:|Cannot find (?:module|file)|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|No compiled tests|No such test|No \*\.test\.js|no such file or directory|ENOENT|is not recognized as an internal or external command|command not found/i.test(combined);
	/** Every test was left out: the run did not fail, and it proves nothing either. */
	const passCount = resultMarker?.counts ? (resultMarker.counts.pass ?? 0) : summaryPassCount(combined);
	const nothingRan = passed && ((passCount !== null && passCount <= 0) || (resultMarker?.counts === undefined && onlyFilePasses(combined, options.workingDir, { script: script.script, files: only.files })));
	const accepted = passed && !nothingRan;
	let category: string;
	if (accepted) category = "correcto";
	else if (result.aborted) category = "cancelado por el usuario";
	else if (result.timedOut) category = "plazo propio de Manos";
	else if (cut) category = "corte del lanzador por plazo";
	else if (timedOutTest) category = "plazo de una prueba (--test-timeout)";
	else if (result.startFailed || launcherError || compileSignature || (result.code !== 0 && !testPhaseSeen && combined.trim() === "")) category = "fallo del lanzador";
	else if (assertionSeen) category = "fallo de aserción";
	else category = "salida con error";
	const status = accepted ? "passed" : result.aborted ? "cancelled" : result.timedOut || category === "plazo de una prueba (--test-timeout)" ? "timed out" : "failed";
	const markerPhase = phaseMarker?.phase && TEST_PHASES.has(phaseMarker.phase) ? phaseMarker.phase : null;
	const cutPhase = cut?.phase && TEST_PHASES.has(cut.phase) ? cut.phase : null;
	const phase = accepted
		? markerPhase ?? "cierre"
		: category === "corte del lanzador por plazo"
			? cutPhase ?? markerPhase ?? "pruebas"
			: category === "fallo del lanzador"
				? compileSignature && !testPhaseSeen
					? "compilación"
					: markerPhase ?? (testPhaseSeen ? "pruebas" : "compilación")
				: category === "fallo de aserción" || category === "plazo de una prueba (--test-timeout)"
					? "pruebas"
					: markerPhase ?? "pruebas";
	const sourceMarker = cut ?? resultMarker;
	const lastFinished = sourceMarker?.lastFinished ?? lastTestLine(combined);
	const unfinished = sourceMarker?.unfinished ?? [];
	const seconds = (durationMs / 1000).toFixed(2);
	const detail = result.error ? ` · ${result.error}` : result.code !== null ? ` · exit ${result.code}` : "";
	const stopNote = result.timedOut
		? ` · limit ${Math.round(timeoutMs / 1000)} s${result.treeStopped ? ", killed" : ", stop not confirmed; it may still be running"}`
		: !result.treeStopped
			? " · stop not confirmed; it may still be running"
			: detail;
	const header = redactSecretsInText(
		`test ${name}${only.files.length ? ` (only ${only.files.join(", ")})` : ""}: ${status} · categoría: ${category} · ${seconds} s (${durationMs} ms) · fase: ${phase}` +
			`${lastFinished ? ` · última prueba terminada: ${lastFinished}` : ""}${unfinished.length ? ` · archivos sin terminar: ${unfinished.join(", ")}` : ""}${nothingRan ? " · ninguna prueba llegó a ejecutarse: no prueba nada" : ""}${stopNote}`,
	);
	// `node --test` prints the assertion at the end; if the run was cut, the marker still has it.
	const markerFailures = markers.flatMap((marker) => marker.failed ?? []).filter((one) => one.error);
	const preserved = markerFailures
		.filter((one) => {
			const first = String(one.error).trim().split(/\r?\n/)[0] ?? "";
			return first === "" || !combined.includes(first);
		})
		.map((one) => `✖ ${one.name ?? "prueba"}\n${String(one.error).split(/\r?\n/).slice(0, 12).map((line) => `  ${line}`).join("\n")}`);
	const output = pickOutput(`${combined}${preserved.length ? `\n${preserved.join("\n")}` : ""}`, !accepted);
	const full = output ? `${header}\n${output}` : header;
	const text = full.length > MANOS_TEST_MAX_CHARS ? full.slice(0, MANOS_TEST_MAX_CHARS) : full;
	const outcomeSaid: ManosOutcome = nothingRan ? "failed" : replyOutcome;
	// One that was cancelled, or whose end is not known, neither passed nor failed.
	const ended = outcomeSaid === "done" || outcomeSaid === "failed";
	recordDirect(options, { direct: "test", ...(ended ? { ok: accepted } : {}), testName: name, durationMs });
	return { text, isError: !accepted, outcome: outcomeSaid };
}

export async function runManosAction(
	action: string,
	input: Record<string, unknown>,
	options: PodaDirectOptions,
	signal?: AbortSignal,
	beforeEffect?: ManosBeforeEffect,
): Promise<ManosReply> {
	if (!manosEnabled(options)) return fail(NO_PERMISSION);
	if (action === "edit") return directEdit(input, options, beforeEffect);
	if (action === "undo") {
		const extra = Object.keys(input).filter((key) => key !== "action" && !isEmpty(input[key]));
		if (extra.length > 0) return fail(`\`undo\` takes nothing else: ${extra.join(", ")} not expected.`);
		return directUndo(options, beforeEffect);
	}
	if (action === "test") return runApprovedTest(input, options, signal, beforeEffect);
	return fail("`action` must be edit, undo or test.");
}
