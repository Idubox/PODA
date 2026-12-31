/**
 * PODA terminal — what the evidence of the record is compared with now: the content of the files of this project, and no other's.
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { PodaDelegationRecord } from "./delegations.js";
import type { EvidenceStageOptions } from "./learning.js";
import { hashTaskFiles } from "./task-recovery.js";

/** A project in the record of all of them: tells one from another and does not say its path. */
export const projectKey = (workingDir: string): string => createHash("sha256").update(process.platform === "win32" ? resolve(workingDir).toLowerCase() : resolve(workingDir)).digest("hex").slice(0, 12);

/** Hashes now of every file of this project named by audit evidence or a test revision, so expired evidence is said. Never throws. */
export function evidenceNowOptions(history: readonly PodaDelegationRecord[], workingDir: string, events: NonNullable<EvidenceStageOptions["events"]> = []): EvidenceStageOptions {
	const project = projectKey(workingDir);
	const files = new Set<string>();
	for (const record of history) {
		// A file of the same name in another project is not this one.
		if (record.project && record.project !== project) continue;
		for (const file of Object.keys(record.evidence?.hashes ?? {})) files.add(file);
		for (const file of Object.keys(record.testRevision ?? {})) files.add(file);
	}
	let currentHashes: Readonly<Record<string, string>> = {};
	try {
		if (files.size > 0) currentHashes = hashTaskFiles(workingDir, [...files]);
	} catch {
		// Unread: nothing is said to have changed.
	}
	return { project, currentHashes, ...(events.length ? { events } : {}) };
}
