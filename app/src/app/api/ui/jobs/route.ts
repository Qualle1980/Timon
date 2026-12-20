import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The signed-in person's job search; the daemon refuses anyone else.
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/jobs');
}
