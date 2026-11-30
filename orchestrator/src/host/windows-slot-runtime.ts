/**
 * Timon's MCP scripts where a worker slot only reads them (P16d-11).
 *
 * A mission's CLI starts Timon's own MCP servers (`bin\*.mjs`: the permission
 * tool, the forms, the mission tools) as the slot account. Until now each
 * launch copied them into `<slot>\missions\<mission>\in\bin\`, a folder the
 * slot account writes: an agent could change the very script that asks the
 * person for a permission. They now lie in a folder provisioning made for
 * them on the worker drive:
 *
 *   <runtime>\<16 hex of SHA-256 over the scripts>\*.mjs
 *
 * The operator writes there, the worker group reads and runs, and no slot
 * account can change, delete or rename anything in it (the folder's DACL, and
 * the worker drive's root above it: `scripts/winfence/`). The folder is named
 * after its content: a daemon moved to another checkout publishes its own
 * scripts under another name and never rewrites what a running mission uses.
 * A folder no daemon uses any more is removed.
 *
 * Fails closed, with a sentence and the next step (`SlotLaunchRefusal`): no
 * runtime folder in the manifest, a folder the daemon cannot write, or one
 * whose permissions keep the slots from reading it or let anyone but SYSTEM,
 * the administrators and the operator change it. A launch never falls back to
 * a copy the slot account could edit.
 *
 * Pure but for the injected `SlotFs` and ACL reader: every path is a Windows
 * path whatever the machine the tests run on.
 */
import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { normalizeWinPath, winFold } from './windows-fence-contract.js';
import { SlotLaunchRefusal, type SlotFs } from './windows-slot-files.js';

/** A published set's folder name. */
export const RUNTIME_ID = /^[0-9a-f]{16}$/;
/** `<runtime>\.use\<id>.<pid>`: a daemon process that publishes `<id>` says so here. */
const USE_DIR = '.use';
const USE_MARK = /^([0-9a-f]{16})\.(\d{1,10})$/;

const NEXT_STEP = 'run scripts\\winfence\\move-winfence-slot-root.ps1 as administrator (it previews first, -Apply changes), then start the mission again';

export type RuntimeScripts = { readonly id: string; readonly files: ReadonlyArray<{ readonly name: string; readonly data: Buffer }> };

/** Timon's MCP scripts in `binDir` and the name their content gives them. */
export function runtimeScripts(binDir: string, fs: SlotFs): RuntimeScripts {
  const dir = normalizeWinPath(binDir);
  const names = fs.list(dir)
    .filter((name) => name.toLowerCase().endsWith('.mjs') && fs.kind(win32.join(dir, name)) === 'file')
    .sort((a, b) => (winFold(a) < winFold(b) ? -1 : winFold(a) > winFold(b) ? 1 : 0));
  const hash = createHash('sha256');
  const files = names.map((name) => {
    const data = fs.read(win32.join(dir, name));
    hash.update(`${name}\0${data.length}\0`, 'utf8').update(data);
    return { name, data };
  });
  return { id: hash.digest('hex').slice(0, 16), files };
}

/* ── The folder's permissions, read from its SDDL ───────────────────────── */

const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';
/** The SDDL short names of the two accounts that may write besides the operator. */
const SID_ALIAS: Readonly<Record<string, string>> = { SY: SYSTEM_SID, BA: ADMINISTRATORS_SID };

const RIGHT: Readonly<Record<string, number>> = {
  GA: 0x10000000, GX: 0x20000000, GW: 0x40000000, GR: 0x80000000,
  RC: 0x20000, SD: 0x10000, WD: 0x40000, WO: 0x80000,
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0,
  CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100,
};
/** Write data, append, write EA, delete child, write attributes, delete, change DACL, take ownership; generic write and all. */
const CHANGES = (0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000) >>> 0;
/** List/read data, traverse/execute, read attributes. */
const READ_AND_RUN = 0x1 | 0x20 | 0x80;

type Ace = { readonly allow: boolean; readonly flags: string; readonly mask: number; readonly sid: string };

function rightsMask(text: string): number | null {
  if (/^0x[0-9a-f]+$/i.test(text)) return Number.parseInt(text, 16) >>> 0;
  if (text.length === 0 || text.length % 2 !== 0) return null;
  let mask = 0;
  for (let i = 0; i < text.length; i += 2) {
    const bit = RIGHT[text.slice(i, i + 2).toUpperCase()];
    if (bit === undefined) return null;
    mask = (mask | bit) >>> 0;
  }
  return mask;
}

/** The DACL's entries; null when the text is no SDDL with a DACL this reader understands. */
function daclAces(sddl: string): Ace[] | null {
  const dacl = /D:([A-Z]*)((?:\([^)]*\))*)/.exec(sddl.replace(/\s+/g, ''));
  if (!dacl) return null;
  const aces: Ace[] = [];
  for (const [, body] of dacl[2]!.matchAll(/\(([^)]*)\)/g)) {
    const parts = body!.split(';');
    const mask = rightsMask(parts[2] ?? '');
    const type = (parts[0] ?? '').toUpperCase();
    // Anything but a plain allow or deny entry (an object or conditional one) is not judged, so not trusted.
    if (parts.length !== 6 || mask === null || (type !== 'A' && type !== 'D')) return null;
    const trustee = parts[5]!.toUpperCase();
    aces.push({ allow: type === 'A', flags: parts[1]!.toUpperCase(), mask, sid: SID_ALIAS[trustee] ?? trustee });
  }
  return aces;
}

const reads = (mask: number): boolean =>
  (mask & READ_AND_RUN) === READ_AND_RUN || (mask & 0x10000000) !== 0 || ((mask & 0x80000000) !== 0 && (mask & 0x20000000) !== 0);

/**
 * Why the runtime folder's permissions are not the ones a slot may run
 * Timon's scripts from, or null when they are: the worker group (or every
 * slot account) reads and runs the folder and all below it, nothing is
 * denied, and nobody but SYSTEM, the administrators and the operator may
 * change anything.
 */
export function runtimeAclProblem(
  sddl: string,
  who: { readonly operatorSid: string; readonly groupSid: string; readonly slotSids: readonly string[] },
): string | null {
  const aces = daclAces(sddl);
  if (aces === null) return 'its permissions cannot be read as a plain allow list';
  if (aces.some((ace) => !ace.allow)) return 'a deny entry on it can keep the worker accounts from reading it';
  const writers = new Set([SYSTEM_SID, ADMINISTRATORS_SID, who.operatorSid.toUpperCase()]);
  const stranger = aces.find((ace) => (ace.mask & CHANGES) !== 0 && !writers.has(ace.sid));
  if (stranger) return `${stranger.sid} may change it, and only SYSTEM, the administrators and the operator may`;
  // An entry for this folder, its subfolders and its files alike (not inherit-only).
  const covers = (sid: string): boolean => aces.some((ace) => ace.sid === sid.toUpperCase() && reads(ace.mask)
    && ace.flags.includes('OI') && ace.flags.includes('CI') && !ace.flags.includes('IO'));
  if (!covers(who.groupSid) && !(who.slotSids.length > 0 && who.slotSids.every(covers))) {
    return 'the worker accounts have no right to read and run what is in it';
  }
  return null;
}

/* ── Publishing ─────────────────────────────────────────────────────────── */

export type RuntimeAcl = { readonly sddl: string; readonly operatorSid: string };

export type SlotRuntimeDeps = {
  readonly fs: SlotFs;
  /** The folder's security descriptor and the SID the daemon runs as; null when they cannot be read. */
  acl(path: string): RuntimeAcl | null;
  /** This daemon process. */
  readonly pid: number;
  pidAlive(pid: number): boolean;
  /** Folders a launch of this process still uses, besides the one being published. */
  inUse?(): ReadonlySet<string>;
};

export type SlotRuntimeSite = {
  /** `manifest.runtime`; absent on a fence provisioned before P16d-11. */
  readonly root: string | undefined;
  readonly binDir: string;
  readonly groupSid: string;
  readonly slots: ReadonlyArray<{ readonly id: string; readonly sid: string; readonly root: string }>;
};

export interface SlotRuntime {
  /**
   * Publishes the scripts of `site.binDir` (once per content and process) and
   * answers their folder. Throws `SlotLaunchRefusal`.
   */
  publish(site: SlotRuntimeSite): string;
}

const under = (child: string, parent: string): boolean => {
  const c = winFold(normalizeWinPath(child));
  const p = winFold(normalizeWinPath(parent));
  return c === p || c.startsWith(p.endsWith(win32.sep) ? p : p + win32.sep);
};

export function createSlotRuntime(deps: SlotRuntimeDeps): SlotRuntime {
  const { fs } = deps;
  /** Runtime folders whose permissions this process found right. */
  const trusted = new Set<string>();
  /** `<root>|<id>` written and compared by this process. */
  const published = new Set<string>();

  const refuse = (reason: string, nextStep = NEXT_STEP): never => { throw new SlotLaunchRefusal(reason, nextStep); };

  const checkAcl = (root: string, site: SlotRuntimeSite): void => {
    if (trusted.has(winFold(root))) return;
    const acl = deps.acl(root);
    if (!acl) {
      refuse(`Timon cannot read the permissions of ${root}, the folder its MCP servers start from in a worker slot, so it cannot tell whether a worker account could change them`);
      return;
    }
    const problem = runtimeAclProblem(acl.sddl, { operatorSid: acl.operatorSid, groupSid: site.groupSid, slotSids: site.slots.map((slot) => slot.sid) });
    if (problem) refuse(`${root}, the folder Timon's MCP servers start from in a worker slot, is not safe to use: ${problem}`);
    trusted.add(winFold(root));
  };

  /** Removes the folders no daemon uses: every other content name without a live process's mark. */
  const sweep = (root: string, keep: string): void => {
    const useDir = win32.join(root, USE_DIR);
    const users = new Map<string, number>();
    let marks: string[] = [];
    try { marks = fs.kind(useDir) === 'dir' ? fs.list(useDir) : []; } catch { /* no marks: nothing proves a use */ }
    for (const mark of marks) {
      const match = USE_MARK.exec(mark);
      if (!match) continue;
      const [, id, pid] = match as unknown as [string, string, string];
      const own = Number(pid) === deps.pid;
      if (own ? id === keep || (deps.inUse?.().has(id) ?? false) : deps.pidAlive(Number(pid))) users.set(id, (users.get(id) ?? 0) + 1);
      else try { fs.remove(win32.join(useDir, mark)); } catch { /* the next sweep */ }
    }
    let names: string[];
    try { names = fs.list(root); } catch { return; }
    for (const name of names) {
      if (!RUNTIME_ID.test(name) || name === keep || users.has(name) || (deps.inUse?.().has(name) ?? false)) continue;
      // A link standing there is removed as an entry, never followed (`SlotFs.remove`).
      try { fs.remove(win32.join(root, name)); } catch { /* held open for a moment: the next sweep */ }
    }
  };

  return {
    publish(site) {
      if (!site.root) {
        return refuse('the worker fence has no protected folder for Timon\'s MCP servers yet (its manifest names no runtime folder), and they are no longer copied where a worker account could change them');
      }
      const root = normalizeWinPath(site.root);
      const inSlot = site.slots.find((slot) => under(root, slot.root));
      if (inSlot) return refuse(`the runtime folder ${root} lies inside the worker slot ${inSlot.id}, whose account writes there`);
      if (fs.kind(root) !== 'dir') return refuse(`the runtime folder ${root} for Timon's MCP servers is missing or is not a plain folder`);
      checkAcl(root, site);

      let scripts: RuntimeScripts;
      try { scripts = runtimeScripts(site.binDir, fs); } catch (err) {
        return refuse(`Timon cannot read its own MCP scripts in ${site.binDir} (${(err as Error).message})`, 'check the Timon installation, then start the mission again');
      }
      if (scripts.files.length === 0) return refuse(`Timon found no MCP script in ${site.binDir}`, 'check the Timon installation, then start the mission again');
      const dir = win32.join(root, scripts.id);
      const key = `${winFold(root)}|${scripts.id}`;
      if (published.has(key) && fs.kind(dir) === 'dir') return dir;
      try {
        const kind = fs.kind(dir);
        if (kind !== null && kind !== 'dir') fs.remove(dir);
        fs.mkdir(dir);
        for (const { name, data } of scripts.files) {
          const target = win32.join(dir, name);
          // Compared, not trusted: a set cut short by a crash or changed by hand is made whole again.
          if (fs.kind(target) === 'file' && fs.read(target).equals(data)) continue;
          if (fs.kind(target) !== null) fs.remove(target);
          fs.write(target, data);
        }
        fs.mkdir(win32.join(root, USE_DIR));
        fs.write(win32.join(root, USE_DIR, `${scripts.id}.${deps.pid}`), '');
      } catch (err) {
        return refuse(
          `Timon cannot write its MCP scripts into ${dir} (${(err as Error).message})`,
          `give the operator the right to change ${root} (scripts\\winfence\\move-winfence-slot-root.ps1 -Apply, as administrator), then start the mission again`,
        );
      }
      published.add(key);
      sweep(root, scripts.id);
      return dir;
    },
  };
}
