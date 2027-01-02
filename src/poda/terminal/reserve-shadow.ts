/**
 * Shadow measurement for how a turn hands out its delegation places (#863). Pure over records: it does nothing, starts nobody,
 * changes no limit and keeps no text, paths or identifiers in what it returns.
 *
 * It replays turns that were already recorded and compares three written policies over the same sequence of starts:
 *   (a) current: every started run spends one of the 12 places; no place is set aside.
 *   (b) reserved: a writing run spends its own place and sets aside 1 audit place; a covering audit uses that set-aside place;
 *       anything else only uses a free place.
 *   (c) dynamic: like (b), but each pending writing works sets aside 1 place, plus 1 more when its risk reaches 3, with a
 *       maximum of 4 set-aside places for the turn.
 *
 * The windows are already conditioned by the current policy: a start order that exists would not be the same one under
 * another policy. These numbers only say what would not have fit and what audit would have happened; they do not say that
 * another policy would have made the work better.
 */
import { costParts, type PriceBook } from "./costs.js";
import { outcomeOf, type PodaDelegationRecord } from "./delegations.js";
import { judgedByAudit, ranSlotOf, roleOf, runStages, spentBy } from "./learning.js";

export const TURN_SLOTS = 12;
export const DYNAMIC_RESERVE_CAP = 4;
/** Risk from which a pending writing works sets aside a second place. */
export const DYNAMIC_EXTRA_RESERVE_RISK = 3;
const SENSITIVE_PATH = /(?:^|[/._-])(?:auth|credentials?|secrets?|security|permissions?|sandbox|kill|delete|migrations?|migrate|crypto|payments?|billing)(?=$|[/._-])/i;
const WRITING_ROLES = new Set(["work", "design", "icon", "voice"]);

export type ReservePolicyName = "current" | "reserved" | "dynamic";
export const RESERVE_POLICIES: readonly ReservePolicyName[] = ["current", "reserved", "dynamic"];
const NO_PRICE: PriceBook = { find: () => null };

export interface RiskParts {
  readonly files: number;
  readonly size: number;
  readonly sensitive: number;
  readonly badOutcome: number;
  readonly priorFindings: number;
  readonly total: number;
  readonly changedFiles: number;
  readonly sizeKnown: boolean;
}

export interface ReserveShadowOptions {
  readonly priceBook?: PriceBook;
  /** Lines or bytes changed for a run, when the caller knows them. The ledger does not record it today. */
  readonly changedSizeOf?: (record: PodaDelegationRecord) => number | null;
}

export interface RoleCounts {
  readonly work: number;
  readonly audit: number;
  readonly other: number;
}

export interface PolicyQuality {
  readonly verified: number;
  readonly auditedWithDefects: number;
  readonly auditedUnverified: number;
  readonly unaudited: number;
  readonly failed: number;
  readonly cutByTime: number;
}

export interface PolicyMetrics {
  readonly policy: ReservePolicyName;
  readonly turns: number;
  readonly recordedRuns: number;
  readonly admittedRuns: number;
  readonly rejectedRuns: number;
  readonly rejectedByReservation: number;
  readonly rejectedByTurnLimit: number;
  readonly rejectedRoles: RoleCounts;
  readonly admittedAudits: number;
  readonly writingWorks: number;
  readonly pendingAudits: number;
  /** Pending works that had a later audit in the turn but its content link could not be proved from the record. */
  readonly pendingWithUnprovenAudit: number;
  readonly reservedCreated: number;
  readonly reservedConsumed: number;
  readonly reservedWasted: number;
  readonly turnsWithWastedReserve: number;
  readonly reservedPeak: number;
  readonly reworkJobs: number;
  readonly reworkReaudited: number;
  readonly reworkLaterAuditUnproven: number;
  readonly reworkNoLaterAudit: number;
  readonly reworkRejected: number;
  readonly tokensKnown: number;
  readonly tokenUnknownRuns: number;
  readonly costKnownUsd: number;
  readonly costUnknownRuns: number;
  readonly durationKnownMs: number;
  readonly durationUnknownRuns: number;
  readonly quality: PolicyQuality;
}

export interface ReserveShadowGaps {
  readonly records: number;
  readonly runs: number;
  readonly startedRuns: number;
  readonly notStartedRuns: number;
  readonly turnsWithStartedRuns: number;
  readonly turnsWithoutTurnRecord: number;
  readonly startedWithoutStartedAt: number;
  readonly orderingFromCompletionTime: number;
  readonly startedWithoutOutcomeField: number;
  readonly nonStandardParents: number;
  readonly runsWithoutDuration: number;
  readonly runsWithoutTokens: number;
  readonly runsWithoutAccounting: number;
  readonly runsWithoutCost: number;
  readonly runsWithoutChangedField: number;
  readonly writingRuns: number;
  readonly writingWithChangedEmpty: number;
  readonly writingWithoutChangedField: number;
  readonly writingWithFileHashes: number;
  readonly changedSizeKnown: number;
  readonly audits: number;
  readonly auditsWithExplicitCoverageLink: number;
  readonly auditsWithEvidenceHashes: number;
  readonly auditsWithoutCoverageLink: number;
  readonly limitRefusalAnnotations: number;
}

export interface ReserveShadowMeasure {
  readonly policies: Readonly<Record<ReservePolicyName, PolicyMetrics>>;
  readonly normal: Readonly<Record<ReservePolicyName, PolicyMetrics>>;
  readonly longMission: Readonly<Record<ReservePolicyName, PolicyMetrics>>;
  readonly gaps: ReserveShadowGaps;
  readonly longMissionTurns: number;
  readonly normalTurns: number;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const started = (record: PodaDelegationRecord): boolean => record.kind === "run" && outcomeOf(record) !== "not_started";
const runRole = (record: PodaDelegationRecord): string => roleOf(ranSlotOf(record) ?? record.slot ?? "");
const isAudit = (record: PodaDelegationRecord): boolean => runRole(record) === "audit";
const isWriting = (record: PodaDelegationRecord): boolean => record.wrote === true || (record.wrote === undefined && WRITING_ROLES.has(runRole(record)));
const hasDefects = (record: PodaDelegationRecord): boolean => record.labels.includes("defects") || record.verdict === "defects" || (record.defects ?? 0) > 0 || (record.findings?.new ?? 0) > 0;
const cutByTime = (record: PodaDelegationRecord): boolean => record.stoppedBy === "budget" || record.errorClass === "EXECUTION_TIMEOUT" || record.failureOrigin === "timeout";
const safeTime = (value: string | undefined): number => {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) ? at : Number.NaN;
};

/** Deterministic risk of one writing run, only from facts kept in the record. */
export function riskOf(record: PodaDelegationRecord, changedSizeOf?: (record: PodaDelegationRecord) => number | null): RiskParts {
  const changedFiles = record.changed?.length ?? 0;
  const size = changedSizeOf?.(record);
  const sizeKnown = finite(size) && size >= 0;
  const parts = {
    files: Math.min(3, changedFiles),
    size: sizeKnown ? Math.min(2, Math.floor(size / 200)) : 0,
    sensitive: (record.changed ?? []).some((file) => SENSITIVE_PATH.test(file)) ? 2 : 0,
    badOutcome: outcomeOf(record) === "finished" ? 0 : 2,
    priorFindings: hasDefects(record) || record.labels.includes("corrected") ? 2 : 0,
  };
  return { ...parts, total: Math.min(6, parts.files + parts.size + parts.sensitive + parts.badOutcome + parts.priorFindings), changedFiles, sizeKnown };
}

/** Places set aside for one pending writing works under the dynamic policy. */
export function reserveWeightOf(record: PodaDelegationRecord, options: ReserveShadowOptions = {}): number {
  return 1 + (riskOf(record, options.changedSizeOf).total >= DYNAMIC_EXTRA_RESERVE_RISK ? 1 : 0);
}

function hashOf(map: Readonly<Record<string, string>> | undefined, file: string): string | undefined {
  if (!map) return undefined;
  const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  for (const [path, hash] of Object.entries(map)) if (path.replace(/\\/g, "/").replace(/^\.\//, "").trim() === normalized) return hash;
  return undefined;
}

/** Whether an audit proves it received all the changed content left by a writing run. */
function hashCovers(work: PodaDelegationRecord, audit: PodaDelegationRecord): boolean {
  const hashes = audit.evidence?.hashes;
  const changed = work.changed ?? [];
  if (!hashes || changed.length === 0 || !work.fileHashes) return false;
  if (audit.evidence?.coverage && audit.evidence.coverage !== "full") return false;
  return changed.every((file) => {
    const left = hashOf(work.fileHashes, file);
    return left !== undefined && hashOf(hashes, file) === left;
  });
}

/** Whether an audit covered the content left by a work: by its recorded link or by equal file fingerprints. */
export function auditCovers(work: PodaDelegationRecord, audit: PodaDelegationRecord): boolean {
  if (!work.runId) return hashCovers(work, audit);
  if (judgedByAudit(audit).includes(work.runId)) return true;
  return hashCovers(work, audit);
}

function rolesCount(records: readonly PodaDelegationRecord[]): RoleCounts {
  let work = 0;
  let audit = 0;
  let other = 0;
  for (const record of records) {
    const role = runRole(record);
    if (role === "work") work += 1;
    else if (role === "audit") audit += 1;
    else other += 1;
  }
  return { work, audit, other };
}

interface PerTurn {
  readonly parent: string;
  readonly runs: readonly { readonly record: PodaDelegationRecord; readonly index: number }[];
  readonly longMission: boolean;
}

function orderKey(parent: string): string {
  return parent || "(none)";
}

/** Groups started runs by parent screen and turn, ordered by start when known, else by completion time, keeping record order for ties. */
export function turnsOf(history: readonly PodaDelegationRecord[]): { turns: PerTurn[]; longMissionTurns: number; normalTurns: number; gaps: Pick<ReserveShadowGaps, "records" | "runs" | "startedRuns" | "notStartedRuns" | "turnsWithStartedRuns" | "turnsWithoutTurnRecord" | "startedWithoutStartedAt" | "orderingFromCompletionTime" | "startedWithoutOutcomeField" | "nonStandardParents" | "runsWithoutDuration" | "runsWithoutTokens" | "runsWithoutAccounting" | "runsWithoutChangedField"> } {
  const runs = history.filter((record) => record.kind === "run");
  const turnParents = new Set(history.filter((record) => record.kind === "turn" && record.parent).map((record) => record.parent!));
  const taskTurns = new Map<string, number>();
  for (const record of history) {
    if (record.kind !== "turn" || !record.parent) continue;
    const task = record.task ?? record.parent;
    taskTurns.set(task, (taskTurns.get(task) ?? 0) + 1);
  }
  const longParents = new Set<string>();
  for (const record of history) {
    if (record.kind !== "turn" || !record.parent) continue;
    const task = record.task ?? record.parent;
    if ((taskTurns.get(task) ?? 0) > 1) longParents.add(record.parent);
    // A continuation of a multi-turn task also points to that task through `task`, or through the first turn's id.
    if (record.task && record.task !== record.parent && turnParents.has(record.task)) longParents.add(record.parent);
  }
  const groups = new Map<string, { record: PodaDelegationRecord; index: number }[]>();
  history.forEach((record, index) => {
    if (!started(record)) return;
    const key = orderKey(record.parent ?? "");
    const list = groups.get(key) ?? [];
    list.push({ record, index });
    groups.set(key, list);
  });
  const turns: PerTurn[] = [];
  for (const [parent, entries] of groups) {
    const ordered = [...entries].sort((a, b) => {
      const ta = safeTime(a.record.startedAt);
      const tb = safeTime(b.record.startedAt);
      const ka = Number.isFinite(ta) ? ta : safeTime(a.record.at);
      const kb = Number.isFinite(tb) ? tb : safeTime(b.record.at);
      const na = Number.isFinite(ka) ? ka : Number.POSITIVE_INFINITY;
      const nb = Number.isFinite(kb) ? kb : Number.POSITIVE_INFINITY;
      return na === nb ? a.index - b.index : na - nb;
    });
    turns.push({ parent, runs: ordered, longMission: longParents.has(parent) });
  }
  turns.sort((a, b) => {
    const ta = Math.min(...a.runs.map(({ record }) => (Number.isFinite(safeTime(record.startedAt)) ? safeTime(record.startedAt!) : safeTime(record.at) || Number.POSITIVE_INFINITY)));
    const tb = Math.min(...b.runs.map(({ record }) => (Number.isFinite(safeTime(record.startedAt)) ? safeTime(record.startedAt!) : safeTime(record.at) || Number.POSITIVE_INFINITY)));
    return ta === tb ? a.parent.localeCompare(b.parent) : ta - tb;
  });
  const standard = /^poda-terminal:[^:]+:\d+$/;
  const gaps = {
    records: history.length,
    runs: runs.length,
    startedRuns: runs.filter(started).length,
    notStartedRuns: runs.filter((record) => outcomeOf(record) === "not_started").length,
    turnsWithStartedRuns: turns.length,
    turnsWithoutTurnRecord: turns.filter((turn) => !turnParents.has(turn.parent)).length,
    startedWithoutStartedAt: runs.filter((record) => started(record) && !Number.isFinite(safeTime(record.startedAt))).length,
    orderingFromCompletionTime: runs.filter((record) => started(record) && !Number.isFinite(safeTime(record.startedAt))).length,
    startedWithoutOutcomeField: runs.filter((record) => started(record) && record.outcome === undefined).length,
    nonStandardParents: history.filter((record) => record.parent !== null && record.parent !== undefined && !standard.test(record.parent)).length,
    runsWithoutDuration: runs.filter((record) => started(record) && !(finite(record.durationMs) && record.durationMs >= 0)).length,
    runsWithoutTokens: runs.filter((record) => started(record) && spentBy(record) === null).length,
    runsWithoutAccounting: runs.filter((record) => started(record) && !record.accounting).length,
    runsWithoutChangedField: runs.filter((record) => started(record) && record.changed === undefined).length,
  };
  const longMissionTurns = turns.filter((turn) => turn.longMission).length;
  return { turns, longMissionTurns, normalTurns: turns.length - longMissionTurns, gaps };
}

interface PolicyInternal {
  metrics: PolicyMetrics;
  admittedKeys: Set<string>;
  admittedRecords: PodaDelegationRecord[];
}

function emptyRoleCounts(): { work: number; audit: number; other: number } {
  return { work: 0, audit: 0, other: 0 };
}

function emptyMetrics(policy: ReservePolicyName): PolicyMetrics {
  return {
    policy,
    turns: 0,
    recordedRuns: 0,
    admittedRuns: 0,
    rejectedRuns: 0,
    rejectedByReservation: 0,
    rejectedByTurnLimit: 0,
    rejectedRoles: emptyRoleCounts(),
    admittedAudits: 0,
    writingWorks: 0,
    pendingAudits: 0,
    pendingWithUnprovenAudit: 0,
    reservedCreated: 0,
    reservedConsumed: 0,
    reservedWasted: 0,
    turnsWithWastedReserve: 0,
    reservedPeak: 0,
    reworkJobs: 0,
    reworkReaudited: 0,
    reworkLaterAuditUnproven: 0,
    reworkNoLaterAudit: 0,
    reworkRejected: 0,
    tokensKnown: 0,
    tokenUnknownRuns: 0,
    costKnownUsd: 0,
    costUnknownRuns: 0,
    durationKnownMs: 0,
    durationUnknownRuns: 0,
    quality: { verified: 0, auditedWithDefects: 0, auditedUnverified: 0, unaudited: 0, failed: 0, cutByTime: 0 },
  };
}

interface WorkKeyed {
  readonly key: string;
  readonly record: PodaDelegationRecord;
  readonly index: number;
  readonly units: number;
}

interface TurnResult {
  readonly admitted: readonly { readonly record: PodaDelegationRecord; readonly index: number }[];
  readonly rejected: readonly { readonly record: PodaDelegationRecord; readonly index: number; readonly byReservation: boolean }[];
  readonly reservedCreated: number;
  readonly reservedConsumed: number;
  readonly reservedWasted: number;
  readonly reservedPeak: number;
}

function simulateTurn(policy: ReservePolicyName, turn: PerTurn, options: ReserveShadowOptions): TurnResult {
  const admitted: { record: PodaDelegationRecord; index: number }[] = [];
  const rejected: { record: PodaDelegationRecord; index: number; byReservation: boolean }[] = [];
  let admittedCount = 0;
  let reservedCreated = 0;
  let reservedConsumed = 0;
  let reservedPeak = 0;
  const pending = new Map<string, WorkKeyed>();
  const reservedTotal = (): number => {
    if (policy === "current") return 0;
    const sum = [...pending.values()].reduce((total, entry) => total + entry.units, 0);
    return policy === "dynamic" ? Math.min(DYNAMIC_RESERVE_CAP, sum) : sum;
  };
  const reservedWith = (extra: WorkKeyed): number => {
    if (policy === "current") return 0;
    const sum = [...pending.values()].reduce((total, entry) => total + entry.units, 0) + extra.units;
    return policy === "dynamic" ? Math.min(DYNAMIC_RESERVE_CAP, sum) : sum;
  };
  for (const { record, index } of turn.runs) {
    const key = record.runId ?? `#${index}`;
    const audit = isAudit(record);
    const writing = isWriting(record);
    const free = TURN_SLOTS - admittedCount - reservedTotal();
    let admit = false;
    let covered: WorkKeyed[] = [];
    if (policy === "current") {
      admit = free >= 1;
    } else if (audit) {
      covered = [...pending.values()].filter((entry) => auditCovers(entry.record, record));
      if (covered.length > 0) admit = true;
      else admit = free >= 1;
    } else if (writing) {
      const units = policy === "reserved" ? 1 : reserveWeightOf(record, options);
      const extra: WorkKeyed = { key, record, index, units };
      admit = TURN_SLOTS - (admittedCount + 1) - reservedWith(extra) >= 0;
    } else {
      admit = free >= 1;
    }
    if (!admit) {
      // Would it have fit without any set-aside place? Then a reservation blocked it; otherwise the turn was already full.
      const freeWithoutReserve = TURN_SLOTS - admittedCount;
      const byReservation = policy !== "current" && freeWithoutReserve >= 1;
      rejected.push({ record, index, byReservation });
      continue;
    }
    admittedCount += 1;
    admitted.push({ record, index });
    if (audit && covered.length > 0) {
      for (const entry of covered) {
        pending.delete(entry.key);
        reservedConsumed += entry.units;
      }
    }
    if (writing) {
      const units = policy === "current" ? 0 : policy === "reserved" ? 1 : reserveWeightOf(record, options);
      if (units > 0) {
        pending.set(key, { key, record, index, units });
        reservedCreated += units;
      }
    }
    reservedPeak = Math.max(reservedPeak, reservedTotal());
  }
  return { admitted, rejected, reservedCreated, reservedConsumed, reservedWasted: reservedTotal(), reservedPeak };
}

function classifyQuality(params: {
  readonly work: PodaDelegationRecord;
  readonly turnAdmitted: readonly { readonly record: PodaDelegationRecord; readonly index: number }[];
  readonly afterIndex: number;
  readonly verified: boolean;
}): keyof PolicyQuality {
  const { work } = params;
  if (cutByTime(work)) return "cutByTime";
  if (outcomeOf(work) !== "finished") return "failed";
  if (params.verified) return "verified";
  const laterAudits = params.turnAdmitted.filter(({ record, index }) => index > params.afterIndex && isAudit(record) && auditCovers(work, record));
  if (laterAudits.some(({ record }) => hasDefects(record))) return "auditedWithDefects";
  if (laterAudits.length > 0) return "auditedUnverified";
  return "unaudited";
}

function metricsForPolicy(
  policy: ReservePolicyName,
  turns: readonly PerTurn[],
  history: readonly PodaDelegationRecord[],
  options: ReserveShadowOptions,
  costByRecord: ReadonlyMap<PodaDelegationRecord, ReturnType<typeof costParts>[number]["cost"]>,
  verifiedIds: ReadonlySet<string>,
): PolicyMetrics {
  if (turns.length === 0) return emptyMetrics(policy);
  const out: MutableMetrics = cloneMetrics(emptyMetrics(policy));
  out.turns = turns.length;
  const admittedAll: PodaDelegationRecord[] = [];
  for (const turn of turns) {
    out.recordedRuns += turn.runs.length;
    const simulated = simulateTurn(policy, turn, options);
    out.admittedRuns += simulated.admitted.length;
    out.rejectedRuns += simulated.rejected.length;
    for (const rejected of simulated.rejected) {
      const role = runRole(rejected.record);
      if (role === "work") out.rejectedRoles.work += 1;
      else if (role === "audit") out.rejectedRoles.audit += 1;
      else out.rejectedRoles.other += 1;
      if (rejected.byReservation) out.rejectedByReservation += 1;
      else out.rejectedByTurnLimit += 1;
    }
    out.reservedCreated += simulated.reservedCreated;
    out.reservedConsumed += simulated.reservedConsumed;
    out.reservedWasted += simulated.reservedWasted;
    if (simulated.reservedWasted > 0) out.turnsWithWastedReserve += 1;
    out.reservedPeak = Math.max(out.reservedPeak, simulated.reservedPeak);
    for (const entry of simulated.admitted) {
      const record = entry.record;
      admittedAll.push(record);
      if (isAudit(record)) out.admittedAudits += 1;
      const tokens = spentBy(record);
      if (tokens === null) out.tokenUnknownRuns += 1;
      else out.tokensKnown += tokens;
      const cost = costByRecord.get(record);
      if (cost && cost.kind !== "unknown" && finite(cost.usd)) out.costKnownUsd += cost.usd;
      else out.costUnknownRuns += 1;
      if (finite(record.durationMs) && record.durationMs >= 0) out.durationKnownMs += record.durationMs;
      else out.durationUnknownRuns += 1;
    }
    const admitted = simulated.admitted;
    const writingEntries = admitted.filter(({ record }) => isWriting(record));
    out.writingWorks += writingEntries.length;
    for (const entry of writingEntries) {
      const work = entry.record;
      const later = admitted.filter(({ record, index }) => index > entry.index);
      const laterAudits = later.filter(({ record }) => isAudit(record));
      const covered = laterAudits.some(({ record }) => auditCovers(work, record));
      if (!covered) {
        out.pendingAudits += 1;
        if (laterAudits.length > 0) out.pendingWithUnprovenAudit += 1;
      }
      const verified = Boolean(work.runId && verifiedIds.has(work.runId));
      const quality = classifyQuality({ work, turnAdmitted: admitted, afterIndex: entry.index, verified });
      out.quality[quality] += 1;
    }
    // Rework: writing works admitted after an admitted audit that reported problems in the same turn.
    const defectAuditIndexes = admitted.filter(({ record }) => isAudit(record) && hasDefects(record)).map(({ index }) => index);
    const reworkEntries = writingEntries.filter(({ index }) => defectAuditIndexes.some((auditIndex) => index > auditIndex));
    out.reworkJobs += reworkEntries.length;
    for (const entry of reworkEntries) {
      const laterAudits = admitted.filter(({ record, index }) => index > entry.index && isAudit(record));
      if (laterAudits.some(({ record }) => auditCovers(entry.record, record))) out.reworkReaudited += 1;
      else if (laterAudits.length > 0) out.reworkLaterAuditUnproven += 1;
      else out.reworkNoLaterAudit += 1;
    }
    // Rejected writing works that came after a defect audit would have been corrections that did not fit.
    const admittedIndexes = new Set(admitted.map(({ index }) => index));
    const lastDefectAdmitted = admitted.filter(({ record }) => isAudit(record) && hasDefects(record)).reduce((max, { index }) => Math.max(max, index), -1);
    for (const rejected of simulated.rejected) {
      if (isWriting(rejected.record) && rejected.index > lastDefectAdmitted && !admittedIndexes.has(rejected.index)) out.reworkRejected += 1;
    }
  }
  // Recalculate cost sum without floating drift only at the end.
  out.costKnownUsd = Math.round(out.costKnownUsd * 1e6) / 1e6;
  return out as PolicyMetrics;
}

type MutableMetrics = { -readonly [K in keyof PolicyMetrics]: K extends "quality" ? Mutable<PolicyQuality> : K extends "rejectedRoles" ? Mutable<RoleCounts> : PolicyMetrics[K] };
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
function cloneMetrics(metrics: PolicyMetrics): MutableMetrics {
  return {
    ...metrics,
    rejectedRoles: { ...metrics.rejectedRoles },
    quality: { ...metrics.quality },
  };
}

function emptyGaps(): ReserveShadowGaps {
  return {
    records: 0,
    runs: 0,
    startedRuns: 0,
    notStartedRuns: 0,
    turnsWithStartedRuns: 0,
    turnsWithoutTurnRecord: 0,
    startedWithoutStartedAt: 0,
    orderingFromCompletionTime: 0,
    startedWithoutOutcomeField: 0,
    nonStandardParents: 0,
    runsWithoutDuration: 0,
    runsWithoutTokens: 0,
    runsWithoutAccounting: 0,
    runsWithoutCost: 0,
    runsWithoutChangedField: 0,
    writingRuns: 0,
    writingWithChangedEmpty: 0,
    writingWithoutChangedField: 0,
    writingWithFileHashes: 0,
    changedSizeKnown: 0,
    audits: 0,
    auditsWithExplicitCoverageLink: 0,
    auditsWithEvidenceHashes: 0,
    auditsWithoutCoverageLink: 0,
    limitRefusalAnnotations: 0,
  };
}

function buildGaps(history: readonly PodaDelegationRecord[], turnGaps: ReturnType<typeof turnsOf>["gaps"], options: ReserveShadowOptions, costByRecord: ReadonlyMap<PodaDelegationRecord, ReturnType<typeof costParts>[number]["cost"]>): ReserveShadowGaps {
  const runs = history.filter((record) => record.kind === "run");
  const writing = runs.filter((record) => started(record) && isWriting(record));
  const audits = runs.filter((record) => started(record) && isAudit(record));
  const explicitLink = audits.filter((audit) => Boolean(audit.audited) || (audit.reviewed?.length ?? 0) > 0 || Object.keys(audit.attributed ?? {}).length > 0).length;
  const withHashes = audits.filter((audit) => Object.keys(audit.evidence?.hashes ?? {}).length > 0).length;
  return {
    ...emptyGaps(),
    ...turnGaps,
    runsWithoutCost: runs.filter((record) => started(record) && costByRecord.get(record)?.kind === "unknown").length,
    writingRuns: writing.length,
    writingWithChangedEmpty: writing.filter((record) => Array.isArray(record.changed) && record.changed.length === 0).length,
    writingWithoutChangedField: writing.filter((record) => record.changed === undefined).length,
    writingWithFileHashes: writing.filter((record) => record.changed?.length && record.fileHashes).length,
    changedSizeKnown: writing.filter((record) => finite(options.changedSizeOf?.(record))).length,
    audits: audits.length,
    auditsWithExplicitCoverageLink: explicitLink,
    auditsWithEvidenceHashes: withHashes,
    auditsWithoutCoverageLink: audits.filter((audit) => !(Boolean(audit.audited) || (audit.reviewed?.length ?? 0) > 0 || Object.keys(audit.attributed ?? {}).length > 0 || Object.keys(audit.evidence?.hashes ?? {}).length > 0)).length,
    limitRefusalAnnotations: history.filter((record) => record.limitHit !== undefined).length,
  };
}

/**
 * Measures the three policies over the record. Pure: keeps no record, returns only aggregate counts, known sums and gaps; it
 * never puts a path, an account, a model or a task text in the result.
 */
export function measureReserveShadow(history: readonly PodaDelegationRecord[], options: ReserveShadowOptions = {}): ReserveShadowMeasure {
  const grouped = turnsOf(history);
  const book = options.priceBook ?? NO_PRICE;
  const runs = history.filter((record) => record.kind === "run");
  const parts = costParts(runs, history, book);
  const costByRecord = new Map<PodaDelegationRecord, ReturnType<typeof costParts>[number]["cost"]>();
  for (const part of parts) costByRecord.set(part.record, part.cost);
  const gaps = buildGaps(history, grouped.gaps, options, costByRecord);
  const policies = {} as Record<ReservePolicyName, PolicyMetrics>;
  const normal = {} as Record<ReservePolicyName, PolicyMetrics>;
  const longMission = {} as Record<ReservePolicyName, PolicyMetrics>;
  const normalTurns = grouped.turns.filter((turn) => !turn.longMission);
  const longTurns = grouped.turns.filter((turn) => turn.longMission);
  for (const policy of RESERVE_POLICIES) {
    // Each policy's admitted history feeds the same evidence chain: an audit that would not fit cannot verify anything.
    const simulatedAdmitted = new Set<PodaDelegationRecord>();
    for (const turn of grouped.turns) for (const entry of simulateTurn(policy, turn, options).admitted) simulatedAdmitted.add(entry.record);
    const admittedHistory = history.filter((record) => record.kind !== "run" || simulatedAdmitted.has(record));
    const stages = runStages(admittedHistory);
    const verifiedIds = new Set([...stages.values()].filter((stage) => stage.verified).map((stage) => stage.runId));
    policies[policy] = metricsForPolicy(policy, grouped.turns, history, options, costByRecord, verifiedIds);
    normal[policy] = metricsForPolicy(policy, normalTurns, history, options, costByRecord, verifiedIds);
    longMission[policy] = metricsForPolicy(policy, longTurns, history, options, costByRecord, verifiedIds);
  }
  return { policies, normal, longMission, gaps, longMissionTurns: grouped.longMissionTurns, normalTurns: grouped.normalTurns };
}
