/**
 * PODA terminal — the agents that one turn of the orchestrator started: what each does, and whether something looks wrong.
 *
 * `idu_do` keeps one of these for every agent, waited for or not, so that one can be looked at, collected later or stopped without
 * touching the others. What looks wrong is only said: nothing here ends an agent.
 */
import type { PodaActivityCounts } from "./activity.js";
import type { PodaAgentCall, PodaAgentGlance, PodaAgentReply, PodaStopOutcome } from "./agents.js";

/** An agent that wrote nothing for this long is pointed out. A model that thinks may be silent for minutes, so it is only a hint. */
export const IDLE_WARNING_MS = 5 * 60_000;
/** The same action this many times in a row is pointed out as a possible loop. */
export const REPEATED_ACTION_WARNING = 10;
/** A writer still only reading after this long is exploring: a hint, never a failure. */
export const EXPLORATION_WARNING_MS = 15 * 60_000;
export const EXPLORATION_READS = 60;
const LAST_ACTIONS = 4;
const MAX_ACTION_CHARS = 120;

/** How long the orchestrator did nothing but wait for an agent, and how much of it for no other at the same time. */
export interface AwaitedTime {
	readonly ms: number;
	/** Of each moment there is at most one agent that it waits for alone: added up over a turn, nothing is counted twice. */
	readonly aloneMs: number;
}

/** Shared by the agents of one turn. An agent that works while the orchestrator does something else blocks nobody. */
export class WaitClock {
	/** Those waited for now, by how many calls. */
	private readonly awaited = new Map<object, number>();
	private readonly spent = new WeakMap<object, { ms: number; aloneMs: number }>();
	private since = 0;

	public constructor(private readonly now: () => number = Date.now) {}

	private settle(): void {
		const at = this.now();
		const passed = Math.max(0, at - this.since);
		this.since = at;
		for (const run of this.awaited.keys()) {
			const before = this.spent.get(run) ?? { ms: 0, aloneMs: 0 };
			this.spent.set(run, { ms: before.ms + passed, aloneMs: before.aloneMs + (this.awaited.size === 1 ? passed : 0) });
		}
	}

	public start(run: object): void {
		this.settle();
		this.awaited.set(run, (this.awaited.get(run) ?? 0) + 1);
	}

	public end(run: object): void {
		this.settle();
		const left = (this.awaited.get(run) ?? 1) - 1;
		if (left > 0) this.awaited.set(run, left);
		else this.awaited.delete(run);
	}

	public of(run: object): AwaitedTime {
		this.settle();
		return this.spent.get(run) ?? { ms: 0, aloneMs: 0 };
	}
}

export interface AgentRun<Result> {
	readonly id: string;
	readonly slot: string;
	/** CLI and model, as they are said. */
	readonly who: string;
	/** Whether the profile that runs can write. */
	readonly writes: boolean;
	readonly startedAt: number;
	/** Null until idu-pi takes it, or when it could not. */
	call: PodaAgentCall | null;
	/** Never rejects. */
	result: Promise<Result>;
	finished: Result | null;
	endedAt: number | null;
	/** The orchestrator already got its answer. */
	collected: boolean;
	/** The complete final answer already reached the orchestrator in this turn. */
	answerGiven: boolean;
	/** It goes on without anyone waiting: it was started so, or a wait ended before it did. */
	kept: boolean;
	/** Calls that wait for it now. */
	waiters: number;
	readonly clock: WaitClock;
	bytes: number;
	lastActivityAt: number;
	/** Why its stop was asked for here. `end`: the turn is over. */
	stopping: "budget" | "stop" | "cancel" | "end" | null;
	outcome: PodaStopOutcome | null;
	/** The user stopped it from the screen. */
	stoppedByUser: boolean;
	/** What is said of it when its stop ends so; `reply` is the answer of one that had finished by itself. */
	explain: ((outcome: PodaStopOutcome, reply?: PodaAgentReply) => Result) | null;
	/** Gives back its place among those at work: later than its end when the stop was not confirmed. */
	free: () => void;
}

export function agentRun<Result>(params: { readonly id: string; readonly slot: string; readonly who: string; readonly writes: boolean; readonly result: Promise<Result>; readonly clock?: WaitClock }): AgentRun<Result> {
	const now = Date.now();
	return { ...params, clock: params.clock ?? new WaitClock(), startedAt: now, call: null, finished: null, endedAt: null, collected: false, answerGiven: false, kept: false, waiters: 0, bytes: 0, lastActivityAt: now, stopping: null, outcome: null, stoppedByUser: false, explain: null, free: () => {} };
}

export function shortDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	return minutes < 60 ? `${minutes} min ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The tools it called, oldest first, without what it thought between them. */
const actionsOf = (activity: readonly string[]): string[] => activity.filter((line) => line.startsWith("→ ")).map((line) => line.slice(2));

/** Tool calls with the input fingerprint aligned to their activity line. Old ports without signatures keep the line alone. */
const actionPairsOf = (activity: readonly string[], signatures?: readonly string[]): Array<{ readonly action: string; readonly signature: string }> =>
	activity.flatMap((line, index) => (line.startsWith("→ ") ? [{ action: line.slice(2), signature: signatures?.[index] ?? "" }] : []));

const short = (action: string): string => (action.length > MAX_ACTION_CHARS ? `${action.slice(0, MAX_ACTION_CHARS - 1)}…` : action);

export interface PodaRunSigns {
	/** How long it has written nothing, when that is long. */
	readonly idleMs: number | null;
	/** The action it repeats, when it does so many times in a row with the same input. */
	readonly repeated: { readonly action: string; readonly times: number; readonly signature?: string } | null;
	/** Long exploration by an agent that could write: ≥15 min, ≥60 reads and no edit yet. */
	readonly exploration: { readonly reads: number; readonly commands: number; readonly edits: number; readonly elapsedMs: number } | null;
}

/** Returns the last action when it is a command-execution tool running a quiet long command (build, test, download, search). */
const COMMAND_ACTION = /^(?:shell|bash|exec|run_command|command_execution|terminal|powershell|cmd)\s*:/i;
const QUIET_CMD = /\b(?:tsc|build|test|vitest|jest|pytest|cargo|go\s+(?:test|build)|pnpm|npm|yarn|curl|wget|clone|fetch|download|install|rg|grep|find|fd|tar|zip|ffmpeg)\b/i;
export function quietCommandOf(activity: readonly string[]): string | null {
	const last = actionsOf(activity).at(-1);
	return last && COMMAND_ACTION.test(last) && QUIET_CMD.test(last) ? short(last) : null;
}

/**
 * The one idle notice used by the canary, the listing and the screen: a long command still running is said
 * as such, and silence without one is not called a live batch.
 */
export function idleNotice(activity: readonly string[], idleMs: number): string {
	const time = shortDuration(idleMs);
	const last = activity.at(-1) ?? "";
	const activeOrder = COMMAND_ACTION.test(last.replace(/^→\s*/, ""));
	const order = activeOrder ? (quietCommandOf(activity) ?? last.replace(/^→\s*/, "")) : null;
	if (order) return `esperando una orden larga: lleva ${time} con "${order}" en marcha (no activity for ${time}; may be a long command, thinking, or stuck; agent was NOT stopped)`;
	return `sin señales desde hace ${time}; no se sabe si trabaja (no activity for ${time}; may be stuck or thinking; agent was NOT stopped)`;
}

/** Counts of actions, formatted the way the listing and screen say them for a writing agent. */
export function countsNotice(counts: PodaActivityCounts): string {
	const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
	if (counts.edits === 0) return `${plural(counts.reads, "lectura", "lecturas")}, ${plural(counts.commands, "orden", "órdenes")}, ninguna edición todavía`;
	return `${plural(counts.reads, "lectura", "lecturas")}, ${plural(counts.commands, "orden", "órdenes")}, ${plural(counts.edits, "edición", "ediciones")}`;
}

/** What looks wrong or notable in an agent at work. Nothing here stops it. */
export function runSigns(params: {
	readonly idleMs: number;
	readonly activity: readonly string[];
	readonly signatures?: readonly string[];
	readonly activitySignatures?: readonly string[];
	readonly actionSignatures?: readonly string[];
	readonly counts?: PodaActivityCounts;
	readonly activityCounts?: PodaActivityCounts;
	readonly writes?: boolean;
	readonly elapsedMs?: number;
}): PodaRunSigns {
	const signatures = params.signatures ?? params.activitySignatures ?? params.actionSignatures;
	const countsForRun = params.counts ?? params.activityCounts;
	const pairs = actionPairsOf(params.activity, signatures);
	const last = pairs.at(-1);
	let times = 0;
	if (last) {
		const lastKey = `${last.action}\u0000${last.signature}`;
		while (times < pairs.length && `${pairs[pairs.length - 1 - times]!.action}\u0000${pairs[pairs.length - 1 - times]!.signature}` === lastKey) times += 1;
	}
	const counts = countsForRun;
	const elapsedMs = params.elapsedMs ?? 0;
	const exploration =
		params.writes === true && counts && counts.edits === 0 && counts.reads >= EXPLORATION_READS && elapsedMs >= EXPLORATION_WARNING_MS
			? { reads: counts.reads, commands: counts.commands, edits: counts.edits, elapsedMs }
			: null;
	return {
		idleMs: params.idleMs >= IDLE_WARNING_MS ? params.idleMs : null,
		repeated: last !== undefined && times >= REPEATED_ACTION_WARNING ? { action: short(last.action), times, ...(last.signature ? { signature: last.signature } : {}) } : null,
		exploration,
	};
}

/** The same, as it is said to the orchestrator. Empty when nothing looks wrong. */
export function runWarnings(params: { readonly idleMs: number; readonly activity: readonly string[]; readonly signatures?: readonly string[]; readonly activitySignatures?: readonly string[]; readonly actionSignatures?: readonly string[]; readonly counts?: PodaActivityCounts; readonly activityCounts?: PodaActivityCounts; readonly writes?: boolean; readonly elapsedMs?: number }): string[] {
	const { idleMs, repeated } = runSigns(params);
	return [
		// Keep the short English cue the orchestrator already knows, then the shared notice with the same distinction.
		...(idleMs !== null ? [`⚠ no activity for ${shortDuration(idleMs)}: ${idleNotice(params.activity, idleMs)}`] : []),
		...(repeated ? [`⚠ the same action ${repeated.times} times in a row: ${repeated.action} (repitiendo)`] : []),
	];
}

function stateOf(run: AgentRun<unknown>): string {
	if (run.outcome === "unconfirmed") return "stop not confirmed: it may still be working";
	if (run.outcome === "stopped") return run.stoppedByUser ? "stopped by the user" : "stopped";
	if (run.finished !== null) return run.collected ? "finished" : "finished: `wait` gives its answer";
	return run.stopping ? "stopping" : "working";
}

/** One run in a few short lines, never its log. `full` adds its last actions. Never throws. */
export function describeRun(run: AgentRun<unknown>, now: number, full: boolean): string {
	const head = `${run.id} · ${run.who} · ${stateOf(run)} · ${shortDuration((run.endedAt ?? now) - run.startedAt)}`;
	if (run.finished !== null) return run.stoppedByUser ? `${head} · do not send its task again unless the user asks${run.writes ? " · it may have left changes on disk" : ""}${run.collected ? "" : " · `wait` gives what it had written"}` : head;
	let glance: PodaAgentGlance | null = null;
	try {
		glance = run.call?.glance?.() ?? null;
	} catch {
		// Its log cannot be read now: the rest is still said.
	}
	const idleMs = Math.max(0, now - Math.max(run.lastActivityAt, glance?.lastActivityAt ?? 0));
	const activity = glance?.activity ?? [];
	const signatures = glance?.signatures ?? glance?.activitySignatures ?? glance?.actionSignatures;
	const counts = glance?.counts ?? glance?.activityCounts;
	const elapsedMs = Math.max(0, now - run.startedAt);
	const tokens = glance?.tokens ? ` · ${glance.tokens.input ?? "?"} tokens in, ${glance.tokens.output ?? "?"} out so far` : "";
	const actions = actionsOf(activity).slice(-LAST_ACTIONS).map(short);
	const signs = runSigns({ idleMs, activity, ...(signatures ? { signatures } : {}), ...(counts ? { counts } : {}), writes: run.writes, elapsedMs });
	// A writer that only reads is exploring, not failing; what it may have written through a shell is said.
	const progress: string[] = [];
	if (counts && run.writes) {
		const state = counts.edits > 0 ? "editando" : signs.exploration ? "explorando" : "explorando";
		progress.push(`${state}: ${countsNotice(counts)}${counts.edits === 0 ? "; puede haber escrito con órdenes" : ""}`);
	}
	return [
		`${head} · last activity ${shortDuration(idleMs)} ago${tokens}`,
		...(glance?.instead ? [`${glance.instead.slot} (${glance.instead.who}) works in the place of ${run.slot}`] : []),
		...progress,
		...(full ? [actions.length ? `last actions: ${actions.join(" · ")}` : "last actions: none seen yet"] : []),
		...(run.stopping ? [] : runWarnings({ idleMs, activity, ...(signatures ? { signatures } : {}), ...(counts ? { counts } : {}), writes: run.writes, elapsedMs })),
	].join("\n");
}
