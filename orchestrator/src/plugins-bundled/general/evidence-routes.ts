/**
 * P13 S3b — the General mission's evidence and plan routes (design Kap. 4). Only the token of a
 * General mission reaches them (403 `general_only` for anyone else, a person included: the
 * person approves, the General researches). Off → 404. The auth chain's closed list (2.1)
 * already lets a General mission write here and nowhere else.
 */
import type { Request, Response, Router } from 'express';
import { apiError } from '../../api-error.js';
import { generalMode } from '../../general-port.js';
import { generalMissionOfRequest } from '../../general-guard.js';
import {
  generalContext, recordInventoryEvidence, recordLicenseEvidence, recordMemoryEvidence, recordUpstreamRun, recordUpstreamVerdict,
  submitPlan, upstreamTarget, type EvidenceFailure,
} from '../../general-evidence.js';
import { upstreamCheck, upstreamSearch, validateUpstreamQueries, type UpstreamDeps } from '../../general-upstream.js';

/** Network seams of the upstream routes; tests replace them, the daemon keeps the defaults. */
export const upstreamRouteDeps: { current: UpstreamDeps } = { current: {} };

type Ctx = NonNullable<ReturnType<typeof generalContext>>;

/** The General behind the request, or an answer already sent. */
export function generalOf(req: Request, res: Response): Ctx | null {
  if (generalMode() === 'off') {
    res.status(404).json(apiError('general_off', 'the General is switched off'));
    return null;
  }
  const missionId = generalMissionOfRequest(req);
  const ctx = missionId ? generalContext(missionId) : null;
  if (!ctx) {
    res.status(403).json(apiError('general_only', 'only the General mission records evidence and submits plans'));
    return null;
  }
  return ctx;
}

/** Each code a literal, so the app's message catalog check sees it. */
export function sendEvidenceFailure(res: Response, r: EvidenceFailure): void {
  switch (r.code) {
    case 'general_only': res.status(r.status).json(apiError('general_only', r.message)); return;
    case 'general_plan_not_found': res.status(r.status).json(apiError('general_plan_not_found', r.message)); return;
    case 'general_plan_not_editable': res.status(r.status).json(apiError('general_plan_not_editable', r.message)); return;
    case 'general_plan_changed': res.status(r.status).json(apiError('general_plan_changed', r.message)); return;
    case 'general_evidence_invalid': res.status(r.status).json(apiError('general_evidence_invalid', r.message)); return;
    case 'general_plan_invalid': res.status(r.status).json(apiError('general_plan_invalid', r.message)); return;
    case 'general_repo_not_in_scope': res.status(r.status).json(apiError('general_repo_not_in_scope', r.message)); return;
    case 'general_repo_unavailable': res.status(r.status).json(apiError('general_repo_unavailable', r.message)); return;
    case 'general_inventory_failed': res.status(r.status).json(apiError('general_inventory_failed', r.message)); return;
    case 'general_branch_unknown': res.status(r.status).json(apiError('general_branch_unknown', r.message)); return;
  }
}

function bodyOf(req: Request): Record<string, unknown> {
  const b = req.body as unknown;
  return b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, unknown> : {};
}

export function registerGeneralEvidenceRoutes(app: Router): void {
  app.post('/api/general/evidence/memory', (req, res) => {
    const ctx = generalOf(req, res);
    if (!ctx) return;
    const r = recordMemoryEvidence(ctx, bodyOf(req));
    if (!r.ok) { sendEvidenceFailure(res, r); return; }
    res.json(r);
  });

  app.post('/api/general/evidence/inventory', async (req, res) => {
    const ctx = generalOf(req, res);
    if (!ctx) return;
    const r = await recordInventoryEvidence(ctx, bodyOf(req));
    if (!r.ok) { sendEvidenceFailure(res, r); return; }
    res.json(r);
  });

  // general_upstream_search: the daemon searches GitHub and npm. Only a run where at least one
  // source answered counts as a search; one where every source failed is kept as `search_failed`.
  app.post('/api/general/evidence/upstream-search', async (req, res) => {
    const ctx = generalOf(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    const plan = upstreamTarget(ctx, body.planId);
    if ('ok' in plan) { sendEvidenceFailure(res, plan); return; }
    let queries: string[];
    try { queries = validateUpstreamQueries(body.queries); } catch (err) {
      res.status(400).json(apiError('general_evidence_invalid', (err as Error).message));
      return;
    }
    const entries = await upstreamSearch(queries, upstreamRouteDeps.current);
    const answered = entries.some((e) => !e.error);
    const r = recordUpstreamRun(plan, answered ? 'search' : 'search_failed', entries);
    if (!r.ok) { sendEvidenceFailure(res, r); return; }
    res.json({ ...r, counts: answered });
  });

  // general_upstream_check: the daemon fetches one found source; shown as "checked by the daemon", never a search.
  app.post('/api/general/evidence/upstream-check', async (req, res) => {
    const ctx = generalOf(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    const plan = upstreamTarget(ctx, body.planId);
    if ('ok' in plan) { sendEvidenceFailure(res, plan); return; }
    if (typeof body.url !== 'string' || body.url.length > 2000) {
      res.status(400).json(apiError('general_evidence_invalid', 'url is required'));
      return;
    }
    const result = await upstreamCheck(body.url, upstreamRouteDeps.current);
    const r = recordUpstreamRun(plan, 'check', result);
    if (!r.ok) { sendEvidenceFailure(res, r); return; }
    res.json(r);
  });

  app.post('/api/general/evidence/upstream-record', (req, res) => {
    const ctx = generalOf(req, res);
    if (!ctx) return;
    const r = recordUpstreamVerdict(ctx, bodyOf(req));
    if (!r.ok) { sendEvidenceFailure(res, r); return; }
    res.json(r);
  });

  app.post('/api/general/evidence/license', (req, res) => {
    const ctx = generalOf(req, res);
    if (!ctx) return;
    const r = recordLicenseEvidence(ctx, bodyOf(req));
    if (!r.ok) { sendEvidenceFailure(res, r); return; }
    res.json(r);
  });

  app.post('/api/general/plans/submit', async (req, res) => {
    const ctx = generalOf(req, res);
    if (!ctx) return;
    const r = await submitPlan(ctx, bodyOf(req));
    if (!r.ok) { sendEvidenceFailure(res, r); return; }
    res.json(r);
  });
}
