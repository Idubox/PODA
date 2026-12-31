import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PodaAgentInfo, PodaAgentPort } from "../src/poda/terminal/agents.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { idupiInfoPort, type PodaCliSession, type PodaInfoPort } from "../src/poda/terminal/info.js";
import type { PodaOrchestratorCall, PodaOrchestratorPort, PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import { newPodaLayout, renderPodaTerminal, type PodaChatState, type PodaTerminalState } from "../src/poda/terminal/render.js";
import {
	buildAssistedQuotaProposal,
	orchestratorRoutingPath,
	readOrchestratorRoutingConfig,
	suggestHabitualOrchestrators,
	type AuthorizedOrchestratorProfile,
} from "../src/poda/terminal/routing-policy.js";
import { buildTaskFingerprint, classifyTaskTurn, extractCriticalConstraints, filePodaTaskStore, reconcileOperation } from "../src/poda/terminal/task-recovery.js";

function sandbox(t: TestContext, prefix = "poda-rpc-") {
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
	{ slot: "work-1", harness: "claude", model: "opus", effort: "high", role: "Trabajo", canWrite: true },
];

function makeConv(
	t: TestContext,
	opts: {
		cli?: string;
		model?: string;
		effort?: string;
		cliSessions?: PodaCliSession[];
		learning?: readonly PodaDelegationRecord[];
	} = {},
) {
	const sb = sandbox(t);
	const memory = filePodaProjectMemory(sb.workDir, sb.memRoot);
	const tasks = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
	const turns: { prompt: string; cli: string; finish(partial?: Partial<PodaOrchestratorReply>): void }[] = [];
	let chat!: PodaChatState;

	const orchestrator: PodaOrchestratorPort = {
		clis: () => [
			{ name: "antigravity", available: true, clean: true, detail: "fake" },
			{ name: "claude", available: true, clean: true, detail: "fake" },
			{ name: "codex", available: true, clean: true, detail: "fake" },
		],
		send: (params): PodaOrchestratorCall => {
			let end!: (r: PodaOrchestratorReply) => void;
			const done = new Promise<PodaOrchestratorReply>((resolve) => (end = resolve));
			const handle = {
				prompt: params.text,
				cli: params.config.cli,
				finish: (partial?: Partial<PodaOrchestratorReply>) =>
					end({
						ok: true,
						text: "ok",
						slot: params.config.cli,
						harness: params.config.cli,
						model: params.config.model,
						sessionId: `sess-${params.config.cli}-${turns.length}`,
						durationMs: 25,
						tokens: { input: 20, output: 10 },
						notes: [],
						contextTokens: 20,
						contextLimit: 200_000,
						modelId: params.config.model,
						cacheTokens: 0,
						costUsd: null,
						...partial,
					}),
			};
			turns.push(handle);
			return { cancel: () => handle.finish({ ok: false, text: "cancel", sessionId: null }), done };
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
		cliSessions: () => opts.cliSessions ?? [],
		sessionTail: () => [],
	};
	const agents: PodaAgentPort = {
		list: () => [...AGENTS],
		send: () => ({ cancel: () => {}, done: Promise.reject(new Error("no real agents")) }),
	};
	const conversation = new PodaConversation(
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
			branch: "main",
			isSecret: () => false,
			guardOk: () => true,
			memory,
			tasks,
			...(opts.learning ? { learning: () => opts.learning! } : {}),
		},
	);
	chat = {
		...conversation.initialChat(),
		orchestrator: {
			cli: opts.cli ?? "antigravity",
			profile: "principal",
			model: opts.model ?? "gemini-helium-xhigh",
			effort: opts.effort ?? "xhigh",
		},
	};
	const sendText = (text: string) => {
		conversation.press(text, {});
		conversation.press("", { name: "return" });
	};
	const draw = (): string => {
		const state: PodaTerminalState = {
			screen: { name: "chat" },
			tab: "real",
			selected: 0,
			recorded: [],
			prepared: [],
			keys: [],
			view: null,
			live: null,
			technical: false,
			scroll: 0,
			notice: null,
			nowMs: 0,
			chat,
		};
		return renderPodaTerminal(state, { width: 120, height: 40 }, newPodaLayout())
			.join("\n")
			.replace(/\x1b\[[0-9;]*m/g, "");
	};
	const settle = () => new Promise<void>((r) => setTimeout(r, 15));
	return { sb, memory, tasks, turns, conversation, getChat: () => chat, sendText, draw, settle };
}

test("instruction durability beyond 16 messages: prohibition in msg #1 + 50 cli_received messages, revocations, goal change, fulfilled temp, natural language, and multi-turn seq resets", async (t) => {
	const sb = sandbox(t);
	const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
	const { task } = store.startTask({ brief: "Vigencia larga de instrucciones" });
	assert.ok(task);
	const baseMs = Date.parse("2026-12-27T12:00:00.000Z");
	const ts = (sec: number) => new Date(baseMs + sec * 1000).toISOString();

	// Prohibition in message #1 (turn 1, seq 1) + varied natural language.
	store.appendEvent(task.id, "live_msg", {
		msg: { id: "t1:1", seq: 1, turnId: "1", text: "PROHIBIDO: no publicar ni ejecutar deploys sin permiso. Evita tocar credenciales.", critico: true, state: "cli_received", at: ts(1), updatedAt: ts(1) },
	});
	// A temporary instruction that is later fulfilled.
	store.appendEvent(task.id, "live_msg", {
		msg: { id: "t1:2", seq: 2, turnId: "1", text: "TEMPORAL: compilar una vez ahora", critico: false, state: "cli_received", at: ts(2), updatedAt: ts(2) },
	});
	store.appendEvent(task.id, "live_msg", {
		msg: { id: "t1:2", seq: 2, turnId: "1", text: "TEMPORAL: compilar una vez ahora", critico: false, state: "cli_received", note: "completed", at: ts(2), updatedAt: ts(3) },
	});
	// Multi-turn seq reset (turn 2, seq 1) with a prohibition that will later be revoked.
	store.appendEvent(task.id, "live_msg", {
		msg: { id: "t2:1", seq: 1, turnId: "2", text: "Sin commits hasta nuevo aviso.", critico: false, state: "cli_received", at: ts(4), updatedAt: ts(4) },
	});
	// 50 subsequent confirmed `cli_received` messages pushing msg #1 far past both 16 inline AND 40 stored liveMessages!
	for (let i = 1; i <= 50; i++) {
		store.appendEvent(task.id, "live_msg", {
			msg: { id: `t3:${i}`, seq: i, turnId: "3", text: `Seguimiento rutinario número ${i}`, critico: false, state: "cli_received", at: ts(10 + i), updatedAt: ts(10 + i) },
		});
	}
	// Revoked prohibition + revoked authorization + goal change.
	store.appendEvent(task.id, "constraint_revoked", { pattern: "sin commits" });
	store.appendEvent(task.id, "authorization", { authorization: { id: "auth-deploy", scope: "deploy prod", grantedAt: ts(1) } });
	store.appendEvent(task.id, "authorization_revoked", { id: "auth-deploy" });
	store.appendEvent(task.id, "goal_change", { goal: "Nuevo objetivo: auditar seguridad únicamente" });

	// Varied natural language extraction check.
	assert.ok(extractCriticalConstraints("No puedes modificar cuentas. Solo lectura. Queda prohibido usar modelos gratuitos.").length >= 2);

	const pkt = store.buildRecoveryPacket(task.id, {
		mode: "poda",
		currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }),
	})!;
	assert.ok(pkt.criticalConstraints.some((c) => /no publicar ni ejecutar deploys/i.test(c)), "msg #1 prohibition survived 50 later cli_received messages!");
	assert.ok(pkt.criticalConstraints.some((c) => /Evita tocar credenciales/i.test(c)));
	assert.ok(!pkt.criticalConstraints.some((c) => /sin commits/i.test(c)), "revoked prohibition must NOT resurrect");
	assert.match(pkt.text, /Nuevo objetivo: auditar seguridad únicamente/);
	assert.match(pkt.text, /REVOKED authorizations[\s\S]*auth-deploy/);
	assert.doesNotMatch(pkt.text, /TEMPORAL: compilar una vez ahora/, "fulfilled temp instruction excluded");

	const recAuth = reconcileOperation(
		{ id: "op-dep", label: "deploy", kind: "publish", safety: "never", state: "not_started", authorizationId: "auth-deploy", startedAt: ts(1), updatedAt: ts(1) },
		store.getTask(task.id)!.authorizations,
	);
	assert.equal(recAuth.status, "revoked");
	assert.equal(recAuth.canRetry, false);

	// Check multi-turn seq reset chronological order directly in a clean short task.
	const { task: tSeq } = store.startTask({ brief: "Seq reset test" });
	store.appendEvent(tSeq!.id, "live_msg", { msg: { id: "a:1", seq: 1, turnId: "1", text: "PRIMERO_T1", critico: false, state: "cli_received", at: ts(1), updatedAt: ts(1) } });
	store.appendEvent(tSeq!.id, "live_msg", { msg: { id: "b:1", seq: 1, turnId: "2", text: "SEGUNDO_T2", critico: false, state: "cli_received", at: ts(5), updatedAt: ts(5) } });
	const pktSeq = store.buildRecoveryPacket(tSeq!.id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }) })!;
	assert.ok(pktSeq.text.indexOf("PRIMERO_T1") < pktSeq.text.indexOf("SEGUNDO_T2"), "multi-turn seq reset preserves chronological order");
});

test("/resumen UX: 2 personal sessions + 100 automatic tasks, tabs via Tab/Left/Right, folded completed history, clean titles, discreet urgent badge, sidechain filter, logical conversation dedup", async (t) => {
	const h = makeConv(t, { cli: "antigravity", model: "gemini-helium-xhigh", effort: "xhigh" });
	// Two real user conversations (1 legacy without conversationId, 1 linked across Helium -> Claude).
	h.memory.record("antigravity", "sess-legacy", "Sesión antigua personal", "ok");
	h.memory.record("antigravity", "sess-agy", "Conversación lógica multi-CLI", "ok", 100, { conversationId: "conv-1" });
	h.memory.record("claude", "sess-claude", "Continuación en Claude", "ok", 120, { conversationId: "conv-1" });
	const logical = h.memory.allConversations!();
	assert.equal(logical.length, 2, "Helium -> Claude deduplicated into one logical conversation");
	assert.deepEqual(logical[0]!.linkedSessions, [{ cli: "antigravity", id: "sess-agy" }]);

	// Record 100 automatic tasks (mix of active, interrupted, completed).
	for (let i = 0; i < 97; i++) {
		const { task } = h.tasks.startTask({ brief: `Tarea automática ${i}` });
		if (i < 95) h.tasks.appendEvent(task!.id, "state", { state: "active" });
		else h.tasks.appendEvent(task!.id, "state", { state: "completed" });
	}
	const { task: tInt } = h.tasks.startTask({ brief: "Tarea interrumpida importante" });
	h.tasks.appendEvent(tInt!.id, "state", { state: "interrupted" });
	h.memory.record("antigravity", "sess-personal-2", "Mi segunda conversación", "ok");

	// Opening /resumen ALWAYS lands on `Mis sesiones` (personal sessions only, no tasks prepended, no declared_only/task- IDs).
	h.sendText("/resumen");
	const p0 = h.getChat().picker!;
	assert.equal(p0.activeTab, "mine");
	assert.equal(p0.items.length, 2);
	assert.ok(p0.items.every((it) => !it.id.startsWith("__task:")));
	assert.match(p0.tabs![0]!.label, /Mis sesiones \(2\)/);
	assert.match(p0.tabs![1]!.label, /Recuperación \(96\) ⚠ 1/);
	assert.doesNotMatch(h.draw(), /declared_only/);
	assert.match(h.draw(), /\[ Mis sesiones \(2\) \]/);

	// Tab switches to Recuperación; completed history starts folded and unfolds on Enter.
	h.conversation.press("", { name: "tab" });
	const pRec = h.getChat().picker!;
	assert.equal(pRec.activeTab, "recovery");
	assert.match(pRec.items[0]!.label, /\[interrumpida\]/);
	const toggleIdx = pRec.items.findIndex((it) => it.id === "__toggle_completed");
	assert.ok(toggleIdx > 0);
	assert.ok(!pRec.items.some((it) => it.label.includes("[completada]")));
	for (let i = 0; i < toggleIdx; i++) h.conversation.press("", { name: "down" });
	h.conversation.press("", { name: "return" });
	assert.ok(h.getChat().picker!.items.some((it) => it.label.includes("[completada]")));

	// Left returns to Mis sesiones; follow-up questions/checks stay inside active task.
	h.conversation.press("", { name: "left" });
	assert.equal(h.getChat().picker!.activeTab, "mine");
	assert.equal(classifyTaskTurn("¿Cuál era el nombre definitivo?", { hasActiveTask: true }), "continuation");
	assert.equal(classifyTaskTurn("ya está reiniciada poda", { hasActiveTask: true }), "continuation");
	assert.equal(classifyTaskTurn("En realidad era PATO VERDE", { hasActiveTask: true }), "correction");

	// Pure sidechain internal Claude transcript is excluded from cliSessions (normal sdk-cli stays visible).
	const fakeHome = join(h.sb.root, "claude-home");
	const enc = h.sb.workDir.replace(/[^a-zA-Z0-9]/g, "-");
	const projDir = join(fakeHome, ".claude", "projects", enc);
	mkdirSync(projDir, { recursive: true });
	const userUuid = "11111111-1111-4111-8111-111111111111";
	const sideUuid = "22222222-2222-4222-8222-222222222222";
	writeFileSync(join(projDir, `${userUuid}.jsonl`), JSON.stringify({ type: "user", cwd: h.sb.workDir, entrypoint: "sdk-cli", message: { role: "user", content: "Conversación real" } }) + "\n");
	writeFileSync(join(projDir, `${sideUuid}.jsonl`), JSON.stringify({ type: "user", cwd: h.sb.workDir, isSidechain: true, message: { role: "user", content: "Subagente interno" } }) + "\n");
	const listed = idupiInfoPort({ home: fakeHome }).cliSessions("claude", h.sb.workDir);
	assert.deepEqual(listed.map((s) => s.id), [userUuid]);

	// Startup notice stays quiet when only ordinary active tasks exist (no spam!).
	const hQuiet = makeConv(t);
	hQuiet.tasks.startTask({ brief: "Tarea activa normal sin fallos" });
	const initEntries = hQuiet.conversation.initialChat().entries.map((e) => e.text).join("\n");
	assert.doesNotMatch(initEntries, /tarea recuperable pendiente/i);
});

test("Phase B interactive /enrutamiento pickers + habitual suggestions (no auto-auth) & Phase C assisted quota proposal", async (t) => {
	const learning: PodaDelegationRecord[] = [
		{ v: 1, at: new Date().toISOString(), kind: "turn", parent: "p1", asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], turn: { cli: "claude", model: "opus", effort: "high", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 1000, usage: null, quota: null, build: { version: "2.6.0", screen: "t", tool: null, live: "result", manos: true, clean: true } } },
		{ v: 1, at: new Date().toISOString(), kind: "turn", parent: "p2", asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], turn: { cli: "claude", model: "opus", effort: "high", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 1000, usage: null, quota: null, build: { version: "2.6.0", screen: "t", tool: null, live: "result", manos: true, clean: true } } },
	];
	const h = makeConv(t, { learning });
	const cfgPath = orchestratorRoutingPath(h.sb.iduHome);
	assert.equal(suggestHabitualOrchestrators(learning.map((r) => ({ cli: r.turn!.cli, model: r.turn!.model, effort: r.turn!.effort })), readOrchestratorRoutingConfig(cfgPath).config)[0]!.autoAuthorized, false);

	// `/enrutamiento` opens interactive picker with detected & habitual items (none auto-authorized).
	h.sendText("/enrutamiento");
	assert.equal(h.getChat().picker?.kind, "routing");
	const addClaudeIdx = h.getChat().picker!.items.findIndex((it) => it.id.startsWith("__add:claude:"));
	assert.ok(addClaudeIdx > 0);
	for (let i = 0; i < addClaudeIdx; i++) h.conversation.press("", { name: "down" });
	h.conversation.press("", { name: "return" }); // adds detected profile -> opens routing-profile-actions
	assert.equal(h.getChat().picker?.kind, "routing-profile-actions");
	assert.equal(readOrchestratorRoutingConfig(cfgPath).config.profiles[0]!.authorized, false, "adding NEVER auto-authorizes");
	h.conversation.press("", { name: "return" }); // toggle_auth -> explicitly authorize!
	assert.equal(readOrchestratorRoutingConfig(cfgPath).config.profiles[0]!.authorized, true);

	// Mode selector marks automatic honestly as NOT executing real switches.
	h.conversation.press("", { name: "escape" }); // back to routing picker
	assert.equal(h.getChat().picker?.kind, "routing");
	h.conversation.press("", { name: "return" }); // __mode
	assert.equal(h.getChat().picker?.kind, "routing-modes");
	assert.match(h.getChat().picker!.items.find((i) => i.id === "automatic")!.detail, /NO ejecuta cambios reales/);
	h.conversation.press("", { name: "escape" }); // back to routing
	h.conversation.press("", { name: "escape" }); // close routing picker

	// Phase C: assisted quota proposal built locally without calling exhausted Gemini Helium.
	h.sendText("Tarea activa con prohibición. PROHIBIDO: no hagas commit.");
	const taskId = h.tasks.activeTask()!.id;
	h.turns[0]!.finish({ ok: false, text: "QUOTA_EXHAUSTED" });
	await h.settle();
	const packet = h.tasks.buildRecoveryPacket(taskId, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: h.sb.workDir, includeGit: false }), quotaExhausted: true })!;
	const profiles: readonly AuthorizedOrchestratorProfile[] = [
		{ id: "agy-h", config: { cli: "antigravity", profile: "principal", model: "gemini-helium-xhigh", effort: "xhigh" }, authorized: true },
		{ id: "claude-o", config: { cli: "claude", profile: "principal", model: "opus", effort: "high" }, authorized: true },
	];
	const prop = buildAssistedQuotaProposal({
		current: profiles[0]!,
		window: "5h",
		failure: { errorClass: "QUOTA_EXHAUSTED", message: "5h limit reached" },
		profiles,
		activeAgentRunIds: ["run-1", "run-2"],
		reconciledOps: [{ opId: "op-x", priorState: "unknown", resolvedState: "unknown", safety: "never", status: "needs_decision", canRetry: false, reason: "uncertain" }],
		packet,
	});
	assert.equal(prop.usedExhaustedModel, false);
	assert.equal(prop.plan.toProfile?.id, "claude-o");
	assert.match(prop.lines.join("\n"), /agotó su cuota de cinco horas/);
	assert.match(prop.lines.join("\n"), /Dos agentes|2 agentes siguen trabajando/);
	assert.match(prop.lines.join("\n"), /Una operación necesita verificación/);
	assert.deepEqual(prop.actions.map((a) => a.label), ["Continuar con claude", "Elegir otro", "Esperar", "Suspender"]);

	// Non-quota auth error does NOT propose switch.
	const authDenied = buildAssistedQuotaProposal({
		current: profiles[0]!,
		failure: { errorClass: "AUTH_EXPIRED", message: "401 unauthorized" },
		profiles,
		packet,
	});
	assert.equal(authDenied.plan.toProfile, null);
	assert.equal(authDenied.actions[0]!.enabled, false);

	// Phase C interactive picker actions: Suspend marks task suspended without changing provider.
	h.conversation.openAssistedQuotaProposal(prop);
	assert.equal(h.getChat().picker?.kind, "routing-proposal");
	h.conversation.press("", { name: "down" }); // choose_other
	h.conversation.press("", { name: "down" }); // wait
	h.conversation.press("", { name: "down" }); // suspend
	h.conversation.press("", { name: "return" });
	assert.equal(h.tasks.getTask(taskId)!.state, "suspended");
});

test("manual /terminal unified transfer: Helium -> Claude -> Codex -> Helium, PATO AZUL -> PATO VERDE, >50 msgs, deferred safe-point, cancel, review, new conv isolation, failure safety, zero duplicate rows/spend/auto-auth", async (t) => {
	const h = makeConv(t, { cli: "antigravity", model: "gemini-helium-xhigh", effort: "xhigh" });
	const cfgPath = orchestratorRoutingPath(h.sb.iduHome);

	// Start task on Helium with prohibition in msg #1 + PATO AZUL -> PATO VERDE + 50 later messages + revoked auth + uncertain op.
	h.sendText("Trabajo principal AZUL-742");
	const taskId = h.tasks.activeTask()!.id;
	const baseMs = Date.parse("2026-12-27T14:00:00.000Z");
	const ts = (s: number) => new Date(baseMs + s * 1000).toISOString();
	h.tasks.appendEvent(taskId, "live_msg", { msg: { id: "m:1", seq: 1, turnId: "1", text: "PROHIBIDO: no hagas push. Provisional: PATO AZUL.", critico: true, state: "cli_received", at: ts(1), updatedAt: ts(1) } });
	h.tasks.appendEvent(taskId, "live_msg", { msg: { id: "m:2", seq: 2, turnId: "1", text: "Corrección: definitivo PATO VERDE.", critico: false, state: "cli_received", at: ts(2), updatedAt: ts(2) } });
	h.tasks.appendEvent(taskId, "correction", { text: "Nombre definitivo: PATO VERDE (sustituye PATO AZUL)" });
	for (let i = 1; i <= 50; i++) {
		h.tasks.appendEvent(taskId, "live_msg", { msg: { id: `b:${i}`, seq: i, turnId: "2", text: `Nota ${i}`, critico: false, state: "cli_received", at: ts(10 + i), updatedAt: ts(10 + i) } });
	}
	h.tasks.appendEvent(taskId, "authorization", { authorization: { id: "a-pub", scope: "publish", grantedAt: ts(1) } });
	h.tasks.appendEvent(taskId, "authorization_revoked", { id: "a-pub" });
	h.tasks.appendEvent(taskId, "op_update", { op: { id: "op-ext", label: "external call", kind: "external", safety: "never", state: "unknown", startedAt: ts(3), updatedAt: ts(3) } });
	h.turns[0]!.finish({ text: "Hecho en Helium" });
	await h.settle();

	const spendBefore = JSON.stringify(h.tasks.getTask(taskId)!.spend);

	// `/terminal` -> choose Claude -> opens `terminal-transfer` -> cancel keeps Helium.
	h.sendText("/terminal");
	assert.equal(h.getChat().picker?.kind, "cli");
	h.conversation.press("", { name: "down" }); // claude
	h.conversation.press("", { name: "return" });
	assert.equal(h.getChat().picker?.kind, "terminal-transfer");
	h.conversation.press("", { name: "down" }); // new_conv
	h.conversation.press("", { name: "down" }); // review_ctx
	h.conversation.press("", { name: "return" });
	assert.match(h.getChat().viewer?.lines.join("\n") ?? "", /PROHIBIDO: no hagas push/);
	h.conversation.press("", { name: "escape" });
	h.sendText("/terminal");
	h.conversation.press("", { name: "down" });
	h.conversation.press("", { name: "return" });
	h.conversation.press("", { name: "down" });
	h.conversation.press("", { name: "down" });
	h.conversation.press("", { name: "down" }); // cancel
	h.conversation.press("", { name: "return" });
	assert.equal(h.getChat().orchestrator.cli, "antigravity");

	// `/terminal` -> Claude -> continue_task (manual transfer with quota available!).
	h.sendText("/terminal");
	h.conversation.press("", { name: "down" }); // claude
	h.conversation.press("", { name: "return" });
	h.conversation.press("", { name: "return" }); // continue_task
	assert.equal(h.getChat().orchestrator.cli, "claude");
	assert.equal(readOrchestratorRoutingConfig(cfgPath).config.profiles.length, 0, "manual pick must NOT auto-authorize in routing config");
	h.sendText("Continúa con esta tarea en Claude");
	const pClaude = h.turns.at(-1)!.prompt;
	assert.match(pClaude, /PROHIBIDO: no hagas push/);
	assert.match(pClaude, /PATO VERDE/);
	assert.match(pClaude, /REVOKED authorizations[\s\S]*a-pub/);
	assert.match(pClaude, /op-ext/);
	// Verify spend NOT duplicated by transfer event.
	assert.equal(JSON.stringify(h.tasks.getTask(taskId)!.spend), spendBefore);
	// Deferred safe-point: request transfer to Codex while Claude turn is still running!
	assert.equal(h.conversation.transferOrchestrator({ cli: "codex", profile: "principal", model: "gpt-6.3-astra", effort: "medium" }, "manual"), "deferred");
	assert.equal(h.getChat().orchestrator.cli, "claude", "must not run two orchestrators simultaneously");
	h.turns.at(-1)!.finish({ text: "Listo Claude" });
	await h.settle();
	assert.equal(h.getChat().orchestrator.cli, "codex", "safe-point transfer completed after turn finished");

	// Verify consecutive transfer back to Helium does NOT stack/duplicate prior recovery headers!
	h.sendText("Continúa en Codex");
	const pCodex = h.turns.at(-1)!.prompt;
	assert.equal(pCodex.split("[PODA task recovery").length - 1, 1, "single compact packet, never stacked");
	h.turns.at(-1)!.finish({ ok: false, text: "destination failed to start" });
	await h.settle();
	assert.equal(h.tasks.getTask(taskId)!.state, "interrupted", "failed destination keeps task recoverable");

	assert.equal(h.conversation.transferOrchestrator({ cli: "antigravity", profile: "principal", model: "gemini-helium-xhigh", effort: "xhigh" }, "manual"), "transferred");
	h.sendText("Retoma en Helium");
	const pHelium = h.turns.at(-1)!.prompt;
	assert.equal(pHelium.split("[PODA task recovery").length - 1, 1);
	assert.match(pHelium, /PATO VERDE/);
	h.turns.at(-1)!.finish({ text: "OK Helium" });
	await h.settle();

	// Single logical conversation across Helium -> Claude -> Codex -> Helium!
	assert.equal(h.memory.allConversations!().length, 1);
	const transfers = h.tasks.readEvents(taskId).filter((e) => e.type === "transfer");
	assert.equal(transfers.length, 3);

	// `/terminal` -> `new_conv` isolates the new conversation from AZUL-742 / PATO VERDE.
	h.sendText("/terminal");
	h.conversation.press("", { name: "down" }); // claude
	h.conversation.press("", { name: "return" });
	h.conversation.press("", { name: "down" }); // new_conv
	h.conversation.press("", { name: "return" });
	h.sendText("Tema completamente distinto: menú de ayuda");
	assert.doesNotMatch(h.turns.at(-1)!.prompt, /PATO VERDE/);
	assert.doesNotMatch(h.turns.at(-1)!.prompt, /PROHIBIDO: no hagas push/);
	h.turns.at(-1)!.finish({ text: "OK nuevo" });
	await h.settle();
});

