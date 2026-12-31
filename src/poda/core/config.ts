/**
 * PODA Core — what the user set up for it, in `<IDU_HOME>/poda-core.json`: never in a project, which could then choose where its own text
 * is sent. Without that file, or without `"enabled": true` in it, PODA Core does not exist.
 *
 * The file names the variable that holds a key and never the key. PODA does not read the credentials of any CLI: paying for one gives no
 * right to its API.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getIduHome, readSettingsFile } from "../../config-defaults.js";
import { isDataTier } from "../../data-tiers.js";
import type { DataTier } from "../../types.js";

export const CORE_HARNESS = "poda-core";
/** Not an agent: several steps, each by one of them. */
export const PLAN_ALIAS = "core.plan";
/** Without hyphens: asking for "core.a" would reach "core.a-1" as one of its kind, and nothing here is chosen by PODA. */
const ALIAS = /^core\.[a-z0-9]{1,30}$/;

export interface CoreLimits {
	/** Requests to the model, the one to conclude included. */
	readonly maxTurns: number;
	readonly maxMs: number;
	/** Input and output of the whole run. */
	readonly maxTokens: number;
	readonly maxAnswerTokens: number;
	readonly maxAtOnce: number;
}
export const CORE_LIMITS: CoreLimits = { maxTurns: 12, maxMs: 300_000, maxTokens: 200_000, maxAnswerTokens: 4_000, maxAtOnce: 2 };
const HIGHEST: CoreLimits = { maxTurns: 40, maxMs: 1_800_000, maxTokens: 2_000_000, maxAnswerTokens: 32_000, maxAtOnce: 4 };

export interface CoreProvider {
	readonly name: string;
	readonly endpoint: string;
	/** The variable with its key; null only for one in this machine. */
	readonly keyEnv: string | null;
	/** The most delicate data it may see. Undeclared, it sees nothing of a project. */
	readonly dataTier: DataTier;
	/** Opaque: tells one account from another. */
	readonly account: string;
}
export interface CoreAgentProfile {
	readonly alias: string;
	readonly provider: CoreProvider;
	readonly model: string;
	readonly effort: string | null;
	readonly limits: CoreLimits;
	readonly revision: string;
}
/** Of a whole plan, its steps together. */
export interface CorePlanLimits {
	readonly maxTokens: number;
	readonly maxMs: number;
	readonly maxAtOnce: number;
	/** Set apart for each step that checks or concludes. */
	readonly reserveTokens: number;
}
export const CORE_PLAN_LIMITS: CorePlanLimits = { maxTokens: 400_000, maxMs: 900_000, maxAtOnce: 2, reserveTokens: 40_000 };
const HIGHEST_PLAN: CorePlanLimits = { maxTokens: 4_000_000, maxMs: 3_600_000, maxAtOnce: 4, reserveTokens: 400_000 };

/** `plan`: absent, there are agents but no plans of several steps. */
export type CoreConfig = { readonly state: "off" } | { readonly state: "invalid"; readonly why: string } | { readonly state: "on"; readonly agents: ReadonlyMap<string, CoreAgentProfile>; readonly plan?: CorePlanLimits };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const shortHash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
export const coreConfigPath = (home = getIduHome()): string => join(home, "poda-core.json");

/** What Node and the system need to work, and the only variables that the process of an agent gets: none of them can be a key. */
export const SYSTEM_ENV = /^(?:path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|tmpdir|home|homedrive|homepath|userprofile|appdata|localappdata|programdata|lang|lc_all|tz|idu_home|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir)$/i;

class Wrong extends Error {}
const known = (where: string, value: Record<string, unknown>, names: readonly string[]): void => {
	const strange = Object.keys(value).find((name) => !names.includes(name));
	if (strange !== undefined) throw new Wrong(`${where} tiene un campo que no conozco`);
};

/** Only this machine may be spoken to without encryption or key. */
export const isLoopback = (url: URL): boolean => url.hostname === "127.0.0.1" || url.hostname === "[::1]";

function providerFrom(name: string, value: unknown): CoreProvider {
	const where = `el proveedor "${name}"`;
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) throw new Wrong("el nombre de un proveedor solo lleva minúsculas, números y guiones");
	if (!isRecord(value)) throw new Wrong(`${where} no es un objeto`);
	known(where, value, ["endpoint", "keyEnv", "dataTier", "account"]);
	let url: URL;
	try {
		url = new URL(String(value.endpoint));
	} catch {
		throw new Wrong(`${where} no tiene una dirección válida`);
	}
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) throw new Wrong(`${where} tiene que usar https`);
	// A key in the address would end in every record of it.
	if (url.username || url.password || url.search || url.hash) throw new Wrong(`la dirección de ${where} no puede llevar usuario, parámetros ni fragmento`);
	const keyEnv = value.keyEnv ?? null;
	if (keyEnv !== null && (typeof keyEnv !== "string" || !/^[A-Z][A-Z0-9_]{2,80}$/.test(keyEnv))) throw new Wrong(`\`keyEnv\` de ${where} tiene que ser el nombre de una variable de entorno, no la clave`);
	if (keyEnv !== null && SYSTEM_ENV.test(keyEnv)) throw new Wrong(`\`keyEnv\` de ${where} es una variable del sistema: la clave necesita una propia`);
	if (keyEnv === null && !isLoopback(url)) throw new Wrong(`${where} necesita \`keyEnv\`: el nombre de la variable con su clave`);
	if (value.dataTier !== undefined && !isDataTier(value.dataTier)) throw new Wrong(`\`dataTier\` de ${where} solo puede ser critico, normal o libre`);
	if (value.account !== undefined && typeof value.account !== "string") throw new Wrong(`\`account\` de ${where} tiene que ser un texto`);
	return { name, endpoint: url.href, keyEnv, dataTier: isDataTier(value.dataTier) ? value.dataTier : "libre", account: `api:${shortHash([name, url.origin, keyEnv, value.account ?? null])}` };
}

function limitsFrom<Limits extends CoreLimits | CorePlanLimits>(where: string, value: unknown, usual: Limits, highest: Limits): Limits {
	if (value === undefined) return usual;
	if (!isRecord(value)) throw new Wrong(`los límites de ${where} no son un objeto`);
	known(`los límites de ${where}`, value, Object.keys(usual));
	const limits: Record<string, number> = { ...usual };
	for (const [name, most] of Object.entries(highest) as [string, number][]) {
		const asked = value[name];
		if (asked === undefined) continue;
		if (!Number.isInteger(asked) || (asked as number) < 1 || (asked as number) > most) throw new Wrong(`\`${name}\` de ${where} tiene que ser un entero entre 1 y ${most}`);
		limits[name] = asked as number;
	}
	return limits as unknown as Limits;
}

export function readCoreConfig(path = coreConfigPath()): CoreConfig {
	if (!existsSync(path)) return { state: "off" };
	let raw: Record<string, unknown>;
	try {
		raw = readSettingsFile(path);
	} catch {
		// Whether it was on cannot be read: what is not clearly on is off, but it is said.
		return { state: "invalid", why: "poda-core.json no se puede leer" };
	}
	if (raw.enabled !== true) return { state: "off" };
	try {
		known("poda-core.json", raw, ["enabled", "providers", "agents", "plan"]);
		if (!isRecord(raw.providers) || !isRecord(raw.agents)) throw new Wrong("faltan `providers` o `agents`");
		const providers = new Map(Object.entries(raw.providers).map(([name, value]) => [name, providerFrom(name, value)]));
		const agents = new Map<string, CoreAgentProfile>();
		for (const [alias, value] of Object.entries(raw.agents)) {
			if (!ALIAS.test(alias)) throw new Wrong("el nombre de un agente tiene que ser `core.` y minúsculas o números, sin guiones, como `core.lectura`");
			if (alias === PLAN_ALIAS && raw.plan !== undefined) throw new Wrong(`"${PLAN_ALIAS}" es el nombre de los planes, no el de un agente`);
			if (!isRecord(value)) throw new Wrong(`el agente "${alias}" no es un objeto`);
			known(`el agente "${alias}"`, value, ["provider", "model", "effort", "limits"]);
			const provider = typeof value.provider === "string" ? providers.get(value.provider) : undefined;
			if (!provider) throw new Wrong(`el agente "${alias}" usa un proveedor que no está en \`providers\``);
			if (typeof value.model !== "string" || !/^[\w][\w.:/@+-]{0,199}$/.test(value.model)) throw new Wrong(`el modelo de "${alias}" no es válido`);
			if (value.effort !== undefined && value.effort !== null && (typeof value.effort !== "string" || !/^[a-z]{1,20}$/.test(value.effort))) throw new Wrong(`el esfuerzo de "${alias}" no es válido`);
			const profile = { alias, provider, model: value.model, effort: (value.effort as string | null | undefined) ?? null, limits: limitsFrom(`"${alias}"`, value.limits, CORE_LIMITS, HIGHEST) };
			agents.set(alias, { ...profile, revision: shortHash(profile) });
		}
		return { state: "on", agents, ...(raw.plan !== undefined ? { plan: limitsFrom("`plan`", raw.plan, CORE_PLAN_LIMITS, HIGHEST_PLAN) } : {}) };
	} catch (err) {
		if (err instanceof Wrong) return { state: "invalid", why: err.message };
		throw err;
	}
}
