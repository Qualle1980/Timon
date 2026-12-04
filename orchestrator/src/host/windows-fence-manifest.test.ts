/**
 * Windows fence manifest, readiness binding and pure provision plan (P16c-1).
 * Each test names the wrong variant it catches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  FORBIDDEN_WRITE_ACE_NAMES,
  FORBIDDEN_WRITE_ACE_SIDS,
  WindowsFenceManifestSchema,
  buildReadinessBinding,
  computeAclFingerprint,
  deriveWindowsFenceStatus,
  planProvision,
  ProvisionPlanAbort,
  slotStartDelay,
  slotTaskMeetsFenceShape,
  type ProvisionConfig,
  type ProvisionFacts,
  type ProvisionStep,
  type ReadinessBinding,
  type WindowsFenceManifest,
  type WindowsFenceStatusConfig,
} from './windows-fence-manifest.js';
import type { WinfenceProbe } from './windows-fence-binary.js';

const READY_PROBE: WinfenceProbe = { available: true, answered: true, wire: 1, outerJob: false };
const UNAVAILABLE_PROBE: WinfenceProbe = {
  available: false, answered: true, wire: 1, outerJob: false,
  reason: 'this Windows refuses a job object with the limits the launcher needs',
};

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function sampleManifest(overrides: Partial<WindowsFenceManifest> = {}): WindowsFenceManifest {
  const base: WindowsFenceManifest = {
    version: 1,
    windowsBuild: '26100',
    group: { name: 'timon-workers', sid: 'S-1-5-32-1001' },
    slots: [
      {
        id: 'w1',
        account: 'timon-w1',
        sid: 'S-1-5-21-1-2-3-1001',
        root: 'D:\\TimonWorkers\\w1',
        profile: 'C:\\Users\\timon-w1',
        task: { name: 'TimonWinfence-w1', guid: '{11111111-1111-1111-1111-111111111111}' },
        capabilitySid: 'S-1-5-21-10-20-30-40',
      },
      {
        id: 'w2',
        account: 'timon-w2',
        sid: 'S-1-5-21-1-2-3-1002',
        root: 'D:\\TimonWorkers\\w2',
        profile: 'C:\\Users\\timon-w2',
        task: { name: 'TimonWinfence-w2', guid: '{22222222-2222-2222-2222-222222222222}' },
        capabilitySid: 'S-1-5-21-10-20-30-41',
      },
    ],
    launcher: { path: 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe', sha256: HASH_A },
    policy: { path: 'C:\\Program Files\\Timon\\winfence\\policy.json', sha256: HASH_B },
    protectedPaths: ['D:\\wt\\main', 'C:\\Users\\ahmad\\.timon'],
    acls: [
      {
        path: 'C:\\Users\\ahmad\\.timon',
        sddlBefore: 'D:P(A;;FA;;;BA)',
        sddlAfter: 'D:P(A;;FA;;;BA)(D;;FA;;;S-1-5-32-1001)',
      },
    ],
    createdAt: '2026-11-29T12:00:00.000Z',
  };
  return { ...base, ...overrides };
}

function sampleBinding(manifest: WindowsFenceManifest, configPaths: readonly string[] = []): ReadinessBinding {
  return buildReadinessBinding({
    manifest,
    configProtectedPaths: configPaths,
    taskXmlSha256: { w1: sha('task-w1'), w2: sha('task-w2') },
    acceptancePassedAt: '2026-11-29T13:00:00.000Z',
  });
}

function sampleConfig(overrides: Partial<WindowsFenceStatusConfig> = {}): WindowsFenceStatusConfig {
  const manifest = sampleManifest();
  return {
    protectedPaths: [...manifest.protectedPaths],
    windowsBuild: manifest.windowsBuild,
    brokerSha256: manifest.launcher.sha256,
    ...overrides,
  };
}

function sampleProvisionConfig(overrides: Partial<ProvisionConfig> = {}): ProvisionConfig {
  return {
    protectedPaths: ['D:\\wt\\main', 'C:\\Users\\ahmad\\.timon'],
    workersRoot: 'D:\\TimonWorkers',
    launcherPath: 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe',
    operatorSid: 'S-1-5-21-9-9-9-1000',
    ...overrides,
  };
}

function sampleFacts(overrides: Partial<ProvisionFacts> = {}): ProvisionFacts {
  return { timonUserCount: 1, windowsBuild: '26100', ...overrides };
}

/** Only the write-ACE principal fields: paths may contain the word "Users". */
function writeAcePrincipals(steps: readonly ProvisionStep[]): string[] {
  const out: string[] = [];
  for (const step of steps) {
    if (step.kind !== 'set-acl') continue;
    for (const ace of step.writeAces) out.push(ace.sid);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Status: missing binding → provisioning
// ---------------------------------------------------------------------------

test('missing binding yields provisioning, never ready (wrong: a probe alone marks the fence ready)', () => {
  const manifest = sampleManifest();
  const status = deriveWindowsFenceStatus(READY_PROBE, manifest, null, sampleConfig());
  assert.equal(status.state, 'provisioning');
  assert.notEqual(status.state, 'ready');
  assert.match(status.reason ?? '', /binding|acceptance|accept/i);
  assert.ok(status.nextStep && status.nextStep.length > 0);
});

test('ready requires a binding that still matches (wrong: ready without ReadinessBinding)', () => {
  const manifest = sampleManifest();
  const binding = sampleBinding(manifest);
  const status = deriveWindowsFenceStatus(READY_PROBE, manifest, binding, sampleConfig());
  assert.equal(status.state, 'ready');
  assert.equal(status.binding, binding);
  assert.equal(status.code, null);
});

test('an unavailable probe is unsupported even with a binding (wrong: a refusing OS reads as ready)', () => {
  const manifest = sampleManifest();
  const binding = sampleBinding(manifest);
  const status = deriveWindowsFenceStatus(UNAVAILABLE_PROBE, manifest, binding, sampleConfig());
  assert.equal(status.state, 'unsupported');
  assert.match(status.reason ?? '', /job object|unavailable|refuses/i);
});

// ---------------------------------------------------------------------------
// Drift → failed / fence_stale
// ---------------------------------------------------------------------------

test('a changed launcher hash is fence_stale with a next step (wrong: a replaced broker stays ready)', () => {
  const manifest = sampleManifest();
  const binding = sampleBinding(manifest);
  const status = deriveWindowsFenceStatus(
    READY_PROBE, manifest, binding,
    sampleConfig({ brokerSha256: HASH_C }),
  );
  assert.equal(status.state, 'failed');
  assert.equal(status.code, 'fence_stale');
  assert.match(status.reason ?? '', /launcher|broker|hash|digest/i);
  assert.ok(status.nextStep && /accept|doctor|provision|re-?run|re-?accept/i.test(status.nextStep));
});

test('a changed slot SID is fence_stale with a next step (wrong: a recreated account keeps the old binding)', () => {
  const manifest = sampleManifest();
  const binding = sampleBinding(manifest);
  const drifted = sampleManifest({
    slots: manifest.slots.map((slot) =>
      slot.id === 'w1' ? { ...slot, sid: 'S-1-5-21-1-2-3-9999' } : slot),
  });
  const status = deriveWindowsFenceStatus(READY_PROBE, drifted, binding, sampleConfig());
  assert.equal(status.state, 'failed');
  assert.equal(status.code, 'fence_stale');
  assert.match(status.reason ?? '', /slot|sid|account/i);
  assert.ok(status.nextStep && status.nextStep.length > 0);
});

test('a new protected path in config is fence_stale with a next step (wrong: a new worktree stays unmarked)', () => {
  const manifest = sampleManifest();
  const binding = sampleBinding(manifest, manifest.protectedPaths);
  const status = deriveWindowsFenceStatus(
    READY_PROBE, manifest, binding,
    sampleConfig({ protectedPaths: [...manifest.protectedPaths, 'D:\\wt\\new-project'] }),
  );
  assert.equal(status.state, 'failed');
  assert.equal(status.code, 'fence_stale');
  assert.match(status.reason ?? '', /protected|path|acl|fingerprint/i);
  assert.ok(status.nextStep && status.nextStep.length > 0);
});

test('another Windows build is fence_stale with a next step (wrong: an Insider upgrade keeps the old binding)', () => {
  const manifest = sampleManifest();
  const binding = sampleBinding(manifest);
  const status = deriveWindowsFenceStatus(
    READY_PROBE, manifest, binding,
    sampleConfig({ windowsBuild: '26200' }),
  );
  assert.equal(status.state, 'failed');
  assert.equal(status.code, 'fence_stale');
  assert.match(status.reason ?? '', /build|windows/i);
  assert.ok(status.nextStep && status.nextStep.length > 0);
});

// ---------------------------------------------------------------------------
// planProvision: forbidden write ACEs and zero users
// ---------------------------------------------------------------------------

test('the plan never names Everyone, Users or Authenticated Users as a write ACE (wrong: a broad group ACE voids the write guard)', () => {
  const steps = planProvision(sampleProvisionConfig(), sampleFacts());
  const principals = writeAcePrincipals(steps);
  assert.ok(principals.length > 0, 'plan must include write ACEs');
  for (const sid of principals) {
    const upper = sid.toUpperCase();
    for (const forbidden of FORBIDDEN_WRITE_ACE_SIDS) {
      assert.notEqual(upper, forbidden.toUpperCase(), `write ACE must not name ${forbidden}`);
    }
    for (const name of FORBIDDEN_WRITE_ACE_NAMES) {
      assert.notEqual(sid.toLowerCase(), name.toLowerCase(), `write ACE must not name ${name}`);
    }
  }
  const aclSteps = steps.filter((step) => step.kind === 'set-acl');
  assert.ok(aclSteps.length > 0, 'plan must include set-acl steps');
});

test('a broad group handed in as the operator SID is refused, never planned as a write ACE (wrong: the guard is skipped or only the sample plan is checked)', () => {
  for (const broad of FORBIDDEN_WRITE_ACE_SIDS) {
    assert.throws(
      () => planProvision(sampleProvisionConfig({ operatorSid: broad }), sampleFacts()),
      /must not use forbidden SID/,
      `operator SID ${broad} must abort the plan`,
    );
  }
});

test('zero Timon users aborts the plan (wrong: accounts are created before setup finishes, §4.3)', () => {
  assert.throws(
    () => planProvision(sampleProvisionConfig(), sampleFacts({ timonUserCount: 0 })),
    (err: unknown) => {
      assert.ok(err instanceof ProvisionPlanAbort);
      assert.equal(err.code, 'no_timon_users');
      assert.match(err.message, /user/i);
      assert.ok(err.nextStep.length > 0);
      return true;
    },
  );
});

test('the plan registers each slot task with Password logon and no console window (wrong: InteractiveToken or a console program opens a desktop window)', () => {
  const steps = planProvision(sampleProvisionConfig(), sampleFacts());
  const tasks = steps.filter((step) => step.kind === 'register-task');
  assert.deepEqual(tasks.map((t) => t.slot), ['w1', 'w2', 'w3']);
  for (const step of tasks) {
    assert.equal(step.kind, 'register-task');
    if (step.kind !== 'register-task') continue;
    assert.equal(step.logon, 'Password');
    assert.equal(slotTaskMeetsFenceShape(step.taskXml).ok, true, step.slot);
    assert.match(step.taskXml, /<LogonType>\s*Password\s*<\/LogonType>/);
  }
});

test('each slot task starts at its own delay after logon, the General first (wrong: all password tasks fire at once and Task Scheduler silently skips one)', () => {
  const steps = planProvision(sampleProvisionConfig({ generalSlot: true }), sampleFacts());
  const delayOf = (slot: string): string | null => {
    const task = steps.find((s) => s.id === `register-task-${slot}`);
    assert.ok(task?.kind === 'register-task', slot);
    const trigger = /<LogonTrigger>([\s\S]*?)<\/LogonTrigger>/.exec(task.taskXml);
    assert.ok(trigger, slot);
    return /<Delay>([^<]+)<\/Delay>/.exec(trigger[1]!)?.[1] ?? null;
  };
  assert.equal(delayOf('wg'), null);
  assert.deepEqual(['w1', 'w2', 'w3'].map(delayOf), ['PT15S', 'PT30S', 'PT45S']);
  assert.equal(slotStartDelay('wg'), 'PT0S');
});

// ---------------------------------------------------------------------------
// Schema and fingerprint helpers
// ---------------------------------------------------------------------------

test('the manifest schema accepts a full document and rejects a missing launcher hash (wrong: an incomplete manifest parses as ready state)', () => {
  const ok = WindowsFenceManifestSchema.safeParse(sampleManifest());
  assert.equal(ok.success, true);
  const bad = WindowsFenceManifestSchema.safeParse({ ...sampleManifest(), launcher: { path: 'C:\\x.exe' } });
  assert.equal(bad.success, false);
});

test('aclFingerprint covers manifest and config paths together (wrong: only one side is hashed and drift is missed)', () => {
  const a = computeAclFingerprint(['D:\\wt\\a'], ['D:\\wt\\b']);
  const b = computeAclFingerprint(['D:\\wt\\b', 'D:\\wt\\a'], []);
  const c = computeAclFingerprint(['D:\\wt\\a'], ['D:\\wt\\b', 'D:\\wt\\c']);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

// ---------------------------------------------------------------------------
// The General's own slot (wg)
// ---------------------------------------------------------------------------

/** A slot's steps, its id written as `<slot>`: what two slots' shares of the plan look like side by side. */
function slotShare(steps: readonly ProvisionStep[], slot: string): string[] {
  const mark = new RegExp(`-${slot}(?=-|$)`);
  return steps.filter((step) => mark.test(step.id)).map((step) => `${step.kind} ${step.id.replace(mark, '-<slot>')}`);
}

test('with generalSlot the plan gives wg every step w3 has, in w3\'s order and right after it, as timon-general in the same groups (wrong: the General\'s account misses its folder ACL, its task or timon-workers, and so the drive deny)', () => {
  const steps = planProvision(sampleProvisionConfig({ generalSlot: true }), sampleFacts());
  assert.deepEqual(slotShare(steps, 'wg'), slotShare(steps, 'w3'));
  assert.ok(slotShare(steps, 'wg').length >= 10);
  // Each wg step follows its w3 step: the same order, slot by slot.
  const ids = steps.map((step) => step.id);
  for (const step of steps.filter((s) => /-wg(?=-|$)/.test(s.id))) {
    assert.ok(ids.indexOf(step.id) > ids.indexOf(step.id.replace(/-wg(?=-|$)/, '-w3')), step.id);
  }
  const configure = steps.find((s) => s.id === 'configure-account-wg');
  const w3 = steps.find((s) => s.id === 'configure-account-w3');
  assert.ok(configure?.kind === 'configure-account' && w3?.kind === 'configure-account');
  assert.equal(configure.account, 'timon-general');
  assert.deepEqual(configure.localGroups, w3.localGroups);
  const task = steps.find((s) => s.id === 'register-task-wg');
  assert.ok(task?.kind === 'register-task');
  assert.match(task.taskXml, /<UserId>timon-general<\/UserId>/);
  assert.match(task.taskXml, /wg\.policy/);
  const acl = steps.find((s) => s.id === 'acl-wg-root');
  assert.ok(acl?.kind === 'set-acl');
  assert.equal(acl.path, 'D:\\TimonWorkers\\wg');
  // The worker slots' steps are the ones a plan without the General has: an operator re-run only adds wg.
  const before = planProvision(sampleProvisionConfig(), sampleFacts());
  assert.deepEqual(steps.filter((s) => !/-wg(?=-|$)/.test(s.id)), before);
  assert.deepEqual(slotShare(before, 'wg'), [], 'no wg without generalSlot');
});

test('the manifest schema takes the General\'s slot wg and refuses an unknown slot id (wrong: wg cannot be recorded, or any id parses)', () => {
  const manifest = sampleManifest();
  const wg = { ...manifest.slots[0]!, id: 'wg' as const, account: 'timon-general', root: 'D:\\TimonWorkers\\wg' };
  assert.equal(WindowsFenceManifestSchema.safeParse({ ...manifest, slots: [...manifest.slots, wg] }).success, true);
  assert.equal(WindowsFenceManifestSchema.safeParse({ ...manifest, slots: [...manifest.slots, { ...wg, id: 'w4' }] }).success, false);
});
