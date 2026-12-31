/**
 * Looking at a repository must not run anything the repository brings.
 *
 * Git starts programs named in the repository's own config, and Windows looks
 * for a program in the current folder before the PATH. Both turn "check this
 * project" into "run this project".
 */
import { spawn, spawnSync } from "node:child_process";
import { killChildTreeAsync } from "./poda/terminal/process-kill.js";

const NO_CWD = "NoDefaultCurrentDirectoryInExePath";
const OWN_VALUE = "idu-pi";
// Windows only checks that it exists. A `git.exe` in a project then no longer wins over the real one.
if (process.platform === "win32" && process.env[NO_CWD] === undefined) process.env[NO_CWD] = OWN_VALUE;

/** Workers do not inherit the setting: a build script may call `gradlew` without `.\`. One the user set stays. */
export function withoutOwnPathRule(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([key, value]) => !(key.toLowerCase() === NO_CWD.toLowerCase() && value === OWN_VALUE)));
}

/**
 * Environment for a git command that reads `cwd`: no file monitor, hook, filter,
 * signature program or download. Settings go in variables because a filter's name
 * may hold "=", which `-c` cannot carry. They do not reach submodules, so status
 * and diff also need `--ignore-submodules=dirty`.
 */
const baseSettings = (): Array<[string, string]> => [["core.fsmonitor", "false"], ["core.hooksPath", "/dev/null"], ["log.showSignature", "false"]];
const withFilters = (settings: Array<[string, string]>, output: string): NodeJS.ProcessEnv => {
	const fields = output.split("\0");
	for (let i = 0; i + 1 < fields.length; i += 2) {
		// The user's own filters, such as Git LFS, are trusted.
		if (fields[i] === "local" || fields[i] === "worktree") settings.push([fields[i + 1], fields[i + 1].endsWith(".required") ? "false" : ""]);
	}
	const first = Number(process.env.GIT_CONFIG_COUNT) || 0;
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none", GIT_CONFIG_COUNT: String(first + settings.length) };
	settings.forEach(([key, value], i) => {
		env[`GIT_CONFIG_KEY_${first + i}`] = key;
		env[`GIT_CONFIG_VALUE_${first + i}`] = value;
	});
	return env;
};

export function safeGitEnv(cwd: string): NodeJS.ProcessEnv {
	const found = spawnSync("git", ["config", "--includes", "--show-scope", "--name-only", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 });
	return withFilters(baseSettings(), found.stdout ?? "");
}

const GIT_ENV_MAX_BYTES = 1024 * 1024;

/** Same as `safeGitEnv`, without blocking the event loop; waits at most `timeout` ms. */
export function safeGitEnvAsync(cwd: string, timeout = 10_000): Promise<NodeJS.ProcessEnv> {
	return new Promise((resolve) => {
		let settled = false;
		let child: ReturnType<typeof spawn> | null = null;
		let timer: NodeJS.Timeout | undefined;
		const chunks: Buffer[] = [];
		let size = 0;
		const done = (out: string): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(withFilters(baseSettings(), out));
		};
		const stop = (): void => {
			if (!child) return;
			child.stdout?.removeAllListeners("data");
			child.stderr?.removeAllListeners("data");
			child.stdout?.destroy();
			child.stderr?.destroy();
			void killChildTreeAsync(child).catch(() => undefined);
		};
		try {
			child = spawn("git", ["config", "--includes", "--show-scope", "--name-only", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], {
				cwd,
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch {
			done("");
			return;
		}
		timer = setTimeout(() => {
			stop();
			done("");
		}, Math.max(1, timeout));
		child.stdout?.on("data", (chunk: Buffer) => {
			if (settled) return;
			size += chunk.length;
			if (size > GIT_ENV_MAX_BYTES) {
				stop();
				done("");
				return;
			}
			chunks.push(chunk);
		});
		child.stderr?.on("data", () => undefined);
		child.on("error", () => done(""));
		child.on("close", (code) => done(code === 0 ? Buffer.concat(chunks).toString("utf8") : ""));
	});
}
