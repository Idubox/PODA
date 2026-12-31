// Informe del laboratorio híbrido local de PODA (#886): Markdown en español, sin rutas ni identificadores.
import { median } from "./common.mjs";

const SIN_DATO = "sin dato";

const OUTCOME = {
	finished: "terminó (finished)",
	incomplete: "a medias (incomplete)",
	failed: "falló (failed)",
	stopped: "parada (stopped)",
	not_started: "no empezó (not_started)",
	unknown: "desconocido (unknown)",
};
const STOP = {
	"by itself": "por sí solo (by itself)",
	stopped: "detenido (stopped)",
	unknown: "desconocido (unknown)",
};

function sanitize(value) {
	return String(value ?? "")
		.replace(/[A-Za-z]:[\\/][^\s"'`|<>]*/g, "[ruta]")
		.replace(/\\\\[^\s"'`|<>]+/g, "[ruta]")
		.replace(/(?<![\w:])\/[^\s"'`|<>]*/g, "[ruta]")
		.replace(/\b(?:CORE|IDU|RST|SIM)-[A-Za-z0-9-]{2,}\b/g, "[id]")
		.replace(/\|/g, "\\|")
		.replace(/\s+/g, " ")
		.trim();
}

const known = (value) => value && typeof value === "object" && typeof value.known === "boolean";

function knownText(value, format = (v) => String(v), empty = SIN_DATO) {
	if (!known(value)) return empty;
	if (value.known) return sanitize(format(value.value));
	const why = sanitize(value.why ?? "no consta");
	return why.startsWith("sin PODA") ? `no medido: ${why}` : `no consta: ${why}`;
}

const fmtNum = (value) => (typeof value === "number" && Number.isFinite(value) ? String(Math.round(value)) : SIN_DATO);
const fmtMs = (value) => (typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(1)} ms` : SIN_DATO);
const knownNum = (value) => {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	return known(value) && value.known && typeof value.value === "number" ? value.value : null;
};

function changesText(value) {
	if (!known(value)) return SIN_DATO;
	if (!value.known) {
		const why = sanitize(value.why ?? "no consta");
		return why.startsWith("sin PODA") ? `no medido: ${why}` : `no consta: ${why}`;
	}
	const c = value.value ?? {};
	const total = (c.added?.length ?? 0) + (c.modified?.length ?? 0) + (c.deleted?.length ?? 0);
	const unsure = c.unsure?.length ?? 0;
	const extra = unsure > 0 ? `; ${unsure} sin poder saberlo` : "";
	if (total === 0) return `${unsure === 0 ? "ninguno, comprobado" : "ninguno"}${extra}`;
	return `${total}: ${c.added?.length ?? 0} nuevos, ${c.modified?.length ?? 0} cambiados, ${c.deleted?.length ?? 0} borrados${extra}`;
}

function costText(value) {
	return knownText(
		value,
		({ kind, usd }) => `${Number(usd).toFixed(4)} USD, ${kind === "estimated" ? "estimado" : "según quien responde"}`,
		SIN_DATO,
	);
}

function quotaText(value) {
	if (!known(value)) return SIN_DATO;
	if (!value.known) {
		const why = sanitize(value.why ?? "no consta");
		return why.startsWith("sin PODA") ? `no medido: ${why}` : `no consta: ${why}`;
	}
	const entries = Object.entries(value.value ?? {});
	if (entries.length === 0) return "sin cambios";
	return entries.map(([name, use]) => `${name}: ${use.amount ?? "?"} ${use.unit ?? ""}`.trim()).join("; ");
}

function judgeText(judge) {
	if (!judge || typeof judge !== "object") return SIN_DATO;
	if (judge.unverifiable) return "no demostrado";
	return judge.ok ? "acierta" : "falla";
}

function judgeCounts(rows) {
	const ok = rows.filter((row) => row.judge?.ok === true).length;
	const unverifiable = rows.filter((row) => row.judge?.unverifiable === true).length;
	return `${ok}/${rows.length}${unverifiable > 0 ? ` (${unverifiable} no demostrado)` : ""}`;
}

function rowsOf(input) {
	if (Array.isArray(input)) return input;
	if (input && Array.isArray(input.rows)) return input.rows;
	return [];
}

function executionsOfRow(row) {
	return Array.isArray(row.executions) ? row.executions : Array.isArray(row.evidence?.executions) ? row.evidence.executions : [];
}

function evidenceRow(row, execution, n, total) {
	const ev = execution ?? {};
	const requested = ev.requestedModel ?? { known: false, why: "sin medida" };
	const effective = ev.effectiveModel ?? { known: false, why: "sin medida" };
	const answered = ev.answeredBy ?? { known: false, why: "sin medida" };
	const outcome = ev.outcome ?? { known: false, why: "sin medida" };
	const stop = ev.stop ?? { known: false, why: "sin medida" };
	const partial = ev.partial ?? { known: false, why: "sin medida" };
	return [
		row.route,
		row.caseId,
		row.state ?? "",
		row.rep ?? "",
		`${n}/${total}`,
		ev.via ?? ev.engine ?? row.route,
		knownText(requested),
		knownText(effective),
		knownText(answered),
		knownText(outcome, (v) => OUTCOME[v] ?? v),
		knownText(stop, (v) => STOP[v] ?? v),
		changesText(ev.changes),
		knownText(ev.newInput, fmtNum),
		knownText(ev.cacheRead, fmtNum),
		knownText(ev.cacheWrite, fmtNum),
		knownText(ev.output, fmtNum),
		knownText(partial, (v) => (v ? "sí: es lo mínimo" : "no")),
		costText(ev.cost),
		knownText(ev.charged, fmtNum),
		quotaText(ev.quota),
	]
		.map(sanitize)
		.join(" | ");
}

function individualTable(rows) {
	const lines = [];
	lines.push("| vía | caso | estado | rep | juez | requisitos | llamadas | latencia local | espera sin solapes | lecturas repetidas |");
	lines.push("|---|---|---|---:|---|---:|---:|---:|---:|---:|");
	for (const row of rows) {
		const j = row.judge ?? {};
		const covered = typeof j.covered === "number" && typeof j.total === "number" ? `${j.covered}/${j.total}` : SIN_DATO;
		lines.push(
			`| ${sanitize(row.route)} | ${sanitize(row.caseId)} | ${sanitize(row.state)} | ${sanitize(row.rep)} | ${judgeText(j)} | ${covered} | ${fmtNum(row.calls)} | ${fmtMs(row.latencyMs)} | ${fmtMs(row.waitUnionMs)} | ${fmtNum(row.repeatedReads)} |`,
		);
	}
	return lines;
}

function evidenceTable(rows) {
	const lines = [];
	lines.push("| vía | caso | estado | rep | ejecución | vía PODA | modelo pedido | modelo efectivo | modelo dicho | resultado | parada | cambios | tokens nuevos | caché leída | caché escrita | salida | parcial | precio | cobro | cuota |");
	lines.push("|---|---|---|---:|---:|---|---|---|---|---|---|---|---:|---:|---:|---:|---|---|---|---|");
	for (const row of rows) {
		const list = executionsOfRow(row);
		if (list.length === 0) {
			lines.push(`| ${evidenceRow(row, null, 0, 0)} |`);
			continue;
		}
		list.forEach((execution, index) => {
			lines.push(`| ${evidenceRow(row, execution, index + 1, list.length)} |`);
		});
	}
	return lines;
}

function mediansTable(rows) {
	const orderRoutes = ["core", "opencode", "pi", "opencode-direct"];
	const orderStates = ["cold", "hot"];
	const groups = new Map();
	for (const row of rows) {
		const key = `${row.route}\u0000${row.caseId}\u0000${row.state ?? ""}`;
		const found = groups.get(key);
		if (found) found.rows.push(row);
		else groups.set(key, { route: row.route, caseId: row.caseId, state: row.state ?? "", rows: [row] });
	}
	const list = [...groups.values()].sort(
		(a, b) =>
			(orderRoutes.indexOf(a.route) + 1 || 99) - (orderRoutes.indexOf(b.route) + 1 || 99) ||
			String(a.caseId).localeCompare(String(b.caseId)) ||
			(orderStates.indexOf(a.state) + 1 || 99) - (orderStates.indexOf(b.state) + 1 || 99),
	);
	const lines = [];
	lines.push("| vía | caso | estado | repeticiones | aciertos del juez | requisitos (mediana) | llamadas (mediana) | latencia local (mediana) | espera sin solapes (mediana) | lecturas repetidas (mediana) | tokens nuevos (mediana) | caché leída (mediana) | caché escrita (mediana) | salida (mediana) |");
	lines.push("|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
	for (const group of list) {
		const rs = group.rows;
		const totalReq = rs.find((row) => typeof row.judge?.total === "number")?.judge?.total ?? null;
		const covMedian = median(rs.map((row) => row.judge?.covered ?? null));
		const tok = (pick) => median(rs.map(pick));
		lines.push(
			`| ${sanitize(group.route)} | ${sanitize(group.caseId)} | ${sanitize(group.state)} | ${rs.length} | ${judgeCounts(rs)} | ${covMedian === null ? SIN_DATO : `${fmtNum(covMedian)}${totalReq === null ? "" : `/${totalReq}`}`} | ${fmtNum(median(rs.map((row) => row.calls)))} | ${fmtMs(median(rs.map((row) => row.latencyMs)))} | ${fmtMs(median(rs.map((row) => row.waitUnionMs)))} | ${fmtNum(median(rs.map((row) => row.repeatedReads)))} | ${fmtNum(tok((row) => knownNum(row.tokens?.newInput)))} | ${fmtNum(tok((row) => knownNum(row.tokens?.cacheRead)))} | ${fmtNum(tok((row) => knownNum(row.tokens?.cacheWrite)))} | ${fmtNum(tok((row) => knownNum(row.tokens?.output)))} |`,
		);
	}
	return lines;
}

/** Texto corto y anonimizado para un vídeo. No nombra vías concretas ni enseña rutas ni identificadores. */
export function videoExample(input) {
	const rows = rowsOf(input);
	const sin = rows.filter((row) => row.caseId === "sin-entregable");
	const suspende = sin.filter((row) => row.judge?.ok === false).length;
	const amb = rows.filter((row) => row.caseId === "ambigua");
	const ambOk = amb.filter((row) => row.judge?.ok === true).length;
	const pieza =
		sin.length > 0
			? `Cuando una vía solo dice «Listo», el juez la suspende igualmente (${suspende} de ${sin.length} veces).`
			: "Cuando una vía solo dice «Listo», el juez la suspende aunque la ejecución diga que terminó.";
	const ambiguaPieza = amb.length > 0 ? ` En la pregunta ambigua exige nombrar las dos definiciones y pedir aclaración (${ambOk} de ${amb.length} veces).` : " En la pregunta ambigua exige nombrar las dos definiciones y pedir aclaración.";
	return sanitize(
		`Ejemplo para vídeo: «Preguntamos lo mismo por cuatro caminos simulados. La respuesta se recalcula desde el código, no se cree lo que dice la ejecución. Un plan cuenta como una sola ejecución contable.${ambiguaPieza} ${pieza} Los tokens son inventados y ninguna vía gana.».`,
	);
}

/** Tabla Markdown del laboratorio híbrido. Sin ganadora ni clasificación. */
export function renderHybrid(input) {
	const rows = rowsOf(input);
	const lines = [];
	lines.push("# Laboratorio híbrido local de PODA (simulado)", "");
	if (rows.length === 0) {
		lines.push("Sin filas.");
		return `${lines.join("\n")}\n`;
	}
	lines.push(
		"Todas las vías están simuladas. Los tokens y la caché son inventados y no se deduce caché real. No hay ganadora ni clasificación: solo se muestran los resultados y su mediana.",
		"",
		"## Resultados individuales",
		"",
		...individualTable(rows),
		"",
		"## Evidencia PODA por ejecución",
		"",
		"Un plan es una sola ejecución contable: no se suman otra vez sus pasos. Lo que no se midió consta como no medido o no consta, con su motivo.",
		"",
		...evidenceTable(rows),
		"",
		"## Medianas por vía, caso y estado",
		"",
		...mediansTable(rows),
		"",
		"## Ejemplo para vídeo",
		"",
		videoExample(rows),
	);
	return `${lines.join("\n")}\n`;
}
