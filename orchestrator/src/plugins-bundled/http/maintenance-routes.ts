/**
 * Person-only maintenance routes for the Windows live install: unlock a fenced
 * worker slot, start the live-update scheduled task, and publish/merge a TIMON
 * branch. Authentication declared here: every mutating route and every read of
 * job/live-update state requires a signed-in person (`rejectUnlessAskedByPerson`);
 * the daemon token and agents are refused with 403. Anonymous → 401.
 */
import type { IRouter } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { config } from '../../config/load.js';
import {
  latestMaintenanceJob,
  maintenanceJobBusy,
  parseArgvSetting,
  readLiveUpdateResult,
  runLiveUpdateTask,
  startMergeJob,
  startPublishJob,
  TIMON_WORKTREE_PATH,
} from '../../host/maintenance.js';
import { getHost } from '../../host/index.js';
import { lockedSlotRefusal, type WindowsAccountFence } from '../../host/windows-fence.js';
import { FENCE_SLOT_IDS, type WorkerSlotId } from '../../host/windows-fence-manifest.js';
import { settingStr } from '../../settings.js';
import { rejectUnlessAskedByPerson } from '../../users/identity.js';

function windowsFence(): WindowsAccountFence | null {
  const fence = getHost().fence;
  if (!fence || fence.mechanism !== 'windows-account') return null;
  return fence as WindowsAccountFence;
}

function fenceEnabled(): boolean {
  return config().host.isolation.windows.enabled === true;
}

const SlotParam = z.enum(FENCE_SLOT_IDS);
const PublishBody = z.object({ worktree: z.string().min(1) });
const MergeBody = z.object({ pr: z.number().int().positive() });

export function registerMaintenanceRoutes(app: IRouter): void {
  /**
   * Lift the daemon's out-of-job lock of a worker slot. When the broker itself
   * still refuses launches, run its reset through the host hull (no elevation:
   * same client path as probe/launch) and report what lockedSlotRefusal would say.
   */
  app.post('/api/maintenance/slots/:slot/unlock', (req, res) => {
    if (rejectUnlessAskedByPerson(req, res)) return;
    const parsed = SlotParam.safeParse(req.params.slot);
    if (!parsed.success) {
      res.status(400).json(apiError('maintenance_slot_invalid', 'expected a worker slot id (w1, w2, w3, or wg)', {
        slot: String(req.params.slot ?? '').slice(0, 40),
      }));
      return;
    }
    if (!fenceEnabled()) {
      res.status(409).json(apiError('maintenance_fence_off', 'the Windows worker fence is turned off'));
      return;
    }
    const fence = windowsFence();
    if (!fence) {
      res.status(409).json(apiError('maintenance_fence_off', 'the Windows worker fence is not available on this host'));
      return;
    }
    const slot = parsed.data as WorkerSlotId;
    const cause = fence.outsideLock(slot);
    const unlocked = fence.unlockSlot(slot);
    fence.refreshProbe?.(true);
    const brokerReason = fence.lockedReason(slot);
    let brokerReset: { command: string; ok: boolean; detail: string } | null = null;
    let brokerNextStep: string | null = null;
    if (brokerReason) {
      const resetCmd = fence.resetCommand(slot) ?? 'timon-winfence client … reset';
      const refusal = lockedSlotRefusal(slot, {
        available: false, answered: true, wire: 1, outerJob: false, reason: brokerReason,
      }, resetCmd);
      brokerNextStep = refusal.nextStep;
      brokerReset = fence.resetBroker(slot);
    }
    res.json({
      slot,
      unlocked,
      wasLocked: cause !== null,
      cause: cause ? { since: cause.since, line: cause.line } : null,
      broker: brokerReason
        ? {
          stillRefuses: true,
          reason: brokerReason,
          nextStep: brokerNextStep,
          reset: brokerReset,
        }
        : { stillRefuses: false, reason: null, nextStep: null, reset: null },
    });
  });

  app.get('/api/maintenance/live-update', (req, res) => {
    if (rejectUnlessAskedByPerson(req, res)) return;
    const task = settingStr('TIMON_LIVE_UPDATE_TASK').trim();
    const resultPath = settingStr('TIMON_LIVE_UPDATE_RESULT').trim();
    res.json({
      configured: process.platform === 'win32' && task.length > 0,
      platform: process.platform,
      task: task || null,
      resultPath: resultPath || null,
      lastResult: resultPath ? readLiveUpdateResult(resultPath) : null,
    });
  });

  app.post('/api/maintenance/live-update', async (req, res) => {
    if (rejectUnlessAskedByPerson(req, res)) return;
    if (process.platform !== 'win32') {
      res.status(409).json(apiError('maintenance_live_update_not_windows', 'live update runs only on Windows'));
      return;
    }
    const task = settingStr('TIMON_LIVE_UPDATE_TASK').trim();
    if (!task) {
      res.status(409).json(apiError(
        'maintenance_live_update_not_configured',
        'TIMON_LIVE_UPDATE_TASK is empty: set the Windows scheduled task name to enable live update',
      ));
      return;
    }
    // Fire and forget: the task stops and restarts this daemon.
    const started = await runLiveUpdateTask(task);
    if (!started.ok) {
      res.status(500).json(apiError('maintenance_live_update_failed', started.detail));
      return;
    }
    res.status(202).json({ accepted: true, task, detail: started.detail });
  });

  app.get('/api/maintenance/jobs/latest', (req, res) => {
    if (rejectUnlessAskedByPerson(req, res)) return;
    const job = latestMaintenanceJob();
    res.json({ job, busy: maintenanceJobBusy() });
  });

  app.post('/api/maintenance/publish', (req, res) => {
    if (rejectUnlessAskedByPerson(req, res)) return;
    const publishArgv = parseArgvSetting(settingStr('TIMON_PUBLISH_COMMAND'));
    if (!publishArgv) {
      res.status(409).json(apiError(
        'maintenance_publish_not_configured',
        'TIMON_PUBLISH_COMMAND is empty: set a JSON argv array to enable publish',
      ));
      return;
    }
    const body = PublishBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json(apiError('maintenance_publish_invalid', 'body needs { worktree: absolute path }'));
      return;
    }
    const worktree = body.data.worktree;
    if (!TIMON_WORKTREE_PATH.test(worktree)) {
      res.status(400).json(apiError(
        'maintenance_worktree_invalid',
        'worktree must be an absolute path matching <drive>:\\wt\\timon-<id>',
        { worktree: worktree.slice(0, 120) },
      ));
      return;
    }
    if (maintenanceJobBusy()) {
      res.status(409).json(apiError('maintenance_job_busy', 'a maintenance job is already running'));
      return;
    }
    const checkArgv = parseArgvSetting(settingStr('TIMON_PUBLISH_CHECK_COMMAND'));
    const started = startPublishJob({ worktree, publishArgv, checkArgv });
    if (!started) {
      res.status(400).json(apiError(
        'maintenance_worktree_missing',
        'worktree path does not exist or is not a directory',
        { worktree: worktree.slice(0, 120) },
      ));
      return;
    }
    res.status(202).json({ accepted: true, kind: 'publish', job: latestMaintenanceJob() });
  });

  app.post('/api/maintenance/merge', (req, res) => {
    if (rejectUnlessAskedByPerson(req, res)) return;
    const mergeArgv = parseArgvSetting(settingStr('TIMON_MERGE_COMMAND'));
    if (!mergeArgv) {
      res.status(409).json(apiError(
        'maintenance_merge_not_configured',
        'TIMON_MERGE_COMMAND is empty: set a JSON argv array to enable merge',
      ));
      return;
    }
    const body = MergeBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json(apiError('maintenance_merge_invalid', 'body needs { pr: positive integer }'));
      return;
    }
    if (maintenanceJobBusy()) {
      res.status(409).json(apiError('maintenance_job_busy', 'a maintenance job is already running'));
      return;
    }
    const started = startMergeJob({ pr: body.data.pr, mergeArgv });
    if (!started) {
      res.status(409).json(apiError('maintenance_job_busy', 'a maintenance job is already running'));
      return;
    }
    res.status(202).json({ accepted: true, kind: 'merge', job: latestMaintenanceJob() });
  });
}
