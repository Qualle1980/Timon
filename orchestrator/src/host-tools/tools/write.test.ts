/**
 * P11 S6: file write tools — file_write, file_delete.
 *
 * Each test names the wrong variant it catches and drives the production
 * effect on a real temp directory. Two tests go end to end through
 * createExecutor (S5) with the real journal, registry and path guard and a
 * fake approval card.
 */
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';

// Isolate TIMON_HOME before journal.ts pulls in db.ts.
import '../../test-home.js';

const { createHostToolJournal } = await import('../journal.js');
const { createExecutor } = await import('../executor.js');
const { createPathCheck } = await import('../path-guard.js');
const { ToolRegistry } = await import('../registry.js');
const { classify } = await import('../classify.js');
const { ToolEffectError } = await import('../types.js');
const { fileWriteTool, fileDeleteTool, createWriteEffects } = await import('./write.js');
import type { ApprovalOutcome, ApprovalRequest, EffectContext } from '../executor.js';
import type { ResolvedTarget, ToolCallRequest } from '../types.js';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'p11-s6-write-')));
after(() => { fs.rmSync(base, { recursive: true, force: true }); });
let n = 0;

function freshRoot(): string {
  const root = path.join(base, `r${n++}`);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const pathCheck = createPathCheck();
const effects = createWriteEffects({ pathCheck });

/** The target classify would build: resolved by the real path guard. */
function targetFor(root: string, raw: string): ResolvedTarget {
  const r = pathCheck([raw], root);
  assert.ok(r.ok, r.ok ? '' : r.detail);
  return { root, paths: r.resolved, refs: [], pathspecs: [] };
}

function ctxFor(root: string, raw: string, input: unknown): EffectContext {
  return { missionId: 'm1', callId: `c${n++}`, input, target: targetFor(root, raw) };
}

async function rejectsWith(p: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(p, (e: unknown) => e instanceof ToolEffectError && e.code === code);
}

/** Files other than the named ones: a leftover temp file shows up here. */
function strays(dir: string, expected: readonly string[]): string[] {
  return fs.readdirSync(dir).filter((f) => !expected.includes(f));
}

test('file_write creates a new file only when expected is absent (wrong: no expected digest at all)', async () => {
  // Wrong variant caught: a write that ignores `expected` and clobbers a file
  // created after the card was shown.
  const root = freshRoot();
  const out = await effects.file_write(ctxFor(root, 'new.txt', { path: 'new.txt', content: 'one\n', expected: { kind: 'absent' } }));
  assert.equal(fs.readFileSync(path.join(root, 'new.txt'), 'utf8'), 'one\n');
  assert.deepEqual((out as { sha256: string }).sha256, sha('one\n'));
  // Same call again: the file exists now, `absent` no longer holds.
  await rejectsWith(effects.file_write(ctxFor(root, 'new.txt', { path: 'new.txt', content: 'two\n', expected: { kind: 'absent' } })), 'digest_changed');
  assert.equal(fs.readFileSync(path.join(root, 'new.txt'), 'utf8'), 'one\n');
  assert.deepEqual(strays(root, ['new.txt']), []);
});

test('file_write with a stale sha256 writes nothing (wrong: digest checked only before the card)', async () => {
  // Wrong variant caught: the expected digest compared at classification time
  // only, so a file changed between card and effect is overwritten.
  const root = freshRoot();
  const file = path.join(root, 'a.txt');
  fs.writeFileSync(file, 'v1\n');
  const stale = sha('v1\n');
  fs.writeFileSync(file, 'SENTINEL changed after approval\n');
  await rejectsWith(effects.file_write(ctxFor(root, 'a.txt', { path: 'a.txt', content: 'v2\n', expected: { kind: 'sha256', digest: stale } })), 'digest_changed');
  assert.equal(fs.readFileSync(file, 'utf8'), 'SENTINEL changed after approval\n');
  // The right digest writes.
  await effects.file_write(ctxFor(root, 'a.txt', { path: 'a.txt', content: 'v2\n', expected: { kind: 'sha256', digest: sha('SENTINEL changed after approval\n') } }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'v2\n');
  assert.deepEqual(strays(root, ['a.txt']), []);
});

test('file_write is atomic: a failing rename leaves the old file and no temp file (wrong: in-place write)', async () => {
  // Wrong variant caught: writeFile straight onto the target — a failure half
  // way leaves a truncated file; or a temp file left behind on failure.
  const root = freshRoot();
  const file = path.join(root, 'a.txt');
  fs.writeFileSync(file, 'old content\n');
  const broken = createWriteEffects({ pathCheck, io: { rename: () => { throw new Error('disk full'); } } });
  await assert.rejects(broken.file_write(ctxFor(root, 'a.txt', { path: 'a.txt', content: 'x'.repeat(100_000), expected: { kind: 'sha256', digest: sha('old content\n') } })));
  assert.equal(fs.readFileSync(file, 'utf8'), 'old content\n');
  assert.deepEqual(strays(root, ['a.txt']), []);
  // Same for a new file: a failing link leaves neither the target nor a temp file.
  const brokenNew = createWriteEffects({ pathCheck, io: { link: () => { throw new Error('io error'); } } });
  await assert.rejects(brokenNew.file_write(ctxFor(root, 'b.txt', { path: 'b.txt', content: 'b', expected: { kind: 'absent' } })));
  assert.ok(!fs.existsSync(path.join(root, 'b.txt')));
  assert.deepEqual(strays(root, ['a.txt']), []);
});

test('file_write replaces a hard-linked file instead of writing through the link (wrong: open(target, "w"))', async () => {
  // Wrong variant caught: writing into the existing inode — a hard link to a
  // file outside the root would carry the write out of the mission.
  const root = freshRoot();
  const outside = path.join(base, `outside-${n++}.txt`);
  fs.writeFileSync(outside, 'outside\n');
  const inside = path.join(root, 'linked.txt');
  fs.linkSync(outside, inside);
  await effects.file_write(ctxFor(root, 'linked.txt', { path: 'linked.txt', content: 'new\n', expected: { kind: 'sha256', digest: sha('outside\n') } }));
  assert.equal(fs.readFileSync(inside, 'utf8'), 'new\n');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside\n');
});

test('file_write re-runs the path check at the effect (wrong: trusts the resolved path from the card)', async () => {
  // Wrong variant caught: the effect writes the path resolved before the card
  // although the path guard no longer admits it.
  const root = freshRoot();
  const refusing = createWriteEffects({ pathCheck: () => ({ ok: false, detail: 'path #1: path resolves outside the mission root' }) });
  await rejectsWith(refusing.file_write(ctxFor(root, 'a.txt', { path: 'a.txt', content: 'x', expected: { kind: 'absent' } })), 'path_escape');
  assert.ok(!fs.existsSync(path.join(root, 'a.txt')));
  // A check that now resolves the same path elsewhere is a change as well.
  const moved = createWriteEffects({ pathCheck: (_p, r) => ({ ok: true, resolved: [path.join(r, 'elsewhere.txt')] }) });
  await rejectsWith(moved.file_write(ctxFor(root, 'a.txt', { path: 'a.txt', content: 'x', expected: { kind: 'absent' } })), 'digest_changed');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('file_write decodes base64 and refuses a directory target (wrong: utf8 only / rename over a directory)', async () => {
  const root = freshRoot();
  const bytes = Buffer.from([0, 1, 2, 255]);
  await effects.file_write(ctxFor(root, 'bin.dat', { path: 'bin.dat', content: bytes.toString('base64'), encoding: 'base64', expected: { kind: 'absent' } }));
  assert.deepEqual(fs.readFileSync(path.join(root, 'bin.dat')), bytes);
  fs.mkdirSync(path.join(root, 'dir'));
  await assert.rejects(effects.file_write(ctxFor(root, 'dir', { path: 'dir', content: 'x', expected: { kind: 'absent' } })));
  assert.ok(fs.statSync(path.join(root, 'dir')).isDirectory());
  // Schema: bad base64, a bad digest and unknown fields never reach the effect.
  assert.equal(fileWriteTool.input.safeParse({ path: 'a', content: '!!', encoding: 'base64', expected: { kind: 'absent' } }).success, false);
  assert.equal(fileWriteTool.input.safeParse({ path: 'a', content: 'x', expected: { kind: 'sha256', digest: 'abc' } }).success, false);
  assert.equal(fileWriteTool.input.safeParse({ path: 'a', content: 'x' }).success, false, 'expected is required');
  assert.equal(fileWriteTool.input.safeParse({ path: 'a', content: 'x', expected: { kind: 'absent' }, mode: 0o777 }).success, false);
});

test('file_delete refuses a directory and a stale digest (wrong: rm -r / unconditional unlink)', async () => {
  // Wrong variant caught: a delete that removes directories, or deletes a file
  // whose content changed after the card.
  const root = freshRoot();
  fs.mkdirSync(path.join(root, 'dir'));
  fs.writeFileSync(path.join(root, 'dir', 'keep.txt'), 'keep');
  await assert.rejects(effects.file_delete(ctxFor(root, 'dir', { path: 'dir', expected: sha('keep') })));
  assert.equal(fs.readFileSync(path.join(root, 'dir', 'keep.txt'), 'utf8'), 'keep');

  const file = path.join(root, 'a.txt');
  fs.writeFileSync(file, 'SENTINEL');
  await rejectsWith(effects.file_delete(ctxFor(root, 'a.txt', { path: 'a.txt', expected: sha('old') })), 'digest_changed');
  assert.equal(fs.readFileSync(file, 'utf8'), 'SENTINEL');
  assert.deepEqual(strays(root, ['dir', 'a.txt']), []);

  await effects.file_delete(ctxFor(root, 'a.txt', { path: 'a.txt', expected: sha('SENTINEL') }));
  assert.ok(!fs.existsSync(file));
  assert.deepEqual(strays(root, ['dir']), []);
  // Absent file: nothing to delete is a changed target, not a success.
  await rejectsWith(effects.file_delete(ctxFor(root, 'a.txt', { path: 'a.txt', expected: sha('SENTINEL') })), 'digest_changed');
});

test('file_delete is at least ASK and file_write is ASK (wrong: registered SAFE runs without a card)', () => {
  const registry = new ToolRegistry();
  registry.register(fileWriteTool);
  registry.register(fileDeleteTool);
  assert.equal(fileWriteTool.effect, 'write');
  assert.equal(fileDeleteTool.effect, 'delete');
  const root = freshRoot();
  for (const [tool, input] of [
    ['file_write', { path: 'x.txt', content: 'x', expected: { kind: 'absent' } }],
    ['file_delete', { path: 'x.txt', expected: sha('x') }],
  ] as const) {
    const out = classify(registry, {
      missionId: 'm1', ownerUserId: null, callId: 'c', tool, version: 1,
      schemaHash: registry.get(tool, 1)!.schemaHash, input,
    }, { root, conversionMission: false, checkPaths: pathCheck });
    assert.ok(out.ok);
    assert.equal(out.ok && out.class, 'ASK');
  }
  // .git and credentials stay BLOCK for the write tools.
  for (const p of ['.git/config', '.env']) {
    const out = classify(registry, {
      missionId: 'm1', ownerUserId: null, callId: 'c', tool: 'file_write', version: 1,
      schemaHash: registry.get('file_write', 1)!.schemaHash, input: { path: p, content: 'x', expected: { kind: 'absent' } },
    }, { root, conversionMission: false, checkPaths: pathCheck });
    assert.ok(out.ok && out.class === 'BLOCK', p);
  }
});

// ---------------------------------------------------------------------------
// End to end through createExecutor (S5)

function executorFor(root: string, answer: (r: ApprovalRequest) => Promise<ApprovalOutcome> | ApprovalOutcome) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-s6-journal-'));
  const db = new Database(path.join(dir, 'journal.db'));
  after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const journal = createHostToolJournal(db);
  journal.ensureSchema();
  const registry = new ToolRegistry();
  registry.register(fileWriteTool);
  registry.register(fileDeleteTool);
  const cards: ApprovalRequest[] = [];
  const executor = createExecutor({
    registry,
    effects: (t) => (t.name === 'file_write' || t.name === 'file_delete' ? effects[t.name] : undefined),
    missionContext: () => ({ root, conversionMission: false }),
    pathCheck,
    journal,
    requestApproval: async (r) => { cards.push(r); return answer(r); },
    isUnattended: () => false,
    hasWorktree: () => true,
    emitEvent: () => {},
    redact: (t) => t,
  });
  const req = (tool: string, input: unknown, callId: string): ToolCallRequest => ({
    missionId: 'm1', ownerUserId: 'u1', callId, tool, version: 1,
    schemaHash: registry.get(tool, 1)!.schemaHash, input,
  });
  return { executor, cards, journal, req };
}

test('executor: file changed while the card was open -> no write, sentinel unchanged (wrong: effect trusts approval)', async () => {
  // Wrong variant caught: the approval covers the call, so the effect writes
  // although the file is no longer what the person approved replacing.
  const root = freshRoot();
  const file = path.join(root, 'a.txt');
  fs.writeFileSync(file, 'approved base\n');
  const h = executorFor(root, () => {
    fs.writeFileSync(file, 'SENTINEL written while the card was open\n');
    return { kind: 'allow' };
  });
  const res = await h.executor.callTool(h.req('file_write', { path: 'a.txt', content: 'agent text\n', expected: { kind: 'sha256', digest: sha('approved base\n') } }, 'w1'));
  assert.equal(h.cards.length, 1, 'file_write is ASK: one card');
  assert.equal(res.ok, false);
  assert.equal(!res.ok && res.error.code, 'digest_changed');
  assert.equal(!res.ok && res.state, 'failed');
  assert.equal(fs.readFileSync(file, 'utf8'), 'SENTINEL written while the card was open\n');
  assert.deepEqual(strays(root, ['a.txt']), []);
  assert.equal(h.journal.get('m1', 'w1')?.state, 'failed');
});

test('executor: approved file_write and file_delete run once (wrong: no card / second run on retry)', async () => {
  const root = freshRoot();
  const h = executorFor(root, () => ({ kind: 'allow' }));
  const write = h.req('file_write', { path: 'sub/new.txt', content: 'hello\n', expected: { kind: 'absent' } }, 'w2');
  const res = await h.executor.callTool(write);
  assert.ok(res.ok, res.ok ? '' : res.error.message);
  assert.equal(fs.readFileSync(path.join(root, 'sub', 'new.txt'), 'utf8'), 'hello\n');
  // Same call id + same input: the stored result, no second card, no second effect.
  const again = await h.executor.callTool(write);
  assert.ok(again.ok);
  assert.equal(h.cards.length, 1);

  const del = await h.executor.callTool(h.req('file_delete', { path: 'sub/new.txt', expected: sha('hello\n') }, 'd1'));
  assert.ok(del.ok, del.ok ? '' : del.error.message);
  assert.equal(h.cards.length, 2, 'file_delete always opens a card');
  assert.ok(!fs.existsSync(path.join(root, 'sub', 'new.txt')));
});
