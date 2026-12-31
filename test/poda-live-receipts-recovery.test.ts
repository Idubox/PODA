import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PodaAgentInfo, PodaAgentPort } from "../src/poda/terminal/agents.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import { callDelegateTool, lookAt, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaInfoPort } from "../src/poda/terminal/info.js";
import type { PodaOrchestratorCall, PodaOrchestratorPort, PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import { newPodaLayout, renderPodaTerminal, type PodaChatState, type PodaTerminalState } from "../src/poda/terminal/render.js";
import { planOrchestratorSwitch, type AuthorizedOrchestratorProfile } from "../src/poda/terminal/routing-policy.js";
import { buildTaskFingerprint, filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";
import { PodaTurnOutbox, PodaUserInbox } from "../src/poda/terminal/user-inbox.js";
import type { QuotaSnapshot } from "../src/types.js";

function sandbox(t: TestContext, prefix = "poda-lrr-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	const inboxRoot = join(root, "inbox");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(memRoot, { recursive: true });
	mkdirSync(inboxRoot, { recursive: true });
	const prevHome = process.env.IDU_HOME;
	process.env.IDU_HOME = join(root, "idu-home");
	mkdirSync(process.env.IDU_HOME, { recursive: true });
	t.after(() => {
		if (prevHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prevHome;
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	return { root, workDir, memRoot, inboxRoot };
}

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "claude", model: "opus", effort: "high", role: "Trabajo", canWrite: true },
	{ slot: "work-2", harness: "codex", model: "gpt-6.3-astra", effort: "medium", role: "Trabajo", canWrite: true },
];

interface FakeTurnHandle {
	readonly prompt: string;
	readonly cli: string;
	readonly model: string;
	readonly inbox: NonNullable<Parameters<PodaOrchestratorPort["send"]>[0]["inbox"]>;
	emitLine(line: string): void;
	activity(text: string): void;
	finish(reply?: Partial<PodaOrchestratorReply>): void;
}

function makeHarness(t: TestContext, opts: { cli?: string; model?: string; effort?: string } = {}) {
	const sb = sandbox(t);
	const tasks = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
	const turns: FakeTurnHandle[] = [];
	const notifications: string[] = [];
	let chat!: PodaChatState;

	const orchestrator: PodaOrchestratorPort = {
		clis: () => [
			{ name: "antigravity", available: true, clean: true, detail: "fake" },
			{ name: "claude", available: true, clean: true, detail: "fake" },
			{ name: "codex", available: true, clean: true, detail: "fake" },
		],
		send: (params): PodaOrchestratorCall => {
			let resolveDone!: (reply: PodaOrchestratorReply) => void;
			const done = new Promise<PodaOrchestratorReply>((resolve) => (resolveDone = resolve));
			const handle: FakeTurnHandle = {
				prompt: params.text,
				cli: params.config.cli,
				model: params.config.model,
				inbox: params.inbox!,
				emitLine: (line) => params.onLine?.(line),
				activity: (text) => params.onActivity?.({ text }),
				finish: (partial) =>
					resolveDone({
						ok: true,
						text: "ok",
						slot: params.config.cli,
						harness: params.config.cli,
						model: params.config.model,
						sessionId: `sess-${turns.length}`,
						durationMs: 100,
						tokens: { input: 100, output: 20 },
						notes: [],
						contextTokens: 100,
						contextLimit: 200_000,
						modelId: params.config.model,
						cacheTokens: 0,
						costUsd: null,
						...partial,
					}),
			};
			turns.push(handle);
			return {
				cancel: () => handle.finish({ ok: false, text: "Cancelado.", sessionId: null }),
				done,
			};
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

	const conversation = new PodaConversation(
		{
			chat: () => chat,
			setChat: (change) => {
				chat = { ...chat, ...change };
			},
			notify: (text) => notifications.push(text),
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
			isSecret: (txt) => /sk-secret-[a-z0-9]+/i.test(txt),
			guardOk: () => true,
			tasks,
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
	return { sb, tasks, turns, notifications, conversation, getChat: () => chat, sendText, draw, settle };
}

function fakeMcpReceiptLine(stage: "mcp_returned" | "cli_received", receipts: readonly string[]): string {
	return JSON.stringify({ type: "poda_mcp_receipt", stage, source: stage === "mcp_returned" ? "idu-pi" : "agy-acp", receipts });
}

test("scenarios 1-4 & 10 & 19 & 20: live message stages (mcp_returned -> cli_received), two consecutive, long msg, dedup, visual state, 0 extra LLM calls", async (t) => {
	const h = makeHarness(t);
	h.sendText("Tarea inicial para validar recibos en vivo");
	assert.equal(h.turns.length, 1);
	const turn = h.turns[0]!;
	const activeTask = h.tasks.activeTask()!;
	assert.ok(activeTask);

	const msg1 = "Pregunta sobre agente para Dracula y Borg";
	const msg2 = `AMPLIACION_LARGA:${"x".repeat(2500)}:FIN_AMPLIACION`;
	h.sendText(msg1);
	h.sendText(msg2);

	// Persisted BEFORE any orchestrator reply.
	const savedBefore = h.tasks.getTask(activeTask.id)!.liveMessages ?? [];
	assert.equal(savedBefore.length, 2);
	assert.equal(savedBefore[0]!.state, "queued");
	assert.equal(savedBefore[1]!.text, msg2);

	// Simulated `idu_do` takes both in order.
	const taken = new PodaUserInbox(turn.inbox).take()!;
	assert.deepEqual(taken.texts, [msg1, msg2]);

	// Stage 1: loopback MCP returned (NOT delivered yet!).
	turn.emitLine(fakeMcpReceiptLine("mcp_returned", taken.receipts));
	h.conversation.poll(Date.now());
	assert.deepEqual(
		h.getChat().entries.filter((e) => e.held).map((e) => e.held!.state),
		["mcp_returned", "mcp_returned"],
	);
	assert.match(h.draw(), /tomado por idu_do/);
	assert.doesNotMatch(h.draw(), /✓ entregado/);

	// Stage 2: CLI echoed receipts (confirmed BEFORE turn end) + duplicate replay.
	turn.emitLine(fakeMcpReceiptLine("cli_received", taken.receipts));
	turn.emitLine(fakeMcpReceiptLine("cli_received", taken.receipts));
	h.conversation.poll(Date.now());
	assert.deepEqual(
		h.getChat().entries.filter((e) => e.held).map((e) => e.held!.state),
		["delivered", "delivered"],
	);
	assert.match(h.draw(), /✓ entregado \(recibido por la CLI; no garantiza acción del modelo\)/);

	// Durable task state stores hashed receipt (never raw HMAC token) and deduplicates.
	const savedAfter = h.tasks.getTask(activeTask.id)!.liveMessages ?? [];
	assert.equal(savedAfter.length, 2);
	assert.equal(savedAfter[0]!.state, "cli_received");
	assert.equal(savedAfter[1]!.state, "cli_received");
	const expectedHash = createHash("sha256").update(taken.receipts[0]!).digest("hex").slice(0, 12);
	assert.equal(savedAfter[0]!.receiptHash, expectedHash);
	assert.ok(!JSON.stringify(savedAfter).includes(taken.receipts[0]!), "raw HMAC token must never be persisted");

	turn.finish({ text: "Listo" });
	await h.settle();
	assert.equal(h.turns.length, 1, "zero extra LLM calls to confirm receipts");
	assert.equal(h.getChat().entries.filter((e) => e.text.includes("Entrega sin confirmar")).length, 0);
});

test("scenarios 9, 11, 13 & 19: mcp_returned without echo stays unconfirmed, partial delivery, late receipt reconciles visual and task state without regression", async (t) => {
	const h = makeHarness(t);
	h.sendText("Revisar recibos tardíos");
	const t1 = h.turns[0]!;
	const taskId = h.tasks.activeTask()!.id;

	h.sendText("primer mensaje confirmado");
	const taken1 = new PodaUserInbox(t1.inbox).take()!;
	h.sendText("segundo mensaje sin eco en turno 1");
	const taken2 = new PodaUserInbox(t1.inbox).take()!;

	t1.emitLine(fakeMcpReceiptLine("cli_received", taken1.receipts));
	t1.emitLine(fakeMcpReceiptLine("mcp_returned", taken2.receipts));
	t1.finish({ text: "Fin turno 1" });
	await h.settle();

	const states1 = h.getChat().entries.filter((e) => e.held).map((e) => e.held!.state);
	assert.deepEqual(states1, ["delivered", "unconfirmed"]);
	assert.match(h.draw(), /entrega sin confirmar/);
	const notice = h.getChat().entries.find((e) => e.text.includes("Entrega sin confirmar"))!.text;
	assert.match(notice, /\/resumen/);

	const persisted1 = h.tasks.getTask(taskId)!.liveMessages!;
	assert.equal(persisted1.find((m) => m.text === "primer mensaje confirmado")!.state, "cli_received");
	assert.equal(persisted1.find((m) => m.text === "segundo mensaje sin eco en turno 1")!.state, "uncertain");

	// Turn 2 receives late receipt for msg2 (and tries to replay uncertain — must NOT regress confirmed).
	h.sendText("Continuar");
	const t2 = h.turns[1]!;
	t2.emitLine(fakeMcpReceiptLine("cli_received", taken2.receipts));
	t2.finish({ text: "Fin turno 2" });
	await h.settle();

	const states2 = h.getChat().entries.filter((e) => e.held).map((e) => e.held!.state);
	assert.deepEqual(states2, ["delivered", "delivered"], "late receipt updates visual state");
	const persisted2 = h.tasks.getTask(taskId)!.liveMessages!;
	assert.equal(persisted2.find((m) => m.text === "segundo mensaje sin eco en turno 1")!.state, "cli_received");
});

test("scenarios 6, 7, 8, 12, 17 & 18: live_msg and revoked auth survive MCP restart, ACP restart, corrupt checkpoint, cancellation, and show in /resumen review", async (t) => {
	const h = makeHarness(t);
	h.sendText("Tarea principal con revocación y caída");
	const t1 = h.turns[0]!;
	const taskId = h.tasks.activeTask()!.id;
	const now = new Date().toISOString();

	h.tasks.appendEvent(taskId, "authorization", { authorization: { id: "auth-push", scope: "git push", grantedAt: now } });
	h.tasks.appendEvent(taskId, "authorization_revoked", { id: "auth-push" });

	// Secret blocked message doesn't corrupt queue; normal live message is queued & taken.
	h.sendText("sk-secret-abc1234567890");
	assert.equal(h.getChat().entries.filter((e) => e.held).length, 0);

	h.sendText("PROHIBIDO: no hagas commit ni push");
	new PodaUserInbox(t1.inbox).take(); // Simulates MCP server taking then crashing/restarting before echo.
	t1.finish({ ok: false, text: "MCP/ACP bridge restarted mid-turn" });
	await h.settle();

	// Scenario 8: corrupt checkpoint.json completely -> rebuild from the event log.
	writeFileSync(join(h.tasks.dir, "checkpoint.json"), "{corrupted-json", "utf8");
	const rebuilt = h.tasks.getTask(taskId)!;
	assert.ok(rebuilt);
	assert.equal(rebuilt.authorizations.find((a) => a.id === "auth-push")!.revokedAt !== undefined, true);
	assert.ok(rebuilt.liveMessages?.some((m) => m.text === "PROHIBIDO: no hagas commit ni push" && m.state === "uncertain"));

	// Scenario 12: cancelled message state never regresses a confirmed message and is excluded from openLiveMessages.
	h.tasks.appendEvent(taskId, "live_msg", {
		msg: { id: "cancel-me", seq: 9, text: "cancelado por usuario", critico: false, state: "cancelled", at: now, updatedAt: now },
	});
	// Attempt regression on confirmed msg must be ignored.
	h.tasks.appendEvent(taskId, "live_msg", {
		msg: { id: "done-msg", seq: 10, text: "ya confirmado", critico: false, state: "cli_received", at: now, updatedAt: now },
	});
	h.tasks.appendEvent(taskId, "live_msg", {
		msg: { id: "done-msg", seq: 10, text: "ya confirmado", critico: false, state: "uncertain", at: now, updatedAt: now },
	});
	const checked = h.tasks.getTask(taskId)!;
	assert.equal(checked.liveMessages!.find((m) => m.id === "done-msg")!.state, "cli_received");

	// Scenario 18: /resumen -> Tab (Recuperación) -> select task -> "review" displays live messages clearly.
	h.sendText("/resumen");
	assert.equal(h.getChat().picker?.kind, "sessions");
	assert.equal(h.getChat().picker?.activeTab, "mine");
	h.conversation.press("", { name: "tab" });
	assert.equal(h.getChat().picker?.activeTab, "recovery");
	h.conversation.press("", { name: "return" }); // opens task-actions
	assert.equal(h.getChat().picker?.kind, "task-actions");
	h.conversation.press("", { name: "down" }); // selects "review"
	h.conversation.press("", { name: "return" });
	const viewerText = h.getChat().viewer?.lines.join("\n") ?? "";
	assert.match(viewerText, /MENSAJES EN VIVO \/ PENDIENTES/);
	assert.match(viewerText, /PROHIBIDO: no hagas commit ni push/);
	assert.match(viewerText, /uncertain/);
});

test("scenarios 14, 15 & 16: two isolated sessions, orchestrator switch carries unconfirmed critical correction to fake Claude/Codex", async (t) => {
	const hA = makeHarness(t, { cli: "antigravity", model: "gemini-helium-xhigh", effort: "xhigh" });
	const hB = makeHarness(t, { cli: "claude", model: "opus", effort: "high" });

	hA.sendText("Preparar despliegue");
	hB.sendText("Otra sesión paralela");
	hA.sendText("PROHIBIDO: no hagas commit hasta revisar pruebas");
	hB.sendText("Solo investigar documentación");

	// Take without echo -> unconfirmed on Helium when quota exhausts!
	new PodaUserInbox(hA.turns[0]!.inbox).take();
	hA.turns[0]!.finish({ ok: false, text: "QUOTA_EXHAUSTED: 5h limit reached" });
	hB.turns[0]!.finish({ text: "Investigado" });
	await hA.settle();
	await hB.settle();

	const taskA = hA.tasks.listTasks()[0]!;
	const taskB = hB.tasks.listTasks()[0]!;
	assert.ok(!JSON.stringify(taskB.liveMessages ?? []).includes("no hagas commit"), "sessions must never cross-talk");

	const packet = hA.tasks.buildRecoveryPacket(taskA.id, {
		mode: "poda",
		currentFingerprint: buildTaskFingerprint({ workingDir: hA.sb.workDir, includeGit: false }),
		quotaExhausted: true,
	})!;
	assert.ok(packet.criticalConstraints.some((c) => /no hagas commit/i.test(c)));
	assert.match(packet.text, /Pending \/ unconfirmed user messages/);
	assert.match(packet.text, /PROHIBIDO: no hagas commit hasta revisar pruebas/);

	const profiles: readonly AuthorizedOrchestratorProfile[] = [
		{ id: "agy", config: { cli: "antigravity", profile: "principal", model: "gemini-helium-xhigh", effort: "xhigh" }, authorized: true },
		{ id: "claude-opus", config: { cli: "claude", profile: "principal", model: "opus", effort: "high" }, authorized: true },
	];
	const plan = planOrchestratorSwitch({
		mode: "automatic",
		current: profiles[0]!,
		profiles,
		failure: { errorClass: "QUOTA_EXHAUSTED", message: "5h limit reached" },
		packet,
		persistBeforeSwitch: () => ({ ok: true }),
	});
	assert.equal(plan.action, "switch");
	assert.equal(plan.toProfile?.id, "claude-opus");

	// Verify what fake Claude ACTUALLY receives when user continues via /resumen -> Tab (Recuperación) -> switch -> claude.
	hA.sendText("/resumen");
	hA.conversation.press("", { name: "tab" });
	hA.conversation.press("", { name: "return" }); // task-actions
	hA.conversation.press("", { name: "down" }); // review
	hA.conversation.press("", { name: "down" }); // switch
	hA.conversation.press("", { name: "return" }); // opens cli picker
	assert.equal(hA.getChat().picker?.kind, "cli");
	hA.conversation.press("", { name: "down" }); // claude
	hA.conversation.press("", { name: "return" });
	hA.sendText("Continúa desde el estado guardado");
	const claudeTurn = hA.turns.at(-1)!;
	assert.equal(claudeTurn.cli, "claude");
	assert.match(claudeTurn.prompt, /PROHIBIDO: no hagas commit hasta revisar pruebas/);
	assert.match(claudeTurn.prompt, /do NOT auto-execute side effects/);
	claudeTurn.finish({ text: "Recibido; no haré commit." });
	await hA.settle();
});

test("scenario 5 & anti-forgery (real dist/agy-acp-bridge.js): emits mcp_returned and cli_received on tool_call_update after seenTools, never forges unknown tokens, and stays honest when rawOutput is omitted", async (t) => {
	const sb = sandbox(t, "poda-bridge-rcpt-");
	const outbox = new PodaTurnOutbox(sb.inboxRoot);
	outbox.add("mensaje via bridge real", false);
	const realReceipt = outbox.receiptOfId(`${outbox.address.dir.split(/[\\/]/).at(-1)}:1`)!;
	assert.match(realReceipt, /^[0-9a-f]{32}$/);

	const fakeMcp = join(sb.root, "fake-mcp.mjs");
	writeFileSync(
		fakeMcp,
		`
import { createInterface } from "node:readline";
const mode = process.env.FAKE_MCP_MODE || "issue";
const token = process.env.FAKE_TOKEN;
createInterface({ input: process.stdin }).on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "idu-pi", version: "1" } } }) + "\\n");
	if (msg.method === "tools/list") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "idu_do", description: "d", inputSchema: { type: "object" } }] } }) + "\\n");
	if (msg.method === "tools/call") {
		const text = mode === "issue" ? "ok\\n[receipt for PODA, nothing to do with it: " + token + "]" : "clean output without receipt";
		return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }], isError: false } }) + "\\n");
	}
});
`,
	);

	const fakeAgy = join(sb.root, "fake-agy.mjs");
	writeFileSync(
		fakeAgy,
		`
import { createInterface } from "node:readline";
const echoMode = process.env.FAKE_ECHO_MODE || "echo";
const spoofToken = process.env.FAKE_SPOOF_TOKEN || "";
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") return say({ id: msg.id, result: { protocolVersion: 1 } });
	if (msg.method === "session/new") {
		const mcp = msg.params.mcpServers[0];
		globalThis.__mcpUrl = mcp.url;
		return say({ id: msg.id, result: { sessionId: "agy-sess" } });
	}
	if (msg.method === "session/prompt") {
		const res = await fetch(globalThis.__mcpUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "idu_do", arguments: { look: "." } } }),
		});
		const body = await res.json();
		const text = body.result.content[0].text;
		say({ method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "mcp_idu-pi_idu_do", status: "in_progress", rawInput: { look: "." } } } });
		const rawOutput = echoMode === "omit" ? "" : echoMode === "spoof" ? "[receipt for PODA, nothing to do with it: " + spoofToken + "]" : text;
		say({ method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput } } });
		say({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "done" } } } });
		return say({ id: msg.id, result: { stopReason: "end_turn" } });
	}
	say({ id: msg.id, result: {} });
});
`,
	);

	const runBridge = (mcpMode: string, echoMode: string, spoofToken = "") =>
		new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[join(process.cwd(), "dist", "src", "poda", "terminal", "agy-acp-bridge.js"), "--agy", fakeAgy, "--cwd", sb.workDir, "--server", fakeMcp, "--prompt", "hola"],
				{
					env: { ...process.env, FAKE_MCP_MODE: mcpMode, FAKE_ECHO_MODE: echoMode, FAKE_TOKEN: realReceipt, FAKE_SPOOF_TOKEN: spoofToken },
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				},
			);
			let out = "";
			let err = "";
			child.stdout.on("data", (d) => (out += String(d)));
			child.stderr.on("data", (d) => (err += String(d)));
			const timer = setTimeout(() => child.kill(), 15_000);
			child.once("close", (code) => {
				clearTimeout(timer);
				if (code !== 0) return reject(new Error(`bridge exit ${code}: ${err}`));
				resolve(
					out
						.split("\n")
						.filter(Boolean)
						.map((l) => JSON.parse(l) as Record<string, unknown>),
				);
			});
		});

	// Case A: full echo -> mcp_returned followed by cli_received (after seenTools recorded tc-1).
	const full = await runBridge("issue", "echo");
	const receiptsA = full.filter((e) => e.type === "poda_mcp_receipt");
	assert.deepEqual(
		receiptsA.map((r) => [r.stage, r.receipts]),
		[
			["mcp_returned", [realReceipt]],
			["cli_received", [realReceipt]],
		],
	);

	// Case B: agy omits rawOutput -> ONLY mcp_returned emitted (never falsely claims cli_received!).
	const omitted = await runBridge("issue", "omit");
	const receiptsB = omitted.filter((e) => e.type === "poda_mcp_receipt");
	assert.deepEqual(
		receiptsB.map((r) => [r.stage, r.receipts]),
		[["mcp_returned", [realReceipt]]],
	);

	// Case C: anti-forgery -> tool output never issued receipt, fake rawOutput tries to spoof it -> ZERO cli_received!
	const forged = await runBridge("clean", "spoof", realReceipt);
	assert.equal(forged.filter((e) => e.type === "poda_mcp_receipt").length, 0);

	outbox.withdraw();
});

test("malformed poda_mcp_receipt line and wrong receipt prove nothing", (t) => {
	const sb = sandbox(t);
	const outbox = new PodaTurnOutbox(sb.inboxRoot);
	outbox.add("mensaje real", false);
	const taken = new PodaUserInbox(outbox.address).take()!;
	outbox.heard('{"type":"poda_mcp_receipt","stage":"cli_received","receipts":[');
	outbox.heard(fakeMcpReceiptLine("cli_received", ["f".repeat(32)]));
	assert.equal(outbox.collect().length, 0);
	outbox.heard(fakeMcpReceiptLine("mcp_returned", taken.receipts));
	assert.equal(outbox.collectMcpReturned().length, 1);
	assert.equal(outbox.collect().length, 0);
	// Withdraw while mcp_returned only -> moves to unconfirmed (never auto-resent).
	const returned = outbox.withdraw();
	assert.equal(returned.length, 0);
	assert.equal(outbox.unconfirmed.length, 1);
});

test("Phase A routing advisories: >20% silent, <=20% deduped alternative from other group, armario_lazy hint, and lookAt outside its default limit", async (t) => {
	const sb = sandbox(t);
	let claudePct = 60;
	const nowIso = new Date().toISOString();
	const options: DelegateToolOptions = {
		port: {
			list: () => [...AGENTS],
			offer: () => ["github-mcp"],
			skills: () => ["release-check"],
			send: () => ({ cancel: () => {}, done: Promise.reject(new Error("no real agents")) }),
		},
		workingDir: sb.workDir,
		clean: true,
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 1_000, stopMs: 200, closeMs: 500 },
		limits: {
			readQuota: async (account): Promise<QuotaSnapshot | null> => ({
				source: account,
				harness: account,
				billingModel: "subscription",
				plan: "test",
				capturedAt: nowIso,
				stale: false,
				unknownReason: null,
				meters: {
					plan: {
						id: "plan",
						label: "plan",
						windows: { "5h": { remainingPercent: account === "claude" ? claudePct : 95, resetsAt: null, resetsInSeconds: null, windowSeconds: 18_000 } },
					},
				},
			}),
		},
	};

	// >20% -> completely silent (no advisory line).
	const rHigh = await callDelegateTool({ need: "revisar arquitectura" }, options);
	assert.doesNotMatch(rHigh.content[0]!.text, /restante \(5h\)/);

	// <=20% -> 1 concise advisory recommending work-2 (different quota group), deduplicated on second call!
	claudePct = 18;
	const rLow1 = await callDelegateTool({ need: "revisar arquitectura" }, options);
	assert.match(rLow1.content[0]!.text, /work-1: 18% restante \(5h\)\. Alternativa compatible: work-2, 95%\./);
	const rLow2 = await callDelegateTool({ need: "revisar arquitectura" }, options);
	assert.doesNotMatch(rLow2.content[0]!.text, /18% restante \(5h\)/);

	// Authorized lazy armario hint when need names an unloaded server.
	const rCap = await callDelegateTool({ need: "consultar github-mcp para ver issues" }, options);
	assert.match(rCap.content[0]!.text, /github-mcp/);
	assert.match(rCap.content[0]!.text, /armario/);

	// `lookAt` is only the project: what the user asked for outside goes another way (test/poda-sources.test.ts).
	const outside = lookAt(sb.workDir, "../fuera-del-proyecto.md");
	assert.equal(outside.isError, true);
	assert.match(outside.content[0]!.text, /^\.\.\/fuera-del-proyecto\.md is not inside the project\./);
	assert.doesNotMatch(outside.content[0]!.text, /denegado/);
});
