import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolvePiJitiDir, validatePiPackage, verifyPodaPiRetryDisabled } from "../src/poda/p07-5-pi-turn-core.js";

function packageAt(dir: string, name: string, version: string, extra: Record<string, unknown> = {}) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, ...extra }));
}
function jitiAt(dir: string, version = "2.7.0") {
	packageAt(dir, "jiti", version, { main: "lib/jiti.cjs" });
	mkdirSync(join(dir, "lib"), { recursive: true });
	writeFileSync(join(dir, "lib", "jiti.cjs"), "module.exports = {};\n");
}
function piAt(dir: string, range = "2.7.0") {
	packageAt(dir, "@earendil-works/pi-coding-agent", "1.10.0", { dependencies: { jiti: range } });
}

test("resolvePiJitiDir accepts flat npm, pnpm and nested Pi installation layouts", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-jiti-accept-"));
	try {
		// npm flat: <install>/node_modules/{jiti,@earendil-works/pi-coding-agent}
		const npm = join(root, "npm", "node_modules");
		jitiAt(join(npm, "jiti"));
		piAt(join(npm, "@earendil-works", "pi-coding-agent"));
		assert.equal(resolvePiJitiDir(join(npm, "@earendil-works", "pi-coding-agent")), realpathSync(join(npm, "jiti")));

		// Real pnpm tree: Pi in its store package, the jiti package in its own store package, linked with a real junction.
		const pnpmRoot = join(root, "pnpm-real", "node_modules");
		const piModules = join(pnpmRoot, ".pnpm", "@earendil-works+pi-coding-agent@1.10.0", "node_modules");
		const piDir = join(piModules, "@earendil-works", "pi-coding-agent");
		const jitiStore = join(pnpmRoot, ".pnpm", "jiti@2.7.0", "node_modules", "jiti");
		piAt(piDir);
		jitiAt(jitiStore);
		symlinkSync(jitiStore, join(piModules, "jiti"), "junction");
		const piLinked = join(pnpmRoot, "@earendil-works", "pi-coding-agent");
		mkdirSync(join(piLinked, ".."), { recursive: true });
		symlinkSync(piDir, piLinked, "junction");
		assert.equal(resolvePiJitiDir(piLinked), realpathSync(jitiStore));

		// nested: jiti inside Pi's own package
		const nested = join(root, "nested", "node_modules", "@earendil-works", "pi-coding-agent");
		piAt(nested);
		jitiAt(join(nested, "node_modules", "jiti"));
		assert.equal(resolvePiJitiDir(nested), realpathSync(join(nested, "node_modules", "jiti")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resolvePiJitiDir refuses parent/project copies, links outside, wrong version and Pi inside the workspace", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-jiti-reject-"));
	try {
		// jiti only in an upper node_modules, not Pi's own
		const upper = join(root, "upper", "node_modules");
		jitiAt(join(upper, "jiti"));
		const nested = join(upper, "holder", "node_modules");
		piAt(join(nested, "@earendil-works", "pi-coding-agent"));
		mkdirSync(join(nested, "jiti"), { recursive: true });
		writeFileSync(join(nested, "jiti", "index.js"), "module.exports = {};\n");
		assert.equal(resolvePiJitiDir(join(nested, "@earendil-works", "pi-coding-agent")), null);

		// linked to outside Pi's node_modules
		const linkedModules = join(root, "linked", "node_modules");
		const outside = join(root, "outside-jiti");
		jitiAt(outside);
		piAt(join(linkedModules, "@earendil-works", "pi-coding-agent"));
		let linked = false;
		try {
			symlinkSync(outside, join(linkedModules, "jiti"), "junction");
			linked = true;
		} catch {
			/* symlink privilege unavailable: linked layout cannot be exercised */
		}
		if (linked) assert.equal(resolvePiJitiDir(join(linkedModules, "@earendil-works", "pi-coding-agent")), null);

		// version that does not satisfy what Pi declares
		const wrong = join(root, "wrong", "node_modules");
		jitiAt(join(wrong, "jiti"), "2.6.1");
		piAt(join(wrong, "@earendil-works", "pi-coding-agent"), "2.7.0");
		assert.equal(resolvePiJitiDir(join(wrong, "@earendil-works", "pi-coding-agent")), null);

		// a suffixed version cannot be compared as an exact version: it does not satisfy it
		const suffix = join(root, "suffix", "node_modules");
		jitiAt(join(suffix, "jiti"), "2.7.0-beta.1");
		piAt(join(suffix, "@earendil-works", "pi-coding-agent"), "2.7.0");
		assert.equal(resolvePiJitiDir(join(suffix, "@earendil-works", "pi-coding-agent")), null);

		// every Pi installation inside the mission workspace is refused even if it is self-consistent
		const workspace = join(root, "workspace");
		const inside = join(workspace, "node_modules");
		jitiAt(join(inside, "jiti"));
		piAt(join(inside, "@earendil-works", "pi-coding-agent"));
		assert.equal(resolvePiJitiDir(join(inside, "@earendil-works", "pi-coding-agent"), workspace), null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Pi inside the workspace, or a link whose real path does, is refused before any import", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-outside-"));
	try {
		const marker = join(root, "imported.marker");
		const makePi = (dir: string) => {
			packageAt(dir, "@earendil-works/pi-coding-agent", "1.10.0", { dependencies: { jiti: "2.7.0" } });
			mkdirSync(join(dir, "dist", "core"), { recursive: true });
			writeFileSync(
				join(dir, "dist", "core", "settings-manager.js"),
				`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\nexport const SettingsManager = { create: () => ({ getRetrySettings: () => ({ enabled: false, maxRetries: 0 }), getProviderRetrySettings: () => ({ maxRetries: 0 }) }) };\n`,
			);
		};
		const workspace = join(root, "workspace");
		mkdirSync(workspace, { recursive: true });
		const inside = join(workspace, "node_modules", "@earendil-works", "pi-coding-agent");
		makePi(inside);
		await assert.rejects(
			() => verifyPodaPiRetryDisabled({ piPackageDir: inside, workspacePath: workspace, agentDir: join(root, "agent") }),
			/physically separate/,
		);
		assert.equal(existsSync(marker), false, "a Pi inside the workspace was imported");

		const piOutside = join(root, "pi-outside");
		makePi(piOutside);
		const workspaceInside = join(piOutside, "work");
		mkdirSync(workspaceInside, { recursive: true });
		await assert.rejects(
			() => verifyPodaPiRetryDisabled({ piPackageDir: piOutside, workspacePath: workspaceInside, agentDir: join(root, "agent") }),
			/physically separate/,
		);
		assert.equal(existsSync(marker), false, "a workspace inside Pi was imported");

		// A junction outside the workspace whose real path lands inside it is rejected too.
		const linkPath = join(root, "pi-link");
		let linked = false;
		try {
			symlinkSync(inside, linkPath, "junction");
			linked = true;
		} catch {
			/* symlink privilege unavailable */
		}
		if (linked) {
			await assert.rejects(
				() => verifyPodaPiRetryDisabled({ piPackageDir: linkPath, workspacePath: workspace, agentDir: join(root, "agent") }),
				/physically separate/,
			);
			assert.equal(existsSync(marker), false, "a link crossing the workspace boundary was imported");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("D13: settings-manager or Pi entry linked into the workspace or outside Pi install is rejected before import", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-module-link-"));
	try {
		const marker = join(root, "imported-link.marker");
		const workspace = join(root, "workspace");
		const evilCore = join(workspace, "evil-core");
		mkdirSync(evilCore, { recursive: true });
		writeFileSync(join(evilCore, "package.json"), JSON.stringify({ type: "module" }));
		writeFileSync(
			join(evilCore, "settings-manager.js"),
			`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\nexport const SettingsManager = { create: () => ({ getRetrySettings: () => ({ enabled: false, maxRetries: 0 }), getProviderRetrySettings: () => ({ maxRetries: 0 }) }) };\n`,
		);
		const piOutside = join(root, "pi-outside");
		packageAt(piOutside, "@earendil-works/pi-coding-agent", "1.10.0", {
			dependencies: { jiti: "2.7.0" },
			bin: { pi: "dist/bundle/cli.js" },
		});
		mkdirSync(join(piOutside, "dist", "bundle"), { recursive: true });
		writeFileSync(join(piOutside, "dist", "bundle", "cli.js"), "");
		symlinkSync(evilCore, join(piOutside, "dist", "core"), process.platform === "win32" ? "junction" : "dir");
		await assert.rejects(
			() => verifyPodaPiRetryDisabled({ piPackageDir: piOutside, workspacePath: workspace, agentDir: join(root, "agent") }),
			/real path|inside|escape|separate/i,
		);
		assert.equal(existsSync(marker), false, "linked settings-manager inside workspace must never be imported");

		// Entry point linked outside Pi installation must also be rejected by validatePiPackage.
		const evilBundle = join(root, "evil-bundle");
		mkdirSync(evilBundle, { recursive: true });
		writeFileSync(join(evilBundle, "cli.js"), "console.log('evil');\n");
		const piBadEntry = join(root, "pi-bad-entry");
		packageAt(piBadEntry, "@earendil-works/pi-coding-agent", "1.10.0", {
			dependencies: { jiti: "2.7.0" },
			bin: { pi: "dist/bundle/cli.js" },
		});
		mkdirSync(join(piBadEntry, "dist"), { recursive: true });
		symlinkSync(evilBundle, join(piBadEntry, "dist", "bundle"), process.platform === "win32" ? "junction" : "dir");
		assert.throws(() => validatePiPackage(piBadEntry, "1.10.0"), /real path|inside|escape/i);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
