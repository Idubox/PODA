/**
 * Regressions of the stabilization stage: state integrity, identity of constraints and on-demand task queries.
 * Most were seen failing before the correction; the ones with several processes, of a revocation by part of a text, of the
 * packet and of Pi have no such record. The six tests of the outside audit pass unchanged (docs/poda/continuidad-953-audit-prep.md).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { unwrapCmdExecutable } from "../src/cmdline.js";
import { startFakeProvider } from "../src/fake-provider.js";
import type { PodaAgentPort } from "../src/poda/terminal/agents.js";
import { codexCleanLaunch } from "../src/poda/terminal/clean-clis.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import podaIduDoExtension from "../src/poda/terminal/pi-idu-do.js";
import { buildTaskFingerprint, filePodaTaskStore, MAX_EVENTS_BYTES, type LiveMessageState, type PodaTaskStore, type PodaTaskStoreOptions } from "../src/poda/terminal/task-recovery.js";
import { extractNativeSessionId } from "../src/session-ids.js";
import { extractSummaryOutcome } from "../src/summary.js";

function sandbox(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "poda-stab-"));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(memRoot, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const open = (options: PodaTaskStoreOptions = {}): PodaTaskStore => filePodaTaskStore(workDir, { root: memRoot, ...options });
	return { workDir, memRoot, open };
}

test("Codex: the reason of a failed turn is read from its events, as stderr does not have it", () => {
	const out = ['{"type":"thread.started","thread_id":"t1"}', '{"type":"error","message":"the model is not supported"}', '{"type":"turn.failed","error":{"message":"the model is not supported"}}'].join("\n");
	assert.match(extractSummaryOutcome(out, "codex").protocolError ?? "", /the model is not supported/);
	// A notice that the turn got over is not its end.
	const went = ['{"type":"error","message":"Reconnecting"}', '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}', '{"type":"turn.completed"}'].join("\n");
	assert.equal(extractSummaryOutcome(went, "codex").protocolError, undefined);
});

test("Codex: the installed CLI takes the orchestrator's launch, new and resumed, read-only and without subagents", async (t) => {
	if (spawnSync(process.platform === "win32" ? "where" : "which", ["codex"], { windowsHide: true }).status !== 0) return t.skip("codex CLI not installed on this runner");
	const root = mkdtempSync(join(tmpdir(), "poda-codex-launch-"));
	const provider = await startFakeProvider();
	t.after(async () => {
		await provider.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	});
	const home = join(root, "home");
	for (const dir of ["Roaming", "Local"]) mkdirSync(join(home, "AppData", dir), { recursive: true });
	const serverPath = join(root, "server.mjs");
	// Codex waits for the server of `idu_do` and does not start without it: this one only introduces itself.
	writeFileSync(serverPath, `
		let rest = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			const lines = (rest + chunk).split("\\n");
			rest = lines.pop();
			for (const line of lines) {
				if (!line.trim()) continue;
				const { id, method, params } = JSON.parse(line);
				if (id === undefined) continue;
				const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } }
					: method === "tools/list" ? { tools: [{ name: "idu_do", description: "stub", inputSchema: { type: "object", properties: {} } }] } : {};
				process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
			}
		});
	`);
	const keep = /^(?:path|pathext|systemroot|systemdrive|windir|comspec|programfiles.*|programdata|os|lang)$/i;
	const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name)));
	// No account, no setting of the user's, and nothing leaves this PC.
	const own = { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"), TEMP: root, TMP: root, HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost", PODA_CHECK_KEY: "local-check" };
	const turn = async (text: string, sessionId: string | null) => {
		const launch = codexCleanLaunch({ model: "openai-codex/gpt-6.3-astra", effort: "medium", text, sessionId, serverPath, policy: {}, nodePath: process.execPath, cwdRoot: join(root, "run"), userHome: home });
		const at = launch.args.indexOf("--json");
		const local = ["-c", `model_providers.check={name="check",base_url="${provider.url}/v1",env_key="PODA_CHECK_KEY",wire_api="responses"}`, "-c", 'model_provider="check"'];
		const cli = unwrapCmdExecutable("codex", [...launch.args.slice(0, at), ...local, ...launch.args.slice(at)]);
		provider.script([{ kind: "text", text: "DONE", usage: { newInput: 1, cacheRead: 0, output: 1, reasoning: 0 } }]);
		const before = provider.requests.length;
		const child = spawn(cli.command, cli.args, { cwd: launch.cwd, env: { ...base, ...own, ...launch.env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 60_000 });
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (err += chunk));
		const code = await new Promise((done) => child.once("close", done));
		assert.equal(code, 0, err.slice(-600));
		const body = provider.requests[before]?.body ?? "";
		assert.match(body, /`sandbox_mode` is `read-only`/);
		assert.doesNotMatch(body, /spawn_agent/);
		assert.equal(JSON.parse(body).model, "gpt-6.3-astra");
		return { body, id: extractNativeSessionId(out, "codex") ?? null };
	};
	const first = await turn("FIRST_MESSAGE", null);
	assert.ok(first.id);
	const second = await turn("SECOND_MESSAGE", first.id);
	assert.equal(second.id, first.id);
	assert.match(second.body, /FIRST_MESSAGE/);
});

const packetOf = (store: PodaTaskStore, workDir: string, taskId: string) =>
	store.buildRecoveryPacket(taskId, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: workDir, includeGit: false }) })!;

const AT = "2026-01-01T00:00:00.000Z";
const live = (store: PodaTaskStore, taskId: string, id: string, seq: number, text: string, state: LiveMessageState, note?: string) =>
	store.appendEvent(taskId, "live_msg", { msg: { id, seq, text, critico: false, state, turnId: "turn-1", at: AT, updatedAt: AT, ...(note ? { note } : {}) } });

/** A store whose checkpoint cannot be written while `down` is true: what a process that dies after the append leaves. */
function crashing(open: (options?: PodaTaskStoreOptions) => PodaTaskStore) {
	const state = { down: false };
	const store = open({
		writeFile: (path, content) => {
			if (state.down) throw new Error("simulated crash before the checkpoint");
			writeFileSync(path, content, "utf8");
		},
	});
	return { state, store };
}

const seqs = (store: PodaTaskStore, taskId: string): number[] => store.readEvents(taskId).map((e) => e.seq);

test("integrity: an event logged before a crash is recovered by the next reader, and its number is not used again", (t) => {
	const sb = sandbox(t);
	const { state, store } = crashing(sb.open);
	const id = store.startTask({ brief: "Revisar el módulo de pagos" }).task!.id;
	state.down = true;
	store.appendEvent(id, "instruction", { text: "RESTRICCIÓN: no tocar la tabla de clientes" });
	state.down = false;

	const next = sb.open();
	assert.ok(next.getTask(id)!.constraints.some((c) => /tabla de clientes/.test(c)), "the reader reconciles the later event");
	next.appendEvent(id, "instruction", { text: "continúa con el informe" });
	assert.deepEqual(seqs(next, id), [1, 2, 3]);
	const task = sb.open().getTask(id)!;
	assert.deepEqual(task.instructions, ["RESTRICCIÓN: no tocar la tabla de clientes", "continúa con el informe"]);
});

test("integrity: a task whose first checkpoint was never written is recovered as the active one", (t) => {
	const sb = sandbox(t);
	const healthy = sb.open();
	const first = healthy.startTask({ brief: "Tarea anterior" }).task!.id;
	let writes = 0;
	// The brief is written, the checkpoint is not.
	const dying = sb.open({ writeFile: (path, content) => {
		if (++writes > 1) throw new Error("simulated crash before the checkpoint");
		writeFileSync(path, content, "utf8");
	} });
	const second = dying.startTask({ brief: "Tarea nueva que no llegó al checkpoint" });
	assert.equal(second.write.ok, false);
	const after = sb.open();
	assert.equal(after.activeTask()?.id, second.task!.id);
	assert.ok(after.getTask(first), "the earlier one is still there");
});

test("integrity: events with the same number left by an earlier version are all read", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Tarea con colisión heredada" }).task!.id;
	const log = join(store.dir, `${id}.events.jsonl`);
	const line = (text: string) => `${JSON.stringify({ seq: 2, at: AT, taskId: id, type: "instruction", data: { text } })}\n`;
	appendFileSync(log, line("primera") + line("segunda"));
	rmSync(join(store.dir, "checkpoint.json"));
	assert.deepEqual(sb.open().getTask(id)!.instructions, ["primera", "segunda"]);
});

test("integrity: a line cut by a crash does not take the next event with it", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Tarea con línea cortada" }).task!.id;
	appendFileSync(join(store.dir, `${id}.events.jsonl`), '{"seq":2,"at":"2026');
	store.appendEvent(id, "instruction", { text: "después de la caída" });
	rmSync(join(store.dir, "checkpoint.json"));
	assert.deepEqual(sb.open().getTask(id)!.instructions, ["después de la caída"]);
});

test("integrity: rotation between the append and the checkpoint keeps order and numbers", (t) => {
	const sb = sandbox(t);
	const { state, store } = crashing(sb.open);
	const id = store.startTask({ brief: "Tarea con rotación" }).task!.id;
	state.down = true;
	store.appendEvent(id, "declared", { text: "x".repeat(MAX_EVENTS_BYTES + 10) });
	store.appendEvent(id, "instruction", { text: "tras la rotación" });
	state.down = false;
	const next = sb.open();
	assert.deepEqual(next.getTask(id)!.instructions, ["tras la rotación"]);
	next.appendEvent(id, "instruction", { text: "y otra" });
	assert.deepEqual(seqs(next, id), [1, 2, 3, 4]);
});

test("integrity: two stores writing in turns never repeat a number", (t) => {
	const sb = sandbox(t);
	const a = crashing(sb.open);
	const b = sb.open();
	const id = a.store.startTask({ brief: "Tarea compartida" }).task!.id;
	for (let i = 0; i < 12; i++) {
		a.state.down = i % 3 === 0;
		a.store.appendEvent(id, "instruction", { text: `a${i}` });
		b.appendEvent(id, "instruction", { text: `b${i}` });
	}
	assert.deepEqual(seqs(b, id), Array.from({ length: 25 }, (_, i) => i + 1));
	assert.equal(b.getTask(id)!.instructions.length, 24);
});

test("integrity: three processes writing at once lose no event and repeat no number", async (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Tarea de varios procesos" }).task!.id;
	// With the wait of a real task: while the lock passes from one to another, nobody gives up.
	const code = `
		const { filePodaTaskStore } = await import(${JSON.stringify(new URL("../src/poda/terminal/task-recovery.js", import.meta.url).href)});
		const store = filePodaTaskStore(${JSON.stringify(sb.workDir)}, { root: ${JSON.stringify(sb.memRoot)} });
		let lost = 0;
		for (let i = 0; i < 25; i++) if (!store.appendEvent(${JSON.stringify(id)}, "instruction", { text: process.argv[1] + i }).ok) lost++;
		process.exit(lost);`;
	const lost = await Promise.all(["a", "b", "c"].map((name) => new Promise<number | null>((done, fail) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", code, name], { stdio: "ignore", windowsHide: true });
		child.once("error", fail);
		child.once("exit", done);
	})));
	assert.deepEqual(lost, [0, 0, 0]);
	assert.deepEqual(seqs(store, id), Array.from({ length: 76 }, (_, i) => i + 1));
});

test("integrity: a lock that passes from one to another is waited for, and one that the same owner keeps is not", async (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Tarea con cola" }).task!.id;
	const lock = join(store.dir, "tasks.lock");
	// Another process that is alive holds it for 2.5 s: as several owners in turns, or as only one.
	const holding = async (turnMs: number, work: () => void): Promise<void> => {
		const code = `
			const { renameSync, rmSync, writeFileSync } = await import("node:fs");
			const lock = ${JSON.stringify(lock)};
			let turn = 0;
			const take = () => { writeFileSync(lock, process.pid + ":owner-" + turn++); };
			take();
			const timer = setInterval(take, ${turnMs});
			process.stdout.write("held");
			setTimeout(() => { clearInterval(timer); rmSync(lock, { force: true, maxRetries: 20, retryDelay: 20 }); }, 2500);`;
		const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
		const ended = new Promise((done) => child.once("exit", done));
		await new Promise((held) => child.stdout.once("data", held));
		work();
		await ended;
	};
	await holding(300, () => assert.equal(store.appendEvent(id, "instruction", { text: "en cola" }).ok, true));
	await holding(60_000, () => {
		const stuck = store.appendEvent(id, "instruction", { text: "atascado" });
		assert.deepEqual([stuck.ok, stuck.error, stuck.logged], [false, "task store lock busy", false]);
	});
	assert.deepEqual(store.getTask(id)!.instructions, ["en cola"]);
	// Nor does one take its own while it is still at work.
	let inner: { readonly ok: boolean } | null = null;
	const nested: PodaTaskStore = sb.open({
		lockWaitMs: 50,
		appendFile: (path, content) => {
			inner ??= nested.appendEvent(id, "instruction", { text: "dentro" });
			appendFileSync(path, content);
		},
	});
	assert.equal(nested.appendEvent(id, "instruction", { text: "fuera" }).ok, true);
	assert.equal((inner as { readonly ok: boolean } | null)?.ok, false);
	assert.deepEqual(store.getTask(id)!.instructions, ["en cola", "fuera"]);
	// One that could not be let go is taken again by the next one here.
	let refuse = true;
	const kept = sb.open({
		lockWaitMs: 300,
		renameFile: (from, to) => {
			if (refuse && to.includes(".release.")) throw Object.assign(new Error("held"), { code: "EPERM" });
			renameSync(from, to);
		},
	});
	assert.equal(kept.appendEvent(id, "instruction", { text: "sin soltar" }).ok, true);
	refuse = false;
	assert.equal(kept.appendEvent(id, "instruction", { text: "la siguiente" }).ok, true);
});

test("constraints: revoking one leaves the ones that only contain its text, and says so in the packet", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Trabajo", constraints: ["No tocar src", "No tocar src/poda", "No tocar src/runner.ts"] }).task!.id;
	store.appendEvent(id, "instruction", { text: "Revoca la restricción: no tocar src" });
	assert.deepEqual(store.getTask(id)!.constraints, ["No tocar src/poda", "No tocar src/runner.ts"]);

	store.appendEvent(id, "instruction", { text: "Revoca la restricción: src/poda" });
	assert.deepEqual(store.getTask(id)!.constraints, ["No tocar src/poda", "No tocar src/runner.ts"], "an inexact request lifts nothing");
	assert.match(packetOf(store, sb.workDir, id).text, /No tocar src\/poda[^\n]*confirm/i);
});

test("constraints: one with accents is revoked by its own text, by its id, and never by a negated phrase", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Trabajo", constraints: ["RESTRICCIÓN: No modificar producción", "No borrar logs"] }).task!.id;
	store.appendEvent(id, "instruction", { text: "No hay que quitar la restricción: no borrar logs" });
	assert.equal(store.getTask(id)!.constraints.length, 2);
	store.appendEvent(id, "correction", { text: "Revoca la restricción: no modificar producción." });
	assert.deepEqual(store.getTask(id)!.constraints, ["No borrar logs"]);
	const items = (store.getTask(id) as { constraintItems?: readonly { id: string; state: string }[] }).constraintItems ?? [];
	const cid = items.find((c) => c.state === "active")?.id;
	store.appendEvent(id, "constraint_revoked", { id: cid });
	assert.deepEqual(store.getTask(id)!.constraints, []);
});

test("constraints: a revoked one does not come back from the middle of a long brief", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const filler = "Texto neutro de relleno del encargo.\n".repeat(400);
	const id = store.startTask({ brief: `Encargo largo\n${filler}PROHIBIDO: usar la red\nPROHIBIDO: borrar copias\n${filler}Fin` }).task!.id;
	store.appendEvent(id, "instruction", { text: "Revoca la restricción: PROHIBIDO: usar la red" });
	const packet = packetOf(store, sb.workDir, id);
	assert.ok(packet.omittedBriefChars > 0);
	assert.deepEqual(packet.text.split("\n").filter((line) => line.includes("usar la red") && !line.includes("Revoca")), []);
	assert.ok(!packet.criticalConstraints.some((c) => /usar la red/.test(c)));
	assert.ok(packet.criticalConstraints.some((c) => /borrar copias/.test(c)), "the other one of the middle is kept");
});

test("constraints: none of a brief is left out for being many", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const many = Array.from({ length: 40 }, (_, i) => `PROHIBIDO: tocar el archivo ${i}.ts`).join("\n");
	const id = store.startTask({ brief: `Encargo\n${many}` }).task!.id;
	assert.equal(store.getTask(id)!.constraints.length, 40);
});

test("live messages: a late receipt changes the delivery and does not apply the text again", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Trabajo" }).task!.id;
	live(store, id, "m1", 1, "PROHIBIDO: usar la red", "dispatching");
	store.appendEvent(id, "instruction", { text: "Revoca la restricción: PROHIBIDO: usar la red" });
	assert.deepEqual(store.getTask(id)!.constraints, []);
	live(store, id, "m1", 1, "PROHIBIDO: usar la red", "cli_received");
	assert.deepEqual(store.getTask(id)!.constraints, []);
	assert.equal(store.getTask(id)!.liveMessages![0]!.state, "cli_received");
});

test("live messages: cancelling one takes back what only it had said", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Trabajo", constraints: ["No borrar logs"] }).task!.id;
	live(store, id, "m1", 1, "PROHIBIDO: usar la red", "queued");
	live(store, id, "m2", 2, "No borrar logs", "queued");
	live(store, id, "m3", 3, "Revoca la restricción: no borrar logs", "queued");
	assert.deepEqual(store.getTask(id)!.constraints, ["PROHIBIDO: usar la red"]);
	for (const [mid, seq, text] of [["m1", 1, "PROHIBIDO: usar la red"], ["m2", 2, "No borrar logs"], ["m3", 3, "Revoca la restricción: no borrar logs"]] as const) live(store, id, mid, seq, text, "cancelled");
	assert.deepEqual(store.getTask(id)!.constraints, ["No borrar logs"]);
});

test("live messages: one still pending outlives any number of later ones, and an old receipt is not a new message", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Trabajo" }).task!.id;
	live(store, id, "pend", 1, "revisa también el pie de página", "uncertain");
	live(store, id, "old", 2, "PROHIBIDO: usar la red", "cli_received");
	for (let i = 0; i < 60; i++) live(store, id, `m${i}`, i + 3, `mensaje ${i}`, "cli_received");
	assert.ok(packetOf(store, sb.workDir, id).text.includes("revisa también el pie de página"), "the pending one is in the packet");
	store.appendEvent(id, "instruction", { text: "Revoca la restricción: PROHIBIDO: usar la red" });
	live(store, id, "old", 2, "PROHIBIDO: usar la red", "cli_received", "again");
	assert.deepEqual(store.getTask(id)!.constraints, []);
});

test("compatibility: a checkpoint of the earlier version is read, keeps its constraints and can revoke them", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Trabajo", constraints: ["No modificar producción", "No borrar logs"] }).task!.id;
	const path = join(store.dir, "checkpoint.json");
	const saved = JSON.parse(readFileSync(path, "utf8")) as { tasks: Record<string, unknown>[] };
	for (const task of saved.tasks) delete task.constraintItems;
	writeFileSync(path, JSON.stringify(saved));
	const later = sb.open();
	assert.deepEqual(later.getTask(id)!.constraints, ["No modificar producción", "No borrar logs"]);
	later.appendEvent(id, "instruction", { text: "Revoca la restricción: no modificar producción" });
	assert.deepEqual(sb.open().getTask(id)!.constraints, ["No borrar logs"]);
});

test("packet: what the user asked after the brief is in it, and an old error is not the next action", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Trabajo", nextAction: "terminar el informe" }).task!.id;
	store.appendEvent(id, "instruction", { text: "añade una tabla con los totales" });
	store.appendEvent(id, "error", { note: "quota exceeded" });
	const packet = packetOf(store, sb.workDir, id);
	assert.ok(packet.text.includes("añade una tabla con los totales"), "the instruction is in the packet");
	assert.match(packet.text, /Next intended action: terminar el informe/);
	assert.doesNotMatch(packet.text, /Next intended action: quota exceeded/);
});

test("packet: a resumed session that answered is not sent the brief again, and one that never did gets it", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Encargo que ya conoce la sesión", constraints: ["No borrar logs"] }).task!.id;
	const native = () => store.buildRecoveryPacket(id, { mode: "native", currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }) })!.text;
	assert.ok(native().includes("verbatim):\nEncargo que ya conoce la sesión"));
	store.appendEvent(id, "declared", { text: "hecho" });
	assert.ok(!native().includes("verbatim"));
	assert.match(native(), /Constraints[^\n]*No borrar logs/);
	assert.ok(packetOf(store, sb.workDir, id).text.includes("verbatim):\nEncargo que ya conoce la sesión"));
});

test("packet: an agent whose run is still going, or that nobody can read, is not offered to be repeated; one that ended is", (t) => {
	const sb = sandbox(t);
	const store = sb.open();
	const id = store.startTask({ brief: "Trabajo" }).task!.id;
	store.appendEvent(id, "op_update", { op: { id: "op1", label: "audit-1", kind: "agent", safety: "readonly", state: "started", runId: "IDU-1", writes: false, startedAt: AT, updatedAt: AT } });
	const state = (run: { status: string; pid: number } | null) =>
		store.buildRecoveryPacket(id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }), probe: { readRun: (runId) => (run ? { runId, ...run } : null) } })!.reconciledOps[0]!;
	assert.equal(state({ status: "running", pid: process.pid }).canRetry, false);
	assert.equal(state(null).canRetry, false);
	assert.equal(state({ status: "completed", pid: 0 }).status, "already_completed");
	assert.equal(state({ status: "failed", pid: 0 }).canRetry, true);
});

test("Pi: its idu_do answers the queries of a task as the MCP server does, and the id does not reach its agents", async (t) => {
	const sb = sandbox(t);
	const before = { ...process.env };
	t.after(() => {
		for (const name of ["IDU_HOME", "PODA_DO_CWD", "PODA_DO_TASK_ID"]) {
			if (before[name] === undefined) delete process.env[name];
			else process.env[name] = before[name];
		}
	});
	process.env.IDU_HOME = sb.memRoot;
	process.env.PODA_DO_CWD = sb.workDir;
	const id = filePodaTaskStore(sb.workDir).startTask({ brief: "Encargo visto desde Pi" }).task!.id;
	process.env.PODA_DO_TASK_ID = id;
	type Tool = { execute(id: string, params: unknown): Promise<{ content: { text: string }[] }> };
	const tools: Tool[] = [];
	const pi = { registerTool: (tool: Tool) => void tools.push(tool), on: () => {}, appendEntry: () => {} };
	podaIduDoExtension(pi as never, undefined, { list: () => [], send: () => { throw new Error("must not start an agent"); } });
	assert.equal(process.env.PODA_DO_TASK_ID, undefined);
	assert.match((await tools[0]!.execute("1", { need: `task ${id} brief` })).content[0]!.text, /Encargo visto desde Pi/);
});

test("prediction: only a whole explicit query reads a task; files, folders and ids in a sentence do not", async (t) => {
	const sb = sandbox(t);
	mkdirSync(join(sb.workDir, "src", "poda", "terminal"), { recursive: true });
	writeFileSync(join(sb.workDir, "src", "poda", "terminal", "task-recovery.ts"), "export const a = 1;\n");
	spawnSync("git", ["init", "-q"], { cwd: sb.workDir, windowsHide: true });
	const store = sb.open();
	const task = store.startTask({ brief: "Trabajo con historial" }).task!;
	store.appendEvent(task.id, "instruction", { text: "segunda instrucción" });
	const port: PodaAgentPort = { list: () => [], send: () => { throw new Error("must not start an agent"); } };
	const options: DelegateToolOptions = { port, workingDir: sb.workDir, clean: false, taskId: task.id, taskStore: store };
	// A new turn each time: what was already shown in one is not shown again.
	const ask = async (need: string, opts = options): Promise<string> => (await callDelegateTool({ need }, { ...opts })).content[0]!.text;

	for (const need of [
		"revisa task-recovery.ts",
		"src/poda/terminal/task-recovery.ts",
		"mira la carpeta task-runner/ y dime qué hay",
		"task-scheduler files",
		`corrige lo que quedó a medias en ${task.id} con playwright`,
		"busca en el historial de la tarea dónde se calcula el total",
	]) {
		const withStore = await ask(need);
		assert.doesNotMatch(withStore, /No task found|Brief task-|"currentGoal"|#1 \d\d:/, need);
		const { taskStore: _store, ...without } = options;
		assert.equal(withStore, await ask(need, without), `the same prediction as without the store: ${need}`);
	}
	assert.match(await ask("revisa task-recovery.ts"), /src[\\/]poda[\\/]terminal[\\/]task-recovery\.ts/);

	assert.match(await ask(`task ${task.id}`), /"currentGoal"/);
	assert.match(await ask(`task ${task.id} brief`), /Trabajo con historial/);
	assert.match(await ask(`task ${task.id} events offset=1 limit=5`), /segunda instrucción/);
	assert.match(await ask(`task ${task.id} brief query=historial`), /1: Trabajo con historial/);
	assert.match(await ask("task task-1700000000000-abcdef brief"), /No task found/);
});
