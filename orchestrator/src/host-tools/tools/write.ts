/**
 * P11 S6: file write tools — file_write, file_delete.
 *
 * Correction 8 of the plan: a write names the content it expects to replace
 * (`expected`: absent, or the sha256 of the current bytes). That digest is
 * part of the input and therefore of the envelope digest the person approves.
 * The effect checks it again right before it acts, so a file that changed
 * while the card was open is never overwritten or deleted (`digest_changed`).
 *
 * Effects act only on the resolved target the path guard approved, and run
 * the injected path check once more on it: the resolution must still admit
 * the path and still land on the same place. Writes are atomic: the bytes go
 * to a temp file in the same directory, which then replaces the target by
 * rename (or, for a new file, by link, which fails when a file appeared).
 * A rename replaces the directory entry, so a hard link to a file outside the
 * root is never written through. Directories and links are never targets.
 */
import { randomBytes, createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { z } from 'zod';
import type { EffectContext, ToolEffectFn } from '../executor.js';
import { ToolEffectError, type PathCheck, type ToolDefinition } from '../types.js';

/** 8 MiB of input text (base64 or utf8): larger writes are not an agent tool's job. */
const MAX_CONTENT_CHARS = 8 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const sha256Schema = z.string().regex(SHA256_HEX);

// ---------------------------------------------------------------------------
// Schemas and definitions

const expectedSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('absent') }),
  z.strictObject({ kind: z.literal('sha256'), digest: sha256Schema }),
]);

const fileWriteInput = z.strictObject({
  path: z.string().min(1),
  content: z.string().max(MAX_CONTENT_CHARS),
  /** Default utf8; base64 for binary content. */
  encoding: z.enum(['utf8', 'base64']).optional(),
  /** What the file holds now: nothing, or bytes with this sha256 (lowercase hex). */
  expected: expectedSchema,
}).superRefine((v, ctx) => {
  if (v.encoding === 'base64' && !BASE64.test(v.content)) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: 'content is not canonical base64' });
  }
});
export type FileWriteInput = z.output<typeof fileWriteInput>;

export const fileWriteTool: ToolDefinition<typeof fileWriteInput> = {
  name: 'file_write',
  version: 1,
  description: 'Create or replace a file under the mission root. `expected` must name the current content (absent, or its sha256); a file that changed since is not written.',
  input: fileWriteInput,
  effect: 'write',
  class: 'ASK',
  target: (input) => ({ paths: [input.path] }),
};

const fileDeleteInput = z.strictObject({
  path: z.string().min(1),
  /** sha256 (lowercase hex) of the bytes the file holds now. */
  expected: sha256Schema,
});
export type FileDeleteInput = z.output<typeof fileDeleteInput>;

export const fileDeleteTool: ToolDefinition<typeof fileDeleteInput> = {
  name: 'file_delete',
  version: 1,
  description: 'Delete one file (never a directory) under the mission root, only if its content still has the expected sha256.',
  input: fileDeleteInput,
  effect: 'delete',
  class: 'ASK',
  target: (input) => ({ paths: [input.path] }),
};

// ---------------------------------------------------------------------------
// Effects

/** The two calls that commit a write; injectable so tests can make them fail. */
export interface WriteIo {
  rename(from: string, to: string): void;
  link(existing: string, created: string): void;
}

export interface WriteEffectOptions {
  /** The path guard; the effect re-runs it on the resolved path. Production passes the same one classify used. */
  readonly pathCheck?: PathCheck;
  readonly io?: Partial<WriteIo>;
}

export interface FileWriteOutput {
  readonly created: boolean;
  readonly bytes: number;
  readonly sha256: string;
}

export interface FileDeleteOutput {
  readonly deleted: true;
  readonly sha256: string;
}

const win = process.platform === 'win32';
const samePath = (a: string, b: string): boolean => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
const sha256Of = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

function errno(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

/** The single resolved path and root of a file call, checked again by the path guard. */
function resolvedTarget(ctx: EffectContext, pathCheck: PathCheck | undefined, tool: string): { path: string; root: string } {
  const root = ctx.target.root;
  const resolved = ctx.target.paths[0];
  if (!root || !resolved || ctx.target.paths.length !== 1) throw new Error(`${tool}: missing resolved root or path`);
  if (pathCheck) {
    const again = pathCheck([resolved], root);
    if (!again.ok) throw new ToolEffectError('path_escape', `${tool}: ${again.detail}`);
    if (again.resolved.length !== 1 || !samePath(again.resolved[0]!, resolved)) {
      throw new ToolEffectError('digest_changed', `${tool}: the path resolves elsewhere than when it was approved`);
    }
  }
  return { path: resolved, root };
}

/** sha256 of the regular file at `p`, or null when nothing is there. Links, directories, devices refuse. */
function currentDigest(p: string, tool: string): { digest: string; mode: number } | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    if (errno(e) === 'ENOENT' || errno(e) === 'ENOTDIR') return null;
    throw e;
  }
  if (st.isSymbolicLink()) throw new Error(`${tool}: the target is a link`);
  if (st.isDirectory()) throw new Error(`${tool}: the target is a directory`);
  if (!st.isFile()) throw new Error(`${tool}: the target is not a regular file`);
  return { digest: sha256Of(fs.readFileSync(p)), mode: st.mode & 0o7777 };
}

function tempNameIn(dir: string, tag: string): string {
  return nodePath.join(dir, `.timon-${tag}-${randomBytes(8).toString('hex')}.tmp`);
}

function tryUnlink(p: string): void {
  try { fs.unlinkSync(p); } catch { /* already gone */ }
}

/** Creates missing parent directories and verifies they did not land elsewhere (a link planted on the way). */
function ensureParent(dir: string, tool: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const real = fs.realpathSync.native(dir);
  if (!samePath(real, dir)) throw new ToolEffectError('path_escape', `${tool}: the parent directory resolves elsewhere`);
}

function checkExpected(current: { digest: string } | null, expected: FileWriteInput['expected'], tool: string): void {
  const ok = expected.kind === 'absent' ? current === null : current !== null && current.digest === expected.digest;
  if (!ok) throw new ToolEffectError('digest_changed', `${tool}: the file is no longer what the approval expected`);
}

async function fileWrite(ctx: EffectContext, opts: WriteEffectOptions): Promise<FileWriteOutput> {
  const input = ctx.input as FileWriteInput;
  const io: WriteIo = {
    rename: opts.io?.rename ?? ((a, b) => fs.renameSync(a, b)),
    link: opts.io?.link ?? ((a, b) => fs.linkSync(a, b)),
  };
  const { path: target } = resolvedTarget(ctx, opts.pathCheck, 'file_write');
  const data = input.encoding === 'base64' ? Buffer.from(input.content, 'base64') : Buffer.from(input.content, 'utf8');
  const before = currentDigest(target, 'file_write');
  checkExpected(before, input.expected, 'file_write');

  const dir = nodePath.dirname(target);
  ensureParent(dir, 'file_write');
  const tmp = tempNameIn(dir, 'write');
  try {
    // `wx`: exclusive create, never opens an existing file or follows a link there.
    const fd = fs.openSync(tmp, 'wx', before ? before.mode : 0o644);
    try {
      let off = 0;
      while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Last look right before the commit: the window left is the rename itself.
    checkExpected(currentDigest(target, 'file_write'), input.expected, 'file_write');
    if (input.expected.kind === 'absent') {
      try {
        io.link(tmp, target);
      } catch (e) {
        if (errno(e) === 'EEXIST') throw new ToolEffectError('digest_changed', 'file_write: a file appeared at the target');
        // A file system without hard links (FAT, some shares): rename after one more look.
        if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(errno(e) ?? '')) throw e;
        checkExpected(currentDigest(target, 'file_write'), input.expected, 'file_write');
        io.rename(tmp, target);
      }
      tryUnlink(tmp);
    } else {
      io.rename(tmp, target);
    }
  } catch (e) {
    tryUnlink(tmp);
    throw e;
  }
  return { created: before === null, bytes: data.length, sha256: sha256Of(data) };
}

async function fileDelete(ctx: EffectContext, opts: WriteEffectOptions): Promise<FileDeleteOutput> {
  const input = ctx.input as FileDeleteInput;
  const rename = opts.io?.rename ?? ((a: string, b: string) => fs.renameSync(a, b));
  const { path: target } = resolvedTarget(ctx, opts.pathCheck, 'file_delete');
  const current = currentDigest(target, 'file_delete');
  if (current === null || current.digest !== input.expected) {
    throw new ToolEffectError('digest_changed', 'file_delete: the file is no longer what the approval expected');
  }
  // Move it aside first, then judge the bytes that were actually moved.
  const aside = tempNameIn(nodePath.dirname(target), 'delete');
  rename(target, aside);
  let moved: { digest: string } | null = null;
  try {
    moved = currentDigest(aside, 'file_delete');
  } catch { /* judged below as a change */ }
  if (moved === null || moved.digest !== input.expected) {
    // Put it back unless something new took its place; never overwrite that.
    try { fs.linkSync(aside, target); tryUnlink(aside); } catch { /* left aside, named in the error */ }
    throw new ToolEffectError('digest_changed', 'file_delete: the file changed while it was being deleted');
  }
  fs.unlinkSync(aside);
  return { deleted: true, sha256: input.expected };
}

/** The effects for the executor's `deps.effects`, by tool name. */
export function createWriteEffects(opts: WriteEffectOptions = {}): { file_write: ToolEffectFn; file_delete: ToolEffectFn } {
  return {
    file_write: (ctx) => fileWrite(ctx, opts),
    file_delete: (ctx) => fileDelete(ctx, opts),
  };
}
