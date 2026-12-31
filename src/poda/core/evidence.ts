/**
 * PODA Core — what is known of one run, in the same terms for a CLI and for an agent of PODA's own, so that both can be compared (#886).
 *
 * It keeps nothing: it reads the record that `idu_do` already writes of every run, and the audits and tests that came after it. Whether the
 * work is right is never taken from the words of who did it, and what nobody measured is said with its reason, never as a zero.
 */
import { redactSecretsInText } from "../../security-scan.js";
import { outcomeOf, type PodaDelegationRecord, type PodaRunOutcome, type PodaTreeSeen } from "../terminal/delegations.js";
import { hashOf, normFile, runStages, type EvidenceStageOptions, type RunStageInfo } from "../terminal/learning.js";
import { quotaUseOf, type QuotaUse } from "../terminal/spend.js";
import { accountOutput } from "../terminal/token-accounting.js";
import { CORE_HARNESS, shortHash } from "./config.js";
import { known, unknown, type CoreEngineKind, type Known } from "./contract.js";

/** What a file is for, by its name alone. A change in one that tests or checks can make wrong work look right. */
export type FileKind = "test" | "config" | "runner" | "verifier";
const KINDS: Readonly<Record<FileKind, RegExp>> = {
	test: /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\/|[._-](?:test|spec)\.\w+$/i,
	config: /(?:^|\/)(?:package\.json|(?:[\w.-]+[.-])?lock(?:b|file)?(?:\.(?:json|ya?ml|toml))?|tsconfig[\w.-]*\.json|\.[\w-][\w.-]*|[\w.-]+\.config\.\w+|[\w.-]+\.(?:toml|ya?ml|ini|cfg))$/i,
	runner: /(?:^|\/)(?:package\.json|makefile|dockerfile[\w.-]*|(?:jest|vitest|playwright|karma)\.config\.\w+)$|(?:^|\/)(?:scripts|\.github\/workflows)\/|\.(?:sh|ps1|cmd|bat)$/i,
	verifier: /(?:^|\/)(?:tsconfig[\w.-]*\.json|\.?(?:eslint|prettier|biome|oxlint)[\w.-]*|codeowners)$|(?:^|\/)\.github\/workflows\/|(?:^|\/)scripts\/(?:[\w.-]+\/)*[\w.-]*(?:verif|check|lint|gate|audit)[\w.-]*$/i,
};

export interface ExecutionScope extends Pick<PodaTreeSeen, "added" | "modified" | "deleted"> {
	/** Files that may have changed too: they could not be read whole. */
	readonly unsure: readonly string[];
	/** Somebody else that writes was at work: what changed may be of them. */
	readonly shared: boolean;
	/** Of those that changed, the ones of each kind. */
	readonly kinds: Readonly<Record<FileKind, readonly string[]>>;
}

/** `estimated`: at the list price that applied then. `reported`: said by the CLI or the provider, which is not always what was paid. */
export type ExecutionCost = { readonly kind: "reported" | "estimated"; readonly usd: number };

export interface CoreExecution {
	readonly run: Known<string>;
	readonly engine: CoreEngineKind;
	/** Tells one request from another and does not say it. */
	readonly task: string;
	/** The time that it is asked for, from 1. */
	readonly attempt: Known<number>;
	/** The run that this one was sent again for, or null when it is the first. */
	readonly replaces: Known<string> | null;
	readonly requested: { readonly name: string; readonly slot: string | null; readonly harness: Known<string>; readonly model: Known<string> };
	readonly effective: { readonly slot: string | null; readonly harness: Known<string>; readonly model: Known<string> };
	/** Who says that it answered: the CLI or the provider, never PODA. */
	readonly answeredBy: Known<string>;
	readonly outcome: PodaRunOutcome;
	/** `unknown`: nothing shows that it is over. */
	readonly stop: "by itself" | "stopped" | "unknown";
	readonly couldWrite: Known<boolean>;
	/** Seen by PODA with git. */
	readonly revision: Known<{ readonly from: string; readonly to: string }>;
	readonly scope: Known<ExecutionScope>;
	readonly spend: {
		readonly newInput: Known<number>;
		readonly cacheRead: Known<number>;
		readonly cacheWrite: Known<number>;
		/** With what it reasoned, once. */
		readonly output: Known<number>;
		/** Some of it has no figure: what is said is the least that it was. */
		readonly partial: boolean;
		readonly cost: Known<ExecutionCost>;
		/** Money that is known to have been charged. */
		readonly charged: Known<number>;
		readonly quota: Known<Readonly<Record<string, QuotaUse>>>;
	};
	readonly checks: {
		readonly state: RunStageInfo["stage"];
		readonly tested: RunStageInfo["tested"];
		readonly audited: RunStageInfo["audited"];
		/** The files that those looked at, and a fingerprint of them as this run left them. */
		readonly covered: readonly string[];
		readonly print: Known<string>;
	};
	/** What cannot be said of it, with why. */
	readonly missing: readonly string[];
}

const or = <T>(value: T | null | undefined, why: string): Known<T> => (value === null || value === undefined || value === "" ? unknown(why) : known(value));

function scopeOf({ seen }: PodaDelegationRecord): Known<PodaTreeSeen> {
	if (!seen) return unknown("nadie miró el proyecto en esa ejecución");
	return "unknown" in seen ? unknown(seen.unknown) : known(seen);
}

/** How many times it was asked for, following each one to the one before it. */
function attemptOf(record: PodaDelegationRecord, byRun: ReadonlyMap<string, PodaDelegationRecord>): Known<number> {
	const passed = new Set<PodaDelegationRecord>();
	for (let one = record; ; ) {
		passed.add(one);
		if (!one.retry) return known(passed.size);
		const before = one.retry.of === null ? undefined : byRun.get(one.retry.of);
		if (!before || passed.has(before)) return unknown(`al menos ${passed.size + 1}: no consta la anterior`);
		one = before;
	}
}

/** Verified takes that all that was seen to change was looked at, with the fingerprints the record uses for its audit. Without them, it is only what it was before that. */
function stateOf(info: RunStageInfo | undefined, scope: Known<PodaTreeSeen>, fileHashes: Readonly<Record<string, string>> | undefined): RunStageInfo["stage"] {
	if (!info?.verified) return info?.stage ?? "none";
	const covered = new Set(info.covered);
	const changed = scope.known ? [...scope.value.added, ...scope.value.modified, ...scope.value.deleted] : [];
	const seenHashes = scope.known ? scope.value.fileHashes : undefined;
	const printsMatch =
		changed.length > 0 &&
		seenHashes !== undefined &&
		changed.every((path) => {
			const seen = Object.hasOwn(seenHashes, path) ? seenHashes[path] : undefined;
			const left = fileHashes && Object.hasOwn(fileHashes, path) ? fileHashes[path] : undefined;
			return seen !== undefined && left !== undefined && seen === left;
		});
	if (scope.known && !scope.value.unsure?.length && scope.value.shared !== true && printsMatch && changed.every((path) => covered.has(normFile(path)))) return "verified";
	return info.audited ? "audited" : info.tested ? "tested" : "finished";
}

function executionOf(record: PodaDelegationRecord, history: readonly PodaDelegationRecord[], byRun: ReadonlyMap<string, PodaDelegationRecord>, info: RunStageInfo | undefined): CoreExecution {
	const outcome = outcomeOf(record);
	const { accounting: account } = record;
	const engine = record.harness === CORE_HARNESS ? "api" : "cli";
	const who = engine === "api" ? "el proveedor" : "la CLI";
	const scope = scopeOf(record);
	const changed = scope.known ? [...scope.value.added, ...scope.value.modified, ...scope.value.deleted] : [];
	const figure = (value: number | null | undefined): Known<number> => or(value, account ? `${who} no lo dijo` : "no consta ningún consumo");
	const cost: Known<ExecutionCost> = account?.costUsd == null ? unknown("nadie dio un precio") : known({ kind: record.rate ? "estimated" : "reported", usd: account.costUsd });
	const quota = quotaUseOf(record, history);
	const covered = info?.covered ?? [];
	const prints = covered.map((path) => [path, hashOf(record.fileHashes, path)] as const);
	const effective = { slot: record.ranSlot ?? record.slot, harness: or(record.harness, "no consta"), model: or(record.model, "el que use por defecto") };
	const execution: Omit<CoreExecution, "missing"> = {
		run: or(record.runId, "no llegó a tener identificador"),
		engine,
		task: record.needHash,
		attempt: attemptOf(record, byRun),
		replaces: record.retry ? or(record.retry.of, "la anterior no llegó a tener identificador") : null,
		requested: record.requested
			? { name: record.asked, slot: record.requested.slot, harness: known(record.requested.harness), model: or(record.requested.model, "el que use por defecto") }
			: { ...effective, name: record.asked, slot: record.slot },
		effective,
		answeredBy: or(record.reportedModel, `${who} no lo dijo`),
		outcome,
		stop: outcome === "stopped" ? "stopped" : outcome === "unknown" ? "unknown" : "by itself",
		couldWrite: or(record.wrote, "no consta"),
		revision: scope.known ? known({ from: scope.value.from, to: scope.value.to }) : scope,
		scope: scope.known
			? known({ added: scope.value.added, modified: scope.value.modified, deleted: scope.value.deleted, unsure: scope.value.unsure ?? [], shared: scope.value.shared === true, kinds: Object.fromEntries((Object.keys(KINDS) as FileKind[]).map((kind) => [kind, changed.filter((path) => KINDS[kind].test(path))])) as Record<FileKind, string[]> })
			: scope,
		spend: {
			newInput: figure(account?.newInput),
			cacheRead: figure(account?.cacheRead),
			cacheWrite: figure(account?.cacheWrite),
			output: figure(account && accountOutput(account)),
			partial: !account || account.partial === true || (record.unreported ?? 0) > 0,
			cost,
			charged: record.source?.billing !== "api" ? unknown("no consta que se pague por uso") : !cost.known ? cost : cost.value.kind === "estimated" ? unknown("el precio es una estimación") : unknown("un precio dicho no es un cobro: nada en el registro demuestra un cobro"),
			quota: or(quota, "nadie midió su cuota"),
		},
		checks: {
			state: stateOf(info, scope, record.fileHashes),
			tested: info?.tested ?? null,
			audited: info?.audited ?? null,
			covered,
			print: covered.length === 0 ? unknown("nadie ha revisado ni probado sus archivos") : prints.some(([, hash]) => hash === undefined) ? unknown("no consta cómo dejó alguno de esos archivos") : known(shortHash([...prints].sort())),
		},
	};
	const say = (what: string, value: Known<unknown>): string[] => (value.known ? [] : [`${what}: ${value.why}`]);
	return {
		...execution,
		missing: [
			...say("intento", execution.attempt),
			...say("modelo que respondió", execution.answeredBy),
			...say("qué cambió", execution.scope),
			...(execution.scope.known && execution.scope.value.unsure.length > 0 ? [`si cambiaron: ${execution.scope.value.unsure.join(", ")}`] : []),
			...say("entrada", execution.spend.newInput),
			...say("caché leída", execution.spend.cacheRead),
			...say("caché escrita", execution.spend.cacheWrite),
			...say("salida", execution.spend.output),
			...say("costo", execution.spend.cost),
			...say("lo cobrado", execution.spend.charged),
			...say("cuota", execution.spend.quota),
		],
	};
}

/** The runs of a history, in its order. Those from before the project was looked at are here too, and are never verified by it. */
export function executionsOf(history: readonly PodaDelegationRecord[], options: EvidenceStageOptions = {}): CoreExecution[] {
	const runs = history.filter((record) => record.kind === "run");
	const byRun = new Map(runs.flatMap((record) => (record.runId ? [[record.runId, record] as const] : [])));
	const stages = runStages(history, options);
	return runs.map((record) => executionOf(record, history, byRun, record.runId ? stages.get(record.runId) : undefined));
}

const OUTCOME: Readonly<Record<PodaRunOutcome, string>> = { finished: "terminó", incomplete: "a medias", failed: "falló", stopped: "parada", not_started: "no empezó", unknown: "no se sabe" };
const STATE: Readonly<Record<RunStageInfo["stage"], string>> = { none: "nada", finished: "solo que terminó", tested: "probado", audited: "revisado", verified: "verificado" };

/** Hides absolute paths, Windows and POSIX, from text that goes in the table, keeping URLs whole. */
const hidePaths = (text: string): string =>
	text
		.replace(/(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^\s"'`|<>]*/g, "[ruta]")
		.replace(/\\\\[^\s"'`|<>]+/g, "[ruta]")
		.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`|<>]*)|((?<![\w])\/[^\s"'`|<>]*)/g, (_match, url: string | undefined) => url ?? "[ruta]");

/** Windows, UNC or POSIX absolute path in a header: hide the whole header. */
const ABSOLUTE_PATH = /(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/]|\\\\[^\\\s]|(?<![/\w])\/(?!\/)/;

const NAME_RE = /^[\w.:@+-]+(?:\/[\w.:@+-]+){0,4}$/;
const HIDDEN_NAME = "[oculto: no parece un nombre]";
/** An outside name is shown only if it looks like one, is short, has no path start and no secret to hide. */
const looksLikeName = (text: string): boolean =>
	text.length <= 100 &&
	!text.startsWith("/") &&
	!/^[A-Za-z]:/.test(text) &&
	!/:\//.test(text) &&
	NAME_RE.test(text) &&
	hidePaths(redactSecretsInText(text)) === text;
const shownName = (text: string): string => (looksLikeName(text) ? text : HIDDEN_NAME);

/** Several runs side by side, as a table that names no run, no task and no account. */
export function executionTable(columns: readonly { readonly name: string; readonly run: CoreExecution }[]): string {
	const say = <T>(value: Known<T>, how: (value: T) => string = String): string => (value.known ? how(value.value) : `no consta: ${value.why}`);
	const rows: readonly [string, (run: CoreExecution) => string][] = [
		["Vía", (run) => (run.engine === "api" ? "API, sin CLI" : "CLI")],
		["Intento", (run) => `${say(run.attempt)}${run.replaces ? ", repite otro" : ""}`],
		["Se pidió", (run) => `${say(run.requested.harness, shownName)} · ${say(run.requested.model, shownName)}`],
		["Corrió", (run) => `${say(run.effective.harness, shownName)} · ${say(run.effective.model, shownName)}`],
		["Dice que respondió", (run) => say(run.answeredBy, shownName)],
		["Cómo acabó", (run) => OUTCOME[run.outcome]],
		["Archivos que cambiaron", (run) => say(run.scope, (scope) => {
			const count = scope.added.length + scope.modified.length + scope.deleted.length;
			const unsure = scope.unsure.length > 0 ? `; ${scope.unsure.length} sin poder saberlo` : "";
			if (count === 0) return `${scope.unsure.length === 0 ? "ninguno, comprobado" : "ninguno"}${unsure}`;
			return `${count}: ${scope.added.length} nuevos, ${scope.modified.length} cambiados, ${scope.deleted.length} borrados${unsure}`;
		})],
		["Entrada nueva", (run) => say(run.spend.newInput)],
		["Caché leída", (run) => say(run.spend.cacheRead)],
		["Caché escrita", (run) => say(run.spend.cacheWrite)],
		["Salida", (run) => say(run.spend.output)],
		["Faltan cifras", (run) => (run.spend.partial ? "sí: es lo mínimo" : "no")],
		["Costo", (run) => say(run.spend.cost, ({ kind, usd }) => `${usd.toFixed(4)} USD, ${kind === "estimated" ? "estimado" : "según quien responde"}`)],
		["Comprobado", (run) => STATE[run.checks.state]],
	];
	const flat = (text: string): string => hidePaths(text).replace(/\s+/g, " ").replaceAll("|", "\\|");
	const cell = (text: string): string => flat(redactSecretsInText(text));
	const headerCell = (text: string): string => {
		const clean = redactSecretsInText(text);
		return ABSOLUTE_PATH.test(clean) ? "[oculto]" : flat(clean);
	};
	return [`| | ${columns.map((one) => headerCell(one.name)).join(" | ")} |`, `| --- |${" --- |".repeat(columns.length)}`, ...rows.map(([name, how]) => `| ${name} | ${columns.map((one) => cell(how(one.run))).join(" | ")} |`)].join("\n");
}
