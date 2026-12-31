import type { FailureOrigin, ProtocolAnomalyCode, StructuredErrorClass } from "./types.js";

export interface SummaryOutcome {
	summary: string;
	protocolError?: string;
	anomalyCode?: ProtocolAnomalyCode;
	errorClass?: StructuredErrorClass;
	failureOrigin?: FailureOrigin;
	reportedModel?: string;
	emptyOutput: boolean;
	/** Set when the run ended well for its CLI but the summary is not a finished answer. */
	incomplete?: string;
}

/** The summary as a caller must read it: an unfinished one says so before its text. */
export const describeOutcome = (outcome: SummaryOutcome): string =>
	outcome.incomplete ? `[INCOMPLETE: ${outcome.incomplete}]\n\n${outcome.summary}` : outcome.summary;

/**
 * Why the last thing the model did is not a final answer. A warning and not a
 * failure: some workers finish the job and then close with one more command.
 */
const NO_FINAL_ANSWER = "the worker stopped after using a tool, without a final message. The text below was written before that: check the work itself";
const CUT_ANSWER = "the model hit its length limit, so the text below is cut";
const ABORTED_ANSWER = "the run was aborted before finishing";

const EMPTY_ANSWER = "the model closed without a final message. The text below was written before that: check the work itself";

/** Why an assistant closure is not a final answer, or undefined when it is one. `text`: what that closure says. */
export function assistantClosureIncomplete(stopReason: unknown, text: string): string | undefined {
	if (stopReason === "toolUse") return NO_FINAL_ANSWER;
	if (stopReason === "aborted") return ABORTED_ANSWER;
	if (stopReason === "length" || stopReason === "max_tokens") return CUT_ANSWER;
	return stopReason === "stop" && !text.trim() ? EMPTY_ANSWER : undefined;
}

/** The text blocks of one message are one message: a later block does not erase an earlier finding. */
export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const c of content) {
		if (c && typeof c === "object" && (c as Record<string, unknown>).type === "text") {
			const txt = (c as Record<string, unknown>).text;
			if (typeof txt === "string" && txt) texts.push(txt);
		}
	}
	return texts.join("\n");
}

function unfinishedReason(lines: string[]): string | undefined {
	const ended = (reason: unknown): string | undefined => (reason === "aborted" ? ABORTED_ANSWER : reason === "length" || reason === "max_tokens" ? CUT_ANSWER : undefined);
	let stepReason: unknown;
	let silent = false;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (!lines[i].startsWith("{")) continue;
		let event: any;
		try {
			event = JSON.parse(lines[i]);
		} catch {
			continue;
		}
		// Claude and the CLIs that copy its format close with one `result`.
		if (event?.type === "result") {
			if (typeof event.result === "string" && !event.result.trim() && event.is_error !== true) silent = true;
			else return ended(event.stop_reason);
			const reason = ended(event.stop_reason);
			if (reason) return reason;
			continue;
		}
		// Nothing in its closure: the last thing it did says whether it had answered before.
		if (silent && event?.type === "assistant") {
			const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
			return blocks.at(-1)?.type === "tool_use" ? NO_FINAL_ANSWER : undefined;
		}
		// Pi writes whole messages and closes each turn with turn_end: the last assistant closure decides.
		if ((event?.type === "message_end" || event?.type === "turn_end") && event.message?.role === "assistant") {
			return assistantClosureIncomplete(event.message.stopReason, contentText(event.message.content));
		}
		// OpenCode closes each step after its texts and tools.
		if (event?.type === "step_finish") stepReason ??= event.part?.reason;
		else if (event?.type === "tool_use" && event.part) return NO_FINAL_ANSWER;
		else if (event?.type === "text" && event.part && String(event.part.text ?? "").trim()) return ended(stepReason);
	}
	return undefined;
}

interface EnvelopeErrorSignal {
	status?: number;
	code?: string;
	type?: string;
	message?: string;
}

/**
 * Whether a limit is said of seconds or minutes: "quota exceeded for requests per minute" is asking too often, and the account
 * still has its quota. A window of days, a credit or a plan that ran out, said in the same text, is worth more.
 */
export const saysShortWindow = (text: string): boolean =>
	/\b(?:per|a|each|por|al?)[ _-]?(?:second|sec|minute|min|segundo|minuto)\b|\/\s?(?:s|sec|min|minute)\b|\b(?:rpm|tpm|rps)\b|\b(?:retry|try again|reintenta\w*)\b[^.\n]{0,24}?\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|segundos?)\b/i.test(text) &&
	!/\b(?:dai|week|month)ly\b|\b5[- ]?h(?:ours?)?\b|\bper[ _-]?(?:day|week|month)\b|insufficient[_ ](?:quota|credit)|credit balance|billing|usage limit|out of quota|cuota agotada|sin (?:cuota|saldo)/i.test(text);

export function classifyStructuredEnvelopeError(signal: EnvelopeErrorSignal): {
	errorClass: StructuredErrorClass;
	failureOrigin: FailureOrigin;
} {
	const status = typeof signal.status === "number" ? signal.status : undefined;
	const code = (signal.code || "").toLowerCase();
	const errType = (signal.type || "").toLowerCase();
	const msg = (signal.message || "").toLowerCase();

	// Context exhaustion is the provider's answer about the request size, not a quota or CLI fault.
	if (
		/context_length|context_window|prompt_too_long|too_many_tokens|max_tokens_exceeded/.test(code) ||
		/context_length|context_window/.test(errType) ||
		/\b(?:context length|context window|context_length_exceeded|prompt (?:is )?too long|too many tokens|input is too long|maximum context)\b/i.test(msg)
	) {
		return { errorClass: "CONTEXT_LENGTH_EXCEEDED", failureOrigin: "provider_or_account" };
	}
	// A window, credit or quota that ran out is not the same as asking too often: only the first one exhausts the account.
	const quotaWords = /\b(?:dai|week|month)ly limit|\b5[- ]?h(?:ours?)? limit|quota exceeded|quota exhausted|insufficient[_ ]quota|usage limit|credit balance|billing hard limit|out of quota|hit your limit|cuota agotada|sin cuota|sin saldo\b/i;
	const quotaStructured = /insufficient_quota|quota|usage_limit|credit|billing/.test(code) || /quota|insufficient_quota/.test(errType);
	const rateStructured = /rate_?limit|too_?many_requests|throttl/.test(code) || /rate_?limit|too_?many_requests|throttl/.test(errType);
	if (saysShortWindow(msg) && !/insufficient_quota|usage_limit|credit|billing/.test(`${code} ${errType}`) && (quotaStructured || rateStructured || status === 429 || quotaWords.test(msg))) {
		return { errorClass: "RATE_LIMITED", failureOrigin: "provider_or_account" };
	}
	if (quotaStructured || (quotaWords.test(msg) && (rateStructured || status === 429))) {
		return { errorClass: "QUOTA_EXHAUSTED", failureOrigin: "provider_or_account" };
	}
	if (rateStructured || status === 429) {
		return { errorClass: "RATE_LIMITED", failureOrigin: "provider_or_account" };
	}
	if (
		status === 401 ||
		/unauth|invalid_api_key|auth|token_expired|oauth/.test(code) ||
		/authentication|auth_error/.test(errType)
	) {
		return { errorClass: "AUTH_EXPIRED", failureOrigin: "provider_or_account" };
	}
	if (
		status === 403 ||
		/model_not_in_plan|permission_denied|forbidden|unsupported_model|model_not_found|model_unavailable|model_not_available/.test(code)
	) {
		return { errorClass: "MODEL_NOT_IN_PLAN", failureOrigin: "provider_or_account" };
	}
	if (
		(typeof status === "number" && status >= 500 && status < 600) ||
		/overloaded|service_unavailable|bad_gateway|gateway_timeout/.test(code) ||
		/overloaded/.test(errType)
	) {
		return { errorClass: "PROVIDER_UNAVAILABLE", failureOrigin: "provider_or_account" };
	}

	// A bare "429" in prose is only a mention: it must not become an exhausted account.
	if (quotaWords.test(msg)) {
		return { errorClass: "QUOTA_EXHAUSTED", failureOrigin: "provider_or_account" };
	}
	if (/\b(?:rate limit|too many requests|throttl\w*)\b/i.test(msg)) {
		return { errorClass: "RATE_LIMITED", failureOrigin: "provider_or_account" };
	}
	if (/\b(?:unauthorized|authentication failed|invalid api key|token expired|re-?authenticate|oauth.*expired|401)\b/i.test(msg)) {
		return { errorClass: "AUTH_EXPIRED", failureOrigin: "provider_or_account" };
	}
	// "Model unavailable" is the provider's answer about one of its models, not a broken CLI: OpenCode reports a provider that
	// ran out this way, and taking it for the CLI's fault blocked every model of that CLI.
	if (/\b(?:model_not_in_plan|not in your plan|model not found|unsupported model|model (?:is )?(?:unavailable|not available)|no such model|unknown model|403)\b/i.test(msg)) {
		return { errorClass: "MODEL_NOT_IN_PLAN", failureOrigin: "provider_or_account" };
	}
	if (
		/\b(?:service unavailable|overloaded|bad gateway|gateway timeout|provider not available|5\d\d)\b/i.test(msg) ||
		/\bconnection\s+(?:error|failed|lost|closed|reset|refused)\b|socket hang up|\bECONN[A-Z]*\b|\bETIMEDOUT\b|\bENOTFOUND\b|\bEAI_AGAIN\b|fetch failed|stream\s+(?:error|ended|closed|failed)/i.test(msg)
	) {
		return { errorClass: "PROVIDER_UNAVAILABLE", failureOrigin: "provider_or_account" };
	}

	return { errorClass: "HARNESS_ERROR_ENVELOPE", failureOrigin: "cli_protocol" };
}

function extractEnvelopeSignalFromObject(obj: unknown, fallbackMessage?: string): EnvelopeErrorSignal {
	if (!obj || typeof obj !== "object") {
		return { message: fallbackMessage };
	}
	const rec = obj as Record<string, unknown>;
	const data = rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : undefined;
	const rawStatus = rec.status ?? rec.statusCode ?? data?.status ?? data?.statusCode;
	const rawCode = rec.code ?? data?.code ?? rec.name;
	const rawType = rec.type ?? data?.type;
	const rawMsg = data?.message ?? rec.message ?? fallbackMessage;
	return {
		status: typeof rawStatus === "number" ? rawStatus : undefined,
		code: typeof rawCode === "string" ? rawCode : undefined,
		type: typeof rawType === "string" ? rawType : undefined,
		message: typeof rawMsg === "string" ? rawMsg : fallbackMessage,
	};
}

function extractReportedModelFromEvent(parsed: Record<string, unknown>): string | undefined {
	const directCandidates = [
		parsed.model,
		(parsed.message as Record<string, unknown> | undefined)?.model,
		(parsed.session as Record<string, unknown> | undefined)?.model,
		(parsed.meta as Record<string, unknown> | undefined)?.model,
		(parsed.result as Record<string, unknown> | undefined)?.model,
	];
	for (const candidate of directCandidates) {
		if (typeof candidate === "string" && candidate.trim() && candidate.trim().length <= 120) {
			return candidate.trim();
		}
	}
	if (parsed.modelUsage && typeof parsed.modelUsage === "object" && !Array.isArray(parsed.modelUsage)) {
		const keys = Object.keys(parsed.modelUsage as Record<string, unknown>).filter(Boolean);
		if (keys.length > 0 && keys[0].length <= 120) return keys[0];
	}
	return undefined;
}

const RAW_TOOL_CALL_LEAK_RE =
	/<tool_call>\s*<function=|<tool_call\b[^>]*>|<function=[a-z0-9_.-]+>[\s\S]*?<\/function>|<minimax:tool_call\b/i;

function stripCodeBlocksForAnomalyCheck(text: string): string {
	const lines = text.split(/\r?\n/);
	const outsideLines: string[] = [];
	let activeFenceChar: "`" | "~" | null = null;
	let activeFenceLen = 0;

	for (const line of lines) {
		if (activeFenceChar === null) {
			const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
			if (openMatch) {
				const fence = openMatch[1];
				const info = openMatch[2] ?? "";
				const fenceChar = fence[0] as "`" | "~";
				// Per CommonMark, backtick fence info strings cannot contain backticks
				// (otherwise it's an inline code span on the same line, not a fenced block).
				if (fenceChar === "~" || !info.includes("`")) {
					activeFenceChar = fenceChar;
					activeFenceLen = fence.length;
					continue;
				}
			}
			outsideLines.push(line);
		} else {
			const closeRe = new RegExp(`^\\s{0,3}${activeFenceChar}{${activeFenceLen},}\\s*$`);
			if (closeRe.test(line)) {
				activeFenceChar = null;
				activeFenceLen = 0;
			}
		}
	}

	// Strip inline code spans outside fenced blocks (supports multi-backtick spans).
	return outsideLines.join("\n").replace(/(`+)([^\r\n]*?)\1/g, "");
}

function hasLeakedToolCallMarkup(text: string, taskPrompt?: string): boolean {
	if (!text) return false;
	if (taskPrompt && /<tool_call|<function=|<minimax:tool_call/i.test(taskPrompt)) {
		return false;
	}
	const outsideCode = stripCodeBlocksForAnomalyCheck(text);
	return RAW_TOOL_CALL_LEAK_RE.test(outsideCode);
}

function hasStructuredDeliverable(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	if (/^[\[{][\s\S]*[\]}]$/.test(trimmed)) return true;
	return /```(?:json)?\s*[\r\n]+[\[{]/i.test(trimmed);
}

function referencesPriorDeliverable(text: string): boolean {
	return /\b(?:(?:delivered|provided|shown|printed|generated|submitted|completed|stands)\s+(?:as\s+delivered\s+)?above|above\s+(?:json|code|block|deliverable|output|response|analysis)|see\s+(?:the\s+)?above)\b/i.test(
		text,
	);
}

/**
 * Preserves an earlier fenced JSON deliverable when a trailing confirmation or
 * rejected `exit_plan_mode` turn replaces the final summary text.
 */
function withPriorStructuredDeliverable(trailing: string, assistantTexts: string[], sawExitPlanDenial: boolean): string {
	const cleanTrailing = trailing.trim();
	if (!cleanTrailing || hasStructuredDeliverable(cleanTrailing)) return cleanTrailing;
	if (!sawExitPlanDenial && !referencesPriorDeliverable(cleanTrailing)) return cleanTrailing;
	const prior = [...assistantTexts].map((t) => t.trim()).reverse().find((t) => hasStructuredDeliverable(t));
	return prior ? `${prior}\n\n${cleanTrailing}` : cleanTrailing;
}

/** A closing word that carries no answer of its own. */
const BARE_ACK_RE = /^\W*(?:(?:all |task )?(?:done|complete|completed|finished)|ok|okay|listo|hecho|terminado|completado)\W*$/iu;

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripBomAndAnsi(text: string): string {
	const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	return withoutBom.replace(ANSI_CSI_RE, "");
}

/**
 * Whether an event brings words of the model, which is what shows that it went on after an error. A command that ended, a tool or
 * an empty message do not: after "insufficient_quota" they would hide why the run has no answer.
 */
function carriesAnswer(event: Record<string, unknown>): boolean {
	const said = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;
	const blocks = (content: unknown): boolean => said(content) || (Array.isArray(content) && content.some((one) => one && typeof one === "object" && (one as Record<string, unknown>).type === "text" && said((one as Record<string, unknown>).text)));
	const inner = (key: string): Record<string, unknown> => (event[key] && typeof event[key] === "object" ? (event[key] as Record<string, unknown>) : {});
	const message = inner("message");
	if (event.type === "result") return said(event.result) || said(event.finalText);
	if (event.type === "text") return said(event.text) || said(inner("part").text);
	if (event.type === "agent_message") return said(event.message);
	if (event.type === "assistant") return blocks(message.content);
	if (event.type === "turn_end" || event.type === "message_end") return message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted" && blocks(message.content);
	if (event.type === "item.completed") {
		const item = inner("item");
		return (item.type === "agent_message" || item.type === "message") && (blocks(item.text) || blocks(item.content));
	}
	if ((event.type === "message" || !event.type) && event.role === "assistant") return blocks(event.content);
	if (event.type === "event") {
		const own = inner("event");
		const result = own.result && typeof own.result === "object" ? (own.result as Record<string, unknown>) : {};
		return (own.type === "text_delta" && said(own.delta)) || (own.type === "run_end" && said(result.finalText));
	}
	if (event.type === "exec.result") return said(event.output);
	if (event.type === "exec.completed") return said(inner("result").output);
	return said(event.response) || (event.event === "result" && said(inner("result").response));
}

/** Drops the log header, which carries the whole prompt and can quote a worker's events. */
export function stripLogHeader(text: string): string {
	return (text ? stripBomAndAnsi(text) : "")
		.trim()
		.replace(/^=== IDU RUN START:[\s\S]*?\nRunner PID: [^\r\n]*\r?\n={20,}(?:[\r\n]+|$)/, "")
		.replace(/^=== IDU RUN START:[^=]+===\s*[\r\n]+(?:[^\r\n]+[\r\n]+){1,6}={20,}[\r\n]+/i, "");
}

export function extractSummaryOutcome(
	stdout: string,
	harness = "",
	opts?: { task?: string },
): SummaryOutcome {
	const sanitizedStdout = stdout ? stripBomAndAnsi(stdout) : "";
	if (!sanitizedStdout.trim()) {
		return {
			summary: "",
			anomalyCode: "EMPTY_TERMINAL_RESULT",
			errorClass: "EMPTY_TERMINAL_RESULT",
			failureOrigin: "cli_protocol",
			emptyOutput: true,
		};
	}

	// The log header carries the whole prompt, which can be long and can quote a worker's events.
	const trimmed = stripLogHeader(stdout);

	// Try parsing NDJSON lines (OpenCode / Claude stream-json / Command Code json / Pi json / mcode stream-json / kimi stream-json)
	const lines = trimmed.split("\n");
	const assistantTexts: string[] = [];
	const piClosureTexts: string[] = [];
	let lastPiClosureKey: string | null = null;
	let definitiveResult = "";
	let protocolError: string | undefined;
	let envelopeErrorSignal: EnvelopeErrorSignal | undefined;
	let definitiveWasError = false;
	// An error event is only the final cause while nothing valid comes after it.
	const clearSupersededError = (): void => {
		if (!protocolError) return;
		protocolError = undefined;
		envelopeErrorSignal = undefined;
		if (definitiveWasError) {
			definitiveResult = "";
			definitiveWasError = false;
		}
	};
	let reportedModel: string | undefined;
	let sawExitPlanDenial = false;
	let cmdcStreamedText = "";
	// Pi closes a failed turn with message_end/turn_end stopReason=error and auto_retry_end success=false.
	// A later successful message or a successful retry supersedes it; an intermediate error is not the end.
	let piError: string | undefined;
	let piAborted = false;
	const normalizedHarness = harness.toLowerCase();
	const isCmdc = normalizedHarness === "commandcode" || normalizedHarness === "cmdc";
	const isAgy = normalizedHarness === "antigravity" || normalizedHarness === "agy";

	const errorLabelForHarness = (): string => {
		if (normalizedHarness === "qwen" || normalizedHarness === "qwen-code") return "Qwen Code error";
		if (normalizedHarness === "claude" || normalizedHarness === "claude-code") return "Claude Code error";
		if (normalizedHarness === "mcode" || normalizedHarness === "minimax-code") return "minimax Code error";
		if (normalizedHarness === "opencode") return "OpenCode error";
		if (normalizedHarness === "kimi" || normalizedHarness === "kimi-code") return "Kimi error";
		if (normalizedHarness === "codex") return "Codex error";
		if (normalizedHarness === "antigravity" || normalizedHarness === "agy") return "Antigravity error";
		if (normalizedHarness === "pi") return "Pi error";
		return "Command Code error";
	};

	const pushContentBlocks = (content: unknown, target: string[]): void => {
		const text = contentText(content);
		if (text) target.push(text);
	};

	for (const line of lines) {
		const l = line.trim();
		if (!l.startsWith("{") || !l.endsWith("}")) continue;
		try {
			const parsed = JSON.parse(l);
			const eventHasError = Boolean(
				parsed && typeof parsed === "object" && (
					(parsed as Record<string, unknown>).error != null ||
					(parsed as Record<string, unknown>).is_error === true ||
					(parsed as Record<string, unknown>).type === "error" ||
					(parsed as Record<string, unknown>).type === "turn.failed" ||
					((parsed as Record<string, unknown>).event as Record<string, unknown> | undefined)?.type === "error"
				),
			);
			if (protocolError && parsed && typeof parsed === "object" && !eventHasError && carriesAnswer(parsed as Record<string, unknown>)) clearSupersededError();

			if (parsed && typeof parsed === "object" && !reportedModel) {
				reportedModel = extractReportedModelFromEvent(parsed as Record<string, unknown>);
			}

			// minimax Code (mcode exec): supports both `--output-format json` (`exec.result`)
			// and `--output-format stream-json` (`exec.completed.result`).
			const execResult =
				parsed.type === "exec.result"
					? parsed
					: parsed.type === "exec.completed" && parsed.result?.type === "exec.result"
						? parsed.result
						: null;
			if (execResult) {
				if (typeof execResult.output === "string" && execResult.output.trim()) {
					definitiveResult = execResult.output.trim();
				} else if (typeof execResult.error === "string" && execResult.error.trim()) {
					const errText = `minimax Code error: ${execResult.error.trim()}`;
					definitiveResult = errText;
					definitiveWasError = true;
					protocolError = errText;
					envelopeErrorSignal = { message: execResult.error.trim() };
				}
			}

			// Claude Code & Qwen Code final result event
			if (parsed.type === "result" && typeof parsed.result === "string" && parsed.result.trim()) {
				if (parsed.is_error === true) {
					const errText = `${errorLabelForHarness()}: ${parsed.result.trim()}`;
					definitiveResult = errText;
					definitiveWasError = true;
					protocolError = errText;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.error ?? parsed, parsed.result.trim());
				} else {
					// A real final answer supersedes an earlier one-off error event.
					clearSupersededError();
					definitiveResult = parsed.result.trim();
				}
			}
			if (
				parsed.type === "result" &&
				Array.isArray(parsed.permission_denials) &&
				parsed.permission_denials.some(
					(entry: unknown) => entry && typeof entry === "object" && (entry as Record<string, unknown>).tool_name === "exit_plan_mode",
				)
			) {
				sawExitPlanDenial = true;
			}

			// Command Code (cmdc) / Qwen / Claude error envelope on `type: "result"`
			if (parsed.type === "result") {
				if (typeof parsed.finalText === "string" && parsed.finalText.trim() && parsed.is_error !== true && !parsed.error) {
					definitiveResult = parsed.finalText.trim();
				} else if (parsed.error && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
					const errText = `${errorLabelForHarness()}: ${parsed.error.message.trim()}`;
					definitiveResult = errText;
					definitiveWasError = true;
					protocolError = errText;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.error, parsed.error.message.trim());
				} else if (typeof parsed.error === "string" && parsed.error.trim()) {
					const errText = `${errorLabelForHarness()}: ${parsed.error.trim()}`;
					definitiveResult = errText;
					definitiveWasError = true;
					protocolError = errText;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed, parsed.error.trim());
				} else if (parsed.is_error && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
					const joined = parsed.errors
						.map((item: unknown) => (typeof item === "string" ? item : JSON.stringify(item)))
						.filter(Boolean)
						.join("; ");
					if (joined) {
						const errText = `${errorLabelForHarness()}: ${joined}`;
						definitiveResult = errText;
						definitiveWasError = true;
						protocolError = errText;
						envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.errors[0], joined);
					}
				} else if (parsed.is_error === true && !protocolError) {
					protocolError = `${errorLabelForHarness()}: reported is_error=true without message`;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed);
				}
			}

			// OpenCode NDJSON top-level error event (e.g. variant/model/auth error), and Codex's end of a failed turn: its reason is only here, never in stderr
			if ((parsed.type === "error" || parsed.type === "turn.failed") && parsed.error && typeof parsed.error === "object") {
				const errMsg = parsed.error.data?.message ?? parsed.error.message;
				if (typeof errMsg === "string" && errMsg.trim()) {
					const errText = `${errorLabelForHarness()}: ${errMsg.trim()}`;
					// Of several errors in a row the last one is the cause, and the summary says the same one.
					if (!definitiveResult || (definitiveWasError && definitiveResult === protocolError)) {
						definitiveResult = errText;
						definitiveWasError = true;
					}
					protocolError = errText;
					envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.error, errMsg.trim());
				}
			}

			// Command Code (cmdc) event stream (run_end, error, or text_delta)
			if (parsed.type === "event" && parsed.event) {
				if (parsed.event.type === "run_end" && typeof parsed.event.result?.finalText === "string" && parsed.event.result.finalText.trim()) {
					definitiveResult = parsed.event.result.finalText.trim();
				} else if (parsed.event.type === "error") {
					const errMsg = parsed.event.error?.message ?? parsed.event.message ?? parsed.event.error;
					if (typeof errMsg === "string" && errMsg.trim()) {
						const errText = `${errorLabelForHarness()}: ${errMsg.trim()}`;
						if (!definitiveResult || (definitiveWasError && definitiveResult === protocolError)) {
							definitiveResult = errText;
							definitiveWasError = true;
						}
						protocolError = errText;
						envelopeErrorSignal = extractEnvelopeSignalFromObject(parsed.event.error ?? parsed.event, errMsg.trim());
					}
				} else if (parsed.event.type === "text_delta" && typeof parsed.event.delta === "string") {
					cmdcStreamedText += parsed.event.delta;
				}
			}

			// Antigravity (agy) result events (stream-json or json)
			if (parsed.event === "result" && typeof parsed.result?.response === "string" && parsed.result.response.trim()) {
				definitiveResult = parsed.result.response.trim();
			} else if (isAgy && typeof parsed.response === "string" && parsed.response.trim()) {
				definitiveResult = parsed.response.trim();
			}

			// Codex & mcode stream-json `item.completed` agent messages (skip reasoning/tool items)
			if (parsed.type === "item.completed" && parsed.item && typeof parsed.item === "object") {
				if (parsed.item.type === "agent_message" || parsed.item.type === "message") {
					const itemText = typeof parsed.item.text === "string" && parsed.item.text ? parsed.item.text : contentText(parsed.item.content);
					if (itemText) assistantTexts.push(itemText);
				}
			}

			// Pi / gentle-shell `--mode json` assistant messages (prefer turn_end, avoid agent_end duplication)
			if ((parsed.type === "turn_end" || parsed.type === "message_end") && parsed.message?.role === "assistant") {
				if (parsed.message.stopReason === "error") {
					const said = typeof parsed.message.errorMessage === "string" ? parsed.message.errorMessage.trim() : "";
					piError = said || "the assistant turn ended with an error";
					piAborted = false;
				} else if (typeof parsed.message.stopReason === "string" && parsed.message.stopReason.trim() !== "") {
					// A later assistant turn (stop, toolUse, aborted, length) shows the error was not the end.
					piError = undefined;
					piAborted = parsed.message.stopReason === "aborted";
				}
				const closureText = contentText(parsed.message.content);
				const closureKey = JSON.stringify([parsed.message.stopReason ?? null, closureText]);
				if (closureText && closureKey !== lastPiClosureKey) piClosureTexts.push(closureText);
				lastPiClosureKey = closureKey;
			}
			if (parsed.type === "auto_retry_end") {
				if (parsed.success === false) {
					const said = typeof parsed.finalError === "string" ? parsed.finalError.trim() : "";
					piError = said || piError || "the provider retry ended with an error";
					piAborted = false;
				} else if (parsed.success === true) {
					piError = undefined;
					piAborted = false;
				}
			}
			if (parsed.type === "agent_settled" && parsed.aborted === true) {
				piError = undefined;
				piAborted = true;
			}

			// OpenCode NDJSON & Kimi stream-json events
			if (parsed.type === "text") {
				if (typeof parsed.text === "string" && parsed.text) {
					assistantTexts.push(parsed.text);
				} else if (parsed.part && typeof parsed.part.text === "string" && parsed.part.text) {
					assistantTexts.push(parsed.part.text);
				}
			} else if (parsed.type === "agent_message" && typeof parsed.message === "string") {
				assistantTexts.push(parsed.message);
			} else if ((parsed.type === "message" || !parsed.type) && parsed.role === "assistant") {
				pushContentBlocks(parsed.content, assistantTexts);
			}

			// Claude & Qwen stream-json assistant events
			if (parsed.type === "assistant" && parsed.message?.content) {
				pushContentBlocks(parsed.message.content, assistantTexts);
			}
		} catch {
			// not valid JSON line, ignore
		}
	}

	if (piClosureTexts.length > 0) {
		assistantTexts.push(...piClosureTexts);
	}

	if (cmdcStreamedText.trim()) {
		assistantTexts.push(cmdcStreamedText.trim());
	}

	let summary = "";
	if (definitiveResult) {
		summary = withPriorStructuredDeliverable(definitiveResult, assistantTexts, sawExitPlanDenial);
	} else if (assistantTexts.length > 0) {
		const nonEmpty = assistantTexts.map((t) => t.trim()).filter(Boolean);
		if (nonEmpty.length > 0) {
			// The last message is the answer, however short ("31 passed, 0 failed"). Only a bare
			// acknowledgement gives way to the message before it.
			const lastMeaningful = [...nonEmpty].reverse().find((t) => !BARE_ACK_RE.test(t)) ?? nonEmpty[nonEmpty.length - 1];
			summary = withPriorStructuredDeliverable(lastMeaningful, nonEmpty, sawExitPlanDenial);
		}
	} else {
		// Plain-text fallback: strip the footer marker
		const cleaned = trimmed
			.replace(/(?:^|[\r\n]+)=== PROCESS (?:CLOSED|EXITED|ERROR)[^\r\n]*===[\r\n]*$/i, "")
			.trim();

		// If the harness is cmdc/commandcode, or output is an unparsed NDJSON stream, never leak raw NDJSON
		const events = cleaned.replace(/^(?:[^\S\n]*(?:\[lab\][^\n]*)?\n)+/, "").trim();
		const looksLikeNdjson = events.startsWith("{") && events.endsWith("}") && events.includes("\n{");
		const looksLikeSingleJson = events.startsWith("{") && events.endsWith("}");
		// A lone result event with no text is empty output, never the raw JSON as the answer.
		let emptyResultEvent = false;
		if (looksLikeSingleJson) {
			try {
				const event = JSON.parse(events) as { readonly type?: unknown; readonly result?: unknown };
				emptyResultEvent = event?.type === "result" && typeof event.result === "string" && event.result.trim() === "";
			} catch {
				emptyResultEvent = false;
			}
		}
		if (!emptyResultEvent && !looksLikeNdjson && !(isCmdc && looksLikeSingleJson)) {
			summary = isCmdc ? "" : cleaned;
		}
	}

	const emptyOutput = !summary.trim();
	if (protocolError) {
		const classified = classifyStructuredEnvelopeError(envelopeErrorSignal ?? { message: protocolError });
		return {
			summary,
			protocolError,
			anomalyCode: "HARNESS_ERROR_ENVELOPE",
			errorClass: classified.errorClass,
			failureOrigin: classified.failureOrigin,
			...(reportedModel ? { reportedModel } : {}),
			emptyOutput,
		};
	}
	if (!emptyOutput && hasLeakedToolCallMarkup(summary, opts?.task)) {
		return {
			summary,
			protocolError: "Malformed tool-call markup leaked as plain text instead of executing tools",
			anomalyCode: "MALFORMED_TOOL_CALL_TEXT",
			errorClass: "MALFORMED_TOOL_CALL_TEXT",
			failureOrigin: "cli_protocol",
			...(reportedModel ? { reportedModel } : {}),
			emptyOutput: false,
		};
	}
	// A final structured error is not "empty output": the reason it stopped is the answer.
	if (piError) {
		const classified = classifyStructuredEnvelopeError({ message: piError });
		return {
			summary,
			incomplete: `${errorLabelForHarness()}: ${piError}`,
			errorClass: classified.errorClass,
			failureOrigin: classified.failureOrigin,
			...(reportedModel ? { reportedModel } : {}),
			emptyOutput: false,
		};
	}
	if (piAborted) {
		return {
			summary,
			incomplete: "the run was aborted before finishing",
			...(reportedModel ? { reportedModel } : {}),
			emptyOutput: false,
		};
	}
	if (emptyOutput) {
		return {
			summary: "",
			anomalyCode: "EMPTY_TERMINAL_RESULT",
			errorClass: "EMPTY_TERMINAL_RESULT",
			failureOrigin: "cli_protocol",
			...(reportedModel ? { reportedModel } : {}),
			emptyOutput: true,
		};
	}
	const incomplete = unfinishedReason(lines);
	return {
		summary,
		...(reportedModel ? { reportedModel } : {}),
		emptyOutput: false,
		...(incomplete ? { incomplete } : {}),
	};
}

export function extractCleanSummary(stdout: string, harness = ""): string {
	return extractSummaryOutcome(stdout, harness).summary;
}
