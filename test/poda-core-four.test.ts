/** #884/#885: fourth audit — state-machine journal, crash recovery, per-call replay and the loose ends. Simulated provider only. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { apiEngine } from "../src/poda/core/api-engine.js";
import { ProviderError, type ModelAnswer, type ModelProvider, type ModelRequest, type ToolCall } from "../src/poda/core/chat-provider.js";
import { CORE_LIMITS, type CoreLimits } from "../src/poda/core/config.js";
import type { CoreEvent, CoreEvidence, CoreResult, CoreRun } from "../src/poda/core/contract.js";
import { JOURNAL_VERSION, newRunId, readJournal, readJournalWhole } from "../src/poda/core/journal.js";
import { destinationOf } from "../src/poda/core/planner.js";
import { admitFollow, collectAbandonedTemps, ownProcess, publishSuccessor, successorPath } from "../src/poda/core/reservations.js";
import { childEngine } from "../src/poda/core/host.js";
import { account, FAKE_KEY, profile } from "./poda-core-fakes.js";

const TASK = "Dónde se define el saludo";
const FILES = ["src/a.ts"];
const call = (name: string, args: unknown, id = "c1"): ToolCall => ({ id, name, args: typeof args === "string" ? args : JSON.stringify(args) });
const says = (text: string, over: Partial<ModelAnswer> = {}): ModelAnswer => ({ text, calls: [], finish: "stop", servedModel: "modelo-a", account: account(100, 10), ...over });
const asks = (...calls: readonly ToolCall[]): ModelAnswer => says("", { calls, finish: "tools" });
const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");
const bigText = (lines = 120): string => `${Array.from({ length: lines }, (_, index) => `linea ${index + 1} ${"texto ".repeat(12)}`).join("\n")}\n`;

function folder(t: TestContext): { readonly base: string; readonly root: string; readonly logs: string } {
	const base = mkdtempSync(join(tmpdir(), "poda-core-four-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, "proyecto");
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
	writeFileSync(join(root, "src", "b.ts"), "export const b = 2;\n");
	writeFileSync(join(root, "src", "grande.txt"), bigText());
	return { base, root, logs: join(base, "logs") };
}

type Turn = ModelAnswer | Error | ((request: ModelRequest) => Promise<ModelAnswer> | ModelAnswer);
function script(...steps: readonly Turn[]): { readonly provider: () => ModelProvider; readonly seen: ModelRequest[] } {
	const seen: ModelRequest[] = [];
	return {
		seen,
		provider: () => async (request) => {
			const step = steps[Math.min(seen.length, steps.length - 1)]!;
			seen.push({ ...request, messages: structuredClone(request.messages) as ModelRequest["messages"] });
			if (step instanceof Error) throw step;
			return typeof step === "function" ? await step(request) : step;
		},
	};
}

interface RunOptions {
	readonly limits?: Partial<CoreLimits>;
	readonly endpoint?: string;
	readonly sessionId?: string;
	readonly journalDir?: string;
	readonly onEvent?: (event: CoreEvent) => void;
}
function start(where: { readonly root: string; readonly logs: string }, provider: () => ModelProvider, options: RunOptions = {}): CoreRun {
	const agent = profile({ limits: { ...CORE_LIMITS, ...options.limits }, ...(options.endpoint ? { provider: { endpoint: options.endpoint } } : {}) });
	return apiEngine({ provider, journalDir: options.journalDir ?? where.logs })({
		request: { alias: agent.alias, task: TASK, workingDir: where.root, files: FILES, sessionId: options.sessionId ?? null, askedBy: "t", conversationId: "conv-1" },
		plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
		profile: agent,
		key: FAKE_KEY,
		withdrawn: () => [],
		...(options.onEvent ? { onEvent: options.onEvent } : {}),
	});
}
const toolMessages = (request: ModelRequest) => request.messages.filter((one) => one.role === "tool") as readonly { readonly call: string; readonly content: string }[];

function header(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
	return { kind: "header", version: JOURNAL_VERSION, runId: id, resumes: null, revision: "r", task: "t", workingDir: "w", pending: 0, pendingTokens: 0, read: [], pid: 1234, start: "2000-01-01T00:00:00.000Z", requests: 0, ...over };
}
function writeJournal(dir: string, id: string, lines: readonly Record<string, unknown>[]): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${id}.jsonl`), `${lines.map((one) => JSON.stringify(one)).join("\n")}\n`);
}
function inherited(id: string): Record<string, unknown> {
	return { ...header(id), revision: "t", task: "t", workingDir: "w", conversation: "c" };
}
function deadOwner(path: string): void {
	const lines = readFileSync(path, "utf8").split("\n");
	const first = JSON.parse(lines[0]!) as Record<string, unknown>;
	lines[0] = JSON.stringify({ ...first, pid: 2147483646, start: "2000-01-01T00:00:00.000Z" });
	writeFileSync(path, lines.join("\n"));
}
test("journal state machine: taken in a root, ended incomplete with an unanswered request and a tool without its call are unreadable", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-core-four-red-"));
	try {
		const rootTaken = newRunId("core.a");
		writeJournal(dir, rootTaken, [header(rootTaken), { kind: "taken" }, { kind: "ended", outcome: "finished" }]);
		const taken = readJournalWhole(rootTaken, dir);
		assert.equal(taken.state, "unreadable");
		assert.match(taken.state === "unreadable" ? taken.why ?? "" : "", /raíz no puede llevar taken/);

		const incomplete = newRunId("core.a");
		writeJournal(dir, incomplete, [
			header(incomplete, { pid: process.pid }),
			{ kind: "model_request", request: "r-1", turn: 1, concluding: false, tokens: 10 },
			{ kind: "ended", outcome: "incomplete" },
		]);
		const badEnd = readJournalWhole(incomplete, dir);
		assert.equal(badEnd.state, "unreadable");
		assert.match(badEnd.state === "unreadable" ? badEnd.why ?? "" : "", /incompleto.*petición sin respuesta/);
		const refused = admitFollow({ runId: incomplete, dir, revision: "r", task: "t", workingDir: "w", conversation: "c", probe: { state: () => "alive" } });
		assert.equal(refused.ok, false);
		assert.equal("refusal" in refused ? refused.refusal : "", "unknown");

		const tool = newRunId("core.a");
		writeJournal(dir, tool, [
			header(tool),
			{ kind: "model_request", request: "r-1", turn: 1, concluding: false, tokens: 10 },
			{ kind: "model_answer", request: "r-1", account: null, servedModel: { known: false, why: "" }, tokens: 10, answer: { text: "", calls: [] } },
			{ kind: "tool_done", call: "fantasma", evidence: [], note: "x" },
		]);
		const orphanTool = readJournalWhole(tool, dir);
		assert.equal(orphanTool.state, "unreadable");
		assert.match(orphanTool.state === "unreadable" ? orphanTool.why ?? "" : "", /herramienta sin su llamada/);

		// A tool result with two results for the same call is also impossible.
		const twice = newRunId("core.a");
		writeJournal(dir, twice, [
			header(twice),
			{ kind: "model_request", request: "r-1", turn: 1, concluding: false, tokens: 10 },
			{ kind: "model_answer", request: "r-1", account: null, servedModel: { known: false, why: "" }, tokens: 10, answer: { text: "", calls: [call("read", { path: "a" }, "c1")] } },
			{ kind: "tool_requested", call: "c1", tool: "read", what: "read a:1" },
			{ kind: "tool_denied", call: "c1", why: "no" },
			{ kind: "tool_done", call: "c1", evidence: [], note: "x" },
		]);
		const two = readJournalWhole(twice, dir);
		assert.equal(two.state, "unreadable");
		assert.match(two.state === "unreadable" ? two.why ?? "" : "", /dos resultados/);

		// A missing result after a crash is readable: exactly one result will be rebuilt for it.
		const missing = newRunId("core.a");
		writeJournal(dir, missing, [
			header(missing),
			{ kind: "model_request", request: "r-1", turn: 1, concluding: false, tokens: 10 },
			{ kind: "model_answer", request: "r-1", account: null, servedModel: { known: false, why: "" }, tokens: 10, answer: { text: "", calls: [call("read", { path: "a" }, "c1"), call("read", { path: "b" }, "c2")] } },
			{ kind: "tool_requested", call: "c1", tool: "read", what: "read a:1" },
			{ kind: "tool_done", call: "c1", evidence: [], note: "x" },
		]);
		const crashed = readJournal(missing, dir);
		assert.ok(crashed);
		const answer = crashed.timeline.find((step) => step.kind === "answer")?.kind === "answer" ? crashed.timeline.find((step) => step.kind === "answer") : null;
		assert.ok(answer && answer.kind === "answer");
		assert.deepEqual(answer.answer.calls.map((one) => one.result.kind), ["done", "missing"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H1: without ended the journal is read twice after death, and only the second reading decides whether to rewind to a half successor", async (t) => {
	const where = folder(t);
	const first = await start(where, script(asks(call("read", { path: FILES[0] })), cut).provider).done;
	const a = first.runId;
	const aRun = readJournal(a, where.logs)!;
	const b = newRunId("core.lectura");
	const inheritedLines = readFileSync(join(where.logs, `${a}.jsonl`), "utf8")
		.trim()
		.split("\n")
		.slice(1)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter((one) => one.kind !== "ended")
		.map((one) => JSON.stringify(one))
		.join("\n");
	const bHeader = header(b, {
		revision: aRun.revision,
		task: aRun.task,
		workingDir: aRun.workingDir,
		conversation: aRun.conversation,
		pid: process.pid,
		start: ownProcess().start,
		requests: aRun.requests,
		pending: aRun.uncertain,
		pendingTokens: aRun.uncertainTokens,
		read: aRun.read,
		resumes: a,
	});
	writeJournal(where.logs, b, [bHeader]);
	writeFileSync(join(where.logs, `${b}.jsonl`), `${JSON.stringify(bHeader)}\n${inheritedLines}\n`);
	writeFileSync(successorPath(where.logs, a), `${b}\n`);
	let checks = 0;
	const claim = admitFollow({
		runId: b,
		dir: where.logs,
		revision: aRun.revision,
		task: aRun.task,
		workingDir: aRun.workingDir,
		conversation: aRun.conversation!,
		probe: {
			state: () => {
				checks += 1;
				if (checks === 1) writeFileSync(join(where.logs, `${b}.jsonl`), `${readFileSync(join(where.logs, `${b}.jsonl`), "utf8")}${JSON.stringify({ kind: "taken" })}\n`);
				return "dead";
			},
			startOf: () => "2000-01-01T00:00:00.000Z",
		},
	});
	assert.equal(checks >= 2, true, "the journal was read again after confirming death");
	assert.equal(claim.ok, true, "claim after second read");
	assert.equal(claim.ok && claim.earlier.hasTaken, true, "the second reading saw taken and did not rewind to A");
});

test("H2: a partial write at taken, started, model_request, model_answer or ended leaves a cut tail, no append behind it, and recovers pending requests", async (t) => {
	for (const target of ["taken", "started", "model_request", "model_answer", "ended"] as const) {
		const where = folder(t);
		const source = await start(where, script(asks(call("read", { path: FILES[0] })), cut).provider).done;
		const a = source.runId;
		const originalWs = fs.writeSync.bind(fs);
		let injected = false;
		(fs as unknown as { writeSync: typeof fs.writeSync }).writeSync = ((fd: number, buffer: Buffer | string, offset?: number, length?: number, position?: number) => {
			const text = typeof buffer === "string" ? buffer : Buffer.from(buffer).subarray(offset ?? 0, (offset ?? 0) + (length ?? Buffer.byteLength(buffer))).toString("utf8");
			if (!injected && fd > 2 && !text.includes('"kind":"header"') && text.includes(`"kind":"${target}"`)) {
				injected = true;
				const bytes = typeof buffer === "string" ? Buffer.from(buffer) : buffer;
				const start = offset ?? 0;
				const size = Math.max(1, Math.floor((length ?? bytes.length - start) / 2));
				(originalWs as unknown as (...args: unknown[]) => number)(fd, bytes, start, size, position ?? null);
				throw Object.assign(new Error("disco lleno"), { code: "ENOSPC" });
			}
			return (originalWs as unknown as (...args: unknown[]) => number)(fd, buffer, offset, length, position);
		}) as typeof fs.writeSync;
		syncBuiltinESMExports();
		let failed: CoreResult;
		try {
			failed = await start(where, script(asks(call("read", { path: FILES[0] })), says("Listo.")).provider, { sessionId: a }).done;
		} finally {
			(fs as unknown as { writeSync: typeof fs.writeSync }).writeSync = originalWs;
			syncBuiltinESMExports();
		}
		assert.equal(injected, true, `${target}: a write was cut`);
		if (target === "ended") assert.ok(failed.notes.some((one) => /no pude dejar escrito el final/.test(one)), failed.notes.join(" | "));
		else assert.notEqual(failed.outcome, "finished");
		const b = failed.runId;
		const bPath = join(where.logs, `${b}.jsonl`);
		const text = readFileSync(bPath, "utf8");
		assert.equal(text.endsWith("\n"), false, `${target}: the cut line has no newline`);
		assert.equal(text.split("\n").slice(0, -1).length > 0, true, `${target}: earlier lines are intact`);
		if (target !== "ended") assert.equal(text.includes(`"kind":"ended"`), false, `${target}: nothing was appended behind the failed write`);
		deadOwner(bPath);
		const whole = readJournalWhole(b, where.logs);
		assert.equal(whole.state, "ok", `${target}: the cut tail is accepted, not interior corruption (${whole.state === "unreadable" ? whole.why : ""})`);
		const bRun = whole.state === "ok" ? whole.run : null;
		assert.ok(bRun);
		if (target === "model_answer" || target === "model_request" || target === "taken") {
			assert.ok(bRun.uncertain >= 1, `${target}: a request without its close counts as pending`);
			const model = script(says("a vale 1 (src/a.ts:1)"));
			const followed = await start(where, model.provider, { sessionId: b }).done;
			assert.equal(followed.outcome, "finished", `${target}: ${followed.text}`);
			assert.match(followed.notes.join(" | "), /peticiones anteriores que quedaron sin respuesta y pudieron cobrarse/, `${target}: pending before is discounted`);
		}
	}
	// A failed fsync also closes the log: nothing is written behind it, and the complete line is kept.
	{
		const where = folder(t);
		const source = await start(where, script(asks(call("read", { path: FILES[0] })), cut).provider).done;
		const a = source.runId;
		const originalFsync = fs.fsyncSync;
		const originalWrite = fs.writeSync.bind(fs);
		let injected = false;
		const startedFd = new Set<number>();
		(fs as unknown as { writeSync: typeof fs.writeSync }).writeSync = ((fd: number, buffer: Buffer | string, offset?: number, length?: number, position?: number) => {
			const text = typeof buffer === "string" ? buffer : Buffer.from(buffer).subarray(offset ?? 0, (offset ?? 0) + (length ?? Buffer.byteLength(buffer))).toString("utf8");
			if (fd > 2 && !text.includes('"kind":"header"') && text.includes('"kind":"started"')) startedFd.add(fd);
			return (originalWrite as unknown as (...args: unknown[]) => number)(fd, buffer, offset, length, position);
		}) as typeof fs.writeSync;
		(fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = ((...args: Parameters<typeof fs.fsyncSync>) => {
			const fd = args[0] as number;
			if (!injected && startedFd.has(fd)) {
				injected = true;
				throw Object.assign(new Error("EIO"), { code: "EIO" });
			}
			return originalFsync(...args);
		}) as typeof fs.fsyncSync;
		syncBuiltinESMExports();
		let failed: CoreResult;
		try {
			failed = await start(where, script(says("Listo.")).provider, { sessionId: a }).done;
		} finally {
			(fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = originalFsync;
			(fs as unknown as { writeSync: typeof fs.writeSync }).writeSync = originalWrite;
			syncBuiltinESMExports();
		}
		assert.equal(injected, true);
		const b = failed.runId;
		const path = join(where.logs, `${b}.jsonl`);
		const text = readFileSync(path, "utf8");
		assert.equal(text.endsWith("\n"), true, "the line was complete before fsync failed");
		const lines = text.trim().split("\n").map((line) => JSON.parse(line) as { kind: string });
		const aRun = readJournal(a, where.logs)!;
		assert.equal(lines.filter((one) => one.kind === "model_request").length, aRun.requests, "writing stopped at the failed fsync, no own request behind it");
		assert.equal(lines.some((one) => one.kind === "ended"), false, "no end was appended after the failed fsync");
		deadOwner(path);
		assert.equal(readJournalWhole(b, where.logs).state, "ok");
	}
});

test("H3: a continuation without provable inheritance is refused with a clear reason; new format compares header with the inherited dump", async (t) => {
	const where = folder(t);
	const source = await start(where, script(asks(call("read", { path: FILES[0] })), cut).provider).done;
	const a = source.runId;
	const aRun = readJournal(a, where.logs)!;
	// Real journal shape written by e60169c: header, then taken, then the inherited events after taken.
	const old = newRunId("core.lectura");
	const aLines = readFileSync(join(where.logs, `${a}.jsonl`), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
	const { version: _version, ...oldHeader } = aLines[0]!;
	const inheritedEvents = aLines.slice(1).filter((one) => one.kind !== "ended");
	writeJournal(where.logs, old, [
		{ ...oldHeader, kind: "header", runId: old, resumes: a, pid: 2147483646, start: "2000-01-01T00:00:00.000Z", requests: aRun.requests, pending: aRun.uncertain, pendingTokens: aRun.uncertainTokens, read: aRun.read },
		{ kind: "taken" },
		...inheritedEvents,
		{ kind: "ended", outcome: "uncertain" },
	]);
	const whole = readJournalWhole(old, where.logs);
	assert.equal(whole.state, "unreadable");
	assert.match(whole.state === "unreadable" ? whole.why ?? "" : "", /no se puede demostrar completa la herencia/);
	// Real journal generated by e60169c (extracted with git show into a temporary folder): taken before inheritance.
	const realText = readFileSync(join(process.cwd(), "test", "fixtures", "poda-core-e60169c.jsonl"), "utf8");
	const realId = (JSON.parse(realText.split("\n")[0]!) as { runId: string }).runId;
	writeFileSync(join(where.logs, `${realId}.jsonl`), realText);
	const realWhole = readJournalWhole(realId, where.logs);
	assert.equal(realWhole.state, "unreadable");
	assert.match(realWhole.state === "unreadable" ? realWhole.why ?? "" : "", /no se puede demostrar completa la herencia/);
	// New format with a header declaration that disagrees with the dumped inherited events.
	const bad = newRunId("core.lectura");
	const goodHeader = header(bad, { revision: aRun.revision, task: aRun.task, workingDir: aRun.workingDir, conversation: aRun.conversation, requests: aRun.requests + 1, pending: aRun.uncertain, pendingTokens: aRun.uncertainTokens, read: aRun.read, resumes: a });
	writeFileSync(join(where.logs, `${bad}.jsonl`), `${JSON.stringify(goodHeader)}\n${inheritedEvents.map((one) => JSON.stringify(one)).join("\n")}\n${JSON.stringify({ kind: "taken" })}\n`);
	const mismatch = readJournalWhole(bad, where.logs);
	assert.equal(mismatch.state, "unreadable");
	assert.match(mismatch.state === "unreadable" ? mismatch.why ?? "" : "", /herencia.*peticiones heredadas|no se puede demostrar completa/);
});

test("H5: dying between c1 and c2 rebuilds exactly one result per call; a disappeared file replaces the result instead of duplicating the denial", async (t) => {
	// Death between c1 and c2: cancel after c1's tool_done so c2 never gets a result.
	{
		const where = folder(t);
		let run!: CoreRun;
		const events: CoreEvent[] = [];
		run = start(where, script(asks(call("read", { path: FILES[0] }, "c1"), call("read", { path: "src/b.ts" }, "c2")), says("Listo.")).provider, {
			onEvent: (event) => {
				events.push(event);
				if (event.kind === "tool_done" && event.call === "c1") run.cancel();
			},
		});
		const stopped = await run.done;
		assert.equal(stopped.outcome, "cancelled", stopped.text);
		const model = script(says("a vale 1 (src/a.ts:1)"));
		const followed = await start(where, model.provider, { sessionId: stopped.runId }).done;
		assert.equal(followed.outcome, "finished", followed.text);
		const tools = toolMessages(model.seen[0]!);
		assert.deepEqual(tools.map((one) => one.call), ["c1", "c2"], "each call has exactly one tool message");
		assert.match(tools[1]!.content, /No permitido: la ejecución anterior se cortó antes de completar esta llamada/);
		const next = readJournal(followed.runId, where.logs)!;
		const c2Results = next.events.filter((event) => event.body.kind === "tool_denied" && event.body.call === "c2");
		assert.equal(c2Results.length, 1, "one result was recorded for c2");
	}
	// File disappears on replay: the old tool_done is replaced by one denial, not kept beside it.
	{
		const where = folder(t);
		const first = await start(where, script(asks(call("read", { path: FILES[0] }, "c1")), cut).provider).done;
		rmSync(join(where.root, FILES[0]!));
		const second = await start(where, script(cut).provider, { sessionId: first.runId }).done;
		const secondRun = readJournal(second.runId, where.logs)!;
		const results = secondRun.events.filter((event) => (event.body.kind === "tool_done" || event.body.kind === "tool_denied") && event.body.call === "c1");
		assert.equal(results.length, 1, "exactly one result for c1 in the continuation journal");
		const model = script(says("No está."));
		const third = await start(where, model.provider, { sessionId: second.runId }).done;
		assert.notEqual(third.outcome, "failed", third.text);
		assert.match(third.text, /No está\./);
		const tools = toolMessages(model.seen[0]!);
		const c1 = tools.filter((one) => one.call === "c1");
		assert.equal(c1.length, 1, "exactly one tool message for c1");
		assert.match(c1[0]!.content, /^No permitido:/);
	}
});

test("H4: a compacted reading is rebuilt from its saved line and evidence without reopening the file", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "muy-grande.txt"), bigText(300));
	writeFileSync(join(where.root, "src", "otro-muy-grande.txt"), bigText(300));
	const limits = { maxTokens: 40_000, maxAnswerTokens: 2_000 };
	const firstModel = script({ ...asks(call("read", { path: "src/muy-grande.txt" }, "c1")), text: "Voy a mirar el grande." }, { ...asks(call("read", { path: "src/otro-muy-grande.txt" }, "c2")), text: "Voy a mirar el otro." }, cut);
	const first = await start(where, firstModel.provider, { limits }).done;
	assert.equal(first.outcome, "uncertain");
	assert.ok(readJournal(first.runId, where.logs)!.compacted.size >= 1, "the earlier run compacted its reading");
	rmSync(join(where.root, "src", "muy-grande.txt"));
	const model = script(says("Lo leí antes."));
	const second = await start(where, model.provider, { sessionId: first.runId, limits }).done;
	assert.equal(second.outcome, "finished", `${second.text} | ${second.limit} | ${second.notes.join(" ; ")}`);
	assert.deepEqual(model.seen[0]!.messages, firstModel.seen.at(-1)!.messages, "rebuilt messages are exactly the ones the model saw, even without the file");
	assert.ok(second.evidence.some((one) => one.path === "src/muy-grande.txt"), "saved evidence is kept");
	assert.ok(!second.notes.some((one) => /ahora no se puede/.test(one)), "the file was not reopened");
});

test("H7: cancelling the real child while it prepares leaves the successor unconsumed and spends nothing", async (t) => {
	const where = folder(t);
	const endpoint = "http://127.0.0.1:1/v1/chat/completions";
	const source = await start(where, script(says("Pienso", { finish: "tools", calls: [] }), cut).provider, { endpoint }).done;
	const a = source.runId;
	const reached = join(where.base, "reached");
	const release = join(where.base, "release");
	const wrapper = join(where.base, "worker-gate.mjs");
	const workerUrl = new URL("../src/poda/core/worker.js", import.meta.url).href;
	writeFileSync(
		wrapper,
		`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
const original = fs.readFileSync;
fs.readFileSync = function (path, ...args) {
	if (typeof path === "string" && path === ${JSON.stringify(join(where.logs, `${a}.jsonl`))}) {
		fs.writeFileSync(${JSON.stringify(reached)}, "1");
		const until = Date.now() + 15000;
		const wait = new Int32Array(new SharedArrayBuffer(4));
		while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < until) Atomics.wait(wait, 0, 0, 10);
	}
	return original.call(fs, path, ...args);
};
syncBuiltinESMExports();
process.argv[1] = fileURLToPath(${JSON.stringify(workerUrl)});
await import(${JSON.stringify(workerUrl)});
`,
	);
	const agent = profile({ provider: { endpoint } });
	const run = childEngine({ journalDir: where.logs, worker: wrapper })({
		request: { alias: agent.alias, task: TASK, workingDir: where.root, files: FILES, sessionId: a, askedBy: "t", conversationId: "conv-1" },
		plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
		profile: agent,
		key: FAKE_KEY,
		withdrawn: () => [],
	});
	for (let tries = 0; tries < 500 && !existsSync(reached); tries++) await new Promise((next) => setTimeout(next, 5));
	assert.equal(existsSync(reached), true, "the child reached preparation and is blocked there");
	run.cancel();
	writeFileSync(release, "go");
	const result = await run.done;
	assert.equal(result.outcome, "cancelled", result.text);
	assert.equal(existsSync(successorPath(where.logs, a)), false, "A was not consumed");
	const logsNow = readdirSync(where.logs).filter((name) => name.endsWith(".jsonl"));
	assert.deepEqual(logsNow, [`${a}.jsonl`], "no successor journal was written");
});

test("H8: publishing without process identity is refused, a malformed start is not accepted as dead by ESRCH, and null starts are not cached", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-core-four-red-"));
	try {
		const from = newRunId("core.a");
		const to = newRunId("core.b");
		mkdirSync(dir, { recursive: true });
		const refused = publishSuccessor(dir, from, to, { pid: process.pid, start: null });
		assert.equal(refused.ok, false);
		assert.equal(existsSync(successorPath(dir, from)), false);
		assert.equal(readdirSync(dir).some((name) => name.endsWith(".next.tmp")), false, "no temporary was created without identity");
		const id = newRunId("core.a");
		writeJournal(dir, id, [header(id, { pid: 2147483646, start: "no-es-una-hora", conversation: "c" })]);
		const claim = admitFollow({ runId: id, dir, revision: "r", task: "t", workingDir: "w", conversation: "c", probe: { state: () => "dead", startOf: () => null } });
		assert.equal(claim.ok, false);
		assert.equal("refusal" in claim ? claim.refusal : "", "unknown");
		let reads = 0;
		const lookup = () => (++reads === 1 ? null : "2020-01-01T00:00:00.000Z");
		assert.equal(ownProcess(lookup).start, null);
		assert.equal(ownProcess(lookup).start, "2020-01-01T00:00:00.000Z", "a null start is asked again, not cached");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H10: if the marker cannot be written the temporary is never created; markers are kept until deletion is confirmed or ENOENT", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-core-four-red-"));
	try {
		const from = newRunId("core.a");
		const to = newRunId("core.b");
		const blockedDir = join(dir, "blocked");
		mkdirSync(blockedDir);
		writeFileSync(join(blockedDir, ".abandoned"), "not a folder");
		const blocked = publishSuccessor(blockedDir, from, to);
		assert.equal(blocked.ok, false);
		assert.equal(readdirSync(blockedDir).some((name) => name.endsWith(".next.tmp")), false, "no temporary without its marker");

		const keepDir = join(dir, "keep");
		mkdirSync(keepDir);
		const originalUnlink = fs.unlinkSync;
		let failTemp = true;
		(fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = ((path: fs.PathLike) => {
			if (failTemp && String(path).endsWith(".next.tmp")) throw Object.assign(new Error("ocupado"), { code: "EPERM" });
			return originalUnlink(path);
		}) as typeof fs.unlinkSync;
		syncBuiltinESMExports();
		let published;
		try {
			published = publishSuccessor(keepDir, from, to);
		} finally {
			(fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = originalUnlink;
			syncBuiltinESMExports();
		}
		assert.equal(published.ok, true);
		const names = readdirSync(keepDir);
		assert.ok(names.some((name) => name.endsWith(".next.tmp")), "temp stayed because deletion was not confirmed");
		assert.ok(readdirSync(join(keepDir, ".abandoned")).some((name) => name.endsWith(".json")), "marker stayed with its temp");
		failTemp = true;
		(fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = ((path: fs.PathLike) => {
			if (String(path).endsWith(".next.tmp")) throw Object.assign(new Error("ocupado"), { code: "EPERM" });
			return originalUnlink(path);
		}) as typeof fs.unlinkSync;
		syncBuiltinESMExports();
		try {
			collectAbandonedTemps(keepDir, { state: () => "dead" });
		} finally {
			(fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = originalUnlink;
			syncBuiltinESMExports();
		}
		assert.equal(readdirSync(join(keepDir, ".abandoned")).some((name) => name.endsWith(".json")), true, "collector keeps the marker when the temp could not be deleted");
		failTemp = false;
		(fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = ((path: fs.PathLike) => {
			if (failTemp && String(path).endsWith(".next.tmp")) throw Object.assign(new Error("ocupado"), { code: "EPERM" });
			return originalUnlink(path);
		}) as typeof fs.unlinkSync;
		syncBuiltinESMExports();
		try {
			collectAbandonedTemps(keepDir, { state: () => "dead" });
		} finally {
			(fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = originalUnlink;
			syncBuiltinESMExports();
		}
		assert.deepEqual(readdirSync(keepDir).filter((name) => name.endsWith(".next.tmp")), [], "temp collected");
		assert.deepEqual(readdirSync(join(keepDir, ".abandoned")), [], "marker collected with it");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H9: compaction is decided by the bytes of the serialized message, not by the raw content", async (t) => {
	const where = folder(t);
	// Emoji are 4 bytes each in UTF-8 and do not grow when JSON-serialized.
	writeFileSync(join(where.root, "src", "emoji.ts"), `${"😀".repeat(150)}\n`);
	const longPath = `src${"\\\\".repeat(200)}emoji.ts`;
	const model = script(asks(call("read", { path: longPath }, "c1")), asks(call("read", { path: "src/grande.txt" }, "c2")), says("Listo."));
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.notEqual(result.outcome, "failed", `${result.text} | limit=${result.limit} | ${result.notes.join(" ; ")}`);
	const items = events.flatMap((event) => (event.kind === "tool_compacted" ? event.items ?? [] : []));
	const original = toolMessages(model.seen[1]!).find((one) => one.call === "c1")!.content;
	assert.ok(Buffer.byteLength(original) > 500, "the old reading has many bytes");
	// The raw replacement line is shorter than the content, but its serialized JSON is not shorter than the serialized message.
	const request = `read ${longPath}:1`;
	const boundedRequest = request.length > 300 ? `${request.slice(0, 299)}…` : request;
	const line = `[Lectura antigua compactada: pediste ${boundedRequest}; se leyó src/emoji.ts:1-2. Puedes volver a pedirla: volver a pedirla leerá lo que haya entonces.]`;
	assert.ok(Buffer.byteLength(line) < Buffer.byteLength(original), "raw content comparison would compact it");
	const serializedNew = Buffer.byteLength(JSON.stringify({ role: "tool", call: "c1", content: line }));
	const serializedOld = Buffer.byteLength(JSON.stringify({ role: "tool", call: "c1", content: original }));
	assert.ok(serializedNew >= serializedOld, `serialized comparison must not compact: ${serializedNew} >= ${serializedOld}`);
	assert.ok(!items.some((item) => item.call === "c1"), "c1 was not compacted");
	assert.ok(toolMessages(model.seen.at(-1)!).find((one) => one.call === "c1")!.content.startsWith("src/emoji.ts:1-2\n1: "), "c1 keeps its full content");
});
