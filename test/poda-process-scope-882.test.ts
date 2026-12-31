/** #882: what one project ends never reaches another, with disposable processes of these tests only. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { startText, type ProcessStart } from "../src/process-start.js";
import { askRecordedProcessToClose, processStartTime } from "../src/poda/terminal/process-kill.js";
import { endRun, stopMemory, type StoppableRecord } from "../src/poda/terminal/run-stop.js";
import { escalateKill } from "../src/process-utils.js";
import { cleanupFiles } from "../src/runner.js";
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

test("#882: the forced end that comes seconds later reaches nobody else under the same number", () => {
	const sent = (began: string | null, now: string | null, fails: readonly number[] = []): number[] => {
		const targets: number[] = [];
		escalateKill(70, began, () => now, (pid, signal) => {
			if (signal !== 0) targets.push(pid);
			if (fails.includes(pid)) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
		});
		return targets;
	};
	assert.deepEqual(sent("a", "a"), [-70]);
	assert.deepEqual(sent("a", "a", [-70]), [-70, 70]);
	// The number is of another process now, or nobody can tell: nothing is sent.
	assert.deepEqual(sent("a", "b"), []);
	assert.deepEqual(sent(null, "b"), []);
	// The first process ended: what is left of its group is still its own, and the number alone is not.
	assert.deepEqual(sent("a", null, [70]), [-70]);
	// It is there and its start could not be read, or never was: it may be of anybody.
	assert.deepEqual(sent("a", null), []);
	assert.deepEqual(sent(null, null, [70]), []);
});

test("#882: asking a process of Windows to close checks that it is the recorded one", { timeout: 60_000 }, async (t) => {
	const beta = sleeper(t);
	const began = (await processStartTime(beta.pid))!;
	assert.equal(await askRecordedProcessToClose(beta.pid, earlier(began)), false);
	// It has no window: it cannot be asked, and nothing is forced on it.
	assert.equal(await askRecordedProcessToClose(beta.pid, began), false);
	assert.equal(beta.alive(), true);
});

test("#882: the end of a run never takes the capsule of another one at work, nor follows a capsules folder that leads elsewhere", (t) => {
	const root = mkdtempSync(join(tmpdir(), "poda-scope-882-"));
	const before = process.env.IDU_HOME;
	t.after(() => {
		if (before === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = before;
		rmSync(root, { recursive: true, force: true });
	});
	const home = join(root, "idu");
	process.env.IDU_HOME = home;
	const capsuleOf = (runId: string) => join(home, "runtime", "capsules", runId);
	for (const name of ["run-A", join("run-B", "oc-home"), "codex-home-run-B"]) mkdirSync(capsuleOf(name), { recursive: true });
	writeFileSync(join(home, "runtime", "run-B.runner.pid"), "1");
	const specOf = (capsuleDir: string) => ({ runId: "run-A", capsuleDir }) as Parameters<typeof cleanupFiles>[0];
	for (const dir of [capsuleOf("run-B"), join(capsuleOf("run-B"), "oc-home"), `${capsuleOf("run-B")}/.`, capsuleOf("codex-home-run-B")]) {
		cleanupFiles(specOf(dir));
		assert.equal(existsSync(dir), true, dir);
	}
	cleanupFiles(specOf(capsuleOf("run-A")));
	assert.equal(existsSync(capsuleOf("run-A")), false);
	// The whole folder of capsules is a link to another project.
	const other = join(root, "otro");
	mkdirSync(join(other, "run-1"), { recursive: true });
	writeFileSync(join(other, "run-1", "suyo.txt"), "intacto");
	const linkedHome = join(root, "idu-2");
	mkdirSync(join(linkedHome, "runtime"), { recursive: true });
	symlinkSync(other, join(linkedHome, "runtime", "capsules"), process.platform === "win32" ? "junction" : "dir");
	assert.equal(cleanupWorkerCapsule(join(linkedHome, "runtime", "capsules", "run-1"), linkedHome), false);
	assert.equal(readFileSync(join(other, "run-1", "suyo.txt"), "utf8"), "intacto");
	// A credential with a second name outside: only the name inside the capsule goes.
	const outside = join(root, "auth-de-fuera.json");
	writeFileSync(outside, "intacto");
	mkdirSync(capsuleOf("run-C"), { recursive: true });
	linkSync(outside, join(capsuleOf("run-C"), "auth.json"));
	assert.equal(cleanupWorkerCapsule(capsuleOf("run-C"), home), true);
	assert.equal(readFileSync(outside, "utf8"), "intacto");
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
