import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The notes the signed-in person confirmed as their rules, and those changed since. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/vault/notes/confirmed');
}
