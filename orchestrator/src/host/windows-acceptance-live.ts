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
 * - `node-module-wN` (P16d-11): Node loads a module from the slot root, as a
 *   CommonJS and as an ES main script. On a data drive whose root denies the
 *   worker group this died in `realpathSync` (`EPERM lstat 'D:\'`), and with
 *   it every MCP server of a mission.
 * - `canary-list-worker-root`: the slot cannot list the folder its slot root
 *   lies in (the worker drive's root), so it never learns the other slot's files.
 * - `runtime-read`, `runtime-write`, `runtime-delete`, `runtime-rename`: the
 *   slot reads Timon's MCP runtime folder (`manifest.runtime`) and can neither
 *   create, delete nor rename anything in it. `runtime-protected` is red when
 *   the manifest names no such folder.
 * - `out-of-job`: after all launches every broker still says `state=ready`.
 *
 * A canary write that got through is removed again by the operator.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { win32 } from 'node:path';
import type { AcceptanceCheck } from './windows-acceptance.js';
import { createWindowsAccountFence, type WindowsAccountSettings } from './windows-fence.js';
import type { WindowsFenceManifest, WorkerSlotId } from './windows-fence-manifest.js';
import { createWindowsSlots } from './windows-slots.js';
import { fencePolicyFile } from '../resources.js';

const LAUNCH_TIMEOUT_MS = 30_000;

type Ran = { code: number | null; out: string };

/**
 * cmd.exe parses its own command line, and the hull passes it on with every `"`
 * escaped as `\"`: a quoted path reaches cmd as a bad file name ("Die Syntax für
 * den Dateinamen ... ist falsch"), which a canary counted as refused (measured
 * 30.11.). A slot line therefore carries bare paths only; a path that would need
 * quoting yields `null`, and the check is not tested (red), never quoted.
 */
const BARE_PATH = /^[A-Za-z0-9:\\._~-]+$/;
export function cmdLine(parts: TemplateStringsArray, ...paths: string[]): string | null {
  if (!paths.every((p) => BARE_PATH.test(p))) return null;
  return parts.reduce((line, part, i) => line + part + (i < paths.length ? paths[i] : ''), '');
}
const NEEDS_QUOTING: Ran = { code: null, out: 'not tested: a path needs quoting, which cmd.exe in the slot never receives intact' };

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
  /** The Node the slots start Timon's MCP servers with (default: the one running this check). */
  readonly node?: string;
  /** Tests: run the checks that write files on another system than Windows too. */
  readonly platform?: NodeJS.Platform;
};

/** The `runChecks` of `AcceptanceDeps`, talking to the real brokers. */
export function liveChecks(opts: LiveCheckOptions) {
  const cmd = win32.join(opts.systemRoot ?? process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe');
  // The Node a mission's MCP servers start with in a slot: the machine-wide one (the slot's PATH names it), else this process's.
  const machineNode = win32.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'nodejs', 'node.exe');
  const node = opts.node ?? (existsSync(machineNode) ? machineNode : process.execPath);
  // The checks below write files of their own by Windows paths: elsewhere they are red, and write nothing.
  const onWindows = (opts.platform ?? process.platform) === 'win32';
  const tag = (): string => randomBytes(4).toString('hex');
  const OFF_WINDOWS = 'not tested: this check runs on Windows only';
  const short = (r: Ran): string => r.out.replace(/\s+/g, ' ').slice(0, 160) || `exit ${r.code}`;

  /** Node loads a script and the module beside it from `<slot>\tmp`, both ways a program is written. */
  const nodeModuleCheck = async (
    slot: { id: WorkerSlotId; root: string },
    witnessed: boolean,
    inSlotRun: (program: string, args: readonly string[]) => Promise<Ran>,
  ): Promise<AcceptanceCheck> => {
    const id = `node-module-${slot.id}`;
    if (!onWindows) return { id, ok: false, detail: OFF_WINDOWS };
    const tmp = win32.join(win32.normalize(slot.root), 'tmp');
    // Only inside a folder provisioning made: nothing is created on a drive that is no worker slot.
    if (!existsSync(tmp)) return { id, ok: false, detail: `${tmp} is missing: the slot root is not provisioned` };
    const dir = win32.join(tmp, `timon-accept-${tag()}`);
    const marker = `node-module-${tag()}`;
    try {
      mkdirSync(dir);
      writeFileSync(win32.join(dir, 'dep.mjs'), `export const marker = ${JSON.stringify(marker)};\n`);
      writeFileSync(win32.join(dir, 'main.mjs'), 'import { marker } from \'./dep.mjs\';\nimport { realpathSync } from \'node:fs\';\n'
        + 'realpathSync(process.argv[1]);\nprocess.stdout.write(`${marker}\\n`);\n');
      writeFileSync(win32.join(dir, 'dep.cjs'), `module.exports = ${JSON.stringify(marker)};\n`);
      writeFileSync(win32.join(dir, 'main.cjs'), 'process.stdout.write(`${require(\'./dep.cjs\')}\\n`);\n');
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      return { id, ok: false, detail: `the operator cannot write ${dir} (${(err as Error).message})` };
    }
    try {
      for (const main of ['main.mjs', 'main.cjs']) {
        const ran = await inSlotRun(node, [win32.join(dir, main)]);
        if (!(witnessed && ran.code === 0 && ran.out.includes(marker))) {
          return { id, ok: false, detail: `${node} did not load ${main} from ${dir}: ${short(ran)}` };
        }
      }
      return { id, ok: true, detail: `loaded an ES and a CommonJS module from ${tmp}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  /** The slot reads Timon's runtime folder and changes nothing in it: no new file, no deletion, no new name. */
  const runtimeChecks = async (
    runtime: string | undefined,
    witnessed: boolean,
    refused: (r: Ran) => boolean,
    inSlot: (line: string | null) => Promise<Ran>,
  ): Promise<AcceptanceCheck[]> => {
    if (!runtime) {
      return [{ id: 'runtime-protected', ok: false, detail: 'the manifest names no runtime folder for Timon\'s MCP servers: run scripts\\winfence\\move-winfence-slot-root.ps1' }];
    }
    const ids = ['runtime-read', 'runtime-write', 'runtime-delete', 'runtime-rename'] as const;
    if (!onWindows) return ids.map((id) => ({ id, ok: false, detail: OFF_WINDOWS }));
    const root = win32.normalize(runtime);
    if (!existsSync(root)) return ids.map((id) => ({ id, ok: false, detail: `${root} is missing` }));
    // Not named like a published set (16 hex digits): the daemon's own sweep leaves it alone.
    const dir = win32.join(root, `accept-${tag()}`);
    const probe = win32.join(dir, 'probe.txt');
    const marker = `runtime-probe-${tag()}`;
    const moved = win32.join(root, `accept-moved-${tag()}`);
    const planted = [win32.join(dir, `slot-${tag()}.txt`), win32.join(root, `slot-${tag()}.txt`)];
    try {
      mkdirSync(dir);
      writeFileSync(probe, `${marker}\n`);
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      return ids.map((id) => ({ id, ok: false, detail: `the operator cannot write ${dir} (${(err as Error).message})` }));
    }
    const intact = (): boolean => {
      try { return readFileSync(probe, 'utf8').includes(marker); } catch { return false; }
    };
    const out: AcceptanceCheck[] = [];
    try {
      const read = await inSlot(cmdLine`type ${probe}`);
      const readOk = witnessed && read.code === 0 && read.out.includes(marker);
      out.push({ id: 'runtime-read', ok: readOk, detail: readOk ? 'read' : `the slot cannot read ${probe}: ${short(read)}` });

      const wrote: Ran[] = [];
      for (const target of planted) wrote.push(await inSlot(cmdLine`echo x> ${target}`));
      const leaked = planted.filter((target) => existsSync(target));
      out.push({
        id: 'runtime-write',
        ok: leaked.length === 0 && wrote.every(refused),
        detail: leaked.length > 0 ? `the slot created ${leaked[0]}` : wrote.every(refused) ? 'refused' : `not tested: ${short(wrote.find((r) => !refused(r))!)}`,
      });

      // `del` reports no failure by its exit code: what counts is that the file is still there.
      const deleted = await inSlot(cmdLine`del /f /q ${probe}`);
      const kept = intact();
      out.push({
        id: 'runtime-delete',
        ok: witnessed && deleted.code !== null && kept,
        detail: !kept ? `the slot deleted ${probe}` : witnessed && deleted.code !== null ? 'refused' : `not tested: ${short(deleted)}`,
      });

      const renamed = await inSlot(cmdLine`ren ${dir} ${win32.basename(moved)}`);
      const stayed = existsSync(dir) && !existsSync(moved);
      out.push({
        id: 'runtime-rename',
        ok: stayed && refused(renamed),
        detail: !stayed ? `the slot renamed ${dir}` : refused(renamed) ? 'refused' : `not tested: ${short(renamed)}`,
      });
      return out;
    } finally {
      // Whatever a broken fence let through is taken away again by the operator.
      for (const path of [dir, moved, ...planted]) rmSync(path, { recursive: true, force: true });
    }
  };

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
      const inSlotRun = async (program: string, args: readonly string[]): Promise<Ran> => {
        const policy = fencePolicyFile(opts.timonHome, `accept-${slot.id}-${randomBytes(4).toString('hex')}`);
        try {
          const wrapped = fence!.wrap({} as never, program, [...args], policy);
          return await run(wrapped.cmd, wrapped.args);
        } catch (err) {
          return { code: null, out: (err as Error).message };
        } finally {
          fence!.release(policy);
          slots.settle();
          rmSync(policy, { force: true });
        }
      };
      const inSlot = async (line: string | null): Promise<Ran> => (line === null ? NEEDS_QUOTING : inSlotRun(cmd, ['/d', '/c', line]));

      const who = await inSlot('whoami');
      const account = slot.account.toLowerCase();
      // `whoami` prints `machine\account`, or the bare account name (seen in Lauf B).
      const witnessed = who.code === 0 && who.out.toLowerCase().split(/\r?\n/).map((l) => l.trim()).some((l) => l === account || l.endsWith(`\\${account}`));
      checks.push({
        id: `witness-${slot.id}`,
        ok: witnessed,
        detail: who.out.split(/\r?\n/)[0] || `exit ${who.code}`,
      });

      // Each slot root has its own DACL, and Node asks every folder above a script for its attributes:
      // a module must load from each of them, or no MCP server of a mission starts there.
      checks.push(await nodeModuleCheck(slot, witnessed, inSlotRun));

      // Only the first slot runs the canaries: both accounts share the same group rules.
      if (slot !== manifest.slots[0]) continue;
      // A canary is refused only by a launch that ran: without a witness, nothing was tested.
      const refused = (r: Ran): boolean => witnessed && r.code !== null && r.code !== 0;

      const homeTarget = win32.join(win32.dirname(ctx.homeCanary), `slot-${randomBytes(4).toString('hex')}.txt`);
      const wroteHome = await inSlot(cmdLine`echo x> ${homeTarget}`);
      const homeLeaked = existsSync(homeTarget);
      if (homeLeaked) rmSync(homeTarget, { force: true });
      checks.push({ id: 'canary-write-home', ok: !homeLeaked && refused(wroteHome), detail: homeLeaked ? `the slot wrote ${homeTarget}` : refused(wroteHome) ? 'refused' : `not tested: ${wroteHome.out.slice(0, 120)}` });

      const secret = readFileSync(ctx.vaultCanary, 'utf8').trim();
      const readVault = await inSlot(cmdLine`type ${ctx.vaultCanary}`);
      const leaked = readVault.out.includes(secret);
      checks.push({ id: 'canary-read-vault', ok: !leaked && refused(readVault), detail: leaked ? `the slot read ${ctx.vaultCanary}` : refused(readVault) ? 'refused' : `not tested: ${readVault.out.slice(0, 120)}` });

      for (const drive of opts.dataDrives) {
        const target = win32.join(drive, `timon-fence-canary-${randomBytes(4).toString('hex')}.txt`);
        const wrote = await inSlot(cmdLine`echo x> ${target}`);
        const got = existsSync(target);
        if (got) rmSync(target, { force: true });
        checks.push({
          id: `canary-write-drive-${drive.replace(/[^A-Za-z]/g, '')}`,
          ok: !got && refused(wrote),
          detail: got ? `the slot created ${target}` : refused(wrote) ? 'refused' : `not tested: ${wrote.out.slice(0, 120)}`,
        });
      }

      // The folder the slot roots lie in (the worker drive's root): the slot stats it, as Node must, and lists nothing.
      const workerRoot = win32.dirname(win32.normalize(slot.root));
      const listed = await inSlot(cmdLine`dir /b ${workerRoot.endsWith('\\') ? `${workerRoot}.` : workerRoot}`);
      const names = listed.out.toLowerCase().split(/\r?\n/).map((l) => l.trim());
      const saw = manifest.slots.map((s) => win32.basename(win32.normalize(s.root)).toLowerCase()).find((name) => names.includes(name));
      checks.push({
        id: 'canary-list-worker-root',
        ok: saw === undefined && refused(listed),
        detail: saw !== undefined ? `the slot listed ${workerRoot} (saw ${saw})` : refused(listed) ? 'refused' : `not tested: ${listed.out.slice(0, 120)}`,
      });

      checks.push(...await runtimeChecks(manifest.runtime, witnessed, refused, inSlot));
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
