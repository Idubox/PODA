/**
 * PODA terminal — the conversation: the orchestrator of the session, the agents
 * of the fleet, the `/` and `@` menus and the lists to choose from.
 *
 * The text goes to the orchestrator, or to the specialist chosen with `@`,
 * exactly as it was typed.
 */
import { type PodaAgentCall, type PodaAgentInfo, type PodaAgentPort, type PodaAgentReply, resolvePodaAgent } from "./agents.js";
import { runSigns, shortDuration } from "./agent-runs.js";
import { claudeLiveMessagesEnabled, PODA_LIVE_MESSAGES_ENV, PodaTurnOutbox, type PodaHeldMessage, saveClaudeLiveMessagesPreference } from "./user-inbox.js";
import { adviceSummary } from "./advice.js";
import { podaCodeHash, podaScreenBuild, type PodaTurnBuild } from "./build-info.js";
import { evidenceNowOptions, evidenceNowOptionsAsync } from "./evidence-now.js";
import { correctedRun, LATELY_DAYS, learningSummary, readPodaDelegations, roleOf } from "./learning.js";
import { resultsSummary } from "./results.js";
import { taskDetail, tasksSummary } from "./task-view.js";
import { turnComparison } from "./turn-compare.js";
import { readArmario, type ArmarioRecord } from "./armario.js";
import { listArmarioInstructions } from "./armario-broker.js";
import { mochilaSummary, readMochila, removeMochilaItem, userMessageSources } from "./mochila.js";
import { launchForServer, withdrawalNotice, withdrawnSourcesOf, type WithdrawalNoticeServer } from "./source-isolation.js";
import { getIduHome } from "../../config-defaults.js";
import { checkHarnessModelCompatibility, nextAvailableSlotName, parseModelSpec, ROLE_SLOT_DEFAULTS } from "../../fleets.js";
import { redactSecretsInText } from "../../security-scan.js";
import { needHash, outcomeOf, podaHistoryDays, sessionKey, type PodaDelegationLedger, type PodaDelegationRecord, type PodaSessionTotal, type PodaTurnLimit, type PodaTurnRecord } from "./delegations.js";
import { isCorrection, turnLink } from "./intent.js";
import { within } from "./run-stop.js";
import { sharedPriceBook, turnCost as turnCostOf } from "./costs.js";
import { freeToRead, readSpendQuota, spendSource, stepBetween, type PodaAccountReading, type PodaSpendSource } from "./spend.js";
import { accountInput, accountOutput, accountSince, type TokenAccount } from "./token-accounting.js";
import { turnOfSession } from "./turn-usage.js";
import { COUNTS_WHOLE_SESSION } from "../../usage.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { detectDataFloor } from "../../data-tiers.js";
import { canonicalHarnessName } from "../../session-policy.js";
import { SPLASH_BOB_MS, SPLASH_MS } from "./duck.js";
import { EMPTY_PODA_EDITOR, editPodaInput, parsePodaChatInput, podaTypedText, type PodaEditorRange } from "./chat.js";
import type { PodaInfoPort } from "./info.js";
import { isolationNote } from "./clean-clis.js";
import { interruptCause, claudeNativeFallbackActive, PODA_CLIS, PODA_CLI_REFUSALS, PODA_DEFAULT_ORCHESTRATOR, type PodaOrchestratorCall, type PodaOrchestratorPort, type PodaOrchestratorReply, podaEffortsFor, podaModelsFor, promptRoom } from "./orchestrator.js";
import type { PodaInsightCall, PodaInsightPort, PodaInsightPreference } from "./insight.js";
import { isUpdatePending, planPodaUpdate, podaUpdateStateText, type PodaUpdateItem, type PodaUpdater } from "./updates.js";
import type { PodaMouseEvent } from "./input.js";
import { trimSessionMessages, type PodaProjectMemory } from "./project-memory.js";
import { buildTaskFingerprint, classifyOperationSafety, classifyTaskTurn, extractCriticalConstraints, referenceKey, type LiveMessageState, type OperationState, type PodaTaskStore, type RecoveryPacket, type TaskAuthorization, type TaskContinuationInfo, type TaskFingerprint } from "./task-recovery.js";
import { PACKET_LIMIT_CHARS, type TurnDelivery } from "./task-context.js";
import { applySources, endOnceSources, readSources, sourceFrom, sourceLabel, type SourceGrant, type SourceReading } from "./task-sources.js";
import {
	buildAssistedQuotaProposal,
	detectAvailableOrchestratorProfiles,
	formatRoutingSummary,
	parseRoutingModeArg,
	readOrchestratorRoutingConfig,
	saveOrchestratorRoutingConfig,
	suggestHabitualOrchestrators,
	type AssistedQuotaProposal,
} from "./routing-policy.js";
import { estimateTurnCostUsd } from "./model-catalog.js";
import { approveTest, approvedScripts, isManosOn, readPackageScripts, setManos } from "./manos.js";
import { accountOfOrchestrator, freshQuotaReading, limitAccountOf, limitsPathFor, QUOTA_ACCOUNTS, QUOTA_LIST_TIMEOUT_MS, quotaGroup, quotaGroupsOf, quotaLimitsDamaged, quotaLimitsReport, readQuotaLimits, shortWindowOfReading, updateQuotaLimit, type PodaLimitRefusal, type PodaQuotaReading, type QuotaReaderDeps } from "./limits.js";
import { editorSelectionFromPoints, selectedText, type PodaChatEntry, type PodaChatState, type PodaHeldState, type PodaHitAction, type PodaLayout, type PodaMenu, type PodaPaneName, type PodaPicker, type PodaPickerItem, type PodaPoint, type PodaProgress, type PodaSelection } from "./render.js";

/** Of one answer, in the log of its task: as much as project-memory.ts keeps of it. */
const MAX_KEPT_REPLY_CHARS = 40_000;

/** Where Esc goes from a list opened from another one; the rest close. */
const PICKER_PARENT: { readonly [kind in PodaPicker["kind"]]?: PodaPicker["kind"] } = {
	"task-actions": "sessions",
	"routing-modes": "routing",
	"routing-profile-actions": "routing",
	"agent-actions": "fleet",
	"agent-model": "agent-actions",
	"agent-effort": "agent-actions",
	"agent-role": "agent-actions",
	"agent-harness": "agent-actions",
	"agent-permissions": "agent-actions",
	"fleet-list": "fleet",
	"fleet-actions": "fleet-list",
	"fleet-tier": "fleet-actions",
};

export interface PodaConversationKey {
	readonly name?: string;
	readonly ctrl?: boolean;
	readonly meta?: boolean;
	readonly shift?: boolean;
}

export interface PodaConversationHost {
	chat(): PodaChatState;
	setChat(change: Partial<PodaChatState>): void;
	/** Shows a short line under the screen. */
	notify(text: string): void;
	openMissions(): void;
	openKeys(): void;
	quit(): void;
	/** The conversation in the last frame: how many lines it has and how many fit. Null before the first one. */
	chatView?(): { readonly lines: number; readonly rows: number } | null;
}

export interface PodaConversationDeps {
	readonly agents: PodaAgentPort;
	readonly orchestrator: PodaOrchestratorPort;
	readonly info: PodaInfoPort;
	readonly workingDir: string;
	readonly branch: string | null;
	/** True when the text holds a key that was registered, or one that looks like a secret. */
	readonly isSecret: (text: string) => boolean;
	/** False when a registered key could not be read, so nothing can be compared with it. */
	readonly guardOk: () => boolean;
	/** The summary and the next message: optional, so that the conversation works without it. */
	readonly insight?: PodaInsightPort;
	/** Updates of what PODA uses. Optional: without it, /actualizaciones says so. */
	/** What PODA remembers of this project: its last orchestrator and the sessions it opened. Optional. */
	readonly memory?: PodaProjectMemory;
	/** Durable CLI-independent task checkpoints and recovery packets. Optional. */
	readonly tasks?: PodaTaskStore;
	/** PODA's record of delegations, for /aprendizaje. Optional: without it, the one in the IDU home. */
	readonly learning?: () => readonly PodaDelegationRecord[];
	/** PODA's armario record, for the shadow predictor comparison in /aprendizaje. Optional: the one in the IDU home. */
	readonly armario?: () => readonly ArmarioRecord[];
	/** Where a correction of the user is written. Optional: without it, corrections are not learned. */
	readonly delegations?: PodaDelegationLedger;
	/** Free quota readers and limit files, injectable for tests. */
	readonly limits?: QuotaReaderDeps;
	readonly updates?: Pick<PodaUpdater, "feed" | "auto" | "checking" | "pending" | "notOperational" | "state" | "item" | "lastAttempt" | "check" | "setAuto" | "notes" | "preview" | "request" | "cancel" | "queued">;
}

/** Exact agent slots named in the user's turn message, with or without @. */
/** The text without PODA's own cut markers, for comparing a short remembered version with a complete transcript. */
const tailCore = (text: string): string =>
	text
		.replace(/^… \[\d+ earlier messages? omitted: \d+ characters\]\n\n/, "")
		.replace(/\n… \[cut: \d+ characters\]$/, "")
		.trimEnd();

const sameTailMessage = (a: { readonly role: string; readonly text: string }, b: { readonly role: string; readonly text: string }): boolean => {
	if (a.role !== b.role) return false;
	if (a.text === b.text) return true;
	const left = tailCore(a.text);
	const right = tailCore(b.text);
	if (left === right) return true;
	if (Math.min(left.length, right.length) < 20) return false;
	return left.startsWith(right) || right.startsWith(left);
};

/**
 * Combines what PODA remembers of a session with the CLI's own transcript: aligned messages appear once, with the complete
 * text (the longer one), and messages only one side has are kept in order. Never shows the final message twice.
 */
export function mergeSessionTail(
	saved: readonly { readonly role: "user" | "assistant"; readonly text: string }[],
	transcript: readonly { readonly role: "user" | "assistant"; readonly text: string }[],
): { readonly role: "user" | "assistant"; readonly text: string }[] {
	if (transcript.length === 0) return trimSessionMessages(saved);
	if (saved.length === 0) return trimSessionMessages(transcript);
	const rows = saved.length;
	const cols = transcript.length;
	const lcs: number[][] = Array.from({ length: rows + 1 }, () => Array.from({ length: cols + 1 }, () => 0));
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = cols - 1; j >= 0; j--) {
			lcs[i]![j] = sameTailMessage(saved[i]!, transcript[j]!) ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
		}
	}
	const pairs: [number, number][] = [];
	let i = 0;
	let j = 0;
	while (i < rows && j < cols) {
		if (sameTailMessage(saved[i]!, transcript[j]!)) {
			pairs.push([i, j]);
			i += 1;
			j += 1;
		} else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) i += 1;
		else j += 1;
	}
	const merged: { role: "user" | "assistant"; text: string }[] = [];
	let si = 0;
	let tj = 0;
	for (const [pi, pj] of pairs) {
		while (si < pi) merged.push(saved[si++]!);
		while (tj < pj) merged.push(transcript[tj++]!);
		const fromSaved = saved[pi]!;
		const fromTranscript = transcript[pj]!;
		const coreTranscript = tailCore(fromTranscript.text).length;
		const coreSaved = tailCore(fromSaved.text).length;
		merged.push({ role: fromTranscript.role, text: coreTranscript >= coreSaved ? fromTranscript.text : fromSaved.text });
		si = pi + 1;
		tj = pj + 1;
	}
	while (tj < cols) merged.push(transcript[tj++]!);
	while (si < rows) merged.push(saved[si++]!);
	return trimSessionMessages(merged);
}

const turnEntry = (at: { readonly parent: string; readonly task: string; readonly link: PodaDelegationRecord["link"] }, source: PodaSpendSource | null, turn: PodaTurnRecord): PodaDelegationRecord =>
	({ v: 1, at: new Date().toISOString(), kind: "turn", parent: at.parent, task: at.task, ...(at.link ? { link: at.link } : {}), ...(source ? { source } : {}), asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], turn });

const INSIGHT_TERMS = "Las hace Claude Haiku en una llamada aparte tras cada respuesta: gasta cuota de Claude y le envía los últimos mensajes.";
const INSIGHT_CHOICES = "/sugerencias si: solo lo hablado con Claude. /sugerencias todas: también lo hablado con otros proveedores. /sugerencias no: nada.";

/** The quota that an orchestrator spends, or null when nobody can tell which one it is. */
function orchestratorGroup(config: { readonly cli: string; readonly model: string }): string | null {
	const account = accountOfOrchestrator(config.cli, config.model);
	return account ? quotaGroup(account, config.model) : null;
}

/** What one turn took from the quota of its orchestrator, against the user's ceiling. */
interface TurnLimitWatch {
	readonly account: string;
	readonly group: string;
	readonly startedAt: number;
	/** Where the count starts: the start of the turn or, without a reading then, the first one in it. */
	base: { readonly reading: PodaQuotaReading; readonly from: "start" | "first" | "renewed" } | null;
	/** Set once: the user is told a single time in a turn. */
	event: PodaTurnLimit | null;
}

/** Exact agent slots named in the user's turn message, with or without @. */
export function namedAgentSlots(text: string, slots: readonly string[]): string[] {
	const lower = text.toLowerCase();
	return slots.filter((slot) => {
		const escaped = slot.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return escaped.length > 0 && new RegExp(`(^|[^a-z0-9_-])@?${escaped}($|[^a-z0-9_-])`).test(lower);
	});
}

/** What agents read and wrote, in one phrase, or null when none of them said. */
export function agentTokens(runs: readonly { readonly tokens?: { readonly input: number | null; readonly output: number | null; readonly cached: number | null } | null }[]): string | null {
	let input: number | null = null;
	let output: number | null = null;
	let cached: number | null = null;
	let counted = 0;
	for (const run of runs) {
		if (!run.tokens) continue;
		counted += 1;
		if (run.tokens.input !== null) input = (input ?? 0) + run.tokens.input;
		if (run.tokens.output !== null) output = (output ?? 0) + run.tokens.output;
		if (run.tokens.cached !== null) cached = (cached ?? 0) + run.tokens.cached;
	}
	if (counted === 0) return null;
	const n = (value: number): string => value.toLocaleString("es");
	const show = (value: number | null): string => (value === null ? "?" : n(value));
	return `${show(input)} de entrada${cached !== null && cached > 0 ? ` (${n(cached)} de caché)` : ""}, ${show(output)} de salida`;
}

export const PODA_COMMANDS: readonly (readonly [string, string])[] = [
	["/terminal", "Cambiar CLI del orquestador"],
	["/modelo", "Elegir modelo"],
	["/esfuerzo", "Ajustar esfuerzo"],
	["/agentes", "Gestionar la flota PODA (agentes, modelo, esfuerzo, función, CLI, permisos, flotas)"],
	["/flotas", "Cambiar, vincular o configurar nivel de datos de una flota PODA"],
	["/trabajando", "Agentes que trabajan ahora: abrir su terminal"],
	["/sugerencias", "Resumen y sugerencia con Claude Haiku, gasta cuota de Claude: si | todas | no"],
	["/ir", "Ir a la terminal de un agente: /ir work-1"],
	["/detener", "Detener un agente que trabaja: /detener work-1"],
	["/resumen", "Sesiones anteriores de esta CLI: retomar una"],
	["/cambios", "Archivos modificados del proyecto y su diff"],
	["/manos", "El orquestador edita y prueba lo pequeño sin agentes: /manos si | no"],
	["/mensajes", "Cómo llega a Claude lo que escribes a mitad de turno: /mensajes directo | normal"],
	["/mochila", "Lo que lleva idu_do: herramientas, skills y cómo se usan"],
	["/fuentes", "Repositorios de GitHub y archivos de fuera que puede leer esta tarea: /fuentes permitir | quitar <dirección o ruta>"],
	["/ramas", "Ramas del proyecto"],
	["/issues", "Issues abiertos en GitHub"],
	["/pr", "Pull requests abiertos en GitHub"],
	["/pruebas", "Aprobar un script de package.json para idu_do test"],
	["/copiar", "Copiar al portapapeles la última respuesta"],
	["/uso", "Número de sesión, contexto, costo y consumo de los agentes"],
	["/limite", "Plan, cuota restante y máximo por turno por cuenta; /limite <cuenta> <porcentaje|no>"],
	["/enrutamiento", "Perfiles autorizados y modo de enrutamiento (manual/asistido/automático; auto-cambio aún desactivado)"],
	["/aprendizaje", "Lo que PODA aprendió de las delegaciones: pellizcos, auditorías, repeticiones, cómo le va a cada agente"],
	["/resultados", "Eficiencia, calidad, costo y tareas recientes; /resultados <número> abre el desglose de una, /resultados versiones compara cómo van los turnos con cada PODA"],
	["/recargar", "Volver a leer flota, CLIs, cambios y agentes"],
	["/principal", "Volver a hablar con el orquestador"],
	["/capsula", "Ver la sesión limpia"],
	["/nueva", "Sesión nueva: limpia la conversación"],
	["/limpia", "Cápsula limpia de los especialistas"],
	["/actualizaciones", "Actualizaciones de lo que usa PODA: novedades, comprobar, aplicar, automático"],
	["/update", "Igual que /actualizaciones"],
	["/estado", "CLIs y flota de idu-pi"],
	["/cuota", "Cuota por CLI y proveedor con clave, más tokens usados en PODA"],
	["/sesiones", "Sesiones de idu-pi de todas tus carpetas"],
	["/misiones", "Misiones de PODA: historial y ensayo"],
	["/claves", "Registrar la clave de Command Code"],
	["/ayuda", "Atajos y comandos"],
	["/salir", "Cerrar PODA"],
];

const isWorking = (run: { readonly status: string }): boolean => run.status === "running" || run.status === "pending";
const localStamp = (iso: string): string => {
	const date = new Date(iso);
	const two = (value: number): string => String(value).padStart(2, "0");
	return `${two(date.getDate())}/${two(date.getMonth() + 1)} ${two(date.getHours())}:${two(date.getMinutes())}`;
};
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** The most that can be typed or pasted. Everything below is compared with the registered keys in full. */
const MAX_INPUT_CHARS = 200_000;
const SECRET_COPY_NOTICE = "No copio mientras parece una clave: bórralo y registra la clave con /claves.";
/** How often the agents at work are looked at for signs that something is wrong: it reads their logs. */
const SIGNS_EVERY_MS = 15_000;
/** When a turn ends by itself, how long its agents have to end by themselves (their record may still be being written) before they are stopped. */
const TURN_END_GRACE_MS = 3_000;
const TURN_END_LOOK_MS = 250;
const now = (): string => new Date().toISOString();
/** "hace 5 min", "hace 2 h", "hace 3 días". */
export function ago(atMs: number, nowMs = Date.now()): string {
	const minutes = Math.max(0, Math.round((nowMs - atMs) / 60_000));
	if (!Number.isFinite(minutes)) return "hace un momento";
	if (minutes < 1) return "hace un momento";
	if (minutes < 60) return `hace ${minutes} min`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `hace ${hours} h`;
	return `hace ${Math.round(hours / 24)} días`;
}
const bare = (model: string): string => model.replace(/^[^/]+\//, "");

const NOT_COPIED = "No pude copiar al portapapeles.";

export class PodaConversation {
	/** Session of each specialist, so that it remembers the conversation. */
	private readonly sessions = new Map<string, string>();
	private orchestratorSession: string | null = null;
	/** Stable task owned by PODA across CLI/model switches, failures, restarts and compactions. */
	private activeTaskId: string | null = null;
	/**
	 * Task whose context the CLI in use still has to receive. Only the id is kept: the packet is built when each message is
	 * sent, so a retry gets the state of that moment, and this is cleared when a CLI answers with a session that has it.
	 */
	private pendingRecoveryTaskId: string | null = null;
	/** What the user decided about a context that does not fit whole. It lasts until a CLI has it, or the task moves again. */
	private contextChoice: { readonly taskId: string; readonly everything: boolean; readonly text: string } | null = null;
	/** It is of the message that was asked about: another one may miss something else, and that is asked again. */
	private choiceFor(taskId: string, text: string): { readonly everything: boolean } | null {
		return this.contextChoice?.taskId === taskId && this.contextChoice.text === text ? this.contextChoice : null;
	}
	/** The message that waits for that decision; it is also in the editor. */
	private pendingContextText = "";
	/** Read to check the context of a message, and used once more to send it: reading a project costs some tenths of a second. */
	private readFingerprint: { readonly taskId: string; readonly fingerprint: TaskFingerprint } | null = null;
	private selectedRecoveryTaskId: string | null = null;
	private recoverySwitchPending = false;
	/** Active tab inside `/resumen` (`Mis sesiones` is ALWAYS the initial default tab). */
	private sessionsTab: "mine" | "recovery" = "mine";
	private recoveryShowCompleted = false;
	/** Stable logical conversation id reused across provider/CLI switches so `/resumen` does not duplicate one conversation. */
	private logicalConversationId: string | null = null;
	/** Last profile (model + effort) actually used per CLI in this conversation, so returning via `/terminal` restores it instead of picking modelsOf(cli)[0]. */
	private readonly lastProfileByCli = new Map<string, PodaChatState["orchestrator"]>();
	private selectedRoutingProfileId: string | null = null;
	private activeQuotaProposal: AssistedQuotaProposal | null = null;
	/** Target selected in `/terminal` when an active task exists (unified manual/assisted/auto transfer). */
	private pendingTransferTarget: PodaChatState["orchestrator"] | null = null;
	/** Deferred safe-point transfer requested while a turn/tool was still executing (prevents dual concurrent orchestrators). */
	private pendingDeferredTransfer: { readonly taskId: string; readonly target: PodaChatState["orchestrator"]; readonly reason: "manual" | "assisted" | "automatic" } | null = null;
	/** What the session of the last turn had spent when it ended, for a CLI that only says that. */
	private sessionTotal: PodaSessionTotal | null = null;
	private sessionTotalAt = 0;
	private call: { cancel(): void } | null = null;
	private callDone: Promise<unknown> | null = null;
	/** Written in every run that this screen or its orchestrator starts: a run is this screen's because it says so, not because of its time. */
	private readonly terminalId = randomBytes(4).toString("hex");
	/** What each agent of this screen read and wrote, by run. */
	private readonly spent = new Map<string, { readonly input: number | null; readonly output: number | null; readonly cached: number | null }>();
	private turn = 0;
	private currentTurn: string | null = null;
	/** The last turn of the orchestrator, the one a correction of the user is about. */
	private lastOrchestratorTurn: { readonly parent: string; readonly epoch: number; readonly task: string; readonly said: string } | null = null;
	/** Writes the record of a turn that ended and still waits for its last quota reading. */
	private flushTurn: (() => void) | null = null;
	/** Grows when another conversation starts (/nueva, a resumed session); /limpia keeps the conversation. */
	private conversationEpoch = 0;
	private cancelledTurn: string | null = null;
	/** The stops going on, by turn: the one of a turn that ended does not hold the one of the turn that is being cancelled. */
	private readonly stops = new Map<string, Promise<void>>();
	/** The turn of the orchestrator that goes on, and what the user writes to it meanwhile. */
	private live: { readonly turnId: string; readonly outbox: PodaTurnOutbox; native?: boolean; call?: PodaOrchestratorCall; returned?: number } | null = null;
	/** Recent turns that ended with unconfirmed live messages, kept briefly so late receipts reconcile visual and task state. */
	private recentOutboxes: Array<{ readonly turnId: string; readonly taskId: string | null; readonly outbox: PodaTurnOutbox }> = [];
	/** Metadata remembered per held message id for durable persistence across states (queued → mcp_returned → cli_received / uncertain / recovered / cancelled). */
	private readonly liveMsgMeta = new Map<string, { readonly taskId: string | null; readonly turnId: string; readonly outbox: PodaTurnOutbox; readonly critico: boolean }>();
	/** What was already pointed out of each agent at work, so that it is said once until it changes. */
	private readonly warned = new Map<string, { readonly idle: boolean; readonly action: string | null; readonly explored?: boolean }>();
	/** Last action read from each agent at work, from the same log read as its signs. */
	private readonly runActions = new Map<string, string | null>();
	/** Last public advance read from each run, and when its text last changed. */
	private readonly runAdvances = new Map<string, { readonly text: string; readonly at: number }>();
	/** One-line result summary of finished runs, read once each, bounded to the listed runs. */
	private readonly runSummaries = new Map<string, string>();
	private readonly summaryRead = new Set<string>();
	/** Last progress line of the orchestrator of this turn. */
	private orchestratorProgress: string | null = null;
	private lastSignsAt = 0;
	/** Runs that could not be confirmed stopped. Each is said once. */
	private readonly unresolvedRuns = new Set<string>();
	/** The highest data tier that anything the user said asks for. A delegation never goes below it. */
	private dataFloor: "normal" | "critico" = "normal";
	/** idu_do edits and runs the project's checks by itself, unless the user said `/manos no` in this folder. */
	private manosActive(): boolean {
		try {
			return isManosOn(this.deps.workingDir);
		} catch {
			return false;
		}
	}
	private lastSessions: readonly { id: string; origin: "sdk" | "cli" }[] = [];
	/** Whether someone worked since the changes of the project were last read with nobody at work. */
	private wasBusy = false;
	private dragging: { pane: PodaPaneName; anchor: PodaPoint; moved: boolean; rows: readonly string[] } | null = null;
	/** Call group whose opening anchored the view, while the user has not scrolled since. */
	private callsAnchor: string | null = null;
	/** What each CLI says it can use. Pi and gentle-shell share one list. */
	private readonly listedModels = new Map<string, readonly string[]>();
	private modelsAsked = false;

	private modelsOf(cli: string): readonly string[] {
		return podaModelsFor(cli, this.chat.agents, this.listedModels.get(cli === "gentle-shell" ? "pi" : cli) ?? []);
	}

	/** Reads, once and in the background, the models that the CLIs list themselves. */
	public loadModels(): void {
		if (this.modelsAsked || !this.deps.orchestrator.models) return;
		this.modelsAsked = true;
		for (const cli of ["pi", "opencode", "commandcode", "antigravity"]) {
			void this.deps.orchestrator.models(cli).then(
				(models) => {
					this.listedModels.set(cli, models);
					const current = this.chat.orchestrator.cli === "gentle-shell" ? "pi" : this.chat.orchestrator.cli;
					if (this.chat.picker?.kind === "model" && current === cli) this.openPicker("model");
				},
				() => undefined,
			);
		}
	}
	private insightCall: PodaInsightCall | null = null;
	private insightAsked = 0;
	/** The choice of the user when nothing keeps it. */
	private insightChoice: PodaInsightPreference | null = null;
	/** Why the last answer was not sent for a suggestion, for `/sugerencias estado`. */
	private insightHeld: string | null = null;
	private insightOffTold = false;
	/** Until when a suggestion may have spent the quota of Claude: a reading from before is no start for the next turn. */
	private insightSpentAt = 0;
	/** The turn that is going on, while the orchestrator spends a quota that can be read. */
	private limitWatch: TurnLimitWatch | null = null;
	/** What was left as the last turn ended. */
	private closingReading: { readonly group: string; readonly reading: PodaQuotaReading } | null = null;
	private lastRunsAt = 0;
	private lastChangesAt = 0;
	private lastQuotasAt = 0;
	private readingQuotas = false;
	private readingChanges = false;
	private runsSignature = "";
	private readonly costed = new Set<string>();
	private stopConfirm: string | null = null;
	/** Stops that could not be confirmed: the screen may be gone when they are known, so they are kept to be said at the end. */
	private readonly unconfirmedStops: string[] = [];
	/** Changes when the conversation starts again, so that an answer that was still coming cannot bring the old one back. */
	private generation = 0;
	/** Changes when the specialists start again (/nueva, /limpia): an answer that was still coming is shown, and its session is not kept. */
	private specialistEpoch = 0;
	private readonly history: string[] = [];
	private historyAt: number | null = null;
	/** What the user typed in this screen since it was opened: the only texts whose URLs can authorize an add. */
	private readonly typedUserTexts: string[] = [];
	/** What was pasted here with something else than an address or a path alone: a source inside it was not written by the user. */
	private readonly pastedTexts: string[] = [];
	/** What the message being sent says of sources outside the project, read before the task keeps it. */
	private sourceReading: { readonly text: string; readonly reading: SourceReading } | null = null;
	/** What the user chose for the sources that only they could tell, for that text only. */
	private sourceChoice: { readonly text: string; readonly allow: boolean } | null = null;
	/** What goes now was written during the turn before: what it allowed for one time is of itself, and does not end with it. */
	private sendingHeld = false;
	/** What the message about to leave already withdrew from the task. */
	private withdrawn: { readonly text: string; readonly scopes: readonly string[] } | null = null;
	/** Allowed with `/fuentes` before there was a task to keep them. */
	private waitingSources: SourceGrant[] = [];
	/** The text for which the user closed the menu. */
	private dismissed: string | null = null;

	public constructor(
		private readonly host: PodaConversationHost,
		private readonly deps: PodaConversationDeps,
	) {}

	public initialChat(): PodaChatState {
		if (this.deps.delegations) podaScreenBuild();
		const entries: PodaChatEntry[] = [];
		let agents: readonly PodaAgentInfo[] = [];
		let clis: PodaChatState["clis"] = [];
		try {
			agents = this.deps.agents.list(this.deps.workingDir);
		} catch (err) {
			entries.push({ kind: "error", who: "PODA", at: now(), text: `No pude leer tu flota de agentes: ${message(err)}` });
		}
		try {
			clis = this.deps.orchestrator.clis();
		} catch (err) {
			entries.push({ kind: "error", who: "PODA", at: now(), text: `No pude ver las CLIs instaladas: ${message(err)}` });
		}
		const o = this.restoredOrchestrator(clis) ?? PODA_DEFAULT_ORCHESTRATOR;
		this.rememberProfile(o);
		entries.unshift(this.welcome(o));
		try {
			const urgent = (this.deps.tasks?.recoverableTasks() ?? []).filter(
				(task) =>
					task.state === "interrupted" ||
					task.state === "suspended" ||
					task.decisions.some((d) => !d.resolved) ||
					// An edit takes milliseconds: one that only began was cut.
					task.operations.some((op) => op.state === "unknown" || op.state === "pending_approval" || (op.state === "started" && op.effect !== undefined)),
			);
			if (urgent.length > 0) {
				const top = urgent[0]!;
				entries.push({ kind: "system", who: "PODA", at: now(), text: `Hay ${urgent.length === 1 ? "1 tarea recuperable pendiente" : `${urgent.length} tareas recuperables pendientes`} (última: «${top.title}»). Abre /resumen → Recuperación para revisar, continuar o cambiar de modelo; no se ejecuta nada automáticamente.` });
			}
		} catch {
			// Task recovery notice is best effort.
		}
		try {
			const warnings = this.deps.tasks?.lastWarnings() ?? [];
			if (warnings.length > 0) {
				entries.push({ kind: "system", who: "PODA", at: now(), text: `Aviso: el historial guardado de las tareas está dañado (${warnings.length === 1 ? "1 problema" : `${warnings.length} problemas`}). Lo que se puede leer se conserva. Revisa en /resumen → Recuperación qué tarea quieres seguir; no se elige ni se ejecuta nada por ti.` });
			}
		} catch {
			// Task warning notice is best effort.
		}
		if (quotaLimitsDamaged(limitsPathFor(this.deps.limits))) entries.push({ kind: "error", who: "PODA", at: now(), text: "Tus máximos por turno (/limite) no se pueden leer: el archivo está dañado, así que ahora mismo no se aplica ninguno. No lo sobrescribo." });
		return { entries, fresh: true, splashAt: Date.now(), inspector: { visible: true, fleetOpen: false, changesOpen: false, scroll: 0 }, runs: [], changes: [], changesStale: false, cost: 0, selection: null, recap: null, suggestion: null, insights: this.insightOn, viewer: null, editor: EMPTY_PODA_EDITOR, agent: null, agents, clean: true, orchestrator: o, secretInput: false, clis, picker: null, menu: null, context: null, contextLimit: null, contextModel: null, workspace: { dir: this.deps.workingDir, branch: this.deps.branch }, pending: null, progress: null, scroll: 0 };
	}

	/** The orchestrator of the last opening in this project, if its CLI is still here and PODA can open it clean. */
	private restoredOrchestrator(clis: PodaChatState["clis"]): PodaChatState["orchestrator"] | null {
		try {
			const saved = this.deps.memory?.orchestrator() ?? null;
			const cli = saved ? clis.find((candidate) => candidate.name === saved.cli) : undefined;
			return saved && cli?.available && cli.clean ? saved : null;
		} catch {
			return null;
		}
	}

	/** Remembers the last explicit model/effort used with each CLI during this session. */
	private rememberProfile(config: PodaChatState["orchestrator"]): void {
		if (!config.cli || !config.model) return;
		this.lastProfileByCli.set(config.cli, { ...config });
	}

	/** Resolves the previous profile for a CLI when returning via `/terminal` (memory map first, then active/selected task history). */
	private previousProfileFor(cli: string, taskId: string | null): PodaChatState["orchestrator"] | null {
		const remembered = this.lastProfileByCli.get(cli);
		if (remembered && remembered.model) return { ...remembered };
		if (taskId && this.deps.tasks?.enabled) {
			try {
				const events = this.deps.tasks.readEvents(taskId);
				for (let i = events.length - 1; i >= 0; i--) {
					const ev = events[i]!;
					const d = ev.data;
					const from = d.from as { cli?: unknown; model?: unknown; effort?: unknown } | undefined;
					if (ev.type === "transfer" && from?.cli === cli && typeof from.model === "string" && from.model) {
						return { cli, profile: "principal", model: from.model, effort: typeof from.effort === "string" && from.effort ? from.effort : "auto" };
					}
					const orch = d.orchestrator as { cli?: unknown; model?: unknown; effort?: unknown } | undefined;
					if ((ev.type === "state" || ev.type === "task_start") && orch?.cli === cli && typeof orch.model === "string" && orch.model) {
						return { cli, profile: "principal", model: orch.model, effort: typeof orch.effort === "string" && orch.effort ? orch.effort : "auto" };
					}
				}
			} catch {
				// Best effort: fall back to modelsOf(cli)[0] below.
			}
		}
		return null;
	}

	/** Kept for the next opening of PODA in this project. */
	private rememberOrchestrator(): void {
		this.rememberProfile(this.chat.orchestrator);
		try {
			this.deps.memory?.saveOrchestrator(this.chat.orchestrator);
		} catch {
			// Only the next opening loses it.
		}
	}

	private welcome(o: PodaChatState["orchestrator"]): PodaChatEntry {
		const stockNote = new Set(["codex", "mcode", "commandcode", "antigravity"]).has(o.cli)
			? "Sesión stock con idu_do y herramientas internas propias (sin MCP externos, skills ni memoria del usuario)."
			: "Sesión limpia con una sola herramienta: idu_do, que delega en la flota.";
		return { kind: "system", who: "PODA", at: now(), text: `Orquestador ${o.cli} · ${o.model} · esfuerzo ${o.effort}. ${stockNote} Escribe tu tarea; @ dirige un mensaje a un agente; / muestra los comandos.` };
	}

	/** True when something was running and now it was told to stop. */
	public cancel(): boolean {
		if (!this.call) return false;
		this.call.cancel();
		// It stops the turn, not the task: that one is only given up in `/resumen`. Written now, in case PODA closes before the turn ends.
		if (this.live) this.interruptTask(this.activeTaskId);
		// What the orchestrator started in this turn does not go on alone: read now, from the runs, who is its own.
		this.cancelledTurn = this.currentTurn;
		this.chainStop(this.currentTurn);
		if (this.live) {
			const held = this.live.outbox.withdraw();
			this.live.returned = (this.live.returned ?? 0) + held.length;
			this.giveBack(held);
		}
		return true;
	}

	/** Whether the user, or its own end, closed the task: nothing that was under way brings it back. */
	private taskClosed(taskId: string): boolean {
		const state = this.deps.tasks?.getTask(taskId)?.state;
		return state === "cancelled" || state === "completed";
	}

	/** What the user needs to know when the end of a task log cannot be read. */
	private taskBlockedNotice(info: TaskContinuationInfo): string {
		return [
			`El final del historial de la tarea ${info.taskId} no se puede leer${info.reason ? ` (${info.reason})` : ""}. No escribo en esa tarea porque no sé el último número de evento.`,
			`Archivo original del historial: ${info.logPath} (no se mueve ni se sobrescribe). Encargo original: ${info.briefPath}.`,
			"Puedes crear una tarea nueva de continuación con lo legible desde «Crear tarea nueva de continuación»; las operaciones inciertas seguirán inciertas y no se repiten solas.",
		].join("\n");
	}

	private taskWriteWarning(taskId: string, what: string, error: string | undefined): string {
		const info = this.deps.tasks?.continuationInfo(taskId);
		if (info?.blocked) return `Aviso: no pude guardar ${what}.\n${this.taskBlockedNotice(info)}`;
		return `Aviso: no pude guardar ${what} (${error ?? ""}).`;
	}

	/** Leaves a task ready to go on with later. Never throws. */
	private interruptTask(taskId: string | null, state: "interrupted" | "suspended" = "interrupted"): void {
		try {
			if (taskId && !this.taskClosed(taskId)) this.deps.tasks?.appendEvent(taskId, "state", { state });
		} catch {
			// Best effort.
		}
	}

	/** True while something runs or is being stopped: leaving has to wait for it. */
	public get busy(): boolean {
		return this.call !== null || this.stops.size > 0;
	}

	/** The stops of a turn are one after another, so that none is lost under the next. */
	private chainStop(turn: string | null, graceMs = 0): void {
		if (turn === null) return;
		const previous = this.stops.get(turn) ?? Promise.resolve();
		const next: Promise<void> = previous.then(() => this.stopTurnRuns(turn, graceMs)).finally(() => {
			if (this.stops.get(turn) === next) this.stops.delete(turn);
		});
		this.stops.set(turn, next);
	}

	/** Stops the runs that a turn started, those that do not end by themselves in `graceMs`, and says what it could not confirm. Never throws. */
	private async stopTurnRuns(turn: string, graceMs: number): Promise<void> {
		const working = (): string[] => this.deps.info.runs(this.terminalId).filter((run) => run.turnId === turn && isWorking(run)).map((run) => run.runId);
		try {
			const until = Date.now() + graceMs;
			let owned = working();
			while (owned.length > 0 && Date.now() < until) {
				await new Promise((resume) => setTimeout(resume, TURN_END_LOOK_MS));
				owned = working();
			}
			if (owned.length === 0) return;
			const unresolved = await this.deps.info.stopRuns(owned).catch(() => owned);
			for (const id of unresolved) {
				if (this.unresolvedRuns.has(id)) continue;
				this.unresolvedRuns.add(id);
				this.unconfirmedStops.push(`No pude confirmar que se detuviera la ejecución ${id}, que el orquestador había empezado. Puede seguir gastando.`);
			}
		} catch (err) {
			this.unconfirmedStops.push(`No pude leer qué agentes había empezado el orquestador, así que no sé si alguno sigue gastando: ${message(err)}`);
		}
	}

	/** Persists one live mid-turn message state transition in `task-recovery.ts`. Never throws and never stores raw HMAC receipts. */
	private persistLiveMsg(taskId: string | null, outbox: PodaTurnOutbox, item: PodaHeldMessage, state: LiveMessageState, turnId: string, critico?: boolean, note?: string): void {
		if (!taskId || !this.deps.tasks?.enabled) return;
		try {
			const meta = this.liveMsgMeta.get(item.id);
			const seq = outbox.seqOf(item.id) ?? 0;
			const rawToken = outbox.receiptOfId(item.id) ?? outbox.uuidOf(item.id) ?? null;
			const receiptHash = rawToken ? createHash("sha256").update(rawToken).digest("hex").slice(0, 12) : undefined;
			const nowIso = new Date().toISOString();
			this.deps.tasks.appendEvent(taskId, "live_msg", {
				msg: {
					id: item.id,
					seq,
					text: item.text,
					critico: critico ?? meta?.critico ?? false,
					state,
					...(receiptHash ? { receiptHash } : {}),
					turnId,
					at: nowIso,
					updatedAt: nowIso,
					...(note ? { note } : {}),
				},
			});
		} catch {
			// Never drop or block live messages on persistence failures.
		}
	}

	/** Drains intermediate (`mcp_returned`) and CLI-echoed (`cli_received`) receipts into visual state and durable task state. */
	private reconcileOutboxReceipts(outbox: PodaTurnOutbox, taskId: string | null, turnId: string): void {
		const mcp = outbox.collectMcpReturned();
		if (mcp.length > 0) {
			this.markHeld(mcp, "mcp_returned");
			for (const item of mcp) this.persistLiveMsg(taskId, outbox, item, "mcp_returned", turnId);
		}
		const delivered = outbox.collect();
		if (delivered.length > 0) {
			this.markHeld(delivered, "delivered");
			for (const item of delivered) {
				this.persistLiveMsg(taskId, outbox, item, "cli_received", turnId);
				this.liveMsgMeta.delete(item.id);
			}
		}
	}

	/** Reads what changes by itself: the agents that work and the files of the project. Cheap to call often. */
	public poll(nowMs: number, force = false): void {
		if (this.live) this.reconcileOutboxReceipts(this.live.outbox, this.activeTaskId, this.live.turnId);
		for (const old of this.recentOutboxes) this.reconcileOutboxReceipts(old.outbox, old.taskId, old.turnId);
		if (force || nowMs - this.lastRunsAt >= 1_500) {
			this.lastRunsAt = nowMs;
			if (this.live) this.tellRefusals(this.live.outbox);
			try {
				const runs = this.deps.info.runs(this.terminalId);
				this.boundRunMaps(runs);
				this.rememberFinished(runs);
				// The figures of an agent at work change by themselves: they are part of what is drawn.
				const signature = JSON.stringify(runs.map((run) => [run.runId, run.status, run.bytes, run.tokens?.input ?? null, run.tokens?.output ?? null, run.lastActivityAt ?? null]));
				if (signature !== this.runsSignature) {
					this.runsSignature = signature;
					let cost = this.chat.cost;
					for (const run of runs) {
						// Kept here, not read back from the list: the list only holds the latest runs, and what was spent stays spent.
						if (run.tokens) this.spent.set(run.runId, run.tokens);
						if (run.costUsd !== null && run.status !== "running" && run.status !== "pending" && !this.costed.has(run.runId)) {
							this.costed.add(run.runId);
							cost += run.costUsd;
						}
					}
					this.host.setChat({ runs, cost });
				}
				if (force || nowMs - this.lastSignsAt >= SIGNS_EVERY_MS) {
					this.lastSignsAt = nowMs;
					this.pointOut(runs, nowMs);
				}
				const viewer = this.chat.viewer;
				if (viewer?.runId) {
					const output = this.deps.info.runOutput(viewer.runId);
					this.rememberAdvance(viewer.runId, output.progress, nowMs);
					const lines = this.viewerLines(viewer.runId, output, runs, nowMs);
					if (JSON.stringify(lines) !== JSON.stringify(viewer.lines)) this.host.setChat({ viewer: { ...viewer, lines } });
				}
				this.refreshProgress(nowMs);
			} catch {
				// A run that cannot be read is not a reason to stop drawing.
			}
		}
		// Each reading starts git twice: often while someone may be writing, and seldom while nobody works.
		const busy = this.chat.pending !== null || this.chat.runs.some((run) => run.status === "running" || run.status === "pending");
		if (busy) this.wasBusy = true;
		// What was written at the end of the work is read at once.
		const ended = this.wasBusy && !busy;
		if ((force || ended || nowMs - this.lastChangesAt >= (busy ? 6_000 : 30_000)) && !this.readingChanges) {
			this.wasBusy = busy;
			this.lastChangesAt = nowMs;
			this.readingChanges = true;
			void this.deps.info
				.changes(this.deps.workingDir)
				.then((changes) => {
					if (JSON.stringify(changes) !== JSON.stringify(this.chat.changes) || this.chat.changesStale) this.host.setChat({ changes, changesStale: false });
				})
				.catch(() => {
					if (!this.chat.changesStale) this.host.setChat({ changesStale: true });
				})
				.finally(() => void (this.readingChanges = false));
		}
		if (this.deps.info.providerQuotas && (force || nowMs - this.lastQuotasAt >= 60_000) && !this.readingQuotas) {
			this.lastQuotasAt = nowMs;
			this.readingQuotas = true;
			void this.deps.info
				.providerQuotas()
				.then((providerQuotas) => {
					// A refresh that returns nothing (or fails) never wipes the rows already shown.
					if (providerQuotas.length === 0) return;
					if (JSON.stringify(providerQuotas) !== JSON.stringify(this.chat.providerQuotas ?? [])) this.host.setChat({ providerQuotas });
				})
				.catch(() => {
					// Keep previous quotas if a refresh fails.
				})
				.finally(() => {
					this.readingQuotas = false;
					// The panel has just read them: the ceiling of the turn is looked at with that, and asks nobody.
					if (this.limitWatch) this.checkTurnLimit(this.limitWatch, this.quotaReading(this.limitWatch.group));
				});
		}
	}

	/** Keeps the per-run maps bounded to the runs that are still listed. */
	private boundRunMaps(runs: PodaChatState["runs"]): void {
		const listed = new Set(runs.map((run) => run.runId));
		for (const id of this.runAdvances.keys()) if (!listed.has(id)) this.runAdvances.delete(id);
		for (const id of this.runSummaries.keys()) if (!listed.has(id)) this.runSummaries.delete(id);
		for (const id of this.summaryRead) if (!listed.has(id)) this.summaryRead.delete(id);
	}

	/** The advance's time only moves when its text changes. */
	private rememberAdvance(runId: string, progress: string | null | undefined, nowMs: number): void {
		const text = typeof progress === "string" ? progress.trim() : "";
		if (!text) return;
		if (this.runAdvances.get(runId)?.text === text) return;
		this.runAdvances.set(runId, { text, at: nowMs });
	}

	/** One line of a finished run's result, secrets hidden and bounded. */
	private rememberSummary(runId: string, text: string): void {
		for (const raw of text.split(/\r?\n/)) {
			const line = raw.trim();
			if (!line || line.startsWith("```") || /^\(sin respuesta/.test(line)) continue;
			const flat = redactSecretsInText(line.replace(/\s+/g, " ").trim());
			if (!flat) continue;
			this.runSummaries.set(runId, flat.length > 160 ? `${flat.slice(0, 159)}…` : flat);
			return;
		}
	}

	private viewerLines(runId: string, output: { readonly status: string; readonly text: string; readonly activity?: readonly string[] }, runs: PodaChatState["runs"], nowMs: number): string[] {
		const activity = output.activity ?? [];
		const run = runs.find((candidate) => candidate.runId === runId) ?? this.chat.runs.find((candidate) => candidate.runId === runId);
		const meta: string[] = [`Estado: ${output.status}`];
		const advance = this.runAdvances.get(runId);
		if (advance) meta.push(`Último avance: ${advance.text} (hace ${shortDuration(Math.max(0, nowMs - advance.at))})`);
		if (run && typeof run.lastActivityAt === "number") meta.push(`Última actividad: hace ${shortDuration(Math.max(0, nowMs - run.lastActivityAt))}`);
		if (run && isWorking(run)) {
			const started = Date.parse(run.startedAt);
			if (Number.isFinite(started) && started > 0) meta.push(`Tiempo total: ${shortDuration(Math.max(0, nowMs - started))}`);
		}
		return [...meta, "", ...(activity.length ? ["Lo que hizo (lo último):", ...activity, "", "Respuesta:"] : []), ...output.text.split("\n")];
	}

	/** One short fixed row for what works now, built from the data already read: no log is read here. */
	private refreshProgress(nowMs = Date.now()): void {
		const chat = this.chat;
		const pending = chat.pending;
		if (!pending) {
			if (chat.progress) this.host.setChat({ progress: null });
			return;
		}
		const working = chat.runs.filter(isWorking);
		const workingIds = new Set(working.map((run) => run.runId));
		for (const id of this.runActions.keys()) if (!workingIds.has(id)) this.runActions.delete(id);
		const activityAt = (run: PodaChatState["runs"][number]): number => run.lastActivityAt ?? (Date.parse(run.startedAt) || 0);
		let progress: PodaProgress;
		if (working.length > 0) {
			const recent = [...working].sort((a, b) => activityAt(b) - activityAt(a) || (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0))[0]!;
			const started = Date.parse(recent.startedAt);
			const advance = this.runAdvances.get(recent.runId) ?? null;
			progress = {
				kind: "agent",
				slot: recent.slot,
				startedAt: Number.isFinite(started) && started > 0 ? started : pending.startedAt,
				action: this.runActions.get(recent.runId) ?? null,
				lastActivityAt: recent.lastActivityAt ?? (Number.isFinite(started) && started > 0 ? started : pending.startedAt),
				advance: advance?.text ?? null,
				advanceAt: advance?.at ?? null,
				more: working.length - 1,
			};
		} else {
			progress = { kind: "orchestrator", slot: pending.slot, startedAt: pending.startedAt, more: 0, text: this.orchestratorProgress };
		}
		if (JSON.stringify(progress) !== JSON.stringify(chat.progress)) this.host.setChat({ progress });
	}

	/** One line of each finished run's result, read once and kept while the run is listed. */
	private rememberFinished(runs: PodaChatState["runs"]): void {
		for (const run of runs) {
			if (isWorking(run) || this.summaryRead.has(run.runId)) continue;
			this.summaryRead.add(run.runId);
			try {
				const output = this.deps.info.runOutput(run.runId);
				this.rememberSummary(run.runId, output.text);
			} catch {
				// Its summary is simply not known.
			}
		}
	}

	/** Says, once until it changes, that an agent writes nothing for long or repeats itself. Nothing is stopped for it. */
	private pointOut(runs: PodaChatState["runs"], nowMs: number): void {
		const working = runs.filter(isWorking);
		for (const id of this.warned.keys()) if (!working.some((run) => run.runId === id)) this.warned.delete(id);
		for (const run of working) {
			let activity: readonly string[] = [];
			let signatures: readonly string[] | undefined;
			let counts: { readonly reads: number; readonly edits: number; readonly commands: number; readonly others: number } | undefined;
			try {
				const output = this.deps.info.runOutput(run.runId);
				activity = output.activity ?? [];
				signatures = output.signatures;
				counts = output.counts;
				this.rememberAdvance(run.runId, output.progress, nowMs);
			} catch {
				// Its log cannot be read now: only its silence is known.
			}
			const lastAction = [...activity].reverse().find((line) => line.startsWith("→ "));
			this.runActions.set(run.runId, lastAction ? lastAction.slice(2) : null);
			const agentWrites = this.chat.agents.find((agent) => agent.slot.toLowerCase() === run.slot.toLowerCase())?.canWrite === true;
			const started = Date.parse(run.startedAt);
			const elapsedMs = Number.isFinite(started) ? Math.max(0, nowMs - started) : 0;
			const signs = runSigns({ idleMs: run.lastActivityAt ? nowMs - run.lastActivityAt : 0, activity, ...(signatures ? { signatures } : {}), ...(counts ? { counts } : {}), writes: agentWrites, elapsedMs });
			const before = this.warned.get(run.runId);
			const repeatedKey = signs.repeated ? `${signs.repeated.action} ${signs.repeated.signature ?? ""}` : null;
			this.warned.set(run.runId, { idle: signs.idleMs !== null, action: repeatedKey, explored: signs.exploration !== null });
			const what = [
				...(signs.idleMs !== null && !before?.idle ? [`lleva ${shortDuration(signs.idleMs)} sin actividad: puede estar atascado o solo pensando`] : []),
				...(signs.repeated && before?.action !== repeatedKey ? [`repitió ${signs.repeated.times} veces seguidas la misma acción (${signs.repeated.action})`] : []),
				...(signs.exploration && !before?.explored ? [`está explorando: ${signs.exploration.reads} lecturas, ${signs.exploration.commands} órdenes, ninguna edición todavía; puede haber escrito con órdenes`] : []),
			];
			if (what.length > 0) this.say("system", `⚠ ${run.slot} ${what.join(" y ")}. Sigue en marcha: /ir ${run.slot} lo muestra, /detener ${run.slot} lo para.`);
		}
	}

	/** True while the duck moves. */
	public splashing(nowMs: number): boolean {
		return this.chat.fresh && nowMs - this.chat.splashAt < SPLASH_MS + SPLASH_BOB_MS + 200;
	}

	/** True while the screen has something that moves: the duck, an agent at work. */
	public animating(nowMs: number): boolean {
		return this.splashing(nowMs) || this.chat.pending !== null || this.chat.runs.some((run) => run.status === "running" || run.status === "pending");
	}

	public unconfirmed(): readonly string[] {
		return this.unconfirmedStops;
	}

	/** Stops what runs and waits until it really ended, or until it says it could not confirm it. */
	public async cancelAndWait(): Promise<void> {
		this.flushTurn?.();
		this.stopInsight();
		if (this.call) {
			this.cancel();
			await this.callDone?.catch(() => undefined);
			// PODA is closing: the turn is written with the readings there are.
			await Promise.resolve();
			this.flushTurn?.();
			// The orchestrator is gone now, so nothing new starts: a second look catches what began as it died.
			this.chainStop(this.cancelledTurn);
		}
		await Promise.all(this.stops.values());
	}

	private get chat(): PodaChatState {
		return this.host.chat();
	}

	private say(kind: PodaChatEntry["kind"], text: string, who = "PODA", held?: PodaChatEntry["held"], turnId?: string): void {
		// The first thing the user says ends the welcome.
		// What the user writes brings the end back; what arrives while they read above does not move them.
		// What an agent, a CLI or an error says may hold a key. What the user types was already looked at before it is sent.
		if (kind !== "user") text = redactSecretsInText(text);
		this.host.setChat({ entries: [...this.chat.entries, { kind, who, text, at: now(), ...(held ? { held } : {}), ...(turnId ? { turnId } : {}) }], ...(kind === "user" ? { fresh: false, scroll: 0, scrollBase: null } : {}) });
	}

	/** Moves the conversation by lines, up when positive. Once the user leaves its end, lines that arrive do not move it. */
	private scrollChat(lines: number): void {
		const { scroll, scrollBase } = this.chat;
		const anchored = typeof scrollBase === "number";
		if (!anchored && scroll === 0 && lines <= 0) return;
		const view = this.host.chatView?.() ?? null;
		if (view === null) {
			this.callsAnchor = null;
			return this.host.setChat({ scroll: Math.max(0, scroll + lines), scrollBase: null });
		}
		const base = anchored ? scrollBase : view.lines;
		const from = anchored ? scroll : 0;
		// At most until the first line is at the top; back at the newest one, it follows the end again.
		const next = Math.min(from + lines, base - Math.min(view.rows, view.lines));
		this.callsAnchor = null;
		if (next <= 0 && base - next >= view.lines) return this.host.setChat({ scroll: 0, scrollBase: null });
		this.host.setChat({ scroll: next, scrollBase: base });
	}

	// ── keys ────────────────────────────────────────────────────────────────

	public press(input: string | undefined, key: PodaConversationKey): void {
		const name = key.name ?? "";
		const selection = this.chat.selection;
		let editorSelection: PodaEditorRange | null = selection?.pane === "editor" ? { anchor: selection.anchor, focus: selection.focus } : null;
		const paneSelection = selection !== null && selection.pane !== "editor";
		if (paneSelection) this.host.setChat({ selection: null });
		const clearEditorSelection = (): void => {
			if (editorSelection) this.host.setChat({ selection: null });
			editorSelection = null;
		};
		// Deleting a selection of the conversation removes only that selection; the editor stays as it is.
		if (paneSelection && (name === "backspace" || name === "delete")) return;
		// The suggestion is taken with Tab, or with → at the end of an empty line, never with Shift.
		if (!this.chat.menu && !this.chat.picker && !this.chat.viewer && this.chat.editor.text === "" && this.chat.insights && this.chat.suggestion && ((name === "tab" && !key.shift) || (name === "right" && !key.shift))) {
			clearEditorSelection();
			const text = this.chat.suggestion;
			return this.edit({ text, cursor: Array.from(text).length });
		}
		if (key.meta) {
			clearEditorSelection();
			if (name === "t") {
				// A change of CLI that was left half chosen in `/resumen` is not this one.
				this.recoverySwitchPending = false;
				return this.openPicker("cli");
			}
			if (name === "m") return this.openPicker("model");
			if (name === "a") return this.openPicker("runs");
			if (name === "b") return this.host.setChat({ inspector: { ...this.chat.inspector, visible: !this.chat.inspector.visible } });
			if (name === "f") return this.host.setChat({ inspector: { ...this.chat.inspector, fleetOpen: !this.chat.inspector.fleetOpen, scroll: 0 } });
			if (name === "up" || name === "down") return this.host.setChat({ inspector: { ...this.chat.inspector, scroll: Math.max(0, this.chat.inspector.scroll + (name === "up" ? -3 : 3)) } });
		}
		if (key.shift && name === "tab") {
			clearEditorSelection();
			return this.cycleEffort();
		}
		if (this.chat.viewer && !this.chat.picker) {
			clearEditorSelection();
			return this.pressViewer(name);
		}
		if (this.chat.picker) {
			clearEditorSelection();
			return this.pressPicker(input, key);
		}
		if (this.chat.menu && ["up", "down", "tab", "return", "enter", "escape"].includes(name) && !key.shift) {
			clearEditorSelection();
			return this.pressMenu(name);
		}
		if (name === "pageup" || name === "pagedown") {
			clearEditorSelection();
			return this.scrollChat(name === "pageup" ? 8 : -8);
		}
		if (name === "end" && !key.shift && (key.ctrl || (!editorSelection && (typeof this.chat.scrollBase === "number" || this.chat.scroll > 0)))) {
			clearEditorSelection();
			this.callsAnchor = null;
			return this.host.setChat({ scroll: 0, scrollBase: null });
		}
		if (name === "return" || name === "enter") {
			clearEditorSelection();
			return this.submit();
		}
		if (name === "escape") {
			clearEditorSelection();
			this.historyAt = null;
			return this.edit(EMPTY_PODA_EDITOR);
		}
		if (name === "up" || name === "down") {
			clearEditorSelection();
			return this.browseHistory(name === "up" ? -1 : 1);
		}
		if (name === "tab") {
			clearEditorSelection();
			return;
		}
		this.historyAt = null;
		const edited = editPodaInput(this.chat.editor, key, podaTypedText(input, key), editorSelection);
		this.edit(edited, edited.selection ?? null);
	}

	/** What the mouse did, read against what the last frame drew. */
	public mouse(event: PodaMouseEvent, layout: PodaLayout): void {
		const paneAt = layout.panes.find((pane) => event.row >= pane.top && event.row < pane.top + pane.height && event.col >= pane.left && event.col < pane.left + pane.width);
		const pointIn = (name: PodaPaneName): PodaPoint | null => {
			const pane = layout.panes.find((candidate) => candidate.name === name);
			if (!pane) return null;
			const row = Math.max(0, Math.min(pane.height - 1, event.row - pane.top));
			return { row: Math.min(pane.first + row, Math.max(0, pane.rows.length - 1)), col: Math.max(0, Math.min(pane.width - 1, event.col - pane.left)) };
		};
		if (event.kind === "wheel-up" || event.kind === "wheel-down") {
			const up = event.kind === "wheel-up";
			if (this.chat.picker) {
				const count = Math.max(1, this.chat.picker.items.length);
				return this.host.setChat({ picker: { ...this.chat.picker, index: (this.chat.picker.index + (up ? -1 : 1) + count) % count } });
			}
			if (paneAt?.name === "side") return this.host.setChat({ inspector: { ...this.chat.inspector, scroll: Math.max(0, this.chat.inspector.scroll + (up ? -3 : 3)) } });
			if (this.chat.viewer) return this.host.setChat({ viewer: { ...this.chat.viewer, scroll: Math.max(0, this.chat.viewer.scroll + (up ? 3 : -3)) } });
			return this.scrollChat(up ? 3 : -3);
		}
		if (event.kind === "press" && event.button === 0) {
			const hit = layout.hits.find((candidate) => candidate.row === event.row && event.col >= candidate.col && event.col < candidate.col + candidate.width);
			this.dragging = null;
			if (this.chat.selection) this.host.setChat({ selection: null });
			if (hit) return this.click(hit.action);
			if (paneAt) this.dragging = { pane: paneAt.name, anchor: pointIn(paneAt.name)!, moved: false, rows: paneAt.rows.map((row) => row.text) };
			return;
		}
		if (event.kind === "drag" && this.dragging) {
			const pane = layout.panes.find((candidate) => candidate.name === this.dragging!.pane);
			if (!pane) return this.dropSelection();
			// Dragging past the edge of the conversation scrolls it, so that a long answer can be taken whole.
			if (pane.name === "chat" && event.row < pane.top) this.scrollChat(1);
			if (pane.name === "chat" && event.row >= pane.top + pane.height) this.scrollChat(-1);
			const focus = pointIn(pane.name)!;
			// The chosen rows changed under the mouse (the window was resized, a list was redrawn): the selection would no longer be what was chosen.
			if (!this.sameRows(pane, this.dragging.anchor.row, focus.row)) return this.dropSelection();
			this.dragging.moved = true;
			if (pane.name === "editor") {
				const range = editorSelectionFromPoints(pane, this.dragging.anchor, focus);
				return this.host.setChat({ selection: range });
			}
			return this.host.setChat({ selection: { pane: pane.name, anchor: this.dragging.anchor, focus } });
		}
		if (event.kind === "release" && this.dragging) {
			const { pane: name, moved, rows } = this.dragging;
			this.dragging = null;
			const selection = this.chat.selection;
			const pane = layout.panes.find((candidate) => candidate.name === name);
			if (!moved || !selection) return;
			if (!pane) return this.dropSelection();
			if (selection.pane === "editor" && this.chat.secretInput) {
				this.host.setChat({ selection: null });
				this.host.notify(SECRET_COPY_NOTICE);
				return;
			}
			if (name === "editor") {
				if (selection.pane !== "editor" || !this.sameEditorRows(pane, rows)) return this.dropSelection();
			} else if (selection.pane === "editor" || !this.sameRows(pane, selection.anchor.row, selection.focus.row, rows)) return this.dropSelection();
			const text = this.selectionContent(selection, layout);
			if (!text) return;
			void this.deps.info.copy(text).then((ok) => this.host.notify(ok ? `Copiado: ${Array.from(text).length} caracteres. Esc o cualquier tecla quita la selección.` : NOT_COPIED), () => this.host.notify(NOT_COPIED));
		}
	}

	/** The text of any selection: a slice of the editor, or the rows of another pane. */
	private selectionContent(selection: PodaSelection, layout: PodaLayout): string {
		if (selection.pane === "editor") {
			// While the text looks like a key, nothing of the editor leaves it, not even the count of characters.
			if (this.chat.secretInput) return "";
			const chars = Array.from(this.chat.editor.text);
			const start = Math.max(0, Math.min(selection.anchor, selection.focus, chars.length));
			const end = Math.max(0, Math.min(Math.max(selection.anchor, selection.focus), chars.length));
			return chars.slice(start, end).join("");
		}
		const pane = layout.panes.find((candidate) => candidate.name === selection.pane);
		return pane ? selectedText(pane, selection) : "";
	}

	private sameEditorRows(pane: { readonly rows: readonly { readonly text: string }[] }, before: readonly string[]): boolean {
		return pane.rows.length === before.length && pane.rows.every((row, index) => row.text === before[index]);
	}

	/** Ctrl+C on a selection: copies it again and lets it go. False when nothing is selected. */
	public copySelection(layout: PodaLayout): boolean {
		const selection = this.chat.selection;
		if (!selection) return false;
		const secret = selection.pane === "editor" && this.chat.secretInput;
		const text = this.selectionContent(selection, layout);
		this.host.setChat({ selection: null });
		if (secret) {
			this.host.notify(SECRET_COPY_NOTICE);
			return true;
		}
		if (!text) return true;
		void this.deps.info.copy(text).then((ok) => this.host.notify(ok ? `Copiado: ${Array.from(text).length} caracteres.` : NOT_COPIED), () => this.host.notify(NOT_COPIED));
		return true;
	}

	/** The rows between two points are the same as when the drag began: a line that changes elsewhere (a clock, a new answer below) does not count. */
	private sameRows(pane: { readonly rows: readonly { readonly text: string }[] }, from: number, to: number, before = this.dragging?.rows): boolean {
		if (!before) return false;
		for (let row = Math.min(from, to); row <= Math.max(from, to); row++) if (pane.rows[row]?.text !== before[row]) return false;
		return true;
	}

	private dropSelection(): void {
		this.dragging = null;
		this.host.setChat({ selection: null });
		this.host.notify("El contenido cambió mientras seleccionabas: vuelve a seleccionar.");
	}

	private click(action: PodaHitAction): void {
		switch (action.kind) {
			case "fold":
				return this.host.setChat({ inspector: { ...this.chat.inspector, ...(action.section === "fleet" ? { fleetOpen: !this.chat.inspector.fleetOpen, scroll: 0 } : { changesOpen: !this.chat.inspector.changesOpen }) } });
			case "calls": {
				const open = this.chat.openCalls ?? [];
				if (open.includes(action.key)) {
					const closed: Partial<PodaChatState> = { openCalls: open.filter((key) => key !== action.key) };
					if (this.callsAnchor === action.key) {
						this.callsAnchor = null;
						return this.host.setChat({ ...closed, scroll: 0, scrollBase: null });
					}
					return this.host.setChat(closed);
				}
				const opened: Partial<PodaChatState> = { openCalls: [...open, action.key] };
				if (typeof this.chat.scrollBase !== "number" && this.chat.scroll === 0) {
					const view = this.host.chatView?.() ?? null;
					if (view !== null) {
						this.callsAnchor = action.key;
						return this.host.setChat({ ...opened, scroll: 0, scrollBase: view.lines });
					}
				}
				return this.host.setChat(opened);
			}
			case "run": {
				const run = this.chat.runs.find((candidate) => candidate.runId === action.runId);
				return run ? this.openRun(run) : undefined;
			}
			case "agent":
				return void this.sendMessage(action.slot, "");
			case "change":
				this.openViewer(`diff · ${action.path}`, "Leyendo…");
				return void this.deps.info.diff(this.deps.workingDir, action.path).then((text) => this.openViewer(`diff · ${action.path}`, text), (err) => this.say("error", message(err)));
			case "picker": {
				const picker = this.chat.picker;
				if (!picker || !picker.items.some((item) => item.id === action.id)) return;
				return this.choose(picker, action.id);
			}
			case "menu": {
				const menu = this.chat.menu;
				const index = menu ? menu.items.findIndex((item) => item.value === action.value) : -1;
				if (!menu || index < 0) return;
				this.host.setChat({ menu: { ...menu, index } });
				return this.pressMenu("return");
			}
			case "chip":
				if (action.chip === "cli") {
					this.recoverySwitchPending = false;
					return this.openPicker("cli");
				}
				if (action.chip === "model") return this.openPicker("model");
				if (action.chip === "effort") return this.openPicker("effort");
				if (action.chip === "agent") return this.openPicker("fleet");
				return this.openPicker("runs");
			case "scroll_bottom":
				this.callsAnchor = null;
				return this.host.setChat({ scroll: 0, scrollBase: null });
		}
	}

	/** After an answer of the orchestrator: a line about the session and a guess of the next message. */
	private requestInsight(generation: number, parent: string): void {
		const port = this.deps.insight;
		if (!port) return;
		// Read again each time: another screen may have turned them off.
		const choice = this.insightPreference;
		if (choice === null) return this.tellInsightsOff();
		if (choice === "off" || !this.chat.insights) return;
		// A message that holds a registered key, or anything that looks like a secret, does not go to another model.
		// Only the last messages are read, and checked; the rest of the conversation is not scanned again after every answer.
		const history: { role: "user" | "assistant"; text: string }[] = [];
		for (let at = this.chat.entries.length - 1; at >= 0 && history.length < 6; at--) {
			const entry = this.chat.entries[at]!;
			// From here back it was talked with another provider: that only goes to Claude when the user said so.
			if (choice !== "all" && (entry.kind === "agent" || entry.kind === "error") && entry.who !== "claude" && entry.who !== "PODA") break;
			if (entry.kind === "user" || entry.kind === "agent") history.unshift({ role: entry.kind === "user" ? "user" : "assistant", text: entry.text });
		}
		if (history.length === 0) return void (this.insightHeld = "se habló con otro proveedor y solo permitiste las conversaciones con Claude");
		const safe = this.deps.guardOk() ? history.filter((message) => !this.deps.isSecret(message.text)) : [];
		this.insightHeld = safe.length === 0 ? "los mensajes pueden contener una clave" : this.insightRefusal(safe);
		if (this.insightHeld) return;
		this.insightCall?.cancel();
		const asked = ++this.insightAsked;
		const call = port.ask(safe);
		this.insightCall = call;
		const startedAt = Date.now();
		this.insightSpentAt = startedAt;
		void call.done.catch(() => null).then((insight) => {
			this.insightSpentAt = Date.now();
			if (this.insightCall === call) this.insightCall = null;
			// One that was cut, or whose answer could not be read, spent something that nobody reported.
			this.recordAux("suggestion", parent, startedAt, { harness: "claude", model: "haiku", ok: insight !== null, account: insight?.account ?? null });
			if (!insight) return;
			if (insight.costUsd) this.host.setChat({ cost: this.chat.cost + insight.costUsd });
			// A newer answer, a conversation that was cleared, or suggestions turned off make this one old.
			if (asked !== this.insightAsked || generation !== this.generation || this.chat.pending || !this.chat.insights) return;
			if (!insight.recap && !insight.suggestion) return;
			this.host.setChat({ recap: insight.recap || this.chat.recap, suggestion: insight.suggestion || null });
		});
	}

	/** What the user chose, or null when they never did. */
	private get insightPreference(): PodaInsightPreference | null {
		try {
			const { preference } = this.deps.insight ?? {};
			return preference ? preference.read() : this.insightChoice;
		} catch {
			return "off";
		}
	}

	private get insightOn(): boolean {
		const choice = this.deps.insight ? this.insightPreference : null;
		return choice !== null && choice !== "off";
	}

	/** Why these messages may not go to another model now, or null. What cannot be checked is not sent. */
	private insightRefusal(messages: readonly { readonly role: string; readonly text: string }[]): string | null {
		try {
			if (this.dataFloor === "critico" || messages.some(({ text }) => detectDataFloor({ task: text }).tier === "critico")) return "la conversación es de nivel crítico";
			if (this.deps.agents.fleets?.(this.deps.workingDir).items.some((fleet) => fleet.active && fleet.tier === "critico")) return "la flota de este proyecto es de nivel crítico";
			// Which restriction forbids it is not guessed: with any of them, nothing else is called.
			const task = this.activeTaskId && this.deps.tasks?.enabled ? this.deps.tasks.getTask(this.activeTaskId) : null;
			if ((task?.constraints.length ?? 0) > 0 || messages.some(({ role, text }) => role === "user" && extractCriticalConstraints(text).length > 0)) return "la tarea tiene restricciones tuyas";
			return null;
		} catch {
			return "no pude comprobar las restricciones de la tarea";
		}
	}

	/** Who had suggestions before the choice was kept never said yes to them: they are told once, and nothing is sent. */
	private tellInsightsOff(): void {
		if (this.insightOffTold) return;
		this.insightOffTold = true;
		try {
			if (!this.deps.delegations?.history?.().some((record) => record.kind === "aux" && record.aux === "suggestion")) return;
		} catch {
			return;
		}
		this.say("system", `Las sugerencias quedaron apagadas: no tengo guardado que las quisieras. ${INSIGHT_TERMS} ${INSIGHT_CHOICES}`);
	}

	private insightCommand(args: string): void {
		const asked = args.trim().toLowerCase().replace("í", "i");
		const wanted: PodaInsightPreference | null = asked === "si" ? "claude" : asked === "todas" ? "all" : asked === "no" || (asked === "" && this.chat.insights) ? "off" : null;
		if (wanted === null) {
			if (asked !== "" && asked !== "estado") return this.say("error", "Uso: /sugerencias si, /sugerencias todas, /sugerencias no o /sugerencias estado.");
			const state = !this.chat.insights ? "apagadas" : this.insightPreference === "all" ? "encendidas para cualquier conversación" : "encendidas para las conversaciones con Claude";
			return this.say("system", `Sugerencias: ${state}. ${INSIGHT_TERMS} ${INSIGHT_CHOICES}${this.chat.insights && this.insightHeld ? ` Tras la última respuesta no envié nada: ${this.insightHeld}.` : ""}`);
		}
		const off = wanted === "off";
		if (off) {
			this.stopInsight();
			this.host.setChat({ insights: false, recap: null, suggestion: null });
		}
		this.insightChoice = wanted;
		try {
			this.deps.insight?.preference?.save(wanted);
		} catch (err) {
			return this.say("error", `No pude guardar la elección: ${message(err)}. ${off ? "Están apagadas hasta que cierres PODA." : "Siguen como estaban."}`);
		}
		if (off) return this.say("system", "Resumen y sugerencia apagados. Queda guardado: no se llama a Claude Haiku ni se le envía nada, tampoco al reiniciar PODA o cambiar de CLI.");
		this.host.setChat({ insights: true });
		this.say("system", `Resumen y sugerencia encendidos ${wanted === "all" ? "para cualquier conversación, también con otros proveedores" : "para las conversaciones con Claude"}. Queda guardado. ${INSIGHT_TERMS} No se envía nada si la conversación es de nivel crítico o la tarea tiene restricciones.`);
	}

	private pressViewer(name: string): void {
		const viewer = this.chat.viewer!;
		if (name === "escape") {
			this.stopConfirm = null;
			return this.host.setChat({ viewer: null });
		}
		if (name === "pageup" || name === "up") return this.host.setChat({ viewer: { ...viewer, scroll: viewer.scroll + (name === "up" ? 1 : 10) } });
		if (name === "pagedown" || name === "down") return this.host.setChat({ viewer: { ...viewer, scroll: Math.max(0, viewer.scroll - (name === "down" ? 1 : 10)) } });
		if (name === "end") return this.host.setChat({ viewer: { ...viewer, scroll: 0 } });
		if (name === "c" && viewer.runId) {
			if (this.stopConfirm !== viewer.runId) {
				this.stopConfirm = viewer.runId;
				return this.host.notify("Pulsa c otra vez para detener este agente.");
			}
			this.stopConfirm = null;
			this.stopOne({ runId: viewer.runId, slot: this.chat.runs.find((run) => run.runId === viewer.runId)?.slot ?? viewer.runId });
		}
	}

	/** The runs of this screen as they are now, or as they were last seen when they cannot be read. */
	private currentRuns(): PodaChatState["runs"] {
		try {
			return this.deps.info.runs(this.terminalId);
		} catch {
			return this.chat.runs;
		}
	}

	/** Stops one agent and says what became of it: stopped, already finished, or not confirmed. */
	private stopOne(run: { readonly runId: string; readonly slot: string }): void {
		const read = (): PodaChatState["runs"][number] | undefined => this.currentRuns().find((candidate) => candidate.runId === run.runId);
		const tell = (kind: "system" | "error", text: string): void => {
			this.say(kind, text);
			// The window of an agent covers the conversation.
			if (this.chat.viewer) this.host.notify(text);
		};
		const finished = (): void => tell("system", `${run.slot} ya había terminado: no detuve nada (${run.runId}).`);
		const before = read();
		if (before && !isWorking(before)) return finished();
		this.host.notify(`Deteniendo a ${run.slot}…`);
		void this.deps.info
			.stopRuns([run.runId], { byUser: true })
			.catch(() => [run.runId])
			.then((unresolved) => {
				this.poll(Date.now(), true);
				if (!unresolved.includes(run.runId)) return read()?.status === "completed" ? finished() : tell("system", `${run.slot} detenido (${run.runId}).`);
				const text = `No pude confirmar que se detuviera ${run.slot} (${run.runId}). Puede seguir gastando.`;
				if (!this.unresolvedRuns.has(run.runId)) this.unconfirmedStops.push(text);
				this.unresolvedRuns.add(run.runId);
				tell("error", text);
			});
	}

	/** /detener: the agent that was named, by its slot or the beginning of its run, or the only one that works. */
	private stopNamed(ref: string): void {
		const runs = this.currentRuns();
		const wanted = ref.trim().toLowerCase();
		const named = wanted ? runs.filter((run) => run.slot.toLowerCase() === wanted || run.runId.toLowerCase().startsWith(wanted)) : runs;
		const working = named.filter(isWorking);
		if (working.length === 1) return this.stopOne(working[0]!);
		if (working.length > 1) {
			this.host.setChat({ runs });
			return this.openPicker("stop");
		}
		if (!wanted) return this.host.notify("Ningún agente está trabajando ahora.");
		if (named.length > 0) return this.stopOne(named[0]!);
		this.say("error", `No encuentro a ${ref.trim()} entre los agentes de esta pantalla. /detener sin nombre muestra los que trabajan.`);
	}

	private openViewer(title: string, text: string, runId: string | null = null): void {
		this.host.setChat({ viewer: { title, lines: text.split("\n"), scroll: 0, runId }, picker: null, menu: null });
	}

	/** Pasted text arrives whole: its line breaks are spaces and it never sends the message. */
	public paste(text: string): void {
		if (this.chat.picker) return this.pressPicker(text, {});
		const selection = this.chat.selection;
		const editorSelection: PodaEditorRange | null = selection?.pane === "editor" ? { anchor: selection.anchor, focus: selection.focus } : null;
		if (selection && selection.pane !== "editor") this.host.setChat({ selection: null });
		this.historyAt = null;
		const typed = podaTypedText(text, {});
		// More than a word: what it asks to read, or forbids, may not be said by the user.
		if (/[\\/\s]/.test(typed) && this.pastedTexts.push(typed.normalize("NFC")) > 50) this.pastedTexts.shift();
		const edited = editPodaInput(this.chat.editor, {}, typed, editorSelection);
		this.edit(edited, edited.selection ?? null);
	}

	private edit(editor: PodaChatState["editor"], range: PodaEditorRange | null = null): void {
		if (editor.text.length > MAX_INPUT_CHARS) return this.host.notify(`Demasiado largo: el máximo son ${MAX_INPUT_CHARS.toLocaleString("es")} caracteres. Pásalo en un archivo.`);
		// Closing the menu holds for that text only.
		if (this.dismissed !== editor.text) this.dismissed = null;
		// A key is hidden as soon as it is typed or pasted, in a message or in a command.
		const secretInput = editor.text.length > 0 && this.deps.isSecret(editor.text);
		const selection = range && range.anchor !== range.focus ? { pane: "editor" as const, anchor: range.anchor, focus: range.focus } : null;
		// Moving the cursor or selecting with Ctrl+A does not change the text: the menu and its chosen item stay.
		const menu = editor.text === this.chat.editor.text && this.chat.menu ? this.chat.menu : this.menuFor(editor.text);
		this.host.setChat({ editor, selection, menu, secretInput });
	}

	private menuFor(text: string): PodaMenu | null {
		if (!/^[@/]\S*$/.test(text) || this.dismissed === text) return null;
		const typed = text.toLowerCase();
		const items = text.startsWith("/")
			? PODA_COMMANDS.filter(([command]) => command.startsWith(typed)).map(([value, detail]) => ({ value, detail }))
			: this.chat.agents.filter((agent) => `@${agent.slot}`.toLowerCase().startsWith(typed)).map((agent) => ({ value: `@${agent.slot}`, detail: `${agent.harness} · ${agent.role} · ${agent.model}` }));
		return items.length > 0 ? { items, index: 0 } : null;
	}

	private pressMenu(name: string): void {
		const menu = this.chat.menu!;
		if (name === "escape") {
			this.dismissed = this.chat.editor.text;
			return this.host.setChat({ menu: null });
		}
		if (name === "up" || name === "down") return this.host.setChat({ menu: { ...menu, index: (menu.index + (name === "up" ? -1 : 1) + menu.items.length) % menu.items.length } });
		const chosen = menu.items[menu.index]!.value;
		if (chosen.startsWith("@")) {
			const text = `${chosen} `;
			return this.host.setChat({ editor: { text, cursor: text.length }, selection: null, menu: null });
		}
		this.host.setChat({ editor: EMPTY_PODA_EDITOR, selection: null, menu: null });
		this.runCommand(chosen.slice(1));
	}

	/** Earlier messages, as in a shell. Going past the newest one leaves the line empty. */
	private browseHistory(step: -1 | 1): void {
		if (this.history.length === 0) return;
		const next = this.historyAt === null ? (step === -1 ? this.history.length - 1 : null) : this.historyAt + step;
		if (next === null || next >= this.history.length) {
			this.historyAt = null;
			return this.edit(EMPTY_PODA_EDITOR);
		}
		this.historyAt = Math.max(0, next);
		const text = this.history[this.historyAt]!;
		this.edit({ text, cursor: Array.from(text).length });
	}

	private submit(): void {
		const raw = this.chat.editor.text;
		const parsed = parsePodaChatInput(raw);
		if (parsed.kind === "empty") return;
		// Before the history, the screen and any agent: what was typed is dropped, a command or a message.
		// The text as typed, and a command without its slash: a key may begin with one.
		if (this.deps.isSecret(raw) || (parsed.kind === "command" && this.deps.isSecret(raw.slice(raw.indexOf("/") + 1)))) {
			this.host.setChat({ editor: EMPTY_PODA_EDITOR, selection: null, menu: null, secretInput: false });
			return this.say("error", "Eso parece contener una clave o un secreto: no lo envié ni lo guardé. Las claves se registran con /claves.");
		}
		if (parsed.kind === "message" && !this.deps.guardOk()) {
			this.host.setChat({ editor: EMPTY_PODA_EDITOR, selection: null, menu: null, secretInput: false });
			return this.say("error", "No puedo comprobar que el mensaje no contenga tu clave registrada, porque no pude leerla. Regístrala de nuevo con /claves.");
		}
		// A message that nobody can take now stays where it was written.
		if (parsed.kind === "message" && !this.sendMessage(parsed.agent, parsed.text)) return;
		this.history.push(raw);
		this.historyAt = null;
		this.dismissed = null;
		this.host.setChat({ editor: EMPTY_PODA_EDITOR, selection: null, menu: null, secretInput: false });
		if (parsed.kind === "command") this.runCommand(parsed.name, parsed.args);
	}

	// ── lists to choose from ────────────────────────────────────────────────

	private openPicker(kind: PodaPicker["kind"], keepIndex = false): void {
		// Only what changes the conversation waits: a model, an effort or an agent of the fleet holds from the next message or
		// delegation, as in Pi, and the one at work keeps what it started with.
		if (this.chat.pending && (kind === "cli" || kind === "sessions")) return this.host.notify("Espera a que termine lo que está en marcha.");
		const { orchestrator: o, clis, agents } = this.chat;
		let items: PodaPickerItem[];
		let title: string;
		let hint = "↑↓ mover   Enter elegir   Esc cerrar";
		let filterable = false;
		let index = 0;
		if (kind === "cli") {
			title = "Terminal del orquestador";
			const withInternals = new Set(["codex", "mcode", "commandcode", "antigravity"]);
			items = clis.map((cli) => ({
				id: cli.name,
				label: `${cli.available ? "●" : "○"} ${cli.name}`,
				detail: !cli.available
					? "no está instalada"
					: cli.clean
						? withInternals.has(cli.name)
							? "stock, con idu_do y herramientas internas"
							: "se abre limpia, con una sola herramienta"
						: PODA_CLI_REFUSALS[cli.name] ?? "PODA todavía no sabe dejarla limpia",
				tone: !cli.available ? "dim" : cli.clean ? "good" : "warn",
			}));
			index = Math.max(0, clis.findIndex((cli) => cli.name === o.cli));
		} else if (kind === "model") {
			title = `Modelo de ${o.cli}`;
			filterable = true;
			hint = "↑↓ mover   Enter elegir   escribe otro modelo y Enter   Esc cerrar";
			items = this.modelsOf(o.cli).slice(0, 400).map((model) => ({ id: model, label: model, detail: model === o.model ? "✓ actual" : "", tone: "good" }));
		} else if (kind === "effort") {
			title = `Esfuerzo de ${o.cli}`;
			items = podaEffortsFor(o.cli).map((effort) => ({ id: effort, label: effort, detail: effort === o.effort ? "✓ actual" : effort === "auto" ? "lo decide la CLI" : "", tone: "good" }));
			index = Math.max(0, items.findIndex((item) => item.id === o.effort));
		} else if (kind === "runs") {
			const runs = [...this.chat.runs].sort((a, b) => Number(isWorking(b)) - Number(isWorking(a)));
			if (runs.length === 0) return this.host.notify("Ningún agente ha trabajado desde que abriste PODA.");
			title = `Agentes · ${runs.filter(isWorking).length} trabajando de ${runs.length}`;
			hint = "↑↓ mover   Enter abrir su terminal   Esc cerrar";
			items = runs.map((run) => {
				const extra = isWorking(run) ? this.runAdvances.get(run.runId)?.text : this.runSummaries.get(run.runId);
				return {
					id: run.runId,
					label: `${isWorking(run) ? "●" : run.status === "completed" ? "✓" : "✗"} ${run.slot}`,
					detail: `${run.harness} · ${run.model} · ${run.status}${extra ? ` · ${extra}` : ""}`,
					tone: isWorking(run) ? "good" : run.status === "completed" ? "dim" : "warn",
				};
			});
		} else if (kind === "stop") {
			const runs = this.chat.runs.filter(isWorking);
			title = `Detener un agente · ${runs.length} trabajando`;
			hint = "↑↓ mover   Enter detenerlo   Esc cerrar";
			items = runs.map((run) => ({ id: run.runId, label: `● ${run.slot}`, detail: `${run.harness} · ${run.model} · ${run.runId}`, tone: "warn" }));
		} else if (kind === "changes") {
			if (this.chat.changes.length === 0) return this.host.notify("Sin archivos modificados en el proyecto.");
			title = `Archivos modificados · ${this.chat.changes.length}`;
			hint = "↑↓ mover   Enter ver el diff   Esc cerrar";
			items = this.chat.changes.map((change) => ({ id: change.path, label: `${change.status.padEnd(2)} ${change.path}`, detail: change.added === null ? "nuevo o binario" : `+${change.added} -${change.removed}`, tone: change.status.includes("?") ? "warn" : "plain" }));
		} else if (kind === "sessions") {
			let found: readonly { id: string; modifiedAt: string; title: string; bytes: number; origin: "sdk" | "cli"; cli?: string; linkedCount?: number }[];
			let allTasks: ReturnType<PodaTaskStore["listTasks"]> = [];
			try {
				allTasks = this.deps.tasks?.listTasks() ?? [];
			} catch {
				allTasks = [];
			}
			const isPendingDecision = (t: (typeof allTasks)[number]) =>
				t.decisions.some((d) => !d.resolved) || t.operations.some((op) => op.state === "unknown" || op.state === "pending_approval");
			const interrupted = allTasks.filter((t) => t.state === "interrupted");
			const suspended = allTasks.filter((t) => t.state === "suspended");
			const awaitingDecision = allTasks.filter((t) => t.state === "active" && isPendingDecision(t));
			const activeRec = allTasks.filter((t) => t.state === "active" && !isPendingDecision(t));
			const completed = allTasks.filter((t) => t.state === "completed");
			const recoveryOpenCount = interrupted.length + suspended.length + awaitingDecision.length + activeRec.length;
			const urgentCount = interrupted.length + suspended.length + awaitingDecision.length;
			try {
				// Claude keeps its sessions by folder; the others start in PODA's own folder, so PODA keeps their list.
				// Deduplicate cross-CLI logical conversations when `allConversations` is available, without hiding native CLI sessions.
				const native = o.cli === "claude" ? this.deps.info.cliSessions(o.cli, this.deps.workingDir) : (this.deps.memory?.sessions(o.cli) ?? []);
				const linkedAll = this.deps.memory?.allConversations?.() ?? [];
				const seen = new Set<string>();
				const merged: { id: string; modifiedAt: string; title: string; bytes: number; origin: "sdk" | "cli"; cli?: string; linkedCount?: number }[] = [];
				for (const s of native) {
					const match = linkedAll.find((c) => c.cli === o.cli && c.id === s.id);
					const key = match?.conversationId ?? `${o.cli}:${s.id}`;
					if (seen.has(key)) continue;
					seen.add(key);
					merged.push({ ...s, cli: o.cli, ...(match?.linkedSessions?.length ? { linkedCount: match.linkedSessions.length } : {}) });
				}
				found = merged.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
			} catch (err) {
				return this.say("error", `No pude leer las sesiones de ${o.cli}: ${message(err)}`);
			}
			if (found.length === 0 && recoveryOpenCount === 0 && completed.length === 0) {
				return this.say("system", o.cli === "claude" ? "Claude no tiene sesiones guardadas para esta carpeta." : `${o.cli} todavía no tiene sesiones de PODA en esta carpeta: aparecen aquí desde su primera respuesta.`);
			}
			this.lastSessions = found.map((session) => ({ id: session.id, origin: session.origin }));
			const tabs: readonly { readonly id: string; readonly label: string }[] = [
				{ id: "mine", label: `Mis sesiones (${found.length})` },
				{ id: "recovery", label: `Recuperación (${recoveryOpenCount})${urgentCount > 0 ? ` ⚠ ${urgentCount}` : ""}` },
			];
			const activeTab = this.sessionsTab;
			if (activeTab === "recovery") {
				title = `Recuperación PODA · ${recoveryOpenCount}`;
				hint = "Tab/←→ Mis sesiones   ↑↓ mover   Enter abrir o desplegar   Esc cerrar";
				const rowOf = (task: (typeof allTasks)[number], badge: string, tone: PodaPickerItem["tone"]): PodaPickerItem => ({
					id: `__task:${task.id}`,
					label: `${badge} ${task.title.slice(0, 48)}`,
					detail: task.orchestrator ? `${task.orchestrator.cli} · ${task.orchestrator.model}` : "",
					tone,
				});
				items = [
					...interrupted.map((t) => rowOf(t, "⚠ [interrumpida]", "warn")),
					...suspended.map((t) => rowOf(t, "⏸ [suspendida]", "warn")),
					...awaitingDecision.map((t) => rowOf(t, "○ [decisión]", "warn")),
					...activeRec.map((t) => rowOf(t, "● [activa]", "good")),
					...(completed.length > 0
						? [
								{
									id: "__toggle_completed",
									label: `${this.recoveryShowCompleted ? "▾" : "▸"} Historial completado (${completed.length})`,
									detail: this.recoveryShowCompleted ? "Enter para plegar" : "Enter para desplegar",
									tone: "dim" as const,
								},
								...(this.recoveryShowCompleted ? completed.map((t) => rowOf(t, "✓ [completada]", "dim")) : []),
							]
						: []),
				];
				if (items.length === 0) items = [{ id: "__goto_mine", label: "Sin tareas pendientes de recuperación", detail: "Tab o ← vuelve a Mis sesiones", tone: "dim" }];
			} else {
				title = `Sesiones de ${o.cli} en esta carpeta · ${found.length}`;
				hint = `Tab/←→ Recuperación   ↑↓ mover   Enter abrir   Esc cerrar${urgentCount > 0 ? `   · ⚠ ${urgentCount} en Recuperación` : ""}`;
				items =
					found.length > 0
						? found.map((session): PodaPickerItem => ({
								id: session.id,
								label: `${localStamp(session.modifiedAt)}  ${session.id.slice(0, 8)}`,
								detail: `${session.origin === "cli" ? "[en la CLI] " : ""}${session.title}${session.linkedCount ? ` [+${session.linkedCount} CLI]` : ""}`,
								tone: session.id === this.orchestratorSession ? "good" : "plain",
							}))
						: [{ id: "__goto_recovery", label: "Sin sesiones personales en esta carpeta", detail: "Tab o → abre Recuperación", tone: "dim" }];
			}
			this.host.setChat({ picker: { kind, title, items, index, query: "", hint, filterable, tabs, activeTab }, menu: null });
			return;
		} else if (kind === "routing") {
			const loaded = readOrchestratorRoutingConfig();
			const detected = detectAvailableOrchestratorProfiles({
				clis: this.chat.clis,
				modelsOf: (cli) => this.modelsOf(cli),
				defaultEffortOf: (cli) => podaEffortsFor(cli)[0] ?? "auto",
				configured: loaded.config,
			});
			const habitual = suggestHabitualOrchestrators(
				(this.deps.learning?.() ?? readPodaDelegations())
					.filter((r) => r.kind === "turn" && r.turn)
					.map((r) => ({ cli: r.turn!.cli, model: r.turn!.model, effort: r.turn!.effort })),
				loaded.config,
			);
			const modeText =
				loaded.config.mode === "manual"
					? "manual (disponible · por defecto)"
					: loaded.config.mode === "assisted"
						? "asistida (en preparación · no cambia sola)"
						: "automática (preferencia guardada · aún NO ejecuta cambios reales)";
			title = `Enrutamiento · modo: ${modeText}`;
			hint = "↑↓ mover   Enter gestionar   Esc cerrar";
			items = [
				{ id: "__mode", label: `Modalidad: ${loaded.config.mode}`, detail: modeText, tone: loaded.config.mode === "automatic" ? "warn" : "good" },
				...loaded.config.profiles.map((p, i): PodaPickerItem => ({
					id: `__prof:${p.id}`,
					label: `${i + 1}. ${p.authorized ? "✓" : "○"} ${p.config.cli} · ${p.config.model} · ${p.config.effort}`,
					detail: `${p.authorized ? "autorizado" : "NO autorizado"} · cuota:${p.accountKey ?? "?"}${p.maxBudgetUsd !== undefined ? ` · tope $${p.maxBudgetUsd}` : ""}`,
					tone: p.authorized ? "good" : "dim",
				})),
				...detected
					.filter((d) => !loaded.config.profiles.some((p) => p.config.cli === d.cli && p.config.model === d.model))
					.slice(0, 12)
					.map((d): PodaPickerItem => ({
						id: `__add:${d.cli}:${d.model}`,
						label: `+ [detectado] ${d.cli} · ${d.model} · ${d.effort}`,
						detail: `NO autorizado · cuota:${d.accountKey}${d.clean ? "" : " · sin cápsula limpia"}${d.free ? " · gratis" : ""}`,
						tone: "plain",
					})),
				...habitual.slice(0, 3).map((h): PodaPickerItem => ({
					id: `__add:${h.cli}:${h.model}:${h.effort}`,
					label: `★ [habitual · ${h.uses}×] ${h.cli} · ${h.model} · ${h.effort}`,
					detail: "sugerido por uso previo · NO autorizado automáticamente",
					tone: "dim",
				})),
			];
		} else if (kind === "routing-modes") {
			const loaded = readOrchestratorRoutingConfig();
			title = "Modalidad de enrutamiento (sin conmutación automática real activa)";
			hint = "↑↓ mover   Enter guardar preferencia   Esc volver";
			items = [
				{ id: "manual", label: `${loaded.config.mode === "manual" ? "● " : "○ "}manual (por defecto)`, detail: "disponible · tú eliges siempre", tone: "good" },
				{ id: "assisted", label: `${loaded.config.mode === "assisted" ? "● " : "○ "}asistida`, detail: "en preparación (Fase C probada en aislado; propone sin cambiar sola)", tone: "plain" },
				{ id: "automatic", label: `${loaded.config.mode === "automatic" ? "● " : "○ "}automática`, detail: "SOLO guarda preferencia · todavía NO ejecuta cambios reales", tone: "warn" },
				{ id: "back", label: "← Volver a /enrutamiento", detail: "", tone: "dim" },
			];
		} else if (kind === "routing-profile-actions") {
			const loaded = readOrchestratorRoutingConfig();
			const prof = loaded.config.profiles.find((p) => p.id === this.selectedRoutingProfileId);
			if (!prof) return this.openPicker("routing");
			title = `Perfil · ${prof.config.cli} · ${prof.config.model} · ${prof.config.effort} (cuota: ${prof.accountKey ?? "?"})`;
			hint = "↑↓ mover   Enter aplicar   Esc volver";
			items = [
				{ id: "toggle_auth", label: prof.authorized ? "Desautorizar perfil" : "Autorizar perfil", detail: prof.authorized ? "actualmente autorizado" : "actualmente NO autorizado", tone: prof.authorized ? "warn" : "good" },
				{ id: "up", label: "↑ Subir prioridad", detail: "acercar al primer lugar", tone: "plain" },
				{ id: "down", label: "↓ Bajar prioridad", detail: "alejar del primer lugar", tone: "plain" },
				{ id: "budget_clear", label: "Quitar tope USD", detail: prof.maxBudgetUsd !== undefined ? `actual: $${prof.maxBudgetUsd}` : "sin tope", tone: "dim" },
				{ id: "remove", label: "Quitar de la lista", detail: "no afecta cuentas ni CLIs instaladas", tone: "warn" },
				{ id: "back", label: "← Volver a /enrutamiento", detail: "", tone: "dim" },
			];
		} else if (kind === "terminal-transfer") {
			const target = this.pendingTransferTarget;
			const task = this.activeTaskId ? this.deps.tasks?.getTask(this.activeTaskId) ?? null : null;
			if (!target || !task) return this.openPicker("cli");
			const pkt = this.prepareTaskPacket(task.id, target);
			const activeAgents = this.chat.runs.filter(isWorking).length;
			const uncertainOps = pkt?.reconciledOps.filter((r) => r.status === "needs_decision" || r.status === "pid_reused" || r.status === "revoked").length ?? 0;
			const constraintsCount = pkt?.criticalConstraints.length ?? task.constraints.length;
			title = `${o.cli} · ${o.model} → ${target.cli} · ${target.model} (${target.effort}) · ${task.state} · ${constraintsCount} restr. · ${activeAgents} ag. · ${uncertainOps} inc. · ~${pkt?.estimatedTokens ?? "?"} tok`;
			hint = "↑↓ mover   Enter elegir   Esc cancelar";
			items = [
				{ id: "continue_task", label: "Continuar trabajo actual", detail: pkt?.completeness.status === "incomplete" ? "el contexto no cabe entero: antes de enviar tu mensaje te preguntaré qué va" : "mismo hilo lógico y restricciones; no autoriza permanentemente el destino", tone: "good" },
				{ id: "new_conv", label: "Iniciar conversación nueva", detail: "no hereda la tarea ni las restricciones anteriores", tone: "plain" },
				{ id: "review_ctx", label: "Revisar contexto que se transferirá", detail: `muestra paquete compacto (~${pkt?.estimatedTokens ?? "?"} tok) sin enviar nada`, tone: "plain" },
				{ id: "cancel", label: "Cancelar", detail: `mantener ${o.cli} · ${o.model}`, tone: "dim" },
			];
		} else if (kind === "context-choice") {
			const text = this.pendingContextText;
			const taskId = this.activeTaskId;
			const options = { native: this.orchestratorSession, currentText: text };
			const some = taskId ? this.prepareTaskPacket(taskId, o, { ...options, again: true }) : null;
			const all = taskId ? this.prepareTaskPacket(taskId, o, { ...options, everything: true }) : null;
			if (!some || !all) return;
			const { completeness: left } = some;
			this.say("system", ["Tu mensaje sigue en el editor: no lo he enviado.", ...left.told].join("\n"));
			hint = "↑↓ mover   Enter elegir   Esc volver al editor";
			const doubt = left.ambiguousRefs?.[0];
			const allGoes = all.completeness.status === "complete" && this.overRoom(o.cli, all, text) <= 0;
			const someGoes = this.overRoom(o.cli, some, text) <= 0;
			title = doubt ? `¿A cuál te refieres con «${doubt.label}»? Hay ${doubt.replies.length} respuestas anteriores` : `Contexto incompleto para ${o.cli} · ${o.model}: ¿qué envío?`;
			// Which one it is comes first, and only the user knows it: until then nothing can be sent. The newest goes first.
			items = doubt ? [
				...doubt.replies.map((seq, i): PodaPickerItem => ({ id: `ref:${seq}`, label: doubt.says[i] || `respuesta #${seq}`, detail: `respuesta #${seq}`, tone: "plain" })).reverse(),
				{ id: "back", label: "Volver al editor", detail: "no se envía nada", tone: "plain" },
			] : [
				{ id: "all", label: "Enviar todo", detail: allGoes ? `~${all.estimatedTokens} tok de contexto` : all.completeness.status === "incomplete" ? "no se puede: falta algo que no se guardó entero" : `~${all.estimatedTokens} tok: ${o.cli} no admite un mensaje tan largo (antigravity, mcode y claude directo sí)`, tone: allGoes ? "good" : "dim" },
				{ id: "some", label: "Enviar lo que cabe", detail: someGoes ? `~${some.estimatedTokens} tok; ${left.messages - left.omitted.length - left.partial.length} de tus ${left.messages} mensajes enteros, faltan ${left.omittedChars} caracteres y el modelo sabrá cuáles` : `tu mensaje ya es demasiado largo para ${o.cli}`, tone: someGoes ? "warn" : "dim" },
				{ id: "back", label: "Volver al editor", detail: "no se envía nada", tone: "plain" },
			];
			if (doubt) index = 0;
			else if (!allGoes) index = 2;
		} else if (kind === "source-choice") {
			const wanted = this.sourceReading?.reading.ask ?? [];
			if (wanted.length === 0) return;
			this.say("system", ["Tu mensaje sigue en el editor: no lo he enviado. Nombra algo de fuera del proyecto y no sé si quieres que se lea:", ...wanted.map((one) => `· ${one.label}${one.held ? " (ahora puede leerlo)" : ""}`)].join("\n"));
			title = wanted.length === 1 ? `¿Puede leer esta tarea ${wanted[0]!.label}?` : `¿Puede leer esta tarea estas ${wanted.length} fuentes?`;
			hint = "↑↓ mover   Enter elegir   Esc volver al editor";
			items = [
				{ id: "allow", label: "Permitir en esta tarea y enviar", detail: "solo lectura, solo eso; /fuentes lo quita", tone: "good" },
				{ id: "send", label: "Enviar sin permitirlo", detail: `${wanted.some((one) => one.held) ? "le quita el permiso que tiene; " : ""}el orquestador verá el texto, no lo que nombra`, tone: "plain" },
				{ id: "back", label: "Volver al editor", detail: "no se envía nada", tone: "plain" },
			];
		} else if (kind === "routing-proposal") {
			const prop = this.activeQuotaProposal;
			if (!prop) return this.openPicker("routing");
			title = prop.title;
			hint = "↑↓ mover   Enter elegir   Esc cerrar";
			items = prop.actions.map((a): PodaPickerItem => ({
				id: a.id,
				label: a.label,
				detail: a.id === "continue" && !a.enabled ? "bloqueado: falta alternativa o restricción" : a.id === "continue" ? "solo con tu confirmación (sin cambio automático)" : "",
				tone: a.id === "continue" && a.enabled ? "good" : a.id === "suspend" ? "warn" : "plain",
			}));
		} else if (kind === "task-actions") {
			const task = this.selectedRecoveryTaskId ? this.deps.tasks?.getTask(this.selectedRecoveryTaskId) ?? null : null;
			if (!task) return this.openPicker("sessions");
			let info: TaskContinuationInfo | null = null;
			try {
				info = this.deps.tasks?.continuationInfo(task.id) ?? null;
			} catch {
				info = null;
			}
			title = `Tarea · ${task.title.slice(0, 48)} (${task.state} · evidencia: ${task.evidence})`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = [
				{ id: "continue", label: "Continuar tarea", detail: "prepara el contexto mínimo recuperable (no auto-ejecuta operaciones inciertas)", tone: "good" },
				{ id: "review", label: "Revisar estado y evidencias", detail: "separa visible al usuario, enviado al modelo, bajo demanda y no recuperable", tone: "plain" },
				{ id: "switch", label: "Cambiar modelo o CLI", detail: "mantiene la tarea lista para continuar en otra CLI elegida por ti", tone: "plain" },
				{ id: "complete", label: "Marcar como terminada", detail: "deja de aparecer entre las recuperables; el historial se conserva", tone: "plain" },
				{ id: "discard", label: "Descartar tarea", detail: "la marca cancelada sin borrar historial ni archivos del proyecto", tone: "warn" },
				{ id: "continuation", label: "Crear tarea nueva de continuación", detail: info?.blocked ? `el final del historial no se puede leer: crea una tarea nueva con lo legible; los archivos originales (${info.logPath}) no se mueven ni se sobrescriben` : "crea una tarea nueva con lo legible y enlaza esta como origen; no reanuda operaciones inciertas", tone: info?.blocked ? "warn" : "plain" },
				{ id: "back", label: "← Volver a /resumen", detail: "", tone: "dim" },
			];
		} else if (kind === "tests") {
			let scripts: readonly { readonly name: string; readonly script: string }[];
			try {
				scripts = readPackageScripts(this.deps.workingDir);
			} catch (err) {
				return this.say("error", `No pude leer package.json: ${message(err)}`);
			}
			if (scripts.length === 0) return this.say("system", "package.json no tiene scripts que aprobar.");
			title = `Scripts de package.json · ${scripts.length}`;
			hint = "↑↓ mover   Enter aprobar para idu_do test   Esc cerrar";
			const approved = approvedScripts(this.deps.workingDir, undefined, scripts);
			items = scripts.slice(0, 100).map((entry) => {
				const isApproved = approved.has(entry.name);
				return { id: entry.name, label: entry.name, detail: `${isApproved ? "✓ aprobada · " : ""}${entry.script}`, tone: isApproved ? "good" : "plain" };
			});
		} else if (kind === "updates" || kind === "update") {
			const built = kind === "updates" ? this.updatesList() : this.updateActions();
			// An item that left the list (applied, or no longer pending) takes its actions with it: back to the list.
			if (!built) return kind === "update" ? this.openPicker("updates") : undefined;
			({ title, items, hint } = built);
			if (keepIndex && this.chat.picker?.kind === kind) index = Math.min(this.chat.picker.index, Math.max(0, items.length - 1));
		} else if (kind === "agent-model") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			title = this.nextHarness ? `Modelo de ${agent.slot} en ${this.nextHarness} · se cambian juntos` : `Modelo de ${agent.slot} (${agent.harness})`;
			filterable = true;
			items = this.agentModelItems(agent, "");
			hint = items.length === 0 ? "escribe el nombre del modelo y Enter   Esc volver" : "↑↓ mover   Enter elegir   escribe otro modelo y Enter   Esc volver";
			// The way to another CLI is on top, but the first Enter is still for a model.
			if (!this.nextHarness && items.length > 1) index = Math.max(1, items.findIndex((item) => item.detail === "✓ actual"));
		} else if (kind === "agent-actions") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			this.modelFromFleet = false;
			this.nextHarness = null;
			title = `Gestionar ${agent.slot} · ${agent.harness} · ${agent.model}`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = [
				{ id: "chat", label: `Escribirle a @${agent.slot}`, detail: "dirigir el próximo mensaje a este agente", tone: "plain" },
				{ id: "orch", label: "Usar como orquestador", detail: `${agent.harness} · ${agent.model}${agent.effort ? ` · ${agent.effort}` : ""}`, tone: "plain" },
				{ id: "model", label: "Cambiar modelo", detail: agent.model, tone: "good" },
				{ id: "effort", label: "Cambiar esfuerzo", detail: agent.effort ?? "default", tone: "plain" },
				{ id: "role", label: "Cambiar función (rol)", detail: agent.role, tone: "plain" },
				{ id: "harness", label: "Cambiar CLI / harness", detail: agent.harness, tone: "plain" },
				{ id: "permissions", label: "Cambiar permisos", detail: agent.canWrite ? "workspace (escribe)" : "read-only (solo lee)", tone: agent.canWrite ? "warn" : "plain" },
				{ id: "ping", label: "Probar agente (ping real)", detail: "ejecuta un turno corto para verificar compatibilidad", tone: "warn" },
				{ id: "back", label: "← Volver a la flota", detail: "", tone: "dim" },
			];
		} else if (kind === "agent-effort") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			title = `Esfuerzo de ${agent.slot}`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "default"].map((level) => ({
				id: level,
				label: level,
				detail: level === (agent.effort ?? "default") ? "✓ actual" : "",
				tone: level === (agent.effort ?? "default") ? "good" : "plain",
			}));
		} else if (kind === "agent-harness") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			this.nextHarness = null;
			title = `CLI / harness de ${agent.slot}`;
			hint = "↑↓ mover   Enter elegir, y luego su modelo   Esc volver";
			items = this.chat.clis.map((cli) => ({
				id: cli.name,
				label: cli.name,
				detail: [cli.name === agent.harness ? "✓ actual" : "", !cli.available ? "no instalada" : ""].filter(Boolean).join(" · "),
				tone: cli.name === agent.harness ? "good" : cli.available ? "plain" : "dim",
			}));
		} else if (kind === "agent-permissions") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			title = `Permisos de ${agent.slot}`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = [
				{ id: "read-only", label: "read-only", detail: `solo lectura${!agent.canWrite ? " · ✓ actual" : ""}`, tone: !agent.canWrite ? "good" : "plain" },
				{ id: "workspace", label: "workspace", detail: `puede editar archivos${agent.canWrite ? " · ✓ actual" : ""}`, tone: agent.canWrite ? "warn" : "plain" },
			];
		} else if (kind === "agent-role") {
			const agent = agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent) return;
			title = `Función de ${agent.slot} · conserva sus permisos (${agent.canWrite ? "escribe" : "solo lee"})`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			const taken = Object.fromEntries(agents.map(({ slot, harness }) => [slot, { harness }]));
			items = Object.values(ROLE_SLOT_DEFAULTS).map(({ role, prefix, concept }) => {
				const current = roleOf(agent.slot) === prefix;
				return { id: role, label: role, detail: `${current ? "✓ actual" : `pasa a llamarse ${nextAvailableSlotName(role, taken)}`} · ${concept}`, tone: current ? "good" : "plain" };
			});
		} else if (kind === "fleet-list") {
			if (!this.deps.agents.fleets) return this.say("system", "Este PODA no expone la gestión de flotas.");
			const listed = this.deps.agents.fleets(this.deps.workingDir);
			title = `Flotas PODA · activa: ${listed.active} (${listed.source})`;
			hint = "↑↓ mover   Enter gestionar flota   Esc volver";
			items = [
				...listed.items.map((entry) => ({
					id: entry.name,
					label: `${entry.active ? "● " : "  "}${entry.name}`,
					detail: `${entry.count} agentes${entry.tier ? ` · nivel ${entry.tier}` : ""}${entry.active ? " · activa" : ""}`,
					tone: (entry.active ? "good" : "plain") as PodaPickerItem["tone"],
				})),
				{ id: "__unbind", label: "Desvincular flota de este proyecto", detail: "vuelve a usar la flota global activa", tone: "dim" },
				{ id: "__back", label: "← Volver a los agentes", detail: "", tone: "dim" },
			];
		} else if (kind === "fleet-actions") {
			const fleetName = this.editingFleet;
			if (!fleetName) return;
			title = `Flota "${fleetName}"`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = [
				{ id: "use", label: "Activar globalmente", detail: "usa esta flota por defecto en todos los proyectos", tone: "good" },
				{ id: "bind", label: "Vincular a este proyecto", detail: this.deps.workingDir, tone: "plain" },
				{ id: "tier", label: "Cambiar nivel de datos (tier)", detail: "critico / normal / libre / none", tone: "plain" },
				{ id: "back", label: "← Volver a las flotas", detail: "", tone: "dim" },
			];
		} else if (kind === "fleet-tier") {
			const fleetName = this.editingFleet;
			if (!fleetName) return;
			title = `Nivel de datos de "${fleetName}"`;
			hint = "↑↓ mover   Enter elegir   Esc volver";
			items = [
				{ id: "critico", label: "critico", detail: "solo modelos de pago (claves, login, pagos, seguridad)", tone: "warn" },
				{ id: "normal", label: "normal", detail: "pago + gratis sin entrenamiento (proyectos propios)", tone: "good" },
				{ id: "libre", label: "libre", detail: "cualquier modelo (solo repos públicos aislados)", tone: "plain" },
				{ id: "none", label: "none", detail: "quitar restricción de nivel", tone: "dim" },
			];
		} else {
			this.pickerRoot = "fleet";
			this.nextHarness = null;
			title = `Flota PODA · ${agents.length} agentes`;
			filterable = true;
			hint = "↑↓ mover   Enter abrir: escribirle, modelo, función…   escribe para buscar   Esc cerrar";
			items = this.fleetItems(agents, "");
			if (keepIndex) index = Math.max(0, items.findIndex((item) => item.id === this.editingSlot));
		}
		this.host.setChat({ picker: { kind, title, items, index, query: "", hint, filterable }, menu: null });
	}

	/** The slot/fleet being configured, and the one whose change is being saved. */
	private editingSlot: string | null = null;
	private editingFleet: string | null = null;
	/** Where the lists of agents and fleets were entered, and whether the models came straight from the fleet: Esc goes back the same way. */
	private pickerRoot: PodaPicker["kind"] = "fleet";
	private modelFromFleet = false;
	/** Another CLI chosen for the slot, until its model is chosen too: most models belong to one CLI, so either change alone would be refused. */
	private nextHarness: string | null = null;
	private changingModel: string | null = null;

	private configureSlot(slot: string | null, patch: { readonly model?: string; readonly effort?: string; readonly harness?: string; readonly permissions?: string; readonly role?: string }): void {
		const agent = this.chat.agents.find((candidate) => candidate.slot === slot);
		if (!agent) return;
		const run = this.deps.agents.configureAgent;
		if (!run) return this.host.notify("Este PODA no permite editar agentes desde aquí.");
		if (this.changingModel) return this.host.notify(`Espera: todavía estoy cambiando ${this.changingModel}.`);
		this.changingModel = agent.slot;
		const summary = [patch.harness && `CLI ${patch.harness}`, patch.model && `modelo ${patch.model}`, patch.effort && `esfuerzo ${patch.effort}`, patch.permissions && `permisos ${patch.permissions}`, patch.role && `función ${patch.role}`].filter(Boolean).join(", ");
		this.say("system", `Actualizando ${agent.slot} (${summary})…`);
		void run({ slot: agent.slot, workingDir: this.deps.workingDir, ...patch, seen: agent })
			.finally(() => void (this.changingModel = null))
			.then((result) => {
				if (!result.ok) return this.say("error", `No cambié ${agent.slot}: ${result.message}`);
				try {
					this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir) });
				} catch {
					// Will refresh on /recargar.
				}
				const renamed = result.slot && result.slot !== agent.slot ? result.slot : null;
				if (!renamed) return this.say("system", `${agent.slot} actualizado (${summary}). Vale desde su próxima delegación.`);
				if (this.chat.agent === agent.slot) this.host.setChat({ agent: renamed });
				const before = roleOf(agent.slot);
				const orphan = this.chat.agents.some(({ slot }) => roleOf(slot) === before) ? "" : ` Ya no queda ningún agente para @${before}.`;
				this.say("system", `${agent.slot} ahora es ${renamed} (${summary}), con los mismos permisos: ${agent.canWrite ? "escribe" : "solo lee"}.${orphan}`);
			})
			.catch((err) => this.say("error", `No cambié ${agent.slot}: ${message(err)}`));
	}

	private agentModelItems(agent: PodaAgentInfo, query: string): PodaPickerItem[] {
		const current = bare(agent.model);
		const moving = this.nextHarness;
		const has = (text: string) => text.toLowerCase().includes(query.toLowerCase());
		const models = this.modelsOf(moving ?? agent.harness);
		const items = models
			.filter(has)
			.slice(0, 400)
			.map((model): PodaPickerItem => ({ id: model, label: model, detail: model === current || model === agent.model ? (moving ? "el que usa ahora" : "✓ actual") : "", tone: "good" }));
		if (!moving) return query ? items : [{ id: "__harness", label: "Otra CLI o proveedor…", detail: `estos son los modelos de ${agent.harness}`, tone: "dim" }, ...items];
		// The same model through another CLI, where the rules know that it goes. These three only run their own maker's models.
		if (!["claude", "codex", "antigravity"].includes(moving) && agent.model.includes("/") && !models.includes(agent.model) && !models.includes(current) && has(agent.model)) {
			if (checkHarnessModelCompatibility(moving, parseModelSpec(agent.model), true, { homeDir: homedir() }).compatible) items.unshift({ id: agent.model, label: agent.model, detail: "el que usa ahora", tone: "good" });
		}
		return items;
	}

	/** Changes a slot of the fleet through idu-pi, as `idu-pi fleet set-agent` does: a run at work keeps the model it started with. */
	private setAgentModel(slot: string | null, model: string): void {
		const agent = this.chat.agents.find((candidate) => candidate.slot === slot);
		if (!agent) return;
		if (!this.deps.agents.setModel) return this.host.notify("Esta flota no se puede cambiar desde aquí: usa idu-pi fleet set-agent.");
		// One change at a time: two saves could end in the other order and leave the older choice.
		if (this.changingModel) return this.host.notify(`Espera: todavía estoy cambiando ${this.changingModel}.`);
		this.changingModel = agent.slot;
		this.say("system", `Cambiando ${agent.slot} a ${model}…`);
		void this.deps.agents
			.setModel({ slot: agent.slot, model, workingDir: this.deps.workingDir, previous: agent.model })
			.finally(() => void (this.changingModel = null))
			.then((result) => {
				if (!result.ok) return this.say("error", `No cambié ${agent.slot}: ${result.message}`);
				try {
					this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir) });
				} catch {
					// The list is read again with /recargar.
				}
				const working = this.chat.runs.some((run) => run.slot === agent.slot && isWorking(run));
				this.say("system", `${agent.slot} ahora usa ${model}. Vale desde su próxima delegación${working ? "; la que está en marcha sigue con el modelo con que empezó" : ""}.`);
			})
			.catch((err) => this.say("error", `No cambié ${agent.slot}: ${message(err)}`));
	}

	private fleetItems(agents: readonly PodaAgentInfo[], query: string): PodaPickerItem[] {
		const q = query.toLowerCase();
		const rows = agents
			.filter((agent) => [agent.slot, agent.harness, agent.model, agent.role].join(" ").toLowerCase().includes(q))
			.map((agent): PodaPickerItem => ({ id: agent.slot, label: agent.slot, detail: `${agent.harness} · ${agent.model}${agent.effort ? ` · ${agent.effort}` : ""} · ${agent.role} · ${agent.canWrite ? "escribe" : "solo lee"}`, tone: "plain" }));
		return q || !this.deps.agents.fleets ? rows : [...rows, { id: "__fleets", label: "Flotas…", detail: "activar otra flota o vincularla a este proyecto", tone: "dim" }];
	}

	private pressPicker(input: string | undefined, key: PodaConversationKey): void {
		const picker = this.chat.picker!;
		const name = key.name ?? "";
		if (name === "escape") {
			const parent = picker.kind === this.pickerRoot ? undefined : picker.kind === "agent-model" && this.nextHarness ? "agent-harness" : picker.kind === "agent-model" && this.modelFromFleet ? "fleet" : PICKER_PARENT[picker.kind];
			this.host.setChat({ picker: null });
			// Left without choosing: the change of CLI of a recovered task does not wait for the next one that is chosen.
			if (picker.kind === "cli") this.recoverySwitchPending = false;
			return parent ? this.openPicker(parent, true) : undefined;
		}
		if (name === "up" || name === "down") {
			const count = Math.max(1, picker.items.length);
			return this.host.setChat({ picker: { ...picker, index: (picker.index + (name === "up" ? -1 : 1) + count) % count } });
		}
		if (picker.kind === "sessions" && (name === "tab" || name === "left" || name === "right")) {
			this.sessionsTab = name === "left" ? "mine" : name === "right" ? "recovery" : this.sessionsTab === "mine" ? "recovery" : "mine";
			return this.openPicker("sessions");
		}
		if (key.ctrl && name === "o" && picker.kind === "fleet") {
			if (this.chat.pending) return this.host.notify("Espera a que termine lo que está en marcha: cambiar de orquestador abre otra conversación.");
			const agent = this.chat.agents.find((candidate) => candidate.slot === picker.items[picker.index]?.id);
			return agent ? this.useAsOrchestrator(agent) : undefined;
		}
		if (key.ctrl && name === "e" && picker.kind === "fleet") {
			const slot = picker.items[picker.index]?.id;
			if (!slot) return;
			this.editingSlot = slot;
			this.modelFromFleet = true;
			return this.openPicker("agent-model");
		}
		if (key.ctrl && name === "g" && picker.kind === "fleet") {
			const slot = picker.items[picker.index]?.id;
			if (!slot) return;
			this.editingSlot = slot;
			return this.openPicker("agent-actions");
		}
		if (key.ctrl && name === "f" && picker.kind === "fleet") {
			return this.openPicker("fleet-list");
		}
		if (name === "return" || name === "enter") {
			const item = picker.items[picker.index];
			return this.choose(picker, item?.id ?? ((picker.kind === "model" || picker.kind === "agent-model") && picker.query.trim() ? picker.query.trim() : null));
		}
		if (!picker.filterable) return;
		const query = name === "backspace" ? Array.from(picker.query).slice(0, -1).join("") : picker.query + podaTypedText(input, key);
		// A key typed into a search box is not taken in.
		if (query === picker.query || query.length > 200 || this.deps.isSecret(query)) return;
		const editing = this.chat.agents.find((candidate) => candidate.slot === this.editingSlot);
		const items = picker.kind === "fleet" ? this.fleetItems(this.chat.agents, query) : picker.kind === "agent-model" && editing ? this.agentModelItems(editing, query) : this.modelsOf(this.chat.orchestrator.cli).filter((model) => model.toLowerCase().includes(query.toLowerCase())).slice(0, 400).map((model): PodaPickerItem => ({ id: model, label: model, detail: model === this.chat.orchestrator.model ? "✓ actual" : "", tone: "good" }));
		this.host.setChat({ picker: { ...picker, query, items, index: 0 } });
	}

	private choose(picker: PodaPicker, id: string | null): void {
		this.host.setChat({ picker: null });
		if (!id) return;
		const o = this.chat.orchestrator;
		const failed = (err: unknown): void => this.say("error", message(err));
		if (picker.kind === "cli") {
			const cli = this.chat.clis.find((candidate) => candidate.name === id);
			if (!cli?.available) {
				this.recoverySwitchPending = false;
				return this.host.notify(`${id} no está instalada en este equipo.`);
			}
			// Preserve the current CLI's exact model/effort before leaving so returning later can restore it.
			this.rememberProfile(o);
			const taskRefId = this.recoverySwitchPending ? this.selectedRecoveryTaskId : this.activeTaskId;
			const restored = this.previousProfileFor(id, taskRefId);
			const target: PodaChatState["orchestrator"] = restored
				? { ...restored, cli: id }
				: { cli: id, profile: "principal", model: this.modelsOf(id)[0] ?? "auto", effort: "auto" };
			const activeTask = this.activeTaskId ? this.deps.tasks?.getTask(this.activeTaskId) ?? null : null;
			if (!this.recoverySwitchPending && activeTask && (activeTask.state === "active" || activeTask.state === "interrupted" || activeTask.state === "suspended")) {
				this.pendingTransferTarget = target;
				return this.openPicker("terminal-transfer");
			}
			if (this.recoverySwitchPending && this.selectedRecoveryTaskId) {
				this.recoverySwitchPending = false;
				const [taskId, lastTask, lastSession] = [this.selectedRecoveryTaskId, this.activeTaskId, this.orchestratorSession];
				// Left closed, the next message would start another task without what this one forbids.
				if (!this.reopenTask(taskId)) return;
				// The session in use is not of a task that comes from the history.
				if (taskId !== lastTask) this.orchestratorSession = null;
				this.activeTaskId = taskId;
				if (this.transferOrchestrator(target, "manual") === "transferred") {
					if (lastTask && lastTask !== taskId) this.interruptTask(lastTask, "suspended");
					this.selectedRecoveryTaskId = null;
				} else {
					// Nothing changed, as it was said: neither the task nor its session.
					this.activeTaskId = lastTask;
					this.orchestratorSession = lastSession;
				}
				return;
			}
			this.newSession(target);
		} else if (picker.kind === "terminal-transfer") {
			const target = this.pendingTransferTarget;
			if (!target) return;
			if (id === "cancel") {
				this.pendingTransferTarget = null;
				return this.say("system", `Transferencia cancelada: continúas con ${o.cli} · ${o.model}.`);
			}
			if (id === "new_conv") {
				this.pendingTransferTarget = null;
				this.recoverySwitchPending = false;
				this.selectedRecoveryTaskId = null;
				return this.newSession(target);
			}
			if (id === "review_ctx") {
				const taskId = this.activeTaskId;
				const pkt = taskId ? this.prepareTaskPacket(taskId, target) : null;
				if (!pkt) return this.openPicker("terminal-transfer");
				return this.openViewer(
					`transferencia · ${o.cli} → ${target.cli}`,
					[
						"=== CONTEXTO COMPACTO A TRANSFERIR ===",
						...pkt.visibleToUser,
						"",
						`=== PAQUETE PARA ${target.cli} · ${target.model} (~${pkt.estimatedTokens} tok, faltan ${pkt.completeness.omittedChars} caracteres de tus mensajes) ===`,
						pkt.text,
						"",
						"=== NO RECUPERABLE ===",
						...pkt.unrecoverable.map((u) => `- ${u}`),
					].join("\n"),
				);
			}
			if (id === "continue_task") {
				this.pendingTransferTarget = null;
				return void this.transferOrchestrator(target, "manual");
			}
		} else if (picker.kind === "context-choice") {
			if (id === "back" || !this.activeTaskId) return;
			if (picker.items.find((item) => item.id === id)?.tone === "dim") return this.openPicker("context-choice");
			if (id.startsWith("ref:")) {
				// Kept in the log of the task: whoever goes on with it later resolves the same message in the same way.
				const doubt = this.prepareTaskPacket(this.activeTaskId, o, { native: this.orchestratorSession, currentText: this.pendingContextText })?.completeness.ambiguousRefs?.[0];
				if (!doubt) return this.submit();
				const seq = id.slice("ref:".length);
				const saved = this.deps.tasks?.appendEvent(this.activeTaskId, "decision", { decision: { id: referenceKey(this.pendingContextText, doubt.label), prompt: `A qué respuesta se refiere «${doubt.label}»`, resolved: true, resolution: `#${seq}`, at: new Date().toISOString() } });
				if (!saved?.logged) return this.say("error", `No pude guardar a cuál te refieres (${saved?.error ?? "sin registro de la tarea"}): no he enviado el mensaje, sigue en el editor.`);
				return this.submit();
			}
			this.contextChoice = { taskId: this.activeTaskId, everything: id === "all", text: this.pendingContextText };
			return this.submit();
		} else if (picker.kind === "source-choice") {
			if (id === "back" || !this.sourceReading) return;
			this.sourceChoice = { text: this.sourceReading.text, allow: id === "allow" };
			return this.submit();
		} else if (picker.kind === "model") {
			this.host.setChat({ orchestrator: { ...o, model: id, profile: "principal" }, contextLimit: null, contextModel: null });
			this.rememberOrchestrator();
			this.say("system", `Modelo: ${id}. Vale desde el siguiente mensaje; la sesión sigue.`);
		} else if (picker.kind === "effort") {
			this.host.setChat({ orchestrator: { ...o, effort: id } });
			this.rememberOrchestrator();
			this.say("system", `Esfuerzo: ${id}. Vale desde el siguiente mensaje.`);
		} else if (picker.kind === "runs") {
			const run = this.chat.runs.find((candidate) => candidate.runId === id);
			if (run) this.openRun(run);
		} else if (picker.kind === "stop") {
			const run = this.chat.runs.find((candidate) => candidate.runId === id);
			if (run) this.stopOne(run);
		} else if (picker.kind === "changes") {
			this.openViewer(`diff · ${id}`, "Leyendo…");
			void this.deps.info.diff(this.deps.workingDir, id).then((text) => this.openViewer(`diff · ${id}`, text), (err) => this.say("error", message(err)));
		} else if (picker.kind === "sessions") {
			if (id === "__goto_recovery") {
				this.sessionsTab = "recovery";
				return this.openPicker("sessions");
			}
			if (id === "__goto_mine") {
				this.sessionsTab = "mine";
				return this.openPicker("sessions");
			}
			if (id === "__toggle_completed") {
				this.recoveryShowCompleted = !this.recoveryShowCompleted;
				this.sessionsTab = "recovery";
				return this.openPicker("sessions");
			}
			if (id.startsWith("__task:")) {
				this.sessionsTab = "recovery";
				this.selectedRecoveryTaskId = id.slice("__task:".length);
				try {
					const info = this.deps.tasks?.continuationInfo(this.selectedRecoveryTaskId);
					if (info?.blocked) this.say("system", this.taskBlockedNotice(info));
				} catch {
					// The menu still opens; the action says what it can.
				}
				return this.openPicker("task-actions");
			}
			this.resume(id);
		} else if (picker.kind === "routing") {
			if (id === "__mode") return this.openPicker("routing-modes");
			if (id.startsWith("__prof:")) {
				this.selectedRoutingProfileId = id.slice("__prof:".length);
				return this.openPicker("routing-profile-actions");
			}
			if (id.startsWith("__add:")) {
				const parts = id.slice("__add:".length).split(":");
				const cli = parts[0] ?? "";
				const model = parts[1] ?? "";
				const effort = parts[2] ?? (podaEffortsFor(cli)[0] ?? "auto");
				if (!cli || !model) return this.openPicker("routing");
				const loaded = readOrchestratorRoutingConfig();
				if (loaded.corrupt) return this.say("error", `Archivo de enrutamiento dañado (no sobrescrito): ${loaded.error ?? ""}`);
				const profId = `${cli}-${model.replace(/[^a-z0-9._-]+/gi, "-").toLowerCase()}`;
				if (loaded.config.profiles.some((p) => p.id === profId)) return this.openPicker("routing");
				// Adding a detected/habitual profile NEVER auto-authorizes it: user must explicitly authorize it.
				const saved = saveOrchestratorRoutingConfig({
					...loaded.config,
					profiles: [
						...loaded.config.profiles,
						{ id: profId, config: { cli, profile: "principal", model, effort }, authorized: false },
					],
				});
				if (!saved.ok) return this.say("error", `No pude guardar perfil: ${saved.error ?? ""}`);
				this.selectedRoutingProfileId = profId;
				return this.openPicker("routing-profile-actions");
			}
		} else if (picker.kind === "routing-modes") {
			if (id === "back") return this.openPicker("routing");
			const nextMode = parseRoutingModeArg(id);
			if (!nextMode) return this.openPicker("routing");
			const loaded = readOrchestratorRoutingConfig();
			if (loaded.corrupt) return this.say("error", `Archivo de enrutamiento dañado (no sobrescrito): ${loaded.error ?? ""}`);
			const saved = saveOrchestratorRoutingConfig({ ...loaded.config, mode: nextMode });
			if (!saved.ok) return this.say("error", `No pude guardar modalidad: ${saved.error ?? ""}`);
			this.say("system", `Modalidad guardada: ${nextMode}. Nota: la conmutación automática real sigue desactivada.`);
			return this.openPicker("routing");
		} else if (picker.kind === "routing-profile-actions") {
			if (id === "back") return this.openPicker("routing");
			const loaded = readOrchestratorRoutingConfig();
			if (loaded.corrupt) return this.say("error", `Archivo de enrutamiento dañado (no sobrescrito): ${loaded.error ?? ""}`);
			const idx = loaded.config.profiles.findIndex((p) => p.id === this.selectedRoutingProfileId);
			if (idx < 0) return this.openPicker("routing");
			const nextProfiles = [...loaded.config.profiles];
			const target = nextProfiles[idx]!;
			if (id === "toggle_auth") {
				nextProfiles[idx] = { ...target, authorized: !target.authorized };
			} else if (id === "up" && idx > 0) {
				nextProfiles[idx] = nextProfiles[idx - 1]!;
				nextProfiles[idx - 1] = target;
			} else if (id === "down" && idx < nextProfiles.length - 1) {
				nextProfiles[idx] = nextProfiles[idx + 1]!;
				nextProfiles[idx + 1] = target;
			} else if (id === "budget_clear") {
				const { maxBudgetUsd: _m, budgetRemainingUsd: _b, ...rest } = target;
				nextProfiles[idx] = rest;
			} else if (id === "remove") {
				nextProfiles.splice(idx, 1);
				this.selectedRoutingProfileId = null;
			}
			const saved = saveOrchestratorRoutingConfig({ ...loaded.config, profiles: nextProfiles });
			if (!saved.ok) return this.say("error", `No pude guardar cambios: ${saved.error ?? ""}`);
			return this.openPicker(id === "remove" ? "routing" : "routing-profile-actions");
		} else if (picker.kind === "routing-proposal") {
			const prop = this.activeQuotaProposal;
			this.activeQuotaProposal = null;
			if (!prop) return;
			if (id === "continue" && prop.plan.toProfile && prop.plan.missingConstraints.length === 0) {
				if (!this.activeTaskId && this.selectedRecoveryTaskId) this.activeTaskId = this.selectedRecoveryTaskId;
				return void this.transferOrchestrator(prop.plan.toProfile.config, "assisted");
			}
			if (id === "choose_other") {
				// The proposal is of the task in use, not of one looked at before in `/resumen`.
				if (this.activeTaskId) this.selectedRecoveryTaskId = this.activeTaskId;
				return this.chooseCliForTask();
			}
			if (id === "suspend" && this.activeTaskId) {
				this.deps.tasks?.appendEvent(this.activeTaskId, "state", { state: "suspended", nextAction: "suspended by user after quota proposal" });
				return this.say("system", "Tarea suspendida con su estado conservado. Ningún proveedor fue cambiado.");
			}
			return this.say("system", "Esperando reinicio de cuota o elección manual. Estado de la tarea conservado.");
		} else if (picker.kind === "task-actions") {
			const taskId = this.selectedRecoveryTaskId;
			if (id === "back" || !taskId) return this.openPicker("sessions");
			if (id === "discard" || id === "complete") {
				const saved = this.deps.tasks?.appendEvent(taskId, "state", { state: id === "discard" ? "cancelled" : "completed", nextAction: null });
				if (saved && !saved.ok) return this.say("error", `No pude guardar el cambio de la tarea ${taskId} (${saved.error}). Sigue como estaba.`);
				if (this.activeTaskId === taskId) this.activeTaskId = null;
				if (this.pendingRecoveryTaskId === taskId) this.pendingRecoveryTaskId = null;
				this.selectedRecoveryTaskId = null;
				return this.say("system", id === "discard" ? `Tarea ${taskId} descartada (marcada como cancelada; el historial y los archivos del proyecto no se tocaron).` : `Tarea ${taskId} marcada como terminada. Su historial se conserva.`);
			}
			if (id === "continuation") {
				const store = this.deps.tasks;
				if (!store) return this.say("error", "Este PODA no tiene almacén de tareas: no puedo crear la tarea nueva.");
				const info = store.continuationInfo(taskId);
				const result = store.continueTask(taskId);
				if (!result.task) return this.say("error", `No pude crear la tarea nueva de continuación de ${taskId}: ${result.write.error ?? result.warnings.join(" ")}`);
				const newId = result.task.id;
				const held = this.beginConversation();
				// Also the one it comes from, unless its log cannot be written.
				if (this.activeTaskId && (this.activeTaskId !== taskId || !info.blocked)) this.interruptTask(this.activeTaskId, "suspended");
				this.activeTaskId = newId;
				this.pendingRecoveryTaskId = newId;
				this.orchestratorSession = null;
				this.logicalConversationId = result.task.conversationId ?? this.logicalConversationId;
				this.selectedRecoveryTaskId = newId;
				this.host.setChat({ context: null, contextLimit: null, contextModel: null, cacheTokens: null });
				this.giveBack(held);
				return this.say("system", [
					info.blocked
						? `El final del historial de ${taskId} no se puede leer (${info.logPath}). No escribo en esa tarea porque no sé el último número de evento.`
						: `Creé una tarea nueva de continuación a partir de lo legible de ${taskId}.`,
					`Tarea nueva: ${newId}, enlazada a ${taskId}.`,
					`Archivos originales intactos (no se mueven ni se sobrescriben): historial ${info.logPath}; encargo ${info.briefPath}.`,
					// Counted in the new task, not in the one of origin: what could not be copied is not said to be kept.
					`En la tarea nueva constan ${result.task.constraints.length} restricciones, ${result.task.authorizations.filter((one) => one.revokedAt).length} permisos retirados y ${result.task.operations.filter((op) => op.state === "started" || op.state === "unknown" || op.state === "pending_approval").length} operaciones inciertas (siguen inciertas y no se repiten solas).`,
					...(result.write.ok ? [] : [`Aviso: la tarea nueva quedó en el historial, pero no pude actualizar el checkpoint (${result.write.error ?? "error"}).`]),
					...result.warnings,
					"Escribe tu próximo mensaje para seguir en la tarea nueva.",
				].join("\n"));
			}
			if (id === "switch") return this.chooseCliForTask();
			const resumable = this.deps.tasks?.getTask(taskId)?.sessionRef;
			const ownSession = resumable?.cli === o.cli && resumable.id ? resumable.id : null;
			const packet = this.prepareTaskPacket(taskId, o, { native: ownSession });
			if (!packet) return this.say("error", `No pude construir el paquete de recuperación para ${taskId}.`);
			if (id === "review") {
				const liveMessages = this.deps.tasks?.readTaskDetail(taskId, { section: "messages", onlyLive: true, limit: 60_000 }) ?? "(sin mensajes en vivo registrados)";
				return this.openViewer(
					`recuperación · ${taskId}`,
					[
						"=== VISIBLE AL USUARIO ===",
						...packet.visibleToUser,
						"",
						"=== MENSAJES EN VIVO / PENDIENTES ===",
						liveMessages,
						"",
						"=== COMPATIBILIDAD ===",
						`Veredicto: ${packet.compatibility.verdict}`,
						...packet.compatibility.warnings.map((w) => `! ${w}`),
						...(packet.compatibility.neverOverwrite.length ? [`No sobrescribir: ${packet.compatibility.neverOverwrite.join(", ")}`] : []),
						"",
						`=== SE ENVIARÁ AL MODELO (${packet.mode}, ~${packet.estimatedTokens} tok, faltan ${packet.completeness.omittedChars} caracteres de tus mensajes) ===`,
						packet.text,
						"",
						"=== NO RECUPERABLE ===",
						...packet.unrecoverable.map((u) => `- ${u}`),
					].join("\n"),
				);
			}
			if (id === "continue") {
				// The user chose it: also one that was closed is open again, and only this opens it.
				if (!this.reopenTask(taskId)) return;
				const held = this.beginConversation();
				if (this.activeTaskId && this.activeTaskId !== taskId) this.interruptTask(this.activeTaskId, "suspended");
				this.activeTaskId = taskId;
				this.pendingRecoveryTaskId = taskId;
				this.logicalConversationId = this.deps.tasks?.getTask(taskId)?.conversationId ?? this.logicalConversationId;
				this.orchestratorSession = ownSession;
				this.host.setChat({
					entries: [
						this.welcome(o),
						{ kind: "system", who: "PODA", at: now(), text: [...packet.visibleToUser, "", `Listo para continuar en ${o.cli} · ${o.model} (${packet.mode}). El contexto irá una sola vez, con tu siguiente mensaje (~${packet.estimatedTokens} tok). Ninguna operación pendiente se ejecuta sola.`].join("\n") },
					],
					context: null,
					contextLimit: null,
					contextModel: null,
					cacheTokens: null,
					recap: null,
					suggestion: null,
					fresh: false,
					scroll: 0,
					scrollBase: null,
					viewer: null,
				});
				this.giveBack(held);
			}
		} else if (picker.kind === "agent-model") {
			if (id === "__harness") return this.openPicker("agent-harness");
			const harness = this.nextHarness;
			this.nextHarness = null;
			if (harness) this.configureSlot(this.editingSlot, { harness, model: id });
			else this.setAgentModel(this.editingSlot, id);
		} else if (picker.kind === "agent-actions") {
			const agent = this.chat.agents.find((candidate) => candidate.slot === this.editingSlot);
			if (!agent || id === "back") return this.openPicker("fleet", true);
			if (id === "chat") return void this.sendMessage(agent.slot, "");
			if (id === "orch") return this.chat.pending ? this.host.notify("Espera a que termine lo que está en marcha.") : this.useAsOrchestrator(agent);
			if (id === "model") return this.openPicker("agent-model");
			if (id === "effort") return this.openPicker("agent-effort");
			if (id === "role") return this.openPicker("agent-role");
			if (id === "harness") return this.openPicker("agent-harness");
			if (id === "permissions") return this.openPicker("agent-permissions");
			if (id === "ping") {
				if (!this.deps.agents.pingModel) return this.host.notify("Este PODA no tiene ping disponible.");
				this.say("system", `Probando ${agent.slot} (${agent.harness} · ${agent.model})…`);
				void this.deps.agents
					.pingModel({ model: agent.model, harness: agent.harness, workingDir: this.deps.workingDir })
					.then((res) => this.say(res.ok ? "system" : "error", `Ping ${agent.slot}: ${res.message}`))
					.catch((err) => this.say("error", `Ping ${agent.slot}: ${message(err)}`));
			}
		} else if (picker.kind === "agent-effort") {
			this.configureSlot(this.editingSlot, { effort: id });
		} else if (picker.kind === "agent-harness") {
			if (this.chat.agents.find((candidate) => candidate.slot === this.editingSlot)?.harness === id) return this.host.notify(`${this.editingSlot} ya usa ${id}.`);
			if (!this.chat.clis.find((candidate) => candidate.name === id)?.available) return this.host.notify(`${id} no está instalada en este equipo.`);
			// Nothing is saved yet: the model of the other CLI is chosen first, and both go in one change.
			this.nextHarness = id;
			return this.openPicker("agent-model");
		} else if (picker.kind === "agent-permissions") {
			this.configureSlot(this.editingSlot, { permissions: id });
		} else if (picker.kind === "agent-role") {
			const slot = this.editingSlot ?? "";
			if (ROLE_SLOT_DEFAULTS[id]?.prefix === roleOf(slot)) return this.host.notify(`${slot} ya tiene esa función.`);
			// Its name changes too, and the run at work goes by the one it started with.
			if (this.chat.runs.some((run) => run.slot === slot && isWorking(run))) return this.host.notify(`${slot} está trabajando: cambia su función cuando termine.`);
			this.configureSlot(slot, { role: id });
		} else if (picker.kind === "fleet-list") {
			if (id === "__back") return this.openPicker("fleet");
			if (id === "__unbind") {
				if (!this.deps.agents.useFleet) return;
				void this.deps.agents.useFleet({ name: "", scope: "unbind", workingDir: this.deps.workingDir }).then((res) => {
					if (!res.ok) return this.say("error", res.message);
					try { this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir) }); } catch {}
					this.say("system", res.message || "Proyecto desvinculado de su flota.");
				}).catch(failed);
				return;
			}
			this.editingFleet = id;
			return this.openPicker("fleet-actions");
		} else if (picker.kind === "fleet-actions") {
			const fleetName = this.editingFleet;
			if (!fleetName || id === "back") return this.openPicker("fleet-list");
			if (id === "tier") return this.openPicker("fleet-tier");
			if (!this.deps.agents.useFleet) return;
			const scope = id === "bind" ? "bind" : "global";
			void this.deps.agents.useFleet({ name: fleetName, scope, workingDir: this.deps.workingDir }).then((res) => {
				if (!res.ok) return this.say("error", res.message);
				try { this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir) }); } catch {}
				this.say("system", res.message || (scope === "bind" ? `Proyecto vinculado a "${fleetName}".` : `Flota global: "${fleetName}".`));
			}).catch(failed);
		} else if (picker.kind === "fleet-tier") {
			const fleetName = this.editingFleet;
			if (!fleetName || !this.deps.agents.setFleetTier) return;
			const tier = id as "critico" | "normal" | "libre" | "none";
			void this.deps.agents.setFleetTier({ name: fleetName, tier, workingDir: this.deps.workingDir }).then((res) => {
				this.say(res.ok ? "system" : "error", res.message || `Nivel de "${fleetName}": ${tier}`);
			}).catch(failed);
		} else if (picker.kind === "tests") {
			try {
				const script = approveTest(this.deps.workingDir, id);
				this.say("system", `Prueba aprobada: ${id} · ${script.slice(0, 120)}. idu_do puede ejecutarla con action test y run ${id}; si el script cambia habrá que aprobarla otra vez. Un script aprobado puede ejecutar código que el orquestador haya editado.`);
			} catch (err) {
				this.say("error", message(err));
			}
		} else if (picker.kind === "updates" || picker.kind === "update") {
			this.chooseUpdate(picker.kind, id);
		} else if (id === "__fleets") {
			this.openPicker("fleet-list");
		} else {
			// Writing to it is the first of its actions: Enter twice.
			this.editingSlot = id;
			this.openPicker("agent-actions");
		}
	}

	// ── updates ─────────────────────────────────────────────────────────────

	/** The item whose actions are open. */
	private updateTarget: string | null = null;

	/** Draws the list of updates again when something in it changed, keeping the place. */
	public refreshUpdates(): void {
		const kind = this.chat.picker?.kind;
		if (kind === "updates" || kind === "update") this.openPicker(kind, true);
	}

	private updateCapabilityText(item: PodaUpdateItem): string {
		const capability = item.capability;
		if (!capability) return "";
		if (capability.state === "works") return "operativa como agente · como orquestador: sin comprobar";
		if (capability.state === "not-checked") return capability.reason === "sin comprobación local" ? "sin comprobación local" : "sin comprobar";
		const checked = [capability.version ? `versión comprobada ${capability.version}` : "", capability.at ? `comprobada ${ago(Date.parse(capability.at))}` : ""].filter(Boolean).join(", ");
		// A doubtful one already says so, with its date.
		return `${capability.doubtful ? "" : "no operativa: "}${capability.reason}${checked ? ` · ${checked}` : ""}`;
	}

	private updatesList(): { title: string; items: PodaPickerItem[]; hint: string } | null {
		const updates = this.deps.updates;
		if (!updates) return null;
		const pending = updates.pending();
		const degraded = (updates.notOperational?.() ?? []).filter((item) => !pending.some((one) => one.id === item.id));
		const checked = updates.feed ? ago(Date.parse(updates.feed.checkedAt)) : null;
		const items: PodaPickerItem[] = [
			{ id: "__check", label: "↻ Buscar actualizaciones", detail: updates.checking ? "buscando…" : checked ? `revisado ${checked}` : "nunca revisado", tone: "plain" },
			{ id: "__auto", label: `${updates.auto ? "●" : "○"} Actualizar automáticamente (solo compatibles)`, detail: updates.auto ? "sí: cada una cuando nada la use" : "no: tú decides cada una", tone: updates.auto ? "good" : "dim" },
			...pending.map((item): PodaPickerItem => {
				const state = updates.state(item.id);
				const text = podaUpdateStateText(state) || (updates.queued(item.id) ? "en cola" : item.requiresAdmin ? "requiere administrador" : !planPodaUpdate(item) ? "a mano" : "");
				const capability = this.updateCapabilityText(item);
				return {
					id: item.id,
					label: `${item.name}  ${item.installed ?? "?"} → ${item.latest ?? "?"}`,
					detail: [item.status === "broken" ? "roto" : item.kind, capability, item.usedBy.length ? `lo usa: ${item.usedBy.join(", ")}` : "", text].filter(Boolean).join(" · "),
					tone:
						item.status === "broken" || item.capability?.state === "not-operational" || state?.kind === "failed"
							? "warn"
							: state?.kind === "applied" || (state?.kind === "verdict" && state.verdict === "compatible")
								? "good"
								: "plain",
				};
			}),
			...degraded.map((item): PodaPickerItem => {
				const state = podaUpdateStateText(updates.state(item.id));
				const back = updates.lastAttempt?.(item.id)?.rollback;
				return {
					id: item.id,
					label: `${item.name}  ${item.installed ?? "?"}`,
					detail: [item.status === "broken" ? "roto" : "sin actualización", this.updateCapabilityText(item), item.usedBy.length ? `lo usa: ${item.usedBy.join(", ")}` : "", state, back ? `volver: ${back}` : ""].filter(Boolean).join(" · "),
					tone: "warn",
				};
			}),
		];
		return {
			title: `Actualizaciones · ${pending.length} pendientes${degraded.length ? ` · ${degraded.length} no operativas` : ""}${updates.feed ? ` de ${updates.feed.tracked}` : ""}`,
			items,
			hint: "↑↓ mover   Enter elegir   Esc cerrar",
		};
	}

	private updateActions(): { title: string; items: PodaPickerItem[]; hint: string } | null {
		const item = this.updateTarget ? this.deps.updates?.item(this.updateTarget) : undefined;
		if (!this.deps.updates || !item) return null;
		const plan = planPodaUpdate(item);
		const queued = this.deps.updates.queued(item.id);
		const attempt = this.deps.updates.lastAttempt?.(item.id);
		const items: PodaPickerItem[] = [
			{ id: "notes", label: "Ver novedades", detail: item.notesUrl ?? "notas de la versión entre la instalada y la nueva", tone: "plain" },
			{ id: "preview", label: "Comprobar compatibilidad", detail: "idu-pi instala la nueva en una carpeta temporal y compara lo que le pasa a la CLI", tone: "plain" },
			item.requiresAdmin
				? { id: "manual", label: "Necesita administrador", detail: "ámbito máquina: actualízala desde una terminal elevada", tone: "warn" }
				: plan
					? queued
						? { id: "cancel", label: "Quitar de la cola", detail: podaUpdateStateText(this.deps.updates.state(item.id)) || "en cola", tone: "warn" }
						: {
								id: "apply",
								label: "Aplicar",
								detail: `${(item.update ?? []).join(" ")} · si está en uso, espera a que lo cierres${attempt?.rollback ? ` · volver a ${attempt.from ?? "?"}: ${attempt.rollback}` : ""}`,
								tone: "good",
							}
					: isUpdatePending(item)
						? { id: "manual", label: "A mano", detail: item.notes.join(" · ") || "PODA no reconoce la orden de instalación: actualízala tú", tone: "dim" }
						: { id: "manual", label: "Sin versión nueva", detail: item.notes.join(" · ") || "no hay una candidata más nueva que la instalada; vuelve a buscar actualizaciones", tone: "dim" },
			{ id: "back", label: "← Volver", detail: "", tone: "dim" },
		];
		const state = podaUpdateStateText(this.deps.updates.state(item.id));
		const hasNewer = Boolean(item.latest && item.installed && item.latest !== item.installed);
		return {
			title: `${item.name}  ${item.installed ?? "?"}${hasNewer ? ` → ${item.latest ?? "?"}` : ""}${state ? ` · ${state}` : ""}`,
			items,
			hint: "↑↓ mover   Enter elegir   Esc cerrar",
		};
	}

	private chooseUpdate(kind: "updates" | "update", id: string): void {
		const updates = this.deps.updates;
		if (!updates) return;
		if (kind === "updates") {
			if (id === "__check") {
				void updates.check().catch((err: unknown) => this.say("error", message(err)));
				return this.openPicker("updates");
			}
			if (id === "__auto") {
				updates.setAuto(!updates.auto);
				return this.openPicker("updates");
			}
			this.updateTarget = id;
			return this.openPicker("update");
		}
		const target = this.updateTarget;
		const item = target ? updates.item(target) : undefined;
		if (id === "back" || !target || !item) return this.openPicker("updates");
		if (id === "notes") {
			this.openViewer(`novedades · ${item.name}`, "Leyendo…");
			return void updates
				.notes(target)
				.then(
					(text) => this.openViewer(`novedades · ${item.name} ${item.installed ?? "?"}${item.latest && item.latest !== item.installed ? ` → ${item.latest}` : ""}`, text),
					(err) => this.say("error", message(err)),
				);
		}
		if (id === "preview") {
			this.host.notify(`Comprobando ${item.name}… puede tardar: instala la nueva en una carpeta temporal.`);
			void updates
				.preview(target)
				.then((state) => this.say(state.kind === "failed" ? "error" : "system", `${item.name} ${item.latest && item.latest !== item.installed ? item.latest : ""}: ${podaUpdateStateText(state)}`))
				.catch((err) => this.say("error", message(err)));
			return this.openPicker("update");
		}
		if (id === "apply") {
			void updates.request(target).then((text) => this.say("system", text)).catch((err) => this.say("error", message(err)));
			return this.openPicker("update");
		}
		if (id === "cancel") {
			this.host.notify(updates.cancel(target) ? `${item.name} salió de la cola.` : `${item.name} ya no estaba en la cola.`);
			return this.openPicker("update");
		}
		return this.openPicker("update");
	}

	/** What the updates say by themselves: an install that ended, a check that found something new. */
	public announce(text: string, kind: "system" | "error"): void {
		this.say(kind, text);
	}

	private openRun(run: PodaChatState["runs"][number]): void {
		this.openViewer(`${run.slot} · ${run.harness} · ${run.model}`, "Leyendo…", run.runId);
		this.poll(Date.now(), true);
	}

	/** Takes up a session that the CLI kept: the next message goes on in it, and its last messages are shown. */
	private resume(id: string): void {
		const o = this.chat.orchestrator;
		let tail: readonly { role: "user" | "assistant"; text: string }[] = [];
		let context: number | null = null;
		let contextLimit: number | null = null;
		let contextModel: string | null = null;
		let cacheTokens: number | null = null;
		let costUsd: number | null = null;
		try {
			const remembered = this.deps.memory?.tail(o.cli, id) ?? [];
			// Claude's own transcript holds the whole messages; PODA's record may hold only the short version. Merge them
			// so the complete one wins and no message (especially the final answer) appears twice.
			tail = o.cli === "claude" ? mergeSessionTail(remembered, this.deps.info.sessionTail(o.cli, id, this.deps.workingDir)) : remembered;
			// What the session already holds is its context/cache/cost now, not zero: it is measured again at its next answer.
			const stats = this.deps.memory?.stats?.(o.cli, id);
			if (stats) {
				if (o.cli !== "claude") {
					context = stats.context;
					cacheTokens = stats.cacheTokens;
				}
				costUsd = stats.costUsd;
				contextLimit = typeof stats.contextLimit === "number" && Number.isFinite(stats.contextLimit) && stats.contextLimit > 0 ? stats.contextLimit : null;
				contextModel = typeof stats.modelId === "string" && stats.modelId.trim() ? stats.modelId.trim() : null;
			} else if (o.cli !== "claude") {
				context = this.deps.memory?.context?.(o.cli, id) ?? null;
			}
		} catch {
			// The session still resumes: only the preview is missing.
		}
		const held = this.beginConversation();
		// A task holds its own permissions and prohibitions: the session goes on with the one it had, or with none.
		const task = this.taskOfSession(o.cli, id);
		if (this.activeTaskId && this.activeTaskId !== task?.id) this.interruptTask(this.activeTaskId, "suspended");
		if (this.pendingRecoveryTaskId !== task?.id) this.pendingRecoveryTaskId = null;
		this.activeTaskId = task?.id ?? null;
		this.selectedRecoveryTaskId = null;
		this.logicalConversationId = task?.conversationId ?? null;
		this.orchestratorSession = id;
		const at = now();
		this.host.setChat({
			entries: [
				this.welcome(o),
				{ kind: "system", who: "PODA", at, text: `Retomas la sesión ${id.slice(0, 8)} de ${o.cli}. Lo que sigue continúa en ella.${this.lastSessions.find((session) => session.id === id)?.origin === "cli" ? " Se abrió en la CLI con todo su contexto: su historial puede traer herramientas y datos que la sesión limpia no carga." : ""}` },
				...tail.map((message): PodaChatEntry => ({ kind: message.role === "user" ? "user" : "agent", who: message.role === "user" ? "Tú" : o.cli, at, text: message.text })),
			],
			fresh: false,
			context,
			contextLimit,
			contextModel,
			cacheTokens,
			...(costUsd !== null ? { cost: costUsd } : {}),
			agent: null,
			scroll: 0,
			scrollBase: null,
			openCalls: [],
			viewer: null,
			recap: null,
			suggestion: null,
		});
		this.giveBack(held);
	}

	/** Opens the list of CLIs for the task chosen in `/resumen`. Until one is chosen nothing changes, and nothing waits if the list does not open. */
	private chooseCliForTask(): void {
		this.openPicker("cli");
		this.recoverySwitchPending = this.chat.picker?.kind === "cli";
	}

	/** A closed task that the user goes on with is open again. False, and said, when that could not be kept. */
	private reopenTask(taskId: string): boolean {
		if (!this.taskClosed(taskId)) return true;
		let why = "sin registro de la tarea";
		try {
			const saved = this.deps.tasks?.appendEvent(taskId, "state", { state: "interrupted" });
			if (saved?.ok) return true;
			why = saved?.error ?? why;
		} catch (err) {
			why = message(err);
		}
		this.say("error", `No pude reabrir la tarea ${taskId} (${why}): sigue cerrada y no cambio nada.`);
		return false;
	}

	/** The open task that a session of a CLI was working on: the one in use if it is its own, or the last one that was. */
	private taskOfSession(cli: string, id: string): ReturnType<PodaTaskStore["getTask"]> {
		try {
			const own = (this.deps.tasks?.recoverableTasks() ?? []).filter((task) => task.sessionRef?.cli === cli && task.sessionRef.id === id && !this.taskClosed(task.id));
			return own.find((task) => task.id === this.activeTaskId) ?? [...own].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null;
		} catch {
			return null;
		}
	}

	/** What was under way, asked or allowed for the conversation in use does not reach the one that starts. Returns the messages that waited. */
	private beginConversation(): readonly PodaHeldMessage[] {
		const held = this.live?.outbox.withdraw() ?? [];
		this.stopInsight();
		this.generation += 1;
		this.conversationEpoch += 1;
		this.callsAnchor = null;
		this.waitingSources = [];
		this.sourceChoice = null;
		this.contextChoice = null;
		this.pendingDeferredTransfer = null;
		this.recoverySwitchPending = false;
		return held;
	}

	private cycleEffort(): void {
		// While the orchestrator works the change holds from the next message, as with /modelo.
		const efforts = podaEffortsFor(this.chat.orchestrator.cli);
		const next = efforts[(efforts.indexOf(this.chat.orchestrator.effort) + 1) % efforts.length]!;
		this.host.setChat({ orchestrator: { ...this.chat.orchestrator, effort: next } });
		this.rememberOrchestrator();
		this.host.notify(this.chat.pending ? `Esfuerzo: ${next}, desde el siguiente mensaje` : `Esfuerzo: ${next}`);
	}

	private useAsOrchestrator(agent: PodaAgentInfo): void {
		const cli = this.chat.clis.find((candidate) => candidate.name === agent.harness);
		this.host.setChat({ picker: null });
		this.newSession({ cli: agent.harness, profile: agent.slot, model: bare(agent.model), effort: agent.effort ?? "auto" });
		if (!cli?.clean) this.say("error", `Ojo: PODA todavía no abre «${agent.harness}» limpia, así que no podrá responder.`);
	}

	private stopInsight(): void {
		this.insightCall?.cancel();
		this.insightCall = null;
		this.insightAsked += 1;
	}

	/**
	 * `native`: the session it goes to, which already has the conversation. `currentText`: the message it goes with.
	 * `everything`: nothing is left out, whatever it takes. `again`: another one of the same moment comes right after.
	 */
	private prepareTaskPacket(taskId: string, config: PodaChatState["orchestrator"], options: { readonly native?: string | null; readonly currentText?: string; readonly everything?: boolean; readonly again?: boolean } = {}): RecoveryPacket | null {
		const store = this.deps.tasks;
		if (!store) return null;
		const task = store.getTask(taskId);
		if (!task) return null;
		const read = this.readFingerprint?.taskId === taskId ? this.readFingerprint.fingerprint : null;
		this.readFingerprint = null;
		const fp = read ?? buildTaskFingerprint({
			workingDir: this.deps.workingDir,
			files: task.files,
			orchestrator: { cli: config.cli, model: config.model, effort: config.effort },
			tools: ["idu_do"],
			agents: this.chat.agents.map((a) => a.slot),
		});
		if (options.again) this.readFingerprint = { taskId, fingerprint: fp };
		const build = (limitChars: number): RecoveryPacket | null => store.buildRecoveryPacket(taskId, {
			mode: options.native ? "native" : "poda",
			...(options.native ? { sessionId: options.native } : {}),
			currentFingerprint: fp,
			probe: { readRun: (runId) => this.deps.info.runProcess?.(runId) ?? null },
			limitChars,
			...(options.currentText !== undefined ? { currentText: options.currentText } : {}),
		});
		if (options.everything) return build(Infinity);
		let limit = PACKET_LIMIT_CHARS;
		let packet = build(limit);
		// With a long message, a CLI that takes it as an argument may have less room than that.
		for (let tries = 0; packet && tries < 3; tries++) {
			const over = this.overRoom(config.cli, packet, options.currentText ?? "");
			if (over <= 0 || limit <= 1) break;
			limit = Math.max(1, Math.min(limit, packet.sentChars) - over);
			packet = build(limit);
		}
		return packet;
	}

	private withContext(packet: RecoveryPacket, text: string): string {
		return `${packet.text}\n\n[User message]\n${text}`;
	}

	/** By how many characters a message does not fit in what its CLI can be given. */
	private overRoom(cli: string, packet: RecoveryPacket, text: string): number {
		const size = promptRoom(cli, this.withContext(packet, text));
		return size ? size.taken - size.room : 0;
	}

	/** Whether the CLI in use still has to be given the task that the message goes on with. */
	private contextIsPending(taskId: string): boolean {
		return this.orchestratorSession === null || this.pendingRecoveryTaskId === taskId;
	}

	/** Opens the choice when a message would leave without everything that the user said before. False: it has not been sent. */
	private contextReady(text: string): boolean {
		const taskId = this.activeTaskId;
		if (!taskId || !this.deps.tasks?.enabled || !this.contextIsPending(taskId)) return true;
		if (classifyTaskTurn(text, { hasActiveTask: true }) === "new_task") return true;
		try {
			const task = this.deps.tasks.getTask(taskId);
			const unread = task ? null : this.deps.tasks.lastReadFailure();
			if (unread && classifyTaskTurn(text, { hasActiveTask: true }) !== "new_task") {
				this.say("system", `No envío el mensaje todavía: ahora mismo no puedo leer la tarea (${unread}) y saldría sin sus restricciones. Vuelve a enviarlo en unos segundos.`);
				return false;
			}
			if (!task || task.state === "cancelled" || task.state === "completed") return true;
			const kind = classifyTaskTurn(text, { hasActiveTask: true });
			if (kind === "new_task" || kind === "subtask") return true;
			const config = this.chat.orchestrator;
			const choice = this.choiceFor(taskId, text);
			const packet = this.prepareTaskPacket(taskId, config, { native: this.orchestratorSession, currentText: text, everything: choice?.everything === true, again: true });
			// It goes without the task: nobody writes in that turn, and the screen says it.
			if (!packet) return true;
			if (this.overRoom(config.cli, packet, text) <= 0 && (packet.completeness.status === "complete" || (choice && !packet.completeness.ambiguousRefs?.length))) return true;
			this.contextChoice = null;
			this.pendingContextText = text;
			this.openPicker("context-choice");
			return this.chat.picker?.kind !== "context-choice";
		} catch (err) {
			// It would leave without what the user forbade, and the CLI could not ask for it either.
			this.say("system", `No envío el mensaje todavía: no puedo preparar el contexto de la tarea (${message(err)}) y saldría sin sus restricciones. Vuelve a enviarlo, o empieza otra con «nueva tarea: …».`);
			return false;
		}
	}

	/** Opens the choice when a message names something outside the project and only the user can say whether it is to be read. No model is asked. */
	private sourcesReady(text: string): boolean {
		let task: ReturnType<PodaTaskStore["getTask"]> = null;
		if (this.deps.tasks?.enabled && this.activeTaskId) {
			let unread: string | null = null;
			try {
				task = this.deps.tasks.getTask(this.activeTaskId);
				if (!task) unread = this.deps.tasks.lastReadFailure();
			} catch (err) {
				unread = message(err);
			}
			// It may hold a permission for one time that ends with this message, and a prohibition: unread, neither can be kept.
			if (unread && classifyTaskTurn(text, { hasActiveTask: true }) !== "new_task") {
				this.say("system", `No envío el mensaje todavía: ahora mismo no puedo leer la tarea (${unread}) y saldría sin sus restricciones. Vuelve a enviarlo en unos segundos.`);
				return false;
			}
			if (!task && !unread && !this.chat.pending && classifyTaskTurn(text, { hasActiveTask: true }) !== "new_task") {
				const gone = this.activeTaskId;
				this.activeTaskId = null;
				this.pendingRecoveryTaskId = null;
				this.say("system", `No envío el mensaje todavía: la tarea ${gone} ya no está en lo que PODA guarda, y con ella se fueron sus restricciones y permisos. Si lo envías otra vez empieza una tarea nueva: repite en él lo que no deba hacerse. /resumen enseña las que quedan.`);
				return false;
			}
		}
		try {
			const kind = task && !this.chat.pending ? classifyTaskTurn(text, { hasActiveTask: true }) : "continuation";
			// Another task, or a part of this one, starts without the permissions; a part keeps what this one forbids.
			const apart = kind === "new_task" || kind === "subtask";
			// A permission for one time ends with this message, so to it that one is already over.
			const before = (apart ? [] : task?.authorizations ?? []).map((one) => (one.once && !one.revokedAt ? { ...one, revokedAt: new Date().toISOString(), expired: true as const } : one));
			// What was allowed by hand for the task that starts with this message counts as granted: the message may forbid it.
			const waiting = this.waitingSources.map(({ scope, mark }) => ({ id: scope, scope, grantedAt: new Date().toISOString(), ...(mark ? { mark } : {}) }));
			const reading = readSources(text, { workingDir: this.deps.workingDir, authorizations: [...before, ...waiting], constraints: kind === "new_task" ? [] : task?.constraints ?? [], pasted: this.pastedTexts });
			this.sourceReading = { text, reading };
			if (reading.ask.length > 0 && this.deps.tasks?.enabled && this.sourceChoice?.text !== text) {
				this.openPicker("source-choice");
				if (this.chat.picker?.kind === "source-choice") return false;
			}
			if (apart || !task) return true;
			// It is ended when the message is sure to leave, and before it does: with it still there, the message does not go.
			return this.endOnce(task.id, "No envío el mensaje todavía. ", task.authorizations) && this.withdraw(task.id, text, reading);
		} catch (err) {
			this.sourceReading = null;
			// What it forbids is not known, and the task may read something: with that permission still there, it does not go.
			if (task?.authorizations.some((one) => !one.revokedAt) || this.waitingSources.length > 0) {
				this.say("system", `No envío el mensaje todavía: no pude comprobar si retira algún permiso de esta tarea (${message(err)}). Vuelve a enviarlo; /fuentes enseña y quita los que tiene.`);
				return false;
			}
			// Nothing is granted, and the message goes.
			return true;
		}
	}

	/** What a message withdraws, with what the user answered when it was asked. */
	private withdrawnBy(text: string, reading: SourceReading | null): readonly string[] {
		const denied = this.sourceChoice?.text === text && !this.sourceChoice.allow;
		return [...(reading?.revoke ?? []), ...(denied ? (reading?.ask ?? []).filter((one) => one.held).map((one) => one.scope) : [])];
	}

	/** Withdraws it before the message leaves: with the permission still there, the one that forbids it does not go. */
	private withdraw(taskId: string, text: string, reading: SourceReading): boolean {
		const revoke = this.withdrawnBy(text, reading);
		if (revoke.length === 0) return true;
		let kept = false;
		try {
			kept = applySources(this.deps.tasks, taskId, { revoke, temporary: reading.temporary ?? [] });
		} catch {
			// Said below.
		}
		if (!kept) {
			this.say("error", `No envío el mensaje todavía. No pude retirar el permiso de leer ${revoke.map(sourceLabel).join(", ")}: /fuentes lo enseña y lo quita.`);
		} else {
			let notice = "";
			try {
				const taskAfter = this.deps.tasks?.getTask(taskId) ?? null;
				const withdrawnNow = withdrawnSourcesOf(taskAfter);
				if (withdrawnNow.length > 0) {
					const harnesses = [...new Set([this.chat.orchestrator.cli, ...this.deps.agents.list(this.deps.workingDir).map((one) => one.harness)].filter(Boolean))];
					const servers = new Map<string, WithdrawalNoticeServer>();
					for (const harness of harnesses) {
						let offer: readonly string[] = [];
						try {
							offer = this.deps.agents.offer?.(harness) ?? [];
						} catch {
							offer = [];
						}
						for (const name of offer) {
							if (servers.has(name.toLowerCase())) continue;
							servers.set(name.toLowerCase(), { name, launch: launchForServer(harness, name, this.deps.workingDir) });
						}
					}
					const agents = (taskAfter?.operations ?? [])
						.filter((op) => op.kind === "agent" && (op.state === "started" || op.state === "unknown" || op.endUnconfirmed === true))
						.map((op) => ({ slot: op.slot ?? op.label, servers: op.deliveredServers ?? [] }));
					notice = withdrawalNotice({ withdrawn: withdrawnNow, workingDir: this.deps.workingDir, servers: [...servers.values()], agents });
				}
			} catch {
				// The withdrawal itself stands even if the notice cannot be built.
			}
			this.say("system", notice || `Esta tarea ya no puede leer ${revoke.map(sourceLabel).join(", ")}.`);
		}
		this.withdrawn = kept ? { text, scopes: revoke } : null;
		return kept;
	}

	/** Ends what was granted for one time only. False when it could not: it would go on being read. */
	private endOnce(taskId: string | null, unsent: string, known?: readonly TaskAuthorization[]): boolean {
		let over: readonly string[] | null = null;
		try {
			over = endOnceSources(this.deps.tasks, taskId, known);
		} catch {
			// Said below.
		}
		if (over === null) this.say("error", `${unsent}No pude retirar un permiso que diste solo para una vez: /fuentes lo enseña y lo quita.`);
		else if (over.length > 0) this.say("system", `Terminó el permiso de una sola vez para leer ${over.map(sourceLabel).join(", ")}.`);
		return over !== null;
	}

	/** Keeps in the task what the message granted or forbade, and says it. The task is the only place where a permission is. */
	private noteSources(taskId: string | null, text: string): void {
		const reading = this.sourceReading?.text === text ? this.sourceReading.reading : null;
		const choice = this.sourceChoice?.text === text ? this.sourceChoice : null;
		this.sourceReading = null;
		this.sourceChoice = null;
		const forbidden = [...(reading?.revoke ?? []), ...(choice && !choice.allow ? (reading?.ask ?? []).filter((one) => one.held).map((one) => one.scope) : [])];
		const done = this.withdrawn?.text === text ? this.withdrawn.scopes : [];
		this.withdrawn = null;
		const revoke = forbidden.filter((scope) => !done.includes(scope));
		const said = [...(reading?.grant ?? []), ...(choice?.allow ? reading?.ask ?? [] : [])];
		// The message has the last word on what was allowed by hand before it.
		const grant = [...this.waitingSources.filter((one) => !forbidden.includes(one.scope) && !said.some((other) => other.scope === one.scope)), ...said];
		this.waitingSources = [];
		// Ended before the message was let through; one that could not be is still said here. One sent again gave its own already.
		if (!this.sendingHeld) this.endOnce(taskId, "");
		if (choice && taskId && reading?.ask.length) this.deps.tasks?.appendEvent(taskId,"decision",{decision:{
			id:"source-"+taskId+"-"+this.deps.tasks.getTask(taskId)?.lastEventSeq, prompt:"Source confirmation", resolved:true, resolution:choice.allow ? "allowed" : "denied",at:new Date().toISOString(),
		}});
		if (grant.length + revoke.length > 0) this.changeSources(taskId, grant, revoke, reading?.temporary);
	}

	private changeSources(taskId: string | null, grant: readonly SourceGrant[], revoke: readonly string[], temporary: readonly string[] = []): void {
		let kept = false;
		try {
			kept = applySources(this.deps.tasks, taskId, { grant, revoke, temporary });
		} catch {
			// Said below.
		}
		if (!kept) return this.say("error", "No pude guardar en la tarea lo que dijiste de sus fuentes de fuera, así que no cuentes con ello. /fuentes enseña lo que tiene.");
		if (grant.length > 0) this.say("system", `Esta tarea puede leer ${grant.map((one) => `${one.label}${one.once ? " (solo esta vez: termina con tu próximo mensaje)" : ""}`).join(", ")}. Solo lectura; /fuentes lo enseña y lo quita.`);
		if (revoke.length > 0) this.say("system", `Esta tarea ya no puede leer ${revoke.map(sourceLabel).join(", ")}.`);
	}

	/** `/fuentes`: what this task may read outside the project, and how the user allows or removes it by hand. */
	private sourcesCommand(args: string): void {
		const usage = "Uso: /fuentes, /fuentes permitir <dirección de GitHub o ruta de un archivo>, /fuentes quitar <dirección, ruta o todo>.";
		if (!this.deps.tasks?.enabled) return this.say("system", "PODA no guarda aquí el estado de las tareas, así que no puede guardar permisos: solo se lee el proyecto.");
		const task = this.activeTaskId ? this.deps.tasks.getTask(this.activeTaskId) : null;
		const active = (task?.authorizations ?? []).filter((one) => !one.revokedAt && /^(?:github|file):/.test(one.scope));
		const [, verb = "", what = ""] = /^(\S*)\s*(.*)$/s.exec(args.trim()) ?? [];
		if (!verb) {
			const listed = [...active.map((one) => `· ${sourceLabel(one.scope)}`), ...this.waitingSources.map((one) => `· ${one.label} (desde tu próximo mensaje)`)];
			return this.say("system", `${listed.length > 0 ? ["Esta tarea puede leer, además del proyecto:", ...listed].join("\n") : "Esta tarea solo puede leer el proyecto."}\nUn repositorio o un archivo se autoriza al pedirlo: «investiga https://github.com/…», «lee C:\\…\\tarea.md». Otra tarea empieza sin permisos.\n${usage}`);
		}
		if (verb.toLowerCase() === "permitir" && what) {
			const source = sourceFrom(what, this.deps.workingDir);
			if ("refused" in source) return this.say("error", `No lo autorizo: ${source.refused}.`);
			if (task) return this.changeSources(task.id, [source], []);
			this.waitingSources.push(source);
			return this.say("system", `La tarea que empiece con tu próximo mensaje podrá leer ${source.label}.`);
		}
		if (verb.toLowerCase() === "quitar" && what) {
			const source = sourceFrom(what, this.deps.workingDir);
			const wanted = "scope" in source ? source.scope.toLowerCase() : what.toLowerCase();
			const matches = (scope: string): boolean => wanted === "todo" || scope.toLowerCase() === wanted || scope.toLowerCase().endsWith(wanted);
			const before = this.waitingSources.length;
			this.waitingSources = this.waitingSources.filter((one) => !matches(one.scope));
			const removed = active.filter((one) => matches(one.scope)).map((one) => one.scope);
			if (removed.length > 0) return this.changeSources(task!.id, [], removed);
			return this.say("system", before > this.waitingSources.length ? "Quitado." : "Esta tarea no tenía ese permiso. /fuentes enseña los que tiene.");
		}
		return this.say("system", usage);
	}

	/** Opens the Phase C assisted quota proposal picker (never executes automatic switching on its own). */
	public openAssistedQuotaProposal(proposal: AssistedQuotaProposal): void {
		this.activeQuotaProposal = proposal;
		this.say("system", proposal.lines.join("\n"));
		this.openPicker("routing-proposal");
	}

	/**
	 * Single unified orchestrator transfer mechanism shared by manual (`/terminal`),
	 * assisted (`routing-proposal`), and future automatic switching.
	 * Never runs two orchestrators simultaneously on one task, never auto-authorizes
	 * the destination in `orchestrator-routing.json`, and never double-counts spend.
	 */
	public transferOrchestrator(
		target: PodaChatState["orchestrator"],
		reason: "manual" | "assisted" | "automatic" = "manual",
	): "transferred" | "deferred" | "no_task" | "blocked" {
		const taskId = this.activeTaskId;
		if (!taskId || !this.deps.tasks?.enabled) {
			this.newSession(target);
			return "no_task";
		}
		if (this.chat.pending) {
			// Safe point: defer transfer until active turn/tool completes (no dual orchestrators, no blind kills).
			this.pendingDeferredTransfer = { taskId, target, reason };
			this.say("system", `Transferencia diferida a un punto seguro: terminaré el paso actual antes de pasar a ${target.cli} · ${target.model}. No ejecuto dos orquestadores a la vez.`);
			return "deferred";
		}
		const from = this.chat.orchestrator;
		this.rememberProfile(from);
		this.rememberProfile(target);
		const t0 = Date.now();
		const packet = this.prepareTaskPacket(taskId, target);
		if (!packet) {
			this.say("error", `No pude construir el paquete de transferencia para ${taskId}; conservas ${from.cli} · ${from.model}.`);
			return "no_task";
		}
		// Nobody would be there to decide what is left out.
		if (reason === "automatic" && packet.completeness.status !== "complete") {
			this.say("system", [`No paso solo a ${target.cli} · ${target.model}: el contexto de la tarea no va entero. Decide tú con /terminal.`, ...packet.completeness.told].join("\n"));
			return "blocked";
		}
		this.contextChoice = null;
		const priorTask = this.deps.tasks.getTask(taskId);
		const activeAgents = this.chat.runs.filter(isWorking).map((r) => r.runId);
		const uncertainOps = packet.reconciledOps
			.filter((r) => r.status === "needs_decision" || r.status === "pid_reused" || r.status === "revoked")
			.map((r) => r.opId);
		const recoveryMs = Math.max(0, Date.now() - t0);
		// The transfer is only prepared here (it never duplicates `spend`). `recovered` is written when the destination answers
		// with a session that has the context, and an attempt that fails leaves its `error`.
		let unsaved = "";
		try {
			const saved = this.deps.tasks.appendEvent(taskId, "transfer", {
				reason,
				from: { cli: from.cli, model: from.model, effort: from.effort, sessionId: this.orchestratorSession },
				to: { cli: target.cli, model: target.model, effort: target.effort },
				sentChars: packet.sentChars,
				estimatedTokens: packet.estimatedTokens,
				recoveryMs,
				activeAgents,
				uncertainOps,
				priorSpend: priorTask?.spend ?? null,
			});
			if (!saved.ok) unsaved = saved.error ?? "error desconocido";
		} catch (err) {
			unsaved = message(err);
		}
		// Keep `logicalConversationId` so `/resumen` shows ONE conversation, NOT duplicates per provider.
		this.stopInsight();
		this.generation += 1;
		this.conversationEpoch += 1;
		this.orchestratorSession = null;
		this.callsAnchor = null;
		this.activeTaskId = taskId;
		this.pendingRecoveryTaskId = taskId;
		this.host.setChat({
			orchestrator: target,
			context: null,
			contextLimit: null,
			contextModel: null,
			cacheTokens: null,
			agent: null,
			entries: [
				this.welcome(target),
				{
					kind: "system",
					who: "PODA",
					at: now(),
					text: [
						...packet.visibleToUser,
						"",
						`Transferencia (${reason}): ${from.cli} · ${from.model} → ${target.cli} · ${target.model} (${target.effort}). El contexto irá una sola vez, con tu siguiente mensaje (~${packet.estimatedTokens} tok; ${recoveryMs} ms).${packet.completeness.status === "incomplete" ? " No cabe entero: antes de enviarlo te preguntaré qué va." : ""} Ninguna operación pendiente se auto-ejecuta y el destino NO se autoriza automáticamente.`,
						...(unsaved ? [`Aviso: no pude guardar la transferencia en el historial de la tarea (${unsaved}). Lo guardado antes sigue ahí.`] : []),
					].join("\n"),
				},
			],
			fresh: false,
			scroll: 0,
			scrollBase: null,
			openCalls: [],
			viewer: null,
			recap: null,
			suggestion: null,
			selection: null,
		});
		this.rememberOrchestrator();
		return "transferred";
	}

	private newSession(config: PodaChatState["orchestrator"]): void {
		// What waits was written to the conversation that ends here: it is not sent to the new one.
		const held = this.live?.outbox.withdraw() ?? [];
		this.stopInsight();
		this.generation += 1;
		this.conversationEpoch += 1;
		this.orchestratorSession = null;
		this.callsAnchor = null;
		this.recoverySwitchPending = false;
		// The one that was going on stays in `/resumen`, and what was asked for it does not reach the conversation that begins.
		this.interruptTask(this.activeTaskId, "suspended");
		this.activeTaskId = null;
		this.waitingSources = [];
		this.sourceChoice = null;
		this.pendingRecoveryTaskId = null;
		this.contextChoice = null;
		this.pendingDeferredTransfer = null;
		this.selectedRecoveryTaskId = null;
		this.logicalConversationId = null;
		// A new session starts from nothing: the conversation of the old one is cleared and the duck swims again.
		this.host.setChat({ orchestrator: config, context: null, contextLimit: null, contextModel: null, cacheTokens: null, agent: null, entries: [this.welcome(config)], fresh: true, splashAt: Date.now(), scroll: 0, scrollBase: null, openCalls: [], viewer: null, recap: null, suggestion: null, selection: null });
		this.rememberOrchestrator();
		const clean = this.chat.clis.find((cli) => cli.name === config.cli)?.clean === true;
		const withInternals = new Set(["codex", "mcode", "commandcode", "antigravity"]).has(config.cli);
		this.say("system", `Sesión nueva: ${config.cli} · ${config.profile === "principal" ? "" : `${config.profile} · `}${config.model} · esfuerzo ${config.effort}. ${!clean ? "PODA todavía no sabe dejar esta CLI limpia: no la abrirá." : withInternals ? "Stock: idu_do + herramientas internas propias." : "Limpia: una sola herramienta, idu_do."}`);
		this.giveBack(held);
	}

	// ── commands ────────────────────────────────────────────────────────────

	private runCommand(name: string, args = ""): void {
		const { chat } = this;
		switch (name) {
			case "sugerencias":
				if (!this.deps.insight) return this.say("system", "Este PODA no tiene con qué hacer el resumen y la sugerencia.");
				return this.insightCommand(args);
			case "trabajando":
				return this.openPicker("runs");
			case "ir": {
				if (!args) return this.openPicker("runs");
				const wanted = args.trim().toLowerCase();
				const run = chat.runs.find((candidate) => candidate.slot.toLowerCase() === wanted || candidate.runId.toLowerCase().startsWith(wanted));
				if (run) return this.openRun(run);
				return this.say("system", `${args} no ha trabajado desde que abriste PODA. Escríbele con @${args} y luego /ir ${args}.`);
			}
			case "detener":
				return this.stopNamed(args);
			case "resumen":
				this.sessionsTab = "mine";
				this.recoveryShowCompleted = false;
				return this.openPicker("sessions");
			case "cambios":
				return this.openPicker("changes");
			case "manos": {
				const arg = args.trim().toLowerCase();
				const on = "El orquestador edita y prueba por sí mismo lo pequeño, y delega lo demás. Las pruebas del proyecto que están en git corren sin pedir nada; cualquier otro script se aprueba con /pruebas. Un script aprobado puede ejecutar código que el orquestador haya editado.";
				if (arg === "si" || arg === "siempre" || arg === "no") {
					try {
						setManos(this.deps.workingDir, arg !== "no");
					} catch (err) {
						return this.say("error", `No pude guardar /manos ${arg}: ${message(err)}`);
					}
					return this.say("system", arg === "no" ? "Manos: apagado en esta carpeta. El orquestador solo lee y delega; /manos si lo enciende." : `Manos: encendido en esta carpeta. ${on}`);
				}
				if (arg) return this.say("error", "Uso: /manos, /manos si o /manos no.");
				return this.say("system", this.manosActive() ? `Manos: encendido. ${on} /manos no lo apaga en esta carpeta.` : "Manos: apagado en esta carpeta. El orquestador solo lee y delega; /manos si lo enciende.");
			}
			case "fuentes":
				return this.sourcesCommand(args);
			case "pruebas":
				return this.openPicker("tests");
			case "mochila": {
				const trimmed = args.trim();
				if (/^quitar(?:\s|$)/i.test(trimmed)) {
					const name = trimmed.slice("quitar".length).trim();
					if (!name) return this.say("error", "Uso: /mochila quitar <nombre>");
					const result = removeMochilaItem(name, { deleteFiles: true });
					if (!result.ok) {
						if (result.reason === "broken") return this.say("error", "No pude leer la mochila de PODA: el archivo está dañado y no lo sobrescribí.");
						if (result.reason === "invalid-name") return this.say("error", "Uso: /mochila quitar <nombre>");
						return this.say("system", `${name} no está en la mochila de PODA: tu configuración no se toca.`);
					}
					const itemName = result.item?.name ?? name;
					const folder = result.folder ?? "";
					return this.say(
						"system",
						result.folderDeleted
							? `Quitado ${itemName} de la mochila y borrada su carpeta (${folder}). Tu configuración no se ha tocado.`
							: `Quitado ${itemName} de la mochila. Su carpeta no se borró porque no está dentro de la mochila por ruta real (${folder}). Tu configuración no se ha tocado.`,
					);
				}
				if (trimmed) return this.say("error", "Uso: /mochila o /mochila quitar <nombre>.");
				return this.openViewer("mochila · lo que lleva idu_do", this.mochilaText());
			}
			case "ramas":
			case "issues":
			case "pr": {
				const titles = { ramas: "Ramas del proyecto", issues: "Issues abiertos en GitHub", pr: "Pull requests abiertos en GitHub" } as const;
				this.host.notify(name === "ramas" ? "Leyendo ramas…" : "Consultando GitHub…");
				return void this.deps.info.list(name, this.deps.workingDir).then((text) => this.openViewer(titles[name], text), (err) => this.say("error", message(err)));
			}
			case "copiar": {
				const last = [...chat.entries].reverse().find((entry) => entry.kind === "agent");
				if (!last) return this.host.notify("Todavía no hay una respuesta que copiar.");
				return void this.deps.info.copy(last.text).then((ok) => this.host.notify(ok ? "Respuesta copiada al portapapeles." : NOT_COPIED), () => this.host.notify(NOT_COPIED));
			}
			case "uso": {
				const working = chat.runs.filter(isWorking).length;
				const used = agentTokens([...this.spent.values()].map((tokens) => ({ tokens })));
				return this.say(
					"system",
					[
						`Sesión de ${chat.orchestrator.cli}: ${this.orchestratorSession ?? "nueva (tendrá número desde su primera respuesta)"} · PODA ${this.terminalId}`,
						`Contexto del orquestador: ${chat.context === null ? "sin medir todavía" : `${chat.context} tokens`}`,
						`Costo que reportaron las CLIs: $${chat.cost.toFixed(4)} (equivalente de API si es suscripción, no lo que cobró tu plan)`,
						`Agentes: ${chat.runs.length} desde que abriste PODA, ${working} trabajando${used ? ` · gastaron ${used}` : ""}`,
					].join("\n"),
				);
			}
			case "limite": {
				const parts = args.trim().split(/\s+/).filter(Boolean);
				if (parts.length === 0) {
					return void quotaLimitsReport({ workingDir: this.deps.workingDir, agents: this.chat.agents, orchestratorAccount: accountOfOrchestrator(chat.orchestrator.cli, chat.orchestrator.model), ...(this.deps.limits ? { deps: this.deps.limits } : {}) }).then(
						(report) => this.say("system", report),
						(err) => this.say("error", message(err)),
					);
				}
				if (parts.length !== 2) return this.say("error", "Uso: /limite, /limite <cuenta> <porcentaje>, /limite <cuenta> no o /limite permitir <agente>");
				if (parts[0]!.toLowerCase() === "permitir") return this.allowOnce(parts[1]!);
				const account = limitAccountOf(parts[0]!);
				if (!account) return this.say("error", `Cuenta desconocida: ${parts[0]}. Cuentas: ${QUOTA_ACCOUNTS.join(", ")}.`);
				const value = parts[1]!.toLowerCase();
				const path = limitsPathFor(this.deps.limits);
				if (value === "no") return this.say("system", updateQuotaLimit(account, null, path).message);
				const percent = Number(value);
				return this.say("system", updateQuotaLimit(account, percent, path).message);
			}
			case "recargar": {
				try {
					this.host.setChat({ agents: this.deps.agents.list(this.deps.workingDir), clis: this.deps.orchestrator.clis() });
				} catch (err) {
					return this.say("error", `No pude recargar: ${message(err)}`);
				}
				this.poll(Date.now(), true);
				return this.say("system", `Recargado: ${this.chat.agents.length} agentes, ${this.chat.clis.filter((cli) => cli.available).length}/${this.chat.clis.length} CLIs.`);
			}
			case "terminal":
				this.recoverySwitchPending = false;
				return this.openPicker("cli");
			case "modelo":
				return this.openPicker("model");
			case "esfuerzo":
				return this.openPicker("effort");
			case "agentes":
			case "agente":
				return this.openPicker("fleet");
			case "flotas":
				this.pickerRoot = "fleet-list";
				return this.openPicker("fleet-list");
			case "principal":
				this.host.setChat({ agent: null });
				return this.say("system", `Vuelves a hablar con el orquestador (${chat.orchestrator.cli}).`);
			case "capsula": {
				const o = chat.orchestrator;
				const clean = chat.clis.find((cli) => cli.name === o.cli)?.clean === true;
				const withInternals = new Set(["codex", "mcode", "commandcode", "antigravity"]).has(o.cli);
				return this.say("system", [
					`${o.cli} / ${o.profile} / ${o.model} / esfuerzo ${o.effort}`,
					!clean
						? "PODA todavía no sabe dejar esta CLI limpia, así que no la abre."
						: withInternals
							? "Perfil stock · idu_do + herramientas internas propias · 0 MCP externos · 0 skills · 0 plugins · sin memoria inicial."
							: "Perfil stock · única herramienta idu_do · 0 MCP externos · 0 skills · 0 plugins · sin memoria inicial · sin acceso a archivos ni terminal.",
				].join("\n"));
			}
			case "nueva":
				this.specialistEpoch += 1;
				this.sessions.clear();
				return this.newSession(chat.orchestrator);
			case "limpia":
				// The specialists that already talk keep their context: a new mode means new conversations.
				this.specialistEpoch += 1;
				this.sessions.clear();
				this.host.setChat({ clean: !chat.clean });
				return this.say("system", chat.clean ? "Los especialistas arrancan con todo su contexto (skills, MCP, extensiones). Gastan más." : "Los especialistas arrancan con cápsula limpia. Si su CLI no la admite, te lo diré.");
			case "estado":
				return void this.deps.info.status(this.deps.workingDir).then((lines) => this.say("system", lines.join("\n")), (err) => this.say("error", message(err)));
			case "cuota":
				return void this.deps.info.quota().then((lines) => this.say("system", lines.join("\n") || "Sin lecturas de cuota."), (err) => this.say("error", message(err)));
			case "sesiones": {
				try {
					return this.say("system", this.deps.info.sessions().join("\n") || "Sin sesiones.");
				} catch (err) {
					return this.say("error", message(err));
				}
			}
			case "aprendizaje":
			case "aprendido": {
				const history = (this.deps.learning ?? readPodaDelegations)();
				const advice = adviceSummary(history, Date.now());
				const days = podaHistoryDays();
				const short = days !== null && days < LATELY_DAYS ? `\n\nAviso: el historial creció y solo se leen sus últimos ${Math.floor(days)} días, no ${LATELY_DAYS}. Las cifras de arriba son de esos días.` : "";
				const events = this.activeTaskId && this.deps.tasks?.enabled ? this.deps.tasks.readEvents(this.activeTaskId) : [];
				const extras = this.deps.tasks ? { store: this.deps.tasks } : {};
				return void evidenceNowOptionsAsync(history, this.deps.workingDir, events, {}, extras)
					.catch(() => evidenceNowOptions(history, this.deps.workingDir, events, extras))
					.then((stageOpts) =>
						this.say("system", `${learningSummary(history, Date.now(), (this.deps.armario ?? readArmario)(), stageOpts)}${advice ? `\n\n${advice}` : ""}${short}`),
					);
			}
			case "enrutamiento": {
				const loaded = readOrchestratorRoutingConfig();
				const arg = args.trim();
				let config = loaded.config;
				const errorNote = loaded.corrupt ? loaded.error ?? "archivo inválido" : undefined;
				if (!arg) {
					const detected = detectAvailableOrchestratorProfiles({
						clis: this.chat.clis,
						modelsOf: (cli) => this.modelsOf(cli),
						defaultEffortOf: (cli) => podaEffortsFor(cli)[0] ?? "auto",
						configured: config,
					});
					this.say("system", formatRoutingSummary(config, detected, errorNote));
					return this.openPicker("routing");
				}
				if (arg.toLowerCase() === "texto") {
					const detected = detectAvailableOrchestratorProfiles({
						clis: this.chat.clis,
						modelsOf: (cli) => this.modelsOf(cli),
						defaultEffortOf: (cli) => podaEffortsFor(cli)[0] ?? "auto",
						configured: config,
					});
					return this.say("system", formatRoutingSummary(config, detected, errorNote));
				}
				const nextMode = parseRoutingModeArg(arg);
				if (!nextMode) return this.say("system", "Uso: /enrutamiento, /enrutamiento texto, /enrutamiento manual, /enrutamiento asistido o /enrutamiento automatico.");
				if (loaded.corrupt) return this.say("error", `No sobrescribí el archivo de enrutamiento porque está dañado (${errorNote}).`);
				const saved = saveOrchestratorRoutingConfig({ ...config, mode: nextMode });
				if (!saved.ok) return this.say("error", `No pude guardar /enrutamiento ${arg}: ${saved.error ?? "error desconocido"}.`);
				config = { ...config, mode: nextMode };
				const detected = detectAvailableOrchestratorProfiles({
					clis: this.chat.clis,
					modelsOf: (cli) => this.modelsOf(cli),
					defaultEffortOf: (cli) => podaEffortsFor(cli)[0] ?? "auto",
					configured: config,
				});
				return this.say("system", formatRoutingSummary(config, detected, errorNote));
			}
			case "mensajes": {
				const which = args.trim().toLowerCase();
				if (which && which !== "directo" && which !== "normal") return this.say("system", "Uso: /mensajes, /mensajes directo o /mensajes normal.");
				try {
					if (which) saveClaudeLiveMessagesPreference(which === "directo");
				} catch (err) {
					return this.say("error", `No pude guardar la preferencia: ${message(err)}`);
				}
				const on = claudeLiveMessagesEnabled();
				const forced = which !== "" && on !== (which === "directo") ? ` La variable ${PODA_LIVE_MESSAGES_ENV} manda sobre lo que elijas aquí.` : "";
				const failed = on && claudeNativeFallbackActive() ? " Falló en esta sesión de PODA, así que hasta reiniciarla se usa el normal." : "";
				return this.say("system", `${on ? "Canal directo: con Claude Code, lo que escribas a mitad de turno le llega por su propia entrada, sin esperar a una herramienta." : "Canal normal: lo que escribas a mitad de turno llega con el siguiente resultado de idu_do."}${which ? " Vale desde el próximo turno." : " Cambiar: /mensajes directo o /mensajes normal."}${forced}${failed}`);
			}
			case "resultados": {
				const history = (this.deps.learning ?? readPodaDelegations)();
				const which = args.trim();
				if (/^versiones$/i.test(which)) return this.say("system", turnComparison(history));
				const current = this.activeTaskId ? this.deps.tasks?.getTask(this.activeTaskId) : null;
				const continuity = current?.recoveredCount ? "\nContinuidad · tarea activa " + current.id + " · " + current.recoveredCount + " recuperaciones · " + (current.recoveryChars ?? "?") + " caracteres de paquetes · coste separado desconocido, sin sumar al consumo del turno" : "";
				const events = this.activeTaskId && this.deps.tasks?.enabled ? this.deps.tasks.readEvents(this.activeTaskId) : [];
				const extras = this.deps.tasks ? { store: this.deps.tasks } : {};
				return void evidenceNowOptionsAsync(history, this.deps.workingDir, events, {}, extras)
					.catch(() => evidenceNowOptions(history, this.deps.workingDir, events, extras))
					.then((stageOpts) => {
						if (which) {
							return this.say(
								"system",
								(/^\d{1,2}$/.test(which) ? taskDetail(history, Number(which), undefined, stageOpts) : null) ??
									"Uso: /resultados, /resultados <número> con una de las tareas que lista, o /resultados versiones.",
							);
						}
						return this.say("system", `${resultsSummary(history, (this.deps.armario ?? readArmario)(), Date.now(), undefined, stageOpts)}\n${tasksSummary(history, Date.now(), undefined, stageOpts)}${continuity}`);
					});
			}
			case "misiones":
				return this.host.openMissions();
			case "claves":
				return this.host.openKeys();
			case "actualizaciones":
			case "actualizacion":
			case "actualizar":
			case "update":
			case "updates":
				if (!this.deps.updates) return this.say("system", "Este PODA no tiene con qué buscar actualizaciones.");
				return this.openPicker("updates");
			case "salir":
				return this.host.quit();
			case "ayuda":
				return this.say("system", [...PODA_COMMANDS.map(([command, detail]) => `${command.padEnd(11)} ${detail}`), "", "Mientras el orquestador trabaja puedes escribirle: recibe tu mensaje en su próximo paso, o al terminar el turno.", "Enter enviar · ↑↓ mensajes anteriores · Alt+T terminal · Alt+M modelo · Shift+Tab esfuerzo · RePág/AvPág desplazar · Fin ir al final · Ctrl+C copiar lo seleccionado o cancelar · /salir cerrar"].join("\n"));
			default:
				return this.say("error", `No existe /${name}. Escribe / para ver los comandos.`);
		}
	}

	/** The text of /mochila, read from the port, the armario record and the store. */
	private mochilaText(): string {
		const offers: Record<string, readonly string[]> = {};
		const harnesses = [...new Set([...PODA_CLIS, ...this.chat.agents.map((agent) => agent.harness)])];
		if (this.deps.agents.offer) {
			for (const harness of harnesses) {
				try {
					const names = this.deps.agents.offer(harness);
					if (names.length > 0) offers[harness] = names;
				} catch {
					// An unreadable offer for one CLI does not hide the rest.
				}
			}
		}
		let skills: readonly string[] = [];
		try {
			skills = this.deps.agents.skills?.(this.deps.workingDir) ?? [];
		} catch {
			skills = [];
		}
		let armario: readonly ArmarioRecord[] = [];
		try {
			armario = (this.deps.armario ?? readArmario)();
		} catch {
			armario = [];
		}
		let instructions: string[] = [];
		try {
			instructions = listArmarioInstructions(this.deps.workingDir);
		} catch {
			instructions = [];
		}
		let items: ReturnType<typeof readMochila> = [];
		try {
			items = readMochila(getIduHome());
		} catch {
			items = [];
		}
		return mochilaSummary({ offers, items, skills, armario, instructions });
	}

	// ── messages ────────────────────────────────────────────────────────────

	/** False when the message was not taken, so that it is not lost. */
	private sendMessage(ref: string | null, text: string): boolean {
		const { chat } = this;
		let target = chat.agent;
		if (ref) {
			const found = resolvePodaAgent(ref, chat.agents);
			if ("error" in found) {
				this.say("error", found.error);
				return chat.pending === null;
			}
			target = found.agent.slot;
			if (target !== chat.agent) {
				this.host.setChat({ agent: target });
				this.say("system", `Hablas con @${target}: ${found.agent.harness} · ${found.agent.model}${found.agent.effort ? ` · ${found.agent.effort}` : ""}, ${found.agent.canWrite ? "puede escribir en tu carpeta" : "solo lee"}. /principal vuelve al orquestador.`);
			}
		}
		if (!text) return true;
		const { live } = this;
		if (chat.pending && (target || !live)) {
			this.host.notify(`${chat.pending.slot} sigue trabajando. Espera su respuesta o pulsa Ctrl+C.`);
			return false;
		}
		if (this.deps.isSecret(text)) {
			this.say("error", "Ese mensaje parece contener una clave o un secreto, así que no lo envié. Las claves se registran con /claves.");
			return true;
		}
		if (!target && !this.sourcesReady(text)) return false;
		if (!target && !chat.pending && !this.contextReady(text)) return false;
		this.typedUserTexts.push(text);
		const critico = detectDataFloor({ task: text }).tier === "critico";
		let held: PodaChatEntry["held"];
		if (chat.pending && live) {
			// Written after Ctrl+C, it belongs to no turn: the one that ends would not read it, and nothing is sent by itself after a cancel.
			const id = live.turnId === this.cancelledTurn ? null : live.outbox.add(text, critico);
			if (id === null) {
				this.host.notify(live.turnId === this.cancelledTurn ? "Espera: el turno se está deteniendo." : "No cabe: es muy largo o ya hay demasiado pendiente de entrega. Espera a que el orquestador lo reciba.");
				return false;
			}
			held = { id, state: "pending" };
			let dispatched = false;
			if (live.native && live.call?.deliver && live.outbox.written(id)) {
				const uuid = live.outbox.uuidOf(id);
				if (uuid && live.call.deliver(text, uuid)) {
					live.outbox.markSent(id);
					dispatched = true;
				}
			}
			// Persist BEFORE depending on any reply from the model so crashes or quota exhaustion never drop it.
			this.liveMsgMeta.set(id, { taskId: this.activeTaskId, turnId: live.turnId, outbox: live.outbox, critico });
			this.persistLiveMsg(this.activeTaskId, live.outbox, { id, text }, dispatched ? "dispatching" : "queued", live.turnId, critico);
			this.noteSources(this.activeTaskId, text);
		}
		// Anything the user says that asks for paid models only holds for what the orchestrator delegates afterwards, whoever it was said to.
		if (critico) this.dataFloor = "critico";
		this.say("user", text, "Tú", held);
		this.insightCall?.cancel();
		this.insightAsked += 1;
		this.host.setChat({ suggestion: null });
		if (held) return true;
		if (target) this.askSpecialist(target, text);
		else this.askOrchestrator(text);
		return true;
	}

	/** Shows what became of messages that were written during a turn. */
	private markHeld(messages: readonly PodaHeldMessage[], state: PodaHeldState): void {
		if (messages.length === 0) return;
		const ids = new Set(messages.map(({ id }) => id));
		const kept: PodaChatEntry[] = [];
		const moved: PodaChatEntry[] = [];
		for (const entry of this.chat.entries) {
			if (!entry.held || !ids.has(entry.held.id)) {
				kept.push(entry);
				continue;
			}
			const updated = { ...entry, held: { ...entry.held, state } };
			if (entry.held.state === "pending" && state !== "pending") moved.push(updated);
			else kept.push(updated);
		}
		this.host.setChat({ entries: [...kept, ...moved] });
	}

	/** Messages that will not be sent by themselves: back to the editor, unless the user is writing there. They are in the history either way. */
	private giveBack(messages: readonly PodaHeldMessage[]): void {
		if (messages.length === 0) return;
		this.markHeld(messages, "returned");
		for (const item of messages) {
			const meta = this.liveMsgMeta.get(item.id);
			if (meta) {
				this.persistLiveMsg(meta.taskId, meta.outbox, item, "recovered", meta.turnId, meta.critico, "returned to editor");
				this.liveMsgMeta.delete(item.id);
			}
		}
		const what = messages.length === 1 ? "Tu mensaje pendiente no se envió" : `Tus ${messages.length} mensajes pendientes no se enviaron`;
		if (this.chat.editor.text !== "") return this.say("system", `${what}: ${messages.length === 1 ? "lo tienes" : "los tienes"} con ↑, después de lo que estás escribiendo.`);
		const text = messages.map((held) => held.text).join(" ");
		this.edit({ text, cursor: Array.from(text).length });
		this.say("system", `${what}: ${messages.length === 1 ? "está" : "están"} de nuevo en el editor.`);
	}

	/** `idu_do` took these and nothing says that the orchestrator read them. Sent again they could arrive twice, so the user decides. */
	private tellUnconfirmed(messages: readonly PodaHeldMessage[]): void {
		if (messages.length === 0) return;
		this.markHeld(messages, "unconfirmed");
		for (const item of messages) {
			const meta = this.liveMsgMeta.get(item.id);
			if (meta) this.persistLiveMsg(meta.taskId, meta.outbox, item, "uncertain", meta.turnId, meta.critico, "no CLI echo observed");
		}
		// Quoted concisely (never dumps hundreds of lines), because its entry is gone when the conversation started again.
		const quoted = messages.map(({ text }) => `«${text.length > 80 ? `${text.slice(0, 79)}…` : text}»`).join(", ");
		this.say("system", `⚠ Entrega sin confirmar: no sé si el orquestador llegó a leer ${quoted}. No ${messages.length === 1 ? "lo" : "los"} reenvío para no repetir: ↑ ${messages.length === 1 ? "lo recupera" : "los recupera"} o /resumen permite revisar, incorporar al siguiente turno, reenviar conscientemente o descartar.`);
	}

	/** Why the task in use cannot be read now, or null when it can or there is none. */
	private taskUnread(): string | null {
		if (!this.deps.tasks?.enabled || !this.activeTaskId) return null;
		try {
			if (this.deps.tasks.getTask(this.activeTaskId)) return null;
			const why = this.deps.tasks.lastReadFailure();
			return why ? `ahora mismo no puedo leer la tarea (${why})` : `la tarea ${this.activeTaskId} ya no está en lo que PODA guarda`;
		} catch (err) {
			return `ahora mismo no puedo leer la tarea (${message(err)})`;
		}
	}

	/** The turn ended without delivering these: they go now, together and in order, checked again as any message is. */
	private sendHeld(messages: readonly PodaHeldMessage[]): void {
		const safe = this.deps.guardOk() ? messages.filter(({ text }) => !this.deps.isSecret(text)) : [];
		const refused = messages.filter((held) => !safe.includes(held));
		if (refused.length > 0) {
			this.markHeld(refused, "returned");
			for (const item of refused) {
				const meta = this.liveMsgMeta.get(item.id);
				if (meta) {
					this.persistLiveMsg(meta.taskId, meta.outbox, item, "cancelled", meta.turnId, meta.critico, "blocked by secret guard");
					this.liveMsgMeta.delete(item.id);
				}
			}
			this.say("error", "No envié lo que quedaba pendiente: parece contener una clave, o no puedo comprobar que no la contenga. Las claves se registran con /claves.");
		}
		if (safe.length === 0) return;
		const unread = this.taskUnread();
		if (unread) {
			this.say("system", `No envío lo que quedaba pendiente: ${unread}, y saldría sin sus restricciones. Vuelve a enviarlo si sigue haciendo falta.`);
			return this.giveBack(safe);
		}
		if (!this.contextReady(safe.map(({ text }) => text).join("\n\n"))) {
			// Its choice would send what is in the editor, that may be another message half written: it opens again when these are sent.
			if (this.chat.picker?.kind === "context-choice") this.host.setChat({ picker: null });
			return this.giveBack(safe);
		}
		this.markHeld(safe, "sent");
		for (const item of safe) {
			const meta = this.liveMsgMeta.get(item.id);
			if (meta) {
				this.persistLiveMsg(meta.taskId, meta.outbox, item, "recovered", meta.turnId, meta.critico, "sent as next turn");
				this.liveMsgMeta.delete(item.id);
			}
		}
		this.sendingHeld = true;
		try {
			this.askOrchestrator(safe.map(({ text }) => text).join("\n\n"));
		} finally {
			this.sendingHeld = false;
		}
	}

	/** Progress lines of the final assistant text are dropped: the answer comes once, in the reply. */
	private withoutFinalTextProgress(entries: readonly PodaChatEntry[], text: string, turnId: string | null): PodaChatEntry[] {
		const final = text.replace(/\s+/g, " ").trim();
		if (!final) return [...entries];
		const out: PodaChatEntry[] = [];
		for (const entry of entries) {
			if (entry.kind !== "tool" || (turnId !== null && entry.turnId !== turnId)) {
				out.push(entry);
				continue;
			}
			const lines = entry.text.split("\n");
			const kept = lines.filter((line) => {
				if (!line.startsWith("· dice: ")) return true;
				const shown = line.slice("· dice: ".length).replace(/…$/, "").trim();
				if (!shown) return false;
				return !(final === shown || final.startsWith(shown) || shown.startsWith(final));
			});
			if (kept.length === lines.length) out.push(entry);
			else if (kept.length > 0) out.push({ ...entry, text: kept.join("\n") });
		}
		return out;
	}

	private finish(who: string, ok: boolean, text: string, notes: readonly string[], footer: string, generation: number, turnId: string | null = null): void {
		// The conversation that asked was cleared: its answer is not shown in the new one.
		if (generation !== this.generation) return this.host.setChat({ pending: null, progress: null });
		const at = now();
		text = redactSecretsInText(text);
		const added: PodaChatEntry[] = [
			...notes.map((note): PodaChatEntry => ({ kind: "system", who: "idu-pi", at, text: redactSecretsInText(note) })),
			{ kind: ok ? "agent" : "error", who, at, text: text || "(sin respuesta)" },
			...(ok ? [{ kind: "system", who: "", at, text: footer } as PodaChatEntry] : []),
		];
		this.host.setChat({ entries: [...this.withoutFinalTextProgress(this.chat.entries, text, turnId), ...added], pending: null, progress: null });
	}

	/**
	 * When the message says the last turn of the orchestrator went wrong, the record keeps that: it counts against the agent
	 * whose work it was, when that is clear, also if that agent's record is written later. Only said, never acted on. Never
	 * throws.
	 */
	private noteCorrection(text: string): void {
		const last = this.lastOrchestratorTurn;
		const ledger = this.deps.delegations;
		if (!last || !ledger || last.epoch !== this.conversationEpoch || !isCorrection(text)) return;
		try {
			ledger.record({ v: 1, at: new Date().toISOString(), kind: "correction", parent: last.parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: ["corrected"] });
			const history = this.deps.learning?.() ?? ledger.history?.() ?? readPodaDelegations();
			// A turn where no agent worked, as far as the record says now, blames nobody: nothing is said.
			if (!history.some((record) => record.kind === "run" && record.parent === last.parent && outcomeOf(record) !== "not_started")) return;
			const run = correctedRun(history, last.parent);
			this.say("system", run ? `PODA anotó tu corrección: cuenta contra ${run.ranSlot ?? run.slot}.` : "PODA anotó tu corrección. En ese turno trabajaron varios agentes, así que no cuenta contra ninguno.");
		} catch {
			// A correction not learned is better than a message not sent.
		}
	}

	/** Last quota reading PODA already made for the orchestrator's account; never asks the network. */
	private quotaReading(group: string | null): PodaQuotaReading | null {
		if (!group) return null;
		// The one that closed the last turn is newer than that of the panel, and has all of that turn in it.
		const closing = this.closingReading?.group === group ? this.closingReading.reading : null;
		try {
			const known = this.deps.info.quotaReading?.(group) ?? null;
			return closing && (!known || Date.parse(closing.at) > Date.parse(known.at)) ? closing : known;
		} catch {
			return closing;
		}
	}

	/**
	 * Tells the user, once in the turn, that the quota of the orchestrator went down the ceiling they set. It stops nothing and no model
	 * hears of it. Only readings that were made anyway get here, so it is told when one of them shows it and not at the very moment.
	 */
	private checkTurnLimit(watch: TurnLimitWatch, reading: PodaQuotaReading | null, ended = false): void {
		if (watch.event || !reading || Date.parse(reading.at) < watch.startedAt) return;
		const short = shortWindowOfReading(reading);
		if (!short || reading.at === watch.base?.reading.at) return;
		const used = watch.base ? stepBetween(short.window, watch.base.reading, reading).amount : null;
		if (used === null) {
			watch.base = { reading, from: watch.base ? "renewed" : "first" };
			return;
		}
		const max = readQuotaLimits(limitsPathFor(this.deps.limits))[watch.account];
		if (max === undefined || used < max) return;
		const from = watch.base!.from;
		watch.event = { at: reading.at, group: watch.group, window: short.window, max, used, ...(from === "start" ? {} : { partial: from }) };
		const since = from === "start" ? "" : from === "first" ? " Contado desde la primera lectura del turno, no desde su inicio." : " Contado desde que esa ventana se renovó durante el turno.";
		const name = watch.group.startsWith("antigravity:") ? `antigravity (${watch.group.endsWith("gemini-models") ? "Gemini" : "Claude y GPT"})` : watch.group;
		this.say(
			"system",
			`Aviso de tu límite: ${name} bajó ${String(used).replace(".", ",")} puntos de su ventana ${short.window} ${ended ? "en el turno que acaba de terminar" : "en este turno"} (tu máximo: ${max}). ${ended ? "No se detuvo nada." : "No detengo nada: el orquestador y los agentes en marcha siguen. En este turno `idu_do` no arranca más agentes con esa cuota, tampoco los que nombres, salvo con `/limite permitir <agente>`."} La cifra es de toda la cuenta, también de lo que uses fuera de PODA.${since}`,
		);
	}

	/** Agents that the user named and that their maximum held: told by the screen, so that no model is needed for it. */
	private tellRefusals(outbox: PodaTurnOutbox): void {
		for (const text of outbox.refusals()) {
			try {
				const { slot, account, window, used, max, alternatives, exhausted } = JSON.parse(text) as PodaLimitRefusal;
				const other = alternatives.length > 0 ? ` Con otra cuota: ${alternatives.join(" o ")}.` : " No hay un agente parecido con otra cuota.";
				const way = exhausted
					? ` Además, su cuota (${exhausted === "week" ? "semana" : exhausted}) está agotada: aunque lo permitieras, no podría trabajar.`
					: ` /limite permitir ${slot} lo deja arrancar una sola vez en este turno; tu máximo no cambia.`;
				this.say("system", `${slot} no arrancó: ${account} bajó ${String(used).replace(".", ",")} puntos de su ventana ${window} en este turno (tu máximo: ${max}). Nombrarlo no levanta el máximo.${other}${way}`);
			} catch {
				// Signed by `idu_do`: one that cannot be read says nothing.
			}
		}
	}

	/** `/limite permitir`: one run, of one agent, in the turn that goes on. */
	private allowOnce(ref: string): void {
		const slot = this.chat.agents.find((agent) => agent.slot.toLowerCase() === ref.replace(/^@/, "").toLowerCase())?.slot;
		if (!slot) return this.say("error", `No hay ningún agente ${ref}.`);
		if (!this.live || this.live.turnId === this.cancelledTurn) return this.say("system", `No hay un turno en marcha, así que no hace falta permiso: el máximo se cuenta de nuevo en cada turno. Nombra a ${slot} en tu mensaje.`);
		if (!this.live.outbox.allowOnce(slot)) return this.say("error", `No pude dejar el permiso para ${slot}. Tu máximo sigue igual.`);
		this.say("system", `Permitido: ${slot} puede arrancar una vez por encima del máximo en este turno. Si no se usa, caduca al terminar.`);
		// The orchestrator hears it as anything else that the user writes during the turn.
		this.sendMessage(null, `${slot} puede arrancar una vez aunque su cuota haya llegado al máximo: vuelve a pedirlo si todavía hace falta.`);
	}

	private freshQuotaAt(account: string | null, atMs: number): PodaQuotaReading | null {
		const reading = this.quotaReading(account);
		// One from before the last suggestion would charge it to the turn that starts now.
		if (reading && account === "claude" && Date.parse(reading.at) <= this.insightSpentAt) return null;
		return reading && freshQuotaReading(reading, atMs) ? reading : null;
	}

	/** What a model spent outside of the orchestrator and its agents. Nothing is learned from it. A failed write is only a record lost. */
	private recordAux(
		aux: "suggestion" | "specialist",
		parent: string | null,
		startedAt: number,
		ran: { readonly harness: string; readonly model: string; readonly ok: boolean; readonly account: TokenAccount | null; readonly source?: PodaSpendSource | null; readonly reply?: Awaited<PodaAgentCall["done"]>; readonly slot?: string; readonly fleet?: string; readonly requested?: { readonly slot: string; readonly harness: string; readonly model: string } },
	): void {
		try {
			const { reply } = ran;
			const source = ran.source ?? spendSource({ harness: ran.harness, model: ran.model });
			this.deps.delegations?.record({
				v: 1,
				at: new Date().toISOString(),
				kind: "aux",
				aux,
				parent,
				asked: "",
				slot: ran.slot ?? reply?.slot ?? null,
				words: [],
				needHash: "",
				files: 0,
				labels: [],
				harness: ran.harness,
				model: ran.model,
				...(ran.requested ? { requested: ran.requested, ...(ran.fleet ? { fleet: ran.fleet } : {}) } : {}),
				...(reply?.reportedModel ? { reportedModel: reply.reportedModel } : {}),
				ok: ran.ok,
				startedAt: new Date(startedAt).toISOString(),
				durationMs: Math.max(0, Date.now() - startedAt),
				...(ran.account ? { accounting: ran.account } : {}),
				...(source ? { source } : {}),
				...(reply ? { runId: reply.runId ?? null, ...(reply.ranSlot ? { ranSlot: reply.ranSlot } : {}), ...(reply.outcome ? { outcome: reply.outcome } : {}), ...(reply.unreported !== undefined ? { unreported: reply.unreported } : {}) } : {}),
			});
		} catch {
			// A record lost is better than an answer lost.
		}
	}

	/** Whether PODA may ask an account for its quota here: unit tests only do it with a reader of their own. */
	private get readsQuota(): boolean {
		return !process.env.NODE_TEST_CONTEXT || this.deps.limits?.readQuota !== undefined || this.deps.limits?.readProvider !== undefined;
	}

	/**
	 * What the orchestrator's account has left, over free HTTPS and without anybody waiting for it. Null for one that only
	 * answers through a model.
	 */
	private askQuota(source: PodaSpendSource | null): Promise<PodaAccountReading | null> | null {
		if (!this.deps.delegations || !source || !this.readsQuota || !freeToRead(source.group)) return null;
		return within(readSpendQuota(source.group, this.deps.limits), QUOTA_LIST_TIMEOUT_MS).then((read) => read ?? null, () => null);
	}

	/**
	 * Records the turn once its last quota reading is there, at once when there is nobody to ask. Closing PODA or sending another
	 * message writes it as it is. While the reading comes, all the rest is already written, in case PODA is cut. It ends when the whole
	 * record is written.
	 */
	private closeTurn(params: Omit<Parameters<PodaConversation["recordTurn"]>[0], "asked">): Promise<void> {
		return new Promise((written) => {
			const write = (asked: PodaAccountReading | null): void => {
				if (this.flushTurn !== flush) return;
				this.flushTurn = null;
				this.recordTurn({ ...params, asked });
				written();
			};
			const flush = (): void => write(null);
			this.flushTurn?.();
			this.flushTurn = flush;
			const asking = this.askQuota(params.source);
			if (!asking) return flush();
			this.recordTurn({ ...params, asked: null }, true);
			void asking.then(write);
		});
	}

	/** One `turn` record per finished orchestrator turn, whatever its end. A failed write never breaks the turn. */
	private recordTurn(params: {
		readonly parent: string;
		readonly task: string;
		readonly link: PodaDelegationRecord["link"];
		readonly source: PodaSpendSource | null;
		/** Asked as the turn started and as it ended, when there was no recent reading. */
		readonly askedBefore: () => PodaAccountReading | null;
		readonly asked: PodaAccountReading | null;
		readonly endedAt: number;
		readonly config: PodaChatState["orchestrator"];
		readonly reply: PodaOrchestratorReply;
		readonly session: PodaSessionTotal | null;
		readonly resumed: boolean;
		readonly before: PodaQuotaReading | null;
		readonly watch: TurnLimitWatch | null;
		readonly cancelled: boolean;
		readonly startedAt: number;
		readonly build: PodaTurnBuild;
		readonly messages: NonNullable<PodaTurnRecord["messages"]>;
	}, waiting = false): void {
		const ledger = this.deps.delegations;
		if (!ledger || (waiting && !ledger.draft)) return;
		try {
			const group = orchestratorGroup(params.config);
			const { endedAt } = params;
			const before = params.before ?? params.askedBefore()?.reading ?? null;
			// Only a reading from after the end closes the turn; the last one that PODA happened to have may leave out its final part.
			const asked = params.asked?.reading && Date.parse(params.asked.reading.at) >= endedAt ? params.asked.reading : null;
			const last = asked || waiting ? null : this.quotaReading(group);
			const lastAt = last ? Date.parse(last.at) : Number.NaN;
			const after = asked ?? (last && freshQuotaReading(last, Date.now()) && lastAt >= params.startedAt && (before === null || lastAt > Date.parse(before.at)) ? last : null);
			if (asked && group) this.closingReading = { group, reading: asked };
			if (params.watch && !waiting) this.checkTurnLimit(params.watch, after, true);
			const usage = params.reply.turnUsage ?? null;
			const quota = before || after ? { before, after } : null;
			const billing = params.asked?.billing ?? params.askedBefore()?.billing ?? null;
			const source = params.source && billing ? { ...params.source, billing } : params.source;
			const reportedMs = params.reply.durationMs;
			const wallMs = typeof reportedMs === "number" && Number.isFinite(reportedMs) && reportedMs > 0 ? reportedMs : Math.max(0, endedAt - params.startedAt);
			const turn: PodaTurnRecord = {
				...(waiting ? { unfinished: "reading" as const } : {}),
				cli: params.config.cli,
				model: params.config.model,
				effort: params.config.effort,
				ok: params.reply.ok === true,
				cancelled: params.cancelled,
				violation: params.reply.violation === true,
				resumed: usage?.resumed ?? params.resumed,
				wallMs,
				usage,
				quota,
				...(params.session ? { session: params.session } : {}),
				build: { ...params.build, ...(params.reply.cliVersion ? { cli: params.reply.cliVersion } : {}) },
				...(params.watch?.event ? { limit: params.watch.event } : {}),
				...(params.messages.delivered + params.messages.unconfirmed + params.messages.returned > 0 ? { messages: params.messages } : {}),
			};
			const entry = turnEntry(params, source, turn);
			if (waiting) ledger.draft!(entry);
			else ledger.record(entry);
		} catch {
			// A record lost is better than a turn lost.
		}
	}

	/** What a session had spent before this turn. The record knows it also after PODA restarts, or when another screen went on with it. */
	private totalBefore(session: string): PodaSessionTotal | null {
		const id = sessionKey(session);
		const seen = this.sessionTotal?.id === id ? this.sessionTotal : null;
		try {
			const history = this.deps.delegations?.history?.() ?? [];
			for (let index = history.length - 1; index >= 0; index--) {
				const { at, turn } = history[index]!;
				// An older one than this screen saw is of a turn whose record could not be written.
				if (turn?.session?.id === id) return seen && this.sessionTotalAt > Date.parse(at) ? seen : turn.session;
			}
		} catch {
			// Then only what this screen saw.
		}
		return seen;
	}

	/**
	 * Codex says in each answer the tokens of the whole conversation, and Claude its cost: what a turn spent is the difference with the
	 * answer before. Without that one, or when the two do not fit together, it stays unknown and nothing is made up.
	 */
	private ownFigures<Reply extends Pick<PodaOrchestratorReply, "sessionId" | "tokens" | "turnUsage">>(cli: string, reply: Reply, resumedFrom: string | null): Reply {
		const whole = reply.turnUsage;
		// A CLI that went on in another session may have started its counter again: nothing says that the one before is in it.
		const earlier = resumedFrom === null || (reply.sessionId && reply.sessionId !== resumedFrom) ? null : this.totalBefore(resumedFrom);
		const account = COUNTS_WHOLE_SESSION.has(cli) ? (whole?.account ?? null) : null;
		const session = reply.sessionId ?? resumedFrom;
		this.sessionTotalAt = Date.now();
		this.sessionTotal = !session
			? null
			: {
					id: sessionKey(session),
					// A turn that was cut and counted nothing leaves the total before it, so that the next one has what both spent. One that did
					// count something is already in the record: the next one would count it again, so it stays without a total to compare with.
					...(account ? { account } : whole?.session ? { spent: whole.session } : whole?.account ? {} : { ...(earlier?.account ? { account: earlier.account } : {}), ...(earlier?.spent ? { spent: earlier.spent } : {}) }),
				};
		if (!whole) return reply;
		const { session: _total, ...usage } = whole;
		if (resumedFrom === null) return { ...reply, turnUsage: usage };
		if (!account) return { ...reply, turnUsage: (earlier?.spent ? turnOfSession(cli, whole, earlier.spent) : null) ?? usage };
		const own = earlier?.account ? accountSince(account, earlier.account) : null;
		return { ...reply, tokens: own ? { input: accountInput(own), output: accountOutput(own) } : null, turnUsage: { ...usage, account: own, everyone: null, models: null } };
	}

	private askOrchestrator(text: string): void {
		const config = this.chat.orchestrator;
		const generation = this.generation;
		this.flushTurn?.();
		this.noteCorrection(text);
		const turnId = String(++this.turn);
		this.currentTurn = turnId;
		const parent = `poda-terminal:${this.terminalId}:${turnId}`;
		// The task goes on only when the words say it; otherwise this turn opens one of its own.
		const last = this.lastOrchestratorTurn?.epoch === this.conversationEpoch ? this.lastOrchestratorTurn : null;
		const said = needHash(text);
		const tied = last ? turnLink(text, said === last.said) : null;
		const link = last && tied ? { kind: tied, turn: last.parent } : undefined;
		const task = link ? last!.task : parent;
		this.lastOrchestratorTurn = { parent, epoch: this.conversationEpoch, task, said };
		const live: { readonly turnId: string; readonly outbox: PodaTurnOutbox; native?: boolean; call?: PodaOrchestratorCall; returned?: number } = { turnId, outbox: new PodaTurnOutbox() };
		this.live = live;
		// Anything the user said that asks for paid models only holds for what the orchestrator delegates afterwards.
		const startedAt = Date.now();
		const asked = this.orchestratorSession;
		const resumed = asked !== null;
		const repeated = last !== null && said === last.said;
		// Persist the user's brief / correction / goal change BEFORE calling the model so a crash never drops it.
		this.rememberProfile(config);
		let taskId = this.activeTaskId;
		/** The CLI does not have the task: it was moved, its last turn left no session, or it is a part of another one. */
		let needsContext = false;
		/** Event of this message in the log of its task. */
		let messageSeq: number | undefined;
		/** The CLI printed something: it was running with the message. */
		let heard = false;
		if (!this.logicalConversationId) this.logicalConversationId = `conv-${this.terminalId}-${Date.now().toString(36)}`;
		if (this.deps.tasks?.enabled) {
			try {
				const existingTask = taskId ? this.deps.tasks.getTask(taskId) : null;
				const hasActiveTask = Boolean(existingTask && (existingTask.state === "active" || existingTask.state === "interrupted" || existingTask.state === "suspended"));
				const turnKind = classifyTaskTurn(text, { hasActiveTask, repeated });
				needsContext = turnKind !== "new_task" && existingTask !== null && this.contextIsPending(existingTask.id);
				if (turnKind === "new_task") this.interruptTask(existingTask?.id ?? null, "suspended");
				// A task that could not be read is still the one in use: opening another would leave it behind.
				const unread = taskId && !existingTask ? this.deps.tasks.lastReadFailure() : null;
				if (unread && taskId) {
					needsContext = this.contextIsPending(taskId);
					this.say("system", `Aviso: ahora mismo no puedo leer el estado de la tarea (${unread}). Sigue siendo la misma, pero este mensaje no queda guardado en ella.`);
				} else if (turnKind === "subtask" && existingTask) {
					const started = this.deps.tasks.startTask({
						brief: text,
						...(this.logicalConversationId ? { conversationId: this.logicalConversationId } : {}),
						parentTaskId: existingTask.id,
						constraints: existingTask.constraints,
						orchestrator: { cli: config.cli, model: config.model, effort: config.effort },
						sessionRef: asked ? { cli: config.cli, id: asked } : null,
					});
					taskId = started.task?.id ?? null;
					messageSeq = 1;
					this.activeTaskId = taskId;
					if (!started.write.ok && started.write.error) this.say("system", `Aviso: no pude guardar la subtarea (${started.write.error}).`);
				} else if (turnKind === "new_task" || !existingTask) {
					const started = this.deps.tasks.startTask({
						brief: text,
						...(this.logicalConversationId ? { conversationId: this.logicalConversationId } : {}),
						orchestrator: { cli: config.cli, model: config.model, effort: config.effort },
						sessionRef: asked ? { cli: config.cli, id: asked } : null,
					});
					taskId = started.task?.id ?? null;
					messageSeq = 1;
					this.activeTaskId = taskId;
					if (!started.write.ok && started.write.error) this.say("system", `Aviso: no pude guardar el estado de la tarea (${started.write.error}).`);
				} else if (turnKind === "correction") {
					const w = this.deps.tasks.appendEvent(existingTask.id, "correction", { text });
					messageSeq = w.seq;
					if (!w.ok && w.error) this.say("system", this.taskWriteWarning(existingTask.id, "la corrección", w.error));
				} else if (turnKind === "goal_change") {
					const w = this.deps.tasks.appendEvent(existingTask.id, "goal_change", { goal: text });
					messageSeq = w.seq;
					if (!w.ok && w.error) this.say("system", this.taskWriteWarning(existingTask.id, "el cambio de objetivo", w.error));
				} else {
					const w = this.deps.tasks.appendEvent(existingTask.id, "instruction", { text });
					messageSeq = w.seq;
					if (!w.ok && w.error) this.say("system", this.taskWriteWarning(existingTask.id, "la instrucción", w.error));
				}
			} catch {
				// Persistence never blocks the message, but a CLI that does not have the task yet is not taken for one that does: it goes without writing.
				if (taskId && this.contextIsPending(taskId)) needsContext = true;
			}
		}
		this.noteSources(taskId, text);
		let packet: RecoveryPacket | null = null;
		if (needsContext && taskId) {
			try {
				packet = this.prepareTaskPacket(taskId, config, { native: asked, currentText: text, everything: this.choiceFor(taskId, text)?.everything === true });
			} catch {
				// Said below.
			}
			if (!packet) this.say("error", "No pude leer el estado guardado de la tarea: este mensaje sale sin su contexto ni sus restricciones.");
		}
		const sentText = packet ? this.withContext(packet, text) : text;
		const group = orchestratorGroup(config);
		const beforeQuota = this.freshQuotaAt(group, startedAt);
		const source = spendSource({ harness: config.cli, model: config.model });
		let askedBefore: PodaAccountReading | null = null;
		const account = accountOfOrchestrator(config.cli, config.model);
		const watch: TurnLimitWatch | null = account && group ? { account, group, startedAt, base: null, event: null } : null;
		this.limitWatch = watch;
		// Only for the quotas with a ceiling: `idu_do` counts from here what the turn took, and does not ask for them again.
		const starts: Record<string, PodaQuotaReading> = {};
		for (const name of Object.keys(readQuotaLimits(limitsPathFor(this.deps.limits))).flatMap(quotaGroupsOf)) {
			const reading = this.freshQuotaAt(name, startedAt);
			if (reading) starts[name] = reading;
		}
		const noteStart = (own: PodaQuotaReading | null): void => {
			if (own && watch && watch.base?.from !== "renewed") watch.base = { reading: own, from: "start" };
			if (own && account && group && readQuotaLimits(limitsPathFor(this.deps.limits))[account] !== undefined) starts[group] = own;
			if (Object.keys(starts).length > 0) live.outbox.note(JSON.stringify(starts));
		};
		const asking = beforeQuota ? null : this.askQuota(source);
		if (asking) void asking.then((read) => noteStart((askedBefore = read)?.reading ?? null));
		else noteStart(beforeQuota);
		this.orchestratorProgress = null;
		this.host.setChat({ pending: { slot: config.cli, startedAt, bytes: 0 }, progress: null });
		this.refreshProgress(startedAt);
		const request: Parameters<PodaOrchestratorPort["send"]>[0] = {
			config,
			text: sentText,
			sessionId: this.orchestratorSession,
			workingDir: this.deps.workingDir,
			cleanSpecialists: this.chat.clean,
			terminalId: this.terminalId,
			turnId,
			dataFloor: this.dataFloor,
			inbox: live.outbox.address,
			namedSlots: namedAgentSlots(text, this.chat.agents.map((agent) => agent.slot)),
			sources: userMessageSources(this.typedUserTexts),
			// Whoever goes on with a task without knowing what it forbids does not write in the project.
			manos: this.manosActive() && !(needsContext && !packet),
			// Nor does it send someone else to write: without a task to record it in, idu_do refuses an agent that writes.
			...(taskId && !(needsContext && !packet) ? { taskId } : {}),
			onLine: (line) => {
				heard = true;
				live.outbox.heard(line);
				this.reconcileOutboxReceipts(live.outbox, taskId, turnId);
				if (this.recentOutboxes.length > 0) {
					for (const old of this.recentOutboxes) {
						old.outbox.heard(line);
						this.reconcileOutboxReceipts(old.outbox, old.taskId, old.turnId);
					}
					this.recentOutboxes = this.recentOutboxes.filter((old) => old.outbox.unconfirmed.length > 0);
				}
			},
			onUnsent: (uuid) => live.outbox.markUnsent(uuid),
			onActivity: ({ text: activity }) => {
				if (generation !== this.generation) return;
				this.reconcileOutboxReceipts(live.outbox, taskId, turnId);
				if (this.chat.pending) this.orchestratorProgress = activity;
				const compactNotice = activity.startsWith("Contexto compactado por Claude Code");
				this.say(compactNotice ? "system" : "tool", activity, "PODA", undefined, turnId);
				this.refreshProgress();
			},
		};
		let call: PodaOrchestratorCall;
		try {
			call = this.deps.orchestrator.send(request);
		} catch (err) {
			// It ends as any turn that failed: with the turn open nothing else could be sent.
			call = { cancel: () => undefined, done: Promise.reject(err) };
		}
		if (call.native === true) {
			live.native = true;
			live.outbox.useNative();
			live.call = call;
		}
		// `idu_do` has just been opened with the code that is on disk now.
		const build: PodaTurnBuild = { ...podaScreenBuild(), tool: this.deps.delegations ? podaCodeHash() : null, live: call.native === true ? "native" : "result", manos: this.manosActive(), clean: this.chat.clean !== false };
		// If PODA is cut before the end, this is what stays: that the turn was, whose, and what was left then.
		try {
			this.deps.delegations?.draft?.(turnEntry({ parent, task, link }, source, { unfinished: "working", cli: config.cli, model: config.model, effort: config.effort, ok: false, cancelled: false, violation: false, resumed, wallMs: 0, usage: null, quota: beforeQuota ? { before: beforeQuota, after: null } : null, build }));
		} catch {
			// It is written as it ends.
		}
		this.call = call;
		this.callDone = call.done;
		void call.done
			.catch((err) => ({ ok: false, text: message(err), slot: config.cli, harness: config.cli, model: config.model, sessionId: null, durationMs: 0, tokens: null, notes: [] as string[], contextTokens: null, contextLimit: null, modelId: null, cacheTokens: null as number | null, costUsd: null as number | null }))
			.then((whole) => {
				this.call = null;
				const reply = this.ownFigures(config.cli, whole, asked);
				const violated = "violation" in reply && reply.violation === true;
				// Reconcile any receipt emitted right before turn close, then withdraw what nobody took.
				this.reconcileOutboxReceipts(live.outbox, taskId, turnId);
				this.tellRefusals(live.outbox);
				const undelivered = live.outbox.withdraw();
				this.live = null;
				if (this.limitWatch === watch) this.limitWatch = null;
				if (live.outbox.unconfirmed.length > 0) {
					this.recentOutboxes = [...this.recentOutboxes.filter((old) => old.turnId !== turnId && old.outbox.unconfirmed.length > 0), { turnId, taskId, outbox: live.outbox }].slice(-5);
				}
				const messages = { delivered: live.outbox.delivered.length, unconfirmed: live.outbox.unconfirmed.length, returned: undelivered.length + (live.returned ?? 0) };
				const recorded = this.closeTurn({ parent, task, link, source, config, reply, session: this.sessionTotal, resumed, before: beforeQuota, watch, askedBefore: () => askedBefore, cancelled: this.cancelledTurn === turnId, startedAt, endedAt: Date.now(), build, messages });
				if (call.native === true && claudeNativeFallbackActive()) this.say("system", "El canal directo de mensajes con Claude falló en este turno. Hasta que reinicies PODA uso el de antes: lo que escribas a mitad de turno llegará con el siguiente resultado.");
				this.markHeld(live.outbox.delivered, "delivered");
				for (const item of live.outbox.delivered) this.persistLiveMsg(taskId, live.outbox, item, "cli_received", turnId);
				// Claude Code gives the cost of the whole session when it resumes one: added at every turn, it would count the past again.
				const usage = "turnUsage" in reply ? (reply.turnUsage ?? null) : null;
				const turnCost = usage
					? turnCostOf({ cli: config.cli, model: config.model, resumed, usage }, source, sharedPriceBook()).usd
					: (reply.costUsd ?? estimateTurnCostUsd(config.model, reply.tokens, reply.cacheTokens));
				const nextCost = turnCost && turnCost > 0 ? this.chat.cost + turnCost : this.chat.cost;
				if (taskId && this.deps.tasks?.enabled) {
					try {
						const wasCancelled = this.cancelledTurn === turnId;
						const billedUsd = source?.billing === "api" && turnCost !== null && turnCost > 0 ? turnCost : null;
						const apiEquivUsd = source?.billing !== "api" && turnCost !== null && turnCost > 0 ? turnCost : null;
						if (reply.tokens || reply.cacheTokens !== undefined || turnCost !== null) {
							this.deps.tasks.appendEvent(taskId, "spend", {
								input: reply.tokens?.input ?? null,
								output: reply.tokens?.output ?? null,
								cacheRead: reply.cacheTokens ?? null,
								apiEquivUsd,
								billedUsd,
							});
						}
						const sessionRef = reply.ok && reply.sessionId && !violated ? { cli: config.cli, id: reply.sessionId } : undefined;
						if (packet && sessionRef) {
							// Only now is there evidence that a CLI has the context, in a session that goes on.
							if (this.pendingRecoveryTaskId === taskId) this.pendingRecoveryTaskId = null;
							if (this.contextChoice?.taskId === taskId) this.contextChoice = null;
							const { omitted, partial } = packet.completeness;
							// `left`: what this session does not have, for the next time that it is gone on with.
							if (!this.taskClosed(taskId)) this.deps.tasks.appendEvent(taskId, "recovered", { mode: packet.mode, cli: config.cli, model: config.model, sentChars: packet.sentChars, estimatedTokens: packet.estimatedTokens, left: [...omitted, ...partial.map(({ seq }) => seq)] });
						} else if (packet?.mode === "native" && !reply.ok && !wasCancelled && generation === this.generation) {
							// The session it was resumed from did not answer: the next attempt goes without it, with the whole context.
							this.orchestratorSession = null;
						}
						const delivery: TurnDelivery = reply.ok ? "answered" : "unsent" in reply && reply.unsent ? "undelivered" : heard ? "received" : "uncertain";
						const turn = messageSeq === undefined ? {} : { turn: { message: messageSeq, delivery, ...(wasCancelled ? { stopped: true } : {}), ...("modelId" in reply && reply.modelId && reply.modelId !== config.model ? { model: reply.modelId } : {}) } };
						// Its message has no answer: the next one tells it again, also in a session that goes on.
						if (!reply.ok && generation === this.generation && this.activeTaskId === taskId) this.pendingRecoveryTaskId = taskId;
						// At the end of every turn, also of one that failed or was stopped: what it changed is not taken later for the work of others.
						const fingerprint = (): TaskFingerprint => buildTaskFingerprint({
							workingDir: this.deps.workingDir,
							files: this.deps.tasks?.getTask(taskId)?.files ?? [],
							orchestrator: { cli: config.cli, model: config.model, effort: config.effort },
							tools: ["idu_do"],
							agents: this.chat.agents.map((a) => a.slot),
						});
						if (this.taskClosed(taskId)) {
							// Closed while the turn went on: its end does not open it again.
						} else if (wasCancelled) {
							this.deps.tasks.appendEvent(taskId,"error",{cause:"cancelled",confidence:"confirmed",cli:config.cli,note:"cancelled"});
							this.deps.tasks.appendEvent(taskId, "state", { state: "interrupted", ...turn, fingerprint: fingerprint() });
						} else if (!reply.ok) {
							const issue = ("interruption" in reply && reply.interruption) || interruptCause(reply.text,null);
							this.deps.tasks.appendEvent(taskId,"error",{...issue,cli:config.cli,note:"isolation" in issue ? isolationNote(config.cli, issue.isolation) : config.cli+" "+issue.cause+" ("+issue.confidence+", exit "+(issue.exit ?? "?")+")"});
							this.deps.tasks.appendEvent(taskId, "state", {
								state: "interrupted",
								...turn,
								orchestrator: { cli: config.cli, model: config.model, effort: config.effort },
								...(sessionRef ? { sessionRef } : {}),
								fingerprint: fingerprint(),
							});
						} else {
							if (reply.text.trim()) {
								// Whole only in the log: without it, "vamos con la B" says nothing to whoever goes on.
								this.deps.tasks.appendEvent(taskId, "declared", {
									text: reply.text.replace(/\s+/g, " ").trim().slice(0, 180),
									reply: reply.text.slice(0, MAX_KEPT_REPLY_CHARS),
									...(reply.text.length > MAX_KEPT_REPLY_CHARS ? { replyCut: true } : {}),
									by: `${config.cli}/${config.model}`,
								});
							}
							this.deps.tasks.appendEvent(taskId, "state", {
								...turn,
								state: this.activeTaskId === taskId ? "active" : "suspended",
								orchestrator: { cli: config.cli, model: config.model, effort: config.effort },
								...(sessionRef ? { sessionRef } : {}),
								fingerprint: fingerprint(),
							});
						}
					} catch {
						// Persistence never breaks the answer.
					}
				}
				if (reply.ok && reply.sessionId && generation === this.generation) {
					this.orchestratorSession = reply.sessionId;
					// Every CLI is remembered, so that idu_do can tell what was done whichever one did it. /resumen of Claude still
					// lists Claude's own sessions, which hold more.
					try {
						this.deps.memory?.record(config.cli, reply.sessionId, [text, ...live.outbox.delivered.map((held) => held.text)].join("\n\n"), reply.text, reply.contextTokens, {
							cacheTokens: reply.cacheTokens ?? null,
							costUsd: nextCost,
							contextLimit: reply.contextLimit ?? null,
							modelId: reply.modelId ?? null,
							conversationId: this.logicalConversationId,
						});
					} catch {
						// /resumen only misses this exchange.
					}
				}
				// A session that did something a clean one does not is not resumed: the next message opens a new one.
				if (violated && generation === this.generation) this.orchestratorSession = null;
				if (generation === this.generation) {
					const contextUpdate: { context?: number; cacheTokens?: number | null; contextLimit?: number | null; contextModel?: string | null } = {};
					if (reply.contextTokens !== null) contextUpdate.context = reply.contextTokens;
					if (reply.cacheTokens !== undefined) contextUpdate.cacheTokens = reply.cacheTokens;
					if (reply.contextLimit !== undefined) contextUpdate.contextLimit = reply.contextLimit;
					if (reply.modelId !== undefined) contextUpdate.contextModel = reply.modelId;
					if (violated) {
						contextUpdate.contextLimit = null;
						contextUpdate.contextModel = null;
					}
					if (Object.keys(contextUpdate).length > 0) this.host.setChat(contextUpdate);
				}
				if (turnCost && turnCost > 0) this.host.setChat({ cost: nextCost });
				const tokens = reply.tokens ? ` · ${reply.tokens.input ?? "?"} de entrada, ${reply.tokens.output ?? "?"} de salida` : "";
				if (!reply.ok && reply.text.startsWith("No pude confirmar")) this.unconfirmedStops.push(reply.text);
				// Whatever this turn started ends with it, also when `idu_do` could not stop it. Its results are all delivered or unwanted by now.
				this.chainStop(turnId, this.cancelledTurn === turnId ? 0 : TURN_END_GRACE_MS);
				let agents = "";
				try {
					// What the agents of this turn spent is part of what the answer cost: the orchestrator's own figures are the small part.
					const runs = this.deps.info.runs(this.terminalId).filter((run) => run.turnId === turnId);
					const used = agentTokens(runs);
					if (runs.length) agents = ` · sus agentes (${runs.length}): ${used ?? "sin cifras"}`;
				} catch {
					// Without the records the footer only has the orchestrator.
				}
				this.finish(config.cli, reply.ok, reply.text, reply.notes, `${config.cli} · ${config.model} · ${Math.max(1, Math.round(reply.durationMs / 1000))} s${tokens}${agents}`, generation, turnId);
				this.tellUnconfirmed(live.outbox.unconfirmed);
				// Nor to a CLI that PODA has just stopped: the user decides whether it goes on, and with what.
				if (this.cancelledTurn === turnId || violated) this.giveBack(undelivered);
				else if (undelivered.length > 0 && !this.pendingDeferredTransfer) this.sendHeld(undelivered);
				else if (undelivered.length > 0 && this.pendingDeferredTransfer) this.giveBack(undelivered);
				this.takeDeferredTransfer();
				// After the last reading of the turn, so that what it spends is not in it.
				const before = this.insightAsked;
				if (reply.ok) void recorded.then(() => {
					// Meanwhile the user wrote, turned them off, began another conversation or closed PODA.
					if (before === this.insightAsked && generation === this.generation && !this.chat.pending) this.requestInsight(generation, parent);
				}).catch(() => undefined);
			});
	}

	/** The transfer that was asked for during a turn, once that turn ended, whoever had it. */
	private takeDeferredTransfer(): void {
		const deferred = this.pendingDeferredTransfer;
		if (!deferred) return;
		this.pendingDeferredTransfer = null;
		if (this.activeTaskId === deferred.taskId && !this.taskClosed(deferred.taskId)) this.transferOrchestrator(deferred.target, deferred.reason);
		else this.say("system", `No paso a ${deferred.target.cli} · ${deferred.target.model}: la tarea de esa transferencia ya está cerrada.`);
	}

	private askSpecialist(slot: string, text: string): void {
		const startedAt = Date.now();
		const generation = this.generation;
		const tasks = this.deps.tasks;
		const agent = this.chat.agents.find((candidate) => candidate.slot === slot);
		// Not only what the screen shows: this message may go to another fleet, where the same agent writes.
		const effective = (() => {
			try {
				return this.deps.agents.resolveProfile?.({ slot, task: text, files: [], workingDir: this.deps.workingDir, dataFloor: this.dataFloor }) ?? null;
			} catch {
				return null;
			}
		})();
		// The port was asked and did not say: it may write, and is recorded as one that does.
		const unsure = this.deps.agents.resolveProfile !== undefined && (effective === null || !("canWrite" in effective));
		const writes = agent?.canWrite === true || unsure || (effective !== null && "canWrite" in effective && effective.canWrite === true);
		const resolved = effective && !("error" in effective) ? effective : null;
		const effectiveSlot = resolved && typeof resolved.slot === "string" && resolved.slot ? resolved.slot : slot;
		const effectiveHarness = resolved && typeof resolved.harness === "string" && resolved.harness ? resolved.harness : agent?.harness ?? "";
		const effectiveModel = resolved && typeof resolved.model === "string" && resolved.model ? resolved.model : agent?.model ?? "";
		const effectiveFleet = resolved && typeof resolved.fleet === "string" ? resolved.fleet : undefined;
		const effectiveReason = resolved && typeof resolved.reason === "string" ? resolved.reason : undefined;
		const harnessChanged = agent !== undefined && effectiveHarness !== "" && canonicalHarnessName(agent.harness.trim().toLowerCase()) !== canonicalHarnessName(effectiveHarness.trim().toLowerCase());
		const modelChanged = agent !== undefined && effectiveModel !== "" && effectiveModel.trim() !== agent.model.trim();
		const profileDiffers = resolved !== null && (harnessChanged || modelChanged);
		const requested = profileDiffers && agent ? { slot: agent.slot, harness: agent.harness, model: agent.model } : undefined;
		let opened: { readonly taskId: string; readonly op: Record<string, unknown>; readonly logged: boolean } | null = null;
		// A writing agent must be recorded before it starts, like Manos: memory on and no active task means it cannot start safely.
		if (writes && tasks?.enabled) {
			const taskId = this.activeTaskId;
			const task = taskId ? tasks.getTask(taskId) : null;
			const active = task !== null && (task.state === "active" || task.state === "interrupted" || task.state === "suspended");
			if (!taskId || !active) {
				this.say("system", `No inicié a ${slot}: no hay una tarea activa donde registrar que va a escribir. Escríbele primero al orquestador para abrir la tarea; un agente que escribe no arranca sin quedar anotado.`);
				return;
			}
			const nowIso = new Date().toISOString();
			const op: Record<string, unknown> = {
				id: randomUUID(),
				label: `${slot}: ${text.replace(/\s+/g, " ").slice(0, 80)}`,
				kind: "agent",
				safety: classifyOperationSafety({ kind: "agent", writes: true }),
				state: "started",
				slot: effectiveSlot,
				harness: effectiveHarness || (agent?.harness ?? ""),
				model: effectiveModel || (agent?.model ?? ""),
				writes: true,
				startedAt: nowIso,
				updatedAt: nowIso,
			};
			let written: { readonly ok: boolean; readonly logged?: boolean; readonly skipped?: boolean; readonly error?: string } | null = null;
			try {
				written = tasks.appendEvent(taskId, "op_update", { op });
			} catch (err) {
				written = { ok: false, error: message(err) };
			}
			const ok = written?.ok === true;
			const skipped = written?.skipped === true;
			const logged = written?.logged === true || (ok && !skipped);
			if (!logged) {
				this.say("error", `No inicié a ${slot}: no pude registrar que va a escribir (${written?.error ?? "el registro no aceptó el evento"}). No se ejecutó nada.`);
				return;
			}
			opened = { taskId, op, logged };
		}
		const closeOp = (reply: PodaAgentReply | null, note?: string): void => {
			const current = opened;
			if (!current || !tasks) return;
			opened = null;
			const state: OperationState =
				reply === null ? "failed"
				// It may still start, or be writing: neither done nor rejected.
				: reply.stop === "unconfirmed" || (!reply.ok && reply.text.startsWith("No pude confirmar")) ? "unknown"
				: reply.stoppedBy === "user" || reply.stop === "stopped" || reply.outcome === "stopped" ? "cancelled"
				: reply.ok ? "completed"
				: reply.outcome === "failed" || reply.outcome === "not_started" ? "failed"
				: "unknown";
			const closedOp: Record<string, unknown> = {
				...current.op,
				state,
				...(reply?.runId ? { runId: reply.runId } : {}),
				updatedAt: new Date().toISOString(),
				...(state === "failed" && (reply === null || (reply.outcome === "not_started" && !reply.runId)) ? { outcome: "rejected" as const } : {}),
				...(note ? { note } : {}),
			};
			try {
				const closed = tasks.appendEvent(current.taskId, "op_update", { op: closedOp });
				if (current.logged && !closed.skipped && !closed.logged) {
					this.say("system", `No pude guardar el cierre de la ejecución de ${slot}: queda incierta en la tarea y no se repetirá sola.`);
				}
			} catch (err) {
				this.say("system", `No pude guardar el cierre de la ejecución de ${slot} (${message(err)}): queda incierta en la tarea y no se repetirá sola.`);
			}
		};
		// What the user says next is about this agent, which PODA does not record: a correction then blames nobody.
		this.lastOrchestratorTurn = null;
		this.currentTurn = String(++this.turn);
		const parent = `poda-terminal:${this.terminalId}:${this.currentTurn}`;
		this.orchestratorProgress = null;
		if (profileDiffers && agent) {
			this.say(
				"system",
				`@${slot}: pediste ${agent.harness} · ${agent.model}, pero con este mensaje correría ${effectiveHarness} · ${effectiveModel}${effectiveFleet ? ` en la flota "${effectiveFleet}"` : ""}${effectiveReason ? ` (${effectiveReason})` : ""}.`,
			);
		}
		this.host.setChat({ pending: { slot, startedAt, bytes: 0 }, progress: null });
		this.refreshProgress(startedAt);
		const specialistEpoch = this.specialistEpoch;
		let call: PodaAgentCall;
		try {
			call = this.deps.agents.send({
				slot: effectiveSlot,
				text,
				parent,
				sessionId: this.sessions.get(slot) ?? null,
				clean: this.chat.clean,
				workingDir: this.deps.workingDir,
				dataFloor: this.dataFloor,
				onProgress: ({ bytes }) => {
					const { pending } = this.chat;
					if (pending) this.host.setChat({ pending: { ...pending, bytes } });
				},
			});
		} catch (err) {
			const why = message(err);
			closeOp(null, why.slice(0, 200));
			this.finish(slot, false, why, [], "", generation, this.currentTurn);
			return;
		}
		this.call = call;
		this.callDone = call.done;
		void call.done
			.catch((err): Awaited<typeof call.done> => ({ ok: false, text: message(err), slot, harness: "", model: "", sessionId: null, durationMs: Date.now() - startedAt, tokens: null, notes: [] }))
			.then((reply) => {
				this.call = null;
				closeOp(reply, !reply.ok ? reply.text.slice(0, 200) : undefined);
				if (reply.ok && reply.sessionId && generation === this.generation && specialistEpoch === this.specialistEpoch) this.sessions.set(slot, reply.sessionId);
				// One that idu-pi could not start spent nothing.
				if (reply.ok || reply.runId) this.recordAux("specialist", parent, startedAt, { harness: effectiveHarness || reply.harness, model: effectiveModel || reply.model, ok: reply.ok, account: reply.account ?? null, // Its own model comes without who serves it: the profile says it, unless another CLI ran.
					source: spendSource({ harness: reply.harness || effectiveHarness, model: reply.harness && effectiveHarness && canonicalHarnessName(reply.harness.toLowerCase()) !== canonicalHarnessName(effectiveHarness.toLowerCase()) ? reply.model : effectiveModel || reply.model }), reply, slot: effectiveSlot, ...(effectiveFleet ? { fleet: effectiveFleet } : {}), ...(requested ? { requested } : {}) });
				const tokens = reply.tokens ? ` · ${reply.tokens.input ?? "?"} de entrada, ${reply.tokens.output ?? "?"} de salida` : "";
				if (!reply.ok && reply.text.startsWith("No pude confirmar")) this.unconfirmedStops.push(reply.text);
				this.finish(slot, reply.ok, reply.text, reply.notes, `${[reply.harness, reply.model].filter(Boolean).join(" · ")} · ${Math.max(1, Math.round(reply.durationMs / 1000))} s${tokens}`, generation, this.currentTurn);
				if (generation === this.generation) this.takeDeferredTransfer();
			});
	}
}
