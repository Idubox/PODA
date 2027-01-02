import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { asksForChanges, auditEvidence, type AuditEvidence } from "../src/poda/terminal/audit-evidence.js";
import { learningSummary, runStages } from "../src/poda/terminal/learning.js";
import { decideVerification } from "../src/poda/terminal/verification-decision.js";
import { hashTaskContent } from "../src/poda/terminal/task-recovery.js";

const PARENT = "poda-terminal:t:1";
const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

function repo(t: TestContext, files: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "poda-intent-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
	const write = (path: string, text: string): void => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	};
	const commit = (message: string): string => {
		git("add", "-A", "-f");
		git("commit", "--no-verify", "-q", "-m", message);
		return git("rev-parse", "HEAD");
	};
	git("init", "-q");
	for (const [path, text] of Object.entries(files)) write(path, text);
	commit("base");
	return { dir, git, write, commit };
}

function ready(found: AuditEvidence) {
	assert.equal(found.kind, "ready", JSON.stringify(found));
	return found as Extract<AuditEvidence, { kind: "ready" }>;
}

function blocked(found: AuditEvidence): string {
	assert.equal(found.kind, "blocked", JSON.stringify(found));
	return (found as Extract<AuditEvidence, { kind: "blocked" }>).reason;
}

test("872 intent: explicit git asks, loose words with files imply them, paths URLs and quotes do not speak", () => {
	for (const need of ["audita el diff", "revisa sin commitear", "mira lo uncommitted", "audita el commit abc1234", "revisa el rango abc1234..def5678", "audita el último commit", "revisa el working tree"]) {
		assert.equal(asksForChanges(need), "asked", need);
		assert.equal(asksForChanges(need, true), "asked", `${need} with files`);
	}
	for (const need of ["audita los cambios", "review the changes", "revisa lo modificado"]) {
		assert.equal(asksForChanges(need), "asked", need);
		assert.equal(asksForChanges(need, true), "implied", `${need} with files`);
	}
	for (const need of ["audita src/diff.ts", "revisa https://example.com/changes", "mira `src/cambios.ts`", 'lee "modificado.ts"', "revisa C:\\proyecto\\cambios.ts"]) {
		assert.equal(asksForChanges(need), null, need);
		assert.equal(asksForChanges(need, true), null, `${need} with files`);
	}
	assert.equal(asksForChanges("audita la arquitectura"), null);
	assert.equal(asksForChanges("audita a work-1", true), "implied");
});

test("872 intent: implied never trims nor blocks; asked blocked says how to review the files as they are now", (t) => {
	const { dir, write } = repo(t, { "a.ts": "a\n", "b.ts": "b\n" });
	// Implied by loose words with files: when the diff does not fit, the normal audit goes instead of a cut.
	write("a.ts", `const a = "${"x".repeat(5_000)}";\n`);
	const impliedLong = auditEvidence({ workingDir: dir, need: "audita los cambios", files: [join(dir, "a.ts")], history: [], parent: PARENT, room: 2_500 });
	assert.equal(impliedLong.kind, "none");
	// If it fits whole, it is delivered whole with its fingerprint.
	write("a.ts", "b\n");
	const impliedFits = ready(auditEvidence({ workingDir: dir, need: "audita los cambios", files: [join(dir, "a.ts")], history: [], parent: PARENT }));
	assert.equal(impliedFits.coverage, "full");
	assert.equal(impliedFits.hashes?.["a.ts"], hashTaskContent(Buffer.from("b\n")));
	// Asked and too long: blocked, and the reason ends saying the way out.
	write("a.ts", `const a = "${"y".repeat(5_000)}";\n`);
	write("b.ts", `const b = "${"z".repeat(5_000)}";\n`);
	const tooBig = blocked(auditEvidence({ workingDir: dir, need: "audita los cambios", files: [], history: [], parent: PARENT, room: 3_000 }));
	assert.match(tooBig, /Send one audit for each group/);
	assert.ok(tooBig.endsWith("Give the files in `files` to review them as they are now."), tooBig);
	// No changes: also says it.
	const clean = repo(t, { "a.ts": "a\n" });
	const none = blocked(auditEvidence({ workingDir: clean.dir, need: "audita los cambios", files: [], history: [], parent: PARENT }));
	assert.match(none, /give the files in `files` to review them as they are now\.$/);
	const gitNone = blocked(auditEvidence({ workingDir: clean.dir, need: "audita el diff", files: [], history: [], parent: PARENT }));
	assert.match(gitNone, /give the files in `files` to review them as they are now\.$/);
});

test("872 deletion: a deleted file shown whole has the missing fingerprint; if it came back it has none; trimmed has none", (t) => {
	const { dir, git, write, commit } = repo(t, { "a.ts": "uno\n", "b.ts": "uno\n", "c.ts": "uno\n", "large.ts": Array.from({ length: 80 }, (_, n) => `linea ${n} ${"x".repeat(120)}`).join("\n") + "\n" });
	// Uncommitted deletion: the diff says deleted file mode and the file is gone.
	rmSync(join(dir, "a.ts"));
	const gone = ready(auditEvidence({ workingDir: dir, need: "audita los cambios", files: [], history: [], parent: PARENT }));
	assert.equal(gone.hashes?.["a.ts"], "missing");
	assert.equal(gone.coverage, "full");
	// Committed deletion, then the file exists again: the diff still says deleted, but no fingerprint.
	git("rm", "-q", "b.ts");
	const deletedCommit = commit("quita b");
	write("b.ts", "volvio\n");
	const cameBack = ready(auditEvidence({ workingDir: dir, need: `audita el commit ${deletedCommit}`, files: [], history: [], parent: PARENT }));
	assert.equal(cameBack.hashes?.["b.ts"], undefined);
	// A diff cut to fit is not whole: no fingerprint.
	const lines = Array.from({ length: 80 }, (_, n) => `linea ${n} ${"x".repeat(120)}`).join("\n") + "\n";
	write("large.ts", lines.replace(/linea 0 .*/, "linea 0 cambiada").replace(/linea 79 .*/, "linea 79 cambiada"));
	const trimmed = ready(auditEvidence({ workingDir: dir, need: "audita los cambios", files: [], history: [], parent: PARENT, room: 2_500 }));
	assert.equal(trimmed.coverage, "partial");
	assert.equal(trimmed.hashes?.["large.ts"], undefined);
});

test("872 union: only audits with complete own evidence and the same treeDigest union via decideVerification", () => {
	const current = { "src/a.ts": "ha", "src/b.ts": "hb" };
	const makeAudit = (runId: string, files: readonly string[], hashes: Record<string, string>, treeDigest = "tree-1") => ({
		runId,
		atMs: Date.parse(at(35)),
		clean: true,
		conclusive: true,
		coverage: "full" as const,
		files,
		hashes,
		treeDigest,
		ownEvidenceComplete: true,
		treeUnchangedDuring: true,
		noWritersDuring: true,
	});
	const check = (audits: ReturnType<typeof makeAudit>[], files: readonly string[], nowHashes: Record<string, string> = current, nowDigest = "tree-1") =>
		decideVerification({
			subject: { kind: "run", id: "IDU-W", outcome: "finished", atMs: Date.parse(at(60)), wrote: true, legacy: false },
			changes: { files, known: true, leftHashes: current },
			audits,
			tests: [],
			defects: { count: 0, corrected: false },
			observation: { kind: "complete", treeDigest: nowDigest, currentHashes: nowHashes },
		});
	const a1 = makeAudit("audit-1", ["src/a.ts"], { "src/a.ts": "ha" });
	const a2 = makeAudit("audit-2", ["src/b.ts"], { "src/b.ts": "hb" });
	const namedOnly = makeAudit("audit-named", [], { "src/b.ts": "hb" });
	assert.equal(check([a1], ["src/a.ts"]).state, "verified");
	assert.deepEqual(check([a1], ["src/a.ts"]).usedAudits, ["audit-1"]);
	assert.equal(check([a1, a2, namedOnly], ["src/a.ts", "src/b.ts"]).state, "verified");
	assert.deepEqual(check([a1, a2, namedOnly], ["src/a.ts", "src/b.ts"]).usedAudits, ["audit-1", "audit-2"]);
	assert.equal(check([namedOnly], ["src/b.ts"]).state, "insufficient");
	assert.deepEqual(check([namedOnly], ["src/b.ts"]).uncovered, ["src/b.ts"]);
	assert.equal(check([a1], ["src/a.ts"], { "src/a.ts": "otro" }, "tree-other").state, "stale");
	assert.deepEqual(check([a1, a2], ["src/a.ts", "src/c.ts"]).uncovered, ["src/c.ts"]);
	// B1: audits on different treeDigests MUST NOT union.
	const a2OtherTree = makeAudit("audit-2-other", ["src/b.ts"], { "src/b.ts": "hb" }, "tree-2");
	const mismatch = check([a1, a2OtherTree], ["src/a.ts", "src/b.ts"], current, "tree-2");
	assert.equal(mismatch.state, "stale");
	assert.ok(mismatch.reasons.includes("audit_tree_digest_mismatch"));
});

const base = { v: 1 as const, words: [], needHash: "h", files: 0, labels: [] };
function rec(fields: Partial<PodaDelegationRecord> & { readonly runId?: string } = {}): PodaDelegationRecord {
	return { ...base, at: at(30), kind: "run", parent: PARENT, asked: "work-1", slot: "work-1", ranSlot: "work-1", runId: "IDU-run", harness: "opencode", model: "m", ok: true, outcome: "finished", durationMs: 1000, wrote: true, changed: ["src/a.ts"], ...fields } as PodaDelegationRecord;
}
function work(slot: string, fields: Partial<PodaDelegationRecord> & { readonly runId?: string } = {}): PodaDelegationRecord {
	return rec({ asked: slot, slot, ranSlot: slot, runId: `IDU-${slot}`, ...fields });
}
function cleanAudit(runId: string, fields: Partial<PodaDelegationRecord> & { readonly runId?: string } = {}): PodaDelegationRecord {
	return rec({ at: at(40), kind: "run", asked: "audit-1", slot: "audit-1", ranSlot: "audit-1", runId: `IDU-audit-${runId}`, wrote: false, changed: [], clean: true, verdict: "clean", audited: runId, reviewed: [runId], evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": "h1" } }, ...fields });
}

test("872 hashes now: with project they only expire records of that project or without one", () => {
	const feWork = { state: "changed_attributed" as const, complete: true, attributed: ["src/a.ts"], blocksVerification: false, treeDigest: "t1" };
	const feAudit = { state: "unchanged" as const, complete: true, blocksVerification: false, treeDigest: "t1" };
	const ev = { files: ["src/a.ts"], coverage: "full" as const, hashes: { "src/a.ts": "h1" }, treeDigest: "t1" };
	const runP1 = work("work-1", { at: at(60), runId: "IDU-p1", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, fileEvidence: feWork, project: "p1" });
	const auditP1 = cleanAudit("IDU-p1", { project: "p1", fileEvidence: feAudit, evidence: ev });
	const runP2 = work("work-1", { at: at(60), runId: "IDU-p2", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, fileEvidence: feWork, project: "p2" });
	const auditP2 = cleanAudit("IDU-p2", { project: "p2", fileEvidence: feAudit, evidence: ev });
	const runNone = work("work-1", { at: at(60), runId: "IDU-none", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, fileEvidence: feWork });
	const auditNone = cleanAudit("IDU-none", { fileEvidence: feAudit, evidence: ev });
	const history = [runP1, auditP1, runP2, auditP2, runNone, auditNone];
	const stages = runStages(history, { currentHashes: { "src/a.ts": "changed" }, currentTreeDigest: "t-changed", project: "p1" });
	assert.equal(stages.get("IDU-p1")!.verified, false, "same project: current hashes expire it");
	assert.ok(stages.get("IDU-p1")!.expired.includes("src/a.ts"));
	// Another project: p1's hashes do NOT expire p2, and since p2 was not snapshotted right now it says "verificado al terminar; sin comprobar ahora" (#1).
	assert.deepEqual(stages.get("IDU-p2")!.expired, [], "another project: these hashes say nothing of it");
	assert.equal(stages.get("IDU-p2")!.verifiedAtEnd, true);
	assert.equal(stages.get("IDU-none")!.verified, false, "no project: current hashes still apply");
	assert.ok(stages.get("IDU-none")!.expired.includes("src/a.ts"));
	// When snapshotting p2 with matching treeDigest, p2 IS verified now!
	const p2Opts = { currentHashes: { "src/a.ts": "h1" }, currentTreeDigest: "t1", project: "p2" };
	assert.equal(runStages(history, p2Opts).get("IDU-p2")!.verified, true);
	// Cross-project learningSummary assertions (#872): p1 drifted -> 0 verified; p2 clean -> only p2 (+ unprojected none) verified!
	const summaryP1Drifted = learningSummary(history, NOW, [], { currentHashes: { "src/a.ts": "changed" }, currentTreeDigest: "t-changed", project: "p1" });
	assert.match(summaryP1Drifted, /; 0 trabajos quedaron verificados\./, "drifted p1 must report 0 verified in learningSummary");
	const summaryP2Clean = learningSummary(history, NOW, [], p2Opts);
	assert.match(summaryP2Clean, /; 2 trabajos quedaron verificados\./, "p2 clean snapshot verifies p2 + unprojected run, NOT p1");
	const summaryP2Only = learningSummary([runP1, auditP1, runP2, auditP2], NOW, [], p2Opts);
	assert.match(summaryP2Only, /; 1 trabajos quedaron verificados\./, "p2 snapshot verifies ONLY p2, never p1");
});

test("872 summary: audits with recorded evidence are separated from older ones that cannot be verified afterwards", () => {
	const run = work("work-1", { at: at(60), runId: "IDU-work", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, project: "p1" });
	const withEvidence = cleanAudit("IDU-work", { at: at(40), runId: "IDU-audit-new", project: "p1" });
	const old = cleanAudit("IDU-work", { at: at(30), runId: "IDU-audit-old", project: "p1", evidence: undefined });
	const summary = learningSummary([run, withEvidence, old], NOW);
	assert.match(summary, /2 auditorías revisaron trabajo de agentes y encontraron 0 problemas/);
	assert.match(summary, /1 auditorías con evidencia registrada y 1 anteriores sin ella: las segundas no pueden verificarse a posteriori\./);
});
