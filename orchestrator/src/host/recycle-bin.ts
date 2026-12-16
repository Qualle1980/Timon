/**
 * Moves paths into the operating system's trash, never deleting them for good
 * (the General's `path_delete`, `../general-path-delete.ts`).
 *
 * Windows: the shell's Recycle Bin through .NET (`Microsoft.VisualBasic.FileIO`), run by a
 * hidden PowerShell that gets its work in an environment variable: a path is never pasted into
 * the command text. The shell has two ways to destroy what it was asked to recycle, and both
 * are shut before the call:
 *  - an item the bin cannot take (bigger than its capacity, a path past MAX_PATH, a drive
 *    whose bin is off or that is not a fixed disk, a policy that skips the bin) is deleted
 *    for good by the shell without a word once its dialogs are silenced. `preflight` refuses
 *    those from the drive's own settings, and `run` repeats it right before the move.
 *  - the cap used is a quarter of the bin's capacity, so a bin that is already full never
 *    decides the matter.
 * After the move the script checks that the path is gone AND that the bin holds a record of it
 * (the `$I` file the shell writes next to the recycled item); a path that vanished without a
 * record is reported as such, never as a success.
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

export type TrashOutcome = { path: string; ok: boolean; error?: string };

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
 * `{ path, ok, error }`. Exported for the tests, which read it, never run it on another OS.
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

# Why the shell could not be trusted to recycle this item, or $null when it can.
function Get-BinRefusal($it) {
  $path = [string]$it.path
  if ($path.Length -lt 4 -or $path.StartsWith('\\\\') -or $path[1] -ne ':' -or $path[2] -ne '\\') { return 'not a local drive path' }
  $root = [IO.Path]::GetPathRoot($path)
  $drive = New-Object IO.DriveInfo($root)
  if ($drive.DriveType -ne [IO.DriveType]::Fixed) { return 'the drive is not a fixed local disk, so it has no Recycle Bin that can be relied on' }
  if (-not $drive.IsReady) { return 'the drive is not ready' }
  if ([int]$it.longestPath -gt ${WINDOWS_RECYCLE_MAX_PATH}) { return 'a path inside it is too long for the Recycle Bin: Windows would delete it for good' }
  if ((Get-PolicyValue 'HKLM' 'NoRecycleFiles') -eq 1 -or (Get-PolicyValue 'HKCU' 'NoRecycleFiles') -eq 1) { return 'a policy of this computer turns the Recycle Bin off' }
  $capacity = [double]$drive.TotalSize * 0.05
  # The bin's own settings. Which volume this is must be known: without it "delete at once" cannot
  # be ruled out, and the shell would then delete for good.
  $bb = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket'
  $letter = $root.Substring(0, 2)
  try {
    $vol = Get-CimInstance Win32_Volume -Filter ("DriveLetter='" + $letter + "'") -ErrorAction Stop
    $id = if ($vol -and $vol.DeviceID -match '(\\{[0-9A-Fa-f-]+\\})') { $Matches[1] } else { $null }
  } catch { $id = $null }
  if (-not $id) { return 'the volume of this drive could not be identified, so its Recycle Bin settings cannot be checked' }
  # A global "delete at once" setting, where one exists.
  foreach ($k in @($bb, ($bb + '\\Volume'))) {
    if (Test-Path -LiteralPath $k) {
      $g = Get-ItemProperty -LiteralPath $k
      if ($g.NukeOnDelete -eq 1) { return 'the Recycle Bin is set to delete at once' }
    }
  }
  # The key of this drive is missing when its bin was never used: the defaults then stand.
  $key = $bb + '\\Volume\\' + $id
  if (Test-Path -LiteralPath $key) {
    $props = Get-ItemProperty -LiteralPath $key
    if ($props.NukeOnDelete -eq 1) { return 'the Recycle Bin of this drive is set to delete at once' }
    if ($props.MaxCapacity -gt 0) { $capacity = [double]$props.MaxCapacity * 1MB }
  }
  $limit = [math]::Floor($capacity / 4)
  if ([double]$it.bytes -gt $limit) { return ('too big for the Recycle Bin of this drive (' + [math]::Round([double]$it.bytes / 1MB) + ' MB, at most ' + [math]::Round($limit / 1MB) + ' MB): Windows would delete it for good') }
  return $null
}

# True when the bin of this drive holds a record of the path deleted after $since.
function Test-BinRecord($path, $since) {
  $dir = Join-Path ([IO.Path]::GetPathRoot($path)) ('$Recycle.Bin\\' + $sid)
  if (-not (Test-Path -LiteralPath $dir)) { return $false }
  foreach ($f in Get-ChildItem -LiteralPath $dir -Force -Filter '$I*' -ErrorAction SilentlyContinue) {
    if ($f.LastWriteTime -lt $since) { continue }
    try {
      $b = [IO.File]::ReadAllBytes($f.FullName)
      $ver = [BitConverter]::ToInt64($b, 0)
      if ($ver -eq 2) { $text = [Text.Encoding]::Unicode.GetString($b, 28, [BitConverter]::ToInt32($b, 24) * 2) }
      else { $text = [Text.Encoding]::Unicode.GetString($b, 24, $b.Length - 24) }
      if ($text.TrimEnd([char]0) -ieq $path) { return $true }
    } catch { }
  }
  return $false
}

foreach ($it in $items) {
  $path = [string]$it.path
  try {
    $why = Get-BinRefusal $it
    if ($why) { [void]$results.Add(@{ path = $path; ok = $false; error = $why }); continue }
    if ($mode -ne 'run') { [void]$results.Add(@{ path = $path; ok = $true }); continue }
    $since = (Get-Date).AddSeconds(-5)
    if ($it.kind -eq 'directory') {
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($path, 'OnlyErrorDialogs', 'SendToRecycleBin')
    } else {
      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($path, 'OnlyErrorDialogs', 'SendToRecycleBin')
    }
    if (Test-Path -LiteralPath $path) { [void]$results.Add(@{ path = $path; ok = $false; error = 'the path is still there after the move' }); continue }
    if (Test-BinRecord $path $since) { [void]$results.Add(@{ path = $path; ok = $true }) }
    else { [void]$results.Add(@{ path = $path; ok = $false; error = 'the path is gone but the Recycle Bin holds no record of it: it may have been deleted for good' }) }
  } catch {
    $left = if (Test-Path -LiteralPath $path) { ' (it is still there)' } else { '' }
    [void]$results.Add(@{ path = $path; ok = $false; error = ([string]$_.Exception.Message + $left) })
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
      : { path: it.path, ok: false, error: 'the path is gone but its move was not confirmed: look in the Recycle Bin before trusting it' };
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
      const e = r as { path?: unknown; ok?: unknown; error?: unknown } | null;
      if (!e || typeof e.path !== 'string') return null;
      out.push({ path: e.path, ok: e.ok === true, ...(typeof e.error === 'string' ? { error: e.error } : {}) });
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
