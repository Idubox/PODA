/**
 * `idu-pi updates --preview <id>`: proof before an update, and a lesson after.
 *
 * For a harness CLI installed with npm, the new version is installed into a
 * throw-away folder (with its own package.json, so npm never climbs to a parent
 * project), and its help is compared with the installed one for every
 * subcommand and flag idu-pi passes (src/harness-contract.ts). The release
 * notes between both versions are scanned for breaking changes that name one of
 * them. The verdict is `compatible` or `review`, and it is appended to
 * ~/.idu/update-lessons.jsonl so each update leaves what it taught.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { capabilityReportFor, checkCliCapabilities, failedChecks, installedCapabilityFor, localCheckSupported, sanitizeCliReason, saveCapabilityReport, summarizeErrorOutput, wrapHumanText, type CapabilityCheck, type CapabilityReport, type InstalledCapability } from "./cli-capabilities.js";
import { captureCliFingerprint } from "./cli-fingerprint.js";
import { unwrapCmdExecutable } from "./cmdline.js";
import { getIduHome } from "./config-defaults.js";
import { compareVersions, parseVersion, type RunResult } from "./doctor.js";
import { contractForPackage, helpMentions, type HarnessCliContract } from "./harness-contract.js";
import { readReleaseNotes, type InventoryDeps, type InventoryItem } from "./inventory.js";

export type PreviewVerdict = "compatible" | "review" | "unchecked";

export interface UpdatePreview {
	id: string;
	from: string | null;
	to: string | null;
	verdict: PreviewVerdict;
	/** Flags and subcommands idu-pi uses that the new help no longer documents. */
	missing: string[];
	/** Used by idu-pi but absent from the installed help too, so they could not be compared. */
	notInHelp: string[];
	checked: number;
	/** Release-note lines that announce a breaking change. `relevant` ones name something idu-pi uses. */
	breaking: Array<{ line: string; relevant: boolean }>;
	reason: string;
	at: string;
	/** What the installed version does and the new one was seen not to do, tried against a provider on this PC. */
	regressions?: CapabilityCheck[];
	/** How many capabilities of the new version were tried; absent when it has no local check or could not start uninstalled. */
	tried?: number;
	/** Whether the installed version itself works, read from its saved capability report only. */
	installedCapability?: InstalledCapability;
	/** What trying the candidate itself said, apart from the installed one. */
	candidate?: { readonly version: string | null; readonly state: "works" | "failed" | "not-checked" | "options"; readonly reason: string };
	/** Role this verdict is about: agent; orchestrator is always reported apart. */
	role?: "agent";
}

export interface PreviewDeps extends Pick<InventoryDeps, "run" | "fetchJson" | "which"> {
	/** Runs a command in a folder (npm install of the candidate). */
	runIn(command: string, args: string[], cwd: string): RunResult;
	makeTempDir(): string;
	removeDir(path: string): void;
	writeText(path: string, text: string): void;
	platform: NodeJS.Platform;
	lessonsPath: string;
	now(): Date;
	/** Tries a CLI whole without a model (`cli-capabilities.ts`); null when it has no local check. */
	tryCli?(harness: string, command: string, which: "installed" | "candidate"): Promise<CapabilityReport | null>;
	/** Reads the installed CLI's saved capability report; never starts a process. */
	installedCapability?(harness: string, version: string | null, command?: string | null): InstalledCapability;
}

export function defaultLessonsPath(): string {
	return join(getIduHome(), "update-lessons.jsonl");
}

const BREAKING = /\bbreaking\b|\bremoved?\b|\brenamed?\b|no longer|deprecat|\bdropped\b|\bincompatib(?:le|les|ilidad)|\bruptura\b/i;
/** Phrases that say there is no breaking change; they are removed before deciding whether a line announces one. */
const NEGATED_BREAKING: readonly RegExp[] = [
	/\b(?:no|without|zero|not|sin|ningún|ningun|ninguna)\s+(?:known\s+|documented\s+|expected\s+|any\s+)?(?:breaking(?:\s+changes?)?|cambios?\s+(?:incompatibles?|de\s+ruptura)|rupturas?|incompatibilidades?)\b/gi,
	/\bnon[-\s]?breaking\b/gi,
	/\bdoes\s+not\s+(?:contain|include|introduce|have)\s+(?:any\s+)?breaking(?:\s+changes?)?\b/gi,
	/\bno\s+hay\s+cambios\s+incompatibles\b/gi,
];

const stripNegatedBreaking = (text: string): string => NEGATED_BREAKING.reduce((out, pattern) => out.replace(pattern, " "), text);
const announcesBreaking = (text: string): boolean => BREAKING.test(stripNegatedBreaking(text));
const segmentsOf = (line: string): string[] => line.split(/(?<=[.!?])\s+|;\s+/).map((part) => part.trim()).filter(Boolean);
const isNegatedOnly = (segment: string): boolean => {
	const stripped = stripNegatedBreaking(segment);
	return stripped !== segment && !BREAKING.test(stripped);
};

/** Lines of the release notes that announce a breaking change; a "Breaking" heading marks its whole section. */
export function breakingLines(notes: string, used: string[]): Array<{ line: string; relevant: boolean }> {
	const out: Array<{ line: string; relevant: boolean }> = [];
	let inBreakingSection = false;
	for (const raw of notes.split(/\r?\n/)) {
		const line = raw.trim();
		if (/^#{1,6}\s/.test(line)) {
			// A heading that denies breakage ("Non-breaking changes", "No breaking changes") opens no section.
			inBreakingSection = announcesBreaking(line);
			continue;
		}
		if (!line || line.startsWith("<!--")) continue;
		const segments = segmentsOf(line);
		const active = segments.filter((segment) => (inBreakingSection ? !isNegatedOnly(segment) : announcesBreaking(segment)));
		if (active.length === 0) continue;
		if (!inBreakingSection && !announcesBreaking(line)) continue;
		const relevant = used.some((u) => helpMentions(` ${active.join(" ").replace(/[`*_]/g, " ")} `, u));
		out.push({ line: line.slice(0, 400), relevant });
	}
	return out;
}

function helpText(deps: PreviewDeps, command: string, contract: HarnessCliContract): string {
	return contract.help.map((args) => {
		const res = deps.run(command, args);
		return `${res.stdout}\n${res.stderr}`;
	}).join("\n");
}

export function defaultPreviewDeps(base: InventoryDeps, runIn: PreviewDeps["runIn"]): PreviewDeps {
	return {
		run: base.run,
		fetchJson: base.fetchJson,
		which: base.which,
		runIn,
		makeTempDir: () => mkdtempSync(join(tmpdir(), "idu-preview-")),
		removeDir: (path) => rmSync(path, { recursive: true, force: true }),
		writeText: (path, text) => writeFileSync(path, text, "utf8"),
		platform: process.platform,
		lessonsPath: defaultLessonsPath(),
		now: () => new Date(),
		tryCli: async (harness, command, which) => {
			if (!localCheckSupported(harness)) return null;
			if (which === "candidate") return checkCliCapabilities(harness, { command });
			const program = unwrapCmdExecutable(command, []);
			const saved = capabilityReportFor(harness, captureCliFingerprint(program.command, program.args));
			if (saved) return saved;
			const report = await checkCliCapabilities(harness, { command });
			saveCapabilityReport(report);
			return report;
		},
		installedCapability: (harness, version, command) => {
			const program = command ? unwrapCmdExecutable(command, []) : null;
			const fingerprint = program ? captureCliFingerprint(program.command, program.args, { skipVersionProbe: true }) : undefined;
			return installedCapabilityFor(harness, version, undefined, fingerprint);
		},
	};
}

export async function previewUpdate(it: InventoryItem, deps: PreviewDeps): Promise<UpdatePreview> {
	const preview: UpdatePreview = { id: it.id, from: it.installed, to: it.latest, verdict: "unchecked", missing: [], notInHelp: [], checked: 0, breaking: [], reason: "", at: deps.now().toISOString(), role: "agent" };
	const contract = it.source === "npm" ? contractForPackage(it.name) : undefined;
	const used = contract ? [...contract.subcommands, ...contract.flags] : [];
	const harness = contract?.cases[0];
	const installedBin = contract ? deps.which(contract.bin) : null;
	if (harness) preview.installedCapability = deps.installedCapability?.(harness, it.installed, installedBin) ?? { state: "not-checked", reason: "no comprobado" };

	const notes = await readReleaseNotes(it, deps);
	preview.breaking = breakingLines(notes.text, used);
	preview.candidate = { version: it.latest, state: "not-checked", reason: "no se probó la candidata" };

	if (!contract) {
		preview.reason = "idu-pi no maneja la línea de comandos de esta herramienta; solo se leyeron sus notas de versión";
		preview.verdict = preview.breaking.length > 0 ? "review" : "unchecked";
		return record(preview, deps);
	}
	if (!it.latest || it.updateAvailable !== true) {
		preview.reason = "no hay una versión candidata más nueva que comparar";
		preview.candidate = { version: it.latest, state: "not-checked", reason: "no hay una versión candidata más nueva" };
		return record(preview, deps);
	}
	if (!installedBin) {
		preview.reason = `\`${contract.bin}\` no está en PATH, así que no se puede comparar la versión instalada`;
		preview.candidate = { version: it.latest, state: "not-checked", reason: "no hay versión instalada en PATH con la que comparar" };
		return record(preview, deps);
	}

	const dir = deps.makeTempDir();
	let installedStarts: boolean | null = preview.installedCapability?.state === "works" ? true : preview.installedCapability?.state === "not-operational" ? false : null;
	let candidateWorks: boolean | null = null;
	let candidateProblem = "";
	let localCheck = false;
	let candidateRequiredFailed = false;
	let candidateRequiredUnknown = false;
	try {
		// Its own package.json keeps npm from climbing to a parent folder that has one.
		deps.writeText(join(dir, "package.json"), JSON.stringify({ name: "idu-update-preview", private: true }));
		const install = deps.runIn("npm", ["install", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", `${it.name}@${it.latest}`], dir);
		if (install.status !== 0) {
			preview.verdict = "review";
			const why = summarizeErrorOutput(install.stderr || install.stdout, "el instalador falló");
			preview.reason = `no se pudo instalar ${it.name}@${it.latest} para compararla: ${why}`;
			preview.candidate = { version: it.latest, state: "not-checked", reason: `no se pudo instalar para probarla: ${why}` };
			return record(preview, deps);
		}
		const candidateBin = join(dir, "node_modules", ".bin", deps.platform === "win32" ? `${contract.bin}.cmd` : contract.bin);
		const before = helpText(deps, installedBin, contract);
		const after = helpText(deps, candidateBin, contract);
		for (const flag of used) {
			if (!helpMentions(before, flag)) {
				preview.notInHelp.push(flag);
				continue;
			}
			preview.checked++;
			if (!helpMentions(after, flag)) preview.missing.push(flag);
		}
		const candidate = deps.tryCli ? await deps.tryCli(harness!, candidateBin, "candidate") : null;
		localCheck = candidate !== null;
		const required = (check: { readonly id: string }): boolean => check.id === "isolation" || check.id === "readonly";
		candidateRequiredFailed = candidate?.checks.some((check) => required(check) && check.state === "failed") === true;
		candidateRequiredUnknown = candidate?.checks.some((check) => required(check) && check.state === "unknown") === true;
		const started = candidate?.checks.some((check) => check.id === "start" && check.state === "ok") === true;
		if (!candidate) {
			preview.candidate = { version: it.latest, state: "not-checked", reason: "sin comprobación local (solo se comparó la ayuda)" };
		} else if (!started) {
			// A candidate that cannot start is never compatible: its install scripts were not run, so it was not really tried.
			preview.tried = candidate.checks.length;
			preview.regressions = failedChecks(candidate);
			candidateWorks = false;
			const failedText = preview.regressions.map((check) => `${check.id} (${sanitizeCliReason(check.detail)})`).join(", ");
			candidateProblem = `la candidata no arrancó aquí${failedText ? `: ${failedText}` : ""}`;
			preview.candidate = { version: it.latest, state: "failed", reason: candidateProblem };
		} else {
			preview.tried = candidate.checks.length;
			const candidateVersion = parseVersion(candidate.version ?? "");
			const wantedVersion = parseVersion(it.latest ?? "");
			const order = candidateVersion && wantedVersion ? compareVersions(candidateVersion, wantedVersion) : null;
			if (order !== 0) {
				candidateWorks = false;
				candidateProblem = `la versión que arrancó es ${candidateVersion ?? candidate.version ?? "desconocida"}, no la candidata pedida ${it.latest}`;
				preview.candidate = { version: it.latest, state: "failed", reason: candidateProblem };
			} else {
				const failed = failedChecks(candidate);
				const installed = failed.length ? ((await deps.tryCli?.(harness!, installedBin, "installed")) ?? null) : null;
				// What the installed version does not do either is not news of this update; but one whose answer cannot be read is never compatible.
				const already = new Set(installed ? failedChecks(installed).map((check) => check.id) : []);
				preview.regressions = failed.filter((check) => check.id === "answer" || !already.has(check.id));
				if (already.has("start")) installedStarts = false;
				else if (installedStarts === null && installed) installedStarts = true;
				candidateWorks = failed.length === 0;
				if (failed.length > 0) {
					const detail = failed.map((check) => `${check.id} (${sanitizeCliReason(check.detail)})`).join(", ");
					preview.candidate = { version: it.latest, state: "failed", reason: `falló en ${detail}` };
				} else if (preview.missing.length > 0) {
					preview.candidate = { version: it.latest, state: "options", reason: `incompatibilidad de opciones: ya no documenta ${preview.missing.join(", ")}` };
				} else {
					preview.candidate = { version: it.latest, state: "works", reason: `hizo una tarea completa sin modelo (${candidate.checks.length} comprobaciones)` };
				}
			}
		}
	} finally {
		deps.removeDir(dir);
	}

	const relevant = preview.breaking.filter((b) => b.relevant);
	const regressions = preview.regressions ?? [];
	const installedBroken = preview.installedCapability?.state === "not-operational";
	const noLocalNote = localCheck ? "" : "sin comprobación local (solo se comparó la ayuda)";
	// No regressions against a broken installed version is not proof that the new one works.
	// Its help alone proves nothing: only one that did a task here is compatible, and only that one is installed by automatic mode.
	// An unchecked or failed necessary capability is never compatible, even when the installed CLI fails it too.
	const compatible = localCheck && preview.missing.length === 0 && relevant.length === 0 && regressions.length === 0 && !candidateProblem && !candidateRequiredFailed && !candidateRequiredUnknown && !(installedBroken && candidateWorks !== true);
	preview.verdict = compatible ? "compatible" : "review";
	const installedReason = preview.installedCapability ? sanitizeCliReason(preview.installedCapability.reason) : "";
	const brokenPart = installedBroken
		? `la versión instalada no es operativa (${installedReason})${candidateWorks === true ? "" : candidateWorks === false ? "; esta tampoco funciona" : "; la candidata no se pudo probar"}`
		: "";
	const regressionPart = regressions.length
		? installedStarts === false
			? `la candidata falló, pero la instalada tampoco arranca, así que no hay base para comparar: ${regressions.map((check) => `${check.id} (${sanitizeCliReason(check.detail)})`).join(", ")}`
			: installedStarts === true
				? `regresión frente a la instalada: ${regressions.map((check) => `${check.id} (${sanitizeCliReason(check.detail)})`).join(", ")}`
				: `la candidata falló y no se pudo comprobar si la instalada hacía lo mismo: ${regressions.map((check) => `${check.id} (${sanitizeCliReason(check.detail)})`).join(", ")}`
		: "";
	preview.reason =
		preview.verdict === "compatible"
			? `todas las ${preview.checked} opciones y subcomandos que usa idu-pi siguen documentados, y ningún cambio incompatible los nombra${preview.tried ? `; hizo una tarea completa aquí sin modelo (${preview.tried} comprobaciones)` : ""}; comprobado como agente; como orquestador: sin comprobar${installedBroken ? `; la versión instalada no es operativa (${installedReason})` : ""}`
			: [
					brokenPart,
					preview.candidate?.state === "options" ? preview.candidate.reason : "",
					preview.candidate?.state === "failed" && candidateProblem ? candidateProblem : "",
					regressionPart,
					candidateRequiredUnknown ? "la candidata dejó sin comprobar aislamiento o solo lectura" : "",
					candidateRequiredFailed ? "la candidata falló una comprobación necesaria (aislamiento o solo lectura)" : "",
					preview.missing.length && preview.candidate?.state !== "options" ? `incompatibilidad de opciones: ya no documenta ${preview.missing.join(", ")}` : "",
					relevant.length ? `${relevant.length} línea(s) de cambios incompatibles nombran algo que usa idu-pi` : "",
					noLocalNote,
				]
					.filter(Boolean)
					.join("; ");
	return record(preview, deps);
}

const cleanPreview = (preview: UpdatePreview): UpdatePreview => ({
	...preview,
	reason: sanitizeCliReason(preview.reason, 800),
	breaking: Array.isArray(preview.breaking) ? preview.breaking.map((entry) => ({ ...entry, line: sanitizeCliReason(entry.line, 400) })) : [],
	...(preview.regressions ? { regressions: preview.regressions.map((check) => ({ ...check, detail: sanitizeCliReason(check.detail) })) } : {}),
	...(preview.installedCapability ? { installedCapability: { ...preview.installedCapability, reason: sanitizeCliReason(preview.installedCapability.reason) } } : {}),
	...(preview.candidate ? { candidate: { ...preview.candidate, reason: sanitizeCliReason(preview.candidate.reason) } } : {}),
});

/** Appends the preview to the lessons log; a write failure never hides the verdict. */
function record(preview: UpdatePreview, deps: PreviewDeps): UpdatePreview {
	const clean = cleanPreview(preview);
	try {
		mkdirSync(dirname(deps.lessonsPath), { recursive: true });
		appendFileSync(deps.lessonsPath, `${JSON.stringify(clean)}\n`, "utf8");
	} catch {
		// the verdict is still returned
	}
	return clean;
}

export function readLessons(path: string = defaultLessonsPath()): UpdatePreview[] {
	try {
		return readFileSync(path, "utf8")
			.split(/\r?\n/)
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [cleanPreview(JSON.parse(line) as UpdatePreview)];
				} catch {
					return [];
				}
			});
	} catch {
		return [];
	}
}

function installedResultWords(cap: InstalledCapability): { state: string; detail: string } {
	const reason = sanitizeCliReason(cap.reason);
	if (cap.state === "works") return { state: "funciona como agente", detail: "" };
	if (cap.state === "not-operational") return { state: cap.doubtful ? "fallo dudoso" : "falló", detail: reason.replace(/^fallo(?: dudoso)?: /, "") };
	if (reason.startsWith("comprobación caducada")) return { state: "comprobación caducada", detail: reason.replace(/^comprobación caducada:? /, "") };
	if (reason === "sin comprobación local") return { state: "sin comprobación local", detail: "" };
	return { state: "no comprobado", detail: reason.replace(/^no comprobado:? /, "") };
}

function candidateResultWords(candidate: UpdatePreview["candidate"]): { state: string; detail: string } {
	if (!candidate) return { state: "no comprobado", detail: "no se probó la candidata" };
	const reason = sanitizeCliReason(candidate.reason);
	if (candidate.state === "works") return { state: "funciona como agente", detail: reason };
	if (candidate.state === "options") return { state: "incompatibilidad de opciones", detail: reason.replace(/^incompatibilidad de opciones:? /, "") };
	if (candidate.state === "failed") return { state: "falló", detail: reason };
	return { state: "no comprobado", detail: reason };
}

export function formatPreview(p: UpdatePreview, width = 88): string {
	const lines = wrapHumanText(`${p.id}: ${p.from ?? "?"} -> ${p.to ?? "?"}  ${p.verdict.toUpperCase()}`, width, "");
	if (p.installedCapability) {
		const words = installedResultWords(p.installedCapability);
		const version = p.installedCapability.version ?? p.from ?? "?";
		lines.push(...wrapHumanText(`instalada ${version}: ${words.state}${words.detail ? ` (${words.detail})` : ""}`, width));
	} else if (p.from) {
		lines.push(...wrapHumanText(`instalada ${p.from}: no comprobada`, width));
	}
	if (p.to) {
		const words = candidateResultWords(p.candidate);
		lines.push(...wrapHumanText(`candidata ${p.to}: ${words.state}${words.detail ? ` (${words.detail})` : ""}`, width));
	}
	lines.push(...wrapHumanText("papel comprobado: agente; como orquestador: sin comprobar", width));
	lines.push(...wrapHumanText(`qué pasó: ${sanitizeCliReason(p.reason)}`, width));
	if (p.notInHelp.length) lines.push(...wrapHumanText(`no está en la ayuda instalada (no se pudo comparar): ${p.notInHelp.join(", ")}`, width));
	for (const b of p.breaking.filter((x) => x.relevant)) lines.push(...wrapHumanText(`! ${sanitizeCliReason(b.line, 400)}`, width));
	const other = p.breaking.filter((x) => !x.relevant).length;
	if (other) lines.push(...wrapHumanText(`${other} línea(s) de cambios incompatibles no nombran nada que use idu-pi (ver --notes)`, width));
	return lines.join("\n");
}
