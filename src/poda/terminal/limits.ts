/**
 * PODA terminal — plan, quota left and the user's ceiling per turn.
 *
 * Only free readings are used: cached quota or the free HTTPS endpoints that quota.ts already knows. No model is called
 * to measure. Credentials are never returned: at most the plan name those readers already know.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { QUOTA_CACHE_PATH, readJsonFile, writeJsonAtomic } from "../../json-file.js";
import { QUOTA_CACHE_TTL_MS, readClaudeLocalPlan, readClaudeOAuthQuota, readCodexLocalPlan, readHarnessQuota } from "../../quota.js";
import { resolveAccountKey } from "../../remediations.js";
import { canonicalHarnessName } from "../../session-policy.js";
import { quotaSource } from "../../slot-availability.js";
import type { ProviderQuotaReading } from "../../provider-quota.js";
import type { IduProfile, QuotaSnapshot } from "../../types.js";
import { within } from "./run-stop.js";

export const QUOTA_ACCOUNTS = ["claude", "codex", "commandcode", "antigravity"] as const;
export const QUOTA_LIMITS_VERSION = 1;
export const QUOTA_SAMPLES_VERSION = 1;
/** Cases of a slot needed before its median is said. */
export const MIN_QUOTA_CASES = 3;
/** A before reading older than this cannot isolate one delegation's spend. */
export const SAMPLE_MAX_AGE_MS = 60_000;
/** Two resets at most this far apart are the same reset. */
export const RESET_TOLERANCE_MS = 5 * 60_000;
/** The listing never waits longer than this for the accounts. */
export const QUOTA_LIST_TIMEOUT_MS = 3_000;

/** Where the count of one quota starts in a turn. */
interface TurnBaseline {
	readonly window: string;
	readonly remainingPercent: number;
	readonly resetsAt: string | null;
	readonly at: string;
	/** `start`: read as the turn started. `first`: the first reading there was, so what was used before it is not known. `renewed`: the window renewed, or went up, in the turn. */
	readonly from: "start" | "first" | "renewed";
}
interface TurnQuotaState {
	/** By quota group, not by account: Antigravity has two. */
	readonly baselines: Map<string, TurnBaseline>;
}
const TURN_STATES = new WeakMap<Map<string, number>, TurnQuotaState>();
function turnStateOf(accountSpend?: Map<string, number>): TurnQuotaState {
	if (!accountSpend) return { baselines: new Map() };
	let state = TURN_STATES.get(accountSpend);
	if (!state) {
		state = { baselines: new Map() };
		TURN_STATES.set(accountSpend, state);
	}
	return state;
}
function resetsCompatible(before: string | null, after: string | null): boolean {
	if (!before || !after) return true;
	const a = Date.parse(before);
	const b = Date.parse(after);
	if (Number.isFinite(a) && Number.isFinite(b)) return Math.abs(a - b) <= RESET_TOLERANCE_MS;
	return before === after;
}
/**
 * Whether a window renewed between two readings. The renewal of one that nobody has used yet slides with the clock: a real one is
 * due before the second reading, or moves by more than the time between both.
 */
export function renewedBetween(before: { readonly at: string; readonly resetsAt: string | null | undefined }, after: { readonly at: string; readonly resetsAt: string | null | undefined }): boolean {
	const renewsBefore = Date.parse(before.resetsAt ?? "");
	if (!Number.isFinite(renewsBefore)) return false;
	const readAt = Date.parse(after.at);
	if (renewsBefore <= readAt) return true;
	const renewsAfter = Date.parse(after.resetsAt ?? "");
	return Number.isFinite(renewsAfter) && Math.abs(renewsAfter - renewsBefore) > readAt - Date.parse(before.at) + RESET_TOLERANCE_MS;
}
function recentSnapshot(snapshot: QuotaSnapshot | null, now: number, started = false): boolean {
	if (!snapshot) return false;
	const captured = Date.parse(snapshot.capturedAt);
	if (!Number.isFinite(captured)) return false;
	const age = now - captured;
	// A reading taken just after the start is newer than the start itself.
	return started ? age <= SAMPLE_MAX_AGE_MS : age >= 0 && age <= SAMPLE_MAX_AGE_MS;
}

export interface QuotaReaderDeps {
	readonly home?: string;
	readonly now?: () => number;
	/** Injected reader for tests; by default only cached quota and free HTTPS are read. */
	readonly readQuota?: (account: string, fresh: boolean, now: number) => Promise<QuotaSnapshot | null>;
	/** Injected reader of one provider with its own key (Vercel, OpenCode Go…); by default, its free HTTPS endpoint. */
	readonly readProvider?: (provider: string, now: number) => Promise<ProviderQuotaReading | null>;
	readonly limitsPath?: string;
	readonly samplesPath?: string;
}

export interface QuotaSample {
	readonly at: string;
	readonly slot: string;
	readonly account: string;
	readonly harness?: string;
	readonly window: string;
	/** Percentage points lost in the short window during one delegation. Approximate: other uses count too. */
	readonly deltaPercent: number;
	readonly approximate: true;
}

export interface QuotaSampleStats {
	readonly cases: number;
	readonly medianPercent: number | null;
}

export interface ShortWindow {
	readonly meterId: string;
	readonly window: string;
	readonly remainingPercent: number;
	readonly resetsAt: string | null;
}

export interface QuotaWindowView {
	readonly meter: string;
	readonly window: string;
	readonly remainingPercent: number;
	readonly resetsInSeconds: number | null;
	readonly resetsAt: string | null;
}

export function quotaLimitsPath(home: string = getIduHome()): string {
	return join(home, "poda", "limits.json");
}

export function quotaSamplesPath(home: string = getIduHome()): string {
	return join(home, "poda", "quota-samples.json");
}

/** Path of the limit file; unit tests without an explicit home never read the real one. */
export function limitsPathFor(deps: QuotaReaderDeps = {}): string | null {
	if (deps.limitsPath) return deps.limitsPath;
	if (process.env.NODE_TEST_CONTEXT && !deps.home) return null;
	return quotaLimitsPath(deps.home);
}

export function samplesPathFor(deps: QuotaReaderDeps = {}): string | null {
	if (deps.samplesPath) return deps.samplesPath;
	if (process.env.NODE_TEST_CONTEXT && !deps.home) return null;
	return quotaSamplesPath(deps.home);
}

/** Account key for a CLI name or alias; null when it has no measurable account. */
export function limitAccountOf(raw: string): string | null {
	const name = canonicalHarnessName(raw.trim().toLowerCase());
	return (QUOTA_ACCOUNTS as readonly string[]).includes(name) ? name : null;
}

export function accountOfProfile(profile: Pick<IduProfile, "harness" | "model" | "provider">): string | null {
	return quotaSource(profile as IduProfile);
}

export function accountOfAgent(agent: { readonly account?: string | null; readonly harness: string; readonly model?: string }): string | null {
	if (agent.account) {
		const known = limitAccountOf(agent.account);
		if (known) return known;
		for (const account of QUOTA_ACCOUNTS) if (agent.account.startsWith(`${account}:`)) return account;
	}
	return accountOfProfile({ harness: agent.harness, model: agent.model ?? "", provider: "" });
}

export function accountOfOrchestrator(cli: string, model = ""): string | null {
	return limitAccountOf(cli) ?? accountOfProfile({ harness: cli, model, provider: "" });
}

/**
 * The quota that a model spends inside an account. Antigravity has two apart, Gemini and Claude/GPT, chosen as everywhere else in
 * idu-pi (`resolveAccountKey`). Null when the model does not say which: nobody may take one for the other.
 */
export function quotaGroup(account: string, model = ""): string | null {
	if (account !== "antigravity") return account;
	return /gemini|claude|sonnet|opus|haiku|gpt/i.test(model) ? resolveAccountKey({ harness: account, model }) : null;
}

/** Every quota of an account that `quotaGroup` can name. */
export const quotaGroupsOf = (account: string): readonly string[] => (account === "antigravity" ? ["antigravity:gemini-models", "antigravity:claude-and-gpt-models"] : [account]);

/** Whether two models may be spending the same quota: the same group, or one that nobody can tell inside the same account. */
function mayShareQuota(accountA: string | null, modelA: string | undefined, accountB: string | null, modelB: string | undefined): boolean {
	if (accountA === null || accountA !== accountB) return false;
	const [a, b] = [quotaGroup(accountA, modelA), quotaGroup(accountA, modelB)];
	return a === null || b === null || a === b;
}

export function orchestratorAccountFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
	return limitAccountOf(env.PODA_ORCH_ACCOUNT ?? "") ?? accountOfOrchestrator(env.PODA_ORCH_CLI ?? "", env.PODA_ORCH_MODEL ?? "");
}

function limitsIn(path: string): Record<string, unknown> | null {
	const file = readJsonFile<{ version?: unknown; limits?: unknown }>(path);
	return !file || file.version !== QUOTA_LIMITS_VERSION || !file.limits || typeof file.limits !== "object" || Array.isArray(file.limits) ? null : (file.limits as Record<string, unknown>);
}

/** The file is there and its ceilings cannot be read: none of them applies, and writing over it would lose them. */
export const quotaLimitsDamaged = (path: string | null): boolean => path !== null && existsSync(path) && limitsIn(path) === null;

export function readQuotaLimits(path: string | null = quotaLimitsPath()): Record<string, number> {
	return path ? ceilingsOf(limitsIn(path)) : {};
}

function ceilingsOf(file: Readonly<Record<string, unknown>> | null): Record<string, number> {
	if (!file) return {};
	const limits: Record<string, number> = {};
	for (const [raw, value] of Object.entries(file)) {
		const account = limitAccountOf(raw);
		if (account && typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100) limits[account] = value;
	}
	return limits;
}

export function writeQuotaLimits(limits: Readonly<Record<string, number>>, path: string = quotaLimitsPath()): void {
	writeJsonAtomic(path, { version: QUOTA_LIMITS_VERSION, limits });
}

/** Sets or clears the ceiling of an account. */
export function updateQuotaLimit(accountRaw: string, percent: number | null, path: string | null = quotaLimitsPath()): { readonly ok: boolean; readonly message: string } {
	const account = limitAccountOf(accountRaw);
	if (!account) return { ok: false, message: `Cuenta desconocida: ${accountRaw}. Cuentas: ${QUOTA_ACCOUNTS.join(", ")}.` };
	if (percent !== null && (!Number.isFinite(percent) || percent <= 0 || percent > 100)) return { ok: false, message: "El máximo debe ser un porcentaje mayor que 0 y hasta 100, o «no» para quitarlo." };
	if (!path) return { ok: false, message: "No pude guardar el límite." };
	// Read once: a file that could not be read a moment later would be written over as if it were empty.
	const saved = limitsIn(path);
	if (saved === null && existsSync(path)) return { ok: false, message: `No guardé el límite: el archivo de tus máximos está dañado (${path}) y guardarlo borraría los demás. Corrígelo o muévelo a otro sitio y repite la orden.` };
	const limits = ceilingsOf(saved);
	if (percent === null) delete limits[account];
	else limits[account] = percent;
	try {
		writeQuotaLimits(limits, path);
	} catch {
		return { ok: false, message: "No pude guardar el límite." };
	}
	return { ok: true, message: percent === null ? `Límite de ${account} quitado.` : `Límite de ${account}: ${percent}% de la ventana corta por turno.` };
}

async function defaultReadQuota(account: string, fresh: boolean, now: number): Promise<QuotaSnapshot | null> {
	if (process.env.NODE_TEST_CONTEXT) return null;
	try {
		if (account === "claude") {
			if (!fresh) {
				const cached = await readHarnessQuota("claude", { now });
				if (cached) return cached;
			}
			// Free HTTPS read of the OAuth usage endpoint; never `claude -p /usage`, which spends a model call.
			const oauth = await readClaudeOAuthQuota(now);
			if (oauth) return oauth;
			return fresh ? null : readHarnessQuota("claude", { now });
		}
		if (account === "codex" || account === "commandcode") return readHarnessQuota(account, { now, fresh });
		if (account === "antigravity") return readHarnessQuota("antigravity", { now });
	} catch {
		// Unreadable is said, never turned into zero.
	}
	return null;
}

export async function readAccountQuota(accountRaw: string, fresh: boolean, deps: QuotaReaderDeps = {}): Promise<QuotaSnapshot | null> {
	const account = limitAccountOf(accountRaw);
	if (!account) return null;
	const now = deps.now?.() ?? Date.now();
	try {
		return await (deps.readQuota ?? defaultReadQuota)(account, fresh, now);
	} catch {
		return null;
	}
}

/** Only the plan name: from the quota reading, or from local credentials that explicitly name it. */
export function planOf(accountRaw: string, snapshot: QuotaSnapshot | null, deps: QuotaReaderDeps = {}): string | null {
	const account = limitAccountOf(accountRaw);
	if (!account) return null;
	const reported = snapshot?.plan;
	if (typeof reported === "string" && reported.trim()) return reported.trim();
	// Unit tests never read the real home: the plan is taken from their injected snapshot.
	if (process.env.NODE_TEST_CONTEXT) return null;
	if (account === "claude") return readClaudeLocalPlan();
	if (account === "codex") return readCodexLocalPlan();
	return null;
}

export function quotaWindowViews(snapshot: QuotaSnapshot | null): QuotaWindowView[] {
	if (!snapshot || snapshot.unknownReason || !snapshot.meters || typeof snapshot.meters !== "object") return [];
	const views: QuotaWindowView[] = [];
	for (const meter of Object.values(snapshot.meters)) {
		if (!meter || typeof meter !== "object" || !meter.windows || typeof meter.windows !== "object") continue;
		for (const [window, value] of Object.entries(meter.windows)) {
			const remainingPercent: unknown = value?.remainingPercent;
			if (typeof remainingPercent !== "number" || !Number.isFinite(remainingPercent)) continue;
			views.push({ meter: meter.label || meter.id || "plan", window, remainingPercent, resetsInSeconds: value.resetsInSeconds ?? null, resetsAt: value.resetsAt ?? null });
		}
	}
	return views;
}

/** Compact quota reading of one account, for the ledger: what is left, when it was read and when it renews. */
export interface PodaQuotaReading {
	readonly at: string;
	/** Percentage left in each window the provider gives (5h, week, month…). */
	readonly windows: Readonly<Record<string, number | null>>;
	/** When each window renews, for those that say it. */
	readonly resets?: Readonly<Record<string, string>>;
	/** Balance of an account that pays by use, as the provider gives it. */
	readonly balance?: { readonly unit: "usd" | "credits"; readonly remaining: number | null; readonly used: number | null };
}

/**
 * The reading as it is kept in a record; null when the snapshot said nothing usable. With `meterId`, only that meter: one CLI
 * can hold several apart, such as Gemini and Claude/GPT in Antigravity.
 */
export function quotaReadingOf(snapshot: QuotaSnapshot | null | undefined, meterId?: string): PodaQuotaReading | null {
	if (!snapshot || snapshot.unknownReason) return null;
	if (typeof snapshot.capturedAt !== "string" || !Number.isFinite(Date.parse(snapshot.capturedAt))) return null;
	const only = meterId !== undefined ? snapshot.meters?.[meterId] : undefined;
	if (meterId !== undefined && !only) return null;
	const views = quotaWindowViews(only ? { ...snapshot, meters: { [meterId!]: only } } : snapshot);
	if (views.length === 0) return null;
	const multi = new Set(views.map((view) => view.meter)).size > 1;
	const windows: Record<string, number | null> = {};
	const resets: Record<string, string> = {};
	for (const view of views) {
		const key = multi ? `${view.meter}.${view.window}` : view.window;
		windows[key] = Math.round(view.remainingPercent * 100) / 100;
		if (view.resetsAt) resets[key] = view.resetsAt;
	}
	return { at: snapshot.capturedAt, windows, ...(Object.keys(resets).length > 0 ? { resets } : {}) };
}

/** The short window of a reading of one quota, by the same rule as `shortWindowOf`. */
export function shortWindowOfReading(reading: PodaQuotaReading | null | undefined): { readonly window: string; readonly remainingPercent: number; readonly resetsAt: string | null } | null {
	const known = Object.entries(reading?.windows ?? {}).flatMap(([window, left]) => (typeof left === "number" && Number.isFinite(left) ? [{ window, remainingPercent: left, resetsAt: reading!.resets?.[window] ?? null }] : []));
	return known.find((entry) => SHORT_WINDOW.test(entry.window)) ?? known.find((entry) => entry.window !== "week") ?? known[0] ?? null;
}

/** The readings that the screen took as the turn started, as it hands them to `idu_do`. Anything else in them is left out. */
export function turnStartOf(raw: string | null | undefined): Readonly<Record<string, PodaQuotaReading>> {
	if (!raw) return {};
	try {
		const found = JSON.parse(raw) as Record<string, Partial<PodaQuotaReading> | null>;
		return Object.fromEntries(Object.entries(found).filter((entry): entry is [string, PodaQuotaReading] => typeof entry[1]?.at === "string" && Number.isFinite(Date.parse(entry[1].at)) && typeof entry[1].windows === "object" && entry[1].windows !== null));
	} catch {
		return {};
	}
}

/** Whether a reading was taken fresh around `atMs` (no more than a minute old, never from the future). */
export function freshQuotaReading(reading: PodaQuotaReading | null | undefined, atMs: number, maxAgeMs = SAMPLE_MAX_AGE_MS): boolean {
	if (!reading) return false;
	const captured = Date.parse(reading.at);
	if (!Number.isFinite(captured)) return false;
	const age = atMs - captured;
	return age >= 0 && age <= maxAgeMs;
}

/**
 * The last reading of an account that is already in PODA's quota cache (written by limits.ts or info.ts):
 * a file read only, never a new network read. Null in unit tests without an explicit path. A group such as
 * `antigravity:gemini-models` gives only its own quota.
 */
export function cachedQuotaReading(groupRaw: string, options: { readonly cachePath?: string } = {}): PodaQuotaReading | null {
	const [accountRaw, meter] = groupRaw.split(":") as [string, string?];
	const account = limitAccountOf(accountRaw);
	if (!account) return null;
	const cachePath = options.cachePath ?? (process.env.NODE_TEST_CONTEXT ? null : QUOTA_CACHE_PATH);
	if (!cachePath) return null;
	const file = readJsonFile<{ readonly version?: unknown; readonly snapshots?: unknown }>(cachePath);
	if (!file || file.version !== 1 || !Array.isArray(file.snapshots)) return null;
	let best: QuotaSnapshot | null = null;
	let bestAt = Number.NEGATIVE_INFINITY;
	for (const raw of file.snapshots) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const snapshot = raw as QuotaSnapshot;
		if (snapshot.unknownReason || typeof snapshot.harness !== "string") continue;
		const harness = limitAccountOf(snapshot.harness) ?? snapshot.harness;
		if (harness !== account) continue;
		const at = Date.parse(snapshot.capturedAt);
		if (!Number.isFinite(at) || at <= bestAt) continue;
		best = snapshot;
		bestAt = at;
	}
	return quotaReadingOf(best, meter);
}

const SHORT_WINDOW = /^(?:5h|session)$|5\s*h|five[\s-]*hour|session/i;

function meterForModel(meters: readonly NonNullable<QuotaSnapshot["meters"][string]>[], model: string | undefined): (typeof meters)[number] | null {
	if (meters.length <= 1) return meters[0] ?? null;
	const raw = (model ?? "").toLowerCase();
	if (!raw.trim()) return null;
	const tokens = new Set<string>();
	for (const token of raw.split(/[^a-z0-9]+/)) if (token.length >= 3) tokens.add(token);
	if (/claude|sonnet|opus|haiku/.test(raw)) tokens.add("claude");
	if (raw.includes("gemini")) tokens.add("gemini");
	if (raw.includes("gpt")) tokens.add("gpt");
	let best: { meter: (typeof meters)[number]; score: number } | null = null;
	let tie = false;
	for (const meter of meters) {
		const text = `${meter.id ?? ""} ${meter.label ?? ""}`.toLowerCase();
		let score = 0;
		for (const token of tokens) if (text.includes(token)) score += token.length;
		if (score <= 0) continue;
		if (!best || score > best.score) {
			best = { meter, score };
			tie = false;
		} else if (score === best.score) {
			tie = true;
		}
	}
	return best && !tie ? best.meter : null;
}

/** The short window (5h/session, else the shortest) with a known percentage. With several meters, the slot model's meter. */
export function shortWindowOf(snapshot: QuotaSnapshot | null, model?: string): ShortWindow | null {
	if (!snapshot || snapshot.unknownReason || !snapshot.meters || typeof snapshot.meters !== "object") return null;
	const meters = Object.values(snapshot.meters).filter((meter) => meter && typeof meter === "object" && meter.windows && typeof meter.windows === "object");
	if (meters.length === 0) return null;
	const chosen = meterForModel(meters, model);
	if (!chosen) return null;
	const candidates: ShortWindow[] = [];
	for (const [window, value] of Object.entries(chosen.windows)) {
		const remaining: unknown = value?.remainingPercent;
		if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
		candidates.push({ meterId: chosen.id ?? "plan", window, remainingPercent: remaining, resetsAt: value.resetsAt ?? null });
	}
	if (candidates.length === 0) return null;
	return (
		candidates.find((entry) => SHORT_WINDOW.test(entry.window)) ??
		candidates.find((entry) => SHORT_WINDOW.test(entry.meterId)) ??
		candidates.sort((a, b) => (a.window === "week" ? 1 : 0) - (b.window === "week" ? 1 : 0))[0]!
	);
}

export function readQuotaSamples(path: string | null = quotaSamplesPath()): QuotaSample[] {
	if (!path) return [];
	const file = readJsonFile<{ version?: unknown; samples?: unknown }>(path);
	if (!file || file.version !== QUOTA_SAMPLES_VERSION || !Array.isArray(file.samples)) return [];
	return file.samples.flatMap((entry): QuotaSample[] => {
		if (!entry || typeof entry !== "object") return [];
		const sample = entry as Partial<QuotaSample>;
		if (
			typeof sample.at !== "string" ||
			typeof sample.slot !== "string" ||
			typeof sample.account !== "string" ||
			typeof sample.window !== "string" ||
			typeof sample.deltaPercent !== "number" ||
			!Number.isFinite(sample.deltaPercent)
		) return [];
		return [{
			at: sample.at,
			slot: sample.slot,
			account: sample.account,
			...(typeof sample.harness === "string" ? { harness: sample.harness } : {}),
			window: sample.window,
			deltaPercent: sample.deltaPercent,
			approximate: true,
		}];
	});
}

export function recordQuotaSample(sample: Omit<QuotaSample, "at" | "approximate"> & { readonly at?: string }, path: string | null = quotaSamplesPath()): void {
	if (!path) return;
	try {
		const samples = readQuotaSamples(path);
		samples.push({ ...sample, at: sample.at ?? new Date().toISOString(), approximate: true });
		while (samples.length > 4_000) samples.shift();
		writeJsonAtomic(path, { version: QUOTA_SAMPLES_VERSION, samples });
	} catch {
		// A sample that cannot be saved never fails a delegation.
	}
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function sampleStats(samples: readonly QuotaSample[], slot: string, filter: { readonly account?: string; readonly window?: string } = {}): QuotaSampleStats {
	const values = samples
		.filter((sample) => sample.slot === slot && (!filter.account || sample.account === filter.account) && (!filter.window || sample.window === filter.window))
		.map((sample) => sample.deltaPercent);
	return { cases: values.length, medianPercent: values.length >= MIN_QUOTA_CASES ? Math.round(median(values) * 10) / 10 : null };
}

/** Measures one delegation before and after, stores the approximate difference and adds it to this turn's account spend. */
export async function measureDelegation(params: {
	readonly slot: string;
	readonly account: string;
	readonly harness?: string;
	readonly model?: string;
	readonly before: QuotaSnapshot | null;
	readonly deps?: QuotaReaderDeps;
	readonly accountSpend?: Map<string, number>;
	/** True when another delegation of the same account overlapped this one. */
	readonly concurrent?: boolean;
	/** When the delegation started: the before reading must be fresh then, not when it ended. */
	readonly startedAt?: number;
	/** The reading after it, when the caller already took it: the account is not asked twice. */
	readonly after?: QuotaSnapshot | null;
}): Promise<number | null> {
	const before = shortWindowOf(params.before, params.model);
	if (!before) return null;
	const after = params.after !== undefined ? params.after : await within(readAccountQuota(params.account, true, params.deps), QUOTA_LIST_TIMEOUT_MS);
	if (!after) return null;
	const afterShort = shortWindowOf(after, params.model);
	if (!afterShort || afterShort.meterId !== before.meterId || afterShort.window !== before.window) return null;
	if (!resetsCompatible(before.resetsAt, afterShort.resetsAt)) return null;
	const delta = before.remainingPercent - afterShort.remainingPercent;
	if (!Number.isFinite(delta) || delta < 0) return null;
	const now = params.deps?.now?.() ?? Date.now();
	const started = params.startedAt !== undefined;
	const freshAt = params.startedAt ?? now;
	const state = turnStateOf(params.accountSpend);
	const group = quotaGroup(params.account, params.model) ?? params.account;
	if (params.accountSpend && params.before && recentSnapshot(params.before, freshAt, started) && !state.baselines.has(group)) {
		state.baselines.set(group, { window: before.window, remainingPercent: before.remainingPercent, resetsAt: before.resetsAt, at: params.before.capturedAt, from: "first" });
	}
	if (!params.concurrent && recentSnapshot(params.before, freshAt, started)) {
		recordQuotaSample(
			{
				slot: params.slot,
				account: params.account,
				...(params.harness ? { harness: params.harness } : {}),
				window: before.window,
				deltaPercent: Math.round(delta * 100) / 100,
			},
			(samplesPathFor(params.deps) ?? quotaSamplesPath(params.deps?.home)),
		);
	}
	if (params.accountSpend && !params.concurrent) params.accountSpend.set(group, (params.accountSpend.get(group) ?? 0) + delta);
	return delta;
}

/** Up to two agents that surely spend another quota: of the same role or, without one, of work. */
function alternativesFor(params: Pick<Parameters<typeof checkAccountLimit>[0], "agents" | "slot" | "model"> & { readonly account: string }): string[] {
	const roleOf = (slot: string): string => slot.toLowerCase().replace(/-\d+$/, "");
	const others = params.agents.filter((agent) => !mayShareQuota(params.account, params.model, accountOfAgent(agent), agent.model));
	const same = others.filter((agent) => roleOf(agent.slot) === roleOf(params.slot));
	return (same.length > 0 ? same : others.filter((agent) => roleOf(agent.slot) === "work")).slice(0, 2).map((agent) => agent.slot);
}

function alternativesText(alternatives: readonly string[]): string {
	return alternatives.length > 0 ? `Use ${alternatives.join(" or ")} on another account instead.` : "No work-* slot on another account is available.";
}

/** An agent that the user named and whose quota reached their maximum: only they can let that run start. */
export interface PodaLimitRefusal {
	readonly slot: string;
	readonly account: string;
	readonly window: string;
	readonly used: number;
	readonly max: number;
	readonly alternatives: readonly string[];
	/** The window with nothing left, by the reading of now: an exception would not make it work. */
	readonly exhausted?: string;
}

/** Whether a new delegation would exceed the turn ceiling of its account. Never throws. */
export async function checkAccountLimit(params: {
	readonly account: string | null;
	readonly slot: string;
	readonly model?: string;
	readonly agents: readonly { readonly slot: string; readonly harness: string; readonly model?: string; readonly account?: string | null }[];
	readonly namedSlots?: readonly string[];
	readonly deps?: QuotaReaderDeps;
	readonly accountSpend?: Map<string, number>;
	/** Slots already running on this account right now. */
	readonly inFlightSlots?: readonly string[];
	/** How long the reading may take; defaults to QUOTA_LIST_TIMEOUT_MS. */
	readonly timeoutMs?: number;
	/** What the screen read as the turn started, by quota group. Without it the count starts at the first reading of the turn. */
	readonly turnStart?: Readonly<Record<string, PodaQuotaReading>>;
	/** Spends the exception that the user gave for this slot, if any. Only asked when it would be blocked. */
	readonly takeException?: () => boolean;
}): Promise<{ readonly blocked: boolean; readonly message?: string; readonly refusal?: PodaLimitRefusal; readonly unreadable?: string; readonly before: QuotaSnapshot | null }> {
	if (!params.account) return { blocked: false, before: null };
	const limits = readQuotaLimits(limitsPathFor(params.deps));
	const max = limits[params.account];
	const before = (await within(readAccountQuota(params.account, max !== undefined, params.deps), params.timeoutMs ?? QUOTA_LIST_TIMEOUT_MS)) ?? null;
	if (max === undefined) return { blocked: false, before };
	const now = params.deps?.now?.() ?? Date.now();
	const unreadable = `${params.account} quota could not be read; the ${max}%/turn limit was not enforced`;
	// A cached stale reading is not a usable start of the turn: treat it as unreadable, never as spend.
	if (!recentSnapshot(before, now)) return { blocked: false, before: null, unreadable };
	const short = shortWindowOf(before, params.model);
	if (!short) return { blocked: false, before, unreadable };
	const named = (params.namedSlots ?? []).some((slot) => slot.toLowerCase() === params.slot.toLowerCase());
	const state = turnStateOf(params.accountSpend);
	const group = quotaGroup(params.account, params.model) ?? params.account;
	let spent = 0;
	let baseline = state.baselines.get(group);
	// The reading of the start may arrive after the first check: it still goes before any other.
	if (!baseline || baseline.from === "first") {
		const reading = params.turnStart?.[group];
		const start = shortWindowOfReading(reading);
		if (reading && start) state.baselines.set(group, (baseline = { ...start, at: reading.at, from: "start" }));
	}
	const difference = baseline && baseline.window === short.window && !renewedBetween(baseline, { at: before!.capturedAt, resetsAt: short.resetsAt }) ? baseline.remainingPercent - short.remainingPercent : Number.NaN;
	if (Number.isFinite(difference) && difference >= 0) spent = difference;
	else state.baselines.set(group, (baseline = { window: short.window, remainingPercent: short.remainingPercent, resetsAt: short.resetsAt, at: before!.capturedAt, from: baseline ? "renewed" : "first" }));
	const partial = baseline!.from === "first" ? " Counted from the first quota reading of this turn, not from its start." : baseline!.from === "renewed" ? " Counted from when that window renewed in this turn." : "";
	// What those at work may still use is a guess: it does not hold back an agent that the user named, only what was measured does.
	const activeSlots = named ? [] : (params.inFlightSlots ?? []);
	const alternatives = alternativesFor({ ...params, account: params.account });
	let projected = spent;
	if (activeSlots.length > 0) {
		const samples = readQuotaSamples(samplesPathFor(params.deps));
		for (const activeSlot of activeSlots) {
			const stats = sampleStats(samples, activeSlot, { account: params.account, window: short.window });
			if (stats.medianPercent === null) {
				if (params.takeException?.()) return { blocked: false, before };
				return {
					blocked: true,
					before,
					message: `${params.account} already has ${activeSlot} running and there is no median to estimate it this turn (only one delegation at a time on that account); not starting ${params.slot}. ${alternativesText(alternatives)}`,
				};
			}
			projected += stats.medianPercent;
		}
	}
	if (projected < max || params.takeException?.()) return { blocked: false, before };
	const shown = Math.round(projected * 10) / 10;
	const exhausted = viewsByMeter(before)
		.find(({ id }) => id === short.meterId)
		?.views.find((view) => view.remainingPercent <= 0 && !(Date.parse(view.resetsAt ?? "") <= now))?.window;
	return {
		blocked: true,
		before,
		message: `${params.account} already used ~${shown}% of its short quota window this turn (limit ${max}%/turn); not starting ${params.slot}. ${alternativesText(alternatives)}${partial}`,
		...(named ? { refusal: { slot: params.slot, account: params.account, window: short.window, used: shown, max, alternatives, ...(exhausted ? { exhausted } : {}) } } : {}),
	};
}

/** The windows of a snapshot, apart for each quota it holds: two of them are never one figure. */
function viewsByMeter(snapshot: QuotaSnapshot | null): { readonly id: string; readonly views: readonly QuotaWindowView[] }[] {
	if (!snapshot?.meters) return [];
	return Object.entries(snapshot.meters).flatMap(([id, meter]) => {
		const views = quotaWindowViews({ ...snapshot, meters: { [id]: meter } });
		return views.length > 0 ? [{ id, views }] : [];
	});
}

function spanText(ms: number): string {
	const minutes = Math.floor(Math.max(0, ms) / 60_000);
	if (minutes < 1) return "<1 min";
	if (minutes < 60) return `${minutes} min`;
	return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 1440)} d`;
}

const METER_NAMES: Readonly<Record<string, string>> = { "gemini-models": "Gemini", "claude-and-gpt-models": "Claude y GPT" };
const WINDOW_NAMES: Readonly<Record<string, string>> = { week: "semana", month: "mes" };

/** One window as the user reads it. A renewal since the reading makes it unknown, which is not the same as exhausted. */
function windowText(view: QuotaWindowView, now: number, ageMs: number): string {
	const name = WINDOW_NAMES[view.window] ?? view.window;
	const renews = Date.parse(view.resetsAt ?? "");
	if (Number.isFinite(renews) && renews <= now) return `${name} sin dato (se renovó después de la lectura)`;
	const when = Number.isFinite(renews) ? ` (se renueva en ${spanText(renews - now)})` : "";
	if (view.remainingPercent > 0) return `${name} ${Math.round(view.remainingPercent)}%${when}`;
	return when || ageMs < QUOTA_CACHE_TTL_MS ? `${name} agotada, 0%${when}` : `${name} 0% en esa lectura, sin saber si se renovó`;
}

/** The same for the orchestrator: short, with the quotas of one account apart and nothing taken as left from before a renewal. */
function windowLine(snapshot: QuotaSnapshot | null, timedOut = false, now = Date.now()): string {
	const meters = viewsByMeter(snapshot);
	if (meters.length === 0) return timedOut ? "sin lectura de cuota (no respondió a tiempo)" : snapshot?.unknownReason ? "no se pudo leer la cuota" : "sin lectura de cuota";
	const age = now - Date.parse(snapshot!.capturedAt);
	const left = (view: QuotaWindowView): string => (Date.parse(view.resetsAt ?? "") <= now ? `${view.window} unknown (renewed since)` : `${view.window} ${Math.round(view.remainingPercent)}%`);
	return `${meters.map(({ id, views }) => `${meters.length > 1 ? `${id}: ` : ""}${views.map(left).join(" · ")}`).join(" | ")}${age >= QUOTA_CACHE_TTL_MS ? ` (read ${spanText(age)} ago)` : ""}`;
}

async function readForList(account: string, deps: QuotaReaderDeps): Promise<{ readonly snapshot: QuotaSnapshot | null; readonly timedOut: boolean }> {
	let timer: NodeJS.Timeout | null = null;
	let timedOut = false;
	const read = readAccountQuota(account, false, deps);
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => {
			timedOut = true;
			resolve(null);
		}, QUOTA_LIST_TIMEOUT_MS);
	});
	try {
		const snapshot = await Promise.race([read, timeout]);
		return { snapshot, timedOut };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** `/limite`: plan, remaining quota per window, ceiling and approximate median per slot. */
export async function quotaLimitsReport(options: {
	readonly workingDir?: string;
	readonly agents?: readonly { readonly slot: string; readonly harness: string; readonly model?: string; readonly account?: string | null }[];
	readonly orchestratorAccount?: string | null;
	readonly deps?: QuotaReaderDeps;
} = {}): Promise<string> {
	const deps = options.deps ?? {};
	const limits = readQuotaLimits(limitsPathFor(deps));
	const slotAccounts = new Map<string, string>();
	for (const agent of options.agents ?? []) {
		const account = accountOfAgent(agent);
		if (account) slotAccounts.set(agent.slot, account);
	}
	if (slotAccounts.size === 0 && options.workingDir) {
		try {
			const { resolveEffectiveFleet } = await import("../../fleets.js");
			const { config } = resolveEffectiveFleet({ workingDir: options.workingDir });
			for (const [slot, profile] of Object.entries(config.profiles)) {
				const account = accountOfProfile(profile);
				if (account) slotAccounts.set(slot, account);
			}
		} catch {
			// No fleet: the four known accounts are still shown.
		}
	}
	const orchestrator = options.orchestratorAccount ? limitAccountOf(options.orchestratorAccount) : null;
	const known = new Set<string>([...QUOTA_ACCOUNTS, ...Object.keys(limits), ...slotAccounts.values(), ...(orchestrator ? [orchestrator] : [])]);
	const accounts = [...known].sort((a, b) => QUOTA_ACCOUNTS.indexOf(a as (typeof QUOTA_ACCOUNTS)[number]) - QUOTA_ACCOUNTS.indexOf(b as (typeof QUOTA_ACCOUNTS)[number]));
	const readings = await Promise.all(accounts.map((account) => readForList(account, deps)));
	const lines: string[] = [];
	for (let index = 0; index < accounts.length; index++) {
		const account = accounts[index]!;
		const { snapshot, timedOut } = readings[index]!;
		const plan = planOf(account, snapshot, deps);
		const max = limits[account];
		const now = deps.now?.() ?? Date.now();
		const meters = viewsByMeter(snapshot);
		const age = now - Date.parse(snapshot?.capturedAt ?? "");
		const read = meters.length > 0 ? `leída hace ${spanText(age)}` : `cuota desconocida: ${timedOut ? "no respondió a tiempo" : snapshot?.unknownReason ? "no se pudo leer" : "sin lectura"}`;
		lines.push(`  ${account.padEnd(12)} plan ${plan ?? "desconocido"} · ${max === undefined ? "sin máximo" : `máximo ${max}% de la ventana corta por turno`} · ${read}${account === orchestrator ? " · la usa el orquestador" : ""}`);
		for (const { id, views } of meters) lines.push(`${" ".repeat(15)}${meters.length > 1 ? `${METER_NAMES[id] ?? id}: ` : ""}${views.map((view) => windowText(view, now, age)).join(" · ")}`);
	}
	if (slotAccounts.size > 0) {
		const samples = readQuotaSamples(samplesPathFor(deps));
		const perRun: string[] = [];
		for (const [slot, account] of [...slotAccounts].sort(([a], [b]) => a.localeCompare(b))) {
			const stats = sampleStats(samples, slot, { account });
			if (stats.medianPercent === null) continue;
			perRun.push(`  ${slot.padEnd(12)} ~${stats.medianPercent.toFixed(1)} %/ejecución (mediana de ${stats.cases} casos, aproximado)`);
		}
		if (perRun.length > 0) lines.push("", "Gasto medido por ejecución (aproximado; otros usos simultáneos cuentan):", ...perRun);
	}
	lines.push(
		"",
		"Qué hace un máximo (`/limite <cuenta> <porcentaje>` o `no`):",
		"  Orquestador  PODA te avisa una vez por turno. Al orquestador nunca lo detiene.",
		"  Agentes      `idu_do` no arranca otro agente si la cuenta ya bajó el máximo en el turno, ni dos a la vez si no sabe cuánto",
		"               suele gastar el primero. No corta los que ya trabajan.",
		"               Nombrar a uno no levanta el máximo: si lo alcanzó, PODA te avisa y `/limite permitir <agente>` lo deja",
		"               arrancar una sola vez en ese turno.",
		"  Cómo se mide La baja de la ventana corta desde el inicio del turno, de toda la cuenta: orquestador, agentes, sugerencias",
		"               y lo que uses fuera de PODA. Sin lectura al inicio, desde la primera del turno: es parcial y se dice.",
		"  Límites      No es un tope estricto: lo que ya está en marcha puede pasarlo. Sin una lectura de hace menos de un minuto no",
		"               se aplica; Antigravity solo contesta a través de un modelo, así que casi nunca la tiene.",
	);
	return ["LÍMITE POR TURNO", ...lines].join("\n");
}

/** Brief lines for the `idu_do` listing: one per measurable account, with plan, remaining, ceiling and shared slots. */
export async function quotaAccountLines(
	agents: readonly { readonly slot: string; readonly harness: string; readonly model?: string; readonly account?: string | null }[],
	options: { readonly orchestratorAccount?: string | null; readonly deps?: QuotaReaderDeps } = {},
): Promise<string[]> {
	const deps = options.deps ?? {};
	const limits = readQuotaLimits(limitsPathFor(deps));
	const byAccount = new Map<string, string[]>();
	for (const agent of agents) {
		const account = accountOfAgent(agent);
		if (!account) continue;
		byAccount.set(account, [...(byAccount.get(account) ?? []), agent.slot]);
	}
	const orchestrator = options.orchestratorAccount ? limitAccountOf(options.orchestratorAccount) : null;
	if (orchestrator && !byAccount.has(orchestrator)) byAccount.set(orchestrator, []);
	const accounts = [...byAccount.keys()].sort((a, b) => QUOTA_ACCOUNTS.indexOf(a as (typeof QUOTA_ACCOUNTS)[number]) - QUOTA_ACCOUNTS.indexOf(b as (typeof QUOTA_ACCOUNTS)[number]));
	const readings = await Promise.all(accounts.map((account) => readForList(account, deps)));
	const lines: string[] = [];
	for (let index = 0; index < accounts.length; index++) {
		const account = accounts[index]!;
		const { snapshot, timedOut } = readings[index]!;
		const plan = planOf(account, snapshot, deps);
		const parts = [`plan ${plan ?? "desconocido"}`, windowLine(snapshot, timedOut, deps.now?.())];
		const max = limits[account];
		if (max !== undefined) parts.push(`max ${max}%/turn`);
		if (options.orchestratorAccount === account) {
			const slots = byAccount.get(account) ?? [];
			parts.push(slots.length > 0 ? `same account as orchestrator: ${slots.join(", ")}` : "same account as orchestrator");
		}
		lines.push(`Account ${account} · ${parts.join(" · ")}`);
	}
	return lines;
}
