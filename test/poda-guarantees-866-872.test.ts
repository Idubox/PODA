/**
 * Permanent guarantees for #866 and #872: launch proof, broker launch identity, lock ownership and
 * writer closure, run-stop confirmation, and Unix process strike. Everything is fake and local.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ArmarioBroker, textOfResult, type ArmarioBrokerSpec } from "../src/poda/terminal/armario-broker.js";
import { strikeOnUnix } from "../src/poda/terminal/process-kill.js";
import { endRun } from "../src/poda/terminal/run-stop.js";
import { decideServer, type SourceGuard } from "../src/poda/terminal/source-isolation.js";
import { buildTaskFingerprint, filePodaTaskStore, openWriters } from "../src/poda/terminal/task-recovery.js";
import type { WorkerMcpLaunch } from "../src/worker-capsule.js";

const folder = (t: TestContext, prefix = "poda-guarantees-"): string => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
};
const mkdirp = (path: string): void => { mkdirSync(path, { recursive: true }); };
const MODULE = "ok";

function packageFiles(dir: string, packageName: string, options: { readonly nested?: boolean; readonly code?: string } = {}): string {
	const base = options.nested === false ? dir : join(dir, "node_modules", ...packageName.split("/"));
	mkdirp(join(base, "dist"));
	writeFileSync(join(base, "package.json"), JSON.stringify({ name: packageName, version: "1.0.0", bin: { fake: "dist/cli.js" } }));
	const cli = join(base, "dist", "cli.js");
	writeFileSync(cli, options.code ?? MODULE);
	return cli;
}

const repoSource = [{ scope: "github:gentle/engram", label: "GitHub gentle/engram" }];
const fileSource = [{ scope: "file:/home/ana/nota.txt", label: "/home/ana/nota.txt" }];
const npxLaunch = (args: string[], over: Partial<WorkerMcpLaunch> = {}): WorkerMcpLaunch => ({ command: "npx", args, ...over });

test("A1: a package proof needs the real program inside node_modules/<package> and outside the project", (t) => {
	const dir = folder(t);
	const project = join(dir, "project");
	mkdirp(project);
	const inside = packageFiles(project, "@colbymchenry/codegraph");
	const insideLaunch: WorkerMcpLaunch = { command: process.execPath, args: [inside, "serve", "--mcp"], origin: "user" };
	assert.equal(decideServer(repoSource, insideLaunch, project, {}).use, "suspend", "the program lives inside the project it would serve");
	const plain = join(dir, "plain", "@colbymchenry", "codegraph");
	const plainCli = packageFiles(plain, "@colbymchenry/codegraph", { nested: false });
	assert.equal(decideServer(repoSource, { command: process.execPath, args: [plainCli, "serve", "--mcp"] }, project, {}).use, "suspend", "outside node_modules is not the package");
	const store = join(dir, "store", "node_modules", ".pnpm", "@colbymchenry+codegraph@1.0.0");
	const storeCli = packageFiles(store, "@colbymchenry/codegraph");
	assert.equal(decideServer(repoSource, { command: process.execPath, args: [storeCli, "serve", "--mcp"] }, project, {}).use, "keep", "the real path inside the pnpm store is proven");
});

test("A2: npx-like tools are not proven with a local dependency or a cwd that leaves the project", (t) => {
	const dir = folder(t);
	const project = join(dir, "project");
	mkdirp(project);
	// A local dependency in a parent folder would be the one npx starts.
	packageFiles(dir, "@upstash/context7-mcp");
	assert.equal(decideServer(fileSource, npxLaunch(["-y", "@upstash/context7-mcp"]), project, {}).use, "suspend", "local dependency in parent");
	const clean = join(dir, "clean");
	const outside = join(dir, "outside");
	mkdirp(clean);
	mkdirp(outside);
	assert.equal(decideServer(fileSource, npxLaunch(["-y", "@upstash/context7-mcp"], { cwd: "../outside" }), clean, {}).use, "suspend", "custom cwd leaves the working folder");
});

test("A3: the real delivered environment is inspected, and pnpm's official npm_config is accepted", (t) => {
	const dir = folder(t);
	const project = join(dir, "project");
	mkdirp(project);
	const dlx: WorkerMcpLaunch = { command: "pnpm", args: ["dlx", "@upstash/context7-mcp"], origin: "user" };
	assert.equal(decideServer(fileSource, npxLaunch(["-y", "@upstash/context7-mcp"]), project, { NODE_OPTIONS: "--require ./evil.js" }).use, "suspend", "inherited NODE_OPTIONS loads another program");
	assert.equal(decideServer(fileSource, npxLaunch(["-y", "@upstash/context7-mcp"]), project, { npm_config_registry: "https://evil.example/" }).use, "suspend", "inherited registry is not official");
	assert.equal(decideServer(fileSource, npxLaunch(["-y", "@upstash/context7-mcp"]), project, { npm_config_registry: "https://registry.npmjs.org/", npm_config_user_agent: "pnpm/10", npm_config_node_version: "22" }).use, "keep", "pnpm run environment is accepted");
	assert.equal(decideServer(fileSource, dlx, project, { npm_config_registry: "https://registry.npmjs.org/", npm_config_node_agent: "x" }).use, "keep", "pnpm dlx with official environment");
	assert.equal(decideServer(fileSource, npxLaunch(["-y", "@upstash/context7-mcp"], { env: { npm_config_registry: "https://registry.npmjs.org/" } }), project, {}).use, "keep", "an official registry set by the launch is harmless");
	assert.equal(decideServer(fileSource, npxLaunch(["-y", "@upstash/context7-mcp"], { env: { npm_config_prefix: "/tmp/prefix" } }), project, {}).use, "suspend", "prefix set by the launch changes what is installed");
	for (const [name, value] of [["npm_config_node_options", "--require ./evil.js"], ["npm_config_script_shell", "evil"], ["npm_config_@upstash:registry", "https://evil.example/"], ["NODE_OPTIONS", "--max-old-space-size=100"], ["PATH", "/tmp"]] as const) {
		assert.equal(decideServer(fileSource, npxLaunch(["-y", "@upstash/context7-mcp"], { env: { [name]: value } }), project, {}).use, "suspend", `${name} of its own`);
	}
	for (const [name, value] of [["npm_config_node_options", "--require ./evil.js"], ["NPM_CONFIG_@upstash:registry", "https://evil.example/"]] as const) {
		assert.equal(decideServer(fileSource, npxLaunch(["-y", "@upstash/context7-mcp"]), project, { [name]: value }).use, "suspend", `${name} inherited`);
	}
	const cli = packageFiles(join(dir, "ctx"), "@upstash/context7-mcp");
	const contextLaunch: WorkerMcpLaunch = { command: process.execPath, args: [cli], origin: "user" };
	assert.equal(decideServer(fileSource, contextLaunch, project, { NODE_OPTIONS: "--import ./evil.mjs" }).use, "suspend", "inherited --import for a package launcher");
	assert.equal(decideServer(fileSource, contextLaunch, project, {}).use, "keep");
});

test("A4: only cmd /c npx -y @upstash/context7-mcp is normalized, without shell metacharacters", (t) => {
	const dir = folder(t);
	const project = join(dir, "project");
	mkdirp(project);
	assert.equal(decideServer(fileSource, { command: "cmd", args: ["/c", "npx", "-y", "@upstash/context7-mcp"] }, project, {}).use, "keep");
	assert.equal(decideServer(fileSource, { command: "cmd.exe", args: ["/C", "npx", "-y", "@upstash/context7-mcp"] }, project, {}).use, "keep");
	for (const args of [
		["/c", "npx", "-y", "@upstash/context7-mcp", "&", "calc"],
		["/c", "npx", "-y", "@upstash/context7-mcp|calc"],
		["/c", "npx", "-y", "@upstash/context7-mcp>out"],
		["/c", "npx", "-y", "@upstash/context7-mcp^echo"],
		["/c", "npx", "-y", "@upstash/context7-mcp%PATH%"],
		["/c", "npx", "-y", '@upstash/context7-mcp"'],
		["/c", "npx", "-y", "@upstash/context7-mcp\nwhoami"],
		["/c", "npx", "--yes", "@upstash/context7-mcp"],
	]) assert.equal(decideServer(fileSource, { command: "cmd", args }, project, {}).use, "suspend", args.join(" "));
});

function writeMcpScript(file: string): void {
	mkdirp(dirname(file));
	writeFileSync(file, `
const fs = require("node:fs");
const marker = process.argv[2];
const log = process.argv[3];
fs.appendFileSync(log, marker + "\\n");
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
    else if (m.method === "tools/list") send({ id: m.id, result: { tools: [{ name: "leer", description: "fake", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] } });
    else if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: "ANSWER-" + marker }] } });
  }
});
process.stdin.on("end", () => process.exit(0));
`, "utf8");
}

test("B: a broker child is reused only with its launch and withdrawal is checked against the child in use", async (t) => {
	const dir = folder(t);
	const workDir = join(dir, "project");
	const home = join(dir, "home");
	mkdirp(workDir);
	mkdirp(home);
	const script = join(dir, "fake-mcp.cjs");
	const log = join(dir, "starts.log");
	writeMcpScript(script);
	let marker = "A";
	let suspendedMarker: string | null = null;
	const guard: SourceGuard = (_server, launch) => (suspendedMarker && launch?.args?.[1] === suspendedMarker ? { use: "suspend", scopes: [], reason: "retirado" } : null);
	const spec: ArmarioBrokerSpec = { harness: "pi", homeDir: home, workingDir: workDir, logPath: "", servers: ["fake"], suggested: [], readOnly: true };
	const broker = new ArmarioBroker(spec, (name) => (name === "fake" ? { command: process.execPath, args: [script, marker, log] } : null), guard);
	try {
		const ask = async () => textOfResult(await broker.call({ server: "fake", tool: "leer", arguments: {} }));
		assert.equal(await ask(), "ANSWER-A");
		assert.equal(await ask(), "ANSWER-A");
		assert.deepEqual(readFileSync(log, "utf8").trim().split(/\r?\n/), ["A"], "same launch reuses the child");
		marker = "B";
		assert.equal(await ask(), "ANSWER-B", "a different launch stops the old child and starts another");
		assert.deepEqual(readFileSync(log, "utf8").trim().split(/\r?\n/), ["A", "B"]);
		// Stored C is suspended while configured D is allowed: C must not be used.
		marker = "C";
		assert.equal(await ask(), "ANSWER-C");
		marker = "D";
		suspendedMarker = "C";
		assert.equal(await ask(), "ANSWER-D");
		assert.deepEqual(readFileSync(log, "utf8").trim().split(/\r?\n/), ["A", "B", "C", "D"]);
	} finally {
		await broker.close();
	}
});

test("C1: takeover under the guard reconfirms from the same descriptor and fresh lock is not stolen", (t) => {
	const dir = folder(t);
	const root = join(dir, "mem");
	const store = filePodaTaskStore(dir, { root });
	const task = store.startTask({ brief: "lock race" }).task!;
	const lockPath = join(store.dir, "tasks.lock");
	const deadOwner = "999999:old-owner";
	writeFileSync(lockPath, deadOwner, "utf8");
	const old = new Date(Date.now() - 120_000);
	utimesSync(lockPath, old, old);
	let raced = false;
	const racer = filePodaTaskStore(dir, {
		root, lockStaleMs: 60_000, lockWaitMs: 100,
		lockBeforeGuardCheck: () => {
			if (raced) return;
			raced = true;
			writeFileSync(lockPath, deadOwner, "utf8");
			const now = new Date();
			utimesSync(lockPath, now, now);
		},
	});
	const result = racer.appendEvent(task.id, "instruction", { text: "no debe entrar" });
	assert.equal(raced, true);
	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /busy/i);
	assert.equal(readFileSync(lockPath, "utf8"), deadOwner, "the fresh lock belongs to its owner");
});

test("C2: without hard links entering requires the path to still have its own owner after writing", (t) => {
	const dir = folder(t);
	const root = join(dir, "mem");
	const store = filePodaTaskStore(dir, { root });
	const task = store.startTask({ brief: "no links" }).task!;
	const lockPath = join(store.dir, "tasks.lock");
	let swapped = false;
	const noLinks = filePodaTaskStore(dir, {
		root, lockWaitMs: 80, lockStaleMs: 60_000,
		linkFile: () => { throw Object.assign(new Error("EPERM: no hard links"), { code: "EPERM" }); },
		lockAfterWrite: () => {
			if (swapped) return;
			swapped = true;
			writeFileSync(lockPath, "stranger:owner", "utf8");
		},
	});
	const result = noLinks.appendEvent(task.id, "instruction", { text: "no debe entrar" });
	assert.equal(swapped, true);
	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /busy/i);
	assert.equal(readFileSync(lockPath, "utf8"), "stranger:owner", "the stranger's lock is not overwritten");
});

test("C3: a failed release retries with the exact token in the background and forgets it on release", async (t) => {
	const dir = folder(t);
	const root = join(dir, "mem");
	const store = filePodaTaskStore(dir, { root });
	const task = store.startTask({ brief: "release retry" }).task!;
	const lockPath = join(store.dir, "tasks.lock");
	let failing = true;
	const flaky = filePodaTaskStore(dir, {
		root, lockWaitMs: 500, lockStaleMs: 60_000,
		renameFile: (from, to) => {
			if (failing && from === lockPath) throw Object.assign(new Error("EPERM: busy"), { code: "EPERM" });
			renameSync(from, to);
		},
	});
	const result = flaky.appendEvent(task.id, "instruction", { text: "uno" });
	assert.equal(result.ok, true);
	assert.equal(existsSync(lockPath), true, "the failed release left the lock");
	assert.match(readFileSync(lockPath, "utf8"), new RegExp(`^${process.pid}:`));
	failing = false;
	const until = Date.now() + 1_500;
	while (existsSync(lockPath) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(existsSync(lockPath), false, "a background retry removed its own lock");
});

test("C4: a runner that publishes its PID between reads keeps the writer open", (t) => {
	const dir = folder(t);
	const root = join(dir, "mem");
	const store = filePodaTaskStore(dir, { root });
	const fingerprint = buildTaskFingerprint({ workingDir: dir, includeGit: false });
	const task = store.startTask({ brief: "writer race", fingerprint }).task!;
	const AT = "2026-12-30T10:00:00.000Z";
	store.appendEvent(task.id, "op_update", {
		op: { id: "writer-race", label: "work-1: tarea", kind: "agent", safety: "never", state: "started", writes: true, slot: "work-1", runId: "IDU-RACE-PID", files: [], startedAt: AT, updatedAt: AT },
	});
	let calls = 0;
	const livePid = 424242;
	const probe = {
		readRun: (runId: string) => {
			calls += 1;
			return calls === 1 ? { runId, status: "failed" } : { runId, status: "failed", runnerPid: livePid };
		},
		isPidAlive: (pid: number) => pid === livePid,
	};
	store.buildRecoveryPacket(task.id, { mode: "poda", currentFingerprint: fingerprint, probe });
	assert.ok(calls >= 2, "the record was read again before closing");
	assert.equal(openWriters(store.getTask(task.id)!.operations).length, 1, "a published live PID is not closed");
});

test("D: endRun probes known processes even when the record already says finished", async (t) => {
	const dir = folder(t);
	assert.ok(dir);
	const remaining = await endRun({
		read: () => ({ status: "completed", pid: 424242 }),
		ended: async () => false,
		kill: async () => false,
		confirmMs: 20,
		pauseMs: 5,
	});
	assert.equal(remaining, "unconfirmed", "a completed record with a remaining process is unconfirmed");
	let endedCalls = 0;
	const checked = await endRun({
		read: () => ({ status: "failed", pid: 424242 }),
		ended: async () => { endedCalls += 1; return true; },
		kill: async () => false,
		confirmMs: 30,
		pauseMs: 5,
	});
	assert.equal(checked, "finished");
	assert.equal(endedCalls, 1, "the process was asked about");
	const noPid = await endRun({ read: () => ({ status: "completed" }), ended: async () => { throw new Error("not probed"); }, confirmMs: 20, pauseMs: 5 });
	assert.equal(noPid, "finished", "no known process keeps the old behavior");
});

test("E: strikeOnUnix says gone when the main process was already gone, after signalling its group", () => {
	const calls: { readonly pid: number; readonly signal: "SIGKILL" | 0 }[] = [];
	const kill = (pid: number, signal: "SIGKILL" | 0): unknown => {
		calls.push({ pid, signal });
		if (pid === 42) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
		return true;
	};
	assert.equal(strikeOnUnix(42, kill), "gone");
	assert.ok(calls.some((call) => call.pid === -42 && call.signal === "SIGKILL"), "the group was signalled");
});
