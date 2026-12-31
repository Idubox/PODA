import assert from "node:assert/strict";
import test from "node:test";
import { WaitClock } from "../src/poda/terminal/agent-runs.js";
import type { PodaDelegationRecord, PodaTurnRecord } from "../src/poda/terminal/delegations.js";
import { attributeDefects, AUDIT_COMPLETE, auditVerdict as verdictAlone, countDefects, learningSummary, runStages, saysClean } from "../src/poda/terminal/learning.js";
import { turnComparison, turnGroups } from "../src/poda/terminal/turn-compare.js";
import { turnTotals, TurnUsageReader } from "../src/poda/terminal/turn-usage.js";

/** Of a report that ends with the line of PODA: the rest of it may still take that back. */
const auditVerdict = (text: string, finished: boolean, coverage: Parameters<typeof verdictAlone>[2]) => verdictAlone(`${text}\n${AUDIT_COMPLETE}`, finished, coverage);
const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const parent = "poda-terminal:t:1";
const base = { v: 1 as const, words: [], needHash: "h", files: 0, labels: [] };

function record(fields: Partial<PodaDelegationRecord> & { readonly runId?: string } = {}): PodaDelegationRecord {
	return { ...base, at: at(30), kind: "run", parent, asked: "work-1", slot: "work-1", ranSlot: "work-1", runId: "IDU-run", harness: "opencode", model: "m", ok: true, outcome: "finished", durationMs: 1000, wrote: true, changed: ["src/a.ts"], ...fields } as PodaDelegationRecord;
}

function work(slot: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return record({ asked: slot, slot, ranSlot: slot, runId: `IDU-${slot}`, ...fields } as Partial<PodaDelegationRecord> & { readonly runId?: string });
}

const claudeLine = (value: Record<string, unknown>): string => JSON.stringify(value);
const assistant = (id: string, content: unknown[]): string => claudeLine({ type: "assistant", message: { id, model: "claude-test", usage: { input_tokens: 1, output_tokens: 1 }, content } });
const toolResult = (...ids: string[]): string => claudeLine({ type: "user", message: { role: "user", content: ids.map((tool_use_id) => ({ type: "tool_result", tool_use_id, content: "ok" })) } });

test("872: real audit lines separated by a middle dot are counted, attributed, and never clean", () => {
	const text = [
		"1. **Alta · `src/a.ts:2` · #865 · falla.** La clave queda abierta.",
		"2. **Media · `src/a.ts:8` · #865 · falta prueba.** Nadie lo comprueba.",
		"3. **Crítica · `src/b.ts:1` · #867 · se pierde.** El registro no se escribe.",
		"4. **Baja · `src/a.ts:20` · leve.** Un nombre sin usar.",
	].join("\n");
	assert.equal(countDefects(text), 3, "Baja is still left out by design");
	assert.equal(saysClean(text), false);
	assert.equal(auditVerdict(text, true, "full"), "defects");
	const first = work("work-1", { at: at(40), changed: ["src/a.ts"] });
	const other = work("work-3", { at: at(40), changed: ["src/b.ts"] });
	const split = attributeDefects([first, other], parent, NOW - 20 * 60_000, "audita los cambios", text, false, ["src/a.ts", "src/b.ts"]);
	assert.deepEqual(split.attributed, { "IDU-work-1": 2, "IDU-work-3": 1 });
	assert.equal(split.unattributed, 0);
	// Two audited writers touched the same file: unattributed, never blamed on either.
	const shared = work("work-3", { at: at(40), runId: "IDU-other", changed: ["src/a.ts"] });
	const ambiguous = attributeDefects([first, shared], parent, NOW - 20 * 60_000, "audita", "1. **Alta · `src/a.ts:2` · fuga.**", false, ["src/a.ts"]);
	assert.deepEqual([ambiguous.attributed, ambiguous.unattributed], [{}, 1]);
});

test("872: an audit whose findings the parser did not understand never verifies work, while 'none' stays clean", () => {
	const clean = "No problems found.";
	for (const finding of [
		"`src/a.ts:10` fuga de recursos — Alta",
		"- `src/a.ts:10` fuga de recursos — Media",
		"Gravedad: Alta — `src/a.ts:10` fuga de recursos",
		"Revisado. (gravedad: media): fuga de recursos",
		"Severidad: crítica: fuga de recursos",
	]) {
		const text = `${finding}\n${clean}`;
		assert.equal(saysClean(text), false, text);
		assert.notEqual(auditVerdict(text, true, "full"), "clean", text);
	}
	assert.equal(countDefects("| Crítica | `src/a.ts:1` | fuga |"), 1);
	assert.equal(saysClean("- High: none.\n## Critical (0)\nNo problems found."), true);
	assert.equal(auditVerdict("- High: none.\n## Critical (0)\nNo problems found.", true, "full"), "clean");
});

test("audit-1: severity with content or a positive count is never clean, while none and zero stay clean", () => {
	const clean = "No problems found.";
	for (const finding of [
		"[High] a.ts fails",
		"High (1)\n- a.ts fails",
		"| High | 2 |",
		"Low: src/a.ts:1 — estilo",
		"High: src/a.ts:1 — falla\nLow: src/b.ts:2 — leve\nVerdict: a — no apto",
		"**Resultado general: no apto para publicar.**",
	]) {
		const text = `${finding}\n${clean}`;
		assert.equal(saysClean(text), false, text);
		assert.notEqual(auditVerdict(text, true, "full"), "clean", text);
	}
	assert.equal(saysClean("- High: none.\n## Critical (0)\n| High | 0 |\nNo problems found."), true);
	assert.equal(auditVerdict("- High: none.\n## Critical (0)\n| High | 0 |\nNo problems found.", true, "full"), "clean");
});

test("872: /aprendizaje recognizes tested, audited and verified work, and rejects counterexamples", () => {
	const testedRun = work("work-1", { at: at(60), runId: "IDU-tested", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, project: "p" });
	const testPass = { ...base, at: at(50), kind: "direct", parent, asked: "test", slot: null, direct: "test", ok: true, testName: "test", testScope: ["src/a.ts"], testRevision: { "src/a.ts": "h1" }, project: "p" } as PodaDelegationRecord;
	const auditedRun = work("work-2", { at: at(60), runId: "IDU-audited", changed: ["src/b.ts"], fileHashes: { "src/b.ts": "h2" }, project: "p" });
	const cleanAudit = record({ at: at(40), kind: "run", asked: "audit-1", slot: "audit-1", ranSlot: "audit-1", runId: "IDU-audit", wrote: false, changed: [], clean: true, verdict: "clean", audited: "IDU-audited", reviewed: ["IDU-audited"], evidence: { files: ["src/b.ts"], coverage: "full", hashes: { "src/b.ts": "h2" } }, project: "p" });
	const history = [testedRun, testPass, auditedRun, cleanAudit];
	const hashes = { "src/a.ts": "h1", "src/b.ts": "h2" };
	const stages = runStages(history, { currentHashes: hashes });
	assert.equal(stages.get("IDU-tested")!.label, "verificado (probado)");
	assert.equal(stages.get("IDU-audited")!.label, "verificado (auditado)");
	const summary = learningSummary(history, NOW, [], { currentHashes: hashes });
	assert.match(summary, /1 auditorías revisaron trabajo de agentes y encontraron 0 problemas; 2 trabajos quedaron verificados/);
	assert.match(summary, /work-1 .* 1 probadas .* 1 verificadas/);
	assert.match(summary, /work-2 .* 1 auditadas .* 1 verificadas/);

	// Counterexamples: another content, no revision, wrong hash, lint or partial scope never verify.
	const wrongContent = learningSummary(history, NOW, [], { currentHashes: { "src/a.ts": "changed", "src/b.ts": "changed" } });
	assert.match(wrongContent, /; 0 trabajos quedaron verificados/);
	for (const bad of [
		{ ...testPass, testRevision: undefined },
		{ ...testPass, testRevision: { "src/a.ts": "other" } },
		{ ...testPass, testName: "lint" },
	] as PodaDelegationRecord[]) {
		assert.equal(runStages([testedRun, bad]).get("IDU-tested")!.verified, false);
	}
	const partialRun = work("work-1", { at: at(60), runId: "IDU-partial", changed: ["src/a.ts", "test/a.test.ts"], fileHashes: { "src/a.ts": "h1", "test/a.test.ts": "h2" } });
	const partialTest = { ...testPass, testScope: ["test/a.test.ts"], testRevision: { "test/a.test.ts": "h2" } } as PodaDelegationRecord;
	const partial = runStages([partialRun, partialTest]).get("IDU-partial")!;
	assert.equal(partial.label, "probado (parcial, 1 de 2)");
	assert.equal(partial.verified, false);

	// Counterexample: a run with a defect found by an audit is not verified just because its test passed.
	const defectAudit = record({ at: at(40), kind: "run", asked: "audit-1", slot: "audit-1", ranSlot: "audit-1", runId: "IDU-defects", wrote: false, changed: [], verdict: "defects", defects: 1, attributed: { "IDU-tested": 1 }, attributedDefectKeys: { "IDU-tested": ["k"] }, defectKeys: ["k"], evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "h1" } } });
	const withDefect = [...history, defectAudit];
	assert.equal(runStages(withDefect, { currentHashes: hashes }).get("IDU-tested")!.verified, false);
	assert.match(learningSummary(withDefect, NOW, [], { currentHashes: hashes }), /1 problemas/);
	assert.match(learningSummary(withDefect, NOW, [], { currentHashes: hashes }), /; 1 trabajos quedaron verificados/);

	// Counterexample: a later edit expires the stored evidence even when no current hashes are given.
	const edit = { ...base, at: at(30), kind: "direct", parent, asked: "edit", slot: null, direct: "edit", file: "src/a.ts", changed: ["src/a.ts"], ok: true } as PodaDelegationRecord;
	const stale = runStages([...history, edit], { currentHashes: { "src/a.ts": "changed", "src/b.ts": "h2" } }).get("IDU-tested")!;
	assert.equal(stale.verified, false);
	assert.notEqual(stale.stage, "verified");
});

test("873: overlapping waits count once in wall clock; ms can double count while aloneMs is exclusive", () => {
	let now = 0;
	const clock = new WaitClock(() => now);
	const a = {};
	const b = {};
	clock.start(a);
	now += 100;
	clock.start(b);
	now += 400;
	clock.end(a);
	now += 50;
	clock.end(b);
	assert.deepEqual(clock.of(a), { ms: 500, aloneMs: 100 });
	assert.deepEqual(clock.of(b), { ms: 450, aloneMs: 50 });
	assert.equal(clock.of(a).ms + clock.of(b).ms, 950, "summing ms counts the shared 400 ms twice");
	assert.equal(clock.of(a).aloneMs + clock.of(b).aloneMs, 150, "exclusive time adds up to the union without overlap");

	const lines = [
		assistant("m1", [
			{ type: "tool_use", id: "w1", name: "mcp__idu-pi__idu_do", input: { action: "wait", run: "a" } },
			{ type: "tool_use", id: "w2", name: "mcp__idu-pi__idu_do", input: { action: "wait", run: "b" } },
		]),
		assistant("m2", [{ type: "tool_use", id: "e1", name: "mcp__idu-pi__idu_do", input: { action: "edit", file: "src/a.ts", old: "a", new: "b" } }]),
		toolResult("w1"),
		toolResult("w2"),
		toolResult("e1"),
		claudeLine({ type: "result", subtype: "success", is_error: false, session_id: "s", result: "ok", usage: { input_tokens: 1, output_tokens: 1 } }),
	];
	const reader = new TurnUsageReader("claude");
	[0, 100, 400, 700, 900, 1000].forEach((when, index) => reader.read(lines[index]!, when));
	const usage = reader.finish({ wallMs: 1000 });
	assert.equal(usage.times.waitingMs, 700, "two waits overlap from 0 to 700: union is 700, not 400+700");
	assert.equal(usage.times.toolsMs, 900, "all tools union from 0 to 900");
	assert.equal(usage.times.modelMs, 100);
	const turnUsage = { requests: 1, costUsd: null, everyone: null, account: null, waiting: null, calls: {}, times: { toolsMs: null, waitingMs: 620, modelMs: null, subagentsMs: null, subagentsUnionMs: null } } as unknown as PodaTurnRecord["usage"];
	const turn: PodaDelegationRecord = { ...base, at: at(5), kind: "turn", parent, asked: "", slot: null, turn: { cli: "claude", model: "opus", effort: "auto", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 1000, usage: turnUsage, quota: null, build: { version: "2.6.0", screen: "s", tool: "s", live: "native", manos: true, clean: true } } };
	const [group] = turnGroups([turn]).groups;
	assert.equal(group!.waiting.median, 0.62);
	assert.match(turnComparison([turn]), /parado esperando 62 %/);
});

test("873: turnTotals gives parallel agents as sum, union and saved time, never one figure for both", () => {
	const startA = new Date(NOW - 12 * 60_000).toISOString();
	const startB = new Date(NOW - 10 * 60_000).toISOString();
	const a = work("work-1", { runId: "IDU-a", startedAt: startA, durationMs: 10 * 60_000, at: at(5) });
	const b = work("work-2", { runId: "IDU-b", startedAt: startB, durationMs: 10 * 60_000, at: at(5) });
	const totals = turnTotals([a, b], parent);
	assert.equal(totals.agentsMs, 20 * 60_000);
	assert.equal(totals.agentsUnionMs, 12 * 60_000);
	assert.equal(totals.parallelSavedMs, 8 * 60_000);
});

test("audit-2: explicit unread files prevent a clean verdict", () => {
	for (const text of [
		"Sin hallazgos.\nNo leí src/b.ts",
		"No problems found.\nFiles not read: src/b.ts",
		"Sin hallazgos.\nNo se ha revisado src/b.ts",
		"Sin hallazgos.\nQueda src/b.ts sin revisar",
		"No problems found.\nsrc/b.ts was not fully reviewed",
		"No problems found.\nI haven't checked src/b.ts",
		"No problems found.\nI skipped src/b.ts",
		"Sin mirar los tests.\nSin hallazgos.",
		"Sin hallazgos.\nNo ejecuté las pruebas",
		"Sin hallazgos.\nNo he podido revisar src/b.ts",
		"Without checking src/b.ts.\nNo issues found.",
		"No issues found.\nThe tests were not run",
		"Bug in src/auth.ts:42: permits auth bypass.\nNo other issues found.",
	]) {
		assert.equal(saysClean(text), false, text);
		assert.notEqual(auditVerdict(text, true, "full"), "clean", text);
	}
	// What an audit says of the code is not what it left unseen, and a severity is a whole word.
	for (const text of [
		"Verified that a revoked grant cannot be reused.\nNo issues found.",
		"Checked src/session-policy.ts: follows the specification.\nNo issues found.",
		"El trabajo de src/remediations.ts es correcto.\nSin hallazgos.",
		"[P2] none\nNo issues found.",
	]) assert.equal(auditVerdict(text, true, "full"), "clean", text);
});

test("audit-2: priority findings are findings and unread finding shapes are never clean", () => {
	const priority = "[P1] a.ts:1 broken\nNo other issues found.";
	assert.equal(countDefects(priority), 1);
	assert.equal(saysClean(priority), false);
	assert.equal(auditVerdict(priority, true, "full"), "defects");
	const lowPriority = "[P3] a.ts:1 typo\nNo problems found.";
	assert.equal(saysClean(lowPriority), false, lowPriority);
	assert.notEqual(auditVerdict(lowPriority, true, "full"), "clean", lowPriority);
	const odd = "Prioridad: P2 — a.ts:1 broken\nNo problems found.";
	assert.equal(saysClean(odd), false, odd);
	assert.notEqual(auditVerdict(odd, true, "full"), "clean", odd);
});
