import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { callDelegateTool } from "../src/poda/terminal/delegate-server.js";
import { approveTest, MANOS_ENV } from "../src/poda/terminal/manos.js";
import type { PodaAgentPort } from "../src/poda/terminal/agents.js";
import type { PodaDelegationLedger, PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { captureFileSnapshot } from "../src/poda/terminal/file-evidence.js";
import { buildTaskFingerprint, evaluateTaskVerification, filePodaTaskStore, hashTaskContent, type PodaTaskStoreOptions } from "../src/poda/terminal/task-recovery.js";

const folder = (t: TestContext): string => {
	const path = mkdtempSync(join(tmpdir(), "poda-integrity-"));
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

const port = (): PodaAgentPort => ({ list: () => [], send: () => { throw new Error("no agent runs here"); } });
const base = (dir: string, extra: Record<string, unknown> = {}) => ({ port: port(), workingDir: dir, clean: true, manos: true, parent: "poda-integrity:1", ...extra });
const resultText = (result: Awaited<ReturnType<typeof callDelegateTool>>): string => result.content[0]!.text;
const edit = (file: string, old: string, replacement: string) => ({ action: "edit", edit: { file, old, new: replacement } });

function seeded(dir: string, root: string, options: PodaTaskStoreOptions = {}) {
	const store = filePodaTaskStore(dir, { root, ...options });
	const { task } = store.startTask({ brief: "operation integrity", fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) });
	return { store, task: task! };
}

test("a: appendFile failure denies edit, undo and test without effects and says why", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const failing = filePodaTaskStore(dir, { root, appendFile: () => { throw new Error("append disk full"); } });
	const records: PodaDelegationRecord[] = [];
	const ledger: PodaDelegationLedger = { record: (entry) => void records.push(entry), history: () => records };

	writeFileSync(join(dir, "a.txt"), "x\n");
	const rejectedEdit = await callDelegateTool(edit("a.txt", "x", "y"), base(dir, { taskId: task.id, taskStore: failing, ledger }));
	assert.equal(rejectedEdit.isError, true);
	assert.match(resultText(rejectedEdit), /append disk full/);
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "x\n");
	assert.equal(records.some((record) => record.kind === "direct" && record.direct === "edit"), false);

	const history = base(dir, { taskId: task.id, taskStore: store, ledger });
	writeFileSync(join(dir, "u.txt"), "x\n");
	assert.equal((await callDelegateTool(edit("u.txt", "x", "y"), history)).isError, undefined);
	Object.assign(history, { taskStore: failing });
	const rejectedUndo = await callDelegateTool({ action: "undo" }, history);
	assert.equal(rejectedUndo.isError, true);
	assert.match(resultText(rejectedUndo), /append disk full/);
	assert.equal(readFileSync(join(dir, "u.txt"), "utf8"), "y\n");
	assert.equal(records.some((record) => record.kind === "direct" && record.direct === "undo"), false);

	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { mark: 'node -e "require(\'fs\').writeFileSync(\'witness.txt\',\'x\')"' } }));
	approveTest(dir, "mark", home);
	const rejectedTest = await callDelegateTool({ action: "test", run: "mark" }, base(dir, { taskId: task.id, taskStore: failing }));
	assert.equal(rejectedTest.isError, true);
	assert.match(resultText(rejectedTest), /append disk full/);
	assert.equal(existsSync(join(dir, "witness.txt")), false, "the approved script must not run");
});

test("b: only the checkpoint write fails and the edit is still done", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const checkpointDown = filePodaTaskStore(dir, {
		root,
		writeFile: () => { throw new Error("checkpoint disk full"); },
	});
	writeFileSync(join(dir, "a.txt"), "x\n");
	const result = await callDelegateTool(edit("a.txt", "x", "y"), base(dir, { taskId: task.id, taskStore: checkpointDown }));
	assert.equal(result.isError, undefined, resultText(result));
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "y\n");
	assert.doesNotMatch(resultText(result), /not recorded/i);
	const reopened = filePodaTaskStore(dir, { root });
	const operations = reopened.getTask(task.id)!.operations.filter((operation) => operation.kind === "edit");
	const done = operations.find((operation) => operation.state === "completed")!;
	assert.ok(done);
	assert.deepEqual(done.files, ["a.txt"]);
	assert.deepEqual(done.effect, {
		file: "a.txt",
		before: hashTaskContent(Buffer.from("x\n")),
		after: hashTaskContent(Buffer.from("y\n")),
	});
});

test("c: real death after writing, before writing and after a manual change", async (t) => {
	const home = withHome(t);
	const root = folder(t);
	const serverUrl = new URL("../src/poda/terminal/delegate-server.js", import.meta.url).href;
	const recoveryUrl = new URL("../src/poda/terminal/task-recovery.js", import.meta.url).href;
	const child = (dir: string, taskId: string, exitCode: number, seam: "after-write" | "before-rename"): string => {
		const scriptPath = join(folder(t), `death-${seam}.mjs`);
		const seamCode = seam === "after-write"
			? `ledger: { record: () => process.exit(${exitCode}) }`
			: `beforeRename: () => process.exit(${exitCode})`;
		writeFileSync(scriptPath, [
			`import { callDelegateTool } from ${JSON.stringify(serverUrl)};`,
			`import { filePodaTaskStore } from ${JSON.stringify(recoveryUrl)};`,
			`const store = filePodaTaskStore(${JSON.stringify(dir)}, { root: ${JSON.stringify(root)} });`,
			`const options = { port: { list: () => [], send: () => { throw new Error("unused"); } }, workingDir: ${JSON.stringify(dir)}, clean: true, manos: true, parent: "death", taskId: ${JSON.stringify(taskId)}, taskStore: store, ${seamCode} };`,
			`await callDelegateTool(${JSON.stringify(edit("a.txt", "x", "y"))}, options);`,
			`process.exit(99);`,
		].join("\n"));
		const run = spawnSync(process.execPath, [scriptPath], { cwd: dir, encoding: "utf8", windowsHide: true, env: { ...process.env, IDU_HOME: home } });
		assert.equal(run.status, exitCode, run.stderr);
		return scriptPath;
	};
	const packetOf = (dir: string, taskId: string) => {
		const store = filePodaTaskStore(dir, { root });
		const task = store.getTask(taskId)!;
		const op = task.operations.find((operation) => operation.kind === "edit" && operation.effect)!;
		const fp = buildTaskFingerprint({ workingDir: dir, files: ["a.txt"], includeGit: false });
		const packet = store.buildRecoveryPacket(taskId, { mode: "poda", currentFingerprint: fp })!;
		return { store, task, op, packet, rec: packet.reconciledOps.find((one) => one.opId === op.id)! };
	};

	// Dies after the write, at ledger.record, before the final event.
	const afterDir = folder(t);
	const afterSeed = seeded(afterDir, root);
	writeFileSync(join(afterDir, "a.txt"), "x\n");
	child(afterDir, afterSeed.task.id, 17, "after-write");
	assert.equal(readFileSync(join(afterDir, "a.txt"), "utf8"), "y\n");
	const after = packetOf(afterDir, afterSeed.store.getTask(afterSeed.task.id)!.id);
	assert.equal(after.op.state, "started");
	assert.deepEqual(after.op.files, ["a.txt"]);
	assert.deepEqual(after.op.effect, {
		file: "a.txt",
		before: hashTaskContent(Buffer.from("x\n")),
		after: hashTaskContent(Buffer.from("y\n")),
	});
	assert.equal(after.rec.status, "already_completed");
	assert.equal(after.rec.resolvedState, "completed");
	assert.equal(after.rec.canRetry, false);
	assert.match(after.rec.reason, /matches the expected result|already completed/);

	// Changed by hand afterwards: unknown, not applied.
	writeFileSync(join(afterDir, "a.txt"), "z\n");
	const changed = packetOf(afterDir, afterSeed.task.id);
	assert.equal(changed.rec.resolvedState, "unknown");
	assert.equal(changed.rec.status, "needs_decision");
	assert.equal(changed.rec.canRetry, false);
	assert.notEqual(changed.rec.status, "already_completed");
	assert.match(changed.rec.reason, /does not match before or after|read it before writing/);

	// Dies before the rename: the file is still as before.
	const beforeDir = folder(t);
	const beforeSeed = seeded(beforeDir, root);
	writeFileSync(join(beforeDir, "a.txt"), "x\n");
	child(beforeDir, beforeSeed.task.id, 18, "before-rename");
	assert.equal(readFileSync(join(beforeDir, "a.txt"), "utf8"), "x\n");
	const before = packetOf(beforeDir, beforeSeed.task.id);
	assert.equal(before.op.state, "started");
	assert.equal(before.rec.canRetry, false);
	assert.match(before.rec.reason, /as before/);
});

test("d: rejected without effect, known failure and uncertain result differ in store and packet", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	writeFileSync(join(dir, "a.txt"), "x\n");

	const rejected = await callDelegateTool(edit("a.txt", "absent", "y"), base(dir, { taskId: task.id, taskStore: store }));
	assert.equal(rejected.isError, true);
	const rejectedOp = store.getTask(task.id)!.operations.at(-1)!;
	assert.equal(rejectedOp.kind, "edit");
	assert.equal(rejectedOp.state, "failed");
	assert.equal(rejectedOp.outcome, "rejected");
	assert.deepEqual(rejectedOp.files, undefined);

	const known = await callDelegateTool(
		edit("a.txt", "x", "y"),
		base(dir, { taskId: task.id, taskStore: store, beforeRename: () => { throw new Error("rename boom"); } }),
	);
	assert.equal(known.isError, true);
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "x\n");
	const failedOp = store.getTask(task.id)!.operations.at(-1)!;
	assert.notEqual(failedOp.id, rejectedOp.id);
	assert.equal(failedOp.state, "failed");
	assert.equal(failedOp.outcome, "failed");
	assert.equal(typeof failedOp.note, "string");
	assert.ok(failedOp.note!.length > 0 && failedOp.note!.length <= 240);

	const uncertain = await callDelegateTool(
		edit("a.txt", "x", "y"),
		base(dir, {
			taskId: task.id,
			taskStore: store,
			beforeRename: (target: string) => {
				writeFileSync(target, "otro\n");
				throw new Error("rename boom");
			},
		}),
	);
	assert.equal(uncertain.isError, true);
	assert.match(resultText(uncertain), /read a\.txt before continuing/i);
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "otro\n");
	const uncertainOp = store.getTask(task.id)!.operations.at(-1)!;
	assert.equal(uncertainOp.state, "unknown");
	assert.equal(uncertainOp.outcome, undefined);
	assert.equal(typeof uncertainOp.note, "string");

	const fp = buildTaskFingerprint({ workingDir: dir, files: ["a.txt"], includeGit: false });
	const packet = store.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fp })!;
	assert.equal(packet.reconciledOps.some((one) => one.opId === rejectedOp.id), false, "rejected is not left open");
	const failedRec = packet.reconciledOps.find((one) => one.opId === failedOp.id)!;
	assert.equal(failedRec.resolvedState, "failed");
	assert.equal(failedRec.status, "failed");
	assert.equal(failedRec.canRetry, false);
	assert.match(failedRec.reason, /known failure/);
	const uncertainRec = packet.reconciledOps.find((one) => one.opId === uncertainOp.id)!;
	assert.equal(uncertainRec.resolvedState, "unknown");
	assert.equal(uncertainRec.status, "needs_decision");
	assert.equal(uncertainRec.canRetry, false);
	assert.match(uncertainRec.reason, /does not match before or after|read it before writing/);
	const descriptor = (operation: typeof rejectedOp): string => `${operation.state}:${operation.outcome ?? ""}`;
	assert.equal(new Set([descriptor(rejectedOp), descriptor(failedOp), descriptor(uncertainOp)]).size, 3);
});

test("e: an unapproved test changes neither evidence nor tests; a real failed test does", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { fail: 'node -e "process.exit(1)"' } }));
	const refused = await callDelegateTool({ action: "test", run: "fail" }, base(dir, { taskId: task.id, taskStore: store }));
	assert.equal(refused.isError, true);
	assert.match(resultText(refused), /not approved/);
	const afterRefusal = store.getTask(task.id)!;
	assert.equal(afterRefusal.evidence, "none");
	assert.deepEqual(afterRefusal.tests, []);
	const refusedOp = afterRefusal.operations.at(-1)!;
	assert.equal(refusedOp.kind, "test");
	assert.equal(refusedOp.state, "failed");
	assert.equal(refusedOp.outcome, "rejected");

	approveTest(dir, "fail", home);
	const failed = await callDelegateTool({ action: "test", run: "fail" }, base(dir, { taskId: task.id, taskStore: store }));
	assert.equal(failed.isError, true);
	assert.match(resultText(failed), /test fail: failed/);
	const afterFailure = store.getTask(task.id)!;
	assert.equal(afterFailure.evidence, "failed_checks");
	assert.equal(afterFailure.tests.length, 1);
	assert.equal(afterFailure.tests[0]!.name, "fail");
	assert.equal(afterFailure.tests[0]!.ok, false);
	const failedOp = afterFailure.operations.at(-1)!;
	assert.equal(failedOp.kind, "test");
	assert.equal(failedOp.state, "failed");
	assert.equal(failedOp.outcome, "failed");
	assert.deepEqual(failedOp.files, undefined);
	assert.equal(failedOp.effect, undefined);
});

test("f: final record failure is reported, the file is written and recovery sees it applied", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const noFinal = filePodaTaskStore(dir, {
		root,
		appendFile: (path: string, content: string) => {
			if (content.includes('"state":"completed"')) throw new Error("final log refused");
			appendFileSync(path, content, "utf8");
		},
	});
	writeFileSync(join(dir, "a.txt"), "x\n");
	const result = await callDelegateTool(edit("a.txt", "x", "y"), base(dir, { taskId: task.id, taskStore: noFinal }));
	assert.equal(Boolean(result.isError), false, resultText(result));
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "y\n");
	assert.match(resultText(result), /not recorded/i);
	assert.match(resultText(result), /edit|a\.txt/i);
	const reopened = filePodaTaskStore(dir, { root });
	const opened = reopened.getTask(task.id)!;
	const op = opened.operations.find((operation) => operation.kind === "edit" && operation.effect)!;
	assert.equal(op.state, "started");
	const fp = buildTaskFingerprint({ workingDir: dir, files: ["a.txt"], includeGit: false });
	const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fp })!;
	const rec = packet.reconciledOps.find((one) => one.opId === op.id)!;
	assert.equal(rec.status, "already_completed");
	assert.equal(rec.resolvedState, "completed");
	assert.equal(rec.canRetry, false);
	assert.equal(store.enabled, true);
});

test("f2: final record failure is reported for undo and test too, and recovery sees them uncertain", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	writeFileSync(join(dir, "a.txt"), "x\n");
	const options = base(dir, { taskId: task.id, taskStore: store });
	assert.equal((await callDelegateTool(edit("a.txt", "x", "y"), options)).isError, undefined);

	const noUndoFinal = filePodaTaskStore(dir, {
		root,
		appendFile: (path: string, content: string) => {
			if (content.includes('"kind":"undo"') && content.includes('"state":"completed"')) throw new Error("undo final refused");
			appendFileSync(path, content, "utf8");
		},
	});
	Object.assign(options, { taskStore: noUndoFinal });
	const undone = await callDelegateTool({ action: "undo" }, options);
	assert.equal(undone.isError, undefined, resultText(undone));
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "x\n");
	assert.match(resultText(undone), /not recorded/i);
	const reopenedUndo = filePodaTaskStore(dir, { root });
	const undoOp = reopenedUndo.getTask(task.id)!.operations.filter((operation) => operation.kind === "undo").at(-1)!;
	assert.equal(undoOp.state, "started");

	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { ok: 'node -e "process.exit(0)"' } }));
	approveTest(dir, "ok", home);
	const noTestFinal = filePodaTaskStore(dir, {
		root,
		appendFile: (path: string, content: string) => {
			if (content.includes('"kind":"test"') && content.includes('"state":"completed"')) throw new Error("test final refused");
			appendFileSync(path, content, "utf8");
		},
	});
	const tested = await callDelegateTool({ action: "test", run: "ok" }, base(dir, { taskId: task.id, taskStore: noTestFinal }));
	assert.equal(tested.isError, undefined, resultText(tested));
	assert.match(resultText(tested), /not recorded/i);
	const reopenedTest = filePodaTaskStore(dir, { root });
	const testOp = reopenedTest.getTask(task.id)!.operations.filter((operation) => operation.kind === "test").at(-1)!;
	assert.equal(testOp.state, "started");
	const fp = buildTaskFingerprint({ workingDir: dir, files: ["a.txt"], includeGit: false });
	const packet = reopenedTest.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fp })!;
	const rec = packet.reconciledOps.find((one) => one.opId === testOp.id)!;
	assert.equal(rec.resolvedState, "unknown");
	assert.equal(rec.canRetry, false);
});

test("g: memory disabled edits as before", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	writeFileSync(join(dir, "a.txt"), "x\n");
	const disabled = filePodaTaskStore(dir, { root, disableMemory: true });
	assert.equal(disabled.enabled, false);
	const result = await callDelegateTool(edit("a.txt", "x", "y"), base(dir, { taskId: "task-disabled", taskStore: disabled }));
	assert.equal(result.isError, undefined, resultText(result));
	assert.equal(resultText(result), "edited a.txt:1 (+1 -1)");
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "y\n");
	assert.equal(existsSync(disabled.dir), false);
});

test("i: what somebody writes while the start of an undo is recorded is not overwritten", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	writeFileSync(join(dir, "a.txt"), "x\n");
	const options = base(dir, { taskId: task.id, taskStore: store });
	assert.equal((await callDelegateTool(edit("a.txt", "x", "y"), options)).isError, undefined);
	const slow = filePodaTaskStore(dir, {
		root,
		appendFile: (path: string, content: string) => {
			if (content.includes('"state":"started"')) writeFileSync(join(dir, "a.txt"), "del usuario\n");
			appendFileSync(path, content, "utf8");
		},
	});
	Object.assign(options, { taskStore: slow });
	const undone = await callDelegateTool({ action: "undo" }, options);
	assert.equal(undone.isError, true);
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "del usuario\n");
	const op = store.getTask(task.id)!.operations.at(-1)!;
	assert.deepEqual([op.kind, op.state, op.outcome], ["undo", "failed", "rejected"]);
});

test("j: a test that the user stops is cancelled, not a failed check", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { slow: 'node -e "setTimeout(() => {}, 60000)"' } }));
	approveTest(dir, "slow", home);
	const records: PodaDelegationRecord[] = [];
	const ledger: PodaDelegationLedger = { record: (entry) => void records.push(entry), history: () => records };
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 1_500);
	const stopped = await callDelegateTool({ action: "test", run: "slow" }, base(dir, { taskId: task.id, taskStore: store, ledger }), { signal: stop.signal });
	assert.equal(stopped.isError, true);
	const after = store.getTask(task.id)!;
	assert.equal(after.operations.at(-1)!.state, "cancelled", resultText(stopped));
	assert.equal(after.evidence, "none");
	assert.deepEqual(after.tests, []);
	const direct = records.filter((record) => record.kind === "direct" && record.direct === "test");
	assert.deepEqual(direct.map((record) => record.ok), [undefined], "a cancelled test is recorded, and says neither that it passed nor that it failed");
});

test("k: with memory on and no saved task nothing is written, not even the folder", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	const create = edit("nueva/carpeta/a.txt", "", "x\n");
	const unsaved = await callDelegateTool(create, base(dir, { taskStore: store }));
	assert.equal(unsaved.isError, true);
	assert.match(resultText(unsaved), /no saved task/);
	const failing = filePodaTaskStore(dir, { root, appendFile: () => { throw new Error("append disk full"); } });
	assert.equal((await callDelegateTool(create, base(dir, { taskId: task.id, taskStore: failing }))).isError, true);
	assert.equal(existsSync(join(dir, "nueva")), false);
	assert.equal((await callDelegateTool(create, base(dir, { taskId: task.id, taskStore: store }))).isError, undefined);
	assert.equal(readFileSync(join(dir, "nueva", "carpeta", "a.txt"), "utf8"), "x\n");
});

test("l: a stopped test whose end is not confirmed is uncertain, not a failed check", async (t) => {
	const home = withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { slow: 'node -e "setTimeout(() => {}, 4000)"' } }));
	approveTest(dir, "slow", home);
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 500);
	const stopped = await callDelegateTool({ action: "test", run: "slow" }, base(dir, { taskId: task.id, taskStore: store, stopTree: async () => false }), { signal: stop.signal });
	assert.equal(stopped.isError, true);
	const after = store.getTask(task.id)!;
	assert.equal(after.operations.at(-1)!.state, "unknown", resultText(stopped));
	assert.equal(after.evidence, "none");
});

test("h: undo still walks back several edits with the task store recording them", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const { store, task } = seeded(dir, root);
	writeFileSync(join(dir, "a.txt"), "x\n");
	const options = base(dir, { taskId: task.id, taskStore: store });
	for (const [oldText, newText] of [["x", "y"], ["y", "z"]] as const) {
		const done = await callDelegateTool(edit("a.txt", oldText, newText), options);
		assert.equal(done.isError, undefined, resultText(done));
	}
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "z\n");
	const undoOne = await callDelegateTool({ action: "undo" }, options);
	assert.equal(undoOne.isError, undefined, resultText(undoOne));
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "y\n");
	const undoTwo = await callDelegateTool({ action: "undo" }, options);
	assert.equal(undoTwo.isError, undefined, resultText(undoTwo));
	assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "x\n");
	assert.equal((await callDelegateTool({ action: "undo" }, options)).isError, true);
	const operations = store.getTask(task.id)!.operations.filter((operation) => operation.kind === "edit" || operation.kind === "undo");
	const completed = operations.filter((operation) => operation.state === "completed");
	assert.equal(completed.length >= 4, true);
	assert.ok(completed.filter((operation) => operation.kind === "undo").every((operation) => operation.effect?.file === "a.txt"));
});

test("m: a clean audit verifies the task only when its evidence covers the task's current changes", async (t) => {
	withHome(t);
	const dir = folder(t);
	const root = folder(t);
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
	assert.equal(git("init", "-q").status, 0);
	writeFileSync(join(dir, "a.ts"), "a\n");
	writeFileSync(join(dir, "b.ts"), "b\n");
	assert.equal(git("add", "-A").status, 0);
	assert.equal(git("commit", "--no-verify", "-q", "-m", "base").status, 0);
	const { store, task } = seeded(dir, root);
	const records: PodaDelegationRecord[] = [];
	let sent = 0;
	const agents = [
		{ slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true },
		{ slot: "audit-1", harness: "codex", model: "m2", effort: null, role: "Auditoría", canWrite: false },
	];
	const port = {
		list: () => agents,
		send: ({ slot }: { slot: string }) => ({
			cancel: () => {},
			done: Promise.resolve({
				ok: true,
				text: slot === "audit-1" ? "Audit complete: everything reviewed, no problems found." : "hecho",
				slot,
				harness: slot === "audit-1" ? "codex" : "opencode",
				model: "m",
				sessionId: null,
				durationMs: 10,
				tokens: null,
				notes: [],
				runId: `IDU-${slot}-${++sent}`,
			}),
		}),
	};
	const options = base(dir, { port, taskId: task.id, taskStore: store, ledger: { record: (entry: PodaDelegationRecord) => void records.push(entry), history: () => records } });
	await callDelegateTool({ need: "haz el boton", agent: "work-1" }, options);
	assert.equal((await callDelegateTool(edit("a.ts", "a\n", "a2\n"), options)).isError, undefined);
	assert.equal((await callDelegateTool(edit("b.ts", "b\n", "b2\n"), options)).isError, undefined);
	const partial = await callDelegateTool({ need: "audita los cambios", agent: "audit-1", files: ["a.ts"] }, options);
	assert.equal(partial.isError, undefined, resultText(partial));
	assert.notEqual(store.getTask(task.id)!.evidence, "verified");
	assert.equal(store.readEvents(task.id).some((event) => event.type === "verified"), false);
	const auditEvents = store.readEvents(task.id).filter((event) => (event.type as string) === "audit");
	assert.ok(auditEvents.some((event) => Array.isArray(event.data.files) && (event.data.files as string[]).includes("a.ts")), "the audit keeps what it covered");
	const full = await callDelegateTool({ need: "audita los cambios de IDU-work-1-1", agent: "audit-1", files: ["a.ts", "b.ts"] }, options);
	assert.equal(full.isError, undefined, resultText(full));
	// #872: On disk only facts are persisted (never `evidence: "verified"` or `type: "verified"`); `evaluateTaskVerification` decides.
	assert.notEqual(store.getTask(task.id)!.evidence, "verified");
	assert.equal(store.readEvents(task.id).some((event) => event.type === "verified"), false);
	const snapAfterFull = await captureFileSnapshot(dir);
	const fullVerdict = evaluateTaskVerification({
		taskId: task.id,
		events: store.readEvents(task.id),
		observation: { kind: "complete", treeDigest: snapAfterFull.treeDigest, pathsDigest: snapAfterFull.pathsDigest },
	});
	assert.equal(fullVerdict.state, "verified");
	assert.deepEqual([...fullVerdict.covered].sort(), ["a.ts", "b.ts"]);
	// What a writer that failed left is not known: a clean audit of the rest does not verify the task.
	assert.equal(store.appendEvent(task.id, "op_update", { op: { id: "roto", label: "work-1: x", kind: "agent", state: "failed", writes: true, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() } }).ok, true);
	await callDelegateTool({ need: "audita otra vez los cambios de IDU-work-1-1", agent: "audit-1", files: ["a.ts", "b.ts"] }, options);
	const snapAfterFailed = await captureFileSnapshot(dir);
	const failedVerdict = evaluateTaskVerification({
		taskId: task.id,
		events: store.readEvents(task.id),
		observation: { kind: "complete", treeDigest: snapAfterFailed.treeDigest, pathsDigest: snapAfterFailed.pathsDigest },
	});
	assert.notEqual(failedVerdict.state, "verified");
	assert.equal(store.readEvents(task.id).some((event) => event.type === "verified"), false);
	// Nor is there anything to verify of a task that changed nothing, however clean the audit of what was there.
	const other = seeded(dir, folder(t));
	await callDelegateTool({ need: "audita los cambios de IDU-work-1-1 una vez más", agent: "audit-1", files: ["a.ts", "b.ts"] }, { ...options, taskId: other.task.id, taskStore: other.store });
	assert.equal(records.at(-1)!.clean, true);
	const otherVerdict = evaluateTaskVerification({
		taskId: other.task.id,
		events: other.store.readEvents(other.task.id),
		observation: { kind: "complete", treeDigest: snapAfterFailed.treeDigest, pathsDigest: snapAfterFailed.pathsDigest },
	});
	assert.equal(otherVerdict.state, "unchanged");
});
