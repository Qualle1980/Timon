import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Today's archived briefing when it has not been marked seen yet. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/briefing/unseen');
}
