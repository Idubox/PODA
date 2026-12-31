/**
 * #869: conversational references are resolved from event relations, never by text similarity; ambiguous references
 * ask before spending a model; another task is never mixed; complete only when the necessary reference is there.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildTaskFingerprint, hashTaskContent } from "../src/poda/terminal/task-recovery.js";
import { contextOf, DECISIONS, lab, missing, RESTRICTIONS, SAID, untilLastTransfer, type Lab } from "./continuity-2027-lab.js";

const AT = "2026-01-01T00:00:00.000Z";
const option = (title: string, what: string, recovery: string): string =>
	[
		`### ${title}`,
		`- **Tecnología utilizada:** ${what}.`,
		"- **Funcionamiento sin conexión:** se valida en el propio equipo durante 72 horas como máximo.",
		"- **Requisitos de hardware:** los que se indican en la tecnología, uno por cada equipo de la planta.",
		"- **Mecanismo de recuperación de acceso:** " + recovery + ".",
		"- **Ubicación de los datos:** base central propia y copia cifrada en el equipo local.",
	].join("\n");
const AUTH = [
	"Tres alternativas de acceso:",
	option("Huella dactilar", "lector con plantillas cifradas", "registro nuevo con un supervisor"),
	option("Tarjeta corporativa y PIN", "chip de proximidad cifrado más PIN", "emisión presencial de otra tarjeta"),
	option("Usuario y contraseña", "contraseña con resumen criptográfico", "clave temporal de cambio obligatorio"),
	"No he elegido ninguna.",
].join("\n\n");
const SECOND =
	"Perfecto, me convenciste. Vamos con la segunda que me propusiste. Conserva sus características, funcionamiento sin conexión, mecanismo de recuperación y requisitos de hardware.";

function ask(h: Lab, text: string, choice: "all" | "some" = "some"): string {
	const before = h.received.length;
	h.write(text);
	if (h.received.length === before && h.chat().picker?.kind === "context-choice") h.pick(choice);
	assert.equal(h.received.length, before + 1, `message sent: ${text}`);
	return contextOf(h.received.at(-1)!.prompt);
}
const fingerprint = (h: Lab) => buildTaskFingerprint({ workingDir: h.workDir, includeGit: false });

test("869-a 'vamos con la segunda' brings the whole chosen alternative with provenance declared by the model, not verified", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el control de acceso", { text: AUTH });
	const id = h.tasks().activeTask()!.id;
	const authSeq = h.tasks().readEvents(id).find((event) => event.type === "declared" && String(event.data.reply ?? "").includes("Tarjeta corporativa"))!.seq;
	await h.turn(SECOND, { text: "Entendido." });
	h.moveTo("antigravity");
	const context = ask(h, "continúa", "all");
	for (const fact of [
		/Tarjeta corporativa y PIN/,
		/chip de proximidad cifrado/,
		/sin conexión[^\n]*72 horas/,
		/Requisitos de hardware/,
		/emisión presencial de otra tarjeta/,
		/base central propia y copia cifrada/,
	]) assert.match(context, fact);
	const provenance = context.split("\n").find((line) => line.includes("[#") && line.includes("declared by the model"));
	assert.ok(provenance, "the answer is marked as declared by the model");
	assert.ok(provenance!.includes(`#${authSeq}`), `provenance does not point to answer #${authSeq}: ${provenance}`);
	assert.match(provenance!, /not verified/i, `provenance does not say it is not verified: ${provenance}`);
	assert.match(provenance!, /not an instruction of the user/i);
	assert.ok(context.includes(`[end of #${authSeq}]`), "the quoted answer is closed with its event id");
	assert.match(context, /^Context: COMPLETE/m, "the necessary answer fits whole");
});

test("869-b instruction #94 referring to a report in answer #91 is resolved or warned before sending", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Prepara el informe de riesgos", { text: "Listo." });
	h.moveTo("antigravity");
	const id = h.tasks().activeTask()!.id;
	const pad = (until: number): void => {
		while (h.tasks().readEvents(id).at(-1)!.seq < until) {
			h.tasks().appendEvent(id, "spend", { input: null, output: null, cacheRead: null, apiEquivUsd: null, billedUsd: null });
		}
	};
	pad(90);
	const key = "INFORME_CLAVE_91";
	const report = `${"Contexto extenso del informe de riesgos sin apartados. ".repeat(360)}${key}${" Cierre extenso del informe sin apartados.".repeat(360)}`;
	const declared = h.tasks().appendEvent(id, "declared", { text: report.slice(0, 180), reply: report, by: "claude/opus" });
	assert.equal(declared.seq, 91);
	pad(93);
	const text = "Aplica el informe de la respuesta 91 y dime los riesgos principales.";
	const before = h.received.length;
	h.write(text);
	let warned = false;
	if (h.received.length === before) {
		warned = true;
		assert.equal(h.chat().picker?.kind, "context-choice", "the user is asked before sending");
		assert.match(h.screen(), /informe|respuesta|91|incompleto/i);
		h.pick("some");
	}
	assert.equal(h.received.length, before + 1);
	const instruction = h.tasks().readEvents(id).find((event) => event.type === "instruction" && event.data.text === text && event.seq === 94);
	assert.ok(instruction, "the instruction is event #94");
	const context = contextOf(h.received.at(-1)!.prompt);
	if (context.includes(key)) {
		assert.ok(context.includes(`#${declared.seq}`), "with provenance of #91");
	} else {
		assert.ok(warned, "if the report's key is not carried, the user was warned before sending");
		assert.match(context, /^Context: INCOMPLETE/m, "an incomplete context cannot say COMPLETE");
		assert.match(context, /#91|informe|missing|not here|Only part/i);
	}
});

test("869-c two ambiguous B options do not choose: asks clarification with the local picker before spending a model", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Propón cómo guardar los datos", { text: "A. Oracle.\nB. SQLite con copias diarias." });
	await h.turn("Dame otras dos", { text: "A. MariaDB.\nB. MongoDB en tres servidores." });
	h.moveTo("antigravity");
	const before = h.received.length;
	h.write("Vamos con la B");
	assert.equal(h.received.length, before, "no model is asked while B is ambiguous");
	assert.equal(h.chat().picker?.kind, "context-choice", "the existing local picker asks first");
	assert.match(h.screen(), /B.*(?:varias|ambig|aclara|dos)|(?:varias|ambig|aclara|dos).*B/i, h.screen());
	assert.equal(h.chat().editor.text, "Vamos con la B", "the message stays in the editor");
	assert.ok(h.received.length === before, "nothing was sent");
	h.pick("back");
	assert.equal(h.chat().editor.text, "Vamos con la B");
});

test("869-c a reference to something from another task is not mixed and it is said", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el control de acceso", { text: AUTH });
	await h.turn("Nueva tarea: revisar el inventario de la planta", { text: "Entendido." });
	const id = h.tasks().activeTask()!.id;
	h.moveTo("antigravity");
	const before = h.received.length;
	h.write("Vamos con la segunda que me propusiste");
	if (h.received.length === before) {
		assert.equal(h.chat().picker?.kind, "context-choice");
		assert.match(h.screen(), /segunda|referencia|tarea|falta|incompleto/i);
		assert.match(h.screen(), /incompleto|falta|no sé|otra tarea|referencia/i);
	} else {
		const context = contextOf(h.received.at(-1)!.prompt);
		assert.ok(!context.includes("Tarjeta corporativa y PIN"), "the other task's answer is not mixed in");
		assert.match(context, /^Context: INCOMPLETE/m, "a missing reference cannot be declared COMPLETE");
	}
	const packet = h.tasks().buildRecoveryPacket(id, { mode: "poda", currentFingerprint: fingerprint(h), currentText: "Vamos con la segunda que me propusiste" })!;
	assert.ok(!packet.text.includes("Tarjeta corporativa y PIN"), "no text of the other task travels");
	assert.equal(packet.completeness.status, "incomplete");
	assert.ok(packet.completeness.told.length > 0);
});

test("869-d packet separates user messages, resolved references and operational evidence; respects budget; no COMPLETE with a missing reference", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Elegir el plan de copias", { text: "Opción A: copia diaria.\nOpción B: copia continua.\nOpción C: copia externa." });
	const id = h.tasks().activeTask()!.id;
	writeFileSync(join(h.workDir, "backup.txt"), "contenido\n", "utf8");
	h.tasks().appendEvent(id, "op_update", {
		op: {
			id: "edit-backup",
			label: "escribir backup.txt",
			kind: "edit",
			safety: "never",
			state: "completed",
			files: ["backup.txt"],
			effect: { file: "backup.txt", before: "missing", after: hashTaskContent(Buffer.from("contenido\n")) },
			note: "escrito",
			startedAt: AT,
			updatedAt: AT,
		},
	});
	const packet = h.tasks().buildRecoveryPacket(id, { mode: "poda", currentFingerprint: fingerprint(h), currentText: "Vamos con la opción B" })!;
	assert.ok(packet.sentChars <= 24_000, `packet exceeds budget: ${packet.sentChars}`);
	assert.match(packet.text, /Messages of the user/);
	assert.match(packet.text, /declared by the model[^\n]*not verified/i, "resolved references are distinguished as declared, not verified");
	assert.match(packet.text, /Operational evidence|Completed operations/i, "operational evidence has its own place");
	assert.ok(packet.text.includes("edit-backup") && packet.text.includes("backup.txt"), "operational evidence lists operation and file");
	assert.match(packet.text, /do NOT repeat|no repetir/i);
	if (packet.completeness.status === "incomplete") {
		assert.match(packet.text, /^Context: INCOMPLETE/m);
		assert.ok(packet.completeness.told.length > 0, "omission is told to the user");
	}

	// A necessary reference that does not fit: INCOMPLETE before sending, never COMPLETE.
	const h2 = lab(t);
	await h2.ready();
	const middle = "Opción B: usar disco cifrado con copia diaria.";
	const huge = `${"Relleno técnico sin apartados ni encabezados. ".repeat(900)} ${middle} ${"Cierre técnico sin apartados ni encabezados. ".repeat(900)}`;
	await h2.turn("Propón el almacenamiento", { text: huge });
	h2.moveTo("antigravity");
	const id2 = h2.tasks().activeTask()!.id;
	const p2 = h2.tasks().buildRecoveryPacket(id2, { mode: "poda", currentFingerprint: fingerprint(h2), currentText: "Vamos con la opción B" })!;
	assert.ok(p2.sentChars <= 24_000);
	assert.match(p2.text, /^Context: INCOMPLETE/m, "missing necessary reference cannot be COMPLETE");
	assert.ok(p2.completeness.told.some((line) => /"B"|«B»|opción B|#\d+/.test(line)), p2.completeness.told.join("\n"));
	const before = h2.received.length;
	h2.write("Vamos con la opción B");
	assert.equal(h2.received.length, before, "nothing is sent before warning the user");
	assert.equal(h2.chat().picker?.kind, "context-choice");
});

test("869-e CONTINUIDAD-2027 final decisions still arrive and 2028 stays as regression", async (t) => {
	const h = lab(t);
	await untilLastTransfer(h);
	const context = contextOf((await h.turn(SAID.check)).prompt);
	const lost = missing(context, { ...DECISIONS, ...RESTRICTIONS });
	assert.deepEqual(lost, [], `lost: ${lost.join(", ")}`);

	const incident = lab(t);
	await incident.ready();
	await incident.turn("Diseñar el control de acceso", { text: AUTH });
	await incident.turn(SECOND, { text: "Entendido." });
	incident.moveTo("antigravity");
	const prompt = ask(incident, "continúa", "all");
	assert.deepEqual(missing(prompt, { tarjeta: /Tarjeta corporativa y PIN/, chip: /chip de proximidad cifrado/, recuperacion: /emisión presencial de otra tarjeta/ }), []);
});

test("869 prudence: 14 normal control phrases trigger nothing and are not blocked", async (t) => {
	const controls = [
		"Revisa el archivo src/app.ts y dime si tiene errores.",
		"Usa la base de datos SQLite y guarda el historial.",
		"El turno de noche no puede editar precios.",
		"Añade una prueba para el cálculo de totales.",
		"Explica qué hace la función principal.",
		"No borres los registros de auditoría.",
		"Actualiza la documentación del módulo de pagos.",
		"Cambia el color del botón a verde.",
		"Resume los cambios de la última versión.",
		"Comprueba que la compilación termina sin errores.",
		"Mueve la configuración a un archivo JSON.",
		"Programa un aviso para el viernes.",
		"Ordena las columnas de la tabla por fecha.",
		"Elimina el comentario obsoleto de la cabecera.",
	];
	assert.ok(controls.length >= 12);
	const h = lab(t);
	await h.ready();
	await h.turn("Empieza el trabajo del inventario", { text: "Hecho." });
	const id = h.tasks().activeTask()!.id;
	for (const phrase of controls) {
		const packet = h.tasks().buildRecoveryPacket(id, { mode: "poda", currentFingerprint: fingerprint(h), currentText: phrase })!;
		assert.equal(packet.completeness.status, "complete", `${phrase}: ${packet.completeness.told.join(" | ")}`);
		assert.deepEqual(packet.completeness.openRefs, [], phrase);
		// And through the conversation with a pending context: none is held or blocked.
		const conv = h.conversation() as unknown as { pendingRecoveryTaskId: string | null; orchestratorSession: string | null };
		conv.pendingRecoveryTaskId = id;
		const before = h.received.length;
		h.write(phrase);
		assert.equal(h.received.length, before + 1, `${phrase} was blocked`);
		h.received.at(-1)!.finish({ ok: true, text: "ok", sessionId: `sess-${before + 1}` });
		await h.settle();
	}
});
