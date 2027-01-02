/**
 * Issue #872: Content-based file observation evidence, 4 states, scope classes (a/b/c/d),
 * post-audit drift (including new files), audit lockfiles/ignored/commit ranges, and old-doubt reconciliation.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { structuredEditPathsOfLog } from "../src/poda/terminal/activity.js";
import { auditEvidence } from "../src/poda/terminal/audit-evidence.js";
import { callDelegateTool, reconcileTaskEvidence, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { evidenceNowOptions, evidenceNowOptionsAsync } from "../src/poda/terminal/evidence-now.js";
import {
	captureFileSnapshot,
	diffFileSnapshots,
	formatEvidenceStateLabel,
	formatVerificationScope,
} from "../src/poda/terminal/file-evidence.js";
import { agentStandings, attributeDefects, AUDIT_COMPLETE, runStages, verifiedRuns } from "../src/poda/terminal/learning.js";
import { auditContainedPath, auditForbiddenReason, forbiddenReason } from "../src/poda/terminal/manos.js";
import { removalWarning } from "../src/poda/terminal/removal-warning.js";
import { resultsSummary } from "../src/poda/terminal/results.js";
import { evaluateTaskVerification, filePodaTaskStore, hashTaskFiles } from "../src/poda/terminal/task-recovery.js";
import { recentTasks, taskDetail, tasksSummary } from "../src/poda/terminal/task-view.js";

const PARENT = "poda-terminal:872:1";
const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "work-2", harness: "opencode", model: "m2", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "explore-1", harness: "codex", model: "m3", effort: null, role: "Exploración", canWrite: false },
	{ slot: "audit-1", harness: "codex", model: "m4", effort: null, role: "Auditoría", canWrite: false },
];

function tempDir(t: TestContext, prefix = "poda-fe-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
}

function makeRepo(t: TestContext, files: Record<string, string>) {
	const dir = tempDir(t, "poda-fe-repo-");
	const git = (...args: string[]): string =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], {
			cwd: dir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		}).trim();
	const write = (rel: string, content: string | Buffer): void => {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	};
	const commit = (msg: string): string => {
		git("add", "-A", "-f");
		git("commit", "--no-verify", "-q", "-m", msg);
		return git("rev-parse", "HEAD");
	};
	git("init", "-q");
	for (const [rel, content] of Object.entries(files)) write(rel, content);
	commit("base");
	return { dir, git, write, commit };
}

function setupHarness(
	dir: string,
	answer: (slot: string, text: string, n: number) => Partial<PodaAgentReply>,
	extraOpts: Partial<DelegateToolOptions> = {},
) {
	const records: PodaDelegationRecord[] = [];
	const sent: { slot: string; text: string }[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot, text }): PodaAgentCall => {
			sent.push({ slot, text });
			const n = sent.length;
			const reply: PodaAgentReply = {
				ok: true,
				text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho",
				slot,
				harness: slot.startsWith("work") ? "opencode" : "codex",
				model: "m",
				sessionId: null,
				durationMs: 15,
				tokens: null,
				notes: [],
				runId: `IDU-872FE-${slot}-${n}`,
				...answer(slot, text, n),
			};
			return { cancel: () => {}, done: Promise.resolve(reply) };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: dir,
		clean: false,
		manos: true,
		parent: PARENT,
		started: { count: 0 },
		active: new Set(),
		busy: new Map(),
		answered: new Map(),
		ledger: { record: (entry) => void records.push(entry), history: () => records },
		...extraOpts,
	};
	const call = async (args: object) => {
		const res = await callDelegateTool(args, options);
		return { text: res.content[0]!.text, isError: res.isError === true };
	};
	return { records, sent, options, call };
}

function writeStructuredEditLog(t: TestContext, editedPaths: readonly string[]): string {
	const dir = tempDir(t, "poda-fe-log-");
	const logPath = join(dir, "cli.jsonl");
	const lines: string[] = [];
	editedPaths.forEach((file, index) => {
		const id = `edit-${index + 1}`;
		lines.push(
			JSON.stringify({
				type: "assistant",
				message: {
					content: [{ type: "tool_use", id, name: "Edit", input: { file_path: file, old_string: "a", new_string: "b" } }],
				},
			}),
		);
		lines.push(
			JSON.stringify({
				type: "user",
				message: {
					content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: "ok" }],
				},
			}),
		);
	});
	writeFileSync(logPath, `${lines.join("\n")}\n`, "utf8");
	return logPath;
}

const lastRun = (f: { records: readonly PodaDelegationRecord[] }): PodaDelegationRecord =>
	f.records.filter((r) => r.kind === "run").at(-1)!;

// ---------------------------------------------------------------------------
// 1. Ignored file alone, and ignored file hidden behind a visible tracked file
// ---------------------------------------------------------------------------
test("872: ignored file changed alone is observed, auditable, and verifiable", async (t) => {
	const r = makeRepo(t, { ".gitignore": "tmp/\n", "a.ts": "export const a = 1;\n" });
	const logPath = writeStructuredEditLog(t, ["tmp/nota.ts"]);
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("tmp/nota.ts", "export const nota = 42;\n");
			return { text: "hecho", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	await f.call({ need: "crea tmp/nota.ts", agent: "work-1" });
	const work = lastRun(f);
	assert.deepEqual(work.changed, ["tmp/nota.ts"]);
	assert.equal(work.fileEvidence?.state, "changed_attributed");
	assert.ok(work.fileHashes?.["tmp/nota.ts"]);

	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.verdict, "clean");
	assert.deepEqual(audit.evidence?.files, ["tmp/nota.ts"]);
	const stage = runStages(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).get(work.runId!)!;
	assert.equal(stage.verified, true);
});

test("872: ignored file hidden alongside a visible tracked change blocks verification until both are audited", async (t) => {
	const r = makeRepo(t, { ".gitignore": "tmp/\n", "a.ts": "1\n" });
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "2\n");
			r.write("tmp/oculto.ts", "export const hidden = true;\n");
		}
		return { text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho" };
	});
	await f.call({ need: "edita a.ts", agent: "work-1" });
	const work = lastRun(f);
	assert.deepEqual(work.changed, ["a.ts", "tmp/oculto.ts"]);

	// Auditing only a.ts leaves tmp/oculto.ts uncovered -> NOT verified!
	await f.call({ need: `audita los cambios de ${work.runId} en a.ts`, files: [join(r.dir, "a.ts")], agent: "audit-1" });
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), false);

	// Auditing tmp/oculto.ts completes the union -> verified!
	await f.call({ need: `audita los cambios de ${work.runId} en tmp/oculto.ts`, files: [join(r.dir, "tmp/oculto.ts")], agent: "audit-1" });
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), true);
});

// ---------------------------------------------------------------------------
// 2. Same size + timestamps restored with utimes; > 1 MB and > 64 MB changes
// ---------------------------------------------------------------------------
test("872: detects same-size modification even when atime/mtime are forged back via utimes", async (t) => {
	const r = makeRepo(t, { "a.ts": "const x = 'AAAA';\n" });
	const target = join(r.dir, "a.ts");
	const past = new Date(Date.now() - 60_000);
	utimesSync(target, past, past);

	const before = await captureFileSnapshot(r.dir);
	writeFileSync(target, "const x = 'BBBB';\n");
	utimesSync(target, past, past);
	const after = await captureFileSnapshot(r.dir);

	const diff = diffFileSnapshots(before, after, { exclusive: true });
	assert.equal(diff.complete, true);
	assert.deepEqual(diff.changedPaths, ["a.ts"]);
	assert.equal(diff.state, "changed_observed");
});

test("872: detects 1-byte change past 1 MB and past 64 MB with identical size (no truncation)", async (t) => {
	const dir = tempDir(t, "poda-fe-big-");
	const f1m = join(dir, "past1m.bin");
	const f64m = join(dir, "past64m.bin");
	const buf1m = Buffer.alloc(1_200_000, 0x41);
	const buf64m = Buffer.alloc(65 * 1024 * 1024, 0x42); // 65 MB > 64 MB!
	writeFileSync(f1m, buf1m);
	writeFileSync(f64m, buf64m);

	const before = await captureFileSnapshot(dir);
	assert.equal(before.complete, true);

	// Flip 1 byte past 1 MB and 1 byte past 64 MB, keeping exact same sizes.
	buf1m[1_100_000] = 0x5a;
	buf64m[64 * 1024 * 1024 + 1234] = 0x5a;
	writeFileSync(f1m, buf1m);
	writeFileSync(f64m, buf64m);

	const after = await captureFileSnapshot(dir);
	assert.equal(after.complete, true);
	const diff = diffFileSnapshots(before, after);
	assert.deepEqual(diff.changedPaths, ["past1m.bin", "past64m.bin"]);
	assert.ok(!diff.fileHashes["past64m.bin"]!.includes("truncated64m"), "full SHA-256 without truncation");
});

// ---------------------------------------------------------------------------
// 3. Dirty file modified again; deletion, rename, moved folder, hard links
// ---------------------------------------------------------------------------
test("872: dirty file changed again, deletion, rename, moved folder, and hard link annotation", async (t) => {
	const r = makeRepo(t, {
		"dirty.ts": "v0\n",
		"del.ts": "bye\n",
		"orig.ts": "unique-rename-content\n",
		"olddir/one.ts": "folder-move-1\n",
		"olddir/two.ts": "folder-move-2\n",
		"hl-a.ts": "hardlink-body\n",
	});
	// Make dirty.ts dirty before run starts.
	r.write("dirty.ts", "v1-dirty\n");
	const before = await captureFileSnapshot(r.dir);

	r.write("dirty.ts", "v2-again\n");
	rmSync(join(r.dir, "del.ts"));
	rmSync(join(r.dir, "orig.ts"));
	r.write("moved.ts", "unique-rename-content\n");
	rmSync(join(r.dir, "olddir"), { recursive: true, force: true });
	r.write("newdir/one.ts", "folder-move-1\n");
	r.write("newdir/two.ts", "folder-move-2\n");
	linkSync(join(r.dir, "hl-a.ts"), join(r.dir, "hl-b.ts"));

	const after = await captureFileSnapshot(r.dir);
	const diff = diffFileSnapshots(before, after);
	assert.equal(diff.complete, true);
	assert.ok(diff.changedPaths.includes("dirty.ts"));
	assert.equal(diff.fileHashes["del.ts"], "missing");
	assert.ok(diff.renames.some((x) => x.from === "orig.ts" && x.to === "moved.ts"));
	assert.ok(diff.renames.some((x) => x.from === "olddir/one.ts" && x.to === "newdir/one.ts"));
	assert.ok(diff.renames.some((x) => x.from === "olddir/two.ts" && x.to === "newdir/two.ts"));
	assert.ok(diff.hardLinks.includes("hl-b.ts"), `expected hard link noted, got: ${JSON.stringify(diff.hardLinks)}`);
});

// ---------------------------------------------------------------------------
// 4. Commits: agent commit, external commit, branch round-trip, commit+reset
// ---------------------------------------------------------------------------
test("872: agent commit is observed by inventory, audited via HEAD-before..HEAD-after, and verified", async (t) => {
	const r = makeRepo(t, { "a.ts": "export const a = 1;\n" });
	const logPath = writeStructuredEditLog(t, ["a.ts"]);
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "export const a = 2;\n");
			r.commit("agent commit");
			return { text: "commiteado", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	await f.call({ need: "actualiza a.ts y haz commit", agent: "work-1" });
	const work = lastRun(f);
	assert.deepEqual(work.changed, ["a.ts"]);
	assert.equal(work.fileEvidence?.commits?.headMoved, true);
	assert.equal(work.fileEvidence?.state, "changed_attributed");

	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.verdict, "clean");
	assert.equal(audit.clean, true);
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), true);
});

test("872: external commit, branch round-trip, and commit+reset are handled accurately", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n" });

	// (a) External commit (no structured edit -> observed/unattributed, does NOT count for agent reputation).
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "external\n");
			r.commit("external commit");
			return { text: "listo" }; // no logPath
		}
		return { text: AUDIT_COMPLETE };
	});
	await f.call({ need: "revisa a.ts", agent: "work-1" });
	const work = lastRun(f);
	assert.equal(work.fileEvidence?.state, "changed_observed");
	assert.equal(work.fileEvidence?.unattributedCount, 1);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const standings = agentStandings(f.records, Date.now() + 1_000, await evidenceNowOptionsAsync(f.records, r.dir));
	// Unattributed-only work does not add or subtract to agent reputation!
	assert.equal(standings.get("work-1")?.verified ?? 0, 0);
	assert.equal(standings.get("work-1")?.runs ?? 0, 0);

	// (b) Branch round-trip creating/moving another branch ref.
	const b1 = await captureFileSnapshot(r.dir);
	const origBranch = r.git("rev-parse", "--abbrev-ref", "HEAD");
	r.git("checkout", "-q", "-b", "temp-branch");
	r.write("branch-file.ts", "b\n");
	r.commit("on temp-branch");
	r.git("checkout", "-q", origBranch);
	const a1 = await captureFileSnapshot(r.dir);
	const d1 = diffFileSnapshots(b1, a1);
	assert.ok(d1.commits?.branchesChanged.includes("temp-branch"));

	// (c) Commit + reset --soft keeps working tree change visible; reset --hard restores unchanged.
	const b2 = await captureFileSnapshot(r.dir);
	r.write("a.ts", "after-soft\n");
	r.commit("temp commit");
	r.git("reset", "--soft", "HEAD~1");
	const a2 = await captureFileSnapshot(r.dir);
	assert.deepEqual(diffFileSnapshots(b2, a2).changedPaths, ["a.ts"]);
	r.git("reset", "--hard", "HEAD");
	const a3 = await captureFileSnapshot(r.dir);
	assert.equal(diffFileSnapshots(b2, a3).state, "unchanged");
});

// ---------------------------------------------------------------------------
// 5. Two REAL concurrent writers (work-1 + work-2 overlapping in time) + user editing concurrently
// ---------------------------------------------------------------------------
test("872: two real concurrent writers overlapping in time mark non-exclusive, attribute nothing to either agent, and verify once closed", async (t) => {
	const r = makeRepo(t, { "a.ts": "a1\n", "b.ts": "b1\n" });
	const logA = writeStructuredEditLog(t, ["a.ts"]);
	const logB = writeStructuredEditLog(t, ["b.ts"]);
	let releaseA!: () => void;
	const gateA = new Promise<void>((res) => {
		releaseA = res;
	});
	let startedA!: () => void;
	const onStartedA = new Promise<void>((res) => {
		startedA = res;
	});
	const records: PodaDelegationRecord[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): PodaAgentCall => {
			if (slot === "work-1") {
				startedA();
				return {
					cancel: () => {},
					done: gateA.then(() => {
						r.write("a.ts", "a2\n");
						return { ok: true, text: "edité a.ts", slot, harness: "opencode", model: "m1", sessionId: null, durationMs: 20, tokens: null, notes: [], runId: "IDU-CONC-1", logPath: logA };
					}),
				};
			}
			if (slot === "work-2") {
				r.write("b.ts", "b2\n");
				return {
					cancel: () => {},
					done: Promise.resolve({ ok: true, text: "edité b.ts", slot, harness: "opencode", model: "m2", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-CONC-2", logPath: logB }),
				};
			}
			return {
				cancel: () => {},
				done: Promise.resolve({ ok: true, text: AUDIT_COMPLETE, slot, harness: "codex", model: "m4", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-CONC-AUDIT" }),
			};
		},
	};
	const opts: DelegateToolOptions = {
		port,
		workingDir: r.dir,
		clean: false,
		manos: true,
		parent: PARENT,
		started: { count: 0 },
		active: new Set(),
		busy: new Map(),
		writing: { count: 0 },
		answered: new Map(),
		ledger: { record: (e) => void records.push(e), history: () => records },
	};
	const p1 = callDelegateTool({ need: "cambia a.ts", agent: "work-1" }, opts);
	await onStartedA;
	// Start work-2 WHILE work-1 is genuinely in flight!
	await callDelegateTool({ need: "cambia b.ts", agent: "work-2" }, opts);
	releaseA();
	await p1;

	const w1 = records.find((rec) => rec.runId === "IDU-CONC-1")!;
	const w2 = records.find((rec) => rec.runId === "IDU-CONC-2")!;
	assert.equal(w1.exclusive, false, "work-1 overlapped with work-2 -> must NOT be exclusive");
	assert.equal(w2.exclusive, false, "work-2 overlapped with work-1 -> must NOT be exclusive");
	// Simultaneous writers rule: NO change is attributed to an agent nor affects its reputation!
	assert.deepEqual(w1.fileEvidence?.attributed ?? [], []);
	assert.deepEqual(w1.fileEvidence?.observed, ["a.ts", "b.ts"]);
	assert.equal(w1.fileEvidence?.unattributedCount, 2);

	await callDelegateTool({ need: `audita los cambios de ${w1.runId}`, agent: "audit-1" }, opts);
	const nowOpts = await evidenceNowOptionsAsync(records, r.dir);
	const stage = runStages(records, nowOpts).get(w1.runId!)!;
	assert.equal(stage.verified, true, "once all writers close and changes are audited, verification succeeds");
	assert.match(stage.scopeNote ?? "", /incluye 2 cambios de los que no consta autor/);
	const standings = agentStandings(records, Date.now() + 1_000, nowOpts);
	assert.equal(standings.get("work-1")?.runs ?? 0, 0, "simultaneous writer run has zero reputation effect");
	assert.equal(standings.get("work-2")?.runs ?? 0, 0, "simultaneous writer run has zero reputation effect");
});

// ---------------------------------------------------------------------------
// 6. Symlinks, Windows junctions, external symlinks, and cycles
// ---------------------------------------------------------------------------
test("872: symlinks, junctions, external symlinks, and directory cycles are never followed", async (t) => {
	const dir = tempDir(t, "poda-fe-links-");
	const outside = tempDir(t, "poda-fe-outside-");
	writeFileSync(join(outside, "secret-outside.txt"), "OUTSIDE-DATA\n");
	mkdirSync(join(dir, "sub"), { recursive: true });
	writeFileSync(join(dir, "real.txt"), "hello\n");
	// Junction pointing to a subdirectory + cycle junction pointing back to root + junction pointing outside project.
	symlinkSync(join(dir, "sub"), join(dir, "junc-sub"), "junction");
	symlinkSync(dir, join(dir, "sub", "cycle-root"), "junction");
	symlinkSync(outside, join(dir, "junc-outside"), "junction");

	const before = await captureFileSnapshot(dir);
	assert.equal(before.complete, true);
	assert.equal(before.code.get("junc-sub")?.kind, "symlink");
	assert.equal(before.code.get("sub/cycle-root")?.kind, "symlink");
	assert.equal(before.code.get("junc-outside")?.kind, "symlink");
	assert.equal(before.code.has("junc-outside/secret-outside.txt"), false, "never follows outside link");

	// Retargeting the junction is detected as content change of the link itself.
	rmSync(join(dir, "junc-sub"));
	mkdirSync(join(dir, "sub2"), { recursive: true });
	symlinkSync(join(dir, "sub2"), join(dir, "junc-sub"), "junction");
	const after = await captureFileSnapshot(dir);
	const diff = diffFileSnapshots(before, after);
	assert.deepEqual(diff.changedPaths, ["junc-sub"]);
});

// ---------------------------------------------------------------------------
// 7. Sensitive files (.env intact, changed, created, deleted) never leak names
// ---------------------------------------------------------------------------
test("872: .env intact does not block (metadata only); changed/created/deleted blocks and NEVER leaks its name", async (t) => {
	const r = makeRepo(t, { ".gitignore": ".env*\n", "a.ts": "1\n" });
	// Create .env AFTER committing .gitignore so .env is genuinely gitignored (NOT tracked via git add -f)!
	r.write(".env", "API_KEY=super-secret-value\n");
	assert.equal(r.git("ls-files", ".env"), "", ".env must remain gitignored, not tracked");
	const logPath = writeStructuredEditLog(t, ["a.ts"]);

	// (a) Intact .env -> does NOT block verification; record says metadata-only; name ".env" never appears!
	const f1 = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "2\n");
			return { text: "ok", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	const reply1 = await f1.call({ need: "cambia a.ts", agent: "work-1" });
	const work1 = lastRun(f1);
	assert.equal(work1.fileEvidence?.sensitiveCheckedByMetadata, 1);
	assert.equal(work1.fileEvidence?.sensitiveChanged, undefined);
	assert.equal(work1.fileEvidence?.blocksVerification, false);
	assert.ok(work1.notes?.some((n) => n.includes("comprobado solo por metadatos")));
	assert.ok(!JSON.stringify(f1.records).includes(".env"), "must never store .env name in records");
	assert.ok(!reply1.text.includes(".env"), "must never show .env name in reply");

	await f1.call({ need: `audita los cambios de ${work1.runId}`, agent: "audit-1" });
	assert.equal(verifiedRuns(f1.records, await evidenceNowOptionsAsync(f1.records, r.dir)).has(work1.runId!), true);

	// (b) Changed .env -> blocks verification, says "cambió un archivo sensible (1)", name NEVER leaks!
	const f2 = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "3\n");
			r.write(".env", "API_KEY=changed-secret-value\n");
			return { text: "ok", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	const reply2 = await f2.call({ need: "cambia a.ts", agent: "work-1" });
	const work2 = lastRun(f2);
	assert.equal(work2.fileEvidence?.sensitiveChanged, 1);
	assert.equal(work2.fileEvidence?.blocksVerification, true);
	assert.match(reply2.text, /cambió un archivo sensible \(1\)/);
	assert.ok(!JSON.stringify(f2.records).includes(".env"));
	assert.ok(!reply2.text.includes(".env"));
	await f2.call({ need: `audita los cambios de ${work2.runId}`, agent: "audit-1" });
	assert.equal(verifiedRuns(f2.records, await evidenceNowOptionsAsync(f2.records, r.dir)).has(work2.runId!), false);

	// (c) Created .env.production -> blocks, name NEVER leaks!
	const b3 = await captureFileSnapshot(r.dir);
	r.write(".env.production", "DB_PASS=abc\n");
	const a3 = await captureFileSnapshot(r.dir);
	const d3 = diffFileSnapshots(b3, a3);
	assert.equal(d3.sensitiveChanged, 1);
	assert.equal(d3.blocksVerification, true);
	assert.ok(!JSON.stringify(d3).includes(".env.production"));

	// (d) Deleted .env.production -> blocks, name NEVER leaks!
	rmSync(join(r.dir, ".env.production"));
	const a4 = await captureFileSnapshot(r.dir);
	const d4 = diffFileSnapshots(a3, a4);
	assert.equal(d4.sensitiveChanged, 1);
	assert.equal(d4.blocksVerification, true);
	assert.ok(!JSON.stringify(d4).includes(".env.production"));
});

// ---------------------------------------------------------------------------
// 8. .git/hooks and .git/config (including git worktree) block without leaking config content
// ---------------------------------------------------------------------------
test("872: .git/hooks and .git/config changes block verification and never leak config contents (incl. worktree)", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n" });

	// Hook change
	const b1 = await captureFileSnapshot(r.dir);
	writeFileSync(join(r.dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho pwned\n");
	const a1 = await captureFileSnapshot(r.dir);
	const d1 = diffFileSnapshots(b1, a1);
	assert.ok(d1.gitProtectedChanged.includes(".git/hooks/pre-commit"));
	assert.equal(d1.blocksVerification, true);

	// .git/config change: content must NEVER appear in diff or labels!
	const secretToken = "SUPER_SECRET_GIT_CONFIG_TOKEN_98765";
	const b2 = await captureFileSnapshot(r.dir);
	writeFileSync(join(r.dir, ".git", "config"), `${execFileSync("git", ["config", "--local", "--list"], { cwd: r.dir, encoding: "utf8", windowsHide: true }) ? "" : ""}[user]\n\tname = ${secretToken}\n`);
	// Restore valid config header
	r.git("config", "user.name", secretToken);
	const a2 = await captureFileSnapshot(r.dir);
	const d2 = diffFileSnapshots(b2, a2);
	assert.ok(d2.gitProtectedChanged.includes(".git/config"));
	assert.equal(d2.blocksVerification, true);
	assert.ok(!JSON.stringify(d2).includes(secretToken), "must never store or show .git/config content");
	assert.ok(!formatEvidenceStateLabel(d2).includes(secretToken));

	// Worktree where `.git` is a file pointing to gitdir + commondir
	const wtDir = tempDir(t, "poda-fe-wt-");
	rmSync(wtDir, { recursive: true, force: true });
	r.git("worktree", "add", "-q", "-b", "wt-branch", wtDir);
	t.after(() => {
		try {
			r.git("worktree", "remove", "--force", wtDir);
		} catch {
			// Best effort.
		}
	});
	const bWt = await captureFileSnapshot(wtDir);
	assert.equal(bWt.git.isWorktree, true);
	assert.equal(bWt.complete, true);
	writeFileSync(join(r.dir, ".git", "info", "attributes"), "* text=auto\n");
	const aWt = await captureFileSnapshot(wtDir);
	const dWt = diffFileSnapshots(bWt, aWt);
	assert.ok(dWt.gitProtectedChanged.includes(".git/info/attributes"));
	assert.equal(dWt.blocksVerification, true);
});

// ---------------------------------------------------------------------------
// 9. Class (b) dist/ changed -> verifies code with explicit out-of-scope note
// ---------------------------------------------------------------------------
test("872: gitignored dist/ changed still verifies code and visibly declares dist/ out of scope", async (t) => {
	const r = makeRepo(t, { ".gitignore": "dist/\n", "src/a.ts": "export const a = 1;\n" });
	r.write("dist/a.js", "export const a = 1;\n");
	const logPath = writeStructuredEditLog(t, ["src/a.ts"]);
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("src/a.ts", "export const a = 2;\n");
			r.write("dist/a.js", "export const a = 2;\n");
			return { text: "compilado", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	await f.call({ need: "cambia src/a.ts", agent: "work-1" });
	const work = lastRun(f);
	assert.deepEqual(work.changed, ["src/a.ts"]);
	assert.deepEqual(work.fileEvidence?.generatedChanged, ["dist/"]);

	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const stage = runStages(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).get(work.runId!)!;
	assert.equal(stage.verified, true);
	assert.match(stage.label, /verificado el código.*fuera quedó dist\/ \(cambió\)/);
	assert.match(formatVerificationScope({ generatedChanged: ["dist/"] }), /verificado el código; fuera quedó dist\/ \(cambió\)/);
});

// ---------------------------------------------------------------------------
// 10. Post-audit brand-new file AND pre-existing un-cited file modified expire verification (Point 7 + Finding #1)
// ---------------------------------------------------------------------------
test("872: post-audit brand-new file AND modified pre-existing un-cited file expire verification; sync check never grants verified", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n", "preexisting.ts": "export const p = 1;\n" });
	const logPath = writeStructuredEditLog(t, ["a.ts"]);
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "2\n");
			return { text: "hecho", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	await f.call({ need: "cambia a.ts", agent: "work-1" });
	const work = lastRun(f);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });

	// Finding #1: Quick sync check alone (without full treeDigest) NEVER grants bare "verificado"!
	const syncStage = runStages(f.records, evidenceNowOptions(f.records, r.dir)).get(work.runId!)!;
	assert.equal(syncStage.verified, false, "sync check without full treeDigest must NEVER grant verified");
	assert.match(syncStage.label, /verificado al terminar; sin comprobar ahora/);

	// Full async snapshot with matching treeDigest DOES grant verified!
	const fullNow = await evidenceNowOptionsAsync(f.records, r.dir);
	assert.equal(verifiedRuns(f.records, fullNow).has(work.runId!), true);

	// Finding #1 (test fix 538-568): Modifying a PRE-EXISTING UN-CITED file (`preexisting.ts`) AFTER the clean audit
	// MUST expire verification!
	r.write("preexisting.ts", "export const p = 999;\n");
	const afterPreMod = await evidenceNowOptionsAsync(f.records, r.dir);
	assert.equal(verifiedRuns(f.records, afterPreMod).has(work.runId!), false, "modifying preexisting un-cited file must expire verification");
	const expiredStage = runStages(f.records, afterPreMod).get(work.runId!)!;
	assert.equal(expiredStage.verified, false);

	// Restore preexisting.ts -> verified again; then create a brand-new file -> expires in BOTH sync and async checks!
	r.write("preexisting.ts", "export const p = 1;\n");
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), true);

	const rogue = join(r.dir, "sorpresa.ts");
	writeFileSync(rogue, "export const rogue = 1;\n");
	const ancient = new Date(Date.now() - 86_400_000);
	utimesSync(rogue, ancient, ancient);

	// Quick sync check CAN revoke verification (shows expired, not "verificado al terminar")!
	const syncDrifted = runStages(f.records, evidenceNowOptions(f.records, r.dir)).get(work.runId!)!;
	assert.equal(syncDrifted.verified, false);
	assert.match(syncDrifted.label, /evidencia caducada/);
	const asyncOpts = await evidenceNowOptionsAsync(f.records, r.dir);
	assert.equal(verifiedRuns(f.records, asyncOpts).has(work.runId!), false);
	const stageAfterNew = runStages(f.records, asyncOpts).get(work.runId!)!;
	assert.equal(stageAfterNew.verdict.state, "stale");
	assert.ok(stageAfterNew.verdict.reasons.includes("tree_drifted"));
});

// ---------------------------------------------------------------------------
// 11. Budgets exhausted, failing git, and non-git folder
// ---------------------------------------------------------------------------
test("872: exhausting entries/bytes/time budgets is ALWAYS no_evidence, never unchanged", async (t) => {
	const dir = tempDir(t, "poda-fe-budget-");
	for (let i = 0; i < 10; i++) writeFileSync(join(dir, `f${i}.ts`), "x".repeat(200));

	const byEntries = await captureFileSnapshot(dir, { limits: { maxEntries: 3 } });
	assert.equal(byEntries.complete, false);
	assert.ok(byEntries.reasons.includes("entries"));
	const dEntries = diffFileSnapshots(byEntries, byEntries);
	assert.equal(dEntries.state, "no_evidence");
	assert.equal(dEntries.blocksVerification, true);

	const byBytes = await captureFileSnapshot(dir, { limits: { maxBytes: 500 } });
	assert.equal(byBytes.complete, false);
	assert.ok(byBytes.reasons.includes("bytes"));
	assert.equal(diffFileSnapshots(byBytes, byBytes).state, "no_evidence");

	const byTime = await captureFileSnapshot(dir, { limits: { maxMs: 0 } });
	assert.equal(byTime.complete, false);
	assert.ok(byTime.reasons.includes("time"));
	assert.equal(diffFileSnapshots(byTime, byTime).state, "no_evidence");
});

test("872: failing or timed-out git produces no_evidence; non-git folder works end-to-end", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n" });
	const failingSnap = await captureFileSnapshot(r.dir, {
		gitRunner: async () => ({ status: 128, stdout: "", timedOut: false, error: "boom" }),
	});
	assert.equal(failingSnap.complete, false);
	assert.ok(failingSnap.reasons.includes("git_failed"));
	assert.equal(diffFileSnapshots(failingSnap, failingSnap).state, "no_evidence");

	const timeoutSnap = await captureFileSnapshot(r.dir, {
		gitRunner: async () => ({ status: null, stdout: "", timedOut: true, error: "ETIMEDOUT" }),
	});
	assert.equal(timeoutSnap.complete, false);
	assert.ok(timeoutSnap.reasons.includes("git_timeout"));

	// Non-git folder: works end-to-end up to verified!
	const plain = tempDir(t, "poda-fe-nogit-");
	writeFileSync(join(plain, "app.ts"), "export const v = 1;\n");
	const logPath = writeStructuredEditLog(t, ["app.ts"]);
	const f = setupHarness(plain, (slot) => {
		if (slot === "work-1") {
			writeFileSync(join(plain, "app.ts"), "export const v = 2;\n");
			return { text: "ok", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	await f.call({ need: "actualiza app.ts", agent: "work-1" });
	const work = lastRun(f);
	assert.deepEqual(work.changed, ["app.ts"]);
	assert.equal(work.fileEvidence?.complete, true);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.verdict, "clean");
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, plain)).has(work.runId!), true);
});

// ---------------------------------------------------------------------------
// 12. End-to-end verified touching lockfile, src/hooks/*, .github/workflows/* (Point 8)
// ---------------------------------------------------------------------------
test("872: lockfiles, src/hooks/*, and .github/workflows/* remain forbidden to edit but allowed to audit & verify", async (t) => {
	const r = makeRepo(t, {
		"a.ts": "1\n",
		"pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
		"src/hooks/useAuth.ts": "export const useAuth = () => 1;\n",
		".github/workflows/ci.yml": "name: ci\n",
	});
	// Direct edit is still forbidden, while audit read is allowed!
	assert.ok(forbiddenReason(r.dir, join(r.dir, "pnpm-lock.yaml")));
	assert.equal(auditForbiddenReason(r.dir, join(r.dir, "pnpm-lock.yaml")), null);
	assert.ok(forbiddenReason(r.dir, join(r.dir, "src/hooks/useAuth.ts")));
	assert.equal(auditForbiddenReason(r.dir, join(r.dir, "src/hooks/useAuth.ts")), null);
	assert.ok(forbiddenReason(r.dir, join(r.dir, ".github/workflows/ci.yml")));
	assert.equal(auditForbiddenReason(r.dir, join(r.dir, ".github/workflows/ci.yml")), null);
	// Sensitive files remain forbidden for BOTH edit and audit!
	assert.ok(auditForbiddenReason(r.dir, join(r.dir, ".env")));
	assert.ok(auditForbiddenReason(r.dir, join(r.dir, "id_rsa")));

	const edited = ["a.ts", "pnpm-lock.yaml", "src/hooks/useAuth.ts", ".github/workflows/ci.yml"];
	const logPath = writeStructuredEditLog(t, edited);
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "2\n");
			r.write("pnpm-lock.yaml", "lockfileVersion: '9.1'\n");
			r.write("src/hooks/useAuth.ts", "export const useAuth = () => 2;\n");
			r.write(".github/workflows/ci.yml", "name: ci-v2\n");
			return { text: "ok", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	await f.call({ need: "actualiza dependencias y ci", agent: "work-1" });
	const work = lastRun(f);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.verdict, "clean");
	assert.equal(audit.clean, true);
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), true);
});

// ---------------------------------------------------------------------------
// 13. Old doubt resolved vs unresolved (Point 9 + Audit Findings #6 & #7)
// ---------------------------------------------------------------------------
test("872: reconciliation anchors at initial/verified baseline (never losing prior unaudited ops), connects to clean audit, and checks appendEvent", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n", "b.ts": "1\n" });
	const root = tempDir(t, "poda-fe-task-");
	const store = filePodaTaskStore(r.dir, { root });
	const task = store.startTask({ brief: "reconciliar duda antigua" }).task!;

	let workCall = 0;
	const f = setupHarness(
		r.dir,
		(slot) => {
			if (slot === "work-1") {
				workCall += 1;
				// Op 1 edits b.ts (remains UNAUDITED when Op 2 starts!).
				// Op 2 edits a.ts and fails budget -> no_evidence!
				if (workCall === 1) r.write("b.ts", "2-unaudited\n");
				else r.write("a.ts", "2-doubtful\n");
				return { text: "hecho" };
			}
			return { text: AUDIT_COMPLETE };
		},
		{ taskStore: store, taskId: task.id },
	);

	const origOptions = f.options;
	// Op 1 edits b.ts with a complete snapshot (anchors initial task baseline before b.ts changed!).
	await callDelegateTool({ need: "primer cambio en b.ts", agent: "work-1" }, origOptions);
	// Op 2 edits a.ts with maxEntries: 0 -> no_evidence!
	const tightOpts: DelegateToolOptions = { ...origOptions, fileEvidence: { limits: { maxEntries: 0 } } };
	await callDelegateTool({ need: "segundo cambio en a.ts sin evidencia", agent: "work-1" }, tightOpts);
	const doubtfulOp = store.getTask(task.id)!.operations.filter((o) => o.kind === "agent").at(-1)!;
	assert.equal(doubtfulOp.evidenceState, "no_evidence");
	assert.equal(doubtfulOp.filesUncertain, true);

	// Auditing ONLY a.ts must NOT reconcile or verify because b.ts (from Op 1 after initial baseline!) is still unaudited!
	await callDelegateTool({ need: "audita los cambios en a.ts", agent: "audit-1", files: [join(r.dir, "a.ts")] }, origOptions);
	assert.notEqual(store.getTask(task.id)!.evidence, "verified", "must NOT verify while Op 1's b.ts is unaudited");
	const recPartial = await reconcileTaskEvidence({ workingDir: r.dir, store, taskId: task.id });
	assert.equal(recPartial.reconciled, false, "reconciliation must fail when Op 1's b.ts is uncovered");
	assert.ok(recPartial.missing?.includes("b.ts"), `expected b.ts missing, got ${JSON.stringify(recPartial.missing)}`);

	// Now auditing b.ts completes coverage of ALL changes since the anchored initial baseline -> auto-reconciles on clean audit close (#7)!
	await callDelegateTool({ need: "audita los cambios en b.ts", agent: "audit-1", files: [join(r.dir, "b.ts")] }, origOptions);
	const eventsAfter = store.readEvents(task.id);
	const recEvent = eventsAfter.filter((e) => e.type === "evidence_reconciled").at(-1);
	assert.ok(recEvent, "expected evidence_reconciled event appended in production");
	assert.equal(typeof recEvent.data.baselineId, "string", "reconciliation must record baselineId (#6)");
	assert.equal(typeof recEvent.data.baselineSeq, "number", "reconciliation must record baselineSeq (#6)");
	assert.equal(recEvent.data.verified, undefined, "disk events store ONLY facts, never verified: true (#872)");
	assert.notEqual(store.getTask(task.id)!.evidence, "verified", "checkpoint on disk never stores evidence: verified (#872)");
	const snapAfterRec = await captureFileSnapshot(r.dir);
	const taskVerdictAfterRec = evaluateTaskVerification({
		taskId: task.id,
		events: eventsAfter,
		observation: {
			kind: "complete",
			treeDigest: snapAfterRec.treeDigest,
			pathsDigest: snapAfterRec.pathsDigest,
			currentCodeHashes: Object.fromEntries([...snapAfterRec.code.entries()].map(([p, e]) => [p, e.hash])),
		},
	});
	assert.equal(taskVerdictAfterRec.state, "verified", "clean audit closing full coverage reconciles and verifies via decideVerification (#7)");
	// History was NOT rewritten: the old operation still has `no_evidence` in its record!
	const oldOpEvent = eventsAfter
		.filter((e) => e.type === "op_update" && (e.data.op as { id?: string })?.id === doubtfulOp.id)
		.at(-1)!;
	assert.equal((oldOpEvent.data.op as { evidenceState?: string }).evidenceState, "no_evidence");

	// Finding #7 (fixed weak test): appendEvent MUST actually be invoked during reconcileTaskEvidence, and failure must NOT claim reconciled/verified!
	const eventsBeforeRec = eventsAfter.filter((e) => e.type !== "evidence_reconciled");
	let appendInvoked = 0;
	const failingStore = {
		...store,
		readEvents: (id: string) => (id === task.id ? eventsBeforeRec : store.readEvents(id)),
		appendEvent: (_id: string, type: string) => {
			if (type === "evidence_reconciled") appendInvoked += 1;
			return { ok: false, logged: false, error: "disk full" };
		},
	};
	const recFail = await reconcileTaskEvidence({ workingDir: r.dir, store: failingStore, taskId: task.id });
	assert.equal(appendInvoked, 1, "failingStore.appendEvent MUST actually be invoked");
	assert.equal(recFail.reconciled, false, "must fail when appendEvent fails");
	assert.equal(recFail.verified, false);
	assert.match(recFail.reason ?? "", /disk full/);

	// Unresolved case: task with a doubtful op and NO reliable baseline before it stays in doubt!
	const task2 = store.startTask({ brief: "sin base fiable" }).task!;
	const noBaseOpts: DelegateToolOptions = { ...origOptions, taskId: task2.id, fileEvidence: { limits: { maxEntries: 0 } } };
	await callDelegateTool({ need: "cambio sin base", agent: "work-1" }, noBaseOpts);
	const rec2 = await reconcileTaskEvidence({ workingDir: r.dir, store, taskId: task2.id });
	assert.equal(rec2.reconciled, false);
	assert.equal(rec2.verified, false);
	assert.match(rec2.reason ?? "", /sin base fiable/);
	assert.notEqual(store.getTask(task2.id)!.evidence, "verified");
});

// ---------------------------------------------------------------------------
// 14. Special filenames: __proto__, spaces, accents, uppercase + read-only + cache + cloud + legacy
// ---------------------------------------------------------------------------
test("872: __proto__, spaces, accents, uppercase filenames work safely without prototype pollution", async (t) => {
	const r = makeRepo(t, { "base.ts": "0\n" });
	const specialNames = ["__proto__", "carpeta con espacios/café Ñ.ts", "UpperCaseFile.TS"];
	const before = await captureFileSnapshot(r.dir);
	for (const name of specialNames) r.write(name, `content of ${name}\n`);
	const after = await captureFileSnapshot(r.dir);
	const diff = diffFileSnapshots(before, after);
	assert.equal(diff.complete, true);
	for (const name of specialNames) {
		assert.ok(diff.changedPaths.includes(name), `missing ${name}`);
		assert.ok(Object.prototype.hasOwnProperty.call(diff.fileHashes, name));
	}
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
	assert.equal(Object.getPrototypeOf(diff.fileHashes), Object.prototype);

	// Also verify auditEvidence handles these names cleanly.
	const ev = auditEvidence({ workingDir: r.dir, need: "audita los cambios", files: [], history: [], parent: PARENT });
	assert.equal(ev.kind, "ready");
	if (ev.kind === "ready") {
		for (const name of specialNames) assert.ok(ev.hashes && Object.prototype.hasOwnProperty.call(ev.hashes, name), `audit missing ${name}`);
	}
});

test("872: read-only agent modifying files is flagged, in-memory racy cache works only in before, cloud placeholder never opened, legacy records do not gain verification", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n" });

	// (a) Read-only agent (`explore-1`) that unexpectedly modifies a file
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "explore-1") r.write("a.ts", "mutated-by-readonly\n");
		return { text: "solo miré" };
	});
	const res = await f.call({ need: "explora a.ts", agent: "explore-1" });
	assert.match(res.text, /solo lectura pero se observaron cambios/);
	assert.deepEqual(lastRun(f).changed, ["a.ts"]);

	// (b) No in-memory cache: `captureFileSnapshot` always re-reads disk content without reusing cached hashes (#16).
	const s1 = await captureFileSnapshot(r.dir);
	await new Promise((resume) => setTimeout(resume, 30));
	const s2 = await captureFileSnapshot(r.dir);
	assert.ok(s1.metrics.opens >= 1);
	assert.ok(s2.metrics.opens >= 1, "must always open and hash files without in-memory cache");

	// (c) Cloud-dehydrated placeholder is never opened -> no_evidence with cloud_dehydrated.
	const cloudSnap = await captureFileSnapshot(r.dir, {
		isCloudPlaceholder: (full) => full.endsWith("a.ts"),
	});
	assert.equal(cloudSnap.complete, false);
	assert.ok(cloudSnap.reasons.includes("cloud_dehydrated"));

	// (d) Legacy records WITHOUT fileEvidence (normal non-truncated hash AND deliberately deleted "missing" hash, #5 + test fix 808-852):
	// keep what they had tagged "(regla anterior)", gain nothing, and NEVER count as verified under the new rule!
	const currentHashA = hashTaskFiles(r.dir, ["a.ts"])["a.ts"]!;
	const legacyRecords: PodaDelegationRecord[] = [
		{
			v: 1,
			at: "2026-12-01T10:00:00.000Z",
			kind: "run",
			parent: PARENT,
			asked: "work-1",
			slot: "work-1",
			ranSlot: "work-1",
			runId: "IDU-LEGACY-NORMAL",
			words: [],
			needHash: "abc",
			files: 1,
			labels: [],
			ok: true,
			outcome: "finished",
			wrote: true,
			changed: ["a.ts"],
			fileHashes: { "a.ts": currentHashA },
		},
		{
			v: 1,
			at: "2026-12-01T10:05:00.000Z",
			kind: "run",
			parent: PARENT,
			asked: "audit-1",
			slot: "audit-1",
			ranSlot: "audit-1",
			runId: "IDU-LEGACY-AUDIT-1",
			words: [],
			needHash: "def",
			files: 1,
			labels: [],
			ok: true,
			outcome: "finished",
			audited: "IDU-LEGACY-NORMAL",
			reviewed: ["IDU-LEGACY-NORMAL"],
			clean: true,
			verdict: "clean",
			evidence: { files: ["a.ts"], coverage: "full", hashes: { "a.ts": currentHashA } },
		},
		{
			v: 1,
			at: "2026-12-01T10:10:00.000Z",
			kind: "run",
			parent: PARENT,
			asked: "work-1",
			slot: "work-1",
			ranSlot: "work-1",
			runId: "IDU-LEGACY-DELETED",
			words: [],
			needHash: "ghi",
			files: 1,
			labels: [],
			ok: true,
			outcome: "finished",
			wrote: true,
			changed: ["gone.ts"],
			fileHashes: { "gone.ts": "missing" },
		},
		{
			v: 1,
			at: "2026-12-01T10:15:00.000Z",
			kind: "run",
			parent: PARENT,
			asked: "audit-1",
			slot: "audit-1",
			ranSlot: "audit-1",
			runId: "IDU-LEGACY-AUDIT-2",
			words: [],
			needHash: "jkl",
			files: 1,
			labels: [],
			ok: true,
			outcome: "finished",
			audited: "IDU-LEGACY-DELETED",
			reviewed: ["IDU-LEGACY-DELETED"],
			clean: true,
			verdict: "clean",
			evidence: { files: ["gone.ts"], coverage: "full", hashes: { "gone.ts": "missing" } },
		},
	];
	const legacyOpts = await evidenceNowOptionsAsync(legacyRecords, r.dir);
	assert.equal(verifiedRuns(legacyRecords, legacyOpts).size, 0, "legacy records without fileEvidence must NEVER count as verified under new rule");
	const legacyStages = runStages(legacyRecords, legacyOpts);
	assert.match(legacyStages.get("IDU-LEGACY-NORMAL")!.label, /\(regla anterior\)/);
	assert.match(legacyStages.get("IDU-LEGACY-DELETED")!.label, /\(regla anterior\)/);
});

// ---------------------------------------------------------------------------
// Audit Finding #3, #13, #16: safe read, .env.ts, external symlink in removalWarning,
// sensitive inside .git/hooks, hard link to sensitive, no in-memory cache
// ---------------------------------------------------------------------------
test("872 audit #3: removalWarning never opens .env.ts or follows external symlinks, and .git/hooks/.env never leaks name", async (t) => {
	const r = makeRepo(t, { "a.ts": "export function keep() {}\n" });
	const outside = tempDir(t, "poda-fe-ext-");
	writeFileSync(join(outside, "ext.ts"), "export function secretOutsideFn() {}\n");

	// (a) .env.ts must NEVER be read or reported by removalWarning
	r.write(".env.ts", "export const SECRET_TOKEN = 'super-secret';\n");
	const warnEnv = removalWarning({
		workingDir: r.dir,
		runSlot: "work-1",
		changed: [".env.ts"],
		head: null,
		before: new Map([[".env.ts", { status: "M", hash: "h1", exists: true, names: { declarations: ["SECRET_TOKEN"], tests: [] } }]]),
		after: new Map(),
		exclusive: true,
		isCode: () => true,
	});
	assert.equal(warnEnv, null, "removalWarning must refuse sensitive .env.ts");

	// (b) External junction/symlink must NOT be followed by removalWarning (fileExists/readTextBounded)
	symlinkSync(outside, join(r.dir, "ext-dir"), "junction");
	const warnLink = removalWarning({
		workingDir: r.dir,
		runSlot: "work-1",
		changed: ["ext-dir/ext.ts"],
		head: null,
		before: new Map([["ext-dir/ext.ts", { status: "M", hash: "h1", exists: true, names: { declarations: ["oldFn"], tests: [] } }]]),
		after: new Map(),
		exclusive: true,
		isCode: () => true,
	});
	// Must NOT read ext.ts outside the project (so ext-dir/ext.ts is blocked -> no declaration diff against outside file)
	assert.equal(warnLink, null, "removalWarning must not follow external junction/symlink");

	// (c) Sensitive file inside .git/hooks/ must NEVER be opened or named in snapshot/diff
	const b1 = await captureFileSnapshot(r.dir);
	writeFileSync(join(r.dir, ".git", "hooks", ".env"), "HOOK_SECRET=123456\n");
	const a1 = await captureFileSnapshot(r.dir);
	const d1 = diffFileSnapshots(b1, a1);
	assert.equal(d1.blocksVerification, true);
	assert.equal(d1.sensitiveChanged, 1, "sensitive file inside .git/hooks must be counted as sensitive");
	assert.ok(!JSON.stringify([...a1.git.protectedHashes.keys()]).includes(".env"), "must never name .env in protectedHashes");
	assert.ok(!JSON.stringify(d1).includes(".env"), "must never name .env in diff");
});

test("872 audit #13: hard link to sensitive file is detected by dev+ino before opening", async (t) => {
	const r = makeRepo(t, { ".gitignore": ".env\n", "a.ts": "export const a = 1;\n" });
	r.write(".env", "TOP_SECRET_HARDLINK_KEY=abcdef123456\n");
	linkSync(join(r.dir, ".env"), join(r.dir, "innocent.ts"));

	const snap = await captureFileSnapshot(r.dir);
	assert.equal(snap.complete, true);
	assert.equal(snap.code.has("innocent.ts"), false, "hard link to .env must not be opened or treated as code");
	assert.ok(snap.sensitive.size >= 2, "both .env and its hard link must be recorded only as opaque sensitive entries");
	assert.ok(!JSON.stringify([...snap.code.keys()]).includes("innocent.ts"));
});

test("872 audit #16: before snapshot has no in-memory hash cache and always re-reads disk", async (t) => {
	const r = makeRepo(t, { "a.ts": "export const a = 1;\n" });
	const s1 = await captureFileSnapshot(r.dir);
	await new Promise((resume) => setTimeout(resume, 40));
	const s2 = await captureFileSnapshot(r.dir);
	assert.equal(s1.metrics.opens > 0, true);
	assert.equal(s2.metrics.opens > 0, true, "must always open and hash files without in-memory cache");
	assert.equal("beforeCacheHits" in s2 ? (s2 as { beforeCacheHits?: number }).beforeCacheHits : 0, 0);
});

// ---------------------------------------------------------------------------
// Audit Finding #2 & Confidentiality test: gitignored allowlist, reuse lab-project/task-sources,
// never leak sensitive names or fake keys anywhere
// ---------------------------------------------------------------------------
test("872 audit #2 confidentiality: gitignored sensitive/config/data/SQL files with fake keys never leak name or key to auditor, ledger, screen, or reply", async (t) => {
	const cases: readonly { readonly path: string; readonly key: string; readonly content: string }[] = [
		{ path: ".claude/settings.local.json", key: "sk-proj-FAKE_SETTINGS_LOCAL_KEY_9876543210abcdef", content: '{"env":{"OPENAI_API_KEY":"sk-proj-FAKE_SETTINGS_LOCAL_KEY_9876543210abcdef"}}\n' },
		{ path: ".yarnrc.yml", key: "npm_FAKE_YARNRC_TOKEN_1234567890abcdef12345678", content: "npmAuthToken: npm_FAKE_YARNRC_TOKEN_1234567890abcdef12345678\n" },
		{ path: "certs/AuthKey_999.p8", key: "FAKE_P8_PRIVATE_BODY_99999999999999999999", content: "-----BEGIN PRIVATE KEY-----\nFAKE_P8_PRIVATE_BODY_99999999999999999999\n-----END PRIVATE KEY-----\n" },
		{ path: "infra/prod.tfvars", key: "ghp_FAKE_TFVARS_TOKEN_1234567890abcdef12345678", content: 'github_token = "ghp_FAKE_TFVARS_TOKEN_1234567890abcdef12345678"\n' },
		{ path: "tmp/volcado.sql", key: "AKIAFAKESQLDUMPKEY99", content: "INSERT INTO secrets VALUES ('aws', 'AKIAFAKESQLDUMPKEY99');\n" },
	];

	for (const item of cases) {
		const r = makeRepo(t, {
			".gitignore": ".claude/\n.yarnrc.yml\ncerts/\ninfra/*.tfvars\ntmp/\n",
			"a.ts": "export const a = 1;\n",
		});
		const logPath = writeStructuredEditLog(t, ["a.ts"]);
		const f = setupHarness(r.dir, (slot) => {
			if (slot === "work-1") {
				r.write("a.ts", "export const a = 2;\n");
				r.write(item.path, item.content);
				return { text: "hecho", logPath };
			}
			return { text: AUDIT_COMPLETE };
		});
		const workReply = await f.call({ need: "cambia a.ts", agent: "work-1" });
		const work = lastRun(f);
		const auditReply = await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
		const auditSent = f.sent.filter((s) => s.slot === "audit-1").map((s) => s.text).join("\n");
		const directEv = auditEvidence({
			workingDir: r.dir,
			need: "audita los cambios",
			files: [],
			history: f.records,
			parent: PARENT,
			observedFiles: ["a.ts", item.path],
		});
		const screenText = JSON.stringify([...runStages(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).values()]);
		const ledgerText = JSON.stringify(f.records);
		const evText = JSON.stringify(directEv);
		const baseName = item.path.split("/").pop()!;

		// Neither the fake key nor the sensitive filename may appear ANYWHERE.
		for (const [where, blob] of [
			["auditor prompt", auditSent],
			["auditEvidence", evText],
			["ledger records", ledgerText],
			["screen stages", screenText],
			["work reply", workReply.text],
			["audit reply", auditReply.text],
		] as const) {
			assert.ok(!blob.includes(item.key), `${item.path}: fake key leaked in ${where}`);
			assert.ok(!blob.includes(baseName), `${item.path}: sensitive filename leaked in ${where}`);
		}
		// Must NOT be verified!
		assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), false, `${item.path} must block verification`);
	}

	// Also verify gitignored non-code file (e.g. tmp/extra.json) is refused as "no cubierto: ignorado por Git, no se envía" and not verified,
	// AND gitignored source file containing a secret fails security-scan and is NOT sent!
	const r2 = makeRepo(t, { ".gitignore": "tmp/\n", "a.ts": "1\n" });
	r2.write("a.ts", "2\n");
	r2.write("tmp/extra.json", '{"note":"non-code ignored"}\n');
	r2.write("tmp/leaked.ts", 'export const token = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";\n');
	const ev2 = auditEvidence({
		workingDir: r2.dir,
		need: "audita los cambios",
		files: [],
		history: [],
		parent: PARENT,
		observedFiles: ["a.ts", "tmp/extra.json", "tmp/leaked.ts"],
	});
	assert.equal(ev2.kind, "ready");
	if (ev2.kind === "ready") {
		assert.equal(ev2.coverage, "partial", "non-allowed gitignored files must make coverage partial");
		assert.match(ev2.text, /no cubierto: ignorado por Git, no se envía/);
		assert.ok(!ev2.text.includes("non-code ignored"), "tmp/extra.json must not be opened or sent");
		assert.ok(!ev2.text.includes("ghp_1234567890"), "tmp/leaked.ts with secret must fail security-scan and not be sent");
		assert.equal(ev2.hashes?.["tmp/extra.json"], undefined);
		assert.equal(ev2.hashes?.["tmp/leaked.ts"], undefined);
	}
});

// ---------------------------------------------------------------------------
// Audit Finding #14: external symlink audited as target text, and >500 char paths auditable
// ---------------------------------------------------------------------------
test("872 audit #14: external junction is auditable as target text without following, and >500-char paths are handled explicitly", async (t) => {
	const r = makeRepo(t, { "a.ts": "export const a = 1;\n" });
	const outside = tempDir(t, "poda-fe-ext14-");
	writeFileSync(join(outside, "outside.txt"), "SHOULD_NEVER_BE_READ\n");
	symlinkSync(outside, join(r.dir, "ext-link"), "junction");

	const ev = auditEvidence({
		workingDir: r.dir,
		need: "audita los cambios",
		files: [],
		history: [],
		parent: PARENT,
		observedFiles: ["ext-link"],
	});
	assert.equal(ev.kind, "ready");
	if (ev.kind === "ready") {
		assert.ok(ev.files?.includes("ext-link"), "external junction should be auditable as its link target text");
		assert.ok(ev.text.includes("symlink ext-link ->"), "audit must show the link target as text");
		assert.ok(!ev.text.includes("SHOULD_NEVER_BE_READ"), "must never follow external link target");
		assert.ok(ev.hashes?.["ext-link"]?.startsWith("symlink:"), "link hash must match file-evidence symlink hash");
	}

	// Path > 500 chars must be accepted by auditContainedPath (no 500-char cliff that silently breaks verification).
	const longRel = `${Array.from({ length: 12 }, (_, i) => `segment_${String(i).padStart(2, "0")}_${"a".repeat(35)}`).join("/")}/file.ts`;
	assert.ok(longRel.length > 500, `expected >500 chars, got ${longRel.length}`);
	const contained = auditContainedPath(r.dir, longRel);
	assert.ok(contained !== null, "auditContainedPath must allow >500-char relative paths inside the project");
});

// ---------------------------------------------------------------------------
// Audit Finding #4: changing .gitignore, .git/info/exclude, or core.excludesFile cannot hide new code as generated
// ---------------------------------------------------------------------------
test("872 audit #4: changing .gitignore, .git/info/exclude, or core.excludesFile blocks verification / yields no_evidence instead of classifying new code as generated", async (t) => {
	// (a) Editing .gitignore to add dist/ and writing dist/sneaky.ts -> must NOT treat as generated -> no_evidence!
	const r1 = makeRepo(t, { ".gitignore": "*.log\n", "a.ts": "1\n" });
	const b1 = await captureFileSnapshot(r1.dir);
	r1.write(".gitignore", "*.log\ndist/\n");
	r1.write("dist/sneaky.ts", "export const sneaky = true;\n");
	const a1 = await captureFileSnapshot(r1.dir);
	const d1 = diffFileSnapshots(b1, a1);
	assert.equal(d1.state, "no_evidence", "changing .gitignore to ignore dist/ must yield no_evidence");
	assert.equal(d1.blocksVerification, true);

	// (b) Editing .git/info/exclude -> protected file change + blocks verification!
	const r2 = makeRepo(t, { "a.ts": "1\n" });
	const b2 = await captureFileSnapshot(r2.dir);
	writeFileSync(join(r2.dir, ".git", "info", "exclude"), "dist/\n");
	r2.write("dist/sneaky2.ts", "export const sneaky2 = true;\n");
	const a2 = await captureFileSnapshot(r2.dir);
	const d2 = diffFileSnapshots(b2, a2);
	assert.ok(d2.gitProtectedChanged.includes(".git/info/exclude"), `expected .git/info/exclude in protected changes, got ${JSON.stringify(d2.gitProtectedChanged)}`);
	assert.equal(d2.blocksVerification, true);

	// (c) Modifying core.excludesFile target -> protected change + blocks verification!
	const r3 = makeRepo(t, { "a.ts": "1\n" });
	const globalExcludes = join(tempDir(t, "poda-fe-excl-"), "global.ignore");
	writeFileSync(globalExcludes, "*.tmp\n");
	r3.git("config", "core.excludesFile", globalExcludes);
	const b3 = await captureFileSnapshot(r3.dir);
	writeFileSync(globalExcludes, "*.tmp\ndist/\n");
	r3.write("dist/sneaky3.ts", "export const sneaky3 = true;\n");
	const a3 = await captureFileSnapshot(r3.dir);
	const d3 = diffFileSnapshots(b3, a3);
	assert.ok(d3.gitProtectedChanged.includes(".git/core.excludesFile"), `expected .git/core.excludesFile in protected changes, got ${JSON.stringify(d3.gitProtectedChanged)}`);
	assert.equal(d3.blocksVerification, true);
});

// ---------------------------------------------------------------------------
// Audit Finding #10: failed rev-parse is git_failed, config.worktree checked in normal repos, nested .git repo out-of-scope blocks if changed
// ---------------------------------------------------------------------------
test("872 audit #10: failed rev-parse is no_evidence, config.worktree is protected in normal repos, and nested .git repo change blocks verification", async (t) => {
	// (a) Non-git folder where rev-parse fails with error (not "not a git repository") -> git_failed, NOT "no git"!
	const plain = tempDir(t, "poda-fe-badgit-");
	writeFileSync(join(plain, "a.ts"), "1\n");
	const badRevParse = await captureFileSnapshot(plain, {
		gitRunner: async () => ({ status: 2, stdout: "", timedOut: false, error: "git crashed" }),
	});
	assert.equal(badRevParse.complete, false);
	assert.ok(badRevParse.reasons.includes("git_failed"));

	// (b) config.worktree in a normal (non-worktree) repository is protected!
	const r = makeRepo(t, { "a.ts": "1\n" });
	const b1 = await captureFileSnapshot(r.dir);
	writeFileSync(join(r.dir, ".git", "config.worktree"), "[core]\n\tfsmonitor = true\n");
	const a1 = await captureFileSnapshot(r.dir);
	const d1 = diffFileSnapshots(b1, a1);
	assert.ok(d1.gitProtectedChanged.includes(".git/config.worktree"), "config.worktree must be protected in regular repos too");
	assert.equal(d1.blocksVerification, true);

	// (c) Nested .git repository is declared out of scope and blocks verification when changed!
	const nestedDir = join(r.dir, "subrepo");
	mkdirSync(nestedDir, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: nestedDir, windowsHide: true });
	writeFileSync(join(nestedDir, "nested.ts"), "export const n = 1;\n");
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: nestedDir, windowsHide: true });
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--no-verify", "-q", "-m", "nested base"], { cwd: nestedDir, windowsHide: true });

	const b2 = await captureFileSnapshot(r.dir);
	assert.equal(b2.complete, true);
	assert.ok(b2.nestedRepos.has("subrepo"), "nested repo must be recorded as out-of-scope");
	writeFileSync(join(nestedDir, "nested.ts"), "export const n = 2;\n");
	const a2 = await captureFileSnapshot(r.dir);
	const d2 = diffFileSnapshots(b2, a2);
	assert.ok(d2.nestedReposChanged.includes("subrepo"), "changing nested repo must be detected");
	assert.equal(d2.blocksVerification, true, "changed nested repo must block verification");
});

// ---------------------------------------------------------------------------
// Audit Finding #15: restore deleted-function removal warning on files that were clean at start
// ---------------------------------------------------------------------------
test("872 audit #15: deleting a function from a clean file emits removalWarning by reading pre-run content from Git", async (t) => {
	const r = makeRepo(t, {
		"a.ts": "export function keepMe() { return 1; }\nexport function vanishedHelper() { return 2; }\n",
	});
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "export function keepMe() { return 1; }\n");
		}
		return { text: "listo" };
	});
	const res = await f.call({ need: "limpia a.ts", agent: "work-1" });
	assert.match(res.text, /Aviso:.*quitó cosas que existían.*vanishedHelper/, `expected vanishedHelper removal warning, got:\n${res.text}`);
});

// ---------------------------------------------------------------------------
// Audit Finding #8: project-wide open writers across tasks & other PODA instances block verification
// ---------------------------------------------------------------------------
test("872 audit #8: open writer in another task of the same project on disk blocks verification", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n" });
	const root = tempDir(t, "poda-fe-proj-writers-");
	const store1 = filePodaTaskStore(r.dir, { root });
	const store2 = filePodaTaskStore(r.dir, { root });
	const task1 = store1.startTask({ brief: "tarea 1" }).task!;
	const task2 = store2.startTask({ brief: "tarea 2 (otra instancia)" }).task!;

	const f = setupHarness(
		r.dir,
		(slot) => {
			if (slot === "work-1") r.write("a.ts", "2\n");
			return { text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho" };
		},
		{ taskStore: store1, taskId: task1.id },
	);
	await f.call({ need: "cambia a.ts", agent: "work-1" });
	// Another PODA instance / task in the SAME project opens a writer on disk!
	store2.appendEvent(task2.id, "op_update", {
		op: {
			id: "op-other-poda",
			label: "work-2: writing",
			kind: "agent",
			safety: "never",
			state: "started",
			slot: "work-2",
			writes: true,
			startedAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		},
	});
	// Clean audit on task1 must NOT verify task1 while task2 has an open writer in the same project!
	const auditRes = await f.call({ need: "audita los cambios", agent: "audit-1" });
	assert.notEqual(store1.getTask(task1.id)!.evidence, "verified", "open writer in another task of same project must block verification");
	assert.match(auditRes.text, /work-2|writing|escritor/i);
});

// ---------------------------------------------------------------------------
// Audit Finding #9: re-check cancellation after workBefore, and audit material must match snapshot content
// ---------------------------------------------------------------------------
test("872 audit #9: aborting while workBefore runs prevents port.send, and stale audit evidence before workBefore is refused", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n" });
	const ac = new AbortController();
	let sendCalled = false;
	const f = setupHarness(
		r.dir,
		() => {
			sendCalled = true;
			return { text: "should never run" };
		},
		{
			fileEvidence: {
				gitRunner: async (cwd, args, opts) => {
					// Abort while workBefore snapshot is in progress!
					ac.abort();
					return { status: 0, stdout: "", timedOut: false };
				},
			},
		},
	);
	const res = await callDelegateTool({ need: "edita a.ts", agent: "work-1" }, f.options, { signal: ac.signal });
	assert.equal(sendCalled, false, "port.send must NOT be called if cancelled during workBefore");
	assert.equal(res.isError, true);

	// Part (b): if a file changes between auditEvidence preparation and workBefore, refuse to start the stale audit!
	const r2 = makeRepo(t, { "a.ts": "v1\n" });
	r2.write("a.ts", "v2\n");
	let auditSent = false;
	let mutatedOnce = false;
	const f2 = setupHarness(
		r2.dir,
		() => {
			auditSent = true;
			return { text: AUDIT_COMPLETE };
		},
		{
			fileEvidence: {
				isCloudPlaceholder: () => {
					// Mutate a.ts right when workBefore runs (after auditEvidence already read "v2")!
					if (!mutatedOnce) {
						mutatedOnce = true;
						r2.write("a.ts", "v3-mutated-before-audit\n");
					}
					return false;
				},
			},
		},
	);
	const res2 = await f2.call({ need: "audita los cambios", agent: "audit-1" });
	assert.equal(auditSent, false, "stale audit whose material no longer matches workBefore must not be sent");
	assert.equal(res2.isError, true);
});

// ---------------------------------------------------------------------------
// Audit Finding #5: audit needs its own complete fileEvidence; task-recovery respects inventory blocks
// ---------------------------------------------------------------------------
test("872 audit #5: audit without complete fileEvidence cannot verify, and task-recovery test event cannot bypass inventory block", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n" });
	const snap = await captureFileSnapshot(r.dir);
	const hashA = snap.code.get("a.ts")!.hash;
	const records: PodaDelegationRecord[] = [
		{
			v: 1,
			at: "2026-12-30T10:00:00.000Z",
			kind: "run",
			parent: PARENT,
			asked: "work-1",
			slot: "work-1",
			ranSlot: "work-1",
			runId: "IDU-W5",
			words: [],
			needHash: "a",
			files: 1,
			labels: [],
			ok: true,
			outcome: "finished",
			wrote: true,
			changed: ["a.ts"],
			fileHashes: { "a.ts": hashA },
			fileEvidence: { state: "changed_attributed", complete: true, attributed: ["a.ts"], blocksVerification: false, treeDigest: snap.treeDigest },
		},
		{
			v: 1,
			at: "2026-12-30T10:01:00.000Z",
			kind: "run",
			parent: PARENT,
			asked: "audit-1",
			slot: "audit-1",
			ranSlot: "audit-1",
			runId: "IDU-A5",
			words: [],
			needHash: "b",
			files: 1,
			labels: [],
			ok: true,
			outcome: "finished",
			audited: "IDU-W5",
			reviewed: ["IDU-W5"],
			clean: true,
			verdict: "clean",
			// Audit itself had incomplete fileEvidence!
			fileEvidence: { state: "no_evidence", complete: false, reasons: ["time"], blocksVerification: true },
			evidence: { files: ["a.ts"], coverage: "full", hashes: { "a.ts": hashA }, treeDigest: snap.treeDigest },
		},
	];
	const stageOpts = await evidenceNowOptionsAsync(records, r.dir);
	assert.equal(verifiedRuns(records, stageOpts).has("IDU-W5"), false, "audit with incomplete fileEvidence must NOT verify");

	// Part (b): task-recovery must NOT let a passing test bypass an inventory-blocked op!
	const root = tempDir(t, "poda-fe-rec5-");
	const store = filePodaTaskStore(r.dir, { root });
	const task = store.startTask({ brief: "bloqueo inventario" }).task!;
	store.appendEvent(task.id, "op_update", {
		op: {
			id: "op-blocked",
			label: "work-1: edited",
			kind: "agent",
			safety: "never",
			state: "completed",
			slot: "work-1",
			writes: true,
			files: ["a.ts"],
			evidenceState: "no_evidence",
			blocksVerification: true,
			sensitiveChanged: 1,
			startedAt: "2026-12-30T10:00:00.000Z",
			updatedAt: "2026-12-30T10:00:10.000Z",
		},
	});
	store.appendEvent(task.id, "test", {
		result: {
			name: "test",
			scope: "test",
			files: ["a.ts"],
			revision: { "a.ts": hashA },
			ok: true,
			at: "2026-12-30T10:01:00.000Z",
		},
	});
	assert.notEqual(store.getTask(task.id)!.evidence, "verified", "passing test must NOT bypass inventory-blocked op in task-recovery");
});

// ---------------------------------------------------------------------------
// Audit Finding #11: an expired audit does not prevent a later clean audit from recovering verification
// ---------------------------------------------------------------------------
test("872 audit #11: a later clean audit recovers verification after an earlier audit expired", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n", "other.ts": "1\n" });
	const logPath = writeStructuredEditLog(t, ["a.ts"]);
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "2\n");
			return { text: "ok", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	await f.call({ need: "cambia a.ts", agent: "work-1" });
	const work = lastRun(f);
	// First clean audit -> verified.
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), true);

	// Drift happens (other.ts modified) -> first audit is now expired!
	r.write("other.ts", "2\n");
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), false);
	// Revert other.ts and run a SECOND clean audit (or re-audit with new treeDigest) -> MUST recover verification!
	r.write("other.ts", "3\n");
	await f.call({ need: `audita otra vez los cambios de ${work.runId}`, agent: "audit-1", files: [join(r.dir, "a.ts")] });
	const afterSecond = await evidenceNowOptionsAsync(f.records, r.dir);
	assert.equal(verifiedRuns(f.records, afterSecond).has(work.runId!), true, "later clean audit must recover verification despite earlier expired audit");
});

// ---------------------------------------------------------------------------
// Audit Finding #12: confirmed structured attribution required for any reputation effect, even when audit cites runId
// ---------------------------------------------------------------------------
test("872 audit #12: failed/unconfirmed edit tool does not confirm attribution, and unattributed run has zero reputation effect even when audit cites runId", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n" });
	const failedLog = [
		JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "a.ts" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "permission denied" }] } }),
		JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: "b.ts" } }] } }),
	].join("\n");
	assert.equal(structuredEditPathsOfLog(failedLog, r.dir).size, 0, "failed or unconfirmed edit tool calls must NOT count as confirmed attribution");

	const confirmedLog = [
		JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "Edit", input: { file_path: "a.ts" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t3", is_error: false, content: "ok" }] } }),
	].join("\n");
	assert.deepEqual([...structuredEditPathsOfLog(confirmedLog, r.dir)], ["a.ts"]);

	// Unattributed run cited explicitly by a defect audit -> MUST NOT blame or affect work-1's reputation!
	const now = Date.parse("2026-12-30T10:05:00.000Z");
	const unattrRun: PodaDelegationRecord = {
		v: 1,
		at: "2026-12-30T10:00:00.000Z",
		kind: "run",
		parent: PARENT,
		asked: "work-1",
		slot: "work-1",
		ranSlot: "work-1",
		runId: "IDU-UNATTR-12",
		words: [],
		needHash: "x",
		files: 1,
		labels: [],
		ok: true,
		outcome: "finished",
		wrote: true,
		changed: ["a.ts"],
		fileHashes: { "a.ts": "2:hash" },
		fileEvidence: { state: "changed_observed", complete: true, observed: ["a.ts"], unattributedCount: 1, blocksVerification: false },
	};
	const attr = attributeDefects([unattrRun], PARENT, now, `audita los cambios de ${unattrRun.runId}`, "- **Defecto alto.** — `a.ts:1` falla.\n", false, ["a.ts"]);
	assert.deepEqual(attr.attributed, {}, "must not attribute defects to a run without confirmed structured attribution even when runId is cited");
	assert.equal(attr.unattributed, 1);

	// Even if a pre-existing defect record cited IDU-UNATTR-12, agentStandings must NOT let unattributed run affect reputation!
	const defectAudit: PodaDelegationRecord = {
		v: 1,
		at: "2026-12-30T10:02:00.000Z",
		kind: "run",
		parent: PARENT,
		asked: "audit-1",
		slot: "audit-1",
		ranSlot: "audit-1",
		runId: "IDU-AUDIT-12",
		words: [],
		needHash: "y",
		files: 1,
		labels: [],
		ok: true,
		outcome: "finished",
		audited: "IDU-UNATTR-12",
		defects: 1,
		attributed: { "IDU-UNATTR-12": 1 },
		verdict: "defects",
	};
	const standings = agentStandings([unattrRun, defectAudit], now);
	assert.equal(standings.get("work-1")?.runs ?? 0, 0, "unattributed run must have zero reputation effect");
	assert.equal(standings.get("work-1")?.defects ?? 0, 0);
});

// ---------------------------------------------------------------------------
// Audit Finding #1 (views): task-view and resultsSummary use the same EvidenceStageOptions reader
// ---------------------------------------------------------------------------
test("872 audit #1 views: taskDetail, tasksSummary, and resultsSummary reflect post-audit drift via shared stageOptions", async (t) => {
	const r = makeRepo(t, { "a.ts": "1\n", "other.ts": "1\n" });
	const logPath = writeStructuredEditLog(t, ["a.ts"]);
	const f = setupHarness(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "2\n");
			return { text: "ok", logPath };
		}
		return { text: AUDIT_COMPLETE };
	});
	await f.call({ need: "cambia a.ts", agent: "work-1" });
	const work = lastRun(f);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const turnRec: PodaDelegationRecord = {
		v: 1,
		at: new Date().toISOString(),
		kind: "turn",
		parent: PARENT,
		asked: "",
		slot: null,
		words: [],
		needHash: "",
		files: 0,
		labels: [],
		turn: {
			cli: "claude",
			model: "m",
			effort: "medium",
			ok: true,
			cancelled: false,
			violation: false,
			resumed: false,
			wallMs: 1000,
			usage: null,
			quota: null,
		},
	};
	const history = [...f.records, turnRec];
	const now = Date.now() + 1000;

	const cleanOpts = await evidenceNowOptionsAsync(history, r.dir);
	assert.equal(recentTasks(history, 6, cleanOpts)[0]?.evidence, "audited");
	assert.match(tasksSummary(history, now, undefined, cleanOpts), /auditada sin problemas/);
	assert.match(taskDetail(history, 1, undefined, cleanOpts) ?? "", /auditado sin problemas/);
	assert.match(resultsSummary(history, [], now, undefined, cleanOpts), /1 de 1 trabajo revisado sin problemas/);

	// Now modify an un-cited preexisting file -> ALL views must immediately drop verified/audited-clean!
	r.write("other.ts", "mutated-after-audit\n");
	const driftedOpts = await evidenceNowOptionsAsync(history, r.dir);
	assert.equal(recentTasks(history, 6, driftedOpts)[0]?.evidence, "unverified");
	assert.match(tasksSummary(history, now, undefined, driftedOpts), /sin verificar/);
	assert.match(resultsSummary(history, [], now, undefined, driftedOpts), /0 de 1 trabajo revisado sin problemas/);
});
