import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import type { PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { idupiInfoPort } from "../src/poda/terminal/info.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import {
	buildTaskFingerprint,
	extractCriticalConstraints,
	filePodaTaskStore,
	hashTaskContent,
	hashTaskFiles,
	MAX_CHECKPOINT_OPS,
	reconcileOperation,
	type PodaTaskStore,
	type PodaTaskStoreOptions,
	type TaskOperation,
} from "../src/poda/terminal/task-recovery.js";

function makeSandbox(prefix = "poda-integrity-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(memRoot, { recursive: true });
	return { root, workDir, memRoot, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const AT = "2026-01-01T00:00:00.000Z";
const fingerprintOf = (workDir: string) => buildTaskFingerprint({ workingDir: workDir, includeGit: false });
const eventLine = (taskId: string, seq: number, type: string, data: Record<string, unknown>) =>
	`${JSON.stringify({ seq, at: AT, taskId, type, data })}\n`;

function makeConversation(workDir: string, memRoot: string, tasks: PodaTaskStore, agentPort?: PodaAgentPort) {
	const memory = filePodaProjectMemory(workDir, memRoot);
	const info = idupiInfoPort({ home: workDir });
	let chat!: PodaChatState;
	const sent: string[] = [];
	const sentParams: Array<{ readonly text: string; readonly manos?: boolean; readonly taskId?: string }> = [];
	const setChat = (change: Partial<PodaChatState>): void => {
		chat = { ...chat, ...change };
	};
	const conv = new PodaConversation(
		{
			chat: () => chat,
			setChat,
			notify: () => {},
			openMissions: () => {},
			openKeys: () => {},
			quit: () => {},
		},
		{
			workingDir: workDir,
			branch: "main",
			isSecret: () => false,
			guardOk: () => true,
			memory,
			tasks,
			agents: agentPort ?? { list: () => [], send: () => ({ cancel: () => {}, done: Promise.reject(new Error("unused")) }) },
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
				clis: () => [{ name: "claude", available: true, clean: true }],
				send: ({ text, manos, taskId }: { readonly text: string; readonly manos?: boolean; readonly taskId?: string }) => {
					sent.push(text);
					sentParams.push({ text, ...(manos !== undefined ? { manos } : {}), ...(taskId ? { taskId } : {}) });
					return {
						cancel: () => {},
						done: Promise.resolve({
							ok: true,
							text: "done",
							slot: "claude",
							harness: "claude",
							model: "opus",
							sessionId: "ses-claude",
							durationMs: 1,
							tokens: { input: 1, output: 1 },
							notes: [],
							contextTokens: 1,
							cacheTokens: 0,
							costUsd: null,
						}),
					};
				},
			},
		},
	);
	chat = conv.initialChat();
	return { conv, sent, sentParams, getChat: () => chat, setChat };
}

test("A: appendEvent reports logged and seq when only the checkpoint write fails, and dedup is logged", () => {
	const sb = makeSandbox();
	try {
		const state = { down: false };
		const store = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			writeFile: (path, content) => {
				if (state.down) throw new Error("simulated checkpoint failure");
				writeFileSync(path, content, "utf8");
			},
		});
		const { task } = store.startTask({ brief: "Encargo con escritura registrada" });
		assert.ok(task);
		state.down = true;
		const failed = store.appendEvent(task.id, "instruction", { text: "evento durable" });
		assert.equal(failed.ok, false);
		assert.equal(failed.logged, true);
		assert.equal(failed.seq, 2);
		assert.match(failed.error ?? "", /checkpoint failure/);
		state.down = false;
		const next = store.appendEvent(task.id, "instruction", { text: "después" });
		assert.equal(next.ok, true);
		assert.equal(next.logged, true);
		assert.equal(next.seq, 3);
		const dedup = store.appendEvent(task.id, "instruction", { text: "después" });
		assert.equal(dedup.ok, true);
		assert.equal(dedup.logged, true);
		assert.equal(dedup.seq, 3);
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.deepEqual(reopened.getTask(task.id)!.instructions, ["evento durable", "después"]);
		assert.deepEqual(reopened.readEvents(task.id).map((event) => event.seq), [1, 2, 3]);
	} finally {
		sb.cleanup();
	}
});

test("B: hashTaskContent matches hashTaskFiles for real, empty and missing files", () => {
	const sb = makeSandbox();
	try {
		writeFileSync(join(sb.workDir, "real.txt"), "contenido real\n", "utf8");
		writeFileSync(join(sb.workDir, "empty.txt"), "", "utf8");
		const hashes = hashTaskFiles(sb.workDir, ["real.txt", "empty.txt", "missing.txt"]);
		assert.equal(hashTaskContent(Buffer.from("contenido real\n", "utf8")), hashes["real.txt"]);
		assert.equal(hashTaskContent(Buffer.alloc(0)), hashes["empty.txt"]);
		assert.match(hashes["empty.txt"]!, /^0:[0-9a-f]{64}$/);
		assert.equal(hashTaskContent(null), "missing");
		assert.equal(hashTaskFiles(sb.workDir, ["missing.txt"])["missing.txt"], "missing");
	} finally {
		sb.cleanup();
	}
});

test("C: open operations are never evicted at MAX_CHECKPOINT_OPS, only settled ones", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const { task } = store.startTask({ brief: "Muchas operaciones abiertas" });
		assert.ok(task);
		for (let i = 0; i < MAX_CHECKPOINT_OPS + 5; i++) {
			store.appendEvent(task.id, "op_update", {
				op: {
					id: `open-${i}`,
					label: `open ${i}`,
					kind: "publish",
					safety: "never",
					state: i % 2 === 0 ? "unknown" : "started",
					startedAt: AT,
					updatedAt: AT,
				},
			});
		}
		let ops = store.getTask(task.id)!.operations;
		assert.equal(ops.length, MAX_CHECKPOINT_OPS + 5);
		assert.deepEqual(ops.map((op) => op.id), Array.from({ length: MAX_CHECKPOINT_OPS + 5 }, (_, i) => `open-${i}`));
		store.appendEvent(task.id, "op_update", {
			op: { id: "closed-new", label: "closed", kind: "publish", safety: "never", state: "completed", startedAt: AT, updatedAt: AT },
		});
		ops = store.getTask(task.id)!.operations;
		assert.equal(ops.length, MAX_CHECKPOINT_OPS + 5);
		assert.ok(ops.every((op) => op.state === "unknown" || op.state === "started"));
		const settledStore = filePodaTaskStore(join(sb.root, "proj-settled"), { root: sb.memRoot });
		const settled = settledStore.startTask({ brief: "Operaciones cerradas" }).task!;
		for (let i = 0; i < MAX_CHECKPOINT_OPS + 5; i++) {
			settledStore.appendEvent(settled.id, "op_update", {
				op: { id: `done-${i}`, label: "done", kind: "read", safety: "readonly", state: "completed", startedAt: AT, updatedAt: AT },
			});
		}
		assert.equal(settledStore.getTask(settled.id)!.operations.length, MAX_CHECKPOINT_OPS);
		assert.ok(!settledStore.getTask(settled.id)!.operations.some((op) => op.id === "done-0"));
	} finally {
		sb.cleanup();
	}
});

test("D: reconcileOperation handles outcome and effect, and buildRecoveryPacket probes the workspace", () => {
	const sb = makeSandbox();
	try {
		const now = new Date().toISOString();
		const mkOp = (overrides: Partial<TaskOperation>): TaskOperation => ({
			id: "op",
			label: "op",
			kind: "edit",
			safety: "never",
			state: "unknown",
			startedAt: now,
			updatedAt: now,
			...overrides,
		});
		const rejected = reconcileOperation(mkOp({ state: "failed", outcome: "rejected" }), []);
		assert.equal(rejected.resolvedState, "failed");
		assert.equal(rejected.status, "failed");
		assert.equal(rejected.canRetry, false);
		assert.match(rejected.reason, /rejected before any effect/);
		const knownFailed = reconcileOperation(mkOp({ state: "failed", outcome: "failed", note: "disk full" }), []);
		assert.equal(knownFailed.resolvedState, "failed");
		assert.equal(knownFailed.status, "failed");
		assert.equal(knownFailed.canRetry, false);
		assert.match(knownFailed.reason, /known failure/);
		assert.match(knownFailed.reason, /disk full/);
		const oldFailed = reconcileOperation(mkOp({ state: "failed" }), []);
		assert.equal(oldFailed.status, "needs_decision");
		assert.equal(oldFailed.resolvedState, "unknown");
		assert.doesNotMatch(oldFailed.reason, /known failure|rejected before any effect/);

		const before = hashTaskContent(Buffer.from("before\n"));
		const after = hashTaskContent(Buffer.from("after\n"));
		const effectOp = mkOp({ state: "started", effect: { file: "a.txt", before, after } });
		const done = reconcileOperation(effectOp, [], { readFileState: () => after });
		assert.equal(done.status, "already_completed");
		assert.equal(done.resolvedState, "completed");
		assert.equal(done.canRetry, false);
		assert.match(done.reason, /a\.txt/);
		const same = reconcileOperation(effectOp, [], { readFileState: () => before });
		assert.equal(same.resolvedState, "unknown");
		assert.equal(same.status, "needs_decision");
		assert.equal(same.canRetry, false);
		assert.match(same.reason, /a\.txt/);
		assert.match(same.reason, /before/);
		assert.match(same.reason, /undid/);
		const other = reconcileOperation(effectOp, [], { readFileState: () => hashTaskContent(Buffer.from("other\n")) });
		assert.equal(other.resolvedState, "unknown");
		assert.equal(other.status, "needs_decision");
		assert.equal(other.canRetry, false);
		assert.match(other.reason, /a\.txt/);
		assert.match(other.reason, /read it before writing/);
		const unreadable = reconcileOperation(effectOp, [], { readFileState: () => null });
		assert.equal(unreadable.resolvedState, "unknown");
		assert.equal(unreadable.status, "needs_decision");
		assert.equal(unreadable.canRetry, false);
		assert.match(unreadable.reason, /a\.txt/);
		assert.match(unreadable.reason, /read it before writing/);
		const readonlyEffect = reconcileOperation(mkOp({ state: "not_started", safety: "readonly", effect: { file: "a.txt", before, after } }), []);
		assert.equal(readonlyEffect.canRetry, false);

		writeFileSync(join(sb.workDir, "a.txt"), "after\n", "utf8");
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "Contrato de efecto", fingerprint: fingerprintOf(sb.workDir) }).task!;
		store.appendEvent(task.id, "op_update", { op: { ...effectOp, id: "op-effect" } });
		const packet = store.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!;
		const rec = packet.reconciledOps.find((one) => one.opId === "op-effect")!;
		assert.equal(rec.status, "already_completed");
		assert.equal(rec.canRetry, false);

		store.appendEvent(task.id, "op_update", {
			op: {
				...effectOp,
				id: "op-later",
				state: "completed",
				effect: { file: "a.txt", before: after, after: hashTaskContent(Buffer.from("later\n")) },
			},
		});
		store.appendEvent(task.id, "op_update", {
			op: { ...effectOp, id: "op-rejected", state: "failed", outcome: "rejected", effect: { file: "a.txt", before, after } },
		});
		const conflicted = store.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!;
		const earlier = conflicted.reconciledOps.find((one) => one.opId === "op-effect")!;
		assert.equal(earlier.resolvedState, "unknown");
		assert.equal(earlier.status, "needs_decision");
		assert.equal(earlier.canRetry, false);
		assert.match(earlier.reason, /a\.txt/);
		assert.match(earlier.reason, /op-later/);
		assert.ok(!conflicted.reconciledOps.some((one) => one.opId === "op-rejected"));
	} finally {
		sb.cleanup();
	}
});

test("E: invalid checkpoint entries rebuild from logs, warn, discard without log, and preserve a corrupt copy", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const first = store.startTask({ brief: "Primera tarea con log" }).task!;
		store.appendEvent(first.id, "instruction", { text: "guardado" });
		const second = store.startTask({ brief: "Segunda tarea con log" }).task!;
		const checkpointFile = join(store.dir, "checkpoint.json");
		const original = JSON.parse(readFileSync(checkpointFile, "utf8")) as { tasks: Array<Record<string, unknown>>; activeTaskId: string | null };
		const firstEntry = original.tasks.find((task) => task.id === first.id)!;
		delete firstEntry.operations;
		original.tasks.push({
			...firstEntry,
			id: "ghost-no-log",
			title: "fantasma",
			operations: "not-an-array",
		});
		const damagedRaw = `${JSON.stringify(original, null, 2)}\n`;
		writeFileSync(checkpointFile, damagedRaw, "utf8");
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const rebuilt = reopened.getTask(first.id);
		assert.ok(rebuilt);
		assert.deepEqual(rebuilt.instructions, ["guardado"]);
		assert.equal(reopened.getTask("ghost-no-log"), null);
		assert.ok(reopened.getTask(second.id));
		const warnings = reopened.lastWarnings();
		assert.ok(warnings.some((one) => one.includes(first.id)), warnings.join("\n"));
		assert.ok(warnings.some((one) => one.includes("ghost-no-log")), warnings.join("\n"));
		const write = reopened.appendEvent(first.id, "instruction", { text: "tras reconstruir" });
		assert.equal(write.ok, true);
		const expectedHash = createHash("sha256").update(damagedRaw).digest("hex").slice(0, 12);
		const backup = join(store.dir, `checkpoint.json.corrupt-${expectedHash}`);
		assert.ok(existsSync(backup), "damaged checkpoint copied before overwrite");
		assert.equal(readFileSync(backup, "utf8"), damagedRaw);
		assert.equal(readdirSync(store.dir).filter((name) => name.startsWith("checkpoint.json.corrupt-")).length, 1);
		reopened.appendEvent(first.id, "instruction", { text: "otra más" });
		assert.equal(readdirSync(store.dir).filter((name) => name.startsWith("checkpoint.json.corrupt-")).length, 1, "same content copied once");
	} finally {
		sb.cleanup();
	}
});

test("E: two open tasks with a corrupt checkpoint are both kept, neither chosen, and warned by id", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const a = store.startTask({ brief: "Tarea abierta A" }).task!;
		const b = store.startTask({ brief: "Tarea abierta B" }).task!;
		writeFileSync(join(store.dir, "checkpoint.json"), "{corrupt-json", "utf8");
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.equal(reopened.listTasks().length, 2);
		assert.ok(reopened.getTask(a.id));
		assert.ok(reopened.getTask(b.id));
		assert.equal(reopened.activeTask(), null);
		const warnings = reopened.lastWarnings().join("\n");
		assert.match(warnings, new RegExp(a.id));
		assert.match(warnings, new RegExp(b.id));
		assert.equal(readFileSync(join(store.dir, "checkpoint.json"), "utf8"), "{corrupt-json", "reads do not overwrite");

		// One open task with no other lost trace is chosen when the checkpoint is missing.
		const single = filePodaTaskStore(join(sb.root, "single"), { root: sb.memRoot });
		const only = single.startTask({ brief: "Única abierta" }).task!;
		rmSync(join(single.dir, "checkpoint.json"));
		const reopenedSingle = filePodaTaskStore(join(sb.root, "single"), { root: sb.memRoot });
		assert.equal(reopenedSingle.activeTask()?.id, only.id);

		// A brief without a readable log is a trace of another lost task: do not choose.
		const lost = filePodaTaskStore(join(sb.root, "lost"), { root: sb.memRoot });
		const one = lost.startTask({ brief: "Una abierta" }).task!;
		writeFileSync(join(lost.dir, "lost-task.brief.txt"), "brief sin log", "utf8");
		writeFileSync(join(lost.dir, "checkpoint.json"), "{corrupt-json", "utf8");
		const reopenedLost = filePodaTaskStore(join(sb.root, "lost"), { root: sb.memRoot });
		assert.ok(reopenedLost.getTask(one.id));
		assert.equal(reopenedLost.activeTask(), null);
		assert.ok(reopenedLost.lastWarnings().some((oneWarning) => /lost-task|brief/i.test(oneWarning)));

		// activeTaskId pointing to a task that cannot load: null and warn, never substitute.
		const pointed = filePodaTaskStore(join(sb.root, "pointed"), { root: sb.memRoot });
		const kept = pointed.startTask({ brief: "Tarea que sí carga" }).task!;
		const cp = join(pointed.dir, "checkpoint.json");
		const parsed = JSON.parse(readFileSync(cp, "utf8")) as Record<string, unknown>;
		parsed.activeTaskId = "missing-task-id";
		writeFileSync(cp, JSON.stringify(parsed, null, 2), "utf8");
		const reopenedPointed = filePodaTaskStore(join(sb.root, "pointed"), { root: sb.memRoot });
		assert.equal(reopenedPointed.activeTask(), null);
		assert.ok(reopenedPointed.getTask(kept.id));
		assert.ok(reopenedPointed.lastWarnings().some((oneWarning) => oneWarning.includes("missing-task-id")));
	} finally {
		sb.cleanup();
	}
});

test("E: persistent EBUSY on checkpoint read is not corruption, does not overwrite, and returns empty/null with warning", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "Tarea con checkpoint ocupado" }).task!;
		const checkpointFile = join(store.dir, "checkpoint.json");
		const raw = readFileSync(checkpointFile, "utf8");
		let attempts = 0;
		const busy = () => {
			attempts += 1;
			throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
		};
		const blocked = filePodaTaskStore(sb.workDir, { root: sb.memRoot, readFile: busy });
		assert.equal(blocked.activeTask(), null);
		assert.ok(attempts >= 2, "one read tries again");
		assert.match(blocked.lastReadFailure() ?? "", /EBUSY/);
		assert.equal(blocked.getTask(task.id), null);
		assert.deepEqual(blocked.listTasks(), []);
		assert.deepEqual(blocked.recoverableTasks(), []);
		assert.ok(blocked.lastWarnings().some((warning) => /EBUSY|busy|checkpoint/i.test(warning)));
		const beforeAttempts = attempts;
		const write = blocked.appendEvent(task.id, "instruction", { text: "no debe escribirse" });
		assert.equal(write.ok, false);
		assert.match(write.error ?? "", /EBUSY|busy/);
		assert.ok(attempts > beforeAttempts);
		assert.equal(readFileSync(checkpointFile, "utf8"), raw, "checkpoint untouched");
		assert.equal(blocked.setActiveTask(null).ok, false);
		const started = blocked.startTask({ brief: "tampoco" });
		assert.equal(started.write.ok, false);
		assert.equal(readFileSync(checkpointFile, "utf8"), raw);

		let transient = 0;
		const recovered = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			readFile: (path) => {
				if (transient++ < 2) throw Object.assign(new Error("EBUSY transient"), { code: "EBUSY" });
				return readFileSync(path, "utf8");
			},
		});
		assert.equal(recovered.getTask(task.id)?.id, task.id);
		assert.ok(transient >= 3);
	} finally {
		sb.cleanup();
	}
});

test("E: failure to copy a damaged checkpoint prevents overwriting it", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "Backup fallido" }).task!;
		const checkpointFile = join(store.dir, "checkpoint.json");
		writeFileSync(checkpointFile, "{corrupt-para-backup", "utf8");
		const blocked = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			writeFile: (path, content) => {
				if (path.includes(".corrupt-")) throw Object.assign(new Error("EACCES: no copy"), { code: "EACCES" });
				writeFileSync(path, content, "utf8");
			},
		});
		assert.ok(blocked.getTask(task.id));
		const write = blocked.appendEvent(task.id, "instruction", { text: "no debe sobrescribir" });
		assert.equal(write.ok, false);
		assert.match(write.error ?? "", /copy|preserve|corrupt|EACCES/i);
		assert.equal(readFileSync(checkpointFile, "utf8"), "{corrupt-para-backup");
	} finally {
		sb.cleanup();
	}
});

test("F: damaged line without gap is informational, packet stays complete, and next event does not reuse a number", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "Encargo sin hueco" }).task!;
		store.appendEvent(task.id, "instruction", { text: "uno" });
		store.appendEvent(task.id, "instruction", { text: "dos" });
		const logFile = join(store.dir, `${task.id}.events.jsonl`);
		const lines = readFileSync(logFile, "utf8").split("\n").filter(Boolean);
		const cut = `{"seq":2,"at":"${AT}","taskId":"${task.id}","type":"instruction","data":{"text":"cort`;
		const damaged = [lines[0]!, cut, ...lines.slice(1)].join("\n") + "\n";
		writeFileSync(logFile, damaged, "utf8");
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.deepEqual(reopened.getTask(task.id)!.instructions, ["uno", "dos"]);
		// Nothing was lost: the detail of the task says it, and no start of PODA alarms for it.
		assert.deepEqual(reopened.lastWarnings(), []);
		assert.match(reopened.readTaskDetail(task.id, { section: "events" }), /escritura interrumpida \(informativa\)/);
		assert.ok(!reopened.lastWarnings().some((warning) => /incomplete|faltan|missing/i.test(warning)));
		const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!;
		assert.equal(packet.completeness.status, "complete");
		assert.match(packet.text, /^Context: COMPLETE/m);
		const detail = reopened.readTaskDetail(task.id, { section: "events" });
		assert.match(detail, /entre #1 y #2/);
		const summary = JSON.parse(reopened.readTaskDetail(task.id, { section: "summary" })) as { historyWarnings?: string[] };
		assert.ok(summary.historyWarnings?.some((warning) => warning.includes("entre #1 y #2")));
		const next = reopened.appendEvent(task.id, "instruction", { text: "tres" });
		assert.equal(next.ok, true);
		assert.equal(next.seq, 4);
		assert.deepEqual(reopened.readEvents(task.id).map((event) => event.seq), [1, 2, 3, 4]);
	} finally {
		sb.cleanup();
	}
});

test("F: damaged line with a gap makes the packet INCOMPLETE with gaps/told and detail warnings", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "Encargo con hueco" }).task!;
		store.appendEvent(task.id, "instruction", { text: "dos" });
		store.appendEvent(task.id, "instruction", { text: "tres" });
		store.appendEvent(task.id, "instruction", { text: "cuatro" });
		const logFile = join(store.dir, `${task.id}.events.jsonl`);
		const lines = readFileSync(logFile, "utf8").split("\n").filter(Boolean);
		const cut = `{"seq":3,"at":"${AT}","taskId":"${task.id}","type":"instruction","data":{"text":"tr`;
		lines[2] = cut;
		writeFileSync(logFile, lines.join("\n") + "\n", "utf8");
		rmSync(join(store.dir, "checkpoint.json"));
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.deepEqual(reopened.getTask(task.id)!.instructions, ["dos", "cuatro"], "later valid events are applied");
		assert.deepEqual(reopened.readEvents(task.id).map((event) => event.seq), [1, 2, 4]);
		const warnings = reopened.lastWarnings().join("\n");
		assert.match(warnings, /3/);
		assert.match(warnings, /incomplete|faltan|missing/i);
		const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!;
		assert.equal(packet.completeness.status, "incomplete");
		assert.match(packet.text, /^Context: INCOMPLETE/m);
		assert.ok(packet.completeness.gaps.some((gap) => gap.includes("3")), packet.completeness.gaps.join("\n"));
		assert.ok(packet.completeness.told.some((line) => /faltan|historial/i.test(line) && line.includes("3")), packet.completeness.told.join("\n"));
		const detail = reopened.readTaskDetail(task.id, { section: "events" });
		assert.match(detail, /events\.jsonl/);
		assert.match(detail, /entre #2 y #4/);
		assert.match(detail, /3/);
		const summary = JSON.parse(reopened.readTaskDetail(task.id, { section: "summary" })) as { historyWarnings?: string[]; missingEvents?: number[] };
		assert.ok(summary.historyWarnings?.some((warning) => warning.includes("entre #2 y #4")));
		assert.deepEqual(summary.missingEvents, [3]);
		const next = reopened.appendEvent(task.id, "instruction", { text: "cinco" });
		assert.equal(next.ok, true);
		assert.equal(next.seq, 5, "does not reuse existing number");
		assert.deepEqual(reopened.readEvents(task.id).map((event) => event.seq), [1, 2, 4, 5]);

		// A checkpoint that claims more events than the log has readable is a gap at the end too.
		const endStore = filePodaTaskStore(join(sb.root, "end-gap"), { root: sb.memRoot });
		const endTask = endStore.startTask({ brief: "Fin perdido" }).task!;
		endStore.appendEvent(endTask.id, "instruction", { text: "dos" });
		const endCheckpoint = join(endStore.dir, "checkpoint.json");
		const parsed = JSON.parse(readFileSync(endCheckpoint, "utf8")) as { tasks: Array<Record<string, unknown>> };
		parsed.tasks[0]!.lastEventSeq = 4;
		writeFileSync(endCheckpoint, JSON.stringify(parsed, null, 2), "utf8");
		const endReopened = filePodaTaskStore(join(sb.root, "end-gap"), { root: sb.memRoot });
		const endPacket = endReopened.buildRecoveryPacket(endTask.id, { mode: "poda", currentFingerprint: fingerprintOf(join(sb.root, "end-gap")) })!;
		assert.equal(endPacket.completeness.status, "incomplete");
		assert.ok(endPacket.completeness.gaps.some((gap) => gap.includes("#3") && gap.includes("#4")), endPacket.completeness.gaps.join("\n"));
		assert.ok(endReopened.lastWarnings().some((warning) => /incomplete|missing/i.test(warning)));
	} finally {
		sb.cleanup();
	}
});

test("F: damaged first line rebuilds a minimal base from brief, re-extracts constraints and warns explicit/inherited loss", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const brief = "Encargo principal\nPROHIBIDO: usar la red\nSigue con el informe";
		const task = store.startTask({ brief, constraints: ["regla explicita perdida"], parentTaskId: "parent-1" }).task!;
		store.appendEvent(task.id, "instruction", { text: "después del inicio" });
		const logFile = join(store.dir, `${task.id}.events.jsonl`);
		const lines = readFileSync(logFile, "utf8").split("\n").filter(Boolean);
		lines[0] = `{"seq":1,"at":"${AT}","taskId":"${task.id}","type":"task_start","data":{"title":"cor`;
		writeFileSync(logFile, lines.join("\n") + "\n", "utf8");
		rmSync(join(store.dir, "checkpoint.json"));
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const rebuilt = reopened.getTask(task.id);
		assert.ok(rebuilt, "task does not disappear");
		assert.deepEqual(rebuilt.instructions, ["después del inicio"]);
		assert.ok(rebuilt.constraints.includes("PROHIBIDO: usar la red"), "critical constraints re-extracted from brief");
		assert.ok(!rebuilt.constraints.includes("regla explicita perdida"));
		assert.equal(reopened.readFullBrief(task.id), brief);
		const warnings = reopened.lastWarnings().join("\n");
		assert.match(warnings, /task_start|inicio/i);
		assert.match(warnings, /explicit/i);
		assert.match(warnings, /inherit/i);
		const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!;
		assert.equal(packet.completeness.status, "incomplete");
		assert.match(packet.text, /^Context: INCOMPLETE/m);
		assert.ok(packet.completeness.gaps.some((gap) => gap.includes("1")), packet.completeness.gaps.join("\n"));
		const detail = reopened.readTaskDetail(task.id, { section: "events" });
		assert.match(detail, /entre inicio y #2/);

		// A prior checkpoint keeps the task even when task_start is unreadable.
		const other = filePodaTaskStore(join(sb.root, "prior"), { root: sb.memRoot });
		const priorTask = other.startTask({ brief: "PROHIBIDO: borrar archivos\nTrabajo" }).task!;
		other.appendEvent(priorTask.id, "instruction", { text: "continúa" });
		const priorLog = join(other.dir, `${priorTask.id}.events.jsonl`);
		const priorLines = readFileSync(priorLog, "utf8").split("\n").filter(Boolean);
		priorLines[0] = `{"seq":1,"at":"${AT}","taskId":"${priorTask.id}"`;
		writeFileSync(priorLog, priorLines.join("\n") + "\n", "utf8");
		const priorReopened = filePodaTaskStore(join(sb.root, "prior"), { root: sb.memRoot });
		assert.ok(priorReopened.getTask(priorTask.id));
		assert.ok(priorReopened.getTask(priorTask.id)!.constraints.includes("PROHIBIDO: borrar archivos"));
		const priorPacket = priorReopened.buildRecoveryPacket(priorTask.id, { mode: "poda", currentFingerprint: fingerprintOf(join(sb.root, "prior")) })!;
		assert.equal(priorPacket.completeness.status, "incomplete");
	} finally {
		sb.cleanup();
	}
});

test("F: damage in a rotated segment and an unreadable segment are reported without secrets", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "Encargo con rotación dañada" }).task!;
		store.appendEvent(task.id, "instruction", { text: "dos" });
		store.appendEvent(task.id, "instruction", { text: "tres" });
		const active = join(store.dir, `${task.id}.events.jsonl`);
		const rotated = `${active}.1`;
		renameSync(active, rotated);
		const lines = readFileSync(rotated, "utf8").split("\n").filter(Boolean);
		lines[1] = `{"seq":2,"at":"${AT}","taskId":"${task.id}","type":"instruction","data":{"text":"SECRETO_NO_IMPRIMIR`;
		writeFileSync(rotated, lines.join("\n") + "\n", "utf8");
		store.appendEvent(task.id, "instruction", { text: "cuatro" });
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.deepEqual(reopened.readEvents(task.id).map((event) => event.seq), [1, 3, 4]);
		const warnings = reopened.lastWarnings().join("\n");
		assert.match(warnings, /events\.jsonl\.1/);
		assert.ok(!warnings.includes("SECRETO_NO_IMPRIMIR"), "line content is never printed");
		const detail = reopened.readTaskDetail(task.id, { section: "events" });
		assert.match(detail, /events\.jsonl\.1/);
		assert.match(detail, /entre #1 y #3/);
		assert.ok(!detail.includes("SECRETO_NO_IMPRIMIR"));
		const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!;
		assert.equal(packet.completeness.status, "incomplete");
		assert.ok(packet.completeness.gaps.some((gap) => gap.includes("2")));

		mkdirSync(join(store.dir, `${task.id}.events.jsonl.2`));
		const unreadable = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.doesNotThrow(() => unreadable.readEvents(task.id));
		assert.doesNotThrow(() => unreadable.readTaskDetail(task.id, { section: "events" }));
		assert.ok(unreadable.lastWarnings().some((warning) => /events\.jsonl\.2/.test(warning) && /unreadable|leer/i.test(warning)), unreadable.lastWarnings().join("\n"));
	} finally {
		sb.cleanup();
	}
});

test("F: repeated seq numbers from old versions are tolerated without a gap", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "Colisión heredada" }).task!;
		store.appendEvent(task.id, "instruction", { text: "primera" });
		appendFileSync(join(store.dir, `${task.id}.events.jsonl`), eventLine(task.id, 2, "instruction", { text: "segunda" }), "utf8");
		rmSync(join(store.dir, "checkpoint.json"));
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.deepEqual(reopened.getTask(task.id)!.instructions, ["primera", "segunda"]);
		assert.deepEqual(reopened.readEvents(task.id).map((event) => event.seq), [1, 2, 2]);
		assert.ok(!reopened.lastWarnings().some((warning) => /incomplete|faltan|missing/i.test(warning)));
		const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!;
		assert.equal(packet.completeness.status, "complete");
		assert.deepEqual(packet.completeness.gaps, []);
		const next = reopened.appendEvent(task.id, "instruction", { text: "tercera" });
		assert.equal(next.seq, 3);
	} finally {
		sb.cleanup();
	}
});

test("F: a damaged number as big as it likes is said as a range and does not hang the reader", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "Número enorme" }).task!;
		appendFileSync(join(store.dir, `${task.id}.events.jsonl`), eventLine(task.id, 9_000_000_000_000, "instruction", { text: "lejana" }), "utf8");
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!;
		assert.equal(packet.completeness.status, "incomplete");
		assert.ok(packet.completeness.gaps.some((gap) => gap.includes("#2-#8999999999999")), packet.completeness.gaps.join("\n"));
	} finally {
		sb.cleanup();
	}
});

test("E: after a damaged checkpoint the late result of an agent does not choose the task, and the user does", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const a = store.startTask({ brief: "Tarea abierta A" }).task!;
		const b = store.startTask({ brief: "Tarea abierta B" }).task!;
		writeFileSync(join(store.dir, "checkpoint.json"), "{corrupt-json", "utf8");
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const late = { op: { id: "late", label: "explore-1", kind: "agent", safety: "readonly", state: "completed", startedAt: AT, updatedAt: AT } };
		assert.equal(reopened.appendEvent(a.id, "op_update", late).ok, true);
		assert.equal(reopened.appendEvent(a.id, "spend", { input: 1 }).ok, true);
		assert.equal(reopened.activeTask(), null);
		assert.equal(reopened.getTask(a.id)!.operations.length, 1);
		assert.equal(reopened.appendEvent(b.id, "instruction", { text: "sigue con B" }).ok, true);
		assert.equal(reopened.activeTask()?.id, b.id);
	} finally {
		sb.cleanup();
	}
});

test("F: a process that already read the log does not repeat a number after another one rotated it and died", () => {
	const sb = makeSandbox();
	try {
		const a = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const id = a.startTask({ brief: "Dos procesos" }).task!.id;
		assert.equal(a.appendEvent(id, "instruction", { text: "uno" }).seq, 2);
		const log = join(a.dir, `${id}.events.jsonl`);
		appendFileSync(log, eventLine(id, 3, "instruction", { text: "del otro proceso" }), "utf8");
		renameSync(log, `${log}.1`);
		writeFileSync(log, '{"seq":4,"cort', "utf8");
		assert.equal(a.appendEvent(id, "instruction", { text: "dos" }).seq, 4);
		assert.deepEqual(a.getTask(id)!.instructions, ["uno", "del otro proceso", "dos"]);
	} finally {
		sb.cleanup();
	}
});

test("E: wrong optional fields and a lost activeTaskId are damage: nothing throws and the original is kept", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const fingerprint = fingerprintOf(sb.workDir);
		const id = store.startTask({ brief: "Campos opcionales", constraints: ["no publicar"], fingerprint }).task!.id;
		const file = join(store.dir, "checkpoint.json");
		const damage = (change: (saved: { activeTaskId?: unknown; tasks: { constraintItems: Record<string, unknown>[] }[] }) => void): PodaTaskStore => {
			const saved = JSON.parse(readFileSync(file, "utf8"));
			change(saved);
			writeFileSync(file, JSON.stringify(saved), "utf8");
			return filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		};
		const odd = damage((saved) => Object.assign(saved.tasks[0]!.constraintItems[0]!, { state: "revoked", revokedBy: 42 }));
		assert.ok(odd.buildRecoveryPacket(id, { mode: "poda", currentFingerprint: fingerprint }));
		assert.deepEqual(odd.getTask(id)!.constraints, ["no publicar"]);
		assert.deepEqual(odd.getTask(id)!.fingerprint, fingerprint, "the log has it too");
		assert.equal(odd.appendEvent(id, "instruction", { text: "sigue" }).ok, true);
		const without = damage((saved) => void delete saved.activeTaskId);
		assert.equal(without.activeTask(), null);
		assert.match(without.lastWarnings().join("\n"), /activeTaskId/);
		assert.equal(without.appendEvent(id, "instruction", { text: "otra vez" }).ok, true);
		assert.equal(readdirSync(store.dir).filter((name) => name.startsWith("checkpoint.json.corrupt-")).length, 2);
		const empty = damage((saved) => void (saved.activeTaskId = ""));
		assert.equal(empty.activeTask(), null);
		assert.match(empty.lastWarnings().join("\n"), /activeTaskId/);
		assert.equal(empty.appendEvent(id, "instruction", { text: "con el vacío" }).ok, true);
		assert.equal(readdirSync(store.dir).filter((name) => name.startsWith("checkpoint.json.corrupt-")).length, 3);
		assert.equal(empty.activeTask()?.id, id, "what the user says puts it in use again");
	} finally {
		sb.cleanup();
	}
});

test("D: a later edit of the same file is found in the log also when the checkpoint no longer has it", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const id = store.startTask({ brief: "Dos ediciones" }).task!.id;
		const [x, y] = ["x\n", "y\n"].map((text) => hashTaskContent(Buffer.from(text))) as [string, string];
		writeFileSync(join(sb.workDir, "a.txt"), "y\n");
		const op = (name: string, state: string, more: object = {}) => store.appendEvent(id, "op_update", { op: { id: name, label: name, kind: "edit", safety: "never", state, startedAt: AT, updatedAt: AT, ...more } });
		const effect = { file: "a.txt", before: x, after: y };
		op("cut", "started", { effect });
		op("later", "completed", { effect });
		for (let i = 0; i < MAX_CHECKPOINT_OPS; i++) op(`other-${i}`, "completed");
		assert.ok(!store.getTask(id)!.operations.some((one) => one.id === "later"));
		const found = store.buildRecoveryPacket(id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!.reconciledOps.find((one) => one.opId === "cut")!;
		assert.deepEqual([found.status, found.resolvedState], ["needs_decision", "unknown"]);
		assert.match(found.reason, /later operation later/);

		// One that came and went while the first was still open, which only afterwards was said to be uncertain.
		const crossed = store.startTask({ brief: "Dos ediciones cruzadas" }).task!.id;
		const say = (name: string, state: string) => store.appendEvent(crossed, "op_update", { op: { id: name, label: name, kind: "edit", safety: "never", state, startedAt: AT, updatedAt: AT, effect } });
		say("open", "started");
		say("between", "completed");
		say("open", "unknown");
		const open = store.buildRecoveryPacket(crossed, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!.reconciledOps.find((one) => one.opId === "open")!;
		assert.deepEqual([open.status, open.resolvedState], ["needs_decision", "unknown"]);
	} finally {
		sb.cleanup();
	}
});

test("F: nothing is written while the end of the log cannot be read, and its numbers are not used again", () => {
	const sb = makeSandbox();
	try {
		let blocked = "";
		const readFile = (path: string): string => {
			if (path === blocked) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
			return readFileSync(path, "utf8");
		};
		const id = filePodaTaskStore(sb.workDir, { root: sb.memRoot }).startTask({ brief: "Final ilegible" }).task!.id;
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot, readFile });
		const log = join(store.dir, `${id}.events.jsonl`);
		renameSync(log, `${log}.1`);
		const other = eventLine(id, 2, "instruction", { text: "de un proceso que murió antes del checkpoint" });
		writeFileSync(log, other, "utf8");
		// It cannot be read, but it can be written: only the check keeps number 2 from being given twice.
		blocked = log;
		const refused = store.appendEvent(id, "instruction", { text: "no se sabe el número" });
		assert.equal(readFileSync(log, "utf8"), other);
		assert.deepEqual([refused.ok, refused.logged], [false, false]);
		assert.match(refused.error ?? "", /cannot be read now/);
		// Nor when an earlier version left its copy of the first event, which is not after the end.
		const pinned = join(store.dir, `${id}.pinned.jsonl`);
		writeFileSync(pinned, readFileSync(`${log}.1`, "utf8"), "utf8");
		assert.equal(store.appendEvent(id, "instruction", { text: "tampoco con la copia" }).ok, false);
		assert.equal(readFileSync(log, "utf8"), other);
		blocked = "";
		assert.equal(store.appendEvent(id, "instruction", { text: "ahora sí" }).seq, 3);
		const again = store.startTask({ id, brief: "La misma otra vez" });
		assert.deepEqual([again.write.ok, again.write.logged], [false, false]);
		assert.equal(store.readEvents(id).filter((event) => event.seq === 1).length, 1);
	} finally {
		sb.cleanup();
	}
});

test("D: a file too big to compare whole is never said to be edited already", () => {
	const big = "70000000:aaaaaaaaaaaaaaaa:truncated64m";
	const op: TaskOperation = { id: "big", label: "edit big.log", kind: "edit", safety: "never", state: "started", startedAt: AT, updatedAt: AT, effect: { file: "big.log", before: big, after: big } };
	const result = reconcileOperation(op, [], { readFileState: () => big });
	assert.deepEqual([result.status, result.resolvedState, result.canRetry], ["needs_decision", "unknown", false]);
});

test("E/conversation: a task that cannot be read for a moment is still the one in use, and no other is opened", async () => {
	const sb = makeSandbox();
	try {
		let busy = false;
		const store = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			readFile: (path) => {
				if (busy) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
				return readFileSync(path, "utf8");
			},
		});
		const h = makeConversation(sb.workDir, sb.memRoot, store);
		const say = async (text: string): Promise<void> => {
			h.conv.paste(text);
			h.conv.press(undefined, { name: "return" });
			for (let i = 0; i < 30; i++) await new Promise((done) => setImmediate(done));
		};
		await say("Revisa el módulo de pagos");
		const id = store.activeTask()!.id;
		busy = true;
		const first = h.sent.length;
		await say("sigue con lo mismo");
		// What it forbids could not be kept, nor a permission for one time ended: it waits in the editor.
		assert.equal(h.sent.length, first);
		assert.ok(h.getChat().entries.some((entry) => /ahora mismo no puedo leer la tarea/.test(entry.text)));
		assert.equal(h.getChat().editor.text, "sigue con lo mismo");
		busy = false;
		await say("");
		assert.equal(h.sent.length, first + 1);
		await say("y termina el resumen");
		assert.deepEqual(store.listTasks().map((task) => task.id), [id]);
		assert.ok(store.getTask(id)!.instructions.includes("y termina el resumen"));

		// Resumed and not given to the CLI yet: without its restrictions the message does not leave.
		const before = h.sent.length;
		(h.conv as unknown as { pendingRecoveryTaskId: string }).pendingRecoveryTaskId = id;
		busy = true;
		await say("continúa la recuperación");
		assert.equal(h.sent.length, before);
		assert.ok(h.getChat().entries.some((entry) => /No envío el mensaje todavía/.test(entry.text)));
	} finally {
		sb.cleanup();
	}
});

test("E/conversation: initialChat adds a short Spanish system entry when lastWarnings has warnings and survives a failing reader", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		store.startTask({ brief: "Tarea con checkpoint roto" });
		writeFileSync(join(store.dir, "checkpoint.json"), "{broken-again", "utf8");
		const h = makeConversation(sb.workDir, sb.memRoot, store);
		const entries = h.getChat().entries;
		assert.ok(entries.some((entry) => entry.kind === "system" && /aviso|historial|problema/i.test(entry.text) && /revis/i.test(entry.text)), entries.map((entry) => entry.text).join("\n"));
		const failing = { ...store, lastWarnings: () => { throw new Error("reader failed"); } } as PodaTaskStore;
		assert.doesNotThrow(() => makeConversation(sb.workDir, sb.memRoot, failing));
		assert.ok(makeConversation(sb.workDir, sb.memRoot, failing).getChat().entries.length > 0);
	} finally {
		sb.cleanup();
	}
});

const waitFor = async (check: () => boolean, timeoutMs = 12_000): Promise<boolean> => {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return check();
};

test("P02: a live lock owner is not stolen past the injected threshold, and the waiter proceeds after release", async (t) => {
	const sb = makeSandbox();
	const recoveryUrl = new URL("../src/poda/terminal/task-recovery.js", import.meta.url).href;
	const dir = join(sb.root, "lock-live");
	mkdirSync(dir, { recursive: true });
	const ready = join(sb.root, "lock-live.ready");
	const done = join(sb.root, "lock-live.done");
	const script = join(sb.root, "lock-live.mjs");
	writeFileSync(script, [
		`import { filePodaTaskStore } from ${JSON.stringify(recoveryUrl)};`,
		`import { writeFileSync } from "node:fs";`,
		`let held = false;`,
		`const store = filePodaTaskStore(${JSON.stringify(dir)}, { root: ${JSON.stringify(sb.memRoot)}, lockStaleMs: 150, lockWaitMs: 100, writeFile: (path, content) => { if (!held) { held = true; writeFileSync(${JSON.stringify(ready)}, String(process.pid)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); } writeFileSync(path, content, "utf8"); } });`,
		`const { task } = store.startTask({ brief: "live owner", id: "live-task" });`,
		`if (!task) process.exit(3);`,
		`writeFileSync(${JSON.stringify(done)}, "done");`,
	].join("\n"));
	const child = spawn(process.execPath, [script], { cwd: dir, windowsHide: true, stdio: "ignore", env: { ...process.env } });
	const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
	t.after(() => { if (child.exitCode === null) child.kill(); });
	try {
		assert.equal(await waitFor(() => existsSync(ready)), true, "child took the lock");
		const store = filePodaTaskStore(dir, { root: sb.memRoot });
		const lockPath = join(store.dir, "tasks.lock");
		const before = readFileSync(lockPath, "utf8");
		await new Promise((resolve) => setTimeout(resolve, 220));
		const waiter = filePodaTaskStore(dir, { root: sb.memRoot, lockStaleMs: 150, lockWaitMs: 350 } as unknown as PodaTaskStoreOptions);
		const blocked = waiter.appendEvent("live-task", "instruction", { text: "from parent" });
		assert.equal(blocked.ok, false);
		assert.match(blocked.error ?? "", /busy/i);
		assert.equal(readFileSync(lockPath, "utf8"), before, "the live owner keeps its lock");
		assert.equal(await exited, 0);
		assert.ok(existsSync(done));
		const after = store.appendEvent("live-task", "instruction", { text: "after release" });
		assert.equal(after.ok, true, after.error);
		assert.ok(store.getTask("live-task")!.instructions.includes("after release"));
	} finally {
		if (child.exitCode === null) child.kill();
		await exited.catch(() => null);
		sb.cleanup();
	}
});

test("P02: with the real threshold a live owner holding over 10 s is not stolen", { timeout: 30_000 }, async (t) => {
	const sb = makeSandbox();
	const recoveryUrl = new URL("../src/poda/terminal/task-recovery.js", import.meta.url).href;
	const dir = join(sb.root, "lock-real");
	mkdirSync(dir, { recursive: true });
	const ready = join(sb.root, "lock-real.ready");
	const script = join(sb.root, "lock-real.mjs");
	writeFileSync(script, [
		`import { filePodaTaskStore } from ${JSON.stringify(recoveryUrl)};`,
		`import { writeFileSync } from "node:fs";`,
		`let held = false;`,
		`const store = filePodaTaskStore(${JSON.stringify(dir)}, { root: ${JSON.stringify(sb.memRoot)}, writeFile: (path, content) => { if (!held) { held = true; writeFileSync(${JSON.stringify(ready)}, String(process.pid)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); } writeFileSync(path, content, "utf8"); } });`,
		`const { task } = store.startTask({ brief: "real live owner", id: "real-live-task" });`,
		`if (!task) process.exit(3);`,
	].join("\n"));
	const child = spawn(process.execPath, [script], { cwd: dir, windowsHide: true, stdio: "ignore", env: { ...process.env } });
	const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
	t.after(() => { if (child.exitCode === null) child.kill(); });
	try {
		assert.equal(await waitFor(() => existsSync(ready)), true, "child took the lock");
		const store = filePodaTaskStore(dir, { root: sb.memRoot });
		const lockPath = join(store.dir, "tasks.lock");
		const before = readFileSync(lockPath, "utf8");
		assert.equal(await waitFor(() => Date.now() - statSync(lockPath).mtimeMs > 10_200, 15_000), true, "lock is older than the real threshold");
		const blocked = store.appendEvent("real-live-task", "instruction", { text: "while held" });
		assert.equal(blocked.ok, false);
		assert.match(blocked.error ?? "", /busy/i);
		assert.equal(readFileSync(lockPath, "utf8"), before, "the live owner still has its lock after 10 s");
		assert.equal(await exited, 0);
		const after = store.appendEvent("real-live-task", "instruction", { text: "after real release" });
		assert.equal(after.ok, true, after.error);
	} finally {
		if (child.exitCode === null) child.kill();
		await exited.catch(() => null);
		sb.cleanup();
	}
});

test("P02: the lock of a dead process is recovered", async (t) => {
	const sb = makeSandbox();
	const recoveryUrl = new URL("../src/poda/terminal/task-recovery.js", import.meta.url).href;
	const dir = join(sb.root, "lock-dead");
	mkdirSync(dir, { recursive: true });
	const script = join(sb.root, "lock-dead.mjs");
	writeFileSync(script, [
		`import { filePodaTaskStore } from ${JSON.stringify(recoveryUrl)};`,
		`import { appendFileSync } from "node:fs";`,
		`const store = filePodaTaskStore(${JSON.stringify(dir)}, { root: ${JSON.stringify(sb.memRoot)}, appendFile: (path, content) => { appendFileSync(path, content, "utf8"); process.exit(15); } });`,
		`store.startTask({ brief: "dead owner", id: "dead-task" });`,
	].join("\n"));
	const run = spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8", windowsHide: true, env: { ...process.env } });
	assert.equal(run.status, 15, run.stderr);
	const store = filePodaTaskStore(dir, { root: sb.memRoot });
	const lockPath = join(store.dir, "tasks.lock");
	assert.ok(existsSync(lockPath));
	const old = new Date(Date.now() - 60_000);
	utimesSync(lockPath, old, old);
	const next = store.appendEvent("dead-task", "instruction", { text: "recovered from dead owner" });
	assert.equal(next.ok, true, next.error);
	assert.equal(existsSync(lockPath), false);
	assert.ok(store.getTask("dead-task")!.instructions.includes("recovered from dead owner"));
	sb.cleanup();
});

test("P02: a new lock created in the deletion window is returned, not deleted", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "lock race" }).task!;
		const lockPath = join(store.dir, "tasks.lock");
		const old = new Date(Date.now() - 60_000);
		writeFileSync(lockPath, "999999:old-owner", "utf8");
		utimesSync(lockPath, old, old);
		const fresh = `${process.pid}:new-owner`;
		let replaced = false;
		const racer = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			lockStaleMs: 50,
			lockWaitMs: 150,
			lockBeforeTakeover: () => {
				if (replaced) return;
				replaced = true;
				writeFileSync(lockPath, fresh, "utf8");
				const now = new Date();
				utimesSync(lockPath, now, now);
			},
		} as unknown as PodaTaskStoreOptions);
		const result = racer.appendEvent(task.id, "instruction", { text: "must not steal new lock" });
		assert.equal(replaced, true, "the takeover window was exercised");
		assert.equal(result.ok, false);
		assert.match(result.error ?? "", /busy/i);
		assert.equal(readFileSync(lockPath, "utf8"), fresh, "the new lock is preserved");
	} finally {
		sb.cleanup();
	}
});

test("P02: an empty or unreadable lock is treated cautiously and release only removes its own", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "cautious lock" }).task!;
		const lockPath = join(store.dir, "tasks.lock");
		const old = new Date(Date.now() - 60_000);
		writeFileSync(lockPath, "", "utf8");
		utimesSync(lockPath, old, old);
		const cautious = filePodaTaskStore(sb.workDir, { root: sb.memRoot, lockStaleMs: 50, lockWaitMs: 120 } as unknown as PodaTaskStoreOptions);
		const empty = cautious.appendEvent(task.id, "instruction", { text: "not with an empty lock" });
		assert.equal(empty.ok, false);
		assert.match(empty.error ?? "", /busy/i);
		assert.equal(existsSync(lockPath), true);
		assert.equal(readFileSync(lockPath, "utf8"), "");
		rmSync(lockPath, { force: true });

		mkdirSync(lockPath);
		utimesSync(lockPath, old, old);
		const dirLock = cautious.appendEvent(task.id, "instruction", { text: "not with an unreadable lock" });
		assert.equal(dirLock.ok, false);
		assert.equal(statSync(lockPath).isDirectory(), true);
		rmSync(lockPath, { recursive: true, force: true });

		let swapped = false;
		const owner = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			writeFile: (path, content) => {
				if (!swapped && path.includes("checkpoint.json")) {
					swapped = true;
					writeFileSync(lockPath, "other:owner", "utf8");
				}
				writeFileSync(path, content, "utf8");
			},
		});
		const done = owner.appendEvent(task.id, "instruction", { text: "release leaves another owner" });
		assert.equal(done.ok, true, done.error);
		assert.equal(readFileSync(lockPath, "utf8"), "other:owner", "release does not remove a lock that is not its own");
	} finally {
		sb.cleanup();
	}
});

interface ContinuationInfoLike {
	readonly taskId: string;
	readonly blocked: boolean;
	readonly reason: string | null;
	readonly logPath: string;
	readonly briefPath: string;
	readonly briefReadable: boolean;
	readonly constraintsReadable: boolean;
	readonly uncertainOperations: number;
	readonly revokedAuthorizations: number;
}

interface ContinuationApi {
	continuationInfo(taskId: string): ContinuationInfoLike;
	continueTask(taskId: string): { readonly task: { readonly id: string; readonly parentTaskId?: string; readonly constraints: readonly string[] } | null; readonly write: { readonly ok: boolean; readonly logged?: boolean; readonly skipped?: boolean; readonly error?: string }; readonly warnings: readonly string[] };
}

const continuationApi = (store: PodaTaskStore): ContinuationApi => store as unknown as ContinuationApi;

test("P11: explicit continuation from a permanently unreadable log creates a new linked task with readable state and leaves originals intact", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const brief = "Encargo original del informe\nPROHIBIDO: hacer commits sin permiso";
		const source = store.startTask({ brief, constraints: ["No publicar sin permiso"] }).task!;
		store.appendEvent(source.id, "authorization", { authorization: { id: "auth-active", scope: "github:https://example.com/repo", grantedAt: AT } });
		store.appendEvent(source.id, "authorization", { authorization: { id: "auth-revoked", scope: "github:https://example.com/private", grantedAt: AT } });
		store.appendEvent(source.id, "authorization_revoked", { id: "auth-revoked" });
		store.appendEvent(source.id, "op_update", { op: { id: "op-uncertain", label: "publicar", kind: "publish", safety: "never", state: "unknown", startedAt: AT, updatedAt: AT } });
		store.appendEvent(source.id, "op_update", { op: { id: "op-done", label: "leer", kind: "read", safety: "readonly", state: "completed", startedAt: AT, updatedAt: AT } });
		const activeLog = join(store.dir, `${source.id}.events.jsonl`);
		const rotatedLog = `${activeLog}.1`;
		renameSync(activeLog, rotatedLog);
		writeFileSync(activeLog, eventLine(source.id, 7, "instruction", { text: "evento posterior ilegible" }), "utf8");
		const briefPath = join(store.dir, `${source.id}.brief.txt`);
		const briefBefore = readFileSync(briefPath, "utf8");
		const rotatedBefore = readFileSync(rotatedLog, "utf8");
		const activeBefore = readFileSync(activeLog, "utf8");
		const blocked = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			readFile: (path) => {
				if (path === activeLog) throw Object.assign(new Error("EBUSY: permanently locked"), { code: "EBUSY" });
				return readFileSync(path, "utf8");
			},
		});
		assert.equal(blocked.appendEvent(source.id, "instruction", { text: "no se puede escribir" }).ok, false);
		const api = continuationApi(blocked);
		const info = api.continuationInfo(source.id);
		assert.equal(info.blocked, true);
		assert.equal(info.logPath, activeLog);
		assert.equal(info.briefPath, briefPath);
		assert.equal(info.briefReadable, true);
		assert.equal(info.constraintsReadable, true);
		assert.equal(info.uncertainOperations, 1);
		assert.equal(info.revokedAuthorizations, 1);

		const created = api.continueTask(source.id);
		assert.ok(created.task, JSON.stringify(created.write));
		assert.notEqual(created.task!.id, source.id);
		assert.equal(created.write.ok, true);
		assert.equal(created.task!.parentTaskId, source.id);
		assert.ok(created.task!.constraints.includes("No publicar sin permiso"));
		// What was in the end that cannot be read may have been a restriction, or the end of a permission.
		assert.match(created.warnings.join("\n"), /le faltan partes/);
		assert.match(created.warnings.join("\n"), /auth-active .*sin conceder/);
		assert.ok(blocked.getTask(created.task!.id)!.authorizations.find((one) => one.id === "auth-active")?.revokedAt, "a permission that may have been withdrawn there is asked for again");
		const packet = blocked.buildRecoveryPacket(source.id, { currentFingerprint: fingerprintOf(sb.workDir), mode: "poda" })!;
		assert.match(packet.text, /^Context: INCOMPLETE .*the end of the history could not be read/m);
		assert.ok(packet.visibleToUser.some((line) => /no se pudo leer el final del historial/.test(line)), packet.visibleToUser.join("\n"));
		assert.equal(readFileSync(briefPath, "utf8"), briefBefore, "original brief is untouched");
		assert.equal(readFileSync(rotatedLog, "utf8"), rotatedBefore, "rotated log is untouched");
		assert.equal(readFileSync(activeLog, "utf8"), activeBefore, "active log is untouched");

		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const next = reopened.getTask(created.task!.id)!;
		assert.equal(next.parentTaskId, source.id);
		assert.equal(reopened.readFullBrief(next.id), brief);
		assert.ok(next.constraints.includes("No publicar sin permiso"));
		assert.ok(next.constraints.includes("PROHIBIDO: hacer commits sin permiso"));
		const revoked = next.authorizations.find((one) => one.id === "auth-revoked")!;
		assert.ok(revoked.revokedAt, "revoked permission stays revoked");
		const uncertain = next.operations.find((one) => one.id === "op-uncertain")!;
		assert.equal(uncertain.state, "unknown");
		assert.equal(uncertain.outcome, undefined);
		assert.match(uncertain.note ?? "", /incierta|continuaci/i);
		assert.equal(next.operations.find((one) => one.id === "op-done")?.state, "completed");
		const original = reopened.getTask(source.id)!;
		assert.equal(original.operations.find((one) => one.id === "op-uncertain")!.state, "unknown", "source operation is not resumed or marked done");
	} finally {
		sb.cleanup();
	}
});

test("P11: continuation says clearly when the brief or constraints could not be read", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const source = store.startTask({ brief: "Encargo que se perdió", constraints: ["Restricción que sí consta"] }).task!;
		const activeLog = join(store.dir, `${source.id}.events.jsonl`);
		writeFileSync(activeLog, "contenido ilegible\n", "utf8");
		rmSync(join(store.dir, `${source.id}.brief.txt`), { force: true });
		const blocked = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			readFile: (path) => {
				if (path === activeLog) throw Object.assign(new Error("EBUSY: permanently locked"), { code: "EBUSY" });
				return readFileSync(path, "utf8");
			},
		});
		const api = continuationApi(blocked);
		const info = api.continuationInfo(source.id);
		assert.equal(info.briefReadable, false);
		assert.equal(info.constraintsReadable, false);
		const created = api.continueTask(source.id);
		assert.ok(created.task);
		const warnings = created.warnings.join("\n");
		assert.match(warnings, /encargo/i);
		assert.match(warnings, /restricciones|inicio/i);
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		assert.ok(reopened.getTask(created.task!.id)!.constraints.includes("Restricción que sí consta"));
	} finally {
		sb.cleanup();
	}
});

test("P11/conversation: the task menu explains the unreadable log and only an explicit choice creates the continuation", async () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const source = store.startTask({ brief: "Encargo del historial roto\nPROHIBIDO: borrar archivos" }).task!;
		store.appendEvent(source.id, "authorization", { authorization: { id: "auth-rev", scope: "github:https://example.com/x", grantedAt: AT } });
		store.appendEvent(source.id, "authorization_revoked", { id: "auth-rev" });
		store.appendEvent(source.id, "op_update", { op: { id: "op-unknown", label: "publicar", kind: "publish", safety: "never", state: "unknown", startedAt: AT, updatedAt: AT } });
		const activeLog = join(store.dir, `${source.id}.events.jsonl`);
		renameSync(activeLog, `${activeLog}.1`);
		writeFileSync(activeLog, eventLine(source.id, 4, "instruction", { text: "evento posterior" }), "utf8");
		const briefPath = join(store.dir, `${source.id}.brief.txt`);
		const briefBefore = readFileSync(briefPath, "utf8");
		const rotatedBefore = readFileSync(`${activeLog}.1`, "utf8");
		const activeBefore = readFileSync(activeLog, "utf8");
		const blocked = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			readFile: (path) => {
				if (path === activeLog) throw Object.assign(new Error("EBUSY: permanently locked"), { code: "EBUSY" });
				return readFileSync(path, "utf8");
			},
		});
		const h = makeConversation(sb.workDir, sb.memRoot, blocked);
		const flush = async (ticks = 20) => { for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve)); };
		const press = async (name: string) => { h.conv.press(undefined, { name }); await flush(); };
		h.conv.paste("/resumen");
		h.conv.press(undefined, { name: "return" });
		await flush();
		await press("tab");
		const sessions = h.getChat().picker!;
		assert.equal(sessions.kind, "sessions");
		const taskIndex = sessions.items.findIndex((item) => item.id === `__task:${source.id}`);
		assert.ok(taskIndex >= 0, sessions.items.map((item) => item.id).join(","));
		h.setChat({ picker: { ...sessions, index: taskIndex } });
		await press("return");
		const notice = h.getChat().entries.at(-1)!.text;
		assert.match(notice, /final del historial/i);
		assert.ok(notice.includes(activeLog), "the user is told where the original file is");
		assert.match(notice, /tarea nueva de continuación/i);
		const actions = h.getChat().picker!;
		assert.equal(actions.kind, "task-actions");
		assert.equal(blocked.listTasks().length, 1, "nothing is created automatically");
		const continuationIndex = actions.items.findIndex((item) => item.id === "continuation");
		assert.ok(continuationIndex >= 0, actions.items.map((item) => item.id).join(","));
		h.setChat({ picker: { ...actions, index: continuationIndex } });
		await press("return");
		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const tasks = reopened.listTasks();
		assert.equal(tasks.length, 2);
		const created = tasks.find((task) => task.id !== source.id)!;
		assert.equal(created.parentTaskId, source.id);
		const uncertain = created.operations.find((one) => one.id === "op-unknown")!;
		assert.equal(uncertain.state, "unknown");
		assert.ok(created.authorizations.find((one) => one.id === "auth-rev")?.revokedAt);
		assert.equal(readFileSync(briefPath, "utf8"), briefBefore);
		assert.equal(readFileSync(`${activeLog}.1`, "utf8"), rotatedBefore);
		assert.equal(readFileSync(activeLog, "utf8"), activeBefore);
		const said = h.getChat().entries.map((entry) => entry.text).join("\n");
		assert.ok(said.includes(created.id));
		assert.ok(said.includes(activeLog));
		assert.match(said, /Archivos originales/i);
		assert.equal((h.conv as unknown as { activeTaskId: string | null }).activeTaskId, created.id);
	} finally {
		sb.cleanup();
	}
});

test("extra a: a message leaving without its pending packet keeps manos off and causes no effect", async () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const h = makeConversation(sb.workDir, sb.memRoot, store);
		const flush = async (ticks = 30) => { for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve)); };
		const say = async (text: string) => { h.conv.paste(text); h.conv.press(undefined, { name: "return" }); await flush(); };
		writeFileSync(join(sb.workDir, "a.txt"), "original\n", "utf8");
		await say("Revisa el módulo de pagos");
		const id = store.activeTask()!.id;
		const conv = h.conv as unknown as { pendingRecoveryTaskId: string | null; prepareTaskPacket: () => null };
		conv.pendingRecoveryTaskId = id;
		conv.prepareTaskPacket = () => null;
		const before = h.sentParams.length;
		await say("continúa con lo mismo");
		assert.equal(h.sentParams.length, before + 1, "the message left");
		assert.equal(h.sentParams.at(-1)!.manos, false, "manos is off without a valid packet");
		assert.equal(h.sentParams.at(-1)!.taskId, undefined, "without a task to record it in, idu_do refuses an agent that writes");
		assert.equal(h.sentParams.at(-1)!.text, "continúa con lo mismo");
		assert.equal(readFileSync(join(sb.workDir, "a.txt"), "utf8"), "original\n");
		assert.ok(h.getChat().entries.some((entry) => /No pude leer el estado guardado/.test(entry.text)));
	} finally {
		sb.cleanup();
	}
});

test("R1: a lock release that fails is retried, and a fresh lock of this same process is taken as abandoned when asked again", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const task = store.startTask({ brief: "lock retry" }).task!;
		const lockPath = join(store.dir, "tasks.lock");
		let attempts = 0;
		let fail = true;
		const flaky = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			lockWaitMs: 1_500,
			lockStaleMs: 60_000,
			renameFile: (from, to) => {
				if (from.includes("tasks.lock")) {
					attempts += 1;
					if (fail) throw Object.assign(new Error("EPERM: antivirus has the lock open"), { code: "EPERM" });
				}
				renameSync(from, to);
			},
		});
		const first = flaky.appendEvent(task.id, "instruction", { text: "uno" });
		assert.equal(first.ok, true, first.error);
		assert.equal(existsSync(lockPath), true, "a failed release leaves the lock behind");
		assert.match(readFileSync(lockPath, "utf8"), new RegExp(`^${process.pid}:`));
		assert.ok(attempts >= 2, `release retried only ${attempts} time(s)`);
		fail = false;
		const started = Date.now();
		const second = flaky.appendEvent(task.id, "instruction", { text: "dos" });
		assert.equal(second.ok, true, second.error);
		assert.ok(Date.now() - started < 1_000, "the lock of this same process is treated as abandoned without waiting 10 s");
		assert.equal(existsSync(lockPath), false, "the lock is gone after a successful release");
		assert.deepEqual(filePodaTaskStore(sb.workDir, { root: sb.memRoot }).getTask(task.id)!.instructions, ["uno", "dos"]);

		let transient = 0;
		const retrying = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			renameFile: (from, to) => {
				if (from.includes("tasks.lock") && ++transient <= 2) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
				renameSync(from, to);
			},
		});
		const third = retrying.appendEvent(task.id, "instruction", { text: "tres" });
		assert.equal(third.ok, true, third.error);
		assert.ok(transient >= 3, "release renamed after retrying");
		assert.equal(existsSync(lockPath), false);
	} finally {
		sb.cleanup();
	}
});

const RELAY_AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "explore-1", harness: "opencode", model: "m", effort: null, role: "Exploración", canWrite: false },
];

const agentReply = (slot: string, extra: Partial<PodaAgentReply> = {}): PodaAgentReply => ({
	ok: true,
	text: "ok",
	slot,
	harness: "opencode",
	model: "m",
	sessionId: "s-1",
	durationMs: 1,
	tokens: { input: 1, output: 1 },
	notes: [],
	...extra,
});

function countingAgents(onSend?: (slot: string) => void) {
	let starts = 0;
	const calls: Array<{ readonly cancel: () => void; readonly done: Promise<PodaAgentReply>; readonly resolve: (reply: PodaAgentReply) => void }> = [];
	const port: PodaAgentPort = {
		list: () => RELAY_AGENTS,
		send: (params) => {
			starts += 1;
			onSend?.(params.slot);
			let resolve!: (reply: PodaAgentReply) => void;
			const done = new Promise<PodaAgentReply>((res) => (resolve = res));
			const call = { cancel: () => resolve(agentReply(params.slot, { ok: false, text: "Cancelado.", stoppedBy: "user", sessionId: null })), done, resolve };
			calls.push(call);
			return call;
		},
	};
	return { port, starts: () => starts, calls };
}

test("R2: a stop of an @agent that was not confirmed stays uncertain, and one that another fleet lets write is recorded", async () => {
	const sb = makeSandbox();
	try {
		const tasks = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const agents = countingAgents();
		const port: PodaAgentPort = { ...agents.port, resolveProfile: ({ task }) => ({ canWrite: /crítico/.test(task), fleet: "critico" }) };
		const h = makeConversation(sb.workDir, sb.memRoot, tasks, port);
		const flush = async (ticks = 40) => { for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve)); };
		const say = async (text: string) => { h.conv.paste(text); h.conv.press(undefined, { name: "return" }); await flush(); };
		await say("Empieza la tarea");
		const id = tasks.activeTask()!.id;
		await say("@work-1 crea out.txt");
		agents.calls[0]!.resolve(agentReply("work-1", { ok: false, text: "No pude confirmar que se detuviera.", stop: "unconfirmed", outcome: "not_started", sessionId: null }));
		await flush();
		const op = tasks.getTask(id)!.operations.find((one) => one.kind === "agent")!;
		assert.equal(op.state, "unknown");
		assert.equal(op.outcome, undefined, "it may still start: it was not rejected");
		const rec = tasks.buildRecoveryPacket(id, { mode: "poda", currentFingerprint: fingerprintOf(sb.workDir) })!.reconciledOps.find((one) => one.opId === op.id)!;
		assert.equal(rec.canRetry, false);

		await say("@explore-1 mira el fichero");
		agents.calls[1]!.resolve(agentReply("explore-1"));
		await flush();
		assert.equal(tasks.getTask(id)!.operations.filter((one) => one.kind === "agent").length, 1, "one that only reads is not recorded as a writer");
		await say("@explore-1 mira lo crítico");
		assert.equal(tasks.getTask(id)!.operations.filter((one) => one.kind === "agent").at(-1)!.slot, "explore-1");
		// What was asked during its turn is done when it ends, not after another turn of the orchestrator.
		assert.equal(h.conv.transferOrchestrator({ cli: "claude", profile: "principal", model: "sonnet", effort: "high" }), "deferred");
		agents.calls[2]!.resolve(agentReply("explore-1"));
		await flush();
		assert.equal(h.getChat().orchestrator.model, "sonnet");
	} finally {
		sb.cleanup();
	}
});

test("R2: when the port does not say whether an @agent writes, it is treated as one that writes", async () => {
	const answers: ReadonlyArray<readonly [string, () => never | { error: string }]> = [
		["it answers with an error", () => ({ error: "flota ilegible" })],
		["it breaks", () => { throw new Error("flota ilegible"); }],
	];
	for (const [name, resolveProfile] of answers) {
		const sb = makeSandbox();
		try {
			const tasks = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
			const agents = countingAgents();
			const port = { ...agents.port, resolveProfile } as PodaAgentPort;
			const h = makeConversation(sb.workDir, sb.memRoot, tasks, port);
			const flush = async (ticks = 40) => { for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve)); };
			const say = async (text: string) => { h.conv.paste(text); h.conv.press(undefined, { name: "return" }); await flush(); };
			await say("Empieza la tarea");
			const id = tasks.activeTask()!.id;
			await say("@explore-1 mira el fichero");
			const op = tasks.getTask(id)!.operations.find((one) => one.kind === "agent");
			assert.ok(op, `${name}: recorded`);
			assert.equal(op.writes, true, name);
			for (const call of agents.calls) call.resolve(agentReply("explore-1"));
			await flush();
		} finally {
			sb.cleanup();
		}
	}
});

test("R2: direct @agent chat records a writing agent before starting it, refuses when it cannot be recorded, and closes it on success, failure or cancel", async (t) => {
	const sb = makeSandbox();
	try {
		const tasks = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const ideas: { readonly atSend: string | undefined }[] = [];
		const agents = countingAgents(() => {
			const task = tasks.activeTask();
			ideas.push({ atSend: task?.operations.find((op) => op.kind === "agent")?.state });
		});
		const h = makeConversation(sb.workDir, sb.memRoot, tasks, agents.port);
		const flush = async (ticks = 40) => { for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve)); };
		const say = async (text: string) => { h.conv.paste(text); h.conv.press(undefined, { name: "return" }); await flush(); };
		await say("Empieza la tarea");
		const id = tasks.activeTask()!.id;
		assert.ok(id);

		await say("@work-1 crea out.txt");
		assert.equal(agents.starts(), 1);
		assert.equal(ideas.at(-1)!.atSend, "started", "the start is logged before the agent is started");
		let op = tasks.getTask(id)!.operations.find((one) => one.kind === "agent")!;
		assert.equal(op.writes, true);
		assert.equal(op.state, "started");
		const first = agents.calls[0]! as unknown as { resolve: (reply: PodaAgentReply) => void };
		first.resolve(agentReply("work-1", { runId: "RUN-OK" }));
		await flush();
		op = tasks.getTask(id)!.operations.find((one) => one.kind === "agent")!;
		assert.equal(op.state, "completed");
		assert.equal(op.runId, "RUN-OK");

		await say("@work-1 intenta otra cosa");
		assert.equal(agents.starts(), 2);
		const second = agents.calls[1]! as unknown as { resolve: (reply: PodaAgentReply) => void };
		second.resolve(agentReply("work-1", { ok: false, text: "falló al escribir", sessionId: null, runId: "RUN-FAIL", outcome: "failed" }));
		await flush();
		const failed = tasks.getTask(id)!.operations.filter((one) => one.kind === "agent").at(-1)!;
		assert.equal(failed.state, "failed");

		await say("@work-1 tarea que cancelo");
		assert.equal(agents.starts(), 3);
		agents.calls[2]!.cancel();
		await flush();
		const cancelled = tasks.getTask(id)!.operations.filter((one) => one.kind === "agent").at(-1)!;
		assert.equal(cancelled.state, "cancelled");
	} finally {
		sb.cleanup();
	}
});

test("R2: a writing agent does not start if its start cannot be recorded; read-only agents still start; no active task refuses writers", async (t) => {
	const sb = makeSandbox();
	try {
		let refuse = false;
		const tasks = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			appendFile: (path, content) => {
				if (refuse && content.includes('"kind":"agent"')) throw new Error("log de tareas caído");
				appendFileSync(path, content, "utf8");
			},
		});
		const agents = countingAgents();
		const h = makeConversation(sb.workDir, sb.memRoot, tasks, agents.port);
		const flush = async (ticks = 40) => { for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve)); };
		const say = async (text: string) => { h.conv.paste(text); h.conv.press(undefined, { name: "return" }); await flush(); };
		await say("Empieza la tarea");
		refuse = true;
		await say("@work-1 crea out.txt");
		assert.equal(agents.starts(), 0, "writer must not start when its start is not logged");
		assert.match(h.getChat().entries.map((entry) => entry.text).join("\n"), /No inicié|registrar|no pude/i);
		await say("@explore-1 mira out.txt");
		assert.equal(agents.starts(), 1, "a read-only agent is not blocked");
		const ro = agents.calls[0]! as unknown as { resolve: (reply: PodaAgentReply) => void };
		ro.resolve(agentReply("explore-1"));
		await flush();

		const emptyTasks = filePodaTaskStore(join(sb.root, "empty-proj"), { root: sb.memRoot });
		const emptyAgents = countingAgents();
		const h2 = makeConversation(join(sb.root, "empty-proj"), sb.memRoot, emptyTasks, emptyAgents.port);
		const say2 = async (text: string) => { h2.conv.paste(text); h2.conv.press(undefined, { name: "return" }); await flush(); };
		await say2("@work-1 crea out.txt");
		assert.equal(emptyAgents.starts(), 0, "no active task: a writer is not started");
		assert.match(h2.getChat().entries.map((entry) => entry.text).join("\n"), /tarea activa|No inicié/i);
		await say2("@explore-1 mira out.txt");
		assert.equal(emptyAgents.starts(), 1, "read-only still works without an active task");
		const ro2 = emptyAgents.calls[0]! as unknown as { resolve: (reply: PodaAgentReply) => void };
		ro2.resolve(agentReply("explore-1"));
		await flush();
	} finally {
		sb.cleanup();
	}
});

test("R2: if a writing agent's close cannot be recorded, recovery leaves it uncertain and not repeatable", async (t) => {
	const sb = makeSandbox();
	try {
		const tasks = filePodaTaskStore(sb.workDir, {
			root: sb.memRoot,
			appendFile: (path, content) => {
				if (content.includes('"kind":"agent"') && content.includes('"state":"completed"')) throw new Error("cierre rechazado");
				appendFileSync(path, content, "utf8");
			},
		});
		const agents = countingAgents();
		const h = makeConversation(sb.workDir, sb.memRoot, tasks, agents.port);
		const flush = async (ticks = 40) => { for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve)); };
		const say = async (text: string) => { h.conv.paste(text); h.conv.press(undefined, { name: "return" }); await flush(); };
		await say("Empieza la tarea");
		const id = tasks.activeTask()!.id;
		await say("@work-1 crea out.txt");
		assert.equal(agents.starts(), 1);
		const call = agents.calls[0]! as unknown as { resolve: (reply: PodaAgentReply) => void };
		call.resolve(agentReply("work-1", { runId: "RUN-LOST" }));
		await flush();
		const op = tasks.getTask(id)!.operations.find((one) => one.kind === "agent")!;
		assert.equal(op.state, "started", "without a recorded close the start remains");
		const packet = tasks.buildRecoveryPacket(id, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }),
		})!;
		const rec = packet.reconciledOps.find((one) => one.opId === op.id)!;
		assert.equal(rec.resolvedState, "unknown");
		assert.equal(rec.status, "needs_decision");
		assert.equal(rec.canRetry, false);
	} finally {
		sb.cleanup();
	}
});
