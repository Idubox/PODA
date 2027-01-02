/**
 * #882 prototype: a Windows Job Object wrapper for NON-INTERACTIVE executions, not connected
 * to any PODA launch yet.
 *
 * Scope (P9): strictly for non-interactive runs (`CREATE_NO_WINDOW`, piped stdio, no console/TTY
 * or interactive prompts; stdin is closed after writing `input`).
 *
 * `poda-job.exe` (tools/poda-job) requires verified parent identity (PID + creation ticks, P6)
 * and fails closed if the parent is gone or its PID was reused. It creates a job with
 * KILL_ON_JOB_CLOSE and no breakaway, exposes a current-user-only DACL named pipe that verifies
 * the connecting client's PID + creation ticks and completes connection before resuming the root
 * (P3), synchronizes irreversible `close()` with root creation/resume (P2/P7), rejects `.cmd`/`.bat`
 * scripts explicitly (P8), writes reports only to a new exclusive absolute path checked by `runId`
 * (P4), and returns raw `Buffer` streams alongside UTF-8 strings (P10).
 *
 * Nothing here changes PODA's default launches; callers must opt in explicitly.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HELPER_BUILT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "bin", "poda-job.exe");

/**
 * Resolves the `poda-job.exe` binary.
 * P5: Never reads `PODA_JOB_HELPER` from the environment; custom paths are accepted ONLY via the
 * explicit `helperPath` argument (for tests).
 */
export function podaJobHelper(helperPath?: string): string | null {
	if (helperPath !== undefined) {
		return existsSync(helperPath) ? resolve(helperPath) : null;
	}
	return existsSync(HELPER_BUILT) ? HELPER_BUILT : null;
}

export function podaJobAvailable(helperPath?: string): boolean {
	return process.platform === "win32" && podaJobHelper(helperPath) !== null;
}

export interface PodaJobProcess {
	readonly pid: number;
	readonly createdMs: number;
	readonly createdTicks?: string;
	readonly name?: string;
}

export interface PodaJobList {
	readonly ok: boolean;
	readonly active: number;
	readonly processes: readonly PodaJobProcess[];
	readonly error?: string;
}

export interface PodaJobStatus {
	readonly ok: boolean;
	readonly runId?: string;
	readonly rootPid: number;
	readonly rootCreatedMs: number;
	readonly rootCreatedTicks?: string;
	readonly inJob: boolean;
	readonly rootDone: boolean;
	readonly closing?: boolean;
	readonly finished: boolean;
	readonly active: number;
	readonly exitCode?: number;
	readonly leftOverSet?: boolean;
	readonly leftOver?: number;
	readonly confirmedEmpty?: boolean;
	readonly error?: string;
	readonly reportWriteError?: string;
}

export interface PodaJobCloseResult {
	readonly ok: boolean;
	readonly active: number;
	readonly confirmed: boolean;
	readonly rootPid?: number;
}

export interface PodaJobReport {
	readonly runId: string;
	readonly rootPid?: number;
	readonly rootCreatedMs?: number;
	readonly rootCreatedTicks?: string;
	readonly inJob: boolean;
	readonly leftOver?: number;
	readonly leftOverProcesses?: readonly PodaJobProcess[];
	readonly activeAfterClose?: number;
	readonly confirmedEmpty?: boolean;
	readonly exitCode?: number;
	readonly error?: string;
	readonly reportWriteError?: string;
	readonly finishedAtUnixMs?: number;
}

/**
 * Options for starting a **non-interactive** process inside a Windows Job Object (P9).
 * Interactive programs expecting a TTY/console prompt are not supported.
 */
export interface PodaJobOptions {
	/** Executable to run. `.cmd` and `.bat` scripts are rejected explicitly (P8). */
	readonly command: string;
	readonly args?: readonly string[];
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>;
	/** Non-interactive stdin payload; stdin is closed immediately after writing (P9). */
	readonly input?: string | Buffer;
	readonly signal?: AbortSignal;
	/**
	 * Absolute, new (non-existent) path where the helper writes its JSON report (P4).
	 * By default a unique temporary file removed after the run.
	 */
	readonly reportPath?: string;
	/** Explicit helper binary path strictly for tests (replaces PODA_JOB_HELPER env var, P5). */
	readonly helperPath?: string;
	/** Test-only override for parent identity check (P6). */
	readonly testParentIdentity?: { readonly pid: number; readonly createdTicks: string };
	/** Test-only deterministic pause file checked before CreateProcess (P2). */
	readonly testPauseBeforeCreateFile?: string;
	readonly maxOutputBytes?: number;
	readonly onStdout?: (chunk: Buffer) => void;
	readonly onStderr?: (chunk: Buffer) => void;
}

export interface PodaJobResult {
	/** The program's exit code, passed through by the helper. null when the helper was killed or did not start. */
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	/** Raw binary stdout/stderr buffers (P10), bounded by `maxOutputBytes`. */
	readonly stdoutBuffer: Buffer;
	readonly stderrBuffer: Buffer;
	readonly report: PodaJobReport | null;
	/** Non-null when reading or validating the report (runId mismatch, write failure) failed (P4). */
	readonly reportError: string | null;
	/** Whether the helper confirmed the job empty after the root ended or was closed. */
	readonly confirmedEmpty: boolean | null;
	/** Processes still inside the job when the root ended or the group was closed. */
	readonly leftOver: number | null;
	readonly aborted: boolean;
}

export interface PodaJobRun {
	readonly runId: string;
	readonly helperPid: number | undefined;
	readonly controlName: string;
	readonly reportPath: string;
	/** Resolves when the helper ends and the report has been read. Never rejects. */
	readonly exited: Promise<PodaJobResult>;
	/** Waits until the control pipe is connected and authenticated (P3). */
	connected(): Promise<void>;
	/** Waits until the root is created and checked inside the job. */
	ready(): Promise<PodaJobStatus>;
	list(): Promise<PodaJobList>;
	status(): Promise<PodaJobStatus>;
	/** Ends the job and waits for the helper to confirm that no process remains. */
	close(): Promise<PodaJobCloseResult>;
	/** Kills the helper: the job's KILL_ON_JOB_CLOSE ends everything in it. */
	kill(): void;
}

interface SelfIdentity {
	readonly pid: number;
	readonly createdTicks: string;
	readonly createdMs: number;
}

let cachedSelfIdentity: SelfIdentity | null = null;

/** Reads and caches this Node process's own (pid, creationTicks) once via `poda-job parent-identity` (P6). */
export function currentProcessIdentity(helperPath?: string): SelfIdentity {
	if (cachedSelfIdentity && cachedSelfIdentity.pid === process.pid) {
		return cachedSelfIdentity;
	}
	const helper = podaJobHelper(helperPath);
	if (!helper) throw new Error("poda-job.exe is missing: build it with Go (pnpm build) or pass options.helperPath in tests.");
	const raw = execFileSync(helper, ["parent-identity"], { encoding: "utf8", windowsHide: true, timeout: 10_000 }).trim();
	const parsed = JSON.parse(raw) as SelfIdentity;
	if (!parsed || parsed.pid !== process.pid || typeof parsed.createdTicks !== "string" || !/^\d+$/.test(parsed.createdTicks)) {
		throw new Error(`unexpected parent-identity output: ${raw}`);
	}
	cachedSelfIdentity = parsed;
	return parsed;
}

function isBatchScript(command: string): boolean {
	const ext = extname(command.trim()).toLowerCase();
	return ext === ".cmd" || ext === ".bat";
}

function readVerifiedReport(path: string, expectedRunId: string): { readonly report: PodaJobReport | null; readonly error: string | null } {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (err) {
		return { report: null, error: `could not read report at ${path}: ${err instanceof Error ? err.message : String(err)}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		return { report: null, error: `invalid JSON in report at ${path}: ${err instanceof Error ? err.message : String(err)}` };
	}
	if (!parsed || typeof parsed !== "object") {
		return { report: null, error: `report at ${path} is not an object` };
	}
	const report = parsed as PodaJobReport;
	// P4: Never mistake a stale or foreign report for this execution.
	if (report.runId !== expectedRunId) {
		return { report: null, error: `report runId mismatch at ${path}: expected ${expectedRunId}, got ${String(report.runId)}` };
	}
	if (report.reportWriteError) {
		return { report, error: `helper reported write error: ${report.reportWriteError}` };
	}
	return { report, error: null };
}

class Control {
	private socket: Socket | null = null;
	private buffer = "";
	public readonly connectedPromise: Promise<void>;
	private waiting: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null;
	private chain: Promise<unknown> = Promise.resolve();
	private closed = false;
	private closeError: Error | null = null;

	public constructor(name: string, private readonly stopped: () => boolean) {
		const path = `\\\\.\\pipe\\${name}`;
		this.connectedPromise = new Promise((resolve, reject) => {
			const deadline = Date.now() + 10_000;
			let lastError: Error | null = null;
			const attempt = (): void => {
				if (this.closed) return reject(this.closeError ?? new Error("control closed"));
				if (this.stopped()) return reject(new Error("helper ended before control connected"));
				const socket = connect(path);
				let done = false;
				const retry = (err?: Error): void => {
					if (done) return;
					done = true;
					socket.removeAllListeners();
					socket.destroy();
					if (err) lastError = err;
					if (Date.now() > deadline) reject(lastError ?? new Error("control pipe did not open"));
					else setTimeout(attempt, 5);
				};
				socket.once("error", (err) => retry(err));
				socket.once("connect", () => {
					if (done) return;
					done = true;
					this.socket = socket;
					socket.setEncoding("utf8");
					socket.on("data", (chunk: string) => this.onData(chunk));
					socket.on("error", (err) => this.fail(err));
					socket.on("close", () => this.fail(new Error("control pipe closed")));
					resolve();
				});
			};
			attempt();
		});
		// Callers that abort early before control connects ignore unhandled rejection here.
		this.connectedPromise.catch(() => undefined);
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		for (let at = this.buffer.indexOf("\n"); at >= 0; at = this.buffer.indexOf("\n")) {
			const line = this.buffer.slice(0, at);
			this.buffer = this.buffer.slice(at + 1);
			const waiting = this.waiting;
			this.waiting = null;
			waiting?.resolve(line);
		}
	}

	private fail(err: Error): void {
		this.closeError = this.closeError ?? err;
		const waiting = this.waiting;
		this.waiting = null;
		waiting?.reject(err);
	}

	public stop(): void {
		this.closed = true;
		this.closeError = this.closeError ?? new Error("control stopped");
		this.fail(this.closeError);
		try {
			this.socket?.destroy();
		} catch {
			// already closed
		}
	}

	private roundTrip<T>(command: string): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			this.connectedPromise.then(() => {
				const socket = this.socket;
				if (!socket || socket.destroyed) return reject(this.closeError ?? new Error("control pipe closed"));
				const timer = setTimeout(() => {
					if (this.waiting?.reject === reject) this.waiting = null;
					reject(new Error(`control command timed out: ${command}`));
				}, 10_000);
				this.waiting = {
					resolve: (line) => {
						clearTimeout(timer);
						try {
							resolve(JSON.parse(line) as T);
						} catch (err) {
							reject(err as Error);
						}
					},
					reject: (err) => {
						clearTimeout(timer);
						reject(err);
					},
				};
				socket.write(`${command}\n`, (err) => {
					if (err) {
						clearTimeout(timer);
						this.waiting = null;
						reject(err);
					}
				});
			}, reject);
		});
	}

	public request<T>(command: string): Promise<T> {
		const next = this.chain.then(() => this.roundTrip<T>(command));
		this.chain = next.catch(() => undefined);
		return next;
	}
}

/**
 * Starts a **non-interactive** program inside an isolated Windows Job Object (P9).
 */
export function startPodaJob(options: PodaJobOptions): PodaJobRun {
	if (process.platform !== "win32") throw new Error("PodaJob only runs on Windows.");
	// P5: Only explicit options.helperPath (for tests) overrides the built helper; never env vars.
	const helper = podaJobHelper(options.helperPath);
	if (!helper) throw new Error("poda-job.exe is missing: build it with Go (pnpm build) or pass options.helperPath in tests.");
	// P8: Reject .cmd and .bat scripts explicitly with a clear reason.
	if (isBatchScript(options.command)) {
		throw new Error(`Rejected batch script "${options.command}": .cmd and .bat files are disallowed because Windows executes them via cmd.exe with shell quoting hazards; invoke an executable directly or cmd.exe explicitly.`);
	}

	const runId = `run-${process.pid}-${randomBytes(8).toString("hex")}`;
	const controlName = `poda-job-${process.pid}-${randomBytes(8).toString("hex")}`;
	const tempReport = options.reportPath === undefined;
	const reportPath = options.reportPath ?? join(tmpdir(), `${controlName}.json`);

	// P4: reportPath MUST be absolute and MUST NOT already exist.
	if (!isAbsolute(reportPath)) {
		throw new Error(`reportPath must be an absolute path: ${reportPath}`);
	}
	if (existsSync(reportPath)) {
		throw new Error(`reportPath must be a new, non-existent file (refusing to read or overwrite stale report): ${reportPath}`);
	}

	// P6: Supply verified parent identity (PID + creation ticks); helper fails closed if invalid/dead.
	const parentIdentity = options.testParentIdentity ?? currentProcessIdentity(options.helperPath);

	const maxOutputBytes = options.maxOutputBytes ?? 8 * 1024 * 1024;
	const args = options.args ?? [];
	const helperArgs = [
		"run",
		"--control", controlName,
		"--run-id", runId,
		"--parent-pid", String(parentIdentity.pid),
		"--parent-created-ticks", parentIdentity.createdTicks,
		"--report", reportPath,
		...(options.testPauseBeforeCreateFile ? ["--test-pause-before-create", options.testPauseBeforeCreateFile] : []),
		"--",
		options.command,
		...args,
	];
	const child: ChildProcess = spawn(helper, helperArgs, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	const out: Buffer[] = [];
	const err: Buffer[] = [];
	let outBytes = 0;
	let errBytes = 0;
	let aborted = false;
	let helperEnded = false;
	child.stdout?.on("data", (chunk: Buffer) => {
		if (outBytes < maxOutputBytes) out.push(chunk.subarray(0, maxOutputBytes - outBytes));
		outBytes += chunk.length;
		try {
			options.onStdout?.(chunk);
		} catch {
			// A caller's error never stops reading the program's output.
		}
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		if (errBytes < maxOutputBytes) err.push(chunk.subarray(0, maxOutputBytes - errBytes));
		errBytes += chunk.length;
		try {
			options.onStderr?.(chunk);
		} catch {
			// A caller's error never stops reading the program's error.
		}
	});
	const control = new Control(controlName, () => helperEnded);
	child.stdin?.on("error", () => {});
	if (options.input !== undefined) child.stdin?.end(options.input);
	else child.stdin?.end();

	const stop = (): void => {
		aborted = true;
		control.stop();
		try {
			child.kill();
		} catch {
			// already gone
		}
	};
	if (options.signal) {
		if (options.signal.aborted) stop();
		else options.signal.addEventListener("abort", stop, { once: true });
	}

	const exited = new Promise<PodaJobResult>((resolveDone) => {
		let spawnError: Error | null = null;
		child.once("error", (spawnErr) => {
			spawnError = spawnErr;
		});
		child.once("close", (code) => {
			helperEnded = true;
			options.signal?.removeEventListener("abort", stop);
			control.stop();
			const verified = readVerifiedReport(reportPath, runId);
			if (tempReport) {
				rmSync(reportPath, { force: true });
				rmSync(`${reportPath}.${runId}.tmp`, { force: true });
			}
			const stdoutBuffer = Buffer.concat(out);
			const stderrBuffer = Buffer.concat(err);
			const stderr = stderrBuffer.toString("utf8");
			resolveDone({
				exitCode: aborted || spawnError ? null : code,
				stdout: stdoutBuffer.toString("utf8"),
				stderr: spawnError && stderr === "" ? spawnError.message : stderr,
				stdoutBuffer,
				stderrBuffer,
				report: verified.report,
				reportError: verified.error,
				confirmedEmpty: verified.report?.confirmedEmpty ?? null,
				leftOver: verified.report?.leftOver ?? null,
				aborted,
			});
		});
	});

	const ready = async (): Promise<PodaJobStatus> => {
		const deadline = Date.now() + 10_000;
		let last: PodaJobStatus | null = null;
		while (Date.now() < deadline) {
			try {
				last = await control.request<PodaJobStatus>("status");
				if (last.ok && last.rootPid > 0) return last;
				if (last.closing || last.finished) {
					throw new Error(`helper closed before root started${last.error ? `: ${last.error}` : ""}`);
				}
			} catch (err) {
				if (helperEnded) throw new Error(`the helper ended before the root was ready: ${(err as Error).message}`);
				if (last && (last.closing || last.finished)) throw err;
			}
			await new Promise((done) => setTimeout(done, 10));
		}
		throw new Error(`the root did not become ready${last?.error ? `: ${last.error}` : ""}`);
	};

	let lastCloseResult: PodaJobCloseResult | null = null;
	const close = async (): Promise<PodaJobCloseResult> => {
		try {
			const res = await control.request<PodaJobCloseResult>("close");
			lastCloseResult = res;
			return res;
		} catch (err) {
			// P7: If a previous close() already completed and the helper has since exited, return
			// the exact stored result (never fabricating confirmed=true when it was false).
			if (lastCloseResult !== null) return lastCloseResult;
			throw err;
		}
	};

	return {
		runId,
		helperPid: child.pid,
		controlName,
		reportPath,
		exited,
		connected: () => control.connectedPromise,
		ready,
		list: () => control.request<PodaJobList>("list"),
		status: () => control.request<PodaJobStatus>("status"),
		close,
		kill: stop,
	};
}

/** Runs a **non-interactive** program in its own job and waits for it to end, returning its streams (text + Buffers), code and verified report (P9, P10). */
export async function runInPodaJob(options: PodaJobOptions): Promise<PodaJobResult> {
	return startPodaJob(options).exited;
}
