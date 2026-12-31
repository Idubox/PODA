/**
 * How much the orchestrator read through PODA and how much of it reached its context: numbers to decide how to read, never what was
 * read, asked or where it was. It is kept apart from `delegations.jsonl`, so that many small readings do not push out the past that
 * learning looks at. Nothing is decided from it here.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { podaLearningDir } from "./delegations.js";

export type PodaReadShape = "whole" | "summary" | "range" | "around" | "search" | "folder" | "binary" | "answer";

/** What is known of a reading before it is given. */
export interface PodaReadMeasure {
	readonly way: "project" | "external_file" | "github" | "armario";
	readonly shape: PodaReadShape;
	/** Bytes that PODA went through here to give it, whether they were just downloaded or not. For a server, those of its answer. */
	readonly bytes: number;
	/** Source code, by the extension of the file. */
	readonly code?: true;
	/** For `github`: requests to the network and bytes that arrived, once decompressed. Zero is what was already here. */
	readonly requests?: number;
	readonly received?: number;
	/** For `armario`: names that PODA knows, as `server:tool`. */
	readonly from?: string;
	/** Several readings given in one answer. */
	readonly readings?: number;
}

export interface PodaReadSize extends PodaReadMeasure {
	readonly v: 1;
	readonly at: string;
	/** The screen and turn of PODA that read, as in the other records. */
	readonly turn: string | null;
	readonly by: "look" | "need" | "armario";
	/** Characters added to the context of the orchestrator. */
	readonly chars: number;
	/** Characters left out because they did not fit: at least these. */
	readonly cut?: number;
	readonly failed?: true;
	readonly ms: number;
}

export const podaReadSizesPath = (iduHome?: string): string => join(podaLearningDir(iduHome), "reads.jsonl");

/** Beyond this the file is set aside as `.1`, replacing the one before. */
const MAX_BYTES = 2 * 1024 * 1024;

/** Appends to a file. A size that cannot be written is lost, and only that. */
export function filePodaReadSizes(path: string = podaReadSizesPath(), maxBytes = MAX_BYTES): (size: PodaReadSize) => void {
	return (size) => {
		try {
			mkdirSync(dirname(path), { recursive: true });
			if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > maxBytes) renameSync(path, `${path}.1`);
			appendFileSync(path, `${JSON.stringify(size)}\n`, { encoding: "utf8", mode: 0o600 });
		} catch {
			// The answer matters more.
		}
	};
}

/** Reads back only the size records, skipping broken lines. Never throws. */
export function readPodaReadSizes(path: string = podaReadSizesPath()): PodaReadSize[] {
	const out: PodaReadSize[] = [];
	for (const file of [`${path}.1`, path]) {
		try {
			if (!existsSync(file)) continue;
			for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
				if (!line.trim()) continue;
				try {
					const value = JSON.parse(line) as PodaReadSize;
					if (value && value.v === 1 && typeof value.at === "string" && typeof value.bytes === "number") out.push(value);
				} catch {
					// A torn line is not a reading.
				}
			}
		} catch {
			// Missing or unreadable keeps what was read.
		}
	}
	return out;
}

export interface PodaReadSizeSummary {
	readonly records: number;
	/** Days back covered by the readings, null when there are none. */
	readonly days: number | null;
	readonly bytes: number;
	readonly chars: number;
	readonly cut: number;
	readonly failed: number;
	/** Network requests and bytes received: null when no reading of that kind was measured. */
	readonly requests: number | null;
	readonly received: number | null;
	readonly requestsMeasured: number;
	readonly receivedMeasured: number;
	/** Readings that came from something already here, without a network request. */
	readonly reused: number;
	readonly reusedOf: number;
	readonly byShape: Readonly<Record<string, { readonly count: number; readonly bytes: number; readonly chars: number; readonly cut: number }>>;
}

/** Byte, cache, cut and reuse totals over the last `windowDays`; never stores or prints what was read. */
export function summarizeReadSizes(records: readonly PodaReadSize[], nowMs: number = Date.now(), windowDays = 30): PodaReadSizeSummary {
	const since = nowMs - windowDays * 86_400_000;
	const recent = records.filter((record) => {
		const at = Date.parse(record.at);
		return Number.isFinite(at) && at >= since && at <= nowMs;
	});
	const network = recent.filter((record) => typeof record.requests === "number" && Number.isFinite(record.requests));
	const received = recent.filter((record) => typeof record.received === "number" && Number.isFinite(record.received));
	const github = recent.filter((record) => typeof record.requests === "number" && Number.isFinite(record.requests));
	const byShape: Record<string, { count: number; bytes: number; chars: number; cut: number }> = {};
	let bytes = 0;
	let chars = 0;
	let cut = 0;
	let failed = 0;
	let reused = 0;
	for (const record of recent) {
		bytes += record.bytes ?? 0;
		chars += record.chars ?? 0;
		cut += record.cut ?? 0;
		if (record.failed) failed += 1;
		if (record.way === "github" && record.requests === 0) reused += 1;
		const shape = (byShape[record.shape] ??= { count: 0, bytes: 0, chars: 0, cut: 0 });
		shape.count += 1;
		shape.bytes += record.bytes ?? 0;
		shape.chars += record.chars ?? 0;
		shape.cut += record.cut ?? 0;
	}
	const oldest = recent.reduce((min, record) => Math.min(min, Date.parse(record.at)), Number.POSITIVE_INFINITY);
	return {
		records: recent.length,
		days: recent.length > 0 && Number.isFinite(oldest) ? Math.max(0, (nowMs - oldest) / 86_400_000) : null,
		bytes,
		chars,
		cut,
		failed,
		requests: network.length > 0 ? network.reduce((sum, record) => sum + (record.requests ?? 0), 0) : null,
		received: received.length > 0 ? received.reduce((sum, record) => sum + (record.received ?? 0), 0) : null,
		requestsMeasured: network.length,
		receivedMeasured: received.length,
		reused,
		reusedOf: github.length,
		byShape,
	};
}
