/**
 * What an agent did, read from the JSON stream of its CLI: the tools it called, with what, and what it thought before.
 * One reader for every CLI that idu-pi runs, so that the screen shows a live agent the same way whichever CLI it is.
 */

import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { redactSecretsInText } from "../../security-scan.js";

const MAX_LINE = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One short line, with any secret hidden: what is shown here was decoded from JSON, where an escape can hide a key from a check of the raw log. */
function oneLine(text: string, max = MAX_LINE): string {
	const flat = redactSecretsInText(text.replace(/\s+/g, " ").trim());
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The part of a tool's input that says what it does: the command, the file, the search. */
export function describeToolInput(input: unknown): string {
	if (typeof input === "string") return oneLine(input);
	if (!isRecord(input)) return "";
	const action = typeof input.action === "string" && input.action.trim() ? input.action.trim() : null;
	const run = typeof input.run === "string" && input.run.trim() ? input.run.trim() : null;
	const agent = typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : null;
	const need = typeof input.need === "string" && input.need.trim() ? input.need.trim() : null;
	if (typeof input.look === "string" && input.look.trim()) return oneLine(`look ${input.look.trim()}`);
	if (action) {
		if (action === "edit" && isRecord(input.edit) && typeof input.edit.file === "string") return oneLine(`edit ${input.edit.file}`);
		if (action === "test" && run) return oneLine(`test ${run}`);
		if (action === "undo") return "undo";
		if (run) return oneLine(`${action} ${run}`);
		if (action === "list") return "list";
		if (agent) return oneLine(`${action} ${need ? `${agent}: ${need}` : agent}`);
		if (need) return oneLine(`${action} ${need}`);
	}
	const withAction = (value: string): string => oneLine(action && value ? `${action} ${value}` : value);
	const describeArray = (items: unknown[]): string =>
		items
			.flatMap((item) => {
				if (typeof item === "string") return item.trim() ? [item] : [];
				if (typeof item === "number" || typeof item === "boolean") return [String(item)];
				const described = describeToolInput(item);
				return described ? [described] : [];
			})
			.join(" ");
	for (const key of ["command", "cmd", "file_path", "filePath", "file", "path", "files", "pattern", "query", "url", "agent", "need", "server", "resources", "skills", "skill", "description", "prompt"]) {
		const value = input[key];
		if (typeof value === "string" && value.trim()) {
			// idu_do says who and what: both are worth a line.
			if (key === "agent" && need) return withAction(`${value.trim()}: ${need}`);
			return withAction(value);
		}
		if (Array.isArray(value) && value.length > 0) {
			const parts = describeArray(value);
			if (parts) return withAction(parts);
		}
	}
	const first = Object.entries(input).find(([key, value]) => key !== "action" && typeof value === "string" && value.trim());
	const firstValue = first && typeof first[1] === "string" ? first[1] : null;
	if (firstValue) return withAction(firstValue);
	const firstArray = Object.entries(input).find(([key, value]) => key !== "action" && Array.isArray(value) && value.length > 0);
	if (firstArray) {
		const parts = describeArray(firstArray[1] as unknown[]);
		if (parts) return withAction(parts);
	}
	return action ? oneLine(action) : "";
}

/** A value of the stream as text, whatever it is: an object is not asked to describe itself. */
function plain(value: unknown, fallback: string): string {
	return typeof value === "string" || typeof value === "number" ? String(value) : fallback;
}

export function toolLine(name: string, input: unknown): string {
	const what = describeToolInput(input);
	return oneLine(`→ ${name.replace(/^mcp__idu-pi__/, "")}${what ? `: ${what}` : ""}`);
}

export function thoughtLine(text: string): string {
	return oneLine(`· piensa: ${text}`);
}

export type PodaActionKind = "read" | "edit" | "command" | "other";

export interface PodaActivityEntry {
	readonly line: string;
	/** Hash of the whole tool input, never its content. Absent for thoughts. */
	readonly signature?: string;
	/** What kind of action the tool call is, when the line is a tool call. */
	readonly kind?: PodaActionKind;
	readonly tool?: string;
}

/** A stable, content-hiding fingerprint of one tool call: the whole input is hashed, never kept or shown. */
function inputSignature(name: string, input: unknown): string {
	let serialized: string;
	try {
		serialized = JSON.stringify(input ?? null);
	} catch {
		serialized = String(input);
	}
	return createHash("sha256").update(`${name}\u0000${serialized}`).digest("hex").slice(0, 16);
}

export function actionKindOf(tool: string, input: unknown): PodaActionKind {
	const name = tool.replace(/^mcp__.+?__/, "").toLowerCase();
	const parsed = parsedValue(input);
	const action = isRecord(parsed) && typeof parsed.action === "string" ? parsed.action.trim().toLowerCase() : "";
	if (name === "idu_do" || name.endsWith("__idu_do") || name === "idu_do") {
		if (action === "edit" || action === "undo") return "edit";
		if (action === "test") return "command";
		if (action === "look" || action === "armario" || action === "list" || action === "check") return "read";
		return "other";
	}
	if (action === "edit" || action === "write") return "edit";
	if (/^(?:edit|write|multiedit|apply_patch|patch|notebook_?edit|create_?file|str_replace|replace)$/.test(name) || /edit|write_file|apply_patch/.test(name)) return "edit";
	if (/^(?:shell|bash|exec|run_command|command_execution|terminal|powershell|cmd|run_shell_command|exec_command)$/.test(name) || /(?:^|[_:])(?:shell|bash|exec|terminal|command)/.test(name)) return "command";
	if (/^(?:read|look|view|cat|head|tail|grep|glob|search|ls|list|find|open|read_file|list_files|file_read|web_search|webfetch|fetch)$/.test(name) || /read|grep|glob|search|find|list|look/.test(name)) return "read";
	return "other";
}

function toolEntry(name: string, input: unknown): PodaActivityEntry {
	return { line: toolLine(name, input), signature: inputSignature(name, input), kind: actionKindOf(name, input), tool: name };
}

/** The blocks of a whole assistant message: thinking first, then the calls, in order. */
function fromBlocks(blocks: unknown[]): PodaActivityEntry[] {
	const entries: PodaActivityEntry[] = [];
	for (const block of blocks) {
		if (!isRecord(block)) continue;
		const thought = block.type === "thinking" ? block.thinking : block.type === "reasoning" ? block.text : undefined;
		if (typeof thought === "string" && thought.trim()) entries.push({ line: thoughtLine(thought) });
		else if ((block.type === "tool_use" || block.type === "toolCall") && typeof block.name === "string") entries.push(toolEntry(block.name, block.input ?? block.arguments));
	}
	return entries;
}

const KNOWN_STREAM_EVENTS = new Set([
	"assistant",
	"result",
	"system",
	"user",
	"message_end",
	"message_update",
	"tool_execution_start",
	"event",
	"tool_use",
	"tool_result",
	"step_start",
	"step_finish",
	"text",
	"reasoning",
	"item.started",
	"item.completed",
	"thread.started",
	"turn.started",
	"turn.completed",
	"turn.failed",
]);

/**
 * Whether the CLI log reports its stream and whether any tool was called. `reported` is false when the log cannot be read
 * as a stream, so absence of tools is only meaningful when the CLI does inform about them.
 */
export function logToolUsage(log: string): { readonly reported: boolean; readonly used: boolean } {
	let reported = false;
	let used = false;
	for (const line of log.split(/\r?\n/)) {
		if (!line.startsWith("{")) continue;
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(event)) continue;
		const activity = readActivity(event);
		if (activity.some((entry) => entry.startsWith("→ "))) used = true;
		if (
			(typeof event.type === "string" && KNOWN_STREAM_EVENTS.has(event.type)) ||
			event.role === "assistant" ||
			isRecord(event.part) ||
			isRecord(event.item) ||
			isRecord(event.event)
		) {
			reported = true;
		}
	}
	return { reported, used };
}

/**
 * The activity of one line of a CLI's JSON stream, or nothing. Only whole messages are read, never the deltas that build
 * them, so nothing is shown twice. Never throws.
 */
export function activityOfLine(line: string): string[] {
	return activityEntriesOfLine(line).map((entry) => entry.line);
}

/** The activity of one line with each call's input fingerprint and kind. Never throws. */
export function activityEntriesOfLine(line: string, seenToolCalls?: Set<string>): PodaActivityEntry[] {
	try {
		return readActivityEntries(JSON.parse(line), seenToolCalls);
	} catch {
		return [];
	}
}

function readActivity(event: unknown): string[] {
	return readActivityEntries(event).map((entry) => entry.line);
}

function readActivityEntries(event: unknown, seenToolCalls?: Set<string>): PodaActivityEntry[] {
	if (!isRecord(event)) return [];
	// Command Code: {"type":"event","event":{"type":"message_end","content":[...]}}
	if (event.type === "event" && isRecord(event.event) && event.event.type === "message_end" && Array.isArray(event.event.content)) return fromBlocks(event.event.content);
	// Claude Code: {"type":"assistant","message":{"content":[...]}}
	if (event.type === "assistant" && isRecord(event.message) && Array.isArray(event.message.content)) return fromBlocks(event.message.content);
	// Pi: the tool when it starts; its thinking when the message ends.
	if (event.type === "tool_execution_start" && typeof event.toolName === "string") return [toolEntry(event.toolName, event.args)];
	if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant" && Array.isArray(event.message.content))
		return fromBlocks(event.message.content.filter((block) => isRecord(block) && block.type === "thinking"));
	// OpenCode: {"type":"tool_use","part":{"tool":"bash","state":{"input":{...}}}} and {"part":{"type":"reasoning","text":...}}
	if (isRecord(event.part)) {
		const part = event.part;
		if (typeof part.tool === "string") return [toolEntry(part.tool, isRecord(part.state) ? part.state.input : undefined)];
		if (part.type === "reasoning" && typeof part.text === "string" && part.text.trim()) return [{ line: thoughtLine(part.text) }];
		return [];
	}
	// Codex & mcode: {"type":"item.started","item":{"type":"command_execution",...}} and {"type":"item.completed","item":{"type":"tool_call",...}}.
	if (isRecord(event.item)) {
		const item = event.item;
		if (event.type === "item.started" && item.type === "command_execution") return [toolEntry("shell", item.command)];
		if (event.type === "item.started" && item.type === "mcp_tool_call") return [toolEntry(`${plain(item.server, "mcp")}.${plain(item.tool, "?")}`, item.arguments)];
		if ((event.type === "item.started" || event.type === "item.completed") && item.type === "tool_call" && isRecord(item.toolCall)) {
			// A call seen both started and completed counts once: by its id when it has one, else only its completed phase.
			const id = typeof item.id === "string" || typeof item.id === "number" ? String(item.id) : null;
			if (id !== null && seenToolCalls) {
				if (seenToolCalls.has(id)) return [];
				seenToolCalls.add(id);
			} else if (event.type !== "item.completed") return [];
			const call = item.toolCall;
			const fn = isRecord(call.function) ? call.function : null;
			const name = typeof call.name === "string" ? call.name : typeof fn?.name === "string" ? fn.name : "tool";
			return [toolEntry(name, call.arguments ?? call.input ?? fn?.arguments)];
		}
		if (event.type === "item.completed" && item.type === "reasoning" && typeof item.text === "string" && item.text.trim()) return [{ line: thoughtLine(item.text) }];
	}
	// Kimi stream-json: {"role":"assistant","content":[...]} or {"role":"assistant","tool_calls":[...]}
	if (event.role === "assistant") {
		if (Array.isArray(event.content)) return fromBlocks(event.content);
		if (Array.isArray(event.tool_calls)) {
			return event.tool_calls.flatMap((tc) => {
				if (!isRecord(tc)) return [];
				const fn = isRecord(tc.function) ? tc.function : null;
				const name = typeof fn?.name === "string" ? fn.name : typeof tc.name === "string" ? tc.name : null;
				return name ? [toolEntry(name, fn?.arguments ?? tc.arguments)] : [];
			});
		}
	}
	return [];
}

function parsedValue(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		return value;
	}
}

/** Commands carried by a tool input: `command` / `cmd`, or a JSON string of the same. */
function commandsOfInput(input: unknown): string[] {
	const parsed = parsedValue(input);
	if (!isRecord(parsed)) return [];
	const found: string[] = [];
	for (const key of ["command", "cmd"]) {
		const value = parsed[key];
		if (typeof value === "string" && value.trim()) found.push(value);
	}
	return found;
}

function commandsOfBlocks(blocks: unknown): string[] {
	if (!Array.isArray(blocks)) return [];
	return blocks.flatMap((block) => {
		if (!isRecord(block) || (block.type !== "tool_use" && block.type !== "toolCall")) return [];
		return commandsOfInput(block.input ?? block.arguments);
	});
}

function commandsOfEvent(event: unknown): string[] {
	if (!isRecord(event)) return [];
	if (event.type === "event" && isRecord(event.event) && event.event.type === "message_end") return commandsOfBlocks(event.event.content);
	if (event.type === "assistant" && isRecord(event.message)) return commandsOfBlocks(event.message.content);
	if (event.type === "tool_execution_start") return commandsOfInput(event.args);
	if (isRecord(event.part) && typeof event.part.tool === "string") {
		return commandsOfInput(isRecord(event.part.state) ? event.part.state.input : undefined);
	}
	if (isRecord(event.item)) {
		const item = event.item;
		if (event.type === "item.started" && item.type === "command_execution" && typeof item.command === "string") return [item.command];
		if (isRecord(item.toolCall)) {
			const call = item.toolCall;
			const fn = isRecord(call.function) ? call.function : null;
			return commandsOfInput(call.arguments ?? call.input ?? fn?.arguments);
		}
		if (isRecord(item.arguments)) return commandsOfInput(item.arguments);
	}
	if (event.role === "assistant") {
		if (Array.isArray(event.tool_calls)) {
			return event.tool_calls.flatMap((call) => {
				if (!isRecord(call)) return [];
				const fn = isRecord(call.function) ? call.function : null;
				return commandsOfInput(fn?.arguments ?? call.arguments);
			});
		}
		if (Array.isArray(event.content)) return commandsOfBlocks(event.content);
	}
	return [];
}

/** Shell commands registered in a CLI's JSON log, in order. Never throws. */
export function commandsOfLog(log: string): string[] {
	const commands: string[] = [];
	for (const line of log.split("\n")) {
		if (!line.startsWith("{")) continue;
		try {
			commands.push(...commandsOfEvent(JSON.parse(line)));
		} catch {
			// A line that is not JSON is not a registered command.
		}
	}
	return commands;
}

export interface PodaActivityCounts {
	readonly reads: number;
	readonly edits: number;
	readonly commands: number;
	readonly others: number;
}

export interface PodaActivitySnapshot {
	readonly activity: readonly string[];
	readonly signatures: readonly string[];
	readonly counts: PodaActivityCounts;
}

/**
 * Reads one CLI log incrementally: only what was appended since the last reading is parsed, and the offset and counters
 * stay with the run. A log that shrinks is read again from the start. Never throws.
 */
export function activityTracker(path: string): { read(max?: number): PodaActivitySnapshot } {
	let offset = 0;
	let partial = "";
	let recent: PodaActivityEntry[] = [];
	let seenToolCalls = new Set<string>();
	let reads = 0;
	let edits = 0;
	let commands = 0;
	let others = 0;
	const parse = (line: string): void => {
		if (!line.startsWith("{")) return;
		for (const entry of activityEntriesOfLine(line, seenToolCalls)) {
			if (entry.kind === "read") reads += 1;
			else if (entry.kind === "edit") edits += 1;
			else if (entry.kind === "command") commands += 1;
			else if (entry.kind === "other") others += 1;
			recent.push(entry);
			if (recent.length > 400) recent = recent.slice(-200);
		}
	};
	const update = (): void => {
		try {
			if (!existsSync(path)) return;
			const size = statSync(path).size;
			if (size < offset) {
				offset = 0;
				partial = "";
				recent = [];
				seenToolCalls = new Set<string>();
				reads = edits = commands = others = 0;
			}
			if (size === offset) return;
			const fd = openSync(path, "r");
			try {
				const buffer = Buffer.alloc(size - offset);
				const got = readSync(fd, buffer, 0, buffer.length, offset);
				if (got <= 0) return;
				offset += got;
				const text = partial + buffer.subarray(0, got).toString("utf8");
				const lines = text.split(/\r?\n/);
				partial = lines.pop() ?? "";
				for (const line of lines) parse(line);
			} finally {
				closeSync(fd);
			}
		} catch {
			// An unreadable log says nothing.
		}
	};
	return {
		read: (max = 60) => {
			update();
			const tail = recent.slice(-max);
			return {
				activity: tail.map((entry) => entry.line),
				signatures: tail.map((entry) => entry.signature ?? ""),
				counts: { reads, edits, commands, others },
			};
		},
	};
}

/** The last things an agent did, read from its log. */
export function runActivity(log: string, max = 40): string[] {
	const entries: PodaActivityEntry[] = [];
	const seenToolCalls = new Set<string>();
	for (const line of log.split("\n")) {
		if (!line.startsWith("{")) continue;
		for (const entry of activityEntriesOfLine(line, seenToolCalls)) entries.push(entry);
		if (entries.length > max * 4) entries.splice(0, entries.length - max);
	}
	return entries.slice(-max).map((entry) => entry.line);
}

/** Last activity lines and their input signatures, aligned. */
export function runActivityDetail(log: string, max = 40): { readonly activity: string[]; readonly signatures: string[] } {
	const entries: PodaActivityEntry[] = [];
	const seenToolCalls = new Set<string>();
	for (const line of log.split("\n")) {
		if (!line.startsWith("{")) continue;
		for (const entry of activityEntriesOfLine(line, seenToolCalls)) entries.push(entry);
		if (entries.length > max * 4) entries.splice(0, entries.length - max);
	}
	const tail = entries.slice(-max);
	return { activity: tail.map((entry) => entry.line), signatures: tail.map((entry) => entry.signature ?? "") };
}

/** A visible text block worth showing as progress: not empty, not JSON, not a code fence. */
function publicProgressText(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed || trimmed.startsWith("```") || trimmed.startsWith("~~~")) return null;
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			JSON.parse(trimmed);
			return null;
		} catch {
			// Not JSON: prose that happens to start with a bracket.
		}
	}
	return oneLine(trimmed) || null;
}

/** A to-do list that the agent keeps of its own accord: real count and current item, never a percentage. */
function todoProgress(items: unknown): string | null {
	if (!Array.isArray(items) || items.length === 0) return null;
	let completed = 0;
	let current: string | null = null;
	let pending: string | null = null;
	for (const item of items) {
		if (!isRecord(item)) {
			if (typeof item === "string" && item.trim() && !pending) pending = item.trim();
			continue;
		}
		const label =
			typeof item.content === "string" && item.content.trim()
				? item.content.trim()
				: typeof item.text === "string" && item.text.trim()
					? item.text.trim()
					: typeof item.step === "string" && item.step.trim()
						? item.step.trim()
						: typeof item.title === "string" && item.title.trim()
							? item.title.trim()
							: typeof item.activeForm === "string" && item.activeForm.trim()
								? item.activeForm.trim()
								: null;
		const status = typeof item.status === "string" ? item.status.toLowerCase() : "";
		const done = item.completed === true || status === "completed" || status === "done";
		if (done) {
			completed += 1;
			continue;
		}
		const active = item.in_progress === true || status === "in_progress" || status === "in-progress" || status === "active";
		if (active && !current && label) current = label;
		if (!active && !pending && label) pending = label;
	}
	const count = `plan ${completed}/${items.length}`;
	const text = current ?? pending;
	return oneLine(text ? `${count}: ${text}` : count);
}

function isTodoTool(name: string): boolean {
	return /^todo_?write$/i.test(name.replace(/^mcp__.+?__/, ""));
}

function blocksProgress(blocks: unknown[]): string[] {
	const lines: string[] = [];
	for (const block of blocks) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") {
			const text = publicProgressText(block.text);
			if (text) lines.push(text);
		} else if ((block.type === "tool_use" || block.type === "toolCall") && typeof block.name === "string" && isTodoTool(block.name)) {
			const input = parsedValue(block.input ?? block.arguments);
			const todo = isRecord(input) ? todoProgress(input.todos ?? input.items) : null;
			if (todo) lines.push(todo);
		}
	}
	return lines;
}

/** Progress is read only for assistant messages; some CLIs omit the role. */
const progressRoleAllowed = (role: unknown): boolean => role === undefined || role === "assistant";

function readProgress(event: unknown): string[] {
	if (!isRecord(event)) return [];
	// Command Code: {"type":"event","event":{"type":"message_end","content":[...]}}
	if (event.type === "event" && isRecord(event.event) && event.event.type === "message_end" && progressRoleAllowed(event.event.role) && Array.isArray(event.event.content)) return blocksProgress(event.event.content);
	// Claude Code: {"type":"assistant","message":{"content":[...]}}
	if (event.type === "assistant" && isRecord(event.message) && progressRoleAllowed(event.message.role) && Array.isArray(event.message.content)) return blocksProgress(event.message.content);
	// Pi: whole assistant message, never its deltas.
	if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant" && Array.isArray(event.message.content)) return blocksProgress(event.message.content);
	// OpenCode: {"part":{"type":"text","text":"..."}} and {"type":"tool_use","part":{"tool":"todowrite","state":{"input":{...}}}}
	if (isRecord(event.part)) {
		const part = event.part;
		const lines: string[] = [];
		if (typeof part.tool === "string" && isTodoTool(part.tool) && isRecord(part.state)) {
			const input = parsedValue(part.state.input);
			const todo = isRecord(input) ? todoProgress(input.todos ?? input.items) : null;
			if (todo) lines.push(todo);
		}
		if (part.type === "text" && typeof part.text === "string") {
			const text = publicProgressText(part.text);
			if (text) lines.push(text);
		}
		return lines;
	}
	// Codex & mcode: {"type":"item.completed","item":{"type":"agent_message","text":"..."}} and todo_list items.
	if (isRecord(event.item)) {
		const item = event.item;
		const lines: string[] = [];
		if (event.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string") {
			const text = publicProgressText(item.text);
			if (text) lines.push(text);
		}
		if (item.type === "todo_list") {
			const items = Array.isArray(item.items)
				? item.items
				: Array.isArray(item.todos)
					? item.todos
					: Array.isArray(item.plan)
						? item.plan
						: Array.isArray(item.todo_list)
							? item.todo_list
							: null;
			const todo = todoProgress(items);
			if (todo) lines.push(todo);
		}
		return lines;
	}
	// Kimi stream-json: {"role":"assistant","content":[...]}
	if (event.role === "assistant" && Array.isArray(event.content)) return blocksProgress(event.content);
	return [];
}

/**
 * The last public progress of an agent, read from its JSON stream: visible text or its own to-do list,
 * never its thoughts, signatures, tool results or raw JSON. One line, bounded, secrets hidden.
 */
export function runProgress(log: string): string | null {
	let last: string | null = null;
	for (const line of log.split(/\r?\n/)) {
		if (!line.startsWith("{")) continue;
		try {
			for (const entry of readProgress(JSON.parse(line))) last = entry;
		} catch {
			// A line that is not JSON is not progress.
		}
	}
	return last;
}

const PATCH_PATH_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm;

function normalizeEditPath(raw: string, workingDir: string): string | null {
	const trimmed = raw.trim().replace(/^["']|["']$/g, "");
	// B16: Reject control chars, glob wildcards, or empty/dot paths — only exact paths confirm attribution.
	if (!trimmed || /[\x00-\x1f\x7f*?]/.test(trimmed)) return null;
	const base = resolve(workingDir);
	const full = isAbsolute(trimmed) ? resolve(trimmed) : resolve(base, trimmed);
	const rel = relative(base, full).replace(/\\/g, "/");
	if (!rel || rel === "." || rel.startsWith("../") || rel === ".." || isAbsolute(rel)) return null;
	return rel.replace(/^\.\//, "");
}

function patchPaths(text: string): string[] {
	const out: string[] = [];
	for (const match of text.matchAll(PATCH_PATH_RE)) {
		const candidate = (match[1] ?? match[2] ?? "").trim();
		if (candidate) out.push(candidate);
	}
	return out;
}

function structuredPathsFromTool(name: string, input: unknown): string[] {
	if (actionKindOf(name, input) !== "edit") return [];
	const parsed = parsedValue(input);
	if (!isRecord(parsed)) return [];
	const out: string[] = [];
	const push = (value: unknown): void => {
		if (typeof value === "string" && value.trim()) out.push(value.trim());
	};
	if (isRecord(parsed.edit)) push(parsed.edit.file);
	for (const key of ["file_path", "filePath", "path", "file", "target_file", "targetFile", "notebook_path", "notebookPath", "TargetFile"]) {
		push(parsed[key]);
	}
	if (Array.isArray(parsed.edits)) {
		for (const item of parsed.edits) {
			if (isRecord(item)) {
				push(item.file_path);
				push(item.filePath);
				push(item.path);
				push(item.file);
			}
		}
	}
	if (Array.isArray(parsed.changes)) {
		for (const item of parsed.changes) {
			if (isRecord(item)) push(item.path);
		}
	}
	for (const key of ["patch", "patchText", "input", "diff"]) {
		if (typeof parsed[key] === "string") out.push(...patchPaths(parsed[key] as string));
	}
	return out;
}

/**
 * Project-relative paths explicitly edited by structured CLI edit/write/patch tools that CONFIRMED
 * successful completion (never failed, unconfirmed, or ambiguous tool calls, and never parsed from shell commands)
 * (#872 Finding #12 & B16).
 */
export function structuredEditPathsOfLog(log: string, workingDir: string): Set<string> {
	const confirmed = new Set<string>();
	const pendingById = new Map<string, string[] | null>();
	const pendingNoId: (string[] | null)[] = [];

	const addConfirmed = (rawPaths: readonly string[]): void => {
		for (const raw of rawPaths) {
			const rel = normalizeEditPath(raw, workingDir);
			if (rel) confirmed.add(rel);
		}
	};

	const recordStart = (id: string | null, rawPaths: readonly string[]): void => {
		const entry = rawPaths.length > 0 ? [...rawPaths] : [];
		if (id) {
			// B16: Duplicate concurrent call ID is ambiguous -> poison it so it never confirms.
			if (pendingById.has(id)) pendingById.set(id, null);
			else pendingById.set(id, entry);
		} else {
			// B16: Track ALL un-ID'd tool starts (even non-edit) so an un-ID'd result cannot confirm the wrong call.
			pendingNoId.push(entry);
		}
	};

	const resolveResult = (id: string | null, ok: boolean): void => {
		if (id) {
			if (!pendingById.has(id)) return;
			const paths = pendingById.get(id);
			pendingById.delete(id);
			if (ok && paths && paths.length > 0) addConfirmed(paths);
			return;
		}
		// B16: An un-ID'd result is ambiguous if multiple un-ID'd calls or any ID'd calls are pending -> never confirm!
		if (pendingNoId.length !== 1 || pendingById.size > 0) {
			pendingNoId.shift();
			return;
		}
		const paths = pendingNoId.shift();
		if (ok && paths && paths.length > 0) addConfirmed(paths);
	};

	const isErrorResult = (obj: Record<string, unknown>): boolean => {
		if (obj.is_error === true || obj.isError === true || obj.error === true) return true;
		if (typeof obj.error === "string" && obj.error.trim().length > 0) return true;
		if (isRecord(obj.error)) return true;
		const status = typeof obj.status === "string" ? obj.status.toLowerCase() : "";
		if (status === "error" || status === "failed" || status === "cancelled" || status === "rejected") return true;
		return false;
	};

	const inspectBlocks = (blocks: unknown[]): void => {
		for (const block of blocks) {
			if (!isRecord(block)) continue;
			if ((block.type === "tool_use" || block.type === "toolCall") && typeof block.name === "string") {
				const id = typeof block.id === "string" ? block.id : typeof block.toolCallId === "string" ? block.toolCallId : null;
				recordStart(id, structuredPathsFromTool(block.name, block.input ?? block.arguments));
			} else if (block.type === "tool_result" || block.type === "toolResult") {
				const id =
					typeof block.tool_use_id === "string"
						? block.tool_use_id
						: typeof block.toolCallId === "string"
							? block.toolCallId
							: typeof block.id === "string"
								? block.id
								: null;
				resolveResult(id, !isErrorResult(block));
			}
		}
	};

	for (const line of log.split(/\r?\n/)) {
		if (!line.startsWith("{")) continue;
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(event)) continue;

		// Claude Code / Command Code / Pi message blocks
		if (event.type === "event" && isRecord(event.event) && event.event.type === "message_end" && Array.isArray(event.event.content)) {
			inspectBlocks(event.event.content);
		}
		if ((event.type === "assistant" || event.type === "user" || event.type === "message_end") && isRecord(event.message) && Array.isArray(event.message.content)) {
			inspectBlocks(event.message.content);
		}
		if (event.type === "tool_result" || event.type === "toolResult") {
			const id =
				typeof event.tool_use_id === "string"
					? event.tool_use_id
					: typeof event.toolCallId === "string"
						? event.toolCallId
						: typeof event.id === "string"
							? event.id
							: null;
			resolveResult(id, !isErrorResult(event));
		}

		// Pi tool_execution_start / tool_execution_end
		if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
			const id = typeof event.toolCallId === "string" ? event.toolCallId : typeof event.id === "string" ? event.id : null;
			recordStart(id, structuredPathsFromTool(event.toolName, event.args));
		}
		if (event.type === "tool_execution_end") {
			const id = typeof event.toolCallId === "string" ? event.toolCallId : typeof event.id === "string" ? event.id : null;
			resolveResult(id, !isErrorResult(event));
		}

		// OpenCode part: only confirmed when state.status === "completed"
		if (isRecord(event.part) && typeof event.part.tool === "string" && isRecord(event.part.state)) {
			const status = typeof event.part.state.status === "string" ? event.part.state.status.toLowerCase() : "";
			if (status === "completed" || status === "done" || status === "success") {
				addConfirmed(structuredPathsFromTool(event.part.tool, event.part.state.input));
			}
		}

		// Codex structured items: only confirmed on item.completed without error/failure
		if (event.type === "item.completed" && isRecord(event.item)) {
			const item = event.item;
			if (!isErrorResult(item)) {
				if (item.type === "file_change") {
					const rawPaths: string[] = [];
					if (Array.isArray(item.changes)) {
						for (const change of item.changes) {
							if (isRecord(change) && typeof change.path === "string" && change.path.trim()) rawPaths.push(change.path.trim());
						}
					}
					if (typeof item.path === "string" && item.path.trim()) rawPaths.push(item.path.trim());
					addConfirmed(rawPaths);
				}
				if (item.type === "tool_call" && isRecord(item.toolCall)) {
					const call = item.toolCall;
					const fn = isRecord(call.function) ? call.function : null;
					const name = typeof call.name === "string" ? call.name : typeof fn?.name === "string" ? fn.name : "";
					if (name) addConfirmed(structuredPathsFromTool(name, call.arguments ?? call.input ?? fn?.arguments));
				}
			}
		}

		// Kimi / OpenAI chat role-based events
		if (event.role === "assistant") {
			if (Array.isArray(event.content)) inspectBlocks(event.content);
			if (Array.isArray(event.tool_calls)) {
				for (const tc of event.tool_calls) {
					if (!isRecord(tc)) continue;
					const fn = isRecord(tc.function) ? tc.function : null;
					const name = typeof fn?.name === "string" ? fn.name : typeof tc.name === "string" ? tc.name : "";
					const id = typeof tc.id === "string" ? tc.id : null;
					if (name) recordStart(id, structuredPathsFromTool(name, fn?.arguments ?? tc.arguments));
				}
			}
		}
		if (event.role === "tool") {
			const id = typeof event.tool_call_id === "string" ? event.tool_call_id : typeof event.toolCallId === "string" ? event.toolCallId : null;
			resolveResult(id, !isErrorResult(event));
		}
	}

	return confirmed;
}
