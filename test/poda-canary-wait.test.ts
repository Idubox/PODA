import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IDLE_WARNING_MS, quietCommandOf, REPEATED_ACTION_WARNING } from "../src/poda/terminal/agent-runs.js";
import type { PodaAgentCall, PodaAgentGlance, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, releaseAnswerDelivery, waitStatsOf, type DelegateCallControl, type DelegateToolOptions, type DelegateToolResult } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import type { TokenAccount } from "../src/poda/terminal/token-accounting.js";
import { PodaTurnOutbox, PodaUserInbox } from "../src/poda/terminal/user-inbox.js";

const makeAccount = (newInput: number, outputVisible: number, cacheRead = 0): TokenAccount => ({
	version: 1,
	harness: "opencode",
	newInput,
	inputTotal: newInput,
	cacheRead,
	cacheWrite: 0,
	outputVisible,
	reasoning: 0,
	costUsd: null,
	costOrigin: null,
	cacheAccounting: "separate",
	reasoningAccounting: "separate",
});

const AGENTS: PodaAgentInfo[] = [
	{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "explore-2", harness: "opencode", model: "m2", effort: null, role: "Exploración", canWrite: false },
	{ slot: "work-1", harness: "opencode", model: "m3", effort: null, role: "Trabajo", canWrite: true },
];

interface FakeAgent {
	readonly slot: string;
	readonly text: string;
	cancels: number;
	glance: PodaAgentGlance | null;
	glanceCalls: number;
	throwGlance: boolean;
	finish(reply?: Partial<PodaAgentReply>): void;
	progress(bytes: number): void;
}

function makeFleet(overrides: Partial<DelegateToolOptions> = {}, history: readonly PodaDelegationRecord[] = []) {
	const agents: FakeAgent[] = [];
	const records: PodaDelegationRecord[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot, text, onProgress }): PodaAgentCall => {
			let resolveDone: (reply: PodaAgentReply) => void = () => {};
			const done = new Promise<PodaAgentReply>((resolve) => (resolveDone = resolve));
			const n = agents.length + 1;
			const agent: FakeAgent = {
				slot,
				text,
				cancels: 0,
				glanceCalls: 0,
				throwGlance: false,
				glance: { lastActivityAt: Date.now(), activity: ["→ read: a.ts"], tokens: { input: 100, output: 10 } },
				finish: (reply = {}) =>
					resolveDone({
						ok: true,
						text: `answer-${n}`,
						slot,
						harness: "opencode",
						model: "m",
						sessionId: null,
						durationMs: 1_000,
						tokens: { input: 100, output: 10 },
						notes: [],
						runId: `IDU-CANARY-${n}`,
						...reply,
					}),
				progress: (bytes) => onProgress({ elapsedMs: 0, bytes }),
			};
			agents.push(agent);
			return {
				cancel: () => {
					agent.cancels += 1;
					agent.finish({ ok: false, text: "Cancelado.", stop: "stopped" });
				},
				done,
				glance: () => {
					agent.glanceCalls += 1;
					if (agent.throwGlance) throw new Error("glance unreadable");
					return agent.glance;
				},
			};
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: "C:/isolated-canary-project",
		clean: false,
		parent: "poda-terminal:canary:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 300_000, stopMs: 200, canaryPollMs: 1_000 },
		ledger: { record: (entry) => void records.push(entry), history: () => history },
		...overrides,
	};
	const call = (args: object, control?: DelegateCallControl) => callDelegateTool(args, options, control);
	const start = async (need: string, agent: string): Promise<string> => {
		const said = say(await call({ action: "start", need, agent }));
		const id = /^Started (\S+) /.exec(said)?.[1];
		assert.ok(id, said);
		return id;
	};
	return { agents, records, options, call, start };
}

const say = (result: DelegateToolResult): string => result.content[0]!.text;
const flush = async (ticks = 5) => {
	for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
};

test("canary wait: 20 simulated minutes of normal progress stay silent with 5-minute waits (no false anomalies)", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
	const f = makeFleet();
	const id = await f.start("long task", "explore-1");
	const run = f.options.runs!.get(id)!;
	let empty = 0;
	for (let window = 0; window < 4; window++) {
		const waiting = f.call({ action: "wait", run: id });
		for (let sec = 0; sec < 300; sec += 60) {
			t.mock.timers.tick(60_000);
			f.agents[0]!.progress((window + 1) * 1000 + sec);
			f.agents[0]!.glance = { lastActivityAt: Date.now(), activity: [`→ read: file-${window}-${sec}.ts`], tokens: { input: 100 + sec, output: 10 } };
			await flush(2);
		}
		const res = await waiting;
		assert.match(say(res), /^Still working\./);
		assert.doesNotMatch(say(res), /Canary alert|⚠/);
		empty += 1;
	}
	assert.equal(empty, 4, "20 minutes took 4 waits of 5 min instead of 40 waits of 30 s");
	f.agents[0]!.finish();
	await flush();
	assert.match(say(await f.call({ action: "wait" })), /answer-1$/);
	const stats = waitStatsOf(run)!;
	assert.equal(stats.anomalies, 0);
	assert.equal(stats.emptyWaits, 4);
	assert.equal(f.records[0]!.waitStats?.emptyWaits, 4);
});

test("canary wait: wait without run covers 3 parallel agents, handles simultaneous completion, and loses or duplicates nothing", async () => {
	const f = makeFleet();
	const [id1, id2, id3] = [await f.start("a", "explore-1"), await f.start("b", "explore-2"), await f.start("c", "work-1")];
	const w = f.call({ action: "wait" });
	await flush();
	// Two finish simultaneously before the orchestrator wakes.
	f.agents[0]!.finish();
	f.agents[1]!.finish();
	const first = say(await w);
	assert.match(first, /answer-1/);
	assert.match(first, new RegExp(`Also finished \\(1\\): ${id2}`));
	// Next wait returns the second immediately without waiting for the third.
	const second = say(await f.call({ action: "wait" }));
	assert.match(second, /answer-2/);
	assert.doesNotMatch(second, /Also finished/);
	// Third is still working; advance to the next step (past SAME_STEP_MS) and wait collects it once it ends.
	await new Promise((resolve) => setTimeout(resolve, 600));
	const thirdWait = f.call({ action: "wait" });
	await flush();
	f.agents[2]!.finish();
	assert.match(say(await thirdWait), /answer-3/);
	// No active agents and no ready answers returns immediately.
	assert.equal(say(await f.call({ action: "wait" })), "No agent of this turn is working and no answer is waiting.");
	assert.deepEqual(f.agents.map((a) => a.cancels), [0, 0, 0]);
	for (const id of [id1, id2, id3]) assert.equal(f.options.runs!.get(id)!.answerGiven, true);
});

test("canary wait: immediate completion, agent failure, and manual user stop", async () => {
	const f = makeFleet();
	await f.start("fast", "explore-1");
	f.agents[0]!.finish();
	await flush();
	assert.match(say(await f.call({ action: "wait" })), /answer-1$/);

	await new Promise((resolve) => setTimeout(resolve, 600));
	await f.start("broken", "explore-2");
	const wFail = f.call({ action: "wait" });
	await flush();
	f.agents[1]!.finish({ ok: false, text: "boom" });
	const failRes = await wFail;
	assert.equal(failRes.isError, true);
	assert.match(say(failRes), /boom$/);

	await new Promise((resolve) => setTimeout(resolve, 600));
	await f.start("stopped", "work-1");
	const wStop = f.call({ action: "wait" });
	await flush();
	f.agents[2]!.finish({ ok: false, text: "Lo detuviste tú.", stop: "stopped", stoppedBy: "user", outcome: "stopped" });
	const stopRes = say(await wStop);
	assert.match(stopRes, /The user stopped this agent in PODA/);
});

test("canary wait: detects idle (with quiet-command wording), deduplicates persistent anomaly, and re-alerts after recovery", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 2_000_000 });
	const f = makeFleet();
	const id = await f.start("compile", "work-1");
	const run = f.options.runs!.get(id)!;
	f.agents[0]!.glance = { lastActivityAt: Date.now(), activity: ["→ shell: pnpm test"], tokens: null };
	const w1 = f.call({ action: "wait" });
	t.mock.timers.tick(IDLE_WARNING_MS);
	const alert1 = say(await w1);
	assert.match(alert1, /Canary alert/);
	assert.match(alert1, /pnpm test/);
	assert.match(alert1, /agent was NOT stopped/);
	assert.equal(f.agents[0]!.cancels, 0);
	assert.equal(waitStatsOf(run)!.anomalies, 1);

	// Persistent idle anomaly must NOT wake early again on the next wait.
	const w2 = f.call({ action: "wait" });
	t.mock.timers.tick(60_000);
	let wokeEarly = false;
	w2.then(() => (wokeEarly = true));
	await flush();
	assert.equal(wokeEarly, false, "persistent idle anomaly must stay quiet");
	// Agent recovers with fresh activity, then stalls again for another 5 minutes -> alerts for the new episode.
	f.agents[0]!.progress(42);
	f.agents[0]!.glance = { lastActivityAt: Date.now(), activity: ["→ read: b.ts"], tokens: null };
	t.mock.timers.tick(1_000);
	await flush();
	t.mock.timers.tick(IDLE_WARNING_MS);
	const alert2 = say(await w2);
	assert.match(alert2, /Canary alert/);
	assert.equal(waitStatsOf(run)!.anomalies, 2);
	f.agents[0]!.finish();
	await flush();
});

test("canary wait: detects repeated action loop, permission request, lost glance, and abnormal spend", async () => {
	const history: PodaDelegationRecord[] = Array.from({ length: 5 }, (_, i) => ({
		v: 1,
		at: new Date().toISOString(),
		kind: "run",
		parent: "poda-terminal:old:1",
		asked: "work-1",
		slot: "work-1",
		ranSlot: "work-1",
		harness: "opencode",
		words: [],
		needHash: `h${i}`,
		files: 0,
		labels: [],
		ok: true,
		outcome: "finished",
		tokens: { input: 20_000, output: 5_000 },
		accounting: makeAccount(20_000, 5_000),
	}));
	const f = makeFleet({ waits: { waitMs: 5_000, stopMs: 200, canaryPollMs: 10 } }, history);
	const id = await f.start("looping", "work-1");

	// Repeated action loop.
	const loopAct = Array.from({ length: REPEATED_ACTION_WARNING }, () => "→ shell: npm test");
	f.agents[0]!.glance = { lastActivityAt: Date.now(), activity: loopAct, tokens: null };
	const loopAlert = say(await f.call({ action: "wait", run: id }));
	assert.match(loopAlert, /same action 10 times in a row/);

	// Transient unavailable glance preserves dedup state (does NOT re-alert on recovery).
	f.agents[0]!.glance = null;
	await flush();
	f.agents[0]!.glance = { lastActivityAt: Date.now(), activity: loopAct, tokens: null, permissionPending: "allow network?" };
	const permAlert = say(await f.call({ action: "wait", run: id }));
	const permAlertLines = permAlert.split("\n").slice(1, permAlert.split("\n").findIndex((line) => line.startsWith(`${id} · `))).join("\n");
	assert.match(permAlertLines, /waiting for permission\/approval: allow network\?/);
	assert.doesNotMatch(permAlertLines, /same action 10 times/);

	// Cache-heavy run with low work tokens (15k work, 500k cache read) must NOT trigger overconsumption.
	f.agents[0]!.glance = { lastActivityAt: Date.now(), activity: ["→ read: ok.ts"], tokens: { input: 510_000, output: 5_000 }, account: makeAccount(10_000, 5_000, 500_000), permissionPending: null };
	const cacheRes = say(await f.call({ action: "wait", run: id }));
	assert.doesNotMatch(cacheRes, /spend reached/);

	// Abnormal work spend vs historical median (25k usual, 100k work >= 3x and >= 50k floor).
	f.agents[0]!.glance = { lastActivityAt: Date.now(), activity: ["→ read: ok.ts"], tokens: { input: 80_000, output: 20_000 }, account: makeAccount(80_000, 20_000, 0), permissionPending: null };
	const spendAlert = say(await f.call({ action: "wait", run: id }));
	assert.match(spendAlert, /spend reached 4\.0× usual/);

	// Lost glance after previously seeing glance (3 checks).
	f.agents[0]!.throwGlance = true;
	const lostAlert = say(await f.call({ action: "wait", run: id }));
	assert.match(lostAlert, /lost communication with agent/);
	assert.equal(f.agents[0]!.cancels, 0, "canary never stops agents automatically");
	assert.equal(waitStatsOf(f.options.runs!.get(id)!)!.anomalies, 4, "each distinct anomaly counted once");

	f.agents[0]!.finish();
	await flush();
});

test("canary wait: user message wakes wait immediately without stopping agents", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "poda-canary-inbox-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const outbox = new PodaTurnOutbox(root);
	const inbox = new PodaUserInbox(outbox.address);
	const f = makeFleet({ inbox, waits: { waitMs: 60_000, canaryPollMs: 5_000 } });
	await f.start("slow", "explore-1");
	const waiting = f.call({ action: "wait" });
	await flush();
	assert.ok(outbox.add("cambio de rumbo", false));
	const res = say(await waiting);
	assert.match(res, /cambio de rumbo/);
	assert.match(res, /Agents still working, none was stopped/);
	assert.equal(f.agents[0]!.cancels, 0);
	f.agents[0]!.finish();
	await flush();
});

test("canary wait: reduced client timeout returns elapsed and preserves agent for later collection", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 3_000_000 });
	const f = makeFleet({ waits: { waitMs: 30_000, canaryPollMs: 1_000 } });
	const id = await f.start("slow", "explore-1");
	const run = f.options.runs!.get(id)!;
	const w = f.call({ action: "wait" });
	t.mock.timers.tick(30_000);
	assert.match(say(await w), /^Still working\./);
	assert.equal(f.agents[0]!.cancels, 0);
	f.agents[0]!.finish();
	await flush();
	assert.match(say(await f.call({ action: "wait" })), /answer-1$/);
	assert.equal(waitStatsOf(run)!.emptyWaits, 1);
	assert.equal(waitStatsOf(run)!.usefulWakeups, 1);
});

test("canary wait: 300 consecutive waits on 3 parallel agents clean up listeners/unwatch once each and lose no results", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 4_000_000 });
	let watchCalls = 0;
	let unwatchCalls = 0;
	const fakeInbox = {
		watch: () => {
			watchCalls += 1;
			let active = true;
			return () => {
				if (active) {
					active = false;
					unwatchCalls += 1;
				} else {
					throw new Error("unwatch called more than once for the same wait");
				}
			};
		},
		take: () => null,
		waiting: false,
	} as unknown as PodaUserInbox;

	const f = makeFleet({ inbox: fakeInbox, waits: { waitMs: 1_000, canaryPollMs: 5_000 } });
	const [id1, id2, id3] = [await f.start("a", "explore-1"), await f.start("b", "explore-2"), await f.start("c", "work-1")];
	let abortRemoves = 0;
	let abortAdds = 0;
	const controller = new AbortController();
	const realAdd = controller.signal.addEventListener.bind(controller.signal);
	const realRemove = controller.signal.removeEventListener.bind(controller.signal);
	controller.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
		abortAdds += 1;
		return realAdd(...args);
	}) as AbortSignal["addEventListener"];
	controller.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
		abortRemoves += 1;
		return realRemove(...args);
	}) as AbortSignal["removeEventListener"];

	for (let i = 0; i < 300; i++) {
		for (const agent of f.agents) agent.glance = { lastActivityAt: Date.now(), activity: ["→ read: x.ts"], tokens: null };
		const w = f.call({ action: "wait" }, { signal: controller.signal });
		t.mock.timers.tick(1_000);
		assert.match(say(await w), /^Still working\./);
	}
	assert.equal(watchCalls, 300);
	assert.equal(unwatchCalls, 300);
	assert.equal(abortAdds, 300);
	assert.equal(abortRemoves, 300);

	// Cancelled wait does not stop any running agent.
	const cancelled = new AbortController();
	const cw = f.call({ action: "wait" }, { signal: cancelled.signal });
	cancelled.abort();
	assert.match(say(await cw), /Cancelled\./);
	assert.deepEqual(f.agents.map((a) => a.cancels), [0, 0, 0]);

	// Finish all 3 after 300 timeouts and verify all 3 answers arrive cleanly with zero double-cleanup.
	f.agents.forEach((a) => a.finish());
	await flush();
	const collected = [say(await f.call({ action: "wait" })), say(await f.call({ action: "wait" })), say(await f.call({ action: "wait" }))].join("\n");
	assert.match(collected, /answer-1/);
	assert.match(collected, /answer-2/);
	assert.match(collected, /answer-3/);
	assert.equal(waitStatsOf(f.options.runs!.get(id1)!)!.emptyWaits, 300);
	// 300 elapsed global waits + 1 cancelled global wait = 301 shared waits on the two non-owner runs.
	assert.equal(waitStatsOf(f.options.runs!.get(id2)!)!.sharedWaits, 301);
	assert.equal(waitStatsOf(f.options.runs!.get(id3)!)!.sharedWaits, 301);
	const totalEmpty = [id1, id2, id3].reduce((sum, id) => sum + (waitStatsOf(f.options.runs!.get(id)!)?.emptyWaits ?? 0), 0);
	assert.equal(totalEmpty, 300, "a global wait counts once in turn totals");
});

test("canary wait: quietCommandOf ignores non-command tools and matches shell commands only", () => {
	assert.equal(quietCommandOf(["→ read: test/example.test.ts"]), null);
	assert.equal(quietCommandOf(["→ grep: build"]), null);
	assert.equal(quietCommandOf(["→ shell: pnpm test"]), "shell: pnpm test");
	assert.equal(quietCommandOf(["→ bash: cargo build --release"]), "bash: cargo build --release");
});

test("canary wait: concurrent waitAny calls reserve distinct answers and release restores cancelled delivery", async () => {
	const f = makeFleet({ waits: { waitMs: 5_000, stopMs: 200, canaryPollMs: 500 } });
	await f.start("one", "explore-1");
	await f.start("two", "explore-2");
	f.agents[0]!.finish();
	f.agents[1]!.finish();
	await flush();

	// Both deferred: neither marks answerGiven until delivery is confirmed.
	const first = await f.call({ action: "wait" }, { deferAnswerDelivery: true });
	const second = await f.call({ action: "wait" }, { deferAnswerDelivery: true });
	assert.match(say(first), /answer-1/);
	assert.match(say(second), /answer-2/);

	// Cancelling/releasing delivery of the first makes it collectable again on the next wait.
	releaseAnswerDelivery(first);
	const retried = await f.call({ action: "wait" });
	assert.match(say(retried), /answer-1/);
});

test("canary wait: stopAgain replacing an unconfirmed stop resets answerGiven so the recovered answer is returned", async () => {
	const retryState = { outcome: "unconfirmed" as "unconfirmed" | "finished" };
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): PodaAgentCall => {
			let resolveDone: (reply: PodaAgentReply) => void = () => {};
			const done = new Promise<PodaAgentReply>((resolve) => (resolveDone = resolve));
			return {
				cancel: () =>
					resolveDone({
						ok: false,
						text: "?",
						slot,
						harness: "opencode",
						model: "m",
						sessionId: null,
						durationMs: 100,
						tokens: null,
						notes: [],
						runId: "IDU-RETRY-1",
						stop: "unconfirmed",
					}),
				done,
				retryStop: async () =>
					retryState.outcome === "finished"
						? {
								outcome: "finished",
								reply: {
									ok: true,
									text: "recovered answer",
									slot,
									harness: "opencode",
									model: "m",
									sessionId: null,
									durationMs: 200,
									tokens: { input: 50, output: 10 },
									notes: [],
									runId: "IDU-RETRY-1",
								},
							}
						: { outcome: "unconfirmed" },
			};
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: "C:/isolated-canary-project",
		clean: false,
		parent: "poda-terminal:canary:2",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 5_000, stopMs: 200, canaryPollMs: 500 },
	};
	const started = say(await callDelegateTool({ action: "start", need: "work", agent: "explore-1" }, options));
	const id = /^Started (\S+) /.exec(started)![1]!;
	const firstStop = await callDelegateTool({ action: "stop", run: id }, options);
	assert.match(say(firstStop), /stop NOT confirmed/);
	// Deliver the unconfirmed result via wait so answerGiven is true.
	await callDelegateTool({ action: "wait", run: id }, options);
	assert.equal(options.runs!.get(id)!.answerGiven, true);
	// Now retry stop discovers it actually finished; answerGiven must reset so wait returns the recovered answer.
	retryState.outcome = "finished";
	const secondStop = await callDelegateTool({ action: "stop", run: id }, options);
	assert.match(say(secondStop), /recovered answer/);
	assert.equal(options.runs!.get(id)!.answerGiven, true);
});
