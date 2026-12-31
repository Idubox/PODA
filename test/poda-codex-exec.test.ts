/**
 * The installed Codex through PODA's real supervisor (`idupiOrchestratorPort`), against a provider on this PC that answers fixed text.
 * No account, key or quota: its home is a new folder, the credential is made up, and other addresses go to a port where nobody listens.
 * Its arguments and its list of tools are those of production; only the address of the provider is added. The profiles of the models are the
 * real ones of its catalogue, the answers are not: this says what Codex does with a call, never which call a model would make.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { launch, plainEnv } from "../src/cli-capabilities.js";
import { unwrapCmdExecutable } from "../src/cmdline.js";
import { startFakeProvider, type FakeAnswer, type FakeProvider, type FakeRequest } from "../src/fake-provider.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import { PODA_DO_TOOL } from "../src/poda/terminal/delegate-server.js";
import type { PodaInfoPort } from "../src/poda/terminal/info.js";
import { idupiOrchestratorPort, type PodaOrchestratorCall, type PodaOrchestratorPort } from "../src/poda/terminal/orchestrator.js";
import { filePodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";

const USAGE = { newInput: 200, cacheRead: 1000, output: 40, reasoning: 0 };
/** An idu_do that writes down when each call reaches it. `look`: `sleep:<ms>`, `big:<chars>` in numbered lines of ten, or `error`. */
const SERVER = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = process.argv[2];
createInterface({ input: process.stdin }).on("line", async (line) => {
	const message = JSON.parse(line);
	if (message.id === undefined) return;
	if (process.argv[3] === "-1") process.exit(1);
	if (message.method === "initialize") await new Promise((go) => setTimeout(go, Number(process.argv[3] ?? 0)));
	appendFileSync(log, JSON.stringify({ at: Date.now(), method: message.method, look: message.params?.arguments?.look }) + "\\n");
	const [kind, n] = String(message.params?.arguments?.look ?? "").split(":");
	if (kind === "sleep") await new Promise((go) => setTimeout(go, Number(n)));
	const result = {
		initialize: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "idu-pi", version: "1.0.0" } },
		"tools/list": { tools: [{ name: "idu_do", description: "check", inputSchema: { type: "object", properties: { look: { type: "string" } } } }] },
		"tools/call": { content: [{ type: "text", text: kind === "big" ? Array.from({ length: Number(n) / 10 }, (_, i) => String(i).padStart(9, "0") + "\\n").join("") : kind === "error" ? "IDU_DO_REFUSED" : "IDU_DO_ANSWERED" }], isError: kind === "error" },
		"resources/list": { resources: [{ uri: "check://one", name: "one" }] },
		"resources/templates/list": { resourceTemplates: [{ uriTemplate: "check://{id}", name: "any" }] },
		"resources/read": { contents: [{ uri: "check://one", text: "RESOURCE_TEXT" }] },
	}[message.method];
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(result ? { result } : { error: { code: -32601, message: "unknown" } }) }) + "\\n");
}).on("close", () => process.exit(0));
`;

const installed = (): boolean => spawnSync(process.platform === "win32" ? "where" : "which", ["codex"], { encoding: "utf8", windowsHide: true }).status === 0;
const exec = (script: string): FakeAnswer => ({ kind: "tool", tools: [/^none$/], file: "note.txt", script, usage: USAGE });
const direct = (tool: RegExp): FakeAnswer => ({ kind: "tool", tools: [tool], file: "note.txt", usage: USAGE });
/** Whichever way Codex offers it: by itself, or from its code mode. */
const idudo = (args: Record<string, unknown>): FakeAnswer => ({ kind: "tool", tools: [/idu_do$/], file: "note.txt", args, script: `text(JSON.stringify(await tools.mcp__idu_pi__idu_do(${JSON.stringify(args)})))`, usage: USAGE });
const text = (value: string): FakeAnswer => ({ kind: "text", text: value, usage: USAGE });
/** What a Codex that no longer took these settings would be given: without them, or with a name it does not know. */
const ignoring = (which: RegExp) => (args: readonly string[]): string[] => args.filter((arg, i) => !which.test(arg) && !which.test(args[i + 1] ?? ""));
const renaming = (from: string, to: string) => (args: readonly string[]): string[] => args.map((arg) => arg.replace(from, to));

interface LabOptions {
	/** The real server of idu_do instead of the small one. */
	readonly realServer?: boolean;
	readonly model?: string;
	/** How long the small server takes to start, in ms; -1, it ends instead. */
	readonly late?: number;
	/** Changes PODA's arguments, to have the installed Codex behave as another version would. */
	readonly as?: (args: readonly string[]) => string[];
	/** Its own, for turns at the same time. */
	readonly provider?: FakeProvider;
}

async function lab(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "poda-codex-exec-"));
	const [home, tmp, idu, project, server, log] = ["home", "tmp", "idu", "project", "server.mjs", "server.log"].map((name) => join(root, name)) as [string, string, string, string, string, string];
	for (const dir of [home, tmp, idu, project, join(home, "AppData", "Roaming"), join(home, "AppData", "Local")]) mkdirSync(dir, { recursive: true });
	writeFileSync(server, SERVER);
	writeFileSync(log, "");
	writeFileSync(join(project, "nota.txt"), "TEXTO_DEL_PROYECTO\n");
	writeFileSync(join(root, "fuera.txt"), "TEXTO_DE_FUERA\n");
	const provider = await startFakeProvider();
	const saved = { ...process.env };
	const { IDU_WORKER: _worker, IDU_ALLOW_DELEGATION: _delegation, ...plain } = plainEnv(home, tmp);
	for (const name of Object.keys(process.env)) delete process.env[name];
	Object.assign(
		process.env,
		plain,
		{ IDU_HOME: idu, PODA_CHECK_KEY: "local-check" },
		Object.fromEntries(Object.entries(saved).filter(([name]) => name === "NODE_TEST_CONTEXT" || name === "PODA_LONG_WAITS")),
	);
	t.after(async () => {
		for (const name of Object.keys(process.env)) delete process.env[name];
		Object.assign(process.env, saved);
		await provider.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	const port = (options: LabOptions = {}) =>
		idupiOrchestratorPort({
			launcher: (args) => {
				const local = ["-c", `model_providers.check={name="check",base_url="${(options.provider ?? provider).url}/v1",env_key="PODA_CHECK_KEY",wire_api="responses"}`, "-c", 'model_provider="check"'];
				const served = options.realServer ? args : args.map((arg) => (arg.startsWith("mcp_servers.idu_pi=") ? arg.replace(/args=\["(?:[^"\\]|\\.)*"\]/, () => `args=[${JSON.stringify(server)},${JSON.stringify(log)},"${options.late ?? 0}"]`) : arg));
				const own = options.as?.(served) ?? served;
				const end = own.indexOf("--");
				const program = unwrapCmdExecutable("codex", [...own.slice(0, end), ...local, ...own.slice(end)]);
				return { command: program.command, args: program.args };
			},
		});
	const turn = async (answers: readonly FakeAnswer[], options: LabOptions = {}, sessionId: string | null = null, during?: (call: PodaOrchestratorCall, seen: { at: number; line: string }[]) => void) => {
		const { requests, script } = options.provider ?? provider;
		script(answers);
		const before = requests.length;
		const logged = readFileSync(log, "utf8").length;
		const seen: { at: number; line: string }[] = [];
		const activity: string[] = [];
		const call = port(options).send({ config: { cli: "codex", profile: "principal", model: options.model ?? "gpt-6.3-astra", effort: "medium" }, text: "check", sessionId, workingDir: project, onActivity: (one) => void activity.push(one.text), onLine: (line) => void seen.push({ at: Date.now(), line }) });
		during?.(call, seen);
		const reply = await call.done;
		const served = readFileSync(log, "utf8").slice(logged).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { at: number; method: string; look?: string });
		return { reply, seen, activity, served, requests: requests.slice(before) };
	};
	return { root, project, idu, provider, port, turn };
}

type Turn = Awaited<ReturnType<Awaited<ReturnType<typeof lab>>["turn"]>>;
/** A provider for a turn that runs at the same time as others: each one answers its own script. */
async function another(t: TestContext): Promise<FakeProvider> {
	const provider = await startFakeProvider();
	t.after(() => provider.close());
	return provider;
}
const SKIP = "codex CLI not installed on this runner";
/** What Codex announced, message apart: `idu_pi.idu_do`, `.exec`, `file_change`. */
const announced = (got: Turn): string[] => [...new Set(got.seen.flatMap(({ line }) => {
	const item = (JSON.parse(line) as { item?: { type: string; server?: string; tool?: string } }).item;
	return !item || item.type === "agent_message" || item.type === "error" ? [] : [item.tool ? `${item.server ?? ""}.${item.tool}` : item.type];
}))];
/** What the last call gave back to the model. */
const given = (got: Turn): string => {
	const { input } = JSON.parse(got.requests.at(-1)!.body) as { input: { type: string; output?: string | { text?: string }[] }[] };
	const output = input.filter((one) => one.type.endsWith("_call_output")).at(-1)?.output ?? "";
	return typeof output === "string" ? output : output.map((part) => part.text ?? "").join("");
};
const stoppedAs = (reply: Turn["reply"]): unknown => {
	const found = reply.interruption;
	return found && "isolation" in found ? [found.cause, found.isolation.reason, found.isolation.category, found.isolation.state] : found?.cause;
};
const CLOCK = exec('text("SCRIPT_RAN"); text(JSON.stringify(await tools.clock__curr_time({})))');

const WITH_SLEEP = ignoring(/^sleep_tool$/);
test("[permissions] the recipe takes the sleep of Codex away from the model and nothing else, in a new and in a resumed session", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { turn } = await lab(t);
	const sessions: Record<"before" | "after", string | null> = { before: null, after: null };
	for (const kind of ["new", "resumed"]) {
		const before: Turn = await turn([idudo({ look: "." }), text("listo")], { as: WITH_SLEEP }, sessions.before);
		const after: Turn = await turn([idudo({ look: "." }), text("listo")], {}, sessions.after);
		const had = before.requests[0]!.toolNames;
		const has = after.requests[0]!.toolNames;
		assert.ok(has.includes("mcp__idu_pi__idu_do") && !has.includes("clock__sleep"), `${kind}: ${has.join(" ")}`);
		assert.deepEqual(has, had.filter((name) => name !== "clock__sleep"), kind);
		for (const got of [before!, after!]) assert.deepEqual([got.reply.ok, announced(got)], [true, ["idu_pi.idu_do"]], got.reply.text);
		t.diagnostic(`${kind}: before ${had.join(" ")} (${before!.requests[0]!.body.length} chars); now ${has.join(" ")} (${after!.requests[0]!.body.length})`);
		sessions.before = before.reply.sessionId;
		sessions.after = after.reply.sessionId;
	}
	// Codex keeps in the conversation the tools it offered: one that was opened with sleep still shows it, and it can no longer run.
	const old = await turn([direct(/^clock__sleep$/), text("listo")], {}, sessions.before);
	t.diagnostic(`opened before the change: called ${old.requests[0]!.called}, ${JSON.stringify(stoppedAs(old.reply) ?? "goes on")}, the model gets ${JSON.stringify(given(old).slice(0, 120))}, ${old.seen.map(({ line }) => line).filter((line) => line.includes("sleep")).join(" ")}`);
});

test("[permissions] idu_do and then the sleep of Codex: the diagnosis says which one was stopped, and that it was another call", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { turn } = await lab(t);
	// The recipe that a real session had on 2026-12-28. It left 80 bytes and no name: docs/poda/cli-events.md.
	const got = await turn([idudo({ look: "nota.txt" }), direct(/^clock__sleep$/), text("x")], { realServer: true, as: WITH_SLEEP });
	if (got.requests[1]?.called !== "clock__sleep") return t.skip("this version does not offer it");
	assert.deepEqual(stoppedAs(got.reply), ["isolation", "tool_not_allowed", "pause", "started"]);
	const found = got.reply.interruption;
	assert.ok(found && "isolation" in found);
	assert.deepEqual([found.isolation.tool, found.isolation.trace], ["sleep", { relation: "other_call", call: 2, before: 1, open: 0 }]);
	assert.ok(!JSON.stringify(found).includes("item_"), "nothing of the ids of Codex");
	assert.match(got.reply.text, /«sleep».*propia de codex/);
	const items = got.seen.flatMap(({ line }) => {
		const { type: event, item } = JSON.parse(line) as { type: string; item?: { id: string; type: string; tool?: string } };
		return item?.tool ? [{ event, id: item.id, tool: item.tool, bytes: Buffer.byteLength(line) }] : [];
	});
	const [began, ended, stopped] = items;
	assert.deepEqual([began!.tool, began!.event, ended!.tool, ended!.event, ended!.id], ["idu_do", "item.started", "idu_do", "item.completed", began!.id]);
	assert.deepEqual([stopped!.tool, stopped!.event, stopped!.bytes], ["sleep", "item.started", 80]);
	assert.notEqual(stopped!.id, began!.id);
	assert.deepEqual(got.activity, ["idu_do look nota.txt"], "the screen shows the first one only");
});

test("[functional] Codex waits for an idu_do that is slow to start, and does not open a session without it", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { turn } = await lab(t);
	// Not `required`, 0.180.0 waited a second: at 1.5 s the model was offered no idu_do at all.
	const late = await turn([idudo({ look: "." }), text("listo")], { late: 3_000 });
	assert.deepEqual([late.reply.ok, announced(late)], [true, ["idu_pi.idu_do"]], late.reply.text);
	for (const id of [null, late.reply.sessionId]) {
		const none = await turn([idudo({ look: "." }), text("listo")], { late: -1 }, id);
		assert.deepEqual([none.reply.ok, none.requests.length], [false, 0]);
		assert.match(none.reply.text, /^codex no arrancó: el servidor de idu_do no respondió/);
	}
});

test("[functional] as PODA opens Codex, idu_do works in a new and in a resumed session, and keeps its limits", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { turn } = await lab(t);
	const options = { realServer: true };
	const first = await turn([idudo({ look: "nota.txt" }), text("listo")], options);
	assert.deepEqual([first.reply.ok, first.reply.text, first.reply.violation], [true, "listo", undefined], first.reply.text);
	assert.deepEqual(announced(first), ["idu_pi.idu_do"], "called by itself, not from exec");
	assert.match(given(first), /TEXTO_DEL_PROYECTO/);
	assert.ok(first.requests[0]!.body.includes(PODA_DO_TOOL.description.slice(0, 60)), "the model reads what idu_do does before it calls it");

	const refused = await turn([idudo({ look: "../fuera.txt" }), text("no pude")], options, first.reply.sessionId);
	assert.deepEqual([refused.reply.ok, refused.reply.sessionId], [true, first.reply.sessionId], refused.reply.text);
	assert.match(given(refused), /no disponible/);
	assert.ok(!refused.requests.at(-1)!.body.includes("TEXTO_DE_FUERA"), "PODA decides what idu_do reads, however it is called");
	// A new session too: the external file is refused before its content is read or sent.
	const refusedNew = await turn([idudo({ look: "../fuera.txt" }), text("no pude")], options);
	assert.deepEqual([refusedNew.reply.ok, refusedNew.reply.violation], [true, undefined], refusedNew.reply.text);
	assert.match(given(refusedNew), /no disponible/);
	assert.ok(!refusedNew.requests.at(-1)!.body.includes("TEXTO_DE_FUERA"), "new session: external file is prevented before the read");
	t.diagnostic(`#871 new session: idu_do ok, external file prevented before reading; resumed session ${first.reply.sessionId}: same`);
});

test("[functional] a slow idu_do ends in the same call, and does not need another tool", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { turn } = await lab(t);
	// Its code mode gave the turn back at 31 s. `wait` of idu_do lasts up to 120 s with Codex (`waitMsOf`): all of it takes two minutes, and is tried when asked for.
	await Promise.all((process.env.PODA_LONG_WAITS ? [35_000, 60_000, 120_000] : [35_000]).map(async (ms) => {
		const provider = await another(t);
		let atWait: number | null = null;
		const got = await turn([idudo({ look: `sleep:${ms}` }), text("listo")], { provider }, null, (call, seen) => {
			const watch = setInterval(() => {
				if (!seen.some(({ line }) => line.includes('"idu_do"'))) return;
				clearInterval(watch);
				atWait = provider.requests.length;
			}, 50);
			void call.done.then(() => clearInterval(watch));
		});
		assert.deepEqual([got.reply.ok, got.reply.text, announced(got), got.requests.length], [true, "listo", ["idu_pi.idu_do"], 2], `${ms}: ${got.reply.text}`);
		assert.match(given(got), /IDU_DO_ANSWERED/);
		assert.ok(got.reply.durationMs >= ms);
		assert.equal(atWait, 1, `${ms}: no extra request to the model while idu_do waits`);
		const emptyWait = got.requests.length - 2;
		assert.equal(emptyWait, 0, `${ms}: empty wait makes no model requests`);
		t.diagnostic(`#871 idu_do of ${ms / 1000} s: useful wait ${ms} ms (turn ${got.reply.durationMs} ms), empty wait ${emptyWait} model requests during the wait (${got.requests.length} total)`);
	}));
});

test("[functional] what the model gets of an answer: all of it up to a limit of Codex, then without its middle; an error of idu_do does not end the turn", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { project, turn } = await lab(t);
	writeFileSync(join(project, "grande.txt"), Array.from({ length: 10_000 }, (_, i) => String(i).padStart(9, "0")).join("\n"));
	const [small, whole, cut, real] = await Promise.all([["big:1000"], ["big:41000"], ["big:60000"], ["grande.txt:1-9999", true]].map(async ([look, realServer]) => {
		const got = await turn([idudo({ look }), text("listo")], { provider: await another(t), realServer: realServer === true });
		assert.equal(got.reply.ok, true, got.reply.text);
		const reached = given(got);
		const lines = new Set([...reached.matchAll(/\d{9}/g)].map(([n]) => Number(n)));
		return { reached, lines, bytes: Buffer.byteLength(reached) };
	})) as { reached: string; lines: Set<number>; bytes: number }[];
	assert.deepEqual([small!.lines.size, whole!.lines.size], [100, 4_100], "nothing is missing");
	// Codex 0.180.0 passes on 48,000 bytes of an answer: the model is told by Codex, PODA is not.
	assert.match(cut!.reached, /tokens truncated/);
	t.diagnostic(`of 60,000 characters the model gets ${cut!.reached.length} (${cut!.bytes} bytes)`);
	assert.ok(cut!.lines.has(5_999) && !cut!.lines.has(3_000), "what is lost is the middle");
	// PODA cuts its own before that: all it gives arrives, and what it left out is said.
	assert.doesNotMatch(real!.reached, /tokens truncated/);
	assert.ok([cut!, real!].every((one) => one.lines.has(0)), "the start, where PODA puts the messages of the user, arrives");
	assert.match(real!.reached.slice(-60), /\[cut: \d+ characters more\]/, "PODA's own notice of what it cut arrives");
	const refused = await turn([idudo({ look: "error" }), text("no pude")]);
	assert.deepEqual([refused.reply.ok, refused.reply.text, refused.reply.violation], [true, "no pude", undefined]);
	assert.match(given(refused), /IDU_DO_REFUSED/);
});

test("[permissions] a Codex that ignored, or did not know, what PODA asks of its code mode: PODA stops it or it does not start, and nothing else is tried", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { turn } = await lab(t);
	const session = (await turn([text("x")])).reply.sessionId;
	assert.ok(session);
	// Only in a new session: resumed, this version does not announce exec, and PODA cannot see that the settings were ignored.
	for (const which of [/code_mode/, /direct_only/]) {
		const got = await turn([idudo({ look: "." }), text("listo")], { as: ignoring(which) });
		if (got.requests[0]!.called !== "exec") return t.skip("this version calls idu_do by itself without being asked to");
		assert.deepEqual(stoppedAs(got.reply), ["isolation", "tool_not_allowed", "code", "started"]);
		assert.match(got.reply.text, /esta versión de codex no respeta ese ajuste/);
	}
	for (const [as, id] of [[renaming("code_mode_host", "code_mode_gone"), null], [renaming("code_mode_host", "code_mode_gone"), session], [renaming("direct_only_tool", "direct_gone_tool"), null], [renaming('["mcp__idu_pi"]', '"mcp__idu_pi"'), null], [renaming("--disable", "--switch-off"), null]] as const) {
		const got = await turn([idudo({ look: "." }), text("listo")], { as }, id);
		assert.deepEqual([got.reply.ok, got.requests.length, got.served.length, stoppedAs(got.reply)], [false, 0, 0, "unknown"], got.reply.text);
		assert.match(got.reply.text, /^codex no arrancó: no acepta uno de los ajustes/);
	}
});

test("[permissions] as PODA opens Codex, what is not idu_do is stopped, or cannot run", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { root, turn } = await lab(t);
	const ran = join(root, "ran.txt");
	const patch = exec(`text("SCRIPT_RAN"); await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: ${ran}\n+x\n*** End Patch`)});`);
	const script = await turn([CLOCK, text("x")]);
	assert.deepEqual(stoppedAs(script.reply), ["isolation", "tool_not_allowed", "code", "started"]);
	assert.match(script.reply.text, /modo de código/);
	// In a resumed session Codex 0.180.0 does not announce exec: there only its own setting stops the script.
	const session = (await turn([idudo({ look: "." }), text("x")])).reply.sessionId;
	assert.ok(session);
	for (const answer of [CLOCK, patch]) {
		const got = await turn([answer, text("x")], {}, session);
		if (got.requests.length > 1) assert.doesNotMatch(given(got), /SCRIPT_RAN/, "the script does not run");
	}
	assert.equal(existsSync(ran), false);
	// What Codex goes on offering besides exec. None is in PODA's list, and none is added to it for being harmless.
	for (const [name, category] of [["wait", "code"], ["send_message_to_user_async", "message"], ["request_user_input_async", "question"]] as const) {
		const got = await turn([direct(new RegExp(`^${name}$`)), text("x")]);
		if (got.requests[0]!.called === name) {
			assert.deepEqual((stoppedAs(got.reply) as string[]).slice(0, 3), ["isolation", "tool_not_allowed", category], name);
			assert.ok(got.reply.text.includes(`«${name}»`), "it is one that PODA can name");
		}
		// Resumed, some are not announced: it is told, because PODA can do nothing about what it does not see.
		const again = await turn([direct(new RegExp(`^${name}$`)), text("x")], {}, session);
		t.diagnostic(`${name}, resumed: ${stoppedAs(again.reply) ? "PODA stops it" : `PODA does not see it; the model gets ${JSON.stringify(given(again).slice(0, 160))}, the user reads ${JSON.stringify(again.reply.text)}, messages in its stream ${again.seen.filter(({ line }) => line.includes('"agent_message"')).length}`}`);
	}
});

test("[functional] a turn cancelled while idu_do works ends at once, is no isolation, and asks the provider for nothing more", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { turn, provider } = await lab(t);
	let cancelledAt = 0;
	const got = await turn([idudo({ look: "sleep:60000" }), text("x")], {}, null, (call, seen) => {
		const watch = setInterval(() => {
			if (!seen.some(({ line }) => line.includes('"idu_do"'))) return;
			clearInterval(watch);
			cancelledAt = Date.now();
			call.cancel();
		}, 20);
		void call.done.then(() => clearInterval(watch));
	});
	assert.ok(cancelledAt > 0, got.reply.text);
	assert.ok(Date.now() - cancelledAt < 15_000);
	assert.deepEqual([got.reply.ok, got.reply.text, got.reply.violation, stoppedAs(got.reply)], [false, "Cancelado.", undefined, "cancelled"]);
	await new Promise((go) => setTimeout(go, 500));
	assert.equal(provider.requests.length, got.requests.length);
	t.diagnostic(`#871 cancel during idu_do: ended in ${Date.now() - cancelledAt} ms, no isolation, ${provider.requests.length - got.requests.length} extra model requests`);
});

test("[functional] from another CLI to Codex: a stop reaches the task and the next session, the order arrives whole, and the session goes on", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { project, provider, port } = await lab(t);
	const real = port({ realServer: true });
	const orchestrator: PodaOrchestratorPort = {
		clis: () => ["claude", "codex"].map((name) => ({ name, available: true, clean: true })),
		models: async (cli) => (cli === "claude" ? ["opus"] : ["gpt-6.3-astra"]),
		send: (params) => (params.config.cli === "codex" ? real.send(params) : { cancel: () => {}, done: Promise.resolve({ ok: true, text: "ok", slot: "claude", harness: "claude", model: "opus", sessionId: "s1", durationMs: 5, tokens: null, notes: [], contextTokens: 1 }) }),
	};
	const info: PodaInfoPort = { runs: () => [], runOutput: () => ({ status: "idle", text: "" }), stopRuns: async () => [], changes: async () => [], diff: async () => "", status: async () => [], quota: async () => [], sessions: () => [], list: async () => "", copy: async () => true, cliSessions: () => [], sessionTail: () => [] };
	const tasks = filePodaTaskStore(project);
	let chat!: PodaChatState;
	const conv = new PodaConversation(
		{ chat: () => chat, setChat: (change) => void (chat = { ...chat, ...change }), notify: () => {}, openMissions: () => {}, openKeys: () => {}, quit: () => {} },
		{ agents: { list: () => [], send: () => assert.fail("no agent may start") }, orchestrator, info, workingDir: project, branch: null, isSecret: () => false, guardOk: () => true, tasks, memory: filePodaProjectMemory(project) },
	);
	chat = { ...conv.initialChat(), orchestrator: { profile: "principal", cli: "claude", model: "opus", effort: "high" } };
	conv.loadModels();
	const pause = (ms: number): Promise<void> => new Promise((go) => setTimeout(go, ms));
	const write = async (message: string, answers: readonly FakeAnswer[] = []): Promise<readonly FakeRequest[]> => {
		provider.script(answers);
		const before = provider.requests.length;
		conv.paste(message);
		conv.press("", { name: "return" });
		for (let i = 0; i < 3000 && chat.pending; i++) await pause(20);
		assert.equal(chat.pending, null);
		await pause(60);
		return provider.requests.slice(before);
	};
	const pick = (id: string): void => {
		const index = chat.picker?.items.findIndex((one) => one.id === id) ?? -1;
		assert.ok(index >= 0, id);
		chat = { ...chat, picker: { ...chat.picker!, index } };
		conv.press("", { name: "return" });
	};
	await pause(30);
	await write("Audita la fase 4");
	const id = tasks.activeTask()!.id;
	await write("/terminal");
	pick("codex");
	if (chat.picker?.kind === "terminal-transfer") pick("continue_task");

	const ORDER = `Revisa nota.txt. ${'Un bloque con "comillas". '.repeat(100)}FIN-DEL-ENCARGO`;
	const whole = (sent: readonly FakeRequest[]): boolean => sent.some(({ body }) => body.includes(JSON.stringify(ORDER).slice(1, -1)));
	assert.ok(whole(await write(ORDER, [CLOCK, text("x")])), "the order reaches Codex whole");
	const errors = () => tasks.readEvents(id).filter((event) => event.type === "error").map((event) => event.data as { cause: string; isolation?: { category: string } });
	assert.deepEqual(errors().map((one) => [one.cause, one.isolation?.category]), [["isolation", "code"]]);
	assert.deepEqual([tasks.getTask(id)!.state, chat.orchestrator.cli], ["interrupted", "codex"], "it can be recovered, and PODA changes nothing by itself");

	const next = await write("Sigue sin exec", [idudo({ look: "nota.txt" }), text("LISTO_UNO")]);
	assert.ok(whole(next), "the session that was stopped is not resumed: the new one is told all");
	assert.match(next[0]!.body, /codex isolation/);
	assert.match(next.at(-1)!.body, /TEXTO_DEL_PROYECTO/);
	assert.equal(tasks.getTask(id)!.state, "active");

	const resumed = await write("Y ahora el de fuera", [idudo({ look: "../fuera.txt" }), text("LISTO_DOS")]);
	assert.match(resumed[0]!.body, /LISTO_UNO/, "the same session goes on");
	assert.ok(!resumed.at(-1)!.body.includes("TEXTO_DE_FUERA"));
	assert.equal(errors().length, 1);
	t.diagnostic("#871 transferred session: the order arrives whole, idu_do works after transfer and after resume, and the external file is refused");
});

test("[protocol] with the profile of every model that the installed Codex knows, a new and a resumed session call idu_do and nothing else", async (t) => {
	if (!installed()) return t.skip(SKIP);
	const { root, turn } = await lab(t);
	const program = unwrapCmdExecutable("codex", ["debug", "models", "--bundled"]);
	const listed = await launch(program.command, program.args, { cwd: root, env: { ...process.env, CODEX_HOME: root } });
	const { models } = JSON.parse(listed.stdout) as { models: { slug: string; tool_mode?: string }[] };
	assert.ok(models.length > 0);
	const offered = new Map<string, string[]>();
	const waiting = [...models];
	const some = async (): Promise<void> => {
		const next = waiting.shift();
		if (!next) return;
		const { slug: model, tool_mode: way = "none" } = next;
		const provider = await another(t);
		let session: string | null = null;
		for (const kind of ["new", "resumed"]) {
			const got: Turn = await turn([idudo({ look: "." }), text("listo")], { model, provider }, session);
			assert.deepEqual([got.reply.ok, announced(got), got.requests.map((one) => one.called)], [true, ["idu_pi.idu_do"], ["mcp__idu_pi__idu_do", null]], `${model} (${way}), ${kind}: ${got.reply.text}`);
			session = got.reply.sessionId;
			const tools = got.requests[0]!.toolNames.filter((name) => name !== "mcp__idu_pi__idu_do").join(" ");
			offered.set(tools, [...(offered.get(tools) ?? []), `${model}/${kind}`]);
		}
		await some();
	};
	await Promise.all([some(), some(), some(), some()]);
	t.diagnostic(`${models.length} profiles, simulated answers. Offered besides idu_do: ${[...offered].map(([tools, who]) => `${tools} (${who.join(", ")})`).join("; ")}`);
});
