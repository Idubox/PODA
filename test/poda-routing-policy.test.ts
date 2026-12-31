import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	classifyOrchestratorFailure,
	evaluateQuotaAdvisory,
	judgeRecoveryPacket,
	planOrchestratorSwitch,
	resolveCapabilityRoute,
	type AuthorizedOrchestratorProfile,
	type QuotaAgentState,
} from "../src/poda/terminal/routing-policy.js";
import {
	buildTaskFingerprint,
	checkTaskCompatibility,
	extractCriticalConstraints,
	filePodaTaskStore,
	hashTaskFiles,
	MAX_EVENTS_BYTES,
	reconcileOperation,
	type TaskOperation,
} from "../src/poda/terminal/task-recovery.js";

function makeSandbox() {
	const root = mkdtempSync(join(tmpdir(), "poda-route-"));
	const workDir = join(root, "proj");
	const memRoot = join(root, "mem");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(memRoot, { recursive: true });
	return { root, workDir, memRoot, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const PROFILES: readonly AuthorizedOrchestratorProfile[] = [
	{
		id: "agy-helium",
		config: { cli: "antigravity", profile: "principal", model: "gemini-helium-xhigh", effort: "xhigh" },
		authorized: true,
	},
	{
		id: "claude-opus",
		config: { cli: "claude", profile: "principal", model: "opus", effort: "high" },
		authorized: true,
		maxBudgetUsd: 50,
		budgetRemainingUsd: 40,
	},
	{
		id: "codex-astra",
		config: { cli: "codex", profile: "principal", model: "gpt-6.3-astra", effort: "medium" },
		authorized: true,
	},
	{
		id: "agy-same-gemini",
		config: { cli: "antigravity", profile: "alt", model: "gemini-neon-high", effort: "high" },
		authorized: true,
	},
	{
		id: "detected-only",
		config: { cli: "kimi", profile: "detected", model: "k2", effort: "high" },
		authorized: false,
	},
	{
		id: "free-only",
		config: { cli: "opencode", profile: "eco", model: "opencode/deepseek-v4.1-flash-free", effort: "max" },
		authorized: true,
		free: true,
	},
];

test("hardening 1: critical constraints in the middle of a >8k brief survive inside recovery packet", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const midConstraint = "PROHIBIDO: ejecutar engram.exe o publicar en GitHub sin permiso";
		const midConstraint2 = "MUST NOT modify user accounts or credentials";
		const brief = [
			"START_BRIEF_MARKER",
			"a".repeat(12_000),
			midConstraint,
			midConstraint2,
			"b".repeat(12_000),
			"END_BRIEF_MARKER",
		].join("\n");
		const extracted = extractCriticalConstraints(brief);
		assert.ok(extracted.includes(midConstraint));
		assert.ok(extracted.includes(midConstraint2));

		const { task } = store.startTask({ brief, constraints: ["no commits"] });
		assert.ok(task);
		const pkt = store.buildRecoveryPacket(task.id, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }),
		})!;
		assert.ok(pkt.omittedBriefChars > 10_000);
		assert.ok(pkt.criticalConstraints.includes("no commits"));
		assert.ok(pkt.criticalConstraints.includes(midConstraint));
		assert.ok(pkt.criticalConstraints.includes(midConstraint2));
		assert.ok(pkt.text.includes(midConstraint));
		assert.ok(pkt.text.includes(midConstraint2));
	} finally {
		sb.cleanup();
	}
});

test("hardening 2: revoked authorization survives multiple event-log rotations AND corrupt checkpoint", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const { task } = store.startTask({ brief: "rotation durability check", constraints: ["keep auth audit"] });
		assert.ok(task);
		const now = new Date().toISOString();
		store.appendEvent(task.id, "authorization", {
			authorization: { id: "auth-deploy", scope: "deploy staging", grantedAt: now },
		});
		store.appendEvent(task.id, "authorization_revoked", { id: "auth-deploy" });

		// Force 3 full rotations (> MAX_EVENTS_BYTES each).
		const eventsFile = join(store.dir, `${task.id}.events.jsonl`);
		const pad = JSON.stringify({ seq: 900, at: now, taskId: task.id, type: "declared", data: { text: "r".repeat(64) } }) + "\n";
		const chunk = pad.repeat(Math.ceil((MAX_EVENTS_BYTES + 2048) / pad.length));
		for (let i = 0; i < 3; i++) {
			appendFileSync(eventsFile, chunk, "utf8");
			store.appendEvent(task.id, "declared", { text: `after-rot-${i}` });
		}
		assert.ok(existsSync(`${eventsFile}.1`) && existsSync(`${eventsFile}.2`) && existsSync(`${eventsFile}.3`));
		assert.ok(!existsSync(join(store.dir, `${task.id}.pinned.jsonl`)), "no second copy: the log keeps every segment");

		// Corrupt checkpoint.json completely.
		writeFileSync(join(store.dir, "checkpoint.json"), "{broken-checkpoint", "utf8");

		const reopened = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const rebuilt = reopened.getTask(task.id)!;
		assert.ok(rebuilt);
		const auth = rebuilt.authorizations.find((a) => a.id === "auth-deploy");
		assert.ok(auth?.revokedAt, "revoked authorization MUST survive multiple rotations + corrupt checkpoint");
		assert.deepEqual(rebuilt.constraints, ["keep auth audit"]);

		const rec = reconcileOperation(
			{ id: "op-deploy", label: "deploy", kind: "publish", safety: "never", state: "unknown", authorizationId: "auth-deploy", startedAt: now, updatedAt: now },
			rebuilt.authorizations,
		);
		assert.equal(rec.status, "revoked");
		assert.equal(rec.canRetry, false);
	} finally {
		sb.cleanup();
	}
});

test("hardening 3: external single-byte modification AFTER byte 1 MB with identical size is detected", () => {
	const sb = makeSandbox();
	try {
		const file = join(sb.workDir, "large.bin");
		const buf = Buffer.alloc(1_600_000, 0x41); // 1.6 MB of 'A'
		writeFileSync(file, buf);
		const before = hashTaskFiles(sb.workDir, ["large.bin"]);
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const fpBefore = buildTaskFingerprint({ workingDir: sb.workDir, files: ["large.bin"], includeGit: false });
		const { task } = store.startTask({ brief: "large file integrity", fingerprint: fpBefore });
		assert.ok(task);

		// Flip ONE byte past 1 MB (offset 1,400,000), keeping exact byte length 1,600,000.
		buf[1_400_000] = 0x42;
		writeFileSync(file, buf);
		const after = hashTaskFiles(sb.workDir, ["large.bin"]);
		assert.notEqual(before["large.bin"], after["large.bin"]);
		const compat = checkTaskCompatibility(store.getTask(task.id)!, buildTaskFingerprint({ workingDir: sb.workDir, files: ["large.bin"], includeGit: false }));
		assert.equal(compat.verdict, "partial_drift");
		assert.ok(compat.reevaluateParts.includes("file:large.bin"));
		assert.ok(compat.neverOverwrite.includes("large.bin"));
	} finally {
		sb.cleanup();
	}
});

test("hardening 4-8 & deterministic judge: ENOSPC/EACCES fail-closed, active agent preserved, unknown op kept uncertain, constraint gate, quality judge", () => {
	const sb = makeSandbox();
	try {
		const store = filePodaTaskStore(sb.workDir, { root: sb.memRoot });
		const critical = "PROHIBIDO: tocar producción o hacer push";
		const brief = `START_J\n${"x".repeat(9_000)}\n${critical}\n${"y".repeat(9_000)}\nEND_J`;
		const { task } = store.startTask({ brief, constraints: ["sin commits"] });
		assert.ok(task);
		const now = new Date().toISOString();
		store.appendEvent(task.id, "correction", { text: "conserva los tests aislados" });
		store.appendEvent(task.id, "authorization", { authorization: { id: "auth-1", scope: "old write", grantedAt: now } });
		store.appendEvent(task.id, "authorization_revoked", { id: "auth-1" });
		store.appendEvent(task.id, "spend", { input: 42_000, output: 1_500, cacheRead: 10_000, apiEquivUsd: 0.25, billedUsd: null });
		store.appendEvent(task.id, "declared", { text: "model-declared-only-claim" });
		const runningOp: TaskOperation = { id: "op-run", label: "active worker", kind: "agent", safety: "never", state: "started", runId: "IDU-ACTIVE-1", startedAt: now, updatedAt: now };
		const unknownOp: TaskOperation = { id: "op-unc", label: "external publish", kind: "publish", safety: "never", state: "unknown", startedAt: now, updatedAt: now };
		store.appendEvent(task.id, "op_update", { op: runningOp });
		store.appendEvent(task.id, "op_update", { op: unknownOp });

		const packet = store.buildRecoveryPacket(task.id, {
			mode: "poda",
			currentFingerprint: buildTaskFingerprint({ workingDir: sb.workDir, includeGit: false }),
			probe: {
				readRun: (id) => (id === "IDU-ACTIVE-1" ? { runId: id, status: "running", pid: 777, pidStartedAt: now } : null),
				isPidAlive: () => true,
				readProcessStart: () => Date.parse(now),
			},
		})!;

		// Hardening 4: ENOSPC / EACCES during switch fails closed (never executes untracked switch).
		for (const errText of ["ENOSPC: no space left", "EACCES: permission denied"]) {
			const failed = planOrchestratorSwitch({
				mode: "automatic",
				current: PROFILES[0]!,
				failure: { message: "5h quota exhausted", window: "5h" },
				profiles: PROFILES,
				packet,
				activeAgentRunIds: ["IDU-ACTIVE-1"],
				reconciledOps: packet.reconciledOps,
				persistBeforeSwitch: () => ({ ok: false, error: errText }),
			});
			assert.equal(failed.action, "suspend");
			assert.equal(failed.reason, "persistence_failed");
			assert.equal(failed.toProfile, null);
		}

		// Hardening 5 & 6: active agent and unknown op preserved across switch without duplication or auto-retry.
		let persisted = 0;
		const switched = planOrchestratorSwitch({
			mode: "automatic",
			current: PROFILES[0]!,
			failure: { message: "Gemini Helium 5h quota exhausted", window: "5h" },
			profiles: PROFILES,
			packet,
			activeAgentRunIds: ["IDU-ACTIVE-1", "IDU-ACTIVE-1"],
			reconciledOps: packet.reconciledOps,
			persistBeforeSwitch: () => {
				persisted += 1;
				return { ok: true };
			},
		});
		assert.equal(switched.action, "switch");
		assert.equal(switched.toProfile?.id, "claude-opus");
		assert.equal(persisted, 1);
		assert.deepEqual(switched.preservedRunIds, ["IDU-ACTIVE-1"]);
		assert.deepEqual(switched.uncertainOpIds, ["op-unc"]);
		assert.match(switched.message, /agotó su cuota de 5h.*Estado conservado.*claude · opus · high/i);

		// Hardening 7: missing critical constraint blocks switch before new orchestrator can act.
		const blocked = planOrchestratorSwitch({
			mode: "automatic",
			current: PROFILES[0]!,
			failure: { message: "quota exhausted" },
			profiles: PROFILES,
			packet: { ...packet, text: "Goal only, missing rules" },
			requiredConstraints: [critical],
			persistBeforeSwitch: () => ({ ok: true }),
		});
		assert.equal(blocked.action, "suspend");
		assert.equal(blocked.reason, "missing_critical_constraints");
		assert.ok(blocked.missingConstraints.includes(critical));

		// Hardening 8: deterministic judge compares compact packet vs full history (> 100k chars).
		const judged = judgeRecoveryPacket({
			packet,
			fullHistoryChars: 120_000,
			requiredMarkers: ["START_J", "END_J"],
			requiredConstraints: ["sin commits", critical],
			requiredCorrections: ["conserva los tests aislados"],
			revokedAuthIds: ["auth-1"],
			uncertainOpIds: ["op-unc"],
			expectedSpendInput: 42_000,
			activeAgentRunIds: ["IDU-ACTIVE-1"],
			declaredOnlyMarkers: ["model-declared-only-claim"],
		});
		assert.equal(judged.pass, true, judged.failures.join("; "));
		assert.equal(judged.score, 1);
		assert.ok(judged.tokenRatio < 0.35);
	} finally {
		sb.cleanup();
	}
});

test("judgeRecoveryPacket: a revoked authorization id is searched only inside the revoked section", () => {
	const packetOf = (text: string) => ({ text, reconciledOps: [] }) as unknown as Parameters<typeof judgeRecoveryPacket>[0]["packet"];
	const judged = judgeRecoveryPacket({
		packet: packetOf("Authorizations: x:github:a/b\nREVOKED authorizations (DO NOT use): y:github:b/c"),
		fullHistoryChars: 1_000,
		requiredMarkers: [],
		requiredConstraints: [],
		requiredCorrections: [],
		revokedAuthIds: ["x"],
		uncertainOpIds: [],
	});
	assert.equal(judged.pass, false);
	const good = judgeRecoveryPacket({
		packet: packetOf("REVOKED authorizations (DO NOT use): x:github:a/b"),
		fullHistoryChars: 1_000,
		requiredMarkers: [],
		requiredConstraints: [],
		requiredCorrections: [],
		revokedAuthIds: ["x"],
		uncertainOpIds: [],
	});
	assert.equal(good.pass, true, good.failures.join("; "));
});

test("quota advisory policy & failure classification cover all 14 routing scenarios", () => {
	// Failure classification: only quota_exhausted qualifies for auto-switch.
	assert.equal(classifyOrchestratorFailure({ errorClass: "QUOTA_EXHAUSTED" }).eligibleForAutoSwitch, true);
	assert.equal(classifyOrchestratorFailure({ httpStatus: 402, message: "insufficient credit" }).kind, "quota_exhausted");
	assert.equal(classifyOrchestratorFailure({ message: "ECONNRESET" }).kind, "network_transient");
	assert.equal(classifyOrchestratorFailure({ httpStatus: 401, message: "unauthorized" }).kind, "auth_error");
	assert.equal(classifyOrchestratorFailure({ message: "permission denied by hook" }).kind, "permission_denied");
	assert.equal(classifyOrchestratorFailure({ isToolError: true }).kind, "tool_error");
	assert.equal(classifyOrchestratorFailure({ cancelledByUser: true }).kind, "user_cancelled");
	assert.equal(classifyOrchestratorFailure({ message: "maximum context length exceeded" }).kind, "context_exhausted");
	assert.equal(classifyOrchestratorFailure({ message: "unsupported model" }).kind, "incompatible_request");
	assert.equal(classifyOrchestratorFailure({ message: "blocked by provider safety filter" }).kind, "provider_restriction");
	for (const kind of ["network_transient", "auth_error", "permission_denied", "tool_error", "user_cancelled", "context_exhausted", "incompatible_request", "provider_restriction"] as const) {
		assert.equal(classifyOrchestratorFailure(kind === "user_cancelled" ? { cancelledByUser: true } : kind === "tool_error" ? { isToolError: true } : { message: kind === "network_transient" ? "ETIMEDOUT" : kind === "auth_error" ? "invalid api key" : kind === "permission_denied" ? "access denied" : kind === "context_exhausted" ? "prompt is too long" : kind === "incompatible_request" ? "unknown model" : "content policy" }).eligibleForAutoSwitch, false);
	}

	// Quota advisory policy: >20% silent, <=20% warn+dedup, <=10% prioritize, 0% exhausted, unknown kept uncertain, no shared-group alt.
	const now = Date.parse("2026-12-27T16:00:00Z");
	const fresh = new Date(now - 10_000).toISOString();
	const notified = new Set<string>();
	const work1: QuotaAgentState = { slot: "work-1", harness: "claude", model: "opus", canWrite: true, windows: { "5h": 19 }, capturedAt: fresh };
	const workClaudeSib: QuotaAgentState = { slot: "design-1", harness: "claude", model: "sonnet", canWrite: true, windows: { "5h": 95 }, capturedAt: fresh };
	const work2: QuotaAgentState = { slot: "work-2", harness: "opencode", model: "vercel/deepseek/flash", canWrite: true, windows: { "5h": 98 }, capturedAt: fresh };

	assert.equal(evaluateQuotaAdvisory({ agent: { ...work1, windows: { "5h": 45 } }, candidates: [work2], episodeId: "ep1", nowMs: now }).level, "silent");
	const warn1 = evaluateQuotaAdvisory({ agent: work1, candidates: [workClaudeSib, work2], episodeId: "ep1", notifiedEpisodes: notified, nowMs: now });
	assert.equal(warn1.level, "warn");
	assert.equal(warn1.notify, true);
	assert.equal(warn1.stopActiveAgent, false);
	assert.equal(warn1.alternativeSlot, "work-2", "must never recommend sibling sharing exhausted claude quota group");
	assert.match(warn1.message ?? "", /work-1: 19% restante \(5h\)\. Alternativa compatible: work-2, 98%\./);
	// Dedup same episode + group.
	assert.equal(evaluateQuotaAdvisory({ agent: work1, candidates: [work2], episodeId: "ep1", notifiedEpisodes: notified, nowMs: now }).notify, false);
	// <=10% prioritize.
	assert.equal(evaluateQuotaAdvisory({ agent: { ...work1, windows: { "5h": 8 } }, candidates: [work2], episodeId: "ep1", nowMs: now }).level, "prioritize");
	// Unknown stays uncertain (stale reading without reset).
	assert.equal(evaluateQuotaAdvisory({ agent: { ...work1, capturedAt: new Date(now - 3_600_000).toISOString() }, candidates: [work2], episodeId: "ep1", nowMs: now }).level, "unknown");
	// Recovery after reset timestamp passes.
	assert.equal(evaluateQuotaAdvisory({ agent: { ...work1, windows: { "5h": 0 }, resetsAt: { "5h": new Date(now - 1_000).toISOString() } }, candidates: [work2], episodeId: "ep2", nowMs: now }).level, "unknown");

	// All authorized exhausted / free excluded / detected excluded / budget exhausted skipped / cycle prevention.
	const dummyPkt = {
		taskId: "t", mode: "poda" as const, text: "Goal: test", visibleToUser: [], onDemand: { briefChars: 0, eventCount: 0, files: 0, tests: 0, agents: 0 },
		unrecoverable: [], sentChars: 10, estimatedTokens: 3, fullBriefChars: 0, omittedBriefChars: 0, criticalConstraints: [],
		completeness: { status: "complete" as const, messages: 1, omitted: [], partial: [], omittedChars: 0, openRefs: [], gaps: [], fullChars: 10, told: [] },
		compatibility: { verdict: "compatible" as const, validParts: [], reevaluateParts: [], warnings: [], neverOverwrite: [] }, reconciledOps: [],
	};
	// Same model on different authorized account IS allowed when accountKey differs.
	const sameModelAlt: AuthorizedOrchestratorProfile = {
		id: "claude-alt-account",
		config: { cli: "claude", profile: "backup", model: "opus", effort: "high" },
		accountKey: "anthropic:backup-account",
		authorized: true,
	};
	const altRes = planOrchestratorSwitch({
		mode: "automatic",
		current: PROFILES[1]!, // claude-opus
		failure: { errorClass: "QUOTA_EXHAUSTED" },
		profiles: [PROFILES[1]!, sameModelAlt],
		packet: dummyPkt,
		persistBeforeSwitch: () => ({ ok: true }),
	});
	assert.equal(altRes.action, "switch");
	assert.equal(altRes.toProfile?.id, "claude-alt-account");

	// Budget exhausted skipped; detected-only and free-only excluded.
	const health = new Map([["claude-opus", { available: true, exhausted: true }], ["codex-astra", { available: true, exhausted: true }]]);
	const allOut = planOrchestratorSwitch({
		mode: "automatic",
		current: PROFILES[0]!, // agy-helium
		failure: { errorClass: "QUOTA_EXHAUSTED" },
		profiles: PROFILES,
		profileHealth: health,
		packet: dummyPkt,
		persistBeforeSwitch: () => ({ ok: true }),
	});
	assert.equal(allOut.action, "suspend");
	assert.equal(allOut.reason, "all_authorized_exhausted");

	// Budget exhausted skipped.
	const lowBudgetProfiles = [
		PROFILES[0]!,
		{ ...PROFILES[1]!, maxBudgetUsd: 10, budgetRemainingUsd: 0 },
		PROFILES[2]!,
	];
	const skipBudget = planOrchestratorSwitch({
		mode: "automatic",
		current: PROFILES[0]!,
		failure: { errorClass: "QUOTA_EXHAUSTED" },
		profiles: lowBudgetProfiles,
		packet: dummyPkt,
		persistBeforeSwitch: () => ({ ok: true }),
	});
	assert.equal(skipBudget.toProfile?.id, "codex-astra");

	// Cycle prevention.
	const cycle = planOrchestratorSwitch({
		mode: "automatic",
		current: PROFILES[0]!,
		failure: { errorClass: "QUOTA_EXHAUSTED" },
		profiles: PROFILES,
		visitedProfileIds: ["claude-opus", "codex-astra"],
		maxSwitches: 2,
		packet: dummyPkt,
		persistBeforeSwitch: () => ({ ok: true }),
	});
	assert.equal(cycle.action, "suspend");
	assert.equal(cycle.reason, "switch_limit_reached");

	// Assisted mode proposes without auto-persisting switch.
	let calledPersist = false;
	const assisted = planOrchestratorSwitch({
		mode: "assisted",
		current: PROFILES[0]!,
		failure: { errorClass: "QUOTA_EXHAUSTED", window: "5h" },
		profiles: PROFILES,
		packet: dummyPkt,
		persistBeforeSwitch: () => {
			calledPersist = true;
			return { ok: true };
		},
	});
	assert.equal(assisted.action, "propose");
	assert.equal(calledPersist, false);
});

test("failure classification: an explicit full context wins over a generic 429", () => {
	for (const input of [{ httpStatus: 429 }, { httpStatus: 429, message: "too many requests" }, { httpStatus: 429, message: "rate limit, retry in 1s" }, { httpStatus: 401 }]) {
		const got = classifyOrchestratorFailure({ errorClass: "CONTEXT_LENGTH_EXCEEDED", ...input });
		assert.deepEqual([got.kind, got.eligibleForAutoSwitch], ["context_exhausted", false], JSON.stringify(input));
	}
	assert.equal(classifyOrchestratorFailure({ errorClass: "RATE_LIMITED", httpStatus: 429 }).kind, "rate_limited");
	assert.equal(classifyOrchestratorFailure({ errorClass: "CONTEXT_LENGTH_EXCEEDED", cancelledByUser: true }).kind, "user_cancelled");
});

test("capability routing: covers real GitHub raw case, local Markdown work-3 case, and all gap classes", () => {
	// Real case 1: Antigravity lacks direct raw GitHub fetch; explore-2 has authorized read-only access.
	const gh = resolveCapabilityRoute({
		capability: "github_raw_fetch",
		label: "GitHub",
		requiresWrite: false,
		orchestratorNative: ["read_file"],
		iduDoLocal: ["look_project"],
		armarioAuthorized: [],
		agents: [
			{ slot: "work-1", harness: "opencode", model: "m", canWrite: true, authorized: true, capabilities: ["github_raw_fetch"], available: true, remainingPercent: 90, estimatedCostUsd: 0.05, qualityScore: 0.8 },
			{ slot: "explore-2", harness: "commandcode", model: "deepseek", canWrite: false, authorized: true, capabilities: ["github_raw_fetch"], available: true, remainingPercent: 100, estimatedCostUsd: 0.01, qualityScore: 0.85 },
			{ slot: "eco-1", harness: "opencode", model: "free", canWrite: false, authorized: true, free: true, capabilities: ["github_raw_fetch"], available: true, remainingPercent: 100 },
		],
	});
	assert.equal(gh.step, "authorized_agent");
	assert.equal(gh.gap, "available_on_agent");
	assert.equal(gh.target, "explore-2");
	assert.match(gh.message, /GitHub no disponible directamente\. explore-2 dispone de acceso autorizado/);

	// Real case 2: Antigravity reading local Markdown outside workingDir (PODA-retomar-Helium.md).
	// Native `read_file` wins at step 1 -> avoids 1 delegation and 52,391 input + 6,554 output tokens (work-3 historical run).
	const localMd = resolveCapabilityRoute({
		capability: "read_external_file",
		label: "PODA-retomar-Helium.md",
		orchestratorNative: ["read_file", "read_external_file"],
		iduDoLocal: [],
		armarioAuthorized: [],
		agents: [{ slot: "work-3", harness: "opencode", model: "vercel/deepseek/deepseek-v4.1-flash-1214", canWrite: true, authorized: true, capabilities: ["read_external_file"], available: true }],
	});
	assert.equal(localMd.step, "orchestrator_native");
	assert.equal(localMd.avoidsDelegation, true);
	assert.equal(localMd.extraLlmCalls, 0);

	// Step 2: idu_do deterministic local tool.
	assert.equal(resolveCapabilityRoute({ capability: "look_project", iduDoLocal: ["look_project"] }).step, "idu_do_local");
	// Step 3: armario lazy skill/MCP (not loaded yet).
	const lazy = resolveCapabilityRoute({ capability: "codegraph", armarioAuthorized: ["codegraph"] });
	assert.equal(lazy.step, "armario_lazy");
	assert.equal(lazy.gap, "not_loaded");
	// Security invariant: explicitly denied capability MUST NEVER delegate to bypass hook/policy.
	const denied = resolveCapabilityRoute({
		capability: "run_command",
		explicitlyDenied: true,
		deniedReason: "PreToolUse hook",
		agents: [{ slot: "work-1", harness: "opencode", model: "m", canWrite: true, authorized: true, capabilities: ["run_command"], available: true }],
	});
	assert.equal(denied.step, "unavailable");
	assert.equal(denied.gap, "explicitly_denied");
	assert.equal(denied.deniedBypassPrevented, true);
	// Remaining gap classes.
	assert.equal(resolveCapabilityRoute({ capability: "missing_mcp", installed: false }).gap, "not_installed");
	assert.equal(resolveCapabilityRoute({ capability: "remote_api", temporarilyUnavailable: true }).gap, "temporarily_unavailable");
	assert.equal(resolveCapabilityRoute({ capability: "gui_tool", incompatible: true }).gap, "incompatible");
});
