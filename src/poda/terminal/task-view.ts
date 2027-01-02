/**
 * What the recent tasks cost and how sure their result is, for /resultados. Pure view over the record: no model is called, and
 * what is missing is said.
 */
import { costBreakdown, costParts, once, recordsOfTask, sharedPriceBook, type CostBreakdown, type CostFunction, type CostRow, type PriceBook, type RecoveryReason } from "./costs.js";
import { outcomeOf, type PodaDelegationRecord, type PodaRunOutcome } from "./delegations.js";
import { DAY_MS, defectsByRun, observationFromOptions, ranSlotOf, roleOf, runStages, testChecksOf, type EvidenceStageOptions, type RunStageInfo } from "./learning.js";
import { shortDuration, shortTurnTokens, wrapped } from "./results.js";
import { sourceOf, tasksOf, type AccountUse, type QuotaUse } from "./spend.js";
import { decideVerification, normVerificationFile, type VerificationAuditInput, type VerificationTestInput, type VerificationVerdict } from "./verification-decision.js";

const WINDOW_DAYS = 7;
const RECENT = 6;
const MAX_JOBS = 12;

const FUNCTIONS: Readonly<Record<CostFunction, string>> = { orchestrator: "Orquestador", explore: "Exploración", design: "Diseño", arch: "Arquitectura", work: "Implementación", audit: "Auditorías", other: "Otros agentes", aux: "Auxiliares" };
const REASONS: Readonly<Record<RecoveryReason, string>> = { failed: "fallidos", retry: "reintentos", correction: "correcciones tuyas" };
const OUTCOMES: Readonly<Record<PodaRunOutcome, string>> = { finished: "terminó", incomplete: "a medias", failed: "falló", stopped: "detenido", not_started: "no arrancó", unknown: "final sin saberse" };
const LEGEND = [
	"≥ mínimo conocido, falta algo · ~ incluye estimación · sin signo, informado por la CLI · — sin dato",
	"entrada: sin caché · leída, escrita: caché · % trab.: tokens de trabajo (entrada, escrita y salida)",
	"n: trabajos · bloqueó: el orquestador solo esperaba eso",
];

// ------------------------------------------------------------ a task and how sure its result is

export type TaskState = "finished" | "failed" | "cancelled" | "open";
/** What backs the result: an agent's own word is none of these. */
export type TaskEvidence = "audited" | "tested" | "tests_failed" | "problems" | "unverified" | "nothing_changed";

export interface TaskSummary {
	readonly id: string;
	readonly records: readonly PodaDelegationRecord[];
	readonly startedAt: number;
	readonly turns: number;
	readonly runs: number;
	/** Time of its turns; null when none was recorded. */
	readonly wallMs: number | null;
	readonly state: TaskState;
	readonly evidence: TaskEvidence;
	readonly verdict: VerificationVerdict;
	readonly problems: number;
}

const startOf = (record: PodaDelegationRecord): number => {
	const started = Date.parse(record.startedAt ?? "");
	return Number.isFinite(started) ? started : Date.parse(record.at) - (record.turn?.wallMs ?? record.durationMs ?? 0);
};

/**
 * Pure projection of a task's summary: computes the task verdict ONCE via `decideVerification` (#872),
 * reusing the precomputed `stages` map instead of recomputing per task or per detail view.
 */
function summarize(
	id: string,
	records: readonly PodaDelegationRecord[],
	history: readonly PodaDelegationRecord[],
	stageOptions: EvidenceStageOptions,
	stages: ReadonlyMap<string, RunStageInfo>,
): TaskSummary {
	const turns = records.filter((record) => record.kind === "turn");
	const runs = records.filter((record) => record.kind === "run" && outcomeOf(record) !== "not_started");
	const last = turns[turns.length - 1];
	const state: TaskState = !last?.turn || last.turn.unfinished === "working" ? "open" : last.turn.cancelled ? "cancelled" : last.turn.ok ? "finished" : "failed";

	const defects = defectsByRun(history);
	const wrote = runs.filter((run) => run.wrote === true && (run.changed?.length ?? 0) > 0);
	const edits = records.filter((record) => record.kind === "direct" && (record.direct === "edit" || record.direct === "undo") && record.ok !== false);
	const problems = wrote.reduce((sum, run) => sum + (defects.get(run.runId ?? "") ?? 0), 0) + records.reduce((sum, record) => sum + (record.orchestrator ?? 0), 0);
	const corrected = records.some((record) => record.kind === "correction" && record.parent === last?.parent);

	const writeRecords = [...wrote, ...edits].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	const lastChangeMs = Math.max(...writeRecords.map((record) => Date.parse(record.at)), Number.NEGATIVE_INFINITY);
	const changedByKey = new Map<string, string>();
	const leftHashes: Record<string, string> = {};
	const laterChanges: { readonly file: string; readonly atMs: number }[] = [];
	let taskProject: string | undefined;
	for (const record of writeRecords) {
		if (!taskProject && record.project) taskProject = record.project;
		const atMs = Date.parse(record.at);
		const files = [...(record.changed ?? []), ...(record.file ? [record.file] : [])];
		for (const file of files) {
			const k = normVerificationFile(file);
			changedByKey.set(k, file);
			const h = record.fileHashes?.[file];
			if (h !== undefined) leftHashes[file] = h;
			else delete leftHashes[file];
			if (Number.isFinite(atMs)) laterChanges.push({ file, atMs });
		}
	}

	const wroteIds = new Set(wrote.flatMap((run) => (run.runId ? [run.runId] : [])));
	const problemTimes = history
		.filter((record) => {
			if (record.attributed && Object.entries(record.attributed).some(([runId, count]) => count > 0 && wroteIds.has(runId))) return true;
			return Boolean(record.audited && wroteIds.has(record.audited) && (record.defects ?? 0) > 0);
		})
		.map((record) => Date.parse(record.at));
	for (const record of records) if ((record.orchestrator ?? 0) > 0) problemTimes.push(Date.parse(record.at));
	const lastProblemAtMs = problemTimes.filter(Number.isFinite).reduce((latest, at) => Math.max(latest, at), Number.NEGATIVE_INFINITY);

	const taskHasNewEvidence = wrote.some((run) => run.fileEvidence !== undefined);
	const isLegacy = !taskHasNewEvidence;

	// Collect factual inventory blocks from task runs.
	let incomplete = false;
	const captureReasons: string[] = [];
	const reasonDetails: string[] = [];
	let sensitiveChanged = 0;
	const gitProtectedChanged: string[] = [];
	const nestedReposChanged: string[] = [];
	let unconfirmedStop = false;
	const generatedChanged: string[] = [];
	const operative: string[] = [];
	const operativeChanged: string[] = [];
	let unattributedCount = 0;
	let sensitiveCheckedByMetadata = 0;
	for (const run of runs) {
		const fe = run.fileEvidence;
		if (!fe) continue;
		if (!fe.complete || fe.state === "no_evidence") incomplete = true;
		if (fe.reasons?.length) captureReasons.push(...fe.reasons);
		if (fe.reasonDetails?.length) reasonDetails.push(...fe.reasonDetails);
		if (fe.sensitiveChanged) sensitiveChanged += fe.sensitiveChanged;
		if (fe.gitProtectedChanged?.length) gitProtectedChanged.push(...fe.gitProtectedChanged);
		if (fe.nestedReposChanged?.length) nestedReposChanged.push(...fe.nestedReposChanged);
		if (fe.reasons?.includes("unconfirmed_stop")) unconfirmedStop = true;
		if (fe.generatedChanged?.length) generatedChanged.push(...fe.generatedChanged);
		if (fe.operative?.length) operative.push(...fe.operative);
		if (fe.operativeChanged?.length) operativeChanged.push(...fe.operativeChanged);
		if (fe.unattributedCount) unattributedCount += fe.unattributedCount;
		if (fe.sensitiveCheckedByMetadata) sensitiveCheckedByMetadata = Math.max(sensitiveCheckedByMetadata, fe.sensitiveCheckedByMetadata);
	}

	// Any failed/incomplete/stopped writing run means the task has an unresolved failed write.
	const hasUnverifiedFailedWrite = wrote.some((run) => {
		const info = run.runId ? stages.get(run.runId) : undefined;
		return info !== undefined && info.outcome !== "finished";
	});

	// Collect clean conclusive audits that reviewed any of this task's runs.
	const taskAudits: VerificationAuditInput[] = [];
	for (const audit of history) {
		if (audit.kind !== "run" || !audit.clean || outcomeOf(audit) !== "finished") continue;
		if (audit.verdict === "partial" || audit.verdict === "inconclusive" || audit.verdict === "blocked") continue;
		if (roleOf(ranSlotOf(audit) ?? "") !== "audit") continue;
		const linked = Boolean(
			(audit.audited && wroteIds.has(audit.audited)) ||
			(audit.reviewed && audit.reviewed.some((rid) => wroteIds.has(rid))),
		);
		if (!linked) continue;
		const afe = audit.fileEvidence;
		const treeUnchangedDuring = afe
			? (audit.changed?.length ?? 0) === 0 &&
				(afe.sensitiveChanged ?? 0) === 0 &&
				(afe.gitProtectedChanged?.length ?? 0) === 0 &&
				(afe.nestedReposChanged?.length ?? 0) === 0
			: true;
		const ownEvidenceComplete = Boolean(
			afe && afe.complete && !afe.blocksVerification && afe.state !== "no_evidence" && typeof audit.evidence?.treeDigest === "string",
		);
		taskAudits.push({
			runId: audit.runId ?? `audit-${audit.at}`,
			atMs: Date.parse(audit.at) || 0,
			clean: true,
			conclusive: true,
			coverage: audit.evidence ? audit.evidence.coverage : "none",
			files: audit.evidence?.files ?? [],
			...(audit.evidence?.hashes ? { hashes: audit.evidence.hashes } : {}),
			...(audit.evidence?.treeDigest ? { treeDigest: audit.evidence.treeDigest } : {}),
			...(audit.evidence?.pathsDigest ? { pathsDigest: audit.evidence.pathsDigest } : {}),
			ownEvidenceComplete,
			treeUnchangedDuring,
			noWritersDuring: audit.exclusive !== false,
			...(audit.project ? { project: audit.project } : {}),
			...(isLegacy ? { legacy: true } : {}),
		});
	}

	// Tests from this task's records AND later direct tests on the same project in history.
	const allTestRecords = testChecksOf(history, stageOptions.events, stageOptions.project);
	const taskTests: VerificationTestInput[] = allTestRecords
		.filter((t) => Date.parse(t.at) >= lastChangeMs)
		.map((t) => ({
			name: t.name,
			atMs: Date.parse(t.at) || 0,
			ok: t.ok,
			scope: t.scope,
			...(t.revision ? { revision: t.revision } : {}),
			...(t.treeDigest ? { treeDigest: t.treeDigest } : {}),
			...(t.pathsDigest ? { pathsDigest: t.pathsDigest } : {}),
			...(t.evidenceComplete !== undefined ? { ownEvidenceComplete: t.evidenceComplete && t.blocksVerification !== true } : {}),
			...(t.treeUnchangedDuring !== undefined ? { treeUnchangedDuring: t.treeUnchangedDuring } : {}),
			...(t.noWritersDuring !== undefined ? { noWritersDuring: t.noWritersDuring } : {}),
			...(t.project ? { project: t.project } : {}),
			...(isLegacy ? { legacy: true } : {}),
		}));

	const fixedAfterProblems = lastProblemAtMs > Number.NEGATIVE_INFINITY && lastChangeMs > lastProblemAtMs;

	const verdict = decideVerification({
		subject: {
			kind: "task",
			id,
			...(taskProject ? { project: taskProject } : {}),
			atMs: Number.isFinite(lastChangeMs) ? lastChangeMs : 0,
			wrote: wrote.length + edits.length > 0,
			legacy: isLegacy,
			fixedAfterProblems,
		},
		changes: {
			files: [...changedByKey.values()],
			known: true,
			...(Object.keys(leftHashes).length > 0 ? { leftHashes } : {}),
			...(laterChanges.length > 0 ? { laterChanges } : {}),
			...(edits.length > 0 ? { allowUnrecordedLeftForTests: true } : {}),
		},
		inventory: {
			incomplete,
			...(captureReasons.length > 0 ? { captureReasons } : {}),
			...(reasonDetails.length > 0 ? { reasonDetails } : {}),
			sensitiveChanged,
			gitProtectedChanged,
			nestedReposChanged,
			unconfirmedStop,
			generatedChanged,
			operative,
			operativeChanged,
			unattributedCount,
			sensitiveCheckedByMetadata,
		},
		audits: taskAudits,
		tests: taskTests,
		defects: {
			count: problems,
			corrected,
			...(lastProblemAtMs > Number.NEGATIVE_INFINITY ? { lastProblemAtMs } : {}),
		},
		observation: observationFromOptions(stageOptions),
	});

	// Project TaskEvidence strictly from the authoritative verdict (zero re-deciding).
	const evidence: TaskEvidence =
		verdict.state === "unchanged" ? "nothing_changed"
		: verdict.state === "failed"
			? verdict.reasons.includes("test_failed") ? "tests_failed" : "problems"
		: verdict.state === "verified" || verdict.state === "legacy"
			? hasUnverifiedFailedWrite ? "unverified" : verdict.provedBy === "audit" ? "audited" : "tested"
		: "unverified";

	return {
		id, records, state, evidence, verdict, problems,
		startedAt: Math.min(...records.map(startOf).filter(Number.isFinite)),
		turns: turns.length,
		runs: new Set(runs.map((run) => run.runId ?? run)).size,
		wallMs: turns.some((turn) => turn.turn?.unfinished !== "working") ? turns.reduce((sum, turn) => sum + (turn.turn?.wallMs ?? 0), 0) : null,
	};
}

/** The last tasks, newest first. Computes run verdicts ONCE across all listed tasks (#872). */
export function recentTasks(
	history: readonly PodaDelegationRecord[],
	limit = RECENT,
	stageOptions: EvidenceStageOptions = {},
	precomputedStages?: ReadonlyMap<string, RunStageInfo>,
): TaskSummary[] {
	const tasks = tasksOf(history);
	const last = new Map<string, number>();
	history.forEach((record, index) => {
		if (!record.parent || (record.kind !== "run" && record.kind !== "turn")) return;
		const id = tasks.get(record.parent) ?? record.parent;
		last.set(id, index);
	});
	const stages = precomputedStages ?? runStages(history, stageOptions);
	return [...last].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => summarize(id, recordsOfTask(history, id), history, stageOptions, stages));
}

function resultText(task: TaskSummary): string {
	const state = { finished: "terminada", failed: "falló", cancelled: "cancelada", open: "sin cierre registrado" }[task.state];
	const legacySuffix = task.verdict.state === "legacy" ? " (regla anterior)" : "";
	const evidence = {
		audited: `auditada sin problemas${legacySuffix}`,
		tested: `sus pruebas pasan${legacySuffix}`,
		tests_failed: "sus pruebas fallan",
		problems: task.problems > 0 ? `con ${task.problems} ${task.problems === 1 ? "problema" : "problemas"}` : "la corregiste",
		unverified: task.verdict.state === "unverified_now"
			? task.verdict.label
			: task.verdict.state === "stale"
				? `sin verificar (${task.verdict.label})`
				: task.verdict.state === "blocked"
					? task.verdict.label
					: "sin verificar",
		nothing_changed: "sin cambios que verificar",
	}[task.evidence];
	const opNote = task.verdict.scope.operativeChanged.length > 0
		? ` · operativo fuera del código: ${task.verdict.scope.operativeChanged.join(", ")} (cambió)`
		: task.verdict.scope.operative.length > 0
			? ` · operativo fuera del código: ${task.verdict.scope.operative.join(", ")}`
			: "";
	return `${state}, ${evidence}${opNote}`;
}

// ------------------------------------------------------------ figures

const decimals = (value: number, digits: number): string => value.toFixed(digits).replace(".", ",");

function amount(value: number): string {
	return value === 0 ? "$0" : value < 0.001 ? "<$0,001" : `$${decimals(value, value >= 1 ? 2 : 3)}`;
}

/** Money with how sure it is in front. */
function money(row: Pick<CostRow, "usd" | "estimatedUsd" | "atLeast" | "unpriced">): string {
	if (row.usd === null) return "sin dato";
	return `${row.atLeast || row.unpriced > 0 ? "≥" : row.estimatedUsd > 0 ? "~" : ""}${amount(row.usd)}`;
}

const share = (value: number | null): string => (value === null ? "—" : `${decimals(value, 1).replace(/,0$/, "")} %`);

const known = (values: readonly (number | null | undefined)[]): number | null => {
	const found = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
	return found.length > 0 ? found.reduce((sum, value) => sum + value, 0) : null;
};
const tokens = (value: number | null): string => (value === null ? "—" : shortTurnTokens(value));
const time = (ms: number | null): string => (ms === null ? "—" : shortDuration(ms));

const HEAD = ["", "costo", "% costo", "entrada", "salida", "leída", "escrita", "% trab.", "n", "tiempo", "bloqueó"];
const WIDTHS = [22, 9, 8, 8, 8, 8, 8, 8, 5, 8, 8];

function cells(values: readonly string[]): string {
	return values.map((value, index) => (index === 0 ? value.slice(0, WIDTHS[0]!).padEnd(WIDTHS[0]!) : value.padStart(WIDTHS[index]!))).join("").trimEnd();
}

function table(title: string, rows: readonly CostRow[], nameOf: (key: string) => string): string[] {
	if (rows.length === 0) return [];
	return [cells([title, ...HEAD.slice(1)]), ...rows.map((row) => cells([`  ${nameOf(row.key)}`, row.usd === null ? "—" : money(row), share(row.share), tokens(row.newInput), tokens(row.output), tokens(row.cacheRead), tokens(row.cacheWrite), share(row.workShare), String(row.jobs), time(row.ms), time(row.blockedMs)]))];
}

/** Each kind of token by its name, and the two sums that are made of them: work, and everything that went in. */
function tokenTotals({ total }: CostBreakdown): string[] {
	const parts = ([["entrada nueva", total.newInput], ["caché leída", total.cacheRead], ["caché escrita", total.cacheWrite], ["salida", total.output]] as const).flatMap(([name, value]) => (value === null ? [] : [`${name} ${tokens(value)}`]));
	if (parts.length === 0) return [];
	return wrapped("Tokens       ", `${parts.join(" · ")} · trabajo ${tokens(known([total.newInput, total.cacheWrite, total.output]))} (nueva, escrita y salida) · entrada total ${tokens(known([total.newInput, total.cacheRead, total.cacheWrite]))} (nueva, leída y escrita)`);
}

/** The total in one line: what the orchestrator spent itself, and what its agents did. */
function split(cost: CostBreakdown): string[] {
	if (cost.total.usd === null) return [];
	const rows = (keep: (key: string) => boolean): Pick<CostRow, "usd" | "estimatedUsd" | "atLeast" | "unpriced"> | null => {
		const found = cost.byFunction.filter((row) => keep(row.key));
		return found.length === 0 ? null : { usd: known(found.map((row) => row.usd)), estimatedUsd: known(found.map((row) => row.estimatedUsd)) ?? 0, atLeast: found.some((row) => row.atLeast), unpriced: known(found.map((row) => row.unpriced)) ?? 0 };
	};
	const parts = ([["orquestador", (key) => key === "orchestrator"], ["agentes", (key) => key !== "orchestrator" && key !== "aux"], ["auxiliares", (key) => key === "aux"]] as const satisfies readonly (readonly [string, (key: string) => boolean])[]).flatMap(([name, keep]) => {
		const row = rows(keep);
		return row ? [`${name} ${money(row)}`] : [];
	});
	return wrapped("Reparto      ", `${money(cost.total)} = ${parts.join(" + ")}`);
}

/** Real time of the turns, and how much of it the orchestrator only waited for agents. */
function waiting(records: readonly PodaDelegationRecord[]): string[] {
	const all = once(records).flatMap((record) => (record.kind === "turn" && record.turn ? [record.turn] : []));
	const turns = all.filter((turn) => typeof turn.usage?.times?.waitingMs === "number");
	if (turns.length === 0) return [];
	// The turns that did not measure it are in the time of the orchestrator's row and not here.
	const apart = all.length - turns.length;
	const rest = (known(all.map((turn) => turn.wallMs)) ?? 0) - (known(turns.map((turn) => turn.wallMs)) ?? 0);
	const missing = apart === 0 ? "" : `, en ${turns.length} de ${all.length} turnos: ${apart === 1 ? "el otro" : `los otros ${apart}`}, de ${shortDuration(rest)}, no ${apart === 1 ? "midió" : "midieron"} la espera`;
	const waited = known(turns.map((turn) => turn.usage!.times.waitingMs)) ?? 0;
	const whole = known(turns.map((turn) => turn.wallMs)) ?? 0;
	return wrapped("Espera       ", `el orquestador estuvo parado esperando agentes ${shortDuration(waited)} de ${shortDuration(whole)}${whole > 0 ? ` (${Math.round((waited / whole) * 100)} %)` : ""}${missing}`);
}

function coverage(cost: CostBreakdown): string {
	const { total } = cost;
	if (total.usd === null) return `sin costo conocido en ${total.jobs} ${total.jobs === 1 ? "trabajo" : "trabajos"}`;
	// An estimate of a record that kept no price changes when the lists do.
	const today = total.todayUsd === 0 ? "" : total.todayUsd === total.estimatedUsd ? " con tarifa de hoy" : ` (${amount(total.todayUsd)} con tarifa de hoy)`;
	const parts = [money(total), `informado ${amount(Math.max(0, total.usd - total.estimatedUsd))}`, `estimado ${amount(total.estimatedUsd)}${today}`];
	parts.push(total.unpriced > 0 ? `faltan ${total.unpriced} de ${total.jobs} trabajos, sin cifras de su CLI o sin precio` : "todos los trabajos con costo");
	return parts.join(" · ");
}

function recovery(cost: CostBreakdown, records: readonly PodaDelegationRecord[] = []): string {
	const incomplete = records.filter((record) => record.kind === "run" && outcomeOf(record) === "incomplete").length;
	const relays = records.filter((record) => record.kind === "run" && record.retry?.relayFrom).length;
	const apart = [incomplete ? `${incomplete} a medias` : null, relays ? `${relays} ${relays === 1 ? "relevo" : "relevos"}` : null].filter(Boolean);
	const extra = apart.length > 0 ? ` · ${apart.join(", ")}` : "";
	if (cost.recovery.jobs === 0) return `sin fallos, reintentos o correcciones registrados (corrección = la tuya)${extra}`;
	const reasons = cost.recoveryByReason.map((row) => `${REASONS[row.key as RecoveryReason]} ${money(row)}`).join(", ");
	return `${money(cost.recovery)} en ${cost.recovery.jobs} ${cost.recovery.jobs === 1 ? "trabajo" : "trabajos"} (${reasons}) · ya está dentro del total${extra}`;
}

const GROUP_NAMES: Readonly<Record<string, string>> = { "antigravity:gemini-models": "antigravity (Gemini)", "antigravity:claude-and-gpt-models": "antigravity (Claude y GPT)" };
const groupName = (group: string): string => GROUP_NAMES[group] ?? group;
const WINDOWS: Readonly<Record<string, string>> = { week: "semana", month: "mes", balance: "saldo" };

function use(value: QuotaUse, incomplete: boolean): string {
	const unit = (figure: number): string => (value.unit === "percent" ? `${decimals(figure, 2).replace(/,?0+$/, "") || "0"} %` : value.unit === "usd" ? amount(figure) : `${decimals(figure, 3)} créditos`);
	if (value.kind === "unknown") return value.why === "renewed" ? "sin dato (se renovó)" : "sin dato";
	if (value.kind === "below") return `menos de ${unit(value.step)}${incomplete ? ", con partes sin leer" : ""}`;
	const how = value.kind === "shared" ? "compartido con otro trabajo" : value.kind === "estimated" ? "aproximado" : "observado";
	return `${unit(value.amount ?? 0)} ${how}${incomplete ? ", parcial" : ""}`;
}

function accounts(cost: CostBreakdown, records: readonly PodaDelegationRecord[]): string[] {
	const cash = [...cost.cash].map(([group, value]) => `${groupName(group)} ${use(value, value.incomplete)}`);
	const quota = [...cost.quota].map(([group, windows]) => `${groupName(group)} ${Object.entries(windows).map(([name, value]: [string, AccountUse]) => `${WINDOWS[name] ?? name} ${use(value, value.incomplete)}`).join(", ")}`);
	const read = new Set([...cost.cash.keys(), ...cost.quota.keys()]);
	const unread = new Set<string>();
	for (const record of records) {
		if (record.kind !== "run" && record.kind !== "turn") continue;
		const source = outcomeOf(record) === "not_started" && record.kind === "run" ? null : sourceOf(record);
		if (source && !read.has(source.group)) unread.add(groupName(source.group));
	}
	return [
		...wrapped("Dinero real  ", cash.length > 0 ? cash.join(" · ") : "ninguna cuenta de pago por uso lo mostró"),
		...wrapped("Suscripción  ", quota.length > 0 ? quota.join(" · ") : "sin lecturas"),
		...(unread.size > 0 ? wrapped("Sin lectura  ", `${[...unread].join(", ")} · cobertura parcial`) : []),
	];
}

function mainModel(cost: CostBreakdown): string[] {
	const { main } = cost;
	if (!main) return [];
	return wrapped("Principal    ", `${main.key}, en todas sus funciones: ${share(main.share)} del costo conocido y ${share(main.workShare)} de los tokens de trabajo`);
}

const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
function when(ms: number): string {
	if (!Number.isFinite(ms)) return "sin fecha";
	const date = new Date(ms);
	const two = (value: number): string => String(value).padStart(2, "0");
	return `${date.getDate()} ${MONTHS[date.getMonth()]} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

// ------------------------------------------------------------ the two screens

/** The cost of the last week by function, and the recent tasks to open. */
export function tasksSummary(history: readonly PodaDelegationRecord[], nowMs: number, book: PriceBook = sharedPriceBook(), stageOptions: EvidenceStageOptions = {}): string {
	const week = history.filter((record) => {
		const age = nowMs - Date.parse(record.at);
		return age >= 0 && age <= WINDOW_DAYS * DAY_MS;
	});
	const tasks = recentTasks(history, RECENT, stageOptions);
	if (tasks.length === 0) return "COSTO Y TAREAS · todavía no hay tareas registradas";
	const cost = costBreakdown(week, history, book);
	return [
		`COSTO · últimos ${WINDOW_DAYS} días, equivalente de API: no es lo que cobró tu plan`,
		...wrapped("Total        ", coverage(cost)),
		...split(cost),
		...tokenTotals(cost),
		...waiting(week),
		...table("Función", cost.byFunction, (key) => FUNCTIONS[key as CostFunction]),
		...wrapped("Recuperación ", recovery(cost, week)),
		...mainModel(cost),
		"TAREAS RECIENTES · /resultados <número> abre su desglose",
		...tasks.map((task, index) => {
			const counts = [task.wallMs === null ? null : shortDuration(task.wallMs), task.turns > 1 ? `${task.turns} turnos` : null, `${task.runs} ${task.runs === 1 ? "agente" : "agentes"}`].filter(Boolean).join(" · ");
			return `${String(index + 1).padStart(2)}  ${when(task.startedAt).padEnd(13)} ${money(costBreakdown(task.records, history, book).total).padStart(9)}  ${counts} · ${resultText(task)}`;
		}),
		...LEGEND,
	].join("\n");
}

/** Everything about one of the recent tasks: `which` is its number in the list. Computes verdicts ONCE. */
export function taskDetail(history: readonly PodaDelegationRecord[], which: number, book: PriceBook = sharedPriceBook(), stageOptions: EvidenceStageOptions = {}): string | null {
	const stages = runStages(history, stageOptions);
	const task = recentTasks(history, RECENT, stageOptions, stages)[which - 1];
	if (!task) return null;
	const cost = costBreakdown(task.records, history, book);
	const defects = defectsByRun(history);
	const links = task.records.flatMap((record) => (record.kind === "turn" && record.link ? [{ continuation: "continuación", correction: "corrección tuya", retry: "reintento" }[record.link.kind]] : []));
	const jobs = costParts(task.records, history, book).filter((part) => part.record.kind === "run");
	const lines = jobs.slice(0, MAX_JOBS).map((part) => {
		const { record } = part;
		const found = defects.get(record.runId ?? "") ?? 0;
		const audits = record.verdict || record.audited || record.attributed ? (record.verdict === "clean" || record.clean ? "no encontró problemas" : (record.defects ?? 0) > 0 ? `encontró ${record.defects}` : null) : null;
		const outcome = outcomeOf(record);
		const relay = record.retry ? (record.retry.relayFrom ? `relevo de ${record.retry.relayFrom}` : "reintento") : null;
		const stage = record.runId ? stages.get(record.runId) : undefined;
		const v = stage?.verdict;
		const evidenceNote =
			found > 0
				? `auditado: ${found} ${found === 1 ? "problema" : "problemas"}`
				: !v || (v.state === "unchanged" && !v.scope.note) || (v.state === "failed" && outcome !== "finished") || (v.state === "insufficient" && v.covered.length === 0 && !v.scope.note)
					? null
					: v.state === "verified"
						? v.provedBy === "audit"
							? v.scope.note ? `auditado sin problemas (${v.scope.note})` : "auditado sin problemas"
							: v.scope.note ? `sus pruebas pasan (${v.scope.note})` : "sus pruebas pasan"
						: v.state === "legacy"
							? v.provedBy === "audit"
								? "auditado sin problemas (regla anterior)"
								: "sus pruebas pasan (regla anterior)"
							: v.scope.note && !v.label.includes(v.scope.note)
								? `${v.label} (${v.scope.note})`
								: v.label;
		const notes = [
			OUTCOMES[outcome],
			relay,
			outcome === "incomplete" && record.failureOrigin === "provider_or_account" ? "corte del proveedor" : null,
			audits,
			evidenceNote,
		].filter(Boolean);
		return wrapped(`  ${(ranSlotOf(record) ?? "?").padEnd(10)} `, `${part.model || "modelo sin dato"} · ${part.ms === null ? "tiempo sin dato" : shortDuration(part.ms)}${record.waited ? ` (bloqueó ${shortDuration(record.waited.ms)})` : ""} · ${money({ usd: part.cost.usd, estimatedUsd: part.cost.kind === "estimated" ? 1 : 0, atLeast: part.cost.atLeast === true, unpriced: 0 })} · ${notes.join(", ")}`);
	});
	return [
		`TAREA ${which} · ${when(task.startedAt)} · ${resultText(task)}`,
		...wrapped("Turnos       ", `${task.turns}${links.length > 0 ? ` (${links.join(", ")})` : ""} · ${task.wallMs === null ? "tiempo sin dato" : `${shortDuration(task.wallMs)} de trabajo`} · los tiempos de abajo se solapan`),
		...wrapped("Costo API    ", coverage(cost)),
		...split(cost),
		...tokenTotals(cost),
		...waiting(task.records),
		...table("Función", cost.byFunction, (key) => FUNCTIONS[key as CostFunction]),
		...table("Modelo", cost.byModel, (key) => key),
		...table("Proveedor", cost.byProvider, (key) => (key === "?" ? "sin dato" : key)),
		...wrapped("Recuperación ", recovery(cost, task.records)),
		...mainModel(cost),
		...accounts(cost, task.records),
		...(lines.length > 0 ? ["Agentes", ...lines.flat()] : []),
		...(jobs.length > MAX_JOBS ? [`  y ${jobs.length - MAX_JOBS} más`] : []),
		...LEGEND,
	].join("\n");
}
