/**
 * #872: a task is never verified while a writing agent may still be working.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { AUDIT_COMPLETE } from "../src/poda/terminal/learning.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { MANOS_ENV } from "../src/poda/terminal/manos.js";
import { buildTaskFingerprint, filePodaTaskStore, hashTaskFiles, openWriters, type PodaTaskStore, type PodaTaskStoreOptions } from "../src/poda/terminal/task-recovery.js";

const AT = "2026-12-30T10:00:00.000Z";
const folder = (t: TestContext): string => {
	const path = mkdtempSync(join(tmpdir(), "poda-open-writer-"));
	t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return path;
};
const withHome = (t: TestContext): string => {
	const home = folder(t);
	const previous = { home: process.env.IDU_HOME, manos: process.env[MANOS_ENV] };
	process.env.IDU_HOME = home;
	delete process.env[MANOS_ENV];
	t.after(() => {
		if (previous.home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous.home;
		if (previous.manos === undefined) delete process.env[MANOS_ENV];
		else process.env[MANOS_ENV] = previous.manos;
	});
	return home;
};
const git = (dir: string, ...args: string[]): void => {
	const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
	assert.equal(run.status, 0, run.stderr);
};
const repo = (t: TestContext): string => {
	const dir = folder(t);
	git(dir, "init", "-q");
	writeFileSync(join(dir, "a.ts"), "a\n");
	writeFileSync(join(dir, "b.ts"), "b\n");
	git(dir, "add", "-A");
	git(dir, "commit", "--no-verify", "-q", "-m", "base");
	return dir;
};
const seeded = (dir: string, root: string, options: PodaTaskStoreOptions = {}) => {
	const store = filePodaTaskStore(dir, { root, ...options });
	const { task } = store.startTask({ brief: "open writer", fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) });
	return { store, task: task! };
};
const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "work-2", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "audit-1", harness: "codex", model: "m2", effort: null, role: "Auditoría", canWrite: false },
];
const reply = (slot: string, extra: Partial<PodaAgentReply> = {}): PodaAgentReply => ({
	ok: true,
	text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho",
	slot,
	harness: slot === "audit-1" ? "codex" : "opencode",
	model: slot === "audit-1" ? "m2" : "m1",
	sessionId: null,
	durationMs: 10,
	tokens: null,
	notes: [],
	runId: `IDU-${slot}`,
	...extra,
});
const options = (dir: string, taskId: string, taskStore: PodaTaskStore, port: PodaAgentPort, records: PodaDelegationRecord[] = []): DelegateToolOptions => ({
	port,
	workingDir: dir,
	clean: false,
	manos: true,
	parent: "poda-open-writer:1",
	started: { count: 0 },
	active: new Set(),
	runs: new Map(),
	busy: new Map(),
	answered: new Map(),
	closed: { value: false },
	writing: { count: 0 },
	waits: { waitMs: 20, stopMs: 200 },
	taskId,
	taskStore,
	ledger: { record: (entry) => void records.push(entry), history: () => records },
});
const textOf = (result: Awaited<ReturnType<typeof callDelegateTool>>): string => result.content[0]!.text;

test("872: an unconfirmed stop with files:[] does not verify through a clean audit of other files", async (t) => {
	withHome(t);
	const dir = repo(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const records: PodaDelegationRecord[] = [];
	let sent = 0;
	let workCalls = 0;
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }) => ({
			cancel: () => {},
			done: Promise.resolve(
				slot === "work-1"
					? ++workCalls === 1
						? (writeFileSync(join(dir, "a.ts"), "a2\n"), reply(slot, { runId: `IDU-work-${++sent}` }))
						: reply(slot, { ok: false, text: "No pude confirmar la parada.", stop: "unconfirmed", outcome: "unknown", runId: `IDU-work-${++sent}` })
					: reply(slot, { runId: `IDU-audit-${++sent}` }),
			),
		}),
	};
	const opts = options(dir, task.id, store, port, records);
	await callDelegateTool({ need: "haz el cambio", agent: "work-1" }, opts);
	await callDelegateTool({ need: "haz otra cosa", agent: "work-1" }, opts);
	const work = store.getTask(task.id)!.operations.filter((op) => op.kind === "agent").at(-1)!;
	assert.equal(work.state, "unknown");
	assert.deepEqual(work.files, []);
	assert.equal(work.endUnconfirmed, true);
	assert.deepEqual(openWriters(store.getTask(task.id)!.operations).map((op) => op.id), [work.id]);

	const audit = await callDelegateTool({ need: "audita los cambios", agent: "audit-1", files: ["a.ts"] }, opts);
	assert.equal(audit.isError, undefined, textOf(audit));
	assert.match(textOf(audit), /may still be writing: work-1/);
	const after = store.getTask(task.id)!;
	assert.notEqual(after.evidence, "verified");
	assert.match(after.lastVerifiedState ?? "", /may still be writing: work-1/);
	assert.equal(store.readEvents(task.id).some((event) => event.type === "verified"), false);
	const auditEvent = store.readEvents(task.id).filter((event) => (event.type as string) === "audit").at(-1)!;
	assert.deepEqual(auditEvent.data.openWriters, ["work-1"]);
});

test("872: an open writer blocks a full passing test but the test is kept as done", (t) => {
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	store.appendEvent(task.id, "op_update", {
		op: { id: "w1", label: "work-1: tarea", kind: "agent", safety: "never", state: "unknown", slot: "work-1", writes: true, files: [], endUnconfirmed: true, startedAt: AT, updatedAt: AT },
	});
	store.appendEvent(task.id, "test", { result: { name: "test", ok: true, at: AT, files: [], revision: {} } });
	const after = store.getTask(task.id)!;
	assert.notEqual(after.evidence, "verified");
	assert.equal(after.tests.length, 1);
	assert.equal(after.tests[0]!.ok, true);
	assert.match(after.lastVerifiedState ?? "", /test passed: test/);
	assert.match(after.lastVerifiedState ?? "", /may still be writing: work-1/);
});

test("872: a late confirmed stop closes the writer, expires evidence and allows verifying after a new audit", async (t) => {
	withHome(t);
	const dir = repo(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const records: PodaDelegationRecord[] = [];
	let endWork: ((reply: PodaAgentReply) => void) | null = null;
	let sent = 0;
	let workCalls = 0;
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): PodaAgentCall => {
			if (slot === "work-1") {
				if (++workCalls === 1) {
					writeFileSync(join(dir, "a.ts"), "a2\n");
					return { cancel: () => {}, done: Promise.resolve(reply(slot, { runId: "IDU-work-first" })) };
				}
				const done = new Promise<PodaAgentReply>((resolve) => (endWork = resolve));
				return { cancel: () => endWork?.(reply(slot, { ok: false, stop: "stopped", runId: "IDU-work-late" })), done, retryStop: async () => ({ outcome: "stopped" }) };
			}
			return { cancel: () => {}, done: Promise.resolve(reply(slot, { runId: `IDU-audit-${++sent}` })) };
		},
	};
	const opts = options(dir, task.id, store, port, records);
	await callDelegateTool({ need: "haz el cambio", agent: "work-1" }, opts);
	assert.equal((await callDelegateTool({ need: "audita los cambios", agent: "audit-1", files: ["a.ts"] }, opts)).isError, undefined);
	assert.equal(store.getTask(task.id)!.evidence, "verified");
	const started = await callDelegateTool({ action: "start", need: "haz el cambio", agent: "work-1" }, opts);
	const runId = /^Started (\S+) /.exec(textOf(started))![1]!;
	endWork!(reply("work-1", { ok: false, text: "No pude confirmar la parada.", stop: "unconfirmed", outcome: "unknown", runId: "IDU-work-late" }));
	await new Promise((resolve) => setTimeout(resolve, 30));
	const opened = store.getTask(task.id)!;
	const openOp = opened.operations.filter((op) => op.kind === "agent").at(-1)!;
	assert.equal(openOp.endUnconfirmed, true);
	assert.notEqual(opened.evidence, "verified");
	assert.match(opened.lastVerifiedState ?? "", /may still be writing: work-1/);

	const stopped = await callDelegateTool({ action: "stop", run: runId }, opts);
	assert.match(textOf(stopped), /stopped/);
	const closed = store.getTask(task.id)!;
	const closedOp = closed.operations.find((op) => op.id === openOp.id)!;
	assert.equal(closedOp.state, "cancelled");
	assert.equal(closedOp.endUnconfirmed, undefined);
	assert.deepEqual(closedOp.files, []);
	assert.equal(closedOp.runId, "IDU-work-late");
	assert.notEqual(closed.evidence, "verified");
	assert.doesNotMatch(closed.lastVerifiedState ?? "", /may still be writing/);

	assert.equal((await callDelegateTool({ need: "audita otra vez los cambios", agent: "audit-1", files: ["a.ts"] }, opts)).isError, undefined);
	assert.equal(store.getTask(task.id)!.evidence, "verified");
});

test("872: a writer that writes after a clean audit and before confirmation refreshes its files and expires evidence", async (t) => {
	withHome(t);
	const dir = repo(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const records: PodaDelegationRecord[] = [];
	let endWork: ((reply: PodaAgentReply) => void) | null = null;
	let sent = 0;
	let workCalls = 0;
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): PodaAgentCall => {
			if (slot === "work-1") {
				if (++workCalls === 1) {
					writeFileSync(join(dir, "a.ts"), "a2\n");
					return { cancel: () => {}, done: Promise.resolve(reply(slot, { runId: "IDU-work-first" })) };
				}
				const done = new Promise<PodaAgentReply>((resolve) => (endWork = resolve));
				return { cancel: () => {}, done, retryStop: async () => ({ outcome: "stopped" }) };
			}
			return { cancel: () => {}, done: Promise.resolve(reply(slot, { runId: `IDU-audit-${++sent}` })) };
		},
	};
	const opts = options(dir, task.id, store, port, records);
	await callDelegateTool({ need: "haz el cambio", agent: "work-1" }, opts);
	assert.equal((await callDelegateTool({ need: "audita los cambios", agent: "audit-1", files: ["a.ts"] }, opts)).isError, undefined);
	assert.equal(store.getTask(task.id)!.evidence, "verified");
	const started = await callDelegateTool({ action: "start", need: "haz otro cambio", agent: "work-1" }, opts);
	const runId = /^Started (\S+) /.exec(textOf(started))![1]!;
	endWork!(reply("work-1", { ok: false, stop: "unconfirmed", outcome: "unknown", runId: "IDU-work-after" }));
	await new Promise((resolve) => setTimeout(resolve, 30));
	writeFileSync(join(dir, "b.ts"), "b2\n");
	await callDelegateTool({ action: "stop", run: runId }, opts);
	const op = store.getTask(task.id)!.operations.filter((entry) => entry.kind === "agent").at(-1)!;
	assert.equal(op.state, "cancelled");
	assert.equal(op.endUnconfirmed, undefined);
	assert.deepEqual(op.files, ["b.ts"]);
	assert.notEqual(store.getTask(task.id)!.evidence, "verified");

	assert.equal((await callDelegateTool({ need: "audita los cambios de solo a.ts", agent: "audit-1", files: ["a.ts"] }, opts)).isError, undefined);
	assert.notEqual(store.getTask(task.id)!.evidence, "verified");
	assert.equal((await callDelegateTool({ need: "audita los cambios de a.ts y b.ts", agent: "audit-1", files: ["a.ts", "b.ts"] }, opts)).isError, undefined);
	assert.equal(store.getTask(task.id)!.evidence, "verified");
});

test("872: a port error in done records the writing agent as still open and blocks verification", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: (): PodaAgentCall => ({ cancel: () => {}, done: Promise.reject(new Error("el puerto se rompió")) }),
	};
	const result = await callDelegateTool({ need: "haz algo", agent: "work-1" }, options(dir, task.id, store, port));
	assert.equal(result.isError, true);
	assert.match(textOf(result), /el puerto se rompió/);
	const op = store.getTask(task.id)!.operations.find((entry) => entry.kind === "agent")!;
	assert.equal(op.state, "unknown");
	assert.equal(op.endUnconfirmed, true);
	store.appendEvent(task.id, "test", { result: { name: "test", ok: true, at: AT, files: [], revision: {} } });
	assert.notEqual(store.getTask(task.id)!.evidence, "verified");
	assert.match(store.getTask(task.id)!.lastVerifiedState ?? "", /may still be writing: work-1/);
});

test("872: a provider-cut run with known files does not block verification", async (t) => {
	withHome(t);
	const dir = repo(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }) => {
			writeFileSync(join(dir, "a.ts"), "a-cut\n");
			return { cancel: () => {}, done: Promise.resolve(reply(slot, { ok: false, text: "cortado por el proveedor", outcome: "incomplete", runId: "IDU-work-cut" })) };
		},
	};
	await callDelegateTool({ need: "haz algo", agent: "work-1" }, options(dir, task.id, store, port));
	const op = store.getTask(task.id)!.operations.find((entry) => entry.kind === "agent")!;
	assert.equal(op.state, "unknown");
	assert.deepEqual(op.files, ["a.ts"]);
	assert.equal(op.endUnconfirmed, undefined);
	assert.deepEqual(openWriters(store.getTask(task.id)!.operations), []);
	const revision = hashTaskFiles(dir, ["a.ts"]);
	store.appendEvent(task.id, "test", { result: { name: "test", ok: true, at: AT, files: [], revision } });
	assert.equal(store.getTask(task.id)!.evidence, "verified");
});

test("872: a task recovered in another process keeps an alive writer pending, closes a dead one, and keeps unknown pending", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const root = folder(t);
	mkdirSync(join(home, "sessions"), { recursive: true });
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
	const deadPid = child.pid!;
	await new Promise<void>((resolve) => {
		child.once("exit", () => resolve());
		child.kill();
	});
	const open = (store: PodaTaskStore, taskId: string, op: Record<string, unknown>): void => {
		store.appendEvent(taskId, "op_update", { op: { id: "writer", label: "work-1: tarea", kind: "agent", safety: "never", state: "started", writes: true, slot: "work-1", startedAt: AT, updatedAt: AT, ...op } });
	};

	const alive = seeded(dir, root);
	open(alive.store, alive.task.id, { runId: "IDU-REC-ALIVE", pid: process.pid });
	writeFileSync(join(home, "sessions", "IDU-REC-ALIVE.json"), JSON.stringify({ runId: "IDU-REC-ALIVE", status: "running", pid: process.pid }));
	const aliveAgain = filePodaTaskStore(dir, { root });
	aliveAgain.appendEvent(alive.task.id, "test", { result: { name: "test", ok: true, at: AT, files: [], revision: {} } });
	assert.notEqual(aliveAgain.getTask(alive.task.id)!.evidence, "verified");
	assert.match(aliveAgain.getTask(alive.task.id)!.lastVerifiedState ?? "", /may still be writing: work-1/);
	assert.equal(openWriters(aliveAgain.getTask(alive.task.id)!.operations).length, 1);

	const dead = seeded(dir, root);
	open(dead.store, dead.task.id, { runId: "IDU-REC-DEAD", pid: deadPid });
	writeFileSync(join(home, "sessions", "IDU-REC-DEAD.json"), JSON.stringify({ runId: "IDU-REC-DEAD", status: "running", pid: deadPid }));
	const deadAgain = filePodaTaskStore(dir, { root });
	deadAgain.appendEvent(dead.task.id, "test", { result: { name: "test", ok: true, at: AT, files: [], revision: {} } });
	const closed = deadAgain.getTask(dead.task.id)!;
	const deadOp = closed.operations.find((op) => op.id === "writer")!;
	assert.equal(deadOp.endUnconfirmed, undefined);
	assert.equal(deadOp.state, "unknown");
	assert.match(deadOp.note ?? "", /gone/);
	assert.deepEqual(openWriters(closed.operations), []);
	assert.equal(closed.evidence, "verified");

	// The agent is gone and its runner is not: it may still start another one.
	const half = seeded(dir, root);
	open(half.store, half.task.id, { runId: "IDU-REC-HALF", pid: deadPid });
	writeFileSync(join(home, "sessions", "IDU-REC-HALF.json"), JSON.stringify({ runId: "IDU-REC-HALF", status: "running", pid: deadPid, runnerPid: process.pid }));
	half.store.appendEvent(half.task.id, "test", { result: { name: "test", ok: true, at: AT, files: [], revision: {} } });
	assert.equal(openWriters(half.store.getTask(half.task.id)!.operations).length, 1);
	assert.notEqual(half.store.getTask(half.task.id)!.evidence, "verified");

	// What verifies had to be looked at with the writer already closed: it does not close it itself.
	const early = seeded(dir, root);
	open(early.store, early.task.id, { runId: "IDU-REC-DEAD", pid: deadPid });
	early.store.appendEvent(early.task.id, "verified", { text: "audit clean" });
	assert.notEqual(early.store.getTask(early.task.id)!.evidence, "verified");
	early.store.appendEvent(early.task.id, "audit", { text: "audit clean" });
	assert.deepEqual(openWriters(early.store.getTask(early.task.id)!.operations), [], "an audit closes the one whose process is gone");
	assert.notEqual(early.store.getTask(early.task.id)!.evidence, "verified");

	const unknown = seeded(dir, root);
	open(unknown.store, unknown.task.id, {});
	const unknownAgain = filePodaTaskStore(dir, { root });
	unknownAgain.appendEvent(unknown.task.id, "test", { result: { name: "test", ok: true, at: AT, files: [], revision: {} } });
	assert.notEqual(unknownAgain.getTask(unknown.task.id)!.evidence, "verified");
	assert.match(unknownAgain.getTask(unknown.task.id)!.lastVerifiedState ?? "", /may still be writing: work-1/);
	assert.equal(openWriters(unknownAgain.getTask(unknown.task.id)!.operations).length, 1);

	const probed = seeded(dir, root);
	open(probed.store, probed.task.id, { runId: "IDU-REC-PROBE", pid: deadPid });
	const probedAgain = filePodaTaskStore(dir, { root });
	probedAgain.buildRecoveryPacket(probed.task.id, {
		mode: "poda",
		currentFingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }),
		probe: { readRun: (runId) => ({ runId, status: "running", pid: deadPid }), isPidAlive: () => false },
	});
	assert.deepEqual(openWriters(probedAgain.getTask(probed.task.id)!.operations), []);
});

test("872: a run recorded as failed whose process is alive stays open, and one closed after a restart does not verify by an audit of the files known before", async (t) => {
	const home = withHome(t);
	const dir = repo(t);
	const root = folder(t);
	mkdirSync(join(home, "sessions"), { recursive: true });
	const session = join(home, "sessions", "IDU-REC-FAILED.json");
	const { store, task } = seeded(dir, root);
	writeFileSync(join(dir, "a.ts"), "a2\n");
	store.appendEvent(task.id, "op_update", {
		op: { id: "writer", label: "work-1: tarea", kind: "agent", safety: "never", state: "unknown", endUnconfirmed: true, writes: true, slot: "work-1", runId: "IDU-REC-FAILED", files: ["a.ts"], startedAt: AT, updatedAt: AT },
	});
	// Its stop failed: idu-pi says that it failed, and the process goes on. The start of its runner is not that of the process.
	writeFileSync(session, JSON.stringify({ runId: "IDU-REC-FAILED", status: "failed", pid: process.pid, runnerPid: 1, runnerPidStartedAt: "2001-01-01T00:00:00.000Z" }));
	const full = { result: { name: "test", ok: true, at: AT, files: ["a.ts"], revision: hashTaskFiles(dir, ["a.ts"]) } };
	store.appendEvent(task.id, "test", full);
	store.appendEvent(task.id, "test", { result: { ...full.result, at: "2026-12-30T10:00:01.000Z" } });
	assert.equal(openWriters(store.getTask(task.id)!.operations).length, 1);
	assert.equal((store.getTask(task.id)!.lastVerifiedState ?? "").split("may still be writing").length, 2, "said once");

	// Now it is gone, and before that it wrote another file that nobody listed.
	writeFileSync(join(dir, "b.ts"), "b2\n");
	writeFileSync(session, JSON.stringify({ runId: "IDU-REC-FAILED", status: "failed" }));
	store.appendEvent(task.id, "test", { result: { ...full.result, at: "2026-12-30T10:00:02.000Z" } });
	assert.deepEqual(openWriters(store.getTask(task.id)!.operations), []);
	assert.notEqual(store.getTask(task.id)!.evidence, "verified", "a test of the files known before does not cover what it wrote later");
	const port: PodaAgentPort = { list: () => AGENTS, send: ({ slot }) => ({ cancel: () => {}, done: Promise.resolve(reply(slot, { runId: "IDU-audit-known" })) }) };
	await callDelegateTool({ need: "audita los cambios", agent: "audit-1", files: ["a.ts"] }, options(dir, task.id, store, port));
	assert.notEqual(store.getTask(task.id)!.evidence, "verified");
	// One of the whole project does.
	store.appendEvent(task.id, "test", { result: { name: "test", ok: true, at: "2026-12-30T10:00:03.000Z", files: [], revision: hashTaskFiles(dir, ["a.ts", "b.ts"]) } });
	assert.equal(store.getTask(task.id)!.evidence, "verified");
});

test("872: old histories without endUnconfirmed are still read, and an old started writer still blocks", (t) => {
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	store.appendEvent(task.id, "op_update", { op: { id: "old-unknown", label: "work-1: antes", kind: "agent", safety: "never", state: "unknown", writes: true, files: [], startedAt: AT, updatedAt: AT } });
	assert.equal(store.getTask(task.id)!.operations.find((op) => op.id === "old-unknown")!.state, "unknown");
	store.appendEvent(task.id, "op_update", { op: { id: "old-started", label: "work-1: abierto", kind: "agent", safety: "never", state: "started", slot: "work-1", writes: true, startedAt: AT, updatedAt: AT } });
	store.appendEvent(task.id, "test", { result: { name: "test", ok: true, at: AT, files: [], revision: {} } });
	assert.notEqual(store.getTask(task.id)!.evidence, "verified");
	assert.match(store.getTask(task.id)!.lastVerifiedState ?? "", /may still be writing: work-1/);
});
