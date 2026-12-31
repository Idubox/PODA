import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapabilityReport } from "../src/cli-capabilities.js";
import type { InventoryItem } from "../src/inventory.js";
import { breakingLines, formatPreview, previewUpdate, readLessons, type PreviewDeps } from "../src/update-preview.js";

const OLD_HELP = "Usage: opencode run [message]\n  --auto  x\n  --fork  x\n  --format  x\n  --model  x\n  --session  x\n  --standalone  x\nrun  start";
const codexItem = (over: Partial<InventoryItem> = {}): InventoryItem => ({
	id: "npm:@opencode/cli",
	name: "@opencode/cli",
	kind: "cli",
	source: "npm",
	installed: "2.4.6",
	latest: "2.5.0",
	updateAvailable: true,
	usedBy: [],
	update: ["npm", "install", "-g", "@opencode/cli@2.5.0"],
	status: "ok",
	notesUrl: "https://github.com/x/opencode/releases",
	notes: [],
	...over,
});

function deps(dir: string, newHelp: string, releaseBody = "fixes"): PreviewDeps & { installs: string[][]; removed: string[] } {
	const installs: string[][] = [];
	const removed: string[] = [];
	const tmp = join(dir, "candidate");
	return {
		installs,
		removed,
		platform: "linux",
		which: (c) => (c === "opencode" ? "/usr/bin/opencode" : null),
		run: (command) => ({ status: 0, stdout: command === "/usr/bin/opencode" ? OLD_HELP : command.startsWith(tmp) ? newHelp : "", stderr: "" }),
		runIn: (command, args, cwd) => {
			installs.push([command, ...args, `@${cwd}`]);
			return { status: 0, stdout: "", stderr: "" };
		},
		fetchJson: async () => [
			{ tag_name: "v2.5.0", body: releaseBody },
			{ tag_name: "v2.4.6", body: "installed" },
		],
		makeTempDir: () => tmp,
		removeDir: (p) => removed.push(p),
		writeText: () => {},
		lessonsPath: join(dir, "lessons.jsonl"),
		now: () => new Date("2026-12-08T12:00:00Z"),
	};
}

test("preview says compatible when every flag idu-pi uses is still documented and it did a task here, and records the lesson", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-preview-test-"));
	try {
		const started = { harness: "opencode", version: "2.5.0", sha: "s", contract: "c", at: "", tookMs: 1, checks: [{ id: "start", state: "ok", detail: "" }] } as CapabilityReport;
		const d = { ...deps(dir, OLD_HELP), tryCli: async () => started };
		const p = await previewUpdate(codexItem(), d);
		assert.equal(p.verdict, "compatible", p.reason);
		assert.equal(p.checked, 7);
		assert.deepEqual(p.missing, []);
		assert.deepEqual(d.installs[0].slice(0, 7), ["npm", "install", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", "@opencode/cli@2.5.0"]);
		assert.deepEqual(d.removed, [join(dir, "candidate")], "the throw-away install is always removed");
		const lessons = readLessons(join(dir, "lessons.jsonl"));
		assert.equal(lessons.length, 1);
		assert.equal(lessons[0].verdict, "compatible");
		assert.equal(lessons[0].to, "2.5.0");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("preview asks for review when a flag disappears or a breaking change names one", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-preview-test-"));
	try {
		const gone = await previewUpdate(codexItem(), deps(dir, OLD_HELP.replace("--standalone  x\n", "")));
		assert.equal(gone.verdict, "review");
		assert.deepEqual(gone.missing, ["--standalone"]);
		assert.match(gone.reason, /--standalone/);

		const notes = "### Breaking Changes\n- `--fork` now needs a session id\n- dropped the legacy TUI\n### Fixes\n- faster";
		const breaking = await previewUpdate(codexItem(), deps(dir, OLD_HELP, notes));
		assert.equal(breaking.verdict, "review");
		assert.deepEqual(
			breaking.breaking.map((b) => b.relevant),
			[true, false],
		);
		assert.equal(readFileSync(join(dir, "lessons.jsonl"), "utf8").trim().split("\n").length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("preview tries the new version whole: only what the installed one does better is news", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-preview-test-"));
	try {
		const report = (failed: string[], version: string): CapabilityReport =>
			({ harness: "opencode", version, sha: "s", contract: "c", at: "", tookMs: 1, checks: ["start", "tokens", "cost"].map((id) => ({ id, state: failed.includes(id) ? "failed" : "ok", detail: `about ${id}` })) }) as CapabilityReport;
		const asked: string[] = [];
		const preview = (candidate: string[], installed: string[]) =>
			previewUpdate(codexItem(), {
				...deps(dir, OLD_HELP),
				tryCli: async (_harness, _command, which) => {
					asked.push(which);
					return report(which === "candidate" ? candidate : installed, which === "candidate" ? "2.5.0" : "2.4.6");
				},
			});
		const same = await preview(["cost"], ["cost"]);
		assert.equal(same.verdict, "compatible");
		assert.equal(same.tried, 3);
		const worse = await preview(["cost", "tokens"], ["cost"]);
		assert.equal(worse.verdict, "review");
		assert.match(worse.reason, /tokens \(about tokens\)/);
		assert.doesNotMatch(worse.reason, /about cost/);
		const repaired = await preview(["tokens"], ["start"]);
		assert.equal(repaired.verdict, "review");
		assert.match(repaired.reason, /la candidata falló, pero la instalada tampoco arranca, así que no hay base para comparar: tokens/);
		asked.length = 0;
		await preview([], []);
		assert.deepEqual(asked, ["candidate"], "the installed one is not tried when nothing failed");
		// Fixed: a candidate that cannot start is never compatible just because its install scripts were not run.
		const cannotStart = await preview(["start"], []);
		assert.deepEqual([cannotStart.verdict, cannotStart.tried], ["review", 3]);
		assert.match(cannotStart.reason, /la candidata no arrancó aquí/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("preview separates no regressions from the installed CLI working, and never calls a broken install compatible", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-preview-test-"));
	try {
		const report = (failed: string[], version: string): CapabilityReport =>
			({ harness: "opencode", version, sha: "s", contract: "c", at: "", tookMs: 1, checks: ["start", "tokens"].map((id) => ({ id, state: failed.includes(id) ? "failed" : "ok", detail: `about ${id}` })) }) as CapabilityReport;
		const broken = { state: "not-operational" as const, reason: "it did not finish a task with PODA's flags (code 0)" };
		const withCap = (candidate: string[], installed: string[]) =>
			previewUpdate(codexItem(), {
				...deps(dir, OLD_HELP),
				installedCapability: () => broken,
				tryCli: async (_harness, _command, which) => report(which === "candidate" ? candidate : installed, which === "candidate" ? "2.5.0" : "2.4.6"),
			});
		const cannotStart = await withCap(["start"], []);
		assert.equal(cannotStart.verdict, "review", "both broken is not compatible");
		assert.deepEqual(cannotStart.installedCapability, broken);
		assert.match(cannotStart.reason, /la versión instalada no es operativa \(it did not finish/);
		assert.match(formatPreview(cannotStart), /instalada 2\.4\.6: falló \(it did not finish/);

		const fixed = await withCap([], []);
		assert.equal(fixed.verdict, "compatible");
		assert.match(fixed.reason, /la versión instalada no es operativa/);

		const unchecked = await previewUpdate(codexItem(), {
			...deps(dir, OLD_HELP),
			installedCapability: () => ({ state: "not-checked", reason: "not checked" }),
		});
		assert.match(formatPreview(unchecked), /instalada 2\.4\.6: no comprobado/);
		assert.doesNotMatch(formatPreview(unchecked), /funciona como agente/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("preview never installs anything for a tool idu-pi does not drive", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-preview-test-"));
	try {
		const d = deps(dir, OLD_HELP);
		const p = await previewUpdate(codexItem({ id: "npm:openclaw", name: "openclaw" }), d);
		assert.equal(p.verdict, "unchecked");
		assert.deepEqual(d.installs, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("breakingLines treats a Breaking heading as a section and matches used flags", () => {
	const lines = breakingLines("## Breaking Changes\n- `getShellConfig()` returns env\n## Added\n- removed `--tools` alias\n- new thing", ["--tools"]);
	assert.deepEqual(lines, [
		{ line: "- `getShellConfig()` returns env", relevant: false },
		{ line: "- removed `--tools` alias", relevant: true },
	]);
});

test("preview is never compatible with unknown or failed necessary checks, even when the installed one fails too", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-preview-test-"));
	try {
		const report = (checks: Array<{ id: string; state: "ok" | "failed" | "unknown"; detail: string }>, version: string): CapabilityReport =>
			({ harness: "opencode", version, sha: "s", contract: "c", at: "", tookMs: 1, checks }) as CapabilityReport;
		for (const id of ["isolation", "readonly"] as const) {
			const unknown = await previewUpdate(codexItem(), {
				...deps(dir, OLD_HELP),
				installedCapability: () => ({ state: "works", reason: "" }),
				tryCli: async () => report([{ id: "start", state: "ok", detail: "" }, { id, state: "unknown", detail: "not probed" }], "2.5.0"),
			});
			assert.equal(unknown.verdict, "review", `${id} unknown must not be compatible`);
			assert.match(unknown.reason, /sin comprobar/i);
			const failed = await previewUpdate(codexItem(), {
				...deps(dir, OLD_HELP),
				installedCapability: () => ({ state: "not-operational", reason: "fallo: old also failed" }),
				tryCli: async (_h, _c, which) =>
					report([{ id: "start", state: "ok", detail: "" }, { id, state: "failed", detail: "hole" }], which === "candidate" ? "2.5.0" : "2.4.6"),
			});
			assert.equal(failed.verdict, "review", `${id} failed must not be compatible even when installed fails it`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("breakingLines: headings that deny breaking changes do not open a section", () => {
	const found = breakingLines("## Non-breaking changes\n- new helper\n## No breaking changes\n- faster\n## Breaking Changes\n- dropped `--fork`", ["--fork"]);
	assert.deepEqual(found, [{ line: "- dropped `--fork`", relevant: true }]);
});
