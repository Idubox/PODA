/**
 * #873/P09: large folders are read in pages or by name, and a GitHub comment can be read whole by its id from what was already downloaded.
 * No network: GitHub is a map in memory, everything else is a temporary folder made here.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { lookAt } from "../src/poda/terminal/delegate-server.js";
import type { PublicFetch } from "../src/poda/terminal/github-public.js";
import { ENGRAM_WEB, scene, USUAL } from "./capability-lab.js";

const ENGRAM = "https://github.com/gentle/engram";
const root = (t: TestContext): string => {
	const dir = mkdtempSync(join(tmpdir(), "poda-look-pages-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
};

function namesOf(text: string): string[] {
	return text.split("\n").flatMap((line) => /^(entry-\d+\.txt)(?:\s|$)/.exec(line)?.[1] ?? []);
}

test("P09: folders of 199, 200, 201 and 450 entries are covered by pages without repeats or gaps", (t) => {
	const dir = root(t);
	for (const count of [199, 200, 201, 450]) {
		const folder = `many-${count}`;
		mkdirSync(join(dir, folder));
		for (let at = 1; at <= count; at++) writeFileSync(join(dir, folder, `entry-${String(at).padStart(4, "0")}.txt`), "");
		const plain = lookAt(dir, folder).content[0]!.text;
		const first = namesOf(plain);
		if (count <= 200) {
			assert.equal(first.length, count, `${count}: all in the first listing`);
			assert.equal(plain.split("\n")[0], `${folder}: ${count} entries`, "small folders keep the old line");
			assert.doesNotMatch(plain, /To continue|next:/, `${count}: nothing to continue`);
		} else {
			assert.equal(first.length, 200, `${count}: first page has 200`);
			assert.match(plain, new RegExp(`${count} entries`));
			assert.match(plain, new RegExp(`showing 1-200 of ${count}`), "says how many are shown");
			assert.match(plain, new RegExp(`look "${folder}:201-${Math.min(400, count)}"`), "says the exact command to go on");
		}
		if (count <= 200) continue;
		const seen = [...first];
		let page = 201;
		const pageCount = Math.min(400, count);
		const range = lookAt(dir, `${folder}:${page}-${pageCount}`).content[0]!.text;
		assert.match(range, new RegExp(`showing ${page}-${pageCount} of ${count}`));
		seen.push(...namesOf(range));
		if (pageCount < count) {
			const next = lookAt(dir, `${folder}:${pageCount + 1}-${count}`).content[0]!.text;
			seen.push(...namesOf(next));
			assert.doesNotMatch(next, /next:/, "the last page has nothing left");
		}
		const expected = Array.from({ length: count }, (_, at) => `entry-${String(at + 1).padStart(4, "0")}.txt`).sort((a, b) => a.localeCompare(b));
		assert.equal(seen.length, count, `${count}: no repeats, no gaps`);
		assert.deepEqual([...seen].sort((a, b) => a.localeCompare(b)), expected);
	}
});

test("P09: folder name search, visible-only entries, and the exact range after a search", (t) => {
	const dir = root(t);
	const folder = join(dir, "mixed");
	mkdirSync(folder);
	for (let at = 1; at <= 450; at++) writeFileSync(join(folder, `entry-${String(at).padStart(4, "0")}.txt`), "");
	writeFileSync(join(folder, ".hidden"), "x");
	writeFileSync(join(folder, ".env"), "x");
	writeFileSync(join(folder, "credentials.json"), "x");
	const plain = lookAt(dir, "mixed").content[0]!.text;
	for (const hidden of [".hidden", ".env", "credentials.json"]) assert.equal(plain.includes(hidden), false, `hidden or private not listed: ${hidden}`);
	const found = lookAt(dir, "mixed?entry-0250").content[0]!.text;
	assert.match(found, /mixed\?entry-0250/);
	assert.match(found, /1 match/);
	assert.deepEqual(namesOf(found), ["entry-0250.txt"]);
	const many = lookAt(dir, "mixed?entry-0").content[0]!.text;
	assert.match(many, /450 matches|showing 1-200 of 450/);
	assert.equal(namesOf(many).length, 200);
	assert.match(many, /look "mixed\?entry-0"/, "the exact command is still shown when a search is cut");
	// A range out of the folder says how many there are.
	const beyond = lookAt(dir, "mixed:500-600");
	assert.notEqual(beyond.isError, true);
	assert.match(beyond.content[0]!.text, /450 entries/);
	assert.match(beyond.content[0]!.text, /showing 0 of 450/);
});

test("P09: a GitHub issue comment long enough to be cut is read whole by its id without asking again", async (t) => {
	const long = `${"x".repeat(6_000)}M${"x".repeat(6_998)}Z`;
	const huge = Array.from({ length: 900 }, (_, at) => `line ${at + 1} of a very long comment`).join("\n");
	const web = {
		...ENGRAM_WEB,
		"https://api.github.com/repos/gentle/engram/issues/7": { number: 7, title: "No guarda", state: "open", updated_at: "2026-12-02T00:00:00Z", user: { login: "leo" }, body: "Falla", comments: 2 },
		"https://api.github.com/repos/gentle/engram/issues/7/comments?per_page=20": [
			{ id: 4242, user: { login: "ana" }, created_at: "2026-12-02T00:00:00Z", body: long },
			{ id: 4343, user: { login: "leo" }, created_at: "2026-12-02T01:00:00Z", body: huge },
		],
	};
	const box = scene(t, USUAL, { web, user: `Investiga ${ENGRAM}` });
	const issue = await box.say({ look: `${ENGRAM}/issues/7` });
	assert.match(issue.text, /\[cut: \d+ characters more/);
	const asked = box.requests.length;
	const whole = await box.say({ look: `${ENGRAM}/issues/7#issuecomment-4242` });
	assert.equal(whole.error, false);
	assert.equal(whole.text.includes("x".repeat(6_000)), true, "the whole comment arrives");
	assert.ok(whole.text.includes("M") && whole.text.includes("Z"));
	assert.match(whole.text, /comment #4242|Comment #4242/i);
	assert.equal(box.requests.length, asked, "it uses what the issue already downloaded");
	const part = await box.say({ look: `${ENGRAM}/issues/7#issuecomment-4242:10-12` });
	assert.match(part.text, /no lines 10-12/);
	const searched = await box.say({ look: `${ENGRAM}/issues/7#issuecomment-4242?xxxxxxxxxxM` });
	assert.match(searched.text, /3: .*M/);
	assert.equal(box.requests.length, asked);
	// A large comment is summarized with the exact command for its ranges.
	const big = await box.say({ look: `${ENGRAM}/issues/7#issuecomment-4343` });
	assert.equal(big.error, false);
	assert.match(big.text, /large file[\s\S]*issues\/7#issuecomment-4343:120-180/);
	const bigRange = await box.say({ look: `${ENGRAM}/issues/7#issuecomment-4343:120-121` });
	assert.match(bigRange.text, /120: line 118[\s\S]*121: line 119/);
	// Same permission gate and the same revocation.
	assert.match((await box.newTask("otra tarea").say({ look: `${ENGRAM}/issues/7#issuecomment-4242` })).text, /el usuario no lo ha pedido en esta tarea/);
	box.user("Ya no uses Engram");
	assert.match((await box.say({ look: `${ENGRAM}/issues/7#issuecomment-4242` })).text, /denegado explícitamente/);
});

test("P09: a GitHub comment that is not in the page already downloaded is looked for by its id with the same limits", async (t) => {
	const web = {
		...ENGRAM_WEB,
		"https://api.github.com/repos/gentle/engram/issues/7": { number: 7, title: "No guarda", state: "open", updated_at: "2026-12-02T00:00:00Z", user: { login: "leo" }, body: "Falla", comments: 1 },
		"https://api.github.com/repos/gentle/engram/issues/7/comments?per_page=20": [{ id: 1, user: { login: "ana" }, created_at: "2026-12-02T00:00:00Z", body: "corta" }],
		"https://api.github.com/repos/gentle/engram/issues/comments/99": { id: 99, user: { login: "leo" }, created_at: "2026-12-03T00:00:00Z", issue_url: "https://api.github.com/repos/gentle/engram/issues/7", body: "comentario fuera de la página" },
		"https://api.github.com/repos/gentle/engram/issues/comments/98": { id: 98, user: { login: "leo" }, created_at: "2026-12-03T00:00:00Z", issue_url: "https://api.github.com/repos/gentle/engram/issues/8", body: "de otra incidencia" },
	};
	const box = scene(t, USUAL, { web, user: `Investiga ${ENGRAM}` });
	const said = await box.say({ look: `${ENGRAM}/issues/7#issuecomment-99` });
	assert.equal(said.error, false);
	assert.match(said.text, /comentario fuera de la página/);
	const other = await box.say({ look: `${ENGRAM}/issues/7#issuecomment-98` });
	assert.equal(other.error, true, "the id is of the repository: that comment is of issue 8");
	assert.doesNotMatch(other.text, /de otra incidencia/);
	const down: PublicFetch = () => Promise.reject(new TypeError("fetch failed"));
	const noNet = scene(t, USUAL, { fetcher: down, user: `Investiga ${ENGRAM}` });
	assert.match((await noNet.say({ look: `${ENGRAM}/issues/7#issuecomment-99` })).text, /no pude llegar a GitHub/);
});
