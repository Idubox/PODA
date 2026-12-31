/**
 * CONTINUIDAD-2027: what the packet takes and keeps, in the same situations where the alternatives were compared before one
 * was chosen. The figures of before, and of the alternatives, are in docs/poda/continuidad-2027-audit.md.
 */
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PACKET_LIMIT_CHARS } from "../src/poda/terminal/task-context.js";
import { buildTaskFingerprint } from "../src/poda/terminal/task-recovery.js";
import { contextOf, DECISIONS, lab, missing, RESTRICTIONS, SAID, sized, untilLastTransfer, type Facts, type Lab } from "./continuity-2027-lab.js";

const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
function timed<T>(work: () => T): { readonly value: T; readonly ms: string } {
	let value!: T;
	const took = Array.from({ length: 9 }, () => {
		const from = performance.now();
		value = work();
		return performance.now() - from;
	});
	return { value, ms: median(took).toFixed(1) };
}

const DECISION = "DECISIÓN: el motor de datos es SQLite y el nombre vigente es PATO OBSIDIANA.";
const ONE: Facts = { decision: /el motor de datos es SQLite y el nombre vigente es PATO OBSIDIANA/ };
const follow = (count: number, length = 0): string[] => Array.from({ length: count }, (_, i) => {
	const text = `Seguimiento ${i + 1}: revisa el apartado ${i + 1} del diseño y dime si falta algo.`;
	return length ? sized(length, text, "principio") : text;
});

async function compare(t: TestContext, name: string, facts: Facts, prepare: (h: Lab) => Promise<void>): Promise<void> {
	const h = lab(t);
	await h.ready();
	await prepare(h);
	const id = h.tasks().activeTask()!.id;
	const fp = buildTaskFingerprint({ workingDir: h.workDir, includeGit: false });
	const total = Object.keys(facts).length;
	const made = timed(() => h.tasks().buildRecoveryPacket(id, { mode: "poda", currentFingerprint: fp, currentText: "continúa" })!);
	const { completeness: left } = made.value;
	// What the provider receives, with everything that PODA adds to the message.
	const sent = contextOf((left.status === "complete" ? h.send("continúa") : h.decide("continúa", "some")).prompt);
	const kept = total - missing(sent, facts).length;
	t.diagnostic(`${name} | ${sent.length}c ${Math.ceil(sent.length / 4)}t ${made.ms}ms ${kept}/${total} ${left.status} | fuera: ${left.omitted.length + left.partial.length} de ${left.messages} mensajes, ${left.omittedChars}c | con todo ${left.fullChars}c`);
	assert.ok(kept === total || /^Context: INCOMPLETE/m.test(sent), `${name}: something is missing and it is not said`);
	assert.ok(sent.length <= PACKET_LIMIT_CHARS, `${name}: ${sent.length}`);
}

test("measures: the packet that each destination receives", async (t) => {
	await compare(t, "incidente", { ...DECISIONS, ...RESTRICTIONS }, async (h) => void (await untilLastTransfer(h)));
	for (const count of [20, 50, 150]) {
		await compare(t, `+${count} cortos`, ONE, async (h) => {
			await h.turn("Diseñar el inventario");
			await h.turn(DECISION);
			h.earlier(follow(count));
			h.moveTo("codex");
		});
	}
	// As long as the others, or it would get in only for being short.
	for (const [name, decision] of [["+150 de 600", sized(600, DECISION, "centro")], ["+150 de 600, con restricción", sized(600, `${DECISION} No borrar copias.`, "centro")]] as const) {
		await compare(t, name, ONE, async (h) => {
			await h.turn("Diseñar el inventario");
			await h.turn(decision);
			h.earlier(follow(150, 600));
			h.moveTo("codex");
		});
	}
	for (const [size, where] of [[8_000, "final"], [9_000, "centro"], [40_000, "centro"], [40_000, "final"]] as const) {
		await compare(t, `${size} ${where}`, ONE, async (h) => {
			await h.turn("Diseñar el inventario");
			await h.turn(sized(size, DECISION, where));
			h.moveTo("codex");
		});
	}
	await compare(t, "10 cambios", ONE, async (h) => {
		await h.turn("Diseñar el inventario");
		await h.turn(DECISION);
		for (let i = 0; i < 5; i++) for (const cli of ["codex", "claude"]) {
			h.moveTo(cli);
			await h.turn(`Seguimiento con ${cli}, vuelta ${i + 1}`);
		}
		h.moveTo("codex");
	});
});

test("measures: what it costs in turns, disk and queries", async (t) => {
	const h = lab(t);
	const id = await untilLastTransfer(h);
	const sent = (await h.turn(SAID.check)).prompt;
	const next = (await h.turn("sigue")).prompt;
	assert.equal(next, "sigue");
	await h.turn("revisa el apartado 3", { ok: false, text: "quota", sessionId: null });
	const delta = contextOf((await h.turn("continúa")).prompt);
	t.diagnostic(`turno del traspaso +${contextOf(sent).length}c; el siguiente +0c; el que sigue a uno fallido en la misma sesión +${delta.length}c`);
	const seq = h.tasks().readEvents(id).find((e) => e.data.text === SAID.helium)!.seq;
	t.diagnostic(`consulta de un mensaje: ${h.tasks().readTaskDetail(id, { section: "messages", numbers: [[seq, seq]] }).length}c (el mensaje, ${SAID.helium.length}c); todos los acontecimientos: ${h.tasks().readTaskDetail(id, { section: "events", limit: 50 }).length}c`);

	const folder = (s: Lab): number => readdirSync(s.tasks().dir).reduce((sum, name) => sum + statSync(join(s.tasks().dir, name)).size, 0);
	for (const length of [500, 3_000, 40_000]) {
		const s = lab(t);
		await s.ready();
		await s.turn("Diseñar el inventario");
		const from = folder(s);
		const before = s.tasks().readEvents(s.tasks().activeTask()!.id).length;
		for (let i = 0; i < 10; i++) await s.turn(`Seguimiento ${i}`, { text: "r".repeat(length) });
		const written = s.tasks().readEvents(s.tasks().activeTask()!.id).length - before;
		t.diagnostic(`respuestas de ${length}c: ${written / 10} acontecimientos y ${Math.round((folder(s) - from) / 10)} bytes por turno`);
	}

	const real = timed(() => buildTaskFingerprint({ workingDir: process.cwd() }));
	t.diagnostic(`huella de este repositorio: ${real.ms}ms, ${JSON.stringify(real.value).length}c en cada evento state, ${real.value.changedFiles.length} archivos`);

	for (const length of [600, 40_000]) {
		const s = lab(t);
		await s.ready();
		await s.turn("Diseñar el inventario");
		const from = performance.now();
		s.earlier(follow(40, length));
		t.diagnostic(`40 mensajes de ${length}: ${((performance.now() - from) / 40).toFixed(1)}ms cada uno, checkpoint ${Math.round(statSync(join(s.tasks().dir, "checkpoint.json")).size / 1024)} KB`);
	}
});
