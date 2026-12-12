import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Latest publish/merge maintenance job and whether one is running. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/maintenance/jobs/latest');
}
