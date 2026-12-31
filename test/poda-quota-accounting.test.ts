import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { QuotaSnapshot, QuotaWindow } from "../src/types.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, lookAt, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { PodaConversation, type PodaConversationDeps } from "../src/poda/terminal/conversation.js";
import { checkAccountLimit, quotaLimitsPath, quotaLimitsReport, quotaReadingOf, renewedBetween, updateQuotaLimit } from "../src/poda/terminal/limits.js";
import type { PodaInsightPreference } from "../src/poda/terminal/insight.js";
import type { PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { PodaUserInbox } from "../src/poda/terminal/user-inbox.js";
import { resultsSummary } from "../src/poda/terminal/results.js";
import { accountInput, accountOutput, accountWork, tokenAccount } from "../src/poda/terminal/token-accounting.js";
import { readTurnUsage, type TurnUsage } from "../src/poda/terminal/turn-usage.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
const flat = (text: string): string => text.replace(/\s+/g, " ");
const tempRoot = (t: TestContext): string => {
	const dir = mkdtempSync(join(tmpdir(), "poda-quota-acc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
};

const left = (remainingPercent: number | null, resetsAt: string | null = inMs(3 * DAY)): QuotaWindow => ({ remainingPercent, resetsAt, resetsInSeconds: null, windowSeconds: null });
const snapshot = (harness: string, meters: Record<string, Record<string, QuotaWindow>>, capturedAt = new Date().toISOString()): QuotaSnapshot => ({
	source: harness, harness, billingModel: "plan", plan: null, capturedAt, stale: false, unknownReason: null,
	meters: Object.fromEntries(Object.entries(meters).map(([id, windows]) => [id, { id, label: id === "gemini-models" ? "Gemini Models" : id === "claude-and-gpt-models" ? "Claude and GPT models" : "plan", windows }])),
});
const agy = (gemini: Record<string, QuotaWindow>, claudeAndGpt: Record<string, QuotaWindow>, capturedAt?: string): QuotaSnapshot => snapshot("antigravity", { "gemini-models": gemini, "claude-and-gpt-models": claudeAndGpt }, capturedAt);
const plan = (harness: string, fiveHour: number, week = 80, resetsAt = inMs(4 * HOUR)): QuotaSnapshot => snapshot(harness, { plan: { "5h": left(fiveHour, resetsAt), week: left(week) } });

const agent = (slot: string, harness: string, model: string, account: string | null = harness): PodaAgentInfo => ({ slot, harness, model, effort: null, role: "Trabajo", canWrite: true, account });
const GEMINI = agent("work-1", "antigravity", "gemini-helium-xhigh");
const GEMINI_2 = agent("work-3", "antigravity", "gemini-neon-high");
const CLAUDE_IN_AGY = agent("work-2", "antigravity", "claude-opus-5-5-high");

interface Setup {
	readonly agents: readonly PodaAgentInfo[];
	readonly read: (account: string) => QuotaSnapshot | null;
	readonly limits?: Readonly<Record<string, number>>;
	/** The agents do not end until the test says so. */
	readonly hold?: boolean;
	readonly extra?: Partial<DelegateToolOptions>;
}
function tool(t: TestContext, setup: Setup) {
	const root = tempRoot(t);
	for (const [account, max] of Object.entries(setup.limits ?? {})) updateQuotaLimit(account, max, quotaLimitsPath(root));
	const sent: string[] = [];
	const reads: string[] = [];
	const ends: (() => void)[] = [];
	const records: PodaDelegationRecord[] = [];
	const options: DelegateToolOptions = {
		port: {
			list: () => setup.agents,
			send: ({ slot }): PodaAgentCall => {
				sent.push(slot);
				const ran = setup.agents.find((candidate) => candidate.slot === slot)!;
				const reply: PodaAgentReply = { ok: true, text: "hecho", slot, harness: ran.harness, model: ran.model, sessionId: null, durationMs: 10, tokens: null, notes: [], runId: `IDU-${sent.length}` };
				return { cancel: () => {}, done: setup.hold ? new Promise((resolve) => ends.push(() => resolve(reply))) : Promise.resolve(reply) };
			},
		},
		workingDir: root, clean: false, started: { count: 0 }, active: new Set(), runs: new Map(), busy: new Map(), answered: new Map(), accountSpend: new Map(), writing: { count: 0 },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
		limits: { home: root, readQuota: async (account) => (reads.push(account), setup.read(account)) },
		...setup.extra,
	};
	return { root, options, sent, reads, records, end: () => ends.splice(0).forEach((finish) => finish()) };
}
const say = (result: { readonly content: readonly { readonly text: string }[] }): string => result.content[0]!.text;
const advice = async (t: TestContext, setup: Setup): Promise<string> => say(await callDelegateTool({ need: "revisa el módulo de pagos" }, tool(t, setup).options));

// ------------------------------------------------------------ block 1: quota groups

test("groups: Gemini at 94 % and Claude/GPT at 0 % only exhausts the agent of Claude/GPT, and the other way round", async (t) => {
	const agents = [GEMINI, CLAUDE_IN_AGY];
	const first = await advice(t, { agents, read: () => agy({ "5h": left(91, inMs(HOUR)), week: left(94) }, { week: left(0) }) });
	assert.match(first, /work-2: cuota agotada \(week\)\. Alternativa compatible: work-1, 91%\./);
	assert.doesNotMatch(first, /work-1: cuota agotada/);
	const second = await advice(t, { agents, read: () => agy({ "5h": left(91, inMs(HOUR)), week: left(0) }, { week: left(94) }) });
	assert.match(second, /work-1: cuota agotada \(week\)\. Alternativa compatible: work-2, 94%\./);
	assert.doesNotMatch(second, /work-2: cuota agotada/);
});

test("groups: two models of one group share its quota: one notice, and neither is the alternative of the other", async (t) => {
	const out = await advice(t, { agents: [GEMINI, GEMINI_2], read: () => agy({ week: left(0) }, { week: left(94) }) });
	assert.equal(out.match(/cuota agotada/g)?.length, 1);
	assert.match(out, /work-1: cuota agotada \(week\)\. Sin alternativa compatible en otro grupo de cuota\./);
});

test("groups: an agent of PODA Core, paid by API, is never the alternative to a CLI that ran out", async (t) => {
	const reader = { ...agent("explore-1", "claude", "claude-opus-5-5"), canWrite: false };
	const byApi = { ...agent("core.lectura", "poda-core", "simulado/modelo-a", null), canWrite: false };
	const out = await advice(t, { agents: [reader, byApi], read: () => plan("claude", 0, 0) });
	assert.match(out, /explore-1: cuota agotada \(\w+\)\. Sin alternativa compatible/);
	assert.match(await advice(t, { agents: [reader, { ...byApi, slot: "explore-2", harness: "otra" }], read: (account) => (account === "claude" ? plan("claude", 0, 0) : null) }), /Alternativa compatible: explore-2/, "any other one is");
});

test("groups: an unknown model, no reading and a reading that no longer holds are unknown, never exhausted", async (t) => {
	const unknown = agent("work-4", "antigravity", "modelo-nuevo");
	const out = await advice(t, { agents: [unknown, GEMINI], read: () => agy({ week: left(0) }, { week: left(0) }) });
	assert.doesNotMatch(out, /work-4: /, "nobody knows which of the two it spends");
	assert.doesNotMatch(out, /Alternativa compatible: work-4/, "it may be the exhausted one");
	assert.doesNotMatch(await advice(t, { agents: [GEMINI, CLAUDE_IN_AGY], read: () => null }), /cuota agotada/);
	const old = inMs(-3 * HOUR);
	assert.doesNotMatch(await advice(t, { agents: [GEMINI, CLAUDE_IN_AGY], read: () => agy({ week: left(0, inMs(-HOUR)) }, { week: left(0, null) }, old) }), /cuota agotada/, "renewed since, or old without a renewal date");
	// Until its renewal what is left only goes down, so it holds; how old it is, is said.
	assert.match(await advice(t, { agents: [GEMINI], read: () => agy({ week: left(0) }, { week: left(94) }, old) }), /work-1: cuota agotada \(week\), según una lectura de hace 3 h\./);
});

test("groups: each window keeps its own renewal", async (t) => {
	const out = await advice(t, { agents: [GEMINI, CLAUDE_IN_AGY], read: () => agy({ "5h": left(0, inMs(-HOUR)), week: left(15) }, { week: left(94) }) });
	assert.match(out, /work-1: 15% restante \(week\)\. Alternativa compatible: work-2, 94%\./);
});

test("groups: a run of Gemini does not hold back one of Claude/GPT, and a refusal offers the other group", async (t) => {
	const read = () => agy({ "5h": left(80, inMs(HOUR)), week: left(90) }, { "5h": left(80, inMs(HOUR)), week: left(90) });
	const both = tool(t, { agents: [GEMINI, CLAUDE_IN_AGY], read, limits: { antigravity: 20 }, hold: true });
	await callDelegateTool({ action: "start", need: "a", agent: "work-1" }, both.options);
	await callDelegateTool({ action: "start", need: "b", agent: "work-2" }, both.options);
	assert.deepEqual(both.sent, ["work-1", "work-2"]);
	const same = tool(t, { agents: [GEMINI, GEMINI_2, CLAUDE_IN_AGY], read, limits: { antigravity: 20 }, hold: true });
	await callDelegateTool({ action: "start", need: "a", agent: "work-1" }, same.options);
	const refused = say(await callDelegateTool({ action: "start", need: "b", agent: "work-3" }, same.options));
	assert.deepEqual(same.sent, ["work-1"]);
	assert.match(refused, /Use work-2 on another account instead\./);
	both.end();
	same.end();
});

test("groups: what Gemini went down is not counted against Claude/GPT, and each keeps its own start", async (t) => {
	const root = tempRoot(t);
	updateQuotaLimit("antigravity", 20, quotaLimitsPath(root));
	const values: [number, number][] = [[90, 90], [89, 88], [60, 87], [59, 60]];
	const deps = { home: root, readQuota: async () => { const [gemini, claude] = values.shift()!; return agy({ "5h": left(gemini, inMs(HOUR)) }, { "5h": left(claude, inMs(HOUR)) }); } };
	const accountSpend = new Map<string, number>();
	const check = (who: PodaAgentInfo) => checkAccountLimit({ account: "antigravity", slot: who.slot, model: who.model, agents: [GEMINI, CLAUDE_IN_AGY], deps, accountSpend });
	assert.equal((await check(GEMINI)).blocked, false);
	assert.equal((await check(CLAUDE_IN_AGY)).blocked, false);
	assert.equal((await check(CLAUDE_IN_AGY)).blocked, false, "only Gemini went down 30 points");
	assert.equal((await check(GEMINI)).blocked, true, "its start was not replaced by the check of the other group");
});

// ------------------------------------------------------------ block 2: /limite

test("/limite: each group with its windows, renewal and age, and unknown apart from exhausted", async (t) => {
	const root = tempRoot(t);
	updateQuotaLimit("claude", 20, quotaLimitsPath(root));
	const report = flat(await quotaLimitsReport({ orchestratorAccount: "claude", deps: { home: root, readQuota: async (account) => account === "antigravity" ? agy({ "5h": left(91, inMs(-HOUR)), week: left(94, inMs(3 * DAY + 60_000)) }, { week: left(0) }, inMs(-3 * HOUR)) : account === "claude" ? plan("claude", 59, 61, inMs(4 * HOUR + 60_000)) : null } }));
	assert.match(report, /claude plan desconocido · máximo 20% de la ventana corta por turno · leída hace <1 min · la usa el orquestador 5h 59% \(se renueva en 4 h\) · semana 61%/);
	assert.match(report, /antigravity plan desconocido · sin máximo · leída hace 3 h Gemini: 5h sin dato \(se renovó después de la lectura\) · semana 94% \(se renueva en 3 d\) Claude y GPT: semana agotada, 0%/);
	assert.match(report, /codex plan desconocido · sin máximo · cuota desconocida: sin lectura/);
	assert.match(report, /Al orquestador nunca lo detiene/);
	assert.match(report, /no arranca otro agente/);
});

// ------------------------------------------------------------ block 3: from the start of the turn

// Two readings of the same millisecond are one: the pause keeps them apart.
const settle = async (): Promise<void> => { await new Promise((resume) => setTimeout(resume, 3)); for (let tries = 0; tries < 30; tries++) await new Promise((resume) => setImmediate(resume)); };

/** A conversation with a false orchestrator. `now()` is what its account has left; `panel` is what the side panel last read. */
function screen(t: TestContext, setup: { readonly cli?: string; readonly model?: string; readonly limits: Readonly<Record<string, number>>; readonly now: () => QuotaSnapshot | null; readonly insight?: PodaConversationDeps["insight"] }) {
	const root = tempRoot(t);
	const home = process.env.IDU_HOME;
	process.env.IDU_HOME = root;
	t.after(() => void (home === undefined ? delete process.env.IDU_HOME : (process.env.IDU_HOME = home)));
	for (const [account, max] of Object.entries(setup.limits)) updateQuotaLimit(account, max, quotaLimitsPath(root));
	const records: PodaDelegationRecord[] = [];
	const asked: boolean[] = [];
	const sends: Parameters<PodaConversationDeps["orchestrator"]["send"]>[0][] = [];
	let cancelled = 0;
	let finish: (reply: PodaOrchestratorReply) => void = () => {};
	let panel: QuotaSnapshot | null = null;
	let chat!: PodaChatState;
	const conversation = new PodaConversation(
		{ chat: () => chat, setChat: (change) => void (chat = { ...chat, ...change }), notify: () => {}, openMissions: () => {}, openKeys: () => {}, quit: () => {} },
		{
			agents: { list: () => [], send: () => assert.fail("no agent") },
			orchestrator: { clis: () => [], send: (params) => { sends.push(params); return { cancel: () => void (cancelled += 1), done: new Promise((resolve) => (finish = resolve)) }; } },
			info: {
				runs: () => [], runOutput: () => ({ status: "idle", text: "" }), stopRuns: async () => [], changes: async () => [], diff: async () => "", status: async () => [], quota: async () => [], sessions: () => [], list: async () => "", copy: async () => true, cliSessions: () => [], sessionTail: () => [],
				providerQuotas: async () => { panel = setup.now(); return []; },
				quotaReading: (group) => quotaReadingOf(panel, group.split(":")[1]),
			},
			workingDir: root, branch: null, isSecret: () => false, guardOk: () => true,
			delegations: { record: (entry) => void records.push(entry), history: () => records },
			limits: { home: root, readQuota: async (_account, fresh) => (asked.push(fresh), setup.now()) },
			...(setup.insight ? { insight: setup.insight } : {}),
		},
	);
	chat = { ...conversation.initialChat(), orchestrator: { cli: setup.cli ?? "claude", profile: "principal", model: setup.model ?? "opus", effort: "auto" } };
	const cli = chat.orchestrator.cli;
	return {
		root, records, asked, sends, conversation,
		chat: () => chat,
		cancelled: () => cancelled,
		notices: () => chat.entries.filter((entry) => entry.text.startsWith("Aviso de tu límite")).map((entry) => entry.text),
		turn: () => records.filter((record) => record.kind === "turn").at(-1)!,
		ask: async (text: string) => { chat = { ...chat, editor: { text, cursor: Array.from(text).length } }; conversation.press(undefined, { name: "return" }); await settle(); },
		/** The panel reads the quotas again, as it does every minute. */
		panel: async () => { conversation.poll(Date.now(), true); await settle(); },
		end: async () => { finish({ ok: true, text: "listo", slot: cli, harness: cli, model: chat.orchestrator.model, sessionId: "s1", durationMs: 5, tokens: null, notes: [], contextTokens: null }); await settle(); },
	};
}

test("turn limit: without any delegation it is told once, stops nothing, wakes nobody and is kept in the record", async (t) => {
	let left5h = 90;
	const s = screen(t, { limits: { claude: 10 }, now: () => plan("claude", left5h) });
	await s.ask("arregla el módulo");
	left5h = 85;
	await s.panel();
	assert.deepEqual(s.notices(), [], "5 points of 10");
	left5h = 78;
	await s.panel();
	left5h = 70;
	await s.panel();
	assert.equal(s.notices().length, 1);
	assert.match(s.notices()[0]!, /claude bajó 12 puntos de su ventana 5h en este turno \(tu máximo: 10\)\. No detengo nada/);
	assert.deepEqual([s.cancelled(), s.sends.length, s.chat().pending !== null], [0, 1, true], "the turn goes on and no message was sent for this");
	await s.end();
	assert.equal(s.notices().length, 1);
	const { limit, quota } = s.turn().turn!;
	assert.deepEqual([limit!.group, limit!.window, limit!.max, limit!.used, limit!.partial], ["claude", "5h", 10, 12, undefined]);
	assert.deepEqual([quota!.before!.windows["5h"], quota!.after!.windows["5h"]], [90, 70]);
	assert.equal(s.asked.length, 2, "the reading of the start and that of the end, as before: none for the limit");
	left5h = 66;
	await s.panel();
	left5h = 64;
	await s.ask("otra cosa");
	left5h = 60;
	await s.end();
	assert.equal(s.notices().length, 1, "another turn starts its own count");
	await s.ask("y otra");
	left5h = 40;
	await s.end();
	assert.deepEqual([s.turn().turn!.quota!.before!.windows["5h"], s.turn().turn!.limit!.used, s.notices().length], [60, 20, 2], "it starts where the last one ended, and is an episode of its own");
	assert.equal(s.asked.length, 4, "one reading as each turn ended and one at the very start");
});

test("turn limit: a short turn is told as it ends, and without a ceiling nothing is said or written", async (t) => {
	let left5h = 90;
	const s = screen(t, { limits: { claude: 10 }, now: () => plan("claude", left5h) });
	await s.ask("a");
	left5h = 80;
	await s.end();
	assert.match(s.notices().join(), /bajó 10 puntos .* en el turno que acaba de terminar .*No se detuvo nada\./);
	left5h = 90;
	const free = screen(t, { limits: {}, now: () => plan("claude", left5h) });
	await free.ask("a");
	assert.equal(new PodaUserInbox(free.sends[0]!.inbox!).note(), null);
	left5h = 20;
	await free.end();
	assert.deepEqual([free.notices().length, free.turn().turn!.limit], [0, undefined]);
});

test("turn limit: a renewal, or no reading at the start, is said and never counted as use", async (t) => {
	let current: QuotaSnapshot | null = plan("claude", 90, 80, inMs(HOUR));
	const renewed = screen(t, { limits: { claude: 10 }, now: () => current });
	await renewed.ask("a");
	current = plan("claude", 70, 80, inMs(6 * HOUR));
	await renewed.panel();
	assert.deepEqual(renewed.notices(), [], "another window: the 20 points are not of this turn");
	current = plan("claude", 55, 80, inMs(6 * HOUR));
	await renewed.panel();
	assert.match(renewed.notices().join(), /bajó 15 puntos .*Contado desde que esa ventana se renovó durante el turno\./);
	let left5h: number | null = null;
	// Read when it is asked, as an account is: one from before the end does not close the turn.
	const late = screen(t, { limits: { claude: 10 }, now: () => (left5h === null ? null : plan("claude", left5h)) });
	await late.ask("a");
	left5h = 60;
	await late.panel();
	left5h = 48;
	await late.end();
	assert.match(late.notices().join(), /bajó 12 puntos .*Contado desde la primera lectura del turno, no desde su inicio\./);
	assert.equal(late.turn().turn!.limit!.partial, "first");
});

test("turn limit: an orchestrator of Antigravity counts and keeps only the quota of its model", async (t) => {
	let values: [number, number] = [90, 90];
	const s = screen(t, { cli: "antigravity", model: "gemini-helium-high", limits: { antigravity: 10 }, now: () => agy({ "5h": left(values[0], inMs(HOUR)) }, { "5h": left(values[1], inMs(HOUR)) }) });
	await s.panel();
	await s.ask("a");
	values = [85, 20];
	await s.panel();
	assert.deepEqual(s.notices(), [], "the 70 points are of Claude and GPT");
	values = [79, 20];
	await s.panel();
	assert.match(s.notices().join(), /antigravity \(Gemini\) bajó 11 puntos/);
	await s.end();
	assert.deepEqual(s.turn().turn!.quota!.before!.windows, { "5h": 90 });
	assert.equal(s.asked.length, 0, "it only answers through a model: never asked");
});

test("turn limit: what the orchestrator used before its first agent counts, through a signed note and without another reading", async (t) => {
	let left5h = 90;
	const s = screen(t, { limits: { claude: 20 }, now: () => plan("claude", left5h) });
	await s.ask("a");
	const inbox = new PodaUserInbox(s.sends[0]!.inbox!);
	left5h = 60;
	const agents = [agent("work-1", "claude", "sonnet"), agent("work-2", "codex", "gpt-6.3-astra")];
	const read = (account: string) => plan(account, left5h);
	const server = tool(t, { agents, read, limits: { claude: 20 }, extra: { inbox } });
	const refused = say(await callDelegateTool({ need: "b", agent: "work-1" }, server.options));
	assert.deepEqual([server.sent, server.reads], [[], ["claude"]]);
	assert.match(refused, /claude already used ~30% of its short quota window this turn \(limit 20%\/turn\); not starting work-1\. Use work-2 on another account instead\.$/);
	assert.equal(inbox.messages().length, 0, "the note is not a message of the user");
	await callDelegateTool({ need: "b", agent: "work-2" }, server.options);
	assert.deepEqual(server.sent, ["work-2"], "another quota goes on");
	// Named by the user in the message: that alone does not lift the maximum.
	const named = tool(t, { agents, read, limits: { claude: 20 }, extra: { inbox, namedSlots: ["work-1"] } });
	await callDelegateTool({ need: "b", agent: "work-1" }, named.options);
	assert.deepEqual(named.sent, []);
	// Without the note it starts, and the next one says that the count is partial.
	const blind = tool(t, { agents, read, limits: { claude: 20 } });
	await callDelegateTool({ need: "b", agent: "work-1" }, blind.options);
	left5h = 30;
	assert.match(say(await callDelegateTool({ need: "c", agent: "work-1" }, blind.options)), /~30% .*Counted from the first quota reading of this turn, not from its start\./);
	// Another key did not write it.
	assert.equal(new PodaUserInbox({ dir: s.sends[0]!.inbox!.dir, key: "0".repeat(64) }).note(), null);
	await s.end();
});

test("turn limit: the renewal of a window nobody has used slides with the clock and is not a renewal", () => {
	const at = Date.now();
	const iso = (ms: number) => new Date(at + ms).toISOString();
	assert.equal(renewedBetween({ at: iso(0), resetsAt: iso(5 * HOUR) }, { at: iso(HOUR), resetsAt: iso(6 * HOUR) }), false);
	assert.equal(renewedBetween({ at: iso(0), resetsAt: iso(HOUR / 2) }, { at: iso(HOUR), resetsAt: iso(5 * HOUR) }), true);
	assert.equal(renewedBetween({ at: iso(0), resetsAt: iso(HOUR) }, { at: iso(60_000), resetsAt: iso(6 * HOUR) }), true);
});

// ------------------------------------------------------------ block 5: the suggestions

test("suggestions: with the consent of the user they go to Claude whatever the orchestrator, only after a good answer, and /sugerencias stops every call", async (t) => {
	const asked: (readonly { readonly text: string }[])[] = [];
	let choice: PodaInsightPreference = "all";
	const s = screen(t, { cli: "codex", model: "gpt-6.3-astra", limits: {}, now: () => null, insight: { preference: { read: () => choice, save: (value) => void (choice = value) }, ask: (history) => { asked.push(history); return { cancel: () => {}, done: Promise.resolve({ recap: "r", suggestion: "s", costUsd: null, account: null }) }; } } });
	await s.ask("hola");
	assert.equal(asked.length, 0);
	await s.end();
	assert.deepEqual(asked.map((history) => history.map((message) => message.text)), [["hola", "listo"]]);
	const aux = s.records.find((record) => record.kind === "aux")!;
	assert.deepEqual([aux.aux, aux.harness, aux.model, aux.source!.group, aux.quota], ["suggestion", "claude", "haiku", "claude", undefined]);
	await s.ask("/sugerencias");
	await s.ask("otra");
	await s.end();
	assert.equal(asked.length, 1);
});

// ------------------------------------------------------------ block 4: /resultados

const account = (input: number | null, output: number | null, cacheRead: number | null, cacheWrite: number | null) =>
	tokenAccount("claude", { harness: "claude", captured: true, incomplete: false, reportedCostUsd: null, tokens: { inputTokens: input, outputTokens: output, reasoningTokens: null, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, totalTokens: null } })!;
let turns = 0;
function turn(own: ReturnType<typeof account> | null, fields: Partial<TurnUsage> = {}): PodaDelegationRecord {
	turns += 1;
	const usage: TurnUsage = { ...readTurnUsage("claude", []), model: "claude-opus-5-6", account: own, partial: false, ...fields };
	return { v: 1, at: new Date(Date.now() - turns * 60_000).toISOString(), kind: "turn", parent: `poda-terminal:q:${turns}`, task: `poda-terminal:q:${turns}`, asked: "", slot: null, words: [], needHash: "h", files: 0, labels: [], turn: { cli: "claude", model: "claude-opus-5-6", effort: "auto", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 60_000, usage, quota: null } };
}

test("/resultados: each average says how many turns it has, not those of another one", () => {
	const history = [
		...Array.from({ length: 5 }, () => turn(account(1_000, 1_000, 100_000, 8_000))),
		// Work without a figure of the cache read.
		...Array.from({ length: 3 }, () => turn(account(1_000, 1_000, null, 8_000))),
		// Nothing at all.
		...Array.from({ length: 2 }, () => turn(null)),
	];
	const out = flat(resultsSummary(history, [], Date.now()));
	assert.match(out, /10 turnos · 10k tokens de trabajo por turno en 8 de 10 \(pocos datos\) · 100k de caché leída por turno en 5 de 10 \(pocos datos\) · 8k de caché escrita por turno en 8 de 10 \(pocos datos\)/);
});

test("accounting: the same message twice is counted once, and work plus cache read is the whole input plus the output", () => {
	const usage = { input_tokens: 100, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 30_000, output_tokens: 400 };
	const message = JSON.stringify({ type: "assistant", message: { id: "m1", model: "claude-opus-5-6", usage, content: [] } });
	const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s", result: "listo", usage });
	const own = readTurnUsage("claude", [message, message, result]).account!;
	assert.deepEqual([own.newInput, own.cacheWrite, own.cacheRead, accountOutput(own)], [100, 2_000, 30_000, 400]);
	assert.equal(accountWork(own)! + own.cacheRead!, accountInput(own)! + accountOutput(own)!);
});

// ------------------------------------------------------------ block 6: what is read again

test("looks: a turn tells apart the first read, another range, a changed one, a compacted one and the same again, and keeps no text", (t) => {
	const root = tempRoot(t);
	const file = join(root, "a.ts");
	const write = (third: string) => writeFileSync(file, `const one = 1;\nconst two = 2;\n${third}\n`);
	write("const three = 3;");
	const lines: string[] = [];
	let id = 0;
	const read = (look: string, options: { readonly parent?: string } = {}): void => {
		id += 1;
		const from = options.parent ? { parent_tool_use_id: options.parent } : {};
		const seen = lookAt(root, look);
		lines.push(JSON.stringify({ type: "assistant", ...from, message: { id: `m${id}`, model: "claude-opus-5-6", content: [{ type: "tool_use", id: `t${id}`, name: "mcp__idu-pi__idu_do", input: { look } }] } }));
		lines.push(JSON.stringify({ type: "user", ...from, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${id}`, content: seen.content, ...(seen.isError ? { is_error: true } : {}) }] } }));
	};
	read("a.ts:1-2"); // first
	read("a.ts?three"); // other
	read("a.ts:1-2"); // again
	write("const three = 33333;");
	read("a.ts:1-2"); // again: the change is in another line
	read("a.ts?three"); // changed
	lines.push(JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "c1" }));
	read("a.ts:1-2"); // compacted
	read("nothing.ts"); // an error is not a read
	read("a.ts:1-2", { parent: "agent-1" }); // another reader
	const usage = readTurnUsage("claude", lines);
	const size = lookAt(root, "a.ts:1-2").content.map((block) => block.text).join("").length;
	const { againChars, ...counts } = usage.looks!;
	assert.deepEqual(counts, { first: 1, other: 1, changed: 1, compacted: 1, again: 2 });
	assert.ok(Math.abs(againChars - 2 * size) <= 4);
	assert.doesNotMatch(JSON.stringify(usage), /a\.ts|const one/);
	assert.equal(readTurnUsage("claude", []).looks, undefined, "not seen is not zero");
	assert.match(flat(resultsSummary([turn(account(1, 1, 1, 1), { looks: usage.looks!, calls: usage.calls })], [], Date.now())), /2 de 6 miradas medidas repitieron lo mismo sin cambios/);
});

test("/resultados: the counters say that they are agents avoided, not reads", () => {
	const held = (label: "recall" | "repeat"): PodaDelegationRecord => ({ v: 1, at: new Date(Date.now() - 1_000).toISOString(), kind: "held", parent: "poda-terminal:q:1", asked: "", slot: null, words: [], needHash: label, files: 0, labels: [label] });
	assert.match(flat(resultsSummary([held("recall"), held("repeat"), held("repeat")], [], Date.now())), /1 agente evitado por memoria · 2 agentes evitados por repetición/);
});
