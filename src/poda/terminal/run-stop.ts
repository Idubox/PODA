/**
 * PODA terminal — ending the processes of one run, and knowing whether they ended.
 */
import type { RunRecord } from "../../types.js";
import { parseStart, type ProcessStart } from "../../process-start.js";
import { recordedProcessEnded, strikeRecordedProcess } from "./process-kill.js";

/** `finished`: it had ended by itself. `unconfirmed`: it may still be working and spending. */
export type PodaStopOutcome = "stopped" | "finished" | "unconfirmed";

/** How long a stop is waited for before it is said that it could not be confirmed. */
export const STOP_CONFIRM_MS = 15_000;
const STOP_PAUSE_MS = 500;
/** For how long after a stop that ended late its record and its processes are still looked at. */
const LATE_LOOK_MS = 5_000;

/** Waits for something at most this long; `undefined` when it took longer. The timer holds the process: whoever waits must get its answer. */
export function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), Math.max(0, ms))));
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export type StoppableRecord = Pick<RunRecord, "status" | "pid" | "runnerPid" | "pidStartedAt" | "runnerPidStartedAt">;

/** What the tries to stop one run have seen of it. Kept between them: a record may lose what it said before. */
export interface PodaStopMemory {
	/** Every process it was seen with, and when each began. Null: the record never said, so it is not known which process that is. */
	readonly pids: Map<number, ProcessStart | null>;
	/** It was seen at work after its stop was asked for. */
	working: boolean;
	/** At least one of its processes was ended by a stop: only then is a run that failed one that was stopped. */
	reached: boolean;
}

export const stopMemory = (): PodaStopMemory => ({ pids: new Map(), working: false, reached: false });

/** One ended by the stop counts as reached, although it was not known in time whether its children ended. One that had ended by itself does not. */
const reach = async (pid: number, began: ProcessStart | null): Promise<boolean> => ["ended", "struck"].includes(await strikeRecordedProcess(pid, began));

const isOver = (record: Pick<RunRecord, "status">): boolean => record.status !== "running" && record.status !== "pending";

function remember(memory: PodaStopMemory, record: StoppableRecord): void {
	for (const [pid, began] of [[record.pid, record.pidStartedAt], [record.runnerPid, record.runnerPidStartedAt]] as const) {
		if (!pid) continue;
		// The first moment that was written is the one that counts.
		memory.pids.set(pid, memory.pids.get(pid) ?? parseStart(began));
	}
}

/**
 * Ends the processes of one run and says what became of it. Stopped means that the record says it ended, that a stop reached it, and that
 * none of the processes it was ever seen with is there. A process that could not be asked about, one that cannot be told from a stranger,
 * a kill that failed or a run without any known process leave it unconfirmed. Never rejects.
 */
export async function endRun(params: {
	readonly read: () => StoppableRecord | null;
	/** Whether it reached the process. That it is gone, `ended` says. */
	readonly kill?: (pid: number, began: ProcessStart | null) => Promise<boolean>;
	readonly ended?: (pid: number, began: ProcessStart | null) => Promise<boolean>;
	/** The same one in every try to stop this run. */
	readonly memory?: PodaStopMemory;
	readonly confirmMs?: number;
	readonly pauseMs?: number;
}): Promise<PodaStopOutcome> {
	const { read, kill = reach, ended = recordedProcessEnded, memory = stopMemory(), confirmMs = STOP_CONFIRM_MS, pauseMs = STOP_PAUSE_MS } = params;
	const until = Date.now() + confirmMs;
	// On a busy machine one stop takes longer than all this time. What came of the last one is looked at all the same, for a moment, and nothing
	// more is stopped.
	let lookUntil: number | null = null;
	for (;;) {
		let struck = false;
		const strike = async (pids: readonly (readonly [number, ProcessStart | null])[]): Promise<void> => {
			if (lookUntil !== null || pids.length === 0) return;
			struck = true;
			if ((await Promise.all(pids.map(([pid, began]) => kill(pid, began)))).some(Boolean)) memory.reached = true;
		};
		try {
			const record = read();
			if (record) {
				remember(memory, record);
				const pids = [...memory.pids];
				if (!isOver(record)) {
					memory.working = true;
					await strike(pids);
				} else {
					// With no known process a finished record is all there is to look at: its behavior is kept.
					if (pids.length === 0 && (record.status === "completed" || !memory.working)) return "finished";
					// Finished in the record is not proof: every process it was known with has to have ended too.
					const over = pids.length > 0 ? await Promise.all(pids.map(([pid, began]) => ended(pid, began))) : [];
					if (pids.length > 0 && over.every(Boolean)) return record.status === "completed" || !memory.reached ? "finished" : "stopped";
					// A failed or timed-out record may still have its process alive: stop it with the same identity before looking again.
					if (record.status === "failed" || record.status === "timeout") await strike(pids);
				}
			}
		} catch {
			// Not known this time: asked again until the deadline.
		}
		if (Date.now() >= (lookUntil ?? until)) {
			if (lookUntil !== null || !struck) return "unconfirmed";
			lookUntil = Date.now() + Math.min(confirmMs, LATE_LOOK_MS);
		}
		await new Promise((resume) => setTimeout(resume, pauseMs));
	}
}
