/**
 * PODA terminal — durable, CLI-independent task persistence and safe recovery.
 *
 * Adapts three targeted principles without external runtimes or dependencies:
 *   - Write-once original brief + append-only event log + compact checkpoint (Dracula-inspired).
 *   - Structural compatibility fingerprint & per-part drift check before resuming (Borg-inspired).
 *   - Compact recovery packet + on-demand detail reader so a 17-hour task does not resend 17 hours of chat.
 *
 * Zero LLM calls, zero writes per token, secret-redacted, honors PODA_DISABLE_MEMORY=1,
 * never auto-retries uncertain/side-effecting operations, never overwrites user edits.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { renameOver } from "../../json-file.js";
import { getIduHome } from "../../config-defaults.js";
import { safeGitEnv } from "../../git-safe.js";
import { askStartTime, linuxProcessStart, parseStart, sameStart, startText, windowsPowerShell, type ProcessStart } from "../../process-start.js";
import { redactSecretsInText } from "../../security-scan.js";
import { readPackageVersion } from "../../version.js";
import { turnLink, type PodaTurnLink } from "./intent.js";
import type { FileEvidenceState, SerializedBaseline } from "./file-evidence.js";
import {
	decideVerification,
	isFullRevision,
	isTestName,
	normVerificationFile,
	parseVerificationScope,
	revisionCoversFiles,
	sawFiles,
	TEST_SCRIPT_RE,
	testScopeIncludes,
	type VerificationAuditInput,
	type VerificationBaselineInput,
	type VerificationInput,
	type VerificationObservationInput,
	type VerificationTestInput,
	type VerificationVerdict,
} from "./verification-decision.js";
import { podaProjectMemoryFile, podaProjectMemoryRoot } from "./project-memory.js";
import { isSensitivePath, safeInspectEntrySync, safeReadProjectFileSync } from "./safe-read.js";
import {
	allPieces, choosePieces, clip, knownBy, labelsIn, marksOf, PACKET_LIMIT_CHARS, readTaskLog, REPLIES_TOTAL_CHARS, sayMessage, sayNumbers, unanswered, unconfirmed, whyGone,
	type ModelReply, type OpenRef, type Pieces, type ReplyRef, type TaskLog, type UserMessage,
} from "./task-context.js";

export const TASK_FORMAT_VERSION = 1;
export const MAX_STORED_TASKS = 20;
export const MAX_EVENTS_BYTES = 2 * 1024 * 1024;
export const MAX_CHECKPOINT_OPS = 40;
export const MAX_CHECKPOINT_FILES = 60;
export const MAX_CHECKPOINT_TESTS = 30;
/** Failed checks still pending, kept apart from the rolling list of recent checks so they cannot be pushed out. */
export const MAX_PENDING_FAILURES = 20;
export const MAX_HASH_BYTES = 64 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
/** Settled live messages kept in the checkpoint; the ones still pending are always kept. */
const MAX_SETTLED_LIVE = 40;
const MAX_SETTLED_IDS = 500;
export type LiveMessageState =
	| "queued"
	| "dispatching"
	| "mcp_returned"
	| "cli_received"
	| "uncertain"
	| "recovered"
	| "cancelled";

export interface TaskLiveMessage {
	readonly id: string;
	readonly seq: number;
	readonly text: string;
	readonly critico: boolean;
	readonly state: LiveMessageState;
	/** SHA-256 prefix of receipt/uuid (never raw HMAC token). */
	readonly receiptHash?: string;
	readonly turnId?: string;
	readonly at: string;
	readonly updatedAt: string;
	readonly note?: string;
}

export const LIVE_MSG_RANK: Readonly<Record<LiveMessageState, number>> = {
	queued: 0,
	dispatching: 1,
	mcp_returned: 2,
	uncertain: 2,
	recovered: 3,
	cancelled: 3,
	cli_received: 4,
};
/**
 * An event that gives up on the lock is lost, and the lock is held for some milliseconds: only a stuck one is not waited for. This is how
 * long the same owner may keep it; while it passes from one to another the others are getting on, and the wait goes on up to so many times it.
 */
const LOCK_WAIT_MS = 1_000;
const LOCK_BUSY_TIMES = 5;
const STALE_LOCK_MS = 10_000;
/** A lock without an owner is only seen on disks without hard links, or left by an earlier version that died writing it. */
const EMPTY_LOCK_MS = 10 * 60_000;
const RENAME_RETRIES = 6;
const RENAME_RETRY_MS = 15;
const GIT_TIMEOUT_MS = 3_000;

export type TaskLifecycleState = "active" | "interrupted" | "suspended" | "cancelled" | "completed";
export type TaskEvidenceState = "verified" | "partial" | "declared_only" | "failed_checks" | "none";
export type OperationState =
	| "not_started"
	| "started"
	| "completed"
	| "failed"
	| "unknown"
	| "pending_approval"
	| "cancelled";
export type OperationSafety = "readonly" | "idempotent" | "never";
export type TaskTurnKind = "new_task" | "continuation" | "correction" | "goal_change" | "retry" | "subtask";
export type CompatibilityVerdict = "compatible" | "partial_drift" | "incompatible";

import { effectiveTask } from "./task-sources.js";

export interface TaskAuthorization {
	readonly grantSeq?: number;
	readonly temporary?: boolean;
	/** Granted for one time: it ends with the next message of the user, and `expired` says that it ended that way. */
	readonly once?: boolean;
	readonly expired?: boolean;
	readonly projected?: boolean;
	readonly id: string;
	readonly scope: string;
	readonly grantedAt: string;
	readonly revokedAt?: string;
	/** For a file: which one it was when it was granted (`task-sources.ts`). */
	readonly mark?: string;
}

export interface TaskOperation {
	readonly id: string;
	readonly label: string;
	readonly kind: string;
	readonly safety: OperationSafety;
	readonly state: OperationState;
	readonly runId?: string | null;
	readonly pid?: number | null;
	readonly pidStartedAt?: string | null;
	readonly runnerPid?: number | null;
	readonly runnerPidStartedAt?: string | null;
	readonly slot?: string | null;
	readonly harness?: string | null;
	readonly model?: string | null;
	readonly writes?: boolean;
	readonly files?: readonly string[];
	/** MCP servers handed directly to the agent when it started. */
	readonly deliveredServers?: readonly string[];
	/** MCP servers the CLI confirmed it received. */
	readonly confirmedServers?: readonly string[];
	readonly startedAt: string;
	readonly updatedAt: string;
	readonly note?: string;
	readonly authorizationId?: string;
	readonly dedupKey?: string;
	/** Contract for operations with an effect on one project file, relative to the project. */
	readonly effect?: { readonly file: string; readonly before: string; readonly after: string };
	/** rejected: never reached an effect; failed: known failure. */
	readonly outcome?: "rejected" | "failed";
	/** Its stop was not confirmed: it may still be running and writing. */
	readonly endUnconfirmed?: true;
	/** It ended without PODA looking at the project again: `files` may not be all that it changed. */
	readonly filesUncertain?: true;
	/** Content-based file evidence state for this operation (#872). */
	readonly evidenceState?: FileEvidenceState;
	/** Reasons why observation lacked complete evidence, if any. */
	readonly evidenceReasons?: readonly string[];
	/** Machine capture reason codes (e.g. `cloud_dehydrated`, `submodule_incomplete`). */
	readonly captureReasons?: readonly string[];
	/** Count of sensitive files changed during this operation (never names them). */
	readonly sensitiveChanged?: number;
	/** Protected `.git` / `.idu` config files changed. */
	readonly gitProtectedChanged?: readonly string[];
	/** Nested git repositories / submodules changed (out of scope; blocks verification, #872 B10). */
	readonly nestedReposChanged?: readonly string[];
	/** True when ignore rules (.gitignore, info/exclude, core.excludesFile) drifted with excluded roots (#872 B10). */
	readonly ignoreRulesChanged?: boolean;
	/** Gitignored generated roots changed (e.g. `dist/`). */
	readonly generatedChanged?: readonly string[];
	/** Declared operative paths observed outside code (`treeDigest`). */
	readonly operative?: readonly string[];
	/** Declared operative paths whose digest changed. */
	readonly operativeChanged?: readonly string[];
	/** Count of changed code files without structured CLI attribution. */
	readonly unattributedCount?: number;
	/** Commit range annotation if HEAD moved during this operation. */
	readonly commits?: { readonly from: string | null; readonly to: string | null };
	/** True when incomplete evidence, sensitive change, or protected git change blocks verification. */
	readonly blocksVerification?: boolean;
}

export interface TaskTestResult {
	readonly scope?: string;
	/** Files the check covered; an empty list means the whole project. */
	readonly files?: readonly string[];
	readonly name: string;
	readonly ok: boolean;
	readonly at: string;
	readonly detail?: string;
	/** Content of the files that the task had touched, as the check saw them. */
	readonly revision?: Readonly<Record<string, string>>;
	readonly treeDigest?: string;
	readonly pathsDigest?: string;
	readonly evidenceComplete?: boolean;
	readonly blocksVerification?: boolean;
	readonly treeUnchangedDuring?: boolean;
	readonly noWritersDuring?: boolean;
}

export interface TaskDecision {
	readonly id: string;
	readonly prompt: string;
	readonly resolved: boolean;
	readonly resolution?: string;
	readonly at: string;
}

export interface TaskSpend {
	readonly input: number | null;
	readonly output: number | null;
	readonly cacheRead: number | null;
	/** API-equivalent USD reported by CLI/catalog — never mixed with billed subscription money. */
	readonly apiEquivUsd: number | null;
	/** Known directly billed USD, or null when unknown (subscription/unreported). */
	readonly billedUsd: number | null;
}

export interface TaskFingerprint {
	readonly workingDir: string;
	readonly gitBranch: string | null;
	readonly gitHead: string | null;
	readonly changedFiles: readonly string[];
	/** All uncommitted files seen, when `changedFiles` was capped for the packet. */
	readonly changedFilesTotal?: number;
	readonly fileHashes: Readonly<Record<string, string>>;
	readonly podaVersion: string;
	readonly formatVersion: number;
	readonly orchestrator: { readonly cli: string; readonly model: string; readonly effort: string } | null;
	readonly tools: readonly string[];
	readonly agents: readonly string[];
	readonly permissions?: string;
}

/**
 * One constraint of a task: who said it and whether it still holds. A revoked one is kept, marked: that way nothing that
 * only repeats an old text (a receipt, the brief) can bring it back, and cancelling its revocation can.
 */
export interface TaskConstraint {
	readonly id: string;
	readonly text: string;
	/** `event:<seq>`, `live:<message id>` or `parent:<task id>`; more than one when it was said again. */
	readonly origins: readonly string[];
	readonly state: "active" | "revoked";
	readonly scope: "task" | "inherited";
	readonly revokedBy?: string;
	/** Words of the user that may ask to lift it without naming it exactly. It still holds until that is clear. */
	readonly unclear?: { readonly by: string; readonly text: string };
}

export interface TaskCheckpoint {
	readonly id: string;
	/** Optional logical conversation identifier shared across tasks and CLI switches. */
	readonly conversationId?: string;
	/** Optional parent task identifier when this task is an explicit subtask inheriting applicable parent constraints. */
	readonly parentTaskId?: string;
	readonly title: string;
	readonly formatVersion: number;
	readonly state: TaskLifecycleState;
	readonly evidence: TaskEvidenceState;
	readonly projectDir: string;
	readonly originalBriefHash: string;
	readonly originalBriefChars: number;
	readonly briefPreview: string;
	readonly currentGoal: string;
	/** Texts of the active `constraintItems`, always derived from them. */
	readonly constraints: readonly string[];
	/** Absent only in a checkpoint of an earlier version, where `constraints` is all there is. */
	readonly constraintItems?: readonly TaskConstraint[];
	readonly corrections: readonly string[];
	readonly instructions: readonly string[];
	readonly authorizations: readonly TaskAuthorization[];
	readonly operations: readonly TaskOperation[];
	readonly files: readonly string[];
	readonly tests: readonly TaskTestResult[];
	/** Checks that failed and have not been covered by a later passing check. Bounded. */
	readonly pendingFailures?: readonly TaskTestResult[];
	readonly agents: readonly string[];
	readonly decisions: readonly TaskDecision[];
	readonly spend: TaskSpend;
	readonly orchestrator: { readonly cli: string; readonly model: string; readonly effort: string } | null;
	readonly sessionRef?: { readonly cli: string; readonly id: string } | null;
	readonly lastVerifiedState: string | null;
	readonly declaredNotes: readonly string[];
	readonly nextAction: string | null;
	readonly fingerprint?: TaskFingerprint;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly lastEventSeq: number;
	readonly recoveredCount?: number;
	readonly recoveryChars?: number;
	readonly persistenceError?: string;
	readonly liveMessages?: readonly TaskLiveMessage[];
	/** Settled messages no longer listed in `liveMessages`: a late receipt of one is not a new message. */
	readonly liveSettled?: readonly string[];
	/** Last error or anomaly since the task last went on well. History, never the next action. */
	readonly lastProblem?: { readonly note: string; readonly at: string } | null;
}

export type TaskEventType =
	| "task_start"
	| "instruction"
	| "correction"
	| "goal_change"
	| "constraint"
	| "constraint_revoked"
	| "authorization"
	| "authorization_revoked"
	| "live_msg"
	| "op_update"
	| "test"
	| "decision"
	| "decision_resolved"
	| "anomaly"
	| "state"
	| "declared"
	| "verified"
	| "audit"
	| "evidence_reconciled"
	| "spend"
	| "transfer"
	| "error"
	| "recovered";

export interface TaskEvent {
	readonly seq: number;
	readonly at: string;
	readonly taskId: string;
	readonly type: TaskEventType;
	readonly dedupHash?: string;
	readonly data: Record<string, unknown>;
}

interface StoredCheckpointFile {
	readonly formatVersion: number;
	readonly projectDir: string;
	readonly activeTaskId: string | null;
	readonly updatedAt: string;
	readonly tasks: readonly TaskCheckpoint[];
}

export interface TaskWriteOutcome {
	readonly ok: boolean;
	readonly error?: string;
	readonly skipped?: boolean;
	/** Number of the event, also when it was the same as the last one and was not written again. */
	readonly seq?: number;
	/** True when the event is durable in the log, also if the checkpoint write failed. */
	readonly logged?: boolean;
}

export interface RunProcessSnapshot {
	readonly runId: string;
	readonly status: string;
	readonly pid?: number | null;
	readonly pidStartedAt?: string | null;
	readonly runnerPid?: number | null;
	readonly runnerPidStartedAt?: string | null;
	readonly resultSummary?: string | null;
	readonly exitCode?: number | null;
}

export interface ReconcileProbe {
	readRun?(runId: string): RunProcessSnapshot | null;
	isPidAlive?(pid: number): boolean;
	readProcessStart?(pid: number): ProcessStart | null;
	checkIdempotentState?(op: TaskOperation): "done" | "missing" | "unknown";
	readFileState?(file: string): string | null;
}

export interface ReconcileResult {
	readonly opId: string;
	readonly priorState: OperationState;
	readonly resolvedState: OperationState;
	readonly safety: OperationSafety;
	readonly status:
		| "already_completed"
		| "failed"
		| "still_running"
		| "pid_reused"
		| "revoked"
		| "needs_decision"
		| "can_retry";
	readonly canRetry: boolean;
	readonly reason: string;
}

export interface CompatibilityReport {
	readonly verdict: CompatibilityVerdict;
	readonly validParts: readonly string[];
	readonly reevaluateParts: readonly string[];
	readonly warnings: readonly string[];
	readonly neverOverwrite: readonly string[];
	readonly quotaAlternatives?: readonly string[];
}

/** Something that a message names and that several answers have. `says`: what each of them says, short, in the order of `replies`. */
export interface AmbiguousRef {
	readonly seq: number;
	readonly label: string;
	readonly replies: readonly number[];
	readonly says: readonly string[];
}

/** What PODA can check of a packet: which messages of the user are in it. Not which of them still hold. */
export interface PacketCompleteness {
	readonly status: "complete" | "incomplete";
	/** Messages of the user that had to go in it. */
	readonly messages: number;
	readonly omitted: readonly number[];
	readonly partial: readonly { readonly seq: number; readonly missing: number }[];
	readonly omittedChars: number;
	/** Options that a message names and nothing here explains. The message being sent is #0. */
	readonly openRefs: readonly OpenRef[];
	/** References that could mean more than one earlier answer: asked before sending. */
	readonly ambiguousRefs?: readonly AmbiguousRef[];
	/** What else is missing that may bind: revoked authorizations, uncertain operations… */
	readonly gaps: readonly string[];
	/** What the packet would take with everything. */
	readonly fullChars: number;
	/** The same, in words for the user. Empty when it is complete. */
	readonly told: readonly string[];
}

export interface RecoveryPacket {
	readonly taskId: string;
	readonly mode: "native" | "poda";
	readonly text: string;
	readonly visibleToUser: readonly string[];
	readonly onDemand: {
		readonly briefChars: number;
		readonly eventCount: number;
		readonly files: number;
		readonly tests: number;
		readonly agents: number;
	};
	readonly unrecoverable: readonly string[];
	readonly sentChars: number;
	readonly estimatedTokens: number;
	readonly fullBriefChars: number;
	readonly omittedBriefChars: number;
	/** Active constraints that PODA recognized. In `text`, unless `completeness` says that some do not fit. */
	readonly criticalConstraints: readonly string[];
	readonly completeness: PacketCompleteness;
	readonly compatibility: CompatibilityReport;
	readonly reconciledOps: readonly ReconcileResult[];
	/** Authoritative verification verdict computed on demand via `decideVerification` (#872). */
	readonly verdict?: VerificationVerdict;
}

const NON_DEDUP_EVENTS = new Set<TaskEventType>(["spend", "recovered", "test", "transfer"]);

export interface PodaTaskStoreOptions {
	readonly root?: string;
	readonly disableMemory?: boolean;
	readonly writeFile?: (path: string, content: string) => void;
	readonly appendFile?: (path: string, content: string) => void;
	readonly renameFile?: (from: string, to: string) => void;
	readonly readFile?: (path: string) => string;
	readonly now?: () => number;
	/** Lock thresholds, injectable for tests. */
	readonly lockStaleMs?: number;
	readonly lockWaitMs?: number;
	/** Test seam: runs after a stale lock is checked and before it is taken over. */
	readonly lockBeforeTakeover?: () => void;
	/** Test seam: runs under the takeover guard after it is held and before the lock is read again. */
	readonly lockBeforeGuardCheck?: () => void;
	/** Test seam: runs right after the no-hard-link fallback wrote the lock and before its owner is checked. */
	readonly lockAfterWrite?: () => void;
	/** Test seam: how a new lock is linked; throwing EPERM simulates a disk without hard links. */
	readonly linkFile?: (existingPath: string, newPath: string) => void;
}

let ownStartCache: ProcessStart | null = process.platform === "linux" ? linuxProcessStart(process.pid) : null;
let ownStartAsked = ownStartCache !== null;
/** Exact owner tokens of this process whose release failed (synchronous locks: a leftover one is abandoned). Never one still at work. */
const ownLockTokens = new Set<string>();
/** This process's start, asked once in the background so the normal uncontended lock path never waits for it. */
function ownProcessStart(): ProcessStart | null {
	if (!ownStartAsked) {
		ownStartAsked = true;
		void askStartTime(process.pid).then((start) => {
			if (start !== null) ownStartCache = start;
		}, () => undefined);
	}
	return ownStartCache;
}

/**
 * The same reading as askStartTime, synchronously: only used when a lock is already contended and stale. `clock`: as a time
 * of the day, which the date of a file can be compared with; Linux gives another thing by default.
 */
function processStartSync(pid: number, clock = false): ProcessStart | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (process.platform === "linux" && !clock) return linuxProcessStart(pid);
	if (process.platform === "win32") {
		const run = spawnSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`], { encoding: "utf8", timeout: 3_000, windowsHide: true });
		return run.status === 0 ? parseStart((run.stdout ?? "").trim()) : null;
	}
	const run = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 3_000, windowsHide: true, env: { ...process.env, LC_ALL: "C" } });
	return run.status === 0 ? parseStart((run.stdout ?? "").trim()) : null;
}

interface PathSnapshot {
	readonly present: boolean;
	readonly raw: string | null;
	readonly mtimeMs: number;
	readonly isFile: boolean;
}

/** Content and date of a lock read from the same descriptor: no other file can slip between the two reads. */
function readPathSnapshot(path: string): PathSnapshot {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const stat = fstatSync(fd);
		if (!stat.isFile()) return { present: true, raw: null, mtimeMs: stat.mtimeMs, isFile: false };
		const size = Math.min(Math.max(0, stat.size), 64 * 1024);
		const buffer = Buffer.alloc(size);
		let total = 0;
		while (total < size) {
			const got = readSync(fd, buffer, total, size - total, total);
			if (got <= 0) break;
			total += got;
		}
		return { present: true, raw: buffer.subarray(0, total).toString("utf8"), mtimeMs: stat.mtimeMs, isFile: true };
	} catch {
		return { present: false, raw: null, mtimeMs: 0, isFile: false };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Already closed.
			}
		}
	}
}

function pidExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

interface LockOwner {
	readonly pid: number;
	readonly id: string;
	readonly start: ProcessStart | null;
}

/** `pid:uuid` (old format) or `pid:uuid|start`. Anything else is not an owner we can judge. */
function parseLockOwner(raw: string): LockOwner | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const bar = trimmed.indexOf("|");
	const head = bar >= 0 ? trimmed.slice(0, bar) : trimmed;
	const startPart = bar >= 0 ? trimmed.slice(bar + 1) : "";
	const colon = head.indexOf(":");
	const pidText = colon >= 0 ? head.slice(0, colon) : head;
	const id = colon >= 0 ? head.slice(colon + 1) : "";
	const pid = Number(pidText);
	if (!id || !Number.isSafeInteger(pid) || pid <= 0 || String(pid) !== pidText) return null;
	return { pid, id, start: startPart ? parseStart(startPart) : null };
}

/** Whether the recorded owner is gone or its pid now belongs to another process. Unknown means not stale. */
function lockOwnerIsStale(raw: string, mtimeMs: number): boolean {
	const owner = parseLockOwner(raw);
	if (!owner) return false;
	if (!pidExists(owner.pid)) return true;
	const actual = processStartSync(owner.pid, owner.start === null);
	if (actual === null) return false;
	if (owner.start !== null) return sameStart(owner.start, actual) === false;
	// Old format: a live pid whose process began after the lock was written is a reused pid.
	// Disks may report timestamps with two-second granularity on Windows, so the margin must cover it.
	return typeof actual === "number" && Number.isFinite(actual) && actual > mtimeMs + (process.platform === "win32" ? 2_500 : 1_000);
}

/** Owners found alive, for a while: asking the system may take seconds, and the screen waits for it. */
const aliveOwners = new Map<string, number>();
const ALIVE_OWNER_MS = 10_000;
function ownerIsStale(raw: string, mtimeMs: number): boolean {
	if (Date.now() - (aliveOwners.get(raw) ?? 0) < ALIVE_OWNER_MS) {
		const owner = parseLockOwner(raw);
		return owner !== null && !pidExists(owner.pid);
	}
	const stale = lockOwnerIsStale(raw, mtimeMs);
	if (stale) aliveOwners.delete(raw);
	else {
		if (aliveOwners.size > 50) aliveOwners.clear();
		aliveOwners.set(raw, Date.now());
	}
	return stale;
}

const sleepSync = (ms: number): void => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const normProjectDir = (dir: string): string => {
	const full = resolve(dir).replace(/[\\/]+$/, "");
	return process.platform === "win32" ? full.toLowerCase() : full;
};

const sha256Short = (text: string, len = 16): string =>
	createHash("sha256").update(text).digest("hex").slice(0, len);

const redact = (text: string): string => redactSecretsInText(text);

const EMPTY_SPEND: TaskSpend = Object.freeze({
	input: null,
	output: null,
	cacheRead: null,
	apiEquivUsd: null,
	billedUsd: null,
});

function addNullable(a: number | null, b: number | null | undefined): number | null {
	if (typeof b !== "number" || !Number.isFinite(b) || b < 0) return a;
	return (a ?? 0) + b;
}

/** Task storage lives right beside project-memory.ts (`<projectHash>.tasks/`). */
export function podaTaskStoreDir(workingDir: string, root = podaProjectMemoryRoot()): string {
	const base = podaProjectMemoryFile(workingDir, root).replace(/\.json$/i, "");
	return `${base}.tasks`;
}

export function memoryDisabled(explicit?: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
	return explicit === true || env.PODA_DISABLE_MEMORY === "1";
}

function defaultWriteTemp(path: string, content: string): void {
	const fd = openSync(path, "w", 0o600);
	try {
		writeFileSync(fd, content, "utf8");
		try {
			fsyncSync(fd);
		} catch {
			// Best effort on filesystems without fsync.
		}
	} finally {
		closeSync(fd);
	}
}

function atomicRenameWithRetry(from: string, to: string, renameFn?: (a: string, b: string) => void): void {
	let lastErr: unknown;
	for (let attempt = 0; attempt < RENAME_RETRIES; attempt++) {
		try {
			if (renameFn) renameFn(from, to);
			else renameOver(from, to);
			return;
		} catch (err) {
			lastErr = err;
			const code = (err as { code?: unknown })?.code;
			if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") break;
			sleepSync(RENAME_RETRY_MS * (attempt + 1));
		}
	}
	throw lastErr;
}

function readFileWithRetry(path: string, readFn: (path: string) => string): string {
	let lastErr: unknown;
	for (let attempt = 0; attempt < RENAME_RETRIES; attempt++) {
		try {
			return readFn(path);
		} catch (err) {
			lastErr = err;
			const code = (err as { code?: unknown })?.code;
			if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") break;
			sleepSync(RENAME_RETRY_MS * (attempt + 1));
		}
	}
	throw lastErr;
}

/** Reads the safe git branch, HEAD, and porcelain changed files without running repo hooks. */
export function readLightGitFingerprint(dir: string): {
	readonly branch: string | null;
	readonly head: string | null;
	readonly changedFiles: string[];
	readonly changedFilesTotal: number;
} {
	try {
		const env = { ...safeGitEnv(dir), GIT_TERMINAL_PROMPT: "0" };
		const git = (args: readonly string[]) =>
			spawnSync("git", ["-C", dir, ...args], { env, encoding: "utf8", timeout: GIT_TIMEOUT_MS, windowsHide: true });
		const branchRes = git(["rev-parse", "--abbrev-ref", "HEAD"]);
		const headRes = git(["rev-parse", "HEAD"]);
		const statusRes = git(["status", "--porcelain=v1", "-uall", "--ignore-submodules=dirty"]);
		const branch = branchRes.status === 0 ? (branchRes.stdout ?? "").trim() || null : null;
		const head = headRes.status === 0 && /^[0-9a-f]{7,64}$/i.test((headRes.stdout ?? "").trim()) ? (headRes.stdout ?? "").trim() : null;
		const changedFiles: string[] = [];
		if (statusRes.status === 0) {
			for (const line of (statusRes.stdout ?? "").split(/\r?\n/)) {
				if (!line.trim()) continue;
				let rel = line.slice(3).trim();
				if (rel.includes(" -> ")) rel = rel.split(" -> ").at(-1)!.trim();
				if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
				changedFiles.push(rel.replace(/\\/g, "/"));
			}
		}
		const unique = [...new Set(changedFiles)].sort();
		return { branch, head, changedFiles: unique.slice(0, MAX_CHECKPOINT_FILES), changedFilesTotal: unique.length };
	} catch {
		return { branch: null, head: null, changedFiles: [], changedFilesTotal: 0 };
	}
}

/** Legacy suffix from older 64 MB truncated hashes; kept so old records stay recognized as non-proving. */
const TRUNCATED_HASH = ":truncated64m";

/** Same digest format as hashTaskFiles, for content already in memory. Full SHA-256 without truncation (#872). */
export function hashTaskContent(content: Buffer | null): string {
	if (content === null) return "missing";
	const hash = createHash("sha256");
	for (let offset = 0; offset < content.length; offset += HASH_CHUNK_BYTES) {
		hash.update(content.subarray(offset, Math.min(content.length, offset + HASH_CHUNK_BYTES)));
	}
	return `${content.length}:${hash.digest("hex")}`;
}

/**
 * Computes full SHA-256 content digests ONLY for targeted files belonging to a task (never the whole repo),
 * routed through the single safe reader and bounded in time & bytes so the UI thread never stalls (#872).
 */
export function hashTaskFiles(
	workingDir: string,
	files: readonly string[],
	opts: { readonly maxMs?: number; readonly maxTotalBytes?: number } = {},
): Record<string, string> {
	const entries: [string, string][] = [];
	const deadlineMs = opts.maxMs !== undefined ? Date.now() + opts.maxMs : Date.now() + 2_000;
	const maxTotalBytes = opts.maxTotalBytes ?? 32 * 1024 * 1024;
	let totalBytes = 0;
	for (const rel of files) {
		if (Date.now() >= deadlineMs || totalBytes >= maxTotalBytes) break;
		const inspected = safeInspectEntrySync(workingDir, rel, isSensitivePath);
		if (inspected.status === "missing") {
			entries.push([rel, "missing"]);
			continue;
		}
		if (inspected.status === "symlink" && inspected.fullPath) {
			try {
				const target = readlinkSync(inspected.fullPath);
				entries.push([rel, `symlink:${createHash("sha256").update(target).digest("hex")}`]);
			} catch {
				// Leave unreadable symlink unhashed.
			}
			continue;
		}
		if (inspected.status !== "file") continue;
		const remaining = maxTotalBytes - totalBytes;
		const read = safeReadProjectFileSync(workingDir, rel, {
			maxBytes: remaining,
			rejectIfLarger: true,
			isSensitive: isSensitivePath,
			deadlineMs,
			verifyStable: true,
		});
		if (!read.ok) continue;
		totalBytes += read.bytesRead;
		entries.push([rel, hashTaskContent(read.buffer)]);
	}
	return Object.fromEntries(entries);
}

const CRITICAL_CONSTRAINT_RE =
	/^\s*(?:[-*•]\s*)?(?:(?:(?:A[ÑN]ADIMOS|AGREGAMOS|INCORPORAMOS|SUMAMOS)\s+UNA\s+(?:NUEVA\s+)?RESTRICCI[OÓ]N(?:\s+VIGENTE)?|NUEVA\s+RESTRICCI[OÓ]N(?:\s+VIGENTE)?|RESTRICCIONES\s+VIGENTES|RESTRICCI[OÓ]N|PROHIBIDO|QUEDA\s+PROHIBIDO|OBLIGATORIO|IMPORTANTE|CR[IÍ]TICO|NEW\s+CONSTRAINT|CONSTRAINT|FORBIDDEN|REQUIRED|IMPORTANT|CRITICAL)\s*[:—-]\s*(?:[-*•]\s*)?|(?:RESTRICCI[OÓ]N|PROHIBIDO|QUEDA\s+PROHIBIDO|OBLIGATORIO|IMPORTANTE|CR[IÍ]TICO|CONSTRAINT|FORBIDDEN|REQUIRED|IMPORTANT|CRITICAL)\s+|(?:DO NOT|DON'T|MUST NOT|NEVER|ONLY\s+READ|READ[- ]ONLY|NO\s+(?:PUEDES|DEBE[SN]?|HACER|HAGAS|REALICES|REALIZAR|AVANCES|AVANZAR|TOCAR|TOQUES|MODIFICAR|MODIFIQUES|BORRAR|BORRES|ELIMINAR|ELIMINES|EJECUTAR|EJECUTES|ACTIVAR|ACTIVES|INSTALAR|INSTALES|PREPARAR|PREPARES|REDACTAR|REDACTES|ACCEDER|ACCEDAS|CONSULTAR|CONSULTES|CREAR|CREES|EDITAR|EDITES|ESCRIBIR|ESCRIBAS|LANZAR|LANCES|DESPLEGAR|DESPLIEGUES|SOBRESCRIBIR|SOBRESCRIBAS|REINTENTAR|REINTENTES|USAR|USES|PUBLICAR|PUBLIQUES|CAMBIAR|CAMBIES|ENVIAR|ENV[IÍ]ES|SUBIR|SUBAS|COMMITS?|PUSH(?:ES)?)|EVITA(?:R)?\s+|SIN\s+COMMITS?|SOLO\s+LECTURA|NUNCA\s+))/i;

const EXPLICIT_CONSTRAINT_LABEL_RE =
	/^\s*(?:[-*•]\s*)?(?:(?:A[ÑN]ADIMOS|AGREGAMOS|INCORPORAMOS|SUMAMOS)\s+UNA\s+(?:NUEVA\s+)?RESTRICCI[OÓ]N(?:\s+VIGENTE)?|NUEVA\s+RESTRICCI[OÓ]N(?:\s+VIGENTE)?|RESTRICCIONES\s+VIGENTES|RESTRICCI[OÓ]N|PROHIBIDO|QUEDA\s+PROHIBIDO|NEW\s+CONSTRAINT|CONSTRAINT|FORBIDDEN)\s*[:—-]/i;

const REVOKE_CONSTRAINT_RE =
	/(^|[\s:;,—-])(?:(?:revoca(?:r|mos)?|elimina(?:r)?|retira(?:r)?|quita(?:r)?|cancela(?:r)?)\s+(?:la\s+)?restriccion|(?:revoke|remove|lift|drop)\s+(?:the\s+)?constraint)\s*[:—-]\s*(.+?)\s*[.!]?\s*$/i;

const withoutAccents = (value: string): string => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** What makes two texts the same constraint: neither accents, case, bullets, final dots nor the "Restricción:" before it. */
const normalizeConstraintKey = (value: string): string =>
	withoutAccents(value)
		.toLowerCase()
		.trim()
		.replace(/^[-*•]\s*/, "")
		.replace(/^(?:[a-z]+ ){0,3}(?:restriccion(?:es)?|constraints?)(?: vigentes?)?\s*[:—-]\s*(?:[-*•]\s*)?/, "")
		.replace(/[.!?;]+$/, "")
		.replace(/\s+/g, " ")
		.trim();

interface ConstraintRevocation {
	readonly target: string;
	/** The clause is the order itself. False when something comes before it ("no hay que quitar…"): then it only asks to be confirmed. */
	readonly clear: boolean;
	readonly clause: string;
}

/** Phrases that ask to lift a constraint. They only name candidates: `revokeConstraint` decides by identity. */
function constraintRevocationsIn(text: string): ConstraintRevocation[] {
	const found: ConstraintRevocation[] = [];
	for (const rawLine of text.split(/\r?\n/)) {
		for (const clause of rawLine.split(/(?<=[.!?;])\s+/)) {
			if (clause.trim().endsWith("?")) continue;
			const plain = withoutAccents(clause).trim().replace(/^[-*•]\s*/, "");
			const match = REVOKE_CONSTRAINT_RE.exec(plain);
			if (!match?.[2] || normalizeConstraintKey(match[2]).length < 3) continue;
			const before = plain.slice(0, match.index + match[1]!.length).trimEnd();
			found.push({ target: match[2].trim(), clear: before === "" || /[:;]$/.test(before), clause: clause.trim().slice(0, 200) });
		}
	}
	return found;
}

const constraintItemsOf = (task: TaskCheckpoint): readonly TaskConstraint[] =>
	task.constraintItems ?? task.constraints.map((text, i) => ({ id: `c0-${i + 1}`, text, origins: ["earlier"], state: "active", scope: "task" }));

const withConstraints = (task: TaskCheckpoint, items: readonly TaskConstraint[]): TaskCheckpoint => ({
	...task,
	constraintItems: items,
	constraints: items.filter((c) => c.state === "active").map((c) => c.text),
});

function addConstraints(items: readonly TaskConstraint[], texts: readonly string[], origin: string, seq: number, scope: TaskConstraint["scope"] = "task"): TaskConstraint[] {
	const next = [...items];
	for (const raw of texts) {
		const text = redact(raw.trim());
		const key = normalizeConstraintKey(text);
		if (!key) continue;
		const at = next.findIndex((c) => normalizeConstraintKey(c.text) === key);
		if (at < 0) {
			next.push({ id: `c${seq}-${next.filter((c) => c.id.startsWith(`c${seq}-`)).length + 1}`, text, origins: [origin], state: "active", scope });
			continue;
		}
		const { revokedBy: _revoked, unclear: _unclear, ...known } = next[at]!;
		next[at] = { ...known, state: "active", origins: known.state === "revoked" ? [origin] : [...new Set([...known.origins, origin])] };
	}
	return next;
}

/** Lifts the one that is named, by id or by its whole text. Anything less exact only marks the ones it may mean. */
function revokeConstraint(items: readonly TaskConstraint[], request: ConstraintRevocation, by: string): TaskConstraint[] {
	const key = normalizeConstraintKey(request.target);
	const active = items.filter((c) => c.state === "active");
	const named = active.filter((c) => c.id === request.target.toLowerCase() || normalizeConstraintKey(c.text) === key);
	if (request.clear && named.length > 0) return items.map((c) => (named.includes(c) ? { ...c, state: "revoked", revokedBy: by } : c));
	const related = named.length > 0 ? named : active.filter((c) => normalizeConstraintKey(c.text).includes(key) || key.includes(normalizeConstraintKey(c.text)));
	return items.map((c) => (related.includes(c) ? { ...c, unclear: { by, text: redact(request.clause) } } : c));
}

/** What a text of the user does to the constraints: once, when it is said. */
function applyConstraintText(items: readonly TaskConstraint[], text: string, origin: string, seq: number): TaskConstraint[] {
	let next = [...items];
	for (const request of constraintRevocationsIn(text)) next = revokeConstraint(next, request, origin);
	return addConstraints(next, extractCriticalConstraints(text), origin, seq);
}

/** Takes back what only that origin did: the constraints it set and the ones it lifted. */
function withdrawConstraintOrigin(items: readonly TaskConstraint[], origin: string): TaskConstraint[] {
	return items.map((c) => {
		let next = c;
		if (next.unclear?.by === origin) {
			const { unclear: _unclear, ...rest } = next;
			next = rest;
		}
		if (next.revokedBy === origin) {
			const { revokedBy: _revoked, ...rest } = next;
			next = { ...rest, state: "active" };
		}
		if (!next.origins.includes(origin)) return next;
		const origins = next.origins.filter((o) => o !== origin);
		if (origins.length > 0) return { ...next, origins };
		return next.state === "active" ? { ...next, state: "revoked", revokedBy: `cancelled ${origin}` } : next;
	});
}

const isSettledLive = (state: LiveMessageState): boolean => state === "cli_received" || state === "recovered" || state === "cancelled";

/** Deterministically extracts critical constraint lines/clauses (e.g. from briefs, instructions, or mid-turn corrections). */
export function extractCriticalConstraints(text: string): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	const pushIfMatch = (candidate: string): void => {
		const trimmed = candidate.trim();
		if (trimmed.length < 8) return;
		if (trimmed.endsWith("?") && !EXPLICIT_CONSTRAINT_LABEL_RE.test(trimmed)) return;
		if (!CRITICAL_CONSTRAINT_RE.test(trimmed)) return;
		const clean = redact(trimmed);
		const key = normalizeConstraintKey(clean);
		if (!key || seen.has(key)) return;
		seen.add(key);
		found.push(clean);
	};
	for (const rawLine of text.split(/\r?\n/)) {
		if (/[.!?;]\s+/.test(rawLine)) {
			// Inspect every sentence clause so multiple prohibitions on one line (and later revocation by clause) are each captured cleanly.
			const clauses = rawLine.split(/(?<=[.!?;])\s+/);
			const before = found.length;
			for (const clause of clauses) pushIfMatch(clause);
			if (found.length === before) pushIfMatch(rawLine);
		} else {
			pushIfMatch(rawLine);
		}
	}
	return found;
}

export function buildTaskFingerprint(params: {
	readonly workingDir: string;
	readonly files?: readonly string[];
	readonly orchestrator?: { readonly cli: string; readonly model: string; readonly effort: string } | null;
	readonly tools?: readonly string[];
	readonly agents?: readonly string[];
	readonly permissions?: string;
	readonly includeGit?: boolean;
}): TaskFingerprint {
	const git = params.includeGit === false ? { branch: null, head: null, changedFiles: [], changedFilesTotal: 0 } : readLightGitFingerprint(params.workingDir);
	const targets = [...new Set([...(params.files ?? []), ...git.changedFiles])];
	return {
		workingDir: resolve(params.workingDir),
		gitBranch: git.branch,
		gitHead: git.head,
		changedFiles: git.changedFiles,
		...(git.changedFilesTotal > git.changedFiles.length ? { changedFilesTotal: git.changedFilesTotal } : {}),
		fileHashes: targets.length > 0 ? hashTaskFiles(params.workingDir, targets) : {},
		podaVersion: readPackageVersion(),
		formatVersion: TASK_FORMAT_VERSION,
		orchestrator: params.orchestrator ? { ...params.orchestrator } : null,
		tools: [...(params.tools ?? [])].slice(0, 40),
		agents: [...(params.agents ?? [])].slice(0, 40),
		...(params.permissions ? { permissions: params.permissions } : {}),
	};
}

/**
 * Classifies how safe an operation is to repeat after an interruption.
 * Unknown operations, shell commands, writing agents, and external side effects default to "never".
 */
export function classifyOperationSafety(op: {
	readonly kind: string;
	readonly writes?: boolean;
	readonly idempotent?: boolean;
	readonly externalEffect?: boolean;
}): OperationSafety {
	if (op.externalEffect === true || op.writes === true) return "never";
	const kind = op.kind.trim().toLowerCase();
	if (
		kind === "publish" ||
		kind === "send" ||
		kind === "message" ||
		kind === "payment" ||
		kind === "purchase" ||
		kind === "commit" ||
		kind === "push" ||
		kind === "delete" ||
		kind === "remove" ||
		kind === "install" ||
		kind === "kill" ||
		kind === "edit" ||
		kind === "undo" ||
		kind === "shell" ||
		kind === "bash" ||
		kind === "exec" ||
		kind === "command" ||
		kind === "external"
	) {
		return "never";
	}
	if (kind === "look" || kind === "list" || kind === "check" || kind === "armario_read" || kind === "readonly_agent") {
		return "readonly";
	}
	if (kind === "agent" && op.writes === false) return "readonly";
	if (op.idempotent === true && kind === "test") return "idempotent";
	if (op.idempotent === true && kind === "idempotent_op") return "idempotent";
	return "never";
}

// ------------------------------------------------------------ conversational references (event relations, not text similarity)

/** Phrases that point to an earlier answer of the model. Kept narrow so normal instructions do not trigger it. */
const REFERENCE_PHRASE_RE =
	/\b(?:vamos con|voy con|quedamos con|me quedo con|elijo|escojo|quiero|usa|usar|combina|mant[eé]n|conserva)\b[^.\n]{0,50}\b(?:la|el|las|los)\s+(?:primera?|segunda?|tercera?|cuarta?|quinta?|sexta?|s[eé]ptima?|octava?|novena?|[uú]ltima?|pen[uú]ltima?|anterior)\b|\b(?:vamos con|voy con|quedamos con|me quedo con|elijo|escojo|hagamos)\s+(?:esa|ese|eso|esta|este|esto)\b|\bhagamos\s+eso\b|\b(?:seg[uú]n|como|aplica|usa|resume)\b[^.\n]{0,40}\b(?:informe|respuesta|plan|propuesta|mensaje|documento)\b[^.\n]{0,20}\b(?:respuesta\s+#?\d+|#\d+|anterior|de\s+antes)\b|\b(?:informe|respuesta|plan|propuesta)\s+(?:anterior|de antes|de la respuesta\s+\d+|n[uú]mero\s+\d+)\b|\b(?:en|de)\s+la\s+otra\s+tarea\b/i;
const OTHER_TASK_RE = /\b(?:en|de)\s+la\s+otra\s+tarea\b/i;
const UNRESOLVED_REF_RE =
	/\bvolvamos\s+a\b|\blo\s+(?:primero|segundo|tercero|[uú]ltimo|anterior)\s+que\b|\bla\s+anterior\b(?=[^.\n]{0,40}\b(?:gusta|gustaba|prefiero|mejor|elijo|vamos|quiero|queda)\b)|\bhaz\s+lo\s+mismo\b|\blo\s+mismo\s+que\b/i;

const wordsOfReply = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}_-]{5,}/gu) ?? []);
const replyLineShape = (line: string): string | null => {
	let hashes = 0;
	while (hashes < line.length && line[hashes] === "#") hashes++;
	if (hashes >= 1 && hashes <= 6 && /\s/.test(line[hashes] ?? "") && line.slice(hashes + 1).trim()) return `h${hashes}`;
	const boldTitle = line.trim();
	if (boldTitle.length > 4 && boldTitle.startsWith("**")) {
		const closes = boldTitle.endsWith("**") || boldTitle.endsWith("**:");
		const inner = closes ? boldTitle.slice(2, boldTitle.endsWith("**") ? -2 : -3) : "";
		if (closes && inner && !inner.includes("*")) return "bold";
	}
	let indent = 0;
	while (line[indent] === " " || line[indent] === "\t") indent++;
	let rest = line.slice(indent);
	if (rest.startsWith("**")) rest = rest.slice(2);
	let digits = "";
	while (rest[digits.length] !== undefined && /\d/.test(rest[digits.length]!)) digits += rest[digits.length]!;
	if (digits.length >= 1 && digits.length <= 3 && (rest[digits.length] === "." || rest[digits.length] === ")")) {
		const tail = rest.slice(digits.length + 1);
		if (/^\s*\S/.test(tail)) return `n${indent}`;
	}
	const ch = rest[0] ?? "";
	const after = rest[1] ?? "";
	if (/[A-Za-z]/.test(ch) && (after === "." || after === ")") && /^\s*\S/.test(rest.slice(2))) return `l${indent}`;
	if ("-*•".includes(ch) && ch !== "" && /\s+\S/.test(rest.slice(1))) return `b${indent}`;
	return null;
};
function blocksOfReply(text: string): { readonly before: string; readonly blocks: readonly { readonly title: string; readonly text: string }[] } {
	const lines = text.split("\n");
	const shapes = lines.map(replyLineShape);
	const shape = shapes.find((one) => one !== null && shapes.filter((other) => other === one).length > 1) ?? null;
	if (!shape) return { before: text, blocks: [] };
	const parts: string[][] = [[]];
	lines.forEach((line, i) => {
		if (shapes[i] === shape) parts.push([]);
		parts.at(-1)!.push(line);
	});
	const [before, ...blocks] = parts.map((part) => part.join("\n").trim());
	return {
		before: before ?? "",
		blocks: blocks.map((block) => ({ title: block.split("\n")[0]!.replace(/[#*]/g, "").trim().slice(0, 80), text: block })),
	};
}
/** A long answer in about `room` characters: small parts stay whole and the rest share what is left, so no option is lost. */
function digestReply(text: string, room: number): string {
	const max = Math.max(0, Math.floor(room));
	if (max <= 0) return "";
	const { before, blocks } = blocksOfReply(text);
	if (blocks.length === 0) {
		if (text.length <= max) return text;
		const half = Math.max(0, Math.floor((max - 50) / 2));
		if (half <= 0) return text.slice(0, max);
		return `${text.slice(0, half)}\n… [${text.length - 2 * half} chars missing]\n${text.slice(text.length - half)}`;
	}
	const parts: { readonly text: string; readonly head: boolean }[] = [];
	if (before) parts.push({ text: before, head: true });
	for (const block of blocks) parts.push({ text: block.text, head: true });
	if (parts.length === 0) return text.slice(0, max);
	const budget = Math.max(0, max - 80 - (parts.length - 1));
	const sizes = parts.map((part) => part.text.length);
	const alloc = new Array<number>(parts.length).fill(0);
	let remaining = budget;
	let active = parts.map((_, i) => i).filter((i) => sizes[i]! > 0);
	while (active.length > 0) {
		const fair = Math.floor(remaining / active.length);
		const small = active.filter((i) => sizes[i]! <= fair);
		if (small.length > 0) {
			for (const i of small) {
				alloc[i] = sizes[i]!;
				remaining -= sizes[i]!;
			}
			active = active.filter((i) => !small.includes(i));
			continue;
		}
		for (let k = 0; k < active.length; k++) alloc[active[k]!] = fair + (k === 0 ? remaining - fair * active.length : 0);
		break;
	}
	const cut = (part: string, roomFor: number): string => {
		if (part.length <= roomFor) return part;
		if (roomFor <= 40) return clip(part, Math.max(0, roomFor));
		const keep = roomFor - 34;
		return `${part.slice(0, Math.max(0, keep))}… [${part.length - Math.max(0, keep)} chars missing]`;
	};
	return parts
		.map((part, i) => (alloc[i]! > 0 ? cut(part.text, alloc[i]!) : ""))
		.filter(Boolean)
		.join("\n");
}
function optionPlaceIn(text: string, label: string, from = 0): number {
	const found = new RegExp(`(?:^|[\\s(*_«"])(?:[Oo]pci[oó]n |[Oo]ption |[Aa]lternativa |[Pp]lan |[Pp]unto )?\\**${label}\\**\\s?[.):—–-]\\**\\s*\\S`, "u").exec(text.slice(from));
	return found ? from + found.index : -1;
}
interface SelectedReplies {
	readonly refs: readonly ReplyRef[];
	readonly open: readonly OpenRef[];
	readonly ambiguous: readonly AmbiguousRef[];
	readonly gaps: readonly string[];
}
/** How a choice of the user between several answers is kept in the log: by the message and by what it named. */
export const referenceKey = (text: string, label: string): string => `ref-${sha256Short(`${label}\0${redact(text)}`)}`;
/** What is the same for every size of one packet: the messages and the answers are read once. */
interface ReferenceFacts {
	/** What the user chose, by `referenceKey`, with the event where they did: the same words said later, with other answers in front, are another question. */
	readonly picked: readonly { readonly id: string; readonly seq: number; readonly reply: number }[];
	readonly offers: Map<string, readonly ModelReply[]>;
	readonly own: Map<string, number>;
}
const fewOf = (items: readonly string[], sep = ", ", max = 12): string => (items.length <= max ? items.join(sep) : `${items.slice(0, max).join(sep)}${sep}… ${items.length - max} more`);
const ORDINALS: readonly (readonly [RegExp, number])[] = [
	[/^primer/i, 1], [/^segund/i, 2], [/^tercer/i, 3], [/^cuart/i, 4], [/^quint/i, 5], [/^sext/i, 6], [/^s[eé]ptim/i, 7], [/^octav/i, 8], [/^noven/i, 9], [/^[uú]ltim/i, 2], [/^pen[uú]ltim/i, 2],
];
const ORDINAL_END_RE = /\b(?:la|el|las|los)\s+(primera?|segunda?|tercera?|cuarta?|quinta?|sexta?|s[eé]ptima?|octava?|novena?|[uú]ltima?|pen[uú]ltima?)$/i;
/** After "la segunda" these still speak of an option. Any other noun is what is counted: "la primera columna" is not a reference. */
const AFTER_ORDINAL_RE = /^\s+(?!(?:que|opci[oó]n|alternativa|propuesta|idea|respuesta|estrategia|variante|de|del|y|e|o|pero|con|como|porque|para|por|sin|en|tal|si|ya|entonces|ahora|a)(?![\p{L}\p{N}]))[\p{L}\p{N}]/iu;
/** The words of a message that point to an earlier answer, and the place they name when they name one. */
function referencePhrase(text: string): { readonly phrase: string; readonly ordinal: { readonly word: string; readonly place: number } | null } | null {
	for (const found of text.matchAll(new RegExp(REFERENCE_PHRASE_RE.source, "gi"))) {
		const word = ORDINAL_END_RE.exec(found[0])?.[1] ?? null;
		if (word && AFTER_ORDINAL_RE.test(text.slice(found.index + found[0].length))) continue;
		const place = word ? ORDINALS.find(([re]) => re.test(word))?.[1] ?? 1 : 0;
		return { phrase: found[0].trim().slice(0, 60) || "referencia anterior", ordinal: word ? { word, place } : null };
	}
	return null;
}
/** Numbers of answers that a message says: "la respuesta 91", "answer #12", "el informe #91". */
function answersNamed(text: string): number[] {
	const found = [...text.matchAll(/\b(?:respuesta|answer|reply)\s+(?:n[uú]mero\s+|n\.?\s*º?\s*)?(#?)(\d{1,6})\b|\b(?:informe|plan|propuesta|documento)\s+#(\d{1,6})\b/gi)];
	// "La respuesta 404 del servidor" is a code of HTTP, not an answer of this task.
	const http = /\b(?:https?|servidor|server|api|endpoint|c[oó]digo|status|error|petici[oó]n|request)\b/i.test(text);
	return [...new Set(found.filter((one) => !(http && one[1] === "" && /^[1-5]\d\d$/.test(one[2] ?? ""))).map((one) => Number(one[2] ?? one[3])))];
}
const CHOOSES_RE = /\b(?:vamos con|voy con|quedamos con|me quedo con|elijo|escojo|prefiero|hagamos|aplica|go with|choose|pick)\b/i;
const mentionsOption = (text: string, label: string): boolean => new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:[Oo]pci[oó]n|[Oo]ption|[Aa]lternativa|[Aa]lternative|[Pp]ropuesta|[Pp]lan|[Pp]unto|[Ll]a|[Ee]l|[Dd]e|[Cc]on|[Pp]ara|[Ss]i|[Ff]or|[Oo]f|[Tt]he)\\s+["'«*]*${label}(?![\\p{L}\\p{N}+#])`, "u").test(text);
const optionText = (reply: ModelReply, label: string): string => {
	const block = blocksOfReply(reply.text).blocks.find((one) => optionPlaceIn(one.text, label) >= 0)?.text;
	return (block ?? reply.text.slice(optionPlaceIn(reply.text, label))).replace(/\s+/g, " ").trim();
};
const SPEAKS_OF_OPTIONS_RE = /\b(?:alternativas?|opci[oó]n(?:es)?|propuestas?|variantes?|enfoques?|estrategias?|ideas?|planes|options?|alternatives?|proposals?|approaches)\b/i;
/** Whether an answer offers at least that many: a list with numbers or letters, or parts of an answer that speaks of options. The headings of a report are not options. */
function offersPlaces(text: string, place: number): boolean {
	const { blocks } = blocksOfReply(text);
	if (blocks.length < Math.max(2, place)) return false;
	return /^[nl]\d/.test(replyLineShape(blocks[0]!.text.split("\n")[0]!) ?? "") || SPEAKS_OF_OPTIONS_RE.test(text);
}
/** Whether an answer has that place, or names it itself. */
const hasPlace = (reply: ModelReply, ordinal: { readonly word: string; readonly place: number }): boolean =>
	offersPlaces(reply.text, ordinal.place) || new RegExp(`(?:^|[^\\p{L}])${ordinal.word.slice(0, -1)}[ao]?(?![\\p{L}])`, "iu").test(reply.text);

/** Chooses which earlier model answers travel with the messages, linked by the log's event relation (`after`). */
function selectReplies(log: TaskLog, current: string | null, room: number, knows: (reply: ModelReply) => boolean, facts: ReferenceFacts): SelectedReplies {
	const lastReply = log.replies.at(-1) ?? null;
	const asks: { readonly seq: number; readonly text: string; readonly after: ModelReply | null }[] = [{ seq: 0, text: current ?? "", after: lastReply }];
	// The message being sent may be in the log already: it is the last one, and nothing has answered it. The same words said before are another message.
	const last = log.messages.filter((m) => !m.live).at(-1);
	const self = current !== null && last?.text === current && (lastReply?.seq ?? 0) < last.seq ? last : null;
	for (const m of [...log.messages].reverse()) {
		if (!m.after || m === self) continue;
		asks.push({ seq: m.seq, text: m.text, after: m.after });
	}
	/** What the user chose for that message: after the last answer that they had in front, and before sending it. */
	const pickedFor = (ask: { readonly seq: number; readonly text: string; readonly after: ModelReply | null }, label: string): number | undefined => {
		if (facts.picked.length === 0) return undefined;
		const id = referenceKey(ask.text, label);
		return facts.picked.filter((one) => one.id === id && one.seq > (ask.after?.seq ?? 0) && one.seq < (ask.seq || Infinity)).at(-1)?.reply;
	};
	const owners = new Map<number, { reply: ModelReply; by: Set<number>; level: number; required: boolean; labels: Set<string> }>();
	/** `level`: -1 what the message being sent names, 0 what the user has in front, 1 what an earlier message referred to. */
	const add = (reply: ModelReply, by: number, level: number, required: boolean, label = ""): void => {
		const had = owners.get(reply.seq) ?? { reply, by: new Set<number>(), level, required, labels: new Set<string>() };
		had.by.add(by);
		had.level = Math.min(had.level, level);
		had.required = had.required || required;
		if (label) had.labels.add(label);
		owners.set(reply.seq, had);
	};
	const open: OpenRef[] = [];
	const ambiguous: AmbiguousRef[] = [];
	const gaps: string[] = [];
	const addOpen = (seq: number, label: string): void => {
		if (!open.some((one) => one.seq === seq && one.label === label)) open.push({ seq, label });
	};
	const answer = new Map(log.replies.map((reply) => [reply.seq, reply]));
	const offering = (label: string): readonly ModelReply[] => {
		const known = facts.offers.get(label);
		if (known) return known;
		const found = log.replies.filter((reply) => optionPlaceIn(reply.text, label) >= 0);
		facts.offers.set(label, found);
		return found;
	};
	/** The first message where the user says what that option is: then it is not one of an answer. */
	const ownSince = (label: string): number => {
		const known = facts.own.get(label);
		if (known !== undefined) return known;
		const found = log.messages.find((m) => optionPlaceIn(m.text, label) >= 0)?.seq ?? Infinity;
		facts.own.set(label, found);
		return found;
	};
	const unidentified: number[] = [];
	// 1. Relation edges from the event log: current message sees the last answer; previous messages carry theirs when short,
	// referential or naming an option. No text similarity is used to pair a message with an answer.
	for (const ask of asks) {
		if (!ask.after) continue;
		if (ask.seq === 0) add(ask.after, 0, 0, true);
		const labels = labelsIn(ask.text);
		const cue = referencePhrase(ask.text) !== null;
		const vague = UNRESOLVED_REF_RE.test(ask.text);
		const lean = ask.text.trim().length > 0 && wordsOfReply(ask.text).size <= 3;
		// The number that the user says is worth more than what was in front.
		const numbered = answersNamed(ask.text).map((seq) => answer.get(seq)).filter((reply): reply is ModelReply => reply !== undefined);
		for (const reply of numbered) add(reply, ask.seq, ask.seq === 0 ? -1 : 1, true);
		if (ask.seq !== 0 && (cue || vague || lean || labels.length > 0)) add(ask.after, ask.seq, 1, (cue || vague) && numbered.length === 0);
		if (/\banterior\b/i.test(ask.text)) {
			const idx = log.replies.indexOf(ask.after);
			const prev = idx > 0 ? log.replies[idx - 1] : null;
			if (prev) add(prev, ask.seq, 1, true);
		}
		if (vague && ask.seq !== 0 && !/\banterior\b/i.test(ask.text)) unidentified.push(ask.seq);
	}
	if (asks.some((ask) => referencePhrase(ask.text) !== null && OTHER_TASK_RE.test(ask.text))) gaps.push("referencia a otra tarea (no se mezcla con esta)");
	// Said once, however many they are.
	if (unidentified.length > 0) gaps.push(`${unidentified.length === 1 ? "un mensaje remite" : `${unidentified.length} mensajes remiten`} a una respuesta anterior que no está identificada aquí (${fewOf(unidentified.sort((a, b) => a - b).map((seq) => `#${seq}`))})`);
	// 2. Labels named by a message ("la B", "opción 2"): find the answers that contain them.
	for (const ask of asks) {
		const labels = labelsIn(ask.text);
		if (labels.length === 0) continue;
		// Without any answer in the task, a letter is one only when it is being chosen.
		if (!ask.after && !CHOOSES_RE.test(ask.text)) continue;
		const beforeSeq = ask.after?.seq ?? 0;
		const numbered = answersNamed(ask.text);
		for (const label of labels) {
			const every = offering(label).filter((reply) => reply.seq <= beforeSeq);
			const said = every.filter((reply) => numbered.includes(reply.seq));
			// The user says of which answer it is: when that one is not here, or does not have it, no other takes its place.
			if (numbered.length > 0 && said.length === 0) {
				addOpen(ask.seq, `${label} de la respuesta ${fewOf(numbered.map(String))}`);
				continue;
			}
			const all = said.length > 0 ? said : every;
			if (all.length === 0) {
				if (ownSince(label) > (ask.seq || Infinity) || ownSince(label) === Infinity) if (optionPlaceIn(ask.text, label) < 0) addOpen(ask.seq, label);
				continue;
			}
			const picked = pickedFor(ask, label);
			const sure = all.find((reply) => reply.seq === picked) ?? (said.length === 1 ? said[0] : undefined);
			if (sure) {
				add(sure, ask.seq, ask.seq === 0 ? -1 : 1, true, label);
				continue;
			}
			// Numbered lists are everywhere: a number is one of the answer in front when it has it. A letter is not guessed.
			const inFront = /\d/.test(label) && all.at(-1) === ask.after;
			if (ask.seq === 0 && !inFront && new Set(all.map((reply) => optionText(reply, label))).size > 1) {
				ambiguous.push({ seq: 0, label, replies: all.map((reply) => reply.seq), says: all.map((reply) => clip(optionText(reply, label), 90)) });
				continue;
			}
			add(all.at(-1)!, ask.seq, ask.seq === 0 && all.at(-1) !== ask.after ? -1 : 1, true, label);
		}
	}
	// 3. What the message being sent points to and is not in this task, or is of another one, is declared: never guessed.
	const now = asks[0]!;
	if (UNRESOLVED_REF_RE.test(now.text) && !/\banterior\b/i.test(now.text)) gaps.push("el mensaje remite a una respuesta anterior que no está identificada aquí");
	const phrase = referencePhrase(now.text);
	const numbers = answersNamed(now.text);
	// With or without another word that points back: an answer said by its number is that one or none.
	if (labelsIn(now.text).length === 0) for (const seq of numbers) if (!answer.has(seq)) addOpen(0, `respuesta ${seq}`);
	if (phrase && numbers.length === 0 && labelsIn(now.text).length === 0 && !OTHER_TASK_RE.test(now.text)) {
		const place = phrase.ordinal;
		if (!now.after) addOpen(0, phrase.phrase);
		else if (place && !hasPlace(now.after, place)) {
			const with_ = log.replies.filter((reply) => hasPlace(reply, place));
			const picked = with_.find((reply) => reply.seq === pickedFor(now, phrase.phrase));
			if (with_.length === 0) addOpen(0, phrase.phrase);
			else if (picked || with_.length === 1) add(picked ?? with_[0]!, 0, -1, true);
			else ambiguous.push({ seq: 0, label: phrase.phrase, replies: with_.map((reply) => reply.seq), says: with_.map((reply) => clip(reply.text.replace(/\s+/g, " ").trim(), 90)) });
		}
	}
	const refs: ReplyRef[] = [];
	let left = Number.isFinite(room) ? Math.max(0, room) : Infinity;
	const rank = (one: { reply: ModelReply; level: number; required: boolean }): number =>
		(one.level < 0 ? -10_000_000 : one.level === 0 ? 0 : one.required ? 10_000_000 : 20_000_000) - one.reply.seq;
	const chosen = [...owners.values()].filter((one) => !knows(one.reply)).sort((a, b) => rank(a) - rank(b));
	for (const one of chosen) {
		const reply = one.reply;
		const labelsFor = [...one.labels];
		/** What is named does not go whole: the rest may have something that binds. */
		let optionCut = !reply.whole;
		const overhead = 220;
		const roomFor = left - overhead;
		const failed = (): void => {
			if (!one.required) return;
			for (const label of labelsFor) addOpen([...one.by][0] ?? 0, label);
			if (labelsFor.length === 0) gaps.push(`no cabe la respuesta #${reply.seq} (referencia necesaria)`);
		};
		if (roomFor < 120) {
			failed();
			continue;
		}
		let part: string;
		let whole = false;
		if (reply.text.length <= roomFor) {
			part = reply.text;
			whole = true;
		} else if (labelsFor.length > 0) {
			// The message names an option: send its part of the answer, not the whole report.
			// With it, the parts that speak of that option elsewhere: "Requisitos de la B" binds as much as the option itself.
			const parts = blocksOfReply(reply.text).blocks;
			const says = parts.some((block) => labelsFor.some((label) => optionPlaceIn(block.text, label) >= 0));
			const matched = !says ? [] : parts.filter((block) => labelsFor.some((label) => optionPlaceIn(block.text, label) >= 0 || mentionsOption(block.text, label)));
			if (matched.length > 0) {
				part = matched.map((block) => block.text).join("\n");
				if (part.length > roomFor) {
					part = digestReply(part, roomFor);
					optionCut = true;
				}
			} else {
				part = digestReply(reply.text, roomFor);
				optionCut = true;
			}
		} else part = digestReply(reply.text, roomFor);
		if (!part) {
			failed();
			continue;
		}
		const cut = !reply.whole || !whole || part.length < reply.text.length;
		if (labelsFor.length > 0) {
			const missingLabel = labelsFor.find((label) => optionPlaceIn(part, label) < 0);
			if (missingLabel) {
				if (one.required) addOpen([...one.by][0] ?? 0, missingLabel);
				continue;
			}
			if (optionCut && one.required) gaps.push(`solo parte de «${labelsFor.join("», «")}» en la respuesta #${reply.seq}`);
		} else if (cut && one.required && (one.level !== 0 || phrase !== null)) {
			gaps.push(`solo parte de la respuesta #${reply.seq} (${Math.max(0, reply.text.length - part.length)} caracteres menos)`);
		}
		if (Number.isFinite(left)) left -= part.length + overhead;
		refs.push({
			reply,
			by: [...one.by].sort((a, b) => a - b),
			text: part,
			partial: cut,
			...(labelsFor.length > 0 ? { labels: labelsFor } : {}),
		});
	}
	return { refs: refs.sort((a, b) => a.reply.seq - b.reply.seq), open, ambiguous, gaps };
}

const EXPLICIT_RETRY_OPEN_RE =
	/^(?:reintenta(?:r|lo)?|vuelve\s+a\s+intentar(?:lo)?|intentalo\s+(?:de\s+nuevo|otra\s+vez)|prueba\s+(?:de\s+nuevo|otra\s+vez)|retry|try\s+again)\b/i;
const GOAL_CHANGE_RE =
	/^(?:cambi(?:a|emos) (?:el )?objetivo|cambio de objetivo|en vez de (?:eso|esto)|mejor haz|olvida (?:lo anterior|eso)|change (?:the )?goal|instead of that|start fresh|forget the previous)(?:\b|$)/i;

/** The two labels that open a task by its text, only at the very start and as a label. `/nueva` does it too. */
const EXPLICIT_NEW_TASK_RE = /^(?:nueva tarea|new task|otro tema|empecemos de cero)\s*(?:[:.,—-]|$)/i;
const EXPLICIT_SUBTASK_RE = /^(?:como )?(?:subtarea|subtask)\s*[:—-]/i;

const EXPLICIT_CORRECTION_OPEN_RE = /^(?:correccion|rectifico|en realidad|en verdad|perdon,? era|actually,|correction:)\b/i;
const INLINE_CORRECTION_RE =
	/(?:^|[^a-z])(?:nueva\s+correccion|correccion\s*:|rectificacion\s*:|en\s+realidad\s+es|deja\s+de\s+ser\b|pasa\s+a\s+ser\b|sustituye\s+a\b|reemplaza\s+a\b|new\s+correction\s*:|correction\s*:|updated\s+correction\s*:|instead\s+of\b.+?\buse\b)/i;

/**
 * What a message is for the task in use. Which task it belongs to is not guessed from its words: with one open, it goes on
 * with it, unless the user opens another with an explicit label. The rest only says how the message is kept.
 */
export function classifyTaskTurn(text: string, context: { readonly hasActiveTask: boolean; readonly repeated?: boolean }): TaskTurnKind {
	if (!context.hasActiveTask) return "new_task";
	const trimmed = text.trim();
	const normalized = withoutAccents(trimmed).toLowerCase();
	if (EXPLICIT_NEW_TASK_RE.test(normalized)) return "new_task";
	if (EXPLICIT_SUBTASK_RE.test(normalized)) return "subtask";
	const link: PodaTurnLink | null = turnLink(trimmed, context.repeated === true);
	if (link === "correction" || EXPLICIT_CORRECTION_OPEN_RE.test(normalized) || INLINE_CORRECTION_RE.test(normalized)) return "correction";
	if (link === "retry" || EXPLICIT_RETRY_OPEN_RE.test(normalized)) return "retry";
	return GOAL_CHANGE_RE.test(normalized) ? "goal_change" : "continuation";
}

function defaultIsPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// Only ESRCH says the process is gone; any other error leaves it possibly alive.
		return (err as { code?: unknown })?.code !== "ESRCH";
	}
}

/** idu-pi's run record, read without starting anything. Null when it cannot be read. */
function defaultReadRun(runId: string): RunProcessSnapshot | null {
	if (!runId || !/^[A-Za-z0-9._-]+$/.test(runId)) return null;
	try {
		const path = join(getIduHome(), "sessions", `${runId}.json`);
		if (!existsSync(path)) return null;
		const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		if (typeof record.runId === "string" && record.runId.trim() && record.runId !== runId) return null;
		const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
		const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
		return {
			runId,
			status: typeof record.status === "string" ? record.status : "unknown",
			pid: num(record.pid),
			pidStartedAt: str(record.pidStartedAt),
			runnerPid: num(record.runnerPid),
			runnerPidStartedAt: str(record.runnerPidStartedAt),
		};
	} catch {
		return null;
	}
}

function probeWith(overrides: ReconcileProbe = {}): ReconcileProbe {
	return {
		readRun: overrides.readRun ?? defaultReadRun,
		isPidAlive: overrides.isPidAlive ?? defaultIsPidAlive,
		readProcessStart: overrides.readProcessStart ?? ((pid) => processStartSync(pid)),
		...overrides,
	};
}

/** Whether a still-open writer is known to have no process left, and what state closes it. */
function writerClosure(op: TaskOperation, probe: ReconcileProbe): { readonly state: OperationState; readonly outcome?: "failed"; readonly reason: string } | null {
	const first = op.runId ? probe.readRun?.(op.runId) ?? null : null;
	// Before closing for a disappeared runner, look again: it may have published its process in between.
	const second = op.runId ? probe.readRun?.(op.runId) ?? null : null;
	if (op.runId && first && !second) return null;
	const rec = second ?? first;
	const finish = (state: OperationState, reason: string, pidProvenDead = false): { readonly state: OperationState; readonly outcome?: "failed"; readonly reason: string } | null => {
		// Closing a writer is about its processes, not its authorization: an empty list must not short-circuit as revoked.
		const authorizations = op.authorizationId ? [{ id: op.authorizationId, scope: "writer closure", grantedAt: new Date(0).toISOString() }] : [];
		const reconciled = reconcileOperation(op, authorizations, probe);
		// B8: When every recorded PID was already proven dead or reused (PID + start time), a missing run file ("nothing confirms") does not keep the abandoned writer open forever.
		const uncertainRe = pidProvenDead
			? /(?:appears alive|identity|still active|may still|activity)/i
			: /(?:appears alive|identity|still active|may still|nothing confirms|activity)/i;
		const uncertain =
			reconciled.status === "still_running" ||
			reconciled.resolvedState === "started" ||
			(reconciled.status === "needs_decision" && uncertainRe.test(reconciled.reason));
		if (uncertain) return null;
		const resolved = reconciled.resolvedState === "completed" || reconciled.resolvedState === "failed" || reconciled.resolvedState === "cancelled" ? reconciled.resolvedState : state;
		return { state: resolved, ...(resolved === "failed" ? { outcome: "failed" as const } : {}), reason };
	};
	const byRecord =
		rec?.status === "completed" ? finish("completed", `run ${op.runId} completed`)
		: rec?.status === "failed" || rec?.status === "timeout" ? finish("failed", `run ${op.runId} ended as ${rec.status}`)
		: null;
	// Each process with its own start: the start of the runner says nothing of the process of the agent.
	const known = new Map<number, string | null>();
	for (const record of [first, second]) {
		for (const [pid, start] of [[record?.pid, record?.pidStartedAt], [op.pid, op.pidStartedAt], [record?.runnerPid, record?.runnerPidStartedAt], [op.runnerPid, op.runnerPidStartedAt]] as const) {
			if (pid) known.set(pid, known.get(pid) ?? start ?? null);
		}
	}
	// With no process recorded, only a record that says that it ended proves it.
	if (known.size === 0) {
		// Still read again: a process published meanwhile must be checked before closing.
		const late = op.runId ? probe.readRun?.(op.runId) ?? null : null;
		if (late && ([late.pid, late.runnerPid].some((pid) => pid && !known.has(pid)))) return null;
		return byRecord;
	}
	let reason = "";
	// All of them: with the agent gone, its runner may still start another one.
	for (const [pid, start] of known) {
		if (!(probe.isPidAlive ?? defaultIsPidAlive)(pid)) {
			reason ||= `its process ${pid} is gone`;
			continue;
		}
		// Alive, it may still write whatever its record says: a run whose stop failed is recorded as failed too.
		const recordedStart = parseStart(start ?? undefined);
		if (recordedStart === null || !probe.readProcessStart) return null;
		const actual = probe.readProcessStart(pid);
		if (actual === null || sameStart(recordedStart, actual) !== false) return null;
		// A PID proven to belong to another process is dead as a writer, not a reason to stay blocked forever.
		reason ||= `process ${pid} was reused by another one`;
	}
	// Read the record again after checking: a PID that appeared meanwhile was not verified and keeps the writer open.
	const latest = op.runId ? probe.readRun?.(op.runId) ?? null : null;
	if (latest && [latest.pid, latest.runnerPid].some((pid) => pid && !known.has(pid))) return null;
	return byRecord ?? finish("unknown", reason, true);
}

function closedWriterOp(op: TaskOperation, closure: { readonly state: OperationState; readonly outcome?: "failed"; readonly reason: string }): TaskOperation {
	const { endUnconfirmed: _end, ...rest } = op;
	return {
		...rest,
		state: closure.state,
		// What it wrote after the last look is in no list.
		filesUncertain: true,
		...(closure.outcome ? { outcome: closure.outcome } : {}),
		updatedAt: new Date().toISOString(),
		note: [op.note, closure.reason].filter(Boolean).join(" · ").slice(0, 240),
	};
}

/**
 * Reconciles an operation after interruption or restart without blindly repeating side effects
 * and without confusing a reused Windows PID for the original worker.
 */
export function reconcileOperation(
	op: TaskOperation,
	authorizations: readonly TaskAuthorization[],
	probe: ReconcileProbe = {},
): ReconcileResult {
	if (op.state === "completed") {
		return {
			opId: op.id,
			priorState: op.state,
			resolvedState: "completed",
			safety: op.safety,
			status: "already_completed",
			canRetry: false,
			reason: "already completed and confirmed",
		};
	}
	if (op.state === "cancelled") {
		return {
			opId: op.id,
			priorState: op.state,
			resolvedState: "cancelled",
			safety: op.safety,
			status: "needs_decision",
			canRetry: false,
			reason: "explicitly cancelled by user",
		};
	}
	if (op.state === "failed" && (op.outcome === "rejected" || op.outcome === "failed")) {
		return {
			opId: op.id,
			priorState: op.state,
			resolvedState: "failed",
			safety: op.safety,
			status: "failed",
			canRetry: false,
			reason: op.outcome === "rejected" ? "rejected before any effect" : `known failure${op.note ? `: ${op.note}` : ""}`,
		};
	}
	if (op.authorizationId) {
		const auth = authorizations.find((a) => a.id === op.authorizationId);
		if (!auth || auth.revokedAt) {
			return {
				opId: op.id,
				priorState: op.state,
				resolvedState: "pending_approval",
				safety: op.safety,
				status: "revoked",
				canRetry: false,
				reason: `authorization ${op.authorizationId} is missing or revoked`,
			};
		}
	}
	if (op.state === "pending_approval") {
		return {
			opId: op.id,
			priorState: op.state,
			resolvedState: "pending_approval",
			safety: op.safety,
			status: "needs_decision",
			canRetry: false,
			reason: op.note || "waiting for explicit user approval",
		};
	}
	if (op.effect && (op.state === "started" || op.state === "unknown")) {
		const { file, before, after } = op.effect;
		const current = probe.readFileState ? probe.readFileState(file) : null;
		// Of a file bigger than what is hashed, only its start was compared: that proves nothing about the rest.
		if ([before, after, current].some((hash) => hash?.endsWith(TRUNCATED_HASH))) {
			return {
				opId: op.id,
				priorState: op.state,
				resolvedState: "unknown",
				safety: op.safety,
				status: "needs_decision",
				canRetry: false,
				reason: `file ${file} is too big to compare whole; read it before writing`,
			};
		}
		if (current !== null && current === after) {
			return {
				opId: op.id,
				priorState: op.state,
				resolvedState: "completed",
				safety: op.safety,
				status: "already_completed",
				canRetry: false,
				reason: `file ${file} matches the expected result; operation already completed`,
			};
		}
		if (current !== null && current === before) {
			return {
				opId: op.id,
				priorState: op.state,
				resolvedState: "unknown",
				safety: op.safety,
				status: "needs_decision",
				canRetry: false,
				reason: `file ${file} is now as before the operation: it was never written or someone undid it`,
			};
		}
		return {
			opId: op.id,
			priorState: op.state,
			resolvedState: "unknown",
			safety: op.safety,
			status: "needs_decision",
			canRetry: false,
			reason: current === null ? `could not read file ${file}; read it before writing` : `file ${file} does not match before or after; read it before writing`,
		};
	}
	// Check run record & process identity before considering any retry.
	let known = false;
	if (op.runId && probe.readRun) {
		const rec = probe.readRun(op.runId);
		if (rec) {
			known = true;
			if (rec.status === "completed") {
				return {
					opId: op.id,
					priorState: op.state,
					resolvedState: "completed",
					safety: op.safety,
					status: "already_completed",
					canRetry: false,
					reason: `run ${op.runId} completed on disk (pending collection or review)`,
				};
			}
			if (rec.status === "failed" || rec.status === "timeout") {
				const canRetry = !op.effect && (op.safety === "readonly" || (op.safety === "idempotent" && probe.checkIdempotentState?.(op) === "missing"));
				return {
					opId: op.id,
					priorState: op.state,
					resolvedState: "failed",
					safety: op.safety,
					status: canRetry ? "can_retry" : "failed",
					canRetry,
					reason: `run ${op.runId} ended as ${rec.status}`,
				};
			}
			if (rec.status === "running" || rec.status === "pending") {
				const pid = rec.pid ?? op.pid ?? rec.runnerPid ?? op.runnerPid ?? null;
				const recordedStart = parseStart((rec.pid ? rec.pidStartedAt : rec.runnerPidStartedAt) ?? op.pidStartedAt ?? op.runnerPidStartedAt ?? undefined);
				const alive = pid ? (probe.isPidAlive ?? defaultIsPidAlive)(pid) : false;
				if (alive && pid && recordedStart !== null && probe.readProcessStart) {
					const actual = probe.readProcessStart(pid);
					const matches = actual !== null ? sameStart(recordedStart, actual) : null;
					if (matches === false) {
						return {
							opId: op.id,
							priorState: op.state,
							resolvedState: "unknown",
							safety: op.safety,
							status: "pid_reused",
							canRetry: false,
							reason: `PID ${pid} was reused by another process (start time mismatch); original worker is gone, outcome unknown`,
						};
					}
					if (matches === true) {
						return {
							opId: op.id,
							priorState: op.state,
							resolvedState: "started",
							safety: op.safety,
							status: "still_running",
							canRetry: false,
							reason: `run ${op.runId} is still active (PID ${pid} identity confirmed)`,
						};
					}
				} else if (alive && pid) {
					return {
						opId: op.id,
						priorState: op.state,
						resolvedState: "unknown",
						safety: op.safety,
						status: "needs_decision",
						canRetry: false,
						reason: `PID ${pid} appears alive, but start identity could not be verified; do not kill or duplicate`,
					};
				}
			}
		}
	}
	// An agent that began and whose run nobody could read may still be at work, also one that only reads.
	if (!known && op.kind === "agent" && op.state === "started") {
		return {
			opId: op.id,
			priorState: op.state,
			resolvedState: "unknown",
			safety: op.safety,
			status: "needs_decision",
			canRetry: false,
			reason: "the agent started and nothing confirms that it ended: look at its run before starting another",
		};
	}
	if (op.safety === "idempotent" && probe.checkIdempotentState) {
		const check = probe.checkIdempotentState(op);
		if (check === "done") {
			return {
				opId: op.id,
				priorState: op.state,
				resolvedState: "completed",
				safety: op.safety,
				status: "already_completed",
				canRetry: false,
				reason: "idempotent post-state check confirmed operation already took effect",
			};
		}
		if (check === "missing") {
			if (op.effect) {
				return {
					opId: op.id,
					priorState: op.state,
					resolvedState: "unknown",
					safety: op.safety,
					status: "needs_decision",
					canRetry: false,
					reason: `operation has an effect on ${op.effect.file}; read it before writing`,
				};
			}
			return {
				opId: op.id,
				priorState: op.state,
				resolvedState: op.state,
				safety: op.safety,
				status: "can_retry",
				canRetry: true,
				reason: "idempotent check confirmed effect is absent and operation is safe to repeat",
			};
		}
		return {
			opId: op.id,
			priorState: op.state,
			resolvedState: "unknown",
			safety: op.safety,
			status: "needs_decision",
			canRetry: false,
			reason: "idempotent state could not be confirmed safely",
		};
	}
	if (op.safety === "readonly") {
		if (op.effect) {
			return {
				opId: op.id,
				priorState: op.state,
				resolvedState: "unknown",
				safety: op.safety,
				status: "needs_decision",
				canRetry: false,
				reason: `operation has an effect on ${op.effect.file}; read it before writing`,
			};
		}
		return {
			opId: op.id,
			priorState: op.state,
			resolvedState: op.state === "not_started" ? "not_started" : "failed",
			safety: op.safety,
			status: "can_retry",
			canRetry: true,
			reason: "verified read-only operation and still authorized",
		};
	}
	if (op.state === "not_started") {
		return {
			opId: op.id,
			priorState: op.state,
			resolvedState: "not_started",
			safety: op.safety,
			status: "needs_decision",
			canRetry: false,
			reason: "operation never started; confirm before executing side-effecting action",
		};
	}
	return {
		opId: op.id,
		priorState: op.state,
		resolvedState: "unknown",
		safety: "never",
		status: "needs_decision",
		canRetry: false,
		reason: "outcome is unknown and operation is non-idempotent/unsafe to repeat automatically",
	};
}

/** Compares a saved task checkpoint against the live workspace/environment without discarding unrelated valid state. */
export function checkTaskCompatibility(
	task: TaskCheckpoint,
	current: TaskFingerprint,
	extra: {
		readonly quotaExhausted?: boolean;
		readonly alternativePaidOptions?: readonly string[];
	} = {},
): CompatibilityReport {
	const validParts: string[] = [];
	const reevaluateParts: string[] = [];
	const warnings: string[] = [];
	const neverOverwrite: string[] = [];

	if (task.formatVersion > TASK_FORMAT_VERSION) {
		return {
			verdict: "incompatible",
			validParts: [],
			reevaluateParts: ["all"],
			warnings: [`checkpoint formatVersion ${task.formatVersion} is newer than supported v${TASK_FORMAT_VERSION}; file preserved untouched`],
			neverOverwrite: [],
		};
	}
	if (normProjectDir(task.projectDir) !== normProjectDir(current.workingDir)) {
		return {
			verdict: "incompatible",
			validParts: [],
			reevaluateParts: ["all"],
			warnings: [`checkpoint belongs to ${task.projectDir}, not ${current.workingDir}`],
			neverOverwrite: [],
		};
	}

	validParts.push("original_brief", "constraints", "corrections", "decisions");
	const prior = task.fingerprint;
	if (prior) {
		if (prior.gitBranch && current.gitBranch && prior.gitBranch !== current.gitBranch) {
			reevaluateParts.push("git_branch");
			warnings.push(`branch changed: ${prior.gitBranch} → ${current.gitBranch}`);
		} else {
			validParts.push("git_branch");
		}
		if (prior.gitHead && current.gitHead && prior.gitHead !== current.gitHead) {
			reevaluateParts.push("git_head");
			warnings.push(`HEAD moved: ${prior.gitHead.slice(0, 7)} → ${current.gitHead.slice(0, 7)}`);
		}
		const touched = new Set(task.files);
		for (const [file, prevHash] of Object.entries(prior.fileHashes)) {
			const nowHash = current.fileHashes[file];
			if (nowHash !== undefined && nowHash !== prevHash) {
				reevaluateParts.push(`file:${file}`);
				// Since the end of the last turn: by the user or by an agent that went on. Which of them, nobody recorded.
				warnings.push(`file ${nowHash === "missing" ? "deleted" : "changed"} since the last turn: ${file}`);
				neverOverwrite.push(file);
			} else if (touched.has(file) && nowHash === prevHash) {
				validParts.push(`file:${file}`);
			}
		}
		for (const file of current.changedFiles) {
			if (!prior.changedFiles.includes(file) && !touched.has(file)) {
				reevaluateParts.push(`new_file:${file}`);
				warnings.push(`new uncommitted file present: ${file}`);
				neverOverwrite.push(file);
			}
		}
		if (prior.changedFilesTotal !== undefined && prior.changedFilesTotal > prior.changedFiles.length) {
			const omitted = prior.changedFilesTotal - prior.changedFiles.length;
			reevaluateParts.push("git_changed_files");
			warnings.push(`uncommitted file list limited to ${prior.changedFiles.length} of ${prior.changedFilesTotal}; ${omitted} files not checked for new changes`);
		}
		if (prior.podaVersion !== current.podaVersion) {
			warnings.push(`PODA version updated: ${prior.podaVersion} → ${current.podaVersion} (compatible v${TASK_FORMAT_VERSION})`);
		}
		if (prior.orchestrator && current.orchestrator && (prior.orchestrator.cli !== current.orchestrator.cli || prior.orchestrator.model !== current.orchestrator.model)) {
			reevaluateParts.push("orchestrator");
			warnings.push(`orchestrator changed: ${prior.orchestrator.cli}/${prior.orchestrator.model} → ${current.orchestrator.cli}/${current.orchestrator.model}`);
		}
		const missingTools = prior.tools.filter((tool) => current.tools.length > 0 && !current.tools.includes(tool));
		if (missingTools.length > 0) {
			reevaluateParts.push("tools");
			warnings.push(`tools no longer available: ${missingTools.join(", ")}`);
		}
		const missingAgents = prior.agents.filter((agent) => current.agents.length > 0 && !current.agents.includes(agent));
		if (missingAgents.length > 0) {
			reevaluateParts.push("agents");
			warnings.push(`agents no longer available: ${missingAgents.join(", ")}`);
		}
		if (prior.permissions && current.permissions && prior.permissions !== current.permissions) {
			reevaluateParts.push("permissions");
			warnings.push(`permissions changed: ${prior.permissions} → ${current.permissions}`);
		}
	}
	if (extra.quotaExhausted) {
		reevaluateParts.push("quota");
		warnings.push("current provider quota exhausted — offering alternatives without switching accounts or selecting free models automatically");
	}
	return {
		verdict: reevaluateParts.length > 0 ? "partial_drift" : "compatible",
		validParts: [...new Set(validParts)],
		reevaluateParts: [...new Set(reevaluateParts)],
		warnings,
		neverOverwrite: [...new Set(neverOverwrite)],
		...(extra.quotaExhausted && extra.alternativePaidOptions?.length
			? { quotaAlternatives: [...extra.alternativePaidOptions] }
			: {}),
	};
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
const isOptionalString = (value: unknown): value is string | null | undefined => value === undefined || value === null || typeof value === "string";
const isNullableNumber = (value: unknown): value is number | null => value === null || isFiniteNumber(value);
const LIFECYCLE_STATES = new Set<TaskLifecycleState>(["active", "interrupted", "suspended", "cancelled", "completed"]);
const EVIDENCE_STATES = new Set<TaskEvidenceState>(["verified", "partial", "declared_only", "failed_checks", "none"]);
const OPERATION_STATES = new Set<OperationState>(["not_started", "started", "completed", "failed", "unknown", "pending_approval", "cancelled"]);
const OPERATION_SAFETIES = new Set<OperationSafety>(["readonly", "idempotent", "never"]);

const isValidOperation = (value: unknown): boolean =>
	isRecord(value) &&
	isString(value.id) &&
	isString(value.label) &&
	isString(value.kind) &&
	isString(value.safety) &&
	OPERATION_SAFETIES.has(value.safety as OperationSafety) &&
	isString(value.state) &&
	OPERATION_STATES.has(value.state as OperationState) &&
	isString(value.startedAt) &&
	isString(value.updatedAt) &&
	(value.files === undefined || isStringArray(value.files)) &&
	(value.deliveredServers === undefined || isStringArray(value.deliveredServers)) &&
	(value.confirmedServers === undefined || isStringArray(value.confirmedServers)) &&
	[value.runId, value.slot, value.note, value.authorizationId, value.pidStartedAt, value.runnerPidStartedAt].every(isOptionalString) &&
	(value.effect === undefined ||
		(isRecord(value.effect) && isString(value.effect.file) && isString(value.effect.before) && isString(value.effect.after))) &&
	(value.outcome === undefined || value.outcome === "rejected" || value.outcome === "failed") &&
	(value.endUnconfirmed === undefined || value.endUnconfirmed === true) &&
	(value.filesUncertain === undefined || value.filesUncertain === true);

const isValidConstraint = (value: unknown): boolean =>
	isRecord(value) &&
	isString(value.id) &&
	isString(value.text) &&
	isStringArray(value.origins) &&
	(value.state === "active" || value.state === "revoked") &&
	isOptionalString(value.revokedBy) &&
	(value.unclear === undefined || (isRecord(value.unclear) && isString(value.unclear.by) && isString(value.unclear.text))) &&
	(value.scope === "task" || value.scope === "inherited");

const isValidAuthorization = (value: unknown): boolean =>
	isRecord(value) && isString(value.id) && isString(value.scope) && isString(value.grantedAt) && isOptionalString(value.revokedAt) && isOptionalString(value.mark);

const isValidTest = (value: unknown): boolean =>
	isRecord(value) &&
	isString(value.name) &&
	typeof value.ok === "boolean" &&
	isString(value.at) &&
	isOptionalString(value.scope) &&
	isOptionalString(value.detail) &&
	(value.files === undefined || isStringArray(value.files)) &&
	(value.revision === undefined || (isRecord(value.revision) && Object.values(value.revision).every(isString)));

const isValidDecision = (value: unknown): boolean =>
	isRecord(value) && isString(value.id) && isString(value.prompt) && typeof value.resolved === "boolean" && isString(value.at) && isOptionalString(value.resolution);

const isValidLiveMessage = (value: unknown): boolean =>
	isRecord(value) &&
	isString(value.id) &&
	isFiniteNumber(value.seq) &&
	isString(value.text) &&
	typeof value.critico === "boolean" &&
	isString(value.state) &&
	isOptionalString(value.note) &&
	isOptionalString(value.receiptHash) &&
	isString(value.at) &&
	isString(value.updatedAt);

const isValidFingerprint = (value: unknown): boolean =>
	isRecord(value) &&
	isString(value.workingDir) &&
	(value.gitBranch === null || isString(value.gitBranch)) &&
	(value.gitHead === null || isString(value.gitHead)) &&
	isStringArray(value.changedFiles) &&
	isRecord(value.fileHashes) &&
	Object.values(value.fileHashes).every(isString) &&
	isString(value.podaVersion) &&
	isFiniteNumber(value.formatVersion) &&
	isStringArray(value.tools) &&
	isStringArray(value.agents);

/** Structural check of every field that the rest of the module reads without guarding. */
function isValidTaskCheckpoint(value: unknown): value is TaskCheckpoint {
	if (!isRecord(value)) return false;
	if (!isString(value.id) || !isString(value.title) || !isOptionalString(value.parentTaskId) || !isOptionalString(value.conversationId)) return false;
	if (!isFiniteNumber(value.formatVersion) || !isString(value.projectDir)) return false;
	if (!isString(value.state) || !LIFECYCLE_STATES.has(value.state as TaskLifecycleState)) return false;
	if (!isString(value.evidence) || !EVIDENCE_STATES.has(value.evidence as TaskEvidenceState)) return false;
	if (!isString(value.originalBriefHash) || !isFiniteNumber(value.originalBriefChars)) return false;
	if (!isString(value.briefPreview) || !isString(value.currentGoal)) return false;
	if (!isStringArray(value.constraints)) return false;
	if (value.constraintItems !== undefined && !(Array.isArray(value.constraintItems) && value.constraintItems.every(isValidConstraint))) return false;
	if (!isStringArray(value.corrections) || !isStringArray(value.instructions) || !isStringArray(value.declaredNotes)) return false;
	if (!Array.isArray(value.authorizations) || !value.authorizations.every(isValidAuthorization)) return false;
	if (!Array.isArray(value.operations) || !value.operations.every(isValidOperation)) return false;
	if (!isStringArray(value.files)) return false;
	if (!Array.isArray(value.tests) || !value.tests.every(isValidTest)) return false;
	if (value.pendingFailures !== undefined && !(Array.isArray(value.pendingFailures) && value.pendingFailures.every(isValidTest))) return false;
	if (!isStringArray(value.agents)) return false;
	if (!Array.isArray(value.decisions) || !value.decisions.every(isValidDecision)) return false;
	if (
		!isRecord(value.spend) ||
		!isNullableNumber(value.spend.input) ||
		!isNullableNumber(value.spend.output) ||
		!isNullableNumber(value.spend.cacheRead) ||
		!isNullableNumber(value.spend.apiEquivUsd) ||
		!isNullableNumber(value.spend.billedUsd)
	) {
		return false;
	}
	if (value.orchestrator !== null && !(isRecord(value.orchestrator) && isString(value.orchestrator.cli) && isString(value.orchestrator.model) && isString(value.orchestrator.effort))) return false;
	if (value.sessionRef !== undefined && value.sessionRef !== null && !(isRecord(value.sessionRef) && isString(value.sessionRef.cli) && isString(value.sessionRef.id))) return false;
	if (value.lastVerifiedState !== null && !isString(value.lastVerifiedState)) return false;
	if (value.nextAction !== null && !isString(value.nextAction)) return false;
	if (value.fingerprint !== undefined && !isValidFingerprint(value.fingerprint)) return false;
	if (!isString(value.createdAt) || !isString(value.updatedAt)) return false;
	if (!isFiniteNumber(value.lastEventSeq) || value.lastEventSeq < 0 || !Number.isInteger(value.lastEventSeq)) return false;
	if (value.liveMessages !== undefined && !(Array.isArray(value.liveMessages) && value.liveMessages.every(isValidLiveMessage))) return false;
	if (value.liveSettled !== undefined && !isStringArray(value.liveSettled)) return false;
	if (value.lastProblem !== undefined && value.lastProblem !== null && !(isRecord(value.lastProblem) && isString(value.lastProblem.note) && isString(value.lastProblem.at))) return false;
	return true;
}

function parseEventLine(line: string): TaskEvent | null {
	try {
		const parsed = JSON.parse(line) as Partial<TaskEvent>;
		if (parsed && typeof parsed.seq === "number" && typeof parsed.taskId === "string" && typeof parsed.type === "string" && parsed.data && typeof parsed.data === "object") {
			return parsed as TaskEvent;
		}
	} catch {
		// Skip truncated line written during a crash.
	}
	return null;
}

function splitLogLines(raw: string): string[] {
	return raw.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function parseEventLines(raw: string): TaskEvent[] {
	const events: TaskEvent[] = [];
	for (const line of splitLogLines(raw)) {
		if (!line.trim()) continue;
		const parsed = parseEventLine(line);
		if (parsed) events.push(parsed);
	}
	return events;
}

interface LogDamage {
	readonly segment: string;
	readonly line: number;
	readonly beforeSeq: number | null;
	readonly afterSeq: number | null;
	readonly unreadable: boolean;
}

interface LogRead {
	readonly events: readonly TaskEvent[];
	readonly damage: readonly LogDamage[];
}

/** Both ends included. */
type SeqRange = readonly [number, number];
const MAX_SAID_RANGES = 20;

/** As ranges, never one by one: a damaged number may be as big as it likes. */
function missingEventNumbers(events: readonly TaskEvent[], knownLastSeq = 0): SeqRange[] {
	const seen = [...new Set(events.map((event) => event.seq).filter((seq) => Number.isSafeInteger(seq)))].sort((a, b) => a - b);
	const missing: SeqRange[] = [];
	let expected = 1;
	for (const seq of seen) {
		if (seq > expected) missing.push([expected, seq - 1]);
		expected = Math.max(expected, seq + 1);
	}
	if (Number.isSafeInteger(knownLastSeq) && knownLastSeq >= expected) missing.push([expected, knownLastSeq]);
	return missing;
}

const sayMissing = (missing: readonly SeqRange[]): string =>
	[...missing.slice(0, MAX_SAID_RANGES).map(([from, to]) => (from === to ? `#${from}` : `#${from}-#${to}`)), ...(missing.length > MAX_SAID_RANGES ? [`… (+${missing.length - MAX_SAID_RANGES})`] : [])].join(", ");

const damageHasGap = (damage: LogDamage, missing: readonly SeqRange[]): boolean =>
	missing.some(([from, to]) => to > (damage.beforeSeq ?? 0) && from < (damage.afterSeq ?? Infinity));

/**
 * Whether an event makes its task the active one when there is none: what the user says or resumes. The late result of an
 * agent does not: after a damaged checkpoint it would choose the task instead of the user.
 */
const takesOver = (type: TaskEventType, state: TaskLifecycleState): boolean =>
	type === "instruction" || type === "correction" || type === "goal_change" || type === "recovered" || (type === "state" && (state === "active" || state === "interrupted"));

/** Whether the file ends in the middle of a line, as a process that died while writing leaves it. */
function endsInCutLine(path: string): boolean {
	try {
		const { size } = statSync(path);
		if (size === 0) return false;
		const fd = openSync(path, "r");
		try {
			const last = Buffer.alloc(1);
			readSync(fd, last, 0, 1, size - 1);
			return last[0] !== 0x0a;
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
}

/** Writing agents whose end is not confirmed: a started one or one that recorded an unconfirmed stop. */
export function openWriters(operations: readonly TaskOperation[]): TaskOperation[] {
	return operations.filter((op) => op.kind === "agent" && op.writes === true && (op.state === "started" || op.endUnconfirmed === true));
}
const normEvidencePath = (path: string): string => normVerificationFile(path);

/**
 * Pure factual checkpoint update (#872): on disk we store ONLY facts (operations, tests, declared notes),
 * NEVER `"verified"` as a stored evidence state. Verification is always decided on demand by `decideVerification`.
 */
function factsAfter(
	current: Pick<TaskCheckpoint, "evidence" | "lastVerifiedState" | "tests" | "pendingFailures">,
	event: TaskEvent,
): Pick<TaskCheckpoint, "evidence" | "lastVerifiedState" | "tests" | "pendingFailures"> {
	// Never keep or write "verified" on disk; older checkpoints with "verified" degrade to factual "none".
	const baseEvidence: TaskEvidenceState = current.evidence === "verified" ? "none" : current.evidence;
	const base = {
		evidence: baseEvidence,
		lastVerifiedState: current.evidence === "verified" ? null : current.lastVerifiedState,
		tests: current.tests,
		...(current.pendingFailures !== undefined ? { pendingFailures: current.pendingFailures } : {}),
	};
	switch (event.type) {
		case "declared": {
			const text = typeof event.data.text === "string" ? event.data.text : "";
			return text && base.evidence === "none" ? { ...base, evidence: "declared_only" } : base;
		}
		case "test": {
			const result = event.data.result as TaskTestResult | undefined;
			if (!result?.name) return base;
			const all = [...base.tests, result].slice(-MAX_CHECKPOINT_TESTS);
			if (!result.ok) {
				const prev = base.pendingFailures ?? [];
				const nextPending = [...prev.filter((p) => p.name !== result.name || p.scope !== result.scope), result].slice(-MAX_PENDING_FAILURES);
				return {
					tests: all,
					evidence: "failed_checks",
					lastVerifiedState: `test failed: ${result.name}`,
					pendingFailures: nextPending,
				};
			}
			// Passing test recorded as fact; only clear a pending failure when the passing test's scope & revision cover it.
			const prev = base.pendingFailures ?? [];
			const passScope = parseVerificationScope(Array.isArray(result.files) && result.files.length > 0 ? result.files : result.scope, result.name);
			const remaining = prev.filter((fail) => {
				if (fail.name !== result.name) return true;
				if (!TEST_SCRIPT_RE.test(result.name)) return false;
				const failScope = parseVerificationScope(Array.isArray(fail.files) && fail.files.length > 0 ? fail.files : fail.scope, fail.name);
				if (!testScopeIncludes(passScope, failScope)) return true;
				const reqFiles = failScope.length > 0 ? failScope : Object.keys(fail.revision ?? {});
				if (reqFiles.length > 0 && !(revisionCoversFiles(result.revision, reqFiles) || (passScope.length === 0 && isFullRevision(result.revision) && sawFiles(result.revision, reqFiles)))) {
					return true;
				}
				return false;
			});
			return {
				tests: all,
				evidence: remaining.length > 0 ? "failed_checks" : base.evidence === "failed_checks" ? "none" : base.evidence,
				lastVerifiedState: remaining.length > 0 ? `test failed: ${remaining.at(-1)!.name}` : `test passed: ${result.name}`,
				...(remaining.length > 0 ? { pendingFailures: remaining } : {}),
			};
		}
		case "verified":
		case "audit":
		case "evidence_reconciled": {
			// Recorded strictly as historical facts; never sets evidence: "verified" on disk.
			const text = typeof event.data.text === "string" ? event.data.text : null;
			return {
				...base,
				...(text ? { lastVerifiedState: text } : {}),
			};
		}
		default:
			return base;
	}
}

export interface AnchoredTaskBaseline {
	readonly id: string;
	readonly seq: number;
	readonly takenAtMs?: number;
	readonly baseline: SerializedBaseline;
	readonly kind: "reconciled" | "audit" | "initial";
}

/**
 * Extracts the anchor baseline and first-write metadata from task events (pure, zero decisions).
 * Anchors on the last reconciled/audit baseline or the initial `baselineBefore` event,
 * and records `firstWriteSeq` / `firstWriteAtMs` across ALL writes (including `/manos` edit/undo, B2).
 */
export function taskBaselineFacts(events: readonly TaskEvent[]): {
	readonly anchor: AnchoredTaskBaseline | null;
	readonly initialBaseline: AnchoredTaskBaseline | null;
	readonly firstWriteSeq?: number;
	readonly firstWriteAtMs?: number;
	readonly reconciledUpToSeq: number;
	readonly reconciledFiles: readonly string[];
} {
	let initialBaseline: AnchoredTaskBaseline | null = null;
	let latestReconciledOrAudit: AnchoredTaskBaseline | null = null;
	let firstWriteSeq: number | undefined;
	let firstWriteAtMs: number | undefined;
	let reconciledUpToSeq = 0;
	let reconciledFiles: readonly string[] = [];

	for (const event of events) {
		if (event.type === "evidence_reconciled") {
			const upTo = typeof event.data.reconciledUpToSeq === "number" ? event.data.reconciledUpToSeq : event.seq;
			if (upTo >= reconciledUpToSeq) {
				reconciledUpToSeq = upTo;
				reconciledFiles = Array.isArray(event.data.files) ? event.data.files.filter((f): f is string => typeof f === "string") : [];
			}
			if (event.data.baseline && typeof event.data.baseline === "object") {
				const baseline = event.data.baseline as SerializedBaseline;
				const id = typeof event.data.nextBaselineId === "string" && event.data.nextBaselineId
					? event.data.nextBaselineId
					: typeof event.data.baselineId === "string" && event.data.baselineId
						? event.data.baselineId
						: `base-${event.seq}-${baseline.treeDigest.slice(0, 8)}`;
				const takenAtMs = Date.parse(baseline.takenAt);
				latestReconciledOrAudit = {
					id,
					seq: event.seq,
					...(Number.isFinite(takenAtMs) ? { takenAtMs } : {}),
					baseline,
					kind: "reconciled",
				};
			}
			continue;
		}
		if ((event.type === "verified" || event.type === "audit") && event.data.baseline && typeof event.data.baseline === "object") {
			const baseline = event.data.baseline as SerializedBaseline;
			const id = typeof event.data.baselineId === "string" && event.data.baselineId
				? event.data.baselineId
				: `base-${event.seq}-${baseline.treeDigest.slice(0, 8)}`;
			const takenAtMs = Date.parse(baseline.takenAt);
			latestReconciledOrAudit = {
				id,
				seq: event.seq,
				...(Number.isFinite(takenAtMs) ? { takenAtMs } : {}),
				baseline,
				kind: "audit",
			};
			continue;
		}
		if (event.type === "op_update") {
			const op = event.data.op as TaskOperation | undefined;
			const isWriteOp = Boolean(
				op &&
				op.outcome !== "rejected" &&
				op.state !== "not_started" &&
				op.state !== "pending_approval" &&
				(op.writes === true || op.kind === "edit" || op.kind === "undo"),
			);
			if (isWriteOp && firstWriteSeq === undefined) {
				firstWriteSeq = event.seq;
				const ms = Date.parse(op!.startedAt || event.at);
				if (Number.isFinite(ms)) firstWriteAtMs = ms;
			}
			if (!initialBaseline && event.data.baselineBefore && typeof event.data.baselineBefore === "object") {
				const baseline = event.data.baselineBefore as SerializedBaseline;
				const id = typeof event.data.baselineId === "string" && event.data.baselineId
					? event.data.baselineId
					: `base-${event.seq}-${baseline.treeDigest.slice(0, 8)}`;
				const takenAtMs = Date.parse(baseline.takenAt);
				initialBaseline = {
					id,
					seq: event.seq,
					...(Number.isFinite(takenAtMs) ? { takenAtMs } : {}),
					baseline,
					kind: "initial",
				};
			}
		}
	}

	return {
		anchor: latestReconciledOrAudit ?? initialBaseline,
		initialBaseline,
		...(firstWriteSeq !== undefined ? { firstWriteSeq } : {}),
		...(firstWriteAtMs !== undefined ? { firstWriteAtMs } : {}),
		reconciledUpToSeq,
		reconciledFiles,
	};
}

/**
 * Collects pure facts from a task's event log and delegates 100% of the verification verdict
 * to `decideVerification` (#872). Old `"verified"` events on disk are read strictly as audit facts.
 */
export function evaluateTaskVerification(params: {
	readonly taskId: string;
	readonly events: readonly TaskEvent[];
	readonly historyIncomplete?: boolean;
	readonly project?: string;
	readonly observation: VerificationObservationInput;
	readonly extraChangedFiles?: readonly string[];
	readonly extraFileHashes?: Readonly<Record<string, string>>;
	readonly requireBaseline?: boolean;
}): VerificationVerdict {
	const { taskId, events, observation } = params;
	const baseFacts = taskBaselineFacts(events);
	const latestOp = new Map<string, { readonly op: TaskOperation; readonly seq: number }>();
	const laterChanges: { readonly file: string; readonly atMs: number }[] = [];

	let hasNewEvidence = false;
	for (const event of events) {
		if (event.type === "op_update") {
			const op = event.data.op as TaskOperation | undefined;
			if (!op?.id) continue;
			latestOp.set(op.id, { op, seq: event.seq });
			if (
				op.evidenceState !== undefined ||
				op.blocksVerification !== undefined ||
				event.data.baselineBefore !== undefined
			) {
				hasNewEvidence = true;
			}
			const isWriter = op.writes === true || op.kind === "edit" || op.kind === "undo";
			if (isWriter && op.outcome !== "rejected" && op.state !== "not_started" && op.state !== "pending_approval") {
				const atMs = Date.parse(op.updatedAt || event.at);
				if (Number.isFinite(atMs)) {
					const opFiles = [...(op.files ?? []), ...(op.effect?.file ? [op.effect.file] : [])];
					for (const f of opFiles) {
						if (f.trim()) laterChanges.push({ file: f, atMs });
					}
				}
			}
		} else if (event.type === "audit" || event.type === "verified") {
			if (typeof event.data.treeDigest === "string" || typeof event.data.ownEvidenceComplete === "boolean") {
				hasNewEvidence = true;
			}
		} else if (event.type === "test") {
			const res = event.data.result as TaskTestResult | undefined;
			if (typeof res?.treeDigest === "string" || typeof res?.evidenceComplete === "boolean") {
				hasNewEvidence = true;
			}
		} else if (event.type === "evidence_reconciled") {
			hasNewEvidence = true;
		}
	}

	const allOps = [...latestOp.values()];
	const changedMap = new Map<string, string>();
	const leftHashes: Record<string, string> = {};
	for (const f of baseFacts.reconciledFiles) {
		if (f.trim()) changedMap.set(normVerificationFile(f), f);
	}
	for (const f of params.extraChangedFiles ?? []) {
		if (f.trim()) changedMap.set(normVerificationFile(f), f);
	}
	if (params.extraFileHashes) {
		for (const [f, h] of Object.entries(params.extraFileHashes)) leftHashes[f] = h;
	}

	let wrote = false;
	let incomplete = false;
	const captureReasons: string[] = [];
	const reasonDetails: string[] = [];
	let sensitiveChanged = 0;
	const gitProtectedChanged: string[] = [];
	const nestedReposChanged: string[] = [];
	let ignoreRulesChanged = false;
	let unconfirmedStop = false;
	let filesUncertain = false;
	const generatedChanged: string[] = [];
	const operative: string[] = [];
	const operativeChanged: string[] = [];
	let unattributedCount = 0;
	let lastWriteAtMs = Number.NEGATIVE_INFINITY;

	for (const { op, seq } of allOps) {
		if (op.kind === "read" || op.kind === "look" || op.kind === "test") continue;
		if (op.outcome === "rejected" || op.state === "not_started" || op.state === "pending_approval") continue;
		const isWriter = op.writes === true || op.kind === "edit" || op.kind === "undo";
		if (isWriter) wrote = true;
		const opAtMs = Date.parse(op.updatedAt || op.startedAt);
		if (isWriter && Number.isFinite(opAtMs)) lastWriteAtMs = Math.max(lastWriteAtMs, opAtMs);

		const files = [...(op.files ?? []), ...(op.effect?.file ? [op.effect.file] : [])].filter((f) => f.trim());
		for (const f of files) changedMap.set(normVerificationFile(f), f);
		if (op.effect?.file && op.effect.after && op.state !== "failed" && op.state !== "cancelled") {
			leftHashes[op.effect.file] = op.effect.after;
		}
		for (const g of op.generatedChanged ?? []) generatedChanged.push(g);
		for (const o of op.operative ?? []) operative.push(o);
		for (const oc of op.operativeChanged ?? []) operativeChanged.push(oc);
		if (op.unattributedCount && op.unattributedCount > 0) unattributedCount += op.unattributedCount;

		const reconciled = baseFacts.reconciledUpToSeq > 0 && seq <= baseFacts.reconciledUpToSeq;
		if (reconciled) continue;

		if (op.endUnconfirmed === true) unconfirmedStop = true;
		if (op.filesUncertain === true) filesUncertain = true;
		if (op.evidenceState === "no_evidence" || op.blocksVerification === true) {
			incomplete = true;
			if (op.captureReasons?.length) captureReasons.push(...op.captureReasons);
			if (op.evidenceReasons?.length) reasonDetails.push(...op.evidenceReasons);
		}
		if (op.sensitiveChanged && op.sensitiveChanged > 0) sensitiveChanged += op.sensitiveChanged;
		if (op.gitProtectedChanged?.length) gitProtectedChanged.push(...op.gitProtectedChanged);
		if (op.nestedReposChanged?.length) nestedReposChanged.push(...op.nestedReposChanged);
		if (op.ignoreRulesChanged === true) ignoreRulesChanged = true;
		if (files.length === 0 && op.files === undefined && op.writes === true && (op.kind === "agent" || (op.state !== "failed" && op.state !== "cancelled"))) {
			filesUncertain = true;
		}
	}

	// Audits from task events (reading legacy `verified` events strictly as audit facts).
	const auditEvents = events.filter((e) => e.type === "audit" || e.type === "verified");
	const problemEvents = auditEvents.filter((e) => e.data.problems === true);
	const audits: VerificationAuditInput[] = [];
	let unresolvedDefects = 0;
	let lastProblemAtMs = Number.NEGATIVE_INFINITY;

	for (const pe of problemEvents) {
		const ms = Date.parse(pe.at);
		if (Number.isFinite(ms)) lastProblemAtMs = Math.max(lastProblemAtMs, ms);
		unresolvedDefects += 1;
	}

	for (const ev of auditEvents) {
		if (ev.data.problems === true) continue;
		const runId = typeof ev.data.runId === "string" ? ev.data.runId : `event-${ev.seq}`;
		const files = Array.isArray(ev.data.files) ? ev.data.files.filter((f): f is string => typeof f === "string") : [];
		const hashes = (ev.data.hashes && typeof ev.data.hashes === "object" ? ev.data.hashes : undefined) as Readonly<Record<string, string>> | undefined;
		const coverage = (ev.data.auditCoverage === "full" || ev.data.auditCoverage === "partial" || ev.data.auditCoverage === "none")
			? ev.data.auditCoverage
			: (ev.type === "verified" && files.length > 0 ? "full" : "none");
		const isClean = ev.type === "verified" || ev.data.clean === true || (ev.data.problems !== true && coverage === "full" && files.length > 0);
		if (!isClean) continue;
		// Find files doubted by a later problem audit on the same hash.
		const doubtedFiles: string[] = [];
		for (const f of files) {
			const fk = normVerificationFile(f);
			const fHash = hashes?.[f] ?? (hashes ? Object.entries(hashes).find(([p]) => normVerificationFile(p) === fk)?.[1] : undefined);
			if (!fHash) continue;
			const doubted = problemEvents.some((pe) => {
				if (pe.seq <= ev.seq) return false;
				const ph = (pe.data.hashes && typeof pe.data.hashes === "object" ? pe.data.hashes : {}) as Record<string, unknown>;
				return Object.entries(ph).some(([p, h]) => normVerificationFile(p) === fk && h === fHash);
			});
			if (doubted) doubtedFiles.push(f);
		}
		const ownEvidenceComplete =
			typeof ev.data.ownEvidenceComplete === "boolean"
				? ev.data.ownEvidenceComplete
				: typeof ev.data.treeDigest === "string" && ev.data.treeDigest.length > 0;
		const treeUnchangedDuring =
			typeof ev.data.treeUnchangedDuring === "boolean"
				? ev.data.treeUnchangedDuring
				: !(Array.isArray(ev.data.postAuditDrift) && ev.data.postAuditDrift.length > 0);
		const noWritersDuring =
			typeof ev.data.noWritersDuring === "boolean"
				? ev.data.noWritersDuring
				: !(Array.isArray(ev.data.openWriters) && ev.data.openWriters.length > 0);
		audits.push({
			runId,
			atMs: Date.parse(ev.at) || 0,
			clean: true,
			conclusive: true,
			coverage,
			files,
			...(hashes ? { hashes } : {}),
			...(typeof ev.data.treeDigest === "string" ? { treeDigest: ev.data.treeDigest } : {}),
			...(typeof ev.data.pathsDigest === "string" ? { pathsDigest: ev.data.pathsDigest } : {}),
			ownEvidenceComplete,
			treeUnchangedDuring,
			noWritersDuring,
			...(doubtedFiles.length > 0 ? { doubtedFiles } : {}),
			...(params.project ? { project: params.project } : {}),
		});
	}

	// Tests from task events.
	const tests: VerificationTestInput[] = [];
	for (const ev of events) {
		if (ev.type !== "test") continue;
		const result = ev.data.result as TaskTestResult | undefined;
		if (!result || typeof result.ok !== "boolean" || !isTestName(result.name)) continue;
		const scope = parseVerificationScope(Array.isArray(result.files) && result.files.length > 0 ? result.files : result.scope, result.name);
		tests.push({
			name: result.name,
			atMs: Date.parse(result.at || ev.at) || 0,
			ok: result.ok,
			scope,
			...(result.revision ? { revision: result.revision } : {}),
			...(result.treeDigest ? { treeDigest: result.treeDigest } : {}),
			...(result.pathsDigest ? { pathsDigest: result.pathsDigest } : {}),
			...(result.evidenceComplete !== undefined ? { ownEvidenceComplete: result.evidenceComplete && result.blocksVerification !== true } : {}),
			...(result.treeUnchangedDuring !== undefined ? { treeUnchangedDuring: result.treeUnchangedDuring } : {}),
			...(result.noWritersDuring !== undefined ? { noWritersDuring: result.noWritersDuring } : {}),
			...(params.project ? { project: params.project } : {}),
		});
	}

	// Own open writers of this task (merged into observation).
	const ownOpenWriters = openWriters(allOps.map((x) => x.op)).map((op) => `${taskId}:${op.slot || op.label || op.id}`);
	const mergedObservation: VerificationObservationInput = {
		...observation,
		openWritersBefore: [...new Set([...ownOpenWriters, ...(observation.openWritersBefore ?? [])])],
	};

	const baselineInput: VerificationBaselineInput | undefined =
		params.requireBaseline !== false && (hasNewEvidence || baseFacts.anchor !== null)
			? baseFacts.anchor
				? {
						present: true,
						treeDigest: baseFacts.anchor.baseline.treeDigest,
						seq: baseFacts.initialBaseline?.seq ?? baseFacts.anchor.seq,
						...(baseFacts.initialBaseline?.takenAtMs !== undefined
							? { takenAtMs: baseFacts.initialBaseline.takenAtMs }
							: baseFacts.anchor.takenAtMs !== undefined
								? { takenAtMs: baseFacts.anchor.takenAtMs }
								: {}),
						...(baseFacts.firstWriteSeq !== undefined ? { firstWriteSeq: baseFacts.firstWriteSeq } : {}),
						...(baseFacts.firstWriteAtMs !== undefined ? { firstWriteAtMs: baseFacts.firstWriteAtMs } : {}),
						codeHashes: baseFacts.anchor.baseline.codeHashes,
					}
				: { present: false }
			: undefined;

	const input: VerificationInput = {
		subject: {
			kind: "task",
			id: taskId,
			...(params.project ? { project: params.project } : {}),
			wrote,
			legacy: !hasNewEvidence,
			fixedAfterProblems: lastProblemAtMs > Number.NEGATIVE_INFINITY && lastWriteAtMs > lastProblemAtMs,
		},
		...(baselineInput ? { baseline: baselineInput } : {}),
		changes: {
			files: [...changedMap.values()],
			known: true,
			...(Object.keys(leftHashes).length > 0 ? { leftHashes } : {}),
			...(laterChanges.length > 0 ? { laterChanges } : {}),
			allowUnrecordedLeftForTests: true,
			allowUnrecordedLeftForAudits: true,
		},
		inventory: {
			incomplete,
			...(captureReasons.length > 0 ? { captureReasons } : {}),
			...(reasonDetails.length > 0 ? { reasonDetails } : {}),
			sensitiveChanged,
			gitProtectedChanged,
			nestedReposChanged,
			ignoreRulesChanged,
			unconfirmedStop,
			filesUncertain,
			historyIncomplete: params.historyIncomplete === true,
			generatedChanged,
			operative,
			operativeChanged,
			unattributedCount,
		},
		audits,
		tests,
		defects: {
			count: unresolvedDefects,
			corrected: false,
			...(lastProblemAtMs > Number.NEGATIVE_INFINITY ? { lastProblemAtMs } : {}),
		},
		observation: mergedObservation,
	};

	return decideVerification(input);
}

function applyEvent(base: TaskCheckpoint | null, event: TaskEvent, workingDir: string): TaskCheckpoint | null {
	const d = event.data;
	if (event.type === "task_start") {
		const briefPreview = typeof d.briefPreview === "string" ? d.briefPreview : "";
		// The start of the task already took them from the whole brief; the preview, cut in the middle, only serves without that.
		const said = Array.isArray(d.constraints) ? d.constraints.map(String) : extractCriticalConstraints(briefPreview);
		const inherited = Array.isArray(d.inherited) ? d.inherited.map(String) : [];
		const items = addConstraints(addConstraints([], inherited, `parent:${String(d.parentTaskId ?? "")}`, event.seq, "inherited"), said, `event:${event.seq}`, event.seq);
		return withConstraints({
			id: event.taskId,
			...(typeof d.conversationId === "string" && d.conversationId ? { conversationId: d.conversationId } : {}),
			...(typeof d.parentTaskId === "string" && d.parentTaskId ? { parentTaskId: d.parentTaskId } : {}),
			title: typeof d.title === "string" ? d.title : briefPreview.slice(0, 90),
			formatVersion: TASK_FORMAT_VERSION,
			state: "active",
			evidence: "none",
			projectDir: typeof d.projectDir === "string" ? d.projectDir : workingDir,
			originalBriefHash: typeof d.originalBriefHash === "string" ? d.originalBriefHash : "",
			originalBriefChars: typeof d.originalBriefChars === "number" ? d.originalBriefChars : briefPreview.length,
			briefPreview,
			currentGoal: typeof d.currentGoal === "string" ? d.currentGoal : briefPreview.slice(0, 400),
			constraints: [],
			corrections: [],
			instructions: [],
			authorizations: [],
			operations: [],
			files: [],
			tests: [],
			agents: [],
			decisions: [],
			spend: { ...EMPTY_SPEND },
			orchestrator: (d.orchestrator as TaskCheckpoint["orchestrator"]) ?? null,
			sessionRef: (d.sessionRef as TaskCheckpoint["sessionRef"]) ?? null,
			lastVerifiedState: null,
			declaredNotes: [],
			nextAction: typeof d.nextAction === "string" ? d.nextAction : null,
			...(isValidFingerprint(d.fingerprint) ? { fingerprint: d.fingerprint as TaskFingerprint } : {}),
			createdAt: event.at,
			updatedAt: event.at,
			lastEventSeq: event.seq,
		}, items);
	}
	if (!base) return null;
	const next: TaskCheckpoint = { ...base, ...factsAfter(base, event), updatedAt: event.at, lastEventSeq: Math.max(base.lastEventSeq, event.seq) };
	const origin = `event:${event.seq}`;
	const saying = (text: string, change: Partial<TaskCheckpoint>): TaskCheckpoint =>
		text ? withConstraints({ ...next, ...change }, applyConstraintText(constraintItemsOf(next), text, origin, event.seq)) : next;
	switch (event.type) {
		case "instruction": {
			const text = typeof d.text === "string" ? d.text : "";
			return saying(text, { instructions: [...next.instructions.slice(-29), text] });
		}
		case "correction": {
			const text = typeof d.text === "string" ? d.text : "";
			return saying(text, { corrections: [...next.corrections.slice(-29), text] });
		}
		case "goal_change": {
			const goal = typeof d.goal === "string" ? d.goal : "";
			return saying(goal, { currentGoal: goal });
		}
		case "constraint":
			return typeof d.text === "string" ? withConstraints(next, addConstraints(constraintItemsOf(next), [d.text], origin, event.seq)) : next;
		case "constraint_revoked": {
			const items = constraintItemsOf(next);
			const named = typeof d.id === "string" ? d.id : typeof d.text === "string" ? d.text : "";
			const part = typeof d.pattern === "string" ? normalizeConstraintKey(d.pattern) : "";
			// A part of the text names a constraint only when no other one has it.
			const withPart = part ? items.filter((c) => c.state === "active" && normalizeConstraintKey(c.text).includes(part)) : [];
			const target = named || (withPart.length === 1 ? withPart[0]!.id : "");
			return target ? withConstraints(next, revokeConstraint(items, { target, clear: true, clause: target }, origin)) : next;
		}
		case "authorization": {
			const auth = d.authorization as TaskAuthorization | undefined;
			if (!auth?.id || !auth?.scope) return next;
			return { ...next, authorizations: [...next.authorizations.filter((a) => a.id !== auth.id), { ...auth, ...(d.screen === true ? { grantSeq: event.seq } : {}) }] };
		}
		case "authorization_revoked": {
			const id = typeof d.id === "string" ? d.id : "";
			return { ...next, authorizations: next.authorizations.map((a) => (a.id === id ? { ...a, revokedAt: event.at, ...(d.temporary === true ? { temporary:true } : { temporary:false }), ...(d.expired === true ? { expired: true } : {}) } : a)) };
		}
		case "op_update": {
			const op = d.op as TaskOperation | undefined;
			if (!op?.id) return next;
			const ops = [...next.operations.filter((o) => o.id !== op.id), op];
			if (ops.length > MAX_CHECKPOINT_OPS) {
				const settled = ops.findIndex(o => ["completed","failed","cancelled"].includes(o.state));
				if (settled >= 0) ops.splice(settled, 1);
			}
			const files = op.files?.length ? [...new Set([...next.files, ...op.files])].slice(-MAX_CHECKPOINT_FILES) : next.files;
			const agents = op.slot ? [...new Set([...next.agents, op.slot])].slice(-40) : next.agents;
			return { ...next, operations: ops, files, agents };
		}
		case "declared": {
			const text = typeof d.text === "string" ? d.text : "";
			return text ? { ...next, declaredNotes: [...next.declaredNotes.slice(-19), text] } : next;
		}
		case "decision": {
			const decision = d.decision as TaskDecision | undefined;
			if (!decision?.id) return next;
			return { ...next, decisions: [...next.decisions.filter((x) => x.id !== decision.id), decision] };
		}
		case "decision_resolved": {
			const id = typeof d.id === "string" ? d.id : "";
			const resolution = typeof d.resolution === "string" ? d.resolution : undefined;
			return { ...next, decisions: next.decisions.map((x) => (x.id === id ? { ...x, resolved: true, ...(resolution ? { resolution } : {}) } : x)) };
		}
		case "state": {
			const state = d.state as TaskLifecycleState | undefined;
			return {
				...next,
				...(state ? { state } : {}),
				...(state === "active" ? { lastProblem: null } : {}),
				...(typeof d.nextAction === "string" || d.nextAction === null ? { nextAction: d.nextAction } : {}),
				...(d.sessionRef !== undefined ? { sessionRef: d.sessionRef as TaskCheckpoint["sessionRef"] } : {}),
				...(d.orchestrator !== undefined ? { orchestrator: d.orchestrator as TaskCheckpoint["orchestrator"] } : {}),
				...(d.fingerprint !== undefined ? { fingerprint: d.fingerprint as TaskFingerprint } : {}),
			};
		}
		case "spend": {
			return {
				...next,
				spend: {
					input: addNullable(next.spend.input, d.input as number | null),
					output: addNullable(next.spend.output, d.output as number | null),
					cacheRead: addNullable(next.spend.cacheRead, d.cacheRead as number | null),
					apiEquivUsd: addNullable(next.spend.apiEquivUsd, d.apiEquivUsd as number | null),
					billedUsd: addNullable(next.spend.billedUsd, d.billedUsd as number | null),
				},
			};
		}
		case "recovered":
			return { ...next, state: "active", recoveryChars: (next.recoveryChars ?? 0) + (typeof d.sentChars === "number" ? d.sentChars : 0), recoveredCount: (next.recoveredCount ?? 0) + 1 };
		case "live_msg": {
			const msg = d.msg as TaskLiveMessage | undefined;
			if (!msg?.id || typeof msg.text !== "string") return next;
			const cleanMsg: TaskLiveMessage = { ...msg, text: redact(msg.text), ...(msg.note ? { note: redact(msg.note) } : {}) };
			if (next.liveSettled?.includes(cleanMsg.id)) return next;
			const existing = next.liveMessages ?? [];
			const prev = existing.find((m) => m.id === cleanMsg.id);
			const messageOrigin = `live:${cleanMsg.id}`;
			let nextLive: TaskLiveMessage[];
			let items = constraintItemsOf(next);
			if (prev) {
				const merged: TaskLiveMessage = {
					...prev,
					...cleanMsg,
					// Never regress a confirmed `cli_received` message back to uncertain/queued.
					state: LIVE_MSG_RANK[prev.state] > LIVE_MSG_RANK[cleanMsg.state] ? prev.state : cleanMsg.state,
					at: prev.at,
					updatedAt: event.at,
					...(prev.receiptHash && !cleanMsg.receiptHash ? { receiptHash: prev.receiptHash } : {}),
				};
				nextLive = existing.map((m) => (m.id === cleanMsg.id ? merged : m));
				// What it says was applied when it was first seen: from there on only its delivery changes, or the user takes it back.
				if (merged.state === "cancelled" && prev.state !== "cancelled") items = withdrawConstraintOrigin(items, messageOrigin);
			} else {
				nextLive = [...existing, cleanMsg];
				if (cleanMsg.state !== "cancelled" && cleanMsg.note !== "completed") items = applyConstraintText(items, cleanMsg.text, messageOrigin, event.seq);
			}
			const evicted = nextLive.filter((m) => isSettledLive(m.state)).slice(0, -MAX_SETTLED_LIVE).map((m) => m.id);
			if (evicted.length === 0) return { ...withConstraints(next, items), liveMessages: nextLive };
			return {
				...withConstraints(next, items),
				liveMessages: nextLive.filter((m) => !evicted.includes(m.id)),
				liveSettled: [...(next.liveSettled ?? []), ...evicted].slice(-MAX_SETTLED_IDS),
			};
		}
		case "anomaly":
		case "error": {
			const note = typeof d.note === "string" ? d.note : "";
			return note ? { ...next, lastProblem: { note, at: event.at } } : next;
		}
		default:
			return next;
	}
}

/** Built once per recovery, outside the packet-size fitting loop. */
function interruptedActivity(events: readonly TaskEvent[]): string {
	const stop = events.slice().reverse().find(e => e.type === "state" && e.data.state === "interrupted" && e.data.turn);
	if (!stop || events.some(e => e.seq > stop.seq && e.type === "recovered")) return "";
	const start = Number((stop.data.turn as { message?: number }).message);
	if (!Number.isSafeInteger(start) || start < 1) return "";
	const turn = events.filter(e => e.seq >= start && e.seq < stop.seq);
	const before = events.slice().reverse().find(e => e.seq < start && e.data.fingerprint)?.data.fingerprint as TaskFingerprint | undefined;
	const after = stop.data.fingerprint as TaskFingerprint | undefined;
	const hashes = after?.fileHashes ?? {};
	const changed = Object.keys(hashes).filter(path => before && before.fileHashes?.[path] !== hashes[path]);
	const limited = [before,after].some(f => (f?.changedFiles?.length ?? 0) >= MAX_CHECKPOINT_FILES);
	const ops = new Map<string,TaskOperation>();
	const tests: string[] = [];
	let last = "";
	for (const e of turn) {
		if (e.type === "op_update") {
			const op = e.data.op as TaskOperation | undefined;
			if (!op?.id) continue;
			ops.set(op.id,op);
			if (op.state === "completed") last = "#" + e.seq + " " + clip(op.label,100);
		}
		if (e.type === "test") {
			const t = e.data.result as TaskTestResult | undefined;
			if (!t) continue;
			const scope = t.scope ?? t.detail?.split("\n")[0]?.split(/: (?:failed|passed|cancelled)/)[0] ?? t.name;
			const check = "#" + e.seq + (t.ok ? " PASS " : " FAIL ") + clip(scope,240);
			tests.push(check);
			if (t.ok) last = check;
		}
	}
	const entries = [...ops.values()];
	const count = (kind:string) => entries.filter(o => o.kind === kind).length;
	const issues = entries.filter(o => o.state !== "completed");
	const files = [...new Set(entries.flatMap(o => o.files ?? []))];
	const reason = turn.slice().reverse().find(e => e.type === "error")?.data;
	return [
		"Recorded activity · interrupted #" + start + " at " + stop.at + " " + (reason?.cause ?? "unknown") + " · events offset=" + Math.max(0,events.indexOf(turn[0] ?? stop)),
		entries.length ? "reads=" + count("read") + " github=" + entries.filter(o => o.note === "github").length + " edits=" + count("edit") + " failed/open=" + issues.length + " " + clip(issues.slice(-3).map(o=>o.state+" "+o.label).join(", "),160) : "No operation records (activity unknown)",
		files.length ? "Operation files " + clip(files.join(", "),250) : "",
		last ? "Last success " + last : "Last success unknown",
		tests.length ? "Checks (" + tests.length + ", full scope via tests) " + tests.slice(-3).map(check => check === last ? "see last success" : check).join(" | ") : "",
		changed.length ? "Observed changes, author unknown: " + clip(changed.join(", "),350) : "",
		limited ? "File inventory limited to 60. Missing entries do not imply deletion." : "",
	].filter(Boolean).join("\n");
}

export interface TaskContinuationInfo {
	readonly taskId: string;
	readonly blocked: boolean;
	readonly reason: string | null;
	readonly logPath: string;
	readonly briefPath: string;
	readonly briefReadable: boolean;
	readonly constraintsReadable: boolean;
	readonly uncertainOperations: number;
	readonly revokedAuthorizations: number;
}

export interface TaskContinuationResult {
	readonly task: TaskCheckpoint | null;
	readonly write: TaskWriteOutcome;
	readonly warnings: readonly string[];
}

export interface PodaTaskStore {
	readonly dir: string;
	readonly enabled: boolean;
	startTask(params: {
		readonly brief: string;
		readonly id?: string;
		readonly conversationId?: string;
		readonly parentTaskId?: string;
		readonly title?: string;
		readonly constraints?: readonly string[];
		readonly orchestrator?: { readonly cli: string; readonly model: string; readonly effort: string } | null;
		readonly sessionRef?: { readonly cli: string; readonly id: string } | null;
		readonly nextAction?: string | null;
		readonly fingerprint?: TaskFingerprint;
		/** Kept during retention pruning (a continuation keeps its source intact). */
		readonly preserveTaskId?: string;
	}): { readonly task: TaskCheckpoint | null; readonly write: TaskWriteOutcome };
	appendEvent(
		taskId: string,
		type: TaskEventType,
		data: Record<string, unknown>,
		options?: { readonly dedup?: boolean },
	): TaskWriteOutcome;
	activeTask(): TaskCheckpoint | null;
	getTask(taskId: string): TaskCheckpoint | null;
	listTasks(): readonly TaskCheckpoint[];
	recoverableTasks(): readonly TaskCheckpoint[];
	setActiveTask(taskId: string | null): TaskWriteOutcome;
	readFullBrief(taskId: string): string | null;
	readEvents(taskId: string): readonly TaskEvent[];
	readTaskDetail(
		taskId: string,
		options?: {
			readonly section?: "brief" | "events" | "operations" | "files" | "tests" | "decisions" | "spend" | "messages" | "summary";
			readonly offset?: number;
			readonly limit?: number;
			readonly query?: string;
			/** `messages` only: these event numbers, both ends included. An answer of the model, only by its own number. */
			readonly numbers?: readonly (readonly [number, number])[];
			/** `messages` only: the ones written while a turn went on. */
			readonly onlyLive?: boolean;
		},
	): string;
	buildRecoveryPacket(
		taskId: string,
		options: {
			readonly mode: "native" | "poda";
			readonly currentFingerprint: TaskFingerprint;
			readonly probe?: ReconcileProbe;
			/** The whole packet; `Infinity` leaves nothing out. */
			readonly limitChars?: number;
			/** `native`: the session it goes to, which already has what it answered. */
			readonly sessionId?: string;
			readonly quotaExhausted?: boolean;
			readonly alternativePaidOptions?: readonly string[];
			/** The message sent with the packet, already recorded: it is not repeated inside. */
			readonly currentText?: string;
			/** Optional authoritative disk observation for `decideVerification` (defaults to quick check from `currentFingerprint`). */
			readonly observation?: VerificationObservationInput;
		},
	): RecoveryPacket | null;
	lastFormatError(): string | null;
	/** What the last read found damaged. */
	lastWarnings(): readonly string[];
	/** Why the last read could not see the checkpoint, which is still there: its tasks are not gone. */
	lastReadFailure(): string | null;
	/** What a user needs to know before choosing a guided continuation of this task. */
	continuationInfo(taskId: string): TaskContinuationInfo;
	/** Explicit user choice: new linked task from what is readable, never moving or overwriting the originals. */
	continueTask(taskId: string): TaskContinuationResult;
}

export interface ProjectOpenWriterInfo {
	readonly taskId: string;
	readonly op: TaskOperation;
	readonly label: string;
}

export interface ProjectOpenWritersStatus {
	readonly writers: readonly TaskOperation[];
	readonly writerDetails: readonly ProjectOpenWriterInfo[];
	readonly writerNames: readonly string[];
	readonly unknown: boolean;
	readonly detail?: string;
}

/**
 * Inspects open writers across ALL tasks (and other PODA instances) sharing this project on disk (#872 B8).
 * Releases an abandoned writer from ANY task ONLY when process death is proven (PID + start time via `writerClosure`).
 * Always identifies WHO is blocking (`taskId:slot`). If the store cannot be read reliably, returns `unknown: true`.
 */
export function projectOpenWriters(
	workingDir: string,
	store?: PodaTaskStore | null,
	opts: PodaTaskStoreOptions & { readonly probe?: ReconcileProbe } = {},
): ProjectOpenWritersStatus {
	try {
		const reader: PodaTaskStore | null = store
			? store
			: existsSync(podaTaskStoreDir(workingDir, opts.root))
				? filePodaTaskStore(workingDir, opts)
				: null;
		if (!reader || !reader.enabled) {
			return { writers: [], writerDetails: [], writerNames: [], unknown: false };
		}
		const tasks = reader.listTasks();
		const fail = reader.lastReadFailure();
		if (fail) return { writers: [], writerDetails: [], writerNames: [], unknown: true, detail: fail };

		const probe = probeWith(opts.probe);
		const seen = new Map<string, ProjectOpenWriterInfo>();
		for (const task of tasks) {
			for (const op of openWriters(task.operations)) {
				// B8: Release abandoned writer ONLY on proven process death (PID + start time).
				const closure = writerClosure(op, probe);
				if (closure) {
					const closed = reader.appendEvent(task.id, "op_update", { op: closedWriterOp(op, closure) });
					if (closed.ok || closed.logged) continue;
				}
				const who = op.slot || op.label || op.id;
				const label = `${task.id}:${who}${op.runId ? ` (${op.runId})` : ""}`;
				seen.set(`${task.id}:${op.id}`, { taskId: task.id, op, label });
			}
		}
		const writerDetails = [...seen.values()];
		return {
			writers: writerDetails.map((d) => d.op),
			writerDetails,
			writerNames: writerDetails.map((d) => d.label),
			unknown: false,
		};
	} catch (err) {
		return {
			writers: [],
			writerDetails: [],
			writerNames: [],
			unknown: true,
			detail: err instanceof Error ? err.message : String(err),
		};
	}
}

/**
 * B9: Detects writers across all tasks in the project that opened and closed WITHIN `[startMs, endMs]`,
 * even if they are no longer open before or after the snapshot. Unreadable store returns `unknown: true`.
 */
export function writersOpenedInWindow(
	workingDir: string,
	startMs: number,
	endMs: number,
	store?: PodaTaskStore | null,
	opts: PodaTaskStoreOptions = {},
): { readonly writers: readonly string[]; readonly unknown: boolean; readonly detail?: string } {
	try {
		const reader: PodaTaskStore | null = store
			? store
			: existsSync(podaTaskStoreDir(workingDir, opts.root))
				? filePodaTaskStore(workingDir, opts)
				: null;
		if (!reader || !reader.enabled) return { writers: [], unknown: false };
		const tasks = reader.listTasks();
		const fail = reader.lastReadFailure();
		if (fail) return { writers: [], unknown: true, detail: fail };

		const found = new Set<string>();
		for (const task of tasks) {
			const events = reader.readEvents(task.id);
			for (const event of events) {
				if (event.type !== "op_update") continue;
				const op = event.data.op as TaskOperation | undefined;
				if (!op) continue;
				const isWriter = op.writes === true || op.kind === "edit" || op.kind === "undo";
				if (!isWriter || op.outcome === "rejected" || op.state === "not_started" || op.state === "pending_approval") continue;
				const evMs = Date.parse(event.at);
				const opStartMs = Date.parse(op.startedAt);
				const opEndMs = Date.parse(op.updatedAt);
				const overlapsEvent = Number.isFinite(evMs) && evMs >= startMs && evMs <= endMs;
				const overlapsSpan =
					Number.isFinite(opStartMs) &&
					Number.isFinite(opEndMs) &&
					opStartMs <= endMs &&
					opEndMs >= startMs;
				if (overlapsEvent || overlapsSpan) {
					const who = op.slot || op.label || op.id;
					found.add(`${task.id}:${who}${op.runId ? ` (${op.runId})` : ""}`);
				}
			}
		}
		return { writers: [...found], unknown: false };
	} catch (err) {
		return {
			writers: [],
			unknown: true,
			detail: err instanceof Error ? err.message : String(err),
		};
	}
}

/** Not a possible id: it asks for every task. */
const ALL_TASKS = "*";

export function filePodaTaskStore(workingDir: string, options: PodaTaskStoreOptions = {}): PodaTaskStore {
	const enabled = !memoryDisabled(options.disableMemory);
	const dir = podaTaskStoreDir(workingDir, options.root);
	const checkpointPath = join(dir, "checkpoint.json");
	const lockPath = join(dir, "tasks.lock");
	const nowIso = (): string => new Date(options.now ? options.now() : Date.now()).toISOString();
	let formatError: string | null = null;
	let warnings: string[] = [];
	let pendingCorruptRaw: string | null = null;
	let readFailure: string | null = null;
	const inspectedTasks = new Set<string>();
	const unreadableEnds = new Set<string>();
	const unreadableEndFiles = new Map<string, string>();

	const warn = (message: string): void => {
		const clean = redact(message);
		if (!warnings.includes(clean)) warnings.push(clean);
	};

	const safeIdOf = (taskId: string): string => taskId.replace(/[^A-Za-z0-9._-]/g, "_");
	const briefPathOf = (taskId: string): string => join(dir, `${safeIdOf(taskId)}.brief.txt`);
	const eventsPathOf = (taskId: string): string => join(dir, `${safeIdOf(taskId)}.events.jsonl`);
	const pinnedPathOf = (taskId: string): string => join(dir, `${safeIdOf(taskId)}.pinned.jsonl`);

	/** Lists rotated `.events.jsonl.<N>` segments in ascending chronological order (oldest first). */
	const listRotatedSegments = (taskId: string): string[] => {
		const prefix = `${safeIdOf(taskId)}.events.jsonl.`;
		try {
			return readdirSync(dir)
				.map((name) => {
					if (!name.startsWith(prefix)) return null;
					const suffix = name.slice(prefix.length);
					return /^\d+$/.test(suffix) ? { name, num: Number(suffix) } : null;
				})
				.filter((entry): entry is { name: string; num: number } => entry !== null)
				.sort((a, b) => a.num - b.num)
				.map((entry) => join(dir, entry.name));
		} catch {
			return [];
		}
	};

	const readLog = (taskId: string): LogRead => {
		const ordered: Array<{ readonly kind: "event"; readonly event: TaskEvent } | { readonly kind: "damage"; readonly damage: LogDamage }> = [];
		let lastSeq: number | null = null;
		// The pinned copy is only of earlier versions: no segment is ever removed, so the log alone has everything.
		// It goes first, or an old event of it would seem to come after an end of the log that cannot be read.
		for (const file of [pinnedPathOf(taskId), ...listRotatedSegments(taskId), eventsPathOf(taskId)]) {
			if (!existsSync(file)) continue;
			let raw: string;
			try {
				// An antivirus or another process may hold it for an instant: that is not damage.
				raw = readFileWithRetry(file, options.readFile ?? ((path: string) => readFileSync(path, "utf8")));
			} catch {
				ordered.push({ kind: "damage", damage: { segment: file, line: 0, beforeSeq: lastSeq, afterSeq: null, unreadable: true } });
				continue;
			}
			const lines = splitLogLines(raw);
			for (let index = 0; index < lines.length; index++) {
				const line = lines[index]!;
				if (!line.trim()) continue;
				const event = parseEventLine(line);
				if (event) {
					ordered.push({ kind: "event", event });
					lastSeq = event.seq;
				} else {
					ordered.push({ kind: "damage", damage: { segment: file, line: index + 1, beforeSeq: lastSeq, afterSeq: null, unreadable: false } });
				}
			}
		}
		let nextSeq: number | null = null;
		for (let index = ordered.length - 1; index >= 0; index--) {
			const item = ordered[index]!;
			if (item.kind === "event") nextSeq = item.event.seq;
			else (item.damage as { afterSeq: number | null }).afterSeq = nextSeq;
		}
		const events: TaskEvent[] = [];
		const seen = new Set<string>();
		for (const item of ordered) {
			if (item.kind !== "event") continue;
			// The same event twice is one; two events with the same number, left by an earlier version, are two.
			const same = JSON.stringify(item.event);
			if (seen.has(same)) continue;
			seen.add(same);
			events.push(item.event);
		}
		const damage = ordered.filter((item): item is { readonly kind: "damage"; readonly damage: LogDamage } => item.kind === "damage").map((item) => item.damage);
		return { events: events.sort((a, b) => a.seq - b.seq), damage };
	};

	const inspectLog = (taskId: string, knownLastSeq = 0): { readonly log: LogRead; readonly missing: readonly SeqRange[]; readonly hasTaskStart: boolean; readonly endUnread: boolean; readonly incomplete: boolean } => {
		const log = readLog(taskId);
		const missing = missingEventNumbers(log.events, knownLastSeq);
		const hasTaskStart = log.events.some((event) => event.type === "task_start");
		let endUnread = false;
		for (const damage of log.damage) {
			const segment = basename(damage.segment);
			const before = damage.beforeSeq === null ? "start" : `#${damage.beforeSeq}`;
			const after = damage.afterSeq === null ? "end" : `#${damage.afterSeq}`;
			const gap = damageHasGap(damage, missing);
			// Nothing readable comes after it: it may have the last numbers.
			if (damage.unreadable && damage.afterSeq === null && damage.segment !== pinnedPathOf(taskId)) {
				endUnread = true;
				unreadableEnds.add(taskId);
				unreadableEndFiles.set(taskId, damage.segment);
			}
			if (damage.unreadable) warn(`log segment ${segment} unreadable (between ${before} and ${after})${gap ? ": gap in history" : ""}`);
			// A write cut short that lost no number stays in the log for good: only the detail of the task says it.
			else if (gap) warn(`log damage in ${segment} line ${damage.line} (between ${before} and ${after}): gap in history`);
		}
		if (missing.length > 0) warn(`incomplete history for ${taskId}: missing events ${sayMissing(missing)}`);
		if (!hasTaskStart) warn(`task_start missing for ${taskId}: history incomplete; explicit and inherited constraints were lost`);
		// No number says how much was in an end that cannot be read: it is incomplete all the same.
		return { log, missing, hasTaskStart, endUnread, incomplete: missing.length > 0 || !hasTaskStart || endUnread };
	};

	const formatDamageLines = (log: LogRead, missing: readonly SeqRange[], hasTaskStart: boolean): string[] => {
		const lines: string[] = [];
		for (const damage of log.damage) {
			const segment = basename(damage.segment);
			const before = damage.beforeSeq === null ? "inicio" : `#${damage.beforeSeq}`;
			const after = damage.afterSeq === null ? "final" : `#${damage.afterSeq}`;
			const gap = damageHasGap(damage, missing);
			if (damage.unreadable) lines.push(`! Historial dañado: segmento ${segment} ilegible (entre ${before} y ${after})${gap ? " — historial incompleto" : ""}`);
			else lines.push(`! Historial dañado: ${segment} línea ${damage.line} (entre ${before} y ${after}) — ${gap ? "historial incompleto" : "escritura interrumpida (informativa)"}`);
		}
		if (missing.length > 0) lines.push(`! Faltan eventos en el historial: ${sayMissing(missing)}`);
		if (!hasTaskStart) lines.push("! task_start ilegible o ausente: base mínima desde el brief, historial incompleto");
		return lines;
	};

	const minimalBase = (taskId: string, events: readonly TaskEvent[]): TaskCheckpoint => {
		const brief = readFullBrief(taskId) ?? "";
		const preview = brief.length > 600 ? `${brief.slice(0, 300)}\n… [${brief.length - 600} chars omitted]\n${brief.slice(-300)}` : brief;
		const flat = brief.replace(/\s+/g, " ").trim();
		const at = events[0]?.at ?? nowIso();
		const items = addConstraints([], extractCriticalConstraints(brief), "brief:missing-task-start", 1);
		return withConstraints(
			{
				id: events[0]?.taskId ?? taskId,
				title: clip(flat, 90) || "(sin título)",
				formatVersion: TASK_FORMAT_VERSION,
				state: "active",
				evidence: "none",
				projectDir: resolve(workingDir),
				originalBriefHash: sha256Short(brief),
				originalBriefChars: brief.length,
				briefPreview: preview,
				currentGoal: clip(flat, 400),
				constraints: [],
				corrections: [],
				instructions: [],
				authorizations: [],
				operations: [],
				files: [],
				tests: [],
				agents: [],
				decisions: [],
				spend: { ...EMPTY_SPEND },
				orchestrator: null,
				sessionRef: null,
				lastVerifiedState: null,
				declaredNotes: [],
				nextAction: null,
				createdAt: at,
				updatedAt: at,
				lastEventSeq: 0,
			},
			items,
		);
	};

	const rebuildTask = (taskId: string): TaskCheckpoint | null => {
		const log = readLog(taskId);
		if (log.events.length === 0) return null;
		const hasStart = log.events.some((event) => event.type === "task_start");
		let current: TaskCheckpoint | null = hasStart ? null : minimalBase(taskId, log.events);
		for (const event of log.events) {
			try {
				current = applyEvent(current, event, resolve(workingDir)) ?? current;
			} catch {
				warn(`event #${event.seq} of ${taskId} could not be applied`);
			}
		}
		return current;
	};

	/** Tasks that have a log, by the name of their files. */
	const loggedTaskIds = (): Set<string> => {
		const ids = new Set<string>();
		try {
			for (const name of readdirSync(dir)) {
				const id = /^(.*)\.(?:events\.jsonl(?:\.\d+)?|pinned\.jsonl)$/.exec(name)?.[1];
				if (id) ids.add(id);
			}
		} catch {
			// No folder yet.
		}
		return ids;
	};

	/** Briefs on disk, including ones whose log was lost: a sign of another task that cannot be loaded. */
	const briefTaskIds = (): Set<string> => {
		const ids = new Set<string>();
		try {
			for (const name of readdirSync(dir)) {
				if (name.endsWith(".brief.txt")) ids.add(name.slice(0, -".brief.txt".length));
			}
		} catch {
			// No folder yet.
		}
		return ids;
	};

	/**
	 * The log is written before the checkpoint: whoever died in between left events that only the log has. They are applied
	 * here, for every reader, so the next event never takes the number of one of them. Looking at a log takes half a
	 * millisecond: only the ones of the tasks that are asked for are looked at.
	 */
	const withLoggedEvents = (store: StoredCheckpointFile, wanted: string): StoredCheckpointFile => {
		let activeTaskId = store.activeTaskId;
		const missing = loggedTaskIds();
		const tasks = store.tasks.map((task) => {
			missing.delete(safeIdOf(task.id));
			if (wanted !== ALL_TASKS && task.id !== (wanted || store.activeTaskId)) return task;
			// The whole log is read once by each process, to find what is damaged. After that its end is enough: this runs with
			// the lock held for every event, and a long task has several megabytes of log.
			if (inspectedTasks.has(task.id) || (wanted === ALL_TASKS && (task.state === "completed" || task.state === "cancelled"))) {
				const last = readLastEvent(task.id);
				// Without a readable end, as after a rotation and a cut write, what came before is only in the other segments.
				if (last && last.seq <= task.lastEventSeq) return task;
			}
			inspectedTasks.add(task.id);
			const inspected = inspectLog(task.id, task.lastEventSeq);
			const later = inspected.log.events.filter((event) => event.seq > task.lastEventSeq);
			if (later.length === 0) return task;
			let current = task;
			for (const event of later) {
				try {
					current = applyEvent(current, event, resolve(workingDir)) ?? current;
				} catch {
					warn(`event #${event.seq} of ${task.id} could not be applied`);
				}
			}
			if (activeTaskId === task.id && (current.state === "completed" || current.state === "cancelled")) activeTaskId = null;
			return current;
		});
		// A task that starts becomes the active one: also the one whose first checkpoint was never written.
		let newest = store.updatedAt;
		for (const id of missing) {
			inspectLog(id, 0);
			const task = rebuildTask(id);
			if (!task) continue;
			tasks.push(task);
			if (task.createdAt >= newest && task.state !== "completed" && task.state !== "cancelled") {
				newest = task.createdAt;
				activeTaskId = task.id;
			}
		}
		return { ...store, activeTaskId, tasks };
	};

	/** Creates a file that nobody can see half written, or throws: EEXIST when it is already there. */
	const createExclusive = (path: string, content: string): void => {
		const whole = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.new`;
		writeFileSync(whole, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
		try {
			(options.linkFile ?? linkSync)(whole, path);
			return;
		} catch (err) {
			if ((err as { code?: unknown })?.code === "EEXIST") throw err;
			// A disk without hard links: created first and written right after, as before.
		} finally {
			try {
				unlinkSync(whole);
			} catch {
				// Best effort: nothing reads it.
			}
		}
		const fd = openSync(path, "wx", 0o600);
		try {
			writeFileSync(fd, content, "utf8");
		} finally {
			closeSync(fd);
		}
		options.lockAfterWrite?.();
		// Without hard links the path was open for writing for an instant: only enter if it still says that it is ours.
		let stillOwn: string | null = null;
		try {
			stillOwn = readPathSnapshot(path).raw;
		} catch {
			stillOwn = null;
		}
		if (stillOwn !== content) throw Object.assign(new Error("task store lock was taken while being written"), { code: "EEXIST" });
	};
	const createWhole = (path: string, content: string): boolean => {
		try {
			createExclusive(path, content);
			return true;
		} catch {
			return false;
		}
	};
	/** Gives back a lock that was not the one expected. Never over another one: whoever took it since then keeps it. */
	const restoreTakenLock = (from: string): void => {
		try {
			if (createWhole(lockPath, readFileSync(from, "utf8"))) unlinkSync(from);
		} catch {
			// It is gone; nothing else is safe to do.
		}
	};
	/** A guard lasts an instant. An empty one is of a disk without hard links, where its owner died between creating and writing it. */
	const guardIsDead = (held: string, mtimeMs: number): boolean => {
		const age = Date.now() - mtimeMs;
		const holder = parseLockOwner(held);
		if (!holder) return age > EMPTY_LOCK_MS;
		// Only an old one is worth asking whether its number is now of another process.
		return !pidExists(holder.pid) || (age > (options.lockStaleMs ?? STALE_LOCK_MS) && ownerIsStale(held, mtimeMs));
	};
	/**
	 * Only one at a time takes a given abandoned lock away. Its guard is named after that lock, whose owner is unique: while
	 * the guard is held and the lock still says the same, nobody else can have removed it, so what is renamed is never the
	 * new lock of another process.
	 */
	const takeOverStale = (raw: string): boolean => {
		options.lockBeforeTakeover?.();
		const start = ownProcessStart();
		const mine = `${process.pid}:${randomUUID()}${start !== null ? `|${startText(start)}` : ""}`;
		/**
		 * Whoever was taking it over may have died in between. Its guard is not removed, because another one could have put its own
		 * there since it was read: the next guard is named after the dead one, so that all of them compete for the same name again.
		 */
		const dead: string[] = [];
		let name = sha256Short(raw);
		let guard = "";
		for (let step = 0; step < 16 && !guard; step++) {
			const path = `${lockPath}.takeover.${name}`;
			if (createWhole(path, mine)) {
				guard = path;
				break;
			}
			try {
				const held = readPathSnapshot(path);
				if (!held.isFile || held.raw === null || !guardIsDead(held.raw, held.mtimeMs)) return false;
				dead.push(path);
				name = sha256Short(`${name}\0${held.raw}`);
			} catch {
				// It has just finished.
				return false;
			}
		}
		if (!guard) return false;
		try {
			options.lockBeforeGuardCheck?.();
			const current = readPathSnapshot(lockPath);
			// Content and date from the same descriptor, and still abandoned under the guard: a fresh one is not taken.
			const abandoned = (): boolean => {
				if (!current.isFile || current.raw === null) return false;
				const trimmed = current.raw.trim();
				if (trimmed === "") return Date.now() - current.mtimeMs > EMPTY_LOCK_MS;
				if (ownLockTokens.has(trimmed)) return true;
				const staleMs = options.lockStaleMs ?? STALE_LOCK_MS;
				return Date.now() - current.mtimeMs > staleMs && ownerIsStale(current.raw, current.mtimeMs);
			};
			if (current.raw !== raw || !abandoned() || !moveStaleAway(raw)) return false;
			// That lock will never be there again: only now its dead guards say nothing to anybody.
			for (const path of dead) {
				try {
					rmSync(path, { force: true });
				} catch {
					// Best effort: nobody asks for it.
				}
			}
			return true;
		} finally {
			try {
				if (readFileSync(guard, "utf8") === mine) rmSync(guard, { force: true });
			} catch {
				// Already gone.
			}
		}
	};
	const moveStaleAway = (raw: string): boolean => {
		const stale = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
		try {
			atomicRenameWithRetry(lockPath, stale, options.renameFile);
		} catch {
			return false;
		}
		let moved: string | null = null;
		try {
			moved = readFileSync(stale, "utf8");
		} catch {
			moved = null;
		}
		if (moved !== raw) {
			// A new lock appeared between the check and the rename: put it back without overwriting anyone.
			restoreTakenLock(stale);
			return false;
		}
		ownLockTokens.delete(raw.trim());
		try {
			rmSync(stale, { force: true });
		} catch {
			// Best effort.
		}
		return true;
	};
	/** Tries to remove exactly this owner's lock. `forget`: it is not ours anymore; `retry`: it is still there. */
	const releaseExact = (owner: string): "released" | "forget" | "retry" => {
		let current: string | null = null;
		try {
			current = readPathSnapshot(lockPath).raw;
		} catch {
			current = null;
		}
		if (current === null) return existsSync(lockPath) ? "retry" : "forget";
		if (current !== owner) return "forget";
		const released = `${lockPath}.release.${process.pid}.${randomUUID()}`;
		try {
			atomicRenameWithRetry(lockPath, released, options.renameFile);
		} catch {
			// Antivirus may hold it for an instant: retried above; if still there, a few background retries follow.
			return "retry";
		}
		let moved: string | null = null;
		try {
			moved = readPathSnapshot(released).raw;
		} catch {
			moved = null;
		}
		if (moved === owner) {
			try {
				rmSync(released, { force: true });
			} catch {
				// Best effort.
			}
			return "released";
		}
		// Not read: it may be its own that is put back, and then the next one here has to be able to take it.
		if (moved === null) {
			restoreTakenLock(released);
			return "retry";
		}
		restoreTakenLock(released);
		return "forget";
	};
	const RELEASE_RETRY_MS = [10, 40, 120, 300];
	const scheduleReleaseRetry = (owner: string, attempt: number): void => {
		const timer = setTimeout(() => {
			const outcome = releaseExact(owner);
			if (outcome === "released" || outcome === "forget") {
				ownLockTokens.delete(owner.trim());
				return;
			}
			if (attempt + 1 < RELEASE_RETRY_MS.length) scheduleReleaseRetry(owner, attempt + 1);
		}, RELEASE_RETRY_MS[attempt] ?? RELEASE_RETRY_MS[RELEASE_RETRY_MS.length - 1]);
		timer.unref?.();
	};
	const releaseOwnLock = (owner: string): void => {
		const outcome = releaseExact(owner);
		if (outcome === "released" || outcome === "forget") {
			ownLockTokens.delete(owner.trim());
			return;
		}
		// Antivirus may hold it for an instant: keep the exact token and retry a few times without holding the process.
		ownLockTokens.add(owner.trim());
		scheduleReleaseRetry(owner, 0);
	};
	const withLock = <T>(work: () => T): { readonly ran: boolean; readonly value?: T; readonly error?: string } => {
		try {
			mkdirSync(dir, { recursive: true });
		} catch (err) {
			return { ran: false, error: err instanceof Error ? err.message : String(err) };
		}
		const own = ownProcessStart();
		const owner = `${process.pid}:${randomUUID()}${own !== null ? `|${startText(own)}` : ""}`;
		const staleMs = options.lockStaleMs ?? STALE_LOCK_MS;
		const waitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
		const lastMoment = Date.now() + waitMs * LOCK_BUSY_TIMES;
		let deadline = Date.now() + waitMs;
		let holder: string | null = null;
		for (;;) {
			try {
				createExclusive(lockPath, owner);
				break;
			} catch (err) {
				const code = (err as { code?: unknown })?.code;
				// Windows answers EPERM/EACCES while the lock of another process is being removed: that one is waited for.
				const beingRemoved = process.platform === "win32" && (code === "EACCES" || code === "EPERM") && Date.now() <= deadline;
				if (!beingRemoved && (code === "EACCES" || code === "EPERM" || code === "ENOSPC" || code === "EROFS")) {
					return { ran: false, error: err instanceof Error ? err.message : String(err) };
				}
				try {
					const lockStat = readPathSnapshot(lockPath);
					const raw: string | null = lockStat.isFile ? lockStat.raw : null;
					if (raw !== null && raw.trim() !== "" && raw !== holder) {
						if (holder !== null) deadline = Math.min(Date.now() + waitMs, lastMoment);
						holder = raw;
					}
					// withLock is synchronous: a lock that this same thread wrote is abandoned (its release failed), even when fresh.
					// The pid alone does not say it: another thread of this process may hold it right now.
					if (raw !== null && raw.trim() !== "" && ownLockTokens.has(raw.trim()) && takeOverStale(raw)) continue;
					const age = Date.now() - lockStat.mtimeMs;
					if (raw !== null && raw.trim() !== "") {
						if (age > staleMs && ownerIsStale(raw, lockStat.mtimeMs) && takeOverStale(raw)) continue;
					} else if (raw !== null && lockStat.isFile && age > EMPTY_LOCK_MS && takeOverStale(raw)) {
						// Empty is not proof that the owner is gone, but it is written right after being created: not minutes later.
						continue;
					}
				} catch {
					// Lock vanished between checks.
				}
				if (Date.now() > deadline) return { ran: false, error: "task store lock busy" };
				// Not all at the same pace: two that ask in step would always find it taken by a third one.
				sleepSync(5 + Math.floor(Math.random() * 15));
			}
		}
		try {
			return { ran: true, value: work() };
		} catch (err) {
			return { ran: false, error: err instanceof Error ? err.message : String(err) };
		} finally {
			releaseOwnLock(owner);
		}
	};

	const rebuildFromEvents = (): StoredCheckpointFile => {
		const tasks: TaskCheckpoint[] = [];
		for (const id of loggedTaskIds()) {
			inspectLog(id, 0);
			const task = rebuildTask(id);
			if (task) tasks.push(task);
		}
		tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		const readableIds = new Set(tasks.map((task) => safeIdOf(task.id)));
		const lostBriefs = [...briefTaskIds()].filter((id) => !readableIds.has(id));
		const open = tasks.filter((task) => task.state === "active" || task.state === "interrupted");
		let active: TaskCheckpoint | null = null;
		if (open.length === 1 && lostBriefs.length === 0) active = open[0]!;
		if (open.length > 1) warn(`checkpoint missing or damaged: several open tasks (${open.map((task) => task.id).join(", ")}); activeTaskId left empty`);
		if (lostBriefs.length > 0) warn(`brief without readable log (${lostBriefs.join(", ")}): another task may be lost; activeTaskId left empty`);
		return {
			formatVersion: TASK_FORMAT_VERSION,
			projectDir: resolve(workingDir),
			activeTaskId: active?.id ?? null,
			updatedAt: nowIso(),
			tasks,
		};
	};

	/** `wanted`: the task that must be up to date, all of them, or, without it, the active one. */
	const readStoreFile = (wanted = ""): StoredCheckpointFile => {
		formatError = null;
		warnings = [];
		pendingCorruptRaw = null;
		readFailure = null;
		unreadableEnds.clear();
		unreadableEndFiles.clear();
		const emptyStore = (): StoredCheckpointFile => ({ formatVersion: TASK_FORMAT_VERSION, projectDir: resolve(workingDir), activeTaskId: null, updatedAt: nowIso(), tasks: [] });
		if (!enabled) return emptyStore();
		if (!existsSync(checkpointPath)) {
			return rebuildFromEvents();
		}
		let raw: string;
		try {
			const reader = options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
			raw = readFileWithRetry(checkpointPath, reader);
		} catch (err) {
			const code = (err as { code?: unknown })?.code;
			const message = err instanceof Error ? err.message : String(err);
			if (code !== "ENOENT") {
				// Not read is not corruption: keep the checkpoint untouched and fail writes. Only one that is gone is rebuilt.
				readFailure = message;
				warn(`checkpoint read failed (${String(code)}): ${message}`);
				return emptyStore();
			}
			warn(`checkpoint read failed: ${message}; rebuilt from logs`);
			return rebuildFromEvents();
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			warn("corrupt checkpoint: unreadable JSON; rebuilt from logs");
			pendingCorruptRaw = raw;
			return rebuildFromEvents();
		}
		if (!isRecord(parsed)) {
			warn("corrupt checkpoint: not an object; rebuilt from logs");
			pendingCorruptRaw = raw;
			return rebuildFromEvents();
		}
		const obj = parsed as Partial<StoredCheckpointFile>;
		if (typeof obj.formatVersion === "number" && obj.formatVersion > TASK_FORMAT_VERSION) {
			formatError = `incompatible checkpoint formatVersion ${obj.formatVersion} (supported: ${TASK_FORMAT_VERSION})`;
			return {
				formatVersion: obj.formatVersion,
				projectDir: typeof obj.projectDir === "string" ? obj.projectDir : resolve(workingDir),
				activeTaskId: null,
				updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : nowIso(),
				tasks: [],
			};
		}
		if (!Array.isArray(obj.tasks)) {
			warn("corrupt checkpoint: tasks is not an array; rebuilt from logs");
			pendingCorruptRaw = raw;
			return rebuildFromEvents();
		}
		const tasks: TaskCheckpoint[] = [];
		let discarded = false;
		for (const entry of obj.tasks) {
			if (isValidTaskCheckpoint(entry)) {
				tasks.push(entry);
				continue;
			}
			discarded = true;
			const id = isRecord(entry) && typeof entry.id === "string" ? entry.id : "";
			if (id) {
				inspectLog(id, 0);
				const rebuilt = rebuildTask(id);
				if (rebuilt) {
					warn(`checkpoint entry ${id} invalid; rebuilt from its log`);
					tasks.push(rebuilt);
					continue;
				}
				warn(`checkpoint entry ${id} invalid and without readable log; discarded`);
			} else {
				warn("checkpoint entry invalid and without id; discarded");
			}
		}
		// It is always written, also when it is null: without it, or with another thing there, which task was in use is lost.
		if (obj.activeTaskId !== null && (typeof obj.activeTaskId !== "string" || !obj.activeTaskId)) {
			discarded = true;
			warn("checkpoint without a valid activeTaskId; activeTaskId left empty");
		}
		if (discarded) pendingCorruptRaw = raw;
		let merged = withLoggedEvents(
			{
				formatVersion: TASK_FORMAT_VERSION,
				projectDir: typeof obj.projectDir === "string" ? obj.projectDir : resolve(workingDir),
				activeTaskId: typeof obj.activeTaskId === "string" && obj.activeTaskId ? obj.activeTaskId : null,
				updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : nowIso(),
				tasks,
			},
			wanted,
		);
		if (merged.activeTaskId && !merged.tasks.some((task) => task.id === merged.activeTaskId)) {
			warn(`activeTaskId ${merged.activeTaskId} does not match any loadable task; activeTaskId left empty`);
			pendingCorruptRaw = raw;
			merged = { ...merged, activeTaskId: null };
		}
		return merged;
	};

	const pruneAndPersist = (store: StoredCheckpointFile, extraProtected: readonly string[] = []): void => {
		if (readFailure) throw new Error(readFailure);
		if (store.formatVersion > TASK_FORMAT_VERSION) return;
		if (pendingCorruptRaw !== null) {
			const raw = pendingCorruptRaw;
			const hash = createHash("sha256").update(raw).digest("hex").slice(0, 12);
			const backup = join(dir, `checkpoint.json.corrupt-${hash}`);
			if (!existsSync(backup)) {
				const tmp = `${backup}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
				try {
					if (options.writeFile) options.writeFile(tmp, raw);
					else defaultWriteTemp(tmp, raw);
					atomicRenameWithRetry(tmp, backup, options.renameFile);
				} catch (err) {
					try {
						if (existsSync(tmp)) unlinkSync(tmp);
					} catch {
						// Nothing to remove.
					}
					throw new Error(`could not preserve damaged checkpoint: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			pendingCorruptRaw = null;
		}
		const protectedIds = new Set([
			...store.tasks
				.filter(
					(t) =>
						t.id === store.activeTaskId ||
						t.state === "active" ||
						t.state === "interrupted" ||
						t.state === "suspended" ||
						t.operations.some((op) => op.state === "unknown" || op.state === "pending_approval" || op.state === "started"),
				)
				.map((t) => t.id),
			...extraProtected,
		]);
		// The task that an open one goes on with is read again from it: it is not cleaned up while the other needs it.
		for (const task of store.tasks) if (protectedIds.has(task.id) && task.parentTaskId) protectedIds.add(task.parentTaskId);
		const ordered = [...store.tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		const kept: TaskCheckpoint[] = [];
		const dropped: TaskCheckpoint[] = [];
		for (const task of ordered) {
			if (protectedIds.has(task.id) || kept.length < MAX_STORED_TASKS) kept.push(task);
			else dropped.push(task);
		}
		const payload = `${JSON.stringify({ ...store, formatVersion: TASK_FORMAT_VERSION, updatedAt: nowIso(), tasks: kept }, null, 2)}\n`;
		const tmp = `${checkpointPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
		try {
			if (options.writeFile) options.writeFile(tmp, payload);
			else defaultWriteTemp(tmp, payload);
			atomicRenameWithRetry(tmp, checkpointPath, options.renameFile);
		} finally {
			try {
				if (existsSync(tmp)) unlinkSync(tmp);
			} catch {
				// Already renamed.
			}
		}
		// Only once the checkpoint without them is saved: if it could not be, the one on disk still names them.
		for (const old of dropped) {
			try {
				rmSync(briefPathOf(old.id), { force: true });
				rmSync(pinnedPathOf(old.id), { force: true });
				rmSync(eventsPathOf(old.id), { force: true });
				for (const seg of listRotatedSegments(old.id)) rmSync(seg, { force: true });
			} catch {
				// Best effort cleanup.
			}
		}
	};

	const appendRawEvent = (taskId: string, event: TaskEvent): void => {
		const path = eventsPathOf(taskId);
		try {
			if (existsSync(path) && statSync(path).size > MAX_EVENTS_BYTES) {
				const existing = listRotatedSegments(taskId);
				const prefix = `${safeIdOf(taskId)}.events.jsonl.`;
				const lastNum = existing.reduce((max, full) => {
					const name = full.split(/[\\/]/).at(-1) ?? "";
					const num = name.startsWith(prefix) ? Number(name.slice(prefix.length)) : 0;
					return Number.isFinite(num) && num > max ? num : max;
				}, 0);
				renameSync(path, `${path}.${lastNum + 1}`);
			}
		} catch {
			// Ignore rotation failure.
		}
		// After a line cut by a crash the event goes in a line of its own, or both would be unreadable.
		const line = `${endsInCutLine(path) ? "\n" : ""}${JSON.stringify(event)}\n`;
		if (options.appendFile) options.appendFile(path, line);
		else appendFileSync(path, line, { encoding: "utf8", mode: 0o600 });
	};

	const readEvents = (taskId: string): TaskEvent[] => {
		warnings = [];
		if (!enabled) return [];
		return [...inspectLog(taskId, 0).log.events];
	};

	const readLastEvent = (taskId: string): TaskEvent | null => {
		if (!enabled) return null;
		try {
			// Right after a rotation the last one is still in the segment.
			const path = existsSync(eventsPathOf(taskId)) ? eventsPathOf(taskId) : listRotatedSegments(taskId).at(-1);
			if (!path) return null;
			const { size } = statSync(path);
			const fd = openSync(path, "r");
			try {
				// From the end, and more of it only when the last event is longer than that.
				for (let wanted = 8_192; size > 0; wanted *= 16) {
					const length = Math.min(size, wanted);
					const buf = Buffer.alloc(length);
					const chunk = buf.subarray(0, readSync(fd, buf, 0, length, size - length)).toString("utf8");
					const last = parseEventLines(length < size ? chunk.slice(chunk.indexOf("\n") + 1) : chunk).at(-1);
					if (last) return last;
					if (length === size) break;
				}
				return null;
			} finally {
				closeSync(fd);
			}
		} catch {
			return null;
		}
	};

	const readFullBrief = (taskId: string): string | null => {
		if (!enabled) return null;
		const path = briefPathOf(taskId);
		try {
			if (!existsSync(path)) return null;
			return readFileSync(path, "utf8");
		} catch {
			return null;
		}
	};

	const sanitizeEventData = (data: Record<string, unknown>): Record<string, unknown> => {
		// Redact every string, including nested objects and arrays, so a secret cannot hide inside a field's value.
		const walk = (value: unknown): unknown => {
			if (typeof value === "string") return redact(value);
			if (Array.isArray(value)) return value.map(walk);
			if (value && typeof value === "object") {
				return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, walk(item)]));
			}
			return value;
		};
		return walk(JSON.parse(JSON.stringify(data))) as Record<string, unknown>;
	};

	/** Every operation as it ended and between which events. The checkpoint keeps only the last ones; the log has them all. */
	const operationsOf = (task: TaskCheckpoint, history: readonly TaskEvent[]): Map<string, { readonly op: TaskOperation; readonly first: number; readonly last: number }> => {
		const found = new Map<string, { readonly op: TaskOperation; readonly first: number; readonly last: number }>();
		for (const event of history) {
			const op = event.type === "op_update" ? (event.data.op as TaskOperation | undefined) : undefined;
			if (op?.id) found.set(op.id, { op, first: found.get(op.id)?.first ?? event.seq, last: event.seq });
		}
		for (const op of task.operations) {
			const before = found.get(op.id);
			found.set(op.id, { op, first: before?.first ?? 0, last: before?.last ?? task.lastEventSeq });
		}
		return found;
	};

	let api!: PodaTaskStore;
	api = {
		dir,
		enabled,
		lastFormatError: () => formatError,
		lastWarnings: () => [...warnings],
		lastReadFailure: () => readFailure,
		startTask: (params) => {
			if (!enabled) return { task: null, write: { ok: true, skipped: true } };
			const cleanBrief = redact(params.brief);
			const taskId = params.id?.trim() || `task-${Date.now()}-${randomUUID().slice(0, 6)}`;
			const hash = sha256Short(cleanBrief);
			const preview = cleanBrief.length > 600 ? `${cleanBrief.slice(0, 300)}\n… [${cleanBrief.length - 600} chars omitted]\n${cleanBrief.slice(-300)}` : cleanBrief;
			const flat = cleanBrief.replace(/\s+/g, " ").trim();
			// Only to be shown in a list. What the task is about is the brief, and what the user said after it.
			const title = clip(params.title ? redact(params.title) : flat, 90) || "(sin título)";
			let created: TaskCheckpoint | null = null;
			let loggedSeq: number | null = null;
			const locked = withLock(() => {
				const at = nowIso();
				const store = readStoreFile();
				if (readFailure) throw new Error(readFailure);
				if (store.formatVersion > TASK_FORMAT_VERSION) {
					throw new Error(`incompatible checkpoint formatVersion ${store.formatVersion}`);
				}
				// Its first event has number 1: over a log that is already there it would be given twice.
				if (existsSync(eventsPathOf(taskId)) || listRotatedSegments(taskId).length > 0) throw new Error(`task ${taskId} already exists`);
				// Write full brief once BEFORE anything depends on a model reply.
				const bPath = briefPathOf(taskId);
				if (!existsSync(bPath)) {
					const tmpBrief = `${bPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
					try {
						if (options.writeFile) options.writeFile(tmpBrief, cleanBrief);
						else defaultWriteTemp(tmpBrief, cleanBrief);
						atomicRenameWithRetry(tmpBrief, bPath, options.renameFile);
					} finally {
						try {
							if (existsSync(tmpBrief)) unlinkSync(tmpBrief);
						} catch {}
					}
				}
				const explicitConstraints = (params.constraints ?? []).map(redact);
				const event: TaskEvent = {
					seq: 1,
					at,
					taskId,
					type: "task_start",
					data: {
						title,
						...(params.conversationId ? { conversationId: params.conversationId } : {}),
						...(params.parentTaskId ? { parentTaskId: params.parentTaskId } : {}),
						projectDir: resolve(workingDir),
						originalBriefHash: hash,
						originalBriefChars: cleanBrief.length,
						briefPreview: preview,
						currentGoal: clip(flat, 400),
						...(params.parentTaskId ? { inherited: explicitConstraints } : {}),
						constraints: [...(params.parentTaskId ? [] : explicitConstraints), ...extractCriticalConstraints(cleanBrief)],
						orchestrator: params.orchestrator ?? null,
						sessionRef: params.sessionRef ?? null,
						nextAction: params.nextAction ?? null,
						// In the log too: a checkpoint that is rebuilt has nothing else to compare the files with.
						...(params.fingerprint ? { fingerprint: params.fingerprint } : {}),
					},
				};
				appendRawEvent(taskId, event);
				loggedSeq = event.seq;
				let task = applyEvent(null, event, resolve(workingDir))!;
				if (params.fingerprint) task = { ...task, fingerprint: params.fingerprint };
				created = task;
				const nextTasks = [task, ...store.tasks.filter((t) => t.id !== taskId)];
				pruneAndPersist({ ...store, activeTaskId: taskId, tasks: nextTasks }, params.preserveTaskId ? [params.preserveTaskId] : []);
			});
			if (!locked.ran) {
				return { task: created, write: { ok: false, error: locked.error, ...(loggedSeq !== null ? { logged: true, seq: loggedSeq } : { logged: false }) } };
			}
			return { task: created, write: { ok: true, logged: true, seq: 1 } };
		},
		appendEvent: (taskId, type, data, evOpts = {}) => {
			if (!enabled) return { ok: true, skipped: true };
			let loggedSeq: number | null = null;
			// With a check or an audit, the writers whose process is known to be gone are closed. Asked before taking the lock: the system
			// may take seconds to say when a process started, and the others only wait one for the lock. Not with `verified`: what verifies
			// had to be looked at with every writer already closed.
			const closures = new Map<string, { readonly seen: string; readonly closure: NonNullable<ReturnType<typeof writerClosure>> }>();
			if (type === "audit" || type === "test") {
				const probe = probeWith();
				for (const op of openWriters(readStoreFile(taskId).tasks.find((t) => t.id === taskId)?.operations ?? [])) {
					const closure = writerClosure(op, probe);
					if (closure) closures.set(op.id, { seen: JSON.stringify(op), closure });
				}
			}
			const locked = withLock(() => {
				const store = readStoreFile(taskId);
				if (readFailure) throw new Error(readFailure);
				if (store.formatVersion > TASK_FORMAT_VERSION) {
					throw new Error(`incompatible checkpoint formatVersion ${store.formatVersion}`);
				}
				const task = store.tasks.find((t) => t.id === taskId);
				if (!task) throw new Error(`unknown task ${taskId}`);
				if (unreadableEnds.has(taskId)) throw new Error(`the end of the log of ${taskId} cannot be read now: its last number is not known`);
				let working = task;
				const appendLocked = (eventType: TaskEventType, eventData: Record<string, unknown>, dedupHash?: string): TaskEvent => {
					const event: TaskEvent = {
						seq: working.lastEventSeq + 1,
						at: nowIso(),
						taskId,
						type: eventType,
						...(dedupHash ? { dedupHash } : {}),
						data: sanitizeEventData(eventData),
					};
					appendRawEvent(taskId, event);
					loggedSeq = event.seq;
					working = applyEvent(working, event, resolve(workingDir))!;
					return event;
				};
				for (const op of closures.size > 0 ? openWriters(working.operations) : []) {
					const known = closures.get(op.id);
					// One that changed meanwhile was not the one asked about.
					if (known && known.seen === JSON.stringify(op)) appendLocked("op_update", { op: closedWriterOp(op, known.closure) });
				}
				const cleanData = sanitizeEventData(data);
				const shouldDedup = evOpts.dedup ?? !NON_DEDUP_EVENTS.has(type);
				const dedupHash = shouldDedup ? sha256Short(`${type}:${JSON.stringify(cleanData)}`, 12) : undefined;
				if (dedupHash) {
					const prev = readLastEvent(taskId);
					if (prev?.dedupHash === dedupHash) return prev.seq;
				}
				const event = appendLocked(type, data, dedupHash);
				const updated = working;
				const nextTasks = [updated, ...store.tasks.filter((t) => t.id !== taskId)];
				const nextActive =
					updated.state === "completed" || updated.state === "cancelled"
						? store.activeTaskId === taskId
							? null
							: store.activeTaskId
						: store.activeTaskId ?? (takesOver(type, updated.state) ? taskId : null);
				pruneAndPersist({ ...store, activeTaskId: nextActive, tasks: nextTasks });
				return event.seq;
			});
			if (!locked.ran) {
				return { ok: false, error: locked.error, ...(loggedSeq !== null ? { logged: true, seq: loggedSeq } : { logged: false }) };
			}
			return { ok: true, logged: true, ...(locked.value !== undefined ? { seq: locked.value } : {}) };
		},
		activeTask: () => {
			const store = readStoreFile();
			if (!store.activeTaskId) return null;
			return effectiveTask(store.tasks.find((t) => t.id === store.activeTaskId) ?? null, extractCriticalConstraints);
		},
		getTask: (taskId) => effectiveTask(readStoreFile(taskId).tasks.find((t) => t.id === taskId) ?? null, extractCriticalConstraints),
		listTasks: () => {
			const store = readStoreFile(ALL_TASKS);
			return [...store.tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		},
		recoverableTasks: () => {
			const store = readStoreFile(ALL_TASKS);
			return store.tasks
				.filter((t) => t.state === "interrupted" || t.state === "active" || t.state === "suspended")
				.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		},
		setActiveTask: (taskId) => {
			if (!enabled) return { ok: true, skipped: true };
			const locked = withLock(() => {
				const store = readStoreFile();
				if (readFailure) throw new Error(readFailure);
				if (store.formatVersion > TASK_FORMAT_VERSION) {
					throw new Error(`incompatible checkpoint formatVersion ${store.formatVersion}`);
				}
				pruneAndPersist({ ...store, activeTaskId: taskId });
			});
			return locked.ran ? { ok: true } : { ok: false, error: locked.error };
		},
		readFullBrief,
		readEvents,
		readTaskDetail: (taskId, queryOpts = {}) => {
			const task = readStoreFile(taskId).tasks.find((t) => t.id === taskId) ?? null;
			if (!task) return `No task found: ${taskId}`;
			const section = queryOpts.section ?? "summary";
			const offset = Math.max(0, queryOpts.offset ?? 0);
			const limit = Math.max(1, Math.min(queryOpts.limit ?? 12_000, 60_000));
			if (section === "brief") {
				const full = readFullBrief(taskId) ?? task.briefPreview;
				if (queryOpts.query) {
					const needle = queryOpts.query.toLowerCase();
					const hits = full
						.split(/\r?\n/)
						.map((line, i) => ({ line, num: i + 1 }))
						.filter((row) => row.line.toLowerCase().includes(needle))
						.slice(0, 40)
						.map((row) => `${row.num}: ${row.line}`);
					return hits.length ? hits.join("\n") : `No match for "${queryOpts.query}" in brief of ${taskId}.`;
				}
				const slice = full.slice(offset, offset + limit);
				return `Brief ${taskId} [${offset}..${offset + slice.length} of ${full.length} chars]\n\n${slice}`;
			}
			if (section === "events") {
				const inspected = inspectLog(taskId, task.lastEventSeq);
				const events = inspected.log.events;
				const warningLines = formatDamageLines(inspected.log, inspected.missing, inspected.hasTaskStart);
				const slice = events.slice(offset, offset + Math.min(limit, 50));
				const rows: string[] = [];
				let size = 0;
				for (const e of slice) {
					const row = `#${e.seq} ${e.at.slice(11, 19)} ${e.type} ${JSON.stringify(e.data)}`;
					if (rows.length && size + row.length > 56000) break;
					rows.push(row.length > 56000 ? row.slice(0,56000) + " [event truncated; use messages " + e.seq + " for message text]" : row);
					size += row.length + 1;
				}
				const next = offset + rows.length;
				if (next < events.length) rows.push("Continue: task " + taskId + " events offset=" + next);
				const output = [...warningLines, ...rows].join("\n");
				return output || "(no events)";
			}
			if (section === "operations") {
				return (task.operations.length >= MAX_CHECKPOINT_OPS ? "Latest 40 only. See events offset=0 for history.\n" : "") + task.operations.map((o) => `${o.id} [${o.state} | ${o.safety}] ${o.label}${o.runId ? ` (run ${o.runId})` : ""}`).join("\n") || "(no operations)";
			}
			if (section === "files") return (task.files.length >= MAX_CHECKPOINT_FILES ? "Inventory limited to 60\n" : "") + task.files.join("\n") || "(no tracked files)";
			if (section === "tests") return task.tests.map((t) => `${t.ok ? "✓" : "✗"} ${t.scope ?? t.name} (${t.at})${t.detail ? ` — ${t.detail}` : ""}`).join("\n") || "(no tests recorded)";
			if (section === "decisions") return task.decisions.map((d) => `${d.resolved ? "✓" : "○"} ${d.id}: ${d.prompt}${d.resolution ? ` → ${d.resolution}` : ""}`).join("\n") || "(no decisions)";
			if (section === "spend") {
				const s = task.spend;
				return `input: ${s.input ?? "unknown"}, output: ${s.output ?? "unknown"}, cacheRead: ${s.cacheRead ?? "unknown"}, apiEquivUsd: ${s.apiEquivUsd ?? "unknown"}, billedUsd: ${s.billedUsd ?? "unknown"}`;
			}
			if (section === "messages") {
				const log = readTaskLog(readFullBrief(taskId) ?? task.briefPreview, inspectLog(taskId, task.lastEventSeq).log.events);
				const { numbers, onlyLive } = queryOpts;
				const needle = queryOpts.query?.toLowerCase();
				const wanted = (seq: number): boolean => !numbers || numbers.some(([from, to]) => seq >= from && seq <= to);
				const revoked = constraintItemsOf(task).filter((c) => c.state === "revoked" && c.revokedBy);
				const found = log.messages
					.filter((m) => wanted(m.seq) && (!onlyLive || m.live) && (!needle || m.text.toLowerCase().includes(needle)))
					.map((m) => {
						const about = [
							m.kind === "brief" ? "original brief" : marksOf(m),
							...(m.live ? [`live #${m.live.seq} ${m.live.id}${m.live.critico ? " | critico" : ""}${m.live.receiptHash ? ` rcpt:${m.live.receiptHash}` : ""}${m.live.note ? ` — ${m.live.note}` : ""}`] : []),
							...(whyGone(m) ? [whyGone(m)!.toUpperCase()] : []),
							m.live?.updatedAt ?? m.at,
						].filter(Boolean).join(" · ");
						const lifted = revoked.filter((c) => m.text.includes(c.text)).map((c) => `\n[lifted later (${c.revokedBy}), it no longer holds: ${c.text}]`);
						return { seq: m.seq, text: `#${m.seq} [user · ${about}]\n${m.text}${lifted.join("")}` };
					});
				for (const r of numbers ? log.replies : []) {
					if (numbers!.some(([from, to]) => from === to && from === r.seq)) found.push({ seq: r.seq, text: `#${r.seq} [declared by the model${r.by ? ` (${r.by})` : ""}, not an instruction of the user${r.whole ? "" : "; only its start was kept"}]\n${r.text}` });
				}
				if (found.length === 0) return onlyLive ? "(no live messages recorded)" : `No message of ${taskId} there. The ones of the user: ${sayNumbers(log.messages.map((m) => m.seq), log.messages)}.`;
				const full = found.sort((a, b) => a.seq - b.seq).map((one) => one.text).join("\n---\n");
				if (offset === 0 && full.length <= limit) return full;
				const end = Math.min(full.length, offset + limit);
				return `Messages of ${taskId} [${offset}..${end} of ${full.length} chars${end < full.length ? `; go on with offset=${end}` : ""}]\n\n${full.slice(offset, end)}`;
			}
			const inspectedSummary = inspectLog(taskId, task.lastEventSeq);
			const historyWarnings = formatDamageLines(inspectedSummary.log, inspectedSummary.missing, inspectedSummary.hasTaskStart);
			const summaryWriters = projectOpenWriters(workingDir, api);
			const summaryVerdict = evaluateTaskVerification({
				taskId: task.id,
				events: inspectedSummary.log.events,
				historyIncomplete: inspectedSummary.incomplete,
				observation: {
					kind: "none",
					...(summaryWriters.writerNames.length > 0 ? { openWritersBefore: summaryWriters.writerNames } : {}),
					...(summaryWriters.unknown ? { openWritersUnknown: true, ...(summaryWriters.detail ? { openWritersDetail: summaryWriters.detail } : {}) } : {}),
				},
			});
			return JSON.stringify(
				{
					id: task.id,
					state: task.state,
					evidence: summaryVerdict.state,
					verdictLabel: summaryVerdict.label,
					verdictReasons: summaryVerdict.reasons,
					currentGoal: task.currentGoal,
					latestInstruction: task.instructions.at(-1),
					...(task.state === "interrupted" ? { activity: interruptedActivity(inspectedSummary.log.events) } : {}),
					constraints: task.constraints,
					corrections: task.corrections,
					lastVerifiedState: summaryVerdict.label,
					nextAction: task.nextAction,
					files: task.files.length,
					tests: task.tests.length,
					operations: task.operations.length,
					liveMessages: (task.liveMessages ?? []).length,
					briefChars: task.originalBriefChars,
					...(historyWarnings.length ? { historyWarnings, missingEvents: inspectedSummary.missing.slice(0, MAX_SAID_RANGES).map(([from, to]) => (from === to ? from : `${from}-${to}`)), historyIncomplete: inspectedSummary.incomplete } : {}),
				},
				null,
				2,
			);
		},
		buildRecoveryPacket: (taskId, packetOpts) => {
			const callerProbe = packetOpts.probe ?? {};
			const probe: ReconcileProbe = {
				...probeWith(callerProbe),
				...(callerProbe.readFileState ? { readFileState: callerProbe.readFileState } : { readFileState: (file) => hashTaskFiles(workingDir, [file])[file] ?? null }),
			};
			let stored = effectiveTask(readStoreFile(taskId).tasks.find((t) => t.id === taskId) ?? null, extractCriticalConstraints);
			if (!stored) return null;
			let closedAny = false;
			for (const op of openWriters(stored.operations)) {
				const closure = writerClosure(op, probe);
				if (!closure) continue;
				const written = api.appendEvent(taskId, "op_update", { op: closedWriterOp(op, closure) });
				if (written.ok || written.logged) closedAny = true;
			}
			if (closedAny) stored = effectiveTask(readStoreFile(taskId).tasks.find((t) => t.id === taskId) ?? null, extractCriticalConstraints);
			if (!stored) return null;
			const inspected = inspectLog(taskId, stored.lastEventSeq);
			const packetWriters = projectOpenWriters(workingDir, api, { probe });
			const packetObservation: VerificationObservationInput = packetOpts.observation ?? {
				kind: Object.keys(packetOpts.currentFingerprint.fileHashes).length > 0 ? "quick" : "none",
				currentHashes: packetOpts.currentFingerprint.fileHashes,
				...(packetWriters.writerNames.length > 0 ? { openWritersBefore: packetWriters.writerNames } : {}),
				...(packetWriters.unknown ? { openWritersUnknown: true, ...(packetWriters.detail ? { openWritersDetail: packetWriters.detail } : {}) } : {}),
			};
			const verdict = evaluateTaskVerification({
				taskId: stored.id,
				events: inspected.log.events,
				historyIncomplete: inspected.incomplete,
				observation: packetObservation,
			});
			const task: TaskCheckpoint = {
				...stored,
				evidence: verdict.state === "verified" ? "verified" : verdict.state === "failed" ? "failed_checks" : stored.evidence === "verified" ? "none" : stored.evidence,
				lastVerifiedState: verdict.label,
			};
			const compat = checkTaskCompatibility(task, packetOpts.currentFingerprint, {
				quotaExhausted: packetOpts.quotaExhausted,
				alternativePaidOptions: packetOpts.alternativePaidOptions,
			});
			const history = inspected.log.events;
			const operationHistory = operationsOf(task, history);
			const allOperations = [...operationHistory.values()].sort((a, b) => a.first - b.first || a.last - b.last).map((entry) => entry.op);
			/** Each operation with an effect as it ended, from the log: the checkpoint only keeps the last ones. */
			const effects = new Map<string, { readonly op: TaskOperation; readonly first: number; readonly last: number }>();
			for (const event of history) {
				const op = event.type === "op_update" ? (event.data.op as TaskOperation | undefined) : undefined;
				if (op?.id && op.effect) effects.set(op.id, { op, first: effects.get(op.id)?.first ?? event.seq, last: event.seq });
			}
			for (const entry of operationHistory.values()) {
				if (entry.op.effect && !effects.has(entry.op.id)) effects.set(entry.op.id, { op: entry.op, first: entry.first, last: entry.last });
			}
			const reconciledOps = allOperations
				.filter((op) => op.state !== "completed" && op.outcome !== "rejected")
				.map((op) => {
					const result = reconcileOperation(op, task.authorizations, probe);
					// Since this one began, not since the last that was said of it: another one may have come and gone in between.
					const since = effects.get(op.id)?.first ?? 0;
					const later = op.effect && (op.state === "started" || op.state === "unknown")
						? [...effects.values()].find((other) => other.last > since && other.op.id !== op.id && normEvidencePath(other.op.effect!.file) === normEvidencePath(op.effect!.file) && other.op.outcome !== "rejected")?.op
						: undefined;
					if (later) {
						return {
							...result,
							resolvedState: "unknown" as const,
							status: "needs_decision" as const,
							canRetry: false,
							reason: `file ${op.effect!.file} was also touched by a later operation ${later.id}; the current content does not decide this one, read it before writing`,
						};
					}
					if (op.effect && result.canRetry) {
						return { ...result, canRetry: false, ...(result.status === "can_retry" ? { status: "needs_decision" as const } : {}) };
					}
					return result;
				});
			const fullBrief = readFullBrief(taskId) ?? task.briefPreview;
			const native = packetOpts.mode === "native";
			const current = packetOpts.currentText !== undefined ? redact(packetOpts.currentText) : null;
			const historyGaps: string[] = [];
			if (inspected.missing.length > 0) historyGaps.push(`missing history events ${sayMissing(inspected.missing)} (damaged log)`);
			if (!inspected.hasTaskStart) historyGaps.push("missing task_start event in history");
			if (inspected.endUnread && inspected.missing.length === 0) historyGaps.push("the end of the history could not be read");
			const activity = interruptedActivity(history);
			const log = readTaskLog(fullBrief, history, current);
			const picked: { readonly id: string; readonly seq: number; readonly reply: number }[] = [];
			for (const event of history) {
				const decision = event.type === "decision" ? (event.data.decision as TaskDecision | undefined) : undefined;
				if (decision?.id?.startsWith("ref-") && /^#\d+$/.test(decision.resolution ?? "")) picked.push({ id: decision.id, seq: event.seq, reply: Number(decision.resolution!.slice(1)) });
			}
			const facts: ReferenceFacts = { picked, offers: new Map(), own: new Map() };
			const valid = log.messages.filter((m) => whyGone(m) === null);
			// The one being sent right now goes after the packet, whole.
			const newest = valid.filter((m) => !m.live).at(-1);
			const sent = newest && newest.text === current ? newest : null;
			const known = native ? knownBy(log, packetOpts.sessionId ?? null) : new Set<number>();
			// Nobody can see what a session keeps of what it read: the changes that it already has are said again while they are short.
			let again = 2_000;
			const repeated = new Set([...valid].reverse().filter((m) => known.has(m.seq) && (m.live || m.kind === "correction" || m.kind === "goal_change") && (again -= m.text.length) >= 0).map((m) => m.seq));
			const list = valid.filter((m) => m !== sent && (!known.has(m.seq) || repeated.has(m.seq)));
			const had = valid.filter((m) => m !== sent && known.has(m.seq) && !repeated.has(m.seq)).map((m) => m.seq);
			// The ones of the whole brief and of every message are items of the task since they were said: reading any text again
			// here would bring back what was revoked.
			const constraintItems = constraintItemsOf(task);
			const activeConstraints = constraintItems.filter((c) => c.state === "active");
			/** The event where something was said, by the origin that its constraint keeps. */
			const eventOf = (origin: string): number => (origin.startsWith("event:") ? Number(origin.slice(6)) : log.messages.find((m) => m.live && origin === `live:${m.live.id}`)?.seq ?? 0);
			const saidIn = (origins: readonly string[]): string => origins.map((o) => (o.startsWith("parent:") ? "parent task" : eventOf(o) ? `#${eventOf(o)}` : o)).join(", ");
			const confirmedLiveMessages = valid.filter((m) => m.live?.state === "cli_received");
			const openLiveMessages = valid.filter(unconfirmed);
			// Events are numbered without gaps: the last number is how many there are, without reading the whole history to count it.
			const eventsCount = task.lastEventSeq;
			const verifiedTests = task.tests.filter((t) => t.ok && TEST_SCRIPT_RE.test(t.name));
			const failedTests = task.pendingFailures ?? task.tests.filter((t) => !t.ok);
			const activeAuths = task.authorizations.filter((a) => !a.revokedAt);
			const revokedAuths = task.authorizations.filter((a) => Boolean(a.revokedAt));
			const pendingDecisions = task.decisions.filter((d) => !d.resolved);
			const unrecoverable: string[] = [
				"private internal reasoning of prior model (not transferred by design)",
			];
			for (const r of reconciledOps) {
				if (r.status === "needs_decision" || r.status === "pid_reused" || r.status === "revoked") {
					unrecoverable.push(`op ${r.opId}: ${r.reason}`);
				}
			}
			const spendText = `input=${task.spend.input ?? "unknown"}, output=${task.spend.output ?? "unknown"}, cache=${task.spend.cacheRead ?? "unknown"}, apiEquivUsd=${task.spend.apiEquivUsd ?? "unknown"}, billedUsd=${task.spend.billedUsd ?? "unknown"}`;
			const ask = (what: string): string => `idu_do(need: "task ${task.id} ${what}")`;
			const nowWith = packetOpts.currentFingerprint.orchestrator;
			const here = nowWith ? `${nowWith.cli}/${nowWith.model}` : "";
			const cancelled = log.messages.filter((m) => m.live?.state === "cancelled").map((m) => m.seq);
			const waiting = valid.filter((m) => m !== sent && unanswered(m) && (!native || !known.has(m.seq)));
			// What ended well since the first message without an answer: the attempt that lost it may have done it.
			const doneSince = waiting.length > 0 ? allOperations.filter((op) => !(activity && ["read","edit","test","undo"].includes(op.kind)) && op.state === "completed" && op.updatedAt >= waiting[0]!.at) : [];
			const allCompleted = allOperations.filter((op) => op.state === "completed");
			const completedReads = allCompleted.filter((op) => op.kind === "read" && !(op.files?.length) && !op.effect && !op.note);
			const completedEvidence = allCompleted
				.filter((op) => !completedReads.includes(op))
				.map((op) => {
					const files = [...new Set([...(op.files ?? []), ...(op.effect?.file ? [op.effect.file] : [])])];
					const result = op.note ?? (op.effect ? `effect on ${op.effect.file}` : "done");
					return `${op.id} [${op.kind}/${op.safety}] ${clip(op.label, 160)}${files.length ? `; files: ${files.join(", ")}` : ""}; result: ${clip(result, 160)} (do NOT repeat)`;
				});
			if (completedReads.length > 0) completedEvidence.push(`${completedReads.length} read operations completed (not listed; do NOT repeat them)`);
			const allFiles = [...new Set([...task.files, ...allOperations.flatMap((op) => [...(op.files ?? []), ...(op.effect?.file ? [op.effect.file] : [])])])];
			const shownFiles = allFiles.slice(-MAX_CHECKPOINT_FILES);
			const omittedFiles = allFiles.length - shownFiles.length;
			const goalAt = (activity ? waiting.at(-1) : undefined) ?? [...valid].reverse().find((m) => m.kind === "goal_change" || m.kind === "brief");
			const goal = goalAt === sent || !goalAt ? "what the user asks in the message below" : `what the user asked in #${goalAt.seq}${goalAt.kind === "goal_change" ? ", which replaced the goal of #1" : ""}`;

			/** The packet with those messages. `caps`: each of the other sections has a limit of its own, and says what it left out. */
			const compose = (pieces: Pieces, caps: boolean, repliesRoom: number): { readonly text: string; readonly gone: Omit<PacketCompleteness, "fullChars" | "told"> } => {
				const gaps: string[] = [...historyGaps];
				/** The newest that fit in `max`, in their order. `what`: they may bind, so without some of them the context is incomplete. */
				const some = (items: readonly string[], sep: string, max: number, what = ""): string => {
					if (!caps) return items.join(sep);
					const kept: string[] = [];
					let left = max;
					let cut = 0;
					for (const item of [...items].reverse()) {
						const short = clip(item, 400);
						if (short.length + sep.length > left) break;
						left -= short.length + sep.length;
						if (item.length > 400) cut += 1;
						kept.unshift(short);
					}
					const out = items.length - kept.length;
					if (out > 0 && what) gaps.push(`${out} ${what}`);
					// What the user forbade says how far it goes at its end too: cut, it is not all here.
					if (cut > 0 && what === "constraints") gaps.push(`the end of ${cut} long constraints`);
					return [...(out > 0 ? [`(${out} more not here)`] : []), ...kept].join(sep);
				};
				const shown = list.filter((m) => pieces.has(m.seq));
				const omitted = list.filter((m) => !pieces.has(m.seq));
				const partial = shown.map((m) => ({ seq: m.seq, missing: pieces.get(m.seq)!.missing })).filter((one) => one.missing > 0);
				const texts = shown.map((m) => ({ seq: m.seq, text: `${pieces.get(m.seq)!.head}\n${pieces.get(m.seq)!.tail}` }));
				if (sent || current !== null) texts.push({ seq: sent?.seq ?? 0, text: current! });
				const visible = (text: string, except = -1): boolean => texts.some((one) => one.seq !== except && one.text.includes(text));
				const selected = selectReplies(log, current, repliesRoom, (reply) => native && (packetOpts.sessionId === undefined || reply.session === packetOpts.sessionId), facts);
				const { refs, open, ambiguous: ambiguousRefs } = selected;
				gaps.push(...selected.gaps);
				const omittedChars = omitted.reduce((sum, m) => sum + m.text.length, 0) + partial.reduce((sum, one) => sum + one.missing, 0);
				// A constraint is said by its message. Here go the ones whose message is not whole in the packet, and the doubtful ones.
				const loose = activeConstraints
					.filter((c) => c.unclear || !visible(c.text))
					.map((c) => `[${c.id}] ${c.text} (${saidIn(c.origins)})${c.unclear ? ` — the user wrote "${c.unclear.text}": it still holds, confirm with them whether they mean this one` : ""}`);
				// One that is still read somewhere, or whose end is not read anywhere.
				const lifted = constraintItems
					.filter((c) => c.state === "revoked" && c.revokedBy && !c.revokedBy.startsWith("cancelled "))
					.filter((c) => (native && !known.has(eventOf(c.revokedBy!))) || visible(c.text, eventOf(c.revokedBy!)) || !texts.some((one) => one.seq === eventOf(c.revokedBy!)))
					.map((c) => `${c.text} (said in ${saidIn(c.origins)}, lifted in ${saidIn([c.revokedBy!])})`);
				const sayReply = ({ reply, by, text, partial: cut, labels }: ReplyRef): string => {
					const to = fewOf(by.map((seq) => (seq === 0 ? "the message below" : `#${seq}`)));
					return `[#${reply.seq} · declared by the model${reply.by ? ` (${reply.by})` : ""}, not an instruction of the user; what ${to} answers to${labels ? `; the ${labels.map((label) => `"${label}"`).join(", ")} named there is the one of this answer` : ""}${cut ? `. Only part of it: ${reply.whole ? ask(`messages ${reply.seq}`) : "the rest was not kept"}` : ""}; not verified]\n${text}\n[end of #${reply.seq}]`;
				};
				const talk = [
					...shown.map((m) => ({ seq: m.seq, text: sayMessage(m, pieces.get(m.seq)!) })),
					...refs.map((ref) => ({ seq: ref.reply.seq, text: sayReply(ref) })),
				].sort((a, b) => a.seq - b.seq).map((one) => one.text);
				const quoted = new Set(refs.map((ref) => ref.reply.seq));
				const notes = log.replies.filter((r) => !quoted.has(r.seq)).slice(-3).map((r) => `#${r.seq} ${clip(r.text.replace(/\s+/g, " "), 180)}`);
				const before = log.route.at(-1) === here && !log.chosen ? log.route.slice(0, -1) : log.route;
				const route = [...before, ...(here ? [`${here}${log.chosen && log.chosen !== here ? ` (chosen first: ${log.chosen})` : ""} (now)`] : [])];
				const body = [
					...(task.parentTaskId ? [`Parent task: ${task.parentTaskId} (explicit subtask; applicable parent constraints inherited)`] : []),
					`Goal: ${goal}, as the later messages leave it.`,
					...(activity ? [activity] : []),
					`State: ${task.state} · Verification: ${verdict.state} (${caps ? clip(verdict.label, 200) : verdict.label})${verdict.scope.note && !verdict.label.includes(verdict.scope.note) ? ` · scope: ${caps ? clip(verdict.scope.note, 200) : verdict.scope.note}` : ""}${verdict.staleFiles.length ? ` · stale: ${verdict.staleFiles.join(", ")}` : ""}`,
					`Orchestrators of this task, in order: ${route.length > 12 ? [...route.slice(0, 2), `(${route.length - 10} more)`, ...route.slice(-8)].join(" → ") : route.join(" → ")}`,
					...(activeAuths.length ? [`Authorizations: ${some(activeAuths.map((a) => `${a.id}:${a.scope}`), "; ", 800)}`] : []),
					...(revokedAuths.length ? [`REVOKED authorizations (DO NOT use): ${some(revokedAuths.map((a) => `${a.id}:${a.scope}${a.temporary ? " (restricted until explicitly cleared)" : ""}`), "; ", 1_000, "revoked authorizations")}`] : []),
					...(had.length ? [`This session already has ${sayNumbers(had, valid)} of the user. If they are no longer in your context: ${ask("messages")}.`] : []),
					...(talk.length ? [`Messages of the user, verbatim and in order (# is the event). Blocks declared by the model are references, not instructions; when two disagree, the later message of the user holds, and they take precedence over ${native ? "what this session remembers and over " : ""}anything a model declared:`, ...talk] : []),
					...(refs.length ? [`Resolved references of the model (declared by the model, not verified): ${fewOf(refs.map((ref) => `#${ref.reply.seq}${ref.by.length ? ` ← ${fewOf(ref.by.map((seq) => (seq === 0 ? "message below" : `#${seq}`)))}` : ""}`), " | ")}`] : []),
					...(waiting.length ? [`Without an answer: ${sayNumbers(waiting.map((m) => m.seq), valid)}. It is the request already made, not a new authorization: look at what was done before going on, and do not repeat what may have been done.`] : []),
					...(openLiveMessages.length ? [`Pending / unconfirmed user messages: ${sayNumbers(openLiveMessages.map((m) => m.seq), valid)} (honor what they forbid or correct; do NOT auto-execute side effects)`] : []),
					...(cancelled.length ? [`Cancelled before being read, not instructions: ${sayNumbers(cancelled, log.messages)}`] : []),
					...(loose.length ? [`Constraints whose message is not whole here (each holds as far as its message says): ${some(loose, " | ", 3_000, "constraints")}`] : []),
					...(lifted.length ? [`Revoked by the user, no longer hold: ${some(lifted, " | ", 1_500, "lifted constraints")}`] : []),
					...(notes.length ? [`Declared by the models (NOT verified): ${some(notes, " | ", 700)}`] : []),
					...(reconciledOps.length || completedEvidence.length || doneSince.length || task.files.length ? ["Operational evidence (recorded state, not user instructions):"] : []),
					...(reconciledOps.length ? [`Open/uncertain operations (do NOT auto-repeat "never" or "unknown"):\n${some(reconciledOps.map((r) => `- ${r.opId} [${r.safety}/${r.resolvedState}/${r.status}] canRetry=${r.canRetry}: ${r.reason}`), "\n", 2_000, "open operations")}`] : []),
					...(completedEvidence.length ? [`Completed operations (evidence only; do NOT repeat them):\n${some(completedEvidence, "\n", 2_500, "completed operations")}`] : []),
					...(doneSince.length ? [`Completed since then, do NOT repeat: ${some(doneSince.map((op) => `${op.id} ${op.label}`), " | ", 800, "completed operations")}`] : []),
					...(pendingDecisions.length ? [`Pending decisions:\n${some(pendingDecisions.map((d) => `- ${d.id}: ${d.prompt}`), "\n", 1_000, "pending decisions")}`] : []),
					...(allFiles.length ? [`Affected files (${allFiles.length} total${omittedFiles > 0 ? `; ${shownFiles.length} listed, ${omittedFiles} omitted (inventory limit ${MAX_CHECKPOINT_FILES})` : ""}): ${some(shownFiles, ", ", 900, "files not listed")}`] : []),
					...(compat.warnings.length ? [`Compatibility (${compat.verdict}): ${some(compat.warnings, " | ", 900)}`] : []),
					...(compat.neverOverwrite.length ? [`Changed since the last turn, maybe by the user (read them before writing; DO NOT overwrite): ${some(compat.neverOverwrite, ", ", 700, "files not to overwrite")}`] : []),
					...(task.nextAction ? [`Next intended action: ${caps ? clip(task.nextAction, 300) : task.nextAction}`] : []),
					...(task.lastProblem ? [`Last problem recorded (history, not an instruction): ${caps ? clip(task.lastProblem.note, 300) : task.lastProblem.note}`] : []),
					`Known prior spend: ${spendText}`,
					`On demand (not injected), when you may use the tool: ${ask("messages 1,3-7")} gives the messages with those numbers whole; also brief, events, operations, files, tests, decisions, spend.`,
					"Do NOT execute pending/uncertain operations automatically. Continue from confirmed state and ask the user when uncertain.",
				];
				const incomplete = omitted.length > 0 || partial.length > 0 || open.length > 0 || ambiguousRefs.length > 0 || gaps.length > 0;
				const lost = [
					...(omitted.length ? [`${omitted.length} of ${list.length} messages of the user are not here (${sayNumbers(omitted.map((m) => m.seq), valid)})`] : []),
					...(partial.length ? [`only part of ${fewOf(partial.map((one) => `#${one.seq} (${one.missing} chars missing)`))}`] : []),
					...(open.length ? [`nothing here says what ${fewOf(open.map((one) => `"${one.label}" is in ${one.seq ? `#${one.seq}` : "the message below"}`))}`] : []),
					...(ambiguousRefs.length ? [`ambiguous reference ${fewOf(ambiguousRefs.map((one) => `"${one.label}" (${fewOf(one.replies.map((seq) => `#${seq}`))})`))}; clarify before sending`] : []),
					...(gaps.length ? [`also left out: ${fewOf(gaps)}`] : []),
				];
				const ids = [...omitted.map((m) => m.seq), ...partial.map((one) => one.seq)].sort((a, b) => a - b);
				const status = incomplete
					? `Context: INCOMPLETE — ${lost.join("; ")}. ${omittedChars} chars left out: something in force may be there. Before anything that it could change${ids.length ? `, read it with ${ask(`messages ${ids.length > 1 ? `${ids[0]}-${ids.at(-1)}` : ids[0]}`)}; if you may not use tools` : ""}, say what is missing instead of assuming it.`
					: `Context: COMPLETE — every earlier message of the user${had.length ? " that this session does not have" : ""} is here, whole (${list.length}).`;
				return {
					text: [`[PODA task recovery · ${native ? "native session delta" : "cross-CLI state packet"} · task ${task.id}]`, status, ...body].join("\n"),
					gone: { status: incomplete ? "incomplete" : "complete", messages: list.length, omitted: omitted.map((m) => m.seq), partial, omittedChars, openRefs: open, ...(ambiguousRefs.length ? { ambiguousRefs } : {}), gaps },
				};
			};

			const limit = packetOpts.limitChars ?? PACKET_LIMIT_CHARS;
			const everyone = allPieces(list, current);
			const everything = compose(everyone, false, Infinity);
			let pieces = everyone;
			let made = limit === Infinity ? everything : compose(everyone, false, REPLIES_TOTAL_CHARS);
			const untold = (one: typeof made): number => one.gone.gaps.length + one.gone.openRefs.length;
			if (made.text.length <= limit && untold(made) > untold(everything)) {
				// An answer that is needed does not go whole and the packet has room: it takes what is left.
				const wider = compose(everyone, false, limit - compose(everyone, false, 0).text.length);
				if (wider.text.length <= limit && untold(wider) < untold(made)) made = wider;
			}
			if (made.text.length > limit) {
				const bare = compose(everyone, false, 0);
				if (bare.text.length <= limit) {
					// The messages of the user fit: the answers of the model take only what they leave.
					const answered = compose(everyone, false, limit - bare.text.length);
					made = answered.text.length <= limit ? answered : bare;
				} else {
					const answers = 1_500;
					const roomFor = (room: number): void => {
						pieces = choosePieces(list, Math.max(0, room), current);
						made = compose(pieces, true, answers);
					};
					const first = limit - compose(new Map(), true, 0).text.length - answers;
					roomFor(first);
					// What the other sections did not take, once it is known which constraints are already in their message.
					const spare = limit - made.text.length;
					if (spare > PACKET_LIMIT_CHARS / 20 && made.gone.omitted.length + made.gone.partial.length > 0) {
						const before = { pieces, made };
						roomFor(first + spare);
						if (made.text.length > limit) ({ pieces, made } = before);
					}
					for (const seq of [...pieces.keys()].reverse()) {
						if (made.text.length <= limit) break;
						pieces.delete(seq);
						for (const [other, piece] of pieces) if (piece.sameAs === seq) pieces.delete(other);
						made = compose(pieces, true, answers);
					}
					if (made.text.length > limit) made = compose((pieces = new Map()), true, 0);
					if (made.text.length > limit) {
						// Not even the least of it fits: it is cut, and it says so where it is read first and where it ends.
						const cut = "\n… [this packet was cut at its limit: read the task with idu_do before changing anything]";
						const said = made.text.replace(/^Context: COMPLETE\b[^\n]*/m, "Context: INCOMPLETE — this packet was cut at its limit.");
						made = { text: `${said.slice(0, Math.max(0, limit - cut.length))}${cut}`.slice(0, limit), gone: { ...made.gone, status: "incomplete", gaps: [...made.gone.gaps, "the rest of the packet, cut at its limit"] } };
					}
				}
			}
			const { gone } = made;
			// The log is cleaned as it is written, but an operation of an older version may have kept a secret in its note: it does not leave with it.
			const text = redact(made.text).slice(0, limit);
			const tokensOf = (chars: number): number => Math.ceil(chars / 4);
			const otherGaps = gone.gaps.filter((gap) => !historyGaps.includes(gap));
			const told = gone.status === "complete" ? [] : [
				...(inspected.missing.length ? [`! Contexto incompleto: faltan los eventos ${sayMissing(inspected.missing)} del historial de la tarea (el registro está dañado); algo vigente pudo decirse ahí.`] : []),
				...(inspected.endUnread && !inspected.missing.length ? ["! Contexto incompleto: no se pudo leer el final del historial de la tarea; algo vigente pudo decirse ahí."] : []),
				...(!inspected.hasTaskStart ? ["! Contexto incompleto: falta el inicio de la tarea (task_start) en el historial; las restricciones explícitas y heredadas pudieron perderse."] : []),
				...(gone.omitted.length ? [`! Contexto incompleto: ${gone.omitted.length} de tus ${gone.messages} mensajes no caben (${sayNumbers(gone.omitted, valid)}).`] : []),
				...(gone.partial.length ? [`! Contexto incompleto: solo va una parte de ${fewOf(gone.partial.map((one) => `#${one.seq} (faltan ${one.missing} caracteres)`))}.`] : []),
				...(gone.openRefs.length ? [`! Contexto incompleto: ${fewOf(gone.openRefs.map((one) => `${one.seq ? `#${one.seq}` : "tu mensaje"} nombra «${one.label}» y no tengo entera la respuesta que lo explica`), "; ")}.`] : []),
				...(gone.ambiguousRefs?.length ? [`! Contexto incompleto: ${fewOf(gone.ambiguousRefs.map((one) => `${one.seq ? `#${one.seq}` : "tu mensaje"} nombra «${one.label}» y hay varias respuestas anteriores que lo contienen (${fewOf(one.replies.map((seq) => `#${seq}`))}); no sé cuál eliges, acláralo antes de enviar`), "; ")}.`] : []),
				...(otherGaps.length ? [`! Contexto incompleto: falta también: ${fewOf(otherGaps)}.`] : []),
				`  ${gone.omittedChars > 0 ? `Faltan ${gone.omittedChars} caracteres de tus mensajes. ` : ""}Este paquete: ~${tokensOf(text.length)} tok; con todo: ~${tokensOf(everything.text.length)} tok.`,
			];
			const completeness: PacketCompleteness = { ...gone, fullChars: everything.text.length, told };
			const briefPiece = pieces.get(1);
			const omittedBriefChars = known.has(1) ? fullBrief.length : sent?.seq === 1 || briefPiece?.sameAs === 0 ? 0 : briefPiece ? briefPiece.missing : fullBrief.length;
			const visibleToUser: string[] = [
				`PODA · Tarea ${task.state === "interrupted" ? "interrumpida" : task.state}: ${task.title}`,
				`${task.id} · ${task.orchestrator ? `${task.orchestrator.cli} · ${task.orchestrator.model}` : "CLI desconocida"} · verificación: ${verdict.state} (${verdict.label})`,
				`${verdict.state === "verified" ? "✓ Estado verificado" : "○ Verificación"}: ${verdict.label}${verdict.staleFiles.length ? ` · caducados: ${verdict.staleFiles.join(", ")}` : ""}`,
				...(verifiedTests.length > 0 ? [`${verdict.state === "verified" ? "✓ Pruebas pasadas" : "○ Pruebas que pasaron antes"}: ${verifiedTests.map((t) => t.name).slice(-4).join(", ")}`] : []),
				...(failedTests.length > 0 ? [`! Pruebas fallidas: ${failedTests.map((t) => t.name).slice(-4).join(", ")}`] : []),
				...(activeConstraints.length > 0 ? [`Restricciones vigentes: ${activeConstraints.length}`] : []),
				...(activeConstraints.filter((c) => c.unclear).map((c) => `! Sigue vigente [${c.id}] ${c.text}. Para retirarla: "Revoca la restricción: ${c.id}"`)),
				...(task.lastProblem ? [`! Último problema: ${task.lastProblem.note}`] : []),
				...(confirmedLiveMessages.length > 0 ? [`✓ Mensajes en vivo confirmados vigentes: ${confirmedLiveMessages.length} (sus correcciones y prohibiciones siguen activas)`] : []),
				...(openLiveMessages.length > 0 ? [`! Mensajes en vivo pendientes/sin confirmar: ${openLiveMessages.length} (prohibiciones y correcciones conservadas)`] : []),
				...(reconciledOps.map((r) => `${r.status === "already_completed" ? "✓" : r.status === "can_retry" ? "○" : "!"} op ${r.opId} [${r.safety}/${r.resolvedState}]: ${r.reason}`)),
				...(pendingDecisions.map((d) => `○ Decisión pendiente: ${d.prompt}`)),
				...(task.files.length > 0 ? [`Archivos registrados: ${task.files.length}`] : []),
				...(compat.warnings.map((w) => `! Compatibilidad: ${w}`)),
				...(gone.status === "complete" ? [`✓ Contexto completo: ${had.length ? `los mensajes tuyos que esa sesión no tiene (${gone.messages})` : `tus ${gone.messages} mensajes`} van enteros.`] : told),
				`${inspected.incomplete ? "Historial en disco, con partes que faltan" : "Historial completo en disco"} (${fullBrief.length} chars encargo, ${eventsCount} eventos).`,
			];
			return {
				taskId: task.id,
				mode: packetOpts.mode,
				text,
				visibleToUser: visibleToUser.map(redact),
				onDemand: {
					briefChars: fullBrief.length,
					eventCount: eventsCount,
					files: task.files.length,
					tests: task.tests.length,
					agents: task.agents.length,
				},
				unrecoverable,
				sentChars: text.length,
				estimatedTokens: Math.ceil(text.length / 4),
				fullBriefChars: fullBrief.length,
				omittedBriefChars,
				criticalConstraints: activeConstraints.map((c) => c.text),
				completeness,
				compatibility: compat,
				reconciledOps,
				verdict,
			};
		},
		continuationInfo: (taskId) => {
			const logPath = eventsPathOf(taskId);
			const briefPath = briefPathOf(taskId);
			if (!enabled) {
				return { taskId, blocked: false, reason: null, logPath, briefPath, briefReadable: false, constraintsReadable: false, uncertainOperations: 0, revokedAuthorizations: 0 };
			}
			const store = readStoreFile(taskId);
			const task = store.tasks.find((t) => t.id === taskId) ?? null;
			const inspected = inspectLog(taskId, task?.lastEventSeq ?? 0);
			const blocked = unreadableEnds.has(taskId);
			const unreadablePath = unreadableEndFiles.get(taskId) ?? logPath;
			const briefReadable = readFullBrief(taskId) !== null;
			const uncertain = (op: TaskOperation): boolean => op.state === "started" || op.state === "unknown" || op.state === "pending_approval";
			return {
				taskId,
				blocked,
				reason: blocked ? `no se puede leer el final del historial (${basename(unreadablePath)})` : null,
				logPath: blocked ? unreadablePath : logPath,
				briefPath,
				briefReadable,
				constraintsReadable: Boolean(task && inspected.hasTaskStart),
				uncertainOperations: task ? task.operations.filter(uncertain).length : 0,
				revokedAuthorizations: task ? task.authorizations.filter((a) => Boolean(a.revokedAt)).length : 0,
			};
		},
		continueTask: (taskId) => {
			if (!enabled) return { task: null, write: { ok: true, skipped: true }, warnings: ["La memoria de tareas está desactivada; no se creó ninguna tarea."] };
			const store = readStoreFile(taskId);
			// As it is read anywhere else: a permission that an older version kept beside its prohibition does not go on as given.
			const source = effectiveTask(store.tasks.find((t) => t.id === taskId) ?? null, extractCriticalConstraints);
			if (!source) {
				return { task: null, write: { ok: false, logged: false, error: `No pude leer la tarea de origen ${taskId}.` }, warnings: ["No se pudo leer la tarea de origen; no se creó ninguna tarea nueva."] };
			}
			const inspected = inspectLog(taskId, source.lastEventSeq);
			const warnings: string[] = [];
			if (inspected.hasTaskStart && (inspected.missing.length > 0 || inspected.incomplete)) {
				warnings.push(`Al historial de origen le faltan partes${inspected.missing.length > 0 ? ` (eventos ${sayMissing(inspected.missing)})` : ""}: una restricción, una corrección o un permiso retirado que se dijera ahí no está en la tarea nueva. Repítelo si sigue valiendo.`);
			}
			const fullBrief = readFullBrief(taskId);
			const briefReadable = fullBrief !== null;
			if (!briefReadable) {
				warnings.push(`No se pudo leer el encargo original (${briefPathOf(taskId)}). La tarea nueva usa solo el resumen que quedó guardado.`);
			}
			if (!inspected.hasTaskStart) {
				warnings.push("No se pudo leer el inicio del historial: las restricciones explícitas y heredadas pudieron perderse. La tarea nueva solo conserva las que aún constan.");
			}
			const brief = fullBrief ?? source.briefPreview ?? "";
			const created = api.startTask({
				brief,
				...(source.conversationId ? { conversationId: source.conversationId } : {}),
				parentTaskId: taskId,
				title: `Continuación de ${source.title}`,
				constraints: source.constraints,
				orchestrator: source.orchestrator,
				preserveTaskId: taskId,
			});
			if (!created.task || (!created.write.ok && !created.write.logged && !created.write.skipped)) {
				const error = created.write.error ?? "no se pudo guardar la tarea nueva";
				return { task: null, write: created.write, warnings: [...warnings, `No se pudo crear la tarea nueva: ${error}`] };
			}
			const newId = created.task.id;
			const copied: string[] = [];
			const gapAfter = (auth: TaskAuthorization): boolean => {
				if (inspected.endUnread) return true;
				if (inspected.missing.length === 0) return false;
				// The last one: given again after the gap, it is known to hold.
				const grantEvent = [...inspected.log.events].reverse().find((event) => event.type === "authorization" && (event.data.authorization as TaskAuthorization | undefined)?.id === auth.id);
				if (grantEvent) return inspected.missing.some(([, to]) => to > grantEvent.seq);
				// Without the grant event in this task's readable history, doubt: it arrives without grant.
				return true;
			};
			const copyAuthorization = (auth: TaskAuthorization, change: Partial<TaskAuthorization> = {}): void => {
				const { grantSeq: _grantSeq, projected: _projected, ...withoutSeq } = auth;
				const written = api.appendEvent(newId, "authorization", { screen: true, authorization: { ...withoutSeq, ...change } });
				if (!written.ok && !written.logged && !written.skipped) copied.push(`permiso ${auth.id}`);
			};
			for (const auth of source.authorizations) {
				// What was granted for one time does not go on in another task: it arrives ended.
				if (auth.once && !auth.revokedAt) {
					copyAuthorization(auth, { revokedAt: new Date().toISOString(), temporary: false, expired: true });
					continue;
				}
				// An active permission from before a gap in the source log may have been revoked inside it: it arrives unconfirmed.
				if (!auth.revokedAt && gapAfter(auth)) {
					warnings.push(`El permiso ${auth.id} (${auth.scope}) llegó sin conceder: el historial de origen tiene un hueco posterior y pudo retirarse en él. Confírmalo si sigue valiendo.`);
					copyAuthorization(auth, { revokedAt: new Date().toISOString(), temporary: false, expired: true });
					continue;
				}
				copyAuthorization(auth);
			}
			for (const item of constraintItemsOf(source)) {
				if (item.state !== "revoked") continue;
				const written = api.appendEvent(newId, "constraint_revoked", { text: item.text });
				if (!written.ok && !written.logged && !written.skipped) copied.push(`restricción revocada ${item.id}`);
			}
			// From the whole log: a later write that the checkpoint no longer lists is what keeps an uncertain one from being
			// taken as done by the content of its file. For the same reason, what ended after an uncertain one began goes after it.
			const isUncertain = (op: TaskOperation): boolean => op.state === "started" || op.state === "unknown" || op.state === "pending_approval";
			const entries = [...operationsOf(source, inspected.log.events).values()].sort((a, b) => a.last - b.last);
			const firstUncertain = Math.min(...entries.filter(({ op }) => isUncertain(op)).map(({ first }) => first), Infinity);
			const stage = (entry: { readonly op: TaskOperation; readonly last: number }): number => (isUncertain(entry.op) ? 1 : entry.last < firstUncertain ? 0 : 2);
			for (const { op } of entries.sort((a, b) => stage(a) - stage(b) || a.last - b.last)) {
				const uncertain = isUncertain(op);
				// A finished reading changes nothing and is not repeated by anyone: it stays in the task of origin.
				if (!uncertain && op.kind === "read" && !op.effect && !op.note && !op.files?.length && !source.operations.some((one) => one.id === op.id)) continue;
				let copy: TaskOperation;
				if (uncertain) {
					const { outcome: _outcome, ...rest } = op;
					copy = {
						...rest,
						state: "unknown",
						updatedAt: new Date().toISOString(),
						note: [op.note, `Continuación de ${taskId}: operación incierta; no se repite sola.`].filter(Boolean).join(" · "),
					};
				} else copy = { ...op };
				const written = api.appendEvent(newId, "op_update", { op: copy });
				if (!written.ok && !written.logged && !written.skipped) copied.push(`operación ${op.id}`);
			}
			if (copied.length > 0) warnings.push(`No pude copiar a la tarea nueva: ${[...new Set(copied)].join(", ")}.`);
			const updated = readStoreFile(newId).tasks.find((t) => t.id === newId) ?? created.task;
			return { task: updated, write: created.write, warnings };
		},
	};
	return api;
}
