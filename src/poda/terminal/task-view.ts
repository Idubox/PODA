/**
 * What the recent tasks cost and how sure their result is, for /resultados. Pure view over the record: no model is called, and
 * what is missing is said.
 */
import { costBreakdown, costParts, once, recordsOfTask, sharedPriceBook, type CostBreakdown, type CostFunction, type CostRow, type PriceBook, type RecoveryReason } from "./costs.js";
import { outcomeOf, type PodaDelegationRecord, type PodaRunOutcome } from "./delegations.js";
import { DAY_MS, defectsByRun, hashOf, normFile, ranSlotOf, runStages, sawFiles, testChecksOf, testHashProves, testScopeCovers, testScopeIncludes, type TestCheck } from "./learning.js";
import { shortDuration, shortTurnTokens, wrapped } from "./results.js";
import { sourceOf, tasksOf, type AccountUse, type QuotaUse } from "./spend.js";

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
	readonly problems: number;
}

const startOf = (record: PodaDelegationRecord): number => {
	const started = Date.parse(record.startedAt ?? "");
	return Number.isFinite(started) ? started : Date.parse(record.at) - (record.turn?.wallMs ?? record.durationMs ?? 0);
};

/** What verified a run: tests that passed are not an audit, and are not said to be one. */
function provedBy(stages: ReturnType<typeof runStages>, run: PodaDelegationRecord): "audit" | "tests" | null {
	const stage = stages.get(run.runId ?? "");
	return !stage?.verified ? null : stage.label === "verificado (auditado)" ? "audit" : "tests";
}

/** What the whole history says of each run. It goes through all of it: once for a screen, not once for each task. */
interface Judged {
	readonly defects: ReturnType<typeof defectsByRun>;
	readonly stages: ReturnType<typeof runStages>;
}
const judge = (history: readonly PodaDelegationRecord[]): Judged => ({ defects: defectsByRun(history), stages: runStages(history) });

function summarize(id: string, records: readonly PodaDelegationRecord[], history: readonly PodaDelegationRecord[], { defects, stages }: Judged): TaskSummary {
	const turns = records.filter((record) => record.kind === "turn");
	const runs = records.filter((record) => record.kind === "run" && outcomeOf(record) !== "not_started");
	const last = turns[turns.length - 1];
	const state: TaskState = !last?.turn || last.turn.unfinished === "working" ? "open" : last.turn.cancelled ? "cancelled" : last.turn.ok ? "finished" : "failed";

	const wrote = runs.filter((run) => run.wrote === true && (run.changed?.length ?? 0) > 0);
	const edits = records.filter((record) => record.kind === "direct" && (record.direct === "edit" || record.direct === "undo") && record.ok !== false);
	const problems = wrote.reduce((sum, run) => sum + (defects.get(run.runId ?? "") ?? 0), 0) + records.reduce((sum, record) => sum + (record.orchestrator ?? 0), 0);
	// A correction that a later turn of the task took up was dealt with there.
	const corrected = records.some((record) => record.kind === "correction" && record.parent === last?.parent);
	const lastChange = Math.max(...[...wrote, ...edits].map((record) => Date.parse(record.at)), Number.NEGATIVE_INFINITY);
	/** Each file that the task changed, and what the last change left in it when that is known. */
	const left = new Map(
		[...wrote, ...edits]
			.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
			.flatMap((record) => [...(record.changed ?? []), ...(record.file ? [record.file] : [])].map((file) => [normFile(file), hashOf(record.fileHashes, file)] as const)),
	);
	/** As in the stages of a run: a test proves the files it covered, with the content they had when it ran. */
	const checks = testChecksOf(records).filter((check) => Date.parse(check.at) >= lastChange);
	const wasRead = (tested: string | undefined): boolean => tested !== undefined && tested !== "missing" && tested !== "unknown";
	/** The edits of the orchestrator do not say what they left: a test after the last of them read the content that there is. */
	const proves = (tested: string | undefined, hash: string | undefined): boolean => (hash === undefined ? wasRead(tested) : testHashProves(tested, hash));
	const provesScope = (check: TestCheck): boolean => {
		if (check.scope.length === 0) return [...left].every(([file, hash]) => proves(hashOf(check.revision, file), hash));
		return check.scope.every((file) => proves(hashOf(check.revision, file), left.get(file)));
	};
	const coversAll = (check: TestCheck): boolean => [...left].every(([file, hash]) => testScopeCovers(check.scope, file) && proves(hashOf(check.revision, file), hash));
	const activeFailures: TestCheck[] = [];
	let latestFullPassAt = Number.NEGATIVE_INFINITY;
	for (const check of checks) {
		if (!check.ok) {
			const stale = [...left].some(([file, hash]) => {
				if (!testScopeCovers(check.scope, file)) return false;
				const tested = hashOf(check.revision, file);
				// Without both fingerprints nothing says that it failed on another content.
				return tested !== undefined && tested !== "unknown" && hash !== undefined && hash !== "unknown" && tested !== hash;
			});
			if (!stale) activeFailures.push(check);
			continue;
		}
		if (!provesScope(check)) continue;
		if (coversAll(check)) latestFullPassAt = Math.max(latestFullPassAt, Date.parse(check.at));
		for (let index = activeFailures.length - 1; index >= 0; index--) {
			const fail = activeFailures[index]!;
			// As in the stages of a run: another script says nothing of this failure, and what failed with other files has to have seen them.
			if (fail.name === check.name && testScopeIncludes(check.scope, fail.scope) && (check.scope.length > 0 || sawFiles(check.revision, Object.keys(fail.revision ?? {})))) activeFailures.splice(index, 1);
		}
	}
	const testFailed = activeFailures.length > 0;
	const wroteIds = new Set(wrote.flatMap((run) => (run.runId ? [run.runId] : [])));
	const problemTimes = history
		.filter((record) => {
			if (record.attributed && Object.entries(record.attributed).some(([runId, count]) => count > 0 && wroteIds.has(runId))) return true;
			return Boolean(record.audited && wroteIds.has(record.audited) && (record.defects ?? 0) > 0);
		})
		.map((record) => Date.parse(record.at));
	for (const record of records) if ((record.orchestrator ?? 0) > 0) problemTimes.push(Date.parse(record.at));
	const lastProblemAt = problemTimes.filter(Number.isFinite).reduce((latest, at) => Math.max(latest, at), Number.NEGATIVE_INFINITY);
	const testAfterProblems = latestFullPassAt > lastProblemAt;
	const evidence: TaskEvidence =
		corrected ? "problems"
		: wrote.length + edits.length === 0 ? "nothing_changed"
		: testFailed ? "tests_failed"
		: problems > 0 ? (testAfterProblems ? "tested" : "problems")
		: latestFullPassAt > Number.NEGATIVE_INFINITY ? "tested"
		: edits.length === 0 && wrote.every((run) => provedBy(stages, run) !== null) ? (wrote.every((run) => provedBy(stages, run) === "audit") ? "audited" : "tested")
		: "unverified";
	return {
		id, records, state, evidence, problems,
		startedAt: Math.min(...records.map(startOf).filter(Number.isFinite)),
		turns: turns.length,
		runs: new Set(runs.map((run) => run.runId ?? run)).size,
		wallMs: turns.some((turn) => turn.turn?.unfinished !== "working") ? turns.reduce((sum, turn) => sum + (turn.turn?.wallMs ?? 0), 0) : null,
	};
}

/** The last tasks, newest first. A turn that only wrote what PODA predicted is no task yet. */
export function recentTasks(history: readonly PodaDelegationRecord[], limit = RECENT, judged: Judged = judge(history)): TaskSummary[] {
	const tasks = tasksOf(history);
	const last = new Map<string, number>();
	history.forEach((record, index) => {
		if (!record.parent || (record.kind !== "run" && record.kind !== "turn")) return;
		const id = tasks.get(record.parent) ?? record.parent;
		last.set(id, index);
	});
	return [...last].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => summarize(id, recordsOfTask(history, id), history, judged));
}

function resultText(task: TaskSummary): string {
	const state = { finished: "terminada", failed: "falló", cancelled: "cancelada", open: "sin cierre registrado" }[task.state];
	const evidence = {
		audited: "auditada sin problemas",
		tested: "sus pruebas pasan",
		tests_failed: "sus pruebas fallan",
		problems: task.problems > 0 ? `con ${task.problems} ${task.problems === 1 ? "problema" : "problemas"}` : "la corregiste",
		unverified: "sin verificar",
		nothing_changed: "sin cambios que verificar",
	}[task.evidence];
	return `${state}, ${evidence}`;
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
export function tasksSummary(history: readonly PodaDelegationRecord[], nowMs: number, book: PriceBook = sharedPriceBook()): string {
	const week = history.filter((record) => {
		const age = nowMs - Date.parse(record.at);
		return age >= 0 && age <= WINDOW_DAYS * DAY_MS;
	});
	const tasks = recentTasks(history);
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

/** Everything about one of the recent tasks: `which` is its number in the list. */
export function taskDetail(history: readonly PodaDelegationRecord[], which: number, book: PriceBook = sharedPriceBook()): string | null {
	const judged = judge(history);
	const task = recentTasks(history, RECENT, judged)[which - 1];
	if (!task) return null;
	const cost = costBreakdown(task.records, history, book);
	const { defects, stages } = judged;
	const links = task.records.flatMap((record) => (record.kind === "turn" && record.link ? [{ continuation: "continuación", correction: "corrección tuya", retry: "reintento" }[record.link.kind]] : []));
	const jobs = costParts(task.records, history, book).filter((part) => part.record.kind === "run");
	const lines = jobs.slice(0, MAX_JOBS).map((part) => {
		const { record } = part;
		const found = defects.get(record.runId ?? "") ?? 0;
		const audits = record.verdict || record.audited || record.attributed ? (record.verdict === "clean" || record.clean ? "no encontró problemas" : (record.defects ?? 0) > 0 ? `encontró ${record.defects}` : null) : null;
		const outcome = outcomeOf(record);
		const relay = record.retry ? (record.retry.relayFrom ? `relevo de ${record.retry.relayFrom}` : "reintento") : null;
		const notes = [
			OUTCOMES[outcome],
			relay,
			outcome === "incomplete" && record.failureOrigin === "provider_or_account" ? "corte del proveedor" : null,
			audits,
			found > 0 ? `auditado: ${found} ${found === 1 ? "problema" : "problemas"}` : { audit: "auditado sin problemas", tests: "sus pruebas pasan", none: null }[provedBy(stages, record) ?? "none"],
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
