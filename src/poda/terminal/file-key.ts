/**
 * PODA terminal — one name for each file of the project, however it is written. Where the disk tells `Foo.ts` from `foo.ts`, so does the
 * evidence: looking at one never proves the other.
 */
export function fileKey(path: string, platform: NodeJS.Platform = process.platform): string {
	const name = path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
	return platform === "win32" ? name.toLowerCase() : name;
}
