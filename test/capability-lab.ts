/**
 * A project, a home with MCP servers written here and an orchestrator that calls `idu_do` in it: for the tests of what PODA does with a
 * need. No agent or provider runs and nothing is fetched. The servers are offered as in production: only those that can start.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { listWorkerMcpOffer, resolveWorkerMcpLaunch } from "../src/worker-capsule.js";
import type { ArmarioRecord } from "../src/poda/terminal/armario.js";
import type { PodaAgentInfo, PodaAgentPort } from "../src/poda/terminal/agents.js";
import { callDelegateTool, stopAllRuns, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaCapabilityUse, PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import type { PublicFetch } from "../src/poda/terminal/github-public.js";
import { filePodaTaskStore, type PodaTaskStore } from "../src/poda/terminal/task-recovery.js";
import { applySources, readSources, type SourceReading } from "../src/poda/terminal/task-sources.js";

export interface FakeTool {
	readonly name: string;
	readonly description: string;
	readonly reads: boolean;
	/** What it takes, as a server declares it. */
	readonly fields?: Readonly<Record<string, unknown>>;
	readonly required?: readonly string[];
	/** The answer to a call whose arguments hold the word. */
	readonly answers?: Readonly<Record<string, string>>;
	readonly otherwise?: string;
	/** It answers with an error, or ends without answering. */
	readonly fails?: "error" | "crash";
}

const SERVER = `
const { appendFileSync } = require("node:fs");
const tools = JSON.parse(process.env.FAKE_TOOLS);
let buffer = "";
process.stdin.setEncoding("utf8");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let at;
	while ((at = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: "object", properties: t.fields ?? {}, required: t.required ?? [] }, annotations: { readOnlyHint: t.reads } })) } });
		else if (m.method === "tools/call") {
			const tool = tools.find((t) => t.name === m.params.name);
			const asked = JSON.stringify(m.params.arguments ?? {});
			appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: tool.name, arguments: m.params.arguments }) + "\\n");
			if (tool.fails === "crash") process.exit(1);
			const found = Object.entries(tool.answers ?? {}).find(([word]) => asked.includes(word));
			send({ id: m.id, result: { content: [{ type: "text", text: found ? found[1] : (tool.otherwise ?? "nothing") }], ...(tool.fails === "error" ? { isError: true } : {}) } });
		}
	}
});
process.stdin.on("end", () => process.exit(0));
`;

export const CONTEXT7: readonly FakeTool[] = [
	{ name: "query-docs", description: "Retrieves up-to-date documentation and code examples for a library", reads: true, answers: { engram: "Engram v3.7.0 changelog\nEngram v3.6.2 changelog\nmem_save: saves an observation." }, otherwise: "No documentation matches the query." },
];
const string = { type: "string" };
/** The names and fields of the public GitHub server, as far as known: not checked against a real one. */
export const GITHUB: readonly FakeTool[] = [
	{ name: "get_file_contents", description: "Get the contents of a file from a GitHub repository", reads: true, fields: { owner: string, repo: string, path: string, ref: string }, required: ["owner", "repo"], answers: { "plugin/pi/index.ts": "// plugin/pi/index.ts at v3.9.0", "colors.json": "{\"background\":\"#282a36\"}" }, otherwise: "Not Found" },
	{ name: "pull_request_read", description: "Get the details of a pull request in a GitHub repository", reads: true, fields: { method: { type: "string", enum: ["get", "get_diff"] }, owner: string, repo: string, pullNumber: { type: "number" } }, required: ["method", "owner", "repo", "pullNumber"], answers: { "2628": "PR 2628: merged", "2629": "PR 2629: open" } },
	{ name: "get_latest_release", description: "Get the latest release", reads: true, fields: { owner: string, repo: string }, required: ["owner", "repo"], otherwise: "v3.9.0" },
	{ name: "create_issue", description: "Open an issue", reads: false, fields: { owner: string, repo: string } },
];
export const PLAYWRIGHT: readonly FakeTool[] = [
	{ name: "browser_navigate", description: "Navigate to a URL", reads: false },
	{ name: "browser_snapshot", description: "Capture accessibility snapshot of the current page", reads: true },
];
export const CODEGRAPH: readonly FakeTool[] = [{ name: "codegraph_explore", description: "Explore the symbols of the indexed project", reads: true, otherwise: "symbol app" }];
export const USUAL = { codegraph: CODEGRAPH, context7: CONTEXT7, playwright: PLAYWRIGHT };

export const AGENTS: readonly PodaAgentInfo[] = [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }];

/** Public GitHub, by address: what it answers, or a status with its headers. Anything else is a 404, as there. */
export type FakeWeb = Readonly<Record<string, unknown>>;
export const answer = (status: number, headers: Readonly<Record<string, string>> = {}, body = ""): { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string } => ({ status, headers, body });
const ENGRAM_API = "https://api.github.com/repos/gentle/engram";
const pull = (number: number, title: string, merged: boolean) => ({ number, title, state: merged ? "closed" : "open", merged_at: merged ? "2026-12-01T00:00:00Z" : null, updated_at: "2026-12-02T00:00:00Z", user: { login: "ana" }, body: `Cuerpo del PR ${number}`, commits: 2, changed_files: 3, additions: 10, deletions: 4, head: { label: "ana:rama" }, base: { label: "gentle:main" } });
export const ENGRAM_WEB: FakeWeb = {
	[`${ENGRAM_API}/contents/`]: [{ name: "README.md", type: "file", size: 30 }, { name: "plugin", type: "dir" }],
	[`${ENGRAM_API}/contents/plugin/pi?ref=main`]: [{ name: "index.ts", type: "file", size: 60 }, { name: "test", type: "dir" }],
	"https://raw.githubusercontent.com/gentle/engram/HEAD/README.md": "# Engram\nMemoria persistente.\n",
	"https://raw.githubusercontent.com/gentle/engram/v3.9.0/plugin/pi/index.ts": Array.from({ length: 40 }, (_, at) => (at === 11 ? "export function register(pi) {}" : `// línea ${at + 1}`)).join("\n"),
	[`${ENGRAM_API}/pulls/2628`]: pull(2628, "Memoria por proyecto", true),
	[`${ENGRAM_API}/pulls/2629`]: pull(2629, "Búsqueda más rápida", false),
	[`${ENGRAM_API}/pulls?state=all&sort=updated&direction=desc&per_page=20`]: [pull(2629, "Búsqueda más rápida", false), pull(2628, "Memoria por proyecto", true)],
	[`${ENGRAM_API}/releases/latest`]: { tag_name: "v3.9.0", published_at: "2026-12-03T00:00:00Z", body: "- Complemento de Pi renovado" },
	[`${ENGRAM_API}/releases?per_page=10`]: [{ tag_name: "v3.9.0", published_at: "2026-12-03T00:00:00Z", body: "- Complemento de Pi renovado" }, { tag_name: "v3.8.0", published_at: "2026-11-03T00:00:00Z", body: "- Otra" }],
	[`${ENGRAM_API}/tags?per_page=50`]: [{ name: "v3.9.0", commit: { sha: "abcdef1234567" } }],
	[`${ENGRAM_API}/issues/7`]: { number: 7, title: "No guarda", state: "open", updated_at: "2026-12-02T00:00:00Z", user: { login: "leo" }, body: "Falla", comments: 1 },
	[`${ENGRAM_API}/issues/7/comments?per_page=20`]: [{ user: { login: "ana" }, created_at: "2026-12-02T00:00:00Z", body: "Arreglado en 3.9.0" }],
	[`${ENGRAM_API}/compare/v3.8.0...v3.9.0`]: { status: "ahead", total_commits: 1, commits: [{ sha: "abcdef1234567", commit: { message: "feat: pi\n\ndetalle", author: { name: "ana", date: "2026-12-01T00:00:00Z" } } }], files: [{ filename: "plugin/pi/index.ts", status: "modified", additions: 3, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" }] },
	[`${ENGRAM_API}/commits?per_page=30`]: [{ sha: "abcdef1234567", commit: { message: "feat: pi", author: { date: "2026-12-01T00:00:00Z" } } }],
	"https://raw.githubusercontent.com/dracula/dracula-theme/HEAD/colors.json": "{\"background\":\"#282a36\"}",
	"https://raw.githubusercontent.com/borgbackup/borg/HEAD/colors.json": "{\"background\":\"#000200\"}",
};

export interface Said {
	readonly text: string;
	readonly error: boolean;
	readonly ms: number;
}

export interface Scene {
	readonly project: string;
	readonly root: string;
	readonly options: DelegateToolOptions;
	readonly say: (args: Record<string, unknown>) => Promise<Said>;
	/** What was written to learn from. */
	readonly records: PodaDelegationRecord[];
	readonly uses: () => readonly PodaCapabilityUse[];
	/** What the servers were really sent. */
	readonly sent: () => readonly { readonly tool: string; readonly arguments: Readonly<Record<string, unknown>> }[];
	/** The same project and task in another turn, or with another orchestrator. */
	readonly nextTurn: (parent: string) => Scene;
	/** The user writes: the task keeps it and what it grants, as the screen of PODA does. `ask` is left for the user to choose. */
	readonly user: (message: string, pasted?: readonly string[]) => SourceReading;
	/** The user starts something else. */
	readonly newTask: (message: string) => Scene;
	/** What public GitHub was asked, in order, with the names of the headers. */
	readonly requests: { readonly url: string; readonly headers: Readonly<Record<string, string>> }[];
	readonly tasks: PodaTaskStore;
}

/** A server: its tools, an address, or one that the user turned off. */
export type FakeServer = readonly FakeTool[] | string | null;

export function scene(t: TestContext, servers: Readonly<Record<string, FakeServer>>, given: { readonly history?: readonly ArmarioRecord[]; readonly cli?: string; readonly agents?: readonly PodaAgentInfo[]; readonly user?: string; readonly web?: FakeWeb; readonly fetcher?: PublicFetch } = {}): Scene {
	const root = mkdtempSync(join(tmpdir(), "poda-capability-"));
	const home = join(root, "home");
	const project = join(root, "project");
	for (const dir of [join(home, ".pi", "agent"), join(root, "idu"), join(project, ".codegraph"), join(project, "src")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(project, "src", "app.ts"), "export function app() {}\n");
	const script = join(root, "fake-mcp.cjs");
	const log = join(root, "sent.jsonl");
	writeFileSync(script, SERVER);
	const started = (tools: readonly FakeTool[]) => ({ command: process.execPath, args: [script], env: { FAKE_TOOLS: JSON.stringify(tools), FAKE_LOG: log } });
	const mcpServers = Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, typeof entry === "string" ? { url: entry } : entry === null ? { ...started([]), disabled: true } : started(entry)]));
	writeFileSync(join(home, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers }));
	const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, IDU_HOME: process.env.IDU_HOME };
	Object.assign(process.env, { HOME: home, USERPROFILE: home, IDU_HOME: join(root, "idu") });
	// The names come from the user's configuration, read by PODA's own functions.
	const offer = listWorkerMcpOffer("pi", { homeDir: home });
	const port: PodaAgentPort = {
		list: () => given.agents ?? AGENTS,
		offer: () => offer,
		brokerable: () => offer.filter((name) => resolveWorkerMcpLaunch("pi", name) !== null),
		skills: () => [],
		send: () => {
			throw new Error("no agent may start here");
		},
	};
	const records: PodaDelegationRecord[] = [];
	const turns: DelegateToolOptions[] = [];
	const tasks = filePodaTaskStore(project, { root: join(root, "mem") });
	const requests: { readonly url: string; readonly headers: Readonly<Record<string, string>> }[] = [];
	const web: PublicFetch = async (url, init) => {
		requests.push({ url, headers: init.headers });
		if (given.fetcher) return given.fetcher(url, init);
		const found = given.web![url];
		if (found === undefined) return new Response("{}", { status: 404 });
		const other = found as Partial<ReturnType<typeof answer>>;
		if (typeof other.status === "number" && other.headers) return new Response(other.body, { status: other.status, headers: other.headers });
		return new Response(typeof found === "string" ? found : JSON.stringify(found));
	};
	const startTask = (message: string): string => tasks.startTask({ brief: message }).task!.id;
	const turn = (parent: string, taskId: string): Scene => {
		const options: DelegateToolOptions = {
			taskId,
			taskStore: tasks,
			...(given.web || given.fetcher ? { publicFetch: web } : {}),
			port,
			workingDir: project,
			clean: true,
			parent,
			...(given.cli ? { cli: given.cli } : {}),
			armario: { history: () => given.history ?? [], record: () => {}, readLog: () => "" },
			ledger: { record: (entry) => void records.push(entry) },
		};
		turns.push(options);
		const grants = (message: string, pasted: readonly string[] = []): SourceReading => {
			const task = tasks.getTask(taskId)!;
			const read = readSources(message, { workingDir: project, authorizations: task.authorizations, pasted });
			applySources(tasks, taskId, read);
			return read;
		};
		return {
			tasks,
			requests,
			user: (message, pasted) => {
				tasks.appendEvent(taskId, "instruction", { text: message });
				return grants(message, pasted);
			},
			newTask: (message) => turn(`${parent}-new`, startTask(message)),
			project,
			root,
			options,
			records,
			uses: () => records.flatMap((entry) => (entry.capability ? [entry.capability] : [])),
			sent: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { tool: string; arguments: Record<string, unknown> }) : []),
			say: async (args) => {
				const from = performance.now();
				const result = await callDelegateTool(args, options);
				return { text: result.content[0]!.text, error: result.isError === true, ms: Math.round(performance.now() - from) };
			},
			nextTurn: (next) => turn(next, taskId),
		};
	};
	t.after(async () => {
		for (const options of turns) await stopAllRuns(options);
		for (const [key, value] of Object.entries(old)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	const first = turn("turn-1", startTask(given.user ?? "una tarea del proyecto"));
	if (given.user) applySources(tasks, first.options.taskId!, readSources(given.user, { workingDir: project }));
	return first;
}
