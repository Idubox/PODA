/**
 * PODA Core — what a run did, line by line, in `<IDU_HOME>/poda/core/`: never in the project.
 *
 * A request is written down before it leaves: if everything ends there, it is known that it may have been charged. The text of the files
 * read is not kept, only where they were read and the hash of it, nor is the task, only its hash; what the model said is kept without keys.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { redactSecretsDeep } from "../../security-scan.js";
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
	| { readonly kind: "header"; readonly runId: string; readonly resumes: string | null; readonly revision: string; readonly task: string; readonly workingDir: string; readonly pending: number };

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
	readonly #fd: number;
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
		this.#fd = openSync(this.path, "ax", 0o600);
	}

	/** `sure`: it is on disk before going on. */
	protected write(value: object, sure: boolean): void {
		writeSync(this.#fd, `${JSON.stringify(eachText(redactSecretsDeep(value), this.hide))}\n`);
		if (sure) fsyncSync(this.#fd);
	}

	close(): void {
		if (!this.#open) return;
		this.#open = false;
		try {
			closeSync(this.#fd);
		} catch {
			// What was written is already there, and the result of the work does not depend on this.
		}
	}
}

export class CoreJournal extends RunLog {
	#seq = 0;

	#line(value: JournalEntry, sure: boolean): void {
		this.write(value, sure);
	}

	header(value: Omit<Extract<JournalEntry, { kind: "header" }>, "kind">): void {
		this.#line({ kind: "header", ...value }, true);
	}

	/** Throws when it cannot be written: what is not written down does not go on. */
	event(body: CoreEventBody, answer?: { readonly text: string; readonly calls: readonly ToolCall[] }): CoreEvent {
		const event = { seq: ++this.#seq, at: new Date().toISOString(), ...body } as CoreEvent;
		this.#line(answer ? { ...event, answer } : event, body.kind === "model_request" || body.kind === "ended");
		return eachText(event, this.hide);
	}
}

export interface EarlierRun {
	readonly revision: string;
	readonly task: string;
	readonly workingDir: string;
	readonly answers: readonly { readonly text: string; readonly calls: readonly ToolCall[]; readonly account: TokenAccount | null }[];
	/** What was paid for answers that were thrown away, since they were written with something that the user had just taken away. */
	readonly discarded: readonly (TokenAccount | null)[];
	/** By call: what each one read, to know whether it is still the same. */
	readonly evidence: ReadonlyMap<string, readonly CoreEvidence[]>;
	/** Requests that left and never had an answer, also those of the runs that it went on from. */
	readonly uncertain: number;
	readonly finished: boolean;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export const isPlace = (value: unknown): value is CoreEvidence =>
	isRecord(value) && typeof value.path === "string" && Number.isInteger(value.from) && Number.isInteger(value.to) && (value.from as number) >= 1 && (value.to as number) >= (value.from as number) && typeof value.sha256 === "string";
const areTexts = (value: Record<string, unknown>, ...names: readonly string[]): boolean => names.every((name) => typeof value[name] === "string");
const isAccount = (value: unknown): boolean => value === null || (isRecord(value) && ["newInput", "inputTotal", "cacheRead", "cacheWrite", "outputVisible", "reasoning"].every((name) => value[name] === null || isCount(value[name])));
const isAnswer = (value: unknown): boolean => isRecord(value) && areTexts(value, "text") && Array.isArray(value.calls) && value.calls.every((call) => isRecord(call) && areTexts(call, "id", "name", "args"));

/** Whether a line has all that going on from it takes: with one that has not, the whole record is left alone. */
function isWhole(entry: unknown): boolean {
	if (!isRecord(entry)) return false;
	if (entry.kind === "model_request") return areTexts(entry, "request");
	if (entry.kind === "model_answer") return areTexts(entry, "request") && isAccount(entry.account) && (entry.answer === undefined || isAnswer(entry.answer));
	if (entry.kind === "model_failed") return areTexts(entry, "request") && typeof entry.uncertain === "boolean";
	if (entry.kind === "tool_done") return areTexts(entry, "call") && Array.isArray(entry.evidence) && entry.evidence.every(isPlace);
	return areTexts(entry, "kind") && entry.kind !== "header";
}

/** A run as its journal tells it, or null when it is not there or cannot be trusted. A last line cut by a sudden end is left out. */
export function readJournal(runId: string, dir = coreJournalDir()): EarlierRun | null {
	if (!RUN_ID.test(runId)) return null;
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
	if (header?.kind !== "header" || header.runId !== runId || !areTexts(header, "revision", "task", "workingDir") || !Number.isInteger(header.pending) || header.pending < 0 || !rest.every(isWhole)) return null;
	const discarded: (TokenAccount | null)[] = [];
	const answers: { text: string; calls: readonly ToolCall[]; account: TokenAccount | null }[] = [];
	const evidence = new Map<string, readonly CoreEvidence[]>();
	const waiting = new Set<string>();
	let finished = false;
	for (const entry of rest) {
		if (entry.kind === "model_request") waiting.add(entry.request);
		else if (entry.kind === "model_answer") {
			waiting.delete(entry.request);
			if (entry.answer) answers.push({ ...entry.answer, account: entry.account });
			else discarded.push(entry.account);
		} else if (entry.kind === "model_failed" && !entry.uncertain) waiting.delete(entry.request);
		else if (entry.kind === "tool_done") evidence.set(`${answers.length}:${entry.call}`, entry.evidence);
		else if (entry.kind === "ended") finished = entry.outcome === "finished";
	}
	return { revision: header.revision, task: header.task, workingDir: header.workingDir, answers, discarded, evidence, uncertain: waiting.size + header.pending, finished };
}
