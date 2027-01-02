import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { callDelegateTool, type DelegateToolOptions, type DelegateToolResult } from "../src/poda/terminal/delegate-server.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { buildTaskFingerprint, filePodaTaskStore, type PodaTaskStore, type PodaTaskStoreOptions } from "../src/poda/terminal/task-recovery.js";

const folder = (t: TestContext): string => {
	const path = mkdtempSync(join(tmpdir(), "poda-start-persistence-"));
	t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return path;
};

const withHome = (t: TestContext): string => {
	const home = folder(t);
	const previous = process.env.IDU_HOME;
	process.env.IDU_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous;
	});
	return home;
};

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "explore-1", harness: "opencode", model: "m", effort: null, role: "Exploración", canWrite: false },
];

const replyOf = (slot: string, extra: Partial<PodaAgentReply> = {}): PodaAgentReply => ({
	ok: true,
	text: "ok",
	slot,
	harness: "opencode",
	model: "m",
	sessionId: "s-1",
	runId: "IDU-1",
	durationMs: 1,
	tokens: { input: 1, output: 1 },
	notes: [],
	...extra,
});

const callOf = (slot: string, extra: Partial<PodaAgentReply> = {}): PodaAgentCall => ({
	cancel: () => {},
	done: Promise.resolve(replyOf(slot, extra)),
});

const fakePort = (send?: (params: { readonly slot: string; readonly text: string }) => PodaAgentCall): { readonly port: PodaAgentPort; readonly starts: () => number } => {
	let starts = 0;
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: (params) => {
			starts += 1;
			return send ? send(params) : callOf(params.slot);
		},
	};
	return { port, starts: () => starts };
};

const base = (dir: string, port: PodaAgentPort, extra: Record<string, unknown> = {}): DelegateToolOptions => ({
	port,
	workingDir: dir,
	clean: false,
	parent: "poda-start-persistence:1",
	started: { count: 0 },
	active: new Set(),
	runs: new Map(),
	busy: new Map(),
	answered: new Map(),
	closed: { value: false },
	writing: { count: 0 },
	waits: { waitMs: 20, stopMs: 200 },
	ledger: { record: () => {} },
	...extra,
});

const resultText = (result: DelegateToolResult): string => result.content[0]!.text;
const settle = (ms = 15) => new Promise((resume) => setTimeout(resume, ms));
const waitUntil = async (cond: () => boolean, timeoutMs = 2_000): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	while (!cond() && Date.now() < deadline) await settle(10);
};

function seeded(dir: string, root: string, options: PodaTaskStoreOptions = {}) {
	const store = filePodaTaskStore(dir, { root, ...options });
	const { task } = store.startTask({ brief: "agent start persistence", fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) });
	return { store, task: task! };
}

test("P01: a writing agent is not started when its start cannot be recorded; read-only and disabled memory still work", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const failing = filePodaTaskStore(dir, { root, appendFile: () => { throw new Error("append disk full"); } });

	const writerPort = fakePort();
	const writerOptions = base(dir, writerPort.port, { taskId: task.id, taskStore: failing });
	const refused = await callDelegateTool({ need: "cambia a.txt", agent: "work-1" }, writerOptions);
	assert.equal(refused.isError, true);
	assert.match(resultText(refused), /no pude registrar|no inicié/i);
	assert.equal(writerPort.starts(), 0, "the writing agent must not start without its start recorded");
	assert.equal(writerOptions.busy!.size, 0);
	assert.equal(writerOptions.writing!.count, 0);
	assert.equal(writerOptions.started!.count, 0);
	assert.equal(writerOptions.active!.size, 0);

	const unsavedPort = fakePort();
	const unsavedOptions = base(dir, unsavedPort.port, { taskStore: store });
	const unsaved = await callDelegateTool({ need: "cambia a.txt", agent: "work-1" }, unsavedOptions);
	assert.equal(unsaved.isError, true);
	assert.match(resultText(unsaved), /guardada|saved task/i);
	assert.equal(unsavedPort.starts(), 0);
	assert.equal(unsavedOptions.busy!.size, 0);
	assert.equal(unsavedOptions.writing!.count, 0);
	assert.equal(unsavedOptions.started!.count, 0);

	// A turn of the screen always has a task: when its folder is not there either, it could not be created.
	const nowhere = filePodaTaskStore(join(dir, "never-created"), { root: join(root, "never-created") });
	const lostPort = fakePort();
	const lost = await callDelegateTool({ need: "cambia a.txt", agent: "work-1" }, base(dir, lostPort.port, { taskStore: nowhere, parent: "poda-terminal:x:1" }));
	assert.equal(lost.isError, true, resultText(lost));
	assert.equal(lostPort.starts(), 0);

	const readonlyPort = fakePort();
	const readonly = await callDelegateTool({ need: "mira a.txt", agent: "explore-1" }, base(dir, readonlyPort.port, { taskId: task.id, taskStore: failing }));
	assert.equal(readonly.isError, undefined, resultText(readonly));
	assert.equal(readonlyPort.starts(), 1, "a read-only agent is not blocked by a log failure");

	const disabled = filePodaTaskStore(dir, { root, disableMemory: true });
	const disabledPort = fakePort();
	const disabledResult = await callDelegateTool({ need: "cambia a.txt", agent: "work-1" }, base(dir, disabledPort.port, { taskId: task.id, taskStore: disabled }));
	assert.equal(disabledResult.isError, undefined, resultText(disabledResult));
	assert.equal(disabledPort.starts(), 1, "with memory disabled agents start as before");
});

test("P01: a checkpoint failure after the log keeps the start and the writer starts once", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { task } = seeded(dir, root);
	const checkpointDown = filePodaTaskStore(dir, {
		root,
		writeFile: () => { throw new Error("checkpoint disk full"); },
	});
	const port = fakePort();
	const result = await callDelegateTool({ need: "cambia a.txt", agent: "work-1" }, base(dir, port.port, { taskId: task.id, taskStore: checkpointDown }));
	assert.equal(result.isError, undefined, resultText(result));
	assert.equal(port.starts(), 1);
	const reopened = filePodaTaskStore(dir, { root });
	const op = reopened.getTask(task.id)!.operations.find((one) => one.kind === "agent" && one.writes === true)!;
	assert.ok(op);
	assert.equal(op.state, "completed");
	assert.equal(op.runId, "IDU-1");
});

test("P01: a crash between start record and send, or after send, leaves an uncertain operation that is not retried", async (t) => {
	const home = withHome(t);
	const root = folder(t);
	const serverUrl = new URL("../src/poda/terminal/delegate-server.js", import.meta.url).href;
	const recoveryUrl = new URL("../src/poda/terminal/task-recovery.js", import.meta.url).href;

	const runCrash = (label: string, afterSend: boolean, exitCode: number): { readonly dir: string; readonly taskId: string; readonly marker: string } => {
		const dir = folder(t);
		const taskId = `crash-${label}`;
		const marker = join(dir, "started.marker");
		const { store } = seeded(dir, root, {});
		const startedTask = store.startTask({ brief: `crash ${label}`, id: taskId, fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) });
		assert.ok(startedTask.task);
		const scriptPath = join(dir, `crash-${label}.mjs`);
		const sendCode = afterSend
			? `send: () => { writeFileSync(${JSON.stringify(marker)}, "started"); setTimeout(() => process.exit(${exitCode}), 20); return { cancel: () => {}, done: new Promise(() => {}) }; }`
			: `send: () => { writeFileSync(${JSON.stringify(marker)}, "started"); throw new Error("must not send"); }`;
		const appendCode = afterSend
			? `appendFile: (path, content) => appendFileSync(path, content, "utf8")`
			: `appendFile: (path, content) => { appendFileSync(path, content, "utf8"); if (content.includes('"kind":"agent"') && content.includes('"state":"started"')) process.exit(${exitCode}); }`;
		writeFileSync(scriptPath, [
			`import { callDelegateTool } from ${JSON.stringify(serverUrl)};`,
			`import { filePodaTaskStore } from ${JSON.stringify(recoveryUrl)};`,
			`import { appendFileSync, writeFileSync } from "node:fs";`,
			`const store = filePodaTaskStore(${JSON.stringify(dir)}, { root: ${JSON.stringify(root)}, ${appendCode} });`,
			`const options = { port: { list: () => [{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true }], ${sendCode} }, workingDir: ${JSON.stringify(dir)}, clean: false, parent: "crash", taskId: ${JSON.stringify(taskId)}, taskStore: store, started: { count: 0 }, active: new Set(), runs: new Map(), busy: new Map(), answered: new Map(), closed: { value: false }, writing: { count: 0 }, ledger: { record: () => {} } };`,
			`await callDelegateTool({ need: "edita a.txt", agent: "work-1" }, options);`,
			`process.exit(99);`,
		].join("\n"), "utf8");
		const run = spawnSync(process.execPath, [scriptPath], { cwd: dir, encoding: "utf8", windowsHide: true, env: { ...process.env, IDU_HOME: home } });
		assert.equal(run.status, exitCode, run.stderr);
		return { dir, taskId, marker };
	};

	for (const [label, afterSend, exitCode] of [["between", false, 21], ["after", true, 22]] as const) {
		const crashed = runCrash(label, afterSend, exitCode);
		assert.equal(existsSync(crashed.marker), afterSend, `${label}: send happened only when expected`);
		const reopened = filePodaTaskStore(crashed.dir, { root });
		const task = reopened.getTask(crashed.taskId)!;
		const op = task.operations.find((one) => one.kind === "agent" && one.writes === true)!;
		assert.ok(op, `${label}: the started operation is in the log`);
		assert.equal(op.state, "started");
		const packet = reopened.buildRecoveryPacket(crashed.taskId, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: crashed.dir, includeGit: false }),
		})!;
		const rec = packet.reconciledOps.find((one) => one.opId === op.id)!;
		assert.equal(rec.status, "needs_decision", `${label}: uncertain after recovery`);
		assert.equal(rec.resolvedState, "unknown");
		assert.equal(rec.canRetry, false);
		assert.ok(packet.visibleToUser.some((line) => line.includes(op.id) && /needs_decision|unknown/.test(line)), packet.visibleToUser.join("\n"));
		assert.equal(reopened.getTask(crashed.taskId)!.operations.filter((one) => one.kind === "agent").length, 1, `${label}: no second operation`);
	}
});

test("P01: late runId updates the same operation once and a late receipt does not reopen a closed one", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);

	let resolveStarted!: (value: string | null) => void;
	let resolveDone!: (value: PodaAgentReply) => void;
	const started = new Promise<string | null>((resolve) => (resolveStarted = resolve));
	const done = new Promise<PodaAgentReply>((resolve) => (resolveDone = resolve));
	const port = fakePort(() => ({ cancel: () => {}, done, started }));
	const pending = callDelegateTool({ need: "trabaja", agent: "work-1" }, base(dir, port.port, { taskId: task.id, taskStore: store }));
	await waitUntil(() => port.starts() >= 1);
	let op = store.getTask(task.id)!.operations.find((one) => one.kind === "agent")!;
	assert.equal(op.state, "started");
	assert.equal(op.runId, undefined);
	resolveStarted("IDU-LATE");
	await settle();
	op = store.getTask(task.id)!.operations.find((one) => one.kind === "agent")!;
	assert.equal(op.runId, "IDU-LATE");
	resolveDone(replyOf("work-1", { runId: "IDU-LATE" }));
	await pending;
	let ops = store.getTask(task.id)!.operations.filter((one) => one.kind === "agent");
	assert.equal(ops.length, 1);
	assert.deepEqual([ops[0]!.state, ops[0]!.runId], ["completed", "IDU-LATE"]);

	let resolveStarted2!: (value: string | null) => void;
	let resolveDone2!: (value: PodaAgentReply) => void;
	const started2 = new Promise<string | null>((resolve) => (resolveStarted2 = resolve));
	const done2 = new Promise<PodaAgentReply>((resolve) => (resolveDone2 = resolve));
	const port2 = fakePort(() => ({ cancel: () => {}, done: done2, started: started2 }));
	const pending2 = callDelegateTool({ need: "trabaja otra vez", agent: "work-1" }, base(dir, port2.port, { taskId: task.id, taskStore: store }));
	await waitUntil(() => port2.starts() >= 1);
	resolveDone2(replyOf("work-1", { runId: "IDU-SECOND" }));
	await pending2;
	const closed = store.getTask(task.id)!.operations.find((one) => one.runId === "IDU-SECOND")!;
	assert.equal(closed.state, "completed");
	resolveStarted2("IDU-SECOND");
	await settle();
	ops = store.getTask(task.id)!.operations.filter((one) => one.kind === "agent");
	assert.equal(ops.filter((one) => one.runId === "IDU-SECOND").length, 1);
	assert.equal(ops.find((one) => one.runId === "IDU-SECOND")!.state, "completed");
});

test("P01: port.send throwing after recording closes the operation as rejected and frees the slot", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const port = fakePort(() => { throw new Error("spawn failed"); });
	const options = base(dir, port.port, { taskId: task.id, taskStore: store });
	const result = await callDelegateTool({ need: "trabaja", agent: "work-1" }, options);
	assert.equal(result.isError, true);
	assert.match(resultText(result), /spawn failed/);
	assert.equal(port.starts(), 1);
	assert.equal(options.busy!.size, 0);
	assert.equal(options.writing!.count, 0);
	assert.equal(options.started!.count, 0);
	assert.equal(options.active!.size, 0);
	const op = store.getTask(task.id)!.operations.find((one) => one.kind === "agent")!;
	assert.equal(op.state, "failed");
	assert.equal(op.outcome, "rejected");
	const packet = store.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) })!;
	assert.equal(packet.reconciledOps.some((one) => one.opId === op.id), false, "a rejected operation is not left open");
});

test("closing failure for an agent is reported and leaves the operation uncertain", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { task } = seeded(dir, root);
	const noFinal = filePodaTaskStore(dir, {
		root,
		appendFile: (path: string, content: string) => {
			if (content.includes('"kind":"agent"') && content.includes('"state":"completed"')) throw new Error("final log refused");
			appendFileSync(path, content, "utf8");
		},
	});
	const port = fakePort();
	const result = await callDelegateTool({ need: "trabaja", agent: "work-1" }, base(dir, port.port, { taskId: task.id, taskStore: noFinal }));
	assert.equal(result.isError, undefined, resultText(result));
	assert.match(resultText(result), /no pude guardar el cierre|incierta/i);
	const reopened = filePodaTaskStore(dir, { root });
	const op = reopened.getTask(task.id)!.operations.find((one) => one.kind === "agent")!;
	assert.equal(op.state, "started");
	const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) })!;
	const rec = packet.reconciledOps.find((one) => one.opId === op.id)!;
	assert.equal(rec.status, "needs_decision");
	assert.equal(rec.resolvedState, "unknown");
	assert.equal(rec.canRetry, false);
});

test("P01: a late runId that cannot be saved leaves the operation open and uncertain without a second start", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { task } = seeded(dir, root);
	const lateDown = filePodaTaskStore(dir, {
		root,
		appendFile: (path: string, content: string) => {
			if (content.includes('"runId":"IDU-LATE"') && content.includes('"state":"started"')) throw new Error("late runId refused");
			appendFileSync(path, content, "utf8");
		},
	});
	let resolveStarted!: (value: string | null) => void;
	let resolveDone!: (value: PodaAgentReply) => void;
	const started = new Promise<string | null>((resolve) => (resolveStarted = resolve));
	const done = new Promise<PodaAgentReply>((resolve) => (resolveDone = resolve));
	const port = fakePort(() => ({ cancel: () => {}, done, started }));
	const pending = callDelegateTool({ need: "trabaja", agent: "work-1" }, base(dir, port.port, { taskId: task.id, taskStore: lateDown }));
	await waitUntil(() => port.starts() >= 1);
	resolveStarted("IDU-LATE");
	await settle();
	const reopened = filePodaTaskStore(dir, { root });
	const op = reopened.getTask(task.id)!.operations.find((one) => one.kind === "agent")!;
	assert.equal(op.state, "started");
	assert.equal(op.runId, undefined);
	assert.equal(port.starts(), 1, "no second start");
	resolveDone(replyOf("work-1", { runId: undefined }));
	await pending;
});
