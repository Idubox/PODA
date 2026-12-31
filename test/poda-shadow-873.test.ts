import assert from "node:assert/strict";
import test from "node:test";
import type { PodaDelegationRecord, PodaCapabilityUse } from "../src/poda/terminal/delegations.js";
import { learningSummary, shadowMeasures } from "../src/poda/terminal/learning.js";
import { summarizeReadSizes, type PodaReadSize } from "../src/poda/terminal/read-sizes.js";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const at = (daysAgo: number): string => new Date(NOW - daysAgo * 86_400_000).toISOString();
const base = { v: 1 as const, parent: null, asked: "", slot: null, words: [], needHash: "h", files: 0, labels: [] };

const need = (daysAgo: number, kind: string, use: Partial<PodaCapabilityUse> = {}): PodaDelegationRecord => ({
	...base, at: at(daysAgo), kind: "direct", direct: "need", ok: true, capability: { phase: "need", kind, ...use },
});
const use = (daysAgo: number, capability: Partial<PodaCapabilityUse>): PodaDelegationRecord => ({
	...base, at: at(daysAgo), kind: "direct", direct: "armario", ok: true, capability: { phase: "use", ...capability },
});
const held = (daysAgo: number, label: "recall" | "repeat"): PodaDelegationRecord => ({
	...base, at: at(daysAgo), kind: "held", labels: [label],
});

test("873: shadow measures separate request, prediction, use, alternative, usefulness and no answer; with denominator or sin dato", () => {
	const history: PodaDelegationRecord[] = [
		need(15, "docs", { predicted: ["server:context7"], available: "server:context7", selected: "server:context7", used: "server:context7", ms: 20, chars: 50 }),
		need(14, "docs", { predicted: [], shadow: ["server:context7"], unmet: true, reason: "not_checked" }),
		need(10, "web_page", { predicted: ["server:fetch"], used: "server:fetch", selected: "server:fetch" }),
		need(5, "web_page", { predicted: ["server:fetch"], used: "server:fetch", selected: "server:fetch", instead: "need docs", again: true }),
		use(5, { selected: "server:docs", used: "server:docs", recovered: true, instead: "need docs", ms: 500, chars: 400 }),
		use(4, { selected: "server:x", used: "server:x", recovered: true, instead: "need issues" }),
		held(3, "recall"),
		held(2, "repeat"),
		held(1, "repeat"),
		// Older than 30 days: outside coverage.
		need(40, "docs", { used: "server:context7" }),
	];
	const reads: PodaReadSize[] = [
		{ v: 1, at: at(4), turn: "t:1", by: "look", way: "project", shape: "whole", bytes: 1000, chars: 900, ms: 2 },
		{ v: 1, at: at(3), turn: "t:1", by: "look", way: "github", shape: "whole", bytes: 2000, chars: 1500, cut: 300, requests: 1, received: 1800, ms: 50 },
		{ v: 1, at: at(2), turn: "t:1", by: "look", way: "github", shape: "range", bytes: 500, chars: 400, requests: 0, received: 0, ms: 5, code: true },
		{ v: 1, at: at(1), turn: "t:1", by: "armario", way: "armario", shape: "answer", from: "context7:query-docs", bytes: 300, chars: 200, ms: 10, failed: true },
	];
	const measures = shadowMeasures(history, reads, NOW);
	assert.ok(Math.abs(measures.coveredDays! - 15) < 0.01, "coverage is 15 of 30 days, not 30");
	assert.equal(measures.requests, 4, "needs in the window");
	assert.equal(measures.uses, 3);
	assert.equal(measures.noAnswer, 0, "the one unmet need was solved later in the same turn");
	assert.equal(measures.repeated, 1, "queries repeated are counted apart");
	assert.equal(measures.avoidedRecall, 1);
	assert.equal(measures.avoidedRepeat, 2);
	assert.equal(measures.decisions, 3, "denominator: held decisions");
	assert.equal(measures.alternatives, 4, "three instead + one solved later");
	const docs = measures.capabilities.find((entry) => entry.kind === "docs")!;
	assert.equal(docs.needs, 2);
	assert.equal(docs.predicted, 1);
	assert.equal(docs.precisionDen, 1);
	assert.equal(docs.precision, 1);
	assert.equal(docs.coverage, 1);
	assert.equal(docs.coverageDen, 1);
	assert.equal(docs.recovered, 1);
	assert.equal(docs.recoveredMs, 500);
	assert.equal(docs.recoveredTokens, 100);
	assert.match(docs.recoveryText, /1: 500 ms y ~100 tokens hasta respuesta útil/);
	const issues = measures.capabilities.find((entry) => entry.kind === "issues")!;
	assert.equal(issues.recoveryText, "desconocido (medido en 0 de 1)");
	assert.equal(measures.reads.bytes, 3800);
	assert.equal(measures.reads.cut, 300);
	assert.equal(measures.reads.failed, 1);
	assert.equal(measures.reads.requests, 1);
	assert.equal(measures.reads.received, 1800);
	assert.deepEqual([measures.reads.reused, measures.reads.reusedOf], [1, 2]);
	const summary = learningSummary(history, NOW, [], {}, reads);
	assert.match(summary, /Medidas en sombra · cobertura 15,0 de 30 días/);
	assert.match(summary, /Petición 4 · predicción 0 · uso 3 · alternativa 4 · utilidad 6 · sin respuesta 0 · repetidas 1 de 4/);
	assert.match(summary, /Red: 1 peticiones de red, 1800 bytes recibidos \(medido en 2 de 4 lecturas\) · 1 de 2 lecturas ya estaban aquí · bytes 3800, recorte 300, fallidas 1/);
	assert.match(summary, /Agentes evitados: memoria 1 de 3, repetición 2 de 3; consultas repetidas 1 de 4/);
	assert.match(summary, /docs: 2 peticiones, 1 con predicción · precisión 100 % \(1\) · cobertura 100 % \(1\) · coste de recuperar omisión 1: 500 ms y ~100 tokens hasta respuesta útil/);
	assert.match(summary, /issues: 0 peticiones, 0 con predicción · precisión sin dato \(0 de 0\) · cobertura sin dato \(0 de 0\) · coste de recuperar omisión desconocido \(medido en 0 de 1\)/);
	assert.ok(!JSON.stringify(measures).includes("context7:query-docs"), "no read text or path in the measures");
});

test("873: with no data every denominator says sin dato, and the shadow never changes records or permissions", () => {
	const measures = shadowMeasures([], [], NOW);
	assert.equal(measures.coveredDays, null);
	assert.equal(measures.decisions, 0);
	const summary = learningSummary([{ ...base, at: at(1), kind: "held", labels: ["repeat"] }], NOW, [], {}, []);
	assert.match(summary, /cobertura 1,0 de 30 días/);
	assert.match(summary, /memoria 0 de 1, repetición 1 de 1/);
	assert.match(summary, /sin dato/);
	const old = summarizeReadSizes([], NOW);
	assert.equal(old.requests, null);
	assert.equal(old.received, null);
	assert.equal(old.days, null);
});
