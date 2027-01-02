/**
 * #882: measured prototype of Windows Job Objects (poda-job.exe) for NON-INTERACTIVE executions,
 * with real processes invented by these tests.
 *
 * P1 invariant: process identity (PID + creation time) is ONLY taken at creation time from a live
 * handle or from the Job Object's own report/list — NEVER queried after a process has exited.
 * Without verified identity, cleanup warns and does NOT kill.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import {
	currentProcessIdentity,
	podaJobAvailable,
	podaJobHelper,
	runInPodaJob,
	startPodaJob,
	type PodaJobRun,
} from "../src/poda/terminal/job-group.js";
import { killRecordedProcess, mayExist, processStartTime } from "../src/poda/terminal/process-kill.js";
import { startText, type ProcessStart } from "../src/process-start.js";

const skip = podaJobAvailable() ? false : "needs Windows and dist/bin/poda-job.exe";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const jobGroupFile = resolve(repo, "dist", "src", "poda", "terminal", "job-group.js");
const jobGroupImport = `(await import(require("node:url").pathToFileURL(${JSON.stringify(jobGroupFile)}).href)).startPodaJob`;

/** No IDU_*, PODA_* or CLAUDE_* reaches the processes under test. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (/^(IDU|PODA|CLAUDE)_/i.test(key) || /^CLAUDE_CODE_/i.test(key)) continue;
		if (value !== undefined) env[key] = value;
	}
	return { ...env, ...extra };
}

function tempDir(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-job-882-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return dir;
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function waitFor<T>(what: string, read: () => T | null | undefined | false, timeoutMs = 15_000, stepMs = 25): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last: unknown;
	while (Date.now() < deadline) {
		try {
			const value = read();
			if (value) return value;
			last = value;
		} catch (err) {
			last = err;
		}
		await sleep(stepMs);
	}
	throw new Error(`timed out waiting for ${what} (last: ${String(last)})`);
}

function readPid(path: string): number | null {
	try {
		const value = Number(readFileSync(path, "utf8").trim());
		return Number.isInteger(value) && value > 0 ? value : null;
	} catch {
		return null;
	}
}

function readPidIdentity(path: string): { readonly pid: number; readonly createdMs: number } | null {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; createdMs?: number };
		if (typeof parsed.pid === "number" && parsed.pid > 0 && typeof parsed.createdMs === "number" && parsed.createdMs > 0) {
			return { pid: parsed.pid, createdMs: parsed.createdMs };
		}
		return null;
	} catch {
		return null;
	}
}

async function gone(pid: number, startedAt: ProcessStart | undefined): Promise<boolean> {
	if (!mayExist(pid)) return true;
	if (startedAt === undefined) return false;
	const now = await processStartTime(pid).catch(() => null);
	if (now === null) return !mayExist(pid);
	return startText(now) !== startText(startedAt);
}

async function waitGone(pid: number, startedAt: ProcessStart | undefined, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await gone(pid, startedAt)) return;
		await sleep(40);
	}
	assert.fail(`process ${pid} (started ${String(startedAt)}) is still alive`);
}

/**
 * P1: Only processes with verified creation-time or Job-report identity are ever ended.
 * Never queries `processStartTime(pid)` after the fact: without recorded identity, warns and refuses to kill.
 */
function owned(t: TestContext, warn: (msg: string) => void = (msg) => console.warn(msg)): {
	readonly track: (pid: number | undefined, startedAt: ProcessStart | undefined) => void;
	readonly kill: (pid: number, startedAt?: ProcessStart) => Promise<boolean>;
} {
	const known = new Map<number, ProcessStart>();
	t.after(async () => {
		for (const [pid, startedAt] of known) {
			if (!mayExist(pid)) continue;
			await killRecordedProcess(pid, startedAt).catch(() => false);
		}
	});
	return {
		track: (pid, startedAt) => {
			if (pid && startedAt !== undefined && !known.has(pid)) known.set(pid, startedAt);
		},
		kill: async (pid, startedAt) => {
			const start = startedAt ?? known.get(pid);
			if (start === undefined) {
				warn(`refusing to kill pid ${pid}: no creation-time or Job-report identity recorded`);
				return false;
			}
			known.set(pid, start);
			await killRecordedProcess(pid, start);
			return true;
		},
	};
}

/** Writes its pid, and appends a line every 30 ms until killed, stopFile appears, or 15 s pass. */
const HOLD = `const fs = require("node:fs");
const [pidFile, logFile, stopFile] = process.argv.slice(2);
fs.writeFileSync(pidFile, String(process.pid));
const end = Date.now() + 15000;
setInterval(() => {
  if (stopFile && fs.existsSync(stopFile)) process.exit(0);
  if (logFile) fs.appendFileSync(logFile, String(process.pid) + " " + Date.now() + "\\n");
  if (Date.now() > end) process.exit(0);
}, 30);
`;

function write(dir: string, name: string, source: string): string {
	const path = join(dir, name);
	writeFileSync(path, source);
	return path;
}

function processIn(list: { processes: readonly { pid: number }[] }, pid: number): boolean {
	return list.processes.some((one) => one.pid === pid);
}

// ---------------------------------------------------------------------------
// Audit regression tests: P1, P2, P3, P4, P5, P6, P7, P8, P9, P10, P11
// ---------------------------------------------------------------------------

test("#882 P1: owned() refuses to kill a PID without creation/Job identity and warns instead", { skip, timeout: 30_000 }, async (t) => {
	const warnings: string[] = [];
	const mine = owned(t, (msg) => warnings.push(msg));
	// Spawn a live child owned by this test, do NOT track it, and verify owned().kill refuses without identity.
	const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], { stdio: "ignore", windowsHide: true, env: cleanEnv() });
	t.after(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } });
	assert.ok(child.pid && child.pid > 0);
	const killed = await mine.kill(child.pid);
	assert.equal(killed, false, "must NOT kill without recorded creation/Job identity");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0]!, /refusing to kill/i);
	assert.equal(mayExist(child.pid), true, "process without identity was left untouched");
	child.kill("SIGKILL");
	await new Promise<void>((done) => child.once("close", () => done()));
});

test("#882 P10 + P9: non-interactive streams return raw Buffers alongside text and preserve binary bytes", { skip, timeout: 60_000 }, async () => {
	const env = cleanEnv();
	const binaryPayload = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x41]);
	const echo = await runInPodaJob({
		command: process.execPath,
		args: [
			"-e",
			"const fs=require('fs'); const data=fs.readFileSync(0); process.stdout.write(Buffer.concat([Buffer.from('out:'), data])); process.stderr.write(Buffer.from([0x65, 0x72, 0x72, 0xff])); process.exit(42);",
		],
		input: binaryPayload,
		env,
	});
	assert.equal(echo.exitCode, 42);
	assert.ok(Buffer.isBuffer(echo.stdoutBuffer), "stdoutBuffer is a Buffer");
	assert.ok(Buffer.isBuffer(echo.stderrBuffer), "stderrBuffer is a Buffer");
	assert.deepEqual(echo.stdoutBuffer, Buffer.concat([Buffer.from("out:"), binaryPayload]), "exact raw binary stdout preserved");
	assert.deepEqual(echo.stderrBuffer, Buffer.from([0x65, 0x72, 0x72, 0xff]), "exact raw binary stderr preserved");
	assert.equal(echo.stdout.startsWith("out:"), true);
	assert.equal(echo.stderr.startsWith("err"), true);
	assert.equal(echo.report?.inJob, true);
	assert.equal(echo.reportError, null);
	assert.equal(echo.confirmedEmpty, true);
	assert.equal(echo.leftOver, 0);
	assert.ok((echo.report?.rootPid ?? 0) > 0);
});

test("#882 P5: PODA_JOB_HELPER env var is ignored; only explicit helperPath option selects a custom helper", { skip, timeout: 30_000 }, (t) => {
	const prev = process.env.PODA_JOB_HELPER;
	t.after(() => {
		if (prev === undefined) delete process.env.PODA_JOB_HELPER;
		else process.env.PODA_JOB_HELPER = prev;
	});
	const defaultHelper = podaJobHelper();
	assert.ok(defaultHelper, "default built helper exists");
	process.env.PODA_JOB_HELPER = "C:\\nonexistent-evil\\helper.exe";
	assert.equal(podaJobHelper(), defaultHelper, "PODA_JOB_HELPER env var MUST NOT change helper path");
	assert.equal(podaJobHelper("C:\\nonexistent-test\\helper.exe"), null, "explicit helperPath pointing to missing file returns null");
	assert.equal(podaJobHelper(defaultHelper), defaultHelper, "explicit helperPath works for tests");
	assert.throws(
		() => startPodaJob({ command: process.execPath, args: ["-e", "process.exit(0)"], helperPath: "C:\\nonexistent-test\\helper.exe" }),
		/poda-job\.exe is missing/,
	);
});

test("#882 P8: .cmd and .bat scripts are rejected with a clear reason (direct and via LookPath)", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const bat = write(dir, "evil.bat", "@echo off\r\necho hi\r\n");
	const cmd = write(dir, "evil.cmd", "@echo off\r\necho hi\r\n");
	assert.throws(
		() => startPodaJob({ command: bat, env: cleanEnv() }),
		/\.cmd and \.bat files are disallowed/i,
	);
	assert.throws(
		() => startPodaJob({ command: cmd, env: cleanEnv() }),
		/\.cmd and \.bat files are disallowed/i,
	);
	// Even without extension, if PATH resolves to a .cmd/.bat script (e.g. "evil" -> "evil.cmd"), the Go helper rejects it too.
	const env = cleanEnv({ PATH: `${dir};${process.env.PATH ?? ""}` });
	const res = await runInPodaJob({ command: "evil", env });
	assert.equal(res.exitCode, 125);
	assert.equal(res.report?.inJob, false);
	assert.match(res.report?.error ?? res.stderr, /\.cmd and \.bat files are disallowed/i);
});

test("#882 P4: reportPath requires absolute new exclusive file, verifies runId, and reports write errors", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	// 1. Relative path rejected
	assert.throws(
		() => startPodaJob({ command: process.execPath, args: ["-e", "process.exit(0)"], reportPath: "relative-report.json", env: cleanEnv() }),
		/absolute path/i,
	);
	// 2. Pre-existing stale report rejected (never mistaken for this run or overwritten)
	const stalePath = join(dir, "stale.json");
	const staleContent = JSON.stringify({ runId: "old-run", inJob: true, confirmedEmpty: true, exitCode: 0 });
	writeFileSync(stalePath, staleContent);
	assert.throws(
		() => startPodaJob({ command: process.execPath, args: ["-e", "process.exit(0)"], reportPath: stalePath, env: cleanEnv() }),
		/new, non-existent file/i,
	);
	assert.equal(readFileSync(stalePath, "utf8"), staleContent, "stale report was untouched");

	// 3. Direct Go invocation against pre-existing file ALSO fails closed (O_CREATE|O_EXCL)
	const helper = podaJobHelper()!;
	const selfId = currentProcessIdentity();
	const dup = spawnSync(
		helper,
		[
			"run",
			"--control", `poda-p4-${process.pid}`,
			"--run-id", "run-p4-excl",
			"--parent-pid", String(selfId.pid),
			"--parent-created-ticks", selfId.createdTicks,
			"--report", stalePath,
			"--",
			process.execPath, "-e", "process.exit(0)",
		],
		{ encoding: "utf8", windowsHide: true, env: cleanEnv() },
	);
	assert.equal(dup.status, 125);
	assert.match(dup.stderr, /new and exclusive/i);
	assert.equal(readFileSync(stalePath, "utf8"), staleContent, "Go helper did not overwrite existing report");

	// 4. Fresh absolute path succeeds and carries matching runId
	const freshPath = join(dir, "fresh-report.json");
	const run = startPodaJob({ command: process.execPath, args: ["-e", "process.exit(0)"], reportPath: freshPath, env: cleanEnv() });
	const res = await run.exited;
	assert.equal(res.exitCode, 0);
	assert.equal(res.reportError, null);
	assert.equal(res.report?.runId, run.runId);
	assert.equal(res.confirmedEmpty, true);

	// 5. Unwritable report path (parent directory does not exist) fails loudly (not silent)
	const missingDirReport = join(dir, "no-such-subdir", "rep.json");
	const badRes = await runInPodaJob({ command: process.execPath, args: ["-e", "process.exit(0)"], reportPath: missingDirReport, env: cleanEnv() });
	assert.equal(badRes.exitCode, 125);
	assert.equal(badRes.report, null);
	assert.ok(badRes.reportError !== null, "report error surfaced loudly");
	assert.match(badRes.stderr, /report path/i);
});

test("#882 P6: dead or mismatched parent identity fails closed before creating root", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const marker = join(dir, "should-not-exist.txt");
	// 1. Mismatched creation ticks for current PID -> fails closed
	const wrongTicks = await runInPodaJob({
		command: process.execPath,
		args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
		env: cleanEnv(),
		testParentIdentity: { pid: process.pid, createdTicks: "12345" },
	});
	assert.equal(wrongTicks.exitCode, 125);
	assert.equal(wrongTicks.report?.inJob, false);
	assert.match(wrongTicks.report?.error ?? wrongTicks.stderr, /parent identity check failed/i);
	assert.equal(existsSync(marker), false, "root was never created when parent identity mismatched");

	// 2. Dead parent PID -> fails closed
	const short = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true, env: cleanEnv() });
	assert.ok(short.pid && short.pid > 0);
	const deadParent = await runInPodaJob({
		command: process.execPath,
		args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
		env: cleanEnv(),
		testParentIdentity: { pid: short.pid, createdTicks: "999999999999999" },
	});
	assert.equal(deadParent.exitCode, 125);
	assert.equal(deadParent.report?.inJob, false);
	assert.match(deadParent.report?.error ?? deadParent.stderr, /parent identity check failed/i);
	assert.equal(existsSync(marker), false, "root was never created when parent was dead");
});

test("#882 P3: unauthorized process connecting to control pipe is rejected and root never resumes", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const marker = join(dir, "root-ran.txt");
	const reportPath = join(dir, "p3-report.json");
	const controlName = `poda-p3-${process.pid}-${Date.now()}`;
	const helper = podaJobHelper()!;
	const selfId = currentProcessIdentity();

	// Launch helper expecting THIS process (selfId) as parent, without connecting from this process.
	const helperProc = spawn(
		helper,
		[
			"run",
			"--control", controlName,
			"--run-id", "run-p3-auth",
			"--parent-pid", String(selfId.pid),
			"--parent-created-ticks", selfId.createdTicks,
			"--report", reportPath,
			"--",
			process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`,
		],
		{ stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: cleanEnv() },
	);
	let stderr = "";
	helperProc.stderr?.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
	t.after(() => { try { helperProc.kill("SIGKILL"); } catch { /* gone */ } });

	// Another process (different PID, same user) tries to connect to the control pipe.
	const intruderScript = write(
		dir,
		"intruder.cjs",
		`const net = require("node:net");
const pipe = "\\\\\\\\.\\\\pipe\\\\" + process.argv[2];
const deadline = Date.now() + 8000;
function tryConnect() {
  const s = net.connect(pipe);
  let replied = "";
  s.on("data", (d) => { replied += d.toString("utf8"); });
  s.on("connect", () => { s.write("status\\n"); });
  s.on("close", () => { process.stdout.write("CLOSED:" + replied); process.exit(0); });
  s.on("error", () => {
    if (Date.now() < deadline) setTimeout(tryConnect, 15);
    else { process.stdout.write("ERR"); process.exit(1); }
  });
}
tryConnect();
`,
	);
	const intruder = spawn(process.execPath, [intruderScript, controlName], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: cleanEnv() });
	let intruderOut = "";
	intruder.stdout?.on("data", (d: Buffer) => { intruderOut += d.toString("utf8"); });

	const [helperExit] = await Promise.all([
		new Promise<number | null>((done) => helperProc.once("close", (code) => done(code))),
		new Promise<number | null>((done) => intruder.once("close", (code) => done(code))),
	]);

	assert.equal(helperExit, 125, `helper must fail closed on unauthorized client, got exit=${helperExit}, stderr=${stderr}`);
	assert.match(stderr, /rejected control client/i);
	assert.equal(intruderOut.includes('"ok":true'), false, `intruder must receive no valid reply, got: ${intruderOut}`);
	assert.equal(existsSync(marker), false, "root process was NEVER resumed after unauthorized pipe client");
});

test("#882 P2 + P7: close() before CreateProcess is irreversible (root never starts), and repeated close() stays truthful", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const pauseFile = join(dir, "go");
	const marker = join(dir, "root-ran.txt");

	// P2: Helper pauses deterministically BEFORE CreateProcess until pauseFile exists or close() arrives.
	const run = startPodaJob({
		command: process.execPath,
		args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
		env: cleanEnv(),
		testPauseBeforeCreateFile: pauseFile,
	});
	await run.connected();
	const stBefore = await run.status();
	assert.equal(stBefore.rootPid, 0, "root has not been created yet");

	const firstClose = await run.close();
	assert.equal(firstClose.ok, true);
	assert.equal(firstClose.confirmed, true);
	assert.equal(firstClose.active, 0);

	// Release the pause gate AFTER close() already returned: root MUST NOT start!
	writeFileSync(pauseFile, "go");
	const res = await run.exited;
	assert.equal(existsSync(marker), false, "root NEVER started after irreversible close()");
	assert.equal(res.report?.rootPid ?? 0, 0, "no rootPid was created");
	assert.equal(res.confirmedEmpty, true);

	// P7: Calling close() twice on a real running job returns truthful confirmed status both times.
	const hold = write(dir, "hold.cjs", HOLD);
	const run2 = startPodaJob({ command: process.execPath, args: [hold, join(dir, "p7.pid"), join(dir, "p7.log")], env: cleanEnv() });
	const r2 = await run2.ready();
	const c1 = await run2.close();
	assert.equal(c1.confirmed, true);
	assert.equal(c1.active, 0);
	const c2 = await run2.close();
	assert.equal(c2.confirmed, true);
	assert.equal(c2.active, 0);
	await run2.exited;
	await waitGone(r2.rootPid, r2.rootCreatedMs);
});

// ---------------------------------------------------------------------------
// Core prototype guarantees (with P1-clean identity handling and P11 outer-kills-inner)
// ---------------------------------------------------------------------------

test("#882 job: a normal grandchild is listed and dies when the group closes", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const root = write(dir, "root.cjs", `const {spawn}=require("node:child_process");
const [hold, dir] = process.argv.slice(2);
spawn(process.execPath, [hold, dir + "/child.pid", dir + "/child.log"], { stdio: "ignore", windowsHide: true });
spawn(process.execPath, [hold, dir + "/grand.pid", dir + "/grand.log"], { stdio: "ignore", windowsHide: true });
setInterval(()=>{}, 1000);
`);
	const mine = owned(t);
	const run = startPodaJob({ command: process.execPath, args: [root, hold, dir], env: cleanEnv() });
	const ready = await run.ready();
	mine.track(ready.rootPid, ready.rootCreatedMs);
	const childPid = await waitFor("child pid", () => readPid(join(dir, "child.pid")));
	const grandPid = await waitFor("grandchild pid", () => readPid(join(dir, "grand.pid")));
	const list = await run.list();
	assert.ok(processIn(list, ready.rootPid));
	assert.ok(processIn(list, childPid));
	assert.ok(processIn(list, grandPid));
	for (const one of list.processes) mine.track(one.pid, one.createdMs);
	const closed = await run.close();
	assert.equal(closed.confirmed, true);
	assert.equal(closed.active, 0);
	const result = await run.exited;
	assert.equal(result.confirmedEmpty, true);
	await waitGone(ready.rootPid, ready.rootCreatedMs);
	for (const pid of [childPid, grandPid]) {
		const created = list.processes.find((one) => one.pid === pid)?.createdMs;
		assert.ok(created !== undefined, `creation time listed for ${pid}`);
		await waitGone(pid, created);
	}
});

test("#882 job: detached, start /b, Start-Process, DETACHED_PROCESS and a dead middle parent stay inside the job", { skip, timeout: 90_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const middle = write(dir, "middle.cjs", `const {spawn}=require("node:child_process");
const [hold, pidFile, logFile] = process.argv.slice(2);
const child = spawn(process.execPath, [hold, pidFile, logFile], { detached: true, stdio: "ignore", windowsHide: true });
child.unref();
process.exit(0);
`);
	const root = write(dir, "root.cjs", `const {spawn}=require("node:child_process");
const [hold, middle, dir] = process.argv.slice(2);
const opts = { stdio: "ignore", windowsHide: true };
spawn(process.execPath, [hold, dir + "/detached.pid", dir + "/detached.log"], { ...opts, detached: true }).unref();
spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", "start", "", "/b", process.execPath, hold, dir + "/startb.pid", dir + "/startb.log"], opts);
spawn("powershell.exe", ["-NoProfile", "-Command", \`Start-Process -FilePath "\${process.execPath}" -ArgumentList @("\${hold}","\${dir}/startprocess.pid","\${dir}/startprocess.log") -WindowStyle Hidden\`], opts);
spawn(process.execPath, [middle, hold, dir + "/middle.pid", dir + "/middle.log"], opts);
setInterval(()=>{}, 1000);
`);
	const mine = owned(t);
	const run = startPodaJob({ command: process.execPath, args: [root, hold, middle, dir], env: cleanEnv() });
	const ready = await run.ready();
	mine.track(ready.rootPid, ready.rootCreatedMs);
	const names = ["detached", "startb", "startprocess", "middle"] as const;
	const pids: Record<string, number> = {};
	for (const name of names) pids[name] = await waitFor(`${name} pid`, () => readPid(join(dir, `${name}.pid`)), 20_000);
	const list = await run.list();
	for (const one of list.processes) mine.track(one.pid, one.createdMs);
	for (const name of names) assert.ok(processIn(list, pids[name]!), `${name} (${pids[name]}) is inside the job`);
	await waitFor("middle child log", () => existsSync(join(dir, "middle.log")) && statSync(join(dir, "middle.log")).size > 0, 10_000);
	const closed = await run.close();
	assert.equal(closed.confirmed, true);
	const result = await run.exited;
	assert.equal(result.confirmedEmpty, true);
	for (const name of names) {
		const pid = pids[name]!;
		const created = list.processes.find((one) => one.pid === pid)?.createdMs;
		await waitGone(pid, created);
	}
});

test("#882 job: CREATE_BREAKAWAY_FROM_JOB cannot leave the job", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const ps = write(dir, "breakaway.ps1", `Add-Type @"
using System; using System.Runtime.InteropServices;
public class Breakaway {
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError; }
 [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CreateProcess(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
 public static int Try(string app, string cmd) { STARTUPINFO si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); PROCESS_INFORMATION pi; bool ok = CreateProcess(app, new System.Text.StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x01000000 | 0x00000010, IntPtr.Zero, null, ref si, out pi); if (!ok) return Marshal.GetLastWin32Error(); return 0; }
}
"@
$code = [Breakaway]::Try($args[0], '"' + $args[0] + '" "' + $args[1] + '" "' + $args[2] + '"')
[Console]::Out.Write($code)
`);
	const root = write(dir, "root.cjs", `const {spawnSync}=require("node:child_process"); const fs=require("node:fs");
const [ps, hold, pidFile, outFile] = process.argv.slice(2);
const r = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps, process.execPath, hold, pidFile], { encoding: "utf8", windowsHide: true });
fs.writeFileSync(outFile, JSON.stringify({ code: Number(String(r.stdout || "").trim()), stderr: String(r.stderr || "") }));
setInterval(()=>{}, 1000);
`);
	const mine = owned(t);
	const run = startPodaJob({ command: process.execPath, args: [root, ps, hold, join(dir, "escaped.pid"), join(dir, "out.json")], env: cleanEnv() });
	const ready = await run.ready();
	mine.track(ready.rootPid, ready.rootCreatedMs);
	const out = await waitFor("breakaway result", () => (existsSync(join(dir, "out.json")) ? (JSON.parse(readFileSync(join(dir, "out.json"), "utf8")) as { code: number; stderr: string }) : null));
	const escaped = readPid(join(dir, "escaped.pid"));
	assert.ok(out.code === 0 || out.code === 5, `unexpected CreateProcess result ${JSON.stringify(out)}`);
	if (out.code === 5) assert.equal(escaped, null, "CreateProcess was refused and no process exists");
	if (escaped) {
		const list = await run.list();
		for (const one of list.processes) mine.track(one.pid, one.createdMs);
		assert.ok(processIn(list, escaped), `CREATE_BREAKAWAY_FROM_JOB did not leave the job: ${escaped} is listed`);
		const created = list.processes.find((one) => one.pid === escaped)?.createdMs;
		const closed = await run.close();
		assert.equal(closed.confirmed, true);
		await run.exited;
		await waitGone(escaped, created);
	} else {
		const closed = await run.close();
		assert.equal(closed.confirmed, true);
		await run.exited;
	}
});

test("#882 job: npm -> cmd -> node stays in the job and closes completely", { skip, timeout: 90_000 }, async (t) => {
	const dir = tempDir(t);
	write(dir, "hold.cjs", HOLD);
	write(dir, "package.json", JSON.stringify({ name: "poda-job-chain", version: "1.0.0", private: true, scripts: { hold: "node hold.cjs pid.txt log.txt" } }));
	const mine = owned(t);
	const run = startPodaJob({
		command: process.env.ComSpec || "cmd.exe",
		args: ["/d", "/s", "/c", "npm run hold"],
		cwd: dir,
		env: cleanEnv(),
	});
	const ready = await run.ready();
	mine.track(ready.rootPid, ready.rootCreatedMs);
	const nodePid = await waitFor("npm script node pid", () => readPid(join(dir, "pid.txt")), 25_000);
	const list = await run.list();
	for (const one of list.processes) mine.track(one.pid, one.createdMs);
	assert.ok(processIn(list, nodePid), `node ${nodePid} is in the job`);
	assert.ok(list.processes.length >= 3, `expected cmd/npm/node chain, got ${JSON.stringify(list.processes)}`);
	const closed = await run.close();
	assert.equal(closed.confirmed, true);
	const result = await run.exited;
	assert.equal(result.confirmedEmpty, true);
	const nodeCreated = list.processes.find((one) => one.pid === nodePid)?.createdMs;
	await waitGone(nodePid, nodeCreated);
});

test("#882 job: a root that exits alone leaving a child writing is detected, stopped and reported (P1 identity from Job report)", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const root = write(dir, "root.cjs", `const {spawn}=require("node:child_process"); const fs=require("node:fs");
const [hold, pidFile, logFile] = process.argv.slice(2);
const child = spawn(process.execPath, [hold, pidFile, logFile], { detached: true, stdio: "ignore", windowsHide: true });
child.unref();
const timer = setInterval(() => { if (fs.existsSync(logFile) && fs.statSync(logFile).size > 0) { clearInterval(timer); process.exit(7); } }, 10);
setTimeout(() => process.exit(7), 4000);
`);
	const result = await runInPodaJob({ command: process.execPath, args: [root, hold, join(dir, "child.pid"), join(dir, "child.log")], env: cleanEnv() });
	const childPid = readPid(join(dir, "child.pid"));
	assert.ok(childPid, "the child wrote its pid");
	assert.equal(result.exitCode, 7, "the root's exit code is passed through");
	assert.equal(result.report?.inJob, true);
	assert.equal(result.confirmedEmpty, true);
	assert.ok((result.leftOver ?? 0) >= 1, `the child was seen as left over (${result.leftOver})`);
	// P1: Identity comes directly from the Job report captured BEFORE termination, NEVER queried after exit!
	const childFromReport = result.report?.leftOverProcesses?.find((p) => p.pid === childPid);
	assert.ok(childFromReport && childFromReport.createdMs > 0, "leftover child identity recorded in Job report");
	await waitGone(childPid!, childFromReport!.createdMs);
	const before = statSync(join(dir, "child.log")).size;
	await sleep(250);
	const after = statSync(join(dir, "child.log")).size;
	assert.equal(after, before, "the leftover child stopped writing");
});

test("#882 job: killing PODA (the parent wrapper) kills everything in the job", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const root = write(dir, "root.cjs", `const {spawn}=require("node:child_process");
const [hold, pidFile, logFile] = process.argv.slice(2);
spawn(process.execPath, [hold, pidFile, logFile], { detached: true, stdio: "ignore", windowsHide: true }).unref();
setInterval(()=>{}, 1000);
`);
	const parent = write(dir, "parent.cjs", `const fs=require("node:fs");
(async()=>{
 const startPodaJob = ${jobGroupImport};
 const [root, hold, dir] = process.argv.slice(2);
 const run = startPodaJob({ command: process.execPath, args: [root, hold, dir + "/child.pid", dir + "/child.log"], env: process.env });
 const ready = await run.ready();
 // Wait until the child is visible inside the Job Object so its identity comes directly from the Job (P1).
 let childEntry = null;
 const deadline = Date.now() + 10000;
 while (Date.now() < deadline && !childEntry) {
   const pidText = fs.existsSync(dir + "/child.pid") ? Number(fs.readFileSync(dir + "/child.pid", "utf8").trim()) : 0;
   if (pidText > 0) {
     const list = await run.list();
     childEntry = list.processes.find((p) => p.pid === pidText) || null;
   }
   if (!childEntry) await new Promise((r) => setTimeout(r, 20));
 }
 fs.writeFileSync(dir + "/ready.json", JSON.stringify({
   helperPid: run.helperPid,
   rootPid: ready.rootPid,
   rootCreatedMs: ready.rootCreatedMs,
   childPid: childEntry ? childEntry.pid : 0,
   childCreatedMs: childEntry ? childEntry.createdMs : 0,
 }));
 setInterval(()=>{}, 1000);
})();
`);
	const mine = owned(t);
	const wrapper = spawn(process.execPath, [parent, root, hold, dir], { stdio: "ignore", windowsHide: true, env: cleanEnv() });
	t.after(() => { try { wrapper.kill("SIGKILL"); } catch { /* gone */ } });
	const info = await waitFor("ready.json", () => {
		if (!existsSync(join(dir, "ready.json"))) return null;
		return JSON.parse(readFileSync(join(dir, "ready.json"), "utf8")) as {
			helperPid: number; rootPid: number; rootCreatedMs: number; childPid: number; childCreatedMs: number;
		};
	});
	assert.ok(info.childPid > 0 && info.childCreatedMs > 0, "grandchild identity came directly from live Job list");
	mine.track(info.rootPid, info.rootCreatedMs);
	mine.track(info.childPid, info.childCreatedMs);
	// Kill only the parent wrapper this test started.
	wrapper.kill("SIGKILL");
	await new Promise<void>((done) => wrapper.once("close", () => done()));
	await waitGone(info.rootPid, info.rootCreatedMs);
	await waitGone(info.childPid, info.childCreatedMs);
});

test("#882 job: killing the helper kills the whole job (KILL_ON_JOB_CLOSE)", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const root = write(dir, "root.cjs", `const {spawn}=require("node:child_process");
const [hold, pidFile, logFile] = process.argv.slice(2);
spawn(process.execPath, [hold, pidFile, logFile], { detached: true, stdio: "ignore", windowsHide: true }).unref();
setInterval(()=>{}, 1000);
`);
	const mine = owned(t);
	const run = startPodaJob({ command: process.execPath, args: [root, hold, join(dir, "child.pid"), join(dir, "child.log")], env: cleanEnv() });
	const ready = await run.ready();
	mine.track(ready.rootPid, ready.rootCreatedMs);
	const childPid = await waitFor("child pid", () => readPid(join(dir, "child.pid")));
	const list = await run.list();
	for (const one of list.processes) mine.track(one.pid, one.createdMs);
	assert.equal(processIn(list, childPid), true);
	run.kill();
	const result = await run.exited;
	assert.equal(result.aborted, true);
	await waitGone(ready.rootPid, ready.rootCreatedMs);
	const childCreated = list.processes.find((one) => one.pid === childPid)?.createdMs;
	await waitGone(childPid, childCreated);
});

test("#882 job: cancelling during startup leaves no process behind (P1: never queries PID after exit)", { skip, timeout: 90_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const root = write(dir, "root.cjs", `const {spawn}=require("node:child_process");
const [hold, pidFile, logFile] = process.argv.slice(2);
spawn(process.execPath, [hold, pidFile, logFile], { detached: true, stdio: "ignore", windowsHide: true }).unref();
setInterval(()=>{}, 1000);
`);
	const mine = owned(t);
	// Deterministic cancellation points: already aborted, immediately on start, on pipe connected, and on ready.
	for (const phase of ["pre_aborted", "immediate", "on_connected", "on_ready"] as const) {
		const sub = join(dir, phase);
		mkdirSync(sub, { recursive: true });
		const ac = new AbortController();
		if (phase === "pre_aborted") ac.abort();
		const run = startPodaJob({
			command: process.execPath,
			args: [root, hold, join(sub, "child.pid"), join(sub, "child.log")],
			env: cleanEnv(),
			signal: ac.signal,
		});
		let listedBeforeAbort: readonly { pid: number; createdMs: number }[] = [];
		if (phase === "immediate") {
			ac.abort();
		} else if (phase === "on_connected") {
			await run.connected().catch(() => undefined);
			ac.abort();
		} else if (phase === "on_ready") {
			const st = await run.ready();
			mine.track(st.rootPid, st.rootCreatedMs);
			const list = await run.list();
			listedBeforeAbort = list.processes;
			for (const one of list.processes) mine.track(one.pid, one.createdMs);
			ac.abort();
		}
		const result = await run.exited;
		assert.equal(result.aborted, true, `phase ${phase}: marked aborted`);
		assert.equal(result.exitCode, null, `phase ${phase}: no exit code when cancelled`);

		// P1: Verify ONLY processes whose identity came from the Job list or Job report — NEVER call processStartTime after exit!
		if (result.report?.rootPid && result.report.rootCreatedMs) {
			mine.track(result.report.rootPid, result.report.rootCreatedMs);
			await waitGone(result.report.rootPid, result.report.rootCreatedMs);
		}
		for (const one of [...listedBeforeAbort, ...(result.report?.leftOverProcesses ?? [])]) {
			if (one.pid > 0 && one.createdMs > 0) {
				mine.track(one.pid, one.createdMs);
				await waitGone(one.pid, one.createdMs);
			}
		}
		// If child managed to write a log before abort, verify it stopped writing.
		const logPath = join(sub, "child.log");
		if (existsSync(logPath)) {
			const s1 = statSync(logPath).size;
			await sleep(150);
			assert.equal(statSync(logPath).size, s1, `phase ${phase}: child log must not grow after abort`);
		}
	}
});

test("#882 job: two projects at once, closing one leaves the other untouched", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const root = write(dir, "root.cjs", `const {spawn}=require("node:child_process");
const [hold, pidFile, logFile] = process.argv.slice(2);
spawn(process.execPath, [hold, pidFile, logFile], { detached: true, stdio: "ignore", windowsHide: true }).unref();
setInterval(()=>{}, 1000);
`);
	const mine = owned(t);
	const start = async (name: string): Promise<{ run: PodaJobRun; rootPid: number; rootCreated: number; childPid: number; childCreated: number }> => {
		const sub = join(dir, name);
		mkdirSync(sub);
		const run = startPodaJob({ command: process.execPath, args: [root, hold, join(sub, "child.pid"), join(sub, "child.log")], env: cleanEnv() });
		const ready = await run.ready();
		const childPid = await waitFor(`${name} child`, () => readPid(join(sub, "child.pid")));
		const list = await run.list();
		for (const one of list.processes) mine.track(one.pid, one.createdMs);
		const childCreated = list.processes.find((one) => one.pid === childPid)?.createdMs;
		assert.ok(childCreated !== undefined);
		return { run, rootPid: ready.rootPid, rootCreated: ready.rootCreatedMs, childPid, childCreated };
	};
	const [alpha, beta] = [await start("alpha"), await start("beta")];
	const closed = await alpha.run.close();
	assert.equal(closed.confirmed, true);
	const alphaResult = await alpha.run.exited;
	assert.equal(alphaResult.confirmedEmpty, true);
	await waitGone(alpha.rootPid, alpha.rootCreated);
	await waitGone(alpha.childPid, alpha.childCreated);
	assert.equal(mayExist(beta.rootPid), true, "the other project's root still lives");
	assert.equal(mayExist(beta.childPid), true, "the other project's child still lives");
	const betaList = await beta.run.list();
	assert.ok(processIn(betaList, beta.rootPid));
	assert.ok(processIn(betaList, beta.childPid));
	assert.equal(processIn(betaList, alpha.rootPid), false);
	await beta.run.close();
	await beta.run.exited;
	await waitGone(beta.rootPid, beta.rootCreated);
	await waitGone(beta.childPid, beta.childCreated);
});

test("#882 job: twenty jobs at once all close and confirm empty", { skip, timeout: 90_000 }, async (t) => {
	const env = cleanEnv();
	const mine = owned(t);
	const runs = Array.from({ length: 20 }, () =>
		startPodaJob({ command: process.execPath, args: ["-e", "setTimeout(()=>{}, 30000)"], env }),
	);
	const ready = await Promise.all(runs.map((run) => run.ready()));
	for (let i = 0; i < runs.length; i++) mine.track(ready[i]!.rootPid, ready[i]!.rootCreatedMs);
	const lists = await Promise.all(runs.map((run) => run.list()));
	for (let i = 0; i < lists.length; i++) {
		assert.ok(lists[i]!.active >= 1, "the root is listed");
		assert.ok(processIn(lists[i]!, ready[i]!.rootPid), "the root is inside its job");
	}
	const closed = await Promise.all(runs.map((run) => run.close()));
	for (const one of closed) {
		assert.equal(one.confirmed, true);
		assert.equal(one.active, 0);
	}
	const results = await Promise.all(runs.map((run) => run.exited));
	for (const result of results) assert.equal(result.confirmedEmpty, true);
	for (const one of ready) await waitGone(one.rootPid, one.rootCreatedMs);
});

test("#882 P11: nested groups — closing inner leaves outer alive, and closing OUTER kills inner helper, root, and child", { skip, timeout: 90_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const innerRoot = write(dir, "inner-root.cjs", `const {spawn}=require("node:child_process");
const [hold, pidFile, logFile] = process.argv.slice(2);
spawn(process.execPath, [hold, pidFile, logFile], { detached: true, stdio: "ignore", windowsHide: true }).unref();
setInterval(()=>{}, 1000);
`);
	const outerRoot = write(dir, "outer-root.cjs", `const fs=require("node:fs");
(async()=>{
 const startPodaJob = ${jobGroupImport};
 const [innerRoot, hold, dir] = process.argv.slice(2);
 const inner = startPodaJob({ command: process.execPath, args: [innerRoot, hold, dir + "/inner-child.pid", dir + "/inner-child.log"], env: process.env });
 const ready = await inner.ready();
 fs.writeFileSync(dir + "/inner.json", JSON.stringify({ rootPid: ready.rootPid, rootCreatedMs: ready.rootCreatedMs, helperPid: inner.helperPid }));
 const wait = setInterval(async () => {
   if (!fs.existsSync(dir + "/close-inner")) return;
   clearInterval(wait);
   const closed = await inner.close();
   await inner.exited;
   fs.writeFileSync(dir + "/inner-closed.json", JSON.stringify(closed));
 }, 20);
 setInterval(()=>{}, 1000);
})();
`);
	const mine = owned(t);

	// Part 1: Closing INNER group leaves OUTER alive.
	const sub1 = join(dir, "inner-first");
	mkdirSync(sub1, { recursive: true });
	const outer1 = startPodaJob({ command: process.execPath, args: [outerRoot, innerRoot, hold, sub1], env: cleanEnv() });
	const outer1Ready = await outer1.ready();
	mine.track(outer1Ready.rootPid, outer1Ready.rootCreatedMs);
	const inner1Info = await waitFor("inner1.json", () =>
		existsSync(join(sub1, "inner.json"))
			? (JSON.parse(readFileSync(join(sub1, "inner.json"), "utf8")) as { rootPid: number; rootCreatedMs: number; helperPid: number })
			: null,
	);
	const inner1Child = await waitFor("inner1 child pid", () => readPid(join(sub1, "inner-child.pid")));
	const outer1List = await outer1.list();
	for (const one of outer1List.processes) mine.track(one.pid, one.createdMs);
	const inner1ChildCreated = outer1List.processes.find((one) => one.pid === inner1Child)?.createdMs;
	assert.ok(inner1ChildCreated !== undefined);
	assert.ok(processIn(outer1List, outer1Ready.rootPid));
	assert.ok(processIn(outer1List, inner1Info.rootPid));
	assert.ok(processIn(outer1List, inner1Child));
	writeFileSync(join(sub1, "close-inner"), "1");
	const inner1Closed = await waitFor("inner1-closed.json", () =>
		existsSync(join(sub1, "inner-closed.json"))
			? (JSON.parse(readFileSync(join(sub1, "inner-closed.json"), "utf8")) as { confirmed: boolean })
			: null,
	);
	assert.equal(inner1Closed.confirmed, true);
	await waitGone(inner1Info.rootPid, inner1Info.rootCreatedMs);
	await waitGone(inner1Child, inner1ChildCreated);
	assert.equal(mayExist(outer1Ready.rootPid), true, "closing inner group left outer root alive");
	const closed1 = await outer1.close();
	assert.equal(closed1.confirmed, true);
	await outer1.exited;
	await waitGone(outer1Ready.rootPid, outer1Ready.rootCreatedMs);

	// Part 2 (P11): Closing OUTER group directly kills inner helper, inner root, AND inner detached child!
	const sub2 = join(dir, "outer-first");
	mkdirSync(sub2, { recursive: true });
	const outer2 = startPodaJob({ command: process.execPath, args: [outerRoot, innerRoot, hold, sub2], env: cleanEnv() });
	const outer2Ready = await outer2.ready();
	mine.track(outer2Ready.rootPid, outer2Ready.rootCreatedMs);
	const inner2Info = await waitFor("inner2.json", () =>
		existsSync(join(sub2, "inner.json"))
			? (JSON.parse(readFileSync(join(sub2, "inner.json"), "utf8")) as { rootPid: number; rootCreatedMs: number; helperPid: number })
			: null,
	);
	const inner2Child = await waitFor("inner2 child pid", () => readPid(join(sub2, "inner-child.pid")));
	const outer2List = await outer2.list();
	for (const one of outer2List.processes) mine.track(one.pid, one.createdMs);
	const inner2HelperCreated = outer2List.processes.find((one) => one.pid === inner2Info.helperPid)?.createdMs;
	const inner2ChildCreated = outer2List.processes.find((one) => one.pid === inner2Child)?.createdMs;
	assert.ok(inner2HelperCreated !== undefined, "inner helper is inside outer job with verified creation time");
	assert.ok(inner2ChildCreated !== undefined, "inner detached child is inside outer job with verified creation time");
	assert.ok(processIn(outer2List, inner2Info.rootPid));

	// Close ONLY the outer group — never touch inner directly!
	const closed2 = await outer2.close();
	assert.equal(closed2.confirmed, true);
	assert.equal(closed2.active, 0);
	const res2 = await outer2.exited;
	assert.equal(res2.confirmedEmpty, true);
	await waitGone(outer2Ready.rootPid, outer2Ready.rootCreatedMs);
	await waitGone(inner2Info.helperPid, inner2HelperCreated);
	await waitGone(inner2Info.rootPid, inner2Info.rootCreatedMs);
	await waitGone(inner2Child, inner2ChildCreated);
});

test("#882 job: a process launched by WMI or a scheduled task is NOT in the job and survives closing it (P1 creation-time identity)", { skip, timeout: 90_000 }, async (t) => {
	const dir = tempDir(t);
	const hold = write(dir, "hold.cjs", HOLD);
	const wmiStop = join(dir, "wmi.stop");
	const taskStop = join(dir, "task.stop");

	// P1: Capture PID + creation time AT CREATION TIME (verified by CommandLine match) rather than after exit.
	const wmiPs = write(dir, "wmi.ps1", `param([string]$Node,[string]$Hold,[string]$PidFile,[string]$StopFile,[string]$IdFile)
$cmd = '"' + $Node + '" "' + $Hold + '" "' + $PidFile + '" "" "' + $StopFile + '"'
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
if ($r.ReturnValue -ne 0) { throw "WMI create failed: $($r.ReturnValue)" }
$proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($r.ProcessId)"
if ($null -eq $proc -or $proc.CommandLine -notlike "*$PidFile*") { throw "WMI process identity not verified at creation" }
$ms = [int64]([DateTimeOffset]$proc.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()
$json = @{ pid = [int]$r.ProcessId; createdMs = $ms } | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($IdFile, $json)
`);
	const taskPs = write(dir, "task.ps1", `param([string]$Node,[string]$Hold,[string]$PidFile,[string]$LogFile,[string]$StopFile,[string]$IdFile)
$p = Start-Process -FilePath $Node -ArgumentList @($Hold, $PidFile, $LogFile, $StopFile) -WindowStyle Hidden -PassThru
$ms = [int64]([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
$json = @{ pid = [int]$p.Id; createdMs = $ms } | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($IdFile, $json)
`);
	const taskBat = write(
		dir,
		"task.bat",
		`@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "${taskPs}" "${process.execPath}" "${hold}" "${join(dir, "task.pid")}" "${join(dir, "task.log")}" "${taskStop}" "${join(dir, "task-id.json")}"\r\n`,
	);
	const taskName = `PodaJob882-${process.pid}-${Date.now()}`;
	const taskTr = `"${taskBat}"`;
	const root = write(dir, "root.cjs", `const {spawnSync}=require("node:child_process"); const fs=require("node:fs");
const [wmiPs, hold, dir, taskName, taskTr, wmiStop] = process.argv.slice(2);
spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", wmiPs, process.execPath, hold, dir + "/wmi.pid", wmiStop, dir + "/wmi-id.json"], { windowsHide: true });
spawnSync("schtasks.exe", ["/create", "/tn", taskName, "/tr", taskTr, "/sc", "once", "/st", "23:59", "/f"], { windowsHide: true });
spawnSync("schtasks.exe", ["/run", "/tn", taskName], { windowsHide: true });
fs.writeFileSync(dir + "/root-ready", "1");
setInterval(()=>{}, 1000);
`);
	const mine = owned(t);
	const cleanupTask = (): void => {
		try { writeFileSync(wmiStop, "stop"); } catch { /* ignore */ }
		try { writeFileSync(taskStop, "stop"); } catch { /* ignore */ }
		spawnSync("schtasks.exe", ["/delete", "/tn", taskName, "/f"], { windowsHide: true, stdio: "ignore" });
	};
	t.after(cleanupTask);
	const run = startPodaJob({ command: process.execPath, args: [root, wmiPs, hold, dir, taskName, taskTr, wmiStop], env: cleanEnv() });
	const ready = await run.ready();
	mine.track(ready.rootPid, ready.rootCreatedMs);
	const wmiId = await waitFor("WMI creation identity", () => readPidIdentity(join(dir, "wmi-id.json")), 25_000);
	const taskId = await waitFor("scheduled task creation identity", () => readPidIdentity(join(dir, "task-id.json")), 25_000);
	await waitFor("root ready", () => existsSync(join(dir, "root-ready")), 25_000);
	mine.track(wmiId.pid, wmiId.createdMs);
	mine.track(taskId.pid, taskId.createdMs);
	const list = await run.list();
	assert.equal(processIn(list, wmiId.pid), false, "the WMI process is outside the job");
	assert.equal(processIn(list, taskId.pid), false, "the scheduled-task process is outside the job");
	const closed = await run.close();
	assert.equal(closed.confirmed, true);
	const result = await run.exited;
	assert.equal(result.confirmedEmpty, true);
	await waitGone(ready.rootPid, ready.rootCreatedMs);
	assert.equal(await gone(wmiId.pid, wmiId.createdMs), false, "the WMI process survived the job");
	assert.equal(await gone(taskId.pid, taskId.createdMs), false, "the scheduled-task process survived the job");
	await mine.kill(wmiId.pid, wmiId.createdMs);
	await mine.kill(taskId.pid, taskId.createdMs);
	cleanupTask();
	await waitGone(wmiId.pid, wmiId.createdMs);
	await waitGone(taskId.pid, taskId.createdMs);
});

test("#882 job: simulated OpenCode shared service outside survives; one started inside dies with its group", { skip, timeout: 60_000 }, async (t) => {
	const dir = tempDir(t);
	const service = write(dir, "fake-opencode.cjs", `const fs=require("node:fs");
const [pidFile, logFile] = process.argv.slice(2);
fs.writeFileSync(pidFile, String(process.pid));
fs.appendFileSync(logFile, "start " + process.pid + "\\n");
setInterval(()=>{}, 1000);
`);
	const mine = owned(t);
	const outsidePidFile = join(dir, "outside.pid");
	const outside = spawn(process.execPath, [service, outsidePidFile, join(dir, "outside.log")], { stdio: "ignore", windowsHide: true, env: cleanEnv() });
	t.after(() => { try { outside.kill("SIGKILL"); } catch { /* gone */ } });
	const outsidePid = await waitFor("outside service pid", () => readPid(outsidePidFile));
	assert.equal(outside.pid, outsidePid);
	assert.equal(outside.exitCode, null, "child handle still live when recording creation time");
	const outsideStart = await processStartTime(outsidePid);
	assert.ok(outsideStart !== null);
	mine.track(outsidePid, outsideStart);

	const root = write(dir, "root.cjs", `const {spawn}=require("node:child_process");
const [service, dir] = process.argv.slice(2);
spawn(process.execPath, [service, dir + "/inside.pid", dir + "/inside.log"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
setInterval(()=>{}, 1000);
`);
	const run = startPodaJob({ command: process.execPath, args: [root, service, dir], env: cleanEnv() });
	const ready = await run.ready();
	mine.track(ready.rootPid, ready.rootCreatedMs);
	const insidePid = await waitFor("inside service pid", () => readPid(join(dir, "inside.pid")));
	const list = await run.list();
	for (const one of list.processes) mine.track(one.pid, one.createdMs);
	assert.ok(processIn(list, insidePid), "the service started by the agent is inside the job");
	assert.equal(processIn(list, outsidePid), false, "the shared service started before is outside the job");
	const closed = await run.close();
	assert.equal(closed.confirmed, true);
	await run.exited;
	const insideCreated = list.processes.find((one) => one.pid === insidePid)?.createdMs;
	await waitGone(insidePid, insideCreated);
	assert.equal(await gone(outsidePid, outsideStart), false, "the shared service outside survived");

	const standalone = await runInPodaJob({
		command: process.execPath,
		args: ["-e", "process.stdout.write('standalone'); process.exit(0)"],
		env: cleanEnv({ OPENCODE_STANDALONE: "1" }),
	});
	assert.equal(standalone.stdout, "standalone");
	assert.equal(standalone.confirmedEmpty, true);
	assert.equal(await gone(outsidePid, outsideStart), false, "standalone left the shared service alone");
	await mine.kill(outsidePid, outsideStart);
	await waitGone(outsidePid, outsideStart);
});
