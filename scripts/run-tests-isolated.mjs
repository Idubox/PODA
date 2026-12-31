#!/usr/bin/env node
/**
 * Runs the test suite against a throwaway IDU_HOME.
 *
 * Why this exists: idu-pi keeps its decision ledger, quota cache, session tree,
 * locks and logs under `~/.idu`. Several tests exercise code that writes there,
 * so a plain `node --test` wrote into the developer's real ledger on every run.
 * That is not hypothetical: seven `test-proj` entries had accumulated in a real
 * `decision_ledger.json`, one per run, and each carried the next id so the
 * numbering never showed the gap.
 *
 * This is the same pattern `Sistema_de_mantencion-RCM` uses for the mirror-image
 * problem, where the tests were writing to a production database and had to be
 * switched off entirely with an opt-in flag. Here the state is cheap and
 * disposable, so isolation is on by default instead.
 *
 * It is a wrapper rather than a shell line because setting an environment
 * variable per-command is not portable to Windows, which is where this runs.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, readdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const testDir = join(repoRoot, "dist", "test");

// One structured line for the caller (Manos) so a cut run keeps its phase and last test. Never secrets.
const emitMarker = (marker) => {
	try {
		process.stderr.write(`[poda-test] ${JSON.stringify(marker)}\n`);
	} catch {
		// The caller may have closed the pipe.
	}
};

if (!existsSync(testDir)) {
	const message = `No compiled tests at ${testDir}. Run the TypeScript build first.`;
	console.error(message);
	emitMarker({ type: "launcher-error", reason: message });
	process.exit(1);
}

// A compiled file whose source is gone (for example a deleted temporary test) must not run in the suite.
const sourceOf = (name) => {
	const base = name.slice(0, -".js".length);
	for (const ext of [".ts", ".mts", ".cts"]) {
		const rel = `test/${base}${ext}`;
		if (existsSync(join(repoRoot, rel))) return rel;
	}
	return null;
};
// Listed explicitly rather than globbed: a shell glob is not portable to
// Windows, and handing node the file list keeps the command identical on both.
const allCompiled = readdirSync(testDir)
	.filter((name) => name.endsWith(".test.js"))
	.sort();
const sourceMap = new Map(allCompiled.map((name) => [name, sourceOf(name)]));
const all = allCompiled.filter((name) => sourceMap.get(name) !== null);
const excluded = allCompiled.filter((name) => sourceMap.get(name) === null);
// The other way round: a test that was written and not compiled would be left out, and the run would be green without it.
const uncompiled = readdirSync(join(repoRoot, "test"))
	.filter((name) => /\.test\.[mc]?ts$/.test(name))
	.filter((name) => !allCompiled.includes(name.replace(/\.[mc]?ts$/, ".js")));
// Test files may follow the command, as in `test/quota.test.ts`: only those run. The rest are options for `node --test`.
const isTestFile = (arg) => /\.test\.[jt]s$/.test(arg);
const wanted = process.argv.slice(2).filter(isTestFile).map((arg) => basename(arg).replace(/\.ts$/, ".js"));
const missing = wanted.filter((name) => !all.includes(name));
if (missing.length > 0) {
	const message = `No such test: ${missing.join(", ")}.`;
	console.error(message);
	emitMarker({ type: "launcher-error", reason: message });
	process.exit(1);
}
if (wanted.length === 0 && uncompiled.length > 0) {
	const message = `Tests not compiled: ${uncompiled.join(", ")}. Run the TypeScript build first.`;
	console.error(message);
	emitMarker({ type: "launcher-error", reason: message });
	process.exit(1);
}
const files = (wanted.length > 0 ? wanted : all).map((name) => join(testDir, name));

if (files.length === 0) {
	const message = `No *.test.js files in ${testDir}.`;
	console.error(message);
	emitMarker({ type: "launcher-error", reason: message });
	process.exit(1);
}

// One folder for all that the run writes: its IDU_HOME and the temporary folders of the tests. Many tests leave theirs
// behind (some 400 per run, tens of thousands after some weeks), and removing this one removes them all.
const runFolder = mkdtempSync(join(tmpdir(), "idu-test-run-"));
const isolatedHome = join(runFolder, "home");
const isolatedTemp = join(runFolder, "tmp");
mkdirSync(isolatedHome);
mkdirSync(isolatedTemp);

// The tests live under a temporary IDU_HOME, but the pilots' own Pi 1.10.0 stays in the
// real one: pass that place explicitly and read only from it.
const realIduHome = process.env.IDU_HOME || join(process.env.USERPROFILE || homedir(), ".idu");
const pilotsPiPackage = join(
	realIduHome,
	"pi-pilots",
	"1.10.0",
	"node_modules",
	"@earendil-works",
	"pi-coding-agent",
);

// A fleet worker runs this suite with IDU_WORKER=true. Passing it through made
// the tests that exercise the orchestrator-side MCP tools fail under the worker
// guard, which pushed workers to clear IDU_WORKER themselves, and they must
// never change it. Only the test child loses it; the worker's shell keeps it.
// The same goes for IDU_FLEET: the throwaway home has no fleet of that name.
// Inherited agent settings (OPENCODE_*, the engram read-only shim, worker stock) leak into tests and change what they see.
// Windows env names are case-insensitive, so match the key that way.
const testEnv = { ...process.env };
const inheritedShim = process.env.IDU_ENGRAM_SHIM_DIR?.trim();
for (const key of Object.keys(testEnv)) {
	const upper = key.toUpperCase();
	if (
		["IDU_WORKER", "IDU_FLEET", "IDU_HOME", "TEMP", "TMP", "TMPDIR", "NODE_TEST_CONTEXT", "IDU_ENGRAM_SHIM_DIR", "ENGRAM_BIN", "IDU_WORKER_STOCK", "IDU_WORKER_ENGRAM_WRITE", "IDU_REAL_ENGRAM_BIN"].includes(upper) ||
		// The task and the turn of the PODA that launched the worker: a test that starts agents would look for that task.
		/^PODA_(?:DO_|TERMINAL_ID$|TURN_ID$)/.test(upper) ||
		upper.startsWith("OPENCODE_")
	) {
		delete testEnv[key];
	}
}
// The shim directory was first on PATH in a worker; take it out too so a test that asks `where engram` finds the real one.
if (inheritedShim) {
	const shim = resolve(inheritedShim).toLowerCase();
	const pathKey = Object.keys(testEnv).find((key) => key.toUpperCase() === "PATH");
	if (pathKey) {
		const sep = process.platform === "win32" ? ";" : ":";
		testEnv[pathKey] = (testEnv[pathKey] ?? "")
			.split(sep)
			.filter((entry) => entry && resolve(entry).toLowerCase() !== shim)
			.join(sep);
	}
}
Object.assign(testEnv, { IDU_HOME: isolatedHome, IDU_PI_PILOTS_PACKAGE_DIR: pilotsPiPackage, TEMP: isolatedTemp, TMP: isolatedTemp, TMPDIR: isolatedTemp });

if (excluded.length > 0) {
	console.error(`Se dejan fuera ${excluded.length} pruebas compiladas sin fuente en test/: ${excluded.join(", ")}.`);
}
emitMarker({ type: "start", phase: "pruebas", files: files.length, excluded: excluded.length, excludedNames: excluded });

// A reporter of our own keeps every finished test and failure detail in a file, so a run cut by the limit still knows
// which test finished last, which files did not finish and what the assertion said.
const reporterPath = join(runFolder, "poda-reporter.mjs");
const reporterOut = join(runFolder, "poda-reporter.jsonl");
writeFileSync(
	reporterPath,
	`import { appendFileSync } from "node:fs";
const out = ${JSON.stringify(reporterOut)};
const write = (value) => { try { appendFileSync(out, JSON.stringify(value) + "\\n"); } catch {} };
export default async function* reporter(source) {
	for await (const event of source) {
		const d = event.data ?? {};
		if (event.type === "test:pass" || event.type === "test:fail") {
			const e = d.details?.error;
			const message = e ? (typeof e === "string" ? e : [e.message, e.cause?.message].filter(Boolean).join(": ")) : "";
			write({ type: event.type, name: d.name ?? "", file: d.file ?? "", kind: d.details?.type ?? "", skip: d.skip ?? false, todo: d.todo ?? false, error: String(message).slice(0, 4000) });
		} else if (event.type === "test:summary" && d.file) {
			write({ type: "summary", file: d.file });
		}
	}
}
`,
	"utf8",
);
writeFileSync(reporterOut, "");
const fileKey = (path) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
const compiledToSource = new Map(files.map((file) => [fileKey(file), sourceMap.get(basename(file)) ?? basename(file)]));
const readReporter = () => {
	try {
		return readFileSync(reporterOut, "utf8")
			.split(/\r?\n/)
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [JSON.parse(line)];
				} catch {
					return [];
				}
			});
	} catch {
		return [];
	}
};
const statsOf = (events) => {
	let lastFinished = null;
	let lastFinishedFile = null;
	let pass = 0;
	let fail = 0;
	let skipped = 0;
	let todo = 0;
	const failed = [];
	const empty = [];
	const skippedDetails = [];
	const todoDetails = [];
	const done = new Set();
	for (const event of events) {
		if (event.type === "summary" && event.file) done.add(fileKey(event.file));
		if (event.type !== "test:pass" && event.type !== "test:fail") continue;
		if (event.kind === "suite") continue;
		// Node gives a file without any test as one that passed: it proves nothing.
		if (event.type === "test:pass" && files.some((file) => basename(file) === basename(String(event.name)))) {
			empty.push(compiledToSource.get(fileKey(event.file)) ?? basename(String(event.name)));
			continue;
		}
		const source = compiledToSource.get(fileKey(event.file)) ?? null;
		if (event.skip !== false && event.skip !== undefined && event.skip !== null) {
			skipped += 1;
			skippedDetails.push({ name: event.name, file: source, reason: typeof event.skip === "string" ? event.skip : "sin motivo" });
		} else if (event.todo !== false && event.todo !== undefined && event.todo !== null) {
			todo += 1;
			todoDetails.push({ name: event.name, file: source, reason: typeof event.todo === "string" ? event.todo : "sin motivo" });
		} else if (event.type === "test:pass") pass += 1;
		else fail += 1;
		if (event.type === "test:fail" && event.error) failed.push({ name: event.name, error: event.error });
		lastFinished = event.name;
		lastFinishedFile = source;
	}
	const unfinished = files
		.filter((file) => !done.has(fileKey(file)))
		.map((file) => compiledToSource.get(fileKey(file)) ?? basename(file));
	return { lastFinished, lastFinishedFile, unfinished, failed, counts: { pass, fail, skipped, todo }, empty, skippedDetails, todoDetails };
};

// Options for `node --test` may follow the command, as in `--test-concurrency=6`.
const options = process.argv.slice(2).filter((arg) => !isTestFile(arg));
// A test that hangs fails by its name, instead of holding the whole run until somebody cuts it without knowing which one it was.
// The longest one takes about a minute.
if (!options.some((arg) => arg.startsWith("--test-timeout"))) options.unshift("--test-timeout=240000");
const userReporter = options.some((arg) => arg === "--test-reporter" || arg.startsWith("--test-reporter="));
const reporterArgs = [
	...(userReporter ? [] : ["--test-reporter=spec", "--test-reporter-destination=stdout"]),
	`--test-reporter=${pathToFileURL(reporterPath).href}`,
	"--test-reporter-destination=stderr",
];
const child = spawn(process.execPath, ["--test", ...reporterArgs, ...options, ...files], {
	stdio: ["ignore", "pipe", "pipe"],
	env: testEnv,
});
let phase = "pruebas";
let summarySeen = false;
const consume = (chunk, stream) => {
	try {
		stream.write(chunk);
	} catch {
		// The caller may have closed the pipe.
	}
	const text = String(chunk);
	for (const line of text.split(/\r?\n/)) {
		// The summary line means every test already ran; anything after it is closing.
		if (!summarySeen && /^\s*ℹ (?:tests|suites) \d+/.test(line)) {
			summarySeen = true;
			phase = "cierre";
			emitMarker({ type: "phase", phase });
		}
	}
};
child.stdout?.on("data", (chunk) => consume(chunk, process.stdout));
child.stderr?.on("data", (chunk) => consume(chunk, process.stderr));
// What a hung test left open (a timer, a socket) keeps its file alive after it failed. The run is then ended here, with its children,
// and it fails. Not with `--test-force-exit`: that one gives as good a run whose error came a moment after its last test.
const RUN_LIMIT_MS = Number(process.env.IDU_TEST_RUN_LIMIT_MS) || (process.env.CI ? 3_600_000 : 540_000);
let ended = false;
const limit = setTimeout(() => {
	ended = true;
	if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
	else {
		// The files that were running are its children, and would go on without it.
		const files = String(spawnSync("pgrep", ["-P", String(child.pid)], { encoding: "utf8" }).stdout ?? "").split(/\s+/).filter(Boolean).map(Number);
		child.kill("SIGKILL");
		for (const pid of files) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// It had ended.
			}
		}
	}
	// Read once it is stopped: on a busy machine the stop takes seconds, and what ended meanwhile was printed and missing here.
	const stats = statsOf(readReporter());
	emitMarker({ type: "cut", limitMs: RUN_LIMIT_MS, phase, ...stats });
	console.error(`La ejecución se cortó por el plazo del lanzador (${Math.round(RUN_LIMIT_MS / 1000)} s): una prueba dejó algo abierto o seguía corriendo.`);
}, RUN_LIMIT_MS);
let status = await new Promise((resolveStatus) => {
	child.once("error", (err) => {
		emitMarker({ type: "launcher-error", reason: err instanceof Error ? err.message : String(err) });
		resolveStatus(1);
	});
	child.once("exit", (code) => resolveStatus(ended ? 1 : code));
});
clearTimeout(limit);
if (!ended) {
	const stats = statsOf(readReporter());
	if (stats.empty.length > 0) console.error(`Archivos sin ninguna prueba: ${stats.empty.join(", ")}.`);
	// Skipped ones say why; a run where nothing was even tried is not a good one. With a reporter of the caller there may be nothing to count.
	if (status === 0 && !userReporter && stats.counts.pass + stats.counts.skipped + stats.counts.todo === 0) {
		console.error("No se ejecutó ninguna prueba.");
		status = 1;
	}
	emitMarker({ type: "result", code: status, phase, ...stats });
}
// A PowerShell that a test left starting makes its profile folders again up to a second after everything else ended.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
// Before leaving: `process.exit` inside a `try` never gets to its `finally`, and each run left its folder, with a copy of Node.
try {
	rmSync(runFolder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch {
	// A temp directory left behind is a nuisance, not a failure.
}
process.exit(status === null ? 1 : status);
