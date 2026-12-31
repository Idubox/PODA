import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { asksForChanges, auditEvidence, unionOfAudits, type AuditEvidence, type AuditUnionEntry } from "../src/poda/terminal/audit-evidence.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { learningSummary, runStages } from "../src/poda/terminal/learning.js";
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

test("872 union: only an audit that received the file with its current fingerprint counts", () => {
	const current = { "src/a.ts": "ha", "src/b.ts": "hb" };
	const audits: AuditUnionEntry[] = [
		{ files: ["src/a.ts"], named: [], hashes: { "src/a.ts": "ha" }, at: at(40), runId: "audit-1" },
		{ files: ["src/b.ts"], named: [], hashes: { "src/b.ts": "hb" }, at: at(35), runId: "audit-2" },
		{ files: [], named: ["src/b.ts"], hashes: { "src/b.ts": "hb" }, at: at(30), runId: "audit-named" },
	];
	assert.deepEqual(unionOfAudits([audits[0]!], current, ["src/a.ts"]), { covers: true, missing: [], used: ["audit-1"] });
	assert.deepEqual(unionOfAudits(audits, current, ["src/a.ts", "src/b.ts"]), { covers: true, missing: [], used: ["audit-1", "audit-2"] });
	assert.deepEqual(unionOfAudits([audits[2]!], current, ["src/b.ts"]), { covers: false, missing: ["src/b.ts"], used: [] });
	assert.deepEqual(unionOfAudits([audits[0]!], { "src/a.ts": "otro" }, ["src/a.ts"]), { covers: false, missing: ["src/a.ts"], used: [] });
	assert.deepEqual(unionOfAudits(audits, current, ["src/a.ts", "src/c.ts"]), { covers: false, missing: ["src/c.ts"], used: ["audit-1"] });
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
	const runP1 = work("work-1", { at: at(60), runId: "IDU-p1", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, project: "p1" });
	const auditP1 = cleanAudit("IDU-p1", { project: "p1" });
	const runP2 = work("work-1", { at: at(60), runId: "IDU-p2", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, project: "p2" });
	const auditP2 = cleanAudit("IDU-p2", { project: "p2" });
	const runNone = work("work-1", { at: at(60), runId: "IDU-none", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" } });
	const auditNone = cleanAudit("IDU-none");
	const history = [runP1, auditP1, runP2, auditP2, runNone, auditNone];
	const stages = runStages(history, { currentHashes: { "src/a.ts": "changed" }, project: "p1" });
	assert.equal(stages.get("IDU-p1")!.verified, false, "same project: current hashes expire it");
	assert.equal(stages.get("IDU-p2")!.verified, true, "another project: these hashes say nothing of it");
	assert.equal(stages.get("IDU-none")!.verified, false, "no project: current hashes still apply");
	assert.match(learningSummary(history, NOW, [], { currentHashes: { "src/a.ts": "changed" }, project: "p1" }), /; 1 trabajos quedaron verificados/);
});

test("872 summary: audits with recorded evidence are separated from older ones that cannot be verified afterwards", () => {
	const run = work("work-1", { at: at(60), runId: "IDU-work", changed: ["src/a.ts"], fileHashes: { "src/a.ts": "h1" }, project: "p1" });
	const withEvidence = cleanAudit("IDU-work", { at: at(40), runId: "IDU-audit-new", project: "p1" });
	const old = cleanAudit("IDU-work", { at: at(30), runId: "IDU-audit-old", project: "p1", evidence: undefined });
	const summary = learningSummary([run, withEvidence, old], NOW);
	assert.match(summary, /2 auditorías revisaron trabajo de agentes y encontraron 0 problemas/);
	assert.match(summary, /1 auditorías con evidencia registrada y 1 anteriores sin ella: las segundas no pueden verificarse a posteriori\./);
});
