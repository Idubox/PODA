/**
 * PODA Core — the contract between `idu_do` and whoever does the work, be it a CLI or an engine of PODA's own that talks to an API.
 *
 * Experimental and off by default. It says who was asked for, who would do it and who did it, three things that are not the same;
 * what is not known is told with its reason and never as a zero or an empty text.
 */
import type { DataTier, FailureOrigin, StructuredErrorClass } from "../../types.js";
import type { TokenAccount } from "../terminal/token-accounting.js";

export type Known<T> = { readonly known: true; readonly value: T } | { readonly known: false; readonly why: string };
export const known = <T>(value: T): Known<T> => ({ known: true, value });
export const unknown = (why: string): Known<never> => ({ known: false, why });

/** `cli`: a program with its own rules, tools and account. `api`: PODA's own loop against a provider. */
export type CoreEngineKind = "cli" | "api";

export interface CoreDestination {
	/** The name it is asked for by. */
	readonly alias: string;
	readonly role: string;
	readonly engine: CoreEngineKind;
	readonly fleet: Known<string>;
	readonly cli: Known<string>;
	readonly provider: Known<string>;
	readonly model: Known<string>;
	readonly effort: Known<string>;
	/** Tells one account from another, and nothing else of it. */
	readonly account: Known<string>;
	/** Changes with anything of its configuration. */
	readonly profileRevision: Known<string>;
}

export interface CoreRequest {
	readonly alias: string;
	readonly task: string;
	readonly workingDir: string;
	readonly files: readonly string[];
	readonly dataFloor?: DataTier;
	/** A run to go on with. */
	readonly sessionId: string | null;
	readonly askedBy: string;
	/** Stable identity of the conversation or task that asks; absent when there is none, and then nothing is followed. */
	readonly conversationId?: string;
}

export type CoreRefusal =
	| "unknown_agent"
	| "invalid_config"
	/** No key for that provider: an account of a CLI is not one of its API. */
	| "no_api_authorization"
	| "tier_not_allowed"
	/** What was shown is no longer what would run. */
	| "stale_plan"
	/** Nobody was shown where this would run. */
	| "no_plan"
	| "too_many_at_once"
	| "session_mismatch";

export interface CorePlan {
	readonly id: string;
	readonly destination: CoreDestination;
	readonly tier: DataTier;
	readonly tierReason: string;
}
export type CoreResolution = { readonly ok: true; readonly plan: CorePlan } | { readonly ok: false; readonly refusal: CoreRefusal; readonly message: string };

/** A piece of a file that was given to the model. Its text is not kept: whoever has the file can check it with the hash. */
export interface CoreEvidence {
	readonly path: string;
	readonly from: number;
	readonly to: number;
	readonly sha256: string;
}

export type CoreEventBody =
	| { readonly kind: "started"; readonly destination: CoreDestination }
	/** `tokens`: the most that it may cost, as it was estimated. If nobody ever says what it cost, that is what counts. */
	| {
			readonly kind: "model_request";
			readonly request: string;
			readonly turn: number;
			readonly concluding: boolean;
			readonly tokens: number;
			/** Which readings were in the messages this request carried, so they count as seen only if it really left. */
			readonly carried?: readonly string[];
		}
	| { readonly kind: "model_answer"; readonly request: string; readonly account: TokenAccount | null; readonly servedModel: Known<string>; /** What counts for it in the margin: what the provider said, or as it was estimated then. */ readonly tokens: number }
	/** `uncertain` false: it was refused or never left, so it cost nothing. */
	| { readonly kind: "model_failed"; readonly request: string; readonly uncertain: boolean }
	| { readonly kind: "tool_requested"; readonly call: string; readonly tool: string; readonly what: string }
	| { readonly kind: "tool_denied"; readonly call: string; readonly why: string }
	| { readonly kind: "tool_done"; readonly call: string; readonly evidence: readonly CoreEvidence[]; readonly note: string; /** Identity of this concrete reading. */ readonly reading?: string }
	/** An old reading was taken out to make room; only what was asked and where stays, never its text. One event for the whole batch. */
	| {
			readonly kind: "tool_compacted";
			readonly call: string;
			readonly what: string;
			/** The exact line left in place of the reading, so a later run rebuilds the same messages. */
			readonly line?: string;
			/** Which answer asked for it, counted from one in the chain. */
			readonly fromAnswer?: number;
			/** Where the compacted reading looked, for an individual event. */
			readonly evidence?: readonly CoreEvidence[];
			/** All the readings taken out in this batch; an individual event may have only the fields above. */
			readonly items?: readonly { readonly call: string; readonly what: string; readonly line?: string; readonly fromAnswer?: number; readonly evidence?: readonly CoreEvidence[] }[];
		}
	| { readonly kind: "limit"; readonly limit: CoreLimit }
	| { readonly kind: "ended"; readonly outcome: CoreOutcome };
export type CoreEvent = CoreEventBody & { readonly seq: number; readonly at: string };

export type CoreLimit = "turns" | "time" | "tokens" | "repeated";

/**
 * `finished`: it did what was asked, as far as it says. `incomplete`: it answered with less than it needed. `uncertain`: a request left
 * and its answer never came whole, so it may have been charged and nobody knows what it said.
 */
export type CoreOutcome = "finished" | "incomplete" | "failed" | "refused" | "cancelled" | "uncertain";

export interface CoreResult {
	readonly runId: string;
	readonly outcome: CoreOutcome;
	readonly text: string;
	/** The words of the model alone, without what PODA adds to them in `text`. */
	readonly answer?: string;
	/** Lines that the answer quotes and that nobody gave to the model. */
	readonly unread?: readonly string[];
	/** What it had written when it did not finish. */
	readonly partial?: string;
	readonly refusal?: CoreRefusal;
	readonly requested: string;
	readonly resolved: CoreDestination;
	readonly observed: { readonly model: Known<string> };
	/** Whether anything reached the provider: from there on it may have cost, however it ended. */
	readonly started: boolean;
	/** What this one asked for. What another one that it goes on from had spent is in the result of that one, and only there. */
	readonly account: TokenAccount | null;
	/** True when some request has no figure: the account is then a lower bound. */
	readonly accountPartial: boolean;
	readonly evidence: readonly CoreEvidence[];
	readonly limit?: CoreLimit;
	readonly errorClass?: StructuredErrorClass;
	readonly failureOrigin?: FailureOrigin;
	readonly durationMs: number;
	readonly logPath?: string;
	readonly notes: readonly string[];
	/** It had to be ended from outside, and nobody could confirm that it was: it may go on, and spend. */
	readonly unconfirmed?: true;
	/** Whether another run can go on from this one: requests and tokens are left, and the conversation is known. */
	readonly canFollow?: boolean;
}

export interface CoreSnapshot {
	readonly lastActivityAt: number;
	readonly activity: readonly string[];
	readonly signatures: readonly string[];
	readonly account: TokenAccount | null;
	readonly reads: number;
}

export interface CoreRun {
	readonly id: string;
	/** Asks it to stop. `done` says how it ended. */
	cancel(): void;
	/** Never rejects. */
	readonly done: Promise<CoreResult>;
	snapshot(): CoreSnapshot;
	/** Its process is gone, whatever was said of it before. Absent: it is with `done`. Never rejects. */
	readonly gone?: Promise<void>;
	/** After an end that was not confirmed: tries again, and says whether nothing of it is left. Absent where there is nothing to end. */
	endAgain?(): Promise<boolean>;
}

export interface CoreStart {
	readonly request: CoreRequest;
	readonly plan: CorePlan;
	readonly onEvent?: (event: CoreEvent) => void;
}

export interface CoreEngine {
	readonly kind: CoreEngineKind;
	start(input: CoreStart): CoreRun;
}
