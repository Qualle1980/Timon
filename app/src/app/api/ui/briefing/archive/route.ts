import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Archived briefings, newest first. `?includeRemoved=1` keeps soft-removed rows. */
export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const qs = url.searchParams.toString();
  return proxyJson('GET', `/api/briefing/archive${qs ? `?${qs}` : ''}`);
}
