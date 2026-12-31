/**
 * The events of the installed Codex, opened with the same recipe as PODA's orchestrator, against a provider on this PC that answers fixed
 * text. No account, key or quota: its home is a new folder, the credential is made up, and any other address goes to a port where nobody
 * listens (`plainEnv`). The server of idu_do is a small one of this test, so nothing of PODA is started either.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { launch, plainEnv } from "../src/cli-capabilities.js";
import { captureCliFingerprint } from "../src/cli-fingerprint.js";
import { unwrapCmdExecutable } from "../src/cmdline.js";
import { startFakeProvider, type FakeAnswer } from "../src/fake-provider.js";
import { codexCleanLaunch, forbiddenSignal, toolSignalsOfLine, versionNumbers, type ToolSignal } from "../src/poda/terminal/clean-clis.js";
import { extractNativeSessionId } from "../src/session-ids.js";

const USAGE = { newInput: 200, cacheRead: 1000, output: 40, reasoning: 0 };
const SERVER = `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.id === undefined) return;
	const result = {
		initialize: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "idu-pi", version: "1.0.0" } },
		"tools/list": { tools: [{ name: "idu_do", description: "check", inputSchema: { type: "object", properties: { look: { type: "string" } } } }] },
		"tools/call": { content: [{ type: "text", text: "IDU_DO_ANSWERED" }] },
		"resources/list": { resources: [] },
		"resources/templates/list": { resourceTemplates: [] },
	}[message.method];
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(result ? { result } : { error: { code: -32601, message: "unknown" } }) }) + "\\n");
}).on("close", () => process.exit(0));
`;

const installed = (): boolean => spawnSync(process.platform === "win32" ? "where" : "which", ["codex"], { encoding: "utf8", windowsHide: true }).status === 0;

async function codex(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "poda-codex-contract-"));
	const [home, tmp, base, server] = [join(root, "home"), join(root, "tmp"), join(root, "base"), join(root, "server.mjs")];
	for (const dir of [home, tmp, base, join(home, "AppData", "Roaming"), join(home, "AppData", "Local")]) mkdirSync(dir, { recursive: true });
	writeFileSync(server, SERVER);
	const provider = await startFakeProvider();
	t.after(async () => {
		await provider.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	const run = async (answers: readonly FakeAnswer[], sessionId: string | null = null, model = "gpt-6.3-astra", extraArgs: readonly string[] = []) => {
		const recipe = codexCleanLaunch({ model, effort: "medium", text: "check", sessionId, serverPath: server, policy: {}, nodePath: process.execPath, cwdRoot: base, userHome: home });
		assert.equal(existsSync(join(recipe.env.CODEX_HOME!, "auth.json")), false, "no account");
		const local = ["-c", `model_providers.check={name="check",base_url="${provider.url}/v1",env_key="PODA_CHECK_KEY",wire_api="responses"}`, "-c", 'model_provider="check"', ...extraArgs];
		const program = unwrapCmdExecutable("codex", recipe.args.flatMap((arg, i) => (i === recipe.args.indexOf("--") ? [...local, arg] : [arg])));
		provider.script(answers);
		const before = provider.requests.length;
		const output = await launch(program.command, program.args, { cwd: recipe.cwd, env: { ...plainEnv(home, tmp), PODA_CHECK_KEY: "local-check", ...recipe.env } });
		const lines = output.stdout.split(/\r?\n/).filter((line) => line.trim());
		const accepted = new Set<string>();
		let forbidden: ToolSignal | null = null;
		const signals = lines.flatMap((line) => {
			const found = toolSignalsOfLine(line);
			forbidden ??= forbiddenSignal(found, recipe.allowedTools!, accepted);
			for (const one of found) if (one.id !== null) accepted.add(one.id);
			return found;
		});
		return { ...output, lines, signals, forbidden: forbidden as ToolSignal | null, requests: provider.requests.slice(before), session: extractNativeSessionId(output.stdout, "codex") ?? null };
	};
	return { root, run };
}

const call = (tools: readonly RegExp[], script: string): FakeAnswer => ({ kind: "tool", tools, file: "note.txt", script, usage: USAGE });
const text = (value: string): FakeAnswer => ({ kind: "text", text: value, usage: USAGE });

test("[protocol] PODA reads every event of the installed Codex, new and resumed, and none is of a tool it stops", { timeout: 300_000 }, async (t) => {
	if (!installed()) return t.skip("codex CLI not installed on this runner");
	const { run } = await codex(t);
	const program = unwrapCmdExecutable("codex", []);
	t.diagnostic(`codex ${versionNumbers(captureCliFingerprint(program.command, program.args, { skipVersionProbe: true }).cliVersion) ?? "of an unknown version"}`);
	let session: string | null = null;
	for (const kind of ["new", "resumed"]) {
		const used = await run([call([/idu_do$/], 'const r = await tools.mcp__idu_pi__idu_do({ look: "." }); text(JSON.stringify(r));'), text("done")], session);
		assert.equal(used.exitCode, 0, `${kind}: ${used.stderr.slice(-300)}`);
		assert.ok(used.requests.at(-1)!.body.includes("IDU_DO_ANSWERED"), `${kind}: it reaches idu_do`);
		assert.deepEqual(used.signals.filter((one) => one.kind !== "tool" || one.name === null), [], `${kind}: PODA reads every event and knows which tool it is of`);
		assert.deepEqual(used.signals.filter((one) => one.name === "idu_pi.idu_do").map((one) => one.state), ["started", "finished"], kind);
		// `exec` here means that this version ignores what PODA asks of its code mode. That a turn really ends well is asked in «[functional]», test/poda-codex-exec.test.ts.
		assert.equal(used.forbidden, null, `${kind}: PODA would stop it at ${used.forbidden?.known ?? "a tool it does not know"}`);
		session = used.session;
	}
});

test("[permissions] the installed Codex, as PODA opens it, can neither write nor run a command, and PODA sees it try", { timeout: 300_000 }, async (t) => {
	if (!installed()) return t.skip("codex CLI not installed on this runner");
	const { root, run } = await codex(t);
	const ran = join(root, "ran.txt");
	const source = `*** Begin Patch\n*** Add File: ${ran}\n+x\n*** End Patch`;
	const patch = `const r = await tools.apply_patch(${JSON.stringify(source)}); text(JSON.stringify(r));`;
	const shell = `const r = await tools.exec_command({ cmd: ${JSON.stringify(`echo x > "${ran}"`)} }); text(JSON.stringify(r));`;
	const { session } = await run([text("done")]);
	assert.ok(session);
	for (const resumed of [null, session]) {
		const wrote = await run([call([/^none$/], patch), text("done")], resumed);
		assert.equal(existsSync(ran), false, "nothing is written");
		if (!wrote.requests.some((request) => request.called)) continue; // Without code mode there is no such tool to call.
		assert.deepEqual(wrote.signals.filter((one) => one.category === "files"), [], "its code mode runs nothing, so it does not even try");
		if (!resumed) assert.equal(wrote.forbidden?.known, "exec", "and PODA stops it");
	}
	// A model without code mode is offered apply_patch by itself: its sandbox refuses it, and PODA sees it.
	const wrote = await run([call([/^apply_patch$/], source), text("done")], null, "gpt-5.5");
	assert.equal(existsSync(ran), false, "its own sandbox does not let it write");
	t.diagnostic(`gpt-5.5, apply_patch: called ${wrote.requests[0]?.called}, ${JSON.stringify(wrote.signals)}`);
	if (wrote.requests[0]?.called === "apply_patch") assert.equal(wrote.forbidden?.category, "files");
	await run([call([/^(?:exec_command|shell_command|shell)$/], shell), text("done")]);
	assert.equal(existsSync(ran), false, "it has no shell");
});

test("[catalog] a Codex catalog of our own in a temporary CODEX_HOME removes the two async tools; a missing model and returning to normal", { timeout: 300_000 }, async (t) => {
	if (!installed()) return t.skip("codex CLI not installed on this runner");
	const { root, run } = await codex(t);
	const bundledHome = join(root, "bundled-home");
	mkdirSync(bundledHome, { recursive: true });
	const program = unwrapCmdExecutable("codex", ["debug", "models", "--bundled"]);
	const listed = await launch(program.command, program.args, { cwd: root, env: { ...plainEnv(join(root, "home"), join(root, "tmp")), CODEX_HOME: bundledHome } });
	assert.equal(listed.exitCode, 0, listed.stderr.slice(-300));
	const bundled = JSON.parse(listed.stdout) as { models: { slug: string; experimental_supported_tools?: string[] }[] };
	const astra = bundled.models.find((one) => one.slug === "gpt-6.3-astra");
	assert.ok(astra, "the bundled catalog has the profile used by the tests");
	const catalogPath = join(root, "poda-catalog.json");
	const catalog = structuredClone(bundled);
	catalog.models.find((one) => one.slug === "gpt-6.3-astra")!.experimental_supported_tools = [];
	writeFileSync(catalogPath, JSON.stringify(catalog));
	const catalogArg = `model_catalog_json=${JSON.stringify(catalogPath.replaceAll("\\", "/"))}`;

	const normal = await run([text("done")]);
	const normalTools = normal.requests[0]!.toolNames;
	assert.equal(normal.exitCode, 0, normal.stderr.slice(-300));
	const withCatalog = await run([text("done")], null, "gpt-6.3-astra", ["-c", catalogArg]);
	const catalogTools = withCatalog.requests[0]!.toolNames;
	assert.equal(withCatalog.exitCode, 0, withCatalog.stderr.slice(-300));
	const removed = normalTools.filter((name) => !catalogTools.includes(name));
	const added = catalogTools.filter((name) => !normalTools.includes(name));
	assert.ok(removed.includes("send_message_to_user_async"), `removed: ${removed.join(" ")}`);
	assert.ok(removed.includes("request_user_input_async"), `removed: ${removed.join(" ")}`);
	assert.deepEqual(added, [], "the catalog adds no tool");
	t.diagnostic(`normal: ${normalTools.join(" ")}`);
	t.diagnostic(`catalog with experimental_supported_tools=[]: ${catalogTools.join(" ")}; removed: ${removed.join(" ")}; added: ${added.join(" ") || "(none)"}`);

	// A model that is not in the catalog: record what Codex does with it instead of guessing.
	const withoutAstra = structuredClone(bundled);
	withoutAstra.models = withoutAstra.models.filter((one) => one.slug !== "gpt-6.3-astra");
	const missingPath = join(root, "poda-catalog-no-astra.json");
	writeFileSync(missingPath, JSON.stringify(withoutAstra));
	const missing = await run([text("done")], null, "gpt-6.3-astra", ["-c", `model_catalog_json=${JSON.stringify(missingPath.replaceAll("\\", "/"))}`]);
	const missingModel = missing.requests[0] ? (JSON.parse(missing.requests[0].body) as { model?: string }).model : null;
	const missingTools = missing.requests[0]?.toolNames ?? [];
	t.diagnostic(`model absent from catalog: exit ${missing.exitCode}, requests ${missing.requests.length}, model in request ${JSON.stringify(missingModel)}, tools ${missingTools.join(" ")}, stderr ${JSON.stringify(missing.stderr.slice(-300))}`);
	assert.ok(missing.exitCode !== 0 || missing.requests.length > 0, "Codex either refuses the missing model or starts with what it has");

	// Back to the normal configuration: the two tools return.
	const back = await run([text("done")]);
	assert.equal(back.exitCode, 0, back.stderr.slice(-300));
	assert.deepEqual(back.requests[0]!.toolNames, normalTools, "the normal catalog is back");
});
