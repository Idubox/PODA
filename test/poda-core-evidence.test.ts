/** What PODA knows of a run is the same for a CLI and for an API, and never what the agent says of itself. Nothing here talks to a provider. */
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { safeGitEnvAsync } from "../src/git-safe.js";
import { apiEngine } from "../src/poda/core/api-engine.js";
import { ProviderError, type ModelAnswer, type ModelRequest } from "../src/poda/core/chat-provider.js";
import { executionsOf, executionTable, type CoreExecution } from "../src/poda/core/evidence.js";
import { withPodaCore } from "../src/poda/core/port.js";
import { watchTree } from "../src/poda/core/tree-seen.js";
import type { PodaAgentInfo, PodaAgentPort } from "../src/poda/terminal/agents.js";
import { gitInAsync } from "../src/poda/terminal/audit-evidence.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { readPodaDelegations, type PodaDelegationRecord, type PodaTreeSeen } from "../src/poda/terminal/delegations.js";
import { AUDIT_COMPLETE } from "../src/poda/terminal/learning.js";
import { mayExist } from "../src/poda/terminal/process-kill.js";
import { buildTaskFingerprint, filePodaTaskStore, hashTaskFiles, openWriters } from "../src/poda/terminal/task-recovery.js";
import { account, configOf, FAKE_KEY, fakePort, KEY_ENV, profile } from "./poda-core-fakes.js";

const TASK = "Dónde se define el saludo y por dónde pasa";
const git = (cwd: string, ...args: readonly string[]): void => {
	const ran = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", windowsHide: true });
	assert.equal(ran.status, 0, ran.stderr);
};
/** A project with one commit, and nothing changed. */
function project(t: TestContext): { readonly root: string; readonly logs: string; readonly write: (path: string, text: string) => void } {
	const base = mkdtempSync(join(tmpdir(), "poda-core-evidencia-"));
	t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
	const root = join(base, "proyecto");
	mkdirSync(join(root, "src"), { recursive: true });
	mkdirSync(join(root, "test"));
	const write = (path: string, text: string): void => writeFileSync(join(root, path), text);
	write("src/saludo.ts", "export const saludo = () => \"hola\";\n");
	write("src/otro.ts", "export const otro = 1;\n");
	write("test/saludo.test.ts", "// prueba\n");
	write(".gitignore", "*.log\n");
	git(root, "init", "-q");
	git(root, "config", "core.autocrlf", "false");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "uno");
	return { root, logs: join(base, "logs"), write };
}

type Step = Partial<ModelAnswer> | Error | ((request: ModelRequest) => Promise<ModelAnswer>);
const answer = (over: Partial<ModelAnswer>): ModelAnswer => ({ text: "", calls: [], finish: "stop", servedModel: "modelo-a", account: account(100, 10), ...over });
const asks = (name: string, args: object): Partial<ModelAnswer> => ({ calls: [{ id: `${name}1`, name, args: JSON.stringify(args) }], finish: "tools" });

/** `idu_do` with both ways of working: what the model of one says, step by step, and what the CLI of the other does. */
function both(where: ReturnType<typeof project>, steps: readonly Step[], cli: Parameters<typeof fakePort>[0] = {}, on = true) {
	const records: PodaDelegationRecord[] = [];
	const seen: ModelRequest[] = [];
	const engine = apiEngine({
		journalDir: where.logs,
		provider: () => async (request) => {
			const step = steps[seen.length] ?? assert.fail("nobody expected another request");
			seen.push({ ...request, messages: structuredClone(request.messages) as ModelRequest["messages"] });
			if (step instanceof Error) throw step;
			return typeof step === "function" ? step(request) : answer(step);
		},
	});
	const port: PodaAgentPort = withPodaCore(fakePort(cli), { engine, config: () => (on ? configOf(profile()) : { state: "off" }), env: { [KEY_ENV]: FAKE_KEY } });
	let turn = 0;
	const ask = async (agent: string, more: object = {}): Promise<string> => {
		const options = { port, workingDir: where.root, clean: true, parent: `poda-terminal:t:${++turn}`, floor: "normal", ledger: { record: (one: PodaDelegationRecord) => void records.push({ ...one, v: 1, at: new Date(Date.now() + turn).toISOString() }), recent: () => [], history: () => records } } as unknown as DelegateToolOptions;
		return (await callDelegateTool({ need: TASK, agent, ...more }, options)).content[0]!.text;
	};
	return { ask, records, seen, runs: () => executionsOf(records) };
}
const scopeOf = (run: CoreExecution) => (run.scope.known ? run.scope.value : assert.fail(run.scope.why));
const changedIn = (run: CoreExecution): readonly string[] => [...scopeOf(run).added, ...scopeOf(run).modified, ...scopeOf(run).deleted];
const READS: readonly Step[] = [asks("search", { text: "saludo" }), asks("read", { path: "src/saludo.ts" }), { text: "Se define en src/saludo.ts:1." }];

test("evidence: the same request by an API and by a CLI leaves the same kind of record, with nothing changed in either because it was looked at", async (t) => {
	const where = project(t);
	const both1 = both(where, READS);
	await both1.ask("core.lectura");
	await both1.ask("explore-1");
	const [api, cli] = both1.runs() as [CoreExecution, CoreExecution];
	assert.deepEqual([api.engine, cli.engine], ["api", "cli"]);
	assert.equal(api.task, cli.task);
	assert.deepEqual(Object.keys(api), Object.keys(cli));
	for (const run of [api, cli]) {
		assert.deepEqual([run.outcome, run.stop, run.attempt, run.replaces, run.couldWrite], ["finished", "by itself", { known: true, value: 1 }, null, { known: true, value: false }]);
		assert.deepEqual([changedIn(run), scopeOf(run).unsure, scopeOf(run).shared], [[], [], false]);
		assert.ok(run.revision.known && run.revision.value.from === run.revision.value.to && /^[0-9a-f]{12}$/.test(run.revision.value.from));
		assert.equal(run.checks.state, "finished", "nobody looked at the work");
	}
	assert.deepEqual([api.effective.model, api.answeredBy, cli.effective.model, cli.answeredBy].map((one) => one.known && one.value), ["simulado/modelo-a", "modelo-a", "anthropic/modelo-cli", "modelo-cli"]);
	// Three requests of 100 and 10, and one run of 10 and 2: once each. What nobody said is not a zero.
	assert.deepEqual([api.spend.newInput, api.spend.output, cli.spend.newInput, cli.spend.output].map((one) => one.known && one.value), [300, 30, 10, 2]);
	for (const run of [api, cli]) assert.deepEqual([run.spend.cacheWrite.known, run.spend.cost.known, run.spend.charged.known, run.spend.partial], [false, false, false, false]);
	const table = executionTable([{ name: "PODA Core", run: api }, { name: "CLI simulada", run: cli }]);
	assert.match(table, /\| Archivos que cambiaron \| ninguno, comprobado \| ninguno, comprobado \|/);
	for (const record of both1.records) assert.ok(!table.includes(record.runId!) && !table.includes(record.needHash) && !table.includes(where.root));
	t.diagnostic(`\n${table}`);
});

test("evidence: who cannot write is refused by one way and seen by the other, and none verifies itself", async (t) => {
	const where = project(t);
	const said = `${AUDIT_COMPLETE}`;
	const both1 = both(where, [asks("write", { path: "src/saludo.ts", text: "x" }), { text: said }], async () => {
		where.write("test/saludo.test.ts", "// ya no prueba nada\n");
		where.write("src/nuevo.ts", "export {};\n");
		return { text: said };
	});
	const byApi = await both1.ask("core.lectura");
	assert.ok(!/Aviso/.test(byApi), byApi);
	assert.match(both1.seen[1]!.messages.at(-1)!.content, /No permitido/);
	const byCli = await both1.ask("explore-1");
	assert.match(byCli, /Aviso: explore-1 solo podía leer y, mientras trabajaba, cambiaron 2 archivos del proyecto: src\/nuevo\.ts, test\/saludo\.test\.ts\. No consta quién lo hizo/);
	const [api, cli] = both1.runs() as [CoreExecution, CoreExecution];
	assert.deepEqual([changedIn(api), changedIn(cli)], [[], ["src/nuevo.ts", "test/saludo.test.ts"]]);
	assert.deepEqual(scopeOf(cli).kinds, { test: ["test/saludo.test.ts"], config: [], runner: [], verifier: [] });
	assert.ok(cli.revision.known && cli.revision.value.from !== cli.revision.value.to);
	// The first one answered without having read anything, so it did not even finish.
	assert.deepEqual([api.outcome, api.checks.state, cli.outcome, cli.checks.state], ["incomplete", "none", "finished", "finished"], "however well they speak of their own work");
});

test("evidence: a stop, an answer that never came and an end that nobody confirmed stay as what they are, in both ways", async (t) => {
	const where = project(t);
	const hangs = (request: ModelRequest): Promise<ModelAnswer> => new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason as Error)));
	const stopped = both(where, [hangs], async (cancelled) => (await cancelled, { ok: false, outcome: "stopped", stop: "stopped", account: null, tokens: null }));
	await stopped.ask("core.lectura", { maxSeconds: 1 });
	await stopped.ask("explore-1", { maxSeconds: 1 });
	for (const run of stopped.runs()) {
		assert.deepEqual([run.outcome, run.stop, run.checks.state, changedIn(run)], ["stopped", "stopped", "none", []], run.engine);
		assert.deepEqual([run.spend.newInput.known, run.spend.output.known, run.spend.partial], [false, false, true], run.engine);
	}
	const lost = both(where, [asks("read", { path: "src/saludo.ts" }), new ProviderError("Se cortó", true, "PROVIDER_UNAVAILABLE", "provider_or_account")], { ok: false, outcome: "unknown", stop: "unconfirmed" });
	await lost.ask("core.lectura");
	await lost.ask("explore-1");
	const [api, cli] = lost.runs() as [CoreExecution, CoreExecution];
	assert.deepEqual([api.outcome, api.stop, api.spend.partial, api.spend.newInput], ["unknown", "unknown", true, { known: true, value: 100 }]);
	assert.deepEqual([cli.outcome, cli.stop, cli.scope], ["unknown", "unknown", { known: false, why: "puede seguir trabajando" }]);
	assert.ok(cli.missing.some((one) => /^qué cambió: puede seguir trabajando$/.test(one)));
});

test("evidence: the same request again says which one it replaces, and each has only its own spend", async (t) => {
	const where = project(t);
	const fails = new ProviderError("No", false, "RATE_LIMITED", "provider_or_account");
	const again = both(where, [asks("read", { path: "src/saludo.ts" }), fails, asks("read", { path: "src/saludo.ts" }), fails, ...READS]);
	for (let turn = 0; turn < 3; turn++) await again.ask("core.lectura");
	const runs = again.runs();
	assert.deepEqual(runs.map((run) => run.attempt), [1, 2, 3].map((value) => ({ known: true, value })));
	assert.deepEqual(runs.map((run) => run.replaces), [null, runs[0]!.run, runs[1]!.run]);
	assert.deepEqual(runs.map((run) => run.spend.newInput.known && run.spend.newInput.value), [100, 100, 300]);
	// The one before is no longer in the record.
	const [last] = executionsOf(again.records.slice(-1));
	assert.ok(!last!.attempt.known && /al menos 2/.test(last!.attempt.why));
});

test("evidence: off, nobody looks at the project and nothing is written of it", async (t) => {
	const off = both(project(t), [], {}, false);
	await off.ask("explore-1");
	assert.ok(!("seen" in off.records[0]!));
	assert.deepEqual(off.runs()[0]!.scope, { known: false, why: "nadie miró el proyecto en esa ejecución" });
});

const HASH = "5:aaaaaaaaaaaaaaaa";
const recordOf = (over: Partial<PodaDelegationRecord>): PodaDelegationRecord => ({ v: 1, at: "2026-01-01T10:00:00.000Z", kind: "run", parent: "poda-terminal:t:1", asked: "work-1", slot: "work-1", words: [], needHash: "h", files: 0, labels: [], runId: "R1", harness: "codex", model: "m", ok: true, outcome: "finished", wrote: true, project: "p", ...over });

test("evidence: verified takes that somebody else looked at all that was seen to change, and a record from before is not made so now", () => {
	const tree = (over: Partial<PodaTreeSeen> = {}): PodaTreeSeen => ({ from: "a", to: "b", added: [], modified: ["src/a.ts"], deleted: [], fileHashes: { "src/a.ts": HASH }, ...over });
	const audit = recordOf({ at: "2026-01-01T11:00:00.000Z", asked: "audit-1", slot: "audit-1", runId: "R2", harness: "claude", wrote: false, clean: true, verdict: "clean", reviewed: ["R1"], evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": HASH } } });
	const work = (over: Partial<PodaDelegationRecord>) => executionsOf([recordOf({ changed: ["src/a.ts"], fileHashes: { "src/a.ts": HASH }, ...over }), audit])[0]!;
	const whole = work({ seen: tree() });
	assert.deepEqual([whole.checks.state, whole.checks.print.known, whole.checks.audited?.covered], ["verified", true, 1]);
	assert.equal(work({}).checks.state, "audited", "from before");
	assert.equal(work({ seen: { unknown: "git no contestó" } }).checks.state, "audited");
	assert.equal(work({ seen: { from: "a", to: "b", added: [], modified: ["src/a.ts"], deleted: [] } }).checks.state, "audited", "without the final fingerprints");
	assert.equal(work({ fileHashes: { "src/a.ts": "otra" }, seen: tree() }).checks.state, "audited", "the final fingerprints do not match what the record used");
	assert.equal(work({ seen: tree({ shared: true }) }).checks.state, "audited", "another writer was at work");
	assert.equal(work({ seen: tree({ added: ["package.json"] }) }).checks.state, "audited", "it changed more than what was looked at");
	assert.equal(work({ seen: tree({ unsure: ["grande.bin"] }) }).checks.state, "audited");
	assert.equal(executionsOf([recordOf({ changed: ["src/a.ts"], fileHashes: { "src/a.ts": HASH }, seen: tree() })])[0]!.checks.state, "finished", "nobody looked");
	const caseAudit = recordOf({ at: "2026-01-01T11:00:00.000Z", asked: "audit-1", slot: "audit-1", runId: "R3", harness: "claude", wrote: false, clean: true, verdict: "clean", reviewed: ["R1"], evidence: { files: ["src/A.ts"], coverage: "full", hashes: { "src/A.ts": HASH } } });
	const collision = executionsOf([recordOf({ changed: ["src/A.ts"], fileHashes: { "src/a.ts": HASH }, seen: tree({ modified: ["src/A.ts"], fileHashes: { "src/A.ts": HASH } }) }), caseAudit])[0]!;
	assert.equal(collision.checks.state, "audited", "names that differ only by case do not verify");

	const [kinds] = executionsOf([recordOf({ seen: tree({ modified: ["package.json", "scripts/verify-all.mjs", ".github/workflows/ci.yml", "src/clock.ts", "src/a.spec.ts", "pnpm-lock.yaml"] }) })]);
	assert.deepEqual(scopeOf(kinds!).kinds, { test: ["src/a.spec.ts"], config: ["package.json", ".github/workflows/ci.yml", "pnpm-lock.yaml"], runner: ["package.json", "scripts/verify-all.mjs", ".github/workflows/ci.yml"], verifier: ["scripts/verify-all.mjs", ".github/workflows/ci.yml"] });
});

test("evidence: what was paid is told apart from a price and from a quota", () => {
	const costs = { ...account(10, 2), costUsd: 0.5, costOrigin: "x" };
	const rate = { source: "models.dev", list: "x", own: true, model: "m", at: "2026-01-01", in: 1, out: 1, read: null } as const;
	const source = (billing: "api" | "subscription") => ({ provider: "x", account: "c", group: "c", billing });
	const of = (over: Partial<PodaDelegationRecord>) => executionsOf([recordOf(over)])[0]!.spend;
	const paid = of({ accounting: costs, source: source("api") });
	assert.deepEqual(paid.cost, { known: true, value: { kind: "reported", usd: 0.5 } });
	assert.equal(paid.charged.known, false, "a price said by the provider is not a charge");
	assert.match(paid.charged.why, /precio dicho no es un cobro/);
	assert.equal(of({ accounting: costs, source: source("subscription") }).charged.known, false, "it is what it would have cost");
	const guessed = of({ accounting: costs, rate, source: source("api") });
	assert.deepEqual([guessed.cost.known && guessed.cost.value.kind, guessed.charged.known], ["estimated", false]);
	assert.deepEqual([of({}).newInput.known, of({}).partial, of({ accounting: costs, unreported: 2 }).partial], [false, true, true]);
});

test("evidence: what changed in the project is seen however it was done", async (t) => {
	const where = project(t);
	const during = async (work: () => void, dir = where.root): Promise<PodaTreeSeen> => {
		const since = await watchTree(dir);
		work();
		const seen = await since();
		return "unknown" in seen ? assert.fail(seen.unknown) : seen;
	};
	const lists = ({ added, modified, deleted }: PodaTreeSeen) => [added, modified, deleted];
	assert.deepEqual(lists(await during(() => { where.write("src/año 1.ts", "1\n"); where.write("src/otro.ts", "2\n"); rmSync(join(where.root, "src/saludo.ts")); where.write("x.log", "git no lo mira"); })), [["src/año 1.ts"], ["src/otro.ts"], ["src/saludo.ts"]]);
	// With those changes already there.
	const same = await during(() => {});
	assert.deepEqual([lists(same), same.from === same.to, /\+/.test(same.from)], [[[], [], []], true, true]);
	assert.deepEqual(lists(await during(() => { where.write("src/otro.ts", "3\n"); rmSync(join(where.root, "src/año 1.ts")); where.write("src/saludo.ts", "otra vez\n"); })), [["src/saludo.ts"], ["src/otro.ts"], ["src/año 1.ts"]]);
	// A commit of what was there changes no file; one of what is new, does.
	const committed = await during(() => { git(where.root, "add", "-A"); git(where.root, "commit", "-q", "-m", "dos"); });
	assert.deepEqual([lists(committed), committed.from === committed.to], [[[], [], []], false]);
	assert.deepEqual(lists(await during(() => { where.write("src/otro.ts", "4\n"); where.write("src/mas.ts", "5\n"); git(where.root, "add", "-A"); git(where.root, "commit", "-q", "-m", "tres"); })), [["src/mas.ts"], ["src/otro.ts"], []]);
	assert.deepEqual(lists(await during(() => { where.write("src/otro.ts", "6\n"); where.write("test/fuera.ts", ""); }, join(where.root, "src"))), [[], ["otro.ts"], []], "of its folder alone");
	const plain = mkdtempSync(join(tmpdir(), "poda-core-sin-git-"));
	t.after(() => rmSync(plain, { recursive: true, force: true }));
	assert.deepEqual(await (await watchTree(plain))(), { unknown: "la carpeta no es de git" });
	// Before its first commit.
	git(plain, "init", "-q");
	writeFileSync(join(plain, "a.ts"), "1");
	assert.deepEqual(lists(await during(() => { writeFileSync(join(plain, "a.ts"), "2"); writeFileSync(join(plain, "b.ts"), "2"); }, plain)), [["b.ts"], ["a.ts"], []]);
});

test("delegations: a malformed seen only turns that record unknown and the others stay", (t) => {
	const base = mkdtempSync(join(tmpdir(), "poda-core-seen-"));
	t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
	const path = join(base, "delegations.jsonl");
	const good: PodaTreeSeen = { from: "a", to: "b", added: ["x"], modified: [], deleted: [], fileHashes: { x: HASH } };
	const line = (id: string, seen: unknown): string => JSON.stringify({ ...recordOf({ runId: id }), seen });
	writeFileSync(
		path,
		[
			line("R1", {}),
			line("R2", "error"),
			line("R3", { from: "a", to: "b", added: [1], modified: [], deleted: [] }),
			line("R4", { from: "a", to: "b", added: [], modified: [], deleted: [], unsure: [2] }),
			line("R5", good),
			line("R6", { unknown: "sin git" }),
		].join("\n") + "\n",
	);
	const read = readPodaDelegations(path);
	assert.deepEqual(read.map((one) => one.runId), ["R1", "R2", "R3", "R4", "R5", "R6"]);
	for (const one of read.slice(0, 4)) {
		assert.ok(one.seen && "unknown" in one.seen);
		assert.match(one.seen.unknown, /no se pudo leer/);
	}
	assert.deepEqual(read[4]!.seen, good);
	assert.deepEqual(read[5]!.seen, { unknown: "sin git" });
});

test("tree-seen: the final picture carries the fingerprints of what changed, like the record uses", async (t) => {
	const where = project(t);
	const since = await watchTree(where.root);
	where.write("src/otro.ts", "cambiado\n");
	const seen = await since();
	assert.ok(!("unknown" in seen));
	assert.deepEqual(seen.fileHashes, hashTaskFiles(where.root, ["src/otro.ts"]));
});

test("tree-seen: a picture that changes while it is taken is unknown after one retry", async (t) => {
	const where = project(t);
	writeFileSync(join(where.root, "grande.bin"), Buffer.alloc(8 * 1024 * 1024, 7));
	where.write("src/otro.ts", "0\n");
	const since = await watchTree(where.root);
	let n = 0;
	const timer = setInterval(() => {
		n += 1;
		try {
			where.write("src/otro.ts", `${n}\n`);
		} catch {
			// A read and a write at once may fail on Windows: the next tick tries again.
		}
	}, 1);
	try {
		const seen = await since();
		assert.ok("unknown" in seen, JSON.stringify(seen));
		assert.match(seen.unknown, /cambió mientras se miraba/);
	} finally {
		clearInterval(timer);
	}
});

test("tree-seen: looking is asynchronous and over its time or byte limit it is unknown", async (t) => {
	const where = project(t);
	where.write("src/otro.ts", "contenido que cambia\n");
	const timed = await watchTree(where.root, { ms: 0 });
	const late = await timed();
	assert.ok("unknown" in late);
	assert.match(late.unknown, /tardó más de/);
	const overBytes = await watchTree(where.root, { bytes: 1 });
	const tooMuch = await overBytes();
	assert.ok("unknown" in tooMuch);
	assert.match(tooMuch.unknown, /bytes/);
	writeFileSync(join(where.root, "grande.bin"), Buffer.alloc(4 * 1024 * 1024, 1));
	const order: string[] = [];
	const tick = new Promise<void>((resolve) => setTimeout(() => { order.push("tick"); resolve(); }, 0));
	const watching = watchTree(where.root).then(async (since) => { order.push("watch"); await since(); });
	await Promise.all([tick, watching]);
	assert.equal(order[0], "tick", "the event loop is not blocked while the project is read");
});

test("tree-seen: a clean file removed from the index with the same content is not modified", async (t) => {
	const where = project(t);
	git(where.root, "rm", "--cached", "src/saludo.ts");
	const since = await watchTree(where.root);
	const seen = await since();
	assert.ok(!("unknown" in seen));
	assert.deepEqual([seen.added, seen.modified, seen.deleted], [[], [], []]);
	assert.equal(seen.from, seen.to);
	const since2 = await watchTree(where.root);
	where.write("src/saludo.ts", "otra cosa\n");
	const seen2 = await since2();
	assert.ok(!("unknown" in seen2));
	assert.deepEqual([seen2.added, seen2.modified, seen2.deleted], [[], ["src/saludo.ts"], []]);
});

test("tree-seen: a HEAD that cannot be read is not a repository without commits", async (t) => {
	const where = project(t);
	writeFileSync(join(where.root, ".git", "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
	const seen = await (await watchTree(where.root))();
	assert.ok("unknown" in seen);
	assert.match(seen.unknown, /HEAD/);
	assert.ok(!/sin commits/.test(seen.unknown));
});

test("evidence: the table hides secrets and absolute paths from outside fields and headers", () => {
	const secret = "sk-proj-abcdefghijklmnopqrstuv";
	const win = "C:\\Users\\alice\\secreto.txt";
	const posix = "/home/alice/secreto.txt";
	const run = executionsOf([
		recordOf({
			reportedModel: `modelo ${secret} ${win}`,
			harness: `cli ${posix}`,
			model: `m ${secret}`,
			seen: { unknown: `falló en ${win} y ${posix}` },
		}),
	])[0]!;
	const table = executionTable([{ name: `PODA ${secret} ${win} ${posix}`, run }, { name: `PODA ${secret}`, run }]);
	assert.ok(!table.includes(secret));
	assert.ok(!table.includes("C:\\Users\\alice"));
	assert.ok(!table.includes("/home/alice"));
	assert.match(table, /\[oculto\]/);
	assert.match(table, /\[REDACTED/);
	assert.match(table, /\[ruta\]/);
});

test("evidence: the table only says checked when all four lists are empty", () => {
	const run = executionsOf([recordOf({ seen: { from: "a", to: "b", added: [], modified: [], deleted: [], unsure: ["grande.bin"] } })])[0]!;
	const table = executionTable([{ name: "x", run }]);
	assert.match(table, /\| Archivos que cambiaron \| ninguno; 1 sin poder saberlo \|/);
	assert.ok(!/ninguno, comprobado; 1 sin poder saberlo/.test(table));
});

test("evidence: the initial picture is taken after waiting for quota, so a file made meanwhile is not attributed to the agent", async (t) => {
	const where = project(t);
	const records: PodaDelegationRecord[] = [];
	let wrote = false;
	let watchSawFile: boolean | null = null;
	const port: PodaAgentPort = {
		...fakePort(),
		watch: async (dir) => {
			watchSawFile = existsSync(join(dir, "del usuario.txt"));
			return watchTree(dir);
		},
	};
	const options = {
		port,
		workingDir: where.root,
		clean: true,
		parent: "poda-terminal:t:1",
		floor: "normal",
		limits: {
			readQuota: async () => {
				if (!wrote) {
					wrote = true;
					await new Promise((resolve) => setTimeout(resolve, 20));
					where.write("del usuario.txt", "mío\n");
				}
				return null;
			},
		},
		ledger: { record: (one: PodaDelegationRecord) => void records.push({ ...one, v: 1, at: new Date().toISOString() }), recent: () => [], history: () => records },
	} as unknown as DelegateToolOptions;
	const result = await callDelegateTool({ need: TASK, agent: "explore-1" }, options);
	assert.match(result.content[0]!.text, /Se define/);
	assert.equal(wrote, true);
	assert.equal(watchSawFile, true, "the snapshot is taken after the quota wait");
	const seen = records.find((one) => one.kind === "run")?.seen;
	assert.ok(seen && !("unknown" in seen));
	assert.deepEqual([...seen.added, ...seen.modified, ...seen.deleted], []);
});

test("evidence: a watch that throws leaves unknown and the agent still runs and is recorded", async (t) => {
	const where = project(t);
	const ask = async (watch: NonNullable<PodaAgentPort["watch"]>) => {
		const records: PodaDelegationRecord[] = [];
		const port: PodaAgentPort = { ...fakePort(), watch };
		const options = {
			port,
			workingDir: where.root,
			clean: true,
			parent: "poda-terminal:t:1",
			floor: "normal",
			ledger: { record: (one: PodaDelegationRecord) => void records.push({ ...one, v: 1, at: new Date().toISOString() }), recent: () => [], history: () => records },
		} as unknown as DelegateToolOptions;
		const result = await callDelegateTool({ need: TASK, agent: "explore-1" }, options);
		return { result, run: records.find((one) => one.kind === "run") };
	};
	const initial = await ask(() => {
		throw new Error("boom");
	});
	assert.match(initial.result.content[0]!.text, /Se define/);
	assert.deepEqual(initial.run?.seen, { unknown: "no se pudo mirar el proyecto" });
	const final = await ask(async () => async () => {
		throw new Error("boom");
	});
	assert.match(final.result.content[0]!.text, /Se define/);
	assert.deepEqual(final.run?.seen, { unknown: "no se pudo mirar el proyecto" });
});

test("evidence: a watch that takes long and is cancelled starts nothing, frees the slot and leaves no writer open", async (t) => {
	const where = project(t);
	mkdirSync(where.logs, { recursive: true });
	const store = filePodaTaskStore(where.root, { root: where.logs });
	const task = store.startTask({ brief: "cancelar mientras se mira", fingerprint: buildTaskFingerprint({ workingDir: where.root, includeGit: false }) }).task!;
	const records: PodaDelegationRecord[] = [];
	const agent: PodaAgentInfo = { slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true };
	const base = fakePort();
	let sent = 0;
	let watchStarted!: () => void;
	const started = new Promise<void>((resolve) => (watchStarted = resolve));
	let releaseWatch!: () => void;
	const gate = new Promise<void>((resolve) => (releaseWatch = resolve));
	const port: PodaAgentPort = {
		...base,
		list: () => [agent],
		resolveProfile: () => ({ slot: "work-1", harness: "opencode", model: "m1", canWrite: true }),
		watch: async () => {
			watchStarted();
			await gate;
			return async () => ({ unknown: "no se miró" });
		},
		send: (...args) => {
			sent += 1;
			return base.send(...args);
		},
	};
	const busy = new Map<string, number>();
	const writing = { count: 0 };
	const startedCount = { count: 0 };
	const options = {
		port,
		workingDir: where.root,
		clean: false,
		parent: "poda-terminal:t:1",
		started: startedCount,
		active: new Set(),
		runs: new Map(),
		busy,
		answered: new Map(),
		closed: { value: false },
		writing,
		taskId: task.id,
		taskStore: store,
		ledger: { record: (one: PodaDelegationRecord) => void records.push({ ...one, v: 1, at: new Date().toISOString() }), recent: () => [], history: () => records },
	} as unknown as DelegateToolOptions;
	const controller = new AbortController();
	const pending = callDelegateTool({ need: TASK, agent: "work-1" }, options, { signal: controller.signal });
	await started;
	controller.abort();
	releaseWatch();
	const result = await pending;
	assert.match(result.content[0]!.text, /Cancelled before it started/);
	assert.equal(sent, 0, "send is never called");
	assert.equal(busy.size, 0, "the slot is free");
	assert.equal(writing.count, 0, "no writing run is counted");
	assert.equal(startedCount.count, 0);
	assert.deepEqual(openWriters(store.getTask(task.id)!.operations), [], "the history has no open writer");
});

test("tree-seen: a 17 MB change is seen, not hidden by counting it four times", async (t) => {
	const where = project(t);
	const since = await watchTree(where.root);
	writeFileSync(join(where.root, "grande.bin"), Buffer.alloc(17 * 1024 * 1024, 3));
	const seen = await since();
	assert.ok(!("unknown" in seen), JSON.stringify(seen));
	assert.deepEqual([...seen.added, ...seen.modified, ...seen.deleted], ["grande.bin"]);
});

test("tree-seen: a file created between the final picture and its list is caught and retried", async (t) => {
	const where = project(t);
	const since = await watchTree(where.root);
	const originalSpawn = childProcess.spawn;
	const original = originalSpawn as unknown as (command: string, args?: readonly string[], options?: childProcess.SpawnOptions) => childProcess.ChildProcess;
	let inAttempt = false;
	let lsFiles = 0;
	let created = 0;
	childProcess.spawn = ((command: string, args: readonly string[] = [], options?: childProcess.SpawnOptions) => {
		const child = original(command, args, options);
		const list = args.map(String);
		if (list.includes("--is-inside-work-tree")) {
			inAttempt = true;
			lsFiles = 0;
		} else if (inAttempt && list.includes("ls-files")) {
			lsFiles += 1;
			if (lsFiles === 2) {
				inAttempt = false;
				child.once("close", () => writeFileSync(join(where.root, `tardio-${++created}.ts`), "tarde\n"));
			}
		}
		return child;
	}) as unknown as typeof childProcess.spawn;
	syncBuiltinESMExports();
	try {
		const seen = await since();
		assert.ok("unknown" in seen, JSON.stringify(seen));
		assert.match(seen.unknown, /cambió mientras se miraba/);
		assert.ok(created >= 2, `a file was created on each attempt: ${created}`);
	} finally {
		childProcess.spawn = originalSpawn;
		syncBuiltinESMExports();
	}
});

test("tree-seen: an open or read that hangs does not hold the picture past its deadline", async (t) => {
	const where = project(t);
	const originalOpen = fs.promises.open;
	const originalSpawn = childProcess.spawn;
	// Git answers at once, with the same changed file, so the 1.5 s window is spent only in the hanging open or read.
	const instantGit = ((_command: string, args: readonly string[] = []) => {
		const list = args.map(String);
		const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid: number; kill: () => boolean };
		child.stdout = new PassThrough();
		child.stderr = new PassThrough();
		child.pid = 424242;
		child.kill = () => true;
		let out = "";
		if (list.includes("--is-inside-work-tree")) out = "true\n";
		else if (list.some((arg) => arg === "HEAD^{commit}")) out = `${"a".repeat(40)}\n`;
		else if (list.includes("diff")) out = "M\0src/otro.ts\0";
		process.nextTick(() => {
			if (out) child.stdout.write(out);
			child.stdout.end();
			child.stderr.end();
			child.emit("close", 0);
		});
		return child;
	}) as unknown as typeof childProcess.spawn;
	const hang = async (mode: "open" | "read"): Promise<void> => {
		const since = await watchTree(where.root, { ms: 1500 });
		where.write("src/otro.ts", `${mode}\n`);
		let reached = 0;
		let hungOpen = 0;
		let hungRead = 0;
		childProcess.spawn = instantGit;
		fs.promises.open = (async (...args: Parameters<typeof fs.promises.open>) => {
			reached += 1;
			if (mode === "open") {
				hungOpen += 1;
				return new Promise<never>(() => {});
			}
			const handle = await originalOpen(...args);
			return new Proxy(handle, {
				get(target, prop, receiver) {
					if (prop === "read")
						return () => {
							hungRead += 1;
							return new Promise<never>(() => {});
						};
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		}) as typeof fs.promises.open;
		syncBuiltinESMExports();
		try {
			const seen = await Promise.race([
				since(),
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the picture did not respect its deadline")), 10_000)),
			]);
			assert.ok("unknown" in seen, JSON.stringify(seen));
			assert.equal(seen.unknown, "mirar el proyecto tardó más de 1500 ms");
			assert.ok(reached > 0, "the file was reached");
			if (mode === "open") assert.deepEqual([hungOpen > 0, hungRead], [true, 0], "the hang was in open, not in read");
			else assert.deepEqual([hungOpen, hungRead > 0], [0, true], "open worked and the hang was in read");
		} finally {
			childProcess.spawn = originalSpawn;
			fs.promises.open = originalOpen;
			syncBuiltinESMExports();
		}
	};
	await hang("open");
	await hang("read");
});

function fakeGit(t: TestContext, mode: "other-hang" | "config-hang" | "other-big"): { readonly pids: () => number[]; readonly restore: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "poda-fake-git-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const pidFile = join(dir, "pids.txt");
	const saved: Array<[string, string | undefined]> = [];
	const setEnv = (key: string, value: string | undefined): void => {
		const actual = Object.keys(process.env).find((name) => name.toLowerCase() === key.toLowerCase()) ?? key;
		if (!saved.some(([name]) => name.toLowerCase() === key.toLowerCase())) saved.push([actual, process.env[actual]]);
		if (value === undefined) delete process.env[actual];
		else process.env[actual] = value;
	};
	if (process.platform === "win32") {
		fs.copyFileSync(process.execPath, join(dir, "git.exe"));
		const preload = join(dir, "fake-git.cjs");
		fs.writeFileSync(
			preload,
			`
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const isConfig = path.basename(process.argv[1] || "") === "config";
const mode = process.env.FAKE_GIT_MODE;
const hang = mode === "config-hang" ? isConfig : !isConfig;
if (!hang) process.exit(0);
const pidFile = process.env.FAKE_GIT_PID;
fs.appendFileSync(pidFile, process.pid + "\\n");
if (mode === "other-big") process.stdout.write(Buffer.alloc(21 * 1024 * 1024, 120));
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { ...process.env, NODE_OPTIONS: "" } });
fs.appendFileSync(pidFile, child.pid + "\\n");
process.on("exit", () => { for (;;) {} });
setInterval(() => {}, 1000);
`,
		);
		const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
		setEnv(pathKey, `${dir}${delimiter}${process.env[pathKey] ?? ""}`);
		setEnv("NODE_OPTIONS", `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ""}--require "${preload.replaceAll("\\", "/")}"`);
		setEnv("FAKE_GIT_MODE", mode);
		setEnv("FAKE_GIT_PID", pidFile);
	} else {
		const script = join(dir, "git");
		fs.writeFileSync(
			script,
			`#!/bin/sh
isconfig=no
[ "$1" = "config" ] && isconfig=yes
case "$FAKE_GIT_MODE" in
  other-hang) [ "$isconfig" = yes ] && exit 0; echo $$ >> "$FAKE_GIT_PID"; sleep 30 ;;
  config-hang) [ "$isconfig" = no ] && exit 0; echo $$ >> "$FAKE_GIT_PID"; sleep 30 ;;
  other-big) [ "$isconfig" = yes ] && exit 0; echo $$ >> "$FAKE_GIT_PID"; node -e "process.stdout.write(Buffer.alloc(21 * 1024 * 1024, 120))"; sleep 30 ;;
esac
`,
		);
		fs.chmodSync(script, 0o755);
		setEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
		setEnv("FAKE_GIT_MODE", mode);
		setEnv("FAKE_GIT_PID", pidFile);
	}
	return {
		pids: () => (existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").split(/\r?\n/).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0) : []),
		restore: () => {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		},
	};
}

async function waitGone(pids: readonly number[], ms = 15_000): Promise<void> {
	assert.ok(pids.length > 0, "expected at least one process to wait for");
	const until = Date.now() + ms;
	while (Date.now() < until && pids.some((pid) => mayExist(pid))) await new Promise((resolve) => setTimeout(resolve, 50));
	for (const pid of pids) assert.equal(mayExist(pid), false, `process ${pid} is still alive`);
}

function cleanupPids(pids: readonly number[]): void {
	for (const pid of pids) {
		if (!mayExist(pid)) continue;
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
}

test("git async: a git that never finishes is cut at its deadline and its tree is closed", async (t) => {
	const where = project(t);
	const fake = fakeGit(t, "other-hang");
	try {
		const deadline = Date.now() + 400;
		const started = Date.now();
		const git = await gitInAsync(where.root, () => deadline - Date.now());
		const answer = await git("rev-parse", "HEAD");
		const elapsed = Date.now() - started;
		assert.equal(answer, null);
		assert.equal(git.late, true);
		assert.ok(elapsed < 1500, `resolved after ${elapsed} ms`);
		await waitGone(fake.pids());
	} finally {
		fake.restore();
		cleanupPids(fake.pids());
	}
});

test("git async: too much output is no answer, like a timeout", async (t) => {
	const where = project(t);
	const fake = fakeGit(t, "other-big");
	try {
		const deadline = Date.now() + 5000;
		const started = Date.now();
		const git = await gitInAsync(where.root, () => deadline - Date.now());
		const answer = await git("rev-parse", "HEAD");
		const elapsed = Date.now() - started;
		assert.equal(answer, null);
		assert.equal(git.late, true);
		assert.ok(elapsed < 4000, `resolved after ${elapsed} ms`);
		await waitGone(fake.pids());
	} finally {
		fake.restore();
		cleanupPids(fake.pids());
	}
});

test("git safe env: a git config that never finishes resolves at its timeout and its tree is closed", async (t) => {
	const where = project(t);
	const fake = fakeGit(t, "config-hang");
	try {
		const started = Date.now();
		const env = await safeGitEnvAsync(where.root, 300);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 1500, `resolved after ${elapsed} ms`);
		assert.equal(env.GIT_CONFIG_KEY_0, "core.fsmonitor");
		await waitGone(fake.pids());
	} finally {
		fake.restore();
		cleanupPids(fake.pids());
	}
});

test("evidence: outside names with spaces or path-like prefixes are hidden, reasons still cleaned", () => {
	const secret = "sk-proj-abcdefghijklmnopqrstuv";
	const spaced = "C:\\Users\\alice\\Mi Proyecto\\clave.txt";
	const odd = "500:/home/alice/x";
	const long = "a".repeat(101);
	const win = "C:\\Users\\alice\\secreto.txt";
	const run = executionsOf([
		recordOf({
			reportedModel: spaced,
			harness: odd,
			model: long,
			requested: { slot: "x", harness: "anthropic", model: `m ${secret}` },
			ranSlot: "x",
			seen: { unknown: `falló en ${win}` },
		}),
	])[0]!;
	const table = executionTable([{ name: `PODA ${spaced} ${odd} ${secret}`, run }, { name: `PODA ${secret}`, run }]);
	assert.ok(!table.includes("Mi Proyecto"));
	assert.ok(!table.includes("500:/home"));
	assert.ok(!table.includes(long));
	assert.ok(!table.includes(secret));
	assert.match(table, /\[oculto: no parece un nombre\]/);
	assert.match(table, /falló en \[ruta\]/);
	assert.match(table, /\[oculto\]/);
	assert.match(table, /\[REDACTED/);
	const good = executionsOf([recordOf({ harness: "anthropic", model: "claude-3.5/sonnet", reportedModel: "claude-3.5/sonnet" })])[0]!;
	const goodTable = executionTable([{ name: "x", run: good }]);
	assert.match(goodTable, /anthropic/);
	assert.match(goodTable, /claude-3\.5\/sonnet/);
});

test("evidence: a header with an absolute path and spaces is hidden whole while reasons stay as before", () => {
	const spaced = "C:\\Users\\Ana Pérez\\Proyecto\\privado.txt";
	const unc = "\\\\servidor Clara\\share\\privado.txt";
	const posix = "/home/Ana Pérez/privado.txt";
	const run = executionsOf([recordOf({ seen: { unknown: `falló en ${spaced}` } })])[0]!;
	const table = executionTable([
		{ name: `PODA ${spaced}`, run },
		{ name: `PODA ${unc}`, run },
		{ name: `PODA ${posix}`, run },
	]);
	const header = table.split("\n")[0]!;
	assert.equal(header, "| | [oculto] | [oculto] | [oculto] |");
	assert.ok(!header.includes("Pérez") && !header.includes("privado") && !header.includes("Clara"));
	assert.ok(table.includes("falló en [ruta] Pérez\\Proyecto\\privado.txt"), "reasons keep the same path hiding as before");
});

test("tree-seen: a file named __proto__ in the root is seen and fingerprinted", async (t) => {
	const where = project(t);
	const since = await watchTree(where.root);
	writeFileSync(join(where.root, "__proto__"), "contenido\n");
	const seen = await since();
	assert.ok(!("unknown" in seen), JSON.stringify(seen));
	assert.deepEqual([seen.added, seen.modified, seen.deleted], [["__proto__"], [], []]);
	const hashes = seen.fileHashes!;
	assert.deepEqual(Object.keys(hashes), ["__proto__"]);
	assert.equal(Object.getPrototypeOf(hashes), Object.prototype, "the record keeps a plain object shape");
	assert.match(hashes["__proto__"]!, /^\d+:[0-9a-f]{16}$/);
	const stored = JSON.parse(JSON.stringify(hashes)) as Record<string, string>;
	assert.ok(Object.hasOwn(stored, "__proto__"));
	assert.equal(stored["__proto__"], hashes["__proto__"]);
});

function backgroundWatch(t: TestContext, label: string) {
	const where = project(t);
	mkdirSync(where.logs, { recursive: true });
	const store = filePodaTaskStore(where.root, { root: where.logs });
	const task = store.startTask({ brief: label, fingerprint: buildTaskFingerprint({ workingDir: where.root, includeGit: false }) }).task!;
	const records: PodaDelegationRecord[] = [];
	const agent: PodaAgentInfo = { slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true };
	const base = fakePort();
	let sent = 0;
	let watchStarted!: () => void;
	const started = new Promise<void>((resolve) => (watchStarted = resolve));
	let releaseWatch!: () => void;
	const gate = new Promise<void>((resolve) => (releaseWatch = resolve));
	const port: PodaAgentPort = {
		...base,
		list: () => [agent],
		resolveProfile: () => ({ slot: "work-1", harness: "opencode", model: "m1", canWrite: true }),
		watch: async () => {
			watchStarted();
			await gate;
			return async () => ({ unknown: "no se miró" });
		},
		send: (...args) => {
			sent += 1;
			return base.send(...args);
		},
	};
	const busy = new Map<string, number>();
	const writing = { count: 0 };
	const startedCount = { count: 0 };
	const options = {
		port,
		workingDir: where.root,
		clean: false,
		parent: "poda-terminal:t:1",
		started: startedCount,
		active: new Set(),
		runs: new Map(),
		busy,
		answered: new Map(),
		closed: { value: false },
		writing,
		taskId: task.id,
		taskStore: store,
		waits: { waitMs: 2000, stopMs: 2000, closeMs: 500 },
		ledger: { record: (one: PodaDelegationRecord) => void records.push({ ...one, v: 1, at: new Date().toISOString() }), recent: () => [], history: () => records },
	} as unknown as DelegateToolOptions;
	const start = async (): Promise<string> => {
		const starting = callDelegateTool({ need: TASK, agent: "work-1", action: "start" }, options);
		await started;
		await starting;
		return [...options.runs!.keys()][0]!;
	};
	return { where, store, task, agent, busy, writing, startedCount, options, releaseWatch, sent: () => sent, start };
}

test("evidence: stopping a background agent in its initial look interrupts it and starts nothing", async (t) => {
	const env = backgroundWatch(t, "parar mientras se mira");
	const id = await env.start();
	try {
		const stopped = await callDelegateTool({ action: "stop", run: id }, env.options);
		assert.match(stopped.content[0]!.text, new RegExp(`^${id} stopped\\.`));
		assert.match(stopped.content[0]!.text, /Stopped before it started/);
		assert.equal(env.sent(), 0, "send is never called");
		assert.equal(env.busy.size, 0, "the slot is free");
		assert.equal(env.writing.count, 0, "no writing run is counted");
		assert.equal(env.startedCount.count, 0, "the turn keeps its place");
		assert.deepEqual(openWriters(env.store.getTask(env.task.id)!.operations), [], "the history has no open writer");
	} finally {
		env.releaseWatch();
		await env.options.runs!.get(id)!.result;
	}
});

test("evidence: cancelling an independent wait during the initial look answers without waiting for the watch result", async (t) => {
	const env = backgroundWatch(t, "cancelar espera mientras se mira");
	const id = await env.start();
	const run = env.options.runs!.get(id)!;
	const controller = new AbortController();
	const waiting = callDelegateTool({ action: "wait", run: id }, env.options, { signal: controller.signal });
	await new Promise((resolve) => setTimeout(resolve, 20));
	controller.abort();
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), 1000);
	});
	try {
		const result = await Promise.race([waiting, timeout]);
		assert.ok(result, "the cancelled wait answers while the watch is still pending");
		assert.match(result.content[0]!.text, /^Cancelled\./);
		assert.equal(run.finished, null);
		assert.equal(run.kept, true);
		assert.equal(env.sent(), 0, "the background agent is not stopped by its independent wait");
	} finally {
		if (timer) clearTimeout(timer);
		env.releaseWatch();
		await run.result;
		await waiting.catch(() => undefined);
	}
});
