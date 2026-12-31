/** #882: what one project ends never reaches another, with disposable processes of these tests only. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { startText, type ProcessStart } from "../src/process-start.js";
import { processStartTime } from "../src/poda/terminal/process-kill.js";
import { endRun, stopMemory, type StoppableRecord } from "../src/poda/terminal/run-stop.js";
import { cleanupWorkerCapsule } from "../src/worker-capsule.js";

const sleeper = (t: TestContext) => {
	const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
	const closed = new Promise<void>((done) => child.once("close", () => done()));
	t.after(async () => {
		child.kill();
		await closed;
	});
	return { pid: child.pid!, alive: () => child.exitCode === null && child.signalCode === null, closed };
};
/** The moment of another process: what a record keeps when its number was given again. */
const earlier = (start: ProcessStart): ProcessStart => (typeof start === "number" ? start - 60_000 : start.replace(/\d+$/, (ticks) => String(Number(ticks) - 6_000)));
const settle = (ms: number) => new Promise((resume) => setTimeout(resume, ms));

test("#882: two projects at work, and the stop of one leaves the other's process alone", { timeout: 60_000 }, async (t) => {
	const [alpha, beta] = [sleeper(t), sleeper(t)];
	const recordOf = async (one: typeof alpha): Promise<() => StoppableRecord> => {
		const pidStartedAt = startText((await processStartTime(one.pid))!);
		return () => ({ status: one.alive() ? "running" : "failed", pid: one.pid, pidStartedAt });
	};
	const [readAlpha] = [await recordOf(alpha), await recordOf(beta)];
	assert.equal(await endRun({ read: readAlpha }), "stopped");
	await alpha.closed;
	await settle(200);
	assert.equal(beta.alive(), true);
});

test("#882: a number that now is of another project's process is never ended, and the stop stays unconfirmed", { timeout: 60_000 }, async (t) => {
	const beta = sleeper(t);
	const began = (await processStartTime(beta.pid))!;
	// The record of the first project names that number, from before: its own process ended and the system gave the number again.
	const stale: StoppableRecord = { status: "running", pid: beta.pid, pidStartedAt: startText(earlier(began)) };
	assert.equal(await endRun({ read: () => stale, confirmMs: 50, pauseMs: 5 }), "unconfirmed");
	// PODA closed and opened again: nothing is kept in memory, and the record says the same.
	assert.equal(await endRun({ read: () => stale, memory: stopMemory(), confirmMs: 50, pauseMs: 5 }), "unconfirmed");
	// Once its record says that it failed, its process is known to have ended: by itself, and not by this stop.
	assert.equal(await endRun({ read: () => ({ ...stale, status: "failed" }) }), "finished");
	await settle(200);
	assert.equal(beta.alive(), true);
});

test("#882: a late stop of a run whose start nobody recorded ends nothing", { timeout: 60_000 }, async (t) => {
	const beta = sleeper(t);
	assert.equal(await endRun({ read: () => ({ status: "failed", pid: beta.pid }), confirmMs: 50, pauseMs: 5 }), "unconfirmed");
	await settle(200);
	assert.equal(beta.alive(), true);
});

test("#882: cleaning a capsule takes away its links and never what they point to, however deep", (t) => {
	const root = mkdtempSync(join(tmpdir(), "poda-scope-882-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const other = join(root, "otro-proyecto");
	mkdirSync(other);
	writeFileSync(join(other, "suyo.txt"), "intacto");
	const home = join(root, "idu");
	const capsule = join(home, "runtime", "capsules", "run-1");
	const deep = join(capsule, "a", "b", "c", "d", "e");
	mkdirSync(deep, { recursive: true });
	// A junction needs no rights on Windows.
	for (const at of [join(capsule, "enlace"), join(deep, "enlace")]) symlinkSync(other, at, process.platform === "win32" ? "junction" : "dir");
	assert.equal(cleanupWorkerCapsule(capsule, home), true);
	assert.equal(existsSync(capsule), false);
	assert.equal(readFileSync(join(other, "suyo.txt"), "utf8"), "intacto");
	// A capsule that is itself a link is only unlinked, and a folder outside is refused.
	const linked = join(home, "runtime", "capsules", "run-2");
	symlinkSync(other, linked, process.platform === "win32" ? "junction" : "dir");
	cleanupWorkerCapsule(linked, home);
	assert.equal(cleanupWorkerCapsule(other, home), false);
	assert.equal(readFileSync(join(other, "suyo.txt"), "utf8"), "intacto");
});
