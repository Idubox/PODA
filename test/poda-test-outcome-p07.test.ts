/**
 * P07: `idu_do test` tells apart an assertion, a test that timed out, a run cut by the launcher limit, a user cancel,
 * Manos' own limit and a launcher failure. Fake projects and small limits only: no real suite, no network.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { callDelegateTool } from "../src/poda/terminal/delegate-server.js";
import { approveTest, MANOS_ENV } from "../src/poda/terminal/manos.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { buildTaskFingerprint, filePodaTaskStore } from "../src/poda/terminal/task-recovery.js";

const folder = (t: TestContext, prefix: string): string => {
	const path = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return path;
};
const resultText = (result: Awaited<ReturnType<typeof callDelegateTool>>): string => result.content[0]!.text;
const base = (dir: string, extra: Record<string, unknown> = {}) => ({
	port: { list: () => [], send: () => ({ cancel: () => {}, done: new Promise<never>(() => {}) }) },
	workingDir: dir,
	clean: true,
	manos: true,
	parent: "poda-terminal:p07:1",
	...extra,
});
function project(t: TestContext, scripts: Record<string, string>): { readonly dir: string; readonly home: string } {
	const dir = folder(t, "poda-p07-");
	const home = folder(t, "poda-p07-home-");
	const previous = { home: process.env.IDU_HOME, manos: process.env[MANOS_ENV] };
	process.env.IDU_HOME = home;
	delete process.env[MANOS_ENV];
	t.after(() => {
		if (previous.home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous.home;
		if (previous.manos === undefined) delete process.env[MANOS_ENV];
		else process.env[MANOS_ENV] = previous.manos;
	});
	writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", scripts }));
	for (const name of Object.keys(scripts)) approveTest(dir, name, home);
	return { dir, home };
}
const run = async (dir: string, name: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
	callDelegateTool({ action: "test", run: name }, base(dir, extra), signal ? { signal } : {});

test("P07: an assertion failure says its category, duration, phase and last finished test", async (t) => {
	const { dir } = project(t, { suite: "node --test test/a.test.mjs" });
	mkdirSync(join(dir, "test"));
	writeFileSync(
		join(dir, "test", "a.test.mjs"),
		'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("uno", () => {});\ntest("dos", () => { assert.equal(1, 2); });\n',
	);
	const got = await run(dir, "suite");
	const said = resultText(got);
	assert.equal(got.isError, true, said);
	const first = said.split(/\r?\n/)[0]!;
	assert.match(first, /^test suite: failed · categoría: fallo de aserción · \d+\.\d\d s \(\d+ ms\) · fase: pruebas · última prueba terminada: dos/, first);
	assert.match(said, /1 !== 2|Expected values to be strictly equal/, "the assertion detail is kept");
});

test("P07: a test that passed --test-timeout is told apart from an assertion and from Manos' own limit", async (t) => {
	const { dir } = project(t, { lento: "node --test --test-timeout=200 test/lento.test.mjs", sleep: 'node -e "setTimeout(()=>{}, 5000)"' });
	mkdirSync(join(dir, "test"));
	writeFileSync(join(dir, "test", "lento.test.mjs"), 'import test from "node:test";\ntest("lento", async () => { await new Promise((go) => setTimeout(go, 5000)); });\n');
	const timed = await run(dir, "lento");
	const timedText = resultText(timed);
	assert.equal(timed.isError, true, timedText);
	assert.match(timedText.split(/\r?\n/)[0]!, /^test lento: timed out · categoría: plazo de una prueba \(--test-timeout\) · \d+\.\d\d s \(\d+ ms\) · fase: pruebas/, timedText);
	const own = await run(dir, "sleep", { testTimeoutMs: 200 });
	const ownText = resultText(own);
	assert.equal(own.isError, true, ownText);
	assert.match(ownText.split(/\r?\n/)[0]!, /^test sleep: timed out · categoría: plazo propio de Manos · .* · fase: pruebas · limit 0 s, killed/, ownText);
});

test("P07: a run cut by the launcher limit keeps the phase, last test, unfinished files and the lost assertion", async (t) => {
	const { dir } = project(t, { suite: "node scripts/run-tests-isolated.mjs" });
	mkdirSync(join(dir, "scripts"), { recursive: true });
	mkdirSync(join(dir, "test"), { recursive: true });
	mkdirSync(join(dir, "dist", "test"), { recursive: true });
	writeFileSync(join(dir, "scripts", "run-tests-isolated.mjs"), readFileSync(join(process.cwd(), "scripts", "run-tests-isolated.mjs"), "utf8"));
	writeFileSync(join(dir, "test", "a.test.ts"), "// source placeholder\n");
	writeFileSync(join(dir, "test", "b.test.ts"), "// source placeholder\n");
	writeFileSync(
		join(dir, "dist", "test", "a.test.js"),
		'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("primero", () => {});\ntest("armario property", () => { assert.equal("a", "b"); });\n',
	);
	writeFileSync(join(dir, "dist", "test", "b.test.js"), 'import test from "node:test";\ntest("colgada", () => new Promise(() => {}));\n');
	const previous = process.env.IDU_TEST_RUN_LIMIT_MS;
	process.env.IDU_TEST_RUN_LIMIT_MS = "600";
	t.after(() => {
		if (previous === undefined) delete process.env.IDU_TEST_RUN_LIMIT_MS;
		else process.env.IDU_TEST_RUN_LIMIT_MS = previous;
	});
	const got = await run(dir, "suite");
	const said = resultText(got);
	assert.equal(got.isError, true, said);
	const first = said.split(/\r?\n/)[0]!;
	// The cut may come after the last test of `a` and before its process ends: it is then said as unfinished too, which is true.
	assert.match(first, /^test suite: failed · categoría: corte del lanzador por plazo · \d+\.\d\d s \(\d+ ms\) · fase: pruebas · última prueba terminada: armario property · archivos sin terminar: (?:test\/a\.test\.ts, )?test\/b\.test\.ts/, first);
	assert.match(said, /'a' !== 'b'|Expected values to be strictly equal|AssertionError/, "the assertion printed by node at the end is kept even when cut");
});

test("P07: a launcher that does not compile, does not start or has no file is a launcher failure, not an assertion", async (t) => {
	const { dir } = project(t, {
		compile: 'node -e "console.error(\'src/a.ts(1,1): error TS2304: Cannot find name x\'); process.exit(2)"',
		missing: "node no-existe-xyz.mjs",
	});
	for (const name of ["compile", "missing"]) {
		const got = await run(dir, name);
		const said = resultText(got);
		assert.equal(got.isError, true, said);
		assert.match(said.split(/\r?\n/)[0]!, new RegExp(`^test ${name}: failed · categoría: fallo del lanzador · .* · fase: compilación`), said);
	}
});

test("P07: cancelling by the user says cancelled and asks for nothing else", async (t) => {
	const { dir } = project(t, { sleep: 'node -e "setTimeout(()=>{}, 10000)"' });
	const controller = new AbortController();
	const pending = run(dir, "sleep", {}, controller.signal);
	setTimeout(() => controller.abort(), 250);
	const got = await pending;
	const said = resultText(got);
	assert.equal(got.isError, true, said);
	assert.match(said.split(/\r?\n/)[0]!, /^test sleep: cancelled · categoría: cancelado por el usuario · .* · fase: pruebas/, said);
});

test("P07: a run with no tests, or only a file that declares none, is not a pass", async (t) => {
	const { dir } = project(t, { vacio: "node --test", archivo: "node --test test/vacio.test.mjs" });
	const root = folder(t, "poda-p07-mem-");
	const store = filePodaTaskStore(dir, { root });
	const task = store.startTask({ brief: "sin pruebas", fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) }).task!;
	const ledger: { readonly kind?: string; readonly direct?: string; readonly ok?: boolean }[] = [];
	const options = base(dir, { taskId: task.id, taskStore: store, ledger: { record: (entry: { readonly kind?: string; readonly direct?: string; readonly ok?: boolean }) => void ledger.push(entry) } });
	const first = await run(dir, "vacio", options);
	const firstText = resultText(first);
	assert.equal(first.isError, true, firstText);
	assert.match(firstText.split(/\r?\n/)[0]!, /^test vacio: failed .*ninguna prueba llegó a ejecutarse/);
	mkdirSync(join(dir, "test"));
	writeFileSync(join(dir, "test", "vacio.test.mjs"), "export {};\n");
	const second = await run(dir, "archivo", options);
	const secondText = resultText(second);
	assert.equal(second.isError, true, secondText);
	assert.match(secondText.split(/\r?\n/)[0]!, /^test archivo: failed .*ninguna prueba llegó a ejecutarse/);
	assert.deepEqual(ledger.filter((entry) => entry.kind === "direct" && entry.direct === "test").map((entry) => entry.ok), [false, false]);
	const events = store.readEvents(task.id).filter((event) => event.type === "test");
	assert.deepEqual(events.map((event) => (event.data?.result as { ok?: boolean } | undefined)?.ok), [false, false]);
});

test("P07: a file without tests is recognized by the file that ran, not by how its name ends", async (t) => {
	const tap = "node --test --test-reporter=tap";
	const { dir } = project(t, {
		mjs: `${tap} test/vacio.mjs`,
		spec: "node --test --test-reporter=spec test/vacio.mjs",
		absoluto: `node -e "console.log('ok 1 - ' + require('path').resolve('test/vacio.mjs')); console.log('# tests 1'); console.log('# pass 1')"`,
		posix: `node -e "console.log('ok 1 - test/vacio.mjs'); console.log('# tests 1'); console.log('# pass 1')"`,
		dentro: `${tap} test/real.mjs`,
		datos: `${tap} test/datos.mjs`,
		mezcla: `${tap} test/vacio.mjs test/real.mjs`,
	});
	mkdirSync(join(dir, "test"));
	writeFileSync(join(dir, "test", "vacio.mjs"), "export {};\n");
	writeFileSync(join(dir, "test", "real.mjs"), 'import test from "node:test";\ntest("test/vacio.mjs", () => {});\ntest("suma", () => {});\n');
	writeFileSync(join(dir, "test", "datos.mjs"), 'import test from "node:test";\ntest("package.json", () => {});\n');
	for (const name of ["mjs", "spec", "absoluto", "posix"]) {
		const said = resultText(await run(dir, name));
		assert.match(said.split(/\r?\n/)[0]!, new RegExp(`^test ${name}: failed .*ninguna prueba llegó a ejecutarse`), said);
	}
	// The name of a file is a name like any other for a real test: with more tests, or when Node cannot run that file.
	for (const name of ["dentro", "datos", "mezcla"]) {
		const got = await run(dir, name);
		assert.match(resultText(got).split(/\r?\n/)[0]!, new RegExp(`^test ${name}: passed · categoría: correcto`), resultText(got));
	}
});

test("P07: a file name from another folder or a missing path is not a real test", async (t) => {
	const { dir } = project(t, {
		posixSinArchivo: `node -e "console.log('ok 1 - test/vacio.mjs'); console.log('# tests 1'); console.log('# pass 1')"`,
		subCarpeta: "cd sub && node --test test/vacio.mjs",
	});
	mkdirSync(join(dir, "sub", "test"), { recursive: true });
	writeFileSync(join(dir, "sub", "test", "vacio.mjs"), "export {};\n");
	for (const name of ["posixSinArchivo", "subCarpeta"]) {
		const said = resultText(await run(dir, name));
		assert.match(said.split(/\r?\n/)[0]!, new RegExp(`^test ${name}: failed .*ninguna prueba llegó a ejecutarse`), said);
	}
});

test("P07: a test revision captured at start is shared by both records and a file changed during the test is not proven", async (t) => {
	const { dir } = project(t, { test: "node sleeper.mjs" });
	writeFileSync(join(dir, "sleeper.mjs"), 'import { writeFileSync } from "node:fs";\nsetTimeout(() => writeFileSync("a.txt", "changed\\n"), 150);\nsetTimeout(() => {}, 450);\n');
	const root = folder(t, "poda-p07-mem-");
	const store = filePodaTaskStore(dir, { root });
	const task = store.startTask({ brief: "evidencia", fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) }).task!;
	const records: PodaDelegationRecord[] = [];
	const options = { taskId: task.id, taskStore: store, ledger: { record: (entry: PodaDelegationRecord) => void records.push(entry), history: () => records } };
	writeFileSync(join(dir, "a.txt"), "x\n");
	assert.ok(!(await callDelegateTool({ action: "edit", edit: { file: "a.txt", old: "x\n", new: "start\n" } }, base(dir, options))).isError);
	const tested = await run(dir, "test", options);
	assert.equal(tested.isError, undefined, resultText(tested));
	const ledgerTest = records.filter((entry) => entry.kind === "direct" && entry.direct === "test").at(-1)!;
	const event = store.readEvents(task.id).filter((one) => one.type === "test").at(-1)!;
	const result = event.data.result as { revision?: Record<string, string> };
	assert.deepEqual(ledgerTest.testRevision, result.revision);
	assert.equal(result.revision?.["a.txt"], undefined, "the file changed during the test is not proven");
});

test("P07: what PODA itself edits after its own test leaves the evidence out of date", async (t) => {
	const { dir } = project(t, { test: "node --test test/a.test.mjs", lint: 'node -e "process.exit(0)"' });
	const store = filePodaTaskStore(dir, { root: folder(t, "poda-p07-mem-") });
	const task = store.startTask({ brief: "evidencia", fingerprint: buildTaskFingerprint({ workingDir: dir, includeGit: false }) }).task!;
	const records: PodaDelegationRecord[] = [];
	const options = { taskId: task.id, taskStore: store, ledger: { record: (entry: PodaDelegationRecord) => void records.push(entry), history: () => records } };
	mkdirSync(join(dir, "test"));
	writeFileSync(join(dir, "test", "a.test.mjs"), 'import test from "node:test";\ntest("uno", () => {});\n');
	const evidence = () => store.getTask(task.id)!.evidence;
	const edit = async (oldText: string, newText: string) => assert.ok(!(await callDelegateTool({ action: "edit", edit: { file: "a.txt", old: oldText, new: newText } }, base(dir, options))).isError);
	await edit("", "uno\n");
	await run(dir, "lint", options);
	assert.equal(evidence(), "none");
	await run(dir, "test", options);
	assert.equal(evidence(), "verified");
	await run(dir, "lint", options);
	assert.equal(evidence(), "verified");
	await edit("uno", "dos");
	assert.equal(evidence(), "none");
});

test("run-tests-isolated cleans inherited agent variables and leaves out compiled tests without source", (t) => {
	const dir = folder(t, "poda-p07-runner-");
	mkdirSync(join(dir, "scripts"), { recursive: true });
	mkdirSync(join(dir, "test"), { recursive: true });
	mkdirSync(join(dir, "dist", "test"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
	writeFileSync(join(dir, "scripts", "run-tests-isolated.mjs"), readFileSync(join(process.cwd(), "scripts", "run-tests-isolated.mjs"), "utf8"));
	writeFileSync(join(dir, "test", "env.test.ts"), "// source placeholder\n");
	writeFileSync(
		join(dir, "dist", "test", "env.test.js"),
		`import test from "node:test";
import assert from "node:assert/strict";
test("clean env", () => {
	for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_OTHER", "IDU_ENGRAM_SHIM_DIR", "ENGRAM_BIN", "IDU_WORKER_STOCK", "PODA_TERMINAL_ID", "PODA_TURN_ID", "PODA_DO_TASK_ID"]) assert.equal(process.env[key], undefined, key);
	assert.equal(process.env.PODA_MODEL_SEED, "7", "what the caller sets for a test arrives");
	assert.equal((process.env.PATH ?? "").toLowerCase().includes("readonly-engram-bin"), false, 'the shim directory is out of PATH');
});
`,
	);
	// Compiled file whose source was deleted: it would fail if the launcher ran it.
	writeFileSync(join(dir, "dist", "test", "zz-orphan.test.js"), 'import test from "node:test";\ntest("orphan", () => { throw new Error("must not run"); });\n');
	const shimDir = folder(t, "readonly-engram-bin-");
	const env: NodeJS.ProcessEnv = {
		...process.env,
		OPENCODE_CONFIG: "C:/real/opencode.json",
		OPENCODE_CONFIG_CONTENT: "{}",
		OPENCODE_OTHER: "x",
		IDU_ENGRAM_SHIM_DIR: shimDir,
		ENGRAM_BIN: join(shimDir, "engram.exe"),
		IDU_WORKER_STOCK: "1",
		PODA_TERMINAL_ID: "real-screen",
		PODA_TURN_ID: "1",
		PODA_DO_TASK_ID: "real-task",
		PODA_MODEL_SEED: "7",
		PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}`,
	};
	const out = spawnSync(process.execPath, ["scripts/run-tests-isolated.mjs"], { cwd: dir, env, encoding: "utf8", timeout: 120_000, windowsHide: true });
	const said = `${out.stdout}${out.stderr}`;
	assert.equal(out.status, 0, said);
	assert.match(said, /Se dejan fuera 1 pruebas compiladas sin fuente en test\/: zz-orphan\.test\.js/);
	assert.doesNotMatch(said, /must not run/, "the orphan compiled test never ran");
	assert.match(said, /"pass":1/);
	const again = () => {
		const one = spawnSync(process.execPath, ["scripts/run-tests-isolated.mjs"], { cwd: dir, env, encoding: "utf8", timeout: 120_000, windowsHide: true });
		return { status: one.status, said: `${one.stdout}${one.stderr}` };
	};
	// A test that was written and not compiled is not left out in silence.
	writeFileSync(join(dir, "test", "nueva.test.ts"), "// source placeholder\n");
	const left = again();
	assert.equal(left.status, 1, left.said);
	assert.match(left.said, /Tests not compiled: nueva\.test\.ts/);
	rmSync(join(dir, "test", "nueva.test.ts"));
	// Files without any test: Node says that they passed, and nothing was tried.
	writeFileSync(join(dir, "dist", "test", "env.test.js"), "export {};\n");
	const none = again();
	assert.equal(none.status, 1, none.said);
	assert.match(none.said, /No se ejecutó ninguna prueba/);
});

test("P07: a descriptive TAP test name ending in a code extension is a real test", async (t) => {
	const { dir } = project(t, { descriptivo: `node -e "console.log('ok 1 - parser acepta .ts'); console.log('# tests 1'); console.log('# pass 1')"` });
	const got = await run(dir, "descriptivo");
	const said = resultText(got);
	assert.match(said.split(/\r?\n/)[0]!, /^test descriptivo: passed · categoría: correcto/, said);
});

test("P07: a test that names a test file in its sentence is a real test, and a file without tests is not", async (t) => {
	const script = (name: string): string => `node -e "console.log('ok 1 - ${name}'); console.log('# tests 1'); console.log('# pass 1')"`;
	const { dir } = project(t, { frase: script("parser acepta algo.test.ts"), archivo: script("algo.test.js") });
	const sentence = resultText(await run(dir, "frase"));
	assert.match(sentence.split(/\r?\n/)[0]!, /^test frase: passed · categoría: correcto/, sentence);
	const file = resultText(await run(dir, "archivo"));
	assert.doesNotMatch(file.split(/\r?\n/)[0]!, /passed · categoría: correcto/, file);
});
