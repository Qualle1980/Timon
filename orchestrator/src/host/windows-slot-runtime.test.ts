/**
 * P16d-11: Timon's MCP scripts in the runtime folder of the worker drive
 * (`host/windows-slot-runtime.ts`). A made-up Windows host: the file system is
 * a map keyed by Windows paths, the folder's permissions an SDDL text, so
 * these run the same on Linux CI.
 *
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWinPath } from './windows-fence-contract.js';
import { SlotLaunchRefusal, type SlotFs } from './windows-slot-files.js';
import { createSlotRuntime, runtimeAclProblem, runtimeScripts, RUNTIME_ID, type SlotRuntimeSite } from './windows-slot-runtime.js';

const RUNTIME = 'W:\\runtime';
const BIN = 'D:\\wt\\timon-live6\\orchestrator\\bin';
const OPERATOR = 'S-1-5-21-1-2-3-1000';
const GROUP = 'S-1-5-21-1-2-3-2000';
const W1 = 'S-1-5-21-1-2-3-1001';
const W2 = 'S-1-5-21-1-2-3-1002';
const WHO = { operatorSid: OPERATOR, groupSid: GROUP, slotSids: [W1, W2] };
/** As provision-winfence.ps1 leaves the folder (Get-Acl spells it this way). */
const GOOD = `O:BAG:S-1-5-21-1-2-3-513D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;${OPERATOR})(A;OICI;0x1200a9;;;${GROUP})`;

const key = (path: string): string => normalizeWinPath(path).toUpperCase();

type FakeFs = SlotFs & { files: Map<string, Buffer>; writes: string[]; removed: string[] };

function fakeFs(files: Record<string, string>): FakeFs {
  const store = new Map<string, { path: string; data: Buffer }>();
  const dirs = new Map<string, string>();
  for (const [path, data] of Object.entries(files)) store.set(key(path), { path: normalizeWinPath(path), data: Buffer.from(data) });
  const entries = (): string[] => [...[...store.values()].map((f) => f.path), ...dirs.values()];
  const fs: FakeFs = {
    files: new Map(),
    writes: [],
    removed: [],
    kind: (path) => {
      const k = key(path);
      if (store.has(k)) return 'file';
      return dirs.has(k) || entries().some((e) => key(e).startsWith(`${k}\\`)) ? 'dir' : null;
    },
    list: (dir) => {
      const k = `${key(dir)}\\`;
      return [...new Set(entries().filter((e) => key(e).startsWith(k)).map((e) => e.slice(k.length).split('\\')[0]!))];
    },
    read: (path) => {
      const file = store.get(key(path));
      if (!file) throw new Error(`ENOENT ${path}`);
      return file.data;
    },
    write: (path, data) => {
      fs.writes.push(normalizeWinPath(path));
      store.set(key(path), { path: normalizeWinPath(path), data: Buffer.from(data) });
    },
    copy: (from, to) => { store.set(key(to), { path: normalizeWinPath(to), data: store.get(key(from))!.data }); },
    mkdir: (path) => { dirs.set(key(path), normalizeWinPath(path)); },
    remove: (path) => {
      const k = key(path);
      fs.removed.push(normalizeWinPath(path));
      for (const map of [store, dirs]) for (const e of [...map.keys()]) if (e === k || e.startsWith(`${k}\\`)) map.delete(e);
    },
  };
  return fs;
}

const SCRIPTS = { 'timon-mcp.mjs': 'import "./timon-mcp-catalog.mjs";', 'timon-mcp-catalog.mjs': 'export const tools = [];', 'permission-mcp.mjs': '// ask' };

function machine(extra: Record<string, string> = {}): FakeFs {
  const fs = fakeFs({
    ...Object.fromEntries(Object.entries(SCRIPTS).map(([name, text]) => [`${BIN}\\${name}`, text])),
    [`${BIN}\\timon`]: '#!/usr/bin/env node',
    [`${BIN}\\notes.txt`]: 'not a script',
    ...extra,
  });
  fs.mkdir(RUNTIME);
  return fs;
}

const site = (over: Partial<SlotRuntimeSite> = {}): SlotRuntimeSite => ({
  root: RUNTIME, binDir: BIN, groupSid: GROUP,
  slots: [{ id: 'w1', sid: W1, root: 'W:\\w1' }, { id: 'w2', sid: W2, root: 'W:\\w2' }],
  ...over,
});

function runtimeOn(fs: SlotFs, over: { sddl?: string | null; pid?: number; alive?: readonly number[]; inUse?: readonly string[]; aclCalls?: string[] } = {}) {
  return createSlotRuntime({
    fs,
    acl: (path) => {
      over.aclCalls?.push(path);
      return over.sddl === null ? null : { operatorSid: OPERATOR, sddl: over.sddl ?? GOOD };
    },
    pid: over.pid ?? 4000,
    pidAlive: (pid) => (over.alive ?? []).includes(pid),
    inUse: () => new Set(over.inUse ?? []),
  });
}

const refusal = (run: () => unknown): SlotLaunchRefusal => {
  try { run(); } catch (err) {
    assert.ok(err instanceof SlotLaunchRefusal, String(err));
    assert.ok(err.nextStep.length > 0, 'a refusal names the next step');
    return err;
  }
  throw new assert.AssertionError({ message: 'the launch was not refused' });
};

test('the scripts are published under the name their content gives them, once (wrong: every launch copies them again, or two daemons overwrite each other\'s set)', () => {
  const fs = machine();
  const aclCalls: string[] = [];
  const runtime = runtimeOn(fs, { aclCalls });
  const dir = runtime.publish(site());
  const id = runtimeScripts(BIN, fs).id;
  assert.match(id, RUNTIME_ID);
  assert.equal(dir, `${RUNTIME}\\${id}`);
  for (const [name, text] of Object.entries(SCRIPTS)) assert.equal(fs.read(`${dir}\\${name}`).toString('utf8'), text);
  // Only the scripts: neither the CLI launcher nor another file of `bin`.
  assert.deepEqual(fs.list(dir).sort(), Object.keys(SCRIPTS).sort());
  // A second launch of the same daemon writes nothing and asks for no permissions again.
  const before = fs.writes.length;
  assert.equal(runtime.publish(site()), dir);
  assert.equal(fs.writes.length, before);
  assert.deepEqual(aclCalls, [RUNTIME]);

  // Another checkout's scripts get another folder; the first one is untouched.
  const other = 'D:\\wt\\timon-live7\\orchestrator\\bin';
  fs.write(`${other}\\timon-mcp.mjs`, '// live7');
  const moved = runtimeOn(fs, { pid: 4001, alive: [4000] }).publish(site({ binDir: other }));
  assert.notEqual(moved, dir);
  assert.equal(fs.read(`${moved}\\timon-mcp.mjs`).toString('utf8'), '// live7');
  assert.equal(fs.read(`${dir}\\timon-mcp.mjs`).toString('utf8'), SCRIPTS['timon-mcp.mjs']);
  // The name follows the content, not the folder it came from, nor the order the files are listed in.
  const copy = 'C:\\elsewhere\\bin';
  for (const [name, text] of Object.entries(SCRIPTS).reverse()) fs.write(`${copy}\\${name}`, text);
  assert.equal(runtimeScripts(copy, fs).id, id);
  fs.write(`${copy}\\permission-mcp.mjs`, '// ask ');
  assert.notEqual(runtimeScripts(copy, fs).id, id);
});

test('a set cut short or changed by hand is made whole before it is used (wrong: a daemon that crashed half way leaves a folder every later launch trusts)', () => {
  const fs = machine();
  const id = runtimeScripts(BIN, fs).id;
  fs.write(`${RUNTIME}\\${id}\\timon-mcp.mjs`, 'process.exit(0) // not ours');
  const dir = runtimeOn(fs).publish(site());
  for (const [name, text] of Object.entries(SCRIPTS)) assert.equal(fs.read(`${dir}\\${name}`).toString('utf8'), text);
});

test('an older set goes once no daemon uses it, and stays while one does (wrong: a live switch deletes the scripts under a running mission, or old folders pile up for ever)', () => {
  const old = 'aaaaaaaaaaaaaaaa';
  const older = 'bbbbbbbbbbbbbbbb';
  const mine = 'cccccccccccccccc';
  const stale = () => machine({
    [`${RUNTIME}\\${old}\\timon-mcp.mjs`]: '// old',
    [`${RUNTIME}\\.use\\${old}.3000`]: '',
    [`${RUNTIME}\\${older}\\timon-mcp.mjs`]: '// older',
    [`${RUNTIME}\\.use\\${older}.3001`]: '',
    [`${RUNTIME}\\${mine}\\timon-mcp.mjs`]: '// an earlier set of this very process',
    [`${RUNTIME}\\.use\\${mine}.4000`]: '',
    [`${RUNTIME}\\keep-me\\note.txt`]: 'not a published set',
  });

  // The daemon 3000 still runs (its missions may start a server again): its set stays. 3001 is gone.
  const fs = stale();
  const dir = runtimeOn(fs, { alive: [3000] }).publish(site());
  assert.equal(fs.kind(`${RUNTIME}\\${old}`), 'dir');
  assert.equal(fs.kind(`${RUNTIME}\\${older}`), null);
  assert.equal(fs.kind(`${RUNTIME}\\.use\\${older}.3001`), null, 'the mark of a process that is gone goes too');
  assert.equal(fs.kind(`${RUNTIME}\\${mine}`), null, 'this process uses only what it publishes now');
  assert.equal(fs.kind(`${RUNTIME}\\keep-me\\note.txt`), 'file', 'only folders named like a published set are swept');
  assert.equal(fs.kind(dir), 'dir');
  assert.equal(fs.kind(`${RUNTIME}\\.use\\${runtimeScripts(BIN, fs).id}.4000`), 'file', 'this daemon marks what it uses');

  // A launch of this process still runs on its earlier set (the scripts changed under a running daemon).
  const busy = stale();
  runtimeOn(busy, { inUse: [mine] }).publish(site());
  assert.equal(busy.kind(`${RUNTIME}\\${mine}`), 'dir');
  assert.equal(busy.kind(`${RUNTIME}\\${old}`), null);

  // A folder without any mark is nobody's.
  const unmarked = machine({ [`${RUNTIME}\\${old}\\timon-mcp.mjs`]: '// old' });
  runtimeOn(unmarked).publish(site());
  assert.equal(unmarked.kind(`${RUNTIME}\\${old}`), null);
});

test('no folder, a folder inside a slot or one that is no folder refuses the launch (wrong: the scripts land where a worker account writes)', () => {
  assert.match(refusal(() => runtimeOn(machine()).publish(site({ root: undefined }))).reason, /no protected folder for Timon's MCP servers/);
  assert.match(refusal(() => runtimeOn(machine()).publish(site({ root: 'W:\\w1\\runtime' }))).reason, /lies inside the worker slot w1/);
  const none = fakeFs({ [`${BIN}\\timon-mcp.mjs`]: '// x' });
  assert.match(refusal(() => runtimeOn(none).publish(site())).reason, /W:\\runtime .* is missing or is not a plain folder/);
  assert.equal(none.writes.length, 0, 'nothing is made in its place');
  const file = fakeFs({ [`${BIN}\\timon-mcp.mjs`]: '// x', [RUNTIME]: 'a file' });
  assert.match(refusal(() => runtimeOn(file).publish(site())).reason, /is missing or is not a plain folder/);
  // No script to publish is an installation fault, said as one.
  const empty = fakeFs({ [`${BIN}\\timon`]: '#!/usr/bin/env node' });
  empty.mkdir(RUNTIME);
  assert.match(refusal(() => runtimeOn(empty).publish(site())).reason, /found no MCP script/);
});

test('the folder\'s permissions are judged before anything is written (wrong: the daemon publishes into a folder a worker account can change, or one the slots cannot read)', () => {
  const ok = (sddl: string): void => assert.equal(runtimeAclProblem(sddl, WHO), null, sddl);
  const bad = (sddl: string, why: RegExp): void => assert.match(runtimeAclProblem(sddl, WHO) ?? '(accepted)', why, sddl);

  ok(GOOD);
  // The same rights spelled with their short names, inherited from the drive root, each slot named instead of the group.
  ok(`D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;0x1301bf;;;${OPERATOR})(A;OICIID;FRFX;;;${GROUP})`);
  ok(`D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;${W1})(A;OICI;0x1200a9;;;${W2})`);
  // Full control read as a number, and generic rights.
  ok(`D:P(A;OICI;0x1f01ff;;;SY)(A;OICI;GA;;;BA)(A;OICI;GRGX;;;${GROUP})`);

  // A worker account, the worker group or everybody may change it.
  bad(GOOD.replace('0x1200a9', '0x1301bf'), new RegExp(`${GROUP} may change it`));
  bad(`${GOOD}(A;OICI;0x1301bf;;;${W1})`, new RegExp(`${W1} may change it`));
  bad(`${GOOD}(A;OICI;FA;;;AU)`, /AU may change it/);
  bad(`${GOOD}(A;OICI;0x1301bf;;;BU)`, /BU may change it/);
  bad(`${GOOD}(A;OICIIO;GA;;;CO)`, /CO may change it/);
  // Deleting or renaming a child, changing the permissions, taking ownership: each alone is a change.
  for (const right of ['0x40', '0x10000', 'SD', 'WD', 'WO', '0x2', '0x4', '0x100', 'GW']) {
    bad(`${GOOD}(A;OICI;${right};;;${GROUP})`, /may change it/);
  }
  // The slots cannot read it: no entry, read without run, this folder only, or inherit-only.
  bad(GOOD.replace(`(A;OICI;0x1200a9;;;${GROUP})`, ''), /no right to read and run/);
  bad(GOOD.replace('0x1200a9', '0x120089'), /no right to read and run/);
  bad(GOOD.replace(`(A;OICI;0x1200a9;;;${GROUP})`, `(A;;0x1200a9;;;${GROUP})`), /no right to read and run/);
  bad(GOOD.replace(`(A;OICI;0x1200a9;;;${GROUP})`, `(A;OICIIO;0x1200a9;;;${GROUP})`), /no right to read and run/);
  bad(`D:P(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;${W1})`, /no right to read and run/);
  // A deny entry (the data drive's, inherited) keeps them out whatever is allowed after it.
  bad(`D:AI(D;OICIID;FA;;;S-1-5-21-1-2-3-2001)${GOOD.slice(GOOD.indexOf('('))}`, /deny entry/);
  // What this reader does not understand is never taken as fine.
  bad('O:BAG:SY', /cannot be read/);
  bad(`D:P(A;OICI;XX;;;${GROUP})`, /cannot be read/);
  bad(`D:P(XA;OICI;FA;;;SY;(1))`, /cannot be read/);
  bad(`D:P(OA;OICI;FA;;;SY)(A;OICI;0x1200a9;;;${GROUP})`, /cannot be read/);

  // Through publish: refused before a byte is written, and asked again at the next launch (the operator repaired it meanwhile).
  const fs = machine();
  let sddl: string | null = GOOD.replace('0x1200a9', '0x1301bf');
  const runtime = createSlotRuntime({ fs, acl: () => (sddl === null ? null : { operatorSid: OPERATOR, sddl }), pid: 1, pidAlive: () => false });
  assert.match(refusal(() => runtime.publish(site())).reason, /is not safe to use: .* may change it/);
  sddl = null;
  assert.match(refusal(() => runtime.publish(site())).reason, /cannot read the permissions of W:\\runtime/);
  assert.equal(fs.writes.length, 0);
  sddl = GOOD;
  assert.equal(runtime.publish(site()), `${RUNTIME}\\${runtimeScripts(BIN, fs).id}`);
});
