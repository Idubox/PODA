/**
 * PODA Core — the engine in a process of its own, seen from the one that asks for it as if it were here.
 *
 * What a model makes an agent do (a search over the whole project, an answer of megabytes, a fault) must not stop nor take down the process of
 * `idu_do`, since the CLIs that it has at work end with it. So each run, and each plan, is a child that speaks in lines (`worker.ts`). It is
 * ended like those of the CLIs, by the same code, and an end that was not confirmed is said to be so. For the same reason nothing that it says
 * is used as it comes: each line is looked at, and what is known here is not taken from it.
 *
 * It does not go through `runner.ts`: that one gives its child no input, and here the key, a stop and the end of the parent go by it; and it
 * reads the output as that of some CLI.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { killChildTreeAsync, PodaLineBuffer } from "../terminal/process-kill.js";
import { podaProjectMemoryRoot } from "../terminal/project-memory.js";
import { within } from "../terminal/run-stop.js";
import { memoryDisabled } from "../terminal/task-recovery.js";
import { PLAN_ALIAS, SYSTEM_ENV } from "./config.js";
import { known, unknown, type CoreEvent, type CoreOutcome, type CoreResult, type CoreRun, type CoreSnapshot } from "./contract.js";
import { askedOf, coreJournalDir, eachText, isAccount, isCount, isPlace, isRecord, newRunId } from "./journal.js";
import type { CorePlanStart, PlannedStep } from "./plan-runner.js";
import type { CoreApiEngine } from "./port.js";
import { hideKeys } from "./transport.js";
import type { CoreTaskRef, ToWorker, WorkerOrder } from "./worker.js";

export interface CoreHostDeps {
	/** The task of this turn: the child reads by itself what the user took away from it. */
	readonly task?: CoreTaskRef | null;
	readonly journalDir?: string;
	/** Another program in its place, another way of ending it, and other times. For tests. */
	readonly worker?: string;
	readonly end?: (child: ChildProcess | null) => Promise<boolean>;
	readonly stopMs?: number;
	readonly lateMs?: number;
	readonly leaveMs?: number;
}

const WORKER = fileURLToPath(new URL("./worker.js", import.meta.url));
const MEMORY_MB = 512;
const MAX_LINE_CHARS = 64_000_000;
const MAX_ERROR_CHARS = 8_000;
/** What it has to stop by itself, and to write it down, before it is ended. */
const STOP_MS = 5_000;
/** After its result, to leave. */
const LEAVE_MS = 3_000;
/** It has its own clock: this is for when that one does not ring. */
const LATE_MS = 10_000;
/** Once it ended, for what it had said to arrive: something else may hold its output open for ever. */
const DRAIN_MS = 5_000;
/** Once it was ended, for the system to say that it is gone. */
const EXIT_MS = 5_000;

export const childEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => SYSTEM_ENV.test(name)));

/** The task as the child can find it: where all of them are is said by a variable that it does not get. Without memory there is none. */
const taskOf = (task: CoreTaskRef | null | undefined): CoreTaskRef | null => (task && !memoryDisabled() ? { ...task, root: resolve(task.root ?? podaProjectMemoryRoot()) } : null);
const dirOf = (deps: CoreHostDeps): string => resolve(deps.journalDir ?? coreJournalDir());

const OUTCOMES: ReadonlySet<unknown> = new Set<CoreOutcome>(["finished", "incomplete", "failed", "refused", "cancelled", "uncertain"]);
const isText = (value: unknown): value is string => typeof value === "string";
const areTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

function snapshotFrom(value: unknown): CoreSnapshot | null {
	if (!isRecord(value)) return null;
	const { lastActivityAt, activity, signatures, account, reads } = value;
	return isCount(lastActivityAt) && areTexts(activity) && areTexts(signatures) && isAccount(account) && isCount(reads) ? { lastActivityAt, activity, signatures, account: account as CoreSnapshot["account"], reads } : null;
}

/** Null: it is not the result of this order, or something that has to be there is not. Of what may be missing, what cannot be used is left out. */
function resultFrom(value: unknown, order: WorkerOrder, logPath: string): CoreResult | null {
	if (!isRecord(value) || value.runId !== order.runId || !OUTCOMES.has(value.outcome) || !isText(value.text) || typeof value.started !== "boolean" || typeof value.accountPartial !== "boolean") return null;
	if (!isAccount(value.account) || !Array.isArray(value.evidence) || !value.evidence.every(isPlace) || !isCount(value.durationMs) || !areTexts(value.notes)) return null;
	const model = isRecord(value.observed) && isRecord(value.observed.model) ? value.observed.model : {};
	const also = Object.fromEntries(Object.entries({ answer: isText, partial: isText, unread: areTexts, refusal: isText, limit: isText, errorClass: isText, failureOrigin: isText }).filter(([name, fits]) => fits(value[name])).map(([name]) => [name, value[name]])) as Partial<CoreResult>;
	return {
		...also,
		...(typeof value.canFollow === "boolean" ? { canFollow: value.canFollow } : {}),
		runId: order.runId,
		outcome: value.outcome as CoreOutcome,
		text: value.text,
		requested: order.request.alias,
		resolved: order.plan.destination,
		observed: { model: model.known === true && isText(model.value) ? known(model.value) : unknown(isText(model.why) ? model.why : "no lo dijo") },
		started: value.started,
		account: value.account as CoreResult["account"],
		accountPartial: value.accountPartial,
		evidence: value.evidence,
		durationMs: value.durationMs,
		notes: value.notes,
		...(existsSync(logPath) ? { logPath } : {}),
	};
}

interface Job {
	readonly order: WorkerOrder;
	/** To take them out of whatever is said of it from here. */
	readonly keys: readonly string[];
	readonly maxMs: number;
	readonly news: (event: CoreEvent | null) => void;
}

function inChild(deps: CoreHostDeps, { order, keys, maxMs, news }: Job): CoreRun {
	const startedAt = Date.now();
	const path = join(order.journalDir, `${order.runId}.jsonl`);
	const cancelFile = join(tmpdir(), `poda-core-cancel-${order.runId}-${randomUUID()}.flag`);
	const toldOrder: WorkerOrder = { ...order, cancelFile };
	const removeCancel = (): void => {
		try {
			unlinkSync(cancelFile);
		} catch {
			// Already gone.
		}
	};
	let seen: CoreSnapshot = { lastActivityAt: startedAt, activity: [], signatures: [], account: null, reads: 0 };
	/** Something was asked of a provider, and is still without an answer: as far as it was heard here. Its record says it better. */
	let heard = { asked: false, waiting: false };
	let why: "cancelled" | "time" | null = null;
	let given: CoreResult | null = null;
	let said = "";
	/** It is being ended from outside: how that went is said by whoever does it, and not by its closing. */
	let struck = false;
	let child: ChildProcess | null = null;
	let stopTimer: NodeJS.Timeout | undefined;
	let drain: NodeJS.Timeout | undefined;
	const tell = (value: ToWorker): void => void (child?.stdin?.writable && child.stdin.write(`${JSON.stringify(value)}\n`));
	const hide = (text: string): string => hideKeys(text, keys);

	/** What there is to say of one that ended without its result. */
	const lost = (what: string, over: Partial<CoreResult> = {}): CoreResult => {
		const { asked, waiting } = askedOf(order.runId, order.journalDir) ?? heard;
		return {
			runId: order.runId,
			outcome: why === "cancelled" ? "cancelled" : waiting ? "uncertain" : "failed",
			text: hide([why === "cancelled" ? "Cancelado." : why === "time" ? "Se acabó el tiempo." : "", what, waiting ? "Lo que estaba pedido pudo cobrarse." : ""].filter(Boolean).join(" ")),
			requested: order.request.alias,
			resolved: order.plan.destination,
			observed: { model: unknown("el proceso terminó sin decirlo") },
			started: asked,
			account: seen.account,
			accountPartial: asked,
			evidence: [],
			...(why === "time" ? { limit: "time" as const, errorClass: "EXECUTION_TIMEOUT" as const, failureOrigin: "timeout" as const } : { failureOrigin: "host_os" as const }),
			durationMs: Date.now() - startedAt,
			...(existsSync(path) ? { logPath: path } : {}),
			notes: [],
			...over,
		};
	};

	/** Nothing more of what it said is to come. */
	let allHeard: () => void = () => {};
	const closed = new Promise<void>((resolve) => (allHeard = resolve));
	let out = false;
	let left: () => void = () => {};
	const gone = new Promise<void>((resolve) => (left = resolve)).then(() => void (out = true));
	/** Ends it, and says whether it is gone. It starts nothing of its own, so that is known by its own exit, which comes a little after it is ended. */
	const end = async (): Promise<boolean> => {
		const ended = await (deps.end ?? killChildTreeAsync)(child).catch(() => false);
		await within(gone, ended ? EXIT_MS : EXIT_MS / 10);
		return out;
	};
	let settled = false;
	let resolveDone: (result: CoreResult) => void = () => {};
	const done = new Promise<CoreResult>((settle) => (resolveDone = settle));
	/** Only the first counts. From then on nothing of it is waited for nor heard; if it is still there, the end of its input tells it to leave. */
	const finish = (result: CoreResult): void => {
		if (settled) return;
		settled = true;
		for (const timer of [stopTimer, limit, drain]) clearTimeout(timer);
		for (const stream of [child?.stdin, child?.stdout, child?.stderr]) stream?.destroy();
		removeCancel();
		resolveDone(result);
	};
	/** Ends it from outside. What it had said before counts; that it could not be ended is said. */
	const strike = async (because = "no se detuvo solo"): Promise<void> => {
		struck = true;
		const ended = await end();
		// Its answer may still be on its way here.
		if (ended && !given) await within(closed, DRAIN_MS);
		if (given) return finish(ended ? given : { ...given, outcome: "uncertain", unconfirmed: true, notes: [...given.notes, "dio su respuesta, pero no pude confirmar que su proceso terminara"] });
		finish(lost(ended ? `Tuve que cerrar su proceso, porque ${because}.` : "No pude confirmar que su proceso terminara: puede seguir y gastar.", ended ? {} : { unconfirmed: true }));
	};
	const limit = setTimeout(() => {
		why ??= "time";
		void strike();
	}, maxMs + (deps.lateMs ?? LATE_MS));

	const take = (value: unknown): void => {
		if (!isRecord(value)) return;
		if ("result" in value) {
			if (given) return;
			given = resultFrom(value.result, order, path);
			if (!given) return;
			child?.stdin?.end();
			clearTimeout(stopTimer);
			stopTimer = setTimeout(() => void strike(), deps.leaveMs ?? LEAVE_MS);
			return;
		}
		const event = isRecord(value.event) && isText(value.event.kind) ? value.event : null;
		if (event?.kind === "model_request") heard = { asked: true, waiting: true };
		else if (event?.kind === "model_answer" || (event?.kind === "model_failed" && event.uncertain === false)) heard = { ...heard, waiting: false };
		seen = snapshotFrom(value.snapshot) ?? seen;
		news(event as CoreEvent | null);
	};
	const hear = (line: string): void => {
		try {
			take(eachText(JSON.parse(line) as unknown, hide));
		} catch {
			// Something that Node or a module printed: it is not of this conversation. Nor may a watcher of it take this process down.
		}
	};
	/** The line of what it printed that says what went wrong. */
	const fault = (): string => {
		// Without its last line when there was more: the key may be cut there, and would not be known.
		const whole = said.length < MAX_ERROR_CHARS ? said : said.slice(0, Math.max(0, said.lastIndexOf("\n")));
		return hide(whole).split(/\r?\n/).find((row) => /error/i.test(row))?.trim().slice(0, 300) ?? "";
	};
	const conclude = (code: number | null, signal: NodeJS.Signals | null): void => {
		if (struck) return;
		const tail = fault();
		finish(given ?? lost(why ? "" : `El proceso del agente terminó sin dar su respuesta (${signal ?? code}).${tail ? ` ${tail}` : ""}`));
	};
	const notOpened = (err: unknown): void => {
		left();
		finish(lost(`No pude abrir su proceso: ${err instanceof Error ? err.message : String(err)}.`));
	};
	try {
		// Outside Windows it leads a group of its own, which is how what hangs from it is ended with it.
		const made = spawn(process.execPath, [`--max-old-space-size=${MEMORY_MB}`, deps.worker ?? WORKER], { cwd: dirname(deps.worker ?? WORKER), env: childEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
		child = made;
		const lines = new PodaLineBuffer(MAX_LINE_CHARS);
		made.once("error", (err) => made.pid === undefined && notOpened(err));
		for (const stream of [made.stdin, made.stdout, made.stderr]) stream.on("error", () => {});
		made.stderr.setEncoding("utf8").on("data", (text: string) => void (said.length < MAX_ERROR_CHARS && (said = `${said}${text}`.slice(0, MAX_ERROR_CHARS))));
		made.stdout.setEncoding("utf8").on("data", (text: string) => {
			const read = lines.push(text);
			read.lines.forEach(hear);
			if (read.overflow && !struck) void strike("dio una respuesta demasiado grande");
		});
		made.once("exit", (code, signal) => {
			left();
			if (!settled) drain = setTimeout(() => conclude(code, signal), DRAIN_MS);
		});
		made.once("close", (code, signal) => {
			allHeard();
			conclude(code, signal);
		});
		tell({ order: toldOrder });
	} catch (err) {
		notOpened(err);
	}
	return {
		id: order.runId,
		cancel: () => {
			if (why || given || settled) return;
			why = "cancelled";
			// Synchronous marker the child can observe before it publishes anything, even if it is busy preparing.
			try {
				writeFileSync(cancelFile, "cancel");
			} catch {
				// The message over its input still asks it to stop.
			}
			tell({ cancel: true });
			stopTimer = setTimeout(() => void strike(), deps.stopMs ?? STOP_MS);
		},
		done,
		gone,
		snapshot: () => seen,
		endAgain: end,
	};
}

/** An agent, in its own process. What the user took away is read there from `deps.task`, and `withdrawn` of the input is not used. */
export function childEngine(deps: CoreHostDeps = {}): CoreApiEngine {
	return (input) => {
		const { request, plan, profile, key, given, closing } = input;
		const runId = input.runId ?? newRunId(profile.alias);
		const order: WorkerOrder = { kind: "run", runId, journalDir: dirOf(deps), task: taskOf(deps.task), request, plan, profile, key, ...(given ? { given } : {}), ...(closing ? { closing } : {}) };
		return inChild(deps, { order, keys: [key], maxMs: profile.limits.maxMs, news: (event) => void (event && input.onEvent?.(event)) });
	};
}

/**
 * A whole plan, in a process of its own with all its steps. How many works each agent has at once is counted here, for all: the plan gets its
 * places before it starts, and keeps them until its process is gone. With none left for one of its agents it does not start.
 */
export function childPlans(deps: CoreHostDeps = {}): (input: CorePlanStart) => CoreRun {
	return (input) => {
		const { request, plan, spec, limits, places } = input;
		const runId = input.runId ?? newRunId(PLAN_ALIAS);
		const had = new Map<string, number>();
		const free = (): void => {
			for (const [alias, count] of had) for (let one = 0; one < count; one++) places.free(alias);
			had.clear();
		};
		const steps: [string, PlannedStep][] = [];
		const uses = (alias: string): number => [...input.steps.values()].filter((step) => step.profile.alias === alias).length;
		for (const [id, step] of input.steps) {
			const { alias, limits: own } = step.profile;
			if (!had.has(alias)) {
				let count = 0;
				while (count < Math.min(limits.maxAtOnce, uses(alias)) && places.take(alias, own.maxAtOnce)) count += 1;
				had.set(alias, count);
				if (count === 0) {
					free();
					return refusedRun(runId, input, `No inicié el plan: ${alias} ya tiene ${places.busy(alias)} trabajos en marcha, que es su límite.`);
				}
			}
			steps.push([id, { ...step, profile: { ...step.profile, limits: { ...own, maxAtOnce: had.get(alias)! } } }]);
		}
		const order: WorkerOrder = { kind: "plan", runId, journalDir: dirOf(deps), task: taskOf(deps.task), request, plan, spec, steps, limits };
		const run = inChild(deps, { order, keys: [...new Set(steps.map(([, step]) => step.key))], maxMs: limits.maxMs, news: () => input.onStep?.() });
		void run.gone!.then(free);
		return run;
	};
}

function refusedRun(runId: string, { request, plan }: CorePlanStart, text: string): CoreRun {
	const result: CoreResult = { runId, outcome: "refused", text, refusal: "too_many_at_once", requested: request.alias, resolved: plan.destination, observed: { model: unknown("no empezó") }, started: false, account: null, accountPartial: false, evidence: [], durationMs: 0, notes: [] };
	return { id: runId, cancel: () => {}, done: Promise.resolve(result), snapshot: () => ({ lastActivityAt: Date.now(), activity: [], signatures: [], account: null, reads: 0 }) };
}
