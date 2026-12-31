/**
 * PODA Core — what a plan did, beside the records of its steps and in the same folder: which run was of which step, how it ended, what it said
 * and where it had read it. With this a plan that was cut goes on without paying again for what was finished.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TokenAccount } from "../terminal/token-accounting.js";
import type { CoreEvidence, CoreOutcome } from "./contract.js";
import { coreJournalDir, isCount, isPlace, isRecord, RunLog, RUN_ID } from "./journal.js";
import type { StepKind } from "./plan-spec.js";

export interface PlanHeader {
	readonly kind: "plan";
	readonly at: string;
	readonly runId: string;
	readonly resumes: string | null;
	/** Of the plan, as it was asked for. */
	readonly plan: string;
	readonly workingDir: string;
	/** By agent: the configuration it had. */
	readonly revisions: Readonly<Record<string, string>>;
	/** What the runs that it goes on from had spent already. */
	readonly before: { readonly measured: number; readonly assumed: number };
	readonly steps: readonly { readonly id: string; readonly kind: StepKind; readonly agent: string | null; readonly after: readonly string[] }[];
}
export interface StepStarted {
	readonly kind: "step_started";
	readonly at: string;
	readonly step: string;
	/** Its own record, beside this one. */
	readonly runId: string;
	/** The most it may spend. */
	readonly tokens: number;
}
export interface StepEnded {
	readonly kind: "step_ended";
	readonly at: string;
	readonly step: string;
	readonly runId: string | null;
	readonly outcome: CoreOutcome;
	readonly text: string;
	readonly evidence: readonly CoreEvidence[];
	readonly account: TokenAccount | null;
	/** What was taken from the budget, and whether it was measured or the most it could be. */
	readonly spent: number;
	readonly measured: boolean;
	/** Who says that it answered, or was asked when nobody says; null for a `join`. */
	readonly model: string | null;
	readonly unread?: readonly string[];
	/** The run of an earlier plan that it was taken from: it was not done again, nor paid again. */
	readonly from?: string;
}
export interface PlanEnded {
	readonly kind: "plan_ended";
	readonly at: string;
	readonly outcome: CoreOutcome;
}
export type PlanEntry = PlanHeader | StepStarted | StepEnded | PlanEnded;
/** What each one adds, without its time. */
export type PlanBody = Omit<PlanHeader, "at"> | Omit<StepStarted, "at"> | Omit<StepEnded, "at"> | Omit<PlanEnded, "at">;

export class PlanJournal extends RunLog {
	/** Throws when it cannot be written: a step that is not written down does not go on. */
	add(body: PlanBody): void {
		this.write({ ...body, at: new Date().toISOString() }, true);
	}
}

export interface EarlierPlan {
	readonly header: PlanHeader;
	readonly ended: ReadonlyMap<string, StepEnded>;
	/** Those that started and nobody wrote how they ended: they may have been charged for all they were given. */
	readonly cut: ReadonlyMap<string, StepStarted>;
	readonly outcome: CoreOutcome | null;
}

const OUTCOMES: ReadonlySet<unknown> = new Set<CoreOutcome>(["finished", "incomplete", "failed", "refused", "cancelled", "uncertain"]);
const isTexts = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.every((one) => typeof one === "string"));

/** Whether a line has all that going on from it takes: with one that has not, the whole record is left alone. */
function isWhole(entry: Record<string, unknown>, steps: ReadonlySet<unknown>): boolean {
	if (entry.kind === "plan_ended") return OUTCOMES.has(entry.outcome);
	if (!steps.has(entry.step)) return false;
	if (entry.kind === "step_started") return typeof entry.runId === "string" && isCount(entry.tokens);
	return entry.kind === "step_ended" && OUTCOMES.has(entry.outcome) && typeof entry.text === "string" && Array.isArray(entry.evidence) && entry.evidence.every(isPlace) && isCount(entry.spent) && typeof entry.measured === "boolean" && (entry.runId === null || typeof entry.runId === "string") && (entry.model === null || typeof entry.model === "string") && isTexts(entry.unread) && (entry.from === undefined || typeof entry.from === "string");
}

/** A plan as its record tells it, or null when it is not there or cannot be trusted. A last line cut by a sudden end is left out. */
export function readPlanJournal(runId: string, dir = coreJournalDir()): EarlierPlan | null {
	if (!RUN_ID.test(runId)) return null;
	const path = join(dir, `${runId}.jsonl`);
	if (!existsSync(path)) return null;
	const lines = readFileSync(path, "utf8").split("\n");
	const entries: PlanEntry[] = [];
	for (const [index, line] of lines.entries()) {
		if (!line) continue;
		try {
			entries.push(JSON.parse(line) as PlanEntry);
		} catch {
			if (index === lines.length - 1) break;
			return null;
		}
	}
	const [header, ...rest] = entries;
	if (header?.kind !== "plan" || header.runId !== runId || !Array.isArray(header.steps) || !isRecord(header.revisions) || !isCount(header.before?.measured) || !isCount(header.before.assumed)) return null;
	const steps = new Set<unknown>(header.steps.map((step) => step?.id));
	if (steps.size !== header.steps.length || ![...steps].every((id) => typeof id === "string")) return null;
	if (!rest.every((entry) => isRecord(entry) && isWhole(entry, steps))) return null;
	const ended = new Map<string, StepEnded>();
	const cut = new Map<string, StepStarted>();
	let outcome: CoreOutcome | null = null;
	for (const entry of rest) {
		// In an order that no plan writes, what it says that was spent or done is not to be believed.
		if (outcome !== null) return null;
		if (entry.kind === "step_started") {
			if (cut.has(entry.step) || ended.has(entry.step)) return null;
			cut.set(entry.step, entry);
		} else if (entry.kind === "step_ended") {
			const started = cut.get(entry.step)?.runId ?? null;
			if (ended.has(entry.step) || started !== (entry.from === undefined ? entry.runId : null)) return null;
			cut.delete(entry.step);
			ended.set(entry.step, entry);
		} else if (entry.kind === "plan_ended") outcome = entry.outcome;
	}
	return { header, ended, cut, outcome };
}
