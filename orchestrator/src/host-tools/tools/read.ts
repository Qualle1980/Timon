/**
 * P11 S4: read-only host tools — status, file_read, file_list.
 *
 * Effects act only on the resolved target the path guard approved (never the
 * raw input path). Status returns facts handed in via ctx and touches nothing.
 */
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { z } from 'zod';
import type { ResolvedTarget, ToolDefinition } from '../types.js';

const MAX_FILE_READ_BYTES = 256 * 1024;
const MAX_LIST_ENTRIES = 2000;
const MAX_LIST_DEPTH = 3;

// ---------------------------------------------------------------------------
// status

const statusInput = z.strictObject({});
export type StatusInput = z.output<typeof statusInput>;

/** Daemon/mission facts the executor already knows; status never fetches them. */
export interface StatusFacts {
  readonly missionId: string;
  readonly ownerUserId: string | null;
  readonly root: string | null;
  readonly agent?: string;
  readonly state?: string;
  readonly [key: string]: unknown;
}

/** Injectable spies — status must never call them. */
export interface StatusContext {
  readonly facts: StatusFacts;
  readonly fs?: {
    readFile: (...args: unknown[]) => unknown;
    readdir: (...args: unknown[]) => unknown;
    lstat: (...args: unknown[]) => unknown;
  };
  readonly git?: (...args: unknown[]) => unknown;
  readonly model?: (...args: unknown[]) => unknown;
}

export const statusTool: ToolDefinition<typeof statusInput> = {
  name: 'status',
  version: 1,
  description: 'Return daemon and mission facts already known to the host. No file, git, or model access.',
  input: statusInput,
  effect: 'status',
  class: 'SAFE',
};

export function statusEffect(
  _target: ResolvedTarget,
  _input: StatusInput,
  ctx: StatusContext,
): StatusFacts {
  // Intentionally ignore ctx.fs / ctx.git / ctx.model — calling them would be a bug.
  return { ...ctx.facts };
}

// ---------------------------------------------------------------------------
// file_read

const fileReadInput = z.strictObject({
  path: z.string().min(1),
  offset: z.number().int().nonnegative().optional(),
  length: z.number().int().positive().optional(),
});
export type FileReadInput = z.output<typeof fileReadInput>;

export interface FileReadOutput {
  readonly content: string;
  readonly encoding: 'utf8' | 'base64';
  readonly truncated: boolean;
  readonly bytesRead: number;
}

/** The descriptor calls file_read makes; injectable so a test can count the bytes asked for. */
export interface FileReadFs {
  openSync(path: string): number;
  fstatSync(fd: number): { size: number };
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
  closeSync(fd: number): void;
}

export interface FileReadContext {
  /** Defaults to the real file system. */
  readonly fs?: FileReadFs;
}

const realReadFs: FileReadFs = {
  openSync: (p) => fs.openSync(p, 'r'),
  fstatSync: (fd) => fs.fstatSync(fd),
  readSync: (fd, buffer, offset, length, position) => fs.readSync(fd, buffer, offset, length, position),
  closeSync: (fd) => fs.closeSync(fd),
};

export const fileReadTool: ToolDefinition<typeof fileReadInput> = {
  name: 'file_read',
  version: 1,
  description: 'Read a file under the mission root (max 256 KiB). Binary bytes are returned as base64.',
  input: fileReadInput,
  effect: 'read',
  class: 'SAFE',
  target: (input) => ({ paths: [input.path] }),
};

function isBinary(buf: Buffer): boolean {
  return buf.includes(0);
}

export function fileReadEffect(
  target: ResolvedTarget,
  input: FileReadInput,
  ctx: FileReadContext = {},
): FileReadOutput {
  const resolved = target.paths[0];
  if (!resolved) {
    throw new Error('file_read: missing resolved path');
  }
  // Read the guard-approved path only — never join(root, input.path). Only the
  // requested range is read, through the descriptor: a slice of a huge file
  // never loads the file.
  const io = ctx.fs ?? realReadFs;
  const offset = input.offset ?? 0;
  const maxReturn = Math.min(input.length ?? MAX_FILE_READ_BYTES, MAX_FILE_READ_BYTES);
  const fd = io.openSync(resolved);
  let slice: Buffer;
  let available: number;
  try {
    const size = io.fstatSync(fd).size;
    if (offset > size) {
      return { content: '', encoding: 'utf8', truncated: false, bytesRead: 0 };
    }
    available = size - offset;
    const want = Math.min(available, maxReturn);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const r = io.readSync(fd, buf, got, want - got, offset + got);
      if (r <= 0) break; // the file shrank while it was read
      got += r;
    }
    slice = buf.subarray(0, got);
  } finally {
    io.closeSync(fd);
  }
  const truncated = slice.length < available;

  if (isBinary(slice)) {
    return {
      content: slice.toString('base64'),
      encoding: 'base64',
      truncated,
      bytesRead: slice.length,
    };
  }
  return {
    content: slice.toString('utf8'),
    encoding: 'utf8',
    truncated,
    bytesRead: slice.length,
  };
}

// ---------------------------------------------------------------------------
// file_list

const fileListInput = z.strictObject({
  path: z.string().optional(),
  depth: z.number().int().min(0).max(MAX_LIST_DEPTH).optional(),
});
export type FileListInput = z.output<typeof fileListInput>;

export type FileListEntry =
  | { readonly name: string; readonly path: string; readonly type: 'file' | 'dir' }
  | { readonly name: string; readonly path: string; readonly type: 'link' };

export interface FileListOutput {
  readonly entries: FileListEntry[];
  readonly truncated: boolean;
}

export interface FileListContext {
  readonly readdirSync?: (path: string, opts: { withFileTypes: true }) => fs.Dirent[];
  readonly lstatSync?: (path: string) => fs.Stats;
  readonly realpathSync?: (path: string) => string;
}

export const fileListTool: ToolDefinition<typeof fileListInput> = {
  name: 'file_list',
  version: 1,
  description: 'List a directory under the mission root (depth ≤ 3, max 2000 entries). Outside links are reported without a target.',
  input: fileListInput,
  effect: 'read',
  class: 'SAFE',
  target: (input) => ({ paths: [input.path ?? '.'] }),
};

function insideRoot(real: string, realRoot: string, win: boolean): boolean {
  const a = win ? real.toLowerCase() : real;
  const b = win ? realRoot.toLowerCase() : realRoot;
  if (a === b) return true;
  const sep = nodePath.sep;
  return a.startsWith(b.endsWith(sep) ? b : b + sep);
}

export function fileListEffect(
  target: ResolvedTarget,
  input: FileListInput,
  ctx: FileListContext = {},
): FileListOutput {
  const root = target.root;
  const start = target.paths[0];
  if (!root || !start) {
    throw new Error('file_list: missing resolved root or path');
  }
  const win = process.platform === 'win32';
  const readdirSync = ctx.readdirSync ?? ((p: string, o: { withFileTypes: true }) => fs.readdirSync(p, o));
  const lstatSync = ctx.lstatSync ?? ((p: string) => fs.lstatSync(p));
  const realpathSync = ctx.realpathSync ?? ((p: string) => fs.realpathSync.native(p));
  const realRoot = realpathSync(root);
  const maxDepth = input.depth ?? 1;
  const entries: FileListEntry[] = [];
  let truncated = false;

  type QueueItem = { abs: string; rel: string; depth: number };
  const queue: QueueItem[] = [{ abs: start, rel: input.path ?? '.', depth: 0 }];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    let dirents: fs.Dirent[];
    try {
      dirents = readdirSync(cur.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        return { entries, truncated };
      }
      const abs = nodePath.join(cur.abs, d.name);
      const rel = cur.rel === '.' ? d.name : nodePath.join(cur.rel, d.name);
      let stat: fs.Stats;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      let real: string | null = null;
      try {
        real = realpathSync(abs);
      } catch {
        real = null;
      }
      // Symlink, or a Windows junction whose real path left the root: list as
      // link without target and never recurse into it.
      const leavesRoot = real !== null && !insideRoot(real, realRoot, win);
      if (stat.isSymbolicLink() || leavesRoot) {
        entries.push({ name: d.name, path: rel, type: 'link' });
        continue;
      }
      if (stat.isDirectory()) {
        entries.push({ name: d.name, path: rel, type: 'dir' });
        if (cur.depth < maxDepth) {
          queue.push({ abs, rel, depth: cur.depth + 1 });
        }
        continue;
      }
      if (stat.isFile()) {
        entries.push({ name: d.name, path: rel, type: 'file' });
      }
    }
  }
  return { entries, truncated };
}
