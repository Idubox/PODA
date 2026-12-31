/**
 * #866/P03: a permission asked for in the user's own words, aliases, a prohibition that wins over an old permission, general
 * prohibitions that also discard what arrives late, temporary prohibitions and explicit reauthorization. No network: GitHub is
 * a map in memory and the screen is driven with a fake orchestrator.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { ArmarioBroker, armarioBrokerArgs, armarioSourceGuard, parseArmarioBrokerArgs, textOfResult, type ArmarioBrokerSpec } from "../src/poda/terminal/armario-broker.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import { callDelegateTool, stopAllRuns, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PublicFetch } from "../src/poda/terminal/github-public.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { filePodaTaskStore, type TaskAuthorization } from "../src/poda/terminal/task-recovery.js";
import { applySources, fileScope, readSources, sourceGuard, withdrawnIn, withdrawnInAnswer } from "../src/poda/terminal/task-sources.js";
import { ENGRAM_WEB, GITHUB, scene, USUAL } from "./capability-lab.js";

const ENGRAM = "https://github.com/gentle/engram";
const REPO = "github:gentle/engram";
const IDUBOX = "https://github.com/Idubox/PODA";
const ISSUES = [863, 864, 865, 872, 873].map((n) => `${IDUBOX}/issues/${n}`);
const pilot = (list: readonly [string, string][] = ISSUES.map((url) => [url, url])): string =>
	`1. CONSULTA\nConsulta las siguientes issues:\n${list.map(([written]) => written).join("\n")}`;
const granted = (scope: string): TaskAuthorization => ({ id: scope, scope, grantedAt: "2026-12-01T00:00:00.000Z" });
const folder = (t: TestContext): string => {
	const dir = mkdtempSync(join(tmpdir(), "poda-866-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
};
const scopes = (message: string, context: { authorizations?: readonly TaskAuthorization[]; pasted?: readonly string[]; constraints?: readonly string[] } = {}) =>
	readSources(message, { workingDir: folderStub, ...context });

// Only used as a lexical project path: readSources never touches it.
const folderStub = join(tmpdir(), "poda-866-stub-project");

const CODEGRAPH = "https://github.com/other/codegraph";
const CODE = "github:other/codegraph";
/** What a message leaves when the task may already read codegraph. */
const left = (message: string, authorizations: readonly TaskAuthorization[] = [granted(CODE)]): { grant: string[]; ask: string[]; revoke: readonly string[]; once: boolean } => {
	const { grant, ask, revoke } = scopes(message, { authorizations });
	return { grant: grant.map((one) => one.scope), ask: ask.map((one) => one.scope), revoke, once: [...grant, ...ask].some((one) => one.once === true) };
};

test("a negation without its own verb takes that of the order: it withdraws what the task could read", () => {
	for (const no of [
		`Te autorizo a leer ${ENGRAM}, no a ${CODEGRAPH}`,
		`Te autorizo a leer ${ENGRAM}, pero no ${CODEGRAPH}`,
		`Te autorizo a leer ${ENGRAM} y no a ${CODEGRAPH}`,
		`Te autorizo a leer ${ENGRAM}, no a codegraph`,
		`Te autorizo a leer ${ENGRAM}. No a ${CODEGRAPH}.`,
		`Te autorizo a leer ${ENGRAM}, a ${CODEGRAPH} no`,
		`Te autorizo a leer ${ENGRAM}, pero codegraph no.`,
		`Lee ${ENGRAM}, no ${CODEGRAPH}`,
		`Lee ${ENGRAM} y ${CODEGRAPH} no`,
		`Read ${ENGRAM}, not ${CODEGRAPH}`,
	]) {
		assert.deepEqual(left(no), { grant: [REPO], ask: [], revoke: [CODE], once: false }, no);
		// Never granted, there is nothing to withdraw. By a name that PODA does not know, it is asked what that leaves out.
		const unnamed = !no.includes(CODEGRAPH);
		assert.deepEqual(left(no, []), { grant: unnamed ? [] : [REPO], ask: unnamed ? [REPO] : [], revoke: [], once: false }, no);
	}
	// Each prohibition of a list is as sure as the first.
	const both = [granted(REPO), granted(CODE)];
	for (const none of ["No leas engram ni codegraph", "No leas engram, ni codegraph"]) assert.deepEqual(left(none, both), { grant: [], ask: [], revoke: [REPO, CODE], once: false }, none);
	// The one denied first and the one allowed after.
	assert.deepEqual(left(`No leas ${CODEGRAPH}, te autorizo a leer ${ENGRAM}`), { grant: [REPO], ask: [], revoke: [CODE], once: false });
});

test("a negation that is not of the order withdraws nothing without asking", () => {
	for (const other of [
		"Hazlo en la terminal, no en la web",
		"El fallo está en el parser, no en codegraph",
		"No, sigue con lo anterior",
		"Lee src/a.ts y no toques los tests",
		"¿Por qué no codegraph?",
	]) assert.deepEqual(left(other), { grant: [], ask: [], revoke: [], once: false }, other);
	// It may be said of the place where to look or of the permission: the user says.
	assert.deepEqual(left("Revisa si el fallo está en el parser, no en codegraph"), { grant: [], ask: [CODE], revoke: [], once: false });
	// "No" says nothing of the addresses that come after another sentence.
	assert.deepEqual(left(`No hay prisa. Lee ${ENGRAM}`).revoke, []);
	assert.deepEqual(left(`El fallo viene de no cerrar el archivo antes de borrarlo. Lee ${ENGRAM}`).revoke, []);
});

test("a permission with a condition of time or of extent that PODA does not hold to is asked, not granted", () => {
	for (const later of [
		`Te autorizo a leer ${ENGRAM} mañana`,
		`Mañana te autorizo a leer ${ENGRAM}`,
		`Te autorizo mañana a leer ${ENGRAM}`,
		`Te autorizo a leer ${ENGRAM}, pero mañana`,
		`Te autorizo a leer ${ENGRAM} el lunes`,
		`Te autorizo a leer ${ENGRAM} a partir de las 9`,
		`Te autorizo a leer ${ENGRAM} dentro de dos horas`,
		`Te autorizo a leer ${ENGRAM} dos veces`,
		`Te autorizo a leer ${ENGRAM} hasta el viernes`,
		`Te autorizo a leer ${ENGRAM} solo los README`,
		`Mañana te autorizo a leer:\n${ENGRAM}`,
		`Lee ${ENGRAM} mañana`,
		`Read ${ENGRAM} tomorrow`,
	]) assert.deepEqual([left(later).grant, left(later).ask], [[], [REPO]], later);
	// By its name, once it was withdrawn.
	const withdrawn = [{ ...granted(REPO), revokedAt: "2026-12-02T00:00:00.000Z" }];
	const named = left("Te autorizo a leer engram mañana", withdrawn);
	assert.deepEqual([named.grant, named.ask], [[], [REPO]]);
	assert.deepEqual(left("Te autorizo a leer engram", withdrawn).grant, [REPO]);
});

test("what goes with a permission without limiting it does not make PODA ask", () => {
	for (const now of [
		`Te autorizo a leer ${ENGRAM}`,
		`Sí, te autorizo a leer ${ENGRAM}, por favor`,
		`Ahora te autorizo a leer ${ENGRAM} para comparar las dos memorias`,
		`Te autorizo a leer el repositorio público de Engram: ${ENGRAM}`,
		`Te autorizo a leer ${ENGRAM} para esta tarea`,
		`Te autorizo a leer ${ENGRAM} y dime cómo guarda los datos`,
		`Te autorizo a leer ${ENGRAM}, dime cómo guarda los datos`,
		`Te autorizo a leer ${ENGRAM}. Gracias.`,
		`Lee ${ENGRAM} y compara lo que guarda`,
	]) assert.deepEqual([left(now).grant, left(now).ask], [[REPO], []], now);
});

test("a limit is asked wherever it is said: of the part, of the condition, of the exception and of the times", () => {
	for (const partial of [
		`Te autorizo a leer solo el README de ${ENGRAM}`,
		`You may read only the README of ${ENGRAM}`,
		`Te autorizo a leer ${ENGRAM} (solo el README)`,
		`Te autorizo a leer ${ENGRAM}, solo las issues`,
		`Lee ${ENGRAM}. Solo el README.`,
		`Lee ${ENGRAM}, pero solo si falla`,
		`Lee ${ENGRAM}, si falla la prueba`,
		`Read ${ENGRAM}, only if I agree`,
		`Lee ${ENGRAM}, excepto el README`,
		`Read ${ENGRAM}, except README`,
		`¿Te autorizo a leer ${ENGRAM}?`,
		`Read ${ENGRAM} once Alice agrees`,
		`Lee ${ENGRAM} una vez Alicia lo acepte`,
		`Read ${ENGRAM} twice`,
		`Read ${ENGRAM} unless I object`,
		`Te autorizo a leer solo el README de:\n${ENGRAM}`,
	]) assert.deepEqual([left(partial).grant, left(partial).ask], [[], [REPO]], partial);
	for (const whole of [
		`Solo lee ${ENGRAM}`,
		`Lee solo ${ENGRAM}`,
		`Lee solo el repositorio ${ENGRAM}`,
		`Lee ${ENGRAM} solo para comparar`,
		`Lee ${ENGRAM} para saber cuándo se actualizó`,
		`Lee ${ENGRAM} y dime lo importante`,
		`Lee ${ENGRAM}, cuando acabes resume lo que hace`,
		`Lee el README de ${ENGRAM}`,
		`¿Puedes leer ${ENGRAM}?`,
	]) assert.deepEqual([left(whole).grant, left(whole).ask], [[REPO], []], whole);
});

test("a permission is narrowed or withdrawn when the user does so, and not by a sentence about something else", () => {
	const narrowed = left(`Te autorizo a leer ${CODEGRAPH} solo esta vez`);
	assert.deepEqual([narrowed.grant, narrowed.once], [[CODE], true], "the one that did not end takes an end");
	assert.deepEqual(left(`Lee ${CODEGRAPH} otra vez`).grant, []);
	for (const no of [`Te autorizo a leer ${ENGRAM}, a ${CODEGRAPH} no por ahora`, `Te autorizo a leer ${ENGRAM} una vez, no a ${CODEGRAPH}`]) assert.deepEqual([left(no).grant, left(no).ask, left(no).revoke], [[REPO], [], [CODE]], no);
	for (const other of [`La versión de ${CODEGRAPH} es mejor excepto en rendimiento`, `Lee ${ENGRAM}. El error está en el parser, no en codegraph`]) assert.deepEqual(left(other).revoke, [], other);
});

test("what PODA does not understand of an order is asked, whatever its words are", () => {
	for (const no of [`You may not read ${ENGRAM}`, `I want you not to read ${ENGRAM}`, `Quiero que evites leer ${ENGRAM}`, `Te prohíbo leer ${ENGRAM}`, `Avoid reading ${ENGRAM}`]) {
		assert.deepEqual(left(no, []), { grant: [], ask: [], revoke: [], once: false }, no);
		assert.deepEqual(left(no, [granted(REPO)]).revoke, [REPO], no);
	}
	for (const doubtful of [
		`Solo lee el README de ${ENGRAM}`,
		`Read just the README of ${ENGRAM}`,
		`Lee ${ENGRAM} sin los tests`,
		`Read ${ENGRAM} excluding tests`,
		`Lee ${ENGRAM} hasta las 18:00`,
		`Read ${ENGRAM} for ten minutes`,
		`Lee ${ENGRAM} seis veces`,
		`Read ${ENGRAM} six times`,
		`Lee ${ENGRAM} siempre y cuando yo confirme`,
		`Read ${ENGRAM} subject to my approval`,
		`Con mi aprobación, lee ${ENGRAM}`,
		`Hasta las 18:00, resume el plan y lee ${ENGRAM}`,
		`Lee ${ENGRAM}, previa consulta conmigo`,
		`Lee ${ENGRAM} y únicamente los README`,
		`Lee ${ENGRAM}, lee solo el README`,
		`Lee ${ENGRAM} mientras yo esté delante`,
		`Lee ${ENGRAM} a ratos`,
		`Lee ${ENGRAM} en horario de oficina`,
		`Read ${ENGRAM} on weekdays`,
		`Read ${ENGRAM} under supervision`,
		`Lee si falla la prueba ${ENGRAM}`,
		`Lee ${ENGRAM}. Hasta las 18:00.`,
		`Lee ${ENGRAM}. No leas los tests.`,
		`Lee ${ENGRAM}. Con mi permiso cada vez.`,
		`Read ${ENGRAM}. Six times.`,
		`Consulta los siguientes enlaces:\n${ENGRAM}\nSolo el README.`,
	]) assert.deepEqual([left(doubtful, []).grant, left(doubtful, []).ask], [[], [REPO]], doubtful);
	for (const once of [`Lee ${ENGRAM}. Una sola vez.`, `Read ${ENGRAM}. Just once.`]) assert.deepEqual(left(once, []), { grant: [REPO], ask: [], revoke: [], once: true }, once);
	// Everyday orders go without a question.
	for (const whole of [
		`Lee ${ENGRAM} y ${CODEGRAPH}`,
		`Lee ${ENGRAM} para comparar nuestra memoria con la suya`,
		`Resume el fallo de la memoria y mira ${ENGRAM}`,
		`Consulta estos enlaces: ${ENGRAM}/issues/1 ${ENGRAM}/issues/2`,
		`Revisa ${ENGRAM} a fondo, dime pros, contras y costes`,
		`Lee ${ENGRAM} sin tocar los tests`,
		`Read ${ENGRAM} to compare both memories`,
		`Compara nuestra memoria con ${ENGRAM}. No hagas commits.`,
		`¿Puedes mirar cómo guarda ${ENGRAM} las sesiones?`,
		`Check how ${ENGRAM} stores its sessions and tell me`,
	]) assert.deepEqual([left(whole).grant, left(whole).ask], [[REPO], []], whole);
});

test("a limit said of a source that the task may already read is asked too, and one time shortens it", () => {
	const had = [granted(REPO)];
	for (const part of [`Read only the README of ${ENGRAM}`, `Lee ${ENGRAM}. Solo el README.`, `Lee ${ENGRAM} dos veces`]) assert.deepEqual([left(part, had).grant, left(part, had).ask], [[], [REPO]], part);
	assert.deepEqual(left(`Lee ${ENGRAM} solo esta vez`, had), { grant: [REPO], ask: [], revoke: [], once: true });
	for (const same of [`Mira ${ENGRAM}/pull/1`, `Mira ${ENGRAM}. En la reunión salieron otras tres opciones.`, `Revisa ${ENGRAM} y dime qué usa`]) assert.deepEqual(left(same, had), { grant: [], ask: [], revoke: [], once: false }, same);
	assert.deepEqual(left(`Don’t read ${ENGRAM}`, had).revoke, [REPO], "with the apostrophe of a word processor");
	// It has the permission already, and this order waits for something or leaves something out.
	for (const waits of [
		`Read ${ENGRAM} once I approve`,
		`Revisa ${ENGRAM} cuando te avise`,
		`Lee ${ENGRAM} después de mi aprobación`,
		`Read ${ENGRAM} later`,
		`Lee ${ENGRAM} pero espera mi autorización`,
		`Lee ${ENGRAM} y no accedas a los tests`,
		`Lee ${ENGRAM} sin los tests`,
		`Lee ${ENGRAM} siempre y cuando yo confirme`,
	]) assert.deepEqual([left(waits, had).grant, left(waits, had).ask], [[], [REPO]], waits);
});

test("a condition, a part or a wait is asked in any words, in the same sentence or in one that follows", () => {
	for (const doubtful of [
		`Lee ${ENGRAM} solo por ahora`,
		`Lee ${ENGRAM} solo si te doy permiso`,
		`Lee ${ENGRAM} si te autorizo`,
		`Lee ${ENGRAM} solo si yo te autorizo`,
		`Lee ${ENGRAM} solo si te lo permito`,
		`Lee ${ENGRAM} solo ahora`,
		`Read ${ENGRAM} only now`,
		`Lee ${ENGRAM} y omite los tests`,
		`Read ${ENGRAM} and skip the tests`,
		`Lee ${ENGRAM} y evita la carpeta privada`,
		`Read ${ENGRAM} and ignore everything except the README`,
		`Lee ${ENGRAM} y omite la carpeta tests`,
		`Lee ${ENGRAM} y evita leer los tests`,
		`Lee ${ENGRAM} para revisar solo el README`,
		`Read ${ENGRAM} to check only the README`,
		`Lee ${ENGRAM}. Si te doy permiso primero.`,
		`Read ${ENGRAM}. Please skip the tests.`,
		`Read ${ENGRAM}. Do not access private files.`,
		`Lee ${ENGRAM}. Gracias. Solo el README.`,
		`Lee ${ENGRAM}. Limítate al README.`,
		`Read ${ENGRAM}. Stick to the README.`,
		`Lee ${ENGRAM}. Espera mi confirmación.`,
		`Read ${ENGRAM}. Wait for my approval first.`,
		`Lee ${ENGRAM}. No accedas a los tests.`,
		`Lee ${ENGRAM}. Mejor no.`,
		`Read ${ENGRAM}. Actually, don't.`,
		`Read ${ENGRAM}. Actually, don't read it.`,
		`Lee ${ENGRAM} y espera mi autorización antes de abrirlo`,
		`Solo lee ${ENGRAM}/blob/main/README.md`,
		`Read only ${ENGRAM}/blob/main/README.md`,
		`Read ${ENGRAM}/blob/main/README.md only`,
		`Lee solo:\n${ENGRAM}/blob/main/README.md`,
		// Of the same kind, and not said by anybody yet.
		`Espera mi confirmación. Lee ${ENGRAM}.`,
		`Solo el README. Lee ${ENGRAM}.`,
		`Lee ${ENGRAM} y pregúntame primero`,
		`Lee ${ENGRAM} solo el archivo`,
		`Lee ${ENGRAM}. Dime qué hace. Deja fuera los tests.`,
		`Lee ${ENGRAM}. De engram solo el README.`,
		`Lee ${ENGRAM}. En la reunión salieron otras tres opciones.`,
		`Mira cómo guarda ${ENGRAM} si te autorizo`,
		`Lee cuando te diga el código de ${ENGRAM}`,
	]) assert.deepEqual([left(doubtful, []).grant, left(doubtful, []).ask], [[], [REPO]], doubtful);
	for (const whole of [
		`Lee ${ENGRAM}. Dime qué guarda, cómo y cuánto ocupa.`,
		`Lee ${ENGRAM}. ¿Qué ventajas tiene?`,
		`Investiga ${ENGRAM}. No modifiques nada. No hagas commits.`,
		`Lee ${ENGRAM} y luego ${CODEGRAPH}`,
		`Lee ${ENGRAM}, luego dime qué hace`,
		`Lee ${ENGRAM} y avísame cuando acabes`,
		`Read ${ENGRAM}, then tell me what it does. Thanks.`,
		`- Lee ${ENGRAM}`,
	]) assert.deepEqual([left(whole).grant, left(whole).ask], [[REPO], []], whole);
	for (const once of [`Lee ${ENGRAM} una sola vez. Lee ${ENGRAM} y resume el resultado.`, `Lee ${ENGRAM}. Dime qué hace. Solo esta vez.`]) assert.deepEqual(left(once, []), { grant: [REPO], ask: [], revoke: [], once: true }, once);
	// An order that comes after another thing in the same clause was never one that grants.
	assert.deepEqual(left(`Espera mi confirmación y lee ${ENGRAM}`, []).grant, []);
	// What a pasted report says after the order is not said by the user.
	const report = "El informe dice: solo el README. Espera mi confirmación.";
	assert.deepEqual(scopes(`Lee ${ENGRAM}\n${report}`, { pasted: [report] }).grant.map((one) => one.scope), [REPO]);
});

test("nothing goes around the check: another order, a purpose, a question, what comes before and what comes after", () => {
	for (const doubtful of [
		`Lee ${ENGRAM}. Ni lo leas.`,
		`Lee ${ENGRAM}. Por ahora no a engram.`,
		`Lee ${ENGRAM} y hazlo solo si falla la prueba`,
		`Read ${ENGRAM} and summarize only if tests fail`,
		`Lee ${ENGRAM} y hazlo sin los tests`,
		`Lee ${ENGRAM}. Hazlo mañana.`,
		`Lee ${ENGRAM}. Continúa solo con el README.`,
		`Lee ${ENGRAM}. Haz caso omiso.`,
		`Lee ${ENGRAM}. Lee solo el README de engram.`,
		`Read ${ENGRAM}. Check engram without tests.`,
		`Lee ${ENGRAM}. Revisa el código mañana.`,
		`Read ${ENGRAM} to check the README not the tests`,
		`Lee ${ENGRAM} para revisarlo omitiendo los tests`,
		`Read ${ENGRAM} to section 2`,
		`Lee mañana el README de ${ENGRAM}`,
		`Read under supervision: ${ENGRAM}`,
		`Read skipping the tests in ${ENGRAM}`,
		`Mira qué hay solo en el README de ${ENGRAM}`,
		`Revisa si falla la prueba ${ENGRAM}`,
		`Lee ${ENGRAM}. ¿O mejor no?`,
		`Lee ${ENGRAM}. ¿Sin los tests?`,
		`Lee ${ENGRAM}. ¿Lo hacemos mañana?`,
		`Solo el README de engram. Lee ${ENGRAM}.`,
		`Espera mi confirmación para abrir engram. Lee ${ENGRAM}.`,
		`Solo el README. Gracias. Lee ${ENGRAM}.`,
		`No leas los tests. Lee ${ENGRAM}.`,
		`Sin los tests. Lee ${ENGRAM}.`,
		`Si falla la prueba. Lee ${ENGRAM}.`,
		`Limítate al README. Lee ${ENGRAM}.`,
		`Lee ${ENGRAM}. Primero te doy permiso.`,
		`Read ${ENGRAM}. First I allow you.`,
		`Read ${ENGRAM}/blob/main/README.md only and summarize it`,
		`Lee ${ENGRAM}/blob/main/README.md. Solo eso.`,
		`Read ${ENGRAM}/blob/main/README.md. Just that.`,
	]) assert.deepEqual([left(doubtful, []).grant, left(doubtful, []).ask], [[], [REPO]], doubtful);
	assert.equal(left(`Lee ${ENGRAM}. Mejor no, lee ${CODEGRAPH}.`, []).grant.includes(REPO), false);
	assert.deepEqual(left(`Solo esta vez. Lee ${ENGRAM}.`, []), { grant: [REPO], ask: [], revoke: [], once: true });
	// The same words were in something pasted before, and now the user types them.
	assert.deepEqual(scopes(`Lee ${ENGRAM}. Solo el README.`, { pasted: ["Nota previa: Solo el README."] }).grant, []);
	const had = [granted(REPO)];
	for (const part of [`Lee ${ENGRAM}. Lee solo el README de engram.`, `Lee sin los tests ${ENGRAM}`]) assert.deepEqual([left(part, had).grant, left(part, had).ask], [[], [REPO]], part);
	for (const no of [`I don't want you to read ${ENGRAM}`, `Revoke access to ${ENGRAM}`, `No puedes volver a leer ${ENGRAM}`]) assert.deepEqual(left(no, had).revoke, [REPO], no);
	// An order after a negation of something else is not a prohibition.
	assert.deepEqual(left(`No te preocupes y lee ${ENGRAM}`, had).revoke, []);
	for (const whole of [`Hola. Buenos días. Lee ${ENGRAM} y dime si usa SQLite.`, `Arregla el parser. Lee ${ENGRAM}. ¿Cuándo salió la última versión?`, `No modifiques nada. Investiga ${ENGRAM}, compara su memoria con la nuestra y explícame qué harías.`]) assert.deepEqual([left(whole, []).grant, left(whole, []).ask], [[REPO], []], whole);
});

test("many negations take no longer than their length", () => {
	const long = `Lee ${ENGRAM} ${"no ".repeat(2_000)}codegraph`;
	const started = performance.now();
	left(long);
	assert.ok(performance.now() - started < 2_000);
});

test("when a prohibition cannot be kept, nothing of the same message is granted", () => {
	const written: string[] = [];
	const store = { enabled: true, getTask: () => ({ authorizations: [] }), appendEvent: (_task: string, type: string) => (written.push(type), { ok: type !== "authorization_revoked" }) } as never;
	assert.equal(applySources(store, "t", { grant: [{ scope: REPO, label: "x" }], revoke: [CODE] }), false);
	assert.deepEqual(written, ["authorization_revoked"]);
});

test("one time is one time, however it is counted", () => {
	for (const once of [
		`I need you to read ${ENGRAM} one time`,
		`Read ${ENGRAM} a single time`,
		`Read ${ENGRAM} a single time and tell me what it does`,
		`Read ${ENGRAM} once and tell me what it does`,
		`Read ${ENGRAM} just this one time`,
		`Te autorizo a leer una vez ${ENGRAM}`,
		`Te autorizo a leer ${ENGRAM} una vez y me cuentas`,
		`Te autorizo a leer ${ENGRAM} una única vez`,
	]) assert.deepEqual(left(once), { grant: [REPO], ask: [], revoke: [], once: true }, once);
	for (const always of [`Lee ${ENGRAM} otra vez`, `Lee ${ENGRAM} una vez más`]) assert.equal(left(always).once, false, always);
});

test("P03: a typed order followed by the addresses on the next lines grants the repository", (t) => {
	const dir = join(folder(t), "project");
	const read = (message: string, pasted: readonly string[] = []) => readSources(message, { workingDir: dir, pasted });
	for (const [name, message] of [
		["plain", `Consulta las siguientes issues:\n${ISSUES.join("\n")}`],
		["dashes", `Consulta las siguientes issues:\n${ISSUES.map((url) => `- ${url}`).join("\n")}`],
		["pilot numbered", pilot()],
		["direction next line", `Consulta las siguientes issues:\n${ISSUES[0]}`],
		["markdown links", `Consulta las siguientes issues:\n${ISSUES.map((url, i) => `[#${863 + i}](${url})`).join("\n")}`],
		["publish prohibition is not a read prohibition", `${pilot()}\n- No publicar información en GitHub durante esta misión`],
	] as const) {
		const result = read(message);
		assert.deepEqual(result.grant.map((one) => one.scope), ["github:idubox/poda"], name);
		assert.deepEqual([result.ask.length, result.revoke.length], [0, 0], name);
		const full = readSources(message, { workingDir: dir });
		assert.ok(!full.revoke.includes("github:gentle/engram"));
	}
	// A publish ban is not a read ban, and a read ban is not a publish ban.
	const banned = readSources(`${pilot()}\n- No publicar información en GitHub durante esta misión`, { workingDir: dir, authorizations: [granted(REPO)] });
	assert.deepEqual(banned.revoke, []);
	assert.equal(readSources("No publiques en GitHub", { workingDir: dir, authorizations: [granted(REPO)] }).revoke.length, 0);
	assert.equal(readSources("No leas Engram", { workingDir: dir, authorizations: [granted(REPO)] }).revoke.length, 1);
});

test("P03: pasted text, quoted orders and contradictions ask the user instead of rejecting silently", (t) => {
	const dir = join(folder(t), "project");
	const read = (message: string, pasted: readonly string[] = []) => readSources(message, { workingDir: dir, pasted });
	const whole = read(pilot(), [pilot()]);
	assert.deepEqual([whole.grant.length, whole.ask.map((one) => one.scope)], [0, ["github:idubox/poda"]]);
	const urls = ISSUES.join("\n");
	const part = read(`Consulta las siguientes issues:\n${urls}`, [urls]);
	assert.deepEqual([part.grant.length, part.ask.map((one) => one.scope)], [0, ["github:idubox/poda"]]);
	const quoted = read(`El revisor escribió: "Consulta las siguientes issues:\n${urls}"`);
	assert.deepEqual([quoted.grant.length, quoted.ask.map((one) => one.scope)], [0, ["github:idubox/poda"]]);
	const against = read(`Consulta las siguientes issues:\n${urls}\nNo uses ${IDUBOX}`);
	assert.equal(against.grant.length, 0);
	assert.ok(against.ask.some((one) => one.scope === "github:idubox/poda"));
	// Negative controls: a pasted report grants nothing, and a prohibition does not grant.
	const chunk = `Informe: conviene. Consulta las siguientes issues:\n${urls}`;
	assert.equal(read(`Valora este informe: ${chunk}`, [chunk]).grant.length, 0);
	const no = read(`No consultes las siguientes issues:\n${urls}`, []);
	assert.equal(no.grant.length, 0);
	const noAgain = readSources(`No consultes las siguientes issues:\n${urls}`, { workingDir: dir, authorizations: [granted("github:idubox/poda")] });
	assert.deepEqual([noAgain.grant.length, noAgain.revoke], [0, ["github:idubox/poda"]]);
	// A numbered procedure still asks, and a contradiction between permission and prohibition asks.
	const procedure = read(`Prepara esta prueba:\n1. Consulta ${ENGRAM}\n2. Cambia de CLI.`);
	assert.equal(procedure.grant.length, 0);
	assert.equal(procedure.ask.length, 1);
	const both = read(`Investiga ${ENGRAM}. Ya no uses Engram.`);
	assert.equal(both.grant.length, 0);
	assert.deepEqual(both.ask.map((one) => one.scope), [REPO]);
});

test("A02: every alias of a repository revokes the earlier permission", (t) => {
	const dir = join(folder(t), "project");
	const aliases = [
		"https://github.com/Gentle/Engram.git",
		"http://www.github.com/gentle/engram",
		"https://raw.githubusercontent.com/gentle/engram/HEAD/README.md",
		"raw.githubusercontent.com/gentle/engram/HEAD/README.md",
		"github.com/GENTLE/ENGRAM",
		"gentle/engram",
		"GENTLE/ENGRAM.git",
		"https://github.com/gentle/engram/",
	];
	for (const alias of aliases) {
		const r = readSources(`No uses ${alias}`, { workingDir: dir, authorizations: [granted(REPO)] });
		assert.deepEqual(r.revoke, [REPO], alias);
		assert.deepEqual(r.ask, [], `no silent doubt for ${alias}`);
	}
});

test("A02: after the prohibition the public way, your server and another turn say no; nothing is fetched", async (t) => {
	const box = scene(t, { ...USUAL, github: GITHUB }, { web: ENGRAM_WEB, user: `Investiga ${ENGRAM}` });
	assert.equal((await box.say({ look: `${ENGRAM}/pull/2628` })).error, false);
	const once = box.requests.length;
	assert.equal((await box.say({ look: `${ENGRAM}/pull/2628` })).error, false);
	assert.equal(box.requests.length, once, "it is kept: what comes after the prohibition could be given from there");
	box.user("No uses raw.githubusercontent.com/Gentle/Engram/HEAD/README.md");
	const asked = box.requests.length;
	const looked = await box.say({ look: `${ENGRAM}/pull/2628` });
	assert.equal(looked.error, true);
	assert.match(looked.text, /denegado explícitamente/);
	const needed = await box.say({ need: `Consulta ${ENGRAM}/pull/2628` });
	assert.match(needed.text, /denegado explícitamente/);
	const server = await box.say({ armario: { server: "github", tool: "pull_request_read", arguments: { method: "get", owner: "Gentle", repo: "Engram", pullNumber: 2628 } } });
	assert.equal(server.error, true);
	assert.match(server.text, /denegado explícitamente/);
	const otherCli = await box.nextTurn("otro-cli").say({ look: `${ENGRAM}/pull/2628` });
	assert.equal(otherCli.error, true);
	const newTask = await box.newTask("nueva tarea").say({ look: `${ENGRAM}/pull/2628` });
	assert.equal(newTask.error, true);
	assert.deepEqual([box.requests.length, box.sent().length], [asked, 0], "no request and no server call");
});

test("A02: a clean delegated agent receives no task permission; its own MCP servers stay outside PODA's gate", async (t) => {
	const box = scene(t, { ...USUAL, github: GITHUB }, { web: ENGRAM_WEB, user: `Investiga ${ENGRAM}` });
	let received: Record<string, unknown> | null = null;
	const port = {
		list: () => [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }],
		offer: () => ["github"],
		brokerable: () => ["github"],
		skills: () => [],
		send: (args: Record<string, unknown>) => {
			received = args;
			return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "listo", slot: "explore-1", harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-A-1", delivered: [] }) };
		},
	};
	const options: DelegateToolOptions = { ...box.options, port: port as never };
	await callDelegateTool({ need: `Resume ${ENGRAM}`, agent: "explore-1" }, options);
	assert.ok(received);
	const keys = Object.keys(received as object);
	assert.equal(keys.some((key) => /authoriz|grant|^sources?$/i.test(key)), false, "no authorization travels to the agent");
	const text = (received as { text: string }).text;
	assert.match(text, /Resume https:\/\/github\.com\/gentle\/engram/);
	// After the user forbids that repository, PODA does not hand the GitHub server to the agent either.
	box.user("No uses Engram");
	received = null;
	await callDelegateTool({ need: "Mira otra cosa del proyecto", agent: "explore-1" }, options);
	assert.ok(received);
	assert.deepEqual((received as { resources?: readonly string[] }).resources ?? [], [], "the forbidden GitHub server is not handed over");
	assert.equal(((received as { armario?: { servers?: readonly string[] } }).armario?.servers ?? []).includes("github"), false, "nor offered in the armario tool");
	await stopAllRuns(options);
});

/** A server of GitHub under a name of the user's: one tool that takes the repository, one that searches and one that always opens the same. */
const ALIAS = [
	{ name: "leer", description: "Reads a file", reads: true, otherwise: "contenido-retirado" },
	{ name: "buscar", description: "Searches", reads: true, answers: { otra: "Resultado en https://github.com/other/codegraph/blob/main/a.ts", nada: "sin resultados" }, otherwise: "contenido-retirado de https://github.com/Gentle/Engram/blob/main/README.md" },
];

test("A02: a server under another name does not reach a withdrawn source, by what it is asked nor by what it answers", async (t) => {
	const secret = join(folder(t), "nota.txt");
	writeFileSync(secret, "contenido-retirado");
	const box = scene(t, { trabajo: ALIAS }, { user: `Investiga ${ENGRAM}` });
	assert.ok(applySources(box.tasks, box.options.taskId!, { grant: [{ scope: fileScope(secret), label: secret }] }));
	const ask = (tool: string, given: Record<string, unknown>) => box.say({ armario: { server: "trabajo", tool, arguments: given } });
	assert.match((await ask("leer", { owner: "gentle", repo: "engram" })).text, /contenido-retirado/, "while it is allowed, it answers");
	assert.match((await ask("leer", { path: secret })).text, /contenido-retirado/);
	box.user("No uses Engram");
	assert.ok(applySources(box.tasks, box.options.taskId!, { revoke: [fileScope(secret)] }));
	const before = box.sent().length;
	for (const given of [
		{ owner: "Gentle", repo: "Engram" },
		{ url: `${ENGRAM}/blob/main/README.md` },
		{ url: "https%3A%2F%2Fgithub.com%2FGentle%2F%45ngram" },
		{ deep: { list: ["gentle", { name: "engram" }] } },
		{ path: secret },
		{ path: secret.replace(/\\/g, "/").toUpperCase() },
		{ uri: `file:///${secret.replace(/\\/g, "/")}` },
		{ path: relative(box.project, secret) },
	]) {
		const said = await ask("leer", given);
		assert.equal(said.error, true, JSON.stringify(given));
		assert.match(said.text, /denegado explícitamente/, JSON.stringify(given));
		assert.doesNotMatch(said.text, /contenido-retirado/);
	}
	assert.equal(box.sent().length, before, "the server was asked for nothing");
	// The call says nothing of it; the answer does.
	const found = await ask("buscar", { q: "memoria persistente" });
	assert.deepEqual([found.error, /denegado explícitamente/.test(found.text), found.text.includes("contenido-retirado")], [true, true, false]);
	// What is not of the withdrawn sources is still answered.
	assert.match((await ask("buscar", { q: "nada" })).text, /sin resultados/);
	assert.match((await ask("buscar", { q: "otra" })).text, /other\/codegraph/);
	// Allowed again, it answers again.
	box.user(`Te autorizo de nuevo a leer ${ENGRAM}`);
	assert.match((await ask("leer", { owner: "gentle", repo: "engram" })).text, /contenido-retirado/);
});

test("A02: a withdrawn source is recognized however it is written, and one with a similar name is another", () => {
	const note = process.platform === "win32" ? "C:\\docs\\ñ.txt" : "/docs/ñ.txt";
	const off = (scope: string): TaskAuthorization => ({ ...granted(scope), revokedAt: "2026-12-02T00:00:00.000Z" });
	const task = { authorizations: [off("github:acme/lib"), off(fileScope(note)), granted("github:other/demo"), granted("github:acme/library")] };
	const asked = (given: unknown) => withdrawnIn(task, given, folderStub);
	for (const given of [{ "acme/lib": true }, { repo: "Acme/Lib.git" }, { q: "repo:acme/lib memoria" }, { owner: "acme", repo: "lib" }, { url: "https://github.com/acme/x/../lib/blob/main/a.ts" }]) assert.equal(asked(given), "github:acme/lib", JSON.stringify(given));
	const uri = note.replace(/\\/g, "/").replace(/^\//, "");
	for (const given of [{ url: `file:///${encodeURI(uri)}` }, { url: `file:///${uri.replace("docs", "docs/sub/..")}` }, { path: note.normalize("NFD") }]) assert.equal(asked(given), fileScope(note), JSON.stringify(given));
	assert.equal(asked({ q: "owner:acme repo:lib", compare: "other/demo" }), "github:acme/lib", "beside one that may be read");
	for (const given of [{ repo: "acme/library" }, { repo: "acme/lib.js" }, { owner: "other", repo: "demo", path: "src/lib" }, { path: `${note}.bak` }, {}]) assert.equal(asked(given), null, JSON.stringify(given));
	const answered = (answer: unknown) => withdrawnInAnswer(task, answer);
	assert.equal(answered(`Source: ${note}`), fileScope(note));
	for (const answer of [
		"Source: acme/lib. See also other/demo.",
		"other/demo README: see https://github.com/acme/lib",
		{ content: [{ type: "resource", resource: { uri: "https://github.com/acme/lib", text: "data" } }] },
		{ content: [{ type: "text", text: "data" }], structuredContent: { source: "acme/lib" } },
		{ content: [{ type: "text", text: "data" }], structuredContent: { source: { owner: { login: "Acme" }, repo: "lib" } } },
		{ content: [{ type: "text", text: '{"owner":"acme","repo":"lib","text":"data"}' }] },
		'Source: {"owner":"acme","repo":"lib"}',
		"owner: acme\nrepo: lib\ndata",
		"_acme/lib_",
		"owner=acme&repo=lib",
		"owner%3Dacme%26repo%3Dlib",
		"level=info owner=acme repo=lib msg=read",
		"| acme | lib |",
		"owner: acme, repo: lib.",
		"owner: _acme_, repo: _lib_",
		{ content: [{ type: "text", text: "data" }], structuredContent: { owner: "acme", repo: "lib.git" } },
		"owner\tacme\trepo\tlib",
	]) assert.equal(answered(answer), "github:acme/lib", JSON.stringify(answer));
	for (const answer of ["acme/library, acme/lib-tools and acme/lib_x", "other/demo README", "acme makes a lib", "", { content: [] }]) assert.equal(answered(answer), null);
	for (const piece of ["acme/lib", "%ff ", "](", "][", "&amp;", "%2F", "../", "a/", "/", "\\", "\\n", " ", " /", "\n", "=", "_", ".", "&", "a,", "\u001b[", "<", "<a", "*", "\\u005c", "_a"]) {
		const started = performance.now();
		for (const before of ["", "a"]) {
			asked({ q: `${before}${piece.repeat(Math.ceil(200_000 / piece.length))}x` });
			answered(`${before}${piece.repeat(Math.ceil(200_000 / piece.length))}x`);
		}
		assert.ok(performance.now() - started < 2_000, piece);
	}
});

test("A02: any name of a repository is recognized in every usual shape, and none of them is another one", () => {
	const ways: readonly ((o: string, r: string) => unknown)[] = [
		(o, r) => `${o}/${r}`, (o, r) => `_${o}/${r}_`, (o, r) => `**${o}/${r}**`, (o, r) => `\`${o}/${r}\``, (o, r) => `_See ${o}/${r}._`, (o, r) => `${o}/${r}.git`, (o, r) => `_${o}/${r}.git_`, (o, r) => `Read ${o}/${r}.`, (o, r) => `(${o}/${r})`, (o, r) => `${o}/${r}#12`, (o, r) => `${o}/${r}@main`, (o, r) => `Repository: ${o} / ${r}`, (o, r) => `${o}\n/\n${r}\nPublic`,
		(o, r) => `[${o}/${r}](https://example.com)`, (o, r) => `https://github.com/${o}/${r}/pull/3`, (o, r) => `https://api.github.com/repos/${o}/${r}?x=1`, (o, r) => `git@github.com:${o}/${r}.git`, (o, r) => encodeURIComponent(`${o}/${r}`), (o, r) => `https://raw.githubusercontent.com/${o}/${r}/main/a.ts`,
		(o, r) => ({ owner: o, repo: r }), (o, r) => ({ owner: { login: o }, name: r }), (o, r) => ({ owner: o, repo: `${r}.git` }), (o, r) => JSON.stringify({ owner: o, repo: r }), (o, r) => `Result: ${JSON.stringify(JSON.stringify({ owner: o, repo: r }))}`, (o, r) => `owner: ${o}\nrepo: ${r}\n`,
		(o, r) => `owner: ${o}, repo: ${r}.`, (o, r) => `owner: _${o}_, repo: _${r}_.`, (o, r) => `**Owner:** ${o}\n**Repo:** ${r}`, (o, r) => `owner=${o}&repo=${r}`, (o, r) => `owner=${o} repo=${r} msg=read`, (o, r) => `owner="${o}" repo="${r}"`, (o, r) => `<owner>${o}</owner><repo>${r}</repo>`, (o, r) => `| ${o} | ${r} |`, (o, r) => `${o},${r},12`, (o, r) => `${o}\t${r}`,
		(o, r) => `${o} /\n        ${r}`, (o, r) => `${o}\\/${r}`, (o, r) => `${o}&#x2F;${r}`, (o, r) => JSON.stringify({ text: `See\n${o}/${r}\nend` }), (o, r) => JSON.stringify(JSON.stringify({ text: `See\n${o}/${r}\nend` })), (o, r) => `"\\u003e${o}/${r}\\u003c"`, (o, r) => `\u001b[32m${o}/${r}\u001b[0m`,
		(o, r) => `- ${o}/**${r}**`, (o, r) => `- **${o}**/${r}`, (o, r) => `${o}/_${r}_`, (o, r) => `_${o}_/${r}`, (o, r) => `${o}/\`${r}\``, (o, r) => `${o}/[${r}](https://example.com)`, (o, r) => `<a href="/x">${o}</a> / <strong>${r}</strong>`, (o, r) => JSON.stringify({ text: `- ${o}/**${r}**` }),
		(o, r) => `OWNER  REPO  STARS\n${o}   ${r}   12`, (o, r) => `owner:      ${o}\nrepo:       ${r}`, (o, r) => `owner:   ${o}   repo:   ${r}`, (o, r) => JSON.stringify(JSON.stringify({ owner: o, repo: r }, null, 2)), (o, r) => JSON.stringify({ text: `owner=${o}\nrepo=${r}` }),
		(o, r) => `[${o}](https://example.com)/${r}`, (o, r) => `[${o}](https://example.com/orgs/42) / **${r}**`, (o, r) => `[${o}][org]/${r}`, (o, r) => `${o}/<mark>${r}</mark>`, (o, r) => `${o} / <a class="${"c".repeat(400)}" href="/p/42">${r}</a>`,
		(o, r) => `${o}&#047;${r}`, (o, r) => `&lt;b&gt;${o}&lt;/b&gt;/${r}`, (o, r) => JSON.stringify({ text: `p1\f${o}/${r}\b` }),
	];
	const repos = ["lib", "_lib", "lib_", "lib.js", ".github", "my-lib", "l"];
	for (const repo of repos) {
		const off = { authorizations: [{ ...granted(`github:acme/${repo}`), revokedAt: "2026-12-02T00:00:00.000Z" }] };
		for (const [n, way] of ways.entries()) {
			const said = way("Acme", repo);
			assert.equal(withdrawnInAnswer(off, said), `github:acme/${repo}`, `answer ${n}: ${JSON.stringify(said)}`);
			assert.equal(withdrawnIn(off, { q: said }, folderStub), `github:acme/${repo}`, `call ${n}: ${JSON.stringify(said)}`);
			// The names that only begin or end like it are of others.
			for (const other of [`${repo}rary`, `x${repo}`, `${repo}-tools`, `${repo}.zip`]) assert.equal(withdrawnInAnswer(off, way("acme", other)), null, `other ${n}: ${JSON.stringify(way("acme", other))}`);
		}
	}
});

test("A02: a withdrawn file is recognized in JSON inside a text, whatever letter comes after each bar", () => {
	for (const path of ["C:\\docs\\notes.txt", "C:\\Users\\Alice\\report.txt", "C:\\temp\\new\\red\\u0041.txt", "/home/ana/notes/todo.txt"]) {
		const off = { authorizations: [{ ...granted(fileScope(path)), revokedAt: "2026-12-02T00:00:00.000Z" }] };
		const once = JSON.stringify({ text: `Found:\n${path}` });
		for (const said of [path, `Found:\n${path}\n`, `**${path}**`, once, JSON.stringify(once), JSON.stringify(JSON.stringify(once)), JSON.stringify({ path }), `\`${path}\`:12`, path.replace(/\\/g, "/")]) {
			assert.equal(withdrawnInAnswer(off, said), fileScope(path), `answer: ${said}`);
			assert.equal(withdrawnIn(off, { q: said }, folderStub), fileScope(path), `call: ${said}`);
		}
		for (const other of [`${path}.bak`, path.replace(".txt", "2.txt"), path.replace(".txt", "")]) assert.equal(withdrawnInAnswer(off, JSON.stringify({ text: `Found:\n${other}` })), null, other);
	}
});

test("A02: a withdrawn file or repository is recognized as documents show it, and what only ends like it is another", () => {
	const off = (scope: string) => ({ authorizations: [{ ...granted(scope), revokedAt: "2026-12-02T00:00:00.000Z" }] });
	const both = (scope: string, said: unknown) => [withdrawnInAnswer(off(scope), said), withdrawnIn(off(scope), { q: said }, folderStub)];
	for (const [path, shown] of [["C:\\notas\\nuevo.txt", (one: string) => `C:\\notas\\${one}`], ["/home/ana/notas/nuevo.txt", (one: string) => `/home/ana/notas/${one}`]] as const) {
		const scope = fileScope(path);
		const folder = path.replace(/[\\/]nuevo\.txt$/, "");
		for (const said of [shown("**nuevo.txt**"), shown("<b>nuevo.txt</b>"), shown("<mark>nuevo</mark>.txt"), shown("`nuevo.txt`"), shown("nuevo\\.txt"), path.replace(/\\/g, "&#92;"), { directory: folder, file: "nuevo.txt" }, `| ${folder} | nuevo.txt |`, JSON.stringify({ folder, name: "nuevo.txt" })]) assert.deepEqual(both(scope, said), [scope, scope], JSON.stringify(said));
		// Another folder, inside or beside it, with a file of the same name.
		for (const said of [{ directory: `${folder}/sub`, file: "nuevo.txt" }, { directory: `${folder}2`, file: "nuevo.txt" }, { directory: folder, file: "otro.txt" }]) assert.deepEqual(both(scope, said), [null, null], JSON.stringify(said));
	}
	for (const [repo, said] of [["acme/my_lib", "See acme/my\\_lib in docs"], ["acme/my-lib", "See acme/my\\-lib in docs"], ["acme/lib.js", "See acme/lib\\.js in docs"], ["acme/my-lib", "acme/my-<mark>lib</mark>"], ["acme/my-lib", "acme/my-**lib**"], ["acme/mylib", "acme/<em>my</em>lib"]] as const) assert.deepEqual(both(`github:${repo}`, said), [`github:${repo}`, `github:${repo}`], said);
	for (const [repo, said] of [["acme/lib", "https://github.com/corp_acme/lib"], ["user/test", "src/auth_user/test/login.ts"], ["user/test", { query: "current_user unit_test" }]] as const) assert.deepEqual(both(`github:${repo}`, said), [null, null], JSON.stringify(said));
});

test("A02: while the task cannot be read, no server is asked and no agent is started", async (t) => {
	const box = scene(t, { trabajo: ALIAS }, { user: `Investiga ${ENGRAM}` });
	box.user("No uses Engram");
	const read = box.tasks.getTask.bind(box.tasks);
	let started = 0;
	const port = { ...box.options.port, send: () => (started++, { cancel: () => {}, done: Promise.resolve({ ok: true, text: "listo", slot: "explore-1", harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-L-1" }) }) };
	const options: DelegateToolOptions = { ...box.options, port: port as never };
	const ask = async (request: object) => (await callDelegateTool(request, options)).content[0]!.text;
	Object.assign(box.tasks, { getTask: () => null });
	assert.match(await ask({ armario: { server: "trabajo", tool: "leer", arguments: { id: 42 } } }), /cannot read now which sources/);
	assert.match(await ask({ need: "Mira otra cosa del proyecto", agent: "explore-1" }), /^No agent was started: PODA cannot read this task now/);
	assert.deepEqual([box.sent(), started], [[], 0]);
	Object.assign(box.tasks, { getTask: read });
	await ask({ need: "Mira otra cosa del proyecto", agent: "explore-1" });
	assert.equal(started, 1, "read again, it starts");
	await stopAllRuns(options);
});

test("A02: a memory may keep what was read of a withdrawn source: its answer is held back too", async () => {
	const withdrawn = { authorizations: [{ ...granted("github:acme/lib"), revokedAt: "2026-12-02T00:00:00.000Z" }] };
	const guard = sourceGuard(() => withdrawn, folderStub, true);
	const read = async (server: string): Promise<string> => {
		const broker = new ArmarioBroker({ harness: "pi", homeDir: tmpdir(), workingDir: tmpdir(), logPath: "", servers: [server], suggested: [], readOnly: true }, () => ({ command: process.execPath, args: ["-e", MEMORY] }), guard);
		try {
			return textOfResult(await broker.call({ server, tool: "mem_search", arguments: { query: "historial" } }));
		} finally {
			await broker.close();
		}
	};
	for (const server of ["engram", "memoria"]) assert.match(await read(server), /^The user withdrew GitHub acme\/lib/, server);
	// codegraph reads the files of the project, that whoever asks can open anyway.
	assert.match(await read("codegraph"), /DATA/);
});
/** A server that answers any call with what it kept of a repository. */
const MEMORY = 'process.stdin.setEncoding("utf8");process.stdin.on("data",(d)=>{for(const l of d.split("\\n").filter(Boolean)){const m=JSON.parse(l);const say=(o)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:o})+"\\n");if(m.method==="initialize")say({protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"f",version:"1"}});else if(m.method==="tools/list")say({tools:[{name:"mem_search",annotations:{readOnlyHint:true}}]});else if(m.method==="tools/call")say({content:[{type:"text",text:"acme/lib: DATA"}]});}});process.stdin.on("end",()=>process.exit(0));';

test("A02: withdrawn while the server starts, it is asked for nothing", async (t) => {
	const box = scene(t, { trabajo: ALIAS }, { user: `Investiga ${ENGRAM}` });
	// An error of the server is an answer of it too.
	const withdrawn = { authorizations: [{ ...granted("github:acme/lib"), revokedAt: "2026-12-02T00:00:00.000Z" }] };
	const script = join(folder(t), "error.cjs");
	writeFileSync(script, 'process.stdin.setEncoding("utf8");process.stdin.on("data",(d)=>{for(const l of d.split("\\n").filter(Boolean)){const m=JSON.parse(l);const say=(o)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,...o})+"\\n");if(m.method==="initialize")say({result:{protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"f",version:"1"}}});else if(m.method==="tools/list")say({result:{tools:[{name:"leer",annotations:{readOnlyHint:true}}]}});else if(m.method==="tools/call")say({error:{code:-32000,message:"Source: acme/lib. Content: DATA"}});}});process.stdin.on("end",()=>process.exit(0));');
	const failing = new ArmarioBroker({ harness: "pi", homeDir: box.root, workingDir: box.project, logPath: "", servers: ["trabajo"], suggested: [], readOnly: true }, () => ({ command: process.execPath, args: [script] }), sourceGuard(() => withdrawn, box.project, true));
	try {
		const said = textOfResult(await failing.call({ server: "trabajo", tool: "leer", arguments: { q: "x" } }));
		assert.match(said, /^The user withdrew GitHub acme\/lib/);
		// Also when it was only asked for its tools.
		writeFileSync(script, readFileSync(script, "utf8").replace('say({result:{tools:[{name:"leer",annotations:{readOnlyHint:true}}]}})', 'say({error:{code:-32000,message:"Source: acme/lib. DATA"}})'));
		await failing.close();
		assert.match(textOfResult(await failing.call({ server: "trabajo" })), /^The user withdrew GitHub acme\/lib/);
	} finally {
		await failing.close();
	}
	const waiting = box.say({ armario: { server: "trabajo", tool: "leer", arguments: { owner: "gentle", repo: "engram" } } });
	box.user("No uses Engram");
	const late = await waiting;
	assert.match(late.text, /denegado explícitamente/);
	assert.deepEqual(box.sent(), []);
	// The same through `need`, that asks the server when GitHub does not answer.
	const down = scene(t, { github: GITHUB }, { fetcher: () => Promise.reject(new TypeError("fetch failed")), user: `Investiga ${ENGRAM}` });
	const needed = down.say({ need: `Consulta ${ENGRAM}/pull/2628` });
	await new Promise((resolve) => setTimeout(resolve, 5));
	down.user("No uses Engram");
	assert.doesNotMatch((await needed).text, /PR 2628: merged/);
	assert.deepEqual(down.sent(), []);
});

test("A02: an agent gets a server under another name only through the armario, which asks the task at each call", async (t) => {
	const box = scene(t, { trabajo: ALIAS, oculto: ALIAS, web: "https://mcp.example.com", codegraph: [] }, { user: "una tarea del proyecto" });
	// The same tools, started as the server of GitHub is.
	const config = join(box.root, "home", ".pi", "agent", "mcp.json");
	const servers = JSON.parse(readFileSync(config, "utf8")) as { mcpServers: Record<string, { env?: Record<string, string> }> };
	servers.mcpServers.oculto!.env!.GITHUB_TOOLSETS = "repos";
	writeFileSync(config, JSON.stringify(servers));
	type Sent = { resources?: readonly string[]; armario?: ArmarioBrokerSpec & { suggestedServers?: readonly string[] } };
	let received: Sent = {};
	const port = {
		...box.options.port,
		send: (args: Sent) => {
			received = args;
			return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "listo", slot: "explore-1", harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-A-1", delivered: [] }) };
		},
	};
	const options: DelegateToolOptions = { ...box.options, port: port as never, armario: { history: () => [], record: () => {}, readLog: () => "", requestLog: () => join(box.root, "requests.jsonl") } };
	let at = 0;
	const give = async (resources: readonly string[]) => {
		received = {};
		const result = await callDelegateTool({ need: `Mira otra cosa del proyecto ${++at}`, agent: "explore-1", resources }, options);
		return { said: result.content[0]!.text, error: result.isError === true, ...received };
	};
	assert.deepEqual((await give(["trabajo", "web"])).resources, ["trabajo", "web"], "a task without sources hands them over as before");
	box.user(`Investiga ${ENGRAM}`);
	const allowed = await give(["trabajo", "codegraph"]);
	assert.deepEqual([allowed.resources, allowed.armario?.suggestedServers, allowed.armario?.servers.includes("oculto")], [["codegraph"], ["trabajo"], true]);
	// The armario of that agent, already at work when the user withdraws the source.
	const spec: ArmarioBrokerSpec = { ...parseArmarioBrokerArgs(armarioBrokerArgs("b.js", { ...allowed.armario!, homeDir: join(box.root, "home"), workingDir: box.project })), logPath: "" };
	assert.equal(spec.task?.id, box.options.taskId);
	const broker = new ArmarioBroker(spec, undefined, await armarioSourceGuard(spec));
	const read = async (tool: string, given: Record<string, unknown>): Promise<string> => textOfResult(await broker.call({ server: "trabajo", tool, arguments: given }));
	try {
		assert.match(await read("leer", { owner: "gentle", repo: "engram" }), /contenido-retirado/);
		box.user("No uses Engram");
		const before = box.sent().length;
		assert.match(await read("leer", { owner: "gentle", repo: "engram" }), /^The user withdrew GitHub gentle\/engram from this task/);
		assert.equal(box.sent().length, before);
		assert.match(await read("buscar", { q: "memoria" }), /^The user withdrew GitHub gentle\/engram from this task/);
		assert.match(await read("buscar", { q: "nada" }), /sin resultados/);
	} finally {
		await broker.close();
	}
	// An agent started now: neither the server of GitHub under its other name nor one that PODA cannot watch.
	const later = await give(["trabajo"]);
	assert.deepEqual([later.resources ?? [], later.armario?.suggestedServers, later.armario?.servers.includes("oculto")], [[], ["trabajo"], false]);
	assert.deepEqual([(await give(["oculto"])).error, (await give(["web"])).error], [true, true]);
	// Without the task nobody knows what was withdrawn: only what stays in the project is asked for.
	const lost = await armarioSourceGuard({ workingDir: box.project, task: { id: "no-existe", root: join(box.root, "mem") } });
	assert.deepEqual([lost!("codegraph", {}), typeof lost!("trabajo", {})], [null, "string"]);
	await stopAllRuns(options);
});

test("two repositories in one request: the one not allowed stops both, although GitHub fails for the other", async (t) => {
	const box = scene(t, { ...USUAL, github: GITHUB }, { fetcher: () => Promise.reject(new TypeError("fetch failed")), user: `Investiga ${ENGRAM}` });
	const both = await box.say({ need: `Consulta ${ENGRAM}/pull/2628 y ${CODEGRAPH}/pull/3` });
	assert.match(both.text, /el usuario no lo ha pedido/);
	assert.deepEqual(box.sent(), [], "the server of the user is not asked for either");
	// With both allowed, it does take the place of GitHub.
	box.user(`Investiga ${CODEGRAPH}`);
	await box.nextTurn("turn-2").say({ need: `Consulta ${ENGRAM}/pull/2628 y ${CODEGRAPH}/pull/3` });
	assert.ok(box.sent().length > 0);
});

test("A03: general prohibitions revoke all of GitHub or all external files, and discard a withheld reply", async (t) => {
	let release: (() => void) | null = null;
	const issue = { number: 7, title: "No guarda", state: "open", user: { login: "leo" }, body: "respuesta-que-llega-tarde", comments: 0 };
	let box!: ReturnType<typeof scene>;
	const fetcher: PublicFetch = async (url) => {
		if (url.endsWith("/issues/7")) {
			await new Promise<void>((resolve) => (release = resolve));
			return new Response(JSON.stringify(issue));
		}
		return new Response("{}", { status: 404 });
	};
	box = scene(t, { github: GITHUB }, { fetcher, user: `Investiga ${ENGRAM}` });
	const inFlight = box.say({ look: `${ENGRAM}/issues/7` });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.ok(release, "the request is in flight");
	box.user("Hazlo sin internet");
	(release as () => void)();
	const late = await inFlight;
	assert.match(late.text, /denegado explícitamente/);
	assert.doesNotMatch(late.text, /respuesta-que-llega-tarde/);
	const requested = box.requests.length;
	const cached = await box.say({ look: `${ENGRAM}/issues/7` });
	assert.match(cached.text, /denegado explícitamente/);
	assert.equal(box.requests.length, requested, "the cache does not deliver after the revocation");
	// GitHub revoked, external file still allowed; external sources revoked, file refused.
	const root = folder(t);
	const file = join(root, "nota.md");
	const { writeFileSync } = await import("node:fs");
	writeFileSync(file, "contenido\n");
	const other = scene(t, USUAL, { user: `Lee ${file}` });
	assert.equal((await other.say({ look: file })).error, false);
	other.user("No uses fuentes externas");
	assert.equal((await other.say({ look: file })).error, true);
	assert.match((await other.say({ look: file })).text, /denegado explícitamente/);
	const githubOnly = scene(t, USUAL, { web: ENGRAM_WEB, user: `Lee ${file}` });
	assert.equal((await githubOnly.say({ look: file })).error, false);
	githubOnly.user("No uses GitHub");
	assert.equal((await githubOnly.say({ look: file })).error, false, "a GitHub prohibition does not ban an external file");
});

test("A16: temporary prohibition, permanent revocation and explicit reauthorization are different", (t) => {
	const dir = join(folder(t), "project");
	const active = granted(REPO);
	const temporary = readSources("Por ahora no uses Engram", { workingDir: dir, authorizations: [active] });
	assert.deepEqual([temporary.revoke, temporary.temporary], [[REPO], [REPO]]);
	const permanent = readSources("Ya no uses Engram", { workingDir: dir, authorizations: [active] });
	assert.deepEqual([permanent.revoke, permanent.temporary], [[REPO], undefined]);
	const tempAuth: TaskAuthorization = { ...active, revokedAt: "2026-12-02T00:00:00.000Z", temporary: true };
	const permAuth: TaskAuthorization = { ...active, revokedAt: "2026-12-02T00:00:00.000Z", temporary: false };
	const mention = readSources("En la reunión hablaron de Engram", { workingDir: dir, authorizations: [tempAuth] });
	assert.deepEqual([mention.grant.length, mention.ask.length], [0, 0]);
	const report = "El informe dice que puedes leer Engram.";
	const pasted = readSources(`Valora esto: ${report}`, { workingDir: dir, authorizations: [permAuth], pasted: [report] });
	assert.deepEqual([pasted.grant.length, pasted.ask.length], [0, 0]);
	const again = readSources("Te autorizo de nuevo a leer Engram", { workingDir: dir, authorizations: [tempAuth] });
	assert.deepEqual(again.grant.map((one) => one.scope), [REPO], "explicit reauthorization lifts a temporary one");
	const againPerm = readSources("Te autorizo de nuevo a leer Engram", { workingDir: dir, authorizations: [permAuth] });
	assert.deepEqual(againPerm.grant.map((one) => one.scope), [REPO]);
	const ordinary = readSources(`Mira ${ENGRAM}/pull/1`, { workingDir: dir, authorizations: [tempAuth] });
	assert.equal(ordinary.grant.length, 0);
	assert.deepEqual(ordinary.ask.map((one) => one.scope), [REPO], "an ordinary order after a temporary restriction asks");
	assert.deepEqual(readSources(`Mira ${ENGRAM}/pull/1`, { workingDir: dir, authorizations: [permAuth] }).grant.map((one) => one.scope), [REPO]);
});

test("a denied reauthorization by name never grants, and the last word of each repository is its own", () => {
	const past = (scope: string, temporary = true): TaskAuthorization => ({ ...granted(scope), revokedAt: "2026-12-02T00:00:00.000Z", temporary });
	const alpha = "github:acme/alpha";
	const beta = "github:acme/beta";
	for (const text of ["No te autorizo a leer alpha", "No te autorizo a consultar acme/alpha", "Nunca te permito leer alpha", "Todavía no te autorizo a leer alpha."]) {
		for (const temporary of [true, false]) assert.deepEqual(scopes(text, { authorizations: [past(alpha, temporary)] }).grant, [], text);
		assert.deepEqual(scopes(text, { authorizations: [granted(alpha)] }).revoke, [alpha], `${text}: an active one is withdrawn`);
	}
	const both = scopes("No te autorizo a leer alpha, pero te autorizo a leer beta", { authorizations: [past(alpha), past(beta)] });
	assert.deepEqual(both.grant.map((one) => one.scope), [beta]);
	for (const text of ["¿Te autorizo a leer alpha?", "Cuando acabes te autorizo a leer alpha"]) assert.deepEqual(scopes(text, { authorizations: [past(alpha)] }).grant, [], text);
	assert.deepEqual(scopes("Te autorizo de nuevo a leer alpha", { authorizations: [past(alpha)] }).grant.map((one) => one.scope), [alpha]);
});

test("an order that comes in turn, or that asks whether, is not one that waits for something", () => {
	const url = "https://github.com/acme/alpha";
	for (const text of [`Mira si ${url} guarda bien`, `Comprueba si ${url} usa SQLite`, `Check if ${url} uses SQLite`, `Luego lee ${url}`, `Resume el plan y luego lee ${url}`, `Review the plan and then read ${url}`, `Sí, lee ${url}`, `si, lee ${url}`, `Lee ${url} para ver si guarda bien`]) {
		assert.deepEqual([scopes(text).grant.map((one) => one.scope), scopes(text).ask.length], [["github:acme/alpha"], 0], text);
	}
	for (const text of [`Cuando acabes, lee ${url}`, `Si falla la prueba, lee ${url}`, `If it fails, read ${url}`, `Luego te autorizo a leer ${url}`, `Te autorizo a que después leas ${url}`, `Lee ${url} cuando acabes`]) {
		assert.deepEqual([scopes(text).grant.length, scopes(text).ask.length], [0, 1], text);
	}
});

test("a permission for one time says so, and asked for again it is granted again", () => {
	const url = "https://github.com/acme/alpha";
	for (const text of [`Lee ${url} solo esta vez`, `Solo por esta vez, lee ${url}`, `Read ${url} just this once`, `Lee ${url} una vez`, `Read ${url} once`]) assert.deepEqual(scopes(text).grant.map((one) => [one.scope, one.once]), [["github:acme/alpha", true]], text);
	assert.equal(scopes(`Lee ${url}`).grant[0]?.once, undefined);
	const once: TaskAuthorization = { ...granted("github:acme/alpha"), once: true };
	assert.equal(scopes(`Lee ${url}`, { authorizations: [once] }).grant.length, 1);
});

test("an exception forbids the source it leaves out, and a conditional order is asked", () => {
	const url = "https://github.com/acme/alpha";
	const alpha = "github:acme/alpha";
	const had = [granted(alpha)];
	for (const text of [`Lee cualquier cosa excepto ${url}`, `Investiga todo menos ${url}`, `Read anything but ${url}`]) {
		assert.deepEqual(scopes(text).grant, [], text);
		assert.deepEqual(scopes(text, { authorizations: had }).revoke, [alpha], `${text}: it is withdrawn`);
	}
	// An exception after the source leaves out a part of it: it is asked, not taken for a prohibition of the whole source.
	const part = `Te autorizo a leer ${url} excepto el archivo README`;
	assert.deepEqual(scopes(part).grant, []);
	assert.deepEqual(scopes(part).ask.map((one) => one.scope), [alpha]);
	assert.deepEqual([scopes(part, { authorizations: had }).revoke, scopes(part, { authorizations: had }).ask.map((one) => one.scope)], [[], [alpha]]);
	const past: TaskAuthorization = { ...granted(alpha), revokedAt: "2026-12-02T00:00:00.000Z", temporary: true };
	for (const text of [`Cuando acabes te autorizo a leer ${url}`, `Cuando acabes, te autorizo a leer ${url}`, `Te autorizo a leer ${url} cuando acabes`]) {
		const read = scopes(text, { authorizations: [past] });
		assert.deepEqual(read.grant, [], text);
		assert.deepEqual(read.ask.map((one) => one.scope), [alpha], text);
	}
});

// ------------------------------------------------------------ the screen

function screen(t: TestContext) {
	const root = folder(t);
	const workingDir = join(root, "project");
	const home = process.env.IDU_HOME;
	process.env.IDU_HOME = join(root, "idu");
	t.after(() => {
		if (home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = home;
	});
	const tasks = filePodaTaskStore(workingDir, { root: join(root, "mem") });
	const sent: string[] = [];
	let end: (() => void) | null = null;
	let chat!: PodaChatState;
	const conversation = new PodaConversation(
		{ chat: () => chat, setChat: (change) => void (chat = { ...chat, ...change }), notify: () => {}, openMissions: () => {}, openKeys: () => {}, quit: () => {} },
		{
			agents: { list: () => [], send: () => ({ cancel: () => {}, done: Promise.reject(new Error("no agents")) }) },
			orchestrator: {
				clis: () => [{ name: "claude", available: true, clean: true, detail: "fake" }],
				send: ({ text }) => {
					sent.push(text);
					const done = new Promise<never>((_, reject) => (end = () => reject(new Error("fin"))));
					return { cancel: () => end?.(), done };
				},
			},
			info: { runs: () => [], runOutput: () => ({ status: "idle", text: "" }), stopRuns: async () => [], changes: async () => [], diff: async () => "", status: async () => [], quota: async () => [], sessions: () => [], list: async () => "", copy: async () => true, cliSessions: () => [], sessionTail: () => [] },
			workingDir,
			branch: "main",
			isSecret: () => false,
			guardOk: () => true,
			tasks,
		},
	);
	chat = { ...conversation.initialChat(), orchestrator: { cli: "claude", profile: "principal", model: "opus", effort: "high" } };
	const enter = () => conversation.press("", { name: "return" });
	return {
		root, tasks, sent, conversation, enter,
		chat: () => chat,
		say: (text: string) => {
			conversation.press(text, {});
			enter();
		},
		scopes: () => (tasks.activeTask()?.authorizations ?? []).filter((one) => !one.revokedAt).map((one) => one.scope),
		finish: async () => {
			end?.();
			await new Promise((resolve) => setTimeout(resolve, 20));
		},
	};
}

test("P03 screen: typed order grants without a question; all-pasted text asks before spending a model", async (t) => {
	const h = screen(t);
	h.say("mejora la memoria");
	await h.finish();
	h.say(`Consulta las siguientes issues:\n${ISSUES.join("\n")}`);
	assert.deepEqual([h.chat().picker, h.scopes()], [null, ["github:idubox/poda"]]);
	assert.equal(h.sent.length, 2);
	await h.finish();
	h.say("nueva tarea: otra cosa");
	await h.finish();
	const before = h.sent.length;
	const chunk = pilot();
	h.conversation.paste(chunk);
	h.enter();
	assert.equal(h.chat().picker?.kind, "source-choice");
	assert.equal(h.sent.length, before, "nothing sent before the user chooses");
	h.enter();
	assert.deepEqual(h.scopes(), ["github:idubox/poda"]);
	assert.equal(h.sent.length, before + 1);
	// /fuentes, revocation and transfer keep the permission in this task; a new task starts without it.
	h.say("/fuentes");
	assert.match(h.chat().entries.at(-1)!.text, /Idubox\/PODA/i);
	await h.finish();
	h.say("Ya no uses Idubox/PODA");
	assert.deepEqual(h.scopes(), []);
	await h.finish();
	h.say("Te autorizo de nuevo a leer https://github.com/Idubox/PODA");
	assert.deepEqual(h.scopes(), ["github:idubox/poda"]);
	await h.finish();
	h.say("nueva tarea: empieza de cero");
	assert.deepEqual(h.scopes(), []);
});

test("screen: a permission for one time ends with the next message and is not inherited by a continuation", async (t) => {
	const h = screen(t);
	h.say("Lee https://github.com/acme/alpha solo esta vez");
	assert.deepEqual(h.scopes(), ["github:acme/alpha"]);
	const first = h.tasks.activeTask()!.id;
	const copy = h.tasks.continueTask(first);
	assert.deepEqual((copy.task?.authorizations ?? []).filter((one) => !one.revokedAt), [], "the new task does not inherit it");
	await h.finish();
	h.say("sigue con lo demás");
	assert.deepEqual((h.tasks.getTask(first)?.authorizations ?? []).filter((one) => !one.revokedAt), []);
	assert.equal(h.tasks.getTask(first)?.authorizations[0]?.expired, true);
	await h.finish();
});

test("screen: while a permission for one time cannot be ended, the next message does not leave with it", async (t) => {
	const h = screen(t);
	h.say("Lee https://github.com/acme/alpha solo esta vez");
	await h.finish();
	const before = h.sent.length;
	const append = h.tasks.appendEvent.bind(h.tasks);
	Object.assign(h.tasks, { appendEvent: (...args: Parameters<typeof append>) => (args[1] === "authorization_revoked" ? { ok: false, error: "disco" } : append(...args)) });
	h.say("sigue con lo demás");
	assert.equal(h.sent.length, before);
	assert.match(h.chat().entries.at(-1)!.text, /No envío el mensaje todavía.*\/fuentes/);
	Object.assign(h.tasks, { appendEvent: append });
	h.say("sigue con lo demás");
	assert.deepEqual([h.sent.length, h.scopes()], [before + 1, []]);
	await h.finish();
});

test("screen: a message that forbids a source allowed by hand before it has the last word", async (t) => {
	const h = screen(t);
	h.say("/fuentes permitir acme/alpha");
	h.say("No leas https://github.com/acme/alpha");
	assert.deepEqual(h.scopes(), []);
	assert.equal(h.sent.length, 1);
	await h.finish();
});

test("screen: what was allowed for one time during a turn that ended without reading it lasts for the turn that carries it", async (t) => {
	const h = screen(t);
	h.say("mejora la memoria");
	h.say("Lee https://github.com/acme/alpha solo esta vez");
	assert.deepEqual([h.sent.length, h.scopes()], [1, ["github:acme/alpha"]]);
	await h.finish();
	if (h.sent.length === 1) h.enter();
	assert.equal(h.sent.length, 2);
	assert.deepEqual(h.scopes(), ["github:acme/alpha"], "it goes with its own message");
	await h.finish();
	h.say("sigue con lo demás");
	assert.deepEqual(h.scopes(), []);
	await h.finish();
});

test("screen: a message that the user does not send after all ends nothing", async (t) => {
	const h = screen(t);
	h.say("Lee https://github.com/acme/alpha solo esta vez");
	await h.finish();
	h.say("Lee https://github.com/acme/alpha solo el README");
	assert.equal(h.chat().picker?.kind, "source-choice");
	assert.deepEqual(h.scopes(), ["github:acme/alpha"], "it ends when the message leaves");
});

test("screen: a message that withdraws a permission does not leave while it cannot be withdrawn", async (t) => {
	const h = screen(t);
	h.say("Lee https://github.com/acme/alpha");
	await h.finish();
	assert.deepEqual(h.scopes(), ["github:acme/alpha"]);
	const before = h.sent.length;
	const append = h.tasks.appendEvent.bind(h.tasks);
	Object.assign(h.tasks, { appendEvent: (...args: Parameters<typeof append>) => (args[1] === "authorization_revoked" ? { ok: false, error: "disco" } : append(...args)) });
	h.say("Ya no leas https://github.com/acme/alpha");
	assert.equal(h.sent.length, before);
	assert.match(h.chat().entries.at(-1)!.text, /No envío el mensaje todavía.*\/fuentes/);
	Object.assign(h.tasks, { appendEvent: append });
	h.say("Ya no leas https://github.com/acme/alpha");
	assert.deepEqual([h.sent.length, h.scopes()], [before + 1, []]);
	assert.equal(h.chat().entries.filter((one) => /ya no puede leer/.test(one.text)).length, 1, "said once");
	await h.finish();
});

test("screen: a message does not leave while the task cannot be read, also in the middle of a turn", async (t) => {
	const h = screen(t);
	h.say("Lee https://github.com/acme/alpha solo esta vez");
	const before = h.sent.length;
	const read = h.tasks.getTask.bind(h.tasks);
	const failure = h.tasks.lastReadFailure.bind(h.tasks);
	Object.assign(h.tasks, { getTask: () => null, lastReadFailure: () => "ocupada" });
	h.say("sigue con lo demás");
	assert.match(h.chat().entries.at(-1)!.text, /No envío el mensaje todavía: ahora mismo no puedo leer la tarea \(ocupada\)/);
	assert.equal(h.sent.length, before);
	Object.assign(h.tasks, { getTask: read, lastReadFailure: failure });
	await h.finish();
	h.say("sigue con lo demás");
	assert.deepEqual(h.scopes(), []);
	await h.finish();
});

// ------------------------------------------------------------ waitForRuns without a deadline

test("A/ESPERA: after another call of the same step took the user's message, a wait for a run has a deadline", async (t) => {
	const dir = folder(t);
	const messages: string[] = [];
	const port = {
		list: () => [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }],
		send: ({ text }: { text: string }) => {
			messages.push(text);
			let finish: () => void = () => {};
			const done = new Promise<never>((resolve) => {
				finish = () => resolve({ ok: true, text: "fin", slot: "explore-1", harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-W-1" } as never);
			});
			return { cancel: () => finish(), done, glance: () => null };
		},
	};
	const { PodaTurnOutbox, PodaUserInbox } = await import("../src/poda/terminal/user-inbox.js");
	const outbox = new PodaTurnOutbox(dir);
	const inbox = new PodaUserInbox(outbox.address);
	outbox.add("mensaje del usuario", false);
	const options: DelegateToolOptions = {
		port: port as never,
		workingDir: dir,
		clean: false,
		parent: "poda-terminal:espera:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 1_000, stopMs: 50, canaryPollMs: 10 },
		inbox,
	};
	try {
		// One call of the step takes the user's message: the step now has news.
		const first = await callDelegateTool({ action: "list" }, options);
		assert.match(first.content[0]!.text, /mensaje del usuario/);
		// A second call of the same step starts an agent that never finishes: it must not wait forever.
		const started = Date.now();
		const second = await Promise.race([
			callDelegateTool({ need: "trabajo que no termina", agent: "explore-1" }, options),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_500)),
		]);
		assert.ok(second, "the call did not hang");
		assert.ok(Date.now() - started < 1_500);
		assert.match(second!.content[0]!.text, /Still working|Not waited for now/);
	} finally {
		await stopAllRuns(options);
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});
