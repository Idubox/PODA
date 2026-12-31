/**
 * #868/#872: real identity of PODA agents, visible progress and long approved tests.
 * Providers and ports are always simulated: no real CLI, network or account.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { activityTracker, runActivityDetail } from "../src/poda/terminal/activity.js";
import { agentRun, describeRun, IDLE_WARNING_MS, runSigns } from "../src/poda/terminal/agent-runs.js";
import { idupiAgentPort, type PodaAgentCall, type PodaAgentGlance, type PodaAgentInfo, type PodaAgentPort, type PodaAgentReply } from "../src/poda/terminal/agents.js";
import { PodaConversation, type PodaConversationDeps, type PodaConversationHost } from "../src/poda/terminal/conversation.js";
import { callDelegateTool, stopAllRuns, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { approveTest, MANOS_ENV, runManosAction } from "../src/poda/terminal/manos.js";
import { killChildTreeAsync, mayExist } from "../src/poda/terminal/process-kill.js";
import { buildTaskFingerprint, filePodaTaskStore, type PodaTaskStore } from "../src/poda/terminal/task-recovery.js";
import { CONVERSATION_FLOOR_REASON } from "../src/data-tiers.js";
import { routeFleetByTier } from "../src/tier-routing.js";
import type { IduProfile } from "../src/types.js";

const folder = (t: TestContext): string => {
	const path = mkdtempSync(join(tmpdir(), "poda-identity-"));
	t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return path;
};

const withHome = (t: TestContext): { readonly iduHome: string; readonly project: string } => {
	const root = folder(t);
	const iduHome = join(root, "idu-home");
	const project = join(root, "project");
	mkdirSync(join(iduHome, "fleets"), { recursive: true });
	mkdirSync(project, { recursive: true });
	const previous = { home: process.env.IDU_HOME, fleet: process.env.IDU_FLEET, manos: process.env[MANOS_ENV] };
	delete process.env.IDU_FLEET;
	delete process.env[MANOS_ENV];
	process.env.IDU_HOME = iduHome;
	t.after(() => {
		if (previous.home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous.home;
		if (previous.fleet !== undefined) process.env.IDU_FLEET = previous.fleet;
		if (previous.manos !== undefined) process.env[MANOS_ENV] = previous.manos;
	});
	return { iduHome, project };
};

function writeFleet(iduHome: string, name: string, profiles: Record<string, IduProfile>, tier?: "critico" | "normal" | "libre"): void {
	const path = name === "default" ? join(iduHome, "profiles.json") : join(iduHome, "fleets", `${name}.json`);
	mkdirSync(join(iduHome, "fleets"), { recursive: true });
	writeFileSync(path, JSON.stringify({ replaceDefaults: true, ...(tier ? { tier } : {}), profiles }));
}

const gem = (permissions: "workspace" | "read-only"): IduProfile => ({ harness: "opencode", provider: "opencode", model: "deepseek-v4.1-flash-free", permissions });
const paid = (permissions: "workspace" | "read-only"): IduProfile => ({ harness: "claude", provider: "anthropic", model: "opus", permissions });
const ROLES = ["work-1", "consult-1", "audit-1", "explore-1"] as const;

function writeIdentityFleets(iduHome: string): void {
	const normal = Object.fromEntries(ROLES.map((slot) => [slot, gem(slot.startsWith("work-") ? "workspace" : "read-only")]));
	const critical = Object.fromEntries(ROLES.map((slot) => [slot, paid(slot.startsWith("work-") ? "workspace" : "read-only")]));
	writeFleet(iduHome, "default", normal, "normal");
	writeFleet(iduHome, "critico", critical, "critico");
}

const reply = (slot: string, extra: Partial<PodaAgentReply> = {}): PodaAgentReply => ({
	ok: true,
	text: `hecho ${slot}`,
	slot,
	harness: "claude",
	model: "anthropic/opus",
	sessionId: null,
	durationMs: 10,
	tokens: null,
	notes: [],
	runId: `IDU-${slot}`,
	...extra,
});

const say = (result: Awaited<ReturnType<typeof callDelegateTool>>): string => result.content[0]?.text ?? "";

/* A: identity */

test("868 A: the listing and resolveProfile tell the real fleet, harness, model and account under the floor", (t) => {
	const { iduHome, project } = withHome(t);
	writeIdentityFleets(iduHome);
	const port = idupiAgentPort();
	const normal = port.list(project, "normal");
	assert.deepEqual(
		normal.map((agent) => [agent.slot, agent.harness, agent.model, agent.fleet, agent.tier, agent.changedFleet]),
		ROLES.map((slot) => [slot, "opencode", "opencode/deepseek-v4.1-flash-free", "default", "normal", false]),
	);
	const critical = port.list(project, "critico");
	assert.deepEqual(
		critical.map((agent) => [agent.slot, agent.harness, agent.model, agent.fleet, agent.tier, agent.changedFleet, agent.account]),
		ROLES.map((slot) => [slot, "claude", "anthropic/opus", "critico", "critico", true, "claude"]),
	);
	const ordinary = port.resolveProfile?.({ slot: "work-1", task: "crea una interfaz", files: [], dataFloor: "normal", workingDir: project });
	assert.ok(ordinary && !("error" in ordinary));
	assert.deepEqual(
		[ordinary.slot, ordinary.harness, ordinary.model, ordinary.fleet, ordinary.tier, ordinary.fleetChanged, ordinary.canWrite],
		["work-1", "opencode", "opencode/deepseek-v4.1-flash-free", "default", "normal", false, true],
	);
	const byWord = port.resolveProfile?.({ slot: "work-1", task: "revisa el login", files: [], dataFloor: "normal", workingDir: project });
	assert.ok(byWord && !("error" in byWord));
	assert.deepEqual([byWord.harness, byWord.model, byWord.fleet, byWord.tier, byWord.changedFleet, byWord.account], ["claude", "anthropic/opus", "critico", "critico", true, "claude"]);
	assert.match(byWord.reason ?? "", /login/i);
	// A word said earlier by the user raises the floor even when this task alone would be normal.
	const byUser = port.resolveProfile?.({ slot: "consult-1", task: "crea una interfaz", files: [], dataFloor: "critico", workingDir: project });
	assert.ok(byUser && !("error" in byUser));
	assert.equal(byUser.fleet, "critico");
	assert.equal((byUser.reason ?? "").includes(CONVERSATION_FLOOR_REASON), true);
	assert.equal(byUser.canWrite, false);
});

test("868 A: without any tiered fleet, a critical floor keeps the effective fleet instead of demanding one named critico", (t) => {
	const { iduHome, project } = withHome(t);
	writeFleet(iduHome, "default", { "work-1": gem("workspace") });
	const routed = routeFleetByTier({ task: "crea una interfaz", profileName: "work-1", dataFloor: "critico", workingDir: project });
	assert.deepEqual([routed.effective.fleetName, routed.tier, routed.reason], ["default", undefined, undefined]);
	const resolved = idupiAgentPort().resolveProfile?.({ slot: "work-1", task: "crea una interfaz", files: [], dataFloor: "critico", workingDir: project });
	assert.ok(resolved && !("error" in resolved));
	assert.equal(resolved.fleet, "default");
});

test("868 A: a project pinned to another critical fleet runs that one and is not bypassed by a fleet named critico", (t) => {
	const { iduHome, project } = withHome(t);
	writeFleet(iduHome, "default", { "work-1": gem("workspace") }, "normal");
	writeFleet(iduHome, "critico-mio", { "work-1": { harness: "claude", provider: "anthropic", model: "sonnet", permissions: "workspace" } }, "critico");
	mkdirSync(join(project, ".idu"), { recursive: true });
	writeFileSync(join(project, ".idu", "fleet"), "critico-mio\n");
	const resolved = idupiAgentPort().resolveProfile?.({ slot: "work-1", task: "crea una interfaz", files: [], dataFloor: "critico", workingDir: project });
	assert.ok(resolved && !("error" in resolved));
	assert.deepEqual([resolved.fleet, resolved.harness, resolved.model, resolved.tier, resolved.fleetChanged], ["critico-mio", "claude", "anthropic/sonnet", "critico", false]);
	const listed = idupiAgentPort().list(project, "critico");
	assert.equal(listed.find((agent) => agent.slot === "work-1")?.model, "anthropic/sonnet");
});

test("868 A: delegate-server sends the floor as dataFloor, never a forced fleet name", async (t) => {
	const dir = folder(t);
	const listed: Array<{ readonly floor?: string }> = [];
	const sent: Array<{ readonly dataFloor?: string; readonly fleet?: string }> = [];
	const port: PodaAgentPort = {
		list: (_workingDir, dataFloor) => {
			listed.push({ ...(dataFloor ? { floor: dataFloor } : {}) });
			return [{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true }];
		},
		resolveProfile: () => ({ slot: "work-1", harness: "opencode", model: "m", effort: null, canWrite: true, fleet: "default" }),
		send: (params) => {
			sent.push({ ...(params.dataFloor ? { dataFloor: params.dataFloor } : {}), ...(params.fleet ? { fleet: params.fleet } : {}) });
			return { cancel: () => {}, done: Promise.resolve(reply("work-1", { harness: "opencode", model: "m" })) };
		},
	};
	const records: PodaDelegationRecord[] = [];
	const options: DelegateToolOptions = {
		port,
		workingDir: dir,
		clean: false,
		floor: "critico",
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 20, stopMs: 200 },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
	const result = await callDelegateTool({ need: "arregla algo", agent: "work-1" }, options);
	assert.equal(result.isError, undefined, say(result));
	assert.equal(listed[0]?.floor, "critico");
	assert.deepEqual(sent, [{ dataFloor: "critico" }]);
});

test("868 A: a changed profile holds the first request, starts on repeat, uses the effective CLI/server/account and records reprofiled", async (t) => {
	const dir = folder(t);
	const records: PodaDelegationRecord[] = [];
	const sends: Array<{ readonly slot: string; readonly resources?: readonly string[] }> = [];
	const offeredFor: string[] = [];
	const listed: PodaAgentInfo[] = ROLES.map((slot) => ({
		slot,
		harness: "codex",
		model: "gpt-5",
		effort: null,
		role: slot.replace(/-\d+$/, ""),
		canWrite: slot.startsWith("work-"),
	}));
	const port: PodaAgentPort = {
		list: () => listed,
		offer: (harness) => {
			offeredFor.push(harness);
			return harness === "claude" ? ["srv-effective"] : ["srv-listed"];
		},
		resolveProfile: ({ slot, task }) =>
			/login/.test(task)
				? {
						slot,
						harness: "claude",
						model: "anthropic/opus",
						effort: null,
						canWrite: slot.startsWith("work-"),
						account: "claude",
						fleet: "critico",
						tier: "critico",
						reason: 'la tarea menciona "login"',
						fleetChanged: true,
					}
				: { slot, harness: "codex", model: "gpt-5", effort: null, canWrite: slot.startsWith("work-"), fleet: "default" },
		send: ({ slot, resources }) => {
			sends.push({ slot, ...(resources ? { resources } : {}) });
			return { cancel: () => {}, done: Promise.resolve(reply(slot, { harness: "claude", model: "anthropic/opus" })) };
		},
	};
	const makeOptions = (): DelegateToolOptions => ({
		port,
		workingDir: dir,
		clean: true,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 20, stopMs: 200 },
		armario: { history: () => [], record: () => {}, readLog: () => "", takeRequests: () => [], requestLog: () => join(dir, "armario.jsonl") },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	});
	const options = makeOptions();
	const first = await callDelegateTool({ need: "revisa el login", agent: "work-1", resources: ["srv-effective"] }, options);
	assert.equal(first.isError, undefined, say(first));
	assert.match(say(first), /pediste work-1|pediste|se pidió/i);
	assert.match(say(first), /repit/i);
	assert.equal(sends.length, 0, "the first time it neither starts nor spends a place");
	const held = records.at(-1)!;
	assert.equal(held.kind, "held");
	assert.equal(held.labels.includes("repeat"), false);
	assert.equal(held.runId, undefined);
	const second = await callDelegateTool({ need: "revisa el login", agent: "work-1", resources: ["srv-effective"] }, options);
	assert.equal(second.isError, undefined, say(second));
	assert.match(say(second), /pedido .+ → corrió .+ \(.+\)/);
	assert.deepEqual(sends, [{ slot: "work-1", resources: ["srv-effective"] }]);
	assert.ok(offeredFor.includes("claude"), "the offer is read for the effective CLI");
	const ran = records.at(-1)!;
	assert.equal(ran.kind, "run");
	assert.ok(ran.labels.includes("reprofiled"));
	assert.equal(ran.labels.includes("rerouted"), false);
	assert.deepEqual(ran.requested, { slot: "work-1", harness: "codex", model: "gpt-5" });
	assert.equal(ran.fleet, "critico");

	// Every role resolves and records the effective profile, not only work.
	for (const slot of ["consult-1", "audit-1", "explore-1"] as const) {
		const roleOptions = makeOptions();
		const hold = await callDelegateTool({ need: "arregla el login", agent: slot }, roleOptions);
		assert.equal(hold.isError, undefined, `${slot}: ${say(hold)}`);
		assert.equal(sends.some((entry) => entry.slot === slot), false, `${slot} held first`);
		const started = await callDelegateTool({ need: "arregla el login", agent: slot }, roleOptions);
		assert.equal(started.isError, undefined, `${slot}: ${say(started)}`);
		assert.match(say(started), /pedido .+ → corrió .+ \(.+\)/);
		const entry = records.at(-1)!;
		assert.ok(entry.labels.includes("reprofiled"), slot);
		assert.equal(entry.fleet, "critico", slot);
		assert.deepEqual(entry.requested, { slot, harness: "codex", model: "gpt-5" }, slot);
	}
});

test("868 A: a request by CLI never runs on another CLI; a request by role goes ahead with the warning header", async (t) => {
	const dir = folder(t);
	const records: PodaDelegationRecord[] = [];
	const sends: string[] = [];
	const listed: PodaAgentInfo[] = [
		{ slot: "audit-1", harness: "codex", model: "gpt-5", effort: null, role: "Auditoría", canWrite: false },
	];
	const port: PodaAgentPort = {
		list: () => listed,
		resolveProfile: ({ slot }) => ({ slot, harness: "claude", model: "anthropic/opus", effort: null, canWrite: false, fleet: "critico", tier: "critico", reason: "regla del turno" }),
		send: ({ slot }) => {
			sends.push(slot);
			return { cancel: () => {}, done: Promise.resolve(reply(slot)) };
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
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
	for (let i = 0; i < 2; i++) {
		const cli = await callDelegateTool({ need: "arregla algo", agent: "codex" }, options);
		assert.equal(cli.isError, true);
		assert.match(say(cli), /codex|CLI/i);
	}
	assert.equal(sends.length, 0, "a CLI request never changes CLI, even repeated");
	const role = await callDelegateTool({ need: "mira algo", agent: "audit" }, options);
	assert.equal(role.isError, undefined, say(role));
	assert.match(say(role), /pedido audit-1 .* → corrió claude/);
	assert.deepEqual(sends, ["audit-1"]);
});

test("868 A: a quota reroute is still rerouted, distinct from reprofiled", async (t) => {
	const dir = folder(t);
	const records: PodaDelegationRecord[] = [];
	let active = 0;
	const options: DelegateToolOptions = {
		port: {
			list: () => [{ slot: "work-1", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true }],
			resolveProfile: ({ slot }) => ({ slot, harness: "codex", model: "gpt-5", effort: null, canWrite: true, fleet: "default" }),
			send: () => ({
				cancel: () => {},
				done: (() => {
					active += 1;
					return Promise.resolve(reply("work-1", { slot: "work-1", ranSlot: "work-2", harness: "codex", model: "gpt-5" }));
				})(),
			}),
		},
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
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
	const result = await callDelegateTool({ need: "arregla algo", agent: "work-1" }, options);
	assert.equal(result.isError, undefined, say(result));
	assert.equal(active, 1);
	const ran = records.at(-1)!;
	assert.ok(ran.labels.includes("rerouted"));
	assert.equal(ran.labels.includes("reprofiled"), false);
});

test("868 A: @agent warns before sending and records the effective profile, and reportedModel is kept apart", (t) => {
	const dir = folder(t);
	const records: PodaDelegationRecord[] = [];
	let warningBeforeSend = false;
	let sendDataFloor: string | undefined;
	let chat: any;
	const screenAgent: PodaAgentInfo = { slot: "work-1", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: false };
	const host: PodaConversationHost = {
		chat: () => chat,
		setChat: (change) => void (chat = { ...chat, ...change }),
		notify: () => {},
		openMissions: () => {},
		openKeys: () => {},
		quit: () => {},
	};
	const deps = {
		workingDir: dir,
		branch: null,
		isSecret: () => false,
		guardOk: () => true,
		delegations: { record: (entry: PodaDelegationRecord) => void records.push(entry) },
		agents: {
			list: () => [screenAgent],
			resolveProfile: ({ slot, dataFloor }: { readonly slot: string; readonly dataFloor?: string }) => ({
				slot,
				harness: "claude",
				model: "anthropic/opus",
				effort: null,
				canWrite: false || dataFloor === "x",
				fleet: "critico",
				tier: "critico",
				reason: "la tarea menciona login",
			}),
			send: (params: { readonly dataFloor?: string }) => {
				sendDataFloor = params.dataFloor;
				warningBeforeSend = chat.entries.some((entry: { readonly kind?: string; readonly text?: string }) => entry.kind === "system" && /pediste codex .* correría claude/.test(entry.text ?? ""));
				return {
					cancel: () => {},
					done: Promise.resolve(reply("work-1", { harness: "claude", model: "anthropic/opus", reportedModel: "claude-opus-4-1", text: "ok" })),
				};
			},
		},
		info: {
			runs: () => [],
			changes: async () => [],
			diff: async () => "",
			list: async () => "",
			copy: async () => false,
			status: async () => [],
			sessions: () => [],
			quota: async () => [],
			stopRuns: async () => [],
			cliSessions: () => [],
		},
		orchestrator: { clis: () => [{ name: "claude", available: true, clean: true }], send: () => ({ cancel: () => {}, done: new Promise(() => {}) }) },
	} as unknown as PodaConversationDeps;
	const conv = new PodaConversation(host, deps);
	chat = conv.initialChat();
	conv.paste("@work-1 revisa el login");
	conv.press(undefined, { name: "return" });
	return new Promise<void>((resolve, reject) => {
		setImmediate(() => {
			try {
				assert.equal(warningBeforeSend, true);
				assert.equal(sendDataFloor, "critico");
				const aux = records.find((entry) => entry.kind === "aux" && entry.aux === "specialist");
				assert.ok(aux, JSON.stringify(records));
				assert.equal(aux.harness, "claude");
				assert.equal(aux.model, "anthropic/opus");
				assert.equal(aux.reportedModel, "claude-opus-4-1");
				assert.equal(aux.fleet, "critico");
				assert.deepEqual(aux.requested, { slot: "work-1", harness: "codex", model: "gpt-5" });
				resolve();
			} catch (err) {
				reject(err);
			}
		});
	});
});

test("868 A: context can change the fleet and hold the request; different files or context hold it again", async (t) => {
	const dir = folder(t);
	const records: PodaDelegationRecord[] = [];
	const sends: string[] = [];
	const listed: PodaAgentInfo[] = [{ slot: "work-1", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true }];
	const port: PodaAgentPort = {
		list: () => listed,
		resolveProfile: ({ slot, task }) =>
			/login/.test(task)
				? { slot, harness: "claude", model: "anthropic/opus", effort: null, canWrite: true, account: "claude", fleet: "critico", tier: "critico", reason: "el contexto menciona login", fleetChanged: true }
				: { slot, harness: "codex", model: "gpt-5", effort: null, canWrite: true, fleet: "default" },
		send: ({ slot }) => {
			sends.push(slot);
			return { cancel: () => {}, done: Promise.resolve(reply(slot, { harness: "claude", model: "anthropic/opus" })) };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: dir,
		clean: true,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 20, stopMs: 200 },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
	const first = await callDelegateTool({ need: "arregla algo", agent: "work-1", context: "revisa el login" }, options);
	assert.equal(first.isError, undefined, say(first));
	assert.equal(sends.length, 0, "a context that moves the fleet holds the request");
	assert.equal(records.at(-1)?.kind, "held");
	assert.equal(records.at(-1)?.fleet, "critico");
	const repeated = await callDelegateTool({ need: "arregla algo", agent: "work-1", context: "revisa el login" }, options);
	assert.equal(repeated.isError, undefined, say(repeated));
	assert.deepEqual(sends, ["work-1"], "repeating the same context accepts the profile");
	const otherFiles = await callDelegateTool({ need: "arregla algo", agent: "work-1", context: "revisa el login", files: ["a.ts"] }, options);
	assert.equal(otherFiles.isError, undefined, say(otherFiles));
	assert.equal(sends.length, 1, "another files list is a new request and is held again");
	const otherContext = await callDelegateTool({ need: "arregla algo", agent: "work-1", context: "revisa el login otra vez" }, options);
	assert.equal(otherContext.isError, undefined, say(otherContext));
	assert.equal(sends.length, 1, "another context is a new request and is held again");
});

test("868 A: if the profile changes between the check and the send, nobody starts and the turn slot is returned", async (t) => {
	const dir = folder(t);
	const records: PodaDelegationRecord[] = [];
	const sends: string[] = [];
	let calls = 0;
	const listed: PodaAgentInfo[] = [{ slot: "work-1", harness: "codex", model: "gpt-5", effort: null, role: "Trabajo", canWrite: true }];
	const port: PodaAgentPort = {
		list: () => listed,
		resolveProfile: ({ slot }) => {
			calls += 1;
			// The check accepts claude, then the send-time look sees codex again.
			return calls <= 2
				? { slot, harness: "claude", model: "anthropic/opus", effort: null, canWrite: true, account: "claude", fleet: "critico", tier: "critico", reason: "regla", fleetChanged: true }
				: { slot, harness: "codex", model: "gpt-5", effort: null, canWrite: true, fleet: "default" };
		},
		send: ({ slot }) => {
			sends.push(slot);
			return { cancel: () => {}, done: Promise.resolve(reply(slot)) };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: dir,
		clean: true,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 20, stopMs: 200 },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
	const held = await callDelegateTool({ need: "revisa el login", agent: "work-1" }, options);
	assert.equal(held.isError, undefined, say(held));
	const changed = await callDelegateTool({ need: "revisa el login", agent: "work-1" }, options);
	assert.equal(changed.isError, true, say(changed));
	assert.match(say(changed), /No agent was started/i);
	assert.equal(sends.length, 0, "no agent starts when the profile moved before the send");
	assert.equal(options.started!.count, 0, "the slot of the turn is returned");
});

/* B: progress */

test("872 B1: the loop signature includes the tool input hash, so different edits to one file are not a loop", (t) => {
	const log = folder(t);
	const path = join(log, "agent.log");
	const editLine = (content: string) =>
		`${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "a.ts", old_string: "x", new_string: content } }] } })}\n`;
	let text = "";
	for (let i = 0; i < 10; i++) text += editLine(`value ${i}`);
	writeFileSync(path, text);
	const detail = runActivityDetail(text, 40);
	assert.equal(detail.activity.every((line) => line === "→ Edit: a.ts"), true);
	assert.equal(new Set(detail.signatures).size, 10, "ten different inputs have ten signatures");
	assert.equal(runSigns({ idleMs: 0, activity: detail.activity, signatures: detail.signatures }).repeated, null);
	assert.equal(runSigns({ idleMs: 0, activity: detail.activity }).repeated?.times, 10, "without signatures the old false loop stays visible");
	const tracker = activityTracker(path);
	const first = tracker.read(60);
	assert.deepEqual(first.counts, { reads: 0, edits: 10, commands: 0, others: 0 });
	assert.equal(runSigns({ idleMs: 0, activity: first.activity, signatures: first.signatures }).repeated, null);
	// Appending is read incrementally and a repeated identical input still warns.
	writeFileSync(path, text + editLine("same"));
	const identical = `${Array.from({ length: 10 }, () => JSON.stringify({ type: "tool_use", part: { tool: "edit", state: { input: { file_path: "a.ts", old: "x", new: "same" } } } })).join("\n")}\n`;
	const secondPath = join(log, "same.log");
	writeFileSync(secondPath, identical);
	const same = activityTracker(secondPath).read(60);
	assert.equal(runSigns({ idleMs: 0, activity: same.activity, signatures: same.signatures }).repeated?.times, 10);
	assert.match(runSigns({ idleMs: 0, activity: same.activity, signatures: same.signatures }).repeated?.action ?? "", /edit: a\.ts/);
	const grown = tracker.read(60);
	assert.equal(grown.counts.edits, 11);
});

test("872 B2: describeRun says counts for a writing agent and the canary warns once about long exploration", async (t) => {
	const run = agentRun({ id: "work-1-x", slot: "work-1", who: "opencode · m", writes: true, result: Promise.resolve(null) });
	const now = 5_000_000;
	(run as { startedAt: number }).startedAt = now - 16 * 60_000;
	run.lastActivityAt = now - 1_000;
	const counts = { reads: 60, edits: 0, commands: 4, others: 1 };
	run.call = {
		cancel: () => {},
		done: new Promise(() => {}),
		glance: () => ({ lastActivityAt: now - 1_000, activity: ["→ read: a.ts"], tokens: null, counts, signatures: ["sig"] }),
	};
	const text = describeRun(run, now, false);
	assert.match(text, /60 lecturas, 4 órdenes, ninguna edición todavía/);
	assert.match(text, /explorando/);
	assert.match(text, /puede haber escrito con órdenes/);
	const editing = agentRun({ id: "work-1-y", slot: "work-1", who: "opencode · m", writes: true, result: Promise.resolve(null) });
	(editing as { startedAt: number }).startedAt = now - 60_000;
	editing.lastActivityAt = now - 1_000;
	editing.call = { cancel: () => {}, done: new Promise(() => {}), glance: () => ({ lastActivityAt: now - 1_000, activity: ["→ edit: a.ts"], tokens: null, counts: { ...counts, edits: 2 } }) };
	assert.match(describeRun(editing, now, false), /editando: 60 lecturas, 4 órdenes, 2 ediciones/);
	assert.match(describeRun(editing, now, false), /editando/);

	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 2_000_000 });
	const dir = folder(t);
	const glances: Array<{ lastActivityAt: number; activity: string[]; tokens: null; counts: { reads: number; edits: number; commands: number; others: number } }> = [];
	const port: PodaAgentPort = {
		list: () => [{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true }],
		send: ({ slot }): PodaAgentCall => {
			let resolve!: (value: PodaAgentReply) => void;
			const done = new Promise<PodaAgentReply>((res) => (resolve = res));
			const glance = { lastActivityAt: Date.now(), activity: ["→ read: a.ts"], tokens: null, counts: { reads: 10, edits: 0, commands: 1, others: 0 } };
			glances.push(glance);
			return { cancel: () => resolve(reply(slot)), done, glance: () => glance };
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
		waits: { waitMs: 600_000, stopMs: 200, canaryPollMs: 1_000 },
	};
	const started = say(await callDelegateTool({ action: "start", need: "mira", agent: "work-1" }, options));
	const id = /^Started (\S+) /.exec(started)?.[1];
	assert.ok(id, started);
	const flush = async (ticks = 5) => {
		for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
	};
	const waiting = callDelegateTool({ action: "wait", run: id }, options);
	await flush();
	glances[0]!.counts = { reads: 60, edits: 0, commands: 4, others: 0 };
	glances[0]!.lastActivityAt = Date.now();
	t.mock.timers.tick(15 * 60_000 + 1_000);
	const alert = say(await waiting);
	assert.match(alert, /Canary alert/);
	assert.match(alert, /explorando/);
	assert.match(alert, /60 lecturas, 4 órdenes, ninguna edición todavía/);
	assert.match(alert, /puede haber escrito con órdenes/);
	assert.match(alert, /agent was NOT stopped/);
	const again = callDelegateTool({ action: "wait", run: id }, options);
	await flush();
	glances[0]!.lastActivityAt = Date.now() - IDLE_WARNING_MS - 1;
	t.mock.timers.tick(10 * 60_000);
	const noSecond = say(await again);
	assert.doesNotMatch(noSecond, /explorando desde hace .* es exploración/);
	assert.equal(options.runs!.size, 1);
});

/* C: long approved tests */

function testProject(t: TestContext): { readonly dir: string; readonly home: string } {
	const dir = folder(t);
	const home = withHome(t).iduHome;
	const pkg = { scripts: { slow: "node -e \"setTimeout(()=>{console.log('slow-ok')},300)\"", hang: "node -e \"setTimeout(()=>{},10000)\"" } };
	writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
	assert.equal(git("init", "-q").status, 0);
	assert.equal(git("add", "package.json").status, 0);
	assert.equal(git("commit", "--no-verify", "-q", "-m", "base").status, 0);
	approveTest(dir, "slow", home);
	approveTest(dir, "hang", home);
	return { dir, home };
}

function longTestOptions(dir: string, store: PodaTaskStore, taskId: string, records: PodaDelegationRecord[]): DelegateToolOptions {
	return {
		port: { list: () => [{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true }], send: () => ({ cancel: () => {}, done: new Promise(() => {}) }) },
		workingDir: dir,
		clean: false,
		manos: true,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		testing: { count: 0 },
		taskId,
		taskStore: store,
		testDetachMs: 60,
		testTimeoutMs: 8_000,
		waits: { waitMs: 4_000, stopMs: 4_000 },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
}

test("872 C: a long test returns a background notice, is collected once, blocks writers and keeps one evidence record", async (t) => {
	const { dir } = testProject(t);
	const root = folder(t);
	const store = filePodaTaskStore(dir, { root });
	const { task } = store.startTask({ brief: "long test", fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) });
	const id = task!.id;
	const records: PodaDelegationRecord[] = [];
	const options = longTestOptions(dir, store, id, records);
	const started = await callDelegateTool({ action: "test", run: "slow" }, options);
	assert.equal(started.isError, undefined, say(started));
	assert.match(say(started), /sigue en marcha/);
	assert.match(say(started), /`wait` con `run:"test"` da su resultado/);
	assert.equal(options.testing!.count, 1, "it still holds the exclusion while it runs");
	// While it runs, edit and a writing agent are blocked.
	const blockedEdit = await callDelegateTool({ action: "edit", edit: { file: "x.txt", old: "", new: "x" } }, options);
	assert.equal(blockedEdit.isError, true);
	assert.match(say(blockedEdit), /test is running/i);
	const blockedAgent = await callDelegateTool({ need: "escribe algo", agent: "work-1" }, options);
	assert.equal(blockedAgent.isError, true);
	assert.match(say(blockedAgent), /test is running/i);
	// A slow machine takes longer than one wait to start it: then it says that it goes on, and it is waited for again.
	let waited = await callDelegateTool({ action: "wait", run: "test" }, options);
	for (let again = 0; again < 4 && /sigue en marcha/.test(say(waited)); again++) waited = await callDelegateTool({ action: "wait", run: "test" }, options);
	assert.equal(waited.isError, undefined, say(waited));
	assert.match(say(waited), /test slow: passed/);
	const ledgerTests = () => records.filter((entry) => entry.kind === "direct" && entry.direct === "test");
	const testEvents = () => store.readEvents(id).filter((entry) => (entry.type as string) === "test");
	assert.equal(ledgerTests().length, 1);
	assert.ok(ledgerTests()[0]!.testRevision !== undefined, "the evidence is kept with the test");
	assert.equal(testEvents().length, 1);
	// Asking again gives the stored result and duplicates nothing.
	const again = await callDelegateTool({ action: "check", run: "test" }, options);
	assert.match(say(again), /test slow: passed/);
	assert.equal(ledgerTests().length, 1);
	assert.equal(testEvents().length, 1);
	assert.equal(options.testing!.count, 0);
});

test("872 C: a long test finishes and stores its result/evidence once even when nobody collects it", async (t) => {
	const { dir } = testProject(t);
	const root = folder(t);
	const store = filePodaTaskStore(dir, { root });
	const { task } = store.startTask({ brief: "uncollected test", fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) });
	const records: PodaDelegationRecord[] = [];
	const options = longTestOptions(dir, store, task!.id, records);
	const started = await callDelegateTool({ action: "test", run: "slow" }, options);
	assert.match(say(started), /sigue en marcha/);
	const until = Date.now() + 5_000;
	while (options.testing!.count > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(options.testing!.count, 0);
	const tests = records.filter((entry) => entry.kind === "direct" && entry.direct === "test");
	assert.equal(tests.length, 1);
	const events = store.readEvents(task!.id).filter((entry) => (entry.type as string) === "test");
	assert.equal(events.length, 1);
	const listed = await callDelegateTool({ action: "list", run: "test" }, options);
	assert.match(say(listed), /test slow · finished/);
});

test("872 C: stop, turn close and a cancelled call stop the long test: said to be stopped, nothing of it is left", { timeout: 180_000 }, async (t) => {
	let born = "";
	const atWork = (): number[] => (born ? readdirSync(born).map(Number).filter(mayExist) : []);
	// Before the folders are removed: one that is left keeps them.
	t.after(() => { for (const pid of atWork()) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
	const { dir } = testProject(t);
	const root = folder(t);
	const store = filePodaTaskStore(dir, { root });
	const { task } = store.startTask({ brief: "stop test", fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) });
	const records: PodaDelegationRecord[] = [];
	// It says who it is and stays longer than the test: one that is left cannot end by itself and pass for stopped.
	born = join(root, "born");
	mkdirSync(born);
	writeFileSync(join(dir, "hang.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(born)} + "/" + process.pid, ""); setTimeout(() => {}, 170000);`);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { hang: "node hang.cjs" } }));
	approveTest(dir, "hang", process.env.IDU_HOME!);
	// How long a stop takes is not what is looked at: with the machine at full load it needs many seconds.
	const patient = (): DelegateToolOptions => ({ ...longTestOptions(dir, store, task!.id, records), testTimeoutMs: 170_000, waits: { waitMs: 4_000, stopMs: 60_000 } });
	/** Either nothing is left, or PODA says that it could not confirm it and lets nobody write until it ends. */
	const checkStop = async (options: DelegateToolOptions, said: string | null): Promise<void> => {
		if (options.testing!.count === 0) {
			await new Promise((resolve) => setTimeout(resolve, 500));
			assert.deepEqual(atWork(), [], said ?? "turn close");
			return;
		}
		if (said !== null) assert.match(said, /not confirmed/);
		t.diagnostic("a process was born in the instant of the stop: PODA said so");
		const until = Date.now() + 40_000;
		while (options.testing!.count > 0 && Date.now() < until) {
			for (const pid of atWork()) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		// Out of time there is no telling what was left: it stays unconfirmed, and nothing may be at work all the same.
		if (options.testing!.count > 0) t.diagnostic("and could not confirm it later");
		assert.deepEqual(atWork(), []);
	};

	const options = patient();
	const started = await callDelegateTool({ action: "test", run: "hang" }, options);
	assert.match(say(started), /sigue en marcha/);
	const stopped = say(await callDelegateTool({ action: "stop", run: "test" }, options));
	assert.match(stopped, options.testing!.count === 0 ? /test hang stopped/ : /The stop of test hang is not confirmed/);
	await checkStop(options, stopped);

	// Turn close stops the background test too.
	const second = await callDelegateTool({ action: "test", run: "hang" }, options);
	assert.match(say(second), /sigue en marcha/);
	await stopAllRuns(options);
	assert.equal(options.closed!.value, true);
	await checkStop(options, null);

	// Cancelling the call before the notice aborts the test like before.
	const thirdOptions: DelegateToolOptions = { ...patient(), testDetachMs: 5_000 };
	const controller = new AbortController();
	const running = callDelegateTool({ action: "test", run: "hang" }, thirdOptions, { signal: controller.signal });
	setTimeout(() => controller.abort(), 80);
	const cancelled = await running;
	assert.equal(cancelled.isError, true);
	assert.match(say(cancelled), /cancel/i);
	await checkStop(thirdOptions, say(cancelled));
});

/** Another test's process born as the tree ends leaves the stop in doubt while it lives. These tests look at something else, so they wait for it. */
async function stopForSure(child: Parameters<typeof killChildTreeAsync>[0]): Promise<boolean> {
	for (const until = Date.now() + 40_000; Date.now() < until; ) {
		if (await killChildTreeAsync(child)) return true;
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	return false;
}

test("872 C: a stop that takes long to answer is waited for, and not said to be unconfirmed", async (t) => {
	const { dir } = testProject(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { longer: "node -e \"setTimeout(()=>{},60000)\"" } }));
	approveTest(dir, "longer", process.env.IDU_HOME!);
	const testing = { count: 0 };
	const controller = new AbortController();
	const running = runManosAction("test", { action: "test", run: "longer" }, {
		workingDir: dir,
		manos: true,
		testing,
		testTimeoutMs: 60_000,
		// As on a machine at full load, where the command that ends the tree takes seconds to start.
		stopTree: async (child) => {
			await new Promise((resolve) => setTimeout(resolve, 8_300));
			return stopForSure(child);
		},
	}, controller.signal);
	setTimeout(() => controller.abort(), 80);
	const reply = await running;
	assert.equal(reply.outcome, "cancelled", reply.text);
	assert.doesNotMatch(reply.text, /stop not confirmed/);
	assert.equal(testing.count, 0);
});

test("872 C: an order to end the test that fails is not a test that did not start, and its deadline does not stop it twice", async (t) => {
	const { dir } = testProject(t);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { longer: "node -e \"setTimeout(()=>{},60000)\"" } }));
	approveTest(dir, "longer", process.env.IDU_HOME!);
	const testing = { count: 0 };
	const controller = new AbortController();
	let asked = 0;
	const running = runManosAction("test", { action: "test", run: "longer" }, {
		workingDir: dir,
		manos: true,
		testing,
		testTimeoutMs: 600,
		stopTree: async (child) => {
			asked++;
			// As Node says that Windows did not let it end a process: twice, since it may be asked for again.
			for (let n = 0; n < 2; n++) child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
			await new Promise((resolve) => setTimeout(resolve, 1_200));
			return stopForSure(child);
		},
	}, controller.signal);
	setTimeout(() => controller.abort(), 80);
	const reply = await running;
	assert.equal(reply.outcome, "cancelled", reply.text);
	assert.equal(asked, 1);
	assert.equal(testing.count, 0);
});

for (const atOnce of [true, false]) test(`872 C: a stop is not confirmed while something that the test started holds its output, and it is once that is gone (${atOnce ? "what was seen ended at the first try" : "at a later one"})`, { timeout: 90_000 }, async (t) => {
	const { dir } = testProject(t);
	const pidFile = join(dir, "stranger.pid");
	// It outlives the test and keeps its output open, as one does that was born while the tree was being ended and that nobody saw.
	writeFileSync(join(dir, "hang.cjs"), [
		`const one = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { cwd: require("node:os").tmpdir(), detached: true, windowsHide: true, stdio: ["ignore", "inherit", "inherit"] });`,
		`one.unref();`,
		`require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, process.pid + " " + one.pid + " ");`,
		`setTimeout(() => {}, 30000);`,
	].join("\n"));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { held: "node hang.cjs" } }));
	approveTest(dir, "held", process.env.IDU_HOME!);
	const testing = { count: 0 };
	const controller = new AbortController();
	let held = 0;
	let stranger = 0;
	let asked = 0;
	try {
		const running = runManosAction("test", { action: "test", run: "held" }, {
			workingDir: dir,
			manos: true,
			testing,
			testTimeoutMs: 60_000,
			// All that was seen of the test is ended, and confirmed; this one was not seen.
			stopTree: async (child) => {
				if (++asked > 1) return true;
				process.kill(held, "SIGKILL");
				child.kill("SIGKILL");
				return atOnce;
			},
		}, controller.signal);
		const until = Date.now() + 20_000;
		while (stranger === 0 && Date.now() < until) {
			const said = existsSync(pidFile) ? /^(\d+) (\d+) $/.exec(readFileSync(pidFile, "utf8")) : null;
			if (said) [held, stranger] = [Number(said[1]), Number(said[2])];
			else await new Promise((resolve) => setTimeout(resolve, 25));
		}
		assert.ok(stranger > 0, "the stranger holds the output");
		controller.abort();
		const reply = await running;
		assert.equal(reply.outcome, "uncertain", reply.text);
		assert.match(reply.text, /stop not confirmed/);
		assert.doesNotThrow(() => process.kill(stranger, 0), "it is still there");
		// Asked again, all that was seen is gone: its output still says that something is left.
		for (const until = Date.now() + 20_000; asked < 3 && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 25));
		assert.ok(asked >= 3, "it was asked again");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(testing.count, 1, "nobody writes while it may be at work");
		process.kill(stranger, "SIGKILL");
		stranger = 0;
		const freed = Date.now() + 20_000;
		while (testing.count > 0 && Date.now() < freed) await new Promise((resolve) => setTimeout(resolve, 25));
		assert.equal(testing.count, 0, "nothing is left");
	} finally {
		if (stranger > 0) try { process.kill(stranger, "SIGKILL"); } catch {}
	}
});
