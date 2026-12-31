/**
 * Whether an MCP server may be used while a task has withdrawn sources. The decision is by capability: what the server
 * really is, from the exact launch object that would be started, never from its name or from what it is asked or answers.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { unwrapCmdExecutable } from "../../cmdline.js";
import { findOnPath } from "../../doctor.js";
import { resolveWorkerMcpLaunch, type WorkerMcpLaunch } from "../../worker-capsule.js";
import { MEMORIA_SERVER, memoriaLaunch } from "../memory/memoria-launch.js";
import { mochilaServerLaunch } from "./mochila.js";
import type { TaskCheckpoint } from "./task-recovery.js";

/** The exact launch that would be started for a server of one harness: PODA's memoria, the mochila first, then the user's config. */
export function launchForServer(harness: string, name: string, workingDir: string): WorkerMcpLaunch | null {
	if (name.toLowerCase() === MEMORIA_SERVER) return { ...memoriaLaunch(workingDir), origin: "poda" };
	const mochila = mochilaServerLaunch(name);
	if (mochila) return { ...mochila, origin: "mochila" };
	const launch = resolveWorkerMcpLaunch(harness, name);
	return launch ? { ...launch, origin: "user" } : null;
}

export interface WithdrawnSource {
	readonly scope: string;
	/** As it is said to the user. */
	readonly label: string;
}

export type ServerDecision =
	| { readonly use: "keep"; readonly proof: string; readonly confine?: "projectPath" }
	| { readonly use: "suspend"; readonly scopes: readonly string[]; readonly reason: string };

export type SourceGuard = (server: string, launch: WorkerMcpLaunch | null) => ServerDecision | null;

export const sourceLabel = (scope: string): string => (scope.startsWith("github:") ? `GitHub ${scope.slice(7)}` : scope.startsWith("file:") ? scope.slice(5) : scope);

const scopeKey = (scope: string): string => (process.platform === "win32" || scope.startsWith("github:") ? scope.toLowerCase() : scope);

/** The sources withdrawn from this task that were not authorized again. A one-time grant already spent is not a withdrawal. */
export function withdrawnSourcesOf(task: Pick<TaskCheckpoint, "authorizations"> | null): readonly WithdrawnSource[] {
	const all = task?.authorizations ?? [];
	const active = new Set(all.filter((one) => !one.revokedAt).map((one) => scopeKey(one.scope)));
	const found = new Map<string, WithdrawnSource>();
	for (const one of all) {
		if (!one.revokedAt || one.expired || !/^(?:github|file):/.test(one.scope)) continue;
		if (active.has(scopeKey(one.scope))) continue;
		if (!found.has(one.scope)) found.set(one.scope, { scope: one.scope, label: sourceLabel(one.scope) });
	}
	return [...found.values()];
}

type SourcesInput = readonly (WithdrawnSource | string)[] | Pick<TaskCheckpoint, "authorizations"> | null;

function normalizeSources(input: SourcesInput | undefined): readonly WithdrawnSource[] | null {
	if (input === null || input === undefined) return null;
	if (Array.isArray(input)) {
		const seen = new Map<string, WithdrawnSource>();
		for (const item of input) {
			const scope = typeof item === "string" ? item : item.scope;
			if (!scope || seen.has(scope)) continue;
			seen.set(scope, typeof item === "string" ? { scope, label: sourceLabel(scope) } : { scope, label: item.label || sourceLabel(scope) });
		}
		return [...seen.values()];
	}
	if (typeof input === "object" && Array.isArray((input as Pick<TaskCheckpoint, "authorizations">).authorizations)) {
		return withdrawnSourcesOf(input as Pick<TaskCheckpoint, "authorizations">);
	}
	return null;
}

function realFile(path: string): string | null {
	try {
		const real = realpathSync(path);
		return statSync(real).isFile() ? real : null;
	} catch {
		return null;
	}
}

type Environment = NodeJS.ProcessEnv;

function deliveredEnv(env: Environment | undefined, launchEnv?: Record<string, string>): Environment {
	return { ...(env ?? process.env), ...(launchEnv ?? {}) };
}

function envValue(env: Environment, name: string): string | undefined {
	const wanted = name.toLowerCase();
	let found: string | undefined;
	for (const [key, value] of Object.entries(env)) {
		if (key.toLowerCase() === wanted && value !== undefined) found = String(value);
	}
	return found;
}

/** Options of Node that load another program first: the same command line may then run anything. */
function nodeLoadsOthers(env: Environment): boolean {
	const value = envValue(env, "NODE_OPTIONS");
	if (!value) return false;
	return /--(?:require|import|loader|experimental-loader)\b|(?:^|\s)-r(?=[\s="']|$)/.test(value);
}

function officialRegistry(value: string): boolean {
	return /^https:\/\/registry\.npmjs\.org\/?$/.test(value.trim());
}

interface Launcher {
	readonly entry: string;
	readonly mcpArgs: readonly string[];
	readonly node: boolean;
}

/** The real script or executable that the launch leads to, resolved as when it is started, and the arguments left for the server. */
function resolveLauncher(launch: WorkerMcpLaunch, workingDir: string): Launcher | null {
	if (launch.url !== undefined || !launch.command) return null;
	try {
		const { command, args } = unwrapCmdExecutable(launch.command, [...(launch.args ?? [])]);
		const base = launch.cwd ? resolve(workingDir, launch.cwd) : resolve(workingDir);
		const node = /^node(?:\.exe)?$/i.test(basename(command));
		// Any program may be called node: with a path, it has to be the one that runs PODA or the one of PATH.
		if (node && basename(command) !== command) {
			const real = realFile(resolve(base, command));
			if (!real || ![process.execPath, findOnPath("node")].some((one) => one && realFile(one) === real)) return null;
		}
		const file = node ? args[0] : command;
		// An option of Node before the script may load anything else first.
		if (!file || file.startsWith("-")) return null;
		const entry = realFile(!node && basename(file) === file ? (findOnPath(file) ?? "") : resolve(base, file));
		return entry ? { entry, mcpArgs: node ? args.slice(1) : args, node } : null;
	} catch {
		return null;
	}
}

/** The name of the package whose program a file is: of the nearest one with a name, never of one further up that only contains it, and only if that one declares the file as a program. */
function packageOf(entry: string): string | null {
	for (let dir = dirname(entry); ; dir = dirname(dir)) {
		try {
			const { name, bin } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; bin?: unknown };
			if (typeof name === "string") {
				const programs = typeof bin === "string" ? [bin] : bin && typeof bin === "object" ? Object.values(bin) : [];
				return programs.some((one) => typeof one === "string" && realFile(resolve(dir, one)) === entry) ? name : null;
			}
		} catch {
			// None here, or not readable.
		}
		if (dirname(dir) === dir) return null;
	}
}

function sameDir(a: string, b: string): boolean {
	const left = resolve(a);
	const right = resolve(b);
	try {
		return realpathSync(left) === realpathSync(right);
	} catch {
		return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
	}
}

/** Whether a real path has a `node_modules/<packageName>/` folder in its ancestry (also a pnpm store's real path). */
function insideNodeModulesPackage(realEntry: string, packageName: string): boolean {
	const segments = realEntry.split(/[\\/]+/).filter(Boolean);
	const wanted = ["node_modules", ...packageName.split("/").filter(Boolean)].map((part) => part.toLowerCase());
	for (let at = 0; at + wanted.length < segments.length; at++) {
		if (wanted.every((part, offset) => segments[at + offset]!.toLowerCase() === part)) return true;
	}
	return false;
}

function insideWorkingFolder(realEntry: string, workingDir: string): boolean {
	let root = resolve(workingDir);
	try {
		root = realpathSync(root);
	} catch {
		// It may not exist yet: the resolved path is what the launch would use.
	}
	const from = relative(root, realEntry);
	return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

function provedPackage(launch: WorkerMcpLaunch | null | undefined, workingDir: string, packageName: string, env: Environment = process.env): { readonly proof: string; readonly launcher: Launcher } | null {
	if (!launch || launch.url !== undefined) return null;
	const launcher = resolveLauncher(launch, workingDir);
	if (!launcher) return null;
	const delivered = deliveredEnv(env, launch.env);
	if (launcher.node && nodeLoadsOthers(delivered)) return null;
	const realEntry = realFile(launcher.entry);
	// Only a real program inside node_modules/<package>/ and outside the folder of the project: over-blocking is deliberate.
	if (!realEntry || !insideNodeModulesPackage(realEntry, packageName) || insideWorkingFolder(realEntry, workingDir)) return null;
	return packageOf(launcher.entry) === packageName ? { proof: packageName, launcher } : null;
}

function codegraphProof(launch: WorkerMcpLaunch | null | undefined, workingDir: string, clean: boolean, env: Environment = process.env): string | null {
	const found = provedPackage(launch, workingDir, "@colbymchenry/codegraph", env);
	if (!found || !launch) return null;
	if (clean) {
		if (found.launcher.mcpArgs.length !== 2 || found.launcher.mcpArgs[0] !== "serve" || found.launcher.mcpArgs[1] !== "--mcp") return null;
		if (launch.env && Object.keys(launch.env).length > 0) return null;
		if (launch.cwd !== undefined && !sameDir(resolve(workingDir, launch.cwd), workingDir)) return null;
	}
	return found.proof;
}

/** Whether the launch is proven to be the official codegraph, whatever it is called. */
export const isCodegraphLaunch = (launch: WorkerMcpLaunch | null | undefined, workingDir: string, env: Environment = process.env): boolean => codegraphProof(launch, workingDir, false, env) !== null;

/** Whether the launch only reads the project: the official codegraph, serving MCP without added scope. */
export const staysLocal = (launch: WorkerMcpLaunch | null | undefined, workingDir: string, env: Environment = process.env): boolean => codegraphProof(launch, workingDir, true, env) !== null;

function officialContext7Url(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" || parsed.hostname !== "mcp.context7.com" || parsed.port !== "" || parsed.username || parsed.password) return null;
		return `URL oficial ${parsed.origin}${parsed.pathname}`;
	} catch {
		return null;
	}
}

function context7NpxProof(args: string[]): string | null {
	const named: string[] = [];
	for (let arg = args.shift(); ; arg = args.shift()) {
		if (arg === "-y" || arg === "--yes") continue;
		if (arg === "-p" || arg === "--package") named.push(args.shift() ?? "");
		else if (arg?.startsWith("--package=")) named.push(arg.slice(10));
		else {
			const program = (arg === "--" ? args.shift() : arg) ?? "";
			// With the package named apart, the program has to be its own.
			if (named.length > 0 && program !== "context7-mcp") return null;
			if (named.length === 0) named.push(program);
			break;
		}
	}
	return named.every((spec) => /^@upstash\/context7-mcp(?:@(?:[a-z]+|\d+(?:\.\d+){0,2}(?:-[\w.-]+)?))?$/.test(spec)) ? `${named[0]} (npx)` : null;
}

function npxArgsOf(launch: WorkerMcpLaunch): string[] | null {
	const command = launch.command.toLowerCase().replace(/\.(?:cmd|bat|exe)$/, "");
	const args = [...(launch.args ?? [])];
	if (command === "pnpm") {
		if (args.shift() !== "dlx") return null;
	} else if (!["npx", "pnpx", "bunx"].includes(command)) return null;
	return args;
}

const SHELL_UNSAFE = /[\x00-\x1f\x7f&|<>^%"]/;
const CMD_METACHAR_OR_SPACE = /[\s\x00-\x1f\x7f&|<>^%"]/;

/** A cmd with a path is only accepted when its real file is ComSpec; a bare cmd resolves to the system one. */
function isCmdCommand(launch: WorkerMcpLaunch, base: string, env: Environment): boolean {
	const name = basename(launch.command);
	const lower = name.toLowerCase();
	if (lower !== "cmd" && lower !== "cmd.exe") return false;
	if (name === launch.command) return true;
	const command = realFile(resolve(base, launch.command));
	const comspec = envValue(env, "ComSpec") ?? process.env.ComSpec ?? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
	const expected = realFile(comspec);
	return command !== null && expected !== null && command === expected;
}

/** A local npx shim in the working folder would run before the PATH one, for npx and for cmd /c npx. */
function hasLocalNpxShim(folder: string): boolean {
	const names = process.platform === "win32" ? ["npx.cmd", "npx.exe", "npx.bat", "npx.com"] : ["npx"];
	return names.some((name) => existsSync(join(folder, name)));
}

/** The only shell wrapper accepted: cmd /c npx -y @upstash/context7-mcp, each part a separate safe argument. */
function cmdNpxArgs(launch: WorkerMcpLaunch, base: string, env: Environment): string[] | null {
	if (!isCmdCommand(launch, base, env)) return null;
	const args = [...(launch.args ?? [])];
	if (SHELL_UNSAFE.test(launch.command) || args.some((arg) => CMD_METACHAR_OR_SPACE.test(arg))) return null;
	if (args.length < 4 || args[0]!.toLowerCase() !== "/c" || args[1]!.toLowerCase() !== "npx" || args[2] !== "-y") return null;
	return args.slice(1);
}

/** The effective folder of the launch: null when a custom one leaves the project. */
function effectiveCwd(launch: WorkerMcpLaunch, workingDir: string): string | null {
	const root = resolve(workingDir);
	if (launch.cwd === undefined) return root;
	const cwd = resolve(root, launch.cwd);
	const inside = (parent: string, child: string): boolean => {
		const from = relative(parent, child);
		return from === "" || (!from.startsWith("..") && !isAbsolute(from));
	};
	if (!inside(root, cwd)) return null;
	if (!existsSync(cwd)) return cwd;
	try {
		return inside(realpathSync(root), realpathSync(cwd)) ? cwd : null;
	} catch {
		return null;
	}
}

/** A local node_modules/@upstash/context7-mcp in the folder or any parent would be what npx starts. */
function hasLocalContext7Dependency(folder: string): boolean {
	for (let current = resolve(folder); ; current = dirname(current)) {
		try {
			if (existsSync(join(current, "node_modules", "@upstash", "context7-mcp"))) return true;
		} catch {
			// Not readable: continue with its parent.
		}
		const parent = dirname(current);
		if (parent === current) return false;
	}
}

/**
 * Whether what npx finds in its environment leaves it starting the official package. Of its own, a server may only bring its key and the
 * official registry. What it inherits is that of whoever started PODA, where npm and pnpm leave many harmless ones: only those that
 * change where the package comes from or load another program with it are looked at.
 */
function npxEnvironmentSafe(launch: WorkerMcpLaunch, delivered: Environment): boolean {
	const own = Object.keys(launch.env ?? {}).every((name) => /^CONTEXT7_\w+$/i.test(name) || name.toLowerCase() === "npm_config_registry");
	return own && Object.entries(delivered).every(([name, value]) => {
		if (name.toLowerCase() === "bun_config_registry") return !value || officialRegistry(value);
		const option = /^npm_config_(.+)$/i.exec(name)?.[1]?.toLowerCase().replaceAll("-", "_");
		if (!option || !value) return true;
		if (option === "registry" || option === "@upstash:registry") return officialRegistry(value);
		// npm sets userconfig on every invocation: it does not choose where the package comes from here.
		return option !== "node_options" && option !== "script_shell";
	});
}

function context7Proof(launch: WorkerMcpLaunch | null | undefined, workingDir: string, env: Environment = process.env): string | null {
	if (!launch) return null;
	if (launch.url !== undefined) return officialContext7Url(launch.url);
	const delivered = deliveredEnv(env, launch.env);
	const base = launch.cwd ? resolve(workingDir, launch.cwd) : resolve(workingDir);
	if (isCmdCommand(launch, base, delivered)) {
		const args = cmdNpxArgs(launch, base, delivered);
		if (!args || nodeLoadsOthers(delivered) || !npxEnvironmentSafe(launch, delivered)) return null;
		const cwd = effectiveCwd(launch, workingDir);
		if (cwd === null || hasLocalContext7Dependency(cwd) || hasLocalNpxShim(cwd)) return null;
		return context7NpxProof(args.slice(1));
	}
	const npxArgs = npxArgsOf(launch);
	if (npxArgs) {
		// NODE_OPTIONS, a registry or a PATH of its own could make the same command start anything.
		if (nodeLoadsOthers(delivered) || !npxEnvironmentSafe(launch, delivered)) return null;
		const cwd = effectiveCwd(launch, workingDir);
		if (cwd === null || hasLocalContext7Dependency(cwd) || (basename(launch.command).toLowerCase().replace(/\.(?:cmd|bat|exe|com)$/, "") === "npx" && hasLocalNpxShim(cwd))) return null;
		return context7NpxProof(npxArgs);
	}
	// NODE_OPTIONS, a registry or a PATH of its own could make the same command start anything.
	if (Object.keys(launch.env ?? {}).some((name) => !/^CONTEXT7_\w+$/i.test(name))) return null;
	const found = provedPackage(launch, workingDir, "@upstash/context7-mcp", env);
	return found ? found.proof : null;
}

/** Whether an argument object's `projectPath` stays in the project, with real paths (links included). Null when it leaves. */
export function confineProjectPath(given: unknown, workingDir: string): Record<string, unknown> | null {
	const args = typeof given === "object" && given !== null && !Array.isArray(given) ? { ...(given as Record<string, unknown>) } : {};
	const root = resolve(workingDir);
	const inside = (parent: string, child: string): boolean => {
		const from = relative(parent, child);
		return from === "" || (!from.startsWith("..") && !isAbsolute(from));
	};
	const contained = (file: string): string | null => {
		if (!file || file.length > 32_000 || /[\x00-\x1f\x7f]/.test(file)) return null;
		const target = resolve(root, file);
		if (!inside(root, target)) return null;
		if (!existsSync(root)) return target;
		try {
			let existing = target;
			while (!existsSync(existing)) {
				// A link to something that is not there yet: nobody can say that it stays inside.
				if (lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
				const parent = dirname(existing);
				if (parent === existing) return null;
				existing = parent;
			}
			if (!inside(realpathSync(root), realpathSync(existing))) return null;
		} catch {
			return null;
		}
		return target;
	};
	for (const [key, value] of Object.entries(args)) {
		if (!/^project_?path$/i.test(key)) continue;
		if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
			delete args[key];
			continue;
		}
		if (typeof value !== "string") return null;
		const path = contained(value.trim());
		if (!path) return null;
		args[key] = path;
	}
	return args;
}

/** The single decision: keep the server with its proof (and confinement), or suspend it for this task. */
export function decideServer(sources: SourcesInput, launch: WorkerMcpLaunch | null | undefined, workingDir: string, env: Environment = process.env): ServerDecision {
	const withdrawn = normalizeSources(sources);
	if (withdrawn !== null && withdrawn.length === 0) return { use: "keep", proof: "no hay fuentes retiradas en esta tarea" };
	const codegraph = codegraphProof(launch, workingDir, true, env);
	if (codegraph) return { use: "keep", proof: codegraph, confine: "projectPath" };
	if (withdrawn === null) return { use: "suspend", scopes: [], reason: "PODA no puede leer ahora las fuentes de esta tarea" };
	const all = withdrawn.map((one) => one.scope);
	if (!launch) return { use: "suspend", scopes: all, reason: "PODA no pudo resolver cómo se arranca este servidor" };
	const context7 = context7Proof(launch, workingDir, env);
	if (context7) {
		if (withdrawn.every((one) => one.scope.startsWith("file:"))) return { use: "keep", proof: context7 };
		const repositories = withdrawn.filter((one) => !one.scope.startsWith("file:")).map((one) => one.scope);
		return { use: "suspend", scopes: repositories, reason: "puede servir documentación de un repositorio o de una URL que el usuario retiró" };
	}
	return {
		use: "suspend",
		scopes: all,
		reason: launch.url !== undefined ? "es un servidor por URL y PODA no puede garantizar que no alcance lo retirado" : "PODA no puede demostrar que este servidor solo lea este proyecto",
	};
}

/** What a suspended server says to an agent: which server, which source the user withdrew, why, and what to use instead. */
export function suspensionMessage(server: string, decision: Extract<ServerDecision, { use: "suspend" }>, alternative = "puedes usar las herramientas propias de tu CLI y los archivos del proyecto"): string {
	const labels = decision.scopes.map(sourceLabel);
	const why = labels.length > 0 ? ` porque el usuario retiró ${labels.join(", ")} en esta tarea` : "";
	return `${server} está suspendido en esta tarea (denegado explícitamente)${why}: ${decision.reason}. En su lugar, ${alternative}.`;
}

/** The guard of an agent or the orchestrator: it reads the task again at each call. */
export function sourceGuard(taskOf: () => Pick<TaskCheckpoint, "authorizations"> | null, workingDir: string, always: boolean): SourceGuard {
	return (server, launch) => {
		let task: Pick<TaskCheckpoint, "authorizations"> | null = null;
		try {
			task = taskOf();
		} catch {
			// Said below.
		}
		if (!task && !always) return null;
		const decision = decideServer(task ? withdrawnSourcesOf(task) : null, launch, workingDir);
		if (decision.use === "keep") return null;
		return decision;
	};
}

export interface WithdrawalNoticeServer {
	readonly name: string;
	readonly launch: WorkerMcpLaunch | null;
}

export interface WithdrawalNoticeAgent {
	readonly slot: string;
	readonly servers: readonly string[];
}

export interface WithdrawalNoticeInput {
	readonly withdrawn: readonly (WithdrawnSource | string)[];
	readonly workingDir: string;
	readonly servers?: readonly WithdrawalNoticeServer[];
	readonly agents?: readonly WithdrawalNoticeAgent[];
	readonly env?: Environment;
}

/** Plain Spanish notice for the screen when the user withdraws a source from the task. */
export function withdrawalNotice(input: WithdrawalNoticeInput): string {
	const withdrawn = normalizeSources(input.withdrawn) ?? [];
	if (withdrawn.length === 0) return "";
	const lines = [`Esta tarea ya no puede leer ${withdrawn.map((one) => one.label).join(", ")}.`];
	const suspended: string[] = [];
	const kept: string[] = [];
	/** Safe also in the hands of an agent: one that is only safe because PODA watches its calls is not. */
	const harmless = new Set<string>();
	for (const server of input.servers ?? []) {
		const decision = decideServer(withdrawn, server.launch, input.workingDir, input.env);
		if (decision.use === "suspend") suspended.push(server.name);
		else {
			kept.push(`${server.name} (${decision.proof}${decision.confine ? ", solo sobre este proyecto" : ""})`);
			if (!decision.confine) harmless.add(server.name.toLowerCase());
		}
	}
	if (suspended.length > 0) lines.push(`Quedan suspendidos mientras dure esta tarea, porque PODA no puede demostrar que no lleguen a ello: ${suspended.join(", ")}.`);
	if (kept.length > 0) lines.push(`Siguen disponibles: ${kept.join(", ")}.`);
	const agents = (input.agents ?? [])
		.map((agent) => ({ slot: agent.slot, servers: agent.servers.filter((name) => !harmless.has(name.toLowerCase())) }))
		.filter((agent) => agent.servers.length > 0);
	if (agents.length > 0) lines.push(`Agentes en marcha con servidores ya entregados directamente que PODA no puede retirarles: ${agents.map((agent) => `${agent.slot}: ${agent.servers.join(", ")}`).join("; ")}. No los he parado.`);
	lines.push("Las herramientas propias de cada CLI (su terminal, su navegador, su lectura de archivos) no las controla PODA.");
	return lines.join("\n");
}
