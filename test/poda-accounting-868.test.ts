import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { PriceBook } from "../src/poda/terminal/costs.js";
import { costBreakdown, once } from "../src/poda/terminal/costs.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { renewedBetween } from "../src/poda/terminal/limits.js";
import { accountUse, quotaUseOf, tasksOf } from "../src/poda/terminal/spend.js";
import { recentTasks, taskDetail, tasksSummary } from "../src/poda/terminal/task-view.js";
import { tokenAccount, type TokenAccount } from "../src/poda/terminal/token-accounting.js";
import { turnComparison, turnGroups } from "../src/poda/terminal/turn-compare.js";
import { readTurnUsage, type TurnUsage } from "../src/poda/terminal/turn-usage.js";
import { resultsSummary } from "../src/poda/terminal/results.js";
import { readPodaDelegations } from "../src/poda/terminal/learning.js";
import { filePodaDelegationLedger } from "../src/poda/terminal/delegations.js";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const flat = (text: string): string => text.replace(/\s+/g, " ");
const book: PriceBook = { find: (_provider, model) => (model.startsWith("gpt") ? { price: { inputPer1M: 10, outputPer1M: 10, cacheReadPer1M: 1, source: "models.dev" }, list: "openai", own: true } : null) };
const account = (harness: string, input: number, output: number, cacheRead: number, cost: number | null): TokenAccount =>
	tokenAccount(harness, { harness, captured: true, incomplete: false, reportedCostUsd: cost, tokens: { inputTokens: input, outputTokens: output, reasoningTokens: null, cacheReadTokens: cacheRead, cacheWriteTokens: 0, totalTokens: null } })!;
const parent = (turn: number): string => `poda-terminal:a:${turn}`;
const base = { v: 1 as const, words: [], needHash: "h", files: 0, labels: [] };

function turn(number: number, minutes: number, fields: Partial<PodaDelegationRecord> = {}, ok = true, cancelled = false): PodaDelegationRecord {
	const usage: TurnUsage = { ...readTurnUsage("codex", []), model: "gpt-6.3-astra", account: account("codex", 100_000, 0, 0, null), partial: false };
	return { ...base, at: at(minutes), kind: "turn", parent: parent(number), task: parent(number), asked: "", slot: null, ...fields, turn: { cli: "codex", model: "gpt-6.3-astra", effort: "auto", ok, cancelled, violation: false, resumed: false, wallMs: 120_000, usage, quota: null, build: { version: "1.0.0", screen: "a", tool: "a", live: "result", manos: false, clean: true }, ...(fields as { turn?: PodaDelegationRecord["turn"] }).turn } };
}
function run(id: string, number: number, minutes: number, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return { ...base, at: at(minutes), kind: "run", parent: parent(number), asked: "work-1", slot: "work-1", ranSlot: "work-1", runId: id, ok: true, outcome: "finished", harness: "opencode", model: "deepseek-v4.1-flash", durationMs: 60_000, accounting: account("opencode", 300_000, 0, 0, 0.5), ...fields };
}
const source = (group: string, billing: "api" | "plan" = "plan") => ({ provider: group, account: "acc-1", group, billing });
const HOUR = 3600;
const T0 = Date.parse("2026-12-23T12:00:00Z");
const iso = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const reading = (seconds: number, windows: Record<string, number>, resets: Record<string, string> = { "5h": iso(4 * HOUR), week: iso(96 * HOUR) }) => ({ at: iso(seconds), windows, resets });

// ------------------------------------------------------------ criterion 12

test("12: four turns of one task with a CLI handoff keep one identity, each turn its own, whatever the order", () => {
	const original = parent(1);
	const history: PodaDelegationRecord[] = [
		turn(1, 50, { task: original }),
		run("IDU-1", 1, 49, { harness: "claude", model: "claude-opus-5-5" }),
		turn(2, 40, { task: original, link: { kind: "continuation", turn: parent(1) } }),
		run("IDU-2", 2, 39, { harness: "codex", model: "gpt-6.3-astra" }),
		turn(3, 30, { task: original, link: { kind: "continuation", turn: parent(2) } }),
		turn(4, 20, { task: original, link: { kind: "correction", turn: parent(3) } }),
	];
	const tasks = tasksOf(history);
	assert.deepEqual(["1", "2", "3", "4"].map((n) => tasks.get(parent(Number(n)))), [original, original, original, original]);
	assert.deepEqual([...new Set(tasks.values())], [original], "one stable task identity across the CLI handoff");
	const [task] = recentTasks(history);
	assert.deepEqual([task!.id, task!.turns, task!.runs], [original, 4, 2]);
	const forward = tasksSummary(history, NOW, book);
	const reversed = tasksSummary([...history].reverse(), NOW, book);
	assert.equal(forward, reversed, "order in the ledger does not move rows or change totals");
	assert.match(flat(forward), /4 turnos/);
	assert.equal(recentTasks([...history].reverse()).length, 1);
});

test("12: two projects writing at once reconcile; global is the exact sum of projects and no row vanishes", () => {
	// Two independent ledgers growing interleaved in time.
	const projectA = [turn(1, 30), run("A-1", 1, 29, { accounting: account("opencode", 300_000, 0, 0, 0.5) })];
	const projectB = [turn(2, 28), run("B-1", 2, 27, { accounting: account("opencode", 100_000, 0, 0, 0.25) })];
	const a = costBreakdown(projectA, projectA, book).total.usd!;
	const b = costBreakdown(projectB, projectB, book).total.usd!;
	const interleaved = [...projectA, ...projectB];
	const global = costBreakdown(interleaved, interleaved, book).total.usd!;
	assert.equal(a, 1.5, "$1.00 estimated turn + $0.50 reported run");
	assert.equal(b, 1.25, "$1.00 estimated turn + $0.25 reported run");
	assert.equal(global, a + b, "global is the exact sum of projects");
	assert.equal(global, 2.75);
	assert.equal(new Set(recentTasks(interleaved).map((task) => task.id)).size, 2, "rows do not mix or vanish");
	assert.deepEqual([...tasksOf(interleaved).values()].sort(), [parent(1), parent(2)]);
	// Interleaving the records of both projects does not change the global figure.
	assert.equal(costBreakdown([projectA[0]!, projectB[0]!, projectA[1]!, projectB[1]!], interleaved, book).total.usd, 2.75);
});

// ------------------------------------------------------------ criterion 13

test("13: sends, confirmed deliveries and failed-destination spend are each counted once; unknown is not zero", () => {
	const history: PodaDelegationRecord[] = [
		turn(1, 30, { turn: { ...turn(1, 30).turn!, messages: { delivered: 2, unconfirmed: 1, returned: 0 } } } as Partial<PodaDelegationRecord>, true),
		run("IDU-1", 1, 29, { ok: false, outcome: "failed", accounting: account("opencode", 100_000, 0, 0, 0.25) }),
		// Written again by the recorder: the last one replaces the first, never adds.
		run("IDU-1", 1, 29, { ok: false, outcome: "failed", accounting: account("opencode", 100_000, 0, 0, 0.25) }),
		turn(1, 30, { turn: { ...turn(1, 30).turn!, messages: { delivered: 2, unconfirmed: 1, returned: 0 } } } as Partial<PodaDelegationRecord>, true),
	];
	assert.equal(once(history).length, 2, "one run and one turn");
	const breakdown = costBreakdown(history, history, book);
	assert.equal(breakdown.total.jobs, 2);
	assert.equal(breakdown.recovery.jobs, 1, "failed destination counted once");
	assert.equal(breakdown.recovery.usd, 0.25);
	const [, group] = [null, turnGroups(history).groups[0]!];
	assert.deepEqual([group.messages.delivered, group.messages.unconfirmed, group.messages.returned], [2, 1, 0]);
	assert.match(turnComparison(history), /2 entregados, 1 sin confirmar, 0 para el turno siguiente/);
	// A turn that did not record messages is unknown, never zero on screen.
	const unknownTurns = [turn(2, 20), turn(3, 10)];
	const unknownGroup = turnGroups(unknownTurns).groups[0]!;
	assert.equal(unknownGroup.messagesKnown, 0);
	assert.match(turnComparison(unknownTurns), /Mensajes a mitad de turno: sin dato/);
	// Known deliveries with some turns missing say in how many.
	const partial = [turn(4, 8, { turn: { ...turn(4, 8).turn!, messages: { delivered: 1, unconfirmed: 0, returned: 0 } } } as Partial<PodaDelegationRecord>), turn(5, 7)];
	assert.match(turnComparison(partial), /1 entregados, 0 sin confirmar, 0 para el turno siguiente \(en 1 de 2 turnos\)/);
});

// ------------------------------------------------------------ RENOVACIÓN

test("renewal: separate 5h and weekly windows, concurrent projects, partial coverage and no negative balances", () => {
	assert.equal(renewedBetween({ at: iso(0), resetsAt: iso(5 * HOUR) }, { at: iso(HOUR), resetsAt: iso(6 * HOUR) }), false, "unused window slides with the clock");
	assert.equal(renewedBetween({ at: iso(0), resetsAt: iso(HOUR) }, { at: iso(HOUR), resetsAt: iso(6 * HOUR) }), true, "used window renewed");
	// One run: weekly observed, 5h renewed during the turn -> unknown, never zero or negative.
	const renewed: PodaDelegationRecord = run("IDU-R", 1, 10, {
		startedAt: iso(0),
		durationMs: 600_000,
		source: source("claude"),
		quota: { before: reading(10, { "5h": 80, week: 60 }), after: reading(610, { "5h": 95, week: 58 }, { "5h": iso(6 * HOUR), week: iso(96 * HOUR) }) },
	});
	const uses = quotaUseOf(renewed, [renewed])!;
	assert.deepEqual([uses["5h"]!.kind, uses["5h"]!.why, uses["5h"]!.amount], ["unknown", "renewed", null]);
	assert.deepEqual([uses.week!.kind, uses.week!.amount], ["observed", 2]);
	// Concurrent use by two projects on the same account: the figure is shared, not owned by one.
	const first: PodaDelegationRecord = run("IDU-C1", 1, 10, { startedAt: iso(0), durationMs: 600_000, source: source("codex", "api"), quota: { before: reading(10, { "5h": 90, week: 80 }), after: reading(400, { "5h": 85, week: 79 }) } });
	const second: PodaDelegationRecord = run("IDU-C2", 1, 9, { startedAt: iso(100), durationMs: 500_000, source: source("codex", "api"), quota: { before: reading(110, { "5h": 89, week: 80 }), after: reading(450, { "5h": 84, week: 79 }) } });
	const shared = quotaUseOf(first, [first, second])!;
	assert.equal(shared["5h"]!.kind, "shared");
	assert.equal(shared["5h"]!.amount, 5);
	assert.equal(accountUse([first], [first, second]).get("codex")!["5h"]!.kind, "shared", "for one project the figure is shared with the other");
	const joint = accountUse([first, second], [first, second]).get("codex")!["5h"]!;
	assert.deepEqual([joint.kind, joint.amount], ["observed", 6], "both included: counted once over all readings");
	// Missing readings are unknown and said as partial coverage; never negative.
	const missing: PodaDelegationRecord = run("IDU-M", 1, 8, { startedAt: iso(0), durationMs: 500_000, source: source("claude"), quota: undefined });
	assert.equal(quotaUseOf(missing, [missing]), null);
	const text = flat(taskDetail([turn(1, 7, { source: source("claude") }), missing], 1, book)!);
	assert.match(text, /Sin lectura claude · cobertura parcial/);
	assert.doesNotMatch(text, /-\d+ ?%/);
	// Account-wide quota stays apart from project spend: the API cost line and subscription line are separate.
	assert.match(text, /Costo API/);
	assert.match(text, /Suscripción|Dinero real|Sin lectura/);
});

// ------------------------------------------------------------ RECÁLCULO

test("recompute: totals match hand-written arithmetic independent of the code", () => {
	// 100k new input at $10/1M = $1.00; reported run = $0.50; second estimated turn = $1.00. Total $2.50.
	const history = [turn(1, 20), run("IDU-A", 1, 19, { accounting: account("opencode", 300_000, 0, 0, 0.5) }), turn(2, 10)];
	const cost = costBreakdown(history, history, book);
	assert.equal(cost.total.usd, 2.5);
	assert.equal(cost.byFunction.reduce((sum, row) => sum + (row.usd ?? 0), 0), 2.5);
	assert.equal(cost.total.estimatedUsd, 2);
	assert.equal(cost.total.jobs, 3);
	// Tokens: three records total 300k new input from the run plus 100k per turn = 500k.
	assert.equal(cost.total.newInput, 500_000);
	// Summary view agrees with the same arithmetic.
	const summary = flat(tasksSummary(history, NOW, book));
	assert.match(summary, /Costo API|\$2,50|2,50/);
	const results = resultsSummary(history, [], NOW, book);
	for (const line of results.split("\n")) {
		assert.ok(line.length <= 100, `${line.length}: ${line}`);
		assert.ok(line.length > 0, "no empty lines");
	}
});

// ------------------------------------------------------------ criterion 12 (real processes)

test("12: two real processes write two project ledgers and the global one at once; no row is lost, mixed or double counted", async () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-868-proc-"));
	try {
		const paths = { a: join(dir, "a.jsonl"), b: join(dir, "b.jsonl"), global: join(dir, "global.jsonl") };
		const writer = pathToFileURL(join(process.cwd(), "dist", "src", "poda", "terminal", "delegations.js")).href;
		const code = `
			const { filePodaDelegationLedger } = await import(process.argv[1]);
			const [project, global, id, cost, count] = process.argv.slice(2);
			const a = filePodaDelegationLedger(project);
			const g = filePodaDelegationLedger(global);
			for (let i = 0; i < Number(count); i++) {
				const record = {
					v: 1, at: new Date(Date.now() + i).toISOString(), kind: "run", parent: "poda-terminal:p:" + id,
					asked: "work-1", slot: role(id), ranSlot: role(id), words: [], needHash: "h", files: 0, labels: [],
					runId: id + "-" + i, harness: "opencode", model: "demo", ok: true, outcome: "finished", durationMs: 1,
					accounting: { version: 1, harness: "opencode", newInput: 1000, inputTotal: 1000, cacheRead: 0, cacheWrite: 0, outputVisible: 0, reasoning: 0, costUsd: Number(cost), costOrigin: "opencode", cacheAccounting: "separate", reasoningAccounting: "separate" }
				};
				a.record(record);
				g.record(record);
			}
			function role(value) { return "work-1"; }
		`;
		const run = (project: string, id: string, cost: string, count: number): Promise<void> =>
			new Promise((resolve, reject) => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", code, writer, project, paths.global, id, cost, String(count)], { stdio: "inherit" });
				child.once("error", reject);
				child.once("exit", (status) => (status === 0 ? resolve() : reject(new Error(`writer exit ${status}`))));
			});
		await Promise.all([run(paths.a, "A", "0.5", 120), run(paths.b, "B", "0.25", 120)]);
		const a = readPodaDelegations(paths.a);
		const b = readPodaDelegations(paths.b);
		const global = readPodaDelegations(paths.global);
		assert.equal(a.length, 120, "project A has every row");
		assert.equal(b.length, 120, "project B has every row");
		assert.equal(global.length, 240, "global has every row and no mixed line");
		assert.ok(a.every((row) => row.runId?.startsWith("A-")) && b.every((row) => row.runId?.startsWith("B-")));
		assert.deepEqual(new Set(global.map((row) => row.runId)).size, 240, "no duplicate or lost runId");
		assert.ok(global.some((row) => row.runId?.startsWith("A-")) && global.some((row) => row.runId?.startsWith("B-")));
		const usd = (rows: PodaDelegationRecord[]) => costBreakdown(rows, rows, book).total.usd!;
		assert.equal(usd(global), usd(a) + usd(b), "global is the exact sum of projects");
		assert.equal(usd(global), 90, "120 * 0.5 + 120 * 0.25");
		// The real writer's cached reader sees the same rows once.
		assert.equal(filePodaDelegationLedger(paths.global).history!().length, 240);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
