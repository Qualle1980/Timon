import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** { assistant } — the program behind the top bar's button and what it has to say; polled. */
export async function GET(): Promise<Response> {
  return proxyJson('GET', '/api/terminal/web/assistant');
}
