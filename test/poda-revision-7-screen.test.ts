/**
 * Revision 7 of the 2.6.0 stabilization: what the independent reading of the whole conversation of the screen found. The CLIs, the agents
 * and the clipboard are stand-ins; the tasks are written to a temporary folder.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import type { PodaInfoPort } from "../src/poda/terminal/info.js";
import { readQuotaLimits, updateQuotaLimit } from "../src/poda/terminal/limits.js";
import { KEY_FILE } from "../src/poda/terminal/manos.js";
import type { PodaOrchestratorPort, PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { filePodaTaskStore, type PodaTaskStore } from "../src/poda/terminal/task-recovery.js";

const A = "https://github.com/acme/alpha";
const ALPHA = "github:acme/alpha";
/** With the shape of a key, and of nobody. */
const KEY = `sk-ant-api03-${"Ab3dEf6h".repeat(6)}`;

interface Options {
	readonly tasks?: (store: PodaTaskStore) => PodaTaskStore;
	readonly send?: PodaOrchestratorPort["send"];
	readonly copy?: () => Promise<boolean>;
	readonly limits?: string;
}

function screen(t: TestContext, options: Options = {}) {
	const root = mkdtempSync(join(tmpdir(), "poda-revision-7-screen-"));
	const [work, mem, home] = [join(root, "proj"), join(root, "mem"), join(root, "home")];
	for (const dir of [work, mem, home]) mkdirSync(dir);
	const before = process.env.IDU_HOME;
	process.env.IDU_HOME = home;
	t.after(() => {
		if (before === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = before;
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	const limitsPath = join(root, "limits.json");
	if (options.limits !== undefined) writeFileSync(limitsPath, options.limits);
	const store = filePodaTaskStore(work, { root: mem });
	const asked: { readonly text: string; readonly sessionId: string | null; readonly taskId?: string; end(reply?: Partial<PodaOrchestratorReply>): void }[] = [];
	const sent: { readonly sessionId: string | null; end(reply?: Partial<PodaAgentReply>): void }[] = [];
	const notices: string[] = [];
	let chat!: PodaChatState;
	const orchestrator: PodaOrchestratorPort = {
		clis: () => [{ name: "claude", available: true, clean: true }, { name: "codex", available: true, clean: true }],
		models: async () => ["m"],
		send: options.send ?? ((params) => {
			let end!: (reply: PodaOrchestratorReply) => void;
			const done = new Promise<PodaOrchestratorReply>((resolve) => (end = resolve));
			const turn = {
				text: params.text,
				sessionId: params.sessionId,
				...(params.taskId ? { taskId: params.taskId } : {}),
				end: (reply: Partial<PodaOrchestratorReply> = {}): void => end({ ok: true, text: "hecho", slot: "claude", harness: "claude", model: "m", sessionId: "s-1", durationMs: 1, tokens: null, notes: [], contextTokens: 10, contextLimit: 100, modelId: "m", cacheTokens: 0, costUsd: null, ...reply }),
			};
			asked.push(turn);
			return { cancel: () => turn.end({ ok: false, text: "cancelado", sessionId: null }), done };
		}),
	};
	const agents: PodaAgentPort = {
		list: () => [{ slot: "audit-1", harness: "codex", model: "m", effort: null, role: "Auditoría", canWrite: false }],
		send: (request) => {
			let end!: (reply: PodaAgentReply) => void;
			const done = new Promise<PodaAgentReply>((resolve) => (end = resolve));
			sent.push({ sessionId: request.sessionId ?? null, end: (reply = {}) => end({ ok: true, text: "mirado", slot: "audit-1", harness: "codex", model: "m", sessionId: "esp-1", durationMs: 1, tokens: null, notes: [], runId: null, ...reply } as PodaAgentReply) });
			return { cancel: () => undefined, done };
		},
	};
	const info: PodaInfoPort = {
		runs: () => [], runOutput: () => ({ status: "idle", text: "" }), stopRuns: async () => [], changes: async () => [], diff: async () => "", status: async () => [], quota: async () => [], sessions: () => [], list: async () => "",
		copy: options.copy ?? (async () => true),
		cliSessions: () => [], sessionTail: () => [],
	};
	const conv = new PodaConversation(
		{ chat: () => chat, setChat: (change) => void (chat = { ...chat, ...change }), notify: (text) => void notices.push(text), openMissions: () => {}, openKeys: () => {}, quit: () => {} },
		{ agents, orchestrator, info, workingDir: work, branch: "main", isSecret: () => false, guardOk: () => true, tasks: options.tasks ? options.tasks(store) : store, limits: { limitsPath } } as ConstructorParameters<typeof PodaConversation>[1],
	);
	chat = { ...conv.initialChat(), orchestrator: { cli: "claude", profile: "principal", model: "m", effort: "auto" } };
	const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 20));
	const say = async (text: string): Promise<void> => {
		// Typed, and not pasted: what is pasted is always asked about.
		chat = { ...chat, editor: { text, cursor: Array.from(text).length }, menu: null };
		conv.press("", { name: "return" });
		await settle();
	};
	/** Chooses in a list as Enter does. */
	const pick = async (kind: string, id: string): Promise<void> => {
		const choose = (conv as unknown as { choose(picker: { kind: string }, id: string): void }).choose.bind(conv);
		choose({ kind }, id);
		await settle();
	};
	const inner = conv as unknown as { activeTaskId: string | null; selectedRecoveryTaskId: string | null; recoverySwitchPending: boolean };
	const lines = (): string => chat.entries.map((entry) => entry.text).join("\n");
	return { conv, store, asked, sent, notices, inner, limitsPath, chat: () => chat, say, pick, settle, lines };
}

test("retomar otra sesión no conserva la tarea ni los permisos de la anterior, y vuelve a la suya", async (t) => {
	const h = screen(t);
	await h.say(`Lee ${A} y dime qué hace`);
	h.asked[0]!.end({ sessionId: "s-uno" });
	await h.settle();
	const first = h.inner.activeTaskId!;
	assert.deepEqual(h.store.getTask(first)!.authorizations.filter((one) => !one.revokedAt).map((one) => one.scope), [ALPHA]);

	await h.pick("sessions", "s-otra");
	assert.equal(h.inner.activeTaskId, null, "nobody knows a task of that session");
	assert.equal(h.store.getTask(first)!.state, "suspended");
	await h.say("sigue con lo tuyo");
	assert.equal(h.asked[1]!.sessionId, "s-otra");
	assert.notEqual(h.asked[1]!.taskId, first);
	assert.deepEqual(h.store.getTask(h.asked[1]!.taskId!)!.authorizations, []);
	h.asked[1]!.end({ sessionId: "s-otra" });
	await h.settle();

	await h.pick("sessions", "s-uno");
	assert.equal(h.inner.activeTaskId, first, "its own session brings its own task");
	await h.say("¿y las pruebas?");
	assert.deepEqual([h.asked[2]!.sessionId, h.asked[2]!.taskId], ["s-uno", first]);
});

test("continuar una tarea recuperada no deja que llegue la respuesta de la conversación anterior", async (t) => {
	const h = screen(t);
	const old = h.store.startTask({ brief: "Encargo antiguo" }).task!;
	h.store.appendEvent(old.id, "state", { state: "interrupted" });
	await h.say("nueva tarea: otra cosa");
	h.inner.selectedRecoveryTaskId = old.id;
	await h.pick("task-actions", "continue");
	h.asked[0]!.end({ text: "respuesta de la otra", sessionId: "s-vieja" });
	await h.settle();
	assert.doesNotMatch(h.lines(), /respuesta de la otra/);
	assert.equal(h.chat().context, null);
	await h.say("sigue");
	assert.deepEqual([h.asked[1]!.taskId, h.asked[1]!.sessionId], [old.id, null]);
	assert.match(h.asked[1]!.text, /Encargo antiguo/);
});

test("si no se puede comprobar qué permisos retira un mensaje y la tarea tiene alguno, el mensaje no sale", async (t) => {
	let broken = false;
	// What fails is what comes after the task was read.
	const h = screen(t, { tasks: (store) => ({ ...store, getTask: (id) => { const task = store.getTask(id); return task && broken ? { ...task, get constraints(): never { throw new Error("no se deja leer"); } } : task; } }) });
	await h.say(`Lee ${A} y dime qué hace`);
	h.asked[0]!.end();
	await h.settle();
	broken = true;
	await h.say(`ya no leas ${A}`);
	assert.equal(h.asked.length, 1);
	assert.match(h.lines(), /No envío el mensaje todavía: no pude comprobar si retira/);
});

test("una tarea que ya no está guardada se dice antes de enviar, y no se pierde en silencio", async (t) => {
	let gone = false;
	const h = screen(t, { tasks: (store) => ({ ...store, getTask: (id) => (gone ? null : store.getTask(id)) }) });
	await h.say("Arregla el menú. No toques los iconos.");
	h.asked[0]!.end();
	await h.settle();
	gone = true;
	await h.say("sigue");
	assert.equal(h.asked.length, 1);
	assert.match(h.lines(), /ya no está en lo que PODA guarda/);
	gone = false;
	await h.say("sigue");
	assert.equal(h.asked.length, 2, "said once, the next one goes");
});

test("si abrir la CLI falla de golpe, el turno termina con su error y se puede seguir escribiendo", async (t) => {
	let calls = 0;
	const h = screen(t, { send: () => { calls += 1; throw new Error("no cabe la orden"); } });
	await h.say("hola");
	assert.equal(h.chat().pending, null);
	assert.match(h.lines(), /no cabe la orden/);
	await h.say("otra vez");
	assert.equal(calls, 2);
});

test("un portapapeles que falla se dice y no tira la pantalla", async (t) => {
	const h = screen(t, { copy: async () => { throw new Error("sin portapapeles"); } });
	await h.say("hola");
	h.asked[0]!.end();
	await h.settle();
	await h.say("/copiar");
	assert.ok(h.notices.includes("No pude copiar al portapapeles."));
});

test("un cambio de CLI a medio elegir en /resumen no se cuela en /terminal", async (t) => {
	const h = screen(t);
	const old = h.store.startTask({ brief: "Encargo antiguo" }).task!;
	h.inner.selectedRecoveryTaskId = old.id;
	await h.pick("task-actions", "switch");
	assert.equal(h.inner.recoverySwitchPending, true);
	h.conv.press("", { name: "escape" });
	await h.say("/terminal");
	assert.equal(h.inner.recoverySwitchPending, false);
	await h.pick("cli", "codex");
	assert.notEqual(h.inner.activeTaskId, old.id);
});

test("dejar a medias el cambio de CLI de una tarea no cambia nada, ni espera a la siguiente CLI que se elija", async (t) => {
	const h = screen(t);
	const old = h.store.startTask({ brief: "Encargo antiguo" }).task!;
	h.store.appendEvent(old.id, "state", { state: "interrupted" });
	await h.say("nueva tarea: otra cosa");
	h.asked[0]!.end({ sessionId: "s-uno" });
	await h.settle();
	const own = h.inner.activeTaskId;
	for (const leave of [async () => h.conv.press("", { name: "escape" }), () => h.pick("cli", "qwen")]) {
		h.inner.selectedRecoveryTaskId = old.id;
		await h.pick("task-actions", "switch");
		assert.equal(h.inner.recoverySwitchPending, true);
		await leave();
		assert.equal(h.inner.recoverySwitchPending, false);
	}
	await h.say("sigue");
	assert.deepEqual([h.asked[1]!.taskId, h.asked[1]!.sessionId], [own, "s-uno"], "the session in use was not lost");
	h.asked[1]!.end({ sessionId: "s-uno" });
	await h.settle();
	await h.say("/nueva");
	assert.equal(h.inner.activeTaskId, null);
});

test("pasar una tarea terminada a otra CLI la reabre y lleva sus restricciones", async (t) => {
	const h = screen(t);
	const old = h.store.startTask({ brief: "Encargo antiguo. No toques los iconos." }).task!;
	h.store.appendEvent(old.id, "state", { state: "completed" });
	await h.say("nueva tarea: otra cosa");
	h.asked[0]!.end({ sessionId: "s-uno" });
	await h.settle();
	const own = h.inner.activeTaskId!;
	h.inner.selectedRecoveryTaskId = old.id;
	await h.pick("task-actions", "switch");
	await h.pick("cli", "codex");
	assert.equal(h.inner.activeTaskId, old.id);
	assert.equal(h.store.getTask(own)!.state, "suspended", "only one task goes on at a time");
	await h.say("sigue");
	assert.deepEqual([h.asked[1]!.taskId, h.asked[1]!.sessionId], [old.id, null]);
	assert.match(h.asked[1]!.text, /No toques los iconos/);
});

test("una tarea terminada que no se puede reabrir no deja que el mensaje salga sin ella", async (t) => {
	let broken = false;
	const h = screen(t, { tasks: (store) => ({ ...store, appendEvent: (...args) => (broken ? { ok: false, logged: false, error: "disco lleno" } : store.appendEvent(...args)) }) });
	const old = h.store.startTask({ brief: "Encargo antiguo" }).task!;
	h.store.appendEvent(old.id, "state", { state: "completed" });
	broken = true;
	for (const act of [() => h.pick("task-actions", "continue"), async () => { await h.pick("task-actions", "switch"); await h.pick("cli", "codex"); }]) {
		h.inner.selectedRecoveryTaskId = old.id;
		await act();
		assert.notEqual(h.inner.activeTaskId, old.id);
	}
	assert.match(h.lines(), /No pude reabrir la tarea .*disco lleno/);
	assert.equal(h.chat().orchestrator.cli, "claude");
});

test("continuar otra tarea deja suspendida la que estaba en uso", async (t) => {
	const h = screen(t);
	const old = h.store.startTask({ brief: "Encargo antiguo" }).task!;
	h.store.appendEvent(old.id, "state", { state: "interrupted" });
	for (const action of ["continue", "continuation"]) {
		await h.say("nueva tarea: otra cosa");
		h.asked.at(-1)!.end();
		await h.settle();
		const own = h.inner.activeTaskId!;
		h.inner.selectedRecoveryTaskId = old.id;
		await h.pick("task-actions", action);
		assert.equal(h.store.getTask(own)!.state, "suspended", action);
	}
});

test("lo escrito a mitad de turno vuelve al editor si la tarea desaparece antes de que salga", async (t) => {
	let gone = false;
	const h = screen(t, { tasks: (store) => ({ ...store, getTask: (id) => (gone ? null : store.getTask(id)) }) });
	await h.say("Revisa el menú. No toques los iconos.");
	await h.say("sigue con los iconos");
	gone = true;
	h.asked[0]!.end({ sessionId: "s-uno" });
	await h.settle();
	assert.equal(h.asked.length, 1, "it would leave without what the task forbids");
	assert.match(h.chat().editor.text, /sigue con los iconos/);
	assert.match(h.lines(), /No envío lo que quedaba pendiente: la tarea .* ya no está/);
});

test("lo escrito a mitad de turno sale solo cuando la tarea sigue ahí", async (t) => {
	const h = screen(t);
	await h.say("Revisa el menú. No toques los iconos.");
	await h.say("mira también el pie");
	h.asked[0]!.end({ sessionId: "s-uno" });
	await h.settle();
	assert.equal(h.asked.length, 2);
	assert.match(h.asked[1]!.text, /mira también el pie/);
	assert.equal(h.asked[1]!.taskId, h.asked[0]!.taskId);
});

test("continuar en una tarea nueva la que está en uso deja una sola activa", async (t) => {
	const h = screen(t);
	await h.say("Arregla el menú");
	h.asked[0]!.end();
	await h.settle();
	const own = h.inner.activeTaskId!;
	h.inner.selectedRecoveryTaskId = own;
	await h.pick("task-actions", "continuation");
	assert.notEqual(h.inner.activeTaskId, own);
	assert.equal(h.store.getTask(own)!.state, "suspended");
});

test("retirar un permiso guardado con otro nombre lo retira de verdad", async (t) => {
	const h = screen(t);
	await h.say("Arregla el menú");
	h.asked[0]!.end();
	await h.settle();
	const own = h.inner.activeTaskId!;
	h.store.appendEvent(own, "authorization", { authorization: { id: "a", scope: ALPHA, grantedAt: new Date().toISOString() } });
	await h.say(`No leas ${A}`);
	assert.match(h.lines(), /ya no puede leer/);
	assert.deepEqual(h.store.getTask(own)!.authorizations.filter((one) => !one.revokedAt), []);
	h.asked.at(-1)!.end();
	await h.settle();
	// Asked for again, it is the same permission and nothing says that it is withdrawn.
	await h.say(`Te autorizo de nuevo a leer ${A}`);
	assert.deepEqual(h.store.getTask(own)!.authorizations.map((one) => [one.id, one.scope, Boolean(one.revokedAt)]), [["a", ALPHA, false]]);
	h.asked.at(-1)!.end();
	await h.settle();
	// Kept twice with two names, both go.
	h.store.appendEvent(own, "authorization", { authorization: { id: "b", scope: ALPHA, grantedAt: new Date().toISOString() } });
	await h.say(`Ya no leas ${A}`);
	assert.deepEqual(h.store.getTask(own)!.authorizations.map((one) => [one.id, Boolean(one.revokedAt)]).sort(), [["a", true], ["b", true]]);
});

test("lo permitido a mano antes de empezar no se concede si no se pudo leer el mensaje", async (t) => {
	const h = screen(t);
	await h.say(`/fuentes permitir ${A}`);
	// Whatever fails while the message is read.
	Object.defineProperty(h.conv, "pastedTexts", { get() { throw new Error("no se deja leer"); }, set() {}, configurable: true });
	await h.say(`no leas ${A}, solo mira el proyecto`);
	assert.equal(h.asked.length, 0);
	assert.match(h.lines(), /No envío el mensaje todavía: no pude comprobar si retira/);
});

test("una clave en lo que contesta un agente o una CLI no se enseña", async (t) => {
	const h = screen(t);
	await h.say("@audit-1 mira");
	h.sent[0]!.end({ text: `la clave es ${KEY}`, notes: [`nota ${KEY}`] });
	await h.settle();
	assert.match(h.lines(), /la clave es/);
	assert.ok(!h.lines().includes(KEY));
	h.conv.announce(`falló con ${KEY}`, "error");
	assert.ok(!h.lines().includes(KEY));
});

test("/limpia mientras un especialista trabaja enseña su respuesta y no guarda su sesión", async (t) => {
	const h = screen(t);
	await h.say("@audit-1 uno");
	await h.say("/limpia");
	h.sent[0]!.end({ text: "lo que encontré", sessionId: "esp-vieja" });
	await h.settle();
	assert.match(h.lines(), /lo que encontré/);
	await h.say("@audit-1 dos");
	assert.equal(h.sent[1]!.sessionId, null);
});

test("un archivo de máximos dañado se dice al abrir y no se sobrescribe", async (t) => {
	const damaged = '{"version":1,"limits":{"claude":20,';
	const h = screen(t, { limits: damaged });
	assert.match(h.lines(), /máximos por turno \(\/limite\) no se pueden leer/);
	const tried = updateQuotaLimit("codex", 30, h.limitsPath);
	assert.equal(tried.ok, false);
	assert.match(tried.message, /dañado/);
	assert.equal(readFileSync(h.limitsPath, "utf8"), damaged);
	// One that is not there, or that can be read, is written as always.
	rmSync(h.limitsPath);
	assert.equal(updateQuotaLimit("codex", 30, h.limitsPath).ok, true);
	assert.equal(updateQuotaLimit("claude", 20, h.limitsPath).ok, true);
	assert.deepEqual(readQuotaLimits(h.limitsPath), { codex: 30, claude: 20 });
	assert.doesNotMatch(screen(t).lines(), /máximos por turno/);
});

test("los almacenes de claves tampoco se editan", () => {
	for (const name of ["server.ppk", "claves.kdbx", "firma.gpg", "id_rsa", "a.pem"]) assert.ok(KEY_FILE.test(name), name);
	for (const name of ["keyboard.ts", "gpg.md", "ppk-notes.txt"]) assert.ok(!KEY_FILE.test(name), name);
});
