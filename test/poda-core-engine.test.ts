import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { addAccounts, apiEngine, unreadQuotes } from "../src/poda/core/api-engine.js";
import { chatAccount, chatProvider, chatUsage, ProviderError, type ModelAnswer, type ModelProvider, type ModelRequest, type ToolCall } from "../src/poda/core/chat-provider.js";
import { CORE_LIMITS, type CoreLimits } from "../src/poda/core/config.js";
import type { CoreEvent, CoreResult, CoreRun } from "../src/poda/core/contract.js";
import { podaCorePort } from "../src/poda/core/index.js";
import { CoreJournal, newRunId, readJournal } from "../src/poda/core/journal.js";
import { destinationOf } from "../src/poda/core/planner.js";
import { hideKeys, httpTransport } from "../src/poda/core/transport.js";
import { NotAllowed, Workspace } from "../src/poda/core/workspace.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { fileScope } from "../src/poda/terminal/task-sources.js";
import { accountInput, accountOutput } from "../src/poda/terminal/token-accounting.js";
import { account, FAKE_KEY, fakePort, KEY_ENV, profile } from "./poda-core-fakes.js";

const TASK = "Dónde se define el saludo y por dónde pasa";
const SECRET = `sk-proj-${"a1B2c3D4e5F6".repeat(4)}`;

function folder(t: TestContext): { readonly root: string; readonly logs: string; readonly outside: string } {
	const base = mkdtempSync(join(tmpdir(), "poda-core-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, "proyecto");
	const outside = join(base, "proyecto-ajeno");
	mkdirSync(join(root, "src"), { recursive: true });
	mkdirSync(join(root, "node_modules", "x"), { recursive: true });
	mkdirSync(outside);
	writeFileSync(join(root, "src", "saludo.ts"), "// uno\nexport function saludo(): string {\n\treturn \"hola\";\n}\n");
	writeFileSync(join(root, "src", "main.ts"), `import { saludo } from "./saludo.js";\nconsole.log(saludo());\nconst clave = "${SECRET}";\n`);
	writeFileSync(join(root, "node_modules", "x", "index.js"), "saludo de otro");
	writeFileSync(join(root, ".env"), "saludo=privado");
	writeFileSync(join(outside, "ajeno.ts"), "saludo ajeno");
	return { root, logs: join(base, "logs"), outside };
}

const call = (name: string, args: unknown, id = "c1"): ToolCall => ({ id, name, args: typeof args === "string" ? args : JSON.stringify(args) });
const says = (text: string, over: Partial<ModelAnswer> = {}): ModelAnswer => ({ text, calls: [], finish: "stop", servedModel: "modelo-a", account: account(100, 10), ...over });
const asks = (...calls: readonly ToolCall[]): ModelAnswer => says("", { calls, finish: "tools" });
/** A model that says what it is told, in order; the last one again and again. */
function script(...steps: readonly (ModelAnswer | Error | ((request: ModelRequest) => Promise<ModelAnswer> | ModelAnswer))[]): { readonly provider: () => ModelProvider; readonly seen: ModelRequest[] } {
	const seen: ModelRequest[] = [];
	return {
		seen,
		provider: () => async (request) => {
			const step = steps[Math.min(seen.length, steps.length - 1)]!;
			seen.push({ ...request, messages: structuredClone(request.messages) as ModelRequest["messages"] });
			if (step instanceof Error) throw step;
			return typeof step === "function" ? step(request) : step;
		},
	};
}
interface RunOptions {
	readonly limits?: Partial<CoreLimits>;
	readonly withdrawn?: () => readonly string[] | null;
	readonly sessionId?: string;
	readonly conversationId?: string;
	readonly task?: string;
	readonly dataTier?: "normal" | "critico";
	readonly onEvent?: (event: CoreEvent) => void;
}
function start(where: { readonly root: string; readonly logs: string }, provider: () => ModelProvider, options: RunOptions = {}): CoreRun {
	const agent = profile({ limits: { ...CORE_LIMITS, ...options.limits }, provider: { dataTier: options.dataTier ?? "normal" } });
	return apiEngine({ provider, journalDir: where.logs })({
		request: { alias: agent.alias, task: options.task ?? TASK, workingDir: where.root, files: [], sessionId: options.sessionId ?? null, askedBy: "t", conversationId: options.conversationId ?? "conv-1" },
		plan: { id: "p", destination: destinationOf(agent), tier: "normal", tierReason: "" },
		profile: agent,
		key: FAKE_KEY,
		withdrawn: options.withdrawn ?? (() => []),
		...(options.onEvent ? { onEvent: options.onEvent } : {}),
	});
}
const lastTool = (request: ModelRequest): string => {
	const last = request.messages.filter((one) => one.role === "tool").at(-1);
	return last?.content ?? "";
};
const logOf = (result: CoreResult): string => readFileSync(result.logPath!, "utf8");

test("PODA Core reads the project: it finds, reads, answers with lines, and says what it really read", async (t) => {
	const where = folder(t);
	const model = script(asks(call("search", { text: "SALUDO" })), asks(call("read", { path: "src/saludo.ts", from: 2, to: 4 })), says("Se define en src/saludo.ts:2 y lo llama src/main.ts:2. También src/otro.ts:9."));
	const events: CoreEvent[] = [];
	const result = await start(where, model.provider, { onEvent: (event) => events.push(event) }).done;
	assert.equal(result.outcome, "finished");
	assert.match(result.text, /Leído de verdad.*src\/main\.ts:1-2 · src\/saludo\.ts:2-4/);
	assert.match(result.text, /Citas sin leer.*src\/otro\.ts:9$/);
	assert.deepEqual([result.account?.inputTotal, result.account?.outputVisible, result.accountPartial], [300, 30, false]);
	const found = lastTool(model.seen[1]!);
	assert.match(found, /src\/main\.ts:2: console\.log/);
	assert.match(found, /búsqueda incompleta: no miré en node_modules/);
	assert.ok(!/ajeno|=privado|de otro/.test(found));
	assert.match(lastTool(model.seen[2]!), /2: export function saludo/);
	assert.deepEqual(events.map((one) => one.seq), events.map((_, index) => index + 1));
	assert.deepEqual([events[0]!.kind, events.at(-1)!.kind], ["started", "ended"]);
});

test("no key reaches the provider or the record, and the text of a file is not kept", async (t) => {
	const where = folder(t);
	const model = script(asks(call("read", { path: "src/main.ts" })), asks(call("search", { text: "clave" }, "c2")), says(`En src/main.ts:3 hay ${SECRET}`));
	const result = await start(where, model.provider, { task: `Mira ${SECRET}` }).done;
	const all = JSON.stringify([model.seen.map((one) => one.messages), result, logOf(result)]);
	assert.ok(!all.includes(SECRET));
	assert.ok(!all.includes(FAKE_KEY));
	assert.ok(!logOf(result).includes("console.log"), "where it read and its hash, not what it read");
	assert.match(logOf(result), /"sha256":"[0-9a-f]{64}"/);
	assert.deepEqual(readdirSync(where.root).sort(), [".env", "node_modules", "src"], "nothing is written in the project");
});

test("paths that leave the project, private ones, links and devices are refused, however they are written", async (t) => {
	const where = folder(t);
	const workspace = new Workspace({ root: where.root, withdrawn: () => [] });
	const bad = ["../proyecto-ajeno/ajeno.ts", "src/../../proyecto-ajeno/ajeno.ts", join(where.outside, "ajeno.ts"), "/etc/passwd", "\\\\servidor\\c$\\x", "\\\\?\\C:\\x", "C:src/main.ts", "src/main.ts::$DATA", "src/main.ts:oculto", ".env", "src/.env.local", ".git/config", "id_rsa", "datos.sqlite", "datos.sqlite-wal", "clave.gpg", "src/prod.env", "NUL", "src/con.txt", "src/main.ts.", "src /main.ts", "src\0/main.ts", "", 7, null, "src", "src/no-existe.ts"];
	for (const path of bad) assert.throws(() => workspace.read(path), NotAllowed, String(path));
	assert.match(workspace.read("src\\main.ts").text, /^src\/main\.ts:1-/);
	assert.throws(() => workspace.read("src/main.ts", 5, 2), NotAllowed);
	assert.throws(() => workspace.read("src/main.ts", 999), NotAllowed);

	symlinkSync(where.outside, join(where.root, "enlace"), "junction");
	assert.throws(() => workspace.read("enlace/ajeno.ts"), /enlace/);
	linkSync(join(where.outside, "ajeno.ts"), join(where.root, "src", "duro.ts"));
	assert.throws(() => workspace.read("src/duro.ts"), /enlace duro/);
	const all = await workspace.search("saludo", undefined, new AbortController().signal);
	assert.ok(!all.text.includes("ajeno"));
	assert.match(all.text, /no miré en .*enlace/);
	await assert.rejects(workspace.search("saludo", "..", new AbortController().signal), NotAllowed);
});

test("a file that becomes another one between looking at it and opening it is not read", (t) => {
	const where = folder(t);
	let change = () => {};
	const workspace = new Workspace({ root: where.root, withdrawn: () => [], beforeOpen: () => change() });
	change = () => {
		renameSync(join(where.root, "src"), join(where.root, "antes"));
		writeFileSync(join(where.outside, "main.ts"), "de fuera");
		symlinkSync(where.outside, join(where.root, "src"), "junction");
	};
	assert.throws(() => workspace.read("src/main.ts"), NotAllowed);
});

test("what the user takes away is not read, and stops an agent that already had it", async (t) => {
	const where = folder(t);
	const scope = fileScope(join(where.root, "src", "saludo.ts"));
	const denied = script(asks(call("read", { path: "src/saludo.ts" })), says("No me dejaron leerlo."));
	const first = await start(where, denied.provider, { withdrawn: () => [scope] }).done;
	assert.match(lastTool(denied.seen[1]!), /el usuario retiró ese archivo/);
	assert.equal(first.outcome, "incomplete", "it answered without having seen anything");

	let withdrawn: readonly string[] | null = [];
	for (const [now, why] of [[[scope], /retiró src\/saludo\.ts mientras trabajaba/], [null, /no puede leer ahora la tarea/]] as const) {
		withdrawn = [];
		const model = script(asks(call("read", { path: "src/saludo.ts" })), says("no se debe llegar aquí"));
		const result = await start(where, model.provider, { withdrawn: () => withdrawn, onEvent: (event) => void (event.kind === "tool_done" && (withdrawn = now)) }).done;
		assert.equal(result.outcome, "incomplete");
		assert.match(result.text, why);
		assert.equal(model.seen.length, 1, "nothing else is sent");
	}
});

test("a withdrawal reaches a file or a folder by whichever of its names is written", async (t) => {
	const where = folder(t);
	const alias = join(dirname(where.root), "acceso");
	symlinkSync(where.root, alias, process.platform === "win32" ? "junction" : "dir");
	const realScope = fileScope(join(where.root, "src", "saludo.ts"));
	const aliasScope = fileScope(join(alias, "src", "saludo.ts"));
	for (const [root, scope] of [[alias, aliasScope], [where.root, aliasScope], [alias, realScope], [where.root, realScope]] as const) {
		const workspace = new Workspace({ root, withdrawn: () => [scope] });
		assert.throws(() => workspace.read("src/saludo.ts"), /el usuario retiró ese archivo/, `${root} / ${scope}`);
		assert.equal(workspace.stillGranted("src/saludo.ts"), false, `${root} / ${scope}`);
		assert.equal(workspace.stillGranted("src/main.ts"), true, `${root} / ${scope}`);
	}
	// A folder withdrawn by another name hides what is inside it.
	for (const [root, scope] of [[alias, fileScope(join(alias, "src"))], [where.root, fileScope(join(alias, "src"))]] as const) {
		const workspace = new Workspace({ root, withdrawn: () => [scope] });
		assert.throws(() => workspace.read("src/saludo.ts"), /el usuario retiró/, `${root} / ${scope}`);
		assert.equal(workspace.stillGranted("src/main.ts"), false, `${root} / ${scope}`);
		assert.equal(workspace.stillGranted("node_modules/x/index.js"), true, `${root} / ${scope}`);
	}
	// A file no longer on disk is still compared as it was written.
	rmSync(join(where.root, "src", "main.ts"));
	const gone = new Workspace({ root: alias, withdrawn: () => [fileScope(join(alias, "src", "main.ts"))] });
	assert.equal(gone.stillGranted("src/main.ts"), false);
	// Bare `file:` withdraws every external file, not the files of the project.
	for (const root of [where.root, alias]) {
		const workspace = new Workspace({ root, withdrawn: () => ["file:"] });
		assert.match(workspace.read("src/saludo.ts").text, /^src\/saludo\.ts:1-/, root);
		assert.equal(workspace.stillGranted("src/saludo.ts"), true, root);
	}
	// The same with the engine and the project opened by its other name.
	const denied = script(asks(call("read", { path: "src/saludo.ts" })), says("no se debe pedir"));
	const result = await start({ ...where, root: alias }, denied.provider, { withdrawn: () => [aliasScope] }).done;
	assert.match(lastTool(denied.seen[1]!), /el usuario retiró ese archivo/);
	assert.equal(result.outcome, "incomplete");
});

test("what the model asks for wrongly is answered to it, and nothing outside its two tools exists", async (t) => {
	const where = folder(t);
	const wrong: readonly [ToolCall, RegExp][] = [
		[call("read", "{ path: src"), /no son JSON válido/],
		[call("read", "[1]"), /tienen que ser un objeto/],
		[call("read", { path: "src/main.ts", shell: "dir" }), /no admite `shell`/],
		[call("bash", { command: "dir" }), /no existe la herramienta/],
		[call("constructor", {}), /no existe la herramienta/],
		[call("search", { text: "a" }), /de 2 a 200 caracteres/],
		[call("read", { path: "../x" }), /sale del proyecto/],
	];
	for (const [one, why] of wrong) {
		const model = script(asks(one), asks(call("read", { path: "src/saludo.ts" }, "c2")), says("En src/saludo.ts:2"));
		const result = await start(where, model.provider).done;
		assert.match(lastTool(model.seen[1]!), why);
		assert.equal(result.outcome, "finished", "it can correct itself");
	}
});

test("it always keeps enough to conclude: requests, tokens, time and going round", async (t) => {
	const where = folder(t);
	let n = 0;
	const busy = () => asks(call("read", { path: "src/saludo.ts", from: 1, to: (n++ % 4) + 1 }, `c${n}`));
	const cases: readonly [string, Partial<CoreLimits>, () => ModelAnswer, number][] = [
		["turns", { maxTurns: 3 }, busy, 3],
		["tokens", { maxTokens: 10_000, maxAnswerTokens: 3_000 }, () => ({ ...busy(), account: account(1_500, 100) }), 2],
		["repeated", {}, () => asks(call("read", { to: 2, path: "src/saludo.ts" })), 5],
	];
	for (const [limit, limits, step, requests] of cases) {
		const model = script((request) => (request.tools.length > 0 ? step() : says("Hasta aquí: src/saludo.ts:1")));
		const result = await start(where, model.provider, { limits }).done;
		assert.deepEqual([limit, result.limit, result.outcome, model.seen.length], [limit, limit, "incomplete", requests]);
		assert.match(result.text, /Hasta aquí/);
		assert.deepEqual(model.seen.at(-1)!.tools, []);
	}
	const late = script(async (request) => (request.tools.length > 0 ? (await new Promise((next) => setTimeout(next, 400)), busy()) : says("Hasta aquí")));
	assert.equal((await start(where, late.provider, { limits: { maxMs: 500 } }).done).limit, "time");
	const none = script(says("no se debe pedir"));
	const poor = await start(where, none.provider, { limits: { maxTokens: 100 } }).done;
	assert.deepEqual([poor.outcome, poor.started, none.seen.length], ["incomplete", false, 0], "what does not fit is not sent");
});

test("a stop and the end of its time cut the request at once, and say that it may have been charged", async (t) => {
	const where = folder(t);
	const hangs = () => script(asks(call("read", { path: "src/saludo.ts" })), (request) => new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason as Error))));
	const stopped = start(where, hangs().provider, { onEvent: (event) => void (event.kind === "model_request" && event.turn === 2 && setImmediate(() => stopped.cancel())) });
	const cancelled = await stopped.done;
	assert.deepEqual([cancelled.outcome, cancelled.accountPartial, cancelled.started], ["cancelled", true, true]);
	assert.match(cancelled.text, /pudo cobrarse/);
	assert.match(logOf(cancelled), /"kind":"ended","outcome":"cancelled"/);
	const late = await start(where, hangs().provider, { limits: { maxMs: 300 } }).done;
	assert.deepEqual([late.outcome, late.limit, late.errorClass], ["uncertain", "time", "EXECUTION_TIMEOUT"]);
	const early = start(where, script(says("nunca")).provider);
	early.cancel();
	const never = await early.done;
	assert.deepEqual([never.outcome, never.started], ["cancelled", false]);
});

test("it goes on from where it was without asking the model again for what it had said", async (t) => {
	const where = folder(t);
	const cut = script(asks(call("read", { path: "src/saludo.ts" }), call("read", { path: "src/main.ts", to: 2 }, "c2")), new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account"));
	const first = await start(where, cut.provider).done;
	assert.deepEqual([first.outcome, first.accountPartial, cut.seen.length], ["uncertain", true, 2], "it is not sent again by itself");
	writeFileSync(join(where.root, "src", "saludo.ts"), "export const saludo = () => \"adiós\";\n");
	const model = script(says("En src/saludo.ts:1"));
	const second = await start(where, model.provider, { sessionId: first.runId }).done;
	assert.equal(second.outcome, "finished");
	assert.equal(model.seen.length, 1);
	assert.deepEqual(model.seen[0]!.messages.map((one) => one.role), ["system", "user", "assistant", "tool", "tool"]);
	assert.match(model.seen[0]!.messages[3]!.content, /cambió desde la vez anterior[\s\S]*adiós/);
	assert.ok(!/cambió/.test(model.seen[0]!.messages[4]!.content));
	assert.ok(second.notes.some((one) => /sin respuesta y pudieron cobrarse.*: 1$/.test(one)));
	assert.deepEqual([first.account?.inputTotal, first.accountPartial, second.account?.inputTotal, second.accountPartial], [100, true, 100, false], "each one has its own, and adding them counts nothing twice");
	for (const other of [{ sessionId: second.runId }, { sessionId: first.runId, task: "otra cosa" }, { sessionId: "CORE-20260101000000-core.lectura-00000000" }, { sessionId: "../../x" }]) {
		const refused = await start(where, script(says("no")).provider, other).done;
		assert.deepEqual([refused.outcome, refused.refusal, refused.started], ["refused", "session_mismatch", false]);
	}
});

test("an answer without looking, an empty one and another model are said", async (t) => {
	const where = folder(t);
	const guess = await start(where, script(says("Estará en src/a.ts:1")).provider).done;
	assert.deepEqual([guess.outcome, guess.notes.includes("respondió sin mirar el proyecto")], ["incomplete", true]);
	assert.match(guess.text, /Citas sin leer.*src\/a\.ts:1/);
	const empty = await start(where, script(asks(call("read", { path: "src/main.ts" })), says("")).provider).done;
	assert.deepEqual([empty.outcome, empty.errorClass], ["incomplete", "EMPTY_TERMINAL_RESULT"]);
	const other = await start(where, script(asks(call("read", { path: "src/main.ts" })), says("src/main.ts:1", { servedModel: "modelo-b" })).provider).done;
	assert.ok(other.notes.some((one) => /se pidió simulado\/modelo-a y el proveedor dice que respondió modelo-b/.test(one)));
	assert.deepEqual(unreadQuotes("ver a.ts:3, https://x.com:80 y 10:30", [{ path: "src/a.ts", from: 1, to: 5, sha256: "" }]), []);
});

test("the key of the run, which looks like no key at all, is taken out of whatever brings it back", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "nota.txt"), `uno\nvalor ${FAKE_KEY}\n`);
	const model = script(
		{ ...asks(call("read", { path: "src/nota.txt" }), call("search", { text: FAKE_KEY }, "c2"), call(FAKE_KEY, {}, "c3")), text: `Voy a buscar ${FAKE_KEY}` },
		says(`Es ${FAKE_KEY}, en src/nota.txt:2`, { servedModel: `m-${FAKE_KEY}` }),
	);
	const result = await start(where, model.provider, { task: `Busca ${FAKE_KEY}` }).done;
	assert.equal(model.seen.length, 2);
	assert.ok(!JSON.stringify([model.seen.map((one) => one.messages), result, logOf(result)]).includes(FAKE_KEY));
	assert.match(result.text, /Es \[REDACTED\], en src\/nota\.txt:2/);
	// As a name of a call, written with escapes, and where cutting it would leave a piece.
	const escaped = `\\u0063${FAKE_KEY.slice(1)}`;
	const sly = script(asks(call("read", { path: "src/nota.txt" }, FAKE_KEY), call("read", `{"path":"src/nota.txt","${escaped}":1}`, "c2"), call("search", `{"text":"${"a".repeat(175)}${escaped}"}`, "c3")), says("src/nota.txt:2"));
	const events: CoreEvent[] = [];
	const run = start(where, sly.provider, { onEvent: (event) => events.push(event) });
	const slyResult = await run.done;
	assert.equal(sly.seen.length, 2);
	for (const piece of [FAKE_KEY, FAKE_KEY.slice(0, 12), escaped]) assert.ok(!JSON.stringify([sly.seen.map((one) => one.messages), slyResult, logOf(slyResult), events, run.snapshot()]).includes(piece), piece);
	const journal = new CoreJournal(newRunId("core.lectura"), where.logs, (text) => text.replaceAll(FAKE_KEY, "·"));
	journal.event({ kind: "tool_denied", call: "c", why: FAKE_KEY });
	journal.close();
	journal.close();
	assert.match(readFileSync(journal.path, "utf8"), /"why":"·"/);
	const cut = await start(where, script(new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account", `a medias ${FAKE_KEY}`)).provider).done;
	assert.equal(cut.partial, "a medias [REDACTED]");
});

test("a piece of a private key is not shown because its header was left out", async (t) => {
	const where = folder(t);
	const inside = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj"];
	writeFileSync(join(where.root, "src", "ejemplo.md"), ["antes", `-----BEGIN ${"PRIVATE"} KEY-----`, ...inside, `-----END ${"PRIVATE"} KEY-----`, "después"].join("\n"));
	const workspace = new Workspace({ root: where.root, withdrawn: () => [] });
	const piece = workspace.read("src/ejemplo.md", 3, 6).text;
	const found = (await workspace.search("BKcwggSj", undefined, new AbortController().signal)).text;
	for (const line of inside) assert.ok(!`${piece}${found}`.includes(line));
	assert.match(piece, /3: \[línea oculta[^\n]*\n4: \[línea oculta[^\n]*\n5: \[línea oculta[^\n]*\n6: después/, "and each line keeps its number");
	assert.match(found, /Sin coincidencias/, "nor is it told that it is there");
	// Of PGP, and one encrypted that has no end.
	for (const [head, tail] of [[`-----BEGIN PGP ${"PRIVATE"} KEY BLOCK-----`, `-----END PGP ${"PRIVATE"} KEY BLOCK-----`], [`-----BEGIN RSA ${"PRIVATE"} KEY-----`, "esto ya es texto"]] as const) {
		writeFileSync(join(where.root, "src", "otra.md"), ["antes", head, "Proc-Type: 4,ENCRYPTED", "", ...inside, tail, "después"].join("\n"));
		const text = workspace.read("src/otra.md").text;
		for (const line of inside) assert.ok(!text.includes(line), head);
		assert.match(text, /1: antes[\s\S]*8: después/);
	}
});

test("a file that the model finds has to be one that its provider may see", async (t) => {
	const where = folder(t);
	mkdirSync(join(where.root, "src", "prod-credentials"));
	const files = ["src/production-credentials.json", "src/prod-credentials/config.json", "src/prod-credenciales.json", "src/db-contraseñas.json"];
	for (const file of files) writeFileSync(join(where.root, file), "{ \"zona\": \"saludo-privado\" }");
	const steps = [asks(...files.map((path, index) => call("read", { path }, `r${index}`)), call("search", { text: "saludo-privado" }, "c2")), says("src/production-credentials.json:1")];
	const normal = script(...steps);
	await start(where, normal.provider).done;
	assert.ok(!JSON.stringify(normal.seen[1]!.messages).includes("zona"));
	assert.match(JSON.stringify(normal.seen[1]!.messages), /no puede ver datos de nivel/);
	assert.match(lastTool(normal.seen[1]!), /Sin coincidencias[\s\S]*sin mirar/);
	const critical = script(...steps);
	await start(where, critical.provider, { dataTier: "critico" }).done;
	assert.ok(JSON.stringify(critical.seen[1]!.messages).includes("zona"));
});

test("what does not fit is not taken in, so that it can still conclude", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "grande.txt"), `${"palabra ".repeat(12)}\n`.repeat(400));
	const model = script(asks(call("read", { path: "src/grande.txt" })), asks(call("read", { path: "src/grande.txt", to: 3 }, "c2")), says("src/grande.txt:1"));
	const result = await start(where, model.provider, { limits: { maxTokens: 16_000, maxAnswerTokens: 3_000 } }).done;
	assert.match(lastTool(model.seen[1]!), /no cabe en lo que queda/);
	assert.equal(result.text.split("\n")[0], "src/grande.txt:1");
	assert.deepEqual(result.evidence.map((one) => one.to), [3], "what was not given was not read");
	// What is said on the calls that follow takes room too: whatever the size of the first one, it gets to conclude.
	for (let to = 330; to <= 400; to += 5) {
		const many = script(asks(call("read", { path: "src/grande.txt", to }), ...Array.from({ length: 12 }, (_, index) => call("read", { path: `../${index}` }, `n${index}`))), says("src/grande.txt:1"));
		await start(where, many.provider, { limits: { maxTokens: 20_000, maxAnswerTokens: 3_000 } }).done;
		assert.equal(many.seen.length, 2, `${to} líneas`);
	}
});

test("what is taken away while the last answer is being written does not come out in it", async (t) => {
	const where = folder(t);
	let withdrawn: readonly string[] = [];
	const model = script(asks(call("read", { path: "src/saludo.ts" })), () => ((withdrawn = [fileScope(join(where.root, "src", "saludo.ts"))]), says("Devuelve hola, en src/saludo.ts:3")));
	const result = await start(where, model.provider, { withdrawn: () => withdrawn }).done;
	assert.equal(result.outcome, "incomplete");
	assert.match(result.text, /retiró src\/saludo\.ts/);
	assert.ok(!JSON.stringify([result, logOf(result)]).includes("Devuelve hola"));
	assert.equal(result.account?.inputTotal, 200, "but it was paid for");
	const none = script(says("no se debe pedir"));
	const refused = await start(where, none.provider, { sessionId: result.runId, withdrawn: () => withdrawn }).done;
	assert.deepEqual([refused.outcome, none.seen.length], ["refused", 0], "what it had said was written with it");
	assert.match(refused.text, /ya había leído src\/saludo\.ts/);
	const again = await start(where, script(says("src/saludo.ts:3")).provider, { sessionId: result.runId }).done;
	assert.deepEqual([again.outcome, again.account?.inputTotal], ["finished", 100], "given back, it goes on, and pays only for what it asks for");
	assert.equal(readJournal(again.runId, where.logs)!.discarded.length, 1, "the answer thrown away still takes its place in the margin");
});

test("nothing is asked for once its time is over, also when the clock could not ring", async (t) => {
	const where = folder(t);
	const model = script(asks(call("read", { path: "src/saludo.ts" })), says("no se debe pedir"));
	const busy = (event: CoreEvent): void => {
		if (event.kind !== "tool_done") return;
		const until = Date.now() + 450;
		while (Date.now() < until);
	};
	const result = await start(where, model.provider, { limits: { maxMs: 400 }, onEvent: busy }).done;
	assert.deepEqual([result.outcome, result.limit, model.seen.length], ["incomplete", "time", 1]);
});

test("output that one request splits and another does not is counted whole", () => {
	const usage = (reasoning?: number) => chatAccount({ prompt_tokens: 10, completion_tokens: 100, ...(reasoning === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }) });
	for (const [a, b] of [[undefined, 40], [40, undefined], [40, 10], [undefined, undefined]] as const) assert.equal(accountOutput(addAccounts(usage(a), usage(b))!), 200);
});

test("a failure that cannot be written down still says whether it may have been charged", async (t) => {
	const where = folder(t);
	const full = (event: CoreEvent): void => {
		if (event.kind === "model_failed") throw new Error("disco lleno");
	};
	const never = await start(where, script(new ProviderError("No salió", false, "PROVIDER_UNAVAILABLE", "provider_or_account", "", false)).provider, { onEvent: full }).done;
	assert.deepEqual([never.outcome, never.started, never.accountPartial], ["failed", false, false]);
	const cut = await start(where, script(new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account")).provider, { onEvent: full }).done;
	assert.deepEqual([cut.outcome, cut.started, cut.accountPartial], ["uncertain", true, true]);
});

test("going on twice keeps what may have been charged each time, and says what can no longer be read", async (t) => {
	const where = folder(t);
	const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");
	const first = await start(where, script(asks(call("read", { path: "src/saludo.ts" })), cut).provider).done;
	rmSync(join(where.root, "src", "saludo.ts"));
	const second = await start(where, script(cut).provider, { sessionId: first.runId }).done;
	assert.ok(second.notes.some((one) => /la ejecución anterior lo leyó y ahora no se puede/.test(one)));
	const third = await start(where, script(says("No está.")).provider, { sessionId: second.runId }).done;
	assert.ok(third.notes.some((one) => /pudieron cobrarse.*: 2$/.test(one)), third.notes.join(" | "));
	// One that was refused, or never left, was not charged.
	const refused = await start(where, script(asks(call("read", { path: "src/main.ts" })), new ProviderError("No", false, "RATE_LIMITED", "provider_or_account")).provider).done;
	assert.deepEqual([refused.outcome, refused.accountPartial], ["failed", false]);
	const after = await start(where, script(says("src/main.ts:1")).provider, { sessionId: refused.runId }).done;
	assert.deepEqual([after.outcome, after.accountPartial, after.notes], ["finished", false, []]);
});

test("a file that is no longer there does not leave the rest of the run without room", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "grande.txt"), `${"palabra ".repeat(12)}\n`.repeat(300));
	const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");
	const first = await start(where, script(asks(call("read", { path: "src/grande.txt" })), { ...asks(call("read", { path: "src/saludo.ts" }, "c2")), account: account(10_500, 10) }, cut).provider, { limits: { maxTokens: 45_000 } }).done;
	rmSync(join(where.root, "src", "grande.txt"));
	const model = script(asks(call("read", { path: "src/main.ts" }, "c3")), says("src/main.ts:1"));
	const second = await start(where, model.provider, { sessionId: first.runId, limits: { maxTokens: 45_000 } }).done;
	assert.equal(second.outcome, "finished", second.text);
});

// ── over the network, against a server of this machine ────────────────

type Handler = (body: Record<string, any>, response: ServerResponse, request: IncomingMessage) => void;
async function serve(t: TestContext, handler: Handler): Promise<string> {
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => handler(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>, response, request));
	});
	await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
	t.after(() => (server.closeAllConnections(), server.close()));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
}
const sse = (...events: readonly unknown[]): string => events.map((one) => `data: ${typeof one === "string" ? one : JSON.stringify(one)}\n\n`).join("");
const USAGE = { prompt_tokens: 50, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens_details: { reasoning_tokens: 2 } };
/** Letter by letter where it hurts: in the middle of a line, of a character and of an argument. */
function inPieces(response: ServerResponse, text: string, size = 7): void {
	response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
	const bytes = Buffer.from(text, "utf8");
	const next = (at: number): void => void (at >= bytes.length ? response.end() : response.write(bytes.subarray(at, at + size), () => setImmediate(next, at + size)));
	next(0);
}
const ask = (endpoint: string, signal = new AbortController().signal) => chatProvider({ endpoint, transport: httpTransport(FAKE_KEY), key: FAKE_KEY })({ model: "modelo-a", effort: null, messages: [{ role: "user", content: "hola" }], tools: [], maxAnswerTokens: 10, signal });

test("an answer in pieces is put together whole, whatever they cut", async (t) => {
	const endpoint = await serve(t, (_, response) =>
		inPieces(response, `: comentario\r\n\r\n${sse({ model: "modelo-a", choices: [{ delta: { content: "año " } }] }, { choices: [{ delta: { content: "🙂", tool_calls: [{ index: 1, id: "b", function: { name: "read", arguments: "{}" } }, { index: 0, id: "a", function: { name: "search", arguments: "{\"te" } }] } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "xt\":\"ñu\"}" } }] }, finish_reason: "tool_calls" }] }, { choices: [{ delta: {}, finish_reason: "" }], usage: USAGE }, "[DONE]")}`, 1));
	const answer = await ask(endpoint);
	assert.equal(answer.text, "año 🙂");
	assert.deepEqual(answer.calls, [{ id: "a", name: "search", args: "{\"text\":\"ñu\"}" }, { id: "b", name: "read", args: "{}" }]);
	assert.deepEqual([answer.finish, answer.account?.newInput, answer.account?.cacheRead, answer.account?.outputVisible, answer.account?.reasoning], ["tools", 30, 20, 5, 2]);
	assert.equal(chatAccount({}), null);
	assert.equal(chatAccount({ prompt_tokens: 5 })?.newInput, null, "what is not said of the cache is not known");
});

test("what a provider says that it cost counts only when it fits with itself", () => {
	const text = (usage?: object, content = "hola") => JSON.stringify({ choices: content ? [{ delta: { content } }] : [], ...(usage ? { usage } : {}) });
	const of = (...events: readonly string[]) => {
		const { account: one, doubtful } = chatUsage([...events, "[DONE]"]);
		return [one && accountInput(one), one && accountOutput(one), doubtful];
	};
	const good = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
	assert.deepEqual(of(text(), text(good, "")), [100, 20, false]);
	assert.deepEqual(of(text(), text({ ...good, total_tokens: 999 }, "")), [null, null, true], "a total that matches none of its parts");
	assert.deepEqual(of(text(good), text()), [null, null, true], "it went on writing after saying it");
	assert.deepEqual(of(text()), [null, null, false], "it said nothing");
	// Again and again, with what there is so far.
	assert.deepEqual(of(text({ prompt_tokens: 100, completion_tokens: 10 }), text({ prompt_tokens: 100, completion_tokens: 30 })), [100, 30, false]);
	assert.deepEqual(of(text({ completion_tokens: 5 }), text({ completion_tokens: 10 })), [null, 10, false]);
	assert.deepEqual(of(text(good), text({ prompt_tokens: 100, completion_tokens: 5 })), [null, null, true]);
	assert.deepEqual(of(text({ ...good, completion_tokens_details: { reasoning_tokens: 50 } }, ""), text(good, "")), [null, null, true], "the first one contradicts itself");
	assert.deepEqual(of(text(), text({ prompt_tokens: 0 }, "")), [null, null, true], "no request is of nothing");
	// The cache apart from the input: seen by its size, or by the total.
	for (const apart of [{ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 150 } }, { prompt_tokens: 100, completion_tokens: 20, total_tokens: 170, cache_read_input_tokens: 50 }]) {
		const one = chatAccount(apart)!;
		assert.deepEqual([one.newInput, one.cacheAccounting], [100, "separate"]);
		assert.equal(accountInput(one), 100 + one.cacheRead!);
		assert.equal(accountInput(addAccounts(one, chatAccount(good))!), 200 + one.cacheRead!, "added to one that counts it inside");
	}
});

test("a figure that does not fit with the others is not used, and one that is not said does not become another", () => {
	const event = (value: object) => JSON.stringify(value);
	const wrote = event({ choices: [{ delta: { content: "hola" } }] });
	const doubtful = (usage: object, ...after: string[]) => chatUsage([wrote, event({ choices: [], usage }), ...after]);
	for (const usage of [
		{ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 150 } },
		{ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, completion_tokens_details: { reasoning_tokens: 30 } },
		{ prompt_tokens: 100, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 1.5 } },
	]) assert.deepEqual(doubtful(usage), { account: null, doubtful: true }, event(usage));
	assert.equal(doubtful({ completion_tokens: 1 }, wrote).doubtful, true, "it went on writing");
	const half = doubtful({ completion_tokens: 20, cache_read_input_tokens: 15 });
	assert.deepEqual([half.doubtful, accountInput(half.account!), accountOutput(half.account!)], [false, null, 20], "the cache alone is not the input");
	// Each one says a part of its cache, and the sum is still of all of it.
	const read = chatAccount({ prompt_tokens: 100, completion_tokens: 20, cache_read_input_tokens: 50, total_tokens: 170 })!;
	const written = chatAccount({ prompt_tokens: 100, completion_tokens: 20, cache_creation_input_tokens: 30, total_tokens: 150 })!;
	assert.deepEqual([accountInput(read), accountInput(written), accountInput(addAccounts(read, written)!), accountOutput(addAccounts(read, written)!)], [150, 130, 280, 40]);
});

test("what a provider sends after its end is not of the answer", async () => {
	const said = [{ model: "modelo-a", choices: [{ delta: { content: "hola" }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }];
	const ask = (...after: unknown[]) => {
		const body = Buffer.from(sse(...said, "[DONE]", ...after));
		const provider = chatProvider({ endpoint: "https://api.invalid", key: FAKE_KEY, transport: async () => ({ status: 200, contentType: "text/event-stream", body: (async function* () { yield body; })() }) });
		return provider({ model: "modelo-a", effort: null, messages: [], tools: [], maxAnswerTokens: 10, signal: new AbortController().signal });
	};
	const clean = await ask("[DONE]");
	assert.deepEqual([clean.text, clean.account?.inputTotal, clean.doubtfulUsage], ["hola", 10, undefined]);
	const more = await ask({ choices: [{ delta: { content: " y adiós", tool_calls: [{ index: 0, function: { name: "read", arguments: "{}" } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }, "esto no es JSON");
	assert.deepEqual([more.text, more.calls, more.account, more.doubtfulUsage], ["hola", [], null, true]);
});

test("what an earlier run spent is not forgotten: neither an answer thrown away without a figure, nor by one that was cut while taking it", async (t) => {
	const where = folder(t);
	let withdrawn: readonly string[] = [];
	const scope = fileScope(join(where.root, "src", "saludo.ts"));
	const mute = script(asks(call("read", { path: "src/saludo.ts" })), () => ((withdrawn = [scope]), says("Devuelve hola", { account: null })));
	const first = await start(where, mute.provider, { withdrawn: () => withdrawn }).done;
	const most = readJournal(first.runId, where.logs)!.discarded[0]!.tokens;
	assert.ok(most > 100, `${most}`);
	const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");
	const second = await start(where, script(cut).provider, { sessionId: first.runId }).done;
	assert.equal(second.accountPartial, true);
	assert.deepEqual(readJournal(second.runId, where.logs)!.discarded.map((one) => one.tokens), [most], "the same, and once");

	const long = await start(where, script(asks(call("read", { path: "src/saludo.ts" })), asks(call("read", { path: "src/main.ts" }, "c2")), cut).provider).done;
	const pending = readJournal(long.runId, where.logs)!.uncertainTokens;
	const halfway: CoreRun = start(where, script(says("no se debe pedir")).provider, { sessionId: long.runId, onEvent: (event) => void (event.kind === "tool_requested" && halfway.cancel()) });
	const stopped = await halfway.done;
	assert.deepEqual([stopped.outcome, stopped.started], ["cancelled", false]);
	const model = script(says("src/saludo.ts:3 y src/main.ts:1"));
	const last = await start(where, model.provider, { sessionId: stopped.runId }).done;
	assert.deepEqual([last.outcome, last.account?.inputTotal, model.seen[0]!.messages.filter((one) => one.role === "tool").length], ["finished", 100, 2]);
	assert.deepEqual([readJournal(last.runId, where.logs)!.uncertain, readJournal(last.runId, where.logs)!.uncertainTokens], [1, pending]);
});

test("what an answer without a figure counted for is the same however many times the run is gone on with", async (t) => {
	const where = folder(t);
	const path = join(where.root, "src", "grande.txt");
	writeFileSync(path, `${"palabra ".repeat(10)}\n`.repeat(150));
	const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");
	const mute = { account: null };
	const first = await start(where, script({ ...asks(call("read", { path: "src/grande.txt" })), ...mute }, { ...asks(call("read", { path: "src/main.ts" }, "c2")), ...mute }, cut).provider).done;
	const counted = (runId: string) => readJournal(runId, where.logs)!.answers.map((one) => one.tokens);
	assert.ok(counted(first.runId)[1]! > 4_000, `${counted(first.runId)}`);
	writeFileSync(path, "poco\n");
	const second = await start(where, script(cut).provider, { sessionId: first.runId }).done;
	assert.deepEqual(counted(second.runId), counted(first.runId));
});

test("what was read before still counts as read after a run that could not read it again", async (t) => {
	const where = folder(t);
	const path = join(where.root, "src", "saludo.ts");
	const scope = [fileScope(path)];
	const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");
	const first = await start(where, script({ ...asks(call("read", { path: "src/saludo.ts" })), text: "Voy a mirar" }, cut).provider).done;
	const refusedAfter = async (runId: string) => {
		const none = script(says("no se debe pedir"));
		const result = await start(where, none.provider, { sessionId: runId, withdrawn: () => scope }).done;
		assert.deepEqual([result.refusal, none.seen.length], ["session_mismatch", 0], result.text);
	};
	// It was stopped as it began to read it again; that continuation spent the only heir the first run can have.
	const halfway: CoreRun = start(where, script(cut).provider, { sessionId: first.runId, onEvent: (event) => void (event.kind === "tool_requested" && halfway.cancel()) });
	const stopped = await halfway.done;
	await refusedAfter(stopped.runId);
	const again = await start(where, script(says("no se debe pedir")).provider, { sessionId: first.runId }).done;
	assert.match(again.text, /ya se siguió; sigue /);
	// A fresh run whose file is not there to be read when it goes on.
	const source = await start(where, script({ ...asks(call("read", { path: "src/saludo.ts" })), text: "Voy a mirar" }, cut).provider).done;
	const text = readFileSync(path, "utf8");
	rmSync(path);
	const second = await start(where, script(cut).provider, { sessionId: source.runId }).done;
	writeFileSync(path, text);
	await refusedAfter(second.runId);
	let withdrawn: readonly string[] = [];
	const third = await start(where, script(() => ((withdrawn = scope), says("Devuelve hola"))).provider, { sessionId: second.runId, withdrawn: () => withdrawn }).done;
	assert.match(third.text, /retiró src\/saludo\.ts/);
	// Two records that say that each goes on from the other are of no run.
	const [one, other] = [newRunId("core.a"), newRunId("core.b")];
	const header = (runId: string, resumes: string) => writeFileSync(join(where.logs, `${runId}.jsonl`), `${JSON.stringify({ kind: "header", runId, resumes, revision: "r", task: "t", workingDir: "w", pending: 0, pendingTokens: 0, read: [] })}\n`);
	header(one, other);
	header(other, one);
	assert.equal(readJournal(one, where.logs), null);
});

test("of a key nothing is left, not even its ends, wherever it is written", (t) => {
	const where = folder(t);
	const keys = ["primera-clave-inventada-larga", FAKE_KEY];
	const said = `API_KEY=${FAKE_KEY} y ${keys[0]}`;
	assert.ok(!hideKeys(said, keys).includes("****"), hideKeys(said, keys));
	assert.ok(!hideKeys(`${keys[0]}-y-su-final`, [keys[0]!, `${keys[0]}-y-su-final`]).includes("final"), "one inside another");
	const id = newRunId("core.lectura");
	const journal = new CoreJournal(id, where.logs, (text) => hideKeys(text, keys));
	journal.event({ kind: "model_answer", request: "r", account: null, servedModel: { known: false, why: "" }, tokens: 1 }, { text: said, calls: [] });
	const log = readFileSync(join(where.logs, `${id}.jsonl`), "utf8");
	assert.ok(!log.includes("****") && !log.includes(FAKE_KEY), log);
});

test("a request that nobody answered takes its place in what is left to whoever goes on", async (t) => {
	const where = folder(t);
	const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");
	const limits = { maxTokens: 24_000 };
	const first = await start(where, script(asks(call("read", { path: "src/saludo.ts" })), cut).provider, { limits }).done;
	const asked = logOf(first).trim().split("\n").map((line) => JSON.parse(line) as { kind: string; tokens?: number }).filter((one) => one.kind === "model_request").at(-1)!.tokens!;
	assert.ok(asked > CORE_LIMITS.maxAnswerTokens);
	let last = first;
	let turns = 0;
	for (; turns < 8 && last.outcome === "uncertain"; turns++) {
		const next = await start(where, script(cut).provider, { limits, sessionId: last.runId }).done;
		last = next;
		if (next.outcome === "refused") break;
	}
	assert.equal(last.outcome, "refused", "it does not ask for ever, a cut request at a time");
	assert.match(last.text, /no queda margen/);
	assert.ok(turns <= Math.ceil(limits.maxTokens / asked), `${turns} veces con ${asked}`);
});

test("a file with a letter of another alphabet is not taken for a small one", async (t) => {
	const where = folder(t);
	writeFileSync(join(where.root, "src", "kana.txt"), `${"あ".repeat(80)}\n`.repeat(80));
	writeFileSync(join(where.root, "src", "latin.txt"), `${"a".repeat(80)}\n`.repeat(80));
	const told = async (path: string): Promise<boolean> => {
		const model = script(asks(call("read", { path })), says(`${path}:1`));
		await start(where, model.provider, { limits: { maxTokens: 7_000, maxAnswerTokens: 1_000 } }).done;
		return /no cabe en lo que queda/.test(lastTool(model.seen[1]!));
	};
	assert.deepEqual([await told("src/kana.txt"), await told("src/latin.txt")], [true, false], "as many letters, and three times as many bytes");
});

test("an answer that does not come whole is uncertain, and a refusal is not", async (t) => {
	const cases: readonly [string, Handler, Partial<ProviderError>][] = [
		["cut", (_, response) => (response.writeHead(200, { "content-type": "text/event-stream" }), response.write(sse({ choices: [{ delta: { content: "a medias" } }] }), () => response.destroy())), { uncertain: true, partial: "a medias", errorClass: "PROVIDER_UNAVAILABLE" }],
		["ended early", (_, response) => inPieces(response, sse({ choices: [{ delta: { content: "a medias" } }] })), { uncertain: true, partial: "a medias" }],
		["without its last mark", (_, response) => inPieces(response, sse({ choices: [{ delta: { content: "a medias" }, finish_reason: "stop" }] })), { uncertain: true, partial: "a medias" }],
		["a reason that is no good end", (_, response) => inPieces(response, sse({ choices: [{ delta: { content: "a medias" }, finish_reason: "error" }] }, "[DONE]")), { uncertain: true, partial: "a medias", errorClass: "HARNESS_ERROR_ENVELOPE" }],
		["tools that it does not name", (_, response) => inPieces(response, sse({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }, "[DONE]")), { uncertain: true }],
		["not JSON", (_, response) => inPieces(response, sse("{ esto no")), { uncertain: true, errorClass: "HARNESS_ERROR_ENVELOPE" }],
		["error inside", (_, response) => inPieces(response, sse({ error: { code: "insufficient_quota", message: `sin saldo para ${FAKE_KEY}` } })), { uncertain: true, errorClass: "QUOTA_EXHAUSTED" }],
		["401", (_, response) => response.writeHead(401).end(JSON.stringify({ error: { message: `Incorrect API key: ${FAKE_KEY}` } })), { uncertain: false, errorClass: "AUTH_EXPIRED" }],
		["429", (_, response) => response.writeHead(429).end("slow down"), { uncertain: false, errorClass: "RATE_LIMITED" }],
		["503", (_, response) => response.writeHead(503).end(""), { uncertain: true, errorClass: "PROVIDER_UNAVAILABLE" }],
	];
	for (const [what, handler, wanted] of cases) {
		const error = await ask(await serve(t, handler)).then(() => assert.fail(what), (err: unknown) => err as ProviderError);
		assert.ok(error instanceof ProviderError, what);
		for (const [name, value] of Object.entries(wanted)) assert.equal(error[name as keyof ProviderError], value, `${what}: ${name}`);
		assert.ok(!error.message.includes(FAKE_KEY), what);
	}
	const closed = createServer();
	await new Promise<void>((ready) => closed.listen(0, "127.0.0.1", ready));
	const port = (closed.address() as AddressInfo).port;
	await new Promise((next) => closed.close(next));
	for (const endpoint of [`http://127.0.0.1:${port}/v1`, "http://127.0.0.1:1/v1"]) {
		const gone = await ask(endpoint).then(() => assert.fail(endpoint), (err: unknown) => err as ProviderError);
		assert.deepEqual([gone.sent, gone.uncertain], [false, false], `it never left: ${gone.message}`);
	}
});

test("a provider that sends elsewhere is not followed", async (t) => {
	let visits = 0;
	const other = await serve(t, (_, response) => (visits++, response.end()));
	const endpoint = await serve(t, (_, response) => response.writeHead(307, { location: other }).end());
	await assert.rejects(ask(endpoint), ProviderError);
	assert.equal(visits, 0);
});

// ── from idu_do ──────────────────────────────────────────────────────────

test("from idu_do: the work is done by API with no CLI started, the CLI still does its own, and off nothing is left of it", async (t) => {
	const where = folder(t);
	const home = join(where.logs, "home");
	mkdirSync(home, { recursive: true });
	const before = { home: process.env.IDU_HOME, key: process.env[KEY_ENV] };
	process.env.IDU_HOME = home;
	process.env[KEY_ENV] = FAKE_KEY;
	t.after(() => {
		for (const [name, value] of [["IDU_HOME", before.home], [KEY_ENV, before.key]] as const) value === undefined ? delete process.env[name] : (process.env[name] = value);
	});
	const requests: { readonly body: Record<string, any>; readonly authorization: string | undefined }[] = [];
	const endpoint = await serve(t, (body, response, request) => {
		requests.push({ body, authorization: request.headers.authorization });
		const step = body.messages.filter((one: { role: string }) => one.role === "tool").length;
		const tool = (name: string, args: unknown) => sse({ model: "modelo-a", choices: [{ delta: { tool_calls: [{ index: 0, id: `t${step}`, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] }, { choices: [], usage: USAGE }, "[DONE]");
		inPieces(response, step === 0 ? tool("search", { text: "function saludo" }) : step === 1 ? tool("read", { path: "src/saludo.ts", from: 1, to: 4 }) : sse({ model: "modelo-a", choices: [{ delta: { content: "Se define en src/saludo.ts:2 y devuelve el texto en src/saludo.ts:3." }, finish_reason: "stop" }] }, { choices: [], usage: USAGE }, "[DONE]"), 64);
	});
	const config = (enabled: boolean): void => writeFileSync(join(home, "poda-core.json"), JSON.stringify({ enabled, providers: { local: { endpoint, keyEnv: KEY_ENV, dataTier: "normal" } }, agents: { "core.lectura": { provider: "local", model: "modelo-a" } } }));
	const records: any[] = [];
	const options = (port = fakePort()): DelegateToolOptions & { readonly cli: ReturnType<typeof fakePort> } => ({ cli: port, port: podaCorePort(port), workingDir: where.root, clean: true, parent: "poda-terminal:t:1", floor: "normal", ledger: { record: (one: unknown) => void records.push(one), recent: () => [] } } as never);
	const textOf = async (args: object, on: DelegateToolOptions): Promise<string> => (await callDelegateTool(args, on)).content[0]!.text;

	config(true);
	const on = options();
	assert.match(await textOf({}, on), /core\.lectura\s+poda-core\s+local\/modelo-a · reads/, "where it would run is seen before anything is spent");
	assert.equal(requests.length, 0);
	const answer = await textOf({ need: TASK, agent: "core.lectura" }, on);
	assert.match(answer, /core\.lectura \(poda-core · local\/modelo-a\)/);
	assert.match(answer, /Se define en src\/saludo\.ts:2/);
	assert.match(answer, /Leído de verdad.*src\/saludo\.ts:1-4/);
	assert.ok(!/Citas sin leer/.test(answer));
	assert.deepEqual([requests.length, requests[0]!.authorization, requests[0]!.body.model], [3, `Bearer ${FAKE_KEY}`, "modelo-a"]);
	assert.deepEqual(on.cli.calls.filter((one) => one.method === "send"), [], "no CLI was started");
	const record = records.find((one) => one.kind === "run");
	assert.deepEqual([record.slot, record.harness, record.outcome, record.wrote, /^CORE-/.test(record.runId)], ["core.lectura", "poda-core", "finished", false, true]);
	assert.ok(!JSON.stringify([answer, records]).includes(FAKE_KEY));

	const byCli = options();
	assert.match(await textOf({ need: TASK, agent: "explore-1" }, byCli), /Se define en src\/a\.ts:3/);
	assert.equal(byCli.cli.calls.filter((one) => one.method === "send").length, 1);
	assert.equal(requests.length, 3, "and the API was not used for it");

	delete process.env[KEY_ENV];
	const keyless = options();
	assert.match(await textOf({ need: TASK, agent: "core.lectura" }, keyless), /falta la variable de entorno PODA_CORE_TEST_KEY/);
	assert.deepEqual([requests.length, keyless.cli.calls.filter((one) => one.method === "send").length], [3, 0], "nobody does it instead");
	process.env[KEY_ENV] = FAKE_KEY;

	config(false);
	const port = fakePort();
	assert.equal(podaCorePort(port), port);
	const off = options(port);
	assert.ok(!(await textOf({}, off)).includes("core.lectura"));
	assert.match(await textOf({ need: TASK, agent: "core.lectura" }, off), /No conozco a @core\.lectura/);
	assert.equal(requests.length, 3);
});

test("the engine says whether another run can go on from this one", async (t) => {
	const where = folder(t);
	const cut = new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account");
	const normal = await start(where, script(cut).provider).done;
	assert.equal(normal.canFollow, true);
	const noTurns = await start(where, script(cut).provider, { limits: { maxTurns: 1 } }).done;
	assert.equal(noTurns.canFollow, false, "no requests left");
	let n = 0;
	const busy = () => asks(call("read", { path: "src/saludo.ts", from: 1, to: (n++ % 4) + 1 }, `c${n}`));
	const model = script((request) => (request.tools.length > 0 ? { ...busy(), account: account(1_500, 100) } : says("Hasta aquí", { account: account(1_500, 100) })));
	const noTokens = await start(where, model.provider, { limits: { maxTokens: 10_000, maxAnswerTokens: 3_000 }, task: "palabra ".repeat(8_000) }).done;
	assert.deepEqual([noTokens.limit, noTokens.canFollow], ["tokens", false], "no tokens left even after compacting");
	const noIdentity = await start(where, script(asks(call("read", { path: "src/saludo.ts" })), cut).provider, { conversationId: "" }).done;
	assert.equal(noIdentity.canFollow, false, "without a reliable conversation it cannot be followed");
});
