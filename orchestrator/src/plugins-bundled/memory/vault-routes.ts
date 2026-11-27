/**
 * P17 - Obsidian vault adapter routes. Search is open to every authenticated
 * caller (missions included); a proposal may come from a mission; only a
 * signed-in person decides one. There is no route that removes a note.
 */
import type { Request, Response, Router } from 'express';
import { apiError } from '../../api-error.js';
import { delegatingAgent } from '../../delegation-guard.js';
import { isPersonAuth, rejectIfDenied, rejectUnlessAskedByPerson, requireAuth } from '../../users/identity.js';
import {
  VaultError, approveVaultProposal, configuredVaultRoot, getVaultProposal, listVaultProposals,
  proposeVaultChange, rejectVaultProposal, searchVault, type VaultProposalStatus,
} from '../../vault.js';

function refuse(res: Response, err: unknown): void {
  if (err instanceof VaultError) {
    const status = err.code === 'vault_off' ? 503
      : err.code === 'proposal_not_found' ? 404
        : err.code === 'proposal_stale' || err.code === 'proposal_decided' ? 409
          : err.code === 'delete_blocked' || err.code === 'path_outside_vault' || err.code === 'path_protected' ? 403
            : 400;
    res.status(status).json(apiError(`vault_${err.code}`, err.message));
    return;
  }
  res.status(500).json(apiError('vault_failed', (err as Error).message));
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
    if (rejectUnlessAskedByPerson(req, res) || rejectIfDenied(req, res, 'memory:write')) return;
    try {
      const root = configuredVaultRoot();
      if (!root) throw new VaultError('vault_off', 'the Obsidian vault is not configured (setting TIMON_VAULT_PATH)');
      const auth = req.auth;
      const by = auth && isPersonAuth(auth) ? auth.user?.id ?? null : null;
      res.json({ proposal: approveVaultProposal(root, req.params.id, by) });
    } catch (err) { refuse(res, err); }
  });

  app.post('/api/vault/proposals/:id/reject', (req, res) => {
    if (rejectUnlessAskedByPerson(req, res) || rejectIfDenied(req, res, 'memory:write')) return;
    try {
      res.json({ proposal: rejectVaultProposal(req.params.id, req.auth?.user?.id ?? null) });
    } catch (err) { refuse(res, err); }
  });
}
