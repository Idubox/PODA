/**
 * What the independent audit of #865, #867 and #869 found: locks that two could hold, continuations that lost something
 * without saying it, and references that were resolved to the wrong answer or declared complete without being it.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { labelsIn } from "../src/poda/terminal/task-context.js";
import { buildTaskFingerprint, filePodaTaskStore, hashTaskContent, referenceKey, type PodaTaskStore, type TaskOperation } from "../src/poda/terminal/task-recovery.js";
import { contextOf, lab, type Lab } from "./continuity-2027-lab.js";

const AT = "2026-01-01T00:00:00.000Z";
function sandbox(t: TestContext): { readonly workDir: string; readonly memRoot: string } {
	const root = mkdtempSync(join(tmpdir(), "poda-audit-relay-"));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(memRoot, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return { workDir, memRoot };
}
const fingerprint = (workDir: string) => buildTaskFingerprint({ workingDir: workDir, includeGit: false });
const operation = (id: string, more: Partial<TaskOperation>): TaskOperation => ({ id, label: id, kind: "edit", safety: "never", state: "completed", startedAt: AT, updatedAt: AT, ...more });
const packetOf = (store: PodaTaskStore, id: string, workDir: string, currentText?: string) =>
	store.buildRecoveryPacket(id, { mode: "poda", currentFingerprint: fingerprint(workDir), ...(currentText !== undefined ? { currentText } : {}) })!;
/** A task with those turns, as the screen writes them, without paying one for each. */
function conversation(t: TestContext, turns: readonly (readonly [string, string])[]): { readonly store: PodaTaskStore; readonly id: string; readonly workDir: string; readonly seqs: readonly number[] } {
	const { workDir, memRoot } = sandbox(t);
	const store = filePodaTaskStore(workDir, { root: memRoot });
	const id = store.startTask({ brief: "Encargo de prueba", fingerprint: fingerprint(workDir) }).task!.id;
	const seqs = turns.map(([text, reply]) => {
		assert.ok(store.appendEvent(id, "instruction", { text }).ok);
		const said = store.appendEvent(id, "declared", { text: reply.slice(0, 180), reply, by: "claude/opus" });
		assert.ok(said.ok);
		return said.seq!;
	});
	return { store, id, workDir, seqs };
}

test("lock: the new lock of another process is never taken away, not even for an instant", (t) => {
	const { workDir, memRoot } = sandbox(t);
	const store = filePodaTaskStore(workDir, { root: memRoot });
	const id = store.startTask({ brief: "carrera" }).task!.id;
	const lockPath = join(store.dir, "tasks.lock");
	const old = new Date(Date.now() - 60_000);
	writeFileSync(lockPath, "999999:old-owner", "utf8");
	utimesSync(lockPath, old, old);
	const fresh = `${process.pid}:new-owner`;
	const moved: string[] = [];
	let replaced = false;
	const racer = filePodaTaskStore(workDir, {
		root: memRoot, lockStaleMs: 50, lockWaitMs: 150,
		lockBeforeTakeover: () => {
			if (replaced) return;
			replaced = true;
			writeFileSync(lockPath, fresh, "utf8");
		},
		renameFile: (from, to) => {
			if (from === lockPath) moved.push(readFileSync(from, "utf8"));
			renameSync(from, to);
		},
	});
	assert.equal(racer.appendEvent(id, "instruction", { text: "no entra" }).ok, false);
	assert.equal(replaced, true);
	assert.deepEqual(moved, [], "while it is moved away, a third one could take the free path");
	assert.equal(readFileSync(lockPath, "utf8"), fresh);
});

test("lock: another one is taking the same abandoned lock over: it is waited for, and if it died its guard does not stay", (t) => {
	const { workDir, memRoot } = sandbox(t);
	const store = filePodaTaskStore(workDir, { root: memRoot });
	const id = store.startTask({ brief: "dos a la vez" }).task!.id;
	const lockPath = join(store.dir, "tasks.lock");
	const raw = "999999:old-owner";
	const old = new Date(Date.now() - 60_000);
	const guard = `${lockPath}.takeover.${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
	const stale = () => {
		writeFileSync(lockPath, raw, "utf8");
		utimesSync(lockPath, old, old);
	};
	stale();
	writeFileSync(guard, `${process.pid}:someone-alive`, "utf8");
	const waits = filePodaTaskStore(workDir, { root: memRoot, lockStaleMs: 50, lockWaitMs: 120 });
	assert.equal(waits.appendEvent(id, "instruction", { text: "espera" }).ok, false, "the one that is taking it over is alive");
	assert.equal(readFileSync(lockPath, "utf8"), raw);
	writeFileSync(guard, "999997:someone-dead", "utf8");
	const done = waits.appendEvent(id, "instruction", { text: "entra" });
	assert.equal(done.ok, true, done.error);
	assert.equal(existsSync(guard), false);
	assert.equal(existsSync(lockPath), false);
});

test("lock: one of this same process that this thread did not write is of another thread, and it is respected", async (t) => {
	const { workDir, memRoot } = sandbox(t);
	let seen = "";
	const dir = filePodaTaskStore(workDir, { root: memRoot }).dir;
	const lockPath = join(dir, "tasks.lock");
	const store = filePodaTaskStore(workDir, { root: memRoot, writeFile: (path, content) => {
		if (existsSync(lockPath)) seen = readFileSync(lockPath, "utf8");
		writeFileSync(path, content, "utf8");
	} });
	const id = store.startTask({ brief: "hilos" }).task!.id;
	// When this process started is asked in the background: with it, the owner says process and start.
	for (let n = 0; n < 200 && !seen.includes("|"); n++) {
		await new Promise((resume) => setTimeout(resume, 50));
		store.appendEvent(id, "instruction", { text: `espera ${n}` });
	}
	assert.match(seen, /^\d+:[^|]+\|/, "the owner has its start");
	const other = `${process.pid}:another-thread|${seen.split("|")[1]}`;
	writeFileSync(lockPath, other, "utf8");
	const blocked = filePodaTaskStore(workDir, { root: memRoot, lockWaitMs: 120 }).appendEvent(id, "instruction", { text: "no entra" });
	assert.equal(blocked.ok, false);
	assert.equal(readFileSync(lockPath, "utf8"), other);
});

test("lock: an empty one of minutes ago does not block the tasks for ever", (t) => {
	const { workDir, memRoot } = sandbox(t);
	const store = filePodaTaskStore(workDir, { root: memRoot, lockWaitMs: 200 });
	const id = store.startTask({ brief: "vacío" }).task!.id;
	const lockPath = join(store.dir, "tasks.lock");
	writeFileSync(lockPath, "", "utf8");
	const old = new Date(Date.now() - 11 * 60_000);
	utimesSync(lockPath, old, old);
	const done = store.appendEvent(id, "instruction", { text: "entra" });
	assert.equal(done.ok, true, done.error);
	assert.equal(existsSync(lockPath), false);
});

test("continuation: the task of origin is not cleaned up while the new one is open", (t) => {
	const { workDir, memRoot } = sandbox(t);
	let clock = Date.parse(AT);
	const store = filePodaTaskStore(workDir, { root: memRoot, now: () => (clock += 1_000) });
	const source = store.startTask({ brief: "origen antiguo" }).task!.id;
	for (const [id, revoked] of [["a", false], ["b", true]] as const) {
		store.appendEvent(source, "authorization", { authorization: { id, scope: `github:${id}`, grantedAt: AT } });
		if (revoked) store.appendEvent(source, "authorization_revoked", { id });
	}
	store.appendEvent(source, "state", { state: "completed" });
	for (let i = 0; i < 19; i++) {
		const id = store.startTask({ brief: `posterior ${i}` }).task!.id;
		store.appendEvent(id, "state", { state: "completed" });
	}
	const made = store.continueTask(source);
	assert.ok(made.task);
	store.appendEvent(made.task.id, "instruction", { text: "sigue" });
	assert.ok(existsSync(join(store.dir, `${source}.brief.txt`)), "the original brief is still there");
	assert.ok(existsSync(join(store.dir, `${source}.events.jsonl`)), "and its log");
	assert.ok(made.task.authorizations.find((one) => one.id === "b")!.revokedAt);
});

test("continuation: a later write that the checkpoint no longer lists still keeps the uncertain one in doubt", (t) => {
	const { workDir, memRoot } = sandbox(t);
	const store = filePodaTaskStore(workDir, { root: memRoot });
	const id = store.startTask({ brief: "dos escrituras", fingerprint: fingerprint(workDir) }).task!.id;
	writeFileSync(join(workDir, "a.txt"), "uno\n", "utf8");
	const one = hashTaskContent(Buffer.from("uno\n"));
	store.appendEvent(id, "op_update", { op: operation("doubtful", { state: "unknown", files: ["a.txt"], effect: { file: "a.txt", before: "missing", after: one } }) });
	store.appendEvent(id, "op_update", { op: operation("later", { files: ["a.txt"], effect: { file: "a.txt", before: one, after: one } }) });
	for (let i = 0; i < 60; i++) store.appendEvent(id, "op_update", { op: operation(`read-${i}`, { kind: "read", safety: "readonly" }) });
	assert.equal(store.getTask(id)!.operations.some((op) => op.id === "later"), false, "the checkpoint has already lost it");
	const made = store.continueTask(id);
	const rec = packetOf(store, made.task!.id, workDir).reconciledOps.find((op) => op.opId === "doubtful")!;
	assert.equal(rec.status, "needs_decision");
	assert.equal(rec.canRetry, false);
});

test("continuation: a history with a hole in the middle says that something may be missing", (t) => {
	const { workDir, memRoot } = sandbox(t);
	const store = filePodaTaskStore(workDir, { root: memRoot });
	const id = store.startTask({ brief: "con un hueco" }).task!.id;
	for (const text of ["uno", "No publiques nada", "tres"]) store.appendEvent(id, "instruction", { text });
	const path = join(store.dir, `${id}.events.jsonl`);
	const lines = readFileSync(path, "utf8").trimEnd().split("\n");
	writeFileSync(path, `${[lines[0], lines[1], lines[3]].join("\n")}\n`, "utf8");
	const made = filePodaTaskStore(workDir, { root: memRoot }).continueTask(id);
	assert.ok(made.task);
	assert.match(made.warnings.join("\n"), /faltan partes \(eventos #?3\)/);
});

test("references: the number that the user says is worth more than the answer in front", (t) => {
	const { store, id, workDir, seqs } = conversation(t, [["Prepara el informe de riesgos", "INFORME_CLAVE: tres riesgos altos."], ["¿Qué hora es?", "Son las diez."]]);
	const packet = packetOf(store, id, workDir, `Aplica el informe de la respuesta ${seqs[0]} y dime los riesgos.`);
	assert.match(packet.text, new RegExp(`\\[#${seqs[0]} [^\\n]*what the message below[^\\n]* answers to[^\\n]*\\]\\nINFORME_CLAVE`));
	assert.equal(packet.completeness.status, "complete", packet.completeness.told.join("\n"));
	const absent = packetOf(store, id, workDir, "Aplica el informe de la respuesta 4321 y dime los riesgos.");
	assert.equal(absent.completeness.status, "incomplete", "an answer that is not there is said");
});

const TWO_B = [["Propón cómo guardar los datos", "A. Oracle.\nB. SQLite con copias diarias."], ["Dame otras dos para una planta con varias naves y varios almacenes repartidos por provincias distintas", "A. MariaDB.\nB. MongoDB en tres servidores."]] as const;

test("references: two different B are always a question, however long what was said in between", (t) => {
	const { store, id, workDir, seqs } = conversation(t, TWO_B);
	const { completeness } = packetOf(store, id, workDir, "Vamos con la B");
	assert.deepEqual(completeness.ambiguousRefs?.map((one) => [one.label, one.replies]), [["B", seqs]]);
	assert.match(completeness.ambiguousRefs![0]!.says.join("|"), /SQLite.*\|.*MongoDB/);
	// The same option said twice is one.
	const same = conversation(t, [["Propón", "A. Oracle.\nB. SQLite."], ["Repítelas", "A. Oracle.\nB. SQLite."]]);
	assert.equal(packetOf(same.store, same.id, same.workDir, "Vamos con la B").completeness.status, "complete");
	// Lowercase names the same option: the user is asked instead of sending a complete context that lacks it.
	for (const text of ["Vamos con la b", "Elige la b", "La b"]) {
		assert.deepEqual(packetOf(store, id, workDir, text).completeness.ambiguousRefs?.map((one) => one.label), ["B"], text);
	}
});

test("references: the user chooses which B it is, nothing is spent before, and the choice lasts to the next transfer", async (t) => {
	const h: Lab = lab(t);
	await h.ready();
	for (const [text, reply] of TWO_B) await h.turn(text, { text: reply });
	h.moveTo("antigravity");
	const before = h.received.length;
	h.write("Vamos con la B");
	assert.equal(h.received.length, before);
	const picker = h.chat().picker!;
	assert.equal(picker.kind, "context-choice");
	assert.ok(picker.items.every((item) => item.id.startsWith("ref:") || item.id === "back"), "it cannot be sent without saying which");
	assert.equal(picker.items.length, 3);
	h.pick(picker.items.find((item) => /SQLite/.test(item.label))!.id);
	assert.equal(h.received.length, before + 1, "with the choice it goes");
	const first = contextOf(h.received.at(-1)!.prompt);
	assert.match(first, /the "B" named there is the one of this answer[^\n]*\]\nA\. Oracle\.\nB\. SQLite con copias diarias/);
	h.received.at(-1)!.finish({ ok: true, text: "Entendido.", sessionId: "sess-b" });
	await h.settle();
	h.moveTo("codex");
	h.write("continúa");
	assert.equal(h.received.length, before + 2, "it is not asked again");
	const line = contextOf(h.received.at(-1)!.prompt).split("\n").findIndex((row) => row.includes('the "B" named there'));
	assert.ok(line >= 0);
	assert.match(contextOf(h.received.at(-1)!.prompt).split("\n").slice(line, line + 3).join("\n"), /SQLite/);
});

test("context: what the user decided for one message does not let another one go, and what cannot be prepared is not sent", async (t) => {
	const h: Lab = lab(t);
	await h.ready();
	await h.turn("Empieza", { text: "Hecho." });
	h.moveTo("antigravity");
	const sent = h.decide("Vamos con la segunda que me propusiste", "some");
	sent.finish({ ok: false, text: "se cortó", sessionId: null });
	await h.settle();
	h.held("Aplica la B de la respuesta 99");
	h.pick("back");
	// The state of the task breaks right as the context is prepared.
	const before = h.received.length;
	const store = h.tasks() as { buildRecoveryPacket: PodaTaskStore["buildRecoveryPacket"] };
	const real = store.buildRecoveryPacket;
	store.buildRecoveryPacket = () => {
		throw new Error("disco roto");
	};
	const conv = h.conversation() as unknown as { contextReady(text: string): boolean };
	assert.equal(conv.contextReady("continúa"), false);
	assert.match(h.screen(), /No envío el mensaje todavía: no puedo preparar el contexto de la tarea \(disco roto\)/);
	assert.equal(conv.contextReady("nueva tarea: otra cosa"), true, "another task does not need it");
	assert.equal(h.received.length, before);
	store.buildRecoveryPacket = real;
});

test("references: what is not here is said, also without any answer or with one that has nothing to do", (t) => {
	const none = conversation(t, []);
	assert.equal(packetOf(none.store, none.id, none.workDir, "Vamos con la segunda de la otra tarea").completeness.status, "incomplete");
	assert.equal(packetOf(none.store, none.id, none.workDir, "Vamos con la segunda que me propusiste").completeness.status, "incomplete");
	const other = conversation(t, [["Revisa el almacén", "He revisado el almacén y todo sigue en orden. ".repeat(12)]]);
	assert.equal(packetOf(other.store, other.id, other.workDir, "Vamos con la segunda que me propusiste").completeness.status, "incomplete");
	const before = conversation(t, [["Propón", "1. Huella.\n2. Tarjeta con PIN.\n3. Contraseña."], ["Gracias", "De nada."]]);
	const found = packetOf(before.store, before.id, before.workDir, "Vamos con la segunda que me propusiste");
	assert.equal(found.completeness.status, "complete", found.completeness.told.join("\n"));
	assert.match(found.text, /Tarjeta con PIN/);
});

test("references: the same words said later, with other alternatives in front, are asked again", (t) => {
	const { store, id, workDir, seqs } = conversation(t, TWO_B);
	const say = "Vamos con la B";
	store.appendEvent(id, "decision", { decision: { id: referenceKey(say, "B"), prompt: "cuál", resolved: true, resolution: `#${seqs[0]}`, at: AT } });
	const chosen = packetOf(store, id, workDir, say);
	assert.equal(chosen.completeness.status, "complete", chosen.completeness.told.join("\n"));
	assert.match(chosen.text, /the "B" named there is the one of this answer[^\n]*\]\nA\. Oracle/);
	store.appendEvent(id, "instruction", { text: say });
	assert.equal(packetOf(store, id, workDir, say).completeness.status, "complete", "already written, and not answered yet: it is the same message");
	store.appendEvent(id, "declared", { text: "otras", reply: "A. Redis.\nB. PostgreSQL con réplica.", by: "claude/opus" });
	const later = packetOf(store, id, workDir, say);
	assert.equal(later.completeness.ambiguousRefs?.[0]?.replies.length, 3, "another question: three B are there now");
	const goesOn = packetOf(store, id, workDir, "continúa");
	assert.match(goesOn.text, /the "B" named there is the one of this answer[^\n]*\]\nA\. Oracle/, "the earlier message keeps what the user chose for it");
});

test("references: an option of an answer that is not here is not taken from another one", (t) => {
	const one = conversation(t, [["Propón", "A. Oracle.\nB. SQLite."]]);
	for (const text of ["Aplica la B de la respuesta 99", "Usa la respuesta 91"]) {
		const { completeness } = packetOf(one.store, one.id, one.workDir, text);
		assert.equal(completeness.status, "incomplete", text);
		assert.equal(completeness.openRefs.length, 1, text);
	}
	assert.equal(packetOf(one.store, one.id, one.workDir, `Aplica la B de la respuesta ${one.seqs[0]}`).completeness.status, "complete");
	assert.equal(packetOf(one.store, one.id, one.workDir, "Trata la respuesta 404 del servidor").completeness.status, "complete");
});

test("references: two headings of a report are not two options, and C++ is not the option C", (t) => {
	assert.deepEqual(labelsIn("Revisa el C++ del módulo"), []);
	assert.deepEqual(labelsIn("Compila el C# otra vez"), []);
	const report = conversation(t, [["Revisa", "## Diagnóstico\nLa red va lenta.\n\n## Causa\nEl cable está dañado."]]);
	assert.equal(packetOf(report.store, report.id, report.workDir, "Vamos con la segunda que me propusiste").completeness.status, "incomplete");
});

test("references: what binds an option in another part of the answer goes with it, or is said to be missing", (t) => {
	const long = (word: string): string => `${word} `.repeat(3_500);
	const answer = `## Alternativas\nA. Oracle.\nB. SQLite.\n\n## Otros datos\n${long("relleno")}\n\n## Requisitos de la B\nCIFRADO_OBLIGATORIO en disco.`;
	const { store, id, workDir } = conversation(t, [["Propón", answer]]);
	const packet = packetOf(store, id, workDir, "Vamos con la B");
	assert.ok(packet.sentChars <= 24_000);
	assert.match(packet.text, /CIFRADO_OBLIGATORIO/);
});

test("packet: a secret of an old operation does not leave, and the least packet respects its limit", (t) => {
	const { store, id, workDir } = conversation(t, []);
	const secret = `ghp_${"a1B2".repeat(9)}`;
	store.appendEvent(id, "op_update", { op: operation("vieja", { note: "NOTA_VIEJA" }) });
	const log = join(store.dir, `${id}.events.jsonl`);
	writeFileSync(log, readFileSync(log, "utf8").replaceAll("NOTA_VIEJA", `clave ${secret}`), "utf8");
	const checkpoint = readFileSync(join(store.dir, "checkpoint.json"), "utf8");
	writeFileSync(join(store.dir, "checkpoint.json"), checkpoint.replaceAll("NOTA_VIEJA", `clave ${secret}`), "utf8");
	const packet = packetOf(filePodaTaskStore(workDir, { root: join(workDir, "..", "mem") }), id, workDir, "continúa");
	assert.match(packet.text, /vieja/);
	assert.ok(!packet.text.includes(secret));
	assert.ok(!packet.visibleToUser.join("\n").includes(secret));
	const small = store.buildRecoveryPacket(id, { mode: "poda", currentFingerprint: fingerprint(workDir), currentText: "continúa", limitChars: 600 })!;
	assert.ok(small.text.length <= 600, String(small.text.length));
	assert.match(small.text, /INCOMPLETE/);
	assert.equal(small.completeness.status, "incomplete");
});

test("lock: a dead guard is not removed under another one's feet, and an empty or reused one does not last for ever", (t) => {
	const { workDir, memRoot } = sandbox(t);
	const store = filePodaTaskStore(workDir, { root: memRoot });
	const id = store.startTask({ brief: "guardias" }).task!.id;
	const lockPath = join(store.dir, "tasks.lock");
	const raw = "999999:old-owner";
	const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
	const first = `${lockPath}.takeover.${sha(raw)}`;
	const old = new Date(Date.now() - 11 * 60_000);
	const stale = (): void => {
		writeFileSync(lockPath, raw, "utf8");
		utimesSync(lockPath, old, old);
	};
	stale();
	const dead = "999997:someone-dead";
	writeFileSync(first, dead, "utf8");
	// Another one has already gone past the dead guard and is at it now.
	const second = `${lockPath}.takeover.${sha(`${sha(raw)}\0${dead}`)}`;
	writeFileSync(second, `${process.pid}:someone-alive`, "utf8");
	const waits = filePodaTaskStore(workDir, { root: memRoot, lockStaleMs: 60_000, lockWaitMs: 120 });
	assert.equal(waits.appendEvent(id, "instruction", { text: "espera" }).ok, false);
	assert.deepEqual([existsSync(first), existsSync(second), readFileSync(lockPath, "utf8")], [true, true, raw], "nobody's guard is touched");
	rmSync(second);
	assert.equal(waits.appendEvent(id, "instruction", { text: "entra" }).ok, true);
	assert.deepEqual([existsSync(first), existsSync(second)], [false, false]);
	// Empty: left by a disk without hard links.
	stale();
	writeFileSync(first, "", "utf8");
	utimesSync(first, old, old);
	assert.equal(waits.appendEvent(id, "instruction", { text: "tras una vacía" }).ok, true);
	// A number that is alive but of a process that began after the guard was written.
	stale();
	writeFileSync(first, `${process.pid}:reused`, "utf8");
	utimesSync(first, old, old);
	const began = Date.now() - process.uptime() * 1_000;
	if (began > old.getTime()) assert.equal(filePodaTaskStore(workDir, { root: memRoot, lockStaleMs: 60_000 }).appendEvent(id, "instruction", { text: "tras una reutilizada" }).ok, true);
});

test("references: normal sentences are not stopped", (t) => {
	assert.deepEqual(labelsIn("Check the C compiler"), []);
	assert.deepEqual(labelsIn("Let's go with the B option"), ["B"]);
	assert.deepEqual(labelsIn("Go with the B."), ["B"]);
	const { store, id, workDir } = conversation(t, [["Empieza", "Hecho."]]);
	for (const text of ["Usa la primera columna del CSV", "Check the C compiler", "Quiero la segunda parte del manual en PDF", "Compara el plan A: barato, con el plan B: rápido", "Usa la última versión de la librería"]) {
		const { completeness } = packetOf(store, id, workDir, text);
		assert.equal(completeness.status, "complete", `${text}: ${completeness.told.join(" | ")}`);
	}
});

test("references: a lowercase a or e is an option only where nothing else can be meant", (t) => {
	for (const [text, label] of [
		["Vamos con la a", "A"], ["Vamos con la e", "E"], ["Vamos con la a.", "A"], ["Elijo la e, y sigue", "E"], ["Prefiero la «a»", "A"], ["Voy por la e!", "E"],
		["La opción a", "A"], ["Me quedo con la opción e: es más simple", "E"], ["Vamos con la a\ny con cuidado", "A"], ["Cambio de idea: vamos con la a", "A"],
	] as const) assert.deepEqual(labelsIn(text), [label], text);
	for (const text of [
		"vamos con la a la derecha", "y la e inicial", "con la e inicial", "vamos a la derecha", "Elijo la a la plancha", "Ve con ella a casa", "la opción a la que me refiero",
		"Borra la e", "Cambia la a por la e", "Palabras que terminan con la a.", "Empieza por la a", "Carta a la e/s", "vamos con la a-b", "Prefiero la e2e",
	]) assert.deepEqual(labelsIn(text), [], text);
	const one = conversation(t, [["Propón", "A. Oracle.\nB. SQLite."]]);
	assert.equal(packetOf(one.store, one.id, one.workDir, "Vamos con la a").completeness.status, "complete");
	const two = conversation(t, TWO_B);
	assert.deepEqual(packetOf(two.store, two.id, two.workDir, "Vamos con la a").completeness.ambiguousRefs?.map((ref) => [ref.label, ref.replies]), [["A", two.seqs]], "two lists with that letter: it is asked");
});

test("references: an option goes whole when there is room, and when there is not it is never called complete", (t) => {
	const option = (length: number): string => `A. Barata.\nB. Completa. ${"Detalle de la alternativa completa. ".repeat(Math.ceil(length / 36))}REQUISITO_FINAL obligatorio.`;
	const fits = conversation(t, [["Propón", option(8_000)]]);
	const whole = packetOf(fits.store, fits.id, fits.workDir, "Vamos con la B");
	assert.match(whole.text, /REQUISITO_FINAL/);
	assert.equal(whole.completeness.status, "complete", whole.completeness.told.join("\n"));
	assert.ok(whole.sentChars <= 24_000);
	const big = conversation(t, [["Propón", option(60_000)]]);
	const cut = packetOf(big.store, big.id, big.workDir, "Vamos con la B");
	assert.ok(cut.sentChars <= 24_000);
	assert.equal(cut.completeness.status, "incomplete");
});

test("references: many vague messages do not take the packet over its limit, and many answers do not stop the screen", (t) => {
	const vague = conversation(t, Array.from({ length: 500 }, (_, i) => [`Haz lo mismo con la nave ${i}`, "Hecho."] as const));
	const packet = packetOf(vague.store, vague.id, vague.workDir, "continúa");
	assert.ok(packet.sentChars <= 24_000, String(packet.sentChars));
	assert.ok(packet.completeness.told.join("\n").length < 4_000);
	const big = conversation(t, Array.from({ length: 250 }, (_, i) => [`Revisa la opción B del bloque ${i}`, `Bloque ${i}. ${"Texto sin alternativas. ".repeat(800)}`] as const));
	const from = performance.now();
	packetOf(big.store, big.id, big.workDir, "continúa");
	const took = performance.now() - from;
	t.diagnostic(`4,8 MB y 250 referencias: ${Math.round(took)} ms`);
	assert.ok(took < 4_000, `${Math.round(took)} ms`);
});
