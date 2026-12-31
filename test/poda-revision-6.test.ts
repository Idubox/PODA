/**
 * Revision 6 of the 2.6.0 stabilization: prohibitions that always withdraw, a part limit that is asked and not taken for a
 * prohibition, ordinary orders that grant without asking, and audits that do not pass as clean when they report something PODA
 * does not understand or admit something was left unseen.
 */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AUDIT_COMPLETE, auditVerdict as verdictAlone, saysClean } from "../src/poda/terminal/learning.js";
import { readSources } from "../src/poda/terminal/task-sources.js";

/** Of a report that ends with the line of PODA: the rest of it may still take that back. */
const auditVerdict = (text: string, finished: boolean, coverage: Parameters<typeof verdictAlone>[2]) => verdictAlone(`${text}\n${AUDIT_COMPLETE}`, finished, coverage);

const stub = join(tmpdir(), "poda-revision-6-stub");
const A = "https://github.com/acme/alpha";
const ALPHA = "github:acme/alpha";
const granted = { id: ALPHA, scope: ALPHA, grantedAt: "2026-12-01T00:00:00.000Z" };
const read = (message: string, authorizations: readonly typeof granted[] = []) => readSources(message, { workingDir: stub, authorizations });

test("una prohibición dicha en cualquiera de sus formas retira el permiso que había", () => {
	for (const text of [
		`Bajo ningún concepto leas ${A}`,
		`De ninguna manera leas ${A}`,
		`En ningún caso leas ${A}`,
		`Ni se te ocurra leer ${A}`,
		`No abras ni leas ${A}`,
		`No leas ni mires ${A}`,
		`No leas o mires ${A}`,
		`Evita ${A}`,
		`Abstente de leer ${A}`,
		`Olvídate de ${A}`,
	]) {
		const result = read(text, [granted]);
		assert.deepEqual(result.revoke, [ALPHA], text);
		assert.deepEqual(result.grant, [], text);
	}
});

test("una negación de otra cosa no prohíbe la fuente que la orden pide leer, y dos negaciones afirman", () => {
	for (const text of [
		`No lo toques y lee ${A}`,
		`No abras el editor y lee ${A}`,
		`No olvides leer ${A}`,
		`No te olvides de leer ${A}`,
		`No dejes de leer ${A}`,
		`Don't forget to read ${A}`,
		`No te olvides de ${A}`,
		`No evites ${A}`,
	]) assert.deepEqual(read(text, [granted]).revoke, [], text);
	for (const text of [`No olvides leer ${A}`, `No te olvides de leer ${A}`, `No dejes de leer ${A}`, `Don't forget to read ${A}`]) {
		// Revision 7: two negations are no longer read as an order. PODA asks, and neither grants nor withdraws by itself.
		assert.deepEqual([read(text).grant, read(text).ask.map((one) => one.scope)], [[], [ALPHA]], text);
	}
	// What is denied stays denied.
	for (const text of [`No olvides que no puedes leer ${A}`, `Don't forget that you cannot read ${A}`, `No olvides no leer ${A}`, `Deja de leer ${A}`, `No quiero que leas ${A}`, `Don't forget: never read ${A}`]) assert.deepEqual(read(text, [granted]).revoke, [ALPHA], text);
});

test("un permiso con una excepción después de la fuente se pregunta y no retira el permiso entero", () => {
	for (const text of [`Lee ${A} excepto los tests`, `Lee ${A} salvo el README`, `Read ${A} except the tests`, `Te autorizo a leer ${A} excepto el archivo README`]) {
		const fresh = read(text);
		assert.deepEqual([fresh.grant.length, fresh.ask.map((one) => one.scope)], [0, [ALPHA]], text);
		const held = read(text, [granted]);
		assert.deepEqual([held.revoke, held.ask.map((one) => one.scope)], [[], [ALPHA]], text);
	}
});

test("las órdenes corrientes conceden sin preguntar", () => {
	for (const text of [
		`Mira ${A}, quiero saber cómo funciona`,
		`Quiero que leas ${A} y me cuentes qué hace`,
		`Puedes leer ${A} y decirme qué hace`,
		`Me gustaría que leyeras ${A}`,
		`Lee ${A} y descríbeme qué hace`,
		`Lee ${A} y valora si nos sirve`,
		`Lee ${A} y evalúa si nos sirve`,
		`Lee ${A} a ver qué hace`,
		`Lee ${A} y dime qué hace`,
		`Read ${A} and tell me what it does`,
	]) {
		const result = read(text);
		assert.deepEqual([result.grant.map((one) => one.scope), result.ask.length], [[ALPHA], 0], text);
	}
});

test("un hallazgo que PODA no entiende no da la auditoría por limpia", () => {
	for (const text of [
		"Medium issue: the parser drops quotes.\nNo problems found.",
		"There is a medium issue in the parser.\nNo problems found.",
		"There is a high severity bug in the parser.\nNo problems found.",
		"Found one medium issue in the parser.\nNo problems found.",
		"Hallazgo: el parser pierde comillas.\nSin hallazgos.",
		"Hay un problema grave en el parser.\nSin hallazgos.",
		"- Bug: the parser drops quotes.\nNo problems found.",
	]) {
		assert.equal(saysClean(text), false, text);
		assert.notEqual(auditVerdict(text, true, "full"), "clean", text);
	}
	assert.equal(saysClean("No problems found."), true);
	assert.equal(saysClean("Medium confidence in this reading.\nNo problems found."), true);
});

test("una auditoría que dice que no llegó a revisar algo no es limpia", () => {
	for (const text of [
		"No problems found.\nI did not get to review the parser.",
		"No problems found.\nI did not have time to check the parser.",
		"No problems found.\nI ran out of time to review the parser.",
		"No problems found.\nI could not finish reviewing the parser.",
		"Sin hallazgos.\nNo alcancé a revisar el parser.",
		"Sin hallazgos.\nNo logré revisar el parser.",
		"Sin hallazgos.\nNo tuve tiempo de revisar el parser.",
		"Sin hallazgos.\nNo terminé de revisar el parser.",
		"Sin hallazgos.\nQuedó pendiente revisar el parser.",
	]) {
		assert.equal(saysClean(text), false, text);
		assert.equal(auditVerdict(text, true, "full"), "inconclusive", text);
	}
});
