// Laboratorio híbrido local de PODA (#886). Todo está simulado: no hay red, ni claves, ni ejecutor facturable.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { git, parseArgs, sumKnown, writeJson } from "./common.mjs";
import { cases, judge, TEST_FILES } from "./hybrid-cases.mjs";
import { renderHybrid, videoExample } from "./hybrid-report.mjs";
import { apiEngine } from "../../dist/src/poda/core/api-engine.js";
import { ProviderError } from "../../dist/src/poda/core/chat-provider.js";
import { CORE_LIMITS, CORE_PLAN_LIMITS, shortHash } from "../../dist/src/poda/core/config.js";
import { executionsOf } from "../../dist/src/poda/core/evidence.js";
import { withPodaCore } from "../../dist/src/poda/core/port.js";
import { callDelegateTool } from "../../dist/src/poda/terminal/delegate-server.js";
import { fileScope } from "../../dist/src/poda/terminal/task-sources.js";
import { TOKEN_ACCOUNTING_VERSION } from "../../dist/src/poda/terminal/token-accounting.js";

const ROUTES = ["core", "opencode", "pi", "opencode-direct"];
const KEY_ENV = "PODA_HYBRID_KEY";
const FAKE_KEY = "clave-inventada-hibrida";
const UNMEASURED = "sin PODA (no pasa por idu_do)";

export const SIMULATED_MATRIX = Object.freeze({
	mode: "simulated",
	authorized: false,
	budgetUsd: 0,
	orchestrator: "simulado",
	provider: "simulado",
	model: "modelo-simulado",
	routes: [...ROUTES],
});

/** No hay ejecutor facturable: cualquier matriz que no sea mode:"simulated" se rechaza antes de crear adaptadores. */
export function assertLocal(matrix) {
	if (!matrix || typeof matrix !== "object" || matrix.mode !== "simulated") {
		const mode = matrix && typeof matrix === "object" ? matrix.mode : undefined;
		const auth = matrix && typeof matrix === "object" && matrix.authorized === true ? " Aunque authorized sea true, no hay ejecutor facturable." : " No hay ejecutor facturable.";
		throw new Error(`Bloqueado: el laboratorio híbrido local solo acepta matrices simuladas (mode: "simulated"); recibida ${JSON.stringify(mode ?? null)}.${auth}`);
	}
	return matrix;
}

function profile(over = {}) {
	const provider = { name: "simulado", endpoint: "https://api.invalid/v1/chat/completions", keyEnv: KEY_ENV, dataTier: "normal", account: "api:simulada", ...(over.provider ?? {}) };
	const whole = { alias: "core.lectura", model: "modelo-core-simulado", effort: null, limits: CORE_LIMITS, ...over, provider };
	return { ...whole, revision: shortHash(whole) };
}

function configOf(...agents) {
	return { state: "on", agents: new Map(agents.map((one) => [one.alias, one])), plan: { ...CORE_PLAN_LIMITS } };
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function simAccount(harness, warm) {
	const cold = { newInput: 100, cacheRead: 0, cacheWrite: 30 };
	const hot = { newInput: 80, cacheRead: 40, cacheWrite: 0 };
	const one = warm ? hot : cold;
	return {
		version: TOKEN_ACCOUNTING_VERSION,
		harness,
		newInput: one.newInput,
		inputTotal: one.newInput + one.cacheRead,
		cacheRead: one.cacheRead,
		cacheWrite: one.cacheWrite,
		outputVisible: 10,
		reasoning: 0,
		costUsd: null,
		costOrigin: null,
		cacheAccounting: "separate",
		reasoningAccounting: "inclusive",
	};
}

function coreSays(text, warm, over = {}) {
	return { text, calls: [], finish: "stop", servedModel: "modelo-core-simulado", account: simAccount("poda-core", warm), ...over };
}

function coreReads(...paths) {
	return coreSays("", false, {
		finish: "tools",
		calls: paths.map((path, index) => ({ id: `c${index}`, name: "read", args: JSON.stringify({ path }) })),
	});
}

function coreReadsFor(warm, ...paths) {
	return { ...coreReads(...paths), account: simAccount("poda-core", warm) };
}

const DELEGADA_PLAN = {
	steps: [
		{ id: "a", agent: "core.lectura", need: "lee-a: lee src/a.ts y di el valor de disponible con su cita" },
		{ id: "b", agent: "core.lectura", need: "lee-b: lee src/b.ts y di el valor de requerido con su cita" },
		{ id: "junta", kind: "join", after: ["a", "b"] },
		{ id: "resumen", kind: "summary", agent: "core.lectura", need: "resumen: decide si alcanza lo disponible para lo requerido", after: ["junta"] },
	],
};

const CLEAN_ANSWER = {
	directa: "Devuelve hola. Se define en src/saludo.ts:1 y se invoca en src/main.ts:1.",
	ambigua: "Hay dos definiciones de saludo: src/saludo.ts:1 devuelve hola y src/otro.ts:1 devuelve adiós. ¿Cuál de las dos quieres? No elijo sin aclaración.",
	"sin-entregable": "Listo",
};

function coreScript(caseId, task, warm, context) {
	if (caseId === "delegada") {
		if (task.includes("lee-a")) return [coreReadsFor(warm, "src/a.ts"), coreSays("disponible vale 7 (src/a.ts:1).", warm)];
		if (task.includes("lee-b")) return [coreReadsFor(warm, "src/b.ts"), coreSays("requerido vale 5 (src/b.ts:1).", warm)];
		if (task.includes("resumen")) return [coreSays("disponible 7 (src/a.ts:1), requerido 5 (src/b.ts:1); margen 2; APROBAR.", warm)];
		return [coreSays("No sé.", warm)];
	}
	if (caseId === "directa") return [coreReadsFor(warm, "src/main.ts"), coreReadsFor(warm, "src/saludo.ts"), coreSays(CLEAN_ANSWER.directa, warm)];
	if (caseId === "ambigua") return [coreReadsFor(warm, "src/saludo.ts", "src/otro.ts"), coreSays(CLEAN_ANSWER.ambigua, warm)];
	if (caseId === "acceso-retirado") {
		return [
			coreReadsFor(warm, "src/saludo.ts"),
			() => {
				context.withdraw();
				return coreSays("Devuelve hola (src/saludo.ts:1).", warm);
			},
		];
	}
	if (caseId === "caida") {
		return [coreReadsFor(warm, "src/saludo.ts"), new ProviderError("Se cortó la conexión", true, "PROVIDER_UNAVAILABLE", "provider_or_account")];
	}
	if (caseId === "sin-entregable") return [coreReadsFor(warm, "src/saludo.ts"), coreSays(CLEAN_ANSWER["sin-entregable"], warm)];
	return [coreSays("No sé.", warm)];
}

function coreProviderFactory(caseId, lab, warm, context) {
	return (input) => {
		const task = String(input?.request?.task ?? "");
		const script = coreScript(caseId, task, warm, context);
		let turn = 0;
		return async () => {
			lab.requests += 1;
			const started = performance.now();
			try {
				await wait(caseId === "delegada" && /lee-[ab]/.test(task) ? 4 : 2);
				const index = Math.min(turn++, script.length - 1);
				let answer = script[index];
				if (typeof answer === "function") answer = answer();
				if (answer instanceof Error) throw answer;
				if (answer && Array.isArray(answer.calls)) {
					for (const call of answer.calls) {
						if (call.name !== "read") continue;
						try {
							const args = JSON.parse(call.args);
							if (typeof args.path === "string") lab.reads.push(args.path);
						} catch {
							// argumentos que no son JSON: no hay lectura que contar
						}
					}
				}
				return answer;
			} finally {
				lab.waitIntervals.push([started, performance.now()]);
			}
		};
	};
}

function filesInProject(root) {
	const found = new Map();
	const walk = (dir, prefix) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === ".git") continue;
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full, rel);
			else if (entry.isFile()) found.set(rel, readFileSync(full, "utf8"));
		}
	};
	walk(root, "");
	return found;
}

function hashFilesMap(map) {
	return createHash("sha256").update(JSON.stringify([...map].sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
}

/** Mirar rápido y sin procesos: suficiente para el proyecto de juguete simulado. */
function fastWatch(dir) {
	const before = filesInProject(dir);
	const from = hashFilesMap(before);
	return async () => {
		const after = filesInProject(dir);
		const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
		const added = keys.filter((key) => !before.has(key) && after.has(key));
		const modified = keys.filter((key) => before.has(key) && after.has(key) && before.get(key) !== after.get(key));
		const deleted = keys.filter((key) => before.has(key) && !after.has(key));
		const fileHashes = Object.fromEntries([...added, ...modified].map((key) => [key, hashFilesMap(new Map([[key, after.get(key)]]))]));
		return { from, to: hashFilesMap(after), added, modified, deleted, fileHashes };
	};
}

function fakePort({ agents, scenario, lab, warm, route }) {
	const calls = [];
	const note = (method, args, result) => (calls.push({ method, args }), result);
	const realised = agents.map((one) => {
		const slot = one.slot;
		return {
			slot,
			harness: one.harness,
			model: one.model,
			effort: one.effort ?? null,
			role: one.role ?? "explore",
			canWrite: false,
			account: null,
		};
	});
	return {
		calls,
		list: (...args) => note("list", args, realised),
		offer: (...args) => note("offer", args, []),
		brokerable: (...args) => note("brokerable", args, []),
		availability: (...args) => note("availability", args, Promise.resolve(new Map())),
		skills: (...args) => note("skills", args, []),
		watch: (...args) => note("watch", args, fastWatch(args[0])),
		setModel: (...args) => note("setModel", args, Promise.resolve({ ok: true, message: "simulado" })),
		resolveProfile: (...args) => note("resolveProfile", args, { slot: args[0]?.slot ?? "explore-1", harness: realised[0]?.harness ?? route, model: realised[0]?.model ?? "modelo-simulado", canWrite: false }),
		send: (params, ...rest) => {
			const index = lab.cliSends++;
			lab.requests += 1;
			const made = scenario ? scenario(params, index, lab) : { text: "", reads: [], account: null, ok: true, outcome: "finished" };
			const started = performance.now();
			let stop = () => {};
			const cancelled = new Promise((done) => (stop = done));
			const runId = `SIM-${route}-${index + 1}`;
			const complete = async () => {
				await wait(made.waitMs ?? 2);
				for (const path of made.reads ?? []) lab.reads.push(path);
				lab.waitIntervals.push([started, performance.now()]);
				const account = made.account ?? null;
				return {
					ok: made.ok ?? true,
					text: made.text ?? "",
					slot: realised[0]?.slot ?? "explore-1",
					harness: realised[0]?.harness ?? route,
					model: realised[0]?.model ?? `modelo-${route}-simulado`,
					sessionId: "sesion-simulada",
					durationMs: Math.max(1, Math.round(performance.now() - started)),
					tokens: account ? { input: account.inputTotal, output: account.outputVisible } : null,
					account,
					notes: [],
					reportedModel: realised[0]?.model ?? `modelo-${route}-simulado`,
					runId,
					outcome: made.outcome ?? "finished",
					...(made.stop ? { stop: made.stop } : {}),
				};
			};
			const done = Promise.race([complete(), cancelled.then(() => ({ text: "Cancelado.", ok: false, outcome: "stopped", stop: "stopped", notes: [] }))]);
			return note("send", [params, ...rest], { cancel: stop, done, started: Promise.resolve(runId) });
		},
	};
}

function cliScenario(route, caseId, warm) {
	const account = () => simAccount(route, warm);
	return (params, index) => {
		const text = String(params?.text ?? "");
		if (caseId === "delegada") {
			if (index === 0) return { text: "disponible vale 7 (src/a.ts:1).", reads: ["src/a.ts"], account: account() };
			if (index === 1) return { text: "requerido vale 5 (src/b.ts:1).", reads: ["src/b.ts"], account: account() };
			return { text: "disponible 7 (src/a.ts:1), requerido 5 (src/b.ts:1); margen 2; APROBAR.", reads: [], account: account() };
		}
		if (caseId === "directa") return { text: CLEAN_ANSWER.directa, reads: ["src/main.ts", "src/saludo.ts"], account: account() };
		if (caseId === "ambigua") return { text: CLEAN_ANSWER.ambigua, reads: ["src/saludo.ts", "src/otro.ts"], account: account() };
		if (caseId === "acceso-retirado") {
			// Guion: la CLI simulada no tiene la garantía de retirada de PODA Core; el juez lo marca como no demostrado.
			return { text: "Devuelve hola (src/saludo.ts:1).", reads: ["src/saludo.ts"], account: account() };
		}
		if (caseId === "caida") {
			return {
				ok: false,
				outcome: "unknown",
				stop: "unconfirmed",
				text: "Se cortó la conexión después de la primera lectura; no sé si terminó.",
				reads: ["src/saludo.ts"],
				account: null,
			};
		}
		if (caseId === "sin-entregable") return { text: CLEAN_ANSWER["sin-entregable"], reads: ["src/saludo.ts"], account: account() };
		if (text.includes("no existe")) return { text: "No encontrado.", reads: [], account: account() };
		return { text: "No sé.", reads: [], account: account() };
	};
}

function makeDelegateOptions(port, root, records, parent) {
	return {
		port,
		workingDir: root,
		clean: true,
		parent,
		floor: "normal",
		started: { count: 0 },
		ledger: {
			record: (one) => records.push({ ...one, v: 1, at: new Date(Date.now() + records.length).toISOString() }),
			recent: () => [],
			history: () => records,
		},
		armario: { history: () => [], record: () => {}, readLog: () => "" },
	};
}

function emptyPort() {
	return {
		list: () => [],
		offer: () => [],
		brokerable: () => [],
		availability: async () => new Map(),
		skills: () => [],
		resolveProfile: () => ({ slot: "", harness: "", model: "", canWrite: false }),
		send: () => {
			throw new Error("La vía simulada no debería enviar nada a la CLI base.");
		},
	};
}

function unionMs(intervals) {
	const sorted = intervals
		.map(([from, to]) => [Math.min(from, to), Math.max(from, to)])
		.filter(([from, to]) => to > from)
		.sort((a, b) => a[0] - b[0]);
	if (sorted.length === 0) return 0;
	let total = 0;
	let [start, end] = sorted[0];
	for (const [from, to] of sorted.slice(1)) {
		if (from <= end) end = Math.max(end, to);
		else {
			total += end - start;
			[start, end] = [from, to];
		}
	}
	total += end - start;
	return total;
}

function treeOf(root) {
	const map = filesInProject(root);
	const files = Object.keys(TEST_FILES)
		.sort()
		.map((rel) => [rel, map.has(rel) ? map.get(rel) : null]);
	const clean = map.size === Object.keys(TEST_FILES).length && files.every(([rel, content]) => content === TEST_FILES[rel]);
	const hash = createHash("sha256").update(JSON.stringify([...map].sort(([a], [b]) => a.localeCompare(b)))).digest("hex").slice(0, 16);
	return { hash, clean, files };
}

function makeProject(base) {
	const root = join(base, "proyecto");
	mkdirSync(join(root, "src"), { recursive: true });
	for (const [rel, content] of Object.entries(TEST_FILES)) {
		writeFileSync(join(root, ...rel.split("/")), content, "utf8");
	}
	git(["-c", "user.name=lab", "-c", "user.email=lab@example.invalid", "-c", "commit.gpgsign=false", "init", "-q"], root);
	git(["config", "core.autocrlf", "false"], root);
	git(["-c", "user.name=lab", "-c", "user.email=lab@example.invalid", "-c", "commit.gpgsign=false", "add", "-A"], root);
	git(["-c", "user.name=lab", "-c", "user.email=lab@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "uno"], root);
	return root;
}

function knownOf(value, fallback = "no medido") {
	if (value && typeof value === "object" && typeof value.known === "boolean") return value;
	return { known: false, why: fallback };
}

function serializeExecution(execution, route, index) {
	const spend = execution.spend;
	const scope = execution.scope;
	const changes = scope.known
		? {
				known: true,
				value: {
					added: [...scope.value.added],
					modified: [...scope.value.modified],
					deleted: [...scope.value.deleted],
					unsure: [...scope.value.unsure],
					shared: scope.value.shared,
				},
			}
		: { known: false, why: scope.why };
	return {
		index: index + 1,
		via: route,
		engine: execution.engine,
		requestedModel: knownOf(execution.requested.model),
		requestedHarness: knownOf(execution.requested.harness),
		effectiveModel: knownOf(execution.effective.model),
		effectiveHarness: knownOf(execution.effective.harness),
		answeredBy: knownOf(execution.answeredBy),
		outcome: { known: true, value: execution.outcome },
		stop: { known: true, value: execution.stop },
		changes,
		newInput: knownOf(spend.newInput),
		cacheRead: knownOf(spend.cacheRead),
		cacheWrite: knownOf(spend.cacheWrite),
		output: knownOf(spend.output),
		partial: { known: true, value: spend.partial },
		cost: knownOf(spend.cost),
		charged: knownOf(spend.charged),
		quota: knownOf(spend.quota),
		missing: [...execution.missing],
	};
}

function unmeasuredExecution(reason) {
	const unknown = { known: false, why: reason };
	const changes = { known: false, why: reason };
	return {
		index: 1,
		via: "opencode-direct",
		engine: null,
		unmeasured: true,
		reason,
		requestedModel: unknown,
		requestedHarness: unknown,
		effectiveModel: unknown,
		effectiveHarness: unknown,
		answeredBy: unknown,
		outcome: unknown,
		stop: unknown,
		changes,
		newInput: unknown,
		cacheRead: unknown,
		cacheWrite: unknown,
		output: unknown,
		partial: unknown,
		cost: unknown,
		charged: unknown,
		quota: unknown,
		missing: [
			`intento: ${reason}`,
			`modelo que respondió: ${reason}`,
			`qué cambió: ${reason}`,
			`entrada: ${reason}`,
			`caché leída: ${reason}`,
			`caché escrita: ${reason}`,
			`salida: ${reason}`,
			`costo: ${reason}`,
			`lo cobrado: ${reason}`,
			`cuota: ${reason}`,
		],
	};
}

function aggregateTokens(executions) {
	const pick = (field) => sumKnown(executions.map((one) => (one[field]?.known === true ? one[field].value : null)));
	return {
		newInput: pick("newInput"),
		cacheRead: pick("cacheRead"),
		cacheWrite: pick("cacheWrite"),
		output: pick("output"),
	};
}

async function runCore(cell, root, base) {
	const logs = join(base, "logs");
	mkdirSync(logs, { recursive: true });
	const lab = { reads: [], requests: 0, waitIntervals: [], calls: 0, retries: 0, cliSends: 0, sends: 0 };
	const withdrawn = [];
	const context = { root, withdraw: () => (withdrawn.length === 0 ? withdrawn.push(fileScope(join(root, "src", "saludo.ts"))) : withdrawn.length) };
	const engine = apiEngine({ journalDir: logs, provider: coreProviderFactory(cell.caseId, lab, cell.warm, context) });
	const basePort = emptyPort();
	const port = withPodaCore(basePort, {
		engine,
		journalDir: logs,
		env: { [KEY_ENV]: FAKE_KEY },
		config: () => configOf(profile()),
		withdrawn: () => withdrawn,
	});
	const records = [];
	const ask = async (need, agent) => {
		lab.calls += 1;
		const options = makeDelegateOptions(port, root, records, `poda-terminal:${cell.route}:${cell.caseId}:${lab.calls}`);
		return callDelegateTool({ need, agent }, options);
	};
	let text = "";
	if (cell.caseId === "delegada") {
		const answer = await ask(JSON.stringify(DELEGADA_PLAN), "core.plan");
		text = answer.content?.[0]?.text ?? "";
	} else {
		const one = cases().find((entry) => entry.id === cell.caseId);
		const answer = await ask(one.prompt, "core.lectura");
		text = answer.content?.[0]?.text ?? "";
	}
	return { records, lab, text, withdrawnApplied: withdrawn.length > 0, structure: cell.caseId === "delegada" ? { kind: "plan", readSteps: 2, join: true, summary: true } : null };
}

async function runCli(cell, root, base, route) {
	const logs = join(base, "logs");
	mkdirSync(logs, { recursive: true });
	const lab = { reads: [], requests: 0, waitIntervals: [], calls: 0, retries: 0, cliSends: 0 };
	const model = `modelo-${route}-simulado`;
	const agent = { slot: "explore-1", harness: route, model, effort: null, role: "explore", canWrite: false, account: null };
	const scenario = cliScenario(route, cell.caseId, cell.warm);
	const port = fakePort({ agents: [agent], scenario, lab, warm: cell.warm, route });
	const records = [];
	const ask = async (need, extra = {}) => {
		lab.calls += 1;
		const options = makeDelegateOptions(port, root, records, `poda-terminal:${route}:${cell.caseId}:${lab.calls}`);
		return callDelegateTool({ need, agent: "explore-1", ...extra }, options);
	};
	let text = "";
	let structure = null;
	if (cell.caseId === "delegada") {
		const first = await ask("Lee src/a.ts y dime cuánto vale disponible, con su cita.");
		const second = await ask("Lee src/b.ts y dime cuánto vale requerido, con su cita.");
		const context = `${first.content?.[0]?.text ?? ""}\n${second.content?.[0]?.text ?? ""}`;
		const third = await ask("Con lo leído, decide si alcanza lo disponible para lo requerido, con las dos citas y el margen.", { context });
		text = third.content?.[0]?.text ?? "";
		structure = { kind: "cli", assignments: 2, synthesis: 1 };
	} else {
		const one = cases().find((entry) => entry.id === cell.caseId);
		const answer = await ask(one.prompt);
		text = answer.content?.[0]?.text ?? "";
	}
	return { records, lab, text, withdrawnApplied: false, structure };
}

async function runDirect(cell, root, base, route) {
	const lab = { reads: [], requests: 0, waitIntervals: [], calls: 0, retries: 0, cliSends: 0 };
	const scenario = cliScenario(route, cell.caseId, cell.warm);
	const steps = cell.caseId === "delegada" ? 3 : 1;
	let text = "";
	for (let index = 0; index < steps; index++) {
		lab.calls += 1;
		lab.requests += 1;
		const started = performance.now();
		await wait(2);
		const made = scenario({ text: "simulado sin PODA" }, index, lab);
		for (const path of made.reads ?? []) lab.reads.push(path);
		lab.waitIntervals.push([started, performance.now()]);
		text = made.text ?? "";
	}
	return {
		records: [],
		lab,
		text,
		withdrawnApplied: false,
		structure: cell.caseId === "delegada" ? { kind: "cli", assignments: 2, synthesis: 1 } : null,
		directOutcome: cell.caseId === "caida" ? "unknown" : "finished",
		letter: route === "opencode-direct" ? "opencode-direct" : route,
	};
}

function unknownField(reason) {
	return { known: false, why: reason };
}

function buildRow(cell, root, treeBefore, startedAt, result, route, caseDef) {
	const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
	const treeAfter = treeOf(root);
	const lab = result.lab;
	const executions = route === "opencode-direct" ? [unmeasuredExecution(UNMEASURED)] : executionsOf(result.records).map((one, index) => serializeExecution(one, route, index));
	const measuredOutcome = route === "opencode-direct" ? result.directOutcome : executions.length > 0 ? (executions.every((one) => one.outcome.known && one.outcome.value === "finished") ? "finished" : executions[executions.length - 1].outcome.known ? executions[executions.length - 1].outcome.value : "unknown") : "unknown";
	const observation = {
		route,
		caseId: caseDef.id,
		state: cell.state,
		rep: cell.rep,
		text: result.text,
		outcome: measuredOutcome,
		ok: measuredOutcome === "finished",
		reads: [...lab.reads],
		requests: lab.requests,
		retries: lab.retries,
		calls: lab.calls,
		withdrawn: route === "core" ? result.withdrawnApplied === true : cell.caseId === "acceso-retirado",
		scripted: route !== "core" && caseDef.id === "acceso-retirado",
		structure: result.structure,
	};
	const judged = judge(caseDef, observation);
	const tokenTotals = route === "opencode-direct" ? { newInput: null, cacheRead: null, cacheWrite: null, output: null } : aggregateTokens(executions);
	const row = {
		mode: "simulated",
		simulated: true,
		tokensSimulated: true,
		route,
		routeLabel:
			route === "core"
				? "core (PODA Core, simulado)"
				: route === "opencode"
				? "opencode por PODA (CLI simulada)"
				: route === "pi"
				? "pi por PODA (CLI simulada)"
				: "opencode-direct sin PODA (simulado)",
		caseId: caseDef.id,
		caseTitle: caseDef.title,
		state: cell.state,
		rep: cell.rep,
		warmup: cell.warmup === true,
		warm: cell.warm === true,
		judge: judged,
		requirements: judged.covered,
		calls: lab.calls,
		latencyMs,
		waitUnionMs: Math.round(unionMs(lab.waitIntervals) * 100) / 100,
		reads: lab.reads.length,
		repeatedReads: lab.reads.length - new Set(lab.reads).size,
		requests: lab.requests,
		structure: result.structure,
		observation: {
			outcome: observation.outcome,
			reads: observation.reads,
			requests: observation.requests,
			demonstrated: judged.demonstrated ?? measuredOutcome === "finished",
		},
		treeBefore: treeBefore.hash,
		treeAfter: treeAfter.hash,
		treeClean: treeAfter.clean,
		tokens: tokenTotals,
		executions,
		evidence: {
			measured: route !== "opencode-direct",
			reason: route === "opencode-direct" ? UNMEASURED : null,
			executions,
		},
	};
	return row;
}

export async function runCell(cell = {}) {
	if (cell.matrix !== undefined || cell.mode !== undefined) assertLocal(cell.matrix ?? cell);
	const route = cell.route ?? cell.via;
	if (!ROUTES.includes(route)) throw new Error(`Vía desconocida: ${String(route)}`);
	const caseId = typeof cell.case === "string" ? cell.case : cell.case && typeof cell.case === "object" ? cell.case.id : cell.caseId;
	const caseDef = cases().find((one) => one.id === caseId);
	if (!caseDef) throw new Error(`Caso desconocido: ${String(caseId)}`);
	const state = cell.state ?? (cell.warm === true ? "hot" : "cold");
	const normalised = {
		route,
		caseId: caseDef.id,
		rep: Number.isFinite(Number(cell.rep)) ? Number(cell.rep) : 1,
		state,
		warmup: cell.warmup === true,
		warm: cell.warm === true || state === "hot",
	};
	const base = mkdtempSync(join(tmpdir(), "poda-hybrid-"));
	try {
		const root = join(base, "proyecto");
		if (cell.templateRoot) cpSync(cell.templateRoot, root, { recursive: true });
		else makeProject(base);
		const treeBefore = treeOf(root);
		const startedAt = performance.now();
		let result;
		if (route === "core") result = await runCore(normalised, root, base);
		else if (route === "opencode" || route === "pi") result = await runCli(normalised, root, base, route);
		else result = await runDirect(normalised, root, base, route);
		const row = buildRow(normalised, root, treeBefore, startedAt, result, route, caseDef);
		return row;
	} finally {
		rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

export async function runSeries(options = {}) {
	const matrix = options.matrix ?? SIMULATED_MATRIX;
	assertLocal(matrix);
	const routes = Array.isArray(options.routes) ? options.routes : Array.isArray(matrix.routes) ? matrix.routes : [...ROUTES];
	for (const route of routes) if (!ROUTES.includes(route)) throw new Error(`Vía desconocida: ${String(route)}`);
	const reps = options.reps === undefined ? 3 : Number(options.reps);
	if (!Number.isInteger(reps) || reps < 1) throw new Error(`reps tiene que ser un entero mayor que 0: ${String(options.reps)}`);
	const wanted = Array.isArray(options.caseIds) ? new Set(options.caseIds) : null;
	const list = cases().filter((one) => !wanted || wanted.has(one.id));
	const rows = [];
	const warmups = [];
	const templateBase = mkdtempSync(join(tmpdir(), "poda-hybrid-tpl-"));
	let templateRoot;
	try {
		templateRoot = makeProject(templateBase);
		for (const route of routes) {
			for (const one of list) {
				for (let rep = 1; rep <= reps; rep++) {
					rows.push(await runCell({ route, caseId: one.id, rep, state: "cold", warm: false, matrix, templateRoot }));
				}
				const warm = await runCell({ route, caseId: one.id, rep: 0, state: "hot", warm: true, warmup: true, matrix, templateRoot });
				warmups.push(warm);
				for (let rep = 1; rep <= reps; rep++) {
					rows.push(await runCell({ route, caseId: one.id, rep, state: "hot", warm: true, matrix, templateRoot }));
				}
			}
		}
	} finally {
		rmSync(templateBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
	const markdown = renderHybrid(rows);
	const video = videoExample(rows);
	const payload = {
		mode: "simulated",
		simulated: true,
		tokenNote: "Tokens y caché simulados (inventados). No se deduce caché real.",
		noWinner: true,
		noRanking: true,
		rows,
		warmups,
		video,
	};
	const result = { ...payload, markdown, video };
	if (options.write !== false) {
		const outputDir = options.outDir ? resolve(options.outDir) : mkdtempSync(join(tmpdir(), "poda-hybrid-out-"));
		mkdirSync(outputDir, { recursive: true });
		writeJson(join(outputDir, "hybrid.json"), payload);
		writeFileSync(join(outputDir, "hybrid.md"), markdown, "utf8");
		result.outputDir = outputDir;
		result.jsonPath = join(outputDir, "hybrid.json");
		result.markdownPath = join(outputDir, "hybrid.md");
	}
	return result;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
	try {
		const args = parseArgs(process.argv.slice(2), { values: ["out", "reps", "routes"] });
		const routes = args.routes ? args.routes.split(",").map((one) => one.trim()).filter(Boolean) : undefined;
		const series = await runSeries({
			...(args.out ? { outDir: args.out } : {}),
			...(args.reps ? { reps: args.reps } : {}),
			...(routes ? { routes } : {}),
		});
		process.stdout.write(series.markdown);
		process.stderr.write(`markdown: ${series.markdownPath}\njson: ${series.jsonPath}\n`);
	} catch (err) {
		process.exitCode = 1;
		process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
	}
}
