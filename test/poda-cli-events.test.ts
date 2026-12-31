/**
 * What PODA makes of the events of each CLI: which stop a clean session, which do not, and what is kept of a stop.
 * Incident: Codex stopped by the tool «?» (docs/poda/cli-events.md). Every CLI here is a small program that prints fixed lines: no
 * model, account or installed CLI is used, and HOME is a temporary folder.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { isolationNote, type IsolationDiagnosis } from "../src/poda/terminal/clean-clis.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import type { PodaInfoPort } from "../src/poda/terminal/info.js";
import { idupiOrchestratorPort, newClaudeStreamState, readClaudeStreamLine, readPiStreamLine, type PodaOrchestratorPort, type PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { classifyOrchestratorFailure } from "../src/poda/terminal/routing-policy.js";
import { filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";

/** Short, in lower case and shaped like a name: what a check by shape would let through. */
const PRIVATE = "ana_perez";
const j = (value: unknown): string => JSON.stringify(value);
const item = (type: string, extra: object = {}, when = "item.started"): string => j({ type: when, item: { id: "i1", type, ...extra } });
const done = (type: string, extra: object = {}): string => item(type, extra, "item.completed");
const assistant = (...names: (string | undefined)[]): string => j({ type: "assistant", message: { content: names.map((name, i) => ({ type: "tool_use", id: `u${i}`, ...(name ? { name } : {}), input: { command: PRIVATE } })) } });

/** What each CLI prints around the lines of a case, so that without a stop the turn ends well. */
const AROUND: Record<string, readonly [string[], string[]]> = {
	codex: [[j({ type: "thread.started", thread_id: "s-1" }), j({ type: "turn.started" })], [done("agent_message", { text: "hecho" }), j({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })]],
	mcode: [[], [j({ type: "exec.completed", result: { type: "exec.result", status: "succeeded", sessionId: "s-1", output: "hecho" } })]],
	commandcode: [[], [j({ type: "result", result: "hecho", sessionId: "s-1", usage: { inputTokens: 1, outputTokens: 1 } })]],
	antigravity: [[j({ type: "system", subtype: "init", session_id: "s-1", conversation_id: "s-1", tools: ["idu_do"] })], [j({ type: "result", subtype: "success", is_error: false, session_id: "s-1", conversation_id: "s-1", result: "hecho", usage: { input_tokens: 1, output_tokens: 1 } })]],
	qwen: [[j({ type: "system", subtype: "init", session_id: "s-1", tools: ["mcp__idu-pi__idu_do"] })], [j({ type: "result", subtype: "success", is_error: false, session_id: "s-1", result: "hecho", usage: { input_tokens: 1, output_tokens: 1 } })]],
	kimi: [[j({ role: "meta", type: "session.resume_hint", session_id: "s-1" })], [j({ role: "assistant", content: "hecho", usage: { prompt_tokens: 1, completion_tokens: 1 } })]],
	opencode: [[j({ type: "step_start", sessionID: "ses_uno123", part: { type: "step-start", sessionID: "ses_uno123" } })], [j({ type: "text", sessionID: "ses_uno123", part: { type: "text", text: "hecho", sessionID: "ses_uno123" } }), j({ type: "step_finish", sessionID: "ses_uno123", part: { type: "step-finish", sessionID: "ses_uno123", tokens: { input: 1, output: 1 } } })]],
};

function isolatedHome(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "poda-events-"));
	const names = ["IDU_HOME", "USERPROFILE", "HOME"] as const;
	const saved = names.map((name) => process.env[name]);
	for (const dir of ["idu", "user", "proj", "mem"]) mkdirSync(join(root, dir));
	process.env.IDU_HOME = join(root, "idu");
	process.env.USERPROFILE = join(root, "user");
	process.env.HOME = join(root, "user");
	writeFileSync(join(root, "fake.mjs"), [
		'import { readFileSync } from "node:fs";',
		"process.stdin.resume();",
		"const { lines, wait, alive } = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
		"await new Promise((go) => setTimeout(go, wait));",
		"process.stdout.write(lines.join('\\n') + '\\n');",
		"if (alive) setInterval(() => {}, 1000); else process.stdin.unref?.();",
	].join("\n"));
	t.after(() => {
		names.forEach((name, i) => (saved[i] === undefined ? delete process.env[name] : (process.env[name] = saved[i])));
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	return root;
}

type Diagnosis = IsolationDiagnosis;
const diagnosisOf = (reply: PodaOrchestratorReply): Diagnosis | undefined => (reply.interruption && "isolation" in reply.interruption ? reply.interruption.isolation : undefined);

let serial = 0;
/** The real port of PODA with a program that prints those lines. */
async function run(root: string, cli: string, lines: readonly string[], options: { readonly sessionId?: string; readonly alive?: boolean } = {}): Promise<PodaOrchestratorReply> {
	const script = join(root, `lines-${++serial}.json`);
	const [before, after] = AROUND[cli]!;
	writeFileSync(script, j({ lines: [...before, ...lines, ...(options.alive ? [] : after)], wait: 0, alive: options.alive === true }));
	const port = idupiOrchestratorPort({ launcher: () => ({ command: process.execPath, args: [join(root, "fake.mjs"), script] }) });
	return port.send({ config: { cli, profile: "principal", model: "m", effort: "medium" }, text: "tarea", sessionId: options.sessionId ?? null, workingDir: join(root, "proj"), onActivity: () => {} }).done;
}

type Expected = readonly [reason: string, category: string, state: string];
const STOPPED: Record<string, readonly [cli: string, lines: string[], expected: Expected]> = {
	"subagent started": ["codex", [item("collab_tool_call", { tool: "spawn_agent", prompt: PRIVATE, status: "in_progress" })], ["tool_not_allowed", "subagent", "started"]],
	"subagent seen only when it ended": ["codex", [done("collab_tool_call", { tool: "wait", status: "completed" })], ["tool_not_allowed", "subagent", "finished"]],
	"command seen only when it ended": ["codex", [done("command_execution", { command: PRIVATE, status: "completed" })], ["tool_not_allowed", "shell", "finished"]],
	"command that failed": ["codex", [done("command_execution", { command: PRIVATE, status: "failed" })], ["tool_not_allowed", "shell", "failed"]],
	"command that the CLI refused": ["codex", [done("command_execution", { command: PRIVATE, status: "declined" })], ["tool_not_allowed", "shell", "rejected"]],
	"command with a state nobody knows": ["codex", [done("command_execution", { status: PRIVATE })], ["tool_not_allowed", "shell", "unknown"]],
	"command seen only in an update": ["codex", [item("command_execution", { status: "in_progress" }, "item.updated")], ["tool_not_allowed", "shell", "started"]],
	"file change seen only when it ended": ["codex", [done("file_change", { changes: [{ path: PRIVATE }], status: "completed" })], ["tool_not_allowed", "files", "finished"]],
	"search seen only when it ended": ["codex", [done("web_search", { query: PRIVATE })], ["tool_not_allowed", "web", "finished"]],
	"known tool in a new kind of event": ["codex", [item("dynamic_tool_call", { tool: "exec_command", arguments: PRIVATE })], ["tool_not_allowed", "shell", "started"]],
	"tool of another server": ["codex", [item("mcp_tool_call", { server: PRIVATE, tool: PRIVATE })], ["tool_not_allowed", "mcp", "started"]],
	"tool without a name": ["codex", [item("tool_call")], ["tool_unidentified", "unknown", "started"]],
	"idu_do of no server": ["codex", [item("mcp_tool_call", { tool: "idu_do" })], ["tool_not_allowed", "mcp", "started"]],
	// As Codex 0.180.0 prints it, before each idu_do of a new session (test/poda-codex-contract.test.ts): the reader called it «?».
	"code mode of Codex": ["codex", [item("tool_call", { tool: "exec" }), item("mcp_tool_call", { id: "i2", server: "idu_pi", tool: "idu_do", status: "in_progress" })], ["tool_not_allowed", "code", "started"]],
	// The ones that Codex 0.180.0 brings for itself, as it announces them.
	"Codex: sleep": ["codex", [item("tool_call", { tool: "sleep" })], ["tool_not_allowed", "pause", "started"]],
	"Codex: wait of its code mode": ["codex", [done("tool_call", { tool: "wait" })], ["tool_not_allowed", "code", "finished"]],
	"Codex: message to the user": ["codex", [done("tool_call", { tool: "send_message_to_user_async" })], ["tool_not_allowed", "message", "finished"]],
	"Codex: question to the user": ["codex", [done("tool_call", { tool: "request_user_input_async" })], ["tool_not_allowed", "question", "finished"]],
	"Codex: reader of resources": ["codex", [item("mcp_tool_call", { server: "codex", tool: "list_mcp_resources", arguments: {} })], ["tool_not_allowed", "resource", "started"]],
	"a tool called like one of those, of another server": ["codex", [item("mcp_tool_call", { server: PRIVATE, tool: "sleep" })], ["tool_not_allowed", "mcp", "started"]],
	"another tool in the same kind of event": ["codex", [item("tool_call", { tool: PRIVATE })], ["tool_not_allowed", "unknown", "started"]],
	"idu_do in a new kind of event": ["codex", [item("dynamic_tool_call", { tool: "idu_do", arguments: PRIVATE })], ["tool_not_allowed", "unknown", "started"]],
	"kind nobody knows that acts": ["codex", [item("browser_action", { action: PRIVATE, url: PRIVATE })], ["tool_unidentified", "unknown", "started"]],
	"event of tools that is not an item": ["codex", [j({ type: "tools.updated", count: 1 })], ["event_incompatible", "unknown", "unknown"]],
	"event that was cut": ["codex", ['{"type":"item.started","item":{"type":"mcp_tool_call","server":"idu_pi","tool":"idu_do","argu'], ["event_incomplete", "unknown", "unknown"]],
	"command that was cut": ["codex", ['{"type":"item.started","item":{"type":"command_execution","comm'], ["event_incomplete", "unknown", "unknown"]],
	"mcode: tool without a name": ["mcode", [done("tool_call", { toolCall: {} })], ["tool_unidentified", "unknown", "finished"]],
	"mcode: shell": ["mcode", [done("tool_call", { toolCall: { name: "bash" }, status: "completed" })], ["tool_not_allowed", "shell", "finished"]],
	"commandcode: a second tool in the message": ["commandcode", [j({ type: "event", event: { type: "message_end", content: [{ type: "tool_use", name: "idu_do" }, { type: "tool_use", name: "bash", input: { command: PRIVATE } }] } })], ["tool_not_allowed", "shell", "requested"]],
	"commandcode: seen only when it ended": ["commandcode", [j({ type: "event", event: { type: "tool_execution_end", toolCallId: "a", toolName: "bash" } })], ["tool_not_allowed", "shell", "finished"]],
	"commandcode: end of a call nobody saw": ["commandcode", [j({ type: "event", event: { type: "tool_completed", toolCallId: "a" } })], ["tool_unidentified", "unknown", "finished"]],
	"kimi: a second tool in the message": ["kimi", [j({ role: "assistant", tool_calls: [{ function: { name: "idu_do" } }, { function: { name: "Shell", arguments: PRIVATE } }] })], ["tool_not_allowed", "shell", "requested"]],
	"kimi: tool without a name": ["kimi", [j({ role: "assistant", tool_calls: [{ function: { arguments: PRIVATE } }] })], ["tool_unidentified", "unknown", "requested"]],
	"qwen: a second tool in the message": ["qwen", [assistant("mcp__idu-pi__idu_do", "run_shell_command")], ["tool_not_allowed", "shell", "requested"]],
	"qwen: tool without a name": ["qwen", [assistant(undefined)], ["tool_unidentified", "unknown", "requested"]],
	"antigravity: a second tool in the message": ["antigravity", [assistant("idu_do", "run_command")], ["tool_not_allowed", "shell", "requested"]],
	"antigravity: tool without a name": ["antigravity", [assistant(undefined)], ["tool_unidentified", "unknown", "requested"]],
	"opencode: tool without a name": ["opencode", [j({ type: "tool_use", sessionID: "ses_uno123", part: { type: "tool", state: { status: "running", input: PRIVATE } } })], ["tool_unidentified", "unknown", "started"]],
	"opencode: tool that ended": ["opencode", [j({ type: "tool_use", sessionID: "ses_uno123", part: { type: "tool", tool: "bash", state: { status: "completed" } } })], ["tool_not_allowed", "shell", "finished"]],
};
const GOES_ON: Record<string, readonly [cli: string, lines: string[]]> = {
	"idu_do from start to end": ["codex", [item("mcp_tool_call", { server: "idu_pi", tool: "idu_do", status: "in_progress" }), done("mcp_tool_call", { server: "idu_pi", tool: "idu_do", status: "completed" })]],
	"idu_do that failed": ["codex", [item("mcp_tool_call", { server: "idu_pi", tool: "idu_do" }), done("mcp_tool_call", { server: "idu_pi", tool: "idu_do", status: "failed", error: { message: "no" } })]],
	"thoughts, plan and warnings": ["codex", [done("reasoning", { text: "the tool_call" }), item("todo_list", { items: [] }), item("todo_list", { items: [] }, "item.updated"), done("error", { message: "tool x" }), done("agent_message", { text: 'usa {"tool":"bash"}' })]],
	"a notice in plain text": ["codex", ['warning: unknown key "tool_timeout_sec" ignored']],
	"mcode: idu_do": ["mcode", [done("tool_call", { toolCall: { name: "mcp__idu-pi__idu_do" } })]],
	"commandcode: the end of idu_do, without its name": ["commandcode", [j({ type: "event", event: { type: "message_end", content: [{ type: "tool_use", id: "a", name: "idu_do" }] } }), j({ type: "event", event: { type: "tool_completed", toolCallId: "a" } })]],
	"commandcode: a result without name or call": ["commandcode", [j({ type: "event", event: { type: "tool_result" } })]],
	"opencode: idu_do": ["opencode", [j({ type: "tool_use", sessionID: "ses_uno123", part: { type: "tool", tool: "idu-pi_idu_do", state: { status: "completed" } } })]],
	"qwen: idu_do": ["qwen", [assistant("mcp__idu-pi__idu_do")]],
};

const checkStop = (name: string, cli: string, reply: PodaOrchestratorReply, [reason, category, state]: Expected): void => {
	assert.deepEqual([reply.ok, reply.violation], [false, true], `${name}: it has to be stopped`);
	assert.equal(reply.interruption?.cause as string, "isolation", name);
	const found = diagnosisOf(reply)!;
	assert.deepEqual([found.reason, found.category, found.state], [reason, category, state], name);
	assert.doesNotMatch(reply.text, /«\?»/, name);
	if (state !== "finished") assert.doesNotMatch(reply.text, /terminó de usar|ya había acabado/, `${name}: it does not say more than what was seen`);
	assert.ok(!j([reply.text, reply.interruption, reply.notes]).includes(PRIVATE), `${name}: nothing of what the event carried is kept (${cli})`);
};

for (const sessionId of [undefined, "s-1"]) {
	for (const [name, [cli, lines, expected]] of Object.entries(STOPPED)) {
		if (sessionId && cli !== "codex") continue;
		test(`[stops] ${name} (${cli}, ${sessionId ? "resumed" : "new"} session)`, async (t) => checkStop(name, cli, await run(isolatedHome(t), cli, lines, sessionId ? { sessionId } : {}), expected));
	}
	for (const [name, [cli, lines]] of Object.entries(GOES_ON)) {
		if (sessionId && cli !== "codex") continue;
		test(`[goes on] ${name} (${cli}, ${sessionId ? "resumed" : "new"} session)`, async (t) => {
			const reply = await run(isolatedHome(t), cli, lines, sessionId ? { sessionId } : {});
			assert.equal(reply.ok, true, reply.text);
			assert.equal(reply.violation, undefined);
		});
	}
}

test("[goes on] a kind of event nobody knows and that does not act leaves a notice, without what it carried", async (t) => {
	const reply = await run(isolatedHome(t), "codex", [item("status_ping", { note: PRIVATE }), item(PRIVATE, {})]);
	assert.equal(reply.ok, true, reply.text);
	assert.match(reply.notes.join("\n"), /2 eventos? .*no reconoce/);
	assert.ok(!j(reply).includes(PRIVATE));
});

test("the diagnosis says which call it was in numbers of PODA's own, and never the id, the name or the arguments that the CLI gave", async (t) => {
	const root = isolatedHome(t);
	const ido = (id: string, when = "item.started"): string => j({ type: when, item: { id, type: "mcp_tool_call", server: "idu_pi", tool: "idu_do", arguments: { look: PRIVATE } } });
	const other = (id: string | undefined, tool = "sleep"): string => j({ type: "item.started", item: { ...(id ? { id } : {}), type: "tool_call", tool } });
	const SECRET_ID = "call_ana_perez";
	const cases: [string, string[], object][] = [
		["the first one", [other(SECRET_ID)], { tool: "sleep", trace: { relation: "other_call", call: 1, before: 0, open: 0 } }],
		["after one that ended", [ido(SECRET_ID), ido(SECRET_ID, "item.completed"), other("b")], { tool: "sleep", trace: { relation: "other_call", call: 2, before: 1, open: 0 } }],
		["while one goes on", [ido(SECRET_ID), other("b")], { tool: "sleep", trace: { relation: "other_call", call: 2, before: 1, open: 1 } }],
		["the same call, called something else", [ido("a"), ido("a", "item.completed"), ido(SECRET_ID), other(SECRET_ID)], { tool: "sleep", trace: { relation: "same_call", call: 2, before: 2, open: 1 } }],
		["without an id", [ido("a"), other(undefined)], { tool: "sleep", trace: { relation: "unknown", call: null, before: 1, open: 1 } }],
		["one that PODA cannot name", [other(SECRET_ID, PRIVATE)], { tool: null, trace: { relation: "other_call", call: 1, before: 0, open: 0 } }],
	];
	for (const [name, lines, expected] of cases) {
		const reply = await run(root, "codex", lines);
		const found = diagnosisOf(reply)!;
		assert.deepEqual({ tool: found.tool, trace: found.trace }, expected, name);
		assert.ok(!j([reply.text, found, isolationNote("codex", found)]).includes(PRIVATE), name);
	}
	const second = await run(root, "kimi", [j({ role: "assistant", tool_calls: [{ id: "a", function: { name: "idu_do" } }, { id: "b", function: { name: "Shell" } }] })]);
	assert.deepEqual(diagnosisOf(second)!.trace, { relation: "other_call", call: 2, before: 1, open: 1 }, "those of the same line count");
	assert.match(isolationNote("codex", diagnosisOf(await run(root, "codex", cases[1]![1]))!), /tool pause sleep, .*not one of the accepted calls, 1 accepted before, 0 still open/);
});

test("a CLI that goes on running is ended at the first tool it must not use", async (t) => {
	const started = Date.now();
	checkStop("alive", "codex", await run(isolatedHome(t), "codex", STOPPED["subagent started"]![1], { alive: true }), STOPPED["subagent started"]![2]);
	assert.ok(Date.now() - started < 15_000);
});

test("Claude: a tool that is not idu_do stops the session only when the CLI ran it; a call it refused does not", () => {
	const init = j({ type: "system", subtype: "init", tools: ["mcp__idu-pi__idu_do"], mcp_servers: [{ name: "idu-pi" }], slash_commands: [], skills: [], plugins: [] });
	const result = (id: string, error?: boolean): string => j({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, ...(error === undefined ? {} : { is_error: error }), content: PRIVATE }] } });
	const violationsOf = (...lines: string[]): string[] => {
		const state = newClaudeStreamState();
		for (const line of [init, ...lines]) readClaudeStreamLine(state, line);
		return state.violations;
	};
	assert.deepEqual(violationsOf(assistant("mcp__idu-pi__idu_do"), result("u0")), []);
	assert.deepEqual(violationsOf(assistant("mcp__idu-pi__idu_do", "Bash"), result("u1", true)), [], "there is no such tool in the inventory, and the CLI said so");
	assert.equal(violationsOf(assistant("mcp__idu-pi__idu_do", "Bash"), result("u1")).length, 1);
	assert.equal(violationsOf(assistant(undefined), result("u0", false)).length, 1, "without a name it is not taken for idu_do");
	assert.ok(!violationsOf(assistant(PRIVATE), result("u0")).join().includes(PRIVATE));
});

test("Pi: a tool without a name, or seen only when it ended, is not taken for idu_do", () => {
	const violationsOf = (...lines: object[]): string[] => {
		const state = newClaudeStreamState();
		for (const line of lines) readPiStreamLine(state, j(line));
		return state.violations;
	};
	assert.deepEqual(violationsOf({ type: "tool_execution_start", toolCallId: "a", toolName: "idu_do" }, { type: "tool_execution_end", toolCallId: "a" }), []);
	assert.equal(violationsOf({ type: "tool_execution_start", toolCallId: "a" }).length, 1);
	assert.equal(violationsOf({ type: "tool_execution_end", toolCallId: "a", toolName: "bash" }).length, 1);
	assert.ok(!violationsOf({ type: "tool_execution_start", toolName: PRIVATE }).join().includes(PRIVATE));
});

test("a stop by isolation never makes PODA change of CLI by itself, whatever else the error says", () => {
	const found = classifyOrchestratorFailure({ errorClass: "ISOLATION", message: "quota exceeded", httpStatus: 429 });
	assert.equal(found.eligibleForAutoSwitch, false);
	assert.equal(found.kind as string, "isolation");
});

test("transferred session: the stop reaches the task and whoever goes on, the order stays whole, and nothing is sent again by itself", async (t) => {
	const root = isolatedHome(t);
	const script = join(root, "transfer.json");
	writeFileSync(script, j({ lines: [...AROUND.codex![0], j({ type: "error", error: { code: "rate_limit_exceeded", message: PRIVATE } }), ...STOPPED["subagent started"]![1]], wait: 700, alive: true }));
	const real = idupiOrchestratorPort({ launcher: () => ({ command: process.execPath, args: [join(root, "fake.mjs"), script] }) });
	const sent: { cli: string; text: string; sessionId: string | null; taskId?: string }[] = [];
	const orchestrator: PodaOrchestratorPort = {
		clis: () => ["claude", "codex"].map((name) => ({ name, available: true, clean: true })),
		models: async (cli) => (cli === "claude" ? ["opus"] : ["gpt-6.3-astra"]),
		send: (params) => {
			const { cli, model } = params.config;
			sent.push({ cli, text: params.text, sessionId: params.sessionId, taskId: params.taskId });
			if (cli === "codex") return real.send(params);
			return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "ok", slot: cli, harness: cli, model, sessionId: params.sessionId ?? `s${sent.length}`, durationMs: 5, tokens: { input: 1, output: 1 }, notes: [], contextTokens: 1 }) };
		},
	};
	const info: PodaInfoPort = { runs: () => [], runOutput: () => ({ status: "idle", text: "" }), stopRuns: async () => [], changes: async () => [], diff: async () => "", status: async () => [], quota: async () => [], sessions: () => [], list: async () => "", copy: async () => true, cliSessions: () => [], sessionTail: () => [] };
	const tasks = filePodaTaskStore(join(root, "proj"), { root: join(root, "mem") });
	let chat!: PodaChatState;
	const conv = new PodaConversation(
		{ chat: () => chat, setChat: (change) => void (chat = { ...chat, ...change }), notify: () => {}, openMissions: () => {}, openKeys: () => {}, quit: () => {} },
		{ agents: { list: () => [{ slot: "audit-1", harness: "codex", model: "openai-codex/gpt-6.3-astra", effort: "medium", role: "Auditoría", canWrite: false }], send: () => assert.fail("no agent may start") }, orchestrator, info, workingDir: join(root, "proj"), branch: "main", isSecret: () => false, guardOk: () => true, tasks, memory: filePodaProjectMemory(join(root, "proj"), join(root, "mem")) },
	);
	chat = { ...conv.initialChat(), orchestrator: { profile: "principal", cli: "claude", model: "opus", effort: "high" } };
	conv.loadModels();
	const pause = (ms: number): Promise<void> => new Promise((go) => setTimeout(go, ms));
	const settled = async (): Promise<void> => {
		for (let i = 0; i < 1500 && chat.pending; i++) await pause(20);
		assert.equal(chat.pending, null);
		await pause(60);
	};
	const write = (text: string): void => {
		conv.paste(text);
		conv.press("", { name: "return" });
	};
	const pick = (id: string): void => {
		const index = chat.picker?.items.findIndex((one) => one.id === id) ?? -1;
		assert.ok(index >= 0, id);
		chat = { ...chat, picker: { ...chat.picker!, index } };
		conv.press("", { name: "return" });
	};
	const move = (cli: string): void => {
		write("/terminal");
		pick(cli);
		if (chat.picker?.kind === "terminal-transfer") pick("continue_task");
	};
	await pause(30);
	write("Audita la fase 4");
	await settled();
	const id = tasks.activeTask()!.id;
	const at = new Date().toISOString();
	tasks.appendEvent(id, "op_update", { op: { id: "op-publish", label: "publicar", kind: "publish", safety: "never", state: "unknown", startedAt: at, updatedAt: at } });
	move("codex");
	const ORDER = `Implementa la corrección. ${'Un bloque con "comillas". '.repeat(150)}FIN-DEL-ENCARGO`;
	write(ORDER);
	await pause(150);
	assert.ok(chat.pending, "Codex is at work");
	write("y revisa también los tests");
	await settled();

	assert.deepEqual(sent.map((one) => one.cli), ["claude", "codex"], "the message that was waiting is not sent to the CLI that was stopped");
	assert.match(chat.editor.text, /revisa también los tests/, "it is given back");
	assert.equal(chat.orchestrator.cli, "codex", "PODA changes nothing by itself");
	const events = tasks.readEvents(id);
	const error = events.filter((event) => event.type === "error").at(-1)!.data as { cause: string; confidence: string; note: string; isolation?: Diagnosis };
	assert.deepEqual([error.cause, error.confidence], ["isolation", "confirmed"], "not the limit of requests that the CLI had told before");
	assert.deepEqual([error.isolation?.reason, error.isolation?.event, error.isolation?.category, error.isolation?.state], ["tool_not_allowed", "item.started", "subagent", "started"]);
	assert.equal(tasks.getTask(id)!.state, "interrupted");
	assert.equal(events.filter((event) => event.type === "instruction")[0]!.data.text, ORDER);

	chat = { ...chat, editor: { ...chat.editor, text: "", cursor: 0 } };
	move("claude");
	write("Sigue");
	await settled();
	const last = sent.at(-1)!;
	assert.deepEqual([last.cli, last.sessionId, last.taskId], ["claude", null, id]);
	assert.ok(last.text.includes(ORDER), "the order arrives whole");
	const problem = /^Last problem recorded.*$/m.exec(last.text)?.[0] ?? "";
	assert.match(problem, /codex isolation/);
	assert.match(problem, /subagent/);
	assert.match(problem, /effects unknown/);
	assert.match(last.text, /op-publish \[never\/unknown\/[a-z_]+\] canRetry=false/, "what is uncertain is told, not repeated");
	const kept: string[] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (readFileSync(path, "utf8").includes(PRIVATE)) kept.push(path);
		}
	};
	for (const dir of ["mem", "idu"]) walk(join(root, dir));
	assert.deepEqual(kept, [], "nothing of the event is on disk");
});
