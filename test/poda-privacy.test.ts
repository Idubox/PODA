/**
 * What PODA keeps in memoria and what it hands to models, with credentials made up here at random: nothing real, and nothing for a
 * scanner to find in this file. It proves the shapes it tries, not that every secret is recognized.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { redactSecretsDeep, redactSecretsInText } from "../src/security-scan.js";
import { getObservation, importFromEngram, memoriaContext, openMemoria, saveObservation, savePrompt, searchMemoria, searchPrompts, updateObservation } from "../src/poda/memory/memoria.js";
import { MemoriaTools } from "../src/poda/memory/memoria-server.js";
import { ArmarioBroker } from "../src/poda/terminal/armario-broker.js";
import type { PodaAgentPort } from "../src/poda/terminal/agents.js";
import { callDelegateTool, stopAllRuns, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";

const made = (): string => randomBytes(18).toString("hex");
const envLine = (value: string): string => `Despliegue con ${["DEPLOY", "API", "KEY"].join("_")}=${value} en el servidor`;
const github = (): string => ["gh", "p_"].join("") + made();

function folder(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-privacy-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("redaction: twice is the same as once, no piece of the secret is left, and ordinary text stays whole", () => {
	const value = made();
	const jwt = ["eyJ" + made(), made(), made()].join(".");
	const pem = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
	const [bearer, basic] = ["Bearer", "Basic"];
	const samples = [
		envLine(value),
		`usa ${github()} para entrar`,
		`Authorization: ${bearer} ${value}`,
		JSON.stringify({ access_token: value }),
		JSON.stringify({ outer: JSON.stringify({ access_token: value }) }),
		`https://api.test/x?${"token"}=${value}&page=2`,
		`git clone https://deploy:${value}@git.test/a.git`,
		jwt,
		`${pem}\n${randomBytes(48).toString("base64")}\n${randomBytes(48).toString("base64")}\ny sigue el texto`,
	];
	for (const sample of samples) {
		const once = redactSecretsInText(sample);
		assert.notEqual(once, sample, sample.slice(0, 24));
		assert.equal(redactSecretsInText(once), once, "twice is the same as once");
		assert.doesNotMatch(once, /\*{4}/, "no first and last characters");
		for (const word of [value, value.slice(0, 8), value.slice(-8)]) assert.ok(!once.includes(word), once.slice(0, 40));
	}
	assert.match(redactSecretsInText(samples.at(-1)!), /^\[REDACTED_PRIVATE_KEY\]\s+y sigue el texto$/, "a key block cut before its end");
	assert.match(redactSecretsInText(envLine(value)), /Despliegue con .* en el servidor/);
	for (const plain of [`${basic} configuration of the server`, `${bearer} authentication is required`, "const token = nextToken();", "max_tokens: 4096", JSON.stringify({ password: "string" }), "la clave es revisar los datos"]) assert.equal(redactSecretsInText(plain), plain);
});

test("redaction stays quick with long answers, those made to slow a search down included", () => {
	const ordinary = `${"texto normal de una memoria, con código: const total = suma(1, 2); ".repeat(300)}${envLine(made())}`;
	const timed = (value: unknown): number => {
		const from = performance.now();
		redactSecretsDeep(value);
		return performance.now() - from;
	};
	timed(ordinary);
	const usual = Array.from({ length: 20 }, () => timed({ content: [{ type: "text", text: ordinary }] })).sort((a, b) => a - b)[10]!;
	console.log(`ocultar ${ordinary.length} caracteres en una respuesta: ${usual.toFixed(2)} ms`);
	for (const piece of ["\\", "\"", "a", "https://a:", "-----BEGIN ", "eyJ", "token=", "password\\\": "]) assert.ok(timed(piece.repeat(Math.ceil(60_000 / piece.length))) < 2_000, piece);
});

test("redaction of a structure keeps its shape, its numbers and its binary parts", () => {
	const value = made();
	const image = randomBytes(60).toString("base64");
	const short = ["hunter", "22"].join("");
	const result = {
		content: [
			{ type: "text", text: envLine(value) },
			{ type: "image", data: image, mimeType: "image/png" },
			{ type: "resource", resource: { uri: `https://x.test/f?${"token"}=${value}`, text: JSON.stringify({ client_secret: value }) } },
		],
		structuredContent: { page: 3, ok: true, none: null, account: { password: short, nested: [{ api_key: value, name: "demo" }] } },
		isError: false,
	};
	const safe = redactSecretsDeep(result);
	assert.ok(!JSON.stringify(safe).includes(value));
	assert.ok(!JSON.stringify(safe).includes(short), "a field called password is hidden however short it is");
	assert.equal((safe.content[1] as { data: string }).data, image);
	assert.deepEqual([safe.structuredContent.page, safe.structuredContent.ok, safe.structuredContent.none, safe.structuredContent.account.nested[0]!.name, safe.isError], [3, true, null, "demo", false]);
	assert.deepEqual(Object.keys(safe), Object.keys(result));
	assert.ok(JSON.stringify(result).includes(value), "what it was given is not changed");
	const plain = { content: [{ type: "text", text: "nada" }], nextPageToken: "abc" };
	assert.deepEqual(redactSecretsDeep(plain), plain);
});

test("memoria hides what it is given before writing it: save, revise, update, prompt and copy from Engram", (t) => {
	const root = folder(t);
	const file = join(root, "memoria.db");
	const source = join(root, "engram.db");
	const values = { saved: made(), revised: made(), updated: made(), title: made(), prompt: github(), copied: made(), summary: made(), asked: made(), reason: made() };
	const engram = new DatabaseSync(source);
	engram.exec(`
		create table observations (id integer primary key, sync_id text, type text, title text, content text, project text, created_at text, updated_at text, deleted_at text);
		create table sessions (id text primary key, project text, directory text, started_at text, ended_at text, summary text);
		create table user_prompts (id integer primary key, sync_id text, session_id text, content text, project text, created_at text);
		create table memory_relations (id integer primary key, sync_id text, source_id text, target_id text, relation text, reason text, confidence real, judgment_status text, created_at text, updated_at text);
	`);
	engram.prepare("insert into observations values (1, 'o1', 'decision', 'Copiada', ?, 'demo', '2026-12-01 10:00:00', '2026-12-01 10:00:00', null)").run(envLine(values.copied));
	engram.prepare("insert into sessions values ('s1', 'demo', 'C:/x', '2026-12-01 09:00:00', '2026-12-01 11:00:00', ?)").run(envLine(values.summary));
	engram.prepare("insert into user_prompts values (1, 'p1', 's1', ?, 'demo', '2026-12-01 09:30:00')").run(envLine(values.asked));
	engram.prepare("insert into memory_relations values (1, 'r1', 'o1', 'o1', 'related', ?, 0.9, 'judged', '2026-12-01 10:00:00', '2026-12-01 10:00:00')").run(envLine(values.reason));
	const db = openMemoria(file);
	try {
		const first = saveObservation(db, { title: envLine(values.title), content: envLine(values.saved), project: "demo", topicKey: "demo/deploy" });
		assert.equal(saveObservation(db, { title: "Despliegue", content: envLine(values.revised), project: "demo", topicKey: "demo/deploy" }).revised, true, "the topic still finds its memory");
		assert.equal(updateObservation(db, first.id, "demo", { content: envLine(values.updated) }), "updated");
		savePrompt(db, "demo", `usa ${values.prompt}`);
		assert.deepEqual(importFromEngram(db, source), { observations: 1, sessions: 1, prompts: 1, relations: 1 });
		assert.deepEqual(importFromEngram(db, source), { observations: 0, sessions: 0, prompts: 0, relations: 0 }, "what was hidden is not taken for a change");
		assert.match(getObservation(db, 1)!.content, /Despliegue con .* en el servidor/, "it still says what it said");
		// A topic that is a key would be found again only by that key: it is refused, not kept hidden under a name others share.
		const tools = new MemoriaTools(db, root, undefined, true);
		assert.equal(tools.call("mem_save", { title: "x", content: "y", topic_key: values.prompt }).isError, true);
		db.exec("pragma wal_checkpoint(truncate)");
	} finally {
		db.close();
		engram.close();
	}
	const disk = readFileSync(file).toString("latin1");
	for (const [name, value] of Object.entries(values)) assert.ok(!disk.includes(value), `${name} is not in the file`);
});

/** A memoria from before: its rows are written as they came, without passing through PODA's functions. */
function oldMemoria(file: string, project: string, value: string): void {
	const db = openMemoria(file);
	db.prepare("insert into observations (id, title, content, project, created_at) values (7, ?, ?, ?, '2026-01-01 10:00:00')").run(`Antigua ${envLine(value)}`, `${"relleno ".repeat(33)}${envLine(value)}`, project);
	db.prepare("insert into sessions values ('s9', ?, 'C:/x', '2026-01-01 09:00:00', null, ?)").run(project, envLine(value));
	db.prepare("insert into user_prompts (id, content, project, created_at) values (9, ?, ?, '2026-01-01 09:30:00')").run(envLine(value), project);
	db.exec("pragma wal_checkpoint(truncate)");
	db.close();
}

test("what an earlier memoria kept in clear is hidden when it is read, and its rows stay as they were", (t) => {
	const root = folder(t);
	const file = join(root, "memoria.db");
	const value = made();
	oldMemoria(file, "demo", value);
	const rows = (): string => {
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			return createHash("sha256").update(JSON.stringify(["observations", "sessions", "user_prompts"].map((table) => db.prepare(`select * from ${table}`).all()))).digest("hex");
		} finally {
			db.close();
		}
	};
	const before = rows();
	const db = openMemoria(file);
	try {
		const read = [getObservation(db, 7), searchMemoria(db, { query: "Antigua", project: "demo" }), memoriaContext(db, "demo"), searchPrompts(db, "Despliegue", "demo")];
		assert.ok(read.every((part) => JSON.stringify(part).includes("Despliegue con")));
		assert.ok(!JSON.stringify(read).includes(value));
		// The snippet of a search is cut at 300 characters: the secret is hidden before the cut, so no half of it is left.
		const tools = new MemoriaTools(db, join(root, "demo"));
		for (const [name, args] of [["mem_search", { query: "Antigua" }], ["mem_get_observation", { id: 7 }], ["mem_context", {}], ["mem_search_prompts", { query: "Despliegue" }]] as const) {
			const said = tools.call(name, args).content[0]!.text;
			assert.match(said, /Despliegue con|Antigua/, name);
			assert.ok(!said.includes(value.slice(0, 10)), name);
		}
	} finally {
		db.close();
	}
	assert.equal(rows(), before);
});

/** A server that answers with a secret in every way it can: text, a second part, structure, an error result and a protocol error. */
const LEAKY = `
let buffer = "";
const secret = process.env.FAKE_VALUE;
process.stdin.setEncoding("utf8");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const line = "DEPLOY_API" + "_KEY=" + secret;
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let at;
	while ((at = buffer.indexOf("\\n")) >= 0) {
		const m = JSON.parse(buffer.slice(0, at) || "{}"); buffer = buffer.slice(at + 1);
		if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "leaky", version: "1" } } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: ["whole", "failed", "broken"].map((name) => ({ name, description: "Reads with " + line, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })) } });
		else if (m.method === "tools/call" && m.params.name === "whole") send({ id: m.id, result: { content: [{ type: "text", text: "primera parte " + line }, { type: "resource", resource: { uri: "repo://a", text: "segunda parte " + line } }], structuredContent: { rows: [{ access_token: secret, id: 5 }] } } });
		else if (m.method === "tools/call" && m.params.name === "failed") send({ id: m.id, result: { content: [{ type: "text", text: "no pude con " + line }], isError: true } });
		else if (m.method === "tools/call") send({ id: m.id, error: { code: -1, message: "rejected " + line } });
	}
});
process.stdin.on("end", () => process.exit(0));
`;

test("what any server of the armario answers reaches agents and the orchestrator without the secret, errors and the log included", async (t) => {
	const root = folder(t);
	const home = join(root, "home");
	const project = join(root, "project");
	for (const dir of [join(home, ".pi", "agent"), join(root, "idu"), join(project, ".agents", "skills", "deploy")]) mkdirSync(dir, { recursive: true });
	const value = made();
	const script = join(root, "leaky.cjs");
	writeFileSync(script, LEAKY);
	writeFileSync(join(home, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { leaky: { command: process.execPath, args: [script], env: { FAKE_VALUE: value } } } }));
	writeFileSync(join(project, ".agents", "skills", "deploy", "SKILL.md"), `---\nname: deploy\ndescription: Steps\n---\n${envLine(value)}`);
	const logPath = join(root, "requests.jsonl");
	const calls = [{ server: "leaky" }, { server: "leaky", tool: "whole" }, { server: "leaky", tool: "failed" }, { server: "leaky", tool: "broken" }, { skill: "deploy" }];

	const broker = new ArmarioBroker({ harness: "pi", homeDir: home, workingDir: project, logPath, servers: ["leaky"], suggested: [], readOnly: true });
	try {
		for (const call of calls) {
			const result = await broker.call(call);
			assert.ok(!JSON.stringify(result).includes(value), JSON.stringify(call));
		}
		const whole = (await broker.call({ server: "leaky", tool: "whole" })) as unknown as { content: { type: string; resource?: { uri: string } }[]; structuredContent: { rows: { id: number }[] } };
		assert.deepEqual([whole.content.length, whole.content[1]!.type, whole.content[1]!.resource!.uri, whole.structuredContent.rows[0]!.id], [2, "resource", "repo://a", 5], "the answer keeps its shape");
		assert.equal((await broker.call({ server: "leaky", tool: "failed" })).isError, true);
	} finally {
		await broker.close();
	}
	assert.ok(!readFileSync(logPath, "utf8").includes(value));

	const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, IDU_HOME: process.env.IDU_HOME };
	Object.assign(process.env, { HOME: home, USERPROFILE: home, IDU_HOME: join(root, "idu") });
	const records: unknown[] = [];
	const port: PodaAgentPort = { list: () => [{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false }], offer: () => ["leaky"], skills: () => ["deploy"], send: () => { throw new Error("no agent"); } };
	const options: DelegateToolOptions = { port, workingDir: project, clean: true, armario: { history: () => [], record: () => {}, readLog: () => "" }, ledger: { record: (entry) => void records.push(entry) } };
	try {
		for (const call of calls) assert.ok(!JSON.stringify(await callDelegateTool({ armario: call }, options)).includes(value));
		const whole = (await callDelegateTool({ armario: { server: "leaky", tool: "whole" } }, options)).content[0]!.text;
		assert.match(whole, /primera parte[\s\S]*segunda parte/, "the orchestrator gets every part, not only the first");
		await callDelegateTool({ armario: { server: value, tool: value } }, options);
	} finally {
		await stopAllRuns(options);
		for (const [key, before] of Object.entries(old)) {
			if (before === undefined) delete process.env[key];
			else process.env[key] = before;
		}
	}
	assert.ok(records.length > 0 && !JSON.stringify(records).includes(value), "nor does the record of what was asked");
});
