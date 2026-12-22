import { requestLocale } from '@/lib/locale-server';
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Today's archived briefing when it has not been marked seen yet. */
export async function GET(): Promise<Response> {
  // The language goes along: the daemon makes the briefing's audio ahead of the next click.
  return proxyJson('GET', `/api/briefing/unseen?locale=${encodeURIComponent(await requestLocale())}`);
}
