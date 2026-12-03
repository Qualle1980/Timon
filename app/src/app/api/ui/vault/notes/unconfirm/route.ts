import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The person's own decision on a note: the daemon checks the signed-in person and memory:write.
export async function POST(req: Request): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', '/api/vault/notes/unconfirm', body);
}
