/** PODA Core — how `idu_do` opens its door to it. Without `poda-core.json` turned on, this gives back the port of the fleet and nothing else. */
import { criticalPin } from "../../tier-routing.js";
import type { DataTier } from "../../types.js";
import type { PodaAgentPort } from "../terminal/agents.js";
import { childEngine, childPlans } from "./host.js";
import { withPodaCore } from "./port.js";
import type { CoreTaskRef } from "./worker.js";

/** A project that the user bound to a fleet of the level `critico` is of that level here too, whatever its fleet is called or the work says. */
function floorOf(workingDir: string): DataTier | undefined {
	try {
		return criticalPin(workingDir) ? "critico" : undefined;
	} catch {
		// Its fleet cannot be read: it may be of that level.
		return "critico";
	}
}

/** `task`: the one of this turn; absent when the turn has none, and then nothing was taken away from it. */
export function podaCorePort(port: PodaAgentPort, task?: CoreTaskRef): PodaAgentPort {
	return withPodaCore(port, { engine: childEngine({ task: task ?? null }), plans: childPlans({ task: task ?? null }), floorOf });
}
