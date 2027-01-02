/**
 * PODA Core — the process where one of its agents works, or a whole plan. It is told what to do in the first line that it reads, says in lines
 * what happens, and ends with the result. The engine is the same one that can work inside another process: it does not know where it is.
 *
 * The keys come by that line and are in no argument or variable. What the user takes away is read from the task, at each use, as the armario
 * of any other agent does. When whoever started it goes away, its input ends: it stops what it had asked for, writes it down and leaves.
 */
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { PodaLineBuffer } from "../terminal/process-kill.js";
import { withdrawnSourcesOf } from "../terminal/source-isolation.js";
import { filePodaTaskStore } from "../terminal/task-recovery.js";
import { apiEngine } from "./api-engine.js";
import type { CoreAgentProfile, CorePlanLimits } from "./config.js";
import type { CoreEvent, CorePlan, CoreRequest, CoreResult, CoreRun, CoreSnapshot } from "./contract.js";
import { runPlan, type PlannedStep } from "./plan-runner.js";
import type { PlanSpec } from "./plan-spec.js";
import { Places } from "./places.js";
import type { CoreApiStart } from "./port.js";

/** The task that the work is for, by where PODA keeps it. */
export interface CoreTaskRef {
	readonly id: string;
	readonly workingDir: string;
	/** The folder of all the tasks, when it is not the usual one. Whoever starts the process fills it in: the variable that says it stays there. */
	readonly root?: string;
}
interface AnyOrder {
	readonly runId: string;
	readonly journalDir: string;
	readonly task: CoreTaskRef | null;
	readonly request: CoreRequest;
	readonly plan: CorePlan;
	/** A marker the parent writes synchronously when it cancels, observable even while this process is busy preparing. */
	readonly cancelFile?: string;
}
export interface RunOrder extends AnyOrder {
	readonly kind: "run";
	readonly profile: CoreAgentProfile;
	readonly key: string;
	readonly given?: CoreApiStart["given"];
	readonly closing?: boolean;
}
export interface PlanOrder extends AnyOrder {
	readonly kind: "plan";
	readonly spec: PlanSpec;
	readonly steps: readonly (readonly [string, PlannedStep])[];
	readonly limits: CorePlanLimits;
}
export type WorkerOrder = RunOrder | PlanOrder;
/** What it is told, a line each. */
export type ToWorker = { readonly order: WorkerOrder } | { readonly cancel: true };
/** What it says. `event` is of a single agent; of a plan, only that something of it went on. */
export type FromWorker = { readonly event: CoreEvent | null; readonly snapshot: CoreSnapshot } | { readonly result: CoreResult };

/** What was taken away from the task, read again each time; null when it cannot be read, and then nobody knows. */
export function withdrawnFrom(task: CoreTaskRef | null): () => readonly string[] | null {
	if (!task) return () => [];
	const store = filePodaTaskStore(task.workingDir, task.root ? { root: task.root } : {});
	return () => {
		try {
			const now = store.getTask(task.id);
			return now ? withdrawnSourcesOf(now).map((one) => one.scope) : null;
		} catch {
			return null;
		}
	};
}

export function begin(order: WorkerOrder, news: (event: CoreEvent | null) => void): CoreRun {
	const { runId, request, plan, journalDir } = order;
	const withdrawn = withdrawnFrom(order.task);
	const engine = apiEngine({ journalDir });
	const cancelled = order.cancelFile ? () => existsSync(order.cancelFile!) : undefined;
	if (order.kind === "plan") {
		const ownEngine: typeof engine = cancelled
			? (input) => engine({ ...input, cancelled })
			: engine;
		return runPlan({ engine: ownEngine, journalDir }, { runId, request, plan, spec: order.spec, steps: new Map(order.steps), limits: order.limits, withdrawn, places: new Places(), onStep: () => news(null) });
	}
	return engine({ runId, request, plan, profile: order.profile, key: order.key, withdrawn, onEvent: news, ...(order.given ? { given: order.given } : {}), ...(order.closing ? { closing: true } : {}), ...(cancelled ? { cancelled } : {}) });
}

/** Once its input is over it has this long to write how it ended. */
const LEAVE_MS = 5_000;
const MAX_LINE_CHARS = 64_000_000;

function main(): void {
	let run: CoreRun | null = null;
	let cancelled = false;
	const say = (value: FromWorker, then?: () => void): void => void process.stdout.write(`${JSON.stringify(value)}\n`, () => then?.());
	const hear = (line: string): void => {
		const told = JSON.parse(line) as ToWorker;
		if ("cancel" in told) {
			cancelled = true;
			run?.cancel();
		} else if (!run) {
			const work = begin(told.order, (event) => say({ event, snapshot: work.snapshot() }));
			run = work;
			if (cancelled) work.cancel();
			void work.done.then((result) => say({ result }, () => process.exit(0)));
		}
	};
	const lines = new PodaLineBuffer(MAX_LINE_CHARS);
	const leave = (): void => {
		if (!run) process.exit(0);
		run.cancel();
		setTimeout(() => process.exit(1), LEAVE_MS).unref();
	};
	// Nobody hears it any more: `leave` comes with the end of its input.
	process.stdout.on("error", () => {});
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		const read = lines.push(chunk);
		for (const line of read.lines) if (line.trim()) hear(line);
		if (read.overflow) process.exit(1);
	});
	process.stdin.once("end", leave);
	process.stdin.once("error", leave);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
