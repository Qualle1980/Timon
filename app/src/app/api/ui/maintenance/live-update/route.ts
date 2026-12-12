import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Last live-update result and whether the feature is configured. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/maintenance/live-update');
}

/** Start the Windows live-update scheduled task (daemon restarts). */
export async function POST(): Promise<Response> {
  return proxyJson('POST', '/api/maintenance/live-update', {});
}
