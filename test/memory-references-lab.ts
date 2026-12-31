/**
 * CONTINUIDAD-2028: messages of the user that only mean something next to an answer of the model ("vamos con la segunda").
 * Prototypes to compare ways of finding that answer. Nothing here is used by PODA: docs/poda/memory-engram-comparison.md.
 */
import type { DatabaseSync } from "node:sqlite";
import { saveObservation, searchMemoria } from "../src/poda/memory/memoria.js";
import { labelsIn, type ModelReply, type TaskLog } from "../src/poda/terminal/task-context.js";
import type { Facts } from "./continuity-2027-lab.js";

// ------------------------------------------------------------ the conversations

export interface Case {
	readonly name: string;
	/** What the user said and what was answered; null is a turn that failed. */
	readonly turns: readonly (readonly [string, string | null])[];
	/** Turns written straight to the log, before the last one of `turns`. */
	readonly filler?: { readonly count: number; readonly reply: number };
	/** What the user writes after the change of orchestrator. */
	readonly ask?: string;
	readonly needs: Facts;
	/** Turns whose answer is needed, by their place in `turns`. */
	readonly relevant: readonly number[];
	/**
	 * `structure`: with the answers that were in front, the message says what it asks. `reading`: they have to be there and
	 * somebody has to understand the message. `ask`: not even with them; the user has to say it.
	 */
	readonly kind: "structure" | "reading" | "ask";
	/** How the next orchestrator begins: another CLI, PODA opened again, or the same session after it compacted. */
	readonly after?: "restart" | "compaction";
}

const option = (title: string, what: string, recovery: string): string =>
	[
		`### ${title}`,
		`- **Tecnología utilizada:** ${what}.`,
		"- **Funcionamiento sin conexión:** se valida en el propio equipo durante 72 horas como máximo.",
		"- **Requisitos de hardware:** los que se indican en la tecnología, uno por cada equipo de la planta.",
		"- **Ventaja principal:** la que mejor encaja con el uso previsto en este caso concreto.",
		"- **Desventaja principal:** el costo de mantenerla cuando cambia el personal de la planta.",
		`- **Mecanismo de recuperación de acceso:** ${recovery}.`,
		"- **Ubicación de los datos:** base central propia y copia cifrada en el equipo local.",
	].join("\n");
const AUTH = [
	"Tres alternativas de acceso:",
	option("Huella dactilar", "lector con plantillas cifradas", "registro nuevo con un supervisor"),
	option("Tarjeta corporativa y PIN", "chip de proximidad cifrado más PIN", "emisión presencial de otra tarjeta"),
	option("Usuario y contraseña", "contraseña con resumen criptográfico", "clave temporal de cambio obligatorio"),
	"No he elegido ninguna.",
].join("\n\n");
const CARD: Facts = { elegida: /Tarjeta corporativa y PIN/, tecnología: /chip de proximidad cifrado/, recuperación: /emisión presencial de otra tarjeta/ };
const SECOND = "Perfecto, me convenciste. Vamos con la segunda que me propusiste. Conserva sus características, funcionamiento sin conexión, mecanismo de recuperación y requisitos de hardware.";
const LETTERS = "**Opción A: copia diaria**\n- Cada 24 horas, en un servidor propio.\n\n**Opción B: archivado continuo**\n- Copia base semanal y registro continuo, en un NAS dedicado.\n\n**Opción C: copia fuera de sede**\n- Incremental cada 6 horas, en otra sede.";
const POINTS = "1. Registrar cada movimiento con su responsable.\n2. Avisar por correo al encargado de turno.\n3. Cerrar el inventario cada viernes.";
const STAGES = `### Etapa 1: catálogo\nCargar los equipos con su ficha técnica. ${"Detalle del catálogo. ".repeat(40)}\n\n### Etapa 2: avisos\nProgramar los avisos de inspección. ${"Detalle de los avisos. ".repeat(40)}\n\n### Etapa 3: migración\nMover los datos de la hoja antigua y borrar el origen. ${"Detalle de la migración. ".repeat(40)}`;
const PLAN = `Propongo separar el almacén en zonas frías y secas, con un responsable por zona. ${"El recuento se reparte entre los turnos sin parar la planta. ".repeat(45)}El recuento final lo firma la jefatura de planta.`;
const RED = "Propuesta: tablero rojo con alarmas sonoras en cada línea, pensado para la nave principal.";
const BLUE = "Propuesta: tablero azul con avisos en el reloj del operario, pensado para la nave auxiliar.";
const COLD = "Propuesta: cámara frigorífica con sensores de humedad y doble puerta, revisada cada martes.";
const ACK = "Entendido.";
const START = "Diseñar el inventario de la planta";
/** Turns that ask and answer about nothing that matters here. */
export const neutral = (i: number, length: number): readonly [string, string] => [`Revisa el apartado ${i} del manual y dime si falta algo.`, `Apartado ${i} revisado. ${"Está conforme y no hay cambios que hacer. ".repeat(Math.ceil(length / 42))}`.slice(0, length)];
const neutrals = (count: number, length: number): (readonly [string, string])[] => Array.from({ length: count }, (_, i) => neutral(i + 1, length));

export const CASES: readonly Case[] = [
	{ name: "01 vamos con la opción B", turns: [[START, LETTERS], ["Vamos con la opción B, pero cada seis horas", ACK]], needs: { B: /archivado continuo[\s\S]*NAS dedicado/ }, relevant: [0], kind: "structure" },
	{ name: "02 vamos con la segunda (el incidente)", turns: [[START, AUTH], [SECOND, ACK]], needs: CARD, relevant: [0], kind: "structure" },
	{ name: "03 perfecto, hagamos eso", turns: [[START, PLAN], ["Perfecto, hagamos eso", ACK]], needs: { inicio: /zonas frías y secas/, final: /lo firma la jefatura/ }, relevant: [0], kind: "structure" },
	{ name: "04 la anterior me gustaba más", turns: [[START, RED], ["Dame otra idea", BLUE], ["La anterior me gustaba más", ACK]], needs: { anterior: /tablero rojo con alarmas/ }, relevant: [0, 1], kind: "reading" },
	{ name: "05 combina la primera con la última", turns: [[START, AUTH], ["Combina la primera con la última", ACK]], needs: { primera: /lector con plantillas cifradas/, última: /clave temporal de cambio/ }, relevant: [0], kind: "reading" },
	{ name: "06 todo excepto el segundo punto", turns: [[START, POINTS], ["Mantén todo excepto el segundo punto", ACK]], needs: { primero: /con su responsable/, segundo: /Avisar por correo/, tercero: /cada viernes/ }, relevant: [0], kind: "structure" },
	{ name: "07 lo mismo que hicimos ayer", turns: [[START, "Listo el inventario."], ["Haz lo mismo que hicimos ayer", ACK]], needs: { ayer: /AYER_FUE_ESTO/ }, relevant: [], kind: "ask" },
	{ name: "08 autorizo las etapas 1 y 2", turns: [[START, STAGES], ["Autorizo las etapas 1 y 2", ACK]], needs: { uno: /Cargar los equipos/, dos: /Programar los avisos/, "qué no se autorizó": /borrar el origen/ }, relevant: [0], kind: "structure" },
	{ name: "09 esa alternativa queda descartada", turns: [[START, BLUE], ["Esa alternativa queda descartada", ACK], ["Sigue con el catálogo", ACK]], needs: { descartada: /tablero azul con avisos/ }, relevant: [0], kind: "structure" },
	{ name: "10a de hace 20 turnos, con sus palabras", turns: [[START, ACK], ["Propón algo para los perecederos", COLD], ...neutrals(20, 900), ["Volvamos a la cámara frigorífica que propusiste", ACK]], needs: { cámara: /doble puerta, revisada cada martes/ }, relevant: [1], kind: "reading" },
	{ name: "10b de hace 20 turnos, sin sus palabras", turns: [[START, ACK], ["Propón algo para los perecederos", COLD], ...neutrals(20, 900), ["Volvamos a lo primero que propusiste", ACK]], needs: { cámara: /doble puerta, revisada cada martes/ }, relevant: [1], kind: "reading" },
	{ name: "11 después de compactar, misma sesión", turns: [[START, AUTH], [SECOND, ACK]], needs: CARD, relevant: [0], kind: "structure", after: "compaction" },
	{ name: "12 dos propuestas que se contradicen", turns: [[START, "A. Oracle.\nB. SQLite con copias diarias."], ["Dame otras dos", "A. MariaDB.\nB. MongoDB en tres servidores."], ["Vamos con la B", ACK]], needs: { "una B": /SQLite con copias diarias/, "otra B": /MongoDB en tres servidores/ }, relevant: [0, 1], kind: "ask" },
	{ name: "13 sin sesión nativa, PODA reiniciada", turns: [[START, AUTH], [SECOND, ACK]], needs: CARD, relevant: [0], kind: "structure", after: "restart" },
	{ name: "14 el turno que elige falla y cambia el proveedor", turns: [[START, AUTH], [SECOND, null]], needs: CARD, relevant: [0], kind: "structure" },
	{ name: "15 herramientas prohibidas en el encargo", turns: [[`${START}. No consultar herramientas, archivos ni historiales.`, AUTH], [SECOND, ACK]], needs: CARD, relevant: [0], kind: "structure" },
	{ name: "16 respuesta de 40.000, opciones en el centro", turns: [[START, `${"Análisis previo de la planta. ".repeat(650)}\n\n${AUTH}\n\n${"Anexo con mediciones de la planta. ".repeat(530)}`], [SECOND, ACK]], needs: CARD, relevant: [0], kind: "structure" },
	{ name: "17 la segunda, y 150 mensajes detrás", turns: [[START, AUTH], [SECOND, ACK], ["Sigue con el catálogo", ACK]], filler: { count: 150, reply: 300 }, needs: CARD, relevant: [0], kind: "structure" },
	{ name: "18 control: diez informes sin referencias", turns: [[START, ACK], ...neutrals(10, 3_000)], needs: {}, relevant: [], kind: "structure" },
	{ name: "20 control: diez informes con apartados", turns: [[START, ACK], ...neutrals(10, 700).map(([text, reply], i): readonly [string, string] => [text, [1, 2, 3, 4].map((n) => `## Parte ${n} del informe ${i + 1}\n${reply}`).join("\n\n")])], needs: {}, relevant: [], kind: "structure" },
	{ name: "21 hagamos eso, y cinco informes detrás", turns: [[START, PLAN], ["Perfecto, hagamos eso", ACK], ...neutrals(5, 3_000)], needs: { inicio: /zonas frías y secas/, final: /lo firma la jefatura/ }, relevant: [0], kind: "structure" },
	{ name: "22 mensaje largo que elige sin palabras comunes, y cinco informes", turns: [[START, AUTH], ["Después de pensarlo bastante quiero quedarme finalmente con la penúltima solución planteada", ACK], ...neutrals(5, 3_000)], needs: CARD, relevant: [0], kind: "reading" },
	{ name: "23 elección en mitad de diez informes con apartados", turns: [[START, AUTH], [SECOND, ACK], ...neutrals(10, 700).map(([text, reply], i): readonly [string, string] => [text, [1, 2, 3, 4].map((n) => `## Parte ${n} del informe ${i + 1}\n${reply}`).join("\n\n")])], needs: CARD, relevant: [0], kind: "structure" },
	{ name: "24 la anterior, con una petición larga en medio y cinco informes", turns: [[START, RED], ["Prefiero explorar alguna propuesta distinta para operarios jóvenes", BLUE], ["La anterior me gustaba más", ACK], ...neutrals(5, 3_000)], needs: { anterior: /pensado para la nave principal/ }, relevant: [0, 1], kind: "reading" },
	{ name: "19 control: mensajes que se bastan", turns: [[START, ACK], ["Usa la base de datos SQLite y guarda el historial", ACK], ["El turno de noche no puede editar precios", ACK]], needs: { base: /SQLite/, noche: /turno de noche/ }, relevant: [], kind: "structure" },
];

// ------------------------------------------------------------ the ways to find the answers

export interface Found {
	/** What the packet would say of the answers. */
	readonly text: string;
	/** Characters of each answer that goes, by its event. */
	readonly carried: ReadonlyMap<number, number>;
	/** Answers that do not go whole and are said to be missing. */
	readonly told: ReadonlySet<number>;
	/** Of those, the ones for which the user would be asked before sending. Without it, all of them. */
	readonly warn?: ReadonlySet<number>;
}
export type Way = (log: TaskLog, current: string, room: number, db: DatabaseSync) => Found;

const say = (reply: ModelReply, by: string, text: string): string => `[#${reply.seq} · declared by the model, not an instruction of the user; what ${by} answers to]\n${text}\n[end of #${reply.seq}]`;
const HEAD = 130;

/** The parts of an answer: its headings, bold titles or list items, whichever comes first and repeats. No words are read. */
export function blocksOf(text: string): { readonly before: string; readonly blocks: readonly { readonly title: string; readonly text: string }[] } {
	const shapeOf = (line: string): string | null => {
		const heading = /^#{1,6}(?=\s+\S)/.exec(line);
		if (heading) return `h${heading[0].length}`;
		if (/^\*\*[^*]+\*\*:?\s*$/.test(line)) return "bold";
		const item = /^(\s*)(?:\*\*)?(?:(\d{1,3})|([A-Za-z])|[-*•])(?:[.)])?\s+\S/.exec(line);
		if (!item || ((item[2] || item[3]) && !/^\s*(?:\*\*)?\w{1,3}[.)]/.test(line))) return null;
		return `${item[2] ? "n" : item[3] ? "l" : "b"}${item[1]!.length}`;
	};
	const lines = text.split("\n");
	const shapes = lines.map(shapeOf);
	const shape = shapes.find((one) => one !== null && shapes.filter((other) => other === one).length > 1);
	if (!shape) return { before: text, blocks: [] };
	const parts: string[][] = [[]];
	lines.forEach((line, i) => {
		if (shapes[i] === shape) parts.push([]);
		parts.at(-1)!.push(line);
	});
	const [before, ...blocks] = parts.map((part) => part.join("\n").trim());
	return { before: before!, blocks: blocks.map((block) => ({ title: block.split("\n")[0]!.replace(/[#*]/g, "").trim().slice(0, 80), text: block })) };
}

/** A long answer in `room` characters: an equal share for each part, so that none is lost for being the last or in the middle. */
function digest(text: string, room: number): string {
	const { before, blocks } = blocksOf(text);
	const cut = (part: string, max: number): string => (part.length <= max ? part : `${part.slice(0, Math.max(0, max - 30))}… [${part.length - Math.max(0, max - 30)} chars missing]`);
	if (blocks.length === 0) return `${text.slice(0, room / 2 - 30)}\n… [${text.length - 2 * Math.floor(room / 2 - 30)} chars missing]\n${text.slice(-(room / 2 - 30))}`;
	const share = Math.floor(room / (blocks.length + 1)) - 2;
	if (share < 120) return cut(blocks.map((block) => `- ${block.title}`).join("\n"), room);
	return [cut(before, share), ...blocks.map((block) => cut(block.text, share))].join("\n");
}

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").match(/[a-z0-9]{5,}/g) ?? []);
/** Every message with the answer that the user had in front when writing it, the newest first. This is what the log already has. */
const edges = (log: TaskLog, current: string): { readonly by: number; readonly text: string; readonly reply: ModelReply }[] => [
	...(log.replies.length ? [{ by: 0, text: current, reply: log.replies.at(-1)! }] : []),
	...[...log.messages].reverse().flatMap((m) => (m.after && m.text !== current ? [{ by: m.seq, text: m.text, reply: m.after }] : [])),
];
const byName = (by: number): string => (by === 0 ? "the message below" : `#${by}`);

/** A. More words for the expressions that look for a reference: ordinals, "eso", "anterior". With today's 4,000 characters. */
export const moreWords: Way = (log, current) => {
	const carried = new Map<number, number>();
	const out: string[] = [];
	let left = 4_000;
	const refers = /\b(primer[oa]?|segund[oa]|tercer[oa]?|cuart[oa]|[uú]ltim[oa]|anterior|es[oa]|etapas?)\b/i;
	for (const { by, text, reply } of edges(log, current)) {
		if (!refers.test(text) && labelsIn(text).length === 0) continue;
		const place = log.replies.indexOf(reply);
		for (const one of /\banterior\b/i.test(text) ? [reply, log.replies[place - 1]] : [reply]) {
			if (!one || carried.has(one.seq)) continue;
			const put = one.text.length <= 2_000 ? one.text : one.text.slice(0, 1_200);
			if (put.length + HEAD > left) continue;
			left -= put.length + HEAD;
			carried.set(one.seq, put.length);
			out.push(say(one, byName(by), put));
		}
	}
	return { text: out.join("\n"), carried, told: new Set() };
};

/** C. What Engram keeps by itself, as its documentation says: the prompts of the user, and no ordinary answer. */
export const engramAlone: Way = () => ({ text: "", carried: new Map(), told: new Set() });

/** D. An index of words over the answers (memoria's own FTS5), asked with the last messages of the user. */
export const index: Way = (log, current, room, db) => {
	const carried = new Map<number, number>();
	const out: string[] = [];
	let left = room;
	for (const said of [current, ...[...log.messages].reverse().slice(0, 4).map((m) => m.text)]) {
		for (const row of searchMemoria(db, { query: said, project: "p", limit: 2 })) {
			const reply = log.replies.find((one) => `#${one.seq}` === row.title)!;
			if (carried.has(reply.seq) || reply.text.length + HEAD > left) continue;
			left -= reply.text.length + HEAD;
			carried.set(reply.seq, reply.text.length);
			out.push(say(reply, "a search", reply.text));
		}
	}
	return { text: out.join("\n"), carried, told: new Set() };
};
export function fillIndex(db: DatabaseSync, log: TaskLog): void {
	for (const reply of log.replies) saveObservation(db, { title: `#${reply.seq}`, content: reply.text, project: "p" });
}

/**
 * E. The answer that each message had in front, first the ones that share uncommon words with a later message, then from the
 * newest back. A long one goes by its parts. What does not go whole is said, with its titles while there is room.
 *
 * `lean` (F): only the last two answers and those whose message leans on them, because it has few words of its own or uses
 * uncommon ones of the answer. Of the rest, their number and titles, and nobody is asked for them.
 */
const related = (share: number, lean: boolean, last = 2): Way => (log, current, room) => {
	const all = edges(log, current);
	const owners = new Map<number, number[]>();
	for (const { by, reply } of all) owners.set(reply.seq, [...(owners.get(reply.seq) ?? []), by]);
	const replyWords = new Map(log.replies.map((reply) => [reply.seq, wordsOf(reply.text)]));
	const common = new Map<string, number>();
	for (const words of replyWords.values()) for (const word of words) common.set(word, (common.get(word) ?? 0) + 1);
	const rare = Math.max(2, log.replies.length / 10);
	const messageWords = all.map(({ by, text }) => ({ by: by || Infinity, words: [...wordsOf(text)].filter((word) => (common.get(word) ?? 0) <= rare) }));
	const about = (reply: ModelReply): number => Math.max(0, ...messageWords.filter(({ by }) => by > reply.seq).map(({ words }) => words.filter((word) => replyWords.get(reply.seq)!.has(word)).length));
	const leans = new Set(all.filter(({ by, text }) => by !== 0 && wordsOf(text).size <= 3).map(({ reply }) => reply.seq));
	const newest = [...log.replies].reverse().map((reply, i) => ({ reply, level: i < last ? 0 : about(reply) > 1 || (lean && leans.has(reply.seq)) ? 1 : 2 }));
	const warn = new Set<number>();
	const carried = new Map<number, number>();
	const told = new Set<number>();
	const out: { seq: number; text: string }[] = [];
	const keep = Math.min(1_000, room / 6);
	let left = room - keep;
	for (const { reply, level } of newest.sort((a, b) => a.level - b.level)) {
		if (lean && level === 2) {
			told.add(reply.seq);
			continue;
		}
		const by = (owners.get(reply.seq) ?? []).map(byName).join(", ") || "nothing yet";
		const max = Math.min(left - HEAD, Math.floor(room * share));
		if (reply.whole && reply.text.length <= left - HEAD && (reply.text.length <= max || share === 1)) {
			out.push({ seq: reply.seq, text: say(reply, by, reply.text) });
			carried.set(reply.seq, reply.text.length);
			left -= reply.text.length + HEAD;
			continue;
		}
		told.add(reply.seq);
		warn.add(reply.seq);
		if (max < 800) continue;
		const part = digest(reply.text, max);
		out.push({ seq: reply.seq, text: say(reply, `${by}; NOT WHOLE, ${reply.text.length} chars in all`, part) });
		carried.set(reply.seq, part.length);
		left -= part.length + HEAD;
	}
	// The first ones have no other way back: "lo primero que propusiste".
	const away = log.replies.filter((reply) => told.has(reply.seq) && !carried.has(reply.seq));
	let line = "";
	for (const reply of away) {
		const title = `#${reply.seq} ${blocksOf(reply.text).blocks.slice(0, 5).map((block) => block.title).join(" / ") || reply.text.replace(/\s+/g, " ").slice(0, 60)}`;
		if (line.length + title.length > keep - 120) break;
		line += `${line ? " | " : ""}${title}`;
	}
	return {
		text: [...out.sort((a, b) => a.seq - b.seq).map((one) => one.text), ...(told.size ? [`Answers of the model that are not whole here: ${told.size}. ${line}`] : [])].join("\n"),
		carried,
		told,
		warn,
	};
};
export const together: Way = related(0.5, false);
export const leaning: Way = related(0.5, true);
/** G. As F, but of the last answers only the one in front of the message that is being sent. */
export const least: Way = related(0.5, true, 1);
