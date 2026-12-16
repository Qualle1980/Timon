/**
 * The `windows-account` mission fence (P16d slice 9): a mission CLI runs as a
 * worker account (slot) through its broker, never as the operator.
 *
 * The daemon never talks to the broker itself. It starts the client hull
 * (`timon-winfence client`, native/timon-winfence/src/client.rs) like any
 * fence wrapper: `wrap()` returns the hull and a request file, the hull checks
 * the broker (image, hash, slot SID), sends the request and pumps the child's
 * stdio until it ends with the child's exit code. The hull stays the process
 * the daemon sees for the whole launch (decisions D1, D5 of the plan), so
 * `proc.kill()`, the job wrap around it and process tracking are unchanged.
 *
 * Off by default (`host.isolation.windows.enabled`). Even when on, `probe()`
 * is never available without a readiness binding (`deriveWindowsFenceStatus`):
 * provisioning alone fences nothing.
 *
 * The child's environment: `winfenceEnv` with a fixed allowlist of system
 * names, so neither `TIMON_HOME`, the daemon token, a vault value nor the
 * operator's profile variables (USERPROFILE, APPDATA, TEMP: the contract's
 * NEVER list) cross the wire. Profile variables must come from the slot
 * account's own profile, which only the broker has. Known gap (gates real
 * enablement): today the broker REPLACES its environment with the request's
 * when the request names any variable (job.rs `child_env`), so the child lacks
 * USERPROFILE/APPDATA/TEMP; the broker has to merge the slot profile's block
 * first. The P16b-3 job mode (`windows-job.ts`) is untouched: it names no
 * variable and keeps inheriting the launcher's environment.
 *
 * Until the bundle slices (P16d-4) the child works in its slot root, never in
 * a path of the operator: the slot account cannot write those anyway.
 */
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { release as osRelease } from 'node:os';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { z } from 'zod';
import { SLOT_PROVIDER_CACHE_DIR, slotPackageCacheEnv } from '../backends/package-cache-env.js';
import { TIMON_HOME } from '../paths.js';
import { runFenceWitness } from './fence.js';
import type { FenceLaunchBinding, HostFence, HostFenceProbe, HostFenceWitness } from './types.js';
import {
  decodeWinfenceRun, encodeWinfenceRun, LaunchOutcomeUnknownError, normalizeWinPath, WINFENCE_CLIENT_EXIT, winfenceEnv,
  type WinfenceJobEntry, type WinfenceJobState, type WinfenceRun,
} from './windows-fence-contract.js';
import type { WinfenceProbe } from './windows-fence-binary.js';
import {
  deriveWindowsFenceStatus, FENCE_SLOT_IDS, WindowsFenceManifestSchema, type GENERAL_SLOT_ID, type ReadinessBinding, type WindowsFenceManifest, type WorkerSlotId,
} from './windows-fence-manifest.js';
import { windowsJobRun } from './windows-job.js';
import {
  clearSlotMirrors, nodeSlotFs, prepareSlotLaunch, slotCanRead, slotPowerShellPolicy, SlotLaunchRefusal, type SlotFs, type SlotReach,
} from './windows-slot-files.js';
import {
  exposeSlotSignIn, foreignFolderCount, listSlotMissionHomes, openSlotMissionHome, slotMissionHomeDir, slotMissionHomeRoot, slotsByMissionPrefix, slotsHoldingMission,
  seedSlotMissionHome, tidySlotMissionHomes, type SlotMissionHome,
} from './windows-slot-home.js';
import { generalMissionHook, missionPrefixOfUnit, slotChoiceHook, slotLaunchHook, type SlotChoice, type SlotGitIdentity } from './windows-slot-launch.js';
import { createSlotRuntime, type RuntimeAcl } from './windows-slot-runtime.js';
import { createOutsideJournal, OUTSIDE_FAILED_LINE, OUTSIDE_LINE, type OutsideLock } from './windows-outside-journal.js';
import type { JobEmptiness, SlotPhase, WindowsSlots } from './windows-slots.js';

export { LaunchOutcomeUnknownError } from './windows-fence-contract.js';
export { SlotLaunchRefusal, WINDOWS_ACCOUNT_MISSION_ENV } from './windows-slot-files.js';

/** `host.isolation.windows` (`config/schema.ts`), as this fence reads it. */
export type WindowsAccountSettings = {
  /** Absent: off. */
  readonly enabled?: boolean | undefined;
  /** Absent: `WINDOWS_ACCOUNT_DEFAULT_SLOTS`. */
  readonly slots?: readonly WorkerSlotId[] | undefined;
  readonly job: boolean;
  readonly jobMemoryMb: number | null;
  readonly maxProcesses: number;
  /** Absent: `allow`. What a mission bound to no slot does when only slots holding other missions' folders are free. */
  readonly shareSlots?: 'allow' | 'wait' | undefined;
  /** Absent: `profile`. Where a fenced Claude mission keeps its configuration (`windowsClaudeHome`). */
  readonly claudeHome?: 'profile' | 'mission' | undefined;
  /** Absent: the General takes a worker slot. Set: the General's missions run there only, and no other mission does. */
  readonly generalSlot?: typeof GENERAL_SLOT_ID | undefined;
};

/** `host.isolation.windows.claudeHome` as the daemon acts on it: absent is today's `profile`. */
export function windowsClaudeHome(settings: Pick<WindowsAccountSettings, 'claudeHome'>): 'profile' | 'mission' {
  return settings.claudeHome ?? 'profile';
}

/** What one run of the hull answered. `error`: it could not be started at all. */
export type HullRun = { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly error?: string };

export interface WindowsAccountFenceDeps {
  /** Read at every call: `enabled: false` applies to the next launch. */
  settings(): WindowsAccountSettings;
  timonHome?(): string;
  /** `TIMON_HOME\winfence\manifest.json`; null when absent or not of its schema. */
  readManifest?(): WindowsFenceManifest | null;
  /** `TIMON_HOME\winfence\binding.json` (written by the acceptance, P16d-8); null when absent or invalid. */
  readBinding?(): ReadinessBinding | null;
  /** SHA-256 of a file, null when it cannot be read. */
  sha256File?(path: string): string | null;
  /**
   * Runs the hull once for `resolve`/`jobState` (still synchronous; ticket to
   * make those async). Not used on the launch-path `probe()` after P16d-8.
   */
  runHull?(file: string, args: readonly string[]): HullRun;
  /**
   * Async hull run for the probe cache (default: `execFile`). `probe()` never
   * waits on this; it only reads the cache it fills.
   */
  runHullAsync?(file: string, args: readonly string[]): Promise<HullRun>;
  /** Async SHA-256 (default: stream hash). Used with `runHullAsync` for the probe cache. */
  hashFileAsync?(path: string): Promise<string | null>;
  /** Clock for the probe-cache TTL (tests). */
  now?(): number;
  runWitness?(file: string, args: readonly string[]): Promise<HostFenceWitness>;
  /** Where the child's allowlisted variables are read; the daemon's own environment by default. */
  env?(): Readonly<Record<string, string | undefined>>;
  /** The config side of the binding's ACL fingerprint. */
  protectedPaths?(): readonly string[];
  /** The Windows build the binding was accepted on (`CurrentBuild`). */
  windowsBuild?(): string;
  systemRoot?(): string;
  /** Whether a file exists (default: `existsSync`); finds the slot's own copy of a CLI. */
  fileExists?(path: string): boolean;
  /** The files of a launch copied into its slot (`windows-slot-files.ts`); the real file system by default. */
  slotFs?: SlotFs;
  /** The running daemon's `bin` folder, whose MCP scripts a mission starts. */
  binDir?(): string;
  warn?(line: string): void;
  /**
   * The security descriptor of the runtime folder and the SID the daemon runs as (`windows-slot-runtime.ts`);
   * null when they cannot be read. Default: one PowerShell call, once per daemon and folder.
   */
  runtimeAcl?(path: string): RuntimeAcl | null;
  /** Whether a process id is alive: a daemon that still uses an older set of MCP scripts (default: signal 0). */
  pidAlive?(pid: number): boolean;
  /**
   * The slot allocator (P16d-3, `host/windows-slots.ts`): each launch takes a
   * free slot and `release` gives it back once its broker confirms the job
   * empty. Absent (the P16d-2 tests): every launch uses the first configured
   * slot the manifest provisions.
   */
  slots?: WindowsSlots;
}

export type WinfenceResolved =
  /** The broker never saw the id: the launch never arrived, starting it (once, same id) is safe. */
  | { readonly kind: 'never-seen' }
  | { readonly kind: 'known'; readonly entry: WinfenceJobEntry }
  /** The broker could not be asked: the outcome stays unknown. */
  | { readonly kind: 'unreachable'; readonly reason: string };

export interface WindowsAccountFence extends HostFence {
  /** Asks the broker what became of a launch whose answer was lost (`LaunchOutcomeUnknownError`). */
  resolve(requestId: string): WinfenceResolved;
  /**
   * Whether `slot`'s broker confirms the job of `requestId` empty: `exited`
   * / `failed`, or `killed` with `empty=yes` (set once wait saw
   * `ActiveProcesses = 0`). A job it never saw had no process. `killed`
   * without `empty=yes` still holds the slot: the broker records killed
   * before the job drains.
   */
  jobState(slot: WorkerSlotId, requestId: string): JobEmptiness;
  /** The launch of `policyFile` is over: its slot goes back to the allocator, its copied files go. */
  release(policyFile: string): void;
  /**
   * The mission's side of a launch `wrap()` prepared (P16d-9): its identity and
   * token join the child's environment, the files it names are copied into
   * `<slot>\missions\<id>\in\`. Throws `SlotLaunchRefusal`, the slot freed.
   */
  bind(policyFile: string, launch: FenceLaunchBinding): void;
  /**
   * The folder a mission's provider keeps for it inside a worker slot (P16d-10,
   * `host/windows-slot-home.ts`). `find`: the one that exists, or null. `open`:
   * that one, else a new one in the slot the mission's launch will take (a
   * free one, sparing the slots that hold other missions' folders); the
   * mission then runs in that slot. Throws `SlotLaunchRefusal` when the
   * folder cannot be made; null when the fence is not provisioned.
   */
  missionHome(missionId: string, pluginId: string, mode: 'find' | 'open'): WinfenceMissionHome | null;
  /** Every plugin's folder of every mission (or of `missionId`) that a worker slot holds. */
  missionHomes(missionId?: string): SlotMissionHome[];
  /** The mission's plugin folders are removed: what held them goes too, when it is empty. */
  tidyMissionHomes(missionId: string): void;
  /**
   * Refresh the async probe cache (daemon start, after `LaunchOutcomeUnknownError`
   * / hull error, or when the 30 s TTL is about to expire). Does not block.
   */
  refreshProbe(force?: boolean): void;
  /** The last probe's `fence_stale` reason and next step (doctor's sentence), null when not stale. */
  staleBinding(): { reason: string; nextStep: string } | null;
  /**
   * Lifts the daemon's own lock of a slot its broker once saw out of its job
   * (S4, `windows-outside-journal.ts`); whether it was locked.
   */
  unlockSlot(slot: WorkerSlotId): boolean;
  /**
   * The daemon's out-of-job journal entry for `slot` (pid/time line), or null.
   * What the person-only unlock route reports as the recorded cause.
   */
  outsideLock(slot: WorkerSlotId): OutsideLock | null;
  /**
   * Asks the slot's broker to reset through the same hull client the daemon
   * already uses for probe/launch (named pipe; no elevation), on the async
   * hull path so the HTTP route does not block the event loop. Returns the
   * command that was run (or would be shown) and whether the hull exited 0.
   * Null when the fence is off or not provisioned.
   */
  resetBroker(slot: WorkerSlotId): Promise<{ command: string; ok: boolean; detail: string } | null>;
  /**
   * The reset command string `lockedSlotRefusal` would show for `slot`, or null
   * when the fence is off or not provisioned.
   */
  resetCommand(slot: WorkerSlotId): string | null;
  /**
   * Every slot as the slot bar shows it (`places.ts`): whether the daemon uses it, the
   * allocator's phase, and why its broker refuses launches. Null while the fence is off or
   * not provisioned. Reads caches only: no broker is asked.
   */
  slotOverview(): WinfenceSlotOverview | null;
  /**
   * Why the slot's broker refuses launches (locked, or not answering), from the probe cache; null when it
   * is ready or not known yet. What the slot allocator and so the admission read (C5).
   */
  lockedReason(slot: WorkerSlotId): string | null;
}

/** What `slotOverview` reports. */
export type WinfenceSlotOverview = {
  /** `host.isolation.windows.generalSlot`, null when the General has no slot of its own. */
  readonly generalSlot: WorkerSlotId | null;
  readonly slots: ReadonlyArray<{
    readonly id: WorkerSlotId;
    readonly inUse: boolean;
    readonly phase: SlotPhase | null;
    readonly locked: string | null;
  }>;
};

/** A mission's own folder in its worker slot, and what decides what the slot's account reads. */
export type WinfenceMissionHome = {
  readonly slot: WindowsFenceManifest['slots'][number];
  /** `<slot>\missions\<mission>\home\<plugin>`. */
  readonly dir: string;
  readonly reach: SlotReach;
  /** Where the missions of the slot share what their CLIs download again (`<slot>\cache\provider-cache`). */
  readonly cacheDir: string;
};

/**
 * Names a fenced child may receive from the daemon's environment: what Windows
 * programs need to find the system, nothing of the operator's profile and no
 * credential. Everything else is dropped (`winfenceEnv`).
 */
export const WINDOWS_ACCOUNT_ENV_ALLOW = Object.freeze({
  names: [
    'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'OS', 'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
    'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'ProgramData', 'LANG', 'TZ', 'NO_COLOR',
  ] as readonly string[],
  prefixes: [] as readonly string[],
});

/**
 * Set for every child of a worker slot, whatever the daemon or a provider says (P16d-11). A slot's CLI is
 * signed in to the operator's own account: Claude Code would fetch that account's claude.ai connectors by
 * itself, and one of them (a remote desktop tool) acts as the operator, past every ACL of the fence.
 * `false` turns the fetching off; servers handed with `--mcp-config` are unaffected
 * (https://code.claude.com/docs/en/mcp, "Disable claude.ai connectors"). A CLI that does not know the
 * variable ignores it.
 *
 * Package / browser / pip caches are forced per slot root (`slotPackageCacheEnv`): they are not on
 * `WINDOWS_ACCOUNT_ENV_ALLOW`, and `prepareSlotLaunch` only copies `WINDOWS_ACCOUNT_MISSION_ENV` from
 * the mission environment, so without this the child would write npm / Playwright / pip into the
 * slot account's C: profile (`AppData\Local\npm-cache`, `ms-playwright`, …).
 */
export const WINDOWS_ACCOUNT_FIXED_ENV: Readonly<Record<string, string>> = Object.freeze({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });

/** Fixed env for a slot child: `WINDOWS_ACCOUNT_FIXED_ENV` plus caches under `<slotRoot>\cache`. */
export function windowsAccountChildEnv(slotRoot: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { ...extra, ...WINDOWS_ACCOUNT_FIXED_ENV, ...slotPackageCacheEnv(slotRoot) };
}

/**
 * The slots that run when the config names none. A setup provisions w3 too, but it runs only when
 * `host.isolation.windows.slots` lists it: each running slot may commit `jobMemoryMb`, so a third one
 * is the operator's choice for the machine's memory.
 */
export const WINDOWS_ACCOUNT_DEFAULT_SLOTS: readonly WorkerSlotId[] = Object.freeze(['w1', 'w2']);

const OFF_REASON = 'the Windows worker fence is turned off (host.isolation.windows.enabled is not true)';
const HULL_TIMEOUT_MS = 5_000;
/** Probe-cache TTL: the hull re-checks the launcher hash on every launch itself. */
const PROBE_TTL_MS = 30_000;
const PROBE_CHECKING = 'the worker fence is still being checked';

/** The pipe each slot's broker listens on (native pipe.rs `name_ok`: `timon-winfence-` and [A-Za-z0-9-]). */
export function slotPipeName(slot: WorkerSlotId): string {
  return `timon-winfence-${slot}`;
}

type ProbeCache = {
  readonly at: number;
  readonly launcherPath: string;
  readonly launcherSha: string | null;
  /** The fence as a whole: ready while one usable slot is (`combineSlotProbes`). */
  readonly hull: WinfenceProbe;
  /** Each usable slot's own probe; empty when the launcher was never asked (hash mismatch). */
  readonly slots: ReadonlyMap<WorkerSlotId, WinfenceProbe>;
};

/**
 * The fence as a whole from each slot's probe: ready while one slot is. A slot the broker
 * locked (out_of_job) takes out that slot only; before, the probe asked the first slot alone,
 * so w1 locked made every launch refuse while w2 and w3 were free, and a lock of w2 or w3 was
 * never seen (hard test 2026-12-01).
 */
export function combineSlotProbes(slots: ReadonlyMap<WorkerSlotId, WinfenceProbe>): WinfenceProbe {
  for (const probe of slots.values()) if (probe.available) return probe;
  const failed = [...slots.entries()];
  if (failed.length === 0) return { available: false, answered: false, wire: 0, outerJob: false, reason: 'no worker slot was probed' };
  const [, first] = failed[0]!;
  if (failed.length === 1) return first;
  const reasons = failed.map(([id, p]) => `${id}: ${p.reason ?? 'not ready'}`).join('; ');
  return { ...first, available: false, reason: `no worker slot is ready (${reasons})` };
}

/** The refusal of a launch bound to a slot its broker locked (out_of_job): not busy, the operator acts. */
export function lockedSlotRefusal(slot: WorkerSlotId, probe: WinfenceProbe, resetCommand: string): SlotLaunchRefusal {
  return new SlotLaunchRefusal(
    `the worker slot ${slot} is locked: ${probe.reason ?? 'its broker refuses launches'}`,
    `check what ran outside the slot's job, then reset the slot's broker as the operator (${resetCommand}), then run "timon doctor --unlock-slot ${slot}" and start the mission again`,
  );
}

/** Async hull run for the probe path — never `spawnSync`/`execSync`. */
function defaultRunHullAsync(file: string, args: readonly string[]): Promise<HullRun> {
  return new Promise((resolve) => {
    execFile(file, [...args], {
      encoding: 'utf8',
      timeout: HULL_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({ status: null, stdout: '', stderr: '', error: error.message });
        return;
      }
      const err = error as NodeJS.ErrnoException & { status?: number | null; killed?: boolean; code?: string | number | null };
      const status = error
        ? (typeof err.status === 'number' ? err.status : err.killed ? null : typeof err.code === 'number' ? err.code : null)
        : 0;
      resolve({
        status,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : (error?.message ?? ''),
        ...(error && status === null && !err.killed ? { error: error.message } : {}),
      });
    });
  });
}

async function defaultHashFileAsync(path: string): Promise<string | null> {
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) hash.update(chunk);
    return hash.digest('hex');
  } catch {
    return null;
  }
}

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/i);
const ReadinessBindingSchema = z.object({
  slotSids: z.record(z.string(), z.string()),
  aclFingerprint: Sha256Hex,
  taskXmlSha256: z.record(z.string(), z.string()),
  brokerSha256: Sha256Hex,
  policySha256: Sha256Hex,
  windowsBuild: z.string().min(1),
  acceptancePassedAt: z.string().min(1),
});

function readJson<T>(file: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function defaultSha256File(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Sync hull for `resolve`/`jobState` only (ticket: remove this spawnSync).
 * The launch-path `probe()` uses `defaultRunHullAsync` / the probe cache.
 */
function defaultRunHull(file: string, args: readonly string[]): HullRun {
  const r = spawnSync(file, [...args], { encoding: 'utf8', timeout: HULL_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { status: null, stdout: '', stderr: '', error: r.error.message };
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * The runtime folder's security descriptor and the SID this daemon runs as, in
 * one PowerShell call (Node reads no ACL). Asked once per daemon and folder
 * (`windows-slot-runtime.ts` keeps the answer), never on the probe path. The
 * path travels in a variable, never in the command text.
 */
function defaultRuntimeAcl(path: string, systemRoot: string): RuntimeAcl | null {
  const shell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '$ErrorActionPreference = \'Stop\'; '
    + '[Console]::Out.Write([Security.Principal.WindowsIdentity]::GetCurrent().User.Value + \'|\' + (Get-Acl -LiteralPath $env:TIMON_WINFENCE_ACL_PATH).Sddl)';
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TIMON_WINFENCE_ACL_PATH: path },
  });
  if (r.error || r.status !== 0) return null;
  const [operatorSid, sddl] = (r.stdout ?? '').trim().split('|');
  return operatorSid && sddl && /^S(-\d+)+$/.test(operatorSid) ? { operatorSid, sddl } : null;
}

/** Signal 0 only asks: a process that exists but is not ours to signal (EPERM) is alive too. */
function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `10.0.26100` → `26100`, the registry's `CurrentBuild` the manifest records. */
function defaultWindowsBuild(): string {
  return osRelease().split('.')[2] ?? osRelease();
}

/** The hull's own line on stderr, short: it ends up in reasons and the log. */
function hullLine(run: HullRun): string {
  if (run.error) return `the hull cannot run (${run.error})`;
  const line = run.stderr.split('\n').map((l) => l.trim()).find((l) => l.startsWith('timon-winfence client: '));
  return (line ?? `the hull exited with ${run.status}`).slice(0, 300);
}

// `low` is optional so an older hull answer and a broker that reports it both match.
const STATUS_LINE = /^status state=(ready|out_of_job) running=\d+ known=\d+ write-guard=(on|off)(?: low=(on|off))?\r?$/m;
const JOB_LINE = /^job request=(\S+) state=(unknown|running|exited|killed|failed) code=(\d*) fresh=(?:yes|no)(?: empty=(yes|no))?\r?$/m;

/** `client probe`, read as the launcher probe `deriveWindowsFenceStatus` expects. */
function parseHullProbe(run: HullRun): WinfenceProbe {
  const match = run.status === 0 ? STATUS_LINE.exec(run.stdout) : null;
  if (!match) return { available: false, answered: false, wire: 0, outerJob: false, reason: `the worker broker did not answer its probe: ${hullLine(run)}` };
  if (match[1] === 'out_of_job') {
    const who = describeOutside(run.stdout);
    return {
      available: false, answered: true, wire: 1, outerJob: false,
      reason: `the worker broker saw a slot process outside its job and refuses launches until the operator resets it${who ? ` (${who})` : ''}`,
    };
  }
  return { available: true, answered: true, wire: 1, outerJob: false };
}

const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * The broker's last out-of-job record (P16d-11, native `outside_log.rs`), as a
 * person reads it in doctor and in the refusal of a launch. The record is
 * written by the slot account's broker and names a program the slot account
 * chose: it is shown as data, cut short, and never as the sentence itself.
 * Null when the broker named none (an older broker, or the record is gone).
 */
export function describeOutside(probeOutput: string): string | null {
  const shown = (text: string, max: number): string => text.replace(/[^\x20-\x7e]|["`]/g, '?').slice(0, max);
  const time = (text: string): string => (UTC_TIME.test(text) ? text : 'an unknown time');
  const failed = OUTSIDE_FAILED_LINE.exec(probeOutput);
  if (failed) return `its look at the slot's processes failed at ${time(failed[1]!)}: "${shown(failed[2]!, 160)}"`;
  const match = OUTSIDE_LINE.exec(probeOutput);
  if (!match) return null;
  const [, at, pid, created, parent, session, image] = match as unknown as [string, string, string, string, string, string, string];
  const parentText = /^\d+$/.test(parent) ? `parent pid ${parent}` : 'parent unknown';
  return `last seen at ${time(at)}: "${shown(image, 200)}", pid ${pid}, started ${time(created)}, ${parentText}, session ${session}`;
}

/** Throws `LaunchOutcomeUnknownError` when the hull's exit code says the launch answer was lost. */
export function hullLaunchExit(code: number | null, requestId: string): void {
  if (code === WINFENCE_CLIENT_EXIT.outcomeUnknown) {
    throw new LaunchOutcomeUnknownError(requestId, 'the hull lost the broker\'s answer');
  }
}

/**
 * What to do after a lost launch answer: ask the broker, never launch blindly.
 * A job the broker knows is that launch (not started again); an id it never
 * saw is launched once more with the same id, which the broker's ledger keeps
 * idempotent; a broker that cannot be asked leaves the outcome unknown.
 */
export function settleUnknownLaunch(
  err: LaunchOutcomeUnknownError,
  fence: Pick<WindowsAccountFence, 'resolve'> & Partial<Pick<WindowsAccountFence, 'refreshProbe'>>,
  relaunch: () => void,
): { relaunched: boolean; entry?: WinfenceJobEntry } {
  fence.refreshProbe?.(true);
  const resolved = fence.resolve(err.requestId);
  if (resolved.kind === 'known') return { relaunched: false, entry: resolved.entry };
  if (resolved.kind === 'unreachable') throw err;
  relaunch();
  return { relaunched: true };
}

/**
 * The program a slot runs. A CLI installed in the operator's profile (claude in
 * `~\.local\bin`, grok in `~\.grok\bin`) is out of the slot's reach by design;
 * the slot runs its own copy at the same place in its own profile, where its
 * own login lives.
 *
 * A CLI installed with npm (P16d-10) lies wherever the operator's npm prefix
 * is, a data drive as a rule, and what the daemon starts is the native build
 * inside its package (`…\node_modules\…\vendor\<target>\bin\<name>.exe`,
 * `host/binary-path.ts`), not the `.cmd` launcher the broker could not run.
 * The slot runs its own copy of that build, `<profile>\.local\<name>\bin\<name>.exe`
 * (`scripts/winfence/winfence-slot-cli.ps1` copies the build's whole folder
 * there). A slot without the copy refuses the launch and names the script.
 *
 * Any other program is left as is; `slotReads` (what the slot account can
 * open) decides whether an npm program needs a copy at all.
 */
export function slotProgram(
  cmd: string,
  operatorProfile: string | undefined,
  slot: { readonly id: string; readonly account: string; readonly profile: string },
  fileExists: (path: string) => boolean,
  slotReads: (path: string) => boolean = () => true,
): string {
  const program = normalizeWinPath(cmd);
  const own = operatorProfile ? normalizeWinPath(operatorProfile) : null;
  if (own && program.toLowerCase().startsWith(`${own.toLowerCase()}${win32.sep}`)) {
    const mapped = normalizeWinPath(win32.join(slot.profile, program.slice(own.length + 1)));
    if (!fileExists(mapped)) {
      throw new Error(`the worker slot ${slot.id} has no own copy of ${basename(program)} at ${mapped}. `
        + `Next step: copy it there and log in once as ${slot.account} (runas /user:${slot.account} powershell)`);
    }
    return mapped;
  }
  const steps = program.split(win32.sep);
  if (!slotReads(program) && steps.some((step) => step.toLowerCase() === 'node_modules')) {
    const name = steps[steps.length - 1]!.replace(/\.[^.]+$/, '').toLowerCase();
    const mapped = slotNpmProgram(slot.profile, name);
    if (!fileExists(mapped)) {
      throw new SlotLaunchRefusal(
        `the worker slot ${slot.id} has no own copy of ${name} at ${mapped}`,
        `copy the CLIs into the slot profiles (scripts\\winfence\\winfence-slot-cli.ps1 -Apply, as administrator), sign ${slot.account} in once, then start the mission again`,
      );
    }
    return mapped;
  }
  return cmd;
}

/** Where a slot keeps its own copy of an npm CLI's native build: `<profile>\.local\<name>\bin\<name>.exe`. */
export function slotNpmProgram(profile: string, name: string): string {
  return normalizeWinPath(win32.join(profile, '.local', name, 'bin', `${name}.exe`));
}

/** A request id per launch: the unit, then random, inside the wire's `[A-Za-z0-9:_-]{1,128}`. */
function requestIdFor(policyFile: string): string {
  const unit = basename(policyFile).replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9:_-]/g, '_').slice(0, 110) || 'mission';
  return `${unit}-${randomBytes(4).toString('hex')}`;
}

export function createWindowsAccountFence(deps: WindowsAccountFenceDeps): WindowsAccountFence {
  const timonHome = deps.timonHome ?? (() => TIMON_HOME);
  const readManifest = deps.readManifest
    ?? (() => readJson(join(timonHome(), 'winfence', 'manifest.json'), WindowsFenceManifestSchema));
  const readBinding = deps.readBinding
    ?? (() => readJson(join(timonHome(), 'winfence', 'binding.json'), ReadinessBindingSchema));
  const sha256File = deps.sha256File ?? defaultSha256File;
  const runHull = deps.runHull ?? defaultRunHull;
  const runHullAsync = deps.runHullAsync
    ?? (deps.runHull
      ? async (file: string, args: readonly string[]) => deps.runHull!(file, args)
      : defaultRunHullAsync);
  const hashFileAsync = deps.hashFileAsync
    ?? (deps.sha256File
      ? async (path: string) => deps.sha256File!(path)
      : defaultHashFileAsync);
  const now = deps.now ?? (() => Date.now());
  const runWitness = deps.runWitness ?? ((file: string, args: readonly string[]) => runFenceWitness(file, args));
  const env = deps.env ?? (() => process.env);
  const protectedPaths = deps.protectedPaths ?? (() => [timonHome()]);
  const windowsBuild = deps.windowsBuild ?? defaultWindowsBuild;
  const systemRoot = deps.systemRoot ?? (() => process.env['SystemRoot'] ?? 'C:\\Windows');
  const fileExists = deps.fileExists ?? existsSync;
  const slotFs = deps.slotFs ?? nodeSlotFs;
  // `src/host` or `dist/host`: the package's own `bin`, two levels up.
  const binDir = deps.binDir ?? (() => resolve(import.meta.dirname, '..', '..', 'bin'));
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  // The daemon's own record of out-of-job sightings, where no slot account writes (S4).
  const journal = createOutsideJournal({ dir: join(timonHome(), 'winfence'), now });

  /** A slot's probe: an out-of-job answer goes into the daemon's journal. */
  const probeSlot = (id: WorkerSlotId, run: HullRun): WinfenceProbe => {
    const probe = parseHullProbe(run);
    if (probe.answered && !probe.available) journal.note(id, run.stdout);
    return probe;
  };

  /**
   * The broker's probe, unless the daemon still holds the slot locked: a reset or
   * restarted broker answers ready, the daemon's lock stays until the operator lifts it.
   */
  const withDaemonLock = (id: WorkerSlotId, probe: WinfenceProbe): WinfenceProbe => {
    if (!probe.available) return probe;
    const lock = journal.locked(id);
    if (!lock) return probe;
    const who = describeOutside(lock.line);
    return {
      available: false, answered: true, wire: 1, outerJob: false,
      reason: `the daemon keeps this slot locked since ${lock.since}: its broker saw a process outside its job (${who ?? 'no process named'})`,
    };
  };

  /** The slot and request id of each launch the allocator gave a slot, by its request file. */
  const launches = new Map<string, { slot: WorkerSlotId; requestId: string; run: WinfenceRun; inDir?: string; runtimeId?: string; gitIdentity?: SlotGitIdentity; fallbackGitIdentity?: SlotGitIdentity }>();

  // Timon's MCP scripts, where the slots read them and cannot change them (P16d-11).
  const runtime = createSlotRuntime({
    fs: slotFs,
    acl: deps.runtimeAcl ?? ((path) => defaultRuntimeAcl(path, systemRoot())),
    pid: process.pid,
    pidAlive: deps.pidAlive ?? defaultPidAlive,
    inUse: () => new Set([...launches.values()].flatMap((launch) => (launch.runtimeId ? [launch.runtimeId] : []))),
  });

  /** What `slot`'s account reads: its own folders and the system drive, less every place kept from it. */
  const reachOf = (
    manifest: WindowsFenceManifest,
    slot: WindowsFenceManifest['slots'][number],
    published?: (dir: string) => void,
  ): SlotReach => ({
    slot,
    runtimeRoot: manifest.runtime ? normalizeWinPath(manifest.runtime) : null,
    runtime() {
      const dir = runtime.publish({ root: manifest.runtime, binDir: binDir(), groupSid: manifest.group.sid, slots: manifest.slots });
      published?.(dir);
      return dir;
    },
    systemDrive: systemRoot().slice(0, 2),
    timonHome: timonHome(),
    binDir: binDir(),
    closed: [
      ...(env()['USERPROFILE'] ? [env()['USERPROFILE']!] : []),
      ...manifest.protectedPaths,
      ...manifest.slots.filter((other) => other.id !== slot.id).flatMap((other) => [other.root, other.profile]),
    ],
  });

  /** The manifest and `id`'s slot (default: the first configured slot it provisions), or why there is none. */
  const located = (id?: WorkerSlotId | null): { manifest: WindowsFenceManifest; slot: WindowsFenceManifest['slots'][number] } | string => {
    const manifest = readManifest();
    if (!manifest) return 'the Windows worker fence is not provisioned (no valid TIMON_HOME\\winfence\\manifest.json); run provision-winfence.ps1 as administrator';
    if (id) {
      const own = manifest.slots.find((s) => s.id === id);
      return own ? { manifest, slot: own } : `the worker slot ${id} is not provisioned in the manifest`;
    }
    const wanted = deps.settings().slots ?? WINDOWS_ACCOUNT_DEFAULT_SLOTS;
    const slot = manifest.slots.find((s) => wanted.includes(s.id));
    if (!slot) return `no slot of host.isolation.windows.slots (${wanted.join(', ')}) is provisioned in the manifest`;
    return { manifest, slot };
  };

  /** The slots this daemon is told to use that the manifest provisions. Never the General's own slot. */
  const usableSlots = (manifest: WindowsFenceManifest): WindowsFenceManifest['slots'] => {
    const wanted = deps.settings().slots ?? WINDOWS_ACCOUNT_DEFAULT_SLOTS;
    const general = deps.settings().generalSlot;
    return manifest.slots.filter((s) => wanted.includes(s.id) && s.id !== general);
  };

  /**
   * Whether a launch is the General's while it has a slot of its own (`generalSlot`): asked with the
   * mission's full id, or the first characters its request file names. Without the setting no launch is,
   * and the General shares the worker slots as before.
   */
  const isGeneral = (missionIdOrPrefix: string | null | undefined): boolean =>
    deps.settings().generalSlot !== undefined && !!missionIdOrPrefix && (generalMissionHook()?.(missionIdOrPrefix) ?? false);

  /** The General's own slot from the manifest, or the refusal that names the provisioning step. */
  const generalSlotOf = (manifest: WindowsFenceManifest): WindowsFenceManifest['slots'][number] => {
    const id = deps.settings().generalSlot!;
    const own = manifest.slots.find((s) => s.id === id);
    if (own) return own;
    throw new SlotLaunchRefusal(
      `the General's slot ${id} (host.isolation.windows.generalSlot) is not provisioned in the manifest, and the General never runs in a worker slot`,
      'run scripts\\winfence\\provision-winfence.ps1 as administrator (preview first, then -Apply), then `timon doctor --accept-winfence`, then start the General again; or remove host.isolation.windows.generalSlot',
    );
  };

  /** The slots a launch may find its own folder in or run in: the General's alone, or every other one. */
  const slotsOf = (manifest: WindowsFenceManifest, general: boolean): WindowsFenceManifest['slots'] => {
    const id = deps.settings().generalSlot;
    if (id === undefined) return manifest.slots;
    return manifest.slots.filter((s) => (s.id === id) === general);
  };

  /** The slots the probe asks: the ones the daemon uses, and the General's own when it has one. */
  const probedSlots = (manifest: WindowsFenceManifest): WindowsFenceManifest['slots'] => {
    const general = deps.settings().generalSlot;
    const own = general === undefined ? undefined : manifest.slots.find((s) => s.id === general);
    return own ? [...usableSlots(manifest), own] : usableSlots(manifest);
  };

  /**
   * The slot a mission without a folder yet gets one in: where its launch is
   * about to run. A free slot that holds no other mission's folder first, so
   * that mission finds its slot free at its next turn; the choice the daemon
   * makes for a code or merge mission (`slotChoiceHook`) is kept.
   */
  const slotForNewHome = (manifest: WindowsFenceManifest, missionId: string): WindowsFenceManifest['slots'][number] => {
    if (isGeneral(missionId)) return generalSlotOf(manifest);
    const candidates = usableSlots(manifest);
    if (candidates.length === 0) {
      throw new SlotLaunchRefusal(
        `no slot of host.isolation.windows.slots (${(deps.settings().slots ?? WINDOWS_ACCOUNT_DEFAULT_SLOTS).join(', ')}) is provisioned in the manifest`,
        'run provision-winfence.ps1 as administrator, then start the mission again',
      );
    }
    const choice = slotChoiceHook()?.(`timon-mission-${missionId.slice(0, 8)}-0.policy`) ?? {};
    const allowed = candidates.filter((s) => (choice.only ? s.id === choice.only : !(choice.avoid ?? []).includes(s.id)));
    const pool = allowed.length > 0 ? allowed : candidates;
    const phases = new Map((deps.slots?.snapshot().slots ?? []).map((s) => [s.id, s.phase]));
    const free = (s: { id: WorkerSlotId }): boolean => (phases.get(s.id) ?? 'free') === 'free';
    const spared = new Set(slotsByMissionPrefix(slotsOf(manifest, false), missionId, slotFs).others.map((s) => s.id));
    // Among equals the slot with the least of other work in it (C2), the configured order breaking ties.
    const foreign = new Map(pool.map((s) => [s.id, foreignFolderCount(s.root, missionId, slotFs)] as const));
    const ranked = [...pool].sort((a, b) => foreign.get(a.id)! - foreign.get(b.id)!);
    return ranked.find((s) => free(s) && !spared.has(s.id)) ?? ranked.find(free) ?? ranked.find((s) => !spared.has(s.id)) ?? ranked[0]!;
  };

  const hullArgs = (manifest: WindowsFenceManifest, slot: { id: WorkerSlotId; sid: string }, op: readonly string[]): string[] => [
    'client', '--pipe', slotPipeName(slot.id), '--broker-exe', manifest.launcher.path,
    '--broker-sha256', manifest.launcher.sha256.toLowerCase(), '--slot', slot.sid, ...op,
  ];

  const writeRequest = (file: string, run: WinfenceRun, manifest: WindowsFenceManifest): void => {
    const bytes = encodeWinfenceRun(run, manifest.protectedPaths);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { mode: 0o600 });
  };

  // Probe cache: hull + launcher hash fill asynchronously; probe() only reads.
  let probeCache: ProbeCache | null = null;
  let probeInflight: Promise<void> | null = null;
  let lastStale: { reason: string; nextStep: string } | null = null;

  const mismatchCache = (manifest: WindowsFenceManifest, launcherSha: string | null): ProbeCache => ({
    at: now(),
    launcherPath: manifest.launcher.path,
    launcherSha,
    hull: { available: false, answered: false, wire: 0, outerJob: false, reason: 'launcher hash mismatch' },
    slots: new Map(),
  });

  const fillProbeCache = async (manifest: WindowsFenceManifest, slots: WindowsFenceManifest['slots']): Promise<void> => {
    const launcherSha = await hashFileAsync(manifest.launcher.path);
    if (launcherSha === null || launcherSha.toLowerCase() !== manifest.launcher.sha256.toLowerCase()) {
      probeCache = mismatchCache(manifest, launcherSha);
      return;
    }
    const runs = await Promise.all(slots.map(async (slot) =>
      [slot.id, probeSlot(slot.id, await runHullAsync(manifest.launcher.path, hullArgs(manifest, slot, ['probe'])))] as const));
    const bySlot = new Map<WorkerSlotId, WinfenceProbe>(runs);
    probeCache = { at: now(), launcherPath: manifest.launcher.path, launcherSha, hull: combineSlotProbes(bySlot), slots: bySlot };
  };

  /** The probe of a slot whose broker last refused launches (locked, or not answering); null when ready or unknown. */
  const lockedSlot = (id: WorkerSlotId): WinfenceProbe | null => {
    const cached = probeCache?.slots.get(id);
    const probe = cached ? withDaemonLock(id, cached) : undefined;
    return probe && !probe.available ? probe : null;
  };

  const refreshProbe = (force = false): void => {
    if (probeInflight || deps.settings().enabled !== true) return;
    const where = located();
    if (typeof where === 'string') return;
    const age = probeCache ? now() - probeCache.at : Number.POSITIVE_INFINITY;
    if (!force && probeCache && age < PROBE_TTL_MS) return;
    const { manifest } = where;
    probeInflight = fillProbeCache(manifest, probedSlots(manifest)).catch(() => {
      probeCache = {
        at: now(),
        launcherPath: manifest.launcher.path,
        launcherSha: null,
        hull: { available: false, answered: false, wire: 0, outerJob: false, reason: 'the worker fence probe failed' },
        slots: new Map(),
      };
    }).finally(() => { probeInflight = null; });
  };

  // Injected sync runners (unit tests): fill the cache once up front so existing
  // probe() assertions stay green without awaiting a microtask. A missing or
  // replaced launcher never starts the hull (same as the old sync probe).
  if (deps.runHull !== undefined || deps.sha256File !== undefined) {
    const where = located();
    if (typeof where !== 'string' && deps.settings().enabled === true) {
      const { manifest } = where;
      const launcherSha = sha256File(manifest.launcher.path);
      if (launcherSha === null || launcherSha.toLowerCase() !== manifest.launcher.sha256.toLowerCase()) {
        probeCache = mismatchCache(manifest, launcherSha);
      } else {
        const bySlot = new Map<WorkerSlotId, WinfenceProbe>(probedSlots(manifest)
          .map((slot) => [slot.id, probeSlot(slot.id, runHull(manifest.launcher.path, hullArgs(manifest, slot, ['probe'])))] as const));
        probeCache = { at: now(), launcherPath: manifest.launcher.path, launcherSha, hull: combineSlotProbes(bySlot), slots: bySlot };
      }
    }
  } else {
    refreshProbe(true);
  }

  return {
    mechanism: 'windows-account',

    refreshProbe,

    staleBinding: () => lastStale,

    unlockSlot: (slot) => journal.unlock(slot),

    outsideLock: (slot) => journal.locked(slot),

    resetCommand(slot) {
      if (deps.settings().enabled !== true) return null;
      const where = located();
      if (typeof where === 'string') return null;
      const entry = where.manifest.slots.find((s) => s.id === slot);
      if (!entry) return null;
      return [where.manifest.launcher.path, ...hullArgs(where.manifest, entry, ['reset'])]
        .map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
    },

    async resetBroker(slot) {
      if (deps.settings().enabled !== true) return null;
      const where = located();
      if (typeof where === 'string') return null;
      const entry = where.manifest.slots.find((s) => s.id === slot);
      if (!entry) return null;
      const args = hullArgs(where.manifest, entry, ['reset']);
      const command = [where.manifest.launcher.path, ...args]
        .map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
      // Same async hull path as probe: named pipe to the broker, no elevation
      // (windows-fence.ts hullArgs / defaultRunHullAsync). The owner account
      // already runs probe this way under the daemon.
      const run = await runHullAsync(where.manifest.launcher.path, args);
      probeCache = null;
      refreshProbe(true);
      if (run.status === 0) return { command, ok: true, detail: 'broker reset' };
      return { command, ok: false, detail: hullLine(run) };
    },

    lockedReason(slot) {
      if (deps.settings().enabled !== true) return null;
      const probe = lockedSlot(slot);
      return probe ? probe.reason ?? 'its broker refuses launches' : null;
    },

    slotOverview() {
      if (deps.settings().enabled !== true) return null;
      const manifest = readManifest();
      if (!manifest) return null;
      const general = deps.settings().generalSlot ?? null;
      const used = new Set(probedSlots(manifest).map((s) => s.id));
      const phases = new Map((deps.slots?.snapshot().slots ?? []).map((s) => [s.id, s.phase] as const));
      return {
        generalSlot: general,
        slots: FENCE_SLOT_IDS.map((id) => ({
          id,
          inUse: used.has(id),
          phase: phases.get(id) ?? null,
          locked: used.has(id) ? lockedSlot(id)?.reason ?? null : null,
        })),
      };
    },

    /**
     * Reads the async probe cache only. Manifest and binding are read
     * synchronously so drift applies immediately. Never blocks on the hull.
     */
    probe(): HostFenceProbe {
      if (deps.settings().enabled !== true) return { available: false, reason: OFF_REASON };
      const where = located();
      if (typeof where === 'string') return { available: false, reason: where };
      const { manifest } = where;
      refreshProbe(false);
      if (!probeCache || probeCache.launcherPath !== manifest.launcher.path) {
        return { available: false, reason: PROBE_CHECKING };
      }
      const actual = probeCache.launcherSha;
      if (actual === null) {
        return { available: false, tampered: true, reason: `the Windows fence launcher the manifest names (${manifest.launcher.path}) is missing or unreadable` };
      }
      if (actual.toLowerCase() !== manifest.launcher.sha256.toLowerCase()) {
        return { available: false, tampered: true, reason: `the Windows fence launcher (${manifest.launcher.path}) is no longer the file the manifest names` };
      }
      // Manifest + binding re-read every call so a stale binding shows at once.
      const hull = probeCache.slots.size > 0
        ? combineSlotProbes(new Map([...probeCache.slots].map(([id, p]) => [id, withDaemonLock(id, p)] as const)))
        : probeCache.hull;
      const status = deriveWindowsFenceStatus(hull, manifest, readBinding(), {
        protectedPaths: protectedPaths(), windowsBuild: windowsBuild(), brokerSha256: actual,
      });
      lastStale = status.code === 'fence_stale'
        ? { reason: status.reason ?? 'the readiness binding no longer matches', nextStep: status.nextStep ?? 'run timon doctor --accept-winfence' }
        : null;
      if (status.state === 'ready') return { available: true };
      const reason = status.reason ?? 'the Windows worker fence is not ready';
      return { available: false, reason: status.nextStep ? `${reason}. Next step: ${status.nextStep}` : reason };
    },

    wrap(_policy, cmd, args, policyFile) {
      const first = located();
      if (typeof first === 'string') throw new Error(first);
      if (/\.(cmd|bat)$/i.test(cmd)) throw new Error(`${cmd} starts only through cmd.exe, which the worker broker does not run`);
      const requestId = requestIdFor(policyFile);
      let where = first;
      // The General with a slot of its own runs there and nowhere else; every other launch never there.
      const general = isGeneral(missionPrefixOfUnit(policyFile));
      // A fenced code/merge mission keeps the slot of its clone; a new one leaves bound slots alone (P16d-5).
      const choice: SlotChoice = general ? { only: generalSlotOf(first.manifest).id } : slotChoiceHook()?.(policyFile) ?? {};
      // A mission that keeps its own folder in a slot (its CLI's sessions) runs there, and nowhere else (P16d-10).
      const homes = slotsByMissionPrefix(slotsOf(first.manifest, general), missionPrefixOfUnit(policyFile) ?? '\0', slotFs);
      if (homes.mine.length > 1) {
        throw new SlotLaunchRefusal(
          `the worker slots ${homes.mine.map((s) => s.id).join(' and ')} both hold a folder of this mission`,
          'remove the one that is not this mission\'s (<slot>\\missions\\<mission>\\home), then start the mission again',
        );
      }
      const home = homes.mine[0]?.id;
      if (home && choice.only && choice.only !== home) {
        throw new SlotLaunchRefusal(
          `this mission's clone is in the worker slot ${choice.only}, but its own folder is in ${home}`,
          `remove the folder in ${home} (<slot>\\missions\\<mission>\\home), then start the mission again; it starts a fresh conversation in ${choice.only}`,
        );
      }
      const only = choice.only ?? home;
      // A slot its broker locked runs nothing: a mission bound to it is told so, any other skips it.
      const lockedOnly = only ? lockedSlot(only) : null;
      if (only && lockedOnly) {
        const lockedEntry = first.manifest.slots.find((s) => s.id === only)!;
        const reset = [first.manifest.launcher.path, ...hullArgs(first.manifest, lockedEntry, ['reset'])]
          .map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
        throw lockedSlotRefusal(only, lockedOnly, reset);
      }
      if (deps.slots) {
        const provisioned = slotsOf(first.manifest, general).map((s) => s.id);
        const usable = (id: WorkerSlotId): boolean => provisioned.includes(id) && !lockedSlot(id)
          && (only ? id === only : !(choice.avoid ?? []).includes(id));
        // The General's slot is a pool of its own: never one of the worker slots the admission counts.
        const pool = general && choice.only ? [choice.only] : undefined;
        // A mission bound to no slot leaves the slots that hold other missions' folders to them while another is free.
        const spared = new Set(only ? [] : homes.others.map((s) => s.id));
        // C2 (App-Test 8): every slot held other missions' folders, so the choice fell back on the configured
        // order and w3 never ran. Among the free slots the one with the least of other work in it goes first.
        const prefix = missionPrefixOfUnit(policyFile) ?? '\0';
        const foreign = new Map<WorkerSlotId, number>();
        const rank = (id: WorkerSlotId): number => {
          if (!foreign.has(id)) {
            const entry = first.manifest.slots.find((s) => s.id === id);
            foreign.set(id, entry ? foreignFolderCount(entry.root, prefix, slotFs) : 0);
          }
          return foreign.get(id)!;
        };
        let grant = deps.slots.acquire(requestId, (id) => usable(id) && !spared.has(id), pool, rank);
        if (!grant.ok && spared.size > 0) {
          // Every slot account is shared by the missions it runs: a mission placed beside another's
          // folder can read and change it. Never silent: `wait` holds it back, `allow` says so.
          const shared = [...spared].sort().join(', ');
          if (deps.settings().shareSlots === 'wait') {
            throw new SlotLaunchRefusal(
              `every worker slot this mission could use holds the folders of other missions (${shared}), and host.isolation.windows.shareSlots is "wait"`,
              'the mission waits until a slot without other missions\' folders is free; set host.isolation.windows.shareSlots to "allow" to run it beside them',
              true,
            );
          }
          grant = deps.slots.acquire(requestId, usable, undefined, rank);
          if (grant.ok) {
            warn(`[winfence] ${requestId} runs in the worker slot ${grant.slot} beside the folders of other missions (host.isolation.windows.shareSlots: allow): the slot account can reach them`);
          }
        }
        if (!grant.ok) {
          if (general && grant.code === 'slot_busy') {
            throw new SlotLaunchRefusal(
              `the General's slot ${choice.only} is taken by another launch of the General`,
              `send the message again once ${choice.only} is free`,
              true,
            );
          }
          if (home && grant.code === 'slot_busy') {
            throw new SlotLaunchRefusal(
              `the worker slot ${home} holds this mission's own folder (the sessions of its CLI) and is taken by other work`,
              `send the message again once ${home} is free; the mission keeps its conversation`,
              true,
            );
          }
          const bound = choice.only ? ` This mission's clone is in ${choice.only}; it waits for that slot.` : '';
          // Taken for now is a refusal the launch boundary knows (`slot_busy`, retryable), not a broken fence.
          if (grant.code === 'slot_busy') {
            throw new SlotLaunchRefusal(`${grant.reason.replace(/\.$/, '')}${bound.replace(/\.$/, '')}`, grant.nextStep.replace(/\.$/, ''), true);
          }
          throw new Error(`${grant.reason}${bound} ${grant.nextStep}`);
        }
        where = { manifest: first.manifest, slot: first.manifest.slots.find((s) => s.id === grant.slot)! };
      } else if (home) {
        where = { manifest: first.manifest, slot: homes.mine[0]! };
      } else if (general) {
        where = { manifest: first.manifest, slot: generalSlotOf(first.manifest) };
      }
      const { manifest, slot } = where;
      let run: WinfenceRun;
      let gitIdentity: SlotGitIdentity | undefined;
      let fallbackGitIdentity: SlotGitIdentity | undefined;
      try {
        const settings = deps.settings();
        const root = normalizeWinPath(slot.root);
        // The working folder comes with the request (P16d-5): a fenced code/merge
        // mission works in its clone, `wN\repo`, once it made one; else the slot root.
        const told = slotLaunchHook()?.({ policyFile, slot: slot.id, root });
        const cwd = told?.cwd ?? root;
        gitIdentity = told?.gitIdentity;
        fallbackGitIdentity = told?.fallbackGitIdentity;
        const { env: childEnv } = winfenceEnv(env(), WINDOWS_ACCOUNT_ENV_ALLOW, windowsAccountChildEnv(root, slotPowerShellPolicy(env())));
        const reach = reachOf(manifest, slot);
        const program = slotProgram(cmd, env()['USERPROFILE'], slot, fileExists, (path) => slotCanRead(path, reach));
        // A program on a data drive or in a place kept from the slot would only fail in the broker.
        if (!slotCanRead(program, reach)) {
          throw new SlotLaunchRefusal(
            `the worker slot ${slot.id} cannot run ${program}: it lies outside what ${slot.account} can read`,
            `install it machine-wide on the system drive (C:\\Program Files) or as ${slot.account}'s own copy in ${slot.profile}, or run this agent on a backend the slot has`,
          );
        }
        run = {
          ...windowsJobRun(program, args, cwd, basename(policyFile), settings),
          requestId,
          env: childEnv,
          rw: [root],
          ro: [],
        };
        // The contract refuses a relative program, a NUL, a protected path exposed: thrown before any file is written.
        writeRequest(policyFile, run, manifest);
      } catch (err) {
        // Nothing was launched in the slot: it is free again at once.
        deps.slots?.abandon(slot.id, requestId);
        throw err;
      }
      launches.set(policyFile, { slot: slot.id, requestId, run, ...(gitIdentity ? { gitIdentity } : {}), ...(fallbackGitIdentity ? { fallbackGitIdentity } : {}) });
      // `slot` reaches MissionFenceOutcome so the reaper can tell the General's `wg` from a worker slot.
      return { cmd: manifest.launcher.path, args: hullArgs(manifest, slot, ['launch', policyFile]), slot: slot.id };
    },

    /** The launch's own request with a program that prints nothing and exits 0, through the same broker. */
    async witness(policyFile) {
      const where = located(launches.get(policyFile)?.slot);
      if (typeof where === 'string') return { ran: false, reason: where, timedOut: false };
      const { manifest, slot } = where;
      const file = `${policyFile}.witness`;
      try {
        const run = decodeWinfenceRun(readFileSync(policyFile), manifest.protectedPaths);
        writeRequest(file, {
          ...run,
          requestId: `${run.requestId.slice(0, 110)}-w${randomBytes(3).toString('hex')}`,
          program: normalizeWinPath(win32.join(systemRoot(), 'System32', 'cmd.exe')),
          args: ['/d', '/c', 'rem'],
        }, manifest);
      } catch (err) {
        return { ran: false, reason: `the witness request cannot be written (${(err as Error).message})`, timedOut: false };
      }
      try {
        return await runWitness(manifest.launcher.path, hullArgs(manifest, slot, ['launch', file]));
      } finally {
        try { rmSync(file, { force: true }); } catch { /* swept with run/fence at the next daemon start */ }
      }
    },

    resolve(requestId) {
      return resolveIn(deps.slots?.slotOf(requestId) ?? null, requestId);
    },

    jobState(slot, requestId) {
      const resolved = resolveIn(slot, requestId);
      if (resolved.kind === 'unreachable') return 'unreachable';
      if (resolved.kind === 'never-seen') return 'empty';
      const { state, empty } = resolved.entry;
      if (state === 'exited' || state === 'failed') return 'empty';
      // Killed is recorded before the job drains; only empty=yes frees the slot.
      if (state === 'killed' && empty === true) return 'empty';
      return 'running';
    },

    bind(policyFile, binding) {
      const launch = launches.get(policyFile);
      if (!launch) throw new Error(`no launch was prepared for ${basename(policyFile)}`);
      const where = located(launch.slot);
      try {
        if (typeof where === 'string') throw new Error(where);
        const { manifest, slot } = where;
        // The request file names eight characters of the mission; its full id decides who runs in the General's slot.
        const general = isGeneral(binding.missionId);
        const generalSlot = deps.settings().generalSlot;
        if (generalSlot !== undefined && general !== (slot.id === generalSlot)) {
          throw new SlotLaunchRefusal(
            general
              ? `this launch of the General got the worker slot ${slot.id}, not the General's slot ${generalSlot}`
              : `this launch got the General's slot ${generalSlot}, but its mission is not the General's`,
            'start the mission again; the General runs only in its own slot, every other mission only in a worker slot',
          );
        }
        // The set of MCP scripts this launch starts from stays until it is over, whatever a later launch publishes.
        const reach = reachOf(manifest, slot, (dir) => { launch.runtimeId = win32.basename(dir); });
        // The mission's own folder (P16d-10): it is in this slot or the launch does not run, and the
        // slot account's own sign-in is put where the mission's CLI reads it.
        const holders = slotsHoldingMission(slotsOf(manifest, general), binding.missionId, slotFs);
        const elsewhere = holders.find((holder) => holder.id !== slot.id);
        if (elsewhere) {
          throw new SlotLaunchRefusal(
            `this mission keeps its own folder in the worker slot ${elsewhere.id}, and this launch got ${slot.id}`,
            'start the mission again; it runs in the slot its folder is in',
          );
        }
        if (binding.home) {
          const own = normalizeWinPath(slotMissionHomeRoot(slot.root, binding.missionId)).toUpperCase();
          if (!normalizeWinPath(binding.home.dir).toUpperCase().startsWith(`${own}${win32.sep}`)) {
            throw new SlotLaunchRefusal(
              `the folder this launch's configuration was written into (${binding.home.dir}) is not the mission's folder in the worker slot ${slot.id}`,
              'start the mission again; its folder is made in the slot it runs in',
            );
          }
          for (const signIn of binding.home.signIns) exposeSlotSignIn({ ...signIn, home: binding.home.dir }, reach, slotFs, fileExists, warn);
          if (binding.home.configDir) seedSlotMissionHome(binding.home.dir, binding.home.configDir.seed, slotFs);
        }
        const configDir = binding.home?.configDir ? { env: binding.home.configDir.env, dir: binding.home.dir } : undefined;
        const plan = prepareSlotLaunch({
          ...binding, args: launch.run.args, scripts: holders.length > 0 || binding.home !== undefined, ...(configDir ? { configDir } : {}),
          ...(launch.gitIdentity ? { gitIdentity: launch.gitIdentity } : {}),
          ...(launch.fallbackGitIdentity ? { fallbackGitIdentity: launch.fallbackGitIdentity } : {}),
        }, reach, slotFs, warn);
        launch.inDir = plan.inDir;
        // The mission's names win over the daemon's own environment, whatever their case; the fence's own
        // (incl. slot package caches under `<slot>\cache`) win over both.
        const { env: childEnv } = winfenceEnv(
          launch.run.env,
          { names: Object.keys(launch.run.env), prefixes: [] },
          windowsAccountChildEnv(normalizeWinPath(slot.root), plan.env),
        );
        launch.run = { ...launch.run, args: plan.args, env: childEnv };
        // Holds the mission's token: under the Timon home like every request, removed when the launch is over.
        writeRequest(policyFile, launch.run, manifest);
      } catch (err) {
        // Nothing was launched: the slot is free again at once, and no request stays behind.
        launches.delete(policyFile);
        deps.slots?.abandon(launch.slot, launch.requestId);
        try { rmSync(policyFile, { force: true }); } catch { /* swept with run/fence at the next daemon start */ }
        // Copies made before the refusal go too; what resists is swept by the next launch in the slot.
        try { if (typeof where !== 'string') clearSlotMirrors(where.slot.root, slotFs); } catch { /* best effort */ }
        throw err;
      }
    },

    release(policyFile) {
      const launch = launches.get(policyFile);
      if (!launch) return;
      launches.delete(policyFile);
      if (launch.inDir) {
        const where = located(launch.slot);
        // Only `in\`: the mission's own folder stays for its next turn (P16d-10).
        if (typeof where !== 'string') clearSlotMirrors(where.slot.root, slotFs);
      }
      // Refused while the job still drains: the admission source settles it later.
      deps.slots?.release(launch.slot, launch.requestId);
    },

    missionHome(missionId, pluginId, mode) {
      const manifest = readManifest();
      if (!manifest) return null;
      const site = (slot: WindowsFenceManifest['slots'][number], dir: string): WinfenceMissionHome => ({
        slot, dir, reach: reachOf(manifest, slot), cacheDir: win32.join(normalizeWinPath(slot.root), 'cache', SLOT_PROVIDER_CACHE_DIR),
      });
      const holders = slotsHoldingMission(slotsOf(manifest, isGeneral(missionId)), missionId, slotFs);
      if (mode === 'find') {
        if (holders.length !== 1) return null;
        const dir = slotMissionHomeDir(holders[0]!.root, missionId, pluginId);
        return slotFs.kind(dir) === 'dir' ? site(holders[0]!, dir) : null;
      }
      if (holders.length > 1) {
        throw new SlotLaunchRefusal(
          `the worker slots ${holders.map((s) => s.id).join(' and ')} both hold a folder of this mission`,
          'remove the one that is not this mission\'s (<slot>\\missions\\<mission>\\home), then start the mission again',
        );
      }
      const slot = holders[0] ?? slotForNewHome(manifest, missionId);
      return site(slot, openSlotMissionHome(slot, missionId, pluginId, slotFs));
    },

    missionHomes(missionId) {
      const manifest = readManifest();
      return manifest ? listSlotMissionHomes(manifest.slots, slotFs, missionId) : [];
    },

    tidyMissionHomes(missionId) {
      const manifest = readManifest();
      if (manifest) tidySlotMissionHomes(manifest.slots, missionId, slotFs);
    },
  };

  /** One `resolve` through `slot`'s broker (default: the first configured slot). */
  function resolveIn(slotId: WorkerSlotId | null, requestId: string): WinfenceResolved {
    const where = located(slotId);
    if (typeof where === 'string') return { kind: 'unreachable', reason: where };
    const { manifest, slot } = where;
    const run = runHull(manifest.launcher.path, hullArgs(manifest, slot, ['resolve', requestId]));
    const match = run.status === 0 ? JOB_LINE.exec(run.stdout) : null;
    if (!match || match[1] !== requestId) return { kind: 'unreachable', reason: hullLine(run) };
    if (match[2] === 'unknown') return { kind: 'never-seen' };
    const emptyField = match[4];
    const empty = emptyField === 'yes' ? true : emptyField === 'no' ? false : undefined;
    return {
      kind: 'known',
      entry: {
        state: match[2] as WinfenceJobState,
        code: match[3] === '' ? null : Number(match[3]),
        ...(empty === undefined ? {} : { empty }),
      },
    };
  }
}
