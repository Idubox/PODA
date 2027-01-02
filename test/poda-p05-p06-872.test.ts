import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { attributeDefects, countDefects, defectsByRun, runStages } from "../src/poda/terminal/learning.js";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const parent = "poda-terminal:t:1";
const base = { v: 1 as const, words: [], needHash: "h", files: 0, labels: [] };

function run(slot: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord & { readonly runId: string } {
	return { ...base, at: at(30), kind: "run", parent, asked: slot, slot, ranSlot: slot, runId: `IDU-${slot}`, harness: "opencode", model: "m", ok: true, outcome: "finished", durationMs: 1000, wrote: true, changed: ["src/a.ts"], ...fields } as PodaDelegationRecord & { readonly runId: string };
}

test("P05: a 'Correcto' verdict is not a defect, while 'Defecto alto' is; one defect in two rounds counts once", () => {
	const text = [
		"1. **Correcto.** — `src/a.ts:1` quedó bien.",
		"2. **Defecto alto.** — `src/a.ts:2` falla el límite.",
		"3. **Defecto medio.** — `src/b.ts:3` falta prueba.",
	].join("\n");
	assert.equal(countDefects(text), 2);
	assert.equal(countDefects("1. **Correcto.** — todo bien.\n2. **Correcto.** — otra cosa."), 0);
	const work = run("work-1");
	const audit1 = run("audit-1", { at: at(20), wrote: false, changed: [], attributedDefectKeys: { [work.runId]: ["k1", "k2"] }, attributed: { [work.runId]: 2 }, defectKeys: ["k1", "k2"], defects: 2 });
	const audit2 = run("audit-2", { at: at(10), wrote: false, changed: [], attributedDefectKeys: { [work.runId]: ["k2", "k3"] }, attributed: { [work.runId]: 2 }, defectKeys: ["k2", "k3"], defects: 2 });
	assert.equal(defectsByRun([work, audit1, audit2]).get(work.runId), 3, "k1, k2 and k3 once each; k2 repeated once");
});

test("P05: authorship only by proof among audited runs; several or orchestrator is unattributed or 'orquestador'", () => {
	const one = run("work-1", { at: at(40), runId: "IDU-one", changed: ["src/a.ts"] });
	const other = run("work-2", { at: at(40), runId: "IDU-other", slot: "work-2", ranSlot: "work-2", changed: ["src/b.ts"] });
	const shared = run("work-3", { at: at(40), runId: "IDU-shared", slot: "work-3", ranSlot: "work-3", changed: ["src/a.ts"] });
	const direct: PodaDelegationRecord = { ...base, at: at(35), kind: "direct", parent, asked: "", slot: null, direct: "edit", file: "src/c.ts", changed: ["src/c.ts"], wrote: true, ok: true };
	const history = [one, other, shared, direct];
	const lines = ["- **Defecto alto.** — `src/a.ts:2` falla", "- **Defecto alto.** — `src/b.ts:2` falla", "- **Defecto alto.** — `src/c.ts:2` falta"].join("\n");
	const onlyOne = attributeDefects([one, other, direct], parent, NOW, "audita", lines, false, ["src/a.ts", "src/c.ts"]);
	assert.deepEqual(onlyOne.attributed, { "IDU-one": 1 }, "a.ts only one audited run touched it; b.ts is not audited; c.ts only orchestrator");
	assert.equal(onlyOne.orchestrator, 1);
	assert.equal(onlyOne.unattributed, 1);
	const ambiguous = attributeDefects(history, parent, NOW, "audita", "- **Defecto alto.** — `src/a.ts:2` falla", false, ["src/a.ts", "src/b.ts", "src/c.ts"]);
	assert.deepEqual([ambiguous.attributed, ambiguous.unattributed], [{}, 1], "two audited runs touched a.ts");
	const named = attributeDefects([one, other, direct], parent, NOW, "revisa IDU-other", "- **Defecto alto.** — `src/b.ts:2` falla", false, ["src/a.ts", "src/b.ts", "src/c.ts"]);
	assert.deepEqual(named.attributed, { "IDU-other": 1 }, "the request names the runId");
	const directSame: PodaDelegationRecord = { ...direct, file: "src/a.ts", changed: ["src/a.ts"] };
	const both = attributeDefects([one, directSame], parent, NOW, "audita", "- **Defecto alto.** — `src/a.ts:2` falla", false, ["src/a.ts"]);
	assert.deepEqual([both.attributed, both.orchestrator, both.unattributed], [{}, 0, 1]);
});

test("P05: an audit is linked to the runs and file fingerprints it really received, and repeated findings are tracked", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-p05-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
	git("init", "-q");
	writeFileSync(join(dir, "a.ts"), "const a = 1;\n");
	git("add", "-A");
	git("commit", "--no-verify", "-q", "-m", "base");
	let answer = "- **Defecto alto.** — `a.ts:1` falla\n";
	const logDir = mkdtempSync(join(tmpdir(), "poda-p05-log-"));
	t.after(() => rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const logPath = join(logDir, "work.jsonl");
	writeFileSync(
		logPath,
		[
			JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "a.ts" } }] } }),
			JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "e1", is_error: false, content: "ok" }] } }),
		].join("\n") + "\n",
	);
	const records: PodaDelegationRecord[] = [];
	const port: PodaAgentPort = {
		list: () => [
			{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true },
			{ slot: "audit-1", harness: "codex", model: "m", effort: null, role: "Auditoría", canWrite: false },
		],
		send: ({ slot }): ReturnType<PodaAgentPort["send"]> => {
			if (slot === "work-1") writeFileSync(join(dir, "a.ts"), "const a = 2;\n");
			const reply: PodaAgentReply = { ok: true, text: slot === "audit-1" ? answer : "hecho", slot, harness: slot === "audit-1" ? "codex" : "opencode", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: `IDU-p05-${records.length + 1}`, ...(slot === "work-1" ? { logPath } : {}) };
			return { cancel: () => {}, done: Promise.resolve(reply) };
		},
	};
	const options: DelegateToolOptions = { port, workingDir: dir, clean: false, parent, ledger: { record: (entry) => void records.push(entry), history: () => records } };
	await callDelegateTool({ need: "cambia a", agent: "work-1" }, options);
	const work = records.find((record) => record.kind === "run")!;
	const runId = work.runId!;
	await callDelegateTool({ need: `audita los cambios de ${runId}`, agent: "audit-1" }, options);
	const first = records.filter((record) => record.kind === "run").at(-1)!;
	assert.deepEqual(first.reviewed, [runId]);
	assert.deepEqual(first.evidence?.files, ["a.ts"]);
	assert.equal(first.evidence?.coverage, "full");
	assert.ok(first.evidence?.hashes?.["a.ts"], "the audit keeps the file fingerprint it received");
	assert.deepEqual(first.attributed, { [runId]: 1 });
	await callDelegateTool({ need: `audita otra vez los cambios de ${runId}`, agent: "audit-1" }, options);
	const second = records.filter((record) => record.kind === "run").at(-1)!;
	assert.equal(second.findings?.new, 0);
	assert.equal(second.findings?.repeated, 1);
	assert.equal(defectsByRun(records).get(runId), 1, "same defect in two rounds counts once");
});

const FE_WORK = { state: "changed_attributed" as const, complete: true, attributed: ["src/a.ts", "test/a.test.ts"], blocksVerification: false, treeDigest: "tree-p06" };
const FE_AUDIT = { state: "unchanged" as const, complete: true, blocksVerification: false, treeDigest: "tree-p06" };

test("P06: terminado → probado → auditado → verificado, partial and stale evidence never verify", () => {
	const baseRun = run("work-1", { at: at(50), runId: "IDU-stage", changed: ["src/a.ts", "test/a.test.ts"], fileHashes: { "src/a.ts": "h1", "test/a.test.ts": "h2" }, fileEvidence: FE_WORK });
	const rev = { "src/a.ts": "h1", "test/a.test.ts": "h2" };
	const nowOk = { currentHashes: rev, currentTreeDigest: "tree-p06" };
	// Terminado only.
	assert.equal(runStages([baseRun]).get("IDU-stage")!.label, "terminado");
	// Partial test: only test file covered.
	const partialTest = run("direct", { at: at(45), kind: "direct", direct: "test", ok: true, testName: "test", testScope: ["test/a.test.ts"], testRevision: rev, testTreeDigest: "tree-p06", testEvidenceComplete: true });
	const partial = runStages([baseRun, partialTest], nowOk).get("IDU-stage")!;
	assert.equal(partial.stage, "tested");
	assert.equal(partial.label, "probado (parcial, 1 de 2)");
	assert.equal(partial.verified, false);
	// Full test current: verified (probado). Without a revision fingerprint it proves nothing.
	const noRevision = run("direct", { at: at(44), kind: "direct", direct: "test", ok: true, testName: "test", testScope: [], testTreeDigest: "tree-p06", testEvidenceComplete: true });
	assert.equal(runStages([baseRun, noRevision], nowOk).get("IDU-stage")!.stage, "finished");
	const fullTest = run("direct", { at: at(44), kind: "direct", direct: "test", ok: true, testName: "test", testScope: [], testRevision: rev, testTreeDigest: "tree-p06", testEvidenceComplete: true });
	const tested = runStages([baseRun, fullTest], nowOk).get("IDU-stage")!;
	assert.equal(tested.stage, "verified");
	assert.equal(tested.verified, true);
	// A style check, a test on another content, one of another project, or a run that changed nothing: none verifies.
	assert.equal(runStages([baseRun, { ...fullTest, testName: "lint" }], nowOk).get("IDU-stage")!.stage, "finished");
	assert.equal(runStages([baseRun, { ...fullTest, testRevision: { ...rev, "src/a.ts": "other" } }], nowOk).get("IDU-stage")!.verified, false);
	assert.equal(runStages([{ ...baseRun, project: "one" }, { ...fullTest, project: "two" }], { ...nowOk, project: "one" }).get("IDU-stage")!.stage, "finished");
	assert.equal(runStages([{ ...baseRun, project: "one" }, { ...fullTest, project: "one" }], { ...nowOk, project: "one" }).get("IDU-stage")!.verified, true);
	assert.equal(runStages([{ ...baseRun, changed: [] }, fullTest], nowOk).get("IDU-stage")!.verified, false);
	// An older legacy record without fileEvidence stays "(regla anterior)" and never gains new-rule `verified` (B19).
	const legacyRun = run("work-1", { at: at(50), runId: "IDU-legacy", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" } });
	const legacyAudit = run("audit-1", { at: at(40), wrote: false, changed: [], clean: true, verdict: "clean", reviewed: ["IDU-legacy"], evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "h1" } } });
	const legacyStage = runStages([legacyRun, legacyAudit], { currentHashes: { "src/a.ts": "h1" } }).get("IDU-legacy")!;
	assert.equal(legacyStage.verified, false);
	assert.equal(legacyStage.legacyVerified, true);
	assert.match(legacyStage.label, /\(regla anterior\)/);
	// Audit covering all changes and current: audited and verified.
	const audit = run("audit-1", { at: at(40), wrote: false, changed: [], clean: true, verdict: "clean", reviewed: ["IDU-stage"], fileEvidence: FE_AUDIT, evidence: { files: ["src/a.ts", "test/a.test.ts"], coverage: "full", hashes: rev, treeDigest: "tree-p06" } });
	const audited = runStages([baseRun, audit], nowOk).get("IDU-stage")!;
	assert.equal(audited.verified, true);
	assert.equal(audited.label, "verificado (auditado)");
	// Content changes afterwards: evidence expires and names the stale file.
	const staleHashes = { "src/a.ts": "CHANGED", "test/a.test.ts": "h2" };
	const stale = runStages([baseRun, audit], { currentHashes: staleHashes, currentTreeDigest: "tree-drifted" }).get("IDU-stage")!;
	assert.equal(stale.verified, false);
	assert.match(stale.label, /^auditado \(evidencia caducada: src\/a\.ts\)$/);
	assert.deepEqual(stale.expired, ["src/a.ts"]);
	// Partial, inconclusive, blocked or incomplete diff never verify.
	const { clean: _clean, ...auditNoClean } = audit;
	const badCases: PodaDelegationRecord[] = [
		{ ...audit, evidence: { files: ["src/a.ts"], coverage: "partial" as const, hashes: { "src/a.ts": "h1" }, treeDigest: "tree-p06" }, reviewed: ["IDU-stage"] },
		{ ...auditNoClean, verdict: "inconclusive" as const },
		{ ...auditNoClean, verdict: "blocked" as const },
	];
	for (const bad of badCases) assert.equal(runStages([baseRun, bad], nowOk).get("IDU-stage")!.verified, false);
	// Large diff split in two clean audits on the SAME treeDigest reconciles coverage (B1).
	const auditA = { ...audit, at: at(39), evidence: { files: ["src/a.ts"], coverage: "full" as const, hashes: { "src/a.ts": "h1" }, treeDigest: "tree-p06" } };
	const auditB = { ...audit, at: at(38), evidence: { files: ["test/a.test.ts"], coverage: "full" as const, hashes: { "test/a.test.ts": "h2" }, treeDigest: "tree-p06" } };
	const splitPartial = runStages([baseRun, auditA], nowOk).get("IDU-stage")!;
	assert.equal(splitPartial.verified, false);
	assert.match(splitPartial.label, /auditoría parcial, 1 de 2/);
	assert.deepEqual(splitPartial.missing, ["test/a.test.ts"]);
	const split = runStages([baseRun, auditA, auditB], nowOk).get("IDU-stage")!;
	assert.equal(split.verified, true);
	assert.match(split.label, /verificado/);
	// Interrupted, quota-exhausted and late evidence never count.
	for (const outcome of ["stopped", "incomplete", "failed", "not_started"] as const) {
		assert.equal(runStages([{ ...baseRun, outcome }, fullTest], nowOk).get("IDU-stage")!.verified, false, outcome);
	}
	const late = { ...fullTest, at: at(60) };
	assert.equal(runStages([baseRun, late], nowOk).get("IDU-stage")!.verified, false, "a receipt before the run ended is not evidence");
	// A later edit expires evidence even when no current hash map is given.
	const laterEdit: PodaDelegationRecord = { ...base, at: at(30), kind: "direct", parent, asked: "", slot: null, direct: "edit", file: "src/a.ts", changed: ["src/a.ts"], ok: true };
	assert.equal(runStages([baseRun, audit, laterEdit], nowOk).get("IDU-stage")!.verified, false);
});

test("audit-1: a current failed test blocks verification by tests or audit, and partiality is read from final coverage", () => {
	const work = run("work-1", { at: at(60), runId: "IDU-fail", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, fileEvidence: FE_WORK });
	const pass = run("direct", { at: at(50), kind: "direct", direct: "test", ok: true, testName: "test", testScope: ["src/a.ts"], testRevision: { "src/a.ts": "h1" }, testTreeDigest: "tree-p06", testEvidenceComplete: true });
	const fail = { ...pass, at: at(40), ok: false };
	const rev = { "src/a.ts": "h1" };
	const nowOk = { currentHashes: rev, currentTreeDigest: "tree-p06" };
	const failed = runStages([work, pass, fail], nowOk).get("IDU-fail")!;
	assert.equal(failed.verified, false);
	assert.doesNotMatch(failed.label, /verificado/);
	const audit = run("audit-1", { at: at(30), wrote: false, changed: [], clean: true, verdict: "clean", reviewed: ["IDU-fail"], fileEvidence: FE_AUDIT, evidence: { files: ["src/a.ts"], coverage: "full", hashes: rev, treeDigest: "tree-p06" } });
	assert.equal(runStages([work, pass, fail, audit], nowOk).get("IDU-fail")!.verified, false, "a clean audit does not clear a failed test");
	const cleared = runStages([work, pass, fail, { ...pass, at: at(20), ok: true }], nowOk).get("IDU-fail")!;
	assert.equal(cleared.verified, true, "a later pass of the same scope clears it");

	const two = run("work-1", { at: at(60), runId: "IDU-two", changed: ["src/a.ts", "test/a.test.ts"], fileHashes: { "src/a.ts": "h1", "test/a.test.ts": "h2" }, fileEvidence: FE_WORK });
	const partialTest = run("direct", { at: at(50), kind: "direct", direct: "test", ok: true, testName: "test", testScope: ["test/a.test.ts"], testRevision: { "test/a.test.ts": "h2" }, testTreeDigest: "tree-p06", testEvidenceComplete: true });
	const fullTest = run("direct", { at: at(40), kind: "direct", direct: "test", ok: true, testName: "test", testScope: [], testRevision: { "src/a.ts": "h1", "test/a.test.ts": "h2" }, testTreeDigest: "tree-p06", testEvidenceComplete: true });
	const full = runStages([two, partialTest, fullTest], { currentHashes: { "src/a.ts": "h1", "test/a.test.ts": "h2" }, currentTreeDigest: "tree-p06" }).get("IDU-two")!;
	assert.equal(full.label, "verificado (probado)");
	assert.equal(full.verified, true);
	assert.equal(full.tested?.partial, false);
});

test("P06: an audit that read another content than the run left does not verify that run", () => {
	const baseRun = run("work-1", { at: at(50), runId: "IDU-stage", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "left-by-run" }, fileEvidence: FE_WORK });
	const audit = run("audit-1", { at: at(40), wrote: false, changed: [], clean: true, verdict: "clean", reviewed: ["IDU-stage"], fileEvidence: FE_AUDIT, evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "read-by-audit" }, treeDigest: "tree-p06" } });
	const info = runStages([baseRun, audit], { currentHashes: { "src/a.ts": "read-by-audit" }, currentTreeDigest: "tree-p06" }).get("IDU-stage")!;
	assert.equal(info.verified, false);
	assert.ok(info.verdict.reasons.includes("audit_unproved_hash"));
	const same = { ...audit, evidence: { ...audit.evidence!, hashes: { "src/a.ts": "left-by-run" } } };
	assert.equal(runStages([baseRun, same], { currentHashes: { "src/a.ts": "left-by-run" }, currentTreeDigest: "tree-p06" }).get("IDU-stage")!.verified, true);
});

test("audit-2: a passing test without the failure scope's fingerprint does not clear the failure", () => {
	const work = run("work-1", { at: at(60), runId: "IDU-scope", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, fileEvidence: FE_WORK });
	const fail = run("direct", { at: at(50), kind: "direct", direct: "test", changed: [], ok: false, testName: "test", testScope: ["src/a.ts", "src/b.ts"], testRevision: { "src/a.ts": "h1" } });
	const pass = run("direct", { at: at(40), kind: "direct", direct: "test", changed: [], ok: true, testName: "test", testScope: ["src/a.ts", "src/b.ts"], testRevision: { "src/a.ts": "h1" }, testTreeDigest: "tree-p06", testEvidenceComplete: true });
	const info = runStages([work, fail, pass], { currentHashes: { "src/a.ts": "h1" }, currentTreeDigest: "tree-p06" }).get("IDU-scope")!;
	assert.equal(info.verified, false);
	assert.match(info.label, /prueba fallida/);
});

test("looking at a file changes nothing, another script clears nothing, and a later full test takes the place of a stale one", () => {
	const hashes = { "src/a.ts": "h1", "src/b.ts": "h2" };
	const work = run("work-1", { at: at(60), runId: "IDU-look", changed: Object.keys(hashes), fileHashes: hashes, fileEvidence: FE_WORK });
	const check = (minutes: number, ok: boolean, more: Partial<PodaDelegationRecord> = {}) => run("direct", { at: at(minutes), kind: "direct", direct: "test", changed: [], ok, testName: "test", testScope: [], testRevision: hashes, testTreeDigest: "tree-p06", testEvidenceComplete: true, ...more });
	const look = run("direct", { at: at(30), kind: "direct", direct: "hit", changed: [], file: "src/a.ts", ok: true });
	const stage = (...records: PodaDelegationRecord[]) => runStages([work, ...records], { currentHashes: hashes, currentTreeDigest: "tree-p06" }).get("IDU-look")!;
	assert.equal(stage(check(40, true), look).verified, true, "a look does not make the test old");
	assert.equal(stage(check(40, false), look).verified, false);
	assert.match(stage(check(40, false), look).label, /prueba fallida/, "nor does it take away a failure");
	assert.equal(stage(check(40, false, { testName: "test:e2e" }), check(20, true, { testName: "test:unit" })).verified, false);
	assert.equal(stage(check(40, true, { testRevision: { ...hashes, "src/b.ts": "other" } }), check(20, true)).verified, true);
});

test("a failure of the whole project is cleared by one that saw the same files, and not by one that saw fewer", () => {
	const work = run("work-1", { at: at(60), runId: "IDU-whole", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, fileEvidence: FE_WORK });
	const whole = (minutes: number, ok: boolean, testRevision: Record<string, string>) => run("direct", { at: at(minutes), kind: "direct", direct: "test", changed: [], ok, testName: "test", testScope: [], testRevision, testTreeDigest: "tree-p06", testEvidenceComplete: true });
	const fail = whole(50, false, { "src/a.ts": "h1", "src/b.ts": "b1" });
	const currentHashes = { "src/a.ts": "h1", "src/b.ts": "b2" };
	assert.equal(runStages([work, fail, whole(40, true, { "src/a.ts": "h1" })], { currentHashes, currentTreeDigest: "tree-p06" }).get("IDU-whole")!.verified, false);
	assert.equal(runStages([work, fail, whole(40, true, { "src/a.ts": "h1", "src/b.ts": "b2" })], { currentHashes, currentTreeDigest: "tree-p06" }).get("IDU-whole")!.verified, true);
});
