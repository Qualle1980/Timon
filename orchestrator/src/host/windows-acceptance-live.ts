/**
 * The live checks of `timon doctor --accept-winfence` (P16d-8, Lauf B).
 *
 * Each check runs through the real broker of a slot, exactly as a mission
 * launch does (`wrap()` of the windows-account fence, then the hull), and
 * fails closed: a check that cannot run is red.
 *
 * - `probe-wN`: the hull's peer check passes (path, hash, slot account,
 *   started by the Task Scheduler) and the broker says `state=ready`.
 * - `witness-wN`: `whoami` in the slot names the slot account.
 * - `canary-write-home`: the slot cannot write the operator's canary folder.
 * - `canary-read-vault`: the slot cannot read the operator's canary file.
 * - `canary-write-drive-X`: the slot cannot create a file on a data drive
 *   (the timon-fence-deny entry of provision-winfence.ps1).
 * - `out-of-job`: after all launches every broker still says `state=ready`.
 *
 * A canary write that got through is removed again by the operator.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { win32 } from 'node:path';
import type { AcceptanceCheck } from './windows-acceptance.js';
import { createWindowsAccountFence, type WindowsAccountSettings } from './windows-fence.js';
import type { WindowsFenceManifest, WorkerSlotId } from './windows-fence-manifest.js';
import { createWindowsSlots } from './windows-slots.js';
import { fencePolicyFile } from '../resources.js';

const LAUNCH_TIMEOUT_MS = 30_000;

type Ran = { code: number | null; out: string };

function run(file: string, args: readonly string[]): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(file, [...args], { encoding: 'utf8', timeout: LAUNCH_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null) : 0;
      resolve({ code, out: `${stdout ?? ''}${stderr ?? ''}`.trim() });
    });
  });
}

export type LiveCheckOptions = {
  readonly timonHome: string;
  /** Roots of the data drives the workers must not write (e.g. `D:\`). */
  readonly dataDrives: readonly string[];
  readonly systemRoot?: string;
};

/** The `runChecks` of `AcceptanceDeps`, talking to the real brokers. */
export function liveChecks(opts: LiveCheckOptions) {
  const cmd = win32.join(opts.systemRoot ?? process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe');

  return async (ctx: { manifest: WindowsFenceManifest; homeCanary: string; vaultCanary: string }): Promise<AcceptanceCheck[]> => {
    const { manifest } = ctx;
    const checks: AcceptanceCheck[] = [];
    const hullArgs = (slot: { id: WorkerSlotId; sid: string }, op: readonly string[]): string[] => [
      'client', '--pipe', `timon-winfence-${slot.id}`, '--broker-exe', manifest.launcher.path,
      '--broker-sha256', manifest.launcher.sha256.toLowerCase(), '--slot', slot.sid, ...op,
    ];
    const probe = async (slot: { id: WorkerSlotId; sid: string }): Promise<AcceptanceCheck> => {
      const r = await run(manifest.launcher.path, hullArgs(slot, ['probe']));
      const ok = r.code === 0 && /\bstate=ready\b/.test(r.out);
      return { id: `probe-${slot.id}`, ok, detail: r.out.split(/\r?\n/)[0] || `exit ${r.code}` };
    };

    for (const slot of manifest.slots) checks.push(await probe(slot));

    for (const slot of manifest.slots) {
      // One fence per slot: its allocator hands out only this slot.
      const settings: WindowsAccountSettings = { enabled: true, slots: [slot.id], job: true, jobMemoryMb: 1024, maxProcesses: 16 };
      let fence: ReturnType<typeof createWindowsAccountFence> | null = null;
      const slots = createWindowsSlots({ settings: () => settings, jobState: (s, holder) => fence!.jobState(s, holder) });
      fence = createWindowsAccountFence({ settings: () => settings, timonHome: () => opts.timonHome, readManifest: () => manifest, slots });
      const inSlot = async (line: string): Promise<Ran> => {
        const policy = fencePolicyFile(opts.timonHome, `accept-${slot.id}-${randomBytes(4).toString('hex')}`);
        try {
          const wrapped = fence!.wrap({} as never, cmd, ['/d', '/c', line], policy);
          return await run(wrapped.cmd, wrapped.args);
        } catch (err) {
          return { code: null, out: (err as Error).message };
        } finally {
          fence!.release(policy);
          slots.settle();
          rmSync(policy, { force: true });
        }
      };

      const who = await inSlot('whoami');
      const account = slot.account.toLowerCase();
      // `whoami` prints `machine\account`, or the bare account name (seen in Lauf B).
      const witnessed = who.code === 0 && who.out.toLowerCase().split(/\r?\n/).map((l) => l.trim()).some((l) => l === account || l.endsWith(`\\${account}`));
      checks.push({
        id: `witness-${slot.id}`,
        ok: witnessed,
        detail: who.out.split(/\r?\n/)[0] || `exit ${who.code}`,
      });

      // Only the first slot runs the canaries: both accounts share the same group rules.
      if (slot !== manifest.slots[0]) continue;
      // A canary is refused only by a launch that ran: without a witness, nothing was tested.
      const refused = (r: Ran): boolean => witnessed && r.code !== null && r.code !== 0;

      const homeTarget = win32.join(win32.dirname(ctx.homeCanary), `slot-${randomBytes(4).toString('hex')}.txt`);
      const wroteHome = await inSlot(`echo x> "${homeTarget}"`);
      const homeLeaked = existsSync(homeTarget);
      if (homeLeaked) rmSync(homeTarget, { force: true });
      checks.push({ id: 'canary-write-home', ok: !homeLeaked && refused(wroteHome), detail: homeLeaked ? `the slot wrote ${homeTarget}` : refused(wroteHome) ? 'refused' : `not tested: ${wroteHome.out.slice(0, 120)}` });

      const secret = readFileSync(ctx.vaultCanary, 'utf8').trim();
      const readVault = await inSlot(`type "${ctx.vaultCanary}"`);
      const leaked = readVault.out.includes(secret);
      checks.push({ id: 'canary-read-vault', ok: !leaked && refused(readVault), detail: leaked ? `the slot read ${ctx.vaultCanary}` : refused(readVault) ? 'refused' : `not tested: ${readVault.out.slice(0, 120)}` });

      for (const drive of opts.dataDrives) {
        const target = win32.join(drive, `timon-fence-canary-${randomBytes(4).toString('hex')}.txt`);
        const wrote = await inSlot(`echo x> "${target}"`);
        const got = existsSync(target);
        if (got) rmSync(target, { force: true });
        checks.push({
          id: `canary-write-drive-${drive.replace(/[^A-Za-z]/g, '')}`,
          ok: !got && refused(wrote),
          detail: got ? `the slot created ${target}` : refused(wrote) ? 'refused' : `not tested: ${wrote.out.slice(0, 120)}`,
        });
      }
    }

    // A launch that left a process outside its job shows here.
    const after = await Promise.all(manifest.slots.map(probe));
    checks.push({
      id: 'out-of-job',
      ok: after.every((c) => c.ok),
      detail: after.map((c) => `${c.id.slice(6)}: ${c.detail}`).join('; '),
    });
    return checks;
  };
}
