#!/usr/bin/env node
/**
 * Read-only shadow report for delegation places (#863). Reads PODA's local delegation ledger and prints only aggregate
 * proportions and counts: no account, model, path, id or request text. It changes nothing and starts nobody.
 *
 * Usage: node scripts/poda-reserve-shadow-report.mjs [ledger.jsonl]
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { sharedPriceBook } from "../dist/src/poda/terminal/costs.js";
import { podaDelegationsPath, readPodaDelegations } from "../dist/src/poda/terminal/delegations.js";
import { DYNAMIC_EXTRA_RESERVE_RISK, DYNAMIC_RESERVE_CAP, measureReserveShadow, RESERVE_POLICIES, TURN_SLOTS } from "../dist/src/poda/terminal/reserve-shadow.js";

const argPath = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const ledgerPath = argPath ? resolve(argPath) : podaDelegationsPath();
if (!existsSync(ledgerPath)) {
  console.error("No encuentro el registro local de delegaciones de PODA.");
  process.exit(1);
}

const history = readPodaDelegations(ledgerPath);
const measure = measureReserveShadow(history, { priceBook: sharedPriceBook() });

const pct = (part, total) => (total === 0 ? "sin dato (0 de 0)" : `${Math.round((part / total) * 100)} % (${part}/${total})`);
const num = (value) => new Intl.NumberFormat("es-ES").format(value);
const usd = (value) => `$${value.toFixed(2)}`;
const dur = (ms) => {
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  return `${(ms / 3_600_000).toFixed(1).replace(".", ",")} h`;
};
const table = (rows) => {
  const widths = rows[0].map((_, col) => Math.max(...rows.map((row) => String(row[col]).length)));
  return rows.map((row) => row.map((cell, col) => String(cell).padEnd(widths[col])).join(" | ")).join("\n");
};
const policyLabel = { current: "actual (12 sin reserva)", reserved: "reserva fija (1 por escrito)", dynamic: `reserva dinámica (máx. ${DYNAMIC_RESERVE_CAP})` };

const policyRows = [
  ["Medida", ...RESERVE_POLICIES.map((policy) => policyLabel[policy])],
  ["Turnos con ejecuciones", ...RESERVE_POLICIES.map((p) => measure.policies[p].turns)],
  ["Ejecuciones registradas", ...RESERVE_POLICIES.map((p) => measure.policies[p].recordedRuns)],
  ["Admitidas", ...RESERVE_POLICIES.map((p) => measure.policies[p].admittedRuns)],
  ["No habrían cabido", ...RESERVE_POLICIES.map((p) => measure.policies[p].rejectedRuns)],
  ["· por reserva", ...RESERVE_POLICIES.map((p) => measure.policies[p].rejectedByReservation)],
  ["· por tope del turno", ...RESERVE_POLICIES.map((p) => measure.policies[p].rejectedByTurnLimit)],
  ["· trabajo / auditoría / otras", ...RESERVE_POLICIES.map((p) => `${measure.policies[p].rejectedRoles.work} / ${measure.policies[p].rejectedRoles.audit} / ${measure.policies[p].rejectedRoles.other}`)],
  ["Auditorías admitidas", ...RESERVE_POLICIES.map((p) => measure.policies[p].admittedAudits)],
  ["Trabajos que escriben", ...RESERVE_POLICIES.map((p) => measure.policies[p].writingWorks)],
  ["Auditorías pendientes al acabar", ...RESERVE_POLICIES.map((p) => measure.policies[p].pendingAudits)],
  ["· con auditoría posterior sin cobertura probada", ...RESERVE_POLICIES.map((p) => measure.policies[p].pendingWithUnprovenAudit)],
  ["Plazas reservadas creadas", ...RESERVE_POLICIES.map((p) => measure.policies[p].reservedCreated)],
  ["Plazas reservadas usadas", ...RESERVE_POLICIES.map((p) => measure.policies[p].reservedConsumed)],
  ["Plazas reservadas sin usar al acabar", ...RESERVE_POLICIES.map((p) => measure.policies[p].reservedWasted)],
  ["Pico de plazas reservadas", ...RESERVE_POLICIES.map((p) => measure.policies[p].reservedPeak)],
  ["Turnos con reserva sin usar", ...RESERVE_POLICIES.map((p) => measure.policies[p].turnsWithWastedReserve)],
  ["Retrabajos tras auditoría con hallazgos", ...RESERVE_POLICIES.map((p) => measure.policies[p].reworkJobs)],
  ["· reauditados (cobertura probada)", ...RESERVE_POLICIES.map((p) => measure.policies[p].reworkReaudited)],
  ["· auditoría posterior sin cobertura probada", ...RESERVE_POLICIES.map((p) => measure.policies[p].reworkLaterAuditUnproven)],
  ["· sin auditoría posterior", ...RESERVE_POLICIES.map((p) => measure.policies[p].reworkNoLaterAudit)],
  ["Correcciones que no habrían cabido", ...RESERVE_POLICIES.map((p) => measure.policies[p].reworkRejected)],
  ["Tokens conocidos", ...RESERVE_POLICIES.map((p) => num(measure.policies[p].tokensKnown))],
  ["Ejecuciones sin tokens", ...RESERVE_POLICIES.map((p) => measure.policies[p].tokenUnknownRuns)],
  ["Coste conocido", ...RESERVE_POLICIES.map((p) => usd(measure.policies[p].costKnownUsd))],
  ["Ejecuciones sin coste conocido", ...RESERVE_POLICIES.map((p) => measure.policies[p].costUnknownRuns)],
  ["Tiempo conocido de ejecuciones", ...RESERVE_POLICIES.map((p) => dur(measure.policies[p].durationKnownMs))],
  ["Ejecuciones sin duración", ...RESERVE_POLICIES.map((p) => measure.policies[p].durationUnknownRuns)],
];

const qualityRows = [
  ["Calidad de los trabajos que escriben", ...RESERVE_POLICIES.map((policy) => policyLabel[policy])],
  ["Verificado", ...RESERVE_POLICIES.map((p) => `${measure.policies[p].quality.verified} (${pct(measure.policies[p].quality.verified, measure.policies[p].writingWorks)})`)],
  ["Auditado con problemas", ...RESERVE_POLICIES.map((p) => `${measure.policies[p].quality.auditedWithDefects} (${pct(measure.policies[p].quality.auditedWithDefects, measure.policies[p].writingWorks)})`)],
  ["Auditado sin verificar", ...RESERVE_POLICIES.map((p) => `${measure.policies[p].quality.auditedUnverified} (${pct(measure.policies[p].quality.auditedUnverified, measure.policies[p].writingWorks)})`)],
  ["Sin auditar", ...RESERVE_POLICIES.map((p) => `${measure.policies[p].quality.unaudited} (${pct(measure.policies[p].quality.unaudited, measure.policies[p].writingWorks)})`)],
  ["Fallado", ...RESERVE_POLICIES.map((p) => `${measure.policies[p].quality.failed} (${pct(measure.policies[p].quality.failed, measure.policies[p].writingWorks)})`)],
  ["Cortado por tiempo", ...RESERVE_POLICIES.map((p) => `${measure.policies[p].quality.cutByTime} (${pct(measure.policies[p].quality.cutByTime, measure.policies[p].writingWorks)})`)],
];

const splitRows = [
  ["Bloque", "Turnos", "Política", "Admitidas", "No caben", "Pendientes", "Reserva sin usar", "Verificado", "Sin auditar"],
  ...["normal", "long"].flatMap((scope) => {
    const source = scope === "normal" ? measure.normal : measure.longMission;
    return RESERVE_POLICIES.map((policy, index) => [
      index === 0 ? (scope === "normal" ? "Normales" : "Tarea de varios turnos") : "",
      index === 0 ? (scope === "normal" ? measure.normalTurns : measure.longMissionTurns) : "",
      policy,
      source[policy].admittedRuns,
      source[policy].rejectedRuns,
      source[policy].pendingAudits,
      source[policy].reservedWasted,
      source[policy].quality.verified,
      source[policy].quality.unaudited,
    ]);
  }),
];

const g = measure.gaps;
const gapLines = [
  `- Registros leídos: ${g.records}; ejecuciones: ${g.runs} (${g.startedRuns} iniciadas, ${g.notStartedRuns} sin arrancar).`,
  `- Turnos con ejecuciones iniciadas: ${g.turnsWithStartedRuns}; sin registro de turno: ${g.turnsWithoutTurnRecord} (${pct(g.turnsWithoutTurnRecord, g.turnsWithStartedRuns)}).`,
  `- Iniciadas sin startedAt: ${g.startedWithoutStartedAt} (${pct(g.startedWithoutStartedAt, g.startedRuns)}); el orden de esas se reconstruye por hora de fin.`,
  `- Iniciadas sin campo outcome: ${g.startedWithoutOutcomeField}; se deduce del campo ok y los tokens, como en learning.`,
  `- Padres con formato no estándar: ${g.nonStandardParents}; el número de turno va en el sufijo del padre cuando existe.`,
  `- Ejecuciones sin duración: ${g.runsWithoutDuration}; sin tokens: ${g.runsWithoutTokens}; sin contabilidad: ${g.runsWithoutAccounting}; sin coste conocido: ${g.runsWithoutCost}.`,
  `- Ejecuciones sin campo changed: ${g.runsWithoutChangedField}; trabajos que escriben: ${g.writingRuns}, con changed vacío: ${g.writingWithChangedEmpty}, sin changed: ${g.writingWithoutChangedField}, con hashes de archivo: ${g.writingWithFileHashes}.`,
  `- Tamaño cambiado conocido: ${g.changedSizeKnown} de ${g.writingRuns} trabajos escritos; el registro no guarda líneas ni bytes cambiados.`,
  `- Auditorías iniciadas: ${g.audits}; con enlace explícito de cobertura: ${g.auditsWithExplicitCoverageLink}; con hashes de evidencia: ${g.auditsWithEvidenceHashes}; sin ningún enlace de cobertura: ${g.auditsWithoutCoverageLink}.`,
  `- Anotaciones pasivas de rechazo por límite: ${g.limitRefusalAnnotations}. Los rechazos por llegar a ${TURN_SLOTS} o a 4 a la vez no quedaron escritos antes de la opción pasiva.`,
];

const lines = [
  "INFORME EN SOMBRA · reparto de delegaciones de PODA (#863)",
  "Lectura local de solo lectura. No cambia límites, no reserva plazas reales, no lanza ni rechaza nada.",
  "",
  "FÓRMULAS",
  `- Actual: ${TURN_SLOTS} plazas por turno; cada ejecución iniciada gasta 1; sin reservas.`,
  "- Reserva fija: cada trabajo que escribe gasta 1 plaza y aparta 1 para su auditoría. Otra lectura solo usa plazas libres; una auditoría que cubre un trabajo pendiente usa su plaza apartada.",
  `- Reserva dinámica: cada trabajo escrito sin auditar aparta 1 plaza, más 1 si su riesgo llega a ${DYNAMIC_EXTRA_RESERVE_RISK}, con máximo ${DYNAMIC_RESERVE_CAP}. Riesgo = mín(3, archivos cambiados) + mín(2, tamaño/200) + 2 si zona sensible + 2 si acabó mal + 2 si tenía hallazgos previos; el tamaño ausente suma 0.`,
  "- Sin aleatoriedad: el mismo registro da siempre el mismo resultado.",
  "",
  "RESULTADOS AGREGADOS",
  table(policyRows),
  "",
  table(qualityRows),
  "",
  "SEPARACIÓN POR DURACIÓN DE LA TAREA (proxy: tarea de varios turnos = misión larga)",
  table(splitRows),
  "",
  "HUECOS DEL REGISTRO",
  ...gapLines,
  "",
  "LÍMITES",
  "- Es un contrafactual sobre el orden real ya condicionado por la política actual: dice qué no habría cabido y qué auditoría sí, no que otra política mejore la calidad.",
  "- La cobertura de una auditoría solo se prueba por enlace explícito o por hashes iguales; sin ellos un trabajo pendiente cuenta como pendiente y se dice cuántos tenían auditoría posterior sin cobertura probada.",
  "- El coste desconocido y los tokens desconocidos no se rellenan con cero; el tiempo es suma de duraciones registradas, no tiempo de pared ni paralelismo.",
  "- Las misiones largas se aproximan por tareas de varios turnos porque el registro no trae un campo de misión.",
  "",
  "RECOMENDACIÓN",
  "No activar todavía: la cobertura de auditorías en el registro es demasiado baja para decidir. Medir con la anotación pasiva encendida y repetir con enlaces de cobertura completos.",
];
console.log(lines.join("\n"));
