import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cliDestination, cliEngine } from "../src/poda/core/cli-engine.js";
import { CORE_HARNESS, CORE_LIMITS, readCoreConfig, type CoreConfig } from "../src/poda/core/config.js";
import type { CoreOutcome, CoreResult } from "../src/poda/core/contract.js";
import { CorePlanner } from "../src/poda/core/planner.js";
import { withPodaCore } from "../src/poda/core/port.js";
import { resolvePodaAgent, type PodaAgentReply } from "../src/poda/terminal/agents.js";
import { pickForRole } from "../src/poda/terminal/role-pick.js";
import { CLI_AGENT, configOf, FAKE_KEY, fakeEngine, fakePort, KEY_ENV, known, profile } from "./poda-core-fakes.js";

const TASK = "Dónde se define el saludo y por dónde pasa";
const dir = process.cwd();
const env = { [KEY_ENV]: FAKE_KEY };
const never = () => assert.fail("nothing should start");
const sendOf = (slot: string, text = TASK) => ({ slot, text, sessionId: null, clean: true, workingDir: dir, onProgress: () => {}, contextFiles: [] });
const askOf = (slot: string, task = TASK) => ({ slot, task, files: [], workingDir: dir });

test("PODA Core off is the port it was given, with nothing done to it", () => {
	const port = fakePort();
	let reads = 0;
	assert.equal(withPodaCore(port, { engine: never, config: () => (reads++, { state: "off" }) }), port);
	assert.equal(reads, 1);
	assert.deepEqual(port.calls, []);
});

test("PODA Core on hands every call for a CLI on as it came", async () => {
	const bare = fakePort();
	const port = fakePort();
	const core = withPodaCore(port, { engine: never, config: () => configOf(profile()), env });
	const send = sendOf("explore-1");
	const ask = askOf("explore-1");
	const model = { slot: "explore-1", model: "x", workingDir: dir, previous: "y" };
	for (const one of [bare, core]) {
		one.resolveProfile!(ask);
		assert.deepEqual(await one.send(send).done, await fakePort().send(send).done);
		one.offer!("claude");
		one.brokerable!("claude");
		one.skills!(dir);
		await one.setModel!(model);
	}
	assert.deepEqual(port.calls, bare.calls);
	assert.equal(port.calls.find((one) => one.method === "send")!.args[0], send, "the very object, not a copy");
});

test("an agent of PODA Core is only had by its whole name", () => {
	const core = withPodaCore(fakePort(), { engine: never, config: () => configOf(profile()), env });
	const agents = core.list(dir);
	assert.deepEqual(agents.map((one) => one.slot), ["explore-1", "core.lectura"]);
	assert.ok("agent" in resolvePodaAgent("core.lectura", agents));
	for (const name of ["core", "poda-core", "api"]) assert.ok("error" in resolvePodaAgent(name, agents), name);
	assert.equal(pickForRole({ role: "explore", agents, standings: new Map(), history: [] })?.slot, "explore-1");
	assert.equal(pickForRole({ role: "core", agents, standings: new Map(), history: [] }), null);
	assert.deepEqual([core.offer!(CORE_HARNESS), core.brokerable!(CORE_HARNESS)], [[], []], "no server is handed to it");
});

test("where it would run is told before it starts, and a CLI account is not a key", async () => {
	const port = fakePort();
	const { engine, started } = fakeEngine("finished");
	const core = withPodaCore(port, { engine, config: () => configOf(profile()), env });
	const unseen = await core.send(sendOf("core.lectura")).done;
	assert.equal(unseen.outcome, "not_started");
	assert.match(unseen.text, /nadie ha visto todavía/);
	const shown = core.resolveProfile!(askOf("core.lectura"));
	assert.ok(!("error" in shown));
	assert.deepEqual([shown.harness, shown.model, shown.canWrite, shown.tier], ["poda-core", "simulado/modelo-a", false, "normal"]);
	assert.equal((await core.send(sendOf("core.lectura")).done).outcome, "finished");
	assert.equal((await core.send(sendOf("core.lectura")).done).outcome, "not_started", "a plan serves once");
	assert.equal(started.length, 1);

	const keyless = withPodaCore(port, { engine: never, config: () => configOf(profile()), env: { ANTHROPIC_CLI_LOGIN: "si" } });
	const refused = keyless.resolveProfile!(askOf("core.lectura"));
	assert.match((refused as { error: string }).error, /PODA_CORE_TEST_KEY.*La cuenta de una CLI no sirve/);
	assert.equal((await keyless.availability!(dir)).get("core.lectura")?.blocks, true);
	assert.deepEqual(port.calls.filter((one) => one.method === "send"), [], "nobody else got the work");
});

test("whatever changed since it was shown stops it, and nothing else runs instead", async () => {
	const changes: readonly [string, () => CoreConfig, Record<string, string>][] = [
		["model", () => configOf(profile({ model: "modelo-b" })), env],
		["account", () => configOf(profile({ provider: { account: "api:bbbbbbbbbbbb" } })), env],
		["address", () => configOf(profile({ provider: { endpoint: "https://otra.invalid/v1" } })), env],
		["key", () => configOf(profile()), { [KEY_ENV]: "otra-clave" }],
		["agent gone", () => configOf(profile({ alias: "core.otro" })), env],
		["turned off", () => ({ state: "off" }), env],
	];
	for (const [what, next, nextEnv] of changes) {
		let config: () => CoreConfig = () => configOf(profile());
		const live: Record<string, string> = { ...env };
		const port = fakePort();
		const core = withPodaCore(port, { engine: never, config: () => config(), env: live });
		assert.ok(!("error" in core.resolveProfile!(askOf("core.lectura"))));
		config = next;
		Object.assign(live, nextEnv);
		const reply = await core.send(sendOf("core.lectura")).done;
		assert.deepEqual([reply.outcome, reply.runId], ["not_started", null], what);
		assert.deepEqual(port.calls, [], what);
	}
});

test("a change while idu_do prepares the work is not taken as shown because it asks twice", async () => {
	const changes: readonly [() => CoreConfig, Record<string, string>, RegExp][] = [
		[() => configOf(profile({ model: "modelo-b" })), env, /simulado\/modelo-b, en api\.invalid/],
		// Under the same name and model: nothing but this would tell it.
		[() => configOf(profile({ provider: { endpoint: "https://otra.invalid/v1" } })), env, /simulado\/modelo-a, en otra\.invalid/],
		[() => configOf(profile({ provider: { account: "api:bbbbbbbbbbbb" } })), env, /cambió/],
		[() => configOf(profile()), { [KEY_ENV]: "otra-clave" }, /cambió/],
	];
	for (const [next, nextEnv, why] of changes) {
		let config: () => CoreConfig = () => configOf(profile());
		const live: Record<string, string> = { ...env };
		const { engine, started } = fakeEngine("finished");
		const core = withPodaCore(fakePort(), { engine, config: () => config(), env: live });
		core.list(dir);
		assert.ok(!("error" in core.resolveProfile!(askOf("core.lectura"))));
		config = next;
		Object.assign(live, nextEnv);
		for (const text of [`${TASK}, con una nota`, TASK]) {
			assert.match((core.resolveProfile!(askOf("core.lectura", text)) as { error: string }).error, why);
			assert.equal((await core.send(sendOf("core.lectura", text)).done).outcome, "not_started");
		}
		// Another work of the same turn, prepared at the same time, does not make it seen either.
		core.list(dir);
		assert.match((core.resolveProfile!(askOf("core.lectura")) as { error: string }).error, why);
		assert.equal(started.length, 0);
		const nextTurn = withPodaCore(fakePort(), { engine, config: () => config(), env: live });
		assert.ok(!("error" in nextTurn.resolveProfile!(askOf("core.lectura"))));
		assert.equal((await nextTurn.send({ ...sendOf("core.lectura"), sessionId: "CORE-anterior" }).done).outcome, "finished");
		assert.equal(started[0]!.request.sessionId, "CORE-anterior", "the engine is who looks at the session");
	}
});

test("a provider sees no data above what was declared for it", () => {
	const planner = (dataTier: "libre" | "normal" | "critico") => new CorePlanner({ config: () => configOf(profile({ provider: { dataTier } })), env });
	const ask = (task: string, dataFloor?: "critico") => ({ alias: "core.lectura", task, workingDir: dir, files: [], sessionId: null, askedBy: "t", ...(dataFloor ? { dataFloor } : {}) });
	const refusal = (result: ReturnType<CorePlanner["resolve"]>) => (result.ok ? null : result.refusal);
	assert.equal(refusal(planner("libre").resolve(ask(TASK))), "tier_not_allowed");
	assert.equal(refusal(planner("normal").resolve(ask(TASK))), null);
	assert.equal(refusal(planner("normal").resolve(ask(TASK, "critico"))), "tier_not_allowed");
	assert.equal(refusal(planner("normal").resolve(ask("Mira dónde se guarda la contraseña"))), "tier_not_allowed");
	assert.equal(refusal(planner("critico").resolve(ask(TASK, "critico"))), null);
});

test("the same task by a CLI and by an API gives the same kind of result, however it ends", async () => {
	const cases: readonly [CoreOutcome, Partial<PodaAgentReply>, Partial<CoreResult>][] = [
		["finished", {}, {}],
		["incomplete", { outcome: "incomplete" }, {}],
		["failed", { ok: false, outcome: "failed", errorClass: "RATE_LIMITED", failureOrigin: "provider_or_account" }, { errorClass: "RATE_LIMITED", failureOrigin: "provider_or_account" }],
		["uncertain", { ok: false, outcome: "unknown" }, { accountPartial: true }],
		["cancelled", { ok: false, outcome: "stopped", stop: "stopped", partial: "a medias" }, { partial: "a medias" }],
	];
	for (const [outcome, cliReply, apiResult] of cases) {
		const request = { alias: "explore-1", task: TASK, workingDir: dir, files: [], sessionId: null, askedBy: "t" };
		const plan = { id: "p", destination: cliDestination(CLI_AGENT), tier: "normal" as const, tierReason: "" };
		const byCli = await cliEngine(fakePort(cliReply)).start({ request, plan }).done;
		const { engine } = fakeEngine(outcome, apiResult);
		const core = withPodaCore(fakePort(), { engine, config: () => configOf(profile()), env });
		core.resolveProfile!(askOf("core.lectura"));
		const byApi = await core.send(sendOf("core.lectura")).done;
		assert.equal(byCli.outcome, outcome);
		assert.equal(byCli.text, byApi.text);
		assert.equal(byCli.errorClass, byApi.errorClass);
		assert.equal(byCli.partial, byApi.partial);
		assert.equal(byApi.outcome, { finished: "finished", incomplete: "incomplete", failed: "failed", uncertain: "unknown", cancelled: "stopped", refused: "not_started" }[outcome]);
		assert.equal(byApi.runId, "CORE-1", "what reached its provider keeps its run, also when it failed");
		assert.deepEqual([byCli.resolved.engine, byCli.resolved.cli.known, byCli.observed.model.known], ["cli", true, true]);
	}
});

test("a CLI whose stop nobody confirmed is uncertain, and one that never started spent nothing", async () => {
	const request = { alias: "explore-1", task: TASK, workingDir: dir, files: [], sessionId: null, askedBy: "t" };
	const plan = { id: "p", destination: cliDestination(CLI_AGENT), tier: "normal" as const, tierReason: "" };
	const run = cliEngine(fakePort(async (cancelled) => (await cancelled, { ok: false, outcome: "unknown", stop: "unconfirmed" }))).start({ request, plan });
	run.cancel();
	assert.equal((await run.done).outcome, "uncertain");
	const none = await cliEngine(fakePort({ ok: false, outcome: "not_started", runId: null })).start({ request, plan }).done;
	assert.deepEqual([none.outcome, none.started], ["failed", false]);
});

test("an agent of PODA Core is stopped, has its place back and is limited in number", async () => {
	const { engine } = fakeEngine("cancelled", { text: "Cancelado." }, true);
	const core = withPodaCore(fakePort(), { engine, config: () => configOf(profile({ limits: { ...CORE_LIMITS, maxAtOnce: 1 } })), env });
	const start = (text: string) => (core.resolveProfile!(askOf("core.lectura", text)), core.send(sendOf("core.lectura", text)));
	const first = start("uno");
	assert.match((await start("dos").done).text, /ya tiene 1 trabajos en marcha/);
	assert.equal(first.glance!()!.counts!.reads, 1);
	first.cancel();
	assert.equal((await first.done).stop, "stopped");
	assert.equal((await first.retryStop!()).outcome, "stopped");
	const third = start("tres");
	third.cancel();
	assert.equal((await third.done).outcome, "stopped", "the place was free again");
});

test("the model that answered is told apart from the one asked for", async () => {
	const { engine } = fakeEngine("finished", { observed: { model: known("modelo-b") }, notes: ["respondió modelo-b"] });
	const core = withPodaCore(fakePort(), { engine, config: () => configOf(profile()), env });
	core.resolveProfile!(askOf("core.lectura"));
	const reply = await core.send(sendOf("core.lectura")).done;
	assert.deepEqual([reply.model, reply.reportedModel, reply.own], ["simulado/modelo-a", "modelo-b", ["respondió modelo-b"]]);
});

test("poda-core.json: absent or not on is off, and what is wrong is said without repeating it", () => {
	const home = mkdtempSync(join(tmpdir(), "poda-core-config-"));
	try {
		const path = join(home, "poda-core.json");
		assert.deepEqual(readCoreConfig(path), { state: "off" });
		const good = { enabled: true, providers: { local: { endpoint: "http://127.0.0.1:9/v1", dataTier: "normal" }, uno: { endpoint: "https://api.invalid/v1", keyEnv: "UNA_CLAVE", account: "personal" } }, agents: { "core.lectura": { provider: "uno", model: "casa/modelo", limits: { maxTurns: 3 } } } };
		const read = (value: unknown): CoreConfig => (writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)), readCoreConfig(path));
		assert.deepEqual(read({ ...good, enabled: "true" }), { state: "off" });
		const on = read(good);
		assert.equal(on.state, "on");
		const agent = on.state === "on" ? on.agents.get("core.lectura")! : assert.fail();
		assert.deepEqual([agent.limits.maxTurns, agent.limits.maxMs, agent.provider.dataTier], [3, CORE_LIMITS.maxMs, "libre"], "undeclared data is the least");
		assert.ok(!JSON.stringify(agent.provider.account).includes("personal"));
		const provider = (over: object) => ({ ...good, providers: { uno: { ...good.providers.uno, ...over } } });
		const bad: readonly [string, unknown][] = [
			["not JSON", `{ "enabled": true, ${FAKE_KEY}`],
			["a key where its name goes", provider({ keyEnv: FAKE_KEY })],
			["a key in the address", provider({ endpoint: `https://api.invalid/v1?key=${FAKE_KEY}` })],
			["a field of its own for the key", provider({ apiKey: FAKE_KEY })],
			["no encryption", provider({ endpoint: "http://api.invalid/v1" })],
			["no key outside this machine", provider({ keyEnv: null })],
			["a tier that does not exist", provider({ dataTier: "todo" })],
			["a name that a role would choose", { ...good, agents: { "core-1": good.agents["core.lectura"] } }],
			["a name that part of it would reach", { ...good, agents: { "core.lectura-1": good.agents["core.lectura"] } }],
			["a provider that is not there", { ...good, agents: { "core.lectura": { provider: "otro", model: "m" } } }],
			["no end to it", { ...good, agents: { "core.lectura": { provider: "uno", model: "m", limits: { maxTurns: 1e9 } } } }],
		];
		for (const [what, value] of bad) {
			const config = read(value);
			assert.equal(config.state, "invalid", what);
			assert.ok(!JSON.stringify(config).includes(FAKE_KEY), what);
			const core = withPodaCore(fakePort(), { engine: never, config: () => config });
			assert.ok("error" in core.resolveProfile!(askOf(core.list(dir).at(-1)!.slot)), what);
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
