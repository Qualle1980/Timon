import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The search profile, replaced whole; the daemon checks the shape.
export async function PUT(req: Request): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const body = await req.json().catch(() => ({}));
  return proxyJson('PUT', '/api/jobs/profile', body);
}
