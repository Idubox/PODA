/**
 * PODA Core — does the steps of a plan that the orchestrator wrote: each when those it waits for are done, some at once, all from one budget.
 * It asks no model what to do next, repeats nothing by itself and says of each step whether it was done, read and checked.
 */
import { AUDIT_COMPLETE } from "../terminal/learning.js";
import { accountInput, accountOutput, type TokenAccount } from "../terminal/token-accounting.js";
import { detectDataFloor, higherTier, isBelowTier } from "../../data-tiers.js";
import type { DataTier } from "../../types.js";
import { addAccounts, changedReadings, claimLabel, claimsOf, covers, placesOf, refusedBy } from "./api-engine.js";
import { PlanBudget } from "./budget.js";
import { PLAN_ALIAS, shortHash, type CoreAgentProfile, type CorePlanLimits } from "./config.js";
import { unknown, type CoreEvidence, type CoreOutcome, type CorePlan, type CoreRequest, type CoreResult, type CoreRun } from "./contract.js";
import { coreJournalDir, newRunId } from "./journal.js";
import { PlanJournal, readPlanJournal, type EarlierPlan } from "./plan-journal.js";
import type { PlanSpec, PlanStep } from "./plan-spec.js";
import { modelLabel } from "./planner.js";
import type { Places } from "./places.js";
import type { CoreApiEngine } from "./port.js";
import { hideKeys } from "./transport.js";
import { Workspace } from "./workspace.js";

export interface PlannedStep {
	readonly plan: CorePlan;
	readonly profile: CoreAgentProfile;
	readonly key: string;
}
export interface CorePlanStart {
	readonly request: CoreRequest;
	readonly plan: CorePlan;
	readonly spec: PlanSpec;
	/** By step; a `join` has none. */
	readonly steps: ReadonlyMap<string, PlannedStep>;
	readonly limits: CorePlanLimits;
	readonly withdrawn: () => readonly string[] | null;
	readonly places: Places;
	/** Its name, when whoever starts it has to know it before. */
	readonly runId?: string;
	/** Each time that something of it goes on. */
	readonly onStep?: () => void;
}

const AUDIT_ASK = `Comprueba en los archivos lo que dicen los resultados de arriba: lee cada línea que citan. Si todo es correcto, responde solo con esta frase, en inglés y sin nada más: ${AUDIT_COMPLETE} Si no, di qué está mal o no se puede comprobar, con su archivo y su línea.`;
const SUMMARY_ASK = "No tienes herramientas: usa solo los resultados de arriba. Conserva los archivos y las líneas que citan, y di qué quedó sin comprobar.";
/** What a request carries beside its answer, at the least. */
const LEAST_INPUT = 2_000;
/** To look, to answer, and one more that the engine keeps to conclude. */
const LEAST_TURNS = 3;
/** Of the time that is left, what a reader may take: the rest is to check and conclude. */
const READ_SHARE = 0.6;
const OUTCOME: Readonly<Record<CoreOutcome, string>> = { finished: "terminado", incomplete: "incompleto", failed: "falló", refused: "rechazado", cancelled: "cancelado", uncertain: "incierto" };

const closes = (step: PlanStep): boolean => step.kind === "audit" || step.kind === "summary";
/** A reader needs room for one look at least, and then to answer; who only concludes, just to answer. */
const leastFor = (step: PlanStep, profile: CoreAgentProfile): number => (step.kind === "summary" ? 1 : 2) * (profile.limits.maxAnswerTokens + LEAST_INPUT);
const tokens = (count: number): string => String(Math.round(count)).replace(/\B(?=(\d{3})+$)/g, ".");
const isClean = (one: Done): boolean => one.outcome === "finished" && one.text.trim() === AUDIT_COMPLETE;

/** Why a plan has no room in its own limits, before anything is spent, or null. */
export function noRoom(spec: PlanSpec, limits: CorePlanLimits, profileOf: (step: PlanStep) => CoreAgentProfile): string | null {
	const working = spec.steps.filter((step) => step.kind !== "join");
	const needed = working.reduce((all, step) => all + (closes(step) ? Math.max(limits.reserveTokens, leastFor(step, profileOf(step))) : leastFor(step, profileOf(step))), 0);
	if (needed > limits.maxTokens) return `sus pasos necesitan al menos ${tokens(needed)} tokens, y el plan tiene ${tokens(limits.maxTokens)}`;
	const poor = working.find((step) => profileOf(step).limits.maxTokens < leastFor(step, profileOf(step)));
	if (poor) return `el límite de tokens de ${poor.agent} no da para una respuesta suya`;
	const short = working.find((step) => step.kind !== "summary" && profileOf(step).limits.maxTurns < LEAST_TURNS);
	return short ? `${short.agent} tiene ${short.agent && profileOf(short).limits.maxTurns} peticiones como mucho, y para mirar y responder hacen falta ${LEAST_TURNS}` : null;
}

interface Done {
	readonly step: PlanStep;
	readonly outcome: CoreOutcome;
	/** What it said, without what PODA adds; empty when it left nothing to work with. */
	readonly text: string;
	/** Where it looked itself. */
	readonly read: readonly CoreEvidence[];
	/** All that its words may come from: what it looked at and what those before it had. It goes with the words wherever they go. */
	readonly sources: readonly CoreEvidence[];
	/** The steps whose words these are: a `join` has those of others. */
	readonly parts: readonly string[];
	/** The most delicate data that its words may have, by who wrote them; null when nobody did. */
	readonly tier: DataTier | null;
	readonly model: string | null;
	readonly note: string;
	readonly unread?: readonly string[];
	readonly kept?: boolean;
}
const union = (lists: readonly (readonly CoreEvidence[])[]): readonly CoreEvidence[] => [...new Map(lists.flat().map((one) => [JSON.stringify([one.path, one.from, one.to, one.sha256]), one])).values()];
const nothing = (step: PlanStep, outcome: CoreOutcome, note: string): Done => ({ step, outcome, text: "", read: [], sources: [], parts: [step.id], tier: null, model: null, note });
const tierOf = (inputs: readonly Done[], own: DataTier | null = null): DataTier | null => inputs.reduce((most, one) => (one.tier === null ? most : higherTier(most ?? undefined, one.tier)), own);

export function runPlan(deps: { readonly engine: CoreApiEngine; readonly journalDir?: string }, input: CorePlanStart): CoreRun {
	const { request, spec, limits } = input;
	const startedAt = Date.now();
	const id = input.runId ?? newRunId(PLAN_ALIAS);
	const dir = deps.journalDir ?? coreJournalDir();
	const keys = [...new Set([...input.steps.values()].map((one) => one.key))];
	/** Of every step: what one of them reads may have the key of another. */
	const hide = (text: string): string => hideKeys(text, keys);
	const budget = new PlanBudget(limits.maxTokens, new Map(spec.steps.filter(closes).map((step) => [step.id, Math.max(limits.reserveTokens, leastFor(step, input.steps.get(step.id)!.profile))])));
	const done = new Map<string, Done>();
	const running = new Map<string, { readonly run: CoreRun; readonly over: Promise<void> }>();
	const notes: string[] = [];
	const halted = new AbortController();
	let stop: "cancelled" | "time" | null = null;
	const stopped = new Promise<void>((resolve) => halted.signal.addEventListener("abort", () => resolve(), { once: true }));
	let account: TokenAccount | null = null;
	let accountPartial = false;
	let sent = false;
	let journal: PlanJournal | null = null;
	let broken: unknown = null;
	let lastActivityAt = startedAt;
	const timeLeft = (): number => limits.maxMs - (Date.now() - startedAt);

	const halt = (why: "cancelled" | "time"): void => {
		stop ??= why;
		for (const { run } of running.values()) run.cancel();
		halted.abort();
	};
	const moved = (): void => {
		lastActivityAt = Date.now();
		input.onStep?.();
	};
	const settle = (one: Done, runId: string | null = null, own: TokenAccount | null = null, spent = 0, measured = true, from?: string): void => {
		done.set(one.step.id, one);
		budget.skip(one.step.id);
		journal!.add({ kind: "step_ended", step: one.step.id, runId, outcome: one.outcome, text: one.text, evidence: one.read, account: own, spent, measured, model: one.model, ...(one.unread ? { unread: one.unread } : {}), ...(from ? { from } : {}) });
		moved();
	};
	const notDone = (step: PlanStep, why: string, outcome: CoreOutcome = "failed"): void => settle(nothing(step, outcome, `no se hizo: ${why}`));

	const joined = (step: PlanStep, inputs: readonly Done[]): Done => {
		const missing = inputs.filter((one) => !one.text).map((one) => one.step.id);
		return {
			step,
			outcome: inputs.every((one) => one.outcome === "finished") ? "finished" : "incomplete",
			text: inputs.filter((one) => one.text).map((one) => `### ${one.step.id}${one.outcome === "finished" ? "" : " (incompleto)"}\n${one.text}`).join("\n\n"),
			read: [],
			sources: union(inputs.map((one) => one.sources)),
			parts: [...new Set(inputs.flatMap((one) => (one.text ? one.parts : [])))],
			tier: tierOf(inputs),
			model: null,
			note: missing.length > 0 ? `falta lo de ${missing.join(", ")}` : "",
		};
	};

	const inputsOf = (step: PlanStep): readonly Done[] => step.after.map((one) => done.get(one)!);
	/** Ends a step that needs nobody: it only joins, it has nothing to work with or its provider may not see it. False when it has to be done. */
	const settledAlone = (step: PlanStep): boolean => {
		const inputs = inputsOf(step);
		const empty = inputs.filter((one) => !one.text);
		// Who joins, checks or concludes does it with what there is, and says what is missing; a reader was asked to start from all of it.
		if (step.kind === "read" ? empty.length > 0 : empty.length === inputs.length) return notDone(step, `${empty.map((one) => one.step.id).join(", ")} no dejó nada con lo que trabajar`), true;
		if (step.kind === "join") return settle(joined(step, inputs)), true;
		// What others read goes now to this one's provider, that may not be allowed to see it.
		const { profile } = input.steps.get(step.id)!;
		const refuses = refusedBy(profile);
		const refused = [...new Set(inputs.flatMap((one) => one.sources.map((place) => place.path)))].filter((path) => refuses(path) !== null);
		if (refused.length > 0) return notDone(step, `recibiría lo leído en ${refused.slice(0, 5).join(", ")}, y su proveedor no puede ver esos datos`, "refused"), true;
		// Neither what was said by somebody who may see more, when it is of what this one may not: the name of a file does not tell it.
		const own = profile.provider.dataTier;
		const delicate = inputs.filter((one) => one.tier !== null && isBelowTier(own, one.tier) && isBelowTier(own, detectDataFloor({ task: one.text }).tier));
		if (delicate.length > 0) return notDone(step, `recibiría lo que dijo ${delicate.map((one) => one.step.id).join(", ")}, que habla de datos que su proveedor no puede ver`, "refused"), true;
		return false;
	};

	/** True when the step started or was settled without starting; false when it has to wait for something of another one. */
	const begin = (step: PlanStep): boolean => {
		if (running.size >= limits.maxAtOnce) return false;
		const { plan, profile, key } = input.steps.get(step.id)!;
		const given = inputsOf(step).filter((one) => one.text);
		const inherited = union(given.map((one) => one.sources));
		const waiting = spec.steps.filter((one) => !done.has(one.id) && !running.has(one.id));
		const readers = waiting.filter((one) => one.kind === "read" && one !== step);
		const part = budget.offer(step.id, profile.limits.maxTokens, leastFor(step, profile), readers.map((one) => leastFor(one, input.steps.get(one.id)!.profile)));
		if (part === 0) {
			// One that is at work may spend less than it was given.
			if (running.size > 0) return false;
			return notDone(step, "no quedaba presupuesto"), true;
		}
		// The last thing asked for: giving a place back wakes whoever waits for one, and two plans would wake each other for ever.
		if (!input.places.take(profile.alias, profile.limits.maxAtOnce)) return false;
		budget.take(step.id, part);
		const left = Math.max(1, timeLeft());
		const maxMs = Math.max(1, Math.min(profile.limits.maxMs, Math.floor(closes(step) ? left / waiting.filter(closes).length : left * READ_SHARE)));
		const ask = step.kind === "audit" ? AUDIT_ASK : step.kind === "summary" ? SUMMARY_ASK : "";
		const runId = newRunId(profile.alias);
		/** Whatever becomes of it, once: its place and its part go back. */
		const leave = (figure: number | null): number => {
			running.delete(step.id);
			input.places.free(profile.alias);
			accountPartial ||= figure === null;
			return budget.settle(step.id, figure);
		};
		let run: CoreRun;
		try {
			// Before it exists: nothing of it may leave without this being written.
			journal!.add({ kind: "step_started", step: step.id, runId, tokens: part });
			run = deps.engine({
				runId,
				request: { alias: profile.alias, task: [step.need, ask, spec.context].filter(Boolean).join("\n\n"), workingDir: request.workingDir, files: [...new Set([...request.files, ...step.files])], dataFloor: input.plan.tier, sessionId: null, askedBy: id },
				plan,
				profile: { ...profile, limits: { ...profile.limits, maxTokens: part, maxMs } },
				key,
				hide,
				withdrawn: input.withdrawn,
				given: given.map((one) => ({ from: `${one.step.id}${one.outcome === "finished" ? "" : ", incompleto"}`, text: one.text, evidence: one.sources })),
				...(step.kind === "summary" ? { closing: true } : {}),
				onEvent: moved,
			});
		} catch (err) {
			leave(0);
			throw err;
		}
		const ended = (result: CoreResult): void => {
			sent ||= result.started;
			const read = result.account && accountInput(result.account);
			const wrote = result.account && accountOutput(result.account);
			const figure = !result.started ? 0 : result.accountPartial ? null : result.account === null ? 0 : read === null || wrote === null ? null : read + wrote;
			const spent = leave(figure);
			account = addAccounts(account, result.account);
			for (const note of result.notes) notes.push(`${step.id}: ${note}`);
			const text = result.outcome === "finished" || result.outcome === "incomplete" ? hide(result.answer ?? "") : "";
			const model = `${profile.provider.name}/${result.observed.model.known ? result.observed.model.value : profile.model}`;
			settle({ step, outcome: result.outcome, text, read: result.evidence, sources: union([inherited, result.evidence]), parts: [step.id], tier: tierOf(given, profile.provider.dataTier), model, note: text ? "" : hide(result.text).slice(0, 300), ...(text && result.unread ? { unread: result.unread } : {}) }, runId, result.account, spent, figure !== null);
		};
		const crashed = (err: unknown): void => {
			broken ??= err;
			halt("cancelled");
		};
		const over = run.done.then(ended, (err: unknown) => {
			sent = true;
			leave(null);
			crashed(err);
		}).catch(crashed);
		running.set(step.id, { run, over });
		moved();
		return true;
	};

	const result = (outcome: CoreOutcome, text: string, over: Partial<CoreResult> = {}): CoreResult => {
		try {
			journal?.add({ kind: "plan_ended", outcome });
		} catch {
			notes.push("no pude dejar escrito el final de este plan");
		}
		return {
			runId: id,
			outcome,
			text: hide(text),
			requested: request.alias,
			resolved: input.plan.destination,
			observed: { model: unknown("cada paso tuvo el suyo") },
			started: sent,
			account,
			accountPartial,
			evidence: union([...done.values()].filter((one) => !one.kept).map((one) => one.read)),
			...(stop === "time" ? { limit: "time" as const } : {}),
			durationMs: Date.now() - startedAt,
			...(journal ? { logPath: journal.path } : {}),
			notes: notes.map(hide),
			...over,
		};
	};

	/** Takes from an earlier run what it finished, as long as looking again finds the same and all that it came from is taken too. */
	const keep = async (earlier: EarlierPlan): Promise<void> => {
		const onTime = async (): Promise<void> => {
			// So that a stop is heard among many readings.
			await new Promise((next) => setImmediate(next));
			if (timeLeft() <= 0) halt("time");
			halted.signal.throwIfAborted();
		};
		const again = { note: "de la ejecución anterior", kept: true };
		for (const step of spec.steps) {
			if (timeLeft() <= 0) halt("time");
			if (stop !== null) return;
			const was = earlier.ended.get(step.id);
			if (!was || was.outcome !== "finished" || !was.text || !step.after.every((one) => done.get(one)?.kept)) continue;
			const inputs = inputsOf(step);
			if (step.kind === "join") {
				// Made again of what it joins, and not believed.
				settle({ ...joined(step, inputs), ...again }, null, null, 0, true, spec.resume!);
				continue;
			}
			const { profile } = input.steps.get(step.id)!;
			const workspace = new Workspace({ root: request.workingDir, withdrawn: input.withdrawn, hide, refuses: refusedBy(profile) });
			let changed: string[] | null;
			try {
				const told = was.runId === null ? null : { runId: was.runId, revision: profile.revision, workingDir: request.workingDir, text: was.text, evidence: was.evidence, closing: step.kind === "summary" };
				changed = told && (await changedReadings(told, dir, workspace, halted.signal, onTime));
			} catch (err) {
				if (stop !== null) return;
				throw err;
			}
			if (changed === null || changed.length > 0) {
				notes.push(`${step.id}: se repite, porque ${changed ? `ya no da lo mismo ${changed.slice(0, 5).join(", ")}` : "su registro no está o no dice lo mismo"}`);
				continue;
			}
			settle({ step, outcome: "finished", text: was.text, read: was.evidence, sources: union([...inputs.map((one) => one.sources), was.evidence]), parts: [step.id], tier: tierOf(inputs, profile.provider.dataTier), model: was.model, ...(was.unread ? { unread: was.unread } : {}), ...again }, was.runId, null, 0, true, spec.resume!);
		}
	};

	const work = async (): Promise<CoreResult> => {
		const revisions = Object.fromEntries([...input.steps.values()].map((one) => [one.profile.alias, one.profile.revision]));
		// The files that came beside the plan are of the work too.
		const print = shortHash([spec.hash, [...request.files].sort()]);
		let earlier: EarlierPlan | null = null;
		if (spec.resume !== null) {
			earlier = readPlanJournal(spec.resume, dir);
			const same = earlier && earlier.header.plan === print && earlier.header.workingDir === request.workingDir && Object.entries(revisions).every(([alias, revision]) => earlier!.header.revisions[alias] === revision);
			if (!earlier || !same) return result("refused", "No puedo seguir ese plan: no existe, o era otro plan, otros archivos, otra carpeta u otra configuración.", { refusal: "session_mismatch" });
		}
		const before = { measured: earlier?.header.before.measured ?? 0, assumed: earlier?.header.before.assumed ?? 0 };
		for (const one of earlier?.ended.values() ?? []) before[one.measured ? "measured" : "assumed"] += one.spent;
		for (const one of earlier?.cut.values() ?? []) {
			before.assumed += one.tokens;
			notes.push(`${one.step}: la ejecución anterior se cortó en este paso, y pudo cobrarse`);
		}
		budget.earlier(before.measured, before.assumed);
		journal = new PlanJournal(id, dir, hide);
		journal.add({ kind: "plan", runId: id, resumes: spec.resume, plan: print, workingDir: request.workingDir, revisions, before, steps: spec.steps.map(({ id: step, kind, agent, after }) => ({ id: step, kind, agent, after })) });
		if (earlier) await keep(earlier);
		while (done.size < spec.steps.length) {
			// The clock cannot ring while something is read: it is looked at too.
			if (timeLeft() <= 0) halt("time");
			if (stop !== null) break;
			const ready = spec.steps.filter((step) => !done.has(step.id) && !running.has(step.id) && step.after.every((one) => done.has(one)));
			// First, and until there are no more, those that need nobody: one that will not be done must not keep budget from the others.
			if (ready.some(settledAlone) || ready.some(begin)) continue;
			const place = input.places.wait();
			await Promise.race([stopped, place.freed, ...[...running.values()].map((one) => one.over)]);
			place.leave();
		}
		await Promise.all([...running.values()].map((one) => one.over));
		if (broken) throw broken;
		return conclude(new Workspace({ root: request.workingDir, withdrawn: input.withdrawn }));
	};

	const conclude = (workspace: Workspace): CoreResult => {
		const all = spec.steps.map((step): Done => done.get(step.id) ?? nothing(step, "cancelled", "no llegó a empezar"));
		const gone = [...new Set(all.flatMap((one) => one.read.map((place) => place.path)))].filter((path) => !workspace.stillGranted(path));
		if (gone.length > 0) return result(stop === "cancelled" ? "cancelled" : "incomplete", `No doy el resultado: el usuario retiró ${gone.join(", ")} mientras se trabajaba. Lo que ya se había leído llegó al proveedor antes de la retirada.`);
		const audits = all.filter((one) => one.step.kind === "audit");
		/** What nobody but an audit went on from. */
		const answers = all.filter((one) => one.step.kind !== "audit" && !all.some((other) => other.step.kind !== "audit" && other.step.after.includes(one.step.id)));
		const given = answers.filter((one) => one.text);
		const reviews = all.filter((one) => one.text && (one.step.kind === "read" || one.step.kind === "summary")).map((one) => ({ one, ...reviewOf(one, audits, all, workspace) }));
		const workers = new Set(all.filter((one) => one.step.kind !== "audit" && one.text && one.model).map((one) => one.model));
		for (const audit of audits) if (audit.text && workers.has(audit.model)) notes.push(`${audit.step.id}: revisó el mismo modelo que hizo parte del trabajo, ${audit.model}`);
		const { total, measured, assumed } = budget.state;
		const agentOf = (step: PlanStep): string => (step.agent ? ` · ${step.agent} (${modelLabel(input.steps.get(step.id)!.profile)})` : "");
		const text = [
			given.length === 0 ? (stop === "cancelled" ? "Cancelado." : stop === "time" ? "Se acabó el tiempo del plan." : "El plan no dejó ningún resultado.") : given.map((one) => (answers.length > 1 && one.step.kind !== "join" ? `### ${one.step.id}\n${one.text}` : one.text)).join("\n\n"),
			...audits.filter((one) => one.text && !isClean(one)).map((one) => `Lo que dijo la revisión (${one.step.id}):\n${one.text}`),
			["Pasos (lo anota PODA, no los modelos):", ...all.map((one) => [`- ${one.step.id}${agentOf(one.step)}`, OUTCOME[one.outcome], one.note, one.read.length > 0 ? `leyó ${placesOf(one.read)}` : "", one.unread?.length ? `cita sin haberlo leído ${one.unread.slice(0, 8).join(", ")}` : ""].filter(Boolean).join(" · "))].join("\n"),
			reviews.length > 0 ? ["Revisión:", ...reviews.map(({ one, said }) => `- ${one.step.id}: ${said}`)].join("\n") : "",
			`Presupuesto: ${tokens(measured + assumed)} de ${tokens(total)} tokens${assumed > 0 ? `, de ellos ${tokens(assumed)} contados por su máximo porque nadie los midió` : ""}. La cuota de la cuenta no se conoce.`,
		].filter(Boolean).join("\n\n");
		const toGoOn = `${text}\n\nPara seguir este mismo plan: \`resume\` con ${id}.`;
		// Who stopped it does not get it as finished, however far it had come.
		if (stop === "cancelled") return result("cancelled", toGoOn);
		if (all.every((one) => one.outcome === "finished") && reviews.every((one) => !one.open)) return result("finished", text);
		if (given.length > 0) return result("incomplete", toGoOn);
		return result(all.some((one) => one.outcome === "uncertain") ? "uncertain" : "failed", toGoOn, stop === "time" ? { errorClass: "EXECUTION_TIMEOUT", failureOrigin: "timeout" } : {});
	};

	const timer = setTimeout(() => halt("time"), limits.maxMs);
	timer.unref?.();
	const over = Promise.resolve()
		.then(work)
		.catch(async (err: unknown): Promise<CoreResult> => {
			// Something of this machine: a record that cannot be written, a folder that went away. What is at work is stopped and waited for.
			halt("cancelled");
			await Promise.all([...running.values()].map((one) => one.over));
			return result([...done.values()].some((one) => one.outcome === "uncertain") ? "uncertain" : "failed", `PODA Core no pudo seguir el plan: ${hide(err instanceof Error ? err.message : String(err)).slice(0, 300)}.`, { failureOrigin: "host_os" });
		})
		.finally(() => {
			clearTimeout(timer);
			journal?.close();
		});
	return {
		id,
		cancel: () => halt("cancelled"),
		done: over,
		snapshot: () => {
			const now = [...running].map(([step, { run }]) => ({ step, ...run.snapshot() }));
			return {
				lastActivityAt: Math.max(lastActivityAt, ...now.map((one) => one.lastActivityAt)),
				activity: [...[...done.values()].map((one) => `${one.step.id}: ${OUTCOME[one.outcome]}`), ...now.flatMap((one) => one.activity.map((line) => `${one.step}: ${line}`))].slice(-60),
				signatures: now.flatMap((one) => one.signatures).slice(-60),
				account: now.reduce((sum, one) => addAccounts(sum, one.account), account),
				reads: now.reduce((sum, one) => sum + one.reads, 0),
			};
		},
	};
}

/** Whether what a step said was checked, and by whom. `open`: it was to be checked and in the end it is not. */
function reviewOf(one: Done, audits: readonly Done[], all: readonly Done[], workspace: Workspace): { readonly said: string; readonly open: boolean } {
	const names = (list: readonly Done[]): string => list.map((audit) => audit.step.id).join(", ");
	const some = (list: readonly string[]): string => list.slice(0, 5).join(", ");
	const changed = workspace.changed(one.sources);
	if (changed.length > 0) return { said: `${some(changed)} cambió después de leerse: esto ya no vale como comprobado`, open: true };
	const mine = audits.filter((audit) => audit.step.after.some((id) => all.find((other) => other.step.id === id)!.parts.includes(one.step.id)));
	if (mine.length === 0) return { said: "nadie lo revisó", open: false };
	const wrong = mine.filter((audit) => audit.text && audit.text.trim() !== AUDIT_COMPLETE);
	if (wrong.length > 0) return { said: `con observaciones de ${names(wrong)}`, open: true };
	const clean = mine.filter(isClean);
	// One that was asked for and did not end may be the one that would have found something.
	if (clean.length < mine.length) return { said: `la revisión de ${names(mine.filter((audit) => !isClean(audit)))} no terminó`, open: true };
	// Several may check it by parts: what counts is what they looked at together, and that it is still so.
	const seen = clean.flatMap((audit) => audit.read);
	const since = workspace.changed(seen);
	if (since.length > 0) return { said: `${some(since)} cambió después de la revisión de ${names(clean)}: ya no vale`, open: true };
	const claims = claimsOf(one.text, one.sources.map((place) => place.path));
	if (claims.length === 0) return { said: `${names(clean)} no puso pegas, pero no cita ningún archivo que comprobar`, open: true };
	const unseen = claims.filter(({ path, lines }) => {
		const there = seen.filter((place) => place.path === path);
		return lines ? !covers(there, lines) : there.length === 0;
	});
	if (unseen.length > 0) return { said: `solo en parte: ${names(clean)} no leyó ${some(unseen.map(claimLabel))}`, open: true };
	return { said: `sin defectos según ${names(clean)}`, open: false };
}
