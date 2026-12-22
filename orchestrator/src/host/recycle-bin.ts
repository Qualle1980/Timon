/**
 * Moves paths into the operating system's trash, never deleting them for good
 * (the General's `path_delete`, `../general-path-delete.ts`).
 *
 * Windows: the shell's Recycle Bin through .NET (`Microsoft.VisualBasic.FileIO`), run by a
 * hidden PowerShell that gets its work in an environment variable: a path is never pasted into
 * the command text. With its dialogs silenced the shell destroys what it cannot recycle, without
 * a word. Three things stand against that:
 *  - the settings: an item the bin cannot take (bigger than its capacity, a path past MAX_PATH,
 *    a drive whose bin is off or that is not a fixed disk, a policy that skips the bin) is
 *    refused from the drive's own settings, before a card and again right before the move. The
 *    cap used is a quarter of the bin's capacity, so a bin that is already full never decides.
 *  - the proof: settings do not tell whether this account has a bin on the drive at all. A
 *    volume whose root it may not write to has none, and the shell then deletes for good (seen
 *    live: hundreds of entries in four evenings). So before anything moves, an empty file of
 *    Timon's own is made next to the item, sent to the bin and looked for there. No record:
 *    nothing is moved. A bin folder that exists is no proof and is never taken for one.
 *  - the check after each move: the path must be gone AND the bin must hold a record of it (the
 *    `$I` file the shell writes next to the recycled item, with the item itself beside it). A
 *    path that vanished without a record is reported as lost, never as a success, and nothing
 *    more is moved on that drive.
 *
 * Linux: `gio trash`, which fails rather than deleting where it cannot trash. macOS: the Finder.
 * Neither was run on this change (no such machine); both are checked afterwards by the path
 * being gone, and report "unsupported" where their tool is missing.
 */
import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';

/** One path to move, with what the caller measured of it. */
export type TrashItem = {
  /** Absolute, resolved real path. */
  path: string;
  kind: 'file' | 'directory';
  /** Total size of the item in bytes (a directory: everything inside it). */
  bytes: number;
  /** The longest path inside the item, in characters. */
  longestPath: number;
};

export type TrashOutcome = {
  path: string;
  ok: boolean;
  error?: string;
  /** The path is gone and the trash holds no record of it: it may have been deleted for good. */
  lost?: true;
  /** Refused because the Recycle Bin of its drive cannot be relied on (none, switched off, a test file not taken). */
  noBin?: true;
  /** Not tried: an earlier item of this call was lost on the same drive. */
  stopped?: true;
  /** It was no longer there when its turn came: nothing was moved. */
  missing?: true;
};

/** Injected by the tests; the daemon passes `moveToTrash`. */
export type TrashFn = (items: TrashItem[]) => Promise<TrashOutcome[]>;

/** The longest path the shell recycles reliably: past it, Windows deletes instead. */
export const WINDOWS_RECYCLE_MAX_PATH = 240;

/** How long one move may take before it is given up (the state is then re-read, never assumed). */
const TRASH_TIMEOUT_MS = 120_000;
const PREFLIGHT_TIMEOUT_MS = 30_000;

/** Whether this machine can move a path to its trash, and why not. */
export function trashSupport(platform: NodeJS.Platform = process.platform): { supported: boolean; reason?: string } {
  if (platform === 'win32' || platform === 'linux' || platform === 'darwin') return { supported: true };
  return { supported: false, reason: `moving a path to the trash is not supported on ${platform}` };
}

/**
 * The PowerShell that checks (`TIMON_TRASH_MODE=check`) or moves (`run`) the items of
 * `TIMON_TRASH_ITEMS` (JSON). It answers one base64 line of UTF-8 JSON: an array of
 * `{ path, ok, error, lost, noBin, stopped, missing }`. Exported for the tests, which read it,
 * never run it on another OS.
 */
export const WINDOWS_TRASH_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName Microsoft.VisualBasic
$mode = $env:TIMON_TRASH_MODE
# Assign first, then wrap: piping the parsed array into @() leaves it ONE object on Windows PowerShell 5.1.
$parsed = ConvertFrom-Json $env:TIMON_TRASH_ITEMS
$items = @($parsed)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$results = New-Object System.Collections.ArrayList

function Get-PolicyValue($hive, $name) {
  try { return (Get-ItemProperty -LiteralPath ($hive + ':\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer') -Name $name -ErrorAction Stop).$name } catch { return $null }
}

# The folder in which the shell keeps what this account recycled on the drive of the path.
function Get-BinDir($path) {
  return (Join-Path ([IO.Path]::GetPathRoot($path)) ('$Recycle.Bin\\' + $sid))
}

# The name of the record the bin holds of the path deleted after $since (the $I file the shell
# writes next to the recycled item), or $null when it holds none. A record whose item does not
# lie beside it (the $R twin) proves nothing and does not count.
function Find-BinRecord($path, $since) {
  $dir = Get-BinDir $path
  if (-not (Test-Path -LiteralPath $dir)) { return $null }
  foreach ($f in Get-ChildItem -LiteralPath $dir -Force -Filter '$I*' -ErrorAction SilentlyContinue) {
    if ($f.LastWriteTime -lt $since) { continue }
    try {
      $b = [IO.File]::ReadAllBytes($f.FullName)
      $ver = [BitConverter]::ToInt64($b, 0)
      if ($ver -eq 2) { $text = [Text.Encoding]::Unicode.GetString($b, 28, [BitConverter]::ToInt32($b, 24) * 2) }
      else { $text = [Text.Encoding]::Unicode.GetString($b, 24, $b.Length - 24) }
      if ($text.TrimEnd([char]0) -ieq $path -and (Test-Path -LiteralPath (Join-Path $dir ('$R' + $f.Name.Substring(2))))) { return $f.Name }
    } catch { }
  }
  return $null
}

# Takes away what a test of the bin left behind: the test file itself when the shell did not take
# it, or its pair in the bin (the $I record and the $R file beside it). The only place of this
# script that deletes for good, and only an empty file whose name this very run made up.
function Remove-BinProbe($probe, $record) {
  try {
    if (-not $record) {
      $own = New-Object IO.FileInfo -ArgumentList $probe
      if ($own.Exists -and $own.Length -eq 0) { [IO.File]::Delete($own.FullName) }
      return
    }
    $dir = Get-BinDir $probe
    $kept = New-Object IO.FileInfo -ArgumentList (Join-Path $dir ('$R' + $record.Substring(2)))
    if (-not $kept.Exists -or $kept.Length -ne 0) { return }
    [IO.File]::Delete($kept.FullName)
    [IO.File]::Delete((Join-Path $dir $record))
  } catch { }
}

# What the test of each folder told: $null when the bin took a test file from it, else why not.
$binProof = @{}

# Proves that the Recycle Bin takes a file from this very folder: an empty file made here is sent
# to the bin and its record is looked for. A bin folder that exists proves nothing, and on a drive
# where this account has no bin the shell deletes for good without a word: only this test tells.
function Test-BinWorks($dir) {
  $key = $dir.ToLowerInvariant()
  if ($binProof.ContainsKey($key)) { return $binProof[$key] }
  $why = $null
  $probe = Join-Path $dir ('timon-bin-probe-' + [guid]::NewGuid().ToString('N') + '.tmp')
  try { ([IO.File]::Open($probe, [IO.FileMode]::CreateNew)).Dispose() }
  catch { $why = 'the Recycle Bin of this drive could not be tested: no test file could be created next to the item' }
  if (-not $why) {
    $since = (Get-Date).AddSeconds(-5)
    try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($probe, 'OnlyErrorDialogs', 'SendToRecycleBin') } catch { }
    if (Test-Path -LiteralPath $probe) {
      $why = 'the Recycle Bin of this drive did not take a test file'
      Remove-BinProbe $probe $null
    } else {
      $record = Find-BinRecord $probe $since
      if ($record) { Remove-BinProbe $probe $record }
      else { $why = 'this drive has no working Recycle Bin for this account: Windows would delete for good' }
    }
  }
  $binProof[$key] = $why
  return $why
}

# Why the shell could not be trusted to recycle this item, or $null when it can. noBin marks a
# refusal that holds for the whole drive (its bin cannot be relied on), not for this item alone.
function Get-BinRefusal($it) {
  $path = [string]$it.path
  if ($path.Length -lt 4 -or $path.StartsWith('\\\\') -or $path[1] -ne ':' -or $path[2] -ne '\\') { return @{ why = 'not a local drive path'; noBin = $false } }
  $root = [IO.Path]::GetPathRoot($path)
  $drive = New-Object IO.DriveInfo($root)
  if ($drive.DriveType -ne [IO.DriveType]::Fixed) { return @{ why = 'the drive is not a fixed local disk, so it has no Recycle Bin that can be relied on'; noBin = $true } }
  if (-not $drive.IsReady) { return @{ why = 'the drive is not ready'; noBin = $true } }
  if ([int]$it.longestPath -gt ${WINDOWS_RECYCLE_MAX_PATH}) { return @{ why = 'a path inside it is too long for the Recycle Bin: Windows would delete it for good'; noBin = $false } }
  if ((Get-PolicyValue 'HKLM' 'NoRecycleFiles') -eq 1 -or (Get-PolicyValue 'HKCU' 'NoRecycleFiles') -eq 1) { return @{ why = 'a policy of this computer turns the Recycle Bin off'; noBin = $true } }
  $capacity = [double]$drive.TotalSize * 0.05
  # The bin's own settings. Which volume this is must be known: without it "delete at once" cannot
  # be ruled out, and the shell would then delete for good.
  $bb = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket'
  $letter = $root.Substring(0, 2)
  try {
    $vol = Get-CimInstance Win32_Volume -Filter ("DriveLetter='" + $letter + "'") -ErrorAction Stop
    $id = if ($vol -and $vol.DeviceID -match '(\\{[0-9A-Fa-f-]+\\})') { $Matches[1] } else { $null }
  } catch { $id = $null }
  if (-not $id) { return @{ why = 'the volume of this drive could not be identified, so its Recycle Bin settings cannot be checked'; noBin = $true } }
  # A global "delete at once" setting, where one exists.
  foreach ($k in @($bb, ($bb + '\\Volume'))) {
    if (Test-Path -LiteralPath $k) {
      $g = Get-ItemProperty -LiteralPath $k
      if ($g.NukeOnDelete -eq 1) { return @{ why = 'the Recycle Bin is set to delete at once'; noBin = $true } }
    }
  }
  # The key of this drive is missing when its bin was never used: the defaults then stand.
  $key = $bb + '\\Volume\\' + $id
  if (Test-Path -LiteralPath $key) {
    $props = Get-ItemProperty -LiteralPath $key
    if ($props.NukeOnDelete -eq 1) { return @{ why = 'the Recycle Bin of this drive is set to delete at once'; noBin = $true } }
    if ($props.MaxCapacity -gt 0) { $capacity = [double]$props.MaxCapacity * 1MB }
  }
  $limit = [math]::Floor($capacity / 4)
  if ([double]$it.bytes -gt $limit) { return @{ why = ('too big for the Recycle Bin of this drive (' + [math]::Round([double]$it.bytes / 1MB) + ' MB, at most ' + [math]::Round($limit / 1MB) + ' MB): Windows would delete it for good'); noBin = $false } }
  # The settings allow it: now the bin itself is asked. Always before a move. Before a card only
  # where this account has no bin folder on the drive yet, so that a mere check of a healthy
  # drive leaves no trace; the move that follows a yes asks again in any case.
  if ($mode -eq 'run' -or -not (Test-Path -LiteralPath (Get-BinDir $path))) {
    $why = Test-BinWorks ([IO.Path]::GetDirectoryName($path))
    if ($why) { return @{ why = $why; noBin = $true } }
  }
  return $null
}

# Drives on which a path vanished without a record during this run: nothing more is moved there.
$lostRoots = @{}
$lostText = 'the path is gone but the Recycle Bin holds no record of it: it may have been deleted for good'

foreach ($it in $items) {
  $path = [string]$it.path
  $tried = $false
  try {
    $root = ([string][IO.Path]::GetPathRoot($path)).ToUpperInvariant()
    if ($lostRoots.ContainsKey($root)) {
      [void]$results.Add(@{ path = $path; ok = $false; stopped = $true; error = 'not moved: an earlier item on this drive vanished without a record in the Recycle Bin, so nothing more is moved there' })
      continue
    }
    $no = Get-BinRefusal $it
    if ($no) { [void]$results.Add(@{ path = $path; ok = $false; error = $no.why; noBin = $no.noBin }); continue }
    if ($mode -ne 'run') { [void]$results.Add(@{ path = $path; ok = $true }); continue }
    if (-not (Test-Path -LiteralPath $path)) { [void]$results.Add(@{ path = $path; ok = $false; missing = $true; error = 'it is no longer there: nothing was moved' }); continue }
    $since = (Get-Date).AddSeconds(-5)
    $failure = $null
    $tried = $true
    try {
      if ($it.kind -eq 'directory') {
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($path, 'OnlyErrorDialogs', 'SendToRecycleBin')
      } else {
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($path, 'OnlyErrorDialogs', 'SendToRecycleBin')
      }
    } catch { $failure = [string]$_.Exception.Message }
    # What the disk and the bin show decides, not whether the shell complained.
    if (Test-Path -LiteralPath $path) {
      $text = if ($failure) { $failure + ' (it is still there)' } else { 'the path is still there after the move' }
      [void]$results.Add(@{ path = $path; ok = $false; error = $text })
      continue
    }
    if (Find-BinRecord $path $since) { [void]$results.Add(@{ path = $path; ok = $true }); continue }
    $lostRoots[$root] = $true
    [void]$results.Add(@{ path = $path; ok = $false; lost = $true; error = $lostText })
  } catch {
    $message = [string]$_.Exception.Message
    $there = $true
    try { $there = Test-Path -LiteralPath $path } catch { }
    if ($tried -and -not $there) {
      $lostRoots[$root] = $true
      [void]$results.Add(@{ path = $path; ok = $false; lost = $true; error = $lostText })
    } else {
      $left = if ($there) { ' (it is still there)' } else { '' }
      [void]$results.Add(@{ path = $path; ok = $false; error = ($message + $left) })
    }
  }
}
$json = ConvertTo-Json -InputObject @($results) -Compress -Depth 4
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
`;

type ExecFileFn = typeof execFile;

export type TrashDeps = {
  platform?: NodeJS.Platform;
  execFile?: ExecFileFn;
  env?: NodeJS.ProcessEnv;
  /** Whether a path still exists (a link counts as existing). */
  exists?: (path: string) => boolean;
  /** How long a move may run before it is stopped; the tests shorten it. */
  timeoutMs?: number;
};

function lexists(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

function run(
  exec: ExecFileFn, file: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    exec(file, args, { env, timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      resolve({
        code: e ? (typeof e.code === 'number' ? e.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        timedOut: Boolean(e?.killed),
      });
    });
  });
}

async function windowsRun(items: TrashItem[], mode: 'check' | 'run', deps: TrashDeps): Promise<TrashOutcome[]> {
  const exec = deps.execFile ?? execFile;
  const encoded = Buffer.from(WINDOWS_TRASH_SCRIPT, 'utf16le').toString('base64');
  const env: NodeJS.ProcessEnv = {
    ...(deps.env ?? process.env),
    TIMON_TRASH_MODE: mode,
    TIMON_TRASH_ITEMS: JSON.stringify(items),
  };
  const out = await run(
    exec, 'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    env, mode === 'run' ? (deps.timeoutMs ?? TRASH_TIMEOUT_MS) : PREFLIGHT_TIMEOUT_MS,
  );
  const exists = deps.exists ?? lexists;
  const answer = parseAnswer(out.stdout);
  if (answer) return items.map((it) => answer.find((a) => a.path === it.path) ?? { path: it.path, ok: false, error: 'the Recycle Bin check gave no answer for this path' });
  // No usable answer (a timeout, a crash): the disk tells what happened, never the exit code.
  return items.map((it) => {
    if (mode === 'check') return { path: it.path, ok: false, error: 'the Recycle Bin of this drive could not be checked' };
    return exists(it.path)
      ? { path: it.path, ok: false, error: out.timedOut ? 'moving it to the Recycle Bin took too long and was stopped; it is still there' : 'moving it to the Recycle Bin failed; it is still there' }
      // Gone, and nothing confirmed that the bin took it: a loss until someone finds it there.
      : { path: it.path, ok: false, lost: true, error: 'the path is gone but its move was not confirmed: look in the Recycle Bin before trusting it' };
  });
}

function parseAnswer(stdout: string): TrashOutcome[] | null {
  const line = stdout.trim().split(/\r?\n/).pop() ?? '';
  if (!line) return null;
  try {
    const raw: unknown = JSON.parse(Buffer.from(line, 'base64').toString('utf8'));
    if (!Array.isArray(raw)) return null;
    const out: TrashOutcome[] = [];
    for (const r of raw) {
      const e = r as { path?: unknown; ok?: unknown; error?: unknown; lost?: unknown; noBin?: unknown; stopped?: unknown; missing?: unknown } | null;
      if (!e || typeof e.path !== 'string') return null;
      const ok = e.ok === true;
      out.push({
        path: e.path, ok, ...(typeof e.error === 'string' ? { error: e.error } : {}),
        // A flag beside a success would contradict it: only a refusal or a failure carries one.
        ...(!ok && e.lost === true ? { lost: true as const } : {}),
        ...(!ok && e.noBin === true ? { noBin: true as const } : {}),
        ...(!ok && e.stopped === true ? { stopped: true as const } : {}),
        ...(!ok && e.missing === true ? { missing: true as const } : {}),
      });
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Asks the machine, before a card opens, whether it can take these items into its trash
 * without deleting any of them for good. Only Windows needs the question: `gio trash` and the
 * Finder fail instead of deleting.
 */
export async function trashPreflight(items: TrashItem[], deps: TrashDeps = {}): Promise<TrashOutcome[]> {
  const platform = deps.platform ?? process.platform;
  const support = trashSupport(platform);
  if (!support.supported) return items.map((it) => ({ path: it.path, ok: false, error: support.reason }));
  if (platform !== 'win32') return items.map((it) => ({ path: it.path, ok: true }));
  return await windowsRun(items, 'check', deps);
}

/** Moves each item to the trash, one by one; the answer says per path what the disk shows after. */
export async function moveToTrash(items: TrashItem[], deps: TrashDeps = {}): Promise<TrashOutcome[]> {
  const platform = deps.platform ?? process.platform;
  const support = trashSupport(platform);
  if (!support.supported) return items.map((it) => ({ path: it.path, ok: false, error: support.reason }));
  if (platform === 'win32') return await windowsRun(items, 'run', deps);
  const exec = deps.execFile ?? execFile;
  const exists = deps.exists ?? lexists;
  const env = deps.env ?? process.env;
  const outcomes: TrashOutcome[] = [];
  for (const it of items) {
    const args = platform === 'darwin'
      ? ['osascript', ['-e', 'on run argv', '-e', 'set p to item 1 of argv', '-e', 'tell application "Finder" to delete (POSIX file p as alias)', '-e', 'end run', it.path]] as const
      : ['gio', ['trash', '--', it.path]] as const;
    const out = await run(exec, args[0], [...args[1]], env, deps.timeoutMs ?? TRASH_TIMEOUT_MS);
    // The disk decides, not the exit code: a tool that is missing leaves the path where it was.
    if (!exists(it.path)) outcomes.push({ path: it.path, ok: true });
    else outcomes.push({ path: it.path, ok: false, error: out.code === 0 ? 'it is still there after the move' : `${args[0]} could not move it to the trash${args[0] === 'gio' ? ' (is gio installed?)' : ''}` });
  }
  return outcomes;
}
