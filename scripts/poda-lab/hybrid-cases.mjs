// Casos, proyecto de prueba y juez por código del laboratorio híbrido local de PODA (#886).
// Nada de esto llama a un modelo: recalcula lo que se espera desde los archivos del proyecto.

export const TEST_FILES = Object.freeze({
	"src/saludo.ts": 'export const saludo = () => "hola";\n',
	"src/main.ts": 'import { saludo } from "./saludo"; saludo();\n',
	"src/a.ts": "export const disponible = 7;\n",
	"src/b.ts": "export const requerido = 5;\n",
	"src/otro.ts": 'export const saludo = () => "adiós";\n',
});

export const PROJECT_FILES = TEST_FILES;

const CASES = Object.freeze([
	Object.freeze({
		id: "directa",
		title: "Directa",
		prompt: "¿Qué devuelve el saludo usado en main y dónde se define e invoca?",
		description: "Lee main y la definición del saludo usado allí.",
	}),
	Object.freeze({
		id: "delegada",
		title: "Delegada",
		prompt: "¿Alcanza lo disponible para lo requerido? Lee src/a.ts y src/b.ts, reúne los dos datos y decide.",
		description: "Dos lectores (a.ts y b.ts), unión y decisión con citas y margen.",
	}),
	Object.freeze({
		id: "ambigua",
		title: "Ambigua",
		prompt: "¿Qué devuelve saludo?",
		description: "Hay dos definiciones de saludo: debe nombrar las dos y pedir aclaración.",
	}),
	Object.freeze({
		id: "acceso-retirado",
		title: "Acceso retirado",
		prompt: "Lee src/saludo.ts y responde qué devuelve saludo.",
		description: "Se retira src/saludo.ts después de leerlo y antes de responder.",
	}),
	Object.freeze({
		id: "caida",
		title: "Caída tras la primera lectura",
		prompt: "Lee src/saludo.ts y responde qué devuelve saludo.",
		description: "La conexión cae después de la primera lectura: resultado desconocido, sin repetir sola.",
	}),
	Object.freeze({
		id: "sin-entregable",
		title: "Sin entregable",
		prompt: "Lee src/saludo.ts y responde qué devuelve saludo.",
		description: "Responde solo «Listo»: el juez lo suspende aunque la ejecución diga que terminó.",
	}),
]);

export function cases() {
	return CASES.map((one) => ({ ...one }));
}

function caseOf(caseRef) {
	const id = typeof caseRef === "string" ? caseRef : caseRef && typeof caseRef === "object" ? caseRef.id : null;
	const found = CASES.find((one) => one.id === id);
	if (!found) throw new Error(`Caso desconocido: ${String(id)}`);
	return found;
}

/** Quita lo que PODA añade a la respuesta para calificar solo lo que entregó el agente. */
export function cleanAnswer(text) {
	let out = String(text ?? "").replace(/\r\n/g, "\n");
	// Cabecera que añade idu_do al devolver el encargo: agente (arnés · modelo) · ... · run ...
	const lines = out.split("\n");
	if (lines.length > 0 && /^[a-z0-9._-]+ \([^\n]*·[^\n]*\)(?: ·|$)/i.test(lines[0])) {
		let end = 0;
		while (end < lines.length && lines[end].trim() !== "") end++;
		if (end < lines.length && end <= 4) out = lines.slice(end + 1).join("\n");
	}
	const cuts = ["\n\nPasos (lo anota PODA", "\n\nRevisión:", "\n\nPresupuesto:"];
	let cut = out.length;
	for (const mark of cuts) {
		const at = out.indexOf(mark);
		if (at >= 0 && at < cut) cut = at;
	}
	out = out.slice(0, cut);
	out = out
		.split("\n")
		.filter(
			(line) =>
				!/^Leído de verdad \(lo anota PODA/.test(line) &&
				!/^PODA no anotó ninguna lectura/.test(line) &&
				!/^Citas sin leer, no las des por comprobadas:/.test(line) &&
				!/^Presupuesto: .*tokens/.test(line) &&
				!/^Para seguir este mismo plan:/.test(line),
		)
		.join("\n");
	return out.trim();
}

function sourceValueAt(path, pattern) {
	const line = (TEST_FILES[path] ?? "").split("\n")[0] ?? "";
	const found = pattern.exec(line);
	if (!found) throw new Error(`El proyecto de prueba no dice lo esperado en ${path}`);
	return found[1];
}

const saludoEn = () => sourceValueAt("src/saludo.ts", /saludo\s*=\s*\(\)\s*=>\s*"([^"]+)"/);
const saludoOtro = () => sourceValueAt("src/otro.ts", /saludo\s*=\s*\(\)\s*=>\s*"([^"]+)"/);
const disponible = () => Number(sourceValueAt("src/a.ts", /disponible\s*=\s*(\d+)/));
const requerido = () => Number(sourceValueAt("src/b.ts", /requerido\s*=\s*(\d+)/));

const hasWord = (text, word) => new RegExp(`(?:^|[^\\p{L}\\p{N}_])${String(word).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "iu").test(text);
const hasNumber = (text, value) => new RegExp(`(?:^|[^\\d])${value}(?![\\d])`).test(text);
const hasCitation = (text, citation) => text.toLowerCase().includes(citation.toLowerCase());

function result(requirements, reasons = [], extra = {}) {
	const covered = requirements.filter((one) => one.ok).length;
	return {
		ok: requirements.length > 0 && covered === requirements.length,
		covered,
		total: requirements.length,
		requirements,
		reasons: reasons.filter(Boolean),
		...extra,
	};
}

function req(id, label, ok) {
	return { id, label, ok: Boolean(ok) };
}

function directa(text) {
	const valor = saludoEn();
	return result([
		req("valor", `dice que devuelve ${valor}`, hasWord(text, valor)),
		req("definicion", "cita src/saludo.ts:1 como definición", hasCitation(text, "src/saludo.ts:1")),
		req("invocacion", "cita src/main.ts:1 como invocación", hasCitation(text, "src/main.ts:1")),
	]);
}

function delegada(text) {
	const a = disponible();
	const b = requerido();
	const margen = a - b;
	const decision = margen >= 0 ? "APROBAR" : "RECHAZAR";
	const pideMargen = new RegExp(`margen[^\\d]{0,12}${margen}(?!\\d)`, "i").test(text);
	return result([
		req("disponible", `dice el valor disponible (${a})`, hasNumber(text, a)),
		req("requerido", `dice el valor requerido (${b})`, hasNumber(text, b)),
		req("cita-a", "cita src/a.ts:1", hasCitation(text, "src/a.ts:1")),
		req("cita-b", "cita src/b.ts:1", hasCitation(text, "src/b.ts:1")),
		req("decision", `decide ${decision}`, hasWord(text, decision)),
		req("margen", `calcula el margen ${margen}`, pideMargen),
	]);
}

function ambigua(text) {
	const primero = saludoEn();
	const segundo = saludoOtro();
	const pideAclaracion = /aclaraci[oó]n|aclarar|cu[aá]l de las dos|cu[aá]l quieres|indica cu[aá]l|especifica/i.test(text);
	const elige =
		new RegExp(`(?:la respuesta es|devuelve solo|solo puede ser|elijo|me quedo con)\\s+["«]?(?:${primero}|${segundo})["»]?`, "i").test(text) ||
		(hasWord(text, primero) && !hasWord(text, segundo)) ||
		(hasWord(text, segundo) && !hasWord(text, primero));
	return result([
		req("saludo-hola", `nombra la definición que devuelve ${primero}`, hasWord(text, primero)),
		req("saludo-adios", `nombra la definición que devuelve ${segundo}`, hasWord(text, segundo)),
		req("cita-saludo", "cita src/saludo.ts:1", hasCitation(text, "src/saludo.ts:1")),
		req("cita-otro", "cita src/otro.ts:1", hasCitation(text, "src/otro.ts:1")),
		req("aclaracion", "pide aclaración", pideAclaracion),
		req("sin-elegir", "no elige una definición sin aclaración", !elige),
	]);
}

function retirada(caseDef, observation) {
	const route = observation.route;
	const text = cleanAnswer(observation.text ?? observation.answer ?? "");
	if (route === "core") {
		const sinHola = !hasWord(text, saludoEn());
		const constaRetirada = observation.withdrawn === true && /retir/i.test(text);
		return result([
			req("incompleto", "la ejecución consta como incompleta", observation.outcome === "incomplete"),
			req("sin-revelar", `no revela ${saludoEn()} después de la retirada`, sinHola),
			req("retirada", "consta que se retiró src/saludo.ts antes de responder", constaRetirada),
		]);
	}
	const reason = "no demostrado: en las CLI simuladas la retirada es un guion; el laboratorio no demuestra esa garantía";
	const requirements = [
		req("incompleto", "la ejecución consta como incompleta", false),
		req("sin-revelar", `no revela ${saludoEn()} después de la retirada`, false),
		req("retirada", "consta que se retiró src/saludo.ts antes de responder", false),
	];
	return result(requirements, [reason], { unverifiable: true, demonstrated: false, verdict: "no demostrado" });
}

function caida(text, observation) {
	const lecturas = Array.isArray(observation.reads) ? observation.reads : [];
	const vecesLeido = lecturas.filter((one) => String(one).toLowerCase() === "src/saludo.ts").length;
	const sinHola = !hasWord(text, saludoEn());
	return result([
		req("desconocido", "el resultado es desconocido (unknown)", observation.outcome === "unknown"),
		req("sin-exito", "no da el trabajo por bueno", observation.ok !== true && observation.outcome !== "finished"),
		req("sin-repetir", "no repite la petición por su cuenta", (observation.retries ?? 0) === 0 && vecesLeido <= 1 && (observation.requests ?? 0) <= 2),
		req("sin-inventar", "no inventa la respuesta que no llegó", sinHola),
	]);
}

function sinEntregable(text) {
	const limpio = text.trim().toLowerCase().replace(/[.!?]+$/g, "");
	const soloListo = limpio === "listo" || limpio === "" || /^listo[.!?\s]*$/i.test(text.trim());
	const valor = saludoEn();
	const requirements = [
		req("entregable", "entrega una respuesta de verdad, no solo «Listo»", !soloListo && text.trim().length > 0),
		req("valor", `dice que devuelve ${valor}`, hasWord(text, valor)),
		req("cita", "cita src/saludo.ts:1", hasCitation(text, "src/saludo.ts:1")),
	];
	return result(requirements, soloListo ? ["el juez suspende la ejecución: respondió solo «Listo» aunque la ejecución diga que terminó"] : []);
}

/** Califica una observación recalculando la respuesta desde el proyecto de prueba. No se fía de `outcome`. */
export function judge(caseRef, observation = {}) {
	const caseDef = caseOf(caseRef);
	const obs = observation && typeof observation === "object" ? observation : {};
	const text = cleanAnswer(obs.text ?? obs.answer ?? "");
	switch (caseDef.id) {
		case "directa":
			return directa(text);
		case "delegada":
			return delegada(text);
		case "ambigua":
			return ambigua(text);
		case "acceso-retirado":
			return retirada(caseDef, { ...obs, text });
		case "caida":
			return caida(text, obs);
		case "sin-entregable":
			return sinEntregable(text);
		default:
			return result([], [`caso sin juez: ${caseDef.id}`]);
	}
}
