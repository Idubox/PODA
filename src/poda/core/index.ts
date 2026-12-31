/** PODA Core — how `idu_do` opens its door to it. Without `poda-core.json` turned on, this gives back the port of the fleet and nothing else. */
import type { PodaAgentPort } from "../terminal/agents.js";
import { withdrawnSourcesOf } from "../terminal/source-isolation.js";
import type { TaskCheckpoint } from "../terminal/task-recovery.js";
import { apiEngine } from "./api-engine.js";
import { withPodaCore } from "./port.js";

/** `task`: the one of this turn, read again at each use; absent when the turn has none, and then nothing was taken away from it. */
export function podaCorePort(port: PodaAgentPort, task?: () => Pick<TaskCheckpoint, "authorizations"> | null): PodaAgentPort {
	return withPodaCore(port, {
		engine: apiEngine(),
		withdrawn: () => {
			if (!task) return [];
			try {
				const now = task();
				return now ? withdrawnSourcesOf(now).map((one) => one.scope) : null;
			} catch {
				return null;
			}
		},
	});
}
