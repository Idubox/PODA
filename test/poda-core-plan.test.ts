/** #885: plans of several steps. The model is simulated in every test: no provider, network or account. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { apiEngine, claimsOf, unreadQuotes } from "../src/poda/core/api-engine.js";
import { PlanBudget } from "../src/poda/core/budget.js";
import type { ModelAnswer, ModelRequest } from "../src/poda/core/chat-provider.js";
import { CORE_LIMITS, CORE_PLAN_LIMITS, type CoreAgentProfile, type CoreConfig, type CorePlanLimits } from "../src/poda/core/config.js";
import { PlanError, readPlan } from "../src/poda/core/plan-spec.js";
import { withPodaCore } from "../src/poda/core/port.js";
import type { PodaAgentCall, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import type { CoreApiEngine } from "../src/poda/core/port.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { AUDIT_COMPLETE } from "../src/poda/terminal/learning.js";
import { fileScope } from "../src/poda/terminal/task-sources.js";
import { account, configOf, FAKE_KEY, fakePort, KEY_ENV, profile } from "./poda-core-fakes.js";

const CLEAN = AUDIT_COMPLETE;
const READER = "core.lectura";
const AUDITOR = "core.auditor";

interface Place {
	readonly root: string;
	readonly logs: string;
}
function folder(t: TestContext): Place {
	const base = mkdtempSync(join(tmpdir(), "poda-plan-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, "proyecto");
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
	writeFileSync(join(root, "src", "b.ts"), "export const b = 2;\n");
	return { root, logs: join(base, "logs") };
}

const says = (text: string, over: Partial<ModelAnswer> = {}): ModelAnswer => ({ text, calls: [], finish: "stop", servedModel: null, account: account(100, 10), ...over });
const reads = (...paths: readonly string[]): ModelAnswer => says("", { finish: "tools", calls: paths.map((path, index) => ({ id: `c${index}`, name: "read", args: JSON.stringify({ path }) })) });
type Turn = ModelAnswer | Error | ((request: ModelRequest) => Promise<ModelAnswer> | ModelAnswer);
/** Looks at a file and answers. */
const looks = (path: string, text: string): readonly Turn[] => [reads(path), says(text)];

interface Bench {
	readonly port: PodaAgentPort;
	/** Each request to a model, by the first line of what the step was asked. */
	readonly seen: { readonly step: string; readonly request: ModelRequest }[];
	run(plan: unknown, options?: { readonly text?: string; readonly files?: readonly string[]; readonly onProgress?: () => void }): PodaAgentCall;
	done(plan: unknown): Promise<PodaAgentReply>;
}
interface BenchOptions {
	readonly plan?: Partial<CorePlanLimits>;
	readonly agents?: readonly CoreAgentProfile[];
	readonly withdrawn?: () => readonly string[] | null;
	readonly config?: () => CoreConfig;
	/** Around the engine, to make it fail where no model does. */
	readonly wrap?: (engine: CoreApiEngine) => CoreApiEngine;
	readonly env?: Record<string, string>;
}
/** Every step says in the first line of its `need` which script it follows; the last turn of a script is said again and again. */
function bench(where: Place, scripts: Readonly<Record<string, readonly Turn[]>>, options: BenchOptions = {}): Bench {
	const seen: { step: string; request: ModelRequest }[] = [];
	const agents = options.agents ?? [profile(), profile({ alias: AUDITOR, model: "modelo-b" })];
	const engine = apiEngine({
		journalDir: where.logs,
		provider: (input) => {
			const step = input.request.task.split("\n")[0]!;
			let turn = 0;
			return async (request) => {
				const script = scripts[step];
				assert.ok(script, `no script for ${step}`);
				seen.push({ step, request: { ...request, messages: structuredClone(request.messages) as ModelRequest["messages"] } });
				const now = script[Math.min(turn++, script.length - 1)]!;
				if (now instanceof Error) throw now;
				return typeof now === "function" ? now(request) : now;
			};
		},
	});
	const port = withPodaCore(fakePort(), {
		engine: options.wrap?.(engine) ?? engine,
		journalDir: where.logs,
		env: { [KEY_ENV]: FAKE_KEY, ...options.env },
		config: options.config ?? (() => ({ ...configOf(...agents), plan: { ...CORE_PLAN_LIMITS, ...options.plan } }) as CoreConfig),
		...(options.withdrawn ? { withdrawn: options.withdrawn } : {}),
	});
	const run: Bench["run"] = (plan, over = {}) => {
		const text = over.text ?? JSON.stringify(plan);
		const files = [...(over.files ?? [])];
		const shown = port.resolveProfile!({ slot: "core.plan", task: text, files, workingDir: where.root });
		if ("error" in shown) throw new Error(shown.error);
		return port.send({ slot: "core.plan", text, sessionId: null, clean: true, workingDir: where.root, onProgress: over.onProgress ?? (() => {}), contextFiles: files });
	};
	return { port, seen, run, done: (plan) => run(plan).done };
}
const firstOf = (request: ModelRequest): string => (request.messages[1] as { content: string }).content;
const waitsForStop = (request: ModelRequest): Promise<ModelAnswer> => new Promise((_, no) => request.signal.addEventListener("abort", () => no(request.signal.reason), { once: true }));

const WHOLE = {
	steps: [
		{ id: "uno", agent: READER, need: "lector-uno" },
		{ id: "dos", agent: READER, need: "lector-dos" },
		{ id: "junta", kind: "join", after: ["uno", "dos"] },
		{ id: "revisa", kind: "audit", agent: AUDITOR, need: "auditor", after: ["junta"] },
		{ id: "resume", kind: "summary", agent: READER, need: "resumen", after: ["junta", "revisa"] },
	],
};
const WHOLE_SCRIPTS = {
	"lector-uno": looks("src/a.ts", "a vale 1 (src/a.ts:1)"),
	"lector-dos": looks("src/b.ts", "b vale 2 (src/b.ts:1)"),
	auditor: [reads("src/a.ts", "src/b.ts"), says(CLEAN)],
	resumen: [says("a vale 1 en src/a.ts:1 y b vale 2 en src/b.ts:1")],
};

test("two readers, their union, an audit and a summary: each gets what it waits for, and all is paid once", async (t) => {
	const where = folder(t);
	const { done, seen } = bench(where, WHOLE_SCRIPTS);
	const reply = await done(WHOLE);
	assert.equal(reply.outcome, "finished", reply.text);
	assert.match(reply.text, /^a vale 1 en src\/a\.ts:1 y b vale 2/, "what the last one said, and not the pieces");
	assert.match(reply.text, /- uno: sin defectos según revisa/);
	assert.match(reply.text, /- dos: sin defectos según revisa/);
	assert.match(reply.text, /- resume: nadie lo revisó/, "the summary came after the audit, and it says so");
	// Seven requests of 110 tokens: 2 + 2 + 2 + 1.
	assert.equal(seen.length, 7);
	assert.deepEqual([reply.account?.inputTotal, reply.account?.outputVisible], [700, 70]);
	assert.match(reply.text, /Presupuesto: 770 de 400\.000 tokens\./);
	const audit = seen.find((one) => one.step === "auditor")!;
	assert.match(firstOf(audit.request), /<resultado paso="junta">[\s\S]*### uno\na vale 1[\s\S]*### dos\nb vale 2/);
	assert.equal(audit.request.model, "modelo-b");
	const closing = seen.find((one) => one.step === "resumen")!;
	assert.deepEqual(closing.request.tools, [], "a summary reads nothing new");
	assert.ok(!seen.some((one) => JSON.stringify(one.request.messages).includes(FAKE_KEY)));
});

test("the order in which they end does not change the result, and no more work at once than allowed", async (t) => {
	const where = folder(t);
	const slow = (text: string, ms: number) => async (): Promise<ModelAnswer> => {
		now++;
		most = Math.max(most, now);
		await new Promise((next) => setTimeout(next, ms));
		now--;
		return says(text);
	};
	let now = 0;
	let most = 0;
	const plan = { steps: [...[1, 2, 3, 4].map((n) => ({ id: `p${n}`, agent: READER, need: `lector-${n}` })), { id: "junta", kind: "join", after: ["p1", "p2", "p3", "p4"] }] };
	const scripts = Object.fromEntries([90, 10, 50, 5].map((ms, index) => [`lector-${index + 1}`, [reads("src/a.ts"), slow(`dato ${index + 1}`, ms)]]));
	const agents = [profile({ limits: { ...CORE_LIMITS, maxAtOnce: 4 } })];
	for (const [maxAtOnce, seenAtOnce] of [[2, 2], [4, 4]] as const) {
		most = 0;
		const reply = await bench(where, scripts, { agents, plan: { maxAtOnce } }).done(plan);
		assert.equal(reply.outcome, "finished");
		assert.match(reply.text, /dato 1[\s\S]*dato 2[\s\S]*dato 3[\s\S]*dato 4/);
		assert.equal(most, seenAtOnce);
	}
	// The limit of the agent also holds, whatever the plan allows.
	most = 0;
	const one = await bench(where, scripts, { agents: [profile({ limits: { ...CORE_LIMITS, maxAtOnce: 1 } })], plan: { maxAtOnce: 4 } }).done(plan);
	assert.equal(most, 1);
	assert.equal(one.outcome, "finished", "and it waits for its place, instead of leaving any out");
	assert.match(one.text, /dato 1[\s\S]*dato 2[\s\S]*dato 3[\s\S]*dato 4/);
});

test("a plan that cannot be done as it is written is refused before anything is spent", async (t) => {
	const step = (id: string, over: object = {}) => ({ id, agent: READER, need: "x", ...over });
	const wrong: readonly [unknown, RegExp][] = [
		[{ steps: [step("a", { after: ["b"] }), step("b", { after: ["a"] }), step("c")] }, /se esperan entre sí: a, b/],
		[{ steps: [step("a", { after: ["a"] })] }, /se esperan entre sí/],
		[{ steps: [step("a", { after: ["z"] })] }, /no existe/],
		[{ steps: [step("a"), step("a")] }, /mismo `id`/],
		[{ steps: [step("a", { agent: "core.plan" })] }, /que no sea un plan/],
		[{ steps: [step("a", { agent: "work-1" })] }, /agente de PODA Core/],
		[{ steps: [step("a", { orden: 1 })] }, /no conozco/],
		[{ steps: [step("a"), step("r", { kind: "audit" })] }, /necesita `after`/],
		[{ steps: [step("a"), { id: "j", kind: "join", agent: READER, after: ["a"] }] }, /lo hace PODA/],
		[{ steps: [] }, /de 1 a 12/],
		[{ steps: Array.from({ length: 13 }, (_, n) => step(`p${n}`)) }, /de 1 a 12/],
		[{ pasos: [] }, /con `steps`/],
	];
	for (const [plan, why] of wrong) assert.throws(() => readPlan(JSON.stringify(plan)), (err) => err instanceof PlanError && why.test(err.message), JSON.stringify(plan));
	assert.throws(() => readPlan("lee el proyecto"), PlanError);
	assert.throws(() => readPlan("{ steps: ["), PlanError);

	const where = folder(t);
	const refused = (plan: unknown, options: BenchOptions = {}) => {
		const one = bench(where, {}, options);
		const shown = one.port.resolveProfile!({ slot: "core.plan", task: JSON.stringify(plan), files: [], workingDir: where.root });
		assert.equal(one.seen.length, 0);
		return "error" in shown ? shown.error : "";
	};
	assert.match(refused({ steps: [step("a", { agent: "core.otro" })] }), /No hay ningún agente de PODA Core que se llame core\.otro/);
	assert.match(refused(WHOLE, { plan: { maxTokens: 50_000 } }), /necesitan al menos 104\.000 tokens, y el plan tiene 50\.000/);
	assert.match(refused({ steps: [step("a")] }, { agents: [profile({ limits: { ...CORE_LIMITS, maxTurns: 2 } })] }), /core\.lectura tiene 2 peticiones como mucho/);
	assert.match(refused(WHOLE, { config: () => configOf(profile()) }), /core\.plan/, "without `plan` in the file there are agents, and no plans");
	// One step that may not see the data stops the whole plan: nobody does its part instead.
	assert.match(refused(WHOLE, { agents: [profile(), profile({ alias: AUDITOR, provider: { name: "otro", dataTier: "libre" } })] }), /nivel de datos/);
});

test("what comes around the plan reaches each step, and braces in it do not confuse it", async (t) => {
	const where = folder(t);
	const { run, seen } = bench(where, { solo: looks("src/a.ts", "listo {src/a.ts:1}") });
	const text = `[Context]\nUsa { esto } con cuidado\n\n[Task]\n${JSON.stringify({ steps: [{ id: "uno", agent: READER, need: "solo\nbusca \"}\" y {" }] })}\n\nNo uses https://example.com: el usuario la retiró.`;
	assert.equal((await run(null, { text }).done).outcome, "finished");
	assert.match(firstOf(seen[0]!.request), /busca "}" y \{[\s\S]*Usa \{ esto \} con cuidado[\s\S]*el usuario la retiró/);
});

test("what is set apart to check and conclude is not spent by the readers", () => {
	const budget = new PlanBudget(100_000, new Map([["audit", 20_000], ["end", 10_000]]));
	const give = (id: string, others: readonly number[] = []): number => {
		const part = budget.offer(id, 1_000_000, 1_000, others);
		if (part > 0) budget.take(id, part);
		return part;
	};
	assert.equal(give("r1", [1_000]), 35_000);
	assert.equal(budget.offer("r2", 1_000_000, 1_000), 35_000);
	assert.equal(budget.state.free, 35_000, "what is only offered is not taken");
	assert.equal(give("r2"), 35_000);
	assert.equal(give("r3"), 0, "a reader never takes what was set apart");
	assert.throws(() => budget.take("r1", 1), /ya tiene su parte/);
	// One spent less than it was given, and nobody knows what the other spent.
	assert.equal(budget.settle("r1", 5_000), 5_000);
	assert.equal(budget.settle("r2", null), 35_000);
	assert.equal(budget.settle("r2", null), 0, "nothing is counted twice");
	assert.deepEqual(budget.state, { total: 100_000, measured: 5_000, assumed: 35_000, held: 0, reserved: 30_000, free: 30_000 });
	assert.equal(budget.offer("audit", 1_000_000, 1_000, [12_000]), 38_000, "not what a reader still to come needs");
	assert.equal(give("audit"), 50_000, "its own and what is free");
	budget.skip("end");
	assert.deepEqual([budget.state.reserved, budget.state.free], [0, 10_000]);
	// What an earlier run spent comes out of what was set apart too: the total is one.
	const again = new PlanBudget(100_000, new Map([["audit", 20_000], ["end", 10_000]]));
	again.earlier(50_000, 35_000);
	assert.equal(again.offer("r1", 1_000_000, 1_000), 0);
	assert.equal(again.offer("audit", 1_000_000, 1_000), 5_000);
	again.earlier(15_000, 0);
	assert.equal(again.offer("audit", 1_000_000, 1_000), 0);
});

test("without figures from the provider the most it could be is counted, and it says so", async (t) => {
	const where = folder(t);
	const mute = looks("src/a.ts", "a vale 1 (src/a.ts:1)").map((turn) => ({ ...(turn as ModelAnswer), account: null }));
	const reply = await bench(where, { mudo: mute, otro: looks("src/b.ts", "b (src/b.ts:1)") }, { plan: { maxTokens: 60_000 } }).done({ steps: [{ id: "uno", agent: READER, need: "mudo" }, { id: "dos", agent: READER, need: "otro", after: ["uno"] }] });
	assert.equal(reply.outcome, "finished");
	assert.equal(reply.account?.partial, true);
	assert.match(reply.text, /Presupuesto: 30\.220 de 60\.000 tokens, de ellos 30\.000 contados por su máximo porque nadie los midió\. La cuota de la cuenta no se conoce/);
});

test("a step that leaves nothing stops only what needs it, and the plan does not pass for finished", async (t) => {
	const where = folder(t);
	const scripts = { ...WHOLE_SCRIPTS, "lector-dos": [says("")], "lector-tres": looks("src/a.ts", "no debería") };
	const plan = { steps: [...WHOLE.steps, { id: "tres", agent: READER, need: "lector-tres", after: ["dos"] }] };
	const { done, seen } = bench(where, scripts);
	const reply = await done(plan);
	assert.equal(reply.outcome, "incomplete");
	assert.ok(!seen.some((one) => one.step === "lector-tres"));
	assert.match(reply.text, /- tres .*falló · no se hizo: dos no dejó nada/);
	assert.match(reply.text, /- junta · incompleto · falta lo de dos/);
	// It answers without what it had to look at: it is waiting for somebody, or it guessed.
	const waiting = await bench(where, { solo: [says("Espero a que el otro agente termine")] }).done({ steps: [{ id: "uno", agent: READER, need: "solo" }] });
	assert.equal(waiting.outcome, "incomplete");
});

test("only an audit that opened what is quoted, and says nothing else, leaves it as checked", async (t) => {
	const where = folder(t);
	const cases: readonly [string, readonly Turn[], RegExp, string][] = [
		["with findings", [reads("src/a.ts", "src/b.ts"), says("b no vale 2: src/b.ts:1")], /Lo que dijo la revisión \(revisa\):\nb no vale 2[\s\S]*- uno: con observaciones de revisa/, "incomplete"],
		["doubtful", [reads("src/a.ts", "src/b.ts"), says(`${CLEAN}, aunque no miré todo`)], /con observaciones de revisa/, "incomplete"],
		["without opening one of them", [reads("src/a.ts"), says(CLEAN)], /- uno: sin defectos según revisa\n- dos: solo en parte: revisa no leyó src\/b\.ts:1/, "incomplete"],
		["without looking", [says(CLEAN)], /- uno: la revisión de revisa no terminó/, "incomplete"],
	];
	for (const [name, auditor, said, outcome] of cases) {
		const reply = await bench(where, { ...WHOLE_SCRIPTS, auditor }).done(WHOLE);
		assert.match(reply.text, said, name);
		assert.equal(reply.outcome, outcome, name);
	}
	// A large report checked by parts: each audit answers for its own.
	const parts = { steps: [...WHOLE.steps.slice(0, 2), { id: "r-uno", kind: "audit", agent: AUDITOR, need: "auditor", after: ["uno"] }, { id: "junta", kind: "join", after: ["uno", "dos"] }] };
	const partial = await bench(where, WHOLE_SCRIPTS).done(parts);
	assert.match(partial.text, /- uno: sin defectos según r-uno\n- dos: nadie lo revisó/);
	const same = await bench(where, WHOLE_SCRIPTS, { agents: [profile(), profile({ alias: AUDITOR })] }).done(WHOLE);
	assert.ok(same.notes.some((note) => /revisó el mismo modelo/.test(note)));
});

test("a file that changes after it was read is no longer checked", async (t) => {
	const where = folder(t);
	const resumen: Turn = () => {
		writeFileSync(join(where.root, "src", "b.ts"), "export const b = 3;\n");
		return says("b vale 2 en src/b.ts:1");
	};
	const reply = await bench(where, { ...WHOLE_SCRIPTS, resumen: [resumen] }).done(WHOLE);
	assert.equal(reply.outcome, "incomplete");
	// The audit looked at both together: what it said of one leaned on the other as it was.
	assert.match(reply.text, /- uno: src\/b\.ts cambió después de la revisión de revisa: ya no vale\n- dos: src\/b\.ts cambió después de leerse/);
});

test("stopping a plan stops all its steps, starts no other and leaves another project alone", async (t) => {
	const where = folder(t);
	const other = folder(t);
	let asked = 0;
	let hanging = true;
	const hangs: Turn = (request) => (asked++, hanging ? waitsForStop(request) : says("a vale 1 (src/a.ts:1)"));
	const mine = bench(where, { ...WHOLE_SCRIPTS, "lector-uno": [hangs], "lector-dos": [hangs] });
	let free = (): void => {};
	const held = new Promise<void>((next) => (free = next));
	const theirs = bench(other, { solo: [reads("src/a.ts"), async () => (await held, says("sigo (src/a.ts:1)"))] });
	const theirCall = theirs.run({ steps: [{ id: "uno", agent: READER, need: "solo" }] });
	const call = mine.run(WHOLE);
	while (asked < 2) await new Promise((next) => setImmediate(next));
	call.cancel();
	const reply = await call.done;
	assert.deepEqual([reply.outcome, reply.stop, reply.ok], ["stopped", "stopped", false]);
	assert.equal(mine.seen.length, 2);
	assert.match(reply.text, /- revisa .*cancelado · no llegó a empezar/);
	free();
	assert.equal((await theirCall.done).outcome, "finished");
	// And its places are free again, all of them.
	hanging = false;
	const again = await Promise.all(Array.from({ length: CORE_LIMITS.maxAtOnce }, () => alone(mine.port, where, "lector-uno").done));
	for (const one of again) assert.match(one.text, /a vale 1/);
});

/** Asks one agent, without a plan. */
function alone(port: PodaAgentPort, where: Place, text: string): PodaAgentCall {
	const shown = port.resolveProfile!({ slot: READER, task: text, files: [], workingDir: where.root });
	if ("error" in shown) throw new Error(shown.error);
	return port.send({ slot: READER, text, sessionId: null, clean: true, workingDir: where.root, onProgress: () => {}, contextFiles: [] });
}

test("an engine that cannot even start leaves its place free", async (t) => {
	const where = folder(t);
	let broken = true;
	const wrap = (engine: CoreApiEngine): CoreApiEngine => (input) => {
		if (broken) throw new Error("disco lleno");
		return engine(input);
	};
	const { port } = bench(where, { solo: looks("src/a.ts", "a vale 1 (src/a.ts:1)") }, { wrap });
	for (let time = 0; time <= CORE_LIMITS.maxAtOnce; time++) assert.throws(() => alone(port, where, "solo"), /disco lleno/);
	broken = false;
	assert.equal((await alone(port, where, "solo").done).outcome, "finished");
});

test("a plan out of time stops and says what it has", async (t) => {
	const where = folder(t);
	const reply = await bench(where, { ...WHOLE_SCRIPTS, "lector-dos": [(request) => waitsForStop(request)] }, { plan: { maxMs: 400 } }).done({ steps: [...WHOLE.steps.slice(0, 2), { id: "junta", kind: "join", after: ["uno", "dos"] }] });
	assert.equal(reply.outcome, "incomplete");
	assert.match(reply.text, /a vale 1/);
	assert.match(reply.text, /- dos .*incierto/);
});

test("a plan that was cut goes on from what was finished, without paying for it again", async (t) => {
	const where = folder(t);
	const first = await bench(where, { ...WHOLE_SCRIPTS, auditor: [new Error("se fue la luz")] }).done(WHOLE);
	assert.notEqual(first.outcome, "finished");
	assert.ok(first.runId?.startsWith("CORE-"));
	const resume = { ...WHOLE, resume: first.runId };

	const second = bench(where, WHOLE_SCRIPTS);
	const reply = await second.done(resume);
	assert.equal(reply.outcome, "finished", reply.text);
	assert.deepEqual([...new Set(second.seen.map((one) => one.step))], ["auditor", "resumen"]);
	assert.equal(reply.account?.inputTotal, 300, "only what this one spent");
	assert.match(reply.text, /- uno .*terminado · de la ejecución anterior/);
	assert.match(reply.text, /Presupuesto: [\d.]+ de/);

	// What changed is read again, and with it all that came from it.
	writeFileSync(join(where.root, "src", "b.ts"), "export const b = 2; // otra\n");
	const third = bench(where, WHOLE_SCRIPTS);
	const changed = await third.done(resume);
	assert.equal(changed.outcome, "finished", changed.text);
	assert.deepEqual([...new Set(third.seen.map((one) => one.step))], ["lector-dos", "auditor", "resumen"]);
	assert.ok(changed.notes.some((note) => /dos: se repite, porque ya no da lo mismo .*src\/b\.ts/.test(note)));

	// Another plan, configuration or folder is not the same work.
	const otherPlan = { ...resume, steps: [...WHOLE.steps.slice(0, 4), { ...WHOLE.steps[4]!, need: "resumen\nde otra forma" }] };
	assert.match((await bench(where, WHOLE_SCRIPTS).done(otherPlan)).text, /No puedo seguir ese plan/);
	assert.match((await bench(where, WHOLE_SCRIPTS, { agents: [profile({ model: "modelo-c" }), profile({ alias: AUDITOR, model: "modelo-b" })] }).done(resume)).text, /No puedo seguir ese plan/);
	assert.match((await bench(where, WHOLE_SCRIPTS).done({ ...WHOLE, resume: "../../otro" })).text, /No puedo seguir ese plan/);
});

test("what an interrupted plan left without an end counts as spent when it goes on", async (t) => {
	const where = folder(t);
	const first = await bench(where, WHOLE_SCRIPTS).done(WHOLE);
	const log = join(where.logs, `${first.runId}.jsonl`);
	// As if the computer had been turned off during the audit, with its last line half written.
	const lines = readFileSync(log, "utf8").trim().split("\n");
	const at = lines.findIndex((line) => /"step_ended".*"revisa"|"revisa".*"step_ended"/.test(line));
	writeFileSync(log, `${lines.slice(0, at).join("\n")}\n${lines[at]!.slice(0, 40)}`);
	const reply = await bench(where, WHOLE_SCRIPTS).done({ ...WHOLE, resume: first.runId });
	assert.equal(reply.outcome, "finished", reply.text);
	assert.ok(reply.notes.some((note) => /revisa: la ejecución anterior se cortó en este paso, y pudo cobrarse/.test(note)));
	assert.match(reply.text, /contados por su máximo/);
});

test("what one reader found does not reach a provider that may not see it, nor anybody once it was taken away", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "secretos.ts"), "export const s = 1;\n");
	const agents = [profile({ provider: { name: "propio", dataTier: "critico" } }), profile({ alias: AUDITOR, model: "modelo-b" })];
	const scripts = { ...WHOLE_SCRIPTS, "lector-uno": looks("src/secretos.ts", "s vale 1 (src/secretos.ts:1)") };
	const { done, seen } = bench(where, scripts, { agents });
	const reply = await done(WHOLE);
	assert.ok(!seen.some((one) => one.step === "auditor"));
	assert.match(reply.text, /- revisa .*rechazado · no se hizo: recibiría lo leído en src\/secretos\.ts/);

	let withdrawn: string[] = [];
	const auditor: Turn = () => ((withdrawn = [fileScope(join(where.root, "src", "a.ts"))]), says(CLEAN));
	const late = bench(where, { ...WHOLE_SCRIPTS, auditor: [reads("src/a.ts", "src/b.ts"), auditor] }, { withdrawn: () => withdrawn });
	const gone = await late.done(WHOLE);
	assert.ok(!late.seen.some((one) => one.step === "resumen"), "nobody else gets it");
	assert.ok(!/a vale 1/.test(gone.text));
	assert.match(gone.text, /el usuario retiró src\/a\.ts/);
});

test("the record of a plan tells its steps, and keeps neither keys nor the text of the files", async (t) => {
	const where = folder(t);
	let news = 0;
	const reply = await bench(where, { ...WHOLE_SCRIPTS, "lector-uno": looks("src/a.ts", `a vale 1 (src/a.ts:1) ${FAKE_KEY}`) }).run(WHOLE, { onProgress: () => news++ }).done;
	assert.ok(news > 10, "whoever waits is told, without asking");
	const entries = readFileSync(join(where.logs, `${reply.runId}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; step?: string; runId?: string });
	assert.deepEqual([entries[0]!.kind, entries.at(-1)!.kind], ["plan", "plan_ended"]);
	assert.deepEqual(entries.filter((one) => one.kind === "step_ended").map((one) => one.step).sort(), ["dos", "junta", "resume", "revisa", "uno"]);
	const logs = readdirSync(where.logs);
	for (const one of entries.filter((entry) => entry.kind === "step_started")) assert.ok(logs.includes(`${one.runId}.jsonl`), "each step points to its own record");
	const all = logs.map((name) => readFileSync(join(where.logs, name), "utf8")).join("\n") + reply.text;
	assert.ok(!all.includes(FAKE_KEY));
	assert.ok(!all.includes("export const a"));
});

test("what is quoted in any way has to be opened by the audit, and nothing quoted is nothing checked", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "Dockerfile"), "FROM node\n");
	writeFileSync(join(where.root, "src", "mi nota.ts"), "uno\ndos\n");
	const auditOf = (reader: readonly Turn[], ...opened: readonly string[]) =>
		bench(where, { lector: reader, auditor: [reads(...opened), says(CLEAN)] }).done({ steps: [{ id: "uno", agent: READER, need: "lector" }, { id: "revisa", kind: "audit", agent: AUDITOR, need: "auditor", after: ["uno"] }] });
	const cases: readonly [string, readonly Turn[], readonly string[], RegExp][] = [
		["a file without ending", looks("Dockerfile", "Dockerfile parte de node"), ["src/a.ts"], /solo en parte: revisa no leyó Dockerfile/],
		["the same, opened", looks("Dockerfile", "Dockerfile parte de node"), ["Dockerfile"], /sin defectos según revisa/],
		["by its name alone", looks("src/b.ts", "b vale 2 (b.ts:1)"), ["src/b.ts"], /sin defectos según revisa/],
		["by its name alone, not opened", looks("src/b.ts", "b vale 2 (b.ts:1)"), ["src/a.ts"], /no leyó src\/b\.ts:1/],
		["with a space", looks("src/mi nota.ts", "dice dos en src/mi nota.ts:2"), ["src/a.ts"], /no leyó src\/mi nota\.ts/],
		["with a space, opened", looks("src/mi nota.ts", "dice dos en src/mi nota.ts:2"), ["src/mi nota.ts"], /sin defectos según revisa/],
		["nothing", looks("src/a.ts", "todo está bien"), ["src/a.ts"], /no cita ningún archivo que comprobar/],
	];
	for (const [name, reader, opened, said] of cases) {
		const reply = await auditOf(reader, ...opened);
		assert.match(reply.text, said, name);
		assert.equal(reply.outcome, /sin defectos/.test(said.source) ? "finished" : "incomplete", name);
	}
	const loose = await auditOf(looks("src/a.ts", "a vale 1 (src/a.ts:1) y z vale 3 (src/z.ts:9)"), "src/a.ts");
	assert.match(loose.text, /- uno .*cita sin haberlo leído src\/z\.ts:9/);
});

test("an audit is worth what the files it looked at are worth, and is of whoever really answered", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "c.ts"), "export const c = 3;\n");
	const resumen: Turn = () => {
		writeFileSync(join(where.root, "src", "c.ts"), "export const c = 4;\n");
		return says("a vale 1 en src/a.ts:1");
	};
	const reply = await bench(where, { ...WHOLE_SCRIPTS, auditor: [reads("src/a.ts", "src/b.ts", "src/c.ts"), says(CLEAN)], resumen: [resumen] }).done(WHOLE);
	assert.match(reply.text, /- uno: src\/c\.ts cambió después de la revisión de revisa/);
	assert.equal(reply.outcome, "incomplete");
	const same = await bench(where, { ...WHOLE_SCRIPTS, auditor: [reads("src/a.ts", "src/b.ts"), says(CLEAN, { servedModel: "modelo-a" })] }).done(WHOLE);
	assert.ok(same.notes.some((note) => /revisa: revisó el mismo modelo que hizo parte del trabajo, simulado\/modelo-a/.test(note)), "asked for another, and answered by the same");
});

test("what was read goes with the words through any number of steps", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "secretos.ts"), "export const s = 1;\n");
	const agents = [profile({ provider: { name: "propio", dataTier: "critico" } }), profile({ alias: AUDITOR, model: "modelo-b" })];
	const steps = [
		{ id: "uno", agent: READER, need: "lector-uno" },
		{ id: "dos", agent: READER, need: "lector-dos", after: ["uno"] },
		{ id: "junta", kind: "join", after: ["dos"] },
		{ id: "tres", agent: AUDITOR, need: "auditor", after: ["junta"] },
	];
	const { done, seen } = bench(where, { ...WHOLE_SCRIPTS, "lector-uno": looks("src/secretos.ts", "s vale 1"), "lector-dos": looks("src/b.ts", "lo de antes, y b") }, { agents });
	const reply = await done({ steps });
	assert.ok(!seen.some((one) => one.step === "auditor"));
	assert.match(reply.text, /- tres .*rechazado · no se hizo: recibiría lo leído en src\/secretos\.ts/);

	// Taken away after the first one ended: neither does the third get what the second made of it.
	let withdrawn: string[] = [];
	const second: Turn = () => ((withdrawn = [fileScope(join(where.root, "src", "a.ts"))]), says("b vale 2 (src/b.ts:1)"));
	const late = bench(where, { ...WHOLE_SCRIPTS, "lector-dos": [reads("src/b.ts"), second] }, { withdrawn: () => withdrawn });
	const gone = await late.done({ steps });
	assert.ok(!late.seen.some((one) => one.step === "auditor"));
	assert.match(gone.text, /el usuario retiró src\/a\.ts/);
});

test("going on does not spend beyond the total of the plan, and says so", async (t) => {
	const where = folder(t);
	const steps = [{ id: "uno", agent: READER, need: "mudo" }, { id: "revisa", kind: "audit", agent: AUDITOR, need: "auditor", after: ["uno"] }];
	const mute = looks("src/a.ts", "a vale 1 (src/a.ts:1)").map((turn) => ({ ...(turn as ModelAnswer), account: null }));
	const plan = { maxTokens: 60_000 };
	const first = await bench(where, { mudo: mute, auditor: [new Error("se fue la luz")] }, { plan }).done({ steps });
	assert.match(first.text, /Presupuesto: 60\.000 de 60\.000 tokens/);
	const second = bench(where, { mudo: mute, auditor: WHOLE_SCRIPTS.auditor }, { plan });
	const reply = await second.done({ steps, resume: first.runId });
	assert.equal(second.seen.length, 0);
	assert.match(reply.text, /- revisa .*no quedaba presupuesto/);
	assert.match(reply.text, /Presupuesto: 60\.000 de 60\.000 tokens/);
	assert.deepEqual([reply.outcome, reply.ok, reply.runId?.startsWith("CORE-")], ["incomplete", true, true], "it asked nobody, but it did go on and it has something to say");
});

test("a step that will not be done keeps no budget from the others", async (t) => {
	const where = folder(t);
	const steps = [{ id: "r1", agent: READER, need: "nada" }, { id: "r3", agent: READER, need: "otro" }, { id: "r2", agent: READER, need: "otro", after: ["r1"] }];
	const reply = await bench(where, { nada: [says("", { account: null })], otro: looks("src/b.ts", "b (src/b.ts:1)") }, { plan: { maxTokens: 36_000, maxAtOnce: 1 } }).done({ steps });
	assert.match(reply.text, /- r2 .*r1 no dejó nada/);
	const given = readFileSync(join(where.logs, `${reply.runId}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; step?: string; tokens?: number }).filter((one) => one.kind === "step_started");
	assert.deepEqual(given.map((one) => [one.step, one.tokens]), [["r1", 12_000], ["r3", 24_000]], "r3 is given what r2 will not need");
});

test("lines are quoted by the whole name of their file, in any order and of any length", async (t) => {
	const at = (path: string, from: number, to: number) => ({ path, from, to, sha256: "" });
	const long = "src/mi nota.ts";
	assert.deepEqual(unreadQuotes("dice X en src/mi nota.ts:450", [at(long, 1, 1)]), ["src/mi nota.ts:450"]);
	assert.deepEqual(unreadQuotes("dice X en mi nota.ts:450", [at(long, 450, 450)]), []);
	assert.deepEqual(unreadQuotes("src/foo_bar.ts:3 y bar.ts:99", [at("src/foo_bar.ts", 1, 9)]), ["bar.ts:99"]);
	assert.deepEqual(unreadQuotes("src/a.ts:20-10", [at("src/a.ts", 10, 12)]), ["src/a.ts:20-10"]);
	assert.deepEqual(unreadQuotes("src/a.ts:20-10", [at("src/a.ts", 15, 20), at("src/a.ts", 1, 14)]), []);
	assert.deepEqual(unreadQuotes("src/a.ts:1-9000", [at("src/a.ts", 1, 8_999)]), ["src/a.ts:1-9000"]);
	assert.deepEqual(unreadQuotes("src/a.ts:0, ./src/a.ts:2 y src/a.ts:1,5-9", [at("src/a.ts", 1, 6)]), ["src/a.ts:0", "src/a.ts:5-9"]);
	assert.deepEqual(unreadQuotes("index.ts:1", [at("a/index.ts", 1, 1), at("b/index.ts", 1, 1)]), ["index.ts:1"], "which of the two is not known");
	assert.deepEqual(claimsOf("Mira src/a.ts. Y src/a.ts.map, no; tampoco otro/src/a.ts", ["src/a.ts"]), [{ path: "src/a.ts" }]);

	const where = folder(t);
	writeFileSync(join(where.root, "src", "mi nota.ts"), "dato\n".repeat(500));
	const part = (path: string, from: number, to: number): ModelAnswer => says("", { finish: "tools", calls: [{ id: "p", name: "read", args: JSON.stringify({ path, from, to }) }] });
	const steps = [{ id: "uno", agent: READER, need: "lector" }, { id: "revisa", kind: "audit", agent: AUDITOR, need: "auditor", after: ["uno"] }];
	for (const [from, said, outcome] of [[1, /solo en parte: revisa no leyó src\/mi nota\.ts:450/, "incomplete"], [450, /uno: sin defectos/, "finished"]] as const) {
		const reply = await bench(where, { lector: [part(long, 440, 460), says("dice dato en src/mi nota.ts:450")], auditor: [part(long, from, from), says(CLEAN)] }).done({ steps });
		assert.match(reply.text, said);
		assert.equal(reply.outcome, outcome);
	}
});

test("of several audits of the same, one that did not end leaves it unchecked", async (t) => {
	const where = folder(t);
	const steps = [{ id: "uno", agent: READER, need: "lector-uno" }, { id: "r1", kind: "audit", agent: AUDITOR, need: "auditor", after: ["uno"] }, { id: "r2", kind: "audit", agent: AUDITOR, need: "roto", after: ["uno"] }];
	const reply = await bench(where, { ...WHOLE_SCRIPTS, roto: [new Error("se fue la luz")] }).done({ steps });
	assert.match(reply.text, /- uno: la revisión de r2 no terminó/);
	assert.equal(reply.outcome, "incomplete");
});

test("what is said of delicate data does not go to a provider that may see less than who said it", async (t) => {
	const where = folder(t);
	const scripts = { ...WHOLE_SCRIPTS, "lector-uno": looks("src/a.ts", "la contraseña de la cuenta se escribe en src/a.ts:1") };
	const weaker = bench(where, scripts, { agents: [profile({ provider: { name: "propio", dataTier: "critico" } }), profile({ alias: AUDITOR, model: "modelo-b" })] });
	const reply = await weaker.done(WHOLE);
	assert.ok(!weaker.seen.some((one) => one.step === "auditor"));
	assert.match(reply.text, /- revisa .*rechazado · no se hizo: recibiría lo que dijo junta/);
	// Between two that may see the same, what one was let read is not hidden from the other.
	assert.ok((await bench(where, scripts).done(WHOLE)).text.includes("- uno: sin defectos según revisa"));
});

test("going on believes no record that is not whole or does not agree with the other", async (t) => {
	type Row = Record<string, any>;
	const rewrite = (path: string, change: (rows: Row[]) => Row[]): void => {
		const rows = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row);
		writeFileSync(path, `${change(rows).map((row) => JSON.stringify(row)).join("\n")}\n`);
	};
	const each = (kind: string, change: (row: Row) => Row, step?: string) => (rows: Row[]): Row[] => rows.map((row) => (row.kind === kind && (step === undefined || row.step === step) ? change(row) : row));
	const steps = WHOLE.steps.slice(0, 3);
	const goOn = async (inStep: ((rows: Row[]) => Row[]) | null, inPlan: ((rows: Row[]) => Row[]) | null): Promise<{ readonly reply: PodaAgentReply; readonly again: readonly string[] }> => {
		const where = folder(t);
		const first = await bench(where, WHOLE_SCRIPTS).done({ steps });
		assert.equal(first.outcome, "finished");
		const plan = join(where.logs, `${first.runId}.jsonl`);
		const uno = readFileSync(plan, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row).find((row) => row.kind === "step_started" && row.step === "uno")!;
		if (inStep) rewrite(join(where.logs, `${uno.runId}.jsonl`), inStep);
		if (inPlan) rewrite(plan, inPlan);
		const second = bench(where, WHOLE_SCRIPTS);
		return { reply: await second.done({ steps, resume: first.runId }), again: [...new Set(second.seen.map((one) => one.step))] };
	};
	assert.deepEqual((await goOn(null, null)).again, [], "as it was left, nothing is done again");
	const doubtful: readonly [string, ((rows: Row[]) => Row[]) | null, ((rows: Row[]) => Row[]) | null][] = [
		["it did not finish", each("ended", (row) => ({ ...row, outcome: "incomplete" })), null],
		["of another folder", each("header", (row) => ({ ...row, workingDir: "/otra" })), null],
		["with another configuration", each("header", (row) => ({ ...row, revision: "otra" })), null],
		["less than nothing pending", each("header", (row) => ({ ...row, pending: -1 })), null],
		["an answer without its shape", each("model_answer", (row) => ({ ...row, answer: { text: 1 } })), null],
		["a line that is nothing", (rows) => [...rows, null as never], null],
		["it looked at nothing", (rows) => rows.filter((row) => row.kind !== "tool_done"), null],
		["it read another thing", null, each("step_ended", (row) => ({ ...row, evidence: [] }), "uno")],
		["it said another thing", null, each("step_ended", (row) => ({ ...row, text: "inventado (src/a.ts:1)" }), "uno")],
	];
	for (const [name, inStep, inPlan] of doubtful) {
		const { reply, again } = await goOn(inStep, inPlan);
		assert.deepEqual([reply.outcome, again], ["finished", ["lector-uno"]], name);
		assert.ok(!reply.text.includes("inventado"), name);
	}
	const union = await goOn(null, each("step_ended", (row) => ({ ...row, text: "inventado" }), "junta"));
	assert.deepEqual([union.again, union.reply.text.includes("inventado"), union.reply.text.includes("a vale 1")], [[], false, true], "a union is made again of what it joins");
	const impossible: readonly [string, (rows: Row[]) => Row[]][] = [
		["of another run", each("plan", (row) => ({ ...row, runId: "CORE-20260101000000-core.plan-00000000" }))],
		["it goes on after its end", (rows) => [...rows, rows.find((row) => row.kind === "step_ended")!]],
		["a step ends twice", (rows) => rows.flatMap((row) => (row.kind === "step_ended" && row.step === "uno" ? [row, row] : [row]))],
		["a step starts twice", (rows) => rows.flatMap((row) => (row.kind === "step_started" && row.step === "uno" ? [row, row] : [row]))],
		["a step ends without starting", (rows) => rows.filter((row) => row.kind !== "step_started" || row.step !== "uno")],
		["lines that no file has", each("step_ended", (row) => ({ ...row, evidence: row.evidence.map((one: Row) => ({ ...one, from: 0 })) }), "uno")],
		["a step without a name", each("plan", (row) => ({ ...row, steps: [...row.steps, { id: null }] }))],
	];
	for (const [name, inPlan] of impossible) {
		const { reply, again } = await goOn(null, inPlan);
		assert.match(reply.text, /No puedo seguir ese plan/, name);
		assert.deepEqual(again, [], name);
	}
});

test("going on looks again also for what was not found, and takes nothing from a plan given other files", async (t) => {
	const where = folder(t);
	const search: ModelAnswer = says("", { finish: "tools", calls: [{ id: "s", name: "search", args: JSON.stringify({ text: "novedad" }) }, { id: "r", name: "read", args: JSON.stringify({ path: "src/a.ts" }) }] });
	const scripts = { lector: [search, says("no hay ninguna, solo src/a.ts:1")], otro: looks("src/b.ts", "b (src/b.ts:1)") };
	const steps = [{ id: "uno", agent: READER, need: "lector" }, { id: "dos", agent: READER, need: "otro" }];
	const first = await bench(where, scripts).run({ steps }, { files: ["src/a.ts"] }).done;
	assert.equal(first.outcome, "finished");
	const resume = { steps, resume: first.runId };
	const none = bench(where, scripts);
	const kept = await none.run(resume, { files: ["src/a.ts"] }).done;
	assert.deepEqual([kept.outcome, none.seen.length], ["finished", 0]);
	assert.match((await bench(where, scripts).run(resume, { files: ["src/b.ts"] }).done).text, /No puedo seguir ese plan/);
	writeFileSync(join(where.root, "src", "c.ts"), "// novedad\n");
	const some = bench(where, scripts);
	const reply = await some.run(resume, { files: ["src/a.ts"] }).done;
	assert.deepEqual([...new Set(some.seen.map((one) => one.step))], ["lector"]);
	assert.ok(reply.notes.some((note) => /uno: se repite, porque ya no da lo mismo .*novedad/.test(note)));
});

test("a failure of this machine ends the plan once, stops what was at work and gives the places back", async (t) => {
	const where = folder(t);
	const steps = [{ id: "uno", agent: READER, need: "cuelga" }, { id: "dos", agent: AUDITOR, need: "lector-dos" }];
	const alone = [profile({ limits: { ...CORE_LIMITS, maxAtOnce: 1 } }), profile({ alias: AUDITOR, model: "modelo-b", limits: { ...CORE_LIMITS, maxAtOnce: 1 } })];
	for (const how of ["throws", "rejects"] as const) {
		let broken = true;
		const wrap = (engine: CoreApiEngine): CoreApiEngine => (input) => {
			if (!broken || input.profile.alias !== AUDITOR) return engine(input);
			if (how === "throws") throw new Error(`disco lleno ${FAKE_KEY}`);
			return { ...engine(input), done: Promise.reject(new Error(`disco lleno ${FAKE_KEY}`)) };
		};
		let hangs = true;
		const cuelga: Turn = (request) => (hangs ? waitsForStop(request) : says("sin mirar"));
		const one = bench(where, { ...WHOLE_SCRIPTS, cuelga: [cuelga] }, { agents: alone, wrap });
		const reply = await one.done({ steps });
		assert.equal(reply.ok, false, how);
		assert.match(reply.text, /PODA Core no pudo seguir el plan: disco lleno/, how);
		assert.ok(!reply.text.includes(FAKE_KEY));
		broken = false;
		hangs = false;
		const again = await one.done({ steps });
		assert.match(again.text, /b vale 2/, "its places are free again");
	}
});

test("the key of one agent is not seen by another, nor kept", async (t) => {
	const where = folder(t);
	const other = "otra-clave-inventada-larga";
	writeFileSync(join(where.root, "src", "b.ts"), `// ${other}\n`);
	const agents = [profile(), profile({ alias: AUDITOR, model: "modelo-b", provider: { name: "segundo", keyEnv: "PODA_CORE_TEST_KEY_2" } })];
	const { done, seen } = bench(where, { ...WHOLE_SCRIPTS, "lector-dos": looks("src/b.ts", `dice ${other} (src/b.ts:1)`) }, { agents, env: { PODA_CORE_TEST_KEY_2: other } });
	const reply = await done(WHOLE);
	const all = JSON.stringify([seen.map((one) => one.request.messages), reply, readdirSync(where.logs).map((name) => readFileSync(join(where.logs, name), "utf8"))]);
	assert.ok(!all.includes(other));
});

test("idu_do shows a plan, starts it and records it as one run that wrote nothing", async (t) => {
	const where = folder(t);
	const { port, seen } = bench(where, WHOLE_SCRIPTS);
	const records: any[] = [];
	const options = { port, workingDir: where.root, clean: true, parent: "poda-terminal:t:1", floor: "normal", ledger: { record: (one: unknown) => void records.push(one), recent: () => [] } } as unknown as DelegateToolOptions;
	const textOf = async (args: object): Promise<string> => (await callDelegateTool(args, options)).content[0]!.text;
	assert.match(await textOf({}), /core\.plan\s+poda-core\s+el de cada paso · reads/);
	const answer = await textOf({ need: JSON.stringify(WHOLE), agent: "core.plan" });
	assert.match(answer, /a vale 1 en src\/a\.ts:1 y b vale 2[\s\S]*- uno: sin defectos según revisa/, answer);
	assert.equal(seen.length, 7);
	const runs = records.filter((one) => one.kind === "run");
	assert.deepEqual(runs.map((one) => [one.slot, one.harness, one.outcome, one.wrote]), [["core.plan", "poda-core", "finished", false]]);
	assert.match(await textOf({ need: "lee el proyecto", agent: "core.plan" }), /No inicié el plan/);
	assert.equal(seen.length, 7);
});
