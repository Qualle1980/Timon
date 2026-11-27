/**
 * P11 S4: read-only host tools — status, file_read, file_list.
 * Each test names the wrong variant it catches and drives the production effect.
 */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { createPathCheck } from '../path-guard.js';
import { ToolRegistry } from '../registry.js';
import type { ResolvedTarget } from '../types.js';
import {
  fileListEffect,
  fileListTool,
  fileReadEffect,
  fileReadTool,
  statusEffect,
  statusTool,
} from './read.js';

const WIN = process.platform === 'win32';
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'p11-s4-read-')));
after(() => { fs.rmSync(base, { recursive: true, force: true }); });
let n = 0;
function sandbox(): { root: string; outside: string } {
  const dir = path.join(base, `s${n++}`);
  const root = path.join(dir, 'root');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  return { root, outside };
}

function dirLink(target: string, link: string): string | null {
  try {
    fs.symlinkSync(target, link, WIN ? 'junction' : 'dir');
    return link;
  } catch {
    return null;
  }
}

function emptyTarget(root: string | null = null): ResolvedTarget {
  return { root, paths: [], refs: [], pathspecs: [] };
}

test('status returns ctx facts and makes zero fs/git/model calls', () => {
  // Wrong variant caught: status that touches the file system, runs git, or
  // calls a model to invent facts — the tool must only echo what ctx handed in.
  let fsCalls = 0;
  let gitCalls = 0;
  let modelCalls = 0;
  const facts = {
    missionId: 'm1',
    ownerUserId: 'u1',
    root: '/mission/root',
    agent: 'claude',
    state: 'running',
  };
  const out = statusEffect(emptyTarget(), {}, {
    facts,
    fs: {
      readFile: () => { fsCalls += 1; return Buffer.alloc(0); },
      readdir: () => { fsCalls += 1; return []; },
      lstat: () => { fsCalls += 1; return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }; },
    },
    git: async () => { gitCalls += 1; return { code: 0, stdout: '', stderr: '' }; },
    model: async () => { modelCalls += 1; return 'nope'; },
  });
  assert.deepEqual(out, facts);
  assert.equal(fsCalls, 0);
  assert.equal(gitCalls, 0);
  assert.equal(modelCalls, 0);
});

test('status and file_read reject an unknown input field via the strict schema', () => {
  // Wrong variant caught: z.object (strips unknown fields) — an extra field
  // would be dropped silently and the call would still run.
  const r = new ToolRegistry();
  r.register(statusTool);
  r.register(fileReadTool);
  assert.equal(statusTool.input.safeParse({ unexpected: true }).success, false);
  assert.equal(fileReadTool.input.safeParse({ path: 'a.txt', unexpected: true }).success, false);
  assert.equal(fileListTool.input.safeParse({ path: '.', depth: 1, extra: 1 }).success, false);
});

test('file_read uses the resolved path the guard approved, never the raw input through a junction', () => {
  // Wrong variant caught: effect opens input.path (or joins root + input.path)
  // and follows a junction out of the mission root to the outside secret.
  const { root, outside } = sandbox();
  fs.writeFileSync(path.join(root, 'safe.txt'), 'SAFE');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET');
  const link = dirLink(outside, path.join(root, 'link'));
  if (!link) {
    console.log('SKIP: could not create a directory link');
    return;
  }
  const check = createPathCheck();
  const refused = check(['link/secret.txt'], root);
  assert.equal(refused.ok, false, 'guard must refuse the outside junction path');

  const approved = check(['safe.txt'], root);
  assert.ok(approved.ok);
  const target: ResolvedTarget = {
    root,
    paths: approved.resolved,
    refs: [],
    pathspecs: [],
  };
  // Input still names the junction path; the effect must ignore it and read the resolved path.
  const out = fileReadEffect(target, { path: 'link/secret.txt' }, {});
  assert.equal(out.encoding, 'utf8');
  assert.equal(out.content, 'SAFE');
  assert.equal(out.truncated, false);
  assert.notEqual(out.content, 'SECRET');
});

test('file_read truncates an oversized file and sets the truncated flag', () => {
  // Wrong variant caught: returning the whole file (OOM / journal blow-up) or
  // truncating without telling the caller.
  const { root } = sandbox();
  const big = Buffer.alloc(300 * 1024, 0x61); // 300 KiB of 'a'
  fs.writeFileSync(path.join(root, 'big.txt'), big);
  const check = createPathCheck();
  const approved = check(['big.txt'], root);
  assert.ok(approved.ok);
  const out = fileReadEffect(
    { root, paths: approved.resolved, refs: [], pathspecs: [] },
    { path: 'big.txt' },
    {},
  );
  assert.equal(out.truncated, true);
  assert.equal(Buffer.byteLength(out.content, out.encoding === 'base64' ? 'base64' : 'utf8'), 256 * 1024);
});

/** A sparse file of `size` bytes (no disk space used), or null when the platform cannot make one. */
function sparseFile(file: string, size: number): string | null {
  try {
    fs.writeFileSync(file, '');
    if (WIN) {
      const r = spawnSync('fsutil', ['sparse', 'setflag', file], { encoding: 'utf8', windowsHide: true });
      if (r.status !== 0) return null;
    }
    fs.truncateSync(file, size);
    return file;
  } catch {
    return null;
  }
}

test('file_read of a small slice reads only that slice, never the whole file', () => {
  // Wrong variant caught: the whole file loaded (readFileSync) before the cap is
  // applied — a multi-gigabyte artifact blocks the daemon or exhausts its memory.
  const { root } = sandbox();
  const file = path.join(root, 'big.bin');
  fs.writeFileSync(file, Buffer.alloc(8 * 1024 * 1024, 0x62));
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, 'tail-marker', 0, 'utf8');
  fs.closeSync(fd);
  const check = createPathCheck();
  const approved = check(['big.bin'], root);
  assert.ok(approved.ok);
  const reads: number[] = [];
  const spy = {
    openSync: (p: string) => fs.openSync(p, 'r'),
    fstatSync: (fd: number) => fs.fstatSync(fd),
    readSync: (fd: number, buf: Buffer, off: number, len: number, pos: number) => { reads.push(len); return fs.readSync(fd, buf, off, len, pos); },
    closeSync: (fd: number) => fs.closeSync(fd),
  };
  const out = fileReadEffect({ root, paths: approved.resolved, refs: [], pathspecs: [] }, { path: 'big.bin', offset: 4, length: 7 }, { fs: spy });
  assert.equal(out.content, '-marker');
  assert.equal(out.truncated, true);
  assert.ok(reads.length > 0, 'the bytes come through the descriptor');
  assert.ok(reads.reduce((a, b) => a + b, 0) <= 7, `asked for ${reads.join('+')} bytes, at most the slice`);
});

test('file_read of a sparse file above 2 GiB returns the slice', (t) => {
  // Wrong variant caught: readFileSync of the whole file (throws ERR_FS_FILE_TOO_LARGE above 2 GiB, or loads gigabytes).
  const { root } = sandbox();
  const file = sparseFile(path.join(root, 'huge.bin'), 3 * 1024 * 1024 * 1024);
  if (!file) { t.skip('no sparse file on this platform'); return; }
  const check = createPathCheck();
  const approved = check(['huge.bin'], root);
  assert.ok(approved.ok);
  const before = process.memoryUsage().rss;
  const out = fileReadEffect({ root, paths: approved.resolved, refs: [], pathspecs: [] }, { path: 'huge.bin', offset: 1024, length: 16 });
  assert.equal(out.bytesRead, 16);
  assert.equal(out.truncated, true);
  assert.ok(process.memoryUsage().rss - before < 256 * 1024 * 1024, 'no gigabyte buffer');
});

test('file_read marks binary content as base64', () => {
  // Wrong variant caught: forcing UTF-8 on bytes with NUL, corrupting the payload.
  const { root } = sandbox();
  const bin = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x41]);
  fs.writeFileSync(path.join(root, 'x.bin'), bin);
  const check = createPathCheck();
  const approved = check(['x.bin'], root);
  assert.ok(approved.ok);
  const out = fileReadEffect(
    { root, paths: approved.resolved, refs: [], pathspecs: [] },
    { path: 'x.bin' },
    {},
  );
  assert.equal(out.encoding, 'base64');
  assert.equal(out.content, bin.toString('base64'));
  assert.equal(out.truncated, false);
});

test('file_list never follows a junction out of the root; outside links are type link without target', () => {
  // Wrong variant caught: readdir + recurse through the junction, listing
  // (or reading) files that live outside the mission root.
  const { root, outside } = sandbox();
  fs.writeFileSync(path.join(root, 'inside.txt'), 'ok');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET');
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'nested.txt'), 'n');
  const link = dirLink(outside, path.join(root, 'escape'));
  if (!link) {
    console.log('SKIP: could not create a directory link');
    return;
  }
  const check = createPathCheck();
  const approved = check(['.'], root);
  assert.ok(approved.ok);
  const out = fileListEffect(
    { root, paths: approved.resolved, refs: [], pathspecs: [] },
    { path: '.', depth: 2 },
    {},
  );
  assert.ok(out.entries.length <= 2000);
  const escape = out.entries.find((e) => e.name === 'escape' || e.path.replace(/\\/g, '/').endsWith('/escape') || e.path === 'escape');
  assert.ok(escape, `expected escape entry, got ${JSON.stringify(out.entries)}`);
  assert.equal(escape.type, 'link');
  assert.equal('target' in escape && (escape as { target?: string }).target !== undefined, false);
  const leaked = out.entries.some((e) => e.name === 'secret.txt' || e.path.includes('secret'));
  assert.equal(leaked, false);
});

test('file_list caps depth at 3 and entries at 2000', () => {
  // Wrong variant caught: unbounded recursion / listing the whole tree into the journal.
  const { root } = sandbox();
  let dir = root;
  for (let d = 0; d < 5; d++) {
    dir = path.join(dir, `d${d}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
  }
  const check = createPathCheck();
  const approved = check(['.'], root);
  assert.ok(approved.ok);
  const deep = fileListEffect(
    { root, paths: approved.resolved, refs: [], pathspecs: [] },
    { path: '.', depth: 3 },
    {},
  );
  const paths = deep.entries.map((e) => e.path.replace(/\\/g, '/'));
  assert.ok(!paths.some((p) => p.includes('d3/')), `depth 3 must not reach d3: ${paths.join(',')}`);
  assert.ok(paths.some((p) => p.includes('d2')), `depth 3 should reach d2: ${paths.join(',')}`);

  // Cap at 2000 entries.
  const flood = path.join(root, 'flood');
  fs.mkdirSync(flood);
  for (let i = 0; i < 2100; i++) {
    fs.writeFileSync(path.join(flood, `f${i}.txt`), 'x');
  }
  const floodApproved = check(['flood'], root);
  assert.ok(floodApproved.ok);
  const many = fileListEffect(
    { root, paths: floodApproved.resolved, refs: [], pathspecs: [] },
    { path: 'flood', depth: 1 },
    {},
  );
  assert.ok(many.entries.length <= 2000);
  assert.equal(many.truncated, true);
});

test('definitions register as SAFE with the expected effects', () => {
  // Wrong variant caught: registering MONITOR/ASK or a mismatched effect name.
  const r = new ToolRegistry();
  r.register(statusTool);
  r.register(fileReadTool);
  r.register(fileListTool);
  assert.equal(r.get('status', 1)?.class, 'SAFE');
  assert.equal(r.get('status', 1)?.effect, 'status');
  assert.equal(r.get('file_read', 1)?.effect, 'read');
  assert.equal(r.get('file_list', 1)?.effect, 'read');
  assert.equal(statusTool.version, 1);
  assert.equal(fileReadTool.version, 1);
  assert.equal(fileListTool.version, 1);
});
