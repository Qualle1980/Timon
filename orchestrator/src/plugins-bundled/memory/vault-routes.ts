/**
 * P17 - Obsidian vault adapter routes. Search is open to every authenticated
 * caller (missions included); a proposal may come from a mission; only a
 * signed-in person decides one. There is no route that removes a note.
 */
import type { Request, Response, Router } from 'express';
import { apiError } from '../../api-error.js';
import { delegatingAgent } from '../../delegation-guard.js';
import { forbidden, isPersonAuth, rejectUnlessAskedByPerson, requireAuth } from '../../users/identity.js';
import { dbApi } from '../../db.js';
import { userAllows } from '../../users/permissions.js';
import {
  VaultError, approveVaultProposal, configuredVaultRoot, getVaultProposal, listVaultProposals,
  proposeVaultChange, rejectVaultProposal, searchVault, type VaultProposalStatus,
} from '../../vault.js';

function refuse(res: Response, err: unknown): void {
  if (err instanceof VaultError) {
    const status = err.code === 'vault_off' ? 503
      : err.code === 'proposal_not_found' ? 404
        : err.code === 'proposal_stale' || err.code === 'proposal_decided' || err.code === 'vault_changed' ? 409
          : err.code === 'delete_blocked' || err.code === 'path_outside_vault' || err.code === 'path_protected' ? 403
            : 400;
    res.status(status).json(apiError(`vault_${err.code}`, err.message));
    return;
  }
  res.status(500).json(apiError('vault_failed', (err as Error).message));
}

/**
 * A person deciding a vault proposal: signed in AND holding `memory:write`
 * explicitly. `agents:manage` does not imply it here (it does for memory rules).
 */
function rejectUnlessVaultApprover(req: Request, res: Response): boolean {
  if (rejectUnlessAskedByPerson(req, res)) return true;
  const user = req.auth?.user;
  if (user && userAllows(user, dbApi.listPermissionsForUser(user.id), 'memory:write')) return false;
  return forbidden(req, res, { kind: 'permission', permission: 'memory:write' });
}

function proposer(req: Request): string | null {
  return delegatingAgent(req) ?? req.auth?.user?.id ?? null;
}

export function registerVaultRoutes(app: Router): void {
  app.get('/api/vault/search', (req, res) => {
    if (!requireAuth(req, res)) return;
    try {
      const root = configuredVaultRoot();
      if (!root) throw new VaultError('vault_off', 'the Obsidian vault is not configured (setting TIMON_VAULT_PATH)');
      res.json(searchVault(root, String(req.query.q ?? ''), { limit: Number(req.query.limit) || undefined }));
    } catch (err) { refuse(res, err); }
  });

  app.post('/api/vault/proposals', (req, res) => {
    if (!requireAuth(req, res)) return;
    try {
      const root = configuredVaultRoot();
      if (!root) throw new VaultError('vault_off', 'the Obsidian vault is not configured (setting TIMON_VAULT_PATH)');
      const p = proposeVaultChange(root, (req.body ?? {}) as Record<string, unknown> as { path: unknown }, proposer(req));
      res.status(201).json({ proposal: p, note: 'proposed, waiting for a person; nothing was written' });
    } catch (err) { refuse(res, err); }
  });

  app.get('/api/vault/proposals', (req, res) => {
    if (!requireAuth(req, res)) return;
    const s = typeof req.query.status === 'string' ? req.query.status as VaultProposalStatus : undefined;
    res.json({ proposals: listVaultProposals(s) });
  });

  app.get('/api/vault/proposals/:id', (req, res) => {
    if (!requireAuth(req, res)) return;
    const p = getVaultProposal(req.params.id);
    if (!p) { res.status(404).json(apiError('vault_proposal_not_found', 'no such proposal')); return; }
    res.json({ proposal: p });
  });

  app.post('/api/vault/proposals/:id/approve', (req, res) => {
    if (rejectUnlessVaultApprover(req, res)) return;
    try {
      const root = configuredVaultRoot();
      if (!root) throw new VaultError('vault_off', 'the Obsidian vault is not configured (setting TIMON_VAULT_PATH)');
      const auth = req.auth;
      const by = auth && isPersonAuth(auth) ? auth.user?.id ?? null : null;
      res.json({ proposal: approveVaultProposal(root, req.params.id, by) });
    } catch (err) { refuse(res, err); }
  });

  app.post('/api/vault/proposals/:id/reject', (req, res) => {
    if (rejectUnlessVaultApprover(req, res)) return;
    try {
      res.json({ proposal: rejectVaultProposal(req.params.id, req.auth?.user?.id ?? null) });
    } catch (err) { refuse(res, err); }
  });
}
