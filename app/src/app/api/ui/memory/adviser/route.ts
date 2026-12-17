import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** What the evening adviser decided: the proposals it hands over or still looks at, and the rules it took over. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/memory/adviser');
}
