import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Evening leftover notice for Needs you (superadmin session via the daemon). */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/own-scratch-leftovers');
}
