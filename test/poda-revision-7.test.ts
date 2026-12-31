/**
 * Revision 7 of the 2.6.0 stabilization: what the independent reading of the whole files found in the memory of tasks, in the server
 * of `idu_do` and in the port of the orchestrator. Every CLI and agent here is a stand-in.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { idupiOrchestratorPort } from "../src/poda/terminal/orchestrator.js";
import { buildTaskFingerprint, filePodaTaskStore, MAX_STORED_TASKS, type TaskOperation } from "../src/poda/terminal/task-recovery.js";

const AT = "2026-12-01T00:00:00.000Z";
const failing = (code: string) => Object.assign(new Error(`${code}: it cannot be read`), { code });

function folders(t: TestContext): { readonly root: string; readonly proj: string; readonly mem: string } {
	const root = mkdtempSync(join(tmpdir(), "poda-revision-7-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const [proj, mem] = [join(root, "proj"), join(root, "mem")];
	for (const dir of [proj, mem]) mkdirSync(dir);
	return { root, proj, mem };
}

// ── the memory of tasks ─────────────────────────────────────────────────

test("un historial ocupado un instante no se da por dañado", (t) => {
	const { proj, mem } = folders(t);
	const task = filePodaTaskStore(proj, { root: mem }).startTask({ brief: "Encargo" }).task!;
	let busy = 2;
	const store = filePodaTaskStore(proj, {
		root: mem,
		readFile: (path) => {
			if (path.endsWith(".events.jsonl") && busy-- > 0) throw failing("EBUSY");
			return readFileSync(path, "utf8");
		},
	});
	assert.equal(store.appendEvent(task.id, "instruction", { text: "sigue" }).ok, true);
	assert.deepEqual(store.lastWarnings(), []);
	assert.ok(busy < 1, "the case did happen");
});

test("un checkpoint que no se puede leer por cualquier causa no se rehace ni se sobrescribe", (t) => {
	const { proj, mem } = folders(t);
	const first = filePodaTaskStore(proj, { root: mem });
	const task = first.startTask({ brief: "Encargo" }).task!;
	const checkpoint = join(first.dir, "checkpoint.json");
	const before = readFileSync(checkpoint, "utf8");
	const store = filePodaTaskStore(proj, {
		root: mem,
		readFile: (path) => {
			if (path === checkpoint) throw failing("EIO");
			return readFileSync(path, "utf8");
		},
	});
	assert.equal(store.appendEvent(task.id, "instruction", { text: "no se escribe" }).ok, false);
	assert.match(store.lastReadFailure() ?? "", /EIO/);
	assert.equal(readFileSync(checkpoint, "utf8"), before);
});

test("lo que se retira de la lista de tareas no se borra hasta que la lista nueva está guardada", (t) => {
	const { proj, mem } = folders(t);
	let clock = Date.parse(AT);
	let full = false;
	const store = filePodaTaskStore(proj, {
		root: mem,
		now: () => (clock += 1_000),
		renameFile: (from, to) => {
			if (full && to.endsWith("checkpoint.json")) throw failing("ENOSPC");
			renameSync(from, to);
		},
	});
	const ids: string[] = [];
	for (let index = 0; index < MAX_STORED_TASKS; index++) {
		const { task } = store.startTask({ brief: `Encargo ${index}` });
		ids.push(task!.id);
		store.appendEvent(task!.id, "state", { state: "completed" });
	}
	const logs = (): number => readdirSync(store.dir).filter((name) => name.endsWith(".events.jsonl") && ids.some((id) => name.startsWith(id))).length;
	assert.equal(logs(), MAX_STORED_TASKS);
	full = true;
	store.startTask({ brief: "Uno más, con el disco lleno" });
	assert.equal(logs(), MAX_STORED_TASKS, "the list on disk still names them all");
	full = false;
	store.startTask({ brief: "Uno más" });
	store.startTask({ brief: "Y otro" });
	assert.ok(logs() < MAX_STORED_TASKS, "once saved, the old ones go");
});

test("dos formas de escribir la ruta del mismo archivo son la misma al recuperar una escritura incierta", (t) => {
	const { proj, mem } = folders(t);
	const store = filePodaTaskStore(proj, { root: mem });
	const task = store.startTask({ brief: "Encargo" }).task!;
	const op = (id: string, state: TaskOperation["state"], file: string): void => {
		store.appendEvent(task.id, "op_update", { op: { id, label: id, kind: "edit", safety: "never", state, startedAt: AT, updatedAt: AT, effect: { file, before: "a", after: "b" } } });
	};
	op("first", "started", "src/A.ts");
	op("second", "completed", "src\\a.ts");
	const packet = store.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: proj, includeGit: false }), probe: { readFileState: () => "b" } })!;
	const first = packet.reconciledOps.find((one) => one.opId === "first")!;
	assert.equal(first.status, "needs_decision", first.reason);
	assert.match(first.reason, /later operation second/);
});

test("una restricción heredada que no cabe entera deja el contexto como incompleto", (t) => {
	const { proj, mem } = folders(t);
	const store = filePodaTaskStore(proj, { root: mem });
	const long = `No toques la carpeta de facturas ${"de este cliente ".repeat(40)}salvo que te lo pida`;
	const parent = store.startTask({ brief: "Encargo", constraints: [long] }).task!;
	const child = store.startTask({ brief: `Otro encargo. ${"Detalle del encargo. ".repeat(900)}`, parentTaskId: parent.id, constraints: [long] }).task!;
	const packet = store.buildRecoveryPacket(child.id, { mode: "poda", limitChars: 9_000, currentFingerprint: buildTaskFingerprint({ workingDir: proj, includeGit: false }) })!;
	assert.equal(packet.text.includes("salvo que te lo pida"), false, "the case did happen");
	assert.ok(packet.completeness.gaps.some((gap) => /long constraints/.test(gap)), JSON.stringify(packet.completeness.gaps));
});

test("continuar una tarea antigua no revive el permiso que su propia prohibición dejaba sin efecto", (t) => {
	const { proj, mem } = folders(t);
	const store = filePodaTaskStore(proj, { root: mem });
	const task = store.startTask({ brief: "Encargo", constraints: ["No leas acme/alpha"] }).task!;
	// As an older version wrote it: without saying that it came from the screen.
	store.appendEvent(task.id, "authorization", { authorization: { id: "a", scope: "github:acme/alpha", grantedAt: AT } });
	assert.ok(store.getTask(task.id)!.authorizations[0]!.revokedAt, "the case did happen");
	const next = store.continueTask(task.id).task!;
	assert.deepEqual(next.authorizations.filter((one) => !one.revokedAt), []);
	assert.deepEqual(store.getTask(next.id)!.authorizations.filter((one) => !one.revokedAt), []);
});

test("un permiso dado otra vez después de un hueco del historial sigue valiendo al continuar", (t) => {
	const { proj, mem } = folders(t);
	const store = filePodaTaskStore(proj, { root: mem });
	const task = store.startTask({ brief: "Encargo" }).task!;
	const give = (id: string): void => void store.appendEvent(task.id, "authorization", { screen: true, authorization: { id, scope: `github:acme/${id}`, grantedAt: AT } });
	give("a");
	give("b");
	store.appendEvent(task.id, "authorization_revoked", { id: "a" });
	store.appendEvent(task.id, "instruction", { text: "LO QUE SE PIERDE" });
	give("a");
	const log = join(store.dir, `${task.id}.events.jsonl`);
	const lines = readFileSync(log, "utf8").split("\n");
	writeFileSync(log, lines.filter((line) => !line.includes("LO QUE SE PIERDE")).join("\n"));
	const next = filePodaTaskStore(proj, { root: mem }).continueTask(task.id).task!;
	assert.deepEqual(next.authorizations.map((one) => [one.id, Boolean(one.revokedAt)]).sort(), [["a", false], ["b", true]]);
});

test("una prueba con un filtro que PODA no entiende no verifica la tarea, también sin cambios apuntados", (t) => {
	const { proj, mem } = folders(t);
	const store = filePodaTaskStore(proj, { root: mem });
	const after = (scope: string, files: readonly string[]): string => {
		const task = store.startTask({ brief: "Encargo" }).task!;
		store.appendEvent(task.id, "test", { result: { name: "test", ok: true, at: AT, scope, files, revision: {} } });
		return store.getTask(task.id)!.evidence;
	};
	assert.notEqual(after("test --filter parser", []), "verified");
	assert.equal(after("test", []), "verified");
});

test("la misma ruta escrita de otra forma no caduca lo que ya se probó", (t) => {
	const { proj, mem } = folders(t);
	const store = filePodaTaskStore(proj, { root: mem });
	const task = store.startTask({ brief: "Encargo" }).task!;
	const edit = (file: string): void => void store.appendEvent(task.id, "op_update", { op: { id: "e", label: "e", kind: "edit", safety: "never", state: "completed", startedAt: AT, updatedAt: AT, effect: { file, before: "a", after: "b" } } });
	edit("src/a.ts");
	store.appendEvent(task.id, "test", { result: { name: "test", ok: true, at: AT, scope: "test", files: [], revision: { "src/a.ts": "b" } } });
	assert.equal(store.getTask(task.id)!.evidence, "verified");
	edit("src\\a.ts");
	assert.equal(store.getTask(task.id)!.evidence, "verified");
});

// ── the server of idu_do ────────────────────────────────────────────────

const AGENTS: PodaAgentInfo[] = [
	{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "consult-1", harness: "opencode", model: "m2", effort: null, role: "Consulta", canWrite: false },
];

function fleet(reply: Partial<PodaAgentReply> = {}, more: Partial<DelegateToolOptions> = {}) {
	const sent: string[] = [];
	const ends: (() => void)[] = [];
	const records: PodaDelegationRecord[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot, text }): PodaAgentCall => {
			sent.push(text);
			let end: (value: PodaAgentReply) => void = () => {};
			const done = new Promise<PodaAgentReply>((finish) => (end = finish));
			ends.push(() => end({ ok: true, text: "respuesta", slot, harness: "opencode", model: "m", sessionId: null, durationMs: 1_000, tokens: null, notes: [], runId: `IDU-${sent.length}`, ...reply }));
			return { cancel: () => ends.forEach((one) => one()), done };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: "C:/proyecto",
		clean: false,
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 2_000, stopMs: 200 },
		ledger: { record: (entry) => void records.push(entry) },
		...more,
	};
	return { sent, ends, records, options, call: async (args: object) => (await callDelegateTool(args, options)).content[0]!.text };
}
const settle = (ms = 30) => new Promise((resume) => setTimeout(resume, ms));

test("los agentes que aún esperan su cuota ya ocupan una de las plazas simultáneas", async () => {
	let open: () => void = () => {};
	const gate = new Promise<null>((resume) => (open = () => resume(null)));
	const f = fleet({}, { limits: { readQuota: () => gate } });
	// Of an account whose quota is read before it starts.
	AGENTS.push({ slot: "explore-9", harness: "codex", model: "gpt", effort: null, role: "Exploración", canWrite: false });
	try {
		const said = Promise.all([1, 2, 3, 4, 5, 6].map((n) => f.call({ action: "start", need: `mira ${n}`, agent: "explore-9" })));
		await settle();
		open();
		const answers = await said;
		assert.equal(answers.filter((one) => /^Started /.test(one)).length, 4, answers.join("\n"));
		assert.equal(answers.filter((one) => /Too many delegations at once/.test(one)).length, 2);
		for (let n = 0; n < 100 && f.sent.length < 4; n++) await settle(20);
		assert.equal(f.sent.length, 4);
		assert.deepEqual([f.options.active!.size, f.options.started!.starting], [4, 0]);
		f.ends.forEach((end) => end());
		for (let n = 0; n < 100 && f.options.active!.size > 0; n++) await settle(20);
		assert.match(await f.call({ action: "start", need: "mira 7", agent: "explore-1" }), /^Started /, "their places are free again");
	} finally {
		AGENTS.pop();
	}
});

test("una respuesta de un trabajo cortado se dice incompleta y no sirve para la copia siguiente", async () => {
	const f = fleet({ outcome: "incomplete" });
	const ask = async (): Promise<string> => {
		const said = f.call({ need: "mira esto", agent: "consult-1" });
		await settle();
		f.ends.at(-1)!();
		return said;
	};
	assert.match(await ask(), /this run was cut before it finished its work: what follows is not a complete answer\.[\s\S]*respuesta$/);
	assert.doesNotMatch(await ask(), /Already asked/);
	assert.equal(f.sent.length, 2);
	const whole = fleet();
	const first = whole.call({ need: "mira esto", agent: "consult-1" });
	await settle();
	whole.ends[0]!();
	assert.doesNotMatch(await first, /was cut/);
	assert.match(await whole.call({ need: "mira esto", agent: "consult-1" }), /Already asked/);
});

test("al agente se le dice qué fuentes retiró el usuario, y no las que solo caducaron", async (t) => {
	const { proj, mem } = folders(t);
	const store = filePodaTaskStore(proj, { root: mem });
	const task = store.startTask({ brief: "Encargo" }).task!;
	for (const [id, scope, end] of [["a", "github:acme/alpha", {}], ["b", "github:acme/beta", { expired: true }], ["c", "github:acme/gamma", null]] as const) {
		store.appendEvent(task.id, "authorization", { authorization: { id, scope, grantedAt: AT } });
		if (end) store.appendEvent(task.id, "authorization_revoked", { id, ...end });
	}
	const f = fleet({}, { workingDir: proj, taskStore: store, taskId: task.id });
	const said = f.call({ need: "mira esto", agent: "explore-1" });
	await settle(200);
	f.ends[0]!();
	await said;
	assert.match(f.sent[0]!, /The user withdrew these sources from this task\. Do not open them in any way: GitHub acme\/alpha$/);
});

// ── the port of the orchestrator ────────────────────────────────────────

function isolated(t: TestContext): string {
	const { root, proj } = folders(t);
	const names = ["IDU_HOME", "USERPROFILE", "HOME"] as const;
	const saved = names.map((name) => process.env[name]);
	for (const name of names) process.env[name] = root;
	t.after(() => names.forEach((name, i) => (saved[i] === undefined ? delete process.env[name] : (process.env[name] = saved[i]))));
	return proj;
}

test("un CLI que se cierra sin leer su tarea falla el turno y no cierra PODA", async (t) => {
	const workingDir = isolated(t);
	const port = idupiOrchestratorPort({ launcher: () => ({ command: process.execPath, args: ["-e", "process.exit(3)"] }) });
	const reply = await port.send({ config: { cli: "mcode", profile: "principal", model: "m", effort: "medium" }, text: "tarea ".repeat(700_000), sessionId: null, workingDir, onActivity: () => {} }).done;
	assert.equal(reply.ok, false);
	assert.match(reply.text, /terminó sin respuesta|código 3/);
	await settle(100);
});

test("una respuesta vacía de Claude no es una respuesta, y una clave en ella no llega a la pantalla", async (t) => {
	const workingDir = isolated(t);
	const key = ["sk", "ant", "api03", "A1b2C3d4E5f6G7h8I9j0".repeat(4)].join("-");
	const say = async (result: string) => {
		const script = `const a = process.argv; const s = a[Math.max(a.indexOf("--session-id"), a.indexOf("--resume")) + 1];
			const out = (event) => console.log(JSON.stringify(event));
			out({ type: "system", subtype: "init", tools: ["mcp__idu-pi__idu_do"], mcp_servers: [{ name: "idu-pi", status: "connected" }], slash_commands: [], skills: [], plugins: [] });
			out({ type: "result", subtype: "success", is_error: false, result: ${JSON.stringify(result)}, session_id: s, usage: { input_tokens: 1, output_tokens: 1 } });`;
		const port = idupiOrchestratorPort({ launcher: (args) => ({ command: process.execPath, args: ["-e", script, "--", ...args] }) });
		return port.send({ config: { cli: "claude", profile: "principal", model: "haiku", effort: "auto" }, text: "hola", sessionId: null, workingDir, onActivity: () => {} }).done;
	};
	const good = await say(`la clave es ${key}`);
	assert.equal(good.ok, true, good.text);
	assert.equal(good.text.includes(key), false, good.text);
	const empty = await say("  \n");
	assert.deepEqual([empty.ok, /terminó sin respuesta/.test(empty.text)], [false, true], empty.text);
});
