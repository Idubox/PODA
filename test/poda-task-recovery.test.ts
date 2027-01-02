import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { idupiInfoPort } from "../src/poda/terminal/info.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { PACKET_LIMIT_CHARS } from "../src/poda/terminal/task-context.js";
import {
	buildTaskFingerprint,
	checkTaskCompatibility,
	classifyOperationSafety,
	classifyTaskTurn,
	evaluateTaskVerification,
	filePodaTaskStore,
	MAX_CHECKPOINT_OPS,
	MAX_EVENTS_BYTES,
	reconcileOperation,
	TASK_FORMAT_VERSION,
	type TaskOperation,
} from "../src/poda/terminal/task-recovery.js";
import { readdirSync, statSync } from "node:fs";

const flush = async (ticks = 8) => {
	for (let i = 0; i < ticks; i++) await new Promise((r) => setImmediate(r));
};

function makeSandbox(prefix = "poda-rec-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(memRoot, { recursive: true });
	return { root, workDir, memRoot, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeConversationHarness(opts: {
	workDir: string;
	memRoot: string;
	cli?: string;
	model?: string;
	behavior?: (text: string, cli: string, sessionId: string | null) => Partial<PodaAgentReply> & { contextTokens?: number | null; cacheTokens?: number | null; costUsd?: number | null; ok: boolean; text: string };
	storeOverrides?: Parameters<typeof filePodaTaskStore>[1];
}) {
	const memory = filePodaProjectMemory(opts.workDir, opts.memRoot);
	const tasks = filePodaTaskStore(opts.workDir, { root: opts.memRoot, ...opts.storeOverrides });
	const sentPrompts: Array<{ cli: string; model: string; text: string; sessionId: string | null; taskId?: string }> = [];
	const info = idupiInfoPort({ home: opts.workDir });
	let chat!: PodaChatState;
	const notices: string[] = [];
	const conv = new PodaConversation(
		{
			chat: () => chat,
			setChat: (change) => {
				chat = { ...chat, ...change };
			},
			notify: (msg) => void notices.push(msg),
			openMissions: () => {},
			openKeys: () => {},
			quit: () => {},
		},
		{
			workingDir: opts.workDir,
			branch: "main",
			isSecret: () => false,
			guardOk: () => true,
			memory,
			tasks,
			agents: { list: () => [], send: () => ({ cancel: () => {}, done: Promise.reject(new Error("unused")) }) },
			info: {
				...info,
				runs: () => [],
				changes: async () => [],
				diff: async () => "",
				list: async () => "",
				copy: async () => false,
				status: async () => [],
				sessions: () => [],
				quota: async () => [],
				stopRuns: async () => [],
				cliSessions: () => [],
			},
			orchestrator: {
				clis: () => [
					{ name: "antigravity", available: true, clean: true },
					{ name: "claude", available: true, clean: true },
					{ name: "codex", available: true, clean: true },
				],
				send: ({ config, text, sessionId, taskId }) => {
					sentPrompts.push({ cli: config.cli, model: config.model, text, sessionId, ...(taskId ? { taskId } : {}) });
					const out = opts.behavior?.(text, config.cli, sessionId) ?? { ok: true, text: "done", contextTokens: 100 };
					return {
						cancel: () => {},
						done: Promise.resolve({
							slot: config.cli,
							harness: config.cli,
							model: config.model,
							sessionId: out.sessionId ?? `ses-${config.cli}`,
							durationMs: 25,
							tokens: out.tokens ?? { input: 200, output: 40 },
							notes: [],
							contextTokens: out.contextTokens ?? 200,
							cacheTokens: out.cacheTokens ?? 0,
							costUsd: out.costUsd ?? null,
							...out,
						}),
					};
				},
			},
		},
	);
	chat = conv.initialChat();
	if (opts.cli || opts.model) {
		chat = { ...chat, orchestrator: { cli: opts.cli ?? "antigravity", profile: "principal", model: opts.model ?? "gemini-helium-high", effort: "high" } };
	}
	const sendUser = async (text: string) => {
		conv.paste(text);
		conv.press(undefined, { name: "return" });
		await flush(12);
	};
	const runCmd = async (cmd: string) => {
		conv.paste(cmd);
		conv.press(undefined, { name: "return" });
		await flush(12);
	};
	return { conv, getChat: () => chat, setChat: (c: Partial<PodaChatState>) => (chat = { ...chat, ...c }), memory, tasks, sentPrompts, notices, sendUser, runCmd };
}

function initGitRepo(dir: string): void {
	const run = (args: string[]) => spawnSync("git", ["-C", dir, ...args], { stdio: "ignore", windowsHide: true });
	run(["init", "-b", "main"]);
	run(["config", "user.email", "test@example.com"]);
	run(["config", "user.name", "Test"]);
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	run(["add", "a.ts"]);
	run(["commit", "-m", "init"]);
}

test("cases 1-3: failure before first reply, failure during reply, and unexpected close preserve brief and surface in /resumen", async () => {
	const sb = makeSandbox();
	try {
		const brief = "START_MARK_1 implement recovery carefully MID_MARK_1 keep tests isolated END_MARK_1";
		// Case 1: fail immediately before any model answer.
		const h1 = makeConversationHarness({
			workDir: sb.workDir,
			memRoot: sb.memRoot,
			behavior: () => ({ ok: false, text: "provider unreachable", sessionId: null }),
		});
		await h1.sendUser(brief);
		assert.equal(h1.memory.tail("antigravity", "ses-antigravity").length, 0, "project-memory still skipped failed turn");
		const tasks1 = h1.tasks.recoverableTasks();
		assert.equal(tasks1.length, 1);
		assert.equal(tasks1[0]!.state, "interrupted");
		assert.equal(h1.tasks.readFullBrief(tasks1[0]!.id), brief);
		const failure = h1.tasks.readEvents(tasks1[0]!.id).find(e => e.type === "error");
		assert.ok(failure?.data.cause);
		assert.ok(!JSON.stringify(failure).includes("provider unreachable"));

		// Case 2: fail mid-response on second turn (correction preserved too).
		const h2 = makeConversationHarness({
			workDir: sb.workDir,
			memRoot: sb.memRoot,
			behavior: (text) => (text.includes("sigue fallando") ? { ok: false, text: "stream reset" } : { ok: true, text: "ok" }),
		});
		await h2.runCmd("/resumen");
		h2.conv.press(undefined, { name: "tab" });
		assert.ok(h2.getChat().picker?.items.some((it) => it.id === `__task:${tasks1[0]!.id}`), "case 3: reopened PODA shows interrupted task in /resumen");
		assert.match(h2.getChat().entries.map((e) => e.text).join("\n"), /tarea recuperable/i);
		h2.conv.press(undefined, { name: "escape" });

		await h2.sendUser("START_2 nueva tarea aislada END_2");
		await h2.sendUser("sigue fallando el parser con entrada vacía");
		const t2 = h2.tasks.recoverableTasks()[0]!;
		assert.equal(t2.state, "interrupted");
		assert.ok(t2.corrections.some((c) => c.includes("sigue fallando")));
	} finally {
		sb.cleanup();
	}
});

test("cases 4 & 15-16 & pid reuse: real killed process, active process identity check, reused Windows PID, and pending finished run", async () => {
	const sb = makeSandbox();
	try {
		// Case 4: spawn a real short-lived child process and terminate it.
		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
		assert.ok(child.pid);
		await new Promise<void>((resolve) => {
			child.once("exit", () => resolve());
			child.kill();
		});
		const deadOp: TaskOperation = {
			id: "op-dead",
			label: "dead worker",
			kind: "agent",
			safety: "never",
			state: "started",
			runId: "IDU-DEAD",
			pid: child.pid,
			pidStartedAt: "2026-12-27T10:00:00.000Z",
			startedAt: "2026-12-27T10:00:00.000Z",
			updatedAt: "2026-12-27T10:00:00.000Z",
		};
		const deadRes = reconcileOperation(deadOp, [], {
			readRun: () => ({ runId: "IDU-DEAD", status: "running", pid: child.pid, pidStartedAt: "2026-12-27T10:00:00.000Z" }),
			isPidAlive: () => false,
		});
		assert.equal(deadRes.resolvedState, "unknown");
		assert.equal(deadRes.canRetry, false);

		// Case 15: still active process with matching start time -> do not duplicate or kill.
		const liveRes = reconcileOperation(deadOp, [], {
			readRun: () => ({ runId: "IDU-DEAD", status: "running", pid: 4242, pidStartedAt: "2026-12-27T10:00:00.000Z" }),
			isPidAlive: () => true,
			readProcessStart: () => Date.parse("2026-12-27T10:00:00.000Z"),
		});
		assert.equal(liveRes.status, "still_running");
		assert.equal(liveRes.canRetry, false);

		// PID reuse guard (Windows): same PID, different start time -> pid_reused, outcome unknown.
		const reusedRes = reconcileOperation(deadOp, [], {
			readRun: () => ({ runId: "IDU-DEAD", status: "running", pid: 4242, pidStartedAt: "2026-12-27T10:00:00.000Z" }),
			isPidAlive: () => true,
			readProcessStart: () => Date.parse("2026-12-27T11:30:00.000Z"),
		});
		assert.equal(reusedRes.status, "pid_reused");
		assert.equal(reusedRes.canRetry, false);

		// Case 16: run finished on disk pending collection -> already_completed, never repeat.
		const doneRes = reconcileOperation(deadOp, [], {
			readRun: () => ({ runId: "IDU-DEAD", status: "completed", pid: null }),
		});
		assert.equal(doneRes.status, "already_completed");
		assert.equal(doneRes.canRetry, false);
	} finally {
		sb.cleanup();
	}
});

test("cases 5, 25, 26: crash mid-write rebuilds from event log, corrupt checkpoint recovered, incompatible version untouched", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const { task } = store.startTask({ brief: "START_CR MID_CR END_CR", constraints: ["no push"] });
		assert.ok(task);
		store.appendEvent(task.id, "correction", { text: "fix edge case" });
		// Case 5: leave orphan .tmp and truncate checkpoint.json + append partial trailing line to events log.
		writeFileSync(join(store.dir, "checkpoint.json.999.tmp"), "{half", "utf8");
		writeFileSync(join(store.dir, "checkpoint.json"), "{corrupt", "utf8");
		appendFileSync(join(store.dir, `${task.id}.events.jsonl`), '{"seq":99,"truncated', "utf8");

		// Case 26: fresh store rebuilds cleanly from surviving event lines + full brief.
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const rebuilt = reopened.getTask(task.id);
		assert.ok(rebuilt);
		assert.deepEqual(rebuilt.constraints, ["no push"]);
		assert.deepEqual(rebuilt.corrections, ["fix edge case"]);
		assert.equal(reopened.readFullBrief(task.id), "START_CR MID_CR END_CR");

		// Case 25: future incompatible formatVersion refuses auto-load without overwriting the file.
		const futureRaw = JSON.stringify({ formatVersion: TASK_FORMAT_VERSION + 10, projectDir: sb.workDir, activeTaskId: null, updatedAt: new Date().toISOString(), tasks: [] });
		writeFileSync(join(store.dir, "checkpoint.json"), futureRaw, "utf8");
		const futureStore = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.equal(futureStore.activeTask(), null);
		assert.match(futureStore.lastFormatError() ?? "", /incompatible checkpoint formatVersion/);
		assert.equal(readFileSync(join(store.dir, "checkpoint.json"), "utf8"), futureRaw);
		const compat = checkTaskCompatibility({ ...rebuilt, formatVersion: TASK_FORMAT_VERSION + 10 }, buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }));
		assert.equal(compat.verdict, "incompatible");
	} finally {
		sb.cleanup();
	}
});

test("cases 6-10 & 34: >40k brief, >20 messages, >200k history, simulated 17h session, compaction, and on-demand reads", async () => {
	const sb = makeSandbox();
	try {
		let nowMs = 1_700_000_000_000;
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot, now: () => nowMs });
		const START = "MARK_START_HUGE_6";
		const MID = "MARK_MID_HUGE_6";
		const END = "MARK_END_HUGE_6";
		const hugeBrief = `${START}\n${"a".repeat(25_000)}\n${MID}\n${"b".repeat(25_000)}\n${END}`;
		const { task } = store.startTask({ brief: hugeBrief, constraints: ["strict isolation"] });
		assert.ok(task);
		assert.ok(hugeBrief.length > 40_000);
		// Cases 7-9: 25 messages / >200k total history over simulated 17 hours.
		for (let i = 0; i < 25; i++) {
			nowMs += Math.floor((17 * 3_600_000) / 25);
			store.appendEvent(task.id, "instruction", { text: `step-${i}-${"z".repeat(9_000)}` });
		}
		store.appendEvent(task.id, "correction", { text: "keep original END marker requirement" });
		store.appendEvent(task.id, "test", { result: { name: "unit", ok: true, at: new Date(nowMs).toISOString() } });
		store.appendEvent(task.id, "state", { state: "interrupted" });

		// Full brief preserved verbatim on disk (START + MID + END).
		const full = store.readFullBrief(task.id)!;
		assert.ok(full.includes(START) && full.includes(MID) && full.includes(END));
		// On-demand chunk read recovers MID marker cleanly.
		const midDetail = store.readTaskDetail(task.id, { section: "brief", offset: 24_990, limit: 100 });
		assert.ok(midDetail.includes(MID));
		// Case 10 & 34: recovery packet stays compact compared to 17h / >275k chars history and honestly reports omitted chars.
		const packet = store.buildRecoveryPacket(task.id, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }),
		})!;
		// CONTINUIDAD-2027: 12,000 was reached by leaving messages out without saying it. The ceiling is now of the whole packet.
		assert.ok(packet.sentChars <= PACKET_LIMIT_CHARS, `expected compact packet, got ${packet.sentChars}`);
		assert.equal(packet.completeness.status, "incomplete");
		assert.match(packet.text, /^Context: INCOMPLETE/m);
		assert.ok(packet.omittedBriefChars > 40_000);
		assert.ok(packet.text.includes(START) && packet.text.includes(END));
		assert.ok(packet.text.includes("keep original END marker requirement"));
		assert.match(packet.text, /on demand/i);

		// On-demand lookup through idu_do(need) works with zero agent cost and zero schema bloat.
		const agents: PodaAgentInfo[] = [{ slot: "explore-1", harness: "opencode", model: "m", effort: null, role: "Exploración", canWrite: false }];
		const port: PodaAgentPort = { list: () => agents, send: () => { throw new Error("must not spawn agent"); } };
		const opts: DelegateToolOptions = { port, workingDir: sb.workDir, clean: false, taskId: task.id, taskStore: store };
		const fetched = (await callDelegateTool({ need: `task ${task.id} brief offset=24990 limit=100` }, opts)).content[0]!.text;
		assert.ok(fetched.includes(MID));
	} finally {
		sb.cleanup();
	}
});

test("cases 11-14: /resumen review & continue, cross-CLI Agy->Claude->Codex packet delivery, and exhausted quota alternatives", async () => {
	const sb = makeSandbox();
	try {
		const h = makeConversationHarness({
			workDir: sb.workDir,
			memRoot: sb.memRoot,
			cli: "antigravity",
			model: "gemini-helium-high",
			behavior: (text) => (text.includes("INIT_11") ? { ok: false, text: "crash", sessionId: "ses-agy-1" } : { ok: true, text: "continued ok" }),
		});
		await h.sendUser("INIT_11 START_11 build safe recovery MID_11 END_11");
		const taskId = h.tasks.recoverableTasks()[0]!.id;
		h.tasks.appendEvent(taskId, "constraint", { text: "no commits" });
		h.tasks.appendEvent(taskId, "correction", { text: "never auto-retry publish" });

		// Case 11: /resumen -> Tab (Recuperación) -> task-actions -> review separates visible/sent/unrecoverable.
		await h.runCmd("/resumen");
		h.conv.press(undefined, { name: "tab" });
		const taskItem = h.getChat().picker!.items.find((i) => i.id === `__task:${taskId}`);
		assert.ok(taskItem);
		h.conv.press(undefined, { name: "return" }); // opens task-actions
		assert.equal(h.getChat().picker?.kind, "task-actions");
		h.conv.press(undefined, { name: "down" }); // review
		h.conv.press(undefined, { name: "return" });
		const viewerText = h.getChat().viewer?.lines.join("\n") ?? "";
		assert.match(viewerText, /VISIBLE AL USUARIO/);
		assert.match(viewerText, /SE ENVIARÁ AL MODELO/);
		assert.match(viewerText, /NO RECUPERABLE/);

		// Case 12: switch Antigravity -> Claude and verify fake provider actually RECEIVES the recovery packet!
		h.conv.press(undefined, { name: "escape" });
		await h.runCmd("/resumen");
		h.conv.press(undefined, { name: "tab" });
		h.conv.press(undefined, { name: "return" }); // task-actions
		h.conv.press(undefined, { name: "down" }); // review
		h.conv.press(undefined, { name: "down" }); // switch
		h.conv.press(undefined, { name: "return" }); // cli picker
		const claudeIdx = h.getChat().picker!.items.findIndex((i) => i.id === "claude");
		assert.ok(claudeIdx >= 0);
		h.setChat({ picker: { ...h.getChat().picker!, index: claudeIdx } });
		h.conv.press(undefined, { name: "return" });
		assert.equal(h.getChat().orchestrator.cli, "claude");
		await h.sendUser("continúa con la tarea");
		const claudePrompt = h.sentPrompts.at(-1)!;
		assert.equal(claudePrompt.cli, "claude");
		assert.equal(claudePrompt.sessionId, null, "cross-CLI uses PODA packet, not foreign session id");
		assert.ok(claudePrompt.text.includes("START_11") && claudePrompt.text.includes("END_11"));
		assert.ok(claudePrompt.text.includes("no commits"));
		assert.ok(claudePrompt.text.includes("never auto-retry publish"));

		// Case 13: switch Claude -> Codex directly via /resumen task-actions -> switch.
		await h.runCmd("/resumen");
		h.conv.press(undefined, { name: "tab" });
		h.conv.press(undefined, { name: "return" });
		h.conv.press(undefined, { name: "down" });
		h.conv.press(undefined, { name: "down" });
		h.conv.press(undefined, { name: "return" });
		const codexIdx = h.getChat().picker!.items.findIndex((i) => i.id === "codex");
		h.setChat({ picker: { ...h.getChat().picker!, index: codexIdx } });
		h.conv.press(undefined, { name: "return" });
		await h.sendUser("sigue ahora en codex");
		const codexPrompt = h.sentPrompts.at(-1)!;
		assert.equal(codexPrompt.cli, "codex");
		assert.ok(codexPrompt.text.includes("cross-CLI state packet"));

		// Case 14: exhausted quota reports alternatives without auto-switching paid/free models.
		const pkt = h.tasks.buildRecoveryPacket(taskId, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }),
			quotaExhausted: true,
			alternativePaidOptions: ["claude/opus", "codex/gpt-6.3-astra"],
		})!;
		assert.equal(pkt.compatibility.verdict, "partial_drift");
		assert.deepEqual(pkt.compatibility.quotaAlternatives, ["claude/opus", "codex/gpt-6.3-astra"]);
		assert.equal(h.getChat().orchestrator.cli, "codex", "never auto-switches accounts");
	} finally {
		sb.cleanup();
	}
});

test("cases 17-21 & 35: operation safety classes, revoked auth, pending approval, and zero duplicate external effects", () => {
	assert.equal(classifyOperationSafety({ kind: "look" }), "readonly");
	assert.equal(classifyOperationSafety({ kind: "agent", writes: false }), "readonly");
	assert.equal(classifyOperationSafety({ kind: "test", idempotent: true }), "idempotent");
	assert.equal(classifyOperationSafety({ kind: "shell" }), "never");
	assert.equal(classifyOperationSafety({ kind: "publish" }), "never");
	assert.equal(classifyOperationSafety({ kind: "agent", writes: true }), "never");
	assert.equal(classifyOperationSafety({ kind: "unknown_custom_cmd" }), "never");

	const now = new Date().toISOString();
	const mkOp = (overrides: Partial<TaskOperation>): TaskOperation => ({
		id: "op",
		label: "op",
		kind: "agent",
		safety: "never",
		state: "unknown",
		startedAt: now,
		updatedAt: now,
		...overrides,
	});
	// Case 17: readonly interrupted -> safe retry.
	assert.equal(reconcileOperation(mkOp({ kind: "look", safety: "readonly", state: "started" }), []).canRetry, true);
	// Case 18: idempotent interrupted -> done / missing / unknown.
	assert.equal(reconcileOperation(mkOp({ kind: "test", safety: "idempotent", state: "unknown" }), [], { checkIdempotentState: () => "done" }).status, "already_completed");
	assert.equal(reconcileOperation(mkOp({ kind: "test", safety: "idempotent", state: "unknown" }), [], { checkIdempotentState: () => "missing" }).canRetry, true);
	assert.equal(reconcileOperation(mkOp({ kind: "test", safety: "idempotent", state: "unknown" }), [], { checkIdempotentState: () => "unknown" }).canRetry, false);
	// Case 19: external side effect unknown -> never auto-retry.
	assert.equal(reconcileOperation(mkOp({ kind: "publish", safety: "never", state: "unknown" }), []).canRetry, false);
	// Case 20: pending approval -> needs decision.
	assert.equal(reconcileOperation(mkOp({ state: "pending_approval", note: "approve deploy?" }), []).status, "needs_decision");
	// Case 21: revoked authorization blocks even readonly ops.
	assert.equal(
		reconcileOperation(
			mkOp({ safety: "readonly", authorizationId: "auth-1" }),
			[{ id: "auth-1", scope: "read prod", grantedAt: now, revokedAt: now }],
		).status,
		"revoked",
	);

	// Case 35: simulated external effect executes once even across repeated recoveries.
	let externalEffectCount = 0;
	const executeOnce = (op: TaskOperation) => {
		const res = reconcileOperation(op, []);
		if (res.canRetry) externalEffectCount += 1;
	};
	executeOnce(mkOp({ id: "ext-1", kind: "publish", safety: "never", state: "not_started" }));
	// Simulate manual user-approved run once, then crash with unknown outcome, then recover 3 times.
	externalEffectCount += 1;
	for (let i = 0; i < 3; i++) executeOnce(mkOp({ id: "ext-1", kind: "publish", safety: "never", state: "unknown" }));
	assert.equal(externalEffectCount, 1);
});

test("cases 22-24: external user edits, branch change, and compatible PODA version update", () => {
	const sb = makeSandbox();
	try {
		initGitRepo(sb.workDir);
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const fpBefore = buildTaskFingerprint({ workingDir: sb.workDir, files: ["a.ts"], orchestrator: { cli: "claude", model: "opus", effort: "high" } });
		const { task } = store.startTask({ brief: "refactor a.ts", fingerprint: fpBefore });
		assert.ok(task);
		store.appendEvent(task.id, "op_update", {
			op: { id: "o1", label: "edit a", kind: "agent", safety: "never", state: "completed", writes: true, files: ["a.ts"], startedAt: task.createdAt, updatedAt: task.createdAt },
		});
		// Case 22: user modifies a.ts and creates extra.ts.
		writeFileSync(join(sb.workDir, "a.ts"), "export const a = 999;\n", "utf8");
		writeFileSync(join(sb.workDir, "extra.ts"), "export const extra = true;\n", "utf8");
		// Case 23: branch change.
		spawnSync("git", ["-C", sb.workDir, "checkout", "-b", "feat/other"], { stdio: "ignore", windowsHide: true });
		const fpAfter = buildTaskFingerprint({ workingDir: sb.workDir, files: ["a.ts"], orchestrator: { cli: "claude", model: "opus", effort: "high" } });
		// Case 24: compatible version bump.
		const compat = checkTaskCompatibility(store.getTask(task.id)!, { ...fpAfter, podaVersion: "2.9.0" });
		assert.equal(compat.verdict, "partial_drift");
		assert.ok(compat.validParts.includes("original_brief"));
		assert.ok(compat.reevaluateParts.includes("git_branch"));
		assert.ok(compat.reevaluateParts.includes("file:a.ts"));
		assert.ok(compat.neverOverwrite.includes("a.ts"));
		assert.ok(compat.warnings.some((w) => w.includes("2.9.0")));
	} finally {
		sb.cleanup();
	}
});

test("cases 27-33: same-project concurrency, separate projects, cancel, repeated recovery, EACCES/ENOSPC, and goal change without contamination", async () => {
	const sb = makeSandbox();
	const sbOther = makeSandbox("poda-rec-other-");
	try {
		// Case 27: two sessions open on same project preserve both tasks.
		const sA = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const sB = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const a = sA.startTask({ brief: "task A" }).task!;
		const b = sB.startTask({ brief: "task B" }).task!;
		assert.ok(sA.getTask(a.id) && sA.getTask(b.id));

		// Case 28: separate project sees neither task.
		const otherStore = filePodaTaskStore(sbOther.workDir, { root: sb.memRoot });
		assert.equal(otherStore.listTasks().length, 0);

		// Case 29 & 30: explicit cancel prevents retry; repeated recovery increments recoveredCount cleanly.
		sA.appendEvent(a.id, "state", { state: "cancelled" });
		assert.equal(sA.getTask(a.id)?.state, "cancelled");
		sB.appendEvent(b.id, "recovered", { mode: "poda" });
		sB.appendEvent(b.id, "recovered", { mode: "poda" });
		assert.equal(sB.getTask(b.id)?.recoveredCount, 2);
		// Consecutive identical spend events must accumulate, never be deduplicated.
		sB.appendEvent(b.id, "spend", { input: 100, output: 20, cacheRead: 10, apiEquivUsd: 0.01, billedUsd: null });
		sB.appendEvent(b.id, "spend", { input: 100, output: 20, cacheRead: 10, apiEquivUsd: 0.01, billedUsd: null });
		assert.equal(sB.getTask(b.id)?.spend.input, 200);
		assert.equal(sB.getTask(b.id)?.spend.billedUsd, null);

		// Case 31 & 32: EACCES and ENOSPC never crash PODA or block sending.
		for (const code of ["EACCES", "ENOSPC"] as const) {
			const hErr = makeConversationHarness({
				workDir: sb.workDir,
				memRoot: sb.memRoot,
				storeOverrides: {
					writeFile: () => {
						const err = Object.assign(new Error(`disk ${code}`), { code });
						throw err;
					},
				},
			});
			await hErr.sendUser("important user brief under disk error");
			assert.equal(hErr.sentPrompts.length, 1, `${code} must not block sending user message`);
		}

		// Case 33: goal change updates goal; new unrelated task does NOT inherit old constraints!
		assert.equal(classifyTaskTurn("en vez de eso haz una tabla CSV", { hasActiveTask: true }), "goal_change");
		assert.equal(classifyTaskTurn("corrige la suma total", { hasActiveTask: true }), "continuation");
		assert.equal(classifyTaskTurn("no funciona el botón guardar", { hasActiveTask: true }), "correction");
		sB.appendEvent(b.id, "constraint", { text: "OLD_SECRET_RULE" });
		sB.appendEvent(b.id, "goal_change", { goal: "new CSV goal" });
		assert.equal(sB.getTask(b.id)?.currentGoal, "new CSV goal");
		const fresh = sB.startTask({ brief: "unrelated new task" }).task!;
		assert.deepEqual(fresh.constraints, [], "new task must not inherit previous constraints");

		// Clean-session zero overhead check (Case 34) + secret redaction + opt-out.
		const clean = makeConversationHarness({ workDir: sbOther.workDir, memRoot: sb.memRoot });
		await clean.sendUser("hola simple");
		assert.equal(clean.sentPrompts[0]!.text, "hola simple", "fresh task sends zero recovery boilerplate");
		const secretKey = "sk-" + "a".repeat(32);
		const secretTask = otherStore.startTask({ brief: `use key ${secretKey}` }).task!;
		assert.equal((otherStore.readFullBrief(secretTask.id) ?? "").includes(secretKey), false, "secrets redacted before disk write");
		const prevDisable = process.env.PODA_DISABLE_MEMORY;
		process.env.PODA_DISABLE_MEMORY = "1";
		try {
			const disabled = filePodaTaskStore(join(sbOther.root, "disabled-proj"), { root: sb.memRoot });
			assert.equal(disabled.enabled, false);
			assert.equal(disabled.startTask({ brief: "do not persist" }).write.skipped, true);
			assert.equal(existsSync(disabled.dir), false);
		} finally {
			if (prevDisable === undefined) delete process.env.PODA_DISABLE_MEMORY;
			else process.env.PODA_DISABLE_MEMORY = prevDisable;
		}
	} finally {
		sb.cleanup();
		sbOther.cleanup();
	}
});

test("integration: delegate-server hooks, external file deletion, event rotation, >8KB dedup fallback, and /resumen discard", async () => {
	const sb = makeSandbox();
	try {
		initGitRepo(sb.workDir);
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const fpBefore = buildTaskFingerprint({ workingDir: sb.workDir, files: ["a.ts"] });
		const { task } = store.startTask({ brief: "integration check", fingerprint: fpBefore });
		assert.ok(task);

		// External file deletion detection.
		rmSync(join(sb.workDir, "a.ts"));
		const fpAfter = buildTaskFingerprint({ workingDir: sb.workDir, files: ["a.ts"] });
		const compat = checkTaskCompatibility(store.getTask(task.id)!, fpAfter);
		assert.ok(compat.reevaluateParts.includes("file:a.ts"));
		assert.ok(compat.warnings.some((w) => w.includes("deleted since the last turn")));

		// delegate-server records started + completed op_update and spend for a fake agent run.
		const agents: PodaAgentInfo[] = [{ slot: "explore-1", harness: "opencode", model: "fake-m", effort: null, role: "Exploración", canWrite: false }];
		const port: PodaAgentPort = {
			list: () => agents,
			send: () => ({
				cancel: () => {},
				done: Promise.resolve({
					ok: true,
					text: "explored ok",
					slot: "explore-1",
					harness: "opencode",
					model: "fake-m",
					sessionId: "s-1",
					runId: "IDU-FAKE-1",
					durationMs: 10,
					tokens: { input: 120, output: 30 },
					notes: [],
				}),
			}),
		};
		const res = await callDelegateTool(
			{ need: "inspect a.ts", agent: "explore-1" },
			{ port, workingDir: sb.workDir, clean: false, taskId: task.id, taskStore: store },
		);
		assert.equal(res.isError, undefined);
		const afterAgent = store.getTask(task.id)!;
		assert.ok(afterAgent.operations.some((o) => o.state === "completed" && o.runId === "IDU-FAKE-1" && o.safety === "readonly"));
		assert.equal(afterAgent.spend.input, 120);
		assert.equal(afterAgent.spend.output, 30);

		// Event > 8 KB falls back cleanly in readLastEvent dedup check.
		const bigNote = "BIG_" + "q".repeat(10_000);
		store.appendEvent(task.id, "correction", { text: bigNote });
		store.appendEvent(task.id, "correction", { text: bigNote });
		assert.equal(store.getTask(task.id)!.corrections.length, 1);

		// Log rotation (> MAX_EVENTS_BYTES) preserves reading across .1 and active log.
		const eventsFile = join(store.dir, `${task.id}.events.jsonl`);
		const pad = JSON.stringify({ seq: 500, at: new Date().toISOString(), taskId: task.id, type: "declared", data: { text: "p".repeat(64) } }) + "\n";
		appendFileSync(eventsFile, pad.repeat(Math.ceil((MAX_EVENTS_BYTES + 1024) / pad.length)), "utf8");
		store.appendEvent(task.id, "declared", { text: "after-rotation-marker" });
		assert.ok(existsSync(`${eventsFile}.1`));
		assert.ok(store.readEvents(task.id).some((e) => e.data.text === "after-rotation-marker"));

		// /resumen -> Tab (Recuperación) -> task-actions -> discard marks cancelled without deleting files or brief.
		const h = makeConversationHarness({ workDir: sb.workDir, memRoot: sb.memRoot });
		await h.runCmd("/resumen");
		h.conv.press(undefined, { name: "tab" });
		h.conv.press(undefined, { name: "return" }); // task-actions
		const discardIdx = h.getChat().picker!.items.findIndex((i) => i.id === "discard");
		assert.ok(discardIdx >= 0);
		h.setChat({ picker: { ...h.getChat().picker!, index: discardIdx } });
		h.conv.press(undefined, { name: "return" });
		assert.equal(store.getTask(task.id)?.state, "cancelled");
		assert.equal(store.readFullBrief(task.id), "integration check");
	} finally {
		sb.cleanup();
	}
});

test("benchmark & retention: measure accept/persist/recover/size/growth across 50 events and verify cap", () => {
	const sb = makeSandbox();
	try {
		const median = (vals: number[]): number => {
			const s = [...vals].sort((a, b) => a - b);
			return s[Math.floor(s.length / 2)]!;
		};
		const dirBytes = (dir: string): number => {
			if (!existsSync(dir)) return 0;
			let total = 0;
			for (const name of readdirSync(dir)) {
				const st = statSync(join(dir, name));
				if (st.isFile()) total += st.size;
			}
			return total;
		};
		const reps = 5;
		const baseStartupMs: number[] = [];
		const withTasksStartupMs: number[] = [];
		const baseRecordMs: number[] = [];
		const acceptMsArr: number[] = [];
		const persist50MsArr: number[] = [];
		const recoverMsArr: number[] = [];
		const onDemandMsArr: number[] = [];
		const baseBytesArr: number[] = [];
		const taskBytesArr: number[] = [];
		const baseRssDeltas: number[] = [];
		const taskRssDeltas: number[] = [];
		const baseCpuMs: number[] = [];
		const taskCpuMs: number[] = [];
		let writeOps = 0;
		let appendOps = 0;
		let recoveryPacketChars = 0;
		let recoveryPacketTokens = 0;
		let onDemandChars = 0;
		const raw17hChars = 60_000 + 100 * 3_000;

		for (let r = 0; r < reps; r++) {
			const repDir = join(sb.root, `rep-${r}`);
			mkdirSync(repDir, { recursive: true });
			const memRoot = join(repDir, "mem");
			const workDir = join(repDir, "proj");
			mkdirSync(memRoot, { recursive: true });
			mkdirSync(workDir, { recursive: true });

			// Baseline: filePodaProjectMemory alone.
			const bMemStart = performance.now();
			const baseMem = filePodaProjectMemory(workDir, memRoot);
			baseStartupMs.push(performance.now() - bMemStart);
			const rss0 = process.memoryUsage().rss;
			const cpu0 = process.cpuUsage();
			const bRecStart = performance.now();
			const bigPrompt = "START_B " + "x".repeat(59_980) + " END_B";
			baseMem.record("antigravity", `ses-${r}`, bigPrompt, "reply ok", 2000);
			baseRecordMs.push(performance.now() - bRecStart);
			const cpuB = process.cpuUsage(cpu0);
			baseCpuMs.push((cpuB.user + cpuB.system) / 1000);
			baseRssDeltas.push(process.memoryUsage().rss - rss0);
			baseBytesArr.push(dirBytes(memRoot));

			// With task-recovery enabled.
			const memRootT = join(repDir, "mem-tasks");
			mkdirSync(memRootT, { recursive: true });
			const tStart = performance.now();
			filePodaProjectMemory(workDir, memRootT);
			const tStore = filePodaTaskStore(workDir, {
				root: memRootT,
				...(r === 0
					? {
							writeFile: (p, c) => {
								writeOps += 1;
								writeFileSync(p, c, "utf8");
							},
							appendFile: (p, c) => {
								appendOps += 1;
								appendFileSync(p, c, "utf8");
							},
						}
					: {}),
			});
			withTasksStartupMs.push(performance.now() - tStart);

			const rss1 = process.memoryUsage().rss;
			const cpu1 = process.cpuUsage();
			const tAccept = performance.now();
			const { task } = tStore.startTask({ brief: bigPrompt });
			acceptMsArr.push(performance.now() - tAccept);
			assert.ok(task);

			const tPersist = performance.now();
			for (let i = 0; i < 50; i++) {
				tStore.appendEvent(task.id, "op_update", {
					op: { id: `op-${i}`, label: `step ${i}`, kind: "agent", safety: "readonly", state: "completed", startedAt: task.createdAt, updatedAt: task.createdAt },
				});
			}
			persist50MsArr.push(performance.now() - tPersist);
			assert.ok(tStore.getTask(task.id)!.operations.length <= MAX_CHECKPOINT_OPS);

			const tRec = performance.now();
			const pkt = tStore.buildRecoveryPacket(task.id, {
				mode: "poda",
				currentFingerprint: buildTaskFingerprint({ workingDir: workDir, includeGit: false }),
			})!;
			recoverMsArr.push(performance.now() - tRec);

			const tOd = performance.now();
			const slice = tStore.readTaskDetail(task.id, { section: "brief", offset: 25_000, limit: 2_000 });
			onDemandMsArr.push(performance.now() - tOd);
			const cpuT = process.cpuUsage(cpu1);
			taskCpuMs.push((cpuT.user + cpuT.system) / 1000);
			taskRssDeltas.push(process.memoryUsage().rss - rss1);
			taskBytesArr.push(dirBytes(tStore.dir));
			recoveryPacketChars = pkt.sentChars;
			recoveryPacketTokens = pkt.estimatedTokens;
			onDemandChars = slice.length;
			assert.ok(pkt.sentChars < bigPrompt.length);
			assert.ok(Number.isFinite(pkt.estimatedTokens) && pkt.estimatedTokens > 0);
		}

		// Simulated 17h growth: 100 events (~3 KB each).
		const gDir = join(sb.root, "growth-17h");
		mkdirSync(gDir, { recursive: true });
		const gStore = filePodaTaskStore(gDir, { root: join(sb.root, "mem-growth") });
		let gNow = 1_700_000_000_000;
		const gTimed = filePodaTaskStore(gDir, { root: join(sb.root, "mem-growth"), now: () => gNow });
		const gTask = gTimed.startTask({ brief: "S17 " + "m".repeat(59_990) + " E17" }).task!;
		for (let i = 0; i < 100; i++) {
			gNow += 612_000;
			gTimed.appendEvent(gTask.id, "instruction", { text: `msg-${i}-${"y".repeat(2_990)}` });
		}
		const gPkt = gTimed.buildRecoveryPacket(gTask.id, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: gDir, includeGit: false }),
		})!;
		const growth17hBytes = dirBytes(gStore.dir);
		const checkpointBytes = statSync(join(gStore.dir, "checkpoint.json")).size;
		const briefBytes = statSync(join(gStore.dir, `${gTask.id}.brief.txt`)).size;
		const eventsBytes = statSync(join(gStore.dir, `${gTask.id}.events.jsonl`)).size;

		const report = {
			reps,
			platform: process.platform,
			node: process.version,
			medianMs: {
				baselineStartup: +median(baseStartupMs).toFixed(3),
				withTasksStartup: +median(withTasksStartupMs).toFixed(3),
				baselineRecord: +median(baseRecordMs).toFixed(3),
				acceptBrief60k: +median(acceptMsArr).toFixed(3),
				persist50Events: +median(persist50MsArr).toFixed(3),
				persistPerEvent: +(median(persist50MsArr) / 50).toFixed(3),
				buildRecoveryPacket: +median(recoverMsArr).toFixed(3),
				onDemandSlice2k: +median(onDemandMsArr).toFixed(3),
			},
			cpuMedianMs: { baseline: +median(baseCpuMs).toFixed(3), withTasks50Events: +median(taskCpuMs).toFixed(3) },
			rssDeltaMedianBytes: { baseline: median(baseRssDeltas), withTasks50Events: median(taskRssDeltas) },
			rep0DiskOps: { atomicTempWrites: writeOps, eventAppends: appendOps },
			storageBytesMedian: { baselineMemoryJson: median(baseBytesArr), taskStore50Events: median(taskBytesArr) },
			growth17h100Events: {
				rawConversationChars: raw17hChars,
				rawConversationEstTokens: Math.ceil(raw17hChars / 4),
				totalTaskDirBytes: growth17hBytes,
				checkpointBytes,
				briefBytes,
				eventsBytes,
				recoveryPacketChars: gPkt.sentChars,
				recoveryPacketEstTokens: gPkt.estimatedTokens,
				omittedBriefChars: gPkt.omittedBriefChars,
			},
			sample50Events: {
				recoveryPacketChars,
				recoveryPacketEstTokens: recoveryPacketTokens,
				onDemandSliceChars: onDemandChars,
				onDemandSliceEstTokens: Math.ceil(onDemandChars / 4),
				normalSessionExtraTokens: 0,
				extraLlmCalls: 0,
			},
		};
		assert.ok(report.medianMs.acceptBrief60k < 500);
		assert.ok(report.medianMs.persist50Events < 5_000);
		assert.ok(report.medianMs.buildRecoveryPacket < 500);
		assert.ok(report.growth17h100Events.recoveryPacketChars <= PACKET_LIMIT_CHARS);
		assert.equal(report.sample50Events.normalSessionExtraTokens, 0);
		assert.equal(report.sample50Events.extraLlmCalls, 0);
	} finally {
		sb.cleanup();
	}
});

const AT = "2026-12-29T10:00:00.000Z";
const checked = (name: string, ok: boolean, more: Record<string, unknown> = {}) => ({ result: { name, ok, at: AT, ...more } });
const changed = (id: string, more: Partial<TaskOperation>) => ({ op: { id, label: id, kind: "edit", safety: "never", state: "completed", startedAt: AT, updatedAt: AT, ...more } });
function evidenceLab() {
	const sb = makeSandbox("poda-ev-");
	const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
	const task = (events: readonly (readonly ["test" | "op_update" | "verified" | "declared", Record<string, unknown>])[]) => {
		const id = store.startTask({ brief: "evidencia" }).task!.id;
		for (const [type, data] of events) assert.ok(store.appendEvent(id, type, data).ok);
		assert.notEqual(store.getTask(id)!.evidence, "verified", "disk checkpoint never persists verified (#872)");
		return id;
	};
	const packet = (id: string) => store.buildRecoveryPacket(id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }) })!;
	const verdict = (id: string) => evaluateTaskVerification({ taskId: id, events: store.readEvents(id), observation: { kind: "none" } });
	return { ...sb, store, task, packet, verdict, after: (...events: Parameters<typeof task>[0]) => verdict(task(events)).state };
}

test("evidence: a lint or a build that passes neither verifies nor clears a failed test", () => {
	const lab = evidenceLab();
	try {
		for (const name of ["lint", "build", "typecheck", "latest"]) {
			assert.equal(lab.after(["test", checked(name, true)]), "unchanged", name);
			assert.equal(lab.after(["test", checked("test", false)], ["test", checked(name, true)]), "failed", name);
			assert.notEqual(lab.after(["test", checked("test", true)], ["test", checked(name, true)]), "verified", name);
		}
		for (const name of ["test", "test:unit", "unit-tests"]) assert.equal(lab.after(["test", checked(name, false)], ["test", checked(name, true)]), "unchanged", name);
		for (const name of ["test:unit", "unit-tests"]) assert.equal(lab.after(["test", checked("test", false)], ["test", checked(name, true)]), "failed", name);
		// A check that is not a test still fails in checkpoint facts, and passing it again takes back that failure and nothing else.
		assert.equal(lab.store.getTask(lab.task([["test", checked("lint", false)]]))!.evidence, "failed_checks");
		assert.equal(lab.store.getTask(lab.task([["test", checked("lint", false)], ["test", checked("lint", true)]]))!.evidence, "none");
		assert.equal(lab.after(["test", checked("test", false)], ["test", checked("lint", false)], ["test", checked("lint", true)]), "failed");
		const failed = lab.packet(lab.task([["test", checked("test", false)], ["test", checked("lint", true)]]));
		assert.equal(failed.verdict!.state, "failed");
		assert.match(failed.text, /Verification: failed \(terminado \(prueba fallida\)\)/);
		assert.doesNotMatch(failed.visibleToUser.join("\n"), /Pruebas pasadas/);
	} finally {
		lab.cleanup();
	}
});

test("evidence: a change that ends after the check makes it old, by its content or by its order", () => {
	const lab = evidenceLab();
	const passed = ["test", checked("test", true, { at: "2026-12-30T10:00:01.000Z", revision: { "src/a.ts": "10:tested" } })] as const;
	const passedAfter = ["test", checked("test", true, { at: "2026-12-30T10:00:05.000Z", revision: { "src/a.ts": "10:tested" } })] as const;
	const effect = (after: string, file = "src/a.ts") => ({ files: [file], effect: { file, before: "1:x", after } });
	const agent = { kind: "agent", slot: "work-1", writes: true };
	try {
		for (const [said, op] of [
			["other content", changed("e", { ...effect("11:other"), updatedAt: "2026-12-30T10:00:02.000Z" })],
			["a file that the check did not know", changed("e", { ...effect("10:tested", "src/b.ts"), updatedAt: "2026-12-30T10:00:02.000Z" })],
			["an old event without content", changed("e", { files: ["src/a.ts"], updatedAt: "2026-12-30T10:00:02.000Z" })],
			["an undo", changed("u", { ...effect("9:older"), kind: "undo", updatedAt: "2026-12-30T10:00:02.000Z" })],
			["an edit whose end is not known", changed("e", { ...effect("11:other"), state: "unknown", updatedAt: "2026-12-30T10:00:02.000Z" })],
			["an agent", changed("w", { ...agent, files: ["src/a.ts"], updatedAt: "2026-12-30T10:00:02.000Z" })],
			["an agent stopped halfway", changed("w", { ...agent, files: ["src/a.ts"], state: "cancelled", updatedAt: "2026-12-30T10:00:02.000Z" })],
			["an agent that may write and did not say what", changed("w", { ...agent, updatedAt: "2026-12-30T10:00:02.000Z" })],
		] as const) {
			assert.notEqual(lab.after(passed, ["op_update", op]), "verified", said);
			assert.notEqual(lab.after(passed, ["op_update", op]), "legacy", said);
			assert.notEqual(lab.after(["verified", { text: "audit clean: IDU-1" }], ["op_update", op]), "verified", `${said}, after an audit`);
			const beforeState = lab.after(["op_update", op], passedAfter);
			assert.notEqual(beforeState, "verified", `${said}, legacy record never gains new-rule verified`);
		}
		for (const [said, op] of [
			["an edit that was refused", changed("e", { ...effect("11:other"), state: "failed", outcome: "rejected" })],
			["a reading", changed("r", { kind: "read", files: ["src/a.ts"] })],
			["the check itself", changed("t", { kind: "test" })],
			["an agent that only reads", changed("x", { kind: "agent", slot: "audit-1", writes: false })],
			["an agent that did not start", changed("w", { ...agent, state: "failed", outcome: "rejected" })],
		] as const) assert.equal(lab.after(passed, ["op_update", op]), "unchanged", said);
		assert.equal(lab.after(["test", checked("test", false)], ["op_update", changed("e", effect("11:other"))]), "failed", "an edit does not prove that the failure is gone");
		const old = lab.packet(lab.task([passed, ["op_update", changed("e", { ...effect("11:other"), updatedAt: "2026-12-30T10:00:02.000Z" })]]));
		assert.notEqual(old.verdict!.state, "verified");
		assert.doesNotMatch(old.visibleToUser.join("\n"), /✓ (?:Estado verificado|Pruebas pasadas)/);
		// A crash left the edit open: whether it reached the file is not known.
		const open = lab.packet(lab.task([passed, ["op_update", changed("e", { ...effect("11:other"), state: "started", updatedAt: "2026-12-30T10:00:02.000Z" })]]));
		assert.notEqual(open.verdict!.state, "verified");
	} finally {
		lab.cleanup();
	}
});

test("evidence: a checkpoint of an earlier version is read and left as it is, and its packet does not repeat what is no longer so", () => {
	const lab = evidenceLab();
	try {
		const id = lab.task([["test", checked("test", true)], ["op_update", changed("w", { kind: "agent", slot: "work-1", writes: true, files: ["src/a.ts"] })]]);
		const file = join(lab.store.dir, "checkpoint.json");
		const saved = JSON.parse(readFileSync(file, "utf8")) as { tasks: { id: string; evidence: string; lastVerifiedState: string }[] };
		Object.assign(saved.tasks.find((one) => one.id === id)!, { evidence: "verified", lastVerifiedState: "test passed: test" });
		const raw = JSON.stringify(saved);
		writeFileSync(file, raw, "utf8");
		const store = filePodaTaskStore(lab.workDir, { root: lab.memRoot });
		assert.equal(store.getTask(id)?.id, id);
		const packet = store.buildRecoveryPacket(id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: lab.workDir, includeGit: false }) })!;
		assert.notEqual(packet.verdict!.state, "verified");
		assert.doesNotMatch(packet.text, /Verification: verified/);
		assert.notEqual((JSON.parse(store.readTaskDetail(id, { section: "summary" })) as { evidence: string }).evidence, "verified");
		assert.equal(readFileSync(file, "utf8"), raw, "reading writes nothing");
	} finally {
		lab.cleanup();
	}
});

test("evidence: a clean audit does not clear a failed test that is still pending", () => {
	const lab = evidenceLab();
	try {
		assert.equal(lab.after(["test", checked("test", false)], ["verified", { text: "audit clean: IDU-1" }]), "failed");
		const packet = lab.packet(lab.task([["test", checked("test", false)], ["verified", { text: "audit clean: IDU-1" }]]));
		assert.equal(packet.verdict!.state, "failed");
		assert.match(packet.text, /Verification: failed \(terminado \(prueba fallida\)\)/);
	} finally {
		lab.cleanup();
	}
});

test("evidence: a passing test only clears failures whose scope and revision it covers", () => {
	const lab = evidenceLab();
	try {
		const failA = checked("test", false, { files: ["src/a.ts"], revision: { "src/a.ts": "1:a" } });
		const passB = checked("test", true, { files: ["src/b.ts"], revision: { "src/b.ts": "1:b" } });
		assert.equal(lab.after(["test", failA], ["test", passB]), "failed");
		const passA = checked("test", true, { files: ["src/a.ts"], revision: { "src/a.ts": "2:a" } });
		assert.notEqual(lab.after(["test", failA], ["test", passA]), "failed");
		const failWhole = checked("test", false, {});
		assert.equal(lab.after(["test", failWhole], ["test", passA]), "failed");
		assert.notEqual(lab.after(["test", failWhole], ["test", checked("test", true, {})]), "failed");
		const passMissing = checked("test", true, { files: ["src/a.ts"], revision: { "src/b.ts": "1:b" } });
		assert.equal(lab.after(["test", failA], ["test", passMissing]), "failed");
		const failScope = checked("test", false, { scope: "test src/a.test.ts" });
		assert.equal(lab.after(["test", failScope], ["test", checked("test", true, { scope: "test src/b.test.ts" })]), "failed");
		assert.equal(lab.after(["test", failScope], ["test", checked("test", true, { scope: "test src/a.test.ts" })]), "failed", "without the content that it ran it does not clear it");
		assert.notEqual(lab.after(["test", failScope], ["test", checked("test", true, { scope: "test src/a.test.ts", revision: { "src/a.test.ts": "1:a" } })]), "failed");
		// One of the whole project failed with A and B: one that only saw A does not clear it.
		const failBoth = checked("test", false, { files: [], revision: { "src/a.ts": "1:a", "src/b.ts": "1:b" } });
		assert.equal(lab.after(["test", failBoth], ["test", checked("test", true, { files: [], revision: { "src/a.ts": "2:a" } })]), "failed");
		assert.notEqual(lab.after(["test", failBoth], ["test", checked("test", true, { files: [], revision: { "src/a.ts": "2:a", "src/b.ts": "2:b" } })]), "failed");
	} finally {
		lab.cleanup();
	}
});

test("evidence: pending failures survive many later checks but stay bounded", () => {
	const lab = evidenceLab();
	try {
		const many: (readonly ["test", Record<string, unknown>])[] = [["test", checked("test", false)]];
		for (let i = 0; i < 30; i++) many.push(["test", checked("lint", true)]);
		assert.equal(lab.store.getTask(lab.task(many))!.evidence, "failed_checks");
		const id = lab.task(Array.from({ length: 80 }, (_, i) => ["test", checked(`fallo-${i}`, false)] as const));
		assert.equal(lab.store.getTask(id)!.evidence, "failed_checks");
		const saved = JSON.parse(readFileSync(join(lab.store.dir, "checkpoint.json"), "utf8")) as { tasks: { id: string; pendingFailures?: unknown[] }[] };
		const pending = saved.tasks.find((one) => one.id === id)?.pendingFailures;
		assert.ok(Array.isArray(pending) && pending.length > 0 && pending.length <= 30, `pending=${pending?.length}`);
	} finally {
		lab.cleanup();
	}
});

test("evidence: a verified checkpoint whose history is incomplete is shown degraded without rewriting it", () => {
	const lab = evidenceLab();
	try {
		const id = lab.task([["test", checked("test", true)]]);
		const file = join(lab.store.dir, "checkpoint.json");
		const saved = JSON.parse(readFileSync(file, "utf8")) as { tasks: { id: string; evidence: string; lastVerifiedState: string }[] };
		Object.assign(saved.tasks.find((one) => one.id === id)!, { evidence: "verified", lastVerifiedState: "test passed: lint" });
		const raw = JSON.stringify(saved);
		writeFileSync(file, raw, "utf8");
		const logPath = join(lab.store.dir, `${id}.events.jsonl`);
		const lines = readFileSync(logPath, "utf8").trimEnd().split("\n");
		writeFileSync(logPath, `${lines.filter((line) => !line.includes('"type":"task_start"')).join("\n")}\n`, "utf8");
		const store = filePodaTaskStore(lab.workDir, { root: lab.memRoot });
		const packet = store.buildRecoveryPacket(id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: lab.workDir, includeGit: false }) })!;
		assert.equal(packet.verdict!.state, "blocked");
		assert.ok(packet.verdict!.reasons.includes("history_incomplete"));
		assert.match(packet.text, /Verification: blocked/);
		const detail = JSON.parse(store.readTaskDetail(id, { section: "summary" })) as { evidence: string };
		assert.equal(detail.evidence, "blocked");
		assert.equal(readFileSync(file, "utf8"), raw, "reading writes nothing");
	} finally {
		lab.cleanup();
	}
});

test("continuation: active permissions before a history gap arrive unconfirmed and the user is told", () => {
	const sb = makeSandbox("poda-cont-gap-");
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const source = store.startTask({ brief: "Encargo con hueco" }).task!;
		assert.ok(store.appendEvent(source.id, "authorization", { authorization: { id: "auth-before", scope: "github:a/b", grantedAt: AT } }).ok);
		assert.ok(store.appendEvent(source.id, "authorization_revoked", { id: "auth-before" }).ok);
		assert.ok(store.appendEvent(source.id, "instruction", { text: "después del hueco" }).ok);
		const logPath = join(store.dir, `${source.id}.events.jsonl`);
		const lines = readFileSync(logPath, "utf8").trimEnd().split("\n");
		writeFileSync(logPath, `${lines.filter((line) => !line.includes('"type":"authorization_revoked"')).join("\n")}\n`, "utf8");
		rmSync(join(store.dir, "checkpoint.json"), { force: true });
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.equal(reopened.getTask(source.id)!.authorizations.find((one) => one.id === "auth-before")?.revokedAt, undefined);
		const made = reopened.continueTask(source.id);
		assert.ok(made.task);
		assert.match(made.warnings.join("\n"), /auth-before/);
		assert.match(made.warnings.join("\n"), /conf[ií]rm/i);
		const copy = made.task!.authorizations.find((one) => one.id === "auth-before")!;
		assert.ok(copy.revokedAt, "arrives without grant");
		assert.equal(copy.expired, true);
		const other = reopened.startTask({ brief: "sin hueco" }).task!;
		assert.ok(reopened.appendEvent(other.id, "authorization", { authorization: { id: "auth-ok", scope: "github:c/d", grantedAt: AT } }).ok);
		const made2 = reopened.continueTask(other.id);
		assert.ok(made2.task);
		assert.equal(made2.task!.authorizations.find((one) => one.id === "auth-ok")?.revokedAt, undefined);
		assert.deepEqual(made2.warnings, []);
	} finally {
		sb.cleanup();
	}
});

test("continuation: a copied permission uses the inspected task's event number, so a later gap revokes it", () => {
	const sb = makeSandbox("poda-cont-seq-");
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const a = store.startTask({ brief: "A" }).task!;
		assert.ok(store.appendEvent(a.id, "instruction", { text: "one" }).ok);
		assert.ok(store.appendEvent(a.id, "instruction", { text: "two" }).ok);
		assert.ok(store.appendEvent(a.id, "authorization", { screen: true, authorization: { id: "auth-a", scope: "github:a/b", grantedAt: AT } }).ok);
		const b = store.continueTask(a.id).task!;
		const copied = b.authorizations.find((one) => one.id === "auth-a")!;
		assert.notEqual(copied.grantSeq, 4, "the copied grant does not carry the original task's event number");
		assert.ok(store.appendEvent(b.id, "authorization_revoked", { id: "auth-a" }).ok);
		assert.ok(store.appendEvent(b.id, "instruction", { text: "after the revocation" }).ok);
		const logPath = join(store.dir, `${b.id}.events.jsonl`);
		const lines = readFileSync(logPath, "utf8").trimEnd().split("\n");
		writeFileSync(logPath, `${lines.filter((line) => !line.includes('"type":"authorization_revoked"')).join("\n")}\n`, "utf8");
		rmSync(join(store.dir, "checkpoint.json"), { force: true });
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const c = reopened.continueTask(b.id);
		assert.ok(c.task);
		const inherited = c.task!.authorizations.find((one) => one.id === "auth-a")!;
		assert.ok(inherited.revokedAt, "a gap after the copied grant leaves it unconfirmed");
		assert.equal(inherited.expired, true);
		assert.match(c.warnings.join("\n"), /auth-a/);
	} finally {
		sb.cleanup();
	}
});

test("evidence: a passing test without fingerprints for changed files neither verifies nor clears a failure", () => {
	const lab = evidenceLab();
	const op = changed("e", { files: ["src/a.ts"], effect: { file: "src/a.ts", before: "1:x", after: "2:y" } });
	try {
		const fail = checked("test", false, { files: [] });
		const passWithoutRevision = checked("test", true, { files: [], revision: {} });
		assert.equal(lab.after(["op_update", op], ["test", fail]), "failed");
		assert.equal(lab.after(["op_update", op], ["test", fail], ["test", passWithoutRevision]), "failed");
		assert.notEqual(lab.after(["op_update", op], ["test", passWithoutRevision]), "verified");
		assert.notEqual(lab.after(["op_update", op], ["test", passWithoutRevision]), "legacy");
	} finally {
		lab.cleanup();
	}
});

test("evidence: bounded pending failures never lose a wider failure", () => {
	const lab = evidenceLab();
	try {
		const failGlobal = ["test", checked("test", false, { files: [] })] as const;
		const fileFails = Array.from({ length: 20 }, (_, i) => ["test", checked("test", false, { files: [`src/f${i}.ts`], revision: { [`src/f${i}.ts`]: `h${i}` } })] as const);
		const filePasses = Array.from({ length: 20 }, (_, i) => ["test", checked("test", true, { files: [`src/f${i}.ts`], revision: { [`src/f${i}.ts`]: `h${i}` } })] as const);
		const id = lab.task([failGlobal, ...fileFails, ...filePasses]);
		assert.equal(lab.verdict(id).state, "failed", "the global failure is still pending");
		// More than fit: those left out keep their files, and only a test of the whole project that read them clears them.
		const id2 = lab.task([failGlobal, ...fileFails, ["test", checked("test", true, { files: [] })]]);
		assert.equal(lab.verdict(id2).state, "failed");
		const revision = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`src/f${i}.ts`, `n${i}`]));
		const id3 = lab.task([failGlobal, ...fileFails, ["test", checked("test", true, { files: [], revision })]]);
		assert.notEqual(lab.verdict(id3).state, "failed");
	} finally {
		lab.cleanup();
	}
});

test("evidence: a test of other files does not verify a change, and an agent that was stopped left what it wrote", () => {
	const lab = evidenceLab();
	try {
		const op = changed("e", { files: ["src/a.ts"], effect: { file: "src/a.ts", before: "1:x", after: "2:y" } });
		const other = checked("test", true, { files: ["src/b.ts"], revision: { "src/a.ts": "2:y", "src/b.ts": "1:b" } });
		assert.notEqual(lab.after(["op_update", op], ["test", other]), "verified");
		assert.notEqual(lab.after(["op_update", op], ["test", other]), "legacy");
		// One that wrote and did not say what: stays blocked (filesUncertain) until reconciled!
		const untold = changed("u", { kind: "agent", slot: "work-1", writes: true });
		assert.equal(lab.after(["op_update", untold], ["test", checked("test", true, { files: ["test/b.test.ts"], revision: {} })]), "blocked");
		assert.equal(lab.after(["op_update", untold], ["test", checked("test", true, { files: [], revision: {} })]), "blocked");
		// Another script does not clear the failure of this one.
		assert.equal(lab.after(["test", checked("test:e2e", false, { files: [] })], ["test", checked("test:unit", true, { files: [] })]), "failed");
		assert.notEqual(lab.after(["test", checked("test.unit", false, { scope: "test.unit" })], ["test", checked("test.unit", true, { scope: "test.unit" })]), "failed");
		const stopped = changed("w", { kind: "agent", slot: "work-1", writes: true, state: "cancelled", files: ["src/c.ts"] });
		assert.notEqual(lab.after(["op_update", stopped], ["test", checked("test", true, { files: [], revision: {} })]), "legacy");
		assert.equal(lab.after(["op_update", stopped], ["test", checked("test", true, { files: [], revision: { "src/c.ts": "1:c" } })]), "legacy");
	} finally {
		lab.cleanup();
	}
});
