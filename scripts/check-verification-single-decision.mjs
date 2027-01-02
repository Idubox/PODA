#!/usr/bin/env node
// scripts/check-verification-single-decision.mjs
//
// Guardrail for #872: enforces that `src/poda/terminal/verification-decision.ts`
// is THE single authoritative module that compares tree/path digests or decides
// verification verdicts, and that no module persists `"verified"` to disk.
//
// Usage:
//   node scripts/check-verification-single-decision.mjs [--root <dir>]

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DECIDER_REL = "src/poda/terminal/verification-decision.ts";

/** Strips JS/TS comments while preserving line count so line numbers stay accurate. */
function stripComments(source) {
	let out = "";
	let i = 0;
	const n = source.length;
	let inSingle = false;
	let inDouble = false;
	let inTemplate = false;
	while (i < n) {
		const ch = source[i];
		const next = source[i + 1];
		if (inSingle) {
			out += ch;
			if (ch === "\\" && i + 1 < n) {
				out += next;
				i += 2;
				continue;
			}
			if (ch === "'" || ch === "\n") inSingle = false;
			i += 1;
			continue;
		}
		if (inDouble) {
			out += ch;
			if (ch === "\\" && i + 1 < n) {
				out += next;
				i += 2;
				continue;
			}
			if (ch === '"' || ch === "\n") inDouble = false;
			i += 1;
			continue;
		}
		if (inTemplate) {
			out += ch;
			if (ch === "\\" && i + 1 < n) {
				out += next;
				i += 2;
				continue;
			}
			if (ch === "`") inTemplate = false;
			i += 1;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < n && source[i] !== "\n") i += 1;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
				if (source[i] === "\n") out += "\n";
				i += 1;
			}
			i += 2;
			continue;
		}
		if (ch === "'") inSingle = true;
		else if (ch === '"') inDouble = true;
		else if (ch === "`") inTemplate = true;
		out += ch;
		i += 1;
	}
	return out;
}

const RULES = [
	{
		id: "forbidden-decider-function",
		re: /\b(?:export\s+)?(?:async\s+)?function\s+(?:evidenceAfter|hasInventoryBlock|evidenceNow|earlierCleanAudits|auditCoversTask|verifyPostAuditState|provedBy|consolidatedRuns|consolidatedLabel|unionOfAudits)\b/,
		message: "re-declares a deleted independent verification decider",
	},
	{
		id: "disk-verified-event",
		re: /\bappendEvent\s*\([^;\n]*["']verified["']/,
		message: 'persists a new "verified" event to disk (only facts may be persisted)',
	},
	{
		id: "disk-verified-state",
		re: /\bevidence\s*:\s*["']verified["']/,
		message: 'sets stored evidence: "verified" outside the authoritative verdict',
	},
	{
		id: "digest-comparison-outside-decider",
		// Catches comparing treeDigest/pathsDigest against another value/digest while allowing type/nullish guards (`typeof x.treeDigest === "string"`, `x.pathsDigest !== undefined`).
		test(line) {
			const cleaned = line
				.replace(/\btypeof\s+[\w.?\]]+(?:treeDigest|currentTreeDigest|testTreeDigest|pathsDigest|currentPathsDigest|testPathsDigest)\s*(?:===|!==|==|!=)\s*["'][^"']*["']/g, "")
				.replace(/\b[\w.?\]]*(?:treeDigest|currentTreeDigest|testTreeDigest|pathsDigest|currentPathsDigest|testPathsDigest)\s*(?:===|!==|==|!=)\s*(?:undefined|null|""|'')\b/g, "");
			return /(?:treeDigest|currentTreeDigest|testTreeDigest|pathsDigest|currentPathsDigest|testPathsDigest)\s*(?:===|!==|==|!=)|(?:===|!==|==|!=)\s*[\w.?\]]*(?:treeDigest|currentTreeDigest|testTreeDigest|pathsDigest|currentPathsDigest|testPathsDigest)\b/.test(cleaned);
		},
		message: "compares treeDigest or pathsDigest outside verification-decision.ts",
	},
	{
		id: "verdict-label-outside-decider",
		re: /["'](?:verificado\s*\((?:auditado|probado)\)|verificado al terminar; sin comprobar ahora)["']/,
		message: "constructs a verification verdict label outside verification-decision.ts",
	},
];

function collectTsFiles(dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectTsFiles(full));
		else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full);
	}
	return out;
}

export function scanVerificationSingleDecision(rootDir) {
	const absRoot = resolve(rootDir);
	const violations = [];
	const deciderPath = join(absRoot, DECIDER_REL);
	if (!existsSync(deciderPath)) {
		violations.push({
			file: DECIDER_REL,
			line: 1,
			rule: "missing-authoritative-decider",
			message: "missing src/poda/terminal/verification-decision.ts",
		});
		return violations;
	}
	const deciderSrc = readFileSync(deciderPath, "utf8");
	if (!/\bexport\s+function\s+decideVerification\b/.test(deciderSrc)) {
		violations.push({
			file: DECIDER_REL,
			line: 1,
			rule: "missing-decide-export",
			message: "verification-decision.ts must export decideVerification",
		});
	}

	const srcDir = join(absRoot, "src");
	const files = collectTsFiles(srcDir);
	for (const file of files) {
		const rel = relative(absRoot, file).replace(/\\/g, "/");
		if (rel === DECIDER_REL) continue;
		const stripped = stripComments(readFileSync(file, "utf8"));
		const lines = stripped.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			for (const rule of RULES) {
				const hit = rule.test ? rule.test(line) : rule.re.test(line);
				if (hit) {
					violations.push({
						file: rel,
						line: i + 1,
						rule: rule.id,
						message: rule.message,
						snippet: line.trim().slice(0, 140),
					});
				}
			}
		}
	}
	return violations;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
	const rootIdx = process.argv.indexOf("--root");
	const rootDir = rootIdx >= 0 && process.argv[rootIdx + 1] ? process.argv[rootIdx + 1] : process.cwd();
	const violations = scanVerificationSingleDecision(rootDir);
	if (violations.length > 0) {
		console.error(`[verification-single-decision] FAIL: ${violations.length} violation(s) found:`);
		for (const v of violations) {
			console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}${v.snippet ? `\n    > ${v.snippet}` : ""}`);
		}
		process.exit(1);
	}
	console.log("[verification-single-decision] OK: single authoritative verification decider enforced.");
}
