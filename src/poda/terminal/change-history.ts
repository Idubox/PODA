/**
 * PODA terminal — what is known of the changes of one file: which work made each one, for what task, who reviewed it and which test ran on
 * it afterwards.
 *
 * It only joins what is written already (the record of delegations, the tasks of this project and git). It keeps nothing of its own, starts
 * nobody, and says what those records cannot tell: PODA notes changes by file, never by line, so whose a line is only git can say.
 */
import { readFileSync } from "node:fs";
import { redactSecretsInText } from "../../security-scan.js";
import { gitIn } from "./audit-evidence.js";
import { outcomeOf, type PodaDelegationRecord } from "./delegations.js";
import { fileKey } from "./file-key.js";
import { hashOf, judgedByAudit, testChecksOf, testScopeCovers, type EvidenceStageOptions, type TestCheck } from "./learning.js";
import { topLevelDeclarationName } from "./removal-warning.js";
import type { TaskCheckpoint } from "./task-recovery.js";

export type HistoryTask = Pick<TaskCheckpoint, "id" | "title" | "operations">;

export interface HistoryFacts {
	/** Relative to the project. */
	readonly file: string;
	readonly history: readonly PodaDelegationRecord[];
	readonly project: string;
	readonly tasks: readonly HistoryTask[];
	readonly events?: EvidenceStageOptions["events"];
	/** What the file has now, by the same fingerprint as the record. */
	readonly now?: string;
	/** What git says of the file, or of the declaration that was asked for. */
	readonly git?: readonly string[];
}

const MAX_CHANGES = 10;
const MAX_REVIEWS = 3;
const when = (at: string): string => at.slice(0, 16).replace("T", " ");
const short = (text: string, max: number): string => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };
const known = (hash: string | undefined): hash is string => hash !== undefined && hash !== "unknown" && !hash.endsWith(":truncated64m");

/** The records that changed a file of this project, oldest first, and how many of a file of that name do not say of which project it was. */
export function changesOf(history: readonly PodaDelegationRecord[], file: string, project: string): { readonly own: readonly PodaDelegationRecord[]; readonly unsure: number } {
	const wanted = fileKey(file);
	const own: PodaDelegationRecord[] = [];
	let unsure = 0;
	for (const record of history) {
		if (record.kind !== "run" && !(record.kind === "direct" && (record.direct === "edit" || record.direct === "undo") && record.ok !== false)) continue;
		if (record.project && record.project !== project) continue;
		if (![...(record.changed ?? []), ...(record.kind === "direct" && record.file ? [record.file] : [])].some((one) => fileKey(one) === wanted)) continue;
		if (record.project) own.push(record);
		else unsure += 1;
	}
	return { own: own.sort((a, b) => a.at.localeCompare(b.at)), unsure };
}

function whoOf(record: PodaDelegationRecord): string {
	if (record.kind === "direct") return `the orchestrator ${record.direct === "undo" ? "undid its own edit" : "edited it"}`;
	return `${record.ranSlot ?? record.slot ?? "an agent"}${record.harness ? ` (${record.harness}${record.model ? ` · ${record.model}` : ""})` : ""}${record.runId ? ` · run ${record.runId}` : ""} · ${outcomeOf(record).replace("_", " ")}`;
}

/** The task it was made for, and what was asked of the agent, as short as the task keeps it. */
function taskOf(record: PodaDelegationRecord, file: string, tasks: readonly HistoryTask[]): string | null {
	const at = Date.parse(record.at);
	for (const task of tasks) {
		const op = task.operations.find((one) => (record.kind === "run"
			? Boolean(record.runId) && one.runId === record.runId
			// An edit has no run: it is the one of this file that ended when the record was written.
			: one.kind === record.direct && one.effect !== undefined && fileKey(one.effect.file) === fileKey(file) && Date.parse(one.startedAt) <= at + 1_000 && Math.abs(Date.parse(one.updatedAt) - at) <= 5_000));
		if (op) return `for: "${short(task.title, 100)}" (${task.id})${record.kind === "run" ? ` · asked: ${short(op.label, 110)}` : ""}`;
	}
	return null;
}

function verdictOf(audit: PodaDelegationRecord, runId: string | null | undefined): string {
	const outcome = outcomeOf(audit);
	if (outcome !== "finished") return `did not finish its review (${outcome.replace("_", " ")})`;
	if (audit.verdict === "blocked") return "could not see the changes";
	const found = (runId ? audit.attributed?.[runId] : undefined) ?? audit.defects ?? 0;
	if (found > 0) return `found ${found} problem${found === 1 ? "" : "s"}${runId && audit.attributed?.[runId] !== undefined ? " in this work" : ""}`;
	if (audit.verdict === "partial") return "found nothing, but did not see all the changes";
	return audit.clean ? "found nothing" : "left it inconclusive";
}

/** The file said as a history, newest change first. */
export function historyText(facts: HistoryFacts): string {
	const { file, history, project, tasks } = facts;
	const { own, unsure } = changesOf(history, file, project);
	const wanted = fileKey(file);
	const since = history[0]?.at;
	const lines: string[] = [];
	if (own.length === 0) lines.push(`${file}: PODA has no record of changing it${since ? ` (its record begins ${when(since)})` : ""}. Someone may have changed it outside PODA.`);
	else {
		lines.push(`${file}: ${own.length} recorded change${own.length === 1 ? "" : "s"}, newest first${own.length > MAX_CHANGES ? `, the last ${MAX_CHANGES}` : ""}. Read from what PODA had written: no agent.`);
		const left = hashOf(own.at(-1)!.fileHashes, file);
		if (known(left) && known(facts.now)) lines.push(left === facts.now ? "The file is now as the newest one left it." : "The file has changed since the newest one: by hand, with git, or by something that PODA did not record.");
	}
	const audits = history.filter((one) => one.kind === "run" && (one.verdict !== undefined || one.audited !== undefined) && (!one.project || one.project === project));
	const tests = testChecksOf(history, facts.events, project).filter((test) => (!test.project || test.project === project) && testScopeCovers(test.scope, file));
	for (let index = own.length - 1; index >= Math.max(0, own.length - MAX_CHANGES); index--) {
		const record = own[index]!;
		const at = Date.parse(record.at);
		const until = own[index + 1] ? Date.parse(own[index + 1]!.at) : Infinity;
		const content = hashOf(record.fileHashes, file);
		lines.push("", `${when(record.at)} · ${whoOf(record)}`);
		const task = taskOf(record, file, tasks);
		if (task) lines.push(`  ${task}`);
		const others = (record.changed ?? []).filter((one) => fileKey(one) !== wanted);
		if (others.length > 0) lines.push(`  with it: ${others.slice(0, 5).join(", ")}${others.length > 5 ? ` and ${others.length - 5} more` : ""}`);
		if (record.exclusive === false) lines.push("  another agent was writing at the same time: the change may be of the other");
		if (record.dirty?.some((one) => fileKey(one) === wanted)) lines.push("  it had changes without a commit before this: not all of its diff is of this work");
		const reviews = audits.filter((audit) => {
			const read = Date.parse(audit.at);
			if (read < at || audit === record) return false;
			return (record.runId && judgedByAudit(audit).includes(record.runId)) || (read < until && audit.evidence?.files?.some((one) => fileKey(one) === wanted));
		});
		for (const audit of reviews.slice(-MAX_REVIEWS)) {
			const read = hashOf(audit.evidence?.hashes, file);
			lines.push(`  review: ${when(audit.at)} · ${audit.ranSlot ?? audit.slot ?? "an auditor"}${audit.runId ? ` · run ${audit.runId}` : ""} ${verdictOf(audit, record.runId)}${known(read) && known(content) && read !== content ? "; it read another content than the one this left" : ""}`);
		}
		const ran = tests.filter((test) => Date.parse(test.at) >= at && Date.parse(test.at) < until).at(-1);
		if (ran) lines.push(`  test: ${sayTest(ran, file, content)}`);
		if (reviews.length === 0 && !ran) lines.push("  no review or test of it is on record");
	}
	if (unsure > 0) lines.push("", `${unsure} older record${unsure === 1 ? "" : "s"} of a file with this name do not say of which project: left out.`);
	if (facts.git?.length) lines.push("", ...facts.git);
	return redactSecretsInText(lines.join("\n"));
}

function sayTest(test: TestCheck, file: string, content: string | undefined): string {
	const read = hashOf(test.revision, file);
	const same = !known(read) ? "; which content it ran on is not known" : known(content) && read !== content ? "; it ran on another content than the one this left" : "";
	return `${when(test.at)} · ${test.name}${test.scope.length > 0 ? ` (${test.scope.length} file${test.scope.length === 1 ? "" : "s"})` : " (whole project)"} ${test.ok ? "passed" : "failed"}${same}`;
}

/** Where a declaration of the file begins and ends: up to the next one, without the blank lines and comments that go before that. */
export function declarationLines(file: string, text: string, name: string): { readonly from: number; readonly to: number } | { readonly names: readonly string[] } {
	const lines = text.split(/\r?\n/);
	const found = lines.flatMap((line, index) => { const one = topLevelDeclarationName(file, line); return one === null ? [] : [{ name: one, index }]; });
	const at = found.findIndex((one) => one.name === name);
	if (at < 0) return { names: [...new Set(found.map((one) => one.name))] };
	// Several signatures of the same function are one after another.
	let next = at + 1;
	while (found[next]?.name === name) next += 1;
	let to = (found[next]?.index ?? lines.length) - 1;
	while (to > found[at]!.index && /^\s*(?:$|\/\/|\/?\*|#(?!\w)|@)/.test(lines[to]!)) to -= 1;
	return { from: found[at]!.index + 1, to: to + 1 };
}

const GIT_MS = 5_000;
const MAX_COMMITS = 6;

/** What git says of the file: its last commits, or those of the lines of one declaration. Null when that declaration is not in it. */
export function gitHistory(workingDir: string, file: string, target: string, symbol: string | null): { readonly lines: readonly string[] } | { readonly missing: string } {
	const git = gitIn(workingDir, GIT_MS);
	if (symbol === null) {
		const log = git("log", `-${MAX_COMMITS}`, "--no-show-signature", "--format=%h %cs %s", "--", `:(literal)${file}`);
		if (log === null) return { lines: [git.late ? "git did not answer in time: its commits are not said." : "git says nothing of this file."] };
		const commits = log.split("\n").filter(Boolean);
		return { lines: commits.length ? ["Last commits of the file:", ...commits.map((row) => `  ${short(row, 140)}`)] : ["It is in no commit."] };
	}
	let text: string;
	try {
		text = readFileSync(target, "utf8");
	} catch {
		return { missing: `${file} cannot be read now, so ${symbol} cannot be looked for in it.` };
	}
	const place = declarationLines(file, text, symbol);
	if ("names" in place) return { missing: `${file} has no top-level declaration called ${symbol}. ${place.names.length ? `It has: ${place.names.slice(0, 40).join(", ")}${place.names.length > 40 ? ", …" : ""}.` : "None was found in it."}` };
	const head = `${symbol} is in lines ${place.from}-${place.to}. The changes above are of the whole file; of those lines, `;
	const blame = git("blame", "--line-porcelain", "-L", `${place.from},${place.to}`, "--", file);
	if (blame === null) return { lines: [`${head}${git.late ? "git did not answer in time." : "git says nothing: the file may be in no commit."}`] };
	const commits = new Map<string, { readonly date: number; subject: string; count: number }>();
	let sha = "", date = 0;
	for (const row of blame.split("\n")) {
		const begins = /^([0-9a-f]{40,64}) \d+ \d+/.exec(row);
		if (begins) sha = begins[1]!;
		else if (row.startsWith("committer-time ")) date = Number(row.slice(15)) * 1000;
		else if (row.startsWith("summary ")) {
			const one = commits.get(sha);
			if (one) one.count += 1;
			else commits.set(sha, { date, subject: row.slice(8), count: 1 });
		}
	}
	const rows = [...commits].sort((a, b) => b[1].date - a[1].date);
	const loose = rows.find(([one]) => /^0+$/.test(one));
	const made = rows.filter((one) => one !== loose);
	return {
		lines: [
			`${head}git says:`,
			...(loose ? [`  ${loose[1].count} not in a commit yet`] : []),
			...made.slice(0, MAX_COMMITS).map(([one, { date: at, subject, count }]) => `  ${count} from ${one.slice(0, 9)} ${new Date(at).toISOString().slice(0, 10)} ${short(subject, 110)}`),
			...(made.length > MAX_COMMITS ? [`  and from ${made.length - MAX_COMMITS} older commits`] : []),
		],
	};
}

/** `src/a.ts@history` and `src/a.ts@history?name`. */
export function historyRequest(raw: string): { readonly file: string; readonly symbol: string | null } | null {
	const found = /^(.+)@history(?:\?(.+))?$/.exec(raw);
	return found ? { file: found[1]!, symbol: found[2]?.trim() || null } : null;
}
