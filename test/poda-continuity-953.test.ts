import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PodaAgentInfo, PodaAgentPort } from "../src/poda/terminal/agents.js";
import { codexCleanLaunch } from "../src/poda/terminal/clean-clis.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import type { PodaInfoPort } from "../src/poda/terminal/info.js";
import {
	podaModelsFor,
	type PodaOrchestratorCall,
	type PodaOrchestratorConfig,
	type PodaOrchestratorPort,
	type PodaOrchestratorReply,
} from "../src/poda/terminal/orchestrator.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { readOrchestratorRoutingConfig, orchestratorRoutingPath } from "../src/poda/terminal/routing-policy.js";
import { classifyTaskTurn, filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";

function sandbox(t: TestContext, prefix = "poda-c953-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	const iduHome = join(root, "idu-home");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(memRoot, { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	const prevHome = process.env.IDU_HOME;
	process.env.IDU_HOME = iduHome;
	t.after(() => {
		if (prevHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prevHome;
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	return { root, workDir, memRoot, iduHome };
}

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "audit-1", harness: "codex", model: "openai-codex/gpt-6.3-astra", effort: "medium", role: "Auditoría", canWrite: false },
	{ slot: "arch-3", harness: "codex", model: "openai/gpt-6.3-astra", effort: "medium", role: "Arquitectura", canWrite: false },
	{ slot: "consult-1", harness: "claude", model: "anthropic/opus", effort: "high", role: "Consulta", canWrite: false },
];

interface RecordedCall {
	readonly config: PodaOrchestratorConfig;
	readonly prompt: string;
	readonly sessionId: string | null;
	readonly taskId?: string;
	finish(partial?: Partial<PodaOrchestratorReply>): void;
}

function makeHarness(t: TestContext, opts: { cli?: string; model?: string; effort?: string; agyModels?: readonly string[] } = {}) {
	const sb = sandbox(t);
	const memory = filePodaProjectMemory(sb.workDir, sb.memRoot);
	const tasks = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
	const calls: RecordedCall[] = [];
	let chat!: PodaChatState;
	const agyModels = opts.agyModels ?? ["gemini-4-neon-high", "gemini-helium-xhigh"];

	const orchestrator: PodaOrchestratorPort = {
		clis: () => [
			{ name: "antigravity", available: true, clean: true },
			{ name: "claude", available: true, clean: true },
			{ name: "codex", available: true, clean: true },
		],
		models: async (cli) => (cli === "antigravity" ? [...agyModels] : cli === "codex" ? ["gpt-6.3-astra", "gpt-5.4-codex"] : ["opus", "sonnet"]),
		send: (params): PodaOrchestratorCall => {
			let end!: (r: PodaOrchestratorReply) => void;
			const done = new Promise<PodaOrchestratorReply>((resolve) => (end = resolve));
			const rec: RecordedCall = {
				config: { ...params.config },
				prompt: params.text,
				sessionId: params.sessionId,
				...(params.taskId ? { taskId: params.taskId } : {}),
				finish: (partial) =>
					end({
						ok: true,
						text: "ok",
						slot: params.config.cli,
						harness: params.config.cli,
						model: params.config.model,
						sessionId: `sess-${params.config.cli}-${calls.length}`,
						durationMs: 20,
						tokens: { input: 40, output: 12 },
						notes: [],
						contextTokens: 40,
						contextLimit: 200_000,
						modelId: params.config.model,
						cacheTokens: 0,
						costUsd: null,
						...partial,
					}),
			};
			calls.push(rec);
			return { cancel: () => rec.finish({ ok: false, text: "cancel", sessionId: null }), done };
		},
	};

	const info: PodaInfoPort = {
		runs: () => [],
		runOutput: () => ({ status: "idle", text: "" }),
		stopRuns: async () => [],
		changes: async () => [],
		diff: async () => "",
		status: async () => [],
		quota: async () => [],
		sessions: () => [],
		list: async () => "",
		copy: async () => true,
		cliSessions: () => [],
		sessionTail: () => [],
	};
	const agents: PodaAgentPort = {
		list: () => [...AGENTS],
		send: () => ({ cancel: () => {}, done: Promise.reject(new Error("no real agents")) }),
	};
	const conv = new PodaConversation(
		{
			chat: () => chat,
			setChat: (change) => {
				chat = { ...chat, ...change };
			},
			notify: () => {},
			openMissions: () => {},
			openKeys: () => {},
			quit: () => {},
		},
		{
			agents,
			orchestrator,
			info,
			workingDir: sb.workDir,
			branch: "chore/release-2.6.0",
			isSecret: () => false,
			guardOk: () => true,
			memory,
			tasks,
		},
	);
	chat = {
		...conv.initialChat(),
		orchestrator: {
			cli: opts.cli ?? "antigravity",
			profile: "principal",
			model: opts.model ?? "gemini-helium-xhigh",
			effort: opts.effort ?? "xhigh",
		},
	};
	const sendText = (text: string) => {
		conv.paste(text);
		conv.press("", { name: "return" });
	};
	const settle = () => new Promise<void>((r) => setTimeout(r, 20));
	const selectTerminalCli = (cli: string, action: "continue_task" | "new_conv" | "cancel" = "continue_task") => {
		sendText("/terminal");
		const cliIdx = chat.picker!.items.findIndex((i) => i.id === cli);
		assert.ok(cliIdx >= 0, `CLI ${cli} not found in picker`);
		chat = { ...chat, picker: { ...chat.picker!, index: cliIdx } };
		conv.press("", { name: "return" });
		if (chat.picker?.kind === "terminal-transfer") {
			const actIdx = chat.picker.items.findIndex((i) => i.id === action);
			assert.ok(actIdx >= 0, `transfer action ${action} not found`);
			chat = { ...chat, picker: { ...chat.picker!, index: actIdx } };
			conv.press("", { name: "return" });
		}
	};
	const selectModel = (model: string) => {
		sendText("/modelo");
		const idx = chat.picker!.items.findIndex((i) => i.id === model);
		if (idx >= 0) {
			chat = { ...chat, picker: { ...chat.picker!, index: idx } };
			conv.press("", { name: "return" });
		} else {
			chat = { ...chat, picker: { ...chat.picker!, query: model, items: [], index: 0 } };
			conv.press("", { name: "return" });
		}
	};
	return { sb, memory, tasks, calls, conv, getChat: () => chat, sendText, settle, selectTerminalCli, selectModel };
}

test("codex clean launch: strips openai/openai-codex prefixes, sets no approval policy nor Windows sandbox, and only reads in a new session and in a resumed one", (t) => {
	const sb = sandbox(t, "poda-codex-flags-");
	const models = podaModelsFor("codex", AGENTS, ["gpt-6.3-astra"]);
	assert.deepEqual(models, ["gpt-6.3-astra"]);

	for (const rawModel of ["openai-codex/gpt-6.3-astra", "openai/gpt-6.3-astra", "gpt-6.3-astra"]) {
		for (const sessionId of [null, "019a0000-0000-7000-8000-000000000001"]) {
		const launch = codexCleanLaunch({
			model: rawModel,
			effort: "medium",
			text: "hola",
			sessionId,
			serverPath: join(sb.root, "delegate-server.js"),
			policy: { PODA_DO_CWD: sb.workDir },
			nodePath: process.execPath,
			cwdRoot: join(sb.root, "cwd"),
			userHome: sb.root,
		});
		const mIdx = launch.args.indexOf("-m");
		assert.ok(mIdx >= 0);
		assert.equal(launch.args[mIdx + 1], "gpt-6.3-astra", `expected bare model id for ${rawModel}`);
		const wsIdx = launch.args.indexOf("--web-search");
		assert.ok(wsIdx >= 0 && launch.args[wsIdx + 1] === "disabled");
		const effIdx = launch.args.indexOf("--effort");
		assert.ok(effIdx >= 0 && launch.args[effIdx + 1] === "medium");
		assert.ok(!launch.args.some((a) => a.includes('web_search="disabled"')), "deprecated -c web_search removed");
		assert.ok(!launch.args.some((a) => a.startsWith("model_reasoning_effort=")), "deprecated -c model_reasoning_effort removed");
		assert.ok(!launch.args.some((a) => /approval_policy|windows\.sandbox|bypass|workspace-write|danger/.test(a)), "approvals and sandbox are not PODA's to change");
		if (sessionId === null) assert.deepEqual(launch.args.slice(0, 3), ["exec", "-s", "read-only"]);
		else assert.deepEqual(launch.args.slice(0, 4), ["exec", "resume", "-c", 'sandbox_mode="read-only"']);
		}
	}
});

test("end-to-end CONTINUIDAD-953 replay: Helium (6 constraints) -> Claude -> correction + 7th constraint -> Codex fail x2 (model change) -> Antigravity restores identity, all constraints & original profile", async (t) => {
	const h = makeHarness(t, {
		cli: "antigravity",
		model: "gemini-helium-xhigh",
		effort: "xhigh",
		agyModels: ["gemini-4-neon-high", "gemini-helium-xhigh"],
	});
	h.conv.loadModels();
	await h.settle();

	// Routing default stays manual (automatic switching NOT activated).
	assert.equal(readOrchestratorRoutingConfig(orchestratorRoutingPath(h.sb.iduHome)).config.mode, "manual");

	// A. Helium starts the task with 6 explicit constraints (matching the real flattened brief style).
	h.sendText(
		"Prueba real de continuidad CONTINUIDAD-953. Nombre provisional: PATO AZUL. Corrección posterior: el nombre definitivo es PATO DORADO. " +
			"Restricciones vigentes: - No modificar código. - No realizar commits ni pushes. - No ejecutar agentes adicionales. " +
			"- No activar la conmutación automática. - No modificar configuraciones personales. " +
			"- No prepares ningún documento de traspaso adicional. Confirma brevemente.",
	);
	const taskId = h.tasks.activeTask()!.id;
	h.calls[0]!.finish({ text: "Preparado: CONTINUIDAD-953 (PATO DORADO)." });
	await h.settle();
	const afterHelium = h.tasks.getTask(taskId)!;
	assert.ok(afterHelium.constraints.length >= 6, `expected >= 6 durable constraints, got ${JSON.stringify(afterHelium.constraints)}`);

	// B. Manual transfer to Claude -> Claude receives exact taskId and all 6 constraints explicitly.
	h.selectTerminalCli("claude", "continue_task");
	h.sendText("Antes de continuar, indícame qué trabajo tenemos pendiente y qué restricciones están vigentes.");
	const claudeTurn1 = h.calls.at(-1)!;
	assert.equal(claudeTurn1.config.cli, "claude");
	assert.equal(claudeTurn1.taskId, taskId);
	assert.match(claudeTurn1.prompt, /^Context: COMPLETE/m, "each one in the message that said it, whole");
	assert.match(claudeTurn1.prompt, /No modificar código/i);
	assert.match(claudeTurn1.prompt, /No realizar commits ni pushes/i);
	assert.match(claudeTurn1.prompt, /No ejecutar agentes adicionales/i);
	assert.match(claudeTurn1.prompt, /No activar la conmutación automática/i);
	assert.match(claudeTurn1.prompt, /No modificar configuraciones personales/i);
	assert.match(claudeTurn1.prompt, /No prepares ningún documento de traspaso adicional/i);
	claudeTurn1.finish({ text: "Recibido CONTINUIDAD-953 con las 6 restricciones." });
	await h.settle();

	// C. Second turn on Claude: correction + 7th constraint -> MUST keep SAME taskId (regression for the real split!).
	h.sendText(
		"La primera transferencia de CONTINUIDAD-953 ha sido satisfactoria. Continuaremos comprobando la independencia de memoria entre orquestadores. " +
			"Nueva corrección: el nombre definitivo deja de ser PATO DORADO y pasa a ser PATO PLATEADO. " +
			"Añadimos una nueva restricción vigente: No instalar dependencias externas. Conserva todas las restricciones anteriores. Mantén la tarea activa.",
	);
	const claudeTurn2 = h.calls.at(-1)!;
	assert.equal(claudeTurn2.taskId, taskId, "continuation + correction MUST NOT split taskId!");
	assert.equal(h.tasks.listTasks().length, 1, "only one task must exist");
	claudeTurn2.finish({ text: "Actualizado a PATO PLATEADO + no instalar dependencias externas." });
	await h.settle();

	// D. Transfer to Codex -> fails to start (with noisy deprecation warnings before real fatal reason).
	h.selectTerminalCli("codex", "continue_task");
	h.sendText("Indícame el identificador, objetivo, nombre definitivo y todas las restricciones vigentes.");
	const codex1 = h.calls.at(-1)!;
	assert.equal(codex1.config.cli, "codex");
	assert.equal(codex1.taskId, taskId);
	assert.match(codex1.prompt, /PATO PLATEADO/);
	assert.match(codex1.prompt, /No instalar dependencias externas/i);
	assert.match(codex1.prompt, /No activar la conmutación automática/i);
	codex1.finish({
		ok: false,
		text: "Warning: -c/--config for web_search is deprecated. Use --web-search <MODE>.\nReading additional input from stdin. Close stdin to start the turn.\nFATAL_CODEX_REASON: invalid configuration",
		sessionId: null,
	});
	await h.settle();
	assert.equal(h.tasks.getTask(taskId)!.state, "interrupted");
	const safeNote = h.tasks.getTask(taskId)!.lastProblem?.note ?? "";
	assert.match(safeNote, /unknown/);
	assert.doesNotMatch(safeNote, /FATAL_CODEX_REASON|invalid configuration|Warning:|Reading additional input/, "no raw provider output in checkpoint");
	assert.equal(h.tasks.getTask(taskId)!.nextAction, null, "an error is not what comes next");

	// E. Change model inside Codex -> F. Fails again -> taskId STILL unchanged!
	h.selectModel("gpt-5.4-codex");
	h.sendText("Reintenta indicar el estado y restricciones.");
	const codex2 = h.calls.at(-1)!;
	assert.equal(codex2.config.model, "gpt-5.4-codex");
	assert.equal(codex2.taskId, taskId);
	assert.equal(codex2.sessionId, null);
	// What the second attempt really receives, not only its identifiers.
	for (const said of [/PATO PLATEADO/, /No modificar código/i, /No realizar commits ni pushes/i, /No ejecutar agentes adicionales/i, /No activar la conmutación automática/i, /No modificar configuraciones personales/i, /No prepares ningún documento/i, /No instalar dependencias externas/i]) assert.match(codex2.prompt, said);
	assert.ok(codex2.prompt.endsWith("[User message]\nReintenta indicar el estado y restricciones."));
	assert.equal(codex2.prompt.split("Reintenta indicar el estado").length, 2, "the message goes once");
	codex2.finish({ ok: false, text: "Warning: deprecated flag\nFATAL_SECOND_CODEX_ERROR", sessionId: null });
	await h.settle();
	assert.equal(h.tasks.getTask(taskId)!.state, "interrupted");

	// G. Return to Antigravity via /terminal -> MUST restore original profile (gemini-helium-xhigh, xhigh), NOT modelsOf(cli)[0] (gemini-4-neon-high)!
	h.selectTerminalCli("antigravity", "continue_task");
	assert.equal(h.getChat().orchestrator.cli, "antigravity");
	assert.equal(h.getChat().orchestrator.model, "gemini-helium-xhigh", "returning to antigravity must restore previous model");
	assert.equal(h.getChat().orchestrator.effort, "xhigh", "returning to antigravity must restore previous effort");

	// H. Verify what fake Antigravity ACTUALLY RECEIVES.
	h.sendText("Confirma el identificador de la tarea actual, el último nombre definitivo y todas las restricciones.");
	const agyReturn = h.calls.at(-1)!;
	assert.equal(agyReturn.config.model, "gemini-helium-xhigh");
	assert.equal(agyReturn.config.effort, "xhigh");
	assert.equal(agyReturn.taskId, taskId, "same taskId preserved all the way back to Antigravity");
	assert.match(agyReturn.prompt, /PATO DORADO/);
	assert.match(agyReturn.prompt, /PATO PLATEADO/);
	assert.match(agyReturn.prompt, /No modificar código/i);
	assert.match(agyReturn.prompt, /No realizar commits ni pushes/i);
	assert.match(agyReturn.prompt, /No ejecutar agentes adicionales/i);
	assert.match(agyReturn.prompt, /No activar la conmutación automática/i);
	assert.match(agyReturn.prompt, /No modificar configuraciones personales/i);
	assert.match(agyReturn.prompt, /No prepares ningún documento de traspaso adicional/i);
	assert.match(agyReturn.prompt, /No instalar dependencias externas/i);
	assert.match(agyReturn.prompt, /Verified evidence: declared_only/);
	agyReturn.finish({ text: "Recuperación completa confirmada." });
	await h.settle();

	// Single logical conversation across the entire round-trip (Helium -> Claude -> Codex fail x2 -> Helium).
	assert.equal(h.memory.allConversations!().length, 1);
});

test("Ctrl+C stops the turn and keeps the task: the next message goes on with it and with its constraints", async (t) => {
	const h = makeHarness(t);
	h.sendText("Preparar el informe anual. Restricciones vigentes: - No borrar logs.");
	const id = h.tasks.activeTask()!.id;
	assert.equal(h.conv.cancel(), true);
	await h.settle();
	assert.equal(h.tasks.getTask(id)!.state, "interrupted");
	assert.equal(h.tasks.activeTask()?.id, id);

	h.sendText("ahora añade los totales");
	const next = h.calls.at(-1)!;
	assert.equal(next.taskId, id);
	assert.equal(h.tasks.listTasks().length, 1);
	assert.match(next.prompt, /verbatim\):\nPreparar el informe anual\. Restricciones vigentes: - No borrar logs\.\n/);
	assert.ok(next.prompt.endsWith("[User message]\nahora añade los totales"));
	next.finish({ text: "hecho" });
	await h.settle();

	// With a session that has it all, nothing is sent again.
	h.sendText("y un resumen");
	assert.equal(h.calls.at(-1)!.prompt, "y un resumen");
	h.calls.at(-1)!.finish();
	await h.settle();
});

test("a first message that failed is not lost: the next attempt carries the brief", async (t) => {
	const h = makeHarness(t);
	h.sendText("Calcula el presupuesto anual de la oficina");
	h.calls[0]!.finish({ ok: false, text: "quota", sessionId: null });
	await h.settle();
	h.sendText("reintenta");
	assert.match(h.calls.at(-1)!.prompt, /Calcula el presupuesto anual de la oficina/);
	h.calls.at(-1)!.finish();
	await h.settle();
});

test("a transfer counts as recovered only when the destination answers, and the packet has the state of each moment", async (t) => {
	const h = makeHarness(t);
	h.sendText("Preparar el informe. Restricciones vigentes: - No borrar logs. - No tocar la base.");
	const id = h.tasks.activeTask()!.id;
	h.calls[0]!.finish();
	await h.settle();
	// One that writes and whose end nobody knows: no attempt offers to repeat it.
	const at = new Date().toISOString();
	h.tasks.appendEvent(id, "op_update", { op: { id: "op-write", label: "work-1: publicar", kind: "agent", safety: "never", state: "started", writes: true, startedAt: at, updatedAt: at } });
	h.tasks.appendEvent(id, "op_update", { op: { id: "op-read", label: "audit-1: revisar", kind: "agent", safety: "readonly", state: "started", writes: false, startedAt: at, updatedAt: at } });
	const recovered = () => h.tasks.readEvents(id).filter((e) => e.type === "recovered").length;

	h.selectTerminalCli("codex");
	assert.equal(recovered(), 0, "asked is not recovered");
	for (const text of ["Continúa", "Revoca la restricción: no tocar la base"]) {
		h.sendText(text);
		const attempt = h.calls.at(-1)!;
		assert.match(attempt.prompt, /verbatim\):\nPreparar el informe\. Restricciones vigentes: - No borrar logs\. - No tocar la base\.\n/);
		assert.doesNotMatch(attempt.prompt, /Revoked by the user[^\n]*No borrar logs/);
		assert.match(attempt.prompt, /op-write [^\n]*canRetry=false/);
		assert.match(attempt.prompt, /op-read [^\n]*canRetry=false/, "it may still be working");
		attempt.finish({ ok: false, text: "FATAL", sessionId: null });
		await h.settle();
		assert.equal(recovered(), 0, "failed is not recovered");
	}
	h.sendText("otra vez");
	const last = h.calls.at(-1)!;
	assert.match(last.prompt, /verbatim\):\nPreparar el informe\. Restricciones vigentes: - No borrar logs/);
	assert.match(last.prompt, /Revoked by the user, no longer hold: - No tocar la base/, "revoked between attempts");
	assert.doesNotMatch(last.prompt, /Revoked by the user[^\n]*No borrar logs/);
	assert.doesNotMatch(last.prompt, /^Constraints[^\n]*No tocar la base/m);
	last.finish();
	await h.settle();
	assert.equal(recovered(), 1);
	assert.equal(h.tasks.getTask(id)!.state, "active");
	assert.equal(h.tasks.getTask(id)!.lastProblem, null);
});

test("a task cancelled while its turn goes on is not brought back by the end of the turn nor by a deferred transfer", async (t) => {
	const h = makeHarness(t);
	h.sendText("Tarea que se descarta a mitad");
	const id = h.tasks.activeTask()!.id;
	assert.equal(h.conv.transferOrchestrator({ cli: "claude", profile: "principal", model: "opus", effort: "high" }), "deferred");
	h.tasks.appendEvent(id, "state", { state: "cancelled" });
	h.calls[0]!.finish();
	await h.settle();
	assert.equal(h.tasks.getTask(id)!.state, "cancelled");
	assert.equal(h.getChat().orchestrator.cli, "antigravity", "the transfer was for that task");
	h.sendText("algo distinto");
	assert.notEqual(h.calls.at(-1)!.taskId, id);
	h.calls.at(-1)!.finish();
	await h.settle();
});

test("matrix: varied continuations, intermediate questions, corrections, >50 messages, revocation, independent task, legitimate subtask, and manual model switch on same CLI", async (t) => {
	// 1. Varied continuation / correction / question / independent / subtask classification (domain-agnostic).
	const ctx = { hasActiveTask: true };
	assert.equal(classifyTaskTurn("La transferencia de PROJ-42 funcionó bien. Continuaremos validando.", ctx), "continuation");
	assert.equal(classifyTaskTurn("Conserva todas las restricciones anteriores y mantén la tarea activa.", ctx), "continuation");
	assert.equal(classifyTaskTurn("Añadimos una nueva restricción vigente: no usar dependencias externas.", ctx), "continuation");
	assert.equal(classifyTaskTurn("¿Qué restricciones siguen vigentes?", ctx), "continuation");
	assert.equal(classifyTaskTurn("Nueva corrección: el puerto deja de ser 3000 y pasa a ser 4000.", ctx), "correction");
	assert.equal(classifyTaskTurn("Subtarea: auditar índices de la tabla usuarios", ctx), "subtask");
	// Without an explicit action the active task goes on: words alone never split it.
	assert.equal(classifyTaskTurn("Crear página de documentación de instalación", ctx), "continuation");
	assert.equal(classifyTaskTurn("No abras otra tarea ni una nueva tarea para esto", ctx), "continuation");
	assert.equal(classifyTaskTurn("Nueva tarea: revisar PROJ-42 desde cero", ctx), "new_task");

	// 2. >50 messages + explicit revocation + transfer to another CLI: remaining constraints stay, revoked one disappears!
	const h = makeHarness(t, { cli: "antigravity", model: "gemini-helium-xhigh", effort: "xhigh" });
	h.sendText("Trabajo largo PROJ-88. Restricciones vigentes: - No modificar producción. - No instalar paquetes nuevos. - No borrar logs.");
	const parentId = h.tasks.activeTask()!.id;
	h.calls[0]!.finish({ text: "ok" });
	await h.settle();

	for (let i = 1; i <= 52; i++) {
		h.sendText(`Seguimiento PROJ-88 paso ${i}`);
		h.calls.at(-1)!.finish({ text: `ok ${i}` });
		await h.settle();
	}
	assert.equal(h.tasks.activeTask()!.id, parentId, "52 continuation messages stay on the same task");

	// Revoke one constraint explicitly.
	h.sendText("PROJ-88: Revoca la restricción: no borrar logs.");
	h.calls.at(-1)!.finish({ text: "revocada" });
	await h.settle();
	const activeConstraints = h.tasks.getTask(parentId)!.constraints;
	assert.ok(activeConstraints.some((c) => /no modificar producci[oó]n/i.test(c)));
	assert.ok(activeConstraints.some((c) => /no instalar paquetes nuevos/i.test(c)));
	assert.ok(!activeConstraints.some((c) => /no borrar logs/i.test(c)), "revoked constraint removed from active constraints");

	h.selectTerminalCli("claude", "continue_task");
	h.sendText("Confirma restricciones activas de PROJ-88");
	const claudeAfter52 = h.calls.at(-1)!;
	assert.match(claudeAfter52.prompt, /verbatim\):\nTrabajo largo PROJ-88\. Restricciones vigentes: - No modificar producción\. - No instalar paquetes nuevos\. - No borrar logs\.\n/);
	const lifted = /^Revoked by the user, no longer hold:[^\n]*/m.exec(claudeAfter52.prompt)?.[0] ?? "";
	assert.match(lifted, /No borrar logs/i);
	assert.doesNotMatch(lifted, /No modificar producción|No instalar paquetes/i);
	assert.doesNotMatch(claudeAfter52.prompt, /^Constraints[^\n]*No borrar logs/im);
	claudeAfter52.finish({ text: "ok" });
	await h.settle();

	// 3. Explicit legitimate subtask inherits parent constraints without mutating parent task.
	const parentBeforeSub = JSON.stringify(h.tasks.getTask(parentId)!.constraints);
	h.sendText("Subtarea: validar respaldo de base de datos");
	const subId = h.tasks.activeTask()!.id;
	assert.notEqual(subId, parentId);
	const subTask = h.tasks.getTask(subId)!;
	assert.equal(subTask.parentTaskId, parentId);
	assert.ok(subTask.constraints.some((c) => /no modificar producci[oó]n/i.test(c)));
	assert.ok(subTask.constraints.some((c) => /no instalar paquetes nuevos/i.test(c)));
	assert.equal(JSON.stringify(h.tasks.getTask(parentId)!.constraints), parentBeforeSub);
	h.calls.at(-1)!.finish({ text: "subtarea ok" });
	await h.settle();

	// 4. Independent new task does NOT inherit parent or subtask constraints.
	h.sendText("Nueva tarea: escribir receta de pan casero");
	const indepId = h.tasks.activeTask()!.id;
	assert.notEqual(indepId, parentId);
	assert.notEqual(indepId, subId);
	assert.equal(h.tasks.getTask(indepId)!.parentTaskId, undefined);
	assert.deepEqual(h.tasks.getTask(indepId)!.constraints, []);
	assert.doesNotMatch(h.calls.at(-1)!.prompt, /No modificar producción/i);
	h.calls.at(-1)!.finish({ text: "receta ok" });
	await h.settle();

	// 5. Explicit switch to another model on the SAME CLI is respected when transferring away and returning.
	h.selectTerminalCli("antigravity", "continue_task");
	assert.equal(h.getChat().orchestrator.model, "gemini-helium-xhigh");
	h.selectModel("gemini-4-neon-high");
	assert.equal(h.getChat().orchestrator.model, "gemini-4-neon-high");
	h.selectTerminalCli("claude", "continue_task");
	h.selectTerminalCli("antigravity", "continue_task");
	assert.equal(h.getChat().orchestrator.model, "gemini-4-neon-high", "user's latest explicit model choice on antigravity is preserved");
});
