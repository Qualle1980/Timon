import assert from 'node:assert/strict';
import { exec, execFile, execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
// Not under the temp directory and under a node_modules: what the guard calls installed.
const scratch = mkdtempSync(join(REPO, '.provider-guard-test-'));
const installed = join(scratch, 'node_modules');
mkdirSync(installed);
const double = mkdtempSync(join(tmpdir(), 'timon-guard-double-'));
after(() => { for (const d of [scratch, double]) rmSync(d, { recursive: true, force: true }); });

function program(dir, name) {
  const file = join(dir, WIN ? `${name}.cmd` : name);
  const mark = join(dir, `${name}.ran`);
  writeFileSync(file, WIN ? `@echo ran> "${mark}"\r\n@echo started\r\n` : `#!/bin/sh\necho ran > "${mark}"\necho started\n`);
  chmodSync(file, 0o755);
  return file;
}
const real = program(installed, 'codex');
const fake = program(double, 'codex');
program(installed, 'timon-other');

const envWith = (dir) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')),
  PATH: [dir, dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
});
function ran(dir, name = 'codex') {
  const mark = join(dir, `${name}.ran`);
  if (!existsSync(mark)) return false;
  rmSync(mark);
  return true;
}
const ending = (child) => new Promise((resolve) => {
  child.on('error', (e) => resolve(e.code));
  child.on('close', (code) => resolve(code));
});

test('an installed provider CLI does not start, whichever way it is asked for', async () => {
  assert.equal(await ending(spawn('codex', [], { env: envWith(installed), shell: true })), 'ENOENT');
  assert.equal(ran(installed), false, 'spawn through a shell');
  assert.equal(await ending(execFile(real, [], { shell: WIN }, () => {})), 'ENOENT');
  assert.equal(ran(installed), false, 'execFile');
  assert.equal(await ending(spawn('codex', ['exec', 'x'], { env: envWith(installed), shell: true })), 'ENOENT');
  assert.equal(await ending(exec('codex exec', { env: envWith(installed) })), 'ENOENT');
  assert.equal(ran(installed), false, 'a shell line with arguments');
  if (WIN) {
    // The line windowsShimLaunch builds for a shim it cannot unwrap.
    const shim = ['/d', '/s', '/c', `"${real.replace(/([ ()&^!])/g, '^$1')} ^^^"exec^^^" ^^^"a b^^^""`];
    assert.equal(await ending(spawn('cmd.exe', shim, { windowsVerbatimArguments: true })), 'ENOENT');
    const cmd = ['/d', '/s', '/c', `""${real}" exec"`];
    assert.equal(await ending(spawn('cmd.exe', cmd, { windowsVerbatimArguments: true })), 'ENOENT');
    assert.equal(spawnSync('cmd.exe', cmd, { windowsVerbatimArguments: true }).error?.code, 'ENOENT');
    assert.equal(ran(installed), false, 'the cmd.exe line of a shim');
  }
  assert.equal(spawnSync('codex', [], { env: envWith(installed), shell: true }).error?.code, 'ENOENT');
  assert.equal(ran(installed), false, 'spawnSync');
  assert.throws(() => execFileSync(real, [], { shell: WIN }), { code: 'ENOENT' });
  assert.throws(() => execSync('codex exec', { env: envWith(installed) }), { code: 'ENOENT' });
  assert.equal(ran(installed), false, 'execFileSync and execSync');
});

test('the script of an installed CLI does not start, an ordinary script does', async () => {
  const pkg = join(installed, '@openai', 'codex');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }));
  const script = join(pkg, 'bin', 'codex.js');
  const mark = join(pkg, 'script.ran');
  writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(mark)}, '')`);
  assert.equal(await ending(spawn(process.execPath, [script, 'exec'])), 'ENOENT');
  assert.equal(spawnSync(process.execPath, ['--no-warnings', script]).error?.code, 'ENOENT');
  assert.equal(existsSync(mark), false);

  const other = join(installed, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other', bin: { other: 'x.js' } }));
  writeFileSync(join(other, 'x.js'), '');
  assert.equal(spawnSync(process.execPath, [join(other, 'x.js'), 'codex']).status, 0);
});

test('a wrapper does not start an installed CLI', async () => {
  assert.equal(await ending(spawn('nice', ['-n', '5', real, 'exec'])), 'ENOENT');
  assert.equal(await ending(spawn('env', ['A=1', 'sh', '-c', `'${real}' exec`])), 'ENOENT');
  assert.equal(ran(installed), false);
});

test('the guard outlives an env that lost every TIMON name', () => {
  const env = Object.fromEntries(Object.entries(envWith(installed)).filter(([k]) => !k.startsWith('TIMON_')));
  const code = "const r=require('node:child_process').spawnSync('codex',[],{shell:true});process.stdout.write(String(r.error?.code))";
  assert.equal(spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8' }).stdout, 'ENOENT');
  assert.equal(ran(installed), false);
});

test('a double under the temp directory starts', async () => {
  assert.equal(await ending(spawn('codex', [], { env: envWith(double), shell: true })), 0);
  assert.equal(ran(double), true);
  assert.match(execSync(`"${fake}"`, { encoding: 'utf8' }), /started/);
  assert.equal(ran(double), true);
});

test('any other installed program starts, and a CLI name as an argument is no start', async () => {
  assert.equal(await ending(spawn('timon-other', [], { env: envWith(installed), shell: true })), 0);
  assert.equal(ran(installed, 'timon-other'), true);
  assert.equal(spawnSync(process.execPath, ['-e', '0', 'codex'], { env: envWith(installed) }).status, 0);
});

test('a Node process a test starts is guarded too', () => {
  const code = "const r=require('node:child_process').spawnSync('codex',[],{shell:true});process.stdout.write(String(r.error?.code))";
  const r = spawnSync(process.execPath, ['-e', code], { env: envWith(installed), encoding: 'utf8' });
  assert.equal(r.stdout, 'ENOENT');
  assert.equal(ran(installed), false);
});
