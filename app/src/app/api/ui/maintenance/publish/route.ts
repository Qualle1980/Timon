import { proxyJson } from '@/lib/ui/proxy';
import { requireMaintenanceJson } from '../require-json';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Check and upload a TIMON worktree as a PR (background job). */
export async function POST(req: Request): Promise<Response> {
  const refused = requireMaintenanceJson(req);
  if (refused) return refused;
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', '/api/maintenance/publish', body);
}
