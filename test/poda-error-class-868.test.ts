import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classifyStructuredEnvelopeError, extractSummaryOutcome } from "../src/summary.js";
import { interruptCause } from "../src/poda/terminal/orchestrator.js";
import { classifyOrchestratorFailure } from "../src/poda/terminal/routing-policy.js";
import { loadRemediations, quarantineStands, recordRunOutcomeForRemediations } from "../src/remediations.js";
import { mineFailureWarrants } from "../src/failure-miner.js";
import { collectProjectTelemetry } from "../src/project-telemetry.js";
import { evaluatePromotionRegressions } from "../src/optimizer/rollback.js";
import type { RunRecord } from "../src/types.js";

// Issue #868 criteria 07, 08 and 17: error classification.

test("07: exhausted quota, transient rate limit and an incidental 429 are told apart", () => {
	const quota = interruptCause("rate limit", 1, { code: "insufficient_quota", status: 429 });
	assert.equal(quota.cause, "quota");
	assert.equal(quota.confidence, "structured");
	const transient = interruptCause("", 1, { status: 429 });
	assert.equal(transient.cause, "frequency");
	assert.equal(transient.confidence, "probable");
	// A text that only mentions 429 must not become an exhausted account.
	assert.equal(classifyStructuredEnvelopeError({ message: "the response carried a 429 and the CLI kept working" }).errorClass, "HARNESS_ERROR_ENVELOPE");
	assert.equal(interruptCause("la respuesta mencionó un 429 y siguió trabajando", 1).cause, "unknown");
	assert.equal(classifyStructuredEnvelopeError({ status: 429, code: "insufficient_quota" }).errorClass, "QUOTA_EXHAUSTED");
});

test("08: a superseded 429 does not displace the final verified cause", () => {
	assert.equal(interruptCause("cancelled by user", 1, { status: 429 }).cause, "cancelled");
	assert.equal(interruptCause("prompt is too long: 210000 tokens > 200000 maximum", 1, { status: 429 }).cause, "context");
	assert.equal(interruptCause("ECONNRESET while reading", 1, { status: 429 }).cause, "network");
	assert.equal(interruptCause("context window exceeded", 1, { status: 429 }).cause, "context");
});

test("17: context-length exhaustion is its own class, with a positive case per distinguished CLI", () => {
	const claude = classifyStructuredEnvelopeError({ code: "context_length_exceeded", message: "prompt is too long" });
	assert.deepEqual([claude.errorClass, claude.failureOrigin], ["CONTEXT_LENGTH_EXCEEDED", "provider_or_account"]);
	const cases: readonly [string, string][] = [
		["claude", "API Error: 400 context_length_exceeded"],
		["opencode", "Error: prompt is too long: 210000 tokens > 200000 maximum"],
		["codex", "maximum context length exceeded"],
		["pi", "context window exceeded: too many tokens"],
		["commandcode", "input is too long for the context length"],
		["antigravity", "too many tokens in the context window"],
	];
	for (const [cli, message] of cases) {
		assert.equal(interruptCause(message, 1).cause, "context", cli);
	}
	// Positive through structured provider fields, not only prose.
	assert.equal(classifyStructuredEnvelopeError({ code: "context_window_exceeded" }).errorClass, "CONTEXT_LENGTH_EXCEEDED");
	assert.equal(classifyStructuredEnvelopeError({ type: "context_length_error" }).errorClass, "CONTEXT_LENGTH_EXCEEDED");
	// Negative controls: talking about "contexto" is not an error, and a bare exit 1 is unknown, never quota.
	assert.equal(interruptCause("hablemos del contexto de la tarea", 1).cause, "unknown");
	assert.equal(classifyStructuredEnvelopeError({ message: "el contexto de la tarea es amplio" }).errorClass, "HARNESS_ERROR_ENVELOPE");
	assert.equal(interruptCause("", 1, {}).cause, "unknown");
	assert.equal(interruptCause("", 1).cause, "unknown");
	assert.equal(interruptCause("claude terminó sin respuesta (código 1).", 1).cause, "unknown");
});

test("17/07: routing policy keeps context exhaustion and rate limit out of auto-switch and never hides isolation", () => {
	assert.equal(classifyOrchestratorFailure({ errorClass: "QUOTA_EXHAUSTED" }).eligibleForAutoSwitch, true);
	assert.equal(classifyOrchestratorFailure({ message: "maximum context length exceeded" }).kind, "context_exhausted");
	assert.equal(classifyOrchestratorFailure({ errorClass: "CONTEXT_LENGTH_EXCEEDED" } as never).eligibleForAutoSwitch, false);
	assert.equal(classifyOrchestratorFailure({ errorClass: "CONTEXT_LENGTH_EXCEEDED" } as never).kind, "context_exhausted");
	assert.equal(classifyOrchestratorFailure({ errorClass: "ISOLATION", message: "quota exceeded", httpStatus: 429 } as never).kind, "isolation");
});

test("08: a structured signal does not hide a later verified cause in the message", () => {
	for (const [message, cause] of [["cancelled by user", "cancelled"], ["prompt is too long: 210000 tokens > 200000 maximum", "context"], ["ECONNRESET while reading", "network"]] as const) {
		assert.equal(interruptCause(message, 1, { type: "rate_limit_error", status: 429 }).cause, cause, message);
		assert.equal(interruptCause(message, 1, { code: "rate_limit_error", status: 429 }).cause, cause, message);
	}
	assert.equal(interruptCause("You have reached your weekly limit", 1, { type: "rate_limit_error", status: 429 }).cause, "quota");
});

test("08/07 events: a 429 superseded by valid events is not the end; a last 429 is frequency or quota", () => {
	const follow = [
		JSON.stringify({ type: "error", error: { status: 429, code: "rate_limit_exceeded", message: "too many requests" } }),
		JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "trabajo terminado" }),
	].join("\n");
	const ok = extractSummaryOutcome(follow, "opencode");
	assert.equal(ok.protocolError, undefined);
	assert.equal(ok.errorClass, undefined);
	assert.equal(ok.summary, "trabajo terminado");
	const lastRate = JSON.stringify({ type: "error", error: { status: 429, message: "too many requests" } });
	const rate = extractSummaryOutcome(lastRate, "opencode");
	assert.equal(rate.errorClass, "RATE_LIMITED");
	const lastQuota = JSON.stringify({ type: "error", error: { status: 429, code: "insufficient_quota", message: "quota exceeded" } });
	assert.equal(extractSummaryOutcome(lastQuota, "opencode").errorClass, "QUOTA_EXHAUSTED");
	const laterContext = [
		lastRate,
		JSON.stringify({ type: "error", error: { code: "context_length_exceeded", message: "prompt is too long: 210000 tokens > 200000 maximum" } }),
	].join("\n");
	assert.equal(extractSummaryOutcome(laterContext, "opencode").errorClass, "CONTEXT_LENGTH_EXCEEDED");
});

test("07: the text says which window ran out, whatever the code, and only an exhausted one may change of account", () => {
	const weekly = "You have reached your weekly limit";
	assert.equal(interruptCause(weekly, 1, { type: "rate_limit_error", status: 429 }).cause, "quota");
	assert.equal(interruptCause(weekly, 1, { status: 429 }).cause, "quota");
	const minute = "Quota exceeded for requests per minute";
	assert.equal(interruptCause(minute, 1, { status: 429 }).cause, "frequency");
	assert.equal(classifyStructuredEnvelopeError({ status: 429, message: minute }).errorClass, "RATE_LIMITED");
	assert.equal(classifyStructuredEnvelopeError({ status: 429, message: "Quota exceeded for requests per day" }).errorClass, "QUOTA_EXHAUSTED");
	assert.equal(classifyStructuredEnvelopeError({ status: 429, code: "insufficient_quota", message: "retry in 1s" }).errorClass, "QUOTA_EXHAUSTED", "the structured code is worth more");
	for (const message of ["Rate limit for your plan, retry in 1s", minute]) {
		assert.deepEqual([classifyOrchestratorFailure({ message, httpStatus: 429 }).kind, classifyOrchestratorFailure({ message, httpStatus: 429 }).eligibleForAutoSwitch], ["rate_limited", false], message);
	}
	assert.equal(classifyOrchestratorFailure({ message: weekly, httpStatus: 429 }).kind, "quota_exhausted");
});

test("08: a command that ends after an exhausted quota does not hide it, and words of the model do supersede it", () => {
	const quota = JSON.stringify({ type: "error", error: { code: "insufficient_quota", message: "You exceeded your current quota" } });
	const command = JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 0 } });
	const words = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "todo hecho" } });
	assert.equal(extractSummaryOutcome([quota, command].join("\n"), "codex").errorClass, "QUOTA_EXHAUSTED");
	const went = extractSummaryOutcome([quota, command, words].join("\n"), "codex");
	assert.deepEqual([went.errorClass, went.summary], [undefined, "todo hecho"]);
});

test("07 consumers: RATE_LIMITED is not an exhausted account, quota is; telemetry and rollback treat it as noise", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-868-consumers-"));
	try {
		const iduHome = join(root, "home");
		const sessions = join(iduHome, "sessions");
		const optimize = join(iduHome, "optimize");
		mkdirSync(sessions, { recursive: true });
		mkdirSync(optimize, { recursive: true });
		const now = Date.parse("2026-12-29T12:00:00.000Z");
		const record = (runId: string, errorClass: NonNullable<RunRecord["errorClass"]>, at: number, extra: Record<string, unknown> = {}): RunRecord => ({
			runId, sessionId: runId, request: { task: "t", profile: "work-1", workingDir: root },
			profile: { harness: "opencode", provider: "vercel", model: "deepseek-v4.1-flash" },
			command: "opencode", args: [], status: "failed", exitCode: 1, errorClass, logPath: join(iduHome, "logs", `${runId}.log`), startedAt: new Date(at).toISOString(), completedAt: new Date(at).toISOString(), ...extra,
		});
		const rate = record("rate", "RATE_LIMITED", now - 60_000);
		const quota = record("quota", "QUOTA_EXHAUSTED", now - 30_000);
		recordRunOutcomeForRemediations(rate, { iduHome, nowMs: now });
		assert.deepEqual(loadRemediations({ iduHome, nowMs: now }).doc.accountBreakers, {}, "a frequency limit does not exhaust the account");
		recordRunOutcomeForRemediations(quota, { iduHome, nowMs: now });
		assert.ok(Object.keys(loadRemediations({ iduHome, nowMs: now }).doc.accountBreakers).length > 0, "quota still opens the breaker");

		writeFileSync(join(sessions, "rate.json"), JSON.stringify({ ...rate, failureOrigin: undefined }), "utf8");
		const mined = mineFailureWarrants({ iduHome, days: 2, minCount: 1, nowMs: now });
		const rateCluster = mined.clusters.find((cluster) => cluster.errorClass === "RATE_LIMITED");
		assert.equal(rateCluster?.failureOrigin, "provider_or_account");

		writeFileSync(join(sessions, "quota.json"), JSON.stringify(quota), "utf8");
		const telemetry = collectProjectTelemetry({ projectPath: root, iduHome, days: 2, nowMs: now });
		assert.equal(telemetry.profiles[0]!.excludedNoiseRuns, 2, "both frequency and quota are provider noise, not quality");
		assert.equal(telemetry.profiles[0]!.totalRuns, 0);

		const backup = join(iduHome, "profiles.json.bak-test");
		writeFileSync(backup, JSON.stringify({ profiles: {} }), "utf8");
		const promotedAt = now - 7 * 24 * 3600_000;
		writeFileSync(join(optimize, "cooldowns.json"), JSON.stringify({ schemaVersion: 1, entries: { "default::work-1": { appliedAt: new Date(promotedAt).toISOString(), fleetName: "default", runId: "o", harness: "opencode", model: "m", backupPath: backup } } }), "utf8");
		for (let i = 0; i < 4; i++) writeFileSync(join(sessions, `pre-${i}.json`), JSON.stringify({ runId: `pre-${i}`, request: { profile: "work-1" }, status: "completed", completedAt: new Date(promotedAt - (i + 1) * 3600_000).toISOString() }), "utf8");
		for (let i = 0; i < 8; i++) writeFileSync(join(sessions, `post-${i}.json`), JSON.stringify({ runId: `post-${i}`, request: { profile: "work-1" }, status: "failed", errorClass: "RATE_LIMITED", completedAt: new Date(promotedAt + (i + 1) * 60_000).toISOString() }), "utf8");
		const evals = evaluatePromotionRegressions({ iduHome, minPostRuns: 3, nowMs: now });
		assert.equal(evals[0]!.postWindow.excludedNoise, 10, "8 RATE_LIMITED plus the earlier rate and quota fixtures");
		assert.equal(evals[0]!.postWindow.total, 0);
		assert.equal(evals[0]!.regressed, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("08: what the classifier takes for a full context is context, whatever the code, and the routing says the same", () => {
	const message = "input is too long";
	for (const signal of [{ type: "rate_limit_error", status: 429 }, { code: "rate_limit_error" }, { status: 429 }]) {
		assert.equal(interruptCause(message, 1, signal).cause, "context", JSON.stringify(signal));
	}
	assert.equal(interruptCause("too many requests", 1, { type: "rate_limit_error", status: 429 }).cause, "frequency");
	assert.equal(classifyOrchestratorFailure({ message, httpStatus: 429 }).kind, "context_exhausted");
});

test("08: the confidence is structured only when the code of the provider decided the cause", () => {
	const rate = { type: "rate_limit_error", status: 429 };
	const got = (message: string, signal: { code?: string; type?: string; status?: number }) => { const { cause, confidence } = interruptCause(message, 1, signal); return [cause, confidence]; };
	assert.deepEqual(got("ECONNRESET while reading", rate), ["network", "probable"]);
	assert.deepEqual(got("cancelled by user", rate), ["cancelled", "probable"]);
	assert.deepEqual(got("input is too long", rate), ["context", "probable"]);
	assert.deepEqual(got("You have reached your weekly limit", rate), ["quota", "probable"]);
	assert.deepEqual(got("", rate), ["frequency", "structured"]);
	assert.deepEqual(got("too many requests", rate), ["frequency", "structured"]);
	assert.deepEqual(got("ECONNRESET while reading", { code: "ECONNRESET" }), ["network", "structured"]);
	assert.deepEqual(got("prompt is too long", { code: "context_length_exceeded" }), ["context", "structured"]);
	assert.deepEqual(got("rate limit", { code: "insufficient_quota", status: 429 }), ["quota", "structured"]);
});

test("17 consumers: a full context without failureOrigin is not a fault of the agent nor of its CLI version", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-868-context-"));
	try {
		const iduHome = join(root, "home");
		const sessions = join(iduHome, "sessions");
		const optimize = join(iduHome, "optimize");
		mkdirSync(sessions, { recursive: true });
		mkdirSync(optimize, { recursive: true });
		const now = Date.parse("2026-12-29T12:00:00.000Z");
		const promotedAt = now - 24 * 3600_000;
		const session = (runId: string, at: number, extra: Record<string, unknown>) => writeFileSync(join(sessions, `${runId}.json`), JSON.stringify({
			runId, sessionId: runId, request: { task: "t", profile: "work-1", workingDir: root }, profile: { harness: "opencode", provider: "vercel", model: "m" },
			command: "opencode", args: [], logPath: join(iduHome, "logs", `${runId}.log`), startedAt: new Date(at).toISOString(), completedAt: new Date(at).toISOString(), ...extra,
		}), "utf8");
		for (let i = 0; i < 4; i++) session(`pre-${i}`, promotedAt - (i + 1) * 3600_000, { status: "completed", exitCode: 0 });
		for (let i = 0; i < 4; i++) session(`post-${i}`, promotedAt + (i + 1) * 3600_000, { status: "failed", exitCode: 1, errorClass: "CONTEXT_LENGTH_EXCEEDED" });
		const backup = join(iduHome, "profiles.json.bak-test");
		writeFileSync(backup, JSON.stringify({ profiles: {} }), "utf8");
		writeFileSync(join(optimize, "cooldowns.json"), JSON.stringify({ schemaVersion: 1, entries: { "default::work-1": { appliedAt: new Date(promotedAt).toISOString(), fleetName: "default", runId: "o", harness: "opencode", model: "m", backupPath: backup } } }), "utf8");
		const mined = mineFailureWarrants({ iduHome, days: 3, minCount: 1, nowMs: now });
		assert.equal(mined.clusters.find((cluster) => cluster.errorClass === "CONTEXT_LENGTH_EXCEEDED")?.failureOrigin, "provider_or_account");
		const telemetry = collectProjectTelemetry({ projectPath: root, iduHome, days: 3, nowMs: now });
		assert.equal(telemetry.profiles[0]!.excludedNoiseRuns, 4);
		const [promotion] = evaluatePromotionRegressions({ iduHome, minPostRuns: 3, nowMs: now });
		assert.deepEqual([promotion!.postWindow.excludedNoise, promotion!.postWindow.total, promotion!.regressed], [4, 0, false]);
		assert.equal(quarantineStands({ errorClass: "CONTEXT_LENGTH_EXCEEDED", reason: "prompt is too long" }), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
