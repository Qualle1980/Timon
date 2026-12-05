import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The place board of the slot bar (`GET /api/places`): the session cookie goes along, nothing else. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/places');
}
