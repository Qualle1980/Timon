import { proxyJson } from '@/lib/ui/proxy';
import { requireMaintenanceJson } from '../require-json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Last live-update result and whether the feature is configured. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/maintenance/live-update');
}

/** Start the Windows live-update scheduled task (daemon restarts). */
export async function POST(req: Request): Promise<Response> {
  const refused = requireMaintenanceJson(req);
  if (refused) return refused;
  return proxyJson('POST', '/api/maintenance/live-update', {});
}
