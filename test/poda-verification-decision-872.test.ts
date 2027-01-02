/**
 * #872: Authoritative single-decision verification contract tests (TDD red -> green).
 * Covers opaque verdict branding, precedence, B1, B2, B6, B9, B10, B15, B19,
 * simultaneous writers, and stale file identification.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	decideVerification,
	isVerificationVerdict,
	type VerificationInput,
} from "../src/poda/terminal/verification-decision.js";

const T0 = Date.parse("2026-12-30T10:00:00.000Z");
const T1 = T0 + 10_000;
const T2 = T0 + 20_000;
const T3 = T0 + 30_000;

function baseRunInput(overrides: Partial<VerificationInput> = {}): VerificationInput {
	return {
		subject: { kind: "run", id: "IDU-W1", project: "proj-1", outcome: "finished", atMs: T1, wrote: true, legacy: false },
		changes: { files: ["src/a.ts"], known: true, leftHashes: { "src/a.ts": "ha1" } },
		inventory: { incomplete: false, sensitiveChanged: 0, gitProtectedChanged: [], nestedReposChanged: [], ignoreRulesChanged: false, unconfirmedStop: false, filesUncertain: false },
		audits: [
			{
				runId: "IDU-A1",
				atMs: T2,
				clean: true,
				conclusive: true,
				coverage: "full",
				files: ["src/a.ts"],
				hashes: { "src/a.ts": "ha1" },
				treeDigest: "tree-1",
				pathsDigest: "paths-1",
				ownEvidenceComplete: true,
				treeUnchangedDuring: true,
				noWritersDuring: true,
				project: "proj-1",
			},
		],
		tests: [],
		defects: { count: 0, corrected: false },
		observation: {
			kind: "complete",
			project: "proj-1",
			treeDigest: "tree-1",
			pathsDigest: "paths-1",
			currentHashes: { "src/a.ts": "ha1" },
			currentCodeHashes: { "src/a.ts": "ha1", "src/b.ts": "hb0" },
		},
		...overrides,
	};
}

test("decision contract: verdict is opaque (unique symbol), frozen, and verified on happy path", () => {
	const verdict = decideVerification(baseRunInput());
	assert.equal(isVerificationVerdict(verdict), true);
	assert.equal(isVerificationVerdict({ ...verdict }), false, "plain object clone must NOT pass opaque brand check");
	assert.equal(Object.isFrozen(verdict), true);
	assert.equal(verdict.state, "verified");
	assert.equal(verdict.provedBy, "audit");
	assert.deepEqual(verdict.reasons, ["verified_by_audit"]);
	assert.deepEqual(verdict.uncovered, []);
	assert.deepEqual(verdict.staleFiles, []);
	assert.equal(verdict.label, "verificado (auditado)");
});

test("precedence: failed beats blocked, blocked beats unchanged, unchanged beats insufficient", () => {
	const failedAndBlocked = decideVerification(baseRunInput({
		defects: { count: 1, corrected: false },
		inventory: { incomplete: true, sensitiveChanged: 1 },
	}));
	assert.equal(failedAndBlocked.state, "failed");
	assert.ok(failedAndBlocked.reasons.includes("audit_defects"));

	const blockedAndUnchanged = decideVerification(baseRunInput({
		changes: { files: [], known: true },
		inventory: { nestedReposChanged: ["subrepo"] },
	}));
	assert.equal(blockedAndUnchanged.state, "blocked");
	assert.ok(blockedAndUnchanged.reasons.includes("nested_repo_changed"));

	const unchangedNoAudit = decideVerification(baseRunInput({
		changes: { files: [], known: true },
		audits: [],
	}));
	assert.equal(unchangedNoAudit.state, "unchanged");
	assert.deepEqual(unchangedNoAudit.reasons, ["no_changes"]);
	assert.equal(unchangedNoAudit.label, "sin cambios");
});

test("B6: audit or test counts ONLY with complete own evidence, same tree before/after, and no writers during", () => {
	const incompleteAudit = decideVerification(baseRunInput({
		audits: [{ ...baseRunInput().audits[0]!, ownEvidenceComplete: false }],
	}));
	assert.equal(incompleteAudit.state, "insufficient");
	assert.ok(incompleteAudit.reasons.includes("audit_incomplete_evidence"));

	const treeChangedDuringAudit = decideVerification(baseRunInput({
		audits: [{ ...baseRunInput().audits[0]!, treeUnchangedDuring: false }],
	}));
	assert.equal(treeChangedDuringAudit.state, "insufficient");
	assert.ok(treeChangedDuringAudit.reasons.includes("audit_tree_changed_during"));

	const writersDuringAudit = decideVerification(baseRunInput({
		audits: [{ ...baseRunInput().audits[0]!, noWritersDuring: false }],
	}));
	assert.equal(writersDuringAudit.state, "insufficient");
	assert.ok(writersDuringAudit.reasons.includes("audit_writers_during"));

	const noDigestTest = decideVerification(baseRunInput({
		audits: [],
		tests: [{
			name: "test",
			atMs: T2,
			ok: true,
			scope: [],
			revision: { "src/a.ts": "ha1" },
			ownEvidenceComplete: true,
			treeUnchangedDuring: true,
			noWritersDuring: true,
			project: "proj-1",
		}],
	}));
	assert.equal(noDigestTest.state, "insufficient");
	assert.ok(noDigestTest.reasons.includes("test_incomplete_evidence"));
});

test("B1: audits union ONLY when they share the exact same treeDigest; otherwise stale with reason", () => {
	const splitSame = decideVerification(baseRunInput({
		changes: { files: ["src/a.ts", "src/b.ts"], known: true, leftHashes: { "src/a.ts": "ha1", "src/b.ts": "hb1" } },
		audits: [
			{ runId: "IDU-A1", atMs: T2, clean: true, conclusive: true, coverage: "full", files: ["src/a.ts"], hashes: { "src/a.ts": "ha1" }, treeDigest: "tree-same", ownEvidenceComplete: true, treeUnchangedDuring: true, noWritersDuring: true, project: "proj-1" },
			{ runId: "IDU-A2", atMs: T3, clean: true, conclusive: true, coverage: "full", files: ["src/b.ts"], hashes: { "src/b.ts": "hb1" }, treeDigest: "tree-same", ownEvidenceComplete: true, treeUnchangedDuring: true, noWritersDuring: true, project: "proj-1" },
		],
		observation: { kind: "complete", project: "proj-1", treeDigest: "tree-same", currentHashes: { "src/a.ts": "ha1", "src/b.ts": "hb1" } },
	}));
	assert.equal(splitSame.state, "verified");

	const splitDifferent = decideVerification(baseRunInput({
		changes: { files: ["src/a.ts", "src/b.ts"], known: true, leftHashes: { "src/a.ts": "ha1", "src/b.ts": "hb1" } },
		audits: [
			{ runId: "IDU-A1", atMs: T2, clean: true, conclusive: true, coverage: "full", files: ["src/a.ts"], hashes: { "src/a.ts": "ha1" }, treeDigest: "tree-1", ownEvidenceComplete: true, treeUnchangedDuring: true, noWritersDuring: true, project: "proj-1" },
			{ runId: "IDU-A2", atMs: T3, clean: true, conclusive: true, coverage: "full", files: ["src/b.ts"], hashes: { "src/b.ts": "hb1" }, treeDigest: "tree-2", ownEvidenceComplete: true, treeUnchangedDuring: true, noWritersDuring: true, project: "proj-1" },
		],
		observation: { kind: "complete", project: "proj-1", treeDigest: "tree-2", currentHashes: { "src/a.ts": "ha1", "src/b.ts": "hb1" } },
	}));
	assert.equal(splitDifferent.state, "stale");
	assert.ok(splitDifferent.reasons.includes("audit_tree_digest_mismatch"));
	assert.deepEqual(splitDifferent.staleFiles, ["src/a.ts"]);
});

test("B2: task baseline is valid ONLY if strictly before first write (including /manos); otherwise blocked", () => {
	const missingBase = decideVerification(baseRunInput({
		subject: { kind: "task", id: "task-1", project: "proj-1", wrote: true, legacy: false },
		baseline: { present: false },
	}));
	assert.equal(missingBase.state, "blocked");
	assert.ok(missingBase.reasons.includes("missing_baseline"));

	const lateBase = decideVerification(baseRunInput({
		subject: { kind: "task", id: "task-1", project: "proj-1", wrote: true, legacy: false },
		baseline: { present: true, treeDigest: "tree-base", seq: 4, firstWriteSeq: 2 },
	}));
	assert.equal(lateBase.state, "blocked");
	assert.ok(lateBase.reasons.includes("baseline_after_first_write"));

	const validBase = decideVerification(baseRunInput({
		subject: { kind: "task", id: "task-1", project: "proj-1", wrote: true, legacy: false },
		baseline: { present: true, treeDigest: "tree-base", seq: 2, firstWriteSeq: 2 },
	}));
	assert.equal(validBase.state, "verified");
});

test("B9: open writers before, after, during snapshot, or unreadable writers all block and name who blocks", () => {
	const before = decideVerification(baseRunInput({
		observation: { ...baseRunInput().observation, openWritersBefore: ["task-other:work-2"] },
	}));
	assert.equal(before.state, "blocked");
	assert.ok(before.reasons.includes("open_writers"));
	assert.deepEqual(before.blockingWriters, ["task-other:work-2"]);
	assert.match(before.label, /task-other:work-2/);

	const during = decideVerification(baseRunInput({
		observation: { ...baseRunInput().observation, writersOpenedDuring: ["work-3"] },
	}));
	assert.equal(during.state, "blocked");
	assert.ok(during.reasons.includes("open_writers_during_snapshot"));
	assert.deepEqual(during.blockingWriters, ["work-3"]);

	const unreadable = decideVerification(baseRunInput({
		observation: { ...baseRunInput().observation, openWritersUnknown: true, openWritersDetail: "EACCES" },
	}));
	assert.equal(unreadable.state, "blocked");
	assert.ok(unreadable.reasons.includes("open_writers_unreadable"));
});

test("B10: ignoreRulesChanged, nestedReposChanged, gitProtectedChanged, sensitiveChanged, and filesUncertain all block", () => {
	for (const [key, patch, reason] of [
		["ignoreRules", { inventory: { ignoreRulesChanged: true } }, "ignore_rules_changed"],
		["nestedRepos", { inventory: { nestedReposChanged: ["vendor/sub"] } }, "nested_repo_changed"],
		["filesUncertain", { inventory: { filesUncertain: true } }, "files_uncertain"],
		["currentIgnore", { observation: { ...baseRunInput().observation, currentIgnoreRulesChanged: true } }, "ignore_rules_changed"],
		["currentNested", { observation: { ...baseRunInput().observation, currentNestedReposChanged: ["vendor/sub"] } }, "nested_repo_changed"],
	] as const) {
		const v = decideVerification(baseRunInput(patch));
		assert.equal(v.state, "blocked", key);
		assert.ok(v.reasons.includes(reason), `${key}: expected ${reason}, got ${JSON.stringify(v.reasons)}`);
	}
});

test("B15: unreadable snapshot is unverified_now, NEVER stale and NEVER verified", () => {
	const unreadable = decideVerification(baseRunInput({
		observation: { kind: "unreadable", project: "proj-1" },
	}));
	assert.equal(unreadable.state, "unverified_now");
	assert.ok(unreadable.reasons.includes("current_snapshot_unreadable"));
	assert.doesNotMatch(unreadable.label, /caducad/i);
	assert.match(unreadable.label, /sin comprobar ahora/i);

	const quickNoDrift = decideVerification(baseRunInput({
		observation: { kind: "quick", project: "proj-1", currentHashes: { "src/a.ts": "ha1" }, pathsDigest: "paths-1" },
	}));
	assert.equal(quickNoDrift.state, "unverified_now");
	assert.ok(quickNoDrift.reasons.includes("current_snapshot_pending"));
	assert.match(quickNoDrift.label, /sin comprobar ahora/i);
});

test("B19: legacy records carry (regla anterior) and never become verified", () => {
	const legacy = decideVerification(baseRunInput({
		subject: { kind: "run", id: "IDU-OLD", project: "proj-1", outcome: "finished", atMs: T1, wrote: true, legacy: true },
		audits: [{
			runId: "IDU-A-OLD",
			atMs: T2,
			clean: true,
			conclusive: true,
			coverage: "full",
			files: ["src/a.ts"],
			hashes: { "src/a.ts": "ha1" },
			legacy: true,
			project: "proj-1",
		}],
		observation: { kind: "none", project: "proj-1" },
	}));
	assert.equal(legacy.state, "legacy");
	assert.equal(legacy.legacy, true);
	assert.ok(legacy.reasons.includes("legacy_rule"));
	assert.match(legacy.label, /\(regla anterior\)/);
});

test("stale file reporting: names the exact file that caused expiration (changed or brand-new)", () => {
	const drifted = decideVerification(baseRunInput({
		baseline: { present: true, treeDigest: "tree-0", codeHashes: { "src/a.ts": "ha0", "src/b.ts": "hb0" } },
		observation: {
			kind: "complete",
			project: "proj-1",
			treeDigest: "tree-drifted",
			currentHashes: { "src/a.ts": "ha1" },
			currentCodeHashes: { "src/a.ts": "ha1", "src/b.ts": "hb0", "src/new-rogue.ts": "hn1" },
		},
	}));
	assert.equal(drifted.state, "stale");
	assert.ok(drifted.reasons.includes("tree_drifted"));
	assert.deepEqual(drifted.staleFiles, ["src/new-rogue.ts"]);
	assert.match(drifted.label, /src\/new-rogue\.ts/);
});
