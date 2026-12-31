/** #885: a long answer comes in parts, and what was not read is said. The agents are simulated: no CLI, network or account. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PodaAgentPort } from "../src/poda/terminal/agents.js";
import { cutText, partsNote, splitAnswer } from "../src/poda/terminal/answer-parts.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";

const report = (sections: number, lines: number): string => Array.from({ length: sections }, (_, s) => `## Sección ${s + 1}\n${Array.from({ length: lines }, (_, l) => `s${s + 1} l${l + 1}: ${"dato ".repeat(12)}`).join("\n")}`).join("\n\n");

function lab(t: TestContext, answer: string, other: { readonly ok?: boolean; readonly runs?: undefined } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "poda-answer-parts-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const port: PodaAgentPort = {
		list: () => [{ slot: "consult-1", harness: "opencode", model: "m", effort: null, role: "Consulta", canWrite: false }],
		send: () => ({ cancel: () => {}, done: Promise.resolve({ ok: other.ok ?? true, text: answer, slot: "consult-1", harness: "opencode", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: "IDU-1" }) }),
	};
	const options: DelegateToolOptions = { port, workingDir: dir, clean: false, parent: "poda-terminal:t:1", started: { count: 0 }, active: new Set(), runs: new Map(), busy: new Map(), answered: new Map(), closed: { value: false }, writing: { count: 0 }, waits: { waitMs: 2_000, stopMs: 200 }, ...("runs" in other ? { runs: undefined } : {}) };
	return async (input: Record<string, unknown>) => {
		const result = await callDelegateTool(input, options);
		return { text: result.content[0]?.text ?? "", isError: result.isError === true };
	};
}

test("885 parts: together they are exactly the answer, none is longer than its room, and a title begins one when it can", () => {
	for (const [whole, room] of [[report(9, 40), 9_000], ["x".repeat(5_000), 1_000], ["á😀".repeat(700), 101], ["a\n".repeat(900), 97], ["", 50], ["\n\n\n", 2], [report(1, 3), 100_000]] as const) {
		const parts = splitAnswer(whole, room);
		assert.equal(parts.map((part) => part.text).join(""), whole);
		for (const part of parts) {
			assert.ok(part.text.length <= room, `${part.text.length} > ${room}`);
			assert.doesNotMatch(part.text, /[\uD800-\uDBFF]$/, "no character is cut in two");
		}
		for (const [index, part] of parts.entries()) if (index > 0 && parts[index - 1]!.text.endsWith("\n")) assert.equal(part.from, parts[index - 1]!.to + 1);
	}
	const parts = splitAnswer(report(9, 40), 9_000);
	assert.ok(parts.length > 2 && parts.every((part) => part.text.startsWith("## Sección")));
	assert.deepEqual(parts.flatMap((part) => part.titles), Array.from({ length: 9 }, (_, s) => `Sección ${s + 1}`));
});

test("885 parts: the list of what is left stays small with any number of parts, and still says all of them", () => {
	const parts = splitAnswer(report(400, 12), 2_000);
	assert.ok(parts.length > 100);
	const note = partsNote(parts, new Set([0, 5]), "work-1-aaaaaa");
	assert.ok(note.length < 4_000, String(note.length));
	assert.match(note, new RegExp(`parts 2-5: lines [^]*parts 7-${parts.length}: lines \\d+-${parts.at(-1)!.to}\\n[^]*#2" gives that part`));
	assert.equal(cutText("abc😀", 4), "abc");
	assert.equal(cutText("abc😀", 5), "abc😀");
});

test("885 parts: what PODA says of a run is never cut, however many parts there are", async (t) => {
	const call = lab(t, report(600, 90));
	const first = await call({ need: "revisa todo el módulo", agent: "consult-1" });
	assert.ok(first.text.length <= 45_000);
	assert.doesNotMatch(first.text, /\[cut: /);
	const id = /`run` "(consult-1-[0-9a-f]{6})#2"/.exec(first.text)![1]!;
	await call({ action: "check", run: `${id}#2` });
	const again = await call({ action: "check", run: `${id}#1` });
	assert.match(again.text, /part 1 of \d+[^]*#3" gives that part/, "the first one again says what is left by now");
});

test("885 parts: a long report is given whole in parts, and each says what is still unread", async (t) => {
	const whole = report(20, 90);
	assert.ok(whole.length > 100_000);
	const call = lab(t, whole);
	const first = await call({ need: "revisa todo el módulo", agent: "consult-1" });
	assert.ok(first.text.length <= 45_000, "it still fits where the CLIs show it");
	assert.match(first.text, /this answer is long: part 1 of (\d), lines 1-\d+ of \d+/);
	const total = Number(/part 1 of (\d)/.exec(first.text)![1]);
	const id = /`run` "(consult-1-[0-9a-f]{6})#2"/.exec(first.text)![1]!;
	assert.match(first.text, new RegExp(`Not given yet[^]*part 2: lines [^\\n]*Sección[^]*part ${total}: lines`));
	// Out of order: what is said to be missing is what is missing.
	const last = await call({ action: "check", run: `${id}#${total}` });
	assert.match(last.text, /part 2: lines/);
	assert.doesNotMatch(last.text.slice(-600), new RegExp(`part ${total}: lines`));
	const said = [first.text, last.text];
	for (let part = 2; part < total; part++) said.push((await call({ action: "check", run: `${id}#${part}` })).text);
	assert.match(said.at(-1)!, /All \d parts of this answer were given/);
	const all = said.join("\n");
	for (const line of whole.split("\n")) assert.ok(all.includes(line.trimEnd()), line.slice(0, 30));
	// The answer itself is still the first part, and one that is not there is said.
	assert.match((await call({ action: "check", run: id })).text, /part 1 of/);
	const none = await call({ action: "check", run: `${id}#${total + 1}` });
	assert.ok(none.isError);
	assert.match(none.text, /There is no part/);
});

test("885 parts: one that failed is given in parts too, and nobody is sent to ask for a part where no run can be named", async (t) => {
	const long = report(20, 90);
	const failed = await lab(t, long, { ok: false })({ need: "revisa el módulo", agent: "consult-1" });
	assert.ok(failed.isError && failed.text.length <= 45_000);
	assert.match(failed.text, /part 1 of \d[^]*#2" gives that part/);
	const unnamed = await lab(t, long, { runs: undefined })({ need: "revisa el módulo", agent: "consult-1" });
	assert.match(unnamed.text, /\[cut: \d+ characters more\]$/);
	assert.doesNotMatch(unnamed.text, /`check`/);
});

test("885 parts: a short answer says nothing of parts", async (t) => {
	const call = lab(t, "La petición entra por src/a.ts:12.");
	const said = await call({ need: "dónde entra", agent: "consult-1" });
	assert.doesNotMatch(said.text, /\bparts?\b/);
	const started = await call({ need: "otra cosa", agent: "consult-1", action: "start" });
	const id = /Started (\S+)/.exec(started.text)?.[1] ?? /(consult-1-[0-9a-f]{6})/.exec(started.text)?.[1];
	if (id) assert.match((await call({ action: "check", run: `${id}#2` })).text, /in one piece|no answer yet/);
});
