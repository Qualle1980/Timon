/**
 * Shared provision-plan inputs and exporter for the Windows fence operator scripts (P16c-2).
 *
 * Writes `scripts/winfence/plan-steps.json` so the PowerShell scripts and the
 * static test read the same `planProvision` output. Pure inputs only: no host
 * state. Throwaway roots use a marker the scripts expand to a temp path.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planProvision, type ProvisionConfig, type ProvisionFacts, type ProvisionStep } from './windows-fence-manifest.js';

/** Marker path: throwaway scripts replace it with a directory under the process temp root. */
export const THROWAWAY_ROOT_MARKER = '__THROWAWAY_ROOT__';
export const TIMON_HOME_MARKER = '__TIMON_HOME__';
/**
 * Marker path: the scripts replace it with the workers root of this PC (P16d-11): `-WorkerRoot`, else the
 * worker drive (a fixed NTFS volume labelled `TimonWorkers`, `W:\`), else `D:\TimonWorkers` as before.
 */
export const WORKER_ROOT_MARKER = '__WORKER_ROOT__';

export const DEFAULT_PLAN_FACTS: ProvisionFacts = {
  timonUserCount: 1,
  windowsBuild: 'export',
};

export const DEFAULT_PLAN_CONFIG: ProvisionConfig = {
  // The scripts replace the marker with -TimonHome (the real Timon home of this PC).
  protectedPaths: [TIMON_HOME_MARKER],
  workersRoot: WORKER_ROOT_MARKER,
  launcherPath: 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe',
  operatorSid: '$operator',
  // The General's own account and slot (`wg`, `timon-general`); the throwaway plan has no General.
  generalSlot: true,
};

/** Throwaway: test accounts under a temp marker; never D:\\TimonWorkers or an operator profile. */
export const THROWAWAY_PLAN_CONFIG: ProvisionConfig = {
  protectedPaths: [],
  workersRoot: THROWAWAY_ROOT_MARKER,
  accounts: { w1: 'timon-test-w1', w2: 'timon-test-w2', w3: 'timon-test-w3' },
  groupName: 'timon-test-workers',
  launcherPath: 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe',
  operatorSid: '$operator',
};

export type PlanBundle = {
  readonly config: ProvisionConfig;
  readonly facts: ProvisionFacts;
  readonly steps: ProvisionStep[];
};

export type PlanStepsFile = {
  readonly version: 1;
  readonly default: PlanBundle;
  readonly throwaway: PlanBundle;
};

export function buildPlanStepsFile(
  facts: ProvisionFacts = DEFAULT_PLAN_FACTS,
): PlanStepsFile {
  return {
    version: 1,
    default: {
      config: DEFAULT_PLAN_CONFIG,
      facts,
      steps: planProvision(DEFAULT_PLAN_CONFIG, facts),
    },
    throwaway: {
      config: THROWAWAY_PLAN_CONFIG,
      facts,
      steps: planProvision(THROWAWAY_PLAN_CONFIG, facts),
    },
  };
}

export function planStepsJsonPath(repoRoot?: string): string {
  const root = repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  return join(root, 'scripts', 'winfence', 'plan-steps.json');
}

/** Write plan-steps.json next to the operator scripts. Returns the absolute path. */
export function writePlanStepsJson(repoRoot?: string): string {
  const outPath = planStepsJsonPath(repoRoot);
  mkdirSync(dirname(outPath), { recursive: true });
  const payload = buildPlanStepsFile();
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return outPath;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const stdoutOnly = process.argv.includes('--stdout');
  const payload = buildPlanStepsFile();
  if (stdoutOnly) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else {
    const path = writePlanStepsJson();
    process.stderr.write(`wrote ${path}\n`);
  }
}
