/**
 * #872 unión de decisión y captura:
 *  - 2a: operative/operativeChanged fuera de treeDigest, en verdict.scope y visible en las 6 vistas;
 *        configuración .idu bloquea igual que .git/config (con y sin git).
 *  - 2b: evidence-now.ts busca con fileKey (sin falsos "missing" por mayúsculas en Windows).
 *  - 2c: cloud_dehydrated y submódulo incompleto llegan a la decisión como "no se pudo comprobar"
 *        (unverified_now / blocked), nunca "stale" (caducado) ni "unchanged" (sin cambios).
 *  - 3: recorrido completo por idu_do con agentes simulados (1 y 4 a la vez):
 *       trabajo -> auditoría limpia -> verificado en las 6 vistas;
 *       cambio de 1 byte con mismo tamaño y misma fecha (utimes) -> caducado en las 6 vistas nombrando el archivo;
 *       escritor que abre y cierra durante la foto -> no verificado;
 *       escritura por consola no declarada -> no verificado.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort } from "../src/poda/terminal/agents.js";
import { callDelegateTool, markAnswerDelivered, type DelegateToolOptions, type DelegateToolResult } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { evidenceNowOptionsAsync, projectKey } from "../src/poda/terminal/evidence-now.js";
import { captureFileSnapshot, diffFileSnapshots, type CaptureOptions } from "../src/poda/terminal/file-evidence.js";
import { agentStandings, learningSummary, runStages, type EvidenceStageOptions } from "../src/poda/terminal/learning.js";
import { resultsSummary } from "../src/poda/terminal/results.js";
import { buildTaskFingerprint, evaluateTaskVerification, filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";
import { recentTasks, taskDetail, tasksSummary } from "../src/poda/terminal/task-view.js";
import { decideVerification } from "../src/poda/terminal/verification-decision.js";

const say = (result: DelegateToolResult): string => result.content[0]!.text;

function rmDirSafe(dir: string): void {
	for (let i = 0; i < 6; i++) {
		try {
			rmSync(dir, { recursive: true, force: true });
			return;
		} catch {
			// Windows brief handle release
		}
	}
}

function makeGitRepo(prefix: string, extraFiles: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	spawnSync("git", ["-C", dir, "init", "-q", "-b", "main"], { windowsHide: true });
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "a.ts"), "export const a = 100;\n");
	writeFileSync(join(dir, "src", "b.ts"), "export const b = 100;\n");
	for (const [rel, content] of Object.entries(extraFiles)) {
		const full = join(dir, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
	spawnSync("git", ["-C", dir, "add", "-A"], { windowsHide: true });
	spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--no-verify", "-q", "-m", "init"], { windowsHide: true });
	return dir;
}

async function waitRunFinish(opts: DelegateToolOptions, controlId: string, timeoutMs = 15_000): Promise<DelegateToolResult> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline && !opts.runs!.get(controlId)?.finished) {
		await new Promise((r) => setTimeout(r, 15));
	}
	const res = await callDelegateTool({ action: "wait", run: controlId }, opts);
	markAnswerDelivered(res);
	return res;
}

test("2a: operative/operativeChanged fuera de treeDigest, en verdict.scope y visible en todas las vistas; .idu config bloquea igual que .git/config", async () => {
	const dir = makeGitRepo("poda-u2a-", { ".gitignore": ".codegraph/\n.idu/\n*.log\n" });
	const root = mkdtempSync(join(tmpdir(), "poda-u2a-store-"));
	try {
		mkdirSync(join(dir, ".codegraph"), { recursive: true });
		mkdirSync(join(dir, ".idu", "runtime"), { recursive: true });
		mkdirSync(join(dir, ".idu", "profiles"), { recursive: true });
		writeFileSync(join(dir, ".codegraph", "idx.txt"), "v1\n");
		writeFileSync(join(dir, ".idu", "runtime", "state.json"), '{"v":1}\n');
		writeFileSync(join(dir, ".idu", "profiles", "work.json"), '{"model":"m1"}\n');

		const project = projectKey(dir);
		const store = filePodaTaskStore(dir, { root });
		const task = store.startTask({ brief: "prueba operativa 2a" }).task!;
		const agents: PodaAgentInfo[] = [
			{ slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true },
			{ slot: "audit-1", harness: "codex", model: "m2", effort: null, role: "Auditoría", canWrite: false },
		];
		const workLogPath = join(root, "work-1.jsonl");
		writeFileSync(
			workLogPath,
			[
				JSON.stringify({ type: "tool_execution_start", toolCallId: "e1", toolName: "edit", args: { path: "src/a.ts" } }),
				JSON.stringify({ type: "tool_execution_end", toolCallId: "e1", status: "completed" }),
			].join("\n"),
		);
		const records: PodaDelegationRecord[] = [];
		let seq = 0;
		const port: PodaAgentPort = {
			list: () => agents,
			send: ({ slot }): PodaAgentCall => {
				const mySeq = ++seq;
				if (slot === "work-1") {
					writeFileSync(join(dir, "src", "a.ts"), "export const a = 200;\n");
					writeFileSync(join(dir, ".codegraph", "idx.txt"), "v2-updated\n");
					writeFileSync(join(dir, "run.log"), "ok line 1\n");
				}
				return {
					cancel: () => {},
					done: Promise.resolve({
						ok: true,
						text: slot === "audit-1" ? "Audit complete: everything reviewed, no problems found." : "listo",
						slot,
						harness: slot === "audit-1" ? "codex" : "opencode",
						model: slot === "audit-1" ? "m2" : "m1",
						sessionId: null,
						durationMs: 40,
						tokens: { input: 20, output: 10 },
						notes: [],
						runId: `IDU-u2a-${slot}-${mySeq}`,
						...(slot === "work-1" ? { logPath: workLogPath } : {}),
					}),
				};
			},
		};
		const opts: DelegateToolOptions = {
			port,
			workingDir: dir,
			clean: false,
			parent: "poda-terminal:u2a:1",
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

		const wStart = say(await callDelegateTool({ action: "start", need: "actualiza src/a.ts", agent: "work-1" }, opts));
		const wId = /^Started (\S+) /.exec(wStart)![1]!;
		await waitRunFinish(opts, wId);

		const aStart = say(await callDelegateTool({ action: "start", need: "audita los cambios de src/a.ts", agent: "audit-1", files: ["src/a.ts"] }, opts));
		const aId = /^Started (\S+) /.exec(aStart)![1]!;
		await waitRunFinish(opts, aId);

		// Mutate operative AFTER audit: treeDigest MUST remain identical and verification MUST remain verified!
		const snapBeforeOp = await captureFileSnapshot(dir);
		writeFileSync(join(dir, ".codegraph", "idx.txt"), "v3-after-audit\n");
		const snapAfterOp = await captureFileSnapshot(dir);
		assert.equal(snapBeforeOp.treeDigest, snapAfterOp.treeDigest, "operative queda fuera de treeDigest");

		const workRec = records.find((r) => r.kind === "run" && r.ranSlot === "work-1")!;
		const events = store.readEvents(task.id);
		const nowOpts = await evidenceNowOptionsAsync(records, dir, events, {}, { store });
		const runVerdict = runStages(records, nowOpts).get(workRec.runId!)!.verdict;
		const taskVerdict = evaluateTaskVerification({ taskId: task.id, events, project, observation: nowOpts.observation! });
		const resSummary = resultsSummary(records, [], Date.now(), undefined, nowOpts);
		const tSummary = tasksSummary(records, Date.now(), undefined, nowOpts);
		const tDetail = taskDetail(records, 1, undefined, nowOpts)!;
		const learnSummary = learningSummary(records, Date.now(), [], nowOpts);
		const packet = store.buildRecoveryPacket(task.id, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }),
			observation: nowOpts.observation!,
		})!;
		const iduCheck = say(await callDelegateTool({ action: "check", run: wId }, opts));
		const iduList = say(await callDelegateTool({ action: "list" }, opts));

		assert.equal(runVerdict.state, "verified", `runVerdict=${JSON.stringify({ state: runVerdict.state, reasons: runVerdict.reasons, label: runVerdict.label, records: records.map((r) => ({ slot: r.ranSlot, ok: r.ok, clean: r.clean, verdict: r.verdict, audited: r.audited, evidence: r.evidence })) })}`);
		assert.equal(taskVerdict.state, "verified");
		assert.equal(packet.verdict!.state, "verified");
		for (const v of [runVerdict, taskVerdict, packet.verdict!]) {
			assert.ok(v.scope.operative.includes(".codegraph"), "operative en verdict.scope");
			assert.ok(v.scope.operativeChanged.includes(".codegraph"), "operativeChanged en verdict.scope");
			assert.match(v.scope.note ?? "", /operativo fuera del código.*\.codegraph/);
		}
		assert.match(resSummary, /operativo fuera del código.*\.codegraph/i);
		assert.match(tSummary, /operativo fuera del código.*\.codegraph/i);
		assert.match(tDetail, /operativo fuera del código.*\.codegraph/i);
		assert.match(learnSummary, /operativo fuera del código.*\.codegraph/i);
		assert.match(packet.text, /operativo fuera del código.*\.codegraph/i);
		assert.match(iduCheck, /operativo fuera del código.*\.codegraph/i);
		assert.match(iduList, /operativo fuera del código.*\.codegraph/i);

		// .idu config blocks identically to .git/config (in git repo AND in non-git dir)
		const bGit = await captureFileSnapshot(dir);
		writeFileSync(join(dir, ".idu", "profiles", "work.json"), '{"model":"m-hacked"}\n');
		const aGit = await captureFileSnapshot(dir);
		const diffIduGit = diffFileSnapshots(bGit, aGit);
		assert.equal(diffIduGit.blocksVerification, true);
		assert.ok(diffIduGit.gitProtectedChanged.some((p) => p.startsWith(".idu/profiles")));

		const blockedVerdict = decideVerification({
			subject: { kind: "run", id: "r-idu", outcome: "finished", wrote: true },
			changes: { files: ["src/a.ts"], known: true },
			inventory: {
				incomplete: false,
				gitProtectedChanged: diffIduGit.gitProtectedChanged,
			},
			audits: [],
			tests: [],
			defects: { count: 0, corrected: false },
			observation: { kind: "none" },
		});
		assert.equal(blockedVerdict.state, "blocked");
		assert.ok(blockedVerdict.reasons.includes("git_protected_changed"));
		assert.match(blockedVerdict.label, /\.idu\/profiles/);

		// Non-git directory with .idu config must also block identically
		const nonGit = mkdtempSync(join(tmpdir(), "poda-u2a-nongit-"));
		try {
			mkdirSync(join(nonGit, ".idu", "config"), { recursive: true });
			writeFileSync(join(nonGit, "app.ts"), "export const x = 1;\n");
			writeFileSync(join(nonGit, ".idu", "config", "policy.json"), '{"allow":false}\n');
			const bn = await captureFileSnapshot(nonGit);
			writeFileSync(join(nonGit, ".idu", "config", "policy.json"), '{"allow":true}\n');
			const an = await captureFileSnapshot(nonGit);
			const dn = diffFileSnapshots(bn, an);
			assert.equal(dn.blocksVerification, true);
			assert.ok(dn.gitProtectedChanged.some((p) => p.startsWith(".idu/config")));
		} finally {
			rmDirSafe(nonGit);
		}
	} finally {
		rmDirSafe(dir);
		rmDirSafe(root);
	}
});

test("2b: evidenceNowOptionsAsync usa fileKey y no da falsos 'missing' por mayúsculas en Windows", async () => {
	const dir = makeGitRepo("poda-u2b-");
	try {
		const snap = await captureFileSnapshot(dir);
		assert.equal(snap.complete, true);
		const actualHash = snap.code.get("src/a.ts")!.hash;
		const project = projectKey(dir);
		const history: PodaDelegationRecord[] = [
			{
				v: 1,
				kind: "run",
				at: new Date().toISOString(),
				parent: "poda-terminal:u2b:1",
				asked: "audit-1",
				slot: "audit-1",
				ranSlot: "audit-1",
				project,
				words: [],
				needHash: "h",
				files: 1,
				labels: [],
				evidence: {
					coverage: "full",
					files: ["SRC/A.ts"],
					hashes: { "SRC/A.ts": actualHash, "src\\B.ts": snap.code.get("src/b.ts")!.hash },
					treeDigest: snap.treeDigest,
				},
			},
		];
		const nowOpts = await evidenceNowOptionsAsync(history, dir);
		if (process.platform === "win32") {
			assert.equal(nowOpts.currentHashes?.["SRC/A.ts"], actualHash, "case-insensitive lookup via fileKey on Windows");
			assert.equal(nowOpts.currentHashes?.["src\\B.ts"], snap.code.get("src/b.ts")!.hash, "backslash normalized via fileKey");
		} else {
			assert.equal(nowOpts.currentHashes?.["src\\B.ts"] !== undefined, true);
		}
	} finally {
		rmDirSafe(dir);
	}
});

test("2c: cloud_dehydrated y submódulo incompleto llegan a la decisión como 'no se pudo comprobar', nunca 'caducado' ni 'sin cambios'", async () => {
	const dir = makeGitRepo("poda-u2c-");
	try {
		writeFileSync(join(dir, "cloud.bin"), "placeholder\n");
		mkdirSync(join(dir, "sub", ".git"), { recursive: true });
		for (let i = 0; i < 30; i++) writeFileSync(join(dir, "sub", `f${i}.txt`), `x${i}\n`);
		const project = projectKey(dir);

		// Case 1: cloud_dehydrated during current observation (audited run AND zero-change run)
		const cloudNow = await evidenceNowOptionsAsync([], dir, [], {
			isCloudPlaceholder: (full) => full.replace(/\\/g, "/").endsWith("cloud.bin"),
		});
		assert.equal(cloudNow.observation?.kind, "unreadable");
		assert.ok(cloudNow.observation?.unreadableReasons?.includes("cloud_dehydrated"));

		const vCloudAudited = decideVerification({
			subject: { kind: "run", id: "r1", project, outcome: "finished", atMs: 100, wrote: true },
			changes: { files: ["src/a.ts"], known: true, leftHashes: { "src/a.ts": "h1" } },
			audits: [{ runId: "a1", atMs: 200, clean: true, conclusive: true, coverage: "full", files: ["src/a.ts"], hashes: { "src/a.ts": "h1" }, treeDigest: "d1", ownEvidenceComplete: true, treeUnchangedDuring: true, noWritersDuring: true, project }],
			tests: [],
			defects: { count: 0, corrected: false },
			observation: cloudNow.observation!,
		});
		assert.equal(vCloudAudited.state, "unverified_now");
		assert.notEqual(vCloudAudited.state, "stale");
		assert.notEqual(vCloudAudited.state, "unchanged");
		assert.ok(vCloudAudited.reasons.includes("current_snapshot_unreadable"));
		assert.ok(vCloudAudited.reasons.includes("cloud_dehydrated"));

		// Even with 0 changes, unreadable cloud snapshot MUST NOT say "sin cambios" ("unchanged")!
		const vCloudZero = decideVerification({
			subject: { kind: "run", id: "r0", project, outcome: "finished", atMs: 100, wrote: false },
			changes: { files: [], known: true },
			audits: [],
			tests: [],
			defects: { count: 0, corrected: false },
			observation: cloudNow.observation!,
		});
		assert.equal(vCloudZero.state, "unverified_now");
		assert.notEqual(vCloudZero.state, "unchanged");
		assert.ok(vCloudZero.reasons.includes("cloud_dehydrated"));

		// Case 2: truncated submodule during current observation
		const subNow = await evidenceNowOptionsAsync([], dir, [], {
			limits: { maxGeneratedEntries: 5, maxGeneratedMs: 60_000, maxMs: 60_000 },
		});
		assert.equal(subNow.observation?.kind, "unreadable");
		assert.ok(subNow.observation?.unreadableReasons?.includes("submodule_incomplete"));

		const vSubAudited = decideVerification({
			subject: { kind: "run", id: "r2", project, outcome: "finished", atMs: 100, wrote: true },
			changes: { files: ["src/a.ts"], known: true, leftHashes: { "src/a.ts": "h1" } },
			audits: [{ runId: "a2", atMs: 200, clean: true, conclusive: true, coverage: "full", files: ["src/a.ts"], hashes: { "src/a.ts": "h1" }, treeDigest: "d1", ownEvidenceComplete: true, treeUnchangedDuring: true, noWritersDuring: true, project }],
			tests: [],
			defects: { count: 0, corrected: false },
			observation: subNow.observation!,
		});
		assert.equal(vSubAudited.state, "unverified_now");
		assert.notEqual(vSubAudited.state, "stale");
		assert.notEqual(vSubAudited.state, "unchanged");
		assert.ok(vSubAudited.reasons.includes("submodule_incomplete"));

		const vSubZero = decideVerification({
			subject: { kind: "run", id: "r3", project, outcome: "finished", atMs: 100, wrote: false },
			changes: { files: [], known: true },
			audits: [],
			tests: [],
			defects: { count: 0, corrected: false },
			observation: subNow.observation!,
		});
		assert.equal(vSubZero.state, "unverified_now");
		assert.notEqual(vSubZero.state, "unchanged");
		assert.ok(vSubZero.reasons.includes("submodule_incomplete"));
	} finally {
		rmDirSafe(dir);
	}
});

async function runFullIduDoJourney(concurrency: 1 | 4): Promise<void> {
	const dir = makeGitRepo("poda-e2e-");
	const root = mkdtempSync(join(tmpdir(), "poda-e2e-store-"));
	try {
		for (let i = 1; i <= concurrency; i++) {
			writeFileSync(join(dir, "src", `f${i}.ts`), `export const f${i} = 100;\n`);
		}
		spawnSync("git", ["-C", dir, "add", "-A"], { windowsHide: true });
		spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--no-verify", "-q", "-m", "files"], { windowsHide: true });

		const project = projectKey(dir);
		const store = filePodaTaskStore(dir, { root });
		const task = store.startTask({ brief: `recorrido completo ${concurrency} agentes` }).task!;

		const agents: PodaAgentInfo[] = [];
		for (let i = 1; i <= concurrency; i++) {
			agents.push({ slot: `work-${i}`, harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true });
		}
		agents.push({ slot: "audit-1", harness: "codex", model: "m2", effort: null, role: "Auditoría", canWrite: false });

		const records: PodaDelegationRecord[] = [];
		let seq = 0;
		let shellUndeclaredMode = false;

		const port: PodaAgentPort = {
			list: () => agents,
			send: ({ slot }): PodaAgentCall => {
				const mySeq = ++seq;
				let logPath: string | undefined;
				if (slot.startsWith("work-")) {
					const idx = Number(slot.split("-")[1]);
					const rel = `src/f${idx}.ts`;
					if (shellUndeclaredMode) {
						// Undeclared console/shell write: agent mutates disk without structured edit in log!
						writeFileSync(join(dir, "src", "b.ts"), `export const b = ${200 + mySeq};\n`);
						logPath = join(root, `shell-${mySeq}.jsonl`);
						writeFileSync(logPath, JSON.stringify({ type: "tool_execution_start", toolCallId: `sh-${mySeq}`, toolName: "bash", args: { command: "echo hi" } }) + "\n");
					} else {
						const fullTarget = join(dir, rel);
						writeFileSync(fullTarget, `export const f${idx} = 200;\n`);
						// Stamp an exact integer-second mtime so NTFS utimesSync restores bit-identical mtimeNs later.
						const fixed = new Date(1_700_000_000_000);
						utimesSync(fullTarget, fixed, fixed);
						logPath = join(root, `work-${idx}-${mySeq}.jsonl`);
						writeFileSync(
							logPath,
							[
								JSON.stringify({ type: "tool_execution_start", toolCallId: `ed-${mySeq}`, toolName: "edit", args: { path: rel } }),
								JSON.stringify({ type: "tool_execution_end", toolCallId: `ed-${mySeq}`, status: "completed" }),
							].join("\n"),
						);
					}
				}
				return {
					cancel: () => {},
					done: new Promise((resolveDone) =>
						setTimeout(() => {
							resolveDone({
								ok: true,
								text: slot === "audit-1" ? "Audit complete: everything reviewed, no problems found." : "hecho",
								slot,
								harness: slot === "audit-1" ? "codex" : "opencode",
								model: slot === "audit-1" ? "m2" : "m1",
								sessionId: null,
								durationMs: 25,
								tokens: { input: 30, output: 10 },
								notes: [],
								runId: `IDU-e2e-${concurrency}-${slot}-${mySeq}`,
								...(logPath ? { logPath } : {}),
							});
						}, 15),
					),
				};
			},
		};

		const opts: DelegateToolOptions = {
			port,
			workingDir: dir,
			clean: false,
			parent: `poda-terminal:e2e-${concurrency}:1`,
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

		// 1) Start 1 or 4 work agents concurrently, wait for all
		const controlIds: string[] = [];
		const starts = await Promise.all(
			Array.from({ length: concurrency }, (_, i) =>
				callDelegateTool({ action: "start", need: `cambia src/f${i + 1}.ts`, agent: `work-${i + 1}` }, opts),
			),
		);
		for (const s of starts) {
			const m = /^Started (\S+) /.exec(say(s));
			assert.ok(m, `expected Started id, got: ${say(s)}`);
			controlIds.push(m![1]!);
		}
		for (const cid of controlIds) {
			const wRes = await waitRunFinish(opts, cid);
			assert.equal(wRes.isError, undefined, say(wRes));
		}

		const targetFiles = Array.from({ length: concurrency }, (_, i) => `src/f${i + 1}.ts`);
		// 2) Clean audit covering all changed files
		const auditStart = say(await callDelegateTool({ action: "start", need: "audita todos los cambios", agent: "audit-1", files: targetFiles }, opts));
		const auditCid = /^Started (\S+) /.exec(auditStart)![1]!;
		const auditWait = await waitRunFinish(opts, auditCid);
		assert.equal(auditWait.isError, undefined, say(auditWait));

		const work1Rec = records.find((r) => r.kind === "run" && r.ranSlot === "work-1")!;
		const work1Cid = controlIds[0]!;

		const readSixViews = async (captureOpts: CaptureOptions = {}) => {
			const events = store.readEvents(task.id);
			const nowOpts = await evidenceNowOptionsAsync(records, dir, events, captureOpts, { store });
			const runVerdict = runStages(records, nowOpts).get(work1Rec.runId!)!.verdict;
			const taskVerdict = evaluateTaskVerification({ taskId: task.id, events, project, observation: nowOpts.observation! });
			const resSummary = resultsSummary(records, [], Date.now(), undefined, nowOpts);
			const tSummary = tasksSummary(records, Date.now(), undefined, nowOpts);
			const tDetail = taskDetail(records, 1, undefined, nowOpts)!;
			const learnSummary = learningSummary(records, Date.now(), [], nowOpts);
			const standings = agentStandings(records, Date.now(), nowOpts);
			const packet = store.buildRecoveryPacket(task.id, {
				mode: "poda",
				currentFingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }),
				observation: nowOpts.observation!,
			})!;
			const prevFE = opts.fileEvidence;
			(opts as { fileEvidence?: CaptureOptions }).fileEvidence = captureOpts;
			let iduCheck = "";
			let iduList = "";
			try {
				iduCheck = say(await callDelegateTool({ action: "check", run: work1Cid }, opts));
				iduList = say(await callDelegateTool({ action: "list" }, opts));
			} finally {
				(opts as { fileEvidence?: CaptureOptions }).fileEvidence = prevFE;
			}
			return { runVerdict, taskVerdict, resSummary, tSummary, tDetail, learnSummary, standings, packet, iduCheck, iduList };
		};

		// Step A: verified in all 6 views
		const v1 = await readSixViews();
		assert.equal(v1.runVerdict.state, "verified", `v1.runVerdict=${JSON.stringify({ state: v1.runVerdict.state, reasons: v1.runVerdict.reasons, label: v1.runVerdict.label, records: records.map((r) => ({ slot: r.ranSlot, ok: r.ok, clean: r.clean, verdict: r.verdict, audited: r.audited, reviewed: r.reviewed, evidence: r.evidence, changed: r.changed })) })}`);
		assert.equal(v1.taskVerdict.state, "verified");
		assert.equal(v1.packet.verdict!.state, "verified");
		// With 1 exclusive writer, agent reputation credits verified=1; with 4 concurrent writers (exclusive=false),
		// individual agent reputation is NOT credited (only task/views verify the resulting tree).
		assert.equal(v1.standings.get("work-1")?.verified, concurrency === 1 ? 1 : 0);
		assert.match(v1.iduCheck, /verificado \(auditado\)/);
		assert.match(v1.iduList, /verificado \(auditado\)/);
		assert.match(v1.tSummary, /auditad[oa] sin problemas/i);
		assert.match(v1.tDetail, /auditado sin problemas/i);

		// Step B: writer that opens and closes DURING the snapshot -> NOT verified (blocked)
		const transientTask = store.startTask({ brief: "escritor fugaz durante la foto" }).task!;
		let pulsed = false;
		const vDuring = await readSixViews({
			afterWalk: () => {
				if (pulsed) return;
				pulsed = true;
				const t0 = new Date().toISOString();
				store.appendEvent(transientTask.id, "op_update", {
					op: { id: "op-pulse", label: "work-9: fugaz", kind: "agent", slot: "work-9", runId: "IDU-pulse", writes: true, state: "started", pid: process.pid, startedAt: t0, updatedAt: t0 },
				});
				const t1 = new Date().toISOString();
				store.appendEvent(transientTask.id, "op_update", {
					op: { id: "op-pulse", label: "work-9: fugaz", kind: "agent", slot: "work-9", runId: "IDU-pulse", writes: true, state: "completed", pid: process.pid, startedAt: t0, updatedAt: t1 },
				});
			},
		});
		assert.equal(pulsed, true);
		assert.equal(vDuring.runVerdict.state, "blocked");
		assert.equal(vDuring.taskVerdict.state, "blocked");
		assert.equal(vDuring.packet.verdict!.state, "blocked");
		assert.ok(vDuring.runVerdict.reasons.includes("open_writers_during_snapshot"));
		assert.equal(vDuring.standings.get("work-1")?.verified, 0);

		// Wait 10ms so the transient window is strictly before the next snapshot
		await new Promise((r) => setTimeout(r, 15));

		// Step C: 1-byte change with SAME SIZE and SAME MTIME (utimesSync) -> stale in ALL 6 views and names src/f1.ts!
		const targetFile = join(dir, "src", "f1.ts");
		const origStat = statSync(targetFile, { bigint: true });
		const origText = "export const f1 = 200;\n";
		const mutatedText = "export const f1 = 201;\n"; // exact same byte length (1 byte changed)
		assert.equal(BigInt(Buffer.byteLength(mutatedText)), origStat.size);
		writeFileSync(targetFile, mutatedText);
		utimesSync(targetFile, new Date(Number(origStat.atimeMs)), new Date(Number(origStat.mtimeMs)));
		const afterStat = statSync(targetFile, { bigint: true });
		assert.equal(afterStat.size, origStat.size);
		assert.equal(afterStat.mtimeNs, origStat.mtimeNs);

		const vStale = await readSixViews();
		assert.equal(vStale.runVerdict.state, "stale");
		assert.equal(vStale.taskVerdict.state, "stale");
		assert.equal(vStale.packet.verdict!.state, "stale");
		assert.ok(vStale.runVerdict.staleFiles.includes("src/f1.ts"), `run staleFiles: ${vStale.runVerdict.staleFiles}`);
		assert.ok(vStale.taskVerdict.staleFiles.includes("src/f1.ts"), `task staleFiles: ${vStale.taskVerdict.staleFiles}`);
		assert.ok(vStale.packet.verdict!.staleFiles.includes("src/f1.ts"));
		assert.equal(vStale.standings.get("work-1")?.verified, 0);
		assert.match(vStale.iduCheck, /caducad[ao].*src\/f1\.ts/i);
		assert.match(vStale.iduList, /caducad[ao].*src\/f1\.ts/i);
		assert.match(vStale.tSummary, /src\/f1\.ts/);
		assert.match(vStale.tDetail, /src\/f1\.ts/);
		assert.match(vStale.packet.text, /src\/f1\.ts/);
		assert.ok(!vStale.resSummary.includes("1 sin problemas"), "/resultados no cuenta el trabajo caducado como verificado");
		assert.match(vStale.learnSummary, /0 trabajos quedaron verificados/);

		// Restore src/f1.ts to clean audited state before testing undeclared console write
		writeFileSync(targetFile, origText);

		// Step D: undeclared console/shell write via work-1 -> NOT verified!
		shellUndeclaredMode = true;
		const shStart = say(await callDelegateTool({ action: "start", need: "ejecuta comando", agent: "work-1" }, opts));
		const shCid = /^Started (\S+) /.exec(shStart)![1]!;
		await waitRunFinish(opts, shCid);
		const shRec = records.filter((r) => r.kind === "run" && r.ranSlot === "work-1").at(-1)!;
		assert.ok(shRec.changed?.includes("src/b.ts"), "el cambio por consola no declarado queda detectado por huella");
		assert.equal(shRec.fileEvidence?.state, "changed_observed");
		assert.ok((shRec.fileEvidence?.unattributedCount ?? 0) >= 1);

		const shNow = await evidenceNowOptionsAsync(records, dir, store.readEvents(task.id), {}, { store });
		const shRunVerdict = runStages(records, shNow).get(shRec.runId!)!.verdict;
		const shTaskVerdict = evaluateTaskVerification({ taskId: task.id, events: store.readEvents(task.id), project, observation: shNow.observation! });
		assert.notEqual(shRunVerdict.state, "verified");
		assert.notEqual(shTaskVerdict.state, "verified");
	} finally {
		rmDirSafe(dir);
		rmDirSafe(root);
	}
}

test("3: recorrido completo por idu_do con 1 agente", async () => {
	await runFullIduDoJourney(1);
});

test("3: recorrido completo por idu_do con 4 agentes a la vez", async () => {
	await runFullIduDoJourney(4);
});
