import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Make a briefing now, even when today's exists (the card's refresh). The daemon checks the person.
export async function POST(req: Request): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  return proxyJson('POST', '/api/briefing/run', {});
}
