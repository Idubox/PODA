import assert from "node:assert/strict";
import test from "node:test";
import type { PriceBook } from "../src/poda/terminal/costs.js";
import type { PodaDelegationRecord, PodaTurnQuota } from "../src/poda/terminal/delegations.js";
import { runStages } from "../src/poda/terminal/learning.js";
import { recentTasks, taskDetail, tasksSummary } from "../src/poda/terminal/task-view.js";
import { tokenAccount, type TokenAccount } from "../src/poda/terminal/token-accounting.js";
import { readTurnUsage, type TurnUsage } from "../src/poda/terminal/turn-usage.js";

const NOW = Date.now();
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const flat = (text: string): string => text.replace(/\s+/g, " ");
/** One price for GPT; nothing else has one. */
const book: PriceBook = { find: (_provider, model) => (model.startsWith("gpt") ? { price: { inputPer1M: 10, outputPer1M: 10, cacheReadPer1M: 1, source: "models.dev" }, list: "openai", own: true } : null) };
const account = (harness: string, input: number, output: number, cacheRead: number, cost: number | null): TokenAccount =>
	tokenAccount(harness, { harness, captured: true, incomplete: false, reportedCostUsd: cost, tokens: { inputTokens: input, outputTokens: output, reasoningTokens: null, cacheReadTokens: cacheRead, cacheWriteTokens: 0, totalTokens: null } })!;
const parent = (turn: number): string => `poda-terminal:a:${turn}`;
const DEEPSEEK = "vercel/deepseek/deepseek-v4.1-flash-1214";
const base = { v: 1 as const, words: [], needHash: "h", files: 0, labels: [] };

function turn(number: number, minutes: number, fields: Partial<PodaDelegationRecord> = {}, ok = true, cancelled = false): PodaDelegationRecord {
	const usage: TurnUsage = { ...readTurnUsage("codex", []), model: "gpt-6.3-astra", account: account("codex", 100_000, 0, 0, null), partial: false };
	return { ...base, at: at(minutes), kind: "turn", parent: parent(number), task: parent(number), asked: "", slot: null, turn: { cli: "codex", model: "gpt-6.3-astra", effort: "auto", ok, cancelled, violation: false, resumed: false, wallMs: 120_000, usage, quota: null }, ...fields };
}

function run(id: string, slot: string, number: number, minutes: number, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return { ...base, at: at(minutes), kind: "run", parent: parent(number), asked: slot, slot, ranSlot: slot, runId: id, ok: true, outcome: "finished", harness: "opencode", model: DEEPSEEK, durationMs: 60_000, accounting: account("opencode", 300_000, 0, 1_000_000, 0.5), ...fields };
}
const direct = (action: "edit" | "test", number: number, minutes: number, ok = true): PodaDelegationRecord => ({ ...base, at: at(minutes), kind: "direct", direct: action, parent: parent(number), asked: "", slot: null, ok, ...(action === "edit" ? { file: "src/a.ts", changed: ["src/a.ts"], wrote: true } : { testName: "test", testScope: [], testRevision: { "src/a.ts": "a1" } }) });
const wrote = { wrote: true, changed: ["src/a.ts"], fileHashes: { "src/a.ts": "a1" } } as const;
/** What an audit of that change was given to read. */
const read = { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "a1" } } as const;

test("task view: finished is not verified, and what backs a result is said", () => {
	const evidence = (records: PodaDelegationRecord[]) => {
		const [task] = recentTasks(records);
		return [task!.state, task!.evidence];
	};
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote), turn(1, 4)]), ["finished", "unverified"], "the word of an agent proves nothing");
	assert.deepEqual(evidence([run("1", "explore-1", 1, 5), turn(1, 4)]), ["finished", "nothing_changed"]);
	const audit = (fields: Partial<PodaDelegationRecord>) => [run("1", "work-1", 1, 9, wrote), run("2", "audit-1", 1, 6, { audited: "1", evidence: read, ...fields }), turn(1, 4)];
	assert.deepEqual(evidence(audit({ clean: true, defects: 0 })), ["finished", "audited"]);
	assert.deepEqual(evidence(audit({ clean: true, defects: 0, evidence: undefined })), ["finished", "unverified"], "the audit does not say what it read");
	const unknown = audit({ clean: true, defects: 0 }).map((record) => ({ ...record, fileHashes: undefined }));
	assert.deepEqual(evidence(unknown), ["finished", "unverified"], "nobody knows which content was judged");
	// Tests of a later task prove the change too, and are not called an audit.
	const later = [run("1", "work-1", 1, 9, wrote), turn(1, 8), { ...direct("test", 2, 5), testRevision: { "src/a.ts": "a1" } }, turn(2, 4)];
	assert.deepEqual(recentTasks(later).map((task) => [task.id, task.evidence]), [[parent(2), "nothing_changed"], [parent(1), "tested"]]);
	const detail = flat(taskDetail(later, 2, book)!);
	assert.match(detail, /work-1 .+ · terminó, sus pruebas pasan/);
	assert.doesNotMatch(detail, /auditad/);
	assert.deepEqual(evidence(audit({ defects: 2 })), ["finished", "problems"]);
	assert.deepEqual(evidence([...audit({ defects: 2 }).slice(0, 2), direct("edit", 1, 5), direct("test", 1, 4.5), turn(1, 4)]), ["finished", "tested"], "fixed and tested after the audit");
	assert.deepEqual(evidence([...audit({ defects: 2 }).slice(0, 2), direct("edit", 1, 5), turn(1, 4)]), ["finished", "problems"], "an edit after the audit does not prove that it was right, nor that it was fixed");
	assert.deepEqual(evidence([direct("test", 1, 8), direct("edit", 1, 6), turn(1, 4)]), ["finished", "unverified"], "the tests are of before the change");
	assert.deepEqual(evidence([direct("edit", 1, 8), direct("test", 1, 6, false), turn(1, 4)]), ["finished", "tests_failed"]);
	assert.deepEqual(evidence([direct("edit", 1, 8), { ...direct("test", 1, 6), testName: "lint" }, turn(1, 4)]), ["finished", "unverified"], "a style check is not a test");
	// What a test proves is what it covered, with the content that it had in front.
	const tested = (...tests: Partial<PodaDelegationRecord>[]) => evidence([direct("edit", 1, 8), ...tests.map((fields, index) => ({ ...direct("test", 1, 7 - index), ...fields })), turn(1, 4)])[1];
	assert.equal(tested({}), "tested");
	assert.equal(tested({ testRevision: { "src/b.ts": "b1" } }), "unverified", "it saw another file");
	assert.equal(tested({ testRevision: undefined }), "unverified", "nobody knows what it saw");
	assert.equal(tested({ testScope: ["test/b.test.ts"] }), "unverified", "only a part was run");
	assert.equal(tested({ testName: undefined }), "unverified", "nobody knows which check it was");
	assert.equal(tested({ ok: false }, { testScope: ["test/b.test.ts"] }), "tests_failed", "a part that passes does not take back a failure");
	assert.equal(tested({ ok: false }, {}), "tested");
	assert.deepEqual(evidence([run("1", "work-1", 1, 8, wrote), { ...direct("test", 1, 6), testRevision: { "src/a.ts": "a2" } }, turn(1, 4)]), ["finished", "unverified"], "the content was not the one that the agent left");
	assert.deepEqual(evidence([direct("edit", 1, 8), direct("test", 1, 7), { ...direct("edit", 1, 6), direct: "undo" }, turn(1, 4)]), ["finished", "unverified"], "an undo changes it too");
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote), turn(1, 4, {}, false, true)]), ["cancelled", "unverified"]);
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote)]), ["open", "unverified"], "without the record of its turn nobody knows how it ended");
	const correction: PodaDelegationRecord = { ...base, at: at(3), kind: "correction", parent: parent(1), asked: "", slot: null };
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote), turn(1, 4), correction]), ["finished", "problems"]);
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote), turn(1, 4), correction, direct("edit", 2, 2), direct("test", 2, 1.5), turn(2, 1, { task: parent(1), link: { kind: "correction", turn: parent(1) } })]), ["finished", "tested"], "a later turn dealt with it");
});

test("audit-1: a later defect audit wins over a passing test, missing hashes do not prove, and tests use the shared rule", () => {
	const evidence = (records: PodaDelegationRecord[]) => {
		const [task] = recentTasks(records);
		return [task!.state, task!.evidence];
	};
	const defectAudit = (minutes: number) =>
		run("2", "audit-1", 1, minutes, { audited: "1", attributed: { "1": 1 }, attributedDefectKeys: { "1": ["k"] }, defectKeys: ["k"], defects: 1 });
	// 9. A passing test before a defect audit, with no edit in between, is problems; audit, edit, test is tested.
	assert.deepEqual(evidence([run("1", "work-1", 1, 9, wrote), direct("test", 1, 7), defectAudit(6), turn(1, 4)]), ["finished", "problems"]);
	assert.deepEqual(evidence([run("1", "work-1", 1, 9, wrote), defectAudit(7), direct("edit", 1, 6), direct("test", 1, 5), turn(1, 4)]), ["finished", "tested"]);
	// 10. A "missing" fingerprint is not proof unless the recorded change left the file missing.
	assert.deepEqual(evidence([direct("edit", 1, 8), { ...direct("test", 1, 7), testRevision: { "src/a.ts": "missing" } }, turn(1, 4)]), ["finished", "unverified"]);
	assert.deepEqual(evidence([{ ...direct("edit", 1, 8), fileHashes: { "src/a.ts": "missing" } }, { ...direct("test", 1, 7), testRevision: { "src/a.ts": "missing" } }, turn(1, 4)]), ["finished", "tested"]);
	// 11. Without testName, asked "test" is not a test in the view or in learning.
	const unnamed = { ...direct("test", 1, 7), testName: undefined, asked: "test" };
	assert.deepEqual(evidence([direct("edit", 1, 8), unnamed, turn(1, 4)]), ["finished", "unverified"]);
	const learningRun = run("IDU-shared", "work-1", 1, 9, wrote);
	const stage = runStages([learningRun, unnamed]).get("IDU-shared")!;
	assert.equal(stage.stage, "finished");
	assert.equal(stage.verified, false);
	// A passing test of another scope does not take back a failure; one of the same scope does.
	assert.deepEqual(evidence([direct("edit", 1, 8), { ...direct("test", 1, 7), ok: false, testScope: ["src/a.ts"] }, { ...direct("test", 1, 6), ok: true, testScope: ["test/b.test.ts"], testRevision: { "src/a.ts": "a1", "test/b.test.ts": "b1" } }, turn(1, 4)]), ["finished", "tests_failed"]);
	assert.deepEqual(evidence([direct("edit", 1, 8), { ...direct("test", 1, 7), ok: false, testScope: ["src/a.ts"] }, { ...direct("test", 1, 6), ok: true, testScope: [] }, turn(1, 4)]), ["finished", "tested"]);
});

test("task view: the list groups the turns of a task, newest first, and every line fits", () => {
	const history = [
		turn(1, 60), run("1", "work-1", 1, 61, { ...wrote, waited: { ms: 40_000, aloneMs: 30_000 } }),
		turn(2, 40, { task: parent(1), link: { kind: "continuation", turn: parent(1) } }),
		run("2", "arch-1", 3, 21, { harness: "antigravity", model: "gemini-helium-high", accounting: undefined, waited: { ms: 0, aloneMs: 0 } }), turn(3, 20),
	];
	assert.deepEqual(recentTasks(history).map((task) => [task.id, task.turns, task.runs, task.wallMs]), [[parent(3), 1, 1, 120_000], [parent(1), 2, 1, 240_000]]);
	const out = tasksSummary(history, NOW, book);
	for (const line of out.split("\n")) assert.ok(line.length <= 100, `${line.length}: ${line}`);
	const text = flat(out);
	assert.match(text, /no es lo que cobró tu plan/);
	assert.match(text, /Total ≥\$3,50 · informado \$0,500 · estimado \$3,00 con tarifa de hoy · faltan 1 de 5 trabajos/);
	assert.match(text, /Reparto ≥\$3,50 = orquestador ~\$3,00 \+ agentes ≥\$0,500 /);
	assert.doesNotMatch(text, /Espera /, "no turn says how long it waited");
	assert.match(text, /Orquestador ~\$3,00 85,7 % 300k 0 0 0 50 % 3 6 min —/, "its share of the cost and of the tokens are two figures");
	assert.match(text, /Implementación \$0,500 14,3 % 300k 0 1M 0 50 % 1 1 min 30 s/);
	assert.match(text, /Arquitectura — — — — — — 0 % 1 1 min 0 s/, "it worked while the orchestrator did something else");
	assert.match(text, /Tokens entrada nueva 600k · caché leída 1M · caché escrita 0 · salida 0 · trabajo 600k \(nueva, escrita y salida\) · entrada total 1,6M/);
	assert.doesNotMatch(text, /nuevos/, "it read as input without cache, and it had the output");
	assert.match(text, /Recuperación sin fallos, reintentos o correcciones registrados/);
	assert.match(text, /1 .{8,14} ≥\$1,00 2 min · 1 agente · terminada, sin cambios que verificar/);
	assert.match(text, /2 .{8,14} ~\$2,50 4 min · 2 turnos · 1 agente · terminada, sin verificar/);
	assert.equal(tasksSummary([], NOW, book), "COSTO Y TAREAS · todavía no hay tareas registradas");
});

test("task view: the breakdown keeps API cost, money and subscription apart, and says what is missing", () => {
	const quota = (before: number, after: number, used: [number, number] | null): PodaTurnQuota => ({
		before: { at: at(9), windows: used ? {} : { week: before }, ...(used ? { balance: { unit: "usd" as const, remaining: 5 - used[0], used: used[0] } } : {}) },
		after: { at: at(7), windows: used ? {} : { week: after }, ...(used ? { balance: { unit: "usd" as const, remaining: 5 - used[1], used: used[1] } } : {}) },
	});
	const source = (group: string, billing: "api" | "plan") => ({ provider: group, account: "acc-1", group, billing });
	const history = [
		run("IDU-1", "work-1", 1, 8, { ...wrote, ok: false, outcome: "failed", source: source("vercel", "api"), quota: quota(0, 0, [0.3, 0.31]) }),
		run("IDU-2", "work-2", 1, 7, { ...wrote, retry: { of: "IDU-1", after: "failed" }, source: source("opendesign", "api") }),
		run("IDU-3", "audit-2", 1, 7, { harness: "codex", model: "gpt-6.3-astra", accounting: account("codex", 10_000, 0, 0, null), audited: "IDU-2", evidence: read, clean: true, defects: 0, verdict: "clean", source: source("codex", "plan"), quota: quota(44, 42, null) }),
		turn(1, 4, { source: source("claude", "plan") }),
	];
	const out = taskDetail(history, 1, book)!;
	for (const line of out.split("\n")) assert.ok(line.length <= 100, `${line.length}: ${line}`);
	const text = flat(out);
	assert.match(text, /^TAREA 1 · .+ · terminada, sin verificar/, "the failed run also wrote and nobody reviewed it");
	assert.match(text, /Costo API ~\$2,10 · informado \$1,00 · estimado \$1,10 con tarifa de hoy · todos los trabajos con costo/);
	assert.match(text, /Recuperación \$1,00 en 2 trabajos \((fallidos|reintentos) \$0,500, (fallidos|reintentos) \$0,500\) · ya está dentro del total/);
	assert.match(text, /Dinero real vercel \$0,010 observado/);
	assert.match(text, /Suscripción codex semana 2 % observado/);
	assert.match(text, /Sin lectura opendesign, claude/);
	assert.match(text, /work-1 deepseek-v4\.1-flash-1214 · 1 min · \$0,500 · falló/);
	assert.match(text, /work-2 .+ · terminó, reintento, auditado sin problemas/);
	assert.match(text, /audit-2 gpt-6\.3-astra · 1 min · ~\$0,100 · terminó, no encontró problemas/);
	assert.match(text, /Principal gpt-6\.3-astra, en todas sus funciones: 52,4 % del costo conocido/);
	assert.equal(taskDetail(history, 2, book), null);
	assert.equal(taskDetail(history, 0, book), null);
});
