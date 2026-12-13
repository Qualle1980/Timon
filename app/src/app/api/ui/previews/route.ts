import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Current localhost preview links for the Jobs panel (`GET /api/previews`). */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/previews');
}
