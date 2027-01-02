/**
 * PODA v0.1 — workspace build preflight.
 *
 * Proves the sanitized observer workspace plus the read-only approved
 * dependency mount can execute the same TypeScript build used by the verifier
 * and the mission. It does not create the observer implementation.
 */
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { HOME_LABEL, LAB_LABEL, labHomeId, registerLabRun, releaseLabRun, removeLab, runDocker, type Docker } from "../lab.js";
import {
	createPodaOwnedContainer,
	podaOwnedContainerConfirmedGone,
	removePodaOwnedContainer,
	type PodaOwnedContainer,
} from "./p07-5-docker-ownership.js";
import {
	buildP07HardenedDockerCreateArgs,
	resolveP07ImmutableLocalImage,
	type P07ImmutableLocalImage,
} from "./p07-docker-isolation.js";
import { preparePodaDockerDependencies, type PodaDockerDependencyPreparation } from "./p07-5-docker-dependencies.js";

export interface PodaWorkspaceBuildPreflightEvidence {
	readonly schemaVersion: 1;
	readonly workspaceDir: string;
	readonly dependencySourceDir: string;
	readonly dependencyPresent: boolean;
	readonly image: P07ImmutableLocalImage;
	readonly containerName: string;
	readonly exitCode: number | null;
	readonly buildPassed: boolean;
	readonly inspect: {
		readonly user: string;
		readonly networkMode: string;
		readonly readonlyRootfs: boolean;
		readonly capDropAll: boolean;
		readonly noNewPrivileges: boolean;
		readonly mounts: readonly { destination: string; readOnly: boolean }[];
	} | null;
	readonly containerRemoved: boolean;
	readonly leftoversFound: boolean;
	readonly baseFiles: readonly string[];
}

function listFiles(root: string, base = root): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) continue;
		const abs = join(root, entry.name);
		if (entry.isDirectory()) out.push(...listFiles(abs, base));
		else if (entry.isFile()) out.push(abs.slice(base.length + 1).replace(/\\/g, "/"));
	}
	return out.sort();
}

export async function runPodaObserverWorkspacePreflight(options: {
	readonly workspaceDir: string;
	readonly dependencySourceDir: string;
	readonly missionDir: string;
	readonly imageTag?: string;
	readonly docker?: Docker;
}): Promise<PodaWorkspaceBuildPreflightEvidence> {
	const docker = options.docker ?? runDocker;
	const dependencyPresent = existsSync(join(options.dependencySourceDir, "typescript", "bin", "tsc"));
	if (!existsSync(options.workspaceDir)) throw new Error(`workspace missing: ${options.workspaceDir}`);
	const preflightRoot = join(options.missionDir, "workspace-preflight");
	mkdirSync(preflightRoot, { recursive: true });
	const buildWorkspace = join(preflightRoot, "workspace");
	cpSync(options.workspaceDir, buildWorkspace, { recursive: true });
	const image = await resolveP07ImmutableLocalImage(options.imageTag ?? "node:24", docker);
	const runId = `p07-5-preflight-${randomUUID().slice(0, 8)}`;
	const containerName = `poda-p07-5-preflight-${runId}`;
	let exitCode: number | null = null;
	let inspect: PodaWorkspaceBuildPreflightEvidence["inspect"] = null;
	let containerRemoved = false;
	let owned: PodaOwnedContainer | null = null;
	let leftovers: string[] = [];
	let leftoversFound = false;
	let dependencies: PodaDockerDependencyPreparation | null = null;
	registerLabRun(runId);
	try {
		if (dependencyPresent) {
			dependencies = preparePodaDockerDependencies(
				options.dependencySourceDir,
				join(preflightRoot, "deps-plain"),
			);
		}
		const createArgs = buildP07HardenedDockerCreateArgs({
			name: containerName,
			runId,
			imageRef: image.immutableRef,
			mounts: [
				{ source: buildWorkspace, target: "/workspace", readOnly: false },
				...(dependencyPresent && dependencies
					? [{ source: dependencies.mountSource, target: "/workspace/node_modules", readOnly: true }]
					: []),
			],
			command: ["node", "node_modules/typescript/bin/tsc", "-p", "tsconfig.json"],
			tmpfsSizeMb: 32,
			pidsLimit: 64,
			memoryMb: 512,
			cpus: 1,
		});
		const creation = await createPodaOwnedContainer(docker, { name: containerName, runId, createArgs });
		owned = creation.container;
		if (!creation.created) throw new Error(`preflight container create failed: ${creation.reason ?? "unknown"}`);
		const createdId = owned!.id;
		const rawInspect = await docker(["inspect", createdId]);
		if (rawInspect.code === 0) {
			try {
				const parsed = JSON.parse(rawInspect.out) as Array<Record<string, unknown>>;
				const container = parsed[0] ?? {};
				const config = (container.Config ?? {}) as Record<string, unknown>;
				const host = (container.HostConfig ?? {}) as Record<string, unknown>;
				const mounts = Array.isArray(container.Mounts)
					? (container.Mounts as Array<Record<string, unknown>>)
					: [];
				inspect = {
					user: String(config.User ?? ""),
					networkMode: String(host.NetworkMode ?? ""),
					readonlyRootfs: host.ReadonlyRootfs === true,
					capDropAll:
						Array.isArray(host.CapDrop) &&
						(host.CapDrop as unknown[]).some((value) => String(value).toUpperCase() === "ALL"),
					noNewPrivileges:
						Array.isArray(host.SecurityOpt) &&
						(host.SecurityOpt as unknown[]).some((value) => /no-new-privileges/i.test(String(value))),
					mounts: mounts.map((mount) => ({
						destination: String(mount.Destination ?? ""),
						readOnly: mount.RW === false,
					})),
				};
			} catch {
				inspect = null;
			}
		}
		const started = await docker(["start", "-a", createdId]);
		exitCode = started.code;
	} finally {
		if (owned) {
			await removePodaOwnedContainer(docker, owned);
			containerRemoved = await podaOwnedContainerConfirmedGone(docker, owned);
		}
		let removeLabOk = true;
		await removeLab(runId, docker).catch(() => {
			removeLabOk = false;
		});
		const filter = ["--filter", `label=${LAB_LABEL}=${runId}`, "--filter", `label=${HOME_LABEL}=${labHomeId()}`];
		let queryOk = false;
		let networksOk = false;
		try {
			const left = await docker(["ps", "-aq", ...filter]);
			if (left.code === 0) {
				queryOk = true;
				leftovers = left.out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
			}
			const networks = await docker(["network", "ls", "-q", ...filter]);
			if (networks.code === 0) networksOk = true;
			else leftoversFound = true;
		} catch {
			leftoversFound = true;
		}
		// A failed query is not an absence: it keeps the lease for a later sweep.
		if (!queryOk) leftoversFound = true;
		if (leftovers.length > 0) leftoversFound = true;
		if (removeLabOk && queryOk && networksOk && containerRemoved && !leftoversFound) releaseLabRun(runId);
		dependencies?.cleanup();
	}
	return {
		schemaVersion: 1,
		workspaceDir: options.workspaceDir,
		dependencySourceDir: options.dependencySourceDir,
		dependencyPresent,
		image,
		containerName,
		exitCode,
		buildPassed: exitCode === 0,
		inspect,
		containerRemoved,
		leftoversFound,
		baseFiles: listFiles(buildWorkspace).filter((file) => !file.startsWith("dist/")),
	};
}
