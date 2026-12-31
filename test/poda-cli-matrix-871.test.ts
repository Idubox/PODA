/**
 * #871: the compatibility matrix is per installed version (`--version` only, never updates) and never invents cells.
 * This test records what each installed CLI says and checks the documented matrix covers every CLI and the blocked broker.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { unwrapCmdExecutable } from "../src/cmdline.js";
import { versionNumbers } from "../src/poda/terminal/clean-clis.js";

const CLIS = ["codex", "claude", "pi", "opencode", "commandcode", "agy", "qwen", "mcode", "kimi", "gentle-shell"] as const;

test("#871 matrix: installed versions are read with --version only, without updating", (t) => {
	const seen: string[] = [];
	for (const cli of CLIS) {
		let program: { command: string; args: string[] };
		try {
			program = unwrapCmdExecutable(cli, ["--version"]);
		} catch {
			seen.push(`${cli}: no instalada`);
			continue;
		}
		const result = spawnSync(program.command, program.args, { encoding: "utf8", timeout: 20_000, windowsHide: true });
		if (result.error || result.status !== 0) {
			seen.push(`${cli}: no instalada o no responde`);
			continue;
		}
		const said = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "";
		seen.push(`${cli}: ${versionNumbers(said) ?? (said || "versión desconocida")}`);
	}
	t.diagnostic(seen.join(" | "));
	assert.ok(seen.length === CLIS.length);
});

test("#871 matrix: docs/poda/cli-events.md covers the ten CLIs, both roles, and Docker blocked with its reason", () => {
	const doc = readFileSync(join(process.cwd(), "docs", "poda", "cli-events.md"), "utf8");
	const at = doc.indexOf("## Matriz #871");
	assert.ok(at >= 0, "the matrix section exists");
	const rawSection = doc.slice(at);
	const section = rawSection.toLowerCase();
	for (const cli of ["codex", "claude", "pi", "opencode", "commandcode", "antigravity", "qwen", "mcode", "kimi", "gentle-shell"]) {
		assert.ok(section.includes(cli), `matrix lists ${cli}`);
	}
	for (const heading of ["Orquestador", "Worker"]) assert.ok(rawSection.includes(heading), `matrix has ${heading}`);
	assert.match(rawSection, /Docker/i);
	assert.match(rawSection, /bloqueado/i);
	assert.match(rawSection, /sin comprobar/i);
});
