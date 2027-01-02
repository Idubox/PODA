/**
 * Docker while a mission closes (R8): a call never waits for ever, and a failure never counts as an answer.
 * A container is gone only when Docker itself says that it does not exist.
 */
import type { Docker } from "../lab.js";

/** For the whole close, not for each call. Running out stops the waiting; it kills no container. */
export const PODA_DOCKER_CLOSE_TIMEOUT_MS = 60_000;

type DockerResult = Awaited<ReturnType<Docker>>;

/** Runs `action` with a Docker that answers `code: null` to every call still pending, or made, after `timeoutMs`. */
export async function withPodaDockerDeadline<T>(docker: Docker, timeoutMs: number, action: (docker: Docker) => Promise<T>): Promise<T> {
	const noAnswer: DockerResult = { code: null, out: `docker did not answer within ${timeoutMs} ms`, stdout: "", stderr: "" };
	const controller = new AbortController();
	let expired = false;
	let timer: NodeJS.Timeout | undefined;
	const deadline = new Promise<DockerResult>((resolve) => {
		timer = setTimeout(() => {
			expired = true;
			controller.abort();
			resolve(noAnswer);
		}, timeoutMs);
	});
	const bounded: Docker = async (args, opts) => {
		if (expired) return noAnswer;
		const signal = opts?.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
		try {
			return await Promise.race([docker(args, { ...opts, signal }), deadline]);
		} catch (err) {
			return { code: null, out: err instanceof Error ? err.message : String(err), stdout: "", stderr: "" };
		}
	};
	try {
		return await action(bounded);
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

/**
 * Docker client cut immediately when `signal` aborts, even if the underlying Docker call ignores AbortSignal.
 * Cleanup must run separately on the raw Docker client with its own close deadline.
 */
export function withPodaCancelableDocker(
	docker: Docker,
	signal: AbortSignal | undefined,
): { docker: Docker; dispose: () => void } {
	if (!signal) return { docker, dispose: () => {} };
	const aborted: DockerResult = { code: null, out: "docker call aborted", stdout: "", stderr: "" };
	let resolveAbort!: (result: DockerResult) => void;
	const onAbort = (): void => resolveAbort(aborted);
	const abortPromise = new Promise<DockerResult>((resolve) => {
		resolveAbort = resolve;
		if (signal.aborted) resolve(aborted);
		else signal.addEventListener("abort", onAbort, { once: true });
	});
	const cancelable: Docker = async (args, opts) => {
		if (signal.aborted) return aborted;
		const callSignal = opts?.signal ? AbortSignal.any([opts.signal, signal]) : signal;
		try {
			return await Promise.race([
				docker(args, { ...opts, signal: callSignal }).catch((err: unknown): DockerResult => ({
					code: null,
					out: err instanceof Error ? err.message : String(err),
					stdout: "",
					stderr: "",
				})),
				abortPromise,
			]);
		} catch (err) {
			return { code: null, out: err instanceof Error ? err.message : String(err), stdout: "", stderr: "" };
		}
	};
	return {
		docker: cancelable,
		dispose: () => {
			signal.removeEventListener("abort", onAbort);
		},
	};
}

/**
 * Docker bounded by one close deadline that starts when `signal` aborts. Calls already pending are cut at that
 * deadline, before and after it, so a late create or start cannot keep a closing mission waiting for ever.
 */
export function withPodaAbortDeadline(
	docker: Docker,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): { docker: Docker; dispose: () => void } {
	const callerSignal = signal;
	const noAnswer: DockerResult = { code: null, out: `docker did not answer within ${timeoutMs} ms after cancellation` };
	const controller = new AbortController();
	let expired = false;
	let timer: NodeJS.Timeout | undefined;
	let resolveDeadline!: (result: DockerResult) => void;
	const deadline = new Promise<DockerResult>((resolve) => {
		resolveDeadline = resolve;
	});
	const arm = (): void => {
		if (timer || expired) return;
		timer = setTimeout(() => {
			expired = true;
			controller.abort();
			resolveDeadline(noAnswer);
		}, timeoutMs);
	};
	if (signal?.aborted) arm();
	else signal?.addEventListener("abort", arm, { once: true });
	const bounded: Docker = async (args, opts) => {
		if (expired) return noAnswer;
		// A call made after cancellation (cleanup, confirmation) is bounded only by the close deadline; a pending one is cut now.
		const callSignal = AbortSignal.any([...(opts?.signal ? [opts.signal] : []), ...(callerSignal && !callerSignal.aborted ? [callerSignal] : []), controller.signal]);
		try {
			return await Promise.race([docker(args, { ...opts, signal: callSignal }), deadline]);
		} catch (err) {
			return { code: null, out: err instanceof Error ? err.message : String(err) };
		}
	};
	return {
		docker: bounded,
		dispose: () => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", arm);
			controller.abort();
		},
	};
}

/** Reads a `docker inspect`. A daemon that is down or silent also fails it, and confirms nothing. */
export const podaContainerConfirmedGone = (inspect: DockerResult): boolean =>
	inspect.code !== null && inspect.code !== 0 && /no such (object|container)/i.test(inspect.out);
