/**
 * Secures a project's work without writing into the project. A throwaway repository borrows the
 * project's objects, takes a copy of its refs and builds the snapshot of the uncommitted work with its
 * own index and object store; the project's files, index, HEAD, branches and stash list are only read.
 * From there one `git bundle` goes to the backup folder, and only a bundle that unpacks into an empty
 * repository counts as secured. Nothing is uploaded.
 *
 * Never taken into the snapshot: ignored files, anything that looks like credentials (by name or by
 * content), very large files and nested repositories. They are named, so they are not thought saved.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { execFileHost } from './host/index.js';
import { sameDiskProbe } from './host/same-disk.js';
import { scanForSecrets } from './vault.js';

export const BUNDLES_KEPT = 3;
const GIT_TIMEOUT_MS = 4 * 60_000;
const FILE_MAX = 100 * 1024 * 1024;
const SCAN_MAX = 1024 * 1024;
const REPO_MAX = 5 * 1024 * 1024 * 1024;
const FREE_RESERVE = 1024 * 1024 * 1024;
const NAMED_MAX = 20;

/** Names that carry credentials by convention. An example file is not one of them. */
const SECRET_NAME = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|[^/]*\.env|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|[^/]*\.(pem|key|pfx|p12|jks|keystore|kdbx)|[^/]*(credential|secret|token|password|passwort)[^/]*\.(json|ya?ml|txt|ini|cfg|conf|csv|xml|properties)|service-account[^/]*\.json)$/i;

/** What the copy does not hold: every file left out is counted, the first `NAMED_MAX` are named. */
type Omitted = { leftOut: string[]; leftOutCount: number; ignored: number };

export type SnapshotResult =
  | ({ state: 'secured' | 'same_drive'; file: string; unchanged: boolean } & Omitted)
  | ({ state: 'failed' | 'too_large' | 'no_space'; reason: string } & Omitted);

export type SnapshotOptions = {
  slug: string;
  cwd: string;
  backupDir: string;
  now: number;
  /** Whether both lie on one physical disk; a run hands in one probe for all its projects. */
  sameDrive?: (a: string, b: string) => boolean | Promise<boolean>;
};

async function git(args: string[]): Promise<string> {
  const { stdout } = await execFileHost('git', args, { timeout: GIT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);
const nul = (text: string): string[] => text.split('\0').filter(Boolean);

/** Whether this changed or new file may go into the copy. */
function mayTake(root: string, path: string): boolean {
  if (path.endsWith('/') || SECRET_NAME.test(path)) return false;
  let stat;
  try { stat = lstatSync(join(root, path)); } catch { return true; } // deleted: the deletion is recorded
  if (stat.isDirectory() || stat.size > FILE_MAX) return false;
  if (stat.isFile() && stat.size <= SCAN_MAX) {
    const text = readFileSync(join(root, path));
    if (!text.includes(0) && scanForSecrets(text.toString('utf8')).length > 0) return false;
  }
  return true;
}

/** Paths in slices a command line can hold on every system. */
function chunks(paths: readonly string[]): string[][] {
  const out: string[][] = [];
  let size = 0;
  for (const p of paths) {
    if (out.length === 0 || size + p.length > 6000) { out.push([]); size = 0; }
    out[out.length - 1]!.push(p);
    size += p.length + 3;
  }
  return out;
}

const safeName = (slug: string): string => slug.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'project';

function bundlesOf(dir: string, name: string): string[] {
  const own = new RegExp(`^${name.replace(/[.]/g, '\\.')}-\\d{8}-\\d{6}\\.bundle$`);
  return readdirSync(dir).filter((f) => own.test(f)).sort();
}

/** A work folder this old belongs to a run that was cut off. */
const WORK_STALE_MS = 3_600_000;

/** Removes such folders: only real folders of exactly the pattern `mkdtemp` gives, links are left alone. */
function sweepWork(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\.work-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    try {
      if (Date.now() - lstatSync(path).mtimeMs > WORK_STALE_MS) rmSync(path, { recursive: true, force: true });
    } catch { /* still held: the next run tries again */ }
  }
}

export async function snapshotProject(opts: SnapshotOptions): Promise<SnapshotResult> {
  const leftOut: string[] = [];
  let ignored = 0;
  let leftOutCount = 0;
  const omitted = (): Omitted => ({ leftOut, leftOutCount, ignored });
  const failed = (state: 'failed' | 'too_large' | 'no_space', reason: string): SnapshotResult => ({ state, reason, ...omitted() });
  let work: string | null = null;
  try {
    const project = ['-C', opts.cwd, '--no-optional-locks'];
    const root = (await git([...project, 'rev-parse', '--show-toplevel'])).trim();
    const common = (await git([...project, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    const inRoot = ['-C', root, '--no-optional-locks'];
    const head = await git([...inRoot, 'rev-parse', '--verify', '-q', 'HEAD^{commit}']).then((s) => s.trim(), () => null);

    const changed = head ? nul(await git([...inRoot, 'diff', '--name-only', '--no-renames', '--ignore-submodules', '-z', head, '--'])) : nul(await git([...inRoot, 'ls-files', '-z']));
    const added = nul(await git([...inRoot, 'ls-files', '-z', '--others', '--exclude-standard']));
    ignored = nul(await git([...inRoot, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])).length;
    const take: string[] = [];
    for (const path of new Set([...changed, ...added])) {
      if (mayTake(root, path)) take.push(path);
      else {
        leftOutCount += 1;
        if (leftOut.length < NAMED_MAX) leftOut.push(path);
      }
    }

    const counted = await git([...inRoot, 'count-objects', '-v']);
    const kib = (key: string): number => Number(new RegExp(`^${key}: (\\d+)`, 'm').exec(counted)?.[1] ?? 0);
    const bytes = (kib('size') + kib('size-pack')) * 1024
      + take.reduce((sum, p) => { try { return sum + lstatSync(join(root, p)).size; } catch { return sum; } }, 0);
    if (bytes > REPO_MAX) return failed('too_large', 'the repository is larger than 5 GB');

    mkdirSync(opts.backupDir, { recursive: true });
    sweepWork(opts.backupDir);
    const disk = statfsSync(opts.backupDir);
    if (disk.bavail * disk.bsize < bytes * 2 + FREE_RESERVE) return failed('no_space', 'not enough free space for the copy');

    // The throwaway repository: the project's objects are borrowed, never written to.
    work = mkdtempSync(join(opts.backupDir, '.work-'));
    await git(['init', '-q', work]);
    const gitDir = join(work, '.git');
    mkdirSync(join(gitDir, 'objects', 'info'), { recursive: true });
    writeFileSync(join(gitDir, 'objects', 'info', 'alternates'), `${join(common, 'objects').replace(/\\/g, '/')}\n`);
    const shadow = [`--git-dir=${gitDir}`, `--work-tree=${root}`];

    const refs = new Map<string, string>();
    for (const line of lines(await git([...inRoot, 'for-each-ref', '--format=%(objectname) %(refname)']))) {
      const [sha, ref] = line.split(' ');
      if (sha && ref) refs.set(ref, sha);
    }
    // Every stash entry, not only the newest one the ref names.
    lines(await git([...inRoot, 'stash', 'list', '--format=%H'])).forEach((sha, i) => refs.set(`refs/timon/stash/${i}`, sha));

    await git([...shadow, ...(head ? ['read-tree', head] : ['read-tree', '--empty'])]);
    for (const part of chunks(take)) await git([...shadow, 'update-index', '--add', '--remove', '--', ...part]);
    const tree = (await git([...shadow, 'write-tree'])).trim();
    const branch = await git([...inRoot, 'symbolic-ref', '-q', 'HEAD']).then((s) => s.trim(), () => null);
    // Commits made on no branch are named by HEAD alone, which a bundle would leave behind.
    if (head && !branch) refs.set('refs/timon/head', head);
    const headTree = head ? (await git([...inRoot, 'rev-parse', `${head}^{tree}`])).trim() : null;
    const fingerprint = JSON.stringify([head, tree, [...refs].sort()]);
    const name = safeName(opts.slug);
    const state = await (opts.sameDrive ?? sameDiskProbe())(root, opts.backupDir) ? 'same_drive' as const : 'secured' as const;
    const stamp = join(opts.backupDir, `${name}.last.json`);
    try {
      const last = JSON.parse(readFileSync(stamp, 'utf8')) as { fingerprint?: string; file?: string };
      if (last.fingerprint === fingerprint && last.file && existsSync(last.file)) return { state, file: last.file, unchanged: true, ...omitted() };
    } catch { /* no copy yet */ }

    if (tree !== headTree) {
      const snapshot = (await git(['-c', 'user.name=Timon', '-c', 'user.email=timon@localhost', '-c', 'commit.gpgsign=false',
        ...shadow, 'commit-tree', tree, ...(head ? ['-p', head] : []), '-m', 'Uncommitted work, secured by the evening run'])).trim();
      refs.set(`refs/timon/feierabend/${new Date(opts.now).toISOString().slice(0, 10)}`, snapshot);
    }
    if (refs.size === 0) return failed('failed', 'the repository holds nothing yet');
    writeFileSync(join(gitDir, 'packed-refs'), [...refs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([ref, sha]) => `${sha} ${ref}\n`).join(''));
    if (branch) await git([...shadow, 'symbolic-ref', 'HEAD', branch]);

    const time = new Date(opts.now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const file = join(opts.backupDir, `${name}-${time}.bundle`);
    const part = join(work, basename(file));
    await git([...shadow, 'bundle', 'create', part, '--all']);
    await git([...shadow, 'bundle', 'verify', '-q', part]);
    // The proof: an empty repository, with nothing borrowed, can unpack it.
    const check = join(work, 'check');
    await git(['init', '-q', '--bare', check]);
    await git([`--git-dir=${check}`, 'bundle', 'unbundle', part]);
    renameSync(part, file);
    writeFileSync(stamp, JSON.stringify({ fingerprint, file }));
    // Only copies this module made, and only after a newer one is proven.
    for (const old of bundlesOf(opts.backupDir, name).slice(0, -BUNDLES_KEPT)) unlinkSync(join(opts.backupDir, old));
    return { state, file, unchanged: false, ...omitted() };
  } catch (err) {
    return failed('failed', (err as Error).message.split('\n')[0]!.slice(0, 200));
  } finally {
    if (work) try { rmSync(work, { recursive: true, force: true }); } catch { /* left for the next run */ }
  }
}
