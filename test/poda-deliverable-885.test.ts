/** #885: an agent that ends saying that it waits for another delivered nothing. The agents are simulated: no CLI, network or account. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PodaAgentPort } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { onlyWaits } from "../src/poda/terminal/deliverable.js";

const WAITING = [
	"Waiting for the audit to finish.",
	"I'm waiting on the background agent.",
	"I’ve launched the review in the background. I’ll report back once it completes.",
	"Launched two explorers; still waiting for their results.",
	"The review is still running. When it finishes, I'll summarize the findings.",
	"I'll let you know when it is done.",
	"Espero a que termine audit-1.",
	"He lanzado la auditoría en segundo plano y espero a su resultado.",
	"La auditoría sigue en marcha.\n\nTe aviso en cuanto acabe.",
	"Entendido. Quedo a la espera de los otros agentes.",
	"**Cuando termine, resumiré los hallazgos.**",
	"For now, I'll wait.",
	"The auditor is still running, and I'm waiting for it.",
];

const DELIVERED = [
	"",
	"Hecho.",
	"Hecho. Espero que te sirva.",
	"Espero tu confirmación.",
	"I'm waiting for your approval before I touch the database.",
	"The test hangs waiting for the lock.",
	"El proceso se queda esperando a que se libere el bloqueo.",
	"Launched the build.",
	"src/a.ts:12 calls retry(). I'll look at the rest when you ask.",
	"Fixed the bug in parser.ts. Waiting for the audit to finish.",
	"¿Espero a que termine audit-1?",
	// It waits for whoever reads it, said in other ways.
	"Estoy esperando a que me autorices.",
	"Espero a que lo apruebes para seguir.",
	"I'll wait for approval from you.",
	"Waiting for permission to run the migration.",
	// What it found is in the same sentence as the wait.
	"Found three defects, and I'm waiting for the auditor.",
	"La prueba falla por un puerto fijo y espero a que termine audit-1.",
	"Waiting for the audit to finish.\n```\nresult: 3\n```",
	`Waiting for the audit to finish. ${"It reads the file. ".repeat(60)}`,
];

test("885: only an answer that says nothing but that it waits is taken for one", () => {
	for (const text of WAITING) assert.equal(onlyWaits(text), true, text);
	for (const text of DELIVERED) assert.equal(onlyWaits(text), false, text.slice(0, 80));
});

test("885: such a run is recorded as incomplete, and the orchestrator is told so with what it said", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-deliverable-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const records: PodaDelegationRecord[] = [];
	let answer = WAITING[2]!;
	let sent = 0;
	const port: PodaAgentPort = {
		list: () => [{ slot: "consult-1", harness: "opencode", model: "m", effort: null, role: "Consulta", canWrite: false }],
		send: () => (sent++, { cancel: () => {}, done: Promise.resolve({ ok: true, text: answer, slot: "consult-1", harness: "opencode", model: "m", sessionId: null, durationMs: 10, tokens: null, notes: [], runId: `IDU-${sent}` }) }),
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: dir,
		clean: false,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 2_000, stopMs: 200 },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
	const ask = async (): Promise<string> => (await callDelegateTool({ need: "explica el recorrido de una petición", agent: "consult-1" }, options)).content[0]?.text ?? "";
	const said = await ask();
	assert.match(said, /delivered nothing: recorded as incomplete/);
	assert.match(said, /launched the review in the background/, "what it said is given all the same");
	assert.equal(records.at(-1)?.outcome, "incomplete");
	// The same request again is work to do, and not the answer of before.
	answer = "La petición entra por src/a.ts:12.";
	const again = await ask();
	assert.equal(sent, 2);
	assert.match(again, /src\/a\.ts:12/);
	assert.doesNotMatch(again, /delivered nothing/);
	assert.equal(records.at(-1)?.outcome, "finished");
});
