import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The one night to show in the morning, or `{ item: null }`. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/night-shift');
}
