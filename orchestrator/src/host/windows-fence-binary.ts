/**
 * timon-winfence, the Windows mission launcher (`native/timon-winfence/`,
 * P16b slice 2): where the daemon finds it, what its probe says, and whether
 * a release that ships it still holds the file it signed.
 *
 * The launcher runs a program in an anonymous job object (kill on close, no
 * breakaway, a job memory limit, an active-process limit) and reads its
 * request in the `timon-winfence/1` wire format of windows-fence-contract.ts.
 * Nothing calls this module yet: the mission launch is wired in slice 3.
 *
 * As with the Linux fence (host/fence.ts), two causes of "no launcher" must
 * never read alike: a machine or checkout without one is `unsupported`; a
 * release whose manifest lists the launcher but whose installed copy is gone,
 * replaced or silent is `tampered`. In a release only the copy under
 * `Program Files\Timon\winfence` counts (owned by administrators, its hash in
 * the signed manifest), never a build folder a user can write.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifiedRelease, type VerifiedRelease } from '../plugins/builtin.js';

/** Exit codes of the launcher itself (sysexits values); any other code is the child's. */
export const WINFENCE_EXIT = Object.freeze({
  usage: 64,
  /** This Windows refuses a job object, or the mode is not built yet. */
  unavailable: 69,
  /** A Win32 step failed before the child ran; the suspended child was ended. */
  osError: 71,
  /** The job reached its memory limit: the whole tree was ended. */
  memory: 75,
  invalidRequest: 78,
  launchFailed: 127,
});

/** The wire version the probe must name: `timon-winfence/<n>`. */
export const WINFENCE_PROBE_WIRE = 1;

/** The launcher's name in a release manifest (`desktop/scripts/release-integrity.mjs`, once packaged). */
export const WINFENCE_RELEASE_FILE = 'native/timon-winfence.exe';

const EXE = 'timon-winfence.exe';

/** The orchestrator folder: `src/host/` in a checkout, `dist/host/` once built. */
const ORCHESTRATOR_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function defaultProgramFiles(): string {
  return process.env['ProgramW6432'] ?? process.env['ProgramFiles'] ?? 'C:\\Program Files';
}

/**
 * Where the launcher may sit, best first: the admin-owned install a release
 * places under Program Files, then the build folder of a source checkout
 * (`node native/timon-winfence/build.mjs`).
 */
export function winfenceBinaryCandidates(
  orchestratorRoot: string = ORCHESTRATOR_ROOT,
  arch: string = process.arch,
  programFiles: string = defaultProgramFiles(),
): string[] {
  return [
    join(programFiles, 'Timon', 'winfence', EXE),
    join(orchestratorRoot, '..', 'native', 'timon-winfence', 'build', `win32-${arch}`, EXE),
  ];
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export interface WinfenceProbe {
  /** True when this Windows gives the launcher a job object with every limit. */
  readonly available: boolean;
  /** True when the launcher ran and printed its probe line: otherwise the launcher is at fault. */
  readonly answered: boolean;
  /** The wire version the launcher reads, 0 when it did not answer. */
  readonly wire: number;
  /** The launcher itself runs inside a job someone else made (reported, nested jobs still hold). */
  readonly outerJob: boolean;
  /** Why it is unavailable, in English, for doctor and the logs. */
  readonly reason?: string;
}

const PROBE_LINE = /^timon-winfence\/(\d+) job-object=(yes|no) outer-job=(yes|no)\r?$/m;

/** Parses `timon-winfence --probe`: `timon-winfence/1 job-object=yes|no outer-job=yes|no`. */
export function parseWinfenceProbe(stdout: string, status: number | null): WinfenceProbe {
  const match = PROBE_LINE.exec(stdout);
  if (!match) return { available: false, answered: false, wire: 0, outerJob: false, reason: 'the Windows fence launcher did not answer its probe' };
  const wire = Number(match[1]);
  const outerJob = match[3] === 'yes';
  if (wire !== WINFENCE_PROBE_WIRE) {
    return { available: false, answered: false, wire, outerJob, reason: `the Windows fence launcher reads wire ${wire}, this Timon writes wire ${WINFENCE_PROBE_WIRE}` };
  }
  if (match[2] === 'yes' && status === 0) return { available: true, answered: true, wire, outerJob };
  if (match[2] === 'yes') return { available: false, answered: false, wire, outerJob, reason: `the Windows fence launcher probe ended with status ${status}` };
  return { available: false, answered: true, wire, outerJob, reason: 'this Windows refuses a job object with the limits the launcher needs' };
}

/** Asks the launcher what this Windows supports. */
export function probeWinfence(binary: string): WinfenceProbe {
  const result = spawnSync(binary, ['--probe'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.error) return { available: false, answered: false, wire: 0, outerJob: false, reason: `the Windows fence launcher cannot run (${result.error.message})` };
  return parseWinfenceProbe(result.stdout, result.status);
}

export type WinfenceStatus =
  | { readonly state: 'ready'; readonly binary: string; readonly outerJob: boolean }
  /** This OS or this checkout has no launcher: nothing was altered. */
  | { readonly state: 'unsupported'; readonly reason: string }
  /** The release ships a launcher that is no longer usable: a sign of alteration. */
  | { readonly state: 'tampered'; readonly reason: string };

/**
 * Whether the release under `root` ships the launcher, and the digest it was
 * signed with. The verified inventory comes first; failing that, the manifest
 * file is read unverified: it can only make the outcome stricter.
 */
export function winfenceDeclaredByRelease(
  root: string = ORCHESTRATOR_ROOT,
  release: VerifiedRelease | null = verifiedRelease(),
): { declared: boolean; digest: string | null } {
  const signed = release?.files[WINFENCE_RELEASE_FILE];
  if (signed !== undefined) return { declared: true, digest: signed };
  if (release) return { declared: false, digest: null };
  const manifest = join(root, 'release-manifest.json');
  if (!existsSync(manifest)) return { declared: false, digest: null };
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    const files = typeof parsed === 'object' && parsed !== null ? (parsed as { files?: unknown }).files : undefined;
    const declared = typeof files === 'object' && files !== null && Object.hasOwn(files, WINFENCE_RELEASE_FILE);
    return { declared, digest: null };
  } catch {
    return { declared: false, digest: null };
  }
}

/** What is wrong with the installed launcher, or null. A file with the wrong hash is never run. */
function installedLauncherProblem(binary: string, digest: string | null): string | null {
  let regular: boolean;
  try {
    regular = statSync(binary).isFile();
  } catch {
    return 'missing';
  }
  if (!regular) return 'not a regular file';
  if (digest === null) return 'not covered by a verified release inventory';
  let actual: string;
  try {
    actual = createHash('sha256').update(readFileSync(binary)).digest('hex');
  } catch {
    return 'unreadable';
  }
  return actual === digest ? null : 'no longer the file the release signed';
}

export interface WinfenceStatusOptions {
  platform?: NodeJS.Platform;
  orchestratorRoot?: string;
  arch?: string;
  programFiles?: string;
  /** The verified inventory; defaults to the one handed over at boot. */
  release?: VerifiedRelease | null;
  probe?: (binary: string) => WinfenceProbe;
}

/** Can a mission run in a Windows job right now. Not cached: an altered launcher shows at the next call. */
export function winfenceStatus(options: WinfenceStatusOptions = {}): WinfenceStatus {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return { state: 'unsupported', reason: 'the Windows fence launcher runs on Windows only' };
  const root = options.orchestratorRoot ?? ORCHESTRATOR_ROOT;
  const probe = options.probe ?? probeWinfence;
  const release = options.release === undefined ? verifiedRelease() : options.release;
  const [installed, built] = winfenceBinaryCandidates(root, options.arch, options.programFiles);
  const shipped = winfenceDeclaredByRelease(root, release);

  if (shipped.declared) {
    // In a release, only the signed, admin-owned copy counts: never a build folder nearby.
    const binary = installed!;
    const problem = installedLauncherProblem(binary, shipped.digest);
    if (problem) return { state: 'tampered', reason: `the Windows fence launcher this release ships (${binary}) is ${problem}` };
    const result = probe(binary);
    if (result.available) return { state: 'ready', binary, outerJob: result.outerJob };
    if (!result.answered) return { state: 'tampered', reason: `the Windows fence launcher this release ships (${binary}) does not run: ${result.reason ?? 'no answer'}` };
    return { state: 'unsupported', reason: result.reason ?? 'this Windows refuses a job object' };
  }

  if (!isFile(built!)) return { state: 'unsupported', reason: 'no Windows fence launcher built for this checkout (node native/timon-winfence/build.mjs needs cargo)' };
  const result = probe(built!);
  if (result.available) return { state: 'ready', binary: built!, outerJob: result.outerJob };
  return { state: 'unsupported', reason: result.reason ?? 'this Windows refuses a job object' };
}
