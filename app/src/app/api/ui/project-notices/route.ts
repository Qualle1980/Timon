import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The signed-in person's projects with something new or something waiting for them. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/project-notices');
}
