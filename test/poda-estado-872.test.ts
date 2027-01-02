/**
 * #872: Consolidated run status in `idu_do` `list` and `check` built strictly on `decideVerification`,
 * plus regression tests for all 5 defects of feat/872-estado-consolidado (d237592):
 *   1. Membership by project AND task even when `parent` matches.
 *   2. Never claim a state if the record did not reach disk (explicitly say so).
 *   3. `list` shows finished runs even when active/pending runs exist.
 *   4. An errored run is NEVER announced as "terminado".
 *   5. `check` preserves the delivery reservation (`answeredResult(wrapped, run, true)`).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import {
	callDelegateTool,
	markAnswerDelivered,
	PODA_DO_TOOL,
	podaDoTool,
	releaseAnswerDelivery,
	type DelegateToolOptions,
	type DelegateToolResult,
} from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { evidenceNowOptionsAsync, projectKey } from "../src/poda/terminal/evidence-now.js";
import { captureFileSnapshot } from "../src/poda/terminal/file-evidence.js";
import { runStages } from "../src/poda/terminal/learning.js";
import { filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";
import { taskDetail } from "../src/poda/terminal/task-view.js";

const AGENTS: PodaAgentInfo[] = [
	{ slot: "work-1", harness: "opencode", model: "m3", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "work-2", harness: "opencode", model: "m3", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "audit-1", harness: "codex", model: "gpt", effort: null, role: "Auditoría", canWrite: false },
];
const say = (result: DelegateToolResult): string => result.content[0]!.text;
const base = { v: 1 as const, asked: "work-1", slot: null, words: [], needHash: "h", files: 0, labels: [] as const };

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

interface Box {
	readonly dir: string;
	readonly records: PodaDelegationRecord[];
	readonly options: DelegateToolOptions;
	finish(reply?: Partial<PodaAgentReply>): void;
	finishSlot(slot: string, reply?: Partial<PodaAgentReply>): void;
	waitDone(runId: string): Promise<void>;
}

function writableBox(extraOpts: Partial<DelegateToolOptions> = {}): Box {
	const dir = mkdtempSync(join(tmpdir(), "poda-estado-"));
	spawnSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
	writeFileSync(join(dir, "src", "b.ts"), "export const b = 1;\n");
	const records: PodaDelegationRecord[] = [];
	const finishers = new Map<string, (reply?: Partial<PodaAgentReply>) => void>();
	const queuedBySlot = new Map<string, Partial<PodaAgentReply>>();
	let lastSlot: string | null = null;
	let queuedAny: Partial<PodaAgentReply> | null = null;
	let seq = 0;
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): PodaAgentCall => {
			const mySeq = ++seq;
			lastSlot = slot;
			let resolveFn: (reply?: Partial<PodaAgentReply>) => void = () => {};
			const done = new Promise<PodaAgentReply>((resolve) => {
				let settled = false;
				resolveFn = (reply: Partial<PodaAgentReply> = {}) => {
					if (settled) return;
					settled = true;
					if (reply.ok !== false && slot === "work-1") {
						writeFileSync(join(dir, "src", "a.ts"), "export const a = 2;\n");
						writeFileSync(join(dir, "src", "b.ts"), "export const b = 2;\n");
					}
					resolve({
						ok: true,
						text: "hecho",
						slot,
						harness: "opencode",
						model: "m3",
						sessionId: null,
						durationMs: 1000,
						tokens: { input: 100, output: 10 },
						notes: [],
						runId: `IDU-estado-${mySeq}`,
						...reply,
					});
				};
				finishers.set(slot, resolveFn);
				if (queuedBySlot.has(slot)) {
					const pending = queuedBySlot.get(slot)!;
					queuedBySlot.delete(slot);
					queueMicrotask(() => resolveFn(pending));
				} else if (queuedAny !== null) {
					const pending = queuedAny;
					queuedAny = null;
					queueMicrotask(() => resolveFn(pending));
				}
			});
			return { cancel: () => resolveFn({ ok: false, text: "cancelado", outcome: "stopped" }), done };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: dir,
		clean: false,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 20, stopMs: 200 },
		ledger: { record: (entry) => { records.push(entry); return true; }, history: () => records },
		...extraOpts,
	};
	return {
		dir,
		records,
		options,
		finish: (reply = {}) => {
			if (lastSlot && finishers.has(lastSlot)) {
				const fn = finishers.get(lastSlot)!;
				finishers.delete(lastSlot);
				fn(reply);
			} else {
				queuedAny = reply;
			}
		},
		finishSlot: (slot, reply = {}) => {
			if (finishers.has(slot)) {
				const fn = finishers.get(slot)!;
				finishers.delete(slot);
				fn(reply);
			} else {
				queuedBySlot.set(slot, reply);
			}
		},
		waitDone: async (runId) => {
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline) {
				const run = options.runs?.get(runId);
				if (!run || run.finished) return;
				await new Promise((resume) => setTimeout(resume, 20));
			}
			throw new Error(`Timed out waiting for ${runId} to finish`);
		},
	};
}

async function auditClean(dir: string, work: PodaDelegationRecord, files: readonly string[]): Promise<PodaDelegationRecord> {
	const snap = await captureFileSnapshot(dir);
	return {
		...base,
		at: new Date(Date.parse(work.at) + 1_000).toISOString(),
		kind: "run",
		parent: work.parent,
		asked: "audit-1",
		slot: "audit-1",
		ranSlot: "audit-1",
		runId: `IDU-audit-${files.length}`,
		harness: "codex",
		model: "gpt",
		ok: true,
		outcome: "finished",
		wrote: false,
		changed: [],
		project: work.project,
		audited: work.runId!,
		reviewed: [work.runId!],
		clean: true,
		verdict: "clean",
		defects: 0,
		fileEvidence: { state: "unchanged", complete: true, blocksVerification: false, treeDigest: snap.treeDigest },
		evidence: {
			files: [...files],
			coverage: "full",
			hashes: Object.fromEntries(files.map((file) => [file, work.fileHashes![file]!])),
			treeDigest: snap.treeDigest,
			pathsDigest: snap.pathsDigest,
		},
	};
}

const turn = (parent: string, task: string, at: string): PodaDelegationRecord => ({
	...base,
	at,
	kind: "turn",
	parent,
	asked: "",
	task,
	slot: null,
	turn: { cli: "claude", model: "m", effort: "auto", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 1_000, usage: null, quota: null },
});

test("estado consolidado: check and /resultados share the exact verdict from decideVerification, and drift expires both naming the stale file", async () => {
	const box = writableBox();
	try {
		const started = say(await callDelegateTool({ action: "start", need: "cambia a y b", agent: "work-1" }, box.options));
		const id = /^Started (\S+) /.exec(started)![1]!;
		box.finish();
		await box.waitDone(id);
		const waited = await callDelegateTool({ action: "wait", run: id }, box.options);
		markAnswerDelivered(waited);
		assert.match(say(waited), /hecho$/);
		const work = box.records.find((record) => record.kind === "run")!;
		assert.deepEqual([[...(work.changed ?? [])].sort(), work.project], [["src/a.ts", "src/b.ts"], projectKey(box.dir)]);

		// Partial audit: 1 of 2 covered, missing src/b.ts.
		box.records.push(await auditClean(box.dir, work, ["src/a.ts"]));
		const partialLine = say(await callDelegateTool({ action: "check", run: id }, box.options));
		assert.match(partialLine, /^work-1-[0-9a-f]{6} · work-1 · terminado \(auditoría parcial, 1 de 2; falta src\/b\.ts\) · archivos cubiertos: 1 de 2 · falta: src\/b\.ts/);
		assert.match(partialLine, /hecho$/);

		// Full audit: verified (audited) in check AND in /resultados!
		box.records.pop();
		box.records.push(await auditClean(box.dir, work, ["src/a.ts", "src/b.ts"]));
		const verified = say(await callDelegateTool({ action: "check", run: id }, box.options));
		assert.match(verified, /^work-1-[0-9a-f]{6} · work-1 · verificado \(auditado\) · archivos cubiertos: 2 de 2 · falta: ninguno/);
		const nowOpts = await evidenceNowOptionsAsync(box.records, box.dir);
		const stage = runStages(box.records, nowOpts).get(work.runId!)!;
		assert.equal(stage.verdict.state, "verified");
		assert.equal(stage.label, "verificado (auditado)");
		const detail = taskDetail(box.records, 1, undefined, nowOpts)!;
		assert.match(detail, /work-1 .+ · terminó, auditado sin problemas/);

		// Mutate src/a.ts after audit -> stale in BOTH check and /resultados, naming src/a.ts!
		writeFileSync(join(box.dir, "src", "a.ts"), "export const a = 3;\n");
		const expired = say(await callDelegateTool({ action: "check", run: id }, box.options));
		assert.match(expired, /auditado \(evidencia caducada: src\/a\.ts\)/);
		assert.match(expired, /caducados: src\/a\.ts/);
		assert.doesNotMatch(expired, /verificado/);
		const driftedOpts = await evidenceNowOptionsAsync(box.records, box.dir);
		assert.match(taskDetail(box.records, 1, undefined, driftedOpts)!, /auditado \(evidencia caducada: src\/a\.ts\)/);

		// list with nobody working shows finished runs with the same verdict label.
		const listed = say(await callDelegateTool({ action: "list" }, box.options));
		assert.match(listed, /^No agent of this turn is working and no answer is waiting\.\nAcabadas en este turno:\nwork-1-[0-9a-f]{6} · work-1 · auditado \(evidencia caducada: src\/a\.ts\)$/);
	} finally {
		rmDirSafe(box.dir);
	}
});

test("estado defect #1: membership enforces project AND task even when parent matches", async () => {
	const box = writableBox();
	const root = mkdtempSync(join(tmpdir(), "poda-estado-d1-"));
	try {
		const store = filePodaTaskStore(box.dir, { root });
		const t1 = store.startTask({ brief: "tarea 1" }).task!;
		const t2 = store.startTask({ brief: "tarea 2" }).task!;
		const optsT1: DelegateToolOptions = { ...box.options, taskStore: store, taskId: t1.id };
		const started = say(await callDelegateTool({ action: "start", need: "cambia a y b", agent: "work-1" }, optsT1));
		const id = /^Started (\S+) /.exec(started)![1]!;
		box.finish();
		await box.waitDone(id);
		await callDelegateTool({ action: "wait", run: id }, optsT1);
		const work = box.records.find((r) => r.kind === "run")!;
		box.records.push(await auditClean(box.dir, work, ["src/a.ts", "src/b.ts"]));

		// Same parent, DIFFERENT project -> MUST reject!
		const otherDir = mkdtempSync(join(tmpdir(), "poda-estado-other-proj-"));
		try {
			const otherProjRes = await callDelegateTool(
				{ action: "check", run: work.runId! },
				{ ...optsT1, workingDir: otherDir, runs: new Map(), taskStore: undefined, taskId: undefined },
			);
			assert.equal(otherProjRes.isError, true, "same parent in another project must NEVER leak run status");
		} finally {
			rmDirSafe(otherDir);
		}

		// Same parent AND same project, DIFFERENT task -> MUST reject!
		const otherTaskRes = await callDelegateTool(
			{ action: "check", run: work.runId! },
			{ ...optsT1, taskId: t2.id, runs: new Map() },
		);
		assert.equal(otherTaskRes.isError, true, "same parent in another task must NEVER leak run status");

		// Same project AND same task (even in a new turn) -> allowed!
		box.records.push(turn("poda-terminal:t:1", "T1", work.at), turn("poda-terminal:t:2", "T1", new Date().toISOString()));
		const sameTaskRes = await callDelegateTool(
			{ action: "check", run: work.runId! },
			{ ...optsT1, parent: "poda-terminal:t:2", runs: new Map() },
		);
		assert.notEqual(sameTaskRes.isError, true);
		assert.match(say(sameTaskRes), /verificado \(auditado\)/);
	} finally {
		rmDirSafe(box.dir);
		rmDirSafe(root);
	}
});

test("estado defect #2: if ledger write failed to reach disk, check and list explicitly say so and never claim a state", async () => {
	const box = writableBox({
		ledger: {
			record: () => false,
			history: () => [],
		},
	});
	try {
		const started = say(await callDelegateTool({ action: "start", need: "cambia a y b", agent: "work-1" }, box.options));
		const id = /^Started (\S+) /.exec(started)![1]!;
		box.finish();
		await box.waitDone(id);
		const waited = await callDelegateTool({ action: "wait", run: id }, box.options);
		markAnswerDelivered(waited);

		const checked = say(await callDelegateTool({ action: "check", run: id }, box.options));
		assert.match(checked, /sin registro en disco/i);
		assert.doesNotMatch(checked, /· terminado ·|· verificado|· sin cambios/);

		const listed = say(await callDelegateTool({ action: "list" }, box.options));
		assert.match(listed, /sin registro en disco/i);
		assert.doesNotMatch(listed, /· terminado$|· verificado|· sin cambios$/m);
	} finally {
		rmDirSafe(box.dir);
	}
});

test("estado defect #3: list shows finished runs EVEN WHEN another run is still working/pending", async () => {
	const box = writableBox();
	try {
		const s1 = say(await callDelegateTool({ action: "start", need: "cambia a", agent: "work-1" }, box.options));
		const id1 = /^Started (\S+) /.exec(s1)![1]!;
		box.finishSlot("work-1");
		await box.waitDone(id1);
		const w1 = await callDelegateTool({ action: "wait", run: id1 }, box.options);
		markAnswerDelivered(w1);

		const s2 = say(await callDelegateTool({ action: "start", need: "trabaja en paralelo", agent: "work-2" }, box.options));
		const id2 = /^Started (\S+) /.exec(s2)![1]!;

		const listed = say(await callDelegateTool({ action: "list" }, box.options));
		assert.ok(listed.includes(id2), `expected active run ${id2} in list:\n${listed}`);
		assert.match(listed, /Acabadas en este turno:/, `expected finished section alongside active run:\n${listed}`);
		assert.ok(listed.includes(id1), `expected finished run ${id1} in list:\n${listed}`);

		box.finishSlot("work-2", { ok: true, text: "listo 2" });
		await box.waitDone(id2);
	} finally {
		rmDirSafe(box.dir);
	}
});

test("estado defect #4: a run that ended with error is NEVER announced as terminado", async () => {
	for (const persist of [true, false]) {
		const box = writableBox(persist ? {} : { ledger: { record: () => false, history: () => [] } });
		try {
			const started = say(await callDelegateTool({ action: "start", need: "falla al ejecutar", agent: "work-1" }, box.options));
			const id = /^Started (\S+) /.exec(started)![1]!;
			box.finish({ ok: false, text: "error fatal del agente", outcome: "failed" });
			await box.waitDone(id);
			const waited = await callDelegateTool({ action: "wait", run: id }, box.options);
			markAnswerDelivered(waited);

			const checked = say(await callDelegateTool({ action: "check", run: id }, box.options));
			assert.match(checked, /falló/i, `persist=${persist}: ${checked}`);
			assert.doesNotMatch(checked, /· terminado\b/i, `persist=${persist}: ${checked}`);

			const listed = say(await callDelegateTool({ action: "list" }, box.options));
			assert.match(listed, /falló/i, `persist=${persist}: ${listed}`);
			assert.doesNotMatch(listed, /· terminado\b/i, `persist=${persist}: ${listed}`);
		} finally {
			rmDirSafe(box.dir);
		}
	}
});

test("estado defect #5: check preserves the delivery reservation (answeredResult(wrapped, run, true))", async () => {
	const box = writableBox();
	try {
		const started = say(await callDelegateTool({ action: "start", need: "cambia a y b", agent: "work-1" }, box.options));
		const id = /^Started (\S+) /.exec(started)![1]!;
		box.finish();
		await box.waitDone(id);

		// First check collects the finished answer and MUST reserve delivery so waitAny does not double-deliver while in-flight!
		const checked = await callDelegateTool({ action: "check", run: id }, box.options);
		assert.match(say(checked), /hecho$/);
		// While `checked` is in-flight (before markAnswerDelivered), waitAny must NOT re-serve the same answer!
		const waitDuring = await callDelegateTool({ action: "wait" }, box.options);
		assert.doesNotMatch(say(waitDuring), /hecho$/, "in-flight delivery reservation from check must prevent duplicate wait delivery");

		// Releasing delivery makes it deliverable again; marking delivered marks collected=true.
		releaseAnswerDelivery(checked);
		const checkedAgain = await callDelegateTool({ action: "check", run: id }, box.options);
		markAnswerDelivered(checkedAgain);
		assert.equal(box.options.runs!.get(id)!.collected, true);
	} finally {
		rmDirSafe(box.dir);
	}
});

test("estado consolidado: the tool description stays small and both Pi and Command Code expose the same updated text", () => {
	const full = podaDoTool({ workingDir: "C:/p" });
	assert.ok(PODA_DO_TOOL.description.length < 650);
	assert.ok(JSON.stringify(full).length < 2_800);
	assert.match(PODA_DO_TOOL.inputSchema.properties.action.description, /`list`: runs, ended\./);
	assert.match(PODA_DO_TOOL.inputSchema.properties.action.description, /check: any of task/);
	assert.ok(full.description.startsWith(PODA_DO_TOOL.description));
});
