/**
 * P16d-8: readiness acceptance. Each test names the wrong variant it catches.
 * Paths are Windows paths so Linux CI does not fall back to process.cwd().
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReadinessBinding, type ReadinessBinding, type WindowsFenceManifest } from './windows-fence-manifest.js';
import {
  acceptWinfence,
  bindingFilePresent,
  carryBindingToNewBuild,
  formatAcceptanceProtocol,
  runSelfTest,
  type AcceptanceCheck,
  type AcceptanceDeps,
} from './windows-acceptance.js';

// Real temp dir for files; Windows paths below are only for fixture data (Linux CI).
const ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), 'winfence-accept-')));
const TH = join(ROOT, '.timon');
mkdirSync(join(TH, 'winfence'), { recursive: true });

const HULL = 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe';
const HULL_SHA = 'a'.repeat(64);
const BUILD = '26100';
const PROTECTED = ['D:\\wt\\main', 'C:\\Users\\ahmad\\.timon'];

const MANIFEST: WindowsFenceManifest = {
  version: 1,
  windowsBuild: BUILD,
  group: { name: 'timon-workers', sid: 'S-1-5-21-1-2-3-2000' },
  slots: [
    {
      id: 'w1', account: 'timon-w1', sid: 'S-1-5-21-1-2-3-1001', root: 'D:\\TimonWorkers\\w1',
      profile: 'C:\\Users\\timon-w1', task: { name: 'TimonWinfence-w1', guid: '{11111111-1111-1111-1111-111111111111}' },
      capabilitySid: 'S-1-5-21-10-20-30-40',
    },
    {
      id: 'w2', account: 'timon-w2', sid: 'S-1-5-21-1-2-3-1002', root: 'D:\\TimonWorkers\\w2',
      profile: 'C:\\Users\\timon-w2', task: { name: 'TimonWinfence-w2', guid: '{22222222-2222-2222-2222-222222222222}' },
      capabilitySid: 'S-1-5-21-10-20-30-41',
    },
  ],
  launcher: { path: HULL, sha256: HULL_SHA },
  policy: { path: 'C:\\Program Files\\Timon\\winfence\\policy', sha256: 'b'.repeat(64) },
  protectedPaths: PROTECTED,
  acls: [],
  createdAt: '2026-11-30T00:00:00.000Z',
};

const RUN_C = join(ROOT, 'lauf-c-pass.txt');
writeFileSync(RUN_C, 'Lauf C\nPASS\n', { mode: 0o600 });

function allGreen(): AcceptanceCheck[] {
  return [
    { id: 'probe', ok: true, detail: 'hull ready' },
    { id: 'witness-w1', ok: true, detail: 'w1 witness ok' },
    { id: 'witness-w2', ok: true, detail: 'w2 witness ok' },
    { id: 'canary-write-home', ok: true, detail: 'write to operator home refused' },
    { id: 'canary-read-vault', ok: true, detail: 'vault read refused' },
    { id: 'out-of-job', ok: true, detail: 'out-of-job refused' },
  ];
}

function deps(over: Partial<AcceptanceDeps> & { checks?: AcceptanceCheck[] } = {}): AcceptanceDeps {
  const { checks, ...rest } = over;
  return {
    timonHome: () => TH,
    readManifest: () => MANIFEST,
    readBinding: () => null,
    windowsBuild: () => BUILD,
    protectedPaths: () => PROTECTED,
    sha256File: () => HULL_SHA,
    callerAllowed: () => true,
    runCProtocol: RUN_C,
    now: () => new Date('2026-11-30T12:00:00.000Z'),
    mkdtemp: (prefix) => mkdtempSync(join(ROOT, prefix)),
    runChecks: checks ? async () => checks : async () => allGreen(),
    ...rest,
  };
}

function bindingFile(): string {
  return join(TH, 'winfence', 'binding.json');
}

function clearBinding(): void {
  try { if (existsSync(bindingFile())) unlinkSync(bindingFile()); } catch { /* */ }
}

test('self-test red (one canary fails) → written: false, no binding.json (wrong: binding written before or despite failure)', async () => {
  const red = allGreen().map((c) => (c.id === 'canary-read-vault' ? { ...c, ok: false, detail: 'vault was readable' } : c));
  clearBinding();
  const result = await acceptWinfence(deps({ checks: red }));
  assert.equal(result.written, false);
  assert.equal(result.report.ok, false);
  assert.equal(existsSync(bindingFile()), false);
  assert.match(result.reason ?? '', /canary-read-vault|self-test/i);
});

test('self-test green → binding holds launcher hash, slot SIDs, ACL fingerprint, build (wrong: empty/half binding that lets every drift through)', async () => {
  clearBinding();
  const result = await acceptWinfence(deps());
  assert.equal(result.written, true);
  assert.equal(result.report.ok, true);
  assert.equal(existsSync(bindingFile()), true);
  const raw = JSON.parse(readFileSync(bindingFile(), 'utf8')) as ReadinessBinding;
  assert.equal(raw.brokerSha256, HULL_SHA);
  assert.equal(raw.windowsBuild, BUILD);
  assert.equal(raw.slotSids.w1, 'S-1-5-21-1-2-3-1001');
  assert.equal(raw.slotSids.w2, 'S-1-5-21-1-2-3-1002');
  assert.match(raw.aclFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(raw.acceptancePassedAt, '2026-11-30T12:00:00.000Z');
  const expected = buildReadinessBinding({
    manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: raw.acceptancePassedAt,
  });
  assert.equal(raw.aclFingerprint, expected.aclFingerprint);
});

test('write aborts mid-way (injected rename error) → old binding unchanged (wrong: half-written file counts as no binding and opens warn)', async () => {
  const old = buildReadinessBinding({
    manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-29T00:00:00.000Z',
  });
  writeFileSync(bindingFile(), `${JSON.stringify(old)}\n`, { mode: 0o600 });
  const before = readFileSync(bindingFile(), 'utf8');
  const result = await acceptWinfence(deps({
    rename: () => { throw new Error('injected rename failure'); },
  }));
  assert.equal(result.written, false);
  assert.match(result.reason ?? '', /rename|written/i);
  assert.equal(readFileSync(bindingFile(), 'utf8'), before, 'old binding bytes untouched');
});

test('accept with mission token / without local session is refused (wrong: a worker accepts its own fence)', async () => {
  clearBinding();
  const result = await acceptWinfence(deps({ callerAllowed: () => false }));
  assert.equal(result.written, false);
  assert.equal(existsSync(bindingFile()), false);
  assert.match(result.reason ?? '', /mission|local CLI|operator/i);
});

test('without --run-c the binding is never written (wrong: acceptance C skipped)', async () => {
  clearBinding();
  const result = await acceptWinfence(deps({ runCProtocol: null }));
  assert.equal(result.written, false);
  assert.equal(existsSync(bindingFile()), false);
  assert.match(result.reason ?? '', /--run-c|Lauf C/i);
});

test('new Windows build, self-test green → binding carried, doctor line set; self-test red → fence_stale remains (wrong: blind carry without test)', async () => {
  const old = buildReadinessBinding({
    manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-29T00:00:00.000Z',
  });
  writeFileSync(bindingFile(), `${JSON.stringify(old)}\n`, { mode: 0o600 });
  let binding: ReadinessBinding | null = old;
  const base = deps({
    readBinding: () => binding,
    windowsBuild: () => '26200',
  });
  const carried = await carryBindingToNewBuild(base);
  assert.equal(carried.carried, true);
  assert.match(carried.doctorLine ?? '', /26200|carried/i);
  binding = JSON.parse(readFileSync(bindingFile(), 'utf8')) as ReadinessBinding;
  assert.equal(binding.windowsBuild, '26200');
  assert.equal(binding.brokerSha256, HULL_SHA);

  // Red self-test: leave stale.
  writeFileSync(bindingFile(), `${JSON.stringify({ ...old, windowsBuild: '26100' })}\n`, { mode: 0o600 });
  binding = { ...old, windowsBuild: '26100' };
  const red = await carryBindingToNewBuild(deps({
    readBinding: () => binding,
    windowsBuild: () => '26200',
    runChecks: async () => allGreen().map((c) => (c.id === 'probe' ? { ...c, ok: false, detail: 'broker down' } : c)),
  }));
  assert.equal(red.carried, false);
  assert.match(red.reason, /self-test|fence_stale/i);
  assert.equal((JSON.parse(readFileSync(bindingFile(), 'utf8')) as ReadinessBinding).windowsBuild, '26100');
});

test('new build AND another launcher hash → never carried (wrong: carry covers a swapped starter)', async () => {
  const old = buildReadinessBinding({
    manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-29T00:00:00.000Z',
  });
  writeFileSync(bindingFile(), `${JSON.stringify(old)}\n`, { mode: 0o600 });
  const result = await carryBindingToNewBuild(deps({
    readBinding: () => old,
    windowsBuild: () => '26200',
    sha256File: () => 'c'.repeat(64),
  }));
  assert.equal(result.carried, false);
  assert.match(result.reason, /launcher hash|starter/i);
  assert.equal((JSON.parse(readFileSync(bindingFile(), 'utf8')) as ReadinessBinding).windowsBuild, BUILD);
});

test('bindingFilePresent is true for a stale binding file (wrong: drift opens the unprotected path)', () => {
  const stale = buildReadinessBinding({
    manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-29T00:00:00.000Z',
  });
  writeFileSync(bindingFile(), `${JSON.stringify({ ...stale, windowsBuild: '25000' })}\n`, { mode: 0o600 });
  assert.equal(bindingFilePresent(TH), true);
});

test('formatAcceptanceProtocol lists PASS/FAIL per check with launcher hash and build', async () => {
  const report = await runSelfTest(deps());
  const text = formatAcceptanceProtocol(report);
  assert.match(text, /launcherSha256: a{64}/);
  assert.match(text, /windowsBuild: 26100/);
  assert.match(text, /PASS {2}probe/);
  assert.match(text, /result: PASS/);
});

test('a missing or replaced launcher fails the self-test, the manifest hash is no stand-in (wrong: a binding written for a launcher that is not there)', async () => {
  const file = join(TH, 'winfence', 'binding.json');
  if (existsSync(file)) unlinkSync(file);
  for (const sha of [null, 'c'.repeat(64)]) {
    const result = await acceptWinfence(deps({ checks: allGreen(), runCProtocol: RUN_C, sha256File: () => sha }));
    assert.equal(result.written, false);
    assert.equal(result.report.checks[0]?.id, 'launcher');
    assert.equal(existsSync(join(TH, 'winfence', 'binding.json')), false);
  }
});

test('carrying the binding is refused for a caller that may not accept (wrong: a mission rewrites its own binding after a build change)', async () => {
  const old: ReadinessBinding = { ...buildReadinessBinding({ manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z' }), windowsBuild: '26000' };
  const result = await carryBindingToNewBuild(deps({ checks: allGreen(), readBinding: () => old, callerAllowed: () => false }));
  assert.equal(result.carried, false);
  assert.match(result.reason, /only allowed from the local CLI/);
});

test('carrying with an unreadable launcher is refused (wrong: the manifest hash stands in for a missing file)', async () => {
  const old: ReadinessBinding = { ...buildReadinessBinding({ manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z' }), windowsBuild: '26000' };
  const result = await carryBindingToNewBuild(deps({ checks: allGreen(), readBinding: () => old, sha256File: () => null }));
  assert.equal(result.carried, false);
});
