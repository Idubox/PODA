/**
 * One place that creates a Docker container, returns its full identifier, and removes it only by that identifier.
 * When the creation answer is doubtful (failed call, empty or malformed output), nothing is touched until Docker's
 * own inspect proves both the installation and run labels on that exact name.
 */
import { HOME_LABEL, LAB_LABEL, labHomeId, type Docker, type DockerResult } from "../lab.js";
import { podaContainerConfirmedGone } from "./p07-5-docker-close.js";

export interface PodaOwnedContainer {
	/** Full identifier returned by Docker create (or by the ownership inspect after a doubtful creation). */
	readonly id: string;
	readonly name: string;
	readonly runId: string;
}

export interface PodaContainerCreation {
	readonly created: boolean;
	/** Present only when its ownership is proven: by a successful create answer, or by inspect labels after a doubtful one. */
	readonly container: PodaOwnedContainer | null;
	readonly reason: string | null;
}

const FULL_DOCKER_CONTAINER_ID_RE = /^[0-9a-f]{64}$/i;

/** Docker container identifiers returned by `create` and `inspect` are 64 hexadecimal characters. */
export function isFullDockerContainerId(value: string): boolean {
	return FULL_DOCKER_CONTAINER_ID_RE.test(value);
}

function inspectContainer(
	inspect: DockerResult,
	name: string,
	runId: string,
): PodaOwnedContainer | null {
	if (inspect.code !== 0) return null;
	const raw = (inspect.stdout ?? inspect.out).trim();
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	const item = (Array.isArray(parsed) ? parsed[0] : parsed) as
		| { Id?: unknown; Name?: unknown; Config?: { Labels?: Record<string, unknown> | null } }
		| null
		| undefined;
	if (!item || typeof item !== "object") return null;
	const labels = item.Config?.Labels;
	if (!labels || labels[LAB_LABEL] !== runId || labels[HOME_LABEL] !== labHomeId()) return null;
	const id = typeof item.Id === "string" ? item.Id.trim() : "";
	if (!isFullDockerContainerId(id)) return null;
	return { id, name, runId };
}

/** Inspects a name and accepts it only when its labels prove this installation and run own it. */
export async function inspectPodaOwnedContainer(
	docker: Docker,
	name: string,
	runId: string,
): Promise<PodaOwnedContainer | null> {
	try {
		return inspectContainer(await docker(["inspect", name]), name, runId);
	} catch {
		return null;
	}
}

/**
 * Creates a container from already-built args. A successful answer's stdout is trusted only when it is a 64-hex
 * container identifier; anything else is a doubtful creation and must be proven by inspect labels before any later call touches it.
 */
export async function createPodaOwnedContainer(
	docker: Docker,
	params: { readonly name: string; readonly runId: string; readonly createArgs: readonly string[] },
): Promise<PodaContainerCreation> {
	let created: DockerResult | null = null;
	let thrown: unknown = null;
	try {
		created = await docker([...params.createArgs]);
	} catch (err) {
		thrown = err;
	}
	const output = (created?.stdout ?? created?.out ?? "").trim();
	if (created && created.code === 0 && isFullDockerContainerId(output)) {
		return {
			created: true,
			container: { id: output, name: params.name, runId: params.runId },
			reason: null,
		};
	}
	const reason =
		thrown !== null
			? thrown instanceof Error
				? thrown.message
				: String(thrown)
			: `container create failed${created?.code !== undefined && created?.code !== null ? ` with code ${created.code}` : ""}: ${(created?.out ?? "").trim().slice(-300)}`;
	// Doubtful creation: labels on a live inspect are the only proof that this name is ours to delete.
	const owned = await inspectPodaOwnedContainer(docker, params.name, params.runId);
	return { created: false, container: owned, reason };
}

/** Removes a container only by the full 64-hex identifier returned by its creation or proven inspect. */
export async function removePodaOwnedContainer(
	docker: Docker,
	container: PodaOwnedContainer,
): Promise<DockerResult> {
	if (!isFullDockerContainerId(container.id)) {
		return { code: null, out: "container has no full 64-hex identifier; it is not touched" };
	}
	try {
		return await docker(["rm", "-f", container.id]);
	} catch (err) {
		return { code: null, out: err instanceof Error ? err.message : String(err) };
	}
}

export async function podaOwnedContainerConfirmedGone(
	docker: Docker,
	container: PodaOwnedContainer,
): Promise<boolean> {
	try {
		return podaContainerConfirmedGone(await docker(["inspect", container.id]));
	} catch {
		return false;
	}
}

/**
 * Removes a container created by a call that did not return an identifier (for example `docker run`):
 * first prove the name's installation and run labels, then delete only by the inspected full identifier.
 */
export async function removePodaNamedContainerWithProof(
	docker: Docker,
	name: string,
	runId: string,
): Promise<DockerResult> {
	const owned = await inspectPodaOwnedContainer(docker, name, runId);
	if (!owned) return { code: null, out: "container ownership could not be proven; it is not touched" };
	return removePodaOwnedContainer(docker, owned);
}
