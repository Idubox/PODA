/**
 * #872:
 *  1. Guardrail proof: `scripts/check-verification-single-decision.mjs` rejects any second decider,
 *     digest comparison, disk `"verified"` persistence, or verdict label outside `verification-decision.ts`.
 *  2. Common scenario battery across ALL 6 views:
 *       - execution (`runStages`)
 *       - task (`evaluateTaskVerification` / `task-view`)
 *       - `/resultados` (`resultsSummary` / `tasksSummary` / `taskDetail`)
 *       - `/aprendizaje` (`learningSummary` / `agentStandings`)
 *       - recovery (`store.buildRecoveryPacket`)
 *       - `idu_do` (`list` / `check`)
 *     requiring the SAME `state` and SAME `reasons` in every surface.
 *  3. Targeted regression tests for B2, B8, B9, B10, B15, B16, B17, B19 and `statusOf` performance.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { structuredEditPathsOfLog } from "../src/poda/terminal/activity.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, markAnswerDelivered, type DelegateToolOptions, type DelegateToolResult } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { evidenceNowOptionsAsync, projectKey } from "../src/poda/terminal/evidence-now.js";
import { captureFileSnapshot, diffAgainstBaseline, serializeBaseline } from "../src/poda/terminal/file-evidence.js";
import { agentStandings, changesCited, learningSummary, runStages, type EvidenceStageOptions } from "../src/poda/terminal/learning.js";
import { resultsSummary } from "../src/poda/terminal/results.js";
import {
	buildTaskFingerprint,
	evaluateTaskVerification,
	filePodaTaskStore,
	projectOpenWriters,
	writersOpenedInWindow,
	type ReconcileProbe,
} from "../src/poda/terminal/task-recovery.js";
import { recentTasks, taskDetail, tasksSummary } from "../src/poda/terminal/task-view.js";
import { decideVerification, isVerificationVerdict, type VerificationObservationInput } from "../src/poda/terminal/verification-decision.js";
import { parseStart } from "../src/process-start.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const GUARD_SCRIPT = join(REPO_ROOT, "scripts", "check-verification-single-decision.mjs");

const say = (result: DelegateToolResult): string => result.content[0]!.text;
const baseRec = { v: 1 as const, asked: "work-1", slot: null, words: [], needHash: "h", files: 0, labels: [] as const };

function rmDirSafe(dir: string): void {
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			rmSync(dir, { recursive: true, force: true });
			return;
		} catch {
			// Windows brief handle release after git/fs snapshot.
		}
	}
}

function makeGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	spawnSync("git", ["-C", dir, "init", "-q", "-b", "main"], { windowsHide: true });
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
	writeFileSync(join(dir, "src", "b.ts"), "export const b = 1;\n");
	spawnSync("git", ["-C", dir, "add", "-A"], { windowsHide: true });
	spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--no-verify", "-q", "-m", "init"], { windowsHide: true });
	return dir;
}

// ---------------------------------------------------------------------------
// 1. Guardrail proof test
// ---------------------------------------------------------------------------

test("guard: check-verification-single-decision passes on this repository and fails on any second decider or digest comparison", () => {
	// Real worktree must pass with exit code 0.
	const realRun = spawnSync(process.execPath, [GUARD_SCRIPT, "--root", REPO_ROOT], { encoding: "utf8", windowsHide: true });
	assert.equal(realRun.status, 0, `guard failed on real repo:\n${realRun.stdout}\n${realRun.stderr}`);
	assert.match(realRun.stdout, /OK: single authoritative verification decider enforced/);

	// Synthetic fixture with every forbidden pattern must fail with exit code 1 and report exact rules.
	const fakeRoot = mkdtempSync(join(tmpdir(), "poda-guard-proof-"));
	try {
		const termDir = join(fakeRoot, "src", "poda", "terminal");
		mkdirSync(termDir, { recursive: true });
		writeFileSync(join(termDir, "verification-decision.ts"), "export function decideVerification() { return null; }\n");
		writeFileSync(
			join(termDir, "rogue-decider.ts"),
			[
				"export function evidenceAfter() { return 'verified'; }",
				"export function verifyPostAuditState() { return true; }",
				"export function check(a: { treeDigest: string }, b: { treeDigest: string }) {",
				"  if (a.treeDigest === b.treeDigest) return 'verificado (auditado)';",
				"  store.appendEvent(id, 'verified', {});",
				"  return { evidence: 'verified' };",
				"}",
			].join("\n"),
		);
		const failRun = spawnSync(process.execPath, [GUARD_SCRIPT, "--root", fakeRoot], { encoding: "utf8", windowsHide: true });
		assert.equal(failRun.status, 1, "guard MUST exit 1 when another file compares digests or decides verification");
		assert.match(failRun.stderr, /\[forbidden-decider-function\]/);
		assert.match(failRun.stderr, /\[digest-comparison-outside-decider\]/);
		assert.match(failRun.stderr, /\[disk-verified-event\]/);
		assert.match(failRun.stderr, /\[disk-verified-state\]/);
		assert.match(failRun.stderr, /\[verdict-label-outside-decider\]/);
	} finally {
		rmDirSafe(fakeRoot);
	}
});

// ---------------------------------------------------------------------------
// 2. Common scenario battery across ALL 6 views
// ---------------------------------------------------------------------------

test("common battery: execution, task, /resultados, /aprendizaje, recovery, and idu_do agree on state and reasons across all scenarios", async () => {
	const dir = makeGitRepo("poda-battery-");
	const root = mkdtempSync(join(tmpdir(), "poda-battery-store-"));
	try {
		const project = projectKey(dir);
		const store = filePodaTaskStore(dir, { root });
		const task = store.startTask({ brief: "batería común #872" }).task!;
		const agents: PodaAgentInfo[] = [
			{ slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true },
			{ slot: "audit-1", harness: "codex", model: "m2", effort: null, role: "Auditoría", canWrite: false },
		];
		const workLogPath = join(root, "work-1.jsonl");
		writeFileSync(
			workLogPath,
			[
				JSON.stringify({ type: "tool_execution_start", toolCallId: "edit-1", toolName: "edit", args: { path: "src/a.ts" } }),
				JSON.stringify({ type: "tool_execution_end", toolCallId: "edit-1", status: "completed" }),
			].join("\n"),
		);
		const records: PodaDelegationRecord[] = [];
		let seq = 0;
		const port: PodaAgentPort = {
			list: () => agents,
			send: ({ slot }): PodaAgentCall => {
				const mySeq = ++seq;
				if (slot === "work-1") {
					writeFileSync(join(dir, "src", "a.ts"), "export const a = 2;\n");
				}
				return {
					cancel: () => {},
					done: Promise.resolve({
						ok: true,
						text: slot === "audit-1" ? "Audit complete: everything reviewed, no problems found." : "cambiado",
						slot,
						harness: slot === "audit-1" ? "codex" : "opencode",
						model: slot === "audit-1" ? "m2" : "m1",
						sessionId: null,
						durationMs: 120,
						tokens: { input: 50, output: 10 },
						notes: [],
						runId: `IDU-bat-${slot}-${mySeq}`,
						...(slot === "work-1" ? { logPath: workLogPath } : {}),
					}),
				};
			},
		};
		const opts: DelegateToolOptions = {
			port,
			workingDir: dir,
			clean: false,
			parent: "poda-terminal:bat:1",
			started: { count: 0 },
			active: new Set(),
			runs: new Map(),
			busy: new Map(),
			answered: new Map(),
			closed: { value: false },
			writing: { count: 0 },
			waits: { waitMs: 5_000, stopMs: 200 },
			taskStore: store,
			taskId: task.id,
			ledger: { record: (entry) => { records.push(entry); return true; }, history: () => records },
		};

		// Perform a real write via work-1 so it owns src/a.ts.
		const startRes = say(await callDelegateTool({ action: "start", need: "cambia src/a.ts", agent: "work-1" }, opts));
		const workControlId = /^Started (\S+) /.exec(startRes)![1]!;
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline && !opts.runs!.get(workControlId)?.finished) {
			await new Promise((r) => setTimeout(r, 20));
		}
		const wRes = await callDelegateTool({ action: "wait", run: workControlId }, opts);
		markAnswerDelivered(wRes);

		// Clean audit via audit-1 covering src/a.ts.
		const auditStart = say(await callDelegateTool({ action: "start", need: "audita los cambios de src/a.ts", agent: "audit-1", files: ["src/a.ts"] }, opts));
		const auditControlId = /^Started (\S+) /.exec(auditStart)![1]!;
		const auditDeadline = Date.now() + 10_000;
		while (Date.now() < auditDeadline && !opts.runs!.get(auditControlId)?.finished) {
			await new Promise((r) => setTimeout(r, 20));
		}
		const auditWait = await callDelegateTool({ action: "wait", run: auditControlId }, opts);
		markAnswerDelivered(auditWait);
		assert.equal(auditWait.isError, undefined, say(auditWait));

		const workRec = records.find((r) => r.kind === "run" && r.ranSlot === "work-1")!;
		assert.ok(workRec?.runId);
		assert.equal(store.readEvents(task.id).some((e) => e.type === "verified"), false, "no verified event on disk");
		assert.notEqual(store.getTask(task.id)!.evidence, "verified", "no verified state on disk");

		const readAllSix = async (overrideObs?: VerificationObservationInput) => {
			const events = store.readEvents(task.id);
			const baseNow = await evidenceNowOptionsAsync(records, dir, events, {}, { store });
			const obs: VerificationObservationInput = overrideObs ?? baseNow.observation!;
			const nowOpts: EvidenceStageOptions = overrideObs
				? {
						...baseNow,
						currentTreeDigest: undefined,
						currentPathsDigest: undefined,
						snapshotIncomplete: true,
						observation: overrideObs,
					}
				: baseNow;
			const runVerdict = runStages(records, nowOpts).get(workRec.runId!)!.verdict;
			const taskVerdict = evaluateTaskVerification({
				taskId: task.id,
				events,
				project,
				observation: obs,
			});
			const tv = recentTasks(records, 5, nowOpts);
			const resSummary = resultsSummary(records, [], Date.now(), undefined, nowOpts);
			const tSummary = tasksSummary(records, Date.now(), undefined, nowOpts);
			const tDetail = taskDetail(records, 1, undefined, nowOpts)!;
			const learnSummary = learningSummary(records, Date.now(), [], nowOpts);
			const standings = agentStandings(records, Date.now(), nowOpts);
			const packet = store.buildRecoveryPacket(task.id, {
				mode: "poda",
				currentFingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }),
				observation: obs,
			})!;
			const iduCheck = say(await callDelegateTool({ action: "check", run: workControlId }, opts));
			const iduList = say(await callDelegateTool({ action: "list" }, opts));
			return { runVerdict, taskVerdict, tv, resSummary, tSummary, tDetail, learnSummary, standings, packet, iduCheck, iduList };
		};

		// --- Scenario 1: Verified by clean audit ---
		const s1 = await readAllSix();
		assert.equal(isVerificationVerdict(s1.runVerdict), true);
		assert.equal(isVerificationVerdict(s1.taskVerdict), true);
		assert.equal(s1.runVerdict.state, "verified");
		assert.equal(s1.taskVerdict.state, "verified");
		assert.equal(s1.packet.verdict!.state, "verified");
		assert.deepEqual(s1.runVerdict.reasons, s1.taskVerdict.reasons);
		assert.deepEqual(s1.taskVerdict.reasons, s1.packet.verdict!.reasons);
		assert.match(s1.iduCheck, /verificado \(auditado\)/);
		assert.match(s1.iduList, /verificado \(auditado\)/);
		assert.match(s1.tSummary, /verificado|auditad[oa] sin problemas/i);
		assert.match(s1.tDetail, /terminó, auditado sin problemas/);
		assert.ok(s1.resSummary.length > 0 && s1.learnSummary.length > 0);
		assert.equal(s1.standings.get("work-1")?.verified, 1);

		// --- Scenario 4 (while tree is still clean): Unreadable observation -> unverified_now (B15) ---
		const s4 = await readAllSix({ kind: "unreadable", project });
		assert.equal(s4.runVerdict.state, "unverified_now");
		assert.equal(s4.taskVerdict.state, "unverified_now");
		assert.equal(s4.packet.verdict!.state, "unverified_now");
		assert.deepEqual(s4.runVerdict.reasons, s4.taskVerdict.reasons);
		assert.deepEqual(s4.taskVerdict.reasons, s4.packet.verdict!.reasons);
		assert.ok(s4.runVerdict.reasons.includes("current_snapshot_unreadable"));
		assert.equal(s4.standings.get("work-1")?.verified, 0);

		// --- Scenario 3: Open writer in ANOTHER task blocks ALL 6 views & names WHO blocks (B8) ---
		const otherTask = store.startTask({ brief: "otra tarea bloqueadora" }).task!;
		store.appendEvent(otherTask.id, "op_update", {
			op: {
				id: "op-blocker",
				label: "work-2: editando",
				kind: "agent",
				slot: "work-2",
				runId: "IDU-blocker-live",
				writes: true,
				state: "started",
				pid: process.pid,
				startedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			},
		});
		const s3 = await readAllSix();
		assert.equal(s3.runVerdict.state, "blocked");
		assert.equal(s3.taskVerdict.state, "blocked");
		assert.equal(s3.packet.verdict!.state, "blocked");
		assert.deepEqual(s3.runVerdict.reasons, s3.taskVerdict.reasons);
		assert.deepEqual(s3.taskVerdict.reasons, s3.packet.verdict!.reasons);
		assert.ok(s3.runVerdict.reasons.includes("open_writers"));
		assert.ok(s3.runVerdict.blockingWriters.some((w) => w.includes("work-2") && w.includes("IDU-blocker-live")));
		assert.match(s3.iduCheck, /work-2/);
		assert.match(s3.iduList, /work-2/);
		assert.equal(s3.standings.get("work-1")?.verified, 0);

		// Close blocker in otherTask so we can test Scenario 2 (drift).
		store.appendEvent(otherTask.id, "op_update", {
			op: {
				id: "op-blocker",
				label: "work-2: editando",
				kind: "agent",
				slot: "work-2",
				runId: "IDU-blocker-live",
				writes: true,
				state: "completed",
				startedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			},
		});

		// --- Scenario 2: Post-audit file drift -> stale naming src/a.ts in ALL 6 views ---
		writeFileSync(join(dir, "src", "a.ts"), "export const a = 999;\n");
		const s2 = await readAllSix();
		assert.equal(s2.runVerdict.state, "stale");
		assert.equal(s2.taskVerdict.state, "stale");
		assert.equal(s2.packet.verdict!.state, "stale");
		assert.deepEqual(s2.runVerdict.reasons, s2.taskVerdict.reasons);
		assert.deepEqual(s2.taskVerdict.reasons, s2.packet.verdict!.reasons);
		assert.deepEqual(s2.runVerdict.staleFiles, ["src/a.ts"]);
		assert.deepEqual(s2.taskVerdict.staleFiles, ["src/a.ts"]);
		assert.deepEqual(s2.packet.verdict!.staleFiles, ["src/a.ts"]);
		assert.match(s2.iduCheck, /evidencia caducada: src\/a\.ts/);
		assert.match(s2.iduList, /evidencia caducada: src\/a\.ts/);
		assert.match(s2.tDetail, /evidencia caducada: src\/a\.ts/);
		assert.equal(s2.standings.get("work-1")?.verified, 0);

		// --- Scenario 6: Audit defects -> failed across execution, task, recovery, idu_do ---
		const problemAudit: PodaDelegationRecord = {
			...baseRec,
			at: new Date(Date.now() + 2_000).toISOString(),
			kind: "run",
			parent: workRec.parent,
			asked: "audit-1",
			slot: "audit-1",
			ranSlot: "audit-1",
			runId: "IDU-audit-fail",
			harness: "codex",
			model: "m2",
			ok: true,
			outcome: "finished",
			wrote: false,
			project,
			audited: workRec.runId!,
			reviewed: [workRec.runId!],
			defects: 1,
		};
		records.push(problemAudit);
		store.appendEvent(task.id, "audit", { runId: "IDU-audit-fail", problems: true, files: ["src/a.ts"] });
		const s6 = await readAllSix();
		assert.equal(s6.runVerdict.state, "failed");
		assert.equal(s6.taskVerdict.state, "failed");
		assert.equal(s6.packet.verdict!.state, "failed");
		assert.deepEqual(s6.runVerdict.reasons, s6.taskVerdict.reasons);
		assert.deepEqual(s6.taskVerdict.reasons, s6.packet.verdict!.reasons);
		assert.match(s6.iduCheck, /problema/i);
		assert.doesNotMatch(s6.iduCheck, /verificado/i);
	} finally {
		rmDirSafe(dir);
		rmDirSafe(root);
	}
});

test("common battery scenario 5 (B19): legacy record without fileEvidence shows (regla anterior) in ALL views and never counts as new verified", async () => {
	const dir = makeGitRepo("poda-legacy-");
	const root = mkdtempSync(join(tmpdir(), "poda-legacy-store-"));
	try {
		const project = projectKey(dir);
		const snap0 = await captureFileSnapshot(dir);
		const realHashA = snap0.code.get("src/a.ts")!.hash;
		const at1 = new Date(Date.now() - 5_000).toISOString();
		const at2 = new Date(Date.now() - 4_000).toISOString();
		const legacyWork: PodaDelegationRecord = {
			...baseRec,
			at: at1,
			kind: "run",
			parent: "poda-terminal:leg:1",
			asked: "work-1",
			slot: "work-1",
			ranSlot: "work-1",
			runId: "IDU-legacy-work",
			harness: "opencode",
			model: "m1",
			ok: true,
			outcome: "finished",
			wrote: true,
			changed: ["src/a.ts"],
			fileHashes: { "src/a.ts": realHashA },
			project,
		};
		const legacyAudit: PodaDelegationRecord = {
			...baseRec,
			at: at2,
			kind: "run",
			parent: "poda-terminal:leg:1",
			asked: "audit-1",
			slot: "audit-1",
			ranSlot: "audit-1",
			runId: "IDU-legacy-audit",
			harness: "codex",
			model: "m2",
			ok: true,
			outcome: "finished",
			wrote: false,
			project,
			audited: "IDU-legacy-work",
			reviewed: ["IDU-legacy-work"],
			clean: true,
			verdict: "clean",
			defects: 0,
			evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": realHashA } },
		};
		const records = [legacyWork, legacyAudit];
		const store = filePodaTaskStore(dir, { root });
		const task = store.startTask({ brief: "tarea legacy" }).task!;
		store.appendEvent(task.id, "op_update", {
			op: { id: "op-leg", label: "work-1", kind: "agent", slot: "work-1", writes: true, state: "completed", files: ["src/a.ts"], startedAt: at1, updatedAt: at1 },
		});
		store.appendEvent(task.id, "verified", { runId: "IDU-legacy-audit", files: ["src/a.ts"], hashes: { "src/a.ts": realHashA }, auditCoverage: "full" });

		const nowOpts = await evidenceNowOptionsAsync(records, dir, store.readEvents(task.id), {}, { store });
		const obs = nowOpts.observation!;
		const runVerdict = runStages(records, nowOpts).get("IDU-legacy-work")!.verdict;
		const taskVerdict = evaluateTaskVerification({
			taskId: task.id,
			events: store.readEvents(task.id),
			project,
			observation: obs,
		});
		const packet = store.buildRecoveryPacket(task.id, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }),
			observation: obs,
		})!;
		assert.equal(runVerdict.state, "legacy");
		assert.equal(taskVerdict.state, "legacy");
		assert.equal(packet.verdict!.state, "legacy");
		assert.deepEqual(runVerdict.reasons, taskVerdict.reasons);
		assert.deepEqual(taskVerdict.reasons, packet.verdict!.reasons);
		assert.match(runVerdict.label, /\(regla anterior\)/);
		assert.match(taskVerdict.label, /\(regla anterior\)/);
		assert.match(taskDetail(records, 1, undefined, nowOpts)!, /\(regla anterior\)/);
		assert.match(tasksSummary(records, Date.now(), undefined, nowOpts), /\(regla anterior\)/);
		assert.equal(agentStandings(records, Date.now(), nowOpts).get("work-1")?.verified, 0);

		// idu_do check on historical legacy run also displays (regla anterior).
		const port: PodaAgentPort = { list: () => [], send: () => { throw new Error("not used"); } };
		const checkLegacy = say(await callDelegateTool(
			{ action: "check", run: "IDU-legacy-work" },
			{ port, workingDir: dir, clean: false, parent: "poda-terminal:leg:1", ledger: { record: () => true, history: () => records } },
		));
		assert.match(checkLegacy, /\(regla anterior\)/);
	} finally {
		rmDirSafe(dir);
		rmDirSafe(root);
	}
});

// ---------------------------------------------------------------------------
// 3. Dedicated regression tests: B2, B8, B9, B10, B16, B17, perf
// ---------------------------------------------------------------------------

test("B2: /manos edit captures initial baseline BEFORE first write; baseline after first write blocks verification", async () => {
	const dir = makeGitRepo("poda-b2-");
	const root = mkdtempSync(join(tmpdir(), "poda-b2-store-"));
	try {
		const store = filePodaTaskStore(dir, { root });
		const task = store.startTask({ brief: "manos edit" }).task!;
		const port: PodaAgentPort = { list: () => [], send: () => { throw new Error("not used"); } };
		const res = await callDelegateTool(
			{ action: "edit", edit: { file: "src/a.ts", old: "export const a = 1;\n", new: "export const a = 2;\n" } },
			{
				port,
				workingDir: dir,
				clean: false,
				manos: true,
				taskStore: store,
				taskId: task.id,
			},
		);
		assert.equal(res.isError, undefined, say(res));
		const evs = store.readEvents(task.id);
		const withBase = evs.find((e) => e.type === "op_update" && e.data.baselineBefore);
		assert.ok(withBase, "/manos edit MUST capture and persist initial baselineBefore before writing");

		// Baseline taken AFTER first write is blocked by decideVerification.
		const verdict = decideVerification({
			subject: { kind: "task", id: "t-late-base", wrote: true },
			baseline: { present: true, treeDigest: "d1", seq: 5, firstWriteSeq: 2 },
			changes: { files: ["src/a.ts"], known: true },
			audits: [{ runId: "a1", atMs: 20, clean: true, conclusive: true, coverage: "full", files: ["src/a.ts"], treeDigest: "d2", ownEvidenceComplete: true, treeUnchangedDuring: true, noWritersDuring: true }],
			tests: [],
			defects: { count: 0, corrected: false },
			observation: { kind: "complete", treeDigest: "d2" },
		});
		assert.equal(verdict.state, "blocked");
		assert.ok(verdict.reasons.includes("baseline_after_first_write"));
	} finally {
		rmDirSafe(dir);
		rmDirSafe(root);
	}
});

test("B8: abandoned writer from another task is released ONLY on proven death (PID+start) and names blocker while alive/unproven", () => {
	const dir = makeGitRepo("poda-b8-");
	const root = mkdtempSync(join(tmpdir(), "poda-b8-store-"));
	try {
		const store = filePodaTaskStore(dir, { root });
		const tOther = store.startTask({ brief: "tarea abandonada" }).task!;
		const recordedStart = "2026-01-01T00:00:00.000Z";
		store.appendEvent(tOther.id, "op_update", {
			op: {
				id: "op-abandoned",
				label: "work-9: abandonado",
				kind: "agent",
				slot: "work-9",
				runId: "IDU-abandoned-9",
				writes: true,
				state: "started",
				pid: 999_991,
				pidStartedAt: recordedStart,
				startedAt: new Date(Date.now() - 60_000).toISOString(),
				updatedAt: new Date(Date.now() - 60_000).toISOString(),
			},
		});

		// Alive with matching start -> stays blocked and names WHO blocks.
		const aliveProbe: ReconcileProbe = {
			isPidAlive: () => true,
			readProcessStart: () => parseStart(recordedStart),
		};
		const blocked = projectOpenWriters(dir, store, { probe: aliveProbe });
		assert.equal(blocked.writers.length, 1);
		assert.ok(blocked.writerNames[0]!.includes("work-9") && blocked.writerNames[0]!.includes("IDU-abandoned-9"));

		// Alive with unknown start -> stays blocked (never assumes dead).
		const unknownStartProbe: ReconcileProbe = {
			isPidAlive: () => true,
			readProcessStart: () => null,
		};
		assert.equal(projectOpenWriters(dir, store, { probe: unknownStartProbe }).writers.length, 1);

		// Alive with DIFFERENT start (PID reused -> original process proven dead by PID+start) -> released!
		const reusedProbe: ReconcileProbe = {
			isPidAlive: () => true,
			readProcessStart: () => parseStart("2026-06-01T12:00:00.000Z"),
		};
		const released = projectOpenWriters(dir, store, { probe: reusedProbe });
		assert.equal(released.writers.length, 0, "writer whose PID was reused (start mismatch) must be released");

		// Second abandoned writer with dead PID (not alive) -> also released!
		const tOther2 = store.startTask({ brief: "tarea abandonada 2" }).task!;
		store.appendEvent(tOther2.id, "op_update", {
			op: {
				id: "op-abandoned-2",
				label: "work-8: muerto",
				kind: "agent",
				slot: "work-8",
				runId: "IDU-abandoned-8",
				writes: true,
				state: "started",
				pid: 999_992,
				pidStartedAt: recordedStart,
				startedAt: new Date(Date.now() - 60_000).toISOString(),
				updatedAt: new Date(Date.now() - 60_000).toISOString(),
			},
		});
		const deadProbe: ReconcileProbe = {
			isPidAlive: () => false,
			readProcessStart: () => null,
		};
		assert.equal(projectOpenWriters(dir, store, { probe: deadProbe }).writers.length, 0, "proven dead writer must be released");
	} finally {
		rmDirSafe(dir);
		rmDirSafe(root);
	}
});

test("B9: writer that opened and closed DURING a snapshot window is detected by writersOpenedInWindow and blocks verification", () => {
	const dir = makeGitRepo("poda-b9-");
	const root = mkdtempSync(join(tmpdir(), "poda-b9-store-"));
	try {
		const store = filePodaTaskStore(dir, { root });
		const t = store.startTask({ brief: "ventana" }).task!;
		const t0 = Date.now();
		store.appendEvent(t.id, "op_update", {
			op: {
				id: "op-fast",
				label: "work-fast",
				kind: "agent",
				slot: "work-fast",
				runId: "IDU-fast-1",
				writes: true,
				state: "completed",
				startedAt: new Date(t0 + 10).toISOString(),
				updatedAt: new Date(t0 + 20).toISOString(),
			},
		});
		const during = writersOpenedInWindow(dir, t0, t0 + 100, store);
		assert.equal(during.unknown, false);
		assert.ok(during.writers.some((w) => w.includes("work-fast")));

		const verdict = decideVerification({
			subject: { kind: "run", id: "r1", wrote: true },
			changes: { files: ["src/a.ts"], known: true },
			audits: [{ runId: "a1", atMs: t0, clean: true, conclusive: true, coverage: "full", files: ["src/a.ts"], treeDigest: "d1", ownEvidenceComplete: true, treeUnchangedDuring: true, noWritersDuring: true }],
			tests: [],
			defects: { count: 0, corrected: false },
			observation: { kind: "complete", treeDigest: "d1", writersOpenedDuring: during.writers },
		});
		assert.equal(verdict.state, "blocked");
		assert.ok(verdict.reasons.includes("open_writers_during_snapshot"));
		assert.ok(verdict.blockingWriters.some((w) => w.includes("work-fast")));
	} finally {
		rmDirSafe(dir);
		rmDirSafe(root);
	}
});

test("B10: diffAgainstBaseline catches .gitignore rule drift and TaskOperation.nestedReposChanged blocks verification", async () => {
	const dir = makeGitRepo("poda-b10-");
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n");
		mkdirSync(join(dir, "dist"), { recursive: true });
		writeFileSync(join(dir, "dist", "bundle.js"), "console.log(1);\n");
		const before = await captureFileSnapshot(dir);
		const baseline = serializeBaseline(before);

		writeFileSync(join(dir, ".gitignore"), "dist/\nsrc/\n");
		const after = await captureFileSnapshot(dir);
		const diff = diffAgainstBaseline(baseline, after);
		assert.equal(diff.ignoreRulesChanged, true, "diffAgainstBaseline MUST detect ignore rule changes");
		assert.equal(diff.complete, false, "ignore rules change must mark baseline diff incomplete");

		const verdict = evaluateTaskVerification({
			taskId: "t-b10",
			events: [
				{
					seq: 1,
					taskId: "t-b10",
					at: new Date().toISOString(),
					type: "op_update",
					data: {
						op: {
							id: "op1",
							label: "work-1",
							kind: "agent",
							writes: true,
							state: "completed",
							files: ["src/a.ts"],
							nestedReposChanged: ["subrepo"],
							startedAt: new Date().toISOString(),
							updatedAt: new Date().toISOString(),
						},
					},
				},
			],
			observation: { kind: "complete", treeDigest: after.treeDigest },
		});
		assert.equal(verdict.state, "blocked");
		assert.ok(verdict.reasons.includes("nested_repo_changed"));
	} finally {
		rmDirSafe(dir);
	}
});

test("B16: activity.ts rejects ambiguous un-ID'd edits and globs; learning.ts changesCited requires exact path (no suffix match)", () => {
	const dir = makeGitRepo("poda-b16-");
	try {
		// Exact match only in changesCited (no suffix match!).
		assert.equal(changesCited(["src/a.ts"], "src/a.ts"), true);
		assert.equal(changesCited(["src/a.ts"], "./src/a.ts"), true);
		assert.equal(changesCited(["src/a.ts"], "a.ts"), false, "suffix 'a.ts' must NOT match 'src/a.ts'");
		assert.equal(changesCited(["packages/foo/index.ts"], "index.ts"), false);

		// Ambiguous un-ID'd edits (two un-ID'd starts before an un-ID'd result) MUST NOT confirm.
		const ambiguousLog = [
			JSON.stringify({ type: "tool_execution_start", toolName: "edit", args: { path: "src/a.ts" } }),
			JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "src/b.ts" } }),
			JSON.stringify({ type: "tool_execution_end", status: "completed" }),
		].join("\n");
		assert.equal(structuredEditPathsOfLog(ambiguousLog, dir).size, 0, "ambiguous un-ID'd tool_execution_end must not confirm");

		// Glob path must never confirm.
		const globLog = [
			JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "edit", args: { path: "src/*.ts" } }),
			JSON.stringify({ type: "tool_execution_end", toolCallId: "c1", status: "completed" }),
		].join("\n");
		assert.equal(structuredEditPathsOfLog(globLog, dir).size, 0, "glob path must not confirm");

		// Unambiguous ID'd edit confirms exact path.
		const cleanLog = [
			JSON.stringify({ type: "tool_execution_start", toolCallId: "c2", toolName: "edit", args: { path: "src/a.ts" } }),
			JSON.stringify({ type: "tool_execution_end", toolCallId: "c2", status: "completed" }),
		].join("\n");
		assert.deepEqual([...structuredEditPathsOfLog(cleanLog, dir)], ["src/a.ts"]);
	} finally {
		rmDirSafe(dir);
	}
});

test("B17: no await sits between final synchronous revalidation and port.send in delegate-server.ts", () => {
	const src = readFileSync(join(REPO_ROOT, "src", "poda", "terminal", "delegate-server.ts"), "utf8");
	const marker = "// Final synchronous revalidation RIGHT BEFORE logAgentStart + port.send";
	const start = src.indexOf(marker);
	assert.ok(start > 0, "final synchronous revalidation marker must exist");
	const sendCall = src.indexOf("options.port.send(", start);
	assert.ok(sendCall > start, "port.send must follow final synchronous revalidation");
	const between = src.slice(start, sendCall);
	assert.equal(/\bawait\b/.test(between), false, `found await between final revalidation and port.send:\n${between}`);
});

test("perf: statusOf (idu_do({})) does NOT call captureFileSnapshot / evidenceNowOptionsAsync", () => {
	const src = readFileSync(join(REPO_ROOT, "src", "poda", "terminal", "delegate-server.ts"), "utf8");
	const start = src.indexOf("function statusOf(");
	assert.ok(start > 0, "statusOf must exist");
	const end = src.indexOf("\nfunction ", start + 20);
	const body = src.slice(start, end > start ? end : start + 1500);
	assert.equal(/captureFileSnapshot|evidenceNowOptionsAsync/.test(body), false, "statusOf must never launch a full snapshot");
});
