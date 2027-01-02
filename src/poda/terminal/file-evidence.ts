/**
 * PODA terminal — asynchronous, content-based file observation evidence (#872).
 *
 * Replaces git-status-only snapshots with PODA's own non-blocking inventory:
 *   - Walks the project with `opendir` + `lstat({ bigint: true })` under bounded concurrency.
 *   - Never follows symlinks or Windows junctions (stores their readlink target hash as content).
 *   - Never opens FIFOs, sockets, devices, cloud-dehydrated placeholders, or sensitive files.
 *   - Hashes full file contents with chunked SHA-256 (no 1 MB or 64 MB truncation) from an open
 *     descriptor with `fstat` before and after; one retry on mid-read change, then `no_evidence`.
 *   - Separates code/all files (a), gitignored generated/dependency trees (b), `.git` HEAD/branches
 *     and protected files (c), and sensitive files checked only by opaque HMAC + metadata (d).
 *   - Exhausting any budget is always `no_evidence`, never `unchanged`.
 */
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { existsSync, lstatSync, mkdirSync, opendirSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, opendir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative as relativePath, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { getIduHome } from "../../config-defaults.js";
import { safeGitEnv } from "../../git-safe.js";
import { fileKey } from "./file-key.js";
import { inodeKey, isSensitivePath, isSpecialStat, safeHashProjectFile, safeInspectEntrySync, safeReadProjectFileSync, SENSITIVE_DIR_NAMES } from "./safe-read.js";

/** Four explicit evidence states, per file and per execution. */
export type FileEvidenceState =
	/** Changed and confirmed as the agent's own edit via structured CLI edit tool with path. */
	| "changed_attributed"
	/** Changed (observed on disk; without structured CLI path attribution). */
	| "changed_observed"
	/** Both snapshots are complete and identical in scope. */
	| "unchanged"
	/** Incomplete observation, budget exhausted, error, or unstable read. Never treated as unchanged. */
	| "no_evidence";

export type AttributionBasis = "structured_edit" | "exclusive_no_other" | "unattributed";

export type FileEvidenceReason =
	| "time"
	| "bytes"
	| "entries"
	| "permission"
	| "changed_while_reading"
	| "git_failed"
	| "git_timeout"
	| "cloud_dehydrated"
	| "submodule_incomplete"
	| "special_file"
	| "unconfirmed_stop"
	| "read_error";

export interface FileEvidenceLimits {
	readonly maxMs?: number;
	readonly maxBytes?: number;
	readonly maxEntries?: number;
	readonly maxGeneratedEntries?: number;
	readonly maxGeneratedMs?: number;
	readonly concurrency?: number;
	readonly hashConcurrency?: number;
	readonly gitTimeoutMs?: number;
}

/** Default production budgets (calibrated by scripts/poda-bench/file-evidence-bench.mjs on Windows). */
export const DEFAULT_EVIDENCE_LIMITS: Required<FileEvidenceLimits> = Object.freeze({
	maxMs: 15_000,
	maxBytes: 256 * 1024 * 1024,
	maxEntries: 50_000,
	maxGeneratedEntries: 15_000,
	maxGeneratedMs: 1_500,
	concurrency: 16,
	hashConcurrency: 8,
	gitTimeoutMs: 5_000,
});

const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_GIT_FILE_BYTES = 4 * 1024 * 1024;

/** Class (b) candidate directories: only excluded from content hashing when ignored by Git and containing no tracked files. */
const GENERATED_DIR_NAMES: ReadonlySet<string> = new Set([
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"target",
	".next",
	".turbo",
	".cache",
	"__pycache__",
	".pytest_cache",
	".venv",
	"venv",
	".nuxt",
	".output",
	".svelte-kit",
	".parcel-cache",
	".webpack",
	".gradle",
]);

/** Class (b) candidate generated files: only excluded from content hashing when ignored by Git. */
const GENERATED_FILE_RE = /\.(?:tsbuildinfo|pyc|pyo|class|o|obj|a|lib|pdb|ilk)$/i;

/** Class (h) "declared operative": fixed PODA list, only when Git ignores them and they contain no code, links or tracked files. */
export const OPERATIVE_DIRS: ReadonlySet<string> = new Set([".codegraph", ".idu/runtime"]);
export const OPERATIVE_LOG_RE = /\.log$/i;
const OPERATIVE_FORBIDDEN_EXT_RE = /\.(?:[cm]?[jt]sx?|py|pyw|go|rs|java|kt|kts|scala|cs|c|h|cc|cpp|cxx|hpp|hh|sh|bash|zsh|ps1|psm1|bat|cmd|rb|php|swift|dart|lua|r|sql|vue|svelte|astro|exe|dll|so|dylib|com|msi|scr|jar|class|wasm|bin|out)$/i;
/** `.idu` configuration that is protected like `.git/config` and never enters the operative class. */
const IDU_PROTECTED_PREFIXES = ["profiles", "config", "fleets", "hooks", "skills"] as const;

export interface OperativeEntry {
	readonly root: string;
	readonly isDir: boolean;
	readonly digest: string;
	readonly entries: number;
}

export interface FileEvidencePhases {
	gitMs: number;
	walkMs: number;
	openMs: number;
	readMs: number;
	hashMs: number;
	generatedMs: number;
}

export interface FileEvidenceMetrics {
	readonly ms: number;
	readonly opens: number;
	readonly lstats: number;
	readonly bytesRead: number;
	readonly entriesScanned: number;
	readonly generatedEntriesScanned: number;
	readonly gitCalls: number;
	readonly phases?: FileEvidencePhases;
}

export interface CodeEntry {
	readonly kind: "file" | "symlink";
	/** Full SHA-256 hash: `${size}:${sha256_64hex}` for files, `symlink:${sha256_64hex}` for symlinks/junctions. */
	readonly hash: string;
	readonly size: bigint;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
	readonly nlink: bigint;
	readonly hardLink?: boolean;
	readonly gitIgnored?: boolean;
}

export interface GeneratedEntry {
	readonly root: string;
	readonly isDir: boolean;
	readonly digest: string;
	readonly entries: number;
	readonly bounded: boolean;
}

export interface GitSnapshot {
	readonly isRepo: boolean;
	readonly isWorktree: boolean;
	readonly head: string | null;
	readonly headRef: string | null;
	readonly branches: ReadonlyMap<string, string>;
	/** Hashes of `.git/config`, `.git/config.worktree`, `.git/hooks/**`, `.git/info/attributes`. Never stores content. */
	readonly protectedHashes: ReadonlyMap<string, string>;
	readonly gitFailed?: boolean;
	readonly gitFailureReason?: "git_failed" | "git_timeout";
}

export interface UnreadableEntry {
	/** Omitted when the path is sensitive so its name never leaks. */
	readonly path?: string;
	readonly sensitive?: boolean;
	readonly reason: FileEvidenceReason;
	readonly detail: string;
}

export interface FileSnapshot {
	readonly complete: boolean;
	readonly reasons: readonly FileEvidenceReason[];
	readonly reasonDetails: readonly string[];
	readonly takenAtMs: number;
	readonly takenAtNs: bigint;
	readonly workingDir: string;
	readonly code: ReadonlyMap<string, CodeEntry>;
	readonly generated: ReadonlyMap<string, GeneratedEntry>;
	/** Class (h): declared operative paths outside treeDigest, always named in the result. */
	readonly operative: ReadonlyMap<string, OperativeEntry>;
	/** Opaque HMAC token -> metadata string. Never stores sensitive paths. */
	readonly sensitive: ReadonlyMap<string, string>;
	readonly git: GitSnapshot;
	/** Nested `.git` repositories / submodules (out of scope; digest tracked so any change blocks verification). */
	readonly nestedRepos: ReadonlyMap<string, string>;
	readonly unreadable: readonly UnreadableEntry[];
	readonly metrics: FileEvidenceMetrics;
	readonly treeDigest: string;
	/** SHA-256 of sorted class (a) code paths only: enables cheap zero-open detection of newly added or deleted files after an audit. */
	readonly pathsDigest: string;
}

export interface FileChangeEntry {
	readonly path: string;
	readonly kind: "added" | "modified" | "deleted" | "renamed";
	readonly renamedFrom?: string;
	readonly state: "changed_attributed" | "changed_observed";
	readonly attribution: AttributionBasis;
	readonly hashBefore?: string;
	readonly hashAfter?: string;
	readonly hardLink?: boolean;
	readonly gitIgnored?: boolean;
}

export interface CommitAnnotation {
	readonly from: string | null;
	readonly to: string | null;
	readonly branchFrom: string | null;
	readonly branchTo: string | null;
	readonly branchesChanged: readonly string[];
	readonly headMoved: boolean;
}

export interface FileEvidenceDiff {
	readonly state: FileEvidenceState;
	readonly complete: boolean;
	readonly reasons: readonly FileEvidenceReason[];
	readonly reasonDetails: readonly string[];
	readonly changes: readonly FileChangeEntry[];
	/** Sorted unique paths in class (a) that changed (including both ends of renames). */
	readonly changedPaths: readonly string[];
	readonly attributedPaths: readonly string[];
	readonly observedPaths: readonly string[];
	readonly unattributedCount: number;
	readonly exclusive: boolean;
	readonly renames: readonly { readonly from: string; readonly to: string; readonly hash: string }[];
	readonly hardLinks: readonly string[];
	/** Changed path -> full SHA-256 hash (or `"missing"` for deleted). Null-prototype-safe via `Object.fromEntries`. */
	readonly fileHashes: Readonly<Record<string, string>>;
	/** Gitignored generated roots that changed (e.g. `dist/`, `tsconfig.tsbuildinfo`). */
	readonly generatedChanged: readonly string[];
	/** Class (h): declared operative paths observed (always named, outside treeDigest). */
	readonly operative: readonly string[];
	/** Class (h): declared operative paths whose digest changed. */
	readonly operativeChanged: readonly string[];
	/** Count of sensitive files verified unchanged by metadata only. */
	readonly sensitiveCheckedByMetadata: number;
	/** Count of sensitive files added, deleted, or modified. Never names them. */
	readonly sensitiveChanged: number;
	/** Protected `.git` files that changed (`.git/config`, `.git/hooks/...`, `.git/info/attributes`, `.git/info/exclude`, `.git/core.excludesFile`). Never includes content. */
	readonly gitProtectedChanged: readonly string[];
	/** Nested `.git` repositories / submodules (out of scope) that changed, appeared, or disappeared. Blocks verification. */
	readonly nestedReposChanged: readonly string[];
	/** Nested `.git` repositories / submodules observed (out of scope). */
	readonly nestedRepos: readonly string[];
	readonly commits?: CommitAnnotation;
	readonly blocksVerification: boolean;
	readonly blockingReasons: readonly string[];
}

export interface GitRunResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr?: string;
	readonly timedOut: boolean;
	readonly error?: string;
}

export type GitAsyncRunner = (
	cwd: string,
	args: readonly string[],
	opts: { readonly timeoutMs: number; readonly stdin?: string; readonly env?: NodeJS.ProcessEnv },
) => Promise<GitRunResult>;

export interface CaptureOptions {
	readonly limits?: FileEvidenceLimits;
	/** Per-installation salt for opaque sensitive-file tokens. */
	readonly salt?: Buffer;
	/** Test seam or custom git runner. */
	readonly gitRunner?: GitAsyncRunner;
	/** Test seam or platform hook to flag cloud-dehydrated placeholder files before opening. */
	readonly isCloudPlaceholder?: (fullPath: string, stats: BigIntStats) => boolean;
	/** Test seam: runs after the directory walk and before hashing files. */
	readonly afterWalk?: () => void | Promise<void>;
	/** Test seam: runs just before hashing a file (after its folder was validated). */
	readonly beforeHash?: (relPath: string) => void | Promise<void>;
}

function realInside(root: string, target: string): boolean {
	const rel = relativePath(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

let cachedInstallSalt: Buffer | null = null;

/** Loads or generates a persistent per-installation random salt under `<IDU_HOME>/poda/evidence-salt` (mode 0600). */
export function loadInstallSalt(iduHome: string = getIduHome()): Buffer {
	if (cachedInstallSalt && iduHome === getIduHome()) return cachedInstallSalt;
	const saltPath = join(iduHome, "poda", "evidence-salt");
	try {
		if (existsSync(saltPath)) {
			// direct-read-exempt: IDU_HOME evidence salt, never a project file
			const raw = readFileSync(saltPath, "utf8").trim();
			if (/^[0-9a-f]{64}$/i.test(raw)) {
				const buf = Buffer.from(raw, "hex");
				if (iduHome === getIduHome()) cachedInstallSalt = buf;
				return buf;
			}
		}
		mkdirSync(dirname(saltPath), { recursive: true });
		const fresh = randomBytes(32);
		writeFileSync(saltPath, `${fresh.toString("hex")}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
		if (iduHome === getIduHome()) cachedInstallSalt = fresh;
		return fresh;
	} catch {
		try {
			if (existsSync(saltPath)) {
				// direct-read-exempt: IDU_HOME evidence salt, never a project file
				const raw = readFileSync(saltPath, "utf8").trim();
				if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, "hex");
			}
		} catch {
			// Fall back to ephemeral process salt.
		}
		const ephemeral = randomBytes(32);
		if (iduHome === getIduHome()) cachedInstallSalt = ephemeral;
		return ephemeral;
	}
}

function opaqueSensitiveToken(salt: Buffer, relPath: string): string {
	return createHmac("sha256", salt).update(fileKey(relPath)).digest("hex").slice(0, 32);
}

function metadataSignature(kind: string, stats: BigIntStats): string {
	return `${kind}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

/** Formats a full SHA-256 hash without any truncation, matching `hashTaskContent` / `hashTaskFiles`. */
export function formatFullContentHash(size: number | bigint, sha256Hex: string): string {
	return `${size}:${sha256Hex}`;
}

/**
 * Builds `safeGitEnv`-equivalent environment ONCE per snapshot and reads `core.excludesFile` in the
 * SAME git invocation (hypothesis d: one fewer git process per photo, no caching between photos).
 */
async function buildSafeGitEnvAsync(
	cwd: string,
	timeoutMs: number,
): Promise<{ readonly env: NodeJS.ProcessEnv; readonly excludesFile: string | null | undefined }> {
	const settings: Array<[string, string]> = [
		["core.fsmonitor", "false"],
		["core.hooksPath", "/dev/null"],
		["log.showSignature", "false"],
	];
	let excludesFile: string | null | undefined;
	try {
		const res = await new Promise<{ readonly status: number | null; readonly stdout: string }>((resolvePromise) => {
			let settled = false;
			const chunks: Buffer[] = [];
			const finish = (status: number | null): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolvePromise({ status, stdout: Buffer.concat(chunks).toString("utf8") });
			};
			let child;
			try {
				child = spawn(
					"git",
					[
						"config",
						"--includes",
						"--show-scope",
						"-z",
						"--get-regexp",
						"^(?:filter\\..*\\.(?:clean|smudge|process|required)|core\\.excludesfile)$",
					],
					{ cwd, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
				);
			} catch {
				finish(null);
				return;
			}
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Best effort.
				}
				finish(null);
			}, Math.max(1, Math.min(timeoutMs, 10_000)));
			timer.unref?.();
			child.stdout?.on("data", (c: Buffer) => chunks.push(c));
			child.on("error", () => finish(null));
			child.on("close", (code) => finish(code));
		});
		if ((res.status === 0 || res.status === 1) && res.stdout) {
			excludesFile = null;
			const fields = res.stdout.split("\0");
			for (let i = 0; i + 1 < fields.length; i += 2) {
				const scope = fields[i];
				const kv = fields[i + 1]!;
				const nl = kv.indexOf("\n");
				const key = (nl < 0 ? kv : kv.slice(0, nl)).toLowerCase();
				const value = nl < 0 ? "" : kv.slice(nl + 1);
				if (key === "core.excludesfile") {
					const trimmed = value.trim();
					if (trimmed) excludesFile = trimmed;
				} else if ((scope === "local" || scope === "worktree") && key.startsWith("filter.")) {
					settings.push([key, key.endsWith(".required") ? "false" : ""]);
				}
			}
		}
	} catch {
		// Fall back to safeGitEnv if needed.
		return { env: { ...safeGitEnv(cwd), GIT_TERMINAL_PROMPT: "0" }, excludesFile: undefined };
	}
	const first = Number(process.env.GIT_CONFIG_COUNT) || 0;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_OPTIONAL_LOCKS: "0",
		GIT_NO_LAZY_FETCH: "1",
		GIT_ALLOW_PROTOCOL: "none",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: String(first + settings.length),
	};
	settings.forEach(([key, value], i) => {
		env[`GIT_CONFIG_KEY_${first + i}`] = key;
		env[`GIT_CONFIG_VALUE_${first + i}`] = value;
	});
	return { env, excludesFile };
}

/** Async git runner with `safeGitEnv`, timeout, and zero blocking of the event loop. */
export async function defaultGitRunner(
	cwd: string,
	args: readonly string[],
	opts: { readonly timeoutMs: number; readonly stdin?: string; readonly env?: NodeJS.ProcessEnv },
): Promise<GitRunResult> {
	const timeoutMs = Math.max(1, opts.timeoutMs);
	let env: NodeJS.ProcessEnv;
	try {
		env = opts.env ?? { ...safeGitEnv(cwd), GIT_TERMINAL_PROMPT: "0" };
	} catch (err) {
		return { status: null, stdout: "", timedOut: false, error: err instanceof Error ? err.message : String(err) };
	}
	return await new Promise<GitRunResult>((resolvePromise) => {
		let settled = false;
		let timedOut = false;
		let stdoutBytes = 0;
		let stderrBytes = 0;
		const chunks: Buffer[] = [];
		const errChunks: Buffer[] = [];
		const finish = (result: GitRunResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise(result);
		};
		let child;
		try {
			child = spawn("git", ["-C", cwd, "-c", "core.quotepath=false", ...args], {
				env,
				stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (err) {
			finish({ status: null, stdout: "", stderr: "", timedOut: false, error: err instanceof Error ? err.message : String(err) });
			return;
		}
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// Best effort.
			}
			finish({ status: null, stdout: "", stderr: Buffer.concat(errChunks).toString("utf8"), timedOut: true, error: "ETIMEDOUT" });
		}, timeoutMs);
		timer.unref?.();

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBytes += chunk.length;
			if (stdoutBytes > GIT_MAX_BUFFER) {
				try {
					child.kill("SIGKILL");
				} catch {
					// Best effort.
				}
				finish({ status: null, stdout: "", stderr: Buffer.concat(errChunks).toString("utf8"), timedOut: false, error: "MAXBUFFER" });
				return;
			}
			chunks.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderrBytes >= 64 * 1024) return;
			const take = chunk.subarray(0, 64 * 1024 - stderrBytes);
			stderrBytes += take.length;
			errChunks.push(take);
		});
		child.on("error", (err) => {
			finish({ status: null, stdout: "", stderr: Buffer.concat(errChunks).toString("utf8"), timedOut, error: err.message });
		});
		child.on("close", (code) => {
			finish({ status: code, stdout: Buffer.concat(chunks).toString("utf8"), stderr: Buffer.concat(errChunks).toString("utf8"), timedOut });
		});
		if (opts.stdin !== undefined && child.stdin) {
			child.stdin.on("error", () => undefined);
			child.stdin.end(opts.stdin, "utf8");
		}
	});
}

function isSpecialFile(stats: BigIntStats): boolean {
	return stats.isFIFO() || stats.isSocket() || stats.isBlockDevice() || stats.isCharacterDevice();
}

function isDefaultCloudPlaceholder(fullPath: string, stats: BigIntStats): boolean {
	const base = fullPath.replace(/\\/g, "/").split("/").pop() ?? "";
	// macOS iCloud placeholder files
	if (/^\..+\.icloud$/i.test(base)) return true;
	// POSIX cloud mounts (iCloud / CloudStorage) with 0 allocated blocks for non-empty files
	if (process.platform !== "win32" && stats.size > 0n && stats.blocks === 0n) {
		if (/\/(?:CloudStorage|Mobile Documents|OneDrive)/i.test(fullPath)) return true;
	}
	return false;
}

/**
 * On Windows, detects offline/cloud placeholder files ONLY when the project sits inside a OneDrive root
 * (zero cost elsewhere). Never hydrates: only reads directory attributes. Reports whether detection
 * itself was complete, so a timeout/error never yields a "complete" photo with unknown cloud files.
 */
async function detectWindowsCloudPlaceholders(
	workingDir: string,
	deadline: number,
): Promise<{ readonly offline: ReadonlySet<string>; readonly inCloud: boolean; readonly complete: boolean }> {
	if (process.platform !== "win32") return { offline: new Set(), inCloud: false, complete: true };
	const normRoot = resolve(workingDir).toLowerCase();
	const cloudRoots = [process.env.OneDrive, process.env.OneDriveCommercial, process.env.OneDriveConsumer]
		.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
		.map((v) => resolve(v).toLowerCase());
	const inCloud = cloudRoots.some((root) => normRoot === root || normRoot.startsWith(`${root}\\`)) || /\\onedrive[^\\]*\\/i.test(normRoot);
	if (!inCloud) return { offline: new Set(), inCloud: false, complete: true };
	const left = deadline - Date.now();
	if (left <= 100) return { offline: new Set(), inCloud: true, complete: false };
	return await new Promise<{ readonly offline: ReadonlySet<string>; readonly inCloud: boolean; readonly complete: boolean }>((resolvePromise) => {
		const out = new Set<string>();
		let settled = false;
		let complete = true;
		const chunks: Buffer[] = [];
		const finish = (ok = true): void => {
			if (settled) return;
			settled = true;
			complete = ok;
			clearTimeout(timer);
			const text = Buffer.concat(chunks).toString("utf8");
			for (const line of text.split(/\r?\n/)) {
				const trimmed = line.trim();
				if (trimmed) out.add(trimmed.toLowerCase());
			}
			resolvePromise({ offline: out, inCloud: true, complete });
		};
		let child;
		try {
			// /a:o lists files with the Offline attribute without triggering hydration.
			child = spawn("cmd.exe", ["/d", "/c", "dir", "/a:o-d", "/s", "/b", workingDir], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			resolvePromise({ offline: out, inCloud: true, complete: false });
			return;
		}
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// Best effort.
			}
			finish(false);
		}, Math.min(left, 2_000));
		timer.unref?.();
		child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", () => finish(false));
		child.on("close", (code) => finish(code === 0 || code === 1));
	});
}

interface MutableBudget {
	readonly deadline: number;
	readonly limits: Required<FileEvidenceLimits>;
	opens: number;
	lstats: number;
	bytesRead: number;
	entriesScanned: number;
	generatedEntriesScanned: number;
	gitCalls: number;
	readonly phases: FileEvidencePhases;
	readonly reasons: Set<FileEvidenceReason>;
	readonly reasonDetails: Set<string>;
	readonly unreadable: UnreadableEntry[];
}

function addReason(budget: MutableBudget, reason: FileEvidenceReason, detail: string): void {
	budget.reasons.add(reason);
	budget.reasonDetails.add(detail);
}

function checkBudget(budget: MutableBudget): FileEvidenceReason | null {
	if (Date.now() >= budget.deadline) {
		addReason(budget, "time", `se agotó el tiempo (${budget.limits.maxMs} ms)`);
		return "time";
	}
	if (budget.bytesRead > budget.limits.maxBytes) {
		addReason(budget, "bytes", `se superó el límite de lectura (${Math.round(budget.limits.maxBytes / (1024 * 1024))} MB)`);
		return "bytes";
	}
	if (budget.entriesScanned > budget.limits.maxEntries) {
		addReason(budget, "entries", `se superó el límite de entradas (${budget.limits.maxEntries})`);
		return "entries";
	}
	return null;
}

async function runPool<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
	if (items.length === 0) return;
	const width = Math.max(1, Math.min(limit, items.length));
	let index = 0;
	const next = async (): Promise<void> => {
		while (index < items.length) {
			const current = index++;
			await worker(items[current]!);
		}
	};
	await Promise.all(Array.from({ length: width }, next));
}

/**
 * Hashes an entire regular file via the single safe reader (`safeHashProjectFile`), checking containment,
 * sensitive paths & inodes, regular file type, `lstat` vs `fstat` dev+ino identity, and post-read stability.
 * Never truncates at 1 MB or 64 MB.
 */
async function hashFileWithVerify(
	baseDir: string,
	relPath: string,
	lstatInfo: BigIntStats,
	budget: MutableBudget,
	opts: {
		readonly maxOverrideBytes?: number;
		readonly sensitiveInodes?: ReadonlySet<string>;
		readonly checkSensitive?: boolean;
		readonly skipContainment?: boolean;
	} = {},
): Promise<
	| { readonly ok: true; readonly hash: string; readonly stats: BigIntStats }
	| { readonly ok: false; readonly sensitive?: true; readonly reason: FileEvidenceReason; readonly detail: string }
> {
	const hit = checkBudget(budget);
	if (hit) return { ok: false, reason: hit, detail: `presupuesto agotado (${hit})` };

	const fileSize = Number(lstatInfo.size);
	const maxOverrideBytes = opts.maxOverrideBytes;
	if (maxOverrideBytes !== undefined && fileSize > maxOverrideBytes) {
		return { ok: false, reason: "bytes", detail: `archivo demasiado grande (${fileSize} bytes)` };
	}
	if (maxOverrideBytes === undefined && budget.bytesRead + fileSize > budget.limits.maxBytes) {
		addReason(budget, "bytes", `se superó el límite de lectura (${Math.round(budget.limits.maxBytes / (1024 * 1024))} MB)`);
		return { ok: false, reason: "bytes", detail: "límite de bytes superado" };
	}

	const res = await safeHashProjectFile(baseDir, relPath, {
		expectedLstat: lstatInfo,
		deadlineMs: budget.deadline,
		...(maxOverrideBytes !== undefined ? { maxBytes: maxOverrideBytes } : {}),
		isSensitive: opts.checkSensitive === false ? () => false : isSensitivePath,
		...(opts.skipContainment ? { skipContainment: true } : {}),
		...(opts.sensitiveInodes ? { sensitiveInodes: opts.sensitiveInodes } : {}),
		onOpen: () => {
			budget.opens += 1;
		},
		onChunkBytes: (n) => {
			budget.bytesRead += n;
			if (maxOverrideBytes === undefined && budget.bytesRead > budget.limits.maxBytes) {
				addReason(budget, "bytes", `se superó el límite de lectura (${Math.round(budget.limits.maxBytes / (1024 * 1024))} MB)`);
				return false;
			}
			return true;
		},
	});
	if (res.ok) {
		if (res.timings) {
			budget.phases.openMs += res.timings.openMs;
			budget.phases.readMs += res.timings.readMs;
			budget.phases.hashMs += res.timings.hashMs;
		}
		return { ok: true, hash: res.hash, stats: res.stats };
	}
	if (res.reason === "sensitive") {
		return { ok: false, sensitive: true, reason: "permission", detail: res.detail };
	}
	const mapped: FileEvidenceReason =
		res.reason === "time" || res.reason === "bytes" || res.reason === "permission" || res.reason === "changed_while_reading" || res.reason === "special_file"
			? res.reason
			: res.reason === "too_large"
				? "bytes"
				: "read_error";
	if (mapped === "time") addReason(budget, "time", `se agotó el tiempo (${budget.limits.maxMs} ms)`);
	if (mapped === "bytes") addReason(budget, "bytes", res.detail);
	return { ok: false, reason: mapped, detail: res.detail };
}

type ResolveGitDirsResult =
	| { readonly kind: "ok"; readonly gitDir: string; readonly commonDir: string; readonly isWorktree: boolean }
	| { readonly kind: "none" }
	| { readonly kind: "error"; readonly reason: FileEvidenceReason; readonly detail: string };

/** Resolves `.git` directory and common dir, handling both regular repos and worktrees where `.git` is a file. Never swallows errors on an existing `.git`. */
async function resolveGitDirs(workingDir: string): Promise<ResolveGitDirsResult> {
	const dotGit = join(workingDir, ".git");
	let st: BigIntStats;
	try {
		st = await lstat(dotGit, { bigint: true });
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return { kind: "none" };
		const reason: FileEvidenceReason = code === "EACCES" || code === "EPERM" ? "permission" : "read_error";
		return { kind: "error", reason, detail: `no se pudo inspeccionar .git (${code ?? "error"})` };
	}
	if (st.isDirectory()) {
		return { kind: "ok", gitDir: dotGit, commonDir: dotGit, isWorktree: false };
	}
	if (st.isFile()) {
		try {
			const gitFile = safeReadProjectFileSync(workingDir, ".git", { isSensitive: () => false, maxBytes: MAX_GIT_FILE_BYTES });
			if (!gitFile.ok) return { kind: "error", reason: "git_failed", detail: "no se pudo leer archivo .git" };
			const raw = gitFile.buffer.toString("utf8");
			const match = /^gitdir:\s*(.+?)\s*$/m.exec(raw);
			if (!match?.[1]) return { kind: "error", reason: "git_failed", detail: "archivo .git inválido (sin gitdir:)" };
			const gitDir = resolve(workingDir, match[1]);
			let commonDir = gitDir;
			const commonFile = join(gitDir, "commondir");
			if (existsSync(commonFile)) {
				const commonRead = safeReadProjectFileSync(gitDir, "commondir", { isSensitive: () => false, maxBytes: MAX_GIT_FILE_BYTES });
				const commonRaw = commonRead.ok ? commonRead.buffer.toString("utf8").trim() : "";
				if (commonRaw) commonDir = resolve(gitDir, commonRaw);
			}
			return { kind: "ok", gitDir, commonDir, isWorktree: true };
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			const reason: FileEvidenceReason = code === "EACCES" || code === "EPERM" ? "permission" : "git_failed";
			return { kind: "error", reason, detail: `no se pudo leer archivo .git (${code ?? "error"})` };
		}
	}
	return { kind: "error", reason: "git_failed", detail: ".git no es carpeta ni archivo regular" };
}

/** Recursively hashes files under a `.git` subdir (e.g. `hooks/**`), never following symlinks and never opening or naming sensitive files. */
async function hashProtectedSubtree(
	baseDir: string,
	labelPrefix: string,
	out: Map<string, string>,
	budget: MutableBudget,
	salt: Buffer,
	sensitive: Map<string, string>,
	sensitiveInodes: Set<string>,
): Promise<void> {
	let dirHandle;
	try {
		dirHandle = await opendir(baseDir);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return;
		const reason: FileEvidenceReason = code === "EACCES" || code === "EPERM" ? "permission" : "read_error";
		addReason(budget, reason, `no se pudo leer ${labelPrefix} (${code ?? "error"})`);
		budget.unreadable.push({ path: labelPrefix, reason, detail: `opendir falló (${code ?? "error"})` });
		return;
	}
	const children: { readonly name: string; readonly full: string; readonly rel: string }[] = [];
	try {
		for await (const entry of dirHandle) {
			children.push({ name: entry.name, full: join(baseDir, entry.name), rel: `${labelPrefix}/${entry.name}` });
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		addReason(budget, "read_error", `error listando ${labelPrefix} (${code ?? "error"})`);
		budget.unreadable.push({ path: labelPrefix, reason: "read_error", detail: "error listando hooks" });
		return;
	}
	children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const child of children) {
		if (Date.now() >= budget.deadline) {
			addReason(budget, "time", `se agotó el tiempo (${budget.limits.maxMs} ms)`);
			return;
		}
		const lowerName = child.name.toLowerCase();
		const isSens = SENSITIVE_DIR_NAMES.has(lowerName) || lowerName.startsWith(".env") || isSensitivePath(child.name) || isSensitivePath(child.rel);
		let st: BigIntStats;
		try {
			st = await lstat(child.full, { bigint: true });
			budget.lstats += 1;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT") {
				addReason(budget, "changed_while_reading", isSens ? "cambió un archivo sensible mientras se leía" : `desapareció ${child.rel} mientras se leía`);
				continue;
			}
			const reason: FileEvidenceReason = code === "EACCES" || code === "EPERM" ? "permission" : "read_error";
			const detail = isSens ? "no se pudo inspeccionar un archivo sensible" : `no se pudo inspeccionar ${child.rel} (${code ?? "error"})`;
			addReason(budget, reason, detail);
			budget.unreadable.push(isSens ? { sensitive: true, reason, detail } : { path: child.rel, reason, detail });
			continue;
		}
		if (isSens) {
			if (st.isDirectory() && !st.isSymbolicLink()) {
				await scanSensitiveSubtree(child.full, child.rel, salt, sensitive, sensitiveInodes, budget);
			} else {
				const kind = st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : "special";
				if (st.isFile()) sensitiveInodes.add(inodeKey(st));
				sensitive.set(opaqueSensitiveToken(salt, child.rel), metadataSignature(kind, st));
			}
			continue;
		}
		if (st.isSymbolicLink()) {
			try {
				const target = await readlink(child.full);
				out.set(child.rel, `symlink:${createHash("sha256").update(target).digest("hex")}`);
			} catch {
				addReason(budget, "read_error", `no se pudo leer enlace en ${child.rel}`);
			}
		} else if (st.isDirectory()) {
			await hashProtectedSubtree(child.full, child.rel, out, budget, salt, sensitive, sensitiveInodes);
		} else if (st.isFile()) {
			const hashed = await hashFileWithVerify(baseDir, child.name, st, budget, {
				maxOverrideBytes: MAX_GIT_FILE_BYTES,
				sensitiveInodes,
				checkSensitive: true,
			});
			if (hashed.ok) out.set(child.rel, hashed.hash);
			else if (hashed.sensitive) {
				sensitiveInodes.add(inodeKey(st));
				sensitive.set(opaqueSensitiveToken(salt, child.rel), metadataSignature("file", st));
			} else {
				addReason(budget, hashed.reason, `no se pudo leer ${child.rel}: ${hashed.detail}`);
				budget.unreadable.push({ path: child.rel, reason: hashed.reason, detail: hashed.detail });
			}
		} else if (isSpecialStat(st)) {
			addReason(budget, "special_file", `archivo especial no legible: ${child.rel}`);
			budget.unreadable.push({ path: child.rel, reason: "special_file", detail: "FIFO, socket o dispositivo" });
		}
	}
}

/** Class (c): inspects `.git` HEAD, branches, and protected files (`config`, `hooks/**`, `info/attributes`). Never stores `.git/config` content. */
async function inspectGitState(
	workingDir: string,
	gitRunner: GitAsyncRunner,
	budget: MutableBudget,
	salt: Buffer,
	sensitive: Map<string, string>,
	sensitiveInodes: Set<string>,
	gitEnv?: NodeJS.ProcessEnv,
): Promise<{
	readonly git: GitSnapshot;
	readonly trackedFiles: ReadonlySet<string>;
	readonly trackedDirs: ReadonlySet<string>;
	readonly gitlinks: ReadonlyMap<string, string>;
	readonly env?: NodeJS.ProcessEnv;
}> {
	const emptyTracked = new Set<string>();
	const emptyGitlinks = new Map<string, string>();
	const dirsRes = await resolveGitDirs(workingDir);
	if (dirsRes.kind === "error") {
		addReason(budget, dirsRes.reason, dirsRes.detail);
		return {
			git: { isRepo: true, isWorktree: false, head: null, headRef: null, branches: new Map(), protectedHashes: new Map(), gitFailed: true, gitFailureReason: "git_failed" },
			trackedFiles: emptyTracked,
			trackedDirs: emptyTracked,
			gitlinks: emptyGitlinks,
			env: gitEnv,
		};
	}
	const dirs = dirsRes.kind === "ok" ? dirsRes : null;
	const remainingGitMs = (): number => Math.max(1, Math.min(budget.limits.gitTimeoutMs, budget.deadline - Date.now()));
	let env: NodeJS.ProcessEnv | undefined = gitEnv;
	let knownExcludesFile: string | null | undefined;
	if (!env && gitRunner === defaultGitRunner) {
		const built = await buildSafeGitEnvAsync(workingDir, remainingGitMs());
		env = built.env;
		knownExcludesFile = built.excludesFile;
	}
	const excludesKnown = knownExcludesFile !== undefined;
	const knownExcludesResult = (): GitRunResult => ({ status: knownExcludesFile === null ? 1 : 0, stdout: knownExcludesFile === null ? "" : (knownExcludesFile ?? ""), timedOut: false });

	// Fast path when local `.git` exists: run `ls-files --stage -z`, `for-each-ref`, and `core.excludesFile` in parallel.
	// Otherwise check `--is-inside-work-tree` first so non-git directories exit in 1 call (never swallowing real git failures!).
	let lsRes: GitRunResult;
	let refsRes: GitRunResult;
	let excludesRes: GitRunResult | null = null;
	let resolvedDirs: { readonly gitDir: string; readonly commonDir: string; readonly isWorktree: boolean } | null = dirs;

	if (dirs) {
		budget.gitCalls += excludesKnown ? 2 : 3;
		if (excludesKnown) {
			[lsRes, refsRes] = await Promise.all([
				gitRunner(workingDir, ["ls-files", "--stage", "-z"], { timeoutMs: remainingGitMs(), env }),
				gitRunner(workingDir, ["for-each-ref", "--format=%(HEAD)%00%(refname)%00%(objectname)", "refs/heads"], { timeoutMs: remainingGitMs(), env }),
			]);
			excludesRes = knownExcludesResult();
		} else {
			[lsRes, refsRes, excludesRes] = await Promise.all([
				gitRunner(workingDir, ["ls-files", "--stage", "-z"], { timeoutMs: remainingGitMs(), env }),
				gitRunner(workingDir, ["for-each-ref", "--format=%(HEAD)%00%(refname)%00%(objectname)", "refs/heads"], { timeoutMs: remainingGitMs(), env }),
				gitRunner(workingDir, ["config", "--path", "--get", "core.excludesFile"], { timeoutMs: remainingGitMs(), env }),
			]);
		}
		if (lsRes.timedOut || refsRes.timedOut || excludesRes?.timedOut) {
			addReason(budget, "git_timeout", "git no contestó a tiempo");
			return {
				git: { isRepo: true, isWorktree: dirs.isWorktree, head: null, headRef: null, branches: new Map(), protectedHashes: new Map(), gitFailed: true, gitFailureReason: "git_timeout" },
				trackedFiles: emptyTracked,
				trackedDirs: emptyTracked,
				gitlinks: emptyGitlinks,
				env,
			};
		}
		if (lsRes.status !== 0 || refsRes.status !== 0) {
			addReason(budget, "git_failed", "git no contestó");
			return {
				git: { isRepo: true, isWorktree: dirs.isWorktree, head: null, headRef: null, branches: new Map(), protectedHashes: new Map(), gitFailed: true, gitFailureReason: "git_failed" },
				trackedFiles: emptyTracked,
				trackedDirs: emptyTracked,
				gitlinks: emptyGitlinks,
				env,
			};
		}
	} else {
		budget.gitCalls += 1;
		const inside = await gitRunner(workingDir, ["rev-parse", "--is-inside-work-tree", "--git-dir", "--git-common-dir"], { timeoutMs: remainingGitMs(), env });
		if (inside.timedOut) {
			addReason(budget, "git_timeout", "git no contestó a tiempo");
			return {
				git: { isRepo: false, isWorktree: false, head: null, headRef: null, branches: new Map(), protectedHashes: new Map(), gitFailed: true, gitFailureReason: "git_timeout" },
				trackedFiles: emptyTracked,
				trackedDirs: emptyTracked,
				gitlinks: emptyGitlinks,
				env,
			};
		}
		const lines = inside.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
		const isDefinitivelyNotRepo =
			!inside.error &&
			((inside.status === 0 && lines[0] === "false") ||
				(inside.status === 128 && /not a git repository/i.test(inside.stderr ?? "")));
		if (isDefinitivelyNotRepo) {
			const protectedHashes = new Map<string, string>();
			for (const prefix of IDU_PROTECTED_PREFIXES) {
				const root = join(workingDir, ".idu", prefix);
				if (existsSync(root)) {
					await hashProtectedSubtree(root, `.idu/${prefix}`, protectedHashes, budget, salt, sensitive, sensitiveInodes);
				}
			}
			return {
				git: { isRepo: false, isWorktree: false, head: null, headRef: null, branches: new Map(), protectedHashes },
				trackedFiles: emptyTracked,
				trackedDirs: emptyTracked,
				gitlinks: emptyGitlinks,
				env,
			};
		}
		if (inside.status !== 0 || lines[0] !== "true") {
			addReason(budget, "git_failed", `git rev-parse falló (${inside.error ?? `exit ${inside.status ?? "null"}`})`);
			return {
				git: { isRepo: false, isWorktree: false, head: null, headRef: null, branches: new Map(), protectedHashes: new Map(), gitFailed: true, gitFailureReason: "git_failed" },
				trackedFiles: emptyTracked,
				trackedDirs: emptyTracked,
				gitlinks: emptyGitlinks,
				env,
			};
		}
		if (lines.length >= 3) {
			const gitDir = resolve(workingDir, lines[1]!);
			const commonDir = resolve(workingDir, lines[2]!);
			resolvedDirs = { gitDir, commonDir, isWorktree: gitDir.toLowerCase() !== commonDir.toLowerCase() };
		}
		budget.gitCalls += excludesKnown ? 2 : 3;
		if (excludesKnown) {
			[lsRes, refsRes] = await Promise.all([
				gitRunner(workingDir, ["ls-files", "--stage", "-z"], { timeoutMs: remainingGitMs(), env }),
				gitRunner(workingDir, ["for-each-ref", "--format=%(HEAD)%00%(refname)%00%(objectname)", "refs/heads"], { timeoutMs: remainingGitMs(), env }),
			]);
			excludesRes = knownExcludesResult();
		} else {
			[lsRes, refsRes, excludesRes] = await Promise.all([
				gitRunner(workingDir, ["ls-files", "--stage", "-z"], { timeoutMs: remainingGitMs(), env }),
				gitRunner(workingDir, ["for-each-ref", "--format=%(HEAD)%00%(refname)%00%(objectname)", "refs/heads"], { timeoutMs: remainingGitMs(), env }),
				gitRunner(workingDir, ["config", "--path", "--get", "core.excludesFile"], { timeoutMs: remainingGitMs(), env }),
			]);
		}
		if (lsRes.timedOut || refsRes.timedOut || excludesRes?.timedOut) {
			addReason(budget, "git_timeout", "git no contestó a tiempo");
			return {
				git: { isRepo: true, isWorktree: resolvedDirs?.isWorktree ?? false, head: null, headRef: null, branches: new Map(), protectedHashes: new Map(), gitFailed: true, gitFailureReason: "git_timeout" },
				trackedFiles: emptyTracked,
				trackedDirs: emptyTracked,
				gitlinks: emptyGitlinks,
				env,
			};
		}
		if (lsRes.status !== 0 || refsRes.status !== 0) {
			addReason(budget, "git_failed", "git no contestó");
			return {
				git: { isRepo: true, isWorktree: resolvedDirs?.isWorktree ?? false, head: null, headRef: null, branches: new Map(), protectedHashes: new Map(), gitFailed: true, gitFailureReason: "git_failed" },
				trackedFiles: emptyTracked,
				trackedDirs: emptyTracked,
				gitlinks: emptyGitlinks,
				env,
			};
		}
	}

	const branches = new Map<string, string>();
	let headSha: string | null = null;
	let headRef: string | null = null;
	for (const line of refsRes.stdout.split(/\r?\n/)) {
		if (!line) continue;
		const parts = line.split("\0");
		if (parts.length < 3) continue;
		const [mark, ref, sha] = [parts[0]!, parts[1]!, parts[2]!.trim()];
		branches.set(ref, sha);
		if (mark === "*") {
			headRef = ref;
			headSha = sha;
		}
	}

	// If HEAD is unborn (empty repo) or detached, read `.git/HEAD` directly (zero git spawns) or fall back to rev-parse.
	if (headSha === null && headRef === null) {
		if (resolvedDirs) {
			try {
				const headRead = safeReadProjectFileSync(resolvedDirs.gitDir, "HEAD", { isSensitive: () => false, maxBytes: MAX_GIT_FILE_BYTES });
				const rawHead = headRead.ok ? headRead.buffer.toString("utf8").trim() : "";
				if (rawHead.startsWith("ref:")) {
					headRef = rawHead.slice(4).trim();
					headSha = branches.get(headRef) ?? null;
				} else if (/^[0-9a-f]{40,64}$/i.test(rawHead)) {
					headSha = rawHead;
				}
			} catch {
				// Fall back to git rev-parse below.
			}
		}
		if (headSha === null && headRef === null) {
			budget.gitCalls += 2;
			const [headRes, symRes] = await Promise.all([
				gitRunner(workingDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs: remainingGitMs(), env }),
				gitRunner(workingDir, ["symbolic-ref", "--quiet", "HEAD"], { timeoutMs: remainingGitMs(), env }),
			]);
			if (headRes.timedOut || symRes.timedOut) {
				addReason(budget, "git_timeout", "git no contestó a tiempo");
				return {
					git: { isRepo: true, isWorktree: resolvedDirs?.isWorktree ?? false, head: null, headRef: null, branches: new Map(), protectedHashes: new Map(), gitFailed: true, gitFailureReason: "git_timeout" },
					trackedFiles: emptyTracked,
					trackedDirs: emptyTracked,
					gitlinks: emptyGitlinks,
					env,
				};
			}
			headSha = headRes.status === 0 ? headRes.stdout.trim() || null : null;
			headRef = symRes.status === 0 ? symRes.stdout.trim() || null : null;
			if (headSha === null && headRef === null) {
				addReason(budget, "git_failed", "git no pudo leer HEAD");
				return {
					git: { isRepo: true, isWorktree: resolvedDirs?.isWorktree ?? false, head: null, headRef: null, branches: new Map(), protectedHashes: new Map(), gitFailed: true, gitFailureReason: "git_failed" },
					trackedFiles: emptyTracked,
					trackedDirs: emptyTracked,
					gitlinks: emptyGitlinks,
					env,
				};
			}
		}
	}

	const trackedFiles = new Set<string>();
	const trackedDirs = new Set<string>();
	const gitlinks = new Map<string, string>();
	for (const entry of lsRes.stdout.split("\0")) {
		if (!entry) continue;
		const tab = entry.indexOf("\t");
		if (tab < 0) continue;
		const meta = entry.slice(0, tab).split(" ");
		const mode = meta[0] ?? "";
		const sha = meta[1] ?? "";
		const rel = entry.slice(tab + 1).replace(/\\/g, "/");
		if (!rel) continue;
		if (mode === "160000") {
			gitlinks.set(fileKey(rel), sha);
		}
		trackedFiles.add(fileKey(rel));
		let slash = rel.lastIndexOf("/");
		while (slash > 0) {
			const dir = fileKey(rel.slice(0, slash));
			if (trackedDirs.has(dir)) break;
			trackedDirs.add(dir);
			slash = rel.lastIndexOf("/", slash - 1);
		}
	}

	// Hash protected `.git` files: config, config.worktree (always!), info/attributes, info/exclude, core.excludesFile, hooks/**
	const protectedHashes = new Map<string, string>();
	const checkSingle = async (rootDir: string, relInRoot: string, label: string): Promise<void> => {
		const diskPath = join(rootDir, relInRoot);
		const inspected = safeInspectEntrySync(rootDir, relInRoot, () => false);
		budget.lstats += 1;
		if (inspected.status === "missing") return;
		if (inspected.status === "outside") {
			addReason(budget, "read_error", `no se pudo inspeccionar ${label}`);
			budget.unreadable.push({ path: label, reason: "read_error", detail: "fuera del proyecto" });
			return;
		}
		if (inspected.status === "locked") {
			addReason(budget, "permission", `no se pudo inspeccionar ${label}`);
			budget.unreadable.push({ path: label, reason: "permission", detail: "no se pudo inspeccionar" });
			return;
		}
		const st = inspected.stats!;
		if (st.isSymbolicLink()) {
			try {
				const target = await readlink(diskPath);
				protectedHashes.set(label, `symlink:${createHash("sha256").update(target).digest("hex")}`);
			} catch {
				addReason(budget, "read_error", `no se pudo leer enlace ${label}`);
			}
		} else if (st.isFile()) {
			const hashed = await hashFileWithVerify(rootDir, relInRoot, st, budget, {
				maxOverrideBytes: MAX_GIT_FILE_BYTES,
				sensitiveInodes,
				checkSensitive: false,
			});
			if (hashed.ok) protectedHashes.set(label, hashed.hash);
			else {
				addReason(budget, hashed.reason, `no se pudo leer ${label}: ${hashed.detail}`);
				budget.unreadable.push({ path: label, reason: hashed.reason, detail: hashed.detail });
			}
		} else if (isSpecialStat(st)) {
			addReason(budget, "special_file", `archivo especial no legible: ${label}`);
			budget.unreadable.push({ path: label, reason: "special_file", detail: "FIFO, socket o dispositivo" });
		}
	};
	if (resolvedDirs) {
		await checkSingle(resolvedDirs.commonDir, "config", ".git/config");
		// Always check config.worktree (can exist in non-worktree repos with extensions.worktreeConfig!).
		await checkSingle(resolvedDirs.gitDir, "config.worktree", ".git/config.worktree");
		await checkSingle(resolvedDirs.commonDir, join("info", "attributes"), ".git/info/attributes");
		await checkSingle(resolvedDirs.commonDir, join("info", "exclude"), ".git/info/exclude");
		if (resolvedDirs.isWorktree) {
			await checkSingle(resolvedDirs.gitDir, join("info", "attributes"), ".git/worktree/info/attributes");
			await checkSingle(resolvedDirs.gitDir, join("info", "exclude"), ".git/worktree/info/exclude");
		}
		await hashProtectedSubtree(join(resolvedDirs.commonDir, "hooks"), ".git/hooks", protectedHashes, budget, salt, sensitive, sensitiveInodes);
		if (resolvedDirs.isWorktree) {
			await hashProtectedSubtree(join(resolvedDirs.gitDir, "hooks"), ".git/worktree/hooks", protectedHashes, budget, salt, sensitive, sensitiveInodes);
		}
	}
	if (excludesRes && excludesRes.status === 0) {
		const rawExcludes = excludesRes.stdout.trim();
		if (rawExcludes) {
			const absExcludes = resolve(workingDir, rawExcludes);
			const exclParent = dirname(absExcludes);
			const exclBase = absExcludes.slice(exclParent.length).replace(/^[\\/]+/, "");
			if (exclBase) {
				await checkSingle(exclParent, exclBase, ".git/core.excludesFile");
			}
		}
	} else if (excludesRes && excludesRes.status !== 1 && excludesRes.status !== 0) {
		addReason(budget, "git_failed", "no se pudo leer core.excludesFile");
	}
	// `.idu` configuration is protected like `.git/config` and never enters the declared operative class.
	for (const prefix of IDU_PROTECTED_PREFIXES) {
		const root = join(workingDir, ".idu", prefix);
		if (existsSync(root)) {
			await hashProtectedSubtree(root, `.idu/${prefix}`, protectedHashes, budget, salt, sensitive, sensitiveInodes);
		}
	}

	return {
		git: {
			isRepo: true,
			isWorktree: resolvedDirs?.isWorktree ?? false,
			head: headSha,
			headRef,
			branches,
			protectedHashes,
		},
		trackedFiles,
		trackedDirs,
		gitlinks,
		env,
	};
}

/** Batched `git check-ignore --stdin -z` for candidate generated paths. Returns the set of ignored paths, or null if git failed. */
async function checkIgnoredBatch(
	workingDir: string,
	candidates: readonly string[],
	gitRunner: GitAsyncRunner,
	budget: MutableBudget,
	env?: NodeJS.ProcessEnv,
): Promise<ReadonlySet<string> | null> {
	if (candidates.length === 0) return new Set();
	const remaining = Math.max(1, Math.min(budget.limits.gitTimeoutMs, budget.deadline - Date.now()));
	budget.gitCalls += 1;
	const stdin = `${candidates.join("\0")}\0`;
	const gitStart = performance.now();
	const res = await gitRunner(workingDir, ["check-ignore", "--stdin", "-z"], { timeoutMs: remaining, stdin, env });
	budget.phases.gitMs += performance.now() - gitStart;
	if (res.timedOut) {
		addReason(budget, "git_timeout", "git no contestó a tiempo");
		return null;
	}
	// git check-ignore exits 0 when at least one path is ignored, 1 when none are ignored, 128 on error.
	if (res.status !== 0 && res.status !== 1) {
		addReason(budget, "git_failed", "git no contestó");
		return null;
	}
	const ignored = new Set<string>();
	for (const item of res.stdout.split("\0")) {
		if (!item) continue;
		ignored.add(fileKey(item.replace(/\/+$/, "")));
	}
	return ignored;
}

/** True only when an operative candidate directory contains no links, special files, tracked paths or code/executable extensions. */
async function operativeDirSafe(
	rootPath: string,
	relRoot: string,
	trackedFiles: ReadonlySet<string>,
	trackedDirs: ReadonlySet<string>,
): Promise<boolean> {
	if (trackedDirs.has(fileKey(relRoot)) || trackedFiles.has(fileKey(relRoot))) return false;
	const prefix = `${fileKey(relRoot)}/`;
	for (const tracked of trackedFiles) {
		if (tracked.startsWith(prefix)) return false;
	}
	let inspected = 0;
	const queue: { readonly full: string; readonly rel: string }[] = [{ full: rootPath, rel: relRoot }];
	while (queue.length > 0) {
		if (++inspected > 5_000) return false;
		const current = queue.shift()!;
		let handle;
		try {
			handle = await opendir(current.full);
		} catch {
			return false;
		}
		try {
			for await (const entry of handle) {
				if (++inspected > 5_000) return false;
				const full = join(current.full, entry.name);
				const rel = `${current.rel}/${entry.name}`;
				if (trackedFiles.has(fileKey(rel)) || trackedDirs.has(fileKey(rel))) return false;
				let st: BigIntStats;
				try {
					st = await lstat(full, { bigint: true });
				} catch {
					return false;
				}
				if (st.isSymbolicLink() || isSpecialFile(st)) return false;
				if (st.isDirectory()) {
					queue.push({ full, rel });
				} else if (st.isFile()) {
					if (OPERATIVE_FORBIDDEN_EXT_RE.test(entry.name)) return false;
				} else {
					return false;
				}
			}
		} finally {
			// for-await closes the handle.
		}
	}
	return true;
}

/** A `*.log` is operative only when ignored, untracked, and its prefix does not smuggle code or a shebang. */
function operativeLogSafe(rootPath: string, relPath: string, trackedFiles: ReadonlySet<string>): boolean {
	if (trackedFiles.has(fileKey(relPath))) return false;
	const read = safeReadProjectFileSync(rootPath, relPath, { isSensitive: () => false, maxBytes: 4096 });
	if (!read.ok) return false;
	const bytes = read.buffer;
	if (bytes.includes(0)) return false;
	const text = bytes.toString("utf8");
	if (/^\s*#!/.test(text)) return false;
	const first = text.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
	if (/^\s*(?:import|export|const|let|var|function|class|def|fn|package|using|#include|<\?php|public\s+class|namespace)\b/.test(first)) return false;
	if (/=>|require\(|console\.log\s*\(|module\.exports/.test(first)) return false;
	return true;
}

/** Cheap bounded metadata-only scan of a gitignored generated directory (class b). Never opens files. */
async function scanGeneratedDir(rootPath: string, relRoot: string, budget: MutableBudget): Promise<GeneratedEntry> {
	const genDeadline = Math.min(budget.deadline, Date.now() + budget.limits.maxGeneratedMs);
	const maxEntries = budget.limits.maxGeneratedEntries;
	const records: string[] = [];
	let entries = 0;
	let bounded = false;

	const queue: { readonly full: string; readonly rel: string }[] = [{ full: rootPath, rel: "" }];
	while (queue.length > 0) {
		if (Date.now() >= genDeadline || entries >= maxEntries) {
			bounded = true;
			break;
		}
		const current = queue.shift()!;
		let handle;
		try {
			handle = await opendir(current.full);
		} catch {
			records.push(`${current.rel}|unreadable`);
			continue;
		}
		const names: string[] = [];
		try {
			for await (const dirent of handle) {
				names.push(dirent.name);
				if (entries + names.length >= maxEntries) {
					bounded = true;
					break;
				}
			}
		} catch {
			records.push(`${current.rel}|readerr`);
		}
		names.sort();
		for (const name of names) {
			if (Date.now() >= genDeadline || entries >= maxEntries) {
				bounded = true;
				break;
			}
			const childFull = join(current.full, name);
			const childRel = current.rel ? `${current.rel}/${name}` : name;
			let st: BigIntStats;
			try {
				st = await lstat(childFull, { bigint: true });
				budget.lstats += 1;
				entries += 1;
				budget.generatedEntriesScanned += 1;
			} catch {
				records.push(`${childRel}|gone`);
				continue;
			}
			const kind = st.isSymbolicLink() ? "l" : st.isDirectory() ? "d" : st.isFile() ? "f" : "s";
			records.push(`${childRel}|${kind}|${st.size}|${st.mtimeNs}|${st.ctimeNs}`);
			if (st.isDirectory() && !st.isSymbolicLink()) {
				queue.push({ full: childFull, rel: childRel });
			}
		}
	}

	records.sort();
	const sha = createHash("sha256");
	for (const line of records) sha.update(`${line}\n`);
	sha.update(`bounded:${bounded ? 1 : 0}`);
	return { root: relRoot, isDir: true, digest: sha.digest("hex").slice(0, 32), entries, bounded };
}

/** Walks a sensitive directory (e.g. `.ssh`) recording ONLY opaque HMAC tokens + metadata, never opening files or storing names. */
async function scanSensitiveSubtree(
	dirPath: string,
	relPrefix: string,
	salt: Buffer,
	sensitive: Map<string, string>,
	sensitiveInodes: Set<string>,
	budget: MutableBudget,
): Promise<void> {
	const queue: { readonly full: string; readonly rel: string }[] = [{ full: dirPath, rel: relPrefix }];
	while (queue.length > 0) {
		if (checkBudget(budget)) return;
		const current = queue.shift()!;
		let handle;
		try {
			handle = await opendir(current.full);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			const reason: FileEvidenceReason = code === "EACCES" || code === "EPERM" ? "permission" : "read_error";
			addReason(budget, reason, "no se pudo inspeccionar una carpeta sensible");
			budget.unreadable.push({ sensitive: true, reason, detail: "no se pudo inspeccionar una carpeta sensible" });
			continue;
		}
		const names: string[] = [];
		try {
			for await (const dirent of handle) {
				names.push(dirent.name);
			}
		} catch {
			addReason(budget, "read_error", "error leyendo una carpeta sensible");
			budget.unreadable.push({ sensitive: true, reason: "read_error", detail: "error leyendo una carpeta sensible" });
			continue;
		}
		for (const name of names) {
			budget.entriesScanned += 1;
			if (checkBudget(budget)) return;
			const childFull = join(current.full, name);
			const childRel = `${current.rel}/${name}`;
			let st: BigIntStats;
			try {
				st = await lstat(childFull, { bigint: true });
				budget.lstats += 1;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException | undefined)?.code;
				if (code === "ENOENT") continue;
				const reason: FileEvidenceReason = code === "EACCES" || code === "EPERM" ? "permission" : "read_error";
				addReason(budget, reason, "no se pudo inspeccionar un archivo sensible");
				budget.unreadable.push({ sensitive: true, reason, detail: "no se pudo inspeccionar un archivo sensible" });
				continue;
			}
			if (st.isSymbolicLink()) {
				sensitive.set(opaqueSensitiveToken(salt, childRel), metadataSignature("symlink", st));
			} else if (st.isDirectory()) {
				queue.push({ full: childFull, rel: childRel });
			} else {
				const kind = st.isFile() ? "file" : "special";
				if (st.isFile()) sensitiveInodes.add(inodeKey(st));
				sensitive.set(opaqueSensitiveToken(salt, childRel), metadataSignature(kind, st));
			}
		}
	}
}

interface PendingCodeFile {
	readonly fullPath: string;
	readonly relPath: string;
	readonly stats: BigIntStats;
	readonly gitIgnored: boolean;
	/** Tracked in Git but sensitive by name: hashed for comparison without exposing path or content. */
	readonly opaqueSensitive?: boolean;
}

/** Synchronous incomplete snapshot when `workingDir` does not exist on disk (zero I/O, zero microtask delay). */
export function missingDirectorySnapshot(workingDir: string): FileSnapshot {
	const startedMs = Date.now();
	const takenAtNs = BigInt(startedMs) * 1_000_000n;
	const absRoot = resolve(workingDir);
	const code = new Map<string, CodeEntry>();
	const generated = new Map<string, GeneratedEntry>();
	const operative = new Map<string, OperativeEntry>();
	const sensitive = new Map<string, string>();
	const nestedRepos = new Map<string, string>();
	const gitSnap: GitSnapshot = { isRepo: false, isWorktree: false, head: null, headRef: null, branches: new Map(), protectedHashes: new Map() };
	return {
		complete: false,
		reasons: ["read_error"],
		reasonDetails: ["no se pudo leer el proyecto (ENOENT)"],
		takenAtMs: startedMs,
		takenAtNs,
		workingDir: absRoot,
		code,
		generated,
		operative,
		sensitive,
		git: gitSnap,
		nestedRepos,
		unreadable: [{ path: ".", reason: "read_error", detail: "no se pudo leer el proyecto (ENOENT)" }],
		metrics: { ms: 0, opens: 0, lstats: 0, bytesRead: 0, entriesScanned: 0, generatedEntriesScanned: 0, gitCalls: 0, phases: { gitMs: 0, walkMs: 0, openMs: 0, readMs: 0, hashMs: 0, generatedMs: 0 } },
		treeDigest: computeTreeDigest(code, sensitive, gitSnap.protectedHashes, nestedRepos),
		pathsDigest: computePathsDigest(code.keys()),
	};
}

/**
 * Captures a complete, asynchronous, content-verified snapshot of `workingDir`.
 * Never throws; any failure or budget exhaustion produces `complete: false` with explicit reasons.
 */
export async function captureFileSnapshot(workingDir: string, options: CaptureOptions = {}): Promise<FileSnapshot> {
	// Fast-fail without spawning git when the project directory does not exist.
	if (!existsSync(resolve(workingDir))) {
		return missingDirectorySnapshot(workingDir);
	}
	const startedMs = Date.now();
	const takenAtNs = BigInt(startedMs) * 1_000_000n;
	const limits: Required<FileEvidenceLimits> = { ...DEFAULT_EVIDENCE_LIMITS, ...(options.limits ?? {}) };
	const budget: MutableBudget = {
		deadline: startedMs + limits.maxMs,
		limits,
		opens: 0,
		lstats: 0,
		bytesRead: 0,
		entriesScanned: 0,
		generatedEntriesScanned: 0,
		gitCalls: 0,
		phases: { gitMs: 0, walkMs: 0, openMs: 0, readMs: 0, hashMs: 0, generatedMs: 0 },
		reasons: new Set(),
		reasonDetails: new Set(),
		unreadable: [],
	};
	const salt = options.salt ?? loadInstallSalt();
	const gitRunner = options.gitRunner ?? defaultGitRunner;

	const code = new Map<string, CodeEntry>();
	const generated = new Map<string, GeneratedEntry>();
	const operative = new Map<string, OperativeEntry>();
	const sensitive = new Map<string, string>();
	const sensitiveInodes = new Set<string>();
	const nestedRepos = new Map<string, string>();
	const absRoot = resolve(workingDir);

	let gitSnap: GitSnapshot = { isRepo: false, isWorktree: false, head: null, headRef: null, branches: new Map(), protectedHashes: new Map() };
	let trackedFiles: ReadonlySet<string> = new Set();
	let trackedDirs: ReadonlySet<string> = new Set();
	let gitlinks: ReadonlyMap<string, string> = new Map();
	let sharedGitEnv: NodeJS.ProcessEnv | undefined;

	try {
		const gitStart = performance.now();
		const [gitInfo, winCloud] = await Promise.all([
			inspectGitState(absRoot, gitRunner, budget, salt, sensitive, sensitiveInodes),
			detectWindowsCloudPlaceholders(absRoot, budget.deadline),
		]);
		budget.phases.gitMs += performance.now() - gitStart;
		gitSnap = gitInfo.git;
		trackedFiles = gitInfo.trackedFiles;
		trackedDirs = gitInfo.trackedDirs;
		gitlinks = gitInfo.gitlinks;
		sharedGitEnv = gitInfo.env;
		if (winCloud.inCloud && !winCloud.complete) {
			addReason(budget, "cloud_dehydrated", "no se pudo comprobar por completo si hay archivos en OneDrive sin descargar (no leído)");
			budget.unreadable.push({ path: ".", reason: "cloud_dehydrated", detail: "no leído: detección de archivos en la nube incompleta" });
		}

		const isCloud = (fullPath: string, stats: BigIntStats): boolean => {
			if (options.isCloudPlaceholder?.(fullPath, stats)) return true;
			if (winCloud.offline.size > 0 && winCloud.offline.has(fullPath.toLowerCase())) return true;
			return isDefaultCloudPlaceholder(fullPath, stats);
		};

		const pendingFiles: PendingCodeFile[] = [];
		const pendingGeneratedDirs: { readonly full: string; readonly rel: string }[] = [];
		const pendingGeneratedFiles: { readonly full: string; readonly rel: string; readonly stats: BigIntStats }[] = [];
		const dirQueue: { readonly full: string; readonly rel: string }[] = [{ full: absRoot, rel: "" }];
		/** Folder identity/realpath recorded once per folder; re-checked before and after reading its files (hypothesis a). */
		const dirChecks = new Map<string, { readonly full: string; readonly real: string; readonly dev: bigint; readonly ino: bigint }>();
		let realBase = absRoot;
		try {
			realBase = await realpath(absRoot);
		} catch {
			// Keep lexical base; per-folder checks below will fail and mark the photo incomplete.
		}
		const walkStart = performance.now();

		while (dirQueue.length > 0 && !checkBudget(budget)) {
			// Process directories in bounded batches for concurrency without starving the event loop.
			const batch = dirQueue.splice(0, limits.concurrency);
			const candidateGenDirs: { readonly full: string; readonly rel: string }[] = [];
			const candidateGenFiles: { readonly full: string; readonly rel: string; readonly stats: BigIntStats }[] = [];
			const candidateOperativeDirs: { readonly full: string; readonly rel: string }[] = [];
			const candidateOperativeFiles: { readonly full: string; readonly rel: string; readonly stats: BigIntStats }[] = [];

			await runPool(batch, limits.concurrency, async ({ full: dirFull, rel: dirRel }) => {
				if (checkBudget(budget)) return;
				let dirStat: BigIntStats;
				let dirReal: string;
				try {
					dirStat = await lstat(dirFull, { bigint: true });
					budget.lstats += 1;
					dirReal = await realpath(dirFull);
				} catch (err) {
					const codeErr = (err as NodeJS.ErrnoException | undefined)?.code;
					const reason: FileEvidenceReason = codeErr === "EACCES" || codeErr === "EPERM" ? "permission" : "read_error";
					addReason(budget, reason, dirRel ? `no se pudo verificar la carpeta ${dirRel}` : "no se pudo verificar la carpeta del proyecto");
					budget.unreadable.push({ path: dirRel || ".", reason, detail: `no se pudo verificar carpeta (${codeErr ?? "error"})` });
					return;
				}
				if ((!dirStat.isDirectory() && !(dirRel === "" && dirStat.isSymbolicLink())) || !realInside(realBase, dirReal)) {
					addReason(budget, "changed_while_reading", dirRel ? `la carpeta ${dirRel} cambió por un enlace durante la foto` : "la carpeta del proyecto cambió durante la foto");
					budget.unreadable.push({ path: dirRel || ".", reason: "changed_while_reading", detail: "carpeta fuera del proyecto o convertida en enlace" });
					return;
				}
				dirChecks.set(dirRel, { full: dirFull, real: dirReal, dev: dirStat.dev, ino: dirStat.ino });
				let dirHandle;
				try {
					dirHandle = await opendir(dirFull);
				} catch (err) {
					const codeErr = (err as NodeJS.ErrnoException | undefined)?.code;
					const reason: FileEvidenceReason =
						codeErr === "ENOENT"
							? "changed_while_reading"
							: codeErr === "EACCES" || codeErr === "EPERM"
								? "permission"
								: "read_error";
					const detail = dirRel ? `no se pudo leer la carpeta ${dirRel} (${codeErr ?? "error"})` : `no se pudo leer el proyecto (${codeErr ?? "error"})`;
					addReason(budget, reason, detail);
					budget.unreadable.push({ path: dirRel || ".", reason, detail });
					return;
				}
				const names: string[] = [];
				try {
					for await (const dirent of dirHandle) {
						names.push(dirent.name);
					}
				} catch (err) {
					const codeErr = (err as NodeJS.ErrnoException | undefined)?.code;
					addReason(budget, "read_error", `error listando ${dirRel || "."} (${codeErr ?? "error"})`);
					budget.unreadable.push({ path: dirRel || ".", reason: "read_error", detail: "error listando carpeta" });
					return;
				}

				// Nested `.git` repository or submodule (dirRel !== ""): declare out of scope and digest metadata+HEAD so changes block verification (#872 Finding #10).
				if (dirRel !== "" && (names.includes(".git") || gitlinks.has(fileKey(dirRel)))) {
					const scan = await scanGeneratedDir(dirFull, dirRel, budget);
					// B11: a bounded/truncated submodule scan is NOT a complete photo.
					if (scan.bounded) {
						addReason(budget, "entries", `submódulo truncado (no leído completo): ${dirRel}`);
						addReason(budget, "submodule_incomplete", `submódulo truncado (no leído completo): ${dirRel}`);
						budget.unreadable.push({ path: dirRel, reason: "submodule_incomplete", detail: "submódulo truncado: no se pudo leer completo" });
					}
					const gitlinkSha = gitlinks.get(fileKey(dirRel)) ?? "";
					const nestedDigest = createHash("sha256")
						.update(`nested\0${dirRel}\0${gitlinkSha}\0${scan.digest}`)
						.digest("hex")
						.slice(0, 32);
					nestedRepos.set(dirRel, nestedDigest);
					return;
				}

				await runPool(names, limits.concurrency, async (name) => {
					budget.entriesScanned += 1;
					if (checkBudget(budget)) return;

					const childRel = dirRel ? `${dirRel}/${name}` : name;
					const childFull = join(dirFull, name);

					// Class (c): root `.git` is handled separately by `inspectGitState`.
					if (childRel === ".git") return;

					let st: BigIntStats;
					try {
						st = await lstat(childFull, { bigint: true });
						budget.lstats += 1;
					} catch (err) {
						const codeErr = (err as NodeJS.ErrnoException | undefined)?.code;
						const isSens = isSensitivePath(childRel);
						const reason: FileEvidenceReason =
							codeErr === "ENOENT"
								? "changed_while_reading"
								: codeErr === "EACCES" || codeErr === "EPERM"
									? "permission"
									: "read_error";
						const detail = isSens ? "no se pudo inspeccionar un archivo sensible" : `no se pudo inspeccionar ${childRel} (${codeErr ?? "error"})`;
						addReason(budget, reason, detail);
						budget.unreadable.push(isSens ? { sensitive: true, reason, detail } : { path: childRel, reason, detail });
						return;
					}

					const lowerName = name.toLowerCase();

					// Class (d): sensitive directories or files — NEVER open, NEVER store their name.
					// B4: a directory named like a secret (e.g. `src/api-keys/`) that Git tracks is still walked:
					// versioned content is always compared (opaque hash if it cannot be shown).
					if (st.isDirectory() && !st.isSymbolicLink() && (SENSITIVE_DIR_NAMES.has(lowerName) || lowerName.startsWith(".env"))) {
						await scanSensitiveSubtree(childFull, childRel, salt, sensitive, sensitiveInodes, budget);
						return;
					}
					if (isSensitivePath(childRel)) {
						if (st.isDirectory() && !st.isSymbolicLink() && gitSnap.isRepo && !gitSnap.gitFailed && trackedDirs.has(fileKey(childRel))) {
							// Versioned sensitive-named folder: descend; its files are compared (opaque if needed).
						} else if (st.isFile() && !st.isSymbolicLink() && gitSnap.isRepo && !gitSnap.gitFailed && trackedFiles.has(fileKey(childRel))) {
							pendingFiles.push({ fullPath: childFull, relPath: childRel, stats: st, gitIgnored: false, opaqueSensitive: true });
							return;
						} else {
							const kind = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "special";
							if (st.isFile()) sensitiveInodes.add(inodeKey(st));
							sensitive.set(opaqueSensitiveToken(salt, childRel), metadataSignature(kind, st));
							return;
						}
					}

					// Symlinks and Windows junctions: NEVER follow; store target hash as content.
					if (st.isSymbolicLink()) {
						try {
							const target = await readlink(childFull);
							const targetHash = `symlink:${createHash("sha256").update(target).digest("hex")}`;
							code.set(childRel, {
								kind: "symlink",
								hash: targetHash,
								size: st.size,
								dev: st.dev,
								ino: st.ino,
								mtimeNs: st.mtimeNs,
								ctimeNs: st.ctimeNs,
								nlink: st.nlink,
								...(st.nlink > 1n ? { hardLink: true } : {}),
							});
						} catch (err) {
							const codeErr = (err as NodeJS.ErrnoException | undefined)?.code;
							const reason: FileEvidenceReason = codeErr === "EACCES" || codeErr === "EPERM" ? "permission" : "read_error";
							addReason(budget, reason, `no se pudo leer enlace ${childRel}`);
							budget.unreadable.push({ path: childRel, reason, detail: `readlink falló (${codeErr ?? "error"})` });
						}
						return;
					}

					// Special files (FIFO, socket, block/char devices): NEVER open.
					if (isSpecialFile(st)) {
						addReason(budget, "special_file", `archivo especial no legible: ${childRel}`);
						budget.unreadable.push({ path: childRel, reason: "special_file", detail: "FIFO, socket o dispositivo" });
						return;
					}

					if (st.isDirectory()) {
						if (gitSnap.isRepo && !gitSnap.gitFailed && OPERATIVE_DIRS.has(childRel) && !trackedDirs.has(fileKey(childRel))) {
							candidateOperativeDirs.push({ full: childFull, rel: childRel });
						} else if (gitSnap.isRepo && !gitSnap.gitFailed && GENERATED_DIR_NAMES.has(lowerName) && !trackedDirs.has(fileKey(childRel))) {
							candidateGenDirs.push({ full: childFull, rel: childRel });
						} else {
							dirQueue.push({ full: childFull, rel: childRel });
						}
						return;
					}

					if (st.isFile()) {
						if (isCloud(childFull, st)) {
							addReason(budget, "cloud_dehydrated", `archivo en la nube sin descargar (no leído): ${childRel}`);
							budget.unreadable.push({ path: childRel, reason: "cloud_dehydrated", detail: "no leído: archivo en la nube sin descargar" });
							return;
						}
						if (gitSnap.isRepo && !gitSnap.gitFailed && OPERATIVE_LOG_RE.test(name) && !trackedFiles.has(fileKey(childRel))) {
							candidateOperativeFiles.push({ full: childFull, rel: childRel, stats: st });
						} else if (gitSnap.isRepo && !gitSnap.gitFailed && GENERATED_FILE_RE.test(name) && !trackedFiles.has(fileKey(childRel))) {
							candidateGenFiles.push({ full: childFull, rel: childRel, stats: st });
						} else {
							const gitIgnored = gitSnap.isRepo && !gitSnap.gitFailed ? !trackedFiles.has(fileKey(childRel)) : false;
							pendingFiles.push({ fullPath: childFull, relPath: childRel, stats: st, gitIgnored });
						}
					}
				});
			});

			// Classify candidate generated/operative paths in ONE batched `git check-ignore --stdin -z` call per wave.
			if ((candidateGenDirs.length > 0 || candidateGenFiles.length > 0 || candidateOperativeDirs.length > 0 || candidateOperativeFiles.length > 0) && !checkBudget(budget)) {
				const query = [
					...candidateGenDirs.map((d) => `${d.rel}/`),
					...candidateOperativeDirs.map((d) => `${d.rel}/`),
					...candidateGenFiles.map((f) => f.rel),
					...candidateOperativeFiles.map((f) => f.rel),
				];
				const ignoredSet = await checkIgnoredBatch(absRoot, query, gitRunner, budget, sharedGitEnv);
				if (ignoredSet === null) {
					// Git failed to answer check-ignore: snapshot already marked incomplete.
					break;
				}
				for (const d of candidateGenDirs) {
					if (ignoredSet.has(fileKey(d.rel))) pendingGeneratedDirs.push(d);
					else dirQueue.push(d);
				}
				for (const f of candidateGenFiles) {
					if (ignoredSet.has(fileKey(f.rel))) pendingGeneratedFiles.push(f);
					else pendingFiles.push({ fullPath: f.full, relPath: f.rel, stats: f.stats, gitIgnored: false });
				}
				for (const d of candidateOperativeDirs) {
					const ignored = ignoredSet.has(fileKey(d.rel));
					const safe = ignored && (await operativeDirSafe(d.full, d.rel, trackedFiles, trackedDirs));
					if (safe) {
						const entry = await scanGeneratedDir(d.full, d.rel, budget);
						if (entry.bounded) {
							// A truncated operative scan cannot be declared safe: walk it normally.
							dirQueue.push(d);
						} else {
							operative.set(d.rel, { root: d.rel, isDir: true, digest: entry.digest, entries: entry.entries });
						}
					} else {
						dirQueue.push(d);
					}
				}
				for (const f of candidateOperativeFiles) {
					const ignored = ignoredSet.has(fileKey(f.rel));
					if (ignored && operativeLogSafe(absRoot, f.rel, trackedFiles)) {
						const digest = createHash("sha256").update(metadataSignature("file", f.stats)).digest("hex").slice(0, 32);
						operative.set(f.rel, { root: f.rel, isDir: false, digest, entries: 1 });
					} else {
						pendingFiles.push({ fullPath: f.full, relPath: f.rel, stats: f.stats, gitIgnored: ignored });
					}
				}
			}
		}

		budget.phases.walkMs += performance.now() - walkStart;
		await options.afterWalk?.();
		const verifyDir = async (relDir: string): Promise<boolean> => {
			const entry = dirChecks.get(relDir);
			if (!entry) return false;
			try {
				const st = await lstat(entry.full, { bigint: true });
				if (!st.isDirectory() || st.isSymbolicLink() || st.dev !== entry.dev || st.ino !== entry.ino) return false;
				const real = await realpath(entry.full);
				return real === entry.real && realInside(realBase, real);
			} catch {
				return false;
			}
		};
		// Hash all class (a) code files grouped by folder: each folder is validated before and after
		// reading its files (hypothesis a), so per-file realpath is no longer needed. File identity
		// against the listed lstat (dev+ino) is still enforced by the safe reader.
		const filesByDir = new Map<string, PendingCodeFile[]>();
		for (const item of pendingFiles) {
			const cut = item.relPath.lastIndexOf("/");
			const dirRel = cut < 0 ? "" : item.relPath.slice(0, cut);
			const group = filesByDir.get(dirRel);
			if (group) group.push(item);
			else filesByDir.set(dirRel, [item]);
		}
		const dirGroups = [...filesByDir.entries()];
		if (!checkBudget(budget)) {
			await runPool(dirGroups, limits.hashConcurrency, async ([dirRel, items]) => {
				if (checkBudget(budget)) return;
				const beforeOk = await verifyDir(dirRel);
				if (!beforeOk) {
					addReason(budget, "changed_while_reading", dirRel ? `la carpeta ${dirRel} cambió por un enlace durante la foto` : "la carpeta del proyecto cambió durante la foto");
					budget.unreadable.push({ path: dirRel || ".", reason: "changed_while_reading", detail: "carpeta cambiada o convertida en enlace antes de leer sus archivos" });
					return;
				}
				for (const item of items) {
					if (checkBudget(budget)) break;
					await options.beforeHash?.(item.relPath);
					if (!item.opaqueSensitive && sensitiveInodes.has(inodeKey(item.stats))) {
						sensitive.set(opaqueSensitiveToken(salt, item.relPath), metadataSignature("file", item.stats));
						continue;
					}
					const hashed = await hashFileWithVerify(absRoot, item.relPath, item.stats, budget, {
						sensitiveInodes,
						checkSensitive: !item.opaqueSensitive,
						skipContainment: true,
					});
					if (hashed.ok) {
						if (item.opaqueSensitive) {
							// B4: tracked sensitive path is compared by content hash, without exposing name or content.
							sensitive.set(opaqueSensitiveToken(salt, item.relPath), `${metadataSignature("file", item.stats)}:${hashed.hash}`);
						} else {
							code.set(item.relPath, {
								kind: "file",
								hash: hashed.hash,
								size: hashed.stats.size,
								dev: hashed.stats.dev,
								ino: hashed.stats.ino,
								mtimeNs: hashed.stats.mtimeNs,
								ctimeNs: hashed.stats.ctimeNs,
								nlink: hashed.stats.nlink,
								...(hashed.stats.nlink > 1n ? { hardLink: true } : {}),
								...(item.gitIgnored ? { gitIgnored: true } : {}),
							});
						}
					} else if (hashed.sensitive) {
						sensitiveInodes.add(inodeKey(item.stats));
						sensitive.set(opaqueSensitiveToken(salt, item.relPath), metadataSignature("file", item.stats));
					} else {
						addReason(budget, hashed.reason, `${item.relPath}: ${hashed.detail}`);
						budget.unreadable.push({ path: item.relPath, reason: hashed.reason, detail: hashed.detail });
					}
				}
				const afterOk = await verifyDir(dirRel);
				if (!afterOk) {
					addReason(budget, "changed_while_reading", dirRel ? `la carpeta ${dirRel} cambió por un enlace durante la foto` : "la carpeta del proyecto cambió durante la foto");
					budget.unreadable.push({ path: dirRel || ".", reason: "changed_while_reading", detail: "carpeta cambiada o convertida en enlace al leer sus archivos" });
					for (const item of items) {
						code.delete(item.relPath);
						sensitive.delete(opaqueSensitiveToken(salt, item.relPath));
					}
				}
			});
		}

		// Class (b): bounded metadata scan for gitignored generated dirs & files.
		const generatedStart = performance.now();
		for (const genFile of pendingGeneratedFiles) {
			const digest = createHash("sha256").update(metadataSignature("file", genFile.stats)).digest("hex").slice(0, 32);
			generated.set(genFile.rel, { root: genFile.rel, isDir: false, digest, entries: 1, bounded: false });
		}
		// Generated dirs are scanned concurrently (hypothesis c) instead of serially.
		await runPool(pendingGeneratedDirs, limits.concurrency, async (genDir) => {
			if (Date.now() >= budget.deadline) {
				addReason(budget, "time", `se agotó el tiempo (${budget.limits.maxMs} ms)`);
				return;
			}
			const entry = await scanGeneratedDir(genDir.full, genDir.rel, budget);
			generated.set(genDir.rel, entry);
		});
		budget.phases.generatedMs += performance.now() - generatedStart;
		// Include uninitialized gitlink submodules (not walked as dirs) in nestedRepos too.
		for (const [key, sha] of gitlinks) {
			const already = [...nestedRepos.keys()].some((k) => fileKey(k) === key);
			if (!already) nestedRepos.set(key, `gitlink:${sha}`);
		}
	} catch (err) {
		addReason(budget, "read_error", err instanceof Error ? err.message : String(err));
	}

	const complete = budget.reasons.size === 0 && budget.unreadable.length === 0 && !gitSnap.gitFailed;
	const treeDigest = computeTreeDigest(code, sensitive, gitSnap.protectedHashes, nestedRepos);
	const pathsDigest = computePathsDigest(code.keys());
	const snapshot: FileSnapshot = {
		complete,
		reasons: [...budget.reasons],
		reasonDetails: [...budget.reasonDetails],
		takenAtMs: startedMs,
		takenAtNs,
		workingDir: absRoot,
		code,
		generated,
		operative,
		sensitive,
		git: gitSnap,
		nestedRepos,
		unreadable: budget.unreadable,
		metrics: {
			ms: Date.now() - startedMs,
			opens: budget.opens,
			lstats: budget.lstats,
			bytesRead: budget.bytesRead,
			entriesScanned: budget.entriesScanned,
			generatedEntriesScanned: budget.generatedEntriesScanned,
			gitCalls: budget.gitCalls,
			phases: { ...budget.phases },
		},
		treeDigest,
		pathsDigest,
	};

	return snapshot;
}

function computePathsDigest(paths: Iterable<string>): string {
	const sha = createHash("sha256");
	for (const k of [...paths].sort()) sha.update(`${k}\0`);
	return sha.digest("hex").slice(0, 32);
}

/**
 * Cheap, zero-file-open synchronous path-set digest for Point 7 ("al enseñar «verificado», comprueba que no
 * apareció ni cambió nada después, también archivos NUEVOS"). Bounded so it never stalls the UI; returns
 * null if the quick scan hits its cap or cannot read a directory.
 */
export function computeCodePathsDigestSync(
	workingDir: string,
	opts: { readonly maxMs?: number; readonly maxEntries?: number; readonly skipGenerated?: ReadonlySet<string> } = {},
): string | null {
	const maxMs = opts.maxMs ?? 400;
	const maxEntries = opts.maxEntries ?? 25_000;
	const deadline = Date.now() + maxMs;
	const absRoot = resolve(workingDir);
	const skipKeys = opts.skipGenerated ? new Set([...opts.skipGenerated].map((p) => fileKey(p.replace(/\/+$/, "")))) : null;
	const paths: string[] = [];
	let scanned = 0;
	const queue: { readonly full: string; readonly rel: string }[] = [{ full: absRoot, rel: "" }];
	try {
		while (queue.length > 0) {
			if (Date.now() >= deadline || scanned >= maxEntries) return null;
			const current = queue.shift()!;
			const handle = opendirSync(current.full);
			try {
				for (let dirent = handle.readSync(); dirent; dirent = handle.readSync()) {
					scanned += 1;
					if (scanned > maxEntries || Date.now() >= deadline) return null;
					const name = dirent.name;
					const childRel = current.rel ? `${current.rel}/${name}` : name;
					if (name === ".git") continue;
					const lower = name.toLowerCase();
					if (SENSITIVE_DIR_NAMES.has(lower) || lower.startsWith(".env") || isSensitivePath(childRel)) continue;
					if (skipKeys && skipKeys.has(fileKey(childRel))) continue;
					const childFull = join(current.full, name);
					let st;
					try {
						st = lstatSync(childFull);
					} catch {
						continue;
					}
					if (st.isSymbolicLink()) {
						paths.push(childRel);
						continue;
					}
					if (st.isDirectory()) {
						queue.push({ full: childFull, rel: childRel });
					} else if (st.isFile()) {
						paths.push(childRel);
					}
				}
			} finally {
				handle.closeSync();
			}
		}
		return computePathsDigest(paths);
	} catch {
		return null;
	}
}

function computeTreeDigest(
	code: ReadonlyMap<string, CodeEntry>,
	sensitive: ReadonlyMap<string, string>,
	gitProtected: ReadonlyMap<string, string>,
	nestedRepos?: ReadonlyMap<string, string>,
): string {
	const sha = createHash("sha256");
	const codeKeys = [...code.keys()].sort();
	for (const k of codeKeys) sha.update(`c\0${k}\0${code.get(k)!.hash}\n`);
	const sensKeys = [...sensitive.keys()].sort();
	for (const k of sensKeys) sha.update(`s\0${k}\0${sensitive.get(k)!}\n`);
	const gitKeys = [...gitProtected.keys()].sort();
	for (const k of gitKeys) sha.update(`g\0${k}\0${gitProtected.get(k)!}\n`);
	if (nestedRepos) {
		const nestedKeys = [...nestedRepos.keys()].sort();
		for (const k of nestedKeys) sha.update(`n\0${k}\0${nestedRepos.get(k)!}\n`);
	}
	return sha.digest("hex").slice(0, 32);
}

const isGitIgnorePath = (rel: string): boolean => rel === ".gitignore" || rel.endsWith("/.gitignore");
const IGNORE_PROTECTED_KEYS: ReadonlySet<string> = new Set([
	".git/config",
	".git/config.worktree",
	".git/info/exclude",
	".git/worktree/info/exclude",
	".git/core.excludesFile",
]);

function generatedOverlapsCode(genRoots: ReadonlyMap<string, GeneratedEntry>, code: ReadonlyMap<string, CodeEntry>): boolean {
	if (genRoots.size === 0 || code.size === 0) return false;
	for (const [root, entry] of genRoots) {
		const rootKey = fileKey(root);
		const prefix = `${rootKey}/`;
		for (const codePath of code.keys()) {
			const ck = fileKey(codePath);
			if (entry.isDir ? (ck === rootKey || ck.startsWith(prefix)) : ck === rootKey) return true;
		}
	}
	return false;
}

export interface DiffOptions {
	/** Project-relative paths explicitly edited by structured CLI tools (never parsed from shell commands). */
	readonly structuredEdits?: ReadonlySet<string>;
	/** Whether no other known PODA writer overlapped this execution. */
	readonly exclusive?: boolean;
	/** True when the run's stop was not confirmed. */
	readonly unconfirmedStop?: boolean;
}

/**
 * Compares two snapshots (`before` and `after`) and produces the 4-state evidence diff.
 * Pure: performs zero disk I/O.
 */
export function diffFileSnapshots(before: FileSnapshot | null, after: FileSnapshot | null, options: DiffOptions = {}): FileEvidenceDiff {
	const exclusive = options.exclusive === true;
	const structuredKeys = new Set([...(options.structuredEdits ?? [])].map((p) => fileKey(p)));
	const reasons = new Set<FileEvidenceReason>();
	const reasonDetails = new Set<string>();

	if (!before) {
		reasons.add("read_error");
		reasonDetails.add("faltó la foto inicial");
	} else {
		for (const r of before.reasons) reasons.add(r);
		for (const d of before.reasonDetails) reasonDetails.add(d);
	}
	if (!after) {
		reasons.add("read_error");
		reasonDetails.add("faltó la foto final");
	} else {
		for (const r of after.reasons) reasons.add(r);
		for (const d of after.reasonDetails) reasonDetails.add(d);
	}
	if (options.unconfirmedStop) {
		reasons.add("unconfirmed_stop");
		reasonDetails.add("parada del agente sin confirmar");
	}

	let complete = Boolean(before?.complete && after?.complete && !options.unconfirmedStop);

	// Finding #4: A path is "generated" ONLY if ignored under BOTH before AND after ignore rules.
	// Changing .gitignore, .git/info/exclude, or core.excludesFile (or a generated root overlapping prior/later code)
	// makes generated classification uncertain -> `no_evidence`!
	if (before && after) {
		let ignoreRulesChanged = false;
		const allCodePaths = new Set([...before.code.keys(), ...after.code.keys()]);
		for (const p of allCodePaths) {
			if (!isGitIgnorePath(p)) continue;
			if (before.code.get(p)?.hash !== after.code.get(p)?.hash) {
				ignoreRulesChanged = true;
				break;
			}
		}
		if (!ignoreRulesChanged) {
			for (const key of IGNORE_PROTECTED_KEYS) {
				if (before.git.protectedHashes.get(key) !== after.git.protectedHashes.get(key)) {
					ignoreRulesChanged = true;
					break;
				}
			}
		}
		const overlap = generatedOverlapsCode(after.generated, before.code) || generatedOverlapsCode(before.generated, after.code);
		if (overlap || (ignoreRulesChanged && (after.generated.size > 0 || before.generated.size > 0))) {
			complete = false;
			reasons.add("read_error");
			reasonDetails.add("cambiaron las reglas de exclusión (.gitignore, info/exclude o core.excludesFile): no se puede confirmar que lo excluido fuera generado antes y después");
		}
	}

	// Class (a): compare code entries.
	const rawAdded: { readonly path: string; readonly entry: CodeEntry }[] = [];
	const rawDeleted: { readonly path: string; readonly entry: CodeEntry }[] = [];
	const rawModified: { readonly path: string; readonly before: CodeEntry; readonly after: CodeEntry }[] = [];

	if (before && after) {
		for (const [path, afterEntry] of after.code) {
			const beforeEntry = before.code.get(path);
			if (!beforeEntry) rawAdded.push({ path, entry: afterEntry });
			else if (beforeEntry.hash !== afterEntry.hash) rawModified.push({ path, before: beforeEntry, after: afterEntry });
		}
		for (const [path, beforeEntry] of before.code) {
			if (!after.code.has(path)) rawDeleted.push({ path, entry: beforeEntry });
		}
	}

	// Rename detection: delete + add with identical full SHA-256 hash.
	const addedByHash = new Map<string, { readonly path: string; readonly entry: CodeEntry }[]>();
	for (const item of rawAdded) {
		const list = addedByHash.get(item.entry.hash) ?? [];
		list.push(item);
		addedByHash.set(item.entry.hash, list);
	}
	const renames: { readonly from: string; readonly to: string; readonly hash: string }[] = [];
	const matchedAdded = new Set<string>();
	const matchedDeleted = new Set<string>();

	for (const del of rawDeleted.sort((a, b) => (a.path < b.path ? -1 : 1))) {
		const candidates = addedByHash.get(del.entry.hash);
		if (!candidates || candidates.length === 0) continue;
		const match = candidates.shift()!;
		matchedDeleted.add(del.path);
		matchedAdded.add(match.path);
		renames.push({ from: del.path, to: match.path, hash: del.entry.hash });
	}

	const attributionOf = (paths: readonly string[]): { readonly state: "changed_attributed" | "changed_observed"; readonly attribution: AttributionBasis } => {
		// Simultaneous writers: NO change is attributed to an agent when another writer overlapped (#872).
		if (exclusive && paths.some((p) => structuredKeys.has(fileKey(p)))) {
			return { state: "changed_attributed", attribution: "structured_edit" };
		}
		return { state: "changed_observed", attribution: exclusive ? "exclusive_no_other" : "unattributed" };
	};

	const changes: FileChangeEntry[] = [];
	for (const r of renames) {
		const afterEntry = after!.code.get(r.to)!;
		const attr = attributionOf([r.to, r.from]);
		changes.push({
			path: r.to,
			kind: "renamed",
			renamedFrom: r.from,
			...attr,
			hashBefore: r.hash,
			hashAfter: r.hash,
			...(afterEntry.hardLink ? { hardLink: true } : {}),
			...(afterEntry.gitIgnored ? { gitIgnored: true } : {}),
		});
	}
	for (const item of rawAdded) {
		if (matchedAdded.has(item.path)) continue;
		const attr = attributionOf([item.path]);
		changes.push({
			path: item.path,
			kind: "added",
			...attr,
			hashAfter: item.entry.hash,
			...(item.entry.hardLink ? { hardLink: true } : {}),
			...(item.entry.gitIgnored ? { gitIgnored: true } : {}),
		});
	}
	for (const item of rawModified) {
		const attr = attributionOf([item.path]);
		changes.push({
			path: item.path,
			kind: "modified",
			...attr,
			hashBefore: item.before.hash,
			hashAfter: item.after.hash,
			...(item.after.hardLink ? { hardLink: true } : {}),
			...(item.after.gitIgnored ? { gitIgnored: true } : {}),
		});
	}
	for (const item of rawDeleted) {
		if (matchedDeleted.has(item.path)) continue;
		const attr = attributionOf([item.path]);
		changes.push({
			path: item.path,
			kind: "deleted",
			...attr,
			hashBefore: item.entry.hash,
			hashAfter: "missing",
			...(item.entry.hardLink ? { hardLink: true } : {}),
			...(item.entry.gitIgnored ? { gitIgnored: true } : {}),
		});
	}
	changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

	// Build changedPaths, attributedPaths, observedPaths, hardLinks, fileHashes (null-prototype-safe).
	const changedSet = new Set<string>();
	const attributedSet = new Set<string>();
	const observedSet = new Set<string>();
	const hardLinkSet = new Set<string>();
	const hashEntries: [string, string][] = [];

	for (const ch of changes) {
		changedSet.add(ch.path);
		if (ch.kind === "renamed" && ch.renamedFrom) {
			changedSet.add(ch.renamedFrom);
			hashEntries.push([ch.renamedFrom, "missing"]);
		}
		if (ch.hashAfter !== undefined) hashEntries.push([ch.path, ch.hashAfter]);
		if (ch.state === "changed_attributed") attributedSet.add(ch.path);
		else observedSet.add(ch.path);
		if (ch.hardLink) hardLinkSet.add(ch.path);
	}
	const changedPaths = [...changedSet].sort();
	const attributedPaths = [...attributedSet].sort();
	const observedPaths = [...observedSet].sort();
	const hardLinks = [...hardLinkSet].sort();
	const fileHashes: Readonly<Record<string, string>> = Object.fromEntries(hashEntries);

	// Class (b): generated/deps changes.
	const generatedChanged: string[] = [];
	if (before && after) {
		const genRoots = new Set([...before.generated.keys(), ...after.generated.keys()]);
		for (const root of [...genRoots].sort()) {
			const b = before.generated.get(root);
			const a = after.generated.get(root);
			if (!b || !a || b.digest !== a.digest) {
				const isDir = a?.isDir ?? b?.isDir ?? false;
				generatedChanged.push(isDir ? `${root}/` : root);
			}
		}
	}

	// Class (h): declared operative paths are ALWAYS named in the result, never part of treeDigest.
	const operative = [...new Set([...before?.operative.keys() ?? [], ...after?.operative.keys() ?? []])].sort();
	const operativeChanged: string[] = [];
	if (before && after) {
		for (const root of operative) {
			const b = before.operative.get(root);
			const a = after.operative.get(root);
			if (!b || !a || b.digest !== a.digest) operativeChanged.push(root);
		}
	}

	// Class (d): sensitive files (NEVER leak filenames, only counts).
	let sensitiveCheckedByMetadata = 0;
	let sensitiveChanged = 0;
	if (before && after) {
		const sensTokens = new Set([...before.sensitive.keys(), ...after.sensitive.keys()]);
		for (const token of sensTokens) {
			const b = before.sensitive.get(token);
			const a = after.sensitive.get(token);
			if (b !== undefined && a !== undefined && b === a) sensitiveCheckedByMetadata += 1;
			else sensitiveChanged += 1;
		}
	}

	// Class (c): `.git` protected files (`config`, `hooks/**`, `info/attributes`) + `.idu` protected config + HEAD/branches.
	const gitProtectedChanged: string[] = [];
	let commits: CommitAnnotation | undefined;
	if (before && after) {
		const protKeys = new Set([...before.git.protectedHashes.keys(), ...after.git.protectedHashes.keys()]);
		for (const k of [...protKeys].sort()) {
			if (before.git.protectedHashes.get(k) !== after.git.protectedHashes.get(k)) {
				gitProtectedChanged.push(k);
			}
		}
		if (before.git.isRepo || after.git.isRepo) {
			const headMoved = before.git.head !== after.git.head;
			const branchMoved = before.git.headRef !== after.git.headRef;
			const branchesChanged: string[] = [];
			const allBranches = new Set([...before.git.branches.keys(), ...after.git.branches.keys()]);
			for (const ref of [...allBranches].sort()) {
				const bSha = before.git.branches.get(ref);
				const aSha = after.git.branches.get(ref);
				if (bSha !== aSha) {
					// Normal commit on the current branch moves HEAD and refs/heads/<current> in lockstep.
					const isCurrentCommit = !branchMoved && ref === after.git.headRef && bSha === before.git.head && aSha === after.git.head;
					if (!isCurrentCommit) branchesChanged.push(ref.replace(/^refs\/heads\/$/, "").replace(/^refs\/heads\//, ""));
				}
			}
			if (headMoved || branchMoved || branchesChanged.length > 0) {
				commits = {
					from: before.git.head,
					to: after.git.head,
					branchFrom: before.git.headRef?.replace(/^refs\/heads\//, "") ?? null,
					branchTo: after.git.headRef?.replace(/^refs\/heads\//, "") ?? null,
					branchesChanged,
					headMoved,
				};
			}
		}
	}

	// Nested `.git` repos / submodules (out of scope; any change blocks verification, #872 Finding #10).
	const nestedReposSet = new Set<string>();
	const nestedReposChanged: string[] = [];
	if (before && after) {
		for (const k of before.nestedRepos.keys()) nestedReposSet.add(k);
		for (const k of after.nestedRepos.keys()) nestedReposSet.add(k);
		for (const k of [...nestedReposSet].sort()) {
			if (before.nestedRepos.get(k) !== after.nestedRepos.get(k)) {
				nestedReposChanged.push(k);
			}
		}
	}
	const nestedRepos = [...nestedReposSet].sort();

	const blockingReasons: string[] = [];
	if (!complete) {
		blockingReasons.push(...(reasonDetails.size > 0 ? [...reasonDetails] : ["sin evidencia completa"]));
	}
	if (sensitiveChanged > 0) {
		blockingReasons.push(`cambió un archivo sensible (${sensitiveChanged})`);
	}
	if (gitProtectedChanged.length > 0) {
		blockingReasons.push(`cambió configuración protegida (${gitProtectedChanged.join(", ")})`);
	}
	if (nestedReposChanged.length > 0) {
		blockingReasons.push(`cambió repositorio anidado fuera de alcance (${nestedReposChanged.join(", ")})`);
	}

	const blocksVerification = blockingReasons.length > 0;

	let state: FileEvidenceState;
	if (!complete) {
		state = "no_evidence";
	} else if (changes.length === 0 && sensitiveChanged === 0 && gitProtectedChanged.length === 0 && nestedReposChanged.length === 0) {
		state = "unchanged";
	} else if (changes.length > 0 && observedPaths.length === 0 && sensitiveChanged === 0 && gitProtectedChanged.length === 0 && nestedReposChanged.length === 0) {
		state = "changed_attributed";
	} else {
		state = "changed_observed";
	}

	return {
		state,
		complete,
		reasons: [...reasons],
		reasonDetails: [...reasonDetails],
		changes,
		changedPaths,
		attributedPaths,
		observedPaths,
		unattributedCount: observedPaths.length,
		exclusive,
		renames,
		hardLinks,
		fileHashes,
		generatedChanged,
		operative,
		operativeChanged,
		sensitiveCheckedByMetadata,
		sensitiveChanged,
		gitProtectedChanged,
		nestedReposChanged,
		nestedRepos,
		...(commits ? { commits } : {}),
		blocksVerification,
		blockingReasons,
	};
}

/** Clear Spanish description of an execution's file evidence state, for screen and notes. */
export function formatEvidenceStateLabel(diff: FileEvidenceDiff): string {
	switch (diff.state) {
		case "no_evidence": {
			const why = diff.reasonDetails.slice(0, 3).join("; ") || diff.reasons.join(", ") || "motivo desconocido";
			return `sin evidencia (${why})`;
		}
		case "unchanged":
			return diff.generatedChanged.length > 0
				? `no cambió el código; fuera cambió ${diff.generatedChanged.join(", ")}`
				: "no cambió";
		case "changed_attributed":
			return `cambió y consta que fue el agente (${diff.attributedPaths.length})`;
		case "changed_observed": {
			const parts: string[] = [];
			if (diff.attributedPaths.length > 0) parts.push(`${diff.attributedPaths.length} atribuidos`);
			if (diff.observedPaths.length > 0) {
				const note = diff.exclusive ? "sin otro escritor conocido" : "sin autor confirmado";
				parts.push(`${diff.observedPaths.length} observados (${note})`);
			}
			if (diff.sensitiveChanged > 0) parts.push(`cambió un archivo sensible (${diff.sensitiveChanged})`);
			if (diff.gitProtectedChanged.length > 0) parts.push(`cambió ${diff.gitProtectedChanged.join(", ")}`);
			return `cambió (${parts.join("; ") || "observado"})`;
		}
	}
}

/** Formats the verification scope banner (Points 3d, 5, class h). */
export function formatVerificationScope(params: {
	readonly generatedChanged?: readonly string[];
	readonly operative?: readonly string[];
	readonly operativeChanged?: readonly string[];
	readonly unattributedCount?: number;
	readonly sensitiveCheckedByMetadata?: number;
}): string {
	const parts: string[] = [];
	if (params.generatedChanged && params.generatedChanged.length > 0) {
		parts.push(`verificado el código; fuera quedó ${params.generatedChanged.join(", ")} (cambió)`);
	} else {
		parts.push("verificado");
	}
	const opChanged = params.operativeChanged ?? [];
	const opAll = params.operative ?? [];
	if (opChanged.length > 0) {
		parts.push(`operativo fuera del código: ${opChanged.join(", ")} (cambió)`);
	} else if (opAll.length > 0) {
		parts.push(`operativo fuera del código: ${opAll.join(", ")}`);
	}
	if (params.unattributedCount && params.unattributedCount > 0) {
		parts.push(
			params.unattributedCount === 1
				? "incluye 1 cambio del que no consta autor"
				: `incluye ${params.unattributedCount} cambios de los que no consta autor`,
		);
	}
	if (params.sensitiveCheckedByMetadata && params.sensitiveCheckedByMetadata > 0) {
		parts.push("sensibles comprobados solo por metadatos");
	}
	return parts.join(" · ");
}

/** Compact serializable baseline of a complete snapshot (for task-log reconciliation, Point 9, and post-audit checks, Point 7). */
export interface SerializedBaseline {
	readonly takenAt: string;
	readonly treeDigest: string;
	/** Code file path -> full SHA-256 hash. Sensitive files are NEVER included here by name. */
	readonly codeHashes: Readonly<Record<string, string>>;
	/** Opaque HMAC token -> metadata string. */
	readonly sensitiveMeta: Readonly<Record<string, string>>;
	/** Protected `.git` label -> hash. Never stores config contents. */
	readonly gitProtected: Readonly<Record<string, string>>;
	readonly nestedRepos?: Readonly<Record<string, string>>;
	readonly generatedDigests?: Readonly<Record<string, string>>;
	readonly operativeDigests?: Readonly<Record<string, string>>;
	readonly head?: string | null;
}

export function serializeBaseline(snapshot: FileSnapshot): SerializedBaseline {
	return {
		takenAt: new Date(snapshot.takenAtMs).toISOString(),
		treeDigest: snapshot.treeDigest,
		codeHashes: Object.fromEntries([...snapshot.code.entries()].map(([p, e]) => [p, e.hash])),
		sensitiveMeta: Object.fromEntries([...snapshot.sensitive.entries()]),
		gitProtected: Object.fromEntries([...snapshot.git.protectedHashes.entries()]),
		...(snapshot.nestedRepos.size > 0
			? { nestedRepos: Object.fromEntries([...snapshot.nestedRepos.entries()]) }
			: {}),
		...(snapshot.generated.size > 0
			? { generatedDigests: Object.fromEntries([...snapshot.generated.entries()].map(([k, v]) => [v.isDir ? `${k}/` : k, v.digest])) }
			: {}),
		...(snapshot.operative.size > 0
			? { operativeDigests: Object.fromEntries([...snapshot.operative.entries()].map(([k, v]) => [v.isDir ? `${k}/` : k, v.digest])) }
			: {}),
		...(snapshot.git.isRepo ? { head: snapshot.git.head } : {}),
	};
}

/** Compares a current complete snapshot against a serialized baseline (for Point 7, Point 9, and B10). */
export function diffAgainstBaseline(baseline: SerializedBaseline, current: FileSnapshot): {
	readonly complete: boolean;
	readonly changedPaths: readonly string[];
	readonly fileHashes: Readonly<Record<string, string>>;
	readonly sensitiveChanged: number;
	readonly gitProtectedChanged: readonly string[];
	readonly nestedReposChanged: readonly string[];
	readonly ignoreRulesChanged: boolean;
	readonly generatedChanged: readonly string[];
	readonly operative: readonly string[];
	readonly operativeChanged: readonly string[];
	readonly renames: readonly { readonly from: string; readonly to: string; readonly hash: string }[];
	readonly reasons: readonly string[];
} {
	if (!current.complete) {
		return {
			complete: false,
			changedPaths: [],
			fileHashes: {},
			sensitiveChanged: 0,
			gitProtectedChanged: [],
			nestedReposChanged: [],
			ignoreRulesChanged: false,
			generatedChanged: [],
			operative: [],
			operativeChanged: [],
			renames: [],
			reasons: current.reasonDetails,
		};
	}

	const added: { readonly path: string; readonly hash: string }[] = [];
	const deleted: { readonly path: string; readonly hash: string }[] = [];
	const modified: { readonly path: string; readonly hash: string }[] = [];

	const baseMap = new Map<string, string>(Object.entries(baseline.codeHashes));
	for (const [path, entry] of current.code) {
		const prev = baseMap.get(path);
		if (prev === undefined) added.push({ path, hash: entry.hash });
		else if (prev !== entry.hash) modified.push({ path, hash: entry.hash });
	}
	for (const [path, prev] of baseMap) {
		if (!current.code.has(path)) deleted.push({ path, hash: prev });
	}

	const addedByHash = new Map<string, string[]>();
	for (const a of added) {
		const list = addedByHash.get(a.hash) ?? [];
		list.push(a.path);
		addedByHash.set(a.hash, list);
	}
	const renames: { readonly from: string; readonly to: string; readonly hash: string }[] = [];
	for (const d of deleted.sort((a, b) => (a.path < b.path ? -1 : 1))) {
		const list = addedByHash.get(d.hash);
		if (list && list.length > 0) renames.push({ from: d.path, to: list.shift()!, hash: d.hash });
	}

	const hashEntries: [string, string][] = [];
	const changed = new Set<string>();
	for (const a of added) {
		changed.add(a.path);
		hashEntries.push([a.path, a.hash]);
	}
	for (const m of modified) {
		changed.add(m.path);
		hashEntries.push([m.path, m.hash]);
	}
	for (const d of deleted) {
		changed.add(d.path);
		hashEntries.push([d.path, "missing"]);
	}

	let sensitiveChanged = 0;
	const baseSens = new Map<string, string>(Object.entries(baseline.sensitiveMeta));
	const allSens = new Set([...baseSens.keys(), ...current.sensitive.keys()]);
	for (const token of allSens) {
		if (baseSens.get(token) !== current.sensitive.get(token)) sensitiveChanged += 1;
	}

	const gitProtectedChanged: string[] = [];
	const baseGit = new Map<string, string>(Object.entries(baseline.gitProtected));
	const allGit = new Set([...baseGit.keys(), ...current.git.protectedHashes.keys()]);
	for (const label of [...allGit].sort()) {
		if (baseGit.get(label) !== current.git.protectedHashes.get(label)) gitProtectedChanged.push(label);
	}

	const nestedReposChanged: string[] = [];
	const baseNested = new Map<string, string>(Object.entries(baseline.nestedRepos ?? {}));
	const allNested = new Set([...baseNested.keys(), ...current.nestedRepos.keys()]);
	for (const k of [...allNested].sort()) {
		if (baseNested.get(k) !== current.nestedRepos.get(k)) nestedReposChanged.push(k);
	}

	const generatedChanged: string[] = [];
	const baseGen = new Map<string, string>(Object.entries(baseline.generatedDigests ?? {}));
	const curGen = new Map<string, string>([...current.generated.entries()].map(([k, v]) => [v.isDir ? `${k}/` : k, v.digest]));
	for (const root of [...new Set([...baseGen.keys(), ...curGen.keys()])].sort()) {
		if (baseGen.get(root) !== curGen.get(root)) generatedChanged.push(root);
	}

	const normOpKey = (k: string): string => k.replace(/\/+$/, "");
	const baseOp = new Map<string, string>(Object.entries(baseline.operativeDigests ?? {}).map(([k, v]) => [normOpKey(k), v]));
	const curOp = new Map<string, string>([...current.operative.entries()].map(([k, v]) => [normOpKey(k), v.digest]));
	const operative = [...new Set([...baseOp.keys(), ...curOp.keys()])].sort();
	const operativeChanged: string[] = [];
	for (const root of operative) {
		if (baseOp.get(root) !== curOp.get(root)) operativeChanged.push(root);
	}

	// B10: Ignore-rule drift check on reconciliation (matching diffFileSnapshots).
	let ignoreRuleFileChanged = false;
	for (const p of new Set([...baseMap.keys(), ...current.code.keys()])) {
		if (!isGitIgnorePath(p)) continue;
		if (baseMap.get(p) !== current.code.get(p)?.hash) {
			ignoreRuleFileChanged = true;
			break;
		}
	}
	if (!ignoreRuleFileChanged) {
		for (const key of IGNORE_PROTECTED_KEYS) {
			if (baseGit.get(key) !== current.git.protectedHashes.get(key)) {
				ignoreRuleFileChanged = true;
				break;
			}
		}
	}
	const overlapRoots = (roots: Iterable<readonly [string, boolean]>, paths: Iterable<string>): boolean => {
		const pathList = [...paths].map((p) => fileKey(p));
		if (pathList.length === 0) return false;
		for (const [root, isDir] of roots) {
			const rk = fileKey(root);
			const prefix = `${rk}/`;
			for (const ck of pathList) {
				if (isDir ? (ck === rk || ck.startsWith(prefix)) : ck === rk) return true;
			}
		}
		return false;
	};
	const baseGenRoots = [...baseGen.keys()].map((k) => {
		const isDir = k.endsWith("/");
		return [isDir ? k.slice(0, -1) : k, isDir] as const;
	});
	const curGenRoots = [...current.generated.entries()].map(([k, v]) => [k, v.isDir] as const);
	const genOverlap = overlapRoots(curGenRoots, baseMap.keys()) || overlapRoots(baseGenRoots, current.code.keys());
	const ignoreRulesChanged = genOverlap || (ignoreRuleFileChanged && (current.generated.size > 0 || baseGen.size > 0));
	const reasons: string[] = [];
	if (ignoreRulesChanged) {
		reasons.push("cambiaron las reglas de exclusión (.gitignore, info/exclude o core.excludesFile): no se puede confirmar que lo excluido fuera generado antes y después");
	}

	return {
		complete: !ignoreRulesChanged,
		changedPaths: [...changed].sort(),
		fileHashes: Object.fromEntries(hashEntries),
		sensitiveChanged,
		gitProtectedChanged,
		nestedReposChanged,
		ignoreRulesChanged,
		generatedChanged,
		operative,
		operativeChanged,
		renames,
		reasons,
	};
}
