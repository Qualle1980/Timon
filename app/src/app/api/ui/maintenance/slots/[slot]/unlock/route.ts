import { proxyJson } from '@/lib/ui/proxy';
import { requireMaintenanceJson } from '../../../require-json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Person-only unlock of a fenced worker slot (`POST /api/maintenance/slots/:slot/unlock`). */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ slot: string }> },
): Promise<Response> {
  const refused = requireMaintenanceJson(req);
  if (refused) return refused;
  const { slot } = await params;
  return proxyJson('POST', `/api/maintenance/slots/${encodeURIComponent(slot)}/unlock`, {});
}
