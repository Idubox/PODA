/**
 * PODA terminal — the tools of a server, as the armario lists them.
 *
 * Whole definitions are what is needed to call ONE tool, and a server with forty of them gave all of them each time: tens of thousands of
 * characters, cut before the end, so that the last tools seemed not to exist. A long list now names every tool with its arguments in one
 * line, and the definition of one comes when it is asked for.
 */

import { cutText } from "./answer-parts.js";

export interface ListedTool {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema?: unknown;
}

/** Up to here the definitions go whole, as always: asking for one more thing would cost more than they do. */
export const WHOLE_LIST_CHARS = 8_000;
/** What the short one may take: the answer of the armario is cut at some more than this. */
const SHORT_LIST_CHARS = 40_000;
const DESCRIPTION_CHARS = 400;
const SHORT_DESCRIPTION_CHARS = 140;
const SIGNATURE_CHARS = 260;
const VALUES_CHARS = 60;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const clip = (text: string, max: number): string => (text.length > max ? `${cutText(text, max - 1).trimEnd()}…` : text);
const oneLine = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();

function typeOf(schema: unknown): string {
	if (!isRecord(schema)) return "any";
	if (Array.isArray(schema.enum)) {
		const values = schema.enum.map((value) => JSON.stringify(value)).join("|");
		return values.length <= VALUES_CHARS ? values : `${typeof schema.enum[0]}, one of ${schema.enum.length}`;
	}
	if (schema.type === "array") return `${typeOf(schema.items)}[]`;
	if (typeof schema.type === "string") return schema.type;
	if (Array.isArray(schema.type)) return schema.type.join("|");
	return "any";
}

/** What a tool cannot be called without. Some servers also name there what has a value of its own when it is not given. */
export function requiredOf(schema: unknown): string[] {
	if (!isRecord(schema) || !Array.isArray(schema.required)) return [];
	const properties = isRecord(schema.properties) ? schema.properties : {};
	return schema.required.filter((name): name is string => typeof name === "string" && !(Object.hasOwn(properties, name) && isRecord(properties[name]) && Object.hasOwn(properties[name], "default")));
}

/** Why a tool should not be called with these arguments, or null. `given`: whether the caller gave any at all. */
export function missingFor(schema: unknown, args: Readonly<Record<string, unknown>>, given: boolean): string | null {
	const missing = requiredOf(schema).filter((name) => !Object.hasOwn(args, name));
	if (missing.length > 0) return `it needs ${missing.join(", ")}`;
	// What it needs is said by cases, that are not worked out here: called with nothing, it is its definition that is wanted.
	return !given && isRecord(schema) && ["anyOf", "oneOf", "allOf"].some((name) => Array.isArray(schema[name])) ? "what it needs depends on the case" : null;
}

/** Its arguments in one line: what it needs first, and `?` in the rest. */
export function signatureOf(schema: unknown): string {
	const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : {};
	const needed = requiredOf(schema);
	const names = [...needed, ...Object.keys(properties).filter((name) => !needed.includes(name))];
	const said: string[] = [];
	let room = SIGNATURE_CHARS;
	for (const [index, name] of names.entries()) {
		const one = `${name}${needed.includes(name) ? "" : "?"}: ${typeOf(properties[name])}`;
		room -= one.length + 2;
		// What it needs is always there: without it nobody can call it.
		if (room < 0 && index >= needed.length) return `(${[...said, `… ${names.length - index} more`].join(", ")})`;
		said.push(one);
	}
	return `(${said.join(", ")})`;
}

/** The definition of one tool, whole. */
export const definitionOf = (tool: ListedTool): string => `${tool.name}: ${(tool.description ?? "").trim()}\narguments: ${JSON.stringify(tool.inputSchema ?? {})}`;

/** `refused`: the ones that this agent may not call, which are only named when the list is long. */
export function listTools(server: string, tools: readonly ListedTool[], refused: (tool: ListedTool) => boolean): string {
	const whole = tools.map((tool) => `- ${tool.name}${tool.description ? `: ${clip(oneLine(tool.description), DESCRIPTION_CHARS + 1)}` : ""}${refused(tool) ? " (changes things: not for this agent)" : ""}\n  arguments: ${JSON.stringify(tool.inputSchema ?? {})}`).join("\n");
	const how = `Call one with \`server: "${server}"\`, \`tool\` and \`arguments\``;
	if (whole.length <= WHOLE_LIST_CHARS) return `Tools of ${server}. ${how}:\n${whole}`;
	const usable = tools.filter((tool) => !refused(tool));
	const others = tools.filter(refused);
	// With hundreds of them not even that fits, and the last ones must not seem not to exist: first the descriptions go, then the arguments.
	const ways: readonly ((tool: ListedTool) => string)[] = [
		(tool) => `- ${tool.name}${signatureOf(tool.inputSchema)}${tool.description ? `: ${clip(oneLine(tool.description), SHORT_DESCRIPTION_CHARS)}` : ""}`,
		(tool) => `- ${tool.name}${signatureOf(tool.inputSchema)}`,
		(tool) => `- ${tool.name}`,
	];
	const lines = ways.map((say) => usable.map(say)).find((said, index) => index === ways.length - 1 || said.join("\n").length <= SHORT_LIST_CHARS)!;
	return [
		`The ${tools.length} tools of ${server}, in short: \`?\` marks what is optional. ${how}. With \`tool\` and no \`arguments\`, one that needs them is not called: its whole definition is given.`,
		...lines,
		...(others.length ? [`Not for this agent, because they change things or do not say that they only read: ${others.map((tool) => tool.name).join(", ")}.`] : []),
	].join("\n");
}
