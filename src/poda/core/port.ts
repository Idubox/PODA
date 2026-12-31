/**
 * PODA Core — its agents beside those of the fleet, behind the same door that `idu_do` already uses.
 *
 * Off, it gives back the very port it was given. On, it only answers for its own agents, which are asked for by their whole name: every
 * other call goes on to the port of the fleet with the arguments it came with.
 */
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../terminal/agents.js";
import type { PodaRunOutcome } from "../terminal/delegations.js";
import { accountInput, accountOutput } from "../terminal/token-accounting.js";
import { CORE_HARNESS, readCoreConfig, type CoreAgentProfile, type CoreConfig } from "./config.js";
import type { CoreOutcome, CoreRequest, CoreResult, CoreRun, CoreStart } from "./contract.js";
import { CorePlanner, modelLabel } from "./planner.js";

export interface CoreApiStart extends CoreStart {
	readonly profile: CoreAgentProfile;
	/** Only for the request to the provider: never in an event, a log or a message. */
	readonly key: string;
	/** Scopes that the user took away from the task, asked again at each use; null when the task cannot be read. */
	readonly withdrawn: () => readonly string[] | null;
}
export type CoreApiEngine = (input: CoreApiStart) => CoreRun;

export interface PodaCoreOptions {
	readonly engine: CoreApiEngine;
	readonly config?: () => CoreConfig;
	readonly env?: NodeJS.ProcessEnv;
	readonly withdrawn?: () => readonly string[] | null;
}

const BROKEN = "core.error";
const OUTCOMES: Readonly<Record<CoreOutcome, PodaRunOutcome>> = { finished: "finished", incomplete: "incomplete", failed: "failed", refused: "not_started", cancelled: "stopped", uncertain: "unknown" };

/** The answer in the terms of the port. One that never reached its provider has no run: it spent nothing and keeps its place in the turn. */
export function coreReply(result: CoreResult, model: string): PodaAgentReply {
	const { account } = result;
	return {
		ok: result.outcome === "finished" || (result.outcome === "incomplete" && result.text !== ""),
		text: result.text,
		slot: result.resolved.alias,
		harness: CORE_HARNESS,
		model,
		sessionId: result.started ? result.runId : null,
		durationMs: result.durationMs,
		tokens: account ? { input: accountInput(account), output: accountOutput(account) } : null,
		account: account && result.accountPartial ? { ...account, partial: true } : account,
		notes: result.notes,
		own: result.notes,
		...(result.observed.model.known ? { reportedModel: result.observed.model.value } : {}),
		...(result.logPath ? { logPath: result.logPath } : {}),
		delivered: [],
		runId: result.started ? result.runId : null,
		outcome: result.started || result.outcome === "cancelled" ? OUTCOMES[result.outcome] : "not_started",
		...(result.outcome === "cancelled" ? { stop: "stopped" as const } : {}),
		...(result.errorClass ? { errorClass: result.errorClass } : {}),
		...(result.failureOrigin ? { failureOrigin: result.failureOrigin } : {}),
		...(result.partial ? { partial: result.partial } : {}),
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
		// It works in this process: once `done`, there is nothing left of it to stop.
		retryStop: async () => {
			run.cancel();
			const reply = await done;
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
	const atWork = new Map<string, number>();
	// The whole family of names is of PODA Core: an agent of a fleet that took one would be another one under the same name.
	const isCore = (slot: string): boolean => slot.toLowerCase().startsWith("core.");
	// Where each one goes, as the list tells it all through this turn, which is as long as this port lives. `idu_do` asks more than once
	// for one work and may prepare several at a time, so there is no moment in which a change could be taken as seen: it waits.
	const told = new Map([...agents].map(([alias, profile]) => [alias, planner.identityOf(profile)]));
	const own: readonly PodaAgentInfo[] =
		config.state === "on"
			? [...agents.values()].map((profile) => ({ slot: profile.alias, harness: CORE_HARNESS, model: modelLabel(profile), effort: profile.effort, role: "core", canWrite: false, account: null }))
			: [{ slot: BROKEN, harness: CORE_HARNESS, model: "sin modelo", effort: null, role: "core", canWrite: false, account: null }];
	const requestOf = (params: { readonly slot: string; readonly text: string; readonly files: readonly string[]; readonly dataFloor?: "libre" | "normal" | "critico"; readonly workingDir: string; readonly sessionId: string | null; readonly parent?: string }): CoreRequest => ({
		alias: params.slot,
		task: params.text,
		workingDir: params.workingDir,
		files: params.files,
		...(params.dataFloor ? { dataFloor: params.dataFloor } : {}),
		sessionId: params.sessionId,
		askedBy: params.parent ?? "poda-terminal",
	});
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
		...(pingModel ? { pingModel: (params: Parameters<typeof pingModel>[0]) => (params.harness === CORE_HARNESS ? notHere() : pingModel(params)) } : {}),
		resolveProfile: (params) => {
			if (!isCore(params.slot)) return resolveProfile ? resolveProfile(params) : {};
			if (config.state === "invalid") return { error: `PODA Core no puede trabajar: ${config.why}.` };
			const request = requestOf({ ...params, text: params.task, sessionId: null });
			const found = planner.resolve(request);
			if (!found.ok) return { error: found.message };
			const { profile, plan } = found;
			if (told.get(profile.alias) !== planner.identityOf(profile)) {
				planner.forget(request);
				return { error: `No inicié ${profile.alias}: su configuración o su clave cambió después de enseñarse. Ahora iría a ${modelLabel(profile)}, en ${new URL(profile.provider.endpoint).host}; eso vale desde el próximo turno.` };
			}
			return { slot: profile.alias, harness: CORE_HARNESS, model: modelLabel(profile), effort: profile.effort, canWrite: false, account: null, tier: plan.tier, reason: plan.tierReason };
		},
		send: (params) => {
			if (!isCore(params.slot)) return port.send(params);
			const taken = planner.take(requestOf({ ...params, files: params.contextFiles ?? [] }));
			if ("refusal" in taken) {
				const shown = agents.get(params.slot.toLowerCase());
				return refusedCall(params.slot, shown ? modelLabel(shown) : "sin modelo", taken.message);
			}
			const model = modelLabel(taken.profile);
			const busy = atWork.get(taken.profile.alias) ?? 0;
			if (busy >= taken.profile.limits.maxAtOnce) return refusedCall(params.slot, model, `No inicié ${taken.profile.alias}: ya tiene ${busy} trabajos en marcha, que es su límite.`);
			atWork.set(taken.profile.alias, busy + 1);
			const since = Date.now();
			let steps = 0;
			const run = options.engine({
				request: requestOf({ ...params, files: params.contextFiles ?? [] }),
				plan: taken.plan,
				profile: taken.profile,
				key: taken.key,
				withdrawn: options.withdrawn ?? (() => []),
				// Whoever waits looks at what grows: each step is news.
				onEvent: () => params.onProgress({ elapsedMs: Date.now() - since, bytes: ++steps }),
			});
			const free = (): void => void atWork.set(taken.profile.alias, (atWork.get(taken.profile.alias) ?? 1) - 1);
			void run.done.then(free, free);
			return callOf(run, model);
		},
	};
}
