import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { classifyStructuredEnvelopeError, describeOutcome, extractSummaryOutcome } from "../src/summary.js";
import { idupiAgentPort, logEndedWithError, type PodaAgentInfo, type PodaAgentPort, type PodaAgentReply, type PodaPortDeps } from "../src/poda/terminal/agents.js";
import { markUserStop, settleUserStop } from "../src/poda/terminal/user-stops.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { outcomeOf, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { agentStandings, learningSummary } from "../src/poda/terminal/learning.js";
import { resultsSummary } from "../src/poda/terminal/results.js";
import { taskDetail } from "../src/poda/terminal/task-view.js";
import type { PriceBook } from "../src/poda/terminal/costs.js";
import type { DelegateResult, RunRecord } from "../src/types.js";

const BOOK: PriceBook = { find: () => null };
const flat = (text: string): string => text.replace(/\s+/g, " ");
const settle = (ms = 15): Promise<void> => new Promise((done) => setTimeout(done, ms));
const AGENTS: PodaAgentInfo[] = [
	{ slot: "work-2", harness: "pi", model: "deepseek/deepseek-v4.1-flash", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "work-3", harness: "opencode", model: "vercel/deepseek/deepseek-v4.1-flash-1214", effort: null, role: "Trabajo", canWrite: true },
];

/** A log with the same event sequence and fields as the two real Pi runs that a provider cut. */
function piCutLog(): string {
	const error = "Connection error: provider stream closed before finishing";
	const events: Record<string, unknown>[] = [
		{ type: "session", version: 3, id: "sess-cut", timestamp: "2026-12-29T08:36:08.000Z", cwd: "C:/project" },
		{ type: "agent_start" },
		{ type: "turn_start" },
		{ type: "message_start", message: { role: "system", content: [] } },
		{ type: "message_end", message: { role: "system", content: [] } },
		{
			type: "message_start",
			message: { role: "assistant", content: [], api: "openai-completions", provider: "commandcode", model: "deepseek-v4.1-flash", usage: {}, stopReason: undefined, timestamp: "2026-12-29T08:36:09.000Z", errorMessage: undefined, durationMs: 1, thinkingLevel: "max" },
		},
		{
			type: "message_end",
			message: {
				role: "assistant", api: "openai-completions", provider: "commandcode", model: "deepseek-v4.1-flash",
				usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
				stopReason: "stop", timestamp: "2026-12-29T08:36:10.000Z", errorMessage: undefined, durationMs: 10, thinkingLevel: "max",
				content: [{ type: "text", text: "Voy a aplicar los cambios." }],
			},
		},
		{ type: "turn_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Voy a aplicar los cambios." }] }, toolResults: [] },
		{ type: "tool_execution_start", toolName: "read", args: { path: "a.ts" } },
		{ type: "tool_execution_end", toolName: "read", result: {}, isError: false },
	];
	for (let attempt = 1; attempt <= 3; attempt++) {
		const message = { role: "assistant", content: [], api: "openai-completions", provider: "commandcode", model: "deepseek-v4.1-flash", usage: {}, stopReason: "error", timestamp: "2026-12-29T09:00:00.000Z", errorMessage: error, durationMs: 5, thinkingLevel: "max" };
		events.push({ type: "message_start", message });
		events.push({ type: "message_end", message });
		events.push({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: error }, toolResults: [] });
		events.push({ type: "agent_end", messages: [], willRetry: attempt < 3 });
		if (attempt < 3) {
			events.push({ type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 1000, errorMessage: error });
			events.push({ type: "entry_appended", entry: { type: "custom", id: `e${attempt}`, parentId: null, timestamp: "2026-12-29T09:00:01.000Z", targetId: null, replacement: true } });
			events.push({ type: "agent_start" }, { type: "turn_start" });
		}
	}
	events.push({ type: "auto_retry_end", success: false, attempt: 3, finalError: error });
	events.push({ type: "agent_settled", aborted: false });
	return events.map((event) => JSON.stringify(event)).join("\n");
}

/** The same shape, but the intermediate error recovered and the last assistant turn finished normally. */
function piRecoveredLog(): string {
	const error = "Connection error: provider stream closed before finishing";
	const ok = { type: "text", text: "Trabajo terminado." };
	const message = (stopReason: string, content: unknown[], errorMessage?: string) => ({
		role: "assistant", content, api: "openai-completions", provider: "commandcode", model: "deepseek-v4.1-flash",
		usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
		stopReason, timestamp: "2026-12-29T09:00:00.000Z", errorMessage, durationMs: 5, thinkingLevel: "max",
	});
	const events: Record<string, unknown>[] = [
		{ type: "session", version: 3, id: "sess-recovered", timestamp: "2026-12-29T08:36:08.000Z", cwd: "C:/project" },
		{ type: "agent_start" }, { type: "turn_start" },
		{ type: "message_start", message: message("error", [], error) },
		{ type: "message_end", message: message("error", [], error) },
		{ type: "turn_end", message: message("error", [], error), toolResults: [] },
		{ type: "agent_end", messages: [], willRetry: true },
		{ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: error },
		{ type: "entry_appended", entry: { type: "custom", id: "e1", parentId: null, timestamp: "2026-12-29T09:00:01.000Z", targetId: null, replacement: true } },
		{ type: "agent_start" }, { type: "turn_start" },
		{ type: "message_start", message: message("stop", [ok]) },
		{ type: "message_end", message: message("stop", [ok]) },
		{ type: "turn_end", message: message("stop", [ok]), toolResults: [] },
		{ type: "agent_end", messages: [], willRetry: false },
		{ type: "auto_retry_end", success: true, attempt: 1 },
		{ type: "agent_settled", aborted: false },
	];
	return events.map((event) => JSON.stringify(event)).join("\n");
}

function piUsage(): NonNullable<DelegateResult["usage"]> {
	return {
		harness: "pi", captured: true, incomplete: false, reportedCostUsd: null,
		tokens: { inputTokens: 2_062_588, outputTokens: 90_560, reasoningTokens: 32_073, cacheReadTokens: 7_781_248, cacheWriteTokens: 0, totalTokens: 9_934_396 },
	} as unknown as NonNullable<DelegateResult["usage"]>;
}

function managerFor(result: DelegateResult): NonNullable<PodaPortDeps["manager"]> {
	return {
		delegate: async () => ({ runId: result.runId }) as DelegateResult,
		getStatus: () => ({ runId: result.runId, status: result.status, logPath: result.logPath, profile: { harness: result.harness }, usage: result.usage, isResumed: false } as unknown as RunRecord),
		getResult: () => result,
		waitForCompletion: async () => result,
	};
}

function tempDir(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-telemetry-868-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
}

function ledgerOptions(port: PodaAgentPort, workingDir: string, parent: string, records: PodaDelegationRecord[]): DelegateToolOptions {
	return { port, workingDir, clean: false, parent, ledger: { record: (entry) => void records.push(entry), history: () => records } };
}

async function throughManager(t: TestContext, result: Omit<DelegateResult, "runId" | "logPath" | "startedAt" | "completedAt" | "profile" | "sessionId" | "exitCode" | "harness">, log: string): Promise<{ readonly records: PodaDelegationRecord[]; readonly now: number }> {
	const dir = tempDir(t);
	const logPath = join(dir, "run.log");
	writeFileSync(logPath, log, "utf8");
	const now = Date.parse("2026-12-29T10:00:00.000Z");
	const full: DelegateResult = {
		runId: "IDU-20260101000002-work-2-bbbb", sessionId: "sess-1", profile: "work-2", harness: "pi", model: "deepseek/deepseek-v4.1-flash",
		exitCode: 0, startedAt: "2026-12-29T08:36:08.000Z", completedAt: "2026-12-29T09:15:36.000Z", logPath,
		...result,
	};
	const records: PodaDelegationRecord[] = [];
	const port = idupiAgentPort({ manager: managerFor(full) });
	await callDelegateTool({ need: "termina el encargo", agent: "work-2" }, ledgerOptions(port, dir, "poda-terminal:t:1", records));
	return { records, now: Date.parse(records[0]!.at) + 1_000 || now };
}

test("audit-1: last assistant closure decides, aborted is incomplete, blocks join, real transport errors still classify, header is not output", async (t) => {
	const lines = (...events: object[]): string => events.map((event) => JSON.stringify(event)).join("\n");
	// 1. Pi closing only with turn_end length; and an earlier toolUse followed by a normal turn_end.
	const onlyTurnEnd = extractSummaryOutcome(lines({ type: "turn_end", message: { role: "assistant", stopReason: "length", content: [{ type: "text", text: "partial" }] } }), "pi");
	assert.match(onlyTurnEnd.incomplete ?? "", /length limit/);
	assert.equal(onlyTurnEnd.summary, "partial");
	const recovered = extractSummaryOutcome(
		lines(
			{ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] } },
			{ type: "turn_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
		),
		"pi",
	);
	assert.equal(recovered.incomplete, undefined);
	assert.equal(recovered.summary, "done");

	// 2. Aborted Pi turn is interrupted, not a finished answer nor a provider failure.
	const abortedLog = lines(
		{ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "partial work" }] } },
		{ type: "agent_settled", aborted: true },
	);
	const aborted = extractSummaryOutcome(abortedLog, "pi");
	assert.match(aborted.incomplete ?? "", /abort/i);
	assert.equal(aborted.summary, "partial work");
	assert.equal(aborted.protocolError, undefined);
	assert.equal(aborted.failureOrigin, undefined);
	const plain = await throughManager(t, { status: "completed", summary: describeOutcome(aborted), partial: true }, abortedLog);
	assert.equal(plain.records.find((entry) => entry.kind === "run")!.outcome, "incomplete");
	const previousHome = process.env.IDU_HOME;
	process.env.IDU_HOME = tempDir(t);
	t.after(() => {
		if (previousHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previousHome;
	});
	markUserStop("IDU-20260101000002-work-2-bbbb");
	settleUserStop("IDU-20260101000002-work-2-bbbb", "stopped");
	const stopped = await throughManager(t, { status: "completed", summary: describeOutcome(aborted), partial: true }, abortedLog);
	const stoppedRun = stopped.records.find((entry) => entry.kind === "run")!;
	assert.deepEqual([stoppedRun.outcome, stoppedRun.stoppedBy], ["stopped", "user"]);

	// 3. All text blocks of the same final message are kept.
	const piBlocks = extractSummaryOutcome(
		lines({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "High: a.ts loses updates" }, { type: "text", text: "No other problems found." }] } }),
		"pi",
	);
	assert.match(piBlocks.summary, /High: a\.ts loses updates/);
	assert.match(piBlocks.summary, /No other problems found/);
	const claudeBlocks = extractSummaryOutcome(
		lines({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "High: a.ts loses updates" }, { type: "text", text: "No other problems found." }] } }),
		"claude",
	);
	assert.match(claudeBlocks.summary, /High: a\.ts loses updates/);
	assert.match(claudeBlocks.summary, /No other problems found/);

	// 4. A generic word like network is not a transport failure; real cuts still are.
	assert.deepEqual(
		[classifyStructuredEnvelopeError({ message: "AssertionError: network should be disabled" }).errorClass, classifyStructuredEnvelopeError({ message: "AssertionError: network should be disabled" }).failureOrigin],
		["HARNESS_ERROR_ENVELOPE", "cli_protocol"],
	);
	assert.equal(classifyStructuredEnvelopeError({ message: "Connection error" }).errorClass, "PROVIDER_UNAVAILABLE");
	assert.equal(classifyStructuredEnvelopeError({ message: "stream error" }).errorClass, "PROVIDER_UNAVAILABLE");
	assert.equal(classifyStructuredEnvelopeError({ status: 500 }).errorClass, "PROVIDER_UNAVAILABLE");

	// 5. A JSON error quoted in the log header is not an event of the run.
	const quoted = JSON.stringify({ type: "result", is_error: true, result: "QUOTED" });
	const headerLog = ["=== IDU RUN START: IDU-1 ===", "Time: now", "Session: s (Parent: none)", "Harness: pi", `Command: pi ${quoted}`, "WorkingDir: C:\\p", "Runner PID: 1", "===========================================", "", "All done.", "", "=== PROCESS CLOSED WITH CODE 0 ==="].join("\n");
	assert.equal(logEndedWithError(headerLog), false);
	assert.equal(extractSummaryOutcome(headerLog, "pi").summary, "All done.");
});

test("telemetry 868: Pi provider cut is incomplete, keeps provider origin, is never good and /resultados says it", async (t) => {
	const log = piCutLog();
	const out = extractSummaryOutcome(log, "pi");
	assert.match(out.incomplete ?? "", /Pi error: Connection error/);
	assert.equal(out.protocolError, undefined);
	assert.equal(out.errorClass, "PROVIDER_UNAVAILABLE");
	assert.equal(out.failureOrigin, "provider_or_account");
	assert.equal(out.summary, "Voy a aplicar los cambios.");
	assert.equal(logEndedWithError(log), true, "the real end shape (auto_retry_end success=false) is recognized");

	const { records, now } = await throughManager(t, {
		status: "completed",
		summary: describeOutcome(out),
		partial: true,
		errorClass: out.errorClass,
		failureOrigin: out.failureOrigin,
		usage: piUsage(),
	}, log);
	const record = records.find((entry) => entry.kind === "run")!;
	assert.equal(record.outcome, "incomplete");
	assert.equal(outcomeOf(record), "incomplete");
	assert.equal(record.failureOrigin, "provider_or_account");
	assert.equal(record.errorClass, "PROVIDER_UNAVAILABLE");
	assert.equal(record.ok, true);
	assert.equal(record.accounting?.partial, true, "a cut run's spend is a lower bound");

	const standing = agentStandings(records, now).get("work-2")!;
	assert.deepEqual([standing.runs, standing.good, standing.incomplete], [0, 0, 1], "its provider cut it: neither a good run of the agent nor a bad one");
	assert.equal(agentStandings(records.map((entry) => ({ ...entry, failureOrigin: undefined })), now).get("work-2")!.runs, 0, "half done without a known cause is neither good nor bad");
	assert.notEqual(record.outcome, "failed");
	const learning = flat(learningSummary(records, now));
	assert.match(learning, /work-2\s+0 · 0 bien.*1 incompletas/);
	assert.doesNotMatch(learning, /falló/);

	const results = flat(resultsSummary(records, [], now, BOOK));
	assert.match(results, /1 a medias/);
	const detail = flat(taskDetail(records, 1, BOOK)!);
	assert.match(detail, /work-2 .+ · a medias, corte del proveedor/);
	assert.match(detail, /1 a medias/);
});

test("telemetry 868: an intermediate error that recovered stays finished and good", async (t) => {
	const log = piRecoveredLog();
	const out = extractSummaryOutcome(log, "pi");
	assert.equal(out.incomplete, undefined);
	assert.equal(out.protocolError, undefined);
	assert.equal(out.failureOrigin, undefined);
	assert.equal(out.errorClass, undefined);
	assert.equal(out.summary, "Trabajo terminado.");
	assert.equal(logEndedWithError(log), false);

	const { records, now } = await throughManager(t, {
		status: "completed",
		summary: describeOutcome(out),
		partial: false,
		usage: piUsage(),
	}, log);
	const record = records.find((entry) => entry.kind === "run")!;
	assert.equal(record.outcome, "finished");
	assert.equal(record.failureOrigin, undefined);
	assert.equal(record.accounting?.partial, undefined);
	const standing = agentStandings(records, now).get("work-2")!;
	assert.deepEqual([standing.runs, standing.good, standing.incomplete], [1, 1, 0]);
	const detail = flat(taskDetail(records, 1, BOOK)!);
	assert.match(detail, /work-2 .+ · terminó/);
	assert.match(detail, /Recuperación sin fallos, reintentos o correcciones registrados \(corrección = la tuya\)/);
	assert.doesNotMatch(detail, /a medias|corte del proveedor/);
});

test("telemetry 868: a time limit that cut work is incomplete, and an idle cut without work is not availability blame", async (t) => {
	const log = piCutLog();
	const cut = await throughManager(t, {
		status: "timeout",
		summary: "[TIMEOUT: hard limit]\n\nVoy a aplicar los cambios.",
		partial: true,
		error: "Execution timed out: hard cap",
		errorClass: "HARD_CAP_TIMEOUT",
		failureOrigin: "timeout",
		usage: piUsage(),
	}, log);
	const record = cut.records.find((entry) => entry.kind === "run")!;
	assert.equal(record.outcome, "incomplete");
	assert.equal(record.failureOrigin, "timeout");
	assert.doesNotMatch(flat(taskDetail(cut.records, 1, BOOK)!), /corte del proveedor/);

	const idle = await throughManager(t, {
		status: "timeout",
		summary: "Execution timed out: inactivity",
		partial: false,
		error: "Execution timed out: inactivity for 300000ms without output (idle limit 300000ms)",
		errorClass: "IDLE_TIMEOUT",
		failureOrigin: "timeout",
		usage: { harness: "pi", captured: true, incomplete: false, reportedCostUsd: null, tokens: { inputTokens: 0, outputTokens: 0, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null } } as unknown as NonNullable<DelegateResult["usage"]>,
	}, log);
	const idleRecord = idle.records.find((entry) => entry.kind === "run")!;
	assert.equal(idleRecord.outcome, "not_started");
	const idleStanding = agentStandings(idle.records, idle.now).get("work-2")!;
	assert.deepEqual([idleStanding.runs, idleStanding.good, idleStanding.notStarted], [0, 0, 1]);
});

test("telemetry 868: a user cancellation stays stopped by the user and is not judged as bad work", async () => {
	const ends: ((reply: Partial<PodaAgentReply>) => void)[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): ReturnType<PodaAgentPort["send"]> => {
			let end: (reply: PodaAgentReply) => void = () => {};
			const done = new Promise<PodaAgentReply>((finish) => (end = finish));
			ends.push((reply) => end({ ok: true, text: "respuesta", slot, harness: "pi", model: "m", sessionId: null, durationMs: 100, tokens: null, notes: [], runId: "IDU-stop-1", ...reply }));
			return { cancel: () => {}, done };
		},
	};
	const records: PodaDelegationRecord[] = [];
	const pending = callDelegateTool({ need: "algo largo", agent: "work-2" }, ledgerOptions(port, "C:/project", "poda-terminal:t:2", records));
	await settle();
	ends[0]!({ ok: false, text: "Lo detuviste tú.", stop: "stopped", stoppedBy: "user", outcome: "stopped", partial: "mitad" });
	await pending;
	const record = records.find((entry) => entry.kind === "run")!;
	assert.deepEqual([record.outcome, record.stoppedBy], ["stopped", "user"]);
	const standing = agentStandings(records, Date.parse(record.at) + 1_000).get("work-2")!;
	assert.deepEqual([standing.runs, standing.good, standing.stopped], [0, 0, 1]);
	assert.match(flat(taskDetail(records, 1, BOOK)!), /work-2 .+ · detenido/);
});

test("telemetry 868: /resultados shows a relay, a retry, a reworded replacement as a limit, and says correction is the user's", async () => {
	const replies: Partial<PodaAgentReply>[] = [
		{ slot: "work-2", text: "a medias", outcome: "incomplete", failureOrigin: "provider_or_account", errorClass: "PROVIDER_UNAVAILABLE", runId: "IDU-a1" },
		{ slot: "work-3", text: "hecho", outcome: "finished", runId: "IDU-a2" },
		{ slot: "work-2", text: "a medias", outcome: "incomplete", failureOrigin: "provider_or_account", errorClass: "PROVIDER_UNAVAILABLE", runId: "IDU-b1" },
		{ slot: "work-2", text: "hecho", outcome: "finished", runId: "IDU-b2" },
		{ slot: "work-3", text: "hecho", outcome: "finished", runId: "IDU-c1" },
	];
	let call = 0;
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): ReturnType<PodaAgentPort["send"]> => {
			const reply = replies[call++]!;
			return {
				cancel: () => {},
				done: Promise.resolve({
					ok: true, text: reply.text ?? "", slot, harness: slot === "work-2" ? "pi" : "opencode", model: "m", sessionId: null,
					durationMs: 1_000, tokens: { input: 100, output: 10 }, notes: [], ...reply,
				}),
			};
		},
	};
	const records: PodaDelegationRecord[] = [];
	const options = ledgerOptions(port, "C:/project", "poda-terminal:t:3", records);
	await callDelegateTool({ need: "encargo alfa", agent: "work-2" }, options);
	await callDelegateTool({ need: "encargo alfa", agent: "work-3" }, options);
	await callDelegateTool({ need: "encargo beta", agent: "work-2" }, options);
	await callDelegateTool({ need: "encargo beta", agent: "work-2" }, options);
	await callDelegateTool({ need: "encargo gamma con otro texto", agent: "work-3" }, options);
	const runs = records.filter((entry) => entry.kind === "run");
	assert.deepEqual(runs[1]!.retry, { of: "IDU-a1", after: "incomplete", relayFrom: "work-2" });
	assert.deepEqual(runs[3]!.retry, { of: "IDU-b1", after: "incomplete" });
	assert.equal(runs[4]!.retry, undefined, "a reworded request cannot be linked by text similarity and is left unlinked");
	const detail = flat(taskDetail(records, 1, BOOK)!);
	assert.match(detail, /work-2 .+ · a medias, corte del proveedor/);
	assert.match(detail, /work-3 .+ · terminó, relevo de work-2/);
	assert.match(detail, /work-2 .+ · terminó, reintento/);
	assert.match(detail, /2 a medias.*1 relevo/);

	// A correction in the ledger is the user's correction of a turn, not an automatic repair.
	const p1 = "poda-terminal:c:1";
	const p2 = "poda-terminal:c:2";
	const turn = (parent: string, at: string, ok: boolean, link?: { readonly kind: "correction"; readonly turn: string }): PodaDelegationRecord => ({
		v: 1, at, kind: "turn", parent, task: parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], ...(link ? { link } : {}),
		turn: { cli: "pi", model: "m", effort: "auto", ok, cancelled: false, violation: false, resumed: false, wallMs: 1_000, usage: null, quota: null },
	});
	const run: PodaDelegationRecord = {
		v: 1, at: "2026-12-29T10:00:10.000Z", kind: "run", parent: p2, asked: "work-2", slot: "work-2", ranSlot: "work-2",
		words: [], needHash: "h", files: 0, labels: [], runId: "IDU-corr", harness: "pi", model: "m", ok: true, outcome: "finished", durationMs: 1_000, wrote: false,
	};
	const withCorrection = [turn(p1, "2026-12-29T10:00:00.000Z", false), turn(p2, "2026-12-29T10:00:20.000Z", true, { kind: "correction", turn: p1 }), run];
	const corrected = flat(taskDetail(withCorrection, 1, BOOK)!);
	assert.match(corrected, /1 \(corrección tuya\)/);
	assert.match(corrected, /correcciones tuyas/);
});

test("audit-2: the last Pi assistant closure in order decides the summary without duplicating one message", () => {
	const lines = (...events: object[]): string => events.map((event) => JSON.stringify(event)).join("\n");
	const lateMessage = extractSummaryOutcome(
		lines(
			{ type: "turn_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "No problems found." }] } },
			{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "High: a.ts fails" }] } },
		),
		"pi",
	);
	assert.equal(lateMessage.summary, "High: a.ts fails");
	assert.equal(lateMessage.incomplete, undefined);
	const same = extractSummaryOutcome(
		lines(
			{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Only once" }] } },
			{ type: "turn_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Only once" }] } },
		),
		"pi",
	);
	assert.equal(same.summary, "Only once");
	assert.equal(same.incomplete, undefined);
	// It closed without saying anything: what it had written before is not its answer.
	const silent = extractSummaryOutcome(
		lines(
			{ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Reviso a.ts" }] } },
			{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [] } },
		),
		"pi",
	);
	assert.match(silent.incomplete ?? "", /without a final message/);
	// The same of the CLIs that close with one result, and one that answered before its empty result is whole.
	const claude = (block: object): string | undefined =>
		extractSummaryOutcome(lines({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Reviso a.ts y sigo con lo demás" }, ...("type" in block ? [block] : [])] } }, { type: "result", subtype: "success", is_error: false, result: "", stop_reason: "end_turn" }), "claude").incomplete;
	assert.match(claude({ type: "tool_use", id: "1", name: "Read", input: {} }) ?? "", /without a final message/);
	assert.equal(claude({}), undefined);
});
