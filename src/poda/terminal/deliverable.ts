/**
 * PODA terminal — whether what an agent answered is its work, or only the news that it waits for somebody.
 *
 * An agent that started another one, or something in the background, may end its turn saying that it waits for it. Its CLI closes well, so
 * the run counted as finished with nothing delivered. Only a short answer whose EVERY sentence says that is taken for one: anything else in
 * it may be the work. What is not recognised stays as before, and so does an answer that waits for the user.
 */

/** Longer than this it says something else too. */
const LONGEST = 600;

/**
 * It waits, or it will answer later: said of itself, since «the test hangs waiting for a lock» is an answer. `Espero que te sirva` is a wish,
 * and not a wait.
 */
const WAITS = [
	/(?:^|, | and )(?:i(?:['’]m| am) )?(?:now |still )?waiting (?:for|on|until|till)\b/i,
	/\bi(?:['’]ll| will)(?: now)? wait\b/i,
	/\bi(?:['’]ll| will)\b.*\b(?:when|once|as soon as|after)\b/i,
	/\b(?:once|when|as soon as|after)\b.*\bi(?:['’]ll| will)\b/i,
	/(?:^|, | y )(?:ahora )?(?:(?:estoy|sigo|quedo|me quedo) (?:esperando|a la espera de)|esperando|a la espera de|espero a|esperaré)(?![\p{L}])/iu,
	/(?<![\p{L}])(?:avisaré|informaré|responderé|continuaré|seguiré|entregaré|daré|resumiré|diré|te aviso|te informo|te digo)(?![\p{L}]).*(?<![\p{L}])(?:cuando|en cuanto|una vez)(?![\p{L}])/iu,
	/(?<![\p{L}])(?:cuando|en cuanto|una vez)(?![\p{L}]).*(?<![\p{L}])(?:avisaré|informaré|responderé|continuaré|seguiré|entregaré|daré|resumiré|diré|te aviso|te informo|te digo)(?![\p{L}])/iu,
];

/** Said along with it, and no work either: what it started and that it goes on. */
const STARTED = [
	/^(?:ok(?:ay)?|understood|entendido|de acuerdo|vale)[.!]?$/i,
	/^(?:i(?:['’]ve| have)? )?(?:just )?(?:launched|started|delegated|spawned|dispatched)\b/i,
	/^(?:ya )?(?:he |hemos |se ha )?(?:lanzado|arrancado|iniciado|delegado|encargado)(?![\p{L}])/iu,
	/\b(?:is|are)(?: still| now)? (?:running|working|in progress)\b/i,
	/(?<![\p{L}])(?:sigue|siguen|está|están)(?: aún| todavía)? (?:en marcha|en curso|en ejecución|trabajando|corriendo)(?![\p{L}])/iu,
];

/**
 * It waits for whoever reads it: that is an answer. Also when it waits for a permission, whoever gives it, and for what `tú` may do, by how
 * the verb ends: some waits for something else are then left as an answer, as before.
 */
const FOR_THE_READER = /\b(?:for|on|until|once|when|after|from|by) (?:your?|the user)\b|\b(?:approval|permission|confirmation|go-ahead)\b|(?<![\p{L}])(?:tu|tus|usted|usuario|aprobación|autorización|permiso|confirmación|(?:que|cuando) (?:me |lo |la )?\p{L}{3,}[ae]s|me (?:confirmes|digas|respondas|indiques)|confirmes|decidas|respondas)(?![\p{L}])/iu;

/** What may go before the wait in its own sentence. Anything else there may be what was found. */
const FILLER = /^(?:ok(?:ay)?|now|for now|so|then|meanwhile|entendido|vale|ahora|por ahora|de momento|mientras tanto|entonces|así que)$/i;

/** Whether the whole answer only says that it waits for something else. */
export function onlyWaits(answer: string): boolean {
	const text = answer.trim();
	if (text === "" || text.length > LONGEST || text.includes("?") || text.includes("```")) return false;
	const sentences = text.split(/(?<=[.!…;])\s+|\r?\n+/).map((one) => one.replace(/^[\s>*#_-]+|[\s*_]+$/g, "")).filter(Boolean);
	const waits = (one: string): boolean =>
		!FOR_THE_READER.test(one) &&
		WAITS.some((rule) => {
			const found = rule.exec(one);
			if (!found) return false;
			const before = one.slice(0, found.index).replace(/[\s,;:—-]+(?:and|y|so)?[\s,;:—-]*$/i, "").trim();
			return before === "" || FILLER.test(before) || [...STARTED, ...WAITS].some((other) => other.test(before));
		});
	return sentences.some(waits) && sentences.every((one) => waits(one) || STARTED.some((rule) => rule.test(one)));
}

export const ONLY_WAITS_NOTE = "it ended saying that it waits for something else, and delivered nothing: recorded as incomplete. What it waited for may have been left without anybody to collect it.";
