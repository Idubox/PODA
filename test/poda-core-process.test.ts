/** PODA Core in a process of its own: the same engine, and what happens when that process does not do what it should. No provider is asked. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CORE_LIMITS, CORE_PLAN_LIMITS, readCoreConfig, type CoreLimits } from "../src/poda/core/config.js";
import type { CoreEvent, CoreRun } from "../src/poda/core/contract.js";
import { childEngine, childEnv, childPlans, type CoreHostDeps } from "../src/poda/core/host.js";
import { askedOf, newRunId } from "../src/poda/core/journal.js";
import { Places } from "../src/poda/core/places.js";
import { readPlan } from "../src/poda/core/plan-spec.js";
import { destinationOf } from "../src/poda/core/planner.js";
import { coreReply, withPodaCore } from "../src/poda/core/port.js";
import { withdrawnFrom, type RunOrder } from "../src/poda/core/worker.js";
import { killChildTreeAsync } from "../src/poda/terminal/process-kill.js";
import { filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";
import { applySources, fileScope } from "../src/poda/terminal/task-sources.js";
import { configOf, FAKE_KEY, fakeEngine, fakePort, KEY_ENV, profile } from "./poda-core-fakes.js";

const WORKER = fileURLToPath(new URL("../src/poda/core/worker.js", import.meta.url));

function folder(t: TestContext): { readonly root: string; readonly logs: string; readonly base: string } {
	const base = mkdtempSync(join(tmpdir(), "poda-core-process-"));
	t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const root = join(base, "proyecto");
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
	return { root, logs: join(base, "logs"), base };
}
type Handler = (body: Record<string, any>, response: ServerResponse) => void;
async function serve(t: TestContext, handler: Handler): Promise<string> {
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => handler(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>, response));
	});
	await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
	t.after(() => (server.closeAllConnections(), server.close()));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
}
const USAGE = { prompt_tokens: 50, completion_tokens: 7, total_tokens: 57 };
const answer = (response: ServerResponse, choice: object): void => {
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end([{ model: "modelo-a", choices: [choice] }, { choices: [], usage: USAGE }].map((one) => `data: ${JSON.stringify(one)}\n\n`).join("") + "data: [DONE]\n\n");
};
/** It reads the only file, and then says where it is. */
const reads: Handler = (body, response) =>
	body.tools && !body.messages.some((one: { role: string }) => one.role === "tool")
		? answer(response, { delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "read", arguments: "{\"path\":\"src/a.ts\"}" } }] }, finish_reason: "tool_calls" })
		: answer(response, { delta: { content: "a vale 1 (src/a.ts:1)" }, finish_reason: "stop" });

const agentAt = (endpoint: string, limits: Partial<CoreLimits> = {}) => profile({ provider: { endpoint }, limits: { ...CORE_LIMITS, ...limits } });
function start(where: { readonly root: string; readonly logs: string }, endpoint: string, deps: CoreHostDeps = {}, limits: Partial<CoreLimits> = {}, onEvent?: (event: CoreEvent) => void): CoreRun {
	const agent = agentAt(endpoint, limits);
	return childEngine({ journalDir: where.logs, ...deps })({
		request: { alias: agent.alias, task: "cuánto vale a", workingDir: where.root, files: [], sessionId: null, askedBy: "t" },
		plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
		profile: agent,
		key: FAKE_KEY,
		withdrawn: () => [],
		...(onEvent ? { onEvent } : {}),
	});
}
/** Another program in the place of the worker. `order` and `say` are given to it. */
function program(where: { readonly base: string }, body: string): string {
	const path = join(where.base, `otro-${Math.random().toString(36).slice(2)}.mjs`);
	writeFileSync(path, `let text = "";\nconst say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");\nconst snapshot = { lastActivityAt: 1, activity: [], signatures: [], account: null, reads: 0 };\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (chunk) => { text += chunk; if (!text.includes("\\n") || globalThis.went) return; globalThis.went = true; const { order } = JSON.parse(text.split("\\n")[0]); go(order); });\nfunction go(order) {\n${body}\n}\n`);
	return path;
}
const REQUEST = `say({ event: { kind: "model_request", request: "r", turn: 1, concluding: false, tokens: 10 }, snapshot });`;

test("process: the same work is done in a child, step by step, and leaves the same record", async (t) => {
	const where = folder(t);
	const events: string[] = [];
	const run = start(where, await serve(t, reads), {}, {}, (event) => events.push(event.kind));
	const result = await run.done;
	assert.equal(result.outcome, "finished", result.text);
	assert.match(result.text, /a vale 1 \(src\/a\.ts:1\)[^]*Leído de verdad.*src\/a\.ts:1/);
	assert.deepEqual([result.runId, result.account?.inputTotal, result.accountPartial], [run.id, 100, false]);
	assert.deepEqual(events, ["started", "model_request", "model_answer", "tool_requested", "tool_done", "model_request", "model_answer", "ended"]);
	assert.deepEqual([run.snapshot().reads, run.snapshot().activity.length], [1, 1]);
	const log = readFileSync(result.logPath!, "utf8");
	assert.match(log, /"kind":"ended","outcome":"finished"/);
	assert.ok(!`${log}${JSON.stringify(result)}`.includes(FAKE_KEY));
});

test("process: the key goes in no argument nor variable, and no other key of the user goes at all", async (t) => {
	const where = folder(t);
	process.env.PODA_CORE_OTRA_CLAVE = "otra-clave-del-usuario";
	t.after(() => delete process.env.PODA_CORE_OTRA_CLAVE);
	const worker = program(where, `say({ result: { runId: order.runId, outcome: "finished", text: JSON.stringify({ pid: process.pid, key: order.key.length, argv: process.argv, env: process.env, exec: process.execArgv }), requested: "", resolved: order.plan.destination, observed: { model: { known: false, why: "" } }, started: true, account: null, accountPartial: false, evidence: [], durationMs: 1, notes: [] } }); process.stdin.on("end", () => process.exit(0));`);
	const result = await start(where, "http://127.0.0.1:1/v1", { worker }).done;
	const seen = JSON.parse(result.text) as { pid: number; key: number; argv: string[]; env: Record<string, string>; exec: string[] };
	assert.notEqual(seen.pid, process.pid);
	assert.equal(seen.key, FAKE_KEY.length);
	assert.ok(!JSON.stringify([seen.argv, seen.env, seen.exec]).includes(FAKE_KEY));
	assert.ok(!("PODA_CORE_OTRA_CLAVE" in seen.env));
	assert.match(seen.exec.join(), /max-old-space-size/);
	assert.deepEqual(Object.keys(childEnv({ Path: "x", NODE_OPTIONS: "--inspect", OPENAI_API_KEY: "x", IDU_HOME: "y" })), ["Path", "IDU_HOME"]);
});

test("process: a stop is heard in the middle of a request, and written down by the child itself", async (t) => {
	const where = folder(t);
	const run = start(where, await serve(t, () => setTimeout(() => run.cancel(), 50)));
	const result = await run.done;
	assert.deepEqual([result.outcome, result.started, result.accountPartial], ["cancelled", true, true]);
	assert.match(result.text, /pudo cobrarse/);
	assert.match(readFileSync(result.logPath!, "utf8"), /"kind":"ended","outcome":"cancelled"/);
	assert.equal(coreReply(result, "m").stop, "stopped");
});

test("process: one that hears nothing is ended from outside, and meanwhile this process goes on", async (t) => {
	const where = folder(t);
	const worker = program(where, `${REQUEST} setTimeout(() => { for (;;); }, 50);`);
	let beats = 0;
	const beat = setInterval(() => (beats += 1), 20);
	t.after(() => clearInterval(beat));
	const run = start(where, "http://127.0.0.1:1/v1", { worker, stopMs: 300 }, {}, (event) => void (event.kind === "model_request" && setTimeout(() => run.cancel(), 200)));
	const result = await run.done;
	assert.deepEqual([result.outcome, result.accountPartial, result.unconfirmed], ["cancelled", true, undefined], result.text);
	assert.match(result.text, /Tuve que cerrar su proceso[^]*pudo cobrarse/);
	assert.ok(beats >= 3, `${beats}`);
	// Its own clock does not ring either.
	const late = await start(where, "http://127.0.0.1:1/v1", { worker, lateMs: 5_000 }, { maxMs: 100 }).done;
	assert.deepEqual([late.outcome, late.limit, late.errorClass], ["uncertain", "time", "EXECUTION_TIMEOUT"]);
});

test("process: one that dies says so, whether something may have been charged, and never that it finished", async (t) => {
	const where = folder(t);
	const before = await start(where, "http://127.0.0.1:1/v1", { worker: program(where, "throw new Error('fallo inventado');") }).done;
	assert.deepEqual([before.outcome, before.started, coreReply(before, "m").outcome], ["failed", false, "not_started"]);
	assert.match(before.text, /terminó sin dar su respuesta \(1\)\. .*fallo inventado/);
	const during = await start(where, "http://127.0.0.1:1/v1", { worker: program(where, `${REQUEST} setTimeout(() => process.exit(7), 50);`) }).done;
	assert.deepEqual([during.outcome, during.started, during.accountPartial], ["uncertain", true, true]);
	assert.match(during.text, /\(7\)\. Lo que estaba pedido pudo cobrarse/);
	// Of another run, or no answer at all.
	const other = await start(where, "http://127.0.0.1:1/v1", { worker: program(where, `console.log("hola"); say({ result: { runId: "otra", outcome: "finished", text: "falso" } }); process.exit(0);`) }).done;
	assert.equal(other.outcome, "failed");
	assert.ok(!other.text.includes("falso"));
});

/** A result with all that it has to have. `more`: other fields, as they are written in the program. */
const GOOD = (more: string) => `say({ result: { runId: order.runId, outcome: "finished", text: "hecho", observed: { model: { known: true, value: "modelo-a" } }, started: true, account: null, accountPartial: false, evidence: [], durationMs: 1, notes: [], ${more} } });`;

test("process: nothing that it says is used as it comes, nor takes this process down", async (t) => {
	const where = folder(t);
	const strange = [`{ event: null, snapshot: { ...snapshot, reads: 9, account: { newInput: 1, inputTotal: 1, cacheRead: 0, cacheWrite: 0, outputVisible: 1, reasoning: 0 } } }`, `null`, `7`, `[]`, `{}`, `{ event: 3, snapshot: 7 }`, `{ event: null, snapshot: { activity: 1 } }`, `{ result: null }`, `{ result: { runId: order.runId, outcome: "finished" } }`, `{ result: { runId: order.runId, outcome: "otro", text: "", notes: 1 } }`];
	const worker = program(where, `for (const one of [${strange.join(", ")}]) say(one); ${GOOD(`text: "hecho con " + order.key, notes: [order.key], partial: 7, requested: "otro", logPath: "C:/otro.jsonl"`)} process.stdin.on("end", () => process.exit(0));`);
	const run = start(where, "http://127.0.0.1:1/v1", { worker }, {}, () => {
		throw new Error("fallo inventado de quien mira");
	});
	const result = await run.done;
	assert.deepEqual([result.outcome, result.text, result.notes, result.requested, result.logPath, result.partial], ["finished", "hecho con [REDACTED]", ["[REDACTED]"], "core.lectura", undefined, undefined]);
	assert.equal(result.resolved.alias, "core.lectura");
	assert.deepEqual([run.snapshot().activity, run.snapshot().reads], [[], 0]);
	const broken = await start(where, "http://127.0.0.1:1/v1", { worker: program(where, `process.stderr.write("x".repeat(7_980) + "\\nError: " + order.key + "\\n", () => process.exit(1));`) }).done;
	assert.equal(broken.outcome, "failed");
	assert.ok(!broken.text.includes(FAKE_KEY.slice(0, 6)), broken.text);
});

test("process: what had left is known by its record, when it could not say it", async (t) => {
	const where = folder(t);
	mkdirSync(where.logs);
	const record = (id: string, ...entries: readonly object[]): void => writeFileSync(join(where.logs, `${id}.jsonl`), entries.map((one) => `${JSON.stringify(one)}\n`).join(""));
	const write = `const fs = process.getBuiltinModule("node:fs"); fs.writeFileSync(order.journalDir + "/" + order.runId + ".jsonl", '{"kind":"model_request","request":"r","tokens":10}\\n'); process.exit(3);`;
	const result = await start(where, "http://127.0.0.1:1/v1", { worker: program(where, write) }).done;
	assert.deepEqual([result.outcome, result.started, result.accountPartial], ["uncertain", true, true], result.text);
	const [plan, step, other] = ["core.plan", "core.lectura", "core.otro"].map((alias) => newRunId(alias)) as [string, string, string];
	record(plan, { kind: "plan" }, { kind: "step_started", step: "uno", runId: step }, { kind: "step_started", step: "dos", runId: other });
	assert.deepEqual(askedOf(plan, where.logs), { asked: false, waiting: false }, "its steps had not begun");
	const runHeader = (id: string) => ({ kind: "header", version: 2, runId: id, resumes: null, revision: "r", task: "t", workingDir: "w", pending: 0, pendingTokens: 0, read: [], requests: 0 });
	record(step, runHeader(step), { kind: "model_request", request: "a", turn: 1, concluding: false, tokens: 10 }, { kind: "model_answer", request: "a", account: null, servedModel: { known: false, why: "" }, tokens: 10, answer: { text: "", calls: [] } });
	assert.deepEqual(askedOf(plan, where.logs), { asked: true, waiting: false });
	record(other, runHeader(other), { kind: "model_request", request: "b", turn: 1, concluding: false, tokens: 10 }, { kind: "model_failed", request: "b", uncertain: true });
	assert.deepEqual(askedOf(plan, where.logs), { asked: true, waiting: true });
	assert.equal(askedOf(newRunId("core.lectura"), where.logs), null);
	record(step, runHeader(step));
	record(other, runHeader(other));
	assert.deepEqual(askedOf(plan, where.logs), { asked: false, waiting: false }, "a step has no steps");
	writeFileSync(join(where.logs, `${other}.jsonl`), `{"kind":"model_requ\n{"kind":"limit"}\n`);
	assert.deepEqual(askedOf(plan, where.logs), { asked: true, waiting: true }, "a line of it is broken");
	rmSync(join(where.logs, `${other}.jsonl`));
	mkdirSync(join(where.logs, `${other}.jsonl`));
	assert.deepEqual(askedOf(plan, where.logs), { asked: true, waiting: true }, "it is there, and cannot be read");
});

test("process: one that answers and does not leave is not taken for finished, and keeps its place until it is gone", async (t) => {
	const where = folder(t);
	const agent = agentAt("http://127.0.0.1:1/v1", { maxAtOnce: 1 });
	const worker = program(where, `${GOOD("")} setInterval(() => {}, 1_000);`);
	let tries = 0;
	const engine = childEngine({ journalDir: where.logs, worker, leaveMs: 100, end: async (child) => (++tries === 1 ? false : killChildTreeAsync(child)) });
	const port = withPodaCore(fakePort(), { engine, config: () => configOf(agent), env: { [KEY_ENV]: FAKE_KEY } });
	const send = () => {
		port.resolveProfile!({ slot: agent.alias, task: "x", files: [], workingDir: where.root });
		return port.send({ slot: agent.alias, text: "x", sessionId: null, clean: true, workingDir: where.root, onProgress: () => {} });
	};
	const call = send();
	const reply = await call.done;
	assert.deepEqual([reply.ok, reply.outcome, reply.stop, reply.text], [false, "unknown", "unconfirmed", "hecho"]);
	assert.match((await send().done).text, /ya tiene 1 trabajos en marcha/);
	assert.deepEqual(await call.retryStop!(), { outcome: "stopped" });
	const next = send();
	assert.equal((await next.done).text, "hecho", "its place is free again");
	assert.equal(tries, 3);
});

test("process: a source taken away while it works stops it, also when the tasks are kept in another folder", async (t) => {
	const where = folder(t);
	const before = process.env.PODA_LEARNING_DIR;
	process.env.PODA_LEARNING_DIR = join(where.base, "otra-carpeta");
	t.after(() => void (before === undefined ? delete process.env.PODA_LEARNING_DIR : (process.env.PODA_LEARNING_DIR = before)));
	const store = filePodaTaskStore(where.root);
	const { id } = store.startTask({ brief: "mira a" }).task!;
	const scope = fileScope(realpathSync(join(where.root, "src", "a.ts")));
	assert.ok(applySources(store, id, { grant: [{ scope, label: "a.ts" }] }));
	let requests = 0;
	const endpoint = await serve(t, (body, response) => {
		if (++requests === 2) assert.ok(applySources(store, id, { revoke: [scope] }));
		reads(body, response);
	});
	const task = { id, workingDir: where.root };
	const result = await start(where, endpoint, { task }).done;
	assert.deepEqual([result.outcome, requests], ["incomplete", 2], result.text);
	assert.match(result.text, /retiró src\/a\.ts mientras trabajaba/);
	assert.ok(!result.text.includes("a vale 1"));
});

test("a key is neither a variable of the system nor so short that it could not be hidden", (t) => {
	const where = folder(t);
	const path = join(where.base, "poda-core.json");
	writeFileSync(path, JSON.stringify({ enabled: true, providers: { p: { endpoint: "https://api.invalid/v1", keyEnv: "LANG" } }, agents: { "core.lectura": { provider: "p", model: "m" } } }));
	const config = readCoreConfig(path);
	assert.match(config.state === "invalid" ? config.why : "", /variable del sistema/);
	const port = withPodaCore(fakePort(), { engine: fakeEngine("finished").engine, config: () => configOf(profile()), env: { [KEY_ENV]: "abc" } });
	assert.match((port.resolveProfile!({ slot: "core.lectura", task: "x", files: [], workingDir: where.root }) as { error: string }).error, /demasiado corta/);
});

test("process: when whoever started it goes away, it stops what it had asked for, writes it down and leaves", async (t) => {
	const where = folder(t);
	let asked: () => void = () => {};
	const request = new Promise<void>((resolve) => (asked = resolve));
	const agent = agentAt(await serve(t, () => asked()));
	const order: RunOrder = { kind: "run", runId: newRunId(agent.alias), journalDir: where.logs, task: null, request: { alias: agent.alias, task: "x", workingDir: where.root, files: [], sessionId: null, askedBy: "t" }, plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" }, profile: agent, key: FAKE_KEY };
	const child = spawn(process.execPath, [WORKER], { env: childEnv(), stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
	const left = new Promise<number | null>((resolve) => child.once("exit", resolve));
	child.stdin.write(`${JSON.stringify({ order })}\n`);
	assert.equal(await Promise.race([request.then(() => "asked"), left]), "asked");
	child.stdin.end();
	assert.equal(await left, 0);
	const log = join(where.logs, `${order.runId}.jsonl`);
	assert.ok(existsSync(log));
	assert.match(readFileSync(log, "utf8"), /"kind":"model_request"[^]*"kind":"ended","outcome":"cancelled"/);
});

test("process: what the user took away is read from the task, and one that cannot be read stops the agent", async (t) => {
	const where = folder(t);
	assert.deepEqual(withdrawnFrom(null)(), []);
	assert.equal(withdrawnFrom({ id: "no-existe", workingDir: where.root })(), null);
	let requests = 0;
	const endpoint = await serve(t, (body, response) => (requests++, reads(body, response)));
	const result = await start(where, endpoint, { task: { id: "no-existe", workingDir: where.root } }).done;
	assert.deepEqual([result.outcome, requests], ["incomplete", 0]);
	assert.match(result.text, /no puede leer ahora la tarea/);
});

test("process: a whole plan works in one child, and its places are counted with those of the others", async (t) => {
	const where = folder(t);
	let now = 0;
	let together = 0;
	const agent = agentAt(await serve(t, (body, response) => {
		together = Math.max(together, ++now);
		response.once("finish", () => (now -= 1));
		setTimeout(() => reads(body, response), 60);
	}));
	const asked = [{ id: "uno", agent: agent.alias, need: "mira a" }, { id: "dos", agent: agent.alias, need: "mira a otra vez" }, { id: "junta", kind: "join", after: ["uno", "dos"] }];
	const places = new Places();
	const plan = { id: "p", destination: destinationOf(agent), tier: "normal" as const, tierReason: "" };
	let steps = 0;
	const go = (list: readonly { readonly id: string; readonly agent?: string }[] = asked) => childPlans({ journalDir: where.logs })({ request: { alias: "core.plan", task: "x", workingDir: where.root, files: [], sessionId: null, askedBy: "t" }, plan, spec: readPlan(JSON.stringify({ steps: list })), steps: new Map(list.filter((one) => one.agent).map(({ id }) => [id, { plan, profile: agent, key: FAKE_KEY }])), limits: CORE_PLAN_LIMITS, withdrawn: () => [], places, onStep: () => (steps += 1) });
	assert.ok(places.take(agent.alias, agent.limits.maxAtOnce), "somebody else is at work with it");
	const run = go();
	assert.equal(places.busy(agent.alias), 2);
	const full = await go().done;
	assert.deepEqual([full.outcome, full.refusal, full.started], ["refused", "too_many_at_once", false]);
	const result = await run.done;
	assert.equal(result.outcome, "finished", result.text);
	assert.match(result.text, /### uno[^]*### dos[^]*Presupuesto: 228 de 400\.000/);
	assert.ok(steps > 4);
	assert.equal(together, 1, "there was one place left, and its steps took turns in it");
	await new Promise((next) => setImmediate(next));
	assert.equal(places.busy(agent.alias), 1, "only the other one is left");
	places.free(agent.alias);
	const alone = go(asked.slice(0, 1));
	assert.equal(places.busy(agent.alias), 1, "for one step it takes one place, and not all");
	assert.equal((await alone.done).outcome, "finished");
});

test("process: an end that nobody confirmed is said, and can be asked for again", async () => {
	const { engine } = fakeEngine("cancelled", { unconfirmed: true, text: "No pude confirmar que su proceso terminara" });
	let left = 2;
	const port = withPodaCore(fakePort(), { engine: (input) => ({ ...engine(input), endAgain: async () => --left === 0 }), config: () => configOf(profile()), env: { [KEY_ENV]: FAKE_KEY } });
	const ask = { slot: "core.lectura", task: "x", files: [], workingDir: process.cwd() };
	port.resolveProfile!(ask);
	const call = port.send({ slot: "core.lectura", text: "x", sessionId: null, clean: true, workingDir: process.cwd(), onProgress: () => {} });
	const reply = await call.done;
	assert.deepEqual([reply.stop, reply.outcome, reply.ok], ["unconfirmed", "unknown", false]);
	assert.deepEqual([await call.retryStop!(), await call.retryStop!()], [{ outcome: "unconfirmed" }, { outcome: "stopped" }]);
});

test("a project that the user bound to the level `critico` keeps it here, whatever the work says", () => {
	const port = withPodaCore(fakePort(), { engine: fakeEngine("finished").engine, config: () => configOf(profile()), env: { [KEY_ENV]: FAKE_KEY }, floorOf: () => "critico" });
	const found = port.resolveProfile!({ slot: "core.lectura", task: "dónde se define el saludo", files: [], workingDir: process.cwd() });
	assert.match((found as { error: string }).error, /necesita el nivel de datos "critico"/);
});
