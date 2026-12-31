/**
 * What PODA learns from its record of delegations: how much each kind of run usually spends, which runs spent far more,
 * how each agent has done lately, and what auditors found in the work of others. Pure views over the record: nothing here
 * starts, moves or allows anything. The orchestrator is told, and decides.
 */
import { createHash } from "node:crypto";
import type { ArmarioRecord } from "./armario.js";
import { readPodaReadSizes, summarizeReadSizes, type PodaReadSize } from "./read-sizes.js";
import { outcomeOf, type PodaAuditSeverity, type PodaAuditVerdict, type PodaDelegationLabel, type PodaDelegationRecord, type PodaRunOutcome, type PodaShadowChoice } from "./delegations.js";
import { accountWork } from "./token-accounting.js";

export { readPodaDelegations } from "./delegations.js";

/** A run that spent this many times what its kind usually spends is pinched. */
export const OVERCONSUMED_RATIO = 3;
/** Below this, a run spent too little to be worth a word, whatever its ratio. */
const OVERCONSUMED_FLOOR_TOKENS = 50_000;
/** Runs of a kind needed before what is usual means anything. */
const MIN_SAMPLES = 5;
/** The last runs of a kind that say what is usual now: models and prompts change. */
const USUAL_WINDOW = 60;
/** How far back "lately" goes. */
export const LATELY_DAYS = 30;
/** Evidence older than this weighs half. */
const HALF_LIFE_DAYS = 15;
/** An audit is about the last work done in the same screen within this time. */
export const AUDIT_LINK_MS = 6 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** The role of a slot: `work-1` is `work`. */
export function roleOf(slot: string): string {
	return slot.replace(/-\d+$/, "").toLowerCase();
}

/** Tokens of work a run did (new input, cache written, output with reasoning), or null when its CLI did not say. */
export function spentBy(record: Pick<PodaDelegationRecord, "tokens" | "accounting">): number | null {
	if (record.accounting) return accountWork(record.accounting);
	const tokens = record.tokens;
	if (!tokens) return null;
	const known = [tokens.input ?? null, tokens.output ?? null].filter((value): value is number => value !== null);
	if (known.length === 0) return null;
	// One part missing and the other zero says nothing was measured, never a zero spend.
	if (known.length === 1 && known[0] === 0) return null;
	return known.reduce((sum, value) => sum + value, 0);
}

/** How its numbers were measured: 0 for old records, the accounting version for new ones. */
export const measureVersion = (record: Pick<PodaDelegationRecord, "accounting">): number => record.accounting?.version ?? 0;

export function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The value that a part of the others does not pass: 0.25 is the first quarter. */
export function quantile(values: readonly number[], part: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (sorted.length - 1) * part;
	const below = Math.floor(at);
	return sorted[below]! + (sorted[Math.min(below + 1, sorted.length - 1)]! - sorted[below]!) * (at - below);
}

export const ranSlotOf = (record: PodaDelegationRecord): string | null => record.ranSlot ?? record.slot;

/** The CLI and model that did a run: another one in the same slot is another agent. */
export const profileOf = (record: PodaDelegationRecord): string => `${record.harness ?? ""}:${record.model ?? ""}`;
/** What a run with an earlier CLI or model of its slot says of the one there now, for the shadow choice. */
const OTHER_PROFILE_WEIGHT = 0.25;

/**
 * What a run of this role on this CLI usually spends, from the last runs that went well; null while there are too few. Each
 * CLI counts tokens its own way, so runs are only compared with runs of the same CLI.
 */
export function usualSpend(history: readonly PodaDelegationRecord[], role: string, harness: string, version?: number): number | null {
	const samples: number[] = [];
	let target = version;
	for (let index = history.length - 1; index >= 0 && samples.length < USUAL_WINDOW; index--) {
		const record = history[index]!;
		const slot = ranSlotOf(record);
		if (record.kind !== "run" || outcomeOf(record) !== "finished" || !slot || roleOf(slot) !== role || record.harness !== harness) continue;
		const spent = spentBy(record);
		if (spent === null || spent <= 0) continue;
		// Old records and new ones measure differently: each run is only compared with its own measure version.
		const measured = measureVersion(record);
		if (target === undefined) target = measured;
		if (measured !== target) continue;
		samples.push(spent);
	}
	return samples.length >= MIN_SAMPLES ? median(samples) : null;
}

/** How many times what is usual a run spent, when that is enough to say so; else null. */
export function overconsumption(spent: number | null, usual: number | null): number | null {
	if (spent === null || usual === null || usual <= 0 || spent < OVERCONSUMED_FLOOR_TOKENS) return null;
	const ratio = spent / usual;
	return ratio >= OVERCONSUMED_RATIO ? ratio : null;
}

const SEVERITY_WORDS = "critical|high|medium|low|cr[ií]tic[oa]s?|alt[oa]s?|medi[oa]s?|baj[oa]s?|leves?|graves?";
const SEVERITY_START = new RegExp(
	`^(?:(?:defecto|hallazgo|problema|fallo)\\s+(?:de\\s+)?)?(?:\\*\\*)?(${SEVERITY_WORDS})(?:\\*\\*)?(?=$|[\\s:*|·•—–.()\\]])`,
	"iu",
);
/** What comes before the severity on a line: quotes, headings, bullets, emoji, a list number. Not a bare count: "0 high" says none. */
const LEAD = /^(?:[\s>#|*•·\-–—_`[\]()\uFE0F]|\p{Extended_Pictographic}|\d+[.)](?=\s))*/u;
const NOTHING = /^(?:\*\*)?\s*(?:none|n\/a|0|nothing|ninguno|ninguna|nada|-)?\s*(?:\*\*)?\s*\.?$/i;
const LABEL = /^(?:severity|gravedad|severidad)\s*[:=]?\s*/i;
const HINT_HEAD = new RegExp(
	`^(?:(?:defecto|hallazgo|problema|fallo)\\s+(?:de\\s+)?)?(?:\\*\\*)?(?:${SEVERITY_WORDS})(?:\\*\\*)?(?:\\s*(?:[:—–|·•]|-(?=\\s))|\\s*\\.(?:\\*\\*)?(?=\\s|$)|\\s*$)`,
	"iu",
);
const HINT_TAIL = new RegExp(`(?:[:—–|·(]|-(?=\\s)|\\b(?:gravedad|severidad|severity)\\s*[:=]?)\\s*(?:\\*\\*)?(?:${SEVERITY_WORDS})(?:\\*\\*)?\\s*[.)]*\\s*$`, "imu");
const HINT_LABEL = new RegExp(`(?:gravedad|severidad|severity)\\s*[:=]\\s*(?:\\*\\*)?(?:${SEVERITY_WORDS})(?:\\*\\*)?(?![\\p{L}])`, "iu");
/** As whole words: "follows" and `remediations.ts` name no severity. */
const HINT_WORD = new RegExp(`(?<![\\p{L}\\d_])(?:${SEVERITY_WORDS}|p[0-3]|gravedad|severidad|severity|prioridad|priority)(?![\\p{L}\\d_])`, "iu");

type AnySeverity = keyof PodaAuditSeverity | "low";
const severityOfWord = (word: string): AnySeverity => {
	const lower = word.toLowerCase();
	if (/^cr/.test(lower)) return "critical";
	if (/^med/.test(lower)) return "medium";
	if (/^(?:low|baj|leve)/.test(lower)) return "low";
	return "high";
};

interface ParsedSeverity {
	readonly severity: AnySeverity;
	readonly rest: string;
	readonly separator: boolean;
	readonly labelled: boolean;
	/** A count written as "High (2)" or "| High | 2 |"; null when the line carries no count. */
	readonly count: number | null;
	readonly tableCount: boolean;
}

const prioritySeverity = (digit: string): AnySeverity => (Number(digit) <= 1 ? "high" : Number(digit) === 2 ? "medium" : "low");
const PRIORITY_START = /^(?:(?:priority|prioridad|prio)\s*[:=]?\s*)?\[?p([0-3])\]?(?=\s|[:—–|·•\-]|$)/i;

/** One shape for every severity line: content, "none", a positive or zero count, or a heading with neither. */
function parseSeverityLine(line: string): ParsedSeverity | null {
	let lead = line.replace(LEAD, "");
	let priority: AnySeverity | null = null;
	let labelled = false;
	const priorityMatch = PRIORITY_START.exec(lead);
	if (priorityMatch) {
		priority = prioritySeverity(priorityMatch[1]!);
		labelled = /^(?:priority|prioridad|prio)/i.test(priorityMatch[0]);
		lead = lead.slice(priorityMatch[0].length).replace(/^\s*(?:[:—–|·•\-]\s*)?/, "");
	}
	labelled = labelled || LABEL.test(lead);
	const start = lead.replace(LABEL, "");
	const match = SEVERITY_START.exec(start);
	if (!match) {
		if (!priority) return null;
		const rest = start.replace(/^\s*\*\*/, "").trim();
		if (!rest) return null;
		return { severity: priority, rest, separator: true, labelled: true, count: null, tableCount: false };
	}
	const severity = severityOfWord(match[1]!);
	let rest = start.slice(match[0].length).replace(/^\s*\*\*/, "").replace(/^\s+/, "");
	const countMatch = /^\(\s*(\d+)\s*\)/.exec(rest);
	if (countMatch) {
		const after = rest.slice(countMatch[0].length).replace(/^\s*\*\*/, "").replace(/^(?:[:—–|·•]|-(?=\s)|\.(?=\s|$))\s*/, "").replace(/^\*\*/, "").trim();
		return { severity, rest: after, separator: true, labelled, count: Number(countMatch[1]), tableCount: false };
	}
	if (rest.startsWith("|")) {
		const after = rest.slice(1).trimStart();
		const num = /^(\d+)\s*\|?\s*$/.exec(after);
		if (num) return { severity, rest: after, separator: true, labelled, count: Number(num[1]), tableCount: true };
		return { severity, rest: after.trim(), separator: true, labelled, count: null, tableCount: false };
	}
	let separator = false;
	const sep = /^(?:[:—–·•](?:\*\*)?|-(?=\s)|\.(?:\*\*)?(?=\s|$))/.exec(rest);
	if (sep) {
		separator = true;
		rest = rest.slice(sep[0].length);
	} else if (rest.startsWith("]") || rest.startsWith(")")) {
		separator = true;
		rest = rest.slice(1);
	} else if (rest.trim() !== "") {
		// "High-level summary", "Medium confidence": the word is not giving a severity.
		return null;
	}
	rest = rest.replace(/^\s*\*\*/, "").trim();
	return { severity, rest, separator, labelled, count: null, tableCount: false };
}

/** File references cited by a line: a path with an extension and, optionally, a line or range. */
// It starts where a path can start, and not again from each of its letters: a long word without a dot is read once.
const CITED_FILE = /(?<![A-Za-z0-9_.\\/-])[\\/]*[A-Za-z0-9_.-]+(?:[\\/]+[A-Za-z0-9_.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+(?:-\d+)?)?/g;
const pathKey = (value: string): string => value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

function citedFiles(line: string): string[] {
	const found = new Set<string>();
	for (const match of line.matchAll(CITED_FILE)) {
		const path = match[0].replace(/:\d+(?:-\d+)?$/, "").replace(/^[\\/]+/, "");
		if (path) found.add(pathKey(path));
	}
	return [...found];
}

interface DefectEntry {
	/** Normalized files the line cites. */
	readonly files: readonly string[];
	readonly severity: keyof PodaAuditSeverity;
	/** Stable fingerprint of the defect without keeping its text in the record. */
	readonly key: string;
}

function defectEntries(text: string): DefectEntry[] {
	const found: DefectEntry[] = [];
	for (const line of text.split(/\r?\n/)) {
		const parsed = parseSeverityLine(line);
		if (!parsed || parsed.severity === "low") continue;
		const { separator, labelled, rest, count } = parsed;
		// A bare word is a heading, unless it was given as the severity of the line.
		if (!separator && !labelled) continue;
		if (count !== null) {
			// "| Critical | 2 |" and "High (1)" are counts, whose problems are on their own lines.
			if (parsed.tableCount || count <= 0 || rest === "") continue;
		}
		if (separator && NOTHING.test(rest)) continue;
		const severity = parsed.severity;
		const files = citedFiles(line);
		const key = createHash("sha256").update(`${severity}\0${files.join(",")}\0${rest.replace(/\s+/g, " ").trim().toLowerCase()}`).digest("hex").slice(0, 12);
		found.push({ files, severity, key });
	}
	return found;
}

/** Files kept of an audit: enough to see later whether they changed. */
const MAX_CITED = 20;

/** How serious the problems of an audit are and the files they cite, for the record. */
export function defectsSeen(text: string): { readonly severity: PodaAuditSeverity; readonly cited: readonly string[]; readonly keys: readonly string[] } {
	const severity = { critical: 0, high: 0, medium: 0 };
	const cited = new Set<string>();
	const entries = defectEntries(text);
	for (const entry of entries) {
		severity[entry.severity] += 1;
		for (const file of entry.files) if (cited.size < MAX_CITED) cited.add(file);
	}
	return { severity, cited: [...cited], keys: entries.map((entry) => entry.key) };
}

/**
 * The problems an auditor reported, counted from lines that start with their severity followed by what it is: "- **High —
 * …", "1. Critical: …", "| MEDIUM | …", "[P1] High: …", "**Severity: High**". Low ones and nits do not count, and neither do
 * "High: none", a heading such as "## Critical (0)" or "Medium confidence".
 */
export function countDefects(text: string): number {
	return defectEntries(text).length;
}

/** A line that says outright that nothing was found: "No serious problems found.", "Sin hallazgos", "Verdict: no issues". */
const CLEAN = new RegExp(
	"^(?:(?:verdict|result|conclusion|veredicto|resultado|conclusión)\\W+)?(?:" +
		"(?:(?:i |we )?(?:found )?(?:no|zero|0)|(?:i |we )?(?:did not|didn['’]t) (?:find|see) any) (?:(?:new|remaining|serious|significant|critical|high|medium|blocking|actionable|or|and)[ ,/-]+)*(?:problems?|issues?|defects?|findings?|bugs?|errors?)(?: (?:were )?(?:found|identified|detected|remain))?" +
		"|(?:sin|no (?:hay|encontré|encontramos|detecté|veo|se encontraron|se detectaron)|ningún) (?:nuevos? |ningún )?(?:problemas?|defectos?|hallazgos?|errores|error|incidencias?)(?: (?:nuevos?|graves?|pendientes?|encontrados?))*" +
		")\\s*(?:\\*\\*)?(?:[.,;:!)]|$)",
	"iu",
);
/** Something that the auditor says it did not look at: then nothing found is not evidence. */
const UNSEEN = new RegExp(
	"(?<!\\p{L})(?:unable to|unread|unreviewed|unchecked|untested|skipped|omitted|no (?:pude|pudimos|se pud(?:o|ieron))|sin acceso a|omit(?:í|i|ió|io|imos|id[oa]s?)|me salt[ée]" +
		// "left b.ts out", "dejé b.ts fuera": a few words may come between leaving and out/outside.
		"|(?<!\\p{L})(?:left|dej\\p{L}*)(?:\\s+[^\\s,;:!?]+){0,4}\\s+(?:out|fuera)(?!\\p{L})" +
		// A denial and the verb of looking, with what a language puts between them: "no se ha revisado", "was not fully read". A bare
		// "cannot" is of the code: "a revoked permission cannot be used".
		"|(?:not|never|cannot|without|\\p{L}+n['’]t) (?:(?:yet|been|fully|be|being|have|able|to|completely|all|get to|got to|have time to|had time to|finish|finished|manage to|managed to) ){0,4}(?:review|check|verif|read|see|inspect|examin|cover|audit|look|test|run|open|access)\\p{L}*" +
		"|(?:i|we|(?:could|did|was|were|has|have)) ?(?:not|n['’]t|could not|couldn['’]t|did not|didn['’]t) (?:(?:been|be|fully|able|to) ){0,3}(?:run|execut|test|open|access)\\p{L}*" +
		"|(?:ran|run|running) out of time|(?:no|without|lack of) time (?:to|for) (?:review|check|verif|read|see|inspect|examin|cover|audit|look|test|run|open|access)\\p{L}*" +
		"|(?:no|nunca|sin) (?:(?:se|me|lo|la|los|las|he|hemos|ha|han|fue|fueron|están?|haber|podido|poder|puedo|pude|pudimos|llegué a|llegamos a|alcancé a|alcanzamos a|logré|logramos|terminé de|terminamos de|tuve tiempo de|tuvimos tiempo de|tuve tiempo para|tuvimos tiempo para|me dio tiempo a|me dio tiempo de|nos dio tiempo a|nos dio tiempo de|dio tiempo a|dio tiempo de|todavía|aún) ){0,4}(?:le(?:[íi]|er|y[óe])|revis|verifi[cq]|compr(?:ob|ueb)|inspeccion|examin|mir(?:é|ó|ad|amos|ar)|audit|ejecut(?:é|ad|amos|ar)|ver(?:lo|la|los|las)?|prob(?:ar|é|ó|amos|ado))\\p{L}*" +
		"|(?:qued[oó]|queda(?:n|ron)?|sigu[ei](?:e|en)?|est[aá](?:n)?)\\s+(?:\\p{L}+\\s+){0,3}pendiente(?:s)?|falta(?:n|ba|ron)?\\s+(?:por\\s+)?(?:leer|revisar|verificar|comprobar|inspeccionar|examinar|mirar|auditar|ver|probar)\\p{L}*|pendiente(?:s)?\\s+(?:de\\s+)?(?:leer|revisar|verificar|comprobar|inspeccionar|examinar|mirar|auditar|ver|probar)\\p{L}*)(?!\\p{L})",
	"iu",
);

/** A finding the parser did not understand: "Medium issue: …", "high severity bug", "Hallazgo: …", "Hay un problema grave". */
const FINDING_NOUN = "(?:issues?|problems?|bugs?|defects?|findings?|vulnerabilit(?:y|ies)|risks?|problemas?|defectos?|hallazgos?|fallos?|errores?|vulnerabilidad(?:es)?|riesgos?)";
const SEVERITY_WORD_ANY = "(?:critical|high|medium|low|cr[ií]tic[oa]s?|alt[oa]s?|medi[oa]s?|baj[oa]s?|leves?|graves?|sever[oa]s?|p[0-3])";
const UNPARSED_FINDING = new RegExp(
	`(?<!\\p{L})(?:${SEVERITY_WORD_ANY})(?:\\s+(?:severity|prioridad|gravedad))?\\s+${FINDING_NOUN}(?!\\p{L})` +
		`|(?<!\\p{L})${FINDING_NOUN}\\s+(?:(?:is|are|es|son|de)\\s+)?(?:${SEVERITY_WORD_ANY}|severity)(?!\\p{L})` +
		`|^(?:${FINDING_NOUN})\\s*[:—–]` +
		`|(?<!\\p{L})(?:severity|gravedad|severidad|prioridad|priority)\\s+(?:is|es)\\s+${SEVERITY_WORD_ANY}(?!\\p{L})`,
	"iu",
);

/** A line that names a severity like a finding even when the parser did not understand its shape. */
function unreadFinding(text: string): boolean {
	if (HINT_LABEL.test(text)) return true;
	for (const line of text.split(/\r?\n/)) {
		const parsed = parseSeverityLine(line);
		if (parsed) {
			if (parsed.count !== null) {
				if (parsed.count > 0) return true;
				continue;
			}
			if (parsed.labelled && (parsed.rest === "" || !NOTHING.test(parsed.rest))) return true;
			if (parsed.separator && !NOTHING.test(parsed.rest)) return true;
			continue;
		}
		const lead = line.replace(LEAD, "").replace(/^\[?p\d\]?\s*/i, "").replace(LABEL, "");
		const head = HINT_HEAD.exec(lead);
		if (head) {
			const rest = lead.slice(head[0].length);
			if (!NOTHING.test(rest) && !/^\s*\d+\s*\|?\s*$/.test(rest)) return true;
		}
		if (HINT_TAIL.test(line)) return true;
		// A finding shape (severity or priority plus a cited file) that the parser did not understand is still a finding.
		if (citedFiles(line).length > 0 && HINT_WORD.test(line)) return true;
		// A finding the parser did not understand, with or without a cited file: "Medium issue: …", "Hallazgo: …".
		const finding = UNPARSED_FINDING.exec(lead);
		if (finding) {
			const before = lead.slice(0, finding.index);
			const rest = lead.slice(finding.index + finding[0].length).replace(/^[\s:—–|-]+/, "");
			const negated = /(?<!\p{L})(?:no|sin|ning[uú]n\p{L}*|ninguna|ningunos|ningunas|zero|0|not|without|nunca)(?!\p{L})\s+(?:(?:\p{L}+\s+){0,3}|(?:(?:critical|high|medium|low|serious|cr[ií]tic[oa]s?|alt[oa]s?|medi[oa]s?|baj[oa]s?|graves?|leves?|or|and|nor|o|y|ni)[\s,/]+){0,8})$/iu.test(before);
			// Empty or a full stop after the finding does not undo it: only an explicit none does.
			const saysNone = /^(?:none|ninguno|ninguna|nada|n\/a|0)(?![\p{L}\d_])/iu.test(rest);
			if (!negated && !saysNone) return true;
		}
	}
	return false;
}

/**
 * A verdict that says outright the work is not fit, that it is only with something else, or that the review did not end: it cannot be
 * clean whatever else it says. A word of approval is taken by its root, so gender and number do not matter.
 */
const APPROVES = "(?:apt[oa]s?|aprobad[oa]s?|aceptad[oa]s?|aceptables?|publicables?|listos?|fit|ready|acceptable|accepted|approved)";
const UNFINISHED = "(?:inconclus\\p{L}*|incomplet[oa]s?|parcial(?:es)?|pendientes?|aplazad[oa]s?|a\\s+medias|sin\\s+(?:terminar|acabar|concluir)|incomplete|partial|unfinished|pending|withheld|deferred)";
const REVIEW_NOUN = "(?:revisi[oó]n|auditor[ií]a|review|audit|veredicto|verdict)";
/** A denial, with what may stand between it and what it denies. */
const DENIED = "(?:no|not|cannot|\\p{L}{1,8}n['’]t)\\s+(?:(?:es|est[aá]n?|ha|he|hemos|sido|fue|queda|quedó|se|lo|la|puede|puedo|considera(?:r|rse)?|is|was|be|been|yet|fully|aún|todavía|del\\s+todo)\\s+){0,4}";
const ENDED = "(?:complet[oa]s?|completad[oa]s?|terminad[oa]s?|acabad[oa]s?|finalizad[oa]s?|concluid[oa]s?|completed?|finish(?:ed)?|concluded|done|over)";
/** What an approval waits for or leaves out. "With no findings" is neither. */
const ON_CONDITION = "(?:(?:con|with)(?!\\s+(?:no|cero|zero|0)(?![\\p{L}\\d]))|pero|but|salvo|except|si|if|s[oó]lo|only|cuando|when|once|unless|a\\s+condici[oó]n|siempre\\s+que|provided|pending|pendientes?|subject|sujet[oa]s?|condicionad[oa]s?|condicionalmente)";
const NEGATIVE_VERDICT = new RegExp(
	`(?<!\\p{L})(?:${DENIED}(?:${APPROVES}|list[oa]s?|concluyentes?|conclusive|aprobar(?:lo|la|los|las|se)?|apruebo|aprobamos|approve)|unfit|rechazad[oa]s?|rejected|${APPROVES}[\\s,;:(*_—–-]+${ON_CONDITION}` +
		`|${REVIEW_NOUN}(?:\\s+final)?[\\s:*_—–-]+(?:(?:est[aá]|es|queda|quedó|is|was|remains)\\s+)?(?:${UNFINISHED}|${DENIED}${ENDED})|${UNFINISHED}\\s+${REVIEW_NOUN}` +
		`|${DENIED}${ENDED}\\s+(?:\\p{L}+\\s+){0,2}${REVIEW_NOUN}|(?:sin|no)\\s+(?:veredicto|verdict))(?!\\p{L})`,
	"iu",
);

const ENDS_REVIEW = "(?:complet|termin|acab|finaliz|conclu|finish|end)\\p{L}*";
/** That nothing was found, or that nothing was touched: these deny nothing of the review itself. */
const NOTHING_AMISS = new RegExp(
	`(?<!\\p{L})(?:no|not|sin|without|zero|cero|0|ni|ning[uú]n\\p{L}*|\\p{L}{1,8}n['’]t)\\s+(?:(?!${REVIEW_NOUN}|${ENDS_REVIEW}|(?:que|that|segur[oa]|sure|certain|certeza|acceso|access|tiempo|time|dej\\p{L}*|permit\\p{L}*|let)(?!\\p{L}))\\p{L}+[\\s,/]+){0,6}?` +
		`(?:${FINDING_NOUN}|incidencias?|incidentes?|incidents?|anomal\\p{L}+|dudas?|doubts?|concerns?|comentarios|comments|observaciones|objeciones|bloqueos?|blockers?|reparos|regresiones|regressions?|reservas?|reservations?|condiciones|conditions?|nada|nothing|anything|(?:modif|cambi|chang|edit|escrib|escrit|toc|toqu|touch|writ|wrote|commit|public|instal)\\p{L}*)(?!\\p{L})`,
	"giu",
);
const DENIES_IT = "(?:no|not|sin|without|never|nunca|cannot|\\p{L}{1,8}n['’]t|falt\\p{L}*|qued\\p{L}*\\s+por)";
/** A sentence that denies something of the review: "no se completó la auditoría", "review could not be completed". */
const DENIES_REVIEW = new RegExp(
	// What comes after "que" or an article is of the code: "la revisión confirma que el error no vuelve".
	`(?<!\\p{L})(?:${REVIEW_NOUN}(?:[\\s,:*_()-]+(?!(?:que|that|el|la|los|las|the)(?!\\p{L}))\\p{L}+){0,5}?[\\s,:*_()-]+${DENIES_IT}|${REVIEW_NOUN}(?:[\\s,:*_()-]+\\p{L}+){0,12}?[\\s,:*_()-]+${DENIES_IT}(?:\\s+\\p{L}+){0,3}?\\s+${ENDS_REVIEW}|${DENIES_IT}(?:[\\s,:*_()-]+\\p{L}+){0,4}?[\\s,:*_()-]+${REVIEW_NOUN})(?!\\p{L})`,
	"iu",
);
const reviewDenied = (text: string): boolean => text.split(/[.;\r\n]+/).some((sentence) => DENIES_REVIEW.test(sentence.replace(NOTHING_AMISS, "·")));

const CUT_SHORT = "(?:interrump\\p{L}*|interrupted|abort\\p{L}*|cancelad[oa]|cancell?ed|stopped|cut\\s+short|preliminar(?:y|es)?|provisional|a\\s+medio\\s+hacer)";
const MORE_TO_KNOW = "(?:informaci[oó]n|datos|contexto|evidencias?|information|data|evidence|context)";
/** It was cut short, saw only a part, asks for more, or ends against the work, said without denying anything. */
const LEFT_OPEN = new RegExp(
	`(?<!\\p{L})(?:${REVIEW_NOUN}(?:[\\s:*_-]+\\p{L}+){0,2}?[\\s:*_-]+${CUT_SHORT}|${CUT_SHORT}\\s+${REVIEW_NOUN}|(?:sin|no|without)\\s+(?:tiempo|contexto|time|context)|out\\s+of\\s+(?:time|context|tokens)` +
		`|(?:s[oó]lo|[uú]nicamente|only|just)\\s+(?:(?:\\p{L}+\\s+){0,2}?(?:half|part|some|mitad|parte|algun[oa]s)|(?:he\\s+)?(?:revis|mir|le[ií]|review|read|check)\\p{L}*)` +
		`|(?:veredicto|verdict|resultado|result)[\\s:*_-]+(?:fail\\p{L}*|falla\\p{L}*|negativ[oa]|negative)` +
		`|(?:no|not|n['’]t)\\s+(?:recomiendo|recomendamos|recommend(?:ed)?)(?!\\s+(?:ning[uú]n\\p{L}*|m[aá]s|otros?|cambios|any|further|more|changes))` +
		`|(?:requier\\p{L}*|necesit\\p{L}*|needs?|requires?|requests?)\\s+(?:(?:m[aá]s|more|further)\\s+)?(?:cambios|arreglos|correcciones|trabajo|changes|work|fixes)|changes\\s+(?:requested|needed|required)` +
		`|(?:necesit\\p{L}*|falt\\p{L}*|needs?)\\s+(?:m[aá]s|more)\\s+${MORE_TO_KNOW}|(?:insufficient|not\\s+enough)\\s+${MORE_TO_KNOW}|${MORE_TO_KNOW}\\s+insuficientes?|(?:no\\s+(?:tengo|tenemos|hay)|sin)\\s+${MORE_TO_KNOW}\\s+suficientes?` +
		`|(?:cannot|can['’]t|unable\\s+to|not\\s+able\\s+to|no\\s+(?:puedo|podemos|pude|es\\s+posible))\\s+(?:confirm|guarantee|garantiz|asegur|conclu|determin|establish|afirm)\\p{L}*)(?!\\p{L})` +
		`|^[^\\p{L}\\n]*(?:bloquead[oa]|blocked)[^\\p{L}\\n]*$`,
	"imu",
);
const COUNTED: Readonly<Record<string, number>> = { un: 1, uno: 1, una: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4, cinco: 5, five: 5, seis: 6, six: 6, siete: 7, seven: 7, ocho: 8, eight: 8, nueve: 9, nine: 9, diez: 10, ten: 10, once: 11, eleven: 11, doce: 12, twelve: 12 };
const A_NUMBER = `(\\d{1,4}|${Object.keys(COUNTED).join("|")})`;
const LOOKED = "(?:revis|review|audit|le[ií]|read|check|mir|inspec|examin|cubr|cover|analiz|analy[sz]|comprob|verific|verifi)\\p{L}*";
/** "Revisé 3 de 7", "reviewed three of the seven files", "3/7 archivos". Of what the code does, "the parser accepts 3 of 7", it is not. */
const SHARE = new RegExp(`(?:^[^\\p{L}\\d\\n]*|(?<!\\p{L})${LOOKED}[\\s:*_(-]+(?:(?!(?:que|that)(?!\\p{L}))\\p{L}+[\\s:*_(-]+){0,3}?)${A_NUMBER}\\s*(?:\\/|\\s(?:de|of|out\\s+of)\\s)\\s*(?:(?:los|las|the)\\s+)?${A_NUMBER}(?![\\p{L}\\d])`, "gimu");
const PERCENT = new RegExp(`(?<!\\p{L})${LOOKED}[\\s:*_(-]+(?:\\p{L}+\\s+){0,3}?\\d{1,2}(?:[.,]\\d+)?\\s*%`, "iu");
const ONLY_SO_MANY = new RegExp(`(?<!\\p{L})(?:s[oó]lo|[uú]nicamente|only|just)\\s+(?:\\p{L}+\\s+){0,2}?${A_NUMBER}\\s+(?:\\p{L}+\\s+){0,3}?${LOOKED}`, "iu");
const sawSome = (text: string): boolean => {
	const value = (word: string): number => COUNTED[word.toLowerCase()] ?? Number(word);
	return PERCENT.test(text) || ONLY_SO_MANY.test(text) || [...text.matchAll(SHARE)].some((match) => value(match[1]!) < value(match[2]!));
};

/** That there is nothing to do: "no se requieren cambios", "no changes required". It takes nothing from the verdict. */
const NOTHING_TO_DO = /(?<!\p{L})(?:no|not|sin|without|\p{L}{1,8}n['’]t)\s+(?:(?:se|hace|hacen|recomiendo|recomendamos|recommend|propongo|further|more|additional|any|m[aá]s|requier\p{L}*|necesit\p{L}*|falta|need\p{L}*|requir\p{L}*|other|otros?|ning[uú]n\p{L}*)\s+){0,4}(?:cambios?|arreglos?|correcci[oó]n(?:es)?|acci[oó]n(?:es)?|changes?|fix(?:es)?|actions?|work)(?:\s+(?:is|are|was|were))?(?:\s+(?:needed|required|requested|necessary|necesari[oa]s?))?(?!\p{L})/giu;
/** How a review is said to have gone well. Any other state of it is not known to be good. */
const WENT_WELL = /^(?:complet|termin|acab|finaliz|conclu|finish|end|aprob|approv|pass|pas[oó]|super|cerr|clos|realiz|hech|solicit|request|confirm|encontr|detect|hall|observ|identific|cubri|cover|review|revis|verific|comprob|report|perform|conduct|resultado|result|estado|need|indeed|merec)/iu;
const A_STATE = "(?:se\\s+(?:ha\\s+|han\\s+)?(\\p{L}+)|(\\p{L}+(?:[ai]d[oa]s?|ó|ed)))";
// Of this review: "el código registra la auditoría bloqueada" is of the code, so few words may come before.
const OPENS_WITH = "^[^\\p{L}]*(?:\\p{L}+[^\\p{L}]+){0,3}?";
const STATE_AFTER = new RegExp(`${OPENS_WITH}${REVIEW_NOUN}[\\s:*_—–-]+(?:(?!(?:de|del|of|que|that|by|por|para|for)(?!\\p{L}))\\p{L}+\\s+){0,2}?${A_STATE}(?!\\p{L})`, "giu");
const STATE_BEFORE = new RegExp(`${OPENS_WITH}${A_STATE}\\s+(?:(?:la|el|the|esta|este|this|mi|my)\\s+)?${REVIEW_NOUN}(?!\\p{L})`, "giu");
/** The auditor denying something of their own, besides having found or touched nothing: "no doy el visto bueno", "I would not merge". */
const I_DENY = new RegExp(
	"(?<!\\p{L})(?:(?:no|nunca|tampoco|ni)\\s+(?:(?:me|lo|la|los|las|le|les|nos|te|se)\\s+)*(?!(?:s[oó]lo|todo|como|cuando|cambio|mismo|dio|hizo|hubo|pudo|tuvo|vino|puso|quiso|supo|estuvo|dijo|trajo|otro|tanto|uno|cero|(?:encontr|detect|hall|observ|identific|apreci|modifi|cambi|to[cq]|edit|escrib|cre[eé])\\p{L}*)(?!\\p{L}))(?:he|hemos|puedo|pude|tuve|supe|pudimos|\\p{L}+(?:o|oy|é|í|amos|emos|imos))" +
		"|(?:i|we)(?:['’]\\p{L}+)?\\s+(?:\\p{L}+\\s+){0,2}?(?:not|never|cannot|\\p{L}{1,8}n['’]t)(?!\\s+(?:find|found|identif|detect|spot|notice|chang|modif|touch|edit)))(?!\\p{L})",
	"iu",
);
/** Against delivering it, or that it is not right. Read from the text as it is written. */
const AGAINST_IT = new RegExp(
	"(?<!\\p{L})(?:(?:no|not|never|nunca|tampoco|cannot|\\p{L}{1,8}n['’]t)\\s+(?:\\p{L}+\\s+){0,3}?(?:merge|ship|release|deploy|land|publish|publicar\\p{L}*|publi(?:que|ques|quen|quemos|co|camos)|fusion(?:ar|es|en|e)\\p{L}*|integr(?:ar|es|en|e)\\p{L}*|desplegar\\p{L}*|despliegu\\p{L}*|entregar\\p{L}*|entregu\\p{L}*|visto\\s+bueno|luz\\s+verde|green\\s+light|sign\\s*-?off|correct[oa]?s?|funciona\\p{L}*|sirven?|works?|working|safe|segur[oa]s?|sure|certain|certeza|clar[oa]|clear|convencid[oa]|convinced|confident|confianza)" +
		"|desaconsej\\p{L}*|(?:advise|recommend|recommended|advised|vote)\\s+against|en\\s+contra\\s+de|unsure|uncertain)(?!\\p{L})",
	"iu",
);
/** Doubt, little care or a judgement against it, unless it is denied: "sin dudas", "no tengo reservas". */
const DOUBTS = /(?<!\p{L})(?:no\s+(?:me|nos)\s+\p{L}+|provisional\p{L}*|a\s+mitad|halfway|half\s+way|otra\s+(?:revisi[oó]n|vuelta|pasada)|another\s+(?:review|look|pass)|second\s+look|dud[ao]s?|dudos[oa]s?|doubts?|doubtful|concerns|reservas|reservations|rechazo|rechazamos|rechazar[ií]\p{L}*|(?:i|we)\s+(?:would\s+)?reject|opongo|oponemos|oppose|opposed|object\s+to|early|prematur\p{L}*|antes\s+de\s+(?:tiempo|(?:complet|termin|acab|conclu|finaliz)\p{L}*)|before\s+(?:complet|finish|conclud|the\s+end)\p{L}*|(?:s[oó]lo|[uú]nicamente|only|just)\s+(?:\p{L}+\s+){1,3}(?:revisar|mirar|leer|comprobar|verificar|auditar|review|check|read|audit)|(?:reviewed|checked|audited|revis[ée]|mir[ée]|le[ií]|comprob[ée])\s+(?:s[oó]lo|[uú]nicamente|only|just)|rehac\p{L}*|redo|mal|wrong|incorrect\p{L}*|rot[oa]s?|broken|rompen?|breaks?|por\s+encima|superficial\p{L}*|skim\p{L}*|convenc\p{L}*|(?:se\s+)?(?:agot|acab)\p{L}*\s+(?:el|la|los)\s+(?:tiempo|contexto|l[ií]mite|tokens?)|(?:time|context|tokens?)\s+ran\s+out|(?:time|token|context)\s+limit|quedan?\s+(?:\p{L}+\s+){0,3}?por|(?:hay|habr[ií]a)\s+que\s+(?:correg|arregl|cambi)\p{L}*|(?:must|should|needs?\s+to)\s+be\s+(?:fixed|changed|corrected|redone)|hold\s+(?:off|the\s+(?:release|merge))|conf[ií]o\s+poco|(?:low|little|poor)\s+confidence|(?:baja|poca|escasa)\s+confianza)(?!\p{L})/iu;
/** The auditor speaking of what they did, and the acts of a review. Any other thing they say of themselves is not known to be good. */
const FIRST_PERSON = /(?<!\p{L})(?:i|we|my|our|yo|me|mi|mis|nos|he|hemos|tuve|tengo|pude|puedo|hice|fui|puse|vi|veo|quise|estoy|(?!(?:qu|porqu|caf|as|aqu|ah|all)[éí](?!\p{L}))\p{L}{2,}(?:é|í|amos|emos))(?!\p{L})/iu;
const REVIEWS = /(?<!\p{L})(?:revis|le[ií]|comprob|comprueb|verifi|ejecut|prob|segu|sigo|contrast|confirm|compil|compar|termin|complet|recorr|anali[cz]|examin|inspec|mir|audit|encontr|detect|traz|trac|review|read|check|ran|run|test|follow|finish|walk|went|found|find|approv|aprueb|modif|toqu|toc|touch|chang)\p{L}*/iu;
/** A judgement of the work with no subject of the code: "needs another look", "es una primera pasada". Known to be good or not clean. */
const JUDGES = /^[^\p{L}]*(?:es|son|esto|hay|algo|necesita|conviene|parece|falta|something|needs?|seems?|treat|consider|there|(?:this|it|that)\s+(?:is|needs?|looks?|seems?|feels?|should|must|still|may|might|could))(?!\p{L})/iu;
const GOOD = /(?<!\p{L})(?:(?:correct|esperad|expect|good|funciona|cumple|match|complet|clean|limpi|aprob|approv)\p{L}*|bien|fine|works?|pasan?|pass(?:es|ed)?|apt[oa]s?|list[oa]s?|ready)(?!\p{L})/iu;
/** Whether something the auditor says of the review or of the work is not known to be good. What is not understood is not clean. */
const leavesDoubt = (text: string): boolean => {
	const states = (rule: RegExp, sentence: string): boolean => [...sentence.matchAll(rule)].some((match) => !WENT_WELL.test(match[1] ?? match[2] ?? ""));
	return text.split(/[;\r\n]+|(?<![.!?])[.!?]+(?=\s|$)/).some((sentence) => {
		const said = sentence.replace(NOTHING_AMISS, "·");
		return AGAINST_IT.test(sentence) || DOUBTS.test(said) || I_DENY.test(said) || (FIRST_PERSON.test(said) && !REVIEWS.test(said) && !GOOD.test(said) && !said.includes("·")) || (JUDGES.test(said) && !GOOD.test(said)) || states(STATE_AFTER, said) || states(STATE_BEFORE, said);
	});
};

/** Whether an audit is evidence that the work is right: no problem reported, said so in words, and nothing left unseen. */
export function saysClean(text: string): boolean {
	const judged = text.replace(NOTHING_TO_DO, "·");
	return countDefects(text) === 0 && !reviewDenied(judged) && !LEFT_OPEN.test(judged) && !leavesDoubt(judged) && !sawSome(text) && !unreadFinding(text) && !UNSEEN.test(text) && !NEGATIVE_VERDICT.test(text) && text.split(/\r?\n|(?<=[.!?])[ \t](?=\S)/).some((line) => CLEAN.test(line.replace(LEAD, "")));
}

/** An audit that says it could not be done, at the start of a line: a review may also speak of blocked audits. */
const BLOCKED = /^(?:(?:verdict|veredicto)\W+)?(?:the |la )?(?:auditoría|auditoria|revisión|audit|review)(?:\s+(?:está|queda|is|was))?\s+(?:bloqueada|blocked)(?!\p{L})/iu;
const NO_EVIDENCE = /evidencia suficiente para (?:emitir|dar|concluir)|(?:insufficient|not enough) evidence (?:to|for a) (?:verdict|give|reach|issue|conclude)/iu;
const saysBlocked = (text: string): boolean => NO_EVIDENCE.test(text) || text.split(/\r?\n/).some((line) => BLOCKED.test(line.replace(LEAD, "")));

/**
 * How an audit of changes ends when it reviewed all of them and found nothing. PODA asks for this line word by word and takes no other:
 * what a reviewer means with words of their own is a guess, and a guess does not verify work.
 */
export const AUDIT_COMPLETE = "Audit complete: everything reviewed, no problems found.";
/** "No other issues found": there was one, whatever shape it was told in. */
const BESIDES = new RegExp(`(?<!\\p{L})(?:no|not|sin|without|ning[uú]n\\p{L}*|\\p{L}{1,8}n['’]t)\\s+(?:\\p{L}+\\s+){0,2}?(?:other|others|further|additional|more|otr[oa]s?|m[aá]s)\\s+(?:${FINDING_NOUN})(?!\\p{L})`, "iu");
/** The text without that line, or null when it does not end with it. */
function declaredComplete(text: string): string | null {
	const lines = text.trimEnd().split(/\r?\n/);
	// Markdown may stress it. Quoted, listed or as code it may be what they were asked to say and do not: "I cannot write: > …".
	// A line with four spaces or a tab before it, or after a fence left open, is code too.
	const last = (lines.pop() ?? "").trimEnd().replace(/^ {1,3}(?=\S)/, "");
	if (lines.filter((line) => /^ {0,3}(?:```|~~~)/.test(line)).length % 2 === 1) return null;
	return ["", "*", "**", "***", "_", "__"].some((mark) => last === `${mark}${AUDIT_COMPLETE}${mark}`) ? lines.join("\n") : null;
}

/** Verdicts that say nothing of whether the work is right. */
const UNPROVEN: ReadonlySet<PodaAuditVerdict> = new Set<PodaAuditVerdict>(["partial", "inconclusive", "blocked"]);
/** Only an audit that reached a verdict counts as a review; a legacy record without one counts only when it says a result. */
export const isConclusiveAudit = (
	record: Pick<PodaDelegationRecord, "verdict" | "clean" | "defects" | "attributed" | "unattributed" | "orchestrator">,
): boolean => {
	if (record.verdict !== undefined) return !UNPROVEN.has(record.verdict);
	return (
		record.clean === true ||
		(record.defects ?? 0) > 0 ||
		Object.values(record.attributed ?? {}).some((count) => count > 0) ||
		(record.unattributed ?? 0) > 0 ||
		(record.orchestrator ?? 0) > 0
	);
};

/**
 * What came of an audit, for the record. `coverage` is how much of the changes PODA gave it, or null when it was not about
 * changes: of those only a block is said, because nothing else can be told. Only `clean` may verify work, and only the line that PODA
 * asked for, at the end, makes it so.
 */
export function auditVerdict(text: string, finished: boolean, coverage: "full" | "partial" | "none" | null): PodaAuditVerdict | null {
	if (countDefects(text) > 0) return coverage === null ? null : "defects";
	if (saysBlocked(text)) return "blocked";
	if (coverage === null) return null;
	const said = declaredComplete(text);
	// What comes before the line may still take it back.
	if (!finished || coverage === "none" || said === null || BESIDES.test(said) || !saysClean(`${said}\nNo problems found.`)) return "inconclusive";
	return coverage === "full" ? "clean" : "partial";
}

/** The screen of a delegation: its parent without the turn. */
export function screenOf(parent: string | null | undefined): string | null {
	if (!parent) return null;
	const cut = parent.lastIndexOf(":");
	return cut > 0 ? parent.slice(0, cut) : null;
}

/**
 * The work an audit started at `startedMs` is about, when that is clear: the run of an agent that could write, in this screen, that
 * ended lately and before the audit started. A request that names its run says which, whoever else is at work. Otherwise it must be the
 * only one since the last work that was audited, or the only one there of the slot that the request names, and nobody may have been
 * writing (`writerBusy`). Several, or one that did not leave an answer to review: nobody is blamed.
 */
export function auditedRun(history: readonly PodaDelegationRecord[], parent: string | null | undefined, startedMs: number, need = "", writerBusy = false): PodaDelegationRecord | null {
	const screen = screenOf(parent);
	if (!screen) return null;
	const inTime = (record: PodaDelegationRecord): boolean => {
		const at = Date.parse(record.at);
		// Work that ended after the audit started was not what it was asked to review.
		return record.kind === "run" && at <= startedMs && startedMs - at <= AUDIT_LINK_MS;
	};
	// One that failed or was stopped halfway may have written too: what is on disk may be its work, so it is one more to tell apart.
	const worked = history.filter((record) => inTime(record) && record.wrote === true && screenOf(record.parent) === screen && outcomeOf(record) !== "not_started");
	const answered = (record: PodaDelegationRecord): PodaDelegationRecord | null => (record.runId && ["finished", "incomplete"].includes(outcomeOf(record)) ? record : null);
	const lower = need.toLowerCase();
	const byId = worked.filter((record) => record.runId && lower.includes(record.runId.toLowerCase()));
	if (byId.length === 1) return answered(byId[0]!);
	if (byId.length > 1 || writerBusy) return null;
	// What an earlier audit reviewed was already judged, and what came before it was left behind. The work that ended while that audit
	// went on was not: its place is after the work reviewed, not after the audit.
	const judged = new Set(history.filter((record) => inTime(record) && record.audited).map((record) => record.audited));
	const candidates = worked.slice(worked.map((record) => Boolean(record.runId && judged.has(record.runId))).lastIndexOf(true) + 1);
	const named = candidates.filter((record) => {
		const slot = (ranSlotOf(record) ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "");
		return slot !== "" && new RegExp(`(^|[^a-z0-9-])${slot}($|[^a-z0-9-])`).test(lower);
	});
	if (named.length === 1) return answered(named[0]!);
	// The request names a run or an agent that is not among them: whatever it reviewed, it was not this work.
	if (named.length === 0 && /\bidu-\d{8,}|\b[a-z]+-\d+\b/i.test(need)) return null;
	return candidates.length === 1 ? answered(candidates[0]!) : null;
}

export const changesCited = (changed: readonly string[], cited: string): boolean =>
	changed.some((path) => {
		const have = pathKey(path);
		return have === cited || have.endsWith(`/${cited}`) || cited.endsWith(`/${have}`);
	});

export interface PodaAuditAttribution {
	/** Problems attributed to each run that changed a cited file. */
	readonly attributed: Readonly<Record<string, number>>;
	/** Fingerprints of the problems attributed to each run. */
	readonly attributedDefectKeys: Readonly<Record<string, readonly string[]>>;
	/** All reported problems' fingerprints, including unattributed ones. */
	readonly defectKeys: readonly string[];
	/** Problems in files that the orchestrator edited directly with the user's `/manos` permission. */
	readonly orchestrator: number;
	/** Problems that no run could be blamed for: several changed the file, none did, or no file was cited. */
	readonly unattributed: number;
	/** Slots of the runs an unattributed problem may belong to. */
	readonly slots: readonly string[];
}

/**
 * Attributes each problem an auditor reported to the run whose files it cites. A run id named in the request decides all of
 * them; otherwise a file cited must have been changed by exactly one candidate run (wrote in the same screen and lately), and
 * all the files of a problem must point to that same run. Anything else is counted as unattributed, never blamed. Records from
 * before change tracking fall back to `auditedRun`.
 */
export function attributeDefects(history: readonly PodaDelegationRecord[], parent: string | null | undefined, startedMs: number, need: string, text: string, writerBusy = false, shown?: readonly string[]): PodaAuditAttribution {
	const entries = defectEntries(text);
	if (entries.length === 0) return { attributed: {}, attributedDefectKeys: {}, defectKeys: [], orchestrator: 0, unattributed: 0, slots: [] };
	const screen = screenOf(parent);
	const shownSet = shown ? new Set(shown.map(pathKey)) : null;
	const candidates = !screen
		? []
		: history.filter((record) => {
				const at = Date.parse(record.at);
				if (!(record.kind === "run" && Boolean(record.runId) && record.wrote === true && screenOf(record.parent) === screen && at <= startedMs && startedMs - at <= AUDIT_LINK_MS && outcomeOf(record) !== "not_started")) return false;
				if (!shownSet) return true;
				// Among the audited: only runs whose changes were all inside the evidence the auditor really received.
				if (!Array.isArray(record.changed) || record.changed.length === 0) return false;
				if (!["finished", "incomplete"].includes(outcomeOf(record))) return false;
				return record.changed.every((path) => shownSet.has(pathKey(path)));
			});
	const slotsOf = (records: readonly PodaDelegationRecord[]): string[] =>
		[...new Set(records.flatMap((record) => {
			const slot = ranSlotOf(record);
			return slot ? [slot] : [];
		}))];
	const onlyUnattributed = (): PodaAuditAttribution => ({ attributed: {}, attributedDefectKeys: {}, defectKeys: entries.map((entry) => entry.key), orchestrator: 0, unattributed: entries.length, slots: slotsOf(candidates) });
	// A run id cited in the request decides all defects only when it names one unambiguous candidate of this screen.
	const lower = need.toLowerCase();
	const citedIds = new Set<string>();
	for (const match of lower.matchAll(/\bidu-[a-z0-9]+(?:-[a-z0-9]+)*/g)) citedIds.add(match[0]);
	const knownCited = history.filter((record) => record.kind === "run" && record.runId && lower.includes(record.runId.toLowerCase()));
	for (const record of knownCited) if (record.runId) citedIds.add(record.runId.toLowerCase());
	if (citedIds.size > 0) {
		if (citedIds.size !== 1) return onlyUnattributed();
		const cited = [...citedIds][0]!;
		const match = history.filter((record) => record.kind === "run" && record.runId?.toLowerCase() === cited);
		if (match.length !== 1 || !candidates.includes(match[0]!)) return onlyUnattributed();
		const runId = match[0]!.runId!;
		return { attributed: { [runId]: entries.length }, attributedDefectKeys: { [runId]: entries.map((entry) => entry.key) }, defectKeys: entries.map((entry) => entry.key), orchestrator: 0, unattributed: 0, slots: [] };
	}
	const directFiles = !screen
		? []
		: history
				.filter((record) => {
					const at = Date.parse(record.at);
					return record.kind === "direct" && (record.direct === "edit" || record.direct === "undo") && Array.isArray(record.changed) && screenOf(record.parent) === screen && at <= startedMs && startedMs - at <= AUDIT_LINK_MS;
				})
				.flatMap((record) => record.changed ?? [])
				.filter((path) => !shownSet || shownSet.has(pathKey(path)));
	const tracked = candidates.filter((record) => Array.isArray(record.changed));
	const hasUntracked = candidates.some((record) => !Array.isArray(record.changed));
	const legacy = tracked.length === 0 && !writerBusy ? auditedRun(history, parent, startedMs, need, writerBusy) : null;
	let orchestrator = 0;
	let unattributed = 0;
	const attributed: Record<string, number> = {};
	const attributedDefectKeys: Record<string, string[]> = {};
	const add = (runId: string, key: string): void => {
		attributed[runId] = (attributed[runId] ?? 0) + 1;
		(attributedDefectKeys[runId] ??= []).push(key);
	};
	const slots = new Set<string>();
	for (const entry of entries) {
		const matches = entry.files.map((file) => tracked.filter((record) => changesCited(record.changed ?? [], file)));
		const possible = matches.flat();
		const directHit = entry.files.length > 0 && entry.files.some((file) => directFiles.some((path) => changesCited([path], file)));
		if (directHit) {
			// The orchestrator and an agent left changes in the same cited file, or another writer is active: ambiguous.
			if (possible.length > 0 || writerBusy || hasUntracked) {
				unattributed += 1;
				for (const slot of slotsOf(possible.length > 0 ? possible : candidates)) slots.add(slot);
				continue;
			}
			orchestrator += 1;
			continue;
		}
		if (legacy?.runId && !shownSet) {
			add(legacy.runId, entry.key);
			continue;
		}
		// Another active writer, or an older record whose changed files are unknown: file attribution is not certain.
		if (writerBusy || hasUntracked || tracked.length === 0) {
			unattributed += 1;
			for (const slot of slotsOf(writerBusy || hasUntracked ? candidates : possible.length > 0 ? possible : candidates)) slots.add(slot);
			continue;
		}
		if (entry.files.length > 0 && matches.every((matched) => matched.length === 1)) {
			const targets = new Set(matches.map((matched) => matched[0]!.runId!));
			if (targets.size === 1) {
				add([...targets][0]!, entry.key);
				continue;
			}
		}
		unattributed += 1;
		for (const slot of slotsOf(possible.length > 0 ? possible : candidates)) slots.add(slot);
	}
	return { attributed, attributedDefectKeys, defectKeys: entries.map((entry) => entry.key), orchestrator, unattributed, slots: [...slots] };
}

/**
 * The run a correction of the user blames, when that is clear: the only agent of the corrected turn that could write, or,
 * when none could, the only agent of the turn. Several and none named: nobody is blamed.
 */
export function correctedRun(history: readonly PodaDelegationRecord[], parent: string | null | undefined): PodaDelegationRecord | null {
	if (!parent) return null;
	// Every run of the turn, also one that failed before it got an id: it was still one of the agents that worked.
	return blamedIn(history.filter((record) => record.kind === "run" && record.parent === parent));
}

function blamedIn(turn: readonly PodaDelegationRecord[]): PodaDelegationRecord | null {
	// One that never started did nothing that could be wrong.
	const runs = turn.filter((record) => outcomeOf(record) !== "not_started");
	const writers = runs.filter((record) => record.wrote === true);
	if (writers.length === 1) return writers[0]!;
	return writers.length === 0 && runs.length === 1 ? runs[0]! : null;
}

/** The runs the user corrected, as records of this history. A turn corrected twice still counts once. */
export function correctedRuns(history: readonly PodaDelegationRecord[]): Set<PodaDelegationRecord> {
	const turns = new Set(history.filter((record) => record.kind === "correction" && record.parent).map((record) => record.parent!));
	const runs = new Map<string, PodaDelegationRecord[]>();
	for (const record of history) {
		if (record.kind !== "run" || !record.parent || !turns.has(record.parent)) continue;
		runs.set(record.parent, [...(runs.get(record.parent) ?? []), record]);
	}
	const blamed = new Set<PodaDelegationRecord>();
	for (const turn of runs.values()) {
		const run = blamedIn(turn);
		if (run) blamed.add(run);
	}
	return blamed;
}

/** Problems auditors found in each run, by its id: the same defect in two rounds counts once. */
export function defectsByRun(history: readonly PodaDelegationRecord[]): Map<string, number> {
	const found = new Map<string, number>();
	const unique = new Map<string, Set<string>>();
	const raise = (runId: string, count: number): void => void found.set(runId, Math.max(found.get(runId) ?? 0, count));
	for (const record of history) {
		if (record.attributedDefectKeys) {
			for (const [runId, keys] of Object.entries(record.attributedDefectKeys)) {
				const set = unique.get(runId) ?? new Set<string>();
				for (const key of keys) set.add(key);
				unique.set(runId, set);
				raise(runId, set.size);
			}
		}
		if (record.attributed) {
			for (const [runId, count] of Object.entries(record.attributed)) {
				if (count > 0) raise(runId, record.attributedDefectKeys?.[runId] ? Math.max(count, unique.get(runId)?.size ?? 0) : count);
			}
		} else if (record.audited && (record.defects ?? 0) > 0) {
			raise(record.audited, record.defects ?? 0);
		}
	}
	for (const [runId, set] of unique) raise(runId, set.size);
	return found;
}

/**
 * Problems of audits that belong to no run: the orchestrator's own and the unattributed ones. The same defect with the same
 * fingerprint seen in two audits counts once; records without fingerprints keep counting as before.
 */
export function unownedProblems(records: readonly PodaDelegationRecord[]): { readonly unattributed: number; readonly orchestrator: number } {
	const seenUnattributed = new Set<string>();
	const seenOrchestrator = new Set<string>();
	let unattributed = 0;
	let orchestrator = 0;
	for (const record of records) {
		const un = record.unattributed ?? 0;
		const orch = record.orchestrator ?? 0;
		if (un <= 0 && orch <= 0) continue;
		const keys = record.defectKeys?.length ? record.defectKeys : null;
		if (!keys) {
			unattributed += un;
			orchestrator += orch;
			continue;
		}
		const attributedKeys = new Set(Object.values(record.attributedDefectKeys ?? {}).flat());
		const remaining = keys.filter((key) => !attributedKeys.has(key));
		let offset = 0;
		const take = (count: number, seen: Set<string>): number => {
			if (count <= 0) return 0;
			const slice = remaining.slice(offset, offset + count);
			offset += count;
			let fresh = 0;
			for (const key of slice) {
				if (seen.has(key)) continue;
				seen.add(key);
				fresh += 1;
			}
			// If the record claims more problems than fingerprints it carries, keep the rest as before.
			return fresh + Math.max(0, count - slice.length);
		};
		unattributed += take(un, seenUnattributed);
		orchestrator += take(orch, seenOrchestrator);
	}
	return { unattributed, orchestrator };
}

/**
 * The runs whose work an audit was shown whole: they wrote in the same screen lately, left an answer, and every file they changed is
 * among those whose changes PODA gave to the auditor.
 */
export function reviewedRuns(history: readonly PodaDelegationRecord[], parent: string | null | undefined, startedMs: number, shown: readonly string[]): string[] {
	const screen = screenOf(parent);
	if (!screen || shown.length === 0) return [];
	const files = new Set(shown.map(pathKey));
	return history.flatMap((record) => {
		const at = Date.parse(record.at);
		if (record.kind !== "run" || !record.runId || record.wrote !== true || !record.changed?.length || screenOf(record.parent) !== screen) return [];
		if (!(at <= startedMs && startedMs - at <= AUDIT_LINK_MS) || !["finished", "incomplete"].includes(outcomeOf(record))) return [];
		return record.changed.every((path) => files.has(pathKey(path))) ? [record.runId] : [];
	});
}

/** The runs that an audit judged. One with problems that belong to nobody says nothing sure of the runs that it was shown. */
export const judgedByAudit = (record: PodaDelegationRecord): string[] => [...(record.audited ? [record.audited] : []), ...Object.keys(record.attributed ?? {}), ...((record.unattributed ?? 0) > 0 ? [] : (record.reviewed ?? []))];

export interface EvidenceStageOptions {
	/** Content hashes now, by project-relative path, to tell whether evidence is still current. */
	readonly currentHashes?: Readonly<Record<string, string>>;
	/** Task events, for test events with scope and revision saved by `idu_do`. */
	readonly events?: readonly { readonly type: string; readonly at: string; readonly data: Readonly<Record<string, unknown>> }[];
}

export type RunEvidenceStage = "finished" | "tested" | "audited" | "verified";

export interface RunStageInfo {
	readonly runId: string;
	readonly outcome: PodaRunOutcome;
	/** Highest stage reached; `finished` means only that the execution ended. */
	readonly stage: RunEvidenceStage | "none";
	readonly label: string;
	/** Files of this run currently covered by passing tests, conclusive audits, or both. */
	readonly covered: readonly string[];
	readonly missing: readonly string[];
	/** Covered files whose stored fingerprint no longer matches. */
	readonly expired: readonly string[];
	readonly tested: { readonly covered: number; readonly total: number; readonly partial: boolean; readonly current: boolean } | null;
	readonly audited: { readonly covered: number; readonly total: number; readonly current: boolean; readonly groups: number } | null;
	readonly verified: boolean;
}

const OUTCOME_WORD: Readonly<Record<PodaRunOutcome, string>> = { finished: "terminado", incomplete: "a medias", failed: "falló", stopped: "detenido", not_started: "no arrancó", unknown: "sin saberse" };
/** The scripts of a project that run its tests: `test`, `test:unit`, `unit-tests`. */
export const TEST_SCRIPT_RE = /(?:^|[:_.-])tests?(?:$|[:_.-])/i;
/** The one rule of what counts as a test: its recorded script name, never the free request text. */
export const isTestName = (name: unknown): name is string => typeof name === "string" && TEST_SCRIPT_RE.test(name);
const testMissing = (all: readonly string[], covered: ReadonlySet<string>): string[] => all.filter((file) => !covered.has(file));
/** Files named in a test scope or evidence list, normalized for comparison. */
export const normFile = (path: string): string => pathKey(path.trim().replace(/\\/g, "/"));

export function hashOf(map: Readonly<Record<string, string>> | undefined, file: string): string | undefined {
	if (!map) return undefined;
	const wanted = normFile(file);
	for (const [path, hash] of Object.entries(map)) if (normFile(path) === wanted) return hash;
	return undefined;
}

/** A text scope that was not understood: a passing test covers nothing and a failure is as broad as the whole project. */
const UNKNOWN_SCOPE = "\u0000unknown-scope";

function parseScopeFiles(scope: unknown, script = ""): string[] {
	if (Array.isArray(scope)) return scope.filter((item): item is string => typeof item === "string").map(normFile).filter(Boolean);
	if (typeof scope !== "string") return [];
	const tokens = scope.trim().split(/\s+/).filter(Boolean);
	// The name of the script comes first, and may have a dot: `test.unit`; alone it is the whole project.
	const rest = tokens.filter((token, index) => index > 0 || token !== script);
	if (rest.length === 0) return [];
	const files: string[] = [];
	let unknown = false;
	for (const token of rest) {
		const cleaned = token.replace(/[:#]\d+(?:-\d+)?$/, "").replace(/\\/g, "/").replace(/^\.\//, "");
		if (/[./]/.test(cleaned) && /\.\w{1,8}$/.test(cleaned)) files.push(normFile(cleaned));
		else unknown = true;
	}
	return unknown ? [UNKNOWN_SCOPE] : files;
}

/** One orchestrator test, from the ledger or a task event, in the shape every view reads. */
export interface TestCheck {
	readonly at: string;
	readonly ok: boolean;
	readonly name: string;
	/** Empty means the whole project's test command. */
	readonly scope: readonly string[];
	readonly revision?: Readonly<Record<string, string>>;
	readonly project?: string;
}

/** The one reader of test evidence: both direct ledger records and task test events, passed and failed. */
export function testChecksOf(records: readonly PodaDelegationRecord[], events: EvidenceStageOptions["events"] = []): TestCheck[] {
	const checks: TestCheck[] = [];
	for (const record of records) {
		if (record.kind !== "direct" || record.direct !== "test" || typeof record.ok !== "boolean" || !isTestName(record.testName)) continue;
		checks.push({ at: record.at, ok: record.ok, name: record.testName, scope: record.testScope ? record.testScope.map(normFile).filter(Boolean) : [], revision: record.testRevision, ...(record.project ? { project: record.project } : {}) });
	}
	for (const event of events) {
		if (event.type !== "test") continue;
		const result = (event.data?.result ?? {}) as Record<string, unknown>;
		if (typeof result.ok !== "boolean" || !isTestName(result.name)) continue;
		const at = typeof result.at === "string" ? result.at : event.at;
		checks.push({ at, ok: result.ok, name: result.name, scope: parseScopeFiles(Array.isArray(result.files) && result.files.length > 0 ? result.files : result.scope, result.name), revision: (result.revision ?? result.hashes) as Readonly<Record<string, string>> | undefined });
	}
	return checks.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Whether a test's scope covers a file: an empty scope is the whole project. */
export const testScopeCovers = (scope: readonly string[], file: string): boolean =>
	scope.length === 0 || (!scope.includes(UNKNOWN_SCOPE) && scope.includes(normFile(file)));

/** Whether a passing test's fingerprint proves the content left: "missing" only proves a recorded deliberate deletion. */
export function testHashProves(testHash: string | undefined, leftHash: string | undefined): boolean {
	return identifies(testHash) && leftHash === testHash;
}

/** Whether a fingerprint is of one content alone: not of one that could not be read, nor of a file so big that only its start was. */
function identifies(hash: string | undefined): boolean {
	return hash !== undefined && hash !== "unknown" && !hash.endsWith(":truncated64m");
}

/** Whether a test of the whole project saw these files. One that is not in it may only have found no room, when it holds all it can. */
export function sawFiles(revision: Readonly<Record<string, string>> | undefined, files: readonly string[]): boolean {
	return files.every((file) => {
		const seen = hashOf(revision, file);
		return seen === undefined ? isFullRevision(revision) : identifies(seen);
	});
}

/** Whether a passing scope covers at least the scope of a failure: empty is the whole project. */
export function testScopeIncludes(passScope: readonly string[], failScope: readonly string[]): boolean {
	if (passScope.length === 0) return true;
	if (passScope.includes(UNKNOWN_SCOPE)) return false;
	if (failScope.length === 0 || failScope.includes(UNKNOWN_SCOPE)) return false;
	return failScope.every((file) => passScope.includes(file));
}

/** Files whose content a test keeps, the latest first. */
export const MAX_TEST_FILES = 100;
/** A revision that holds all it can: of the whole project, what is missing in it may only have found no room. */
export const isFullRevision = (revision: Readonly<Record<string, string>> | undefined): boolean => Object.keys(revision ?? {}).length >= MAX_TEST_FILES;

/** Whether a test's revision has a current fingerprint for every file it must prove. */
export function revisionCoversFiles(
	revision: Readonly<Record<string, string>> | undefined,
	files: readonly string[],
	opts?: { readonly left?: Readonly<Record<string, string>>; readonly current?: Readonly<Record<string, string>> },
): boolean {
	return files.every((file) => {
		const passHash = hashOf(revision, file);
		if (!identifies(passHash)) return false;
		if (opts?.left !== undefined && !testHashProves(passHash, hashOf(opts.left, file))) return false;
		const now = opts?.current ? hashOf(opts.current, file) : undefined;
		return now === undefined || passHash === now;
	});
}

/**
 * The one definition of the evidence chain: terminado → probado → auditado → verificado.
 * Terminado: the run ended. Probado: an orchestrator test passed after it, with scope and revision
 * (partial shows N de M). Auditado: an independent conclusive audit covered its changes. Verificado:
 * evidence covers all its changes and is still current. Blocked, partial, inconclusive or incomplete
 * diffs never count.
 */
export function runStages(history: readonly PodaDelegationRecord[], options: EvidenceStageOptions = {}): Map<string, RunStageInfo> {
	const runs = history.filter((record): record is PodaDelegationRecord & { readonly runId: string } => record.kind === "run" && typeof record.runId === "string" && record.runId.length > 0);
	const defects = defectsByRun(history);
	const corrected = new Set([...correctedRuns(history)].map((record) => record.runId));
	/** Records before `project` existed do not say it: only two that do can be told apart. */
	const sameProject = (a: { readonly project?: string }, b: { readonly project?: string } | undefined): boolean => !a.project || !b?.project || a.project === b.project;
	const lateChange = (file: string, atMs: number, own?: PodaDelegationRecord): PodaDelegationRecord | null => {
		const want = normFile(file);
		for (const record of history) {
			if (record === own || !sameProject(record, own)) continue;
			const when = Date.parse(record.at);
			if (!(when > atMs)) continue;
			// A direct record is also of a file that was only looked at.
			const changed = record.kind === "run" || (record.kind === "direct" && (record.direct === "edit" || record.direct === "undo"));
			if (!changed) continue;
			const files = [...(record.changed ?? []), ...(record.file ? [record.file] : [])].map(normFile);
			if (files.includes(want)) return record;
		}
		return null;
	};
	const current = (file: string, atMs: number, hashes: Readonly<Record<string, string>> | undefined, own?: PodaDelegationRecord): { readonly ok: boolean; readonly expired: boolean } => {
		const stored = hashOf(hashes, file);
		const now = options.currentHashes ? hashOf(options.currentHashes, file) : undefined;
		if (stored !== undefined) {
			if (options.currentHashes && now !== stored) return { ok: false, expired: true };
			if (lateChange(file, atMs, own)) return { ok: false, expired: true };
			return { ok: true, expired: false };
		}
		// Without a stored fingerprint only a recorded later change can expire it (older records).
		if (lateChange(file, atMs, own)) return { ok: false, expired: true };
		return { ok: true, expired: false };
	};
	const allTests = testChecksOf(history, options.events);
	const out = new Map<string, RunStageInfo>();
	for (const run of runs) {
		const runId = run.runId;
		const outcome = outcomeOf(run);
		const changedKnown = Array.isArray(run.changed);
		const changed = (run.changed ?? []).map(normFile);
		const total = changed.length;
		const runAt = Date.parse(run.at);
		const finished = outcome === "finished";
		const expired = new Set<string>();
		let testCovered = new Set<string>();
		/** Files whose last test ran on another content. A later one that proves them takes them out. */
		const testStale = new Set<string>();
		/** Files covered by a test that the run left no own fingerprint for: tested, never verified. */
		const testUnproved = new Set<string>();
		let testUsed = false;
		const activeFailures: TestCheck[] = [];
		// Orchestrator tests: direct ledger records and task `test` events with scope and revision.
		const tests = allTests.filter((test) => sameProject(test, run) && Date.parse(test.at) >= runAt);
		/** A passing test is evidence only for the files it covers, with the content they had when it ran. */
		const passEffective = (test: TestCheck): boolean => {
			const scope = test.scope.filter(Boolean);
			const covered = scope.length > 0 ? changed.filter((file) => scope.includes(file)) : changed;
			// What the run left may not be known: the test still says of the content that it saw, and `clearFailures` compares that one.
			if (covered.length > 0) return covered.every((file) => { const [seen, left] = [hashOf(test.revision, file), hashOf(run.fileHashes, file)]; return seen !== undefined && (left === undefined || testHashProves(seen, left)); });
			if (scope.length > 0) return scope.every((file) => { const hash = hashOf(test.revision, file); return hash !== undefined && hash !== "missing"; });
			return false;
		};
		const clearFailures = (test: TestCheck): void => {
			const scope = test.scope.filter(Boolean);
			for (let index = activeFailures.length - 1; index >= 0; index--) {
				const fail = activeFailures[index]!;
				// `test:unit` says nothing of what failed in `test:e2e`.
				if (fail.name !== test.name || !testScopeIncludes(scope, fail.scope)) continue;
				const read = { left: run.fileHashes, current: options.currentHashes };
				// An unintelligible failure scope is as broad as the whole project.
				const failScope = fail.scope.includes(UNKNOWN_SCOPE) ? [] : fail.scope;
				// What failed on the whole project failed with these files as they were: the one that passes has to have seen them too.
				const covers = failScope.length > 0
					? revisionCoversFiles(test.revision, failScope, read) || (scope.length === 0 && isFullRevision(test.revision) && sawFiles(test.revision, failScope) && revisionCoversFiles(test.revision, failScope.filter((file) => changed.includes(file)), read))
					: revisionCoversFiles(test.revision, changed, read) && sawFiles(test.revision, Object.keys(fail.revision ?? {}));
				if (covers) activeFailures.splice(index, 1);
			}
		};
		/** A failure is in force while the content now in place is the one it saw; edits in between do not erase it. */
		const failureInForce = (test: TestCheck): boolean => {
			if (!Number.isFinite(Date.parse(test.at))) return false;
			// What it did not run says nothing of whether it still fails.
			for (const file of test.scope.length === 0 || test.scope.includes(UNKNOWN_SCOPE) ? changed : changed.filter((one) => test.scope.includes(one))) {
				const testHash = hashOf(test.revision, file);
				if (testHash === undefined || testHash === "unknown") continue;
				const now = options.currentHashes ? hashOf(options.currentHashes, file) : undefined;
				if (now !== undefined && now !== "unknown") {
					if (testHash !== now) return false;
					continue;
				}
				const left = hashOf(run.fileHashes, file);
				// Without a fingerprint to compare nothing says that the failure is of another content: it stays.
				if (left !== undefined && left !== "unknown" && testHash !== left) return false;
			}
			return true;
		};
		for (const test of tests) {
			if (!test.ok) {
				if (failureInForce(test)) activeFailures.push(test);
				continue;
			}
			const scope = test.scope.filter(Boolean);
			const covered = scope.length > 0 ? changed.filter((file) => scope.includes(file)) : changed;
			if (covered.length === 0) {
				if (passEffective(test)) clearFailures(test);
				continue;
			}
			// A test without a revision fingerprint is not proof: every covered file needs its hash when it ran.
			if (covered.some((file) => hashOf(test.revision, file) === undefined)) continue;
			const checked = covered.map((file) => {
				const left = hashOf(run.fileHashes, file);
				const testHash = hashOf(test.revision, file);
				// Without the run's own fingerprint the test can prove the file is tested, never that it verified this run's content.
				// Nor with one that is the same and does not tell two contents apart.
				if (left === undefined || (left === testHash && !testHashProves(testHash, left))) return { file, ...current(file, Date.parse(test.at), test.revision, run), unproved: true };
				if (!testHashProves(testHash, left)) return { file, ok: false, expired: true, unproved: false };
				// It ran on another content than the one this run left: it proves that one.
				return left !== testHash ? { file, ok: false, expired: true, unproved: false } : { file, ...current(file, Date.parse(test.at), test.revision, run), unproved: false };
			});
			const bad = checked.filter((item) => !item.ok);
			if (checked.length > 0 && bad.length === checked.length) continue;
			testUsed = true;
			if (bad.length > 0) {
				for (const item of bad) testStale.add(item.file);
				continue;
			}
			for (const file of covered) testStale.delete(file);
			for (const item of checked) {
				if (!item.unproved) testUnproved.delete(item.file);
				else testUnproved.add(item.file);
			}
			testCovered = new Set([...testCovered, ...covered]);
			if (passEffective(test)) clearFailures(test);
		}
		const testFailed = activeFailures.length > 0;
		const testCurrent = testStale.size === 0;
		for (const file of testStale) expired.add(file);
		const testPartial = testUsed && total > 0 && testMissing(changed, testCovered).length > 0;
		// Conclusive independent audits that covered this run.
		let auditCovered = new Set<string>();
		let auditGroups = 0;
		/** Files whose last audit read another content than the one of now. A later one that read this takes them out. */
		const auditStale = new Set<string>();
		/** Files that an audit read with the content that the run left, by the fingerprints of both. */
		const auditProvedFiles = new Set<string>();
		for (const audit of history) {
			if (audit.kind !== "run" || !audit.clean || outcomeOf(audit) !== "finished" || audit.verdict === "partial" || audit.verdict === "inconclusive" || audit.verdict === "blocked") continue;
			if (defects.has(runId) || corrected.has(runId)) continue;
			if (roleOf(ranSlotOf(audit) ?? "") !== "audit" || ranSlotOf(audit) === ranSlotOf(run)) continue;
			if (Date.parse(audit.at) < runAt || !sameProject(audit, run)) continue;
			const linked = audit.evidence ? Boolean(audit.reviewed?.includes(runId) || audit.audited === runId) : judgedByAudit(audit).includes(runId);
			if (!linked) continue;
			if (audit.evidence && audit.evidence.coverage !== "full") continue;
			// If the run's files are known, an audit only counts for the files it really received.
			const files = audit.evidence ? (audit.evidence.files ?? []).map(normFile) : null;
			const covered = files ? changed.filter((file) => files.includes(file)) : changed;
			if (changedKnown && total > 0 && covered.length === 0) continue;
			// It verifies only what it says it read, when that is what the run says it left. Without either fingerprint the work is
			// audited and no more: what the run left is not what the audit read.
			const ownHashes = audit.evidence?.hashes;
			const read = ownHashes ?? run.fileHashes;
			for (const file of covered) {
				if (testHashProves(hashOf(ownHashes, file), hashOf(run.fileHashes, file))) auditProvedFiles.add(file);
			}
			const since = audit.evidence?.hashes ? Date.parse(audit.at) : runAt;
			const checked = covered.map((file) => {
				const left = hashOf(run.fileHashes, file);
				// It read another content than the one this run left: it proves that one, not this run.
				return left !== undefined && hashOf(read, file) !== undefined && left !== hashOf(read, file)
					? { file, ok: false, expired: true }
					: { file, ...current(file, since, read, run) };
			});
			auditGroups += 1;
			for (const item of checked) {
				if (item.ok) auditStale.delete(item.file);
				else auditStale.add(item.file);
			}
			auditCovered = new Set([...auditCovered, ...covered]);
		}
		const auditCurrent = auditStale.size === 0;
		const auditExpired = !auditCurrent;
		const auditProved = total > 0 && changed.every((file) => auditProvedFiles.has(file));
		for (const file of auditStale) expired.add(file);
		// A large diff may be split among several audits: their union is what reconciles the coverage.
		const auditFull = auditGroups > 0 && (!changedKnown || total === 0 || changed.every((file) => auditCovered.has(file)));
		const covered = new Set([...testCovered, ...auditCovered]);
		const missing = changed.filter((file) => !covered.has(file));
		const totalCount = total;
		const fullTests = testUsed && !testFailed && testCurrent && testMissing(changed, testCovered).length === 0 && !testPartial && testUnproved.size === 0;
		const fullAudit = auditGroups > 0 && auditFull && auditCurrent && auditProved && missing.length === 0;
		const verified = finished && totalCount > 0 && !defects.has(runId) && !corrected.has(runId) && !testFailed && (fullTests || fullAudit);
		const auditedStage = auditFull;
		let stage: RunEvidenceStage | "none" = "none";
		let label: string = OUTCOME_WORD[outcome];
		if (finished) {
			stage = "finished";
			label = "terminado";
			if (verified) {
				stage = "verified";
				label = fullAudit ? "verificado (auditado)" : "verificado (probado)";
			} else if (testFailed) {
				if (auditGroups > 0 && auditFull) {
					stage = "audited";
					label = auditExpired || (!auditCurrent && expired.size > 0) ? "auditado (evidencia caducada; prueba fallida)" : "auditado (prueba fallida)";
				} else {
					label = "terminado (prueba fallida)";
				}
			} else if (auditedStage || (auditGroups > 0 && auditFull)) {
				stage = "audited";
				label = auditExpired || (!auditCurrent && expired.size > 0) ? "auditado (evidencia caducada)" : "auditado";
			} else if (testUsed && !testPartial && !testCurrent && expired.size > 0) {
				stage = "tested";
				label = "probado (evidencia caducada)";
			} else if (testUsed && testPartial) {
				stage = "tested";
				label = `probado (parcial, ${Math.min(testCovered.size, totalCount)} de ${totalCount})${testCurrent ? "" : " (evidencia caducada)"}`;
			} else if (testUsed) {
				stage = "tested";
				label = testCurrent ? "probado" : "probado (evidencia caducada)";
			} else if (auditGroups > 0 && !auditFull) {
				const have = Math.min(auditCovered.size, totalCount);
				label = `terminado (auditoría parcial, ${have} de ${totalCount}${missing.length ? `; falta ${missing.slice(0, 3).join(", ")}` : ""})`;
			}
		}
		out.set(runId, {
			runId,
			outcome,
			stage,
			label,
			covered: [...covered],
			missing,
			expired: [...expired],
			tested: testUsed && !testFailed ? { covered: Math.min(testCovered.size, totalCount), total: totalCount, partial: testPartial, current: testCurrent } : null,
			audited: auditGroups > 0 ? { covered: Math.min(auditCovered.size, totalCount), total: totalCount, current: auditCurrent, groups: auditGroups } : null,
			verified,
		});
	}
	return out;
}

/** One run's stage, for the few callers that ask for one. */
export function runStage(history: readonly PodaDelegationRecord[], runId: string, options: EvidenceStageOptions = {}): RunStageInfo | null {
	return runStages(history, options).get(runId) ?? null;
}

/** The runs that reached verified: evidence covers all their changes and is still current. */
export function verifiedRuns(history: readonly PodaDelegationRecord[], options: EvidenceStageOptions = {}): Set<string> {
	return new Set([...runStages(history, options).values()].filter((info) => info.verified).map((info) => info.runId));
}

/** Where the true share of good runs is, nine times of ten, when `good` of `runs` went well: few runs say little (Wilson). */
export function successRange(good: number, runs: number): { readonly low: number; readonly high: number } {
	if (runs <= 0) return { low: 0, high: 1 };
	const z = 1.645;
	const share = good / runs;
	const centre = share + (z * z) / (2 * runs);
	const spread = z * Math.sqrt((share * (1 - share)) / runs + (z * z) / (4 * runs * runs));
	const scale = 1 + (z * z) / runs;
	return { low: Math.max(0, (centre - spread) / scale), high: Math.min(1, (centre + spread) / scale) };
}

export interface PodaAgentStanding {
	readonly slot: string;
	/** Runs lately that say something of its quality (`judgedOf`), and those that went well: see `wentWell`. */
	readonly runs: number;
	readonly good: number;
	/** Runs that left the task half done, also those that their provider cut, which are not among `runs`. */
	readonly incomplete: number;
	/** Of `runs`, the ones whose changes are verified. */
	readonly verified: number;
	/** Runs with a passing orchestrator test, and of those the ones covering only some changed files. */
	readonly tested: number;
	readonly testedPartial: number;
	/** Runs with an independent conclusive audit covering their changes. */
	readonly audited: number;
	/** Runs that say nothing of its quality: those that never started, those that were stopped and those nobody knows about. */
	readonly notStarted: number;
	readonly stopped: number;
	readonly unknown: number;
	/** Times in a row that it did not start, up to now: it may not be available. */
	readonly notStartedInRow: number;
	/** The chance the next one goes well, recent runs weighing more. */
	readonly chance: number;
	readonly usualTokens: number | null;
	/** How long its finished runs take with the CLI and model of its last one: half of them are between the two. Null with fewer than three. */
	readonly usualMs: { readonly low: number; readonly high: number } | null;
	/** For how long the orchestrator is usually stopped by one of them, which is less when they work side by side. */
	readonly usualWaitMs: number | null;
	/** Runs that spent far more than usual: told, never held against it. */
	readonly overconsumed: number;
	readonly defects: number;
	/** Problems an audit could not attribute that may belong to this agent: noted, never held against it. */
	readonly unattributed: number;
	/** Runs of it the user said were wrong. */
	readonly corrected: number;
	/**
	 * The Beta that the shadow choice draws from: as `chance`, but what the slot did with another model or CLI weighs less, so that
	 * a change is noticed without starting over.
	 */
	readonly alpha: number;
	readonly beta: number;
	/** How long each of its last finished runs took, with the CLI and model of its last one. */
	readonly recentMs: readonly number[];
}

/** What is known against each run: problems found by auditors, by its id, and corrections of the user. */
interface Evidence {
	readonly defects: ReadonlyMap<string, number>;
	readonly corrected: ReadonlySet<PodaDelegationRecord>;
}

const evidenceOf = (history: readonly PodaDelegationRecord[]): Evidence => ({ defects: defectsByRun(history), corrected: correctedRuns(history) });
const defectsOf = (record: PodaDelegationRecord, { defects }: Evidence): number => (record.runId ? (defects.get(record.runId) ?? 0) : 0);

/**
 * Whether a run says something of the quality of its agent. One that never started, that was stopped or that nobody knows about does
 * not by itself; what an auditor or the user found wrong in it does.
 */
function judgedOf(record: PodaDelegationRecord, evidence: Evidence): boolean {
	const outcome = outcomeOf(record);
	if (outcome === "not_started") return false;
	// What an auditor or the user found wrong always counts, whatever the outcome or verdict.
	if (defectsOf(record, evidence) > 0 || evidence.corrected.has(record)) return true;
	// A verdict that proves nothing is neither good nor bad work of its auditor.
	if (record.verdict && UNPROVEN.has(record.verdict)) return false;
	// What its provider, its account or a time limit cut, or what nobody knows why it was cut, says nothing of the agent.
	const cutOutside = record.failureOrigin === "provider_or_account" && outcome !== "finished";
	const cutIncomplete = outcome === "incomplete" && (record.failureOrigin === undefined || record.failureOrigin === "unknown" || record.failureOrigin === "timeout");
	return outcome !== "stopped" && outcome !== "unknown" && !cutOutside && !cutIncomplete;
}

/** A run went well: it finished its task, no auditor found a problem in it and the user did not correct it. What it spent is another matter. */
function wentWell(record: PodaDelegationRecord, evidence: Evidence): boolean {
	if (record.verdict && UNPROVEN.has(record.verdict)) return false;
	return outcomeOf(record) === "finished" && defectsOf(record, evidence) === 0 && !evidence.corrected.has(record);
}

/** What the shadow choice would have done lately, as /aprendizaje says it; nothing when it never had a choice. */
function shadowLines(history: readonly PodaDelegationRecord[], lately: readonly PodaDelegationRecord[]): string[] {
	const even = lately.filter((record) => record.kind === "run" && record.shadow);
	if (even.length === 0) return [];
	const evidence = evidenceOf(history);
	// Where PODA would choose: requests for a role. And judged only where the agent asked for is the one that worked: a run
	// idu-pi gave to another says nothing of the choice.
	const decided = even.filter((record) => record.shadow!.byRole && (record.ranSlot ?? record.slot) === record.slot);
	const steady = even.filter((record) => typeof record.shadow!.wins === "number");
	const agreed = decided.filter((record) => record.shadow!.pick === record.slot);
	const differed = decided.filter((record) => record.shadow!.pick !== record.slot);
	const well = (records: readonly PodaDelegationRecord[]): string => {
		const judged = records.filter((record) => judgedOf(record, evidence));
		return `${judged.filter((record) => wentWell(record, evidence)).length} de ${judged.length}`;
	};
	return [
		"",
		"Elección en sombra (PODA anota a quién habría elegido entre agentes parejos; todavía no cambia nada):",
		`· ${even.length} veces había agentes parejos; en ${decided.length} se pidió un rol, donde PODA elegiría. Habría elegido el mismo agente en ${agreed.length}.`,
		`· Cuando coincidieron salieron bien ${well(agreed)}; cuando no, ${well(differed)}.`,
		...(steady.length > 0 ? [`· Al repetir el sorteo salió el mismo agente el ${Math.round((steady.reduce((total, record) => total + record.shadow!.wins!, 0) / steady.length) * 100)} % de las veces: dice lo parejos que están, no si la elección acierta.`] : []),
		...(decided.length < SHADOW_MIN_DECIDED ? [`· Con menos de ${SHADOW_MIN_DECIDED} casos no se puede juzgar: lo que habría hecho el otro agente nunca se vio.`] : []),
	];
}

export type ArmarioFamily = "codegraph" | "memoria" | "servers" | "skills";

export interface ArmarioShadowTally {
	readonly cases: number;
	readonly hits: number;
	readonly unused: number;
	readonly misses: number;
}

export interface ArmarioShadowComparison {
	readonly family: ArmarioFamily;
	/** Decisions with a known outcome in both variants. */
	readonly active: ArmarioShadowTally;
	readonly shadow: ArmarioShadowTally;
	/** Enough new cases and better without losing hits: still only a suggestion, never applied here. */
	readonly ready: boolean;
	/** Of what the active one left out, what the agent asked for while it worked and used: it cost a call, not the capability. */
	readonly recovered: number;
}

/** Cases in a family needed before it can be called ready to activate. */
export const SHADOW_READY_CASES = 30;

function familyOfServer(name: string): Exclude<ArmarioFamily, "skills"> {
	const lower = name.toLowerCase();
	if (lower === "codegraph") return "codegraph";
	if (lower === "engram" || lower === "memory" || lower === "memoria") return "memoria";
	return "servers";
}

/**
 * Compares the active predictor with the one kept in shadow, family by family: codegraph, memoria (Engram), the rest of the
 * servers and skills. Only records that carry the shadow choice count, and an unknown outcome counts for neither variant.
 * Pure: it decides nothing and activates nothing.
 */
export function compareArmarioShadow(records: readonly ArmarioRecord[]): ArmarioShadowComparison[] {
	const tally = () => ({ active: { cases: 0, hits: 0, unused: 0, misses: 0 }, shadow: { cases: 0, hits: 0, unused: 0, misses: 0 } });
	const byFamily = new Map<ArmarioFamily, ReturnType<typeof tally>>([
		["codegraph", tally()],
		["memoria", tally()],
		["servers", tally()],
		["skills", tally()],
	]);
	const lower = (names: readonly string[] | undefined): Set<string> => new Set((names ?? []).map((name) => name.toLowerCase()));
	const recovered = new Map<ArmarioFamily, number>();
	const recover = (family: ArmarioFamily): void => void recovered.set(family, (recovered.get(family) ?? 0) + 1);
	const bump = (family: ArmarioFamily, activeHas: boolean, shadowHas: boolean, needed: boolean): void => {
		const entry = byFamily.get(family)!;
		for (const [variant, has] of [["active", activeHas], ["shadow", shadowHas]] as const) {
			const counts = entry[variant];
			counts.cases += 1;
			if (has) {
				if (needed) counts.hits += 1;
				else counts.unused += 1;
			} else if (needed) counts.misses += 1;
		}
	};
	for (const record of records) {
		if (!record.shadow) continue;
		const shadowDelivered = lower(record.shadow.delivered);
		const activePredicted = lower(record.predicted);
		const delivered = lower(record.delivered);
		const used = lower(record.used);
		const unknown = lower(record.unknown);
		const asked = lower(record.asked);
		const requested = lower(record.requested);
		const servers = new Set<string>([
			...record.predicted,
			...record.delivered,
			...record.used,
			...record.unknown,
			...record.asked,
			...(record.requested ?? []),
			...(record.shadow.delivered ?? []),
		].map((name) => name.toLowerCase()));
		for (const name of servers) {
			const server = name;
			const needed = used.has(name) || asked.has(name) || requested.has(name);
			if (unknown.has(name) && !needed) continue;
			const actualUnused = delivered.has(name) && !needed && !unknown.has(name);
			// A shadow-only prediction never actually handed over nor asked for has an unknown outcome: it does not count.
			if (!needed && !actualUnused) continue;
			bump(familyOfServer(server), activePredicted.has(name), shadowDelivered.has(name), needed);
			if (!activePredicted.has(name) && used.has(name)) recover(familyOfServer(server));
		}
		if (record.brokered) {
			const shadowSkills = lower(record.shadow.skills);
			const suggested = lower(record.suggestedSkills);
			const read = lower(record.readSkills);
			const skills = new Set<string>([...(record.suggestedSkills ?? []), ...(record.shadow.skills ?? []), ...(record.readSkills ?? [])].map((name) => name.toLowerCase()));
			for (const name of skills) {
				const needed = read.has(name);
				const actualUnused = suggested.has(name) && record.ok && !needed;
				if (!needed && !actualUnused) continue;
				bump("skills", suggested.has(name), shadowSkills.has(name), needed);
				if (needed && !suggested.has(name)) recover("skills");
			}
		}
	}
	return (["codegraph", "memoria", "servers", "skills"] as const).map((family) => {
		const entry = byFamily.get(family)!;
		return {
			family,
			active: entry.active,
			shadow: entry.shadow,
			ready: entry.active.cases >= SHADOW_READY_CASES && entry.shadow.hits >= entry.active.hits && entry.shadow.unused < entry.active.unused,
			recovered: recovered.get(family) ?? 0,
		};
	});
}

/** How each agent did lately, by the slot that really ran. */
export function agentStandings(history: readonly PodaDelegationRecord[], nowMs: number, stageOptions: EvidenceStageOptions = {}): Map<string, PodaAgentStanding> {
	const evidence = evidenceOf(history);
	const stages = runStages(history, stageOptions);
	const fresh = { runs: 0, good: 0, a: 1, b: 1, quality: [] as { readonly good: boolean; readonly weight: number; readonly profile: string }[], spent: [] as { readonly tokens: number; readonly measure: string }[], took: [] as { readonly ms: number; readonly waited: number | null; readonly profile: string }[], overconsumed: 0, defects: 0, unattributed: 0, corrected: 0, incomplete: 0, verified: 0, tested: 0, testedPartial: 0, audited: 0, notStarted: 0, stopped: 0, unknown: 0, notStartedInRow: 0 };
	const tally = new Map<string, typeof fresh>();
	const unattributedBySlot = new Map<string, number>();
	for (const record of history) {
		const count = record.unattributed ?? 0;
		if (count <= 0) continue;
		const age = (nowMs - Date.parse(record.at)) / DAY_MS;
		if (!(age >= 0 && age <= LATELY_DAYS)) continue;
		for (const slot of record.unattributedSlots ?? []) unattributedBySlot.set(slot, (unattributedBySlot.get(slot) ?? 0) + count);
	}
	for (const record of history) {
		const slot = ranSlotOf(record);
		if (record.kind !== "run" || !slot) continue;
		const age = (nowMs - Date.parse(record.at)) / DAY_MS;
		if (!(age >= 0 && age <= LATELY_DAYS)) continue;
		const entry = tally.get(slot) ?? { ...fresh, quality: [], spent: [], took: [] };
		tally.set(slot, entry);
		const outcome = outcomeOf(record);
		if (outcome === "not_started") {
			entry.notStarted += 1;
			entry.notStartedInRow += 1;
			continue;
		}
		if (outcome !== "unknown") entry.notStartedInRow = 0;
		if (outcome === "stopped" || outcome === "unknown") entry[outcome] += 1;
		if (record.labels.includes("overconsumed")) entry.overconsumed += 1;
		if (outcome === "incomplete") entry.incomplete += 1;
		if (!judgedOf(record, evidence)) continue;
		const good = wentWell(record, evidence);
		const weight = 0.5 ** (age / HALF_LIFE_DAYS);
		entry.runs += 1;
		if (good) entry.good += 1;
		if (good) entry.a += weight;
		else entry.b += weight;
		entry.quality.push({ good, weight, profile: profileOf(record) });
		const stage = record.runId ? stages.get(record.runId) : undefined;
		if (outcome === "finished" && stage?.verified) entry.verified += 1;
		if (outcome === "finished" && stage?.tested) {
			entry.tested += 1;
			if (stage.tested.partial) entry.testedPartial += 1;
		}
		if (outcome === "finished" && stage?.audited && stage.audited.covered >= stage.audited.total) entry.audited += 1;
		entry.defects += defectsOf(record, evidence);
		if (evidence.corrected.has(record)) entry.corrected += 1;
		const spent = spentBy(record);
		if (outcome === "finished" && spent !== null && spent > 0) entry.spent.push({ tokens: spent, measure: `${measureVersion(record)}:${record.harness ?? ""}` });
		if (outcome === "finished" && typeof record.durationMs === "number" && record.durationMs > 0) entry.took.push({ ms: record.durationMs, waited: record.waited?.ms ?? null, profile: profileOf(record) });
	}
	for (const [slot, count] of unattributedBySlot) {
		const entry = tally.get(slot) ?? { ...fresh, quality: [], spent: [], took: [] };
		entry.unattributed = count;
		tally.set(slot, entry);
	}
	const standings = new Map<string, PodaAgentStanding>();
	for (const [slot, { a, b, quality, spent, took, ...counts }] of tally) {
		const ofNow = quality[quality.length - 1]?.profile;
		const sure = (good: boolean): number => quality.reduce((total, item) => (item.good === good ? total + item.weight * (item.profile === ofNow ? 1 : OTHER_PROFILE_WEIGHT) : total), 1);
		// Another model or CLI in the same slot has its own speed: what the last one did is what is to be expected.
		const now = took.filter((item) => item.profile === took[took.length - 1]!.profile);
		const waits = now.flatMap((item) => (item.waited === null ? [] : [item.waited]));
		const times = now.map((item) => item.ms);
		const usualMs = times.length >= MIN_RUNS_TO_SAY ? { low: quantile(times, 0.25), high: quantile(times, 0.75) } : null;
		// Old accounting counted the cache as spend, and each CLI counts its own way: only runs measured like the last one are usual.
		const alike = spent.filter((item) => item.measure === spent[spent.length - 1]!.measure).map((item) => item.tokens);
		standings.set(slot, { slot, ...counts, chance: a / (a + b), usualTokens: alike.length >= 3 ? median(alike) : null, usualMs, usualWaitMs: waits.length >= MIN_RUNS_TO_SAY ? median(waits) : null, alpha: sure(true), beta: sure(false), recentMs: times.slice(-USUAL_WINDOW) });
	}
	return standings;
}

/** Tokens said briefly: 85k, 1.2M. */
export function shortTokens(value: number): string {
	if (Math.round(value / 1_000) >= 1_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
	return String(Math.round(value));
}

/** Runs an agent needs lately before what it did is said. */
export const MIN_RUNS_TO_SAY = 3;
/** Times in a row without starting before that is said: once may be anything. */
export const MIN_START_FAILURES_TO_SAY = 2;
/** Agents of a role whose chances are closer than this are even: neither is clearly better. */
export const TIE_MARGIN = 0.15;
/** Draws that say how sure the shadow choice is. */
const SHADOW_DRAWS = 200;
/** Requests for a role where PODA would have chosen that are needed before its choice can be judged. */
const SHADOW_MIN_DECIDED = 30;

/**
 * Where the agent asked for and others of its role are even, the one PODA would choose: each one's chance is drawn from what
 * it did (Thompson sampling), so the better one wins more often and the other still gets some runs, and PODA notices if it
 * gets better. When it is known how long each one takes, one of its times is drawn too, and the shortest time until a good answer
 * wins: a slower agent that gets it right more often may be the faster one. Only agents of the same role that can do the same (write or only read), that are not blocked and that PODA
 * knows well enough. Null when nothing is even. Recorded in shadow: it changes nothing.
 */
export function shadowChoice(params: {
	readonly chosen: { readonly slot: string; readonly canWrite: boolean };
	readonly agents: readonly { readonly slot: string; readonly canWrite: boolean }[];
	readonly standings: ReadonlyMap<string, PodaAgentStanding>;
	readonly problems?: ReadonlyMap<string, { readonly blocks: boolean }>;
	readonly byRole: boolean;
	readonly random?: () => number;
}): PodaShadowChoice | null {
	const role = roleOf(params.chosen.slot);
	const known = params.agents.filter((agent) => {
		const standing = params.standings.get(agent.slot);
		return roleOf(agent.slot) === role && agent.canWrite === params.chosen.canWrite && params.problems?.get(agent.slot)?.blocks !== true && standing !== undefined && standing.runs >= MIN_RUNS_TO_SAY;
	});
	const chosen = params.standings.get(params.chosen.slot);
	if (!chosen || !known.some((agent) => agent.slot === params.chosen.slot)) return null;
	const best = Math.max(...known.map((agent) => params.standings.get(agent.slot)!.chance));
	// One clearly better than the agent asked for: that is a choice to say, not a draw.
	if (best - chosen.chance >= TIE_MARGIN) return null;
	const even = known.filter((agent) => best - params.standings.get(agent.slot)!.chance < TIE_MARGIN);
	if (even.length < 2) return null;
	const random = params.random ?? Math.random;
	const options = even.map((agent) => params.standings.get(agent.slot)!);
	const timed = options.every((standing) => standing.recentMs.length >= MIN_RUNS_TO_SAY);
	const draw = (): PodaAgentStanding => {
		let first = options[0]!;
		let least = Infinity;
		for (const standing of options) {
			const chance = Math.max(sampleBeta(standing.alpha, standing.beta, random), 0.01);
			const times = standing.recentMs;
			const untilGood = (timed ? times[Math.min(times.length - 1, Math.floor(random() * times.length))]! : 1) / chance;
			if (untilGood < least) {
				least = untilGood;
				first = standing;
			}
		}
		return first;
	};
	const pick = draw();
	let same = 0;
	for (let times = 0; times < SHADOW_DRAWS; times++) if (draw() === pick) same += 1;
	return {
		among: even.map((agent) => agent.slot),
		pick: pick.slot,
		byRole: params.byRole,
		wins: Math.round((same / SHADOW_DRAWS) * 100) / 100,
		...(timed ? { policy: 2 as const, usualMs: { asked: Math.round(median(chosen.recentMs)), pick: Math.round(median(pick.recentMs)) } } : {}),
	};
}

/**
 * Whether the agent asked for could be even with another of its role, whichever of them turn out blocked: another one PODA
 * knows, that can do the same, within the margin of it. Without that, nothing is drawn and quota need not be read.
 */
export function couldBeEven(params: {
	readonly chosen: { readonly slot: string; readonly canWrite: boolean };
	readonly agents: readonly { readonly slot: string; readonly canWrite: boolean }[];
	readonly standings: ReadonlyMap<string, PodaAgentStanding>;
}): boolean {
	const chosen = params.standings.get(params.chosen.slot);
	if (!chosen || chosen.runs < MIN_RUNS_TO_SAY) return false;
	const role = roleOf(params.chosen.slot);
	return params.agents.some((agent) => {
		const standing = params.standings.get(agent.slot);
		return agent.slot !== params.chosen.slot && roleOf(agent.slot) === role && agent.canWrite === params.chosen.canWrite && standing !== undefined && standing.runs >= MIN_RUNS_TO_SAY && Math.abs(standing.chance - chosen.chance) < TIE_MARGIN;
	});
}

/** A draw from Beta(a, b): two Gamma draws. */
export function sampleBeta(a: number, b: number, random: () => number = Math.random): number {
	if (!(a > 0 && b > 0 && Number.isFinite(a) && Number.isFinite(b))) return 0.5;
	const x = sampleGamma(a, random);
	const y = sampleGamma(b, random);
	return x + y > 0 ? x / (x + y) : 0.5;
}

/** A draw from Gamma(shape, 1), by Marsaglia and Tsang; below 1, from Gamma(shape + 1). */
function sampleGamma(shape: number, random: () => number): number {
	if (shape < 1) return sampleGamma(shape + 1, random) * Math.pow(Math.max(random(), Number.MIN_VALUE), 1 / shape);
	const d = shape - 1 / 3;
	const c = 1 / Math.sqrt(9 * d);
	// Bounded: a random source that never gives a usable draw ends at the mean instead of looping.
	for (let tries = 0; tries < 1000; tries++) {
		// A normal draw, by Box and Muller.
		const x = Math.sqrt(-2 * Math.log(Math.max(random(), Number.MIN_VALUE))) * Math.cos(2 * Math.PI * random());
		let v = 1 + c * x;
		if (v <= 0) continue;
		v = v * v * v;
		const u = Math.max(random(), Number.MIN_VALUE);
		if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
	}
	return shape;
}

/** `4-6 min`, or `under 1 min`: half of the runs take that. */
export function minutesBetween({ low, high }: { readonly low: number; readonly high: number }): string {
	const [from, to] = [Math.round(low / 60_000), Math.round(high / 60_000)];
	return to < 1 ? "under 1 min" : from === to ? `${to} min` : `${from}-${to} min`;
}

/** What PODA learned of one agent, for the listing, or "" when it knows too little. That it does not start is said apart: it is not its quality. */
export function standingNote(standing: PodaAgentStanding | undefined): string {
	if (!standing) return "";
	const usual = standing.usualTokens !== null ? `, usually ${shortTokens(standing.usualTokens)} tokens` : "";
	// That nobody found a problem is not that somebody looked: how many were checked is said beside it.
	const partial = standing.testedPartial > 0 ? `, ${standing.testedPartial} probadas (parcial)` : "";
	const quality = standing.runs >= MIN_RUNS_TO_SAY ? ` · lately ${standing.good} of ${standing.runs} went well (${standing.verified} verified${partial})${usual}${standing.usualMs ? `, ${minutesBetween(standing.usualMs)}` : ""}` : "";
	const unattributed = standing.unattributed > 0 ? ` · ${standing.unattributed} problem${standing.unattributed === 1 ? "" : "s"} unattributed` : "";
	return `${quality}${unattributed}${standing.notStartedInRow >= MIN_START_FAILURES_TO_SAY ? ` · did not start the last ${standing.notStartedInRow} times` : ""}`;
}

/**
 * For each role with two or more agents known well enough, the one that has gone best lately, when it is clearly better.
 * Said, never applied: the orchestrator chooses, and idu-pi still checks quota and data.
 */
export function bestByRole(slots: readonly string[], standings: ReadonlyMap<string, PodaAgentStanding>): string[] {
	const byRole = new Map<string, PodaAgentStanding[]>();
	const unclear = new Set<string>();
	for (const slot of slots) {
		const standing = standings.get(slot);
		if (standing && standing.unattributed > 0) unclear.add(roleOf(slot));
		if (!standing || standing.runs < MIN_RUNS_TO_SAY) continue;
		byRole.set(roleOf(slot), [...(byRole.get(roleOf(slot)) ?? []), standing]);
	}
	const lines: string[] = [];
	for (const [role, known] of [...byRole].sort(([a], [b]) => a.localeCompare(b))) {
		if (known.length < 2 || unclear.has(role)) continue;
		const sorted = [...known].sort((a, b) => b.chance - a.chance);
		const [best, next] = sorted;
		if (best!.chance - next!.chance < TIE_MARGIN) continue;
		lines.push(`${role}: ${best!.slot} has gone best lately (${best!.good} of ${best!.runs} went well).`);
	}
	return lines;
}

/** The shadow predictor comparison, in a few lines; nothing when there are no new cases to compare. */
function armarioShadowLines(armario: readonly ArmarioRecord[]): string[] {
	const compared = compareArmarioShadow(armario).filter((entry) => entry.active.cases > 0);
	if (compared.length === 0) return [];
	const label: Record<ArmarioFamily, string> = { codegraph: "codegraph", memoria: "memoria", servers: "resto de servidores", skills: "skills" };
	return [
		"Predictor en sombra (evidencia combinada; la activa sigue siendo la de palabra más fuerte y nada se activa solo):",
		...compared.map((entry) => `· ${label[entry.family]}: ${entry.active.cases} casos · activa ${tallySaid(entry.active)}${entry.recovered ? `, ${entry.recovered} de ellas recuperadas bajo demanda` : ""} · sombra ${tallySaid(entry.shadow)}${tradeSaid(entry.active, entry.shadow)}${entry.ready ? " · lista para activar" : ""}`),
	];
}

type PredictorTally = Pick<ArmarioShadowTally, "hits" | "unused" | "misses">;

/** Precision is how much of what it gave was used; coverage, how much of what was used it had given. Neither says it alone. */
function tallySaid({ hits, unused, misses }: PredictorTally): string {
	const part = (of: number, all: number): string => (all > 0 ? `${Math.round((of / all) * 100)} %` : "sin datos");
	return `${hits} aciertos, ${unused} sin uso, ${misses} omisiones (precisión ${part(hits, hits + unused)}, cobertura ${part(hits, hits + misses)})`;
}

/** What the more selective one saves for each thing more that it leaves out: it is worth it while recovering one costs less than that. */
function tradeSaid(active: PredictorTally, shadow: PredictorTally): string {
	const [saved, more] = [active.unused - shadow.unused, shadow.misses - active.misses];
	return saved > 0 && more > 0 ? ` · la sombra ahorra ${(saved / more).toFixed(1).replace(/\.0$/, "").replace(".", ",")} sin uso por cada omisión de más` : "";
}

export interface OrchestratorLearning {
	/** Needs of a kind that PODA could name, and what came of them. */
	readonly needs: number;
	readonly readHere: number;
	readonly pointed: number;
	/** Without a way when it asked, by kind; `solvedLater` of them found another one in the same turn. */
	readonly unmet: ReadonlyMap<string, number>;
	readonly solvedLater: number;
	readonly insufficient: number;
	/** Of a source that the user had authorized before, and asked for again in the same turn. */
	readonly reused: number;
	readonly again: number;
	readonly reasons: ReadonlyMap<string, number>;
	/** Turns where both predictors chose, and what was used after that. */
	readonly turns: number;
	readonly active: PredictorTally;
	readonly shadow: PredictorTally;
	/** Used though the active one had not said it, and how long that took. Each one is at most one call of `idu_do` more. */
	readonly recovered: number;
	readonly recoveredMs: number;
	/** Characters that PODA's own lines added to the context, and of them those of names that nobody used, by variant. */
	readonly chars: number;
	readonly unusedChars: { readonly active: number; readonly shadow: number };
}

/**
 * What the calls of the orchestrator show, turn by turn and apart from the agents: they work in another place, with another cost. A name
 * that PODA gave whatever the predictor said (who gives a kind of access) counts for both, and one that PODA itself used counts for none.
 * What it did not ask for is not known. Pure: it decides nothing and changes no predictor.
 */
export function orchestratorLearning(history: readonly PodaDelegationRecord[]): OrchestratorLearning {
	const add = (map: Map<string, number>, key: string, by = 1): void => void map.set(key, (map.get(key) ?? 0) + by);
	const [unmet, reasons] = [new Map<string, number>(), new Map<string, number>()];
	const tally = () => ({ hits: 0, unused: 0, misses: 0 });
	const out = { needs: 0, readHere: 0, pointed: 0, solvedLater: 0, insufficient: 0, reused: 0, again: 0, turns: 0, active: tally(), shadow: tally(), recovered: 0, recoveredMs: 0, chars: 0, unusedChars: { active: 0, shadow: 0 } };
	const turns = new Map<string, { active: Set<string>; shadow: Set<string>; both: Set<string>; apart: Set<string>; used: Set<string>; judged: boolean }>();
	const names = (list: readonly string[] | undefined): string[] => (Array.isArray(list) ? list.filter((name) => /^(?:server|skill):/.test(name)) : []);
	for (const record of history) {
		const use = record.kind === "direct" ? record.capability : undefined;
		if (!use) continue;
		if (use.reason && (use.unmet || use.insufficient)) add(reasons, use.reason);
		if (use.insufficient) out.insufficient += 1;
		if (use.reused) out.reused += 1;
		if (use.again) out.again += 1;
		if (use.phase === "need" && use.kind) {
			out.needs += 1;
			if (use.used) out.readHere += 1;
			else if (use.unmet) add(unmet, use.kind);
			else out.pointed += 1;
		}
		if (use.phase === "need" && !use.used) out.chars += use.chars ?? 0;
		if (use.phase === "use" && use.recovered) {
			out.recovered += 1;
			out.recoveredMs += use.ms ?? 0;
		}
		const short = use.instead?.startsWith("need ") ? use.instead.slice(5) : null;
		if (short && (unmet.get(short) ?? 0) > 0) {
			add(unmet, short, -1);
			out.solvedLater += 1;
		}
		if (!record.parent) continue;
		const turn = turns.get(record.parent) ?? { active: new Set(), shadow: new Set(), both: new Set(), apart: new Set(), used: new Set(), judged: false };
		turns.set(record.parent, turn);
		if (use.phase === "need") {
			if (use.used) for (const name of names(use.selected ? [use.selected] : [])) turn.apart.add(name);
			else if (use.shadow) {
				turn.judged = true;
				for (const name of names(use.predicted)) turn.active.add(name);
				for (const name of names(use.shadow)) turn.shadow.add(name);
				for (const name of names(use.available ? [use.available] : [])) turn.both.add(name);
			}
		} else if (turn.judged && use.used) for (const name of names(use.selected ? [use.selected] : [])) turn.used.add(name);
	}
	for (const turn of turns.values()) {
		if (!turn.judged) continue;
		out.turns += 1;
		for (const variant of ["active", "shadow"] as const) {
			for (const name of new Set([...turn[variant], ...turn.both, ...turn.used])) {
				if (turn.apart.has(name)) continue;
				const given = turn[variant].has(name) || turn.both.has(name);
				const what = !given ? "misses" : turn.used.has(name) ? "hits" : "unused";
				out[variant][what] += 1;
				// As the line says it: `server x (armario {"server":"x"})`.
				if (what === "unused") out.unusedChars[variant] += name.length * 2 + 18;
			}
		}
	}
	return { ...out, unmet: new Map([...unmet].filter(([, times]) => times > 0)), reasons };
}

export interface CapabilityShadowMeasure {
	readonly kind: string;
	readonly needs: number;
	readonly predicted: number;
	/** Precision and coverage are null (shown as "sin dato") when their denominator is zero. */
	readonly precision: number | null;
	readonly precisionDen: number;
	readonly coverage: number | null;
	readonly coverageDen: number;
	readonly recovered: number;
	readonly recoveredMeasured: number;
	readonly recoveredMs: number | null;
	readonly recoveredTokens: number | null;
	readonly recoveryText: string;
}

export interface ShadowMeasures {
	readonly coveredDays: number | null;
	readonly windowDays: number;
	readonly requests: number;
	readonly prediction: number;
	readonly uses: number;
	readonly alternatives: number;
	readonly useful: number;
	readonly noAnswer: number;
	readonly repeated: number;
	readonly avoidedRecall: number;
	readonly avoidedRepeat: number;
	readonly decisions: number;
	readonly reads: ReturnType<typeof summarizeReadSizes>;
	readonly capabilities: readonly CapabilityShadowMeasure[];
}

const pctText = (value: number | null, denominator: number): string => (value === null || denominator === 0 ? "sin dato (0 de 0)" : `${Math.round(value * 100)} % (${denominator})`);
const measuredText = (value: number | null, unit: string): string => (value === null ? "desconocido" : `${Math.round(value)} ${unit}`);

/**
 * Shadow measures over the last 30 days. Pure over records and read sizes: never changes selection or permissions,
 * stores no text or paths, and always carries its denominator or "sin dato".
 */
export function shadowMeasures(history: readonly PodaDelegationRecord[], reads: readonly PodaReadSize[] = readPodaReadSizes(), nowMs: number = Date.now(), windowDays = 30): ShadowMeasures {
	const since = nowMs - windowDays * DAY_MS;
	const lately = history.filter((record) => {
		if (record.kind === "turn" || record.kind === "aux") return false;
		const at = Date.parse(record.at);
		return Number.isFinite(at) && at >= since && at <= nowMs;
	});
	const oldest = lately.reduce((min, record) => Math.min(min, Date.parse(record.at)), Number.POSITIVE_INFINITY);
	const coveredDays = lately.length > 0 && Number.isFinite(oldest) ? Math.min(windowDays, Math.max(0, (nowMs - oldest) / DAY_MS)) : null;
	const seen = orchestratorLearning(lately);
	const runs = lately.filter((record) => record.kind === "run" && outcomeOf(record) !== "not_started").length;
	const held = lately.filter((record) => record.kind === "held");
	const decisions = runs + held.length;
	const avoidedRecall = held.filter((record) => record.labels.includes("recall")).length;
	const avoidedRepeat = held.filter((record) => record.labels.includes("repeat")).length;
	const kinds = new Map<string, { needs: number; predicted: number; used: number; predictedUsed: number; misses: number; recovered: { ms: number | null; chars: number | null }[] }>();
	const bucket = (kind: string) => {
		const found = kinds.get(kind) ?? { needs: 0, predicted: 0, used: 0, predictedUsed: 0, misses: 0, recovered: [] };
		kinds.set(kind, found);
		return found;
	};
	let alternatives = 0;
	for (const record of lately) {
		const use = record.kind === "direct" ? record.capability : undefined;
		if (!use) continue;
		if (use.instead) alternatives += 1;
		if (use.recovered) {
			const short = use.instead?.startsWith("need ") ? use.instead.slice(5) : null;
			if (short) bucket(short).recovered.push({ ms: typeof use.ms === "number" && Number.isFinite(use.ms) ? use.ms : null, chars: typeof use.chars === "number" && Number.isFinite(use.chars) ? use.chars : null });
			else if (use.kind) bucket(use.kind).recovered.push({ ms: typeof use.ms === "number" && Number.isFinite(use.ms) ? use.ms : null, chars: typeof use.chars === "number" && Number.isFinite(use.chars) ? use.chars : null });
		}
		if (use.phase !== "need" || !use.kind) continue;
		const entry = bucket(use.kind);
		entry.needs += 1;
		const predicted = (use.predicted?.length ?? 0) > 0 || use.available !== undefined;
		if (predicted) entry.predicted += 1;
		if (use.used) {
			entry.used += 1;
			if (predicted) entry.predictedUsed += 1;
			else entry.misses += 1;
		}
	}
	const capabilities: CapabilityShadowMeasure[] = [...kinds].sort(([a], [b]) => a.localeCompare(b)).map(([kind, entry]) => {
		const measured = entry.recovered.filter((item) => item.ms !== null);
		const tokens = entry.recovered.map((item) => (item.chars === null ? null : item.chars / 4)).filter((value): value is number => value !== null);
		const recoveredMs = measured.length > 0 ? measured.reduce((sum, item) => sum + (item.ms ?? 0), 0) / measured.length : null;
		const recoveredTokens = tokens.length > 0 ? tokens.reduce((sum, value) => sum + value, 0) / tokens.length : null;
		const count = entry.recovered.length;
		const recoveryText =
			count === 0
				? "sin omisiones recuperadas"
				: measured.length < count || tokens.length < count
					? `desconocido (medido en ${Math.min(measured.length, tokens.length)} de ${count})`
					: `${count}: ${Math.round(recoveredMs ?? 0)} ms y ~${Math.round(recoveredTokens ?? 0)} tokens hasta respuesta útil`;
		return {
			kind,
			needs: entry.needs,
			predicted: entry.predicted,
			precision: entry.predicted > 0 ? entry.predictedUsed / entry.predicted : null,
			precisionDen: entry.predicted,
			coverage: entry.predictedUsed + entry.misses > 0 ? entry.predictedUsed / (entry.predictedUsed + entry.misses) : null,
			coverageDen: entry.predictedUsed + entry.misses,
			recovered: count,
			recoveredMeasured: Math.min(measured.length, tokens.length),
			recoveredMs,
			recoveredTokens,
			recoveryText,
		};
	});
	const readSummary = summarizeReadSizes(reads, nowMs, windowDays);
	return {
		coveredDays,
		windowDays,
		requests: seen.needs,
		prediction: seen.active.hits + seen.active.unused + seen.active.misses,
		uses: seen.readHere,
		alternatives: alternatives + seen.solvedLater,
		useful: seen.readHere + seen.solvedLater + seen.recovered,
		noAnswer: [...seen.unmet.values()].reduce((sum, value) => sum + value, 0),
		repeated: seen.again,
		avoidedRecall,
		avoidedRepeat,
		decisions,
		reads: readSummary,
		capabilities,
	};
}

function shadowMeasureLines(measures: ShadowMeasures): string[] {
	const coverage = measures.coveredDays === null ? "sin dato" : `${measures.coveredDays.toFixed(1).replace(".", ",")} de ${measures.windowDays} días`;
	const den = (part: number, total: number): string => (total === 0 ? "sin dato (0 de 0)" : `${part} de ${total}`);
	const reads = measures.reads;
	const network = reads.requests === null ? "sin dato" : `${reads.requests} peticiones de red, ${reads.received ?? 0} bytes recibidos (medido en ${reads.requestsMeasured} de ${reads.records} lecturas)`;
	const reuse = reads.reusedOf === 0 ? "reutilización sin dato (0 de 0)" : `${reads.reused} de ${reads.reusedOf} lecturas ya estaban aquí`;
	return [
		`Medidas en sombra · cobertura ${coverage} (${den(measures.reads.records, measures.reads.records)} lecturas): siguen sin cambiar elección ni permisos.`,
		`· Petición ${measures.requests} · predicción ${measures.prediction} · uso ${measures.uses} · alternativa ${measures.alternatives} · utilidad ${measures.useful} · sin respuesta ${measures.noAnswer} · repetidas ${den(measures.repeated, measures.requests)}.`,
		`· Red: ${network} · ${reuse} · bytes ${reads.bytes}, recorte ${reads.cut}${reads.failed ? `, fallidas ${reads.failed}` : ""} · sin dato cuando no se midió.`,
		`· Agentes evitados: memoria ${den(measures.avoidedRecall, measures.decisions)}, repetición ${den(measures.avoidedRepeat, measures.decisions)}; consultas repetidas ${den(measures.repeated, measures.requests)}.`,
		...(measures.capabilities.length
			? [
					"· Por capacidad:",
					...measures.capabilities.map(
						(entry) =>
							`  ${entry.kind}: ${entry.needs} peticiones, ${entry.predicted} con predicción · precisión ${pctText(entry.precision, entry.precisionDen)} · cobertura ${pctText(entry.coverage, entry.coverageDen)} · coste de recuperar omisión ${entry.recoveryText}`,
					),
				]
			: []),
	];
}

const KIND_SAID: Readonly<Record<string, string>> = { docs: "documentación", source_code: "código remoto", repository: "repositorio", commit: "commit", release: "versiones", pull_request: "pull request", issue: "issue", web_search: "búsqueda web", web_page: "página web", project_file: "archivo del proyecto", external_file: "archivo de fuera" };
const REASON_SAID: Readonly<Record<string, string>> = { outside_default_limit: "fuera del límite predeterminado", not_checked: "sin comprobar", not_configured: "no configurado", temporarily_unavailable: "no respondió (error de transporte)", needs_authorization: "hacía falta que tú lo pidieras", not_found_or_private: "no existe o es privado", rate_limited: "límite del proveedor", incompatible: "incompatible", insufficient_source: "fuente insuficiente", not_in_cli: "no está en esa CLI", explicitly_denied: "denegado" };

/** What the orchestrator needed, in a few lines; nothing until there is something. */
function orchestratorLines(lately: readonly PodaDelegationRecord[]): string[] {
	const seen = orchestratorLearning(lately);
	if (seen.needs + seen.turns + seen.insufficient + seen.reasons.size === 0) return [];
	const listed = (map: ReadonlyMap<string, number>, said: Readonly<Record<string, string>>): string => [...map].sort((a, b) => b[1] - a[1]).map(([key, times]) => `${said[key] ?? "otro"} ${times}`).join(", ");
	const without = [...seen.unmet.values()].reduce((sum, times) => sum + times, 0);
	return [
		"Orquestador (aparte de los agentes; lo que muestran sus llamadas, no lo que pensó):",
		`· ${seen.needs} necesidades reconocidas: ${seen.readHere} respondidas en la misma llamada, ${seen.pointed} con una vía indicada, ${seen.solvedLater} respondidas después por otra vía y ${without} sin respuesta${without ? ` (${listed(seen.unmet, KIND_SAID)})` : ""}. Que haya respuesta no prueba que bastara${seen.again ? `: ${seen.again} se pidieron otra vez en el mismo turno` : ""}.`,
		...(seen.reused ? [`· ${seen.reused} usaron una fuente que ya habías autorizado en la tarea, sin volver a pedirte nada.`] : []),
		...(seen.reasons.size ? [`· Por qué no: ${listed(seen.reasons, REASON_SAID)}.`] : []),
		...(seen.turns
			? [
					`· Predicción en ${seen.turns} turnos: activa ${tallySaid(seen.active)} · sombra ${tallySaid(seen.shadow)}${tradeSaid(seen.active, seen.shadow)}.`,
					`· ${seen.recovered} omisiones recuperadas bajo demanda${seen.recovered ? ` (como mucho una llamada más a idu_do cada una; ${Math.round(seen.recoveredMs / seen.recovered)} ms de media)` : ""}. Contexto de estas líneas: ~${shortTokens(seen.chars / 4)} tokens; sin uso, ~${shortTokens(seen.unusedChars.active / 4)} la activa y ~${shortTokens(seen.unusedChars.shadow / 4)} la sombra.`,
				]
			: []),
	];
}

/** What PODA learned lately, as /aprendizaje says it. */
export function learningSummary(history: readonly PodaDelegationRecord[], nowMs: number, armario: readonly ArmarioRecord[] = [], stageOptions: EvidenceStageOptions = {}, reads: readonly PodaReadSize[] = readPodaReadSizes()): string {
	const lately = history.filter((record) => {
		if (record.kind === "turn" || record.kind === "aux") return false;
		const age = nowMs - Date.parse(record.at);
		return age >= 0 && age <= LATELY_DAYS * DAY_MS;
	});
	if (lately.length === 0) {
		const shadow = armarioShadowLines(armario);
		return ["PODA todavía no aprendió nada: no hay delegaciones de los últimos 30 días.", ...(shadow.length ? ["", ...shadow] : [])].join("\n");
	}
	const sent = lately.filter((record) => record.kind === "run");
	const ended = (outcome: PodaRunOutcome): number => sent.filter((record) => outcomeOf(record) === outcome).length;
	const runs = sent.filter((record) => outcomeOf(record) !== "not_started");
	const [notStarted, stopped, unknown] = [ended("not_started"), ended("stopped"), ended("unknown")];
	const checked = verifiedRuns(history, stageOptions);
	const verified = sent.filter((record) => record.runId && checked.has(record.runId)).length;
	// An audit PODA did not start because it had no changes to give was not answered by PODA either.
	const held = lately.filter((record) => record.kind === "held" && !record.verdict);
	const unproven = lately.filter((record) => record.verdict && UNPROVEN.has(record.verdict));
	const notStartedAudits = unproven.filter((record) => record.kind === "held").length;
	const count = (label: PodaDelegationLabel): number => lately.filter((record) => record.labels.includes(label)).length;
	const repeats = held.filter((record) => record.labels.includes("repeat")).length;
	const recalls = held.filter((record) => record.labels.includes("recall")).length;
	const audits = lately.filter((record) => isConclusiveAudit(record) && (record.audited || record.attributed || record.unattributed || record.orchestrator));
	const unowned = unownedProblems(audits);
	const fromOrchestrator = unowned.orchestrator;
	// Several audits of the same work count the most any one of them found, as for each agent.
	const found = [...defectsByRun(audits).values()].reduce((sum, value) => sum + value, 0);
	const unattributedFound = unowned.unattributed;
	// Only turns where agents worked: a correction of an answer the orchestrator gave alone says nothing of them.
	const worked = new Set(history.filter((record) => record.kind === "run" && record.parent && outcomeOf(record) !== "not_started").map((record) => record.parent!));
	const corrections = new Set(lately.filter((record) => record.kind === "correction" && record.parent && worked.has(record.parent)).map((record) => record.parent!));
	// Blamed from the whole record: the run of a turn corrected lately may be older than the window, and is still that run.
	const blamed = [...corrections].filter((turn) => correctedRun(history, turn)).length;
	const lines = [
		`Lo que PODA aprendió en los últimos ${LATELY_DAYS} días:`,
		`· ${runs.length} delegaciones trabajaron; ${held.length} las respondió PODA sin agente (${repeats} repetidas en el mismo turno, ${recalls} con su memoria).`,
		...(notStarted + stopped + unknown > 0 ? [`· ${notStarted} no arrancaron, ${stopped} se detuvieron y de ${unknown} no se sabe cómo acabaron: por sí solo, eso no cuenta contra el agente.`] : []),
		`· ${count("rerouted")} pasaron a otro agente porque el elegido no tenía cuota o estaba bloqueado.`,
		`· ${count("overconsumed")} gastaron ${OVERCONSUMED_RATIO} veces o más de lo usual en su rol (pellizco): se anota, no cuenta contra el agente.`,
		`· ${audits.length} auditorías revisaron trabajo de agentes y encontraron ${found + unattributedFound + fromOrchestrator} problemas${unattributedFound ? `, ${unattributedFound} sin atribuir` : ""}${fromOrchestrator ? `, ${fromOrchestrator} del orquestador` : ""}; ${verified} trabajos quedaron verificados.`,
		...(unproven.length ? [`· ${unproven.length} auditorías no prueban nada: ${unproven.length - notStartedAudits} bloqueadas, inconclusas o parciales y ${notStartedAudits} que no se lanzaron porque PODA no podía darles los cambios.`] : []),
		`· ${corrections.size} veces dijiste que el resultado de un turno estaba mal; ${blamed} se pudieron atribuir a un agente.`,
	];
	const known = agentStandings(history, nowMs, stageOptions);
	const standings = [...known.values()].sort((a, b) => b.runs - a.runs);
	if (standings.length) {
		lines.push("", "Por agente (ejecuciones que cuentan, bien y entre qué porcentajes puede estar su acierto real, gasto usual, pellizcos, problemas que encontraron los auditores, correcciones tuyas).", "«Bien» es que terminó y nadie le encontró un problema; solo «verificadas» es calidad comprobada:");
		for (const standing of standings) {
			const apart = [
				[standing.incomplete, "incompletas"],
				[standing.tested - standing.testedPartial, "probadas"],
				[standing.testedPartial, "probadas (parcial)"],
				[standing.audited, "auditadas"],
				[standing.verified, "verificadas"],
				[standing.notStarted, "sin arrancar"],
				[standing.stopped, "detenidas"],
				[standing.unknown, "sin saberse"],
			].flatMap(([times, what]) => (times ? [` · ${times} ${what}`] : []));
			const unattributed = standing.unattributed > 0 ? ` · ${standing.unattributed} problem${standing.unattributed === 1 ? "" : "s"} unattributed` : "";
			const range = successRange(standing.good, standing.runs);
			const sure = standing.runs > 0 ? ` (${Math.round(range.low * 100)}-${Math.round(range.high * 100)} %)` : "";
			lines.push(
				`${standing.slot.padEnd(11)} ${String(standing.runs).padStart(3)} · ${standing.good} bien${sure} · ${standing.usualTokens !== null ? `${shortTokens(standing.usualTokens)} tokens` : "gasto sin datos"} · ${standing.overconsumed} pellizcos · ${standing.defects} problemas · ${standing.corrected} correcciones${unattributed}${apart.join("")}`,
			);
		}
	}
	const timed = standings.filter((standing) => standing.usualMs !== null);
	if (timed.length) {
		lines.push("", "Velocidad (la mitad de sus trabajos terminados tarda entre los dos tiempos; no es calidad):");
		for (const standing of timed) lines.push(`${standing.slot.padEnd(11)} ${minutesBetween(standing.usualMs!).replace("under", "menos de")}${standing.usualWaitMs === null ? "" : ` · suele parar al orquestador ${minutesBetween({ low: standing.usualWaitMs, high: standing.usualWaitMs }).replace("under", "menos de")}`}`);
	}
	const absent = standings.filter((standing) => standing.notStartedInRow >= MIN_START_FAILURES_TO_SAY);
	if (absent.length) lines.push("", "Disponibilidad (no es calidad):", ...absent.map((standing) => `· ${standing.slot} no arrancó las últimas ${standing.notStartedInRow} veces.`));
	const best = bestByRole(
		standings.map((standing) => standing.slot),
		known,
	);
	if (best.length) lines.push("", "Lo que el orquestador ve al elegir:", ...best.map((line) => `· ${line}`));
	lines.push(...shadowLines(history, lately));
	const armarioShadow = armarioShadowLines(armario);
	if (armarioShadow.length > 0) lines.push("", ...armarioShadow);
	const ofOrchestrator = orchestratorLines(lately);
	if (ofOrchestrator.length > 0) lines.push("", ...ofOrchestrator);
	if (lately.some((record) => record.kind !== "turn" && record.kind !== "aux")) {
		const measures = shadowMeasures(history, reads, nowMs);
		lines.push("", ...shadowMeasureLines(measures));
	}
	lines.push("", "Nada de esto cambia a quién se envía ni qué se permite: el orquestador lo ve y decide.");
	return lines.join("\n");
}
