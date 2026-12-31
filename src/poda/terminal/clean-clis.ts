/**
 * PODA terminal — how other CLIs are opened clean, measured one by one.
 *
 * What each CLI sends to the model was read with a local fake provider (no key involved), and only a recipe whose request carried
 * `idu_do` alone, without the user's instructions, skills, plugins or MCP servers, is here. The CLI keeps its own system prompt, which
 * says nothing about the user.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { getIduHome } from "../../config-defaults.js";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { formatModelForOpenCode } from "../../effort.js";
import type { ReasoningEffort } from "../../types.js";
import { PODA_PARENT_ENV, parentEnvNote } from "./parent-env.js";

export interface CleanLaunch {
	/** Optional override executable (e.g. a Node bridge binary) when not running the CLI executable directly. */
	readonly command?: string;
	readonly args: string[];
	readonly env: Record<string, string>;
	/** Prompt or input text written to stdin when the CLI takes `--input -` or reads from stdin. */
	readonly stdin?: string;
	/** An empty folder: no instructions of a project are read from it. */
	readonly cwd: string;
	/** The primary name of `idu_do`, as this CLI calls it. */
	readonly toolName: string;
	/** Every tool name accepted in this clean session (defaults to `[toolName]` when omitted). */
	readonly allowedTools?: ReadonlySet<string>;
	/** Variables of the parent that would bring back what the recipe took away: they are removed before the recipe's own are set. */
	readonly dropEnv: RegExp;
	cleanup(): void;
}

export interface CleanRecipeParams {
	readonly model: string;
	readonly effort: string;
	readonly text: string;
	readonly sessionId: string | null;
	readonly serverPath: string;
	/** The environment of the idu_do server: the policy of the screen. */
	readonly policy: Record<string, string>;
	readonly nodePath: string;
	/** Optional configured executable for this CLI. */
	readonly cliCommand?: string;
	/** Where the CLI is started. Default: a folder of PODA's own, the same each time, that must stay empty. */
	readonly cwdRoot?: string;
	/** Optional override for the user's real home directory (mainly for tests). */
	readonly userHome?: string;
}

const DEFAULT_SYSTEM_PROMPT =
	"You are PODA's orchestrator running in an intentionally empty folder. Use idu_do (with look, need/agent, or no args for snapshot) to inspect and work in the real project.";

/**
 * The folder where a CLI is started: the same each time, so that it finds its sessions again (opencode ties a session to its folder),
 * and empty, so that it reads no instructions of a project. Something written in it is a reason to refuse, not to read it.
 */
export function cleanWorkingFolder(cli: string, root = join(getIduHome(), "runtime", "poda-terminal")): string {
	const dir = join(root, `cwd-${cli}`);
	mkdirSync(dir, { recursive: true });
	const found = readdirSync(dir);
	if (found.length > 0) throw new Error(`La carpeta de arranque de ${cli} (${dir}) debería estar vacía y tiene ${found.length} cosas: no la uso. Vacíala y vuelve a intentar.`);
	return dir;
}

/**
 * opencode: its configuration folder is replaced by a private one that declares only the server of idu_do and turns every tool off but
 * that one; its data folder, where the user's logins are, is left alone, so nothing is copied. A title is given so that it does not make
 * a second call to name the session. Measured with opencode 2.6.4: one request, tools `idu-pi_idu_do` alone, a system prompt of 1,675
 * characters of its own.
 */
/** The private configuration of opencode and its environment, also used to list its models as the clean session sees them. */
export function opencodeCleanConfig(params: Pick<CleanRecipeParams, "serverPath" | "policy" | "nodePath" | "cwdRoot">): { readonly env: Record<string, string>; readonly cwd: string; readonly dropEnv: RegExp; cleanup(): void } {
	const root = mkdtempSync(join(tmpdir(), "poda-opencode-"));
	const cleanup = (): void => {
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 3 });
		} catch {
			// A process still closing can hold the folder on Windows; it holds the list of the one server and the user's OpenCode variables, if any.
		}
	};
	try {
		const configHome = join(root, "config");
		mkdirSync(join(configHome, "opencode"), { recursive: true });
		const cwd = cleanWorkingFolder("opencode", params.cwdRoot);
		const env = { XDG_CONFIG_HOME: configHome, OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" };
		// The parent's own overrides of opencode would be merged over the private configuration.
		const dropEnv = /^OPENCODE_/i;
		// idu_do runs in this environment; it puts the user's back, so that its agents see every provider of the user's OpenCode.
		const environment = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "opencode") };
		const config = {
			$schema: "https://opencode.ai/config.json",
			mcp: { "idu-pi": { type: "local", command: [params.nodePath, params.serverPath], enabled: true, environment } },
			tools: { "*": false, "idu-pi_idu_do": true },
			instructions: [],
			share: "disabled",
			autoupdate: false,
		};
		writeFileSync(join(configHome, "opencode", "opencode.json"), `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
		return { env, cwd, dropEnv, cleanup };
	} catch (err) {
		cleanup();
		throw err;
	}
}

export function opencodeCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const prepared = opencodeCleanConfig(params);
	const model = params.model && params.model !== "auto" ? formatModelForOpenCode(params.model, params.effort !== "auto" ? (params.effort as ReasoningEffort) : undefined) : null;
	const resume = params.sessionId && params.sessionId.startsWith("ses") ? params.sessionId : null;
	// After `--` the message is text, even if it begins with a dash (measured with opencode 2.6.4). `--thinking` puts the model's
	// reasoning in the stream, so that the user sees why it delegates.
	return {
		args: ["run", "--standalone", "--format", "json", "--thinking", "--title", "PODA", ...(model ? ["--model", model] : []), ...(resume ? ["--session", resume] : []), "--", params.text],
		env: prepared.env,
		cwd: prepared.cwd,
		toolName: "idu-pi_idu_do",
		dropEnv: prepared.dropEnv,
		cleanup: prepared.cleanup,
	};
}

function runtimeBaseRoot(cwdRoot?: string): string {
	return cwdRoot ?? join(getIduHome(), "runtime", "poda-terminal");
}

function removeEntryIfExists(targetPath: string): void {
	try {
		const stat = lstatSync(targetPath);
		if (stat.isDirectory() && !stat.isSymbolicLink()) rmSync(targetPath, { recursive: true, force: true });
		else unlinkSync(targetPath);
	} catch {
		// Nothing to remove.
	}
}

/** Whether they are already the same thing on disk. Made again, a link is missing for a moment, and another turn of that CLI may be reading it. */
function sameEntry(source: string, target: string): boolean {
	try {
		const [one, two] = [statSync(source, { bigint: true }), statSync(target, { bigint: true })];
		return one.ino !== 0n && one.ino === two.ino && one.dev === two.dev;
	} catch {
		return false;
	}
}

/** Link a credential directory without copying or reading its contents (Windows junction / POSIX symlink). */
export function linkDirWithoutReading(sourceDir: string, targetDir: string): boolean {
	if (!existsSync(sourceDir)) return false;
	if (sameEntry(sourceDir, targetDir)) return true;
	removeEntryIfExists(targetDir);
	try {
		symlinkSync(sourceDir, targetDir, process.platform === "win32" ? "junction" : "dir");
		return true;
	} catch {
		// Another turn that opened at the same time may have made it first.
		return sameEntry(sourceDir, targetDir);
	}
}

/** Link a single credential file without reading or copying secret bytes (symlink first, hardlink fallback on Windows). */
export function linkFileWithoutReading(sourceFile: string, targetFile: string): boolean {
	if (!existsSync(sourceFile)) return false;
	if (sameEntry(sourceFile, targetFile)) return true;
	removeEntryIfExists(targetFile);
	try {
		symlinkSync(sourceFile, targetFile, "file");
		return true;
	} catch {
		try {
			linkSync(sourceFile, targetFile);
			return true;
		} catch {
			return sameEntry(sourceFile, targetFile);
		}
	}
}

const HOLDS_MAX_ENTRIES = 20_000;
/**
 * Whether a CLI kept a session there, by a file or folder named after it; null when there was too much to look at all of it. Links are not
 * entered: the user's logins are behind them.
 */
function holdsSession(dir: string, sessionId: string): boolean | null {
	const pending = [dir];
	for (let seen = 0; pending.length > 0; ) {
		let entries;
		try {
			entries = readdirSync(pending.pop()!, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.name.includes(sessionId)) return true;
			if (++seen > HOLDS_MAX_ENTRIES) return null;
			if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(join(entry.parentPath, entry.name));
		}
	}
	return false;
}

/**
 * The folder of a CLI that reads from a file in it which project its `idu_do` serves: one for each project. With a single one for all,
 * two screens that sent at the same time wrote the same file, and the turn of one could work in the folder of the other. A conversation
 * begun when there was only that one goes on there, where its CLI kept it.
 */
export function projectFolder(base: string, name: string, params: Pick<CleanRecipeParams, "policy" | "sessionId">): string {
	const shared = join(base, name);
	if (!params.policy.PODA_DO_CWD) return shared;
	const project = resolve(params.policy.PODA_DO_CWD);
	const own = join(base, `${name}-${createHash("sha256").update(process.platform === "win32" ? project.toLowerCase() : project).digest("hex").slice(0, 12)}`);
	const resumed = params.sessionId?.trim();
	if (!resumed || !existsSync(shared) || (existsSync(own) && holdsSession(own, resumed))) return own;
	// Not found by its name in any of them: before this project had its own, it can only be in the shared one. Nor is it said not to be
	// there when it was not looked at whole.
	return holdsSession(shared, resumed) !== false || !existsSync(own) ? shared : own;
}

function mkTmpCleanup(prefix: string): { root: string; cleanup(): void } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	return {
		root,
		cleanup(): void {
			try {
				rmSync(root, { recursive: true, force: true, maxRetries: 3 });
			} catch {
				// Best effort on Windows when a child is still closing handles.
			}
		},
	};
}

/**
 * codex: isolated CODEX_HOME (so ~/.codex/AGENTS.md and skills never load), auth.json linked
 * when present, all optional/shell/web/image tools turned off, leaving `idu_do` plus Codex's
 * built-in resource/message helpers (`list_mcp_resources`, `message_user`, etc.).
 */
export function codexCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("codex", params.cwdRoot);
	const codexHome = join(base, "home-codex");
	mkdirSync(codexHome, { recursive: true });
	for (const stale of ["AGENTS.md", "skills", "plugins", "rules", "config.toml"]) removeEntryIfExists(join(codexHome, stale));
	linkFileWithoutReading(join(home, ".codex", "auth.json"), join(codexHome, "auth.json"));

	const env = { CODEX_HOME: codexHome };
	const dropEnv = /^CODEX_/i;
	const serverEnv = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "codex") };
	const tomlEnv = Object.entries(serverEnv)
		.map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`)
		.join(",");
	// `required`: without it Codex waits a second for idu_do, and then opens the session without it.
	const mcpOverride = `mcp_servers.idu_pi={command=${JSON.stringify(params.nodePath)},args=[${JSON.stringify(params.serverPath)}],env={${tomlEnv}},default_tools_approval_mode="approve",required=true}`;
	const rawModel = params.model && params.model !== "auto" ? params.model : null;
	const model = rawModel ? rawModel.replace(/^(?:openai-codex|openai)\//i, "") : null;
	const effort = params.effort && params.effort !== "auto" ? params.effort : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	const common = [
		"--json",
		"--skip-git-repo-check",
		"--ignore-user-config",
		"--ignore-rules",
		// `resume` rejects the flag: there the same limit goes as a setting.
		...(resume ? ["-c", "agents.enabled=false"] : ["--no-subagents"]),
		"--disable", "view_image",
		"--disable", "apps",
		"--disable", "shell_tool",
		"--disable", "goals",
		// Its models call tools from `exec`, a script that does not tell PODA all it uses. So idu_do is offered by itself, and `exec` can run nothing: docs/poda/cli-events.md.
		"-c", 'features.code_mode.direct_only_tool_namespaces=["mcp__idu_pi"]',
		"--disable", "code_mode_host",
		// A pause that PODA would stop: `wait` of idu_do is the one that knows what it waits for.
		"--disable", "sleep_tool",
		"--web-search", "disabled",
		"-c", mcpOverride,
		...(model ? ["-m", model] : []),
		...(effort ? ["--effort", effort] : []),
	];
	// `codex exec resume` does not take `-s`: there the same limit goes as a setting, as in the read-only workers (src/cmdline.ts).
	const args = resume ? ["exec", "resume", "-c", 'sandbox_mode="read-only"', ...common, resume, "--", params.text] : ["exec", "-s", "read-only", ...common, "--", params.text];
	return {
		args,
		env,
		cwd,
		toolName: "idu_pi.idu_do",
		allowedTools: new Set([
			"idu_pi.idu_do",
			"mcp__idu_pi__idu_do",
			"idu_do",
			"message_user",
			"list_mcp_resources",
			"list_mcp_resource_templates",
			"read_mcp_resource",
		]),
		dropEnv,
		cleanup() {},
	};
}

/**
 * mcode: isolated MINIMAX_DATA_DIR with `auth` junctioned, minimal YAML turning off all 20 built-in
 * file/shell/web tools and user skills/persona/memory, exposing `idu_do` plus MiniMax's harmless
 * internal orchestration helpers (`task_*`, `tool_search`, `mcp_invoke`).
 */
export function mcodeCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("mcode", params.cwdRoot);
	const dataDir = projectFolder(base, "home-mcode", params);
	mkdirSync(dataDir, { recursive: true });
	linkDirWithoutReading(join(home, ".minimax", "auth"), join(dataDir, "auth"));
	const { root, cleanup } = mkTmpCleanup("poda-mcode-");
	try {
		const env = { MINIMAX_DATA_DIR: dataDir };
		const dropEnv = /^MINIMAX_/i;
		const mcpEnv = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "mcode") };
		writeFileSync(
			join(dataDir, "mcp.json"),
			`${JSON.stringify({ mcpServers: { "idu-pi": { type: "stdio", command: params.nodePath, args: [params.serverPath], env: mcpEnv } } }, null, 2)}\n`,
			{ encoding: "utf8", mode: 0o600 },
		);
		const minimalYaml = [
			"agents:",
			"  default:",
			"    persona:",
			"      enabled: false",
			"    tools: []",
			"    builtinTools: []",
			"    skills: []",
			"    features:",
			"      mavis: false",
			"      delegation: false",
			"      webSearch: false",
			"memory:",
			"  enabled: false",
			"  proactive: false",
			"askUser:",
			"  enabled: false",
			"skills:",
			"  external:",
			"    enabled: false",
			"skillEvolve:",
			"  enabled: false",
			"beta:",
			"  autoMemory: false",
			"  skillEvolve: false",
			"  threadGoal: false",
			"  mcodeTools: false",
			"  ptc: false",
			"  ptcScripts: false",
			"  ptcStore: false",
			"  pluginMarketplaces: false",
		].join("\n");
		const configPath = join(root, "minimal.yaml");
		writeFileSync(configPath, `${minimalYaml}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
		const model = params.model && params.model !== "auto" ? params.model : null;
		const effort = params.effort && params.effort !== "auto" ? params.effort : null;
		const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
		return {
			args: [
				"exec",
				"--cwd", cwd,
				"--config", configPath,
				"--permission", "full",
				"--output-format", "stream-json",
				"--system-prompt", DEFAULT_SYSTEM_PROMPT,
				...(model ? ["--model", model] : []),
				...(effort ? ["--effort", effort] : []),
				...(resume ? ["--session", resume] : []),
				"--input", "-",
				"--input-format", "text",
			],
			stdin: params.text,
			env,
			cwd,
			toolName: "mcp__idu-pi__idu_do",
			allowedTools: new Set([
				"mcp__idu-pi__idu_do",
				"idu-pi_idu_do",
				"idu_do",
				"mcp_invoke",
				"tool_search",
				"task_query",
				"task_output",
				"task_stop",
			]),
			dropEnv,
			cleanup,
		};
	} catch (err) {
		cleanup();
		throw err;
	}
}

/**
 * commandcode: keeps the user's ~/.commandcode auth untouched while stripping skills, plugins and
 * built-in/user MCP tools through PODA's `--mod` extension (`cmd.setActiveTools(["idu_do"])`),
 * leaving `idu_do` (and cmdc's internal `search_tools` placeholder).
 */
export function commandcodeCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const cwd = cleanWorkingFolder("commandcode", params.cwdRoot);
	const modPath = join(dirname(params.serverPath), "cmdc-idu-do.js");
	const model = params.model && params.model !== "auto" ? params.model : null;
	const effort = params.effort && params.effort !== "auto" ? params.effort : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	return {
		args: [
			"--no-skills",
			"--no-plugins",
			"--skip-onboarding",
			"--no-auto-update",
			"--mod", modPath,
			"--output-format", "json",
			"--yolo",
			...(model ? ["-m", model] : []),
			...(effort ? ["--effort", effort] : []),
			...(resume ? ["--session", resume] : []),
			"-p", params.text,
		],
		env: {
			PODA_CMDC_SERVER: params.serverPath,
			PODA_CMDC_NODE: params.nodePath,
			PODA_CMDC_POLICY: JSON.stringify(params.policy),
		},
		cwd,
		toolName: "idu_do",
		allowedTools: new Set(["idu_do", "search_tools"]),
		dropEnv: /^PODA_CMDC_/i,
		cleanup() {},
	};
}

/** agy's own tools that change something or start agents: an orchestrator does both through `idu_do`. A regular expression of whole names. */
export const AGY_OWN_TOOLS = "run_command|write_file|edit_file|run_workflow|swarm|.*subagent.*";

/**
 * antigravity: launches `agy acp --stdio` through PODA's local ACP bridge with isolated
 * `--gemini-dir` (only auth directories junctioned), isolated `--app-data-dir`,
 * `--include-default-customizations=false`, and `idu-pi` passed inline over local HTTP MCP.
 */
export function antigravityCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("antigravity", params.cwdRoot);
	const geminiDir = join(base, "home-agy-gemini");
	mkdirSync(geminiDir, { recursive: true });
	for (const stale of ["GEMINI.md", "skills", "rules", "hooks.json", "settings.json", "antigravity", "antigravity-cli"]) {
		removeEntryIfExists(join(geminiDir, stale));
	}
	for (const authFile of ["antigravity-unified-session", "oauth_creds.json", "google_accounts.json"]) {
		if (!linkFileWithoutReading(join(home, ".gemini", authFile), join(geminiDir, authFile))) removeEntryIfExists(join(geminiDir, authFile));
	}
	// agy cannot be opened without its own tools. The ones that act or start agents are denied before they run, and the refusal says
	// what to use: without it, asked for "an agent", agy starts one of its own (measured with agy 1.6.4). It costs no text in the prompt.
	const configDir = join(geminiDir, "config");
	mkdirSync(configDir, { recursive: true });
	// Written only when it changes: another turn of agy may be reading them.
	const write = (name: string, value: object): void => {
		const path = join(configDir, name);
		const text = JSON.stringify(value);
		if (!existsSync(path) || readFileSync(path, "utf8") !== text) writeFileSync(path, text);
	};
	write("poda-denied.json", { decision: "deny", reason: "In this session only the idu_do tool acts: `look` shows the project, `need` with `agent` sends the work to an agent, `action` edits or tests." });
	write("hooks.json", { poda: { PreToolUse: [{ matcher: AGY_OWN_TOOLS, hooks: [{ type: "command", command: `${process.platform === "win32" ? "type" : "cat"} poda-denied.json`, timeout: 5 }] }] } });
	const bridgePath = join(dirname(params.serverPath), "agy-acp-bridge.js");
	const model = params.model && params.model !== "auto" ? params.model : null;
	const effort = params.effort && params.effort !== "auto" ? params.effort : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	return {
		command: params.nodePath,
		args: [
			bridgePath,
			"--agy", params.cliCommand ?? "agy",
			"--app-data-dir", ".poda-agy",
			"--gemini-dir", geminiDir,
			"--cwd", cwd,
			"--server", params.serverPath,
			"--node", params.nodePath,
			...(model ? ["--model", model] : []),
			...(effort ? ["--effort", effort] : []),
			...(resume ? ["--session", resume] : []),
		],
		stdin: params.text,
		env: {
			PODA_AGY_POLICY: JSON.stringify(params.policy),
		},
		cwd,
		toolName: "idu_do",
		allowedTools: new Set([
			"idu_do",
			"call_mcp_tool",
			"read_file",
			"manage_task",
			"update_steps",
			"send_message",
			"schedule",
			"generate_image",
			"search_web",
			"ask_question",
			"list_resources",
			"read_resource",
		]),
		dropEnv: /^(AGY_CLI_|ANTIGRAVITY_|PODA_AGY_)/i,
		cleanup() {},
	};
}

/**
 * kimi: isolated KIMI_CODE_HOME with user `credentials` and `config.toml` linked, empty `--skills-dir`,
 * and PODA `--agent-file` on kimi's v2 engine pinning `tools: [mcp__idu-pi__idu_do]` and `subagents: []`.
 */
export function kimiCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("kimi", params.cwdRoot);
	const kimiHome = projectFolder(base, "home-kimi", params);
	const skillsDir = join(base, "empty-skills-kimi");
	mkdirSync(kimiHome, { recursive: true });
	mkdirSync(skillsDir, { recursive: true });
	for (const extra of readdirSync(skillsDir)) removeEntryIfExists(join(skillsDir, extra));
	removeEntryIfExists(join(kimiHome, "mcp.json"));
	removeEntryIfExists(join(kimiHome, "skills"));
	linkDirWithoutReading(join(home, ".kimi-code", "credentials"), join(kimiHome, "credentials"));
	linkFileWithoutReading(join(home, ".kimi-code", "config.toml"), join(kimiHome, "config.toml"));

	const env = {
		KIMI_CODE_HOME: kimiHome,
		KIMI_CODE_EXPERIMENTAL_FLAG: "1",
		KIMI_DISABLE_CRON: "1",
		KIMI_DISABLE_TELEMETRY: "1",
		KIMI_CODE_NO_AUTO_UPDATE: "1",
	};
	const dropEnv = /^(KIMI_CODE_HOME|KIMI_CODE_EXPERIMENTAL_FLAG|KIMI_AGENTS_MD|KIMI_SKILLS|KIMI_SKILL_DIR|KIMI_PLUGIN_|KIMI_FLOW_|KIMI_CRON_|KIMI_DISABLE_|KIMI_CODE_NO_AUTO_UPDATE)/i;
	const mcpEnv = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "kimi") };
	writeFileSync(
		join(kimiHome, "mcp.json"),
		`${JSON.stringify({ mcpServers: { "idu-pi": { command: params.nodePath, args: [params.serverPath], env: mcpEnv } } }, null, 2)}\n`,
		{ encoding: "utf8", mode: 0o600 },
	);
	const agentFile = join(kimiHome, "poda-agent.md");
	writeFileSync(
		agentFile,
		`---\nname: poda\ndescription: Clean PODA orchestrator\ntools:\n  - mcp__idu-pi__idu_do\nsubagents: []\n---\n${DEFAULT_SYSTEM_PROMPT}\n`,
		{ encoding: "utf8", mode: 0o600 },
	);
	const model = params.model && params.model !== "auto" ? params.model : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	return {
		args: [
			"--output-format", "stream-json",
			"--skills-dir", skillsDir,
			"--agent-file", agentFile,
			...(model ? ["-m", model] : []),
			...(resume ? ["-S", resume] : []),
			"-p", params.text,
		],
		env,
		cwd,
		toolName: "mcp__idu-pi__idu_do",
		allowedTools: new Set(["mcp__idu-pi__idu_do", "idu_do"]),
		dropEnv,
		cleanup() {},
	};
}

/**
 * qwen: isolated HOME/USERPROFILE + QWEN_RUNTIME_DIR with only OAuth credential files linked when present,
 * `--core-tools none`, `--exclude-tools agent skill ask_user_question exit_plan_mode`, `--extensions __none__`,
 * and `--allowed-mcp-server-names idu-pi`.
 */
export function qwenCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("qwen", params.cwdRoot);
	// Its conversations are not in its home but in the runtime folder: an old one goes on from any home. Its memories are there too, and
	// those of one project are not for another.
	const qwenHome = projectFolder(base, "home-qwen", { policy: params.policy, sessionId: null });
	const qwenDir = join(qwenHome, ".qwen");
	const runtimeDir = projectFolder(base, "runtime-qwen", params);
	mkdirSync(qwenDir, { recursive: true });
	mkdirSync(runtimeDir, { recursive: true });
	for (const stale of ["commands", "memory.md", "skills", "extensions"]) removeEntryIfExists(join(qwenDir, stale));

	const hasOauth = linkFileWithoutReading(join(home, ".qwen", "oauth_creds.json"), join(qwenDir, "oauth_creds.json"));
	linkFileWithoutReading(join(home, ".qwen", "google_accounts.json"), join(qwenDir, "google_accounts.json"));
	const env = { HOME: qwenHome, USERPROFILE: qwenHome, QWEN_RUNTIME_DIR: runtimeDir };
	const dropEnv = /^(QWEN_RUNTIME_DIR|QWEN_DEBUG_LOG_FILE)$/i;
	const mcpEnv = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "qwen") };
	const settings: Record<string, unknown> = {
		mcpServers: {
			"idu-pi": { command: params.nodePath, args: [params.serverPath], env: mcpEnv },
		},
	};
	if (hasOauth && !process.env.OPENAI_API_KEY && !process.env.DASHSCOPE_API_KEY && !process.env.GEMINI_API_KEY) {
		settings.security = { auth: { selectedType: "qwen-oauth" } };
	}
	writeFileSync(join(qwenDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

	const model = params.model && params.model !== "auto" ? params.model : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	// `-p <text>` must precede array options (`--exclude-tools`, `--extensions`, ...) so yargs never swallows the prompt.
	return {
		args: [
			"-p", params.text,
			"-o", "stream-json",
			"-y",
			"--core-tools", "none",
			"--exclude-tools", "agent", "skill", "ask_user_question", "exit_plan_mode",
			"--allowed-mcp-server-names", "idu-pi",
			"--extensions", "__none__",
			...(model ? ["-m", model] : []),
			...(resume ? ["--resume", resume] : []),
		],
		env,
		cwd,
		toolName: "mcp__idu-pi__idu_do",
		allowedTools: new Set(["mcp__idu-pi__idu_do", "idu_do"]),
		dropEnv,
		cleanup() {},
	};
}

/** The CLIs that have a recipe, and where the user's message goes. */
export const CLEAN_RECIPES: Readonly<Record<string, (params: CleanRecipeParams) => CleanLaunch>> = {
	opencode: opencodeCleanLaunch,
	codex: codexCleanLaunch,
	mcode: mcodeCleanLaunch,
	commandcode: commandcodeCleanLaunch,
	antigravity: antigravityCleanLaunch,
	kimi: kimiCleanLaunch,
	qwen: qwenCleanLaunch,
};

/** Inventory of tools reported by a `system/init` event, if present. */
export function initToolsOfLine(line: string): string[] | null {
	try {
		const record = JSON.parse(line) as { type?: unknown; subtype?: unknown; tools?: unknown };
		if (record.type === "system" && record.subtype === "init" && Array.isArray(record.tools)) {
			return record.tools.map(String);
		}
		return null;
	} catch {
		return null;
	}
}

export type ToolCategory = "shell" | "files" | "web" | "subagent" | "mcp" | "code" | "pause" | "clock" | "message" | "question" | "resource" | "unknown";
/** What the CLI said of the call. `unknown`: its protocol does not say it, or says it in a way that is not known here. */
export type ToolState = "requested" | "started" | "finished" | "rejected" | "failed" | "unknown";

export interface ToolSignal {
	/** `tool`: an event of a call. `incomplete`: a cut one. `incompatible`: it speaks of tools and is not a call. `notice`: a kind that is not known and does not act. */
	readonly kind: "tool" | "incomplete" | "incompatible" | "notice";
	/** As the CLI calls it, only to compare it with what the session may use: it is never shown or kept. Null when the event does not say it. */
	readonly name: string | null;
	/** Its name when it is one of `KNOWN_TOOLS` or `INTERNAL_TOOLS`: that one can be shown. */
	readonly known: string | null;
	readonly category: ToolCategory;
	readonly state: ToolState;
	readonly event: string;
	readonly id: string | null;
}

/**
 * The tools and kinds of item that PODA can name. A name is safe to show or keep because it is here, never because of how it looks: a
 * model or a server can call a tool anything.
 */
const KNOWN_TOOLS: ReadonlyMap<string, ToolCategory> = new Map(
	Object.entries({
		shell: "shell bash powershell exec exec_command shell_command run_command run_shell_command command_execution write_stdin",
		files: "file_change apply_patch patch read read_file write write_file create_file edit edit_file multiedit notebookedit glob grep ls list_directory view_image",
		web: "web_search websearch search_web web_fetch webfetch",
		// Codex's code mode: a script from which it calls its other tools, idu_do too. Each of those is told in an event of its own.
		code: "exec",
		subagent: "collab_tool_call spawn_agent send_input close_agent resume_agent agent task subtask invoke_subagent run_workflow swarm",
		mcp: "mcp_tool_call",
	} satisfies Partial<Record<ToolCategory, string>>).flatMap(([category, names]) => names.split(" ").map((name): [string, ToolCategory] => [name, category as ToolCategory])),
);
/**
 * The ones that a CLI brings for itself, as Codex 0.180.0 announces them, with and without their group. Only to say which one it was: that
 * a name is here allows nothing, and an item of a kind called like one of these is read as before.
 */
const INTERNAL_TOOLS: ReadonlyMap<string, ToolCategory> = new Map(
	Object.entries({
		pause: "sleep clock__sleep",
		clock: "curr_time clock__curr_time",
		code: "wait",
		message: "send_message_to_user_async",
		question: "request_user_input_async request_user_input message_user__request_user_input",
		resource: "list_mcp_resources list_mcp_resource_templates read_mcp_resource codex.list_mcp_resources codex.list_mcp_resource_templates idu_pi.read_mcp_resource",
	} satisfies Partial<Record<ToolCategory, string>>).flatMap(([category, names]) => names.split(" ").map((name): [string, ToolCategory] => [name, category as ToolCategory])),
);
/** The events that can be named in a diagnosis; any other is "other". */
const KNOWN_EVENTS: ReadonlySet<string> = new Set([
	"item.started", "item.updated", "item.completed", "assistant", "message_end", "tool_use", "tool_call", "tool_calls", "tool_queued", "tool_running", "tool_completed",
	"tool_errored", "tool_execution_start", "tool_execution_end", "tool_result",
]);
const CALL_STATES: ReadonlyMap<string, ToolState> = new Map([
	...["pending", "queued"].map((status): [string, ToolState] => [status, "requested"]),
	...["in_progress", "running", "started"].map((status): [string, ToolState] => [status, "started"]),
	...["completed", "succeeded", "success"].map((status): [string, ToolState] => [status, "finished"]),
	...["declined", "rejected", "denied"].map((status): [string, ToolState] => [status, "rejected"]),
	...["failed", "error", "errored"].map((status): [string, ToolState] => [status, "failed"]),
]);
const EVENT_STATES: ReadonlyMap<unknown, ToolState> = new Map<unknown, ToolState>([
	["item.started", "started"], ["item.completed", "finished"], ["tool_queued", "requested"], ["tool_running", "started"], ["tool_execution_start", "started"],
	["tool_completed", "finished"], ["tool_execution_end", "finished"], ["tool_result", "finished"], ["tool_errored", "failed"],
]);
/** Items of Codex and mcode that only tell something. */
const TELLING_ITEMS: ReadonlySet<string> = new Set(["agent_message", "message", "reasoning", "todo_list", "error"]);
/** An item of a kind that is not known and has one of these does something, whatever it is called. */
const ACTING_FIELDS = ["tool", "toolName", "tool_name", "toolCall", "server", "arguments", "input", "command", "cmd", "changes", "patch", "query", "url", "action", "exit_code"] as const;
const ENDS_ALONE: ReadonlySet<unknown> = new Set(["tool_execution_end", "tool_result"]);

const fields = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const textOf = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/** `type`: the kind of item, that tells the category when the name does not. */
function toolSignal(name: string | null, state: ToolState, event: unknown, id: unknown, type: string | null = null, said: string | null = name): ToolSignal {
	const own = said?.toLowerCase() ?? "";
	const kind = type?.toLowerCase() ?? "";
	// The `wait` of a subagent is not the one of the code mode.
	const internal = KNOWN_TOOLS.get(kind) === "subagent" ? undefined : INTERNAL_TOOLS.get(own);
	const category = KNOWN_TOOLS.get(own) ?? internal ?? KNOWN_TOOLS.get(kind) ?? (own.startsWith("mcp__") ? "mcp" : "unknown");
	return { kind: "tool", name, known: KNOWN_TOOLS.has(own) || internal ? own : null, category, state, event: KNOWN_EVENTS.has(String(event)) ? String(event) : "other", id: textOf(id) };
}
/** A tool that is only named, as in an inventory. */
export const namedTool = (name: string | null, state: ToolState = "unknown", event = "other"): ToolSignal => toolSignal(name, state, event, null);
const otherSignal = (kind: "incomplete" | "incompatible" | "notice"): ToolSignal => ({ kind, name: null, known: null, category: "unknown", state: "unknown", event: "other", id: null });

/** Every call of a message, not only the first: the ones after an allowed one count the same. */
function callsOfBlocks(blocks: unknown, event: string): ToolSignal[] {
	if (!Array.isArray(blocks)) return [];
	return blocks.flatMap((raw) => {
		const block = fields(raw);
		return block && typeof block.type === "string" && /tool_?(?:use|call)$/i.test(block.type) ? [toolSignal(textOf(block.name), "requested", event, block.id)] : [];
	});
}

/** An event of a call that says its kind in `type`: those of Command Code, Pi and the ones that nobody knows. */
function callOfEvent(event: Record<string, unknown>, names: readonly unknown[], alone: "tool" | "incompatible"): ToolSignal[] {
	const type = textOf(event.type);
	const delegates = type !== null && /subagent/i.test(type);
	if (type === null || !(delegates || /tool/i.test(type))) return [];
	const name = names.map(textOf).find((one) => one !== null) ?? null;
	const state = event.is_error === true || event.isError === true ? "failed" : (EVENT_STATES.get(type) ?? "unknown");
	if (delegates) return [{ ...toolSignal(null, state, type, event.toolCallId), category: "subagent" }];
	// An end that does not say of what: the call was already seen when it was asked for or when it started.
	if (name === null && ENDS_ALONE.has(type)) return [];
	if (name === null && alone === "incompatible" && !EVENT_STATES.has(type) && type !== "tool_call") return [otherSignal("incompatible")];
	return [toolSignal(name, state, type, event.toolCallId)];
}

function callOfItem(item: Record<string, unknown>, event: unknown): ToolSignal[] {
	const type = textOf(item.type);
	if (type !== null && TELLING_ITEMS.has(type)) return [];
	const status = textOf(item.status);
	const state = status ? (CALL_STATES.get(status) ?? "unknown") : (EVENT_STATES.get(event) ?? "unknown");
	if (type === "command_execution") return [toolSignal("shell", state, event, item.id)];
	if (type === "file_change" || type === "web_search") return [toolSignal(type, state, event, item.id)];
	if (type === "mcp_tool_call") return [toolSignal(textOf(item.tool) ? `${textOf(item.server) ?? "mcp"}.${String(item.tool)}` : null, state, event, item.id, type)];
	if (type === "tool_call") {
		const call = fields(item.toolCall);
		return [toolSignal(textOf(call?.name) ?? textOf(fields(call?.function)?.name) ?? textOf(item.name) ?? textOf(item.tool), state, event, item.id)];
	}
	if (!(type !== null && (KNOWN_TOOLS.has(type) || /tool/i.test(type))) && !ACTING_FIELDS.some((field) => field in item)) return [otherSignal("notice")];
	const said = textOf(item.tool) ?? textOf(item.name);
	// With its kind before it: an `idu_do` in a kind of item that is not known is not the one that the session may use.
	return [toolSignal(said ? `${type ?? ""}/${said}` : null, state, event, item.id, type, said)];
}

/**
 * What one line of a CLI's JSON stream says of its tools. Never throws. A line that speaks of a tool in a way that is not understood
 * gives a signal without a name, so that it counts as a tool that is not idu_do: what cannot be read is not taken as nothing.
 */
export function toolSignalsOfLine(line: string): ToolSignal[] {
	let event: unknown;
	try {
		event = JSON.parse(line);
	} catch {
		// A cut event, or the end of one. A notice in plain text is no event, also when it quotes the name of a tool.
		const cut = /^\s*[[{]/.test(line) ? /"tool|tool_call|command_execution|file_change|web_search/i : /"\w*tool\w*"\s*:|"type"\s*:\s*"[^"]*(?:tool|command_execution|file_change|web_search)/i;
		return cut.test(line) ? [otherSignal("incomplete")] : [];
	}
	const record = fields(event);
	if (!record) return [];

	// OpenCode: {"part":{"type":"tool","tool":"...","state":{"status":"..."}}}
	const part = fields(record.part);
	if (part) {
		const name = textOf(part.tool);
		const type = textOf(part.type);
		if (name === null && !(type !== null && (KNOWN_TOOLS.has(type) || /tool/i.test(type)))) return [];
		return [toolSignal(name, CALL_STATES.get(String(fields(part.state)?.status)) ?? "unknown", record.type, part.callID ?? part.id, type)];
	}

	// Command Code: {"type":"event","event":{"type":"message_end","content":[...]}} or tool_execution_start
	const inner = record.type === "event" ? fields(record.event) : null;
	if (inner) return inner.type === "message_end" ? callsOfBlocks(inner.content, "message_end") : callOfEvent(inner, [inner.toolName, inner.name], "tool");

	// Claude / Qwen / Antigravity bridge: {"type":"assistant","message":{"content":[...]}} (ignore user tool_result)
	if (record.type === "assistant" && fields(record.message)) return callsOfBlocks(fields(record.message)!.content, "assistant");
	if (record.type === "user" || record.type === "result" || record.type === "system") return [];

	// Codex & mcode: item.started / item.updated / item.completed
	const item = fields(record.item);
	if (item) return callOfItem(item, record.type);

	// Kimi stream-json: {"role":"assistant","tool_calls":[...]} or content blocks
	if (record.role === "assistant") {
		const calls = Array.isArray(record.tool_calls) ? record.tool_calls.map((raw) => toolSignal(textOf(fields(fields(raw)?.function)?.name) ?? textOf(fields(raw)?.name), "requested", "tool_calls", fields(raw)?.id)) : [];
		return [...calls, ...callsOfBlocks(record.content, "assistant")];
	}
	if (record.role === "tool") return textOf(record.name) ? [toolSignal(textOf(record.name), "finished", "tool_result", record.tool_call_id)] : [];
	if (record.role === "meta") return [];

	// Pi / generic top-level tool_execution_start or unknown tool event types.
	return callOfEvent(record, record.type === "tool_execution_start" ? [record.toolName] : [record.toolName, record.name, record.tool], "incompatible");
}

/** The first tool that a line speaks of; "?" when it does not say which. */
export function toolOfLine(line: string): string | null {
	const found = toolSignalsOfLine(line).find((signal) => signal.kind !== "notice");
	return found ? (found.name ?? "?") : null;
}

export type IsolationReason =
	| "tool_not_allowed"
	| "tool_unidentified"
	| "event_incomplete"
	| "event_incompatible"
	| "inventory_not_clean"
	| "request_not_clean"
	| "unexpected_result"
	| "session_mismatch";

/** Why a session was stopped. Every value is of a closed list, a number or a version: nothing that the CLI or the model wrote. */
export interface IsolationDiagnosis {
	readonly reason: IsolationReason;
	readonly event: string;
	readonly category: ToolCategory;
	readonly state: ToolState;
	/** `identified`: what kind of tool it was is known. It does not say that it ran. */
	readonly certainty: "identified" | "unidentified";
	/** Which tool, when its name is one of the closed lists; null when it is not, and then it is not told. */
	readonly tool: string | null;
	/** Where it was in the turn. Null when the reader of that CLI does not follow the calls. */
	readonly trace: CallTrace | null;
	/** Size of the event. */
	readonly bytes: number | null;
	readonly version: string | null;
}

/** One call among those of its turn, in numbers that PODA gives as it sees them: nothing of what the CLI calls them. */
export interface CallTrace {
	/** Whether it is one of the calls that the session could make, or another. `unknown`: its event has no id. */
	readonly relation: "same_call" | "other_call" | "unknown";
	/** Its number in the turn. */
	readonly call: number | null;
	/** The calls that the session could make seen before it, and how many of them had not ended. Null when one of them had no id. */
	readonly before: number | null;
	readonly open: number | null;
}

/** The calls that a session could make in one turn. The ids of the CLI stay here, in memory, and only to be compared. */
export class TurnCalls {
	private readonly numbers = new Map<string, number>();
	private readonly open = new Set<string>();
	private unnumbered = false;

	public has(id: string): boolean {
		return this.numbers.has(id);
	}

	public accept(signals: readonly ToolSignal[]): void {
		for (const { id, state } of signals) {
			if (id === null) {
				this.unnumbered = true;
				continue;
			}
			if (!this.numbers.has(id)) this.numbers.set(id, this.numbers.size + 1);
			if (state === "finished" || state === "failed" || state === "rejected") this.open.delete(id);
			else this.open.add(id);
		}
	}

	public trace(id: string | null): CallTrace {
		const own = id === null ? undefined : this.numbers.get(id);
		return {
			relation: id === null ? "unknown" : own === undefined ? "other_call" : "same_call",
			call: own ?? (id === null || this.unnumbered ? null : this.numbers.size + 1),
			before: this.unnumbered ? null : this.numbers.size,
			open: this.unnumbered ? null : this.open.size,
		};
	}
}

export function isolationOf(reason: IsolationReason, line: string | null = null, signal: ToolSignal | null = null, trace: CallTrace | null = null): IsolationDiagnosis {
	const category = signal?.category ?? "unknown";
	return { reason, event: signal?.event ?? "other", category, state: signal?.state ?? "unknown", certainty: category === "unknown" ? "unidentified" : "identified", tool: signal?.known ?? null, trace, bytes: line === null ? null : Buffer.byteLength(line), version: null };
}

/** Only the numbers of a version: what comes beside them can be anything. */
export const versionNumbers = (said: string | undefined): string | null => /(?:^|[^\d.])(\d{1,4}\.\d{1,4}\.\d{1,4})(?![\d.])/.exec(said ?? "")?.[1] ?? null;

/** The first signal of a line that this session must not give. `accepted`: the ids of the calls it could make, whose end may come without a name. */
export function forbiddenSignal(signals: readonly ToolSignal[], allowed: ReadonlySet<string>, accepted: Pick<ReadonlySet<string>, "has">): ToolSignal | null {
	return signals.find((signal) => {
		if (signal.kind === "notice") return false;
		if (signal.kind !== "tool") return true;
		if (signal.name !== null) return !allowed.has(signal.name);
		return signal.category !== "unknown" || signal.state === "requested" || signal.state === "started" || signal.id === null || !accepted.has(signal.id);
	}) ?? null;
}

export function reasonOf(signal: ToolSignal): IsolationReason {
	if (signal.kind === "incomplete") return "event_incomplete";
	if (signal.kind === "incompatible") return "event_incompatible";
	return signal.name === null && signal.category === "unknown" ? "tool_unidentified" : "tool_not_allowed";
}

const CATEGORY_WORDS: Readonly<Record<ToolCategory, string>> = {
	shell: "una herramienta de consola",
	files: "una herramienta de archivos",
	web: "una herramienta web",
	subagent: "una herramienta de subagentes",
	mcp: "una herramienta de un servidor MCP",
	code: "una herramienta que ejecuta código",
	pause: "una herramienta de pausa",
	clock: "una herramienta que da la hora",
	message: "una herramienta de mensajes al usuario",
	question: "una herramienta de preguntas al usuario",
	resource: "un lector de recursos MCP",
	unknown: "una herramienta que PODA no conoce",
};
/** What to call a tool on the screen: its name only when it is one of the known ones. */
export const toolWords = (signal: Pick<ToolSignal, "known" | "category">): string => (signal.known ? `la herramienta «${signal.known}»` : CATEGORY_WORDS[signal.category]);

/** What the user reads when a session is stopped: what was seen, and no more than that. */
export function stopWords(cli: string, signal: ToolSignal): string {
	const reason = reasonOf(signal);
	if (reason === "event_incomplete") return `${cli} envió un evento cortado que hablaba de una herramienta. Detuve la sesión por precaución: no sé cuál era ni si llegó a usarla.`;
	if (reason === "event_incompatible") return `${cli} envió un evento sobre herramientas con un formato que PODA no reconoce. Detuve la sesión por precaución: puede deberse a un cambio de versión de ${cli}, y no sé si llegó a usar algo.`;
	const words: Readonly<Record<ToolState, readonly [string, string]>> = {
		requested: ["pidió", "No sé si llegó a ejecutarse."],
		started: ["empezó a usar", "No sé qué llegó a hacer: comprueba si cambió algo."],
		finished: ["terminó de usar", "La acción ya había acabado cuando la detecté, así que no la impedí: comprueba si cambió algo."],
		rejected: ["intentó usar", `${cli} dice que la rechazó.`],
		failed: ["intentó usar", `${cli} dice que falló, pero eso no prueba que no hiciera nada.`],
		unknown: ["mencionó", "No sé si llegó a ejecutarse."],
	};
	const [did, effects] = words[signal.state];
	if (reason === "tool_unidentified") return `La sesión ${did} una herramienta que ${cli} no identifica de una forma que PODA entienda. La detuve por precaución: puede deberse a un cambio de versión de ${cli}. ${effects}`;
	const codeMode = cli === "codex" && signal.known === "exec" ? " Es su modo de código, que PODA apaga al abrir codex: o el modelo lo pidió de todas formas, o esta versión de codex no respeta ese ajuste. Si se repite, es lo segundo." : signal.known && INTERNAL_TOOLS.has(signal.known) ? ` Es una herramienta propia de ${cli}, que no pasa por PODA.` : "";
	return `La sesión ${did} ${toolWords(signal)}, que no es idu_do. La detuve.${codeMode} ${effects}`;
}

/** The same for whoever goes on with the task, in one line. */
export function isolationNote(cli: string, found: IsolationDiagnosis): string {
	const effects = { finished: "the CLI says it finished, so it may have changed something", rejected: "the CLI says it refused it", failed: "the CLI says it failed, effects unknown", requested: "effects unknown", started: "effects unknown", unknown: "effects unknown" }[found.state];
	const { trace } = found;
	const where = !trace ? [] : [
		trace.relation === "same_call" ? "same call as an accepted one" : trace.relation === "other_call" ? "not one of the accepted calls" : "without an id to compare",
		...(trace.before === null ? [] : [`${trace.before} accepted before, ${trace.open} still open`]),
	];
	const seen = [found.reason, `tool ${found.category}${found.tool ? ` ${found.tool}` : ""}`, `state ${found.state}`, `event ${found.event}`, found.certainty, ...where, ...(found.bytes === null ? [] : [`${found.bytes} B`])].join(", ");
	return `${cli} isolation${found.version ? ` (version ${found.version})` : ""}: PODA stopped the session [${seen}]; ${effects}. Not a quota or provider failure. Check the files before repeating its work.`;
}

/** The context of the last request of a run: CLIs report each step, and only the last one is the size of the conversation now. */
export function lastStepTokens(line: string): number | null {
	try {
		const record = JSON.parse(line) as {
			type?: unknown;
			part?: { type?: unknown; tokens?: { input?: unknown; cache?: { read?: unknown } } };
			message?: { usage?: { input_tokens?: unknown; cache_creation_input_tokens?: unknown; cache_read_input_tokens?: unknown } };
			usage?: { input_tokens?: unknown; cached_input_tokens?: unknown; cache_read_input_tokens?: unknown };
		};
		const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
		if (record.part?.type === "step-finish" && record.part.tokens) {
			return n(record.part.tokens.input) + n(record.part.tokens.cache?.read);
		}
		if (record.type === "assistant" && record.message?.usage) {
			const u = record.message.usage;
			const total = n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens);
			return total > 0 ? total : null;
		}
		if (record.type === "turn.completed" && record.usage) {
			const total = n(record.usage.input_tokens) + n(record.usage.cached_input_tokens) + n(record.usage.cache_read_input_tokens);
			return total > 0 ? total : null;
		}
		return null;
	} catch {
		return null;
	}
}

/** Cache-read tokens from the last step of a run, or null when the CLI line does not report cache usage. */
export function lastStepCacheTokens(line: string): number | null {
	try {
		const record = JSON.parse(line) as {
			type?: unknown;
			part?: { type?: unknown; tokens?: { input?: unknown; cache?: { read?: unknown } } };
			message?: { usage?: { input_tokens?: unknown; cache_read_input_tokens?: unknown } };
			usage?: { input_tokens?: unknown; cached_input_tokens?: unknown; cache_read_input_tokens?: unknown };
		};
		const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
		if (record.part?.type === "step-finish" && record.part.tokens) {
			return record.part.tokens.cache?.read !== undefined ? n(record.part.tokens.cache.read) : null;
		}
		if (record.type === "assistant" && record.message?.usage) {
			const u = record.message.usage;
			return u.cache_read_input_tokens !== undefined ? n(u.cache_read_input_tokens) : null;
		}
		if (record.type === "turn.completed" && record.usage) {
			const u = record.usage;
			if (u.cached_input_tokens !== undefined || u.cache_read_input_tokens !== undefined) {
				return n(u.cached_input_tokens) + n(u.cache_read_input_tokens);
			}
		}
		return null;
	} catch {
		return null;
	}
}
