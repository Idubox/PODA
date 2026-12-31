import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { delimiter, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { unwrapCmdExecutable } from "../src/cmdline.js";
import { buildWorkerSpawnEnv } from "../src/runner.js";
import { IDLE_WARNING_MS } from "../src/poda/terminal/agent-runs.js";
import type { PodaAgentCall, PodaAgentGlance, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { opencodeCleanConfig } from "../src/poda/terminal/clean-clis.js";
import { PodaConversation, mergeSessionTail } from "../src/poda/terminal/conversation.js";
import { callDelegateTool, waitStatsOf, type DelegateToolOptions, type DelegateToolResult } from "../src/poda/terminal/delegate-server.js";
import { idupiInfoPort } from "../src/poda/terminal/info.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { findRealEngramBinary } from "../src/worker-memory.js";

const say = (result: DelegateToolResult): string => result.content[0]!.text;
const flush = async (ticks = 5) => {
	for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
};

test("engram shim: absent real Engram never injects readonly-engram-bin and strips inherited shim; present real Engram keeps read-only shim", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-engram-guard-"));
	try {
		const iduHome = join(root, "idu");
		const shimDir = join(iduHome, "runtime", "readonly-engram-bin");
		const emptyPath = join(root, "empty-bin");
		const realBinDir = join(root, "real-bin");
		mkdirSync(shimDir, { recursive: true });
		mkdirSync(emptyPath, { recursive: true });
		mkdirSync(realBinDir, { recursive: true });
		const shimExe = join(shimDir, process.platform === "win32" ? "engram.exe" : "engram");
		writeFileSync(shimExe, "dummy-shim-never-executed", "utf8");

		// 1. Engram absent: even if a parent worker passed shimDir on PATH/ENGRAM_BIN, it is stripped and not re-injected.
		assert.equal(findRealEngramBinary({ PATH: `${shimDir}${delimiter}${emptyPath}`, ENGRAM_BIN: shimExe }, shimDir), null);
		const absentEnv = buildWorkerSpawnEnv(
			{
				harness: "pi",
				args: [],
				env: {
					IDU_WORKER: "true",
					IDU_WORKER_ENGRAM_WRITE: "false",
					ENGRAM_BIN: shimExe,
					IDU_ENGRAM_SHIM_DIR: shimDir,
					IDU_REAL_ENGRAM_BIN: shimExe,
					PATH: `${shimDir}${delimiter}${emptyPath}`,
				},
			},
			{},
			root,
			iduHome,
		);
		const absentPathKey = Object.keys(absentEnv).find((k) => k.toLowerCase() === "path") ?? "PATH";
		assert.equal(
			(absentEnv[absentPathKey] ?? "").toLowerCase().includes(resolve(shimDir).toLowerCase()),
			false,
			"absent Engram must not keep readonly-engram-bin on PATH",
		);
		assert.equal(absentEnv.ENGRAM_BIN, undefined);
		assert.equal(absentEnv.IDU_ENGRAM_SHIM_DIR, undefined);
		assert.equal(absentEnv.IDU_REAL_ENGRAM_BIN, undefined);
		assert.equal(existsSync(shimExe), true, "never deletes binaries on disk");

		// 2. Engram present on PATH (dummy file, never executed): read-only shim is prepended and ENGRAM_BIN points to it.
		const dummyReal = join(realBinDir, process.platform === "win32" ? "engram.exe" : "engram");
		writeFileSync(dummyReal, "dummy-real-never-executed", { encoding: "utf8", mode: 0o755 });
		assert.equal(findRealEngramBinary({ PATH: `${shimDir}${delimiter}${realBinDir}` }, shimDir), dummyReal);
		const presentEnv = buildWorkerSpawnEnv(
			{
				harness: "pi",
				args: [],
				env: {
					IDU_WORKER: "true",
					IDU_WORKER_ENGRAM_WRITE: "false",
					ENGRAM_BIN: dummyReal,
					PATH: realBinDir,
				},
			},
			{},
			root,
			iduHome,
		);
		const presentPathKey = Object.keys(presentEnv).find((k) => k.toLowerCase() === "path") ?? "PATH";
		assert.equal(
			(presentEnv[presentPathKey] ?? "").split(delimiter)[0]?.toLowerCase(),
			resolve(shimDir).toLowerCase(),
			"installed Engram must prepend read-only shim",
		);
		assert.equal(presentEnv.ENGRAM_BIN?.toLowerCase(), resolve(shimExe).toLowerCase());
		assert.equal(presentEnv.IDU_REAL_ENGRAM_BIN, dummyReal);
		assert.equal(presentEnv.IDU_ENGRAM_SHIM_DIR?.toLowerCase(), resolve(shimDir).toLowerCase());
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("/resumen continuity: synthetic long brief with START/MIDDLE/END markers across record, truncation, crash, and mergeSessionTail", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-resume-synthetic-"));
	try {
		const workDir = join(root, "proj");
		mkdirSync(workDir, { recursive: true });
		const memory = filePodaProjectMemory(workDir, join(root, "mem"));
		const START = "MARKER_START_ALPHA";
		const MID = "MARKER_MID_BETA";
		const END = "MARKER_END_OMEGA";

		// 1. Long brief within MAX_TEXT (12k chars): preserved intact on normal close.
		const normalBrief = `${START}\n${"a".repeat(6_000)}\n${MID}\n${"b".repeat(5_900)}\n${END}`;
		memory.record("antigravity", "ses-normal", normalBrief, "ok-1");
		const normalTail = memory.tail("antigravity", "ses-normal");
		assert.equal(normalTail.length, 2);
		assert.ok(normalTail[0]!.text.includes(START) && normalTail[0]!.text.includes(MID) && normalTail[0]!.text.includes(END));

		// 2. Brief exceeding MAX_TEXT (45k chars): cutSessionText drops END marker.
		const hugeBrief = `${START}\n${"x".repeat(22_000)}\n${MID}\n${"y".repeat(23_000)}\n${END}`;
		memory.record("antigravity", "ses-huge", hugeBrief, "ok-huge");
		const hugeUser = memory.tail("antigravity", "ses-huge")[0]!.text;
		assert.ok(hugeUser.includes(START) && hugeUser.includes(MID));
		assert.equal(hugeUser.includes(END), false, "over 40k chars drops END marker");
		assert.match(hugeUser, /\[cut: \d+ characters\]$/);

		// 3. After >10 exchanges (20 messages), oldest exchange (original brief) is omitted from tail.
		for (let i = 0; i < 11; i++) memory.record("antigravity", "ses-normal", `follow-up-${i}`, `reply-${i}`);
		const agedTail = memory.tail("antigravity", "ses-normal");
		assert.equal(agedTail.length, 20);
		assert.match(agedTail[0]!.text, /earlier messages omitted/);
		assert.equal(agedTail.some((m) => m.text.includes(START)), false, "MAX_MESSAGES=20 drops oldest brief");

		// 4. info.sessionTail only reads Claude sessions, never Antigravity.
		const info = idupiInfoPort({ home: root });
		assert.deepEqual(info.sessionTail("antigravity", "123e4567-e89b-42d3-a456-426614174000", workDir), []);

		// 5. Crashed/failed turn in PodaConversation is NOT recorded in project-memory.ts.
		let chatState!: PodaChatState;
		const sentCalls: Array<{ text: string; sessionId: string | null }> = [];
		const conv = new PodaConversation(
			{
				chat: () => chatState,
				setChat: (change) => {
					chatState = { ...chatState, ...change };
				},
				notify: () => {},
				openMissions: () => {},
				openKeys: () => {},
				quit: () => {},
			},
			{
				workingDir: workDir,
				branch: "main",
				isSecret: () => false,
				guardOk: () => true,
				memory,
				agents: { list: () => [], send: () => ({ cancel: () => {}, done: Promise.reject(new Error("unused")) }) },
				info: {
					...info,
					runs: () => [],
					changes: async () => [],
					diff: async () => "",
					list: async () => "",
					copy: async () => false,
					status: async () => [],
					sessions: () => [],
					quota: async () => [],
					stopRuns: async () => [],
					cliSessions: () => [],
				},
				orchestrator: {
					clis: () => [{ name: "antigravity", available: true, clean: true }],
					send: ({ text, sessionId }) => {
						sentCalls.push({ text, sessionId });
						const ok = !text.includes("CRASH_NOW");
						return {
							cancel: () => {},
							done: Promise.resolve({
								ok,
								text: ok ? "saved" : "crashed",
								slot: "principal",
								harness: "antigravity",
								model: "m",
								sessionId: "ses-crash",
								durationMs: 10,
								tokens: null,
								notes: [],
								contextTokens: null,
							}),
						};
					},
				},
			},
		);
		chatState = conv.initialChat();
		chatState = { ...chatState, orchestrator: { cli: "antigravity", profile: "principal", model: "m", effort: "auto" } };
		// Normal turn saves.
		conv.paste("NORMAL_BRIEF");
		conv.press(undefined, { name: "return" });
		await flush(10);
		assert.equal(memory.tail("antigravity", "ses-crash").length, 2);
		// Failed turn does NOT save to project-memory.ts.
		conv.paste("CRASH_NOW_BRIEF");
		conv.press(undefined, { name: "return" });
		await flush(10);
		assert.equal(memory.tail("antigravity", "ses-crash").length, 2, "failed/crashed turn is not stored in project-memory");
		assert.equal(memory.tail("antigravity", "ses-crash").some((m) => m.text.includes("CRASH_NOW_BRIEF")), false);

		// 6. mergeSessionTail keeps longer transcript copy when remembered copy was cut.
		const merged = mergeSessionTail(
			[{ role: "user", text: `${START}\n… [cut: 100 characters]` }],
			[{ role: "user", text: `${START} ${END}` }],
		);
		assert.equal(merged[0]!.text, `${START} ${END}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("canary wait: global wait counts once across 3 active runs, tracks firstAlertDelayMs, and never loses an alert on simultaneous finish", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 5_000_000 });
	const agentsList: PodaAgentInfo[] = [
		{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
		{ slot: "explore-2", harness: "opencode", model: "m2", effort: null, role: "Exploración", canWrite: false },
		{ slot: "work-1", harness: "opencode", model: "m3", effort: null, role: "Trabajo", canWrite: true },
	];
	const fakes: Array<{ glance: PodaAgentGlance | null; finish: (reply?: Partial<PodaAgentReply>) => void }> = [];
	const port: PodaAgentPort = {
		list: () => agentsList,
		send: ({ slot }): PodaAgentCall => {
			let doneFn: (reply: PodaAgentReply) => void = () => {};
			const done = new Promise<PodaAgentReply>((resolve) => (doneFn = resolve));
			const idx = fakes.length + 1;
			const fake = {
				glance: { lastActivityAt: Date.now(), activity: ["→ read: ok.ts"], tokens: null } as PodaAgentGlance | null,
				finish: (reply: Partial<PodaAgentReply> = {}) =>
					doneFn({
						ok: true,
						text: `done-${idx}`,
						slot,
						harness: "opencode",
						model: "m",
						sessionId: null,
						durationMs: 1_000,
						tokens: null,
						notes: [],
						runId: `IDU-REG-${idx}`,
						...reply,
					}),
			};
			fakes.push(fake);
			return { cancel: () => {}, done, glance: () => fake.glance };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: "C:/isolated-reg-project",
		clean: false,
		parent: "poda-terminal:reg:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 600_000, stopMs: 200, canaryPollMs: 1_000 },
	};
	const ids = [];
	for (const slot of ["explore-1", "explore-2", "work-1"]) {
		const res = say(await callDelegateTool({ action: "start", need: `task-${slot}`, agent: slot }, options));
		ids.push(/^Started (\S+) /.exec(res)![1]!);
	}
	const [id1, id2, id3] = ids as [string, string, string];

	// Agent 1 goes idle past IDLE_WARNING_MS while nobody is waiting, so alert delay > 0 when wait starts.
	t.mock.timers.tick(IDLE_WARNING_MS + 15_000);
	fakes[1]!.glance = { lastActivityAt: Date.now(), activity: ["→ read: alive2.ts"], tokens: null };
	fakes[2]!.glance = { lastActivityAt: Date.now(), activity: ["→ read: alive3.ts"], tokens: null };
	const wAlert = await callDelegateTool({ action: "wait" }, options);
	assert.match(say(wAlert), /Canary alert[\s\S]*no activity/);
	const stats1 = waitStatsOf(options.runs!.get(id1)!)!;
	assert.equal(stats1.anomalies, 1);
	assert.equal(stats1.firstAnomalyMs, IDLE_WARNING_MS);
	assert.equal(stats1.firstAlertDelayMs, 15_000);
	assert.equal(
		ids.reduce((sum, id) => sum + (waitStatsOf(options.runs!.get(id)!)?.totalWaits ?? 0), 0),
		1,
		"single global wait counts once in turn totals",
	);
	assert.equal(waitStatsOf(options.runs!.get(id2)!)!.sharedWaits, 1);
	assert.equal(waitStatsOf(options.runs!.get(id3)!)!.sharedWaits, 1);

	// Simultaneous completion + anomaly: run 3's result lands in the exact window where canaryTimer fires end({ why: "anomaly" }).
	const wRace = callDelegateTool({ action: "wait" }, options);
	await flush();
	fakes[1]!.glance = { lastActivityAt: Date.now(), activity: ["→ read: ok"], tokens: null, permissionPending: "approve write?" };
	t.mock.timers.tick(1_000);
	options.runs!.get(id3)!.finished = { content: [{ type: "text", text: "done-3" }] };
	const raceText = say(await wRace);
	assert.match(raceText, /done-3/);
	assert.match(raceText, /approve write\?/);
	fakes[0]!.finish();
	fakes[1]!.finish();
	fakes[2]!.finish();
	await flush();
});

test("opencode 2.6.7 real opencodeCleanConfig probe: check whether idu-pi_idu_do or execute is offered (isolated fake HTTP + fake MCP)", async (t) => {
	if (spawnSync(process.platform === "win32" ? "where" : "which", ["opencode"], { windowsHide: true }).status !== 0) return t.skip("opencode CLI not installed on this runner");
	const root = mkdtempSync(join(tmpdir(), "poda-oc-codemode-"));
	let fakeServer: ReturnType<typeof createServer> | null = null;
	const seenTools: string[][] = [];
	try {
		const fakeMcp = join(root, "fake-idu-do.mjs");
		writeFileSync(
			fakeMcp,
			`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "idu-pi", version: "1.0.0" } } }) + "\\n");
  else if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "idu_do", description: "fake idu_do", inputSchema: { type: "object", properties: { action: { type: "string" } } } }] } }) + "\\n");
  else if (msg.method === "tools/call") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } }) + "\\n");
});
`,
			"utf8",
		);
		fakeServer = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += String(chunk)));
			req.on("end", () => {
				try {
					const parsed = JSON.parse(body) as { tools?: Array<{ type?: string; name?: string; function?: { name?: string } }> };
					const names = (parsed.tools ?? []).map((t) => t.function?.name ?? t.name ?? "?");
					seenTools.push(names);
				} catch {}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: "chatcmpl-1",
						object: "chat.completion",
						created: 1,
						model: "m",
						choices: [{ index: 0, message: { role: "assistant", content: "probe-ok" }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
				);
			});
		});
		await new Promise<void>((r) => fakeServer!.listen(0, "127.0.0.1", r));
		const port = (fakeServer.address() as AddressInfo).port;
		const clean = opencodeCleanConfig({ serverPath: fakeMcp, policy: {}, nodePath: process.execPath, cwdRoot: join(root, "cwd-root") });
		try {
			const cfgPath = join(clean.env.XDG_CONFIG_HOME!, "opencode", "opencode.json");
			const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
			// Add ONLY a local 127.0.0.1 provider so no real credentials or network are ever touched.
			cfg.provider = {
				fake: {
					npm: "@ai-sdk/openai-compatible",
					options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "fake" },
					models: { m: { name: "m" } },
				},
			};
			writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
			const isolatedHome = join(root, "home");
			mkdirSync(join(isolatedHome, ".local", "share", "opencode"), { recursive: true });
			mkdirSync(join(isolatedHome, ".local", "state", "opencode"), { recursive: true });
			mkdirSync(join(isolatedHome, ".cache"), { recursive: true });
			const resolved = unwrapCmdExecutable("opencode", ["run", "--standalone", "--format", "json", "--title", "PODA", "--model", "fake/m", "--", "hi"]);
			const child = spawn(resolved.command, resolved.args, {
				cwd: clean.cwd,
				env: {
					...process.env,
					...clean.env,
					HOME: isolatedHome,
					USERPROFILE: isolatedHome,
					XDG_DATA_HOME: join(isolatedHome, ".local", "share"),
					XDG_STATE_HOME: join(isolatedHome, ".local", "state"),
					XDG_CACHE_HOME: join(isolatedHome, ".cache"),
					OPENCODE_DB: join(isolatedHome, ".local", "share", "opencode", "opencode.db"),
				},
				stdio: ["ignore", "pipe", "pipe"],
				shell: resolved.isShell,
				windowsHide: true,
			});
			let out = "";
			let err = "";
			child.stdout.on("data", (c) => (out += String(c)));
			child.stderr.on("data", (c) => (err += String(c)));
			const code = await new Promise<number | null>((resolveExit, reject) => {
				const kill = setTimeout(() => child.kill(), 45_000);
				// One that cannot start fails here. Without this, the server below stayed open and the file never ended.
				child.once("error", (error) => {
					clearTimeout(kill);
					reject(error);
				});
				child.once("close", (exitCode) => {
					clearTimeout(kill);
					resolveExit(exitCode);
				});
			});
			const mainTools = seenTools.find((list) => list.length > 0) ?? [];
			assert.ok(seenTools.length > 0, `expected fake HTTP provider to receive a request (code=${code}, err=${err.slice(0, 200)})`);
			assert.deepEqual(mainTools, ["idu-pi_idu_do"], `opencodeCleanConfig offered unexpected tools: ${JSON.stringify(seenTools)}`);
		} finally {
			clean.cleanup();
		}
	} finally {
		fakeServer?.close();
		fakeServer?.closeAllConnections();
		// Windows keeps the folder of the CLI busy for a moment after it ended.
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
	}
});
