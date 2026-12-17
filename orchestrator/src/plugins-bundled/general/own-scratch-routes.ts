/**
 * Own-scratch leftovers: the General lists what it may offer on a path_delete card;
 * the signed-in owner reads the evening notice for Needs you and may dismiss it.
 *
 * Auth:
 * - GET /api/general/own-scratch — General mission token only (same gate as path_delete).
 * - GET/POST /api/own-scratch-leftovers — signed-in superadmin session only; anonymous and
 *   other agents get nothing.
 */
import type { Router } from 'express';
import { apiError } from '../../api-error.js';
import { adviserConfigured, leftoverAdviserView } from '../../evening-adviser.js';
import { isGeneralConversation } from '../../general-conversation.js';
import { mainAgentName } from '../../main-agent.js';
import { leftoversDetail, listOwnScratchLeftovers } from '../../own-scratch-list.js';
import {
  dismissLeftoversNotice,
  readLeftoversNotice,
} from '../../own-scratch-leftovers-store.js';
import { tokenMission } from '../../delegation-guard.js';
import { auditRequest } from '../../users/audit-actor.js';
import {
  forbidden,
  isMissionAuth,
  isSessionAuth,
  rejectUnlessAskedByPerson,
  requireAuth,
} from '../../users/identity.js';
import { isNonSameOriginMutation } from '../http/auth.js';
import { existsSync } from 'node:fs';

function rejectUnlessGeneralMission(req: Parameters<typeof requireAuth>[0], res: Parameters<typeof requireAuth>[1]): { agent: string; missionId: string } | null {
  const auth = requireAuth(req, res);
  if (!auth) return null;
  const mission = isMissionAuth(auth) && auth.missionId ? tokenMission(req) : null;
  const general = mainAgentName();
  const isGeneral = !!mission && (isGeneralConversation(mission.id)
    || (!!general && mission.agent_name.toLowerCase() === general.toLowerCase()));
  if (!mission || !isGeneral) {
    res.status(403).json(apiError('general_only', 'only the General lists its own scratch leftovers'));
    return null;
  }
  return { agent: mission.agent_name, missionId: mission.id };
}

function rejectUnlessSessionSuperadmin(req: Parameters<typeof requireAuth>[0], res: Parameters<typeof requireAuth>[1]): boolean {
  if (rejectUnlessAskedByPerson(req, res)) return true;
  if (!isSessionAuth(req.auth) || !req.auth.isSuperadmin) {
    return forbidden(req, res, {
      kind: 'operator',
      reason: 'only a superadmin signed in to this app may read the leftover notice',
      hint: 'Sign in as the owner in the TIMON interface and try again.',
    });
  }
  return false;
}

/**
 * Live-filter stored forgotten entries: gone paths drop out; empty notice clears the line.
 * With the evening adviser set up, only what it handed to the person stays on the list; what it still
 * has to look at is counted in `waiting` (a calm line, no card), and what it decided to leave is gone.
 */
function liveForgotten(): { live: ReturnType<typeof buildLive> | null; waiting: number } {
  const notice = readLeftoversNotice();
  if (!notice || notice.dismissed) return { live: null, waiting: 0 };
  let still = notice.entries.filter((e) => existsSync(e.path));
  let waiting = 0;
  if (adviserConfigured()) {
    const listedAt = Date.parse(notice.listedAt) || Date.now();
    const shown: typeof still = [];
    for (const e of still) {
      const view = leftoverAdviserView(e, listedAt);
      if (view === 'waiting') waiting += 1;
      else if (view !== 'done') shown.push(e);
    }
    still = shown;
  }
  if (still.length === 0) return { live: null, waiting };
  return { live: buildLive(notice, still), waiting };
}

function buildLive(notice: NonNullable<ReturnType<typeof readLeftoversNotice>>, still: NonNullable<ReturnType<typeof readLeftoversNotice>>['entries']) {
  // Only measured sizes enter the total; an unmeasured entry must not count as 0 bytes.
  const bytes = still.reduce((sum, e) => (e.sizeMeasured ? sum + e.bytes : sum), 0);
  return {
    listedAt: notice.listedAt,
    workDir: notice.workDir,
    count: still.length,
    bytes,
    detail: leftoversDetail({
      workDir: notice.workDir,
      listedAt: Date.parse(notice.listedAt) || Date.now(),
      entries: still,
      forgotten: still,
      forgottenCount: still.length,
      forgottenBytes: bytes,
      recentCount: 0,
      truncated: false,
      undecidedCount: 0,
    }),
    entries: still,
  };
}

export function registerOwnScratchRoutes(app: Router): void {
  /**
   * After the person confirms a project is finished: list the General's own scratch leftovers
   * that path_delete would accept, then ask with ONE path_delete card — never without the card,
   * never for a file the person brought in or the project's real data.
   */
  app.get('/api/general/own-scratch', (req, res) => {
    const general = rejectUnlessGeneralMission(req, res);
    if (!general) return;
    try {
      const list = listOwnScratchLeftovers({ missionId: general.missionId });
      auditRequest(req, 'own_scratch.listed', `${list.entries.length} ${list.forgottenCount}f`);
      res.json({
        ...list,
        message:
          'After the person confirms a project is finished, list your own leftovers of this project with this tool, '
          + 'then ask with ONE path_delete card for the paths that belong to that finished work. '
          + 'Never delete without the card. Never offer a file the person brought in or the project\'s real data. '
          + 'Entries marked recent are younger than 24 hours: prefer forgotten ones. '
          + 'Nothing here is deleted by listing.',
      });
    } catch (err) {
      console.error(`[own-scratch] list failed: ${(err as Error).message}`);
      if (!res.headersSent) res.status(500).json(apiError('own_scratch_list_failed', 'The leftover list could not be built.'));
    }
  });

  app.get('/api/own-scratch-leftovers', (req, res) => {
    if (rejectUnlessSessionSuperadmin(req, res)) return;
    const { live, waiting } = liveForgotten();
    res.json({ notice: live, generalAgent: mainAgentName(), adviserWaiting: waiting });
  });

  app.post('/api/own-scratch-leftovers/dismiss', (req, res) => {
    if (rejectUnlessSessionSuperadmin(req, res)) return;
    if (isNonSameOriginMutation(req)) {
      res.status(403).json(apiError('cross_site_refused', 'cross-site request refused'));
      return;
    }
    const ok = dismissLeftoversNotice();
    if (!ok) {
      res.status(404).json(apiError('own_scratch_notice_not_found', 'no leftover notice to dismiss'));
      return;
    }
    auditRequest(req, 'own_scratch.dismiss', 'current');
    res.json({ dismissed: true });
  });
}
