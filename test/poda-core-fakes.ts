/** A CLI and an engine that do what a test says, for the same task on both sides. Nothing here talks to a provider. */
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { CORE_LIMITS, shortHash, type CoreAgentProfile, type CoreConfig, type CoreProvider } from "../src/poda/core/config.js";
import { known, unknown, type CoreOutcome, type CoreResult } from "../src/poda/core/contract.js";
import type { CoreApiEngine, CoreApiStart } from "../src/poda/core/port.js";
import { TOKEN_ACCOUNTING_VERSION, type TokenAccount } from "../src/poda/terminal/token-accounting.js";

export const KEY_ENV = "PODA_CORE_TEST_KEY";
export const FAKE_KEY = "clave-inventada-que-no-debe-salir";

export function profile(over: Partial<Omit<CoreAgentProfile, "provider" | "revision">> & { readonly provider?: Partial<CoreProvider> } = {}): CoreAgentProfile {
	const provider: CoreProvider = { name: "simulado", endpoint: "https://api.invalid/v1/chat/completions", keyEnv: KEY_ENV, dataTier: "normal", account: "api:aaaaaaaaaaaa", ...over.provider };
	const whole = { alias: "core.lectura", model: "modelo-a", effort: null, limits: CORE_LIMITS, ...over, provider };
	return { ...whole, revision: shortHash(whole) };
}
export const configOf = (...agents: readonly CoreAgentProfile[]): CoreConfig => ({ state: "on", agents: new Map(agents.map((one) => [one.alias, one])) });

export const account = (input: number, output: number): TokenAccount => ({ version: TOKEN_ACCOUNTING_VERSION, harness: "poda-core", newInput: input, inputTotal: input, cacheRead: 0, cacheWrite: null, outputVisible: output, reasoning: 0, costUsd: null, costOrigin: null, cacheAccounting: "inclusive", reasoningAccounting: "inclusive" });

export const CLI_AGENT: PodaAgentInfo = { slot: "explore-1", harness: "claude", model: "anthropic/modelo-cli", effort: "low", role: "explore", canWrite: false, account: "claude", fleet: "default" };

/** Every call it got, with the very arguments it got them with. */
export interface FakePort extends PodaAgentPort {
	readonly calls: { readonly method: string; readonly args: readonly unknown[] }[];
}
export function fakePort(reply: Partial<PodaAgentReply> | ((cancelled: Promise<void>) => Promise<Partial<PodaAgentReply>>) = {}): FakePort {
	const calls: { method: string; args: readonly unknown[] }[] = [];
	const note = <Result>(method: string, args: readonly unknown[], result: Result): Result => (calls.push({ method, args }), result);
	return {
		calls,
		list: (...args) => note("list", args, [CLI_AGENT]),
		offer: (...args) => note("offer", args, ["codegraph"]),
		brokerable: (...args) => note("brokerable", args, ["codegraph"]),
		availability: (...args) => note("availability", args, Promise.resolve(new Map([["explore-1", { reason: "poca cuota", blocks: false }]]))),
		skills: (...args) => note("skills", args, []),
		setModel: (...args) => note("setModel", args, Promise.resolve({ ok: true, message: "hecho" })),
		resolveProfile: (...args) => note("resolveProfile", args, { slot: "explore-1", harness: "claude", model: "anthropic/modelo-cli", canWrite: false }),
		send: (...args) => {
			let cancel: () => void = () => {};
			const cancelled = new Promise<void>((done) => (cancel = done));
			const base: PodaAgentReply = { ok: true, text: "Se define en src/a.ts:3", slot: "explore-1", harness: "claude", model: "anthropic/modelo-cli", sessionId: "s1", durationMs: 5, tokens: { input: 10, output: 2 }, account: account(10, 2), notes: [], runId: "IDU-1", outcome: "finished", reportedModel: "modelo-cli" };
			const done = (typeof reply === "function" ? reply(cancelled) : Promise.resolve(reply)).then((over) => ({ ...base, ...over }));
			return note("send", args, { cancel, done, started: Promise.resolve("IDU-1") } satisfies PodaAgentCall);
		},
	};
}

/** An engine that ends as told, once cancelled when it is told to wait. */
export function fakeEngine(outcome: CoreOutcome, over: Partial<CoreResult> = {}, waits = false): { readonly engine: CoreApiEngine; readonly started: CoreApiStart[] } {
	const started: CoreApiStart[] = [];
	return {
		started,
		engine: (input) => {
			started.push(input);
			const id = `CORE-${started.length}`;
			let stop: () => void = () => {};
			const stopped = new Promise<void>((done) => (stop = done));
			const done = (waits ? stopped : Promise.resolve()).then(
				(): CoreResult => ({ runId: id, outcome, text: "Se define en src/a.ts:3", requested: input.request.alias, resolved: input.plan.destination, observed: { model: known("modelo-a") }, started: true, account: account(10, 2), accountPartial: false, evidence: [], durationMs: 5, notes: [], canFollow: true, ...over }),
			);
			return { id, cancel: stop, done, snapshot: () => ({ lastActivityAt: 1, activity: ["→ read: src/a.ts"], signatures: ["x"], account: null, reads: 1 }) };
		},
	};
}
export { known, unknown };
