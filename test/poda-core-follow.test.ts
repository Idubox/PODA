/** #884: following the run of a single agent of PODA Core from idu_do. The provider is simulated here: no network and no account. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { apiEngine } from "../src/poda/core/api-engine.js";
import { CORE_LIMITS } from "../src/poda/core/config.js";
import { ProviderError, type ModelAnswer, type ModelRequest, type ToolCall } from "../src/poda/core/chat-provider.js";
import type { CoreResult } from "../src/poda/core/contract.js";
import { childEngine } from "../src/poda/core/host.js";
import { readJournal, readJournalWhole, newRunId, tookOver } from "../src/poda/core/journal.js";
import { destinationOf } from "../src/poda/core/planner.js";
import { withPodaCore, type CoreApiEngine, type CoreApiStart } from "../src/poda/core/port.js";
import { publishSuccessor } from "../src/poda/core/reservations.js";
import { callDelegateTool, PODA_DO_TOOL, podaDoTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { fileScope } from "../src/poda/terminal/task-sources.js";
import { account, configOf, FAKE_KEY, fakeEngine, fakePort, KEY_ENV, known, profile } from "./poda-core-fakes.js";

const TASK = "Dónde se define el saludo";
const READER = "core.lectura";
const OTHER = "core.otro";
const FILES = ["src/a.ts"];

const call = (name: string, args: unknown, id = "c1"): ToolCall => ({ id, name, args: typeof args === "string" ? args : JSON.stringify(args) });
const says = (text: string, over: Partial<ModelAnswer> = {}): ModelAnswer => ({ text, calls: [], finish: "stop", servedModel: "modelo-a", account: account(100, 10), ...over });
const asks = (...calls: readonly ToolCall[]): ModelAnswer => says("", { calls, finish: "tools" });
const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");

function folder(t: TestContext): { readonly root: string; readonly other: string; readonly logs: string } {
	const base = mkdtempSync(join(tmpdir(), "poda-core-follow-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, "proyecto");
	const other = join(base, "otro-proyecto");
	for (const dir of [root, other]) {
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
		writeFileSync(join(dir, "src", "b.ts"), "export const b = 2;\n");
	}
	return { root, other, logs: join(base, "logs") };
}

type Turn = ModelAnswer | Error | ((request: ModelRequest) => Promise<ModelAnswer> | ModelAnswer);
function script(...steps: readonly Turn[]): { readonly provider: () => (request: ModelRequest) => Promise<ModelAnswer>; readonly seen: ModelRequest[] } {
	const seen: ModelRequest[] = [];
	let turn = 0;
	return {
		seen,
		provider: () => async (request) => {
			const step = steps[Math.min(turn++, steps.length - 1)]!;
			seen.push({ ...request, messages: structuredClone(request.messages) as ModelRequest["messages"] });
			if (step instanceof Error) throw step;
			return typeof step === "function" ? step(request) : step;
		},
	};
}

interface BenchOptions {
	readonly agents?: readonly ReturnType<typeof profile>[];
	readonly withdrawn?: () => readonly string[] | null;
	readonly engine?: CoreApiEngine;
	readonly logs?: string;
}

/** A port of PODA Core that does its work here, with a model that answers as the script says. */
function bench(where: { readonly root: string; readonly logs: string }, model: ReturnType<typeof script>, over: BenchOptions = {}) {
	const agents = over.agents ?? [profile(), profile({ alias: OTHER, model: "modelo-b" })];
	const base = fakePort();
	const port = withPodaCore(base, {
		engine: over.engine ?? apiEngine({ provider: model.provider, journalDir: over.logs ?? where.logs }),
		journalDir: over.logs ?? where.logs,
		config: () => configOf(...agents),
		env: { [KEY_ENV]: FAKE_KEY },
		...(over.withdrawn ? { withdrawn: over.withdrawn } : {}),
	});
	const records: any[] = [];
	const options = (more: Partial<DelegateToolOptions> = {}): DelegateToolOptions =>
		({
			cli: base,
			port,
			workingDir: where.root,
			clean: true,
			parent: "poda-terminal:c1:1",
			floor: "normal",
			ledger: { record: (one: unknown) => void records.push(one), recent: () => [] },
			runs: new Map(),
			active: new Set(),
			answered: new Map(),
			memory: { recent: () => [], current: { cli: "claude", id: "s1" } },
			...more,
		}) as unknown as DelegateToolOptions;
	return { base, port, records, options, seen: model.seen };
}

async function textOf(args: object, options: DelegateToolOptions): Promise<{ readonly text: string; readonly isError: boolean }> {
	const result = await callDelegateTool(args, options);
	return { text: result.content[0]!.text, isError: result.isError === true };
}
const runIdOf = (records: readonly any[]): string => {
	const run = [...records].reverse().find((one) => one.kind === "run" && typeof one.runId === "string");
	assert.ok(run, "a run was recorded");
	return run.runId as string;
};

/** A run that was cut after reading a file: it can be followed. */
async function interrupted(where: { readonly root: string; readonly logs: string }, endpoint?: string): Promise<string> {
	const agents = endpoint ? [profile({ provider: { endpoint } }), profile({ alias: OTHER, model: "modelo-b", provider: { endpoint } })] : undefined;
	const running = bench(where, script(asks(call("read", { path: FILES[0] })), cut), agents ? { agents } : {});
	const result = await textOf({ need: TASK, agent: READER, files: FILES }, running.options());
	assert.equal(result.isError, true, result.text);
	return runIdOf(running.records);
}

test("PODA Core off: schema, texts and behaviour of idu_do are the same bytes", async (t) => {
	const where = folder(t);
	// Taken from the code before this change.
	const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	assert.equal(digest(PODA_DO_TOOL), "f149b8b873b7721640b71fdaf60737b5db171011c44a28e5cae2ae1c7c7ecdaf");
	assert.equal(digest(podaDoTool({ workingDir: "C:/proyecto" })), "075291901114a7f2cdd692c6b7c67d42c3325a6996251dc737d19c014bb8621d");
	const base = fakePort({ outcome: "incomplete", ok: true });
	const port = withPodaCore(base, { engine: () => assert.fail("nothing should start"), config: () => ({ state: "off" }) });
	assert.equal(port, base, "off is the very port it was given");
	const records: any[] = [];
	const options = { cli: base, port, workingDir: where.root, clean: true, parent: "poda-terminal:c1:1", floor: "normal", ledger: { record: (one: unknown) => void records.push(one), recent: () => [] } } as unknown as DelegateToolOptions;
	const refused = await textOf({ need: TASK, agent: "explore-1", run: `CORE-20260101000000-${READER}-00000000` }, options);
	assert.deepEqual(refused, { text: "`run` goes with `action`: check, wait or stop.", isError: true });
	assert.deepEqual(base.calls.filter((one) => one.method === "send"), []);
	const answered = await textOf({ need: TASK, agent: "explore-1" }, options);
	assert.equal(answered.isError, false);
	assert.ok(!/to go on with this run/.test(answered.text), "off says nothing of following a run");
	const sent = base.calls.find((one) => one.method === "send")!.args[0] as Record<string, unknown>;
	assert.deepEqual(Object.keys(sent).sort(), ["armario", "clean", "contextFiles", "dataFloor", "onProgress", "parent", "sessionId", "slot", "text", "workingDir"]);
	assert.deepEqual([sent.sessionId, sent.slot, sent.text, sent.clean, sent.workingDir, sent.contextFiles, sent.parent, sent.dataFloor], [null, "explore-1", TASK, true, where.root, [], "poda-terminal:c1:1", "normal"]);
	// With Core off no conversationId travels at all: the port gets the very same arguments as before Core existed.
	const sessionOptions = { ...options, memory: { recent: () => [], current: { cli: "", id: "s7" } } } as unknown as DelegateToolOptions;
	await textOf({ need: TASK, agent: "explore-1" }, sessionOptions);
	const sends = base.calls.filter((one) => one.method === "send");
	const withSession = sends.at(-1)!.args[0] as Record<string, unknown>;
	assert.equal(withSession.conversationId, undefined, "Core off: no conversationId argument reaches the port");
	assert.deepEqual(Object.keys(withSession).sort(), ["armario", "clean", "contextFiles", "dataFloor", "onProgress", "parent", "sessionId", "slot", "text", "workingDir"]);
});

test("a new request without an id starts from zero, and with the id it goes on from the run that was cut", async (t) => {
	const where = folder(t);
	const firstBench = bench(where, script(asks(call("read", { path: FILES[0] })), cut));
	const first = await textOf({ need: TASK, agent: READER, files: FILES }, firstBench.options());
	assert.equal(first.isError, true, first.text);
	const runId = runIdOf(firstBench.records);
	assert.match(runId, /^CORE-/);
	assert.match(first.text, new RegExp(`to go on with this run[^\\n]*\`run\`: ${runId}`), "a cut run says how to go on");

	const freshModel = script(says("a vale 1 (src/a.ts:1)"));
	const fresh = bench(where, freshModel);
	const freshResult = await textOf({ need: TASK, agent: READER, files: FILES }, fresh.options());
	assert.equal(freshResult.isError, false, freshResult.text);
	assert.notEqual(runIdOf(fresh.records), runId, "a request without an id is another run");
	assert.equal(freshModel.seen.length, 1);
	assert.deepEqual(freshModel.seen[0]!.messages.map((one) => one.role), ["system", "user"], "it starts from zero and remembers nothing of the cut one");

	const resumedModel = script(says("a vale 1 (src/a.ts:1)"));
	const resumed = bench(where, resumedModel);
	const resumedResult = await textOf({ need: TASK, agent: READER, files: FILES, run: runId }, resumed.options());
	assert.equal(resumedResult.isError, false, resumedResult.text);
	assert.match(resumedResult.text, /a vale 1 \(src\/a\.ts:1\)/);
	assert.equal(resumedModel.seen.length, 1);
	assert.ok(resumedModel.seen[0]!.messages.some((one) => one.role === "assistant"), "what it had said before is kept");
	assert.ok(resumedModel.seen[0]!.messages.some((one) => one.role === "tool"), "what it had read before is kept");
});

test("only the same agent, task, folder, configuration and conversation can be followed", async (t) => {
	const where = folder(t);
	const runId = await interrupted(where);
	const cases: readonly [string, () => { readonly args: object; readonly options: DelegateToolOptions; readonly seen: ModelRequest[] }][] = [
		["another agent", () => {
			const model = script(says("no se debe pedir"));
			const b = bench(where, model);
			return { args: { need: TASK, agent: OTHER, files: FILES, run: runId }, options: b.options(), seen: model.seen };
		}],
		["another task", () => {
			const model = script(says("no se debe pedir"));
			const b = bench(where, model);
			return { args: { need: "Otra cosa", agent: READER, files: FILES, run: runId }, options: b.options(), seen: model.seen };
		}],
		["another folder", () => {
			const model = script(says("no se debe pedir"));
			const b = bench(where, model);
			return { args: { need: TASK, agent: READER, files: FILES, run: runId }, options: b.options({ workingDir: where.other }), seen: model.seen };
		}],
		["another configuration", () => {
			const model = script(says("no se debe pedir"));
			const b = bench(where, model, { agents: [profile({ model: "modelo-c" }), profile({ alias: OTHER, model: "modelo-b" })] });
			return { args: { need: TASK, agent: READER, files: FILES, run: runId }, options: b.options(), seen: model.seen };
		}],
		["another conversation", () => {
			const model = script(says("no se debe pedir"));
			const b = bench(where, model);
			return { args: { need: TASK, agent: READER, files: FILES, run: runId }, options: b.options({ memory: { recent: () => [], current: { cli: "claude", id: "s2" } } }), seen: model.seen };
		}],
	];
	for (const [what, make] of cases) {
		const { args, options, seen } = make();
		const result = await textOf(args, options);
		assert.equal(result.isError, true, what);
		assert.match(result.text, /No puedo seguir esa ejecución/, what);
		assert.equal(seen.length, 0, `${what}: nobody was asked`);
	}
});

test("a bad, missing or CLI id, and a foreign one, are refused without asking the provider", async (t) => {
	const where = folder(t);
	const bad = ["..\\otro", "../../otro", "no-es-un-id", "sesion-cli-123", "CORE-20260101000000-core.lectura-00000000"];
	for (const id of bad) {
		const model = script(says("no se debe pedir"));
		const b = bench(where, model);
		const result = await textOf({ need: TASK, agent: READER, files: FILES, run: id }, b.options());
		assert.equal(result.isError, true, id);
		assert.match(result.text, /No puedo seguir esa ejecución/, id);
		assert.equal(model.seen.length, 0, `${id}: nobody was asked`);
	}
	// A run of another agent is not this one's.
	const first = bench(where, script(asks(call("read", { path: FILES[0] })), cut));
	await textOf({ need: TASK, agent: READER, files: FILES }, first.options());
	const foreign = runIdOf(first.records);
	const model = script(says("no se debe pedir"));
	const second = bench(where, model);
	const result = await textOf({ need: TASK, agent: OTHER, files: FILES, run: foreign }, second.options());
	assert.equal(result.isError, true);
	assert.match(result.text, /No puedo seguir esa ejecución/);
	assert.equal(model.seen.length, 0);
	const otherModel = script(says("no se debe pedir"));
	const other = bench(where, otherModel);
	const missing = await textOf({ need: TASK, agent: READER, files: FILES, run: newRunId(READER) }, other.options());
	assert.equal(missing.isError, true);
	assert.match(missing.text, /No puedo seguir esa ejecución/);
	assert.equal(otherModel.seen.length, 0);
});

/** An engine that keeps one run alive until the test lets it end. */
function slowEngine() {
	const started: CoreApiStart[] = [];
	const ids: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	const engine: CoreApiEngine = (input) => {
		started.push(input);
		const id = input.runId ?? newRunId(input.profile.alias);
		ids.push(id);
		const done = gate.then(
			(): CoreResult => ({
				runId: id,
				outcome: "incomplete",
				text: "Incompleto.",
				requested: input.request.alias,
				resolved: input.plan.destination,
				observed: { model: known("modelo-a") },
				started: true,
				account: account(100, 10),
				accountPartial: false,
				evidence: [],
				durationMs: 5,
				notes: [],
			}),
		);
		return { id, cancel: () => {}, done, snapshot: () => ({ lastActivityAt: 1, activity: [], signatures: [], account: null, reads: 0 }) };
	};
	return { engine, started, ids, release };
}

test("a run still alive cannot be followed, and of two simultaneous follows only one enters", async (t) => {
	const where = folder(t);
	const target = await interrupted(where);
	const firstModel = script(says("a vale 1 (src/a.ts:1)"));
	const secondModel = script(says("a vale 1 (src/a.ts:1)"));
	const one = bench(where, firstModel);
	const two = bench(where, secondModel);
	const options = one.options();
	const [a, b] = await Promise.all([
		textOf({ need: TASK, agent: READER, files: FILES, run: target }, options),
		textOf({ need: TASK, agent: READER, files: FILES, run: target }, two.options()),
	]);
	const answers = [a, b].filter((one) => !one.isError);
	const refused = [a, b].filter((one) => one.isError);
	assert.equal(answers.length, 1, `${a.text}\n---\n${b.text}`);
	assert.equal(refused.length, 1, `${a.text}\n---\n${b.text}`);
	assert.match(refused[0]!.text, /ya se siguió; sigue CORE-/);
	assert.equal(firstModel.seen.length + secondModel.seen.length, 1, "only the winner asked the provider");
});

test("a file withdrawn since then stops following, as the engine already does", async (t) => {
	const where = folder(t);
	let withdrawn: readonly string[] = [];
	const model = script(asks(call("read", { path: FILES[0] })), cut);
	const first = bench(where, model, { withdrawn: () => withdrawn });
	const result = await textOf({ need: TASK, agent: READER, files: FILES }, first.options());
	assert.equal(result.isError, true, result.text);
	const runId = runIdOf(first.records);
	withdrawn = [fileScope(join(where.root, FILES[0]!))];
	const resumeModel = script(says("no se debe pedir"));
	const second = bench(where, resumeModel, { withdrawn: () => withdrawn });
	const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: runId }, second.options());
	assert.equal(refused.isError, true);
	assert.match(refused.text, /No puedo seguir esa ejecución: ya había leído src\/a\.ts/);
	assert.equal(resumeModel.seen.length, 0, "nobody was asked");
});

test("a request left without an answer still counts as uncertain, and the spend is not counted twice", async (t) => {
	const where = folder(t);
	const firstModel = script(asks(call("read", { path: FILES[0] })), cut);
	const first = bench(where, firstModel);
	const firstResult = await textOf({ need: TASK, agent: READER, files: FILES }, first.options());
	assert.equal(firstResult.isError, true, firstResult.text);
	const firstRunId = runIdOf(first.records);
	const firstRecord = [...first.records].reverse().find((one) => one.kind === "run")!;
	assert.equal(firstRecord.accounting?.inputTotal, 100);
	assert.equal(readJournal(firstRunId, where.logs)!.uncertain, 1);
	const pendingTokens = readJournal(firstRunId, where.logs)!.uncertainTokens;
	assert.ok(pendingTokens > 0);

	const secondModel = script(says("a vale 1 (src/a.ts:1)"));
	const second = bench(where, secondModel);
	const secondResult = await textOf({ need: TASK, agent: READER, files: FILES, run: firstRunId }, second.options());
	assert.equal(secondResult.isError, false, secondResult.text);
	assert.match(secondResult.text, /peticiones anteriores que quedaron sin respuesta y pudieron cobrarse, fuera de estas cuentas y descontadas del margen por su máximo: 1/);
	const secondRecord = [...second.records].reverse().find((one) => one.kind === "run")!;
	assert.equal(secondRecord.accounting?.inputTotal, 100, "only what this one asked for, and not the cut one again");
	const secondJournal = readJournal(runIdOf(second.records), where.logs)!;
	assert.deepEqual([secondJournal.uncertain, secondJournal.uncertainTokens], [1, pendingTokens], "it still counts as uncertain, once");
});

test("an incomplete or cut core run says in one line how to go on with it", async (t) => {
	const where = folder(t);
	const incomplete = bench(where, script(says("a vale 1 (src/a.ts:1)")));
	const incompleteResult = await textOf({ need: TASK, agent: READER, files: FILES }, incomplete.options());
	assert.equal(incompleteResult.isError, false, incompleteResult.text);
	const incompleteId = runIdOf(incomplete.records);
	const lines = incompleteResult.text.split("\n").filter((line) => /to go on with this run/.test(line));
	assert.equal(lines.length, 1, incompleteResult.text);
	assert.match(lines[0]!, new RegExp(`\`run\`: ${incompleteId}`));

	const { engine } = fakeEngine("cancelled", { text: "Cancelado." });
	const base = fakePort();
	const port = withPodaCore(base, { engine, config: () => configOf(profile()), env: { [KEY_ENV]: FAKE_KEY } });
	const records: any[] = [];
	const options = {
		cli: base,
		port,
		workingDir: where.root,
		clean: true,
		parent: "poda-terminal:c1:1",
		floor: "normal",
		memory: { recent: () => [], current: { cli: "claude", id: "s1" } },
		ledger: { record: (one: unknown) => void records.push(one), recent: () => [] },
	} as unknown as DelegateToolOptions;
	const callResult = await textOf({ need: TASK, agent: READER, files: FILES }, options);
	const runId = runIdOf(records);
	assert.equal(callResult.isError, true, callResult.text);
	const cutLines = callResult.text.split("\n").filter((line) => /to go on with this run/.test(line));
	assert.equal(cutLines.length, 1, callResult.text);
	assert.match(cutLines[0]!, new RegExp(`\`run\`: ${runId}`));
});

test("finding 1: two ports cannot follow the same run at once, nor one still alive in another port", async (t) => {
	const where = folder(t);
	const target = await interrupted(where);
	const [a, b] = await Promise.all([
		(async () => {
			const model = script(says("a vale 1 (src/a.ts:1)"));
			const result = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, bench(where, model).options());
			return { result, seen: model.seen.length };
		})(),
		(async () => {
			const model = script(says("a vale 1 (src/a.ts:1)"));
			const result = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, bench(where, model).options());
			return { result, seen: model.seen.length };
		})(),
	]);
	const winners = [a, b].filter((one) => !one.result.isError);
	const losers = [a, b].filter((one) => one.result.isError);
	assert.equal(winners.length, 1, `${a.result.text}\n---\n${b.result.text}`);
	assert.equal(losers.length, 1, `${a.result.text}\n---\n${b.result.text}`);
	assert.match(losers[0]!.result.text, /ya se siguió; sigue CORE-/);
	assert.equal(winners[0]!.seen, 1, "only the winner asked the provider");
	assert.equal(losers[0]!.seen, 0, "the loser asked nobody");

	// One that is alive in another port.
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	let reached!: () => void;
	const inProvider = new Promise<void>((resolve) => (reached = resolve));
	let aliveId = "";
	const liveCore = apiEngine({ journalDir: where.logs, provider: () => (request) => {
		if (request.tools.length > 0) {
			reached();
			return gate.then(() => says("a vale 1 (src/a.ts:1)"));
		}
		return Promise.resolve(says("Hasta aquí"));
	} });
	const liveEngine: CoreApiEngine = (input) => {
		if (input.runId) aliveId = input.runId;
		return liveCore(input);
	};
	const liveBench = bench(where, script(says("no")), { engine: liveEngine });
	const firstLive = textOf({ need: TASK, agent: READER, files: FILES }, liveBench.options());
	await inProvider;
	assert.match(aliveId, /^CORE-/);
	const otherModel = script(says("no se debe pedir"));
	const otherBench = bench(where, otherModel);
	const whileAlive = await textOf({ need: TASK, agent: READER, files: FILES, run: aliveId }, otherBench.options());
	assert.equal(whileAlive.isError, true, whileAlive.text);
	assert.match(whileAlive.text, /ya está en marcha/);
	assert.equal(otherModel.seen.length, 0, "nothing else asked the provider");
	release();
	await firstLive;
});

test("finding 2: after following A and producing B, A is consumed and following it says to follow B", async (t) => {
	const where = folder(t);
	const target = await interrupted(where);
	const secondModel = script(says("a vale 1 (src/a.ts:1)"));
	const second = bench(where, secondModel);
	const followed = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, second.options());
	assert.equal(followed.isError, false, followed.text);
	const nextId = runIdOf(second.records);
	assert.notEqual(nextId, target);
	const againModel = script(says("no se debe pedir"));
	const again = bench(where, againModel);
	const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, again.options());
	assert.equal(refused.isError, true, refused.text);
	assert.match(refused.text, /No puedo seguir esa ejecución/);
	assert.ok(refused.text.includes(nextId), refused.text);
	assert.match(refused.text, /sigu|seguir/);
	assert.equal(againModel.seen.length, 0, "nobody was asked");
});

test("finding 3: without a reliable identity nothing is followed and following is not offered", async (t) => {
	const where = folder(t);
	for (const parent of ["poda-terminal:unknown:1", undefined]) {
		const model = script(asks(call("read", { path: FILES[0] })), cut);
		const b = bench(where, model);
		const result = await textOf({ need: TASK, agent: READER, files: FILES }, b.options({ parent, memory: undefined }));
		assert.equal(result.isError, true, result.text);
		assert.ok(!/to go on with this run/.test(result.text), `${String(parent)}: no offer without identity`);
	}
	const target = await interrupted(where);
	const model = script(says("no se debe pedir"));
	const b = bench(where, model);
	const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, b.options({ parent: "poda-terminal:c1:1", memory: undefined }));
	assert.equal(refused.isError, true, refused.text);
	assert.match(refused.text, /No puedo seguir esa ejecución/);
	assert.equal(model.seen.length, 0, "nobody was asked");
});

test("finding 4: the line to go on says files when there were, and following it literally works", async (t) => {
	const where = folder(t);
	const withModel = script(asks(call("read", { path: FILES[0] })), cut);
	const withBench = bench(where, withModel);
	const first = await textOf({ need: TASK, agent: READER, files: FILES }, withBench.options());
	assert.equal(first.isError, true, first.text);
	const runId = runIdOf(withBench.records);
	const line = first.text.split("\n").find((one) => /to go on with this run/.test(one));
	assert.ok(line, first.text);
	assert.match(line!, /`files`/, line!);
	const mentioned = new Set([...line!.matchAll(/`(need|agent|files|run)`/g)].map((one) => one[1]));
	const literal: Record<string, unknown> = {};
	if (mentioned.has("need")) literal.need = TASK;
	if (mentioned.has("agent")) literal.agent = READER;
	if (mentioned.has("files")) literal.files = FILES;
	if (mentioned.has("run")) literal.run = runId;
	const nextModel = script(says("a vale 1 (src/a.ts:1)"));
	const next = bench(where, nextModel);
	const followed = await textOf(literal, next.options());
	assert.equal(followed.isError, false, followed.text);
	assert.equal(nextModel.seen.length, 1);

	const plainModel = script(asks(call("read", { path: FILES[0] })), cut);
	const plainBench = bench(where, plainModel);
	const plainFirst = await textOf({ need: TASK, agent: READER }, plainBench.options());
	assert.equal(plainFirst.isError, true, plainFirst.text);
	const plainId = runIdOf(plainBench.records);
	const plainLine = plainFirst.text.split("\n").find((one) => /to go on with this run/.test(one));
	assert.ok(plainLine, plainFirst.text);
	assert.ok(!/`files`/.test(plainLine!), plainLine!);
	const plainNextModel = script(says("a vale 1 (src/a.ts:1)"));
	const plainNext = bench(where, plainNextModel);
	const plainFollowed = await textOf({ need: TASK, agent: READER, run: plainId }, plainNext.options());
	assert.equal(plainFollowed.isError, false, plainFollowed.text);
});

test("finding 5: following is not offered when no requests or tokens are left", async (t) => {
	const where = folder(t);
	const model = script(cut);
	const b = bench(where, model, { agents: [profile({ limits: { ...CORE_LIMITS, maxTurns: 1 } }), profile({ alias: OTHER, model: "modelo-b" })] });
	const result = await textOf({ need: TASK, agent: READER, files: FILES }, b.options());
	assert.equal(result.isError, true, result.text);
	assert.ok(!/to go on with this run/.test(result.text), result.text);
});

test("finding 6: an unconfirmed stop does not offer to go on", async (t) => {
	const where = folder(t);
	const engine: CoreApiEngine = (input) => {
		const id = input.runId ?? newRunId(input.profile.alias);
		const result = {
			runId: id,
			outcome: "cancelled",
			text: "No pude confirmar que su proceso terminara: puede seguir y gastar.",
			requested: input.request.alias,
			resolved: input.plan.destination,
			observed: { model: known("modelo-a") },
			started: true,
			account: account(100, 10),
			accountPartial: true,
			evidence: [],
			durationMs: 5,
			notes: [],
			unconfirmed: true,
			canFollow: true,
		};
		return { id, cancel: () => {}, done: Promise.resolve(result as CoreResult), snapshot: () => ({ lastActivityAt: 1, activity: [], signatures: [], account: null, reads: 0 }) };
	};
	const b = bench(where, script(says("no")), { engine });
	const result = await textOf({ need: TASK, agent: READER, files: FILES }, b.options());
	assert.equal(result.isError, true, result.text);
	assert.ok(!/to go on with this run/.test(result.text), result.text);
});

test("finding 7: an exception in planner.take frees the reservation for the run to follow", async (t) => {
	const where = folder(t);
	const target = await interrupted(where);
	const agents = [profile(), profile({ alias: OTHER, model: "modelo-b" })];
	let blow = false;
	const base = fakePort();
	const port = withPodaCore(base, {
		engine: apiEngine({ provider: script(says("a vale 1 (src/a.ts:1)")).provider, journalDir: where.logs }),
		journalDir: where.logs,
		config: () => {
			if (blow) throw new Error("planner falló a propósito");
			return configOf(...agents);
		},
		env: { [KEY_ENV]: FAKE_KEY },
	});
	const inside = [join(where.root, FILES[0]!)];
	const askProfile = { slot: READER, task: TASK, files: inside, dataFloor: "normal" as const, workingDir: where.root };
	const seen = port.resolveProfile!(askProfile);
	assert.ok(!("error" in seen));
	blow = true;
	assert.throws(() => port.send({ slot: READER, text: TASK, sessionId: target, conversationId: "session:claude:s1", clean: true, workingDir: where.root, contextFiles: inside, parent: "poda-terminal:c1:1", dataFloor: "normal", onProgress: () => {} }), /planner falló a propósito/);
	blow = false;
	assert.ok(!("error" in port.resolveProfile!(askProfile)));
	const reply = await port.send({ slot: READER, text: TASK, sessionId: target, conversationId: "session:claude:s1", clean: true, workingDir: where.root, contextFiles: inside, parent: "poda-terminal:c1:1", dataFloor: "normal", onProgress: () => {} }).done;
	assert.equal(reply.ok, true, reply.text);
	assert.match(reply.text, /a vale 1/);
});

test("finding 8: a single agent called core.plan without a plan section still gets the line", async (t) => {
	const where = folder(t);
	const model = script(asks(call("read", { path: FILES[0] })), cut);
	const b = bench(where, model, { agents: [profile({ alias: "core.plan" })] });
	const result = await textOf({ need: TASK, agent: "core.plan", files: FILES }, b.options());
	assert.equal(result.isError, true, result.text);
	assert.match(result.text, /to go on with this run/);
	assert.match(result.text, /`run`: CORE-/);
});

test("a published successor that is still alive blocks following it; after its process dies it is followed with all inheritance", async (t) => {
	const where = folder(t);
	const target = await interrupted(where);
	const header = JSON.parse(readFileSync(join(where.logs, `${target}.jsonl`), "utf8").split("\n")[0]!) as Record<string, unknown>;
	const earlierRun = readJournal(target, where.logs)!;
	const inheritedLines = readFileSync(join(where.logs, `${target}.jsonl`), "utf8")
		.trim()
		.split("\n")
		.slice(1)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter((one) => one.kind !== "ended")
		.map((one) => JSON.stringify(one))
		.join("\n");
	const moduleUrl = new URL("../src/poda/core/reservations.js", import.meta.url).href;
	const childScript = `import { writeFileSync } from "node:fs"; import { join } from "node:path"; const { ownProcess, publishSuccessor } = await import(${JSON.stringify(moduleUrl)}); const own = ownProcess(); const id = ${JSON.stringify(newRunId("core.lectura"))}; const dir = ${JSON.stringify(where.logs)}; const h = ${JSON.stringify(header)}; const inherited = ${JSON.stringify(inheritedLines)}; writeFileSync(join(dir, id + ".jsonl"), JSON.stringify({ ...h, kind: "header", runId: id, resumes: ${JSON.stringify(target)}, pending: ${earlierRun.uncertain}, pendingTokens: ${earlierRun.uncertainTokens}, read: ${JSON.stringify(earlierRun.read)}, pid: own.pid, start: own.start, requests: ${earlierRun.requests} }) + "\\n" + inherited + "\\n" + JSON.stringify({ kind: "taken" }) + "\\n"); const published = publishSuccessor(dir, ${JSON.stringify(target)}, id); console.log(JSON.stringify({ id, published })); setInterval(() => {}, 1000);`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	t.after(() => {
		if (child.exitCode === null) child.kill();
	});
	let out = "";
	let errOut = "";
	child.stderr!.setEncoding("utf8");
	child.stderr!.on("data", (chunk: string) => {
		errOut += chunk;
	});
	await new Promise<void>((resolve, reject) => {
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			out += chunk;
			if (out.includes("\n")) resolve();
		});
		child.once("error", reject);
		child.once("exit", (code) => {
			if (!out) reject(new Error(`the other process exited ${code}: ${errOut}`));
		});
	});
	const started = JSON.parse(out.trim()) as { id: string; published: { ok: boolean } };
	assert.equal(started.published.ok, true);
	const blockedModel = script(says("no se debe pedir"));
	const blocked = bench(where, blockedModel);
	const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: started.id }, blocked.options());
	assert.equal(refused.isError, true, refused.text);
	assert.match(refused.text, /ya está en marcha|sigue en marcha/);
	assert.equal(blockedModel.seen.length, 0, "nobody was asked");
	const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	child.kill();
	await gone;
	const followedModel = script(says("a vale 1 (src/a.ts:1)"));
	const followed = bench(where, followedModel);
	const result = await textOf({ need: TASK, agent: READER, files: FILES, run: started.id }, followed.options());
	assert.equal(result.isError, false, result.text);
	assert.equal(followedModel.seen.length, 1);
});

test("an old journal without process identity, a bad link and a reused pid with another start are told apart", async (t) => {
	const where = folder(t);
	const target = await interrupted(where);
	const original = JSON.parse(readFileSync(join(where.logs, `${target}.jsonl`), "utf8").split("\n")[0]!) as Record<string, unknown>;
	const write = (id: string, header: Record<string, unknown>): void => writeFileSync(join(where.logs, `${id}.jsonl`), `${JSON.stringify({ ...original, kind: "header", runId: id, resumes: null, ...header })}\n`);
	// An old journal without process data and without an ended event is not followed.
	const oldId = newRunId("core.lectura");
	const { pid: _p, start: _s, ...noProcess } = original;
	write(oldId, { ...noProcess, pid: undefined, start: undefined });
	const oldModel = script(says("no se debe pedir"));
	const oldBench = bench(where, oldModel);
	const oldRefused = await textOf({ need: TASK, agent: READER, files: FILES, run: oldId }, oldBench.options());
	assert.equal(oldRefused.isError, true, oldRefused.text);
	assert.match(oldRefused.text, /no sé si sigue en marcha/);
	assert.equal(oldModel.seen.length, 0, "nobody was asked");
	// A link that cannot be read is unknown, never absent.
	writeFileSync(join(where.logs, `${target}.next`), "{no es un enlace");
	const badModel = script(says("no se debe pedir"));
	const badBench = bench(where, badModel);
	const badRefused = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, badBench.options());
	assert.equal(badRefused.isError, true, badRefused.text);
	assert.match(badRefused.text, /no sé si sigue en marcha/);
	assert.equal(badModel.seen.length, 0, "nobody was asked");
	// Same pid, another start: the original owner is gone and the pid was given to another process (Linux included).
	const reusedId = newRunId("core.lectura");
	const realStart = String(original.start ?? "");
	const changedStart = realStart.startsWith("linux:") ? realStart.replace(/:\d+$/, (one) => `:${Number(one.slice(1)) + 1}`) : new Date(Date.parse(realStart || "2020-01-01T00:00:00.000Z") - 60_000).toISOString();
	write(reusedId, { pid: process.pid, start: changedStart });
	const model = script(says("a vale 1 (src/a.ts:1)"));
	const b = bench(where, model);
	const result = await textOf({ need: TASK, agent: READER, files: FILES, run: reusedId }, b.options());
	assert.equal(result.isError, false, result.text);
	assert.equal(model.seen.length, 1);
});

test("finding 2: A can still be followed when B never took charge", async (t) => {
	const where = folder(t);
	const target = await interrupted(where);
	const noTake: CoreApiEngine = (input) => {
		const id = input.runId ?? newRunId(input.profile.alias);
		writeFileSync(join(where.logs, `${id}.jsonl`), `${JSON.stringify({ kind: "header", runId: id, resumes: input.request.sessionId })}\n`);
		const result = {
			runId: id,
			outcome: "cancelled",
			text: "Cancelado antes de hacerse cargo.",
			requested: input.request.alias,
			resolved: input.plan.destination,
			observed: { model: known("modelo-a") },
			started: false,
			account: null,
			accountPartial: false,
			evidence: [],
			durationMs: 5,
			notes: [],
			canFollow: true,
		};
		return { id, cancel: () => {}, done: Promise.resolve(result as CoreResult), snapshot: () => ({ lastActivityAt: 1, activity: [], signatures: [], account: null, reads: 0 }) };
	};
	const first = bench(where, script(says("no")), { engine: noTake });
	const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, first.options());
	assert.equal(refused.isError, true, refused.text);
	const model = script(says("a vale 1 (src/a.ts:1)"));
	const next = bench(where, model);
	const followed = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, next.options());
	assert.equal(followed.isError, false, followed.text);
	assert.equal(model.seen.length, 1);
});

test("finding 3: the stable task or session identity decides, not the screen", async (t) => {
	const where = folder(t);
	const target = await interrupted(where);
	const model = script(says("a vale 1 (src/a.ts:1)"));
	const otherScreen = bench(where, model);
	const followed = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, otherScreen.options({ parent: "poda-terminal:otro-turno:7" }));
	assert.equal(followed.isError, false, followed.text);
	assert.equal(model.seen.length, 1, "same session from another screen goes on");

	const byTaskModel = script(asks(call("read", { path: FILES[0] })), cut);
	const byTask = bench(where, byTaskModel);
	const started = await textOf({ need: TASK, agent: READER, files: FILES }, byTask.options({ taskId: "task-a", memory: undefined }));
	assert.equal(started.isError, true, started.text);
	const taskTarget = runIdOf(byTask.records);
	const wrongModel = script(says("no se debe pedir"));
	const wrong = bench(where, wrongModel);
	const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: taskTarget }, wrong.options({ taskId: "task-b", memory: undefined }));
	assert.equal(refused.isError, true, refused.text);
	assert.match(refused.text, /No puedo seguir esa ejecución/);
	assert.equal(wrongModel.seen.length, 0);
	const sameModel = script(says("a vale 1 (src/a.ts:1)"));
	const same = bench(where, sameModel);
	const ok = await textOf({ need: TASK, agent: READER, files: FILES, run: taskTarget }, same.options({ taskId: "task-a", parent: "poda-terminal:otra:3", memory: { recent: () => [], current: { cli: "claude", id: "s9" } } }));
	assert.equal(ok.isError, false, ok.text);
	assert.equal(sameModel.seen.length, 1, "same task from another session goes on");
});

test("finding 5: no tokens left does not offer to go on either", async (t) => {
	const where = folder(t);
	const model = script(says("Hasta aquí", { account: account(7500, 100) }));
	const b = bench(where, model, { agents: [profile({ limits: { ...CORE_LIMITS, maxTokens: 10_000, maxAnswerTokens: 3_000 } }), profile({ alias: OTHER, model: "modelo-b" })] });
	const result = await textOf({ need: TASK, agent: READER, files: FILES }, b.options());
	assert.match(result.text, /Hasta aquí/, result.text);
	assert.ok(!/to go on with this run/.test(result.text), result.text);
});

test("finding 10: a run cut in the child process goes on in another child process over local HTTP", async (t) => {
	const where = folder(t);
	let phase: "first" | "follow" = "first";
	let followTurns = 0;
	const usage = { prompt_tokens: 50, completion_tokens: 7, total_tokens: 57 };
	const answer = (response: import("node:http").ServerResponse, choice: object): void => {
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end([{ model: "modelo-a", choices: [choice] }, { choices: [], usage }].map((one) => `data: ${JSON.stringify(one)}\n\n`).join("") + "data: [DONE]\n\n");
	};
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			JSON.parse(Buffer.concat(chunks).toString("utf8"));
			// The first request really leaves and the provider cuts the connection before answering.
			if (phase === "first") {
				response.destroy();
				return;
			}
			if (followTurns++ === 0) return answer(response, { delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "read", arguments: "{\"path\":\"src/a.ts\"}" } }] }, finish_reason: "tool_calls" });
			answer(response, { delta: { content: "a vale 1 (src/a.ts:1)" }, finish_reason: "stop" });
		});
	});
	await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
	t.after(() => (server.closeAllConnections(), server.close()));
	const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
	const agents = [profile({ provider: { endpoint } }), profile({ alias: OTHER, model: "modelo-b", provider: { endpoint } })];
	const first = bench(where, script(says("no")), { agents, engine: childEngine({ journalDir: where.logs }) });
	const started = await textOf({ need: TASK, agent: READER, files: FILES }, first.options());
	assert.equal(started.isError, true, started.text);
	assert.match(started.text, /No hubo respuesta del proveedor|Se cortó la conexión con el proveedor/);
	const line = started.text.split("\n").find((one) => /to go on with this run/.test(one));
	assert.ok(line, started.text);
	const runId = runIdOf(first.records);
	assert.ok(line!.includes(runId), line!);
	const cutRun = readJournal(runId, where.logs)!;
	assert.deepEqual([cutRun.requests, cutRun.uncertain], [1, 1], "one request really left and stayed uncertain");
	const mentioned = new Set([...line!.matchAll(/`(need|agent|files|run)`/g)].map((one) => one[1]));
	const literal: Record<string, unknown> = {};
	if (mentioned.has("need")) literal.need = TASK;
	if (mentioned.has("agent")) literal.agent = READER;
	if (mentioned.has("files")) literal.files = FILES;
	if (mentioned.has("run")) literal.run = runId;
	phase = "follow";
	const second = bench(where, script(says("no")), { agents, engine: childEngine({ journalDir: where.logs }) });
	const followed = await textOf(literal, second.options());
	assert.equal(followed.isError, false, followed.text);
	assert.match(followed.text, /a vale 1 \(src\/a\.ts:1\)/);
	const nextId = runIdOf(second.records);
	assert.notEqual(nextId, runId);
	assert.equal(tookOver(nextId, where.logs, runId), true, "the second child took charge");
});


/** A real HTTP chat server on 127.0.0.1 that counts every request it receives. */
async function countedServer(
	onRequest: (body: unknown, response: import("node:http").ServerResponse) => void = (_body, response) => sseAnswer(response),
): Promise<{ readonly url: string; readonly count: () => number; readonly close: () => void }> {
	let count = 0;
	const answer = (response: import("node:http").ServerResponse, choice: object): void => {
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end([{ model: "modelo-a", choices: [choice] }, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 7, total_tokens: 57 } }].map((one) => `data: ${JSON.stringify(one)}\n\n`).join("") + "data: [DONE]\n\n");
	};
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			count += 1;
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
			onRequest(body, response);
		});
	});
	await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}/v1/chat/completions`,
		count: () => count,
		close: () => (server.closeAllConnections(), server.close()),
	};
}
function sseAnswer(response: import("node:http").ServerResponse, content = "a vale 1 (src/a.ts:1)"): void {
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end([{ model: "modelo-a", choices: [{ delta: { content }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 7, total_tokens: 57 } }].map((one) => `data: ${JSON.stringify(one)}\n\n`).join("") + "data: [DONE]\n\n");
}

interface GatedChild {
	readonly child: import("node:child_process").ChildProcess;
	readonly ready: Promise<void>;
	readonly go: () => void;
	readonly done: Promise<{ readonly runId: string; readonly outcome: string; readonly text: string; readonly started: boolean; readonly notes: readonly string[]; readonly evidence: readonly { readonly path: string; readonly from: number; readonly to: number }[] }>;
	readonly kill: () => void;
}
/** A real Node process that starts one API run only when both are told to go, so they race for the same journal. */
function gatedFollower(where: { readonly root: string; readonly logs: string }, endpoint: string, target: string): GatedChild {
	const api = new URL("../src/poda/core/api-engine.js", import.meta.url).href;
	const planner = new URL("../src/poda/core/planner.js", import.meta.url).href;
	const fakes = new URL("./poda-core-fakes.js", import.meta.url).href;
	const script = `import { apiEngine } from ${JSON.stringify(api)};
import { destinationOf } from ${JSON.stringify(planner)};
import { FAKE_KEY, profile } from ${JSON.stringify(fakes)};
const agent = profile({ provider: { endpoint: ${JSON.stringify(endpoint)} } });
console.log("READY");
process.stdin.once("data", async () => {
	const work = apiEngine({ journalDir: ${JSON.stringify(where.logs)} })({
		request: { alias: agent.alias, task: ${JSON.stringify(TASK)}, workingDir: ${JSON.stringify(where.root)}, files: [${JSON.stringify(join(where.root, "src", "a.ts"))}], sessionId: ${JSON.stringify(target)}, askedBy: "t", conversationId: "session:claude:s1" },
		plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
		profile: agent, key: FAKE_KEY, withdrawn: () => [],
	});
	const result = await work.done;
	console.log("RESULT:" + JSON.stringify({ runId: result.runId, outcome: result.outcome, text: result.text, started: result.started, notes: result.notes, evidence: result.evidence }));
	process.exit(0);
});`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	let out = "";
	let err = "";
	let markReady!: () => void;
	const ready = new Promise<void>((resolve, reject) => {
		markReady = resolve;
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			out += chunk;
			if (out.includes("READY\n")) markReady();
			if (err && out.includes("RESULT:")) return;
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => (err += chunk));
		child.once("error", reject);
		child.once("exit", (code) => {
			if (!out.includes("RESULT:")) reject(new Error(`child exited ${code}: ${err}`));
		});
	});
	const done = new Promise<GatedChild["done"] extends Promise<infer R> ? R : never>((resolve, reject) => {
		child.once("exit", (code) => {
			const found = /^RESULT:(.*)$/m.exec(out);
			if (!found) return reject(new Error(`child exited ${code}: ${err}`));
			resolve(JSON.parse(found[1]!) as GatedChild["done"] extends Promise<infer R> ? R : never);
		});
	});
	return { child, ready, go: () => child.stdin.write("go\n"), done, kill: () => child.kill() };
}

async function raceTwo(where: { readonly root: string; readonly logs: string }, endpoint: string, target: string): Promise<readonly [GatedChild["done"] extends Promise<infer R> ? R : never, GatedChild["done"] extends Promise<infer R> ? R : never]> {
	const one = gatedFollower(where, endpoint, target);
	const two = gatedFollower(where, endpoint, target);
	await Promise.all([one.ready, two.ready]);
	one.go();
	two.go();
	return Promise.all([one.done, two.done]);
}

test("three at once: the first dies after header, after publish, after taken or after request, and only one continuation exists", async (t) => {
	const inheritedMessages = (messages: readonly { readonly role: string; readonly content?: string; readonly calls?: readonly unknown[]; readonly tool_calls?: readonly unknown[] }[], label: string): void => {
		assert.ok(
			messages.some((one) => one.role === "assistant" && ((Array.isArray(one.calls) && one.calls.length > 0) || (Array.isArray(one.tool_calls) && one.tool_calls.length > 0))),
			`${label}: the inherited assistant tool call is in the messages the model receives`,
		);
		assert.ok(
			messages.some((one) => one.role === "tool" && typeof one.content === "string" && one.content.startsWith("src/a.ts:1-")),
			`${label}: the inherited tool result is in the messages the model receives`,
		);
	};
	const sameInheritance = (label: string, source: ReturnType<typeof readJournal>, next: ReturnType<typeof readJournal>, outcome: { readonly outcome: string; readonly text: string; readonly notes: readonly string[]; readonly evidence: readonly { readonly path: string; readonly from: number; readonly to: number }[] }): void => {
		assert.ok(source && next, `${label}: both journals can be read`);
		assert.equal(outcome.outcome, "finished", `${label}: ${outcome.text}`);
		assert.equal(next.requests, source.requests + 1, `${label}: requests inherited and counted once, plus its own`);
		assert.deepEqual([next.uncertain, next.uncertainTokens], [source.uncertain, source.uncertainTokens], `${label}: inherited uncertain spend is kept once`);
		assert.match(outcome.notes.join(" | "), /peticiones anteriores que quedaron sin respuesta y pudieron cobrarse.*: 1/, `${label}: the uncertain request is warned`);
		assert.deepEqual(outcome.evidence.map((one) => one.path), [FILES[0]], `${label}: inherited evidence is kept`);
		assert.match(outcome.text, /src\/a\.ts:1-/, `${label}: the inherited reading is part of the answer's evidence`);
	};
	for (const stage of ["header", "publish", "taken", "request"] as const) {
		const where = folder(t);
		let arrived: () => void = () => {};
		const requestIn = new Promise<void>((resolve) => (arrived = resolve));
		const bodies: Record<string, any>[] = [];
		let server: Awaited<ReturnType<typeof countedServer>> | null = stage === "request"
			? await countedServer((body) => {
					bodies.push(body as Record<string, any>);
					arrived();
				})
			: await countedServer((body, response) => {
					bodies.push(body as Record<string, any>);
					sseAnswer(response);
				});
		t.after(() => server?.close());
		const target = await interrupted(where, server.url);
		const original = JSON.parse(readFileSync(join(where.logs, `${target}.jsonl`), "utf8").split("\n")[0]!) as Record<string, unknown>;
		const earlier = readJournal(target, where.logs)!;
		const inheritedLines = readFileSync(join(where.logs, `${target}.jsonl`), "utf8")
			.trim()
			.split("\n")
			.slice(1)
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((one) => one.kind !== "ended")
			.map((one) => JSON.stringify(one))
			.join("\n");
		const second = newRunId(READER);
		const reservations = new URL("../src/poda/core/reservations.js", import.meta.url).href;
		const agents = [profile({ provider: { endpoint: server.url } }), profile({ alias: OTHER, model: "modelo-b", provider: { endpoint: server.url } })];
		if (stage === "request") {
			const dying = gatedFollower(where, server.url, target);
			await dying.ready;
			dying.go();
			await requestIn;
			const successorId = readFileSync(join(where.logs, `${target}.next`), "utf8").trim();
			const header = JSON.parse(readFileSync(join(where.logs, `${successorId}.jsonl`), "utf8").split("\n")[0]!) as { pid: number };
			assert.equal(header.pid, dying.child.pid, "the journal names the process that made the request");
			assert.equal(bodies.length, 1, "the dying successor's request left");
			inheritedMessages(bodies[0]!.messages, `${stage}: dying successor`);
			// It dies after its request left, with no answer and no ended event.
			void dying.done.catch(() => {});
			dying.kill();
			await new Promise<void>((resolve) => dying.child.once("exit", () => resolve()));
			// The next two attempts race for A; both must be refused in favour of the published one.
			const before = server.count();
			const [a, b] = await raceTwo(where, server.url, target);
			assert.equal(server.count(), before, "nobody else asked the provider");
			for (const result of [a, b]) {
				assert.equal(result.outcome, "refused", `${stage}: ${result.text}`);
				assert.match(result.text, /ya se siguió; sigue /, `${stage}: ${result.text}`);
				assert.ok(result.text.includes(successorId), `${stage}: ${result.text}`);
			}
			// Following the successor is valid, and its uncertain request is warned about.
			const followModel = script(says("a vale 1 (src/a.ts:1)"));
			const followAgent = agents[0]!;
			const followResult = await apiEngine({ provider: followModel.provider, journalDir: where.logs })({
				request: { alias: followAgent.alias, task: TASK, workingDir: where.root, files: [join(where.root, "src", "a.ts")], sessionId: successorId, askedBy: "t", conversationId: "session:claude:s1" },
				plan: { id: "p", destination: destinationOf(followAgent), tier: "normal", tierReason: "" },
				profile: followAgent, key: FAKE_KEY, withdrawn: () => [],
			}).done;
			assert.equal(followResult.outcome, "finished", `${stage}: ${followResult.text}`);
			assert.match(followResult.notes.join(" | "), /peticiones anteriores que quedaron sin respuesta y pudieron cobrarse.*: 2/);
			const nextId = followResult.runId;
			const nextRun = readJournal(nextId, where.logs)!;
			const successorRun = readJournal(successorId, where.logs)!;
			assert.equal(nextRun.requests, successorRun.requests + 1, "the successor's own request is counted once");
			assert.deepEqual([nextRun.uncertain, nextRun.uncertainTokens], [successorRun.uncertain, successorRun.uncertainTokens], "both uncertain requests are kept");
			assert.equal(nextRun.requests, 4, "two from the interrupted run plus one from the dying successor plus its own");
			inheritedMessages(followModel.seen[0]!.messages as any, `${stage}: successor followed`);
			assert.ok(followResult.evidence.some((one) => one.path === FILES[0]), "the inherited evidence is reported");
			server.close();
			server = null;
			continue;
		}
		const headerBase = {
			...original,
			kind: "header",
			runId: second,
			resumes: target,
			requests: earlier.requests,
			pending: earlier.uncertain,
			pendingTokens: earlier.uncertainTokens,
			read: earlier.read,
		};
		const stageScript = `import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownProcess, publishSuccessor } from ${JSON.stringify(reservations)};
const dir = ${JSON.stringify(where.logs)};
const id = ${JSON.stringify(second)};
const own = ownProcess();
const inherited = ${JSON.stringify(stage === "header" ? "" : inheritedLines)};
writeFileSync(join(dir, id + ".jsonl"), JSON.stringify({ ...${JSON.stringify(headerBase)}, pid: own.pid, start: own.start }) + "\\n" + (inherited ? inherited + "\\n" : ""));
${stage !== "header" ? `if (!publishSuccessor(dir, ${JSON.stringify(target)}, id).ok) process.exit(2);` : ""}
${stage === "taken" ? `appendFileSync(join(dir, id + ".jsonl"), JSON.stringify({ kind: "taken" }) + "\\n");` : ""}
`;
		await new Promise<void>((resolve, reject) => {
			const child = spawn(process.execPath, ["--input-type=module", "-e", stageScript], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
			let err = "";
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
			child.once("error", reject);
			child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`stage child exited ${code}: ${err}`))));
		});
		const [a, b] = await raceTwo(where, server.url, target);
		const winner = [a, b].find((one) => one.outcome !== "refused");
		const losers = [a, b].filter((one) => one.outcome === "refused");
		if (stage === "header") {
			assert.equal(winner?.outcome, "finished", `${stage}: ${a.text}\n---\n${b.text}`);
			assert.equal(losers.length, 1, `${stage}: exactly one continues`);
			assert.equal(server.count(), 1, `${stage}: exactly one request`);
			assert.equal(bodies.length, 1, `${stage}: one request body captured`);
			inheritedMessages(bodies[0]!.messages, `${stage}: winner`);
			sameInheritance(stage, readJournal(target, where.logs), readJournal(winner!.runId, where.logs), winner!);
			const published = readFileSync(join(where.logs, `${target}.next`), "utf8").trim();
			assert.equal(published, winner!.runId, "the one published successor is the one that asked");
			// The stale half B that died before publishing is not a back door to A.
			const backModel = script(says("no se debe pedir"));
			const back = bench(where, backModel, { agents });
			const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: second }, back.options());
			assert.equal(refused.isError, true, refused.text);
			assert.match(refused.text, /quedó a medias|ya se siguió|no sé si sigue en marcha/);
			assert.equal(backModel.seen.length, 0);
		} else {
			assert.equal(winner, undefined, `${stage}: ${a.text}\n---\n${b.text}`);
			assert.equal(losers.length, 2, `${stage}: both refused`);
			assert.equal(server.count(), 0, `${stage}: nobody asks the provider`);
			for (const one of losers) {
				assert.match(one.text, /ya se siguió; sigue /, `${stage}: ${one.text}`);
				assert.ok(one.text.includes(second), `${stage}: ${one.text}`);
			}
			assert.equal(readFileSync(join(where.logs, `${target}.next`), "utf8").trim(), second, "A has only the successor it published");
			// The successor itself keeps every inherited message, token, turn and evidence when followed.
			const nextModel = script(says("a vale 1 (src/a.ts:1)"));
			const nextAgent = agents[0]!;
			const nextResult = await apiEngine({ provider: nextModel.provider, journalDir: where.logs })({
				request: { alias: nextAgent.alias, task: TASK, workingDir: where.root, files: [join(where.root, "src", "a.ts")], sessionId: second, askedBy: "t", conversationId: "session:claude:s1" },
				plan: { id: "p", destination: destinationOf(nextAgent), tier: "normal", tierReason: "" },
				profile: nextAgent, key: FAKE_KEY, withdrawn: () => [],
			}).done;
			assert.equal(nextResult.outcome, "finished", `${stage}: ${nextResult.text}`);
			assert.equal(nextModel.seen.length, 1);
			inheritedMessages(nextModel.seen[0]!.messages as any, `${stage}: successor followed`);
			const followedRun = readJournal(nextResult.runId, where.logs)!;
			sameInheritance(stage, readJournal(second, where.logs), followedRun, {
				outcome: nextResult.outcome,
				text: nextResult.text,
				notes: nextResult.notes,
				evidence: nextResult.evidence,
			});
			assert.equal(followedRun.requests, 3, `${stage}: inherited requests counted once plus its own`);
			assert.equal(followedRun.uncertain, 1, `${stage}: the inherited uncertain request is still one`);
		}
		server.close();
	}
});

test("systematic: a real child killed in every gap leaves exactly one continuation and counts every request that left", async (t) => {
	for (const stage of ["header", "publish", "taken", "request"] as const) {
		const where = folder(t);
		let arrived: () => void = () => {};
		const requestIn = new Promise<void>((resolve) => (arrived = resolve));
		const bodies: Record<string, any>[] = [];
		const server = stage === "request"
			? await countedServer((body) => {
					bodies.push(body as Record<string, any>);
					arrived();
				})
			: await countedServer((body, response) => {
					bodies.push(body as Record<string, any>);
					sseAnswer(response);
				});
		t.after(() => server.close());
		const target = await interrupted(where, server.url);
		const aRun = readJournal(target, where.logs)!;
		const api = new URL("../src/poda/core/api-engine.js", import.meta.url).href;
		const planner = new URL("../src/poda/core/planner.js", import.meta.url).href;
		const fakes = new URL("./poda-core-fakes.js", import.meta.url).href;
		const childScript = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const stage = ${JSON.stringify(stage)};
const originalWrite = fs.writeSync;
const originalLink = fs.linkSync;
const gate = (label) => { originalWrite(1, label + "\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); };
const textOfWrite = (args) => {
	if (typeof args[1] === "string") return args[1];
	if (!Buffer.isBuffer(args[1])) return "";
	const offset = typeof args[2] === "number" ? args[2] : 0;
	const length = typeof args[3] === "number" ? args[3] : args[1].length - offset;
	return args[1].subarray(offset, offset + length).toString("utf8");
};
if (stage === "header") {
	fs.linkSync = (...args) => { gate("GATE"); return originalLink.apply(fs, args); };
}
if (stage === "publish" || stage === "taken") {
	fs.writeSync = (...args) => {
		const fd = args[0];
		const text = textOfWrite(args);
		if (typeof fd === "number" && fd > 2 && !text.includes('"kind":"header"')) {
			if (stage === "publish" && text.includes('"kind":"taken"')) gate("GATE");
			if (stage === "taken" && text.includes('"kind":"model_request"')) gate("GATE");
		}
		return originalWrite.apply(fs, args);
	};
}
syncBuiltinESMExports();
const { apiEngine } = await import(${JSON.stringify(api)});
const { destinationOf } = await import(${JSON.stringify(planner)});
const { FAKE_KEY, profile } = await import(${JSON.stringify(fakes)});
const agent = profile({ provider: { endpoint: ${JSON.stringify(server.url)} } });
originalWrite(1, "READY\\n");
process.stdin.once("data", async () => {
	const work = apiEngine({ journalDir: ${JSON.stringify(where.logs)} })({
		request: { alias: agent.alias, task: ${JSON.stringify(TASK)}, workingDir: ${JSON.stringify(where.root)}, files: [${JSON.stringify(join(where.root, "src", "a.ts"))}], sessionId: ${JSON.stringify(target)}, askedBy: "t", conversationId: "session:claude:s1" },
		plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
		profile: agent, key: FAKE_KEY, withdrawn: () => [],
	});
	const result = await work.done;
	originalWrite(1, "RESULT:" + JSON.stringify(result) + "\\n");
	process.exit(0);
});`;
		const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		let out = "";
		let childErr = "";
		let sawReady = false;
		let sawGate = false;
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => (childErr += chunk));
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			out += chunk;
			if (out.includes("READY\n")) sawReady = true;
			if (out.includes("GATE\n")) sawGate = true;
		});
		const wait = (check: () => boolean, label: string): Promise<void> =>
			new Promise((resolve, reject) => {
				const started = Date.now();
				const timer = setInterval(() => {
					if (check()) {
						clearInterval(timer);
						resolve();
					} else if (child.exitCode !== null || child.signalCode !== null) {
						clearInterval(timer);
						reject(new Error(`${label}: child exited early: ${childErr}`));
					} else if (Date.now() - started > 20_000) {
						clearInterval(timer);
						reject(new Error(`${label}: timed out: ${out} ${childErr}`));
					}
				}, 10);
			});
		await wait(() => sawReady, `${stage} ready`);
		child.stdin.write("go\n");
		if (stage === "request") await requestIn;
		else await wait(() => sawGate, `${stage} gate`);
		const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		child.kill();
		await exited;
		const linksBefore = readdirSync(where.logs).filter((name) => name.endsWith(".next"));
		if (stage === "header") {
			assert.equal(existsSync(join(where.logs, `${target}.next`)), false, `${stage}: nothing was published`);
			assert.equal(linksBefore.length, 0, `${stage}: no link exists`);
		} else {
			assert.equal(readFileSync(join(where.logs, `${target}.next`), "utf8").trim().length > 0, true, `${stage}: the link was published`);
			assert.equal(linksBefore.length, 1, `${stage}: exactly one link`);
		}
		assert.equal(server.count(), stage === "request" ? 1 : 0, `${stage}: the provider saw only what left before the kill`);
		if (stage === "request") {
			assert.equal(bodies.length, 1);
			assert.ok(bodies[0]!.messages.some((one: { role: string; content?: string }) => one.role === "tool" && String(one.content).startsWith("src/a.ts:1-")), `${stage}: inherited reading was in the request`);
		}
		const journals = readdirSync(where.logs).filter((name) => name.endsWith(".jsonl") && name !== `${target}.jsonl`);
		const bId = stage === "header" ? journals.map((name) => name.slice(0, -6))[0]! : readFileSync(join(where.logs, `${target}.next`), "utf8").trim();
		assert.ok(bId, `${stage}: the orphan or successor journal exists`);
		const bRun = readJournal(bId, where.logs)!;
		assert.ok(bRun, `${stage}: B is readable`);
		if (stage === "header") assert.equal(readJournalWhole(bId, where.logs).state, "ok", `${stage}: B is a whole orphan journal`);
		if (stage === "publish") assert.equal(bRun.hasTaken, false, `${stage}: no taken event`);
		if (stage === "taken") assert.deepEqual([bRun.hasTaken, bRun.requests], [true, aRun.requests], `${stage}: taken and no own request`);
		if (stage === "request") assert.deepEqual([bRun.hasTaken, bRun.requests], [true, aRun.requests + 1], `${stage}: taken and the request counted`);
		// Following what was already published before the crash is refused without asking the provider.
		if (stage !== "header") {
			const blockedModel = script(says("no se debe pedir"));
			const blockedAgents = [profile({ provider: { endpoint: server.url } }), profile({ alias: OTHER, model: "modelo-b", provider: { endpoint: server.url } })];
			const blocked = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, bench(where, blockedModel, { agents: blockedAgents }).options());
			assert.equal(blocked.isError, true, `${stage}: ${blocked.text}`);
			assert.match(blocked.text, /ya se siguió; sigue /, `${stage}: ${blocked.text}`);
			assert.equal(blockedModel.seen.length, 0);
		}
		const followTarget = stage === "header" ? target : bId;
		const nextModel = script(says("a vale 1 (src/a.ts:1)"));
		const follow = bench(where, nextModel, { agents: [profile({ provider: { endpoint: server.url } }), profile({ alias: OTHER, model: "modelo-b", provider: { endpoint: server.url } })] });
		const followed = await textOf({ need: TASK, agent: READER, files: FILES, run: followTarget }, follow.options());
		assert.equal(followed.isError, false, `${stage}: ${followed.text}`);
		assert.equal(nextModel.seen.length, 1, `${stage}: one local request`);
		assert.ok(nextModel.seen[0]!.messages.some((one) => one.role === "tool" && one.content.startsWith("src/a.ts:1-")), `${stage}: inherited reading reached the model`);
		const cId = runIdOf(follow.records);
		const cRun = readJournal(cId, where.logs)!;
		const providerSaw = server.count() + nextModel.seen.length;
		assert.ok(cRun.requests >= aRun.requests + providerSaw, `${stage}: counted requests (${cRun.requests}) cover every request the provider received (${aRun.requests} earlier + ${providerSaw})`);
		assert.equal(cRun.requests, aRun.requests + providerSaw, `${stage}: requests counted exactly once`);
		assert.equal(cRun.uncertain, aRun.uncertain + server.count(), `${stage}: uncertain requests kept once`);
		assert.ok(cRun.uncertainTokens >= aRun.uncertainTokens, `${stage}: uncertain tokens kept at least once`);
		const linksAfter = readdirSync(where.logs).filter((name) => name.endsWith(".next")).sort();
		if (stage === "header") {
			assert.deepEqual(linksAfter, [`${target}.next`], `${stage}: exactly the winner's link, the orphan B is ignored`);
			assert.equal(readFileSync(join(where.logs, `${target}.next`), "utf8").trim(), cId);
		} else {
			assert.deepEqual(linksAfter, [`${target}.next`, `${bId}.next`].sort(), `${stage}: one successor per run at most`);
			assert.equal(readFileSync(join(where.logs, `${target}.next`), "utf8").trim(), bId);
			assert.equal(readFileSync(join(where.logs, `${bId}.next`), "utf8").trim(), cId);
		}
	}
});

test("killing the parent while the child is alive leaves nobody else able to start that run", async (t) => {
	const where = folder(t);
	const runId = newRunId(READER);
	let arrived!: () => void;
	const waiting = new Promise<void>((resolve) => (arrived = resolve));
	const server = await countedServer((_body, response) => {
		arrived();
		t.after(() => response.destroy());
	});
	t.after(() => server.close());
	const api = new URL("../src/poda/core/api-engine.js", import.meta.url).href;
	const planner = new URL("../src/poda/core/planner.js", import.meta.url).href;
	const fakes = new URL("./poda-core-fakes.js", import.meta.url).href;
	const engineScript = `import { apiEngine } from ${JSON.stringify(api)};
import { destinationOf } from ${JSON.stringify(planner)};
import { FAKE_KEY, profile } from ${JSON.stringify(fakes)};
const agent = profile({ provider: { endpoint: ${JSON.stringify(server.url)} } });
const work = apiEngine({ journalDir: ${JSON.stringify(where.logs)} })({
	request: { alias: agent.alias, task: ${JSON.stringify(TASK)}, workingDir: ${JSON.stringify(where.root)}, files: [], sessionId: null, askedBy: "t", conversationId: "session:claude:s1" },
	plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
	profile: agent, key: FAKE_KEY, withdrawn: () => [],
	runId: ${JSON.stringify(runId)},
});
await work.done;`;
	const parentScript = `import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(engineScript)}], { stdio: "ignore", detached: true });
child.unref();
console.log("CHILD:" + child.pid);
setInterval(() => {}, 1000);`;
	const parent = spawn(process.execPath, ["--input-type=module", "-e", parentScript], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	let childPid = 0;
	t.after(() => {
		if (parent.exitCode === null) parent.kill();
	});
	let out = "";
	await new Promise<void>((resolve, reject) => {
		parent.stdout.setEncoding("utf8");
		parent.stdout.on("data", (chunk: string) => {
			out += chunk;
			const found = /CHILD:(\d+)/.exec(out);
			if (found) {
				childPid = Number(found[1]);
				resolve();
			}
		});
		parent.once("error", reject);
		parent.once("exit", (code) => { if (!out) reject(new Error(`parent exited ${code}`)); });
	});
	await waiting;
	assert.ok(childPid > 0);
	// The parent goes; the child that owns the run and its request stays alive.
	parent.kill();
	await new Promise<void>((resolve) => parent.once("exit", () => resolve()));
	t.after(() => {
		try {
			process.kill(childPid);
		} catch {
			// It already ended.
		}
	});
	const blockedModel = script(says("no se debe pedir"));
	const blocked = bench(where, blockedModel, { agents: [profile({ provider: { endpoint: server.url } }), profile({ alias: OTHER, model: "modelo-b", provider: { endpoint: server.url } })] });
	const refused = await textOf({ need: TASK, agent: READER, run: runId }, blocked.options());
	assert.equal(refused.isError, true, refused.text);
	assert.match(refused.text, /ya está en marcha|no sé si sigue en marcha/, refused.text);
	assert.equal(blockedModel.seen.length, 0, "nobody else asked the provider");
	assert.equal(server.count(), 1, "only the live child's request went out");
});


test("a chain A -> B -> C: following A names the last of the chain, and B is followed by C", async (t) => {
	const where = folder(t);
	const a = await interrupted(where);
	const modelB = script(asks(call("read", { path: FILES[0] }, "c2")), cut);
	const benchB = bench(where, modelB);
	const b = await textOf({ need: TASK, agent: READER, files: FILES, run: a }, benchB.options());
	assert.equal(b.isError, true, b.text);
	const bId = runIdOf(benchB.records);
	const modelC = script(asks(call("read", { path: FILES[0] }, "c3")), cut);
	const benchC = bench(where, modelC);
	const c = await textOf({ need: TASK, agent: READER, files: FILES, run: bId }, benchC.options());
	assert.equal(c.isError, true, c.text);
	const cId = runIdOf(benchC.records);
	assert.equal(readFileSync(join(where.logs, `${a}.next`), "utf8").trim(), bId);
	assert.equal(readFileSync(join(where.logs, `${bId}.next`), "utf8").trim(), cId);
	const modelD = script(says("a vale 1 (otra vez)"));
	const benchD = bench(where, modelD);
	const d = await textOf({ need: TASK, agent: READER, files: FILES, run: cId }, benchD.options());
	assert.equal(d.isError, false, d.text);
	const dId = runIdOf(benchD.records);
	assert.equal(readFileSync(join(where.logs, `${cId}.next`), "utf8").trim(), dId);
	const refusedModel = script(says("no se debe pedir"));
	const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: a }, bench(where, refusedModel).options());
	assert.equal(refused.isError, true, refused.text);
	assert.match(refused.text, /ya se siguió; sigue /, refused.text);
	assert.ok(refused.text.includes(dId), `the refusal names the last of the chain: ${refused.text}`);
	assert.equal(refusedModel.seen.length, 0);
	// Following any consumed run points at the end of the chain, and each link keeps its own immediate successor.
	const immediate = await textOf({ need: TASK, agent: READER, files: FILES, run: bId }, bench(where, script(says("no se debe pedir"))).options());
	assert.equal(immediate.isError, true, immediate.text);
	assert.match(immediate.text, /ya se siguió; sigue /, immediate.text);
	assert.ok(immediate.text.includes(dId), `the refusal names the last of the chain: ${immediate.text}`);
	assert.equal(readFileSync(join(where.logs, `${bId}.next`), "utf8").trim(), cId, "B keeps its immediate successor");
	assert.equal(readFileSync(join(where.logs, `${cId}.next`), "utf8").trim(), dId, "C keeps its immediate successor");
});

test("cancel during the request leaves an uncertain request that can be followed and is warned about", async (t) => {
	const where = folder(t);
	const agent = profile();
	let arrived!: () => void;
	const waiting = new Promise<void>((resolve) => (arrived = resolve));
	const provider = () => (request: ModelRequest): Promise<ModelAnswer> => {
		arrived();
		return new Promise((_resolve, reject) => {
			request.signal?.addEventListener("abort", () => reject(request.signal?.reason ?? new Error("abortado")));
		});
	};
	const run = apiEngine({ provider, journalDir: where.logs })({
		request: { alias: agent.alias, task: TASK, workingDir: where.root, files: [join(where.root, "src", "a.ts")], sessionId: null, askedBy: "t", conversationId: "session:claude:s1" },
		plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
		profile: agent,
		key: FAKE_KEY,
		withdrawn: () => [],
	});
	await waiting;
	run.cancel();
	const stopped = await run.done;
	assert.equal(stopped.outcome, "cancelled");
	assert.match(stopped.text, /pudo cobrarse/);
	assert.equal(stopped.canFollow, true);
	const model = script(says("a vale 1 (src/a.ts:1)"));
	const followed = await textOf({ need: TASK, agent: READER, files: FILES, run: stopped.runId }, bench(where, model).options());
	assert.equal(followed.isError, false, followed.text);
	assert.equal(model.seen.length, 1);
	assert.match(followed.text, /peticiones anteriores que quedaron sin respuesta y pudieron cobrarse.*: 1/);
});

test("cancelling a continuation immediately, before it prepares or publishes, leaves the run free to follow and asks nobody", async (t) => {
	for (const [label, firstModel] of [
		["zero answers", script(cut)],
		["answers without tools", script(says("texto sin herramientas", { finish: "length" }))],
	] as const) {
		const where = folder(t);
		const agent = profile();
		const first = bench(where, firstModel);
		await textOf({ need: TASK, agent: READER, files: FILES }, first.options());
		const target = runIdOf(first.records);
		assert.ok(readJournal(target, where.logs), `${label}: the cut run has a readable journal`);
		const none = script(says("no se debe pedir"));
		const run = apiEngine({ provider: none.provider, journalDir: where.logs })({
			request: { alias: agent.alias, task: TASK, workingDir: where.root, files: [join(where.root, "src", "a.ts")], sessionId: target, askedBy: "t", conversationId: "session:claude:s1" },
			plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
			profile: agent,
			key: FAKE_KEY,
			withdrawn: () => [],
		});
		run.cancel();
		const stopped = await run.done;
		assert.equal(stopped.outcome, "cancelled", `${label}: ${stopped.text}`);
		assert.equal(stopped.started, false, `${label}: nothing started`);
		assert.equal(none.seen.length, 0, `${label}: cancelling before publishing asks nobody`);
		assert.equal(existsSync(join(where.logs, `${target}.next`)), false, `${label}: no successor was published`);
		const model = script(says("a vale 1 (src/a.ts:1)"));
		const followed = await textOf({ need: TASK, agent: READER, files: FILES, run: target }, bench(where, model).options());
		assert.equal(followed.isError, false, `${label}: ${followed.text}`);
		assert.equal(model.seen.length, 1, `${label}: the cut run was still free to follow`);
	}
});

test("a journal or link that cannot be read, or a link that cannot be published, is refused with zero requests", async (t) => {
	// Interior corruption, a damaged line with its newline, is refused and not treated as absent.
	{
		const where = folder(t);
		const a = await interrupted(where);
		const path = join(where.logs, `${a}.jsonl`);
		writeFileSync(path, `${readFileSync(path, "utf8")}{"kind":"model_request"}\n`);
		const model = script(says("no se debe pedir"));
		const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: a }, bench(where, model).options());
		assert.equal(refused.isError, true, refused.text);
		assert.match(refused.text, /no sé si sigue en marcha \(una línea del diario no tiene todos sus datos\)/);
		assert.equal(model.seen.length, 0);
	}
	// A link that cannot be read is unknown, never absent.
	{
		const where = folder(t);
		const a = await interrupted(where);
		mkdirSync(join(where.logs, `${a}.next`));
		const model = script(says("no se debe pedir"));
		const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: a }, bench(where, model).options());
		assert.equal(refused.isError, true, refused.text);
		assert.match(refused.text, /no sé si sigue en marcha \(el enlace de la continuación no se puede leer\)/);
		assert.equal(model.seen.length, 0);
	}
	// A truncated link says no valid run, never absent.
	{
		const where = folder(t);
		const a = await interrupted(where);
		writeFileSync(join(where.logs, `${a}.next`), "CORE-2026");
		const model = script(says("no se debe pedir"));
		const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: a }, bench(where, model).options());
		assert.equal(refused.isError, true, refused.text);
		assert.match(refused.text, /no sé si sigue en marcha \(el enlace de la continuación no dice una ejecución válida\)/);
		assert.equal(model.seen.length, 0);
	}
	// Publishing fails closed: a folder that is a file, and a target that is a directory, publish nothing.
	{
		const where = folder(t);
		const a = await interrupted(where);
		const b = newRunId(READER);
		const notFolder = join(where.logs, "..", "no-es-carpeta");
		writeFileSync(notFolder, "x");
		const one = publishSuccessor(notFolder, a, b);
		assert.equal(one.ok, false);
		assert.equal(readFileSync(notFolder, "utf8"), "x");
		mkdirSync(join(where.logs, `${a}.next`), { recursive: true });
		const two = publishSuccessor(where.logs, a, b);
		assert.equal(two.ok, false);
		assert.equal(statSync(join(where.logs, `${a}.next`)).isDirectory(), true, "still the directory, no published link");
	}
	// The filesystem refuses hard links (ENOTSUP): zero requests, a clear reason, no link, and the run stays free to follow.
	{
		const where = folder(t);
		const a = await interrupted(where);
		const originalLink = fs.linkSync;
		(fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = (() => {
			throw Object.assign(new Error("hard links not supported"), { code: "ENOTSUP" });
		}) as typeof fs.linkSync;
		syncBuiltinESMExports();
		try {
			const model = script(says("no se debe pedir"));
			const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: a }, bench(where, model).options());
			assert.equal(refused.isError, true, refused.text);
			assert.match(refused.text, /No puedo seguir esa ejecución: no se pudo publicar la continuación \(el disco no dejó crear el enlace\)\./, refused.text);
			assert.equal(model.seen.length, 0, "no request leaves when the link cannot be published");
			assert.equal(existsSync(join(where.logs, `${a}.next`)), false, "nothing was published");
		} finally {
			(fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = originalLink;
			syncBuiltinESMExports();
		}
		const model = script(says("a vale 1 (src/a.ts:1)"));
		const followed = await textOf({ need: TASK, agent: READER, files: FILES, run: a }, bench(where, model).options());
		assert.equal(followed.isError, false, followed.text);
		assert.equal(model.seen.length, 1, "the orphan journal left behind does not consume the run");
	}
});

test("the old lock format and a continuation without its request count are refused saying why", async (t) => {
	// The never-released A.lock format is refused with its reason and zero requests.
	{
		const where = folder(t);
		const a = await interrupted(where);
		writeFileSync(join(where.logs, `${a}.lock`), JSON.stringify({ kind: "lock", consumed: null, next: null }));
		const model = script(says("no se debe pedir"));
		const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: a }, bench(where, model).options());
		assert.equal(refused.isError, true, refused.text);
		assert.match(refused.text, /formato antiguo de reserva \(A\.lock\), que nunca se publicó y no se puede seguir/, refused.text);
		assert.equal(model.seen.length, 0);
	}
	// A continuation header without the count of requests of the chain is unreadable, with a reason.
	{
		const where = folder(t);
		const a = await interrupted(where);
		const original = JSON.parse(readFileSync(join(where.logs, `${a}.jsonl`), "utf8").split("\n")[0]!) as Record<string, unknown>;
		const b = newRunId(READER);
		const { requests: _requests, ...withoutRequests } = original;
		writeFileSync(join(where.logs, `${b}.jsonl`), `${JSON.stringify({ ...withoutRequests, kind: "header", runId: b, resumes: a })}\n`);
		const whole = readJournalWhole(b, where.logs);
		assert.equal(whole.state, "unreadable");
		assert.match(whole.state === "unreadable" ? whole.why ?? "" : "", /la continuación no dice cuántas peticiones llevaba la cadena/);
		const model = script(says("no se debe pedir"));
		const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: b }, bench(where, model).options());
		assert.equal(refused.isError, true, refused.text);
		assert.match(refused.text, /no sé si sigue en marcha \(la continuación no dice cuántas peticiones llevaba la cadena\)/, refused.text);
		assert.equal(model.seen.length, 0);
	}
});

test("maxTurns counts the requests of the chain: one uncertain request spends the only turn", async (t) => {
	const where = folder(t);
	const agents = [profile({ limits: { ...CORE_LIMITS, maxTurns: 2 } }), profile({ alias: OTHER, model: "modelo-b" })];
	const firstBench = bench(where, script(asks(call("read", { path: FILES[0] }, "c1")), cut), { agents });
	const first = await textOf({ need: TASK, agent: READER, files: FILES }, firstBench.options());
	assert.equal(first.isError, true, first.text);
	const a = runIdOf(firstBench.records);
	assert.equal(readJournal(a, where.logs)!.requests, 2, "one tool request and the concluding one that was cut");
	const model = script(says("no se debe pedir"));
	const refused = await textOf({ need: TASK, agent: READER, files: FILES, run: a }, bench(where, model, { agents }).options());
	assert.equal(refused.isError, true, refused.text);
	assert.match(refused.text, /no queda margen ni para una petición de cierre/);
	assert.equal(model.seen.length, 0);
});

test("public messages are kept byte for byte without compaction: task, model words and refusals", async (t) => {
	const where = folder(t);
	const task = "Mira [esto] \u202e y di \"hola\" \\ línea\r\nsegunda";
	const words = "  Respuesta [con] \u202e y acentos: ñ \\ fin\r\ncon cola  \n";
	const model = script(asks(call("read", { path: "src/a.ts" }, "c1")), says(words));
	const b = bench(where, model);
	const done = await textOf({ need: task, agent: READER }, b.options());
	assert.equal(done.isError, false, done.text);
	assert.equal(model.seen.length, 2);
	assert.equal(model.seen[0]!.messages[1]!.content, task, "the task reaches the model unchanged");
	const lines = readFileSync(join(where.logs, `${runIdOf(b.records)}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
	const answer = lines.filter((one) => one.kind === "model_answer" && one.answer).at(-1);
	assert.equal(answer!.answer.text, words, "the model words are in the journal unchanged");
	const body = done.text.split("\n\n").slice(1).join("\n\n");
	assert.ok(body.startsWith(`${words}\n\n`), "the model words are in the response unchanged");
	// A refusal is exact and names the run.
	const againModel = script(says("no"));
	const again = await textOf({ need: task, agent: READER, run: runIdOf(b.records) }, bench(where, againModel).options());
	assert.equal(againModel.seen.length, 0);
	const refusal = again.text.split("\n\n").slice(1).join("\n\n");
	assert.equal(refusal, "Esa ejecución ya terminó: no hay nada que seguir.");
});
