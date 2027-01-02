/**
 * Benchmark for PODA file-evidence inventory (#872) on Windows.
 *
 * Measures by phase (git, walk, open, read, hash, generated) p50/p95 across several passes:
 *   - Copy of this repository (+ gitignored dist/ & node_modules/ stub)
 *   - 20,000 files (+2,000 ignored dist/)
 *   - 100,000 files
 * Also measures 1, 4 and 8 concurrent captures (several agents) and prints phases + metrics.
 * Usage: node scripts/poda-bench/file-evidence-bench.mjs [--out=path.json] [--quick]
 * Always deletes all temporary directories when finished.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { safeGitEnv } from "../../dist/src/git-safe.js";
import { callDelegateTool, markAnswerDelivered } from "../../dist/src/poda/terminal/delegate-server.js";
import { captureFileSnapshot } from "../../dist/src/poda/terminal/file-evidence.js";
import { filePodaTaskStore } from "../../dist/src/poda/terminal/task-recovery.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const outArg = process.argv.find((arg) => arg.startsWith("--out="));
const OUT_PATH = outArg ? resolve(outArg.slice("--out=".length)) : null;
const QUICK = process.argv.includes("--quick");

function quantile(values, q) {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
	return sorted[idx];
}

function gitSync(dir, args, input) {
	const res = spawnSync("git", ["-C", dir, "-c", "user.name=bench", "-c", "user.email=bench@local", "-c", "core.autocrlf=false", ...args], {
		env: safeGitEnv(dir),
		encoding: "utf8",
		input,
		windowsHide: true,
		maxBuffer: 64 * 1024 * 1024,
	});
	if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
	return res.stdout ?? "";
}

/** Creates a synthetic git repository fast using `git fast-import` + async parallel disk writes. */
async function makeSyntheticRepo(baseDir, count, { withGenerated = 0 } = {}) {
	mkdirSync(baseDir, { recursive: true });
	gitSync(baseDir, ["init", "-q"]);
	const body = "export const value = 1234567890;\n".repeat(16); // 528 bytes
	const gitignore = "dist/\nnode_modules/\n";
	const bodyBuf = Buffer.from(body, "utf8");
	const giBuf = Buffer.from(gitignore, "utf8");

	const dirs = Math.max(1, Math.ceil(count / 100));
	const relPaths = [];
	for (let d = 0; d < dirs && relPaths.length < count; d++) {
		const sub = `src/m${String(d).padStart(4, "0")}`;
		mkdirSync(join(baseDir, sub), { recursive: true });
		for (let i = 0; i < 100 && relPaths.length < count; i++) relPaths.push(`${sub}/f${String(i).padStart(3, "0")}.ts`);
	}

	const stream = [
		"blob",
		"mark :1",
		`data ${bodyBuf.length}`,
		body,
		"blob",
		"mark :2",
		`data ${giBuf.length}`,
		gitignore,
		"commit refs/heads/main",
		"committer bench <bench@local> 1700000000 +0000",
		"data 10",
		"bench base",
		"M 100644 :2 .gitignore",
		...relPaths.map((p) => `M 100644 :1 ${p}`),
		"",
	].join("\n");
	gitSync(baseDir, ["fast-import", "--quiet"], stream);
	gitSync(baseDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
	gitSync(baseDir, ["read-tree", "HEAD"]);

	writeFileSync(join(baseDir, ".gitignore"), gitignore);
	const BATCH = 64;
	for (let i = 0; i < relPaths.length; i += BATCH) {
		await Promise.all(relPaths.slice(i, i + BATCH).map((rel) => writeFile(join(baseDir, rel), bodyBuf)));
	}
	if (withGenerated > 0) {
		const distDir = join(baseDir, "dist");
		mkdirSync(distDir, { recursive: true });
		for (let i = 0; i < withGenerated; i += BATCH) {
			await Promise.all(
				Array.from({ length: Math.min(BATCH, withGenerated - i) }, (_, k) => writeFile(join(distDir, `gen-${i + k}.js`), `export const g = ${i + k};\n`)),
			);
		}
	}
	const oldTime = new Date(Date.now() - 10_000);
	for (let i = 0; i < Math.min(5, relPaths.length); i++) {
		const full = join(baseDir, relPaths[i]);
		writeFileSync(full, `// modified ${i}\n${body}`);
		utimesSync(full, oldTime, oldTime);
	}
	spawnSync("git", ["-C", baseDir, "update-index", "-q", "--refresh"], { env: safeGitEnv(baseDir), windowsHide: true });
}

function summarize(values) {
	return { p50: Math.round(quantile(values, 0.5)), p95: Math.round(quantile(values, 0.95)), min: Math.round(Math.min(...values)), max: Math.round(Math.max(...values)) };
}

async function measureDataset(label, dir, iterations, limits) {
	const totalMs = [];
	const phaseSeries = { git: [], walk: [], open: [], read: [], hash: [], generated: [] };
	let last = null;
	for (let i = 0; i < iterations; i++) {
		const t0 = performance.now();
		const snap = await captureFileSnapshot(dir, { limits });
		const dt = performance.now() - t0;
		totalMs.push(dt);
		const p = snap.metrics.phases ?? { gitMs: 0, walkMs: 0, openMs: 0, readMs: 0, hashMs: 0, generatedMs: 0 };
		phaseSeries.git.push(p.gitMs);
		phaseSeries.walk.push(p.walkMs);
		phaseSeries.open.push(p.openMs);
		phaseSeries.read.push(p.readMs);
		phaseSeries.hash.push(p.hashMs);
		phaseSeries.generated.push(p.generatedMs);
		last = snap;
		if (!snap.complete) console.error(`[WARN] ${label} incomplete:`, snap.reasons, snap.reasonDetails);
	}
	const phases = Object.fromEntries(Object.entries(phaseSeries).map(([key, values]) => [key, summarize(values)]));
	const result = {
		label,
		passes: iterations,
		totalMs: summarize(totalMs),
		phases,
		metrics: {
			opens: last?.metrics.opens ?? 0,
			lstats: last?.metrics.lstats ?? 0,
			bytesRead: last?.metrics.bytesRead ?? 0,
			entriesScanned: last?.metrics.entriesScanned ?? 0,
			generatedEntriesScanned: last?.metrics.generatedEntriesScanned ?? 0,
			gitCalls: last?.metrics.gitCalls ?? 0,
			codeFiles: last?.code.size ?? 0,
			operative: last ? [...last.operative.keys()] : [],
			complete: last?.complete ?? false,
		},
	};
	console.error(
		`[bench] ${label}: total p50=${result.totalMs.p50} p95=${result.totalMs.p95} | git=${phases.git.p50} walk=${phases.walk.p50} open=${phases.open.p50} read=${phases.read.p50} hash=${phases.hash.p50} gen=${phases.generated.p50} | opens=${result.metrics.opens} gitCalls=${result.metrics.gitCalls}`,
	);
	return result;
}

async function measureConcurrency(label, dir, limits, widths = [1, 4, 8], passes = 2) {
	const results = [];
	for (const width of widths) {
		const wallMs = [];
		const waitMsPerAgent = [];
		let allComplete = true;
		for (let pass = 0; pass < passes; pass++) {
			const t0 = performance.now();
			const snaps = await Promise.all(
				Array.from({ length: width }, async () => {
					const a0 = performance.now();
					const snap = await captureFileSnapshot(dir, { limits });
					waitMsPerAgent.push(performance.now() - a0);
					return snap;
				}),
			);
			wallMs.push(performance.now() - t0);
			if (snaps.some((s) => !s.complete)) allComplete = false;
		}
		const summary = summarize(wallMs);
		const waitSummary = summarize(waitMsPerAgent);
		const item = {
			label,
			width,
			passes,
			batchWallMs: summary,
			realWaitPerAgentMs: waitSummary,
			amortizedThroughputMs: Math.round(summary.p50 / width),
			allComplete,
		};
		results.push(item);
		console.error(
			`[bench] ${label} x${width}: batchWall p50=${summary.p50}ms | realWaitPerAgent p50=${waitSummary.p50}ms p95=${waitSummary.p95}ms | amortized(wall/N)=${item.amortizedThroughputMs}ms complete=${allComplete}`,
		);
	}
	return results;
}

async function measureDelegationE2E(label, dir, limits, widths = [1, 4], passes = 2) {
	const results = [];
	const storeRoot = mkdtempSync(join(tmpdir(), "poda-872-e2e-store-"));
	try {
		for (const width of widths) {
			const totalWallMs = [];
			const perAgentMs = [];
			const baselineWallMs = [];
			for (let pass = 0; pass < passes; pass++) {
				// Baseline without real snapshots (missing dir fast-path) to isolate added evidence overhead
				const baseStore = filePodaTaskStore(dir, { root: join(storeRoot, `b-${width}-${pass}`) });
				const baseTask = baseStore.startTask({ brief: "bench-base" }).task;
				const agents = Array.from({ length: width }, (_, i) => ({
					slot: `work-${i + 1}`,
					harness: "opencode",
					model: "m1",
					effort: null,
					role: "Trabajo",
					canWrite: true,
				}));
				const makePort = () => {
					let seq = 0;
					return {
						list: () => agents,
						send: ({ slot }) => {
							const id = ++seq;
							return {
								cancel: () => {},
								done: Promise.resolve({
									ok: true,
									text: "ok",
									slot,
									harness: "opencode",
									model: "m1",
									sessionId: null,
									durationMs: 1,
									tokens: { input: 10, output: 5 },
									notes: [],
									runId: `IDU-bench-${width}-${pass}-${id}`,
								}),
							};
						},
					};
				};
				const runBatch = async (workingDir, store, taskId, feLimits) => {
					const records = [];
					const opts = {
						port: makePort(),
						workingDir,
						clean: false,
						parent: `poda-terminal:bench-${width}-${pass}:1`,
						started: { count: 0 },
						active: new Set(),
						runs: new Map(),
						busy: new Map(),
						answered: new Map(),
						closed: { value: false },
						writing: { count: 0 },
						waits: { waitMs: 60_000, stopMs: 200 },
						taskStore: store,
						taskId,
						...(feLimits ? { fileEvidence: { limits: feLimits } } : {}),
						ledger: { record: (e) => { records.push(e); return true; }, history: () => records },
					};
					const t0 = performance.now();
					const agentTimes = await Promise.all(
						Array.from({ length: width }, async (_, i) => {
							const a0 = performance.now();
							const res = await callDelegateTool({ need: `bench task ${i + 1}`, agent: `work-${i + 1}` }, opts);
							markAnswerDelivered(res);
							return performance.now() - a0;
						}),
					);
					return { wall: performance.now() - t0, agentTimes };
				};
				const nonExistent = join(storeRoot, "no-such-dir");
				const base = await runBatch(nonExistent, baseStore, baseTask.id, undefined);
				baselineWallMs.push(base.wall);

				const realStore = filePodaTaskStore(dir, { root: join(storeRoot, `r-${width}-${pass}`) });
				const realTask = realStore.startTask({ brief: "bench-real" }).task;
				const real = await runBatch(dir, realStore, realTask.id, limits);
				totalWallMs.push(real.wall);
				perAgentMs.push(...real.agentTimes);
			}
			const wall = summarize(totalWallMs);
			const perAgent = summarize(perAgentMs);
			const base = summarize(baselineWallMs);
			const item = {
				label,
				width,
				passes,
				baselineWallMs: base,
				delegationWallMs: wall,
				realWaitPerAgentMs: perAgent,
				addedWallMsP50: Math.max(0, wall.p50 - base.p50),
				addedPerAgentMsP50: Math.max(0, perAgent.p50 - base.p50),
			};
			results.push(item);
			console.error(
				`[bench-e2e] ${label} x${width}: wall p50=${wall.p50}ms (added +${(item.addedWallMsP50 / 1000).toFixed(2)}s) | realWaitPerAgent p50=${perAgent.p50}ms (base=${base.p50}ms)`,
			);
		}
	} finally {
		rmSync(storeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
	return results;
}

const E2E_ONLY = process.argv.includes("--e2e");
const tempRoot = mkdtempSync(join(tmpdir(), "poda-872-bench-"));
try {
	const results = { generatedAt: new Date().toISOString(), uvThreadpool: process.env.UV_THREADPOOL_SIZE ?? "(default 4)", datasets: [], concurrency: [], delegationE2E: [] };
	const benchLimits = { maxMs: 120_000, maxEntries: 200_000, maxBytes: 512 * 1024 * 1024, maxGeneratedEntries: 20_000, maxGeneratedMs: 5_000 };

	// 1. Copy of this repo + gitignored dist/ (400 files) + node_modules/ (2,000 files)
	const repoCopy = join(tempRoot, "repo-copy");
	execFileSync("git", ["clone", "--local", "--no-hardlinks", "-q", REPO_ROOT, repoCopy], { windowsHide: true });
	const distCopy = join(repoCopy, "dist");
	mkdirSync(distCopy, { recursive: true });
	for (let i = 0; i < 400; i++) writeFileSync(join(distCopy, `out-${i}.js`), `export const x = ${i};\n`);
	const nmCopy = join(repoCopy, "node_modules", "pkg");
	mkdirSync(nmCopy, { recursive: true });
	for (let i = 0; i < 2_000; i++) writeFileSync(join(nmCopy, `mod-${i}.js`), `module.exports = ${i};\n`);
	if (!E2E_ONLY) {
		results.datasets.push(await measureDataset("repo-copy (+400 dist, +2k node_modules)", repoCopy, QUICK ? 3 : 5, benchLimits));
	}
	results.concurrency.push(...(await measureConcurrency("repo-copy", repoCopy, benchLimits, [1, 4, 8], QUICK ? 1 : 2)));
	results.delegationE2E.push(...(await measureDelegationE2E("repo-copy (+400 dist, +2k node_modules)", repoCopy, benchLimits, [1, 4], QUICK ? 1 : 2)));

	// 2. 20,000 files (+2,000 ignored dist/)
	const d20k = join(tempRoot, "n-20000");
	await makeSyntheticRepo(d20k, 20_000, { withGenerated: 2_000 });
	if (!E2E_ONLY) {
		results.datasets.push(await measureDataset("20,000 files (+2k dist/)", d20k, QUICK ? 2 : 3, benchLimits));
	}
	results.concurrency.push(...(await measureConcurrency("20,000 files", d20k, benchLimits, [1, 4, 8], QUICK ? 1 : 2)));
	results.delegationE2E.push(...(await measureDelegationE2E("20,000 files (+2k dist/)", d20k, benchLimits, [1, 4], QUICK ? 1 : 2)));

	// 3. 100,000 files
	if (!E2E_ONLY) {
		const d100k = join(tempRoot, "n-100000");
		await makeSyntheticRepo(d100k, 100_000);
		results.datasets.push(await measureDataset("100,000 files", d100k, QUICK ? 1 : 2, benchLimits));
	}

	const json = JSON.stringify(results, null, 2);
	if (OUT_PATH) {
		mkdirSync(dirname(OUT_PATH), { recursive: true });
		writeFileSync(OUT_PATH, `${json}\n`, "utf8");
		console.error(`[bench] saved ${OUT_PATH}`);
	}
	console.log(json);
} finally {
	rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
