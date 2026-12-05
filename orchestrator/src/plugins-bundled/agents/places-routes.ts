/**
 * `GET /api/places` — the place board the app's slot bar and its cockpit card read
 * (`places.ts`): the General's place and the three worker places, who holds each and in
 * what state. Read only: ending a holder goes through the mission's own stop
 * (`DELETE /api/missions/:id`), never a second path.
 *
 * Authentication declared here: a signed-in person, a paired device or a token; an
 * anonymous caller is refused even on the first-run open API. A mission the caller may not
 * read keeps its place taken but unnamed.
 */
import type { IRouter } from 'express';
import { placeBoard } from '../../agent.js';
import { rejectUnlessAny, requireAuth, viewerFromRequest } from '../../users/identity.js';
import { scopedDb } from '../../users/scoped-db.js';

export function registerPlacesRoutes(app: IRouter): void {
  app.get('/api/places', (req, res) => {
    if (!requireAuth(req, res)) return;
    if (rejectUnlessAny(req, res, ['missions:read'])) return;
    const scoped = scopedDb(viewerFromRequest(req));
    res.setHeader('Cache-Control', 'no-store');
    res.json(placeBoard((id) => scoped.getMission(id) != null));
  });
}
