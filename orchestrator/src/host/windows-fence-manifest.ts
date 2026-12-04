/**
 * Windows fence manifest, readiness binding and pure provision plan (P16c-1).
 *
 * Pure on purpose: no file system, no processes, no host state. The PowerShell
 * scripts of the next slice read the same `planProvision` step list (later via
 * one shared JSON file). `deriveWindowsFenceStatus` never returns `ready`
 * without a `ReadinessBinding`.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { winFold } from './windows-fence-contract.js';
import type { WinfenceProbe } from './windows-fence-binary.js';
import { windowsTaskShape } from './windows-task-shape.js';

/** Everyone, Authenticated Users, Users: a write ACE for any of these voids the write guard. */
export const FORBIDDEN_WRITE_ACE_SIDS = ['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545'] as const;
export const FORBIDDEN_WRITE_ACE_NAMES = ['Everyone', 'Authenticated Users', 'Users'] as const;

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const Sid = z.string().regex(/^S(-\d+)+$/i);
/** Every worker slot the fence knows, in order. A setup provisions all of them; the config picks which ones run. */
export const WORKER_SLOT_IDS = ['w1', 'w2', 'w3'] as const;
/**
 * The General's own slot (`host.isolation.windows.generalSlot`): its own account, `timon-general`, so its
 * conversations never sit in a worker's profile. Never a worker slot: no worker mission runs there.
 */
export const GENERAL_SLOT_ID = 'wg' as const;
/** Every slot a manifest may record: the worker slots, then the General's. */
export const FENCE_SLOT_IDS = [...WORKER_SLOT_IDS, GENERAL_SLOT_ID] as const;

const SlotId = z.enum(FENCE_SLOT_IDS);

const SlotSchema = z.object({
  id: SlotId,
  account: z.string().min(1),
  sid: Sid,
  root: z.string().min(1),
  profile: z.string().min(1),
  task: z.object({ name: z.string().min(1), guid: z.string().min(1) }),
  capabilitySid: Sid,
});

const AclRecordSchema = z.object({
  path: z.string().min(1),
  sddlBefore: z.string(),
  sddlAfter: z.string(),
});

/** Schema of `TIMON_HOME\winfence\manifest.json` (written by provision-winfence.ps1). */
export const WindowsFenceManifestSchema = z.object({
  version: z.literal(1),
  windowsBuild: z.string().min(1),
  group: z.object({ name: z.string().min(1), sid: Sid }),
  slots: z.array(SlotSchema).min(1),
  launcher: z.object({ path: z.string().min(1), sha256: Sha256Hex }),
  policy: z.object({ path: z.string().min(1), sha256: Sha256Hex }),
  protectedPaths: z.array(z.string().min(1)),
  acls: z.array(AclRecordSchema),
  /**
   * The folder Timon's MCP scripts are published in (P16d-11): on the worker drive, written by the
   * operator, read by the worker group. Absent on a fence provisioned before it.
   */
  runtime: z.string().min(1).optional(),
  createdAt: z.string().min(1),
});

export type WindowsFenceManifest = z.infer<typeof WindowsFenceManifestSchema>;

/** A slot of the fence: a worker slot or the General's `wg` (`FENCE_SLOT_IDS`). */
export type WorkerSlotId = (typeof FENCE_SLOT_IDS)[number];

/** Acceptance record: probe compares it on every start; drift → `fence_stale`. */
export interface ReadinessBinding {
  readonly slotSids: Readonly<Record<string, string>>;
  /** SHA-256 over every protected path from the manifest and from the current config. */
  readonly aclFingerprint: string;
  readonly taskXmlSha256: Readonly<Record<string, string>>;
  readonly brokerSha256: string;
  readonly policySha256: string;
  readonly windowsBuild: string;
  readonly acceptancePassedAt: string;
}

export type WindowsFenceState = 'unsupported' | 'provisioning' | 'ready' | 'failed';

export type WindowsFenceStatusCode = 'fence_stale' | 'fence_unavailable' | 'needs_provision' | null;

export interface DerivedWindowsFenceStatus {
  readonly state: WindowsFenceState;
  readonly reason: string | null;
  readonly code: WindowsFenceStatusCode;
  readonly nextStep: string | null;
  readonly binding: ReadinessBinding | null;
}

/** Live facts the status function compares against the binding. */
export interface WindowsFenceStatusConfig {
  readonly protectedPaths: readonly string[];
  /** Current Windows build string (e.g. from `HKLM\...\CurrentBuild`). */
  readonly windowsBuild: string;
  /** SHA-256 of the launcher file on disk right now. */
  readonly brokerSha256: string;
}

export type AclAce = {
  /** A concrete SID, or a plan placeholder (`$slot:w1`, `$capability:w1`, `$operator`, `$group`). */
  readonly sid: string;
};

export type ProvisionStep =
  | { readonly id: string; readonly kind: 'create-group'; readonly name: string }
  | { readonly id: string; readonly kind: 'create-account'; readonly slot: WorkerSlotId; readonly account: string }
  | { readonly id: string; readonly kind: 'configure-account'; readonly slot: WorkerSlotId; readonly account: string; readonly passwordNeverExpires: true; readonly localGroups: readonly string[] }
  | { readonly id: string; readonly kind: 'show-one-time-password'; readonly slot: WorkerSlotId; readonly account: string }
  | { readonly id: string; readonly kind: 'create-folder'; readonly path: string; readonly owner: 'slot' | 'operator'; readonly slot?: WorkerSlotId }
  /**
   * `writeAces`: Modify on the folder and all below. `readAces` (P16d-11): read and run, the same way.
   * `statAces`: read attributes and synchronize on this folder only, which lets a program ask a folder
   * above its own for its attributes (Node's `realpath`) without listing it. SYSTEM and the administrators
   * always get full control; nobody else keeps an entry (the DACL is protected), unless `denyAces` is set.
   */
  | { readonly id: string; readonly kind: 'set-acl'; readonly path: string; readonly writeAces: readonly AclAce[]; readonly denyAces: readonly AclAce[]; readonly readAces?: readonly AclAce[]; readonly statAces?: readonly AclAce[] }
  | { readonly id: string; readonly kind: 'register-task'; readonly slot: WorkerSlotId; readonly account: string; readonly logon: 'Password'; readonly program: string; readonly taskXml: string }
  | { readonly id: string; readonly kind: 'rotate-password'; readonly slot: WorkerSlotId; readonly account: string }
  | { readonly id: string; readonly kind: 'cli-login'; readonly slot: WorkerSlotId; readonly account: string }
  | { readonly id: string; readonly kind: 'write-manifest'; readonly relativePath: string };

export interface ProvisionConfig {
  readonly protectedPaths: readonly string[];
  readonly workersRoot?: string;
  readonly accounts?: Readonly<Partial<Record<WorkerSlotId, string>>>;
  /** Also provision the General's slot `wg`, after w3 and with every step w3 has. Absent: the worker slots only. */
  readonly generalSlot?: boolean;
  readonly groupName?: string;
  readonly launcherPath?: string;
  readonly operatorSid?: string;
}

export interface ProvisionFacts {
  readonly timonUserCount: number;
  readonly windowsBuild: string;
}

export class ProvisionPlanAbort extends Error {
  readonly code: 'no_timon_users';
  readonly nextStep: string;
  constructor(message: string, nextStep: string, code: 'no_timon_users' = 'no_timon_users') {
    super(message);
    this.name = 'ProvisionPlanAbort';
    this.code = code;
    this.nextStep = nextStep;
  }
}

const DEFAULT_ACCOUNTS: Readonly<Record<WorkerSlotId, string>> = { w1: 'timon-w1', w2: 'timon-w2', w3: 'timon-w3', wg: 'timon-general' };
const DEFAULT_GROUP = 'timon-workers';
const DEFAULT_WORKERS_ROOT = 'D:\\TimonWorkers';
/** The folder of Timon's MCP scripts under the workers root (`windows-slot-runtime.ts`). */
export const WORKERS_RUNTIME_FOLDER = 'runtime';
const DEFAULT_LAUNCHER = 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe';

function pathKey(path: string): string {
  return winFold(path.replace(/\//g, '\\').replace(/\\+$/, ''));
}

/** SHA-256 over the sorted, de-duplicated protected paths (manifest ∪ config). */
export function computeAclFingerprint(
  manifestPaths: readonly string[],
  configPaths: readonly string[],
): string {
  const keys = new Map<string, string>();
  for (const path of [...manifestPaths, ...configPaths]) {
    const key = pathKey(path);
    if (!keys.has(key)) keys.set(key, path.replace(/\//g, '\\').replace(/\\+$/, ''));
  }
  const sorted = [...keys.values()].sort((a, b) => {
    const ka = pathKey(a);
    const kb = pathKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return createHash('sha256').update(sorted.join('\0'), 'utf8').digest('hex');
}

export function buildReadinessBinding(input: {
  readonly manifest: WindowsFenceManifest;
  readonly configProtectedPaths: readonly string[];
  readonly taskXmlSha256: Readonly<Record<string, string>>;
  readonly acceptancePassedAt: string;
}): ReadinessBinding {
  const { manifest } = input;
  const slotSids: Record<string, string> = {};
  for (const slot of manifest.slots) slotSids[slot.id] = slot.sid;
  return {
    slotSids,
    aclFingerprint: computeAclFingerprint(manifest.protectedPaths, input.configProtectedPaths),
    taskXmlSha256: { ...input.taskXmlSha256 },
    brokerSha256: manifest.launcher.sha256,
    policySha256: manifest.policy.sha256,
    windowsBuild: manifest.windowsBuild,
    acceptancePassedAt: input.acceptancePassedAt,
  };
}

/**
 * Whether a slot task definition matches the fence shape: `LogonType Password`
 * and no console window on the user's desktop (see windows-task-shape.ts).
 */
export function slotTaskMeetsFenceShape(xml: string): { ok: true } | { ok: false; reason: string } {
  const shape = windowsTaskShape(xml);
  if (shape === null) return { ok: false, reason: 'the text is not a Windows task definition' };
  if (shape.logon !== 'Password') {
    return { ok: false, reason: `slot tasks must use LogonType Password, got ${shape.logon}` };
  }
  if (shape.consoleVisible) {
    return { ok: false, reason: 'slot tasks must not open a console window on the desktop' };
  }
  return { ok: true };
}

/** Replaced by the provision script with the operator's SID (logon trigger). */
export const TASK_OPERATOR_MARKER = '__OPERATOR_SID__';
/** Replaced by the provision script with the folder of the broker policies (ends with a backslash). */
export const TASK_POLICY_MARKER = '__POLICY_DIR__';

/**
 * Delay between the operator's logon and the start of a slot's broker.
 *
 * Every slot task stores a password, and all of them fire on the same logon.
 * Task Scheduler then fetches the stored credentials of several tasks at once,
 * and that parallel fetch sporadically fails: one task is silently skipped
 * (no logon attempt, event 101 ERROR_LOGON_FAILURE in the task history), and
 * RestartOnFailure never sees it because nothing ran. Observed 2026-12-04:
 * w1 missing after a cold boot while w2, w3 and wg started. Microsoft's
 * documented workaround is a distinct delay per task, so no two fetch at once.
 */
export function slotStartDelay(slot: WorkerSlotId): string {
  if (slot === GENERAL_SLOT_ID) return 'PT0S';
  const position = (WORKER_SLOT_IDS as readonly string[]).indexOf(slot);
  if (position < 0) throw new Error(`unknown fence slot ${slot}`);
  return `PT${(position + 1) * 15}S`;
}

/** Minimal task XML the provision plan registers per slot (Password, GUI program). */
export function renderSlotTaskXml(opts: {
  readonly account: string;
  readonly operatorSid: string;
  readonly program: string;
  readonly arguments?: string;
  /** ISO 8601 duration between logon and start, see {@link slotStartDelay}. */
  readonly startDelay?: string;
}): string {
  const args = opts.arguments ?? 'broker --slot-account';
  const delay = opts.startDelay && opts.startDelay !== 'PT0S' ? `\n      <Delay>${opts.startDelay}</Delay>` : '';
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${opts.operatorSid}</UserId>${delay}
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${opts.account}</UserId>
      <LogonType>Password</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
    </IdleSettings>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${opts.program}</Command>
      <Arguments>${args}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function assertWriteAcesSafe(writeAces: readonly AclAce[], path: string): void {
  for (const ace of writeAces) {
    const upper = ace.sid.toUpperCase();
    if ((FORBIDDEN_WRITE_ACE_SIDS as readonly string[]).some((sid) => sid.toUpperCase() === upper)) {
      throw new Error(`write ACE for ${path} must not use forbidden SID ${ace.sid}`);
    }
    for (const name of FORBIDDEN_WRITE_ACE_NAMES) {
      if (ace.sid.toLowerCase() === name.toLowerCase()) {
        throw new Error(`write ACE for ${path} must not use forbidden principal ${name}`);
      }
    }
  }
}

/**
 * Pure provision plan. Scripts and tests read the same step list. Aborts when
 * Timon has no user yet (§4.3): worker accounts must not exist before setup.
 */
export function planProvision(config: ProvisionConfig, facts: ProvisionFacts): ProvisionStep[] {
  if (facts.timonUserCount < 1) {
    throw new ProvisionPlanAbort(
      'Timon has no user yet; the Windows fence must not create worker accounts before setup finishes',
      'Open Timon, create the first account, then run provision-winfence.ps1 again',
    );
  }

  const accounts: Record<WorkerSlotId, string> = { ...DEFAULT_ACCOUNTS };
  for (const [id, account] of Object.entries(config.accounts ?? {}) as Array<[WorkerSlotId, string | undefined]>) {
    if (account) accounts[id] = account;
  }
  const groupName = config.groupName ?? DEFAULT_GROUP;
  const workersRoot = (config.workersRoot ?? DEFAULT_WORKERS_ROOT).replace(/\\+$/, '');
  const launcherPath = config.launcherPath ?? DEFAULT_LAUNCHER;
  const operatorSid = config.operatorSid ?? '$operator';
  // The General's slot takes every step a worker slot does, w3's last: the same account kind, groups
  // (timon-workers, and so the drive deny), folders, ACLs and task. Worker steps stay as they were.
  const slots: WorkerSlotId[] = config.generalSlot ? [...FENCE_SLOT_IDS] : [...WORKER_SLOT_IDS];
  const steps: ProvisionStep[] = [];

  steps.push({ id: 'create-group', kind: 'create-group', name: groupName });

  for (const slot of slots) {
    const account = accounts[slot];
    steps.push({ id: `create-account-${slot}`, kind: 'create-account', slot, account });
    steps.push({
      id: `configure-account-${slot}`,
      kind: 'configure-account',
      slot,
      account,
      passwordNeverExpires: true,
      localGroups: [groupName],
    });
    steps.push({ id: `show-one-time-password-${slot}`, kind: 'show-one-time-password', slot, account });
  }

  for (const slot of slots) {
    const root = `${workersRoot}\\${slot}`;
    steps.push({ id: `folder-${slot}-root`, kind: 'create-folder', path: root, owner: 'slot', slot });
    for (const sub of ['repo', 'tmp', 'cache', 'missions'] as const) {
      steps.push({
        id: `folder-${slot}-${sub}`,
        kind: 'create-folder',
        path: `${root}\\${sub}`,
        owner: 'slot',
        slot,
      });
    }
  }

  const operatorAce: AclAce = { sid: operatorSid.startsWith('S-') ? operatorSid : '$operator' };
  const runtimeDir = `${workersRoot}\\${WORKERS_RUNTIME_FOLDER}`;
  steps.push({ id: 'folder-runtime', kind: 'create-folder', path: runtimeDir, owner: 'operator' });

  // The workers root itself (P16d-11: a drive of its own, `W:\`). The operator looks into it; the worker
  // accounts only ask it for its attributes: they neither list it nor create anything beside their slot.
  // A drive root keeps its default entries for Users and Authenticated Users until they are taken away:
  // the protected DACL of this step holds none of them.
  steps.push({
    id: 'acl-workers-root',
    kind: 'set-acl',
    path: /^[A-Za-z]:$/.test(workersRoot) ? `${workersRoot}\\` : workersRoot,
    writeAces: [],
    readAces: [operatorAce],
    statAces: [{ sid: '$group' }],
    denyAces: [],
  });

  for (const slot of slots) {
    const root = `${workersRoot}\\${slot}`;
    const writeAces: AclAce[] = [
      { sid: `$slot:${slot}` },
      { sid: `$capability:${slot}` },
      { sid: operatorSid.startsWith('S-') ? operatorSid : '$operator' },
    ];
    assertWriteAcesSafe(writeAces, root);
    steps.push({
      id: `acl-${slot}-root`,
      kind: 'set-acl',
      path: root,
      writeAces,
      denyAces: [],
    });
  }

  // Timon's MCP scripts: the operator publishes them, the worker accounts read and run them and change nothing.
  assertWriteAcesSafe([operatorAce], runtimeDir);
  steps.push({ id: 'acl-runtime', kind: 'set-acl', path: runtimeDir, writeAces: [operatorAce], readAces: [{ sid: '$group' }], denyAces: [] });

  for (const [index, path] of config.protectedPaths.entries()) {
    const denyAces: AclAce[] = [{ sid: '$group' }];
    const writeAces: AclAce[] = [
      { sid: operatorSid.startsWith('S-') ? operatorSid : '$operator' },
    ];
    assertWriteAcesSafe(writeAces, path);
    steps.push({
      id: `acl-protected-${index}`,
      kind: 'set-acl',
      path,
      writeAces,
      denyAces,
    });
  }

  for (const slot of slots) {
    const account = accounts[slot];
    // The script that applies the plan swaps both markers for the operator's
    // SID and the policy file it writes (the broker reads only `--policy`).
    const taskXml = renderSlotTaskXml({
      account,
      operatorSid: operatorSid.startsWith('S-') ? operatorSid : TASK_OPERATOR_MARKER,
      program: launcherPath,
      arguments: `broker --policy "${TASK_POLICY_MARKER}${slot}.policy"`,
      startDelay: slotStartDelay(slot),
    });
    const shape = slotTaskMeetsFenceShape(taskXml);
    if (!shape.ok) throw new Error(`plan task XML for ${slot} is invalid: ${shape.reason}`);
    steps.push({
      id: `register-task-${slot}`,
      kind: 'register-task',
      slot,
      account,
      logon: 'Password',
      program: launcherPath,
      taskXml,
    });
  }

  for (const slot of slots) {
    steps.push({
      id: `rotate-password-${slot}`,
      kind: 'rotate-password',
      slot,
      account: accounts[slot],
    });
  }

  for (const slot of slots) {
    steps.push({
      id: `cli-login-${slot}`,
      kind: 'cli-login',
      slot,
      account: accounts[slot],
    });
  }

  steps.push({ id: 'write-manifest', kind: 'write-manifest', relativePath: 'winfence/manifest.json' });
  return steps;
}

function slotSidMap(manifest: WindowsFenceManifest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const slot of manifest.slots) out[slot.id] = slot.sid;
  return out;
}

function sameSidMap(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if ((a[key] ?? '').toUpperCase() !== (b[key] ?? '').toUpperCase()) return false;
  }
  return true;
}

const ACCEPT_NEXT = 'Run `timon doctor --accept-winfence` after the self-test passes, or re-run provision-winfence.ps1 if accounts changed';
const PROVISION_NEXT = 'Run provision-winfence.ps1 as administrator (preview with -WhatIf first), then `timon doctor --accept-winfence`';

/**
 * Pure status from probe, manifest, binding and live config. Never `ready`
 * without a binding. Drift of launcher hash, slot SID, protected paths or
 * Windows build → `failed` with `fence_stale`.
 */
export function deriveWindowsFenceStatus(
  probe: WinfenceProbe,
  manifest: WindowsFenceManifest | null,
  binding: ReadinessBinding | null,
  config: WindowsFenceStatusConfig,
): DerivedWindowsFenceStatus {
  if (!probe.available) {
    return {
      state: 'unsupported',
      reason: probe.reason ?? 'the Windows fence launcher is not available on this machine',
      code: 'fence_unavailable',
      nextStep: 'Install a Timon build that ships timon-winfence, or build it for this checkout',
      binding,
    };
  }

  if (binding === null) {
    return {
      state: 'provisioning',
      reason: manifest
        ? 'the Windows fence is provisioned but has no readiness binding yet'
        : 'the Windows fence has not been provisioned or accepted yet',
      code: 'needs_provision',
      nextStep: PROVISION_NEXT,
      binding: null,
    };
  }

  if (manifest === null) {
    return {
      state: 'failed',
      reason: 'a readiness binding exists but the Windows fence manifest is missing',
      code: 'fence_stale',
      nextStep: PROVISION_NEXT,
      binding,
    };
  }

  if (config.brokerSha256.toLowerCase() !== binding.brokerSha256.toLowerCase()) {
    return {
      state: 'failed',
      reason: 'the Windows fence launcher hash no longer matches the readiness binding',
      code: 'fence_stale',
      nextStep: ACCEPT_NEXT,
      binding,
    };
  }

  if (!sameSidMap(binding.slotSids, slotSidMap(manifest))) {
    return {
      state: 'failed',
      reason: 'a Windows fence slot SID no longer matches the readiness binding',
      code: 'fence_stale',
      nextStep: ACCEPT_NEXT,
      binding,
    };
  }

  const fingerprint = computeAclFingerprint(manifest.protectedPaths, config.protectedPaths);
  if (fingerprint !== binding.aclFingerprint) {
    return {
      state: 'failed',
      reason: 'a protected path was added or changed; the ACL fingerprint no longer matches the readiness binding',
      code: 'fence_stale',
      nextStep: ACCEPT_NEXT,
      binding,
    };
  }

  if (config.windowsBuild !== binding.windowsBuild) {
    return {
      state: 'failed',
      reason: `the Windows build changed (binding ${binding.windowsBuild}, now ${config.windowsBuild})`,
      code: 'fence_stale',
      nextStep: ACCEPT_NEXT,
      binding,
    };
  }

  if (manifest.launcher.sha256.toLowerCase() !== binding.brokerSha256.toLowerCase()) {
    return {
      state: 'failed',
      reason: 'the Windows fence manifest launcher hash no longer matches the readiness binding',
      code: 'fence_stale',
      nextStep: ACCEPT_NEXT,
      binding,
    };
  }

  return {
    state: 'ready',
    reason: null,
    code: null,
    nextStep: null,
    binding,
  };
}
