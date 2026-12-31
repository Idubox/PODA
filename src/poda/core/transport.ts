/**
 * PODA Core — the way out to a provider, and the only place that holds the key. Everything that comes back from here, errors included, is
 * without it.
 */
import { redactSecretsInText } from "../../security-scan.js";

export interface WireRequest {
	readonly endpoint: string;
	readonly body: string;
	readonly signal: AbortSignal;
}
export interface WireAnswer {
	readonly status: number;
	readonly contentType: string;
	readonly body: AsyncIterable<Uint8Array>;
}
export type Transport = (request: WireRequest) => Promise<WireAnswer>;

/** `sent` false: it certainly did not reach the provider. Otherwise nobody knows, and it may have been charged. */
export class WireError extends Error {
	constructor(
		message: string,
		readonly sent: boolean,
	) {
		super(message);
	}
}

/** No connection was made: there was nobody to charge for anything. */
const NEVER_LEFT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "bad port"]);

function withoutKey(text: string, key: string): string {
	const clean = key.length >= 4 ? text.replaceAll(key, "[REDACTED]").replaceAll(encodeURIComponent(key), "[REDACTED]") : text;
	return clean;
}
/**
 * All the keys first, and then whatever looks like a secret: that one leaves the ends of what it hides, and a key that went by it is no
 * longer found. The longest first, since one may have another inside.
 */
export const hideKeys = (text: string, keys: readonly string[]): string => redactSecretsInText([...keys].sort((a, b) => b.length - a.length).reduce(withoutKey, text));
export const hideKey = (text: string, key: string): string => hideKeys(text, [key]);

/** `key` empty: a provider of this machine that asks for none. */
export function httpTransport(key: string): Transport {
	return async ({ endpoint, body, signal }) => {
		let answer: Response;
		try {
			answer = await fetch(endpoint, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "text/event-stream, application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
				body,
				signal,
				// Followed, it would take the project's text, and maybe the key, to a place that nobody was shown.
				redirect: "error",
				credentials: "omit",
				cache: "no-store",
			});
		} catch (err) {
			if (signal.aborted) throw signal.reason;
			const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause;
			const why = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : "";
			const said = [err instanceof Error ? err.message : String(err), why].filter(Boolean).join(": ");
			throw new WireError(hideKey(said, key), !NEVER_LEFT.has(why));
		}
		const stream = answer.body;
		return {
			status: answer.status,
			contentType: answer.headers.get("content-type") ?? "",
			body: (async function* () {
				if (!stream) return;
				try {
					for await (const chunk of stream) yield chunk as Uint8Array;
				} catch (err) {
					if (signal.aborted) throw signal.reason;
					throw new WireError(hideKey(err instanceof Error ? err.message : String(err), key), true);
				}
			})(),
		};
	};
}
