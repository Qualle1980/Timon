import { proxyJson } from '@/lib/ui/proxy';
import { requireMaintenanceJson } from '../../maintenance/require-json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Move listed leftover paths to the Recycle Bin (morning briefing OK). */
export async function POST(req: Request): Promise<Response> {
  const refused = requireMaintenanceJson(req);
  if (refused) return refused;
  const body = await req.json().catch(() => null);
  return proxyJson('POST', '/api/own-scratch-leftovers/trash', body ?? {});
}
