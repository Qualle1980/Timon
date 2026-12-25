/**
 * The morning line of the night shift. Authentication declared here: every route requires a
 * signed-in superadmin session, like the end-of-workday routes; daemon and mission tokens, paired
 * devices and other users are refused with 403, anonymous with 401. The answer also refuses a
 * non-same-origin browser.
 *
 * GET  /api/night-shift                  the one night to show, or null
 * GET  /api/night-shift/file/:id/:index  one file of that night's result, by its number
 * POST /api/night-shift/decide           yes (notes an open item; publishes nothing) or no
 */
import { basename, extname } from 'node:path';
import type { IRouter, Request, Response } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { dbApi } from '../../db.js';
import { loadConfig } from '../../agent.js';
import { mainAgentName } from '../../main-agent.js';
import { checkNightFile } from '../../night-shift-result.js';
import { canDecide, decideNight, getNightRun, morningNight, type NightRun } from '../../night-shift-store.js';
import { auditRequest } from '../../users/audit-actor.js';
import { forbidden, isSessionAuth, rejectUnlessAskedByPerson } from '../../users/identity.js';
import { isNonSameOriginMutation } from './auth.js';

/** Shown in the page; anything else is downloaded. */
const SHOWN: Record<string, { type: string; media: 'video' | 'image' | 'text' }> = {
  '.mp4': { type: 'video/mp4', media: 'video' },
  '.webm': { type: 'video/webm', media: 'video' },
  '.mov': { type: 'video/quicktime', media: 'video' },
  '.png': { type: 'image/png', media: 'image' },
  '.jpg': { type: 'image/jpeg', media: 'image' },
  '.jpeg': { type: 'image/jpeg', media: 'image' },
  '.webp': { type: 'image/webp', media: 'image' },
  '.txt': { type: 'text/plain; charset=utf-8', media: 'text' },
  '.md': { type: 'text/plain; charset=utf-8', media: 'text' },
};

function rejectUnlessOwner(req: Request, res: Response): boolean {
  if (rejectUnlessAskedByPerson(req, res)) return true;
  if (!isSessionAuth(req.auth) || !req.auth.isSuperadmin) {
    return forbidden(req, res, {
      kind: 'operator',
      reason: 'only a superadmin signed in to this app may see the night shift',
      hint: 'Sign in as the owner in the TIMON interface and try again.',
    });
  }
  return false;
}

function view(run: NightRun, now: number) {
  return {
    id: run.id,
    kind: run.kind,
    mode: run.mode,
    state: run.state,
    endedAt: run.endedAt,
    title: run.title,
    summary: run.summary,
    reason: run.reason,
    canDecide: canDecide(run, now),
    // Numbers and names: no path of this machine leaves.
    files: run.files.map((file, index) => ({ index, name: basename(file), media: SHOWN[extname(file).toLowerCase()]?.media ?? 'other' })),
    changed: run.changed,
  };
}

function workspace(): string | null {
  try {
    const main = mainAgentName();
    return (main ? loadConfig(main).cwd : null) ?? null;
  } catch {
    return null;
  }
}

const DecideBody = z.object({
  id: z.string().min(1).max(100),
  decision: z.enum(['yes', 'no']),
  /** The words of the open item, in the person's language. */
  label: z.string().trim().min(1).max(200).optional(),
});

export function registerNightShiftRoutes(app: IRouter): void {
  app.get('/api/night-shift', (req, res) => {
    if (rejectUnlessOwner(req, res)) return;
    const now = Date.now();
    const run = morningNight(now);
    res.json({ item: run ? view(run, now) : null });
  });

  app.get('/api/night-shift/file/:id/:index', (req, res) => {
    if (rejectUnlessOwner(req, res)) return;
    const run = getNightRun(String(req.params.id));
    const stored = run?.files[Number(req.params.index)];
    const space = workspace();
    // Checked again now: what was a plain file at night may be something else by morning.
    const checked = run && stored ? checkNightFile(stored, run.folder, space ? [run.folder, space] : [run.folder]) : null;
    if (!checked?.ok) {
      res.status(404).json(apiError('night_shift_file_missing', 'that file is not there'));
      return;
    }
    const shown = SHOWN[extname(checked.path).toLowerCase()];
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    // Always with its name: the desktop app opens a copy under it.
    res.attachment(basename(checked.path));
    if (shown) res.setHeader('Content-Disposition', String(res.getHeader('Content-Disposition')).replace(/^attachment/, 'inline'));
    res.setHeader('Content-Type', shown?.type ?? 'application/octet-stream');
    res.sendFile(checked.path, { dotfiles: 'allow' });
  });

  app.post('/api/night-shift/decide', (req, res) => {
    if (rejectUnlessOwner(req, res)) return;
    if (isNonSameOriginMutation(req)) {
      res.status(403).json(apiError('cross_site_refused', 'cross-site request refused'));
      return;
    }
    const body = DecideBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json(apiError('night_shift_invalid', 'body needs { id: string, decision: "yes" | "no" }'));
      return;
    }
    const { id, decision, label } = body.data;
    if (!decideNight(id, decision, Date.now())) {
      res.status(409).json(apiError('night_shift_closed', 'this result is already answered, expired or not finished'));
      return;
    }
    const run = getNightRun(id)!;
    if (decision === 'yes') {
      // An open item and nothing else: publishing stays a step of its own, asked for by the person.
      dbApi.insertProjectTodo({
        text: `${label ?? 'Night shift'}: ${run.title}`,
        notes: [run.summary, run.folder, ...run.files, run.nextStep].filter(Boolean).join('\n'),
        author: 'night-shift',
        ownerUserId: req.auth!.user?.id ?? null,
      });
    }
    auditRequest(req, `night_shift.${decision}`, id);
    res.json({ decided: decision });
  });
}
