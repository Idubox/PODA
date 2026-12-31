/**
 * #885: /resultados and /aprendizaje judge the whole history once for a screen, and go through the fingerprints of each test once.
 * With 300 turns recorded, opening a task took eleven seconds: each of the six recent tasks judged everything again. What is counted
 * here is how many times the record is gone through, not how long it takes, so that a slow PC does not make it fail.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { hashOf, runStages } from "../src/poda/terminal/learning.js";
import { recentTasks, taskDetail, tasksSummary } from "../src/poda/terminal/task-view.js";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const at = (minutes: number): string => new Date(START + minutes * 60_000).toISOString();
const FILES = 6;
const TASKS = 12;

/** Tasks that wrote different files, and a test of the whole project after them all, whose fingerprints say how often they are walked. */
function history(): { readonly records: PodaDelegationRecord[]; readonly walked: () => number } {
	const records: PodaDelegationRecord[] = [];
	const revision: Record<string, string> = {};
	for (let task = 0; task < TASKS; task++) {
		const parent = `poda-terminal:screen-${task}:1`;
		const files = Array.from({ length: FILES }, (_, n) => `src/part-${task}/file-${n}.ts`);
		const hashes = Object.fromEntries(files.map((file, n) => [file, `hash-${task}-${n}`]));
		Object.assign(revision, hashes);
		const base = { v: 1, parent, words: [], needHash: "n", files: 0, labels: [], ok: true, outcome: "finished" };
		records.push({ ...base, kind: "run", at: at(task * 10), asked: "work-1", slot: "work-1", ranSlot: "work-1", harness: "claude", model: "m", runId: `W-${task}`, wrote: true, changed: files, fileHashes: hashes } as unknown as PodaDelegationRecord);
		records.push({ ...base, kind: "turn", at: at(task * 10 + 5), slot: null, turn: { cli: "claude", model: "m", effort: "high", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 60_000, usage: null, quota: null } } as unknown as PodaDelegationRecord);
	}
	let times = 0;
	const testRevision = new Proxy(revision, { ownKeys: (target) => { times++; return Reflect.ownKeys(target); } });
	// Of a screen that has no task: only judging the whole history reads it.
	records.push({ v: 1, kind: "direct", direct: "test", at: at(TASKS * 10), slot: null, parent: null, words: [], needHash: "", files: 0, labels: [], ok: true, testName: "test", testScope: [], testRevision } as unknown as PodaDelegationRecord);
	return { records, walked: () => times };
}

test("the fingerprints of a test are gone through once, whatever the runs and the files that it proves", () => {
	const { records, walked } = history();
	const stages = runStages(records);
	assert.equal(stages.size, TASKS);
	for (const stage of stages.values()) assert.equal(stage.label, "verificado (probado)");
	assert.equal(walked(), 1);
});

test("a screen judges the whole history once, and not once for each task", () => {
	const now = START + TASKS * 10 * 60_000 + 60_000;
	for (const [name, open] of [
		["recentTasks", (records) => recentTasks(records)],
		["/resultados", (records) => tasksSummary(records, now)],
		["/resultados 1", (records) => taskDetail(records, 1)],
	] as const satisfies readonly (readonly [string, (records: PodaDelegationRecord[]) => unknown])[]) {
		const { records, walked } = history();
		assert.ok(open(records));
		assert.equal(walked(), 1, name);
	}
	const { records } = history();
	assert.deepEqual(recentTasks(records).map((task) => task.evidence), Array.from({ length: 6 }, () => "tested"));
	assert.match(taskDetail(records, 1) ?? "", /sus pruebas pasan/);
});

test("what is kept while judging does not outlive it: a map that changes later is read again", () => {
	const { records } = history();
	const own = records[0]!.fileHashes as Record<string, string>;
	runStages(records);
	own["src/part-0/file-0.ts"] = "another";
	assert.equal(hashOf(own, "src/part-0/file-0.ts"), "another");
	assert.equal(runStages(records).get("W-0")?.verified, false);
	assert.equal(runStages(records).get("W-1")?.verified, true);
});
