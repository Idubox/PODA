import assert from "node:assert/strict";
import test from "node:test";
import { extractSummaryOutcome } from "../src/summary.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import {
	agentStandings,
	AUDIT_COMPLETE,
	auditVerdict as verdictAlone,
	defectsSeen,
	learningSummary,
	runStages,
	saysClean,
	spentBy,
	testChecksOf,
	testHashProves,
	testScopeCovers,
	testScopeIncludes,
} from "../src/poda/terminal/learning.js";
import { resultsSummary } from "../src/poda/terminal/results.js";
import { recentTasks } from "../src/poda/terminal/task-view.js";
import type { PriceBook } from "../src/poda/terminal/costs.js";

/** Of a report that does end with the line of PODA: what these tests look at is whether the rest of it takes that back. */
const auditVerdict = (text: string, finished: boolean, coverage: Parameters<typeof verdictAlone>[2]) => verdictAlone(`${text}\n${AUDIT_COMPLETE}`, finished, coverage);
const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const flat = (text: string): string => text.replace(/\s+/g, " ");
const BOOK: PriceBook = { find: () => null };
const parent = "poda-terminal:t:1";
const base = { v: 1 as const, words: [], needHash: "h", files: 0, labels: [] };

function rec(fields: Partial<Omit<PodaDelegationRecord, "runId">> & { readonly runId?: string | null } = {}): PodaDelegationRecord {
	return {
		...base,
		at: at(30),
		kind: "run",
		parent,
		asked: "work-1",
		slot: "work-1",
		ranSlot: "work-1",
		runId: "IDU-run",
		harness: "opencode",
		model: "m",
		ok: true,
		outcome: "finished",
		durationMs: 1000,
		wrote: false,
		changed: [],
		tokens: { input: 1_000, output: 0 },
		...fields,
	} as PodaDelegationRecord;
}

function work(slot: string, id: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return rec({ asked: slot, slot, ranSlot: slot, runId: id, wrote: true, changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, ...fields });
}

function testRecord(minutes: number, ok: boolean, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return rec({ at: at(minutes), kind: "direct", direct: "test", asked: "", slot: null, ok, testName: "test", testScope: ["src/a.ts"], testRevision: { "src/a.ts": "h1" }, ...fields });
}

test("revision-7.1: an incomplete run cut by provider, timeout or unknown origin is not judged good or bad, while failed stays as today", () => {
	const cut = [
		rec({ slot: "work-1", ranSlot: "work-1", asked: "work-1", runId: "IDU-i1", outcome: "incomplete", failureOrigin: "provider_or_account" }),
		rec({ at: at(28), slot: "work-1", ranSlot: "work-1", asked: "work-1", runId: "IDU-i2", outcome: "incomplete", failureOrigin: "timeout" }),
		rec({ at: at(26), slot: "work-1", ranSlot: "work-1", asked: "work-1", runId: "IDU-i3", outcome: "incomplete" }),
		rec({ at: at(24), slot: "work-1", ranSlot: "work-1", asked: "work-1", runId: "IDU-i4", outcome: "incomplete", failureOrigin: "unknown" }),
	];
	const standing = agentStandings(cut, NOW).get("work-1")!;
	assert.deepEqual([standing.runs, standing.good, standing.incomplete], [0, 0, 4]);

	// Control: failed keeps exactly its old rule (provider cut excluded, timeout and unknown judged and bad).
	const failed = [
		rec({ slot: "work-2", ranSlot: "work-2", asked: "work-2", runId: "IDU-f1", outcome: "failed", failureOrigin: "provider_or_account" }),
		rec({ at: at(28), slot: "work-2", ranSlot: "work-2", asked: "work-2", runId: "IDU-f2", outcome: "failed", failureOrigin: "timeout" }),
		rec({ at: at(26), slot: "work-2", ranSlot: "work-2", asked: "work-2", runId: "IDU-f3", outcome: "failed" }),
	];
	const failedStanding = agentStandings(failed, NOW).get("work-2")!;
	assert.deepEqual([failedStanding.runs, failedStanding.good, failedStanding.incomplete], [2, 0, 0]);

	// Control: what an auditor or the user found wrong still always counts.
	const blamed = work("work-3", "IDU-w3", { parent: "poda-terminal:t:3", outcome: "incomplete" });
	const defectAudit = rec({ at: at(25), slot: "audit-1", ranSlot: "audit-1", asked: "audit-1", runId: "IDU-au", wrote: false, changed: [], audited: "IDU-w3", defects: 1 });
	const turn = work("work-4", "IDU-w4", { parent: "poda-terminal:t:4", outcome: "incomplete" });
	const correction: PodaDelegationRecord = { ...base, at: at(20), kind: "correction", parent: "poda-terminal:t:4", asked: "", slot: null, labels: ["corrected"] };
	const blamedStanding = agentStandings([blamed, defectAudit, turn, correction], NOW);
	assert.deepEqual([blamedStanding.get("work-3")!.runs, blamedStanding.get("work-3")!.good, blamedStanding.get("work-3")!.incomplete], [1, 0, 1]);
	assert.deepEqual([blamedStanding.get("work-4")!.runs, blamedStanding.get("work-4")!.good, blamedStanding.get("work-4")!.incomplete], [1, 0, 1]);
});

test("revision-7.2: an inconclusive, partial or blocked audit is out of judged unless defects or correction are against it", () => {
	const unproven = [
		rec({ slot: "audit-1", ranSlot: "audit-1", asked: "audit-1", runId: "IDU-a1", verdict: "inconclusive" }),
		rec({ at: at(28), slot: "audit-1", ranSlot: "audit-1", asked: "audit-1", runId: "IDU-a2", verdict: "partial" }),
		rec({ at: at(26), slot: "audit-1", ranSlot: "audit-1", asked: "audit-1", runId: "IDU-a3", verdict: "blocked" }),
	];
	assert.deepEqual([agentStandings(unproven, NOW).get("audit-1")!.runs, agentStandings(unproven, NOW).get("audit-1")!.good], [0, 0]);

	// Control: conclusive audits still count as work of their auditor.
	const clean = rec({ slot: "audit-2", ranSlot: "audit-2", asked: "audit-2", runId: "IDU-clean", verdict: "clean" });
	const defective = rec({ slot: "audit-3", ranSlot: "audit-3", asked: "audit-3", runId: "IDU-def", verdict: "defects" });
	const standings = agentStandings([clean, defective], NOW);
	assert.deepEqual([standings.get("audit-2")!.runs, standings.get("audit-2")!.good], [1, 1]);
	assert.deepEqual([standings.get("audit-3")!.runs, standings.get("audit-3")!.good], [1, 1]);

	// Defects found in the auditor's own work, or a user correction against it, bring it back as bad work.
	const partial = rec({ slot: "audit-4", ranSlot: "audit-4", asked: "audit-4", runId: "IDU-p", verdict: "partial" });
	const found = rec({ at: at(25), slot: "audit-9", ranSlot: "audit-9", asked: "audit-9", runId: "IDU-found", wrote: false, changed: [], audited: "IDU-p", defects: 1 });
	const corrected = rec({ slot: "audit-5", ranSlot: "audit-5", asked: "audit-5", runId: "IDU-cor", verdict: "inconclusive", parent: "poda-terminal:t:5" });
	const correction: PodaDelegationRecord = { ...base, at: at(20), kind: "correction", parent: "poda-terminal:t:5", asked: "", slot: null, labels: ["corrected"] };
	const judged = agentStandings([partial, found, corrected, correction], NOW);
	assert.deepEqual([judged.get("audit-4")!.runs, judged.get("audit-4")!.good], [1, 0]);
	assert.deepEqual([judged.get("audit-5")!.runs, judged.get("audit-5")!.good], [1, 0]);
});

test("revision-7.3: a lone result event with result:'' is empty output, never the raw JSON", () => {
	const empty = extractSummaryOutcome('{"type":"result","subtype":"success","is_error":false,"result":"","stop_reason":"end_turn"}', "claude");
	assert.equal(empty.summary, "");
	assert.equal(empty.emptyOutput, true);
	assert.notEqual(empty.summary, '{"type":"result","subtype":"success","is_error":false,"result":"","stop_reason":"end_turn"}');

	// Controls: a real result still answers, and an earlier assistant message still counts before an empty result.
	const real = extractSummaryOutcome('{"type":"result","result":"Listo."}', "claude");
	assert.deepEqual([real.summary, real.emptyOutput], ["Listo.", false]);
	const withText = extractSummaryOutcome(
		[
			JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Lo dejé a medias" }] } }),
			JSON.stringify({ type: "result", result: "" }),
		].join("\n"),
		"claude",
	);
	assert.equal(withText.summary, "Lo dejé a medias");
	assert.equal(withText.emptyOutput, false);
});

test("revision-7.4: a bare finding followed by an empty or full stop is never clean; only explicit none before or after negates it", () => {
	for (const text of ["I found a high severity bug.\nNo problems found.", "Encontré un fallo grave.\nSin hallazgos."]) {
		assert.equal(saysClean(text), false, text);
		assert.notEqual(auditVerdict(text, true, "full"), "clean", text);
	}
	// Controls: real negations before or after stay clean.
	for (const text of [
		"No high severity bug found.\nNo problems found.",
		"0 high severity bugs.\nNo problems found.",
		"High severity bug: none.\nNo problems found.",
	]) {
		assert.equal(saysClean(text), true, text);
	}
});

test("revision-7.5: leaving a file out of the review, in English or Spanish with words in between, is not clean", () => {
	for (const text of [
		"I left b.ts out of the review.\nNo problems found.",
		"Dejé b.ts fuera de la revisión.\nSin hallazgos.",
	]) {
		assert.equal(saysClean(text), false, text);
		assert.notEqual(auditVerdict(text, true, "full"), "clean", text);
	}
	// Control: a sentence that says nothing was left out of the review remains clean.
	assert.equal(saysClean("Dejé listo b.ts.\nSin hallazgos."), true);
});

test("revision-7.6: apt with reservations, fit with reservations and approved with changes are not clean", () => {
	for (const text of [
		"APTO CON RESERVAS.\nSin hallazgos.",
		"fit with reservations.\nNo problems found.",
		"approved with changes.\nNo problems found.",
	]) {
		assert.equal(saysClean(text), false, text);
		assert.notEqual(auditVerdict(text, true, "full"), "clean", text);
	}
	// Controls: a plain positive verdict is clean; no apto is still not.
	assert.equal(saysClean("Apto para publicar.\nSin hallazgos."), true);
	assert.equal(saysClean("No apto para publicar.\nSin hallazgos."), false);
});

test("revision-7.7: verified needs its own content fingerprints from test or audit; without them it stays tested or audited", () => {
	// (a) A run without fileHashes cannot be verified by a passing test, but can remain tested.
	const noHashes = work("work-1", "IDU-nohash", { at: at(60), fileHashes: undefined });
	const pass = testRecord(50, true);
	const tested = runStages([noHashes, pass], { currentHashes: { "src/a.ts": "h1" } }).get("IDU-nohash")!;
	assert.equal(tested.verified, false);
	assert.equal(tested.stage, "tested");
	assert.equal(tested.label, "probado");
	// Control: with the run's own fingerprint the same test verifies it.
	const withHashes = work("work-2", "IDU-hash", { at: at(60) });
	const verified = runStages([withHashes, pass], { currentHashes: { "src/a.ts": "h1" } }).get("IDU-hash")!;
	assert.deepEqual([verified.verified, verified.label], [true, "verificado (probado)"]);
	assert.equal(testHashProves("h1", undefined), false);
	assert.equal(testHashProves("h1", "h1"), true);

	// (b) An audit without its own evidence.hashes does not verify: it leaves the work audited.
	const identified = work("work-3", "IDU-audit", { at: at(60) });
	const auditNoHashes = rec({
		at: at(40),
		slot: "audit-1",
		ranSlot: "audit-1",
		asked: "audit-1",
		runId: "IDU-audit-no-hashes",
		wrote: false,
		changed: [],
		clean: true,
		verdict: "clean",
		audited: "IDU-audit",
		reviewed: ["IDU-audit"],
		evidence: { files: ["src/a.ts"], coverage: "full" },
	});
	const audited = runStages([identified, auditNoHashes], { currentHashes: { "src/a.ts": "h1" } }).get("IDU-audit")!;
	assert.equal(audited.verified, false);
	assert.equal(audited.stage, "audited");
	assert.equal(audited.label, "auditado");
	// Control: an audit with its own current hash verifies.
	const auditWithHashes = rec({ ...auditNoHashes, runId: "IDU-audit-hashes", evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "h1" } } });
	const verifiedByAudit = runStages([identified, auditWithHashes], { currentHashes: { "src/a.ts": "h1" } }).get("IDU-audit")!;
	assert.deepEqual([verifiedByAudit.verified, verifiedByAudit.label], [true, "verificado (auditado)"]);
});

test("revision-7.8: a failure on the content now in place stays in force through intermediate edits and only the same covering test clears it", () => {
	const run = work("work-1", "IDU-fail", { at: at(60) });
	const fail = testRecord(50, false);
	const edit: PodaDelegationRecord = { ...base, at: at(45), kind: "direct", parent, asked: "", slot: null, direct: "edit", file: "src/a.ts", changed: ["src/a.ts"], ok: true };
	const otherPass = testRecord(40, true, { testName: "test:unit" });
	const hashes = { "src/a.ts": "h1" };
	const stillFailed = runStages([run, fail, edit, otherPass], { currentHashes: hashes }).get("IDU-fail")!;
	assert.equal(stillFailed.verified, false);
	assert.match(stillFailed.label, /prueba fallida/);
	// Control: a later pass of the same test covering the same content clears it.
	const cleared = runStages([run, fail, edit, otherPass, testRecord(30, true)], { currentHashes: hashes }).get("IDU-fail")!;
	assert.equal(cleared.verified, true);

	// A run that left no fingerprints: its failed test does not vanish, and the same test passing takes it away without verifying it.
	const unprinted = work("work-1", "IDU-unprinted", { at: at(60), fileHashes: undefined });
	assert.match(runStages([unprinted, fail]).get("IDU-unprinted")!.label, /prueba fallida/);
	const after = runStages([unprinted, fail, testRecord(30, true)]).get("IDU-unprinted")!;
	assert.deepEqual([after.verified, after.label], [false, "probado"]);
});

test("revision-7.9: an unintelligible text scope covers nothing as a pass and is broad as a failure; script name alone is still whole project", () => {
	const event = (minutes: number, ok: boolean, scope: string, revision: Record<string, string> = { "src/a.ts": "h1" }): { type: string; at: string; data: Record<string, unknown> } => ({
		type: "test",
		at: at(minutes),
		data: { result: { ok, name: "test", at: at(minutes), scope, revision } },
	});
	for (const scope of ["test --filter parser", "test parser"]) {
		const [check] = testChecksOf([], [event(50, true, scope)]);
		assert.equal(testScopeCovers(check!.scope, "src/a.ts"), false, scope);
		assert.equal(testScopeIncludes(check!.scope, ["src/a.ts"]), false, scope);
	}
	const wholeProject = testChecksOf([], [
		{ type: "test", at: at(50), data: { result: { ok: true, name: "test", at: at(50), scope: "test", revision: {} } } },
		{ type: "test", at: at(49), data: { result: { ok: true, name: "test:unit", at: at(49), scope: "test:unit", revision: {} } } },
	]);
	assert.equal(wholeProject.every((check) => check.scope.length === 0 && testScopeCovers(check.scope, "src/a.ts")), true);

	const run = work("work-1", "IDU-scope", { at: at(60) });
	const passUnknown = runStages([run], { events: [event(50, true, "test --filter parser")], currentHashes: { "src/a.ts": "h1" } }).get("IDU-scope")!;
	assert.equal(passUnknown.verified, false, "a scope it does not understand proves nothing");
	assert.equal(passUnknown.stage, "finished");

	const failUnknown = runStages([run], { events: [event(50, false, "test parser")], currentHashes: { "src/a.ts": "h1" } }).get("IDU-scope")!;
	assert.match(failUnknown.label, /prueba fallida/, "an unknown failure is broad and blocks");
	const narrowPassAfterUnknownFail = runStages([run], {
		events: [event(50, false, "test parser"), event(40, true, "test src/a.ts")],
		currentHashes: { "src/a.ts": "h1" },
	}).get("IDU-scope")!;
	assert.equal(narrowPassAfterUnknownFail.verified, false, "a narrow pass does not clear a broad failure");
});

test("revision-7.10: the same unattributed defect seen in two audits counts once; records without defectKeys keep counting as today", () => {
	const audit = (minutes: number, fields: Partial<PodaDelegationRecord>): PodaDelegationRecord =>
		rec({ at: at(minutes), slot: "audit-1", ranSlot: "audit-1", asked: "audit-1", runId: `IDU-a-${minutes}`, wrote: false, changed: [], verdict: "defects", ...fields });
	const repeated = [audit(50, { unattributed: 1, defectKeys: ["same-key"] }), audit(40, { unattributed: 1, defectKeys: ["same-key"] })];
	assert.match(flat(learningSummary(repeated, NOW)), /encontraron 1 problemas/);
	assert.match(flat(resultsSummary(repeated, [], NOW, BOOK)), /1 problema encontrado/);

	// Control: two different keys are two problems.
	const different = [audit(50, { unattributed: 1, defectKeys: ["k1"] }), audit(40, { unattributed: 1, defectKeys: ["k2"] })];
	assert.match(flat(learningSummary(different, NOW)), /encontraron 2 problemas/);
	assert.match(flat(resultsSummary(different, [], NOW, BOOK)), /2 problemas encontrados/);

	// Control: records without defectKeys are counted as today, even when their counts match.
	const noKeys = [audit(50, { unattributed: 1 }), audit(40, { unattributed: 1 })];
	assert.match(flat(learningSummary(noKeys, NOW)), /encontraron 2 problemas/);
	assert.match(flat(resultsSummary(noKeys, [], NOW, BOOK)), /2 problemas encontrados/);
});

/** An audit that found nothing, of a run and its one file. */
function cleanAudit(minutes: number, run: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return rec({ at: at(minutes), slot: "audit-1", ranSlot: "audit-1", asked: "audit-1", runId: `IDU-audit-${minutes}`, clean: true, verdict: "clean", audited: run, reviewed: [run], evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "h1" } }, ...fields });
}

test("revision-7.12: an audit verifies only what the fingerprints of both sides prove; otherwise the work stays audited", () => {
	const now = { currentHashes: { "src/a.ts": "h1" } };
	const stage = (history: readonly PodaDelegationRecord[]): readonly [boolean, string] => {
		const info = runStages(history, now).get("IDU-w")!;
		return [info.verified, info.stage];
	};
	const writer = work("work-1", "IDU-w", { at: at(60) });
	assert.deepEqual(stage([writer, cleanAudit(40, "IDU-w")]), [true, "verified"]);
	// The one that wrote left no fingerprints: nobody knows whether the audit read its work.
	assert.deepEqual(stage([work("work-1", "IDU-w", { at: at(60), fileHashes: undefined }), cleanAudit(40, "IDU-w")]), [false, "audited"]);
	// The audit does not say what it read.
	assert.deepEqual(stage([writer, cleanAudit(40, "IDU-w", { evidence: undefined })]), [false, "audited"]);
	// One read another content and the other does not say which: together they do not prove it either.
	const other = cleanAudit(40, "IDU-w", { evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "h0" } } });
	const silent = cleanAudit(30, "IDU-w", { evidence: { files: ["src/a.ts"], coverage: "full" } });
	assert.equal(stage([writer, other, silent])[0], false);
	// Of another project.
	assert.deepEqual(stage([work("work-1", "IDU-w", { at: at(60), project: "uno" }), cleanAudit(40, "IDU-w", { project: "dos" })]), [false, "finished"]);
	assert.equal(testHashProves("unknown", "unknown"), false);
});

test("revision-7.13: a failure only depends on the files it ran, and an unreadable fingerprint does not erase it", () => {
	const run = work("work-1", "IDU-two", { at: at(60), changed: ["src/a.ts", "src/b.ts"], fileHashes: { "src/a.ts": "h1", "src/b.ts": "b1" } });
	const fail = testRecord(50, false, { testRevision: { "src/a.ts": "h1", "src/b.ts": "b1" } });
	const changedB = { currentHashes: { "src/a.ts": "h1", "src/b.ts": "b2" } };
	assert.match(runStages([run, fail], changedB).get("IDU-two")!.label, /prueba fallida/);
	// Control: with its own file changed it is of another content.
	assert.doesNotMatch(runStages([run, fail], { currentHashes: { "src/a.ts": "h2", "src/b.ts": "b1" } }).get("IDU-two")!.label, /prueba fallida/);
	const unread = testRecord(50, false, { testRevision: { "src/a.ts": "unknown" } });
	assert.match(runStages([run, unread]).get("IDU-two")!.label, /prueba fallida/);
});

test("revision-7.14: an empty list of files does not hide a scope that was not understood", () => {
	const event = (scope: string, files: readonly string[]) => ({ type: "test", at: at(50), data: { result: { ok: true, name: "test", at: at(50), scope, files, revision: { "src/a.ts": "h1" } } } });
	assert.equal(testScopeCovers(testChecksOf([], [event("test --filter parser", [])])[0]!.scope, "src/a.ts"), false);
	assert.deepEqual(testChecksOf([], [event("test", [])])[0]!.scope, []);
	assert.deepEqual(testChecksOf([], [event("test src/a.ts", ["src/a.ts"])])[0]!.scope, ["src/a.ts"]);
});

test("revision-7.15: a verdict against, on a condition or of a review that did not end is inconclusive", () => {
	for (const verdict of ["NO APTA", "NO APROBADO", "No está lista. No es aceptable", "APTO CON CAMBIOS", "Aprobada, pero con dudas", "Approved if the tests pass", "Not yet approved", "Revisión incompleta", "La auditoría queda a medias", "Partial review", "Veredicto: parcial"]) {
		for (const text of [`${verdict}\nSin hallazgos.`, `No problems found.\n${verdict}`]) assert.equal(auditVerdict(text, true, "full"), "inconclusive", text);
	}
	for (const verdict of ["APTO", "Apta para publicar", "Aprobado sin reservas", "Approved", "Revisión completa"]) assert.equal(auditVerdict(`${verdict}\nSin hallazgos.`, true, "full"), "clean", verdict);
});

test("revision-7.16: an empty result after the lines of the laboratory is empty too", () => {
	const out = extractSummaryOutcome('[lab] hello\n{"type":"result","result":""}', "claude");
	assert.deepEqual([out.summary, out.emptyOutput], ["", true]);
	assert.equal(extractSummaryOutcome('[lab] hello\n{"type":"result","result":"Listo."}', "claude").summary, "Listo.");
	for (const raw of ['[lab] hello\n\n{"type":"result","result":""}', '[lab] hello\n  {"type":"result","result":""}']) assert.deepEqual([extractSummaryOutcome(raw, "claude").summary, extractSummaryOutcome(raw, "claude").emptyOutput], ["", true], raw);
});

test("revision-7.17: an audit that did not conclude is not clean, however it says so", () => {
	for (const verdict of ["Veredicto: no concluyente", "NO ESTÁ LISTO", "Auditoría no terminada", "Review is not complete", "Inconclusive audit", "Approved only if tests pass", "No he terminado la revisión", "This isn't ready", "No puedo aprobarlo", "**APTO** con reservas", "Approved (once the tests pass)", "Verdict: pending", "Veredicto final: pendiente", "Sin veredicto", "No se completó la auditoría", "Auditoría sin finalizar", "Review could not be completed", "No se completó la auditoría por errores del entorno", "La revisión, por falta de tiempo, no llegó al final", "The audit never ended", "Falta cerrar la revisión", "La auditoría se interrumpió", "Audit aborted", "Me quedé sin tiempo", "I ran out of context", "Only half of the files were reviewed", "Solo revisé la mitad", "Revisé 3 de 7 archivos", "Verdict: fail", "No recomiendo publicar", "Necesito más información para concluir", "No tengo evidencia suficiente", "I cannot confirm this is correct", "Preliminary review", "Requiere cambios", "Changes requested", "Se interrumpió la auditoría", "Se canceló la revisión", "La auditoría se detuvo", "Auditoría suspendida", "La revisión se congeló", "The audit was halted", "Revisé 3/7 archivos", "Revisé tres de siete archivos", "Revisé el 40 % del código", "No doy el visto bueno", "No puedo dar el visto bueno", "Desaconsejo publicar", "No publicar todavía", "No estoy seguro de que sea correcto", "No estoy seguro de que no haya errores", "No tengo certeza de que sea correcto", "Do not merge", "I would not merge this", "I'm not convinced", "Tengo dudas", "No funciona", "Se agotó el tiempo", "The review hit the token limit", "Quedan archivos por leer", "Skimmed the diff", "Rechazo el cambio", "I have concerns", "No me convence", "This is wrong", "Habría que corregirlo antes de publicar", "Low confidence"]) {
		for (const text of [`${verdict}\nSin hallazgos.`, `No problems found.\n${verdict}`]) assert.ok(["inconclusive", "blocked"].includes(auditVerdict(text, true, "full") ?? ""), text);
	}
	for (const verdict of ["El bloqueo se libera al terminar", "He revisado los dos archivos y ejecutado las pruebas", "The function returns false when the file does not exist", "El fallo anterior ya no se reproduce", "El cambio es correcto y está cubierto por pruebas", "Se ha comprobado que no quedan referencias", "Revisión completa sin incidencias", "La auditoría terminó sin incidencias", "Auditoría completa. No se requieren cambios", "Review complete. No changes required", "Auditoría completa. El servidor solo permite 3 intentos", "Auditoría completa. La función solo devuelve 1 resultado", "Revisión completa. El parser acepta 3 de 7 archivos de prueba, tal como exige el contrato", "No encontré errores en src/a.ts", "I did not find any problem", "No tengo dudas", "Revisé siete de siete archivos", "Revisión del código modificado", "Revisé 7 de 7 archivos", "I reviewed every changed file and ran the tests", "La auditoría cubre todos los archivos y las pruebas pasan", "La revisión confirma que el error no se repite", "Review: the lock is not removed while its owner lives", "El código no guarda el permiso si falla la escritura", "No recomiendo más cambios", "Approved with no findings", "La auditoría no encontró defectos", "Veredicto: APTO", "Listo para publicar", "Ready to merge", "Auditoría terminada", "The review is complete", "No public API was touched", "Auditoría de solo lectura, no modifiqué archivos", "La revisión terminó sin errores", "Veredicto: aprobado sin reservas", "Verdict: no critical, high, or medium issues", "This review found nothing to change and did not touch any file", "La auditoría no detectó nada grave"]) assert.equal(auditVerdict(`${verdict}\nSin hallazgos.`, true, "full"), "clean", verdict);
});

test("revision-7.23: a clean verdict at the end of a paragraph counts, and what the paragraph says against it too", () => {
	for (const text of [
		"Revisión terminada. Seguí el flujo desde la entrada hasta la escritura en disco. No encontré problemas.",
		"Revisé todo el cambio. El validador descarta las claves vacías y conserva el orden. Sin hallazgos.",
		"Revisé el diff completo. Las pruebas de regresión pasan. No hay incidencias.",
		"La auditoría ha terminado. Confirmé que el servicio se recupera tras un fallo de red. Sin hallazgos.",
		"I reviewed the entire diff. The new guard handles empty input correctly. No findings.",
		"I finished reviewing the migration. Existing rows keep their original IDs. I found no problems.",
		"I went through all the changes. The cache is cleared on logout. I didn't find any issues.",
	]) assert.equal(auditVerdict(text, true, "full"), "clean", text);
	for (const doubt of ["Solo alcancé a revisar el primer módulo.", "El proceso terminó antes de completar la auditoría.", "Me opongo a aprobar esta entrega.", "No lo publicaría en producción.", "La auditoría se cerró antes de tiempo.", "Review ended early.", "I reviewed only one file.", "Tuve que parar a mitad de camino.", "Es una primera pasada rápida.", "El entorno no me dejó ejecutar nada.", "Hay algo que no me cuadra.", "Necesita otra revisión.", "I had to stop halfway.", "I only looked at the diff.", "This needs a second look.", "I would hold this back.", "Something feels off in the retry logic."]) {
		for (const text of [`Sin hallazgos. ${doubt}`, `${doubt} Sin hallazgos.`, `${doubt}\nSin hallazgos.`]) assert.equal(auditVerdict(text, true, "full"), "inconclusive", text);
	}
	// The path of a finding is the same as before, however its separators are written.
	assert.deepEqual(defectsSeen("- High: falla en C:\\work\\src\\Foo.ts:3-4\n- High: falla en /home/me/src/A.ts\n- High: falla en ./src/a.ts").cited, ["work/src/foo.ts", "home/me/src/a.ts", "src/a.ts"]);
});

test("revision-7.24: without the line of PODA at its end no audit is clean, whatever its words mean", () => {
	for (const doubt of [
		"Lo dejé antes de llegar a las pruebas.", "Me quedé en el segundo archivo.", "Esta entrega todavía está verde.", "Mejor esperar.", "Yo esperaría a tener más pruebas.", "Doy un aprobado provisional.", "Conviene que lo mire otra persona.",
		"Los cambios de red quedaron fuera de la revisión.", "No puedo opinar sobre la migración.", "El agente se detuvo por el límite.", "I ran into an error and gave up.", "I sampled a few files.", "Someone else should confirm it.", "I am guessing about the migration.",
		"The remaining files were too large.", "My session was cut.", "Wait for a second opinion.", "It might break older clients.", "I skipped the generated files.", "I reviewed what I could.",
	]) for (const text of [`Sin hallazgos. ${doubt}`, `${doubt}\nNo problems found.`, `${AUDIT_COMPLETE}\n${doubt}`, `${AUDIT_COMPLETE} ${doubt}`]) assert.equal(verdictAlone(text, true, "full"), "inconclusive", text);
	for (const text of [AUDIT_COMPLETE, `**${AUDIT_COMPLETE}**\n`, `Leí los dos archivos y seguí cada llamada.\r\n\r\n${AUDIT_COMPLETE}\r\n`, `No problems found.\n\n_${AUDIT_COMPLETE}_`]) {
		assert.equal(verdictAlone(text, true, "full"), "clean", text);
		assert.equal(verdictAlone(text, true, "partial"), "partial", text);
		assert.equal(verdictAlone(text, false, "full"), "inconclusive", text);
	}
	// Named inside a sentence or quoted it is not said, and a finding is still one.
	for (const text of [`The line you ask for is this one:\n> ${AUDIT_COMPLETE}`, `- ${AUDIT_COMPLETE}`, `\`${AUDIT_COMPLETE}\``, `Example:\n\n    ${AUDIT_COMPLETE}`, `Example:\n\n\t${AUDIT_COMPLETE}`, `Example:\n\`\`\`\n${AUDIT_COMPLETE}`, `Example:\n\`\`\`\n${AUDIT_COMPLETE}\n\`\`\``, `I cannot write "${AUDIT_COMPLETE}"`, `Do not take this as: ${AUDIT_COMPLETE}`, "Audit complete.", "No problems found.", `------------${AUDIT_COMPLETE}`, `**${AUDIT_COMPLETE}`, `${AUDIT_COMPLETE.padEnd(200)}No other issues found.`, AUDIT_COMPLETE.slice(0, -1), `${AUDIT_COMPLETE}..`, AUDIT_COMPLETE.toUpperCase()]) assert.equal(verdictAlone(text, true, "full"), "inconclusive", text);
	assert.equal(verdictAlone(`- High: src/a.ts:3 loses the key\n${AUDIT_COMPLETE}`, true, "full"), "defects");
});

test("revision-7.22: a long report is judged in a reasonable time", () => {
	for (const piece of ["!", ".", ". ","7", "a", " ", "a/", "a.", "review ", "no ", "revisé ", "se ", "3 de ", "la auditoría ", "-", "i "]) {
		const started = performance.now();
		auditVerdict(`Sin hallazgos.\n${piece.repeat(Math.ceil(100_000 / piece.length))}x`, true, "full");
		const took = performance.now() - started;
		assert.ok(took < 3_000, `${JSON.stringify(piece)}: ${Math.round(took)} ms`);
	}
});

test("revision-7.18: a test of the whole project clears a failure only when it could read every file that the failure saw", () => {
	const run = work("work-1", "IDU-whole", { at: at(60) });
	const fail = testRecord(50, false, { testScope: [], testRevision: { "src/a.ts": "h1", "src/b.ts": "b2" } });
	const pass = (b: string | undefined): PodaDelegationRecord => testRecord(40, true, { testScope: [], testRevision: { "src/a.ts": "h1", ...(b ? { "src/b.ts": b } : {}) } });
	for (const seen of ["unknown", "70000000:abc:truncated64m", undefined]) {
		const info = runStages([run, fail, pass(seen)]).get("IDU-whole")!;
		assert.equal(info.verified, false, String(seen));
		assert.match(info.label, /prueba fallida/, String(seen));
	}
	assert.equal(runStages([run, fail, pass("b3")]).get("IDU-whole")!.verified, true);
});

test("revision-7.19: a fingerprint of only the start of a big file proves nothing, and does not erase its failure", () => {
	const big = "67108865:3b6a07d0d404fab4:truncated64m";
	assert.equal(testHashProves(big, big), false);
	const run = work("work-1", "IDU-big", { at: at(60), fileHashes: { "src/a.ts": big } });
	const tested = runStages([run, testRecord(50, true, { testRevision: { "src/a.ts": big } })]).get("IDU-big")!;
	assert.deepEqual([tested.verified, tested.stage], [false, "tested"]);
	const audited = runStages([run, cleanAudit(40, "IDU-big", { evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": big } } })]).get("IDU-big")!;
	assert.deepEqual([audited.verified, audited.stage], [false, "audited"]);
	const failed = [run, testRecord(50, false, { testRevision: { "src/a.ts": big } })];
	assert.match(runStages(failed).get("IDU-big")!.label, /prueba fallida/);
	assert.match(runStages(failed, { currentHashes: { "src/a.ts": big } }).get("IDU-big")!.label, /prueba fallida/);
});

test("revision-7.20: the list of tasks and the stages of a run say the same of a failure of another script", () => {
	const history = (name: string): PodaDelegationRecord[] => [work("work-1", "IDU-view", { at: at(60) }), testRecord(50, false, { testName: "test:e2e" }), testRecord(40, true, { testName: name })];
	assert.equal(recentTasks(history("test:unit"))[0]!.evidence, "tests_failed");
	assert.match(runStages(history("test:unit")).get("IDU-view")!.label, /prueba fallida/);
	assert.equal(recentTasks(history("test:e2e"))[0]!.evidence, "tested");
	assert.equal(runStages(history("test:e2e")).get("IDU-view")!.verified, true);
	// Failed as a whole: the one that passes has to have been able to read what the failure saw, in both.
	const whole = (b: string): PodaDelegationRecord[] => [work("work-1", "IDU-view", { at: at(60) }), testRecord(50, false, { testScope: [], testRevision: { "src/a.ts": "h1", "src/b.ts": "b1" } }), testRecord(40, true, { testScope: [], testRevision: { "src/a.ts": "h1", "src/b.ts": b } })];
	assert.equal(recentTasks(whole("unknown"))[0]!.evidence, "tests_failed");
	assert.equal(recentTasks(whole("b2"))[0]!.evidence, "tested");
	// One that read another content than the one left proves nothing.
	assert.equal(recentTasks([work("work-1", "IDU-view", { at: at(60) }), testRecord(40, true, { testRevision: { "src/a.ts": "h0" } })])[0]!.evidence, "unverified");
});

test("revision-7.21: nobody audits their own work, and an audit recorded as inconclusive is not clean although it says so", () => {
	const writer = work("audit-1", "IDU-own", { at: at(60) });
	assert.equal(runStages([writer, cleanAudit(40, "IDU-own")]).get("IDU-own")!.stage, "finished");
	const other = work("work-1", "IDU-inc", { at: at(60) });
	assert.equal(runStages([other, cleanAudit(40, "IDU-inc", { verdict: "inconclusive" })]).get("IDU-inc")!.stage, "finished");
});

test("revision-7.11: one null token part with the other at zero is unknown spend, while a positive known part still sums", () => {
	assert.equal(spentBy({ tokens: { input: null, output: 0 } }), null);
	assert.equal(spentBy({ tokens: { input: 0, output: null } }), null);
	assert.equal(spentBy({ tokens: { input: null, output: 50 } }), 50);
	assert.equal(spentBy({ tokens: { input: 0, output: 0 } }), 0);
	assert.equal(spentBy({ tokens: { input: null, output: null } }), null);

	const unknown = [50, 40, 30].map((minutes, index) => rec({ at: at(minutes), slot: "work-1", ranSlot: "work-1", asked: "work-1", runId: `IDU-unk-${index}`, tokens: { input: null, output: 0 } }));
	const unknownText = flat(resultsSummary(unknown, [], NOW, BOOK));
	assert.match(unknownText, /Eficiencia pocos datos · 3 terminados sin gasto conocido/);
	assert.doesNotMatch(unknownText, /0 tokens por trabajo/);

	// Control: {input:null, output:50} sums 50 per run.
	const partialKnown = [50, 40, 30].map((minutes, index) => rec({ at: at(minutes), slot: "work-1", ranSlot: "work-1", asked: "work-1", runId: `IDU-part-${index}`, tokens: { input: null, output: 50 } }));
	assert.match(flat(resultsSummary(partialKnown, [], NOW, BOOK)), /Eficiencia 50 tokens por trabajo terminado/);
});
