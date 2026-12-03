import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The mission list's search (`GET /api/missions/search`).
 *
 * Auth is the session cookie, relayed by `proxyJson` like the other mission
 * reads. The daemon token never reaches the browser. The body stays the
 * daemon's `{ hits, progress }`; this route does not reshape it. Only the
 * query fields that route already accepts are forwarded.
 */
export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const qs = new URLSearchParams();
  for (const key of ['q', 'limit', 'agent', 'project', 'since', 'until'] as const) {
    const value = url.searchParams.get(key);
    if (value !== null) qs.set(key, value);
  }
  return proxyJson('GET', `/api/missions/search?${qs}`);
}
