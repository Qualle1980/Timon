import { proxyJson } from '@/lib/ui/proxy';
import { requireMaintenanceJson } from '../../maintenance/require-json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Dismiss the morning report card for a finished end-of-workday run. */
export async function POST(req: Request): Promise<Response> {
  const refused = requireMaintenanceJson(req);
  if (refused) return refused;
  const body = await req.json().catch(() => null);
  return proxyJson('POST', '/api/workday-end/dismiss-report', body ?? {});
}
