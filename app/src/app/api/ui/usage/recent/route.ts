import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Cost of today and of the last seven days, for the top bar beside the places. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/usage/recent');
}
