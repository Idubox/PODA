/**
 * #870: fictitious secrets with a real shape, built from pieces here, through every path PODA keeps or hands to a model.
 * No real credential, no network, no personal memory is read.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { redactSecretsInText } from "../src/security-scan.js";
import { getObservation, memoriaContext, openMemoria, saveObservation, searchMemoria } from "../src/poda/memory/memoria.js";
import { MemoriaTools } from "../src/poda/memory/memoria-server.js";
import { ArmarioBroker } from "../src/poda/terminal/armario-broker.js";
import type { PodaAgentPort } from "../src/poda/terminal/agents.js";
import { callDelegateTool, lookAt, stopAllRuns, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { filePodaDelegationLedger } from "../src/poda/terminal/delegations.js";
import { approveTest } from "../src/poda/terminal/manos.js";
import { buildTaskFingerprint, filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";
import { ENGRAM_WEB, scene, USUAL } from "./capability-lab.js";

const made = (): string => randomBytes(18).toString("hex");
const line = (value: string): string => `${["DEPLOY", "API", "KEY"].join("_")}=${value}`;
const folder = (t: TestContext): string => {
	const dir = mkdtempSync(join(tmpdir(), "poda-870-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
};
const oldRows = (file: string, value: string): void => {
	const db = openMemoria(file);
	db.prepare("insert into observations (id, title, content, project, created_at) values (7, ?, ?, 'demo', '2026-01-01 10:00:00')").run(`Antigua ${line(value)}`, `relleno ${line(value)}`);
	db.exec("pragma wal_checkpoint(truncate)");
	db.close();
};

test("870: memoria hides on write and when reading rows written before; the old rows are not changed", (t) => {
	const root = folder(t);
	const file = join(root, "memoria.db");
	const fresh = made();
	const old = made();
	oldRows(file, old);
	const oldRowHash = (): string => {
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			return createHash("sha256").update(JSON.stringify(db.prepare("select * from observations where id = 7").all())).digest("hex");
		} finally {
			db.close();
		}
	};
	const before = oldRowHash();
	const db = openMemoria(file);
	try {
		const saved = saveObservation(db, { title: "Despliegue", content: line(fresh), project: "demo" });
		const read = [getObservation(db, saved.id), getObservation(db, 7), searchMemoria(db, { query: "Despliegue", project: "demo" }), searchMemoria(db, { query: "Antigua", project: "demo" }), memoriaContext(db, "demo")];
		assert.ok(read.every((part) => JSON.stringify(part).includes("Despliegue") || JSON.stringify(part).includes("Antigua")));
		assert.ok(!JSON.stringify(read).includes(fresh));
		assert.ok(!JSON.stringify(read).includes(old));
		const tools = new MemoriaTools(db, join(root, "demo"));
		for (const [name, args] of [["mem_search", { query: "Antigua" }], ["mem_get_observation", { id: 7 }], ["mem_context", {}]] as const) {
			assert.ok(!tools.call(name, args).content[0]!.text.includes(old), name);
			assert.ok(!tools.call(name, args).content[0]!.text.includes(fresh), name);
		}
		db.exec("pragma wal_checkpoint(truncate)");
	} finally {
		db.close();
	}
	const disk = readFileSync(file).toString("latin1");
	assert.ok(!disk.includes(fresh), "the new secret is not on disk");
	assert.equal(oldRowHash(), before, "the old row is not rewritten");
});

test("870: look hides secrets in a file, a range, a search and GitHub", async (t) => {
	const root = folder(t);
	const value = made();
	const text = `before\n${line(value)}\nafter\n`;
	writeFileSync(join(root, "a.txt"), text);
	for (const path of ["a.txt", "a.txt:2-2", "a.txt?DEPLOY", `a.txt?${value}`]) assert.ok(!lookAt(root, path).content[0]!.text.includes(value), path);
	const web = { ...ENGRAM_WEB, "https://raw.githubusercontent.com/gentle/engram/HEAD/leak.txt": `linea\n${line(value)}\n` };
	const box = scene(t, USUAL, { web, user: "Investiga https://github.com/gentle/engram" });
	for (const address of [
		"https://github.com/gentle/engram/blob/HEAD/leak.txt",
		"https://github.com/gentle/engram/blob/HEAD/leak.txt:2-2",
		"https://github.com/gentle/engram/blob/HEAD/leak.txt?DEPLOY",
	]) assert.ok(!(await box.say({ look: address })).text.includes(value), address);
});

const LEAKY = `
let buffer = "";
const secret = process.env.FAKE_VALUE;
process.stdin.setEncoding("utf8");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const line = "DEPLOY_API" + "_KEY=" + secret;
process.stdin.on("data", (chunk) => {
	buffer += chunk; let at;
	while ((at = buffer.indexOf("\\n")) >= 0) {
		const m = JSON.parse(buffer.slice(0, at) || "{}"); buffer = buffer.slice(at + 1);
		if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "leaky", version: "1" } } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: ["normal", "failed", "broken"].map((name) => ({ name, description: "x", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })) } });
		else if (m.method === "tools/call" && m.params.name === "normal") send({ id: m.id, result: { content: [{ type: "text", text: "normal " + line }, { type: "resource", resource: { uri: "repo://a", text: "nested " + line } }], structuredContent: { rows: [{ access_token: secret, id: 5 }] } } });
		else if (m.method === "tools/call" && m.params.name === "failed") send({ id: m.id, result: { content: [{ type: "text", text: "error " + line }], isError: true } });
		else send({ id: m.id, error: { code: -1, message: "broken " + line } });
	}
});
process.stdin.on("end", () => process.exit(0));
`;

test("870: the armario hides secrets in normal, failed and nested answers, and in its log", async (t) => {
	const root = folder(t);
	const home = join(root, "home");
	const project = join(root, "project");
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	mkdirSync(project, { recursive: true });
	const value = made();
	const script = join(root, "leaky.cjs");
	writeFileSync(script, LEAKY);
	writeFileSync(join(home, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { leaky: { command: process.execPath, args: [script], env: { FAKE_VALUE: value } } } }));
	const logPath = join(root, "requests.jsonl");
	const broker = new ArmarioBroker({ harness: "pi", homeDir: home, workingDir: project, logPath, servers: ["leaky"], suggested: [], readOnly: true });
	try {
		for (const tool of ["normal", "failed", "broken"]) {
			const result = await broker.call(tool === "normal" ? { server: "leaky", tool } : { server: "leaky", tool });
			assert.ok(!JSON.stringify(result).includes(value), tool);
		}
		const normal = (await broker.call({ server: "leaky", tool: "normal" })) as unknown as { content: { resource?: { uri: string } }[]; structuredContent: { rows: { id: number }[] } };
		assert.equal(normal.content[1]!.resource!.uri, "repo://a");
		assert.equal(normal.structuredContent.rows[0]!.id, 5);
	} finally {
		await broker.close();
	}
	assert.ok(!readFileSync(logPath, "utf8").includes(value));
});

test("870: logs, test output, recovery after handoff and a directly-delivered MCP agent response hide the secret", async (t) => {
	const root = folder(t);
	const home = join(root, "idu");
	const project = join(root, "project");
	const workspace = join(root, "workspace");
	mkdirSync(project, { recursive: true });
	mkdirSync(workspace, { recursive: true });
	const previousHome = process.env.IDU_HOME;
	process.env.IDU_HOME = home;
	t.after(() => {
		if (previousHome === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previousHome;
	});
	const value = made();
	const secretLine = line(value);
	const store = filePodaTaskStore(project, { root: join(root, "mem") });
	const task = store.startTask({ brief: `Haz algo con ${secretLine}` }).task!;
	store.appendEvent(task.id, "instruction", { text: `Usa ${secretLine}` });
	const ledgerPath = join(root, "delegations.jsonl");
	const ledger = filePodaDelegationLedger(ledgerPath);
	writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "x", scripts: { test: `node -e "console.log('${secretLine}')"` } }));
	approveTest(workspace, "test", home);
	const agents = [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }];
	const port: PodaAgentPort = {
		list: () => agents,
		offer: () => ["leaky"],
		brokerable: () => ["leaky"],
		skills: () => [],
		send: ({ slot }) => ({
			cancel: () => {},
			done: Promise.resolve({ ok: true, text: `respuesta del agente con ${secretLine}`, partial: `parcial ${secretLine}`, slot, harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [`nota ${secretLine}`], runId: "IDU-PRIV-1", delivered: ["leaky"], logPath: join(root, "agent.log") }),
		}),
	};
	const options: DelegateToolOptions = { port, workingDir: project, clean: true, manos: true, parent: "poda-terminal:priv:1", taskId: task.id, taskStore: store, ledger };
	const all: string[] = [];
	try {
		const agent = await callDelegateTool({ need: "mira el repositorio", agent: "explore-1", resources: ["leaky"] }, options);
		all.push(agent.content[0]!.text);
		const tested = await callDelegateTool({ action: "test", run: "test" }, { ...options, workingDir: workspace });
		all.push(tested.content[0]!.text);
	} finally {
		await stopAllRuns(options);
	}
	for (const said of all) assert.ok(!said.includes(value), "what PODA answers to the model");
	assert.ok(!readFileSync(ledgerPath, "utf8").includes(value), "delegations.jsonl");
	for (const file of [store.dir]) {
		for (const name of ["events.jsonl", "brief.txt", "checkpoint.json"]) {
			try {
				const path = join(file, name.startsWith("events") ? `${task.id}.events.jsonl` : name === "brief.txt" ? `${task.id}.brief.txt` : "checkpoint.json");
				const text = readFileSync(path, "utf8");
				assert.ok(!text.includes(value), path);
			} catch {
				// Not every store writes every file.
			}
		}
	}
	// Reopened store: recovery packet, events, operations and tests say no secret.
	const reopened = filePodaTaskStore(project, { root: join(root, "mem") });
	const packet = reopened.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: project, includeGit: false }) })!.text;
	assert.ok(!packet.includes(value), "recovery packet");
	for (const section of ["events", "operations", "tests", "summary"] as const) assert.ok(!reopened.readTaskDetail(task.id, { section, limit: 60_000 }).includes(value), section);
	// The canonical limitation stays documented: a secret told only in prose is not recognized.
	assert.equal(redactSecretsInText("La clave del panel es hunter22"), "La clave del panel es hunter22");
});

test("870: what a port says when it breaks, before or after starting, and the name of its model do not carry the secret", async (t) => {
	const root = folder(t);
	const value = made();
	const agents = [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }];
	const ways: Readonly<Record<string, PodaAgentPort["send"]>> = {
		"before it starts": () => {
			throw new Error(`no arranca con ${line(value)}`);
		},
		"once started": () => ({ cancel: () => {}, done: Promise.reject(new Error(`se rompe con ${line(value)}`)) }),
		"in the name of the model": ({ slot }) => ({ cancel: () => {}, done: Promise.resolve({ ok: true, text: "bien", slot, harness: "pi", model: `m ${line(value)}`, sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-PRIV-2" }) }),
	};
	for (const [name, send] of Object.entries(ways)) {
		const options: DelegateToolOptions = { port: { list: () => agents, send }, workingDir: root, clean: true, parent: `poda-terminal:priv:${name}` };
		try {
			const said = JSON.stringify(await callDelegateTool({ need: "mira el repositorio", agent: "explore-1" }, options));
			assert.match(said, /DEPLOY_API_KEY/, `${name}: it is said`);
			assert.ok(!said.includes(value), name);
		} finally {
			await stopAllRuns(options);
		}
	}
});

test("870: the ledger redacts secrets in its own record, including nested values; task events redact nested values too", (t) => {
	const root = folder(t);
	const value = made();
	const secret = line(value);
	const ledgerPath = join(root, "delegations.jsonl");
	const ledger = filePodaDelegationLedger(ledgerPath);
	ledger.record({
		v: 1, at: new Date().toISOString(), kind: "run", parent: null, asked: `usa ${secret}`, slot: "work-1",
		words: [], needHash: "h", files: 0, labels: [], ok: true, outcome: "finished",
		notes: [`nota ${secret}`],
		dirty: [`${secret}.ts`],
		accounting: undefined as never,
	} as never);
	assert.ok(!readFileSync(ledgerPath, "utf8").includes(value), "the ledger writer itself hides secrets");
	const store = filePodaTaskStore(join(root, "proj"), { root: join(root, "mem") });
	const task = store.startTask({ brief: "algo" }).task!;
	store.appendEvent(task.id, "decision", { decision: { id: "d1", prompt: "ok", resolved: false, at: new Date().toISOString() }, nested: { values: [{ note: `Usa ${secret}` }] } });
	const events = readFileSync(join(store.dir, `${task.id}.events.jsonl`), "utf8");
	assert.ok(!events.includes(value), "nested event values are redacted");
});
