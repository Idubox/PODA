/** #885: old readings that can be asked for again are taken out of the messages when there is no room. Simulated provider: no network, no spend. */
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { apiEngine } from "../src/poda/core/api-engine.js";
import { ProviderError, type ModelAnswer, type ModelProvider, type ModelRequest, type ToolCall } from "../src/poda/core/chat-provider.js";
import { CORE_LIMITS, type CoreLimits } from "../src/poda/core/config.js";
import type { CoreEvent, CoreEvidence, CoreResult, CoreRun } from "../src/poda/core/contract.js";
import { CoreJournal, readJournal, newRunId } from "../src/poda/core/journal.js";
import { destinationOf } from "../src/poda/core/planner.js";
import { PODA_RESERVATION_MAX_BYTES_PER_TOKEN as BYTES_PER_TOKEN } from "../src/poda/p07-5-input-estimate.js";
import { fileScope } from "../src/poda/terminal/task-sources.js";
import { boundedText, Workspace } from "../src/poda/core/workspace.js";
import { account, FAKE_KEY, profile } from "./poda-core-fakes.js";

const TASK = "Dónde se define el saludo y por dónde pasa";
const call = (name: string, args: unknown, id = "c1"): ToolCall => ({ id, name, args: typeof args === "string" ? args : JSON.stringify(args) });
const says = (text: string, over: Partial<ModelAnswer> = {}): ModelAnswer => ({ text, calls: [], finish: "stop", servedModel: "modelo-a", account: account(100, 10), ...over });
const asks = (...calls: readonly ToolCall[]): ModelAnswer => says("", { calls, finish: "tools" });
const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");
const kindOf = (event: { readonly kind: string }): string => event.kind;
const compacted = (events: readonly CoreEvent[]): CoreEvent[] => events.filter((event) => kindOf(event) === "tool_compacted");

const bigText = (lines = 120): string => `${Array.from({ length: lines }, (_, index) => `linea ${index + 1} ${"texto ".repeat(12)}`).join("\n")}\n`;

function folder(t: TestContext): { readonly root: string; readonly logs: string } {
	const base = mkdtempSync(join(tmpdir(), "poda-core-compact-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, "proyecto");
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, "src", "saludo.ts"), "// uno\nexport function saludo(): string {\n\treturn \"hola\";\n}\n");
	writeFileSync(join(root, "src", "main.ts"), "import { saludo } from \"./saludo.js\";\nconsole.log(saludo());\n");
	writeFileSync(join(root, "src", "grande.txt"), bigText());
	writeFileSync(join(root, "src", "otro-grande.txt"), bigText());
	return { root, logs: join(base, "logs") };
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
	readonly withdrawn?: () => readonly string[] | null;
	readonly sessionId?: string;
	readonly task?: string;
	readonly files?: readonly string[];
	readonly given?: readonly { readonly from: string; readonly text: string; readonly evidence: readonly CoreEvidence[] }[];
	readonly onEvent?: (event: CoreEvent) => void;
}
function start(where: { readonly root: string; readonly logs: string }, provider: () => ModelProvider, options: RunOptions = {}): CoreRun {
	const agent = profile({ limits: { ...CORE_LIMITS, ...options.limits } });
	return apiEngine({ provider, journalDir: where.logs })({
		request: { alias: agent.alias, task: options.task ?? TASK, workingDir: where.root, files: options.files ?? [], sessionId: options.sessionId ?? null, askedBy: "t", conversationId: "conv-1" },
		plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
		profile: agent,
		key: FAKE_KEY,
		withdrawn: options.withdrawn ?? (() => []),
		...(options.given ? { given: options.given } : {}),
		...(options.onEvent ? { onEvent: options.onEvent } : {}),
	});
}
const toolMessages = (request: ModelRequest) => request.messages.filter((one) => one.role === "tool") as readonly { readonly call: string; readonly content: string }[];
const logOf = (result: CoreResult): string => readFileSync(result.logPath!, "utf8");

test("without pressure the messages are sent byte for byte as before: nothing is compacted", async (t) => {
	const where = folder(t);
	const model = script(asks(call("read", { path: "src/saludo.ts" }, "c1")), asks(call("read", { path: "src/main.ts" }, "c2")), says("En src/saludo.ts:2"));
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished");
	assert.equal(compacted(events).length, 0);
	assert.ok(!result.notes.some((one) => /compact/i.test(one)));
	const first = model.seen[0]!;
	const full = new Workspace({ root: where.root, withdrawn: () => [] }).read("src/saludo.ts").text;
	const expectedSecond = [
		...first.messages,
		{ role: "assistant", content: "", calls: [call("read", { path: "src/saludo.ts" }, "c1")] },
		{ role: "tool", call: "c1", content: full },
	];
	assert.deepEqual(model.seen[1]!.messages, expectedSecond);
	assert.ok(toolMessages(model.seen[2]!)[0]!.content.startsWith("src/saludo.ts:1-"));
	assert.ok(!/compact/i.test(toolMessages(model.seen[2]!)[0]!.content));
});

test("with pressure it compacts old readings in a batch and the run finishes instead of running out of margin", async (t) => {
	const where = folder(t);
	const model = script(
		asks(call("read", { path: "src/grande.txt" }, "c1")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
		says("Leí los dos archivos y respondo."),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	assert.equal(model.seen.length, 3);
	const changes = compacted(events);
	assert.ok(changes.length >= 1, "a compaction event was written");
	assert.equal(changes.length, 1, "old readings go in one batch, one event each");
	assert.ok(result.notes.some((one) => /compact/i.test(one)), result.notes.join(" | "));
	const later = toolMessages(model.seen[2]!);
	assert.match(later[0]!.content, /pediste read src\/grande\.txt:1/, "the old one says what was asked and where");
	assert.match(later[0]!.content, /volver a pedir/i);
	assert.match(later[1]!.content, /^src\/otro-grande\.txt:1-/, "the last answer's result is untouched");
	assert.ok(JSON.stringify(later[1]!.content).length > JSON.stringify(later[0]!.content).length * 10);
	assert.deepEqual(result.evidence.map((one) => `${one.path}:${one.from}-${one.to}`), ["src/grande.txt:1-121", "src/otro-grande.txt:1-121"], "evidence stays the same");
	assert.ok(result.evidence.every((one) => /^[0-9a-f]{64}$/.test(one.sha256)));
});

test("search results that succeeded are compacted too, with what was asked and where, and can be asked for again", async (t) => {
	const where = folder(t);
	const model = script(
		asks(call("search", { text: "linea" }, "c1")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
		asks(call("search", { text: "linea" }, "c3")),
		says("En src/grande.txt:1"),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	assert.ok(compacted(events).length >= 1);
	const before = toolMessages(model.seen[1]!).find((one) => one.call === "c1")!;
	assert.match(before.content, /src\/grande\.txt:1: linea 1/);
	const after = toolMessages(model.seen[2]!).find((one) => one.call === "c1")!;
	assert.match(after.content, /pediste search "linea"/);
	assert.match(after.content, /se leyó src\/grande\.txt:1/);
	assert.match(after.content, /volver a pedir/i);
	const denied = events.filter((one) => one.kind === "tool_denied" && one.call === "c3");
	assert.deepEqual(denied, [], "the compacted search can be asked for again");
	const again = toolMessages(model.seen[3]!).find((one) => one.call === "c3")!;
	assert.match(again.content, /src\/grande\.txt:1: linea 1/);
});

test("nothing that must not be compacted is touched: instructions, task, pointed files, other steps, model words, denials", async (t) => {
	const where = folder(t);
	const evidence: CoreEvidence[] = [{ path: "src/saludo.ts", from: 1, to: 1, sha256: "0".repeat(64) }];
	const given = [{ from: "paso-1", text: `RESULTADO DE OTRO PASO ${"no se compacta ".repeat(80)}`, evidence }];
	const model = script(
		{ ...asks(call("read", { path: "src/grande.txt" }, "c1"), call("read", { path: "../fuera.ts" }, "c2")), text: "Voy a mirar el saludo." },
		asks(call("read", { path: "src/otro-grande.txt" }, "c3")),
		says("En src/saludo.ts:2"),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, {
		files: ["src/saludo.ts"],
		given,
		limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 },
		onEvent: (event) => events.push(event),
	}).done;
	assert.equal(result.outcome, "finished", result.text);
	assert.ok(compacted(events).length >= 1);
	const before = model.seen[0]!;
	const after = model.seen.at(-1)!;
	assert.deepEqual(after.messages[0], before.messages[0], "system instructions");
	assert.deepEqual(after.messages[1], before.messages[1], "task, pointed files and other steps");
	assert.match(after.messages[1]!.content, /Archivos señalados en el encargo:\s*\n- src\/saludo\.ts/);
	assert.match(after.messages[1]!.content, /RESULTADO DE OTRO PASO/);
	const assistant = after.messages.find((one): one is Extract<ModelRequest["messages"][number], { role: "assistant" }> => one.role === "assistant" && one.content === "Voy a mirar el saludo.");
	assert.ok(assistant, "what the model said is kept");
	const denied = toolMessages(after).find((one) => one.call === "c2");
	assert.ok(denied && /^No permitido: /.test(denied.content), "a denial is kept");
	const old = toolMessages(after).find((one) => one.call === "c1");
	assert.match(old!.content, /compactada/i);
});

test("a change warning is kept even when the old content is taken out", async (t) => {
	const where = folder(t);
	const limits = { maxTokens: 20_000, maxAnswerTokens: 2_000 };
	const first = await start(where, script(asks(call("read", { path: "src/grande.txt" }, "c1")), cut).provider, { limits }).done;
	writeFileSync(join(where.root, "src", "grande.txt"), bigText().replaceAll("texto", "cambio"));
	const model = script(asks(call("read", { path: "src/otro-grande.txt" }, "c2")), says("En src/grande.txt:1"));
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { sessionId: first.runId, limits, onEvent: (event) => events.push(event) }).done;
	assert.ok(compacted(events).length >= 1, "the changed old reading was compacted");
	assert.equal(result.outcome, "finished", result.text);
	const final = model.seen.at(-1)!;
	const changed = toolMessages(final).find((one) => one.content.includes("cambió desde la vez anterior"));
	assert.ok(changed, "the warning is still there");
	assert.match(changed.content, /^\[Esto cambió desde la vez anterior: vale lo que sigue\]/);
	assert.match(changed.content, /pediste read src\/grande\.txt/);
	assert.ok(!changed.content.includes("cambio cambio"), "its content was taken out");
});

test("a compacted reading can be asked for again, does not count as repeated, and is read with today's permissions and content", async (t) => {
	const where = folder(t);
	const model = script(
		asks(call("read", { path: "src/grande.txt" }, "c1")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
		() => {
			writeFileSync(join(where.root, "src", "grande.txt"), "// nuevo\nexport const saludo = () => \"buenas\";\n");
			return asks(call("read", { path: "src/grande.txt" }, "c3"));
		},
		says("En src/grande.txt:2"),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	assert.equal(model.seen.length, 4);
	const denied = events.filter((one) => one.kind === "tool_denied" && one.call === "c3");
	assert.deepEqual(denied, [], "asking again the compacted one is not a repeated denial");
	const again = toolMessages(model.seen[3]!).find((one) => one.call === "c3");
	assert.match(again!.content, /^src\/grande\.txt:1-3\n/);
	assert.match(again!.content, /buenas/, "read again, not the old content");
	assert.ok(result.evidence.some((one) => one.path === "src/grande.txt" && one.from === 1 && one.to === 3), "evidence has the new read");
});

test("a withdrawal stops the run even if that reading was already compacted", async (t) => {
	const where = folder(t);
	const scope = fileScope(join(where.root, "src", "grande.txt"));
	let withdrawn: readonly string[] = [];
	const model = script(
		asks(call("read", { path: "src/grande.txt" }, "c1")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
		says("no se debe llegar aquí"),
	);
	const result = await start(where, model.provider, {
		withdrawn: () => withdrawn,
		limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 },
		onEvent: (event) => void (kindOf(event) === "tool_compacted" && (withdrawn = [scope])),
	}).done;
	assert.equal(result.outcome, "incomplete");
	assert.match(result.text, /retiró src\/grande\.txt mientras trabajaba/);
	assert.equal(model.seen.length, 2, "it did not ask the model again");
});

test("accounts are neither discounted nor counted twice when compacting", async (t) => {
	const where = folder(t);
	const model = script(
		asks(call("read", { path: "src/grande.txt" }, "c1")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
		says("Listo."),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	assert.ok(compacted(events).length >= 1);
	const answers = events.filter((event) => event.kind === "model_answer");
	assert.equal(answers.length, model.seen.length);
	assert.deepEqual([result.account?.inputTotal, result.account?.outputVisible], [100 * model.seen.length, 10 * model.seen.length]);
	assert.deepEqual([result.accountPartial], [false]);
	const summed = answers.reduce((total, one) => total + (one.kind === "model_answer" ? (one.account?.inputTotal ?? 0) : 0), 0);
	assert.equal(summed, result.account?.inputTotal, "the account is the sum of its requests, once each");
});

test("following a run whose readings were compacted keeps the model words, the files read and can compact what is read again", async (t) => {
	const where = folder(t);
	const limits = { maxTokens: 19_000, maxAnswerTokens: 2_000 };
	const firstModel = script({ ...asks(call("read", { path: "src/grande.txt" }, "c1")), text: "Voy a mirar el grande." }, { ...asks(call("read", { path: "src/otro-grande.txt" }, "c2")), text: "Voy a mirar el otro." }, cut);
	const firstEvents: CoreEvent[] = [];
	const first = await start(where, firstModel.provider, { limits, onEvent: (event) => firstEvents.push(event) }).done;
	assert.equal(first.outcome, "uncertain");
	assert.ok(compacted(firstEvents).length >= 1, "the first run compacted");
	const model = script(asks(call("read", { path: "src/saludo.ts" }, "c3")), says("Los leí todos."));
	const second = await start(where, model.provider, { sessionId: first.runId, limits }).done;
	assert.equal(second.outcome, "finished", `${second.text} | limit=${second.limit} | ${second.notes.join(" ; ")}`);
	const messages = model.seen[0]!.messages;
	assert.ok(messages.some((one) => one.role === "assistant" && one.content === "Voy a mirar el grande."), "what the model said before is kept");
	assert.ok(messages.some((one) => one.role === "assistant" && one.content === "Voy a mirar el otro."), "what the model said before is kept");
	assert.ok(messages.some((one) => one.role === "tool" && /compactada/i.test(one.content)), "what is read again can be compacted");
	const paths = new Set(second.evidence.map((one) => one.path));
	const expected = ["src/grande.txt", "src/otro-grande.txt", "src/saludo.ts"];
	assert.deepEqual([...paths].sort(), expected, "the files read are kept");
	const journal = readJournal(second.runId, where.logs)!;
	assert.deepEqual([...journal.read].sort(), expected);
});

test("the journal reader accepts an old journal without the compaction event, and the log does not keep the withdrawn text", async (t) => {
	const where = folder(t);
	mkdirSync(where.logs, { recursive: true });
	const oldId = newRunId("core.lectura");
	const lines = [
		{ kind: "header", runId: oldId, resumes: null, revision: "r", task: "t", workingDir: where.root, pending: 0, pendingTokens: 0, read: [] },
		{ kind: "model_request", seq: 1, at: "2026-01-01T00:00:00.000Z", request: "r-1", turn: 1, concluding: false, tokens: 10 },
		{ kind: "model_answer", seq: 2, at: "2026-01-01T00:00:01.000Z", request: "r-1", account: account(100, 10), servedModel: { known: true, value: "modelo-a" }, tokens: 110, answer: { text: "Lo leí.", calls: [] } },
		{ kind: "ended", seq: 3, at: "2026-01-01T00:00:02.000Z", outcome: "finished" },
	];
	writeFileSync(join(where.logs, `${oldId}.jsonl`), `${lines.map((one) => JSON.stringify(one)).join("\n")}\n`);
	const old = readJournal(oldId, where.logs);
	assert.ok(old, "an old journal is still read");
	assert.deepEqual([old!.answers.length, old!.finished], [1, true]);

	const model = script(
		asks(call("read", { path: "src/grande.txt" }, "c1")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
		says("Listo."),
	);
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 } }).done;
	assert.equal(result.outcome, "finished");
	const log = logOf(result);
	assert.match(log, /"kind":"tool_compacted"/);
	assert.ok(!log.includes("texto texto texto"), "the withdrawn content is not in the log");
});

test("a compact-and-read-again cycle ends by the limits that already exist", async (t) => {
	const where = folder(t);
	const model = script((request) => (request.tools.length > 0 ? asks(call("read", { path: "src/grande.txt", from: 1, to: 123 + request.messages.length }, `c${request.messages.length}`)) : says("Hasta aquí: src/grande.txt:1")));
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 16_000, maxAnswerTokens: 2_000, maxTurns: 5 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "incomplete");
	assert.equal(result.limit, "turns");
	assert.ok(model.seen.length <= 5, `${model.seen.length} requests`);
	assert.ok(compacted(events).length > 0, "it did compact along the way");
});

test("fixed case: estimated tokens saved by compacting (simulation)", async (t) => {
	const where = folder(t);
	const model = script(
		asks(call("read", { path: "src/grande.txt" }, "c1")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
		says("Listo."),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	assert.ok(compacted(events).length >= 1);
	const before = model.seen[1]!.messages.find((one) => one.role === "tool" && one.call === "c1")!;
	const after = model.seen[2]!.messages.find((one) => one.role === "tool" && one.call === "c1")!;
	const savedBytes = Buffer.byteLength(JSON.stringify(before)) - Buffer.byteLength(JSON.stringify(after));
	const savedTokens = Math.ceil(savedBytes / BYTES_PER_TOKEN);
	assert.ok(savedTokens > 0);
	t.diagnostic(`simulación: ${savedBytes} bytes, ${savedTokens} tokens estimados ahorrados con src/grande.txt (${bigText().split("\n").length - 1} líneas)`);
});


test("following a compacted run rebuilds the very messages the model saw, and asking again the compacted file is neither repeated nor too big", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "muy-grande.txt"), bigText(300));
	writeFileSync(join(where.root, "src", "otro-muy-grande.txt"), bigText(300));
	const limits = { maxTokens: 40_000, maxAnswerTokens: 2_000 };
	const firstModel = script({ ...asks(call("read", { path: "src/muy-grande.txt" }, "c1")), text: "Voy a mirar el grande." }, { ...asks(call("read", { path: "src/otro-muy-grande.txt" }, "c2")), text: "Voy a mirar el otro." }, cut);
	const firstEvents: CoreEvent[] = [];
	const first = await start(where, firstModel.provider, { limits, onEvent: (event) => firstEvents.push(event) }).done;
	assert.equal(first.outcome, "uncertain");
	assert.ok(compacted(firstEvents).length >= 1, "the first run compacted");
	const model = script(asks(call("read", { path: "src/muy-grande.txt" }, "c3")), says("Lo volví a leer."));
	const secondEvents: CoreEvent[] = [];
	let flushes = 0;
	const originalFsync = fs.fsyncSync;
	(fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = ((...args: Parameters<typeof fs.fsyncSync>) => {
		flushes += 1;
		return originalFsync(...args);
	}) as typeof fs.fsyncSync;
	syncBuiltinESMExports();
	let second: CoreResult;
	try {
		second = await start(where, model.provider, { sessionId: first.runId, limits, onEvent: (event) => secondEvents.push(event) }).done;
	} finally {
		(fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = originalFsync;
		syncBuiltinESMExports();
	}
	assert.equal(second.outcome, "finished", `${second.text} | limit=${second.limit} | ${second.notes.join(" ; ")}`);
	const secondLog = logOf(second).trim().split("\n");
	const inheritedCount = readJournal(first.runId, where.logs)!.events.length;
	assert.ok(inheritedCount > 2, `the earlier run has inherited events: ${inheritedCount}`);
	// Two more fsyncs are the marker and the temporary file of publishing the successor; the journal itself shares one flush for header and inheritance.
	assert.equal(flushes, secondLog.length - inheritedCount + 2, `header and all inherited events are written in exactly one shared flush: ${flushes} fsyncs for ${secondLog.length} lines (${inheritedCount} inherited) plus 2 for publishing`);
	assert.ok(compacted(secondEvents).length >= 1, "the compaction event of the earlier run is replayed, not lost");
	assert.deepEqual(model.seen[0]!.messages, firstModel.seen.at(-1)!.messages, "the messages rebuilt are exactly the ones the earlier model saw");
	assert.deepEqual(secondEvents.filter((event) => event.kind === "tool_denied" && event.call === "c3"), [], "a valid reread is not repeated");
	const reread = toolMessages(model.seen.at(-1)!).find((one) => one.call === "c3")!;
	assert.match(reread.content, /^src\/muy-grande\.txt:1-301\n/);
	assert.match(reread.content, /linea 1 /);
	assert.ok(!/compactada/i.test(reread.content), "the reread itself is the current content, not rejected for not fitting");
});

test("following a run keeps its original denials and still accepts a reading it can do again", async (t) => {
	const where = folder(t);
	const firstModel = script(
		asks(call("read", { path: "src/no-existe.ts" }, "c1")),
		asks(call("read", { path: "src/saludo.ts" }, "c2")),
		cut,
	);
	const firstEvents: CoreEvent[] = [];
	const first = await start(where, firstModel.provider, { onEvent: (event) => firstEvents.push(event) }).done;
	assert.equal(first.outcome, "uncertain", first.text);
	assert.ok(firstEvents.some((event) => event.kind === "tool_denied" && event.call === "c1"));
	assert.ok(toolMessages(firstModel.seen.at(-1)!).some((one) => one.call === "c1" && /^No permitido:/.test(one.content)));
	assert.ok(toolMessages(firstModel.seen.at(-1)!).some((one) => one.call === "c2" && /^src\/saludo\.ts:1-/.test(one.content)));
	const model = script(says("Listo."));
	const secondEvents: CoreEvent[] = [];
	const second = await start(where, model.provider, { sessionId: first.runId, onEvent: (event) => secondEvents.push(event) }).done;
	assert.equal(second.outcome, "finished", second.text);
	assert.deepEqual(model.seen[0]!.messages, firstModel.seen.at(-1)!.messages, "the replay keeps the denial and the reading in the same places");
	const inheritedDenials = secondEvents.filter((event) => event.kind === "tool_denied" && event.call === "c1");
	assert.equal(inheritedDenials.length, 1, "the original denial is replayed once");
	assert.deepEqual(secondEvents.filter((event) => event.kind === "tool_denied" && event.call === "c2"), [], "the valid re-reading is accepted");
	assert.ok(secondEvents.some((event) => event.kind === "tool_done" && event.call === "c2"), "the reading is replayed as done");
});

test("a batch of inherited events is written with one real flush, not one per event", async (t) => {
	const where = folder(t);
	const id = newRunId("core.lectura");
	const journal = new CoreJournal(id, where.logs);
	let flushes = 0;
	const originalFsync = fs.fsyncSync;
	(fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = ((...args: Parameters<typeof fs.fsyncSync>) => {
		flushes += 1;
		return originalFsync(...args);
	}) as typeof fs.fsyncSync;
	syncBuiltinESMExports();
	try {
		journal.headerAndEvents(
			{ runId: id, resumes: null, revision: "r", task: "t", workingDir: where.root, pending: 0, pendingTokens: 0, read: [], requests: 0 },
			[
				{ body: { kind: "started", destination: {} as never } },
				{ body: { kind: "model_request", request: "r1", turn: 1, concluding: false, tokens: 1 } },
				{ body: { kind: "model_failed", request: "r1", uncertain: false } },
				{ body: { kind: "limit", limit: "turns" } },
				{ body: { kind: "ended", outcome: "incomplete" } },
			],
		);
	} finally {
		(fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = originalFsync;
		syncBuiltinESMExports();
		journal.close();
	}
	assert.equal(flushes, 1, "header plus five inherited events in one flush");
	assert.equal(logOf({ logPath: join(where.logs, `${id}.jsonl`) } as CoreResult).trim().split("\n").length, 6);
});

test("a changed reading is not compacted until the model has received it, and its evidence and note wait for a request that really leaves", async (t) => {
	// A replay whose file changed: the earlier evidence stays, the new evidence and the note do not count if the request never left.
	{
		const where = folder(t);
		const limits = { maxTokens: 19_000, maxAnswerTokens: 2_000 };
		const first = await start(where, script(asks(call("read", { path: "src/grande.txt" }, "c1")), cut).provider, { limits }).done;
		writeFileSync(join(where.root, "src", "grande.txt"), bigText().replaceAll("texto", "nuevo"));
		const model = script(new ProviderError("No salió", false, "PROVIDER_UNAVAILABLE", "provider_or_account", "", false));
		const events: CoreEvent[] = [];
		const failed = await start(where, model.provider, { sessionId: first.runId, limits, onEvent: (event) => events.push(event) }).done;
		assert.equal(failed.outcome, "failed");
		assert.equal(compacted(events).length, 0, "nothing was compacted before delivery");
		assert.match(toolMessages(model.seen[0]!).find((one) => one.call === "c1")!.content, /^\[Esto cambió desde la vez anterior: vale lo que sigue\]\n/);
		assert.deepEqual(failed.evidence.map((one) => `${one.path}:${one.from}-${one.to}`), ["src/grande.txt:1-121"], "only what the earlier run delivered");
		assert.ok(!failed.notes.some((one) => /se usó lo de ahora/.test(one)), failed.notes.join(" | "));
	}
	// A new changed reading under pressure: old delivered readings may be compacted to make room, but not this one before it is sent.
	{
		const where = folder(t);
		const limits = { maxTokens: 19_000, maxAnswerTokens: 2_000 };
		const first = await start(where, script(asks(call("read", { path: "src/grande.txt" }, "c1")), cut).provider, { limits }).done;
		writeFileSync(join(where.root, "src", "grande.txt"), bigText().replaceAll("texto", "nuevo"));
		const model = script(
			{ ...asks(call("read", { path: "src/grande.txt", from: 1, to: 120 }, "c2")), text: "Miro el de nuevo." },
			new ProviderError("No salió", false, "PROVIDER_UNAVAILABLE", "provider_or_account", "", false),
		);
		const events: CoreEvent[] = [];
		const failed = await start(where, model.provider, { sessionId: first.runId, limits, onEvent: (event) => events.push(event) }).done;
		assert.equal(failed.outcome, "failed");
		const items = compacted(events).flatMap((event) => (event.kind === "tool_compacted" ? event.items ?? [] : []));
		assert.ok(items.some((item) => item.call === "c1"), "an old delivered reading was compacted");
		assert.ok(!items.some((item) => item.call === "c2"), "the new reading was not compacted before delivery");
		const unsent = toolMessages(model.seen.at(-1)!).find((one) => one.call === "c2")!;
		assert.match(unsent.content, /nuevo nuevo/, "it was still the full new content");
		assert.ok(!failed.evidence.some((one) => one.path === "src/grande.txt" && one.from === 1 && one.to === 120), "the unsent reading is not evidence");
		assert.ok(failed.notes.some((one) => /grande\.txt:1-121: cambió desde la ejecución anterior, y se usó lo de ahora/.test(one)), "the changed note that was sent counts");
	}
});

test("nothing is substituted if the line left is not shorter than what it replaces", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "mini.ts"), "x\n");
	const model = script(
		asks(call("read", { path: "src/mini.ts" }, "c1")),
		asks(call("read", { path: "src/grande.txt" }, "c2")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c3")),
		says("Listo."),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 19_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	const items = compacted(events).flatMap((event) => (event.kind === "tool_compacted" ? event.items ?? [] : []));
	assert.ok(items.some((item) => item.call === "c2"), "the long old reading was compacted");
	assert.ok(!items.some((item) => item.call === "c1"), "the tiny reading has nothing shorter to be replaced with");
	const full = new Workspace({ root: where.root, withdrawn: () => [] }).read("src/mini.ts").text;
	const last = toolMessages(model.seen.at(-1)!).find((one) => one.call === "c1")!;
	assert.equal(last.content, full, "the tiny reading stays byte for byte");
});

test("substitution is decided by the bytes that count, not by characters", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "emoji.ts"), `${"😀".repeat(60)}\n`);
	const model = script(
		asks(call("read", { path: "src/emoji.ts" }, "c1")),
		asks(call("read", { path: "src/grande.txt" }, "c2")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c3")),
		says("Listo."),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 19_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	const items = compacted(events).flatMap((event) => (event.kind === "tool_compacted" ? event.items ?? [] : []));
	const original = toolMessages(model.seen[1]!).find((one) => one.call === "c1")!.content;
	const line = items.find((item) => item.call === "c1")!.line!;
	assert.ok(line.length > original.length, "the replacement has more characters than the reading");
	assert.ok(Buffer.byteLength(line) < Buffer.byteLength(original), "but fewer bytes than the reading");
	assert.ok(items.some((item) => item.call === "c1"), "the reading was compacted by its bytes");
});

test("if even compacting the new result does not fit, it is denied and nothing is compacted", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "medio1.txt"), bigText(80));
	writeFileSync(join(where.root, "src", "medio2.txt"), bigText(80));
	writeFileSync(join(where.root, "src", "enorme.txt"), bigText(400));
	const model = script(
		asks(call("read", { path: "src/medio1.txt" }, "c1")),
		asks(call("read", { path: "src/medio2.txt" }, "c2")),
		asks(call("read", { path: "src/enorme.txt" }, "c3")),
		says("No cabe leerlo entero; respondo con lo que tengo."),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	const denied = events.filter((event) => event.kind === "tool_denied" && event.call === "c3");
	assert.equal(denied.length, 1, "the new result was denied");
	assert.match((denied[0] as Extract<CoreEvent, { kind: "tool_denied" }>).why, /no cabe/);
	const items = compacted(events).flatMap((event) => (event.kind === "tool_compacted" ? event.items ?? [] : []));
	assert.ok(!items.some((item) => item.call === "c2"), "nothing was compacted for the result that could not fit");
	const beforeDenial = toolMessages(model.seen[2]!).find((one) => one.call === "c2")!;
	const afterDenial = toolMessages(model.seen.at(-1)!).find((one) => one.call === "c2")!;
	assert.equal(afterDenial.content, beforeDenial.content, "the old reading stayed untouched");
});

test("when there is no margin left to conclude by turns, time or repetitions, old readings are tried before aborting", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "medio.txt"), bigText(100));
	writeFileSync(join(where.root, "src", "enorme.txt"), bigText(350));
	const limits = { maxTokens: 14_000, maxAnswerTokens: 2_000 };
	// Turns.
	{
		const model = script(
			asks(call("read", { path: "src/medio.txt" }, "c1")),
			asks(call("read", { path: "src/enorme.txt" }, "c2")),
			says("Hasta aquí: src/medio.txt:1"),
		);
		const events: CoreEvent[] = [];
		const result = await start(where, model.provider, { limits: { ...limits, maxTurns: 3 }, onEvent: (event) => events.push(event) }).done;
		assert.equal(result.limit, "turns");
		assert.equal(result.outcome, "incomplete", result.text);
		assert.ok(compacted(events).length > 0, "it compacted before concluding by turns");
		assert.equal(model.seen.length, 3, "the concluding request was sent instead of aborting");
		assert.deepEqual(model.seen.at(-1)!.tools, []);
		assert.match(result.text, /Hasta aquí/);
		assert.ok(!/Se acabó el margen antes de poder responder/.test(result.text));
	}
	// Repetitions.
	{
		const model = script(
			asks(call("read", { path: "src/medio.txt" }, "c1")),
			asks(call("read", { path: "src/medio.txt" }, "c2")),
			asks(call("read", { path: "src/medio.txt" }, "c3")),
			asks(call("read", { path: "src/medio.txt" }, "c4"), call("read", { path: "src/enorme.txt" }, "c5")),
			says("Hasta aquí: src/medio.txt:1"),
		);
		const events: CoreEvent[] = [];
		const result = await start(where, model.provider, { limits: { ...limits, maxTurns: 12 }, onEvent: (event) => events.push(event) }).done;
		assert.equal(result.limit, "repeated");
		assert.equal(result.outcome, "incomplete", result.text);
		assert.ok(compacted(events).length > 0, "it compacted before concluding by repetitions");
		assert.equal(model.seen.length, 5, "the concluding request was sent instead of aborting");
		assert.deepEqual(model.seen.at(-1)!.tools, []);
		assert.match(result.text, /Hasta aquí/);
		assert.ok(!/Se acabó el margen antes de poder responder/.test(result.text));
	}
	// Time: with a controlled clock, no real waiting.
	{
		const originalNow = Date.now;
		let now = originalNow();
		Date.now = () => now;
		try {
			const model = script(
				asks(call("read", { path: "src/medio.txt" }, "c1")),
				() => {
					now += 1_600;
					return asks(call("read", { path: "src/enorme.txt" }, "c2"));
				},
				says("Hasta aquí: src/medio.txt:1"),
			);
			const events: CoreEvent[] = [];
			const result = await start(where, model.provider, { limits: { ...limits, maxMs: 2_000 }, onEvent: (event) => events.push(event) }).done;
			assert.equal(result.limit, "time");
			assert.equal(result.outcome, "incomplete", result.text);
			assert.ok(compacted(events).length > 0, "it compacted before concluding by time");
			assert.equal(model.seen.length, 3, "the concluding request was sent instead of aborting");
			assert.deepEqual(model.seen.at(-1)!.tools, []);
			assert.match(result.text, /Hasta aquí/);
			assert.ok(!/Se acabó el margen antes de poder responder/.test(result.text));
		} finally {
			Date.now = originalNow;
		}
	}
});

test("a batch compacts several old readings in one event and one flush, and frees their contents from what is public", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "medio1.txt"), bigText(50));
	writeFileSync(join(where.root, "src", "medio2.txt"), bigText(50));
	writeFileSync(join(where.root, "src", "enorme.txt"), bigText(80));
	const task = "  Mira [esto] \u202e y dime qué hay \\ en src/enorme.txt\r\nsegunda línea  \n";
	const firstWords = "  Voy [a] mirar \u202e los dos.\r\n";
	const words = "  Respuesta [con] \u202e y acentos: ñ \\ fin\r\ncon cola  \n";
	const model = script(
		{ ...asks(call("read", { path: "src/medio1.txt" }, "c1")), text: firstWords },
		{ ...asks(call("read", { path: "src/medio2.txt" }, "c2")), text: "Ahora el segundo." },
		asks(call("read", { path: "src/enorme.txt" }, "c3")),
		says(words),
	);
	const events: CoreEvent[] = [];
	let flushes = 0;
	const originalFsync = fs.fsyncSync;
	(fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = ((...args: Parameters<typeof fs.fsyncSync>) => {
		flushes += 1;
		return originalFsync(...args);
	}) as typeof fs.fsyncSync;
	syncBuiltinESMExports();
	let result: CoreResult;
	try {
		result = await start(where, model.provider, { task, limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	} finally {
		(fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = originalFsync;
		syncBuiltinESMExports();
	}
	assert.equal(result.outcome, "finished", `${result.text} | limit=${result.limit} | ${result.notes.join(" ; ")}`);
	const changes = compacted(events);
	assert.equal(changes.length, 1, "one event for the whole batch");
	const event = changes[0] as Extract<CoreEvent, { kind: "tool_compacted" }>;
	assert.equal(event.items?.length, 2, "both old readings went in the same batch");
	assert.deepEqual(event.items!.map((item) => item.call).sort(), ["c1", "c2"]);
	const log = logOf(result);
	const compactedLines = log.trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>).filter((line) => line.kind === "tool_compacted");
	assert.equal(compactedLines.length, 1, "one flush of the event in the journal");
	assert.equal(flushes, log.trim().split("\n").length, "one real fsync per journal line, including the single compaction line");
	for (const request of model.seen) assert.equal(request.messages[1]!.content, task, "the task reaches the model byte for byte");
	for (const word of [firstWords, words]) {
		const inJournal = log.trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>).some((line) => line.kind === "model_answer" && line.answer?.text === word);
		assert.ok(inJournal, `the model words are in the journal unchanged: ${word}`);
	}
	const answerRequest = model.seen.at(-1)!;
	assert.ok(answerRequest.messages.some((one) => one.role === "assistant" && one.content === firstWords), "what the model said is kept byte for byte");
	assert.equal(toolMessages(answerRequest).find((one) => one.call === "c1")!.content, event.items!.find((item) => item.call === "c1")!.line, "the journaled line is the one the model got");
	assert.equal(toolMessages(answerRequest).find((one) => one.call === "c2")!.content, event.items!.find((item) => item.call === "c2")!.line);
	assert.ok(result.text.startsWith(`${words}\n\n`), "the model words are in the response unchanged");
	assert.ok(!log.includes("texto texto"), "the withdrawn content is not in the journal");
	assert.ok(!JSON.stringify(events).includes("texto texto"), "the withdrawn content is not in any public event");
	assert.ok(!result.text.includes("texto texto"), "the withdrawn content is not in the response");
	assert.ok(!result.notes.join(" | ").includes("texto texto"), "the withdrawn content is not in the notes");
	const againModel = script(says("No debería llamarse."));
	const again = await start(where, againModel.provider, { sessionId: result.runId, task, limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 } }).done;
	assert.deepEqual([again.outcome, again.text, againModel.seen.length], ["refused", "Esa ejecución ya terminó: no hay nada que seguir.", 0], "the refusal is exact and no request is made");
});

test("an incomplete search keeps its exact warning, and fields say re-asking will read whatever is there then", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", ".oculto"), "linea secreta\n");
	const task = "Busca [linea] \u202e en el proyecto";
	const words = "Está en src/grande.txt:1 [fin] \u202e ñ";
	const model = script(
		{ ...asks(call("search", { text: "linea" }, "c1")), text: "Busco [linea] \u202e" },
		asks(call("read", { path: "src/grande.txt" }, "c2")),
		says(words),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { task, limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	const before = toolMessages(model.seen[1]!).find((one) => one.call === "c1")!;
	const warning = "[búsqueda incompleta: hay más de 60 coincidencias; 1 archivos sin mirar (privados, enlaces, binarios o muy grandes)]";
	assert.ok(before.content.includes(warning), before.content.slice(-200));
	const after = toolMessages(model.seen.at(-1)!).find((one) => one.call === "c1")!;
	assert.match(after.content, /^\[Lectura antigua compactada: /);
	assert.ok(after.content.includes(warning), "the exact warning is preserved after compaction");
	assert.match(after.content, /volver a pedirla leerá lo que haya entonces/);
	assert.equal(after.content.split(warning).length - 1, 1, "the warning is not duplicated");
	const log = logOf(result);
	const journalWords = log.trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>).filter((line) => line.kind === "model_answer" && line.answer?.text === words);
	assert.equal(journalWords.length, 1, "the model words stay byte for byte in the journal");
	assert.ok(result.text.startsWith(`${words}\n\n`), `the model words stay byte for byte in the response: ${JSON.stringify(result.text)}`);
	for (const request of model.seen) assert.equal(request.messages[1]!.content, task, "the task stays byte for byte");
});

test("paths and texts from the project or the model are escaped and bounded so no warning can be imitated", async (t) => {
	const where = folder(t);
	const weird = "src/raro\u202e[nombre].txt";
	writeFileSync(join(where.root, weird), bigText(120));
	const model = script(
		asks(call("read", { path: weird }, "c1")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
		says("Listo."),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	const line = toolMessages(model.seen.at(-1)!).find((one) => one.call === "c1")!.content;
	assert.ok(line.startsWith("[Lectura antigua compactada: "), line);
	assert.equal(line.split("[")[1] !== undefined && line.slice(1, -1).includes("["), false, `no inner brackets: ${line}`);
	assert.equal(line.slice(1, -1).includes("]"), false, `no inner closing brackets: ${line}`);
	assert.ok(!line.includes("\u202e"), "no raw bidi separator");
	assert.ok(line.includes("\\u202e"), "it is escaped and visible");
	assert.ok(line.includes("(nombre)"), "brackets are escaped");
	assert.ok(line.length <= 800, `bounded line: ${line.length}`);
	assert.equal(boundedText("[x]\u202e\n", 20), "(x)\\u202e\\u000a");
	const bounded = boundedText("y".repeat(1000), 20);
	assert.equal(bounded.length, 20);
	assert.ok(bounded.endsWith("…"));
});


test("a search with no results is not replaced by a longer line, while old readings that do free room are", async (t) => {
	const where = folder(t);
	const model = script(
		asks(call("search", { text: "zzz" }, "c1")),
		asks(call("read", { path: "src/grande.txt" }, "c2")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c3")),
		says("Listo."),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished", result.text);
	const before = toolMessages(model.seen[1]!).find((one) => one.call === "c1")!.content;
	assert.match(before, /Sin coincidencias/i);
	const after = toolMessages(model.seen.at(-1)!).find((one) => one.call === "c1")!.content;
	assert.equal(after, before, "the short no-results answer is kept byte for byte");
	const items = compacted(events).flatMap((event) => (event.kind === "tool_compacted" ? event.items ?? [] : []));
	assert.ok(!items.some((item) => item.call === "c1"), "it was not compacted because there was nothing shorter to put");
	assert.ok(items.some((item) => item.call === "c2"));
	assert.deepEqual(result.evidence.map((one) => one.path), ["src/grande.txt", "src/otro-grande.txt"], "a search with no results adds no evidence of its own");
});

test("a compact-and-read-again cycle with the very same signature can read again after compacting, and ends by the existing limits", async (t) => {
	const where = folder(t);
	const model = script(
		asks(call("read", { path: "src/grande.txt" }, "c1")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
		asks(call("read", { path: "src/grande.txt" }, "c3")),
		asks(call("read", { path: "src/otro-grande.txt" }, "c4")),
		says("Hasta aquí: src/grande.txt:1"),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000, maxTurns: 5 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "incomplete", result.text);
	assert.ok(["turns", "repeated", "tokens"].includes(result.limit!), `${result.limit}`);
	assert.ok(model.seen.length <= 5, `${model.seen.length} requests`);
	assert.ok(compacted(events).length > 0, "it did compact along the way");
	const done = events.filter((event) => event.kind === "tool_done");
	assert.ok(done.some((event) => event.call === "c3"), "after compacting, the very same reading could be asked again");
	assert.deepEqual(events.filter((event) => event.kind === "tool_denied" && event.why === "repetida"), [], "the same signature was not rejected after compacting");
	assert.ok(model.seen.some((request) => toolMessages(request).some((one) => one.call === "c3")), "the reread reached the model");
});

test("a new result that does not fit is made room for by compacting old delivered readings at the moment it arrives", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "medio.txt"), bigText(80));
	writeFileSync(join(where.root, "src", "enorme.txt"), bigText(300));
	const model = script(
		asks(call("read", { path: "src/medio.txt" }, "c1")),
		asks(call("read", { path: "src/enorme.txt" }, "c2")),
		says("Listo: src/enorme.txt:1"),
	);
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { limits: { maxTokens: 14_000, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
	assert.equal(result.limit, "tokens");
	assert.equal(result.outcome, "incomplete", result.text);
	const order = events.map((event) => event.kind);
	const at = order.indexOf("tool_compacted");
	const done = order.indexOf("tool_done", order.indexOf("tool_compacted"));
	const doneC2 = events.findIndex((event) => event.kind === "tool_done" && event.call === "c2");
	assert.ok(at >= 0 && at < doneC2, "the old reading was compacted before taking in the new result");
	assert.ok(done >= 0);
	assert.equal(events.filter((event) => event.kind === "tool_denied" && event.call === "c2").length, 0, "the new result was not denied");
	const last = toolMessages(model.seen.at(-1)!);
	assert.match(last.find((one) => one.call === "c1")!.content, /^\[Lectura antigua compactada: /);
	assert.match(last.find((one) => one.call === "c2")!.content, /^src\/enorme\.txt:1-301\n/, "the new result was taken in whole");
});

test("the exact margin for one conclusion: with the smallest limit that fits it concludes, with one token less it does not", async (t) => {
	const where = folder(t);
	const runWith = async (maxTokens: number) => {
		const model = script(
			asks(call("read", { path: "src/grande.txt" }, "c1")),
			asks(call("read", { path: "src/otro-grande.txt" }, "c2")),
			says("Listo."),
		);
		const events: CoreEvent[] = [];
		const result = await start(where, model.provider, { limits: { maxTokens, maxAnswerTokens: 2_000 }, onEvent: (event) => events.push(event) }).done;
		return { result, events, seen: model.seen.length, compacted: compacted(events).length };
	};
	let low = 7_000;
	let high = 14_000;
	let best = await runWith(high);
	assert.equal(best.result.outcome, "finished", best.result.text);
	assert.ok(best.compacted > 0);
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		const one = await runWith(middle);
		if (one.result.outcome === "finished" && one.compacted > 0) high = middle;
		else low = middle + 1;
	}
	const exact = await runWith(low);
	assert.equal(exact.result.outcome, "finished", `at ${low}: ${exact.result.text} | ${exact.result.limit} | ${exact.result.notes.join(" ; ")}`);
	assert.equal(exact.seen, 3, "the concluding request was sent");
	assert.ok(exact.compacted > 0, "compacting was what made the exact margin fit");
	assert.ok(exact.result.notes.some((one) => /compact/i.test(one)));
	const less = await runWith(low - 1);
	assert.notEqual(less.result.outcome, "finished", `at ${low - 1} it should not finish: ${less.result.text} | ${less.result.limit}`);
});


test("the journal reader accepts a single compacted event with its line and evidence", async (t) => {
	const where = folder(t);
	mkdirSync(where.logs, { recursive: true });
	const id = newRunId("core.lectura");
	const sha = "a".repeat(64);
	const evidence = [{ path: "src/grande.txt", from: 1, to: 121, sha256: sha }];
	const line = "[Lectura antigua compactada: pediste read src/grande.txt:1; se leyó src/grande.txt:1-121. Puedes volver a pedirla: volver a pedirla leerá lo que haya entonces.]";
	const lines = [
		{ kind: "header", runId: id, resumes: null, revision: "r", task: "t", workingDir: where.root, pending: 0, pendingTokens: 0, read: ["src/grande.txt"], pid: 1234, start: "linux:00000000-0000-0000-0000-000000000000:1", requests: 0 },
		{ kind: "model_request", seq: 1, at: "2026-01-01T00:00:00.000Z", request: "r-1", turn: 1, concluding: false, tokens: 10 },
		{ kind: "model_answer", seq: 2, at: "2026-01-01T00:00:01.000Z", request: "r-1", account: account(100, 10), servedModel: { known: true, value: "modelo-a" }, tokens: 110, answer: { text: "", calls: [call("read", { path: "src/grande.txt" }, "c1")] } },
		{ kind: "tool_requested", seq: 3, at: "2026-01-01T00:00:01.500Z", call: "c1", tool: "read", what: "→ read: src/grande.txt:1" },
		{ kind: "tool_done", seq: 4, at: "2026-01-01T00:00:01.700Z", call: "c1", evidence, note: "src/grande.txt:1-121", reading: "1:c1" },
		{ kind: "tool_compacted", seq: 5, at: "2026-01-01T00:00:02.000Z", call: "c1", what: "read src/grande.txt:1", line, fromAnswer: 1, evidence },
		{ kind: "ended", seq: 6, at: "2026-01-01T00:00:04.000Z", outcome: "uncertain" },
	];
	writeFileSync(join(where.logs, `${id}.jsonl`), `${lines.map((one) => JSON.stringify(one)).join("\n")}\n`);
	const read = readJournal(id, where.logs);
	assert.ok(read, "a journal with a single compacted event is read");
	const item = read!.compacted.get("1:c1");
	assert.ok(item, "it is found by answer and call");
	assert.deepEqual([item!.call, item!.what, item!.line, item!.answer], ["c1", "read src/grande.txt:1", line, 1]);
	assert.deepEqual(item!.evidence, evidence);
});
