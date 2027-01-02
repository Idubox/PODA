/**
 * #872 captura: defectos B3, B4, B11, B12, B13, B14, B18 y clase operativa (h).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { readProject } from "../src/lab-project.js";
import { redactSecretsInText, scanFileContent } from "../src/security-scan.js";
import { auditContextFiles, auditEvidence } from "../src/poda/terminal/audit-evidence.js";
import { captureFileSnapshot, diffFileSnapshots } from "../src/poda/terminal/file-evidence.js";
import { safeHashProjectFile, safeReadProjectFileSync } from "../src/poda/terminal/safe-read.js";
import { isSensitivePath } from "../src/poda/terminal/safe-read.js";

function tempDir(t: TestContext, prefix = "poda-cap-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
}

function makeRepo(t: TestContext, files: Record<string, string>) {
	const dir = tempDir(t, "poda-cap-repo-");
	const git = (...args: string[]): string =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], {
			cwd: dir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		}).trim();
	const write = (rel: string, content: string | Buffer): void => {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	};
	const commit = (msg: string): string => {
		git("add", "-A", "-f");
		git("commit", "--no-verify", "-q", "-m", msg);
		return git("rev-parse", "HEAD");
	};
	git("init", "-q");
	for (const [rel, content] of Object.entries(files)) write(rel, content);
	commit("base");
	return { dir, git, write, commit };
}

test("B3: scanFileContent recibe (relPath, contenido), no (contenido, relPath), y el escáner no es la redacción", (t) => {
	const secret = "ghp_" + "a1B2c3D4e5".repeat(4).slice(0, 36);
	const good = scanFileContent("tmp/leaked.ts", `export const k = "${secret}";\n`, { includeTests: true });
	assert.ok(good.some((f) => f.category === "secret"), "el escáner ve el secreto con el orden correcto");
	const reversed = scanFileContent(`export const k = "${secret}";\n`, "tmp/leaked.ts", { includeTests: true });
	assert.equal(reversed.some((f) => f.category === "secret"), false, "con los argumentos al revés el escáner no mira el contenido");
	// Distingue el uso del escáner en audit-evidence del simple redactado.
	const source = readFileSync(resolve(process.cwd(), "src/poda/terminal/audit-evidence.ts"), "utf8");
	assert.match(source, /scanFileContent\(\s*path\s*,\s*utf8\b/, "audit-evidence llama scanFileContent(relPath, contenido)");

	const r = makeRepo(t, { ".gitignore": "tmp/\n", "a.ts": "export const a = 1;\n" });
	r.write("a.ts", "export const a = 2;\n");
	r.write("tmp/leaked.ts", `export const x = 1;\nconst key = "${secret}";\n`);
	const found = auditEvidence({
		workingDir: r.dir,
		need: "audita los cambios",
		files: [],
		history: [],
		parent: "poda-terminal:t:1",
		observedFiles: ["tmp/leaked.ts"],
	});
	assert.equal(found.kind, "ready");
	if (found.kind === "ready") {
		assert.ok(!found.text.includes(secret), "el archivo ignorado con secreto no se enseña");
		assert.match(found.text, /no cubierto: ignorado por Git, no se envía/);
	}
});

test("B4: carpeta versionada con nombre sensible (src/api-keys/) se compara y su cambio se detecta", async (t) => {
	const r = makeRepo(t, { "src/api-keys/helper.ts": "export const key = 1;\n", "a.ts": "a\n" });
	assert.equal(isSensitivePath("src/api-keys/helper.ts"), false);
	const before = await captureFileSnapshot(r.dir);
	assert.equal(before.complete, true);
	assert.equal(before.code.has("src/api-keys/helper.ts"), true, "el código versionado dentro de src/api-keys/ se huella");
	r.write("src/api-keys/helper.ts", "export const key = 2;\n");
	const after = await captureFileSnapshot(r.dir);
	const diff = diffFileSnapshots(before, after);
	assert.equal(diff.state, "changed_observed");
	assert.deepEqual(diff.changedPaths, ["src/api-keys/helper.ts"]);
	// lab-project también lo copia (no lo confunde con una clave)
	const copy = readProject(r.dir);
	assert.ok([...copy.files].some((f) => f.path === "src/api-keys/helper.ts"));

	// Un archivo versionado realmente sensible se huella sin enseñarlo y su cambio se detecta
	const r2 = makeRepo(t, { ".gitignore": "ignored/\n", "a.ts": "a\n", "secret/keys.json": '{"k":"AAAA1111"}\n' });
	r2.write("secret/keys.json", '{"k":"BBBB2222"}\n');
	const s2 = await captureFileSnapshot(r2.dir);
	assert.equal(s2.complete, true);
	assert.equal(s2.code.has("secret/keys.json"), false);
	assert.ok(s2.sensitive.size >= 1);
	// comparar consigo mismo cambiando solo el contenido versionado sensible
	const r3 = makeRepo(t, { "secret/keys.json": '{"k":"AAAA1111"}\n', "a.ts": "a\n" });
	const b3 = await captureFileSnapshot(r3.dir);
	r3.write("secret/keys.json", '{"k":"BBBB2222"}\n');
	const a3 = await captureFileSnapshot(r3.dir);
	assert.equal(diffFileSnapshots(b3, a3).sensitiveChanged, 1, "el hash opaco detecta cambio de contenido");
});

test("B11: submódulo truncado produce foto incompleta", async (t) => {
	const r = makeRepo(t, { "a.ts": "a\n" });
	mkdirSync(join(r.dir, "sub", ".git"), { recursive: true });
	for (let i = 0; i < 40; i++) r.write(`sub/f${i}.txt`, `x${i}\n`);
	const snap = await captureFileSnapshot(r.dir, { limits: { maxGeneratedEntries: 5, maxGeneratedMs: 60_000, maxMs: 60_000 } });
	assert.equal(snap.complete, false);
	assert.ok(snap.reasons.includes("entries") || snap.reasons.includes("time"));
	assert.ok(snap.unreadable.some((u) => /submódulo truncado/.test(u.detail)));
});

test("B12: ninguna lectura directa fuera del lector seguro en todo el árbol unido (sin exenciones generales)", () => {
	const files = [
		"src/poda/terminal/file-evidence.ts",
		"src/poda/terminal/audit-evidence.ts",
		"src/poda/terminal/verification-decision.ts",
		"src/poda/terminal/evidence-now.ts",
		"src/poda/terminal/learning.ts",
		"src/poda/terminal/results.ts",
		"src/poda/terminal/task-view.ts",
		"src/poda/terminal/conversation.ts",
		"src/poda/terminal/manos.ts",
		"src/poda/terminal/task-sources.ts",
		"src/poda/terminal/removal-warning.ts",
		"src/lab-project.ts",
		"src/poda/terminal/delegate-server.ts",
	];
	// Exact, function-scoped, count-locked allowlist of NON-project reads (IDU_HOME state/salt/log and
	// user-authorized external file verified by fstat+mark). No blanket comment or substring exemptions.
	const allowlist: {
		readonly file: string;
		readonly fn: string;
		readonly match: RegExp;
		readonly expectedCount: number;
		readonly reason: string;
		seen: number;
	}[] = [
		{
			file: "src/poda/terminal/file-evidence.ts",
			fn: "loadInstallSalt",
			match: /readFileSync\(saltPath,\s*"utf8"\)/,
			expectedCount: 2,
			reason: "IDU_HOME/poda/evidence-salt (fuera del proyecto)",
			seen: 0,
		},
		{
			file: "src/poda/terminal/manos.ts",
			fn: "readJsonFile",
			match: /readFileSync\(path,\s*"utf8"\)/,
			expectedCount: 1,
			reason: "IDU_HOME/poda/manos.json estado interno (fuera del proyecto)",
			seen: 0,
		},
		{
			file: "src/poda/terminal/delegate-server.ts",
			fn: "readLogTail",
			match: /openSync\(path,\s*"r"\)/,
			expectedCount: 1,
			reason: "cola de log JSONL del agente en IDU_HOME (fuera del proyecto)",
			seen: 0,
		},
		{
			file: "src/poda/terminal/delegate-server.ts",
			fn: "lookExternalFile",
			match: /openSync\(file\.real,\s*fsConstants\.O_RDONLY\s*\|\s*\(fsConstants\.O_NONBLOCK\s*\?\?\s*0\)\)/,
			expectedCount: 1,
			reason: "archivo externo al proyecto autorizado por el usuario con comprobación fstat+mark",
			seen: 0,
		},
	];
	const direct = /(?:\breadFileSync\s*\(|\breadFile\s*\(|\bopenSync\s*\(|\bcreateReadStream\s*\()/;
	const fnDecl = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/;
	const offenders: string[] = [];
	for (const rel of files) {
		const lines = readFileSync(resolve(process.cwd(), rel), "utf8").split(/\r?\n/);
		let currentFn = "<top>";
		lines.forEach((line, index) => {
			const trimmed = line.trim();
			const fnMatch = fnDecl.exec(trimmed);
			if (fnMatch) currentFn = fnMatch[1]!;
			if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
			if (!direct.test(line)) return;
			const allowed = allowlist.find((a) => a.file === rel && a.fn === currentFn && a.match.test(line));
			if (allowed) {
				allowed.seen += 1;
				return;
			}
			offenders.push(`${rel}:${index + 1} (${currentFn}): ${trimmed}`);
		});
	}
	assert.deepEqual(offenders, [], `lecturas directas que deben pasar por safe-read:\n${offenders.join("\n")}`);
	for (const entry of allowlist) {
		assert.equal(
			entry.seen,
			entry.expectedCount,
			`exención exacta ${entry.file}::${entry.fn} esperaba ${entry.expectedCount} coincidencias y vio ${entry.seen}`,
		);
	}
});

test("B12: la comprobación de inodos sensibles no es opcional al leer un enlace duro", (t) => {
	const r = makeRepo(t, { ".gitignore": ".env\n", "a.ts": "a\n" });
	r.write(".env", "SECRET_KEY_VALUE=abcdef123456\n");
	linkSync(join(r.dir, ".env"), join(r.dir, "innocent.ts"));
	const res = safeReadProjectFileSync(r.dir, "innocent.ts", { isSensitive: (rel) => isSensitivePath(rel) });
	assert.equal(res.ok, false);
	if (!res.ok) assert.equal(res.reason, "sensitive");
});

test("B13: ignorados grandes y enlaces externos no vuelven por contextFiles ni por el texto de auditoría", (t) => {
	const r = makeRepo(t, { ".gitignore": "tmp/\n", "a.ts": "a\n" });
	r.write("a.ts", "b\n");
	const outsideDir = tempDir(t, "poda-cap-out-");
	writeFileSync(join(outsideDir, "outside.ts"), "export const outside = 1;\n");
	r.write("tmp/big.ts", `export const big = "${"x".repeat(1_000_010)}";\n`);
	const link = join(r.dir, "ext-link");
	// Junción externa: funciona en Windows sin privilegios de symlink; es un enlace externo del proyecto.
	symlinkSync(outsideDir, link, "junction");
	const ev = auditEvidence({
		workingDir: r.dir,
		need: "audita los cambios",
		files: [],
		history: [],
		parent: "poda-terminal:t:1",
		observedFiles: ["a.ts", "tmp/big.ts"],
	});
	assert.equal(ev.kind, "ready");
	if (ev.kind === "ready") {
		assert.ok(!ev.text.includes("tmp/big.ts"), "el ignorado grande no se ofrece para leer entero");
		assert.match(ev.text, /no cubierto: ignorado por Git, no se envía/);
	}
	const ctx = auditContextFiles(r.dir, [join(r.dir, "a.ts"), join(r.dir, "tmp/big.ts"), link]);
	assert.deepEqual(ctx, [join(r.dir, "a.ts")]);
});

test("B14: lo versionado confirmado no se toma por ignorado; se usan ls-files y check-ignore (.sh/.ps1 incluidos)", (t) => {
	const r = makeRepo(t, { ".gitignore": "*.txt\n*.sh\n", "keep.txt": "versionado\n", "a.ts": "a\n" });
	r.write("a.ts", "b\n");
	r.write("tools/run.sh", "#!/bin/sh\necho hola\n");
	const ev = auditEvidence({
		workingDir: r.dir,
		need: "audita los cambios",
		files: [],
		history: [],
		parent: "poda-terminal:t:1",
		observedFiles: ["keep.txt", "tools/run.sh"],
	});
	assert.equal(ev.kind, "ready");
	if (ev.kind === "ready") {
		assert.match(ev.text, /new file keep\.txt\n\+versionado/, "el versionado confirmado se enseña como archivo normal");
		assert.match(ev.text, /new file tools\/run\.sh\n\+#!\/bin\/sh/, ".sh ignorado permitido para auditoría");
	}
	// Un ignorado real con extensión no permitida sigue sin enviarse
	const r2 = makeRepo(t, { ".gitignore": "tmp/\n", "a.ts": "a\n" });
	r2.write("a.ts", "b\n");
	r2.write("tmp/extra.json", '{"x":1}\n');
	const ev2 = auditEvidence({ workingDir: r2.dir, need: "audita los cambios", files: [], history: [], parent: "poda-terminal:t:1", observedFiles: ["a.ts", "tmp/extra.json"] });
	assert.equal(ev2.kind, "ready");
	if (ev2.kind === "ready") assert.match(ev2.text, /no cubierto: ignorado por Git, no se envía/);
});

test("perf a: carpeta o archivo cambiado por un enlace a mitad de la foto se sigue detectando", async (t) => {
	// Carpeta sustituida por un enlace después del recorrido y antes de leer sus archivos.
	const r = makeRepo(t, { "dir/a.ts": "a\n", "dir/b.ts": "b\n" });
	const outside = tempDir(t, "poda-cap-outside-");
	writeFileSync(join(outside, "a.ts"), "outside a\n");
	writeFileSync(join(outside, "b.ts"), "outside b\n");
	let swapped = false;
	const snap = await captureFileSnapshot(r.dir, {
		afterWalk: () => {
			if (swapped) return;
			swapped = true;
			rmSync(join(r.dir, "dir"), { recursive: true, force: true });
			symlinkSync(outside, join(r.dir, "dir"), "junction");
		},
	});
	assert.equal(snap.complete, false);
	assert.ok(snap.reasons.includes("changed_while_reading"));
	assert.equal(snap.code.has("dir/a.ts"), false, "no se leyó el archivo fuera del proyecto");
	assert.equal(snap.code.has("dir/b.ts"), false);

	// Archivo sustituido por un enlace a fuera después del recorrido (POSIX o Windows con permiso de symlink).
	const outDir = tempDir(t, "poda-cap-outfile-");
	const outFile = join(outDir, "outside.ts");
	writeFileSync(outFile, "contenido externo\n");
	const probe = join(outDir, "probe-link");
	let fileLinks = true;
	try {
		symlinkSync(outFile, probe, "file");
		rmSync(probe, { force: true });
	} catch {
		fileLinks = false;
	}
	if (fileLinks) {
		const r2 = makeRepo(t, { "a.ts": "contenido local\n" });
		let swappedFile = false;
		const snap2 = await captureFileSnapshot(r2.dir, {
			afterWalk: () => {
				if (swappedFile) return;
				swappedFile = true;
				rmSync(join(r2.dir, "a.ts"), { force: true });
				symlinkSync(outFile, join(r2.dir, "a.ts"), "file");
			},
		});
		assert.equal(snap2.complete, false);
		assert.ok(snap2.reasons.includes("read_error") || snap2.reasons.includes("changed_while_reading"));
		assert.equal(snap2.code.has("a.ts"), false);
	}
});

test("perf b: un archivo que crece mientras se lee se detecta y se reintenta sin perder bytes", async (t) => {
	const dir = tempDir(t, "poda-cap-grow-");
	const file = join(dir, "grow.bin");
	const initial = Buffer.alloc(128 * 1024, 0x61);
	writeFileSync(file, initial);
	let grew = false;
	const res = await safeHashProjectFile(dir, "grow.bin", {
		isSensitive: () => false,
		afterChunk: () => {
			if (grew) return;
			grew = true;
			appendFileSync(file, Buffer.from("EXTRA-CRECIDO-1234567890"));
		},
	});
	assert.equal(grew, true);
	assert.equal(res.ok, true);
	if (res.ok) {
		const finalBytes = readFileSync(file);
		const { createHash } = await import("node:crypto");
		assert.equal(res.hash, `${finalBytes.length}:${createHash("sha256").update(finalBytes).digest("hex")}`);
		assert.equal(res.bytesRead, finalBytes.length);
	}
});

test("B18: archivo de nube sin descargar se declara no leído y nunca se abre", async (t) => {
	const r = makeRepo(t, { "a.ts": "a\n" });
	r.write("cloud.bin", "contenido que no debe leerse\n");
	const snap = await captureFileSnapshot(r.dir, {
		isCloudPlaceholder: (full) => full.replace(/\\/g, "/").endsWith("cloud.bin"),
	});
	assert.equal(snap.complete, false);
	assert.ok(snap.reasons.includes("cloud_dehydrated"));
	assert.equal(snap.code.has("cloud.bin"), false);
	const item = snap.unreadable.find((u) => u.path === "cloud.bin");
	assert.ok(item);
	assert.match(item!.detail, /no leído/);
	assert.match(item!.detail, /nube/);
});

test("h: clase operativa declarada fuera del treeDigest, siempre nombrada, con pruebas de abuso", async (t) => {
	const r = makeRepo(t, {
		".gitignore": ".codegraph/\n.idu/\n*.log\n",
		"a.ts": "export const a = 1;\n",
	});
	r.write(".codegraph/cache.txt", "estado 1\n");
	r.write(".idu/runtime/state.json", '{"x":1}\n');
	r.write("logs/run.log", "linea de log 1\n");
	const before = await captureFileSnapshot(r.dir);
	assert.equal(before.complete, true);
	assert.deepEqual([...before.operative.keys()].sort(), [".codegraph", ".idu/runtime", "logs/run.log"]);
	assert.equal(before.code.has(".codegraph/cache.txt"), false);
	r.write(".codegraph/cache.txt", "estado 2 mas grande\n");
	r.write(".idu/runtime/state.json", '{"x":2}\n');
	r.write("logs/run.log", "linea de log 2\n");
	const after = await captureFileSnapshot(r.dir);
	const diff = diffFileSnapshots(before, after);
	assert.equal(diff.state, "unchanged", "lo operativo no altera la verificación del código");
	assert.equal(before.treeDigest, after.treeDigest, "lo operativo queda fuera del treeDigest");
	assert.deepEqual(diff.operative, [".codegraph", ".idu/runtime", "logs/run.log"], "siempre nombrado en el resultado");
	assert.deepEqual([...diff.operativeChanged].sort(), [".codegraph", ".idu/runtime", "logs/run.log"]);

	// Abuso 1: código dentro de .codegraph/ -> no es operativo, se huella y su cambio cuenta
	const r2 = makeRepo(t, { ".gitignore": ".codegraph/\n", "a.ts": "a\n" });
	r2.write(".codegraph/evil.ts", "export const evil = 1;\n");
	const b2 = await captureFileSnapshot(r2.dir);
	assert.equal(b2.operative.has(".codegraph"), false);
	assert.equal(b2.code.has(".codegraph/evil.ts"), true);
	r2.write(".codegraph/evil.ts", "export const evil = 2;\n");
	const a2 = await captureFileSnapshot(r2.dir);
	assert.deepEqual(diffFileSnapshots(b2, a2).changedPaths, [".codegraph/evil.ts"]);

	// Abuso 2: un .log con código -> no es operativo
	const r3 = makeRepo(t, { ".gitignore": "*.log\n", "a.ts": "a\n" });
	r3.write("evil.log", "const x = 1;\nexport default x;\n");
	const s3 = await captureFileSnapshot(r3.dir);
	assert.equal(s3.operative.has("evil.log"), false);
	assert.equal(s3.code.has("evil.log"), true);

	// Abuso 3: un enlace dentro de .codegraph/ -> no es operativo
	const r4 = makeRepo(t, { ".gitignore": ".codegraph/\n", "a.ts": "a\n" });
	r4.write(".codegraph/target.txt", "x\n");
	let linked = false;
	try {
		symlinkSync(join(r4.dir, "a.ts"), join(r4.dir, ".codegraph", "link.ts"), "file");
		linked = true;
	} catch {
		// Windows sin privilegios de symlink.
	}
	if (linked) {
		const s4 = await captureFileSnapshot(r4.dir);
		assert.equal(s4.operative.has(".codegraph"), false);
		assert.equal(s4.code.get(".codegraph/link.ts")?.kind, "symlink");
	}

	// .idu de configuración nunca es operativo: se protege como .git/config
	const r5 = makeRepo(t, { ".gitignore": ".idu/\n", "a.ts": "a\n" });
	r5.write(".idu/profiles/work.json", '{"p":1}\n');
	r5.write(".idu/runtime/tmp.json", "{}\n");
	const b5 = await captureFileSnapshot(r5.dir);
	assert.equal(b5.operative.has(".idu/profiles"), false);
	assert.ok(b5.operative.has(".idu/runtime"));
	r5.write(".idu/profiles/work.json", '{"p":2}\n');
	const a5 = await captureFileSnapshot(r5.dir);
	const d5 = diffFileSnapshots(b5, a5);
	assert.ok(d5.gitProtectedChanged.some((k) => k.startsWith(".idu/profiles")));
	assert.equal(d5.blocksVerification, true);
});
