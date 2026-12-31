import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { QuotaSnapshot, QuotaWindow } from "../src/types.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { PodaConversation, type PodaConversationDeps } from "../src/poda/terminal/conversation.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { filePodaDelegationLedger, readPodaDelegations, type PodaDelegationLedger, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { readInsightPreference, saveInsightPreference, type PodaInsight, type PodaInsightPreference } from "../src/poda/terminal/insight.js";
import { quotaLimitsPath, quotaReadingOf, updateQuotaLimit } from "../src/poda/terminal/limits.js";
import type { PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { quotaUseOf } from "../src/poda/terminal/spend.js";
import { recentTasks } from "../src/poda/terminal/task-view.js";
import { tokenAccount } from "../src/poda/terminal/token-accounting.js";
import { turnGroups } from "../src/poda/terminal/turn-compare.js";
import { PodaTurnOutbox, PodaUserInbox } from "../src/poda/terminal/user-inbox.js";

const HOUR = 3_600_000;
const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
const left = (remainingPercent: number, resetsAt = inMs(4 * HOUR)): QuotaWindow => ({ remainingPercent, resetsAt, resetsInSeconds: null, windowSeconds: null });
const plan = (harness: string, fiveHour: number, week = 80): QuotaSnapshot => ({
	source: harness, harness, billingModel: "plan", plan: null, capturedAt: new Date().toISOString(), stale: false, unknownReason: null,
	meters: { plan: { id: "plan", label: "plan", windows: { "5h": left(fiveHour), week: left(week, inMs(72 * HOUR)) } } },
});
const tempRoot = (t: TestContext): string => {
	const dir = mkdtempSync(join(tmpdir(), "poda-close-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
};
// Two readings of the same millisecond are one: the pause keeps them apart.
const settle = async (): Promise<void> => { await new Promise((resume) => setTimeout(resume, 3)); for (let tries = 0; tries < 30; tries++) await new Promise((resume) => setImmediate(resume)); };
const say = (result: { readonly content: readonly { readonly text: string }[] }): string => result.content.map((block) => block.text).join("\n");
const agent = (slot: string, harness: string, model: string): PodaAgentInfo => ({ slot, harness, model, effort: null, role: "Trabajo", canWrite: true, account: harness });
const AGENTS = [agent("work-1", "claude", "sonnet"), agent("work-2", "codex", "gpt-6.3-astra")];

/** A conversation with a false orchestrator, a false account and a false suggestion model. */
function screen(t: TestContext, setup: {
	readonly cli?: string;
	readonly root?: string;
	readonly limits?: Readonly<Record<string, number>>;
	readonly now?: () => QuotaSnapshot | null;
	readonly preference?: PodaInsightPreference | null;
	readonly ledger?: PodaDelegationLedger;
	readonly agents?: Partial<PodaConversationDeps["agents"]>;
	readonly tasks?: PodaConversationDeps["tasks"];
	/** The last reading of the turn does not come until the test says so. */
	readonly holdReading?: () => Promise<void> | null;
} = {}) {
	const root = setup.root ?? tempRoot(t);
	const home = process.env.IDU_HOME;
	process.env.IDU_HOME = root;
	t.after(() => void (home === undefined ? delete process.env.IDU_HOME : (process.env.IDU_HOME = home)));
	for (const [account, max] of Object.entries(setup.limits ?? {})) updateQuotaLimit(account, max, quotaLimitsPath(root));
	const records: PodaDelegationRecord[] = [];
	const sends: Parameters<PodaConversationDeps["orchestrator"]["send"]>[0][] = [];
	const asks: (readonly { readonly role: string; readonly text: string }[])[] = [];
	const answers: ((value: PodaInsight | null) => void)[] = [];
	const prefPath = join(root, "poda", "terminal.json");
	if (setup.preference) saveInsightPreference(setup.preference, prefPath);
	let quotaAsked = 0;
	let finish: (reply: PodaOrchestratorReply) => void = () => {};
	let panel: QuotaSnapshot | null = null;
	let chat!: PodaChatState;
	const conversation = new PodaConversation(
		{ chat: () => chat, setChat: (change) => void (chat = { ...chat, ...change }), notify: () => {}, openMissions: () => {}, openKeys: () => {}, quit: () => {} },
		{
			agents: { list: () => AGENTS, send: () => assert.fail("no agent"), ...setup.agents },
			orchestrator: { clis: () => [], send: (params) => { sends.push(params); return { cancel: () => {}, done: new Promise((resolve) => (finish = resolve)) }; } },
			info: {
				runs: () => [], runOutput: () => ({ status: "idle", text: "" }), stopRuns: async () => [], changes: async () => [], diff: async () => "", status: async () => [], quota: async () => [], sessions: () => [], list: async () => "", copy: async () => true, cliSessions: () => [], sessionTail: () => [],
				providerQuotas: async () => { panel = setup.now?.() ?? null; return []; },
				quotaReading: (group) => quotaReadingOf(panel, group.split(":")[1]),
			},
			workingDir: root, branch: null, isSecret: () => false, guardOk: () => true,
			delegations: setup.ledger ?? { record: (entry) => void records.push(entry), history: () => records },
			limits: { home: root, readQuota: async () => { quotaAsked += 1; const value = setup.now?.() ?? null; await setup.holdReading?.(); return value; } },
			...(setup.tasks ? { tasks: setup.tasks } : {}),
			insight: {
				ask: (history) => { asks.push(history); return { cancel: () => answers.shift()?.(null), done: new Promise((resolve) => answers.push(resolve)) }; },
				preference: { read: () => readInsightPreference(prefPath), save: (value) => saveInsightPreference(value, prefPath) },
			},
		},
	);
	chat = { ...conversation.initialChat(), orchestrator: { cli: setup.cli ?? "claude", profile: "principal", model: setup.cli === "codex" ? "gpt-6.3-astra" : "opus", effort: "auto" } };
	return {
		root, prefPath, records, sends, asks, conversation,
		chat: () => chat,
		set: (change: Partial<PodaChatState>) => void (chat = { ...chat, ...change }),
		quotaAsked: () => quotaAsked,
		said: () => chat.entries.map((entry) => entry.text).join("\n"),
		ask: async (text: string) => { chat = { ...chat, editor: { text, cursor: Array.from(text).length } }; conversation.press(undefined, { name: "return" }); await settle(); },
		poll: async () => { conversation.poll(Date.now(), true); await settle(); },
		end: async (text = "listo", ok = true) => { finish({ ok, text, slot: chat.orchestrator.cli, harness: chat.orchestrator.cli, model: chat.orchestrator.model, sessionId: "s1", durationMs: 5, tokens: null, notes: [], contextTokens: null }); await settle(); },
		suggest: async (value: PodaInsight | null) => { answers.shift()?.(value); await settle(); },
	};
}

function server(t: TestContext, setup: { readonly read: (account: string) => QuotaSnapshot | null; readonly limits: Readonly<Record<string, number>>; readonly extra?: Partial<DelegateToolOptions>; readonly agents?: readonly PodaAgentInfo[] }) {
	const root = tempRoot(t);
	for (const [account, max] of Object.entries(setup.limits)) updateQuotaLimit(account, max, quotaLimitsPath(root));
	const sent: string[] = [];
	const agents = setup.agents ?? AGENTS;
	const options: DelegateToolOptions = {
		port: {
			list: () => agents,
			send: ({ slot }): PodaAgentCall => {
				sent.push(slot);
				const ran = agents.find((candidate) => candidate.slot === slot)!;
				const reply: PodaAgentReply = { ok: true, text: "hecho", slot, harness: ran.harness, model: ran.model, sessionId: null, durationMs: 10, tokens: null, notes: [], runId: `IDU-${sent.length}` };
				return { cancel: () => {}, done: Promise.resolve(reply) };
			},
		},
		workingDir: root, clean: false, started: { count: 0 }, active: new Set(), runs: new Map(), busy: new Map(), answered: new Map(), accountSpend: new Map(), writing: { count: 0 },
		limits: { home: root, readQuota: async (account) => setup.read(account) },
		...setup.extra,
	};
	return { options, sent };
}

// ------------------------------------------------------------ 1: naming an agent does not lift the maximum

test("named agent: inside the maximum it runs; past it, it waits for an exception that serves for one run only", async (t) => {
	let left5h = 90;
	const s = screen(t, { limits: { claude: 20 }, now: () => plan("claude", left5h) });
	await s.ask("usa work-1 para esto");
	const inbox = new PodaUserInbox(s.sends[0]!.inbox!);
	const tool = server(t, { limits: { claude: 20 }, read: (account) => plan(account, left5h), extra: { inbox, namedSlots: s.sends[0]!.namedSlots! } });
	left5h = 85;
	await callDelegateTool({ need: "a", agent: "work-1" }, tool.options);
	assert.deepEqual(tool.sent, ["work-1"], "5 points of 20");
	left5h = 60;
	const refused = say(await callDelegateTool({ need: "b", agent: "work-1" }, tool.options));
	assert.deepEqual(tool.sent, ["work-1"]);
	assert.match(refused, /claude already used ~30% .*not starting work-1\. Use work-2 on another account instead\..*named.*PODA has told the user/s);
	await s.poll();
	assert.match(s.said(), /work-1 no arrancó: claude bajó 30 puntos de su ventana 5h en este turno \(tu máximo: 20\)/);
	assert.match(s.said(), /otra cuota: work-2/);
	assert.match(s.said(), /\/limite permitir work-1/);
	await s.poll();
	assert.equal(s.said().match(/no arrancó/g)!.length, 1, "told once");
	assert.equal(s.sends.length, 1, "no model was woken for it");

	await s.ask("/limite permitir work-1");
	assert.equal(s.sends.length, 1, "the orchestrator hears it with its next result");
	assert.match(inbox.messages().join(), /work-1/);
	// The result carries what the user wrote and does not wait for the agent, which starts.
	assert.match(say(await callDelegateTool({ need: "b", agent: "work-1" }, tool.options)), /work-1 puede arrancar una vez/);
	await settle();
	assert.deepEqual(tool.sent, ["work-1", "work-1"]);
	await callDelegateTool({ need: "c", agent: "work-1" }, tool.options);
	assert.deepEqual(tool.sent, ["work-1", "work-1"], "the exception was spent");
	assert.deepEqual(JSON.parse(readFileSync(quotaLimitsPath(s.root), "utf8")).limits, { claude: 20 }, "the maximum is the same");
	await s.end();
});

test("named agent: an automatic one stays blocked, one of another quota runs, and with nothing left no exception is offered", async (t) => {
	let left5h = 90;
	let week = 80;
	const s = screen(t, { limits: { claude: 20 }, now: () => plan("claude", left5h, week) });
	await s.ask("hazlo");
	const inbox = new PodaUserInbox(s.sends[0]!.inbox!);
	left5h = 60;
	const read = (account: string) => plan(account, left5h, account === "claude" ? week : 80);
	const automatic = server(t, { limits: { claude: 20 }, read, extra: { inbox } });
	assert.doesNotMatch(say(await callDelegateTool({ need: "b", agent: "work-1" }, automatic.options)), /named|told the user/);
	await callDelegateTool({ need: "b", agent: "work-2" }, automatic.options);
	assert.deepEqual(automatic.sent, ["work-2"]);
	await s.poll();
	assert.doesNotMatch(s.said(), /no arrancó/);
	week = 0;
	const named = server(t, { limits: { claude: 20 }, read, extra: { inbox, namedSlots: ["work-1"] } });
	assert.match(say(await callDelegateTool({ need: "b", agent: "work-1" }, named.options)), /week quota is at 0%/);
	await s.poll();
	assert.match(s.said(), /work-1 no arrancó: .*agotada/);
	assert.doesNotMatch(s.said(), /permitir work-1/);
	await s.end();
});

test("exception: only the screen of the turn can give it, it is of one agent, and without a turn there is nothing to allow", async (t) => {
	const root = tempRoot(t);
	const outbox = new PodaTurnOutbox(join(root, "runtime"));
	const inbox = new PodaUserInbox(outbox.address);
	assert.equal(inbox.takeException("work-1"), false);
	assert.equal(outbox.allowOnce("work-1"), true);
	assert.equal(new PodaUserInbox({ dir: outbox.address.dir, key: "0".repeat(64) }).takeException("work-1"), false);
	assert.equal(outbox.allowOnce("work-1"), true);
	assert.equal(inbox.takeException("work-2"), false);
	assert.deepEqual([inbox.takeException("work-1"), inbox.takeException("work-1")], [true, false]);
	outbox.withdraw();
	assert.equal(outbox.allowOnce("work-1"), false);
	const s = screen(t, { limits: { claude: 20 } });
	await s.ask("/limite permitir work-1");
	assert.match(s.said(), /No hay un turno en marcha/);
	assert.equal(s.sends.length, 0);
});

// ------------------------------------------------------------ 2: suggestions and privacy

test("suggestions: off until the user turns them on, saved between openings, and off means that nothing is asked", async (t) => {
	const s = screen(t);
	assert.equal(s.chat().insights, false, "a new installation");
	await s.ask("hola");
	await s.end();
	assert.equal(s.asks.length, 0);
	assert.doesNotMatch(s.said(), /sugerencias/i, "nothing changed for who never had them");
	await s.ask("/sugerencias");
	assert.match(s.said(), /Claude Haiku/);
	assert.match(s.said(), /cuota de Claude/);
	assert.equal(readInsightPreference(s.prefPath), null, "looking is not saying yes");
	await s.ask("/sugerencias si");
	await s.ask("otra");
	await s.end();
	assert.equal(s.asks.length, 1);
	await s.suggest(null);
	const again = screen(t, { root: s.root });
	assert.equal(again.chat().insights, true);
	await again.ask("/sugerencias no");
	for (const cli of ["claude", "codex"]) {
		const off = screen(t, { root: s.root, cli });
		assert.equal(off.chat().insights, false);
		await off.ask("hola");
		await off.end();
		off.set({ orchestrator: { cli: cli === "claude" ? "codex" : "claude", profile: "principal", model: "auto", effort: "auto" } });
		await off.ask("sigue");
		await off.end();
		assert.deepEqual([off.asks.length, off.records.filter((record) => record.kind === "aux").length], [0, 0]);
	}
});

test("suggestions: an installation that had them without a saved choice is told, not taken as consent", async (t) => {
	const s = screen(t);
	s.records.push({ v: 1, at: inMs(-HOUR), kind: "aux", aux: "suggestion", parent: null, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [] });
	await s.ask("hola");
	await s.end();
	await s.ask("otra");
	await s.end();
	assert.equal(s.asks.length, 0);
	assert.equal(s.said().match(/quedaron apagadas/g)?.length, 1);
});

test("suggestions: the settings of others stay, and a damaged file is off and is not written over", (t) => {
	const path = join(tempRoot(t), "poda", "terminal.json");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, '{"roots":["x"],"claudeLiveMessages":true}');
	saveInsightPreference("claude", path);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { roots: ["x"], claudeLiveMessages: true, suggestions: "claude" });
	writeFileSync(path, "{roto");
	assert.equal(readInsightPreference(path), "off");
	assert.throws(() => saveInsightPreference("all", path));
	assert.equal(readFileSync(path, "utf8"), "{roto");
});

test("suggestions: what was talked with another provider only goes to Claude when the user said so", async (t) => {
	const own = screen(t, { preference: "claude", cli: "codex" });
	await own.ask("pregunta para codex");
	await own.end("respuesta de codex");
	assert.equal(own.asks.length, 0);
	own.set({ orchestrator: { cli: "claude", profile: "principal", model: "opus", effort: "auto" } });
	await own.ask("pregunta para claude");
	await own.end("respuesta de claude");
	assert.deepEqual(own.asks[0]!.map((message) => message.text), ["pregunta para claude", "respuesta de claude"]);
	await own.suggest(null);
	const all = screen(t, { preference: "all", cli: "codex" });
	await all.ask("pregunta para codex");
	await all.end("respuesta de codex");
	assert.equal(all.asks.length, 1);
});

test("suggestions: critical data, a critical fleet or a restriction of the task keep them from being asked", async (t) => {
	const critical = screen(t, { preference: "all" });
	await critical.ask("revisa el login con oauth");
	await critical.end();
	await critical.ask("sigue");
	await critical.end();
	assert.equal(critical.asks.length, 0, "the level holds for the rest of the conversation");
	await critical.ask("/sugerencias estado");
	assert.match(critical.said(), /nivel crítico/);
	const fleet = screen(t, { preference: "all", agents: { fleets: () => ({ active: "x", source: "project", items: [{ name: "x", count: 1, tier: "critico", active: true }] }) } });
	await fleet.ask("hola");
	await fleet.end();
	assert.equal(fleet.asks.length, 0);
	const said = screen(t, { preference: "all" });
	await said.ask("Ordena el módulo. No ejecutar modelos adicionales.");
	await said.end();
	assert.equal(said.asks.length, 0);
	const kept = screen(t, { preference: "all", tasks: { enabled: true, startTask: () => ({ task: { id: "t1" }, write: { ok: true } }), getTask: () => ({ id: "t1", state: "active", constraints: ["No enviar nada fuera"] }), appendEvent: () => ({ ok: true }) } as unknown as NonNullable<PodaConversationDeps["tasks"]> });
	await kept.ask("hola");
	await kept.end();
	assert.equal(kept.asks.length, 0);
});

// ------------------------------------------------------------ 3: whose the suggestion is

test("suggestions: the spend is of the turn that asked for it, apart from the orchestrator, and never of the next one", async (t) => {
	let left5h = 90;
	const s = screen(t, { preference: "claude", limits: { claude: 5 }, now: () => plan("claude", left5h) });
	await s.ask("a");
	left5h = 88;
	await s.end();
	const account = tokenAccount("claude", { harness: "claude", captured: true, incomplete: false, reportedCostUsd: 0.001, tokens: { inputTokens: 900, outputTokens: 40, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null } });
	left5h = 80;
	await s.suggest({ recap: "r", suggestion: "s", costUsd: 0.001, account });
	const first = s.records.find((record) => record.kind === "turn")!;
	const aux = s.records.find((record) => record.kind === "aux")!;
	assert.deepEqual([aux.parent, aux.accounting?.newInput, aux.quota], [first.parent, 900, undefined]);
	assert.equal(first.turn!.quota!.after!.windows["5h"], 88);
	assert.equal(quotaUseOf(first, s.records)!["5h"]!.kind, "observed", "it was asked after the last reading of its turn");
	await s.ask("b");
	left5h = 79;
	await s.end();
	const second = s.records.filter((record) => record.kind === "turn")[1]!;
	assert.deepEqual([second.turn!.quota!.before!.windows["5h"], second.turn!.quota!.after!.windows["5h"], second.turn!.limit], [80, 79, undefined]);
	assert.ok(s.quotaAsked() <= 4, "two readings a turn at most, none for the suggestion");
});

test("suggestions: closing PODA while the last reading comes starts none", async (t) => {
	let release: (() => void) | null = null;
	let hold = false;
	const s = screen(t, { preference: "all", now: () => plan("claude", 90), holdReading: () => (hold ? new Promise<void>((resolve) => (release = resolve)) : null) });
	await s.ask("a");
	hold = true;
	await s.end();
	await s.conversation.cancelAndWait();
	release!();
	await settle();
	assert.equal(s.asks.length, 0);
	assert.equal(s.records.filter((record) => record.kind === "turn").length, 1, "the turn is kept all the same");
});

// ------------------------------------------------------------ 4: a turn is not lost

test("ledger: a turn is written as it starts and completed as it ends, and whoever reads it sees it once", async (t) => {
	const path = join(tempRoot(t), "delegations.jsonl");
	let left5h = 90;
	let release: (() => void) | null = null;
	let hold = false;
	const s = screen(t, { ledger: filePodaDelegationLedger(path), now: () => plan("claude", left5h), holdReading: () => (hold ? new Promise<void>((resolve) => (release = resolve)) : null) });
	const reader = filePodaDelegationLedger(path);
	await s.ask("a");
	const working = reader.history!();
	assert.deepEqual([working.length, working[0]!.turn!.unfinished, working[0]!.turn!.usage], [1, "working", null]);
	assert.equal(recentTasks(working)[0]!.state, "open", "not a failure");
	assert.equal(turnGroups(working).groups.length, 0);
	hold = true;
	left5h = 70;
	await s.end();
	const waiting = readPodaDelegations(path);
	assert.deepEqual([waiting.length, waiting[0]!.turn!.unfinished, waiting[0]!.turn!.ok, waiting[0]!.turn!.quota!.after], [1, "reading", true, null], "what a crash would leave now");
	release!();
	await settle();
	for (const records of [readPodaDelegations(path), reader.history!()]) {
		assert.equal(records.length, 1);
		assert.deepEqual([records[0]!.turn!.unfinished, records[0]!.turn!.quota!.before!.windows["5h"], records[0]!.turn!.quota!.after!.windows["5h"]], [undefined, 90, 70]);
	}
	assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 3, "three lines a turn at most, whatever it says");
});

test("ledger: a turn cut by a crash stays partial, and the next one does not replace it", async (t) => {
	const path = join(tempRoot(t), "delegations.jsonl");
	const cut = screen(t, { ledger: filePodaDelegationLedger(path) });
	await cut.ask("a");
	const next = screen(t, { ledger: filePodaDelegationLedger(path) });
	await next.ask("b");
	await next.end();
	assert.deepEqual(readPodaDelegations(path).map((record) => record.turn!.unfinished ?? "whole"), ["working", "whole"]);
	assert.ok(existsSync(path));
});
