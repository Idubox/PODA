/**
 * Whether PODA understands the whole of an order to read a source. A permission is of a whole source and from now on, so it is only
 * granted when every piece of the sentence around the source is one that PODA knows not to limit it: the order itself, courtesy, what it
 * is for, or another task. It is not a list of the ways to limit a permission, which has no end: what is not understood is asked.
 */
import { basename } from "node:path";

export const OPEN = "\uE000";
export const CLOSE = "\uE001";
export const SOURCE_AT = new RegExp(`${OPEN}(\\d+)${CLOSE}`, "g");
const ONE_SOURCE = new RegExp(`${OPEN}\\d+${CLOSE}`);

/** A verb of reading asked for: imperative, infinitive or subjunctive, without accents. */
export const READ = "(?:(?:lee|leer|leas|leamos|leyera|leyeras|leyese|leyeses|abre|abrir|abras|(?:mir|revis|investigu?|consult|visit|anali[zc]|compar|contrast|examin|estudi|explor|inspeccion|audit|verifi(?:c|qu)|comprob|comprueb|bus(?:c|qu)|muestr|ensen|resum|us|utili[zc]|evalu)(?:a|e|ar|ir|es|as|emos|amos))(?:me|nos|te|lo|la|los|las|le)*|echa(?:r|le|rle)? un vistazo|(?:ha(?:z|cer|gas|gamos)|da(?:r|le|me|rle)?|take|have|do|give)(?:me|le|nos)? (?:una?|an?) (?:lectura|leida|revision|analisis|repaso|vistazo|ojeada|look|review|read|analysis)|read|look(?:\\s+at)?|open|check|review|compare|fetch|search|show|inspect|investigate|analy[sz]e|explore|study|use)";
export const NEXT_ORDER = new RegExp(`(?<!\\p{L})${READ}(?!\\p{L})`, "iu");
export const REAUTHORIZE = /(?<!\p{L})(?:te\s+)?(?:autorizo|permito|reautorizo|vuelvo\s+a\s+autorizar|autorizo\s+de\s+nuevo|permiso\s+para\s+leer)(?!\p{L})/iu;
const EVERY_READ = new RegExp(NEXT_ORDER.source, "giu");
const EVERY_PERMIT = new RegExp(REAUTHORIZE.source, "giu");

/** The name of a Markdown link. Brackets without an address after them are words of the user: "lee X [solo el README]". */
export const LINK_NAME = /\[[^\[\]\n]{0,200}\](?=\()/g;
/** Words of reading and of being allowed to, beyond the orders. */
export const SPEAKS_OF_READING = /(?<!\p{L})(?:le(?:e|es|en|er|as|a|amos|id[oa]s?)(?:l[aeo]s?)?|leyendo(?:l[aeo]s?)?|lecturas?|(?:la|las|tu|tus|esta|estas|esa|esas)\s+consultas?|alcance|scope|abr(?:e|ir|as)(?:l[aeo]s?)?|acced\p{L}*|acceso|permisos?|autori[zc]\p{L}*|read(?:ing)?|open(?:ing)?|access\p{L}*|permission|authori[sz]\p{L}*|allow\p{L}*)(?!\p{L})/iu;

/** What follows "una vez" and "once" when they count. Followed by anything else they wait for it: "once Alice agrees". */
const COUNTS = `(?=\\s*(?:[.,;:!?)]|$|${OPEN})|\\s+(?:y|e|and|para|por|to|for|so|then|please|porfa|como|as|nada)(?!\\p{L}))`;
/** Only for what this message asks: the next message of the user finds it ended. However it is counted: "una sola vez", "one time". */
export const ONCE = new RegExp(`(?<!\\p{L})(?:(?:por\\s+|(?:solo|solamente|unicamente|nada mas)\\s+(?:por\\s+)?)esta\\s+vez|una\\s+(?:sola|unica)\\s+vez|(?:(?:(?:just|only)\\s+)?(?:this\\s+)?(?:one|single)[\\s-]+|(?:just|only)\\s+this\\s+)time|this\\s+time\\s+only|(?:just|only)\\s+(?:this\\s+)?once|(?:una\\s+vez|once)${COUNTS})(?!\\p{L})`, "iu");
export const EVERY_ONCE = new RegExp(ONCE.source, "giu");

/** Without accents, with one kind of apostrophe and with every character in its place. */
export const plain = (text: string): string => Array.from(text, (char) => (char === "\u2019" || char === "\u2018" ? "'" : char.length === 1 ? char.normalize("NFD")[0]! : char)).join("");

/** Said again, and not a number of times. */
const AGAIN = /(?<!\p{L})(?:una\s+vez\s+mas|otra\s+vez|once\s+(?:more|again))(?!\p{L})/giu;

/** Words that neither limit nor condition an order to read: who speaks, courtesy, the order and the source. Not "o": of "A o B" only one is meant. */
const COMMON = new RegExp(
	`(?<!\\p{L})(?:a\\s+fondo|al\\s+completo|con\\s+(?:calma|detalle|cuidado|atencion)|en\\s+detalle|de\\s+paso|desde\\s+ya|in\\s+(?:depth|detail|full)|go\\s+ahead|let's|buen[oa]s\\s+(?:dias|tardes|noches)|good\\s+morning|permiso\\s+para|tienes\\s+que|hay\\s+que|vamos\\s+a|` +
		`y|e|ni|a|al|de|del|en|el|la|los|las|lo|que|te|os|me|nos|tu|ya|yo|es[aeo]s?|est[aeo]s?|solo|solamente|unicamente|ahora|mismo|tambien|ademas|pero|por|favor|porfa|gracias|hola|oye|vale|ok|bueno|bien|perfecto|mejor|claro|venga|entonces|` +
		`nuevo|nueva|nuevamente|vuelvo|vuelve|autorizar|(?:re)?autorizo|permito|doy|dejo|puedas?|puedes|podrias|podemos|quiero|queremos|quisiera|gustaria|necesito|necesitamos|debes|pido|acced\\p{L}*|entr(?:ar|a|es)|` +
		`siguientes?|tarea|subtarea|mision|encargo|proyecto|acceso|permiso|lectura|repo(?:sitorio)?s?|archivo|publico|direccion|url|enter[oa]s?|complet[oa]s?|tod[oa]s?|claude|codex|poda|` +
		`and|to|the|this|that|it|i|we|you|us|me|please|now|again|too|also|just|only|can|could|may|should|want|need|like|allow|allowed|let|have|access|permission|yes|thanks|hi|hello|new|task|subtask|project|repository|file|whole|entire|public|${READ})(?!\\p{L})`,
	"giu",
);
const ONLYISH = "(?:solo|solamente|unicamente|exclusivamente|only|just|exclusively|nada\\s+mas)";
/** Said before a source, it is of the whole of it, unless something of the source comes after: "solo lee el README de X". */
export const HAS_ONLY = new RegExp(`(?<!\\p{L})${ONLYISH}(?!\\p{L})`, "iu");

const UNIT = "(?:veces|vez|times?|segundos?|minutos?|horas?|dias?|semanas?|mes(?:es)?|seconds?|minutes?|hours?|days?|weeks?|months?)";
const NUMBER = "(?:\\d+|un[oa]?s?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte|treinta|poc[oa]s?|vari[oa]s|par\\s+de|proxim[oa]s?|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|few|several|couple\\s+of|next)";
/** What opens a limit wherever it is said. It does not decide what is granted: it tells a limit from what is only not understood. */
const OPENS = `(?:por\\s+(?:ahora|hoy|el\\s+momento)|de\\s+momento|for\\s+(?:now|today)|${ONLYISH}\\s+(?:ahora|hoy|now|today)|hasta(?!\\s+(?:donde|que\\s+punto))|durante|mientras|siempre\\s+(?:que|y\\s+cuando)|a\\s+menos|salvo|excepto|exceptuando|excluyendo|quitando|menos|previ[oa]|sujet[oa]|maximo|(?:no\\s+)?mas\\s+de|no\\s+mas|dentro\\s+de|a\\s+partir|antes|con\\s+mi|until|till|unless|while|during|within|as\\s+long|provided|providing|subject|excluding|except|at\\s+most|up\\s+to|no\\s+more|before|after|with\\s+my|twice|${NUMBER}\\s+(?:\\p{L}+\\s+)?${UNIT})`;
const LIMITS = new RegExp(`(?<![\\p{L}\\d])${OPENS}(?!\\p{L})`, "iu");
/** It waits for the user: "si te doy permiso", "cuando te avise", "once I approve", "espera mi confirmación". */
const CONSENT = /(?<!\p{L})(?:si|cuando|tras|despues|en\s+cuanto|una\s+vez|if|when|once|after|esper\p{L}*|aguard\p{L}*|pid\p{L}*|pregunt\p{L}*|wait|ask)(?!\p{L}).{0,60}?(?<!\p{L})(?:autori[cz]|permi[st]|apr[ou]+e?b|confirm|acept|acced|avis|dig[ao]|pid[ao]|acuerdo|visto\s+bueno|approv|permission|allow|agree|accept|say|tell\s+you)/iu;
const bounded = (text: string): boolean => LIMITS.test(text) || CONSENT.test(text);
const WAITS = /(?<!\p{L})(?:si|cuando|tras|luego|despues|en\s+cuanto|esper(?:a|ar|es|e|ad)|aguard(?:a|ar|es|e|ad)|if|when(?:ever)?|once|after|later|then|wait)(?!\p{L})/iu;
const DENIES = /(?<!\p{L})(?:no|ni|tampoco|not|nor|don't|nunca|never)(?!\p{L})/iu;
/** "Sí" written without its accent, with nothing else. */
const YES = /^[^\p{L}\p{N}]*si[^\p{L}\p{N}]*$/iu;
/** What only says that one thing comes after another. */
const IN_TURN = /^([^\p{L}\p{N}\uE000]*(?:(?:y|e|and)\s+)?)(?:luego|despues|then|primero|first)(?!\p{L})/iu;
const AND_THEN = /(?<!\p{L})(?:y|e|and)\s+(?:luego|despues|then)(?!\p{L})/giu;
const LINK = "(?:[^\\p{L}\\p{N}]|(?:y|e|and|pero|but|luego|then|que|eso)(?!\\p{L}))*";
const STARTS_LIMIT = new RegExp(`^${LINK}(?:${OPENS}|${ONLYISH})(?!\\p{L})`, "iu");
/** Words that join a complement to what was said before: with nothing else known, it may be of the permission. */
const STARTS_JOINED = new RegExp(`^${LINK}(?:(?:con|de|por|en|a)(?!\\s+que(?!\\p{L}))|sin|si|cuando|cada|mi|no|nunca|deja|manana|hoy|with(?:out)?|for|at|on|in|by|under|if|when|each|every|my|not|never|stop|tomorrow|today)(?!\\p{L})`, "iu");

const PRONOUN = "(?:me|nos|lo|la|los|las|le|les)*";
/** Another order: what it says is of itself, and not of the reading. */
const ACTION = `(?:(?:di|dime|dices|dec(?:ir)?|cuent(?:a|as|e|es)|expli(?:ca|cas|que|ques)|haz|corrige|arregla|escribe|prepara|crea|anade|actualiza|saca|extrae|copia|aplica|implementa|mejora|sigue|continua|propon|responde|contesta|apunta|anota|traduce|ordena|lista|enumera|da|dame|pasa|valora|eval[uú](?:a|ar|es|e)|decid(?:e|ir|es)|describ(?:e|es|ir)|habl(?:a|as|e|es|ar)|piensa|resumes|comparas)${PRONOUN}|tell|give|summari[sz]e|explain|write|fix|create|add|update|list|extract|apply|implement|improve|continue|propose|answer|translate|report|copy)`;
/** What is not to be done with the project says nothing of what is read. */
const CHANGE = "(?:(?:cambi|modific|modifiq|edit|toc|toqu|escrib|public|publiq|ejecut|instal|borr|commit|chang|modify|touch|writ|run|publish|install|delet)\\p{L}*|(?:hag|hac|mak)\\p{L}*\\s+(?:(?:ningun\\p{L}*|nuev\\p{L}*|mas|any|new)\\s+)?(?:commit|push|cambio|chang|nada|modific|release)\\p{L}*)";
const LEADS = `^(?:[^\\p{L}\\p{N}]|(?:y|e|and|pero|but|luego|despues|primero|first|then|also|ahora|now|solo|just|only|por\\s+favor|please|me|nos|te|lo|la|los|las|ya|tambien|quiero\\s+que|(?:re)?autorizo\\s+a|permito)(?!\\p{L}))*`;
const FORBIDS_CHANGE = new RegExp(`${LEADS}(?:no|nunca|never|don't|do\\s+not)\\s+${CHANGE}(?!\\p{L})`, "iu");
/** What goes on with it: "ni pushes", "ni lo borres". */
const MORE_CHANGES = new RegExp(`(?<!\\p{L})(?:ni|tampoco|nor|or|o|y|and)\\s+(?:(?:lo|la|los|las|me|te)\\s+)?(?:${CHANGE}|(?:push|merge|release|tag)\\p{L}*|pull\\s+requests?|nada(?:\\s+mas)?)(?!\\p{L})`, "giu");
const WITHOUT_CHANGE = new RegExp(`${LEADS}(?:sin|without)\\s+${CHANGE}(?!\\p{L})`, "iu");
/** It leaves something out: "sin los tests". Not "sin tocar nada". */
const WITHOUT = new RegExp(`(?<!\\p{L})(?:sin|without)(?!\\p{L})(?!\\s+${CHANGE})`, "iu");
const STARTS_ACTION = new RegExp(`${LEADS}(?:${ACTION}|avisa${PRONOUN}\\s+(?:cuando|al)\\s+(?:\\p{L}+\\s+)?(?:acab|termin)\\p{L}*|(?:cuando|al|when)\\s+(?:\\p{L}+\\s+)?(?:acab|termin|finish|done)\\p{L}*[\\s,]+(?:${ACTION}|${READ}))(?!\\p{L})`, "iu");
/** An order of something else: "corrige lo que cuenta X". */
export const ordersElse = (text: string): boolean => STARTS_ACTION.test(text);
const STARTS_READ = new RegExp(`${LEADS}${READ}(?!\\p{L})`, "iu");
/** What it is for. */
const PURPOSE = new RegExp(`^${LINK}(?:${ONLYISH}\\s+)?(?:para\\s+(?:\\p{L}+(?:ar|er|ir)${PRONOUN}|que|(?:esta|la|nuestra)\\s+(?:tarea|mision|parte|comparacion|comparativa))|porque|pues|because|to\\s+(?:${ACTION}|${READ}|know|understand|find|learn|see|get|make|decide|verify)|for\\s+(?:this|our)\\s+(?:task|project|comparison)|so\\s+(?:that|we|you|i)|a\\s+ver|(?:quiero|quisiera|queria|me\\s+gustaria)\\s+saber)(?!\\p{L})`, "iu");
/** "No leas los tests" beside an order to read a source may be of that source. */
const NOT_READ = /(?<!\p{L})(?:no|ni|tampoco|nunca|don't|do\s+not|nor|never|sin|without)\s+(?:(?:me|te|se|lo|la|los|las)\s+)?(?:le(?:a|er)|mir|abr|consult|entr|inclu|acced|us(?:e|ar)|read|open|look|access)\p{L}*/iu;
/** Everything outside is forbidden first, and the source that the order names after it is the exception. */
const NOTHING_ELSE = /^[^\p{L}]*(?:no|nunca|don't|do\s+not|never|sin)\s+(?:\p{L}+\s+){0,3}(?:internet|red|github|web|network|online|extern[oa]s?|external)[^\p{L}]*$/iu;
/** "Solo para …" and "para ver si …": neither limits what is read. */
const ONLY_FOR = new RegExp(`^${LINK}${ONLYISH}(?!\\p{L})`, "iu");
const TO_KNOW = /(?<!\p{L})(?:(?:para|to)\s+\p{L}+|(?:di|cuent|expli[cq]|mir|compr[ou]e?b|verifi[cq]|revis|valor|eval[uú]|decid)\p{L}*|check|tell(?:\s+me)?|see|verify|review)\s+(?:si|cuando|if|when)(?!\p{L})/iu;
/** "Cuando acabes": what comes with it is what is done last. */
const FINISHED = /(?<!\p{L})(?:cuando|al|when)\s+(?:\p{L}+\s+)?(?:acab|termin|finish|done)\p{L}*/iu;
/** "Nada de tests", "nothing from X". Not "no sé nada de X", that denies something else. */
export const NOTHING_OF = /(?<!(?:no|sin)\s+\p{L}{1,12}\s+)(?<!\p{L})(?:nada\s+del?|nothing\s+(?:of|from))(?!\p{L})/iu;
/** The verbs of leaving something out or of keeping to a part. */
const LEAVES_OUT = /(?<!\p{L})(?:omi[ts]|ignor|limit|restring|restrict|acot|cinet|exclu|evit|skip|avoid|leav|dej(?:a|es?|ando)\s+fuera|salt(?:a|ate|ando|es?|es)(?!\p{L})|stick\s+to)\p{L}*/iu;
const WHEN = /(?<!\p{L})(?:manana|hoy|noche|lunes|martes|miercoles|jueves|viernes|sabado|domingo|tomorrow|today|tonight|(?:mon|tues|wednes|thurs|fri|satur|sun)day)(?!\p{L})/iu;
/** Words of PODA for a part of a source, when "only" comes with them. */
const ONLY_A_PART = /(?<!\p{L})(?:archivo|file|direccion|url|es[eoa]s?|est[eoa]s?|that|this)(?!\p{L})/iu;
const DENIALS = /(?<!\p{L})(?:no|ni|tampoco|not|nor|don't|do\s+not|nunca|never|por\s+ahora|de\s+momento|por\s+el\s+momento|todavia|aun|hoy|esta\s+vez)(?!\p{L})/giu;
/** "Mira cómo lo resuelve X", "comprueba si X usa SQLite": the whole question is what is looked for. */
const ASKS_HOW = /^\s*(?:(?:me|nos|bien)\s+)?(?:si|como|que|cual(?:es)?|cuant[oa]s?|donde|quien|if|whether|how|what|which|where|why)(?!\p{L})/iu;
const QUESTION = /^[^\p{L}\p{N}]*(?:y\s+)?(?:que|como|cual(?:es)?|cuant[oa]s?|donde|hay|tiene|what|how|which|where|does|is|has)(?!\p{L})/iu;
/** "El README de X", "nuestra memoria con X", "el repositorio de Engram: X": what comes before is joined to the source. */
const JOINED = /(?:^|\s)(?:de|del|en|a|al|con|contra|y|e|of|in|on|at|with|to|against|from|and)\s*$|:\s*$/iu;
/** How it is read and not what: "bajo supervisión: X", "comparando … de X". */
const IN_A_WAY = /^\s*(?:con|sin|bajo|por|under|by|with|on|for)\s+[\p{L}\p{N}]|(?:ando|iendo|yendo)(?:l[aeo]s?|se)?(?!\p{L})/iu;
const WITH = new RegExp(`(?<!\\p{L})(?:con|contra|frente\\s+a|with|against|versus|vs\\.?)\\s*(?=${OPEN})`, "giu");

/** `whole`: understood, and it limits nothing. `part`: it limits it. `unclear`: something in it is not understood. */
export type Extent = "whole" | "unclear" | "part";
const worst = (all: readonly Extent[]): Extent => (all.includes("part") ? "part" : all.includes("unclear") ? "unclear" : "whole");

/**
 * Without accents, with the sources that are called by their name marked as the rest, and without what says how many times. `self`: the
 * one being judged. Its name goes: "solo el README de engram" says of it the same as "solo el README".
 */
function clean(text: string, scopes: readonly string[], self = ""): string {
	let out = plain(text);
	for (const scope of scopes) {
		for (const name of [scope.replace(/^\w+:/, ""), basename(scope)]) {
			if (name.length < 3) continue;
			out = out.replace(new RegExp(`(?<![\\p{L}\\d_/-])${plain(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\d_/-])`, "giu"), scope === self ? " " : `${OPEN}0${CLOSE}`);
		}
	}
	return out.replace(EVERY_ONCE, " ").replace(AGAIN, " ");
}

/** What is left of a cleaned text when the words that PODA knows go. */
const unknown = (text: string): string => text.replace(WITH, " ").replace(SOURCE_AT, " ").replace(COMMON, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** What a text in free words takes from the permission. The one check of every kind of piece: none of them goes around it. */
function restricts(text: string): Extent {
	if (bounded(text) || HAS_ONLY.test(text) || WITHOUT.test(text) || NOT_READ.test(text) || LEAVES_OUT.test(text) || NOTHING_OF.test(text)) return "part";
	return DENIES.test(text) || WAITS.test(text) || WHEN.test(text) ? "unclear" : "whole";
}

/**
 * One piece of what is said around the clause of the order. `asking`: it is the rest of the question where the source is. `other`: an
 * order, a question or a purpose came before it, and a word alone goes on with it: "dime pros, contras y costes".
 */
function pieceOf(text: string, asking = false, other = false): Extent {
	const named = text.includes(OPEN);
	if (YES.test(text)) return "whole";
	// "No hagas commits" says nothing of what is read. "No hagas commits ni leas el código" does.
	if (FORBIDS_CHANGE.test(text)) {
		const rest = text.replace(FORBIDS_CHANGE, " ").replace(MORE_CHANGES, " ");
		if (NEXT_ORDER.test(rest) || SPEAKS_OF_READING.test(rest)) return "part";
		// "… ni salgas de docs": what else it denies is not known to be of changing.
		return DENIES.test(rest) ? "unclear" : "whole";
	}
	if (named && DENIES.test(text) && unknown(text.replace(DENIALS, " ")) === "") return "whole";
	if (WITHOUT_CHANGE.test(text)) return restricts(text.replace(WITHOUT_CHANGE, " "));
	const now = text.replace(IN_TURN, "$1");
	if (!bounded(text) && !DENIES.test(text) && unknown(named ? now : text) === "") return !named && HAS_ONLY.test(text) && ONLY_A_PART.test(text) ? "part" : "whole";
	const purpose = PURPOSE.test(text);
	// These say anything in their own words, so what is looked for in them is a word that takes something away, the same in all.
	if (asking || purpose || STARTS_ACTION.test(text) || STARTS_READ.test(text)) return restricts((purpose ? now.replace(ONLY_FOR, " ") : now).replace(TO_KNOW, " ").replace(FINISHED, " "));
	const extent = restricts(text);
	if (extent !== "whole") return extent;
	return other && (QUESTION.test(text) || (!STARTS_JOINED.test(text) && !unknown(text).includes(" "))) ? "whole" : "unclear";
}

/** Every piece that comes after a source or in a later sentence. */
function piecesOf(text: string, scopes: readonly string[], self: string, asking = false): Extent {
	let other = asking;
	return worst(
		text.split(ENDS_PIECE).map((piece, index) => {
			const one = clean(piece, scopes, self);
			const extent = pieceOf(one, index === 0 && asking, other);
			other ||= STARTS_ACTION.test(one) || STARTS_READ.test(one) || PURPOSE.test(one);
			return extent;
		}),
	);
}

/**
 * As it is compared: without the text of a Markdown link, which is a name unless it takes something away, the number of a list and
 * "sí", that waits for nothing.
 */
const prepared = (sentence: string): string => {
	const blank = (all: string): string => " ".repeat(all.length);
	return plain(sentence.replace(/(?<!\p{L})sí(?!\p{L})/giu, blank)).replace(LINK_NAME, (name) => (restricts(name) === "whole" ? blank(name) : name)).replace(/^\s*(?:\d+[.)]|[-*•])\s/, blank);
};

const ENDS_PIECE = /[,;:()]\s*|\s+(?=(?:y|e|and|pero|but|aunque)\s)/iu;

/**
 * What the order to read says of the source between `at` and `end` of a sentence. `scopes`: the sources that the user may call by their
 * name. With nothing at `at`, it is of the order alone, whose sources come in the lines after it.
 * `self`: the source that is being judged.
 */
export function extentOf(sentence: string, at: number, end: number, scopes: readonly string[] = [], self = ""): Extent {
	const said = prepared(sentence);
	const head = said.slice(0, at);
	const reads = [...head.matchAll(EVERY_READ)];
	const permits = [...head.matchAll(EVERY_PERMIT)];
	if (permits.length > 0 && /[¿?]/.test(sentence)) return "unclear";
	const anchor = reads.at(-1) ?? permits.at(-1);
	const cut = [...head.slice(0, anchor?.index ?? head.length).matchAll(/[,;:(]\s*|\s(?:y|e|and)\s/giu)].at(-1);
	const from = cut ? cut.index + cut[0].length : 0;
	const order = [...reads, ...(reads.length > 0 ? [] : permits)].find((one) => one.index >= from);
	const lead = clean(head.slice(from, order?.index ?? head.length), scopes, self);
	const object = order ? clean(head.slice(order.index + order[0].length), scopes, self) : "";
	// "Comprueba si falla X" is a question. "Lee, si falla, X" is a condition.
	const asking = order ? ASKS_HOW.test(object) && !(/^\s*(?:si|if)(?!\p{L})/iu.test(object) && /^(?:le|abr|us|util|consult|visit|read|open|fetch|use)/i.test(order[0])) : QUESTION.test(head) && sentence.includes("?");

	// "Lee [solo el README](X)": the name of the link says it.
	const found: Extent[] = [...plain(sentence).matchAll(LINK_NAME)].map((name) => restricts(name[0]));
	if (cut) for (const piece of head.slice(0, cut.index).split(/[,;:(]\s*/)) if (!NOTHING_ELSE.test(piece)) found.push(pieceOf(clean(piece, scopes, self)));
	if (!asking || order) found.push(bounded(lead) ? "part" : unknown(lead.replace(IN_TURN, "$1")) === "" ? "whole" : "unclear");
	// A permission left for later: an order that comes next is only the next one.
	if (permits.length > 0 && /(?<!\p{L})(?:luego|despues|then|after)(?!\p{L})/iu.test(lead)) found.push("unclear");
	const inner = (asking ? object.replace(ASKS_HOW, " ") : object).replace(AND_THEN, " ");
	if (bounded(object)) found.push("part");
	else if (unknown(inner) !== "") {
		found.push(restricts(inner));
		if (!asking && HAS_ONLY.test(lead)) found.push("part");
		// A question may say anything of the source, but "si falla la prueba X" is not one.
		if (asking ? /^\s*(?:si|if)(?!\p{L})/iu.test(object) && unknown(inner).includes(" ") && !JOINED.test(inner) : inner.split(ONE_SOURCE).some((piece) => unknown(piece) !== "" && (!JOINED.test(piece) || IN_A_WAY.test(piece)))) found.push("unclear");
	}
	// "Lee solo el archivo de X": of a repository, that is a part of it.
	if (self.startsWith("github:") && HAS_ONLY.test(`${lead} ${object}`) && /(?<!\p{L})(?:archivos?|ficheros?|files?)\s+(?:de|del|of|from|in|en)\s*$/iu.test(object)) found.push("part");
	found.push(piecesOf(said.slice(end), scopes, self, asking));
	return worst(found);
}

/**
 * What a sentence after the order says of it: "Lee X. Solo el README.", "Lee X. Una sola vez.", "Lee X. Mejor no." The user may come
 * back to the order in any of those that follow, so what is not understood in them counts too. A short one is almost always of it.
 */
export function endingOf(sentence: string, scopes: readonly string[] = [], self = ""): { readonly extent: Extent; readonly once: boolean } {
	const said = prepared(sentence);
	const once = onlyOnce(sentence, scopes, self);
	// A question may be of anything: it counts when it takes something away. "¿Cuándo salió?" does not.
	const extent = sentence.includes("?") ? restricts(clean(said, scopes, self).replace(/^[^\p{L}]*(?:cuando|when)(?!\p{L})/iu, " ")) : piecesOf(said, scopes, self);
	return { extent: extent === "unclear" && (wordsOf(said) <= 4 || SPEAKS_OF_READING.test(said)) ? "part" : extent, once };
}

const wordsOf = (text: string): number => text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
/** "Solo esta vez.", with nothing else that it could be of. */
export const onlyOnce = (sentence: string, scopes: readonly string[] = [], self = ""): boolean =>
	prepared(sentence).split(ENDS_PIECE).some((piece) => ONCE.test(piece) && unknown(clean(piece, scopes, self)) === "");

/**
 * Whether a sentence before an order takes something from it: "Solo el README. Lee X.", "Espera mi confirmación. Lee X." What comes
 * before is mostly of something else, so there what is only not understood does not count.
 */
export function limitsNext(sentence: string, scopes: readonly string[] = [], self = ""): boolean {
	const said = prepared(sentence);
	const extent = worst(
		said.split(ENDS_PIECE).map((piece) => {
			const one = clean(piece, scopes, self);
			return NOTHING_ELSE.test(one) || pieceOf(one) === "whole" ? "whole" : restricts(one);
		}),
	);
	return extent === "part" || (extent === "unclear" && (wordsOf(said) <= 6 || SPEAKS_OF_READING.test(said)));
}
