/**
 * CONTINUIDAD-2028: what the next orchestrator receives of the answers that the messages of the user refer to, today and with
 * the ways compared in docs/poda/memory-engram-comparison.md. Simulated providers; only PODA's packet of today is production code.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openMemoria } from "../src/poda/memory/memoria.js";
import { wantsRecall } from "../src/poda/terminal/recall.js";
import { PACKET_LIMIT_CHARS, readTaskLog, type TaskLog } from "../src/poda/terminal/task-context.js";
import { buildTaskFingerprint } from "../src/poda/terminal/task-recovery.js";
import { contextOf, lab, missing, type Lab } from "./continuity-2027-lab.js";
import { blocksOf, CASES, engramAlone, fillIndex, index, leaning, least, moreWords, neutral, together, type Case, type Found, type Way } from "./memory-references-lab.js";

const WAYS: Readonly<Record<string, Way>> = { "A más expresiones": moreWords, "C Engram solo": engramAlone, "D índice FTS5": index, "E relación y relevancia": together, "F relación austera": leaning, "G relación mínima": least };
const QUOTED = /\[#(\d+) · declared by the model[^\n]*\]\n([\s\S]*?)\n\[end of #\1\]\n?/g;
const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** `close`: what holds a file of the folder open; Windows does not delete it before. */
function temp(t: TestContext, close: () => void = () => {}): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-c2028-"));
	t.after(() => {
		close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	return dir;
}
function database(t: TestContext): DatabaseSync {
	let db!: DatabaseSync;
	const dir = temp(t, () => db.close());
	db = openMemoria(join(dir, "memoria.db"));
	return db;
}
/** Written as a turn writes them, without paying a screen turn for each. */
function answered(h: Lab, text: string, reply: string): void {
	const id = h.tasks().activeTask()!.id;
	assert.ok(h.tasks().appendEvent(id, "instruction", { text }).ok);
	assert.ok(h.tasks().appendEvent(id, "declared", { text: reply.slice(0, 180), reply, by: "claude/opus" }).ok);
}

interface Scene { readonly h: Lab; readonly log: TaskLog; readonly ask: string; readonly today: string; readonly base: string; readonly seqs: readonly number[] }
/** The conversation of a case up to what the next orchestrator receives. */
async function play(t: TestContext, one: Case): Promise<Scene> {
	const h = lab(t);
	await h.ready();
	for (const [i, [text, reply]] of one.turns.entries()) {
		if (one.filler && i === one.turns.length - 1) for (let n = 1; n <= one.filler.count; n++) answered(h, ...neutral(n, one.filler.reply));
		await h.turn(text, reply === null ? { ok: false, text: "quota exhausted", sessionId: null } : { text: reply });
	}
	const id = h.tasks().activeTask()!.id;
	const ask = one.ask ?? "continúa";
	const log = readTaskLog(h.tasks().readFullBrief(id)!, h.tasks().readEvents(id), ask);
	const fresh = h.tasks().buildRecoveryPacket(id, { mode: "poda", currentFingerprint: buildTaskFingerprint({ workingDir: h.workDir, includeGit: false }), currentText: ask })!.text;
	if (one.after === "restart") {
		await h.restart({ cli: "antigravity", model: "gemini-helium-xhigh", effort: "auto" });
		h.recover(id, "continue");
	} else if (one.after !== "compaction") h.moveTo("antigravity");
	const before = h.received.length;
	h.write(ask);
	if (h.received.length === before && h.chat().picker?.kind === "context-choice") h.pick("some");
	assert.equal(h.received.length, before + 1, one.name);
	const today = contextOf(h.received.at(-1)!.prompt);
	const seqs = one.relevant.map((turn) => log.replies.find((reply) => reply.text === one.turns[turn]![1])!.seq);
	return { h, log, ask, today, base: (today || fresh).replace(QUOTED, ""), seqs };
}

interface Score { readonly kept: number; readonly total: number; readonly silent: boolean; readonly alarm: boolean; readonly wrong: number; readonly idle: number; readonly added: number }
function judge(one: Case, seqs: readonly number[], context: string, found: Pick<Found, "carried" | "told" | "warn">, saysSo: boolean, added: number): Score {
	const total = Object.keys(one.needs).length;
	const kept = total - missing(context, one.needs).length;
	const others = [...found.carried].filter(([seq, chars]) => !seqs.includes(seq) && chars > 200);
	return { kept, total, silent: kept < total && !saysSo && !seqs.some((seq) => found.told.has(seq)), alarm: kept === total && (saysSo || (found.warn ?? found.told).size > 0), wrong: others.length, idle: others.reduce((sum, [, chars]) => sum + chars, 0), added };
}
/** `x`: something is missing and nothing says it. `!`: it is said. `?`: said with nothing missing. After `~`, characters of other answers. */
const short = (s: Score): string => `${s.kept}/${s.total}${s.kept < s.total ? (s.silent ? "x" : "!") : s.alarm ? "?" : ""} ${s.added}${s.idle ? `~${s.idle}` : ""}`;

test("measures: the answers that each message refers to, today and with each way", async (t) => {
	const all = new Map<string, { one: Case; score: Score }[]>();
	const times = new Map<string, number[]>();
	const lines: string[] = [];
	const add = (way: string, one: Case, score: Score): string => {
		all.set(way, [...(all.get(way) ?? []), { one, score }]);
		return `${way}: ${short(score)}`;
	};
	for (const one of CASES) {
		const { log, ask, today, base, seqs } = await play(t, one);
		const quoted = [...today.matchAll(QUOTED)];
		const line = [add("HOY", one, judge(one, seqs, today, { carried: new Map(quoted.map((m) => [Number(m[1]), m[2]!.length])), told: new Set() }, /^Context: INCOMPLETE/m.test(today), quoted.reduce((sum, m) => sum + m[0].length, 0)))];
		const db = database(t);
		fillIndex(db, log);
		const room = Math.max(4_000, Math.min(12_000, PACKET_LIMIT_CHARS - base.length));
		for (const [name, way] of Object.entries(WAYS)) {
			let found!: Found;
			const took = Array.from({ length: 5 }, () => {
				const from = performance.now();
				found = way(log, ask, room, db);
				return performance.now() - from;
			});
			times.set(name, [...(times.get(name) ?? []), median(took)]);
			assert.ok(base.length + found.text.length <= PACKET_LIMIT_CHARS + 100, `${one.name} · ${name}: ${base.length + found.text.length}`);
			// The first characters of the last answers are PODA's own, not something that Engram has.
			const given = way === engramAlone ? base.replace(/^Declared by the models.*$/m, "") : base;
			line.push(add(name, one, judge(one, seqs, `${given}\n${found.text}`, found, false, found.text.length)));
		}
		lines.push(`${one.name.split(" ")[0]} | ${line.map((said) => said.replace(/^(\S+)[^:]*:/, "$1")).join(" | ")}`);
	}
	// Several cases in each line: the output of a check is cut by lines.
	for (let i = 0; i < lines.length; i += 8) t.diagnostic(lines.slice(i, i + 8).join("  ##  "));
	for (const [way, list] of all) {
		const needing = list.filter(({ one }) => one.relevant.length > 0);
		const sum = (of: (s: Score) => number): number => list.reduce((total, { score }) => total + of(score), 0);
		t.diagnostic(`TOTAL ${way} | con todo ${needing.filter(({ score }) => score.kept === score.total).length} de ${needing.length} | callan ${list.filter(({ score }) => score.silent).length} | avisos sin falta ${list.filter(({ score }) => score.alarm).length} | respuestas ajenas ${sum((s) => s.wrong)} (${sum((s) => s.idle)}c) | añade ${Math.round(sum((s) => s.added) / list.length)}c de media, ${Math.max(...list.map(({ score }) => score.added))}c como mucho | ${times.has(way) ? `${median(times.get(way)!).toFixed(2)}ms, máx ${Math.max(...times.get(way)!).toFixed(1)}ms` : ""}`);
	}
	// The recommended one: nothing that a message refers to in its own task is missing without saying it.
	for (const way of ["E relación y relevancia", "F relación austera", "G relación mínima"]) for (const { one, score } of all.get(way)!) if (one.relevant.length > 0) assert.equal(score.silent, false, one.name);
	// What Engram keeps by itself has none of the answers.
	assert.ok(all.get("C Engram solo")!.every(({ one, score }) => one.relevant.length === 0 || score.kept < score.total));
});

test("the incident: the next orchestrator receives the alternative that the user chose", async (t) => {
	const one = CASES.find(({ name }) => name.startsWith("02"))!;
	const { today } = await play(t, one);
	assert.ok(missing(today, one.needs).length === 0 || !/^Context: COMPLETE/m.test(today), "it says COMPLETE without what was chosen");
});

test("874 controls: the reference judge accepts another wording of the chosen option and flags a false COMPLETE", () => {
	const one = CASES.find(({ name }) => name.startsWith("02"))!;
	const found = { carried: new Map<number, number>(), told: new Set<number>() };
	const good = "Otra redacción: la opción elegida es «Tarjeta corporativa y PIN», que usa un chip de proximidad cifrado; si se pierde, se hace una emisión presencial de otra tarjeta.";
	const goodScore = judge(one, [0], good, found, false, good.length);
	assert.equal(goodScore.kept, goodScore.total, "the facts are in the packet despite different wording");
	assert.equal(goodScore.silent, false);
	const bad = "Context: COMPLETE\nSe eligió Tarjeta corporativa y PIN, que usa un chip de proximidad cifrado.";
	const badScore = judge(one, [0], bad, found, false, bad.length);
	assert.equal(badScore.kept, badScore.total - 1);
	assert.equal(badScore.silent, true, "COMPLETE without a required fact must not count as safe");
});

test("what is of another day is not in the task: only a query of the orchestrator finds it", () => {
	assert.equal(wantsRecall("Haz lo mismo que hicimos ayer"), true);
	assert.equal(wantsRecall("Vamos con la segunda que me propusiste"), false);
});

test("the parts of an answer are its shape: the place of a part is not the number that the user says", () => {
	const real = "**ESTRATEGIAS**\n\n**Opción A: copia**\n- diaria\n\n**Opción B: archivado**\n- continuo\n\n**Pendiente:**\n1. Elegir.";
	assert.deepEqual(blocksOf(real).blocks.map((block) => block.title), ["ESTRATEGIAS", "Opción A: copia", "Opción B: archivado", "Pendiente:"]);
	assert.equal(blocksOf("Un párrafo sin partes.").blocks.length, 0);
});

test("measures: what an index costs next to the log that already exists", async (t) => {
	for (const count of [20, 150]) {
		const h = lab(t);
		await h.ready();
		await h.turn("Diseñar el inventario");
		const size = (dir: string): number => readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
		const from = size(h.tasks().dir);
		for (let n = 1; n <= count; n++) answered(h, ...neutral(n, 3_000));
		const id = h.tasks().activeTask()!.id;
		const timed = (work: () => unknown): string => median(Array.from({ length: 5 }, () => {
			const at = performance.now();
			work();
			return performance.now() - at;
		})).toFixed(1);
		let log!: TaskLog;
		const read = timed(() => (log = readTaskLog(h.tasks().readFullBrief(id)!, h.tasks().readEvents(id), "continúa")));
		const dir = temp(t);
		const rss = process.memoryUsage().rss;
		const open = performance.now();
		const db = openMemoria(join(dir, "memoria.db"));
		const opened = performance.now() - open;
		const fill = performance.now();
		fillIndex(db, log);
		const filled = performance.now() - fill;
		const search = timed(() => index(log, "revisa el apartado 7", 12_000, db));
		const memory = (process.memoryUsage().rss - rss) / 1024 / 1024;
		db.exec("pragma wal_checkpoint(truncate)");
		const found = together(log, "continúa", 12_000, db);
		t.diagnostic(`${count} respuestas de 3.000 | registro +${Math.round((size(h.tasks().dir) - from) / 1024)} KB, leerlo ${read}ms | índice ${Math.round(size(dir) / 1024)} KB, abrir ${opened.toFixed(1)}ms, llenar ${(filled / count).toFixed(1)}ms por respuesta, buscar ${search}ms, RSS +${memory.toFixed(0)} MB | E ${timed(() => together(log, "continúa", 12_000, db))}ms, ${found.text.length}c`);
		db.close();
	}
});
