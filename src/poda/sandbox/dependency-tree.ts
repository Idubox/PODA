/**
 * PODA's sandbox never grants a folder that holds links, and pnpm builds node_modules out of links. This copies an
 * approved dependency tree into a plain one, laid out as npm would: each package once at the top, and a package
 * nested only where two of them need different copies of the same name. Node finds the copy the same way it finds the
 * original, so what runs inside the sandbox is what the tree approved, and nothing of the source is granted.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { registerLabCopy, releaseLabCopy } from "../../lab.js";

export interface PodaPlainDependencyTree {
	/** The folder copied into: an ordinary node_modules. */
	readonly path: string;
	/** Each package copied, by where it sits in the copy. */
	readonly packages: readonly { readonly path: string; readonly name: string; readonly version: string | null }[];
	/** What a package declared and the tree does not hold: Node would not find it either. */
	readonly missing: readonly string[];
	readonly files: number;
	readonly bytes: number;
}

/** The sandbox grants at most this many entries in one folder; a bigger tree is refused here, before copying. */
export const PODA_PLAIN_TREE_MAX_FILES = 200_000;

/** Files that can hold tokens or run programs: never copied into a dependency tree mount. */
const PRIVATE_CONFIG_FILES = new Set([".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".pnpmrc", ".netrc", ".gitconfig"]);

interface Placed {
	/** Where the package sits in the copy, as node_modules-relative folders: ["a", "node_modules", "@s/b"]. */
	readonly at: string;
	readonly real: string;
}

type Manifest = { name?: unknown; version?: unknown; dependencies?: unknown; optionalDependencies?: unknown; peerDependencies?: unknown };

/** A package's package.json; null when it has none. One that cannot be read stops the copy, as it would stop Node. */
function readManifest(dir: string, tree: string): Manifest | null {
	return readManifestFile(join(dir, "package.json"), tree);
}

function readManifestFile(path: string, tree: string): Manifest | null {
	if (!existsSync(path)) return null;
	// Read only inside the tree, even through a link.
	const real = realpathSync(path);
	if (!inside(tree, real)) throw new Error(`${path} leads outside the dependency tree, to ${real}`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw new Error(`${path} is not valid JSON`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${path} is not a JSON object`);
	return parsed as Manifest;
}

function names(value: unknown): string[] {
	return value && typeof value === "object" ? Object.keys(value as Record<string, unknown>).filter(validName) : [];
}

/** A package name, and never a path that leaves the folder. */
function validName(name: string): boolean {
	return /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i.test(name) && !name.split("/").some((part) => part === "." || part === "..");
}

/** The packages a node_modules holds: `name` and `@scope/name`, without pnpm's or npm's own folders. */
function topLevel(nodeModules: string, tree: string): string[] {
	const found: string[] = [];
	if (!existsSync(nodeModules)) return found;
	if (!inside(tree, realpathSync(nodeModules))) throw new Error(`${nodeModules} leads outside the dependency tree, to ${realpathSync(nodeModules)}`);
	for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
		if (entry.name.startsWith(".")) continue;
		if (entry.name.startsWith("@")) {
			const scope = join(nodeModules, entry.name);
			// A broken link is no scope; Node would find nothing in it either.
			if (!existsSync(scope)) continue;
			// A scope folder that is a link is read only inside the tree.
			if (!inside(tree, realpathSync(scope))) throw new Error(`${scope} leads outside the dependency tree, to ${realpathSync(scope)}`);
			if (!statSync(scope).isDirectory()) continue;
			for (const inner of readdirSync(scope)) if (!inner.startsWith(".") && validName(`${entry.name}/${inner}`)) found.push(`${entry.name}/${inner}`);
		} else if (validName(entry.name)) found.push(entry.name);
	}
	return found.sort();
}

/** `node_modules/x` or `node_modules/@s/x` at the end of a relative folder: a package Node would load. */
function isPackageRoot(rel: string): boolean {
	const parts = rel.split(sep);
	// A scope folder itself is a namespace, not a package.
	return (parts.at(-2) === "node_modules" && !(parts.at(-1) ?? "").startsWith("@")) || (parts.at(-3) === "node_modules" && (parts.at(-2) ?? "").startsWith("@"));
}

function inside(folder: string, path: string): boolean {
	const rel = relative(folder, path);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Node's lookup: the nearest `node_modules/<name>` above a package's own folder, never outside the tree. */
function resolveFrom(packageDir: string, name: string, tree: string): string | null {
	let dir = packageDir;
	while (inside(tree, dir)) {
		if (basename(dir) !== "node_modules") {
			// Node takes the folder even without a package.json: it loads its index.js.
			const candidate = join(dir, "node_modules", ...name.split("/"));
			if (existsSync(candidate) && statSync(candidate).isDirectory()) {
				const real = realpathSync(candidate);
				if (!inside(tree, real)) throw new Error(`${candidate} leads outside the dependency tree, to ${real}`);
				return real;
			}
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

/** Nor this many bytes: the copy is made for each verification. */
export const PODA_PLAIN_TREE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** A bound on the copy's depth, whatever the tree; cycles are found before it. */
const MAX_NESTING = 64;

/**
 * Copies `source` (a node_modules) into a new `destination`, plain. Throws, and leaves nothing behind, when a package
 * or a link inside one leads outside the tree, when a package.json cannot be read, when the destination exists or has
 * a linked ancestor, or when the tree is bigger than the sandbox grants. Node cannot remove the small race between
 * checking a link and reading it; the copy checks the source and the destination identity before and after, and
 * deleting a copy never follows a link.
 */
export function materializePodaPlainDependencyTree(source: string, destination: string): PodaPlainDependencyTree {
	if (!statSync(source).isDirectory()) throw new Error(`${source} is not a folder`);
	const tree = realpathSync(source);
	const sourceInfo = lstatSync(tree);
	const sourceIdentity = identityOf(sourceInfo);
	const target = prepareDestination(destination, tree, resolve(source));
	const targetInfo = lstatSync(target);
	const targetIdentity = identityOf(targetInfo);
	const key = target.toLowerCase();
	materializedOwners.set(key, targetIdentity);
	try {
		const result = materialize(source, tree, target, sourceIdentity);
		if (!samePath(realpathSync(source), tree) || identityOf(lstatSync(tree)) !== sourceIdentity) {
			throw new Error(`${source} changed while it was being copied`);
		}
		if (!samePath(realpathSync(target), target) || identityOf(lstatSync(target)) !== targetIdentity) {
			throw new Error(`${destination} changed while the dependency tree was being copied`);
		}
		verifyNoLinks(target);
		registerLabCopy(target);
		// Keep the returned path the caller will pass to cleanup, which resolves to the canonical target.
		return { ...result, path: destination };
	} catch (err) {
		materializedOwners.delete(key);
		try {
			removeOwnedDirectory(target, targetIdentity);
		} catch (cleanupError) {
			throw new Error(`${err instanceof Error ? err.message : String(err)}; the copy could not be safely removed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
		}
		throw err;
	}
}

const materializedOwners = new Map<string, string>();

function identityOf(info: { dev: number; ino: number; birthtimeMs: number; isDirectory(): boolean }): string {
	return `${info.dev}:${info.ino}:${Math.trunc(info.birthtimeMs)}:${info.isDirectory() ? "d" : "f"}`;
}

function samePath(one: string, other: string): boolean {
	return process.platform === "win32" ? one.toLowerCase() === other.toLowerCase() : one === other;
}

function linkedAncestor(path: string): string | null {
	const absolute = resolve(path);
	const root = parse(absolute).root;
	let current = root;
	for (const part of relative(root, absolute).split(sep).filter(Boolean)) {
		current = join(current, part);
		try {
			if (lstatSync(current).isSymbolicLink()) return current;
		} catch {
			return null;
		}
	}
	return null;
}

/** A new folder under a canonicalized parent, with no linked ancestor and not overlapping the source tree. */
function prepareDestination(destination: string, tree: string, source: string): string {
	const absolute = resolve(destination);
	const parent = dirname(absolute);
	const name = basename(absolute);
	if (!name || name === "." || name === ".." || absolute === parse(absolute).root) throw new Error(`${destination} is not a new folder destination`);
	if (linkedAncestor(absolute) !== null) throw new Error(`${destination} has a linked ancestor`);
	if (existsSync(absolute)) throw new Error(`${destination} already exists`);
	mkdirSync(parent, { recursive: true });
	if (linkedAncestor(absolute) !== null) throw new Error(`${destination} has a linked ancestor`);
	const canonicalParent = realpathSync(parent);
	if (!statSync(canonicalParent).isDirectory()) throw new Error(`${parent} is not a folder`);
	const target = join(canonicalParent, name);
	if (existsSync(target)) throw new Error(`${destination} already exists`);
	if (inside(tree, target) || inside(target, tree) || inside(source, target) || inside(target, source)) {
		throw new Error(`${destination} and the source overlap: the copy goes elsewhere`);
	}
	mkdirSync(target, { mode: 0o700 });
	return target;
}

function removeTreeWithoutLinks(path: string): void {
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const child = join(path, entry.name);
		const info = lstatSync(child);
		if (info.isSymbolicLink()) unlinkSync(child);
		else if (info.isDirectory()) removeTreeWithoutLinks(child);
		else unlinkSync(child);
	}
	rmdirSync(path);
}

/** Deletes a copy only when it is still the directory this process created: no link is followed and a swapped path is kept. */
function removeOwnedDirectory(path: string, expectedIdentity: string): void {
	let present = true;
	try {
		lstatSync(path);
	} catch {
		present = false;
	}
	if (!present) return;
	if (linkedAncestor(dirname(path)) !== null) throw new Error(`${path} has a linked ancestor`);
	const info = lstatSync(path);
	if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${path} is no longer a folder`);
	if (identityOf(info) !== expectedIdentity) throw new Error(`${path} is no longer the copy that was made`);
	if (!samePath(realpathSync(path), path)) throw new Error(`${path} changed location`);
	removeTreeWithoutLinks(path);
}

/** Removes a plain dependency copy made by this process, checking its recorded identity and without following links. */
export function removePodaPlainDependencyTree(path: string): void {
	const absolute = resolve(path);
	const key = absolute.toLowerCase();
	const expected = materializedOwners.get(key);
	let present = true;
	try {
		lstatSync(absolute);
	} catch {
		present = false;
	}
	if (!present) {
		materializedOwners.delete(key);
		releaseLabCopy(absolute);
		return;
	}
	if (!expected) throw new Error(`refusing to remove a dependency copy without its recorded identity: ${path}`);
	const canonical = realpathSync(absolute);
	if (!samePath(canonical, absolute)) throw new Error(`${path} changed location`);
	removeOwnedDirectory(absolute, expected);
	materializedOwners.delete(key);
	releaseLabCopy(absolute);
}

function materialize(source: string, tree: string, destination: string, sourceIdentity: string): PodaPlainDependencyTree {
	const top = new Map<string, string>();
	const placed = new Map<string, string>();
	const missing = new Set<string>();
	let files = 0;
	let bytes = 0;
	const within = (real: string, what: string): string => {
		if (!inside(tree, real)) throw new Error(`${what} leads outside the dependency tree, to ${real}`);
		return real;
	};
	const expectedManifests = new Map<string, string | null>();
	const copy = (real: string, at: string): void => {
		const to = join(destination, ...at.split("/"));
		mkdirSync(dirname(to), { recursive: true });
		// A package's own node_modules is not copied whole: its packages are placed one by one. Without a package.json
		// there is no list of them, so it is copied as it is.
		const manifestPath = join(real, "package.json");
		const whole = readManifest(real, tree) === null;
		if (existsSync(manifestPath)) {
			const manifestReal = within(realpathSync(manifestPath), manifestPath);
			expectedManifests.set(at, readFileSync(manifestReal, "utf8"));
		} else {
			expectedManifests.set(at, null);
		}
		cpSync(real, to, {
			recursive: true,
			dereference: true,
			filter: (from) => {
				const info = lstatSync(from);
				const realFrom = info.isSymbolicLink() ? within(realpathSync(from), from) : from;
				// Private package-manager or host configuration never travels to a container or sandbox, even through a link with another name.
				const privateName = PRIVATE_CONFIG_FILES.has(basename(from).toLowerCase()) || PRIVATE_CONFIG_FILES.has(basename(realFrom).toLowerCase());
				if (privateName) return false;
				if (basename(from) === ".bin" && basename(dirname(from)) === "node_modules") return false;
				if (!whole && relative(real, from).split(sep)[0] === "node_modules") return false;
				// A link is followed only inside the tree, and what it leads to is what gets copied.
				const target = info.isSymbolicLink() ? statSync(realFrom) : info;
				files += 1;
				if (!target.isDirectory()) bytes += target.size;
				// Copied whole, its packages are not read one by one: the package.json of each is still checked.
				if (whole && !target.isDirectory() && basename(from) === "package.json" && isPackageRoot(relative(real, dirname(from)))) readManifestFile(from, tree);
				if (files > PODA_PLAIN_TREE_MAX_FILES) throw new Error(`the dependency tree has more than ${PODA_PLAIN_TREE_MAX_FILES} entries`);
				if (bytes > PODA_PLAIN_TREE_MAX_BYTES) throw new Error(`the dependency tree has more than ${PODA_PLAIN_TREE_MAX_BYTES} bytes`);
				return true;
			},
		});
		const expected = expectedManifests.get(at);
		const copiedManifest = join(to, "package.json");
		if (expected !== null && expected !== undefined) {
			if (!existsSync(copiedManifest) || readFileSync(copiedManifest, "utf8") !== expected) {
				throw new Error(`${at}: the copied package.json does not match the approved source`);
			}
		} else if (expected === null && existsSync(copiedManifest)) {
			throw new Error(`${at}: a package.json appeared in the copy that the approved source did not have`);
		}
		placed.set(at, real);
	};
	const queue: Placed[] = [];
	for (const name of topLevel(source, tree)) {
		const entry = join(source, ...name.split("/"));
		// A broken link is not a package: Node would not find it either.
		if (!existsSync(entry)) {
			missing.add(`${name} (a broken link)`);
			continue;
		}
		const real = within(realpathSync(entry), name);
		if (!statSync(real).isDirectory()) continue;
		top.set(name, real);
		copy(real, name);
		queue.push({ at: name, real });
	}
	// Each package's needs, found where Node would find them in the source, placed where Node will find them here.
	const seen = new Set<string>();
	const place = (at: string, real: string, name: string): void => {
		if (placed.has(at)) return;
		// The same package already sits above, hidden by another version: versions that need each other in a cycle.
		const above = at.split("/node_modules/").slice(0, -1);
		for (let depth = 1; depth <= above.length; depth += 1) {
			if (placed.get(above.slice(0, depth).join("/node_modules/")) === real) {
				throw new Error(`${name} at ${at} needs, in a cycle, a version that another one hides: the tree cannot be laid out plain`);
			}
		}
		copy(real, at);
		queue.push({ at, real });
	};
	/** Where Node, starting at a package in the copy, finds `name`: its own node_modules, then each one above. */
	const nearestFrom = (parts: readonly string[], name: string, fromDepth: number): string | null => {
		for (let depth = fromDepth; depth >= 0; depth -= 1) {
			const at = [...parts.slice(0, depth), name].join("/node_modules/");
			if (placed.has(at)) return at;
		}
		return null;
	};
	for (let next = 0; next < queue.length; next += 1) {
		const pkg = queue[next]!;
		if (seen.has(pkg.at)) continue;
		seen.add(pkg.at);
		const parts = pkg.at.split("/node_modules/");
		if (parts.length > MAX_NESTING) throw new Error(`the dependency tree nests deeper than ${MAX_NESTING} packages at ${pkg.at}`);
		const manifest = readManifest(pkg.real, tree);
		if (manifest === null) continue;
		// What the package keeps in its own node_modules stays with it, declared or not (bundled, vendored).
		const ownModules = join(pkg.real, "node_modules");
		for (const name of topLevel(ownModules, tree)) {
			const entry = join(ownModules, ...name.split("/"));
			if (!existsSync(entry)) continue;
			const real = within(realpathSync(entry), entry);
			if (!statSync(real).isDirectory()) continue;
			// A link back to a package that Node already finds above is that package: nothing to copy.
			const above = nearestFrom(parts, name, parts.length - 1);
			if (above !== null && placed.get(above) === real) continue;
			place(`${pkg.at}/node_modules/${name}`, real, name);
		}
		const required = new Set(names(manifest.dependencies));
		for (const name of [...names(manifest.dependencies), ...names(manifest.optionalDependencies), ...names(manifest.peerDependencies)]) {
			// The nearest above the package in the source; a package from outside the tree takes the tree's own.
			const real = resolveFrom(pkg.real, name, tree) ?? top.get(name) ?? null;
			if (real === null) {
				if (required.has(name)) missing.add(`${name} (for ${pkg.at})`);
				continue;
			}
			const own = `${pkg.at}/node_modules/${name}`;
			// What the source keeps inside the package stays inside it: it is not offered to the others.
			if (inside(join(pkg.real, "node_modules"), real)) {
				place(own, real, name);
				continue;
			}
			const nearest = nearestFrom(parts, name, parts.length);
			if (nearest === null) {
				place(name, real, name);
				top.set(name, real);
			} else if (placed.get(nearest) !== real) {
				// Another copy of the name is nearer: this one goes in the package's own node_modules.
				place(own, real, name);
			}
		}
	}
	// The sandbox counts the granted folder too.
	if (verifyNoLinks(destination) + 1 > PODA_PLAIN_TREE_MAX_FILES) throw new Error(`the dependency tree has more than ${PODA_PLAIN_TREE_MAX_FILES} entries`);
	for (const [at, expected] of expectedManifests) {
		const copiedManifest = join(destination, ...at.split("/"), "package.json");
		if (expected !== null) {
			if (!existsSync(copiedManifest) || readFileSync(copiedManifest, "utf8") !== expected) throw new Error(`${at}: the copied package.json does not match the approved source`);
		} else if (existsSync(copiedManifest)) {
			throw new Error(`${at}: a package.json appeared in the copy that the approved source did not have`);
		}
	}
	if (!samePath(realpathSync(source), tree) || identityOf(lstatSync(tree)) !== sourceIdentity) throw new Error(`${source} changed while it was being copied`);
	const copied = realpathSync(destination);
	return {
		path: destination,
		packages: [...placed.keys()]
			.map((at) => {
				const manifest = readManifest(join(destination, ...at.split("/")), copied);
				return { path: at, name: typeof manifest?.name === "string" ? manifest.name : at.split("/node_modules/").pop()!, version: typeof manifest?.version === "string" ? manifest.version : null };
			})
			.sort((a, b) => a.path.localeCompare(b.path)),
		missing: [...missing].sort(),
		files,
		bytes,
	};
}

/** The entries below `dir`; throws on a link. */
function verifyNoLinks(dir: string): number {
	let entries = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (lstatSync(path).isSymbolicLink()) throw new Error(`${path}: the copy still holds a link`);
		entries += 1;
		if (entry.isDirectory()) entries += verifyNoLinks(path);
	}
	return entries;
}
