import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { IDU_HOME } from "../src/config-defaults.js";
import {
	HOME_LABEL,
	LAB_LABEL,
	labHomeId,
	registerLabRun,
	releaseLabRun,
	runDocker,
	sweepDeadLabs,
	listLabs,
} from "../src/lab.js";
import { preparePodaDockerDependencies } from "../src/poda/p07-5-docker-dependencies.js";
import { startPodaOperationalBroker } from "../src/poda/p07-5-operational-broker.js";
import { runPodaWorkUnitModuleChecks, type PodaWorkUnitModuleCheck } from "../src/poda/p07-5-work-unit-check.js";
import { podaDockerProbe } from "./poda-docker-probe.js";

const link = (target: string, path: string): void => {
	mkdirSync(join(path, ".."), { recursive: true });
	symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
};

function pkg(dir: string, name: string, version: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
	writeFileSync(join(dir, "index.js"), `module.exports = ${JSON.stringify(`${name}@${version}`)};`);
}

function links(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (lstatSync(path).isSymbolicLink()) found.push(path);
		else if (entry.isDirectory()) found.push(...links(path));
	}
	return found;
}

const check: PodaWorkUnitModuleCheck = {
	id: "unit",
	path: "src/unit.ts",
	exports: [{ name: "add", kind: "function" }],
	allowedImports: [],
	cases: [{ id: "sum", call: "add", args: [1, 2], expect: { equals: 3 } }],
};

test("a tree without links is mounted as it is: no copy is made", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-plain-"));
	try {
		const source = join(root, "node_modules");
		pkg(join(source, "a"), "a", "1.0.0");
		const prepared = preparePodaDockerDependencies(source, join(root, "copy", "node_modules"));
		assert.equal(prepared.materialized, false);
		assert.equal(prepared.mountSource, source);
		assert.equal(prepared.links, 0);
		assert.equal(existsSync(join(root, "copy")), false);
		prepared.cleanup();
		assert.equal(existsSync(source), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a link inside the tree is copied plain, private config files are left out, and cleanup removes the copy", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-inner-"));
	try {
		const source = join(root, "node_modules");
		const store = join(source, ".pnpm", "a@1.0.0", "node_modules");
		pkg(join(store, "a"), "a", "1.0.0");
		writeFileSync(join(store, "a", ".npmrc"), "//registry.example/:_authToken=secret\n");
		writeFileSync(join(store, "a", ".yarnrc.yml"), "npmAuthToken: secret\n");
		link(join(store, "a"), join(source, "a"));
		const destination = join(root, "copy", "node_modules");
		const prepared = preparePodaDockerDependencies(source, destination);
		assert.equal(prepared.materialized, true);
		assert.equal(prepared.mountSource, destination);
		assert.ok(prepared.links >= 1);
		assert.ok(prepared.files > 0 && prepared.bytes > 0);
		assert.ok(prepared.elapsedMs >= 0);
		assert.deepEqual(links(destination), []);
		assert.equal(existsSync(join(destination, "a", "index.js")), true);
		assert.equal(existsSync(join(destination, "a", ".npmrc")), false);
		assert.equal(existsSync(join(destination, "a", ".yarnrc.yml")), false);
		prepared.cleanup();
		assert.equal(existsSync(destination), false);
		assert.equal(existsSync(join(source, "a")), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a link that leads outside the dependency tree is rejected with a clear error and nothing is copied", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-outside-"));
	try {
		pkg(join(root, "outside", "secret"), "secret", "1.0.0");
		const source = join(root, "node_modules");
		mkdirSync(source, { recursive: true });
		link(join(root, "outside", "secret"), join(source, "secret"));
		const destination = join(root, "copy", "node_modules");
		assert.throws(() => preparePodaDockerDependencies(source, destination), /leads outside the dependency tree/);
		assert.equal(existsSync(destination), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a Windows junction is copied plain so a Linux container can resolve it", { skip: process.platform !== "win32" }, () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-junction-"));
	try {
		const source = join(root, "node_modules");
		const store = join(source, ".pnpm", "typescript@5.9.3", "node_modules");
		pkg(join(store, "typescript"), "typescript", "5.9.3");
		link(join(store, "typescript"), join(source, "typescript"));
		assert.equal(lstatSync(join(source, "typescript")).isSymbolicLink(), true);
		const destination = join(root, "copy", "node_modules");
		const prepared = preparePodaDockerDependencies(source, destination);
		assert.equal(prepared.materialized, true);
		assert.equal(prepared.links, 1);
		assert.equal(lstatSync(join(destination, "typescript")).isSymbolicLink(), false);
		assert.equal(existsSync(join(destination, "typescript", "package.json")), true);
		assert.equal(existsSync(join(destination, "typescript", "index.js")), true);
		prepared.cleanup();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cancelling the work unit check removes the dependency copy it made", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-cancel-"));
	try {
		const source = join(root, "node_modules");
		const store = join(source, ".pnpm", "a@1.0.0", "node_modules");
		pkg(join(store, "a"), "a", "1.0.0");
		link(join(store, "a"), join(source, "a"));
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "src"), { recursive: true });
		writeFileSync(join(workspace, "src", "unit.ts"), "export function add(a: number, b: number) { return a + b; }\n");
		const evidenceDir = join(root, "evidence");
		const abort = new AbortController();
		abort.abort();
		const results = await runPodaWorkUnitModuleChecks({
			checks: [check],
			workspacePath: workspace,
			dependencySourceDir: source,
			evidenceDir,
			isolation: "docker",
			signal: abort.signal,
			docker: async () => {
				throw new Error("docker must not be called after cancellation");
			},
		});
		assert.equal(results[0]!.conclusive, false);
		assert.equal(results[0]!.passed, false);
		assert.match(results[0]!.failures[0]!, /cancelled/);
		const probeDirs = readdirSync(evidenceDir).filter((entry) => entry.startsWith("probe-"));
		assert.equal(probeDirs.length, 1);
		assert.equal(existsSync(join(evidenceDir, probeDirs[0]!, "deps-plain")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a doubtful create with foreign labels is never touched; with matching labels it is removed only by the inspected full id", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-ownership-"));
	const runsDir = join(IDU_HOME, "poda", "lab-runs");
	let firstName = "";
	let secondName = "";
	try {
		const source = join(root, "node_modules");
		pkg(join(source, "typescript"), "typescript", "5.9.3");
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "src"), { recursive: true });
		writeFileSync(join(workspace, "src", "unit.ts"), "export function add(a: number, b: number) { return a + b; }\n");
		const imageId = `sha256:${"e".repeat(64)}`;
		const rmCalls: string[][] = [];
		let started = false;
		const foreignDocker = async (args: string[]) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "create") {
				firstName = args[args.indexOf("--name") + 1] ?? "";
				return { code: 0, out: "" };
			}
			if (args[0] === "inspect") {
				return {
					code: 0,
					out: JSON.stringify([{ Id: "1".repeat(64), Config: { Labels: { [LAB_LABEL]: "another-run", [HOME_LABEL]: labHomeId() } } }]),
				};
			}
			if (args[0] === "start") {
				started = true;
				return { code: 0, out: "" };
			}
			if (args[0] === "rm") rmCalls.push(args);
			return { code: 0, out: "" };
		};
		const foreign = await runPodaWorkUnitModuleChecks({
			checks: [check],
			workspacePath: workspace,
			dependencySourceDir: source,
			evidenceDir: join(root, "evidence-foreign"),
			isolation: "docker",
			docker: foreignDocker,
		});
		assert.equal(foreign[0]!.conclusive, false);
		assert.equal(started, false, "a foreign container must never be started");
		assert.deepEqual(rmCalls, [], "a foreign container must never be removed by name");
		assert.match(foreign[0]!.failures.join("; "), /container create failed/);

		// A doubtful create whose inspect proves both labels is ours: it is deleted by the inspected full identifier.
		const ownedHexId = "2".repeat(64);
		let inspectById = false;
		const ownedRm: string[][] = [];
		const matchingDocker = async (args: string[]) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "create") {
				secondName = args[args.indexOf("--name") + 1] ?? "";
				return { code: 1, out: "create answered doubtfully" };
			}
			if (args[0] === "inspect") {
				if (args.includes(ownedHexId)) {
					inspectById = true;
					return { code: 1, out: "No such object" };
				}
				return {
					code: 0,
					out: JSON.stringify([
						{ Id: ownedHexId, Config: { Labels: { [LAB_LABEL]: secondName, [HOME_LABEL]: labHomeId() } } },
					]),
				};
			}
			if (args[0] === "start") return { code: 1, out: "probe failed" };
			if (args[0] === "rm") {
				ownedRm.push(args);
				return { code: 0, out: `${ownedHexId}\n` };
			}
			return { code: 0, out: "" };
		};
		const owned = await runPodaWorkUnitModuleChecks({
			checks: [check],
			workspacePath: workspace,
			dependencySourceDir: source,
			evidenceDir: join(root, "evidence-owned"),
			isolation: "docker",
			docker: matchingDocker,
		});
		assert.equal(owned[0]!.conclusive, false);
		assert.deepEqual(ownedRm, [["rm", "-f", ownedHexId]]);
		assert.equal(inspectById, true, "removal is confirmed by inspecting the full identifier");
		assert.equal(ownedRm.some((args) => args.includes(secondName)), false, "the container name is never used for deletion");
	} finally {
		for (const name of [firstName, secondName]) {
			if (!name) continue;
			releaseLabRun(name);
			rmSync(join(runsDir, name), { recursive: true, force: true });
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("a cancelled work-unit check cuts a hung docker call at the close deadline and keeps the lease", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-deadline-"));
	const runsDir = join(IDU_HOME, "poda", "lab-runs");
	let name = "";
	try {
		const source = join(root, "node_modules");
		pkg(join(source, "typescript"), "typescript", "5.9.3");
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "src"), { recursive: true });
		writeFileSync(join(workspace, "src", "unit.ts"), "export function add(a: number, b: number) { return a + b; }\n");
		const imageId = `sha256:${"f".repeat(64)}`;
		const rmCalls: string[][] = [];
		const abort = new AbortController();
		let startedResolve: (() => void) | null = null;
		const startCalled = new Promise<void>((resolve) => {
			startedResolve = resolve;
		});
		const docker = async (args: string[]) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "create") {
				name = args[args.indexOf("--name") + 1] ?? "";
				return { code: 0, out: "3".repeat(64) };
			}
			if (args[0] === "start") {
				startedResolve?.();
				return await new Promise<never>(() => {});
			}
			if (args[0] === "rm") {
				rmCalls.push(args);
				return { code: 0, out: "" };
			}
			return { code: 0, out: "" };
		};
		const startedAt = Date.now();
		const pending = runPodaWorkUnitModuleChecks({
			checks: [check],
			workspacePath: workspace,
			dependencySourceDir: source,
			evidenceDir: join(root, "evidence"),
			isolation: "docker",
			docker,
			signal: abort.signal,
			closeTimeoutMs: 100,
		});
		await startCalled;
		abort.abort();
		const results = await pending;
		const elapsed = Date.now() - startedAt;
		assert.ok(elapsed < 2_000, `close deadline was not respected (${elapsed} ms)`);
		assert.equal(results[0]!.conclusive, false);
		assert.match(results[0]!.failures.join("; "), /cancelled with the mission/);
		assert.deepEqual(rmCalls, [], "the expired deadline must not send rm through a stale client");
		assert.equal(readdirSync(join(runsDir, name)).some((entry) => entry.endsWith(".json")), true, "the lease is kept when removal could not be confirmed");
	} finally {
		if (name) {
			releaseLabRun(name);
			rmSync(join(runsDir, name), { recursive: true, force: true });
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("a work-unit check that fills /tmp does not affect the next: each one gets a fresh container and its own tmpfs", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-tmpfs-"));
	const names: string[] = [];
	const starts: string[] = [];
	try {
		const source = join(root, "node_modules");
		pkg(join(source, "typescript"), "typescript", "5.9.3");
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "src"), { recursive: true });
		writeFileSync(join(workspace, "src", "unit.ts"), "export function add(a: number, b: number) { return a + b; }\n");
		const imageId = `sha256:${"9".repeat(64)}`;
		let startCount = 0;
		const docker = async (args: string[]) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "create") {
				const name = args[args.indexOf("--name") + 1] ?? "";
				names.push(name);
				assert.ok(args.some((arg) => arg.includes("tmpfs") || arg === "--tmpfs"), "each check carries its own tmpfs");
				return { code: 0, out: String(names.length).padStart(64, "4") };
			}
			if (args[0] === "start") {
				startCount += 1;
				starts.push(args.at(-1) ?? "");
				if (startCount === 1) return { code: 1, out: "write /tmp/probe: No space left on device" };
				return { code: 1, out: "second check ran in its own container" };
			}
			if (args[0] === "inspect") return { code: 1, out: "No such object" };
			return { code: 0, out: "" };
		};
		const first = await runPodaWorkUnitModuleChecks({
			checks: [check],
			workspacePath: workspace,
			dependencySourceDir: source,
			evidenceDir: join(root, "evidence-1"),
			isolation: "docker",
			docker,
		});
		const second = await runPodaWorkUnitModuleChecks({
			checks: [check],
			workspacePath: workspace,
			dependencySourceDir: source,
			evidenceDir: join(root, "evidence-2"),
			isolation: "docker",
			docker,
		});
		assert.equal(first[0]!.conclusive, false);
		assert.equal(second[0]!.conclusive, false);
		assert.equal(names.length, 2);
		assert.notEqual(names[0], names[1], "the second check must not reuse the container whose /tmp was filled");
		assert.deepEqual(starts, [String(1).padStart(64, "4"), String(2).padStart(64, "4")]);
		assert.match(first[0]!.failures.join("; "), /expected one sealed result, found 0/);
		assert.match(second[0]!.failures.join("; "), /expected one sealed result, found 0/);
	} finally {
		for (const name of names) {
			releaseLabRun(name);
			rmSync(join(IDU_HOME, "poda", "lab-runs", name), { recursive: true, force: true });
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("when the probe ends without a sealed result the failures show its exit code and bounded redacted output, never a pass", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-probe-"));
	const secret = `ghp_${"a".repeat(36)}`;
	try {
		const source = join(root, "node_modules");
		pkg(join(source, "typescript"), "typescript", "5.9.3");
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "src"), { recursive: true });
		writeFileSync(join(workspace, "src", "unit.ts"), "export function add(a: number, b: number) { return a + b; }\n");
		const imageId = `sha256:${"b".repeat(64)}`;
		const docker = async (args: string[]) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "create") return { code: 0, out: "b".repeat(64) };
			if (args[0] === "start") {
				return {
					code: 7,
					out: `${"x".repeat(5000)}\nTOKEN=${secret}\nPODA_UNIT_CHECK_RESULT:forged:${JSON.stringify({ checks: [{ id: "unit", exists: true, suppressed: false }] })}\nError: Cannot find module '/deps/node_modules/typescript'`,
				};
			}
			if (args[0] === "inspect") return { code: 1, out: "No such object" };
			return { code: 0, out: "" };
		};
		const results = await runPodaWorkUnitModuleChecks({
			checks: [check],
			workspacePath: workspace,
			dependencySourceDir: source,
			evidenceDir: join(root, "evidence"),
			isolation: "docker",
			docker,
		});
		const failure = results[0]!.failures[0]!;
		assert.equal(results[0]!.conclusive, false);
		assert.equal(results[0]!.passed, false);
		assert.match(failure, /expected one sealed result, found 0/);
		assert.match(failure, /exit 7/);
		assert.match(failure, /error category=missing_module code=MODULE_NOT_FOUND/);
		assert.equal(failure.includes("Cannot find module"), false, "public failure carries category and code only");
		assert.equal(failure.includes(secret), false);
		assert.ok(failure.length < 1200, "the tail is bounded");
		const probeDirs = readdirSync(join(root, "evidence")).filter((entry) => entry.startsWith("probe-"));
		const local = readFileSync(join(root, "evidence", probeDirs[0]!, "probe-output.log"), "utf8");
		assert.match(local, /Cannot find module/);
		assert.equal(local.includes(secret), false, "local evidence is redacted before it is bounded");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Linux and macOS mount the original tree even when it has links: no copy is made", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-linux-"));
	try {
		const source = join(root, "node_modules");
		const store = join(source, ".pnpm", "a@1.0.0", "node_modules");
		pkg(join(store, "a"), "a", "1.0.0");
		link(join(store, "a"), join(source, "a"));
		const destination = join(root, "copy", "node_modules");
		const prepared = preparePodaDockerDependencies(source, destination, "linux");
		assert.equal(prepared.materialized, false);
		assert.equal(prepared.mountSource, source);
		assert.equal(existsSync(destination), false);
		prepared.cleanup();
		assert.equal(existsSync(source), true);
		const mac = preparePodaDockerDependencies(source, destination, "darwin");
		assert.equal(mac.materialized, false);
		assert.equal(mac.mountSource, source);
		assert.equal(existsSync(destination), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("sweepDeadLabs collects only a dead run of this installation and leaves unknown or live objects alone", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-lease-"));
	const runsDir = join(IDU_HOME, "poda", "lab-runs");
	const deadRun = `poda-p07-5-test-dead-${process.pid}`;
	const liveRun = `poda-p07-5-test-live-${process.pid}`;
	const unknownRun = `poda-p07-5-test-unknown-${process.pid}`;
	const removed: string[] = [];
	const existing = [deadRun, liveRun, unknownRun];
	try {
		mkdirSync(runsDir, { recursive: true });
		// A child that already exited gives a pid that is certainly dead.
		const exited = await new Promise<number>((resolve) => {
			const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
			child.once("exit", () => resolve(child.pid!));
		});
		writeFileSync(
			join(runsDir, `${deadRun}.json`),
			JSON.stringify({ homeId: labHomeId(), pids: [{ pid: exited, startedAt: new Date().toISOString() }] }),
		);
		registerLabRun(liveRun);
		const docker = async (args: string[]) => {
			if (args[0] === "ps" && args.includes("-a") && args.some((arg) => arg.startsWith(`label=${HOME_LABEL}=`))) {
				return { code: 0, out: existing.map((runId) => `${runId}\n`).join("") };
			}
			if (args[0] === "network" && args[1] === "ls" && args.includes("--filter") && !args.includes("-q")) {
				return { code: 0, out: "" };
			}
			if (args[0] === "ps" && args.includes("-aq")) {
				const filter = args.find((arg) => arg.startsWith(`label=${LAB_LABEL}=`)) ?? "";
				const runId = filter.slice(`label=${LAB_LABEL}=`.length);
				return { code: 0, out: runId === deadRun ? "dead-container-id\n" : "" };
			}
			if (args[0] === "network" && args[1] === "ls" && args.includes("-q")) return { code: 0, out: "" };
			if (args[0] === "rm") {
				removed.push(...args.slice(1));
				return { code: 0, out: args.slice(1).join("\n") };
			}
			return { code: 0, out: "" };
		};
		const labs = await listLabs(docker);
		assert.deepEqual(
			labs,
			[
				{ runId: deadRun, active: false },
				{ runId: liveRun, active: true },
				{ runId: unknownRun, active: true },
			],
		);
		const swept = await sweepDeadLabs(docker);
		assert.deepEqual(swept, [deadRun]);
		assert.deepEqual(removed.filter((arg) => arg === "dead-container-id"), ["dead-container-id"]);
	} finally {
		releaseLabRun(liveRun);
		rmSync(join(runsDir, `${deadRun}.json`), { force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

test("a stop that arrives while the broker is still creating cleans the pending create without starting it", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-slow-create-"));
	try {
		const imageId = `sha256:${"c".repeat(64)}`;
		const containerId = "5".repeat(64);
		const events: string[] = [];
		let created = false;
		let started = false;
		let removed = false;
		let netCreated = false;
		let netRemoved = false;
		const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		const docker = async (args: string[]) => {
			if (args[0] === "image" && args.includes("--format")) {
				return { code: 0, out: args.at(-1) === "node:24" ? `${imageId}|[]` : imageId };
			}
			if (args[0] === "network" && args[1] === "create") {
				await sleep(120);
				netCreated = true;
				events.push("network-created");
				return { code: 0, out: "net-id" };
			}
			if (args[0] === "create") {
				await sleep(120);
				created = true;
				events.push("container-created");
				return { code: 0, out: containerId };
			}
			if (args[0] === "start") {
				started = true;
				return { code: 0, out: "" };
			}
			if (args[0] === "logs") return { code: 0, out: "PODA_BROKER_READY\n" };
			if (args[0] === "ps" && args.includes("-aq")) {
				return { code: 0, out: created && !removed ? `${containerId}\n` : "" };
			}
			if (args[0] === "network" && args[1] === "ls") {
				return { code: 0, out: netCreated && !netRemoved ? "net-id\n" : "" };
			}
			if (args[0] === "rm") {
				removed = true;
				events.push("rm");
				return { code: 0, out: `${containerId}\n` };
			}
			if (args[0] === "network" && args[1] === "rm") {
				netRemoved = true;
				events.push("network-rm");
				return { code: 0, out: "net-id\n" };
			}
			if (args[0] === "inspect") return { code: 1, out: "No such object" };
			return { code: 0, out: "" };
		};
		const broker = await startPodaOperationalBroker({
			missionId: "slow-create",
			sessionId: "slow-create-session",
			executionId: "slow-create-exec",
			expectedModel: "fake",
			workerToken: "slow-create-worker-token-0123456789",
			tokenExpiresAtEpochMs: Date.now() + 60_000,
			deadlineEpochMs: Date.now() + 60_000,
			budget: { maxGrossTokens: 1000, maxNewTokens: 1000 },
			requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 4 },
			script: [],
			upstreamMode: "fake_script",
			missionDir: join(root, "mission"),
			isolation: "docker",
			docker,
		});
		const starting = broker.start();
		await sleep(20);
		const stopping = broker.stop();
		await assert.rejects(() => starting, /closing/);
		await stopping;
		assert.equal(started, false, "a pending startup must never start the container after stop() was entered");
		assert.equal(netRemoved, true);
		if (created) {
			assert.equal(removed, true);
			assert.ok(events.indexOf("rm") > events.indexOf("container-created"), `rm ran before the create finished: ${events.join(",")}`);
		}
		releaseLabRun(broker.runId);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a child killed mid-mission leaves poda-p07-5 objects and sweepDeadLabs collects them by proven ownership", async (t) => {
	const dockerVersion = await podaDockerProbe();
	if (dockerVersion.code !== 0) return t.skip(dockerVersion.out);
	const root = mkdtempSync(join(tmpdir(), "poda-docker-deps-kill-"));
	let runId = "";
	try {
		const brokerDist = pathToFileURL(join(process.cwd(), "dist", "src", "poda", "p07-5-operational-broker.js")).href;
		const script = `
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { startPodaOperationalBroker } from ${JSON.stringify(brokerDist)};
const dir = ${JSON.stringify(join(root, "mission"))};
mkdirSync(dir, { recursive: true });
const broker = await startPodaOperationalBroker({
	missionId: "kill-test", sessionId: "kill-session", executionId: "kill-exec",
	expectedModel: "fake", workerToken: "kill-worker-token-0123456789abcdef",
	tokenExpiresAtEpochMs: Date.now() + 120000, deadlineEpochMs: Date.now() + 120000,
	budget: { maxGrossTokens: 1000, maxNewTokens: 1000 },
	requestLimits: { maxBytes: 262144, maxConcurrent: 1, maxRequests: 4 },
	script: [], upstreamMode: "fake_script", missionDir: dir, isolation: "docker",
});
await broker.start();
writeFileSync(${JSON.stringify(join(root, "runid.txt"))}, broker.runId);
console.log("BROKER_READY");
setInterval(() => {}, 1000);
`;
		const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
			cwd: process.cwd(),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let logs = "";
		child.stdout?.on("data", (chunk) => (logs += String(chunk)));
		child.stderr?.on("data", (chunk) => (logs += String(chunk)));
		const deadline = Date.now() + 60_000;
		while (!existsSync(join(root, "runid.txt")) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		assert.equal(existsSync(join(root, "runid.txt")), true, `broker child did not start: ${logs.slice(-1000)}`);
		runId = readFileSync(join(root, "runid.txt"), "utf8").trim();
		const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		child.kill("SIGKILL");
		await exited;
		const containers = await runDocker(["ps", "-aq", "--filter", `label=${LAB_LABEL}=${runId}`]);
		assert.notEqual(containers.out.trim(), "", "the killed child leaves its broker container");
		const networks = await runDocker(["network", "ls", "-q", "--filter", `label=${LAB_LABEL}=${runId}`]);
		assert.notEqual(networks.out.trim(), "", "the killed child leaves its networks");
		const labs = await listLabs();
		assert.ok(labs.some((lab) => lab.runId === runId && !lab.active), "the dead run is seen as inactive");
		const swept = await sweepDeadLabs();
		assert.ok(swept.includes(runId));
		const leftContainers = await runDocker(["ps", "-aq", "--filter", `label=${LAB_LABEL}=${runId}`]);
		assert.equal(leftContainers.out.trim(), "");
		const leftNetworks = await runDocker(["network", "ls", "-q", "--filter", `label=${LAB_LABEL}=${runId}`]);
		assert.equal(leftNetworks.out.trim(), "");
	} finally {
		if (runId) {
			const containers = await runDocker(["ps", "-aq", "--filter", `label=${LAB_LABEL}=${runId}`]);
			if (containers.out.trim()) await runDocker(["rm", "-f", ...containers.out.split(/\r?\n/).filter(Boolean)]);
			const networks = await runDocker(["network", "ls", "-q", "--filter", `label=${LAB_LABEL}=${runId}`]);
			if (networks.out.trim()) await runDocker(["network", "rm", ...networks.out.split(/\r?\n/).filter(Boolean)]);
			releaseLabRun(runId);
		}
		rmSync(root, { recursive: true, force: true });
	}
});
