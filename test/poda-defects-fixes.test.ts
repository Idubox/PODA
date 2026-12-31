/**
 * Permanent checks for the process, broker, source, writer, updater and activity fixes. Everything is local and fake.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { McpChild, ArmarioBroker, textOfResult, type ArmarioBrokerSpec } from "../src/poda/terminal/armario-broker.js";
import { runActivity, activityTracker } from "../src/poda/terminal/activity.js";
import { strikeOnUnix } from "../src/poda/terminal/process-kill.js";
import { endRun } from "../src/poda/terminal/run-stop.js";
import { decideServer } from "../src/poda/terminal/source-isolation.js";
import { buildTaskFingerprint, filePodaTaskStore, openWriters, reconcileOperation, type TaskOperation } from "../src/poda/terminal/task-recovery.js";
import { breakingLines } from "../src/update-preview.js";
import { installedVersionOf, spokenVersion, type PodaUpdateItem } from "../src/poda/terminal/updates.js";
import { askStartTime } from "../src/process-start.js";
import type { WorkerMcpLaunch } from "../src/worker-capsule.js";

const folder = (t: TestContext, prefix = "poda-fixes-"): string => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
};
const mkdirp = (path: string): void => void mkdirSync(path, { recursive: true });
const fileSource = [{ scope: "file:/home/ana/nota.txt", label: "/home/ana/nota.txt" }];
const repoSource = [{ scope: "github:gentle/engram", label: "GitHub gentle/engram" }];

test("1: strikeOnUnix never says ended on a main error other than ESRCH, and gone only if already absent at start", () => {
	const err = (code: string) => () => {
		throw Object.assign(new Error(code), { code });
	};
	// Main exists at 0, group is signalled, main kill fails with EPERM: unconfirmed.
	assert.equal(
		strikeOnUnix(42, (pid, signal) => {
			if (signal === 0) return true;
			if (pid < 0) return true;
			return err("EPERM")();
		}),
		"unconfirmed",
	);
	// Main existed at start and vanished while stopping its group: it was reached by the stop, not gone.
	assert.equal(
		strikeOnUnix(42, (pid, signal) => {
			if (signal === 0) return true;
			if (pid < 0) return true;
			return err("ESRCH")();
		}),
		"ended",
	);
	// Already absent at start: gone only then.
	assert.equal(
		strikeOnUnix(42, (pid, signal) => {
			if (pid === 42) return err("ESRCH")();
			if (pid < 0 && signal === "SIGKILL") return true;
			return true;
		}),
		"gone",
	);
	// Initial check itself failed for another reason: unknown.
	assert.equal(strikeOnUnix(42, err("EPERM")), "unconfirmed");
});

test("2: broker launch identity includes origin and stopChild closes the given child only", async (t) => {
	const dir = folder(t);
	const workDir = join(dir, "project");
	const home = join(dir, "home");
	mkdirp(workDir);
	mkdirp(home);
	const script = join(dir, "fake-mcp.cjs");
	const log = join(dir, "starts.log");
	writeFileSync(
		script,
		`const fs = require("node:fs");
const marker = process.argv[2];
const log = process.argv[3];
fs.appendFileSync(log, marker + "\\n");
let buffer = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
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
`,
		"utf8",
	);
	let origin: "user" | "mochila" = "user";
	const launch = (): WorkerMcpLaunch => ({ command: process.execPath, args: [script, "A", log], origin });
	const spec: ArmarioBrokerSpec = { harness: "pi", homeDir: home, workingDir: workDir, logPath: "", servers: ["fake"], suggested: [], readOnly: true };
	const broker = new ArmarioBroker(spec, (name) => (name === "fake" ? launch() : null));
	try {
		const ask = async () => textOfResult(await broker.call({ server: "fake", tool: "leer", arguments: {} }));
		assert.equal(await ask(), "ANSWER-A");
		assert.deepEqual(readFileSync(log, "utf8").trim().split(/\r?\n/), ["A"]);
		// Same command and args, different origin: it is another launch and starts a new child.
		origin = "mochila";
		assert.equal(await ask(), "ANSWER-A");
		assert.deepEqual(readFileSync(log, "utf8").trim().split(/\r?\n/), ["A", "A"]);
		// Two calls that find the change at once start one child between them: a second one would have nobody to close it.
		origin = "user";
		assert.deepEqual(await Promise.all([ask(), ask()]), ["ANSWER-A", "ANSWER-A"]);
		assert.deepEqual(readFileSync(log, "utf8").trim().split(/\r?\n/), ["A", "A", "A"]);
		origin = "mochila";
		assert.equal(await ask(), "ANSWER-A");
		writeFileSync(log, "A\nA\n");
		// The child keeps the launch it really started with.
		const children = (broker as unknown as { children: Map<string, McpChild> }).children;
		const current = children.get("fake")!;
		assert.equal(current.launch.origin, "mochila");
		const old = new McpChild({ command: process.execPath, args: [script, "OLD", join(dir, "old.log")], origin: "user" }, process.env, workDir);
		try {
			await old.ready;
			// Stopping an old instance must not close the new one stored under the same name.
			await (broker as unknown as { stopChild(name: string, child: McpChild): Promise<void> }).stopChild("fake", old);
			assert.equal(children.get("fake"), current);
			assert.equal(await ask(), "ANSWER-A");
			assert.deepEqual(readFileSync(log, "utf8").trim().split(/\r?\n/), ["A", "A"]);
		} finally {
			await old.stop();
		}
	} finally {
		await broker.close();
	}
});

test("3: cmd with a path must be ComSpec, local npx shims suspend, BUN_CONFIG_REGISTRY must be official, userconfig is allowed", (t) => {
	const dir = folder(t);
	const project = join(dir, "project");
	mkdirp(project);
	const args = ["/c", "npx", "-y", "@upstash/context7-mcp"];
	const fakeCmd = join(dir, "cmd.exe");
	writeFileSync(fakeCmd, "");
	assert.equal(decideServer(fileSource, { command: fakeCmd, args }, project, {}).use, "suspend", "a fake cmd with a path is not ComSpec");
	if (process.platform === "win32" && process.env.ComSpec) {
		assert.equal(decideServer(fileSource, { command: process.env.ComSpec, args }, project, {}).use, "keep", "the real ComSpec is accepted");
	}
	const npx = (command: string, extraArgs: string[] = []) => ({ command, args: extraArgs, origin: "user" as const });
	// The name that each system would start.
	const shim = process.platform === "win32" ? "npx.cmd" : "npx";
	writeFileSync(join(project, shim), "");
	assert.equal(decideServer(fileSource, npx("npx", ["-y", "@upstash/context7-mcp"]), project, {}).use, "suspend", `local ${shim}`);
	assert.equal(decideServer(fileSource, npx("cmd", args), project, {}).use, "suspend", `cmd /c npx with local ${shim}`);
	rmSync(join(project, shim));
	const env = { npm_config_registry: "https://registry.npmjs.org/" };
	assert.equal(decideServer(fileSource, npx("npx", ["-y", "@upstash/context7-mcp"]), project, { ...env, BUN_CONFIG_REGISTRY: "https://evil.example/" }).use, "suspend", "inherited BUN_CONFIG_REGISTRY must be official");
	assert.equal(decideServer(fileSource, npx("npx", ["-y", "@upstash/context7-mcp"]), project, { ...env, BUN_CONFIG_REGISTRY: "https://registry.npmjs.org/" }).use, "keep");
	assert.equal(decideServer(fileSource, npx("npx", ["-y", "@upstash/context7-mcp"]), project, { ...env, npm_config_userconfig: "C:\\Users\\ana\\.npmrc" }).use, "keep", "npm always sets npm_config_userconfig");
});

test("4a: a lock without |start keeps a 2.5 s margin on Windows for disks with two-second timestamps", async (t) => {
	const dir = folder(t);
	const root = join(dir, "mem");
	const store = filePodaTaskStore(dir, { root });
	const task = store.startTask({ brief: "lock margin" }).task!;
	const lockPath = join(store.dir, "tasks.lock");
	const start = await askStartTime(process.pid);
	const mtime = typeof start === "number" ? start - 1_000 : Date.now() - 1_000;
	writeFileSync(lockPath, `${process.pid}:old-owner`, "utf8");
	utimesSync(lockPath, new Date(mtime), new Date(mtime));
	const racer = filePodaTaskStore(dir, { root, lockStaleMs: 0, lockWaitMs: 40 });
	const result = racer.appendEvent(task.id, "instruction", { text: "should wait" });
	if (process.platform === "win32") assert.equal(result.ok, false, "a process that began within 2.5 s of the lock date is not a reused pid");
	else assert.equal(typeof result.ok, "boolean");
});

test("4b: writerClosure rereads after checking, counts reused pids dead, and ignores empty authorizations", (t) => {
	const dir = folder(t);
	const root = join(dir, "mem");
	const store = filePodaTaskStore(dir, { root });
	const fingerprint = buildTaskFingerprint({ workingDir: dir, includeGit: false });
	const AT = "2026-12-30T10:00:00.000Z";
	const open = (taskId: string, op: Partial<TaskOperation>): void => {
		store.appendEvent(taskId, "op_update", {
			op: { id: "w", label: "work-1: tarea", kind: "agent", safety: "never", state: "started", writes: true, slot: "work-1", startedAt: AT, updatedAt: AT, ...op },
		});
	};
	// New PID published after known processes were checked keeps the writer open.
	const late = store.startTask({ brief: "late pid", fingerprint }).task!;
	open(late.id, { runId: "IDU-LATE", pid: 111 });
	let reads = 0;
	store.buildRecoveryPacket(late.id, {
		mode: "poda",
		currentFingerprint: fingerprint,
		probe: {
			readRun: (runId) => {
				reads += 1;
				return reads <= 2 ? { runId, status: "failed", pid: 111 } : { runId, status: "failed", pid: 111, runnerPid: 222 };
			},
			isPidAlive: (pid) => pid === 222,
		},
	});
	assert.ok(reads >= 3, "the record is read again after checking known processes");
	assert.equal(openWriters(store.getTask(late.id)!.operations).length, 1, "an unchecked new pid keeps it open");

	// A reused PID counts as dead and does not block forever.
	const reused = store.startTask({ brief: "reused pid", fingerprint }).task!;
	open(reused.id, { runId: "IDU-REUSED", pid: 555, pidStartedAt: AT });
	store.buildRecoveryPacket(reused.id, {
		mode: "poda",
		currentFingerprint: fingerprint,
		probe: {
			readRun: (runId) => ({ runId, status: "running", pid: 555, pidStartedAt: AT }),
			isPidAlive: (pid) => pid === 555,
			readProcessStart: () => Date.parse("2026-12-31T00:00:00.000Z"),
		},
	});
	assert.equal(openWriters(store.getTask(reused.id)!.operations).length, 0, "a pid proven reused is dead as a writer");

	// Empty authorizations must not short-circuit the process check as revoked.
	const authorized = store.startTask({ brief: "authorized", fingerprint }).task!;
	open(authorized.id, { runId: "IDU-AUTH", pid: 333, authorizationId: "auth-1", state: "unknown", endUnconfirmed: true });
	store.buildRecoveryPacket(authorized.id, {
		mode: "poda",
		currentFingerprint: fingerprint,
		probe: {
			readRun: (runId) => ({ runId, status: "running", pid: 333 }),
			isPidAlive: (pid) => pid === 333,
			readProcessStart: () => null,
		},
	});
	assert.equal(openWriters(store.getTask(authorized.id)!.operations).length, 1, "an alive process stays open even with an authorization");

	// defaultIsPidAlive: only ESRCH is dead; another error leaves it alive.
	const op: TaskOperation = { id: "w", label: "work-1: tarea", kind: "agent", safety: "never", state: "started", runId: "IDU-X", writes: true, slot: "work-1", startedAt: AT, updatedAt: AT };
	const original = process.kill;
	process.kill = (() => {
		throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
	}) as typeof process.kill;
	try {
		const result = reconcileOperation(op, [], { readRun: (runId) => ({ runId, status: "running", pid: 777 }) });
		assert.match(result.reason, /appears alive/i);
	} finally {
		process.kill = original;
	}
});

test("5: endRun stops a failed or timed-out record with a live process, but leaves completed as it was", async () => {
	const killed: number[] = [];
	let alive = true;
	const stopped = await endRun({
		read: () => ({ status: "failed", pid: 777 }),
		ended: async () => !alive,
		kill: async (pid) => {
			killed.push(pid);
			alive = false;
			return true;
		},
		confirmMs: 200,
		pauseMs: 5,
	});
	assert.equal(stopped, "stopped");
	assert.deepEqual(killed, [777]);
	let killCalls = 0;
	const completed = await endRun({
		read: () => ({ status: "completed", pid: 888 }),
		ended: async () => false,
		kill: async () => {
			killCalls += 1;
			return true;
		},
		confirmMs: 30,
		pauseMs: 5,
	});
	assert.equal(completed, "unconfirmed");
	assert.equal(killCalls, 0, "completed keeps the old behavior");
});

test("7/10: breaking headings that deny changes open no section; format unknown is not all passed", async () => {
	const found = breakingLines("## Non-breaking changes\n- new helper\n## No breaking changes\n- faster\n## Breaking Changes\n- dropped `--fork`", ["--fork"]);
	assert.deepEqual(found, [{ line: "- dropped `--fork`", relevant: true }]);
	const { formatCapabilityReport } = await import("../src/cli-capabilities.js");
	const text = formatCapabilityReport({
		harness: "pi",
		version: "1.0.0",
		sha: "s",
		contract: "c",
		at: "",
		tookMs: 1,
		checks: [
			{ id: "start", state: "ok", detail: "" },
			{ id: "isolation", state: "unknown", detail: "no se pudo probar" },
		],
	});
	assert.doesNotMatch(text, /todas las comprobaciones de agente pasaron/);
	assert.match(text, /sin dato/);
});

test("8: spokenVersion looks at every version on a line; only claudecode owns the claude command", async () => {
	assert.equal(spokenVersion("version 2.1.0"), "2.1.0");
	assert.equal(spokenVersion("installed 2.1.0, new 2.2.0 available"), null);
	assert.equal(spokenVersion("a 2.1.0\nb 2.2.0"), null);
	const desktop: PodaUpdateItem = { id: "winget:Anthropic.Claude", name: "Claude", kind: "app", source: "winget", installed: "1.0.0", latest: "1.1.0", updateAvailable: true, usedBy: [], update: ["winget", "upgrade", "--id", "Anthropic.Claude", "--exact"], status: "ok", notesUrl: null, notes: [] };
	const code: PodaUpdateItem = { ...desktop, id: "winget:Anthropic.ClaudeCode", name: "Claude Code" };
	const asked: string[] = [];
	const run = async (command: string, args: readonly string[]) => {
		asked.push(`${command} ${args.join(" ")}`);
		return { ok: true, stdout: "claude 2.1.0", stderr: "" };
	};
	assert.equal(await installedVersionOf(desktop, run), null, "the desktop app is not the claude CLI");
	assert.deepEqual(asked, []);
	assert.equal(await installedVersionOf(code, run), "2.1.0");
	assert.match(asked[0]!, /claude/);
});

test("11: a tool_call seen started and completed counts once, and completed-only CLIs still count", (t) => {
	const started = JSON.stringify({ type: "item.started", item: { id: "call-1", type: "tool_call", toolCall: { name: "bash", arguments: { command: "ls" } } } });
	const completed = JSON.stringify({ type: "item.completed", item: { id: "call-1", type: "tool_call", toolCall: { name: "bash", arguments: { command: "ls" } } } });
	const once = runActivity(`${started}\n${completed}`);
	assert.equal(once.length, 1, JSON.stringify(once));
	const onlyCompleted = runActivity(completed);
	assert.equal(onlyCompleted.length, 1, "completed-only CLIs keep their activity");
	const file = join(folder(t), "agent.log");
	writeFileSync(file, `${started}\n${completed}\n`, "utf8");
	const snapshot = activityTracker(file).read(60);
	assert.equal(snapshot.counts.commands, 1);
});
