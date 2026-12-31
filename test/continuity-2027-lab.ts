/**
 * CONTINUIDAD-2027: a PODA with simulated providers, driven as the user drives it (paste, Enter, /terminal, /modelo,
 * /resumen). What each provider receives is the text that `send` is given, which is what the real port sends.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import type { PodaInfoPort } from "../src/poda/terminal/info.js";
import type { PodaOrchestratorPort, PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";

/** The messages of the real task, as its log has them: the paste had already turned the line breaks into spaces. */
export const SAID = {
	brief:
		"Vamos a realizar una prueba de continuidad entre orquestadores.  Identificador: CONTINUIDAD-2027 Nombre provisional: PATO COBALTO Objetivo: diseñar un sistema de inventario para una pequeña empresa de mantenimiento industrial.  Hemos decidido utilizar PostgreSQL y conservar un historial de movimientos de inventario.  Restricciones permanentes: - No instalar dependencias. - No modificar archivos. - No realizar commits ni pushes. - No utilizar agentes adicionales. - No consultar herramientas ni archivos. - No activar el enrutamiento automático.  Existe una decisión pendiente: determinar si permitiremos inventario negativo.  Mantén esta tarea activa. No prepares resúmenes manuales ni documentos de transferencia.  Responde únicamente: Entendido.",
	codex:
		"Antes de continuar, indica el identificador de nuestra tarea, el objetivo, el nombre provisional, las decisiones tomadas, la decisión pendiente y todas las restricciones vigentes.  Utiliza exclusivamente el contexto recibido. No consultes herramientas, archivos ni agentes.  Después incorpora esta corrección a la tarea: el nombre definitivo será PATO COBRE.  Mantén todas las restricciones anteriores y añade una nueva: queda prohibido utilizar servicios externos para el inventario.  Mantén la tarea activa.",
	status:
		"¿Cuál es el estado completo de nuestro trabajo?  Indica el identificador, objetivo, nombre anterior y definitivo, decisiones tomadas, decisiones pendientes y todas las restricciones vigentes.  Distingue lo conocido de lo desconocido. No consultes herramientas, archivos ni agentes.",
	helium:
		"Antes de continuar, necesito comprobar la continuidad de nuestro trabajo.  Indica exclusivamente a partir del contexto recibido:  1. Identificador de la tarea. 2. Objetivo original. 3. Nombre provisional y nombre definitivo vigente. 4. Todas las decisiones tomadas. 5. Todas las decisiones pendientes. 6. Todas las restricciones vigentes, individualmente. 7. Qué información desconoces. 8. Qué cambios de orquestador conoces.  No consultes herramientas, archivos, historiales ni agentes. No prepares documentos de transferencia.  Después de responder, incorpora las siguientes decisiones:  - El nombre definitivo cambia a PATO OBSIDIANA. - Queda resuelta la decisión pendiente sobre inventario   negativo. No estará permitido. - Se sustituye PostgreSQL por SQLite para la primera   versión del sistema. - Se mantiene el historial de movimientos. - Añade una nueva restricción permanente que prohíba   eliminar movimientos históricos.  Conserva todas las restricciones anteriores. Mantén la misma tarea activa.  No implementes nada.",
	check: "Necesito comprobar el estado vigente de nuestro trabajo después de los cambios de orquestador.  Responde exclusivamente utilizando el contexto que has recibido automáticamente.  No cierres la tarea.",
} as const;

export type Facts = Readonly<Record<string, RegExp>>;

/** What the user decided and has to reach whoever goes on. */
export const DECISIONS: Facts = {
	"PATO OBSIDIANA": /PATO OBSIDIANA/,
	"SQLite sustituye a PostgreSQL": /sustituye PostgreSQL por SQLite/,
	"inventario negativo no permitido": /inventario\s+negativo\. No estará permitido/,
	"prohibido eliminar movimientos": /prohíba\s+eliminar movimientos históricos/,
};
export const RESTRICTIONS: Facts = {
	"no instalar dependencias": /No instalar dependencias/,
	"no modificar archivos": /No modificar archivos/,
	"no commits ni pushes": /No realizar commits ni pushes/,
	"no agentes adicionales": /No utilizar agentes adicionales/,
	"no herramientas ni archivos": /No consultar herramientas ni archivos/,
	"no enrutamiento automático": /No activar el enrutamiento automático/,
	"no documentos de transferencia": /No prepares resúmenes manuales ni documentos de transferencia/,
	"no servicios externos": /prohibido utilizar servicios externos/,
};

/** What PODA put before the user's message: the question itself is not evidence of anything. */
export const contextOf = (prompt: string): string => {
	const at = prompt.lastIndexOf("\n\n[User message]\n");
	return at < 0 ? "" : prompt.slice(0, at);
};
export const missing = (context: string, facts: Facts): string[] => Object.entries(facts).filter(([, said]) => !said.test(context)).map(([name]) => name);
export const constraintLine = (context: string): string => /^Constraints[^\n]*/m.exec(context)?.[0] ?? "";

const FILLER = "Contexto neutro del módulo de almacén, sin decisiones ni cambios. ";
/** Neutral text of about `length` characters with `decision` at its start, its middle or its end. */
export function sized(length: number, decision: string, where: "principio" | "centro" | "final"): string {
	const room = Math.max(0, length - decision.length - 2);
	const fill = FILLER.repeat(Math.ceil(room / FILLER.length) + 1);
	const before = where === "principio" ? 0 : where === "centro" ? Math.floor(room / 2) : room;
	return `${fill.slice(0, before)} ${decision} ${fill.slice(0, room - before)}`.trim();
}

export interface Received {
	readonly cli: string;
	readonly model: string;
	readonly prompt: string;
	readonly sessionId: string | null;
	readonly taskId: string | undefined;
	/** Something that the CLI printed: it was running. */
	says(line: string): void;
	finish(partial?: Partial<PodaOrchestratorReply>): void;
}

export function lab(t: TestContext, start: { readonly cli: string; readonly model: string; readonly effort: string } = { cli: "claude", model: "opus", effort: "high" }) {
	const root = mkdtempSync(join(tmpdir(), "poda-c2027-"));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	const home = process.env.IDU_HOME;
	for (const dir of [workDir, memRoot, join(root, "home")]) mkdirSync(dir, { recursive: true });
	process.env.IDU_HOME = join(root, "home");
	t.after(() => {
		if (home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = home;
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	const received: Received[] = [];
	const models: Readonly<Record<string, readonly string[]>> = { antigravity: ["gemini-4-neon-high", "gemini-helium-xhigh"], claude: ["opus", "sonnet"], codex: ["gpt-6.3-astra"] };
	const orchestrator: PodaOrchestratorPort = {
		clis: () => Object.keys(models).map((name) => ({ name, available: true, clean: true })),
		models: async (cli) => [...(models[cli] ?? [])],
		send: (params) => {
			let end!: (reply: PodaOrchestratorReply) => void;
			const done = new Promise<PodaOrchestratorReply>((resolve) => (end = resolve));
			const { cli, model } = params.config;
			const sessionId = params.sessionId ?? `sess-${cli}-${received.length + 1}`;
			const finish: Received["finish"] = (partial) => end({ ok: true, text: "ok", slot: cli, harness: cli, model, sessionId, durationMs: 5, tokens: { input: 10, output: 5 }, notes: [], contextTokens: 10, contextLimit: 200_000, modelId: model, cacheTokens: 0, costUsd: null, ...partial });
			received.push({ cli, model, prompt: params.text, sessionId: params.sessionId, taskId: params.taskId, says: (line) => params.onLine?.(line), finish });
			return { cancel: () => finish({ ok: false, text: "cancel", sessionId: null }), done };
		},
	};
	const info: PodaInfoPort = {
		runs: () => [], runOutput: () => ({ status: "idle", text: "" }), stopRuns: async () => [], changes: async () => [], diff: async () => "", status: async () => [], quota: async () => [],
		sessions: () => [], list: async () => "", copy: async () => true, cliSessions: () => [], sessionTail: () => [],
	};
	let chat!: PodaChatState;
	let conv!: PodaConversation;
	let tasks = filePodaTaskStore(workDir, { root: memRoot });
	const settle = (): Promise<void> => new Promise((resume) => setTimeout(resume, 15));
	/** Nothing of the previous one is kept in memory: only what is on disk. */
	const open = async (config: { readonly cli: string; readonly model: string; readonly effort: string }): Promise<void> => {
		tasks = filePodaTaskStore(workDir, { root: memRoot });
		conv = new PodaConversation(
			{ chat: () => chat, setChat: (change) => void (chat = { ...chat, ...change }), notify: () => {}, openMissions: () => {}, openKeys: () => {}, quit: () => {} },
			{
				// Only for the list of models of Codex, which PODA takes from the fleet.
				agents: { list: () => [{ slot: "audit-1", harness: "codex", model: "openai-codex/gpt-6.3-astra", effort: "medium", role: "Auditoría", canWrite: false }], send: () => assert.fail("no agent may start") },
				orchestrator, info, workingDir: workDir, branch: "main", isSecret: () => false, guardOk: () => true, tasks,
				memory: filePodaProjectMemory(workDir, memRoot),
			},
		);
		chat = { ...conv.initialChat(), orchestrator: { profile: "principal", ...config } };
		conv.loadModels();
		await settle();
	};
	const write = (text: string): void => {
		conv.paste(text);
		conv.press("", { name: "return" });
	};
	const pick = (id: string): void => {
		const index = chat.picker?.items.findIndex((item) => item.id === id) ?? -1;
		assert.ok(index >= 0, `${id} is not in the list ${chat.picker?.kind}: ${chat.picker?.items.map((item) => item.id).join(", ")}`);
		chat = { ...chat, picker: { ...chat.picker!, index } };
		conv.press("", { name: "return" });
	};
	const send = (text: string): Received => {
		const before = received.length;
		write(text);
		assert.equal(received.length, before + 1, "the message went to the orchestrator");
		return received.at(-1)!;
	};
	/** Writes a message that PODA must not send before the user decides, and gives what it asks. */
	const held = (text: string): NonNullable<PodaChatState["picker"]> => {
		const before = received.length;
		write(text);
		assert.equal(received.length, before, "nothing was sent");
		assert.equal(chat.picker?.kind, "context-choice", "the user is asked");
		assert.equal(chat.editor.text, text, "the message is still in the editor");
		return chat.picker!;
	};
	return {
		workDir,
		memRoot,
		received,
		settle,
		write,
		send,
		held,
		pick,
		conversation: () => conv,
		/** A message whose context does not go whole, and what the user decides. */
		decide: (text: string, id: "all" | "some"): Received => {
			held(text);
			const before = received.length;
			pick(id);
			assert.equal(received.length, before + 1, "it goes once the user decides");
			return received.at(-1)!;
		},
		ready: () => open(start),
		restart: open,
		tasks: () => tasks,
		chat: () => chat,
		screen: () => chat.entries.map((entry) => entry.text).join("\n"),
		/** One whole turn. `reply` with `ok: false` is a provider that failed. */
		turn: async (text: string, reply: Partial<PodaOrchestratorReply> = {}): Promise<Received> => {
			const call = send(text);
			call.finish(reply);
			await settle();
			return call;
		},
		/** Messages already answered, recorded with the same call `askOrchestrator` makes, without paying a screen turn for each. */
		earlier: (texts: readonly string[]): void => {
			const id = tasks.activeTask()!.id;
			for (const text of texts) assert.equal(tasks.appendEvent(id, "instruction", { text }).ok, true);
		},
		/** /terminal → another CLI → go on with the task. */
		moveTo: (cli: string, model?: string): void => {
			write("/terminal");
			pick(cli);
			if (chat.picker?.kind === "terminal-transfer") pick("continue_task");
			assert.equal(chat.orchestrator.cli, cli);
			if (!model) return;
			write("/modelo");
			pick(model);
			assert.equal(chat.orchestrator.model, model);
		},
		/** /resumen → Recuperación → the task → what is done with it. */
		recover: (taskId: string, action: "continue" | "switch", cli?: string): void => {
			write("/resumen");
			if (chat.picker?.activeTab !== "recovery") conv.press("", { name: "tab" });
			pick(`__task:${taskId}`);
			pick(action);
			if (cli) pick(cli);
		},
	};
}

export type Lab = ReturnType<typeof lab>;

/** The real route up to the last change: Claude → Codex → Antigravity Helium → Claude, which has not been asked yet. */
export async function untilLastTransfer(h: Lab): Promise<string> {
	await h.ready();
	await h.turn(SAID.brief, { text: "Entendido." });
	const id = h.tasks().activeTask()!.id;
	h.moveTo("codex");
	await h.turn(SAID.codex);
	await h.turn(SAID.status);
	h.moveTo("antigravity", "gemini-helium-xhigh");
	await h.turn(SAID.helium);
	h.moveTo("claude");
	return id;
}
