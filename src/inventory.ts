/**
 * `idu-pi updates`: the inventory of everything anchored to the CLIs and MCP
 * servers on this machine, and which of it has a newer version.
 *
 * Nothing here is hand-listed per tool. Items come from four sources:
 * - the idu-pi family, through doctor (idu-pi, gentle-ai, engram);
 * - every global npm package (the harness CLIs, their extensions, gentle-pi,
 *   codegraph...), with `npm outdated -g` for the latest version;
 * - the MCP servers each harness declares in its own config, classified by how
 *   they start (an npx/dlx pin, a uvx package, a command owned by another item,
 *   a local script, a remote url) or flagged broken when the command is gone;
 * - winget upgrades, filtered to the apps idu-pi depends on (git, node, blender,
 *   ffmpeg, Antigravity...) plus a configurable watch list.
 * Items without a newer version stay hidden unless `--all` is passed.
 */
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { collectDoctorReport, compareVersions, defaultDoctorDeps, findOnPath, githubRepoOf, isNewerThan, runCommand, type RunResult, type ToolStatus } from "./doctor.js";
import { getIduConfigPath } from "./config-defaults.js";
import { captureCliFingerprint } from "./cli-fingerprint.js";
import { unwrapCmdExecutable } from "./cmdline.js";
import { installedCapabilityFrom, loadCapabilityReports, wrapHumanText, type CapabilityReport, type InstalledCapability } from "./cli-capabilities.js";
import { contractForPackage } from "./harness-contract.js";
import type { CliBinaryFingerprint } from "./types.js";

export type InventoryKind = "family" | "cli" | "mcp" | "app";
export type InventorySource = "repo" | "go-module" | "npm" | "npm-pin" | "pypi" | "winget" | "script" | "remote" | "binary" | "missing";

export interface InventoryItem {
	/** Stable id: `family:<name>`, `npm:<pkg>`, `npm-pin:<pkg>`, `pypi:<pkg>`, `winget:<id>`, `mcp:<server>`. */
	id: string;
	name: string;
	kind: InventoryKind;
	source: InventorySource;
	installed: string | null;
	latest: string | null;
	updateAvailable: boolean | null;
	/** Who depends on it, e.g. "mcp codegraph (claude, pi)". */
	usedBy: string[];
	/** argv that applies the update, or null when it must be done by hand. */
	update: string[] | null;
	status: "ok" | "broken";
	/** Where its release notes live (a GitHub releases page when known), for "ver novedades". */
	notesUrl: string | null;
	notes: string[];
	/** Functional state of the installed CLI, read from its saved capability report only. */
	capability?: InstalledCapability;
	/** True when updating it needs an elevated session (for example winget at machine scope). */
	requiresAdmin?: boolean;
}

export interface InventoryDeps {
	home: string;
	platform: NodeJS.Platform;
	readText(path: string): string | null;
	exists(path: string): boolean;
	which(command: string): string | null;
	run(command: string, args: string[]): RunResult;
	/** GET a JSON document; null on any failure. */
	fetchJson(url: string): Promise<unknown>;
	doctor(offline: boolean): Promise<ToolStatus[]>;
	/** Extra winget ids to watch, from `updates.wingetWatch` in ~/.idu/config.json. */
	wingetWatch: string[];
	/** Saved capability reports of the installed CLIs (read from disk, never newly checked). */
	capabilityReports?: Record<string, CapabilityReport>;
	/** Current binary fingerprint of the command resolved on PATH, to validate a saved report. */
	fingerprint?(command: string): CliBinaryFingerprint;
}

export interface InventoryOptions {
	/** Skip registry lookups (npm pins, PyPI) and doctor's release checks. */
	offline?: boolean;
}

/** The family members doctor and `idu-pi update` own. gentle-pi is family too, but npm updates it. */
const FAMILY_FROM_DOCTOR = new Set(["idu-pi", "gentle-ai", "engram"]);
const FAMILY_NPM = new Set(["gentle-pi"]);

/** winget ids idu-pi depends on: version control, runtimes, engines and harness apps. Prefix match. */
export const WINGET_ANCHORS = [
	"Git.Git",
	"GitHub.cli",
	"OpenJS.NodeJS",
	"Python.Python",
	"GoLang.Go",
	"astral-sh.uv",
	"BlenderFoundation.Blender",
	"Gyan.FFmpeg",
	"Google.Antigravity",
	"MiniMax.MiniMaxCode",
	"Anthropic.Claude",
];

/** Harness config files that declare MCP servers, with the key that holds them. */
const MCP_CONFIGS: Array<{ harness: string; path: string[]; format: "json" | "jsonc" | "codex"; key: string }> = [
	{ harness: "claude", path: [".claude.json"], format: "json", key: "mcpServers" },
	{ harness: "pi", path: [".pi", "agent", "mcp.json"], format: "json", key: "mcpServers" },
	{ harness: "gemini", path: [".gemini", "settings.json"], format: "json", key: "mcpServers" },
	{ harness: "antigravity", path: [".gemini", "antigravity", "mcp_config.json"], format: "json", key: "mcpServers" },
	{ harness: "commandcode", path: [".commandcode", "mcp.json"], format: "json", key: "mcpServers" },
	{ harness: "qwen", path: [".qwen", "settings.json"], format: "json", key: "mcpServers" },
	{ harness: "opencode", path: [".config", "opencode", "opencode.jsonc"], format: "jsonc", key: "mcp" },
	{ harness: "opencode", path: [".config", "opencode", "opencode.json"], format: "jsonc", key: "mcp" },
	{ harness: "codex", path: [".codex", "config.toml"], format: "codex", key: "mcp_servers" },
];

export function defaultInventoryDeps(): InventoryDeps {
	const doctorDeps = defaultDoctorDeps();
	return {
		home: homedir(),
		platform: process.platform,
		readText: (path) => {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return null;
			}
		},
		exists: (path) => existsSync(path),
		which: (command) => findOnPath(command),
		// npm and winget are .cmd shims or exes; findOnPath hands runCommand the real file.
		run: (command, args) => runCommand(findOnPath(command) ?? command, args),
		fetchJson: async (url) => {
			try {
				// Unauthenticated GitHub API calls are limited to 60 an hour; use a token when one is set.
				const token = url.startsWith("https://api.github.com/") ? (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN) : undefined;
				const headers: Record<string, string> = { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
				const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers });
				return res.ok ? await res.json() : null;
			} catch {
				return null;
			}
		},
		doctor: (offline) => collectDoctorReport(doctorDeps, { offline }),
		wingetWatch: readWingetWatch(),
		capabilityReports: loadCapabilityReports(),
		fingerprint: (command) => {
			const program = unwrapCmdExecutable(command, []);
			return captureCliFingerprint(program.command, program.args, { skipVersionProbe: true });
		},
	};
}

function readWingetWatch(): string[] {
	try {
		const config = JSON.parse(readFileSync(getIduConfigPath(), "utf8")) as { updates?: { wingetWatch?: unknown } };
		const list = config.updates?.wingetWatch;
		return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
	} catch {
		return [];
	}
}

// ---------------------------------------------------------------- parsers

export interface WingetRow {
	name: string;
	id: string;
	installed: string;
	available: string;
}

/**
 * Parses `winget upgrade` output. The table is localized ("Nombre Id Versión
 * Disponible Origen"), so columns are found by position: the header line sits
 * right above the dashed separator, and each header word starts a column.
 */
export function parseWingetUpgrade(text: string): WingetRow[] {
	const lines = text.split(/\r?\n/).map((l) => l.replace(/^.*[\b\r]/, ""));
	const rows: WingetRow[] = [];
	let starts: number[] | null = null;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		if (/^-{10,}\s*$/.test(line.trim())) {
			// Each table has its own header and column positions; a separator is never a row.
			const header = lines[index - 1] ?? "";
			const found: number[] = [];
			const re = /\S+/g;
			for (let m = re.exec(header); m; m = re.exec(header)) found.push(m.index);
			starts = found.length >= 4 ? found : null;
			continue;
		}
		if (!line.trim()) {
			starts = null;
			continue;
		}
		if (!starts) continue;
		if (/^-+\s*$/.test(line.trim()) || line.length < starts[3]!) continue;
		const columns = starts;
		const col = (i: number) => line.slice(columns[i], i + 1 < columns.length ? columns[i + 1] : undefined).trim();
		const row = { name: col(0), id: col(1), installed: col(2), available: col(3) };
		if (!row.id || /\s/.test(row.id) || /^-+$/.test(row.id) || /^-+$/.test(row.available) || !row.available) continue;
		rows.push(row);
	}
	return rows;
}

export interface WingetInstalledRow {
	name: string;
	id: string;
	installed: string;
}

/** Parses `winget list`: installed apps, including the ones `winget upgrade` no longer lists because they are current. */
export function parseWingetInstalled(text: string): WingetInstalledRow[] {
	const lines = text.split(/\r?\n/).map((l) => l.replace(/^.*[\b\r]/, ""));
	const sep = lines.findIndex((l) => /^-{10,}\s*$/.test(l.trim()));
	if (sep < 1) return [];
	const header = lines[sep - 1];
	const starts: number[] = [];
	const re = /\S+/g;
	for (let m = re.exec(header); m; m = re.exec(header)) starts.push(m.index);
	if (starts.length < 3) return [];
	const rows: WingetInstalledRow[] = [];
	for (const line of lines.slice(sep + 1)) {
		if (line.length < starts[2]) continue;
		const col = (i: number) => line.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : undefined).trim();
		const row = { name: col(0), id: col(1), installed: col(2) };
		if (!row.id || /\s/.test(row.id) || !row.installed) continue;
		if (/^-+$/.test(row.id) || row.id.toLowerCase() === "id") continue;
		rows.push(row);
	}
	return rows;
}

export function parseNpmSpec(spec: string): { name: string; version: string | null } {
	const at = spec.lastIndexOf("@");
	if (at > 0) return { name: spec.slice(0, at), version: spec.slice(at + 1) || null };
	return { name: spec, version: null };
}

export type McpLaunch =
	| { type: "npm-pin"; runner: string; name: string; version: string | null }
	| { type: "pypi"; runner: string; name: string }
	| { type: "script"; runner: string; path: string }
	| { type: "command"; runner: string }
	| { type: "remote"; url: string };

const stem = (command: string) => basename(command.replace(/\\/g, "/")).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");

/** How an MCP server starts, from its command line. */
export function classifyMcpCommand(rawCommand: string | undefined, rawArgs: string[], url?: string): McpLaunch {
	if (!rawCommand) return { type: "remote", url: url ?? "" };
	// Some configs (Command Code) store a path with spaces wrapped in literal quotes.
	const unquote = (t: string) => t.replace(/^"(.*)"$/, "$1");
	const command = unquote(rawCommand);
	const args = rawArgs.map(unquote);
	const tokens = [command, ...args];
	const runner = stem(command);
	const pkgArg = args.find((a) => a.startsWith("--package="));
	if (pkgArg) return { type: "npm-pin", runner: command, ...parseNpmSpec(pkgArg.slice("--package=".length)) };
	const dlx = tokens.findIndex((t, i) => (stem(t) === "npx" || stem(t) === "bunx" || (t === "dlx" && i > 0)));
	if (dlx !== -1) {
		const spec = tokens.slice(dlx + 1).find((t) => !t.startsWith("-"));
		if (spec) return { type: "npm-pin", runner: command, ...parseNpmSpec(spec) };
	}
	if (runner === "uvx") {
		const spec = args.find((a) => !a.startsWith("-"));
		if (spec) return { type: "pypi", runner: command, name: spec.split(/[=@<>]/)[0] };
	}
	if (runner === "node" || runner === "bun" || runner === "deno") {
		const script = args.find((a) => /\.(m?js|cjs|ts)$/i.test(a));
		if (script) return { type: "script", runner: command, path: script };
	}
	return { type: "command", runner: command };
}

/** Removes // and /* *\/ comments and trailing commas outside strings (opencode.jsonc). */
export function stripJsonComments(text: string): string {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (inString) {
			out += c;
			if (c === "\\") out += text[++i] ?? "";
			else if (c === '"') inString = false;
			continue;
		}
		if (c === '"') {
			inString = true;
			out += c;
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && text[i + 1] === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i++;
		} else out += c;
	}
	return out.replace(/,(\s*[}\]])/g, "$1");
}

export interface McpServerDecl {
	command?: string;
	args?: string[];
	url?: string;
}

/** `[mcp_servers.<name>]` tables of a Codex config.toml; sub-tables such as `.env` are skipped. */
export function parseCodexMcpServers(toml: string): Record<string, McpServerDecl> {
	const servers: Record<string, McpServerDecl> = {};
	let current: string | null = null;
	let body: string[] = [];
	const flush = () => {
		if (!current) return;
		const text = body.join("\n");
		const decl: McpServerDecl = {};
		const command = /^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(text);
		if (command) decl.command = command[1].replace(/\\\\/g, "\\");
		const args = /^\s*args\s*=\s*\[([\s\S]*?)\]/m.exec(text);
		if (args) decl.args = [...args[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\\\/g, "\\"));
		const url = /^\s*url\s*=\s*"([^"]*)"/m.exec(text);
		if (url) decl.url = url[1];
		servers[current] = decl;
	};
	for (const line of toml.split(/\r?\n/)) {
		const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
		if (header) {
			flush();
			const m = /^mcp_servers\.([^.]+)$/.exec(header[1].trim());
			current = m ? m[1].replace(/^"|"$/g, "") : null;
			body = [];
		} else if (current) body.push(line);
	}
	flush();
	return servers;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Normalizes the JSON shapes: `{command, args}`, opencode's `{command: [..]}`, and `{url}`/`{type: "http"}`. */
function toDecl(value: unknown): McpServerDecl | null {
	const v = asRecord(value);
	if (!v) return null;
	if (Array.isArray(v.command)) {
		const [command, ...args] = v.command.map(String);
		return { command, args };
	}
	const decl: McpServerDecl = {};
	if (typeof v.command === "string") decl.command = v.command;
	if (Array.isArray(v.args)) decl.args = v.args.map(String);
	if (typeof v.url === "string") decl.url = v.url;
	else if (typeof v.serverUrl === "string") decl.url = v.serverUrl;
	return decl.command || decl.url ? decl : null;
}

interface FoundServer {
	name: string;
	harness: string;
	file: string;
	decl: McpServerDecl;
}

function readMcpServers(deps: InventoryDeps): FoundServer[] {
	const found: FoundServer[] = [];
	for (const source of MCP_CONFIGS) {
		const file = join(deps.home, ...source.path);
		const text = deps.readText(file);
		if (!text) continue;
		let servers: Record<string, McpServerDecl> = {};
		try {
			if (source.format === "codex") servers = parseCodexMcpServers(text);
			else {
				const parsed = asRecord(JSON.parse(source.format === "jsonc" ? stripJsonComments(text) : text));
				for (const [name, value] of Object.entries(asRecord(parsed?.[source.key]) ?? {})) {
					const decl = toDecl(value);
					if (decl) servers[name] = decl;
				}
			}
		} catch {
			continue;
		}
		for (const [name, decl] of Object.entries(servers)) found.push({ name, harness: source.harness, file, decl });
	}
	return found;
}

/**
 * A release-notes page from an npm `repository` field (string or `{url}`): the
 * GitHub releases page when the repository is on GitHub, else the repository.
 */
export function releaseNotesUrl(repository: unknown): string | null {
	const raw = typeof repository === "string" ? repository : typeof asRecord(repository)?.url === "string" ? (asRecord(repository)!.url as string) : null;
	if (!raw) return null;
	const short = /^github:([\w.-]+\/[\w.-]+)$/.exec(raw) ?? /^([\w.-]+\/[\w.-]+)$/.exec(raw);
	if (short) return `https://github.com/${short[1].replace(/\.git$/, "")}/releases`;
	const gh = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/.exec(raw);
	if (gh) return `https://github.com/${gh[1]}/${gh[2]}/releases`;
	const url = raw.replace(/^git\+/, "").replace(/\.git$/, "");
	return /^https?:\/\//.test(url) ? url : null;
}

// ---------------------------------------------------------------- collection


function item(partial: Partial<InventoryItem> & Pick<InventoryItem, "id" | "name" | "kind" | "source">): InventoryItem {
	return { installed: null, latest: null, updateAvailable: null, usedBy: [], update: null, status: "ok", notesUrl: null, notes: [], ...partial };
}

function parseJson(text: string): Record<string, unknown> {
	try {
		return asRecord(JSON.parse(text)) ?? {};
	} catch {
		return {};
	}
}

const REGISTRY = "https://registry.npmjs.org";
const npmLatestUrl = (name: string) => `${REGISTRY}/${name.replace("/", "%2F")}/latest`;

export async function collectInventory(deps: InventoryDeps = defaultInventoryDeps(), options: InventoryOptions = {}): Promise<InventoryItem[]> {
	const offline = options.offline === true;
	const items = new Map<string, InventoryItem>();
	const add = (it: InventoryItem) => items.set(it.id, it);

	// 1. Family through doctor.
	for (const tool of await deps.doctor(offline)) {
		if (!FAMILY_FROM_DOCTOR.has(tool.name)) continue;
		add(
			item({
				id: `family:${tool.name}`,
				name: tool.name,
				kind: "family",
				source: tool.source === "missing" ? "missing" : tool.source,
				installed: tool.version,
				latest: tool.latest,
				updateAvailable: tool.updateAvailable,
				notesUrl: tool.module && githubRepoOf(tool.module) ? `https://github.com/${githubRepoOf(tool.module)}/releases` : null,
				update: tool.update ? tool.update.split(" ") : null,
				notes: tool.notes,
			}),
		);
	}

	// 2. Global npm packages, and which binaries each one provides.
	const binOwner = new Map<string, string>();
	const ls = deps.run("npm", ["ls", "-g", "--json", "--depth=0"]);
	const installed = asRecord(parseJson(ls.stdout).dependencies) ?? {};
	const outdated = parseJson(deps.run("npm", ["outdated", "-g", "--json"]).stdout);
	const npmRoot = deps.run("npm", ["root", "-g"]).stdout.trim();
	for (const [name, info] of Object.entries(installed)) {
		const version = typeof asRecord(info)?.version === "string" ? (asRecord(info)!.version as string) : null;
		const manifest = npmRoot ? parseJson(deps.readText(join(npmRoot, ...name.split("/"), "package.json")) ?? "") : {};
		const bin = manifest.bin;
		let binName: string | null = null;
		if (typeof bin === "string") binName = stem(name.split("/").pop() ?? name);
		else for (const b of Object.keys(asRecord(bin) ?? {})) binOwner.set(stem(b), name);
		if (typeof bin !== "string") binName = Object.keys(asRecord(bin) ?? {})[0] ?? null;
		const scripts = asRecord(manifest.scripts) ?? {};
		const needsScripts = ["preinstall", "install", "postinstall"].some((s) => typeof scripts[s] === "string");
		const latestRaw = asRecord(outdated[name])?.latest;
		const latest = typeof latestRaw === "string" ? latestRaw : version;
		const contract = contractForPackage(name);
		const binPath = contract && binName ? deps.which(contract.bin ?? binName) ?? deps.which(binName) : null;
		const fingerprint = binPath ? deps.fingerprint?.(binPath) : undefined;
		add(
			item({
				id: `npm:${name}`,
				name,
				kind: FAMILY_NPM.has(name) ? "family" : "cli",
				source: "npm",
				installed: version,
				latest,
				updateAvailable: isNewerThan(version, latest),
				update: ["npm", "install", "-g", `${name}@${latest ?? "latest"}`, ...(needsScripts ? [`--allow-scripts=${name}`] : [])],
				notesUrl: releaseNotesUrl(manifest.repository) ?? `https://www.npmjs.com/package/${name}?activeTab=versions`,
				...(contract
					? {
							capability: installedCapabilityFrom(deps.capabilityReports ?? {}, contract.cases[0]!, version, fingerprint ? { cliBinarySha256: fingerprint.cliBinarySha256 ?? null, cliVersion: fingerprint.cliVersion ?? version } : undefined),
						}
					: {}),
			}),
		);
	}

	// 3. MCP servers declared by each harness.
	const usage = new Map<string, { harnesses: Set<string>; files: Set<string>; server: FoundServer }>();
	for (const server of readMcpServers(deps)) {
		const launch = classifyMcpCommand(server.decl.command, server.decl.args ?? [], server.decl.url);
		const target = await mcpTarget(server, launch, deps, binOwner, offline, items);
		const entry = usage.get(target.id) ?? { harnesses: new Set<string>(), files: new Set<string>(), server };
		entry.harnesses.add(server.harness);
		entry.files.add(server.file);
		usage.set(target.id, entry);
		if (!items.has(target.id)) add(target);
	}
	for (const [id, use] of usage) {
		const it = items.get(id)!;
		const label = `mcp ${use.server.name} (${[...use.harnesses].join(", ")})`;
		if (!it.usedBy.includes(label)) it.usedBy.push(label);
		if (it.source === "npm-pin" && it.notes.length === 0) {
			it.notes.push(`pinned in ${[...use.files].join(", ")}: bump the version there to update`);
		}
	}

	// 4. winget apps idu-pi depends on.
	const watch = [...WINGET_ANCHORS, ...deps.wingetWatch];
	if (deps.platform === "win32" || deps.which("winget")) {
		const winget = deps.run("winget", ["upgrade", "--include-unknown", "--disable-interactivity", "--accept-source-agreements"]);
		const upgradeUnavailable =
			winget.status !== 0 ||
			/sin\s+conexi[oó]n|offline|no\s+(?:hay\s+)?(?:internet|conexi[oó]n)|without\s+internet|network|could\s+not\s+connect|conexi[oó]n|couldn['’]t\s+connect|0x80072efd|0x80073d1f/i.test(`${winget.stdout}\n${winget.stderr}`);
		for (const row of parseWingetUpgrade(winget.stdout)) {
			if (!watch.some((w) => row.id.toLowerCase().startsWith(w.toLowerCase()))) continue;
			const scope = wingetScopeOf(row.id, deps);
			const requiresAdmin = scope === "machine";
			// "< 2.45.0" is not exactly 2.45.0: keep the marker so it cannot compare as that exact version.
			const installed = row.installed.trim();
			const approximate = /^</.test(installed);
			add(
				item({
					id: `winget:${row.id}`,
					name: row.name,
					kind: "app",
					source: "winget",
					installed,
					latest: row.available,
					// winget also lists the ones whose version it does not know: that is not a newer version.
					updateAvailable: approximate ? null : isNewerThan(installed, row.available),
					update: ["winget", "upgrade", "--id", row.id, "--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"],
					...(requiresAdmin ? { requiresAdmin: true, notes: ["requiere administrador: está instalada para todo el equipo (ámbito máquina)"] } : {}),
				}),
			);
		}
		// `winget upgrade` stops listing an app once it is current: read installed anchored apps too, or updating Node, Git,
		// gh or an anchored app makes it disappear from the inventory although it is still installed.
		const listed = deps.run("winget", ["list", "--disable-interactivity", "--accept-source-agreements"]);
		for (const row of parseWingetInstalled(listed.stdout)) {
			if (!watch.some((w) => row.id.toLowerCase().startsWith(w.toLowerCase()))) continue;
			const id = `winget:${row.id}`;
			if (items.has(id)) continue;
			const installed = row.installed.trim();
			const approximate = /^</.test(installed);
			const known = !upgradeUnavailable && !approximate;
			add(
				item({
					id,
					name: row.name,
					kind: "app",
					source: "winget",
					installed,
					latest: known ? installed : null,
					updateAvailable: known ? isNewerThan(installed, installed) : null,
					update: null,
					notes: [
						known
							? "está al día; winget no ofrece una versión nueva"
							: upgradeUnavailable
								? "no se pudo comprobar si hay una versión nueva: winget upgrade falló o está sin conexión"
								: "winget no conoce la versión exacta instalada",
					],
				}),
			);
		}
	}
	return [...items.values()];
}

/** Read-only scope check with winget; machine-scope updates need an elevated session. */
function wingetScopeOf(id: string, deps: InventoryDeps): "machine" | "user" | null {
	const installedAt = (scope: "machine" | "user"): boolean => {
		const res = deps.run("winget", ["list", "--id", id, "--exact", "--scope", scope, "--accept-source-agreements", "--disable-interactivity"]);
		if (res.status !== 0) return false;
		const wanted = id.toLowerCase();
		return res.stdout.split(/\s+/).some((token) => token.toLowerCase() === wanted);
	};
	if (installedAt("machine")) return "machine";
	if (installedAt("user")) return "user";
	return null;
}

async function mcpTarget(
	server: FoundServer,
	launch: McpLaunch,
	deps: InventoryDeps,
	binOwner: Map<string, string>,
	offline: boolean,
	items: Map<string, InventoryItem>,
): Promise<InventoryItem> {
	const mcp = (partial: Partial<InventoryItem> & Pick<InventoryItem, "source">) => item({ id: `mcp:${server.name}`, name: server.name, kind: "mcp", ...partial });
	if (launch.type === "remote") return mcp({ source: "remote", notes: ["remote server: updated by its provider"] });
	// The command that starts it must exist; `corepack` disappeared with Node 25.
	const runner = launch.runner;
	const runnerFound = /[\\/]/.test(runner) ? deps.exists(runner) : deps.which(runner) !== null;
	if (!runnerFound) {
		return mcp({ source: "missing", status: "broken", notes: [`${server.harness}: \`${stem(runner)}\` is not on PATH, so this MCP server cannot start (${server.file})`] });
	}
	if (launch.type === "npm-pin") {
		const id = `npm-pin:${launch.name}`;
		if (items.has(id)) return items.get(id)!;
		const floating = !launch.version || launch.version === "latest";
		const latestDoc = !offline && !floating ? asRecord(await deps.fetchJson(npmLatestUrl(launch.name))) : null;
		const latest = typeof latestDoc?.version === "string" ? latestDoc.version : null;
		return item({
			id,
			name: launch.name,
			kind: "mcp",
			source: "npm-pin",
			installed: launch.version,
			latest: floating ? launch.version : latest,
			updateAvailable: floating ? false : isNewerThan(launch.version, latest),
			notesUrl: releaseNotesUrl(latestDoc?.repository),
			notes: floating ? ["resolves the latest version every time it starts"] : [],
		});
	}
	if (launch.type === "pypi") {
		const id = `pypi:${launch.name}`;
		if (items.has(id)) return items.get(id)!;
		const doc = !offline ? asRecord(await deps.fetchJson(`https://pypi.org/pypi/${launch.name}/json`)) : null;
		const latest = typeof asRecord(doc?.info)?.version === "string" ? (asRecord(doc!.info)!.version as string) : null;
		const urls = asRecord(asRecord(doc?.info)?.project_urls) ?? {};
		const notesKey = Object.keys(urls).find((k) => /change|release/i.test(k)) ?? Object.keys(urls).find((k) => /source|repo|home/i.test(k));
		const notesUrl = notesKey && typeof urls[notesKey] === "string" ? (releaseNotesUrl(urls[notesKey]) ?? (urls[notesKey] as string)) : null;
		return item({ id, name: launch.name, kind: "mcp", source: "pypi", latest, notesUrl, notes: [`uvx resolves it from its cache; \`uvx --refresh ${launch.name}\` pulls ${latest ?? "the latest"}`] });
	}
	if (launch.type === "script") {
		const isIdu = /dist[\\/]src[\\/]mcp-server\.js$/i.test(launch.path);
		if (isIdu && items.has("family:idu-pi")) return items.get("family:idu-pi")!;
		return mcp({ source: "script", notes: [`local script ${launch.path}`] });
	}
	const owner = binOwner.get(stem(runner));
	if (owner && items.has(`npm:${owner}`)) return items.get(`npm:${owner}`)!;
	const family = [...FAMILY_FROM_DOCTOR].find((f) => stem(runner) === f);
	if (family && items.has(`family:${family}`)) return items.get(`family:${family}`)!;
	return mcp({ source: "binary", notes: [`started by ${runner}; no known updater`] });
}

// ---------------------------------------------------------------- release notes

export interface ReleaseNote {
	version: string;
	body: string;
}

export interface ReleaseNotes {
	id: string;
	url: string | null;
	releases: ReleaseNote[];
	/** Markdown, newest first, capped; empty when nothing could be read. */
	text: string;
}

const NOTES_CAP = 30_000;
// 100 per page times out (504) on repos with long notes such as openai/codex; 30 does not.
const NOTES_PAGE_SIZE = 30;
const NOTES_MAX_PAGES = 8;
const TAG = /^(?:[a-z][\w-]*-)?v?(\d+\.\d+\.\d+(?:-[\w.]+)?)$/i;

/** GitHub releases after `installed` up to `latest`, newest first; prereleases only when the latest is one. */
export function releaseNotesBetween(list: unknown[], installed: string | null, latest: string | null): ReleaseNote[] {
	const wantPre = Boolean(latest && latest.includes("-"));
	const out: ReleaseNote[] = [];
	for (const entry of list) {
		const r = asRecord(entry);
		const tag = typeof r?.tag_name === "string" ? TAG.exec(r.tag_name) : null;
		if (!r || !tag) continue;
		const version = tag[1];
		if ((r.prerelease === true || version.includes("-")) && !wantPre) continue;
		const afterInstalled = installed ? compareVersions(version, installed) : 1;
		if (afterInstalled === null || afterInstalled <= 0) continue;
		const beforeLatest = latest ? compareVersions(version, latest) : -1;
		if (beforeLatest === null || beforeLatest > 0) continue;
		out.push({ version, body: typeof r.body === "string" ? r.body.trim() : "" });
	}
	return out.sort((a, b) => (compareVersions(b.version, a.version) ?? 0));
}

/** What changed between the installed and the latest version of one item: the "ver novedades" text. */
export async function readReleaseNotes(it: InventoryItem, deps: Pick<InventoryDeps, "run" | "fetchJson">): Promise<ReleaseNotes> {
	const result: ReleaseNotes = { id: it.id, url: it.notesUrl, releases: [], text: "" };
	if (it.source === "winget") {
		const id = it.id.slice("winget:".length);
		const show = deps.run("winget", ["show", "--id", id, "--exact", "--disable-interactivity", "--accept-source-agreements"]);
		result.text = show.status === 0 ? show.stdout.trim().slice(0, NOTES_CAP) : "";
		return result;
	}
	const gh = it.notesUrl ? /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases$/.exec(it.notesUrl) : null;
	if (!gh) return result;
	// Busy repos publish many prereleases (codex: dozens of alphas between stables), so page back
	// until a release at or below the installed version shows up.
	const list: unknown[] = [];
	for (let page = 1; page <= NOTES_MAX_PAGES; page++) {
		const batch = await deps.fetchJson(`https://api.github.com/repos/${gh[1]}/${gh[2]}/releases?per_page=${NOTES_PAGE_SIZE}&page=${page}`);
		if (!Array.isArray(batch) || batch.length === 0) break;
		list.push(...batch);
		const reachedInstalled = batch.some((entry) => {
			const tag = TAG.exec(String(asRecord(entry)?.tag_name ?? ""));
			const order = tag && it.installed ? compareVersions(tag[1], it.installed) : null;
			return order !== null && order <= 0;
		});
		if (reachedInstalled || batch.length < NOTES_PAGE_SIZE) break;
	}
	result.releases = releaseNotesBetween(list, it.installed, it.latest);
	result.text = result.releases
		.map((r) => `## ${r.version}\n\n${r.body}`)
		.join("\n\n")
		.slice(0, NOTES_CAP);
	return result;
}

// ---------------------------------------------------------------- output

const capabilityLabel = (capability: InstalledCapability | undefined): string => {
	if (!capability) return "";
	if (capability.state === "works") return "funciona como agente · como orquestador: sin comprobar";
	if (capability.state === "not-operational") {
		if (capability.doubtful) return capability.reason.startsWith("fallo") ? capability.reason : `fallo dudoso: ${capability.reason}`;
		return capability.reason.startsWith("fallo") ? capability.reason : `falló: ${capability.reason}`;
	}
	if (capability.reason === "sin comprobación local") return "sin comprobación local";
	if (capability.reason.startsWith("comprobación caducada")) return capability.reason;
	return capability.reason && capability.reason !== "no comprobado" ? `no comprobado: ${capability.reason}` : "no comprobado";
};

export function formatInventory(items: InventoryItem[], options: { all?: boolean; width?: number } = {}): string {
	const width = options.width ?? 88;
	const shown = items.filter((i) => options.all || i.updateAvailable === true || i.status === "broken" || i.capability?.state === "not-operational");
	if (shown.length === 0) return `Los ${items.length} componentes vigilados (CLIs, servidores MCP y apps ancladas) están al día. Usa --all para verlos todos.`;
	const rows = shown.map((i) => [
		i.name,
		i.kind,
		i.installed ?? "-",
		i.latest ?? "-",
		i.status === "broken" ? "roto" : i.updateAvailable === true ? "actualizar" : i.updateAvailable === false ? "al día" : "sin dato",
		capabilityLabel(i.capability),
		i.usedBy.join("; "),
	]);
	const header = ["componente", "tipo", "instalada", "candidata", "estado", "papel", "lo usa"];
	const widths = header.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
	const line = (r: string[]) => r.map((v, c) => v.padEnd(widths[c])).join("  ").trimEnd();
	const notes = shown.flatMap((i) => [
		...i.notes.flatMap((n) => wrapHumanText(`${i.name}: ${n}`, width)),
		...(i.capability?.state === "not-operational"
			? wrapHumanText(
					`${i.name}: ${i.capability.reason.startsWith("fallo") ? i.capability.reason : `${i.capability.doubtful ? "fallo dudoso" : "falló"}: ${i.capability.reason}`}${i.capability.version ? ` · comprobada la versión ${i.capability.version}` : ""}${i.capability.at ? ` · ${i.capability.at}` : ""}`,
					width,
				)
			: []),
	]);
	const hidden = items.length - shown.length;
	return [line(header), ...rows.map(line), ...notes, ...(hidden > 0 ? [`(${hidden} componentes al día ocultos; --all los lista. El recuento vigilado incluye CLIs, servidores MCP y apps ancladas instaladas.)`] : [])].join("\n");
}
