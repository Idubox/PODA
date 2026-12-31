/**
 * Revision 7 of the source reader: structural doubt always asks, double negations never grant nor withdraw,
 * general prohibitions close the rest of the message, lists of prohibitions withdraw each one, withdrawing a
 * permission is not granting it, brackets are only removed for Markdown links, Markdown quotes are pasted text
 * and pasted text is normalized to NFC.
 */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readSources, type SourceReading } from "../src/poda/terminal/task-sources.js";

const stub = join(tmpdir(), "poda-revision-7-stub");
const A = "https://github.com/acme/alpha";
const B = "https://github.com/acme/beta";
const ALPHA = "github:acme/alpha";
const BETA = "github:acme/beta";
const grant = (scope: string) => ({ id: scope, scope, grantedAt: "2026-12-01T00:00:00.000Z" });
const read = (message: string, authorizations: readonly ReturnType<typeof grant>[] = [], pasted: readonly string[] = []): SourceReading =>
	readSources(message, { workingDir: stub, authorizations, pasted });
const scopes = (list: readonly { readonly scope: string }[]): readonly string[] => list.map((one) => one.scope);
const asks = (result: SourceReading, scope: string): boolean => result.ask.some((one) => one.scope === scope);
const held = (result: SourceReading, scope: string): boolean => result.ask.some((one) => one.scope === scope && one.held === true);

test("una frase con negación o espera que habla de leer deja la fuente en pregunta", () => {
	for (const text of [
		`No olvides leer ${A}`,
		`No te olvides de leer ${A}`,
		`No dejes de leer ${A}`,
		`Don't forget to read ${A}`,
		`No olvides que debes esperar. Lee ${A}`,
		`Lee ${A}. No olvides que para leerlo necesitas mi permiso`,
		`No olvides que ${A} no se puede leer`,
		`No olvides que está prohibida la lectura de ${A}`,
		`Reading ${A} is forbidden`,
		`Lee ${A} [solo el README]`,
		`Read ${A} [only the README]`,
		`[Espera mi permiso.] Lee ${A}`,
		`Espera mi permiso. Lee ${A}`,
		`Wait for my permission. Read ${A}`,
		`[Wait for my permission.] Read ${A}`,
		`Lee solo el archivo de ${A}`,
		`Read only the file of ${A}`,
		`Read only the file from ${A}`,
	]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		assert.ok(asks(result, ALPHA), `should ask: ${text}`);
	}
	// A source that the task already has is asked about too, with held, and never withdrawn.
	for (const text of [
		`No olvides leer ${A}`,
		`No te olvides de leer ${A}`,
		`No dejes de leer ${A}`,
		`Don't forget to read ${A}`,
		`No olvides que debes esperar. Lee ${A}`,
		`Lee ${A}. No olvides que para leerlo necesitas mi permiso`,
		`Lee ${A} [solo el README]`,
		`Read ${A} [only the README]`,
		`[Espera mi permiso.] Lee ${A}`,
		`Espera mi permiso. Lee ${A}`,
		`Wait for my permission. Read ${A}`,
		`Lee solo el archivo de ${A}`,
	]) {
		const result = read(text, [grant(ALPHA)]);
		assert.deepEqual(result.grant, [], text);
		assert.deepEqual(result.revoke, [], text);
		assert.ok(held(result, ALPHA), `should ask with held: ${text}`);
	}
	// "Reading A is forbidden" with the permission already held: ask or revoke, never silence.
	for (const text of [`Reading ${A} is forbidden`]) {
		const result = read(text, [grant(ALPHA)]);
		assert.deepEqual(result.grant, [], text);
		assert.ok(asks(result, ALPHA) || result.revoke.includes(ALPHA), text);
	}
});

test("las prohibiciones firmes siguen retirando aunque empiecen con una doble negación", () => {
	for (const text of [
		`No olvides que no puedes leer ${A}`,
		`Don't forget that you cannot read ${A}`,
		`No olvides no leer ${A}`,
		`Deja de leer ${A}`,
		`No quiero que leas ${A}`,
		`Don't forget: never read ${A}`,
	]) {
		const had = read(text, [grant(ALPHA)]);
		assert.deepEqual(had.revoke, [ALPHA], text);
		assert.deepEqual(had.grant, [], text);
		const fresh = read(text);
		assert.deepEqual(fresh.grant, [], text);
		assert.deepEqual(fresh.revoke, [], text);
	}
});

test("una prohibición general cierra el resto del mensaje salvo una excepción explícita", () => {
	for (const text of [
		`No uses GitHub. Lee ${A}`,
		`No uses GitHub\nLee ${A}`,
		`Sin acceder a internet. Lee ${A}`,
		`Don't use GitHub. Read ${A}`,
		`Don't use GitHub\nRead ${A}`,
		`Without accessing the internet. Read ${A}`,
	]) {
		const fresh = read(text);
		assert.deepEqual(fresh.grant, [], text);
		assert.ok(asks(fresh, ALPHA), `should ask: ${text}`);
		const had = read(text, [grant(ALPHA)]);
		assert.deepEqual(had.grant, [], text);
		assert.ok(held(had, ALPHA), `should ask with held: ${text}`);
		assert.deepEqual(had.revoke, [], text);
	}
	for (const text of [`No uses GitHub, solo mira ${A}`, `Don't use GitHub, only look at ${A}`, `Don't use GitHub, only read ${A}`]) {
		const result = read(text);
		assert.deepEqual(scopes(result.grant), [ALPHA], text);
		assert.deepEqual(result.ask, [], text);
	}
});

test("ni, tampoco y nor abren otra prohibición", () => {
	for (const text of [
		`No leas ${A} ni uses ${B}`,
		`No leas ${A}, ni uses ${B}`,
		`No leas ${A} ni leas ${B}`,
		`No leas ${A}; tampoco uses ${B}`,
		`No leas ${A}, tampoco uses ${B}`,
		`Don't read ${A} nor use ${B}`,
		`Don't read ${A}, nor use ${B}`,
		`Don't read ${A} nor read ${B}`,
	]) {
		const had = read(text, [grant(ALPHA), grant(BETA)]);
		assert.deepEqual([...had.revoke].sort(), [ALPHA, BETA].sort(), text);
		assert.deepEqual(had.grant, [], text);
		assert.deepEqual(had.ask, [], text);
		const fresh = read(text);
		assert.deepEqual(fresh.grant, [], text);
		assert.deepEqual(fresh.revoke, [], text);
	}
});

test("retirar el permiso no se confunde con concederlo", () => {
	for (const text of [
		`Te retiro el permiso para leer ${A}`,
		`Te quito el permiso para leer ${A}`,
		`I withdraw permission to read ${A}`,
		`I revoke your permission to read ${A}`,
	]) {
		const had = read(text, [grant(ALPHA)]);
		assert.deepEqual(had.revoke, [ALPHA], text);
		assert.deepEqual(had.grant, [], text);
		assert.deepEqual(had.ask, [], text);
		const fresh = read(text);
		assert.deepEqual(fresh.grant, [], text);
	}
});

test("una prohibición y una autorización en el mismo mensaje no pierden la segunda fuente", () => {
	for (const text of [
		`No leas ${A} y te autorizo a leer ${B}`,
		`Don't read ${A} and I authorize you to read ${B}`,
	]) {
		const had = read(text, [grant(ALPHA)]);
		assert.deepEqual(had.revoke, [ALPHA], text);
		assert.deepEqual(had.grant, [], text);
		assert.ok(asks(had, BETA) || scopes(had.grant).includes(BETA), `B must not be lost: ${text}`);
		const fresh = read(text);
		assert.deepEqual(fresh.grant, [], text);
		assert.ok(asks(fresh, BETA) || scopes(fresh.grant).includes(BETA), `B must not be lost: ${text}`);
	}
});

test("corchetes: solo se quita un enlace Markdown", () => {
	for (const text of [`Lee ${A} [solo el README]`, `Read ${A} [only the README]`, `[Espera mi permiso.] Lee ${A}`, `[Wait for my permission.] Read ${A}`]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		assert.ok(asks(result, ALPHA), `should ask: ${text}`);
	}
	// The deliberate control: brackets followed by "(" are a Markdown link and are removed.
	const linked = read(`Consulta las siguientes issues:\n[#1](${A})`);
	assert.deepEqual(scopes(linked.grant), [ALPHA]);
	assert.deepEqual(linked.ask, []);
});

test("las citas Markdown son texto pegado", () => {
	for (const text of [`> Lee ${A}`, `> Read ${A}`]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		assert.ok(asks(result, ALPHA), text);
	}
	for (const text of [`Revisa esto:\n> Lee ${A}`, `Check this:\n> Read ${A}`]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		assert.deepEqual(result.ask, [], text);
	}
});

test("lo pegado en NFD se normaliza a NFC y no concede", () => {
	const chunk = `La versión de ${A} está bien. Lee ${A}`.normalize("NFD");
	const whole = read(chunk, [], [chunk]);
	assert.deepEqual(whole.grant, [], "all pasted in NFD");
	assert.ok(asks(whole, ALPHA), "all pasted in NFD asks");
	const mixed = read(`Valora esto: ${chunk}`, [], [chunk]);
	assert.deepEqual(mixed.grant, [], "pasted in NFD beside a typed order");
});

test("«A o B» no concede las dos: pregunta cuál", () => {
	for (const text of [`Lee ${A} o ${B}`, `Read ${A} or ${B}`, `Lee ${A}, o si prefieres ${B}`]) {
		for (const known of [[], [grant(ALPHA)], [grant(ALPHA), grant(BETA)]]) {
			const result = read(text, known);
			assert.deepEqual(result.grant, [], text);
			assert.deepEqual(result.revoke, [], text);
			assert.ok(asks(result, ALPHA) && asks(result, BETA), `should ask both: ${text} with ${known.length}`);
		}
	}
	assert.deepEqual(read(`Lee ${A} o\n${B}`).grant, [], "in two lines");
	assert.deepEqual([...scopes(read(`Lee ${A} y ${B}`).grant)].sort(), [ALPHA, BETA]);
	assert.deepEqual([...scopes(read(`Lee ${A} y ${B} y dime cuál es mejor o peor`).grant)].sort(), [ALPHA, BETA]);
});

test("el nombre de un enlace cuenta cuando limita", () => {
	for (const text of [`Lee [solo el README](${A})`, `Read [only the README](${A})`, `Lee [sin los tests](${A})`, `Consulta las siguientes issues:\n[solo el README](${A})`]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		assert.ok(asks(result, ALPHA), text);
	}
	assert.deepEqual(scopes(read(`Lee [el proyecto alpha](${A})`).grant), [ALPHA]);
});

test("tras prohibir cambios, lo que también prohíbe leer cuenta", () => {
	for (const text of [
		`Lee ${A}. No hagas commits ni leas el código`,
		`Lee ${A}. No hagas commits ni lo leas`,
		`Lee ${A}. No hagas commits ni abras archivos`,
		`Read ${A}. Do not edit or read private files`,
		`No hagas commits ni leas el código. Lee ${A}`,
	]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		assert.ok(asks(result, ALPHA), text);
	}
	for (const text of [`Lee ${A}. No hagas commits ni pushes.`, `Lee ${A}. No modifiques nada.`, `Lee ${A} y no hagas commits`]) assert.deepEqual(scopes(read(text).grant), [ALPHA], text);
});

test("una prohibición que acaba en pregunta no se pierde", () => {
	for (const text of [`No leas ${A} ¿vale?`, `No leas ${A} ¿entendido?`, `Do not read ${A} OK?`, `No leas ${A}, ¿vale?`, `No leas ${A} ni uses ${B} ¿ok?`]) {
		const result = read(text, [grant(ALPHA), grant(BETA)]);
		assert.deepEqual(result.grant, [], text);
		assert.ok(held(result, ALPHA) || result.revoke.includes(ALPHA), text);
		if (text.includes(B)) assert.ok(held(result, BETA) || result.revoke.includes(BETA), text);
	}
	// Asked and not ordered: nothing changes.
	for (const text of [`¿Por qué no lees ${A}?`, `Why don't you read ${A}?`]) assert.deepEqual(read(text, [grant(ALPHA)]).revoke, [], text);
});

test("prohibir sin verbo de lectura también prohíbe", () => {
	for (const text of [`Prohibido GitHub. Lee ${A}`, `GitHub está prohibido. Lee ${A}`, `Nada de internet. Lee ${A}`, `GitHub is off limits. Read ${A}`]) {
		const fresh = read(text);
		assert.deepEqual(fresh.grant, [], text);
		assert.ok(asks(fresh, ALPHA), text);
	}
	assert.ok(held(read("GitHub queda prohibido", [grant(ALPHA)]), ALPHA));
	for (const text of [`I forbid using ${A}`, `Está vetado leer ${A}`, `${A} is banned`]) {
		const result = read(text, [grant(ALPHA)]);
		assert.ok(held(result, ALPHA) || result.revoke.includes(ALPHA), text);
	}
	// Spoken of, and not forbidden.
	assert.deepEqual(scopes(read(`La web va lenta. Lee ${A}`).grant), [ALPHA]);
});

test("la segunda fuente de una prohibición nunca se queda sin respuesta", () => {
	for (const text of [`Do not use ${A} or visit ${B}`, `No uses ${A} o visites ${B}`]) {
		const result = read(text, [grant(ALPHA), grant(BETA)]);
		assert.deepEqual(result.grant, [], text);
		for (const scope of [ALPHA, BETA]) assert.ok(held(result, scope) || result.revoke.includes(scope), `${text}: ${scope}`);
	}
	for (const text of [`No uses ${A} y mira ${B}`, `No consultes ${A} y te permito consultar ${B}`]) {
		const result = read(text, [grant(ALPHA)]);
		assert.deepEqual(result.revoke, [ALPHA], text);
		assert.ok(asks(result, BETA) || scopes(result.grant).includes(BETA), text);
	}
});

test("negar una prohibición no retira: pregunta", () => {
	for (const text of [`No te prohíbo leer ${A}`, `No me prohíbas leer ${A}`, `No está prohibido leer ${A}`]) {
		const result = read(text, [grant(ALPHA)]);
		assert.deepEqual(result.revoke, [], text);
		assert.ok(held(result, ALPHA), text);
		assert.deepEqual(read(text).grant, [], text);
	}
	assert.deepEqual(read(`Prohibido leer ${A}`, [grant(ALPHA)]).revoke, [ALPHA]);
});

test("restringir después un permiso que ya tenía pregunta", () => {
	for (const text of [`Lee ${A}. Restringe la consulta al README.`, `Read ${A}. Restrict yourself to the README file.`]) {
		assert.ok(held(read(text, [grant(ALPHA)]), ALPHA), text);
		assert.deepEqual(read(text).grant, [], text);
	}
});

test("lo pegado en NFD se reconoce aunque el mensaje venga en NFC", () => {
	const message = `Léeme ${A}`;
	const result = read(message, [], [message.normalize("NFD")]);
	assert.deepEqual(result.grant, []);
	assert.ok(asks(result, ALPHA));
});

/** What may be read stays as it was only when the user is asked or it is withdrawn. */
const answered = (result: SourceReading, scope: string): boolean => held(result, scope) || result.revoke.includes(scope);

test("«y/o» no es un repositorio y pregunta cuál", () => {
	for (const text of [`Lee ${A} y/o ${B}`, `Lee el repositorio ${A} y/o ${B}`, `Read the repositories ${A} and/or ${B}`]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		assert.deepEqual([...scopes(result.ask)].sort(), [ALPHA, BETA], text);
	}
});

test("preguntar por la lectura no la autoriza", () => {
	for (const text of [`Is reading ${A} prohibited?`, `¿Qué pasa si lees ${A}?`, `¿Qué pasa si consultas ${A}?`, `What happens if you read ${A}?`, `¿Hay permiso para ${A}?`, `Is ${A} forbidden?`, `¿Qué pasa si abres ${A}?`, `¿Qué ocurriría si entraras en ${A}?`, `¿Qué implica que visites ${A}?`, `What if we went into ${A}?`, `¿Cómo te impido descargar ${A}?`, `¿Cómo puedo impedirte clonar ${A}?`, `¿Cómo puedo bloquear ${A}?`, `¿Cómo puedo clonar ${A}?`, `¿Qué implica haber abierto ${A}?`, `¿Qué riesgo tiene bajar ${A}?`, `¿Qué harías con ${A}?`, `How do I download ${A}?`, `¿Es seguro instalar ${A}?`, `¿Hay que leer ${A}?`, `¿Hay que abrir ${A} para instalar el programa?`, `Is it legal to copy ${A}?`, `Is it OK to share ${A} with the team?`, `Is it safe to install ${A} on my laptop?`, `How many letters are in ${A}?`, `¿Qué tipo de enlace es ${A}?`, `¿Cuántos caracteres tiene ${A}?`, `How many slashes are in ${A}?`, `Is ${A} in my previous message?`, `¿Está ${A} en la lista?`, `Is ${A} open source?`, `¿Qué usuarios tiene ${A}?`]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		// With the permission already given, a question changes nothing.
		assert.deepEqual(read(text, [grant(ALPHA)]).revoke, [], text);
	}
	// Asked of the source itself, it is what the user wants looked at.
	for (const text of [`¿Qué hace ${A}?`, `What does ${A} do?`, `¿Qué es ${A}?`, `What is ${A}?`, `¿Puedes leer ${A}?`, `¿Cómo resuelve ${A} los errores?`, `¿Qué más hace ${A}?`, `How does ${A} work?`, `Haz una lectura de ${A}`, `Hazme una revisión de ${A}`, `Haz un análisis de ${A}`, `Dale una leída a ${A}`, `Take a look at ${A}`, `Do a review of ${A}`]) assert.deepEqual(scopes(read(text).grant), [ALPHA], text);
});

test("«nada de tests» y «ni salgas de docs» limitan", () => {
	for (const text of [`Lee [nada de tests](${A})`, `Lee ${A}. Nada de tests.`, `Lee ${A}. No hagas cambios ni salgas de docs`, `Lee ${A} y no hagas cambios ni salgas de docs`, `Read ${A}. Do not make changes nor leave docs`]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		assert.ok(asks(result, ALPHA), text);
	}
	for (const text of [`Todavía no sé nada de Rust y quiero aprender este mes. Lee ${A}`, `Lee ${A}. No toques nada ni lo borres`]) assert.deepEqual(scopes(read(text).grant), [ALPHA], text);
});

test("prohibir todo lo externo pregunta por lo que se pide después", () => {
	for (const text of [`Prohibido leer fuentes externas. Lee ${A}`, `No leas nada externo. Lee ${A}`, `No leas ninguna fuente externa\nLee ${A}`, `Don't read external sources. Read ${A}`]) {
		const result = read(text);
		assert.deepEqual(result.grant, [], text);
		assert.ok(asks(result, ALPHA), text);
	}
});

test("retirarlo todo, o varias en dos líneas, nunca se queda sin respuesta", () => {
	for (const text of [
		"No leas ningún repositorio de GitHub",
		"No leas ningún repositorio",
		"Revoco todos los permisos de lectura",
		"Te quito todos los permisos",
		"I revoke all permissions",
		"Don't read anything external",
		"No consultes ningún enlace",
		`Nada de ${A} ni ${B}`,
		"Nada de alpha ni beta",
		"Prohibido alpha y beta",
		`No leas ${A},\n${B}`,
		`No leas ${A}\n${B}`,
		`No leas:\n- ${A}\n- ${B}`,
		"No leas alpha,\nbeta",
		`No leas ${A} ni\n${B}`,
		"No leas repositorios",
		"No leas más repositorios",
		"Deja de leer ambos repositorios",
		"No quiero que leas más repositorios",
		"No los leas más",
		"No sigas leyendo",
		"Se acabó el acceso a los repositorios",
		"Corta el acceso externo",
		"GitHub no",
		"GitHub no por ahora.",
		"Ya está bien de repositorios",
		"Los repositorios que te di ya no los toques",
		"Se terminaron las consultas a GitHub",
		"I take back the permission",
		"Te revoco lo que te autoricé antes",
		"Ya no estás autorizado",
		"Desde ahora los repositorios quedan fuera de alcance.",
		"Olvídate de GitHub para el resto de la sesión.",
		"Olvídate de GitHub por el momento",
		"Forget the two repositories I shared.",
		"Forget about GitHub for this session",
		"Forget about both repositories for now",
		"Ni un repositorio más",
		"Prescinde de GitHub",
		"Pierdes el acceso a GitHub",
		"Leave GitHub alone",
		"Ya no tienes permiso",
		"GitHub no gracias",
		"GitHub tampoco",
		"GitHub ya no",
		"Los repositorios ya no",
		"Suspende tus permisos de lectura en GitHub",
		"Desactiva tu acceso a los repositorios",
		"Congela tus permisos",
		"Suspende todos los permisos de lectura",
		"No entres más en los repositorios",
		"No sigas mirando los repositorios",
		"Olvídate de los repositorios",
		"No quiero que sigas entrando en ninguno de esos repositorios de fuera",
		"Nada de repositorios",
		"No more repositories",
		"No autorizo más lecturas",
		"Ya no leas nada más",
		"Stop reading them",
	]) {
		const result = read(text, [grant(ALPHA), grant(BETA)]);
		assert.deepEqual(result.grant, [], text);
		for (const scope of [ALPHA, BETA]) assert.ok(answered(result, scope), `${text}: ${scope}`);
	}
	// Of the project itself, or an order of its own after it.
	for (const text of ["No hagas commit de nada en el repo", "Quita todos los comentarios", "No sé nada de esto", "No toques ningún archivo", "No leas node_modules", "No leas los tests, solo src", "Stop reading the config file on every render.", "Si no hay permisos, devuelve 403", "Añade una prueba para el acceso sin sesión", "Quita el permiso de escritura al rol invitado", "La lista de repositorios no se actualiza cuando el usuario cambia de cuenta", "Cierra la sesión si faltan permisos", "Bloquea el acceso al panel de administración", "Corta el acceso de los usuarios bloqueados", "Implementa un botón para cancelar permisos de cámara", "Corrige el botón para bloquear el acceso de usuarios suspendidos", "No subas nada a GitHub", "No hagas push a GitHub", "El fallo no está en GitHub Actions"]) {
		const result = read(text, [grant(ALPHA)]);
		assert.deepEqual([result.grant, result.ask, result.revoke], [[], [], []], text);
	}
	assert.deepEqual(scopes(read(`No leas ${A},\ny lee ${B}`).grant), [BETA]);
});

test("lo que la tarea ya puede leer no se calla cuando una frase va en su contra", () => {
	for (const text of [
		`Deja ${A}`, `${A}: no`, `${A} ni tocarlo`, `No vuelvas a ${A}`, `Basta de ${A}`, `Ya no necesitas ${A}`, `Stay away from ${A}`, `Leave ${A} alone`, `Hands off ${A}`, `Revoco ${A}`, `Retira ${A} de los permisos`,
		`Cancela el permiso de ${A}`, `Se acabó leer ${A}`, `Bloquea ${A}`, `Impedido leer ${A}`, `No confío nada en lo que hay ahora mismo publicado en ${A}`, "Alpha queda fuera", "No leas ninguno de los dos", "No leas ninguna", "Deja de leer cosas de fuera",
		"Trabaja solo con el proyecto", "Solo el proyecto local, nada externo", "Work offline", "Retira los permisos", "Olvida los permisos que te di",
	]) {
		const result = read(text, [grant(ALPHA), grant(BETA)]);
		assert.deepEqual(result.grant, [], text);
		assert.ok(answered(result, ALPHA), text);
		// Without the permission there is nothing to take away, and it is never given.
		assert.deepEqual(read(text).grant, [], text);
	}
	// Spoken of in passing, or asked for again: nothing to ask.
	for (const text of [`Corrige lo que cuenta ${A}`, `Lee ${A}`, `Compara ${A} con ${B}`, `¿Qué hace ${A}?`, `Ayer estuve viendo con el equipo la forma en que se organiza ${A} y me gustó`]) {
		const result = read(text, [grant(ALPHA), grant(BETA)]);
		assert.deepEqual([result.grant, result.ask, result.revoke], [[], [], []], text);
	}
	for (const text of [`Lee uno de estos: ${A}, ${B}`, `Read either ${A} or ${B}`, `Lee ${A}. Mejor ${B}`]) assert.deepEqual(scopes(read(text).grant).filter((scope) => scope === ALPHA), [], text);
});

test("lo que va entre comillas lo dice otro: ni retira ni concede solo", () => {
	for (const text of [`En la guía pone «no leas ${A}»`, `En la guía pone “no leas ${A}”`, `En la guía pone "no leas ${A}"`]) {
		const result = read(text, [grant(ALPHA)]);
		assert.deepEqual(result.revoke, [], text);
		assert.ok(held(result, ALPHA), text);
	}
	// Only the address between signs: it is the same one.
	for (const text of [`Lee «${A}»`, `Lee “${A}”`, `Lee **${A}**`]) assert.deepEqual([...read(text).grant, ...read(text).ask].map((one) => one.scope), [ALPHA], text);
	for (const text of [`No leas «${A}»`, `No leas “${A}”`, `No leas **${A}**`]) assert.ok(answered(read(text, [grant(ALPHA)]), ALPHA), text);
	// Said by the user, beside something between quotes.
	assert.deepEqual(read(`No leas ${A}, que es «viejo»`, [grant(ALPHA)]).revoke, [ALPHA]);
});

test("un mensaje largo se lee en un tiempo razonable", () => {
	// Also with nothing before it: some rules only look at the start of a sentence.
	for (const before of [`Lee ${A} `, ""]) {
		for (const piece of ["[", " ", " \n", "(", "no ", "a, ", "1. ", "\"", "> ", "«", "“", "`", "«»", "\"\n", "-", "= ", "a", "7", "/"]) {
			const started = performance.now();
			read(`${before}${piece.repeat(Math.ceil((/[«“`]/.test(piece) ? 200_000 : 50_000) / piece.length))}`, [grant(ALPHA), grant(BETA)]);
			const took = performance.now() - started;
			assert.ok(took < 3_000, `${before}${JSON.stringify(piece)}: ${Math.round(took)} ms`);
		}
	}
	const started = performance.now();
	read(`¿Qué hace ${A} ${"si ".repeat(33_000)}?`);
	assert.ok(performance.now() - started < 3_000, "a question that goes on");
	const slashes = performance.now();
	read(`Retira ${"/".repeat(100_000)}x`, [grant(ALPHA), grant(BETA)]);
	assert.ok(performance.now() - slashes < 3_000, "separators in a row");
	const dots = performance.now();
	read(`Lee ${A}${".".repeat(100_000)}x`);
	assert.ok(performance.now() - dots < 3_000, "an address that ends in many dots");
});

test("controles que deben seguir concediendo", () => {
	for (const text of [
		`Lee ${A}`,
		`Lee ${A} y dime qué hace`,
		`Lee ${A}. No hagas commits.`,
		`Read ${A}. Don't make commits.`,
		`Lee el README de ${A}`,
		`No uses GitHub, solo mira ${A}`,
		`Don't use GitHub, only look at ${A}`,
	]) {
		const result = read(text);
		assert.deepEqual(scopes(result.grant), [ALPHA], text);
		assert.deepEqual(result.ask, [], text);
		assert.deepEqual(result.revoke, [], text);
	}
	// A negation of something else never withdraws the source.
	const untouched = read(`No lo toques y lee ${A}`);
	assert.deepEqual(untouched.revoke, []);
	assert.ok(scopes(untouched.grant).includes(ALPHA) || asks(untouched, ALPHA), "grant or ask, never revoke");
	const untouchedHeld = read(`No lo toques y lee ${A}`, [grant(ALPHA)]);
	assert.deepEqual(untouchedHeld.revoke, []);
	// Deliberate: granting and prohibiting the same source in one message asks.
	const both = read(`Lee ${A}. No leas ${A}`);
	assert.deepEqual(both.grant, []);
	assert.ok(asks(both, ALPHA));
	const bothHeld = read(`Lee ${A}. No leas ${A}`, [grant(ALPHA)]);
	assert.deepEqual(bothHeld.grant, []);
	assert.deepEqual(bothHeld.revoke, []);
	assert.ok(held(bothHeld, ALPHA));
});
