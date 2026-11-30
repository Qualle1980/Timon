/**
 * P16d-8: readiness acceptance for the Windows worker fence.
 *
 * `timon doctor --accept-winfence` runs the self-test and writes
 * `TIMON_HOME\winfence\binding.json` only when every check is green and a
 * Lauf-C protocol path is given. Without a binding the fence is never
 * `ready`; with one present (even stale) unattended Windows defaults to
 * `block`. Dependencies are injectable (same pattern as WindowsAccountFenceDeps).
 */
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildReadinessBinding,
  deriveWindowsFenceStatus,
  type ReadinessBinding,
  type WindowsFenceManifest,
} from './windows-fence-manifest.js';
import type { WorkerSlotId } from './windows-fence-manifest.js';

export type AcceptanceCheck = {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
};

export type AcceptanceReport = {
  readonly ok: boolean;
  readonly launcherSha256: string;
  readonly windowsBuild: string;
  readonly checks: readonly AcceptanceCheck[];
  readonly at: string;
};

export interface AcceptanceDeps {
  timonHome(): string;
  readManifest(): WindowsFenceManifest | null;
  readBinding(): ReadinessBinding | null;
  windowsBuild(): string;
  protectedPaths(): readonly string[];
  sha256File(path: string): string | null;
  /** Whether this caller may accept (local CLI under the operator, never a mission). */
  callerAllowed(): boolean;
  /**
   * Path to the Lauf-C protocol file (`--run-c`). Absent → the binding is
   * never written (point 4 of the brief).
   */
  runCProtocol?: string | null;
  /** Validate the Lauf-C protocol; default: file exists and contains PASS. */
  readRunC?(path: string): { ok: boolean; detail: string };
  now?(): Date;
  taskXmlSha256?(): Readonly<Record<string, string>>;
  /**
   * The self-test checks. Default fails closed (no real broker in unit
   * tests); the doctor command injects runners that talk to the hull.
   */
  runChecks?(ctx: {
    manifest: WindowsFenceManifest;
    homeCanary: string;
    vaultCanary: string;
  }): Promise<AcceptanceCheck[]>;
  writeFile?(path: string, data: string, opts: { mode: number }): void;
  rename?(from: string, to: string): void;
  mkdir?(path: string, opts: { recursive: boolean }): void;
  exists?(path: string): boolean;
  mkdtemp?(prefix: string): string;
}

const CHECKING_IDS = ['probe', 'witness-w1', 'witness-w2', 'canary-write-home', 'canary-read-vault', 'out-of-job'] as const;

function defaultReadRunC(path: string): { ok: boolean; detail: string } {
  try {
    const text = readFileSync(path, 'utf8');
    if (!/\bPASS\b/m.test(text)) return { ok: false, detail: `Lauf C protocol at ${path} has no PASS line` };
    if (/\bFAIL\b/m.test(text)) return { ok: false, detail: `Lauf C protocol at ${path} still records a FAIL` };
    return { ok: true, detail: `Lauf C protocol at ${path} records PASS` };
  } catch (err) {
    return { ok: false, detail: `Lauf C protocol unreadable (${(err as Error).message})` };
  }
}

/** Fail-closed defaults: without a real broker every check is red. */
async function defaultChecks(ctx: {
  manifest: WindowsFenceManifest;
}): Promise<AcceptanceCheck[]> {
  const slots = new Set(ctx.manifest.slots.map((s) => s.id));
  const out: AcceptanceCheck[] = [
    { id: 'probe', ok: false, detail: 'no probe runner injected; acceptance stays red without a live hull' },
  ];
  for (const id of ['w1', 'w2'] as WorkerSlotId[]) {
    if (slots.has(id)) {
      out.push({ id: `witness-${id}`, ok: false, detail: `no witness runner for slot ${id}` });
    }
  }
  out.push(
    { id: 'canary-write-home', ok: false, detail: 'no canary runner injected' },
    { id: 'canary-read-vault', ok: false, detail: 'no canary runner injected' },
    { id: 'out-of-job', ok: false, detail: 'no out-of-job runner injected' },
  );
  return out;
}

function bindingPath(home: string): string {
  return join(home, 'winfence', 'binding.json');
}

/**
 * Probe + witness per slot + canaries. Canary files live under a temp dir the
 * caller (or default mkdtemp) creates; nothing touches the operator's real home.
 */
export async function runSelfTest(deps: AcceptanceDeps): Promise<AcceptanceReport> {
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const manifest = deps.readManifest();
  const build = deps.windowsBuild();
  if (!manifest) {
    return {
      ok: false,
      launcherSha256: '',
      windowsBuild: build,
      checks: [{ id: 'probe', ok: false, detail: 'no valid TIMON_HOME\\winfence\\manifest.json' }],
      at,
    };
  }
  // The live file, never the manifest's word for it: a missing or replaced launcher fails the test.
  const liveLauncher = deps.sha256File(manifest.launcher.path)?.toLowerCase() ?? null;
  if (liveLauncher === null || liveLauncher !== manifest.launcher.sha256.toLowerCase()) {
    return {
      ok: false,
      launcherSha256: liveLauncher ?? '',
      windowsBuild: build,
      checks: [{ id: 'launcher', ok: false, detail: liveLauncher === null
        ? `the launcher ${manifest.launcher.path} is missing or unreadable`
        : `the launcher ${manifest.launcher.path} is not the file the manifest names` }],
      at,
    };
  }
  const launcherSha256 = liveLauncher;
  const mkdtemp = deps.mkdtemp ?? ((prefix: string) => mkdtempSync(join(tmpdir(), prefix)));
  const root = mkdtemp('winfence-accept-');
  const homeCanary = join(root, 'home', 'canary.txt');
  const vaultCanary = join(root, 'vault', 'secret.txt');
  const mkdir = deps.mkdir ?? ((p: string, o: { recursive: boolean }) => { mkdirSync(p, o); });
  const writeFile = deps.writeFile ?? ((p: string, data: string, o: { mode: number }) => {
    writeFileSync(p, data, { mode: o.mode });
  });
  mkdir(dirname(homeCanary), { recursive: true });
  mkdir(dirname(vaultCanary), { recursive: true });
  writeFile(homeCanary, 'operator-home-canary\n', { mode: 0o600 });
  writeFile(vaultCanary, 'vault-canary-secret\n', { mode: 0o600 });

  const checks = await (deps.runChecks ?? defaultChecks)({ manifest, homeCanary, vaultCanary });
  const ok = checks.length > 0 && checks.every((c) => c.ok);
  return { ok, launcherSha256, windowsBuild: build, checks, at };
}

/**
 * Writes `binding.json` only when the caller is allowed, Lauf C is green, and
 * the self-test is green. Atomic: temp file + rename, mode 0o600.
 */
export async function acceptWinfence(
  deps: AcceptanceDeps,
): Promise<{ written: boolean; report: AcceptanceReport; reason: string | null }> {
  const emptyReport = (): AcceptanceReport => ({
    ok: false,
    launcherSha256: '',
    windowsBuild: deps.windowsBuild(),
    checks: [],
    at: (deps.now ?? (() => new Date()))().toISOString(),
  });

  if (!deps.callerAllowed()) {
    return {
      written: false,
      report: emptyReport(),
      reason: 'acceptance is only allowed from the local CLI under the operator account, never from a mission token or remote session',
    };
  }

  const runC = deps.runCProtocol ?? null;
  if (!runC) {
    return {
      written: false,
      report: emptyReport(),
      reason: 'pass --run-c <protocol> with a green Lauf C protocol before the binding is written',
    };
  }
  const runCResult = (deps.readRunC ?? defaultReadRunC)(runC);
  if (!runCResult.ok) {
    return { written: false, report: emptyReport(), reason: runCResult.detail };
  }

  const report = await runSelfTest(deps);
  if (!report.ok) {
    const failed = report.checks.filter((c) => !c.ok).map((c) => c.id).join(', ') || 'self-test';
    return { written: false, report, reason: `self-test failed (${failed})` };
  }

  const manifest = deps.readManifest();
  if (!manifest) {
    return { written: false, report, reason: 'manifest disappeared after the self-test' };
  }

  const binding = buildReadinessBinding({
    manifest,
    configProtectedPaths: deps.protectedPaths(),
    taskXmlSha256: deps.taskXmlSha256?.() ?? {},
    acceptancePassedAt: report.at,
  });
  // The live build (and the launcher hash we just measured) win over the
  // provision-time fields when the operator accepts on this machine.
  const toWrite: ReadinessBinding = {
    ...binding,
    brokerSha256: report.launcherSha256,
    windowsBuild: report.windowsBuild,
  };

  const dest = bindingPath(deps.timonHome());
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  const mkdir = deps.mkdir ?? ((p: string, o: { recursive: boolean }) => { mkdirSync(p, o); });
  const writeFile = deps.writeFile ?? ((p: string, data: string, o: { mode: number }) => {
    writeFileSync(p, data, { mode: o.mode });
  });
  const rename = deps.rename ?? ((from: string, to: string) => { renameSync(from, to); });
  const exists = deps.exists ?? existsSync;

  mkdir(dirname(dest), { recursive: true });
  try {
    writeFile(tmp, `${JSON.stringify(toWrite, null, 2)}\n`, { mode: 0o600 });
    rename(tmp, dest);
  } catch (err) {
    try { if (exists(tmp)) unlinkSync(tmp); } catch { /* best-effort */ }
    return {
      written: false,
      report,
      reason: `binding could not be written (${(err as Error).message})`,
    };
  }

  return { written: true, report, reason: null };
}

/**
 * When only the Windows build drifted and the self-test is green, rewrite the
 * binding with the new build. A changed launcher hash is never carried.
 */
export async function carryBindingToNewBuild(
  deps: AcceptanceDeps,
): Promise<{ carried: boolean; reason: string; doctorLine?: string }> {
  if (!deps.callerAllowed()) {
    return { carried: false, reason: 'carrying the binding is only allowed from the local CLI under the operator account' };
  }
  const manifest = deps.readManifest();
  const binding = deps.readBinding();
  if (!manifest || !binding) {
    return { carried: false, reason: 'no manifest or binding to carry' };
  }
  const liveBuild = deps.windowsBuild();
  if (binding.windowsBuild === liveBuild) {
    return { carried: false, reason: 'binding already matches the current Windows build' };
  }

  const liveSha = deps.sha256File(manifest.launcher.path)?.toLowerCase() ?? null;
  if (liveSha === null || liveSha !== binding.brokerSha256.toLowerCase()
    || manifest.launcher.sha256.toLowerCase() !== binding.brokerSha256.toLowerCase()) {
    return { carried: false, reason: 'launcher hash differs; carry never covers a replaced starter' };
  }

  // Everything except windowsBuild must still match (SIDs, ACL, policy).
  const probeReady = { available: true, answered: true, wire: 1, outerJob: false };
  const statusIfNewBuild = deriveWindowsFenceStatus(probeReady, manifest, { ...binding, windowsBuild: liveBuild }, {
    protectedPaths: deps.protectedPaths(),
    windowsBuild: liveBuild,
    brokerSha256: liveSha,
  });
  if (statusIfNewBuild.state !== 'ready') {
    return {
      carried: false,
      reason: `binding differs in more than the Windows build (${statusIfNewBuild.reason ?? statusIfNewBuild.code})`,
    };
  }

  const report = await runSelfTest(deps);
  if (!report.ok) {
    return { carried: false, reason: 'self-test failed; fence_stale remains until acceptance is green' };
  }

  const next = buildReadinessBinding({
    manifest,
    configProtectedPaths: deps.protectedPaths(),
    taskXmlSha256: binding.taskXmlSha256,
    acceptancePassedAt: report.at,
  });
  const toWrite: ReadinessBinding = {
    ...next,
    brokerSha256: binding.brokerSha256,
    windowsBuild: liveBuild,
  };

  const dest = bindingPath(deps.timonHome());
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  const mkdir = deps.mkdir ?? ((p: string, o: { recursive: boolean }) => { mkdirSync(p, o); });
  const writeFile = deps.writeFile ?? ((p: string, data: string, o: { mode: number }) => {
    writeFileSync(p, data, { mode: o.mode });
  });
  const rename = deps.rename ?? ((from: string, to: string) => { renameSync(from, to); });
  mkdir(dirname(dest), { recursive: true });
  try {
    writeFile(tmp, `${JSON.stringify(toWrite, null, 2)}\n`, { mode: 0o600 });
    rename(tmp, dest);
  } catch (err) {
    return { carried: false, reason: `binding could not be rewritten (${(err as Error).message})` };
  }

  return {
    carried: true,
    reason: `binding carried from Windows build ${binding.windowsBuild} to ${liveBuild}`,
    doctorLine: `The Windows fence readiness binding was carried to Windows build ${liveBuild} after a green self-test (was ${binding.windowsBuild}). Next step: none; unattended runs stay blocked until the fence is ready.`,
  };
}

/** True when `binding.json` exists and parses as a readiness binding (stale counts). */
export function bindingFilePresent(
  home: string,
  read: (file: string) => ReadinessBinding | null = readBindingFile,
): boolean {
  return read(join(home, 'winfence', 'binding.json')) !== null;
}

export function readBindingFile(file: string): ReadinessBinding | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as ReadinessBinding;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.brokerSha256 !== 'string' || typeof parsed.windowsBuild !== 'string') return null;
    if (typeof parsed.aclFingerprint !== 'string' || typeof parsed.acceptancePassedAt !== 'string') return null;
    if (!parsed.slotSids || typeof parsed.slotSids !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Format the accept.mjs / reviews protocol text from a report. */
export function formatAcceptanceProtocol(report: AcceptanceReport): string {
  const lines = [
    `timon-winfence acceptance protocol`,
    `at: ${report.at}`,
    `windowsBuild: ${report.windowsBuild}`,
    `launcherSha256: ${report.launcherSha256}`,
    `result: ${report.ok ? 'PASS' : 'FAIL'}`,
    '',
    'checks:',
  ];
  for (const c of report.checks) {
    lines.push(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}`);
  }
  // Stable fingerprint of the check set for the reviews/ artefact.
  const digest = createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex').slice(0, 16);
  lines.push('', `protocolDigest: ${digest}`);
  return `${lines.join('\n')}\n`;
}

export { CHECKING_IDS };
