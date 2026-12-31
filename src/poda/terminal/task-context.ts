/**
 * PODA terminal — what the user said in a task, once each and in order, and which of it a recovery packet carries.
 *
 * It only reads: the brief and the event log of task-recovery.ts are where everything is kept. The words of a message decide
 * at most who goes first when not all fit, never whether it holds: that is for the user, and for whoever reads the messages.
 * Why it is like this: docs/poda/continuidad-2027-audit.md.
 */
import { turnLink } from "./intent.js";
import { extractCriticalConstraints, LIVE_MSG_RANK, type LiveMessageState, type TaskEvent } from "./task-recovery.js";

/** The whole packet, with everything it says besides the messages. A ceiling, not a size to reach. */
export const PACKET_LIMIT_CHARS = 24_000;
/** The most that a message takes when it does not fit whole. More of it would still not be all of it. */
const PARTIAL_CHARS = 8_000;
const PARTIAL_MIN_CHARS = 800;
/** From this length on, a text said again is pointed at instead of repeated. */
const SAME_TEXT_CHARS = 60;
/** An answer of the model goes whole up to here; a longer one, only the part that is referred to. */
const REPLY_WHOLE_CHARS = 2_000;
const REPLY_PART_CHARS = 1_200;
export const REPLIES_TOTAL_CHARS = 4_000;

/**
 * What is known of a message once its turn ended. `received`: the CLI printed something and there was no answer.
 * `uncertain`: it was started and printed nothing. `undelivered`: the CLI was never started.
 */
export type TurnDelivery = "answered" | "received" | "uncertain" | "undelivered";

export interface ModelReply {
	readonly seq: number;
	readonly text: string;
	/** False when only its first characters were kept, as the logs of earlier versions did. */
	readonly whole: boolean;
	readonly by: string;
	readonly session: string | null;
}

export interface UserMessage {
	/** Number of its event: the brief is #1. */
	readonly seq: number;
	readonly kind: "brief" | "message" | "correction" | "goal_change" | "live";
	readonly text: string;
	readonly at: string;
	readonly live: { readonly id: string; readonly seq: number; readonly state: LiveMessageState; readonly note: string; readonly critico: boolean; readonly updatedAt: string; readonly receiptHash: string } | null;
	/** `unrecorded`: the last one, and nothing says how its turn ended. Null: a log that did not keep it. */
	readonly delivery: TurnDelivery | "unrecorded" | null;
	readonly stopped: boolean;
	/** The answer that the user had in front when writing it. */
	readonly after: ModelReply | null;
}

export interface TaskLog {
	readonly messages: readonly UserMessage[];
	readonly replies: readonly ModelReply[];
	/** Who had the task, one after another: what was chosen and what answered. */
	readonly route: readonly string[];
	/** The one chosen last, when it has not been asked anything yet. */
	readonly chosen: string | null;
	/** Contexts that a session was given and answered: which messages it did not carry whole. */
	readonly recoveries: readonly { readonly seq: number; readonly session: string; readonly left: readonly number[] }[];
	/** The last event of each session that answered. */
	readonly sessions: ReadonlyMap<string, number>;
}

type Writable<T> = { -readonly [K in keyof T]: T[K] };
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const nameOf = (value: unknown): string => {
	const o = value as { cli?: unknown; model?: unknown } | null | undefined;
	return o && str(o.cli) ? `${str(o.cli)}/${str(o.model)}` : "";
};

/** Cut at a word, and saying that it is cut. */
export function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const head = text.slice(0, max - 1);
	const space = head.lastIndexOf(" ");
	return `${(space > max / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** The log as a conversation: every message of the user once, where it was first said, with what became of it. `current`: the one being sent. */
export function readTaskLog(brief: string, events: readonly TaskEvent[], current: string | null = null): TaskLog {
	const messages: Writable<UserMessage>[] = [];
	const replies: Writable<ModelReply>[] = [];
	const live = new Map<string, Writable<UserMessage>>();
	const recoveries: { seq: number; session: string; left: readonly number[] }[] = [];
	const sessions = new Map<string, number>();
	const steps: { chosen: string; answered: string; tried?: boolean }[] = [];
	let closed = 0;
	for (const { seq, at, type, data } of events) {
		const add = (kind: UserMessage["kind"], text: string): Writable<UserMessage> => {
			const said: Writable<UserMessage> = { seq, kind, text, at, live: null, delivery: null, stopped: false, after: replies.at(-1) ?? null };
			messages.push(said);
			return said;
		};
		if (type === "task_start") {
			add("brief", brief);
			if (nameOf(data.orchestrator)) steps.push({ chosen: nameOf(data.orchestrator), answered: "" });
		} else if (type === "instruction" || type === "correction") {
			if (str(data.text)) add(type === "correction" ? "correction" : "message", str(data.text));
		} else if (type === "goal_change") {
			if (str(data.goal)) add("goal_change", str(data.goal));
		} else if (type === "live_msg") {
			const msg = data.msg as { id?: unknown; seq?: unknown; text?: unknown; state?: unknown; note?: unknown; critico?: unknown; receiptHash?: unknown } | undefined;
			if (!str(msg?.id) || typeof msg?.text !== "string") continue;
			const state = str(msg.state) as LiveMessageState;
			const known = live.get(str(msg.id));
			const before = known?.live;
			const next = {
				id: str(msg.id),
				seq: Number(msg.seq) || 0,
				state: before && LIVE_MSG_RANK[before.state] > LIVE_MSG_RANK[state] ? before.state : state,
				note: str(msg.note) || before?.note || "",
				critico: msg.critico === true,
				updatedAt: at,
				receiptHash: str(msg.receiptHash) || before?.receiptHash || "",
			};
			if (known) known.live = next;
			else {
				const said = add("live", msg.text);
				said.live = next;
				live.set(next.id, said);
			}
		} else if (type === "declared") {
			closed = seq;
			const whole = typeof data.reply === "string";
			const text = whole ? str(data.reply) : str(data.text);
			if (text) replies.push({ seq, text, whole: whole && data.replyCut !== true, by: str(data.by), session: null });
		} else if (type === "transfer") {
			if (nameOf(data.to)) steps.push({ chosen: nameOf(data.to), answered: "" });
		} else if (type === "recovered") {
			recoveries.push({ seq, session: "", left: Array.isArray(data.left) ? data.left.map(Number) : [] });
		} else if (type === "state") {
			const turn = data.turn as { message?: unknown; delivery?: unknown; stopped?: unknown; model?: unknown } | undefined;
			const session = str((data.sessionRef as { id?: unknown } | null | undefined)?.id);
			if (turn || nameOf(data.orchestrator) || session) closed = seq;
			const said = turn ? messages.find((m) => m.seq === turn.message) : undefined;
			if (said) {
				said.delivery = str(turn!.delivery) as TurnDelivery;
				said.stopped = turn!.stopped === true;
			}
			if (turn && steps.length > 0) steps.at(-1)!.tried = true;
			if (!session) continue;
			sessions.set(session, seq);
			// The answer and the context of a turn are written right before its end, which is what says whose they were.
			const reply = replies.at(-1);
			if (reply && !reply.session) reply.session = session;
			const given = recoveries.at(-1);
			if (given && !given.session) given.session = session;
			const chosen = nameOf(data.orchestrator);
			if (!chosen) continue;
			const served = str(turn?.model);
			const answered = served && !chosen.endsWith(`/${served}`) ? `${chosen} (served by ${served})` : chosen;
			const step = steps.at(-1);
			if (step && !step.answered) step.answered = answered;
			else if (!step || step.answered !== answered) steps.push({ chosen, answered });
		}
	}
	if (!messages.some((m) => m.kind === "brief")) messages.unshift({ seq: 1, kind: "brief", text: brief, at: "", live: null, delivery: null, stopped: false, after: null });
	const said = messages.filter((m) => !m.live);
	// The one being sent now is already written, and nobody expects its answer yet.
	const last = said.at(-1)?.text === current ? said.at(-2) : said.at(-1);
	if (last && last.delivery === null && last.seq > closed) last.delivery = "unrecorded";
	const latest = steps.at(-1);
	const chosen = latest && !latest.answered && !latest.tried ? steps.pop()!.chosen : null;
	const route = steps.map((step) => (!step.answered ? `${step.chosen} (${step.tried ? "did not answer" : "not used"})` : step.answered.startsWith(step.chosen) ? step.answered : `${step.answered} (chosen first: ${step.chosen})`));
	return { messages, replies, route, chosen, recoveries: recoveries.filter((r) => r.session), sessions };
}

/** Why a message is not something the user is asking now, or null when it is. */
export function whyGone(m: UserMessage): string | null {
	if (m.live?.state === "cancelled") return "cancelled: not an instruction";
	if (m.live?.state === "recovered") return m.live.note === "sent as next turn" ? "sent again as the next message" : "never sent: back in the user's editor";
	return m.live?.note === "completed" ? "done: it was for one time" : null;
}
export const unconfirmed = (m: UserMessage): boolean => m.live !== null && m.live.state !== "cli_received" && whyGone(m) === null;
export const unanswered = (m: UserMessage): boolean => m.live === null && m.delivery !== null && m.delivery !== "answered";

const DELIVERY: Readonly<Record<string, string>> = {
	received: "received by the CLI, without an answer",
	uncertain: "maybe delivered, without an answer",
	undelivered: "never delivered",
	unrecorded: "no record of an answer",
};
/** Where a message came from and what became of it, only when it is not a plain one that was answered. */
export function marksOf(m: UserMessage): string {
	return [
		...(m.kind === "correction" ? ["correction"] : m.kind === "goal_change" ? ["goal change"] : []),
		...(m.live ? [`written during a turn: ${m.live.state}`] : []),
		...(m.delivery && DELIVERY[m.delivery] ? [DELIVERY[m.delivery]!] : []),
		...(m.stopped ? ["the user stopped its turn"] : []),
	].join("; ");
}

/** Messages that a session already has: the ones it answered and the ones of the contexts that it was given whole. */
export function knownBy(log: TaskLog, session: string | null): ReadonlySet<number> {
	const until = session ? log.sessions.get(session) : undefined;
	// Without a record of that session, all that is known is that one that answered had the brief.
	if (until === undefined) return new Set(log.replies.length > 0 ? [1] : []);
	return new Set(log.messages.filter((m) => {
		if (m.seq >= until) return false;
		const given = log.recoveries.filter((r) => r.session === session && r.seq > m.seq).at(-1);
		if (given) return !given.left.includes(m.seq);
		return !unanswered(m) && !unconfirmed(m);
	}).map((m) => m.seq));
}

// ------------------------------------------------------------ which ones go when not all fit

export interface Piece {
	readonly head: string;
	/** Empty when it is whole. */
	readonly tail: string;
	readonly missing: number;
	/** Said again later: only that is said here. 0 is the message being sent now. */
	readonly sameAs: number | null;
}
export type Pieces = ReadonlyMap<number, Piece>;
const whole = (text: string): Piece => ({ head: text, tail: "", missing: 0, sameAs: null });

export function headOf(m: UserMessage): string {
	const marks = marksOf(m);
	if (m.kind !== "brief") return `#${m.seq}${marks ? ` [${marks}]` : ""} `;
	return `#1 · original brief (${m.text.length} chars${marks ? `; ${marks}` : ""}`;
}
/** One message as the packet says it. */
export function sayMessage(m: UserMessage, piece: Piece): string {
	const brief = m.kind === "brief";
	if (piece.sameAs !== null) return `${headOf(m)}${brief ? "): " : ""}the same text as ${piece.sameAs === 0 ? "the message sent now, below" : `#${piece.sameAs}`}`;
	if (!piece.tail) return `${headOf(m)}${brief ? ", verbatim):\n" : ""}${piece.head}`;
	return `${headOf(m)}${brief ? ", partial):\n" : ""}${piece.head}\n… [${piece.missing} chars of #${m.seq} are missing here]\n${piece.tail}`;
}

/** Every message whole; a text said again only where it was said last. */
export function allPieces(messages: readonly UserMessage[], current: string | null): Map<number, Piece> {
	const last = new Map<string, number>();
	for (const m of messages) if (m.text.length >= SAME_TEXT_CHARS) last.set(m.text, m.seq);
	if (current !== null && current.length >= SAME_TEXT_CHARS) last.set(current, 0);
	return new Map(messages.map((m) => {
		const same = last.get(m.text);
		return [m.seq, same !== undefined && same !== m.seq ? { head: "", tail: "", missing: 0, sameAs: same } : whole(m.text)];
	}));
}

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}_-]{5,}/gu) ?? []);

/**
 * Who goes first, best first: the newest, the brief, the ones without an answer, the last short ones, the ones that change
 * something or share words with what is asked now, and the rest from the newest back.
 */
function inOrderOfNeed(messages: readonly UserMessage[], current: string | null): { readonly m: UserMessage; readonly level: number }[] {
	const asked = wordsOf(current ?? "");
	const newest = [...messages].reverse();
	const common = new Map<string, number>();
	if (asked.size > 0) for (const m of messages) for (const word of wordsOf(m.text)) if (asked.has(word)) common.set(word, (common.get(word) ?? 0) + 1);
	const about = (m: UserMessage): boolean => asked.size > 0 && [...wordsOf(m.text)].some((word) => asked.has(word) && common.get(word)! <= Math.max(3, messages.length / 10));
	const levelOf = (m: UserMessage, i: number): number =>
		i === 0 ? 0 : m.kind === "brief" ? 1 : unanswered(m) || unconfirmed(m) ? 2 : i < 5 && m.text.length <= 1_500 ? 3
		: m.kind === "correction" || m.kind === "goal_change" || extractCriticalConstraints(m.text).length > 0 || labelsIn(m.text).length > 0 || about(m) ? 4 : 5;
	return newest.map((m, i) => ({ m, level: levelOf(m, i) })).sort((a, b) => a.level - b.level);
}

/** The messages that go in `room` characters, the most needed first in the map. Whole ones before parts of long ones. */
export function choosePieces(messages: readonly UserMessage[], room: number, current: string | null): Map<number, Piece> {
	const all = allPieces(messages, current);
	const chosen = new Map<number, Piece>();
	const ranked = inOrderOfNeed(messages, current).filter(({ m }) => all.get(m.seq)!.sameAs === null);
	const cost = (m: UserMessage, text: number): number => headOf(m).length + text + 12;
	const long = ranked.filter(({ m }) => m.text.length > room / 2);
	const kept = (level: number): number => (level <= 1 ? 4_000 : level <= 4 ? 1_500 : 0);
	let held = Math.min(room / 2, long.reduce((sum, { level }) => sum + kept(level), 0));
	let left = room - held;
	const later: typeof ranked = [...long];
	for (const one of ranked) {
		if (long.includes(one)) continue;
		const size = cost(one.m, one.m.text.length);
		if (size <= left) {
			chosen.set(one.m.seq, all.get(one.m.seq)!);
			left -= size;
		} else if (one.level <= 4) later.push(one);
	}
	for (const { m, level } of later.sort((a, b) => a.level - b.level)) {
		const own = m.text.length > room / 2 ? Math.min(held, kept(level)) : 0;
		held -= own;
		const take = Math.min(PARTIAL_CHARS, left + own - cost(m, 60));
		left += own;
		if (take < PARTIAL_MIN_CHARS) continue;
		if (take >= m.text.length) chosen.set(m.seq, whole(m.text));
		else {
			const half = Math.floor(take / 2);
			chosen.set(m.seq, { head: m.text.slice(0, half), tail: m.text.slice(-half), missing: m.text.length - 2 * half, sameAs: null });
		}
		left -= cost(m, Math.min(take, m.text.length) + 60);
	}
	// The ones that only point go with the one they point at.
	for (const m of messages) {
		const piece = all.get(m.seq)!;
		if (piece.sameAs !== null && (piece.sameAs === 0 || chosen.has(piece.sameAs)) && cost(m, 40) <= left) {
			chosen.set(m.seq, piece);
			left -= cost(m, 40);
		}
	}
	const rank = new Map(ranked.map(({ m }, i) => [m.seq, i]));
	return new Map([...chosen].sort((a, b) => (rank.get(a[0]) ?? Infinity) - (rank.get(b[0]) ?? Infinity) || 0));
}

/** `#3, #7 … #20 (5)`: runs of messages that are one after another in the task. */
export function sayNumbers(seqs: readonly number[], messages: readonly UserMessage[]): string {
	const place = new Map(messages.map((m, i) => [m.seq, i]));
	const runs: number[][] = [];
	for (const seq of [...seqs].sort((a, b) => a - b)) {
		const run = runs.at(-1);
		if (run && place.get(seq) === place.get(run.at(-1)!)! + 1) run.push(seq);
		else runs.push([seq]);
	}
	const said = runs.map((run) => (run.length < 3 ? run.map((seq) => `#${seq}`).join(", ") : `#${run[0]} … #${run.at(-1)} (${run.length})`));
	return said.length > 12 ? `${said.slice(0, 6).join(", ")}, … ${said.length - 12} more …, ${said.slice(-6).join(", ")}` : said.join(", ");
}

// ------------------------------------------------------------ what the user said of an answer of the model

const LABEL_RE = /(?:[Oo]pci[oó]n|[Oo]ption|[Aa]lternativa|[Aa]lternative|[Pp]ropuesta|[Pp]lan|[Pp]unto)\s+["'«*]*([A-Z]|[b-df-h]|\d{1,2})(?![\p{L}\p{N}])|(?:^|[\s,])(?:[Ll]a|[Ee]l|[Cc]on|[Tt]he)\s+["'«*]*([A-Z]|[b-df-h])(?![\p{L}\p{N}/&'’+#])/gu;
/** Options that a message names without saying what they are: "vamos con la B", "option 2". */
export function labelsIn(text: string): string[] {
	const found = [...text.matchAll(LABEL_RE)].filter((one) => !(one[2] && /the\s/i.test(one[0]) && NOT_AN_OPTION_RE.test(text.slice(one.index + one[0].length))));
	const vowels = [...text.matchAll(CHOSEN_VOWEL_RE)].filter((one) => !SPEAKS_OF_LETTERS_RE.test(text.slice(0, one.index + one[1]!.length)));
	return [...new Set([...found.map((one) => one[1] ?? one[2]!), ...vowels.map((one) => one[2]!)].map((label) => label.toUpperCase()))];
}
/** A lowercase "a" or "e" is nearly always a word: it is an option only when it is chosen and nothing of the phrase follows. */
const CHOSEN_VOWEL_RE = /((?<!\p{L})(?:(?:con|por|elijo|prefiero|escojo)\s+la|opci[oó]n))\s+["'«*]*([ae])["'»*]*(?=[ \t]*(?:$|[\r\n.,;:!?()…]))/giu;
/** "termina con la a", "cambia la a por la e": letters, not options. */
const SPEAKS_OF_LETTERS_RE = /(?:(?:empie|empez|comien|comenz|termin|acab|escrib)\p{L}*\s+(?:con|por)|(?:cambi|sustitu|reempla)[^.,;:!?\n]*\spor)\s+la$/iu;
/** "the C compiler" speaks of a compiler; "the B option" and "the B, please" of an option. */
const NOT_AN_OPTION_RE = /^\s+(?!(?:options?|one|plan|alternative|proposal|and|or|but|please|is|was|from|that|which|with|because|if|for|in|as|instead)\b)[a-z]/;
/** Where a text says what an option is ("B. SQLite", "**B)** …", "Opción B: …"), or -1. */
function placeOf(text: string, label: string, from = 0): number {
	const found = new RegExp(`(?:^|[\\s(*_«"])(?:[Oo]pci[oó]n |[Oo]ption |[Aa]lternativa |[Pp]lan |[Pp]unto )?\\**${label}\\**\\s?[.):—–-]\\**\\s*\\S`, "u").exec(text.slice(from));
	return found ? from + found.index : -1;
}
const offers = (text: string, a: string, b: string): boolean => placeOf(text, a) >= 0 && placeOf(text, b, placeOf(text, a) + 1) >= 0;

export interface ReplyRef {
	readonly reply: ModelReply;
	/** Messages that refer to it; 0 is the one being sent now. */
	readonly by: readonly number[];
	readonly text: string;
	readonly partial: boolean;
	/** Options of this answer that those messages name: with several answers in the packet, it is this one that they mean. */
	readonly labels?: readonly string[];
}
/** An option that a message names and that is not in anything PODA kept or can send. */
export interface OpenRef { readonly seq: number; readonly label: string }

/** The option that is named, up to the next one. */
function partOf(reply: ModelReply, label: string | null): string {
	if (label === null) return reply.text.slice(0, REPLY_PART_CHARS);
	const from = placeOf(reply.text, label);
	const next = /\d/.test(label) ? String(Number(label) + 1) : String.fromCharCode(label.charCodeAt(0) + 1);
	const until = placeOf(reply.text, next, from + label.length + 1);
	return reply.text.slice(from, until > from ? until : undefined).trim().slice(0, REPLY_PART_CHARS);
}

/**
 * The answers without which a message of the user does not say what it asks. It looks at labels and at the shape of the
 * answer; it does not interpret what was accepted. `room`: what all of them may take, the newest first.
 */
export function repliesFor(log: TaskLog, shown: readonly UserMessage[], current: string | null, room: number, knows: (reply: ModelReply) => boolean): { readonly refs: readonly ReplyRef[]; readonly open: readonly OpenRef[] } {
	const refs = new Map<number, { reply: ModelReply; by: number[]; text: string; partial: boolean }>();
	const open: OpenRef[] = [];
	let left = room;
	const lastReply = log.replies.at(-1) ?? null;
	const asks = [{ seq: 0, text: current ?? "", after: lastReply }, ...[...shown].reverse()];
	for (const { seq, text, after } of asks) {
		if (!after) continue;
		const before = log.replies.filter((r) => r.seq <= after.seq).slice(-6).reverse();
		const wanted: { reply: ModelReply; label: string | null }[] = [];
		for (const label of labelsIn(text)) {
			const where = before.find((r) => placeOf(r.text, label) >= 0);
			if (where) wanted.push({ reply: where, label });
			// The options may be the user's own, in another message or in this one.
			else if (!after.whole && placeOf(text, label) < 0 && !log.messages.some((m) => m.seq < (seq || Infinity) && placeOf(m.text, label) >= 0)) open.push({ seq, label });
		}
		if (wanted.length === 0) {
			const accepts = turnLink(text) === "continuation" && !/^\W*(?:contin|sig|pros|go on|keep|carry)/i.test(text);
			const chooses = (text.length <= 280 && offers(after.text, "A", "B")) || (text.length <= 80 && offers(after.text, "1", "2"));
			// The last one is what the user has in front: a short one goes even if nothing says that it is referred to.
			if (accepts || chooses || (seq === 0 && after.text.length <= REPLY_WHOLE_CHARS)) wanted.push({ reply: after, label: null });
		}
		for (const { reply, label } of wanted) {
			if (knows(reply)) continue;
			const had = refs.get(reply.seq);
			if (had) {
				if (!had.by.includes(seq)) had.by.push(seq);
				if (!had.partial || label === null || had.text.includes(partOf(reply, label))) continue;
			}
			const size = (part: string): number => part.length + 200;
			const part = partOf(reply, label);
			const full = !had && reply.text.length <= REPLY_WHOLE_CHARS && size(reply.text) <= left;
			const put = full ? reply.text : part;
			if (size(put) > left) {
				if (label !== null) open.push({ seq, label });
				continue;
			}
			left -= size(put);
			if (had) had.text = `${had.text}\n…\n${put}`;
			else refs.set(reply.seq, { reply, by: [seq], text: put, partial: !reply.whole || put.length < reply.text.length });
		}
	}
	return { refs: [...refs.values()].sort((a, b) => a.reply.seq - b.reply.seq), open };
}
