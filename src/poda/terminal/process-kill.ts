/**
 * PODA terminal — ending a process and its children without blocking the screen.
 *
 * The one in idu-pi runs `taskkill` synchronously and hides its failure. Here the call is asynchronous, has its own deadline, and says
 * whether the process was reached, so that a caller never reports a stop that did not happen.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { ASCII_JSON, askStartTime, SAME_START_MS, sameStart, windowsPowerShell, type ProcessStart } from "../../process-start.js";

/**
 * Checking who a process is, ending it and seeing it gone, all in one command. It takes about a second, and more than ten on a machine at
 * full load. Running out of time costs more than waiting: once the process ended, and if the command could not say what it had seen, nobody
 * can tell any more what was left at work, and the stop is never confirmed.
 */
const STRIKE_DEADLINE_MS = 30_000;
/** For how long it looks. The rest is for the list of processes that it may be reading by then, and for saying what it saw. */
const LOOK_MS = 17_500;
/** Ticks of 100 ns: the list of processes of Windows gives the moment of creation cut to the microsecond. */
const SAME_TICKS = 20;
/** The clock of Node on Windows may be some milliseconds behind the one that dates a process: a child just started would look born later. */
const CLOCK_SKEW_MS = 50;
/** Ticks of 100 ns: the clock that PowerShell reads advances some 16 ms at a time, and the one that dates a process does not. */
const CLOCK_STEP_TICKS = 300_000;

/**
 * Processes shared by the machine or the user, which never belong to one run: even when a run started one, or it hangs below
 * one, it is left alone. Each rule is tested against the process's own command line, read from the system. Add a rule here.
 */
export const SHARED_SERVICE_RULES: readonly { readonly name: string; readonly source: string }[] = [
	{
		name: "opencode-service",
		// Its program is first, with or without quotes: a prompt that mentions the service is not the service.
		source: String.raw`^(?:"(?:[^"]*[\\/])?|[^"\s]*[\\/])?(?:node(?:\.exe)?"?\s+(?:(?:"[^"]*"|\S+)\s+)?(?:"(?:[^"]*[\\/])?|[^"\s]*[\\/])?)?opencode(?:\.[a-z0-9]+)?["\x27]?\s+(?:"serve"|serve)(?:\s|$).*(?:"--service"|--service)(?:\s|$)`,
	},
];
const SHARED_SERVICE_RES = SHARED_SERVICE_RULES.map((rule) => ({ name: rule.name, re: new RegExp(rule.source, "i") }));

export function sharedServiceName(commandLine: string): string | null {
	for (const rule of SHARED_SERVICE_RES) if (rule.re.test(commandLine)) return rule.name;
	return null;
}

/** `x lsp`, `x --stdio` or a program called like `lua-language-server`: each talks only to whoever opened it. */
const LANGUAGE_SERVER_RE = /(?:^|[\s"])(?:(?:--)?lsp|--stdio|(?:[^\s"]*[\\/])?[\w.-]*(?:language-server|langserver)(?:\.\w+)?)(?=$|[\s"])/i;
/** An MCP server, by its own command line: `engram mcp`, `x serve --mcp`, `mcp-server.js`. `build.js --mcp` is work. */
const MCP_SERVER_RE = /\s(?:serve|server|start)\s(?:.*\s)?--mcp(?:\s|$)|(?:^|[\s"'\\/])mcp(?:-server)?(?:\.[cm]?js|\.exe)?(?:\s|$)|modelcontextprotocol/i;

/** The window that Windows gives to every console program, also to a hidden one. */
const CONSOLE_HOST_RE = /^"?(?:[^"]*[\\/])?conhost\.exe"?(?:\s|$)/i;
/** `opencode run`, as its launchers start one another: from the run down it is the agent itself, not a tool of it. */
const OPENCODE_RUN_RE = /^(?:"(?:[^"]*[\\/])?|[^"\s]*[\\/])?(?:node(?:\.exe)?"?\s+(?:"(?:[^"]*[\\/])?|[^"\s]*[\\/])?)?opencode(?:\.[a-z]+)?"?\s+(?:.*\s)?run(?:\s|$)/i;

export type RunProcessKind = "shared" | "server" | "work";

/** What a live process is, from its own command line. `shared` services are never ended; `server` ones are not work at hand. */
export function runProcessKind(commandLine: string, belowLauncher = false): RunProcessKind {
	if (sharedServiceName(commandLine)) return "shared";
	if (CONSOLE_HOST_RE.test(commandLine) || LANGUAGE_SERVER_RE.test(commandLine) || MCP_SERVER_RE.test(commandLine)) return "server";
	return belowLauncher && OPENCODE_RUN_RE.test(commandLine) ? "server" : "work";
}

/** What the script of a stop writes once the process itself took its order to end, whatever becomes of what hangs from it. One that had ended by itself takes none. */
const STRUCK = "struck";

/** Runs the script of a stop to its end: its code, null when it could not start or took too long, and whether it reached the process. Never rejects. */
function strikeOnce(command: string, args: readonly string[], deadlineMs: number): Promise<{ readonly code: number | null; readonly struck: boolean; readonly out: string }> {
	return new Promise((done) => {
		let out = "";
		const end = (code: number | null): void => done({ code, struck: out.includes(STRUCK), out });
		try {
			const killer = spawn(command, [...args], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
			killer.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
			killer.stdout.on("error", () => undefined);
			const hung = setTimeout(() => {
				end(null);
				try {
					killer.kill();
				} catch {
					// It ends by itself: its script has a deadline too.
				}
			}, deadlineMs);
			hung.unref();
			// Also the one that says that it could not be ended: with nobody listening it would end PODA.
			killer.on("error", () => end(null));
			killer.once("close", (code) => {
				clearTimeout(hung);
				end(code);
			});
		} catch {
			end(null);
		}
	});
}

const isOver = (outcome: string): boolean => outcome === "ended" || outcome === "gone";

/**
 * Resolves true when the process, and the tree under it on Windows, was reached or was already gone. Never rejects. On Windows the root may
 * have ended and its descendants not: that is false, and it never falls back to a `taskkill /T` that checks nothing.
 */
export async function killProcessTreeAsync(pid: number | undefined): Promise<boolean> {
	if (!pid) return true;
	return isOver(process.platform === "win32" ? await strikeOnWindows(pid, null) : strikeOnUnix(pid));
}

/** `gone`: it had ended by itself before the signal. `kill` only for the tests. */
export function strikeOnUnix(pid: number, kill: (pid: number, signal: "SIGKILL" | 0) => unknown = (target, signal) => process.kill(target, signal)): "ended" | "gone" | "unconfirmed" {
	// The main process is checked just before: only one already absent at the start is `gone`.
	let wasGone = false;
	try {
		kill(pid, 0);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ESRCH") wasGone = true;
		// Any other error leaves it unknown whether it exists or ended.
		else return "unconfirmed";
	}
	let reached = false;
	for (const target of [-pid, pid]) {
		try {
			kill(target, "SIGKILL");
			reached = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (target === pid) {
				// An error other than ESRCH cannot confirm the main process was reached or ended.
				if (code !== "ESRCH") return "unconfirmed";
				if (wasGone) return "gone";
				// It existed at the start and vanished while stopping its group: the stop reached it.
				return reached ? "ended" : "unconfirmed";
			}
		}
	}
	if (reached) return wasGone ? "gone" : "ended";
	return wasGone ? "gone" : "unconfirmed";
}

/** What the system says of a pid. `unknown`: it could not be asked, which is never the same as `gone`. */
export type PodaProcessState = { readonly state: "running"; readonly startedAt: ProcessStart } | { readonly state: "gone" } | { readonly state: "unknown" };

/** False only when the system says that there is no such process: an error of any other kind says nothing. */
export function mayExist(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/** Whether a process is there and since when. Tests give their own `ask`. Never rejects. */
export async function probeProcess(pid: number, ask: (pid: number) => Promise<ProcessStart | null> = askStartTime): Promise<PodaProcessState> {
	if (!Number.isInteger(pid) || pid <= 0 || !mayExist(pid)) return { state: "gone" };
	const startedAt = await ask(pid).catch(() => null);
	if (startedAt !== null) return { state: "running", startedAt };
	// It may have ended while it was asked about.
	return mayExist(pid) ? { state: "unknown" } : { state: "gone" };
}

/**
 * When a process began, or null when it does not exist; it rejects when that could not be known. A pid alone is not
 * an identity: the system hands it out again. Comparing this with when the run began tells the process of the agent from a stranger
 * that got the same number.
 */
export async function processStartTime(pid: number): Promise<ProcessStart | null> {
	const found = await probeProcess(pid);
	if (found.state === "unknown") throw new Error(`No pude saber si el proceso ${pid} existe.`);
	return found.state === "running" ? found.startedAt : null;
}

/** A process that may be of a tree that was ended, with the moment when it began. */
interface Suspect {
	readonly pid: number;
	readonly startedAt: number;
}

/** What a stop could not settle. `window`: it had no time to look for what was born, of a parent that nobody saw, between those two moments. */
interface Doubt {
	readonly suspects: readonly Suspect[];
	readonly window?: { readonly from: number; readonly to: number };
}

/**
 * On Windows one command does it all: it opens the process, compares when it began and ends it while it still holds it open. The system
 * does not give the number to another process in the meantime, so what is ended is what was checked. `began` null: a child of this process
 * that has not ended yet. One created after this was asked is another one, that got its number while the command started. With `parent`, so
 * is one that was not started by it.
 *
 * Then what hangs from it, from the top down. `taskkill /T` lists the tree only once, and what one of its processes starts in the meantime
 * stays at work; here the system is asked again until it shows nothing new. A process is of the tree when its parent is of the tree and
 * older, compared by its full creation time; an orphan whose parent number was reused is never followed. Shared services and what hangs
 * from them are never added. The tree is seen and held open before anything of it is ended: when a Node process ends, Windows ends its
 * direct children with it, and what those had started would hang from a number that nobody saw. The root is ended first, and also when the
 * list of processes cannot be read; then the result is unconfirmed.
 * While a process is held open its number is not given again. One that ended before it could be held proves nothing of what says to hang
 * from it later: that is left alone, and the result is unconfirmed too. `struck`: the process itself was ended, but it could not be
 * confirmed that all that hangs from it was. `gone`: nothing is left, but it had ended by itself and not by this stop. `lookMs`: for how long the tree is looked at; on a slow machine it may end with no look done,
 * and what is held is ended all the same.
 *
 * Reading the list takes from a tenth of a second to several. What starts meanwhile is looked for again by number, which takes a moment, and
 * only then is anything ended. In the instant that is left a process of the tree may start another and be ended with its parent before anyone
 * saw it: npm does that as it begins. The one that it started is of the tree and nothing links them. So what was born from the last look
 * before the first end until the last end, of a parent that nobody saw and is not there, is not ended, because it may be a stranger's; but the
 * stop is not confirmed, and `onDoubt` says which ones they are: when they and what they started are gone, so is the doubt. What was born
 * before that of a parent that ended by itself is not looked for, as it is not when it was born before the stop.
 */
async function strikeOnWindows(pid: number, began: number | null, parent: number | null = null, lookMs = LOOK_MS, onDoubt?: (doubt: Doubt) => void): Promise<"ended" | "gone" | "stranger" | "struck" | "unconfirmed"> {
	const shared = SHARED_SERVICE_RULES.map((rule) => `'${rule.source.replace(/'/g, "''")}'`).join(",");
	const script = `$ErrorActionPreference='Stop'
$shared=@(${shared})
function End-Root { try { $root.Kill(); [Console]::Out.Write('${STRUCK}'); [Console]::Out.Flush() } catch {}; try { [void]$root.WaitForExit(1000) } catch {} }
function Is-Shared([string]$cl) { if (-not $cl) { return $false }; foreach ($r in $shared) { if ($cl -match $r) { return $true } }; return $false }
try { $root=[Diagnostics.Process]::GetProcessById(${pid}) } catch { if ($_.Exception.GetBaseException() -is [ArgumentException]) { exit 3 }; exit 4 }
try { $h=$root.Handle; $t=($root.StartTime.ToUniversalTime()-(New-Object DateTime 1970,1,1,0,0,0,([DateTimeKind]::Utc))).TotalMilliseconds } catch { exit 4 }
if (${began === null ? `$t -gt ${Date.now() + CLOCK_SKEW_MS}` : `[Math]::Abs($t-(${began})) -gt ${SAME_START_MS}`}) { exit 5 }
if ($root.HasExited) { exit 3 }
$rootCl=''; $rootBy=-1
try { foreach ($o in (New-Object Management.ManagementObjectSearcher "SELECT CommandLine,ParentProcessId FROM Win32_Process WHERE ProcessId=${pid}").Get()) { $rootCl=[string]$o.CommandLine; $rootBy=[int]$o.ParentProcessId } } catch { exit 6 }
if ($rootBy -lt 0) { if ($root.HasExited) { exit 3 }; exit 6 }
if (${parent === null ? "" : `$rootBy -ne ${parent} -or `}(Is-Shared $rootCl)) { exit 5 }
$ErrorActionPreference='Continue'
$born=@{ ${pid}=$root.StartTime.ToUniversalTime().Ticks }; $order=New-Object Collections.ArrayList; [void]$order.Add(${pid}); $gone=@{}; $held=@{ ${pid}=$root }
$lost=@{}; $doubt=@{}; $seen=@{}; $from=[DateTime]::UtcNow.Ticks; $to=$from; $struckAny=$false
function Read-Rows([string]$where) {
  foreach ($o in (New-Object Management.ManagementObjectSearcher ('SELECT ProcessId,ParentProcessId,CreationDate,CommandLine,Name FROM Win32_Process'+$where)).Get()) {
    $asked[[int]$o.ProcessId]=1
    if (-not $o.CreationDate) { $missed[[int]$o.ProcessId]=1; continue }
    $d=[Management.ManagementDateTimeConverter]::ToDateTime([string]$o.CreationDate).ToUniversalTime()
    $all[[int]$o.ProcessId]=@([int]$o.ParentProcessId,$d.Ticks,[string]$o.CommandLine,[string]$o.Name)
  }
}
function To-Ms([long]$ticks) { [long](($ticks - 621355968000000000)/10000) }
function Add-Doubt([int]$id,[long]$at) { $seen[$id]=$at; $doubt[$id]=To-Ms $at }
function Say-Doubt { foreach ($id in $doubt.Keys) { [Console]::Out.Write(' '+$id+':'+$doubt[$id]) } }
function Leave-Rest {
  foreach ($id in $order) { if ($held.ContainsKey($id) -and -not $gone.ContainsKey($id)) { try { $held[$id].Kill() } catch {}; $to=[DateTime]::UtcNow.Ticks } }
  if (-not $struckAny) { exit 6 }
  foreach ($id in $order) { if (-not $gone.ContainsKey($id)) { Add-Doubt $id $born[$id] } }
  foreach ($id in @($seen.Keys)) { Add-Doubt $id $seen[$id] }
  Say-Doubt; [Console]::Out.Write(' w'+(To-Ms $from)+':'+(To-Ms $to)); exit 7
}
function Find-Tree {
  do {
    $more=$false
    foreach ($id in @($all.Keys)) {
      if ($id -eq $PID -or $born.ContainsKey($id)) { continue }
      $row=$all[$id]; $by=[int]$row[0]; $at=[long]$row[1]; $cl=[string]$row[2]
      if (-not $born.ContainsKey($by)) { continue }
      $pAt=[long]$born[$by]
      if ($at -lt ($pAt - ${SAME_TICKS})) { continue }
      if (Is-Shared $cl) { continue }
      if ($lost.ContainsKey($by)) { Add-Doubt $id $at; continue }
      if ($all.ContainsKey($by) -and [Math]::Abs([long]$all[$by][1] - $pAt) -gt ${SAME_TICKS}) { continue }
      if (-not $cl -and [string]$row[3] -match '^(opencode|node)(\.exe)?$') { Add-Doubt $id $at; continue }
      $born[$id]=$at; [void]$order.Add($id); $more=$true
    }
  } while ($more)
  foreach ($id in $order) {
    if ($gone.ContainsKey($id) -or $held.ContainsKey($id)) { continue }
    try { $one=[Diagnostics.Process]::GetProcessById($id) } catch { if ($_.Exception.GetBaseException() -is [ArgumentException]) { $gone[$id]=1; $lost[$id]=1 }; continue }
    try { $h=$one.Handle; $same=[Math]::Abs($one.StartTime.ToUniversalTime().Ticks - [long]$born[$id]) -le ${SAME_TICKS} } catch { try { if ($one.HasExited) { $gone[$id]=1; $lost[$id]=1 } } catch {}; continue }
    if (-not $same) { $gone[$id]=1; $lost[$id]=1; continue }
    $held[$id]=$one
  }
}
function Find-Suspects {
  foreach ($id in @($all.Keys)) {
    if ($id -eq $PID -or $born.ContainsKey($id)) { continue }
    $row=$all[$id]; $by=[int]$row[0]; $at=[long]$row[1]
    if ($born.ContainsKey($by) -or (Is-Shared ([string]$row[2]))) { continue }
    if ($asked.ContainsKey($by) -and -not $missed.ContainsKey($by) -and -not ($all.ContainsKey($by) -and [long]$all[$by][1] -gt $at)) { continue }
    if ($at -ge ($from - ${CLOCK_STEP_TICKS}) -and $at -le ($to + ${CLOCK_STEP_TICKS})) { Add-Doubt $id $at }
  }
  do {
    $more=$false
    foreach ($id in @($all.Keys)) {
      if ($id -eq $PID -or $born.ContainsKey($id) -or $doubt.ContainsKey($id)) { continue }
      $row=$all[$id]; $by=[int]$row[0]; $at=[long]$row[1]
      if (-not $seen.ContainsKey($by) -or $at -lt ([long]$seen[$by] - ${SAME_TICKS}) -or (Is-Shared ([string]$row[2]))) { continue }
      if ($all.ContainsKey($by) -and [long]$all[$by][1] -gt ([long]$seen[$by] + ${SAME_TICKS}) -and [long]$all[$by][1] -le $at) { continue }
      Add-Doubt $id $at; $more=$true
    }
  } while ($more)
}
$until=[DateTime]::UtcNow.AddMilliseconds(${lookMs}); $quiet=0
while ([DateTime]::UtcNow -lt $until) {
  $all=@{}; $asked=@{}; $missed=@{}; $doubt=@{}
  try { Read-Rows '' } catch { if (-not $gone.ContainsKey(${pid})) { End-Root }; Leave-Rest }
  Find-Tree
  for ($n=0; $n -lt 8; $n++) {
    if (-not $struckAny) { $from=[DateTime]::UtcNow.Ticks }
    $new=@(foreach ($one in [Diagnostics.Process]::GetProcesses()) { if (-not $asked.ContainsKey($one.Id)) { $one.Id } })
    if ($new.Count -eq 0) { break }
    try { Read-Rows (' WHERE ProcessId='+($new -join ' OR ProcessId=')) } catch {}
    foreach ($id in $new) { if (-not $asked.ContainsKey($id)) { $asked[$id]=1; $missed[$id]=1 } }
    Find-Tree
  }
  $work=0
  foreach ($id in $order) {
    if ($gone.ContainsKey($id)) { continue }
    $work++
    if (-not $held.ContainsKey($id)) { continue }
    if ($id -eq ${pid}) { End-Root }
    try { $held[$id].Kill() } catch {}
    try { if ($held[$id].WaitForExit(1000)) { $gone[$id]=1 } } catch {}
  }
  if ($work -gt 0) { $to=[DateTime]::UtcNow.Ticks; $struckAny=$true; continue }
  Find-Suspects
  if ($doubt.Count -eq 0) { exit 0 }
  $quiet++
  if ($quiet -ge 3) { Say-Doubt; exit 7 }
  Start-Sleep -Milliseconds 200
}
if (-not $gone.ContainsKey(${pid})) { End-Root }
Leave-Rest`;
	const strike = () => strikeOnce(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], STRIKE_DEADLINE_MS);
	let { code, struck, out } = await strike();
	// A code that is not of the script: PowerShell did not get to run it. Asked again it checks the same process, so nothing else is at risk.
	// If it did reach the process, asking again would only find it gone, and pass for a stop of all that hung from it.
	if (code !== null && !struck && ![0, 3, 4, 5, 6, 7].includes(code)) ({ code, struck, out } = await strike());
	if (code === 7) {
		const suspects = [...out.matchAll(/ (\d+):(\d+)/g)].map((one) => ({ pid: Number(one[1]), startedAt: Number(one[2]) }));
		const window = / w(\d+):(\d+)/.exec(out);
		// With nothing to look for later the doubt has no way to end: it stays.
		if (suspects.length > 0 || window) onDoubt?.({ suspects, ...(window ? { window: { from: Number(window[1]), to: Number(window[2]) } } : {}) });
	}
	// 3: it was already gone. 5: the number is another process's now, or it is a shared service, which is left alone.
	return code === 0 && struck ? "ended" : code === 0 || code === 3 ? "gone" : code === 5 ? "stranger" : struck ? "struck" : "unconfirmed";
}

/**
 * Ends the process of a run, but only the very one that was recorded: the same number, created at the same moment. Without that moment
 * nothing is ended. Returns false when it could not be confirmed: a process that could not be asked about, a stranger with its number, or
 * one that nobody can tell from a stranger.
 */
export const killRecordedProcess = async (pid: number, began: ProcessStart | null): Promise<boolean> => isOver(await strikeRecordedProcess(pid, began));

/** Like `killRecordedProcess`, and tells apart the one that was not reached, the one that had ended by itself and the one ended without its children being confirmed. */
export async function strikeRecordedProcess(pid: number, began: ProcessStart | null, lookMs?: number): Promise<"ended" | "gone" | "struck" | "unconfirmed"> {
	if (!Number.isInteger(pid) || pid <= 0 || !mayExist(pid)) return "gone";
	if (began === null) return "unconfirmed";
	if (process.platform === "win32") {
		if (typeof began !== "number" || !Number.isFinite(began)) return "unconfirmed";
		const struck = await strikeOnWindows(pid, began, null, lookMs);
		return struck === "stranger" ? "unconfirmed" : struck;
	}
	const found = await probeProcess(pid);
	if (found.state !== "running") return found.state === "gone" ? "gone" : "unconfirmed";
	return sameStart(found.startedAt, began) === true ? strikeOnUnix(pid) : "unconfirmed";
}

/**
 * Asks a recorded process of Windows to close its window, and forces nothing. It is compared while it is held open, so the request never goes
 * to another one that got its number. False when it has no window, when it is another process or when that could not be known.
 */
export async function askRecordedProcessToClose(pid: number, began: ProcessStart | null): Promise<boolean> {
	if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0 || typeof began !== "number" || !Number.isFinite(began)) return false;
	const script = `$ErrorActionPreference='Stop'
try {
  $p=[Diagnostics.Process]::GetProcessById(${pid}); $h=$p.Handle
  $t=($p.StartTime.ToUniversalTime()-(New-Object DateTime 1970,1,1,0,0,0,([DateTimeKind]::Utc))).TotalMilliseconds
  if ([Math]::Abs($t-(${began})) -gt ${SAME_START_MS} -or $p.HasExited) { exit 5 }
  if ($p.CloseMainWindow()) { [Console]::Out.Write('${STRUCK}'); exit 0 }
} catch { exit 4 }
exit 6`;
	const { code, struck } = await strikeOnce(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], STRIKE_DEADLINE_MS);
	return code === 0 && struck;
}

export interface RunDescendant {
	readonly pid: number;
	readonly ppid: number;
	/** Full creation time, UTC: `yyyyMMddHHmmss.ffffff`. */
	readonly startedAt: string;
	readonly commandLine: string;
	readonly kind: RunProcessKind;
}

export type RunDescendants = { readonly ok: true; readonly descendants: readonly RunDescendant[] } | { readonly ok: false };

export interface ProcessRow {
	readonly pid: number;
	readonly ppid: number;
	/** Full creation time, UTC: `yyyyMMddHHmmss.ffffff`. */
	readonly created: string;
	readonly commandLine: string;
}

export type ProcessRows = { readonly ok: true; readonly rows: readonly ProcessRow[] } | { readonly ok: false };

function execText(command: string, args: readonly string[], timeout: number, env?: NodeJS.ProcessEnv): Promise<string | null> {
	return new Promise((done) => {
		try {
			execFile(command, [...args], { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...(env ? { env } : {}) }, (err, stdout) => done(err ? null : String(stdout)));
		} catch {
			done(null);
		}
	});
}

function fixedUtc(ms: number): string {
	const at = new Date(ms);
	const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
	return `${pad(at.getUTCFullYear(), 4)}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}.${pad(at.getUTCMilliseconds(), 3)}000`;
}

function createdMs(created: string): number {
	const match = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{1,6})$/.exec(created);
	if (!match) return Number.NaN;
	return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]), Number(match[7].padEnd(3, "0").slice(0, 3)));
}

/** Every process with its parent, full creation time and command line; `ok: false` when it could not be read. */
export async function readProcessRows(): Promise<ProcessRows> {
	try {
		if (process.platform === "win32") {
			const script = `$ErrorActionPreference='Stop'; $items=@(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; created=if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmss.ffffff',[Globalization.CultureInfo]::InvariantCulture)}else{''}; cmd=[string]$_.CommandLine } }); ConvertTo-Json -InputObject $items -Depth 3 -Compress | ${ASCII_JSON}`;
			const out = await execText(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], 15_000);
			if (out === null) return { ok: false };
			const parsed: unknown = JSON.parse(out.trim() || "[]");
			if (!Array.isArray(parsed)) return { ok: false };
			const rows: ProcessRow[] = [];
			for (const raw of parsed) {
				if (!raw || typeof raw !== "object") return { ok: false };
				const row = raw as Record<string, unknown>;
				if (typeof row.pid !== "number" || typeof row.ppid !== "number" || typeof row.created !== "string") return { ok: false };
				rows.push({ pid: row.pid, ppid: row.ppid, created: row.created, commandLine: typeof row.cmd === "string" ? row.cmd : "" });
			}
			return { ok: true, rows };
		}
		const out = await execText("ps", ["-eo", "pid=,ppid=,lstart=,args="], 8_000, { ...process.env, LC_ALL: "C" });
		if (out === null) return { ok: false };
		const rows: ProcessRow[] = [];
		for (const line of out.split(/\r?\n/)) {
			const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/.exec(line);
			if (!match) continue;
			const at = Date.parse(match[3]!);
			if (!Number.isFinite(at)) continue;
			rows.push({ pid: Number(match[1]), ppid: Number(match[2]), created: fixedUtc(at), commandLine: match[4] ?? "" });
		}
		return { ok: true, rows };
	} catch {
		return { ok: false };
	}
}

/**
 * The live descendants of a run, read once from the system. A process is of the tree only when its parent is of the tree and older,
 * with full creation times; a shared service is reported but never traversed. `ok: false` when the system could not be read.
 */
export async function probeRunDescendants(
	rootPid: number,
	rootStartedAt: ProcessStart | null,
	read: () => Promise<ProcessRows> = readProcessRows,
): Promise<RunDescendants> {
	if (!Number.isInteger(rootPid) || rootPid <= 0) return { ok: true, descendants: [] };
	let snapshot: ProcessRows;
	try {
		snapshot = await read();
	} catch {
		return { ok: false };
	}
	if (!snapshot.ok) return { ok: false };
	const byPid = new Map(snapshot.rows.map((row) => [row.pid, row]));
	const root = byPid.get(rootPid);
	if (!root) return { ok: true, descendants: [] };
	if (typeof rootStartedAt === "number" && Number.isFinite(rootStartedAt)) {
		const at = createdMs(root.created);
		if (!Number.isFinite(at) || Math.abs(at - rootStartedAt) > SAME_START_MS) return { ok: true, descendants: [] };
	}
	const children = new Map<number, ProcessRow[]>();
	for (const row of snapshot.rows) {
		if (row.pid === row.ppid || !row.created) continue;
		const list = children.get(row.ppid) ?? [];
		list.push(row);
		children.set(row.ppid, list);
	}
	const seen = new Set<number>([rootPid]);
	const launchers = new Set<number>([rootPid]);
	const born = new Map<number, string>([[rootPid, root.created]]);
	const queue: number[] = [rootPid];
	const out: RunDescendant[] = [];
	while (queue.length > 0) {
		const parent = queue.shift()!;
		const parentBorn = born.get(parent)!;
		for (const row of children.get(parent) ?? []) {
			if (seen.has(row.pid) || row.pid === process.pid) continue;
			if (row.created < parentBorn) continue;
			seen.add(row.pid);
			const kind = runProcessKind(row.commandLine, launchers.has(parent));
			if (launchers.has(parent) && OPENCODE_RUN_RE.test(row.commandLine)) launchers.add(row.pid);
			out.push({ pid: row.pid, ppid: row.ppid, startedAt: row.created, commandLine: row.commandLine, kind });
			if (kind === "shared") continue;
			born.set(row.pid, row.created);
			queue.push(row.pid);
		}
	}
	return { ok: true, descendants: out };
}

/** The stops that have not finished, by child. */
const striking = new WeakMap<object, Promise<boolean>>();
/** Children that ended without it being known whether what they started did. */
const unconfirmed = new WeakSet<object>();
/** Of those, the ones where all that is in doubt is whether some processes were of them, and when the system was last asked. */
const doubts = new WeakMap<object, Doubt & { readonly at: number }>();
/** While all in doubt seem to be there, the whole list is asked for only this often: one of their numbers may be another's by now. */
const DOUBT_LOOK_MS = 15_000;

/** The ones in doubt that are still there, and what they started: that a doubtful one ended says nothing of its children. */
export function suspectsLeft({ suspects, window }: Doubt, rows: readonly ProcessRow[]): Suspect[] {
	const now = rows.map((row) => ({ ...row, at: createdMs(row.created) }));
	const known = [...suspects];
	if (window) {
		const step = CLOCK_STEP_TICKS / 10_000;
		for (const row of now) {
			if (row.pid === process.pid || !(row.at >= window.from - step && row.at <= window.to + step)) continue;
			if (!now.some((parent) => parent.pid === row.ppid && parent.at <= row.at)) known.push({ pid: row.pid, startedAt: row.at });
		}
	}
	for (let n = 0; n < known.length; n++) {
		const one = known[n]!;
		const holder = now.find((row) => row.pid === one.pid);
		// Its number is another's: what was born later is of that one.
		const until = holder && sameStart(holder.at, one.startedAt) === false ? holder.at : Infinity;
		for (const row of now) {
			if (row.ppid !== one.pid || row.pid === process.pid || !(row.at >= one.startedAt - SAME_START_MS) || row.at >= until) continue;
			if (sharedServiceName(row.commandLine) || known.some((other) => other.pid === row.pid && other.startedAt === row.at)) continue;
			known.push({ pid: row.pid, startedAt: row.at });
		}
	}
	return known.filter((one) => now.some((row) => row.pid === one.pid && sameStart(row.at, one.startedAt) !== false && !sharedServiceName(row.commandLine)));
}

/** Whether all that was in doubt is gone, and the doubt with it. */
async function doubtIsOver(child: object): Promise<boolean> {
	const doubt = doubts.get(child);
	if (!doubt) return false;
	if (!doubt.window && doubt.suspects.every((one) => mayExist(one.pid)) && Date.now() - doubt.at < DOUBT_LOOK_MS) return false;
	const found = await readProcessRows();
	if (!found.ok) return false;
	const suspects = suspectsLeft(doubt, found.rows);
	if (suspects.length > 0) {
		doubts.set(child, { suspects, at: Date.now() });
		return false;
	}
	doubts.delete(child);
	unconfirmed.delete(child);
	return true;
}

/**
 * Ends a child of this process and what hangs from it. Once it ended nothing is sent: the system may have given its number to another.
 * While it has not, the number is its own; with the moment it began, that is checked again as it is ended. Asked again while it is at it,
 * it gives the same answer: that the child is gone does not say yet that what it started is. Asked later, it looks again at what was left in
 * doubt. Never rejects.
 */
export function killChildTreeAsync(child: (Pick<ChildProcess, "pid" | "exitCode" | "signalCode"> & { kill?: ChildProcess["kill"] }) | null, began: ProcessStart | null = null, lookMs?: number): Promise<boolean> {
	if (!child?.pid) return Promise.resolve(true);
	const going = striking.get(child);
	if (going) return going;
	const alive = (): boolean => child.exitCode === null && child.signalCode === null;
	// Node may take a moment to say that a child ended: until then it looks alive, and it was reached already.
	if (doubts.has(child)) return alive() ? Promise.resolve(false) : doubtIsOver(child);
	const failed = unconfirmed.has(child);
	if (!alive()) return Promise.resolve(!failed);
	const { pid } = child;
	const strike = (async (): Promise<boolean> => {
		if (process.platform !== "win32") return began === null ? killProcessTreeAsync(pid) : killRecordedProcess(pid, began);
		if (began !== null && typeof began !== "number") return false;
		const struck = await strikeOnWindows(pid, began, process.pid, lookMs, (doubt) => void doubts.set(child, { ...doubt, at: Date.now() }));
		// Nothing could be asked, not even about the child; but that one is ours for certain while it has not ended: Node holds it open.
		if ((struck === "unconfirmed" || struck === "struck") && alive()) child.kill?.("SIGKILL");
		// Gone after a stop that was not confirmed: that one ended it, and what hung from it is as unknown as before.
		return isOver(struck) && !(failed && struck === "gone");
	})().catch(() => false).then((ended) => {
		striking.delete(child);
		if (ended) unconfirmed.delete(child);
		else unconfirmed.add(child);
		return ended;
	});
	striking.set(child, strike);
	return strike;
}

/**
 * Whether the process of a run is no longer there: gone, or its number now belongs to one created at another moment. False when it still
 * runs or it could not be known, as when nobody recorded when it began. Ends nothing.
 */
export async function recordedProcessEnded(pid: number, began: ProcessStart | null, probe: (pid: number) => Promise<PodaProcessState> = probeProcess): Promise<boolean> {
	const found = await probe(pid);
	if (found.state !== "running") return found.state === "gone";
	return began !== null && sameStart(found.startedAt, began) === false;
}

/** Cuts a stream of text into lines, and says when a line is longer than it can be. */
export class PodaLineBuffer {
	private pending = "";
	private overflowed = false;

	public constructor(private readonly maxLine: number) {}

	/** After an overflow nothing more is kept and nothing is parsed: the stream is not what it should be. */
	public push(chunk: string): { readonly lines: string[]; readonly overflow: boolean } {
		if (this.overflowed) return { lines: [], overflow: true };
		this.pending += chunk;
		const lines: string[] = [];
		for (let at = this.pending.indexOf("\n"); at >= 0; at = this.pending.indexOf("\n")) {
			// A completed line is checked too: where the chunks end must not decide what is accepted.
			if (at > this.maxLine) return this.overflow(lines);
			lines.push(this.pending.slice(0, at));
			this.pending = this.pending.slice(at + 1);
		}
		if (this.pending.length > this.maxLine) return this.overflow(lines);
		return { lines, overflow: false };
	}

	private overflow(lines: string[]): { readonly lines: string[]; readonly overflow: boolean } {
		this.overflowed = true;
		this.pending = "";
		return { lines, overflow: true };
	}

	/** What is left when the stream ends without a final newline. Empty after an overflow. */
	public rest(): string {
		return this.pending;
	}
}
