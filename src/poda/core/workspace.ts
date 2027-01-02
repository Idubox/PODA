/**
 * PODA Core — the only two things its reader can do: look for a text in the project and read lines of a file of it.
 *
 * A path is checked as it is written, as it is on disk and once more on the very file that was opened: between looking and opening it, it
 * may have become another one. What is read comes from that open file. Links are not followed, also when they would stay inside.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { redactSecretsInText } from "../../security-scan.js";
import { KEY_FILE } from "../terminal/manos.js";
import { PRIVATE_FILE } from "../terminal/task-sources.js";
import type { CoreEvidence } from "./contract.js";

export const MAX_READ_LINES = 400;
const MAX_READ_CHARS = 40_000;
const MAX_FILE_BYTES = 2_000_000;
const MAX_MATCHES = 60;
const MAX_MATCH_CHARS = 240;
const MAX_SEARCHED_FILES = 6_000;
const MAX_SEARCH_MS = 15_000;
/** Folders of others or made by a program: looking there hides what is of the project. */
const SKIPPED = new Set(["node_modules", "dist", "build", "out", "coverage", "target", "vendor"]);
/** Names that Windows takes for a device wherever they are. */
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
/** Beside the ones that are private for all of PODA: here nobody named them. */
const ENV_FILE = /\.env$|^env(?:\.\w+)?$/i;

export class NotAllowed extends Error {}

export interface WorkspaceDeps {
	readonly root: string;
	/** Scopes that the user took away, as the task has them now; null when it cannot be read. */
	readonly withdrawn: () => readonly string[] | null;
	/** Why a file, by its path in the project, is not for whoever will see it. */
	readonly refuses?: (path: string) => string | null;
	/** Takes out of a text what must not be seen. By default, what looks like a secret. */
	readonly hide?: (text: string) => string;
	/** Called between looking at a path and opening it. For tests. */
	readonly beforeOpen?: () => void;
}
export interface Reading {
	readonly text: string;
	readonly evidence: readonly CoreEvidence[];
	/** In a line, for the record. */
	readonly note: string;
	/** What a search did not look at, already escaped and bounded, or absent when it saw everything. */
	readonly incomplete?: string;
}

/** Text from the project or the model shown inside a PODA line: no bracket, control or Unicode/bidi separator can imitate a warning. */
export function boundedText(text: string, max = 240): string {
	let out = "";
	for (const ch of text) {
		const code = ch.codePointAt(0)!;
		let piece: string;
		if (ch === "[") piece = "(";
		else if (ch === "]") piece = ")";
		else if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x200b || code === 0x200c || code === 0x200d || code === 0x200e || code === 0x200f || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff) piece = `\\u${code.toString(16).padStart(4, "0")}`;
		else piece = ch;
		if (out.length + piece.length > max) return max <= 1 ? "…".slice(0, max) : `${out.slice(0, max - 1)}…`;
		out += piece;
	}
	return out;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const folded = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);
const slashes = (path: string): string => path.replaceAll("\\", "/");
const pathKey = (path: string): string => folded(slashes(path)).replace(/\/+$/, "");

/** Where a path leads, also when its last part is gone: a short name or a link among its folders is followed. */
function resolvedPath(path: string): string {
	let at = path;
	const rest: string[] = [];
	for (let depth = 0; depth < 1024; depth++) {
		try {
			const real = realpathSync.native(at);
			return rest.length === 0 ? real : join(real, ...rest);
		} catch {
			const parent = dirname(at);
			if (parent === at) return path;
			rest.unshift(basename(at));
			at = parent;
		}
	}
	return path;
}

/** Whether a path is the folder or lies inside it, by the names as written. */
function sameOrInside(folder: string, path: string): boolean {
	const outer = pathKey(folder);
	const inner = pathKey(path);
	return inner === outer || inner.startsWith(outer === "" ? "/" : `${outer}/`);
}

/** Why a name inside the project is not shown, or null. */
function hiddenName(name: string): string | null {
	if (name.startsWith(".") && name !== ".github") return "es una carpeta o un archivo oculto";
	if (KEY_FILE.test(name) || PRIVATE_FILE.test(name) || ENV_FILE.test(name)) return "puede guardar claves o datos privados";
	return null;
}

const HIDDEN_LINE = "[línea oculta: es de una clave]";
/** What a block of a key is made of: its fields, base64 or nothing. */
const KEY_LINE = /^\s*(?:[\w-]+: .*|[A-Za-z0-9+/=]*)\s*$/;

/** Hidden over the whole file, since a piece of a key without its header is not known as one; each line stays with its number. */
function safeLines(whole: readonly string[], hide: (text: string) => string): readonly string[] {
	// Any block of a private key, also one of PGP, encrypted or whose end is missing.
	let inKey = false;
	const lines = whole.map((line) => {
		if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY/.test(line)) return (inKey = !/-----END /.test(line)), HIDDEN_LINE;
		if (!inKey) return line;
		if (/-----END /.test(line)) return (inKey = false), HIDDEN_LINE;
		inKey = KEY_LINE.test(line);
		return inKey ? HIDDEN_LINE : line;
	});
	const clean = hide(lines.join("\n")).split("\n");
	if (clean.length === lines.length) return clean;
	// A key of several lines became one: only the lines that are still there as they were are shown.
	const kept = new Set(clean);
	return lines.map((line) => (kept.has(line) ? line : HIDDEN_LINE));
}

export function pathParts(written: unknown): string[] {
	if (typeof written !== "string" || written.trim() === "" || written.length > 500 || /[\x00-\x1f\x7f]/.test(written)) throw new NotAllowed("la ruta no es válida");
	// Also a drive, a share, a device and the hidden stream of a file.
	if (isAbsolute(written) || /^[\\/]/.test(written) || written.includes(":")) throw new NotAllowed("solo se admiten rutas relativas al proyecto");
	const parts = written.split(/[\\/]+/).filter((part) => part !== "" && part !== ".");
	for (const part of parts) {
		if (part === "..") throw new NotAllowed("la ruta sale del proyecto");
		// Windows drops them and opens another name than the one that was checked.
		if (/[. ]$/.test(part) || DEVICE.test(part)) throw new NotAllowed("ese nombre no es el de un archivo normal");
		const hidden = hiddenName(part);
		if (hidden) throw new NotAllowed(`no se lee: ${hidden}`);
	}
	return parts;
}

export class Workspace {
	readonly #deps: WorkspaceDeps;
	readonly #root: string;
	readonly #hide: (text: string) => string;

	constructor(deps: WorkspaceDeps) {
		this.#deps = deps;
		this.#hide = deps.hide ?? redactSecretsInText;
		this.#root = realpathSync.native(deps.root);
	}

	/** Asked at each use: the user may take a source away while the agent works. */
	assertGranted(real?: string): void {
		const withdrawn = this.#deps.withdrawn();
		if (withdrawn === null) throw new NotAllowed("PODA no puede leer ahora la tarea, así que no sabe qué retiró el usuario");
		if (real === undefined) return;
		const targets = [real, resolvedPath(real)];
		for (const scope of withdrawn) {
			if (!scope.startsWith("file:")) continue;
			const written = scope.slice(5);
			// Bare `file:` withdraws every external file, not the files of the project.
			if (written === "") continue;
			const folders = [written, resolvedPath(written)];
			if (folders.some((folder) => targets.some((path) => sameOrInside(folder, path)))) throw new NotAllowed("el usuario retiró ese archivo de la tarea");
		}
	}

	/** Whether what was read of a file may still be used. */
	stillGranted(path: string): boolean {
		try {
			this.assertGranted(join(this.#root, path));
			return true;
		} catch {
			return false;
		}
	}

	/** Of what was read, the files that no longer say the same there, or that can no longer be read. */
	changed(evidence: readonly CoreEvidence[]): string[] {
		const byPath = new Map<string, CoreEvidence[]>();
		for (const one of evidence) byPath.set(one.path, [...(byPath.get(one.path) ?? []), one]);
		return [...byPath].filter(([path, places]) => {
			try {
				const lines = this.#content(pathParts(path)).text.split(/\r?\n/);
				return places.some((one) => sha256(lines.slice(one.from - 1, one.to).join("\n")) !== one.sha256);
			} catch {
				return true;
			}
		}).map(([path]) => path);
	}

	/** The place on disk of a path of the project, with no link on the way. */
	#locate(parts: readonly string[]): { readonly real: string; readonly shown: string } {
		let at = this.#root;
		for (const part of parts) {
			at = join(at, part);
			let link: boolean;
			try {
				link = lstatSync(at).isSymbolicLink();
			} catch {
				throw new NotAllowed("no existe en el proyecto");
			}
			if (link) throw new NotAllowed("es un enlace, y los enlaces no se siguen");
		}
		const real = realpathSync.native(at);
		const shown = relative(this.#root, real);
		if (shown.startsWith("..") || isAbsolute(shown)) throw new NotAllowed("la ruta sale del proyecto");
		// A short name of Windows (`CLAVES~1`) is another way to write a name: the long one is what counts.
		if (shown !== "") pathParts(shown);
		return { real, shown: slashes(shown) };
	}

	#content(parts: readonly string[]): { readonly shown: string; readonly text: string } {
		const { real, shown } = this.#locate(parts);
		this.assertGranted(real);
		const refused = this.#deps.refuses?.(shown);
		if (refused) throw new NotAllowed(refused);
		this.#deps.beforeOpen?.();
		let fd: number;
		try {
			fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		} catch {
			throw new NotAllowed("no se pudo abrir");
		}
		try {
			const open = fstatSync(fd, { bigint: true });
			if (!open.isFile()) throw new NotAllowed("no es un archivo");
			// The same file under another name, maybe one outside the project.
			if (open.nlink > 1n) throw new NotAllowed("tiene más de un nombre en el disco (enlace duro) y no se puede saber de dónde es");
			const again = this.#locate(parts);
			const named = statSync(again.real, { bigint: true });
			if (again.real !== real || named.dev !== open.dev || named.ino !== open.ino) throw new NotAllowed("cambió mientras se abría");
			if (open.size > BigInt(MAX_FILE_BYTES)) throw new NotAllowed(`es demasiado grande (más de ${MAX_FILE_BYTES / 1_000_000} MB)`);
			const bytes = Buffer.alloc(Number(open.size));
			let read = 0;
			while (read < bytes.length) {
				const got = readSync(fd, bytes, read, bytes.length - read, read);
				if (got === 0) break;
				read += got;
			}
			const text = bytes.subarray(0, read).toString("utf8");
			if (text.includes("\0")) throw new NotAllowed("no es un archivo de texto");
			this.assertGranted(real);
			return { shown, text };
		} finally {
			closeSync(fd);
		}
	}

	read(path: unknown, from: unknown = 1, to?: unknown): Reading {
		if (!Number.isInteger(from) || (from as number) < 1 || (to !== undefined && (!Number.isInteger(to) || (to as number) < (from as number)))) throw new NotAllowed("`from` y `to` tienen que ser números de línea, de menor a mayor");
		const { shown, text } = this.#content(pathParts(path));
		const lines = text.split(/\r?\n/);
		const first = from as number;
		if (first > lines.length) throw new NotAllowed(`el archivo solo tiene ${lines.length} líneas`);
		let last = Math.min(lines.length, (to as number | undefined) ?? first + MAX_READ_LINES - 1, first + MAX_READ_LINES - 1);
		let size = 0;
		for (let line = first; line <= last; line++) {
			size += lines[line - 1]!.length + 8;
			if (size > MAX_READ_CHARS) last = Math.max(first, line - 1);
		}
		const piece = lines.slice(first - 1, last);
		const more = last < lines.length ? `\n[el archivo sigue: ${lines.length} líneas en total]` : "";
		const numbered = safeLines(lines, this.#hide).slice(first - 1, last).map((line, index) => `${first + index}: ${line}`).join("\n");
		// One line alone may be larger than all that is given at once.
		const fits = numbered.length <= MAX_READ_CHARS ? numbered : `${numbered.slice(0, MAX_READ_CHARS)}\n[cortado: la línea sigue]`;
		return { text: `${shown}:${first}-${last}\n${fits}${more}`, evidence: [{ path: shown, from: first, to: last, sha256: sha256(piece.join("\n")) }], note: `${shown}:${first}-${last}` };
	}

	/** A text as it is, capital letters included or not. Says what it did not look at: not found there is not the same as not there. */
	async search(wanted: unknown, under: unknown, signal: AbortSignal): Promise<Reading> {
		if (typeof wanted !== "string" || wanted.trim().length < 2 || wanted.length > 200 || /[\r\n\0]/.test(wanted)) throw new NotAllowed("`text` tiene que ser un texto de una línea, de 2 a 200 caracteres");
		this.assertGranted();
		const start = under === undefined || under === "" || under === "." ? [] : pathParts(under);
		const needle = wanted.toLowerCase();
		const found: string[] = [];
		const evidence: CoreEvidence[] = [];
		const notSeen = new Set<string>();
		const deadline = Date.now() + MAX_SEARCH_MS;
		let files = 0;
		let skippedFiles = 0;
		let cut = "";
		const lookIn = (parts: readonly string[]): void => {
			files += 1;
			let content: { readonly shown: string; readonly text: string };
			try {
				content = this.#content(parts);
			} catch (err) {
				if (!(err instanceof NotAllowed)) throw err;
				skippedFiles += 1;
				return;
			}
			if (!content.text.toLowerCase().includes(needle)) return;
			const lines = content.text.split(/\r?\n/);
			const clean = safeLines(lines, this.#hide);
			for (const [index, line] of lines.entries()) {
				// In what is shown: saying that a hidden text is there would tell it bit by bit.
				if (!line.toLowerCase().includes(needle) || !clean[index]!.toLowerCase().includes(needle)) continue;
				if (found.length >= MAX_MATCHES) {
					cut = `hay más de ${MAX_MATCHES} coincidencias`;
					return;
				}
				found.push(`${content.shown}:${index + 1}: ${clean[index]!.trim().slice(0, MAX_MATCH_CHARS)}`);
				evidence.push({ path: content.shown, from: index + 1, to: index + 1, sha256: sha256(line) });
			}
		};
		const at = this.#locate(start);
		if (statSync(at.real).isFile()) lookIn(start);
		else {
			const pending: string[][] = [[...start]];
			while (pending.length > 0 && !cut) {
				const here = pending.shift()!;
				let folder;
				try {
					folder = opendirSync(this.#locate(here).real);
				} catch {
					notSeen.add(here.join("/"));
					continue;
				}
				const entries = [];
				try {
					for (let entry = folder.readSync(); entry; entry = folder.readSync()) entries.push(entry);
				} finally {
					folder.closeSync();
				}
				// The same project gives the same answer, whatever the order of its disk.
				entries.sort((a, b) => (a.name < b.name ? -1 : 1));
				for (const entry of entries) {
					if (cut) break;
					if (entry.isSymbolicLink() || hiddenName(entry.name) !== null || (entry.isDirectory() && SKIPPED.has(entry.name.toLowerCase()))) {
						if (entry.isDirectory() || entry.isSymbolicLink()) notSeen.add(entry.name);
						else skippedFiles += 1;
						continue;
					}
					if (entry.isDirectory()) pending.push([...here, entry.name]);
					else if (entry.isFile()) lookIn([...here, entry.name]);
					if (files >= MAX_SEARCHED_FILES) cut ||= `solo miré los primeros ${MAX_SEARCHED_FILES} archivos`;
					if (Date.now() > deadline) cut ||= "se acabó el tiempo de la búsqueda";
					if (files % 40 === 0) {
						// So that a stop, and the rest of PODA, do not wait for a large project.
						await new Promise((next) => setImmediate(next));
						signal.throwIfAborted();
					}
				}
			}
		}
		signal.throwIfAborted();
		const unseen = [...notSeen].slice(0, 12);
		const missing = [cut, unseen.length > 0 ? `no miré en ${unseen.map((path) => boundedText(path, 120)).join(", ")}${notSeen.size > unseen.length ? ` y ${notSeen.size - unseen.length} carpetas más` : ""}` : "", skippedFiles > 0 ? `${skippedFiles} archivos sin mirar (privados, enlaces, binarios o muy grandes)` : ""].filter(Boolean);
		const incomplete = missing.length > 0 ? boundedText(missing.join("; "), 400) : undefined;
		const tail = incomplete ? `\n[búsqueda incompleta: ${incomplete}]` : "";
		return { text: `${found.length > 0 ? found.join("\n") : `Sin coincidencias en ${files} archivos.`}${tail}`, evidence, note: `${found.length} coincidencias en ${files} archivos${cut ? `, ${cut}` : ""}`, ...(incomplete ? { incomplete } : {}) };
	}
}
