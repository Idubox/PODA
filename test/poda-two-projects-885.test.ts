import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CLEAN_RECIPES, type CleanLaunch, type CleanRecipeParams } from "../src/poda/terminal/clean-clis.js";

/** Where each CLI reads which project its idu_do serves, and where it keeps its conversations. */
const SHARED: Record<string, { readonly config: (launch: CleanLaunch) => string; readonly sessions: (launch: CleanLaunch) => string }> = {
	mcode: { config: (launch) => join(launch.env.MINIMAX_DATA_DIR!, "mcp.json"), sessions: (launch) => launch.env.MINIMAX_DATA_DIR! },
	kimi: { config: (launch) => join(launch.env.KIMI_CODE_HOME!, "mcp.json"), sessions: (launch) => launch.env.KIMI_CODE_HOME! },
	qwen: { config: (launch) => join(launch.env.HOME!, ".qwen", "settings.json"), sessions: (launch) => launch.env.QWEN_RUNTIME_DIR! },
};

function lab(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "poda-two-projects-"));
	const userHome = join(root, "user");
	const base = join(root, "runtime");
	for (const dir of [".minimax/auth", ".kimi-code/credentials", ".qwen", ".gemini"]) mkdirSync(join(userHome, dir), { recursive: true });
	for (const file of [".kimi-code/config.toml", ".qwen/oauth_creds.json", ".gemini/oauth_creds.json"]) writeFileSync(join(userHome, file), "inventado");
	const launches: CleanLaunch[] = [];
	t.after(() => {
		for (const launch of launches) launch.cleanup();
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const open = (cli: string, project: string, sessionId: string | null = null): CleanLaunch => {
		const params: CleanRecipeParams = { model: "auto", effort: "auto", text: "hola", sessionId, serverPath: "server.js", policy: { PODA_DO_CWD: join(root, project) }, nodePath: "node", cwdRoot: base, userHome };
		const launch = CLEAN_RECIPES[cli]!(params);
		launches.push(launch);
		return launch;
	};
	return { root, base, userHome, open };
}

for (const [cli, { config, sessions }] of Object.entries(SHARED)) {
	test(`885 two projects: a turn of ${cli} opened in another one does not change which project this one serves`, (t) => {
		const { root, open } = lab(t);
		const served = (launch: CleanLaunch): string => (JSON.parse(readFileSync(config(launch), "utf8")) as { mcpServers: Record<string, { env: Record<string, string> }> }).mcpServers["idu-pi"]!.env.PODA_DO_CWD!;
		const one = open(cli, "uno");
		const two = open(cli, "dos");
		// The CLI of the first reads its file now, with the second already opened.
		assert.deepEqual([served(one), served(two)], [join(root, "uno"), join(root, "dos")]);
		assert.notEqual(sessions(one), sessions(two));
		assert.equal(sessions(open(cli, "uno")), sessions(one), "its conversations are found again");
	});

	test(`885 two projects: a conversation of ${cli} from when there was one folder for all goes on where it is kept`, (t) => {
		const { base, open } = lab(t);
		const shared = join(base, cli === "qwen" ? "runtime-qwen" : `home-${cli}`);
		mkdirSync(join(shared, "projects", "sesion-vieja"), { recursive: true });
		assert.equal(sessions(open(cli, "uno", "sesion-vieja")), shared);
		const own = sessions(open(cli, "uno"));
		assert.notEqual(own, shared);
		assert.equal(sessions(open(cli, "uno", "sesion-vieja")), shared, "also once the project has its own");
		mkdirSync(join(own, "projects", "sesion-nueva"), { recursive: true });
		assert.equal(sessions(open(cli, "uno", "sesion-nueva")), own);
	});
}

test("885 two projects: a login that is already linked stays there while another turn opens, and one that changed is linked again", (t) => {
	const { userHome, open } = lab(t);
	const dirOf = (launch: CleanLaunch): string => launch.args[launch.args.indexOf("--gemini-dir") + 1]!;
	const linked = join(dirOf(open("antigravity", "uno")), "oauth_creds.json");
	const source = join(userHome, ".gemini", "oauth_creds.json");
	assert.equal(statSync(linked).ino, statSync(source).ino);
	open("antigravity", "dos");
	assert.equal(readFileSync(linked, "utf8"), "inventado");
	rmSync(source);
	writeFileSync(source, "renovado");
	open("antigravity", "uno");
	assert.equal(readFileSync(linked, "utf8"), "renovado");
	rmSync(source);
	open("antigravity", "uno");
	assert.throws(() => readFileSync(linked), "a login that the user removed is not kept");
});
