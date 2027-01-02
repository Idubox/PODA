/**
 * PODA terminal — captures the current disk observation for `decideVerification` (#872):
 *   - Measures open writers BEFORE and AFTER the snapshot, plus any writer that opened & closed
 *     within the snapshot interval (B9). Unreadable writers -> blocked.
 *   - A complete asynchronous snapshot supplies `kind: "complete"`, `treeDigest`, and `currentCodeHashes`.
 *   - A failed/incomplete async snapshot supplies `kind: "unreadable"` (B15: never stale, never verified).
 *   - A quick bounded sync walk supplies `kind: "quick"` (can revoke on drift, NEVER grants verified).
 *   - Screen views share one in-flight asynchronous snapshot per query (`evidenceNowOptionsAsync`).
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { PodaDelegationRecord } from "./delegations.js";
import { captureFileSnapshot, computeCodePathsDigestSync, type CaptureOptions, type FileSnapshot } from "./file-evidence.js";
import { fileKey } from "./file-key.js";
import type { EvidenceStageOptions } from "./learning.js";
import { hashTaskFiles, projectOpenWriters, writersOpenedInWindow, type PodaTaskStore, type ReconcileProbe } from "./task-recovery.js";
import type { VerificationObservationInput } from "./verification-decision.js";

/** A project in the record of all of them: tells one from another and does not say its path. */
export const projectKey = (workingDir: string): string =>
	createHash("sha256")
		.update(process.platform === "win32" ? resolve(workingDir).toLowerCase() : resolve(workingDir))
		.digest("hex")
		.slice(0, 12);

const IN_FLIGHT_SNAPSHOTS = new Map<string, Promise<FileSnapshot>>();

function dirCacheKey(workingDir: string): string {
	const abs = resolve(workingDir);
	return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/**
 * Shared asynchronous snapshot per project query: concurrent callers (e.g. `/resultados` invoking
 * `resultsSummary` + `tasksSummary`) share a single full disk snapshot without duplicating I/O.
 */
export function sharedProjectSnapshot(workingDir: string, captureOpts: CaptureOptions = {}): Promise<FileSnapshot> {
	const hasCustom =
		captureOpts.limits !== undefined ||
		captureOpts.salt !== undefined ||
		captureOpts.gitRunner !== undefined ||
		captureOpts.isCloudPlaceholder !== undefined ||
		captureOpts.afterWalk !== undefined;
	if (hasCustom) {
		return captureFileSnapshot(workingDir, captureOpts);
	}
	const key = dirCacheKey(workingDir);
	const existing = IN_FLIGHT_SNAPSHOTS.get(key);
	if (existing) return existing;
	const promise = captureFileSnapshot(workingDir).finally(() => {
		if (IN_FLIGHT_SNAPSHOTS.get(key) === promise) IN_FLIGHT_SNAPSHOTS.delete(key);
	});
	IN_FLIGHT_SNAPSHOTS.set(key, promise);
	return promise;
}

export interface EvidenceReadExtras {
	readonly store?: PodaTaskStore | null;
	readonly probe?: ReconcileProbe;
}

/**
 * Strictly bounded synchronous pre-check for UI responsiveness (#872 Findings #1 & #17, B9).
 * NEVER supplies `kind: "complete"` or `treeDigest`, so it can REVOKE verification on drift,
 * NEVER grant bare «verificado». Never throws.
 */
export function evidenceNowOptions(
	history: readonly PodaDelegationRecord[],
	workingDir: string,
	events: NonNullable<EvidenceStageOptions["events"]> = [],
	extras: EvidenceReadExtras = {},
): EvidenceStageOptions {
	const project = projectKey(workingDir);
	const files = new Set<string>();
	let latestAuditGeneratedRoots: readonly string[] | undefined;
	let hasPathsDigest = false;
	for (const record of history) {
		if (record.project && record.project !== project) continue;
		for (const file of Object.keys(record.evidence?.hashes ?? {})) files.add(file);
		for (const file of Object.keys(record.testRevision ?? {})) files.add(file);
		if (record.evidence?.pathsDigest) {
			hasPathsDigest = true;
			latestAuditGeneratedRoots = record.evidence.generatedRoots;
		}
	}
	const writersBefore = projectOpenWriters(workingDir, extras.store, extras.probe ? { probe: extras.probe } : {});
	const startMs = Date.now();
	let currentHashes: Readonly<Record<string, string>> = {};
	try {
		if (files.size > 0) {
			currentHashes = hashTaskFiles(workingDir, [...files], { maxMs: 80, maxTotalBytes: 4 * 1024 * 1024 });
		}
	} catch {
		// Unread: quick walk cannot confirm.
	}
	let currentPathsDigest: string | undefined;
	if (hasPathsDigest) {
		try {
			const digest = computeCodePathsDigestSync(workingDir, {
				maxMs: 80,
				maxEntries: 5_000,
				skipGenerated: new Set(latestAuditGeneratedRoots ?? []),
			});
			if (digest !== null) currentPathsDigest = digest;
		} catch {
			// Leave undefined if quick walk failed.
		}
	}
	const endMs = Date.now();
	const writersAfter = projectOpenWriters(workingDir, extras.store, extras.probe ? { probe: extras.probe } : {});
	const writersDuring = writersOpenedInWindow(workingDir, startMs, endMs, extras.store);
	const openWritersUnknown = writersBefore.unknown || writersAfter.unknown || writersDuring.unknown;
	const detail = writersBefore.detail ?? writersAfter.detail ?? writersDuring.detail;

	const observation: VerificationObservationInput = {
		kind: "quick",
		project,
		currentHashes,
		...(currentPathsDigest !== undefined ? { pathsDigest: currentPathsDigest } : {}),
		...(writersBefore.writerNames.length > 0 ? { openWritersBefore: writersBefore.writerNames } : {}),
		...(writersAfter.writerNames.length > 0 ? { openWritersAfter: writersAfter.writerNames } : {}),
		...(writersDuring.writers.length > 0 ? { writersOpenedDuring: writersDuring.writers } : {}),
		...(openWritersUnknown ? { openWritersUnknown: true, ...(detail ? { openWritersDetail: detail } : {}) } : {}),
	};

	const hasOpen = writersBefore.writers.length > 0 || writersAfter.writers.length > 0 || writersDuring.writers.length > 0;
	return {
		project,
		currentHashes,
		...(currentPathsDigest !== undefined ? { currentPathsDigest } : {}),
		...(hasOpen ? { hasOpenProjectWriters: true } : {}),
		...(openWritersUnknown ? { openWritersUnknown: true } : {}),
		...(events.length ? { events } : {}),
		observation,
	};
}

/**
 * Full asynchronous post-audit verification reader (#872 Finding #1, B9, B15):
 *   - Measures open writers BEFORE and AFTER the snapshot, plus writers opened & closed DURING it.
 *   - Captures a complete snapshot (shared per query) and supplies `kind: "complete"` + `treeDigest`
 *     + `currentCodeHashes` ONLY when 100% complete.
 *   - When incomplete or failed, supplies `kind: "unreadable"` (B15: never stale, never verified).
 */
export async function evidenceNowOptionsAsync(
	history: readonly PodaDelegationRecord[],
	workingDir: string,
	events: NonNullable<EvidenceStageOptions["events"]> = [],
	captureOpts: CaptureOptions = {},
	extras: EvidenceReadExtras = {},
): Promise<EvidenceStageOptions> {
	const project = projectKey(workingDir);
	const files = new Set<string>();
	for (const record of history) {
		if (record.project && record.project !== project) continue;
		for (const file of Object.keys(record.evidence?.hashes ?? {})) files.add(file);
		for (const file of Object.keys(record.testRevision ?? {})) files.add(file);
	}
	const writersBefore = projectOpenWriters(workingDir, extras.store, extras.probe ? { probe: extras.probe } : {});
	const startMs = Date.now();
	let snap: FileSnapshot | null = null;
	try {
		snap = await sharedProjectSnapshot(workingDir, captureOpts);
	} catch {
		snap = null;
	}
	const endMs = Date.now();
	const writersAfter = projectOpenWriters(workingDir, extras.store, extras.probe ? { probe: extras.probe } : {});
	const writersDuring = writersOpenedInWindow(workingDir, startMs, endMs, extras.store);
	const openWritersUnknown = writersBefore.unknown || writersAfter.unknown || writersDuring.unknown;
	const detail = writersBefore.detail ?? writersAfter.detail ?? writersDuring.detail;
	const hasOpen = writersBefore.writers.length > 0 || writersAfter.writers.length > 0 || writersDuring.writers.length > 0;

	if (snap && snap.complete) {
		const codeByKey = new Map<string, string>();
		for (const [p, e] of snap.code.entries()) codeByKey.set(fileKey(p), e.hash);
		const currentHashes = Object.fromEntries([...files].map((f) => [f, codeByKey.get(fileKey(f)) ?? "missing"]));
		const currentCodeHashes = Object.fromEntries([...snap.code.entries()].map(([p, e]) => [p, e.hash]));
		const currentOperative = [...snap.operative.keys()].sort();
		const observation: VerificationObservationInput = {
			kind: "complete",
			project,
			treeDigest: snap.treeDigest,
			pathsDigest: snap.pathsDigest,
			currentHashes,
			currentCodeHashes,
			...(writersBefore.writerNames.length > 0 ? { openWritersBefore: writersBefore.writerNames } : {}),
			...(writersAfter.writerNames.length > 0 ? { openWritersAfter: writersAfter.writerNames } : {}),
			...(writersDuring.writers.length > 0 ? { writersOpenedDuring: writersDuring.writers } : {}),
			...(openWritersUnknown ? { openWritersUnknown: true, ...(detail ? { openWritersDetail: detail } : {}) } : {}),
			...(currentOperative.length > 0 ? { currentOperative } : {}),
			...(snap.sensitive.size > 0 ? { currentSensitiveCheckedByMetadata: snap.sensitive.size } : {}),
		};
		return {
			project,
			currentHashes,
			currentTreeDigest: snap.treeDigest,
			currentPathsDigest: snap.pathsDigest,
			...(hasOpen ? { hasOpenProjectWriters: true } : {}),
			...(openWritersUnknown ? { openWritersUnknown: true } : {}),
			...(events.length ? { events } : {}),
			observation,
		};
	}

	// B15: Snapshot unreadable or incomplete -> `kind: "unreadable"`, NEVER stale, NEVER unchanged, NEVER verified.
	const observation: VerificationObservationInput = {
		kind: "unreadable",
		project,
		...(snap && snap.reasons.length > 0 ? { unreadableReasons: snap.reasons } : {}),
		...(snap && snap.reasonDetails.length > 0 ? { unreadableDetails: snap.reasonDetails } : {}),
		...(writersBefore.writerNames.length > 0 ? { openWritersBefore: writersBefore.writerNames } : {}),
		...(writersAfter.writerNames.length > 0 ? { openWritersAfter: writersAfter.writerNames } : {}),
		...(writersDuring.writers.length > 0 ? { writersOpenedDuring: writersDuring.writers } : {}),
		...(openWritersUnknown ? { openWritersUnknown: true, ...(detail ? { openWritersDetail: detail } : {}) } : {}),
	};
	return {
		project,
		snapshotIncomplete: true,
		...(hasOpen ? { hasOpenProjectWriters: true } : {}),
		...(openWritersUnknown ? { openWritersUnknown: true } : {}),
		...(events.length ? { events } : {}),
		observation,
	};
}
