import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Counts from the learning tables; the daemon answers only a signed-in person.
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/lessons/summary');
}
