/**
 * PODA Core — where a request would run, shown before anything is spent, and checked again as it starts.
 *
 * A plan is for one request, once. Whatever changed since it was shown (the file, the model, the account, the key, the data it may see)
 * makes it stale: it is refused, never run somewhere else.
 */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { detectDataFloor, isBelowTier } from "../../data-tiers.js";
import { readCoreConfig, type CoreAgentProfile, type CoreConfig } from "./config.js";
import { known, unknown, type CoreDestination, type CorePlan, type CoreRequest, type CoreResolution, type CoreRefusal } from "./contract.js";

/** What was shown this long ago is shown again before it runs. */
const PLAN_MS = 10 * 60_000;
const MAX_PLANS = 50;
const MIN_KEY_CHARS = 8;

export interface CorePlannerDeps {
	readonly config?: () => CoreConfig;
	readonly env?: NodeJS.ProcessEnv;
	readonly now?: () => number;
}

export function destinationOf(profile: CoreAgentProfile): CoreDestination {
	return {
		alias: profile.alias,
		role: "core",
		engine: "api",
		fleet: unknown("un agente de PODA Core no es de ninguna flota"),
		cli: unknown("no usa ninguna CLI"),
		provider: known(profile.provider.name),
		model: known(profile.model),
		effort: profile.effort ? known(profile.effort) : unknown("no está configurado: decide el proveedor"),
		account: known(profile.provider.account),
		profileRevision: known(profile.revision),
	};
}

/** As it is shown: `provider/model`. */
export const modelLabel = (profile: CoreAgentProfile): string => `${profile.provider.name}/${profile.model}`;

export class CorePlanner {
	readonly #config: () => CoreConfig;
	readonly #env: NodeJS.ProcessEnv;
	readonly #now: () => number;
	readonly #plans = new Map<string, { readonly plan: CorePlan; readonly request: string; readonly print: string; readonly at: number }>();
	/** Of this process only: it lets a changed key be noticed without keeping anything that could be tried against it. */
	readonly #salt = randomBytes(32);

	constructor(deps: CorePlannerDeps = {}) {
		this.#config = deps.config ?? readCoreConfig;
		this.#env = deps.env ?? process.env;
		this.#now = deps.now ?? Date.now;
	}

	/** The key, for whoever makes the request and for nobody else. One too short to be taken out of a text without breaking it is not used. */
	keyOf(profile: CoreAgentProfile): string | null {
		if (profile.provider.keyEnv === null) return "";
		const key = this.#env[profile.provider.keyEnv]?.trim() ?? "";
		return key.length < MIN_KEY_CHARS ? null : key;
	}

	/** All that decides where it goes and who pays, in a text that tells none of it. */
	identityOf(profile: CoreAgentProfile): string {
		const key = this.keyOf(profile);
		return JSON.stringify([profile.revision, profile.provider.account, key === null ? null : createHmac("sha256", this.#salt).update(key).digest("hex")]);
	}

	/** The session is not here: the engine itself checks that it is of this very work. */
	#requestPrint(request: CoreRequest): string {
		return createHash("sha256").update(JSON.stringify([request.alias.toLowerCase(), request.task, request.workingDir, [...request.files].sort(), request.dataFloor ?? null])).digest("hex");
	}

	#look(request: CoreRequest): { readonly profile: CoreAgentProfile; readonly plan: Omit<CorePlan, "id">; readonly print: string } | { readonly refusal: CoreRefusal; readonly message: string } {
		const config = this.#config();
		if (config.state === "off") return { refusal: "unknown_agent", message: "PODA Core está apagado." };
		if (config.state === "invalid") return { refusal: "invalid_config", message: `PODA Core no puede trabajar: ${config.why}.` };
		const profile = config.agents.get(request.alias.toLowerCase());
		if (!profile) return { refusal: "unknown_agent", message: `No hay ningún agente de PODA Core que se llame ${request.alias}.` };
		const floor = detectDataFloor({ task: request.task, contextFiles: [...request.files], ...(request.dataFloor ? { dataFloor: request.dataFloor } : {}) });
		if (isBelowTier(profile.provider.dataTier, floor.tier)) {
			return { refusal: "tier_not_allowed", message: `No inicié ${profile.alias}: el encargo necesita el nivel de datos "${floor.tier}" (${floor.reason}) y el proveedor "${profile.provider.name}" está declarado como "${profile.provider.dataTier}". No lo mandé a otro.` };
		}
		const key = this.keyOf(profile);
		if (key === null) {
			return { refusal: "no_api_authorization", message: `No inicié ${profile.alias}: falta la variable de entorno ${profile.provider.keyEnv} con la clave de API de "${profile.provider.name}", o es demasiado corta para ser una. La cuenta de una CLI no sirve para esto, y no lo mandé a otro agente.` };
		}
		const print = JSON.stringify([this.identityOf(profile), floor.tier]);
		return { profile, plan: { destination: destinationOf(profile), tier: floor.tier, tierReason: floor.reason }, print };
	}

	resolve(request: CoreRequest): (Extract<CoreResolution, { ok: true }> & { readonly profile: CoreAgentProfile }) | Extract<CoreResolution, { ok: false }> {
		const seen = this.#look(request);
		if ("refusal" in seen) return { ok: false, ...seen };
		const plan: CorePlan = { id: randomUUID(), ...seen.plan };
		// A list, a check and a start ask for the same: only the last one shown counts.
		const key = this.#requestPrint(request);
		this.#plans.delete(key);
		this.#plans.set(key, { plan, request: key, print: seen.print, at: this.#now() });
		if (this.#plans.size > MAX_PLANS) this.#plans.delete(this.#plans.keys().next().value!);
		return { ok: true, plan, profile: seen.profile };
	}

	/** A plan that in the end was not accepted does not wait for anybody. */
	forget(request: CoreRequest): void {
		this.#plans.delete(this.#requestPrint(request));
	}

	/** Takes the plan shown for this very request, which is then used up, with the profile as it is now. */
	take(request: CoreRequest): { readonly plan: CorePlan; readonly profile: CoreAgentProfile; readonly key: string } | { readonly refusal: CoreRefusal; readonly message: string } {
		const key = this.#requestPrint(request);
		const shown = this.#plans.get(key);
		this.#plans.delete(key);
		if (!shown) return { refusal: "no_plan", message: `No inicié ${request.alias}: nadie ha visto todavía dónde correría este encargo.` };
		const now = this.#look(request);
		if ("refusal" in now) return now;
		if (now.print !== shown.print || this.#now() - shown.at > PLAN_MS) {
			return { refusal: "stale_plan", message: `No inicié ${request.alias}: su configuración cambió después de enseñar dónde correría. Envía el encargo otra vez y verás el destino de ahora.` };
		}
		return { plan: shown.plan, profile: now.profile, key: this.keyOf(now.profile) ?? "" };
	}
}
