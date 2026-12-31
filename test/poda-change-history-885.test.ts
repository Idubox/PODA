/** #885: from a file to who changed it, for what, who reviewed it and what test ran on it. The records are written here: no CLI, network or account. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PodaAgentPort } from "../src/poda/terminal/agents.js";
import { changesOf, declarationLines, historyRequest, historyText, type HistoryTask } from "../src/poda/terminal/change-history.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { projectKey } from "../src/poda/terminal/evidence-now.js";
import { hashTaskFiles } from "../src/poda/terminal/task-recovery.js";

const day = (hour: string): string => `2026-12-30T${hour}:00.000Z`;
const record = (at: string, fields: Partial<PodaDelegationRecord>): PodaDelegationRecord => ({ v: 1, at: day(at), kind: "run", parent: "poda-terminal:s:1", asked: "work", slot: "work-1", words: [], needHash: "", files: 0, labels: [], project: "p1", ...fields });
const wrote = (at: string, runId: string, hash: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord => record(at, { runId, ranSlot: "work-1", harness: "opencode", model: "m", ok: true, outcome: "finished", wrote: true, changed: ["src/a.ts", "src/b.ts"], fileHashes: { "src/a.ts": hash }, ...fields });
const audit = (at: string, runId: string, hash: string, fields: Partial<PodaDelegationRecord>): PodaDelegationRecord => record(at, { runId, slot: "audit-1", ranSlot: "audit-1", ok: true, outcome: "finished", evidence: { files: ["src/a.ts"], coverage: "full", hashes: { "src/a.ts": hash } } as unknown as PodaDelegationRecord["evidence"], ...fields });
const checked = (at: string, ok: boolean, hash: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord => record(at, { kind: "direct", direct: "test", slot: null, testName: "test", testScope: [], testRevision: { "src/a.ts": hash }, ok, ...fields });
const TASKS: HistoryTask[] = [{ id: "task-1", title: "Arregla el inicio de sesión", operations: [{ id: "work-1-aa", runId: "IDU-1", label: "work-1: corrige la espera", kind: "agent", safety: "never", state: "completed", startedAt: day("09:00"), updatedAt: day("10:00") }] as unknown as HistoryTask["operations"] }];

test("885 history: each change has its task, its review and its test, and an answer about another content says so", () => {
	const history = [
		wrote("10:00", "IDU-1", "h1", { exclusive: false, dirty: ["src/a.ts"] }),
		audit("10:10", "IDU-2", "h1", { reviewed: ["IDU-1"], verdict: "defects", defects: 2, attributed: { "IDU-1": 2 } }),
		checked("10:20", false, "h1"),
		wrote("11:00", "IDU-3", "h2"),
		checked("11:05", true, "other"),
		audit("11:10", "IDU-4", "h2", { reviewed: ["IDU-3"], verdict: "clean", clean: true }),
		record("12:00", { kind: "direct", direct: "edit", slot: null, ok: true, file: "src/a.ts", changed: ["src/a.ts"], wrote: true }),
	];
	const said = historyText({ file: "src/a.ts", history, project: "p1", tasks: TASKS, now: "h9" });
	const [head, edit, second, first] = said.split("\n\n") as [string, string, string, string];
	assert.match(head, /3 recorded changes, newest first/);
	assert.match(edit, /^2026-12-30 12:00 · the orchestrator edited it\n {2}no review or test of it is on record$/);
	assert.match(second, /work-1 \(opencode · m\) · run IDU-3 · finished/);
	assert.match(second, /audit-1 · run IDU-4 found nothing$/m);
	assert.match(second, /test \(whole project\) passed; it ran on another content/);
	assert.match(first, /for: "Arregla el inicio de sesión" \(task-1\) · asked: work-1: corrige la espera/);
	assert.match(first, /with it: src\/b\.ts/);
	assert.match(first, /another agent was writing[^]*without a commit before this/);
	assert.match(first, /IDU-2 found 2 problems in this work$/m);
	assert.match(first, /test \(whole project\) failed$/m);
	assert.doesNotMatch(first, /IDU-4|passed/, "what came after another change is not of this one");
});

test("885 history: only a review that ended and saw it all found nothing", () => {
	const of = (fields: Partial<PodaDelegationRecord>): string => historyText({ file: "src/a.ts", history: [wrote("10:00", "IDU-1", "h1"), audit("10:10", "IDU-2", "h0", { reviewed: ["IDU-1"], ...fields })], project: "p1", tasks: [] });
	assert.match(of({ verdict: "partial" }), /did not see all the changes; it read another content/);
	assert.match(of({ verdict: "inconclusive" }), /left it inconclusive/);
	assert.match(of({ verdict: "blocked", outcome: "incomplete" }), /did not finish its review \(incomplete\)/);
	assert.match(of({ verdict: "blocked" }), /could not see the changes/);
});

test("885 history: nothing is said to be right of a content, a file or a project that was not the one seen", () => {
	const of = (...more: PodaDelegationRecord[]): string => historyText({ file: "src/a.ts", history: [wrote("10:00", "IDU-1", "h1"), ...more], project: "p1", tasks: [], now: "h1" });
	assert.match(of(checked("10:10", true, "h1", { project: undefined }), audit("10:20", "IDU-2", "h1", { project: undefined, verdict: "clean", clean: true })), /no review or test of it is on record/, "it may be of another project");
	const clean = { reviewed: ["IDU-1"], verdict: "clean", clean: true } as const;
	assert.match(of(audit("10:20", "IDU-2", "h1", { ...clean, evidence: { files: ["src/b.ts"], coverage: "full", hashes: { "src/b.ts": "b1" } } as unknown as PodaDelegationRecord["evidence"] })), /found nothing; PODA did not give it this file/);
	assert.match(of(audit("10:20", "IDU-2", "h1", { ...clean, evidence: undefined })), /found nothing; which content it read is not known/);
	// The problems of a review go with the work that they are of.
	const several = { reviewed: ["IDU-1", "IDU-9"], verdict: "defects", defects: 2 } as const;
	assert.match(of(audit("10:20", "IDU-2", "h1", { ...several, attributed: { "IDU-9": 2 } })), /found 2 problems in other work, and none put down to this$/m);
	assert.match(of(audit("10:20", "IDU-2", "h1", { ...several, defects: undefined, unattributed: 1 })), /found 1 problem that it did not put down to any agent's work$/m);
	// Another test that passes does not hide the one that fails.
	const tests = of(checked("10:10", false, "h1"), checked("10:20", true, "h1", { testName: "test:unit" }));
	assert.match(tests, /test \(whole project\) failed\n[^]*test:unit \(whole project\) passed$/m);
	assert.doesNotMatch(of(checked("10:10", false, "h1"), checked("10:20", true, "h1")), /failed/, "the same one passed later");
	// A change without its content on record: what a test saw cannot be said to be that.
	const edited = record("11:00", { kind: "direct", direct: "edit", slot: null, ok: true, file: "src/a.ts", changed: ["src/a.ts"], wrote: true });
	assert.match(of(edited, checked("11:10", true, "h2")), /passed; which content this left is not on record/);
});

test("885 history: another project is not this one, and a record that does not say which is only counted", () => {
	const history = [wrote("10:00", "IDU-1", "h1", { project: "p2" }), wrote("10:30", "IDU-2", "h1", { project: undefined }), record("10:40", { kind: "direct", direct: "hit", file: "src/a.ts", ok: true }), record("10:50", { kind: "direct", direct: "edit", file: "src/a.ts", ok: false })];
	assert.deepEqual(changesOf(history, "./src/a.ts", "p1"), { own: [], unsure: 1 });
	const said = historyText({ file: "src/a.ts", history, project: "p1", tasks: [] });
	assert.match(said, /no record of changing it \(its record begins 2026-12-30 10:00\)[^]*1 older record of a file with this name/);
	assert.doesNotMatch(said, /IDU-/);
});

test("885 history: a declaration goes up to the next one, and `@history` is what asks for it", () => {
	const text = "import x from 'x';\n\nexport function one(a: string): void;\nexport function one(a: number): void;\nexport function one(a: unknown): void {\n\tx(a);\n}\n\n/** Two. */\nexport const two = 2;\n";
	assert.deepEqual(declarationLines("a.ts", text, "one"), { from: 3, to: 7 });
	assert.deepEqual(declarationLines("a.ts", text, "two"), { from: 10, to: 10 });
	assert.deepEqual(declarationLines("a.ts", text, "three"), { names: ["one", "two"] });
	assert.deepEqual(historyRequest("src/a.ts@history?one"), { file: "src/a.ts", symbol: "one" });
	assert.deepEqual(historyRequest("src/a.ts@history"), { file: "src/a.ts", symbol: null });
	assert.deepEqual(historyRequest("guia.md@history?Uso de @history"), { file: "guia.md", symbol: "Uso de @history" });
	assert.equal(historyRequest("src/a.ts"), null);
});

function project(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-history-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	mkdirSync(join(dir, "src"));
	return dir;
}

test("885 history: `look` gives it, git says of which commit each line is, and a file that agents changed says that there is one", async (t) => {
	const dir = project(t);
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { windowsHide: true, encoding: "utf8" });
	git("init", "-q");
	writeFileSync(join(dir, "src/a.ts"), "export function one() {\n\treturn 1;\n}\n\nexport const two = 2;\n");
	git("add", ".");
	git("commit", "-q", "-m", "first: one and two");
	writeFileSync(join(dir, "src/a.ts"), "export function one() {\n\treturn 11;\n}\n\nexport const two = 2;\n");
	const hash = hashTaskFiles(dir, ["src/a.ts"])["src/a.ts"]!;
	const records: PodaDelegationRecord[] = [wrote("10:00", "IDU-1", hash, { project: projectKey(dir) })];
	const port: PodaAgentPort = { list: () => [], send: () => { throw new Error("nobody starts"); } };
	const options: DelegateToolOptions = { port, workingDir: dir, clean: true, manos: true, parent: "poda-terminal:s:2", ledger: { record: (one) => void records.push(one), history: () => records } };
	const look = async (what: string) => { const said = await callDelegateTool({ look: what }, options); return { text: said.content[0]!.text, isError: said.isError === true }; };

	assert.match((await look("src/a.ts")).text, /return 11;[^]*\[1 agent run on record changed it: look "src\/a\.ts@history"/);
	assert.doesNotMatch((await look("src/a.ts:1-2")).text, /@history/);
	const whole = await look("src/a.ts@history");
	assert.equal(whole.isError, false);
	assert.match(whole.text, /1 recorded change[^]*now as the newest one left it[^]*run IDU-1[^]*Last commits of the file:\n {2}[0-9a-f]+ \S+ first: one and two/);
	assert.match((await look("src/a.ts@history?one")).text, /one is in lines 1-3\.[^]*1 not in a commit yet\n {2}2 from [0-9a-f]{9} \S+ first: one and two/);
	const none = await look("src/a.ts@history?tres");
	assert.ok(none.isError);
	assert.match(none.text, /no top-level declaration called tres\. It has: one, two\./);
	assert.ok((await look("src@history")).isError);
	assert.ok((await look("../fuera.ts@history")).isError, "outside the project, the same rule as for any file");

	// What the orchestrator edits says of which project it is, and shows.
	assert.equal((await callDelegateTool({ action: "edit", edit: { file: "src/a.ts", old: "two = 2", new: "two = 22" } }, options)).isError, undefined);
	assert.equal(records.at(-1)!.project, projectKey(dir));
	assert.match((await look("src/a.ts@history")).text, /2 recorded changes[^]*now as the newest one left it[^]*the orchestrator edited it/);
	if (process.platform === "win32") assert.match((await look("SRC/A.ts@history")).text, /2 recorded changes[^]*first: one and two/, "git is asked with the capitals of the disk");
	writeFileSync(join(dir, "src/a.ts"), "export const two = 3;\n");
	assert.match((await look("src/a.ts@history")).text, /has changed since the newest one/, "by hand, after an edit of the orchestrator");
	// One that is really called like that is a file.
	writeFileSync(join(dir, "nota@history"), "hola\n");
	assert.match((await look("nota@history")).text, /hola/);
	rmSync(join(dir, "src/a.ts"));
	assert.match((await look("src/a.ts@history")).text, /changed since the newest one|run IDU-1/, "a file that is gone still has a past");
});
