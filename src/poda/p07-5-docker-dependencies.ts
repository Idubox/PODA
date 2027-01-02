/**
 * Prepares a dependency tree to be bind-mounted into a Linux container.
 *
 * On Windows pnpm builds node_modules out of junctions with absolute Windows targets. Mounted in a Linux container
 * those links dangle, so Node cannot find the packages. Only when the tree holds links is it copied plain with
 * `materializePodaPlainDependencyTree` (the same copy PODA's Windows sandbox uses); a tree without links is mounted
 * as it is, so Linux keeps its current behaviour. The copy is removed by `cleanup`.
 */
import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { materializePodaPlainDependencyTree, removePodaPlainDependencyTree } from "./sandbox/dependency-tree.js";

export interface PodaDockerDependencyPreparation {
	/** The approved tree that was asked for. */
	readonly source: string;
	/** What the container mounts: `source` itself when it has no links, else the plain copy. */
	readonly mountSource: string;
	readonly materialized: boolean;
	/** Links or junctions found in the source tree. */
	readonly links: number;
	readonly elapsedMs: number;
	readonly files: number;
	readonly bytes: number;
	readonly missing: readonly string[];
	cleanup(): void;
}

/** Counts links below `root` without following any; a link is counted, never entered. */
function countLinks(root: string): number {
	let links = 0;
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			const info = lstatSync(path);
			if (info.isSymbolicLink()) {
				links += 1;
				continue;
			}
			if (info.isDirectory()) walk(path);
		}
	};
	walk(root);
	return links;
}

export function preparePodaDockerDependencies(source: string, destination: string, platform: NodeJS.Platform = process.platform): PodaDockerDependencyPreparation {
	if (!statSync(source).isDirectory()) throw new Error(`${source} is not a folder`);
	const started = Date.now();
	const links = countLinks(source);
	// Linux and macOS mount the approved tree as before; the plain copy is a Windows-only need for dangling junctions.
	if (platform !== "win32" || links === 0) {
		return {
			source,
			mountSource: source,
			materialized: false,
			links: 0,
			elapsedMs: Date.now() - started,
			files: 0,
			bytes: 0,
			missing: [],
			cleanup: () => {},
		};
	}
	const tree = materializePodaPlainDependencyTree(source, destination);
	return {
		source,
		mountSource: tree.path,
		materialized: true,
		links,
		elapsedMs: Date.now() - started,
		files: tree.files,
		bytes: tree.bytes,
		missing: tree.missing,
		cleanup: () => {
			// The copy is this preparation's own destination; remove only that folder after proving its identity.
			try {
				removePodaPlainDependencyTree(destination);
			} catch {
				/* left behind rather than hiding the mission's result */
			}
		},
	};
}
