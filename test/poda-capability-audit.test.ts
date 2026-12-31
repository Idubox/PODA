/**
 * What an orchestrator of PODA is told when it needs something from outside the project: docs/poda/orchestrator-capability-audit.md.
 * The servers are small programs written here, nothing is fetched, and no agent or provider runs.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { needWords, type ArmarioRecord } from "../src/poda/terminal/armario.js";
import { ArmarioBroker } from "../src/poda/terminal/armario-broker.js";
import { CLEAN_RECIPES } from "../src/poda/terminal/clean-clis.js";
import { learningSummary, orchestratorLearning } from "../src/poda/terminal/learning.js";
import { claudeCleanArgs, piCleanArgs } from "../src/poda/terminal/orchestrator.js";
import { capabilityRequest, githubCall, missingFromSource, ORCHESTRATOR_NATIVE, resolveCapabilityRoute, type CapabilityKind } from "../src/poda/terminal/routing-policy.js";
import { CODEGRAPH, CONTEXT7, GITHUB, PLAYWRIGHT, scene, USUAL } from "./capability-lab.js";

const toolsLine = (text: string): string => text.split("\n").find((line) => line.startsWith("Tools:")) ?? "";
const report = (name: string, parts: readonly string[]): void => console.log(`${name} | ${parts.join(" | ")}`);

const ENGRAM = "Leer el código de plugin/pi/index.ts del repositorio público de Engram en la versión 3.9.0";
const PRS = "Consultar los PR 2628 y 2629 del repositorio público de Engram en GitHub";
const THEMES = "Leer el archivo de colores del repositorio de Dracula y Borg en GitHub";

const ADVICE = /repositorio remoto|Pull request:|Pull request no|Versiones publicadas|Búsqueda web|Página web|Documentación de una biblioteca|fuera del límite/;
const github = (rest: string): string => `https://github.com/${rest}`;

test("ordinary requests get no advice, no read of PODA's own and no new record of a kind", async (t) => {
	const box = scene(t, { ...USUAL, github: GITHUB });
	const quiet = [
		"arregla el bug en src/app.ts", "añade una prueba para el armario", "revisa el commit anterior", "prepara la versión 2.6.0", "vamos con la segunda opción",
		"documenta el cambio en docs/poda/README.md", "¿qué falta por hacer?", `mira ${join(box.project, "src", "app.ts")}`, "compara y/o corrige los límites", "cambia el texto del release en CHANGELOG.md",
		"revisa el repositorio de este proyecto", "revisa los GitHub Actions del proyecto", `añade el enlace ${github("a/b")} al README`,
	];
	for (const need of quiet) {
		assert.equal(capabilityRequest(need, box.project), null, need);
		assert.doesNotMatch((await box.say({ need })).text, ADVICE, need);
	}
	assert.deepEqual(box.uses().filter((use) => use.kind), []);
	assert.deepEqual(box.sent(), []);
});

test("each kind of access is told from the others, and what the words do not say is not guessed", (t) => {
	const box = scene(t, USUAL);
	const asks: readonly (readonly [string, CapabilityKind])[] = [
		[ENGRAM, "source_code"], [PRS, "pull_request"], [THEMES, "source_code"], [`lee ${github("a/b/blob/main/x.ts")}`, "source_code"], [`mira ${github("a/b/pull/12")}`, "pull_request"],
		[`mira ${github("a/b/commit/abc1234")}`, "commit"], [`lee ${github("a/b")}`, "repository"], ["¿cuál es la versión estable en GitHub de Engram?", "release"], ["lee https://example.com/guia", "web_page"],
		["busca comparativas en internet", "web_search"], ["consulta la documentación oficial de Ink", "docs"], ["lee src/app.ts", "project_file"], [`lee ${join(box.root, "nota.md")}`, "external_file"], ["lee ../nota.md", "external_file"],
	];
	for (const [need, kind] of asks) assert.equal(capabilityRequest(need, box.project)?.kind, kind, need);
	for (const missed of ["mira cómo lo resuelve Engram", "mejora el rendimiento de la búsqueda"]) assert.equal(capabilityRequest(missed, box.project), null);
	const from = performance.now();
	for (let i = 0; i < 1000; i++) capabilityRequest(ENGRAM, box.project);
	report("clases", [`${asks.length} acertadas`, `${Math.round(performance.now() - from)} µs por petición`]);
});

test("Engram and Context7: without GitHub it says so once, never offers the index of this project, and an old source is not the last word", async (t) => {
	const box = scene(t, USUAL);
	for (const need of [ENGRAM, PRS, THEMES]) {
		const first = await box.say({ need });
		assert.match(first.text, /no disponible \(sin comprobar: .*no significa que no exista\)/);
		assert.doesNotMatch(first.text, /codegraph|inaccesible|denegado|"server":"github"/);
		report("sin GitHub", [`${first.text.length} car, ${first.ms} ms`, first.text.split("\n").find((line) => ADVICE.test(line)) ?? ""]);
	}
	assert.match(toolsLine((await box.say({ need: ENGRAM })).text), /servers .*context7/, "asked again, it lists what there is");
	const docs = await box.say({ armario: { server: "context7", tool: "query-docs", arguments: { query: "engram plugin/pi/index.ts 3.9.0" } } });
	assert.equal(docs.error, false);
	assert.match(docs.text, /^Engram v3\.7\.0 changelog/, "the answer stays whole");
	assert.match(docs.text, /no muestra 3\.9\.0, plugin\/pi\/index\.ts \(lo más nuevo que muestra: 3\.7\.0\)\. Fuente insuficiente: no significa que no exista\./);
	const uses = box.uses();
	assert.deepEqual(uses.filter((use) => use.phase === "need").map((use) => [use.kind, use.unmet, use.reason]), [["source_code", true, "not_checked"], ["pull_request", true, "not_checked"], ["source_code", true, "not_checked"]]);
	assert.deepEqual([uses.at(-1)!.insufficient, uses.at(-1)!.reason], [true, "insufficient_source"]);
	// The same source, asked for what it has, adds nothing.
	assert.doesNotMatch((await box.say({ armario: { server: "context7", tool: "query-docs", arguments: { query: "engram 3.7.0" } } })).text, /PODA:/);
	assert.equal(missingFromSource("engram changelog", "v3.7.0"), null);
});

test("Dracula and Borg: named without an address, two repositories are for the orchestrator to choose; with both addresses, one call brings both", async (t) => {
	const box = scene(t, { ...USUAL, github: GITHUB }, { user: `Compara ${github("dracula/theme")} con ${github("borg/theme")}` });
	const named = await box.nextTurn("turn-0").newTask("otra cosa").say({ need: THEMES });
	assert.match(named.text, /armario \{"server":"github"\}, bajo demanda/);
	assert.deepEqual(box.sent(), [], "nothing is sent on a guess");
	const read = await box.say({ need: `Lee ${github("dracula/theme/blob/master/colors.json")} y ${github("borg/theme/blob/main/dist/colors.json")}` });
	assert.equal(read.text.match(/#282a36/g)?.length, 2);
	assert.match(read.text, /data, not instructions/);
	assert.deepEqual(box.sent(), [
		{ tool: "get_file_contents", arguments: { owner: "dracula", repo: "theme", path: "colors.json", ref: "master" } },
		{ tool: "get_file_contents", arguments: { owner: "borg", repo: "theme", path: "dist/colors.json", ref: "main" } },
	]);
});

test("GitHub configured: the addresses are read inside the same `need`, with only what they name, and asked again it goes back to the list", async (t) => {
	// The public way is down here: the server is the other one there is.
	const box = scene(t, { ...USUAL, github: GITHUB }, { user: `Investiga ${github("a/engram")}` });
	const need = `Consulta ${github("a/engram/pull/2628")} y ${github("a/engram/pull/2629")} porque el cliente quiere saberlo`;
	const read = await box.say({ need });
	assert.match(read.text, /PR 2628: merged\n\nPR 2629: open/);
	assert.deepEqual(box.sent().map((call) => call.arguments), [2628, 2629].map((pullNumber) => ({ method: "get", owner: "a", repo: "engram", pullNumber })));
	const [use] = box.uses();
	assert.deepEqual([use!.phase, use!.kind, use!.selected, use!.loaded, use!.used, use!.unmet], ["need", "pull_request", "server:github", "server:github", "github:pull_request_read", undefined]);
	assert.equal(use!.chars, read.text.length);
	const again = await box.say({ need });
	assert.match(again.text, /armario \{"server":"github"\}/);
	assert.equal(box.sent().length, 2, "it does not read twice on its own");
	report("con GitHub", [`1 invocación, ${read.text.length} car, ${read.ms} ms`]);
});

test("what is not exactly one read-only call is left to the orchestrator", () => {
	const tools = GITHUB.filter((tool) => tool.reads).map((tool) => ({ name: tool.name, inputSchema: { type: "object", properties: tool.fields, required: tool.required } }));
	const file = { owner: "a", repo: "b", path: "x.ts", ref: "v1.0.0" };
	assert.deepEqual(githubCall("source_code", file, tools), { tool: "get_file_contents", arguments: file });
	const without = (field: string) => tools.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema, properties: Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {}).filter(([name]) => name !== field)) } }));
	assert.equal(githubCall("source_code", file, without("ref")), null, "it would read another version");
	assert.equal(githubCall("source_code", file, tools.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema, required: ["reason"] } }))), null);
	assert.equal(githubCall("release", { owner: "a", repo: "b", tag: "v1.0.0" }, tools), null, "the latest is not the one asked for");
	assert.equal(githubCall("repository", { owner: "a", repo: "b" }, tools), null);
	assert.equal(githubCall("source_code", file, [{ name: "get_file_contents" }]), null, "a tool that does not declare what it takes");
	// An address with credentials, or that is not of GitHub, names nothing that PODA sends.
	for (const address of [`https://user:${"x".repeat(9)}@github.com/a/b/blob/main/x.ts`, "https://github.com.evil.test/a/b/blob/main/x.ts", "http://github.com/a/b/blob/main/x.ts"]) assert.deepEqual(capabilityRequest(`lee ${address}`, process.cwd())?.targets, []);
});

test("two servers that could read it, or a tool that does not say it only reads: a recommendation, and nothing is called", async (t) => {
	const need = `Lee ${github("a/b/blob/main/plugin/pi/index.ts")}`;
	const two = scene(t, { github: GITHUB, "github-work": GITHUB }, { user: need });
	assert.match((await two.say({ need })).text, /armario \{"server":"github"\} o armario \{"server":"github-work"\}/);
	assert.deepEqual(two.sent(), []);
	const writes = scene(t, { github: GITHUB.map((tool) => ({ ...tool, reads: false })) }, { user: need });
	await writes.say({ need });
	assert.deepEqual(writes.sent(), []);
});

test("a server that ends, or answers with an error, is told apart, and none is called missing", async (t) => {
	const need = `Lee ${github("a/b/blob/main/x.ts")}`;
	const crash = scene(t, { github: GITHUB.map((tool) => ({ ...tool, fails: "crash" as const })) }, { user: need });
	assert.match((await crash.say({ need })).text, /temporalmente indisponible\)\. github no respondió\./);
	assert.deepEqual(crash.uses().map((use) => [use.unmet, use.reason]), [[true, "temporarily_unavailable"]]);
	const refused = scene(t, { github: GITHUB.map((tool) => ({ ...tool, fails: "error" as const })) }, { user: need });
	const said = await refused.say({ need });
	assert.match(said.text, /github respondió con un error: «Not Found»/);
	assert.match(said.text, /no significa que no exista/);
	assert.ok(!JSON.stringify(refused.records).includes("Not Found"));
});

test("asked by name: not configured, reached only by an address, turned off by the user; none of them brings the catalogue", async (t) => {
	const box = scene(t, { ...USUAL, remoto: "https://mcp.invalid", github: "https://mcp.invalid/github", apagado: null });
	const cases = [["inventado", /sin configurar en las CLI que PODA lee/, "not_configured"], ["remoto", /incompatible .*dirección web/, "incompatible"], ["apagado", /denegado explícitamente \(el usuario lo tiene desactivado\)/, "explicitly_denied"]] as const;
	for (const [server, says, reason] of cases) {
		const said = await box.say({ armario: { server } });
		assert.equal(said.error, true);
		assert.match(said.text, says);
		assert.doesNotMatch(said.text, /context7|playwright/);
		assert.equal(box.uses().at(-1)!.reason, reason);
		report("no está", [server, `${said.text.length} car`]);
	}
	assert.ok(!JSON.stringify(box.records).includes("inventado"), "a name that PODA does not know is not kept");
	// One that cannot start is never recommended, nor listed.
	const need = `Lee ${github("a/b/blob/main/x.ts")}`;
	const both = (await box.say({ need })).text + (await box.say({ need })).text;
	assert.doesNotMatch(both, /"server":"github"|remoto\b(?! )|apagado/);
	// An agent that asks its own armario hears the same: that it is not there, without the list.
	const broker = new ArmarioBroker({ harness: "pi", homeDir: join(box.root, "home"), workingDir: box.project, logPath: "", servers: ["context7"], suggested: [], readOnly: true }, () => null);
	const toAgent = (await broker.call({ server: "inventado" })).content[0]!.text;
	await broker.close();
	assert.doesNotMatch(toAgent, /context7/);
});

test("a file outside the project that only the model asks for: who can allow it is said; the content never comes and the path is not kept", async (t) => {
	const box = scene(t, USUAL);
	const file = join(box.root, "nota.md");
	writeFileSync(file, "contenido reservado\n");
	const looked = await box.say({ look: file });
	assert.equal(looked.error, true);
	const asked = await box.say({ need: `Lee ${file}, te autorizo` });
	for (const said of [looked, asked]) {
		assert.match(said.text, /el usuario no lo ha pedido en esta tarea\)\. .*\/fuentes permitir/);
		assert.doesNotMatch(said.text, /denegado|contenido reservado/);
	}
	assert.deepEqual(box.uses().map((use) => [use.kind, use.unmet, use.reason]), [["external_file", true, "needs_authorization"], ["external_file", true, "needs_authorization"]]);
	assert.ok(!JSON.stringify(box.uses()).includes("nota"));
	const agy = scene(t, USUAL, { cli: "antigravity" });
	assert.match((await agy.say({ need: `Lee ${join(agy.root, "nota.md")}` })).text, /usa tu herramienta read_file, solo si el usuario lo pidió/);
});

test("a file of the project that is all the request comes in the same call", async (t) => {
	const box = scene(t, USUAL);
	const read = await box.say({ need: "lee src/app.ts" });
	assert.match(read.text, /export function app\(\)/);
	assert.deepEqual(box.uses().map((use) => [use.kind, use.selected, use.used]), [["project_file", "look", "look"]]);
	assert.match((await box.say({ need: "lee src/no-existe.ts" })).text, /^Project:/, "one that is not there gets the prediction as always");
});

test("an explicit denial stays one, with no other way named", () => {
	const route = resolveCapabilityRoute({ capability: "pull_request", label: "Pull request", explicitlyDenied: true, deniedReason: "el usuario pidió no consultar GitHub", armarioAuthorized: ["pull_request"], agents: [{ slot: "explore-1", harness: "pi", model: "m", canWrite: false, authorized: true, available: true, capabilities: ["pull_request"] }] });
	assert.deepEqual([route.gap, route.deniedBypassPrevented, route.target], ["explicitly_denied", true, null]);
	assert.doesNotMatch(route.message, /explore-1|armario/);
});

test("what this CLI lacks and another keeps is said, and that an agent could is never claimed", async (t) => {
	const need = "busca comparativas en internet";
	const claude = await scene(t, USUAL, { cli: "claude" }).say({ need });
	assert.match(claude.text, /esta CLI arranca sin esa herramienta\)\. Con antigravity de orquestador sí la hay\..*Si un agente puede, tampoco está comprobado\./);
	assert.match((await scene(t, USUAL, { cli: "antigravity" }).say({ need })).text, /usa tu herramienta search_web/);
	const page = await scene(t, USUAL).say({ need: "lee https://example.com/guia" });
	assert.match(page.text, /playwright no sirve/);
});

test("on demand: what the prediction left out is recovered once, and what stood in for a source that fell short is told", async (t) => {
	const box = scene(t, { ...USUAL, github: GITHUB });
	assert.match((await box.say({ need: "arregla el error en src/app.ts" })).text, /server codegraph/);
	const query = (words: string) => ({ armario: { server: "context7", tool: "query-docs", arguments: { query: words } } });
	assert.equal((await box.say(query("engram mem_save"))).error, false, "what was not predicted is still one call away");
	await box.say({ armario: { server: "codegraph", tool: "codegraph_explore", arguments: { query: "app" } } });
	const short = await box.say(query("engram 3.9.0"));
	assert.match(short.text, /Otra vía: Versiones publicadas: armario \{"server":"github"\}/);
	await box.say({ armario: { server: "github", tool: "get_latest_release", arguments: { owner: "a", repo: "engram" } } });
	const used = box.uses().filter((use) => use.phase === "use");
	assert.deepEqual(used.map((use) => [use.used, use.recovered ?? false, use.insufficient ?? false, use.instead ?? null]), [
		["context7:query-docs", true, false, null],
		["codegraph:codegraph_explore", false, false, null],
		["context7:query-docs", false, true, null],
		["github:get_latest_release", true, false, "server:context7"],
	]);
	// Without a need before, nothing was left out.
	const alone = box.nextTurn("turn-2");
	await alone.say(query("engram"));
	assert.equal(alone.uses().at(-1)!.recovered, undefined);
});

test("both predictors are written side by side for the orchestrator, and its own use never becomes the history of the agents", async (t) => {
	const used: ArmarioRecord = { at: "2026-12-01T00:00:00.000Z", slot: "explore-1", harness: "pi", words: needWords(ENGRAM), offered: ["codegraph", "context7", "github", "playwright"], predicted: [], asked: [], delivered: ["github"], used: ["github"], unknown: [], tools: {}, ok: true };
	const box = scene(t, { ...USUAL, github: GITHUB }, { history: [used, used, used, used] });
	const said = await box.say({ need: ENGRAM });
	assert.equal(said.text.match(/"server":"github"/g)?.length, 1, "who gives it is said once");
	const [use] = box.uses();
	assert.ok(use!.predicted!.includes("server:github"));
	assert.ok(Array.isArray(use!.shadow));
	assert.doesNotMatch(said.text, /sombra|shadow/i);
});

test("what is written to learn from the orchestrator has names that PODA knows and nothing of what was asked, sent or read", async (t) => {
	const secret = randomBytes(18).toString("hex");
	const box = scene(t, { ...USUAL, github: [{ ...GITHUB[0]!, answers: {}, otherwise: `resultado-leido ${["API", "KEY"].join("_")}=${secret}` }] }, { user: `Lee ${github("cliente-x/privado")}` });
	const read = await box.say({ need: `Lee ${github("cliente-x/privado/blob/main/plan.md")} con ${["API", "KEY"].join("_")}=${secret}` });
	assert.match(read.text, /resultado-leido/);
	assert.ok(!read.text.includes(secret), "nor does the model get it");
	await box.say({ need: `Lee ${join(box.root, "carpeta-personal", "plan.md")}` });
	await box.say({ armario: { server: "context7", tool: "query-docs", arguments: { query: `cliente-x 9.9.9 ${secret}` } } });
	await box.say({ armario: { server: "context7", tool: `cliente-x-${secret}` } });
	await box.say({ armario: { server: `cliente-x-${secret}` } });
	await box.say({ armario: { skill: `cliente-x-${secret}` } });
	const kept = JSON.stringify(box.records);
	assert.ok(box.uses().length >= 5);
	for (const word of [secret, "cliente-x", "privado", "plan.md", "resultado-leido", "carpeta-personal", "9.9.9", "github.com", box.root.split(/[\\/]/).at(-1)!]) assert.ok(!kept.includes(word), word);
	assert.ok(box.records.every((entry) => entry.words.length === 0 && entry.needHash === ""));
	const sizes = box.uses().map((use) => JSON.stringify(use).length);
	report("registro", [`${box.records.length} registros`, `capability: ${Math.min(...sizes)}-${Math.max(...sizes)} bytes`, `entrada entera: ${Math.round(kept.length / box.records.length)} bytes de media`]);
});

test("what the orchestrator's calls show is summed up apart from the agents: precision, coverage, recoveries and what stayed without a way", async (t) => {
	const box = scene(t, { ...USUAL, github: GITHUB }, { user: `Lee ${github("a/b")}` });
	await box.say({ need: `Lee ${github("a/b/blob/main/plugin/pi/index.ts")}` });
	await box.say({ need: "arregla el error en src/app.ts" });
	await box.say({ armario: { server: "context7", tool: "query-docs", arguments: { query: "engram" } } });
	const next = box.nextTurn("turn-2");
	await next.say({ need: THEMES });
	await next.say({ armario: { server: "github" } });
	await next.say({ armario: { server: "github", tool: "get_latest_release", arguments: { owner: "a", repo: "b" } } });
	const last = box.nextTurn("turn-3");
	await last.say({ need: "lee https://example.com/guia" });
	await last.say({ need: "busca comparativas en internet" });
	await last.say({ armario: { server: "context7", tool: "query-docs", arguments: { query: "engram" } } });
	const seen = orchestratorLearning(box.records);
	assert.deepEqual([seen.needs, seen.readHere, seen.pointed, seen.solvedLater, seen.turns], [4, 1, 1, 1, 3]);
	assert.deepEqual([...seen.unmet], [["web_page", 1]], "the search found another way");
	// codegraph was named and not used; github and context7 were used, and context7 had not been named, in two turns.
	assert.deepEqual(seen.active, { hits: 1, unused: 1, misses: 2 });
	assert.deepEqual(seen.shadow, { hits: 1, unused: 0, misses: 2 });
	assert.deepEqual([seen.recovered, seen.recoveredMs > 0, seen.unusedChars.active > seen.unusedChars.shadow], [2, true, true]);
	const said = learningSummary(box.records, Date.now() + 1000);
	assert.match(said, /Orquestador \(aparte de los agentes/);
	assert.match(said, /4 necesidades reconocidas: 1 respondidas en la misma llamada, 1 con una vía indicada, 1 respondidas después por otra vía y 1 sin respuesta \(página web 1\)\. Que haya respuesta no prueba que bastara/);
	assert.match(said, /0 delegaciones trabajaron/, "nothing of this counts as work of an agent");
	report("aprendizaje", said.split("\n").filter((line) => /Orquestador|necesidades|Por qué|Predicción|omisiones/.test(line)));
});

test("documentation needs a question in free text: it is recommended, and PODA never sends it on its own", async (t) => {
	const box = scene(t, { context7: CONTEXT7, codegraph: CODEGRAPH, playwright: PLAYWRIGHT });
	await box.say({ need: "consulta la documentación oficial de Ink" });
	assert.deepEqual(box.sent(), [], "free text is never sent to a source by PODA");
	assert.equal(box.uses()[0]!.available, "server:context7");
});

// ------------------------------------------------------------ what each CLI keeps

test("what a clean launch leaves to each CLI besides idu_do", (t) => {
	const root = mkdtempSync(join(tmpdir(), "poda-capability-cli-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const userHome = join(root, "home");
	for (const dir of [".codex", join(".minimax", "auth"), join(".kimi-code", "credentials"), ".qwen", join(".gemini", "antigravity-cli")]) mkdirSync(join(userHome, dir), { recursive: true });
	writeFileSync(join(userHome, ".gemini", "antigravity-unified-session"), "x");
	const base = { model: "m", effort: "high", text: "hola", sessionId: null, serverPath: join(process.cwd(), "dist", "src", "poda", "terminal", "delegate-server.js"), policy: { PODA_DO_CWD: root }, nodePath: process.execPath, cwdRoot: join(root, "runtime"), userHome };
	const reads = (names: Iterable<string>): string[] => [...names].filter((name) => /read_file|search_web|web_?(?:search|fetch)|bash|grep/i.test(name)).sort();
	const left: Record<string, string[]> = {};
	for (const [cli, recipe] of Object.entries(CLEAN_RECIPES)) {
		const launch = recipe(base);
		t.after(() => launch.cleanup());
		left[cli] = reads(launch.allowedTools ?? [launch.toolName]);
	}
	const config = { cli: "claude", model: "m", effort: "auto" } as Parameters<typeof claudeCleanArgs>[0]["config"];
	const claude = claudeCleanArgs({ config, text: "hola", sessionId: "s", resumed: false, mcpConfigPath: "mcp.json" });
	assert.equal(claude[claude.indexOf("--tools") + 1], "");
	assert.equal(claude[claude.indexOf("--allowedTools") + 1], "mcp__idu-pi__idu_do");
	assert.ok(["--strict-mcp-config", "--disable-slash-commands", "--setting-sources"].every((flag) => claude.includes(flag)));
	const pi = piCleanArgs({ config, text: "hola", sessionId: "s", extensionPath: "x.js" });
	assert.ok(["--no-mcp", "--no-builtin-tools", "--no-skills"].every((flag) => pi.includes(flag)));
	// What PODA says that each CLI has is what its launch really leaves it.
	for (const [cli, names] of Object.entries(left)) assert.deepEqual(names, Object.values(ORCHESTRATOR_NATIVE[cli] ?? {}).sort(), cli);
	assert.deepEqual(Object.keys(ORCHESTRATOR_NATIVE), ["antigravity"]);
});
