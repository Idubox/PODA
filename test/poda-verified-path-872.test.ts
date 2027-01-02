import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { EVIDENCE_ROOM } from "../src/poda/terminal/audit-evidence.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { evidenceNowOptionsAsync } from "../src/poda/terminal/evidence-now.js";
import { captureFileSnapshot } from "../src/poda/terminal/file-evidence.js";
import { AUDIT_COMPLETE, defectsByRun, runStages, testChecksOf, verifiedRuns } from "../src/poda/terminal/learning.js";
import { fileKey } from "../src/poda/terminal/file-key.js";
import { evaluateTaskVerification, filePodaTaskStore, hashTaskContent, hashTaskFiles } from "../src/poda/terminal/task-recovery.js";

const PARENT = "poda-terminal:t:1";
const FINDING = "- **Defecto alto.** — `a.ts:1` falla.\n";
const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "work-2", harness: "opencode", model: "m2", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "audit-1", harness: "codex", model: "m3", effort: null, role: "Auditoría", canWrite: false },
];

function repo(t: TestContext, files: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "poda-verified-"));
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

function setup(dir: string, answer: (slot: string, text: string, n: number) => Partial<PodaAgentReply>) {
	const records: PodaDelegationRecord[] = [];
	const sent: { slot: string; text: string }[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot, text }): PodaAgentCall => {
			sent.push({ slot, text });
			const n = sent.length;
			const reply: PodaAgentReply = {
				ok: true,
				text: "ok",
				slot,
				harness: slot === "audit-1" ? "codex" : "opencode",
				model: "m",
				sessionId: null,
				durationMs: 10,
				tokens: null,
				notes: [],
				runId: `IDU-872-${slot}-${n}`,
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
	};
	const call = async (args: object) => {
		const result = await callDelegateTool(args, options);
		return { text: result.content[0]!.text, isError: result.isError === true };
	};
	return { records, sent, options, call };
}

const lastRun = (f: { records: readonly PodaDelegationRecord[] }): PodaDelegationRecord => f.records.filter((record) => record.kind === "run").at(-1)!;

function confirmedEditLog(t: TestContext, files: readonly string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-verified-log-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const logPath = join(dir, "cli.jsonl");
	const lines: string[] = [];
	files.forEach((file, i) => {
		const id = `e-${i + 1}`;
		lines.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Edit", input: { file_path: file } }] } }));
		lines.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: "ok" }] } }));
	});
	writeFileSync(logPath, `${lines.join("\n")}\n`, "utf8");
	return logPath;
}

test("872 path: one author, clean audit, verified", async (t) => {
	const r = repo(t, { "a.ts": "const a = 1;\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") r.write("a.ts", "const a = 2;\n");
		return { text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho" };
	});
	await f.call({ need: "cambia a", agent: "work-1" });
	const work = lastRun(f);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.verdict, "clean");
	assert.equal(audit.clean, true);
	assert.deepEqual(audit.evidence?.files, ["a.ts"]);
	const nowOpts = await evidenceNowOptionsAsync(f.records, r.dir);
	const stage = runStages(f.records, nowOpts).get(work.runId!)!;
	assert.equal(stage.verified, true);
	assert.equal(stage.label, "verificado (auditado)");
	assert.deepEqual([...verifiedRuns(f.records, nowOpts)], [work.runId]);
});

test("872 path: findings, another agent corrects, new clean audit verifies the correction and the original keeps its finding", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const logA = confirmedEditLog(t, ["a.ts"]);
	let auditReply = FINDING;
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "2\n");
			return { text: "hecho", logPath: logA };
		}
		if (slot === "work-2") {
			r.write("a.ts", "3\n");
			return { text: "corregido", logPath: logA };
		}
		return { text: auditReply };
	});
	await f.call({ need: "haz a", agent: "work-1" });
	const first = lastRun(f);
	await f.call({ need: `audita los cambios de ${first.runId}`, agent: "audit-1" });
	const defectAudit = lastRun(f);
	assert.equal(defectAudit.verdict, "defects");
	assert.deepEqual(defectAudit.attributed, { [first.runId!]: 1 });
	assert.equal(defectsByRun(f.records).get(first.runId!), 1);

	auditReply = AUDIT_COMPLETE;
	await f.call({ need: "corrige a", agent: "work-2" });
	const second = lastRun(f);
	await f.call({ need: `audita los cambios de ${second.runId}`, agent: "audit-1" });
	const cleanAudit = lastRun(f);
	assert.equal(cleanAudit.verdict, "clean");
	assert.equal(cleanAudit.clean, true);
	const nowOpts = await evidenceNowOptionsAsync(f.records, r.dir);
	assert.deepEqual([...verifiedRuns(f.records, nowOpts)], [second.runId]);
	assert.equal(runStages(f.records, nowOpts).get(first.runId!)!.verified, false);
	assert.equal(defectsByRun(f.records).get(first.runId!), 1, "the original still carries its finding");
});

test("872 path: replacement of cut work leaves the cut run unverified and verifies the replacement", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "2\n");
			return { text: "cortado", outcome: "incomplete" };
		}
		if (slot === "work-2") r.write("a.ts", "3\n");
		return { text: slot === "audit-1" ? AUDIT_COMPLETE : "corregido" };
	});
	await f.call({ need: "haz a", agent: "work-1" });
	const cut = lastRun(f);
	assert.equal(cut.outcome, "incomplete");
	await f.call({ need: "termina a", agent: "work-2" });
	const replacement = lastRun(f);
	await f.call({ need: `audita los cambios de ${replacement.runId}`, agent: "audit-1" });
	const verified = verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir));
	assert.equal(verified.has(cut.runId!), false);
	assert.equal(verified.has(replacement.runId!), true);
});

test("872 path: two authors in the same file never invent an author", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") r.write("a.ts", "2\n");
		if (slot === "work-2") r.write("a.ts", "3\n");
		return { text: slot === "audit-1" ? FINDING : "hecho" };
	});
	await f.call({ need: "haz a", agent: "work-1" });
	await f.call({ need: "cambia a otra vez", agent: "work-2" });
	await f.call({ need: "audita los cambios", agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.unattributed, 1);
	assert.deepEqual(audit.attributed ?? {}, {});
	assert.equal(defectsByRun(f.records).size, 0);
	assert.equal(verifiedRuns(f.records, { currentHashes: hashTaskFiles(r.dir, ["a.ts"]) }).size, 0);
});

test("872 path: a partial audit does not verify", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "2\n");
			writeFileSync(join(r.dir, "asset.bin"), Buffer.from([0, 1, 2, 3]));
		}
		return { text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho" };
	});
	await f.call({ need: "cambia a", agent: "work-1" });
	const work = lastRun(f);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.verdict, "partial");
	assert.equal(audit.clean, undefined);
	assert.equal(verifiedRuns(f.records, { currentHashes: hashTaskFiles(r.dir, ["a.ts", "asset.bin"]) }).size, 0);
});

test("872 path: an inconclusive audit does not verify", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") r.write("a.ts", "2\n");
		return { text: slot === "audit-1" ? "Lo he mirado por encima." : "hecho" };
	});
	await f.call({ need: "cambia a", agent: "work-1" });
	const work = lastRun(f);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.verdict, "inconclusive");
	assert.equal(audit.clean, undefined);
	assert.equal(verifiedRuns(f.records, { currentHashes: hashTaskFiles(r.dir, ["a.ts"]) }).size, 0);
});

test("872 path: a later edit expires the verification", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") r.write("a.ts", "2\n");
		return { text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho" };
	});
	await f.call({ need: "cambia a", agent: "work-1" });
	const work = lastRun(f);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), true);
	await f.call({ action: "edit", edit: { file: "a.ts", old: "2\n", new: "3\n" } });
	const stage = runStages(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).get(work.runId!)!;
	assert.equal(stage.verified, false);
	assert.notEqual(stage.stage, "verified");
	assert.ok(stage.expired.includes("a.ts"));
});

test("872 path: two audits by groups verify the work by their union", async (t) => {
	const size = Math.floor(EVIDENCE_ROOM * 0.28);
	const r = repo(t, { "a.ts": "a\n", "b.ts": "b\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", `${"a".repeat(size)}\n`);
			r.write("b.ts", `${"b".repeat(size)}\n`);
		}
		return { text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho" };
	});
	await f.call({ need: "cambia a y b", agent: "work-1" });
	const work = lastRun(f);
	await f.call({ need: `audita los cambios de ${work.runId} en a.ts`, files: [join(r.dir, "a.ts")], agent: "audit-1" });
	const first = lastRun(f);
	assert.equal(first.verdict, "clean");
	assert.deepEqual(first.evidence?.files, ["a.ts"]);
	await f.call({ need: `audita los cambios de ${work.runId} en b.ts`, files: [join(r.dir, "b.ts")], agent: "audit-1" });
	const second = lastRun(f);
	assert.equal(second.verdict, "clean");
	assert.deepEqual(second.evidence?.files, ["b.ts"]);
	const stage = runStages(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).get(work.runId!)!;
	assert.equal(stage.audited?.groups, 2);
	assert.equal(stage.verified, true);
	assert.equal(stage.label, "verificado (auditado)");
});

/** Two files of one task, audited one by one, and what the log of the task says of it. */
async function auditedInTwo(
	t: TestContext,
	second: (f: ReturnType<typeof setup>, r: ReturnType<typeof repo>, runId: string) => Promise<void>,
	answer: () => string = () => AUDIT_COMPLETE,
	finalNeed: (runId: string, file: string) => string = (runId, file) => `audita los cambios de ${runId} en ${file}`,
) {
	const r = repo(t, { "a.ts": "a\n", "b.ts": "b\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") {
			r.write("a.ts", "a2\n");
			r.write("b.ts", "b2\n");
		}
		return { text: slot === "audit-1" ? answer() : "hecho" };
	});
	const root = mkdtempSync(join(tmpdir(), "poda-union-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const store = filePodaTaskStore(r.dir, { root });
	const task = store.startTask({ brief: "cambia a y b" }).task!;
	Object.assign(f.options, { taskStore: store, taskId: task.id });
	const audit = (runId: string, file: string) => f.call({ need: `audita los cambios de ${runId} en ${file}`, files: [join(r.dir, file)], agent: "audit-1" });
	await f.call({ need: "cambia a y b", agent: "work-1" });
	const work = lastRun(f).runId!;
	await audit(work, "a.ts");
	assert.equal(store.getTask(task.id)!.evidence, "none", "half of the work is not all of it");
	await second(f, r, work);
	await f.call({ need: finalNeed(work, "b.ts"), files: [join(r.dir, "b.ts")], agent: "audit-1" });
	const snap = await captureFileSnapshot(r.dir);
	const events = store.readEvents(task.id);
	const verdict = evaluateTaskVerification({
		taskId: task.id,
		events,
		observation: {
			kind: "complete",
			treeDigest: snap.treeDigest,
			pathsDigest: snap.pathsDigest,
			currentCodeHashes: Object.fromEntries([...snap.code.entries()].map(([p, e]) => [p, e.hash])),
		},
	});
	return {
		evidence: verdict.state,
		diskEvidence: store.getTask(task.id)!.evidence,
		verdict,
		last: events.filter((event) => event.type === "audit" || event.type === "verified").at(-1)!,
		records: f.records,
	};
}

test("872 path: the task is verified by the union of its clean audits, and says which ones (disk stores ONLY facts)", async (t) => {
	const done = await auditedInTwo(t, async () => {});
	assert.equal(done.evidence, "verified");
	assert.notEqual(done.diskEvidence, "verified", "disk checkpoint never persists verified");
	assert.equal(done.last.type, "audit", "disk event is audit, never verified");
	assert.equal((done.last.data.withAudits as string[]).length, 1);
});

test("872 path: an earlier audit of another content does not count for the union", async (t) => {
	const done = await auditedInTwo(t, async (f) => void (await f.call({ action: "edit", edit: { file: "a.ts", old: "a2\n", new: "a3\n" } })));
	assert.notEqual(done.evidence, "verified");
	assert.deepEqual(done.verdict.uncovered, ["a.ts"]);
});

test("872 path: what a later audit found wrong takes the earlier clean one out of the union", async (t) => {
	let said = AUDIT_COMPLETE;
	const done = await auditedInTwo(
		t,
		async (f, r, runId) => {
			said = FINDING;
			await f.call({ need: `revisa otra vez los cambios de ${runId} en a.ts`, files: [join(r.dir, "a.ts")], agent: "audit-1" });
			assert.equal(lastRun(f).verdict, "defects");
			said = AUDIT_COMPLETE;
		},
		() => said,
	);
	assert.notEqual(done.evidence, "verified");
	assert.ok(done.verdict.state === "failed" || done.verdict.uncovered.includes("a.ts"));
});

test("872 path: an audit with problems keeps invalidating even after the global history is cleared", async (t) => {
	let said = AUDIT_COMPLETE;
	const done = await auditedInTwo(
		t,
		async (f, r, runId) => {
			said = FINDING;
			await f.call({ need: `revisa otra vez los cambios de ${runId} en a.ts`, files: [join(r.dir, "a.ts")], agent: "audit-1" });
			assert.equal(lastRun(f).verdict, "defects");
			// The global ledger forgets; the task log keeps the doubtful audit.
			f.records.length = 0;
			said = AUDIT_COMPLETE;
		},
		() => said,
	);
	assert.notEqual(done.evidence, "verified");
	assert.ok(done.verdict.state === "failed" || done.verdict.uncovered.includes("a.ts"));
});

test("872 path: the second audit adds to the union even when its request does not name the work run id", async (t) => {
	const done = await auditedInTwo(t, async () => {}, () => AUDIT_COMPLETE, (_runId, file) => `audita los cambios en ${file}`);
	assert.equal(done.evidence, "verified");
	assert.equal(done.last.type, "audit");
});

test("872 path: a test event of this project does not affect a run record of another project (testChecksOf with project)", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") r.write("a.ts", "2\n");
		return { text: "hecho" };
	});
	await f.call({ need: "cambia a", agent: "work-1" });
	const mine = lastRun(f);
	assert.ok(mine.project, "the run record names its project");
	const other = { ...mine, runId: "IDU-OTHER-PROJECT", project: "another-project" } as PodaDelegationRecord;
	const snap = await captureFileSnapshot(r.dir);
	const current = hashTaskFiles(r.dir, ["a.ts"]);
	const at = new Date(Date.parse(mine.at) + 1_000).toISOString();
	const events = [{ type: "test", at, data: { result: { name: "test", ok: true, at, files: [], revision: current, treeDigest: snap.treeDigest, evidenceComplete: true } } }];
	const checks = testChecksOf([], events, mine.project);
	assert.deepEqual(checks.map((check) => check.project), [mine.project]);
	const stages = runStages([mine, other], { currentHashes: current, currentTreeDigest: snap.treeDigest, project: mine.project, events });
	assert.equal(stages.get(mine.runId!)!.verified, true);
	assert.equal(stages.get(other.runId!)!.verified, false, "the event of this project says nothing of another");
});

test("fileKey: win32 is case-insensitive and linux keeps the case, with the same slashes", () => {
	assert.equal(fileKey(".\\src\\A.ts", "win32"), "src/a.ts");
	assert.equal(fileKey("./src/A.ts", "win32"), "src/a.ts");
	assert.equal(fileKey(".\\src\\A.ts", "linux"), "src/A.ts");
	assert.equal(fileKey("./src/A.ts", "linux"), "src/A.ts");
});

test("872 path: a deleted file is verified as missing", async (t) => {
	const r = repo(t, { "a.ts": "1\n", "keep.ts": "k\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") rmSync(join(r.dir, "a.ts"));
		return { text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho" };
	});
	await f.call({ need: "borra a", agent: "work-1" });
	const work = lastRun(f);
	assert.ok(work.changed?.includes("a.ts"));
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.evidence?.hashes?.["a.ts"], "missing");
	const current = hashTaskFiles(r.dir, ["a.ts"]);
	assert.deepEqual(current, { "a.ts": "missing" });
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), true);
});

test("872 path: a writer that ended after the audit started is not verified by it", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") r.write("a.ts", "2\n");
		return { text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho" };
	});
	await f.call({ need: "cambia a", agent: "work-1" });
	const work = lastRun(f);
	await f.call({ need: `audita los cambios de ${work.runId}`, agent: "audit-1" });
	const audit = lastRun(f);
	const nowOpts = await evidenceNowOptionsAsync(f.records, r.dir);
	assert.equal(verifiedRuns(f.records, nowOpts).has(work.runId!), true);
	const earlier = { ...audit, at: new Date(Date.parse(work.at) - 1_000).toISOString() };
	const history = [work, earlier];
	const stage = runStages(history, nowOpts).get(work.runId!)!;
	assert.equal(stage.verified, false, "the audit started before the writer finished");
});

test("872 path: a passing whole-project test verifies as tested", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") r.write("a.ts", "2\n");
		return { text: "hecho" };
	});
	await f.call({ need: "cambia a", agent: "work-1" });
	const work = lastRun(f);
	const snap = await captureFileSnapshot(r.dir);
	const current = hashTaskFiles(r.dir, ["a.ts"]);
	f.records.push({
		v: 1,
		at: new Date(Date.parse(work.at) + 1_000).toISOString(),
		kind: "direct",
		parent: PARENT,
		asked: "test",
		slot: null,
		words: [],
		needHash: "",
		files: 0,
		labels: [],
		direct: "test",
		ok: true,
		testName: "test",
		testScope: [],
		testRevision: current,
		testTreeDigest: snap.treeDigest,
		testEvidenceComplete: true,
		...(work.project ? { project: work.project } : {}),
	} as PodaDelegationRecord);
	const stage = runStages(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).get(work.runId!)!;
	assert.equal(stage.verified, true);
	assert.equal(stage.label, "verificado (probado)");
});

test("872 path: work already committed in git and audited naming the commit is verified", async (t) => {
	const r = repo(t, { "a.ts": "1\n" });
	const f = setup(r.dir, (slot) => {
		if (slot === "work-1") r.write("a.ts", "2\n");
		return { text: slot === "audit-1" ? AUDIT_COMPLETE : "hecho" };
	});
	await f.call({ need: "cambia a", agent: "work-1" });
	const work = lastRun(f);
	const sha = r.commit("trabajo");
	await f.call({ need: `audita el commit ${sha.slice(0, 8)}`, agent: "audit-1" });
	const audit = lastRun(f);
	assert.equal(audit.verdict, "clean");
	assert.equal(audit.clean, true);
	assert.equal(audit.evidence?.hashes?.["a.ts"], hashTaskContent(Buffer.from("2\n")));
	assert.equal(verifiedRuns(f.records, await evidenceNowOptionsAsync(f.records, r.dir)).has(work.runId!), true);
});
