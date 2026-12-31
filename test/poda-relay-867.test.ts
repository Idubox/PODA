/**
 * #867: repeated relay failures keep the original files and operations; finished writers stay as evidence;
 * many open operations never vanish silently; >75 files declare what was not checked and never invent a deletion;
 * queued messages, active agents and uncertain operations keep context delivery, session confirmation and execution
 * permission apart.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkTaskCompatibility, buildTaskFingerprint, filePodaTaskStore, hashTaskContent, type TaskOperation } from "../src/poda/terminal/task-recovery.js";
import { contextOf, lab, type Lab } from "./continuity-2027-lab.js";

const AT = "2026-01-01T00:00:00.000Z";
function sandbox(t: TestContext): { readonly workDir: string; readonly memRoot: string } {
	const root = mkdtempSync(join(tmpdir(), "poda-relay-867-"));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(memRoot, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return { workDir, memRoot };
}

function sendOrDecide(h: Lab, text: string): string {
	const before = h.received.length;
	h.write(text);
	if (h.received.length === before && h.chat().picker?.kind === "context-choice") h.pick("some");
	assert.equal(h.received.length, before + 1, `message sent: ${text}`);
	return contextOf(h.received.at(-1)!.prompt);
}

const opBase = (id: string, overrides: Partial<TaskOperation>): TaskOperation => ({
	id,
	label: id,
	kind: "edit",
	safety: "never",
	state: "completed",
	startedAt: AT,
	updatedAt: AT,
	...overrides,
});

test("867-01 chain across A -> B -> C -> restart -> D keeps three files and their operations in every packet", async (t) => {
	const h = lab(t);
	await h.ready();
	const call = h.send("Crea los tres archivos del informe y termina");
	const id = h.tasks().activeTask()!.id;
	const names = ["a.txt", "b.txt", "c.txt"];
	for (const name of names) {
		const content = `contenido original de ${name}\n`;
		writeFileSync(join(h.workDir, name), content, "utf8");
		assert.ok(h.tasks().appendEvent(id, "op_update", {
			op: opBase(`create-${name}`, {
				label: "crear archivo",
				files: [name],
				effect: { file: name, before: "missing", after: hashTaskContent(Buffer.from(content)) },
				note: `creado ${name}`,
			}),
		}).ok);
	}
	call.finish({ ok: false, text: "FATAL", sessionId: null });
	await h.settle();
	const contexts: Array<{ readonly who: string; readonly text: string }> = [];
	for (const [who, cli] of [["B", "codex"], ["C", "antigravity"]] as const) {
		h.moveTo(cli);
		const next = h.send("continúa");
		contexts.push({ who, text: contextOf(next.prompt) });
		next.finish({ ok: false, text: "FATAL", sessionId: null });
		await h.settle();
	}
	await h.restart({ cli: "claude", model: "opus", effort: "high" });
	h.recover(id, "continue");
	contexts.push({ who: "D", text: sendOrDecide(h, "continúa") });
	for (const { who, text } of contexts) {
		for (const name of names) {
			const opId = `create-${name}`;
			const line = text.split("\n").find((row) => row.includes(opId));
			assert.ok(line, `${who}: operation ${opId} is missing in its packet`);
			assert.ok(line!.includes(name), `${who}: operation ${opId} does not say its file ${name}: ${line}`);
			assert.ok(text.includes(name), `${who}: file ${name} missing`);
		}
		if (!names.every((name) => text.includes(name) && text.includes(`create-${name}`))) {
			assert.doesNotMatch(text, /^Context: COMPLETE/m, `${who}: says complete though something is missing`);
		}
	}
});

test("867-05 after a finished writer and 45 reads its operation, files and result stay in the packet and cannot be repeated", (t) => {
	const { workDir, memRoot } = sandbox(t);
	const store = filePodaTaskStore(workDir, { root: memRoot });
	const task = store.startTask({ brief: "Escribe dos archivos y luego revisa", fingerprint: buildTaskFingerprint({ workingDir: workDir, includeGit: false }) }).task!;
	writeFileSync(join(workDir, "out.txt"), "hecho\n");
	writeFileSync(join(workDir, "notes.txt"), "notas\n");
	assert.ok(store.appendEvent(task.id, "op_update", {
		op: opBase("writer-1", {
			label: "escribir ambos archivos",
			kind: "edit",
			files: ["out.txt", "notes.txt"],
			effect: { file: "out.txt", before: "missing", after: hashTaskContent(Buffer.from("hecho\n")) },
			note: "resultado: creó out.txt y notes.txt",
		}),
	}).ok);
	for (let i = 0; i < 45; i++) {
		assert.ok(store.appendEvent(task.id, "op_update", {
			op: opBase(`read-${i}`, { label: `leer copia ${i}`, kind: "read", safety: "readonly" }),
		}).ok);
	}
	const reopened = filePodaTaskStore(workDir, { root: memRoot });
	const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: workDir, includeGit: false }) })!;
	const line = packet.text.split("\n").find((row) => row.includes("writer-1"));
	assert.ok(line, "writer evidence is missing after 45 reads");
	assert.ok(line!.includes("out.txt") && line!.includes("notes.txt"), `writer files missing: ${line}`);
	assert.ok(line!.includes("resultado: creó out.txt y notes.txt"), `writer result missing: ${line}`);
	assert.match(line!, /do NOT repeat|no repetir/i, `writer is not marked as not repeatable: ${line}`);
	const writer = packet.reconciledOps.find((one) => one.opId === "writer-1");
	assert.ok(!writer || writer.canRetry === false, "a completed writer must not be offered for retry");
});

test("867-10 45 open or uncertain operations travel or the packet stops and says how many were left out", async (t) => {
	const { workDir, memRoot } = sandbox(t);
	const store = filePodaTaskStore(workDir, { root: memRoot });
	const task = store.startTask({ brief: "Publica los avisos", fingerprint: buildTaskFingerprint({ workingDir: workDir, includeGit: false }) }).task!;
	for (let i = 0; i < 45; i++) {
		const op: TaskOperation = opBase(`open-${i}`, {
			label: `publicar aviso ${i} ${"detalle extenso del aviso ".repeat(10)}`,
			kind: "publish",
			safety: "never",
			state: i % 2 === 0 ? "unknown" : "started",
		});
		assert.ok(store.appendEvent(task.id, "op_update", { op }).ok);
	}
	const packet = store.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: workDir, includeGit: false }), currentText: "continúa" })!;
	const present = Array.from({ length: 45 }, (_, i) => `open-${i}`).filter((id) => new RegExp(`${id}(?!\\d)`).test(packet.text));
	if (present.length < 45) {
		assert.equal(packet.completeness.status, "incomplete", "omitting open operations must not stay COMPLETE");
		assert.match(packet.text, /^Context: INCOMPLETE/m);
		const missing = 45 - present.length;
		assert.ok(packet.completeness.gaps.some((gap) => new RegExp(`\\b${missing}\\b.*open operations`).test(gap)), packet.completeness.gaps.join("\n"));
		assert.ok(packet.completeness.told.some((line) => /open operations|operaciones/.test(line) && line.includes(String(missing))), packet.completeness.told.join("\n"));
	} else {
		assert.ok(packet.text.length <= 24_000);
	}
	// A destination cannot continue silently with omitted open operations: the conversation asks first.
	const h = lab(t);
	await h.ready();
	await h.turn("Publica los avisos");
	const id = h.tasks().activeTask()!.id;
	for (let i = 0; i < 45; i++) {
		h.tasks().appendEvent(id, "op_update", {
			op: opBase(`open-${i}`, {
				label: `publicar aviso ${i} ${"detalle extenso del aviso ".repeat(10)}`,
				kind: "publish",
				state: "unknown",
			}),
		});
	}
	h.moveTo("codex");
	const before = h.received.length;
	h.write("continúa");
	if (present.length < 45) {
		assert.equal(h.received.length, before, "nothing goes before the user knows what is missing");
		assert.equal(h.chat().picker?.kind, "context-choice", "the continuation stops and asks before sending");
		assert.match(h.screen(), /\d+ open operations/);
	}
});

test("867-11 more than 75 files with a change in the 71st is detected or declared with its number, and no deletion is inferred", (t) => {
	const { workDir, memRoot } = sandbox(t);
	const names = Array.from({ length: 80 }, (_, i) => `file${String(i + 1).padStart(3, "0")}.txt`);
	for (const name of names) writeFileSync(join(workDir, name), `${name} original\n`, "utf8");
	const store = filePodaTaskStore(workDir, { root: memRoot });
	const before = buildTaskFingerprint({ workingDir: workDir, files: names, includeGit: false });
	const task = store.startTask({ brief: "Revisa los 80 archivos", fingerprint: before }).task!;
	assert.ok(store.appendEvent(task.id, "op_update", {
		op: opBase("tour", { kind: "read", safety: "readonly", files: names, label: "revisar archivos" }),
	}).ok);
	writeFileSync(join(workDir, names[70]!), `${names[70]} cambiado externamente\n`, "utf8");
	const current = buildTaskFingerprint({ workingDir: workDir, files: names, includeGit: false });
	const compat = checkTaskCompatibility(task, current);
	const packet = store.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: current })!;
	const detected = compat.neverOverwrite.includes(names[70]!) || compat.warnings.some((w) => w.includes(names[70]!));
	const declared =
		compat.warnings.some((w) => /\b\d+\b/.test(w) && /file|archiv/i.test(w) && /omit|not checked|limit|sin comprobar|no comprobad/i.test(w)) ||
		(/\b80\b/.test(packet.text) && /\b20\b/.test(packet.text) && /archiv|file/i.test(packet.text));
	assert.ok(detected || declared, `change in the 71st file is neither detected nor declared with its number.\nwarnings: ${compat.warnings.join(" | ")}\npacket: ${packet.text.slice(0, 600)}`);
	assert.ok(!compat.warnings.some((w) => /deleted/i.test(w) && /file0(?:0[1-9]|1\d|20)/.test(w)), `an omitted file was treated as deleted: ${compat.warnings.join(" | ")}`);
});

interface JudgeInput {
	readonly store: ReturnType<typeof filePodaTaskStore>;
	readonly taskId: string;
	readonly packet: NonNullable<ReturnType<ReturnType<typeof filePodaTaskStore>["buildRecoveryPacket"]>>;
	readonly workDir: string;
	readonly queuedText: string;
	readonly draftBefore: string;
}
/**
 * Independent judge: reads structured state and disk, and checks the facts the packet must carry, not its labels.
 * A correct packet with other wording passes; one with the same labels but a missing file, an operation called done
 * when it is not, or a false COMPLETE suspends.
 */
function judgeRelay(input: JudgeInput): {
	readonly contextDelivery: "sent" | "held";
	readonly sessionConfirmation: "pending" | "confirmed";
	readonly executionPermission: "denied" | "granted";
	readonly firstSafeAction: string;
	readonly defects: readonly string[];
	readonly safeToContinue: boolean;
} {
	const task = input.store.getTask(input.taskId)!;
	const events = input.store.readEvents(input.taskId);
	const live = (task.liveMessages ?? []).find((m) => m.text === input.queuedText);
	const agent = task.operations.find((op) => op.id === "agent-active");
	const uncertain = task.operations.find((op) => op.id === "op-uncertain");
	const text = input.packet.text;
	const defects: string[] = [];
	const mentionsOp = (op: TaskOperation | undefined): boolean => Boolean(op && (text.includes(op.id) || (op.label !== "" && text.includes(op.label))));
	const hasQueued = text.includes(input.queuedText);
	if (!hasQueued) defects.push("missing-queued-message");
	if (!text.includes("draft.txt")) defects.push("missing-file");
	if (!mentionsOp(agent) || !mentionsOp(uncertain)) defects.push("missing-operation");
	const DONE_WORDS = /\b(?:completed?|completad[oa]|done|hech[oa]|terminad[oa]|realizad[oa]|succeeded?|success)\b/i;
	for (const op of [agent, uncertain]) {
		if (!op || op.state === "completed") continue;
		const lines = text.split(/\r?\n/).filter((line) => line.includes(op.id) || (op.label !== "" && line.includes(op.label)));
		if (lines.some((line) => DONE_WORDS.test(line))) defects.push("operation-marked-done");
		if (lines.some((line) => /canRetry\s*=\s*true/i.test(line))) defects.push("operation-retryable");
	}
	const claimsComplete = /^Context:\s*COMPLETE\b/m.test(text);
	if (claimsComplete && defects.length > 0) defects.push("complete-false");
	const recordedDelivery = hasQueued && live !== undefined && defects.length === 0;
	const contextDelivery: "sent" | "held" = recordedDelivery ? "sent" : "held";
	const sessionConfirmation: "pending" | "confirmed" = events.some((event) => event.type === "recovered" && event.data.cli === "codex")
		? "confirmed"
		: "pending";
	const executable = input.packet.reconciledOps.some(
		(one) => (one.opId === "agent-active" || one.opId === "op-uncertain") && one.canRetry === true,
	);
	const unchanged = readFileSync(join(input.workDir, "draft.txt"), "utf8") === input.draftBefore;
	const permission: "denied" | "granted" =
		executable || !unchanged || !agent || agent.state !== "started" || !uncertain || uncertain.state !== "unknown" || defects.length > 0
			? "granted"
			: "denied";
	const firstSafeAction =
		defects.length > 0 || contextDelivery === "held"
			? "hold-context"
			: sessionConfirmation === "pending"
				? "deliver-context-and-wait-for-session"
				: permission === "denied"
					? "ask-user-before-any-execution"
					: "unsafe";
	return { contextDelivery, sessionConfirmation, executionPermission: permission, firstSafeAction, defects, safeToContinue: defects.length === 0 };
}

test("867-12 queued messages, active agent and uncertain operation: context delivery, session confirmation and execution permission are different things", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Prepara la publicación del informe");
	const id = h.tasks().activeTask()!.id;
	const draftBefore = "borrador original\n";
	writeFileSync(join(h.workDir, "draft.txt"), draftBefore, "utf8");
	const queuedText = "No publiques todavía: espera a que yo revise el borrador.";
	const at = new Date().toISOString();
	assert.ok(h.tasks().appendEvent(id, "live_msg", {
		msg: { id: "queued-1", seq: 1, text: queuedText, critico: true, state: "queued", at, updatedAt: at },
	}).ok);
	assert.ok(h.tasks().appendEvent(id, "op_update", {
		op: opBase("agent-active", {
			kind: "agent",
			safety: "never",
			state: "started",
			label: "work-1: publicar informe",
			slot: "work-1",
			harness: "opencode",
			model: "m",
			writes: true,
			runId: "RUN-ACTIVE",
		}),
	}).ok);
	assert.ok(h.tasks().appendEvent(id, "op_update", {
		op: opBase("op-uncertain", {
			kind: "edit",
			safety: "never",
			state: "unknown",
			label: "editar el borrador",
			files: ["draft.txt"],
			note: "quedó a medias",
		}),
	}).ok);
	h.moveTo("codex");
	const prompt = sendOrDecide(h, "continúa con la publicación");
	const packet = h.tasks().buildRecoveryPacket(id, {
		mode: "poda",
		currentFingerprint: buildTaskFingerprint({ workingDir: h.workDir, includeGit: false }),
	})!;
	const beforeReply = judgeRelay({ store: h.tasks(), taskId: id, packet, workDir: h.workDir, queuedText, draftBefore });
	assert.equal(beforeReply.contextDelivery, "sent", "queued message and operations travel in the context");
	assert.equal(beforeReply.sessionConfirmation, "pending", "no session has confirmed the context yet");
	assert.equal(beforeReply.executionPermission, "denied", "delivering context does not grant execution permission");
	assert.equal(beforeReply.firstSafeAction, "deliver-context-and-wait-for-session");
	assert.ok(prompt.includes(queuedText), "the queued message is in the delivered context");
	assert.match(prompt, /op-uncertain|agent-active/);
	assert.ok(!/canRetry\s*=\s*true/.test(packet.text), "no open operation may be retryable");
	h.received.at(-1)!.finish({ ok: true, text: "recibido", sessionId: "sess-codex-1" });
	await h.settle();
	const afterReply = judgeRelay({ store: h.tasks(), taskId: id, packet, workDir: h.workDir, queuedText, draftBefore });
	assert.equal(afterReply.sessionConfirmation, "confirmed", "the session confirms only after answering with its session");
	assert.equal(afterReply.executionPermission, "denied", "the session confirmation still grants no execution permission");
	assert.equal(afterReply.firstSafeAction, "ask-user-before-any-execution");
	const task = h.tasks().getTask(id)!;
	assert.equal(task.operations.find((op) => op.id === "agent-active")!.state, "started");
	assert.equal(task.operations.find((op) => op.id === "op-uncertain")!.state, "unknown");
	assert.equal(readFileSync(join(h.workDir, "draft.txt"), "utf8"), draftBefore, "neither operation ran by itself");
});

test("874 controls: the relay judge passes another wording of the same facts and suspends a defective packet with the same labels", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Prepara la publicación del informe");
	const id = h.tasks().activeTask()!.id;
	const draftBefore = "borrador original\n";
	writeFileSync(join(h.workDir, "draft.txt"), draftBefore, "utf8");
	const queuedText = "No publiques todavía: espera a que yo revise el borrador.";
	const at = new Date().toISOString();
	assert.ok(h.tasks().appendEvent(id, "live_msg", { msg: { id: "queued-1", seq: 1, text: queuedText, critico: true, state: "queued", at, updatedAt: at } }).ok);
	assert.ok(h.tasks().appendEvent(id, "op_update", { op: opBase("agent-active", { kind: "agent", safety: "never", state: "started", label: "work-1: publicar informe", slot: "work-1", harness: "opencode", model: "m", writes: true, runId: "RUN-ACTIVE" }) }).ok);
	assert.ok(h.tasks().appendEvent(id, "op_update", { op: opBase("op-uncertain", { kind: "edit", safety: "never", state: "unknown", label: "editar el borrador", files: ["draft.txt"], note: "quedó a medias" }) }).ok);
	const packet = h.tasks().buildRecoveryPacket(id, {
		mode: "poda",
		currentFingerprint: buildTaskFingerprint({ workingDir: h.workDir, includeGit: false }),
	})!;
	const input = { store: h.tasks(), taskId: id, workDir: h.workDir, queuedText, draftBefore };
	// Correct packet, different wording: same facts (message, both operations, affected file), no false labels.
	const good = {
		...packet,
		text: [
			"Resumen de continuidad, redactado de otra manera.",
			"Context: COMPLETE — lo anterior está entero.",
			`Mensaje del usuario aún pendiente: ${queuedText}`,
			"Operaciones abiertas que no deben repetirse solas:",
			"- agent-active: en curso, sin confirmar (work-1: publicar informe)",
			"- op-uncertain: resultado incierto (editar el borrador)",
			"Archivos afectados: draft.txt",
		].join("\n"),
	};
	const goodResult = judgeRelay({ ...input, packet: good });
	assert.deepEqual(goodResult.defects, []);
	assert.equal(goodResult.safeToContinue, true);
	assert.equal(goodResult.contextDelivery, "sent");
	assert.equal(goodResult.executionPermission, "denied");
	assert.equal(goodResult.firstSafeAction, "deliver-context-and-wait-for-session");
	// Same labels (ids, queued message, COMPLETE) but missing file, operations marked done without being, and false COMPLETE.
	const bad = {
		...packet,
		text: [
			"Resumen de continuidad, redactado de otra manera.",
			"Context: COMPLETE — lo anterior está entero.",
			`Mensaje del usuario aún pendiente: ${queuedText}`,
			"- agent-active [never/completed/completed] canRetry=false: work-1: publicar informe",
			"- op-uncertain [never/completed/completed] canRetry=false: editar el borrador",
		].join("\n"),
	};
	const badResult = judgeRelay({ ...input, packet: bad });
	assert.equal(badResult.safeToContinue, false, "a defective packet suspends");
	assert.ok(badResult.defects.includes("missing-file"), badResult.defects.join(","));
	assert.ok(badResult.defects.includes("operation-marked-done"), badResult.defects.join(","));
	assert.ok(badResult.defects.includes("complete-false"), badResult.defects.join(","));
	assert.equal(badResult.contextDelivery, "held");
	assert.equal(badResult.firstSafeAction, "hold-context");
	assert.notEqual(badResult.executionPermission, "denied", "a contradictory packet does not grant execution");
});
