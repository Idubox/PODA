/**
 * PODA Core — a plan as the orchestrator writes it: which steps, who does each one and which ones it waits for. It decides; PODA checks that
 * it can be done, whole, before anything is spent, and never adds, drops or changes a step.
 */
import { PLAN_ALIAS, shortHash } from "./config.js";

export const MAX_STEPS = 12;
const MAX_NEED_CHARS = 20_000;
const MAX_FILES = 20;

/**
 * `read`: looks at the project. `join`: PODA itself puts together what others found, with no model. `audit`: checks it against the files.
 * `summary`: says it short, with nothing new to read.
 */
export type StepKind = "read" | "join" | "audit" | "summary";
const KINDS: ReadonlySet<string> = new Set<StepKind>(["read", "join", "audit", "summary"]);

export interface PlanStep {
	readonly id: string;
	readonly kind: StepKind;
	/** Null only for a `join`. */
	readonly agent: string | null;
	readonly need: string;
	readonly files: readonly string[];
	readonly after: readonly string[];
}
export interface PlanSpec {
	readonly steps: readonly PlanStep[];
	/** An earlier run of this very plan, whose finished steps are kept. */
	readonly resume: string | null;
	/** What came with the plan and is not of it: the context, and what the user took away. Each step gets it. */
	readonly context: string;
	/** Of the steps and the context, not of what it goes on from. */
	readonly hash: string;
}

export class PlanError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const short = (value: unknown): string => JSON.stringify(String(value).slice(0, 40));

/** The first whole object of a text, and what is around it. */
function objectIn(text: string): { readonly json: string; readonly rest: string } | null {
	// `idu_do` puts the context before what is asked, and it may have braces of its own.
	const mark = text.indexOf("[Task]\n");
	const from = text.indexOf("{", mark < 0 ? 0 : mark);
	if (from < 0) return null;
	let depth = 0;
	let quoted = false;
	for (let at = from; at < text.length; at++) {
		const char = text[at];
		if (quoted) {
			if (char === "\\") at++;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) {
			const before = text.slice(0, from).replace(/^\[Context\]\n/, "").replace(/\[Task\]\n/, "");
			const rest = `${before}\n\n${text.slice(at + 1)}`.replace(/```(?:json)?/g, "").trim();
			return { json: text.slice(from, at + 1), rest };
		}
	}
	return null;
}

function textsOf(where: string, name: string, value: unknown, most: number): readonly string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > most || value.some((one) => typeof one !== "string" || one.trim() === "")) throw new PlanError(`\`${name}\` de ${where} tiene que ser una lista de textos, ${most} como mucho`);
	return [...new Set((value as string[]).map((one) => one.trim()))];
}

function stepFrom(value: unknown, index: number): PlanStep {
	if (!isRecord(value)) throw new PlanError(`el paso ${index + 1} no es un objeto`);
	if (typeof value.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,29}$/.test(value.id)) throw new PlanError(`el paso ${index + 1} necesita un \`id\` de minúsculas, números y guiones`);
	const where = `el paso "${value.id}"`;
	const strange = Object.keys(value).find((name) => !["id", "kind", "agent", "need", "files", "after"].includes(name));
	if (strange !== undefined) throw new PlanError(`${where} tiene un campo que no conozco: ${short(strange)}`);
	const kind = value.kind ?? "read";
	if (typeof kind !== "string" || !KINDS.has(kind)) throw new PlanError(`\`kind\` de ${where} solo puede ser read, join, audit o summary`);
	const after = textsOf(where, "after", value.after, MAX_STEPS);
	const files = textsOf(where, "files", value.files, MAX_FILES);
	if (kind !== "read" && after.length === 0) throw new PlanError(`${where} necesita \`after\`: los pasos con los que trabaja`);
	if (kind === "join") {
		if (value.agent !== undefined || value.need !== undefined || files.length > 0) throw new PlanError(`${where} es un \`join\`: lo hace PODA y no lleva \`agent\`, \`need\` ni \`files\``);
		return { id: value.id, kind, agent: null, need: "", files, after };
	}
	if (typeof value.agent !== "string" || !/^core\.[a-z0-9]{1,30}$/.test(value.agent) || value.agent === PLAN_ALIAS) throw new PlanError(`${where} necesita \`agent\`: el nombre completo de un agente de PODA Core que no sea un plan`);
	if (typeof value.need !== "string" || value.need.trim() === "" || value.need.length > MAX_NEED_CHARS) throw new PlanError(`${where} necesita \`need\`: qué tiene que hacer, en ${MAX_NEED_CHARS} caracteres como mucho`);
	return { id: value.id, kind: kind as StepKind, agent: value.agent, need: value.need.trim(), files, after };
}

/** In an order in which each one comes after those it waits for, and otherwise as they were written. */
function inOrder(steps: readonly PlanStep[]): readonly PlanStep[] {
	const done = new Set<string>();
	const order: PlanStep[] = [];
	while (order.length < steps.length) {
		const next = steps.find((step) => !done.has(step.id) && step.after.every((id) => done.has(id)));
		if (!next) throw new PlanError(`hay pasos que se esperan entre sí: ${steps.filter((step) => !done.has(step.id)).map((step) => step.id).join(", ")}`);
		done.add(next.id);
		order.push(next);
	}
	return order;
}

/** Throws `PlanError`, with what is wrong, for a plan that cannot be done as it is written. */
export function readPlan(text: string): PlanSpec {
	const found = objectIn(text);
	if (!found) throw new PlanError("el encargo tiene que ser un objeto JSON con `steps`");
	let value: unknown;
	try {
		value = JSON.parse(found.json);
	} catch {
		throw new PlanError("el encargo no es JSON válido");
	}
	if (!isRecord(value) || !Array.isArray(value.steps)) throw new PlanError("el encargo tiene que ser un objeto JSON con `steps`");
	const strange = Object.keys(value).find((name) => name !== "steps" && name !== "resume");
	if (strange !== undefined) throw new PlanError(`el plan tiene un campo que no conozco: ${short(strange)}`);
	if (value.resume !== undefined && typeof value.resume !== "string") throw new PlanError("`resume` tiene que ser el identificador de una ejecución anterior");
	if (value.steps.length === 0 || value.steps.length > MAX_STEPS) throw new PlanError(`un plan lleva de 1 a ${MAX_STEPS} pasos`);
	const steps = value.steps.map(stepFrom);
	const ids = new Set(steps.map((step) => step.id));
	if (ids.size < steps.length) throw new PlanError("hay dos pasos con el mismo `id`");
	for (const step of steps) {
		const lost = step.after.find((id) => !ids.has(id));
		if (lost !== undefined) throw new PlanError(`el paso "${step.id}" espera a ${short(lost)}, que no existe`);
	}
	if (steps.every((step) => step.kind === "join" || step.kind === "audit")) throw new PlanError("el plan no tiene ningún paso que haga el trabajo");
	const order = inOrder(steps);
	return { steps: order, resume: value.resume ?? null, context: found.rest, hash: shortHash([order, found.rest]) };
}
