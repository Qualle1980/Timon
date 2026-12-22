import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Yes or no to a night's result. */
export async function POST(req: Request): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  return proxyJson('POST', '/api/night-shift/decide', await req.json().catch(() => ({})));
}
