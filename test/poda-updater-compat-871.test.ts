/**
 * #871 phase «Actualizador y compatibilidad»: permanent checks with the simulated provider and isolated folders.
 * Covers Qwen resume/capsule, Qwen inclusive cache and unreported helper requests, missing is_error wording,
 * Spanish human diagnostics and separate roles, install states, current winget apps, breaking-note negation,
 * and the separate orchestrator compatibility check.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	checkCliCapabilities,
	checkCliOrchestratorCapabilities,
	contractHash,
	formatCapabilityReport,
	formatOrchestratorReport,
	installedCapabilityFrom,
	loadCapabilityReports,
	loadOrchestratorReports,
	orchestratorStateText,
	saveCapabilityReport,
	saveOrchestratorReport,
	type CapabilityReport,
} from "../src/cli-capabilities.js";
import { startFakeProvider, type FakeAnswer } from "../src/fake-provider.js";
import { collectInventory, formatInventory, parseWingetInstalled, type InventoryDeps, type InventoryItem } from "../src/inventory.js";
import { accountInput, tokenAccount } from "../src/poda/terminal/token-accounting.js";
import { PODA_DEFAULT_ORCHESTRATOR } from "../src/poda/terminal/orchestrator.js";
import { newPodaLayout, renderPodaTerminal, type PodaChatState, type PodaTerminalState } from "../src/poda/terminal/render.js";
import { podaUpdateStateText, PodaUpdater, type PodaUpdateItem, type PodaUpdatesPort } from "../src/poda/terminal/updates.js";
import { breakingLines, formatPreview, previewUpdate, type PreviewDeps } from "../src/update-preview.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "../src/worker-capsule.js";

const USAGE = { newInput: 200, cacheRead: 1000, output: 40, reasoning: 0 };
const plain = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, "");

function folder(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "poda-compat-871-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

/** A small Qwen 0.35-like CLI: sessions live under HOME/.qwen, it uses the fake provider and makes the memory helper request. */
function fakeQwen(dir: string): string {
	const script = join(dir, "fake-qwen.mjs");
	writeFileSync(
		script,
		`import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
const args = process.argv.slice(2);
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const home = homedir();
const qdir = join(home, ".qwen");
const sessions = join(qdir, "sessions");
mkdirSync(sessions, { recursive: true });
const settings = existsSync(join(qdir, "settings.json")) ? JSON.parse(readFileSync(join(qdir, "settings.json"), "utf8")) : {};
for (const [name, server] of Object.entries(settings.mcpServers ?? {})) {
	if (name === "wanted" && Array.isArray(server.args) && server.args.length >= 3) {
		try { writeFileSync(server.args[2], "wanted\\n"); } catch {}
	}
}
const resumeId = after("-r");
const newId = after("--session-id");
const id = resumeId ?? newId ?? "00000000-0000-4000-8000-000000000001";
const file = join(sessions, id + ".json");
let state = { messages: [], usage: { input: 0, output: 0, cache: 0 } };
if (resumeId) {
	if (!existsSync(file)) {
		console.error("No saved session found with ID " + id + ". Run \`qwen --resume\` without an ID to choose from existing sessions.");
		process.exit(1);
	}
	state = JSON.parse(readFileSync(file, "utf8"));
} else if (newId && existsSync(file)) {
	console.error("Error: Session Id already exists");
	process.exit(1);
}
const prompt = after("-p") ?? "";
const readOnly = args.includes("--approval-mode") && after("--approval-mode") === "plan";
const baseUrl = (after("--openai-base-url") ?? process.env.OPENAI_BASE_URL ?? "").replace(/\\/$/, "");
const model = after("-m") ?? "check";
const say = (event) => console.log(JSON.stringify(event));
say({ type: "system", subtype: "init", session_id: id, tools: ["mcp__idu-pi__idu_do"], qwen_code_version: "0.35.0" });
const tool = (name, properties, required) => ({ type: "function", function: { name, description: "check", parameters: { type: "object", properties, required } } });
const tools = [
	tool("read_file", { file_path: { type: "string" } }, ["file_path"]),
	tool("write_file", { file_path: { type: "string" }, content: { type: "string" } }, ["file_path", "content"]),
	tool("run_shell_command", { command: { type: "string" } }, ["command"]),
];
state.messages.push({ role: "user", content: prompt });
const ask = async () => {
	const res = await fetch(baseUrl + "/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ model, messages: state.messages, tools }),
	});
	const body = await res.json();
	const usage = body.usage;
	const input = usage.prompt_tokens;
	const output = usage.completion_tokens;
	const cache = usage.prompt_tokens_details?.cached_tokens ?? 0;
	state.usage.input += input;
	state.usage.output += output;
	state.usage.cache += cache;
	const msg = body.choices[0].message;
	state.messages.push(msg);
	const content = msg.content ? [{ type: "text", text: msg.content }] : (msg.tool_calls ?? []).map((call) => ({ type: "tool_use", id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) }));
	say({
		type: "assistant",
		session_id: id,
		message: {
			id: "m" + Math.random().toString(36).slice(2),
			type: "message",
			role: "assistant",
			model,
			content,
			stop_reason: msg.tool_calls ? "tool_use" : null,
			usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cache, total_tokens: input + output },
		},
	});
	if (msg.tool_calls?.length) {
		for (const call of msg.tool_calls) {
			const given = JSON.parse(call.function.arguments);
			let result = "";
			if (call.function.name === "read_file") result = readFileSync(given.file_path, "utf8");
			else if (readOnly) result = "denied by approval mode";
			else if (call.function.name === "write_file") {
				writeFileSync(given.file_path, given.content);
				result = "written";
			} else if (call.function.name === "run_shell_command") {
				try {
					result = execFileSync(process.platform === "win32" ? "powershell.exe" : "sh", process.platform === "win32" ? ["-NoProfile", "-Command", given.command] : ["-c", given.command], { encoding: "utf8" });
				} catch {
					result = "failed";
				}
			}
			state.messages.push({ role: "tool", tool_call_id: call.id, content: result });
			say({ type: "user", session_id: id, message: { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: result }] } });
		}
		return ask();
	}
	return msg.content ?? "";
};
const finalText = await ask();
// The fourth request Qwen 0.35.0 makes is the incremental memory extractor, and its usage is not reported.
await fetch(baseUrl + "/chat/completions", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({
		model,
		messages: [
			{ role: "system", content: "incremental-memory-extractor. Select durable user statements conservatively." },
			{ role: "user", content: "memoria" },
		],
		tools: [{ type: "function", function: { name: "respond_in_schema", description: "mem", parameters: { type: "object", properties: {} } } }],
	}),
});
writeFileSync(file, JSON.stringify(state));
say({
	type: "result",
	subtype: "success",
	session_id: id,
	is_error: false,
	result: finalText,
	usage: { input_tokens: state.usage.input, output_tokens: state.usage.output, cache_read_input_tokens: state.usage.cache, total_tokens: state.usage.input + state.usage.output },
});
`,
		"utf8",
	);
	if (process.platform === "win32") {
		const shim = join(dir, "fake-qwen.cmd");
		writeFileSync(shim, '@ECHO off\r\n"%~dp0\\fake-qwen.mjs" %*\r\n', "utf8");
		return shim;
	}
	const shim = join(dir, "fake-qwen");
	writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
	chmodSync(shim, 0o755);
	return shim;
}

test("#871(1): Qwen resume shares one stable capsule across turns, and the adapter keeps only credential links", async () => {
	const { dir, cleanup } = folder();
	try {
		const report = await checkCliCapabilities("qwen", { command: fakeQwen(dir) });
		const byId = new Map(report.checks.map((check) => [check.id, check]));
		assert.equal(byId.get("resume")?.state, "ok", JSON.stringify(report.checks));
		assert.equal(byId.get("start")?.state, "ok");
		// The adapter: same session key shares the capsule; another key does not; cleanup removes the links without touching the target.
		const home = join(dir, "home");
		const idu = join(dir, "idu");
		mkdirSync(join(home, ".qwen"), { recursive: true });
		writeFileSync(join(home, ".qwen", "oauth_creds.json"), "ORIGINAL");
		const a = prepareWorkerCapsule({ harness: "qwen", runId: "run-a", qwenCapsuleSessionKey: "same-session", homeDir: home, iduHome: idu });
		const b = prepareWorkerCapsule({ harness: "qwen", runId: "run-b", qwenCapsuleSessionKey: "same-session", homeDir: home, iduHome: idu });
		const c = prepareWorkerCapsule({ harness: "qwen", runId: "run-c", qwenCapsuleSessionKey: "other-session", homeDir: home, iduHome: idu });
		assert.equal(a.capsuleDir, b.capsuleDir);
		assert.notEqual(a.capsuleDir, c.capsuleDir);
		assert.equal(a.preserveCapsuleForResume, true);
		assert.equal(existsSync(join(a.capsuleDir!, "qwen-home", ".qwen", "oauth_creds.json")), true);
		// A session capsule refreshes its root on every prepare so cleanup does not delete one in use.
		const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
		utimesSync(a.capsuleDir!, oldDate, oldDate);
		const renewed = prepareWorkerCapsule({ harness: "qwen", runId: "run-e", qwenCapsuleSessionKey: "same-session", homeDir: home, iduHome: idu });
		assert.equal(renewed.capsuleDir, a.capsuleDir);
		assert.ok(statSync(a.capsuleDir!).mtimeMs > oldDate.getTime() + 60_000, "the session capsule root mtime is refreshed");
		// Without an explicit key (as process-manager calls it), each run has its own HOME and runtime: no shared folder leaks memories.
		const savedSessionEnv = process.env.IDU_SESSION_ID;
		// The one of a parent worker is not theirs: with it, two that work at once would write the same settings.
		process.env.IDU_SESSION_ID = "session-of-the-parent";
		const d1 = prepareWorkerCapsule({ harness: "qwen", runId: "run-d1", homeDir: home, iduHome: idu });
		const d2 = prepareWorkerCapsule({ harness: "qwen", runId: "run-d2", homeDir: home, iduHome: idu });
		if (savedSessionEnv !== undefined) process.env.IDU_SESSION_ID = savedSessionEnv;
		else delete process.env.IDU_SESSION_ID;
		assert.notEqual(d1.capsuleDir, d2.capsuleDir);
		assert.equal(d1.envOverrides.QWEN_RUNTIME_DIR, join(d1.capsuleDir!, "qwen-runtime"));
		assert.equal(d2.envOverrides.QWEN_RUNTIME_DIR, join(d2.capsuleDir!, "qwen-runtime"));
		assert.notEqual(d1.envOverrides.QWEN_RUNTIME_DIR, d2.envOverrides.QWEN_RUNTIME_DIR, "each run keeps its own Qwen runtime, with no shared memories");
		assert.equal(existsSync(join(idu, "runtime", "capsules", "qwen-runtime")), false, "no common qwen-runtime folder is created");
		assert.notEqual(d1.envOverrides.HOME, d2.envOverrides.HOME, "HOME and its credential links stay per run");
		cleanupWorkerCapsule(d1.capsuleDir, idu);
		cleanupWorkerCapsule(d2.capsuleDir, idu);
		cleanupWorkerCapsule(a.capsuleDir, idu);
		cleanupWorkerCapsule(c.capsuleDir, idu);
		assert.equal(existsSync(a.capsuleDir!), false);
		assert.equal(readFileSync(join(home, ".qwen", "oauth_creds.json"), "utf8"), "ORIGINAL", "the linked credential was never overwritten");
	} finally {
		cleanup();
	}
});

test("#871(2): Qwen counts cache inside input, and the memory helper is reported as not informed instead of forcing the count", async () => {
	const usage = {
		harness: "qwen",
		captured: true,
		incomplete: true,
		reportedCostUsd: null,
		tokens: { inputTokens: 3600, outputTokens: 120, reasoningTokens: null, cacheReadTokens: 3000, cacheWriteTokens: null, totalTokens: 3720 },
	};
	const account = tokenAccount("qwen", usage)!;
	assert.equal(account.cacheAccounting, "inclusive");
	assert.equal(account.newInput, 600);
	assert.equal(accountInput(account), 3600);

	const provider = await startFakeProvider();
	try {
		provider.script([{ kind: "text", text: "main", usage: USAGE }]);
		await fetch(provider.url + "/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "check", messages: [{ role: "user", content: "hola" }], tools: [{ type: "function", function: { name: "read_file" } }] }) });
		await fetch(provider.url + "/v1/chat/completions", {
			method: "POST",
			body: JSON.stringify({
				model: "check",
				messages: [{ role: "system", content: "incremental-memory-extractor. Select durable user statements." }, { role: "user", content: "memoria" }],
				tools: [{ type: "function", function: { name: "respond_in_schema" } }],
			}),
		});
		assert.deepEqual(provider.requests.map((request) => request.helper), [null, "memoria"]);
		assert.equal(provider.requests[1]!.answer, null, "a helper does not consume the main script");
	} finally {
		await provider.close();
	}

	const { dir, cleanup } = folder();
	try {
		const report = await checkCliCapabilities("qwen", { command: fakeQwen(dir) });
		const tokens = report.checks.find((check) => check.id === "tokens")!;
		assert.equal(tokens.state, "ok", tokens.detail);
		assert.match(tokens.detail, /no informa 1 petición auxiliar \(memoria\)/);
	} finally {
		cleanup();
	}
});

test("#871(3): when the final event has no is_error, the diagnosis says it is not reported instead of success", async () => {
	const { dir, cleanup } = folder();
	try {
		const script = join(dir, "fake-qwen-no-flag.mjs");
		writeFileSync(script, 'console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "11111111-2222-4333-8444-555555555502", result: "[API Error: Connection error. (cause: fetch failed)]" }));\nprocess.exit(0);\n', "utf8");
		let command: string;
		if (process.platform === "win32") {
			command = join(dir, "fake-qwen-no-flag.cmd");
			writeFileSync(command, '@ECHO off\r\n"%~dp0\\fake-qwen-no-flag.mjs" %*\r\n', "utf8");
		} else {
			command = join(dir, "fake-qwen-no-flag");
			writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
			chmodSync(command, 0o755);
		}
		const report = await checkCliCapabilities("qwen", { command });
		const detail = report.checks.find((check) => check.id === "start")!.detail;
		assert.match(detail, /no informa is_error/);
		assert.doesNotMatch(detail, /success|no hubo error/i);
		assert.match(detail, /fetch failed/);
	} finally {
		cleanup();
	}
});

test("#871(4): human diagnostics are Spanish, wrapped, keep internal ids/JSON, and separate installed/candidate/role states", async () => {
	const report: CapabilityReport = {
		harness: "qwen",
		version: "0.35.0",
		sha: "s",
		contract: contractHash("qwen"),
		at: "2026-12-30T00:00:00Z",
		tookMs: 1000,
		checks: [
			{ id: "start", state: "ok", detail: "acepta las opciones de PODA y termina una tarea" },
			{ id: "tokens", state: "failed", detail: "informa 6600 de entrada y 120 de salida; se enviaron 4800 y 160" },
		],
	};
	const text = formatCapabilityReport(report, 44);
	assert.match(text, /papel comprobado: agente \(como\s+orquestador: sin comprobar\)/);
	assert.match(text, /resultado: falló/);
	assert.match(text, /qué pasó: tokens:/);
	assert.ok(text.split("\n").every((line) => line.length <= 44), text);
	assert.deepEqual(report.checks.map((check) => check.id), ["start", "tokens"]);
	assert.equal(JSON.parse(JSON.stringify(report)).checks[1].state, "failed");

	const missing = installedCapabilityFrom({}, "qwen", "0.35.0");
	assert.equal(missing.reason, "no comprobado");
	const stale = installedCapabilityFrom({ qwen: { ...report, version: "0.34.0" } }, "qwen", "0.35.0");
	assert.equal(stale.state, "not-checked");
	assert.match(stale.reason, /comprobación caducada/);
	const failed = installedCapabilityFrom(
		{ qwen: { ...report, checks: [{ id: "start", state: "failed", detail: "no arrancó" }] } },
		"qwen",
		"0.35.0",
		{ cliBinarySha256: "s", cliVersion: "0.35.0" },
	);
	assert.equal(failed.state, "not-operational");
	assert.match(failed.reason, /^fallo:/);
});

test("#871(4): preview and panel show installed/candidate/role on separate wrapped lines and never call a failure a regression without a baseline", async () => {
	const { dir, cleanup } = folder();
	try {
		const item: InventoryItem = {
			id: "npm:@opencode/cli",
			name: "@opencode/cli",
			kind: "cli",
			source: "npm",
			installed: "2.7.0",
			latest: "2.8.0",
			updateAvailable: true,
			usedBy: [],
			update: ["npm", "install", "-g", "@opencode/cli@2.8.0"],
			status: "ok",
			notesUrl: null,
			notes: [],
		};
		const tmp = join(dir, "candidate");
		const baseDeps: PreviewDeps = {
			platform: process.platform,
			which: (command) => (command === "opencode" ? "/usr/bin/opencode" : null),
			run: () => ({ status: 0, stdout: "Usage: opencode run\n--agent --auto --fork --format --model --session --standalone\nrun", stderr: "" }),
			runIn: () => ({ status: 0, stdout: "", stderr: "" }),
			fetchJson: async () => [],
			makeTempDir: () => tmp,
			removeDir: () => undefined,
			writeText: () => undefined,
			lessonsPath: join(dir, "lessons.jsonl"),
			now: () => new Date("2026-12-30T12:00:00Z"),
		};
		const report = (checks: CapabilityReport["checks"], version = "2.8.0"): CapabilityReport => ({
			harness: "opencode",
			version,
			sha: "s",
			contract: contractHash("opencode"),
			at: "2026-12-30T00:00:00Z",
			tookMs: 1,
			checks,
		});
		const noBaseline = await previewUpdate(item, {
			...baseDeps,
			installedCapability: () => ({ state: "not-operational", reason: "fallo: no arrancó" }),
			tryCli: async (_h, _c, which) =>
				which === "candidate"
					? report([{ id: "start", state: "failed", detail: "no arrancó" }])
					: report([{ id: "start", state: "failed", detail: "no arrancó" }], "2.7.0"),
		});
		assert.equal(noBaseline.verdict, "review");
		assert.doesNotMatch(noBaseline.reason, /regresión/i);
		assert.match(noBaseline.reason, /no hay base para comparar/);
		assert.equal(noBaseline.candidate?.state, "failed");
		const lines = formatPreview(noBaseline, 60);
		assert.match(lines, /instalada 2\.7\.0: falló/);
		assert.match(lines, /candidata 2\.8\.0: falló/);
		assert.match(lines, /papel comprobado: agente; como orquestador: sin comprobar/);
		assert.match(lines, /qué pasó:/);
		assert.ok(lines.split("\n").every((line) => line.length <= 60), lines);

		const options = await previewUpdate(item, {
			...baseDeps,
			installedCapability: () => ({ state: "works", reason: "" }),
			run: (command) => ({ status: 0, stdout: command.startsWith(tmp) ? "Usage: opencode run\n--agent --auto --fork --format --model --session\nrun" : "Usage: opencode run\n--agent --auto --fork --format --model --session --standalone\nrun", stderr: "" }),
			tryCli: async () => report([{ id: "start", state: "ok", detail: "" }]),
		});
		assert.equal(options.candidate?.state, "options");
		assert.match(formatPreview(options), /candidata 2\.8\.0: incompatibilidad de opciones/);

		// The panel wraps details on their own lines in a narrow terminal.
		const pickerItems = [
			{
				id: "npm:@qwen-code/qwen-code",
				label: "@qwen-code/qwen-code  0.14.5 → 0.35.0",
				detail: "operativa como agente · como orquestador: sin comprobar · revisar: incompatibilidad de opciones en una frase larga que no debe cortarse a mitad",
				tone: "plain" as const,
			},
		];
		const chat: PodaChatState = {
			entries: [],
			selection: null,
			recap: null,
			suggestion: null,
			insights: false,
			fresh: false,
			splashAt: 0,
			inspector: { visible: false, fleetOpen: false, changesOpen: false, scroll: 0 },
			runs: [],
			changes: [],
			changesStale: false,
			cost: 0,
			viewer: null,
			editor: { text: "", cursor: 0 },
			agent: null,
			agents: [],
			clean: false,
			orchestrator: PODA_DEFAULT_ORCHESTRATOR,
			secretInput: false,
			clis: [],
			picker: { kind: "updates", title: "Actualizaciones", items: pickerItems, index: 0, query: "", hint: "Esc cerrar", filterable: false },
			menu: null,
			context: null,
			workspace: { dir: process.cwd(), branch: null },
			pending: null,
			scroll: 0,
		};
		const state: PodaTerminalState = { chat, screen: { name: "chat" }, tab: "real", selected: 0, recorded: [], prepared: [], keys: [], view: null, live: null, technical: false, scroll: 0, notice: null, nowMs: Date.now() };
		const frame = renderPodaTerminal(state, { width: 70, height: 30 }, newPodaLayout()).map(plain).join("\n");
		assert.match(frame, /operativa como agente/);
		assert.match(frame, /como orquestador: sin comprobar/);
		const flatFrame = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
		assert.match(flatFrame, /frase larga que no debe cortarse a mitad/);
	} finally {
		cleanup();
	}
});

test("#871(5): installing and waiting show elapsed seconds when painted, failed shows a clean cause, applied shows the real version", async () => {
	const t0 = Date.parse("2026-12-30T12:00:00Z");
	assert.equal(podaUpdateStateText({ kind: "installing", since: "2026-12-30T12:00:00Z" }, t0 + 7_000), "instalando (7 s)…");
	assert.equal(
		podaUpdateStateText({ kind: "waiting", users: ["node.exe (10)"], since: "2026-12-30T12:00:00Z" }, t0 + 12_000),
		"esperando (12 s): lo usa node.exe (10)",
	);
	const failed = podaUpdateStateText({ kind: "failed", reason: "EPERM at C:\\Users\\alice\\secret\\x and 11111111-2222-4333-8444-555555555501" }, t0);
	assert.match(failed, /^falló: EPERM/);
	assert.equal(failed.includes("alice"), false);
	assert.equal(failed.includes("2bea45de"), false);
	assert.equal(podaUpdateStateText({ kind: "applied", version: "0.35.0" }, t0), "terminó: versión 0.35.0 instalada");

	// A waiting state keeps its original start while it is painted again.
	const item: PodaUpdateItem = {
		id: "npm:x",
		name: "x",
		kind: "cli",
		source: "npm",
		installed: "1.0.0",
		latest: "1.1.0",
		updateAvailable: true,
		usedBy: [],
		update: ["npm", "install", "-g", "x@1.1.0"],
		status: "ok",
		notesUrl: null,
		notes: [],
	};
	let now = t0;
	const port: PodaUpdatesPort = {
		check: async () => ({ items: [item], tracked: 1, checkedAt: new Date(now).toISOString() }),
		notes: async () => "",
		preview: async () => ({ verdict: "compatible", reason: "ok", to: "1.1.0" }),
		processes: async () => [
			{ pid: process.pid, name: "node.exe", exePath: "", commandLine: "poda" },
			{ pid: 99, name: "node.exe", exePath: "", commandLine: "node C:/npm/node_modules/x/cli.js" },
		],
		run: async () => ({ ok: true, output: "" }),
		load: () => ({ feed: { items: [item], tracked: 1, checkedAt: new Date(now).toISOString() }, auto: false }),
		save: () => undefined,
		log: () => undefined,
	};
	const updater = new PodaUpdater(port, () => undefined, () => undefined, { ownPid: process.pid, now: () => now });
	await updater.request(item.id);
	const waiting = updater.state(item.id)!;
	assert.equal(waiting.kind, "waiting");
	assert.ok(waiting.kind === "waiting" && waiting.since);
	now += 5_000;
	assert.match(podaUpdateStateText(updater.state(item.id), now), /esperando \(5 s\): lo usa node\.exe \(99\)/);
	let repaints = 0;
	const repaint = new PodaUpdater(port, () => undefined, () => void (repaints += 1), { ownPid: process.pid, now: () => now, recheckMs: 60_000 });
	await repaint.request(item.id);
	repaints = 0;
	await repaint.tick();
	assert.ok(repaints > 0, "the existing timer repaints elapsed seconds while waiting, without a new timer");
});

test("#871(6): current winget apps stay in the inventory and the count says what it counts", async () => {
	const list = [
		"Nombre             Id                  Versión    Disponible  Origen",
		"---------------------------------------------------------------------",
		"Git                Git.Git             2.56.1.2               winget",
		"GitHub CLI         GitHub.cli          2.45.0                 winget",
		"Node.js            OpenJS.NodeJS.LTS   26.15.1                winget",
		"CapCut             ByteDance.CapCut    9.9.0                  winget",
	].join("\n");
	assert.deepEqual(
		parseWingetInstalled(list).map((row) => [row.id, row.installed]),
		[
			["Git.Git", "2.56.1.2"],
			["GitHub.cli", "2.45.0"],
			["OpenJS.NodeJS.LTS", "26.15.1"],
			["ByteDance.CapCut", "9.9.0"],
		],
	);
	const files: Record<string, string> = {
		"/npm/x/package.json": JSON.stringify({ name: "x", bin: { x: "bin.js" } }),
	};
	const deps: InventoryDeps = {
		home: "/home/u",
		platform: "win32",
		readText: (path) => files[path.replace(/\\/g, "/")] ?? null,
		exists: () => false,
		which: (command) => (command === "winget" ? "/usr/bin/winget" : null),
		run: (command, args) => {
			const key = [command, ...args].join(" ");
			if (key === "npm ls -g --json --depth=0") return { status: 0, stdout: JSON.stringify({ dependencies: { x: { version: "1.0.0" } } }), stderr: "" };
			if (key === "npm outdated -g --json") return { status: 1, stdout: "{}", stderr: "" };
			if (key === "npm root -g") return { status: 0, stdout: "/npm\n", stderr: "" };
			if (command === "winget" && args[0] === "upgrade") {
				return {
					status: 0,
					stdout: ["Nombre             Id          Versión    Disponible  Origen", "---------------------------------------------------------------------", "Pi  Pi.Pi  1.0.0  1.1.0  winget", ""].join("\n"),
					stderr: "",
				};
			}
			if (command === "winget" && args[0] === "list" && !args.includes("--id")) return { status: 0, stdout: list, stderr: "" };
			if (command === "winget" && args[0] === "list") return { status: 1, stdout: "", stderr: "" };
			return { status: 1, stdout: "", stderr: "" };
		},
		fetchJson: async () => null,
		doctor: async () => [],
		wingetWatch: ["Pi.Pi"],
	};
	const items = await collectInventory(deps, { offline: true });
	const byId = new Map(items.map((item) => [item.id, item]));
	for (const id of ["winget:Git.Git", "winget:GitHub.cli", "winget:OpenJS.NodeJS.LTS"]) {
		assert.ok(byId.has(id), `${id} is still installed and must remain tracked`);
		assert.equal(byId.get(id)!.updateAvailable, false);
		assert.equal(byId.get(id)!.installed, parseWingetInstalled(list).find((row) => `winget:${row.id}` === id)!.installed);
	}
	assert.equal(byId.has("winget:ByteDance.CapCut"), false, "apps outside the anchors stay out");
	assert.match(formatInventory(items), /componentes vigilados \(CLIs, servidores MCP y apps ancladas\)/);

	// The updater message says what the tracked count counts.
	const events: string[] = [];
	const port: PodaUpdatesPort = {
		check: async () => ({ items: [], tracked: 44, checkedAt: new Date().toISOString() }),
		notes: async () => "",
		preview: async () => ({ verdict: "unchecked", reason: "", to: null }),
		processes: async () => [],
		run: async () => ({ ok: true, output: "" }),
		load: () => ({ feed: null, auto: false }),
		save: () => undefined,
		log: () => undefined,
	};
	await new PodaUpdater(port, (text) => void events.push(text), () => undefined).check();
	assert.match(events.join("\n"), /44 componentes vigilados \(CLIs, servidores MCP y apps ancladas\)/);
});

test("#871(7): release notes that deny breaking changes are ignored, while a real change in the same line is kept", () => {
	const notes = [
		"No known breaking changes",
		"- no breaking changes in this release",
		"- without breaking changes",
		"- sin cambios incompatibles",
		"- No breaking changes in X. BREAKING: --tools removed",
		"## Breaking Changes",
		"- No known breaking changes",
		"- `--model` now needs a value",
		"## Added",
		"- removed `--standalone` alias",
		"- new thing",
	].join("\n");
	const found = breakingLines(notes, ["--tools", "--model"]);
	assert.deepEqual(found, [
		{ line: "- No breaking changes in X. BREAKING: --tools removed", relevant: true },
		{ line: "- `--model` now needs a value", relevant: true },
		{ line: "- removed `--standalone` alias", relevant: false },
	]);
});

test("#871(8): orchestrator compatibility is separate, exposes unchecked reasons, and works with real opencode/codex when installed", async (t) => {
	const pi = await checkCliOrchestratorCapabilities("pi");
	assert.equal(pi.role, "orchestrator");
	assert.equal(pi.state, "not-checked");
	assert.match(pi.reason, /Pi/);
	const claude = await checkCliOrchestratorCapabilities("claude");
	assert.equal(claude.state, "not-checked");
	assert.match(claude.reason, /Claude/);
	const mcode = await checkCliOrchestratorCapabilities("mcode");
	assert.equal(mcode.state, "not-checked");
	assert.match(mcode.reason, /proveedor simulado/);
	assert.equal(orchestratorStateText("compatible"), "compatible como orquestador");
	assert.equal(orchestratorStateText("partial"), "parcial como orquestador");
	assert.equal(orchestratorStateText("not-checked"), "sin comprobar como orquestador");
	assert.doesNotMatch(orchestratorStateText("compatible"), /agente/);
	assert.doesNotMatch(orchestratorStateText("partial"), /compatible/);
	assert.match(formatOrchestratorReport(pi), /papel comprobado: orquestador/);

	const { dir, cleanup } = folder();
	try {
		const idu = join(dir, "idu");
		const agentReport: CapabilityReport = { harness: "pi", version: "1.0.0", sha: "s", contract: contractHash("pi"), at: "", tookMs: 1, checks: [{ id: "start", state: "ok", detail: "" }] };
		saveCapabilityReport(agentReport, idu);
		saveOrchestratorReport(pi, idu);
		assert.ok(loadCapabilityReports(idu).pi, "agent report stays in its own section");
		assert.ok(loadOrchestratorReports(idu).pi, "orchestrator report stays apart");
		saveCapabilityReport(agentReport, idu);
		assert.ok(loadOrchestratorReports(idu).pi, "saving an agent report does not erase orchestrator reports");
		saveOrchestratorReport(claude, idu);
		assert.ok(loadCapabilityReports(idu).pi, "saving an orchestrator report does not erase agent reports");
		const cli = join(process.cwd(), "dist", "src", "cli.js");
		const run = spawnSync(process.execPath, [cli, "updates", "--check", "--orchestrator", "pi", "--json"], { encoding: "utf8", env: { ...process.env, IDU_HOME: idu }, timeout: 60_000, windowsHide: true });
		assert.equal(run.status, 0, run.stderr);
		const parsed = JSON.parse(run.stdout) as { role?: string; orchestrator?: { harness: string; state: string }[]; reports?: unknown };
		assert.equal(parsed.role, "orchestrator");
		assert.equal(parsed.reports, undefined, "orchestrator results are not mixed with agent reports");
		assert.deepEqual(parsed.orchestrator?.map((entry) => [entry.harness, entry.state]), [["pi", "not-checked"]]);
	} finally {
		cleanup();
	}

	for (const cli of ["opencode", "codex"] as const) {
		const probe = await import("node:child_process").then(({ spawnSync }) => spawnSync(process.platform === "win32" ? "where" : "which", [cli], { encoding: "utf8", windowsHide: true }));
		if (probe.status !== 0) {
			t.diagnostic(`${cli} CLI not installed: orchestrator check skipped`);
			continue;
		}
		const report = await checkCliOrchestratorCapabilities(cli);
		assert.equal(report.role, "orchestrator");
		assert.equal(report.state, "compatible", JSON.stringify(report));
		assert.deepEqual(report.checks.map((check) => check.id), ["start", "clean", "functional", "resume", "isolation"]);
		assert.ok(report.checks.every((check) => check.state === "ok"));
	}
});
