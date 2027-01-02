/**
 * PODA Core — its agents beside those of the fleet, behind the same door that `idu_do` already uses.
 *
 * Off, it gives back the very port it was given. On, it only answers for its own agents, which are asked for by their whole name: every
 * other call goes on to the port of the fleet with the arguments it came with.
 */
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../terminal/agents.js";
import type { PodaRunOutcome } from "../terminal/delegations.js";
import { accountInput, accountOutput } from "../terminal/token-accounting.js";
import { detectDataFloor, higherTier } from "../../data-tiers.js";
import type { DataTier } from "../../types.js";
import { CORE_HARNESS, PLAN_ALIAS, readCoreConfig, type CoreAgentProfile, type CoreConfig } from "./config.js";
import { unknown, type CoreEvidence, type CoreOutcome, type CorePlan, type CoreRequest, type CoreResult, type CoreRun, type CoreStart } from "./contract.js";
import { newRunId } from "./journal.js";
import { Places } from "./places.js";
import { noRoom, runPlan, type CorePlanStart, type PlannedStep } from "./plan-runner.js";
import { PlanError, readPlan, type PlanSpec, type PlanStep } from "./plan-spec.js";
import { CorePlanner, modelLabel } from "./planner.js";
import { watchTree } from "./tree-seen.js";

export interface CoreApiStart extends CoreStart {
	readonly profile: CoreAgentProfile;
	/** Only for the request to the provider: never in an event, a log or a message. */
	readonly key: string;
	/** Scopes that the user took away from the task, asked again at each use; null when the task cannot be read. */
	readonly withdrawn: () => readonly string[] | null;
	/** What other runs found, that this one works with: their words, and where they had read it. */
	readonly given?: readonly { readonly from: string; readonly text: string; readonly evidence: readonly CoreEvidence[] }[];
	/** It only concludes from what it is given: no tools, in one request. */
	readonly closing?: boolean;
	/** Its name, when whoever starts it has to write it down before. */
	readonly runId?: string;
	/** Takes out what must not be seen beside its own key, as the keys of the others that work with it. */
	readonly hide?: (text: string) => string;
	/** A cancellation that can be observed synchronously, even while this process is preparing: e.g. a marker written by the parent. */
	readonly cancelled?: () => boolean;
}
export type CoreApiEngine = (input: CoreApiStart) => CoreRun;

export interface PodaCoreOptions {
	readonly engine: CoreApiEngine;
	readonly config?: () => CoreConfig;
	readonly env?: NodeJS.ProcessEnv;
	readonly withdrawn?: () => readonly string[] | null;
	/** Where plans keep their record. Another one in tests. */
	readonly journalDir?: string;
	/** Who does a plan. By default, here, each step with `engine`, which then has to work here too: a step that could not be ended is not looked at. */
	readonly plans?: (input: CorePlanStart) => CoreRun;
	/** The least level of data of a project, by what the user set for it and not by what the work says. */
	readonly floorOf?: (workingDir: string) => DataTier | undefined;
}

const BROKEN = "core.error";
/** The agents of a plan are listed by themselves, each with its model, and the plan names one in every step. */
const PLAN_MODEL = "el de cada paso";
const OUTCOMES: Readonly<Record<CoreOutcome, PodaRunOutcome>> = { finished: "finished", incomplete: "incomplete", failed: "failed", refused: "not_started", cancelled: "stopped", uncertain: "unknown" };

/** The answer in the terms of the port. One that never reached its provider has no run: it spent nothing and keeps its place in the turn. */
export function coreReply(result: CoreResult, model: string): PodaAgentReply {
	const { account } = result;
	// A plan that goes on may find all of it done: it asked nobody for anything, and it did end.
	// Nor did one that had no budget for the rest, and what it has is worth reading.
	const ran = result.started || result.outcome === "finished" || (result.outcome === "incomplete" && result.resolved.alias === PLAN_ALIAS && result.logPath !== undefined);
	return {
		ok: !result.unconfirmed && (result.outcome === "finished" || (ran && result.outcome === "incomplete" && result.text !== "")),
		text: result.text,
		slot: result.resolved.alias,
		harness: CORE_HARNESS,
		model,
		sessionId: ran ? result.runId : null,
		durationMs: result.durationMs,
		tokens: account ? { input: accountInput(account), output: accountOutput(account) } : null,
		account: account && result.accountPartial ? { ...account, partial: true } : account,
		notes: result.notes,
		own: result.notes,
		...(result.observed.model.known ? { reportedModel: result.observed.model.value } : {}),
		...(result.logPath ? { logPath: result.logPath } : {}),
		delivered: [],
		runId: ran ? result.runId : null,
		outcome: result.unconfirmed ? "unknown" : ran || result.outcome === "cancelled" ? OUTCOMES[result.outcome] : "not_started",
		...(result.unconfirmed ? { stop: "unconfirmed" as const } : result.outcome === "cancelled" ? { stop: "stopped" as const } : {}),
		...(result.errorClass ? { errorClass: result.errorClass } : {}),
		...(result.failureOrigin ? { failureOrigin: result.failureOrigin } : {}),
		...(result.partial ? { partial: result.partial } : {}),
		...(result.canFollow !== undefined ? { canFollow: result.canFollow } : {}),
	};
}

function callOf(run: CoreRun, model: string): PodaAgentCall {
	const done = run.done.then((result) => coreReply(result, model));
	return {
		cancel: () => run.cancel(),
		done,
		started: Promise.resolve(run.id),
		glance: () => {
			const { lastActivityAt, activity, signatures, account, reads } = run.snapshot();
			return { lastActivityAt, activity, signatures, account, tokens: account ? { input: accountInput(account), output: accountOutput(account) } : null, counts: { reads, edits: 0, commands: 0, others: 0 } };
		},
		retryStop: async () => {
			run.cancel();
			const reply = await done;
			if (reply.stop === "unconfirmed") return { outcome: (await run.endAgain?.()) === true ? "stopped" : "unconfirmed" };
			return reply.stop === "stopped" ? { outcome: "stopped" } : { outcome: "finished", reply };
		},
	};
}

const refusedCall = (slot: string, model: string, message: string): PodaAgentCall => ({
	cancel: () => {},
	done: Promise.resolve({ ok: false, text: message, slot, harness: CORE_HARNESS, model, sessionId: null, durationMs: 0, tokens: null, notes: [], delivered: [], runId: null, outcome: "not_started" }),
	started: Promise.resolve(null),
});

export function withPodaCore(port: PodaAgentPort, options: PodaCoreOptions): PodaAgentPort {
	const read = options.config ?? readCoreConfig;
	const config = read();
	if (config.state === "off") return port;
	const planner = new CorePlanner({ config: read, ...(options.env ? { env: options.env } : {}) });
	const agents: ReadonlyMap<string, CoreAgentProfile> = config.state === "on" ? config.agents : new Map();
	const places = new Places();
	const planLimits = config.state === "on" ? config.plan : undefined;
	// The whole family of names is of PODA Core: an agent of a fleet that took one would be another one under the same name.
	const isCore = (slot: string): boolean => slot.toLowerCase().startsWith("core.");
	// Where each one goes, as the list tells it all through this turn, which is as long as this port lives. `idu_do` asks more than once
	// for one work and may prepare several at a time, so there is no moment in which a change could be taken as seen: it waits.
	const told = new Map([...agents].map(([alias, profile]) => [alias, planner.identityOf(profile)]));
	const own: readonly PodaAgentInfo[] =
		config.state === "on"
			? [
					...[...agents.values()].map((profile) => ({ slot: profile.alias, harness: CORE_HARNESS, model: modelLabel(profile), effort: profile.effort, role: "core", canWrite: false, account: null })),
					...(planLimits ? [{ slot: PLAN_ALIAS, harness: CORE_HARNESS, model: PLAN_MODEL, effort: null, role: "core", canWrite: false, account: null }] : []),
				]
			: [{ slot: BROKEN, harness: CORE_HARNESS, model: "sin modelo", effort: null, role: "core", canWrite: false, account: null }];
	const requestOf = (params: { readonly slot: string; readonly text: string; readonly files: readonly string[]; readonly dataFloor?: "libre" | "normal" | "critico"; readonly workingDir: string; readonly sessionId: string | null; readonly parent?: string; readonly conversationId?: string }): CoreRequest => {
		const set = options.floorOf?.(params.workingDir);
		const floor = set ? higherTier(params.dataFloor, set) : params.dataFloor;
		return {
			alias: params.slot,
			task: params.text,
			workingDir: params.workingDir,
			files: params.files,
			...(floor ? { dataFloor: floor } : {}),
			sessionId: params.sessionId,
			askedBy: params.parent ?? "poda-terminal",
			...(params.conversationId ? { conversationId: params.conversationId } : {}),
		};
	};
	/** What was shown at the beginning of the turn is what may run: a change waits for the next one. */
	const changedSince = (profile: CoreAgentProfile): string | null =>
		told.get(profile.alias) === planner.identityOf(profile) ? null : `No inicié ${profile.alias}: su configuración o su clave cambió después de enseñarse. Ahora iría a ${modelLabel(profile)}, en ${new URL(profile.provider.endpoint).host}; eso vale desde el próximo turno.`;
	/** A plan and what each of its steps asks for, all under the most delicate data of any of them. */
	const readSteps = (request: CoreRequest): { readonly spec: PlanSpec; readonly plan: Pick<CorePlan, "tier" | "tierReason">; readonly asks: readonly { readonly step: PlanStep; readonly request: CoreRequest }[] } => {
		const spec = readPlan(request.task);
		const files = [...new Set([...request.files, ...spec.steps.flatMap((step) => step.files)])];
		const floor = detectDataFloor({ task: request.task, contextFiles: files, ...(request.dataFloor ? { dataFloor: request.dataFloor } : {}) });
		const asks = spec.steps.flatMap((step) => (step.agent === null ? [] : [{ step, request: { ...request, alias: step.agent, task: JSON.stringify([spec.hash, step.id, step.need]), files, dataFloor: floor.tier } }]));
		return { spec, plan: { tier: floor.tier, tierReason: floor.reason }, asks };
	};
	const planError = (err: unknown): string => {
		if (!(err instanceof PlanError)) throw err;
		return `No inicié el plan: ${err.message}.`;
	};
	const resolvePlan = (request: CoreRequest): { readonly error: string } | { readonly tier: CorePlan["tier"]; readonly reason: string } => {
		try {
			const { spec, plan, asks } = readSteps(request);
			const profiles = new Map<string, CoreAgentProfile>();
			let error: string | null = null;
			for (const ask of asks) {
				const found = planner.resolve(ask.request);
				error = found.ok ? changedSince(found.profile) : found.message;
				if (error) break;
				if (found.ok) profiles.set(ask.step.id, found.profile);
			}
			const full = error ? null : noRoom(spec, planLimits!, (step) => profiles.get(step.id)!);
			if (!error && !full) return { tier: plan.tier, reason: plan.tierReason };
			for (const ask of asks) planner.forget(ask.request);
			return { error: error ?? `No inicié el plan: ${full}.` };
		} catch (err) {
			return { error: planError(err) };
		}
	};
	const sendPlan = (request: CoreRequest, onStep: () => void): PodaAgentCall => {
		try {
			const { spec, plan, asks } = readSteps(request);
			const steps = new Map<string, PlannedStep>();
			for (const ask of asks) {
				const taken = planner.take(ask.request);
				if ("refusal" in taken) {
					for (const other of asks) planner.forget(other.request);
					return refusedCall(PLAN_ALIAS, PLAN_MODEL, `No inicié el plan, por su paso "${ask.step.id}". ${taken.message}`);
				}
				steps.set(ask.step.id, taken);
			}
			const each = unknown("cada paso tiene el suyo");
			const destination = { alias: PLAN_ALIAS, role: "core", engine: "api" as const, fleet: unknown("un plan de PODA Core no es de ninguna flota"), cli: unknown("no usa ninguna CLI"), provider: each, model: each, effort: each, account: each, profileRevision: each };
			const does = options.plans ?? ((input: CorePlanStart) => runPlan({ engine: options.engine, ...(options.journalDir ? { journalDir: options.journalDir } : {}) }, input));
			const run = does({ request, plan: { id: spec.hash, destination, ...plan }, spec, steps, limits: planLimits!, withdrawn: options.withdrawn ?? (() => []), places, onStep });
			return callOf(run, PLAN_MODEL);
		} catch (err) {
			return refusedCall(PLAN_ALIAS, PLAN_MODEL, planError(err));
		}
	};
	const isPlan = (slot: string): boolean => planLimits !== undefined && slot.toLowerCase() === PLAN_ALIAS;
	const notHere = async (): Promise<{ readonly ok: boolean; readonly message: string }> => ({ ok: false, message: "los agentes de PODA Core se configuran en poda-core.json, en la carpeta de idu-pi" });
	const { offer, brokerable, availability, setModel, configureAgent, resolveProfile, pingModel } = port;
	return {
		...port,
		list: (workingDir, dataFloor) => [...port.list(workingDir, dataFloor).filter((agent) => !isCore(agent.slot)), ...own],
		...(offer ? { offer: (harness: string) => (harness === CORE_HARNESS ? [] : offer(harness)) } : {}),
		...(brokerable ? { brokerable: (harness: string) => (harness === CORE_HARNESS ? [] : brokerable(harness)) } : {}),
		availability: async (workingDir, dataFloor) => {
			const problems = new Map(await availability?.(workingDir, dataFloor));
			if (config.state === "invalid") problems.set(BROKEN, { reason: config.why, blocks: true });
			for (const profile of agents.values()) if (planner.keyOf(profile) === null) problems.set(profile.alias, { reason: `falta ${profile.provider.keyEnv}, la clave de API`, blocks: true });
			return problems;
		},
		...(setModel ? { setModel: (params: Parameters<typeof setModel>[0]) => (isCore(params.slot) ? notHere() : setModel(params)) } : {}),
		...(configureAgent ? { configureAgent: (params: Parameters<typeof configureAgent>[0]) => (isCore(params.slot) ? notHere() : configureAgent(params)) } : {}),
		// Of a CLI too: with one of the two ways looked at and the other not, nothing could be said of both.
		...(config.state === "on" ? { watch: watchTree } : {}),
		...(pingModel ? { pingModel: (params: Parameters<typeof pingModel>[0]) => (params.harness === CORE_HARNESS ? notHere() : pingModel(params)) } : {}),
		...(config.state === "on" ? { follows: (slot: string) => { const alias = slot.toLowerCase(); return alias.startsWith("core.") && !isPlan(slot) && agents.has(alias); } } : {}),
		resolveProfile: (params) => {
			if (!isCore(params.slot)) return resolveProfile ? resolveProfile(params) : {};
			if (config.state === "invalid") return { error: `PODA Core no puede trabajar: ${config.why}.` };
			const request = requestOf({ ...params, text: params.task, sessionId: null });
			if (isPlan(params.slot)) {
				const plan = resolvePlan(request);
				return "error" in plan ? plan : { slot: PLAN_ALIAS, harness: CORE_HARNESS, model: PLAN_MODEL, effort: null, canWrite: false, account: null, ...plan };
			}
			const found = planner.resolve(request);
			if (!found.ok) return { error: found.message };
			const { profile, plan } = found;
			const changed = changedSince(profile);
			if (changed) {
				planner.forget(request);
				return { error: changed };
			}
			return { slot: profile.alias, harness: CORE_HARNESS, model: modelLabel(profile), effort: profile.effort, canWrite: false, account: null, tier: plan.tier, reason: plan.tierReason };
		},
		send: (params) => {
			if (!isCore(params.slot)) return port.send(params);
			const since = Date.now();
			let steps = 0;
			// Whoever waits looks at what grows: each step is news.
			const news = (): void => params.onProgress({ elapsedMs: Date.now() - since, bytes: ++steps });
			const request = requestOf({ ...params, files: params.contextFiles ?? [] });
			if (isPlan(params.slot)) return sendPlan(request, news);
			const shown = agents.get(params.slot.toLowerCase());
			const model = shown ? modelLabel(shown) : "sin modelo";
			let run: CoreRun;
			let runModel = model;
			let alias = "";
			let aliasTaken = false;
			let handed = false;
			try {
				const taken = planner.take(request);
				if ("refusal" in taken) return refusedCall(params.slot, model, taken.message);
				runModel = modelLabel(taken.profile);
				alias = taken.profile.alias;
				if (!places.take(alias, taken.profile.limits.maxAtOnce)) return refusedCall(params.slot, runModel, `No inicié ${alias}: ya tiene ${places.busy(alias)} trabajos en marcha, que es su límite.`);
				aliasTaken = true;
				run = options.engine({
					runId: newRunId(alias),
					request,
					plan: taken.plan,
					profile: taken.profile,
					key: taken.key,
					withdrawn: options.withdrawn ?? (() => []),
					onEvent: news,
				});
				handed = true;
			} finally {
				if (!handed && aliasTaken) places.free(alias);
			}
			/** Its place is free once it is gone. */
			const free = (): void => {
				places.free(alias);
			};
			// One that nobody could end goes on, and keeps its place until it is gone.
			void (run.gone ?? run.done).then(free, free);
			return callOf(run, runModel);
		},
	};
}
