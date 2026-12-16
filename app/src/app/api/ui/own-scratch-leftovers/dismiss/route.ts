import { proxyJson } from '@/lib/ui/proxy';
import { requireMaintenanceJson } from '../../maintenance/require-json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Dismiss the leftover notice line in Needs you. */
export async function POST(req: Request): Promise<Response> {
  const refused = requireMaintenanceJson(req);
  if (refused) return refused;
  return proxyJson('POST', '/api/own-scratch-leftovers/dismiss', {});
}
