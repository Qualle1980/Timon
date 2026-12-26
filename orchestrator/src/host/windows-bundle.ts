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
 *   is its ancestor. The quarantine copy is removed afterwards, either way.
 *
 * A result bundle that names the base as prerequisite (`base..branch`) needs
 * the base in the staging repository: when it is missing there, it is fetched
 * first from Timon's own base bundle into `refs/timon/base/<missionId>`.
 *
 * Every git call runs with the daemon's neutral `-c` (`git-neutral.ts`): no
 * hooks, no fsmonitor, no editor or pager, whatever the repository's or the
 * global configuration says. Everything is asynchronous: the daemon's event
 * loop never waits on git or on a large file. Not wired yet: the dispatcher
 * and the worktree code use it from P16d-5 on.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, realpath, rm, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fixedGitConfig, gitScanArgs, neutralGitCall, neutralGitEnv, parseGitConfigList, type GitConfigEntry } from './git-neutral.js';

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
  /** Timon's own base bundle (`createBaseBundle`), for a result that needs the base as prerequisite. */
  baseBundle?: string;
};

type GitResult = { code: number; stdout: string; stderr: string };

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MISSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/;
const COPY_CHUNK = 1024 * 1024;
/** A bundle header longer than this is no header Timon wrote or expects. */
const MAX_HEADER = 1024 * 1024;

function spawnGit(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((done) => {
    execFile('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0;
      done({ code, stdout: stdout ?? '', stderr: (stderr ?? '') || (error ? error.message : '') });
    });
  });
}

/**
 * Git in a repository a mission may have written (the user's repository the
 * base comes from): its configuration is scanned and neutralized exactly as
 * for every other daemon git call.
 */
async function repoGit(args: string[], repo: string): Promise<GitResult> {
  let entries: GitConfigEntry[] | null = null;
  const scan = gitScanArgs(args);
  if (scan) {
    const scanEnv = neutralGitEnv(process.env);
    let scoped = true;
    let r = await spawnGit(scan.scoped, repo, scanEnv);
    if (r.code !== 0) {
      scoped = false;
      r = await spawnGit(scan.plain, repo, scanEnv);
    }
    if (r.code !== 0) return { code: 1, stdout: '', stderr: `git configuration scan failed: ${r.stderr.trim()}` };
    entries = parseGitConfigList(r.stdout, scoped);
  }
  const call = neutralGitCall(args, entries, process.env, { cwd: repo });
  if ('refused' in call) return { code: 1, stdout: '', stderr: call.refused };
  return spawnGit(call.args, repo, call.env);
}

/**
 * Git in Timon's own staging repository, reading Timon's own bundles: the
 * fixed neutral `-c` (no hooks, no fsmonitor). The file transport opens for a
 * fetch only: its source is a regular file Timon created, which git reads as
 * a bundle and never as a repository.
 */
function stagingGit(args: string[], stagingRepo: string, options: { fileTransport?: boolean } = {}): Promise<GitResult> {
  const config = [...fixedGitConfig(), ...(options.fileTransport ? ['protocol.file.allow=always'] : [])];
  return spawnGit(['--no-pager', ...config.flatMap((pair) => ['-c', pair]), '--git-dir', stagingRepo, ...args], stagingRepo, neutralGitEnv(process.env));
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0]?.slice(0, 300) ?? '';
}

function validMissionId(id: string): boolean {
  return MISSION_ID.test(id) && !id.endsWith('.lock') && id.length <= 128;
}

function errCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'error';
}

/** One ref a bundle holds, as `git bundle list-heads` names it. */
export type BundleHead = { sha: string; ref: string };

/**
 * The full ref names git may have written for `name` in a bundle, most likely
 * first: `git bundle create` records the ref the short name resolves to.
 */
function bundleNames(name: string): string[] {
  return name.startsWith('refs/') ? [name] : [`refs/heads/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`, name];
}

function findHead(heads: readonly BundleHead[], name: string): BundleHead | undefined {
  for (const full of bundleNames(name)) {
    const head = heads.find((h) => h.ref === full);
    if (head) return head;
  }
  return undefined;
}

/**
 * `git bundle create <inDir>/base.bundle <baseRef> [<alsoRef>]` in the user's
 * repository. The SHA is read back from the bundle written, so a ref that
 * moves meanwhile cannot make the two disagree.
 *
 * `alsoRef` rides along read-only: a code task clones its own branch
 * (`baseRef`) and also needs the project's base as it is now, to bring its
 * branch up to date after a conflict (live test F8, 04/12/2026: "there is no
 * ref main" in the bundle). `carried` is that ref as the bundle holds it.
 */
export async function createBaseBundle(options: { repo: string; baseRef: string; inDir: string; missionId: string; alsoRef?: string | null }): Promise<{ path: string; baseSha: string; carried: BundleHead | null }> {
  const { repo, baseRef, inDir, missionId } = options;
  if (!validMissionId(missionId)) throw new Error(`base bundle refused: bad mission id "${missionId}"`);
  if (!baseRef || baseRef.startsWith('-') || /\s/.test(baseRef)) throw new Error(`base bundle refused: bad base ref "${baseRef}"`);
  const alsoRef = options.alsoRef && options.alsoRef !== baseRef ? options.alsoRef : null;
  if (alsoRef !== null && (alsoRef.startsWith('-') || /\s/.test(alsoRef))) throw new Error(`base bundle refused: bad carried ref "${alsoRef}"`);
  await mkdir(inDir, { recursive: true });
  const path = join(resolve(inDir), 'base.bundle');
  const created = await repoGit(['bundle', 'create', '-q', path, baseRef, ...(alsoRef ? [alsoRef] : [])], repo);
  if (created.code !== 0) throw new Error(`base bundle failed: ${firstLine(created.stderr)}`);
  const listed = await repoGit(['bundle', 'list-heads', path], repo);
  const heads: BundleHead[] = listed.code !== 0 ? [] : listed.stdout.split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(([sha, ref]) => sha !== undefined && SHA.test(sha) && !!ref)
    .map(([sha, ref]) => ({ sha: sha!, ref: ref! }));
  // Alone in the bundle, the base is its only head, whatever git named it.
  const base = alsoRef === null ? heads[0] : findHead(heads, baseRef);
  if (!base) throw new Error(`base bundle failed: no head of ${baseRef} in the bundle (${firstLine(listed.stderr)})`);
  const carried = alsoRef === null ? null : findHead(heads, alsoRef) ?? null;
  if (alsoRef !== null && !carried) throw new Error(`base bundle failed: no head of ${alsoRef} in the bundle`);
  return { path, baseSha: base.sha, carried };
}

/**
 * The task's own branch in the user's repository, made by Timon before the
 * worker starts: a worker never works on the base, not even in its slot's
 * clone (the maintainer, 04/12/2026). Created at `baseRef` when missing (`update-ref`
 * with an empty old value: it never moves a branch that exists), left as it is
 * when it exists, so a repair round continues the chain's result. Returns the
 * branch's SHA.
 */
export async function ensureTaskBranch(options: { repo: string; branch: string; baseRef: string }): Promise<string> {
  const { repo, branch, baseRef } = options;
  if (!branch.startsWith('timon/task/') || !BRANCH.test(branch) || branch.includes('..') || branch.endsWith('.lock')) {
    throw new Error(`task branch refused: bad branch name "${branch}"`);
  }
  if (!baseRef || baseRef.startsWith('-') || /\s/.test(baseRef)) throw new Error(`task branch refused: bad base ref "${baseRef}"`);
  const ref = `refs/heads/${branch}`;
  const held = await repoGit(['rev-parse', '--verify', '-q', `${ref}^{commit}`], repo);
  if (held.code === 0 && SHA.test(held.stdout.trim())) return held.stdout.trim();
  const base = await repoGit(['rev-parse', '--verify', '-q', `${baseRef}^{commit}`], repo);
  const baseSha = base.stdout.trim();
  if (base.code !== 0 || !SHA.test(baseSha)) throw new Error(`task branch failed: base ${baseRef} not found`);
  const made = await repoGit(['update-ref', ref, baseSha, ''], repo);
  if (made.code !== 0) throw new Error(`task branch failed: ${firstLine(made.stderr)}`);
  return baseSha;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

type BundleHeader = { text: string; end: number };

/** The bundle header (up to and including its empty line), read in pieces. */
async function readHeader(path: string): Promise<BundleHeader | null> {
  const fh = await open(path, 'r');
  try {
    let data = Buffer.alloc(0);
    const chunk = Buffer.alloc(64 * 1024);
    while (data.length < MAX_HEADER) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, data.length);
      if (bytesRead === 0) return null;
      data = Buffer.concat([data, chunk.subarray(0, bytesRead)]);
      const at = data.indexOf('\n\n');
      if (at >= 0) return { text: data.subarray(0, at + 1).toString('utf8'), end: at + 2 };
    }
    return null;
  } finally {
    await fh.close();
  }
}

/** Prerequisite commits the header names (`-<sha> <subject>` lines). */
function prerequisites(header: BundleHeader): string[] {
  return header.text.split('\n').filter((line) => line.startsWith('-')).map((line) => line.slice(1).split(' ')[0]!.toLowerCase());
}

/**
 * The pack inside the bundle against its own trailing checksum, streamed.
 * `git bundle verify` reads the header and the prerequisites only: a flipped
 * byte in the pack, or a cut one, passes it.
 */
async function packChecksumProblem(path: string, header: BundleHeader): Promise<string | null> {
  const sha256 = /^@object-format=sha256$/m.test(header.text);
  const hashLength = sha256 ? 32 : 20;
  const hash = createHash(sha256 ? 'sha256' : 'sha1');
  let tail = Buffer.alloc(0);
  let start = Buffer.alloc(0);
  let length = 0;
  for await (const piece of createReadStream(path, { start: header.end, highWaterMark: COPY_CHUNK }) as AsyncIterable<Buffer>) {
    length += piece.length;
    if (start.length < 4) start = Buffer.concat([start, piece.subarray(0, 4 - start.length)]);
    const joined = tail.length ? Buffer.concat([tail, piece]) : piece;
    const keep = Math.min(hashLength, joined.length);
    hash.update(joined.subarray(0, joined.length - keep));
    tail = Buffer.from(joined.subarray(joined.length - keep));
  }
  if (length < 12 + hashLength || start.toString('latin1') !== 'PACK') return 'no pack after the header';
  return hash.digest().equals(tail) ? null : 'pack checksum mismatch';
}

async function closeQuietly(fh: FileHandle): Promise<void> {
  try {
    await fh.close();
  } catch {
    // Already closed or gone: nothing left to release.
  }
}

/** Copies `source` into `target` through one handle; null on success, else the refusal. */
async function quarantineCopy(source: string, target: string, maxBytes: number): Promise<ImportResult | null> {
  let seen;
  try {
    seen = await lstat(source, { bigint: true });
  } catch (error) {
    return { ok: false, code: 'not_regular', reason: `result bundle missing: ${errCode(error)}` };
  }
  if (seen.isSymbolicLink()) return { ok: false, code: 'reparse', reason: 'result bundle is a link' };
  if (!seen.isFile()) return { ok: false, code: 'not_regular', reason: 'result bundle is not a regular file' };
  if (seen.nlink > 1n) return { ok: false, code: 'not_regular', reason: 'result bundle has more than one name' };
  if (process.platform === 'win32') {
    // A reparse point Node does not report as a link still resolves elsewhere.
    try {
      const real = await realpath(source);
      const expected = join(await realpath(dirname(resolve(source))), basename(source));
      if (!samePath(real, expected)) return { ok: false, code: 'reparse', reason: 'result bundle resolves elsewhere' };
    } catch {
      return { ok: false, code: 'reparse', reason: 'result bundle path does not resolve' };
    }
  }
  if (seen.size > BigInt(maxBytes)) return { ok: false, code: 'too_large', reason: `result bundle exceeds ${maxBytes} bytes` };

  let input: FileHandle;
  try {
    input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    return { ok: false, code: 'swapped', reason: `result bundle could not be opened: ${errCode(error)}` };
  }
  try {
    const opened = await input.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== seen.dev || opened.ino !== seen.ino || opened.size !== seen.size) {
      return { ok: false, code: 'swapped', reason: 'result bundle changed between check and open' };
    }
    await mkdir(dirname(target), { recursive: true });
    let out: FileHandle;
    try {
      out = await open(target, 'wx');
    } catch (error) {
      if (errCode(error) === 'EEXIST') return { ok: false, code: 'quarantine_exists', reason: 'quarantine copy exists already' };
      return { ok: false, code: 'copy_failed', reason: `quarantine copy failed: ${errCode(error)}` };
    }
    const expected = Number(seen.size);
    let total = 0;
    let problem: ImportResult | null = null;
    try {
      const buffer = Buffer.alloc(COPY_CHUNK);
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, COPY_CHUNK, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > expected) break;
        await out.write(buffer, 0, bytesRead);
      }
      if (total !== expected) problem = { ok: false, code: 'swapped', reason: 'result bundle changed while copied' };
    } catch (error) {
      problem = { ok: false, code: 'copy_failed', reason: `quarantine copy failed: ${errCode(error)}` };
    } finally {
      await closeQuietly(out);
    }
    if (problem) await rm(target, { force: true });
    return problem;
  } finally {
    await closeQuietly(input);
  }
}

async function refSha(stagingRepo: string, ref: string): Promise<string | null> {
  const r = await stagingGit(['rev-parse', '--verify', '-q', `${ref}^{commit}`], stagingRepo);
  const sha = r.stdout.trim();
  return r.code === 0 && SHA.test(sha) ? sha : null;
}

async function hasCommit(stagingRepo: string, sha: string): Promise<boolean> {
  return (await stagingGit(['cat-file', '-e', `${sha}^{commit}`], stagingRepo)).code === 0;
}

function isAncestor(stagingRepo: string, base: string, sha: string): Promise<GitResult> {
  return stagingGit(['merge-base', '--is-ancestor', base, sha], stagingRepo);
}

/** Fetches the base from Timon's base bundle into `refs/timon/base/<missionId>`; the problem, or null. */
async function fetchBase(stagingRepo: string, baseBundle: string, baseSha: string, missionId: string): Promise<string | null> {
  const bundle = resolve(baseBundle);
  const heads = await stagingGit(['bundle', 'list-heads', bundle], stagingRepo);
  if (heads.code !== 0) return `base bundle unreadable: ${firstLine(heads.stderr)}`;
  const head = heads.stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).find(([sha]) => sha?.toLowerCase() === baseSha);
  if (!head?.[1]) return 'base bundle does not hold the base';
  const fetched = await stagingGit(
    ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--quiet', bundle, `+${head[1]}:refs/timon/base/${missionId}`],
    stagingRepo, { fileTransport: true },
  );
  return fetched.code === 0 ? null : `base fetch failed: ${firstLine(fetched.stderr)}`;
}

/**
 * Imports the mission's result bundle into `refs/timon/staging/<missionId>`
 * of the staging repository. `testHooks.afterCopy` runs once the quarantine
 * copy is complete (tests only).
 */
export async function importResultBundle(options: ImportOptions, testHooks: { afterCopy?: () => void | Promise<void> } = {}): Promise<ImportResult> {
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
  const copy = join(resolve(options.quarantineDir), `${missionId}.bundle`);

  let initialized = true;
  try {
    await stat(join(stagingRepo, 'HEAD'));
  } catch {
    initialized = false;
  }
  if (!initialized) {
    await mkdir(stagingRepo, { recursive: true });
    const init = await spawnGit(
      ['--no-pager', ...fixedGitConfig().flatMap((pair) => ['-c', pair]), 'init', '-q', '--bare', stagingRepo],
      dirname(stagingRepo), neutralGitEnv(process.env),
    );
    if (init.code !== 0) return { ok: false, code: 'fetch_failed', reason: `staging repo init failed: ${firstLine(init.stderr)}` };
  }

  // Idempotent: a restart between import and landing finds the ref in place.
  if (await refSha(stagingRepo, ref) === expectedSha) {
    await rm(copy, { force: true });
    const anc = await isAncestor(stagingRepo, baseSha, expectedSha);
    if (anc.code !== 0) return { ok: false, code: 'base_not_ancestor', reason: 'base is not an ancestor of the result' };
    return { ok: true, sha: expectedSha, ref, reused: true };
  }

  // A copy left behind by an earlier attempt of this mission is stale now.
  await rm(copy, { force: true });
  const copied = await quarantineCopy(source, copy, maxBytes);
  if (copied) return copied;
  await testHooks.afterCopy?.();

  const refuse = async (code: BundleImportCode, reason: string): Promise<ImportResult> => {
    await stagingGit(['update-ref', '-d', ref], stagingRepo);
    await rm(copy, { force: true });
    return { ok: false, code, reason };
  };

  const header = await readHeader(copy);
  if (!header) return refuse('verify_failed', 'bundle verify failed: no bundle header');
  // A result cut at the base (`base..branch`) needs the base here first.
  const needed = prerequisites(header);
  if (needed.length > 0 && !(await hasCommit(stagingRepo, baseSha))) {
    if (!options.baseBundle) return refuse('fetch_failed', 'bundle needs the base as prerequisite; it is not in the staging repo and no base bundle was given');
    const problem = await fetchBase(stagingRepo, options.baseBundle, baseSha, missionId);
    if (problem) return refuse('fetch_failed', problem);
  }

  const verified = await stagingGit(['bundle', 'verify', '-q', copy], stagingRepo);
  if (verified.code !== 0) return refuse('verify_failed', `bundle verify failed: ${firstLine(verified.stderr)}`);
  const packProblem = await packChecksumProblem(copy, header);
  if (packProblem) return refuse('verify_failed', `bundle verify failed: ${packProblem}`);

  const fetched = await stagingGit(
    ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--quiet', copy, `+${branch}:${ref}`],
    stagingRepo, { fileTransport: true },
  );
  if (fetched.code !== 0) return refuse('fetch_failed', `bundle fetch failed: ${firstLine(fetched.stderr)}`);

  const sha = await refSha(stagingRepo, ref);
  if (sha !== expectedSha) return refuse('sha_mismatch', `bundle holds ${sha ?? 'nothing'}, reported ${expectedSha}`);
  const anc = await isAncestor(stagingRepo, baseSha, sha);
  if (anc.code !== 0) return refuse('base_not_ancestor', 'base is not an ancestor of the result');
  await rm(copy, { force: true });
  return { ok: true, sha, ref, reused: false };
}
