/**
 * Same-origin proxy for reading a text aloud with the Gemini Live voice: the daemon holds the key
 * and answers with WAV audio, which the proxy relays as raw bytes.
 */
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', '/api/gemini-live/read-aloud', body);
}
