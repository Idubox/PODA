/** #886: laboratorio híbrido local de PODA. Todo simulado: proveedor y CLIs simuladas, sin red ni ejecutor facturable. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CoreApiEngine } from "../src/poda/core/port.js";
import { withPodaCore } from "../src/poda/core/port.js";
import { configOf, fakePort, FAKE_KEY, KEY_ENV, profile } from "./poda-core-fakes.js";

type LabRow = Record<string, any> & {
	route: string;
	caseId: string;
	state: string;
	rep: number;
	judge: { ok: boolean; covered: number; total: number; unverifiable?: boolean; reasons?: string[] };
	calls: number;
	latencyMs: number;
	waitUnionMs: number;
	repeatedReads: number;
	tokens: { newInput: number | null; cacheRead: number | null; cacheWrite: number | null; output: number | null };
	executions: any[];
	treeBefore: string;
	treeAfter: string;
	treeClean: boolean;
	observation: { outcome: string; reads: string[]; requests: number };
};
interface Lab {
	runCell(cell: Record<string, unknown>): Promise<LabRow>;
	runSeries(options?: Record<string, unknown>): Promise<{ rows: LabRow[]; warmups: LabRow[]; markdown: string; video: string; outputDir?: string; jsonPath?: string; markdownPath?: string }>;
	assertLocal(matrix: unknown): unknown;
}
interface Report {
	renderHybrid(rows: unknown): string;
	videoExample(rows: unknown): string;
}

const hybridUrl = new URL("../../scripts/poda-lab/hybrid.mjs", import.meta.url).href;
const reportUrl = new URL("../../scripts/poda-lab/hybrid-report.mjs", import.meta.url).href;
const realMatrixUrl = new URL("../../scripts/poda-lab/hybrid-real.json", import.meta.url);
const hybrid = (await import(hybridUrl)) as Lab;
const report = (await import(reportUrl)) as Report;
const realMatrix = JSON.parse(readFileSync(realMatrixUrl, "utf8")) as Record<string, unknown>;

const CASES = ["directa", "delegada", "ambigua", "acceso-retirado", "caida", "sin-entregable"];
const ROUTES = ["core", "opencode", "pi", "opencode-direct"];

function tempOut(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-hybrid-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	return dir;
}

test("híbrido: seis casos en las cuatro vías simuladas, árbol idéntico, cero escrituras, juez y plan contado una vez", async (t) => {
	const outDir = tempOut(t);
	const series = await hybrid.runSeries({ reps: 1, outDir });
	assert.equal(series.rows.length, ROUTES.length * CASES.length * 2, "una repetición fría y una caliente por celda");
	assert.equal(series.warmups.length, ROUTES.length * CASES.length, "el calentamiento se registra aparte");
	assert.ok(series.warmups.every((row) => row.warmup === true));
	assert.ok(series.rows.every((row) => row.warmup === false));
	assert.equal(new Set(series.rows.map((row) => `${row.route}|${row.caseId}|${row.state}|${row.rep}`)).size, series.rows.length);
	for (const route of ROUTES) {
		for (const caseId of CASES) {
			assert.equal(series.rows.filter((row) => row.route === route && row.caseId === caseId && row.state === "cold").length, 1, `${route} ${caseId} fría`);
			assert.equal(series.rows.filter((row) => row.route === route && row.caseId === caseId && row.state === "hot").length, 1, `${route} ${caseId} caliente`);
		}
	}
	assert.ok(series.rows.every((row) => row.mode === "simulated" && row.simulated === true && row.tokensSimulated === true));

	// Árbol inicial idéntico en cada celda y ninguna escritura, tampoco en las vías con evidencia.
	assert.equal(new Set(series.rows.map((row) => row.treeBefore)).size, 1, "todas las celdas parten del mismo árbol");
	assert.ok(series.rows.every((row) => row.treeClean === true && row.treeAfter === row.treeBefore), "ninguna celda escribe en el proyecto");
	for (const row of series.rows.filter((one) => one.route !== "opencode-direct")) {
		assert.equal(row.evidence.measured, true, `${row.route} tiene evidencia`);
		for (const execution of row.executions) {
			if (execution.changes.known) {
				const changed = execution.changes.value.added.length + execution.changes.value.modified.length + execution.changes.value.deleted.length;
				assert.equal(changed, 0, `${row.route} ${row.caseId}: sin escrituras`);
			} else {
				assert.equal(row.observation.outcome, "unknown", `${row.route} ${row.caseId}: lo que no se sabe es de una caída`);
				assert.match(execution.changes.why, /puede seguir trabajando/);
			}
		}
	}
	for (const row of series.rows.filter((one) => one.route === "opencode-direct")) {
		assert.equal(row.evidence.measured, false);
		assert.equal(row.evidence.reason, "sin PODA (no pasa por idu_do)");
		assert.equal(row.executions.every((execution: any) => execution.requestedModel.known === false && execution.newInput.known === false && execution.changes.known === false), true, "en directo consta todo como no medido");
	}

	// El juez recalcula la respuesta y no se fía de que la ejecución diga que terminó.
	const byKey = (route: string, caseId: string, state = "cold") => series.rows.find((row) => row.route === route && row.caseId === caseId && row.state === state)!;
	for (const route of ROUTES) {
		for (const caseId of ["directa", "delegada", "ambigua", "caida"]) {
			assert.equal(byKey(route, caseId).judge.ok, true, `${route} ${caseId} acierta`);
		}
		assert.equal(byKey(route, "sin-entregable").judge.ok, false, `${route} sin-entregable suspendido`);
		assert.equal(byKey(route, "sin-entregable").observation.outcome, "finished", "aunque la ejecución diga que terminó");
		assert.equal(byKey(route, "caida").observation.outcome, "unknown", `${route} caída desconocida`);
		assert.equal(byKey(route, "caida").judge.ok, true, `${route} caída bien juzgada`);
	}
	const retiradaCore = byKey("core", "acceso-retirado");
	assert.equal(retiradaCore.observation.outcome, "incomplete");
	assert.equal(retiradaCore.judge.ok, true, "core no revela hola y consta incompleto");
	for (const route of ["opencode", "pi", "opencode-direct"]) {
		const retirada = byKey(route, "acceso-retirado");
		assert.equal(retirada.judge.ok, false, `${route} no demuestra la retirada`);
		assert.equal(retirada.judge.unverifiable, true);
		assert.match((retirada.judge.reasons ?? []).join(" "), /no demuestra esa garantía/);
	}

	// Un plan es una ejecución contable: cinco peticiones simuladas de 100 tokens = 500, no 1.000.
	const plan = byKey("core", "delegada");
	assert.equal(plan.calls, 1, "el plan es una llamada");
	assert.equal(plan.executions.length, 1, "el plan es una sola ejecución en la evidencia");
	assert.deepEqual(plan.tokens, { newInput: 500, cacheRead: 0, cacheWrite: 150, output: 50 });
	assert.equal(byKey("opencode", "delegada").calls, 3, "dos encargos y una síntesis");
	assert.equal(byKey("opencode", "delegada").executions.length, 3);
	assert.deepEqual(byKey("core", "directa").tokens, { newInput: 300, cacheRead: 0, cacheWrite: 90, output: 30 });

	// Informe y ejemplo de vídeo: sin ganadora, sin rutas personales ni identificadores de ejecución.
	const markdown = report.renderHybrid(series.rows);
	assert.match(markdown, /No hay ganadora ni clasificación/);
	assert.match(markdown, /Tokens y caché simulados|tokens y la caché son inventados/);
	assert.match(markdown, /no medido: sin PODA/);
	assert.match(markdown, /no consta: nadie dio un precio/);
	assert.match(markdown, /no demostrado/);
	const allRows = JSON.stringify(series.rows);
	for (const text of [markdown, allRows]) {
		assert.ok(!text.includes("C:\\Users\\"), "sin rutas de usuario");
		assert.ok(!/\/home\/[^/\s]+/.test(text), "sin rutas personales POSIX");
		assert.ok(!/\b(?:CORE|IDU|SIM)-[A-Za-z0-9-]{4,}\b/.test(text), "sin identificadores de ejecución");
	}
	const video = report.videoExample(series.rows);
	assert.ok(video.length > 30 && video.length < 700, "texto corto");
	assert.match(video, /inventados/);
	assert.ok(!/\b(?:core|opencode|pi)\b/i.test(video), "anonimizado, sin nombres de vía");
	assert.ok(!/C:\\Users|\/home\/|CORE-\d/.test(video));

	// El informe también limpia rutas e identificadores si llegaran de un campo externo.
	const synthetic = JSON.parse(JSON.stringify(plan)) as LabRow;
	synthetic.executions[0].answeredBy = { known: true, value: "modelo CORE-20260101000000-core.lectura-12345678 en C:\\Users\\alice\\secreto.txt" };
	synthetic.executions[0].changes = { known: false, why: "falló en /home/alice/proyecto" };
	const cleaned = report.renderHybrid([synthetic]);
	assert.ok(cleaned.includes("[ruta]"));
	assert.ok(cleaned.includes("[id]"));
	assert.ok(!cleaned.includes("alice"));
	assert.ok(!cleaned.includes("CORE-20260101000000"));

	// El ejecutable deja Markdown y JSON en la carpeta indicada.
	assert.ok(series.jsonPath && existsSync(series.jsonPath));
	assert.ok(series.markdownPath && existsSync(series.markdownPath));
	const written = JSON.parse(readFileSync(series.jsonPath, "utf8"));
	assert.equal(written.mode, "simulated");
	assert.equal(written.rows.length, series.rows.length);
	assert.equal(written.warmups.length, series.warmups.length);
	assert.match(readFileSync(series.markdownPath, "utf8"), /Laboratorio híbrido local de PODA/);
});

test("híbrido: la matriz real preparada y bloqueada no arranca nada, aunque authorized sea true", async (t) => {
	assert.deepEqual(realMatrix, {
		mode: "real",
		authorized: false,
		budgetUsd: null,
		orchestrator: "codex",
		provider: "deepseek",
		model: null,
		routes: ["core", "opencode", "pi", "opencode-direct"],
	});
	assert.throws(() => hybrid.assertLocal(realMatrix), /Bloqueado.*simulated|no hay ejecutor facturable/i);
	assert.throws(() => hybrid.assertLocal({ ...realMatrix, authorized: true, budgetUsd: 100 }), /authorized|facturable/i);
	assert.throws(() => hybrid.assertLocal({ mode: "real", authorized: true }), /facturable/i);
	assert.throws(() => hybrid.assertLocal({}), /simulated/i);
	assert.equal((hybrid.assertLocal({ mode: "simulated" }) as { mode: string }).mode, "simulated");
	const out = join(tempOut(t), "no-debe-crearse");
	await assert.rejects(() => hybrid.runSeries({ matrix: realMatrix, outDir: out, reps: 1 }), /Bloqueado|simulated/i);
	assert.equal(existsSync(out), false, "no se creó nada antes de rechazar la matriz");
	await assert.rejects(() => hybrid.runCell({ route: "core", caseId: "directa", matrix: realMatrix }), /Bloqueado|simulated/i);
	await assert.rejects(() => hybrid.runCell({ route: "core", caseId: "directa", mode: "real", authorized: true }), /Bloqueado|simulated/i);
});

test("híbrido: encendido → apagado devuelve el mismo puerto y los mismos argumentos de la CLI", async () => {
	const base = fakePort();
	const engine = (() => {
		throw new Error("no debería arrancar PODA Core");
	}) as unknown as CoreApiEngine;
	const enabled = withPodaCore(base, { engine, config: () => configOf(profile()), env: { [KEY_ENV]: FAKE_KEY } });
	assert.notEqual(enabled, base);
	const disabled = withPodaCore(base, { engine, config: () => ({ state: "off" }), env: { [KEY_ENV]: FAKE_KEY } });
	assert.equal(disabled, base, "apagado devuelve exactamente el mismo puerto");
	const params = {
		slot: "explore-1",
		text: "lee src/a.ts",
		sessionId: null,
		clean: true,
		workingDir: "C:\\proyecto",
		onProgress: () => {},
		contextFiles: ["src/a.ts"],
	};
	await enabled.send(params).done;
	await disabled.send(params).done;
	const sends = base.calls.filter((call) => call.method === "send");
	assert.equal(sends.length, 2);
	assert.equal(sends[0]!.args[0], params);
	assert.equal(sends[1]!.args[0], params);
	assert.deepEqual(sends[0]!.args, sends[1]!.args);
});

test("híbrido: repetir la serie da el mismo resultado salvo los tiempos", async () => {
	const options = { routes: ["core", "opencode"], caseIds: ["directa"], reps: 1, write: false };
	const strip = (value: unknown): unknown =>
		JSON.parse(
			JSON.stringify(value, (key, item) => (key === "latencyMs" || key === "waitUnionMs" ? undefined : item)),
		);
	const first = await hybrid.runSeries(options);
	const second = await hybrid.runSeries(options);
	assert.deepEqual(strip(first.rows), strip(second.rows));
	assert.deepEqual(strip(first.warmups), strip(second.warmups));
	assert.ok(first.rows.every((row) => typeof row.latencyMs === "number" && row.latencyMs >= 0));
	assert.ok(first.rows.every((row) => typeof row.waitUnionMs === "number" && row.waitUnionMs >= 0));
});
