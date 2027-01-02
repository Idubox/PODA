/**
 * PODA terminal — single safe file reader for all auxiliary and inventory reads (#872).
 *
 * Enforces in one place:
 *   - Containment inside `baseDir` (lexical + realpath of parent directories, never following final symlinks/junctions).
 *   - Never opens sensitive paths (`.env*`, keys, credentials, `.ssh`/`.gnupg`/`.aws`/`.kube`, etc.) or hard links to sensitive `(dev, ino)`.
 *   - `lstat` before `open` (with `O_NOFOLLOW` when supported) and `fstat` immediately after `open`, verifying regular file type and identical `dev+ino`.
 *   - Bounded reads (bytes and optional deadline) and optional post-read `fstat` stability check.
 */
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { performance } from "node:perf_hooks";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { DATABASE_RE, heldBack, KEY_FILE_RE } from "../../lab-project.js";
import { PRIVATE_FILE } from "./task-sources.js";

const O_NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const READ_FLAGS = constants.O_RDONLY | O_NOFOLLOW_FLAG;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const MAX_SAFE_PATH_CHARS = 4_096;

export const SENSITIVE_DIR_NAMES: ReadonlySet<string> = new Set([".ssh", ".gnupg", ".aws", ".kube"]);

/** Names of files that hold keys or credentials: neither edited, nor read outside the project. */
export const KEY_FILE = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p8|p12|pfx|jwks?|jks|keystore|crt|cer|der|ppk|kdbx|gpg|asc|ovpn|mobileprovision|tfvars)|kubeconfig|\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|auth\.json|keys\.json|credentials?(?:\.[a-z0-9]+)?|secrets?(?:\.[a-z0-9]+)?)$/i;

/** Local settings files and SQL dumps that commonly carry secrets or private data. */
const SETTINGS_LOCAL_RE = /^(?:settings\.local(?:\.[^.]+)?|local\.settings(?:\.[^.]+)?|.+\.local\.(?:json|ya?ml|toml|ini|conf|cfg))$/i;
const SQL_DUMP_RE = /(?:^|[-_.])(?:dump|volcado|backup|bak|export|restore|snapshot|datos|secrets?|creds?)(?:[-_.].*)?\.sql$/i;

/**
 * Strict allowlist of source-code and documentation extensions permitted when sending gitignored files
 * to an external auditor (#872 Finding #2). Explicitly excludes config, data, SQL, keys, and dumps.
 */
const ALLOWED_IGNORED_AUDIT_EXTS: ReadonlySet<string> = new Set([
	".ts", ".tsx", ".mts", ".cts",
	".js", ".jsx", ".mjs", ".cjs",
	".py", ".pyw",
	".go", ".rs", ".java", ".kt", ".kts", ".cs", ".php", ".rb", ".swift",
	".c", ".cc", ".cpp", ".cxx", ".h", ".hpp",
	".vue", ".svelte", ".astro",
	".html", ".css", ".scss", ".less",
	".sh", ".bash", ".zsh", ".ps1", ".psm1",
	".md", ".markdown", ".rst", ".adoc",
]);

/** Names indicating config, data, dumps, local overrides, or secrets: NEVER allowed for gitignored audit uploads. */
const IGNORED_FORBIDDEN_NAME_RE =
	/(?:^|[-_.])(?:settings?|config|cfg|local|secret|secrets|cred|creds|credential|credentials|token|tokens|auth|key|keys|pass|passwd|password|passwords|clave|claves|contrase(?:ñ|n)a|dump|volcado|backup|bak|export|seed|fixture|data|datos|db|sqlite|state|tfstate|tfvars|env|rc|private|priv|cert|certs|wallet|vault|session|cookie|cookies|kubeconfig)(?:[-_.]|$)/i;

export function sensitiveInParts(parts: readonly string[]): string | null {
	const lower = parts.map((part) => part.toLowerCase());
	const base = lower[lower.length - 1] ?? "";
	if (lower.some((part) => part.startsWith(".env"))) return ".env files";
	if (lower.some((part) => SENSITIVE_DIR_NAMES.has(part))) return "keys or credentials";
	if (KEY_FILE.test(base) || KEY_FILE_RE.test(base)) return "keys or credentials";
	if (/\.(?:crt|cer|der)$/i.test(base)) return "keys or credentials";
	if (SETTINGS_LOCAL_RE.test(base)) return "keys or credentials";
	if (PRIVATE_FILE.test(base) || DATABASE_RE.test(base) || SQL_DUMP_RE.test(base)) return "keys or credentials";
	const held = heldBack(parts.join("/"));
	if (held !== null) return "keys or credentials";
	return null;
}

/**
 * Allowlist classification (run BEFORE opening) for gitignored files in audit evidence (#872 Finding #2).
 * Only known source-code or documentation extensions without config, data, dotfile, or secret names are allowed.
 */
export function isAllowedGitIgnoredForAudit(relPath: string): boolean {
	const clean = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
	const parts = clean.split("/").filter(Boolean);
	if (parts.length === 0) return false;
	if (sensitiveInParts(parts) !== null) return false;
	// Never send hidden dotfiles/dotdirs (e.g. .claude/*, .vscode/*, .yarnrc*) when gitignored.
	if (parts.some((part) => part.startsWith("."))) return false;
	const base = parts[parts.length - 1]!;
	const ext = extname(base).toLowerCase();
	if (!ALLOWED_IGNORED_AUDIT_EXTS.has(ext)) return false;
	if (parts.some((part) => IGNORED_FORBIDDEN_NAME_RE.test(part))) return false;
	return true;
}

/**
 * Containment check for read-only audit paths (#872 Finding #14):
 * allows long paths (up to 4096 chars) and symlinks/junctions whose entry lives inside `workingDir`
 * (verifying parent directory realpath containment without following the final link).
 */
export function auditContainedPath(workingDir: string, file: string): string | null {
	const res = resolveContainedEntrySync(workingDir, file, { maxPathChars: MAX_SAFE_PATH_CHARS });
	return res.ok ? res.fullPath : null;
}

/** Why a relative path is sensitive (never open, never store its name), or null. Pure lexical check on POSIX/Windows relative paths. */
export function sensitivePathReason(relPath: string): string | null {
	const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
	if (parts.length === 0) return null;
	return sensitiveInParts(parts);
}

/** True when a path is sensitive (.env*, keys, credentials, .ssh/.gnupg/.aws/.kube). Never open or record its name. */
export function isSensitivePath(relPath: string): boolean {
	return sensitivePathReason(relPath) !== null;
}

export type SafeReadErrorReason =
	| "sensitive"
	| "outside"
	| "symlink"
	| "special_file"
	| "not_file"
	| "missing"
	| "too_large"
	| "changed_while_reading"
	| "permission"
	| "time"
	| "bytes"
	| "read_error";

export interface SafeReadResultOk {
	readonly ok: true;
	readonly buffer: Buffer;
	readonly stats: BigIntStats;
	readonly bytesRead: number;
}

export interface SafeHashResultOk {
	readonly ok: true;
	readonly hash: string;
	readonly stats: BigIntStats;
	readonly bytesRead: number;
	readonly timings?: { readonly openMs: number; readonly readMs: number; readonly hashMs: number };
}

export interface SafeReadResultErr {
	readonly ok: false;
	readonly reason: SafeReadErrorReason;
	readonly detail: string;
}

export type SafeReadResult = SafeReadResultOk | SafeReadResultErr;
export type SafeHashResult = SafeHashResultOk | SafeReadResultErr;

export interface SafeReadOptions {
	readonly maxBytes?: number;
	/** When true, fail with `too_large` if file size exceeds `maxBytes` instead of reading a prefix. */
	readonly rejectIfLarger?: boolean;
	/** Optional check for sensitive relative paths (defaults to built-in check). Pass `() => false` ONLY for non-sensitive `.git` metadata files like `.git/config`. */
	readonly isSensitive?: (relPath: string) => boolean;
	/** Set of `${dev}:${ino}` keys belonging to sensitive files, checked before and after opening. */
	readonly sensitiveInodes?: ReadonlySet<string>;
	/** Optional deadline in ms (Date.now()). */
	readonly deadlineMs?: number;
	/** Verify `fstat` matches before and after reading (catches mid-read changes). */
	readonly verifyStable?: boolean;
	/** Optional hook called with bytes read per chunk (for shared byte-budget accounting). Return false to abort with `bytes`. */
	readonly onChunkBytes?: (n: number) => boolean;
	/** Optional hook called when an open succeeds. */
	readonly onOpen?: () => void;
	/**
	 * Trusted folder-checked mode used by the inventory walk: the caller verified the containing
	 * folders before and after reading their files, so per-file realpath is skipped. Lexical
	 * containment, sensitive path/inode, lstat/open/fstat identity and stability still apply.
	 */
	readonly skipContainment?: boolean;
	/** Test seam called after each chunk is read (to simulate a file growing while being read). */
	readonly afterChunk?: (totalRead: number) => void | Promise<void>;
}

function inside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function inodeKey(stats: { readonly dev: bigint; readonly ino: bigint }): string {
	return `${stats.dev}:${stats.ino}`;
}

/**
 * Bounded scan of sensitive entries in the project, returning their `dev:ino` keys.
 * Used as a mandatory fallback whenever a file has more than one hard link and the caller did not
 * already provide the set: the sensitive-inode check is never optional.
 */
export function collectSensitiveInodesSync(baseDir: string, maxEntries = 50_000): Set<string> {
	const out = new Set<string>();
	const root = resolve(baseDir);
	const queue: { readonly full: string; readonly rel: string }[] = [{ full: root, rel: "" }];
	let seen = 0;
	while (queue.length > 0 && seen < maxEntries) {
		const current = queue.shift()!;
		let handle;
		try {
			handle = opendirSync(current.full);
		} catch {
			continue;
		}
		try {
			for (let dirent = handle.readSync(); dirent; dirent = handle.readSync()) {
				if (++seen > maxEntries) break;
				const name = dirent.name;
				if (name === ".git") continue;
				const rel = current.rel ? `${current.rel}/${name}` : name;
				const full = join(current.full, name);
				let st: BigIntStats;
				try {
					st = lstatSync(full, { bigint: true });
				} catch {
					continue;
				}
				if (st.isSymbolicLink()) continue;
				const sensitive = sensitiveInParts(rel.split("/")) !== null;
				if (sensitive) {
					if (st.isDirectory()) {
						// Walk sensitive directories to record the inodes of every file inside.
						const sub: { readonly full: string; readonly rel: string }[] = [{ full, rel }];
						while (sub.length > 0 && seen < maxEntries) {
							const cur = sub.shift()!;
							let subHandle;
							try {
								subHandle = opendirSync(cur.full);
							} catch {
								continue;
							}
							try {
								for (let d = subHandle.readSync(); d; d = subHandle.readSync()) {
									if (++seen > maxEntries) break;
									const childFull = join(cur.full, d.name);
									const childRel = `${cur.rel}/${d.name}`;
									let childSt: BigIntStats;
									try {
										childSt = lstatSync(childFull, { bigint: true });
									} catch {
										continue;
									}
									if (childSt.isSymbolicLink()) continue;
									if (childSt.isDirectory()) sub.push({ full: childFull, rel: childRel });
									else if (childSt.isFile()) out.add(inodeKey(childSt));
								}
							} finally {
								subHandle.closeSync();
							}
						}
					} else if (st.isFile()) {
						out.add(inodeKey(st));
					}
					continue;
				}
				if (st.isDirectory()) queue.push({ full, rel });
			}
		} finally {
			handle.closeSync();
		}
	}
	return out;
}

function effectiveSensitiveInodes(
	baseDir: string,
	stats: BigIntStats,
	provided: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
	if (provided) return provided;
	// Hard links (nlink > 1) are the only way a non-sensitive path can share an inode with a sensitive file.
	if (stats.nlink > 1n) return collectSensitiveInodesSync(baseDir);
	return undefined;
}

export function isSpecialStat(stats: BigIntStats): boolean {
	return stats.isFIFO() || stats.isSocket() || stats.isBlockDevice() || stats.isCharacterDevice();
}

function sameFileStat(a: BigIntStats, b: BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * Resolves `file` inside `baseDir` and verifies BOTH lexical containment AND realpath containment
 * of every existing ancestor directory (never following the final entry if it is a symlink/junction).
 */
export function resolveContainedEntrySync(
	baseDir: string,
	file: string,
	opts: { readonly maxPathChars?: number } = {},
): { readonly ok: true; readonly fullPath: string; readonly relPath: string } | { readonly ok: false; readonly reason: "outside"; readonly detail: string } {
	const maxChars = opts.maxPathChars ?? MAX_SAFE_PATH_CHARS;
	if (!file || file.length > maxChars || /[\x00-\x1f\x7f]/.test(file)) {
		return { ok: false, reason: "outside", detail: "ruta inválida o fuera del proyecto" };
	}
	const base = resolve(baseDir);
	const target = resolve(base, file);
	if (!inside(base, target)) {
		return { ok: false, reason: "outside", detail: "ruta fuera del proyecto" };
	}
	const relPath = relative(base, target).replace(/\\/g, "/");
	if (!relPath || relPath.startsWith("../") || relPath === ".." || isAbsolute(relPath)) {
		return { ok: false, reason: "outside", detail: "ruta fuera del proyecto" };
	}
	try {
		if (!existsSync(base)) return { ok: false, reason: "outside", detail: "carpeta base inexistente" };
		const realBase = realpathSync(base);
		// Verify parent directory chain without following the final entry itself.
		let parent = dirname(target);
		while (!existsSync(parent)) {
			const next = dirname(parent);
			if (next === parent) return { ok: false, reason: "outside", detail: "ruta fuera del proyecto" };
			parent = next;
		}
		const realParent = realpathSync(parent);
		if (!inside(realBase, realParent)) {
			return { ok: false, reason: "outside", detail: "enlace de carpeta fuera del proyecto" };
		}
	} catch {
		return { ok: false, reason: "outside", detail: "no se pudo verificar contención" };
	}
	return { ok: true, fullPath: target, relPath };
}

async function resolveContainedEntryAsync(
	baseDir: string,
	file: string,
	opts: { readonly maxPathChars?: number } = {},
): Promise<{ readonly ok: true; readonly fullPath: string; readonly relPath: string } | { readonly ok: false; readonly reason: "outside"; readonly detail: string }> {
	const maxChars = opts.maxPathChars ?? MAX_SAFE_PATH_CHARS;
	if (!file || file.length > maxChars || /[\x00-\x1f\x7f]/.test(file)) {
		return { ok: false, reason: "outside", detail: "ruta inválida o fuera del proyecto" };
	}
	const base = resolve(baseDir);
	const target = resolve(base, file);
	if (!inside(base, target)) {
		return { ok: false, reason: "outside", detail: "ruta fuera del proyecto" };
	}
	const relPath = relative(base, target).replace(/\\/g, "/");
	if (!relPath || relPath.startsWith("../") || relPath === ".." || isAbsolute(relPath)) {
		return { ok: false, reason: "outside", detail: "ruta fuera del proyecto" };
	}
	try {
		const realBase = await realpath(base);
		let parent = dirname(target);
		let realParent: string | null = null;
		while (realParent === null) {
			try {
				realParent = await realpath(parent);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException | undefined)?.code;
				if (code !== "ENOENT" && code !== "ENOTDIR") {
					return { ok: false, reason: "outside", detail: "no se pudo verificar contención" };
				}
				const next = dirname(parent);
				if (next === parent) return { ok: false, reason: "outside", detail: "ruta fuera del proyecto" };
				parent = next;
			}
		}
		if (!inside(realBase, realParent)) {
			return { ok: false, reason: "outside", detail: "enlace de carpeta fuera del proyecto" };
		}
	} catch {
		return { ok: false, reason: "outside", detail: "no se pudo verificar contención" };
	}
	return { ok: true, fullPath: target, relPath };
}

/**
 * Checks whether an entry exists inside `baseDir` without following symlinks or exposing sensitive paths.
 * Returns `"present"` (regular file or locked entry), `"symlink"`, `"missing"`, `"sensitive"`, or `"outside"`.
 */
export function safeInspectEntrySync(
	baseDir: string,
	file: string,
	isSensitive: (relPath: string) => boolean,
): { readonly status: "file" | "dir" | "symlink" | "special" | "missing" | "sensitive" | "outside" | "locked"; readonly stats?: BigIntStats; readonly fullPath?: string; readonly relPath?: string } {
	const resolved = resolveContainedEntrySync(baseDir, file);
	if (!resolved.ok) return { status: "outside" };
	if (isSensitive(resolved.relPath)) return { status: "sensitive" };
	try {
		const st = lstatSync(resolved.fullPath, { bigint: true });
		if (st.isSymbolicLink()) return { status: "symlink", stats: st, fullPath: resolved.fullPath, relPath: resolved.relPath };
		if (st.isDirectory()) return { status: "dir", stats: st, fullPath: resolved.fullPath, relPath: resolved.relPath };
		if (isSpecialStat(st)) return { status: "special", stats: st, fullPath: resolved.fullPath, relPath: resolved.relPath };
		if (st.isFile()) return { status: "file", stats: st, fullPath: resolved.fullPath, relPath: resolved.relPath };
		return { status: "special", stats: st, fullPath: resolved.fullPath, relPath: resolved.relPath };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
		return { status: "locked" };
	}
}

/**
 * Single synchronous safe reader for auxiliary project file reads.
 * Checks containment, sensitive path & inode, lstat regular file, open (O_NOFOLLOW), fstat dev+ino match, and bounded read.
 */
export function safeReadProjectFileSync(
	baseDir: string,
	file: string,
	opts: SafeReadOptions & { readonly isSensitive: (relPath: string) => boolean },
): SafeReadResult {
	const resolved = resolveContainedEntrySync(baseDir, file);
	if (!resolved.ok) return resolved;
	if (opts.isSensitive(resolved.relPath)) {
		return { ok: false, reason: "sensitive", detail: "archivo sensible" };
	}
	let lstatInfo: BigIntStats;
	try {
		lstatInfo = lstatSync(resolved.fullPath, { bigint: true });
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "missing", detail: "no existe" };
		if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "permission", detail: `sin permiso (${code})` };
		return { ok: false, reason: "read_error", detail: `error en lstat (${code ?? "unknown"})` };
	}
	if (lstatInfo.isSymbolicLink()) return { ok: false, reason: "symlink", detail: "enlace simbólico" };
	if (isSpecialStat(lstatInfo)) return { ok: false, reason: "special_file", detail: "archivo especial" };
	if (!lstatInfo.isFile()) return { ok: false, reason: "not_file", detail: "no es archivo regular" };
	const inodes = effectiveSensitiveInodes(baseDir, lstatInfo, opts.sensitiveInodes);
	if (inodes?.has(inodeKey(lstatInfo))) {
		return { ok: false, reason: "sensitive", detail: "enlace duro a archivo sensible" };
	}
	const maxBytes = opts.maxBytes ?? Number.MAX_SAFE_INTEGER;
	if (opts.rejectIfLarger && Number(lstatInfo.size) > maxBytes) {
		return { ok: false, reason: "too_large", detail: `archivo demasiado grande (${lstatInfo.size} bytes)` };
	}
	if (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) {
		return { ok: false, reason: "time", detail: "tiempo agotado" };
	}
	let fd: number;
	try {
		fd = openSync(resolved.fullPath, READ_FLAGS);
		opts.onOpen?.();
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT") return { ok: false, reason: "missing", detail: "desapareció al abrir" };
		if (code === "ELOOP") return { ok: false, reason: "symlink", detail: "enlace simbólico" };
		if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "permission", detail: `sin permiso (${code})` };
		return { ok: false, reason: "read_error", detail: `error al abrir (${code ?? "unknown"})` };
	}
	try {
		const before = fstatSync(fd, { bigint: true });
		if (!before.isFile()) return { ok: false, reason: "changed_while_reading", detail: "cambió de tipo al abrir" };
		if (before.dev !== lstatInfo.dev || before.ino !== lstatInfo.ino) {
			return { ok: false, reason: "changed_while_reading", detail: "cambió identidad dev+ino al abrir" };
		}
		if (inodes?.has(inodeKey(before))) {
			return { ok: false, reason: "sensitive", detail: "enlace duro a archivo sensible" };
		}
		const sizeNum = Number(before.size);
		if (opts.rejectIfLarger && sizeNum > maxBytes) {
			return { ok: false, reason: "too_large", detail: `archivo demasiado grande (${before.size} bytes)` };
		}
		const targetRead = Math.min(sizeNum, maxBytes);
		const chunks: Buffer[] = [];
		const chunkBuf = Buffer.allocUnsafe(Math.min(DEFAULT_CHUNK_BYTES, Math.max(1, targetRead)));
		let totalRead = 0;
		while (totalRead < targetRead) {
			if (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) {
				return { ok: false, reason: "time", detail: "tiempo agotado al leer" };
			}
			const want = Math.min(chunkBuf.length, targetRead - totalRead);
			const got = readSync(fd, chunkBuf, 0, want, totalRead);
			if (got <= 0) break;
			totalRead += got;
			if (opts.onChunkBytes && !opts.onChunkBytes(got)) {
				return { ok: false, reason: "bytes", detail: "límite de bytes superado" };
			}
			chunks.push(Buffer.from(chunkBuf.subarray(0, got)));
		}
		if (opts.verifyStable) {
			const after = fstatSync(fd, { bigint: true });
			if (!sameFileStat(before, after) || (!opts.maxBytes && BigInt(totalRead) !== before.size)) {
				return { ok: false, reason: "changed_while_reading", detail: "cambió mientras se leía" };
			}
		}
		return { ok: true, buffer: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead), stats: before, bytesRead: totalRead };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "permission", detail: `sin permiso al leer (${code})` };
		return { ok: false, reason: "read_error", detail: `error al leer (${code ?? "unknown"})` };
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Best effort.
		}
	}
}

/**
 * Single asynchronous safe reader/hasher for inventory and `.git` protected files.
 * Streams full file content into SHA-256 without buffering the entire file in memory.
 * Verifies containment, sensitive path & inode, lstat regular file, open (O_NOFOLLOW),
 * fstat before & after (dev+ino+size+mtimeNs+ctimeNs), with one retry on mid-read change.
 */
/** Reusable 64 KB chunk buffers: one per active read, released back to the pool when done. */
const chunkBufferPool: Buffer[] = [];
const MAX_POOLED_BUFFERS = 64;
function acquireChunkBuffer(): Buffer {
	return chunkBufferPool.pop() ?? Buffer.allocUnsafe(DEFAULT_CHUNK_BYTES);
}
function releaseChunkBuffer(buf: Buffer): void {
	if (chunkBufferPool.length < MAX_POOLED_BUFFERS) chunkBufferPool.push(buf);
}

export async function safeHashProjectFile(
	baseDir: string,
	file: string,
	opts: SafeReadOptions & { readonly isSensitive: (relPath: string) => boolean; readonly expectedLstat?: BigIntStats },
): Promise<SafeHashResult> {
	let resolved: { readonly fullPath: string; readonly relPath: string };
	if (opts.skipContainment) {
		const base = resolve(baseDir);
		const target = resolve(base, file);
		const relPath = relative(base, target).replace(/\\/g, "/");
		if (!file || file.length > MAX_SAFE_PATH_CHARS || /[\x00-\x1f\x7f]/.test(file) || !inside(base, target) || !relPath || relPath.startsWith("../") || relPath === ".." || isAbsolute(relPath)) {
			return { ok: false, reason: "outside", detail: "ruta fuera del proyecto" };
		}
		resolved = { fullPath: target, relPath };
	} else {
		const full = await resolveContainedEntryAsync(baseDir, file);
		if (!full.ok) return full;
		resolved = full;
	}
	if (opts.isSensitive(resolved.relPath)) {
		return { ok: false, reason: "sensitive", detail: "archivo sensible" };
	}

	let lstatInfo = opts.expectedLstat;
	let inodes = opts.sensitiveInodes;
	for (let attempt = 0; attempt < 2; attempt++) {
		if (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) {
			return { ok: false, reason: "time", detail: "tiempo agotado" };
		}
		if (!lstatInfo || attempt > 0) {
			try {
				lstatInfo = await lstat(resolved.fullPath, { bigint: true });
			} catch (err) {
				const code = (err as NodeJS.ErrnoException | undefined)?.code;
				if (code === "ENOENT" || code === "ENOTDIR") {
					if (attempt === 0) continue;
					return { ok: false, reason: "changed_while_reading", detail: "desapareció mientras se leía" };
				}
				if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "permission", detail: `sin permiso (${code})` };
				return { ok: false, reason: "read_error", detail: `error en lstat (${code ?? "unknown"})` };
			}
		}
		if (lstatInfo.isSymbolicLink()) return { ok: false, reason: "symlink", detail: "enlace simbólico" };
		if (isSpecialStat(lstatInfo)) return { ok: false, reason: "special_file", detail: "archivo especial" };
		if (!lstatInfo.isFile()) return { ok: false, reason: "changed_while_reading", detail: "cambió de tipo antes de abrir" };
		inodes = effectiveSensitiveInodes(baseDir, lstatInfo, inodes);
		if (inodes?.has(inodeKey(lstatInfo))) {
			return { ok: false, reason: "sensitive", detail: "enlace duro a archivo sensible" };
		}
		const fileSize = Number(lstatInfo.size);
		if (opts.maxBytes !== undefined && fileSize > opts.maxBytes) {
			return { ok: false, reason: "bytes", detail: `archivo demasiado grande (${fileSize} bytes)` };
		}

		let handle;
		const openStart = performance.now();
		try {
			handle = await open(resolved.fullPath, READ_FLAGS);
			opts.onOpen?.();
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT") {
				if (attempt === 0) continue;
				return { ok: false, reason: "changed_while_reading", detail: "cambió mientras se miraba (desapareció al leer)" };
			}
			if (code === "ELOOP") return { ok: false, reason: "symlink", detail: "enlace simbólico" };
			if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "permission", detail: `sin permiso para leer (${code})` };
			return { ok: false, reason: "read_error", detail: `error al abrir (${code ?? "unknown"})` };
		}

		try {
			const before = await handle.stat({ bigint: true });
			if (!before.isFile()) {
				return { ok: false, reason: "changed_while_reading", detail: "cambió de tipo al abrir" };
			}
			if (before.dev !== lstatInfo.dev || before.ino !== lstatInfo.ino) {
				if (attempt === 0) {
					lstatInfo = before;
					continue;
				}
				return { ok: false, reason: "changed_while_reading", detail: "cambió mientras se miraba (inodo distinto)" };
			}
			if (inodes?.has(inodeKey(before))) {
				return { ok: false, reason: "sensitive", detail: "enlace duro a archivo sensible" };
			}
			const actualSize = Number(before.size);
			if (opts.maxBytes !== undefined && actualSize > opts.maxBytes) {
				return { ok: false, reason: "bytes", detail: `archivo demasiado grande (${actualSize} bytes)` };
			}

			const sha = createHash("sha256");
			const buf = acquireChunkBuffer();
			let totalRead = 0;
			let readMs = 0;
			let hashMs = 0;
			const openMs = performance.now() - openStart;
			try {
				// Read exactly the size observed at open: no extra EOF read. If the file grows or shrinks
				// meanwhile, the post-read fstat differs and the file is retried (growth is never lost).
				const targetRead = actualSize;
				while (totalRead < targetRead) {
					if (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) {
						return { ok: false, reason: "time", detail: "tiempo agotado al leer" };
					}
					const readStart = performance.now();
					const { bytesRead } = await handle.read(buf, 0, Math.min(DEFAULT_CHUNK_BYTES, targetRead - totalRead), totalRead);
					readMs += performance.now() - readStart;
					if (bytesRead <= 0) break;
					totalRead += bytesRead;
					if (opts.onChunkBytes && !opts.onChunkBytes(bytesRead)) {
						return { ok: false, reason: "bytes", detail: "límite de bytes superado" };
					}
					if (opts.maxBytes !== undefined && totalRead > opts.maxBytes) {
						return { ok: false, reason: "bytes", detail: "límite de bytes superado" };
					}
					const hashStart = performance.now();
					sha.update(buf.subarray(0, bytesRead));
					hashMs += performance.now() - hashStart;
					if (opts.afterChunk) await opts.afterChunk(totalRead);
				}
			} finally {
				releaseChunkBuffer(buf);
			}

			const after = await handle.stat({ bigint: true });
			if (!sameFileStat(before, after) || BigInt(totalRead) !== before.size) {
				if (attempt === 0) {
					lstatInfo = after;
					continue;
				}
				return { ok: false, reason: "changed_while_reading", detail: "cambió mientras se leía" };
			}

			return { ok: true, hash: `${before.size}:${sha.digest("hex")}`, stats: before, bytesRead: totalRead, timings: { openMs, readMs, hashMs } };
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "permission", detail: `sin permiso al leer (${code})` };
			return { ok: false, reason: "read_error", detail: `error al leer (${code ?? "unknown"})` };
		} finally {
			await handle.close().catch(() => undefined);
		}
	}
	return { ok: false, reason: "changed_while_reading", detail: "cambió mientras se leía" };
}
