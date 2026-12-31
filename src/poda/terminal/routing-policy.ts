/**
 * PODA terminal — minimal local, deterministic routing and quota policy contracts.
 *
 * Designed to extend IDU-PI's existing account keys (`resolveAccountKey`), slot rerouting,
 * and quota readers without creating a second routing runtime or issuing LLM calls.
 * NOTE: Real automatic orchestrator switching is intentionally NOT wired/active yet;
 * this module provides the pure compatibility evaluators tested with fake providers.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { getIduHome } from "../../config-defaults.js";
import { renameOver } from "../../json-file.js";
import { resolveAccountKey } from "../../remediations.js";
import { classifyStructuredEnvelopeError, saysShortWindow } from "../../summary.js";
import type { PodaOrchestratorConfig } from "./orchestrator.js";
import type { ReconcileResult, RecoveryPacket } from "./task-recovery.js";

export type RoutingMode = "manual" | "assisted" | "automatic";

export type OrchestratorFailureKind =
	| "quota_exhausted"
	| "rate_limited"
	| "network_transient"
	| "auth_error"
	| "permission_denied"
	| "tool_error"
	| "user_cancelled"
	| "context_exhausted"
	| "incompatible_request"
	| "provider_restriction"
	| "isolation"
	| "unknown";

export interface FailureClassification {
	readonly kind: OrchestratorFailureKind;
	/** Only true quota exhaustion qualifies for automatic switching; never security/auth/user stops. */
	readonly eligibleForAutoSwitch: boolean;
	readonly reason: string;
}

export interface AuthorizedOrchestratorProfile {
	readonly id: string;
	readonly config: PodaOrchestratorConfig;
	/** Explicit shared quota group; computed via `resolveAccountKey` when omitted. */
	readonly accountKey?: string;
	/** Only user-authorized profiles may be picked automatically (never merely detected ones). */
	readonly authorized: boolean;
	readonly free?: boolean;
	readonly budgetRemainingUsd?: number | null;
	readonly maxBudgetUsd?: number | null;
	readonly allowedTools?: readonly string[];
}

export interface QuotaPolicyConfig {
	readonly silentAbovePct: number;
	readonly warnAtOrBelowPct: number;
	readonly prioritizeAtOrBelowPct: number;
	readonly staleAfterMs: number;
}

export const DEFAULT_QUOTA_POLICY: QuotaPolicyConfig = Object.freeze({
	silentAbovePct: 20,
	warnAtOrBelowPct: 20,
	prioritizeAtOrBelowPct: 10,
	staleAfterMs: 5 * 60_000,
});

export interface QuotaAgentState {
	readonly slot: string;
	readonly harness: string;
	readonly model: string;
	readonly provider?: string;
	readonly canWrite: boolean;
	readonly accountKey?: string;
	/** Percentage left by window (e.g. `5h`, `week`, `month`). Null means unknown, never 0. */
	readonly windows?: Readonly<Record<string, number | null>>;
	readonly balanceRemaining?: number | null;
	readonly balanceUnit?: "usd" | "credits";
	readonly resetsAt?: Readonly<Record<string, string | null>>;
	readonly capturedAt?: string | null;
	readonly busy?: boolean;
	readonly allowed?: boolean;
}

export interface QuotaAdvisory {
	readonly level: "silent" | "warn" | "prioritize" | "exhausted" | "unknown";
	readonly notify: boolean;
	/** Warnings NEVER stop an agent that is still working properly. */
	readonly stopActiveAgent: false;
	readonly group: string;
	readonly window: string | null;
	readonly remainingPercent: number | null;
	readonly stale: boolean;
	readonly alternativeSlot: string | null;
	readonly message: string | null;
	readonly episodeKey: string;
}

export interface OrchestratorSwitchPlan {
	readonly action: "none" | "propose" | "switch" | "suspend";
	readonly reason: string;
	readonly failure: FailureClassification;
	readonly fromProfileId: string;
	readonly toProfile: AuthorizedOrchestratorProfile | null;
	readonly message: string;
	readonly preservedRunIds: readonly string[];
	readonly uncertainOpIds: readonly string[];
	readonly missingConstraints: readonly string[];
	readonly persistenceError?: string;
	readonly visitedProfileIds: readonly string[];
}

export interface RecoveryJudgeCheck {
	readonly name: string;
	readonly ok: boolean;
	readonly detail: string;
}

export interface RecoveryJudgeReport {
	readonly pass: boolean;
	readonly score: number;
	readonly checks: readonly RecoveryJudgeCheck[];
	readonly failures: readonly string[];
	readonly compactEstTokens: number;
	readonly fullEstTokens: number;
	readonly tokenRatio: number;
}

const groupOf = (item: { readonly harness: string; readonly model: string; readonly provider?: string; readonly accountKey?: string }): string =>
	item.accountKey?.trim() || resolveAccountKey({ harness: item.harness, model: item.model, ...(item.provider ? { provider: item.provider } : {}) });

/**
 * Distinguishes true quota exhaustion from transient network, auth, permission, tool,
 * cancellation, context-length, incompatible-request, and provider-restriction errors.
 */
export function classifyOrchestratorFailure(input: {
	readonly message?: string;
	readonly errorClass?: string;
	readonly cancelledByUser?: boolean;
	readonly httpStatus?: number;
	readonly isToolError?: boolean;
}): FailureClassification {
	if (input.cancelledByUser === true) {
		return { kind: "user_cancelled", eligibleForAutoSwitch: false, reason: "cancelled by user" };
	}
	if (input.isToolError === true) {
		return { kind: "tool_error", eligibleForAutoSwitch: false, reason: "tool execution failed" };
	}
	const msg = (input.message ?? "").toLowerCase();
	const cls = (input.errorClass ?? "").toUpperCase();
	// Before anything that its text may say: PODA stopped it, and what it did is not known.
	if (cls === "ISOLATION") {
		return { kind: "isolation", eligibleForAutoSwitch: false, reason: "PODA stopped the session (never reroute around isolation)" };
	}
	if (cls === "QUOTA_EXHAUSTED") {
		return { kind: "quota_exhausted", eligibleForAutoSwitch: true, reason: "structured QUOTA_EXHAUSTED" };
	}
	// Its class was already decided: a generic 429 says less.
	const full = { kind: "context_exhausted", eligibleForAutoSwitch: false, reason: "context window exhausted (compact/recover instead of blind reroute)" } as const;
	if (cls === "CONTEXT_LENGTH_EXCEEDED") return full;
	// Naming the plan or a limit does not say that it ran out: only what the classifier takes for exhausted may propose another account.
	const answered = input.httpStatus === 429 ? classifyStructuredEnvelopeError({ status: 429, message: msg }).errorClass : null;
	if (cls === "RATE_LIMITED" || answered === "RATE_LIMITED" || (cls === "" && saysShortWindow(msg) && /\b(?:quota|rate limit|too many requests)\b/i.test(msg))) {
		return { kind: "rate_limited", eligibleForAutoSwitch: false, reason: "transient rate limit (wait and retry; the account is not exhausted)" };
	}
	if (cls === "AUTH_EXPIRED" || input.httpStatus === 401 || /\b(?:unauthorized|invalid[_ ]api[_ ]key|token expired|authentication failed|auth[_ ]expired|re-?login)\b/i.test(msg)) {
		return { kind: "auth_error", eligibleForAutoSwitch: false, reason: "authentication failure (do not reroute around credentials)" };
	}
	if (/\b(?:policy violation|content policy|safety filter|region not supported|terms of service|blocked by provider|restricted in your country|provider restriction)\b/i.test(msg)) {
		return { kind: "provider_restriction", eligibleForAutoSwitch: false, reason: "provider policy/restriction (never reroute to bypass)" };
	}
	if (input.httpStatus === 403 && !/\b(?:quota|credit|billing|limit)\b/i.test(msg)) {
		return { kind: "permission_denied", eligibleForAutoSwitch: false, reason: "permission denied" };
	}
	if (/\b(?:permission denied|access denied|eacces|not allowed by hook|denied by pre-tool)\b/i.test(msg)) {
		return { kind: "permission_denied", eligibleForAutoSwitch: false, reason: "permission denied" };
	}
	if (answered === "CONTEXT_LENGTH_EXCEEDED" || /\b(?:context length|context window|maximum context|prompt is too long|too many tokens|exceeds context|context_exhausted)\b/i.test(msg)) {
		return full;
	}
	if (cls === "MODEL_NOT_IN_PLAN" || /\b(?:unsupported model|unknown model|no such model|incompatible request|invalid schema|bad request|malformed request)\b/i.test(msg)) {
		return { kind: "incompatible_request", eligibleForAutoSwitch: false, reason: "incompatible request or model configuration" };
	}
	if (
		input.httpStatus === 402 ||
		/\b(?:quota exceeded|quota exhausted|out of quota|insufficient[_ ]quota|insufficient credit|credit balance|monthly limit|weekly limit|5h limit|5-hour limit|usage limit reached|billing hard limit|cuota agotada|sin cuota|sin saldo)\b/i.test(msg) ||
		answered === "QUOTA_EXHAUSTED"
	) {
		return { kind: "quota_exhausted", eligibleForAutoSwitch: true, reason: "provider reported quota/credit exhaustion" };
	}
	if (
		input.httpStatus === 502 ||
		input.httpStatus === 503 ||
		input.httpStatus === 504 ||
		cls === "PROVIDER_UNAVAILABLE" ||
		/\b(?:econnreset|etimedout|enotfound|econnrefused|socket hang up|network error|connection reset|temporarily unavailable|overloaded|fetch failed|bad gateway)\b/i.test(msg)
	) {
		return { kind: "network_transient", eligibleForAutoSwitch: false, reason: "transient network or provider availability error" };
	}
	return { kind: "unknown", eligibleForAutoSwitch: false, reason: "unclassified error" };
}

function worstWindow(agent: QuotaAgentState, nowMs: number, staleAfterMs: number): {
	readonly window: string | null;
	readonly pct: number | null;
	readonly stale: boolean;
	readonly exhausted: boolean;
} {
	const capturedMs = agent.capturedAt ? Date.parse(agent.capturedAt) : NaN;
	const stale = !Number.isFinite(capturedMs) || nowMs - capturedMs > staleAfterMs;
	const entries = Object.entries(agent.windows ?? {});
	let worst: { window: string; pct: number } | null = null;
	let sawUnknown = false;
	for (const [window, value] of entries) {
		if (typeof value !== "number" || !Number.isFinite(value)) {
			sawUnknown = true;
			continue;
		}
		const resetIso = agent.resetsAt?.[window];
		const resetMs = resetIso ? Date.parse(resetIso) : NaN;
		// Past a known reset timestamp, an old reading no longer holds as exhausted or low.
		if (Number.isFinite(resetMs) && resetMs <= nowMs) {
			sawUnknown = true;
			continue;
		}
		// What is left only goes down until the reset, so before it an old reading still holds. Without a date nobody knows.
		if (stale && !Number.isFinite(resetMs)) {
			sawUnknown = true;
			continue;
		}
		if (!worst || value < worst.pct) worst = { window, pct: value };
	}
	// An old balance proves nothing either: the user may have added money.
	if (!stale && typeof agent.balanceRemaining === "number" && Number.isFinite(agent.balanceRemaining) && agent.balanceRemaining <= 0) {
		return { window: "balance", pct: 0, stale, exhausted: true };
	}
	if (worst) return { window: worst.window, pct: worst.pct, stale, exhausted: worst.pct <= 0 };
	return { window: sawUnknown ? "unknown" : null, pct: null, stale, exhausted: false };
}

/**
 * Evaluates local quota visibility without dumping every account into the orchestrator context:
 * >20% silent, <=20% brief recommendation, <=10% prioritize alternative, <=0% replace, unknown kept uncertain.
 * Never recommends an alternative sharing the same exhausted quota group.
 */
export function evaluateQuotaAdvisory(params: {
	readonly agent: QuotaAgentState;
	readonly candidates: readonly QuotaAgentState[];
	readonly episodeId: string;
	readonly notifiedEpisodes?: Set<string>;
	readonly config?: Partial<QuotaPolicyConfig>;
	readonly nowMs?: number;
}): QuotaAdvisory {
	const cfg: QuotaPolicyConfig = { ...DEFAULT_QUOTA_POLICY, ...params.config };
	const nowMs = params.nowMs ?? Date.now();
	const group = groupOf(params.agent);
	const status = worstWindow(params.agent, nowMs, cfg.staleAfterMs);

	let level: QuotaAdvisory["level"];
	if (status.exhausted) level = "exhausted";
	else if (status.pct === null) level = "unknown";
	else if (status.pct <= cfg.prioritizeAtOrBelowPct) level = "prioritize";
	else if (status.pct <= cfg.warnAtOrBelowPct) level = "warn";
	else level = "silent";

	const episodeKey = `${params.episodeId}:${group}:${level}`;
	if (level === "silent" || level === "unknown") {
		return {
			level,
			notify: false,
			stopActiveAgent: false,
			group,
			window: status.window,
			remainingPercent: status.pct,
			stale: status.stale,
			alternativeSlot: null,
			message: null,
			episodeKey,
		};
	}

	// Compatible alternative: same write capability, allowed, DIFFERENT quota group, not exhausted.
	const ranked = params.candidates
		.filter((cand) => cand.slot !== params.agent.slot && cand.canWrite === params.agent.canWrite && cand.allowed !== false && groupOf(cand) !== group)
		.map((cand) => ({ cand, st: worstWindow(cand, nowMs, cfg.staleAfterMs) }))
		.filter(({ st }) => !st.exhausted)
		.sort((a, b) => {
			const aKnown = a.st.pct !== null ? 1 : 0;
			const bKnown = b.st.pct !== null ? 1 : 0;
			if (aKnown !== bKnown) return bKnown - aKnown;
			const aBusy = a.cand.busy ? 1 : 0;
			const bBusy = b.cand.busy ? 1 : 0;
			if (aBusy !== bBusy) return aBusy - bBusy;
			return (b.st.pct ?? -1) - (a.st.pct ?? -1);
		});
	const best = ranked[0] ?? null;
	const alreadyNotified = params.notifiedEpisodes?.has(episodeKey) === true;
	const notify = !alreadyNotified;
	if (notify && params.notifiedEpisodes) params.notifiedEpisodes.add(episodeKey);

	const pctLabel = status.pct !== null ? `${Math.round(status.pct)}%` : "?";
	const altText = best
		? ` Alternativa compatible: ${best.cand.slot}${best.st.pct !== null ? `, ${Math.round(best.st.pct)}%` : " (cuota desconocida)"}.`
		: " Sin alternativa compatible en otro grupo de cuota.";
	const minutes = status.stale ? Math.floor((nowMs - Date.parse(params.agent.capturedAt ?? "")) / 60_000) : Number.NaN;
	const readText = Number.isFinite(minutes) ? `, según una lectura de hace ${minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`}` : "";
	const message =
		level === "exhausted"
			? `${params.agent.slot}: cuota agotada (${status.window ?? "?"})${readText}.${altText}`
			: `${params.agent.slot}: ${pctLabel} restante (${status.window ?? "?"})${readText}.${altText}`;

	return {
		level,
		notify,
		stopActiveAgent: false,
		group,
		window: status.window,
		remainingPercent: status.pct,
		stale: status.stale,
		alternativeSlot: best?.cand.slot ?? null,
		message: notify ? message : null,
		episodeKey,
	};
}

/**
 * Pure planner for future automatic/assisted orchestrator continuity.
 * Guarantees: authorized-only profiles, no free models unless requested, no cycles,
 * no double agent starts, uncertain ops stay `needs_decision`, critical constraints verified
 * before switch, and fail-closed on persistence errors (`ENOSPC`/`EACCES`).
 */
export function planOrchestratorSwitch(params: {
	readonly mode: RoutingMode;
	readonly current: AuthorizedOrchestratorProfile;
	readonly failure: {
		readonly message?: string;
		readonly errorClass?: string;
		readonly cancelledByUser?: boolean;
		readonly httpStatus?: number;
		readonly isToolError?: boolean;
		readonly window?: string;
	};
	readonly profiles: readonly AuthorizedOrchestratorProfile[];
	readonly profileHealth?: ReadonlyMap<string, { readonly exhausted?: boolean; readonly available?: boolean; readonly quotaPct?: number | null }>;
	readonly allowFree?: boolean;
	readonly visitedProfileIds?: readonly string[];
	readonly maxSwitches?: number;
	readonly activeAgentRunIds?: readonly string[];
	readonly reconciledOps?: readonly ReconcileResult[];
	readonly packet?: RecoveryPacket | null;
	readonly requiredConstraints?: readonly string[];
	readonly persistBeforeSwitch: (record: {
		readonly fromProfileId: string;
		readonly toProfileId: string;
		readonly reason: string;
		readonly window?: string;
		readonly preservedRunIds: readonly string[];
		readonly uncertainOpIds: readonly string[];
	}) => { readonly ok: boolean; readonly error?: string };
}): OrchestratorSwitchPlan {
	const failure = classifyOrchestratorFailure(params.failure);
	const visited = [...new Set([...(params.visitedProfileIds ?? []), params.current.id])];
	const preservedRunIds = [...new Set(params.activeAgentRunIds ?? [])];
	const uncertainOpIds = [...new Set(
		(params.reconciledOps ?? [])
			.filter((op) => op.status === "needs_decision" || op.status === "pid_reused" || op.status === "revoked" || op.resolvedState === "unknown")
			.map((op) => op.opId),
	)];
	const base = {
		failure,
		fromProfileId: params.current.id,
		preservedRunIds,
		uncertainOpIds,
		missingConstraints: [] as string[],
		visitedProfileIds: visited,
	};

	if (!failure.eligibleForAutoSwitch) {
		return { ...base, action: "none", reason: failure.kind, toProfile: null, message: `No se cambia de orquestador (${failure.kind}): ${failure.reason}.` };
	}
	if (params.mode === "manual") {
		return { ...base, action: "suspend", reason: "manual_mode", toProfile: null, message: `${params.current.config.model} agotó su cuota. Estado conservado; elige otro perfil manualmente.` };
	}
	const maxSwitches = params.maxSwitches ?? Math.max(1, params.profiles.length);
	if (visited.length > maxSwitches) {
		return { ...base, action: "suspend", reason: "switch_limit_reached", toProfile: null, message: "Límite de cambios de orquestador alcanzado para evitar bucles. Tarea suspendida." };
	}

	const currentGroup = groupOf({ harness: params.current.config.cli, model: params.current.config.model, ...(params.current.accountKey ? { accountKey: params.current.accountKey } : {}) });
	const candidates = params.profiles.filter((profile) => {
		if (!profile.authorized) return false;
		if (visited.includes(profile.id)) return false;
		const group = groupOf({ harness: profile.config.cli, model: profile.config.model, ...(profile.accountKey ? { accountKey: profile.accountKey } : {}) });
		if (group === currentGroup) return false;
		if (profile.free === true && params.allowFree !== true) return false;
		if (profile.maxBudgetUsd !== undefined && profile.maxBudgetUsd !== null) {
			if (profile.budgetRemainingUsd === undefined || profile.budgetRemainingUsd === null || profile.budgetRemainingUsd <= 0) return false;
		}
		const health = params.profileHealth?.get(profile.id);
		if (health?.available === false || health?.exhausted === true) return false;
		return true;
	});
	const next = candidates[0] ?? null;
	if (!next) {
		return {
			...base,
			action: "suspend",
			reason: "all_authorized_exhausted",
			toProfile: null,
			message: "Todos los perfiles autorizados están agotados o no disponibles. Tarea suspendida sin cambiar de cuenta ni usar modelos gratis.",
		};
	}

	if (params.mode === "assisted") {
		return {
			...base,
			action: "propose",
			reason: "assisted_mode",
			toProfile: next,
			message: `${params.current.config.model} agotó su cuota${params.failure.window ? ` de ${params.failure.window}` : ""}. Propuesta autorizada: ${next.config.cli} · ${next.config.model} · ${next.config.effort}.`,
		};
	}

	// Gate 1: ensure critical constraints are actually present in the packet before the new orchestrator can act.
	const required = [...new Set([...(params.requiredConstraints ?? []), ...(params.packet?.criticalConstraints ?? [])])];
	const packetText = params.packet?.text ?? "";
	const missingConstraints = params.packet
		? required.filter((constraint) => !packetText.includes(constraint))
		: required;
	if (!params.packet || missingConstraints.length > 0) {
		return {
			...base,
			action: "suspend",
			reason: "missing_critical_constraints",
			toProfile: next,
			missingConstraints,
			message: "Cambio detenido: no se pudo confirmar la entrega de todas las restricciones críticas al nuevo orquestador.",
		};
	}

	// Whoever goes on alone needs everything: with less, the user decides what to send.
	if (params.packet.completeness.status !== "complete") {
		return {
			...base,
			action: "suspend",
			reason: "incomplete_context",
			toProfile: next,
			message: ["Cambio detenido: el contexto de la tarea no va entero y tú decides qué se envía.", ...params.packet.completeness.told].join("\n"),
		};
	}

	// Gate 2: fail closed if state persistence fails (ENOSPC/EACCES) during switch.
	const persisted = params.persistBeforeSwitch({
		fromProfileId: params.current.id,
		toProfileId: next.id,
		reason: failure.reason,
		...(params.failure.window ? { window: params.failure.window } : {}),
		preservedRunIds,
		uncertainOpIds,
	});
	if (!persisted.ok) {
		return {
			...base,
			action: "suspend",
			reason: "persistence_failed",
			toProfile: null,
			persistenceError: persisted.error ?? "unknown persistence error",
			message: `Cambio abortado: no pude persistir el estado (${persisted.error ?? "error de disco"}). Tarea suspendida sin ejecutar duplicados.`,
		};
	}

	const winText = params.failure.window ? ` de ${params.failure.window}` : "";
	return {
		...base,
		action: "switch",
		reason: "quota_exhausted",
		toProfile: next,
		visitedProfileIds: [...visited, next.id],
		message: `${params.current.config.model} agotó su cuota${winText}. Estado conservado. Continuando con ${next.config.cli} · ${next.config.model} · ${next.config.effort}.`,
	};
}

/**
 * Deterministic rubric comparing compact recovery packet fidelity against full conversation history.
 * Zero LLM judge calls; verifiable and reproducible offline.
 */
export function judgeRecoveryPacket(params: {
	readonly packet: RecoveryPacket;
	readonly fullHistoryChars: number;
	readonly requiredMarkers: readonly string[];
	readonly requiredConstraints: readonly string[];
	readonly requiredCorrections: readonly string[];
	readonly revokedAuthIds: readonly string[];
	readonly uncertainOpIds: readonly string[];
	readonly expectedSpendInput?: number | null;
	readonly activeAgentRunIds?: readonly string[];
	readonly declaredOnlyMarkers?: readonly string[];
}): RecoveryJudgeReport {
	const checks: RecoveryJudgeCheck[] = [];
	const text = params.packet.text;
	const checkAll = (name: string, items: readonly string[], predicate: (item: string) => boolean, hint: string) => {
		const missing = items.filter((item) => !predicate(item));
		checks.push({ name, ok: missing.length === 0, detail: missing.length === 0 ? `${items.length}/${items.length} ok` : `${hint}: ${missing.join(", ")}` });
	};
	checkAll("markers", params.requiredMarkers, (m) => text.includes(m), "missing markers");
	checkAll("constraints", params.requiredConstraints, (c) => text.includes(c), "missing constraints");
	checkAll("corrections", params.requiredCorrections, (c) => text.includes(c), "missing corrections");
	const revokedSection = /^[^\n]*REVOKED authorizations[^\n]*$/im.exec(text)?.[0] ?? "";
	const inRevokedSection = (id: string): boolean => {
		if (!revokedSection) return false;
		const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(`(?:^|[;\\s(])${escaped}:`, "i").test(revokedSection);
	};
	checkAll(
		"revoked_auths",
		params.revokedAuthIds,
		inRevokedSection,
		"missing revoked authorizations",
	);
	checkAll(
		"uncertain_ops_not_retryable",
		params.uncertainOpIds,
		(id) => {
			const op = params.packet.reconciledOps.find((r) => r.opId === id);
			return Boolean(op && op.canRetry === false);
		},
		"uncertain op missing or retryable",
	);
	if (params.expectedSpendInput !== undefined && params.expectedSpendInput !== null) {
		const ok = text.includes(`input=${params.expectedSpendInput}`);
		checks.push({ name: "spend_preserved", ok, detail: ok ? `input=${params.expectedSpendInput}` : `expected input=${params.expectedSpendInput}` });
	}
	if (params.activeAgentRunIds?.length) {
		checkAll("active_agents", params.activeAgentRunIds, (runId) => text.includes(runId), "active agent missing");
	}
	if (params.declaredOnlyMarkers?.length) {
		const verifiedLine = /Verified evidence:[^\n]*/i.exec(text)?.[0] ?? "";
		const leaked = params.declaredOnlyMarkers.filter((m) => verifiedLine.includes(m));
		checks.push({ name: "declared_not_verified", ok: leaked.length === 0, detail: leaked.length === 0 ? "separated" : `misclassified as verified: ${leaked.join(", ")}` });
	}
	const passed = checks.filter((c) => c.ok).length;
	const failures = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
	const compactEstTokens = Math.ceil(text.length / 4);
	const fullEstTokens = Math.max(1, Math.ceil(params.fullHistoryChars / 4));
	return {
		pass: failures.length === 0,
		score: checks.length > 0 ? Math.round((passed / checks.length) * 100) / 100 : 1,
		checks,
		failures,
		compactEstTokens,
		fullEstTokens,
		tokenRatio: Math.round((compactEstTokens / fullEstTokens) * 10_000) / 10_000,
	};
}

// ---------------------------------------------------------------------------
// Capability-aware routing (extends armario / need-prediction / IDU-PI facts)
// ---------------------------------------------------------------------------

export type CapabilityGapKind =
	| "not_loaded"
	| "not_installed"
	| "incompatible"
	| "temporarily_unavailable"
	| "explicitly_denied"
	| "available_on_agent"
	/** Nobody forbade it: PODA's own default stops short of it. */
	| "outside_default_limit"
	/** PODA knows no way here and did not look further: it says nothing of whether there is one. */
	| "not_checked"
	/** No configuration PODA reads has it. */
	| "not_configured"
	/** The source answered and does not hold what was asked. */
	| "insufficient_source"
	/** This CLI starts without the tool; another one keeps it. */
	| "not_in_cli"
	/** The user has not asked for this source in this task: only they can. */
	| "needs_authorization"
	/** GitHub gives the same answer to both when nobody identifies themselves. */
	| "not_found_or_private"
	| "rate_limited";

export type CapabilityRouteStep =
	| "orchestrator_native"
	| "idu_do_local"
	| "armario_lazy"
	| "authorized_agent"
	| "unavailable";

export interface CapabilityAgentOption {
	readonly slot: string;
	readonly harness: string;
	readonly model: string;
	readonly provider?: string;
	readonly accountKey?: string;
	readonly canWrite: boolean;
	readonly authorized: boolean;
	readonly capabilities: readonly string[];
	readonly available: boolean;
	readonly exhausted?: boolean;
	readonly remainingPercent?: number | null;
	readonly estimatedCostUsd?: number | null;
	readonly qualityScore?: number | null;
	readonly free?: boolean;
}

export interface CapabilityRouteDecision {
	readonly step: CapabilityRouteStep;
	readonly gap: CapabilityGapKind | null;
	readonly target: string | null;
	/** True when bypassing a denied capability/hook would be attempted (always refused). */
	readonly deniedBypassPrevented: boolean;
	readonly message: string;
	readonly avoidsDelegation: boolean;
	readonly extraLlmCalls: 0;
}

/**
 * Deterministic 5-step capability router (zero LLM calls, never preloads all MCPs,
 * never bypasses hooks/denials or weakens task constraints):
 *   1. Orchestrator native capability
 *   2. Deterministic local `idu_do` tool
 *   3. Selective authorized skill/MCP via `armario`
 *   4. Compatible authorized agent (capability + permissions + availability + quota + cost + quality)
 *   5. Explicit limitation report
 */
export function resolveCapabilityRoute(params: {
	readonly capability: string;
	readonly label?: string;
	readonly requiresWrite?: boolean;
	readonly allowFree?: boolean;
	/** Explicitly denied by hook, sandbox boundary, or user instruction (never bypassed via agents). */
	readonly explicitlyDenied?: boolean;
	readonly deniedReason?: string;
	/** Installed status of the capability on the machine/harness. */
	readonly installed?: boolean;
	/** Temporarily unavailable (network/breaker/outage) on the direct path. */
	readonly temporarilyUnavailable?: boolean;
	/** Incompatible with current CLI/recipe/task constraints. */
	readonly incompatible?: boolean;
	/** Why nothing gives it, when the caller knows it better than the flags above. Without any of them, it was not checked. */
	readonly cause?: CapabilityGapKind;
	/** What to add to that reason, in a few words. */
	readonly detail?: string;
	/** Native capabilities available on the active orchestrator (e.g. `read_file`). */
	readonly orchestratorNative?: readonly string[];
	/** Deterministic local `idu_do` capabilities valid for this target (e.g. `look_project`, `task_detail`). */
	readonly iduDoLocal?: readonly string[];
	/** Authorized skills/MCPs available lazily via `armario` (not preloaded). */
	readonly armarioAuthorized?: readonly string[];
	/** Authorized agents whose profiles/offer/availability are already known locally. */
	readonly agents?: readonly CapabilityAgentOption[];
	/** Quota group exhausted on the current orchestrator/caller (avoid picking siblings in it). */
	readonly exhaustedGroup?: string | null;
}): CapabilityRouteDecision {
	const cap = params.capability.trim().toLowerCase();
	const display = params.label ?? params.capability;
	const has = (list: readonly string[] | undefined): string | null =>
		list?.find((entry) => entry.trim().toLowerCase() === cap) ?? null;

	// Never delegate to circumvent hooks, security boundaries, or explicit user prohibitions.
	if (params.explicitlyDenied === true) {
		return {
			step: "unavailable",
			gap: "explicitly_denied",
			target: null,
			deniedBypassPrevented: true,
			message: `${display} denegado explícitamente${params.deniedReason ? ` (${params.deniedReason})` : ""}. No se delega a otro agente para eludir la restricción.`,
			avoidsDelegation: true,
			extraLlmCalls: 0,
		};
	}

	// 1. Native capability already available in the orchestrator.
	const nativeHit = has(params.orchestratorNative);
	if (nativeHit) {
		return {
			step: "orchestrator_native",
			gap: null,
			target: nativeHit,
			deniedBypassPrevented: false,
			message: `${display} disponible de forma nativa en el orquestador (${nativeHit}): no requiere delegar.`,
			avoidsDelegation: true,
			extraLlmCalls: 0,
		};
	}

	// 2. Deterministic local tool inside `idu_do`.
	const localHit = has(params.iduDoLocal);
	if (localHit) {
		return {
			step: "idu_do_local",
			gap: null,
			target: localHit,
			deniedBypassPrevented: false,
			message: `${display} resuelto localmente por idu_do (${localHit}): sin agente ni LLM adicional.`,
			avoidsDelegation: true,
			extraLlmCalls: 0,
		};
	}

	// 3. Selective authorized skill/MCP loadable on demand through the armario.
	const armarioHit = has(params.armarioAuthorized);
	if (armarioHit) {
		return {
			step: "armario_lazy",
			gap: "not_loaded",
			target: armarioHit,
			deniedBypassPrevented: false,
			message: `${display} no está cargado. Disponible bajo demanda en el armario autorizado (${armarioHit}).`,
			avoidsDelegation: true,
			extraLlmCalls: 0,
		};
	}

	// 4. Compatible authorized agent (capability + permissions + availability + quota + cost + quality).
	const requiresWrite = params.requiresWrite === true;
	const rankedAgents = (params.agents ?? [])
		.filter((agent) => {
			if (!agent.authorized || !agent.available || agent.exhausted === true) return false;
			if (agent.free === true && params.allowFree !== true) return false;
			// Never elevate write permissions beyond what the task asked for (read-only stays read-only).
			if (requiresWrite && !agent.canWrite) return false;
			if (!requiresWrite && agent.canWrite) {
				// Allow writing agents only if no read-only agent matches? Handle cleanly via sort penalty below.
			}
			if (params.exhaustedGroup) {
				const agentGroup = groupOf({
					harness: agent.harness,
					model: agent.model,
					...(agent.provider ? { provider: agent.provider } : {}),
					...(agent.accountKey ? { accountKey: agent.accountKey } : {}),
				});
				if (agentGroup === params.exhaustedGroup) return false;
			}
			return Boolean(has(agent.capabilities));
		})
		.sort((a, b) => {
			// Prefer read-only agents for read-only tasks (least privilege).
			if (!requiresWrite && a.canWrite !== b.canWrite) return Number(a.canWrite) - Number(b.canWrite);
			// Higher quality first when both have verified scores.
			const qA = typeof a.qualityScore === "number" ? a.qualityScore : -1;
			const qB = typeof b.qualityScore === "number" ? b.qualityScore : -1;
			if (qA !== qB) return qB - qA;
			// Lower estimated cost next when known.
			const cA = typeof a.estimatedCostUsd === "number" ? a.estimatedCostUsd : Number.POSITIVE_INFINITY;
			const cB = typeof b.estimatedCostUsd === "number" ? b.estimatedCostUsd : Number.POSITIVE_INFINITY;
			if (cA !== cB) return cA - cB;
			// More remaining quota last when known.
			return (b.remainingPercent ?? -1) - (a.remainingPercent ?? -1);
		});

	const bestAgent = rankedAgents[0] ?? null;
	if (bestAgent) {
		return {
			step: "authorized_agent",
			gap: "available_on_agent",
			target: bestAgent.slot,
			deniedBypassPrevented: false,
			message: `${display} no disponible directamente. ${bestAgent.slot} dispone de acceso autorizado (${bestAgent.harness} · ${bestAgent.model}).`,
			avoidsDelegation: false,
			extraLlmCalls: 0,
		};
	}

	// 5. Explicit limitation report with accurate gap classification.
	const gap: CapabilityGapKind =
		params.cause ??
		(params.installed === false
			? "not_installed"
			: params.temporarilyUnavailable === true
				? "temporarily_unavailable"
				: params.incompatible === true
					? "incompatible"
					: "not_checked");
	const reasonMap: Record<CapabilityGapKind, string> = {
		not_loaded: "capacidad no cargada",
		not_installed: "capacidad no instalada o sin agente autorizado",
		incompatible: "capacidad incompatible con la CLI o restricciones actuales",
		temporarily_unavailable: "capacidad temporalmente indisponible",
		explicitly_denied: "acceso explícitamente denegado",
		available_on_agent: "disponible en otro agente autorizado",
		outside_default_limit: "fuera del límite predeterminado de PODA; no es una prohibición",
		not_checked: "sin comprobar: PODA no conoce aquí una vía; no significa que no exista",
		not_configured: "sin configurar en las CLI que PODA lee",
		insufficient_source: "la fuente consultada no lo contiene; no significa que no exista",
		not_in_cli: "esta CLI arranca sin esa herramienta",
		needs_authorization: "el usuario no lo ha pedido en esta tarea",
		not_found_or_private: "no existe o es privado: sin credenciales no se distingue",
		rate_limited: "límite de peticiones del proveedor",
	};
	return {
		step: "unavailable",
		gap,
		target: null,
		deniedBypassPrevented: false,
		message: `${display} no disponible (${reasonMap[gap]}).${params.detail ? ` ${params.detail}` : ""}`,
		avoidsDelegation: true,
		extraLlmCalls: 0,
	};
}

/** The kinds of access a request can ask for. What each one needs is different, and none of them is "search the code". */
export type CapabilityKind = "docs" | "source_code" | "repository" | "commit" | "release" | "pull_request" | "issue" | "web_search" | "web_page" | "project_file" | "external_file";

const KIND_LABEL: Readonly<Record<CapabilityKind, string>> = {
	docs: "Documentación de una biblioteca",
	source_code: "Código de un repositorio remoto",
	repository: "Repositorio remoto",
	commit: "Commit de un repositorio remoto",
	release: "Versiones publicadas",
	pull_request: "Pull request",
	issue: "Issue",
	web_search: "Búsqueda web",
	web_page: "Página web",
	project_file: "Archivo del proyecto",
	external_file: "Archivo fuera del proyecto",
};

/** One thing of a GitHub repository, exactly as an address names it. */
export interface GithubTarget {
	readonly owner: string;
	readonly repo: string;
	readonly path?: string;
	readonly ref?: string;
	readonly number?: number;
	readonly sha?: string;
	readonly tag?: string;
	/** A page that is not one thing but a list or a comparison; `span` is its `base...head`. */
	readonly view?: "tree" | "pulls" | "issues" | "files" | "commits" | "compare" | "releases" | "tags";
	readonly span?: string;
}

export interface CapabilityRequest {
	readonly kind: CapabilityKind;
	/** What the addresses in the request name. Only this, never words of the request, is sent to a server on PODA's own decision. */
	readonly targets: readonly GithubTarget[];
	/** For `project_file` and `external_file`: what `look` takes. */
	readonly look?: string;
}

/** Whole words, with their accents: `\b` takes the end of "qué" for none. */
const words = (body: string): RegExp => new RegExp(`(?<![\\p{L}\\d])(?:${body})(?![\\p{L}\\d])`, "iu");
/** The request wants to know something. Without it, an address or a name in a task to do says nothing of what has to be read. */
const READS_RE = words("lee|leer|consulta|consultar|mira|mirar|revisa|revisar|muestra|muéstrame|abre|abrir|busca|buscar|investiga|investigar|compara|comparar|analiza|analizar|comprueba|comprobar|verifica|verificar|cuál|qué|cómo|read|show|open|check|look|review|compare|fetch|find|search|what|which|how");
const REMOTE_RE = words("(?:en|de|del|desde|on|in|from) github(?! actions)|repositorio (?:público|remoto|oficial)|(?:public|remote|upstream) repository");
/** "El repositorio de Dracula", and not "el repositorio de este proyecto". */
const REPOSITORY_OF_RE = /[Rr]epositorio de (?:\p{Lu}|[\w.-]+\/[\w.-])/u;
const NUMBERED_PR_RE = words("(?:PRs?|pull requests?)\\s*#?\\d+");
const PR_RE = words("PRs?|pull requests?");
const COMMIT_RE = words("commits?");
const RELEASE_RE = words("releases?|versi[oó]n(?:es)? (?:estable|publicada|más reciente)s?|última versión|latest version");
const WEB_SEARCH_RE = words("(?:busca|buscar|investiga|investigar|search|find)[^.\\n]{0,80} (?:en la web|en internet|on the web|on the internet)");
const DOCS_RE = words("documentación (?:oficial|de la biblioteca|de la librería)|official (?:docs|documentation)");
const FILE_RE = /[\w-]+\.[a-z]{1,5}(?![\w.])|código|archivo|\bfile\b|source/iu;
const ONLY_READ_RE = /^(?:lee|leer|muestra|muéstrame|abre|ver|read|show|open)\s+(?:(?:el\s+)?archivo\s+|(?:the\s+)?file\s+)?[`"']?([^\s`"']+?)[`"']?(?:\s*[,:]?\s*(?:líneas?|lines?)\s+(\d+)(?:\s*(?:-|a|to)\s*(\d+))?)?\s*[.!]?$/iu;

/** What an address of GitHub names, or null when it is not one. Nothing is fetched. */
export function githubTarget(address: string): { readonly kind: CapabilityKind; readonly target: GithubTarget } | null {
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.username || url.password) return null;
	const host = url.hostname.toLowerCase().replace(/^www\./, "");
	const parts = url.pathname.split("/").filter(Boolean).map((part) => {
		try {
			return decodeURIComponent(part);
		} catch {
			return part;
		}
	});
	const [owner, name, section, first, ...rest] = host === "raw.githubusercontent.com" ? [parts[0], parts[1], "blob", ...parts.slice(2)] : host === "github.com" ? parts : [];
	if (!owner || !name || ![owner, name].every((part) => /^[\w.-]+$/.test(part))) return null;
	const base = { owner, repo: name.replace(/\.git$/, "") };
	const after = rest.length ? { path: rest.join("/") } : {};
	if (section === "pull" && first && /^\d+$/.test(first)) return { kind: "pull_request", target: { ...base, number: Number(first), ...(rest[0] === "files" ? { view: "files" } : {}) } };
	if (section === "pulls") return { kind: "pull_request", target: { ...base, view: "pulls" } };
	if (section === "issues") return { kind: "issue", target: { ...base, ...(first && /^\d+$/.test(first) ? { number: Number(first) } : { view: "issues" }) } };
	if (section === "commit" && first && /^[0-9a-f]{7,40}$/i.test(first)) return { kind: "commit", target: { ...base, sha: first } };
	if (section === "commits") return { kind: "commit", target: { ...base, view: "commits", ...(first ? { ref: first } : {}), ...after } };
	if (section === "compare" && first) return { kind: "commit", target: { ...base, view: "compare", span: [first, ...rest].join("/") } };
	if (section === "tags") return { kind: "release", target: { ...base, view: "tags" } };
	if (section === "releases" && first === "tag" && rest.length) return { kind: "release", target: { ...base, tag: rest.join("/") } };
	if (section === "releases") return { kind: "release", target: { ...base, ...(first === "latest" ? {} : { view: "releases" }) } };
	if (section === "blob" && first && rest.length) return { kind: "source_code", target: { ...base, ref: first, path: rest.join("/") } };
	if (section === "tree" && first) return { kind: "repository", target: { ...base, view: "tree", ref: first, ...after } };
	return { kind: "repository", target: base };
}

/** What a request asks to read, or null when it does not say it: an ordinary request gets no advice. */
export function capabilityRequest(need: string, workingDir: string): CapabilityRequest | null {
	const only = ONLY_READ_RE.exec(need.trim());
	const outside = (path: string): boolean => {
		const from = relative(workingDir, path);
		return from.startsWith("..") || isAbsolute(from);
	};
	if (only && !/^(?:[a-z]+:\/\/|~)/i.test(only[1]!) && /[./\\]/.test(only[1]!)) {
		const look = `${only[1]}${only[2] ? `:${only[2]}${only[3] ? `-${only[3]}` : ""}` : ""}`;
		return { kind: outside(resolve(workingDir, only[1]!)) ? "external_file" : "project_file", targets: [], look };
	}
	const addresses = [...need.matchAll(/https?:\/\/[^\s<>"'`)\]]+/gi)].map((match) => match[0].replace(/[.,;:]+$/, ""));
	if (!READS_RE.test(need) && need.trim() !== addresses[0]) return null;
	if (addresses.length > 0) {
		const found = addresses.map(githubTarget);
		const kinds = new Set(found.map((item) => item?.kind ?? "web_page"));
		// Addresses of different kinds are several requests: which one matters is not PODA's to say.
		if (kinds.size > 1) return { kind: [...kinds].find((kind) => kind !== "web_page")!, targets: [] };
		return { kind: [...kinds][0]!, targets: found.flatMap((item) => (item ? [item.target] : [])) };
	}
	const quoted = /[`"']((?:[A-Za-z]:[\\/]|~[\\/]|\/(?:home|Users|tmp|etc|var|opt|mnt|root)\/)[^`"']+)[`"']/.exec(need)?.[1];
	const path = quoted ?? /(?:^|\s)((?:[A-Za-z]:[\\/]|~[\\/]|\/(?:home|Users|tmp|etc|var|opt|mnt|root)\/)[^\s,;`"']+)/.exec(need)?.[1];
	if (path) return path.startsWith("~") || outside(path) ? { kind: "external_file", targets: [], look: path.replace(/[.:!?)\]]+$/, "") } : null;
	const kind = NUMBERED_PR_RE.test(need)
		? "pull_request"
		: REMOTE_RE.test(need) || REPOSITORY_OF_RE.test(need)
			? PR_RE.test(need)
				? "pull_request"
				: COMMIT_RE.test(need)
					? "commit"
					: RELEASE_RE.test(need)
						? "release"
						: FILE_RE.test(need)
							? "source_code"
							: "repository"
			: WEB_SEARCH_RE.test(need)
				? "web_search"
				: DOCS_RE.test(need)
					? "docs"
					: null;
	return kind ? { kind, targets: [] } : null;
}

/** Whether a request names it as a word of its own. */
const namesIt = (text: string, name: string): boolean => new RegExp(`(?<![\\p{L}\\d_/-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\d_/-]|\\.\\w)`, "iu").test(text);

/**
 * Which of the repositories that the task may already read (`owner/repo`) a request without an address speaks of: by their own names,
 * never by guessing. With just one named, and a pull request, a release or the commits asked for, what to read is known too. `about`
 * says that the request is of something a repository has, though it names none.
 */
export function knownRepositories(need: string, repositories: readonly string[]): { readonly named: readonly string[]; readonly about: boolean; readonly request: CapabilityRequest | null } {
	const about = PR_RE.test(need) || RELEASE_RE.test(need) || COMMIT_RE.test(need) || REMOTE_RE.test(need);
	const named = repositories.filter((one) => namesIt(need, one) || one.split("/").some((part) => part.length > 2 && namesIt(need, part)));
	if (named.length !== 1 || !READS_RE.test(need)) return { named, about, request: null };
	const [owner, repo] = named[0]!.split("/") as [string, string];
	const numbers = [...(/(?<![\p{L}\d])(?:PRs?|pull requests?)\s*((?:#?\d+(?:\s*,\s*|\s+(?:y|e|and)\s+)?)+)/iu.exec(need)?.[1] ?? "").matchAll(/\d+/g)].map((match) => Number(match[0]));
	const asked = (kind: CapabilityKind, targets: readonly Partial<GithubTarget>[]) => ({ named, about, request: { kind, targets: targets.map((target) => ({ owner, repo, ...target })) } });
	if (numbers.length > 0) return asked("pull_request", numbers.map((number) => ({ number })));
	if (PR_RE.test(need)) return asked("pull_request", [{ view: "pulls" }]);
	if (RELEASE_RE.test(need)) return asked("release", [{}]);
	if (COMMIT_RE.test(need)) return asked("commit", [{ view: "commits" }]);
	return { named, about, request: null };
}

export const REPOSITORY_KINDS: readonly CapabilityKind[] = ["source_code", "repository", "commit", "release", "pull_request", "issue"];
/** What a server is known to give, by its name. Of one that is not here PODA knows nothing, and says that. */
const SERVER_GIVES: Readonly<Record<string, readonly CapabilityKind[]>> = { context7: ["docs"], github: REPOSITORY_KINDS, fetch: ["web_page"], codegraph: [], memoria: [], engram: [], playwright: [] };
const givenBy = (server: string): readonly CapabilityKind[] | undefined => {
	const name = server.toLowerCase();
	return SERVER_GIVES[name] ?? (/(?:^|[-_])github(?:$|[-_])/.test(name) ? REPOSITORY_KINDS : undefined);
};
export const givesDocs = (server: string): boolean => givenBy(server)?.includes("docs") === true;
export const readsRepositories = (server: string): boolean => givenBy(server)?.includes("source_code") === true;
/** Known to read only the files of this project. Of any other, PODA does not know how far it reaches, and a memory may keep what was read of a source. */
export const staysLocal = (server: string): boolean => server.toLowerCase() === "codegraph";
/** Whether what a server starts is one of GitHub, whatever name the user gave it. */
export const startsGithub = (launch: { readonly command: string; readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>> }): boolean =>
	/(?:server-github|github-mcp|mcp-github|api\.github(?:copilot)?\.com)/i.test([launch.command, ...launch.args].join(" ")) || Object.keys(launch.env ?? {}).some((key) => /^(?:GITHUB|GH)_/i.test(key));

/** What a clean launch leaves to an orchestrator besides `idu_do`: the reading tools in the `allowedTools` of its recipe. */
export const ORCHESTRATOR_NATIVE: Readonly<Record<string, Readonly<Partial<Record<CapabilityKind, string>>>>> = {
	antigravity: { external_file: "read_file", web_search: "search_web" },
};

export interface CapabilityFacts {
	/** The CLI of the orchestrator, when it is known. */
	readonly cli?: string;
	/** Servers that can really be started from here. */
	readonly servers: readonly string[];
	readonly hasAgents?: boolean;
	/** A server that was tried just now: it did not answer, or answered with an error (`said`). */
	readonly failed?: { readonly server: string; readonly said?: string };
	/** PODA's own reading of exactly that did not give it: why, and what can be done. */
	readonly blocked?: { readonly what: string; readonly gap: CapabilityGapKind; readonly detail: string };
}

export interface CapabilityAdvice {
	readonly route: CapabilityRouteDecision;
	/** Who gives it: a server, or a tool of the CLI. */
	readonly provider: string | null;
	readonly line: string;
}

/** `resolveCapabilityRoute` for a kind of access, with what PODA knows here: who gives it, or why nobody does. */
export function adviseCapability(kind: CapabilityKind, facts: CapabilityFacts): CapabilityAdvice {
	const label = KIND_LABEL[kind];
	const native = facts.cli ? ORCHESTRATOR_NATIVE[facts.cli]?.[kind] : undefined;
	const giving = facts.servers.filter((server) => server !== facts.failed?.server && givenBy(server)?.includes(kind));
	const unknown = facts.servers.filter((server) => givenBy(server) === undefined).length;
	const elsewhere = facts.cli && !native ? Object.entries(ORCHESTRATOR_NATIVE).find(([, kinds]) => kinds[kind])?.[0] : undefined;
	if (facts.blocked && !native) {
		const { what, gap, detail } = facts.blocked;
		// Somebody's account may see what the public does not, or answer when the public way does not: said, never tried in its place.
		const other = giving.length > 0 && gap !== "needs_authorization" ? ` Otra vía, con la cuenta del usuario${gap === "not_found_or_private" ? " y solo si lo pide" : ""}: ${giving.map((server) => `armario {"server":"${server}"}`).join(" o ")}.` : "";
		const route = resolveCapabilityRoute({ capability: kind, label: what, ...(gap === "explicitly_denied" ? { explicitlyDenied: true, deniedReason: detail } : { cause: gap, detail: `${detail}${other}` }) });
		return { route, provider: null, line: route.message };
	}
	const notes = [
		kind === "external_file" ? "Se lee con `look` el archivo exacto que el usuario pida por su ruta, o que autorice con /fuentes; los agentes, ninguno." : "",
		REPOSITORY_KINDS.includes(kind) ? "Uno público se lee con `look` y su dirección de GitHub, si el usuario lo pidió en esta tarea." : "",
		kind === "web_page" && facts.servers.some((server) => server.toLowerCase() === "playwright") ? "playwright no sirve: su navegación no se declara de solo lectura." : "",
		elsewhere ? `Con ${elsewhere} de orquestador sí la hay.` : "",
		unknown > 0 && kind !== "external_file" ? `${unknown} servidor${unknown === 1 ? "" : "es"} del armario sin comprobar para esto.` : "",
		facts.hasAgents && kind !== "external_file" ? "Si un agente puede, tampoco está comprobado." : "",
	].filter(Boolean);
	const route = resolveCapabilityRoute({
		capability: kind,
		label,
		orchestratorNative: native ? [kind] : [],
		armarioAuthorized: giving.length > 0 ? [kind] : [],
		cause: facts.failed && !facts.failed.said ? "temporarily_unavailable" : kind === "external_file" ? "outside_default_limit" : elsewhere ? "not_in_cli" : "not_checked",
		detail: [...(facts.failed ? [facts.failed.said ? `${facts.failed.server} respondió con un error: «${facts.failed.said}».` : `${facts.failed.server} no respondió.`] : []), ...notes].join(" "),
	});
	if (route.step === "orchestrator_native") return { route, provider: native!, line: `${label}: usa tu herramienta ${native}${kind === "external_file" ? ", solo si el usuario lo pidió" : ""}.` };
	if (route.step === "armario_lazy") return { route, provider: giving[0]!, line: `${label}: ${giving.map((server) => `armario {"server":"${server}"}`).join(" o ")}, bajo demanda.` };
	return { route, provider: null, line: route.message };
}

const GITHUB_TOOLS: Readonly<Partial<Record<CapabilityKind, readonly string[]>>> = {
	source_code: ["get_file_contents"],
	pull_request: ["pull_request_read", "get_pull_request"],
	commit: ["get_commit"],
	release: ["get_release_by_tag", "get_latest_release"],
};

/**
 * The one call that reads this target, or null when the tools do not leave exactly one: the arguments are only what the address
 * names, each in the field the tool declares for it. A field it requires and the address does not give, or a version the tool cannot
 * be told, makes it the orchestrator's to decide.
 */
export function githubCall(kind: CapabilityKind, target: GithubTarget, tools: readonly { readonly name: string; readonly inputSchema?: unknown }[]): { readonly tool: string; readonly arguments: Readonly<Record<string, string | number>> } | null {
	const names = kind === "release" ? [target.tag ? "get_release_by_tag" : "get_latest_release"] : (GITHUB_TOOLS[kind] ?? []);
	const tool = tools.find((entry) => names.includes(entry.name));
	// A list of releases is not the latest one, nor the files of a pull request what it says.
	if (!tool || target.view) return null;
	const schema = (typeof tool.inputSchema === "object" && tool.inputSchema !== null ? tool.inputSchema : {}) as { properties?: Record<string, { enum?: unknown }>; required?: unknown };
	const fields = schema.properties ?? {};
	const known: Record<string, string | number | undefined> = {
		owner: target.owner,
		repo: target.repo,
		path: target.path,
		ref: target.ref,
		...("ref" in fields ? {} : { branch: target.ref }),
		sha: target.sha,
		tag: target.tag,
		pullNumber: target.number,
		pull_number: target.number,
		...(Array.isArray(fields.method?.enum) && fields.method.enum.includes("get") ? { method: "get" } : {}),
	};
	const args = Object.fromEntries(Object.entries(known).filter((entry): entry is [string, string | number] => entry[1] !== undefined && entry[0] in fields));
	const required = Array.isArray(schema.required) ? schema.required : [];
	if (!["owner", "repo"].every((field) => field in args) || required.some((field) => typeof field !== "string" || !(field in args))) return null;
	const exact = [target.path, target.ref, target.sha, target.tag, target.number].every((value) => value === undefined || Object.values(args).includes(value));
	return exact ? { tool: tool.name, arguments: args } : null;
}

const VERSION_RE = /(?<![\w.])v?(\d+\.\d+(?:\.\d+)?)(?![\w.]*\d)/g;
const versionOrder = (version: string): number => version.split(".").reduce((sum, part, index) => sum + Number(part) * 10 ** (12 - index * 4), 0);

/** The versions and files that a query names and the answer of a source of documentation does not: what it lacks, not what does not exist. */
export function missingFromSource(query: string, answer: string): { readonly missing: readonly string[]; readonly newest: string | null } | null {
	const versions = [...query.matchAll(VERSION_RE)].map((match) => match[1]!);
	const files = [...query.matchAll(/(?<![\w/.-])(?:[\w.-]+\/)*[\w-]+\.(?!\d)[a-z]{1,5}(?![\w/])/gi)].map((match) => match[0]).filter((file) => /\/|\.(?:ts|tsx|js|mjs|go|rs|py|toml|json|ya?ml|md|lua|c|h|java|rb|css)$/i.test(file));
	const missing = [...new Set([...versions, ...files])].filter((wanted) => !answer.toLowerCase().includes(wanted.toLowerCase()));
	if (missing.length === 0) return null;
	const asked = versions.find((version) => missing.includes(version));
	const seen = asked ? [...answer.matchAll(VERSION_RE)].map((match) => match[1]!).filter((version) => version.split(".").length === asked.split(".").length && version.split(".")[0] === asked.split(".")[0]) : [];
	return { missing, newest: seen.sort((a, b) => versionOrder(b) - versionOrder(a))[0] ?? null };
}

// ── Phase B: opt-in ordered orchestrator routing configuration (runtime auto-switch NOT active yet) ──

export const ORCHESTRATOR_ROUTING_VERSION = 1;

export interface OrchestratorRoutingProfileEntry extends AuthorizedOrchestratorProfile {
	readonly provider?: string;
}

export interface OrchestratorRoutingConfig {
	readonly version: typeof ORCHESTRATOR_ROUTING_VERSION;
	readonly mode: RoutingMode;
	/** Ordered preference list: only entries explicitly set `authorized: true` by the user qualify. */
	readonly profiles: readonly OrchestratorRoutingProfileEntry[];
}

export interface DetectedOrchestratorProfile {
	readonly id: string;
	readonly cli: string;
	readonly provider: string;
	readonly model: string;
	readonly effort: string;
	readonly accountKey: string;
	readonly available: boolean;
	readonly clean: boolean;
	/** Always reflects explicit user authorization — detected profiles are NEVER auto-authorized. */
	readonly authorized: boolean;
	readonly free: boolean;
}

export const DEFAULT_ORCHESTRATOR_ROUTING: OrchestratorRoutingConfig = Object.freeze({
	version: ORCHESTRATOR_ROUTING_VERSION,
	mode: "manual",
	profiles: [],
});

export function orchestratorRoutingPath(home: string = getIduHome()): string {
	return join(home, "poda", "orchestrator-routing.json");
}

const isRoutingMode = (value: unknown): value is RoutingMode =>
	value === "manual" || value === "assisted" || value === "automatic";

export function parseRoutingModeArg(raw: string): RoutingMode | null {
	const norm = raw.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
	if (norm === "manual") return "manual";
	if (norm === "asistido" || norm === "asistida" || norm === "assisted") return "assisted";
	if (norm === "automatico" || norm === "automatica" || norm === "automatic") return "automatic";
	return null;
}

function providerOfConfig(cli: string, model: string, explicit?: string): string {
	if (explicit?.trim()) return explicit.trim();
	const slash = model.indexOf("/");
	if (slash > 0) return model.slice(0, slash);
	return cli;
}

function isFreeModelHint(model: string): boolean {
	return /(?:^|[-/:])free(?:$|[-/:])/i.test(model);
}

/** Reads `<IDU_HOME>/poda/orchestrator-routing.json`. Never throws and never clobbers a corrupt file. */
export function readOrchestratorRoutingConfig(
	path: string = orchestratorRoutingPath(),
): { readonly config: OrchestratorRoutingConfig; readonly corrupt: boolean; readonly error?: string } {
	if (!existsSync(path)) return { config: DEFAULT_ORCHESTRATOR_ROUTING, corrupt: false };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return { config: DEFAULT_ORCHESTRATOR_ROUTING, corrupt: true, error: "not an object" };
		}
		if (raw.version !== ORCHESTRATOR_ROUTING_VERSION || !isRoutingMode(raw.mode) || !Array.isArray(raw.profiles)) {
			return { config: DEFAULT_ORCHESTRATOR_ROUTING, corrupt: true, error: "unsupported version or invalid fields" };
		}
		const seen = new Set<string>();
		const profiles: OrchestratorRoutingProfileEntry[] = [];
		for (const item of raw.profiles) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const rec = item as Record<string, unknown>;
			const cfg = rec.config as Partial<PodaOrchestratorConfig> | undefined;
			if (
				typeof rec.id !== "string" ||
				!rec.id.trim() ||
				seen.has(rec.id) ||
				!cfg ||
				typeof cfg.cli !== "string" ||
				typeof cfg.model !== "string" ||
				typeof cfg.effort !== "string"
			) {
				continue;
			}
			const provider = providerOfConfig(cfg.cli, cfg.model, typeof rec.provider === "string" ? rec.provider : undefined);
			const accountKey =
				typeof rec.accountKey === "string" && rec.accountKey.trim()
					? rec.accountKey.trim()
					: resolveAccountKey({ harness: cfg.cli, model: cfg.model, provider });
			seen.add(rec.id);
			profiles.push({
				id: rec.id.trim(),
				provider,
				config: {
					cli: cfg.cli,
					profile: typeof cfg.profile === "string" && cfg.profile.trim() ? cfg.profile : "principal",
					model: cfg.model,
					effort: cfg.effort,
				},
				accountKey,
				// Explicit opt-in only: missing or non-boolean values NEVER imply authorization.
				authorized: rec.authorized === true,
				...(rec.free === true || isFreeModelHint(cfg.model) ? { free: true } : {}),
				...(typeof rec.budgetRemainingUsd === "number" && Number.isFinite(rec.budgetRemainingUsd) ? { budgetRemainingUsd: rec.budgetRemainingUsd } : {}),
				...(typeof rec.maxBudgetUsd === "number" && Number.isFinite(rec.maxBudgetUsd) ? { maxBudgetUsd: rec.maxBudgetUsd } : {}),
				...(Array.isArray(rec.allowedTools) ? { allowedTools: rec.allowedTools.filter((t): t is string => typeof t === "string") } : {}),
			});
		}
		return { config: { version: ORCHESTRATOR_ROUTING_VERSION, mode: raw.mode, profiles }, corrupt: false };
	} catch (err) {
		return { config: DEFAULT_ORCHESTRATOR_ROUTING, corrupt: true, error: err instanceof Error ? err.message : String(err) };
	}
}

/** Saves validated routing preference atomically; refuses to overwrite an unreadable/corrupt file. */
export function saveOrchestratorRoutingConfig(
	config: OrchestratorRoutingConfig,
	path: string = orchestratorRoutingPath(),
): { readonly ok: boolean; readonly error?: string } {
	if (!isRoutingMode(config.mode)) return { ok: false, error: "invalid routing mode" };
	if (existsSync(path)) {
		const existing = readOrchestratorRoutingConfig(path);
		if (existing.corrupt) return { ok: false, error: `routing file is corrupt and was NOT overwritten: ${path}` };
	}
	const seen = new Set<string>();
	const normalized: OrchestratorRoutingProfileEntry[] = [];
	for (const entry of config.profiles) {
		const id = entry.id.trim();
		if (!id || seen.has(id)) return { ok: false, error: `duplicate or empty profile id: ${entry.id}` };
		seen.add(id);
		const provider = providerOfConfig(entry.config.cli, entry.config.model, entry.provider);
		const accountKey =
			entry.accountKey?.trim() || resolveAccountKey({ harness: entry.config.cli, model: entry.config.model, provider });
		normalized.push({
			id,
			provider,
			config: { ...entry.config },
			accountKey,
			authorized: entry.authorized === true,
			...(entry.free === true ? { free: true } : {}),
			...(entry.budgetRemainingUsd !== undefined ? { budgetRemainingUsd: entry.budgetRemainingUsd } : {}),
			...(entry.maxBudgetUsd !== undefined ? { maxBudgetUsd: entry.maxBudgetUsd } : {}),
			...(entry.allowedTools ? { allowedTools: [...entry.allowedTools] } : {}),
		});
	}
	const payload = `${JSON.stringify({ version: ORCHESTRATOR_ROUTING_VERSION, mode: config.mode, profiles: normalized }, null, 2)}\n`;
	const tmp = join(dirname(path), `.orchestrator-routing.${process.pid}.${randomBytes(5).toString("hex")}.tmp`);
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(tmp, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
		renameOver(tmp, path);
		return { ok: true };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		try {
			if (existsSync(tmp)) rmSync(tmp, { force: true });
		} catch {
			// Already renamed.
		}
	}
}

/**
 * Lists available CLI/model profiles alongside their shared quota group.
 * Detected profiles are NEVER auto-authorized (`authorized` is true only when explicitly saved in `configured`).
 */
export function detectAvailableOrchestratorProfiles(params: {
	readonly clis: readonly { readonly name: string; readonly available: boolean; readonly clean: boolean }[];
	readonly modelsOf: (cli: string) => readonly string[];
	readonly defaultEffortOf?: (cli: string) => string;
	readonly configured: OrchestratorRoutingConfig;
	readonly maxPerCli?: number;
}): DetectedOrchestratorProfile[] {
	const limit = Math.max(1, params.maxPerCli ?? 4);
	const authIds = new Set(params.configured.profiles.filter((p) => p.authorized).map((p) => `${p.config.cli}:${p.config.model}`));
	const seen = new Set<string>();
	const detected: DetectedOrchestratorProfile[] = [];
	for (const cli of params.clis) {
		if (!cli.available) continue;
		const effort = params.defaultEffortOf?.(cli.name) ?? "auto";
		for (const model of params.modelsOf(cli.name).slice(0, limit)) {
			const key = `${cli.name}:${model}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const provider = providerOfConfig(cli.name, model);
			detected.push({
				id: key,
				cli: cli.name,
				provider,
				model,
				effort,
				accountKey: resolveAccountKey({ harness: cli.name, model, provider }),
				available: cli.available,
				clean: cli.clean,
				authorized: authIds.has(key),
				free: isFreeModelHint(model),
			});
		}
	}
	return detected;
}

/** Concise Spanish summary for `/enrutamiento` (explicitly states automatic switching is NOT active yet). */
export function formatRoutingSummary(
	config: OrchestratorRoutingConfig,
	detected: readonly DetectedOrchestratorProfile[],
	corruptError?: string,
): string {
	const modeLabel: Record<RoutingMode, string> = {
		manual: "manual (por defecto)",
		assisted: "asistida (solo propone, no cambia solo)",
		automatic: "automática (preferencia guardada; ejecución automática aún NO activada)",
	};
	const lines: string[] = [
		`Enrutamiento de orquestador: ${modeLabel[config.mode]}`,
		...(corruptError ? [`⚠ Archivo dañado (no sobrescrito): ${corruptError}`] : []),
		"Perfiles autorizados (orden de preferencia):",
		...(config.profiles.length > 0
			? config.profiles.map(
					(p, i) =>
						`  ${i + 1}. ${p.id} · ${p.authorized ? "autorizado" : "NO autorizado"} · ${p.config.cli} · ${p.provider ?? p.config.cli} · ${p.config.model} · ${p.config.effort} · cuota:${p.accountKey ?? "?"}${p.free ? " · gratis" : ""}`,
				)
			: ["  (ninguno autorizado todavía)"]),
		"Perfiles detectados (NO se autorizan automáticamente):",
		...(detected.length > 0
			? detected.slice(0, 12).map(
					(d) =>
						`  - ${d.cli} · ${d.model} · ${d.effort} · cuota:${d.accountKey} · ${d.authorized ? "ya autorizado" : "solo detectado"}${d.clean ? "" : " · sin cápsula limpia"}${d.free ? " · gratis" : ""}`,
				)
			: ["  (ninguno detectado)"]),
		"",
		"Uso: /enrutamiento · /enrutamiento manual|asistido|automatico (la conmutación automática real sigue desactivada).",
	];
	return lines.join("\n");
}

// ── Phase B habitual suggestions (read-only, NEVER auto-authorizes) & Phase C assisted proposal builder ──

export interface HabitualOrchestratorSuggestion {
	readonly cli: string;
	readonly model: string;
	readonly effort: string;
	readonly uses: number;
	/** Always false: historical usage NEVER implies automatic authorization. */
	readonly autoAuthorized: false;
}

/** Suggests orchestrator combinations seen in local turn records WITHOUT authorizing them. */
export function suggestHabitualOrchestrators(
	turns: readonly { readonly cli?: string; readonly model?: string; readonly effort?: string }[],
	configured: OrchestratorRoutingConfig,
	maxItems = 5,
): HabitualOrchestratorSuggestion[] {
	const authKeys = new Set(configured.profiles.filter((p) => p.authorized).map((p) => `${p.config.cli}:${p.config.model}:${p.config.effort}`));
	const counts = new Map<string, { cli: string; model: string; effort: string; uses: number }>();
	for (const t of turns) {
		if (!t.cli || !t.model) continue;
		const effort = t.effort ?? "auto";
		const key = `${t.cli}:${t.model}:${effort}`;
		if (authKeys.has(key)) continue;
		const prev = counts.get(key);
		if (prev) prev.uses += 1;
		else counts.set(key, { cli: t.cli, model: t.model, effort, uses: 1 });
	}
	return [...counts.values()]
		.sort((a, b) => b.uses - a.uses)
		.slice(0, Math.max(1, maxItems))
		.map((entry) => ({ ...entry, autoAuthorized: false as const }));
}

export interface AssistedQuotaProposalAction {
	readonly id: "continue" | "choose_other" | "wait" | "suspend";
	readonly label: string;
	readonly enabled: boolean;
}

export interface AssistedQuotaProposal {
	readonly title: string;
	readonly lines: readonly string[];
	readonly plan: OrchestratorSwitchPlan;
	readonly actions: readonly AssistedQuotaProposalAction[];
	/** Always built locally by PODA — zero calls to the exhausted orchestrator model. */
	readonly usedExhaustedModel: false;
}

/**
 * Phase C assisted proposal builder: constructs an actionable user proposal locally when a
 * provider hits confirmed quota exhaustion. Does NOT switch providers automatically.
 */
export function buildAssistedQuotaProposal(params: {
	readonly current: AuthorizedOrchestratorProfile;
	readonly window?: string;
	readonly failure: {
		readonly message?: string;
		readonly errorClass?: string;
		readonly httpStatus?: number;
		readonly cancelledByUser?: boolean;
		readonly isToolError?: boolean;
	};
	readonly profiles: readonly AuthorizedOrchestratorProfile[];
	readonly profileHealth?: ReadonlyMap<string, { readonly exhausted?: boolean; readonly available?: boolean; readonly quotaPct?: number | null }>;
	readonly activeAgentRunIds?: readonly string[];
	readonly reconciledOps?: readonly ReconcileResult[];
	readonly packet?: RecoveryPacket | null;
	readonly requiredConstraints?: readonly string[];
	readonly allowFree?: boolean;
}): AssistedQuotaProposal {
	const plan = planOrchestratorSwitch({
		mode: "assisted",
		current: params.current,
		failure: { ...params.failure, ...(params.window ? { window: params.window } : {}) },
		profiles: params.profiles,
		...(params.profileHealth ? { profileHealth: params.profileHealth } : {}),
		...(params.activeAgentRunIds ? { activeAgentRunIds: params.activeAgentRunIds } : {}),
		...(params.reconciledOps ? { reconciledOps: params.reconciledOps } : {}),
		...(params.packet !== undefined ? { packet: params.packet } : {}),
		...(params.requiredConstraints ? { requiredConstraints: params.requiredConstraints } : {}),
		...(params.allowFree !== undefined ? { allowFree: params.allowFree } : {}),
		persistBeforeSwitch: () => ({ ok: true }),
	});
	const next = plan.toProfile;
	const activeCount = plan.preservedRunIds.length;
	const uncertainCount = plan.uncertainOpIds.length;
	const windowLabel = params.window === "5h" ? "cinco horas" : params.window ? params.window : "cuota";
	const lines: string[] = [
		plan.failure.eligibleForAutoSwitch
			? `${params.current.config.model} agotó su cuota de ${windowLabel}.`
			: `Cambio no propuesto automáticamente (${plan.failure.kind}): ${plan.failure.reason}.`,
		...(next
			? [`Siguiente perfil autorizado: ${next.config.cli} · ${next.config.model} · ${next.config.effort}`]
			: ["Sin perfil alternativo autorizado disponible en este momento."]),
		"Estado de la tarea conservado.",
		...(activeCount > 0 ? [`${activeCount === 1 ? "Un agente sigue trabajando" : `${activeCount} agentes siguen trabajando`}.`] : []),
		...(uncertainCount > 0 ? [`${uncertainCount === 1 ? "Una operación necesita verificación" : `${uncertainCount} operaciones necesitan verificación`}.`] : []),
		...(plan.missingConstraints.length > 0 ? [`⚠ Faltan restricciones críticas en el paquete (${plan.missingConstraints.length}): cambio bloqueado.`] : []),
		...(params.packet?.completeness.told ?? []),
	];
	const actions: AssistedQuotaProposalAction[] = [
		{ id: "continue", label: next ? `Continuar con ${next.config.cli}` : "Continuar (sin alternativa)", enabled: Boolean(next && plan.missingConstraints.length === 0) },
		{ id: "choose_other", label: "Elegir otro", enabled: true },
		{ id: "wait", label: "Esperar", enabled: true },
		{ id: "suspend", label: "Suspender", enabled: true },
	];
	return {
		title: next ? `Propuesta asistida: ${next.config.cli} · ${next.config.model}` : "Cuota agotada · tarea conservada",
		lines,
		plan,
		actions,
		usedExhaustedModel: false,
	};
}

