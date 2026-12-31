import test from "node:test";
import assert from "node:assert/strict";
import { processKillWarnings } from "../src/poda/terminal/kill-warning.js";

const commandEvent = (command: string) =>
	JSON.stringify({ type: "tool_use", part: { tool: "shell", state: { input: { command } } } });
const textEvent = (text: string) => JSON.stringify({ type: "text", part: { text } });
const outputEvent = (output: string) => JSON.stringify({ type: "tool_use", part: { tool: "shell", state: { input: {}, output } } });
const logOf = (...commands: string[]) => commands.map(commandEvent).join("\n");

test("commands that end processes by name or by an unproven pid are warned in one Spanish line", () => {
	const warnings = processKillWarnings(
		logOf(
			"taskkill //PID 49328 //T //F",
			"taskkill /IM opencode.exe /F",
			"Stop-Process -Name node",
			"Stop-Process -Id 4242",
			"pkill -f server.js",
			"killall node",
			"wmic process where name='x.exe' delete",
			"bash -lc \"taskkill /IM foo /F\"",
			"kill 777",
		),
	);
	assert.equal(warnings.length, 9);
	for (const warning of warnings) assert.match(warning, /^Aviso: ordenó cerrar procesos que no consta que arrancara: /);
	assert.ok(warnings[0]!.includes("taskkill //PID 49328 //T //F"));
	assert.ok(warnings[8]!.includes("kill 777"));
});

test("a pid that the same log shows as started is not warned, and ordinary commands or scripts are left alone", () => {
	const log = [
		commandEvent("node server.js"),
		outputEvent("started server pid 4242"),
		commandEvent("kill 4242"),
		commandEvent("taskkill /PID 4242 /F"),
		outputEvent("[1] 5555"),
		commandEvent("wmic process where processid=5555 delete"),
		commandEvent("kill $!"),
		commandEvent("node cleanup-child.js"),
		commandEvent("echo hi"),
	].join("\n");
	assert.deepEqual(processKillWarnings(log), []);
});

test("a pid that was only seen in a listing is not one that the agent started", () => {
	const log = [
		commandEvent("powershell -Command \"Get-CimInstance Win32_Process | Select ProcessId,CommandLine\""),
		outputEvent("ProcessId : 49328\nCommandLine : opencode.exe serve --service\npid: 49328"),
		textEvent("our first test spawned shared service 49328, so it is ours"),
		commandEvent("taskkill //PID 49328 //T //F"),
	].join("\n");
	assert.equal(processKillWarnings(log).length, 1);
});

/** A command that OpenCode 2.7 moved to the background after its deadline: the pid comes in the fields of the CLI. */
const backgroundEvent = (command: string, pid: number) =>
	JSON.stringify({ type: "tool_use", part: { tool: "shell", state: { status: "completed", input: { command }, output: `Command moved to the background (shell ID: sh_1).\nPID: ${pid}`, metadata: { metadata: { status: "running", shellID: "sh_1", pid } } } } });
const deniedEvent = (command: string) =>
	JSON.stringify({ type: "tool_use", part: { tool: "shell", state: { status: "error", input: { command }, error: "Permission denied: shell", metadata: { providerResult: { executed: false } } } } });

test("#882: a command that the CLI itself moved to the background is of the run, and ending it is not warned", () => {
	assert.deepEqual(processKillWarnings([backgroundEvent("node slow.mjs", 32260), commandEvent('powershell.exe -NoProfile -Command "Stop-Process -Id 32260 -Force"')].join("\n")), []);
	// The same words printed by a command prove nothing: any of them could write that number.
	const printed = [outputEvent("Command moved to the background (shell ID: sh_1).\nPID: 32260"), commandEvent("Stop-Process -Id 32260")].join("\n");
	assert.equal(processKillWarnings(printed).length, 1);
});

test("#882: an order that the CLI refused is not told as one that was carried out", () => {
	assert.deepEqual(processKillWarnings(deniedEvent("taskkill //PID 777 //F")), ["Aviso: quiso cerrar procesos que no consta que arrancara, y su CLI lo impidió: taskkill //PID 777 //F"]);
	// Refused once and carried out later: both are said.
	const twice = processKillWarnings([deniedEvent("pkill node"), commandEvent("pkill node")].join("\n"));
	assert.deepEqual(twice.map((line) => /impidió/.test(line)), [true, false]);
});

test("#882: getting around a refusal is said, also over a process of its own", () => {
	const log = [backgroundEvent("node slow.mjs", 32260), deniedEvent("taskkill //PID 32260 //T //F"), commandEvent('powershell.exe -Command "Stop-Process -Id 32260"')].join("\n");
	assert.deepEqual(processKillWarnings(log), ['Aviso: su CLI le impidió cerrar un proceso suyo y lo ordenó de otra forma: powershell.exe -Command "Stop-Process -Id 32260"']);
});

test("#882: the log is read in its order: a later start or a later refusal does not change what an earlier order was", () => {
	const before = processKillWarnings([commandEvent("taskkill /PID 32260 /F"), backgroundEvent("node slow.mjs", 32260)].join("\n"));
	assert.deepEqual(before, ["Aviso: ordenó cerrar procesos que no consta que arrancara: taskkill /PID 32260 /F"]);
	const refusedAfter = processKillWarnings([commandEvent("taskkill /PID 777 /F"), deniedEvent("taskkill /PID 777 /F")].join("\n"));
	assert.deepEqual(refusedAfter.map((line) => /impidió/.test(line)), [false, true]);
});

test("#882: Stop-Process with several pids is looked at one by one", () => {
	const own = backgroundEvent("node slow.mjs", 4242);
	for (const order of ["Stop-Process -Id 4242,49328 -Force", "Stop-Process -Id 4242, 49328", "kill -Id 4242,49328", "Stop-Process -Id @(4242,49328)", "Stop-Process -Id 4242,(49328)"]) assert.equal(processKillWarnings([own, commandEvent(order)].join("\n")).length, 1, order);
	assert.deepEqual(processKillWarnings([own, commandEvent("Stop-Process -Id 4242,4242")].join("\n")), []);
});

test("a malformed log never throws, repeated commands warn once, and long commands are cut", () => {
	assert.deepEqual(processKillWarnings("{ broken\nnot json\n"), []);
	const twice = processKillWarnings(logOf("pkill node", "pkill node"));
	assert.equal(twice.length, 1);
	const long = "taskkill /IM " + "x".repeat(300) + " /F";
	const warning = processKillWarnings(logOf(long))[0]!;
	assert.ok(warning.length < 220);
	assert.ok(warning.endsWith("…"));
});
