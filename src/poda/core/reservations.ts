/**
 * PODA Core — which run a run may go on with, and who gets it.
 *
 * A run has at most one successor for ever, written down in a file `<id>.next` beside its journal. It is published whole and without
 * overwriting: a temporary file is written, flushed to disk and linked to its final name; the link fails when somebody got there first.
 * Whoever will make the requests publishes it, never the one that only asks for it. A run that was cut is followed only when its
 * process is known to be gone and the journal can be read whole; what cannot be known is refused and said. `taken` in the successor's
 * journal says it already has everything the earlier one had.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { parseStart, processStartSync, sameStart, startText, type ProcessStart } from "../../process-start.js";
import { readJournalWhole, RUN_ID, type EarlierRun } from "./journal.js";

/** Only `ESRCH` is dead. Any other doubt is unknown, never dead. */
export type ProcessState = "alive" | "dead" | "unknown";

export function coreProcessState(pid: number): ProcessState {
	if (!Number.isInteger(pid) || pid <= 0) return "unknown";
	try {
		process.kill(pid, 0);
		return "alive";
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return "dead";
		if (code === "EPERM") return "alive";
		return "unknown";
	}
}

export interface ReservationProbe {
	readonly state?: (pid: number) => ProcessState;
	readonly alive?: (pid: number) => boolean;
	readonly startOf?: (pid: number) => ProcessStart | null;
}

export type ClaimRefusal =
	| { readonly refusal: "running" }
	| { readonly refusal: "consumed"; readonly next: string }
	| { readonly refusal: "unknown"; readonly why: string }
	| { readonly refusal: "mismatch" }
	| { readonly refusal: "finished" }
	| { readonly refusal: "half" };

export type FollowClaim = { readonly ok: true; readonly earlier: EarlierRun } | ({ readonly ok: false } & ClaimRefusal);
export type PublishResult = { readonly ok: true } | ({ readonly ok: false } & Exclude<ClaimRefusal, { readonly refusal: "mismatch" | "finished" | "half" }>);

const DEFAULT_PROBE: Required<Pick<ReservationProbe, "state" | "startOf">> = {
	state: coreProcessState,
	startOf: (pid) => {
		try {
			return processStartSync(pid);
		} catch {
			return null;
		}
	},
};
let ownStart: ProcessStart | null | undefined;

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 24);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** In the same folder as the journals: `<id>.next`. Another id is hashed so that it can never leave the folder. */
export const successorPath = (dir: string, runId: string): string => join(dir, `${RUN_ID.test(runId) ? runId : `x-${hashOf(runId)}`}.next`);

/** The pid and start time of this process, to put in the header of what it runs. Read once, and a null is never kept: it is asked again. */
export function ownProcess(lookup: (pid: number) => ProcessStart | null = DEFAULT_PROBE.startOf): { readonly pid: number; readonly start: string | null } {
	if (lookup !== DEFAULT_PROBE.startOf) {
		const found = lookup(process.pid);
		return { pid: process.pid, start: found === null ? null : startText(found) };
	}
	if (ownStart === undefined || ownStart === null) {
		const found = lookup(process.pid);
		if (found !== null) ownStart = found;
		if (found === null) return { pid: process.pid, start: null };
	}
	const known = ownStart;
	if (known === undefined || known === null) return { pid: process.pid, start: null };
	return { pid: process.pid, start: startText(known) };
}

type Successor = { readonly kind: "none" } | { readonly kind: "next"; readonly next: string } | { readonly kind: "unknown"; readonly why: string };

/** Reads the published successor. A file that cannot be read is unknown, never absent. */
export function readSuccessor(dir: string, runId: string): Successor {
	const path = successorPath(dir, runId);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
		return { kind: "unknown", why: "el enlace de la continuación no se puede leer" };
	}
	const text = raw.trim();
	let next: unknown = text;
	if (text.startsWith("{")) {
		try {
			const value = JSON.parse(text) as unknown;
			next = isRecord(value) ? value.next : undefined;
		} catch {
			return { kind: "unknown", why: "el enlace de la continuación no se puede leer" };
		}
	}
	if (typeof next !== "string" || !RUN_ID.test(next)) return { kind: "unknown", why: "el enlace de la continuación no dice una ejecución válida" };
	return { kind: "next", next };
}

/** The last run named by the published chain that starts at `runId`, or why it cannot be known. */
function endOfChain(dir: string, runId: string): { readonly kind: "none" } | { readonly kind: "consumed"; readonly next: string } | { readonly kind: "unknown"; readonly why: string } {
	const seen = new Set([runId]);
	let last = runId;
	let has = false;
	for (;;) {
		const one = readSuccessor(dir, last);
		if (one.kind === "none") return has ? { kind: "consumed", next: last } : { kind: "none" };
		if (one.kind === "unknown") return { kind: "unknown", why: one.why };
		if (seen.has(one.next)) return { kind: "unknown", why: "la cadena de continuaciones tiene un ciclo" };
		seen.add(one.next);
		last = one.next;
		has = true;
	}
}

/** The header and journal of one run, with what the follow rules need to know of it. */
export interface AdmitInput {
	readonly runId: string;
	readonly dir: string;
	readonly revision: string;
	readonly task: string;
	readonly workingDir: string;
	readonly conversation: string | null;
	readonly probe?: Partial<ReservationProbe>;
}

function ownerState(pid: number, start: string, probe: ReservationProbe): ProcessState {
	// Without a start time the record is not an identity, so even ESRCH does not prove it was that process which died.
	if (parseStart(start) === null) return "unknown";
	const state = probe.state ? probe.state(pid) : probe.alive ? (probe.alive(pid) ? "alive" : "dead") : coreProcessState(pid);
	if (state === "dead") return "dead";
	if (state !== "alive") return state;
	const recorded = parseStart(start);
	const actual = (probe.startOf ?? DEFAULT_PROBE.startOf)(pid);
	if (recorded === null || actual === null) return "unknown";
	let same: boolean | null;
	try {
		same = sameStart(recorded, actual);
	} catch {
		return "unknown";
	}
	return same === true ? "alive" : same === false ? "dead" : "unknown";
}

function sameRun(run: EarlierRun, input: AdmitInput): boolean {
	return run.revision === input.revision && run.task === input.task && run.workingDir === input.workingDir && input.conversation !== null && run.conversation === input.conversation;
}

/** The never-released `A.lock` reservation format of an early build: it is refused with its reason, never followed. */
function legacyLock(dir: string, runId: string): string | null {
	const path = join(dir, `${runId}.lock`);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		return "no se puede leer la reserva antigua de esta ejecución";
	}
	// Even a damaged or empty one was written by a format that was never released.
	if (raw.length >= 0) return "este diario usa el formato antiguo de reserva (A.lock), que nunca se publicó y no se puede seguir";
	return null;
}

/**
 * Whether a run may be followed, and what it had, as its journal tells it.
 *
 * A journal that cannot be read whole, a link that cannot be read, or a run whose process cannot be told apart is refused. A run without
 * `taken` that says it continues another one is valid only when the earlier one's published successor is this very run.
 */
export function admitFollow(input: AdmitInput, seen: ReadonlySet<string> = new Set()): FollowClaim {
	return admit(input, seen, null);
}

/** `through`: the run that is already known to be the published successor of this one, on the way down a half continuation. */
function admit(input: AdmitInput, seen: ReadonlySet<string>, through: string | null): FollowClaim {
	if (!RUN_ID.test(input.runId) || seen.has(input.runId)) return { ok: false, refusal: "mismatch" };
	const probe: ReservationProbe = { ...DEFAULT_PROBE, ...input.probe };
	const check = (): { ok: true; run: EarlierRun; half: boolean } | { ok: false } & ClaimRefusal => {
		const old = legacyLock(input.dir, input.runId);
		if (old !== null) return { ok: false, refusal: "unknown", why: old };
		const whole = readJournalWhole(input.runId, input.dir);
		if (whole.state === "missing") return { ok: false, refusal: "mismatch" };
		if (whole.state === "unreadable") return { ok: false, refusal: "unknown", why: whole.why ?? "su diario no se puede leer entero" };
		const run = whole.run;
		if (!sameRun(run, input)) return { ok: false, refusal: "mismatch" };
		const nextOfRun = endOfChain(input.dir, input.runId);
		if (nextOfRun.kind === "unknown") return { ok: false, refusal: "unknown", why: nextOfRun.why };
		if (nextOfRun.kind === "consumed") {
			if (through === null) return { ok: false, refusal: "consumed", next: nextOfRun.next };
			// Going down a half continuation: the earlier one's immediate published successor has to be the one that names it.
			const immediate = readSuccessor(input.dir, input.runId);
			if (immediate.kind === "unknown") return { ok: false, refusal: "unknown", why: immediate.why };
			if (immediate.kind !== "next" || immediate.next !== through) return { ok: false, refusal: "consumed", next: nextOfRun.next };
		}
		if (run.finished) return { ok: false, refusal: "finished" };
		const half = run.resumes !== null && !run.hasTaken;
		if (half) {
			const link = readSuccessor(input.dir, run.resumes);
			if (link.kind === "unknown") return { ok: false, refusal: "unknown", why: link.why };
			if (link.kind !== "next" || link.next !== input.runId) return { ok: false, refusal: "half" };
		}
		// A run that already said it ended has no process to be alive. Without that, its pid and start have to say it is gone.
		if (!run.ended) {
			if (run.pid === null || run.start === null) return { ok: false, refusal: "unknown", why: "su diario no dice qué proceso la hizo y cuándo empezó" };
			const state = ownerState(run.pid, run.start, probe);
			if (state === "alive") return { ok: false, refusal: "running" };
			if (state === "unknown") return { ok: false, refusal: "unknown", why: "no puedo saber si su proceso sigue siendo el mismo" };
		}
		return { ok: true, run, half };
	};
	const first = check();
	if (!first.ok) return first;
	let chosen = first;
	// Without `ended`, read again after confirming the process is gone: it may have written more before dying.
	if (!first.run.ended) {
		const second = check();
		if (!second.ok) return second;
		chosen = second;
	}
	if (chosen.half) {
		// Only the second reading decides whether this is a half continuation to go down from.
		const source = admit({ ...input, runId: chosen.run.resumes! }, new Set([...seen, input.runId]), input.runId);
		return source;
	}
	return { ok: true, earlier: chosen.run };
}

function writeAll(fd: number, text: string): void {
	const bytes = Buffer.from(text);
	let done = 0;
	while (done < bytes.length) {
		let n: number;
		try {
			n = writeSync(fd, bytes, done, bytes.length - done);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "EINTR") continue;
			throw err;
		}
		if (!(n > 0)) throw new Error("no se pudo escribir la continuación entera");
		done += n;
	}
}

const ABANDONED = ".abandoned";
const markerPath = (dir: string, temp: string): string => join(dir, ABANDONED, `${basename(temp)}.json`);

/** Removes only temporaries that have a record saying they were abandoned, never anything else in the folder. */
export function collectAbandonedTemps(dir: string, probe: Partial<ReservationProbe> = {}): void {
	const folder = join(dir, ABANDONED);
	let names: string[];
	try {
		names = readdirSync(folder);
	} catch {
		return;
	}
	const effective: ReservationProbe = { ...DEFAULT_PROBE, ...probe };
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const path = join(folder, name);
		let value: unknown;
		try {
			value = JSON.parse(readFileSync(path, "utf8")) as unknown;
		} catch {
			continue;
		}
		if (!isRecord(value) || typeof value.temp !== "string" || typeof value.pid !== "number" || !(value.start === null || typeof value.start === "string")) continue;
		const temp = value.temp;
		if (temp !== basename(temp) || !temp.startsWith(".") || !temp.endsWith(".next.tmp") || temp.includes("/") || temp.includes("\\")) continue;
		const state = typeof value.start === "string" ? ownerState(value.pid, value.start, effective) : effective.state ? effective.state(value.pid) : coreProcessState(value.pid);
		if (state !== "dead") continue;
		let gone = false;
		try {
			unlinkSync(join(dir, temp));
			gone = true;
		} catch (err) {
			// The temp is gone only when the system says ENOENT; any other failure keeps its marker for later.
			if ((err as NodeJS.ErrnoException).code === "ENOENT") gone = true;
		}
		if (!gone) continue;
		try {
			unlinkSync(path);
		} catch {
			// Already gone.
		}
	}
}

/**
 * Publishes `from -> to` whole and without overwriting: temporary file, fsync, link. `EEXIST` means another one got there first.
 * Anything else that fails says why and publishes nothing.
 */
export function publishSuccessor(dir: string, fromId: string, toId: string, identity?: { readonly pid: number; readonly start: string | null }): PublishResult {
	if (!RUN_ID.test(fromId) || !RUN_ID.test(toId)) return { ok: false, refusal: "unknown", why: "no se pudo publicar la continuación" };
	const target = successorPath(dir, fromId);
	const temp = join(dir, `.${fromId}.${process.pid}.${randomUUID()}.next.tmp`);
	const marker = markerPath(dir, temp);
	let fd: number | undefined;
	let markerWritten = false;
	try {
		const own = identity ?? ownProcess();
		if (own.start === null) return { ok: false, refusal: "unknown", why: "no pude identificar este proceso, así que no publiqué la continuación" };
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		collectAbandonedTemps(dir);
		// The marker is written and synced before the temporary exists; without it the temporary is never created.
		try {
			mkdirSync(join(dir, ABANDONED), { recursive: true, mode: 0o700 });
			const fdMarker = openSync(marker, "wx", 0o600);
			try {
				writeAll(fdMarker, JSON.stringify({ temp: basename(temp), pid: own.pid, start: own.start }));
				fsyncSync(fdMarker);
			} finally {
				closeSync(fdMarker);
			}
			markerWritten = true;
		} catch {
			return { ok: false, refusal: "unknown", why: "no se pudo dejar la marca del temporal, así que no se creó la continuación" };
		}
		fd = openSync(temp, "wx", 0o600);
		writeAll(fd, `${toId}\n`);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		try {
			linkSync(temp, target);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "EEXIST") {
				const chain = endOfChain(dir, fromId);
				if (chain.kind === "consumed") return { ok: false, refusal: "consumed", next: chain.next };
				if (chain.kind === "unknown") return { ok: false, refusal: "unknown", why: chain.why };
				return { ok: false, refusal: "unknown", why: "la continuación se publicó a la vez y no se pudo leer" };
			}
			return { ok: false, refusal: "unknown", why: "no se pudo publicar la continuación (el disco no dejó crear el enlace)" };
		}
		return { ok: true };
	} catch (err) {
		return { ok: false, refusal: "unknown", why: `no se pudo publicar la continuación (${err instanceof Error ? err.message.slice(0, 120) : "error del disco"})` };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Already closed.
			}
		}
		// The marker stays until the temporary is confirmed gone or ENOENT.
		let tempGone = false;
		try {
			unlinkSync(temp);
			tempGone = true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") tempGone = true;
		}
		if (tempGone && markerWritten) {
			try {
				unlinkSync(marker);
			} catch {
				// Already gone.
			}
		}
	}
}
