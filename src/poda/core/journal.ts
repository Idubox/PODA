/**
 * PODA Core — what a run did, line by line, in `<IDU_HOME>/poda/core/`: never in the project.
 *
 * A request is written down before it leaves: if everything ends there, it is known that it may have been charged. The text of the files
 * read is not kept, only where they were read and the hash of it, nor is the task, only its hash; what the model said is kept without keys.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { redactSecretsDeep } from "../../security-scan.js";
import { podaDurableAppend } from "../p07-5-reservation-recovery.js";
import type { TokenAccount } from "../terminal/token-accounting.js";
import type { ToolCall } from "./chat-provider.js";
import type { CoreEvent, CoreEventBody, CoreEvidence, CoreOutcome } from "./contract.js";

export const coreJournalDir = (home = getIduHome()): string => join(home, "poda", "core");
export const RUN_ID = /^CORE-\d{14}-[a-z0-9.-]{1,40}-[0-9a-f]{8}$/;
/** Version of the journal format written from now on. Version 1 is every journal that did not say one. */
export const JOURNAL_VERSION = 2;

export function newRunId(alias: string, now = new Date()): string {
	return `CORE-${now.toISOString().replace(/\D/g, "").slice(0, 14)}-${alias}-${randomBytes(4).toString("hex")}`;
}

/** What has to be there to go on with a run, beside its events. */
export type JournalEntry =
	| (CoreEvent & { readonly answer?: { readonly text: string; readonly calls: readonly ToolCall[] } })
	| { readonly kind: "header"; readonly version?: number; readonly runId: string; readonly resumes: string | null; readonly revision: string; readonly task: string; readonly workingDir: string; /** The conversation that asked, without its turn: another one does not go on with it. */ readonly conversation?: string; /** Requests without an answer of the runs that it goes on from, and the most that they may have cost. */ readonly pending: number; readonly pendingTokens: number; /** All the files that those runs had read: what the model said since then may come from any of them. */ readonly read: readonly string[]; /** The process that will make the requests, and when it began. */ readonly pid?: number | null; readonly start?: string | null; /** Requests already issued by the chain before this run. */ readonly requests?: number }
	/** It has all that the run before had: from here on it does something of its own. */
	| { readonly kind: "taken" };

/** Every text of a value, the names of its fields included, changed; its shape stays. */
export function eachText<T>(value: T, change: (text: string) => string): T {
	if (typeof value === "string") return change(value) as T;
	if (Array.isArray(value)) return value.map((item) => eachText(item, change)) as T;
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(Object.entries(value).map(([name, item]) => [change(name), eachText(item, change)])) as T;
}

/** A record that only grows, line by line, without keys. */
export class RunLog {
	readonly path: string;
	#open = true;

	/** `hide`: takes out the key of this very run, which may look like nothing known. */
	constructor(
		runId: string,
		dir = coreJournalDir(),
		readonly hide: (text: string) => string = (text) => text,
	) {
		if (!RUN_ID.test(runId)) throw new Error("identificador de ejecución no válido");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		this.path = join(dir, `${runId}.jsonl`);
		// Of this run alone: one that is there already is of another.
		closeSync(openSync(this.path, "ax", 0o600));
	}

	/** The line is whole on disk before going on, or this throws: the same way of writing as the broker of the missions. */
	protected write(value: object): void {
		this.writeMany([value]);
	}

	/** Several lines land whole with one flush: what is inherited is written once, before anything is published. */
	protected writeMany(values: readonly object[]): void {
		if (!this.#open) throw new Error("el registro de esta ejecución ya se cerró");
		if (values.length === 0) return;
		const text = values.map((value) => JSON.stringify(redactSecretsDeep(eachText(value, this.hide)))).join("\n");
		try {
			podaDurableAppend({ openSync, fstatSync, readSync, writeSync, fsyncSync, closeSync }, this.path, text);
		} catch (err) {
			// A failed write may have left a cut tail: nothing else is written behind it.
			this.#open = false;
			throw err;
		}
	}

	close(): void {
		this.#open = false;
	}
}

export class CoreJournal extends RunLog {
	#seq = 0;

	header(value: Omit<Extract<JournalEntry, { kind: "header" }>, "kind">): void {
		this.write({ kind: "header", version: JOURNAL_VERSION, ...value } satisfies JournalEntry);
	}

	taken(): void {
		this.write({ kind: "taken" } satisfies JournalEntry);
	}

	/** Throws when it cannot be written: what is not written down does not go on. */
	event(body: CoreEventBody, answer?: { readonly text: string; readonly calls: readonly ToolCall[] }): CoreEvent {
		const event = { seq: ++this.#seq, at: new Date().toISOString(), ...body } as CoreEvent;
		this.write((answer ? { ...event, answer } : event) satisfies JournalEntry);
		return eachText(event, this.hide);
	}

	/** Header and all inherited events land together with one flush, before the successor is published. */
	headerAndEvents(
		value: Omit<Extract<JournalEntry, { kind: "header" }>, "kind">,
		entries: readonly { readonly body: CoreEventBody; readonly answer?: { readonly text: string; readonly calls: readonly ToolCall[] } }[],
	): CoreEvent[] {
		const at = new Date().toISOString();
		const values: JournalEntry[] = [{ kind: "header", version: JOURNAL_VERSION, ...value } satisfies JournalEntry];
		const events: CoreEvent[] = [];
		for (const one of entries) {
			const event = { seq: ++this.#seq, at, ...one.body } as CoreEvent;
			values.push((one.answer ? { ...event, answer: one.answer } : event) satisfies JournalEntry);
			events.push(eachText(event, this.hide));
		}
		this.writeMany(values);
		return events;
	}

	/** All inherited events land with one flush before the successor is published. */
	events(entries: readonly { readonly body: CoreEventBody; readonly answer?: { readonly text: string; readonly calls: readonly ToolCall[] } }[]): CoreEvent[] {
		const at = new Date().toISOString();
		const values: JournalEntry[] = [];
		const events: CoreEvent[] = [];
		for (const one of entries) {
			const event = { seq: ++this.#seq, at, ...one.body } as CoreEvent;
			values.push((one.answer ? { ...event, answer: one.answer } : event) satisfies JournalEntry);
			events.push(eachText(event, this.hide));
		}
		this.writeMany(values);
		return events;
	}
}

export interface CompactedItem {
	readonly call: string;
	readonly what: string;
	/** Null only in an old journal that did not keep the exact line. */
	readonly line: string | null;
	readonly answer: number;
	/** Where the compacted reading looked, kept so a later continuation inherits it as evidence. */
	readonly evidence?: readonly CoreEvidence[];
}

export interface EarlierEvent {
	readonly body: CoreEventBody;
	readonly answer?: { readonly text: string; readonly calls: readonly ToolCall[] };
}

/** The result of one call, as the journal left it: exactly one of done, denied or missing. */
export interface EarlierCall {
	readonly call: ToolCall;
	readonly answer: number;
	readonly key: string;
	readonly requested?: CoreEventBody & { readonly kind: "tool_requested" };
	readonly result:
		| { readonly kind: "done"; readonly body: CoreEventBody & { readonly kind: "tool_done" }; readonly evidence: readonly CoreEvidence[]; readonly note: string; readonly reading: string }
		| { readonly kind: "denied"; readonly body: CoreEventBody & { readonly kind: "tool_denied" }; readonly why: string }
		| { readonly kind: "missing" };
}

export interface EarlierAnswer {
	readonly body: CoreEventBody & { readonly kind: "model_answer" };
	readonly answer: { readonly text: string; readonly calls: readonly ToolCall[] };
	readonly number: number;
	readonly calls: readonly EarlierCall[];
}

export type EarlierTimeline =
	| { readonly kind: "answer"; readonly answer: EarlierAnswer }
	| { readonly kind: "compacted"; readonly body: CoreEventBody & { readonly kind: "tool_compacted" } }
	| { readonly kind: "body"; readonly body: CoreEventBody };

export interface EarlierRun {
	readonly revision: string;
	readonly task: string;
	readonly workingDir: string;
	readonly conversation?: string;
	/** `tokens`: what counted for each one, whether or not the provider said it. */
	readonly answers: readonly { readonly text: string; readonly calls: readonly ToolCall[]; readonly account: TokenAccount | null; readonly tokens: number }[];
	/** What was paid for answers that were thrown away, since they were written with something that the user had just taken away. */
	readonly discarded: readonly { readonly account: TokenAccount | null; readonly tokens: number }[];
	/** By call: what each one read, to know whether it is still the same. */
	readonly evidence: ReadonlyMap<string, readonly CoreEvidence[]>;
	/** The paths of all that it had read, and of what those before it had, also when it could not be read again. */
	readonly read: readonly string[];
	/** Requests that left and never had an answer, also those of the runs that it went on from. */
	readonly uncertain: number;
	/** The most that those may have cost: whoever goes on has that much less to spend. */
	readonly uncertainTokens: number;
	readonly finished: boolean;
	/** Any `ended` event: its process is not alive any more, whatever the pid says now. */
	readonly ended: boolean;
	readonly hasTaken: boolean;
	readonly resumes: string | null;
	readonly pid: number | null;
	readonly start: string | null;
	/** All requests issued in the chain, including uncertain and discarded ones. */
	readonly requests: number;
	/** The lines that replaced old readings, by `<answer>:<call>`, so they can be rebuilt the same. */
	readonly compacted: ReadonlyMap<string, CompactedItem>;
	/** All the inherited events in their original order, with the answer of each model_answer. */
	readonly events: readonly EarlierEvent[];
	/** Identities of the readings that a request that really shipped carried: only those count as seen. */
	readonly delivered: ReadonlySet<string>;
	/** By answer and by call: each call has exactly one result, or none if the process died before it. */
	readonly timeline: readonly EarlierTimeline[];
	/** What the header itself declared about the chain before this run. */
	readonly declared: { readonly version: number; readonly pending: number; readonly pendingTokens: number; readonly read: readonly string[]; readonly requests: number };
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export const isPlace = (value: unknown): value is CoreEvidence =>
	isRecord(value) && typeof value.path === "string" && Number.isInteger(value.from) && Number.isInteger(value.to) && (value.from as number) >= 1 && (value.to as number) >= (value.from as number) && typeof value.sha256 === "string";
const areTexts = (value: Record<string, unknown>, ...names: readonly string[]): boolean => names.every((name) => typeof value[name] === "string");
const isKnownText = (value: unknown): boolean => isRecord(value) && typeof value.known === "boolean" && (value.known ? typeof value.value === "string" : typeof value.why === "string");
const MODES: ReadonlySet<unknown> = new Set(["separate", "inclusive", "unknown"]);
export const isAccount = (value: unknown): boolean =>
	value === null ||
	(isRecord(value) && areTexts(value, "harness") && isCount(value.version) && MODES.has(value.cacheAccounting) && MODES.has(value.reasoningAccounting) && (value.costOrigin === null || typeof value.costOrigin === "string") && ["newInput", "inputTotal", "cacheRead", "cacheWrite", "outputVisible", "reasoning", "costUsd"].every((name) => value[name] === null || isCount(value[name])));
const isAnswer = (value: unknown): boolean => isRecord(value) && areTexts(value, "text") && Array.isArray(value.calls) && value.calls.every((call) => isRecord(call) && areTexts(call, "id", "name", "args"));

const OUTCOMES: ReadonlySet<unknown> = new Set<CoreOutcome>(["finished", "incomplete", "failed", "refused", "cancelled", "uncertain"]);

/** Whether a line has all that going on from it takes: with one that has not, the whole record is left alone. */
function isWhole(entry: unknown): boolean {
	if (!isRecord(entry) || typeof entry.kind !== "string") return false;
	if (entry.kind === "header") return false;
	if (entry.kind === "taken") return true;
	if (entry.kind === "model_request") return areTexts(entry, "request") && isCount(entry.tokens) && Number.isInteger(entry.turn) && (entry.turn as number) >= 1 && typeof entry.concluding === "boolean" && (entry.carried === undefined || (Array.isArray(entry.carried) && entry.carried.every((one) => typeof one === "string")));
	if (entry.kind === "model_answer") return areTexts(entry, "request") && isAccount(entry.account) && (entry.answer === undefined || isAnswer(entry.answer)) && isCount(entry.tokens) && isRecord(entry.servedModel) && typeof entry.servedModel.known === "boolean";
	if (entry.kind === "model_failed") return areTexts(entry, "request") && typeof entry.uncertain === "boolean";
	if (entry.kind === "tool_requested") return areTexts(entry, "call", "tool", "what");
	if (entry.kind === "tool_denied") return areTexts(entry, "call", "why");
	if (entry.kind === "tool_done") return areTexts(entry, "call", "note") && (entry.reading === undefined || typeof entry.reading === "string") && Array.isArray(entry.evidence) && entry.evidence.every(isPlace);
	if (entry.kind === "tool_compacted") {
		if (!areTexts(entry, "call", "what")) return false;
		if (entry.line !== undefined && typeof entry.line !== "string") return false;
		if (entry.fromAnswer !== undefined && (!Number.isInteger(entry.fromAnswer) || (entry.fromAnswer as number) < 1)) return false;
		if (entry.evidence !== undefined && !(Array.isArray(entry.evidence) && entry.evidence.every(isPlace))) return false;
		if (entry.items !== undefined && (!Array.isArray(entry.items) || !entry.items.every((item) => isRecord(item) && areTexts(item, "call", "what") && (item.line === undefined || typeof item.line === "string") && (item.fromAnswer === undefined || (Number.isInteger(item.fromAnswer) && (item.fromAnswer as number) >= 1)) && (item.evidence === undefined || (Array.isArray(item.evidence) && item.evidence.every(isPlace)))))) return false;
		return true;
	}
	if (entry.kind === "started") {
		if (!isRecord(entry.destination) || !areTexts(entry.destination, "alias", "role", "engine")) return false;
		const destination = entry.destination as Record<string, unknown>;
		return ["fleet", "cli", "provider", "model", "effort", "account", "profileRevision"].every((name) => isKnownText(destination[name]));
	}
	if (entry.kind === "limit") return typeof entry.limit === "string" && ["turns", "time", "tokens", "repeated"].includes(entry.limit);
	if (entry.kind === "ended") return typeof entry.outcome === "string" && OUTCOMES.has(entry.outcome);
	return false;
}

export type Reduced =
	| { readonly ok: true; readonly run: EarlierRun }
	| { readonly ok: false; readonly why: string };

interface MutableCall {
	readonly call: ToolCall;
	readonly answer: number;
	readonly key: string;
	requested?: CoreEventBody & { readonly kind: "tool_requested" };
	result:
		| { readonly kind: "done"; readonly body: CoreEventBody & { readonly kind: "tool_done" }; readonly evidence: readonly CoreEvidence[]; readonly note: string; readonly reading: string }
		| { readonly kind: "denied"; readonly body: CoreEventBody & { readonly kind: "tool_denied" }; readonly why: string }
		| { readonly kind: "missing" };
}
interface MutableAnswer {
	readonly body: CoreEventBody & { readonly kind: "model_answer" };
	readonly answer: { readonly text: string; readonly calls: readonly ToolCall[] };
	readonly number: number;
	readonly calls: MutableCall[];
}
interface MutableTimeline {
	readonly kind: "answer";
	readonly answer: MutableAnswer;
}
type TimelineInternal = MutableTimeline | { readonly kind: "compacted"; readonly body: CoreEventBody & { readonly kind: "tool_compacted" } } | { readonly kind: "body"; readonly body: CoreEventBody };

/**
 * The one interpreter of a run's journal: events in, the state they leave or the reason they are impossible.
 * Pure: it reads nothing from disk and writes nothing. Admission, replay and accounting all use it.
 */
export function reduceJournal(runId: string, entries: readonly unknown[]): Reduced {
	if (!RUN_ID.test(runId)) return { ok: false, why: "identificador de ejecución no válido" };
	const [header, ...rest] = entries;
	const headerOk =
		isRecord(header) &&
		header.kind === "header" &&
		header.runId === runId &&
		areTexts(header, "revision", "task", "workingDir") &&
		(header.conversation === undefined || typeof header.conversation === "string") &&
		(header.resumes === null || typeof header.resumes === "string") &&
		Number.isInteger(header.pending) &&
		(header.pending as number) >= 0 &&
		isCount(header.pendingTokens) &&
		Array.isArray(header.read) &&
		header.read.every((one: unknown) => typeof one === "string") &&
		(header.pid === undefined || header.pid === null || (Number.isInteger(header.pid) && (header.pid as number) > 0)) &&
		(header.start === undefined || header.start === null || typeof header.start === "string") &&
		(header.requests === undefined || isCount(header.requests)) &&
		(header.version === undefined || (Number.isInteger(header.version) && (header.version as number) >= 1 && (header.version as number) <= JOURNAL_VERSION));
	if (!headerOk) return { ok: false, why: "la cabecera del diario no se puede leer" };
	const h = header as Record<string, unknown>;
	if (h.version !== undefined && (h.version as number) > JOURNAL_VERSION) return { ok: false, why: "el diario usa una versión de formato que esta versión no conoce" };
	if (typeof h.resumes === "string" && h.requests === undefined) return { ok: false, why: "la continuación no dice cuántas peticiones llevaba la cadena" };
	const resumes = typeof h.resumes === "string" ? h.resumes : null;
	const version = typeof h.version === "number" ? h.version : 1;
	const declared = {
		version,
		pending: h.pending as number,
		pendingTokens: h.pendingTokens as number,
		read: h.read as readonly string[],
		requests: typeof h.requests === "number" ? h.requests : 0,
	};

	if (!rest.every(isWhole)) return { ok: false, why: "una línea del diario no tiene todos sus datos" };

	const discarded: { account: TokenAccount | null; tokens: number }[] = [];
	const answers: { text: string; calls: readonly ToolCall[]; account: TokenAccount | null; tokens: number }[] = [];
	const compacted = new Map<string, CompactedItem>();
	const waiting = new Map<string, number>();
	const inheritedWaiting = new Map<string, number>();
	const open = new Set<string>();
	const openOwn = new Set<string>();
	const carriedBy = new Map<string, readonly string[]>();
	const delivered = new Set<string>();
	const events: { body: CoreEventBody; answer?: { text: string; calls: readonly ToolCall[] } }[] = [];
	const readings: { id: string; key: string; call: string; evidence: readonly CoreEvidence[] }[] = [];
	const timeline: TimelineInternal[] = [];
	const pendingCalls = new Map<string, MutableCall>();
	let currentCalls: MutableCall[] | null = null;
	let finished = false;
	let ended = false;
	let hasTaken = false;
	let ownRequests = 0;
	let inheritedRequests = 0;
	let inheritedRead = new Set<string>();
	// In a continuation, the events before `taken` are inherited: the header already accounts for what they left pending and counted.
	let inheritedPhase = resumes !== null;

	const closeCalls = (): string | null => {
		if (!currentCalls) return null;
		for (const call of currentCalls) if (call.result.kind === "missing") return "hay una llamada sin resultado en una respuesta que ya terminó";
		currentCalls = null;
		pendingCalls.clear();
		return null;
	};

	for (const one of rest) {
		if (ended) return { ok: false, why: "hay líneas después del final del diario" };
		const entry = one as JournalEntry;
		const { seq, at, answer: _answer, ...bodyOnly } = entry as unknown as Record<string, unknown>;
		const body = bodyOnly as unknown as CoreEventBody;
		if (entry.kind === "model_request") {
			if (open.has(entry.request) || carriedBy.has(entry.request)) return { ok: false, why: "hay una petición repetida o ya cerrada" };
			const pendingCallsError = closeCalls();
			if (pendingCallsError) return { ok: false, why: pendingCallsError };
			open.add(entry.request);
			if (inheritedPhase) {
				inheritedRequests += 1;
				inheritedWaiting.set(entry.request, entry.tokens);
			} else {
				ownRequests += 1;
				openOwn.add(entry.request);
				waiting.set(entry.request, entry.tokens);
			}
			carriedBy.set(entry.request, entry.carried ?? []);
			events.push({ body: { ...body } });
			timeline.push({ kind: "body", body: { ...body } });
		} else if (entry.kind === "model_answer") {
			if (!open.delete(entry.request)) {
				if (resumes !== null && !inheritedPhase && ownRequests === 0) return { ok: false, why: "no se puede demostrar completa la herencia: hay una respuesta después de taken sin su petición heredada" };
				return { ok: false, why: "una respuesta no corresponde a ninguna petición abierta" };
			}
			openOwn.delete(entry.request);
			for (const reading of carriedBy.get(entry.request) ?? []) delivered.add(reading);
			if (inheritedPhase) inheritedWaiting.delete(entry.request);
			else waiting.delete(entry.request);
			const { account, tokens } = entry;
			if (entry.answer) {
				const answer = { ...entry.answer, account, tokens };
				answers.push(answer);
				events.push({ body: body as CoreEventBody, answer: entry.answer });
				const number = answers.length;
				const calls: MutableCall[] = entry.answer.calls.map((call) => ({
					call,
					answer: number,
					key: `${number}:${call.id}`,
					result: { kind: "missing" },
				}));
				if (new Set(calls.map((call) => call.call.id)).size !== calls.length) return { ok: false, why: "una respuesta repite el identificador de una llamada" };
				currentCalls = calls;
				for (const call of calls) pendingCalls.set(call.call.id, call);
				const answerEntry: MutableAnswer = { body: body as CoreEventBody & { readonly kind: "model_answer" }, answer: entry.answer, number, calls };
				timeline.push({ kind: "answer", answer: answerEntry });
			} else {
				discarded.push({ account, tokens });
				events.push({ body: body as CoreEventBody });
				timeline.push({ kind: "body", body: body as CoreEventBody });
			}
		} else if (entry.kind === "model_failed") {
			if (!open.delete(entry.request)) {
				if (resumes !== null && !inheritedPhase && ownRequests === 0) return { ok: false, why: "no se puede demostrar completa la herencia: hay un fallo después de taken sin su petición heredada" };
				return { ok: false, why: "un fallo no corresponde a ninguna petición abierta" };
			}
			if (entry.uncertain) for (const reading of carriedBy.get(entry.request) ?? []) delivered.add(reading);
			if (inheritedPhase) {
				if (!entry.uncertain) inheritedWaiting.delete(entry.request);
			} else {
				if (!entry.uncertain) {
					openOwn.delete(entry.request);
					waiting.delete(entry.request);
				} else openOwn.delete(entry.request);
			}
			events.push({ body: body as CoreEventBody });
			timeline.push({ kind: "body", body: body as CoreEventBody });
		} else if (entry.kind === "tool_requested") {
			const call = pendingCalls.get(entry.call);
			if (!call || call.requested !== undefined || call.result.kind !== "missing") return { ok: false, why: "una herramienta sin su llamada" };
			call.requested = body as CoreEventBody & { readonly kind: "tool_requested" };
			events.push({ body: body as CoreEventBody });
		} else if (entry.kind === "tool_denied") {
			const call = pendingCalls.get(entry.call);
			if (!call || call.requested === undefined || call.result.kind !== "missing") return { ok: false, why: "una herramienta sin su llamada, o con dos resultados" };
			call.result = { kind: "denied", body: body as CoreEventBody & { readonly kind: "tool_denied" }, why: entry.why };
			events.push({ body: body as CoreEventBody });
		} else if (entry.kind === "tool_done") {
			const call = pendingCalls.get(entry.call);
			if (!call || call.requested === undefined || call.result.kind !== "missing") return { ok: false, why: "una herramienta sin su llamada, o con dos resultados" };
			const key = call.key;
			const id = entry.reading ?? key;
			readings.push({ id, key, call: entry.call, evidence: entry.evidence });
			call.result = { kind: "done", body: body as CoreEventBody & { readonly kind: "tool_done" }, evidence: entry.evidence, note: entry.note, reading: id };
			if (inheritedPhase) for (const place of entry.evidence) inheritedRead.add(place.path);
			events.push({ body: body as CoreEventBody });
		} else if (entry.kind === "tool_compacted") {
			const items = entry.items ?? [{ call: entry.call, what: entry.what, ...(entry.line !== undefined ? { line: entry.line } : {}), ...(entry.fromAnswer !== undefined ? { fromAnswer: entry.fromAnswer } : {}), ...(entry.evidence !== undefined ? { evidence: entry.evidence } : {}) }];
			for (const item of items) {
				const wanted = item.fromAnswer;
				const foundByAnswer = wanted === undefined ? readings.filter((reading) => reading.call === item.call).at(-1) : readings.filter((reading) => reading.key === `${wanted}:${item.call}`).at(-1);
				if (!foundByAnswer) return { ok: false, why: "una compactación sin su lectura" };
				const answer = Number(foundByAnswer.key.split(":")[0]!);
				const key = `${answer}:${item.call}`;
				const places = item.evidence !== undefined && item.evidence.every(isPlace) ? item.evidence : undefined;
				compacted.set(key, { call: item.call, what: item.what, line: item.line ?? null, answer, ...(places ? { evidence: places } : {}) });
				if (places) {
					delivered.add(foundByAnswer.id);
					if (inheritedPhase) for (const place of places) inheritedRead.add(place.path);
				}
			}
			events.push({ body: body as CoreEventBody });
			timeline.push({ kind: "compacted", body: body as CoreEventBody & { readonly kind: "tool_compacted" } });
		} else if (entry.kind === "taken") {
			if (resumes === null) return { ok: false, why: "una raíz no puede llevar taken" };
			if (hasTaken) return { ok: false, why: "el diario lleva taken dos veces" };
			if (ended) return { ok: false, why: "taken después del final" };
			hasTaken = true;
			inheritedPhase = false;
		} else if (entry.kind === "ended") {
			if (inheritedPhase && resumes !== null) return { ok: false, why: "la continuación termina antes de taken" };
			if (entry.outcome === "incomplete" && openOwn.size > 0) return { ok: false, why: "un final incompleto no puede dejar una petición sin respuesta" };
			ended = true;
			if (entry.outcome === "finished") finished = true;
		} else {
			events.push({ body: body as CoreEventBody });
			timeline.push({ kind: "body", body: body as CoreEventBody });
		}
	}

	if (resumes !== null) {
		// The header's declared inheritance has to be exactly what the inherited events account for.
		const declaredRead = new Set(declared.read);
		const missingInheritedPaths = [...inheritedRead].filter((path) => !declaredRead.has(path));
		const inheritedTokens = [...inheritedWaiting.values()].reduce((sum, tokens) => sum + tokens, 0);
		const why =
			inheritedRequests !== declared.requests
				? `la continuación declara ${declared.requests} peticiones heredadas y solo trae ${inheritedRequests}`
				: inheritedWaiting.size !== declared.pending
					? `la continuación declara ${declared.pending} peticiones pendientes y solo trae ${inheritedWaiting.size}`
					: inheritedTokens !== declared.pendingTokens
						? `la continuación declara ${declared.pendingTokens} tokens pendientes y solo trae ${inheritedTokens}`
						: missingInheritedPaths.length > 0
							? `la herencia declarada no incluye los archivos heredados: ${missingInheritedPaths.slice(0, 3).join(", ")}`
							: null;
		if (why !== null) return { ok: false, why: `no se puede demostrar completa la herencia: ${why}` };
	}

	const evidence = new Map<string, readonly CoreEvidence[]>();
	for (const reading of readings) {
		if (!delivered.has(reading.id)) continue;
		evidence.set(reading.key, reading.evidence);
	}
	for (const [key, item] of compacted) if (item.evidence) evidence.set(key, item.evidence);
	const read = [...new Set([...declared.read, ...[...readings.flatMap((one) => one.evidence), ...[...compacted.values()].flatMap((one) => one.evidence ?? [])].map((one) => one.path)])];
	const ownUncertainTokens = [...waiting.values()].reduce((sum, tokens) => sum + tokens, 0);
	return {
		ok: true,
		run: {
			revision: h.revision as string,
			task: h.task as string,
			workingDir: h.workingDir as string,
			...(h.conversation !== undefined ? { conversation: h.conversation as string } : {}),
			answers,
			discarded,
			evidence,
			read,
			uncertain: waiting.size + declared.pending,
			uncertainTokens: ownUncertainTokens + declared.pendingTokens,
			finished,
			ended,
			hasTaken,
			resumes,
			pid: typeof h.pid === "number" ? h.pid : null,
			start: typeof h.start === "string" ? h.start : null,
			requests: declared.requests + ownRequests,
			compacted,
			events,
			delivered,
			timeline: timeline as readonly EarlierTimeline[],
			declared,
		},
	};
}

function splitJournal(text: string): { readonly entries: unknown[]; readonly cutTail: boolean; readonly corrupt: boolean } {
	const lines = text.split("\n");
	const entries: unknown[] = [];
	const endsWithNewline = text.endsWith("\n");
	let cutTail = false;
	for (const [index, line] of lines.entries()) {
		if (!line) continue;
		const lastSegment = index === lines.length - 1;
		if (lastSegment && !endsWithNewline) {
			// A line without its newline was cut while being written: it is an incomplete tail, not corruption.
			cutTail = true;
			break;
		}
		try {
			entries.push(JSON.parse(line) as unknown);
		} catch {
			return { entries, cutTail, corrupt: true };
		}
	}
	return { entries, cutTail, corrupt: false };
}

/**
 * Whether a run, or the steps of a plan, asked a provider for anything, and whether something of it is without an answer: for one that ended
 * without saying it. It is written down before it is asked for, so what is not here was not asked; with a record that cannot be read, it may all have been. Null: there is none.
 * `steps`: also what the steps of a plan did, each in a record of its own.
 */
export function askedOf(runId: string, dir: string, steps = true): { readonly asked: boolean; readonly waiting: boolean } | null {
	if (!RUN_ID.test(runId)) return null;
	const path = join(dir, `${runId}.jsonl`);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return existsSync(path) ? { asked: true, waiting: true } : null;
	}
	const parsed = splitJournal(text);
	if (parsed.corrupt) return { asked: true, waiting: true };
	const entries = parsed.entries;
	if (entries.length === 0) return { asked: true, waiting: true };
	const first = entries[0];
	if (isRecord(first) && first.kind === "plan") {
		if (!steps) return { asked: false, waiting: false };
		let asked = false;
		let waiting = false;
		for (const entry of entries) {
			if (!isRecord(entry) || entry.kind !== "step_started" || typeof entry.runId !== "string") continue;
			const step = askedOf(entry.runId, dir, false);
			asked ||= step?.asked === true;
			waiting ||= step?.waiting === true;
		}
		return { asked, waiting };
	}
	const reduced = reduceJournal(runId, entries);
	if (!reduced.ok) return { asked: true, waiting: true };
	return { asked: reduced.run.requests > 0, waiting: reduced.run.uncertain > 0 };
}

/** Whether `runId` is a continuation of `from` and its journal already has `taken`: it took charge of it. */
export function tookOver(runId: string, dir: string, from: string): boolean {
	const whole = readJournalWhole(runId, dir);
	return whole.state === "ok" && whole.run.resumes === from && whole.run.hasTaken;
}

export type JournalWhole =
	| { readonly state: "missing" }
	| { readonly state: "unreadable"; readonly why?: string }
	| { readonly state: "ok"; readonly run: EarlierRun };

function parseJournal(runId: string, dir: string, allowCutLast: boolean): JournalWhole | null {
	if (!RUN_ID.test(runId)) return null;
	const path = join(dir, `${runId}.jsonl`);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unreadable" };
	}
	const parsed = splitJournal(text);
	if (parsed.corrupt) return { state: "unreadable", why: "hay una línea dañada en medio del diario" };
	if (!allowCutLast && parsed.cutTail) return { state: "unreadable", why: "el diario termina en una línea cortada" };
	const reduced = reduceJournal(runId, parsed.entries);
	if (!reduced.ok) return { state: "unreadable", why: reduced.why };
	return { state: "ok", run: reduced.run };
}

const samePaths = (one: readonly string[], other: readonly string[]): boolean => JSON.stringify([...new Set(one)].sort()) === JSON.stringify([...new Set(other)].sort());

/** A continuation has to declare exactly the inheritance the run it goes on from left, not less. */
function checkPredecessor(runId: string, run: EarlierRun, dir: string, seen: ReadonlySet<string>): string | null {
	if (run.resumes === null) return null;
	if (seen.has(run.resumes) || run.resumes === runId) return "la cadena de continuaciones tiene un ciclo";
	const previous = parseJournal(run.resumes, dir, true);
	if (previous?.state !== "ok") return "no se puede demostrar completa la herencia: no se puede leer la ejecución anterior";
	const p = previous.run;
	const why =
		run.declared.requests !== p.requests
			? `declara ${run.declared.requests} peticiones y la anterior tuvo ${p.requests}`
			: run.declared.pending !== p.uncertain
				? `declara ${run.declared.pending} peticiones pendientes y la anterior dejó ${p.uncertain}`
				: run.declared.pendingTokens !== p.uncertainTokens
					? `declara ${run.declared.pendingTokens} tokens pendientes y la anterior dejó ${p.uncertainTokens}`
					: !samePaths(run.declared.read, p.read)
						? "los archivos que declara leídos no son los que leyó la ejecución anterior"
						: null;
	if (why !== null) return `no se puede demostrar completa la herencia: ${why}`;
	return checkPredecessor(run.resumes, p, dir, new Set([...seen, runId]));
}

/** A run as its journal tells it, or null when it is not there or cannot be trusted. A last line cut by a sudden end is left out. */
export function readJournal(runId: string, dir = coreJournalDir()): EarlierRun | null {
	const whole = parseJournal(runId, dir, true);
	if (whole?.state !== "ok") return null;
	const why = checkPredecessor(runId, whole.run, dir, new Set());
	if (why !== null) return null;
	// A chain that says it goes on from itself is of no run.
	const seen = new Set([runId]);
	let next = whole.run.resumes;
	while (next !== null) {
		if (seen.has(next)) return null;
		seen.add(next);
		const step = parseJournal(next, dir, true);
		if (step?.state !== "ok") break;
		next = step.run.resumes;
	}
	return whole.run;
}

/** The whole journal, with an incomplete tail left out and interior damage refused as unknown. */
export function readJournalWhole(runId: string, dir = coreJournalDir()): JournalWhole {
	const whole = parseJournal(runId, dir, true) ?? { state: "unreadable" as const };
	if (whole.state !== "ok") return whole;
	const why = checkPredecessor(runId, whole.run, dir, new Set());
	if (why !== null) return { state: "unreadable", why };
	return whole;
}
