import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The last look at the state of the install; the daemon answers its operators only. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/admin/health');
}
