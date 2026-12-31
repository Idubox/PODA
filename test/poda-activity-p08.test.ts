/**
 * #872/P08: the five-minute canary tells a long child order still running from silence without signals. Controlled clock,
 * no model, no network, and the agent is never stopped by it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentRun, describeRun, idleNotice, IDLE_WARNING_MS, runWarnings } from "../src/poda/terminal/agent-runs.js";
import type { PodaAgentCall, PodaAgentGlance, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions, type DelegateToolResult } from "../src/poda/terminal/delegate-server.js";

const AGENTS: PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "explore-1", harness: "opencode", model: "m", effort: null, role: "Exploración", canWrite: false },
];

function fleet() {
	const fakes: Array<{ glance: PodaAgentGlance | null; cancels: number; finish(): void; sends: number }> = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): PodaAgentCall => {
			let done: (reply: PodaAgentReply) => void = () => {};
			const promise = new Promise<PodaAgentReply>((resolve) => (done = resolve));
			const fake = {
				glance: { lastActivityAt: Date.now(), activity: ["→ read: a.ts"], tokens: null } as PodaAgentGlance | null,
				cancels: 0,
				sends: 1,
				finish: () =>
					done({ ok: true, text: "listo", slot, harness: "opencode", model: "m", sessionId: null, durationMs: 1_000, tokens: null, notes: [], runId: `IDU-P08-${fakes.length}` }),
			};
			fakes.push(fake);
			return {
				cancel: () => {
					fake.cancels += 1;
				},
				done: promise,
				glance: () => fake.glance,
			};
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: "C:/isolated-p08-project",
		clean: false,
		parent: "poda-terminal:p08:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 600_000, stopMs: 200, canaryPollMs: 1_000 },
	};
	const call = (args: object) => callDelegateTool(args, options);
	const start = async (need: string, slot: string): Promise<string> => {
		const said = (await call({ action: "start", need, agent: slot })).content[0]!.text;
		const id = /^Started (\S+) /.exec(said)?.[1];
		assert.ok(id, said);
		return id;
	};
	return { fakes, options, call, start };
}
const say = (result: DelegateToolResult): string => result.content[0]!.text;
const flush = async (ticks = 5) => {
	for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
};

test("P08: a long order still running is told as in progress, never as absence of signals", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 2_000_000 });
	const f = fleet();
	const id = await f.start("ejecuta el lote largo", "work-1");
	f.fakes[0]!.glance = { lastActivityAt: Date.now(), activity: ["→ shell: pnpm test"], tokens: null };
	const waiting = f.call({ action: "wait", run: id });
	await flush();
	t.mock.timers.tick(IDLE_WARNING_MS);
	const alert = say(await waiting);
	assert.match(alert, /Canary alert/);
	assert.match(alert, /lleva 5 min 0 s con "shell: pnpm test" en marcha/);
	assert.match(alert, /agent was NOT stopped/);
	assert.match(alert, /no activity/);
	assert.equal(f.fakes[0]!.cancels, 0, "it does not stop anyone");
	assert.equal(f.fakes[0]!.sends, 1, "it does not ask a model");
	assert.equal(f.options.runs!.size, 1);
});

test("P08: silence without a live order says that it is not known whether the agent works", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 3_000_000 });
	const f = fleet();
	const id = await f.start("piensa o mira algo", "explore-1");
	f.fakes[0]!.glance = { lastActivityAt: Date.now(), activity: ["→ read: a.ts"], tokens: null };
	const waiting = f.call({ action: "wait", run: id });
	await flush();
	t.mock.timers.tick(IDLE_WARNING_MS);
	const alert = say(await waiting);
	assert.match(alert, /Canary alert/);
	assert.match(alert, /sin señales desde hace 5 min 0 s; no se sabe si trabaja/);
	assert.doesNotMatch(alert, /en marcha/);
	assert.equal(f.fakes[0]!.cancels, 0);
});

test("P08: an order that ends and then goes quiet is absence, not a live batch", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 4_000_000 });
	const f = fleet();
	const id = await f.start("ejecuta y luego calla", "work-1");
	f.fakes[0]!.glance = { lastActivityAt: Date.now(), activity: ["→ shell: pnpm test"], tokens: null };
	t.mock.timers.tick(60_000);
	// The command finished: its result left a thought line after it, then no more signals.
	f.fakes[0]!.glance = { lastActivityAt: Date.now(), activity: ["→ shell: pnpm test", "· piensa: terminado"], tokens: null };
	const waiting = f.call({ action: "wait", run: id });
	await flush();
	t.mock.timers.tick(IDLE_WARNING_MS);
	const alert = say(await waiting);
	assert.match(alert, /Canary alert/);
	assert.match(alert, /sin señales desde hace 5 min 0 s; no se sabe si trabaja/);
	assert.doesNotMatch(alert, /en marcha/);
	assert.equal(f.fakes[0]!.cancels, 0);
	f.fakes[0]!.finish();
	await flush();
});

test("P08: runWarnings and describeRun use the same idle notice as the canary (live order vs no signals)", () => {
	const activity = ["→ shell: pnpm test"];
	const live = idleNotice(activity, IDLE_WARNING_MS);
	assert.match(live, /lleva 5 min 0 s con "shell: pnpm test" en marcha/);
	assert.ok(runWarnings({ idleMs: IDLE_WARNING_MS, activity })[0]!.includes(live));
	const quiet = idleNotice(["→ read: a.ts"], IDLE_WARNING_MS);
	assert.match(quiet, /sin señales desde hace 5 min 0 s; no se sabe si trabaja/);
	assert.ok(runWarnings({ idleMs: IDLE_WARNING_MS, activity: ["→ read: a.ts"] })[0]!.includes(quiet));
	const run = agentRun({ id: "x-1", slot: "work-1", who: "cli · m", writes: false, result: Promise.resolve(null) });
	// One reading of the clock: with two, a millisecond between them leaves it short of the limit.
	const now = Date.now();
	run.lastActivityAt = now - IDLE_WARNING_MS;
	run.call = { cancel: () => {}, done: new Promise(() => {}), glance: () => ({ lastActivityAt: now - IDLE_WARNING_MS, activity, tokens: null }) };
	assert.match(describeRun(run, now, false), /lleva 5 min 0 s con "shell: pnpm test" en marcha/);
});
