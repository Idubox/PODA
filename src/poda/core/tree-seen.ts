/**
 * PODA Core — what changed in the project while a run worked, as PODA sees it with git and whatever the agent says of it. It serves an agent
 * that may write and one that may not: that nothing changed is only known by having looked.
 *
 * It does not see what git ignores, what is inside a submodule, nor a file that was changed and left as it was. Nor whose a change is:
 * the user, or another agent, may have been at work too.
 */
import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { EMPTY_TREE, gitInAsync, type GitAsync } from "../terminal/audit-evidence.js";
import type { PodaDelegationRecord, PodaTreeSeen } from "../terminal/delegations.js";
import { shortHash } from "./config.js";
import { known, unknown, type Known } from "./contract.js";

const GIT_MS = 5_000;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_HASH_BYTES = 64 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const TRUNCATED = ":truncated64m";
/** With more files than these the project is not looked at: reading them all would hold everything else. */
const MAX_FILES = 500;
const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--relative", "--ignore-submodules=dirty", "--name-status", "-z"];
const MISSING = "missing";
const TIME_WHY = "mirar el proyecto tardó más de 5 s";
const BYTES_WHY = "se leyeron más de 64 MB al mirar el proyecto";
const UNSTABLE_WHY = "el proyecto cambió mientras se miraba";
const WATCH_WHY = "no se pudo mirar el proyecto";

interface TreeState {
	readonly head: string | null;
	/** Every file with changes without a commit, and the fingerprint of what it had. Undefined: it could not be told. */
	readonly files: ReadonlyMap<string, string | undefined>;
}

interface Budget {
	readonly deadline: number;
	readonly maxBytes: number;
	readonly timeWhy: string;
	readonly bytesWhy: string;
	readonly charged: Map<string, number>;
	bytes: number;
}

/** Limits for one look at the project. Tests may shorten them; the defaults are the ones production uses. */
export interface WatchLimits {
	readonly ms?: number;
	readonly bytes?: number;
}

const budgetOf = (limits?: WatchLimits): Budget => {
	const ms = limits?.ms ?? GIT_MS;
	const bytes = limits?.bytes ?? MAX_TOTAL_BYTES;
	return {
		deadline: Date.now() + ms,
		maxBytes: bytes,
		timeWhy: ms === GIT_MS ? TIME_WHY : `mirar el proyecto tardó más de ${ms} ms`,
		bytesWhy: bytes === MAX_TOTAL_BYTES ? BYTES_WHY : `se leyeron más de ${bytes} bytes al mirar el proyecto`,
		charged: new Map(),
		bytes: 0,
	};
};

const TIMED_OUT = Symbol("timed-out");
async function withinDeadline<T>(work: Promise<T>, budget: Budget): Promise<T | typeof TIMED_OUT> {
	void work.catch(() => undefined);
	const left = budget.deadline - Date.now();
	if (left <= 0) return TIMED_OUT;
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<typeof TIMED_OUT>((resolve) => {
				timer = setTimeout(() => resolve(TIMED_OUT), left);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

interface Hashed {
	readonly hashes: Record<string, string>;
	/** Git blob sha1 of each file whose whole content was read, to compare it with a commit. */
	readonly blobs: Record<string, string>;
	readonly why: string | null;
}

/** One that is of one content alone: of a file too big, only its start is read. */
const sure = (hash: string | undefined): string | undefined => (hash === undefined || hash.endsWith(TRUNCATED) ? undefined : hash);

const budgetWhy = (budget: Budget): string | null => {
	if (budget.bytes > budget.maxBytes) return budget.bytesWhy;
	if (Date.now() >= budget.deadline) return budget.timeWhy;
	return null;
};

const normDir = (dir: string): string => {
	const full = resolve(dir).replace(/[\\/]+$/, "");
	return process.platform === "win32" ? full.toLowerCase() : full;
};

/** Reads and fingerprints the files, without blocking the event loop, within the snapshot's time and byte limits. */
async function hashFiles(dir: string, files: readonly string[], budget: Budget): Promise<Hashed> {
	// Null prototype so a file named __proto__ is an own key, not a prototype change.
	const hashes: Record<string, string> = Object.create(null) as Record<string, string>;
	const blobs: Record<string, string> = Object.create(null) as Record<string, string>;
	const base = normDir(dir);
	for (const rel of files) {
		const why = budgetWhy(budget);
		if (why) return { hashes, blobs, why };
		const full = resolve(dir, rel);
		const normFull = normDir(full);
		if (normFull !== base && !normFull.startsWith(`${base}\\`) && !normFull.startsWith(`${base}/`)) continue;
		try {
			const info = await withinDeadline(stat(full), budget);
			if (info === TIMED_OUT) return { hashes, blobs, why: budget.timeWhy };
			if (!info.isFile()) continue;
			const limit = Math.min(info.size, MAX_HASH_BYTES);
			const already = budget.charged.get(rel);
			if (already === undefined) {
				if (budget.bytes + limit > budget.maxBytes) return { hashes, blobs, why: budget.bytesWhy };
				budget.charged.set(rel, limit);
				budget.bytes += limit;
			} else if (limit > already) {
				const extra = limit - already;
				if (budget.bytes + extra > budget.maxBytes) return { hashes, blobs, why: budget.bytesWhy };
				budget.charged.set(rel, limit);
				budget.bytes += extra;
			}
			const sha = createHash("sha256");
			const blob = info.size <= MAX_HASH_BYTES ? createHash("sha1").update(`blob ${info.size}\0`) : null;
			const opening = open(full, "r");
			const opened = await withinDeadline(opening, budget);
			if (opened === TIMED_OUT) {
				void opening.then((handle) => handle.close()).catch(() => undefined);
				return { hashes, blobs, why: budget.timeWhy };
			}
			const handle = opened;
			let stuck = false;
			try {
				const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
				let offset = 0;
				while (offset < limit) {
					const whyNow = budgetWhy(budget);
					if (whyNow) return { hashes, blobs, why: whyNow };
					const toRead = Math.min(HASH_CHUNK_BYTES, limit - offset);
					const read = await withinDeadline(handle.read(buf, 0, toRead, offset), budget);
					if (read === TIMED_OUT) {
						stuck = true;
						return { hashes, blobs, why: budget.timeWhy };
					}
					const { bytesRead } = read;
					if (bytesRead <= 0) break;
					const piece = buf.subarray(0, bytesRead);
					sha.update(piece);
					blob?.update(piece);
					offset += bytesRead;
				}
			} finally {
				const closing = handle.close();
				if (stuck) void closing.catch(() => undefined);
				else await withinDeadline(closing, budget);
			}
			const suffix = info.size > MAX_HASH_BYTES ? TRUNCATED : "";
			hashes[rel] = `${info.size}:${sha.digest("hex").slice(0, 16)}${suffix}`;
			if (blob) blobs[rel] = blob.digest("hex");
		} catch (err) {
			if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") hashes[rel] = MISSING;
		}
	}
	return { hashes, blobs, why: null };
}

const sameMap = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean => {
	if (a.size !== b.size) return false;
	for (const [key, value] of a) if (b.get(key) !== value) return false;
	return true;
};

const sameHashes = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean => {
	const keys = Object.keys(a);
	if (keys.length !== Object.keys(b).length) return false;
	return keys.every((key) => a[key] === b[key]);
};

const samePaths = (a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>): boolean => {
	if (a.size !== b.size) return false;
	for (const key of a.keys()) if (!b.has(key)) return false;
	return true;
};

/** What the files here have that a commit has not: by path, and with the letter that git gives to each. Null when git does not say. */
async function against(git: GitAsync, head: string | null): Promise<Map<string, string> | null> {
	const listed = await git(...DIFF, head ?? EMPTY_TREE, "--");
	const loose = await git("ls-files", "--others", "--exclude-standard", "-z");
	if (listed === null || loose === null) return null;
	const fields = listed.split("\0");
	const found = new Map<string, string>();
	for (let at = 0; at + 1 < fields.length; at += 2) found.set(fields[at + 1]!, fields[at]!);
	// Taken out of git and still there: it was in the commit.
	for (const path of loose.split("\0")) if (path && !found.has(path)) found.set(path, "A");
	return found;
}

/** A repository without commits is not the same as git failing to read HEAD. */
async function headOf(git: GitAsync): Promise<Known<string | null>> {
	const commit = await git("rev-parse", "--verify", "--quiet", "HEAD^{commit}");
	if (commit !== null) return known(commit.trim() || null);
	if (git.late) return unknown("git no contestó a tiempo");
	const any = await git("rev-parse", "--verify", "--quiet", "HEAD");
	if (any !== null) return unknown("git no pudo leer HEAD");
	if (git.late) return unknown("git no contestó a tiempo");
	const sym = await git("symbolic-ref", "--quiet", "HEAD");
	if (git.late) return unknown("git no contestó a tiempo");
	return sym !== null ? known(null) : unknown("git no pudo leer HEAD");
}

/** A clean file taken out of the index but with the same content as the commit is not a change. */
async function withoutSameRemoved(
	git: GitAsync,
	head: string | null,
	changed: ReadonlyMap<string, string>,
	hashes: Readonly<Record<string, string>>,
	blobs: Readonly<Record<string, string>>,
	budget: Budget,
): Promise<{ readonly files: Map<string, string>; readonly why: string | null }> {
	const files = new Map<string, string>();
	for (const [path, status] of changed) {
		if (status === "D" && head && blobs[path] && hashes[path] !== MISSING && hashes[path] !== undefined) {
			const left = await git("rev-parse", `${head}:${path}`);
			const why = budgetWhy(budget);
			if (why) return { files, why };
			if (git.late) return { files, why: "git no contestó a tiempo" };
			if (left !== null && left.trim() === blobs[path]) continue;
		}
		files.set(path, status);
	}
	return { files, why: null };
}

type Attempt<T> = Known<T> | "changed";
type ChangeAttempt = PodaTreeSeen | { readonly unknown: string } | "changed";

async function stateAttempt(dir: string, git: GitAsync, budget: Budget): Promise<Attempt<TreeState>> {
	const inside = await git("rev-parse", "--is-inside-work-tree");
	const whyInside = budgetWhy(budget);
	if (whyInside) return unknown(whyInside);
	if (git.late) return unknown("git no contestó a tiempo");
	if (inside?.trim() !== "true") return unknown("la carpeta no es de git");
	const headKnown = await headOf(git);
	if (!headKnown.known) return headKnown;
	const head = headKnown.value;
	const changed = await against(git, head);
	if (!changed) return unknown(git.late ? "git no contestó a tiempo" : "git no contestó");
	if (changed.size > MAX_FILES) return unknown(`hay más de ${MAX_FILES} archivos con cambios`);
	const paths = [...changed.keys()];
	const first = await hashFiles(dir, paths, budget);
	if (first.why) return unknown(first.why);
	// Look once more at HEAD, the list and the fingerprints of what was listed.
	const headAgain = await headOf(git);
	if (!headAgain.known) return headAgain;
	const changedAgain = await against(git, headAgain.value);
	if (!changedAgain) return unknown(git.late ? "git no contestó a tiempo" : "git no contestó");
	if (headAgain.value !== head || !sameMap(changed, changedAgain)) return "changed";
	const second = await hashFiles(dir, paths, budget);
	if (second.why) return unknown(second.why);
	if (!sameHashes(first.hashes, second.hashes)) return "changed";
	const filtered = await withoutSameRemoved(git, head, changedAgain, second.hashes, second.blobs, budget);
	if (filtered.why) return unknown(filtered.why);
	return known({ head, files: new Map([...filtered.files.keys()].map((path) => [path, sure(second.hashes[path])])) });
}

async function stateOf(dir: string, git: GitAsync, budget: Budget): Promise<Known<TreeState>> {
	const first = await stateAttempt(dir, git, budget);
	if (first !== "changed") return first;
	const second = await stateAttempt(dir, git, budget);
	if (second !== "changed") return second;
	return unknown(UNSTABLE_WHY);
}

/** The same for the same commit and the same changes on top of it. */
const printOf = ({ head, files }: TreeState): string => `${head?.slice(0, 12) ?? "sin commits"}${files.size > 0 ? `+${shortHash([...files].map(([path, hash]) => [path, hash ?? null]).sort())}` : ""}`;

async function changesAttempt(before: TreeState, dir: string, git: GitAsync, budget: Budget): Promise<ChangeAttempt> {
	const after = await stateOf(dir, git, budget);
	if (!after.known) return { unknown: after.why };
	const since = await against(git, before.head);
	if (!since) return { unknown: git.late ? "git no contestó a tiempo" : "git no contestó" };
	const paths = [...new Set([...before.files.keys(), ...since.keys(), ...after.value.files.keys()])].sort();
	if (paths.length > 2 * MAX_FILES) return { unknown: "cambiaron demasiados archivos para mirarlos" };
	const first = await hashFiles(dir, paths, budget);
	if (first.why) return { unknown: first.why };
	// Look once more at the end: HEAD, the list and the fingerprints of what was listed.
	const headAgain = await headOf(git);
	if (!headAgain.known) return { unknown: headAgain.why };
	if (headAgain.value !== after.value.head) return "changed";
	// The final picture and the list against its HEAD must name the same files, after the same discards.
	const finalRaw = await against(git, after.value.head);
	if (!finalRaw) return { unknown: git.late ? "git no contestó a tiempo" : "git no contestó" };
	const final = await withoutSameRemoved(git, after.value.head, finalRaw, first.hashes, first.blobs, budget);
	if (final.why) return { unknown: final.why };
	if (!samePaths(after.value.files, final.files)) return "changed";
	const sinceAgain = await against(git, before.head);
	if (!sinceAgain) return { unknown: git.late ? "git no contestó a tiempo" : "git no contestó" };
	if (!sameMap(since, sinceAgain)) return "changed";
	const second = await hashFiles(dir, paths, budget);
	if (second.why) return { unknown: second.why };
	if (!sameHashes(first.hashes, second.hashes)) return "changed";
	for (const [path, hash] of after.value.files) {
		if (sure(second.hashes[path]) !== hash) return "changed";
	}
	const filtered = await withoutSameRemoved(git, before.head, sinceAgain, second.hashes, second.blobs, budget);
	if (filtered.why) return { unknown: filtered.why };
	const added: string[] = [], modified: string[] = [], deleted: string[] = [], unsure: string[] = [];
	for (const path of paths) {
		const is = sure(second.hashes[path]);
		const clean = !before.files.has(path);
		if (clean && since.has(path) && !filtered.files.has(path)) continue;
		const status = filtered.files.get(path) ?? since.get(path);
		// With no changes then, it was as in the commit, and now it is not.
		const was = clean ? (status === "A" ? MISSING : "as in the commit") : before.files.get(path);
		if (is === MISSING ? was === MISSING : was !== undefined && is === was) continue;
		if (is === MISSING) deleted.push(path);
		else if (was === MISSING) added.push(path);
		else if (clean || (was !== undefined && is !== undefined)) modified.push(path);
		else unsure.push(path);
	}
	const hashEntries: [string, string][] = [];
	for (const path of [...added, ...modified, ...deleted]) {
		const hash = second.hashes[path];
		if (hash !== undefined) hashEntries.push([path, hash]);
	}
	return {
		from: printOf(before),
		to: printOf(after.value),
		added,
		modified,
		deleted,
		...(unsure.length > 0 ? { unsure } : {}),
		// Object.fromEntries keeps __proto__ as an own key in a plain object, the shape the record stores.
		...(hashEntries.length > 0 ? { fileHashes: Object.fromEntries(hashEntries) } : {}),
	};
}

async function changesSince(before: TreeState, dir: string, git: GitAsync, budget: Budget): Promise<PodaTreeSeen | { readonly unknown: string }> {
	const first = await changesAttempt(before, dir, git, budget);
	if (first !== "changed") return first;
	const second = await changesAttempt(before, dir, git, budget);
	if (second !== "changed") return second;
	return { unknown: UNSTABLE_WHY };
}

/** Looks at the project now; what it gives back says what changed since. Neither ever throws. */
export async function watchTree(dir: string, limits?: WatchLimits): Promise<() => Promise<NonNullable<PodaDelegationRecord["seen"]>>> {
	const guard = async <T>(work: () => Promise<T>, failed: (why: string) => T): Promise<T> => {
		try {
			return await work();
		} catch {
			return failed(WATCH_WHY);
		}
	};
	const snapshot = (): Promise<Known<TreeState>> =>
		guard(async () => {
			const budget = budgetOf(limits);
			const git = await gitInAsync(dir, () => budget.deadline - Date.now());
			return stateOf(dir, git, budget);
		}, unknown);
	const before = await snapshot();
	return async () => {
		if (!before.known) return { unknown: before.why };
		return guard<NonNullable<PodaDelegationRecord["seen"]>>(
			async () => {
				const budget = budgetOf(limits);
				const git = await gitInAsync(dir, () => budget.deadline - Date.now());
				return changesSince(before.value, dir, git, budget);
			},
			(why) => ({ unknown: why }),
		);
	};
}
