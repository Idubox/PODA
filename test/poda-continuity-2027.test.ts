/**
 * CONTINUIDAD-2027: what the user said has to reach whoever goes on with the task. Every check reads the text that the
 * destination receives, not the task id nor the checkpoint. Incident and design: docs/poda/continuidad-2027-audit.md.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PodaAgentPort } from "../src/poda/terminal/agents.js";
import { callDelegateTool } from "../src/poda/terminal/delegate-server.js";
import { promptRoom } from "../src/poda/terminal/orchestrator.js";
import { PACKET_LIMIT_CHARS } from "../src/poda/terminal/task-context.js";
import { buildTaskFingerprint } from "../src/poda/terminal/task-recovery.js";
import { constraintLine, contextOf, DECISIONS, lab, missing, RESTRICTIONS, SAID, sized, untilLastTransfer, type Facts, type Lab } from "./continuity-2027-lab.js";

const arrives = (prompt: string, facts: Facts, where = ""): void => {
	const lost = missing(contextOf(prompt), facts);
	assert.ok(lost.length === 0, `lost${where && ` (${where})`}: ${lost.join(" · ")}`);
};
const follow = (count: number, length = 0): string[] => Array.from({ length: count }, (_, i) => {
	const text = `Seguimiento ${i + 1}: revisa el apartado ${i + 1} del diseño y dime si falta algo.`;
	return length > text.length ? sized(length, text, "principio") : text;
});
const DECISION = "DECISIÓN: el motor de datos es SQLite y el nombre vigente es PATO OBSIDIANA.";
const DECIDED: Facts = { [DECISION]: /el motor de datos es SQLite y el nombre vigente es PATO OBSIDIANA/ };

/** What is checked. The R cases were seen failing before the correction, all but R02. */
const WHOLE = "complete recovery", DETECTS = "detects what is missing", BLOCKS = "blocks", ONCE = "no duplicates", ORDER = "order and validity", APART = "isolation";
const check = (what: string, name: string, work: (t: TestContext) => Promise<void>): void => void test(`[${what}] ${name}`, work);
const fingerprint = (h: Lab) => buildTaskFingerprint({ workingDir: h.workDir, includeGit: false });
const packetOf = (h: Lab, options: { readonly currentText?: string; readonly limitChars?: number } = {}) => h.tasks().buildRecoveryPacket(h.tasks().activeTask()!.id, { mode: "poda", currentFingerprint: fingerprint(h), ...options })!;
const seqOf = (h: Lab, text: string): number => h.tasks().readEvents(h.tasks().activeTask()!.id).filter((event) => event.data.text === text || event.data.goal === text).at(-1)!.seq;
const times = (text: string, part: string): number => text.split(part).length - 1;

// ------------------------------------------------------------ what already holds, and has to go on holding

test("G1 disk: every message of the user is whole in the log after 150 more and a restart, and can be asked for", async (t) => {
	const h = lab(t);
	const id = await untilLastTransfer(h);
	h.earlier(follow(150));
	await h.restart({ cli: "claude", model: "opus", effort: "high" });
	const said = h.tasks().readEvents(id).filter((event) => event.type === "instruction").map((event) => event.data.text);
	assert.deepEqual(said.slice(0, 3), [SAID.codex, SAID.status, SAID.helium]);
	assert.equal(said.length, 153);
	assert.equal(h.tasks().readFullBrief(id), SAID.brief);
	assert.match(h.tasks().readTaskDetail(id, { section: "events", limit: 50 }), /PATO OBSIDIANA/);
});

test("G2 isolation: a new task receives nothing of the one before, and a session that has the context is sent only the message", async (t) => {
	const h = lab(t);
	await untilLastTransfer(h);
	await h.turn(SAID.check);
	assert.equal((await h.turn("sigue")).prompt, "sigue");
	const other = await h.turn("Nueva tarea: escribir una receta de pan");
	assert.doesNotMatch(other.prompt, /PATO|SQLite|CONTINUIDAD/);
});

test("G3 identity: one task and one new session for each destination of the real route", async (t) => {
	const h = lab(t);
	const id = await untilLastTransfer(h);
	await h.turn(SAID.check);
	assert.deepEqual([...new Set(h.received.map((call) => call.taskId))], [id]);
	const first = h.received.filter((call) => contextOf(call.prompt) !== "");
	assert.equal(first.map((call) => `${call.cli}/${call.model}/${call.sessionId}`).join(" "), "codex/gpt-6.3-astra/null antigravity/gemini-helium-xhigh/null claude/opus/null");
});

// ------------------------------------------------------------ the incident

check(WHOLE, "R01 real route: the last Claude receives the decisions in force", async (t) => {
	const h = lab(t);
	await untilLastTransfer(h);
	arrives((await h.turn(SAID.check)).prompt, DECISIONS);
});

check(WHOLE, "R02 real route: the last Claude receives every restriction", async (t) => {
	const h = lab(t);
	await untilLastTransfer(h);
	arrives((await h.turn(SAID.check)).prompt, RESTRICTIONS);
});

check(WHOLE, "R03 real route: the goal keeps the identifier whole", async (t) => {
	const h = lab(t);
	await untilLastTransfer(h);
	const goal = /^Goal: .*$/m.exec(contextOf((await h.turn(SAID.check)).prompt))?.[0] ?? "";
	assert.ok(!/CONTINUIDAD(?!-2027)/.test(goal), `cut goal: ${goal}`);
});

check(ORDER, "R04 real route: the changes of orchestrator arrive, in order, with the model that really answered", async (t) => {
	const h = lab(t);
	await untilLastTransfer(h);
	const context = contextOf((await h.turn(SAID.check)).prompt);
	assert.ok(/claude[\s\S]*codex[\s\S]*antigravity[\s\S]*claude/i.test(context), `only this arrives: ${/orchestrator changed[^|\n]*/.exec(context)?.[0]}`);
	// The CLI was chosen with one model and the user changed it before writing.
	assert.ok(context.includes("in order: claude/opus → codex/gpt-6.3-astra → antigravity/gemini-helium-xhigh (chosen first: antigravity/gemini-4-neon-high) → claude/opus (now)\n"));
});

// ------------------------------------------------------------ size and position

for (const size of [1_000, 8_000, 9_000]) {
	check(WHOLE, `R05 a decision in the last message of ${size} characters arrives from its start, middle and end`, async (t) => {
		for (const where of ["principio", "centro", "final"] as const) {
			const h = lab(t);
			await h.ready();
			await h.turn("Diseñar el inventario");
			const said = sized(size, DECISION, where);
			await h.turn(said);
			h.moveTo("codex");
			const context = contextOf((await h.turn("continúa")).prompt);
			arrives(`${context}\n\n[User message]\n`, DECIDED, where);
			assert.ok(context.includes(said), "whole, not only its decision");
			assert.match(context, /^Context: COMPLETE/m);
		}
	});
}

for (const where of ["principio", "centro", "final"] as const) {
	check(DETECTS, `R05 a decision in a message of 40000 characters (${where}): it is said that it is not whole, and it goes whole when the user wants`, async (t) => {
		const h = lab(t);
		await h.ready();
		await h.turn("Diseñar el inventario");
		const said = sized(40_000, DECISION, where);
		await h.turn(said);
		const seq = seqOf(h, said);
		h.moveTo("antigravity");
		const asked = h.held("continúa");
		assert.match(h.screen(), new RegExp(`Contexto incompleto: solo va una parte de #${seq} \\(faltan \\d+ caracteres\\)`));
		assert.match(asked.items.find((item) => item.id === "all")!.detail, /~\d+ tok/);
		h.pick("some");
		const context = contextOf(h.received.at(-1)!.prompt);
		const missed = Number(new RegExp(`^Context: INCOMPLETE — only part of #${seq} \\((\\d+) chars missing\\)`, "m").exec(context)?.[1]);
		const parts = context.slice(context.indexOf(`#${seq} `, context.indexOf("Messages of the user"))).split(/\n… \[\d+ chars of #\d+ are missing here\]\n/);
		const [head, tail] = [parts[0]!.slice(`#${seq} `.length), parts[1]!.split("\n")[0]!];
		assert.ok(said.startsWith(head) && said.endsWith(tail) && head.length + tail.length + missed === said.length, "what it says that is missing is what is missing");
		// The provider fails: the decision of the user lasts for the next attempt, which can also take everything.
		h.received.at(-1)!.finish({ ok: false, text: "FATAL", sessionId: null });
		await h.settle();
		h.moveTo("claude");
		h.moveTo("antigravity");
		arrives(h.decide("continúa ahora", "all").prompt, DECIDED);
		assert.match(contextOf(h.received.at(-1)!.prompt), /^Context: COMPLETE/m);
	});
}

for (const count of [20, 50, 150]) {
	check(WHOLE, `R06 a decision followed by ${count} short messages arrives`, async (t) => {
		const h = lab(t);
		await h.ready();
		await h.turn("Diseñar el inventario");
		await h.turn(DECISION);
		h.earlier(follow(count));
		h.moveTo("codex");
		arrives((await h.turn("continúa")).prompt, DECIDED);
	});
}

check(WHOLE, "R07 a message written during a turn arrives whole", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario");
	const at = new Date().toISOString();
	h.tasks().appendEvent(h.tasks().activeTask()!.id, "live_msg", { msg: { id: "m1", seq: 1, text: sized(700, DECISION, "final"), critico: false, state: "cli_received", at, updatedAt: at } });
	h.moveTo("codex");
	arrives((await h.turn("continúa")).prompt, DECIDED);
});

// ------------------------------------------------------------ what is in force

check(ORDER, "R08 successive changes: the last one is read after the ones it replaces", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario PATO COBALTO");
	await h.turn("Corrección: el nombre definitivo es PATO COBRE");
	await h.turn("El nombre definitivo cambia a PATO OBSIDIANA");
	h.moveTo("codex");
	const context = contextOf((await h.turn("continúa")).prompt);
	arrives(`${context}\n\n[User message]\n`, { "PATO OBSIDIANA": /PATO OBSIDIANA/ });
	assert.ok(context.lastIndexOf("PATO OBSIDIANA") > context.lastIndexOf("PATO COBRE"), "the replaced name is read last, with nothing that says which came later");
});

check(WHOLE, "R09 restrictions in words that no expression knows arrive after 20 more messages", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario");
	await h.turn("Ten en cuenta esto: mantente lejos de producción; ni se te ocurra abrir la tabla de clientes; los informes jamás salen de este equipo.");
	h.earlier(follow(20));
	h.moveTo("codex");
	arrives((await h.turn("continúa")).prompt, { producción: /lejos de producción/, clientes: /tabla de clientes/, informes: /jamás salen de este equipo/ });
});

check(ORDER, "R10 a revoked restriction that the brief still says is told as revoked", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario. - No modificar archivos. - No borrar copias.");
	await h.turn("Revoca la restricción: no modificar archivos");
	assert.deepEqual(h.tasks().activeTask()!.constraints, ["- No borrar copias."]);
	h.earlier(follow(20));
	h.moveTo("codex");
	const context = contextOf((await h.turn("continúa")).prompt);
	assert.match(context, /No modificar archivos/, "the brief goes as it was written");
	assert.ok(/revoked[^\n]*no modificar archivos|revoca la restricción: no modificar archivos/i.test(context), "the brief still forbids it and nothing says that it was lifted");
});

check(ORDER, "R11 what was asked for one answer, or of the product, is not told as binding for the task without its message", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario");
	await h.turn("Solo para esta respuesta te pido algo. No consultes herramientas. Después trabaja con normalidad.");
	await h.turn("Requisitos que cumplirá el programa. No enviar correos sin aprobación del encargado.");
	h.moveTo("codex");
	const context = contextOf((await h.turn("continúa")).prompt);
	// Each one arrives inside what the user said around it: that is what tells how far it goes.
	assert.match(context, /Solo para esta respuesta te pido algo\. No consultes herramientas\. Después trabaja con normalidad/);
	assert.match(context, /Requisitos que cumplirá el programa\. No enviar correos/);
	assert.equal(times(context, "No consultes herramientas"), 1, "and nowhere else");
	const line = constraintLine(context);
	const loose = ["No consultes herramientas", "No enviar correos"].filter((said) => line.includes(said) && !new RegExp(`#\\d+[^|]*${said}|${said}[^|]*#\\d+`).test(line));
	assert.ok(loose.length === 0, `told as "active & binding", without its message: ${loose.join(" · ")}`);
});

// ------------------------------------------------------------ restarts, old sessions, failures

check(WHOLE, "R12 PODA restarted and no native memory: another CLI receives everything through /resumen", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn(SAID.brief);
	const id = h.tasks().activeTask()!.id;
	h.moveTo("codex");
	await h.turn(SAID.codex);
	h.moveTo("antigravity", "gemini-helium-xhigh");
	await h.turn(SAID.helium);
	await h.restart({ cli: "antigravity", model: "gemini-helium-xhigh", effort: "auto" });
	h.recover(id, "switch", "claude");
	const call = await h.turn(SAID.check);
	assert.deepEqual([call.cli, call.sessionId, call.taskId], ["claude", null, id]);
	arrives(call.prompt, { ...DECISIONS, ...RESTRICTIONS });
});

check(ORDER, "R13 an old session that knows something else receives the change, and which of the two holds", async (t) => {
	const h = lab(t, { cli: "antigravity", model: "gemini-helium-xhigh", effort: "auto" });
	await h.ready();
	await h.turn(SAID.brief);
	await h.turn(SAID.codex, { text: "PATO COBRE con PostgreSQL" });
	const id = h.tasks().activeTask()!.id;
	await h.turn(SAID.helium, { ok: false, text: "quota exhausted", sessionId: null });
	await h.restart({ cli: "antigravity", model: "gemini-helium-xhigh", effort: "auto" });
	h.recover(id, "continue");
	const call = await h.turn(SAID.check);
	assert.ok(call.sessionId, "it is the old session");
	arrives(call.prompt, DECISIONS);
	assert.match(contextOf(call.prompt), /prevails|takes precedence|over what this session remembers/i, "nothing says which of the two holds");
	assert.ok(!call.prompt.includes(SAID.brief), "what it answered is not sent to it again");
});

check(WHOLE, "R14 a destination that fails twice: each of the three attempts has everything", async (t) => {
	const h = lab(t);
	await untilLastTransfer(h);
	const prompts: string[] = [];
	for (const [text, ok] of [[SAID.check, false], ["reintenta", false], ["otra vez", true]] as const) prompts.push((await h.turn(text, ok ? {} : { ok, text: "FATAL", sessionId: null })).prompt);
	prompts.forEach((prompt, i) => arrives(prompt, { ...DECISIONS, ...RESTRICTIONS }, `attempt ${i + 1}`));
});

check(WHOLE, "R15 a message whose turn failed in a session that goes on is told again", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario");
	await h.turn(DECISION, { ok: false, text: "quota exhausted", sessionId: null });
	const next = await h.turn("continúa");
	assert.ok(/PATO OBSIDIANA/.test(next.prompt), `it only receives: ${JSON.stringify(next.prompt)}`);
});

// ------------------------------------------------------------ when it does not fit

/** More than any packet of the default size can take, whichever messages are chosen for it. */
async function overflowing(t: TestContext, before: readonly string[] = []): Promise<{ readonly h: Lab; readonly said: string[] }> {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario");
	for (const text of before) await h.turn(text);
	const rest = follow(150, 600);
	h.earlier(rest);
	const said = ["Diseñar el inventario", ...before, ...rest];
	assert.ok(said.join("").length > 2 * PACKET_LIMIT_CHARS);
	return { h, said };
}

check(DETECTS, "R16 too much for the packet (150 messages of 600): the model and the user are told exactly what is missing, and nothing false", async (t) => {
	const { h, said } = await overflowing(t);
	h.moveTo("antigravity");
	assert.match(h.screen(), /Contexto incompleto: \d+ de tus 151 mensajes no caben/, "before writing anything");
	const { completeness, text: packet } = packetOf(h);
	const context = contextOf(h.decide("continúa", "some").prompt);
	assert.ok(context.length <= PACKET_LIMIT_CHARS, `${context.length} with everything it says`);
	// Whichever were chosen: each message is whole in the context or counted as missing, and none is both.
	const missed = said.filter((text) => !context.includes(text));
	assert.ok(missed.length > 0 && missed.length < said.length);
	assert.match(context, new RegExp(`^Context: INCOMPLETE — ${missed.length} of 151 messages of the user are not here \\(.*#\\d+.*\\)\\. ${missed.join("").length} chars left out`, "m"));
	// The one that decides whether a change may be automatic says the same of its own text.
	const left = said.filter((text) => !packet.includes(text));
	assert.deepEqual([completeness.omitted, completeness.omittedChars], [left.map((text) => seqOf(h, text)), left.join("").length]);
	assert.doesNotMatch(context, /constraints are all|every restriction|all (?:the )?constraints/i);
	// The newest are the ones that stay.
	assert.ok(context.includes(said.at(-1)!) && context.includes(said.at(-9)!));
});

check(WHOLE, "N01 an important correction followed by 150 long and trivial messages is still whole", async (t) => {
	const correction = sized(600, `Corrección: ${DECISION}`, "principio");
	const { h } = await overflowing(t, [correction]);
	assert.equal(h.tasks().getTask(h.tasks().activeTask()!.id)!.corrections.length, 1);
	h.moveTo("antigravity");
	const context = contextOf(h.decide("continúa", "some").prompt);
	assert.ok(context.includes(correction));
	assert.ok(context.indexOf(correction) < context.indexOf("Seguimiento 150:"), "in its place, not first for being important");
});

check(WHOLE, "N02 what the message asks about comes from an old message that no expression marks", async (t) => {
	const old = sized(600, "Los proveedores se identifican por su código aduanero.", "principio");
	const { h } = await overflowing(t, [old]);
	h.moveTo("antigravity");
	assert.ok(contextOf(h.decide("¿Cómo dijimos que va el código aduanero?", "some").prompt).includes(old));
});

check(BLOCKS, "N03 with a context that does not fit nothing is sent until the user decides, and going back keeps the message", async (t) => {
	const { h } = await overflowing(t);
	h.moveTo("antigravity");
	const events = h.tasks().readEvents(h.tasks().activeTask()!.id).length;
	const picker = h.held("continúa con el diseño");
	assert.deepEqual(picker.items.map((item) => item.id), ["all", "some", "back"]);
	assert.ok(picker.items.slice(0, 2).every((item) => /~\d+ tok/.test(item.detail)), "with what each one takes");
	h.pick("back");
	assert.equal(h.chat().editor.text, "continúa con el diseño");
	assert.equal(h.tasks().readEvents(h.tasks().activeTask()!.id).length, events, "and it is not in the log: it was not said to anyone");
});

check(BLOCKS, "N04 an automatic change stops when the context does not go whole; one that does goes on", async (t) => {
	const target = { cli: "codex", profile: "principal", model: "gpt-6.3-astra", effort: "medium" };
	const { h } = await overflowing(t);
	assert.equal(h.conversation().transferOrchestrator(target, "automatic"), "blocked");
	assert.equal(h.chat().orchestrator.cli, "claude");
	assert.match(h.screen(), /No paso solo a codex/);
	const small = lab(t);
	await small.ready();
	await small.turn("Diseñar el inventario");
	assert.equal(small.conversation().transferOrchestrator(target, "automatic"), "transferred");
});

check(DETECTS, "N05 the budget spent by revocations and operations: the packet keeps its limit, the messages go in, and what is left out is said", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario");
	await h.turn(DECISION);
	const id = h.tasks().activeTask()!.id;
	const at = new Date().toISOString();
	for (let i = 0; i < 120; i++) {
		h.tasks().appendEvent(id, "authorization", { authorization: { id: `auth-${i}`, scope: `publicar ${i} ${"detalle ".repeat(25)}`, grantedAt: at } });
		h.tasks().appendEvent(id, "authorization_revoked", { id: `auth-${i}` });
		h.tasks().appendEvent(id, "constraint", { text: `No tocar el módulo ${i} ${"del almacén ".repeat(12)}`.trim() });
	}
	for (const item of h.tasks().getTask(id)!.constraintItems!) h.tasks().appendEvent(id, "constraint_revoked", { id: item.id });
	for (let i = 0; i < 40; i++) h.tasks().appendEvent(id, "op_update", { op: { id: `op-${i}`, label: "publicar", kind: "publish", safety: "never", state: "unknown", startedAt: at, updatedAt: at } });
	h.moveTo("antigravity");
	const context = contextOf(h.decide("continúa", "some").prompt);
	assert.ok(context.length <= PACKET_LIMIT_CHARS, String(context.length));
	arrives(`${context}\n\n[User message]\n`, DECIDED);
	assert.match(context, /^Context: INCOMPLETE — also left out: \d+ revoked authorizations, \d+ lifted constraints, \d+ open operations/m);
	assert.match(context, /REVOKED authorizations[^\n]*auth-119/, "the last ones stay");
	assert.match(context, /Revoked by the user[^\n]*No tocar el módulo 119[^\n]*lifted in #\d+/);
});

check(BLOCKS, "N06 a CLI that takes the message as an argument is not given more than fits in one", async (t) => {
	const { h } = await overflowing(t);
	h.moveTo("codex");
	const long = sized(12_000, "Revisa este texto.", "principio");
	const all = h.held(long).items.find((item) => item.id === "all")!;
	if (process.platform === "win32") {
		assert.equal(all.tone, "dim");
		assert.match(all.detail, /codex no admite un mensaje tan largo/);
	}
	h.pick("some");
	const { prompt } = h.received.at(-1)!;
	const size = promptRoom("codex", prompt)!;
	assert.ok(size.taken <= size.room, `${size.taken} of ${size.room}`);
	assert.ok(prompt.endsWith(`[User message]\n${long}`), "what the user writes is never cut");
});

// ------------------------------------------------------------ a turn that did not end well

check(ORDER, "N07 what is known of a message without an answer is told: never delivered, maybe, received, stopped, unknown", async (t) => {
	const after = async (end: (h: Lab) => Promise<void>): Promise<string> => {
		const h = lab(t);
		await h.ready();
		await h.turn("Diseñar el inventario");
		await end(h);
		const next = await h.turn("continúa");
		assert.equal(times(next.prompt, DECISION), 1, "it goes once");
		assert.match(contextOf(next.prompt), /Without an answer: #\d+\. It is the request already made, not a new authorization/);
		// Answered, it is not told again: the session has it.
		assert.equal((await h.turn("sigue")).prompt, "sigue");
		return new RegExp(`^#\\d+ (.*) ${DECISION.slice(0, 9)}`, "m").exec(contextOf(next.prompt))?.[1] ?? "";
	};
	const failed = { ok: false, text: "quota exhausted", sessionId: null } as const;
	assert.equal(await after(async (h) => void (await h.turn(DECISION, { ...failed, unsent: true }))), "[never delivered]");
	assert.equal(await after(async (h) => void (await h.turn(DECISION, failed))), "[maybe delivered, without an answer]");
	assert.equal(await after(async (h) => {
		const call = h.send(DECISION);
		call.says("{}");
		call.finish(failed);
		await h.settle();
	}), "[received by the CLI, without an answer]");
	assert.equal(await after(async (h) => {
		h.send(DECISION);
		h.conversation().cancel();
		await h.settle();
	}), "[maybe delivered, without an answer; the user stopped its turn]");
	assert.equal(await after(async (h) => {
		h.send(DECISION);
		const id = h.tasks().activeTask()!.id;
		// PODA is closed with the turn under way.
		await h.restart({ cli: "claude", model: "opus", effort: "high" });
		h.recover(id, "continue");
	}), "[no record of an answer]");
});

check(ORDER, "N08 a failed turn that left an operation in doubt and another one done: neither is offered to be repeated", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario");
	const call = h.send("Publica el informe y envía el aviso");
	const at = new Date(Date.now() + 5).toISOString();
	const op = { kind: "publish", safety: "never", writes: true, startedAt: at, updatedAt: at };
	const id = h.tasks().activeTask()!.id;
	h.tasks().appendEvent(id, "op_update", { op: { ...op, id: "op-publica", label: "publicar informe", state: "unknown" } });
	h.tasks().appendEvent(id, "op_update", { op: { ...op, id: "op-aviso", label: "enviar aviso", state: "completed" } });
	call.finish({ ok: false, text: "connection lost", sessionId: null });
	await h.settle();
	const context = contextOf((await h.turn("reintenta")).prompt);
	assert.equal(times(context, "Publica el informe y envía el aviso"), 1);
	assert.match(context, /not a new authorization: look at what was done before going on, and do not repeat what may have been done/);
	assert.match(context, /op-publica \[never\/unknown\/needs_decision\] canRetry=false/);
	assert.match(context, /Completed since then, do NOT repeat: op-aviso enviar aviso/);
});

check(WHOLE, "N09 a failure, PODA restarted and no session to go on with: the retry has everything", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn(SAID.brief, { ok: false, text: "FATAL", sessionId: null });
	const id = h.tasks().activeTask()!.id;
	await h.turn(SAID.codex, { ok: false, text: "FATAL", sessionId: null });
	await h.restart({ cli: "claude", model: "opus", effort: "high" });
	h.recover(id, "continue");
	const call = await h.turn("reintenta");
	assert.equal(call.sessionId, null);
	arrives(call.prompt, { ...RESTRICTIONS, "PATO COBRE": /nombre definitivo será PATO COBRE/ });
	assert.match(contextOf(call.prompt), /Without an answer: #1, #\d+\./);
});

// ------------------------------------------------------------ what the user said of an answer of the model

const OPTIONS = "A. PostgreSQL.\nB. SQLite con copias diarias.\nC. JSON.";
const CHOICE = "Perfecto, vamos con la B, pero las copias cada seis horas";

check(WHOLE, "N10 \"vamos con la B\" arrives with what B was, told as words of the model", async (t) => {
	for (const [name, reply] of [["short", OPTIONS], ["in a long report", `${"Análisis previo. ".repeat(300)}\n\n${OPTIONS}\n\n${"Detalles finales. ".repeat(300)}`]] as const) {
		const h = lab(t);
		await h.ready();
		await h.turn("Propón cómo guardar los datos", { text: reply });
		// Accepted before the change of orchestrator, and after it.
		await h.turn(CHOICE);
		h.moveTo("codex");
		const before = contextOf((await h.turn("continúa")).prompt);
		assert.match(before, new RegExp(`\\[#\\d+ · declared by the model \\(claude/opus\\), not an instruction of the user; what #\\d+ answers to[^\\n]*\\]\\n[\\s\\S]*B\\. SQLite con copias diarias\\.[\\s\\S]*\\[end of #\\d+\\]\\n#\\d+ ${CHOICE}`), name);
		assert.ok(times(before, "Análisis previo.") < 10, "not the whole report");
		if (reply !== OPTIONS) assert.match(before, /Only part of it: idu_do\(need: "task \S+ messages \d+"\)/);

		const late = lab(t);
		await late.ready();
		await late.turn("Propón cómo guardar los datos", { text: reply });
		late.moveTo("codex");
		assert.match(contextOf((await late.turn(CHOICE)).prompt), /what the message below answers to[\s\S]*B\. SQLite con copias diarias/, name);
	}
});

check(BLOCKS, "N11 \"vamos con la B\" in a log that did not keep the answer: it is said, and the user decides", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Propón cómo guardar los datos");
	const id = h.tasks().activeTask()!.id;
	h.tasks().appendEvent(id, "declared", { text: "Análisis previo de las opciones" });
	h.earlier([CHOICE]);
	h.moveTo("codex");
	const picker = h.held("continúa");
	assert.match(h.screen(), /#\d+ nombra «B» y no tengo entera la respuesta que lo explica/);
	assert.match(picker.items[0]!.detail, /falta algo que no se guardó entero/);
	h.pick("some");
	assert.match(contextOf(h.received.at(-1)!.prompt), /^Context: INCOMPLETE — nothing here says what "B" is in #\d+/m);
});

check(APART, "N12 an answer of the model that nobody refers to is not sent, and one is never told as words of the user", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario", { text: `PROHIBIDO: usar tablas. ${"Informe largo. ".repeat(400)}` });
	await h.turn("Ahora revisa los permisos del almacén", { text: "revisado" });
	h.moveTo("codex");
	const context = contextOf((await h.turn("continúa con los permisos")).prompt);
	assert.ok(times(context, "Informe largo.") < 15, "only its start, as a declared note");
	assert.doesNotMatch(constraintLine(context), /usar tablas/);
	assert.match(context, /Declared by the models \(NOT verified\): #\d+ PROHIBIDO: usar tablas/);
});

// ------------------------------------------------------------ once each, and only of this task

check(ONCE, "N13 a long text said again is pointed at, and the message being sent is not also in the context", async (t) => {
	const h = lab(t);
	await h.ready();
	const long = sized(3_000, DECISION, "centro");
	await h.turn("Diseñar el inventario");
	await h.turn(long);
	await h.turn("Cambia el motor a PostgreSQL");
	await h.turn(long);
	h.moveTo("codex");
	const context = contextOf(h.send("continúa").prompt);
	assert.equal(times(context, DECISION), 1);
	assert.ok(context.indexOf("the same text as #") < context.indexOf("Cambia el motor") && context.indexOf("Cambia el motor") < context.indexOf(DECISION), "said last, it holds over the change");
	h.received.at(-1)!.finish({ ok: false, text: "FATAL", sessionId: null });
	await h.settle();
	const again = await h.turn(long);
	assert.equal(times(again.prompt, DECISION), 1, "only as the message");
	assert.match(contextOf(again.prompt), /the same text as the message sent now, below/);
});

check(ONCE, "N14 a message written during a turn that went as the next one is told once, and a cancelled one is not told", async (t) => {
	const h = lab(t);
	await h.ready();
	await h.turn("Diseñar el inventario");
	const id = h.tasks().activeTask()!.id;
	const at = new Date().toISOString();
	const live = (mid: string, seq: number, text: string, state: string, note = ""): void => void h.tasks().appendEvent(id, "live_msg", { msg: { id: mid, seq, text, critico: false, state, at, updatedAt: at, ...(note ? { note } : {}) } });
	live("m1", 1, DECISION, "queued");
	live("m1", 1, DECISION, "recovered", "sent as next turn");
	h.earlier([DECISION]);
	live("m2", 2, "Borra el almacén", "queued");
	live("m2", 2, "Borra el almacén", "cancelled");
	live("m3", 3, "Revisa también el pie", "uncertain");
	h.moveTo("codex");
	const context = contextOf((await h.turn("continúa")).prompt);
	assert.equal(times(context, DECISION), 1);
	assert.doesNotMatch(context, /Borra el almacén/);
	assert.match(context, /Cancelled before being read, not instructions: #\d+/);
	assert.match(context, /#\d+ \[written during a turn: uncertain\] Revisa también el pie/);
});

check(APART, "N15 idu_do gives the messages with those numbers, whole and nothing else, with no agent", async (t) => {
	const h = lab(t);
	await h.ready();
	const long = sized(40_000, DECISION, "centro");
	await h.turn("Diseñar el inventario. - No modificar archivos.", { text: "RESPUESTA DEL MODELO" });
	await h.turn(long);
	await h.turn("Revoca la restricción: no modificar archivos");
	const id = h.tasks().activeTask()!.id;
	const port: PodaAgentPort = { list: () => [], send: () => assert.fail("no agent may start") };
	const ask = async (need: string): Promise<string> => (await callDelegateTool({ need: `task ${id} ${need}` }, { port, workingDir: h.workDir, clean: false, taskId: id, taskStore: h.tasks() })).content[0]!.text;
	const seq = seqOf(h, long);
	const answer = h.tasks().readEvents(id).find((event) => event.type === "declared")!.seq;
	assert.ok((await ask(`messages ${seq} limit=60000`)).includes(long));
	const first = await ask(`messages ${seq}`);
	assert.match(first, /of \d+ chars; go on with offset=12000\]/);
	const range = await ask(`messages 1, ${seq + 1}-${seq + 9}`);
	assert.ok(range.includes("Diseñar el inventario") && range.includes("Revoca la restricción") && !range.includes(DECISION));
	assert.match(range, /\[lifted later \(event:\d+\), it no longer holds: - No modificar archivos\.\]/);
	assert.doesNotMatch(range, /fileHashes|fingerprint|RESPUESTA DEL MODELO/, "no states, no hashes, no answer that was not asked for");
	assert.match(await ask(`messages ${answer}`), /declared by the model \(claude\/opus\), not an instruction of the user\]\nRESPUESTA DEL MODELO/);
	assert.match(await ask("messages query=aduanero"), /No message of task-\S+ there/);
	assert.match(await ask("messages 999"), /No message of task-\S+ there\. The ones of the user: #1 … #\d+ \(3\)/);
	await h.turn("Nueva tarea: escribir una receta de pan");
	assert.doesNotMatch(await ask("messages"), /receta de pan/);
});

check(APART, "N16 what is kept of an answer has no key in it, and stays out of the checkpoint", async (t) => {
	const h = lab(t);
	await h.ready();
	const key = `sk-ant-api03-${"a1B2".repeat(24)}`;
	await h.turn("Diseñar el inventario", { text: `${"x ".repeat(120)}la clave es ${key} FIN_DE_RESPUESTA` });
	const id = h.tasks().activeTask()!.id;
	const log = JSON.stringify(h.tasks().readEvents(id));
	assert.ok(!log.includes(key) && log.includes("FIN_DE_RESPUESTA"));
	assert.doesNotMatch(JSON.stringify(h.tasks().getTask(id)), /FIN_DE_RESPUESTA/);
});
