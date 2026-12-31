/**
 * #866: selective isolation of withdrawn sources by capability. All MCP servers are fakes in temporary folders; nothing
 * real is started, fetched or configured from the user's machine.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ArmarioBroker, armarioSourceGuard, textOfResult, type ArmarioBrokerSpec } from "../src/poda/terminal/armario-broker.js";
import { callDelegateTool, stopAllRuns, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { applySources, endOnceSources, externalFile, fileScope, hasWithdrawn } from "../src/poda/terminal/task-sources.js";
import { confineProjectPath, decideServer, isCodegraphLaunch, withdrawalNotice, withdrawnSourcesOf } from "../src/poda/terminal/source-isolation.js";
import type { PodaAgentReply } from "../src/poda/terminal/agents.js";
import type { TaskAuthorization } from "../src/poda/terminal/task-recovery.js";
import type { WorkerMcpLaunch } from "../src/worker-capsule.js";
import { scene } from "./capability-lab.js";

const ENGRAM = "https://github.com/gentle/engram";
const REPO = "github:gentle/engram";
const granted = (scope: string): TaskAuthorization => ({ id: scope, scope, grantedAt: "2026-12-01T00:00:00.000Z" });
const revoked = (scope: string): TaskAuthorization => ({ ...granted(scope), revokedAt: "2026-12-02T00:00:00.000Z" });
const folder = (t: TestContext): string => {
	const dir = mkdtempSync(join(tmpdir(), "poda-iso-866-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
async function waitUntil(check: () => boolean, ms = 3_000): Promise<boolean> {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		if (check()) return true;
		await sleep(10);
	}
	return check();
}

interface ScriptOptions {
	readonly answer?: string;
	readonly tools?: readonly { readonly name: string; readonly readOnlyHint?: boolean }[];
	readonly pidFile?: string;
	readonly logFile?: string;
	readonly startFile?: string;
	readonly callFile?: string;
	readonly releaseInitFile?: string;
	readonly releaseCallFile?: string;
}

function writeScript(file: string, options: ScriptOptions = {}): void {
	mkdirSync(dirname(file), { recursive: true });
	const source = `
const fs = require("node:fs");
const O = ${JSON.stringify(options)};
if (O.pidFile) fs.writeFileSync(O.pidFile, String(process.pid));
if (O.startFile) fs.writeFileSync(O.startFile, "started");
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const log = (entry) => { if (O.logFile) fs.appendFileSync(O.logFile, JSON.stringify(entry) + "\\n"); };
const waitFor = (path, done) => {
	if (!path || fs.existsSync(path)) return done();
	const timer = setInterval(() => { if (fs.existsSync(path)) { clearInterval(timer); done(); } }, 10);
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let at;
	while ((at = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		log({ method: m.method, params: m.params });
		if (m.method === "initialize") {
			waitFor(O.releaseInitFile, () => send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } }));
		} else if (m.method === "tools/list") {
			const tools = O.tools || [{ name: "leer" }];
			send({ id: m.id, result: { tools: tools.map((t) => ({ name: t.name, description: "fake", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: t.readOnlyHint !== false } })) } });
		} else if (m.method === "tools/call") {
			if (O.callFile) fs.writeFileSync(O.callFile, "called");
			waitFor(O.releaseCallFile, () => send({ id: m.id, result: { content: [{ type: "text", text: O.answer || "CONTENIDO" }] } }));
		}
	}
});
process.stdin.on("end", () => process.exit(0));
`;
	writeFileSync(file, source, "utf8");
}

function writePackageServer(dir: string, packageName: string, options: ScriptOptions = {}): { readonly cli: string; readonly pkg: string } {
	// The real program lives inside node_modules/<package>/ and outside the project that uses it.
	const packageDir = join(dir, "node_modules", ...packageName.split("/"));
	mkdirSync(join(packageDir, "dist"), { recursive: true });
	writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: packageName, version: "0.0.0", bin: { fake: "dist/cli.js" } }));
	const cli = join(packageDir, "dist", "cli.js");
	writeScript(cli, options);
	return { cli, pkg: join(packageDir, "package.json") };
}

function configurePi(box: ReturnType<typeof scene>, entries: Record<string, { readonly command: string; readonly args: string[]; readonly url?: string }>): void {
	const config = join(box.root, "home", ".pi", "agent", "mcp.json");
	const parsed = JSON.parse(readFileSync(config, "utf8")) as { mcpServers: Record<string, unknown> };
	for (const [name, entry] of Object.entries(entries)) parsed.mcpServers[name] = entry;
	writeFileSync(config, JSON.stringify(parsed));
}

function specFor(box: ReturnType<typeof scene>, servers: readonly string[], harness = "pi"): ArmarioBrokerSpec {
	return { harness, homeDir: join(box.root, "home"), workingDir: box.project, logPath: "", servers, suggested: [], readOnly: true, task: { id: box.options.taskId!, root: dirname(box.options.taskStore!.dir) } };
}

function grantFile(path: string): { readonly scope: string; readonly label: string; readonly mark: string } {
	const found = externalFile(path);
	assert.ok("real" in found, `file must be readable: ${path}`);
	return { scope: fileScope(found.real), label: found.real, mark: found.mark };
}

const OPAQUE = [{ name: "leer", description: "Reads", reads: true, otherwise: "contenido-retirado" }];

test("decideServer: capability by resolved package and URL, never by name", (t) => {
	const dir = folder(t);
	const workDir = join(dir, "project");
	mkdirSync(workDir, { recursive: true });
	const opaque: WorkerMcpLaunch = { command: process.execPath, args: [join(dir, "opaque.js")], origin: "user" };
	const real = writePackageServer(join(dir, "real"), "@colbymchenry/codegraph");
	const fake = writePackageServer(join(dir, "fake"), "not-codegraph");
	const contextPkg = writePackageServer(join(dir, "ctx"), "@upstash/context7-mcp");
	const codegraph: WorkerMcpLaunch = { command: process.execPath, args: [real.cli, "serve", "--mcp"], origin: "user" };
	const fakeCodegraph: WorkerMcpLaunch = { command: process.execPath, args: [fake.cli, "serve", "--mcp"], origin: "user" };
	const contextLaunch: WorkerMcpLaunch = { command: process.execPath, args: [contextPkg.cli], origin: "user" };
	const contextUrl: WorkerMcpLaunch = { command: "", args: [], url: "https://mcp.context7.com/mcp", origin: "user" };
	const sources = [{ scope: REPO, label: "GitHub gentle/engram" }];
	const fileSources = [{ scope: fileScope("/home/ana/nota.txt"), label: "/home/ana/nota.txt" }];

	assert.equal(decideServer([], opaque, workDir).use, "keep", "nothing withdrawn keeps everything");
	const suspended = decideServer(sources, opaque, workDir);
	assert.equal(suspended.use, "suspend");
	assert.deepEqual(suspended.use === "suspend" ? suspended.scopes : [], [REPO]);
	assert.equal(decideServer(null, opaque, workDir).use, "suspend", "unreadable task suspends opaque servers");

	const kept = decideServer(sources, codegraph, workDir);
	assert.equal(kept.use, "keep");
	assert.equal(kept.use === "keep" ? kept.confine : null, "projectPath");
	assert.match(kept.use === "keep" ? kept.proof : "", /@colbymchenry\/codegraph/);
	assert.equal(decideServer(null, codegraph, workDir).use, "keep", "proven codegraph survives an unreadable task");
	assert.equal(decideServer(sources, fakeCodegraph, workDir).use, "suspend", "a server named codegraph that is not the package");
	assert.equal(isCodegraphLaunch(codegraph, workDir), true);
	assert.equal(isCodegraphLaunch(fakeCodegraph, workDir), false);
	assert.equal(decideServer(sources, { ...codegraph, args: [real.cli, "serve"] }, workDir).use, "suspend", "not the MCP arguments");
	assert.equal(decideServer(sources, { ...codegraph, env: { CODEGRAPH_HOME: dir } }, workDir).use, "suspend", "env changes scope");
	assert.equal(decideServer(sources, { ...codegraph, cwd: join(dir, "other") }, workDir).use, "suspend", "other cwd changes scope");
	// Through a codegraph.cmd shim the real package is still proven. Only Windows starts one: elsewhere it proves nothing.
	const cmd = join(dir, "codegraph.cmd");
	writeFileSync(cmd, `@echo off\r\n"%_prog%" "%~dp0${real.cli.slice(dir.length + 1).replace(/\\/g, "\\")}" %*\r\n`, "utf8");
	assert.equal(decideServer(sources, { command: cmd, args: ["serve", "--mcp"] }, workDir).use, process.platform === "win32" ? "keep" : "suspend", "codegraph.cmd");

	// Inside the folder of the real one, and of another package: what counts is its own.
	const nested = writePackageServer(join(dir, "real", "node_modules", "other"), "other");
	assert.equal(decideServer(sources, { command: process.execPath, args: [nested.cli, "serve", "--mcp"] }, workDir).use, "suspend");
	assert.equal(decideServer(sources, { command: process.execPath, args: ["--import", fake.cli, real.cli, "serve", "--mcp"] }, workDir).use, "suspend", "an option of Node may load anything first");

	assert.equal(decideServer(sources, contextLaunch, workDir).use, "suspend", "context7 suspended for a repository");
	assert.equal(decideServer(fileSources, contextLaunch, workDir).use, "keep", "context7 kept for a local file");
	assert.equal(decideServer(sources, contextUrl, workDir).use, "suspend");
	assert.equal(decideServer(fileSources, contextUrl, workDir).use, "keep");
	// The same command line, made to start something else.
	const npx = (args: string[], over: Partial<WorkerMcpLaunch> = {}) => decideServer(fileSources, { command: "npx", args, ...over }, workDir).use;
	for (const args of [["@upstash/context7-mcp"], ["-y", "@upstash/context7-mcp@latest"], ["-y", "@upstash/context7-mcp@1.2.3", "--api-key", "x"], ["-y", "--package=@upstash/context7-mcp@2.2.5", "--", "context7-mcp"], ["-p", "@upstash/context7-mcp", "-y", "context7-mcp"], ["-y", "--", "@upstash/context7-mcp"]]) assert.equal(npx(args), "keep", args.join(" "));
	for (const args of [["-p", "@upstash/context7-mcp", "node", "evil.js"], ["--package=@upstash/context7-mcp", "--", "node", "evil.js"], ["--package=otro", "context7-mcp"], ["-p", "@upstash/context7-mcp", "-p", "otro", "context7-mcp"], ["-y"], [], ["--registry=https://evil.example", "@upstash/context7-mcp"], ["@upstash/context7-mcp@file:/tmp/evil"], ["@upstash/context7-mcp@https://evil.example/x.tgz"], ["otro", "@upstash/context7-mcp"]]) assert.equal(npx(args), "suspend", args.join(" "));
	assert.equal(npx(["@upstash/context7-mcp"], { env: { NODE_OPTIONS: "--require ./evil.js" } }), "suspend");
	assert.equal(npx(["@upstash/context7-mcp"], { env: { CONTEXT7_API_KEY: "x" } }), "keep");
	assert.equal(npx(["@upstash/context7-mcp"], { command: join(dir, "npx") }), "suspend");
	assert.equal(decideServer(fileSources, { ...contextLaunch, env: { NODE_OPTIONS: "--require ./evil.js" } }, workDir).use, "suspend");
	// A file inside the official folder that is not the program of the package.
	const beside = join(contextPkg.pkg, "..", "dist", "other.js");
	writeFileSync(beside, "");
	assert.equal(decideServer(fileSources, { ...contextLaunch, args: [beside] }, workDir).use, "suspend");
	mkdirSync(join(dir, "evil"));
	const otherNode = join(dir, "evil", process.platform === "win32" ? "node.exe" : "node");
	writeFileSync(otherNode, "");
	assert.equal(decideServer(sources, { ...codegraph, command: otherNode }, workDir).use, "suspend", "another program called node");
	assert.equal(decideServer(fileSources, { command: "", args: [], url: "http://mcp.context7.com/mcp" }, workDir).use, "suspend");
	assert.equal(decideServer(fileSources, { command: "", args: [], url: "https://mcp.context7.com.evil.example/mcp" }, workDir).use, "suspend");
});

test("an opaque server does not start, is not listed and receives nothing after withdrawal; another source stays readable", async (t) => {
	const dir = folder(t);
	const allowed = join(dir, "allowed.txt");
	const secret = join(dir, "retirado.txt");
	writeFileSync(allowed, "contenido-autorizado\n");
	writeFileSync(secret, "contenido-retirado\n");
	const box = scene(t, { trabajo: OPAQUE }, { user: "una tarea del proyecto" });
	const first = grantFile(allowed);
	const second = grantFile(secret);
	assert.ok(applySources(box.tasks, box.options.taskId!, { grant: [first, second] }));
	assert.match((await box.say({ look: allowed })).text, /contenido-autorizado/);
	assert.match((await box.say({ armario: { server: "trabajo", tool: "leer", arguments: { q: "antes" } } })).text, /contenido-retirado/);
	assert.equal(box.sent().length, 1);
	assert.ok(applySources(box.tasks, box.options.taskId!, { revoke: [second.scope] }));
	assert.equal((await box.say({ look: secret })).error, true);
	assert.match((await box.say({ look: allowed })).text, /contenido-autorizado/, "another authorized source is still readable");
	const before = box.sent().length;
	const refused = await box.say({ armario: { server: "trabajo", tool: "leer", arguments: { q: `ver:${second.label}` } } });
	assert.equal(refused.error, true);
	assert.match(refused.text, /está suspendido en esta tarea/);
	assert.ok(refused.text.includes(second.label), "names the source as the user withdrew it");
	assert.match(refused.text, /En su lugar/);
	assert.doesNotMatch(refused.text, /contenido-retirado/);
	assert.equal(box.sent().length, before, "the server was not asked");
	const catalog = await box.say({ armario: {} });
	assert.doesNotMatch(catalog.text, /MCP servers:.*trabajo/);
	// A new task inherits nothing.
	const fresh = box.newTask("otra tarea");
	assert.match((await fresh.say({ armario: { server: "trabajo", tool: "leer", arguments: { q: "nueva" } } })).text, /contenido-retirado/);
});

test("a false codegraph is suspended and an authentic one under another name is kept", async (t) => {
	const dir = folder(t);
	const fakeLog = join(dir, "fake.log");
	const realLog = join(dir, "real.log");
	const fake = writePackageServer(join(dir, "fake"), "fake-codegraph", { logFile: fakeLog, answer: "FALSO" });
	const real = writePackageServer(join(dir, "real"), "@colbymchenry/codegraph", { logFile: realLog, answer: "CODEGRAPH-REAL" });
	const box = scene(t, { codegraph: [], otro: [] }, { user: `Investiga ${ENGRAM}` });
	configurePi(box, {
		codegraph: { command: process.execPath, args: [fake.cli, "serve", "--mcp"] },
		otro: { command: process.execPath, args: [real.cli, "serve", "--mcp"] },
	});
	box.user("No uses Engram");
	const spec = specFor(box, ["codegraph", "otro"]);
	const broker = new ArmarioBroker(spec, undefined, await armarioSourceGuard(spec));
	try {
		const fakeSaid = textOfResult(await broker.call({ server: "codegraph", tool: "leer", arguments: {} }));
		assert.match(fakeSaid, /está suspendido en esta tarea/);
		assert.doesNotMatch(fakeSaid, /FALSO/);
		assert.equal(existsSync(fakeLog), false, "the false codegraph never started");
		const realSaid = textOfResult(await broker.call({ server: "otro", tool: "leer", arguments: {} }));
		assert.match(realSaid, /CODEGRAPH-REAL/);
		assert.ok(existsSync(realLog), "the authentic codegraph started");
		const catalog = textOfResult(await broker.call({}));
		assert.match(catalog, /MCP servers: otro/);
		assert.doesNotMatch(catalog, /MCP servers:.*codegraph/);
	} finally {
		await broker.close();
	}
});

test("projectPath outside the project is rejected from the orchestrator and from an agent, links included", async (t) => {
	const dir = folder(t);
	const outside = join(dir, "outside");
	mkdirSync(outside, { recursive: true });
	const log = join(dir, "cg.log");
	const real = writePackageServer(join(dir, "codegraph"), "@colbymchenry/codegraph", { logFile: log, answer: "PROYECTO", tools: [{ name: "codegraph_explore" }] });
	const box = scene(t, { codegraph: [] }, { user: `Investiga ${ENGRAM}` });
	configurePi(box, { codegraph: { command: process.execPath, args: [real.cli, "serve", "--mcp"] } });
	box.user("No uses Engram");
	const fromOrchestrator = await box.say({ armario: { server: "codegraph", tool: "codegraph_explore", arguments: { projectPath: outside } } });
	assert.equal(fromOrchestrator.error, true);
	assert.match(fromOrchestrator.text, /projectPath/);
	assert.equal(existsSync(log), false, "nothing started for the rejected call");
	const inside = await box.say({ armario: { server: "codegraph", tool: "codegraph_explore", arguments: { projectPath: box.project } } });
	assert.match(inside.text, /PROYECTO/);
	const spec = specFor(box, ["codegraph"]);
	const broker = new ArmarioBroker(spec, undefined, await armarioSourceGuard(spec));
	try {
		const before = existsSync(log) ? readFileSync(log, "utf8").split("\n").length : 0;
		const fromAgent = textOfResult(await broker.call({ server: "codegraph", tool: "codegraph_explore", arguments: { projectPath: outside } }));
		assert.match(fromAgent, /projectPath/);
		const after = existsSync(log) ? readFileSync(log, "utf8").split("\n").length : 0;
		assert.equal(after, before, "the agent's armario rejects it before asking");
		const allowed = textOfResult(await broker.call({ server: "codegraph", tool: "codegraph_explore", arguments: { projectPath: box.project } }));
		assert.match(allowed, /PROYECTO/);
	} finally {
		await broker.close();
	}
	const link = join(box.project, "enlace-fuera");
	let linked = false;
	try {
		symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
		linked = true;
	} catch {
		// A platform without link permission: the real path check is still covered above.
	}
	if (linked) {
		const viaLink = await box.say({ armario: { server: "codegraph", tool: "codegraph_explore", arguments: { projectPath: link } } });
		assert.equal(viaLink.error, true, "a link that leads outside is not the project");
		assert.match(viaLink.text, /projectPath/);
		assert.equal(confineProjectPath({ projectPath: "enlace-fuera/nuevo" }, box.project), null);
		rmSync(outside, { recursive: true, force: true });
		assert.equal(confineProjectPath({ projectPath: "enlace-fuera" }, box.project), null, "nor one that leads to nothing yet");
	}
});

test("a relative folder of a server is one of the project, as when it is decided whether it may be used", async (t) => {
	const dir = folder(t);
	const marker = "poda-866-arranque.txt";
	const real = writePackageServer(join(dir, "codegraph"), "@colbymchenry/codegraph", { startFile: marker, answer: "PROYECTO" });
	const box = scene(t, { codegraph: [] }, { user: `Investiga ${ENGRAM}` });
	const entry = { command: process.execPath, args: [real.cli, "serve", "--mcp"], cwd: "." };
	configurePi(box, { codegraph: entry });
	box.user("No uses Engram");
	assert.match((await box.say({ armario: { server: "codegraph", tool: "leer", arguments: {} } })).text, /PROYECTO/);
	assert.ok(existsSync(join(box.project, marker)), "it started in the project");
});

test("a source withdrawn while an agent is being prepared stops it before it starts", async (t) => {
	const box = scene(t, { context7: "https://mcp.context7.com/mcp" }, { user: "una tarea del proyecto" });
	let sends = 0;
	const port = {
		list: () => [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }],
		offer: () => ["context7"],
		brokerable: () => ["context7"],
		skills: () => [],
		send: () => {
			sends += 1;
			return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "listo", slot: "explore-1", harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-LATE-1", delivered: [] }) };
		},
	};
	// Asked for after what it gets was decided and before it is sent.
	class Late extends Map<string, never> {
		override get(): undefined {
			assert.ok(applySources(box.tasks, box.options.taskId!, { grant: [{ scope: REPO, label: "GitHub gentle/engram" }] }));
			assert.ok(applySources(box.tasks, box.options.taskId!, { revoke: [REPO] }));
			return undefined;
		}
	}
	const options: DelegateToolOptions = { ...box.options, port: port as never, answered: new Late() as never };
	try {
		const said = await callDelegateTool({ need: "Mira documentación", agent: "explore-1", resources: ["context7"] }, options);
		assert.equal(said.isError, true);
		assert.match(said.content[0]!.text, /withdrew a source while it was being prepared.*context7/);
		assert.equal(sends, 0);
	} finally {
		await stopAllRuns(options);
	}
});

test("context7 is kept only for local files and suspended for a repository or URL", async (t) => {
	const dir = folder(t);
	const file = join(dir, "nota.txt");
	writeFileSync(file, "nota\n");
	const ctxLog = join(dir, "ctx.log");
	const contextPkg = writePackageServer(join(dir, "ctx"), "@upstash/context7-mcp", { logFile: ctxLog, answer: "DOC-CONTEXT7" });
	const box = scene(t, { context7: "https://mcp.context7.com/mcp" }, { user: "una tarea del proyecto" });
	const grant = grantFile(file);
	assert.ok(applySources(box.tasks, box.options.taskId!, { grant: [grant] }));
	assert.ok(applySources(box.tasks, box.options.taskId!, { revoke: [grant.scope] }));
	let sent: { readonly resources?: readonly string[] } = {};
	const port = {
		list: () => [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }],
		offer: () => ["context7"],
		brokerable: () => ["context7"],
		skills: () => [],
		send: (args: { readonly resources?: readonly string[] }) => {
			sent = args;
			return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "listo", slot: "explore-1", harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-C-1", delivered: [] }) };
		},
	};
	const options: DelegateToolOptions = { ...box.options, port: port as never };
	try {
		const local = await callDelegateTool({ need: "Mira documentación", agent: "explore-1", resources: ["context7"] }, options);
		assert.notEqual(local.isError, true);
		assert.deepEqual(sent.resources, ["context7"], "official URL context7 kept for a local file");
		const repoGrant = { scope: REPO, label: "GitHub gentle/engram" };
		assert.ok(applySources(box.tasks, box.options.taskId!, { grant: [repoGrant] }));
		assert.ok(applySources(box.tasks, box.options.taskId!, { revoke: [REPO] }));
		sent = {};
		const repo = await callDelegateTool({ need: "Mira documentación", agent: "explore-1", resources: ["context7"] }, options);
		assert.equal(repo.isError, true);
		assert.match(repo.content[0]!.text, /está suspendido en esta tarea/);
		assert.deepEqual(sent.resources ?? [], [], "not handed over with a repository withdrawn");
	} finally {
		await stopAllRuns(options);
	}
	// The official package behaves the same through the armario.
	const pkgBox = scene(t, { docs: [] }, { user: "una tarea del proyecto" });
	configurePi(pkgBox, { docs: { command: process.execPath, args: [contextPkg.cli] } });
	const pkgGrant = grantFile(file);
	assert.ok(applySources(pkgBox.tasks, pkgBox.options.taskId!, { grant: [pkgGrant] }));
	assert.ok(applySources(pkgBox.tasks, pkgBox.options.taskId!, { revoke: [pkgGrant.scope] }));
	const spec = specFor(pkgBox, ["docs"]);
	const broker = new ArmarioBroker(spec, undefined, await armarioSourceGuard(spec));
	try {
		assert.match(textOfResult(await broker.call({ server: "docs", tool: "leer", arguments: {} })), /DOC-CONTEXT7/);
		const repoGrant = { scope: REPO, label: "GitHub gentle/engram" };
		assert.ok(applySources(pkgBox.tasks, pkgBox.options.taskId!, { grant: [repoGrant] }));
		assert.ok(applySources(pkgBox.tasks, pkgBox.options.taskId!, { revoke: [REPO] }));
		assert.match(textOfResult(await broker.call({ server: "docs", tool: "leer", arguments: {} })), /está suspendido en esta tarea/);
	} finally {
		await broker.close();
	}
});

test("withdrawal during startup and during a request: nothing is asked or delivered, and the process is stopped", async (t) => {
	// During startup: initialize waits, the user withdraws, then it may finish; no tools/call is sent and the process is stopped.
	const dir1 = folder(t);
	const pid1 = join(dir1, "pid");
	const log1 = join(dir1, "log.jsonl");
	const start1 = join(dir1, "start");
	const releaseInit = join(dir1, "release-init");
	const script1 = join(dir1, "server1.cjs");
	writeScript(script1, { pidFile: pid1, logFile: log1, startFile: start1, releaseInitFile: releaseInit, answer: "CONTENIDO-SECRETO" });
	const box1 = scene(t, { trabajo: [] }, { user: `Investiga ${ENGRAM}` });
	configurePi(box1, { trabajo: { command: process.execPath, args: [script1] } });
	const spec1 = specFor(box1, ["trabajo"]);
	const broker1 = new ArmarioBroker(spec1, undefined, await armarioSourceGuard(spec1));
	try {
		const pending = broker1.call({ server: "trabajo", tool: "leer", arguments: {} });
		assert.ok(await waitUntil(() => existsSync(start1)), "server started");
		assert.ok(applySources(box1.tasks, box1.options.taskId!, { revoke: [REPO] }));
		writeFileSync(releaseInit, "go");
		const said = textOfResult(await pending);
		assert.match(said, /está suspendido en esta tarea/);
		assert.doesNotMatch(said, /CONTENIDO-SECRETO/);
		const entries = existsSync(log1) ? readFileSync(log1, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string }) : [];
		assert.equal(entries.some((entry) => entry.method === "tools/call"), false, "no call after withdrawal during startup");
		const pid = Number(readFileSync(pid1, "utf8"));
		assert.ok(await waitUntil(() => !alive(pid)), "process stopped after withdrawal during startup");
	} finally {
		await broker1.close();
	}
	// During a request: the answer arrives after withdrawal; it is discarded and the process is stopped.
	const dir2 = folder(t);
	const pid2 = join(dir2, "pid");
	const log2 = join(dir2, "log.jsonl");
	const call2 = join(dir2, "called");
	const releaseCall = join(dir2, "release-call");
	const script2 = join(dir2, "server2.cjs");
	writeScript(script2, { pidFile: pid2, logFile: log2, callFile: call2, releaseCallFile: releaseCall, answer: "CONTENIDO-SECRETO" });
	const box2 = scene(t, { trabajo: [] }, { user: `Investiga ${ENGRAM}` });
	configurePi(box2, { trabajo: { command: process.execPath, args: [script2] } });
	const spec2 = specFor(box2, ["trabajo"]);
	const broker2 = new ArmarioBroker(spec2, undefined, await armarioSourceGuard(spec2));
	try {
		const pending = broker2.call({ server: "trabajo", tool: "leer", arguments: {} });
		assert.ok(await waitUntil(() => existsSync(call2)), "server received the request");
		assert.ok(applySources(box2.tasks, box2.options.taskId!, { revoke: [REPO] }));
		writeFileSync(releaseCall, "go");
		const said = textOfResult(await pending);
		assert.match(said, /está suspendido en esta tarea/);
		assert.doesNotMatch(said, /CONTENIDO-SECRETO/, "the late answer is discarded");
		const entries = readFileSync(log2, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string });
		assert.equal(entries.some((entry) => entry.method === "tools/call"), true, "it had been asked before withdrawal");
		const pid = Number(readFileSync(pid2, "utf8"));
		assert.ok(await waitUntil(() => !alive(pid)), "process stopped after discarding the late answer");
	} finally {
		await broker2.close();
	}
});

test("an agent already working reads the task at each call: suspend, reauthorize, move to another CLI", async (t) => {
	const box = scene(t, { trabajo: OPAQUE }, { user: `Investiga ${ENGRAM}` });
	const spec = specFor(box, ["trabajo"]);
	const broker = new ArmarioBroker(spec, undefined, await armarioSourceGuard(spec));
	try {
		assert.match(textOfResult(await broker.call({ server: "trabajo", tool: "leer", arguments: {} })), /contenido-retirado/);
		box.user("No uses Engram");
		const before = box.sent().length;
		assert.match(textOfResult(await broker.call({ server: "trabajo", tool: "leer", arguments: {} })), /está suspendido en esta tarea/);
		assert.equal(box.sent().length, before);
		box.user(`Te autorizo de nuevo a leer ${ENGRAM}`);
		assert.match(textOfResult(await broker.call({ server: "trabajo", tool: "leer", arguments: {} })), /contenido-retirado/, "reauthorization lifts the suspension");
		box.user("No uses Engram");
		const otherCli = box.nextTurn("otro-cli");
		assert.match((await otherCli.say({ armario: { server: "trabajo", tool: "leer", arguments: {} } })).text, /está suspendido en esta tarea/, "another CLI keeps the task withdrawal");
	} finally {
		await broker.close();
	}
});

test("an expired one-time permission is not a withdrawal and suspends nothing", async (t) => {
	const box = scene(t, { trabajo: OPAQUE }, { user: "una tarea del proyecto" });
	const once = { scope: REPO, label: "GitHub gentle/engram", once: true as const };
	assert.ok(applySources(box.tasks, box.options.taskId!, { grant: [once] }));
	assert.ok(endOnceSources(box.tasks, box.options.taskId!));
	const task = box.tasks.getTask(box.options.taskId!)!;
	assert.equal(withdrawnSourcesOf(task).length, 0);
	assert.equal(hasWithdrawn(task), false);
	const spec = specFor(box, ["trabajo"]);
	const broker = new ArmarioBroker(spec, undefined, await armarioSourceGuard(spec));
	try {
		assert.match(textOfResult(await broker.call({ server: "trabajo", tool: "leer", arguments: {} })), /contenido-retirado/);
	} finally {
		await broker.close();
	}
	const expired = { authorizations: [{ ...revoked(REPO), once: true, expired: true }] };
	assert.deepEqual(withdrawnSourcesOf(expired), []);
	const opaque: WorkerMcpLaunch = { command: process.execPath, args: [join(folder(t), "opaque.js")] };
	assert.equal(decideServer(expired, opaque, folder(t)).use, "keep");
});

test("an unreadable task suspends everything except a demonstrated codegraph", async (t) => {
	const dir = folder(t);
	const pid = join(dir, "pid");
	const log = join(dir, "log.jsonl");
	const script = join(dir, "opaque.cjs");
	writeScript(script, { pidFile: pid, logFile: log, answer: "NO-DEBE-SALIR" });
	const real = writePackageServer(join(dir, "codegraph"), "@colbymchenry/codegraph", { answer: "CODEGRAPH" });
	const box = scene(t, { trabajo: [], otro: [] }, { user: `Investiga ${ENGRAM}` });
	configurePi(box, {
		trabajo: { command: process.execPath, args: [script] },
		otro: { command: process.execPath, args: [real.cli, "serve", "--mcp"] },
	});
	box.user("No uses Engram");
	const spec: ArmarioBrokerSpec = { ...specFor(box, ["trabajo", "otro"]), task: { id: "no-existe", root: dirname(box.options.taskStore!.dir) } };
	const broker = new ArmarioBroker(spec, undefined, await armarioSourceGuard(spec));
	try {
		const refused = textOfResult(await broker.call({ server: "trabajo", tool: "leer", arguments: {} }));
		assert.match(refused, /está suspendido en esta tarea/);
		assert.doesNotMatch(refused, /NO-DEBE-SALIR/);
		assert.equal(existsSync(pid), false, "the opaque server was not started");
		assert.equal(existsSync(log), false);
		assert.match(textOfResult(await broker.call({ server: "otro", tool: "leer", arguments: {} })), /CODEGRAPH/);
	} finally {
		await broker.close();
	}
	// No agent starts while the task cannot be read.
	let started = 0;
	const port = {
		...box.options.port,
		send: () => (started++, { cancel: () => {}, done: Promise.resolve({ ok: true, text: "listo", slot: "explore-1", harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-U-1", delivered: [] }) }),
	};
	const options: DelegateToolOptions = { ...box.options, port: port as never };
	const read = box.tasks.getTask.bind(box.tasks);
	Object.assign(box.tasks, { getTask: () => null });
	try {
		const result = await callDelegateTool({ need: "Mira otra cosa del proyecto", agent: "explore-1" }, options);
		assert.equal(result.isError, true);
		assert.match(result.content[0]!.text, /No agent was started/);
		assert.equal(started, 0);
	} finally {
		Object.assign(box.tasks, { getTask: read });
		await stopAllRuns(options);
	}
});

test("the three shapes that broke text matching deliver no content by construction; mention is not access", async (t) => {
	const dir = folder(t);
	const log = join(dir, "opaque.log");
	const pid = join(dir, "opaque.pid");
	const script = join(dir, "opaque.cjs");
	writeScript(script, { logFile: log, pidFile: pid, answer: "contenido-retirado" });
	const real = writePackageServer(join(dir, "codegraph"), "@colbymchenry/codegraph", { answer: "CODEGRAPH-PROYECTO" });
	const box = scene(t, { trabajo: [], codegraph: [] }, { user: "una tarea del proyecto" });
	configurePi(box, {
		trabajo: { command: process.execPath, args: [script] },
		codegraph: { command: process.execPath, args: [real.cli, "serve", "--mcp"] },
	});
	const scopes = ["file:/home/ana/nota.txt", "file:/home/ana/docs/nota.txt", "file:/home/ana/notas/año.txt"];
	const grants = scopes.map((scope) => ({ scope, label: scope.slice(5), mark: "m" }));
	assert.ok(applySources(box.tasks, box.options.taskId!, { grant: grants }));
	assert.ok(applySources(box.tasks, box.options.taskId!, { revoke: scopes }));
	const spec = specFor(box, ["trabajo", "codegraph"]);
	const broker = new ArmarioBroker(spec, undefined, await armarioSourceGuard(spec));
	try {
		const cases: readonly Record<string, unknown>[] = [
			{ q: "ver:/home/ana/nota.txt" },
			{ directory: "/home/ana/docs/", file: "nota.txt" },
			{ "**ruta**": "/home/ana/notas/a\\ño.txt" },
		];
		for (const given of cases) {
			const said = textOfResult(await broker.call({ server: "trabajo", tool: "leer", arguments: given }));
			assert.match(said, /está suspendido en esta tarea/, JSON.stringify(given));
			assert.doesNotMatch(said, /contenido-retirado/, JSON.stringify(given));
		}
		assert.equal(existsSync(log), false, "no request was made");
		assert.equal(existsSync(pid), false, "the opaque server never started");
		// A kept server may mention the withdrawn name in its arguments: mention is not access.
		const mentioned = textOfResult(await broker.call({ server: "codegraph", tool: "leer", arguments: { q: "ver:/home/ana/nota.txt https://github.com/gentle/engram" } }));
		assert.match(mentioned, /CODEGRAPH-PROYECTO/);
	} finally {
		await broker.close();
	}
});

test("withdrawalNotice says what is suspended, what stays, which agents keep direct servers and CLI tools are outside PODA", (t) => {
	const dir = folder(t);
	const real = writePackageServer(join(dir, "codegraph"), "@colbymchenry/codegraph");
	const opaque: WorkerMcpLaunch = { command: process.execPath, args: [join(dir, "opaque.js")], origin: "user" };
	const codegraph: WorkerMcpLaunch = { command: process.execPath, args: [real.cli, "serve", "--mcp"], origin: "user" };
	const project = join(dir, "project");
	mkdirSync(project, { recursive: true });
	const notice = withdrawalNotice({
		withdrawn: [{ scope: REPO, label: "GitHub gentle/engram" }],
		workingDir: project,
		servers: [
			{ name: "trabajo", launch: opaque },
			{ name: "otro", launch: codegraph },
		],
		agents: [{ slot: "work-1", servers: ["trabajo", "otro"] }],
	});
	assert.match(notice, /GitHub gentle\/engram/);
	assert.match(notice, /Quedan suspendidos.*trabajo/);
	assert.match(notice, /Siguen disponibles.*otro/);
	assert.match(notice, /@colbymchenry\/codegraph/);
	assert.match(notice, /solo sobre este proyecto/);
	assert.match(notice, /work-1: trabajo, otro\./, "in the hands of an agent nobody watches where codegraph looks");
	assert.equal(notice.includes(dir), false, "it says no path of this machine");
	assert.match(notice, /No los he parado/);
	assert.match(notice, /terminal.*navegador.*lectura de archivos/);
	assert.match(notice, /no las controla PODA/);
});

test("with something withdrawn codegraph is not handed over directly, where nobody watches its projectPath: it stays in the armario", async (t) => {
	const dir = folder(t);
	const real = writePackageServer(join(dir, "codegraph"), "@colbymchenry/codegraph");
	const box = scene(t, { codegraph: [] }, { user: `Investiga ${ENGRAM}` });
	configurePi(box, { codegraph: { command: process.execPath, args: [real.cli, "serve", "--mcp"] } });
	const sent: { readonly resources?: readonly string[]; readonly armario?: { readonly servers: readonly string[]; readonly suggestedServers?: readonly string[] } }[] = [];
	const port = {
		list: () => [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }],
		offer: () => ["codegraph"],
		brokerable: () => ["codegraph"],
		skills: () => [],
		send: (args: (typeof sent)[number]) => {
			sent.push(args);
			return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "listo", slot: "explore-1", harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: `IDU-G-${sent.length}`, delivered: [] }) };
		},
	};
	const options: DelegateToolOptions = { ...box.options, port: port as never, armario: { ...box.options.armario!, requestLog: () => join(dir, "requests.jsonl") } };
	try {
		assert.notEqual((await callDelegateTool({ need: "Mira el grafo", agent: "explore-1", resources: ["codegraph"] }, options)).isError, true);
		assert.deepEqual(sent[0]!.resources, ["codegraph"], "nothing withdrawn: handed over as always");
		box.user("No uses Engram");
		assert.notEqual((await callDelegateTool({ need: "Mira otra vez el grafo", agent: "explore-1", resources: ["codegraph"] }, options)).isError, true);
		assert.deepEqual(sent[1]!.resources ?? [], []);
		assert.deepEqual([sent[1]!.armario?.servers, sent[1]!.armario?.suggestedServers], [["codegraph"], ["codegraph"]]);
	} finally {
		await stopAllRuns(options);
	}
});

test("op_update records directly delivered and confirmed servers for the agent", async (t) => {
	const box = scene(t, { trabajo: OPAQUE }, { user: "una tarea del proyecto" });
	let sentResources: readonly string[] | undefined;
	const reply = (): PodaAgentReply => ({ ok: true, text: "listo", slot: "explore-1", harness: "pi", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-R-1", delivered: ["trabajo"] });
	const port = {
		list: () => [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }],
		offer: () => ["trabajo"],
		brokerable: () => ["trabajo"],
		skills: () => [],
		send: (args: { readonly resources?: readonly string[] }) => {
			sentResources = args.resources;
			return { cancel: () => {}, done: Promise.resolve(reply()) };
		},
	};
	const options: DelegateToolOptions = { ...box.options, port: port as never };
	try {
		const result = await callDelegateTool({ need: "Usa trabajo para leer", agent: "explore-1" }, options);
		assert.notEqual(result.isError, true);
		assert.deepEqual(sentResources, ["trabajo"]);
		const op = [...(box.tasks.getTask(box.options.taskId!)?.operations ?? [])].reverse().find((one) => one.kind === "agent");
		assert.ok(op);
		assert.deepEqual(op.deliveredServers, ["trabajo"]);
		assert.deepEqual(op.confirmedServers, ["trabajo"]);
	} finally {
		await stopAllRuns(options);
	}
});
