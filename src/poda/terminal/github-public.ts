/**
 * Reads what an address of GitHub names, in public and without credentials: files, folders, releases, issues, pull requests, commits
 * and comparisons. Only GET, only the three hosts below, no token of the user, nothing is cloned or run. Whether the task may read that
 * repository is decided before coming here (`task-sources.ts`); what comes back is somebody else's text and grants nothing.
 */
import type { CapabilityGapKind, GithubTarget } from "./routing-policy.js";

export type PublicFetch = (url: string, init: { readonly method: "GET"; readonly redirect: "manual"; readonly headers: Readonly<Record<string, string>>; readonly signal: AbortSignal }) => Promise<Response>;

const HOSTS: ReadonlySet<string> = new Set(["github.com", "api.github.com", "raw.githubusercontent.com"]);
const MAX_REDIRECTS = 3;
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 10_000;
/** How long an answer is given again without asking for it, and how many are kept. */
const KEEP_MS = 10 * 60_000;
const KEEP_MAX = 60;
const MAX_TEXT = 4_000;
const MAX_PATCH = 3_000;

export type GithubReading =
	| { readonly ok: true; readonly body: Buffer; readonly size: number }
	| { readonly ok: false; readonly gap: CapabilityGapKind; readonly said: string };

/** What a turn already has, and until when GitHub said not to ask. */
export class GithubMemory {
	readonly #kept = new Map<string, { readonly at: number; readonly reading: GithubReading }>();
	blockedUntil = 0;
	requests = 0;

	get(url: string): GithubReading | null {
		const one = this.#kept.get(url);
		return one && Date.now() - one.at < KEEP_MS ? one.reading : null;
	}

	keep(url: string, reading: GithubReading): void {
		if (this.#kept.size >= KEEP_MAX) this.#kept.delete(this.#kept.keys().next().value!);
		this.#kept.set(url, { at: Date.now(), reading });
	}
}

const failed = (gap: CapabilityGapKind, said: string): GithubReading => ({ ok: false, gap, said });
const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 16);

/** What one reading took: requests to the network, bytes that arrived (once decompressed) and bytes gone through, kept ones included. */
export interface GithubTally {
	requests: number;
	received: number;
	bytes: number;
}

/** The body up to the maximum; what is left is not downloaded. */
async function bodyOf(response: Response, tally: GithubTally | undefined): Promise<{ readonly body: Buffer; readonly cut: boolean }> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = response.body?.getReader();
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.byteLength;
		if (tally) tally.received += value.byteLength;
		if (size > MAX_BYTES) {
			await reader.cancel().catch(() => {});
			return { body: Buffer.concat(chunks).subarray(0, MAX_BYTES), cut: true };
		}
	}
	return { body: Buffer.concat(chunks), cut: false };
}

async function get(address: string, memory: GithubMemory, fetcher: PublicFetch, signal: AbortSignal | undefined, tally: GithubTally | undefined): Promise<GithubReading> {
	const kept = memory.get(address);
	if (kept) return kept;
	if (address.startsWith("https://api.") && Date.now() < memory.blockedUntil) return failed("rate_limited", `GitHub no admite más consultas sin credenciales hasta las ${clock(memory.blockedUntil)} UTC`);
	const limit = AbortSignal.timeout(TIMEOUT_MS);
	const until = signal ? AbortSignal.any([signal, limit]) : limit;
	let url = address;
	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			memory.requests += 1;
			if (tally) tally.requests += 1;
			const response = await fetcher(url, { method: "GET", redirect: "manual", headers: { accept: url.startsWith("https://api.") ? "application/vnd.github+json" : "text/plain", "user-agent": "public-repository-reader" }, signal: until });
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => {});
				const next = new URL(response.headers.get("location") ?? "", url);
				if (next.protocol !== "https:" || next.username || next.password || next.port || !HOSTS.has(next.hostname)) return failed("outside_default_limit", `GitHub lleva a otro sitio (${next.hostname.slice(0, 60)}), y ahí no se sigue`);
				url = next.href;
				continue;
			}
			if (response.status === 404 || response.status === 451) {
				await response.body?.cancel().catch(() => {});
				const missing = failed("not_found_or_private", "GitHub responde que no lo hay");
				memory.keep(address, missing);
				return missing;
			}
			if (response.status === 429 || (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))) {
				await response.body?.cancel().catch(() => {});
				const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
				const wait = Number(response.headers.get("retry-after")) * 1000;
				memory.blockedUntil = Math.min(Date.now() + 3_600_000, reset > Date.now() ? reset : Date.now() + (wait > 0 ? wait : 60_000));
				return failed("rate_limited", `GitHub no admite más consultas sin credenciales hasta las ${clock(memory.blockedUntil)} UTC`);
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				return failed("temporarily_unavailable", `GitHub respondió ${response.status}`);
			}
			const declared = Number(response.headers.get("content-length"));
			const { body, cut } = await bodyOf(response, tally);
			const reading: GithubReading = { ok: true, body, size: cut ? Math.max(declared || 0, MAX_BYTES + 1) : body.length };
			memory.keep(address, reading);
			return reading;
		}
		return failed("temporarily_unavailable", "demasiadas redirecciones");
	} catch (err) {
		if (signal?.aborted) return failed("temporarily_unavailable", "lectura interrumpida");
		return failed("temporarily_unavailable", limit.aborted ? `GitHub no respondió en ${TIMEOUT_MS / 1000} s` : `no pude llegar a GitHub (${err instanceof Error ? err.name : "error"})`);
	}
}

// ── what each page says, as text ────────────────────────────────────────

type Json = Readonly<Record<string, unknown>>;
const object = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
const say = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");
const line = (value: unknown): string => say(value).split(/\r?\n/)[0]!.slice(0, 200);
const day = (value: unknown): string => say(value).slice(0, 10);
const cut = (value: unknown, max: number): string => (say(value).length > max ? `${say(value).slice(0, max)}\n[cut: ${say(value).length - max} characters more]` : say(value));

const entry = (one: Json): string => `#${say(one.number)} [${one.merged_at ? "merged" : one.draft === true ? "draft" : say(one.state)}] ${line(one.title)} · ${say(object(one.user).login)} · ${day(one.updated_at)}`;
const commit = (one: Json): string => `${say(one.sha).slice(0, 10)} ${day(object(object(one.commit).author).date)} ${line(object(one.commit).message)}`;
const release = (one: Json, max: number): string => `${say(one.tag_name)}${one.prerelease === true ? " (prerelease)" : ""} · ${day(one.published_at)}${say(one.name) && one.name !== one.tag_name ? ` · ${line(one.name)}` : ""}\n${cut(one.body, max)}`;
const changed = (one: Json): string => `${say(one.filename)} [${say(one.status)}] +${say(one.additions)} -${say(one.deletions)}${say(one.patch) ? `\n${cut(one.patch, MAX_PATCH)}` : ""}`;

interface Page {
	readonly url: string;
	readonly show: (json: unknown) => string;
}

const path = (value: string): string => value.split("/").map(encodeURIComponent).join("/");

/** The page of the API that gives a target and how it is said, or null for a file, which is read as it is. */
function pageOf(target: GithubTarget): Page | null {
	const repo = `https://api.github.com/repos/${target.owner}/${target.repo}`;
	const named = `${target.owner}/${target.repo}`;
	if (target.view === "files") return { url: `${repo}/pulls/${target.number}/files?per_page=100`, show: (json) => list(json).map(changed).join("\n\n") || "No files." };
	if (target.view === "pulls") return { url: `${repo}/pulls?state=all&sort=updated&direction=desc&per_page=20`, show: (json) => list(json).map(entry).join("\n") || "No pull requests." };
	if (target.view === "issues") return { url: `${repo}/issues?state=all&sort=updated&direction=desc&per_page=40`, show: (json) => list(json).filter((one) => !one.pull_request).map(entry).join("\n") || "No issues among the latest 40 changes." };
	if (target.view === "commits") return { url: `${repo}/commits?per_page=30${target.ref ? `&sha=${encodeURIComponent(target.ref)}` : ""}${target.path ? `&path=${encodeURIComponent(target.path)}` : ""}`, show: (json) => list(json).map(commit).join("\n") || "No commits." };
	if (target.view === "tags") return { url: `${repo}/tags?per_page=50`, show: (json) => list(json).map((one) => `${say(one.name)} ${say(object(one.commit).sha).slice(0, 10)}`).join("\n") || "No tags." };
	if (target.view === "releases") return { url: `${repo}/releases?per_page=10`, show: (json) => list(json).map((one) => release(one, 1_200)).join("\n\n") || "No releases." };
	if (target.view === "compare") {
		return {
			url: `${repo}/compare/${path(target.span ?? "")}`,
			show: (json) => {
				const all = object(json);
				return [`${say(all.status)} · ${say(all.total_commits)} commits`, list(all.commits).slice(0, 50).map(commit).join("\n"), list(all.files).slice(0, 100).map(changed).join("\n\n")].filter(Boolean).join("\n\n");
			},
		};
	}
	if (target.sha) {
		return {
			url: `${repo}/commits/${target.sha}`,
			show: (json) => [`${say(object(json).sha)} · ${say(object(object(object(json).commit).author).name)} · ${day(object(object(object(json).commit).author).date)}`, cut(object(object(json).commit).message, MAX_TEXT), list(object(json).files).slice(0, 100).map(changed).join("\n\n")].join("\n\n"),
		};
	}
	if (target.tag) return { url: `${repo}/releases/tags/${path(target.tag)}`, show: (json) => release(object(json), 30_000) };
	if (target.path !== undefined && target.view !== "tree") return null;
	return {
		url: `${repo}/contents/${target.path ? path(target.path) : ""}${target.ref ? `?ref=${encodeURIComponent(target.ref)}` : ""}`,
		show: (json) => {
			const entries = list(json).sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir"));
			const shown = entries.slice(0, 200).map((one) => (one.type === "dir" ? `${say(one.name)}/` : `${say(one.name)}  ${say(one.size)} B`));
			return [`${named}${target.path ? `/${target.path}` : ""}: ${entries.length} entries`, ...shown, ...(entries.length > shown.length ? [`[${entries.length - shown.length} more]`] : [])].join("\n");
		},
	};
}

const rawUrl = (target: GithubTarget, file: string): string => `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${path(target.ref ?? "HEAD")}/${path(file)}`;

/** Reads one target. `kind` tells the latest release and an issue from a pull request, which the target alone does not. Never throws. */
export async function readGithub(kind: string, target: GithubTarget, options: { readonly memory: GithubMemory; readonly fetcher: PublicFetch; readonly signal?: AbortSignal; readonly tally?: GithubTally; readonly commentId?: string }): Promise<GithubReading> {
	const fetched = async (url: string): Promise<GithubReading> => {
		const reading = await get(url, options.memory, options.fetcher, options.signal, options.tally);
		if (options.tally && reading.ok) options.tally.bytes += reading.body.length;
		return reading;
	};
	const asText = (reading: GithubReading, show: (json: unknown) => string): GithubReading => {
		if (!reading.ok) return reading;
		if (reading.size > reading.body.length) return failed("outside_default_limit", "la respuesta de GitHub pasa de 1 MB: pide algo más concreto");
		try {
			const body = Buffer.from(show(JSON.parse(reading.body.toString("utf8"))), "utf8");
			return { ok: true, body, size: body.length };
		} catch {
			return failed("temporarily_unavailable", "GitHub respondió algo que no entiendo");
		}
	};
	const repo = `https://api.github.com/repos/${target.owner}/${target.repo}`;
	// One comment by its id: the page of comments is the one the issue already downloaded when it is kept in memory.
	if (options.commentId && target.number !== undefined) {
		const wanted = Number(options.commentId);
		const asComment = (one: Json, id: string): GithubReading => {
			const iface = `Comment #${id} · ${say(object(one.user).login)} · ${day(one.created_at)} · issue #${target.number}`;
			const body = Buffer.from(`${iface}\n\n${say(one.body)}`, "utf8");
			return { ok: true, body, size: body.length };
		};
		const listUrl = `${repo}/issues/${target.number}/comments?per_page=20`;
		const raw = await fetched(listUrl);
		if (raw.ok && raw.size > raw.body.length) return failed("outside_default_limit", "la respuesta de GitHub pasa de 1 MB: pide algo más concreto");
		if (raw.ok) {
			try {
				const found = list(JSON.parse(raw.body.toString("utf8"))).find((one) => Number(one.id) === wanted);
				if (found) return asComment(found, String(wanted));
			} catch {
				return failed("temporarily_unavailable", "GitHub respondió algo que no entiendo");
			}
		} else if (raw.gap !== "not_found_or_private") return raw;
		const single = await fetched(`${repo}/issues/comments/${wanted}`);
		if (!single.ok) return single;
		if (single.size > single.body.length) return failed("outside_default_limit", "la respuesta de GitHub pasa de 1 MB: pide algo más concreto");
		try {
			const one = object(JSON.parse(single.body.toString("utf8")));
			if (one.id === undefined || Number(one.id) !== wanted) return failed("not_found_or_private", "GitHub responde que no lo hay");
			// The id is of the whole repository: a comment of another issue is not given as if it were of this one.
			const issue = /\/issues\/(\d+)\/?$/.exec(say(one.issue_url))?.[1] ?? /\/(?:issues|pull)\/(\d+)(?:#|$)/.exec(say(one.html_url))?.[1];
			if (issue === undefined || Number(issue) !== target.number) return failed("not_found_or_private", issue === undefined ? "GitHub no dice de qué incidencia es ese comentario" : `ese comentario es de la incidencia #${issue}, no de la #${target.number}`);
			return asComment(one, String(wanted));
		} catch {
			return failed("temporarily_unavailable", "GitHub respondió algo que no entiendo");
		}
	}
	if (target.number !== undefined && !target.view) {
		const pull = kind === "pull_request";
		let comments = 0;
		const about = asText(await fetched(`${repo}/${pull ? "pulls" : "issues"}/${target.number}`), (json) => {
			const one = object(json);
			comments = pull ? 0 : Number(one.comments) || 0;
			const size = pull ? `\n${say(one.commits)} commits, ${say(one.changed_files)} files, +${say(one.additions)} -${say(one.deletions)} · ${say(object(one.head).label)} → ${say(object(one.base).label)}` : "";
			return `${entry(one)}${size}\n\n${cut(one.body, 12_000)}`;
		});
		if (!about.ok || comments === 0) return about;
		const talk = asText(await fetched(`${repo}/issues/${target.number}/comments?per_page=20`), (json) =>
			list(json)
				.map((one) => {
					const id = say(one.id);
					const body = say(one.body);
					const shown = body.length > 2_000 ? `${body.slice(0, 2_000)}\n[cut: ${body.length - 2_000} characters more; full comment: look "https://github.com/${target.owner}/${target.repo}/issues/${target.number}#issuecomment-${id}"]` : body;
					return `${say(object(one.user).login)} · ${day(one.created_at)} · comment #${id}\n${shown}`;
				})
				.join("\n\n"),
		);
		const body = Buffer.concat([about.body, Buffer.from(talk.ok ? `\n\nComments (${Math.min(20, comments)} of ${comments}):\n\n${talk.body.toString("utf8")}` : `\n\n[${comments} comments not read: ${talk.said}]`)]);
		return { ok: true, body, size: body.length };
	}
	if (kind === "release" && !target.view && !target.tag) return asText(await fetched(`${repo}/releases/latest`), (json) => release(object(json), 30_000));
	const page = pageOf(target);
	if (!page) return fetched(rawUrl(target, target.path!));
	const shown = asText(await fetched(page.url), page.show);
	// The front page: what there is and what it says of itself.
	if (!shown.ok || kind !== "repository" || target.view) return shown;
	const name = /^(readme(?:\.(?:md|rst|txt|markdown))?) {2}\d+ B$/im.exec(shown.body.toString("utf8"))?.[1];
	const readme = name ? await fetched(rawUrl(target, name)) : null;
	const body = readme?.ok ? Buffer.concat([shown.body, Buffer.from(`\n\n${name}:\n\n`), readme.body]) : shown.body;
	return { ok: true, body, size: body.length };
}

/** The network, or in a test without its own, nothing: a test never leaves this computer. */
export const publicFetch: PublicFetch = (url, init) => (process.env.NODE_TEST_CONTEXT ? Promise.reject(new Error("no network in a test")) : fetch(url, init));
