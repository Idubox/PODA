/**
 * PODA Core — a CLI of the fleet seen through the common contract, to compare both ways of doing the same work.
 *
 * PODA does not use it to run a CLI: those go through `PodaAgentPort` exactly as before, with their own rules, tools and account.
 */
import type { PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../terminal/agents.js";
import { known, unknown, type CoreDestination, type CoreEngine, type CoreOutcome, type CoreResult } from "./contract.js";

/** What the list of the fleet says of an agent, and what it does not. */
export function cliDestination(agent: PodaAgentInfo): CoreDestination {
	const slash = agent.model.indexOf("/");
	return {
		alias: agent.slot,
		role: agent.role,
		engine: "cli",
		fleet: agent.fleet ? known(agent.fleet) : unknown("la lista no dice la flota"),
		cli: known(agent.harness),
		provider: slash > 0 ? known(agent.model.slice(0, slash)) : unknown("lo decide la CLI"),
		model: agent.model && agent.model !== "modelo por defecto" ? known(agent.model) : unknown("el que la CLI use por defecto"),
		effort: agent.effort ? known(agent.effort) : unknown("el que la CLI use por defecto"),
		account: agent.account ? known(agent.account) : unknown("PODA no sabe medir la cuenta de esta CLI"),
		profileRevision: unknown("las flotas no tienen revisión"),
	};
}

export function cliOutcome(reply: PodaAgentReply): CoreOutcome {
	if (reply.stop === "unconfirmed") return "uncertain";
	if (reply.stop === "stopped" || reply.outcome === "stopped") return "cancelled";
	if (reply.outcome === "finished" || (reply.outcome === undefined && reply.ok)) return "finished";
	if (reply.outcome === "incomplete") return "incomplete";
	return reply.outcome === "unknown" ? "uncertain" : "failed";
}

export function cliEngine(port: Pick<PodaAgentPort, "send">): CoreEngine {
	return {
		kind: "cli",
		start: ({ request, plan }) => {
			const startedAt = Date.now();
			let runId = "";
			const call = port.send({
				slot: request.alias,
				text: request.task,
				sessionId: request.sessionId,
				clean: true,
				workingDir: request.workingDir,
				onProgress: () => {},
				contextFiles: request.files,
				parent: request.askedBy,
				...(request.dataFloor ? { dataFloor: request.dataFloor } : {}),
			});
			void call.started?.then((id) => (runId = id ?? ""));
			const base = { requested: request.alias, resolved: plan.destination, evidence: [], notes: [] } as const;
			const done = call.done.then(
				(reply): CoreResult => ({
					...base,
					runId: reply.runId ?? runId,
					outcome: cliOutcome(reply),
					text: reply.text,
					...(reply.partial ? { partial: reply.partial } : {}),
					observed: { model: reply.reportedModel ? known(reply.reportedModel) : unknown("la CLI no dijo qué modelo respondió") },
					started: reply.outcome !== "not_started" && Boolean(reply.runId),
					account: reply.account ?? null,
					accountPartial: !reply.account || reply.account.partial === true || reply.unreported !== undefined,
					...(reply.errorClass ? { errorClass: reply.errorClass } : {}),
					...(reply.failureOrigin ? { failureOrigin: reply.failureOrigin } : {}),
					durationMs: reply.durationMs,
					...(reply.logPath ? { logPath: reply.logPath } : {}),
					notes: reply.notes,
				}),
				(err: unknown): CoreResult => ({
					...base,
					runId,
					outcome: "uncertain",
					text: err instanceof Error ? err.message : String(err),
					observed: { model: unknown("la ejecución se perdió") },
					started: runId !== "",
					account: null,
					accountPartial: true,
					durationMs: Date.now() - startedAt,
				}),
			);
			return {
				get id() {
					return runId;
				},
				cancel: () => call.cancel(),
				done,
				snapshot: () => {
					const glance = call.glance?.() ?? null;
					return { lastActivityAt: glance?.lastActivityAt ?? startedAt, activity: glance?.activity ?? [], signatures: glance?.signatures ?? [], account: glance?.account ?? null, reads: glance?.counts?.reads ?? 0 };
				},
			};
		},
	};
}
