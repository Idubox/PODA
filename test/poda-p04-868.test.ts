import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PodaAgentPort } from "../src/poda/terminal/agents.js";
import { logEndedWithError } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { costBreakdown } from "../src/poda/terminal/costs.js";
import { taskDetail } from "../src/poda/terminal/task-view.js";
import { tokenAccount } from "../src/poda/terminal/token-accounting.js";
import { readTurnUsage } from "../src/poda/terminal/turn-usage.js";
import { extractUsage } from "../src/usage.js";

const piLog = (events: readonly Record<string, unknown>[]): string => events.map((event) => JSON.stringify(event)).join("\n");

test("P04: Pi exit 0 after a structured failed turn is incomplete, never finished", async (t) => {
	const failed = piLog([
		{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ahora aplicaré los cambios" }] } },
		{ type: "auto_retry_start", attempt: 3 },
		{ type: "message_end", message: { role: "assistant", stopReason: "error", content: [] } },
		{ type: "auto_retry_end", success: false, attempt: 3 },
		{ type: "agent_settled", aborted: false },
	]);
	assert.equal(logEndedWithError(failed), true);
	assert.equal(logEndedWithError(piLog([{ type: "message_end", message: { role: "assistant", stopReason: "stop" } }, { type: "agent_settled", aborted: false }])), false);
	assert.equal(
		logEndedWithError(piLog([
			{ type: "message_end", message: { role: "assistant", stopReason: "error" } },
			{ type: "auto_retry_end", success: true, attempt: 1 },
			{ type: "message_end", message: { role: "assistant", stopReason: "stop" } },
		])),
		false,
		"a later successful turn is a normal ending",
	);
	// The other CLIs: the last event that closes or fails decides.
	assert.equal(logEndedWithError(piLog([{ type: "item.completed", item: { type: "agent_message", text: "empiezo" } }, { type: "turn.failed", error: { message: "stream error" } }])), true);
	assert.equal(logEndedWithError(piLog([{ type: "turn.failed", error: { message: "x" } }, { type: "turn.completed" }])), false);
	assert.equal(logEndedWithError(piLog([{ type: "message_end", message: { role: "assistant", stopReason: "error" } }, { type: "result", subtype: "success", is_error: false, result: "hecho" }])), false);
	assert.equal(logEndedWithError(piLog([{ type: "result", is_error: true, result: "falló" }])), true);
	const root = mkdtempSync(join(tmpdir(), "poda-p04-pi-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const logPath = join(root, "run.log");
	writeFileSync(logPath, failed, "utf8");
	const records: PodaDelegationRecord[] = [];
	const port: PodaAgentPort = {
		list: () => [{ slot: "work-2", harness: "pi", model: "deepseek/deepseek-v4.1-flash", effort: null, role: "Trabajo", canWrite: true }],
		send: ({ slot }) => ({
			cancel: () => {},
			done: Promise.resolve({ ok: true, text: "ahora aplicaré los cambios", slot, harness: "pi", model: "deepseek/deepseek-v4.1-flash", sessionId: "s", durationMs: 10, tokens: null, notes: [], runId: "IDU-P04-1", logPath }),
		}),
	};
	const options: DelegateToolOptions = { port, workingDir: root, clean: false, parent: "poda-terminal:p04:1", ledger: { record: (entry) => void records.push(entry), history: () => records } };
	await callDelegateTool({ need: "cambia el archivo", agent: "work-2" }, options);
	assert.equal(records.length, 1);
	assert.equal(records[0]!.outcome, "incomplete", "nothing proves the task ended even though the CLI exited 0");
});

test("P04: a stopped run records its spend as a lower bound and the screen shows ≥ and detenido", () => {
	const accounting = {
		...tokenAccount("opencode", { harness: "opencode", captured: true, incomplete: false, reportedCostUsd: 0.01631855, tokens: { inputTokens: 27251, outputTokens: 8565, reasoningTokens: 0, cacheReadTokens: 188160, cacheWriteTokens: 0, totalTokens: 215411 } })!,
		partial: true as const,
	};
	const at = "2026-12-28T23:53:08.527Z";
	const run: PodaDelegationRecord = {
		v: 1, at, kind: "run", parent: "poda-terminal:p04:1", asked: "work-3", slot: "work-3", ranSlot: "work-3",
		words: [], needHash: "h", files: 0, labels: [], runId: "IDU-20260101000001-work-3-aaaa",
		harness: "opencode", model: "vercel/deepseek/deepseek-v4.1-flash-1214", ok: false, outcome: "stopped", stoppedBy: "orchestrator",
		durationMs: 2002958, accounting, changed: [], wrote: true,
	};
	const usage = { ...readTurnUsage("opencode", []), model: "x", account: null, partial: false };
	const turn: PodaDelegationRecord = {
		v: 1, at: "2026-12-28T23:54:00.000Z", kind: "turn", parent: "poda-terminal:p04:1", task: "poda-terminal:p04:1",
		asked: "", slot: null, words: [], needHash: "h", files: 0, labels: [],
		turn: { cli: "opencode", model: "x", effort: "auto", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 1000, usage, quota: null },
	};
	const breakdown = costBreakdown([run, turn], [run, turn]);
	assert.equal(breakdown.total.atLeast, true, "a cut run's cost is at least what its steps reported");
	const detail = taskDetail([run, turn], 1)!;
	assert.match(detail, /≥\$0,016/);
	assert.match(detail, /detenido/);
});

test("P04: Antigravity's final result cachedReadTokens and cachedWriteTokens are read, not dropped", () => {
	const line = JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "ok", usage: { inputTokens: 137686, outputTokens: 22565, cachedReadTokens: 636207, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 796458 } });
	const usage = extractUsage(line, "antigravity");
	assert.deepEqual([usage.tokens.inputTokens, usage.tokens.outputTokens, usage.tokens.cacheReadTokens, usage.tokens.cacheWriteTokens, usage.tokens.reasoningTokens, usage.tokens.totalTokens], [137686, 22565, 636207, 0, 0, 796458]);
});
