/**
 * PODA terminal — THE single authoritative verification decision module (#872).
 *
 * Pure: performs ZERO disk, process, or network I/O.
 * Every view (/resultados, /aprendizaje, task-view, recovery packet, idu_do list/check,
 * audit completion, task reconciliation) MUST obtain its verification verdict from `decideVerification`.
 *
 * Precedence (strict):
 *   1. fallido       (run not finished, active test failure, unresolved defects, user correction)
 *   2. bloqueado     (inventory block, invalid/missing baseline, open/unreadable writers, incomplete history)
 *   3. sin cambios   (nothing changed in scope)
 *   4. insuficiente  (no valid complete evidence covering the changes)
 *   5. regla anterior(legacy records without fileEvidence that met the old rule -> "(regla anterior)")
 *   6. cobertura     (same-treeDigest audit union or valid passing tests cover all changed files)
 *   7. vigencia      (current complete snapshot matches treeDigest -> verified; drift -> stale; unreadable/pending -> unverified_now)
 */
import type { PodaRunOutcome } from "./delegations.js";
import { fileKey } from "./file-key.js";

const VERIFICATION_VERDICT_SYMBOL: unique symbol = Symbol("poda.verification.verdict");

export type VerificationState =
	| "failed"
	| "blocked"
	| "unchanged"
	| "insufficient"
	| "legacy"
	| "stale"
	| "unverified_now"
	| "verified";

export type VerificationProvedBy = "audit" | "tests" | null;

export type VerificationReasonCode =
	// 1. Failed
	| "run_not_started"
	| "run_incomplete"
	| "run_failed"
	| "run_stopped"
	| "run_unknown_outcome"
	| "audit_defects"
	| "user_corrected"
	| "test_failed"
	// 2. Blocked
	| "inventory_incomplete"
	| "cloud_dehydrated"
	| "submodule_incomplete"
	| "sensitive_changed"
	| "git_protected_changed"
	| "nested_repo_changed"
	| "ignore_rules_changed"
	| "unconfirmed_stop"
	| "files_uncertain"
	| "missing_baseline"
	| "baseline_after_first_write"
	| "open_writers"
	| "open_writers_during_snapshot"
	| "open_writers_unreadable"
	| "history_incomplete"
	// 3. Unchanged
	| "no_changes"
	// 4. Insufficient
	| "no_evidence"
	| "partial_coverage"
	| "audit_incomplete_evidence"
	| "audit_unproved_hash"
	| "audit_tree_changed_during"
	| "audit_writers_during"
	| "test_incomplete_evidence"
	| "test_unproved_hash"
	| "test_tree_changed_during"
	| "test_writers_during"
	// 5. Legacy
	| "legacy_rule"
	// 6 & 7. Stale
	| "audit_tree_digest_mismatch"
	| "tree_drifted"
	| "paths_drifted"
	| "file_hash_drifted"
	| "later_change_recorded"
	// 7. Unverified now (B15: unreadable != stale; pending != verified)
	| "current_snapshot_pending"
	| "current_snapshot_unreadable"
	| "other_project_not_observed"
	// 7. Verified
	| "verified_by_audit"
	| "verified_by_tests";

export interface VerificationScope {
	readonly kind: "code" | "code_excluding_generated" | "none";
	readonly generatedChanged: readonly string[];
	readonly operative: readonly string[];
	readonly operativeChanged: readonly string[];
	readonly unattributedChanges: number;
	readonly sensitiveCheckedByMetadata: number;
	readonly note?: string;
}

export interface VerificationCoverageSummary {
	readonly covered: number;
	readonly total: number;
	readonly partial: boolean;
	readonly current: boolean;
	readonly groups?: number;
}

export interface VerificationVerdict {
	readonly [VERIFICATION_VERDICT_SYMBOL]: true;
	readonly state: VerificationState;
	readonly provedBy: VerificationProvedBy;
	readonly reasons: readonly VerificationReasonCode[];
	readonly uncovered: readonly string[];
	readonly staleFiles: readonly string[];
	readonly scope: VerificationScope;
	readonly label: string;
	readonly covered: readonly string[];
	readonly totalFiles: number;
	readonly defects: number;
	readonly legacy: boolean;
	readonly legacyProvedBy?: "audit" | "tests";
	readonly blockingWriters: readonly string[];
	readonly usedAudits: readonly string[];
	readonly testSummary: VerificationCoverageSummary | null;
	readonly auditSummary: (VerificationCoverageSummary & { readonly groups: number }) | null;
}

const ISSUED_VERDICTS = new WeakSet<object>();

export function isVerificationVerdict(value: unknown): value is VerificationVerdict {
	return (
		typeof value === "object" &&
		value !== null &&
		ISSUED_VERDICTS.has(value) &&
		(value as Record<PropertyKey, unknown>)[VERIFICATION_VERDICT_SYMBOL] === true
	);
}

export interface VerificationBaselineInput {
	readonly present: boolean;
	readonly treeDigest?: string;
	/** Sequence number of the baseline event, must be <= firstWriteSeq (B2). */
	readonly seq?: number;
	/** Timestamp of the baseline, must be <= firstWriteAtMs (B2). */
	readonly takenAtMs?: number;
	/** Sequence number of the first write operation in the task (including /manos edit/undo) (B2). */
	readonly firstWriteSeq?: number;
	/** Timestamp of the first write operation in the task (B2). */
	readonly firstWriteAtMs?: number;
	/** Baseline code file hashes (path -> sha256) to identify brand-new/changed files on tree drift. */
	readonly codeHashes?: Readonly<Record<string, string>>;
}

export interface VerificationInventoryBlockInput {
	readonly incomplete?: boolean;
	readonly captureReasons?: readonly string[];
	readonly reasonDetails?: readonly string[];
	readonly sensitiveChanged?: number;
	readonly gitProtectedChanged?: readonly string[];
	readonly nestedReposChanged?: readonly string[];
	readonly ignoreRulesChanged?: boolean;
	readonly unconfirmedStop?: boolean;
	readonly filesUncertain?: boolean;
	readonly historyIncomplete?: boolean;
	readonly generatedChanged?: readonly string[];
	readonly operative?: readonly string[];
	readonly operativeChanged?: readonly string[];
	readonly unattributedCount?: number;
	readonly sensitiveCheckedByMetadata?: number;
	readonly exclusive?: boolean;
}

export interface VerificationAuditInput {
	readonly runId: string;
	readonly atMs: number;
	readonly clean: boolean;
	readonly conclusive: boolean;
	readonly coverage: "full" | "partial" | "none";
	readonly files: readonly string[];
	readonly hashes?: Readonly<Record<string, string>>;
	readonly treeDigest?: string;
	readonly pathsDigest?: string;
	/** True only when the audit run itself had complete clean fileEvidence + treeDigest (B6). */
	readonly ownEvidenceComplete?: boolean;
	/** False if the tree changed between audit before and after snapshots (B6). */
	readonly treeUnchangedDuring?: boolean;
	/** False if any writer was open during the audit (B6). */
	readonly noWritersDuring?: boolean;
	/** Files invalidated by a later defect audit on the same hash. */
	readonly doubtedFiles?: readonly string[];
	readonly legacy?: boolean;
	readonly project?: string;
}

export interface VerificationTestInput {
	readonly name: string;
	readonly atMs: number;
	readonly ok: boolean;
	/** Empty means the whole project's test command. */
	readonly scope: readonly string[];
	readonly revision?: Readonly<Record<string, string>>;
	readonly treeDigest?: string;
	readonly pathsDigest?: string;
	/** True only when the test run had complete before & after snapshots with zero drift (B6). */
	readonly ownEvidenceComplete?: boolean;
	readonly treeUnchangedDuring?: boolean;
	readonly noWritersDuring?: boolean;
	readonly legacy?: boolean;
	readonly project?: string;
}

export interface VerificationObservationInput {
	/**
	 * - "complete": full async snapshot succeeded with `treeDigest` & `currentHashes`
	 * - "quick": bounded sync pre-check (can detect drift/stale, NEVER grants verified)
	 * - "unreadable": async snapshot failed or hit caps (B15: never stale, never verified)
	 * - "none": no disk observation supplied
	 */
	readonly kind: "complete" | "quick" | "unreadable" | "none";
	readonly project?: string;
	readonly treeDigest?: string;
	readonly pathsDigest?: string;
	readonly currentHashes?: Readonly<Record<string, string>>;
	/** All class (a) code hashes from a complete snapshot, used to report exact stale files on tree drift. */
	readonly currentCodeHashes?: Readonly<Record<string, string>>;
	/** Writers open BEFORE the snapshot (B8/B9). */
	readonly openWritersBefore?: readonly string[];
	/** Writers open AFTER the snapshot (B8/B9). */
	readonly openWritersAfter?: readonly string[];
	/** Writers that opened and closed WITHIN the snapshot interval (B9). */
	readonly writersOpenedDuring?: readonly string[];
	/** True when open writers across the project could not be read reliably (B9). */
	readonly openWritersUnknown?: boolean;
	readonly openWritersDetail?: string;
	/** Inventory blocks detected in the current snapshot against baseline (B10). */
	readonly currentSensitiveChanged?: number;
	readonly currentGitProtectedChanged?: readonly string[];
	readonly currentNestedReposChanged?: readonly string[];
	readonly currentIgnoreRulesChanged?: boolean;
	readonly currentGeneratedChanged?: readonly string[];
	readonly currentOperative?: readonly string[];
	readonly currentOperativeChanged?: readonly string[];
	readonly currentSensitiveCheckedByMetadata?: number;
	/** Capture reasons & details when `kind === "unreadable"` (e.g. `cloud_dehydrated`, `submodule_incomplete`). */
	readonly unreadableReasons?: readonly string[];
	readonly unreadableDetails?: readonly string[];
}

export interface VerificationInput {
	readonly subject: {
		readonly kind: "run" | "task";
		readonly id: string;
		readonly project?: string;
		readonly outcome?: PodaRunOutcome;
		readonly atMs?: number;
		readonly legacy?: boolean;
		readonly wrote?: boolean;
		/** For tasks: true when edits after the last problem fixed it (latest change > last problem). */
		readonly fixedAfterProblems?: boolean;
	};
	readonly baseline?: VerificationBaselineInput;
	readonly changes: {
		readonly files: readonly string[];
		readonly known: boolean;
		readonly leftHashes?: Readonly<Record<string, string>>;
		readonly laterChanges?: readonly { readonly file: string; readonly atMs: number }[];
		/** True ONLY for direct edits without stored fileHashes when evaluated by a subsequent test (never agent runs without fileHashes). */
		readonly allowUnrecordedLeftForTests?: boolean;
		/** True ONLY for task-log audits where the task event log keeps op filenames without per-op fileHashes. */
		readonly allowUnrecordedLeftForAudits?: boolean;
	};
	readonly inventory?: VerificationInventoryBlockInput;
	readonly audits: readonly VerificationAuditInput[];
	readonly tests: readonly VerificationTestInput[];
	readonly defects: {
		readonly count: number;
		readonly corrected: boolean;
		readonly lastProblemAtMs?: number;
	};
	readonly observation: VerificationObservationInput;
}

// ---------------------------------------------------------------------------
// Pure shared helpers (zero I/O)
// ---------------------------------------------------------------------------

export const TEST_SCRIPT_RE = /(?:^|[:_.-])tests?(?:$|[:_.-])/i;
export const isTestName = (name: unknown): name is string => typeof name === "string" && TEST_SCRIPT_RE.test(name);
export const UNKNOWN_SCOPE = "\u0000unknown-scope";
export const MAX_TEST_FILES = 100;

export const normVerificationFile = (path: string): string => fileKey(path);

export const isFullRevision = (revision: Readonly<Record<string, string>> | undefined): boolean =>
	Object.keys(revision ?? {}).length >= MAX_TEST_FILES;

export function lookupHash(map: Readonly<Record<string, string>> | undefined, file: string): string | undefined {
	if (!map) return undefined;
	if (Object.prototype.hasOwnProperty.call(map, file)) return map[file];
	const wanted = normVerificationFile(file);
	for (const [path, hash] of Object.entries(map)) {
		if (normVerificationFile(path) === wanted) return hash;
	}
	return undefined;
}

function identifies(hash: string | undefined): boolean {
	return hash !== undefined && hash !== "unknown" && !hash.endsWith(":truncated64m");
}

export function testHashProves(testHash: string | undefined, leftHash: string | undefined): boolean {
	return identifies(testHash) && leftHash === testHash;
}

export function testScopeCovers(scope: readonly string[], file: string): boolean {
	return scope.length === 0 || (!scope.includes(UNKNOWN_SCOPE) && scope.includes(normVerificationFile(file)));
}

export function testScopeIncludes(passScope: readonly string[], failScope: readonly string[]): boolean {
	if (passScope.length === 0) return true;
	if (passScope.includes(UNKNOWN_SCOPE)) return false;
	if (failScope.length === 0 || failScope.includes(UNKNOWN_SCOPE)) return false;
	return failScope.every((file) => passScope.includes(file));
}

export function sawFiles(revision: Readonly<Record<string, string>> | undefined, files: readonly string[]): boolean {
	return files.every((file) => {
		const seen = lookupHash(revision, file);
		return seen === undefined ? isFullRevision(revision) : identifies(seen);
	});
}

export function parseVerificationScope(scope: unknown, script = ""): string[] {
	if (Array.isArray(scope)) return scope.filter((item): item is string => typeof item === "string").map(normVerificationFile).filter(Boolean);
	if (typeof scope !== "string") return [];
	const tokens = scope.trim().split(/\s+/).filter(Boolean);
	const rest = tokens.filter((token, index) => index > 0 || token !== script);
	if (rest.length === 0) return [];
	const files: string[] = [];
	let unknown = false;
	for (const token of rest) {
		const cleaned = token.replace(/[:#]\d+(?:-\d+)?$/, "").replace(/\\/g, "/").replace(/^\.\//, "");
		if (/[./]/.test(cleaned) && /\.\w{1,8}$/.test(cleaned)) files.push(normVerificationFile(cleaned));
		else unknown = true;
	}
	return unknown ? [UNKNOWN_SCOPE] : files;
}

export function revisionCoversFiles(
	revision: Readonly<Record<string, string>> | undefined,
	files: readonly string[],
	opts?: { readonly left?: Readonly<Record<string, string>>; readonly current?: Readonly<Record<string, string>> },
): boolean {
	return files.every((file) => {
		const passHash = lookupHash(revision, file);
		if (!identifies(passHash)) return false;
		if (opts?.left !== undefined && !testHashProves(passHash, lookupHash(opts.left, file))) return false;
		const now = opts?.current ? lookupHash(opts.current, file) : undefined;
		return now === undefined || passHash === now;
	});
}

const OUTCOME_WORD: Readonly<Record<PodaRunOutcome, string>> = {
	finished: "terminado",
	incomplete: "a medias",
	failed: "falló",
	stopped: "detenido",
	not_started: "no arrancó",
	unknown: "sin saberse",
};

const OUTCOME_REASON: Readonly<Record<Exclude<PodaRunOutcome, "finished">, VerificationReasonCode>> = {
	not_started: "run_not_started",
	incomplete: "run_incomplete",
	failed: "run_failed",
	stopped: "run_stopped",
	unknown: "run_unknown_outcome",
};

function dedup<T>(items: readonly T[]): readonly T[] {
	return Object.freeze([...new Set(items)]);
}

function namedShort(files: readonly string[], max = 4): string {
	return files.length <= max ? files.join(", ") : `${files.slice(0, max).join(", ")} (+${files.length - max})`;
}

function extractCaptureSpecialReasons(
	reasons: readonly string[] | undefined,
	details: readonly string[] | undefined,
): VerificationReasonCode[] {
	const out: VerificationReasonCode[] = [];
	const rSet = new Set(reasons ?? []);
	const joined = (details ?? []).join(" ").toLowerCase();
	if (rSet.has("cloud_dehydrated") || joined.includes("nube") || joined.includes("onedrive")) {
		out.push("cloud_dehydrated");
	}
	if (rSet.has("submodule_incomplete") || joined.includes("submódulo truncado") || joined.includes("submodulo truncado")) {
		out.push("submodule_incomplete");
	}
	return out;
}

function buildScope(params: {
	readonly active: boolean;
	readonly generatedChanged: readonly string[];
	readonly operative: readonly string[];
	readonly operativeChanged: readonly string[];
	readonly unattributedChanges: number;
	readonly sensitiveCheckedByMetadata: number;
}): VerificationScope {
	const generatedChanged = dedup(params.generatedChanged);
	const operativeChanged = Object.freeze([...new Set(params.operativeChanged)].sort());
	const operative = Object.freeze([...new Set([...params.operative, ...operativeChanged])].sort());
	const parts: string[] = [];
	if (params.active) {
		if (generatedChanged.length > 0) {
			parts.push(`verificado el código; fuera quedó ${generatedChanged.join(", ")} (cambió)`);
		}
		if (params.unattributedChanges > 0) {
			parts.push(
				params.unattributedChanges === 1
					? "incluye 1 cambio del que no consta autor"
					: `incluye ${params.unattributedChanges} cambios de los que no consta autor`,
			);
		}
		if (params.sensitiveCheckedByMetadata > 0) {
			parts.push("sensibles comprobados solo por metadatos");
		}
	}
	if (operativeChanged.length > 0) {
		const unchangedOp = operative.filter((p) => !operativeChanged.includes(p));
		const opDetail = unchangedOp.length > 0
			? `${operativeChanged.join(", ")} (cambió), ${unchangedOp.join(", ")}`
			: `${operativeChanged.join(", ")} (cambió)`;
		parts.push(`operativo fuera del código: ${opDetail}`);
	} else if (operative.length > 0) {
		parts.push(`operativo fuera del código: ${operative.join(", ")}`);
	}
	return Object.freeze({
		kind: !params.active ? "none" : generatedChanged.length > 0 ? "code_excluding_generated" : "code",
		generatedChanged,
		operative,
		operativeChanged,
		unattributedChanges: params.unattributedChanges,
		sensitiveCheckedByMetadata: params.sensitiveCheckedByMetadata,
		...(parts.length > 0 ? { note: parts.join(" · ") } : {}),
	});
}

function makeVerdict(fields: Omit<VerificationVerdict, typeof VERIFICATION_VERDICT_SYMBOL>): VerificationVerdict {
	const obj = {
		...fields,
		reasons: dedup(fields.reasons),
		uncovered: dedup(fields.uncovered),
		staleFiles: dedup(fields.staleFiles),
		covered: dedup(fields.covered),
		blockingWriters: dedup(fields.blockingWriters),
		usedAudits: dedup(fields.usedAudits),
	};
	Object.defineProperty(obj, VERIFICATION_VERDICT_SYMBOL, {
		value: true,
		enumerable: false,
		configurable: false,
		writable: false,
	});
	const frozen = Object.freeze(obj) as VerificationVerdict;
	ISSUED_VERDICTS.add(frozen);
	return frozen;
}

// ---------------------------------------------------------------------------
// Core authoritative decision
// ---------------------------------------------------------------------------

/**
 * Computes the single authoritative verification verdict for a run or task.
 * Strict precedence:
 *   fallido -> bloqueado -> sin cambios -> insuficiente -> regla anterior -> cobertura -> vigencia
 */
export function decideVerification(input: VerificationInput): VerificationVerdict {
	const { subject, baseline, changes, inventory, audits, tests, defects, observation } = input;
	const sameProject = (proj: string | undefined): boolean => !subject.project || !proj || subject.project === proj;
	const observationApplies = !observation.project || !subject.project || observation.project === subject.project;

	// Normalize changed file list preserving display names (unique by fileKey).
	const displayByKey = new Map<string, string>();
	for (const f of changes.files) {
		const k = normVerificationFile(f);
		if (k && !displayByKey.has(k)) displayByKey.set(k, f.replace(/\\/g, "/").replace(/^\.\//, ""));
	}
	const changedKeys = [...displayByKey.keys()];
	const displayOf = (key: string): string => displayByKey.get(key) ?? key;
	const totalFiles = changedKeys.length;
	const subjectAtMs = subject.atMs ?? Number.NEGATIVE_INFINITY;
	const isLegacy = subject.legacy === true;

	const generatedChanged = [
		...(inventory?.generatedChanged ?? []),
		...(observationApplies ? (observation.currentGeneratedChanged ?? []) : []),
	];
	const operative = [
		...(inventory?.operative ?? []),
		...(observationApplies ? (observation.currentOperative ?? []) : []),
	];
	const operativeChanged = [
		...(inventory?.operativeChanged ?? []),
		...(observationApplies ? (observation.currentOperativeChanged ?? []) : []),
	];
	const unattributedChanges = inventory?.unattributedCount ?? 0;
	const sensitiveCheckedByMetadata = Math.max(
		inventory?.sensitiveCheckedByMetadata ?? 0,
		observationApplies ? (observation.currentSensitiveCheckedByMetadata ?? 0) : 0,
	);
	const emptyScope = buildScope({ active: false, generatedChanged, operative, operativeChanged, unattributedChanges, sensitiveCheckedByMetadata });
	const unreadableCaptureReasons = observationApplies
		? extractCaptureSpecialReasons(observation.unreadableReasons, observation.unreadableDetails)
		: [];

	const nowHashes = observationApplies ? observation.currentHashes : undefined;
	const nowCodeHashes = observationApplies ? observation.currentCodeHashes : undefined;

	const hasLaterChange = (fileKeyStr: string, sinceMs: number): boolean => {
		if (!changes.laterChanges?.length) return false;
		return changes.laterChanges.some((lc) => normVerificationFile(lc.file) === fileKeyStr && lc.atMs > sinceMs);
	};

	const wasRead = (h: string | undefined): boolean => h !== undefined && h !== "missing" && h !== "unknown";
	const provesAuditFile = (seenHash: string | undefined, fileKeyStr: string): boolean => {
		const left = lookupHash(changes.leftHashes, fileKeyStr);
		if (left === undefined) {
			return subject.kind === "task" && changes.allowUnrecordedLeftForAudits === true ? wasRead(seenHash) : false;
		}
		return testHashProves(seenHash, left);
	};
	const provesTestFile = (seenHash: string | undefined, fileKeyStr: string): boolean => {
		const left = lookupHash(changes.leftHashes, fileKeyStr);
		if (left === undefined) {
			return subject.kind === "task" && changes.allowUnrecordedLeftForTests === true ? wasRead(seenHash) : false;
		}
		return testHashProves(seenHash, left);
	};

	// -----------------------------------------------------------------------
	// Evaluate active test failures first (needed for step 1 "fallido")
	// -----------------------------------------------------------------------
	const relevantTests = tests
		.filter((t) => sameProject(t.project) && t.atMs >= subjectAtMs && isTestName(t.name))
		.sort((a, b) => a.atMs - b.atMs);

	const activeFailures: VerificationTestInput[] = [];
	const failureInForce = (test: VerificationTestInput): boolean => {
		if (!Number.isFinite(test.atMs)) return false;
		const scope = test.scope.map(normVerificationFile).filter(Boolean);
		const targetKeys =
			scope.length === 0 || scope.includes(UNKNOWN_SCOPE)
				? changedKeys
				: changedKeys.filter((k) => scope.includes(k));
		for (const k of targetKeys) {
			const th = lookupHash(test.revision, k);
			if (th === undefined || th === "unknown") continue;
			const now = lookupHash(nowHashes, k);
			if (now !== undefined && now !== "unknown") {
				if (th !== now) return false;
				continue;
			}
			const left = lookupHash(changes.leftHashes, k);
			if (left !== undefined && left !== "unknown" && th !== left) return false;
		}
		return true;
	};

	const passClearsFailure = (pass: VerificationTestInput, fail: VerificationTestInput): boolean => {
		if (fail.name !== pass.name) return false;
		const passScope = pass.scope.map(normVerificationFile).filter(Boolean);
		const failScopeRaw = fail.scope.map(normVerificationFile).filter(Boolean);
		if (!testScopeIncludes(passScope, failScopeRaw)) return false;
		const readOpts = { left: changes.leftHashes, current: nowHashes };
		const failScope = failScopeRaw.includes(UNKNOWN_SCOPE) ? [] : failScopeRaw;
		if (failScope.length > 0) {
			return (
				revisionCoversFiles(pass.revision, failScope, readOpts) ||
				(passScope.length === 0 &&
					isFullRevision(pass.revision) &&
					sawFiles(pass.revision, failScope) &&
					revisionCoversFiles(pass.revision, failScope.filter((k) => changedKeys.includes(k)), readOpts))
			);
		}
		return (
			revisionCoversFiles(pass.revision, changedKeys, readOpts) &&
			sawFiles(pass.revision, Object.keys(fail.revision ?? {}))
		);
	};

	const passEffectiveForClear = (pass: VerificationTestInput): boolean => {
		const scope = pass.scope.map(normVerificationFile).filter(Boolean);
		const covered = scope.length > 0 ? changedKeys.filter((k) => scope.includes(k)) : changedKeys;
		if (covered.length > 0) {
			return covered.every((k) => {
				const seen = lookupHash(pass.revision, k);
				const left = lookupHash(changes.leftHashes, k);
				return seen !== undefined && (left === undefined ? wasRead(seen) : testHashProves(seen, left));
			});
		}
		if (scope.length > 0) {
			return scope.every((k) => {
				const h = lookupHash(pass.revision, k);
				return h !== undefined && h !== "missing";
			});
		}
		return changedKeys.length === 0;
	};

	for (const t of relevantTests) {
		if (!t.ok) {
			if (failureInForce(t)) activeFailures.push(t);
			continue;
		}
		if (passEffectiveForClear(t)) {
			for (let i = activeFailures.length - 1; i >= 0; i--) {
				if (passClearsFailure(t, activeFailures[i]!)) activeFailures.splice(i, 1);
			}
		}
	}

	// -----------------------------------------------------------------------
	// STEP 1: FALLIDO (highest precedence)
	// -----------------------------------------------------------------------
	if (subject.kind === "run" && subject.outcome && subject.outcome !== "finished") {
		const reason = OUTCOME_REASON[subject.outcome];
		return makeVerdict({
			state: "failed",
			provedBy: null,
			reasons: [reason],
			uncovered: changedKeys.map(displayOf),
			staleFiles: [],
			scope: emptyScope,
			label: OUTCOME_WORD[subject.outcome],
			covered: [],
			totalFiles,
			defects: defects.count,
			legacy: false,
			blockingWriters: [],
			usedAudits: [],
			testSummary: null,
			auditSummary: null,
		});
	}

	const failReasons: VerificationReasonCode[] = [];
	if (defects.corrected) failReasons.push("user_corrected");
	if (activeFailures.length > 0) failReasons.push("test_failed");

	// For tasks: if problems happened strictly BEFORE a later fix (`fixedAfterProblems === true`),
	// defects stay blocking UNLESS a later audit/test (after `lastProblemAtMs`) actually proves the fixed state.
	// For runs: defects on that run are permanent and NEVER erased.
	const defectsPendingFixProof =
		defects.count > 0 && subject.kind === "task" && subject.fixedAfterProblems === true;
	const defectsAreUnresolved = defects.count > 0 && !defectsPendingFixProof;
	if (defectsAreUnresolved) failReasons.push("audit_defects");

	const makeDefectFailedVerdict = (): VerificationVerdict =>
		makeVerdict({
			state: "failed",
			provedBy: null,
			reasons: ["audit_defects"],
			uncovered: changedKeys.map(displayOf),
			staleFiles: [],
			scope: emptyScope,
			label: `auditado con ${defects.count} ${defects.count === 1 ? "problema" : "problemas"}`,
			covered: [],
			totalFiles,
			defects: defects.count,
			legacy: false,
			blockingWriters: [],
			usedAudits: [],
			testSummary: null,
			auditSummary: null,
		});

	if (failReasons.length > 0) {
		const label = defects.corrected
			? "corregido por el usuario"
			: activeFailures.length > 0
				? "terminado (prueba fallida)"
				: `auditado con ${defects.count} ${defects.count === 1 ? "problema" : "problemas"}`;
		return makeVerdict({
			state: "failed",
			provedBy: null,
			reasons: failReasons,
			uncovered: changedKeys.map(displayOf),
			staleFiles: [],
			scope: emptyScope,
			label,
			covered: [],
			totalFiles,
			defects: defects.count,
			legacy: false,
			blockingWriters: [],
			usedAudits: [],
			testSummary: null,
			auditSummary: null,
		});
	}

	// -----------------------------------------------------------------------
	// STEP 2: BLOQUEADO
	// -----------------------------------------------------------------------
	const blockReasons: VerificationReasonCode[] = [];
	const blockingWriters: string[] = [];

	if (observationApplies) {
		if (observation.openWritersUnknown) blockReasons.push("open_writers_unreadable");
		const beforeW = observation.openWritersBefore ?? [];
		const afterW = observation.openWritersAfter ?? [];
		const duringW = observation.writersOpenedDuring ?? [];
		if (beforeW.length > 0 || afterW.length > 0) {
			blockReasons.push("open_writers");
			blockingWriters.push(...beforeW, ...afterW);
		}
		if (duringW.length > 0) {
			blockReasons.push("open_writers_during_snapshot");
			blockingWriters.push(...duringW);
		}
	}

	const sensChanged = (inventory?.sensitiveChanged ?? 0) + (observationApplies ? (observation.currentSensitiveChanged ?? 0) : 0);
	const gitProtChanged = dedup([
		...(inventory?.gitProtectedChanged ?? []),
		...(observationApplies ? (observation.currentGitProtectedChanged ?? []) : []),
	]);
	const nestedChanged = dedup([
		...(inventory?.nestedReposChanged ?? []),
		...(observationApplies ? (observation.currentNestedReposChanged ?? []) : []),
	]);
	const ignoreChanged = Boolean(inventory?.ignoreRulesChanged || (observationApplies && observation.currentIgnoreRulesChanged));

	if (inventory?.incomplete) {
		blockReasons.push("inventory_incomplete");
		for (const r of extractCaptureSpecialReasons(inventory.captureReasons, inventory.reasonDetails)) {
			blockReasons.push(r);
		}
	}
	if (sensChanged > 0) blockReasons.push("sensitive_changed");
	if (gitProtChanged.length > 0) blockReasons.push("git_protected_changed");
	if (nestedChanged.length > 0) blockReasons.push("nested_repo_changed");
	if (ignoreChanged) blockReasons.push("ignore_rules_changed");
	if (inventory?.unconfirmedStop) blockReasons.push("unconfirmed_stop");
	if (inventory?.filesUncertain) blockReasons.push("files_uncertain");
	if (inventory?.historyIncomplete) blockReasons.push("history_incomplete");

	// B2: Baseline validity for tasks (when not legacy and baseline info is supplied).
	// When `seq` and `firstWriteSeq` are both known, sequence order is authoritative (a `baselineBefore`
	// captured immediately before `port.send`/`beforeEffect` shares `seq === firstWriteSeq`).
	if (baseline !== undefined && !isLegacy && (totalFiles > 0 || subject.wrote === true)) {
		if (!baseline.present) {
			blockReasons.push("missing_baseline");
		} else {
			const hasSeq = baseline.seq !== undefined && baseline.firstWriteSeq !== undefined;
			const seqLate = hasSeq && baseline.seq! > baseline.firstWriteSeq!;
			const timeLate =
				!hasSeq &&
				baseline.takenAtMs !== undefined &&
				baseline.firstWriteAtMs !== undefined &&
				baseline.takenAtMs > baseline.firstWriteAtMs;
			if (seqLate || timeLate) {
				blockReasons.push("baseline_after_first_write");
			}
		}
	}

	if (blockReasons.length > 0) {
		const uniqueWriters = dedup(blockingWriters);
		let label: string;
		if (blockReasons.includes("open_writers_unreadable")) {
			label = `sin verificar (no se pudo comprobar si hay escritores abiertos${observation.openWritersDetail ? `: ${observation.openWritersDetail}` : ""})`;
		} else if (blockReasons.includes("open_writers") || blockReasons.includes("open_writers_during_snapshot")) {
			label = uniqueWriters.length > 0
				? `sin verificar (hay un escritor abierto: ${uniqueWriters.join(", ")})`
				: "sin verificar (hay un escritor abierto en el proyecto)";
		} else if (sensChanged > 0) {
			label = `sin evidencia (cambió un archivo sensible (${sensChanged}))`;
		} else if (gitProtChanged.length > 0) {
			label = `sin evidencia (cambió ${gitProtChanged.join(", ")})`;
		} else if (nestedChanged.length > 0) {
			label = `sin evidencia (cambió repositorio anidado (${nestedChanged.join(", ")}))`;
		} else if (ignoreChanged) {
			label = "sin evidencia (cambiaron las reglas de exclusión)";
		} else if (blockReasons.includes("baseline_after_first_write")) {
			label = "sin evidencia (la base inicial es posterior a la primera escritura)";
		} else if (blockReasons.includes("missing_baseline")) {
			label = "sin evidencia (falta la base inicial anterior a la primera escritura)";
		} else if (blockReasons.includes("files_uncertain")) {
			label = "sin evidencia (archivos inciertos tras cierre sin foto)";
		} else if (blockReasons.includes("unconfirmed_stop")) {
			label = "sin evidencia (parada sin confirmar)";
		} else if (blockReasons.includes("history_incomplete")) {
			label = "sin evidencia (historial incompleto)";
		} else {
			const detail = inventory?.reasonDetails?.slice(0, 2).join("; ") || "sin evidencia";
			label = `sin evidencia (${detail})`;
		}
		return makeVerdict({
			state: "blocked",
			provedBy: null,
			reasons: blockReasons,
			uncovered: changedKeys.map(displayOf),
			staleFiles: [],
			scope: emptyScope,
			label,
			covered: [],
			totalFiles,
			defects: defects.count,
			legacy: false,
			blockingWriters: uniqueWriters,
			usedAudits: [],
			testSummary: null,
			auditSummary: null,
		});
	}

	// -----------------------------------------------------------------------
	// STEP 3: SIN CAMBIOS (never when current disk observation is unreadable!)
	// -----------------------------------------------------------------------
	if ((changes.known && totalFiles === 0) || (subject.wrote === false && totalFiles === 0)) {
		if (observationApplies && observation.kind === "unreadable") {
			const detail = observation.unreadableDetails?.slice(0, 2).join("; ");
			return makeVerdict({
				state: "unverified_now",
				provedBy: null,
				reasons: ["current_snapshot_unreadable", ...unreadableCaptureReasons],
				uncovered: [],
				staleFiles: [],
				scope: buildScope({ active: false, generatedChanged, operative, operativeChanged, unattributedChanges, sensitiveCheckedByMetadata }),
				label: detail
					? `no se pudo comprobar ahora (${detail})`
					: "no se pudo comprobar ahora (no se pudo leer el estado actual)",
				covered: [],
				totalFiles: 0,
				defects: 0,
				legacy: false,
				blockingWriters: [],
				usedAudits: [],
				testSummary: null,
				auditSummary: null,
			});
		}
		return makeVerdict({
			state: "unchanged",
			provedBy: null,
			reasons: ["no_changes"],
			uncovered: [],
			staleFiles: [],
			scope: buildScope({ active: false, generatedChanged, operative, operativeChanged, unattributedChanges, sensitiveCheckedByMetadata }),
			label: "sin cambios",
			covered: [],
			totalFiles: 0,
			defects: 0,
			legacy: false,
			blockingWriters: [],
			usedAudits: [],
			testSummary: null,
			auditSummary: null,
		});
	}

	if (!changes.known && totalFiles === 0) {
		return makeVerdict({
			state: "insufficient",
			provedBy: null,
			reasons: ["no_evidence"],
			uncovered: [],
			staleFiles: [],
			scope: emptyScope,
			label: "terminado",
			covered: [],
			totalFiles: 0,
			defects: 0,
			legacy: false,
			blockingWriters: [],
			usedAudits: [],
			testSummary: null,
			auditSummary: null,
		});
	}

	// -----------------------------------------------------------------------
	// Helper: identify WHICH files drifted when treeDigest or hashes differ
	// -----------------------------------------------------------------------
	const computeDriftedFiles = (
		referenceHashes: Readonly<Record<string, string>>,
		sinceMs: number,
	): string[] => {
		const drifted = new Set<string>();
		// 1. Check all changed files against referenceHashes, currentHashes, and laterChanges.
		for (const k of changedKeys) {
			if (hasLaterChange(k, sinceMs)) {
				drifted.add(displayOf(k));
				continue;
			}
			const refHash = lookupHash(referenceHashes, k);
			const nowHash = lookupHash(nowCodeHashes, k) ?? lookupHash(nowHashes, k);
			if (refHash !== undefined && nowHash !== undefined && refHash !== nowHash) {
				drifted.add(displayOf(k));
			}
		}
		// 2. Check all reference hashes against currentCodeHashes / currentHashes.
		for (const [path, refHash] of Object.entries(referenceHashes)) {
			const k = normVerificationFile(path);
			const nowHash = lookupHash(nowCodeHashes, k) ?? lookupHash(nowHashes, k);
			if (nowHash !== undefined && nowHash !== refHash) {
				drifted.add(displayOf(k));
			}
		}
		// 3. Check baseline codeHashes vs currentCodeHashes to catch brand-new or preexisting modified/deleted files!
		if (nowCodeHashes && baseline?.codeHashes) {
			const expectedByKey = new Map<string, string>();
			for (const [p, h] of Object.entries(baseline.codeHashes)) expectedByKey.set(normVerificationFile(p), h);
			for (const [p, h] of Object.entries(referenceHashes)) {
				const k = normVerificationFile(p);
				if (h === "missing") expectedByKey.delete(k);
				else expectedByKey.set(k, h);
			}
			const nowByKey = new Map<string, { readonly raw: string; readonly hash: string }>();
			for (const [p, h] of Object.entries(nowCodeHashes)) {
				nowByKey.set(normVerificationFile(p), { raw: p.replace(/\\/g, "/").replace(/^\.\//, ""), hash: h });
			}
			for (const [k, entry] of nowByKey) {
				const exp = expectedByKey.get(k);
				if (exp === undefined || exp !== entry.hash) drifted.add(entry.raw);
			}
			for (const [k] of expectedByKey) {
				if (!nowByKey.has(k)) drifted.add(displayOf(k));
			}
		}
		return [...drifted].sort();
	};

	// -----------------------------------------------------------------------
	// STEP 4/5/6/7: Evaluate AUDITS and TESTS
	// -----------------------------------------------------------------------
	const validCleanAudits = audits
		.filter((a) => a.clean && a.conclusive && a.coverage === "full" && sameProject(a.project) && a.atMs >= subjectAtMs)
		.sort((a, b) => a.atMs - b.atMs);

	const auditRejectReasons: VerificationReasonCode[] = [];

	// --- LEGACY PATH (B19: old records without fileEvidence) ---
	if (isLegacy) {
		const legacyAuditCovered = new Map<string, { readonly hash: string; readonly atMs: number; readonly runId: string }>();
		const legacyAuditUsed = new Set<string>();
		let legacyAuditGroups = 0;
		const legacyAuditStale = new Set<string>();

		for (const audit of validCleanAudits) {
			const doubted = new Set((audit.doubtedFiles ?? []).map(normVerificationFile));
			const received = new Set(audit.files.map(normVerificationFile));
			let contributed = false;
			for (const k of changedKeys) {
				if (!received.has(k) || doubted.has(k)) continue;
				const seen = lookupHash(audit.hashes, k);
				const left = lookupHash(changes.leftHashes, k);
				if (left !== undefined && seen !== undefined && left !== seen) {
					// Audit read different content than the run left -> stale/expired for this run.
					legacyAuditStale.add(displayOf(k));
					legacyAuditCovered.delete(k);
					contributed = true;
					continue;
				}
				if (!provesAuditFile(seen, k)) continue;
				contributed = true;
				const now = lookupHash(nowHashes, k);
				const drifted = (now !== undefined && now !== seen) || hasLaterChange(k, audit.atMs);
				if (drifted) {
					legacyAuditStale.add(displayOf(k));
					legacyAuditCovered.delete(k);
				} else {
					legacyAuditStale.delete(displayOf(k));
					legacyAuditCovered.set(k, { hash: seen!, atMs: audit.atMs, runId: audit.runId });
				}
			}
			if (contributed) {
				legacyAuditGroups += 1;
				legacyAuditUsed.add(audit.runId);
			}
		}

		// Legacy tests
		const legacyTestCovered = new Set<string>();
		const legacyTestStale = new Set<string>();
		let legacyTestUsed = false;
		for (const test of relevantTests) {
			if (!test.ok) continue;
			const scope = test.scope.map(normVerificationFile).filter(Boolean);
			if (scope.includes(UNKNOWN_SCOPE)) continue;
			const covered = scope.length > 0 ? changedKeys.filter((k) => scope.includes(k)) : changedKeys;
			if (covered.length === 0) continue;
			if (covered.some((k) => lookupHash(test.revision, k) === undefined)) continue;
			legacyTestUsed = true;
			let allOk = true;
			for (const k of covered) {
				const seen = lookupHash(test.revision, k);
				const now = lookupHash(nowHashes, k);
				if (!provesTestFile(seen, k) || (now !== undefined && now !== seen) || hasLaterChange(k, test.atMs)) {
					allOk = false;
					legacyTestStale.add(displayOf(k));
					legacyTestCovered.delete(k);
				}
			}
			if (allOk) {
				for (const k of covered) {
					legacyTestStale.delete(displayOf(k));
					legacyTestCovered.add(k);
				}
			}
		}

		const fullLegacyAudit = legacyAuditGroups > 0 && changedKeys.every((k) => legacyAuditCovered.has(k));
		const fullLegacyTests = legacyTestUsed && changedKeys.every((k) => legacyTestCovered.has(k));
		const allCoveredKeys = new Set([...legacyAuditCovered.keys(), ...legacyTestCovered]);
		const uncovered = changedKeys.filter((k) => !allCoveredKeys.has(k)).map(displayOf);
		const staleFiles = [...new Set([...legacyAuditStale, ...legacyTestStale])].sort();

		const auditSummary =
			legacyAuditGroups > 0
				? {
						covered: legacyAuditCovered.size,
						total: totalFiles,
						partial: legacyAuditCovered.size < totalFiles,
						current: legacyAuditStale.size === 0,
						groups: legacyAuditGroups,
					}
				: null;
		const testSummary = legacyTestUsed
			? {
					covered: legacyTestCovered.size,
					total: totalFiles,
					partial: legacyTestCovered.size < totalFiles,
					current: legacyTestStale.size === 0,
				}
			: null;

		if (fullLegacyAudit || fullLegacyTests) {
			const by: "audit" | "tests" = fullLegacyAudit ? "audit" : "tests";
			return makeVerdict({
				state: "legacy",
				provedBy: by,
				reasons: ["legacy_rule"],
				uncovered: [],
				staleFiles: [],
				scope: emptyScope,
				label: by === "audit" ? "verificado (auditado) (regla anterior)" : "verificado (probado) (regla anterior)",
				covered: changedKeys.map(displayOf),
				totalFiles,
				defects: 0,
				legacy: true,
				legacyProvedBy: by,
				blockingWriters: [],
				usedAudits: [...legacyAuditUsed],
				testSummary,
				auditSummary,
			});
		}

		if (defectsPendingFixProof) return makeDefectFailedVerdict();

		if (staleFiles.length > 0) {
			const label = legacyAuditGroups > 0
				? `auditado (evidencia caducada: ${namedShort(staleFiles)})`
				: `probado (evidencia caducada: ${namedShort(staleFiles)})`;
			return makeVerdict({
				state: "stale",
				provedBy: null,
				reasons: ["file_hash_drifted"],
				uncovered,
				staleFiles,
				scope: emptyScope,
				label,
				covered: [...allCoveredKeys].map(displayOf),
				totalFiles,
				defects: 0,
				legacy: false,
				blockingWriters: [],
				usedAudits: [...legacyAuditUsed],
				testSummary,
				auditSummary,
			});
		}

		const partialReasons: VerificationReasonCode[] = allCoveredKeys.size > 0 ? ["partial_coverage"] : ["no_evidence"];
		const label =
			legacyTestUsed && legacyTestCovered.size > 0 && legacyTestCovered.size < totalFiles
				? `probado (parcial, ${legacyTestCovered.size} de ${totalFiles})`
				: legacyAuditGroups > 0 && legacyAuditCovered.size > 0 && legacyAuditCovered.size < totalFiles
					? `terminado (auditoría parcial, ${legacyAuditCovered.size} de ${totalFiles}${uncovered.length ? `; falta ${namedShort(uncovered, 3)}` : ""})`
					: "terminado";
		return makeVerdict({
			state: "insufficient",
			provedBy: null,
			reasons: partialReasons,
			uncovered,
			staleFiles: [],
			scope: emptyScope,
			label,
			covered: [...allCoveredKeys].map(displayOf),
			totalFiles,
			defects: 0,
			legacy: false,
			blockingWriters: [],
			usedAudits: [...legacyAuditUsed],
			testSummary,
			auditSummary,
		});
	}

	// --- STRICT NEW-RULE PATH (B1, B6, B15) ---

	// 1) Audits: filter by B6 (complete own evidence + treeDigest + unchanged during + no writers during)
	interface AuditGroup {
		readonly treeDigest: string;
		readonly pathsDigest?: string;
		readonly coveredKeys: Set<string>;
		readonly hashes: Record<string, string>;
		readonly runIds: Set<string>;
		maxAtMs: number;
		groups: number;
	}

	const groupsByDigest = new Map<string, AuditGroup>();
	const anyAuditCoveredKeys = new Set<string>();
	let totalValidAuditGroups = 0;

	for (const audit of validCleanAudits) {
		// B6 checks:
		let b6Failed = false;
		if (audit.treeUnchangedDuring === false) {
			auditRejectReasons.push("audit_tree_changed_during");
			b6Failed = true;
		}
		if (audit.noWritersDuring === false) {
			auditRejectReasons.push("audit_writers_during");
			b6Failed = true;
		}
		if (audit.ownEvidenceComplete !== true || typeof audit.treeDigest !== "string" || audit.treeDigest.length === 0) {
			auditRejectReasons.push("audit_incomplete_evidence");
			b6Failed = true;
		}
		if (b6Failed) continue;

		const digest = audit.treeDigest!;
		const doubted = new Set((audit.doubtedFiles ?? []).map(normVerificationFile));
		const received = new Set(audit.files.map(normVerificationFile));
		let contributed = false;

		let group = groupsByDigest.get(digest);
		for (const k of changedKeys) {
			if (!received.has(k) || doubted.has(k)) continue;
			const seen = lookupHash(audit.hashes, k);
			if (!provesAuditFile(seen, k)) {
				auditRejectReasons.push("audit_unproved_hash");
				continue;
			}
			if (!group) {
				group = {
					treeDigest: digest,
					...(audit.pathsDigest ? { pathsDigest: audit.pathsDigest } : {}),
					coveredKeys: new Set<string>(),
					hashes: {},
					runIds: new Set<string>(),
					maxAtMs: audit.atMs,
					groups: 0,
				};
				groupsByDigest.set(digest, group);
			}
			group.coveredKeys.add(k);
			group.hashes[displayOf(k)] = seen!;
			anyAuditCoveredKeys.add(k);
			contributed = true;
		}
		if (contributed && group) {
			group.runIds.add(audit.runId);
			group.groups += 1;
			group.maxAtMs = Math.max(group.maxAtMs, audit.atMs);
			totalValidAuditGroups += 1;
		}
	}

	// B1: Only union audits with the EXACT SAME treeDigest.
	const fullAuditGroups = [...groupsByDigest.values()].filter((g) => changedKeys.every((k) => g.coveredKeys.has(k)));
	// Pick matching current treeDigest first, else latest by maxAtMs.
	const bestFullAuditGroup =
		(observationApplies && observation.kind === "complete" && observation.treeDigest
			? fullAuditGroups.find((g) => g.treeDigest === observation.treeDigest)
			: undefined) ??
		fullAuditGroups.sort((a, b) => b.maxAtMs - a.maxAtMs)[0];

	// Detect B1 mismatch: multiple digest groups exist, no single group covers all files, OR an older group's files would be needed.
	const digestMismatch =
		!bestFullAuditGroup &&
		groupsByDigest.size > 1 &&
		changedKeys.every((k) => anyAuditCoveredKeys.has(k));

	// 2) Tests: filter by B6 and group by treeDigest (same B1 principle!).
	interface TestGroup {
		readonly treeDigest: string;
		readonly pathsDigest?: string;
		readonly coveredKeys: Set<string>;
		readonly hashes: Record<string, string>;
		maxAtMs: number;
	}
	const testGroupsByDigest = new Map<string, TestGroup>();
	const testRejectReasons: VerificationReasonCode[] = [];
	const anyTestCoveredKeys = new Set<string>();
	let anyValidTestUsed = false;

	for (const test of relevantTests) {
		if (!test.ok) continue;
		const scope = test.scope.map(normVerificationFile).filter(Boolean);
		if (scope.includes(UNKNOWN_SCOPE)) continue;
		const covered = scope.length > 0 ? changedKeys.filter((k) => scope.includes(k)) : changedKeys;
		if (covered.length === 0) continue;

		let b6Failed = false;
		if (test.treeUnchangedDuring === false) {
			testRejectReasons.push("test_tree_changed_during");
			b6Failed = true;
		}
		if (test.noWritersDuring === false) {
			testRejectReasons.push("test_writers_during");
			b6Failed = true;
		}
		if (test.ownEvidenceComplete !== true || typeof test.treeDigest !== "string" || test.treeDigest.length === 0) {
			testRejectReasons.push("test_incomplete_evidence");
			b6Failed = true;
		}
		if (b6Failed) continue;

		// Every covered file in this test must have a proving revision hash.
		const unproved = covered.some((k) => !provesTestFile(lookupHash(test.revision, k), k));
		if (unproved) {
			testRejectReasons.push("test_unproved_hash");
			continue;
		}

		anyValidTestUsed = true;
		const digest = test.treeDigest!;
		let group = testGroupsByDigest.get(digest);
		if (!group) {
			group = {
				treeDigest: digest,
				...(test.pathsDigest ? { pathsDigest: test.pathsDigest } : {}),
				coveredKeys: new Set<string>(),
				hashes: {},
				maxAtMs: test.atMs,
			};
			testGroupsByDigest.set(digest, group);
		}
		for (const k of covered) {
			group.coveredKeys.add(k);
			group.hashes[displayOf(k)] = lookupHash(test.revision, k)!;
			anyTestCoveredKeys.add(k);
		}
		group.maxAtMs = Math.max(group.maxAtMs, test.atMs);
	}

	const fullTestGroups = [...testGroupsByDigest.values()].filter((g) => changedKeys.every((k) => g.coveredKeys.has(k)));
	const bestFullTestGroup =
		(observationApplies && observation.kind === "complete" && observation.treeDigest
			? fullTestGroups.find((g) => g.treeDigest === observation.treeDigest)
			: undefined) ??
		fullTestGroups.sort((a, b) => b.maxAtMs - a.maxAtMs)[0];

	// Helper to evaluate vigencia (Step 7) of a complete covering group (audit or tests).
	type VigenciaResult =
		| { readonly status: "verified" }
		| { readonly status: "stale"; readonly reasons: readonly VerificationReasonCode[]; readonly staleFiles: readonly string[] }
		| { readonly status: "unverified_now"; readonly reason: VerificationReasonCode };

	const checkVigencia = (group: {
		readonly treeDigest: string;
		readonly pathsDigest?: string;
		readonly hashes: Readonly<Record<string, string>>;
		readonly maxAtMs: number;
	}): VigenciaResult => {
		const laterStale = changedKeys.filter((k) => hasLaterChange(k, group.maxAtMs)).map(displayOf);
		if (laterStale.length > 0) {
			return { status: "stale", reasons: ["later_change_recorded"], staleFiles: laterStale };
		}
		if (!observationApplies) {
			return { status: "unverified_now", reason: "other_project_not_observed" };
		}
		if (observation.kind === "complete") {
			if (observation.treeDigest === group.treeDigest) {
				// Double-check per-file hashes if present.
				const hashDrift = changedKeys
					.filter((k) => {
						const nowH = lookupHash(nowCodeHashes, k) ?? lookupHash(nowHashes, k);
						const refH = lookupHash(group.hashes, k);
						return nowH !== undefined && refH !== undefined && nowH !== refH;
					})
					.map(displayOf);
				if (hashDrift.length > 0) {
					return { status: "stale", reasons: ["file_hash_drifted"], staleFiles: hashDrift };
				}
				return { status: "verified" };
			}
			const drifted = computeDriftedFiles(group.hashes, group.maxAtMs);
			return { status: "stale", reasons: ["tree_drifted"], staleFiles: drifted };
		}
		if (observation.kind === "quick") {
			const hashDrift = changedKeys
				.filter((k) => {
					const nowH = lookupHash(nowHashes, k);
					const refH = lookupHash(group.hashes, k);
					return nowH !== undefined && refH !== undefined && nowH !== refH;
				})
				.map(displayOf);
			if (hashDrift.length > 0) {
				return { status: "stale", reasons: ["file_hash_drifted"], staleFiles: hashDrift };
			}
			if (observation.pathsDigest && group.pathsDigest && observation.pathsDigest !== group.pathsDigest) {
				return { status: "stale", reasons: ["paths_drifted"], staleFiles: [] };
			}
			return { status: "unverified_now", reason: "current_snapshot_pending" };
		}
		if (observation.kind === "unreadable") {
			// B15: unreadable is NEVER stale and NEVER verified!
			return { status: "unverified_now", reason: "current_snapshot_unreadable" };
		}
		return { status: "unverified_now", reason: "current_snapshot_pending" };
	};

	const auditVigencia = bestFullAuditGroup ? checkVigencia(bestFullAuditGroup) : null;
	const testVigencia = bestFullTestGroup ? checkVigencia(bestFullTestGroup) : null;

	const auditSummary =
		totalValidAuditGroups > 0
			? {
					covered: bestFullAuditGroup ? totalFiles : anyAuditCoveredKeys.size,
					total: totalFiles,
					partial: !bestFullAuditGroup,
					current: auditVigencia ? auditVigencia.status !== "stale" : !digestMismatch,
					groups: bestFullAuditGroup ? bestFullAuditGroup.groups : totalValidAuditGroups,
				}
			: null;

	const testSummary = anyValidTestUsed
		? {
				covered: bestFullTestGroup ? totalFiles : anyTestCoveredKeys.size,
				total: totalFiles,
				partial: !bestFullTestGroup,
				current: testVigencia ? testVigencia.status !== "stale" : true,
			}
		: null;

	// Prefer VERIFIED (audit over tests)
	if (auditVigencia?.status === "verified" || testVigencia?.status === "verified") {
		const by: "audit" | "tests" = auditVigencia?.status === "verified" ? "audit" : "tests";
		const scope = buildScope({ active: true, generatedChanged, operative, operativeChanged, unattributedChanges, sensitiveCheckedByMetadata });
		const label =
			scope.generatedChanged.length > 0
				? `verificado el código (${by === "audit" ? "auditado" : "probado"}); fuera quedó ${scope.generatedChanged.join(", ")} (cambió)`
				: by === "audit"
					? "verificado (auditado)"
					: "verificado (probado)";
		return makeVerdict({
			state: "verified",
			provedBy: by,
			reasons: [by === "audit" ? "verified_by_audit" : "verified_by_tests"],
			uncovered: [],
			staleFiles: [],
			scope,
			label,
			covered: changedKeys.map(displayOf),
			totalFiles,
			defects: 0,
			legacy: false,
			blockingWriters: [],
			usedAudits: bestFullAuditGroup ? [...bestFullAuditGroup.runIds] : [],
			testSummary,
			auditSummary,
		});
	}

	if (defectsPendingFixProof) return makeDefectFailedVerdict();

	// Next: UNVERIFIED_NOW (verified at completion, awaiting or unable to read current snapshot — B15)
	if (auditVigencia?.status === "unverified_now" || testVigencia?.status === "unverified_now") {
		const by: "audit" | "tests" = auditVigencia?.status === "unverified_now" ? "audit" : "tests";
		const reason = auditVigencia?.status === "unverified_now" ? auditVigencia.reason : (testVigencia as { readonly reason: VerificationReasonCode }).reason;
		const unreadableDetail = reason === "current_snapshot_unreadable" ? observation.unreadableDetails?.slice(0, 2).join("; ") : undefined;
		const label =
			reason === "current_snapshot_unreadable"
				? unreadableDetail
					? `verificado al terminar; sin comprobar ahora (${unreadableDetail})`
					: "verificado al terminar; sin comprobar ahora (no se pudo leer el estado actual)"
				: "verificado al terminar; sin comprobar ahora";
		return makeVerdict({
			state: "unverified_now",
			provedBy: by,
			reasons: reason === "current_snapshot_unreadable" ? [reason, ...unreadableCaptureReasons] : [reason],
			uncovered: [],
			staleFiles: [],
			scope: emptyScope,
			label,
			covered: changedKeys.map(displayOf),
			totalFiles,
			defects: 0,
			legacy: false,
			blockingWriters: [],
			usedAudits: bestFullAuditGroup ? [...bestFullAuditGroup.runIds] : [],
			testSummary,
			auditSummary,
		});
	}

	// Next: B1 digest mismatch across split audits -> STALE with reason `audit_tree_digest_mismatch`
	if (digestMismatch) {
		const sortedGroups = [...groupsByDigest.values()].sort((a, b) => b.maxAtMs - a.maxAtMs);
		const currentGroup =
			(observationApplies && observation.kind === "complete" && observation.treeDigest
				? sortedGroups.find((g) => g.treeDigest === observation.treeDigest)
				: undefined) ?? sortedGroups[0]!;
		const staleFiles = changedKeys
			.filter((k) => !currentGroup.coveredKeys.has(k))
			.map(displayOf)
			.sort();
		return makeVerdict({
			state: "stale",
			provedBy: null,
			reasons: ["audit_tree_digest_mismatch"],
			uncovered: staleFiles,
			staleFiles,
			scope: emptyScope,
			label: `auditado (evidencia caducada: auditorías sobre árboles distintos${staleFiles.length ? `; ${namedShort(staleFiles)}` : ""})`,
			covered: [...currentGroup.coveredKeys].map(displayOf),
			totalFiles,
			defects: 0,
			legacy: false,
			blockingWriters: [],
			usedAudits: [...currentGroup.runIds],
			testSummary,
			auditSummary,
		});
	}

	// Next: STALE (full coverage existed, but tree/files drifted)
	if (auditVigencia?.status === "stale" || testVigencia?.status === "stale") {
		const isAudit = auditVigencia?.status === "stale";
		const vig = isAudit ? auditVigencia! : (testVigencia as Extract<VigenciaResult, { status: "stale" }>);
		const filesNote = vig.staleFiles.length > 0 ? `: ${namedShort(vig.staleFiles)}` : "";
		const label = isAudit
			? `auditado (evidencia caducada${filesNote})`
			: `probado (evidencia caducada${filesNote})`;
		return makeVerdict({
			state: "stale",
			provedBy: null,
			reasons: vig.reasons,
			uncovered: [],
			staleFiles: vig.staleFiles,
			scope: emptyScope,
			label,
			covered: changedKeys.map(displayOf),
			totalFiles,
			defects: 0,
			legacy: false,
			blockingWriters: [],
			usedAudits: bestFullAuditGroup ? [...bestFullAuditGroup.runIds] : [],
			testSummary,
			auditSummary,
		});
	}

	// Otherwise: INSUFFICIENT (no coverage, partial coverage, or B6-rejected evidence)
	const coveredUnion = new Set([...anyAuditCoveredKeys, ...anyTestCoveredKeys]);
	const uncovered = changedKeys.filter((k) => !coveredUnion.has(k)).map(displayOf);
	const reasons: VerificationReasonCode[] = [...auditRejectReasons, ...testRejectReasons];
	if (coveredUnion.size > 0 && uncovered.length > 0) reasons.push("partial_coverage");
	if (reasons.length === 0) reasons.push("no_evidence");

	let label = "terminado";
	if (anyValidTestUsed && anyTestCoveredKeys.size > 0 && anyTestCoveredKeys.size < totalFiles) {
		label = `probado (parcial, ${anyTestCoveredKeys.size} de ${totalFiles})`;
	} else if (totalValidAuditGroups > 0 && anyAuditCoveredKeys.size > 0 && anyAuditCoveredKeys.size < totalFiles) {
		label = `terminado (auditoría parcial, ${anyAuditCoveredKeys.size} de ${totalFiles}${uncovered.length ? `; falta ${namedShort(uncovered, 3)}` : ""})`;
	}

	return makeVerdict({
		state: "insufficient",
		provedBy: null,
		reasons,
		uncovered,
		staleFiles: [],
		scope: emptyScope,
		label,
		covered: [...coveredUnion].map(displayOf),
		totalFiles,
		defects: 0,
		legacy: false,
		blockingWriters: [],
		usedAudits: [],
		testSummary,
		auditSummary,
	});
}
