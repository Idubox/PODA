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

interface Launcher {
	readonly entry: string;
	readonly mcpArgs: readonly string[];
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
		return entry ? { entry, mcpArgs: node ? args.slice(1) : args } : null;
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

function provedPackage(launch: WorkerMcpLaunch | null | undefined, workingDir: string, packageName: string): { readonly proof: string; readonly launcher: Launcher } | null {
	if (!launch || launch.url !== undefined) return null;
	const launcher = resolveLauncher(launch, workingDir);
	return launcher && packageOf(launcher.entry) === packageName ? { proof: packageName, launcher } : null;
}

function codegraphProof(launch: WorkerMcpLaunch | null | undefined, workingDir: string, clean: boolean): string | null {
	const found = provedPackage(launch, workingDir, "@colbymchenry/codegraph");
	if (!found || !launch) return null;
	if (clean) {
		if (found.launcher.mcpArgs.length !== 2 || found.launcher.mcpArgs[0] !== "serve" || found.launcher.mcpArgs[1] !== "--mcp") return null;
		if (launch.env && Object.keys(launch.env).length > 0) return null;
		if (launch.cwd !== undefined && !sameDir(resolve(workingDir, launch.cwd), workingDir)) return null;
	}
	return found.proof;
}

/** Whether the launch is proven to be the official codegraph, whatever it is called. */
export const isCodegraphLaunch = (launch: WorkerMcpLaunch | null | undefined, workingDir: string): boolean => codegraphProof(launch, workingDir, false) !== null;

/** Whether the launch only reads the project: the official codegraph, serving MCP without added scope. */
export const staysLocal = (launch: WorkerMcpLaunch | null | undefined, workingDir: string): boolean => codegraphProof(launch, workingDir, true) !== null;

function officialContext7Url(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" || parsed.hostname !== "mcp.context7.com" || parsed.port !== "" || parsed.username || parsed.password) return null;
		return `URL oficial ${parsed.origin}${parsed.pathname}`;
	} catch {
		return null;
	}
}

function context7Proof(launch: WorkerMcpLaunch | null | undefined, workingDir: string): string | null {
	if (!launch) return null;
	if (launch.url !== undefined) return officialContext7Url(launch.url);
	// NODE_OPTIONS, a registry or a PATH of its own could make the same command start anything.
	if (Object.keys(launch.env ?? {}).some((name) => !/^CONTEXT7_\w+$/i.test(name))) return null;
	const found = provedPackage(launch, workingDir, "@upstash/context7-mcp");
	if (found) return found.proof;
	// Without a path: a program of any folder may be called npx.
	const command = launch.command.toLowerCase().replace(/\.(?:cmd|bat|exe)$/, "");
	const args = [...(launch.args ?? [])];
	if (command === "pnpm") {
		if (args.shift() !== "dlx") return null;
	} else if (!["npx", "pnpx", "bunx"].includes(command)) return null;
	// Nothing else before the package: -c or --registry would start another one. What comes after it goes to context7.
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
export function decideServer(sources: SourcesInput, launch: WorkerMcpLaunch | null | undefined, workingDir: string): ServerDecision {
	const withdrawn = normalizeSources(sources);
	if (withdrawn !== null && withdrawn.length === 0) return { use: "keep", proof: "no hay fuentes retiradas en esta tarea" };
	const codegraph = codegraphProof(launch, workingDir, true);
	if (codegraph) return { use: "keep", proof: codegraph, confine: "projectPath" };
	if (withdrawn === null) return { use: "suspend", scopes: [], reason: "PODA no puede leer ahora las fuentes de esta tarea" };
	const all = withdrawn.map((one) => one.scope);
	if (!launch) return { use: "suspend", scopes: all, reason: "PODA no pudo resolver cómo se arranca este servidor" };
	const context7 = context7Proof(launch, workingDir);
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
		const decision = decideServer(withdrawn, server.launch, input.workingDir);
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
