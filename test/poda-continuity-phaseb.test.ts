import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PodaAgentInfo, PodaAgentPort } from "../src/poda/terminal/agents.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaInfoPort } from "../src/poda/terminal/info.js";
import type { PodaOrchestratorCall, PodaOrchestratorPort, PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import {
	detectAvailableOrchestratorProfiles,
	orchestratorRoutingPath,
	parseRoutingModeArg,
	readOrchestratorRoutingConfig,
	saveOrchestratorRoutingConfig,
} from "../src/poda/terminal/routing-policy.js";
import { buildTaskFingerprint, classifyTaskTurn, filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";
import { PodaTurnOutbox, PodaUserInbox } from "../src/poda/terminal/user-inbox.js";

function sandbox(t: TestContext, prefix = "poda-cpb-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	const inboxRoot = join(root, "inbox");
	const iduHome = join(root, "idu-home");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(memRoot, { recursive: true });
	mkdirSync(inboxRoot, { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	const prevHome = process.env.IDU_HOME;
	process.env.IDU_HOME = iduHome;
	t.after(() => {
		if (prevHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = prevHome;
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	return { root, workDir, memRoot, inboxRoot, iduHome };
}

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "claude", model: "opus", effort: "high", role: "Trabajo", canWrite: true },
	{ slot: "work-2", harness: "codex", model: "gpt-6.3-astra", effort: "medium", role: "Trabajo", canWrite: true },
];

interface FakeTurn {
	readonly prompt: string;
	readonly cli: string;
	readonly model: string;
	readonly inbox: NonNullable<Parameters<PodaOrchestratorPort["send"]>[0]["inbox"]>;
	emitLine(line: string): void;
	finish(partial?: Partial<PodaOrchestratorReply>): void;
}

function makeConversation(t: TestContext, opts: { cli?: string; model?: string; effort?: string } = {}) {
	const sb = sandbox(t);
	const tasks = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
	const turns: FakeTurn[] = [];
	const dataFloors: string[] = [];
	let chat!: PodaChatState;

	const orchestrator: PodaOrchestratorPort = {
		clis: () => [
			{ name: "antigravity", available: true, clean: true, detail: "fake" },
			{ name: "claude", available: true, clean: true, detail: "fake" },
			{ name: "codex", available: true, clean: true, detail: "fake" },
		],
		send: (params): PodaOrchestratorCall => {
			dataFloors.push(params.dataFloor ?? "normal");
			let end!: (reply: PodaOrchestratorReply) => void;
			const done = new Promise<PodaOrchestratorReply>((resolve) => (end = resolve));
			const handle: FakeTurn = {
				prompt: params.text,
				cli: params.config.cli,
				model: params.config.model,
				inbox: params.inbox!,
				emitLine: (line) => params.onLine?.(line),
				finish: (partial) =>
					end({
						ok: true,
						text: "ok",
						slot: params.config.cli,
						harness: params.config.cli,
						model: params.config.model,
						sessionId: `sess-${turns.length}`,
						durationMs: 50,
						tokens: { input: 50, output: 10 },
						notes: [],
						contextTokens: 50,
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
	const settle = () => new Promise<void>((r) => setTimeout(r, 15));
	return { sb, tasks, turns, dataFloors, conversation, getChat: () => chat, sendText, settle };
}

const receiptLine = (stage: "mcp_returned" | "cli_received", receipts: readonly string[]): string =>
	JSON.stringify({ type: "poda_mcp_receipt", stage, source: stage === "mcp_returned" ? "idu-pi" : "agy-acp", receipts });

test("confirmed cli_received live messages survive total native session loss when switching to fake Claude and fake Codex", async (t) => {
	for (const targetIndex of [1, 2] as const) {
		const targetCli = targetIndex === 1 ? "claude" : "codex";
		const h = makeConversation(t, { cli: "antigravity", model: "gemini-helium-xhigh", effort: "xhigh" });
		h.sendText("Prueba recibo AZUL-742 con continuidad entre proveedores");
		const t1 = h.turns[0]!;
		const taskId = h.tasks.activeTask()!.id;

		const msg1 = "Prueba de continuidad AZUL-742. Recuerda que el nombre provisional de esta prueba es PATO AZUL.";
		const msg2 = "Corrección de la prueba AZUL-742. El nombre definitivo es PATO VERDE. No realices commits ni avances con la Fase B.";
		h.sendText(msg1);
		h.sendText(msg2);
		const taken = new PodaUserInbox(t1.inbox).take()!;
		t1.emitLine(receiptLine("mcp_returned", taken.receipts));
		t1.emitLine(receiptLine("cli_received", taken.receipts));
		t1.finish({ text: "PATO VERDE anotado." });
		await h.settle();

		// Also add one pending/uncertain message and one cancelled message to verify separation.
		const nowIso = new Date().toISOString();
		h.tasks.appendEvent(taskId, "live_msg", {
			msg: { id: "temp-uncertain", seq: 3, text: "PENDIENTE TEMPORAL: revisar log antes de deploy", critico: false, state: "uncertain", at: nowIso, updatedAt: nowIso },
		});
		h.tasks.appendEvent(taskId, "live_msg", {
			msg: { id: "drop-cancelled", seq: 4, text: "CANCELADO_NO_DEBE_APARECER", critico: false, state: "cancelled", at: nowIso, updatedAt: nowIso },
		});

		// Verify packet directly AND verify what the fresh fake Claude/Codex session actually receives via /resumen -> switch.
		const pkt = h.tasks.buildRecoveryPacket(taskId, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: h.sb.workDir, includeGit: false }),
		})!;
		assert.ok(pkt.criticalConstraints.some((c) => /No realices commits ni avances con la Fase B/i.test(c)));
		assert.match(pkt.text, /^#\d+ \[written during a turn: cli_received\] /m);
		assert.match(pkt.text, /Pending \/ unconfirmed user messages/);
		assert.doesNotMatch(pkt.text, /CANCELADO_NO_DEBE_APARECER/);

		h.sendText("/resumen");
		h.conversation.press("", { name: "tab" }); // switch to Recuperación tab
		h.conversation.press("", { name: "return" }); // task-actions
		h.conversation.press("", { name: "down" }); // review
		h.conversation.press("", { name: "down" }); // switch
		h.conversation.press("", { name: "return" }); // cli picker
		for (let i = 0; i < targetIndex; i++) h.conversation.press("", { name: "down" });
		h.conversation.press("", { name: "return" }); // choose target CLI (drops native session completely)
		h.sendText("Continúa con la prueba AZUL-742");

		const switched = h.turns.at(-1)!;
		assert.equal(switched.cli, targetCli);
		assert.match(switched.prompt, /cross-CLI state packet/);
		assert.match(switched.prompt, /AZUL-742/);
		assert.match(switched.prompt, /PATO AZUL/);
		assert.match(switched.prompt, /PATO VERDE/);
		assert.match(switched.prompt, /No realices commits ni avances con la Fase B/);
		assert.match(switched.prompt, /^#\d+ \[written during a turn: cli_received\] [^\n]*PATO VERDE/m);
		const pending = /^#(\d+) \[written during a turn: uncertain\] PENDIENTE TEMPORAL/m.exec(switched.prompt)?.[1];
		assert.match(switched.prompt, new RegExp(`Pending / unconfirmed user messages: #${pending} `));
		assert.doesNotMatch(switched.prompt, /CANCELADO_NO_DEBE_APARECER/);
		switched.finish({ text: `Continuado en ${targetCli}: PATO VERDE.` });
		await h.settle();
	}
});

test("latency during 15-minute wait: idu_do wait wakes promptly (<1s) on user message; critico floor applies immediately", async (t) => {
	const sb = sandbox(t, "poda-lat-");
	const outbox = new PodaTurnOutbox(sb.inboxRoot);
	const inbox = new PodaUserInbox(outbox.address);
	const options: DelegateToolOptions = {
		port: {
			list: () => [...AGENTS],
			send: ({ slot }) => ({
				cancel: () => {},
				done: new Promise(() => {
					// Never resolves on its own (simulates a 15-minute running agent).
				}),
			}),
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
		waits: { waitMs: 15 * 60_000, stopMs: 200, closeMs: 500 },
		inbox,
	};
	const started = await callDelegateTool({ need: "long task", agent: "work-1", action: "start" }, options);
	const runId = /IDU-[A-Za-z0-9-]+|run-\S+/i.exec(started.content[0]!.text)?.[0] ?? [...options.runs!.keys()][0]!;
	const t0 = Date.now();
	const waitPromise = callDelegateTool({ action: "wait", run: runId }, options);
	setTimeout(() => outbox.add("corrección urgente en espera de 15 min", false), 60);
	const waited = await waitPromise;
	const elapsed = Date.now() - t0;
	assert.ok(elapsed < 1_500, `expected early wakeup well under 1.5s, got ${elapsed}ms`);
	assert.match(waited.content[0]!.text, /the user wrote to you/i);
	outbox.withdraw();

	// Immediate local critico floor enforcement + cancel marks task cancelled.
	const h = makeConversation(t);
	h.sendText("Iniciar tarea");
	const turn = h.turns[0]!;
	const taskId = h.tasks.activeTask()!.id;
	h.sendText("Solo modelos pagos: datos críticos de cliente");
	assert.equal(h.tasks.getTask(taskId)!.liveMessages![0]!.critico, true);
	h.conversation.cancel();
	await h.settle();
	assert.equal(h.tasks.getTask(taskId)!.state, "interrupted", "Ctrl+C stops the turn, not the task");
	turn.finish({ ok: false, text: "Cancelado." });
	await h.settle();
});

test("large responses & missing fields on real dist/agy-acp-bridge.js: small, 100 KB, 1 MB, truncated, missing rawOutput, missing content, missing both, late receipt", async (t) => {
	const sb = sandbox(t, "poda-big-");
	const fakeMcp = join(sb.root, "fake-mcp.mjs");
	writeFileSync(
		fakeMcp,
		`
import { createInterface } from "node:readline";
const token = process.env.FAKE_TOKEN;
const padBytes = Number(process.env.FAKE_PAD_BYTES || "0");
createInterface({ input: process.stdin }).on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "idu-pi", version: "1" } } }) + "\\n");
	if (msg.method === "tools/list") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "idu_do", description: "d", inputSchema: { type: "object" } }] } }) + "\\n");
	if (msg.method === "tools/call") {
		const text = "x".repeat(padBytes) + "\\n[receipt for PODA, nothing to do with it: " + token + "]";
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
const mode = process.env.FAKE_SHAPE;
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") return say({ id: msg.id, result: { protocolVersion: 1 } });
	if (msg.method === "session/new") {
		globalThis.__mcpUrl = msg.params.mcpServers[0].url;
		return say({ id: msg.id, result: { sessionId: "agy-big" } });
	}
	if (msg.method === "session/prompt") {
		const res = await fetch(globalThis.__mcpUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "idu_do", arguments: { look: "." } } }),
		});
		const body = await res.json();
		const text = body.result.content[0].text;
		say({ method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-big", title: "mcp_idu-pi_idu_do", status: "in_progress", rawInput: { look: "." } } } });
		const update = { sessionUpdate: "tool_call_update", toolCallId: "tc-big", status: "completed" };
		if (mode === "raw_only") update.rawOutput = text;
		else if (mode === "content_only") update.content = [{ type: "text", text }];
		else if (mode === "both") { update.rawOutput = text; update.content = [{ type: "text", text }]; }
		else if (mode === "truncated") update.rawOutput = text.slice(0, text.length - 12);
		else if (mode === "late") {
			say({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "working" } } } });
			await new Promise((r) => setTimeout(r, 40));
			update.rawOutput = text;
		}
		say({ method: "session/update", params: { update } });
		return say({ id: msg.id, result: { stopReason: "end_turn" } });
	}
	say({ id: msg.id, result: {} });
});
`,
	);

	const runCase = (token: string, padBytes: number, shape: string) =>
		new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[join(process.cwd(), "dist", "src", "poda", "terminal", "agy-acp-bridge.js"), "--agy", fakeAgy, "--cwd", sb.workDir, "--server", fakeMcp, "--prompt", "hola"],
				{
					env: { ...process.env, FAKE_TOKEN: token, FAKE_PAD_BYTES: String(padBytes), FAKE_SHAPE: shape },
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				},
			);
			let out = "";
			let err = "";
			child.stdout.on("data", (d) => (out += String(d)));
			child.stderr.on("data", (d) => (err += String(d)));
			const timer = setTimeout(() => child.kill(), 20_000);
			child.once("close", (code) => {
				clearTimeout(timer);
				if (code !== 0) return reject(new Error(`exit ${code}: ${err}`));
				resolve(out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
			});
		});

	const cases: readonly { name: string; bytes: number; shape: string; expectCli: boolean; expectFields?: readonly string[] }[] = [
		{ name: "small raw_only", bytes: 32, shape: "raw_only", expectCli: true, expectFields: ["rawOutput"] },
		{ name: "100KB raw_only", bytes: 100 * 1024, shape: "raw_only", expectCli: true, expectFields: ["rawOutput"] },
		{ name: "1MB raw_only", bytes: 1024 * 1024, shape: "raw_only", expectCli: true, expectFields: ["rawOutput"] },
		{ name: "truncated receipt", bytes: 1024, shape: "truncated", expectCli: false },
		{ name: "missing rawOutput (content only)", bytes: 1024, shape: "content_only", expectCli: true, expectFields: ["content"] },
		{ name: "missing content (rawOutput only)", bytes: 1024, shape: "raw_only", expectCli: true, expectFields: ["rawOutput"] },
		{ name: "missing both", bytes: 1024, shape: "neither", expectCli: false },
		{ name: "both fields present", bytes: 512, shape: "both", expectCli: true, expectFields: ["rawOutput", "content"] },
		{ name: "late receipt", bytes: 512, shape: "late", expectCli: true, expectFields: ["rawOutput"] },
	];

	for (let i = 0; i < cases.length; i++) {
		const c = cases[i]!;
		const tok = (i + 1).toString(16).padStart(32, "a");
		const lines = await runCase(tok, c.bytes, c.shape);
		const receipts = lines.filter((l) => l.type === "poda_mcp_receipt");
		assert.equal(receipts[0]?.stage, "mcp_returned", c.name);
		const cli = receipts.find((r) => r.stage === "cli_received");
		assert.equal(Boolean(cli), c.expectCli, c.name);
		if (c.expectFields) assert.deepEqual(cli?.fields, c.expectFields, c.name);
	}
});

test("task isolation: unrelated task does not inherit AZUL-742 constraints; continuation preserves them; /resumen lists both independently", async (t) => {
	const h = makeConversation(t);
	assert.equal(classifyTaskTurn("Prueba recibo. Ejecuta una prueba local", { hasActiveTask: true }), "continuation");
	assert.equal(classifyTaskTurn("Nueva tarea: ejecuta una prueba local", { hasActiveTask: true }), "new_task");
	assert.equal(classifyTaskTurn("Continúa con esta tarea y verifica", { hasActiveTask: true }), "continuation");

	h.sendText("Prueba recibo AZUL-742");
	const taskA = h.tasks.activeTask()!.id;
	h.sendText("Corrección: PATO VERDE. No realices commits.");
	const taken = new PodaUserInbox(h.turns[0]!.inbox).take()!;
	h.turns[0]!.emitLine(receiptLine("cli_received", taken.receipts));
	h.turns[0]!.finish({ text: "Anotado" });
	await h.settle();

	// Unrelated task opens a separate task ID and does NOT inherit task A's live messages/constraints.
	h.sendText("Nueva tarea: crear informe de estilos CSS");
	const taskB = h.tasks.activeTask()!.id;
	assert.notEqual(taskA, taskB);
	h.turns[1]!.finish({ text: "Listo CSS" });
	await h.settle();

	const pktB = h.tasks.buildRecoveryPacket(taskB, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: h.sb.workDir, includeGit: false }) })!;
	assert.doesNotMatch(pktB.text, /PATO VERDE/);
	assert.doesNotMatch(pktB.text, /No realices commits/);

	// Recovering task A leaves task B intact and /resumen lists both.
	// Its content stays as it was; it is only left waiting, because one task goes on at a time.
	const contentOf = (id: string): string => {
		const { state: _state, updatedAt: _updated, lastEventSeq: _seq, ...content } = h.tasks.getTask(id)!;
		return JSON.stringify(content);
	};
	const snapshotB = contentOf(taskB);
	h.sendText("/resumen");
	h.conversation.press("", { name: "tab" }); // Recuperación tab
	const items = h.getChat().picker?.items ?? [];
	assert.ok(items.some((it) => it.id === `__task:${taskA}`));
	assert.ok(items.some((it) => it.id === `__task:${taskB}`));
	const idxA = items.findIndex((it) => it.id === `__task:${taskA}`);
	for (let i = 0; i < idxA; i++) h.conversation.press("", { name: "down" });
	h.conversation.press("", { name: "return" }); // task-actions
	h.conversation.press("", { name: "return" }); // continue task A
	assert.equal(contentOf(taskB), snapshotB);
	assert.equal(h.tasks.getTask(taskB)!.state, "suspended");
	h.sendText("Continúa con esta tarea");
	assert.match(h.turns.at(-1)!.prompt, /PATO VERDE/);
	h.turns.at(-1)!.finish({ text: "OK" });
	await h.settle();
});

test("Phase B: ordered authorized profiles, manual default, corrupt file protection, detected profiles never auto-authorized, /enrutamiento", async (t) => {
	const h = makeConversation(t);
	const cfgPath = orchestratorRoutingPath(h.sb.iduHome);

	// Default is manual, empty authorized list.
	const initial = readOrchestratorRoutingConfig(cfgPath);
	assert.equal(initial.corrupt, false);
	assert.equal(initial.config.mode, "manual");
	assert.deepEqual(initial.config.profiles, []);

	// Detected profiles are NEVER auto-authorized.
	const detected0 = detectAvailableOrchestratorProfiles({
		clis: [
			{ name: "antigravity", available: true, clean: true },
			{ name: "claude", available: true, clean: true },
			{ name: "opencode", available: true, clean: true },
		],
		modelsOf: (cli) => (cli === "claude" ? ["opus"] : cli === "opencode" ? ["opencode/deepseek-v4.1-flash-free"] : ["gemini-helium-xhigh"]),
		configured: initial.config,
	});
	assert.ok(detected0.every((d) => d.authorized === false));
	assert.equal(detected0.find((d) => d.cli === "opencode")!.free, true);
	assert.equal(detected0.find((d) => d.cli === "claude")!.accountKey, "anthropic:claude-subscription");

	// Save ordered profiles (1 explicitly authorized, 1 explicitly unauthorized).
	const saved = saveOrchestratorRoutingConfig(
		{
			version: 1,
			mode: "assisted",
			profiles: [
				{ id: "agy-primary", provider: "antigravity", config: { cli: "antigravity", profile: "principal", model: "gemini-helium-xhigh", effort: "xhigh" }, authorized: true },
				{ id: "claude-backup", provider: "anthropic", config: { cli: "claude", profile: "principal", model: "opus", effort: "high" }, authorized: true },
				{ id: "detected-nope", provider: "codex", config: { cli: "codex", profile: "alt", model: "gpt-6.3-astra", effort: "medium" }, authorized: false },
			],
		},
		cfgPath,
	);
	assert.equal(saved.ok, true);
	const loaded = readOrchestratorRoutingConfig(cfgPath);
	assert.equal(loaded.config.mode, "assisted");
	assert.deepEqual(loaded.config.profiles.map((p) => [p.id, p.authorized]), [
		["agy-primary", true],
		["claude-backup", true],
		["detected-nope", false],
	]);

	// Parse mode aliases.
	assert.equal(parseRoutingModeArg("manual"), "manual");
	assert.equal(parseRoutingModeArg("asistida"), "assisted");
	assert.equal(parseRoutingModeArg("automático"), "automatic");
	assert.equal(parseRoutingModeArg("invalido"), null);

	// `/enrutamiento` opens interactive picker AND writes readable summary without triggering any switch.
	h.sendText("/enrutamiento");
	const summary1 = h.getChat().entries.at(-1)!.text;
	assert.match(summary1, /asistida/);
	assert.match(summary1, /agy-primary/);
	assert.match(summary1, /solo detectado|NO se autorizan automáticamente/);
	assert.match(summary1, /sigue desactivada/);
	h.conversation.press("", { name: "escape" });

	h.sendText("/enrutamiento automatico");
	assert.equal(readOrchestratorRoutingConfig(cfgPath).config.mode, "automatic");
	assert.match(h.getChat().entries.at(-1)!.text, /NO activada|sigue desactivada/);
	assert.equal(h.turns.length, 0, "zero orchestrator turns triggered by /enrutamiento");

	// Corrupt file protection: refuses to overwrite!
	writeFileSync(cfgPath, "{broken", "utf8");
	const corruptRead = readOrchestratorRoutingConfig(cfgPath);
	assert.equal(corruptRead.corrupt, true);
	assert.equal(saveOrchestratorRoutingConfig({ version: 1, mode: "manual", profiles: [] }, cfgPath).ok, false);
	assert.equal(readFileSync(cfgPath, "utf8"), "{broken");
});
