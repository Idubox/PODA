/**
 * What outside the project the user let this task read: public repositories of GitHub and exact files. The permissions are the
 * `authorizations` of the task, written only by the screen of PODA from what the user typed or chose there: a model has no way to write
 * one, a new task or a part of one starts with none, and moving the task to another orchestrator keeps them. Nothing is read here.
 */
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { KEY_FILE } from "./manos.js";
import { githubTarget, staysLocal } from "./routing-policy.js";
import { CLOSE, endingOf, EVERY_ONCE, extentOf, HAS_ONLY, limitsNext, LINK_NAME, NEXT_ORDER, NOTHING_OF, ONCE, onlyOnce, OPEN, ordersElse, plain, READ, REAUTHORIZE, SOURCE_AT, SPEAKS_OF_READING, type Extent } from "./source-order.js";
import type { PodaTaskStore, TaskAuthorization, TaskCheckpoint } from "./task-recovery.js";

const GITHUB = "github:";
const FILE = "file:";

// ── files ───────────────────────────────────────────────────────────────

/** Databases, key stores and the like: they stay private although the user names one. */
const PRIVATE_FILE = /(?:\.(?:db3?|sqlite\d?|mdb|accdb|kdbx?|ppk|ovpn|rdp|pst|ost|gpg|asc|wallet)(?:-(?:wal|shm|journal))?|^(?:passwords?|contrase(?:ñ|n)as?|claves)(?:\.\w+)?)$/i;

export type ExternalFile = { readonly real: string; readonly mark: string } | { readonly refused: "missing" | "not_a_file" | "private"; readonly place?: string };

const sameName = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
const within = (folder: string, path: string): boolean => {
	const from = relative(folder, path);
	return from === "" || (!from.startsWith("..") && !isAbsolute(from));
};

function isPrivate(path: string): boolean {
	// A share or a device, and the hidden stream of a file.
	if (/^[\\/]{2}/.test(path) || path.indexOf(":", 2) >= 0) return true;
	if (/^\/(?:proc|sys|dev|etc|root)(?:\/|$)/.test(path)) return true;
	let temporary = tmpdir();
	try {
		temporary = realpathSync.native(temporary);
	} catch {
		// As the system names it.
	}
	// The temporary folder is often inside a private one, and is not private itself: there, only what comes after it counts.
	const base = [temporary, tmpdir()].find((one) => within(one, path));
	const parts = (base ? relative(base, path) : path).split(/[\\/]+/).filter(Boolean);
	if (parts.some((part) => part.startsWith(".") || /[. ]$/.test(part) || part.toLowerCase() === "appdata")) return true;
	const name = parts.at(-1) ?? "";
	return KEY_FILE.test(name) || PRIVATE_FILE.test(name);
}

/** What identifies a file open or on disk: which one it is, and how it was. */
export const markOf = (stat: { readonly dev: bigint; readonly ino: bigint; readonly size: bigint; readonly mtimeNs: bigint }): string => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
/** The same file, whatever it holds now. */
export const sameFile = (a: string, b: string): boolean => a.split(":").slice(0, 2).join(":") === b.split(":").slice(0, 2).join(":");

export const expandHome = (path: string): string => (/^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path);

/** The file a path really leads to, or why it is not one that can be read here. */
export function externalFile(written: string): ExternalFile {
	const path = expandHome(written);
	if (isPrivate(path)) return { refused: "private" };
	try {
		const real = realpathSync.native(path);
		if (isPrivate(real)) return { refused: "private" };
		const stat = statSync(real, { bigint: true });
		return stat.isFile() ? { real, mark: markOf(stat) } : { refused: "not_a_file" };
	} catch {
		return { refused: "missing", place: placeOf(path) };
	}
}

/** Where a path leads, also when its file is not there any more: a short name of Windows or a link among its folders is followed all the same. */
function placeOf(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(placeOf(parent), basename(path));
	}
}

// ── what the task holds ─────────────────────────────────────────────────

export interface SourceGrant {
	readonly scope: string;
	/** As it is said to the user. */
	readonly label: string;
	/** For a file: which one it was when it was granted. */
	readonly mark?: string;
	/** The user said that only this time: it ends with their next message. */
	readonly once?: true;
}

/** `owner/repo` of the repositories that the user withdrew from this task and did not ask for again. */
export const revokedRepositories = (task: Pick<TaskCheckpoint, "authorizations"> | null): readonly string[] => {
	const all = task?.authorizations ?? [];
	return [...new Set(all.filter((one) => one.revokedAt && one.scope.startsWith(GITHUB) && !all.some((other) => !other.revokedAt && other.scope === one.scope)).map((one) => one.scope.slice(GITHUB.length)))];
};

/** The files that the user withdrew from this task and did not ask for again, as scopes. */
const revokedFiles = (task: Pick<TaskCheckpoint, "authorizations"> | null): readonly string[] =>
	(task?.authorizations ?? []).filter((one) => one.revokedAt && one.scope.startsWith(FILE) && !grantOf(task, one.scope)).map((one) => one.scope);

/** Whether something was withdrawn from this task. */
export const hasWithdrawn = (task: Pick<TaskCheckpoint, "authorizations"> | null): boolean => revokedRepositories(task).length + revokedFiles(task).length > 0;
/** Whether this task may read, or could, something outside the project. */
export const holdsSources = (task: Pick<TaskCheckpoint, "authorizations"> | null): boolean => (task?.authorizations ?? []).some((one) => one.scope.startsWith(GITHUB) || one.scope.startsWith(FILE));

/** Every text in the arguments of a call, whatever they are called. */
export function textsIn(value: unknown): string[] {
	if (typeof value === "string") return [value];
	return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsIn) : [];
}

/** Those texts and what is written as the name of a field, when it is an address or a path. */
function written(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value).flatMap(([key, one]) => [...(/[\\/%]/.test(key) ? [key] : []), ...written(one)]);
}

/** Each text, and also as it reads when it is JSON inside a text, where a line starts with "\n" written out, or has the colours of a terminal. */
const read = (texts: readonly string[]): string[] => {
	const all = new Set<string>();
	for (const text of texts) {
		let now = text;
		// One level at a time, as JSON is read: in "\nC:\\docs\\notes" the first is a new line and the others are bars.
		for (let level = 0; level < 4; level++) {
			all.add(now);
			all.add(now.replace(/\u001b\[[0-9;]{0,20}m/g, ""));
			const next = now.replace(/\\(?:u([0-9a-f]{4})|([\\/"nrtbf]))/gi, (_said, code: string | undefined, sign: string | undefined) => (code ? String.fromCharCode(Number.parseInt(code, 16)) : /[nrtbf]/i.test(sign!) ? "\n" : sign!));
			if (next === now) break;
			now = next;
		}
	}
	return [...all];
};
const ENTITIES: Readonly<Record<string, string>> = { sol: "/", bsol: "\\", amp: "&", lt: "<", gt: ">" };
/** The signs that HTML and addresses write in another way. Bytes that are not of UTF-8 are read as an unknown letter, without an error for each. */
const unescaped = (text: string): string =>
	text
		.replace(/&(?:#(\d{1,8})|#x([0-9a-f]{1,8})|(sol|bsol|amp|lt|gt));/gi, (said, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
			if (name) return ENTITIES[name.toLowerCase()]!;
			const code = decimal ? Number(decimal) : Number.parseInt(hex!, 16);
			return code <= 0x10ffff ? String.fromCodePoint(code) : said;
		})
		.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replace(/%/g, ""), "hex").toString("utf8"));
/** An address or a path as one shape: it may come escaped, with either bar, with room around it ("acme / lib", as GitHub shows it) and in any case. */
const flat = (text: string): string => unescaped(unescaped(text)).normalize("NFC").replace(/\s+/g, " ").replace(/ ?[\\/]+ ?/g, "/").toLowerCase();
/** With its steps taken: "x/../lib" is "lib". */
function walked(path: string): string {
	const steps: string[] = [];
	for (const step of path.split("/")) {
		if (step === ".") continue;
		if (step === ".." && steps.length > 0) steps.pop();
		else steps.push(step);
	}
	return steps.join("/");
}
/**
 * Only its words and its bars, as Markdown and HTML show them: a name may have its owner or itself stressed, linked, in a tag or with its
 * signs escaped, as in "[acme](…)/**my\_lib**". What stresses may part two words or be in the middle of one ("my-<mark>lib</mark>"): both ways.
 */
function bare(text: string): string[] {
	const words = (one: string): string => one.replace(/[^\p{L}\p{N}_.\-\\/:]+/gu, " ");
	const whole = unescaped(unescaped(text)).replace(/\]\([^()\n]*\)|\]\[[^[\]\n]*\]/g, "]");
	// A bar before a sign escapes it in Markdown, and in a path of Windows it is one more bar: "C:\notes\**new.txt**".
	return [...new Set([whole, whole.replace(/\\(?=[^\p{L}\p{N}\s\\/])/gu, "")])].flatMap((shown) => {
		const parted = words(shown.replace(/<[^<>]*>/g, " "));
		return [parted, parted.replace(EDGES, " "), words(shown.replace(/<[^<>]*>|[*`~]+/g, ""))];
	});
}
/** "_" around a word: it stresses, and it may also be of the name. The second part starts only where the row of them does: from each one, a long row would take its square. */
const EDGES = /(?<![\p{L}\p{N}_.-])_+|(?<!_)_+(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])/gu;
/** Each text as one shape, also with its words alone and with its steps taken. */
function shapes(texts: readonly string[]): string {
	const said = [...new Set(read(texts).flatMap((one) => [one, ...bare(one)]).map(flat))];
	return [...said, ...said.filter((one) => one.includes("/.")).map(walked)].join("\n");
}
/** Whether a text names something whole: "acme/lib" is not in "acme/library", "acme/lib.js" nor "my_acme/lib", and it is in "acme/lib.git" and in "_acme/lib_". `last`: a folder with nothing of it after. */
function names(said: string, one: string, last = false): boolean {
	for (let at = said.indexOf(one); at >= 0; at = said.indexOf(one, at + 1)) {
		const after = said.slice(at + one.length, at + one.length + 16);
		if (/[\p{L}\p{N}.-]_*$/u.test(said.slice(Math.max(0, at - 16), at)) || /^_*(?:\.(?!git(?![\p{L}\p{N}-]))_*)?[\p{L}\p{N}-]/u.test(after)) continue;
		if (!last || !/^\/[\p{L}\p{N}_.-]/u.test(after)) return true;
	}
	return false;
}
/** The folder of a file and its name, that may come apart as an owner and its repository do; null for one that is in no folder. */
function folderAndName(path: string): readonly [folder: string, name: string] | null {
	const at = path.lastIndexOf("/");
	return path.indexOf("/") < at ? [path.slice(0, at), path.slice(at + 1)] : null;
}
/** Whether a field is that name and no more: a sentence may end after it, Markdown may stress it, and an address may end in ".git". */
function isName(field: string, one: string): boolean {
	const at = field.indexOf(one);
	return at >= 0 && /^[_.]*$/.test(field.slice(0, at)) && /^_*(?:\.git)?[_.]*$/.test(field.slice(at + one.length));
}

/**
 * The scope withdrawn from the task that the arguments of a call name, whatever server they are for: a repository by its owner and its
 * name, a file by its path.
 */
export function withdrawnIn(task: Pick<TaskCheckpoint, "authorizations"> | null, given: unknown, workingDir: string): string | null {
	const repositories = revokedRepositories(task);
	const files = revokedFiles(task);
	if (repositories.length + files.length === 0) return null;
	const texts = written(given);
	const said = shapes(texts);
	// Its owner and its name may come apart, in two fields or among other words. Now and then those words are of something else: a call that
	// is not made can be written in another way, and one that is made cannot be taken back.
	const repository = repositories.find((one) => one.split("/").every((part) => names(said, part)));
	if (repository) return `${GITHUB}${repository}`;
	if (files.length === 0) return null;
	const paths = texts.filter((one) => one.length < 1_024 && !one.includes("\0")).map((one) => flat(resolve(workingDir, expandHome(one))));
	return (
		files.find((scope) => {
			const path = flat(scope.slice(FILE.length));
			const apart = folderAndName(path);
			return names(said, path) || paths.includes(path) || (apart !== null && (names(said, apart[0], true) || paths.includes(apart[0])) && names(said, apart[1]));
		}) ?? null
	);
}

/**
 * The scope withdrawn from the task that an answer comes from or tells of: a server may reach it by a name of its own, and what it answers
 * says so, in its text or in any other part. There is no telling where it comes from and what it only mentions, so a mention is enough.
 */
export function withdrawnInAnswer(task: Pick<TaskCheckpoint, "authorizations"> | null, answer: unknown): string | null {
	const repositories = revokedRepositories(task);
	const files = revokedFiles(task);
	if (repositories.length + files.length === 0) return null;
	const texts = written(answer);
	const said = shapes(texts);
	// Its owner and its name each in a field, also of data written as text: a field ends at whatever a name cannot have, and after "=" or ":"
	// the first word is a field too.
	const pieces = new Set<string>();
	for (const text of read(texts)) {
		const one = unescaped(unescaped(text));
		for (const field of one.split(/[^\p{L}\p{N}_.\-/ ]+| {2,}/u)) if (field.length < 200) pieces.add(field);
		for (const match of one.replace(/\s+/g, " ").matchAll(/[=:][ "'`]{0,3}([\w.-]{1,100})/g)) pieces.add(match[1]!);
	}
	const fields = [...new Set([...pieces].map((one) => flat(one).trim()))];
	const file = files.find((scope) => {
		const path = flat(scope.slice(FILE.length));
		const apart = folderAndName(path);
		return names(said, path) || (apart !== null && names(said, apart[0], true) && fields.some((field) => isName(field, apart[1])));
	});
	if (file) return file;
	const named = repositories.find((one) => names(said, one) || names(said, one.replace(EDGES, "")) || one.split("/").every((part) => fields.some((field) => isName(field, part))));
	return named ? `${GITHUB}${named}` : null;
}

/** Why a call to a server is not made, or its answer not given: it names a source that the user withdrew from the task. Null when it may. */
export type SourceGuard = (server: string, given: unknown, answered?: unknown) => string | null;

/** Asks the task at each call, so that what the user withdraws counts from then on. `always`: there is a task, and unread it says nothing. */
export function sourceGuard(taskOf: () => Pick<TaskCheckpoint, "authorizations"> | null, workingDir: string, always: boolean): SourceGuard {
	return (server, given, answered) => {
		let task: ReturnType<typeof taskOf> = null;
		try {
			task = taskOf();
		} catch {
			// Said below.
		}
		// Unread, nobody knows what was taken away.
		if (!task) return !always || staysLocal(server) ? null : "PODA cannot read now which sources the user allows in this task, so nothing outside the project is asked for.";
		const scope = withdrawnIn(task, given, workingDir) ?? (answered !== undefined && !staysLocal(server) ? withdrawnInAnswer(task, answered) : null);
		return scope ? `The user withdrew ${sourceLabel(scope)} from this task: do not read it with this server or in any other way.` : null;
	};
}

/** Older checkpoints may have a grant but no corresponding withdrawal event. Never
 * expand a path or grant access while projecting a named prohibition. */
export function effectiveTask(task: TaskCheckpoint | null, extract: (message:string) => string[]): TaskCheckpoint | null {
	if (!task || !task.authorizations.some(a => !a.revokedAt && !a.grantSeq && a.scope.startsWith(GITHUB))) return task;
	const lifted = new Set(task.constraintItems?.filter(c => c.state === "revoked").map(c => c.text));
	const restrictions = [...task.constraints,...task.instructions.flatMap(extract).filter(c => !lifted.has(c))];
	const authorizations = task.authorizations.map(a => {
		if (a.revokedAt || a.grantSeq || !a.scope.startsWith(GITHUB)) return a;
				const blocked = restrictions.some(line => {
			const clause = line.trim().replace(/^[-*•]\s*/, "");
			return /^(?:no |sin |ya no |do not |never )/i.test(clause) && !/[?"«»]/.test(clause) &&
				forbiddenIn(clause, [], [a.scope]).some(s => !s.loose && (s.scope === a.scope || s.scope === GITHUB));
		});
		return blocked ? { ...a, revokedAt: task.updatedAt, temporary: true, projected: true } : a;
	});
	return { ...task, authorizations };
}

export const repositoryScope = (owner: string, repo: string): string => `${GITHUB}${owner}/${repo}`.toLowerCase();

const activeOnes = (task: Pick<TaskCheckpoint, "authorizations"> | null, kind: string): TaskAuthorization[] => (task?.authorizations ?? []).filter((one) => !one.revokedAt && one.scope.startsWith(kind));

/** `owner/repo` of the repositories this task may read. */
export const grantedRepositories = (task: Pick<TaskCheckpoint, "authorizations"> | null): readonly string[] => activeOnes(task, GITHUB).map((one) => one.scope.slice(GITHUB.length));

export function grantOf(task: Pick<TaskCheckpoint, "authorizations"> | null, scope: string): TaskAuthorization | null {
	return activeOnes(task, scope.startsWith(FILE) ? FILE : GITHUB).find((one) => (scope.startsWith(FILE) ? sameName(one.scope, scope) : one.scope === scope)) ?? null;
}

export const fileScope = (real: string): string => `${FILE}${real}`;
export const sourceLabel = (scope: string): string => (scope.startsWith(GITHUB) ? `GitHub ${scope.slice(GITHUB.length)}` : scope.slice(FILE.length));

/** One source from its address or its path, for what the user chooses or writes in a command. */
export function sourceFrom(written: string, workingDir: string): SourceGrant | { readonly refused: string } {
	const raw = written.trim().replace(/^(["'`])(.*)\1$/, "$2");
	const ssh = /^git@github\.com:(.+)$/i.exec(raw)?.[1];
	const address = ssh ? `github.com/${ssh}` : /^(?:https?:\/\/)?(?:www\.)?((?:raw\.githubusercontent|github)\.com\/.+)$/i.exec(raw)?.[1] ?? (/^[A-Za-z0-9][\w-]{0,38}\/[\w.-]{1,100}$/.test(raw) ? `github.com/${raw}` : null);
	if (address) {
		const found = githubTarget(`https://${address}`);
		// GitHub has no longer names, and this one would be looked for in every sentence.
		if (!found || found.target.owner.length > 39 || found.target.repo.length > 100) return { refused: "no reconozco ahí un repositorio de GitHub" };
		const scope = repositoryScope(found.target.owner, found.target.repo);
		return { scope, label: sourceLabel(scope) };
	}
	if (/^https?:/i.test(raw)) return { refused: "solo sé leer repositorios públicos de GitHub y archivos" };
	const path = expandHome(raw);
	if (!isAbsolute(path)) return { refused: "escribe la ruta completa del archivo o la dirección del repositorio" };
	if (within(resolve(workingDir), path)) return { refused: "ya está dentro del proyecto" };
	const file = externalFile(path);
	if ("refused" in file) return { refused: FILE_REFUSED[file.refused] };
	return { scope: fileScope(file.real), label: file.real, mark: file.mark };
}

export const FILE_REFUSED: Readonly<Record<"missing" | "not_a_file" | "private", string>> = {
	missing: "no encuentro ese archivo",
	not_a_file: "no es un archivo: solo se autorizan archivos concretos, no carpetas",
	private: "está en una carpeta privada o parece una clave, una base de datos o un archivo de credenciales, y eso no se lee aunque se autorice",
};

// ── what a message of the user says ─────────────────────────────────────

const LEAD = "^(?:[^\\p{L}\"'`«\uE000]|(?:y|e|ahora|luego|despues|primero|tambien|ademas|solo|solamente|por favor|porfa|oye|vale|ok|entonces|si|bueno|bien|perfecto|mejor|antes|hola|de nuevo|otra vez|vuelve a|and|then|now|also|please|first|just|only)(?!\\p{L})|(?:nueva tarea|tarea|subtarea|correccion|nuevo objetivo|new task|task|subtask)\\s*:)*";
const WANTS = "(?:(?:te|me|os|nos) )?(?:puedes|podrias|podemos|quiero|queremos|quisiera|necesito|necesitamos|gustaria|hay que|debes|tienes que|vamos a|pido|can you|could you|i want|i need|we need|let's|you (?:can|may|should))(?!\\p{L})";
const ASKS = new RegExp(`${LEAD}(?:${WANTS}.*?(?<!\\p{L}))?${READ}(?!\\p{L})`, "iu");
const ALLOWS = new RegExp(`${LEAD}(?:te )?(?:autorizo|permito)(?!\\p{L})`, "iu");
const QUESTION = new RegExp(`${LEAD}(?:que|como|cual(?:es)?|cuanto|donde|hay|tiene|what|how|which|where|does|is|has)(?!\\p{L})`, "iu");
const READS_LAST = new RegExp(`.*(?<!\\p{L})${READ}(?!\\p{L})`, "iu");
/** What follows is said of something else: "el informe que cita …". The interrogatives carry their accent. */
const OF_ANOTHER = /(?<!\p{L})(?:que|quien(?:es)?|cuy[oa]s?|donde|that|which|who|whose|where)(?!\p{L})/iu;
const NEGATED = new RegExp(`(?<!\\p{L})(?:no|nunca|jamas|sin|ni|don't|not|cannot|can't|never|without|prohib\\p{L}*|(?:evit\\p{L}*(?:\\s+que)?|avoid|refrain\\s+from)\\s+(?:${READ}|reading|using|opening))(?!\\p{L})`, "iu");
const STOP_VERB = `(?:${READ}|acced\\p{L}*|entr(?:ar|es)|toqu\\p{L}*|navegu?\\p{L}*|reading|using|access)`;
const STOPS = new RegExp(`(?<!\\p{L})(?:(?:no|nunca|jamas)\\s+(?:(?:te|os)\\s+)?(?:autorizo|permito|reautorizo|doy\\s+permiso)(?:\\s+(?:a|para|que)(?!\\p{L})(?:\\s+${READ})?)?|(?:no|nunca|jamas|deja de|don't|not|cannot|can't|never|stop|prohib\\p{L}*|bajo\\s+ningun\\p{L}*\\s+concepto|de\\s+ningun\\p{L}*\\s+(?:manera|modo|forma)|en\\s+ningun\\p{L}*\\s+caso|ni\\s+se\\s+te\\s+ocurra)\\s+(?:(?!(?:solo|only|just|y|e|and|pero|but)(?!\\p{L}))[^\\s.,;:]+\\s+){0,4}?(?:hacer(?=\\s+consultas externas)|realizar(?=\\s+consultas externas)|${STOP_VERB}(?:\\s+(?:ni|o|nor|or)\\s+${STOP_VERB})*)|(?:evit\\p{L}*(?:\\s+que)?|avoid|refrain\\s+from|abst\\p{L}*(?:\\s+de)?|olvid\\p{L}*(?:\\s+de)?)\\s+(?:(?:${READ}|reading|using|opening)\\s+)?|(?:revoc|revoqu|revok|retir|quit|remov|withdraw)\\p{L}*\\s+(?:(?:el|la|tu|the|my|your)\\s+)?(?:permiso|acceso|autorizacion|permission|access|authorization)(?:\\s+(?:para|de|a|to|for)\\s+${STOP_VERB})?|(?:ni|tampoco|nor)\\s+(?:(?:te|me|se|lo|la|los|las|puedes|debes|you|should)\\s+){0,2}${STOP_VERB}|sin(?:\\s+(?:usar|acceder|consultar|navegar))?|without\\s+(?:using|accessing|opening|reading|visiting)|no|ni|tampoco|not|nor)(?!\\p{L})`, "giu");
/** Up to the last negation of the words that forbid: what they deny is what comes after it. */
const LAST_NO = /^.*(?<!\p{L})(?:no|nunca|jamas|deja de|don't|not|cannot|can't|never|stop|ni|tampoco|nor|prohib\p{L}*|concepto|manera|modo|forma|caso|ocurra)(?!\p{L})/iu;
/** What may stand between a negation and its verb without changing what is denied: "no puedes leer", "no quiero que vuelvas a leer". */
const AUXILIARY = new RegExp(`^(?:te|os|me|nos|se|le|lo|la|los|las|a|de|en|que|para|quiero|queremos|puedes?|podeis|podemos|debes?|deberias|deberas|tienes|hay|vayas|vuelvas|volver|intentes|autorizo|permito|reautorizo|doy|permiso|hacer|realizar|ni|o|nor|or|do|you|we|i|to|want|should|may|must|can|could|ever|again|please|allowed|allow|be|${STOP_VERB})$`, "iu");
const AFTER_NO = /(?<!\p{L})(?:no|nunca|jamas|don't|not|never)\s+(?:(?:te|os|se|le|les|me|i)\s+){0,2}$/iu;
/**
 * Whether the words that forbid may say the contrary: "no olvides leer X", "no dudes en leer X", "no evites X". It is not a list of the
 * double negations: a word that is not known between the negation and its verb is enough, and then the user says.
 */
function mayAffirm(text: string, at: number, words: string): boolean {
	if (/^(?:evit|avoid|refrain|abst|olvid|revoc|revoqu|revok|retir|quit|remov|withdraw)/iu.test(words)) return AFTER_NO.test(text.slice(0, at));
	// "No te prohíbo leer X": two words that deny, and the second is denied by the first.
	if (/(?<!\p{L})(?:no|nunca|jamas|don't|not|never)\s+(?:\p{L}+\s+){0,3}prohib/iu.test(words) || (/^prohib/iu.test(words) && AFTER_NO.test(text.slice(0, at)))) return true;
	if (!LAST_NO.test(words)) return false;
	return (words.replace(LAST_NO, "").match(/\p{L}+/gu) ?? []).some((word) => !AUXILIARY.test(word));
}
/** "Te retiro el permiso para leer X" withdraws it, although it says "permiso para leer". */
const WITHDRAWS = /(?<!\p{L})(?:revoc|revoqu|revok|retir|quit|remov|withdraw)\p{L}*\s+(?:(?:el|la|tu|the|my|your)\s+)?(?:permiso|acceso|autorizacion|permission|access|authorization)(?!\p{L})/iu;
/** A sentence that denies or waits, and that speaks of reading or of being allowed to. */
const DENIES_OR_WAITS = /(?<!\p{L})(?:no|ni|tampoco|nunca|jamas|sin|not|nor|\p{L}+n't|cannot|never|without|prohib\p{L}*|forbid\p{L}*|esper(?:a|ar|es|e|ad)|aguard\p{L}*|wait)(?!\p{L})/iu;
/** These forbid by themselves, with any verb or none. */
const PROHIBITS = /(?<!\p{L})(?:prohib\p{L}*|forbid\p{L}*|forbade|vetad[oa]s?|vet(?:o|amos)|banned|disallow\p{L}*|off[\s-]limits)(?!\p{L})/iu;
const EVERYTHING = "(?:github|internet|red|conexion|web|network|online)";
const DENIED_TAIL = "(?:no|tampoco)(?:\\s+(?:por ahora|de momento|por el momento|todavia|aun|hoy|esta vez|nunca|gracias|mas))*(?=\\s*(?:[.,;:!]|$))";
/** "Prohibido GitHub", "nada de internet", "GitHub is off limits": all of a kind is forbidden without a verb of reading. */
const SHUTS = new RegExp(`(?<!\\p{L})(?:no|nada\\s+de|nothing\\s+(?:from|on))\\s+(?:(?:el|la|the)\\s+)?${EVERYTHING}(?!\\p{L})|(?<!\\p{L})${EVERYTHING}\\s+(?:ya\\s+)?${DENIED_TAIL}`, "iu");
const NAMES_ALL = new RegExp(`(?<!\\p{L})${EVERYTHING}(?!\\p{L})`, "iu");
/** "Lee X o Y": only one of them is meant, and nobody knows which. */
const EITHER = new RegExp(`${CLOSE}[^${OPEN}]{0,60}?(?<!\\p{L})(?:o|u|or)(?!\\p{L})[^${OPEN}]{0,60}${OPEN}`, "iu");
/** A question by its first word, also without its opening sign. */
const ASKS_WHY = /^[^\p{L}]*(?:(?:y|and|pero|but)\s+)?(?:por\s+que|que|como|cual(?:es)?|cuant[oa]s?|donde|quien|why|what|how|which|where|who|does|did|is|are|has|have)(?!\p{L})/iu;
/** A negation without a verb of its own: "…, no a U", "a U no". It takes that of the order it goes with, and without one it says nothing. */
const BARE_NO = /^(?:no|ni|tampoco|not|nor)$/i;
const ENDS_DENIED = new RegExp(`^\\s*${DENIED_TAIL}`, "iu");
/** A sentence that is only the rest of the one before: "Lee P. No a U.", "Lee P. A U no." */
const GOES_ON = new RegExp(`^(?:[^\\p{L}]|(?:y|e|pero|and|but|a|al)\\s)*(?:(?:no|ni|tampoco|not|nor)\\s|(?<!\\S)\\S+\\s+${DENIED_TAIL})`, "iu");
const ORDER = new RegExp(`(?<!\\p{L})(?:${READ}|(?:re)?autorizo|permito)(?!\\p{L})`, "iu");
const SMALL = /^(?:\s|(?:nuevamente|otra vez|mas|ya|nada|ningun[oa]?s?|cualquier|el|la|los|las|al?|en|de|del|por|para|leer|repo(?:sitorio)?s?|archivos?|the|repository|file|from|to|at|any|more|ni|y|o|e|and|or|nor)(?!\p{L})|,)+/iu;
const WISHES = new RegExp(`${LEAD}${WANTS}`, "iu");
/** What is said for another moment, or on a condition. */
const LATER = /(?<!\p{L})(?:cuando|si|despu[eé]s|luego|tras|al (?:acabar|terminar)|una vez|when|if|after|once|then)(?!\p{L})/iu;
/** Where the text is between quotes, read once from start to end: the closing sign of one left open is not looked for again from each. */
function betweenQuotes(text: string): Uint8Array {
	const inside = new Uint8Array(text.length + 1);
	const nextOf = (sign: string): ((from: number) => number) => {
		let at = -2;
		return (from) => (at !== -1 && at < from ? (at = text.indexOf(sign, from)) : at);
	};
	const closing: Readonly<Record<string, (from: number) => number>> = { '"': nextOf('"'), "`": nextOf("`"), "«": nextOf("»"), "“": nextOf("”") };
	const lineEnd = nextOf("\n");
	for (let index = 0; index < text.length; index++) {
		const sign = text[index]!;
		if (sign !== '"' && sign !== "`" && sign !== "«" && sign !== "“") continue;
		const close = closing[sign]!(index + 1);
		if (close < 0) continue;
		// These two end with their line.
		const line = sign === '"' || sign === "`" ? lineEnd(index + 1) : -1;
		if (line >= 0 && line < close) continue;
		inside.fill(1, index + 1, close + 1);
		index = close;
	}
	return inside;
}
/** The first two steps of a numbered list: from there on it may be a procedure that the user describes. */
const STEPS = /(?:^|\s)1[.)]\s[\s\S]*?\s2[.)]\s/;
const ALL_NETWORK = /^(?:acceso\s+(?:a\s+)?)?(?:consultas externas|peticiones externas|external requests|github|internet|red|conexion|web|network|online)(?!\p{L})/iu;
const ALL_FILES = /^archivos?\s+(?:extern[oa]s?|de fuera)(?!\p{L})/iu;
/** All that is not of the project, of any kind. */
const ALL_OUTSIDE = /^(?:(?:fuentes?|recursos?|enlaces?|links?|paginas?|sitios?|cosas?)\s+(?:extern[oa]s?|de fuera)|external\s+(?:sources?|resources?|links?|pages?|sites?)|extern[oa]s?|fuera del proyecto|outside the project)(?!\p{L})/iu;
/** All of them without naming one: "ningún repositorio", "anything external". */
const NONE_OF_THEM = /(?<!\p{L})(?:ningun\p{L}*|nada|cualquier\p{L}*|any\p{L}*|nothing|none)(?!\p{L})/iu;
const EVERY_ONE = /(?<!\p{L})(?:tod[oa]s?|all|every\p{L}*|each|cada)(?!\p{L})/iu;
const OUTSIDE_THING = /(?<!\p{L})(?:repo(?:s|sitorios?|sitory|sitories)?|fuentes?|enlaces?|links?|permisos?|accesos?|autorizacion(?:es)?|sources?|permissions?|access|authori[sz]ations?|lecturas?|extern[oa]s?|external|fuera|outside|github|internet|web|red|network|online)(?!\p{L})/iu;
const TAKES_BACK = /(?<!\p{L})(?:revo[cqk]|retir|quit|remov|withdraw|anul|cancel|olvid|cierr|cerr|cort|bloque|acab|clos|cut|block|suspend|desactiv|deshabilit|deneg|denieg|disabl|elimin|borr|paus|congel|termin|take(?=\s+(?:back|away)))\p{L}*/iu;
const ITS_PERMISSIONS = /(?<!\p{L})(?:permisos?|accesos?|autorizacion(?:es)?|permissions?|access|authori[sz]ations?)(?!\p{L})/iu;
const EVERY_PERMISSION = new RegExp(ITS_PERMISSIONS.source, "giu");
/** What PODA may read, and not a permission of the program that is being written: "bloquea el acceso al panel". */
const ITS_SOURCES = /(?<!\p{L})(?:github(?!\s+(?:actions?|pages|cli|copilot)(?!\p{L}))|repos|repositorios|repositories|ni\s+un\s+repo(?:sitorio)?|extern[oa]s?|external|lecturas?|reading)(?!\p{L})/iu;
const READINGS = /(?<!\p{L})(?:lecturas?|reading)(?!\p{L})/giu;
/** Its first words take them back, whatever comes later: "olvídate de GitHub para el resto de la sesión". */
const BACK_FIRST = new RegExp(`${LEAD}(?:${TAKES_BACK.source.replace("(?<!\\p{L})", "")}|forget|drop|leave|dej(?:a|ad|emos)|prescind\\p{L}*|suelta)\\s+(?:(?:de|del|about|el|la|los|las|the|both|all|two|dos|amb[oa]s|tod[oa]s?|est[oa]s|es[oa]s|these|those|ya|acceso|access|a|to)\\s+)*(?:github(?!\\s+(?:actions?|pages|cli|copilot)(?!\\p{L}))|repos|repositorios|repositories)(?!\\p{L})`, "iu");
/** Said to PODA of all it was given: "te revoco lo que te autoricé", "ya no estás autorizado". */
const UNDOES = /(?<!\p{L})(?:(?:te|you|i)\s+(?:\p{L}+\s+)?revo[ckq]\p{L}*|(?:no|not|ya)\s+(?:\p{L}+\s+)?(?:estas|quedas|are|eres)\s+(?:\p{L}+\s+)?(?:autorizad[oa]|authori[sz]ed|allowed))(?!\p{L})/iu;
const LEFT_OUT = /(?<!\p{L})(?:fuera|out|off|away|alone|aside|al\s+margen)(?!\p{L})/iu;
const OF_PODA = /(?<!\p{L})(?:tus?|your)\s+(?:\p{L}+\s+)?(?:permisos?|accesos?|autorizacion(?:es)?|permissions?|access|authori[sz]ations?)(?!\p{L})/iu;
const TO_PODA = /(?<!\p{L})(?:te|you|i)(?!\p{L})/iu;
/** To go into a source, said to PODA: "no entres más en …", "no sigas mirando …". */
const ENTERS = /(?<!\p{L})(?:(?:entr|visit|consult|mir|revis|explor|us|clon|baj)(?:es|ar|ando)|acced(?:as|er|iendo)|naveg(?:ues|ar|ando)|descarg(?:ues|ar|ando))(?!\p{L})/iu;
/** What is not to be sent there says nothing of reading it: "no subas nada a GitHub". */
const SENDS = /(?<!\p{L})(?:sub(?:as|ir|a|en)|push\p{L}*|commit\p{L}*|publi\p{L}*|cre(?:es|ar|a)|merge\p{L}*|release\p{L}*|pr|prs|issues?|upload|post)(?!\p{L})/iu;
/** "Nada de repositorios", "no more GitHub". */
const NO_MORE = /(?<!\p{L})(?:hasta\s+aqui|nada\s+de|no\s+mas|basta\s+de|no\s+more|nothing\s+from|enough)(?!\p{L})/iu;
/** "No leas ninguno de los dos", "none of them". */
const NEITHER = /(?<!\p{L})(?:ningun[oa]s?(?=\s*(?:$|[.,;:!)])|\s+de\s+(?:l|ell|es|est)[oa]s(?!\p{L}))|neither|(?:none|any|either)\s+of\s+(?:them|these|those))/iu;
/** "No los leas más", "ya no leas", "stop reading them": an order not to read that names nothing. */
const NAMELESS = new RegExp(`^(?:[^\\p{L}]|(?:no|ya|ni|tampoco|nunca|jamas|mas|nada|por|ahora|favor|porfa|lo|la|los|las|eso|es[aeo]s?|est[aeo]s?|ell[oa]s|amb[oa]s|dos|tod[oa]s?|quiero|que|sigas|vuelvas|a|me|te|de|deja|dejad|dejes|para|not|don't|do|never|stop|quit|cease|any|anymore|more|it|them|that|those|these|both|all|please|to|you|want|i|reading|leyendo|leyendol[oa]s?|${READ})(?!\\p{L}))+$`, "iu");
const STOPS_DOING = /(?<!\p{L})(?:deja(?:r|d)?\s+de|dejes\s+de|para\s+de|stop|quit|cease|basta\s+de)(?!\p{L})/iu;
/** To keep to the project: "trabaja solo con el proyecto", "nada externo", "offline". */
const AT_HOME = /(?<!\p{L})(?:(?:solo|solamente|unicamente|only|just)(?:\s+\p{L}+){0,4}?\s+(?:proyecto|project|local(?:es|ly)?)|(?:nada|nothing)\s+(?:de\s+)?(?:extern[oa]s?|fuera|external|outside)|offline|sin\s+(?:red|conexion|internet))(?!\p{L})/iu;
/** Words against something, besides those that deny. They only make PODA ask about what the task may read already. */
const AGAINST = /(?<!\p{L})(?:deja|dejar|dejad|basta|evit\p{L}*|abst\p{L}*|aparta\p{L}*|bloque\p{L}*|imped\p{L}*|fuera|acab[oa]|termin[ao]|stop|cease|block\p{L}*|avoid|away|off|out|alone)(?!\p{L})/iu;
/** Another source takes the place of the one before: "Lee P. Mejor U." */
const INSTEAD = /(?<!\p{L})(?:mejor|en\s+su\s+lugar|en\s+(?:vez|lugar)\s+de|instead|rather|better)(?!\p{L})/iu;
const ONE_OF = /(?<!\p{L})(?:(?:un[oa]|cualquiera|algun[oa]?)\s+de|(?:one|any|either)\s+of|either)(?!\p{L})/iu;
const SHORT = 6;
/** "And/or" is not a repository, although it is written as one. */
const AND_OR = /^(?:[eouy]|and|or)\/(?:[eouy]|and|or)$/i;
/**
 * A question about the reading, and not about the source: "¿qué pasa si lees X?", "is reading X prohibited?". Whatever is said on a
 * condition before the source is one, and so is any verb of going into it, whoever does it.
 */
const SUPPOSES = /(?<!\p{L})(?:si|if|al|cuando|when)(?!\p{L})/iu;
const GOES_IN = /(?<!\p{L})(?:abr[aeio]\p{L}*|entr[ao]\p{L}*|entres|acced\p{L}*|visit\p{L}*|consult\p{L}*|toc[ao]\p{L}*|toqu\p{L}*|navegu?\p{L}*|(?:us|mir|revis|explor)(?:as|es|aras|arias|ases|amos|emos|ando))(?!\p{L})/iu;
const asksOfReading = (question: string): boolean => {
	const said = question.replace(/open[\s-]source|codigo\s+abierto/giu, " ");
	return !OF_ITSELF.test(said) || OF_SOMETHING.test(said) || OF_ITS_ADDRESS.test(said) || OF_THE_ACT.test(said) || SPEAKS_OF_READING.test(said) || PROHIBITS.test(said) || SUPPOSES.test(said.slice(0, Math.max(0, said.lastIndexOf(OPEN)))) || GOES_IN.test(said);
};
const BESIDE = "\\s+(?:(?:el|la|los|las|de|del|en|the|of|in|repo\\p{L}*|proyecto|project|readme)\\s+){0,4}";
/** What a source is asked for, said right beside it: what it does, is, has. Only these grant with a question; any other is asked about. */
const ITS_VERB = "(?:hacen?|tienen?|contienen?|traen?|usan?|utilizan?|emplean?|funcionan?|resuelven?|solucionan?|ofrecen?|incluyen?|soportan?|sirven?|tratan?|significa|dicen?|ponen?|cuentan?|dependen?|necesitan?|requieren?|siguen?|guardan?|almacenan?|implementan?|gestionan?|manejan?|aportan?|permiten?|diferencian?|llaman?|organizan?|estructuran?|calculan?|detectan?|evitan?|protegen?|prueban?|cubren?|parecen?|pasa|ocurre|does|do|has|have|uses?|works?|contains?|supports?|offers?|includes?|handles?|solves?|implements?|says?|needs?|requires?|provides?|stores?|differs?|compares?|depends?|manages?|looks?)";
/** "What is X?" is of the source. "Is X in my message?" may be of anything. */
const WHAT_IT_IS = "(?:que|como|what|how)\\s+(?:es|son|is|are)";
const OF_ITSELF = new RegExp(`(?<!\\p{L})(?:${ITS_VERB}|${WHAT_IT_IS})${BESIDE}${OPEN}|${CLOSE}\\s+(?:(?:no|se|le|lo|also|not)\\s+){0,2}${ITS_VERB}(?!\\p{L})`, "iu");
/** Of a thing, and not of what the source does or is: "how many slashes are in X?", "¿qué usuarios tiene X?". It may not need the source: it is asked about. */
const OF_SOMETHING = new RegExp(`(?<!\\p{L})(?:que|cual(?:es)?|cuant[oa]s?|what|which|how)\\s+(?!(?:no|se|le|lo|mas|else|es|son|is|are|${ITS_VERB})(?!\\p{L}))\\p{L}`, "iu");
/** Of how it is written, which is known without reading it: "is X a long link?". */
const OF_ITS_ADDRESS = /(?<!\p{L})(?:letras?|caracter(?:es)?|enlaces?|direccion(?:es)?|dominios?|url|letters?|characters?|links?|address|domain)(?!\p{L})/iu;
/** A question of whether it must be read, and not a request: "¿hay que leer X?". */
const WHETHER = /(?<!\p{L})(?:hay\s+que|debes|debo|tienes\s+que|tengo\s+que|necesit\p{L}*|vamos\s+a|(?:i|we)\s+(?:need|want))(?!\p{L})/iu;
/** Of whoever would go into it, or of getting it: "¿cómo puedo clonar X?", "¿es seguro bajar X?". */
const OF_THE_ACT = new RegExp(
	`(?<!\\p{L})(?:(?:yo|te|me|puedo|puedes|podemos|podria\\p{L}*|debo|debes|deberia\\p{L}*|haber|i|we|you|download\\p{L}*|clon\\p{L}*|fetch\\p{L}*|pull\\p{L}*|block\\p{L}*|prevent\\p{L}*|stop\\p{L}*|descarg\\p{L}*|baj(?:a|ar|as|es|ado|arl[oa]s?)|imp[ei]d\\p{L}*|bloque\\p{L}*|revo[cq]\\p{L}*|abiert[oa]s?)(?!\\p{L})|(?:to\\s+\\p{L}+|\\p{L}{2,}ing)\\s+(?:\\p{L}+\\s+){0,3}${OPEN}` +
		`|\\p{L}{2,}(?:ar|er|ir)(?:me|te|se|nos|l[aeo]s?)?\\s+(?:(?:el|la|los|las|de|del|a|al|en|con|repo\\p{L}*)\\s+){0,4}${OPEN})`,
	"iu",
);
/** A line that goes on in the next one. */
const GOES_ON_BELOW = /(?:[,;:]|(?<!\p{L})(?:y|e|o|u|ni|and|or|nor))\s*$/iu;
const TEMPORARY = /(?<!\p{L})(?:durante|por ahora|en esta|esta vez|de momento|temporalmente|hasta nuevo aviso|for now|during)(?!\p{L})/iu;
/** Leaves out a source: "everything except X" forbids X, not grants it. */
const EXCEPTION = /(?<!\p{L})(?:menos|excepto|salvo|except|other than|apart from|but not|instead of|en vez de|en lugar de)(?!\p{L})/iu;
const PLURAL_ORDER = /(?<!\p{L})(?:consulta|consultar|lee|leer|revisa|revisar|mira|mirar|abre|abrir|investiga|investigar|examina|comprueba|read|check|look|review|open|inspect)\s+(?:me\s+|nos\s+)?(?:las?|los?|estas?|estos?|esas?|esos?|siguientes|these|following|the\s+following)?[^.\n]{0,100}?(?:issues?|enlaces?|links?|direcciones?|p[aá]ginas?|urls?|siguientes)(?!\p{L})/iu;
const PROCEDURE_INTRO = /(?<!\p{L})(?:prepara|preparar|prueba|probar[eé]?|m[aá]s tarde|m[aá]s adelante|despu[eé]s|cuando|procedimiento|pasos|plan|test)(?!\p{L})/iu;

/** "Sin los tests", and not "sin leer …" nor another negation. */
const LEAVES_A_PART = new RegExp(`^(?!.*(?<!\\p{L})(?:no|nunca|jamas|ni|don't|not|never)(?!\\p{L})).*(?<!\\p{L})(?:sin|without)\\s+(?!(?:${READ}|usar|acceder|consultar|entrar|reading|using|opening)(?!\\p{L}))\\p{L}`, "iu");
/** An address of something inside a repository: a file, an issue. */
const DEEPER = /^(?:https?:\/\/)?(?:www\.)?(?:github|raw\.githubusercontent)\.com\/[^/\s]+\/[^/\s]+\/./i;

interface Found {
	readonly at: number;
	readonly raw: string;
	readonly grant: SourceGrant | null;
}

/** The longest start of what follows that is a file: a path with spaces is often written without quotes. */
function pathAt(text: string): string {
	const line = /^[^\r\n"`<>|]{1,400}/.exec(text)?.[0] ?? "";
	const ends = [...line.matchAll(/\s|$/g)].map((match) => match.index).slice(0, 40);
	for (const end of ends.reverse()) {
		const whole = line.slice(0, end);
		for (const candidate of [whole, whole.replace(/[.,;:!?)'\]]+$/, "")]) if (candidate && !("refused" in externalFile(candidate))) return candidate;
	}
	return (line.split(/\s/)[0] ?? "").replace(/[.,;:!?)'\]]+$/, "");
}

function sourcesIn(text: string, workingDir: string): Found[] {
	const found: Found[] = [];
	const add = (at: number, raw: string, written = raw): void => {
		if (!raw || found.some((other) => at < other.at + other.raw.length && other.at < at + raw.length)) return;
		const source = sourceFrom(written, workingDir);
		found.push({ at, raw, grant: "scope" in source ? source : null });
	};
	for (const match of text.matchAll(/(?:https?:\/\/|(?<![\w@.\/-])(?:(?:www\.)?github\.com|raw\.githubusercontent\.com)\/|(?<![\w.-])git@github\.com:)[^\s<>"'`)\]«»“”‘’*|{}]+/gi)) {
		let end = match[0].length;
		while (end > 0 && ".,;:!?".includes(match[0][end - 1]!)) end--;
		add(match.index, match[0].slice(0, end));
	}
	for (const match of text.matchAll(/(["'`])((?:[A-Za-z]:[\\/]|~[\\/]|\/)[^"'`\r\n]{1,400})\1/g)) add(match.index, match[0], match[2]);
	for (const match of text.matchAll(/(?<![\w:\/\\.~])(?:[A-Za-z]:[\\/]|~[\\/]|\/(?:home|Users|tmp|var|opt|mnt|media|private)\/)/g)) add(match.index, pathAt(text.slice(match.index)));
	// `owner/repo` is also how a folder is written: only next to the word, and when the project has none of that name.
	for (const match of text.matchAll(/(?<![\w.\/\\@:~-])[A-Za-z0-9][\w-]{0,38}\/[\w-][\w.-]{0,99}(?![\w\/\\])/g)) {
		const raw = match[0].replace(/\.+$/, "");
		if (AND_OR.test(raw)) continue;
		if (!/repo(?:s|sitorios?|sitory|sitories)?(?![\p{L}])|github/iu.test(text.slice(Math.max(0, match.index - 60), match.index + raw.length + 30))) continue;
		try {
			statSync(join(workingDir, raw));
		} catch {
			add(match.index, raw);
		}
	}
	return found.sort((a, b) => a.at - b.at);
}

/** Whether a source came inside a text that was pasted. One pasted alone is what the user is pointing at, as if typed. */
function wasPasted(message: string, source: Pick<Found, "at" | "raw">, pasted: readonly string[]): boolean {
	const NEAR = 12;
	return pasted.some((chunk) => {
		if (chunk.trim() === source.raw) return false;
		for (let at = chunk.indexOf(source.raw); at >= 0; at = chunk.indexOf(source.raw, at + 1)) {
			const [before, after] = [chunk.slice(Math.max(0, at - NEAR), at), chunk.slice(at + source.raw.length, at + source.raw.length + NEAR)];
			if (before.trim() && message.slice(0, source.at).endsWith(before)) return true;
			if (after.trim() && message.slice(source.at + source.raw.length).startsWith(after)) return true;
		}
		return false;
	});
}

export interface SourceReading {
	/** Asked for by the user in so many words. */
	readonly grant: readonly SourceGrant[];
	/** The message grants or forbids it, and only the user can say which or whether it holds now. `held`: the task may read it already. */
	readonly ask: readonly (SourceGrant & { readonly held?: true })[];
	/** Scopes that the user forbids. */
	readonly revoke: readonly string[];
	readonly temporary?: readonly string[];
}

interface Stop {
	readonly scope: string;
	/** The words that forbid, and where they are in the clause. */
	readonly at: number;
	readonly words: string;
	/** Something else stands between them and the source: "no leas los tests de Engram". */
	readonly loose: boolean;
	/** They may say the contrary: see `mayAffirm`. */
	readonly turned?: boolean;
}

/**
 * The scopes that a clause forbids; `github:` or `file:` alone is all of them. `context`: the sentence it is in and the order before it,
 * without accents, where a negation without a verb finds its own.
 */
function forbiddenIn(clause: string, sources: readonly Found[], known: readonly string[], context = ""): Stop[] {
	const found: Stop[] = [];
	const ordered = ORDER.test(context);
	/** Beside a permission or another source it is of reading. Beside any other order it may be of something else, and the user says. */
	let words: ReadonlySet<string> | undefined;
	const spoken = (): ReadonlySet<string> => (words ??= new Set((context.match(/[\p{L}\d_.-]+/gu) ?? []).map((word) => word.replace(/\.+$/, "").toLowerCase())));
	const sure = (scopes: readonly string[]): boolean =>
		REAUTHORIZE.test(context) ||
		[...context.matchAll(SOURCE_AT)].some((match) => !scopes.includes(sources[Number(match[1])]?.grant?.scope ?? "")) ||
		known.some((scope) => !scopes.includes(scope) && spoken().has(plain(basename(scope)).toLowerCase()));
	const bareClause = plain(clause);
	if (ordered) {
		for (const denied of bareClause.matchAll(new RegExp(`(?:${OPEN}(\\d+)${CLOSE}|(?<![\\p{L}\\d_./-])([\\p{L}\\d_./-]+))\\s+${DENIED_TAIL}`, "giu"))) {
			const scope = denied[1] !== undefined ? sources[Number(denied[1])]?.grant?.scope : undefined;
			const name = denied[2]?.toLowerCase();
			const scopes = scope ? [scope] : name ? known.filter((one) => plain(basename(one)).toLowerCase() === name || one === `${GITHUB}${name}`) : [];
			for (const one of scopes) found.push({ scope: one, at: denied.index, words: denied[0], loose: !sure(scopes) });
		}
	}
	/** Up to where the prohibition before this one already named what it forbids: "no leas P ni U" is one alone. */
	let through = 0;
	for (const stop of bareClause.matchAll(STOPS)) {
		const bare = BARE_NO.test(stop[0]);
		if (bare && (!ordered || stop.index < through)) continue;
		const out: string[] = [];
		const after = bareClause.slice(stop.index + stop[0].length);
		let rest = after;
		for (;;) {
			rest = rest.replace(SMALL, "");
			const named = new RegExp(`^${OPEN}(\\d+)${CLOSE}`).exec(rest);
			if (named) {
				const scope = sources[Number(named[1])]?.grant?.scope;
				if (scope) out.push(scope);
				rest = rest.slice(named[0].length);
				continue;
			}
			const outside = ALL_OUTSIDE.test(rest);
			if (outside || ALL_NETWORK.test(rest)) out.push(GITHUB);
			if (outside || ALL_FILES.test(rest)) out.push(FILE);
			// `owner/repo`, with any case and an optional `.git`, names the same repository as its address.
			const repo = /^([\p{L}\d_.-]+)\/[\p{L}\d_.-]+?(?:\.git)?(?=$|[\s.,;:!?)\]}])/iu.exec(rest)?.[0];
			if (repo) {
				const normalized = repo.replace(/\.git$/i, "").toLowerCase();
				const sameRepo = known.filter((scope) => scope.startsWith(GITHUB) && scope.slice(GITHUB.length).toLowerCase() === normalized);
				if (sameRepo.length > 0) {
					out.push(...sameRepo);
					rest = rest.slice(repo.length);
					continue;
				}
			}
			const name = /^[\p{L}\d_.-]+/u.exec(rest)?.[0].replace(/\.+$/, "").toLowerCase();
			const same = name ? known.filter((scope) => plain(basename(scope)).toLowerCase() === name) : [];
			if (same.length === 0) break;
			out.push(...same);
			rest = rest.slice(name!.length);
		}
		const turned = mayAffirm(bareClause, stop.index, stop[0]);
		const say = (scopes: readonly string[], loose: boolean): void => scopes.forEach((scope) => found.push({ scope, at: stop.index, words: stop[0], loose: loose || turned, ...(turned ? { turned } : {}) }));
		if (out.length > 0) through = bareClause.length - rest.length;
		if (bare) {
			if (out.length === 0) continue;
			const wide: readonly string[] = out.filter((scope) => scope === GITHUB || scope === FILE);
			say(out.filter((scope) => !wide.includes(scope)), !sure(out));
			say(wide, true);
			continue;
		}
		say(out, false);
		// "Sin" alone is of what comes right after it. What another order says next is not forbidden by this one.
		if (out.length > 0 || /^sin$/i.test(stop[0])) continue;
		const own = after.split(NEXT_ORDER)[0]!;
		const named = new Set((own.match(/[\p{L}\d_.-]+/gu) ?? []).map((word) => word.replace(/\.+$/, "").toLowerCase()));
		const marked = [...own.matchAll(SOURCE_AT)].map((match) => sources[Number(match[1])]?.grant?.scope);
		say(known.filter((scope) => marked.includes(scope) || named.has(plain(basename(scope)).toLowerCase())), true);
	}
	return found;
}

/** With one form for each letter and without long runs of blanks, that say nothing and cost a lot to look through. */
const tidy = (message: string): string => message.normalize("NFC").replace(/[^\S\r\n]{3,}/g, "  ").replace(/(?:[^\S\r\n]{0,2}\r?\n){3,}/g, "\n\n");

/**
 * What a message says of sources outside the project. Only a clause that the user typed and that asks to read it grants one: naming
 * it in passing, a report pasted into the message or an order about something else that mentions it grant nothing. A message that is
 * all pasted, one that is only the address or the path, and one that goes against an earlier prohibition of the task are asked about.
 * So is what the message both grants and forbids, what is a step of a numbered list, and a prohibition that is quoted, told of somebody
 * else, or left for later. What a pasted report forbids is not said by the user either.
 */
export function readSources(message: string, context: { readonly workingDir: string; readonly authorizations?: readonly TaskAuthorization[]; readonly constraints?: readonly string[]; readonly pasted?: readonly string[] }): SourceReading {
	const text = tidy(message);
	const sources = sourcesIn(text, context.workingDir);
	const active = (context.authorizations ?? []).filter((one) => !one.revokedAt);
	const known = active.map((one) => one.scope).filter((scope) => scope.startsWith(GITHUB) || scope.startsWith(FILE));
	const everyKnown = (context.authorizations ?? []).map((one) => one.scope).filter((scope) => scope.startsWith(GITHUB) || scope.startsWith(FILE));
	if (sources.length === 0 && known.length === 0 && !REAUTHORIZE.test(plain(message))) return { grant: [], ask: [], revoke: [] };

	let marked = "";
	let from = 0;
	/** Where each character of `marked` is in the message. */
	const origin: number[] = [];
	const put = (piece: string, at: number, step: 0 | 1): void => {
		for (let index = 0; index < piece.length; index++) origin.push(at + index * step);
		marked += piece;
	};
	sources.forEach((source, index) => {
		put(text.slice(from, source.at), from, 1);
		put(`${OPEN}${index}${CLOSE}`, source.at, 0);
		from = source.at + source.raw.length;
	});
	put(text.slice(from), from, 1);

	// What the user quotes with ">" is said by somebody else, as what is pasted.
	const pasted = [...(context.pasted ?? []).map(tidy), ...[...text.matchAll(/^[ \t]*>[^\n]*(?:\n[ \t]*>[^\n]*)*/gm)].map((quote) => quote[0])];
	const allPasted = pasted.some((chunk) => chunk.trim().length > 0 && chunk.trim() === text.trim());
	const quoted = betweenQuotes(marked);
	const steps = STEPS.exec(marked)?.index ?? Infinity;
	const procedureIntro = steps !== Infinity && PROCEDURE_INTRO.test(plain(marked.slice(0, steps)));
	// A repository can be named by the address that this same message gives; revoked ones still answer to their name.
	const names = [...new Set([...known, ...everyKnown, ...sources.flatMap((source) => (source.grant ? [source.grant.scope] : []))])];

	/** Last word on each one, in the order of the message. `against`: it also says the contrary. `all`: forbidden with all the others, so naming it afterwards is the exception. */
	const said = new Map<string, { readonly may: boolean; readonly doubt: boolean; readonly against: boolean; readonly all: boolean }>();
	/** What the sentence being read already said something of. */
	const here = new Set<string>();
	const note = (scope: string, may: boolean, doubt: boolean, all = false): void => {
		here.add(scope);
		const last = said.get(scope);
		const before = last?.all && may ? undefined : last;
		said.set(scope, { may, all, doubt: doubt || before?.doubt === true, against: before !== undefined && (before.against || before.may !== may) });
	};
	const temporary = new Set<string>();
	const explicit = new Set<string>();
	const asked = new Map<string, SourceGrant>();

	/** Whether a quote is open before each character, counted once: a long message has many clauses. */
	const opened: boolean[] = [false];
	const count = { double: 0, tick: 0, curly: 0, angle: 0 };
	for (let index = 0; index < marked.length; index++) {
		const char = marked[index];
		if (char === '"') count.double += 1;
		else if (char === "`") count.tick += 1;
		else if (char === "“" || char === "”") count.curly += char === "“" ? 1 : -1;
		else if (char === "«" || char === "»") count.angle += char === "«" ? 1 : -1;
		opened.push(count.double % 2 === 1 || count.tick % 2 === 1 || count.curly > 0 || count.angle > 0);
	}
	const quoteOpenAt = (at: number): boolean => opened[Math.min(Math.max(0, at), marked.length)]!;
	const inQuote = (at: number): boolean => quoted[at] === 1 || quoteOpenAt(at);
	const pastedRange = (from: number, to: number): boolean => {
		const piece = text.slice(from, to).trim();
		return piece.length > 2 && pasted.some((chunk) => chunk.includes(piece));
	};
	const stopsClause = (clause: string): boolean => [...plain(clause).matchAll(STOPS)].some((stop) => !BARE_NO.test(stop[0]));
	const turnedClause = (clause: string): boolean => [...plain(clause).matchAll(STOPS)].some((stop) => !BARE_NO.test(stop[0]) && mayAffirm(plain(clause), stop.index, stop[0]));
	const familyOf = (scope: string): string => (scope.startsWith(GITHUB) ? GITHUB : FILE);
	/** Forbidden as a whole by this message: what it asks for afterwards is only an exception when it says so. "No uses GitHub, solo mira X." */
	const closed = new Set<string>();
	/** Asks about a source, also when the task may read it already. */
	const doubtful = (source: SourceGrant): void => {
		note(source.scope, true, true);
		narrowed.add(source.scope);
		if (!asked.has(source.scope)) asked.set(source.scope, source);
	};
	const sourceOnly = (body: string): boolean => !/\p{L}/u.test(body.replace(SOURCE_AT, "").replace(LINK_NAME, "").replace(/(?<!\p{L})(?:and|or|y|e|o|ni)(?!\p{L})/giu, ""));
	interface Pending {
		readonly may: boolean;
		readonly pasted: boolean;
		readonly quoted: boolean;
		readonly stepsDoubt: boolean;
		readonly doubt: boolean;
		readonly temporary: boolean;
		readonly once?: boolean;
		readonly extent?: Extent;
		/** "Lee solo:" before the addresses. */
		readonly only?: boolean;
	}
	let pending: Pending | null = null;
	/** Asked for with a limit of its own: it is asked although the task may read it already. */
	const narrowed = new Set<string>();
	/** What the message already granted: any sentence after it may go back to it. "Lee X. Solo el README." */
	const recent = new Set<string>();
	/** The sentences typed before, that may limit an order that comes after them. `of`: the sources whose address is in it. */
	const earlier: { readonly said: string; readonly of: ReadonlySet<string | undefined> }[] = [];
	const limitedBefore = (scope: string): { readonly any: boolean; readonly near: boolean; readonly once: boolean } => {
		const own = earlier.filter((one) => one.of.size === 0 || one.of.has(scope));
		const limits = own.map((one) => limitsNext(one.said, names, scope));
		return { any: limits.includes(true), near: limits.at(-1) === true, once: own.some((one) => onlyOnce(one.said, names, scope)) };
	};
	let end = 0;
	/** The sentence before, when it gave an order: "Lee P. No a U." */
	let orderBefore = "";
	/** The line before forbade something; true when it goes on in this one: "No leas P," and U below. */
	let stopAbove: boolean | null = null;
	const sentences = marked.split(/(?<=[.!?;])\s+|[\r\n]+/);
	for (const sentence of sentences) {
		const start = marked.indexOf(sentence, end);
		end = start + sentence.length;
		if (!sentence.trim()) continue;
		const bareSentence = plain(sentence);
		const context = GOES_ON.test(bareSentence) ? `${orderBefore} ${bareSentence}` : bareSentence;
		const ordered = ORDER.test(bareSentence);
		orderBefore = ordered ? bareSentence : "";
		const sentenceSources = [...sentence.matchAll(SOURCE_AT)].length;
		const sentenceHasWords = /\p{L}/u.test(plain(sentence).replace(SOURCE_AT, "").replace(LINK_NAME, ""));
		// A report pasted beside the order is not said by the user.
		const fromPasted = !allPasted && wasPasted(text, { at: origin[start] ?? 0, raw: text.slice(origin[start] ?? 0, (origin[end - 1] ?? 0) + 1) }, pasted);
		const typed = sentenceHasWords && !fromPasted;
		const mentioned = new Set([...sentence.matchAll(SOURCE_AT)].map((match) => sources[Number(match[1])]?.grant?.scope));
		for (const scope of typed ? recent : []) {
			const ending = endingOf(sentence, names, scope);
			if (ending.extent !== "whole") note(scope, true, true);
			if (ending.extent === "part") narrowed.add(scope);
			// With the address of another source, one time is of that one.
			if (ending.once && asked.has(scope) && (sentenceSources === 0 || mentioned.has(scope))) asked.set(scope, { ...asked.get(scope)!, once: true });
		}
		/** What this sentence forbids, whatever else it says of it. */
		const stopped = new Set<string>();
		here.clear();
		/** Where a question starts: "no leas X ¿vale?" forbids before asking. One without its sign is known by its first word. */
		const asksFrom = sentence.includes("¿") ? sentence.indexOf("¿") : sentence.includes("?") && ASKS_WHY.test(bareSentence) ? 0 : Infinity;
		const turnedHere = new Set<string>();
		const onlyThese = HAS_ONLY.test(bareSentence.replace(EVERY_ONCE, " "));
		let orderSeen = false;
		let usedPending = false;
		let inner = 0;
		let before = false;
		for (const clause of sentence.split(/,\s+|\s+(?=(?:pero|aunque|but)\s)/i)) {
			const clauseAt = sentence.indexOf(clause, inner);
			inner = clauseAt + clause.length;
			const body = plain(clause.replace(/^(?:pero|aunque|but)\s+/i, ""));
			const cited = [...body.matchAll(SOURCE_AT)];
			const fromChar = origin[start + clauseAt] ?? 0;
			const toChar = origin[start + clauseAt + clause.length - 1] ?? fromChar;
			const explicitReauth = REAUTHORIZE.test(body);
			const explicitList = PLURAL_ORDER.test(body) && !procedureIntro;
			const stepsDoubt = start + clauseAt >= steps && !explicitList;
			const clausePasted = pastedRange(fromChar, toChar);
			const clauseQuoted = inQuote(start + clauseAt) || quoteOpenAt(start + clauseAt + clause.length);
			const listed = before && sourceOnly(body);
			for (const stop of forbiddenIn(clause, sources, names, context)) {
				if (clauseAt + stop.at >= asksFrom) continue;
				const at = start + clauseAt + stop.at;
				if (!allPasted && wasPasted(text, { at: origin[at]!, raw: text.slice(origin[at]!, origin[at + stop.words.length - 1]! + 1) }, pasted)) continue;
				const head = clause.slice(0, stop.at);
				const tail = clause.slice(stop.at + stop.words.length).split(/\s(?:y|and)\s/i)[0]!;
				const later = LATER.test(bareSentence.slice(0, clauseAt + stop.at).replace(EVERY_ONCE, " ")) || LATER.test(tail);
				const told = quoted[at] === 1 || (OF_ANOTHER.test(head) && !WISHES.test(plain(head)));
				const doubt = allPasted || stop.loose || later || told || sentence.includes("?") || at >= steps;
				const all = stop.scope === GITHUB || stop.scope === FILE;
				if (all) closed.add(stop.scope);
				(stop.turned ? turnedHere : stopped).add(stop.scope);
				for (const one of all ? names.filter((other) => other.startsWith(stop.scope) && (known.includes(other) || said.has(other))) : [stop.scope]) {
					note(one, false, doubt, all);
					if (TEMPORARY.test(sentence)) temporary.add(one);
					else temporary.delete(one);
				}
			}
			const stopsHere = stopsClause(clause) && clauseAt < asksFrom;
			if (stopsHere && cited.length === 0 && forbiddenIn(clause, sources, names).length === 0) {
				const turned = turnedClause(clause);
				pending = { may: turned, pasted: clausePasted, quoted: clauseQuoted, stepsDoubt, doubt: turned || allPasted || clausePasted || clauseQuoted || stepsDoubt || sentence.includes("?"), temporary: TEMPORARY.test(clause) };
				orderSeen = true;
			}
			const orderClause = !NEGATED.test(body) && (ASKS.test(body) || ALLOWS.test(body) || REAUTHORIZE.test(body) || PLURAL_ORDER.test(body)) && cited.length === 0;
			if (orderClause) {
				orderSeen = true;
				const until = clauseAt + clause.length;
				const extent = extentOf(sentence, until, until, names);
				pending = { only: HAS_ONLY.test(bareSentence.replace(EVERY_ONCE, " ")), may: true, pasted: clausePasted, quoted: clauseQuoted, stepsDoubt, doubt: allPasted || clausePasted || clauseQuoted || stepsDoubt || extent !== "whole" || sentence.includes("?"), temporary: TEMPORARY.test(clause), once: ONCE.test(plain(sentence)), extent };
			} else if (cited.length === 0 && sentenceHasWords && !sourceOnly(body)) {
				// A sentence about something else ends the order that came before it.
				if (!orderSeen) pending = null;
			}
			let granted = false;
			for (const match of cited) {
				const source = sources[Number(match[1])]!;
				const head = body.slice(0, match.index);
				const tail = body.slice(match.index + match[0].length);
				const inherited = !listed && sourceOnly(body) && pending !== null && pending.may && cited.length <= 1;
				const inheritedStop = sourceOnly(body) && pending !== null && !pending.may;
				// Before the source, an exception leaves it out. After the source, "excepto los tests" is a part of it, and then it is asked.
				const excepted = (ordered && EXCEPTION.test(head)) || ENDS_DENIED.test(tail) || (inherited && /^but\s+/i.test(clause.trimStart()));
				if (excepted) {
					// "No uses GitHub salvo X" does not forbid X.
					if (source.grant && EXCEPTION.test(head) && stopped.has(familyOf(source.grant.scope))) doubtful(source.grant);
					else if (source.grant) note(source.grant.scope, false, allPasted || clausePasted || clauseQuoted || stepsDoubt || sentence.includes("?"));
					continue;
				}
				const byOrder = inherited || inheritedStop || listed || ALLOWS.test(head) || REAUTHORIZE.test(head) || (ASKS.test(head) && !ofAnother(clause, body, match.index)) || (!/\p{L}/u.test(head.replace(SOURCE_AT, "")) && ASKS.test(tail));
				if (!byOrder && !(QUESTION.test(body) && (sentence.includes("?") || /^\P{L}*(?:y\s+)?(?:qué|cómo|cuál|cuánto|dónde)/iu.test(original(clause, body))) && !OF_ANOTHER.test(original(clause, body).slice(0, match.index).replace(/^\P{L}*\p{L}+/u, "")))) continue;
				if (NEGATED.test(head) || WITHDRAWS.test(head)) {
					// "No leas P y lee U": the order has its own verb after the one that is denied. The user says which.
					const last = head.split(/\s(?:y|e|and|pero|but)\s/iu).at(-1)!;
					if (source.grant && last !== head && !stopped.has(source.grant.scope) && !NEGATED.test(last) && !WITHDRAWS.test(last) && ORDER.test(last)) doubtful(source.grant);
					// "Lee sin los tests X" leaves out something of it, and is not a prohibition of reading it.
					if (source.grant && LEAVES_A_PART.test(head) && ASKS.test(head) && !said.has(source.grant.scope)) {
						note(source.grant.scope, true, true);
						narrowed.add(source.grant.scope);
						asked.set(source.grant.scope, source.grant);
					}
					continue;
				}
				const fromPaste = wasPasted(text, source, pasted);
				const orderPasted = inherited || inheritedStop ? pending!.pasted : clausePasted;
				if (inheritedStop) {
					usedPending = true;
					if (!source.grant || (orderPasted && !allPasted)) continue;
					note(source.grant.scope, false, allPasted || fromPaste || pending!.doubt);
					if (pending!.temporary) temporary.add(source.grant.scope);
					else temporary.delete(source.grant.scope);
					continue;
				}
				granted = true;
				if (!source.grant) continue;
				if (fromPaste && !allPasted && orderPasted) continue;
				const sourceAt = (origin[start + clauseAt] ?? fromChar) + (clause.length - body.length) + match.index;
				const quoted = inherited ? pending!.quoted : inQuote(sourceAt);
				const viaPending = inherited ? pending!.doubt : false;
				const place = clauseAt + clause.length - body.length + match.index;
				// "Solo lee X/blob/main/README.md": what may be read is that, and not the whole repository.
				const onlyThat = DEEPER.test(source.raw) && ((inherited && pending!.only === true) || HAS_ONLY.test(bareSentence.replace(EVERY_ONCE, " ")));
				const earlierSaid = limitedBefore(source.grant.scope);
				const shut = closed.has(familyOf(source.grant.scope)) && !onlyThese && !(inherited && pending!.only === true);
				const extent = onlyThat || earlierSaid.near || shut ? "part" : inherited && pending!.extent && pending!.extent !== "whole" ? pending!.extent : extentOf(sentence, place, place + match[0].length, names, source.grant.scope);
				const whether = sentence.includes("?") && WHETHER.test(bareSentence.slice(sentence.includes("¿") ? sentence.indexOf("¿") : 0, place)) && place > (sentence.includes("¿") ? sentence.indexOf("¿") : 0);
				const doubt = (!byOrder && asksOfReading(bareSentence)) || whether || earlierSaid.any || allPasted || fromPaste || orderPasted || quoted || extent !== "whole" || (inherited ? viaPending : stepsDoubt);
				note(source.grant.scope, true, doubt);
				if (extent !== "whole") narrowed.add(source.grant.scope);
				recent.add(source.grant.scope);
				if (explicitReauth && !doubt) explicit.add(source.grant.scope);
				// Named again in the same message, one time is still one time.
				asked.set(source.grant.scope, ONCE.test(plain(sentence)) || earlierSaid.once || (inherited && pending!.once) || asked.get(source.grant.scope)?.once ? { ...source.grant, once: true } : source.grant);
				if (inherited) usedPending = true;
			}
			before = granted;
		}
		// It denies or waits, speaks of reading a source that is in it, and none of the rules knew what it says: the user does.
		const goesOn: boolean = stopAbove !== null && !fromPasted && (stopAbove || sourceOnly(sentence));
		if ((typed || goesOn) && asksFrom > 0) {
			const stated = bareSentence.slice(0, asksFrom === Infinity ? undefined : asksFrom);
			const denies = DENIES_OR_WAITS.test(stated);
			const speaks = goesOn || stopped.size > 0 || PROHIBITS.test(stated) || NOTHING_OF.test(stated) || (denies && SPEAKS_OF_READING.test(stated));
			const either = EITHER.test(sentence) || (sentenceSources > 1 && ONE_OF.test(stated));
			const doubted = [...stated.matchAll(SOURCE_AT)].map((match) => sources[Number(match[1])]?.grant ?? null);
			// All of GitHub, forbidden without a verb: what the task may read already is asked about too.
			if (!stopped.has(GITHUB) && doubted.length === 0 && (SHUTS.test(stated) || (PROHIBITS.test(stated) && NAMES_ALL.test(stated)))) {
				closed.add(GITHUB);
				for (const scope of known) if (scope.startsWith(GITHUB)) doubtful({ scope, label: sourceLabel(scope) });
			}
			for (const grant of doubted) {
				if (!grant || stopped.has(grant.scope)) continue;
				if (either || turnedHere.has(grant.scope) || (speaks && !here.has(grant.scope))) doubtful(grant);
			}
			if (doubted.length > 0 && INSTEAD.test(stated)) for (const scope of recent) if (!mentioned.has(scope) && asked.has(scope)) doubtful(asked.get(scope)!);
			if (known.length > 0) {
				// Of what the task may read already, a sentence against it that no rule understood is asked about: said nothing, it would go
				// on being read. The same for one so short that it can hardly be of anything else, and for all of it when none is named.
				const back = TAKES_BACK.test(stated);
				const unread = (denies || STOPS_DOING.test(stated)) && (speaks || SPEAKS_OF_READING.test(stated) || NEXT_ORDER.test(stated) || ENTERS.test(stated));
				const length = (stated.match(/[\p{L}\d]+/gu) ?? []).length;
				const its = ITS_SOURCES.test(stated);
				// Of its permissions, with whatever verb. Those of the program that is being written are not these.
				const permits = ITS_PERMISSIONS.test(stated) && ((OF_PODA.test(stated) && !ALLOWS.test(stated)) || (back && (its || length <= 4 || TO_PODA.test(stated))));
				// Something short of all that is outside, whatever it says, unless it is asked for, it is another order or it is of sending.
				const outer = length < SHORT ? its : ITS_SOURCES.test(stated.replace(READINGS, " "));
				const shortly = outer && !SENDS.test(stated) && (BACK_FIRST.test(stated) || (LEFT_OUT.test(stated) && !ordersElse(bareSentence) && length <= SHORT * 2) || ((denies || STOPS_DOING.test(stated) || NO_MORE.test(stated)) && (length <= SHORT + 2 || TO_PODA.test(stated))) || (length <= SHORT && !ordersElse(bareSentence) && !ASKS.test(stated) && !ALLOWS.test(stated)));
				// "Si no hay permisos, devuelve 403" is of the program.
				const abroad = OUTSIDE_THING.test(stated.replace(EVERY_PERMISSION, " ")) || (ITS_PERMISSIONS.test(stated) && (length < SHORT || OF_PODA.test(stated) || TO_PODA.test(stated)));
				const withdraws = WITHDRAWS.test(stated) && (length < SHORT || its || TO_PODA.test(stated) || NEXT_ORDER.test(stated));
				const none = stopped.size === 0 && doubted.length === 0 && (AT_HOME.test(stated) || withdraws || UNDOES.test(stated) || (NO_MORE.test(stated) && OUTSIDE_THING.test(stated)) || permits || shortly || (back && ((OUTSIDE_THING.test(stated) && (EVERY_ONE.test(stated) || NONE_OF_THEM.test(stated))))) || (unread && (NEITHER.test(stated) || abroad || NAMELESS.test(stated))));
				// By its name alone, that may be a word of anything, a denial is not enough: "el fallo no está en codegraph".
				const called = speaks || back || AGAINST.test(stated);
				const against = called || denies;
				const brief = !ordersElse(bareSentence) && (stated.replace(SOURCE_AT, " ").match(/[\p{L}\d]+/gu) ?? []).length <= SHORT;
				const words = called && !none ? new Set((stated.match(/[\p{L}\d_./-]+/gu) ?? []).map((word) => word.replace(/(?<![./])[./]+$/, "").toLowerCase())) : null;
				for (const scope of known) {
					if (here.has(scope) || !(none || (mentioned.has(scope) && (against || brief)) || words?.has(plain(basename(scope)).toLowerCase()) || words?.has(scope.replace(/^\w+:/, "")))) continue;
					note(scope, true, true);
					narrowed.add(scope);
				}
			}
		}
		stopAbove = !fromPasted && (goesOn || stopped.size > 0) ? GOES_ON_BELOW.test(bareSentence) : null;
		if (typed) earlier.push({ said: sentence, of: mentioned });
		if (pending && !pending.may && !usedPending && sentenceSources === 0 && orderSeen === false && !sourceOnly(sentence)) pending = null;
		if (pending?.may && sentenceSources > 0 && usedPending) {
			// Keep the order for the next address of the same list.
		} else if (sentenceSources === 0 && !orderSeen && !sourceOnly(sentence)) {
			pending = null;
		}
	}
	const held = (scope: string): TaskAuthorization | undefined => active.find((one) => sameName(one.scope, scope));
	const already = (grant: SourceGrant): boolean => {
		const had = held(grant.scope);
		// One given for a single time ends with this message: asked for again, it is granted again.
		// And one that the user now asks for a single time takes the place of the one that did not end.
		return had !== undefined && !had.once && !grant.once && (grant.mark === undefined || had.mark === grant.mark);
	};
	const forbidden = new Set((context.constraints ?? []).flatMap((constraint) => forbiddenIn(constraint, [], names).filter((stop) => !stop.turned).map((stop) => stop.scope)));
	const isForbidden = (grant: SourceGrant): boolean => forbidden.has(grant.scope) || (!explicit.has(grant.scope) && context.authorizations?.some(a => a.scope === grant.scope && a.temporary && a.revokedAt) === true) || forbidden.has(grant.scope.startsWith(GITHUB) ? GITHUB : FILE);
	// Explicitly naming a repository by its name after a prohibition (or a temporary one) is reauthorization too.
	if (REAUTHORIZE.test(plain(text)) && !allPasted) {
		const handled = new Set(said.keys());
		const names = [...new Set(everyKnown)];
		const everyRepo = [...new Set(everyKnown)].filter((scope) => scope.startsWith(GITHUB));
		let seen = 0;
		const parts = text.split(/(?<=[.!?;])\s+|[\r\n]+/);
		for (const [index, sentence] of parts.entries()) {
			const start = text.indexOf(sentence, seen);
			seen = start + sentence.length;
			const bare = plain(sentence);
			const orders = [...bare.matchAll(new RegExp(REAUTHORIZE.source, "giu"))];
			if (orders.length === 0) continue;
			for (const scope of everyRepo) {
				if (handled.has(scope)) continue;
				const repo = scope.slice(GITHUB.length);
				const [owner, name] = repo.split("/") as [string, string];
				for (const part of [repo, name, owner].filter((one) => one && one.length > 2)) {
					const place = new RegExp(`(?<![\\p{L}\\d_/-])${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\d_/-])`, "iu").exec(sentence)?.index;
					if (place === undefined) continue;
					const at = start + place;
					if (pastedRange(at, at + 8) || inQuote(marked.length === text.length ? at : origin.indexOf(at))) break;
					// The order that speaks of it is the last one before its name; a name said first goes with the one after it.
					const order = orders.filter((one) => one.index < place).at(-1) ?? orders[0]!;
					const previous = orders[orders.indexOf(order) - 1];
					const lead = bare.slice(previous ? previous.index + previous[0].length : 0, order.index);
					const link = order.index < place ? bare.slice(order.index + order[0].length, place) : "";
					const denied = /(?<!\p{L})(?:no|nunca|jamas|tampoco|ni|don't|do not|never)\s+(?:(?:te|os|le|les|me|ya)\s+)*$/iu.test(lead);
					const around = parts.map((one) => one.replace(/https?:\/\/\S+/gi, `${OPEN}0${CLOSE}`));
					const later = around.slice(index + 1).filter((one) => /\p{L}/u.test(one)).map((one) => endingOf(one, names, scope));
					const sooner = around.slice(0, index);
					const extent = sooner.some((one) => limitsNext(one, names, scope)) || later.some((one) => one.extent === "part") ? "part" : extentOf(sentence, place, place + part.length, names, scope);
					// Nothing is granted by a sentence that also denies, asks, tells of somebody else or waits for something: the user says.
					const doubt = !denied && ((closed.has(GITHUB) && !HAS_ONLY.test(bare)) || NEGATED.test(lead) || NEGATED.test(link) || /[¿?]/.test(sentence) || LATER.test(sentence.slice(0, place)) || extent !== "whole" || later.some((one) => one.extent !== "whole") || OF_ANOTHER.test(sentence.slice(0, order.index)) || (part === owner && everyRepo.filter((one) => one.startsWith(`${GITHUB}${owner}/`)).length > 1));
					const had = (context.authorizations ?? []).find((one) => one.scope === scope);
					note(scope, !denied, doubt);
					if (!denied) {
						if (!doubt) explicit.add(scope);
						if (extent !== "whole") narrowed.add(scope);
						asked.set(scope, { scope, label: sourceLabel(scope), ...(had?.mark ? { mark: had.mark } : {}), ...(ONCE.test(bare) || later.some((one) => one.once) || sooner.some((one) => onlyOnce(one, names, scope)) ? { once: true as const } : {}) });
					}
					break;
				}
			}
		}
	}
	const [grant, ask, revoke]: [SourceGrant[], SourceGrant[], string[]] = [[], [], []];
	for (const [scope, { may, doubt, against }] of said) {
		const had = held(scope);
		const source = asked.get(scope) ?? (had ? { scope, label: sourceLabel(scope), ...(had.mark ? { mark: had.mark } : {}) } : null);
		// Forbidden without having been granted, or granted when the task already has it: nothing changes.
		if (!source || (may && !against && !narrowed.has(scope) && already(source))) continue;
		if (against || doubt || (may && isForbidden(source))) ask.push(source);
		else if (may) grant.push(source);
		else if (had) revoke.push(had.scope);
	}
	if (sources.length === 1 && sources[0]!.grant && text.trim() === sources[0]!.raw && !already(sources[0]!.grant)) ask.push(sources[0]!.grant);
	return { grant, ...(temporary.size ? { temporary: [...temporary] } : {}), ask: ask.map((one) => (held(one.scope) ? { ...one, held: true as const } : one)), revoke };
}

/** The clause with its accents, cut as `body` is. */
const original = (clause: string, body: string): string => clause.slice(clause.length - body.length);

/** Whether, between the verb and the source, the order turns to something else. "Investiga que hace" is a question without its accent. */
function ofAnother(clause: string, body: string, at: number): boolean {
	const verb = READS_LAST.exec(body.slice(0, at))?.[0].length ?? 0;
	return OF_ANOTHER.test(original(clause, body).slice(verb, at).replace(/^\s+que(?!\p{L})/iu, ""));
}

/** Writes in the task what the user granted and forbade. False when the task cannot keep it: then nothing is granted. */
export function applySources(store: PodaTaskStore | undefined, taskId: string | null, change: { readonly grant?: readonly SourceGrant[]; readonly revoke?: readonly string[]; readonly temporary?: readonly string[] }, at = new Date()): boolean {
	if (!store?.enabled || !taskId) return false;
	const task = store.getTask(taskId);
	// The name of each permission is in the task: unread, nobody knows which one is taken away.
	if (!task && change.revoke?.length) return false;
	/** Those that the task keeps of a source, whatever named them: older versions, or a task that goes on with another, gave other names. */
	const idsOf = (scope: string): readonly string[] => {
		const own = (task?.authorizations ?? []).filter((one) => (scope.startsWith(FILE) ? sameName(one.scope, scope) : one.scope === scope));
		const held = own.filter((one) => !one.revokedAt);
		const ids = [...new Set((held.length > 0 ? held : own).map((one) => one.id))];
		return ids.length > 0 ? ids : [`src-${createHash("sha256").update(scope).digest("hex").slice(0, 8)}`];
	};
	const withdrawn = (change.revoke ?? []).flatMap((scope) => idsOf(scope).map((id) => store.appendEvent(taskId, "authorization_revoked", { id, ...(change.temporary?.includes(scope) ? { temporary: true } : {}) })));
	// Nothing is granted by a message whose prohibition could not be kept.
	if (!withdrawn.every((write) => write.ok)) return false;
	const writes = [
		...(change.grant ?? []).filter(({scope}) => !change.revoke?.includes(scope)).map(({ scope, mark, once }) => store.appendEvent(taskId, "authorization", { screen: true, authorization: { id: idsOf(scope)[0]!, scope, grantedAt: at.toISOString(), ...(mark ? { mark } : {}), ...(once ? { once: true } : {}) } })),
	];
	return writes.every((write) => write.ok);
}

/** Ends what was granted for one time only. Called with the next message of the user, before what it grants. `known`: those of the task, when they were just read. Returns the scopes ended, or null when one could not be ended. */
export function endOnceSources(store: PodaTaskStore | undefined, taskId: string | null, known?: readonly TaskAuthorization[]): readonly string[] | null {
	if (!store?.enabled || !taskId) return [];
	const over = (known ?? store.getTask(taskId)?.authorizations ?? []).filter((one) => one.once && !one.revokedAt);
	const writes = over.map((one) => store.appendEvent(taskId, "authorization_revoked", { id: one.id, expired: true }));
	return writes.every((write) => write.ok) ? over.map((one) => one.scope) : null;
}
