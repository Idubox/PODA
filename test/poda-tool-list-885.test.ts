/** #885: the tools of a big server are listed in short, and the definition of one comes when it is asked for. The server is invented. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArmarioBroker, readArmarioRequests } from "../src/poda/terminal/armario-broker.js";
import { listTools, signatureOf, WHOLE_LIST_CHARS } from "../src/poda/terminal/tool-list.js";

const schema = (index: number) => ({
	type: "object",
	properties: {
		page: { type: "number", description: "Page number, starting at one. ".repeat(6) },
		state: { enum: ["open", "closed"], description: "Which ones to give. ".repeat(6) },
		labels: { type: "array", items: { type: "string" }, description: "Only the ones that have all of them. ".repeat(6) },
		owner: { type: "string", description: "Who owns it. ".repeat(6) },
		repo: { type: "string", description: `Its name, of the kind ${index}. `.repeat(6) },
	},
	required: ["owner", "repo"],
});
const BIG = Array.from({ length: 40 }, (_, index) => ({ name: `thing_${index}`, description: `Reads the things of kind ${index}. ${"More about them. ".repeat(12)}`, inputSchema: schema(index), annotations: index % 4 === 3 ? { destructiveHint: true } : { readOnlyHint: true } }));

const SERVER = `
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
		if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "big", version: "1" } } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: ${JSON.stringify([...BIG, { name: "all", description: "Needs nothing", inputSchema: { type: "object", properties: { page: { type: "number" } } }, annotations: { readOnlyHint: true } }])} } });
		else if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: "called " + m.params.name + " " + JSON.stringify(m.params.arguments) }] } });
	}
});
process.stdin.on("end", () => process.exit(0));
`;

test("885 tools: the arguments of a tool fit in one line, what it needs first and always", () => {
	assert.equal(signatureOf(schema(1)), '(owner: string, repo: string, page?: number, state?: "open"|"closed", labels?: string[])');
	assert.equal(signatureOf(undefined), "()");
	assert.equal(signatureOf({ type: "object", required: ["a"], properties: { a: { anyOf: [{ type: "string" }] } } }), "(a: any)");
	assert.equal(signatureOf({ properties: { a: { enum: Array.from({ length: 30 }, (_, i) => `valor-${i}`) } } }), "(a?: string, one of 30)");
	const many = signatureOf({ required: ["necesario"], properties: { ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`opcional_${i}`, { type: "string" }])), necesario: { type: "string" } } });
	assert.match(many, /^\(necesario: string, opcional_0\?: string, .*… \d+ more\)$/);
	assert.ok(many.length < 330);
});

test("885 tools: a short list goes whole as before, and a long one names every tool in a small part of its size", () => {
	const few = listTools("uno", BIG.slice(0, 2), () => false);
	assert.match(few, /- thing_1: .*\n {2}arguments: \{"type":"object"/);
	const long = listTools("uno", BIG, () => false);
	const before = BIG.reduce((sum, tool) => sum + JSON.stringify(tool.inputSchema).length + 400, 0);
	assert.ok(before > WHOLE_LIST_CHARS * 4 && long.length < before / 4, `${before} → ${long.length}`);
	for (const tool of BIG) assert.ok(long.includes(`- ${tool.name}(owner: string, repo: string`), tool.name);
	assert.doesNotMatch(long, /"type":"object"/);
});

test("885 tools: an agent that only reads is told which are not for it, and gets the definition of one when it asks", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "poda-tool-list-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const script = join(root, "big.cjs");
	writeFileSync(script, SERVER);
	const logPath = join(root, "requests.jsonl");
	const broker = new ArmarioBroker({ harness: "pi", homeDir: root, workingDir: root, logPath, servers: ["big"], suggested: [], readOnly: true }, () => ({ command: process.execPath, args: [script] }));
	try {
		const listed = (await broker.call({ server: "big" })).content[0]!.text;
		assert.match(listed, /^The 41 tools of big, in short/);
		assert.match(listed, /Not for this agent[^\n]*thing_3, thing_7/);
		assert.doesNotMatch(listed, /- thing_3\(/);
		const asked = await broker.call({ server: "big", tool: "thing_0" });
		assert.equal(asked.isError, true);
		assert.match(asked.content[0]!.text, /was not called: it needs owner, repo\. Its definition:\nthing_0: Reads the things of kind 0[^]*"required":\["owner","repo"\]/);
		assert.equal((await broker.call({ server: "big", tool: "thing_0", arguments: { owner: "a", repo: "b" } })).content[0]!.text, 'called thing_0 {"owner":"a","repo":"b"}');
		assert.equal((await broker.call({ server: "big", tool: "all" })).content[0]!.text, "called all {}", "one that needs nothing is called");
		assert.deepEqual(readArmarioRequests(logPath).map((one) => one.tool ?? ""), ["", "thing_0", "all"], "what was not called teaches nothing");
	} finally {
		await broker.close();
	}
});
