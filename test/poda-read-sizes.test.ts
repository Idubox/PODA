/**
 * What the orchestrator reads through PODA: an answer that was cut says so, `projectPath` opens no other project, and the size of each
 * reading is kept with nothing of what was read. No agent or provider runs and nothing is fetched. docs/poda/code-exploration.md.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { filePodaReadSizes, type PodaReadSize } from "../src/poda/terminal/read-sizes.js";
import { CODEGRAPH, ENGRAM_WEB, GITHUB, scene, USUAL, type Scene } from "./capability-lab.js";

const ENGRAM = "https://github.com/gentle/engram";
const explore = (given: Readonly<Record<string, unknown>>) => ({ armario: { server: "codegraph", tool: "codegraph_explore", arguments: { query: "app", ...given } } });
const answering = (otherwise: string) => ({ ...USUAL, codegraph: [{ ...CODEGRAPH[0]!, otherwise }] });

// ------------------------------------------------------------ an answer that does not fit

test("an answer of the armario that does not fit ends with a whole line and says how much is missing", async (t) => {
	const long = Array.from({ length: 900 }, (_, at) => `${at + 1}\tconst linea${at + 1} = "${"x".repeat(20)}";`).join("\n");
	const said = await scene(t, answering(long)).say(explore({}));
	const [shown = "", notice = ""] = said.text.split("\n\n[cut: ");
	assert.ok(long.startsWith(shown) && long[shown.length] === "\n", "no line is left by half");
	assert.equal(Number(/^(\d+) characters more/.exec(notice)?.[1]), long.length - shown.length);
	assert.ok(said.text.length <= 20_400);
});

test("an answer that fits is given as it is, and one of a single line is cut all the same", async (t) => {
	for (const whole of ["symbol app", "y".repeat(20_000)]) assert.equal((await scene(t, answering(whole)).say(explore({}))).text, whole);
	const said = (await scene(t, answering("y".repeat(20_001))).say(explore({}))).text;
	assert.match(said, /^y{20000}\n\n\[cut: 1 characters more/);
});

test("what the armario itself had already cut is not told as if that were all", async (t) => {
	const box = scene(t, USUAL);
	writeFileSync(join(box.project, "AGENTS.md"), "una regla del proyecto\n".repeat(4_000));
	assert.match((await box.say({ armario: { instructions: true } })).text, /\[cut: at least \d+ characters more/);
});

// ------------------------------------------------------------ projectPath

test("projectPath: another project is not opened by any way of writing it, and nothing is asked of the server", async (t) => {
	const box = scene(t, USUAL);
	const other = join(box.root, "otro-proyecto");
	mkdirSync(join(other, ".codegraph"), { recursive: true });
	symlinkSync(other, join(box.project, "enlace"), "junction");
	const ways: readonly Readonly<Record<string, unknown>>[] = [
		{ projectPath: other }, { projectPath: ` ${other} ` }, { projectPath: ".." }, { projectPath: "../otro-proyecto" }, { projectPath: join(box.project, "..", "otro-proyecto") },
		{ projectPath: "enlace" }, { projectPath: join(box.root, "no-existe") }, { projectPath: [other] }, { projectPath: { path: other } }, { project_path: other }, { ProjectPath: other },
	];
	for (const way of ways) {
		const said = await box.say(explore(way));
		assert.equal(said.error, true, JSON.stringify(way));
		assert.match(said.text, /projectPath/, JSON.stringify(way));
	}
	assert.deepEqual(box.sent(), []);
	assert.deepEqual([...new Set(box.uses().map((use) => [use.unmet, use.reason].join()))], ["true,outside_default_limit"]);
	assert.ok(!/otro-proyecto|no-existe|enlace/.test(JSON.stringify(box.records)), "the path is not kept");
});

test("projectPath: a file that the user let the task read does not open its folder", async (t) => {
	const first = scene(t, USUAL);
	const other = join(first.root, "otro");
	mkdirSync(other);
	const file = join(other, "nota.md");
	writeFileSync(file, "nota\n");
	first.user(`Lee ${file}`);
	const kept = measured(first);
	const answer = await first.say({ look: file });
	assert.match(answer.text, /nota/, "the file itself is allowed");
	assert.deepEqual(short(kept[0]), ["look", "external_file", "whole", 5, answer.text.length]);
	assert.ok(!JSON.stringify(kept).includes("nota"));
	await first.say({ look: join(other, "denied.md") });
	assert.equal(kept.length, 1, "a refused sibling is not a reading");
	assert.equal((await first.say(explore({ projectPath: other }))).error, true);
	assert.deepEqual(first.sent(), []);
});

test("projectPath: this project and what is in it go on working, written in full; without it nothing changes", async (t) => {
	const box = scene(t, USUAL);
	for (const projectPath of [box.project, ".", "src", join(box.project, "src"), undefined, ""]) assert.equal((await box.say(explore(projectPath === undefined ? {} : { projectPath }))).text, "symbol app");
	assert.deepEqual(box.sent().map((call) => call.arguments.projectPath), [box.project, box.project, join(box.project, "src"), join(box.project, "src"), undefined, undefined]);
});

// ------------------------------------------------------------ sizes

type Kept = Readonly<Record<string, unknown>>;
function measured(box: Scene): Kept[] {
	const kept: Kept[] = [];
	Object.assign(box.options, { reads: (one: Kept) => void kept.push(one) });
	return kept;
}
const short = (one: Kept | undefined) => [one?.by, one?.way, one?.shape, one?.bytes, one?.chars];

test("sizes: every way of looking at the project leaves what was read and what was given", async (t) => {
	const box = scene(t, USUAL);
	const kept = measured(box);
	const big = Array.from({ length: 1_200 }, (_, at) => `export const valor${at} = ${at}; // ñ`).join("\n");
	writeFileSync(join(box.project, "src", "grande.ts"), big);
	writeFileSync(join(box.project, "notas.md"), "# Notas\n");
	const [app, bytes] = ["export function app() {}\n".length, Buffer.byteLength(big)];
	const looks: readonly (readonly [string, string, number, true | undefined])[] = [
		["src/app.ts", "whole", app, true], ["src/grande.ts", "summary", bytes, true], ["src/grande.ts:10-20", "range", bytes, true], ["src/grande.ts:300", "around", bytes, true],
		["src/grande.ts?valor7", "search", bytes, true], ["notas.md", "whole", 8, undefined], ["src", "folder", 0, undefined],
	];
	for (const [look, shape, size, code] of looks) {
		const said = await box.say({ look });
		assert.deepEqual([...short(kept.at(-1)), kept.at(-1)?.code], ["look", "project", shape, size, said.text.length, code], look);
	}
	await box.say({ look: "src/no-existe.ts" });
	assert.equal(kept.length, looks.length, "what is not there was not read");
	const need = await box.say({ need: "lee src/app.ts" });
	assert.deepEqual(short(kept.at(-1)), ["need", "project", "whole", app, need.text.length]);
});

test("sizes: GitHub tells what was asked of the network from what was already here", async (t) => {
	const box = scene(t, USUAL, { web: ENGRAM_WEB, user: `Investiga ${ENGRAM}` });
	const kept = measured(box);
	const file = `${ENGRAM}/blob/v3.9.0/plugin/pi/index.ts`;
	const bytes = Buffer.byteLength(ENGRAM_WEB["https://raw.githubusercontent.com/gentle/engram/v3.9.0/plugin/pi/index.ts"] as string);
	for (const [look, requests, received] of [[`${file}:1-5`, 1, bytes], [`${file}?register`, 0, 0]] as const) {
		const said = await box.say({ look });
		const one = kept.at(-1);
		assert.deepEqual([one?.way, one?.requests, one?.received, one?.bytes, one?.chars, one?.code], ["github", requests, received, bytes, said.text.length, true]);
	}
	const issue = await box.say({ look: `${ENGRAM}/issues/7` });
	assert.deepEqual([kept.at(-1)?.requests, kept.at(-1)?.chars, kept.at(-1)?.code], [2, issue.text.length, undefined]);
	await box.say({ look: `${ENGRAM}/blob/HEAD/no-existe.ts` });
	assert.deepEqual([kept.at(-1)?.requests, kept.at(-1)?.failed], [1, true]);
	const before = kept.length;
	await box.say({ look: "https://github.com/dracula/dracula-theme" });
	assert.equal(kept.length, before, "without permission there was no reading");
	const both = await box.say({ need: `Consulta ${ENGRAM}/pull/2628 y ${ENGRAM}/pull/2629` });
	assert.deepEqual([kept.length, kept.at(-1)?.by, kept.at(-1)?.readings, kept.at(-1)?.requests, kept.at(-1)?.chars], [before + 1, "need", 2, 2, both.text.length]);
});

test("sizes: a reading that ends without permission still says what was downloaded, and that nothing of it was given", async (t) => {
	let box!: Scene;
	box = scene(t, USUAL, { user: `Investiga ${ENGRAM}`, fetcher: async () => {
		box.user("Ya no uses Engram");
		return new Response(JSON.stringify({ number: 2628, title: "Memoria", state: "open" }));
	} });
	const kept = measured(box);
	assert.equal((await box.say({ look: `${ENGRAM}/pull/2628` })).error, true);
	assert.deepEqual([kept.length, kept[0]?.requests, kept[0]?.failed, Number(kept[0]?.received) > 0], [1, 1, true, true]);
});

test("sizes: a failed fallback through need counts the server response without keeping the error", async (t) => {
	const need = "Lee https://github.com/a/b/blob/main/x.ts";
	const box = scene(t, { github: GITHUB.map((tool) => ({ ...tool, fails: "error" as const })) }, { user: need });
	const kept = measured(box);
	const said = await box.say({ need });
	assert.match(said.text, /Not Found/);
	const failed = kept.find((one) => one.way === "armario");
	assert.deepEqual([failed?.by, failed?.bytes, failed?.failed], ["need", 9, true]);
	assert.ok(!JSON.stringify(kept).includes("Not Found"));
});

test("sizes: the armario says which server answered, how much, and what was left out", async (t) => {
	const long = "línea de código\n".repeat(3_000);
	const box = scene(t, answering(long));
	const kept = measured(box);
	const said = await box.say(explore({}));
	const one = kept.at(-1);
	assert.deepEqual([one?.by, one?.way, one?.shape, one?.from, one?.bytes, one?.chars], ["armario", "armario", "answer", "codegraph:codegraph_explore", Buffer.byteLength(long), said.text.length]);
	assert.equal(one?.cut, long.length - said.text.indexOf("\n\n[cut: "));
});

test("sizes: nothing of what was asked or read is kept, nothing goes to what learning reads, and a record that fails loses no answer", async (t) => {
	const secret = randomBytes(18).toString("hex");
	const box = scene(t, answering(`resultado-leido ${["API", "KEY"].join("_")}=${secret}`), { web: ENGRAM_WEB, user: `Investiga ${ENGRAM}` });
	const kept = measured(box);
	mkdirSync(join(box.project, "cliente-x"));
	writeFileSync(join(box.project, "cliente-x", "plan-privado.ts"), `const token = "${secret}";\n`);
	for (const look of ["cliente-x/plan-privado.ts", "cliente-x/plan-privado.ts?palabra-buscada", "cliente-x", `${ENGRAM}/blob/v3.9.0/plugin/pi/index.ts`]) await box.say({ look });
	assert.equal(box.records.filter((entry) => !entry.capability).length, 0, "a look at the project is not one more record to learn from");
	await box.say(explore({ query: "palabra-buscada" }));
	await box.say({ armario: { server: "codegraph", tool: `cliente-x-${secret}` } });
	await box.say({ armario: { skill: `cliente-x-${secret}` } });
	assert.ok(kept.length >= 6);
	const text = JSON.stringify(kept);
	for (const word of [secret, "cliente-x", "plan-privado", "palabra-buscada", "resultado-leido", "engram", "index.ts", "github.com", box.root.split(/[\\/]/).at(-1)!]) assert.ok(!text.includes(word), word);
	Object.assign(box.options, { reads: () => { throw new Error("disk full"); } });
	assert.match((await box.say({ look: "src/app.ts" })).text, /export function app/);
});

test("sizes: the file is one line for each, is set aside when it grows, and one that cannot be written is only lost", (t) => {
	const path = join(scene(t, {}).root, "nuevo", "reads.jsonl");
	const one: PodaReadSize = { v: 1, at: "2026-12-28T00:00:00.000Z", turn: "poda-terminal:a:1", by: "look", way: "project", shape: "whole", bytes: 10, chars: 30, ms: 1 };
	const write = filePodaReadSizes(path, 200);
	for (let bytes = 1; bytes <= 3; bytes++) write({ ...one, bytes });
	const kept = (file: string): number[] => readFileSync(file, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as PodaReadSize).bytes);
	assert.deepEqual([kept(`${path}.1`), kept(path)], [[1, 2], [3]]);
	assert.doesNotThrow(() => filePodaReadSizes(join(path, "no-es-carpeta", "x.jsonl"))(one));
});
