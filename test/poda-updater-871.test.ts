import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions } from "../src/doctor.js";
import {
	checkCliCapabilities,
	classifyStartFailure,
	contractHash,
	installedCapabilityFrom,
	installedCapabilityFor,
	invalidateCapabilityReport,
	loadCapabilityReports,
	sanitizeCliReason,
	saveCapabilityReport,
	summarizeErrorOutput,
	type CapabilityReport,
} from "../src/cli-capabilities.js";
import { collectInventory, formatInventory, type InventoryDeps, type InventoryItem } from "../src/inventory.js";
import { previewUpdate, readLessons, type PreviewDeps } from "../src/update-preview.js";
import {
	idupiUpdatesPort,
	installedVersionOf,
	planPodaUpdate,
	podaUpdateItems,
	podaUpdateRollbackCommand,
	podaUpdateStateText,
	PodaUpdater,
	type PodaUpdateAttempt,
	type PodaUpdateFeed,
	type PodaUpdateItem,
	type PodaUpdatesPort,
} from "../src/poda/terminal/updates.js";

function folder(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "poda-updater-871-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) };
}

const QWEN = (change: Partial<PodaUpdateItem> = {}): PodaUpdateItem => ({
	id: "npm:@qwen-code/qwen-code",
	name: "@qwen-code/qwen-code",
	kind: "cli",
	source: "npm",
	installed: "0.14.5",
	latest: "0.30.6",
	updateAvailable: true,
	usedBy: [],
	update: ["npm", "install", "-g", "@qwen-code/qwen-code@0.30.6"],
	status: "ok",
	notesUrl: null,
	notes: [],
	...change,
});

interface FakeState {
	items: PodaUpdateItem[];
	runs: unknown[];
	previews: string[];
	saved: Array<{ feed: PodaUpdateFeed | null; auto: boolean; attempts?: readonly PodaUpdateAttempt[] }>;
	logged: Record<string, unknown>[];
	checks: number;
	processes: [];
	loadState: { feed: PodaUpdateFeed | null; auto: boolean; attempts?: readonly PodaUpdateAttempt[] } | null;
	installResult: { ok: boolean; output: string };
	afterInstall: (items: PodaUpdateItem[]) => PodaUpdateItem[];
	installedVersion: ((item: PodaUpdateItem) => Promise<string | null>) | null;
	versionBefore?: string | null;
	recheck: ((item: PodaUpdateItem) => Promise<{ state: "works" | "not-operational" | "not-checked"; reason: string } | null>) | null;
}

function fakePort(items: PodaUpdateItem[], over: Partial<FakeState> = {}): { port: PodaUpdatesPort; state: FakeState } {
	const state: FakeState = {
		items,
		runs: [],
		previews: [],
		saved: [],
		logged: [],
		checks: 0,
		processes: [],
		loadState: null,
		installResult: { ok: true, output: "added 1 package" },
		afterInstall: (current) => current,
		installedVersion: null,
		recheck: null,
		...over,
	};
	const port: PodaUpdatesPort = {
		check: async () => {
			state.checks += 1;
			return { items: state.items, tracked: 1, checkedAt: new Date().toISOString() };
		},
		notes: async () => "",
		preview: async (id) => {
			state.previews.push(id);
			return { verdict: "compatible", reason: "ok", to: state.items.find((item) => item.id === id)?.latest ?? null };
		},
		processes: async () => [{ pid: process.pid, name: "node.exe", exePath: "", commandLine: "poda" }],
		run: async (plan) => {
			state.runs.push(plan);
			if (state.installResult.ok) state.items = state.afterInstall(state.items);
			return state.installResult;
		},
		// Until something is installed, what is there is what the list says, unless the test says otherwise.
		...(state.installedVersion ? { installedVersion: async (item: PodaUpdateItem) => (state.runs.length > 0 ? state.installedVersion!(item) : state.versionBefore === undefined ? item.installed : state.versionBefore) } : {}),
		...(state.recheck ? { recheckCapability: (item: PodaUpdateItem) => state.recheck!(item) } : {}),
		load: () => state.loadState ?? { feed: { items: state.items, tracked: 1, checkedAt: new Date().toISOString() }, auto: false },
		save: (saved) => void state.saved.push(saved),
		log: (entry) => void state.logged.push(entry),
	};
	return { port, state };
}

test("#871(1): a non-operational CLI without a newer version is not an update; equal and older versions are never planned", async () => {
	const same = QWEN({
		id: "npm:@opencode/cli",
		name: "@opencode/cli",
		installed: "2.7.0",
		latest: "2.7.0",
		updateAvailable: false,
		update: ["npm", "install", "-g", "@opencode/cli@2.7.0", "--allow-scripts=@opencode/cli"],
		capability: { state: "not-operational", reason: "no answer in 60 s", version: "2.7.0", at: "2026-12-29T19:17:06Z" },
	});
	assert.equal(planPodaUpdate(same), null);
	assert.equal(planPodaUpdate({ ...same, updateAvailable: true }), null, "same version is still not an update");
	const older = QWEN({ installed: "2.7.1", latest: "2.7.0", update: ["npm", "install", "-g", "@qwen-code/qwen-code@2.7.0"] });
	assert.equal(planPodaUpdate(older), null);
	assert.equal(planPodaUpdate(QWEN({ installed: "1.2.3", latest: "1.2.3-rc.1", update: ["npm", "install", "-g", "@qwen-code/qwen-code@1.2.3-rc.1"] })), null, "a stable install is not moved to a pre-release");
	assert.equal(planPodaUpdate(QWEN({ installed: "1.2.3", latest: "garbage", update: ["npm", "install", "-g", "@qwen-code/qwen-code@garbage"] })), null, "unreadable is not an update");

	const { port, state } = fakePort([same], { installedVersion: null });
	const updater = new PodaUpdater(port, () => undefined, () => undefined, { ownPid: process.pid });
	assert.equal(updater.pending().length, 0);
	assert.equal(updater.notOperational().length, 1);
	assert.equal(updater.notOperational()[0]!.capability?.version, "2.7.0");
	assert.equal(updater.notOperational()[0]!.capability?.at, "2026-12-29T19:17:06Z");
	assert.match(await updater.request(same.id), /no hay una versión nueva/);
	assert.equal(state.runs.length, 0);
	assert.equal(updater.queued(same.id), false);
});

test("#871(2): SemVer 2.0 comparison in doctor handles v, pre-releases, numeric vs alphanumeric, build and four numbers", () => {
	assert.equal(compareVersions("1.2.3-rc.1", "1.2.3-rc.2"), -1);
	assert.equal(compareVersions("1.2.3-rc.2", "1.2.3"), -1);
	assert.equal(compareVersions("1.2.3-beta", "1.2.3"), -1);
	assert.equal(compareVersions("1.2.3-1", "1.2.3-alpha"), -1, "numeric identifiers sort before alphanumeric");
	assert.equal(compareVersions("1.2.3+build1", "1.2.3+build2"), 0, "build metadata has no effect");
	assert.equal(compareVersions("v1.2.3", "1.2.4"), -1);
	assert.equal(compareVersions("1.2.3", "V1.2.4"), -1);
	assert.equal(compareVersions("2.45.1.1", "2.56.1.2"), -1);
	assert.equal(compareVersions("0.2.1-rc.5", "0.4.0-rc.2"), -1);
	assert.equal(compareVersions("latest", "1.2.3"), null);
	assert.equal(compareVersions("1.2.3", "not-a-version"), null);
	assert.equal(compareVersions("01.2.3", "1.2.3"), null);
});

function previewDeps(dir: string, over: Partial<PreviewDeps> = {}): PreviewDeps {
	const tmp = join(dir, "candidate");
	return {
		platform: process.platform,
		which: (command) => (command === "opencode" ? "/usr/bin/opencode" : null),
		run: () => ({ status: 0, stdout: "Usage: opencode run\n--agent --auto --fork --format --model --session --standalone\nrun", stderr: "" }),
		runIn: () => ({ status: 0, stdout: "", stderr: "" }),
		fetchJson: async () => [],
		makeTempDir: () => tmp,
		removeDir: () => undefined,
		writeText: () => undefined,
		lessonsPath: join(dir, "lessons.jsonl"),
		now: () => new Date("2026-12-30T12:00:00Z"),
		...over,
	};
}

const OPENCODE_ITEM: InventoryItem = {
	id: "npm:@opencode/cli",
	name: "@opencode/cli",
	kind: "cli",
	source: "npm",
	installed: "2.7.0",
	latest: "2.8.0",
	updateAvailable: true,
	usedBy: [],
	update: ["npm", "install", "-g", "@opencode/cli@2.8.0"],
	status: "ok",
	notesUrl: null,
	notes: [],
};

const capReport = (version: string, checks: CapabilityReport["checks"]): CapabilityReport => ({
	harness: "opencode",
	version,
	sha: "sha",
	contract: contractHash("opencode"),
	at: "2026-12-30T00:00:00Z",
	tookMs: 1,
	checks,
});

test("#871(3): preview never calls a candidate that does not start or is another version compatible, and says when there is no local check", async () => {
	const { dir, cleanup } = folder();
	try {
		const cannotStart = await previewUpdate(
			OPENCODE_ITEM,
			previewDeps(dir, { tryCli: async (_h, _c, which) => capReport(which === "candidate" ? "2.8.0" : "2.7.0", [{ id: "start", state: "failed", detail: "did not start" }]) }),
		);
		assert.equal(cannotStart.verdict, "review");
		assert.match(cannotStart.reason, /no arrancó/);

		const wrongVersion = await previewUpdate(
			OPENCODE_ITEM,
			previewDeps(dir, { tryCli: async (_h, _c, which) => capReport(which === "candidate" ? "2.7.0" : "2.7.0", [{ id: "start", state: "ok", detail: "" }]) }),
		);
		assert.equal(wrongVersion.verdict, "review");
		assert.match(wrongVersion.reason, /no la candidata pedida 2\.8\.0/);

		const helpOnly = await previewUpdate(OPENCODE_ITEM, previewDeps(dir));
		assert.equal(helpOnly.verdict, "review", "its help alone proves nothing, and automatic mode installs what is compatible");
		assert.match(helpOnly.reason, /sin comprobación local/);

		const works = await previewUpdate(OPENCODE_ITEM, previewDeps(dir, { tryCli: async () => capReport("2.8.0", [{ id: "start", state: "ok", detail: "" }]) }));
		assert.equal(works.verdict, "compatible");
		assert.match(works.reason, /agente; como orquestador: sin comprobar/);
	} finally {
		cleanup();
	}
});

test("#871(4): the six start-failure classes are structured and saved with counts, exit code and duration; Qwen keeps no raw output", async () => {
	assert.equal(classifyStartFailure({ timedOut: true, exitCode: null, requests: 0, responses: 0 }), "timeout-no-request");
	assert.equal(classifyStartFailure({ timedOut: true, exitCode: null, requests: 1, responses: 0 }), "timeout-with-request");
	assert.equal(classifyStartFailure({ timedOut: false, exitCode: 0, requests: 0, responses: 0 }), "no-request");
	assert.equal(classifyStartFailure({ timedOut: false, exitCode: 0, requests: 1, responses: 1 }), "no-output");
	assert.equal(classifyStartFailure({ timedOut: false, exitCode: 1, requests: 0, responses: 0 }), "process-failed");
	assert.equal(classifyStartFailure({ timedOut: false, exitCode: null, requests: 0, responses: 0 }), "process-failed");
	assert.equal(classifyStartFailure({ timedOut: false, exitCode: 0, requests: 0, responses: 0, readError: "boom" }), "output-unreadable");

	const { dir, cleanup } = folder();
	try {
		const script = join(dir, "fake-qwen.mjs");
		writeFileSync(
			script,
			`console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, uuid: "11111111-2222-4333-8444-555555555501", session_id: "11111111-2222-4333-8444-555555555502", result: "[API Error: Connection error. (cause: fetch failed)]", cwd: ${JSON.stringify(join(dir, "private-user"))} }));\nprocess.exit(0);\n`,
			"utf8",
		);
		let command: string;
		if (process.platform === "win32") {
			command = join(dir, "fake-qwen.cmd");
			writeFileSync(command, `@ECHO off\r\n"%~dp0\\fake-qwen.mjs" %*\r\n`, "utf8");
		} else {
			command = join(dir, "fake-qwen");
			writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
			chmodSync(command, 0o755);
		}
		const report = await checkCliCapabilities("qwen", { command });
		assert.equal(report.diagnosis?.class, "no-request");
		assert.equal(report.diagnosis?.requests, 0);
		assert.equal(report.diagnosis?.responses, 0);
		assert.equal(report.diagnosis?.exitCode, 0);
		assert.ok((report.diagnosis?.tookMs ?? -1) >= 0);
		assert.match(report.checks.find((check) => check.id === "start")!.detail, /código 0; 0 peticiones, 0 respuestas/);
		assert.match(report.checks.find((check) => check.id === "start")!.detail, /fetch failed/);
		const saved = JSON.stringify(report);
		for (const forbidden of ["11111111-2222-4333-8444-555555555501", "11111111-2222-4333-8444-555555555502", "private-user", "{\"type\"", "session_id"]) {
			assert.equal(saved.includes(forbidden), false, `report leaks ${forbidden}`);
		}
		const iduHome = join(dir, "idu");
		saveCapabilityReport(report, iduHome);
		const file = readFileSync(join(iduHome, "cli-capabilities.json"), "utf8");
		assert.equal(file.includes("2bea45de"), false);
		assert.equal(file.includes("private-user"), false);
	} finally {
		cleanup();
	}
});

test("#871(5): old raw reports, lessons, feeds and install logs are sanitized before being shown or saved", async () => {
	const { dir, cleanup } = folder();
	try {
		const uuid = "11111111-2222-4333-8444-555555555501";
		const session = "11111111-2222-4333-8444-555555555502";
		const raw = `code 0: {"type":"result","uuid":"${uuid}","session_id":"${session}","result":"[API Error: Connection (cause: fetch failed)]"} at C:\\Users\\alice\\secret`;
		const report: CapabilityReport = {
			harness: "qwen",
			version: "0.14.5",
			sha: "s",
			contract: contractHash("qwen"),
			at: "2026-12-29T10:00:00Z",
			tookMs: 1,
			checks: [{ id: "start", state: "failed", detail: `it did not finish a task with PODA's flags (${raw})` }],
		};
		const cap = installedCapabilityFrom({ qwen: report }, "qwen", "0.14.5");
		for (const forbidden of [uuid, session, "Users\\alice", "alice", "{\"type\"", "\"type\""]) {
			assert.equal(JSON.stringify(cap).includes(forbidden), false, `capability leaks ${forbidden}`);
		}
		const home = join(dir, "home");
		writeFileSync(join(dir, "cli-capabilities.json"), JSON.stringify({ version: 1, clis: { qwen: report } }), "utf8");
		const loaded = loadCapabilityReports(dir);
		assert.equal(JSON.stringify(loaded).includes(uuid), false, "loading sanitizes old saved reports");

		const lessons = join(dir, "lessons.jsonl");
		writeFileSync(lessons, `${JSON.stringify({ id: "npm:x", from: "1.0.0", to: "1.1.0", verdict: "review", missing: [], notInHelp: [], checked: 0, breaking: [], reason: raw, at: "2026-12-29T00:00:00Z" })}\n`, "utf8");
		const read = readLessons(lessons);
		assert.equal(JSON.stringify(read).includes(uuid), false, "old lessons are shown sanitized");
		assert.equal(JSON.stringify(read).includes(session), false);
		assert.equal(read[0]!.reason.includes("Users\\alice"), false);

		const feed = podaUpdateItems([{ id: "npm:x", name: "x", installed: "1.0.0", latest: "1.1.0", updateAvailable: true, capability: { state: "not-operational", reason: raw } }]);
		assert.equal(JSON.stringify(feed).includes(uuid), false, "old feed reasons are shown sanitized");
		assert.equal(feed[0]!.capability!.reason.includes("Users\\alice"), false);

		const { port, state } = fakePort([QWEN()]);
		const updater = new PodaUpdater(port, () => undefined, () => undefined, { ownPid: process.pid });
		state.installResult = { ok: false, output: `npm error\n${raw}` };
		await updater.request(QWEN().id);
		const logged = JSON.stringify(state.logged);
		assert.equal(logged.includes(uuid), false);
		assert.equal(logged.includes("session_id"), false);
		assert.equal(logged.includes("Users\\alice"), false);
		assert.equal(JSON.stringify(updater.state(QWEN().id)).includes(uuid), false);

		const preview = await previewUpdate(OPENCODE_ITEM, previewDeps(dir, { runIn: () => ({ status: 1, stdout: "", stderr: raw }) }));
		assert.equal(JSON.stringify(preview).includes(uuid), false);
		assert.equal(preview.reason.includes("Users\\alice"), false);
		assert.equal(sanitizeCliReason(raw).includes(uuid), false);
		// Old reports cut the text at 240 characters: the block never closes. Inside JSON the backslashes of a path are double.
		assert.equal(sanitizeCliReason('code 0: {"type":"result","session_id":"abc","result":"[API Error: Conn'), "code 0: [detalle omitido]");
		assert.equal(sanitizeCliReason("at C:\\\\Users\\\\alice\\\\x").includes("alice"), false);
	} finally {
		cleanup();
	}
});

test("#871(6): a saved verdict only counts with matching version, binary sha and contract; blocking checks stop works; timeouts are doubtful with a date", () => {
	const checksOk = [{ id: "start" as const, state: "ok" as const, detail: "" }];
	const report: CapabilityReport = {
		harness: "opencode",
		version: "2.7.0",
		sha: "current-sha",
		contract: contractHash("opencode"),
		at: "2026-12-30T08:00:00Z",
		tookMs: 1,
		checks: checksOk,
	};
	const current = { cliBinarySha256: "current-sha", cliVersion: "2.7.0" };
	assert.equal(installedCapabilityFrom({ opencode: report }, "opencode", "2.7.0", current).state, "works");
	assert.equal(installedCapabilityFrom({ opencode: report }, "opencode", "2.7.1", current).state, "not-checked");
	assert.equal(installedCapabilityFrom({ opencode: report }, "opencode", "2.7.0", { cliBinarySha256: "other-sha", cliVersion: "2.7.0" }).state, "not-checked");
	assert.equal(installedCapabilityFrom({ opencode: { ...report, contract: "old-contract" } }, "opencode", "2.7.0", current).state, "not-checked");

	for (const id of ["isolation", "readonly"] as const) {
		const blocked: CapabilityReport = { ...report, checks: [...checksOk, { id, state: "failed", detail: `${id} failed` }] };
		const cap = installedCapabilityFrom({ opencode: blocked }, "opencode", "2.7.0", current);
		assert.equal(cap.state, "not-operational", `${id} failure must not be works`);
		assert.match(cap.reason, new RegExp(id));
	}

	const timedOut: CapabilityReport = {
		...report,
		checks: [{ id: "start", state: "failed", detail: "it did not finish a task with PODA's flags (no answer in 60 s; 0 requests, 0 responses)" }],
		diagnosis: { class: "timeout-no-request", requests: 0, responses: 0, exitCode: null, tookMs: 60_000 },
	};
	const doubtful = installedCapabilityFrom({ opencode: timedOut }, "opencode", "2.7.0", current);
	assert.equal(doubtful.state, "not-operational");
	assert.equal(doubtful.doubtful, true);
	assert.match(doubtful.reason, /dudoso/);
	assert.match(doubtful.reason, /2026-12-30T08:00:00Z/);

	const noCheck = installedCapabilityFrom({ commandcode: report }, "commandcode", "1.0.0");
	assert.deepEqual([noCheck.state, noCheck.reason], ["not-checked", "sin comprobación local"]);

	const home = join(mkdtempSync(join(tmpdir(), "poda-updater-871-home-")), "idu");
	try {
		saveCapabilityReport(report, home);
		assert.equal(installedCapabilityFor("opencode", "2.7.0", home, current).state, "works");
		assert.equal(installedCapabilityFor("opencode", "2.7.0", home, { cliBinarySha256: "changed", cliVersion: "2.7.0" }).state, "not-checked");
	} finally {
		rmSync(join(home, ".."), { recursive: true, force: true, maxRetries: 3 });
	}
});

test("#871(7): after install the real version and a fresh check decide applied; the attempt survives a restart and shows the rollback command", async () => {
	const upgraded = QWEN({ installed: "0.30.6", latest: "0.30.6", updateAvailable: false });
	const { port, state } = fakePort([QWEN()], {
		afterInstall: () => [upgraded],
		installedVersion: async () => "0.30.6",
		recheck: async () => ({ state: "works", reason: "" }),
	});
	const events: string[] = [];
	const updater = new PodaUpdater(port, (text) => void events.push(text), () => undefined, { ownPid: process.pid });
	await updater.request(QWEN().id);
	assert.equal(updater.state(QWEN().id)!.kind, "applied");
	assert.match(events.join("\n"), /quedó en 0\.30\.6/);
	assert.match(events.join("\n"), /Para volver a 0\.14\.5: npm install -g @qwen-code\/qwen-code@0\.14\.5/);
	const attempt = updater.lastAttempt(QWEN().id)!;
	assert.deepEqual([attempt.from, attempt.to, attempt.result], ["0.14.5", "0.30.6", "applied"]);
	assert.equal(attempt.rollback, "npm install -g @qwen-code/qwen-code@0.14.5");
	assert.ok(attempt.at);
	assert.ok(state.saved.some((saved) => Array.isArray(saved.attempts) && saved.attempts.length === 1));

	const restarted = new PodaUpdater(
		fakePort([upgraded], { loadState: { feed: { items: [upgraded], tracked: 1, checkedAt: new Date().toISOString() }, auto: false, attempts: [attempt] } }).port,
		() => undefined,
		() => undefined,
		{ ownPid: process.pid },
	);
	assert.deepEqual(restarted.state(QWEN().id), { kind: "applied", version: "0.30.6" });
	assert.equal(restarted.lastAttempt(QWEN().id)?.rollback, attempt.rollback);

	const broken = fakePort([QWEN()], {
		afterInstall: () => [upgraded],
		installedVersion: async () => "0.30.6",
		recheck: async () => ({ state: "not-operational", reason: "it did not finish a task with PODA's flags (code 0)" }),
	});
	const failedUpdater = new PodaUpdater(broken.port, () => undefined, () => undefined, { ownPid: process.pid });
	await failedUpdater.request(QWEN().id);
	const failedState = failedUpdater.state(QWEN().id)!;
	assert.equal(failedState.kind, "failed");
	assert.match(podaUpdateStateText(failedState), /subió a 0\.30\.6, pero la comprobación falló/);
	assert.match(podaUpdateStateText(failedState), /volver a 0\.14\.5: npm install/);
	assert.equal(failedUpdater.pending().length, 0, "old feed was refreshed to current");

	assert.equal(
		podaUpdateRollbackCommand(
			{ ...QWEN(), id: "winget:Git.Git", name: "Git", source: "winget", installed: "2.45.1", latest: "2.56.1.2", update: ["winget", "upgrade", "--id", "Git.Git", "--exact"] },
			{ kind: "winget", args: ["upgrade", "--id", "Git.Git", "--exact"] },
			"2.45.1",
		),
		"winget install --id Git.Git --version 2.45.1 --exact --silent --accept-package-agreements --accept-source-agreements --disable-interactivity",
	);

	const { dir, cleanup } = folder();
	try {
		const real = idupiUpdatesPort(join(dir, "state"));
		const feed: PodaUpdateFeed = { items: [upgraded], tracked: 1, checkedAt: new Date().toISOString() };
		real.save({ feed, auto: false, attempts: [attempt] });
		const loaded = real.load();
		assert.deepEqual(loaded.attempts?.map((entry) => [entry.from, entry.to, entry.result, entry.rollback]), [["0.14.5", "0.30.6", "applied", attempt.rollback]]);
		real.log({ ...attempt, summary: `leak 11111111-2222-4333-8444-555555555501 at C:\\Users\\alice\\x` });
		const log = readFileSync(join(dir, "state", "updates-log.jsonl"), "utf8");
		assert.equal(log.includes("11111111-2222-4333-8444-555555555501"), false);
		assert.equal(log.includes("alice"), false);

		const iduHome = join(dir, "home");
		saveCapabilityReport(capReport("2.8.0", [{ id: "start", state: "ok", detail: "" }]), iduHome);
		assert.ok(loadCapabilityReports(iduHome).opencode);
		invalidateCapabilityReport("opencode", iduHome);
		assert.equal(loadCapabilityReports(iduHome).opencode, undefined);
	} finally {
		cleanup();
	}
});

function inventoryDeps(over: Partial<InventoryDeps> = {}): InventoryDeps {
	const files: Record<string, string> = {
		"/npm/command-code/package.json": JSON.stringify({ name: "command-code", bin: { cmdc: "bin.js" } }),
		"/npm/pi-lens/package.json": JSON.stringify({ name: "pi-lens", bin: "bin.js" }),
	};
	const wingetList = (args: string[]) => {
		if (args[0] !== "list") return { status: 1, stdout: "", stderr: "" };
		const scope = args.includes("machine") ? "machine" : "user";
		const id = args[args.indexOf("--id") + 1];
		if (scope === "machine" && id === "Git.Git") return { status: 0, stdout: `Name Id Version Available\nGit ${id} 2.45.1 2.56.1.2\n`, stderr: "" };
		if (scope === "user" && id === "GitHub.cli") return { status: 0, stdout: `Name Id Version Available\nGitHub CLI ${id} 2.40.0 2.45.0\n`, stderr: "" };
		return { status: 1, stdout: "", stderr: "" };
	};
	return {
		home: "/home/u",
		platform: "win32",
		readText: (path) => files[path.replace(/\\/g, "/")] ?? null,
		exists: () => false,
		which: (command) => (command === "winget" ? "/usr/bin/winget" : "/usr/bin/" + command),
		run: (command, args) => {
			const key = [command, ...args].join(" ");
			if (key === "npm ls -g --json --depth=0") return { status: 0, stdout: JSON.stringify({ dependencies: { "command-code": { version: "1.0.0" } } }), stderr: "" };
			if (key === "npm outdated -g --json") return { status: 1, stdout: "{}", stderr: "" };
			if (key === "npm root -g") return { status: 0, stdout: "/npm\n", stderr: "" };
			if (command === "winget" && args[0] === "upgrade") {
				return {
					status: 0,
					stdout: [
						"Nombre                       Id                      Versión     Disponible  Origen",
						"--------------------------------------------------------------------------------------",
						"Git                          Git.Git                 2.45.1      2.56.1.2    winget",
						"GitHub CLI                   GitHub.cli              2.40.0      2.45.0      winget",
						"",
					].join("\n"),
					stderr: "",
				};
			}
			if (command === "winget") return wingetList(args);
			return { status: 1, stdout: "", stderr: "" };
		},
		fetchJson: async () => null,
		doctor: async () => [],
		wingetWatch: [],
		...over,
	};
}

test("#871(7): an installer that fails half way says which version was left and how to go back", async () => {
	const after = async (left: string | null) => {
		const { port } = fakePort([QWEN()], { installResult: { ok: false, output: "EPERM" }, installedVersion: async () => left });
		const updater = new PodaUpdater(port, () => undefined, () => undefined, { ownPid: process.pid });
		await updater.request(QWEN().id);
		return { text: podaUpdateStateText(updater.state(QWEN().id)), rollback: updater.lastAttempt(QWEN().id)?.rollback };
	};
	assert.deepEqual(await after("0.14.5"), { text: "falló: EPERM; sigue en 0.14.5", rollback: null });
	const back = "npm install -g @qwen-code/qwen-code@0.14.5";
	assert.deepEqual(await after(null), { text: `falló: EPERM; no pude leer qué versión quedó; para volver a 0.14.5: ${back}`, rollback: back });
});

test("#871(7): the version that is there when it installs counts, not the one of an old list", async () => {
	const attempt = async (versionBefore: string | null) => {
		const { port, state } = fakePort([QWEN()], { versionBefore, installedVersion: async () => "0.30.6" });
		const updater = new PodaUpdater(port, () => undefined, () => undefined, { ownPid: process.pid });
		await updater.request(QWEN().id);
		return { runs: state.runs.length, text: podaUpdateStateText(updater.state(QWEN().id)!), attempt: updater.lastAttempt(QWEN().id) };
	};
	for (const newer of ["9.0.0", QWEN().latest!]) {
		const done = await attempt(newer);
		assert.equal(done.runs, 0, `never back from ${newer}`);
		assert.ok(done.text.includes(`ahora está en ${newer}`), done.text);
	}
	const unread = await attempt(null);
	assert.equal(unread.runs, 0);
	assert.match(unread.text, /no pude leer/);
	const between = await attempt("0.20.0");
	assert.equal(between.runs, 1);
	assert.equal(between.attempt?.from, "0.20.0", "the way back is to what was there");
});

test("#871(7): a program that fails does not say its version; npm says the one it installed", async () => {
	const { dir, cleanup } = folder();
	try {
		const said = (rootOk: boolean) => async (_command: string, args: readonly string[]) =>
			args.includes("--version") ? { ok: false, stdout: "", stderr: "Requires library 1.2.3" } : { ok: rootOk, stdout: `${dir}\n`, stderr: "" };
		assert.equal(await installedVersionOf(QWEN(), said(true)), null, "npm does not have it");
		mkdirSync(join(dir, "@qwen-code", "qwen-code"), { recursive: true });
		writeFileSync(join(dir, "@qwen-code", "qwen-code", "package.json"), JSON.stringify({ version: "3.0.0" }));
		assert.equal(await installedVersionOf(QWEN(), said(true)), "3.0.0");
		assert.equal(await installedVersionOf(QWEN(), said(false)), null);
		// Another copy in the PATH says another version: what the installer would replace is the one of its own npm.
		const asked: string[] = [];
		const otherCopy = async (command: string, args: readonly string[]) => {
			asked.push(command);
			return args.includes("--version") ? { ok: true, stdout: "1.0.0", stderr: "" } : { ok: true, stdout: `${dir}\n`, stderr: "" };
		};
		assert.equal(await installedVersionOf(QWEN(), otherCopy), "3.0.0", "an older copy in the PATH never opens the way to a downgrade");
		assert.deepEqual(asked, [process.execPath], "it is asked to the npm of this Node, not to the one of the PATH");
	} finally {
		cleanup();
	}
});

test("#871: a winget app without its own command takes the freshly listed version, never the wanted one, and refuses an unread own command", async () => {
	const wingetTail = ["--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"];
	const wingetNoCommand: PodaUpdateItem = { ...QWEN(), id: "winget:BlenderFoundation.Blender", name: "Blender", source: "winget", installed: "4.0.0", latest: "4.1.0", update: ["winget", "upgrade", "--id", "BlenderFoundation.Blender", ...wingetTail] };
	const missingFresh = fakePort([wingetNoCommand], { afterInstall: () => [] });
	const missingUpdater = new PodaUpdater(missingFresh.port, () => undefined, () => undefined, { ownPid: process.pid });
	await missingUpdater.request(wingetNoCommand.id);
	assert.equal(missingFresh.state.runs.length, 1);
	assert.equal(missingUpdater.state(wingetNoCommand.id)?.kind, "failed", "without the fresh version it is unknown, not the wanted version");

	const fresh = fakePort([wingetNoCommand], { afterInstall: (items) => items.map((item) => ({ ...item, installed: "4.1.0" })), installedVersion: async () => null });
	const freshUpdater = new PodaUpdater(fresh.port, () => undefined, () => undefined, { ownPid: process.pid });
	await freshUpdater.request(wingetNoCommand.id);
	assert.equal(freshUpdater.state(wingetNoCommand.id)?.kind, "applied");
	assert.equal(freshUpdater.lastAttempt(wingetNoCommand.id)?.to, "4.1.0");

	const withCommand: PodaUpdateItem = { ...wingetNoCommand, id: "winget:Git.Git", name: "Git", update: ["winget", "upgrade", "--id", "Git.Git", ...wingetTail] };
	const unread = fakePort([withCommand], { installedVersion: async () => null, versionBefore: null });
	const unreadUpdater = new PodaUpdater(unread.port, () => undefined, () => undefined, { ownPid: process.pid });
	await unreadUpdater.request(withCommand.id);
	assert.equal(unread.state.runs.length, 0, "an own command that existed but could not be read is not installed over");
	assert.match(podaUpdateStateText(unreadUpdater.state(withCommand.id)!), /no pude leer/);
});

test("#871: the list that PODA reads keeps what is current, so an app without its own command that was updated is applied", async () => {
	const { dir, cleanup } = folder();
	try {
		const tail = ["--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"];
		let blender: PodaUpdateItem = QWEN({ id: "winget:BlenderFoundation.Blender", name: "Blender", source: "winget", installed: "4.0.0", latest: "4.1.0", update: ["winget", "upgrade", "--id", "BlenderFoundation.Blender", ...tail] });
		// As idu-pi does: without --all, only what has something to do is listed.
		const real = idupiUpdatesPort(dir, async (args) => {
			const items = [blender].filter((item) => args.includes("--all") || item.updateAvailable === true);
			return { ok: true, stdout: JSON.stringify({ items, tracked: 1 }), stderr: "" };
		});
		const { port } = fakePort([blender], { installedVersion: async () => null, versionBefore: null });
		const run = async () => {
			blender = { ...blender, installed: "4.1.0", updateAvailable: false, update: null };
			return { ok: true, output: "" };
		};
		const updater = new PodaUpdater({ ...port, check: real.check, run }, () => undefined, () => undefined, { ownPid: process.pid });
		await updater.request(blender.id);
		assert.deepEqual(updater.state(blender.id), { kind: "applied", version: "4.1.0" });
		assert.equal(updater.pending().length, 0, "what is current is not offered");
	} finally {
		cleanup();
	}
});

test("#871(7): a notice of a new version is not the installed one", async () => {
	const git: PodaUpdateItem = { ...QWEN(), id: "winget:Git.Git", name: "Git" };
	const says = (stdout: string, stderr = "") => async () => ({ ok: true, stdout, stderr });
	assert.equal(await installedVersionOf(git, says("git version 2.56.1.windows.2\n")), "2.56.1");
	assert.equal(await installedVersionOf(git, says("gh version 2.108.0 (2026-12-10)\nhttps://github.com/cli/cli/releases/tag/v2.108.0\n")), "2.108.0");
	assert.equal(await installedVersionOf(git, says("2.1.0\n", "New version 2.2.0 available")), "2.1.0");
	assert.equal(await installedVersionOf(git, says("New version 2.2.0 available\n2.1.0\n")), null, "two versions: nobody knows which one is installed");
	assert.equal(await installedVersionOf(git, says("ready\n", "New version 2.2.0 available")), null);
});

test("#871(4): a CLI whose answer cannot be read is not operational, and its candidate is never compatible", async () => {
	const checks = [{ id: "start" as const, state: "ok" as const, detail: "" }, { id: "answer" as const, state: "failed" as const, detail: "its final answer is not where PODA reads it" }];
	const report = (version: string): CapabilityReport => ({ harness: "opencode", version, sha: "s", contract: contractHash("opencode"), at: "2026-12-30T08:00:00Z", tookMs: 1, checks });
	assert.equal(installedCapabilityFrom({ opencode: report("2.7.0") }, "opencode", "2.7.0", { cliBinarySha256: "s", cliVersion: "2.7.0" }).state, "not-operational");
	const { dir, cleanup } = folder();
	try {
		const preview = await previewUpdate(OPENCODE_ITEM, previewDeps(dir, { tryCli: async () => report(OPENCODE_ITEM.latest!) }));
		assert.equal(preview.verdict, "review");
		assert.match(preview.reason, /answer/);
	} finally {
		cleanup();
	}
});

test("#871(5): the text of an installer never leaves as it came", () => {
	const raw = "installer failed\n--session-id ses_ABC123 C:\\Users\\Ana Perez\\private\\notes.txt";
	assert.equal(summarizeErrorOutput(raw, "el instalador falló"), "el instalador falló");
	assert.equal(summarizeErrorOutput(`npm error code ETARGET\n${raw}`), "ETARGET");
	const clean = sanitizeCliReason(raw);
	for (const hidden of ["ses_ABC123", "Ana", "Perez", "private"]) assert.equal(clean.includes(hidden), false, `${hidden}: ${clean}`);
});

test("#871(8): an app whose version winget does not know is not an update", async () => {
	const base = inventoryDeps();
	const run: typeof base.run = (command, args) => {
		const done = base.run(command, args);
		return command === "winget" && args[0] === "upgrade" ? { ...done, stdout: done.stdout.replace("2.45.1 ", "Unknown") } : done;
	};
	const items = await collectInventory({ ...base, run }, { offline: true });
	const git = items.find((item) => item.id === "winget:Git.Git")!;
	assert.deepEqual([git.installed, git.updateAvailable], ["Unknown", null]);
	assert.equal(items.find((item) => item.id === "winget:GitHub.cli")!.updateAvailable, true);
});

test("#871(1): a stable install is never taken to a prerelease", () => {
	const beta = QWEN({ latest: "0.31.0-beta.1", update: ["npm", "install", "-g", "@qwen-code/qwen-code@0.31.0-beta.1"] });
	assert.equal(planPodaUpdate(beta), null);
	assert.ok(planPodaUpdate({ ...beta, installed: "0.31.0-alpha.1" }));
});

test("#871(8): machine-scope winget updates say they need an administrator before queueing, and winget finishing without a version change is not applied", async () => {
	const items = await collectInventory(inventoryDeps(), { offline: true });
	const git = items.find((item) => item.id === "winget:Git.Git")!;
	const gh = items.find((item) => item.id === "winget:GitHub.cli")!;
	assert.equal(git.requiresAdmin, true);
	assert.match(git.notes.join(" "), /administrador/);
	assert.equal(gh.requiresAdmin, undefined, "user scope does not need elevation");
	const commandCode = items.find((item) => item.id === "npm:command-code")!;
	assert.deepEqual(commandCode.capability, { state: "not-checked", reason: "sin comprobación local" });
	assert.match(formatInventory(items, { all: true }), /sin comprobación local/);

	const wingetItem: PodaUpdateItem = {
		...git,
		kind: "app",
		source: "winget",
		installed: "2.45.1",
		latest: "2.56.1.2",
		updateAvailable: true,
		update: ["winget", "upgrade", "--id", "Git.Git", "--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"],
		notesUrl: null,
	};
	const { port, state } = fakePort([wingetItem], { installedVersion: async () => "2.45.1" });
	const updater = new PodaUpdater(port, () => undefined, () => undefined, { ownPid: process.pid });
	assert.match(await updater.request(wingetItem.id), /necesita administrador/);
	assert.equal(state.runs.length, 0);
	assert.equal(updater.queued(wingetItem.id), false);

	const { port: port2, state: state2 } = fakePort([{ ...wingetItem, requiresAdmin: undefined }], { installedVersion: async () => "2.45.1" });
	const withoutAdmin = new PodaUpdater(port2, () => undefined, () => undefined, { ownPid: process.pid });
	await withoutAdmin.request(wingetItem.id);
	assert.equal(state2.runs.length, 1);
	const after = withoutAdmin.state(wingetItem.id)!;
	assert.equal(after.kind, "failed");
	assert.match(podaUpdateStateText(after), /sigue en 2\.45\.1/);
	assert.equal(withoutAdmin.lastAttempt(wingetItem.id)?.result, "failed");
});

test("#871(9): compatible always names the agent check and leaves the orchestrator unchecked; CLIs without local check say so", () => {
	const text = podaUpdateStateText({ kind: "verdict", verdict: "compatible", reason: "ok" });
	assert.match(text, /compatible como agente/);
	assert.match(text, /como orquestador: sin comprobar/);

	const home = join(mkdtempSync(join(tmpdir(), "poda-updater-871-cap-")), "idu");
	try {
		saveCapabilityReport(
			{
				harness: "pi",
				version: "1.11.0",
				sha: "s",
				contract: contractHash("pi"),
				at: "2026-12-30T00:00:00Z",
				tookMs: 1,
				checks: [{ id: "start", state: "ok", detail: "" }],
			},
			home,
		);
		const loaded = loadCapabilityReports(home);
		assert.equal(Boolean(loaded.pi), true);
		const cap = installedCapabilityFrom(loaded, "pi", "1.11.0", { cliBinarySha256: "s", cliVersion: "1.11.0" });
		assert.equal(cap.state, "works");
	} finally {
		rmSync(join(home, ".."), { recursive: true, force: true, maxRetries: 3 });
	}
	for (const cli of ["commandcode", "mcode", "antigravity", "kimi"]) {
		assert.deepEqual(installedCapabilityFrom({}, cli, "1.0.0"), { state: "not-checked", reason: "sin comprobación local" }, cli);
	}
	assert.equal(existsSync(join(tmpdir(), "never-created-poda-file")), false);
});
