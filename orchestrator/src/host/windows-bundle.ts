/**
 * Git across the account boundary of a Windows slot (P16 §2.5, slice P16d-4).
 *
 * A fenced mission runs under its own Windows account and never shares a git
 * repository with Timon. Timon hands it the base as a bundle (`in\base.bundle`)
 * and takes its result back as one (`out\result.bundle`). The result is a file
 * the mission wrote, in a folder the mission writes, so it is:
 *
 * - checked with `lstat` (no link, no junction, no reparse point, a regular
 *   file with a single name, at most `maxBytes`), opened, and compared through
 *   `fstat` with what `lstat` saw: a swap between check and open is refused;
 * - copied through THAT handle into Timon's quarantine, a new file that never
 *   replaces another;
 * - verified on the copy (`git bundle verify`, then the pack's own checksum,
 *   which `verify` does not read), and fetched from the copy into a staging
 *   repository of Timon's own, under `refs/timon/staging/<missionId>`;
 * - accepted only when that ref is the SHA the mission reported and the base
 *   is its ancestor.
 *
 * Every git call runs with the daemon's neutral `-c` (`git-neutral.ts`): no
 * hooks, no fsmonitor, no editor or pager, whatever the repository's or the
 * global configuration says. Not wired yet: the dispatcher and the worktree
 * code use it from P16d-5 on.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync, writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fixedGitConfig, gitScanArgs, neutralGitCall, neutralGitEnv, parseGitConfigList } from './git-neutral.js';

export type BundleImportCode =
  | 'bad_input'
  | 'not_regular'
  | 'reparse'
  | 'too_large'
  | 'swapped'
  | 'quarantine_exists'
  | 'copy_failed'
  | 'verify_failed'
  | 'fetch_failed'
  | 'sha_mismatch'
  | 'base_not_ancestor';

export type ImportResult =
  | { ok: true; sha: string; ref: string; /** The ref held the SHA already: nothing was fetched. */ reused: boolean }
  | { ok: false; code: BundleImportCode; reason: string };

export type ImportOptions = {
  /** `out\result.bundle` in the slot: written by the mission. */
  source: string;
  missionId: string;
  /** The SHA the mission reported. */
  expectedSha: string;
  baseSha: string;
  /** The branch inside the bundle. */
  branch: string;
  maxBytes: number;
  /** Timon's own folder; the copy lands at `<quarantineDir>/<missionId>.bundle`. */
  quarantineDir: string;
  /** Timon's own repository, created bare when missing. */
  stagingRepo: string;
};

type GitResult = { code: number; stdout: string; stderr: string };

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MISSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/;
const COPY_CHUNK = 1024 * 1024;

function spawnGit(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): GitResult {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') || (r.error?.message ?? '') };
}

/**
 * Git in a repository a mission may have written (the user's repository the
 * base comes from): its configuration is scanned and neutralized exactly as
 * for every other daemon git call.
 */
function repoGit(args: string[], repo: string): GitResult {
  let entries = null;
  const scan = gitScanArgs(args);
  if (scan) {
    const scanEnv = neutralGitEnv(process.env);
    let scoped = true;
    let r = spawnGit(scan.scoped, repo, scanEnv);
    if (r.code !== 0) {
      scoped = false;
      r = spawnGit(scan.plain, repo, scanEnv);
    }
    if (r.code !== 0) return { code: 1, stdout: '', stderr: `git configuration scan failed: ${r.stderr.trim()}` };
    entries = parseGitConfigList(r.stdout, scoped);
  }
  const call = neutralGitCall(args, entries, process.env, { cwd: repo });
  if ('refused' in call) return { code: 1, stdout: '', stderr: call.refused };
  return spawnGit(call.args, repo, call.env);
}

/**
 * Git in Timon's own staging repository, reading Timon's own quarantine copy:
 * the fixed neutral `-c` (no hooks, no fsmonitor). The file transport opens
 * for the fetch only: its source is the quarantine copy, a regular file Timon
 * created, which git reads as a bundle and never as a repository.
 */
function stagingGit(args: string[], stagingRepo: string, options: { fileTransport?: boolean } = {}): GitResult {
  const config = [...fixedGitConfig(), ...(options.fileTransport ? ['protocol.file.allow=always'] : [])];
  return spawnGit(['--no-pager', ...config.flatMap((pair) => ['-c', pair]), '--git-dir', stagingRepo, ...args], stagingRepo, neutralGitEnv(process.env));
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0]?.slice(0, 300) ?? '';
}

function validMissionId(id: string): boolean {
  return MISSION_ID.test(id) && !id.endsWith('.lock') && id.length <= 128;
}

/**
 * `git bundle create <inDir>/base.bundle <baseRef>` in the user's repository.
 * The SHA is read back from the bundle written, so a ref that moves meanwhile
 * cannot make the two disagree.
 */
export function createBaseBundle(options: { repo: string; baseRef: string; inDir: string; missionId: string }): { path: string; baseSha: string } {
  const { repo, baseRef, inDir, missionId } = options;
  if (!validMissionId(missionId)) throw new Error(`base bundle refused: bad mission id "${missionId}"`);
  if (!baseRef || baseRef.startsWith('-') || /\s/.test(baseRef)) throw new Error(`base bundle refused: bad base ref "${baseRef}"`);
  mkdirSync(inDir, { recursive: true });
  const path = join(resolve(inDir), 'base.bundle');
  const created = repoGit(['bundle', 'create', '-q', path, baseRef], repo);
  if (created.code !== 0) throw new Error(`base bundle failed: ${firstLine(created.stderr)}`);
  const heads = repoGit(['bundle', 'list-heads', path], repo);
  const baseSha = heads.code === 0 ? heads.stdout.trim().split(/\s+/)[0] ?? '' : '';
  if (!SHA.test(baseSha)) throw new Error(`base bundle failed: no head in the bundle (${firstLine(heads.stderr)})`);
  return { path, baseSha };
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * The pack inside the bundle against its own trailing checksum. `git bundle
 * verify` reads the header and the prerequisites only: a flipped byte in the
 * pack, or a cut one, passes it.
 */
function packChecksumProblem(path: string): string | null {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const data = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const n = readSync(fd, data, read, size - read, read);
      if (n === 0) break;
      read += n;
    }
    const headerEnd = data.indexOf('\n\n');
    if (headerEnd < 0) return 'no bundle header';
    const header = data.subarray(0, headerEnd).toString('utf8');
    const sha256 = /^@object-format=sha256$/m.test(header);
    const hashLength = sha256 ? 32 : 20;
    const pack = data.subarray(headerEnd + 2, read);
    if (pack.length < 12 + hashLength || pack.subarray(0, 4).toString('latin1') !== 'PACK') return 'no pack after the header';
    const body = pack.subarray(0, pack.length - hashLength);
    const digest = createHash(sha256 ? 'sha256' : 'sha1').update(body).digest();
    return digest.equals(pack.subarray(pack.length - hashLength)) ? null : 'pack checksum mismatch';
  } finally {
    closeSync(fd);
  }
}

/** Copies `source` into `target` through one handle; null on success, else the refusal. */
function quarantineCopy(source: string, target: string, maxBytes: number): ImportResult | null {
  let seen;
  try {
    seen = lstatSync(source, { bigint: true });
  } catch (error) {
    return { ok: false, code: 'not_regular', reason: `result bundle missing: ${(error as NodeJS.ErrnoException).code ?? 'error'}` };
  }
  if (seen.isSymbolicLink()) return { ok: false, code: 'reparse', reason: 'result bundle is a link' };
  if (!seen.isFile()) return { ok: false, code: 'not_regular', reason: 'result bundle is not a regular file' };
  if (seen.nlink > 1n) return { ok: false, code: 'not_regular', reason: 'result bundle has more than one name' };
  if (process.platform === 'win32') {
    // A reparse point Node does not report as a link still resolves elsewhere.
    try {
      const real = realpathSync.native(source);
      const expected = join(realpathSync.native(dirname(resolve(source))), basename(source));
      if (!samePath(real, expected)) return { ok: false, code: 'reparse', reason: 'result bundle resolves elsewhere' };
    } catch {
      return { ok: false, code: 'reparse', reason: 'result bundle path does not resolve' };
    }
  }
  if (seen.size > BigInt(maxBytes)) return { ok: false, code: 'too_large', reason: `result bundle exceeds ${maxBytes} bytes` };

  let fd: number;
  try {
    fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    return { ok: false, code: 'swapped', reason: `result bundle could not be opened: ${(error as NodeJS.ErrnoException).code ?? 'error'}` };
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== seen.dev || opened.ino !== seen.ino || opened.size !== seen.size) {
      return { ok: false, code: 'swapped', reason: 'result bundle changed between check and open' };
    }
    mkdirSync(dirname(target), { recursive: true });
    let out: number;
    try {
      out = openSync(target, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return { ok: false, code: 'quarantine_exists', reason: 'quarantine copy exists already' };
      }
      return { ok: false, code: 'copy_failed', reason: `quarantine copy failed: ${(error as NodeJS.ErrnoException).code ?? 'error'}` };
    }
    const expected = Number(seen.size);
    let total = 0;
    let problem: ImportResult | null = null;
    try {
      const buffer = Buffer.alloc(COPY_CHUNK);
      for (;;) {
        const n = readSync(fd, buffer, 0, COPY_CHUNK, null);
        if (n === 0) break;
        total += n;
        if (total > expected) break;
        let written = 0;
        while (written < n) written += writeSync(out, buffer, written, n - written);
      }
      if (total !== expected) problem = { ok: false, code: 'swapped', reason: 'result bundle changed while copied' };
    } catch (error) {
      problem = { ok: false, code: 'copy_failed', reason: `quarantine copy failed: ${(error as NodeJS.ErrnoException).code ?? 'error'}` };
    } finally {
      closeSync(out);
    }
    if (problem) rmSync(target, { force: true });
    return problem;
  } finally {
    closeSync(fd);
  }
}

function refSha(stagingRepo: string, ref: string): string | null {
  const r = stagingGit(['rev-parse', '--verify', '-q', `${ref}^{commit}`], stagingRepo);
  const sha = r.stdout.trim();
  return r.code === 0 && SHA.test(sha) ? sha : null;
}

function isAncestor(stagingRepo: string, base: string, sha: string): GitResult {
  return stagingGit(['merge-base', '--is-ancestor', base, sha], stagingRepo);
}

/**
 * Imports the mission's result bundle into `refs/timon/staging/<missionId>`
 * of the staging repository. `testHooks.afterCopy` runs once the quarantine
 * copy is complete (tests only).
 */
export function importResultBundle(options: ImportOptions, testHooks: { afterCopy?: () => void } = {}): ImportResult {
  const { source, missionId, branch, maxBytes } = options;
  const expectedSha = options.expectedSha.toLowerCase();
  const baseSha = options.baseSha.toLowerCase();
  if (!validMissionId(missionId)) return { ok: false, code: 'bad_input', reason: 'bad mission id' };
  if (!SHA.test(expectedSha) || !SHA.test(baseSha)) return { ok: false, code: 'bad_input', reason: 'bad SHA' };
  if (!BRANCH.test(branch) || branch.includes('..') || branch.endsWith('.lock') || branch.endsWith('/')) {
    return { ok: false, code: 'bad_input', reason: 'bad branch name' };
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return { ok: false, code: 'bad_input', reason: 'bad size limit' };
  const stagingRepo = resolve(options.stagingRepo);
  const ref = `refs/timon/staging/${missionId}`;

  if (!existsSync(join(stagingRepo, 'HEAD'))) {
    mkdirSync(stagingRepo, { recursive: true });
    const init = spawnGit(
      ['--no-pager', ...fixedGitConfig().flatMap((pair) => ['-c', pair]), 'init', '-q', '--bare', stagingRepo],
      dirname(stagingRepo), neutralGitEnv(process.env),
    );
    if (init.code !== 0) return { ok: false, code: 'fetch_failed', reason: `staging repo init failed: ${firstLine(init.stderr)}` };
  }

  // Idempotent: a restart between import and landing finds the ref in place.
  if (refSha(stagingRepo, ref) === expectedSha) {
    const anc = isAncestor(stagingRepo, baseSha, expectedSha);
    if (anc.code !== 0) return { ok: false, code: 'base_not_ancestor', reason: 'base is not an ancestor of the result' };
    return { ok: true, sha: expectedSha, ref, reused: true };
  }

  const copy = join(resolve(options.quarantineDir), `${missionId}.bundle`);
  const copied = quarantineCopy(source, copy, maxBytes);
  if (copied) return copied;
  testHooks.afterCopy?.();

  const refuse = (code: BundleImportCode, reason: string): ImportResult => {
    stagingGit(['update-ref', '-d', ref], stagingRepo);
    rmSync(copy, { force: true });
    return { ok: false, code, reason };
  };

  const verified = stagingGit(['bundle', 'verify', '-q', copy], stagingRepo);
  if (verified.code !== 0) return refuse('verify_failed', `bundle verify failed: ${firstLine(verified.stderr)}`);
  const packProblem = packChecksumProblem(copy);
  if (packProblem) return refuse('verify_failed', `bundle verify failed: ${packProblem}`);

  const fetched = stagingGit(
    ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--quiet', copy, `+${branch}:${ref}`],
    stagingRepo, { fileTransport: true },
  );
  if (fetched.code !== 0) return refuse('fetch_failed', `bundle fetch failed: ${firstLine(fetched.stderr)}`);

  const sha = refSha(stagingRepo, ref);
  if (sha !== expectedSha) return refuse('sha_mismatch', `bundle holds ${sha ?? 'nothing'}, reported ${expectedSha}`);
  const anc = isAncestor(stagingRepo, baseSha, sha);
  if (anc.code !== 0) return refuse('base_not_ancestor', 'base is not an ancestor of the result');
  return { ok: true, sha, ref, reused: false };
}
