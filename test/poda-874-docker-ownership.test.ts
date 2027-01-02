import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { IDU_HOME } from "../src/config-defaults.js";
import {
	HOME_LABEL,
	LAB_LABEL,
	labHomeId,
	listLabs,
	registerLabRun,
	releaseLabRun,
	removeLab,
	runDocker,
	sweepDeadLabs,
	type Docker,
} from "../src/lab.js";
import {
	createPodaOwnedContainer,
	inspectPodaOwnedContainer,
	removePodaOwnedContainer,
} from "../src/poda/p07-5-docker-ownership.js";
import { PodaDockerPiExecutor } from "../src/poda/p07-5-docker-pi-executor.js";
import { buildPodaV01DemoMission } from "../src/poda/p07-5-mission-fixtures.js";
import { runPodaV01Mission } from "../src/poda/p07-5-mission-runtime.js";
import { startPodaOperationalBroker } from "../src/poda/p07-5-operational-broker.js";

const runsRoot = join(IDU_HOME, "poda", "lab-runs");
const runIdPath = (runId: string): string => join(runsRoot, runId.replace(/[^a-zA-Z0-9._-]/g, "_"));
const unique = (name: string): string => `poda-874-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function link(target: string, path: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

async function waitFor(path: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path) && Date.now() < deadline) await sleep(50);
	assert.equal(existsSync(path), true, `timed out waiting for ${path}`);
}

function listingDocker(runIds: readonly string[], removed: string[] = []) {
	return async (args: string[]) => {
		if (args[0] === "ps" && args.includes("-a") && args.some((arg) => arg.startsWith(`label=${HOME_LABEL}=`))) {
			return { code: 0, out: `${runIds.join("\n")}\n` };
		}
		if (args[0] === "network" && args[1] === "ls" && !args.includes("-q")) return { code: 0, out: "" };
		if (args[0] === "ps" && args.includes("-aq")) {
			const label = args.find((arg) => arg.startsWith(`label=${LAB_LABEL}=`));
			const runId = label?.slice(`label=${LAB_LABEL}=`.length) ?? "";
			return { code: 0, out: runIds.includes(runId) ? `${runId}-container\n` : "" };
		}
		if (args[0] === "network" && args[1] === "ls" && args.includes("-q")) return { code: 0, out: "" };
		if (args[0] === "rm") {
			removed.push(...args.slice(1));
			return { code: 0, out: args.slice(1).join("\n") };
		}
		return { code: 0, out: "" };
	};
}

test("removeLab filters by installation as well as run id: another installation with the same run id survives", async () => {
	const runId = unique("homes");
	const otherHome = createHash("sha256").update(resolve(join(IDU_HOME, "other-installation")).toLowerCase()).digest("hex").slice(0, 12);
	const objects = [
		{ id: "mine", labels: new Set([`${LAB_LABEL}=${runId}`, `${HOME_LABEL}=${labHomeId()}`]) },
		{ id: "theirs", labels: new Set([`${LAB_LABEL}=${runId}`, `${HOME_LABEL}=${otherHome}`]) },
	];
	const deleted: string[] = [];
	const docker = async (args: string[]) => {
		const filters = args
			.map((arg, index) => (arg === "--filter" ? args[index + 1] : null))
			.filter((value): value is string => typeof value === "string" && value.startsWith("label="))
			.map((value) => value.slice("label=".length));
		const matching = objects.filter((object) => filters.every((filter) => object.labels.has(filter))).map((object) => object.id);
		if (args[0] === "ps" && args.includes("-aq")) return { code: 0, out: matching.join("\n") };
		if (args[0] === "network" && args[1] === "ls" && args.includes("-q")) return { code: 0, out: "" };
		if (args[0] === "rm") {
			deleted.push(...args.slice(1).filter((arg) => !arg.startsWith("-")));
			return { code: 0, out: "" };
		}
		return { code: 0, out: "" };
	};
	await removeLab(runId, docker);
	assert.deepEqual(deleted, ["mine"]);
	assert.equal(objects.some((object) => object.id === "theirs"), true);
	const failedQuery = async (args: string[]) => ({ code: args[0] === "ps" ? 2 : 0, out: "daemon unavailable" });
	await assert.rejects(() => removeLab(runId, failedQuery), /No pude listar los contenedores/);
});

test("two processes with the same run id keep separate leases: the live one survives a sweep until it is gone", async () => {
	const runId = unique("owners");
	const root = mkdtempSync(join(tmpdir(), "poda-owners-"));
	const labUrl = pathToFileURL(join(process.cwd(), "dist", "src", "lab.js")).href;
	let live: ReturnType<typeof spawn> | null = null;
	try {
		const liveScript = `
import { registerLabRun } from ${JSON.stringify(labUrl)};
import { writeFileSync } from "node:fs";
registerLabRun(${JSON.stringify(runId)});
writeFileSync(${JSON.stringify(join(root, "live.ready"))}, "1");
setInterval(() => {}, 1000);
`;
		live = spawn(process.execPath, ["--input-type=module", "-e", liveScript], { cwd: process.cwd(), stdio: "ignore" });
		await waitFor(join(root, "live.ready"));
		// A second process with the same run id that ends without releasing its lease.
		const deadScript = `
import { registerLabRun } from ${JSON.stringify(labUrl)};
registerLabRun(${JSON.stringify(runId)});
`;
		const dead = spawn(process.execPath, ["--input-type=module", "-e", deadScript], { cwd: process.cwd(), stdio: "ignore" });
		await new Promise<void>((done) => dead.once("exit", () => done()));
		const removed: string[] = [];
		const docker = listingDocker([runId], removed);
		assert.deepEqual(await listLabs(docker), [{ runId, active: true }]);
		assert.deepEqual(await sweepDeadLabs(docker), []);
		assert.equal(removed.length, 0, "a live owner of the same run id keeps the lab");
		const exited = new Promise<void>((done) => live!.once("exit", () => done()));
		live.kill("SIGKILL");
		await exited;
		live = null;
		assert.deepEqual(await listLabs(docker), [{ runId, active: false }]);
		assert.deepEqual(await sweepDeadLabs(docker), [runId]);
		assert.ok(removed.includes(`${runId}-container`));
	} finally {
		if (live && live.exitCode === null) {
			const exited = new Promise<void>((done) => live!.once("exit", () => done()));
			live.kill("SIGKILL");
			await exited;
		}
		rmSync(runIdPath(runId), { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

test("empty or corrupt leases, empty pids, and a reused pid never count as proof of death", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-leases-"));
	const ids = ["empty", "corrupt", "pids", "reused", "finished"].map(unique);
	try {
		const docker = listingDocker(ids);
		// Empty lease file.
		mkdirSync(runIdPath(ids[0]!), { recursive: true });
		writeFileSync(join(runIdPath(ids[0]!), "owner.json"), "");
		// Corrupt JSON lease.
		mkdirSync(runIdPath(ids[1]!), { recursive: true });
		writeFileSync(join(runIdPath(ids[1]!), "owner.json"), "{ not json");
		// Valid JSON with no pids.
		mkdirSync(runIdPath(ids[2]!), { recursive: true });
		writeFileSync(join(runIdPath(ids[2]!), "owner.json"), JSON.stringify({ homeId: labHomeId(), pids: [] }));
		// A live pid whose actual start is not the recorded one: the old owner died and the pid was reused.
		mkdirSync(runIdPath(ids[3]!), { recursive: true });
		writeFileSync(
			join(runIdPath(ids[3]!), "owner.json"),
			JSON.stringify({ homeId: labHomeId(), pids: [{ pid: process.pid, startedAt: new Date(0).toISOString() }] }),
		);
		// A finished session record cannot override this process's live lease.
		registerLabRun(ids[4]!);
		mkdirSync(join(IDU_HOME, "sessions"), { recursive: true });
		writeFileSync(join(IDU_HOME, "sessions", `${ids[4]}.json`), JSON.stringify({ status: "completed", runnerPid: process.pid }));
		const labs = await listLabs(docker);
		for (const id of [ids[0]!, ids[1]!, ids[2]!, ids[4]!]) {
			assert.equal(labs.find((lab) => lab.runId === id)?.active, true, `${id} must be kept`);
		}
		assert.equal(labs.find((lab) => lab.runId === ids[3]!)?.active, false, "a reused pid is not the old owner");
		// Corrupt session record with no lease keeps the lab too.
		const corruptSession = unique("session");
		mkdirSync(join(IDU_HOME, "sessions"), { recursive: true });
		writeFileSync(join(IDU_HOME, "sessions", `${corruptSession}.json`), "");
		const labs2 = await listLabs(listingDocker([corruptSession]));
		assert.deepEqual(labs2, [{ runId: corruptSession, active: true }]);
		releaseLabRun(ids[4]!);
		rmSync(join(IDU_HOME, "sessions", `${ids[4]}.json`), { force: true });
		rmSync(join(IDU_HOME, "sessions", `${corruptSession}.json`), { force: true });
	} finally {
		for (const id of ids) rmSync(runIdPath(id), { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

test("a lease from another installation is doubtful ownership and keeps the lab and its containers", async () => {
	const runId = unique("foreign-lease");
	const otherHome = createHash("sha256").update(resolve(join(IDU_HOME, "other-installation"))).digest("hex").slice(0, 12);
	try {
		const exited = await new Promise<number>((resolve) => {
			const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
			child.once("exit", () => resolve(child.pid!));
		});
		mkdirSync(runIdPath(runId), { recursive: true });
		const other = createHash("sha256").update(resolve(join(IDU_HOME, "other-installation"))).digest("hex").slice(0, 12);
		writeFileSync(
			join(runIdPath(runId), "foreign.json"),
			JSON.stringify({ homeId: other, pids: [{ pid: exited, startedAt: new Date().toISOString() }] }),
		);
		assert.notEqual(otherHome, "");
		const removed: string[] = [];
		const docker = listingDocker([runId], removed);
		assert.deepEqual(await listLabs(docker), [{ runId, active: true }]);
		assert.deepEqual(await sweepDeadLabs(docker), []);
		assert.deepEqual(removed, [], "a lease from another installation is not proof of death: nothing is deleted");
	} finally {
		rmSync(runIdPath(runId), { recursive: true, force: true });
	}
});

test("a late create answer after stop timed out is removed by its id, never started and never given credentials", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-late-create-"));
	const imageId = `sha256:${"a".repeat(64)}`;
	const lateContainerId = "1".repeat(64);
	let runId = "";
	try {
		const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		let created = false;
		let started = false;
		let removed = false;
		let netRemoved = false;
		const rmIds: string[] = [];
		const docker = async (args: string[]) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "network" && args[1] === "create") return { code: 0, out: "net-id" };
			if (args[0] === "create") {
				await sleep(700);
				created = true;
				return { code: 0, out: lateContainerId };
			}
			if (args[0] === "start") {
				started = true;
				return { code: 0, out: "" };
			}
			if (args[0] === "logs") return { code: 0, out: "PODA_BROKER_READY\n" };
			if (args[0] === "ps" && args.includes("-aq")) {
				return { code: 0, out: created && !removed ? `${lateContainerId}\n` : "" };
			}
			if (args[0] === "network" && args[1] === "ls") {
				return { code: 0, out: netRemoved ? "" : "net-id\n" };
			}
			if (args[0] === "rm") {
				rmIds.push(args.at(-1) ?? "");
				if (args.includes(lateContainerId)) removed = true;
				return { code: 0, out: `${lateContainerId}\n` };
			}
			if (args[0] === "network" && args[1] === "rm") {
				netRemoved = true;
				return { code: 0, out: "net-id\n" };
			}
			if (args[0] === "inspect") return { code: 1, out: "No such object" };
			return { code: 0, out: "" };
		};
		const broker = await startPodaOperationalBroker({
			missionId: "late-create",
			sessionId: "late-create-session",
			executionId: "late-create-exec",
			expectedModel: "fake",
			workerToken: "late-create-worker-token-0123456789",
			tokenExpiresAtEpochMs: Date.now() + 60_000,
			deadlineEpochMs: Date.now() + 60_000,
			budget: { maxGrossTokens: 1000, maxNewTokens: 1000 },
			requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 4 },
			script: [],
			upstreamMode: "fake_script",
			missionDir: join(root, "mission"),
			isolation: "docker",
			docker,
			closeTimeoutMs: 150,
		});
		runId = broker.runId;
		const starting = broker.start();
		void starting.catch(() => undefined);
		await sleep(40);
		const stopping = await broker.stop();
		assert.equal(stopping.leftoversFound, true);
		assert.equal(stopping.containerRemoved, false);
		await sleep(700);
		assert.equal(created, true);
		assert.equal(started, false, "the late container must never be started");
		assert.equal(removed, true, "the late container must be removed by its full id");
		assert.ok(rmIds.includes(lateContainerId));
		assert.equal(rmIds.includes(broker.containerName), false, "the late removal must never use the container name");
		assert.equal(readdirSync(runIdPath(broker.runId)).some((entry) => entry.endsWith(".json")), true, "the lease stays for a later sweep until removal is positively confirmed");
	} finally {
		if (runId) {
			releaseLabRun(runId);
			rmSync(runIdPath(runId), { recursive: true, force: true });
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("a real death with an orphan dependency copy is collected by the same ownership proof", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-copy-orphan-"));
	const depUrl = pathToFileURL(join(process.cwd(), "dist", "src", "poda", "p07-5-docker-dependencies.js")).href;
	const runId = unique("orphan");
	let child: ReturnType<typeof spawn> | null = null;
	try {
		const source = join(root, "node_modules");
		const store = join(source, ".pnpm", "a@1.0.0", "node_modules");
		mkdirSync(join(store, "a"), { recursive: true });
		writeFileSync(join(store, "a", "package.json"), JSON.stringify({ name: "a", version: "1.0.0" }));
		writeFileSync(join(store, "a", "index.js"), "module.exports = 1;\n");
		link(join(store, "a"), join(source, "a"));
		const destination = join(root, "copy", "node_modules");
		const script = `
import { preparePodaDockerDependencies } from ${JSON.stringify(depUrl)};
import { writeFileSync } from "node:fs";
const prepared = preparePodaDockerDependencies(${JSON.stringify(source)}, ${JSON.stringify(destination)});
writeFileSync(${JSON.stringify(join(root, "copy.ready"))}, String(prepared.materialized));
setInterval(() => {}, 1000);
`;
		child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), stdio: "ignore" });
		await waitFor(join(root, "copy.ready"));
		assert.equal(readFileSync(join(root, "copy.ready"), "utf8"), "true");
		assert.equal(existsSync(destination), true);
		const exited = new Promise<void>((done) => child!.once("exit", () => done()));
		child.kill("SIGKILL");
		await exited;
		child = null;
		registerLabRun(runId);
		releaseLabRun(runId);
		assert.deepEqual(await sweepDeadLabs(listingDocker([])), []);
		assert.equal(existsSync(destination), false, "the orphan copy was collected");
		assert.equal(existsSync(join(source, "a", "index.js")), true, "the source tree stays");
	} finally {
		if (child && child.exitCode === null) {
			const exited = new Promise<void>((done) => child!.once("exit", () => done()));
			child.kill("SIGKILL");
			await exited;
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("a Docker daemon that does not answer cannot make stop wait forever or drop the run lease", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-daemon-hang-"));
	const imageId = `sha256:${"d".repeat(64)}`;
	let runId = "";
	try {
		const docker = async (args: string[]) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "network" && args[1] === "create") return await new Promise<never>(() => {});
			return { code: 0, out: "" };
		};
		const broker = await startPodaOperationalBroker({
			missionId: "hung-daemon",
			sessionId: "hung-daemon-session",
			executionId: "hung-daemon-exec",
			expectedModel: "fake",
			workerToken: "hung-daemon-worker-token-0123456789",
			tokenExpiresAtEpochMs: Date.now() + 60_000,
			deadlineEpochMs: Date.now() + 60_000,
			budget: { maxGrossTokens: 1000, maxNewTokens: 1000 },
			requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 4 },
			script: [],
			upstreamMode: "fake_script",
			missionDir: join(root, "mission"),
			isolation: "docker",
			docker,
			closeTimeoutMs: 150,
		});
		runId = broker.runId;
		const starting = broker.start();
		void starting.catch(() => undefined);
		await sleep(40);
		const result = await Promise.race([
			broker.stop(),
			sleep(5_000).then(() => {
				throw new Error("stop did not respect its close deadline");
			}),
		]);
		assert.equal(result.containerRemoved, false);
		assert.equal(result.leftoversFound, true);
		assert.equal(readdirSync(runIdPath(runId)).filter((entry) => entry.endsWith(".json")).length > 0, true, "the lease is kept when removal is not confirmed");
	} finally {
		if (runId) {
			releaseLabRun(runId);
			rmSync(runIdPath(runId), { recursive: true, force: true });
		}
		rmSync(root, { recursive: true, force: true });
	}
});

const HEX64_A = "a".repeat(64);
const HEX64_B = "b".repeat(64);
const HEX64_C = "c".repeat(64);

test("D12: ownership requires 64 hex chars on create and inspect, separates stdout from stderr, and sends anything else to inspect", async () => {
	let inspectCalled = false;
	const wordCreateDocker: Docker = async (args) => {
		if (args[0] === "create") return { code: 0, out: "WARNING", stdout: "WARNING", stderr: "" };
		if (args[0] === "inspect") {
			inspectCalled = true;
			return { code: 0, out: JSON.stringify([{ Id: "not-a-64-hex-id", Config: { Labels: { [LAB_LABEL]: "run-d12", [HOME_LABEL]: labHomeId() } } }]) };
		}
		return { code: 0, out: "" };
	};
	const rejected = await createPodaOwnedContainer(wordCreateDocker, {
		name: "poda-d12-word",
		runId: "run-d12",
		createArgs: ["create", "--name", "poda-d12-word", "node:24"],
	});
	assert.equal(rejected.created, false, "a plain word must not be trusted as a container id");
	assert.equal(inspectCalled, true, "non-64-hex create output must fall back to ownership inspect");
	assert.equal(rejected.container, null, "inspect must also require a 64-hex id");

	// Non-64-hex create output whose inspect returns a valid 64-hex id with matching labels is owned for cleanup only.
	const recoveredDocker: Docker = async (args) => {
		if (args[0] === "create") return { code: 0, out: "sha256:short", stdout: "sha256:short", stderr: "" };
		if (args[0] === "inspect") {
			return {
				code: 0,
				out: `warning on stderr\n${JSON.stringify([{ Id: HEX64_A, Config: { Labels: { [LAB_LABEL]: "run-d12-ok", [HOME_LABEL]: labHomeId() } } }])}`,
				stdout: JSON.stringify([{ Id: HEX64_A, Config: { Labels: { [LAB_LABEL]: "run-d12-ok", [HOME_LABEL]: labHomeId() } } }]),
				stderr: "warning on stderr",
			};
		}
		return { code: 0, out: "" };
	};
	const recovered = await createPodaOwnedContainer(recoveredDocker, {
		name: "poda-d12-recovered",
		runId: "run-d12-ok",
		createArgs: ["create", "--name", "poda-d12-recovered", "node:24"],
	});
	assert.equal(recovered.created, false);
	assert.equal(recovered.container?.id, HEX64_A);

	// Valid 64-hex id on stdout succeeds even when stderr carries warnings mixed into out.
	const noisyCreateDocker: Docker = async (args) => {
		if (args[0] === "create") {
			return { code: 0, out: `WARNING: platform mismatch\n${HEX64_B}`, stdout: `${HEX64_B}\n`, stderr: "WARNING: platform mismatch\n" };
		}
		return { code: 0, out: "" };
	};
	const clean = await createPodaOwnedContainer(noisyCreateDocker, {
		name: "poda-d12-clean",
		runId: "run-d12-clean",
		createArgs: ["create", "--name", "poda-d12-clean", "node:24"],
	});
	assert.equal(clean.created, true);
	assert.equal(clean.container?.id, HEX64_B);

	// removePodaOwnedContainer refuses non-64-hex identifiers.
	let rmCalled = false;
	const noRm = await removePodaOwnedContainer(
		async () => {
			rmCalled = true;
			return { code: 0, out: "" };
		},
		{ id: "not-hex", name: "x", runId: "r" },
	);
	assert.equal(rmCalled, false);
	assert.equal(noRm.code, null);

	// inspectPodaOwnedContainer rejects non-64-hex Id.
	const badInspect = await inspectPodaOwnedContainer(
		async () => ({ code: 0, out: JSON.stringify([{ Id: "short-id", Config: { Labels: { [LAB_LABEL]: "r", [HOME_LABEL]: labHomeId() } } }]) }),
		"x",
		"r",
	);
	assert.equal(badInspect, null);

	// runDocker exposes separated stdout and stderr fields.
	const ver = await runDocker(["--version"]);
	assert.equal(typeof ver.stdout, "string", "runDocker must expose stdout separately");
	assert.equal(typeof ver.stderr, "string", "runDocker must expose stderr separately");
});

test("D14: broker activates closing on stop() entry, rejects start() after stop, and cleans pending create without starting or sending credentials", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-d14-closing-"));
	const imageId = `sha256:${HEX64_A}`;
	let runId = "";
	try {
		let started = false;
		const rmIds: string[] = [];
		let releaseCreate!: () => void;
		const createEntered = new Promise<void>((resolve) => {
			const prev = resolve;
			void prev;
		});
		let markCreateEntered!: () => void;
		const createGate = new Promise<void>((resolve) => {
			markCreateEntered = resolve;
		});
		const createWait = new Promise<void>((resolve) => {
			releaseCreate = resolve;
		});
		void createEntered;
		const docker: Docker = async (args) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "network" && args[1] === "create") return { code: 0, out: "net-id" };
			if (args[0] === "create") {
				markCreateEntered();
				await createWait;
				return { code: 0, out: HEX64_C, stdout: HEX64_C, stderr: "" };
			}
			if (args[0] === "start") {
				started = true;
				return { code: 0, out: "" };
			}
			if (args[0] === "rm") {
				rmIds.push(args.at(-1) ?? "");
				return { code: 0, out: "" };
			}
			if (args[0] === "inspect") return { code: 1, out: "No such object" };
			return { code: 0, out: "" };
		};
		const broker = await startPodaOperationalBroker({
			missionId: "d14-closing",
			sessionId: "d14-session",
			executionId: "d14-exec",
			expectedModel: "fake",
			workerToken: "d14-worker-token-0123456789abcdef",
			tokenExpiresAtEpochMs: Date.now() + 60_000,
			deadlineEpochMs: Date.now() + 60_000,
			budget: { maxGrossTokens: 1000, maxNewTokens: 1000 },
			requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 4 },
			script: [],
			upstreamMode: "fake_script",
			missionDir: join(root, "mission"),
			isolation: "docker",
			docker,
			closeTimeoutMs: 5_000,
		});
		runId = broker.runId;
		const starting = broker.start();
		await createGate;
		// Enter stop() BEFORE closeTimeoutMs expires; release create shortly after.
		const stopping = broker.stop();
		await sleep(30);
		releaseCreate();
		await assert.rejects(() => starting, /closing/);
		await stopping;
		assert.equal(started, false, "pending create must never be started once stop() was entered");
		assert.ok(rmIds.includes(HEX64_C), "pending create must go straight to cleanup by its 64-hex id");
		await assert.rejects(() => broker.start(), /closing|closed/, "start() after stop() must be rejected");

		// Real-provider mode: pending broker create after stop() must never attach to proxy network or receive credentials.
		const proxyHex = "d".repeat(64);
		const brokerHex = "e".repeat(64);
		const realRmIds: string[] = [];
		let brokerAttachedToProxyNet = false;
		let createCount = 0;
		let markBrokerCreate!: () => void;
		const brokerCreateGate = new Promise<void>((resolve) => {
			markBrokerCreate = resolve;
		});
		let releaseBrokerCreate!: () => void;
		const brokerCreateWait = new Promise<void>((resolve) => {
			releaseBrokerCreate = resolve;
		});
		const realDocker: Docker = async (args) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "network" && args[1] === "create") return { code: 0, out: "net-id" };
			if (args[0] === "create") {
				createCount += 1;
				if (createCount === 1) return { code: 0, out: proxyHex, stdout: proxyHex, stderr: "" };
				markBrokerCreate();
				await brokerCreateWait;
				return { code: 0, out: brokerHex, stdout: brokerHex, stderr: "" };
			}
			if (args[0] === "network" && args[1] === "connect") {
				if (args[2]?.includes("proxynet")) brokerAttachedToProxyNet = true;
				return { code: 0, out: "" };
			}
			if (args[0] === "rm") {
				realRmIds.push(args.at(-1) ?? "");
				return { code: 0, out: "" };
			}
			if (args[0] === "inspect") return { code: 1, out: "No such object" };
			return { code: 0, out: "" };
		};
		const realBroker = await startPodaOperationalBroker({
			missionId: "d14-real-closing",
			sessionId: "d14-real-session",
			executionId: "d14-real-exec",
			expectedModel: "fake",
			workerToken: "d14-real-worker-token-0123456789abcdef",
			tokenExpiresAtEpochMs: Date.now() + 60_000,
			deadlineEpochMs: Date.now() + 60_000,
			budget: { maxGrossTokens: 1000, maxNewTokens: 1000 },
			requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 4 },
			script: [],
			upstreamMode: "real_provider",
			activation: { schemaVersion: 1, activationId: "test-act" } as unknown as Parameters<typeof startPodaOperationalBroker>[0]["activation"],
			providerCredential: "test-credential-must-never-be-delivered",
			missionDir: join(root, "real-mission"),
			isolation: "docker",
			docker: realDocker,
			closeTimeoutMs: 5_000,
		});
		const realStart = realBroker.start();
		await brokerCreateGate;
		const realStop = realBroker.stop();
		await sleep(30);
		releaseBrokerCreate();
		await assert.rejects(() => realStart, /closing/);
		await realStop;
		releaseLabRun(realBroker.runId);
		rmSync(runIdPath(realBroker.runId), { recursive: true, force: true });
		assert.equal(brokerAttachedToProxyNet, false, "pending real_provider broker create must stop before network connect and credential delivery");
		assert.ok(realRmIds.includes(proxyHex) && realRmIds.includes(brokerHex), "both proxy and pending broker containers must be cleaned by 64-hex id");
	} finally {
		if (runId) {
			releaseLabRun(runId);
			rmSync(runIdPath(runId), { recursive: true, force: true });
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("D15: cancelling cuts a mute Docker from the first call in broker, executor and mission runtime, with a separate cleanup deadline", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-d15-cancel-"));
	try {
		// 1. Operational broker: mute Docker during initial image resolution.
		const brokerAbort = new AbortController();
		const muteImageDocker: Docker = async () => new Promise<never>(() => {});
		setTimeout(() => brokerAbort.abort(), 50);
		await assert.rejects(
			() =>
				Promise.race([
					startPodaOperationalBroker({
						missionId: "d15-broker",
						sessionId: "d15-session",
						executionId: "d15-exec",
						expectedModel: "fake",
						workerToken: "d15-worker-token-0123456789abcdef",
						tokenExpiresAtEpochMs: Date.now() + 60_000,
						deadlineEpochMs: Date.now() + 60_000,
						budget: { maxGrossTokens: 1000, maxNewTokens: 1000 },
						requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 4 },
						script: [],
						upstreamMode: "fake_script",
						missionDir: join(root, "broker-mission"),
						isolation: "docker",
						docker: muteImageDocker,
						abortSignal: brokerAbort.signal,
					}),
					sleep(2_000).then(() => {
						throw new Error("TIMED_OUT_WAITING_FOR_MUTE_DOCKER");
					}),
				]),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				assert.notEqual(err.message, "TIMED_OUT_WAITING_FOR_MUTE_DOCKER", "broker waited forever on mute Docker during image lookup");
				return true;
			},
		);

		// 2. PodaDockerPiExecutor: mute Docker during inspect after create; abort cuts inspect and separate cleanup deadline removes the container.
		const pi = join(root, "pi");
		mkdirSync(join(pi, "dist", "core"), { recursive: true });
		mkdirSync(join(pi, "dist", "bundle"), { recursive: true });
		writeFileSync(join(pi, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.10.0", type: "module", bin: { pi: "dist/bundle/cli.js" } }));
		writeFileSync(join(pi, "dist", "bundle", "cli.js"), "");
		writeFileSync(
			join(pi, "dist", "core", "settings-manager.js"),
			"export const SettingsManager = { create: () => ({ getRetrySettings: () => ({ enabled: false, maxRetries: 0 }), getProviderRetrySettings: () => ({ maxRetries: 0 }) }) };\n",
		);
		const execAbort = new AbortController();
		const imageId = `sha256:${HEX64_A}`;
		const removedIds: string[] = [];
		let inspectHung = false;
		const executorDocker: Docker = async (args) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "create") return { code: 0, out: HEX64_B, stdout: HEX64_B, stderr: "" };
			if (args[0] === "inspect" && !inspectHung) {
				inspectHung = true;
				setTimeout(() => execAbort.abort(), 40);
				return new Promise<never>(() => {});
			}
			if (args[0] === "rm") {
				removedIds.push(args.at(-1) ?? "");
				return { code: 0, out: HEX64_B };
			}
			if (args[0] === "inspect") return { code: 1, out: "No such object" };
			return { code: 0, out: "" };
		};
		const executor = new PodaDockerPiExecutor({
			missionId: "d15-exec",
			workspacePath: join(root, "ws"),
			missionDir: join(root, "exec-mission"),
			brokerBaseUrl: "http://broker:8787/provider/v1",
			brokerNetwork: "net",
			workerToken: "d15-worker-token-0123456789abcdef",
			modelAlias: "fake",
			tools: ["read"],
			piPackageDir: pi,
			maxWallClockMs: 30_000,
			abortSignal: execAbort.signal,
			docker: executorDocker,
		});
		const execResult = await Promise.race([
			executor.execute({ prompt: "hi", resumed: false, nativeSessionId: null, authorizedPaths: ["."] } as unknown as Parameters<PodaDockerPiExecutor["execute"]>[0]),
			sleep(2_500).then(() => {
				throw new Error("TIMED_OUT_EXECUTOR_MUTE_DOCKER");
			}),
		]);
		assert.equal(execResult.ok, false);
		assert.ok(removedIds.includes(HEX64_B), "cleanup after abort must still run with its own deadline and remove the created container");

		// 3. Mission runtime: mute Docker on first call (image), cancelled via abortSignal.
		const repo = join(root, "verifier-repo");
		mkdirSync(repo, { recursive: true });
		for (const name of ["p07-5-candidate-executor.cjs", "p07-5-protected-evaluator.cjs"]) {
			cpSync(join(process.cwd(), "src", "poda", "verifier", name), join(repo, name));
		}
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
		git("init", "-q");
		git("add", ".");
		git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "v");
		const missionAbort = new AbortController();
		setTimeout(() => missionAbort.abort(), 50);
		const spec = buildPodaV01DemoMission({
			missionId: "d15-mission",
			verifierRepoRoot: repo,
			approvedRevisionRef: "t",
			approvedRevisionSha: git("rev-parse", "HEAD"),
			candidateExecutorArtifactPath: "p07-5-candidate-executor.cjs",
			evaluatorArtifactPath: "p07-5-protected-evaluator.cjs",
			piPackageDir: pi,
			operatorId: "op",
			authorizationReference: "auth-d15",
			imageTag: "node:24",
		});
		const missionResult = await Promise.race([
			runPodaV01Mission({
				spec,
				operatorId: "op",
				authorizationReference: "auth-d15",
				missionRootDir: join(root, "missions"),
				docker: muteImageDocker,
				abortSignal: missionAbort.signal,
				closeTimeoutMs: 150,
			}),
			sleep(2_500).then(() => {
				throw new Error("TIMED_OUT_MISSION_MUTE_DOCKER");
			}),
		]);
		assert.equal(missionResult.status, "cancelled");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
