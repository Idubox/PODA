/**
 * PODA terminal — updates of what PODA uses: the CLIs, their MCP servers, the idu-pi family and the apps they need.
 *
 * idu-pi finds them (`idu-pi updates`), checks a new version against what it passes to each CLI (`--preview`) and reads its release
 * notes (`--notes`); PODA only shows them and applies them. An update is applied only through one of the three exact commands that idu-pi
 * emits (npm install -g, winget upgrade, idu-pi update), each bound to its own item, and never while a process is using what it
 * replaces: like Windows, it waits until nobody uses it. Automatic mode applies only what idu-pi found compatible.
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { unwrapCmdExecutable } from "../../cmdline.js";
import { compareVersions, isNewerThan, parseVersion } from "../../doctor.js";
import { contractForPackage } from "../../harness-contract.js";
import { checkCliCapabilities, installedCapabilityFrom, invalidateCapabilityReport, localCheckSupported, sanitizeCliReason, saveCapabilityReport, summarizeErrorOutput } from "../../cli-capabilities.js";
import { redactSecretsDeep } from "../../security-scan.js";
import { ASCII_JSON } from "../../process-start.js";

export interface PodaInstalledCapability {
	readonly state: "works" | "not-operational" | "not-checked";
	readonly reason: string;
	readonly version?: string | null;
	readonly at?: string | null;
	readonly doubtful?: boolean;
}

export interface PodaUpdateItem {
	readonly id: string;
	readonly name: string;
	readonly kind: string;
	readonly source: string;
	readonly installed: string | null;
	readonly latest: string | null;
	readonly updateAvailable: boolean | null;
	readonly usedBy: readonly string[];
	/** The command that idu-pi says applies it, or null when it is done by hand. */
	readonly update: readonly string[] | null;
	readonly status: string;
	readonly notesUrl: string | null;
	readonly notes: readonly string[];
	/** Functional state of the installed CLI, read from its saved capability report. */
	readonly capability?: PodaInstalledCapability;
	/** The update needs an elevated session (for example winget at machine scope). */
	readonly requiresAdmin?: boolean;
}

export interface PodaUpdateAttempt {
	readonly id: string;
	readonly name: string;
	readonly from: string | null;
	readonly to: string | null;
	readonly result: "applied" | "failed";
	readonly reason: string;
	readonly at: string;
	readonly rollback: string | null;
}

export interface PodaUpdateFeed {
	readonly items: readonly PodaUpdateItem[];
	readonly tracked: number;
	readonly checkedAt: string;
}

export type PodaUpdateVerdict = "compatible" | "review" | "unchecked";

export interface PodaProcess {
	readonly pid: number;
	readonly name: string;
	readonly exePath: string;
	readonly commandLine: string;
}

/** One of the three commands that PODA runs, checked against its item. */
export type PodaUpdatePlan =
	| { readonly kind: "npm"; readonly args: readonly string[] }
	| { readonly kind: "winget"; readonly args: readonly string[] }
	| { readonly kind: "idu-pi"; readonly flag: string };

export interface PodaUpdatesPort {
	check(): Promise<PodaUpdateFeed>;
	notes(id: string): Promise<string>;
	/** `to` is the version that idu-pi checked: a verdict about another one is not taken. */
	preview(id: string): Promise<{ readonly verdict: PodaUpdateVerdict; readonly reason: string; readonly to: string | null }>;
	processes(): Promise<readonly PodaProcess[]>;
	run(plan: PodaUpdatePlan): Promise<{ readonly ok: boolean; readonly output: string }>;
	/** Reads the version that PATH resolves to now for this item; null when it cannot be read. */
	installedVersion?(item: PodaUpdateItem): Promise<string | null>;
	/** Invalidates the saved report and checks the CLI again locally; null when it has no local check. */
	recheckCapability?(item: PodaUpdateItem): Promise<PodaInstalledCapability | null>;
	load(): { readonly feed: PodaUpdateFeed | null; readonly auto: boolean; readonly attempts?: readonly PodaUpdateAttempt[] };
	save(state: { readonly feed: PodaUpdateFeed | null; readonly auto: boolean; readonly attempts?: readonly PodaUpdateAttempt[] }): void;
	/** What was applied, one line each, so that every update leaves a trace. */
	log(entry: Record<string, unknown>): void;
}

const WINGET_TAIL = Object.freeze(["--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"]);
const FAMILY = new Set(["idu-pi", "gentle-ai", "engram"]);
const NPM_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
/** An exact version: a tag (`latest`, `next`) or a range (`1.2`) would let the installer pick one that nobody checked. */
const EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** winget numbers its versions its own way: digits and dots. */
const WINGET_VERSION = /^\d+(?:\.\d+){1,4}$/;
const WINGET_ID = /^[A-Za-z0-9][\w.+-]{0,120}$/;
/** An id is passed to idu-pi as one argument: it has to look like one of its own. */
const ITEM_ID = /^[a-z-]+:[\w@./+-]{1,160}$/i;

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, index) => value === b[index]);

/** True only for a real update: a newer candidate, or a real repair of a broken tool that is not reinstalling the same version. */
export function isUpdatePending(item: PodaUpdateItem): boolean {
	const newer = isNewerThan(item.installed, item.latest);
	if (newer === true) return true;
	if (newer === false) return false;
	return item.status === "broken" && !item.installed && item.updateAvailable === true;
}

/** The command of an item, only when it is exactly the one idu-pi emits for it and the candidate is newer. Anything else is done by hand. */
export function planPodaUpdate(item: PodaUpdateItem): PodaUpdatePlan | null {
	const argv = item.update;
	if (!argv || !item.latest || item.requiresAdmin) return null;
	if (!isUpdatePending(item)) return null;
	if (item.id === `npm:${item.name}` && NPM_NAME.test(item.name)) {
		if (!EXACT_VERSION.test(item.latest)) return null;
		const base = ["npm", "install", "-g", `${item.name}@${item.latest}`];
		if (same(argv, base) || same(argv, [...base, `--allow-scripts=${item.name}`])) return { kind: "npm", args: argv.slice(1) };
		return null;
	}
	if (item.id.startsWith("winget:")) {
		const id = item.id.slice("winget:".length);
		if (!WINGET_VERSION.test(item.latest)) return null;
		if (WINGET_ID.test(id) && same(argv, ["winget", "upgrade", "--id", id, ...WINGET_TAIL])) return { kind: "winget", args: argv.slice(1) };
		return null;
	}
	if (item.id === `family:${item.name}` && FAMILY.has(item.name) && EXACT_VERSION.test(item.latest)) {
		const flag = item.name === "idu-pi" ? "--idupi" : `--${item.name}`;
		if (same(argv, ["idu-pi", "update", flag])) return { kind: "idu-pi", flag };
	}
	return null;
}

/** The programs of an app installed with winget, by the start of its id. An unknown one is looked for by its name. */
const WINGET_USERS: readonly { readonly id: string; readonly test: (process: PodaProcess, exe: string, path: string) => boolean }[] = [
	{ id: "git.git", test: (_p, exe, path) => ["git", "bash", "sh", "git-bash", "git-remote-https"].includes(exe) && path.includes("/git/") },
	{ id: "github.cli", test: (_p, exe) => exe === "gh" },
	{ id: "openjs.nodejs", test: (_p, exe) => exe === "node" },
	{ id: "python.python", test: (_p, exe) => exe === "python" || exe === "pythonw" || exe === "py" },
	// The desktop app, not Claude Code: both are claude.exe.
	{ id: "anthropic.claude", test: (_p, _exe, path) => path.includes("/anthropicclaude/") || path.includes("/windowsapps/claude") },
];

const norm = (text: string): string => text.replace(/\\/g, "/").toLowerCase();

/** The processes that use what an update replaces. PODA's own process is not one of them. */
export function podaUpdateUsers(item: PodaUpdateItem, processes: readonly PodaProcess[], ownPid: number): PodaProcess[] {
	let test: (process: PodaProcess, exe: string, path: string, line: string) => boolean;
	if (item.id.startsWith("npm:")) {
		const needle = `node_modules/${item.name.toLowerCase()}/`;
		// A node whose command line could not be read (another user, an elevated one) may be running it: it counts.
		test = (_p, exe, path, line) => path.includes(needle) || line.includes(needle) || (exe === "node" && line === "");
	} else if (item.id === "family:idu-pi") {
		// Its CLI and its MCP server: the ones that the sessions of every harness keep open.
		test = (_p, _exe, _path, line) => /\/dist\/src\/(cli|mcp-server)\.js/.test(line) && !line.includes("/dist/src/poda/");
	} else if (item.id.startsWith("family:")) {
		const name = item.name.toLowerCase();
		test = (_p, exe) => exe === name;
	} else if (item.id.startsWith("winget:")) {
		const id = item.id.slice("winget:".length).toLowerCase();
		const known = WINGET_USERS.find((entry) => id.startsWith(entry.id));
		const guess = item.name.toLowerCase().split(/\s+/)[0] ?? "";
		test = known ? (p, exe, path) => known.test(p, exe, path) : (_p, exe) => guess.length > 1 && exe === guess;
	} else {
		return [];
	}
	return processes.filter((process) => {
		if (process.pid === ownPid) return false;
		const exe = norm(process.name).replace(/\.exe$/, "");
		return test(process, exe, norm(process.exePath), norm(process.commandLine));
	});
}

export type PodaUpdateState =
	| { readonly kind: "checking" }
	| { readonly kind: "verdict"; readonly verdict: PodaUpdateVerdict; readonly reason: string }
	| { readonly kind: "waiting"; readonly users: readonly string[]; readonly since?: string }
	| { readonly kind: "installing"; readonly since: string }
	| { readonly kind: "applied"; readonly version: string | null }
	| { readonly kind: "failed"; readonly reason: string };

const elapsedSeconds = (since: string | undefined, nowMs: number): number | null => {
	if (!since) return null;
	const started = Date.parse(since);
	if (!Number.isFinite(started)) return null;
	return Math.max(0, Math.floor((nowMs - started) / 1000));
};

export function podaUpdateStateText(state: PodaUpdateState | undefined, nowMs = Date.now()): string {
	if (!state) return "";
	switch (state.kind) {
		case "checking":
			return "comprobando…";
		case "verdict":
			return state.verdict === "compatible"
				? "compatible como agente (como orquestador: sin comprobar)"
				: state.verdict === "review"
					? `revisar: ${sanitizeCliReason(state.reason)}`
					: "sin comprobar: idu-pi no maneja su línea de comandos";
		case "waiting": {
			const seconds = elapsedSeconds(state.since, nowMs);
			const elapsed = seconds === null ? "" : ` (${seconds} s)`;
			return `esperando${elapsed}: lo usa ${state.users.slice(0, 3).join(", ")}${state.users.length > 3 ? ` y ${state.users.length - 3} más` : ""}`;
		}
		case "installing": {
			const seconds = elapsedSeconds(state.since, nowMs);
			return `instalando${seconds === null ? "" : ` (${seconds} s)`}…`;
		}
		case "applied":
			return state.version ? `terminó: versión ${state.version} instalada` : "terminó: versión no informada";
		case "failed":
			return `falló: ${sanitizeCliReason(state.reason)}`;
	}
}

export interface PodaUpdaterOptions {
	readonly ownPid?: number;
	readonly now?: () => number;
	/** How old the last check may be before a new one, at the start and while PODA is open. Default 4 h. */
	readonly refreshMs?: number;
	/** How often what waits is looked at again. Default 2 min. */
	readonly recheckMs?: number;
}

const DEFAULT_REFRESH_MS = 4 * 60 * 60 * 1000;
const DEFAULT_RECHECK_MS = 2 * 60 * 1000;
const shortError = (err: unknown): string => sanitizeCliReason((err instanceof Error ? err.message : String(err)) || "sin detalle");

const sanitizeEntry = (value: unknown): unknown => {
	if (typeof value === "string") return sanitizeCliReason(value);
	if (Array.isArray(value)) return value.map(sanitizeEntry);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, sanitizeEntry(item)]));
};

const cleanAttempt = (attempt: PodaUpdateAttempt): PodaUpdateAttempt => ({
	id: attempt.id,
	name: attempt.name,
	from: attempt.from ?? null,
	to: attempt.to ?? null,
	result: attempt.result === "applied" ? "applied" : "failed",
	reason: sanitizeCliReason(attempt.reason ?? ""),
	at: typeof attempt.at === "string" ? attempt.at : "",
	rollback: attempt.rollback ? sanitizeCliReason(attempt.rollback) : null,
});

/** The exact command to go back to the previous version; it is only told, never run on its own. */
export function podaUpdateRollbackCommand(item: PodaUpdateItem, plan: PodaUpdatePlan, previous: string | null): string | null {
	if (!previous) return null;
	if (plan.kind === "npm" && NPM_NAME.test(item.name) && EXACT_VERSION.test(previous)) {
		const allow = plan.args.filter((arg) => arg.startsWith("--allow-scripts="));
		return ["npm", "install", "-g", `${item.name}@${previous}`, ...allow].join(" ");
	}
	if (plan.kind === "winget" && item.id.startsWith("winget:")) {
		const id = item.id.slice("winget:".length);
		if (WINGET_ID.test(id) && WINGET_VERSION.test(previous)) {
			return ["winget", "install", "--id", id, "--version", previous, ...WINGET_TAIL].join(" ");
		}
	}
	return null;
}

/**
 * The updates while PODA is open: the last list, the state of each item, and the queue of what waits to be applied. One install at a
 * time; what is in use waits, and is looked at again every few minutes. It says what happened through `onEvent`, and asks to be drawn
 * again through `onChange`.
 */
const isPending = isUpdatePending;

export class PodaUpdater {
	public feed: PodaUpdateFeed | null = null;
	public auto = false;
	public checking = false;
	private readonly states = new Map<string, PodaUpdateState>();
	private attempts: PodaUpdateAttempt[] = [];
	/** The version each state and each queued item is about. A state never passes to another version. */
	private readonly versions = new Map<string, string | null>();
	/** Ids to apply as soon as nothing uses them, in the order in which they were asked for, each with the version that was asked for. */
	private readonly queue: string[] = [];
	/** The one pass that looks at the processes and installs. Everything that installs goes through it, so two never overlap. */
	private draining: Promise<void> | null = null;
	/** The name of what is being installed now. */
	public busyWith: string | null = null;
	private lastRecheck = 0;
	/** Checks that failed in a row, and when PODA may try by itself again. What the user asks for does not wait. */
	private failures = 0;
	private retryAt = 0;
	/** Each read of the list is numbered when it starts: one that started earlier never replaces one that started later. */
	private feedSeq = 0;
	private takenSeq = 0;
	/** Each preview is numbered: only the last one asked for an item may set its state. */
	private previewSeq = 0;
	private readonly previewOf = new Map<string, number>();
	/** What automatic mode put in the queue; turning it off takes these out, not what the user asked for. */
	private readonly autoQueued = new Set<string>();
	private timer: NodeJS.Timeout | null = null;
	private stopped = false;
	private readonly now: () => number;
	private readonly ownPid: number;
	private readonly refreshMs: number;
	private readonly recheckMs: number;

	public constructor(
		private readonly port: PodaUpdatesPort,
		private readonly onEvent: (text: string, kind: "system" | "error") => void,
		private readonly onChange: () => void,
		options: PodaUpdaterOptions = {},
	) {
		this.now = options.now ?? Date.now;
		this.ownPid = options.ownPid ?? process.pid;
		this.refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS;
		this.recheckMs = options.recheckMs ?? DEFAULT_RECHECK_MS;
		try {
			const saved = port.load();
			this.feed = saved.feed;
			this.auto = saved.auto;
			this.attempts = Array.isArray(saved.attempts) ? saved.attempts.map(cleanAttempt) : [];
			for (const attempt of this.attempts) {
				this.versions.set(attempt.id, attempt.to);
				this.states.set(attempt.id, attempt.result === "applied" ? { kind: "applied", version: attempt.to } : { kind: "failed", reason: attempt.reason });
			}
		} catch {
			// Without a saved list, the first check makes one.
		}
	}

	/** Checks when the last list is old, looks at what is due, and repaints elapsed seconds while installing or waiting. */
	public start(): void {
		if (this.timer || this.stopped) return;
		this.timer = setInterval(() => void this.tick(), 1_000);
		this.timer.unref();
		void this.tick();
	}

	/** Nothing new starts after this. A pass that is installing goes on to its end: see `idle`. */
	public stop(): void {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** Resolves when no pass is running. An install is never cut halfway. */
	public async idle(): Promise<void> {
		while (this.draining) await this.draining;
	}

	/** True while a pass may still start an install or is running one: quitting has to wait for it. */
	public get working(): boolean {
		return this.draining !== null;
	}

	/** Updates that really apply a newer version (or repair a broken tool). */
	public pending(): readonly PodaUpdateItem[] {
		return (this.feed?.items ?? []).filter(isPending);
	}

	/** Installed CLIs that did not work when they were checked; shown apart from updates, never as a version bump. */
	public notOperational(): readonly PodaUpdateItem[] {
		return (this.feed?.items ?? []).filter((item) => item.capability?.state === "not-operational");
	}

	public state(id: string): PodaUpdateState | undefined {
		return this.states.get(id);
	}

	public lastAttempt(id: string): PodaUpdateAttempt | undefined {
		return [...this.attempts].reverse().find((attempt) => attempt.id === id);
	}

	public item(id: string): PodaUpdateItem | undefined {
		return this.feed?.items.find((item) => item.id === id);
	}

	public queued(id: string): boolean {
		return this.queue.includes(id);
	}

	public async tick(): Promise<void> {
		if (this.stopped) return;
		const now = this.now();
		const age = this.feed ? now - Date.parse(this.feed.checkedAt) : Number.POSITIVE_INFINITY;
		if (!this.checking && !(age < this.refreshMs) && now >= this.retryAt) await this.check(true);
		if (this.queue.length > 0 && now - this.lastRecheck >= this.recheckMs) await this.drain();
		// Reuse the timer that already exists: while something installs or waits, repaint so elapsed seconds move.
		if ([...this.states.values()].some((state) => state.kind === "installing" || state.kind === "waiting")) this.onChange();
	}

	/** Reads the list again. `quiet` is the check that PODA makes by itself: it says only what changed. */
	public async check(quiet = false): Promise<void> {
		if (this.checking || this.stopped) return;
		this.checking = true;
		this.onChange();
		const before = new Set(this.pending().map((item) => `${item.id}@${item.latest}`));
		try {
			await this.read();
			this.failures = 0;
			this.retryAt = 0;
			const fresh = this.pending().filter((item) => !before.has(`${item.id}@${item.latest}`));
			const degraded = this.notOperational().length;
			if (!quiet || fresh.length > 0)
				this.onEvent(
					`Actualizaciones: ${this.pending().length} pendientes de ${this.feed!.tracked} componentes vigilados (CLIs, servidores MCP y apps ancladas).${degraded ? ` ${degraded} no operativas (aparte).` : ""}${quiet && fresh.length ? ` Nuevas: ${fresh.map((item) => item.name).join(", ")}.` : ""} /actualizaciones para verlas.`,
					"system",
				);
		} catch (err) {
			// Each try starts npm, winget and git: without network, one a minute is work for nothing.
			this.failures += 1;
			this.retryAt = this.now() + Math.min(this.refreshMs, 60_000 * 2 ** this.failures);
			if (!quiet) this.onEvent(`No pude buscar actualizaciones: ${shortError(err)}`, "error");
			return;
		} finally {
			this.checking = false;
			this.onChange();
		}
		if (this.auto) await this.queueCompatible();
	}

	/** Reads the list; returns false when a read that started later was already taken. */
	private async read(): Promise<boolean> {
		const seq = ++this.feedSeq;
		const feed = await this.port.check();
		if (seq < this.takenSeq) return false;
		this.takenSeq = seq;
		this.takeFeed(feed);
		return true;
	}

	public setAuto(on: boolean): void {
		this.auto = on;
		if (!on) {
			for (const id of [...this.autoQueued]) {
				if (this.queue.includes(id)) this.forget(id);
			}
			this.autoQueued.clear();
		}
		this.save();
		this.onChange();
		this.onEvent(
			on
				? "Actualización automática: sí. Solo las que idu-pi compruebe compatibles, cada una cuando nada la esté usando. Lo demás sigue esperando tu decisión."
				: "Actualización automática: no. Lo que ella había puesto en cola salió; lo que tú pediste sigue esperando a que lo suelten.",
			"system",
		);
		if (on) void this.queueCompatible();
	}

	public async notes(id: string): Promise<string> {
		const item = this.item(id);
		if (!item || !ITEM_ID.test(id)) throw new Error("Esa actualización ya no está en la lista.");
		const text = await this.port.notes(id);
		return text.trim() || `No pude leer las novedades de ${item.name}${item.notesUrl ? `; están en ${item.notesUrl}` : ""}.`;
	}

	/** Asks idu-pi whether the new version still takes what PODA passes to it. The verdict is about that version only. */
	public async preview(id: string): Promise<PodaUpdateState> {
		const item = this.item(id);
		if (!item || !ITEM_ID.test(id)) throw new Error("Esa actualización ya no está en la lista.");
		const version = item.latest;
		const busy = this.states.get(id);
		if (busy && (busy.kind === "installing" || this.queue.includes(id))) return busy;
		const seq = ++this.previewSeq;
		this.previewOf.set(id, seq);
		this.setState(id, { kind: "checking" }, version);
		let state: PodaUpdateState;
		try {
			const result = await this.port.preview(id);
			// idu-pi says which version it checked: a verdict about another one says nothing about this one.
			state = result.to === version ? { kind: "verdict", verdict: result.verdict, reason: result.reason } : { kind: "failed", reason: `idu-pi comprobó ${result.to ?? "otra versión"}, no ${version ?? "?"}: búscalas de nuevo` };
		} catch (err) {
			state = { kind: "failed", reason: `no pude comprobarla: ${shortError(err)}` };
		}
		// Only the last preview asked for this item sets its state, and only if the list still says the version that was checked.
		if (this.previewOf.get(id) !== seq) return state;
		this.previewOf.delete(id);
		if (this.states.get(id)?.kind !== "checking") return state;
		if (this.item(id)?.latest === version) this.setState(id, state, version);
		else this.forget(id);
		return state;
	}

	/** The user asked for it: applied now if nothing uses it, or as soon as nothing does. */
	public async request(id: string): Promise<string> {
		const item = this.item(id);
		if (!item) return "Esa actualización ya no está en la lista: búscalas de nuevo.";
		if (item.requiresAdmin) return `${item.name}: necesita administrador (ámbito máquina); actualízala desde una terminal elevada o a mano.`;
		if (!isUpdatePending(item)) {
			const detail = item.installed && item.latest ? ` (instalada ${item.installed}, candidata ${item.latest})` : "";
			return `${item.name}: no hay una versión nueva que instalar${detail}.`;
		}
		const plan = planPodaUpdate(item);
		if (!plan) return `${item.name} se actualiza a mano${item.notes.length ? `: ${item.notes.join(" · ")}` : ""}.`;
		if (this.stopped) return "PODA se está cerrando: no empiezo instalaciones.";
		const state = this.states.get(id);
		if (state?.kind === "installing") return `${item.name} ya se está instalando.`;
		if (!this.queue.includes(id)) this.enqueue(id);
		// Asked for by the user: turning automatic mode off does not take it out.
		this.autoQueued.delete(id);
		this.lastRecheck = 0;
		await this.drain();
		const after = this.states.get(id);
		if (!after && this.queue.includes(id)) return `${item.name} queda en cola: se instala cuando termine ${this.busyWith ?? "lo que se está instalando"}.`;
		if (after?.kind === "waiting") return `${item.name} está en uso (${after.users.join(", ")}). La aplico en cuanto lo cierres: lo miro cada ${Math.round(this.recheckMs / 60_000)} min mientras PODA esté abierta.`;
		return `${item.name}: ${podaUpdateStateText(after) || "en cola"}`;
	}

	/** Takes out of the queue what was asked for; an install that started goes on. */
	public cancel(id: string): boolean {
		const index = this.queue.indexOf(id);
		if (index === -1) return false;
		this.queue.splice(index, 1);
		if (this.states.get(id)?.kind === "waiting") this.forget(id);
		this.onChange();
		return true;
	}

	private takeFeed(feed: PodaUpdateFeed): void {
		this.feed = feed;
		this.save();
		this.forgetStale();
	}

	/** A state or a place in the queue belongs to the version it was about: when the list says another one, it starts again. */
	private forgetStale(): void {
		for (const id of new Set([...this.states.keys(), ...this.queue])) {
			const state = this.states.get(id);
			if (state?.kind === "installing") continue;
			const item = this.item(id);
			if (item && item.latest === (this.versions.get(id) ?? null)) continue;
			// What was applied leaves the list; its result stays, so that it can still be said.
			if (!item && state?.kind === "applied") continue;
			this.forget(id);
		}
	}

	private forget(id: string): void {
		this.autoQueued.delete(id);
		this.states.delete(id);
		this.versions.delete(id);
		const index = this.queue.indexOf(id);
		if (index !== -1) this.queue.splice(index, 1);
		this.onChange();
	}

	private async queueCompatible(): Promise<void> {
		try {
			await this.queueCompatibleUnsafe();
		} catch (err) {
			// Called without waiting: a failure here is said, never left to end PODA.
			this.onEvent(`La actualización automática se detuvo en esta pasada: ${shortError(err)}`, "error");
		}
	}

	private async queueCompatibleUnsafe(): Promise<void> {
		for (const listed of this.pending()) {
			if (this.stopped || !this.auto) return;
			// The list may have changed while the previous one was checked.
			const item = this.item(listed.id);
			if (!item || !isPending(item) || item.requiresAdmin) continue;
			// Automatic mode only installs what pins its version: the npm packages. idu-pi checks no other kind.
			if (planPodaUpdate(item)?.kind !== "npm" || this.queue.includes(item.id)) continue;
			const known = this.states.get(item.id);
			if (known && known.kind !== "verdict") continue;
			const version = item.latest;
			const state = known ?? (await this.preview(item.id));
			// Asked again after the wait: the mode, the list or the verdict may have changed meanwhile.
			if (this.stopped || !this.auto) return;
			if (state.kind === "verdict" && state.verdict === "compatible" && this.states.get(item.id) === state && this.versions.get(item.id) === version && this.item(item.id)?.latest === version && !this.queue.includes(item.id)) {
				this.enqueue(item.id);
				this.autoQueued.add(item.id);
			}
		}
		this.lastRecheck = 0;
		await this.drain();
	}

	/** The one pass: started once, and whoever asks while it runs waits for the same one. */
	private drain(): Promise<void> {
		if (this.draining) return this.draining;
		if (this.queue.length === 0 || this.stopped) return Promise.resolve();
		const pass = this.pass().finally(() => {
			if (this.draining === pass) this.draining = null;
			this.busyWith = null;
			this.onChange();
		});
		this.draining = pass;
		return pass;
	}

	/** Installs, one after the other, what nothing uses. The processes are read again before each install. */
	private async pass(): Promise<void> {
		while (this.queue.length > 0 && !this.stopped) {
			this.lastRecheck = this.now();
			let processes: readonly PodaProcess[];
			try {
				processes = await this.port.processes();
				// PODA itself is always running: a list without it was not read, and nothing can be said to be free.
				if (!processes.some((process) => process.pid === this.ownPid)) throw new Error("la lista de procesos no trae ni a PODA");
			} catch (err) {
				for (const id of this.queue) {
					const prev = this.states.get(id);
					const since = prev?.kind === "waiting" && prev.since ? prev.since : new Date(this.now()).toISOString();
					this.setState(id, { kind: "waiting", users: [`no pude ver los procesos (${shortError(err)})`], since });
				}
				return;
			}
			if (this.stopped) return;
			let next: { item: PodaUpdateItem; plan: PodaUpdatePlan } | null = null;
			for (const id of [...this.queue]) {
				const item = this.item(id);
				const plan = item && !item.requiresAdmin ? planPodaUpdate(item) : null;
				// Only the version that was asked for, and never a same or older candidate.
				if (!item || !plan || !isPending(item) || item.latest !== (this.versions.get(id) ?? null)) {
					this.forget(id);
					continue;
				}
				const users = podaUpdateUsers(item, processes, this.ownPid);
				if (users.length > 0) {
					const prev = this.states.get(id);
					const since = prev?.kind === "waiting" && prev.since ? prev.since : new Date(this.now()).toISOString();
					this.setState(id, { kind: "waiting", users: [...new Set(users.map((user) => `${user.name} (${user.pid})`))], since });
					continue;
				}
				next = { item, plan };
				break;
			}
			if (!next) return;
			this.queue.splice(this.queue.indexOf(next.item.id), 1);
			await this.install(next.item, next.plan);
		}
	}

	private async install(listed: PodaUpdateItem, plan: PodaUpdatePlan): Promise<void> {
		const since = new Date(this.now()).toISOString();
		// Out of the queue, it no longer belongs to automatic mode: whatever happens next, a retry is the user's.
		this.autoQueued.delete(listed.id);
		this.busyWith = listed.name;
		this.setState(listed.id, { kind: "installing", since });
		let item = listed;
		if (this.port.installedVersion) {
			// The list may be hours old and another terminal may have updated it since: what counts is what is there now.
			const before = await this.port.installedVersion(listed).catch(() => null);
			if (this.stopped) return;
			// npm always has a command of its own; winget apps only when one is mapped. A command that was there but could not be read is not installed over.
			const unread = before === null && listed.installed !== null && hasOwnCommand(listed);
			if (unread || (before !== null && isNewerThan(before, listed.latest) !== true)) {
				const reason = unread ? "no pude leer qué versión hay instalada ahora; no instalé nada, búscalas de nuevo" : `ahora está en ${before} y la lista era antigua; no instalé nada, búscalas de nuevo`;
				this.setState(listed.id, { kind: "failed", reason });
				return this.onEvent(`${listed.name}: ${reason}.`, "error");
			}
			if (before !== null) item = { ...listed, installed: before };
		}
		this.onEvent(`Instalando ${item.name} ${item.installed ?? "?"} → ${item.latest}…`, "system");
		let result: { ok: boolean; output: string };
		try {
			result = await this.port.run(plan);
		} catch (err) {
			result = { ok: false, output: shortError(err) };
		}
		const summary = result.ok ? "ok" : summarizeErrorOutput(result.output, "el instalador falló");
		this.log({ id: item.id, from: item.installed, to: item.latest, plan, ok: result.ok, auto: this.auto, at: since, result: summary });
		if (!result.ok) {
			// It may have failed half way: what is there now is said, and how to go back.
			const left = this.port.installedVersion ? await this.port.installedVersion(item).catch(() => null) : undefined;
			const rollback = left === undefined || left === item.installed ? null : podaUpdateRollbackCommand(item, plan, item.installed);
			const reason = `${summary}${left === undefined ? "" : left === null ? "; no pude leer qué versión quedó" : left === item.installed ? `; sigue en ${left}` : `; quedó en ${left}`}${rollback ? `; para volver a ${item.installed}: ${rollback}` : ""}`;
			this.setState(item.id, { kind: "failed", reason });
			this.rememberAttempt({ id: item.id, name: item.name, from: item.installed, to: item.latest, result: "failed", reason, at: since, rollback });
			this.onEvent(`No se pudo actualizar ${item.name}: ${podaUpdateStateText(this.states.get(item.id))}`, "error");
			return;
		}
		// Read the real version, invalidate the old report and check the CLI again when it has a local check.
		let feed: PodaUpdateFeed;
		const seq = ++this.feedSeq;
		try {
			feed = await this.port.check();
		} catch (err) {
			const reason = `el instalador terminó bien, pero no pude confirmarlo (${shortError(err)}); búscalas de nuevo`;
			this.setState(item.id, { kind: "failed", reason });
			this.rememberAttempt({ id: item.id, name: item.name, from: item.installed, to: item.latest, result: "failed", reason, at: since, rollback: podaUpdateRollbackCommand(item, plan, item.installed) });
			return this.onEvent(`${item.name}: el instalador terminó bien, pero no pude volver a leer la lista para confirmarlo.`, "error");
		}
		// A read that started later was already taken: that one is the newer truth, and the result is judged on it.
		if (seq >= this.takenSeq) {
			this.takenSeq = seq;
			this.feed = feed;
		}
		const current = (this.feed ?? feed).items;
		const fresh = current.find((candidate) => candidate.id === item.id);
		let actual: string | null | undefined;
		let versionKnown = false;
		if (this.port.installedVersion && hasOwnCommand(item)) {
			try {
				actual = await this.port.installedVersion(item);
				versionKnown = true;
			} catch {
				actual = null;
				versionKnown = true;
			}
		}
		if (!versionKnown) {
			// A winget app with no command of its own is read from the list just fetched; never assume the wanted version.
			actual = fresh ? fresh.installed : null;
		}
		const rollback = podaUpdateRollbackCommand(item, plan, item.installed);
		if (actual === null || actual === undefined) {
			const reason = `el instalador terminó bien, pero no pude leer la versión instalada; búscalas de nuevo`;
			this.setState(item.id, { kind: "failed", reason });
			this.rememberAttempt({ id: item.id, name: item.name, from: item.installed, to: item.latest, result: "failed", reason, at: since, rollback });
			return this.onEvent(`${item.name}: el instalador terminó bien, pero no pude leer la versión que quedó instalada.`, "error");
		}
		const order = item.installed ? compareVersions(actual, item.installed) : 1;
		const wanted = item.latest ? compareVersions(actual, item.latest) : 0;
		const isNew = order !== null && order > 0 && wanted !== null && wanted >= 0;
		if (!isNew) {
			const reason = `el instalador terminó bien, pero sigue en ${actual}`;
			this.setState(item.id, { kind: "failed", reason });
			this.rememberAttempt({ id: item.id, name: item.name, from: item.installed, to: item.latest, result: "failed", reason, at: since, rollback });
			if (this.feed) this.takeFeed(this.feed);
			return this.onEvent(`${item.name}: ${reason}.`, "error");
		}
		let capability: PodaInstalledCapability | null | undefined;
		let checkError: string | null = null;
		if (this.port.recheckCapability) {
			try {
				capability = await this.port.recheckCapability(item);
			} catch (err) {
				checkError = shortError(err);
			}
		}
		let failure = "";
		if (checkError) failure = `subió a ${actual}, pero no pude comprobarla: ${checkError}`;
		else if (capability && capability.state !== "works") {
			failure = `subió a ${actual}, pero ${capability.state === "not-operational" ? "la comprobación falló" : "la comprobación quedó sin validar"}: ${sanitizeCliReason(capability.reason)}`;
		}
		if (failure) {
			const reason = `${failure}${rollback ? `; para volver a ${item.installed ?? "?"}: ${rollback}` : ""}`;
			this.setState(item.id, { kind: "failed", reason });
			this.rememberAttempt({ id: item.id, name: item.name, from: item.installed, to: item.latest, result: "failed", reason, at: since, rollback });
			if (this.feed) this.takeFeed(this.feed);
			return this.onEvent(`${item.name}: ${reason}.`, "error");
		}
		// The state is set before the list is taken: an install in progress is the only state that the list does not clear.
		this.setState(item.id, { kind: "applied", version: actual });
		this.rememberAttempt({ id: item.id, name: item.name, from: item.installed, to: item.latest, result: "applied", reason: capability?.state === "works" ? "aplicada y comprobada" : "aplicada", at: since, rollback });
		if (this.feed) this.takeFeed(this.feed);
		const back = rollback ? ` Para volver a ${item.installed ?? "?"}: ${rollback}` : "";
		this.onEvent(`${item.name} quedó en ${actual}.${back}`, "system");
	}

	private rememberAttempt(attempt: PodaUpdateAttempt): void {
		this.attempts = [...this.attempts.slice(-49), cleanAttempt(attempt)];
		this.save();
	}

	private enqueue(id: string): void {
		this.queue.push(id);
		this.versions.set(id, this.item(id)?.latest ?? null);
	}

	private setState(id: string, state: PodaUpdateState, version?: string | null): void {
		this.states.set(id, state);
		if (version !== undefined) this.versions.set(id, version);
		else if (!this.versions.has(id)) this.versions.set(id, this.item(id)?.latest ?? null);
		this.onChange();
	}

	private save(): void {
		try {
			this.port.save({ feed: this.feed, auto: this.auto, attempts: this.attempts });
		} catch {
			// The list is still in memory; it is only not kept for the next start.
		}
	}

	private log(entry: Record<string, unknown>): void {
		try {
			this.port.log(entry);
		} catch {
			// The result is still said on screen.
		}
	}
}

// ── the real port ───────────────────────────────────────────────────────────

function capture(command: string, args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	return new Promise((done) => {
		execFile(command, [...args], { encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, IDU_WORKER: undefined } }, (error, stdout, stderr) =>
			done({ ok: !error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
		);
	});
}

/** The installed idu-pi, never this checkout: what updates the machine is the tool the user installed. */
async function idupi(args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	const resolved = unwrapCmdExecutable("idu-pi", [...args]);
	return capture(resolved.command, resolved.args);
}

function parseJsonOutput(text: string): Record<string, unknown> {
	const start = text.indexOf("{");
	if (start === -1) throw new Error("idu-pi no devolvió JSON");
	return JSON.parse(text.slice(start)) as Record<string, unknown>;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);

/** The list comes from another process: each field is taken only with the type it must have. */
export function podaUpdateItems(value: unknown): PodaUpdateItem[] {
	if (!Array.isArray(value)) throw new Error("idu-pi no devolvió una lista de actualizaciones");
	return value.flatMap((entry): PodaUpdateItem[] => {
		if (!entry || typeof entry !== "object") return [];
		const row = entry as Record<string, unknown>;
		const id = text(row.id);
		const name = text(row.name);
		if (!id || !name || !ITEM_ID.test(id)) return [];
		const update = Array.isArray(row.update) && row.update.every((part) => typeof part === "string") ? (row.update as string[]) : null;
		const rawCapability = row.capability && typeof row.capability === "object" ? (row.capability as Record<string, unknown>) : null;
		const capabilityState =
			rawCapability?.state === "works" || rawCapability?.state === "not-operational" || rawCapability?.state === "not-checked" ? rawCapability.state : null;
		const capability: PodaInstalledCapability | undefined = capabilityState
			? {
					state: capabilityState,
					reason: sanitizeCliReason(text(rawCapability?.reason) ?? ""),
					...(typeof rawCapability?.version === "string" || rawCapability?.version === null ? { version: text(rawCapability.version) } : {}),
					...(typeof rawCapability?.at === "string" || rawCapability?.at === null ? { at: text(rawCapability.at) } : {}),
					...(rawCapability?.doubtful === true ? { doubtful: true } : {}),
				}
			: undefined;
		return [
			{
				id,
				name,
				kind: text(row.kind) ?? "?",
				source: text(row.source) ?? "?",
				installed: text(row.installed),
				latest: text(row.latest),
				updateAvailable: typeof row.updateAvailable === "boolean" ? row.updateAvailable : null,
				usedBy: texts(row.usedBy),
				update,
				status: text(row.status) ?? "ok",
				notesUrl: text(row.notesUrl),
				notes: texts(row.notes),
				...(capability ? { capability } : {}),
				...(row.requiresAdmin === true ? { requiresAdmin: true } : {}),
			},
		];
	});
}

const PROCESS_SCRIPT = "$ErrorActionPreference='SilentlyContinue'; @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; name = [string]$_.Name; exePath = [string]$_.ExecutablePath; commandLine = [string]$_.CommandLine } }) | ConvertTo-Json -Compress | " + ASCII_JSON;

export function parsePodaProcesses(text: string): PodaProcess[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	const parsed = JSON.parse(trimmed) as unknown;
	const rows = Array.isArray(parsed) ? parsed : [parsed];
	return rows
		.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
		.map((row) => ({ pid: Number(row.pid), name: String(row.name ?? ""), exePath: String(row.exePath ?? ""), commandLine: String(row.commandLine ?? "") }))
		.filter((row) => Number.isInteger(row.pid) && row.pid > 0);
}

const WINGET_COMMANDS: readonly (readonly [string, string])[] = [
	["git.git", "git"],
	["github.cli", "gh"],
	["openjs.nodejs", "node"],
	["python.python", "python"],
	// anthropic.claude is the desktop app, not Claude Code: only the CLI package owns the `claude` command.
	["anthropic.claudecode", "claude"],
	["google.antigravity", "agy"],
];

function commandForItem(item: PodaUpdateItem): string | null {
	if (item.id.startsWith("family:")) return item.name;
	if (item.id.startsWith("winget:")) {
		const id = item.id.slice("winget:".length).toLowerCase();
		return WINGET_COMMANDS.find(([prefix]) => id.startsWith(prefix))?.[1] ?? null;
	}
	return null;
}

/** Whether this item's version can be read from a command it owns, as npm packages always can. */
const hasOwnCommand = (item: PodaUpdateItem): boolean => item.id.startsWith("npm:") || commandForItem(item) !== null;

/** The npm beside this Node: the one that installs, whatever other npm the PATH finds first. On Windows npm is a .cmd, and its JavaScript needs no shell. */
function installerNpm(): string {
	const beside = [["node_modules"], ["..", "lib", "node_modules"]].map((folder) => join(dirname(process.execPath), ...folder, "npm", "bin", "npm-cli.js"));
	return beside.find((path) => existsSync(path)) ?? beside[0]!;
}

/** The version a program says of itself, or null when its lines name more than one: a notice of a new version is not the installed one. */
export function spokenVersion(output: string): string | null {
	const said = new Set<string>();
	for (const line of output.split(/\r?\n/)) {
		// Every version on a line counts: a notice naming another version must not be taken for the installed one.
		for (const match of line.matchAll(/v?(\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/gi)) said.add(match[1]!);
	}
	return said.size === 1 ? [...said][0]! : null;
}

/**
 * The version there is now. Of a package of npm, the one in the folder where the installer would write: the program of the PATH may be
 * another copy, and an older one there would let a newer package be replaced. Of the rest, what its program says. `run` only for the tests.
 */
export async function installedVersionOf(item: PodaUpdateItem, run: typeof capture = capture): Promise<string | null> {
	try {
		if (item.id.startsWith("npm:")) {
			const root = await run(process.execPath, [installerNpm(), "root", "-g"]);
			const folder = root.stdout.trim();
			if (!root.ok || !isAbsolute(folder)) return null;
			const found = JSON.parse(readFileSync(join(folder, ...item.name.split("/"), "package.json"), "utf8")) as { version?: unknown };
			return typeof found.version === "string" ? parseVersion(found.version) : null;
		}
		const command = commandForItem(item);
		if (!command) return null;
		const resolved = unwrapCmdExecutable(command, ["--version"]);
		const result = await run(resolved.command, resolved.args);
		// One that fails may name the version of anything else.
		return result.ok ? (spokenVersion(result.stdout) ?? (result.stdout.trim() ? null : spokenVersion(result.stderr))) : null;
	} catch {
		return null;
	}
}

async function recheckItemCapability(item: PodaUpdateItem): Promise<PodaInstalledCapability | null> {
	const contract = contractForPackage(item.name);
	const harness = contract?.cases[0];
	if (!harness || !localCheckSupported(harness)) return null;
	invalidateCapabilityReport(harness);
	const report = await checkCliCapabilities(harness);
	saveCapabilityReport(report);
	const capability = installedCapabilityFrom({ [report.harness]: report }, report.harness, report.version, { cliBinarySha256: report.sha, cliVersion: report.version });
	return {
		state: capability.state,
		reason: capability.reason,
		...(capability.version !== undefined ? { version: capability.version } : {}),
		...(capability.at !== undefined ? { at: capability.at } : {}),
		...(capability.doubtful ? { doubtful: true } : {}),
	};
}

/** `ask` only for the tests: what the installed idu-pi answers. */
export function idupiUpdatesPort(root = join(getIduHome(), "runtime", "poda-terminal"), ask: typeof idupi = idupi): PodaUpdatesPort {
	const statePath = join(root, "updates.json");
	return {
		check: async () => {
			// Without --all, what is current is hidden: an app that was just updated would be missing, and its version unknown.
			const result = await ask(["updates", "--all", "--json"]);
			if (!result.ok && !result.stdout.trim()) throw new Error(sanitizeCliReason(result.stderr.trim().slice(-300)) || "idu-pi updates falló");
			const parsed = parseJsonOutput(result.stdout);
			return { items: podaUpdateItems(parsed.items), tracked: typeof parsed.tracked === "number" ? parsed.tracked : 0, checkedAt: new Date().toISOString() };
		},
		installedVersion: (item) => installedVersionOf(item),
		recheckCapability: recheckItemCapability,
		notes: async (id) => {
			if (!ITEM_ID.test(id)) throw new Error("id no válido");
			const result = await idupi(["updates", "--notes", id, "--json"]);
			const parsed = parseJsonOutput(result.stdout);
			const notes = parsed.notes && typeof parsed.notes === "object" ? (parsed.notes as { text?: unknown; url?: unknown }) : {};
			return [typeof notes.text === "string" ? notes.text : "", typeof notes.url === "string" ? `\n${notes.url}` : ""].join("").trim();
		},
		preview: async (id) => {
			if (!ITEM_ID.test(id)) throw new Error("id no válido");
			const result = await idupi(["updates", "--preview", id, "--json"]);
			const preview = parseJsonOutput(result.stdout).preview as { verdict?: unknown; reason?: unknown; to?: unknown } | undefined;
			const verdict = preview?.verdict === "compatible" || preview?.verdict === "review" ? preview.verdict : "unchecked";
			return { verdict, reason: typeof preview?.reason === "string" ? sanitizeCliReason(preview.reason) : "", to: typeof preview?.to === "string" ? preview.to : null };
		},
		processes: async () => {
			if (process.platform === "win32") {
				const result = await capture("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PROCESS_SCRIPT]);
				if (!result.ok) throw new Error(result.stderr.trim().slice(-200) || "powershell falló");
				const found = parsePodaProcesses(result.stdout);
				if (found.length === 0) throw new Error("powershell no devolvió procesos");
				return found;
			}
			const result = await capture("ps", ["-eo", "pid=,comm=,args="]);
			if (!result.ok) throw new Error("ps falló");
			return result.stdout
				.split(/\r?\n/)
				.map((line) => /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line))
				.filter((match): match is RegExpExecArray => match !== null)
				.map((match) => ({ pid: Number(match[1]), name: match[2]!, exePath: match[3]!.split(/\s+/)[0] ?? "", commandLine: match[3]! }));
		},
		run: async (plan) => {
			if (plan.kind === "npm") {
				const npmCli = installerNpm();
				if (!existsSync(npmCli)) return { ok: false, output: `no encontré npm junto a Node (${npmCli})` };
				const result = await capture(process.execPath, [npmCli, ...plan.args]);
				return { ok: result.ok, output: `${result.stdout}\n${result.stderr}` };
			}
			if (plan.kind === "winget") {
				const result = await capture("winget", plan.args);
				return { ok: result.ok, output: `${result.stdout}\n${result.stderr}` };
			}
			const result = await idupi(["update", plan.flag, "--json"]);
			let ok = result.ok;
			try {
				const steps = parseJsonOutput(result.stdout).steps;
				if (Array.isArray(steps)) ok = ok && steps.every((step) => (step as { status?: unknown }).status !== "failed");
			} catch {
				ok = false;
			}
			return { ok, output: `${result.stdout}\n${result.stderr}` };
		},
		load: () => {
			try {
				const saved = JSON.parse(readFileSync(statePath, "utf8")) as { feed?: unknown; auto?: unknown; attempts?: unknown };
				const feed = saved.feed && typeof saved.feed === "object" ? (saved.feed as PodaUpdateFeed) : null;
				const attempts = Array.isArray(saved.attempts)
					? saved.attempts
							.filter((entry): entry is PodaUpdateAttempt => !!entry && typeof entry === "object" && typeof (entry as PodaUpdateAttempt).id === "string")
							.map((entry) => cleanAttempt(entry))
					: [];
				return {
					feed: feed && Array.isArray(feed.items) && typeof feed.checkedAt === "string" ? { ...feed, items: podaUpdateItems(feed.items) } : null,
					auto: saved.auto === true,
					attempts,
				};
			} catch {
				return { feed: null, auto: false, attempts: [] };
			}
		},
		save: (state) => {
			mkdirSync(root, { recursive: true });
			const temp = `${statePath}.${process.pid}.tmp`;
			const clean = sanitizeEntry(
				redactSecretsDeep({
					feed: state.feed ? { ...state.feed, items: podaUpdateItems(state.feed.items) } : null,
					auto: state.auto,
					attempts: (state.attempts ?? []).map(cleanAttempt),
				}),
			);
			writeFileSync(temp, `${JSON.stringify(clean, null, 2)}\n`, "utf8");
			renameSync(temp, statePath);
		},
		log: (entry) => {
			mkdirSync(root, { recursive: true });
			appendFileSync(join(root, "updates-log.jsonl"), `${JSON.stringify(sanitizeEntry(redactSecretsDeep(entry)))}\n`, "utf8");
		},
	};
}
