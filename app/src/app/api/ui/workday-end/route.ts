import { proxyJson } from '@/lib/ui/proxy';
import { requireMaintenanceJson } from '../maintenance/require-json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Current or last end-of-workday run, configuration, and guard state. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/workday-end');
}

/** Start an end-of-workday run (`probe` = trial without power-off). */
export async function POST(req: Request): Promise<Response> {
  const refused = requireMaintenanceJson(req);
  if (refused) return refused;
  const body = await req.json().catch(() => null);
  return proxyJson('POST', '/api/workday-end', body ?? {});
}
