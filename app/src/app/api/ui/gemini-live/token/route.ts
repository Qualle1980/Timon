/**
 * Same-origin proxy for the Gemini Live token: the daemon holds the key and
 * answers with a one-use ephemeral token, never the key itself.
 */
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', '/api/gemini-live/token', body);
}
