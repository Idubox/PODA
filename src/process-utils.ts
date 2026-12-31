import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorCode } from "./errors.js";
import { linuxProcessStart } from "./process-start.js";
import { KILL_ESCALATION_MS } from "./timeouts.js";

export function isProcessAlive(pid: number): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		if (errorCode(err) === "EPERM") return true;
		if (errorCode(err) === "ESRCH") return false;
		return false;
	}
}

/**
 * Best-effort child RSS sampler for the runner watchdog. Returns the resident
 * set size in bytes, or null when the platform/OS probe fails. Never throws.
 */
export function sampleProcessRssBytes(pid: number): number | null {
	if (!pid || pid <= 0) return null;
	try {
		if (process.platform === "linux") {
			const status = readFileSync(`/proc/${pid}/status`, "utf8");
			const match = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
			if (!match) return null;
			const kb = Number.parseInt(match[1], 10);
			return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
		}
		if (process.platform === "darwin") {
			const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 1500,
			}).trim();
			const kb = Number.parseInt(out, 10);
			return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
		}
		if (process.platform === "win32") {
			const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 1500,
				windowsHide: true,
			});
			const match = out.match(/"([0-9.,]+)\s*K"/i);
			if (!match) return null;
			const kb = Number.parseInt(match[1].replace(/[^0-9]/g, ""), 10);
			return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
		}
	} catch {
		// Sampling is best-effort and must never disrupt a run.
	}
	return null;
}

export function getRunnerScriptPath(): string {
	const jsPath = fileURLToPath(new URL("./runner.js", import.meta.url));
	if (existsSync(jsPath)) return jsPath;
	const distJsPath = resolve(process.cwd(), "dist/src/runner.js");
	if (existsSync(distJsPath)) return distJsPath;
	return jsPath;
}

export function killProcessTree(child: ChildProcess | number, reason = "termination"): void {
	const pid = typeof child === "number" ? child : child.pid;
	if (!pid) return;

	if (process.platform === "win32") {
		// Only the root is ended here: descendants need their birth times checked, which the checked path in process-kill.ts does.
		if (typeof child !== "number") {
			try {
				child.kill("SIGKILL");
			} catch {
				// best effort
			}
			return;
		}
		try {
			execFileSync("taskkill", ["/PID", String(pid), "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
		} catch {
			// best effort
		}
		return;
	}

	// POSIX: process group kill with escalation
	const began = posixStart(pid);
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// best effort
		}
	}

	const escalationTimer = setTimeout(() => escalateKill(pid, began), KILL_ESCALATION_MS);
	escalationTimer.unref();
}

/** When a process of POSIX began, as text to compare. Null when it is not there or the system did not say. */
function posixStart(pid: number): string | null {
	if (process.platform === "linux") return linuxProcessStart(pid);
	try {
		return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500, env: { ...process.env, LC_ALL: "C" } }).trim() || null;
	} catch {
		return null;
	}
}

/**
 * The forced end, some seconds after the polite one. By then the process may have ended and its number be of another run. The system never
 * gives out a number while a group that carries it has someone left: so with the first process gone only the group is reached, and with a
 * different process under that number, or one that could not be asked about, nothing is. `startOf` and `kill` only for the tests.
 */
export function escalateKill(
	pid: number,
	began: string | null,
	startOf: (pid: number) => string | null = posixStart,
	kill: (pid: number, signal: "SIGKILL" | 0) => unknown = (target, signal) => process.kill(target, signal),
): void {
	const now = startOf(pid);
	if (began === null || (now !== null && now !== began)) return;
	if (now === null) {
		// Not read is not the same as gone: only the system saying that there is no such process proves it.
		try {
			kill(pid, 0);
			return;
		} catch (err) {
			if (errorCode(err) !== "ESRCH") return;
		}
	}
	for (const target of now === null ? [-pid] : [-pid, pid]) {
		try {
			kill(target, "SIGKILL");
			return;
		} catch {
			// best effort
		}
	}
}
