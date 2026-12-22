import { requestLocale } from '@/lib/locale-server';
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The latest daily briefing; the daemon answers only a signed-in person.
export async function GET(): Promise<Response> {
  // The language goes along: the daemon makes the briefing's audio ahead of the next click.
  return proxyJson('GET', `/api/briefing?locale=${encodeURIComponent(await requestLocale())}`);
}
