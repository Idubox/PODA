/**
 * PODA terminal — a long answer of an agent, given in parts.
 *
 * What did not fit in one result was cut and lost, with only the count of its characters. Now it is kept while the turn lasts, and each part
 * says which lines it has, what is in the others and which of them nobody asked for yet: a conclusion drawn from half a report should not
 * pass for one drawn from all of it.
 */

export interface AnswerPart {
	readonly text: string;
	/** Its first and last line in the whole answer, from 1. */
	readonly from: number;
	readonly to: number;
	/** The titles in it, to choose which one to ask for. */
	readonly titles: readonly string[];
}

const TITLE = /^\s{0,3}(?:#{1,4}\s+\S|\*\*[^*]+\*\*:?\s*$)/;
const MAX_TITLES = 6;
/** What the list of the parts that are left may take. */
export const PARTS_NOTE_CHARS = 3_500;
const MAX_TITLE_CHARS = 70;

/** The first `max` characters, without half of a pair at the end. */
export const cutText = (text: string, max: number): string => text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") && text.length > max ? max - 1 : max);

/** Where to end a part that starts at `at`: before a title, or a blank line, or a line, the last one that leaves it reasonably full. */
function endOf(whole: string, at: number, room: number): number {
	const limit = at + room;
	if (whole.length <= limit) return whole.length;
	const since = (share: number): number => at + Math.floor(room * share);
	for (let line = whole.lastIndexOf("\n", limit - 1); line > at && line >= since(0.4); line = whole.lastIndexOf("\n", line - 1)) {
		const next = whole.indexOf("\n", line + 1);
		if (TITLE.test(whole.slice(line + 1, next === -1 ? undefined : next))) return line + 1;
	}
	const blank = whole.lastIndexOf("\n\n", limit - 2);
	if (blank >= since(0.6)) return blank + 2;
	const line = whole.lastIndexOf("\n", limit - 1);
	if (line >= since(0.3)) return line + 1;
	// Half of a pair is no character.
	return /[\uD800-\uDBFF]/.test(whole[limit - 1]!) ? limit - 1 : limit;
}

/** The whole answer in parts of at most `room` characters. Together they are exactly it. */
export function splitAnswer(whole: string, room: number): AnswerPart[] {
	const parts: AnswerPart[] = [];
	let at = 0;
	let line = 1;
	do {
		const end = endOf(whole, at, Math.max(2, room));
		const text = whole.slice(at, end);
		const breaks = text.split("\n").length - 1;
		const titles = text.split("\n").filter((one) => TITLE.test(one)).map((one) => one.replace(/^[\s#*]+|[\s*:]+$/g, "")).map((one) => cutText(one, MAX_TITLE_CHARS));
		parts.push({ text, from: line, to: line + breaks - (text.endsWith("\n") && breaks > 0 ? 1 : 0), titles });
		line += breaks;
		at = end;
	} while (at < whole.length);
	return parts;
}

/**
 * What the other parts have and how to ask for them, in at most `room` characters: the titles go first, and then the lines of each one.
 * `given`: the ones already handed over, by their index.
 */
export function partsNote(parts: readonly AnswerPart[], given: ReadonlySet<number>, runId: string, room = PARTS_NOTE_CHARS): string {
	const left = parts.flatMap((part, index) => (given.has(index) ? [] : [{ part, index }]));
	if (left.length === 0) return `[All ${parts.length} parts of this answer were given.]`;
	const say = (titled: boolean): string =>
		left
			.map(({ part, index }) => {
				const titles = titled ? part.titles.slice(0, MAX_TITLES).join("; ") : "";
				return `part ${index + 1}: lines ${part.from}-${part.to}${titles ? ` · ${titles}${part.titles.length > MAX_TITLES ? "; …" : ""}` : ""}`;
			})
			.join("\n");
	let lines = say(true);
	if (lines.length > room) lines = say(false);
	if (lines.length > room) {
		// Together, the ones that follow one another.
		const groups: { from: number; to: number }[] = [];
		for (const { index } of left) {
			const last = groups.at(-1);
			if (last && last.to === index - 1) last.to = index;
			else groups.push({ from: index, to: index });
		}
		lines = cutText(groups.map(({ from, to }) => `parts ${from + 1}-${to + 1}: lines ${parts[from]!.from}-${parts[to]!.to}`).join("\n"), room);
	}
	return `[Not given yet, so what you conclude does not cover it:\n${lines}\n\`check\` with \`run\` "${runId}#${left[0]!.index + 1}" gives that part, only during this turn.]`;
}

export const partHead = (parts: readonly AnswerPart[], index: number): string => `part ${index + 1} of ${parts.length}, lines ${parts[index]!.from}-${parts[index]!.to} of ${parts.at(-1)!.to}`;
