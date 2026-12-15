import { proxyJson } from '@/lib/ui/proxy';
import { requireMaintenanceJson } from '../../maintenance/require-json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Cancel the end-of-workday run and lift the dispatch hold. */
export async function POST(req: Request): Promise<Response> {
  const refused = requireMaintenanceJson(req);
  if (refused) return refused;
  return proxyJson('POST', '/api/workday-end/cancel', {});
}
