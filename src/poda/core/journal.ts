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
import type { CoreEvent, CoreEventBody, CoreEvidence } from "./contract.js";

export const coreJournalDir = (home = getIduHome()): string => join(home, "poda", "core");
export const RUN_ID = /^CORE-\d{14}-[a-z0-9.-]{1,40}-[0-9a-f]{8}$/;

export function newRunId(alias: string, now = new Date()): string {
	return `CORE-${now.toISOString().replace(/\D/g, "").slice(0, 14)}-${alias}-${randomBytes(4).toString("hex")}`;
}

/** What has to be there to go on with a run, beside its events. */
export type JournalEntry =
	| (CoreEvent & { readonly answer?: { readonly text: string; readonly calls: readonly ToolCall[] } })
	| { readonly kind: "header"; readonly runId: string; readonly resumes: string | null; readonly revision: string; readonly task: string; readonly workingDir: string; /** Requests without an answer of the runs that it goes on from, and the most that they may have cost. */ readonly pending: number; readonly pendingTokens: number; /** All the files that those runs had read: what the model said since then may come from any of them. */ readonly read: readonly string[] }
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
		if (!this.#open) throw new Error("el registro de esta ejecución ya se cerró");
		podaDurableAppend({ openSync, fstatSync, readSync, writeSync, fsyncSync, closeSync }, this.path, JSON.stringify(redactSecretsDeep(eachText(value, this.hide))));
	}

	close(): void {
		this.#open = false;
	}
}

export class CoreJournal extends RunLog {
	#seq = 0;

	header(value: Omit<Extract<JournalEntry, { kind: "header" }>, "kind">): void {
		this.write({ kind: "header", ...value } satisfies JournalEntry);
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
}

export interface EarlierRun {
	readonly revision: string;
	readonly task: string;
	readonly workingDir: string;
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
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export const isPlace = (value: unknown): value is CoreEvidence =>
	isRecord(value) && typeof value.path === "string" && Number.isInteger(value.from) && Number.isInteger(value.to) && (value.from as number) >= 1 && (value.to as number) >= (value.from as number) && typeof value.sha256 === "string";
const areTexts = (value: Record<string, unknown>, ...names: readonly string[]): boolean => names.every((name) => typeof value[name] === "string");
const MODES: ReadonlySet<unknown> = new Set(["separate", "inclusive", "unknown"]);
export const isAccount = (value: unknown): boolean =>
	value === null ||
	(isRecord(value) && areTexts(value, "harness") && isCount(value.version) && MODES.has(value.cacheAccounting) && MODES.has(value.reasoningAccounting) && (value.costOrigin === null || typeof value.costOrigin === "string") && ["newInput", "inputTotal", "cacheRead", "cacheWrite", "outputVisible", "reasoning", "costUsd"].every((name) => value[name] === null || isCount(value[name])));
const isAnswer = (value: unknown): boolean => isRecord(value) && areTexts(value, "text") && Array.isArray(value.calls) && value.calls.every((call) => isRecord(call) && areTexts(call, "id", "name", "args"));

/** Whether a line has all that going on from it takes: with one that has not, the whole record is left alone. */
function isWhole(entry: unknown): boolean {
	if (!isRecord(entry)) return false;
	if (entry.kind === "model_request") return areTexts(entry, "request") && isCount(entry.tokens);
	if (entry.kind === "model_answer") return areTexts(entry, "request") && isAccount(entry.account) && (entry.answer === undefined || isAnswer(entry.answer)) && isCount(entry.tokens);
	if (entry.kind === "model_failed") return areTexts(entry, "request") && typeof entry.uncertain === "boolean";
	if (entry.kind === "tool_done") return areTexts(entry, "call") && Array.isArray(entry.evidence) && entry.evidence.every(isPlace);
	return areTexts(entry, "kind") && entry.kind !== "header";
}

/**
 * Whether a run, or the steps of a plan, asked a provider for anything, and whether something of it is without an answer: for one that ended
 * without saying it. It is written down before it is asked for, so what is not here was not asked; with a record that cannot be read, it may all have been. Null: there is none.
 * `steps`: also what the steps of a plan did, each in a record of its own.
 */
export function askedOf(runId: string, dir: string, steps = true): { readonly asked: boolean; readonly waiting: boolean } | null {
	if (!RUN_ID.test(runId)) return null;
	const path = join(dir, `${runId}.jsonl`);
	let lines: string[];
	try {
		lines = readFileSync(path, "utf8").split("\n");
	} catch {
		return existsSync(path) ? { asked: true, waiting: true } : null;
	}
	const waiting = new Set<unknown>();
	let asked = false;
	let below = false;
	for (const [index, line] of lines.entries()) {
		if (!line) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			// The last one was cut as it was written, before it was asked for. Any other could have been of a request.
			if (index === lines.length - 1) break;
			return { asked: true, waiting: true };
		}
		if (!isRecord(entry)) continue;
		if (entry.kind === "model_request") {
			asked = true;
			waiting.add(entry.request);
		} else if (entry.kind === "model_answer" || (entry.kind === "model_failed" && entry.uncertain === false)) waiting.delete(entry.request);
		else if (steps && entry.kind === "step_started" && typeof entry.runId === "string") {
			// Of a step without a record nothing had left yet.
			const step = askedOf(entry.runId, dir, false);
			asked ||= step?.asked === true;
			below ||= step?.waiting === true;
		}
	}
	return { asked, waiting: below || waiting.size > 0 };
}

/** A run as its journal tells it, or null when it is not there or cannot be trusted. A last line cut by a sudden end is left out. */
export function readJournal(runId: string, dir = coreJournalDir(), seen: ReadonlySet<string> = new Set()): EarlierRun | null {
	if (!RUN_ID.test(runId) || seen.has(runId)) return null;
	const path = join(dir, `${runId}.jsonl`);
	if (!existsSync(path)) return null;
	const lines = readFileSync(path, "utf8").split("\n");
	const entries: JournalEntry[] = [];
	for (const [index, line] of lines.entries()) {
		if (!line) continue;
		try {
			entries.push(JSON.parse(line) as JournalEntry);
		} catch {
			if (index === lines.length - 1) break;
			return null;
		}
	}
	const [header, ...rest] = entries;
	if (header?.kind !== "header" || header.runId !== runId || !areTexts(header, "revision", "task", "workingDir") || !Number.isInteger(header.pending) || header.pending < 0 || !isCount(header.pendingTokens) || !Array.isArray(header.read) || !header.read.every((path) => typeof path === "string") || !rest.every(isWhole)) return null;
	// It ended while it was still taking what the one before had: it did nothing of its own, and that one has it all.
	if (typeof header.resumes === "string" && !rest.some((entry) => entry.kind === "taken")) return readJournal(header.resumes, dir, new Set([...seen, runId]));
	const discarded: { account: TokenAccount | null; tokens: number }[] = [];
	const answers: { text: string; calls: readonly ToolCall[]; account: TokenAccount | null; tokens: number }[] = [];
	const evidence = new Map<string, readonly CoreEvidence[]>();
	const waiting = new Map<string, number>();
	let finished = false;
	for (const entry of rest) {
		if (entry.kind === "model_request") waiting.set(entry.request, entry.tokens);
		else if (entry.kind === "model_answer") {
			waiting.delete(entry.request);
			const { account, tokens } = entry;
			if (entry.answer) answers.push({ ...entry.answer, account, tokens });
			else discarded.push({ account, tokens });
		} else if (entry.kind === "model_failed" && !entry.uncertain) waiting.delete(entry.request);
		else if (entry.kind === "tool_done") evidence.set(`${answers.length}:${entry.call}`, entry.evidence);
		else if (entry.kind === "ended") finished = entry.outcome === "finished";
	}
	const read = [...new Set([...header.read, ...[...evidence.values()].flat().map((one) => one.path)])];
	return { revision: header.revision, task: header.task, workingDir: header.workingDir, answers, discarded, evidence, read, uncertain: waiting.size + header.pending, uncertainTokens: [...waiting.values()].reduce((sum, tokens) => sum + tokens, header.pendingTokens), finished };
}
