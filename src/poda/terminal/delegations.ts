/**
 * PODA's record of every delegation: what was asked, of whom, what came back and what it cost, joined to idu-pi's run by its
 * id. One JSON object a line, appended. It is what PODA learns from: each decider reads the part it needs.
 *
 * The request itself is never kept: only its words that can tell tasks apart (secrets left out) and a hash, so that the same
 * request asked again can be recognized.
 */
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { redactSecretsDeep, redactSecretsInText } from "../../security-scan.js";
import type { AwaitedTime } from "./agent-runs.js";
import type { PodaTurnBuild } from "./build-info.js";
import type { FileEvidenceReason, FileEvidenceState } from "./file-evidence.js";
import type { PodaTurnLink } from "./intent.js";
import type { PodaQuotaReading } from "./limits.js";
import type { PodaSpendSource } from "./spend.js";
import { podaLearningDir } from "../learning-dir.js";
import type { TokenAccount } from "./token-accounting.js";
import type { TurnSessionTotal, TurnUsage } from "./turn-usage.js";
import type { FailureOrigin, StructuredErrorClass } from "../../types.js";

export { podaLearningDir } from "../learning-dir.js";

/** Why a delegation teaches something without anyone saying it. */
export type PodaDelegationLabel =
	/** The same request was already answered in this turn. */
	| "repeat"
	/** Answered from PODA's memory: no agent was needed. */
	| "recall"
	/** idu-pi gave the run to another agent: the one chosen had no quota or was blocked. */
	| "rerouted"
	/** The same slot ran under another profile (another CLI or model) because the data floor or task moved its fleet. */
	| "reprofiled"
	/** The run spent several times what runs of its role on its CLI usually spend: the pellizco. */
	| "overconsumed"
	/** An auditor that found problems in the work of another agent. */
	| "defects"
	/** The user's next message said the turn's result was wrong. */
	| "corrected";

/**
 * How a run ended. `not_started`: nothing worked (the CLI, its account or its quota). `incomplete`: it answered, or was cut by its time
 * limit, with the task half done. `unknown`: the record does not say. None of them says that the work is right: that needs evidence of
 * its own (`clean`).
 */
export type PodaRunOutcome = "not_started" | "incomplete" | "finished" | "failed" | "stopped" | "unknown";

/** Who stopped a run: the user from the screen, the orchestrator, its `maxSeconds`, or the end of the turn. */
export type PodaStoppedBy = "user" | "orchestrator" | "budget" | "turn_end";

/** The list price that applied to a record when it was written, in USD per million tokens. */
export interface PodaAppliedRate {
	/** Where the list came from, and whose prices they are. */
	readonly source: "models.dev" | "commandcode-catalog";
	readonly list: string;
	/** False: the one who served the model publishes no price, so it is that of another seller. */
	readonly own: boolean;
	readonly model: string;
	/** When it was applied. */
	readonly at: string;
	readonly in: number;
	readonly out: number;
	readonly read: number | null;
	/** Absent, as `write1h` and `over`, when the list has none. */
	readonly write?: number;
	readonly write1h?: number;
	/** Requests with more input than this cost more than these rates. */
	readonly over?: number;
}

export type PodaAuditVerdict = "clean" | "defects" | "partial" | "inconclusive" | "blocked";

export interface PodaAuditSeverity {
	readonly critical: number;
	readonly high: number;
	readonly medium: number;
}

/** What an audit really received: the files shown to it and their content fingerprints when it was read. */
export interface PodaAuditEvidence {
	readonly files: readonly string[];
	readonly coverage: "full" | "partial" | "none";
	/** File path to content hash (same format as `hashTaskFiles`), for the files whose changes were given. */
	readonly hashes?: Readonly<Record<string, string>>;
	/** Digest of the whole evidence text, so two audits of different diffs are told apart. */
	readonly digest?: string;
	/** Snapshot tree digest captured when the audit was prepared/registered, to detect post-audit changes including new files. */
	readonly treeDigest?: string;
	/** SHA-256 of sorted class (a) code paths when the audit finished, for cheap zero-open detection of newly created/deleted files. */
	readonly pathsDigest?: string;
	/** Exact gitignored generated roots excluded from `pathsDigest`, so post-audit checks skip the exact same set without running git. */
	readonly generatedRoots?: readonly string[];
}

/** Compact summary of the content-based file inventory observation for a run (#872). Never contains sensitive file names or `.git/config` content. */
export interface PodaFileEvidence {
	readonly state: FileEvidenceState;
	readonly complete: boolean;
	readonly reasons?: readonly FileEvidenceReason[];
	readonly reasonDetails?: readonly string[];
	readonly attributed?: readonly string[];
	readonly observed?: readonly string[];
	readonly unattributedCount?: number;
	readonly renames?: readonly { readonly from: string; readonly to: string }[];
	readonly hardLinks?: readonly string[];
	readonly generatedChanged?: readonly string[];
	readonly operative?: readonly string[];
	readonly operativeChanged?: readonly string[];
	readonly sensitiveCheckedByMetadata?: number;
	readonly sensitiveChanged?: number;
	readonly gitProtectedChanged?: readonly string[];
	readonly nestedRepos?: readonly string[];
	readonly nestedReposChanged?: readonly string[];
	readonly commits?: {
		readonly from: string | null;
		readonly to: string | null;
		readonly branchFrom: string | null;
		readonly branchTo: string | null;
		readonly branchesChanged?: readonly string[];
		readonly headMoved: boolean;
	};
	readonly beforeCacheHits?: number;
	readonly blocksVerification: boolean;
	readonly treeDigest?: string;
}

/** Defect lifecycle of an audit: new, repeated from an earlier round, or fixed since one. */
export interface PodaDefectFindings {
	readonly new: number;
	readonly repeated: number;
	readonly corrected: number;
}

/** Compact wait and canary telemetry stored on a run record when it was waited on. */
export interface PodaRunWaitStats {
	/** Wait calls attributed to this run (a global wait without `run` counts once across the turn: on the waking run, or the first active run). */
	readonly totalWaits: number;
	readonly emptyWaits: number;
	readonly usefulWakeups: number;
	readonly reasons: Readonly<Partial<Record<"finished" | "elapsed" | "cancelled" | "message" | "other" | "anomaly" | "immediate", number>>>;
	/** Global waits where this run was also watched while another run owned the counted wait event. */
	readonly sharedWaits?: number;
	readonly anomalies: number;
	/** Time from run start until the first anomaly condition occurred (not necessarily when it was polled). */
	readonly firstAnomalyMs?: number;
	/** Delay between when the first anomaly condition occurred and when the canary emitted its alert. */
	readonly firstAlertDelayMs?: number;
	/** Waiters still open when the run record was persisted (before settlement callbacks completed). */
	readonly pendingWaits?: number;
}

export interface PodaDelegationRecord {
	readonly v: 1;
	readonly at: string;
	/**
	 * `run`: an agent worked. `held`: PODA answered and no agent started. `correction`: the user said the result of the turn
	 * in `parent` was wrong; which run that blames is decided when the record is read (`correctedRun`). `direct`: the
	 * orchestrator edited, undid or tested with the user's `/manos` permission and no agent ran. `turn`: the orchestrator's
	 * own turn ended; its spend and quota reading live in `turn`, never counted as a run, correction, start failure or edit.
	 * `aux`: a model worked outside of that: only what it spent is kept, and nothing is learned from it.
	 */
	readonly kind: "run" | "held" | "correction" | "direct" | "turn" | "aux";
	/** For `aux`: the line and the suggestion after an answer, or an agent the user spoke to with `@`. */
	readonly aux?: "suggestion" | "specialist";
	/** Who pays for this work. For `run`, `turn` and `aux`; records from before it lack it. */
	readonly source?: PodaSpendSource;
	/** For a run: what its account had left before and after. What that proves is decided when it is read (`quotaUseOf`). */
	readonly quota?: PodaTurnQuota;
	/** For a run: the same request was sent before from this screen, to which run (null when it got no id) and how that one ended. `relayFrom` names the other agent when the same request passed to it. */
	readonly retry?: { readonly of: string | null; readonly after: PodaRunOutcome; readonly relayFrom?: string };
	/** For a turn: the turn that opened its task, itself when it opens one. The rest of the turn's records join it by `parent`. */
	readonly task?: string;
	/** For a turn that goes on with the task of an earlier one: which one, and what the user's words said. */
	readonly link?: { readonly kind: PodaTurnLink; readonly turn: string };
	/** For `direct`: which action the user allowed or what PODA learned (prediction, hit, armario use, mochila add/remove). */
	readonly direct?: "edit" | "undo" | "test" | "predict" | "hit" | "armario" | "add" | "remove" | "need";
	/** For `direct` need and armario: what the orchestrator needed and what came of it. Agents are never counted here. */
	readonly capability?: PodaCapabilityUse;
	/** For `direct` edit or undo: the file, also listed in `changed`. For a direct `hit`: the predicted file used. */
	readonly file?: string;
	/** For `direct` predict: the paths PODA predicted (never file contents or the need). */
	readonly predicted?: readonly string[];
	/** For `direct` test: the approved package.json script. */
	readonly testName?: string;
	/** For a direct `test`: files it covered; empty means the whole project's test command. */
	readonly testScope?: readonly string[];
	/** For a direct `test`: content hashes of the covered files when it ran, so later edits expire it. */
	readonly testRevision?: Readonly<Record<string, string>>;
	/** For a direct `test`: complete snapshot treeDigest at test end (#872 Finding #5). */
	readonly testTreeDigest?: string;
	/** For a direct `test`: class (a) pathsDigest at test end. */
	readonly testPathsDigest?: string;
	/** For a direct `test`: true only when before & after snapshots were both complete and clean. */
	readonly testEvidenceComplete?: boolean;
	/** The screen and turn of PODA that asked; for a correction, the turn it corrects. */
	readonly parent: string | null;
	/** What the orchestrator named, and the slot it became. */
	readonly asked: string;
	readonly slot: string | null;
	/** Hashes of the words that tell tasks apart (`wordHashes`), never the words. */
	readonly words: readonly string[];
	readonly needHash: string;
	readonly files: number;
	readonly labels: readonly PodaDelegationLabel[];
	/** Only for runs. */
	readonly runId?: string | null;
	readonly ranSlot?: string;
	readonly harness?: string;
	readonly model?: string;
	/** Model the CLI itself reported as serving the run, absent when it did not say. */
	readonly reportedModel?: string;
	/** When the effective profile differs from the one the listing showed: what was requested then. */
	readonly requested?: { readonly slot: string; readonly harness: string; readonly model: string };
	/** Fleet where the run really happened, when it matters (a reprofiled run or a hold for confirmation). */
	readonly fleet?: string;
	/** idu-pi gave its answer without an error. What became of the task is `outcome`; records from before it lack it (`outcomeOf`). */
	readonly ok?: boolean;
	readonly outcome?: PodaRunOutcome;
	/** Why the CLI or provider failed or cut this run, as the runner classified it. */
	readonly errorClass?: StructuredErrorClass;
	readonly failureOrigin?: FailureOrigin;
	/** Only when `outcome` is `stopped`. */
	readonly stoppedBy?: PodaStoppedBy;
	/** ISO time when the run started (from the server's startedMs). */
	readonly startedAt?: string;
	readonly durationMs?: number;
	/** For a run: how long the orchestrator was stopped waiting for it. Zero when it worked meanwhile; absent in records from before it. */
	readonly waited?: AwaitedTime;
	/** Wait and canary telemetry for this run when waited on; absent in older records. */
	readonly waitStats?: PodaRunWaitStats;
	readonly tokens?: { readonly input: number | null; readonly output: number | null } | null;
	/** Disjoint token categories and cost; records from before this lack it and are only read through `tokens`. */
	readonly accounting?: TokenAccount;
	/** Only when its cost is an estimate, so that a later price does not change it. Records from before it lack it and are not filled in. */
	readonly rate?: PodaAppliedRate;
	/** Calls to native subagents whose spend the CLI did not report (for example OpenCode/Command Code). */
	readonly unreported?: number;
	readonly delivered?: readonly string[];
	/** What idu-pi said on the way, cut and without secrets. */
	readonly notes?: readonly string[];
	/** The agent could write in the folder: its work is what an audit afterwards is about. */
	readonly wrote?: boolean;
	/** Files that changed while this run worked, relative to the project, when it could write and git was readable. */
	readonly changed?: readonly string[];
	/** Which project it was, without its path: the record is one for all of them, and two may have files of the same name. */
	readonly project?: string;
	/** Their content hashes when the run ended, to tell later changes apart. */
	readonly fileHashes?: Readonly<Record<string, string>>;
	/** Those of `changed` that already had uncommitted changes before this work touched them: not all of their diff is its own. */
	readonly dirty?: readonly string[];
	/** False when another agent that writes overlapped it in time. */
	readonly exclusive?: boolean;
	/** Content-based file inventory evidence for this run (#872). Absent in older records, which never gain verification from it. */
	readonly fileEvidence?: PodaFileEvidence;
	/** For an audit: the run of the work it reviewed, and the problems it reported in it. */
	readonly audited?: string;
	/** For an audit that got the changes from PODA: every run whose changed files were all among them. */
	readonly reviewed?: readonly string[];
	/** The evidence an audit actually received, including the file fingerprints of that moment. */
	readonly evidence?: PodaAuditEvidence;
	readonly defects?: number;
	/** Fingerprints (hashes) of the reported defects, to count one defect once across rounds without keeping its text. */
	readonly defectKeys?: readonly string[];
	/** Per run, the fingerprints of the defects attributed to it. */
	readonly attributedDefectKeys?: Readonly<Record<string, readonly string[]>>;
	/** New, repeated and corrected findings of this round. */
	readonly findings?: PodaDefectFindings;
	/** For an audit that split its problems among several runs, by run id. */
	readonly attributed?: Readonly<Record<string, number>>;
	/** Problems of an audit in files edited directly by the orchestrator with `/manos`: counted on it, not on an agent. */
	readonly orchestrator?: number;
	/** Problems of an audit that could not be attributed to any run, and the slots they may belong to. */
	readonly unattributed?: number;
	readonly unattributedSlots?: readonly string[];
	/** How serious the auditor said its problems are, and the files it cited: whether those changed later is seen when it is read. */
	readonly severity?: PodaAuditSeverity;
	readonly cited?: readonly string[];
	/** The audit was finished, reported no problem and said so in words: the only thing that verifies the work it reviewed. */
	readonly clean?: true;
	/**
	 * What came of an audit of changes. `blocked`: it could not see them, or PODA had none to give and started nobody (`held`).
	 * `inconclusive`: it left something unchecked or did not say that it found nothing. `partial`: nothing found, but some of the
	 * changes were not shown to it. Only `clean` may verify work.
	 */
	readonly verdict?: PodaAuditVerdict;
	/** Where agents of the role were close: the one PODA would have chosen. Recorded only, never acted on (shadow mode). */
	readonly shadow?: PodaShadowChoice;
	/** For kind `turn`: the orchestrator turn that ended, joined to its agents by `parent`. */
	readonly turn?: PodaTurnRecord;
}

/**
 * What the orchestrator needed from outside the project and what came of it, as far as its calls show: never what it thought. Only
 * names PODA knows (kinds of access, servers, skills and their tools): not the request, a path, an address or what was read.
 */
export interface PodaCapabilityUse {
	/** `need`: it asked PODA what there is. `use`: it opened or used something of the armario itself. */
	readonly phase: "need" | "use";
	/** The kind of access that the request said it wanted. */
	readonly kind?: string;
	/** What PODA told it to use, and what the shadow predictor would have told it. */
	readonly predicted?: readonly string[];
	readonly shadow?: readonly string[];
	/** Who could give it, when something could. */
	readonly available?: string;
	/** What was chosen: by PODA when it read it in the same call, by the orchestrator in a `use`. */
	readonly selected?: string;
	/** The server that was started for it, and the tool that answered. */
	readonly loaded?: string;
	readonly used?: string;
	/** It used something that an earlier need of the turn was not told of. */
	readonly recovered?: true;
	/** Nothing gave it, or what gave it failed. */
	readonly unmet?: true;
	/** The source answered without the version or the file it was asked for. */
	readonly insufficient?: true;
	/** Used after another way of this turn fell short: that one. */
	readonly instead?: string;
	/** Why not: one of `CapabilityGapKind`. */
	readonly reason?: string;
	/** A source that the user had already let this task read, used without asking them again. */
	readonly reused?: true;
	/** The same request again in the turn: the answer before may not have been enough. */
	readonly again?: true;
	readonly ms?: number;
	/** Characters that this added to the context of the orchestrator. */
	readonly chars?: number;
}

export interface PodaTurnQuota {
	readonly before: PodaQuotaReading | null;
	readonly after: PodaQuotaReading | null;
	/** Known when it was written: other work was on the same quota at the same time. */
	readonly concurrent?: true;
}

/** When a turn reached the user's ceiling, as far as the readings show. */
export interface PodaTurnLimit {
	/** The reading that showed it. */
	readonly at: string;
	readonly group: string;
	readonly window: string;
	readonly max: number;
	/** What the whole account went down, with everything that used it. */
	readonly used: number;
	/** Not from the start of the turn: from its first reading, or from a renewal in it. */
	readonly partial?: "first" | "renewed";
}

export interface PodaTurnRecord {
	/**
	 * Absent once the turn is whole. `working`: it started and nobody wrote its end: it goes on, or PODA was cut in it. `reading`: it ended
	 * and only its last quota reading is missing.
	 */
	readonly unfinished?: "working" | "reading";
	readonly cli: string;
	readonly model: string;
	readonly effort: string;
	readonly ok: boolean;
	readonly cancelled: boolean;
	readonly violation: boolean;
	readonly resumed: boolean;
	readonly wallMs: number;
	readonly usage: TurnUsage | null;
	readonly quota: PodaTurnQuota | null;
	/** What its session had spent when it ended, for a CLI that only says that. Records from before it lack it. */
	readonly session?: PodaSessionTotal;
	/** Which PODA did it and with which settings. Records from before it lack it, and are not compared with the rest. */
	readonly build?: PodaTurnBuild;
	/** The quota of the orchestrator went down the user's ceiling in this turn. It was told once and stopped nothing. */
	readonly limit?: PodaTurnLimit;
	/** What became of the messages that the user wrote during the turn, only when there were. */
	readonly messages?: { readonly delivered: number; readonly unconfirmed: number; readonly returned: number };
}

/** The total that a CLI gave of a whole session. Without `account` or `spent`, the turn ended without saying it. */
export interface PodaSessionTotal {
	/** `sessionKey`: the same session can be recognized, and not opened with it. */
	readonly id: string;
	/** Codex: its tokens. */
	readonly account?: TokenAccount;
	/** Claude: its cost and tokens by model. */
	readonly spent?: TurnSessionTotal;
}

export function sessionKey(session: string): string {
	return createHash("sha256").update(`poda-session:${session}`).digest("hex").slice(0, 16);
}

export interface PodaShadowChoice {
	/** The agents of the role close enough to choose between, the one asked for among them. */
	readonly among: readonly string[];
	/** The one PODA would have sent the task to. */
	readonly pick: string;
	/** The orchestrator asked for a role, not one agent: only then would PODA choose, once it is allowed to. */
	readonly byRole: boolean;
	/** 2: by the time until a good answer, when it is known how long each one takes. Records from before it chose by quality alone. */
	readonly policy?: 2;
	/** Of many draws like the one that chose, the part that chose the same: how sure PODA was. */
	readonly wins?: number;
	/** How long the one asked for and the one PODA chose usually take. What was not chosen was never seen: this is only expected. */
	readonly usualMs?: { readonly asked: number; readonly pick: number };
}

export interface PodaDelegationLedger {
	/** Appends a record. May return `false` when persistence failed so callers never claim an unpersisted state. */
	record(entry: PodaDelegationRecord): boolean | void;
	/** Writes a turn that is not whole yet (`unfinished`): the next record of that turn takes its place. Without it, nothing is kept until its end. */
	draft?(entry: PodaDelegationRecord): boolean | void;
	/** The recent record, oldest first. Without it, nothing is learned from the past. */
	history?(): readonly PodaDelegationRecord[];
}

const OUTCOMES: ReadonlySet<unknown> = new Set<PodaRunOutcome>(["not_started", "incomplete", "finished", "failed", "stopped", "unknown"]);
/** An old failure shorter than this may be one that never started. */
const START_FAILURE_MS = 1_000;

/** Whether its CLI counted any token. */
export const spentAny = (tokens: PodaDelegationRecord["tokens"]): boolean => (tokens?.input ?? 0) + (tokens?.output ?? 0) > 0;

/**
 * How a run ended, also for a record from before that was written, which is only read and never changed. Those said a stop, a failed
 * start and a failure the same way: one that used tokens did work and failed; one shorter than a second, without tokens and without a
 * run in idu-pi (so nothing could write an answer), did not start; of any other nobody knows.
 */
export function outcomeOf(record: PodaDelegationRecord): PodaRunOutcome {
	if (record.outcome !== undefined) return OUTCOMES.has(record.outcome) ? record.outcome : "unknown";
	if (record.ok === true) return "finished";
	if (record.ok !== false) return "unknown";
	if (spentAny(record.tokens)) return "failed";
	return !record.runId && record.durationMs !== undefined && record.durationMs < START_FAILURE_MS ? "not_started" : "unknown";
}

export function podaDelegationsPath(iduHome: string = getIduHome()): string {
	return join(podaLearningDir(iduHome), "delegations.jsonl");
}

/** The request as it is compared: case, accents and spacing do not make it another one. */
export function needKey(need: string): string {
	return need.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function needHash(need: string): string {
	return createHash("sha256").update(needKey(need)).digest("hex").slice(0, 16);
}

/**
 * The words of a request as the record keeps them: each one hashed, so that the same words can be recognized across
 * requests and none of them, a secret that no filter caught included, can be read back.
 */
export function wordHashes(words: readonly string[]): string[] {
	return words.map((word) => createHash("sha256").update(`poda-word:${word}`).digest("hex").slice(0, 10));
}

export function cleanNotes(notes: readonly string[]): string[] {
	return notes.slice(0, 6).map((note) => redactSecretsInText(note).replace(/\s+/g, " ").slice(0, 240));
}

/**
 * How much of the end of the record is read. It has to hold the 30 days that learning looks at: at 350 records a day and half a
 * kilobyte each, those are 5 MB. Read once for each process, in some 50 ms; only what was appended is read after that.
 */
const TAIL_BYTES = 8 * 1024 * 1024;
/** Records kept in memory by a cached reader: about what the tail read holds. */
const MAX_CACHED = 20_000;

/** Bytes of a file from `start` to `size`, read once. */
function readFrom(path: string, start: number, size: number): string {
	const buffer = Buffer.alloc(Math.max(0, size - start));
	const fd = openSync(path, "r");
	try {
		readSync(fd, buffer, 0, buffer.length, start);
	} finally {
		closeSync(fd);
	}
	return buffer.toString("utf8");
}

/** The records in some lines of the file. A line that is not a record, such as one half written by a run that was cut, is left out. */
function parseLines(lines: readonly string[]): PodaDelegationRecord[] {
	const records: PodaDelegationRecord[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const record = JSON.parse(line) as PodaDelegationRecord;
			if (record && record.v === 1 && typeof record.at === "string" && Array.isArray(record.labels)) records.push(record);
		} catch {
			// Not a record.
		}
	}
	return records;
}

type OpenTurns = Map<string, PodaDelegationRecord>;

/** Adds records in order. A turn is written as it starts and again as it ends: only its last line stays, so that nobody counts it twice. */
function addRecords(records: PodaDelegationRecord[], open: OpenTurns, added: readonly PodaDelegationRecord[]): void {
	for (const record of added) {
		if (record.kind === "turn" && record.parent) {
			const earlier = open.get(record.parent);
			const at = earlier ? records.lastIndexOf(earlier) : -1;
			if (at >= 0) records.splice(at, 1);
			open.delete(record.parent);
			if (record.turn?.unfinished) open.set(record.parent, record);
		}
		records.push(record);
	}
}

/** The end of one file, whole lines only. */
function tailOf(path: string, bytes: number): PodaDelegationRecord[] {
	if (bytes <= 0 || !existsSync(path)) return [];
	const size = statSync(path).size;
	const start = Math.max(0, size - bytes);
	// From the byte before: if it ends a line, the first piece is empty; otherwise it is the cut end of a line. Both go.
	const lines = readFrom(path, Math.max(0, start - 1), size).split("\n");
	if (start > 0) lines.shift();
	return parseLines(lines);
}

/**
 * The end of the record, oldest first: the file, and the part set aside when it grew too long, so that learning does not
 * start over then. Never throws.
 */
export function readPodaDelegations(path: string = podaDelegationsPath()): PodaDelegationRecord[] {
	return readTurnsOnce(path, new Map());
}

function readTurnsOnce(path: string, open: OpenTurns): PodaDelegationRecord[] {
	try {
		const size = existsSync(path) ? statSync(path).size : 0;
		const records: PodaDelegationRecord[] = [];
		addRecords(records, open, [...tailOf(`${path}.1`, TAIL_BYTES - size), ...tailOf(path, TAIL_BYTES)]);
		return records;
	} catch {
		return [];
	}
}

/**
 * The days that the part of the record that is read goes back, when it is not all there is; null when nothing is left out. A record set
 * aside is replaced by the next one, so with one full the past before it may be gone too. Never throws.
 */
export function podaHistoryDays(nowMs: number = Date.now(), path: string = podaDelegationsPath(), bytes: number = TAIL_BYTES): number | null {
	try {
		const sizeOf = (file: string): number => (existsSync(file) ? statSync(file).size : 0);
		if (sizeOf(path) + sizeOf(`${path}.1`) <= bytes) return null;
		const first = [...tailOf(`${path}.1`, bytes - sizeOf(path)), ...tailOf(path, bytes)][0];
		const at = first ? Date.parse(first.at) : Number.NaN;
		return Number.isFinite(at) ? Math.max(0, (nowMs - at) / 86_400_000) : 0;
	} catch {
		return null;
	}
}

/**
 * The record read once and then only what was appended since: a listing or a finished run does not parse megabytes each
 * time. A file that got shorter was set aside, and is read again whole.
 */
export function cachedDelegations(path: string): { read(): readonly PodaDelegationRecord[] } {
	let known: { size: number; records: PodaDelegationRecord[]; partial: string; open: OpenTurns } | null = null;
	return {
		read: () => {
			try {
				const size = existsSync(path) ? statSync(path).size : 0;
				if (!known || size < known.size) {
					const open: OpenTurns = new Map();
					known = { size, records: readTurnsOnce(path, open), partial: "", open };
					return known.records;
				}
				if (size > known.size) {
					const lines = (known.partial + readFrom(path, known.size, size)).split("\n");
					const partial = lines.pop() ?? "";
					addRecords(known.records, known.open, parseLines(lines));
					if (known.records.length > MAX_CACHED) known.records.splice(0, known.records.length - MAX_CACHED);
					known.size = size;
					known.partial = partial;
				}
				return known.records;
			} catch {
				return known?.records ?? [];
			}
		},
	};
}

/** A file this long is set aside as `.1`, replacing the one set aside before: the record keeps the recent past only. */
export const MAX_LEDGER_BYTES = 8 * 1024 * 1024;

/** A ledger in a file. Writing never fails the delegation: a record lost is better than a turn lost. */
export function filePodaDelegationLedger(path: string = podaDelegationsPath()): PodaDelegationLedger {
	const cached = cachedDelegations(path);
	const append = (entry: PodaDelegationRecord): boolean => {
		try {
			mkdirSync(dirname(path), { recursive: true });
			try {
				if (statSync(path).size > MAX_LEDGER_BYTES) renameSync(path, `${path}.1`);
			} catch {
				// Not there yet.
			}
			// Hide secrets here too, whatever field they reached: the ledger is on disk.
			appendFileSync(path, `${JSON.stringify(redactSecretsDeep(entry))}\n`, { encoding: "utf8", mode: 0o600 });
			return true;
		} catch {
			// Not learning from one run is better than failing it.
			return false;
		}
	};
	return {
		record: append,
		draft: append,
		history: () => cached.read(),
	};
}
