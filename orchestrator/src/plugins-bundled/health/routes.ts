/** `GET /api/admin/health`: the last look at the install, for its operators. Reading it measures nothing. */
import type { Router } from 'express';
import type { HealthEngine } from '../../health/engine.js';
import { requireSuperadmin } from '../../users/identity.js';

export function registerHealthRoutes(app: Router, engine: Pick<HealthEngine, 'latest'>): void {
  app.get('/api/admin/health', (req, res) => {
    if (!requireSuperadmin(req, res)) return;
    res.json({ report: engine.latest() });
  });
}
