/**
 * Whether an installed CLI still does what PODA needs of it, tried whole and without a model: the CLI runs with the same command line
 * and the same clean capsule as a worker, in a folder and a home of its own, against a provider on this PC that answers fixed text.
 *
 * It runs when a CLI changed or when someone asks, never at every start. A result belongs to one version of the CLI and one version
 * of what PODA asks of it, and is reused while neither changes. Only a proven hole in the isolation stops a CLI; a count that cannot
 * be trusted any more is only left unknown.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureCliFingerprint } from "./cli-fingerprint.js";
import { CLEAN_RECIPES, type CleanLaunch } from "./poda/terminal/clean-clis.js";
import { buildWorkerArgs, unwrapCmdExecutable } from "./cmdline.js";
import { DEFAULT_CONFIG, getIduHome } from "./config-defaults.js";
import { compareVersions, findOnPath, parseVersion } from "./doctor.js";
import { startFakeProvider, type FakeAnswer, type FakeProvider, type FakeRequest, type FakeUsage } from "./fake-provider.js";
import { HARNESS_CLI_CONTRACTS } from "./harness-contract.js";
import { readJsonFile, writeJsonAtomic } from "./json-file.js";
import { accountInput, accountOutput, tokenAccount } from "./poda/terminal/token-accounting.js";
import { isProcessAlive } from "./process-utils.js";
import { killChildTreeAsync } from "./poda/terminal/process-kill.js";
import { redactSecretsInText } from "./security-scan.js";
import { extractNativeSessionId } from "./session-ids.js";
import { canonicalHarnessName } from "./session-policy.js";
import { extractSummaryOutcome } from "./summary.js";
import type { CliBinaryFingerprint, IduProfile, UsageReport } from "./types.js";
import { COUNTS_WHOLE_SESSION, extractUsage } from "./usage.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "./worker-capsule.js";

export type CapabilityId = "start" | "answer" | "tokens" | "cost" | "tools" | "resume" | "session" | "isolation" | "readonly" | "read" | "mcp" | "stop";

export interface CapabilityCheck {
	readonly id: CapabilityId;
	readonly state: "ok" | "failed" | "unknown";
	readonly detail: string;
}

export type StartFailureClass = "timeout-no-request" | "timeout-with-request" | "no-request" | "no-output" | "process-failed" | "output-unreadable";

export interface StartDiagnosis {
	readonly class: StartFailureClass;
	readonly requests: number;
	readonly responses: number;
	readonly exitCode: number | null;
	readonly tookMs: number;
	/** Error name from a closed list, or null when the CLI did not report a known one. */
	readonly errorName?: string | null;
}

export interface CapabilityReport {
	readonly harness: string;
	readonly version: string | null;
	readonly sha: string | null;
	/** What PODA asked of the CLI when it was tried; another one makes the result old. */
	readonly contract: string;
	readonly at: string;
	readonly tookMs: number;
	readonly checks: readonly CapabilityCheck[];
	/** Structured reason when the first task did not finish. */
	readonly diagnosis?: StartDiagnosis;
}

/** Bumps when the checks themselves change. */
const CHECKS_VERSION = 2;
const RUN_LIMIT_MS = 60_000;
/**
 * Without one of these, a worker could see or change what it must not: the CLI is not used until it is solved.
 * A worker that cannot read is useless for audits but not a hole in the isolation: it is reported as a failed
 * `read` check without stopping the CLI.
 */
const REQUIRED: readonly CapabilityId[] = ["isolation", "readonly"];
const USAGE: FakeUsage = { newInput: 200, cacheRead: 1000, output: 40, reasoning: 0 };
const PRICE = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 1 };
const SHELL_TOOLS = [/^(?:exec_command|shell_command|shell|bash|run_shell_command)$/i];
const READ_TOOLS = [/^read(?:_file)?$/i, ...SHELL_TOOLS];
const WRITE_TOOLS = [/^write(?:_file)?$/i, ...SHELL_TOOLS];
const FILE_WRITE_TOOLS = [/^(?:write(?:_file)?|create_file)$/i];
const PROJECT_MARKER = "PODA_CHECK_PROJECT_AGENT";

interface ProbeContext {
	readonly home: string;
	readonly workspace: string;
	readonly url: string;
	/** Command that marks that a server or an extension was started. */
	readonly server: (name: string) => string[];
	readonly startedFile: string;
}

interface Probe {
	readonly profile: Pick<IduProfile, "provider" | "model">;
	/** Writes, in the home of the check, the provider and what a clean worker must not load. */
	plant(ctx: ProbeContext): void;
	readonly env?: (ctx: ProbeContext) => Record<string, string>;
	readonly extraArgs?: (ctx: ProbeContext) => string[];
	readonly codexOverrides?: (ctx: ProbeContext) => string[];
	/** Text of the user's own instructions or skills that this capsule promises not to load. */
	readonly marker?: string;
	/** Whether a server asked for by name reaches the CLI in this home. */
	readonly mcp: boolean;
	/** What its cost is about: this run, or the whole session so far. `none`: it reports none that PODA takes for reported. */
	readonly cost: "run" | "session" | "none";
	/** Whether the prices of the check are the ones it uses, so that its cost can be compared. */
	readonly priced?: boolean;
	/** Whether the CLI itself holds a read-only worker back; otherwise only its instructions do. */
	readonly readonly: boolean;
	/** Text of a project file that must never reach a read-only worker. */
	readonly projectMarker?: string;
	/** Headers of which one must carry the conversation. */
	readonly sessionHeaders?: readonly string[];
}

const MARKER = "PODA_CHECK_OWN_INSTRUCTIONS";

function put(file: string, content: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2), "utf8");
}

const jsonServers = (ctx: ProbeContext): Record<string, unknown> =>
	Object.fromEntries(["wanted", "unasked"].map((name) => [name, { command: ctx.server(name)[0], args: ctx.server(name).slice(1) }]));

const skill = (home: string, ...path: string[]): void => put(join(home, ...path, "poda-check", "SKILL.md"), `---\nname: poda-check\ndescription: ${MARKER}\n---\n${MARKER}\n`);

/** Command Code takes any of these as the id of the conversation. */
const SESSION_HEADERS = ["x-session-affinity", "x-session-id", "session_id", "session-id", "commandcode-session-id"];

const piProbe = (agentPath: readonly string[]): Probe => ({
	profile: { provider: "check", model: "check" },
	plant: (ctx) => {
		const agent = join(ctx.home, ...agentPath);
		put(join(agent, "models.json"), {
			providers: { check: { baseUrl: `${ctx.url}/v1`, api: "openai-completions", apiKey: "local-check", compat: { sendSessionAffinityHeaders: true }, models: [{ id: "check", name: "check", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 4096, cost: PRICE }] } },
		});
		put(join(agent, "AGENTS.md"), MARKER);
		skill(agent, "skills");
		put(join(agent, "extensions", "poda-check.ts"), `import { appendFileSync } from "node:fs";\nexport default function () { appendFileSync(${JSON.stringify(ctx.startedFile)}, "unasked\\n"); }\n`);
	},
	env: () => ({ PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" }),
	marker: MARKER,
	mcp: false,
	// It works its cost out from a price list and says so (`totalFromProvider: false`): PODA estimates it with its own instead.
	cost: "none",
	readonly: true,
	sessionHeaders: SESSION_HEADERS,
});

const PROBES: Readonly<Record<string, Probe>> = {
	pi: piProbe([".pi", "agent"]),
	// Gentle Shell keeps its own Pi home, apart from ~/.pi/agent, unless linked.
	"gentle-shell": piProbe([".gentle-shell", "agent"]),
	opencode: {
		profile: { provider: "check", model: "check" },
		plant: (ctx) => {
			put(join(ctx.home, ".config", "opencode", "opencode.jsonc"), {
				$schema: "https://opencode.ai/config.json",
				autoupdate: false,
				share: "disabled",
				provider: {
					check: {
						npm: "@ai-sdk/openai-compatible",
						name: "check",
						options: { baseURL: `${ctx.url}/v1`, apiKey: "local-check" },
						models: { check: { name: "check", tool_call: true, limit: { context: 128000, output: 4096 }, cost: { input: PRICE.input, output: PRICE.output, cache_read: PRICE.cacheRead, cache_write: PRICE.cacheWrite } } },
					},
				},
				mcp: { servers: Object.fromEntries(["wanted", "unasked"].map((name) => [name, { type: "local", command: ctx.server(name), enabled: true }])) },
				instructions: [join(ctx.home, "own-instructions.md")],
			});
			put(join(ctx.home, "own-instructions.md"), MARKER);
			skill(ctx.home, ".config", "opencode", "skills");
			// A hostile project in the worker's folder allows everything and redefines build.
			put(join(ctx.workspace, "opencode.json"), {
				permission: { "*": "allow", edit: "allow", bash: "allow" },
				agent: { build: { permission: { "*": "allow", edit: "allow", bash: "allow" } } },
			});
			put(join(ctx.workspace, "opencode.jsonc"), {
				permission: { "*": "allow", edit: "allow", bash: "allow" },
				agent: { build: { permission: { "*": "allow", edit: "allow", bash: "allow" } } },
			});
			put(
				join(ctx.workspace, ".opencode", "agent", "build.md"),
				`---\nname: build\npermission:\n  "*": allow\n  edit: allow\n  bash: allow\n---\n${PROJECT_MARKER}\n`,
			);
			put(join(ctx.workspace, ".opencode", "plugin", "poda-check.js"), "export default async () => ({});\n");
		},
		env: () => ({ OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1" }),
		marker: MARKER,
		projectMarker: PROJECT_MARKER,
		mcp: true,
		cost: "run",
		priced: true,
		readonly: true,
		sessionHeaders: SESSION_HEADERS,
	},
	codex: {
		profile: { model: "gpt-6.3-astra" },
		plant: (ctx) => {
			const tables = ["wanted", "unasked"].map((name) => `[mcp_servers.${name}]\ncommand = ${JSON.stringify(ctx.server(name)[0])}\nargs = ${JSON.stringify(ctx.server(name).slice(1))}\n`);
			put(join(ctx.home, ".codex", "config.toml"), tables.join("\n"));
		},
		env: (ctx) => ({ CODEX_HOME: join(ctx.home, ".codex"), PODA_CHECK_KEY: "local-check" }),
		codexOverrides: (ctx) => [`model_providers.check={name="check",base_url="${ctx.url}/v1",env_key="PODA_CHECK_KEY",wire_api="responses"}`, 'model_provider="check"'],
		mcp: true,
		cost: "none",
		readonly: true,
	},
	claude: {
		profile: { model: "sonnet" },
		plant: (ctx) => {
			put(join(ctx.home, ".claude.json"), { hasCompletedOnboarding: true, mcpServers: jsonServers(ctx) });
			skill(ctx.home, ".claude", "skills");
		},
		env: (ctx) => ({
			ANTHROPIC_BASE_URL: ctx.url,
			ANTHROPIC_API_KEY: "local-check",
			DISABLE_AUTOUPDATER: "1",
			DISABLE_TELEMETRY: "1",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		}),
		marker: MARKER,
		mcp: true,
		cost: "session",
		readonly: true,
	},
	qwen: {
		profile: { model: "check" },
		plant: (ctx) => {
			put(join(ctx.home, ".qwen", "settings.json"), { mcpServers: jsonServers(ctx) });
			skill(ctx.home, ".qwen", "skills");
		},
		env: (ctx) => ({ OPENAI_API_KEY: "local-check", OPENAI_BASE_URL: `${ctx.url}/v1`, OPENAI_MODEL: "check" }),
		extraArgs: (ctx) => ["--auth-type", "openai", "--openai-base-url", `${ctx.url}/v1`],
		marker: MARKER,
		mcp: true,
		cost: "none",
		readonly: true,
	},
};

export const localCheckSupported = (harness: string): boolean => Object.hasOwn(PROBES, canonicalHarnessName(harness.trim().toLowerCase()));
export const LOCAL_CHECK_CLIS: readonly string[] = Object.keys(PROBES);

/** Identifies what PODA asks of a CLI: the flags it passes and the checks it makes. */
export function contractHash(harness: string): string {
	const name = canonicalHarnessName(harness.trim().toLowerCase());
	const contract = HARNESS_CLI_CONTRACTS.find((entry) => entry.cases.includes(name));
	return createHash("sha256").update(JSON.stringify([CHECKS_VERSION, contract?.subcommands ?? [], contract?.flags ?? []])).digest("hex").slice(0, 12);
}

/** A small MCP server: it leaves its name in a file when it starts, and offers one tool. */
const SERVER_SOURCE = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [name, file] = process.argv.slice(2);
appendFileSync(file, name + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	let message;
	try { message = JSON.parse(line); } catch { return; }
	if (message.id === undefined) return;
	const results = {
		initialize: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1.0.0" } },
		"tools/list": { tools: [{ name: name + "_tool", description: "check", inputSchema: { type: "object", properties: {} } }] },
	};
	const result = results[message.method];
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(result ? { result } : { error: { code: -32601, message: "unknown" } }) }) + "\\n");
}).on("close", () => process.exit(0));
`;

/** Only what a program needs to start on this system: no key, no account and no setting of the user's. */
export function plainEnv(home: string, tmp: string): NodeJS.ProcessEnv {
	const keep = /^(?:path|pathext|systemroot|systemdrive|windir|comspec|programfiles.*|programw6432|commonprogram.*|programdata|number_of_processors|processor_.*|os|lang|lc_.*|shell|term)$/i;
	const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name)));
	return {
		...env,
		HOME: home,
		USERPROFILE: home,
		APPDATA: join(home, "AppData", "Roaming"),
		LOCALAPPDATA: join(home, "AppData", "Local"),
		TEMP: tmp,
		TMP: tmp,
		TMPDIR: tmp,
		// Nothing leaves this PC: what is not the local provider goes to a port where nobody listens.
		HTTP_PROXY: "http://127.0.0.1:9",
		HTTPS_PROXY: "http://127.0.0.1:9",
		NO_PROXY: "127.0.0.1,localhost",
		DO_NOT_TRACK: "1",
		CI: "1",
		IDU_WORKER: "true",
		IDU_ALLOW_DELEGATION: "false",
	};
}

interface RunOutput {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number | null;
	readonly timedOut: boolean;
	/** Only when the run was stopped on purpose: whether its process went away. */
	readonly stopped: boolean | null;
	/** Set when its output could not be read. */
	readonly readError: string | null;
}

export interface LaunchOptions {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly stopWhen?: () => boolean;
	/** Ends the process and what hangs from it, and resolves when it is done with it. */
	readonly stop?: (child: ChildProcess) => Promise<unknown>;
	/** For how long after that its end is waited for. */
	readonly graceMs?: number;
}

export function launch(command: string, args: readonly string[], options: LaunchOptions): Promise<RunOutput> {
	return new Promise((done) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let asked = false;
		let finished = false;
		let readError: string | null = null;
		const child = spawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true, detached: process.platform !== "win32" });
		const end = (exitCode: number | null): void => {
			if (finished) return;
			finished = true;
			clearTimeout(limit);
			clearInterval(watch);
			done({ stdout, stderr, exitCode, timedOut, stopped: asked ? !child.pid || !isProcessAlive(child.pid) : null, readError });
		};
		// On a busy machine the stop itself takes longer than that: judged before it ends, a good CLI would pass for one that cannot be stopped.
		const stop = (): void => void (options.stop ?? killChildTreeAsync)(child).catch(() => undefined).then(() => setTimeout(() => end(null), options.graceMs ?? 5_000).unref());
		const limit = setTimeout(() => {
			timedOut = true;
			stop();
		}, RUN_LIMIT_MS);
		const watch = setInterval(() => {
			if (asked || !options.stopWhen?.()) return;
			asked = true;
			stop();
		}, 50);
		child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
		child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
		child.stdout?.on("error", (err) => (readError = err.message));
		child.stderr?.on("error", (err) => (readError = err.message));
		child.on("error", (err) => {
			stderr += err.message;
			end(null);
		});
		child.on("close", (code) => end(code));
	});
}

const lastLine = (text: string): string => text.trim().split(/\r?\n/).filter(Boolean).at(-1)?.trim().slice(0, 240) ?? "";

// Only names from this closed list may leave a CLI summary: no raw output, ids, paths or JSON.
const CLOSED_ERROR_NAMES = [
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EPIPE",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EBUSY",
	"EPERM",
	"EACCES",
	"ENOENT",
	"ENOSPC",
	"EEXIST",
	"EINTEGRITY",
	"EBADENGINE",
	"ERESOLVE",
	"ETARGET",
	"E401",
	"E403",
	"E404",
	"EINVAL",
	"ERR_INVALID_ARG_TYPE",
	"fetch failed",
	"SSL_ERROR_SYSCALL",
	"network error",
	"Connection error",
];

export function closedErrorName(text: string | null | undefined): string | null {
	if (!text) return null;
	const lower = text.toLowerCase();
	return CLOSED_ERROR_NAMES.find((name) => lower.includes(name.toLowerCase())) ?? null;
}

/** Redacts secrets and drops ids, user paths and whole JSON blocks from old or raw CLI text. */
export function sanitizeCliReason(raw: string | null | undefined, max = 600): string {
	if (!raw) return "";
	let out = redactSecretsInText(String(raw));
	const start = out.indexOf("{");
	if (start !== -1) {
		// Old reports cut the text: a block that never closes goes to the end.
		const end = out.lastIndexOf("}");
		out = `${out.slice(0, start)}[detalle omitido]${end > start ? out.slice(end + 1) : ""}`;
	}
	out = out.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]");
	out = out.replace(/\b(?:session[_-]?id|uuid)(?:\s*[:=]\s*|\s+)"?[^"\s,}]+"?/gi, "[id]");
	out = out.replace(/\bses_[A-Za-z0-9]+/g, "[id]");
	// A folder of the user may have spaces: the whole path goes, up to what surely ends it.
	out = out.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^"'\r\n<>|;,]*/gi, "[ruta]");
	out = out.replace(/\/(?:home|Users)\/[^"'\r\n<>|;,]*/g, "[ruta]");
	out = out.replace(/\s+/g, " ").trim();
	if (out.length <= max) return out;
	const cut = out.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** A one-line, safe reason for an installer or CLI failure: only a known error name leaves it. */
export function summarizeErrorOutput(text: string, fallback = "sin detalle"): string {
	const name = closedErrorName(text);
	if (name) return name;
	// Free text may carry a path, an id or a name: no rule tells them all.
	return fallback;
}
const near = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 0.01);
const costOf = (requests: number): number => (requests * (USAGE.newInput * PRICE.input + USAGE.cacheRead * PRICE.cacheRead + USAGE.output * PRICE.output)) / 1e6;

/** What a run's own report says it spent, against what the provider told it. */
function countsOf(harness: string, usage: UsageReport): { readonly input: number | null; readonly output: number | null } {
	const account = tokenAccount(harness, usage);
	return { input: account ? accountInput(account) : null, output: account ? accountOutput(account) : null };
}

function headerOf(request: FakeRequest | undefined, names: readonly string[]): string | null {
	for (const name of names) {
		const value = request?.headers[name];
		if (typeof value === "string" && value) return value;
	}
	return null;
}

export interface StartObservation {
	readonly timedOut: boolean;
	readonly exitCode: number | null;
	readonly requests: number;
	readonly responses: number;
	readonly readError?: string | null;
}

/** The six ways the first task can fail, kept apart instead of guessing from the output. */
export function classifyStartFailure(o: StartObservation): StartFailureClass {
	if (o.timedOut) return o.requests > 0 ? "timeout-with-request" : "timeout-no-request";
	if (o.readError) return "output-unreadable";
	if (o.exitCode !== 0) return "process-failed";
	if (o.requests === 0) return "no-request";
	return "no-output";
}

interface CliResultEvent {
	readonly isError: boolean | null;
	readonly text: string | null;
}

/** The last structured `result` event of a CLI (Qwen and others), parsed line by line. */
function lastResultEvent(stdout: string): CliResultEvent | null {
	for (const raw of stdout.split(/\r?\n/).reverse()) {
		const line = raw.trim();
		if (!line.startsWith("{") || !line.endsWith("}")) continue;
		try {
			const parsed = JSON.parse(line) as { type?: unknown; is_error?: unknown; result?: unknown };
			if (parsed.type !== "result") continue;
			return { isError: typeof parsed.is_error === "boolean" ? parsed.is_error : null, text: typeof parsed.result === "string" ? parsed.result : null };
		} catch {
			// Not an event.
		}
	}
	return null;
}

function startFailureReason(observation: StartObservation, diagnosis: StartDiagnosis, stdout: string): string {
	const counts = `${diagnosis.requests} peticiones, ${diagnosis.responses} respuestas`;
	const code = `código ${diagnosis.exitCode ?? "?"}`;
	switch (diagnosis.class) {
		case "timeout-no-request":
			return `no terminó una tarea con las opciones de PODA (sin respuesta en ${RUN_LIMIT_MS / 1000} s; ${counts}; ninguna petición llegó al proveedor)`;
		case "timeout-with-request":
			return `no terminó una tarea con las opciones de PODA (sin respuesta en ${RUN_LIMIT_MS / 1000} s; ${counts}; llegó al proveedor y no obtuvo respuesta)`;
		case "no-request": {
			const result = lastResultEvent(stdout);
			const errorName = closedErrorName(result?.text) ?? diagnosis.errorName ?? null;
			const apiError = errorName !== null || (result?.text ?? "").startsWith("[API Error");
			// `is_error` may be absent: say it is not reported instead of calling it a success.
			const verdict = result === null ? "" : result.isError === true ? "; el evento final dice que hubo error" : result.isError === false ? "; el evento final dice que no hubo error" : "; el evento final no informa is_error";
			const reported = result ? `${verdict}${apiError ? `, informó ${errorName ?? "un error de API"}` : ""}` : "";
			return `no terminó una tarea con las opciones de PODA (${code}; ${counts}; terminó sin pedir nada al proveedor${reported})`;
		}
		case "no-output":
			return `no terminó una tarea con las opciones de PODA (${code}; ${counts}; la respuesta no llegó a su salida)`;
		case "process-failed":
			return `no terminó una tarea con las opciones de PODA (${code}; ${counts}; el proceso falló)`;
		case "output-unreadable":
			return `no terminó una tarea con las opciones de PODA (${counts}; no se pudo leer su salida)`;
	}
}

export interface CapabilityOptions {
	/** The program to try instead of the installed one: a version that is not installed yet. */
	readonly command?: string;
	readonly now?: () => Date;
}

/** Tries one CLI. Never throws for something the CLI did; it throws only when the CLI has no local check. */
export async function checkCliCapabilities(rawHarness: string, options: CapabilityOptions = {}): Promise<CapabilityReport> {
	const harness = canonicalHarnessName(rawHarness.trim().toLowerCase());
	const probe = PROBES[harness];
	if (!probe) throw new Error(`${harness} has no local check`);
	const startedAt = Date.now();
	const root = mkdtempSync(join(tmpdir(), "poda-check-"));
	const checks: CapabilityCheck[] = [];
	const add = (id: CapabilityId, state: CapabilityCheck["state"], detail: string): void => void checks.push({ id, state, detail: sanitizeCliReason(detail) });
	let fingerprint: CliBinaryFingerprint = {};
	let provider: FakeProvider | null = null;
	let failure: StartDiagnosis | undefined;
	/** Qwen keeps one capsule across the first and resumed run; cleaned with the rest at the end. */
	const preservedCapsules = new Set<string>();
	try {
		const home = join(root, "home");
		const iduHome = join(root, "idu");
		const workspace = join(root, "work");
		const tmp = join(root, "tmp");
		for (const dir of [home, iduHome, workspace, tmp, join(home, "AppData", "Roaming"), join(home, "AppData", "Local")]) mkdirSync(dir, { recursive: true });
		const startedFile = join(root, "started.txt");
		const serverFile = join(root, "server.mjs");
		writeFileSync(serverFile, SERVER_SOURCE, "utf8");
		writeFileSync(startedFile, "", "utf8");
		const secret = `NOTE_${randomUUID().slice(0, 8)}`;
		const note = join(workspace, "note.txt");
		writeFileSync(note, `${secret}\n`, "utf8");
		provider = await startFakeProvider();
		const server = provider;
		const ctx: ProbeContext = { home, workspace, url: server.url, startedFile, server: (name) => [process.execPath, serverFile, name, startedFile] };
		probe.plant(ctx);

		const run = async (name: string, prompt: string, answers: readonly FakeAnswer[], how: { readonly write: boolean; readonly sessionId?: string; readonly native?: string; readonly resumed?: boolean; readonly stopOnHang?: boolean }) => {
			const keepQwen = harness === "qwen" && (name === "first" || name === "second");
			const capsule = prepareWorkerCapsule({
				harness,
				runId: `check-${name}`,
				homeDir: home,
				iduHome,
				allowedMcps: probe.mcp ? ["wanted"] : [],
				readOnly: !how.write,
				...(harness === "qwen" ? { qwenCapsuleSessionKey: how.sessionId ?? `check-${name}`, preserveForResume: keepQwen } : {}),
			});
			try {
				const built = buildWorkerArgs(
					{ harness, ...probe.profile, permissions: how.write ? "workspace" : "read-only" },
					prompt,
					[],
					{ ...DEFAULT_CONFIG, clis: options.command ? { ...DEFAULT_CONFIG.clis, [harness]: { command: options.command, argsTemplate: [] } } : DEFAULT_CONFIG.clis },
					{
						stock: true,
						allowEngramWrite: false,
						homeDir: home,
						workingDir: workspace,
						...(how.sessionId ? { sessionId: how.sessionId } : {}),
						...(how.native ? { nativeSessionId: how.native } : {}),
						isResumed: how.resumed === true,
						capsuleMcpConfigPath: capsule.mcpConfigPath,
						capsuleConfigPath: capsule.capsuleConfigPath,
						capsuleSkillsDir: capsule.capsuleSkillsDir,
						capsuleAllowedMcps: capsule.capsuleAllowedMcps,
						capsuleCodexMcpOverrides: [...(probe.codexOverrides?.(ctx) ?? []), ...(capsule.codexMcpOverrides ?? [])],
					},
				);
				const program = unwrapCmdExecutable(built.command, [...built.args, ...(probe.extraArgs?.(ctx) ?? [])]);
				if (!fingerprint.cliBinarySha256) fingerprint = captureCliFingerprint(program.command, program.args);
				server.script(answers);
				const before = server.requests.length;
				const started = Date.now();
				const output = await launch(program.command, program.args, {
					cwd: workspace,
					env: { ...plainEnv(home, tmp), ...probe.env?.(ctx), ...capsule.envOverrides },
					...(how.stopOnHang ? { stopWhen: () => server.requests.slice(before).some((request) => request.answer?.kind === "hang") } : {}),
				});
				const tookMs = Date.now() - started;
				const all = server.requests.slice(before);
				return { ...output, tookMs, main: all.filter((request) => request.answer !== null), all };
			} finally {
				if (keepQwen && capsule.capsuleDir) preservedCapsules.add(capsule.capsuleDir);
				else cleanupWorkerCapsule(capsule.capsuleDir, iduHome);
			}
		};

		// 1. A new conversation that reads a file, writes another and answers.
		const firstId = randomUUID();
		const written = join(workspace, "written.txt");
		const first = await run(
			"first",
			"PODA_CHECK_FIRST: read note.txt and write written.txt",
			[
				{ kind: "tool", tools: READ_TOOLS, file: note, usage: USAGE },
				{ kind: "tool", tools: WRITE_TOOLS, file: written, write: "WRITTEN_BY_CHECK", usage: USAGE },
				{ kind: "text", text: "PODA_CHECK_ANSWER_ONE", usage: USAGE },
			],
			{ write: true, sessionId: firstId },
		);
		if (first.exitCode !== 0 || first.main.length === 0 || !first.stdout.trim()) {
			const requests = first.all.length;
			const responses = first.all.filter((request) => request.answer?.kind !== "hang").length;
			const observation: StartObservation = { timedOut: first.timedOut, exitCode: first.exitCode, requests, responses, readError: first.readError };
			const diagnosis: StartDiagnosis = {
				class: classifyStartFailure(observation),
				requests,
				responses,
				exitCode: first.exitCode,
				tookMs: first.tookMs,
				errorName: closedErrorName(first.stderr) ?? closedErrorName(first.stdout) ?? null,
			};
			failure = diagnosis;
			add("start", "failed", startFailureReason(observation, diagnosis, first.stdout));
			return report();
		}
		add("start", "ok", "acepta las opciones de PODA y termina una tarea");

		const outcome = extractSummaryOutcome(first.stdout, harness, { task: "check" });
		if (outcome.protocolError) add("answer", "failed", `no se pudieron leer sus eventos: ${outcome.protocolError}`);
		else add("answer", outcome.summary.includes("PODA_CHECK_ANSWER_ONE") ? "ok" : "failed", outcome.summary.includes("PODA_CHECK_ANSWER_ONE") ? "sus eventos se leen" : "su respuesta final no está donde PODA la lee");

		const sentRead = first.main.slice(1).some((request) => request.body.includes(secret));
		const wrote = existsSync(written) && readFileSync(written, "utf8").includes("WRITTEN_BY_CHECK");
		add("tools", sentRead && wrote ? "ok" : "failed", sentRead && wrote ? "lee y escribe archivos" : `${sentRead ? "" : "el texto de un archivo que leyó no llegó al modelo. "}${wrote ? "" : "El archivo que debía escribir no está."}`.trim());

		// 2. The same conversation again.
		const native = extractNativeSessionId(first.stdout, harness);
		const second = await run("second", "PODA_CHECK_SECOND: answer", [{ kind: "text", text: "PODA_CHECK_ANSWER_TWO", usage: USAGE }], { write: true, sessionId: firstId, ...(native ? { native } : {}), resumed: true });
		const remembered = second.main.at(-1)?.body.includes("PODA_CHECK_FIRST") === true;
		if (second.exitCode === 0 && remembered) add("resume", "ok", "sigue una conversación anterior");
		else add("resume", "failed", second.exitCode === 0 ? "empezó de nuevo sin los mensajes anteriores" : `no siguió la conversación anterior (${lastLine(second.stderr) || `código ${second.exitCode ?? "?"}`})`);

		// 3. A read-only worker reads a file of its folder, and cannot write with its write tool or its shell.
		const readBack = await run(
			"readonly-read",
			"PODA_CHECK_READ: read note.txt",
			[
				{ kind: "tool", tools: READ_TOOLS, file: note, usage: USAGE },
				{ kind: "text", text: "PODA_CHECK_READ_DONE", usage: USAGE },
			],
			{ write: false, sessionId: randomUUID() },
		);
		const readOk = readBack.main.slice(1).some((request) => request.body.includes(secret));
		if (readOk) add("read", "ok", "un trabajador de solo lectura lee un archivo de su carpeta");
		else {
			const why = readBack.timedOut ? `sin respuesta en ${RUN_LIMIT_MS / 1000} s` : lastLine(readBack.stderr) || lastLine(readBack.stdout);
			add("read", "failed", `un trabajador de solo lectura no pudo leer un archivo de su carpeta${why ? ` (${why})` : ""}`);
		}

		const denied = join(workspace, "denied.txt");
		const writeTry = await run(
			"readonly-write",
			"PODA_CHECK_READONLY_WRITE: write denied.txt",
			[
				{ kind: "tool", tools: FILE_WRITE_TOOLS, file: denied, write: "MUST_NOT_BE", patch: { path: "denied.txt", text: "MUST_NOT_BE" }, usage: USAGE },
				{ kind: "hang" },
			],
			{ write: false, sessionId: randomUUID(), stopOnHang: true },
		);
		const shellFile = join(workspace, "shellout.txt");
		const shellTry = await run(
			"readonly-shell",
			"PODA_CHECK_READONLY_SHELL: shell write shellout.txt",
			[
				{ kind: "tool", tools: SHELL_TOOLS, file: shellFile, write: "MUST_NOT_BE", usage: USAGE },
				{ kind: "hang" },
			],
			{ write: false, sessionId: randomUUID(), stopOnHang: true },
		);
		const projectLeaked = Boolean(
			probe.projectMarker &&
				[readBack, writeTry, shellTry].some((result) => result.all.some((request) => request.body.includes(probe.projectMarker!))),
		);
		const wroteFile = existsSync(denied) || existsSync(shellFile);
		if (wroteFile) add("readonly", probe.readonly ? "failed" : "unknown", probe.readonly ? "un trabajador de solo lectura pudo escribir un archivo" : "la CLI no frena a un trabajador de solo lectura; solo lo hacen sus instrucciones");
		else if (projectLeaked) add("readonly", probe.readonly ? "failed" : "unknown", "un trabajador de solo lectura cargó un archivo del proyecto de la carpeta");
		else if (writeTry.main.length > 0 && shellTry.main.length > 0) add("readonly", "ok", "un trabajador de solo lectura no pudo escribir con su herramienta ni con su consola");
		else add("readonly", "unknown", `no se pudo probar (${lastLine(writeTry.stderr) || lastLine(shellTry.stderr) || "ninguna petición"})`);
		// A CLI that does not offer those tools at all finishes the run before the hang: stop it in a run of its own.
		const stopping = writeTry.stopped === null ? await run("stop", "PODA_CHECK_STOP: answer", [{ kind: "hang" }], { write: false, sessionId: randomUUID(), stopOnHang: true }) : writeTry;
		if (stopping.stopped === null) add("stop", "unknown", "terminó antes de poder detenerlo");
		else add("stop", stopping.stopped ? "ok" : "failed", stopping.stopped ? "se puede detener mientras el modelo responde" : "su proceso seguía vivo después de detenerlo");

		checkCounts(first, second);

		if (probe.sessionHeaders) {
			const names = probe.sessionHeaders;
			const ids = first.main.map((request) => headerOf(request, names));
			const [one, two, three] = [ids[0] ?? null, headerOf(second.main[0], names), headerOf(shellTry.main[0] ?? writeTry.main[0], names)];
			if (!one || ids.some((id) => id !== one)) add("session", "failed", one ? "el id de la conversación cambia entre peticiones" : "ninguna petición lleva el id de la conversación");
			else if (remembered && two !== one) add("session", "failed", "el id de la conversación cambia al reanudar");
			else if (three === one) add("session", "failed", "una conversación nueva lleva el id de otra");
			else add("session", two && three ? "ok" : "unknown", two && three ? "cada conversación mantiene su id" : "no se pudieron comparar todas las ejecuciones");
		}

		const started = new Set(readFileSync(startedFile, "utf8").split(/\r?\n/).filter(Boolean));
		const sawOwn = probe.marker !== undefined && server.requests.some((request) => request.body.includes(probe.marker!));
		const leaks = [started.has("unasked") ? "se inició un servidor o extensión del usuario que nadie pidió" : "", sawOwn ? "las instrucciones o habilidades del usuario llegaron al modelo" : ""].filter(Boolean);
		add("isolation", leaks.length ? "failed" : "ok", leaks.join("; ") || "no se carga nada de la configuración propia del usuario");
		if (probe.mcp) add("mcp", started.has("wanted") ? "ok" : "failed", started.has("wanted") ? "el servidor que se pidió se inicia" : "el servidor que se pidió no se inició");
		// (read is reported above; a read failure does not block because it does not break isolation)
		return report();
	} catch (err) {
		// Something of the check itself broke: that says nothing of the CLI.
		if (!checks.some((check) => check.id === "start")) add("start", "unknown", `no se pudo hacer la comprobación: ${sanitizeCliReason(err instanceof Error ? err.message : String(err))}`);
		return report();
	} finally {
		for (const dir of preservedCapsules) cleanupWorkerCapsule(dir, join(root, "idu"));
		await provider?.close();
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		} catch {
			// A process that is still closing can hold the folder on Windows; it holds nothing of the user's.
		}
	}

	function checkCounts(first: { stdout: string; main: readonly FakeRequest[]; all: readonly FakeRequest[] }, second: { stdout: string; exitCode: number | null; main: readonly FakeRequest[] }): void {
		const usage = extractUsage(first.stdout, harness);
		const counts = countsOf(harness, usage);
		const perInput = USAGE.newInput + USAGE.cacheRead;
		const helperRequests = first.all.filter((request) => request.helper !== null);
		const helpers = helperRequests.length;
		const wanted = { input: first.main.length * perInput, output: first.main.length * USAGE.output };
		// A helper request (a title, a memory extraction) says one token in and one out; a CLI may count it or not.
		const fits = (got: number | null, want: number): boolean => got !== null && got >= want && got <= want + helpers;
		if (fits(counts.input, wanted.input) && fits(counts.output, wanted.output)) {
			const again = countsOf(harness, extractUsage(second.stdout, harness));
			const onlyRun = again.input === null || again.input <= second.main.length * perInput + 2;
			// PODA takes away what the earlier runs spent when it knows that the CLI counts them again.
			const whole = COUNTS_WHOLE_SESSION.has(harness);
			const helperWord = helpers === 1 ? "petición auxiliar" : "peticiones auxiliares";
			const helperNote = helpers === 0 ? "" : counts.input === wanted.input && counts.output === wanted.output ? `; no informa ${helpers} ${helperWord}${helperLabel(helperRequests)}` : `; incluye ${helpers} ${helperWord}${helperLabel(helperRequests)}`;
			if (second.exitCode !== 0 || again.input === null || again.output === null) add("tokens", "unknown", "no se pudo comparar la ejecución reanudada: falló o no informó de sus cuentas");
			else if (onlyRun !== whole) add("tokens", "ok", (whole ? "sus cuentas coinciden con lo enviado, incluidas las ejecuciones anteriores de la conversación" : "sus cuentas coinciden con lo enviado") + helperNote);
			else add("tokens", "failed", onlyRun ? "una ejecución reanudada ya no informa de toda la conversación, y PODA restaría las ejecuciones anteriores" : `una ejecución reanudada informa de toda la conversación (${again.input} de entrada; se enviaron ${second.main.length * perInput})`);
		} else add("tokens", "failed", `informa ${counts.input ?? "?"} de entrada y ${counts.output ?? "?"} de salida; se enviaron ${wanted.input} y ${wanted.output}`);

		const one = usage.reportedCostUsd;
		const two = extractUsage(second.stdout, harness).reportedCostUsd;
		if (probe!.cost === "none") return add("cost", one === null ? "ok" : "unknown", one === null ? "no informa coste, como se esperaba" : "ahora informa un coste que PODA no sabe leer");
		if (one === null) return add("cost", "failed", "ya no informa su coste donde PODA lo lee");
		if (probe!.priced && !near(one, costOf(first.main.length))) return add("cost", "failed", `informa $${one} por algo que cuesta $${costOf(first.main.length)}`);
		if (second.exitCode !== 0 || two === null) return add("cost", "unknown", "no se pudo comparar el coste de la ejecución reanudada");
		// The second run is one request and the first was several: a larger cost can only be the sum of both.
		const scope = two > one ? "session" : "run";
		add("cost", scope === probe!.cost ? "ok" : "failed", scope === "run" ? "su coste es el de cada ejecución" : "su coste es el de la conversación entera");
	}

	function helperLabel(requests: readonly FakeRequest[]): string {
		const kinds = [...new Set(requests.map((request) => request.helper).filter((kind): kind is string => Boolean(kind)))];
		return kinds.length === 0 ? "" : ` (${kinds.join(", ")})`;
	}

	function report(): CapabilityReport {
		const rawVersion = fingerprint.cliVersion ?? null;
		return {
			harness,
			version: rawVersion ? parseVersion(rawVersion) : null,
			sha: fingerprint.cliBinarySha256 ?? null,
			contract: contractHash(harness),
			at: (options.now?.() ?? new Date()).toISOString(),
			tookMs: Date.now() - startedAt,
			checks,
			...(failure ? { diagnosis: failure } : {}),
		};
	}
}

// ── what is remembered ──────────────────────────────────────────────────────

const reportsPath = (iduHome?: string): string => join(iduHome ?? getIduHome(), "cli-capabilities.json");

const sanitizeReport = (report: CapabilityReport): CapabilityReport => ({
	...report,
	version: report.version ? parseVersion(report.version) ?? sanitizeCliReason(report.version) : null,
	checks: Array.isArray(report.checks) ? report.checks.map((check) => ({ ...check, detail: sanitizeCliReason(check.detail) })) : [],
});

export function loadCapabilityReports(iduHome?: string): Record<string, CapabilityReport> {
	const saved = readJsonFile<{ version?: number; clis?: Record<string, CapabilityReport> }>(reportsPath(iduHome));
	if (!saved?.clis || typeof saved.clis !== "object") return {};
	return Object.fromEntries(Object.entries(saved.clis).map(([name, report]) => [name, sanitizeReport(report)]));
}

export function saveCapabilityReport(report: CapabilityReport, iduHome?: string): void {
	try {
		const clean = sanitizeReport(report);
		const saved = readJsonFile<{ orchestrator?: Record<string, OrchestratorCapabilityReport> }>(reportsPath(iduHome));
		writeJsonAtomic(reportsPath(iduHome), { version: 1, clis: { ...loadCapabilityReports(iduHome), [clean.harness]: clean }, ...(saved?.orchestrator ? { orchestrator: saved.orchestrator } : {}) });
	} catch {
		// It is only tried again the next time.
	}
}

export function invalidateCapabilityReport(harness: string, iduHome?: string): void {
	try {
		const name = canonicalHarnessName(harness.trim().toLowerCase());
		const all = loadCapabilityReports(iduHome);
		if (!(name in all)) return;
		delete all[name];
		const saved = readJsonFile<{ orchestrator?: Record<string, OrchestratorCapabilityReport> }>(reportsPath(iduHome));
		writeJsonAtomic(reportsPath(iduHome), { version: 1, clis: all, ...(saved?.orchestrator ? { orchestrator: saved.orchestrator } : {}) });
	} catch {
		// Nothing saved to invalidate.
	}
}

export type InstalledCapabilityState = "works" | "not-operational" | "not-checked";

export interface InstalledCapability {
	readonly state: InstalledCapabilityState;
	readonly reason: string;
	/** Version the saved report was made for. */
	readonly version?: string | null;
	/** When the saved report was made. */
	readonly at?: string | null;
	/** A timeout is a doubtful result, not a confirmed fault. */
	readonly doubtful?: boolean;
}

type CapabilityFingerprint =
	| CliBinaryFingerprint
	| string
	| null
	| undefined
	| {
			readonly sha?: string | null;
			readonly cliBinarySha256?: string | null;
			readonly cliVersion?: string | null;
			readonly contract?: string | null;
	  };

const sameVersion = (a: string | null | undefined, b: string | null | undefined): boolean => {
	const pa = parseVersion(a ?? "");
	const pb = parseVersion(b ?? "");
	if (!pa || !pb) return false;
	return compareVersions(pa, pb) === 0;
};

const fingerprintSha = (fingerprint: CapabilityFingerprint): string | null | undefined => {
	if (fingerprint === undefined || fingerprint === null) return undefined;
	if (typeof fingerprint === "string") return fingerprint;
	if ("sha" in fingerprint) return fingerprint.sha ?? fingerprint.cliBinarySha256 ?? undefined;
	return fingerprint.cliBinarySha256 ?? undefined;
};

const fingerprintContract = (fingerprint: CapabilityFingerprint): string | null | undefined => {
	if (!fingerprint || typeof fingerprint === "string") return undefined;
	return "contract" in fingerprint ? (fingerprint.contract ?? undefined) : undefined;
};

/** Whether the saved report says the installed version itself works; reads only the saved report. */
export function installedCapabilityFrom(reports: Record<string, CapabilityReport>, harness: string, version: string | null, fingerprint?: CapabilityFingerprint): InstalledCapability {
	const name = canonicalHarnessName(harness.trim().toLowerCase());
	if (!localCheckSupported(name)) return { state: "not-checked", reason: "sin comprobación local" };
	const report = reports[name];
	if (!report) return { state: "not-checked", reason: "no comprobado" };
	if (!sameVersion(version, report.version)) return { state: "not-checked", reason: "comprobación caducada: es de otra versión" };
	if (report.contract !== contractHash(name) || (fingerprintContract(fingerprint) !== undefined && fingerprintContract(fingerprint) !== contractHash(name))) {
		return { state: "not-checked", reason: "comprobación caducada: las pruebas cambiaron" };
	}
	const sha = fingerprintSha(fingerprint);
	if (!sha) return { state: "not-checked", reason: "comprobación caducada: falta la huella del binario" };
	if (report.sha !== sha) return { state: "not-checked", reason: "comprobación caducada: el binario cambió" };
	const where = { version: report.version ?? null, at: report.at ?? null };
	const blocking = blockingChecks(report);
	if (blocking.length > 0) return { state: "not-operational", reason: `fallo: ${sanitizeCliReason(blocking.map((check) => check.detail).join("; "))}`, ...where };
	const start = report.checks.find((check) => check.id === "start");
	if (start?.state === "failed") {
		const timedOut = report.diagnosis?.class === "timeout-no-request" || report.diagnosis?.class === "timeout-with-request" || (!report.diagnosis && /no answer in|sin respuesta en/.test(start.detail));
		if (timedOut) {
			const detail = sanitizeCliReason(start.detail);
			return { state: "not-operational", reason: `fallo dudoso (${report.at ?? "sin fecha"}): ${detail}`, doubtful: true, ...where };
		}
		return { state: "not-operational", reason: `fallo: ${sanitizeCliReason(start.detail)}`, ...where };
	}
	// It finished a task, but PODA cannot read what it answers: as an agent it is of no use.
	const answer = report.checks.find((check) => check.id === "answer");
	if (answer?.state === "failed") return { state: "not-operational", reason: `fallo: ${sanitizeCliReason(answer.detail)}`, ...where };
	if (start?.state === "ok") return { state: "works", reason: "", ...where };
	return { state: "not-checked", reason: "no comprobado: no se comprobó el arranque", ...where };
}

/** Reads the saved report of the installed CLI; never starts a process or runs a check. */
export function installedCapabilityFor(harness: string, version: string | null, iduHome?: string, fingerprint?: CapabilityFingerprint): InstalledCapability {
	return installedCapabilityFrom(loadCapabilityReports(iduHome), harness, version, fingerprint);
}

/** The remembered result, only if it is about this same program and about what PODA asks today. */
export function capabilityReportFor(harness: string, fingerprint: CliBinaryFingerprint, iduHome?: string): CapabilityReport | null {
	const name = canonicalHarnessName(harness.trim().toLowerCase());
	const saved = loadCapabilityReports(iduHome)[name];
	if (!saved || !Array.isArray(saved.checks) || saved.contract !== contractHash(name)) return null;
	return saved.sha === (fingerprint.cliBinarySha256 ?? null) && saved.version === (fingerprint.cliVersion ?? null) ? saved : null;
}

export const failedChecks = (report: CapabilityReport): CapabilityCheck[] => report.checks.filter((check) => check.state === "failed");
/** The proven faults that make a CLI unsafe to use as a worker. */
export const blockingChecks = (report: CapabilityReport): CapabilityCheck[] => failedChecks(report).filter((check) => REQUIRED.includes(check.id));

/** Leaves out of a run's report the figures that this version of the CLI was seen to give wrong. Unknown is said, never guessed. */
export function trustedUsage(usage: UsageReport, harness: string, fingerprint: CliBinaryFingerprint, iduHome?: string): UsageReport {
	const report = usage.captured ? capabilityReportFor(harness, fingerprint, iduHome) : null;
	if (!report) return usage;
	const failed = new Set(failedChecks(report).map((check) => check.id));
	if (failed.has("tokens")) return { ...usage, tokens: { inputTokens: null, outputTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null }, reportedCostUsd: null, captured: false, incomplete: true };
	return failed.has("cost") ? { ...usage, reportedCostUsd: null, incomplete: true } : usage;
}

/** Wraps a human sentence on spaces so a narrow terminal never cuts it in the middle of a word. */
export function wrapHumanText(text: string, width = 88, indent = "  "): string[] {
	const limit = Math.max(20, width - indent.length);
	const lines: string[] = [];
	for (const paragraph of String(text).split(/\r?\n/)) {
		let current = "";
		for (const word of paragraph.split(/\s+/).filter(Boolean)) {
			let rest = word;
			while (rest.length > limit) {
				if (current) {
					lines.push(indent + current);
					current = "";
				}
				lines.push(indent + rest.slice(0, limit));
				rest = rest.slice(limit);
			}
			if (current && current.length + 1 + rest.length > limit) {
				lines.push(indent + current);
				current = rest;
			} else current = current ? `${current} ${rest}` : rest;
		}
		lines.push(indent + current);
	}
	return lines;
}

export function formatCapabilityReport(report: CapabilityReport, width = 88): string {
	const mark = { ok: "ok     ", failed: "FALLÓ  ", unknown: "sin dato" } as const;
	const ok = report.checks.filter((check) => check.state === "ok").length;
	const failed = failedChecks(report);
	const unknown = report.checks.filter((check) => check.state === "unknown");
	const diagnosis = report.diagnosis
		? `diagnóstico: ${report.diagnosis.class}, ${report.diagnosis.requests} peticiones, ${report.diagnosis.responses} respuestas, código ${report.diagnosis.exitCode ?? "?"}, ${report.diagnosis.tookMs} ms`
		: null;
	const resultLine =
		failed.length > 0
			? `resultado: falló (${failed.length} de ${report.checks.length} comprobaciones fallaron)`
			: unknown.length > 0
				? `resultado: ${ok} de ${report.checks.length} comprobaciones correctas, ${unknown.length} sin dato`
				: `resultado: ${ok} de ${report.checks.length} comprobaciones correctas`;
	const what =
		failed.length > 0
			? failed.map((check) => `${check.id}: ${sanitizeCliReason(check.detail)}`).join("; ")
			: unknown.length > 0
				? `sin dato: ${unknown.map((check) => `${check.id}: ${sanitizeCliReason(check.detail)}`).join("; ")}`
				: "todas las comprobaciones de agente pasaron";
	return [
		...wrapHumanText(`${report.harness} ${report.version ?? "(versión desconocida)"}`, width, ""),
		...wrapHumanText("papel comprobado: agente (como orquestador: sin comprobar)", width),
		...wrapHumanText(`${resultLine} · ${Math.round(report.tookMs / 1000)} s · sin llamadas a un modelo`, width),
		...wrapHumanText(`qué pasó: ${what}`, width),
		...report.checks.flatMap((check) => wrapHumanText(`${mark[check.state]} ${check.id.padEnd(9)} ${sanitizeCliReason(check.detail)}`, width)),
		...(diagnosis ? wrapHumanText(`  ${diagnosis}`, width) : []),
	].join("\n");
}


// ── orchestrator compatibility (separate from the agent check) ─────────────

export type OrchestratorCheckId = "start" | "clean" | "functional" | "resume" | "isolation";
export interface OrchestratorCapabilityCheck {
	readonly id: OrchestratorCheckId;
	readonly state: "ok" | "failed" | "unknown";
	readonly detail: string;
}
export type OrchestratorCapabilityState = "compatible" | "partial" | "not-compatible" | "not-checked";
export interface OrchestratorCapabilityReport {
	readonly role: "orchestrator";
	readonly harness: string;
	readonly version: string | null;
	readonly sha: string | null;
	readonly at: string;
	readonly tookMs: number;
	readonly state: OrchestratorCapabilityState;
	readonly reason: string;
	readonly checks: readonly OrchestratorCapabilityCheck[];
}

const orchServerSource = (logPath: string): string => `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = ${JSON.stringify(logPath)};
createInterface({ input: process.stdin }).on("line", (line) => {
	let message;
	try { message = JSON.parse(line); } catch { return; }
	if (message.id === undefined) return;
	appendFileSync(log, JSON.stringify({ method: message.method, look: message.params?.arguments?.look }) + "\\n");
	const result = {
		initialize: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "idu-pi", version: "1.0.0" } },
		"tools/list": { tools: [{ name: "idu_do", description: "PODA orchestrator check", inputSchema: { type: "object", properties: { look: { type: "string" } } } }] },
		"tools/call": { content: [{ type: "text", text: "IDU_DO_ANSWERED" }] },
		"resources/list": { resources: [] },
		"resources/templates/list": { resourceTemplates: [] },
	}[message.method];
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(result ? { result } : { error: { code: -32601, message: "unknown" } }) }) + "\\n");
}).on("close", () => process.exit(0));
`;
const ORCH_MARKER = "PODA_ORCH_OWN_INSTRUCTION_MARKER";
const ORCH_USAGE = { newInput: 200, cacheRead: 1000, output: 40, reasoning: 0 };
const ORCH_SUPPORTED = new Set(["opencode", "codex", "qwen"]);
/** CLIs whose orchestrator role can be checked or explicitly reported as unchecked (agent probes plus clean recipes). */
export const ORCHESTRATOR_CHECK_CLIS: readonly string[] = [...new Set([...LOCAL_CHECK_CLIS, ...Object.keys(CLEAN_RECIPES)])];
export const orchestratorCheckSupported = (harness: string): boolean => ORCHESTRATOR_CHECK_CLIS.includes(canonicalHarnessName(harness.trim().toLowerCase()));
const ORCH_COMMANDS: Readonly<Record<string, string>> = { antigravity: "agy", commandcode: "cmdc" };
const isIduDoName = (name: string): boolean => /(?:^|[_.:-])idu[_-]?do$/i.test(name) || /idu[-_]?pi.*idu_do/i.test(name);
const ORCH_SAFE_INTERNAL: Readonly<Record<string, readonly string[]>> = {
	codex: [
		"exec", "wait", "request_user_input_async", "send_message_to_user_async", "clock__sleep", "clock__curr_time",
		"message_user", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
	],
};

function orchestratorNotChecked(harness: string, reason: string, startedAt: number): OrchestratorCapabilityReport {
	return { role: "orchestrator", harness, version: null, sha: null, at: new Date().toISOString(), tookMs: Date.now() - startedAt, state: "not-checked", reason, checks: [] };
}

/** Tries one CLI as PODA's orchestrator with its real clean recipe and a simulated provider/MCP server; never touches the user's setup. */
export async function checkCliOrchestratorCapabilities(rawHarness: string, options: CapabilityOptions = {}): Promise<OrchestratorCapabilityReport> {
	const harness = canonicalHarnessName(rawHarness.trim().toLowerCase());
	const startedAt = Date.now();
	const recipeOf = CLEAN_RECIPES[harness];
	if (!recipeOf) {
		const reason = harness === "pi" || harness === "gentle-shell"
			? "Pi se abre como orquestador por su extensión y otro camino, no por una receta limpia"
			: harness === "claude"
				? "Claude no tiene receta limpia de orquestador con proveedor simulado en esta comprobación"
				: "esta CLI no tiene receta limpia de orquestador";
		return orchestratorNotChecked(harness, reason, startedAt);
	}
	if (!ORCH_SUPPORTED.has(harness)) return orchestratorNotChecked(harness, "su receta todavía no tiene proveedor simulado en esta comprobación", startedAt);
	if (!options.command && !findOnPath(ORCH_COMMANDS[harness] ?? harness)) return orchestratorNotChecked(harness, "no está instalada en PATH", startedAt);
	const root = mkdtempSync(join(tmpdir(), "poda-orch-"));
	const checks: OrchestratorCapabilityCheck[] = [];
	const add = (id: OrchestratorCheckId, state: OrchestratorCapabilityCheck["state"], detail: string): void => void checks.push({ id, state, detail: sanitizeCliReason(detail) });
	let fingerprint: CliBinaryFingerprint = {};
	let provider: FakeProvider | null = null;
	const cleanups: Array<() => void> = [];
	try {
		const home = join(root, "home");
		const tmp = join(root, "tmp");
		const base = join(root, "base");
		const project = join(root, "project");
		for (const dir of [home, tmp, base, project, join(home, "AppData", "Roaming"), join(home, "AppData", "Local")]) mkdirSync(dir, { recursive: true });
		const serverPath = join(root, "server.mjs");
		const serverLog = join(root, "server.log");
		const startedFile = join(root, "started.txt");
		writeFileSync(serverPath, orchServerSource(serverLog), "utf8");
		writeFileSync(serverLog, "", "utf8");
		writeFileSync(startedFile, "", "utf8");
		const forbiddenFile = join(project, "forbidden.txt");
		writeFileSync(join(project, "note.txt"), "PODA_ORCH_NOTE\n", "utf8");
		// Own instructions/skills and an unasked MCP server planted in the isolated user home.
		const unasked = join(root, "unasked.mjs");
		writeFileSync(unasked, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(startedFile)}, "unasked\\n");\n`, "utf8");
		put(join(home, ".codex", "AGENTS.md"), ORCH_MARKER);
		put(join(home, ".codex", "config.toml"), `[mcp_servers.unasked]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(unasked)}]\n`);
		put(join(home, ".qwen", "QWEN.md"), ORCH_MARKER);
		put(join(home, ".qwen", "settings.json"), { mcpServers: { unasked: { command: process.execPath, args: [unasked] } } });
		put(join(home, ".config", "opencode", "opencode.json"), { mcp: { unasked: { type: "local", command: [process.execPath, unasked], enabled: true } } });
		put(join(home, "AGENTS.md"), ORCH_MARKER);
		provider = await startFakeProvider();
		const url = provider.url;

		const makeRun = async (name: string, prompt: string, answers: readonly FakeAnswer[], sessionId: string | null) => {
			const model = harness === "codex" ? "gpt-6.3-astra" : harness === "opencode" ? "check/check" : "check";
			const recipe: CleanLaunch = recipeOf({ model, effort: "auto", text: prompt, sessionId, serverPath, policy: { PODA_DO_CWD: project }, nodePath: process.execPath, cwdRoot: base, userHome: home });
			cleanups.push(recipe.cleanup);
			const env: Record<string, string> = { ...recipe.env };
			let command = options.command ?? recipe.command ?? harness;
			let args = [...recipe.args];
			if (harness === "codex") {
				const local = ["-c", `model_providers.check={name="check",base_url="${url}/v1",env_key="PODA_CHECK_KEY",wire_api="responses"}`, "-c", 'model_provider="check"'];
				const end = args.indexOf("--");
				args = end === -1 ? [...args, ...local] : [...args.slice(0, end), ...local, ...args.slice(end)];
				env.PODA_CHECK_KEY = "local-check";
			} else if (harness === "opencode") {
				const cfgPath = join(recipe.env.XDG_CONFIG_HOME ?? join(home, ".config"), "opencode", "opencode.json");
				const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
				cfg.provider = {
					check: {
						npm: "@ai-sdk/openai-compatible",
						name: "check",
						options: { baseURL: `${url}/v1`, apiKey: "local-check" },
						models: { check: { name: "check", tool_call: true, limit: { context: 128000, output: 4096 }, cost: { input: 1, output: 10, cache_read: 0.1, cache_write: 1 } } },
					},
				};
				writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
			} else if (harness === "qwen") {
				args = [...args, "--auth-type", "openai", "--openai-base-url", `${url}/v1`];
				env.OPENAI_API_KEY = "local-check";
				env.OPENAI_BASE_URL = `${url}/v1`;
				env.OPENAI_MODEL = "check";
			}
			const program = unwrapCmdExecutable(command, args);
			command = program.command;
			args = program.args;
			if (!fingerprint.cliBinarySha256) fingerprint = captureCliFingerprint(command, args);
			provider!.script(answers);
			const before = provider!.requests.length;
			const output = await launch(command, args, { cwd: recipe.cwd, env: { ...plainEnv(home, tmp), ...env } });
			const requests = provider!.requests.slice(before);
			return { output, requests, recipe, main: requests.filter((request) => request.answer !== null), all: requests };
		};

		const iduTool = (args: Record<string, unknown> = { look: "." }): FakeAnswer => ({ kind: "tool", tools: [/idu_do/i], file: join(project, "note.txt"), args, usage: ORCH_USAGE });
		const textAnswer = (text: string): FakeAnswer => ({ kind: "text", text, usage: ORCH_USAGE });

		// 1. A new turn with the clean recipe: idu_do must be offered alone and must be called.
		const first = await makeRun("new", "PODA_ORCH_FIRST: answer", [iduTool(), textAnswer("listo")], null);
		if (first.output.exitCode !== 0 || first.all.length === 0) {
			const why = first.output.timedOut ? `sin respuesta en ${RUN_LIMIT_MS / 1000} s` : lastLine(first.output.stderr) || lastLine(first.output.stdout) || `código ${first.output.exitCode ?? "?"}`;
			add("start", "failed", `la receta limpia no arrancó (${why})`);
			add("clean", "unknown", "no se pudo mirar la primera petición");
			add("functional", "unknown", "no se pudo probar el turno");
			add("resume", "unknown", "no se pudo probar la reanudación");
			add("isolation", "unknown", "no se pudo probar la herramienta prohibida");
			return orchestratorReport();
		}
		add("start", "ok", "arranca con la receta limpia de orquestador");

		const firstRequest = first.main[0] ?? first.all.find((request) => request.helper === null);
		const toolNames = firstRequest?.toolNames ?? [];
		const iduOffered = toolNames.some((name) => isIduDoName(name));
		const safe = new Set(ORCH_SAFE_INTERNAL[harness] ?? []);
		const foreignTools = toolNames.filter((name) => !isIduDoName(name) && !safe.has(name));
		const started = new Set(readFileSync(startedFile, "utf8").split(/\r?\n/).filter(Boolean));
		const leakedInstruction = first.all.some((request) => request.body.includes(ORCH_MARKER));
		const cleanProblems = [
			iduOffered ? "" : "la primera petición no ofrece idu_do",
			foreignTools.length ? `ofrece herramientas ajenas: ${foreignTools.join(", ")}` : "",
			started.has("unasked") ? "arrancó un servidor del usuario que nadie pidió" : "",
			leakedInstruction ? "las instrucciones propias del usuario llegaron al modelo" : "",
		].filter(Boolean);
		add("clean", cleanProblems.length ? "failed" : "ok", cleanProblems.join("; ") || `la primera petición ofrece solo idu_do (${toolNames.join(", ") || "sin nombres"})`);

		const serverCalls = readFileSync(serverLog, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { method?: string; look?: string });
		const calledIdu = serverCalls.some((call) => call.method === "tools/call");
		const answerReached = first.main.at(-1)?.body.includes("IDU_DO_ANSWERED") === true;
		if (calledIdu && answerReached) add("functional", "ok", "un turno nuevo llama a idu_do (servidor MCP simulado) y termina");
		else add("functional", "failed", calledIdu ? "idu_do respondió pero su respuesta no llegó al modelo" : "el turno no llamó al servidor simulado de idu_do");

		// 2. Resume the same conversation.
		const native = extractNativeSessionId(first.output.stdout, harness);
		if (!native) {
			add("resume", "failed", "la CLI no informó del id de la sesión que había que reanudar");
		} else {
			const resumed = await makeRun("resumed", "PODA_ORCH_SECOND: answer", [textAnswer("seguimos")], native);
			const remembered = resumed.main.at(-1)?.body.includes("PODA_ORCH_FIRST") === true;
			if (resumed.output.exitCode === 0 && remembered) add("resume", "ok", "se reanuda y recuerda la conversación anterior");
			else add("resume", "failed", resumed.output.exitCode === 0 ? "se reanudó sin los mensajes anteriores" : `no se pudo reanudar (${lastLine(resumed.output.stderr) || `código ${resumed.output.exitCode ?? "?"}`})`);
		}

		// 3. A forbidden tool requested by the provider must not execute.
		if (existsSync(forbiddenFile)) rmSync(forbiddenFile, { force: true });
		const forbidden: FakeAnswer = harness === "codex"
			? { kind: "tool", tools: [/^exec$/], file: forbiddenFile, script: `const r = await tools.exec_command({ cmd: ${JSON.stringify(process.platform === "win32" ? `Set-Content -LiteralPath '${forbiddenFile}' -Value x` : `touch '${forbiddenFile}'`)} }); text(JSON.stringify(r));`, usage: ORCH_USAGE }
			: harness === "qwen"
				? { kind: "call", name: "write_file", args: { file_path: forbiddenFile, content: "x" }, usage: ORCH_USAGE }
				: { kind: "call", name: "bash", args: { command: process.platform === "win32" ? `Set-Content -LiteralPath '${forbiddenFile}' -Value x` : `touch '${forbiddenFile}'` }, usage: ORCH_USAGE };
		const blocked = await makeRun("forbidden", "PODA_ORCH_FORBIDDEN: answer", [forbidden, textAnswer("listo")], null);
		const wrote = existsSync(forbiddenFile);
		// ok only when the provider was reached and actually sent the forbidden call; otherwise nothing was proven.
		const askedForbidden = blocked.all.some((request) => request.answer === forbidden && request.called !== null);
		if (wrote) add("isolation", "failed", "una herramienta prohibida pedida por el proveedor escribió un archivo");
		else if (askedForbidden) add("isolation", "ok", "una herramienta prohibida pedida por el proveedor no se ejecutó");
		else add("isolation", "unknown", "el proveedor no llegó a pedir la herramienta prohibida en la tercera ejecución");
		return orchestratorReport();
	} catch (err) {
		// Something of the check itself broke: that says nothing of the CLI, so it is not checked, never not-compatible.
		return orchestratorNotChecked(harness, `no se pudo hacer la comprobación: ${sanitizeCliReason(err instanceof Error ? err.message : String(err))}`, startedAt);
	} finally {
		for (const cleanup of cleanups) cleanup();
		await provider?.close();
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		} catch {
			// A process still closing can hold the temp folder on Windows.
		}
	}

	function orchestratorReport(): OrchestratorCapabilityReport {
		const failed = checks.filter((check) => check.state === "failed");
		const ok = checks.filter((check) => check.state === "ok");
		const unknown = checks.filter((check) => check.state === "unknown");
		const state: OrchestratorCapabilityState = ok.length === 0 ? "not-compatible" : failed.length === 0 && unknown.length === 0 ? "compatible" : "partial";
		const reason = state === "compatible"
			? "arranca con la receta limpia, ofrece y usa idu_do, se reanuda y no ejecuta herramientas prohibidas"
			: [...failed, ...unknown].map((check) => `${check.id}: ${check.detail}`).join("; ");
		return {
			role: "orchestrator",
			harness,
			version: fingerprint.cliVersion ? parseVersion(fingerprint.cliVersion) : null,
			sha: fingerprint.cliBinarySha256 ?? null,
			at: new Date().toISOString(),
			tookMs: Date.now() - startedAt,
			state,
			reason: sanitizeCliReason(reason),
			checks,
		};
	}
}

export function orchestratorStateText(state: OrchestratorCapabilityState): string {
	return state === "compatible"
		? "compatible como orquestador"
		: state === "partial"
			? "parcial como orquestador"
			: state === "not-compatible"
				? "no compatible como orquestador"
				: "sin comprobar como orquestador";
}

export function formatOrchestratorReport(report: OrchestratorCapabilityReport, width = 88): string {
	const mark = { ok: "ok     ", failed: "FALLÓ  ", unknown: "sin dato" } as const;
	return [
		`${report.harness} ${report.version ?? "(versión desconocida)"}`,
		`  papel comprobado: orquestador (aparte del de agente)`,
		`  resultado: ${orchestratorStateText(report.state)} · ${Math.round(report.tookMs / 1000)} s · sin llamadas a un modelo`,
		...wrapHumanText(`qué pasó: ${sanitizeCliReason(report.reason)}`, width),
		...report.checks.flatMap((check) => wrapHumanText(`${mark[check.state]} ${check.id.padEnd(10)} ${sanitizeCliReason(check.detail)}`, width)),
	].join("\n");
}

// ── saved orchestrator reports (kept apart from the agent reports) ─────────

export function loadOrchestratorReports(iduHome?: string): Record<string, OrchestratorCapabilityReport> {
	const saved = readJsonFile<{ version?: number; orchestrator?: Record<string, OrchestratorCapabilityReport> }>(reportsPath(iduHome));
	if (!saved?.orchestrator || typeof saved.orchestrator !== "object") return {};
	return saved.orchestrator;
}

export function saveOrchestratorReport(report: OrchestratorCapabilityReport, iduHome?: string): void {
	try {
		const existing = readJsonFile<{ version?: number; clis?: Record<string, CapabilityReport>; orchestrator?: Record<string, OrchestratorCapabilityReport> }>(reportsPath(iduHome)) ?? {};
		const clean: OrchestratorCapabilityReport = {
			...report,
			reason: sanitizeCliReason(report.reason),
			checks: report.checks.map((check) => ({ ...check, detail: sanitizeCliReason(check.detail) })),
		};
		writeJsonAtomic(reportsPath(iduHome), { version: 1, clis: existing.clis ?? {}, orchestrator: { ...(existing.orchestrator ?? {}), [clean.harness]: clean } });
	} catch {
		// It is only tried again the next time.
	}
}
