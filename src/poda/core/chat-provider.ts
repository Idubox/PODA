/**
 * PODA Core — one request to a model in the "chat completions" format, which several providers share. No brand is assumed: the address and
 * the model come from the user's configuration.
 *
 * An answer counts only when it came whole. One that was cut is not completed, guessed nor asked for again.
 */
import { classifyStructuredEnvelopeError } from "../../summary.js";
import type { FailureOrigin, StructuredErrorClass } from "../../types.js";
import { readPodaUsageReport } from "../p07-5-usage-report.js";
import { TOKEN_ACCOUNTING_VERSION, type TokenAccount } from "../terminal/token-accounting.js";
import { CORE_HARNESS } from "./config.js";
import { hideKey, WireError, type Transport } from "./transport.js";

export interface ToolCall {
	readonly id: string;
	readonly name: string;
	/** As the model wrote them: they may not be JSON. */
	readonly args: string;
}
export type Message =
	| { readonly role: "system" | "user"; readonly content: string }
	| { readonly role: "assistant"; readonly content: string; readonly calls: readonly ToolCall[] }
	| { readonly role: "tool"; readonly call: string; readonly content: string };
export interface ToolSpec {
	readonly name: string;
	readonly description: string;
	readonly parameters: Readonly<Record<string, unknown>>;
}
export interface ModelRequest {
	readonly model: string;
	readonly effort: string | null;
	readonly messages: readonly Message[];
	/** None: it can only answer. */
	readonly tools: readonly ToolSpec[];
	readonly maxAnswerTokens: number;
	readonly signal: AbortSignal;
}
export interface ModelAnswer {
	readonly text: string;
	readonly calls: readonly ToolCall[];
	readonly finish: "stop" | "tools" | "length" | "filtered";
	readonly servedModel: string | null;
	readonly account: TokenAccount | null;
	/** It said what it cost, and it does not add up: `account` is then null. */
	readonly doubtfulUsage?: true;
}
export type ModelProvider = (request: ModelRequest) => Promise<ModelAnswer>;

export class ProviderError extends Error {
	constructor(
		message: string,
		/** Nobody knows whether the model worked: it may have been charged. */
		readonly uncertain: boolean,
		readonly errorClass: StructuredErrorClass,
		readonly failureOrigin: FailureOrigin,
		/** What had come of the text. */
		readonly partial = "",
		readonly sent = true,
	) {
		super(message);
	}
}

const MAX_ANSWER_BYTES = 8_000_000;
const MAX_ERROR_CHARS = 400;
const MAX_CALLS = 32;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * This format counts the cache inside the input and the reasoning inside the output. Some providers count the cache apart: it is seen when it
 * is larger than the input, or when their total only fits that way. A figure that is not there stays unknown.
 */
export function chatAccount(usage: unknown): TokenAccount | null {
	if (!isRecord(usage)) return null;
	const inputTotal = count(usage.prompt_tokens);
	const output = count(usage.completion_tokens);
	if (inputTotal === null && output === null) return null;
	// A part of something that is not said would be taken for all of it.
	const cacheRead = inputTotal === null ? null : ((isRecord(usage.prompt_tokens_details) ? count(usage.prompt_tokens_details.cached_tokens) : null) ?? count(usage.cache_read_input_tokens));
	const cacheWrite = inputTotal === null ? null : count(usage.cache_creation_input_tokens);
	const reasoning = output !== null && isRecord(usage.completion_tokens_details) ? count(usage.completion_tokens_details.reasoning_tokens) : null;
	const beside = (cacheRead ?? 0) + (cacheWrite ?? 0);
	const apart = inputTotal !== null && beside > 0 && (beside > inputTotal || usage.total_tokens === inputTotal + (output ?? 0) + beside);
	return {
		version: TOKEN_ACCOUNTING_VERSION,
		harness: CORE_HARNESS,
		// Without a word about the cache, how much was new is not known: the total says it apart.
		newInput: apart ? inputTotal : inputTotal === null || cacheRead === null ? null : Math.max(0, inputTotal - cacheRead),
		inputTotal,
		cacheRead,
		cacheWrite,
		outputVisible: output === null ? null : Math.max(0, output - (reasoning ?? 0)),
		reasoning,
		costUsd: null,
		costOrigin: null,
		cacheAccounting: apart ? "separate" : "inclusive",
		reasoningAccounting: "inclusive",
	};
}

const DONE = "[DONE]";

/** What the reader of the broker does not look at: more reasoning than output, and a cache that does not fit in the input that the total puts it in. */
function contradicts(usage: unknown): boolean {
	if (!isRecord(usage)) return false;
	const [input, output, total] = [usage.prompt_tokens, usage.completion_tokens, usage.total_tokens].map(count);
	const reasoning = isRecord(usage.completion_tokens_details) ? (usage.completion_tokens_details.reasoning_tokens ?? null) : null;
	if (reasoning !== null && (!Number.isSafeInteger(reasoning) || (reasoning as number) < 0 || (output !== null && (reasoning as number) > output!))) return true;
	if (input === null || total === null) return false;
	const cached = (isRecord(usage.prompt_tokens_details) ? count(usage.prompt_tokens_details.cached_tokens) : null) ?? count(usage.cache_read_input_tokens) ?? 0;
	return total === input! + (output ?? 0) && cached + (count(usage.cache_creation_input_tokens) ?? 0) > input!;
}

/**
 * What a whole answer cost, by all that it said of it and not only by the last thing: a report that contradicts itself, or another one, or
 * that came before the end of the text, is no figure. It is read by the same code as in the broker of the missions. `doubtful`: it said
 * something, and it cannot be used.
 */
export function chatUsage(events: readonly string[], usage: unknown): { readonly account: TokenAccount | null; readonly doubtful: boolean } {
	if (contradicts(usage)) return { account: null, doubtful: true };
	const raw = events.map((event) => `data: ${event.replace(/[\r\n]+/g, " ")}`).join("\n");
	// Most say it once; some, again and again with what there is so far.
	const reports = (["single", "cumulative"] as const).map((counting) => readPodaUsageReport(raw, { counting, cachePolicy: "conservative", bodyBytes: 0, maxBytesPerToken: 1, streamEnded: true, truncated: false }));
	if (reports.some((report) => report.usable)) return { account: chatAccount(usage), doubtful: false };
	const [once] = reports as [(typeof reports)[number], ...typeof reports];
	// Only one of the two figures, said at the end: what is there is true, and the other one is not known.
	const last = events.filter((event) => event !== DONE).at(-1);
	if ((once.input === null) !== (once.output === null) && last !== undefined && (JSON.parse(last) as { usage?: unknown }).usage) return { account: chatAccount(usage), doubtful: false };
	return { account: null, doubtful: once.reports > 0 || usage !== null };
}

function bodyOf(request: ModelRequest): string {
	return JSON.stringify({
		model: request.model,
		stream: true,
		stream_options: { include_usage: true },
		max_tokens: request.maxAnswerTokens,
		...(request.effort ? { reasoning_effort: request.effort } : {}),
		messages: request.messages.map((message) => {
			if (message.role === "tool") return { role: "tool", tool_call_id: message.call, content: message.content };
			if (message.role !== "assistant") return { role: message.role, content: message.content };
			return { role: "assistant", content: message.content || null, ...(message.calls.length > 0 ? { tool_calls: message.calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.args } })) } : {}) };
		}),
		...(request.tools.length > 0 ? { tools: request.tools.map((tool) => ({ type: "function", function: tool })) } : {}),
	});
}

/** The answer as it is put together from its pieces. */
class Assembly {
	text = "";
	finish: string | null = null;
	model: string | null = null;
	/** The last thing that it said of what it cost, and all the events, to look at one with the others. */
	usage: unknown = null;
	readonly events: string[] = [];
	done = false;
	readonly #calls = new Map<number, { id: string; name: string; args: string }>();

	add(text: string): void {
		if (this.done) {
			// It had ended: nothing of what comes is of the answer, and what it said that it cost is in doubt.
			if (text !== DONE) this.events.push(text);
			return;
		}
		if (text === DONE) {
			this.done = true;
			this.events.push(text);
			return;
		}
		const value: unknown = JSON.parse(text);
		if (!isRecord(value)) return;
		this.events.push(text);
		if (isRecord(value.error)) throw value.error;
		if (typeof value.model === "string" && value.model) this.model = value.model;
		this.usage = value.usage ?? this.usage;
		const choice = Array.isArray(value.choices) ? value.choices[0] : undefined;
		if (!isRecord(choice)) return;
		const part = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : {};
		this.text += textOf(part.content);
		if (Array.isArray(part.tool_calls)) {
			for (const [position, one] of part.tool_calls.entries()) {
				if (!isRecord(one)) continue;
				const index = typeof one.index === "number" ? one.index : position;
				const call = this.#calls.get(index) ?? { id: "", name: "", args: "" };
				const fn = isRecord(one.function) ? one.function : {};
				call.id ||= textOf(one.id);
				call.name ||= textOf(fn.name);
				call.args += textOf(fn.arguments);
				if (!this.#calls.has(index) && this.#calls.size >= MAX_CALLS) throw { message: "too many tool calls in one answer" };
				this.#calls.set(index, call);
			}
		}
		// Some send it empty again with what it cost.
		if (typeof choice.finish_reason === "string" && choice.finish_reason) this.finish = choice.finish_reason;
	}

	calls(): readonly ToolCall[] {
		return [...this.#calls].sort(([a], [b]) => a - b).map(([index, call]) => ({ ...call, id: call.id || `call-${index}` }));
	}
}

/** Null: a reason that is not of this format, or that asks for tools and names none. It is not taken for a good end. */
function finishOf(reason: string, withCalls: boolean): ModelAnswer["finish"] | null {
	if (reason === "length") return "length";
	if (reason === "content_filter") return "filtered";
	// Some say "stop" also when they ask for tools.
	if (reason === "stop") return withCalls ? "tools" : "stop";
	return (reason === "tool_calls" || reason === "function_call") && withCalls ? "tools" : null;
}

export function chatProvider(params: { readonly endpoint: string; readonly transport: Transport; readonly key: string }): ModelProvider {
	const refused = (error: unknown, status: number | undefined, uncertain: boolean, partial = ""): ProviderError => {
		const record = isRecord(error) ? error : {};
		const said = hideKey(textOf(record.message) || textOf(error), params.key).slice(0, MAX_ERROR_CHARS);
		const { errorClass, failureOrigin } = classifyStructuredEnvelopeError({ ...(status !== undefined ? { status } : {}), code: textOf(record.code), type: textOf(record.type), message: said });
		return new ProviderError([status !== undefined ? `El proveedor respondió ${status}` : "El proveedor cortó la respuesta", said].filter(Boolean).join(": "), uncertain, errorClass, failureOrigin, partial);
	};
	return async (request) => {
		let answer;
		try {
			answer = await params.transport({ endpoint: params.endpoint, body: bodyOf(request), signal: request.signal });
		} catch (err) {
			if (!(err instanceof WireError)) throw err;
			throw new ProviderError(`No hubo respuesta del proveedor: ${err.message}`, err.sent, "PROVIDER_UNAVAILABLE", "provider_or_account", "", err.sent);
		}
		const whole = new Assembly();
		const decoder = new TextDecoder();
		const streamed = /event-stream/i.test(answer.contentType);
		const ok = answer.status >= 200 && answer.status < 300;
		let pending = "";
		let data: string[] = [];
		let bytes = 0;
		const event = (): void => {
			if (data.length === 0) return;
			const text = data.join("\n");
			data = [];
			whole.add(text.trim());
		};
		const line = (row: string): void => {
			if (row === "") event();
			else if (row.startsWith("data:")) data.push(row.slice(5).replace(/^ /, ""));
		};
		try {
			for await (const chunk of answer.body) {
				bytes += chunk.byteLength;
				if (bytes > MAX_ANSWER_BYTES) throw { message: "the answer is too large" };
				// A letter or a line may be split between two pieces.
				pending += decoder.decode(chunk, { stream: true });
				if (!streamed || !ok) continue;
				const rows = pending.split(/\r\n|\n|\r(?!$)/);
				pending = rows.pop()!;
				for (const row of rows) line(row);
			}
			pending += decoder.decode();
			if (!ok) {
				let error: unknown = pending;
				try {
					const parsed: unknown = JSON.parse(pending);
					error = isRecord(parsed) && parsed.error !== undefined ? parsed.error : parsed;
				} catch {
					// As it came.
				}
				// It answered that it would not do it. A failure of its own may come after the work was done.
				throw refused(error, answer.status, answer.status >= 500);
			}
			if (streamed) {
				for (const row of pending.split(/\r?\n/)) line(row);
				event();
			} else {
				whole.add(pending);
				whole.done = true;
			}
		} catch (err) {
			if (err instanceof ProviderError) throw err;
			if (request.signal.aborted) throw request.signal.reason;
			if (err instanceof WireError) throw new ProviderError(`Se cortó la conexión con el proveedor: ${err.message}`, true, "PROVIDER_UNAVAILABLE", "provider_or_account", whole.text);
			if (err instanceof SyntaxError) throw new ProviderError("El proveedor mandó algo que no se puede leer.", true, "HARNESS_ERROR_ENVELOPE", "provider_or_account", whole.text);
			throw refused(err, undefined, true, whole.text);
		}
		// Both: the reason it ended, and the mark behind which nothing else comes, such as what it cost.
		if (whole.finish === null || !whole.done) throw new ProviderError("La respuesta del proveedor terminó antes de tiempo.", true, "PROVIDER_UNAVAILABLE", "provider_or_account", whole.text);
		const calls = whole.calls();
		const finish = finishOf(whole.finish, calls.length > 0);
		if (finish === null) throw new ProviderError("El proveedor terminó por un motivo que PODA no conoce, así que no doy la respuesta por buena.", true, "HARNESS_ERROR_ENVELOPE", "provider_or_account", whole.text);
		const { account, doubtful } = chatUsage(whole.events, whole.usage);
		return {
			text: whole.text,
			calls,
			finish,
			servedModel: whole.model,
			account,
			...(doubtful ? { doubtfulUsage: true as const } : {}),
		};
	};
}
