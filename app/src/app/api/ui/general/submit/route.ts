import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The person's message to the General (P13 design 2.3): the daemon checks person and owner.
export async function POST(req: Request): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', '/api/general/submit', body);
}
