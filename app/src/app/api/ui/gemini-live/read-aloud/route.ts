/**
 * Same-origin proxy for reading a text aloud with the Gemini Live voice: the daemon holds the key
 * and answers with WAV audio, which the proxy relays as raw bytes. A stopped reading gives the
 * daemon call up too, so the daemon can end the voice session.
 */
import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  try {
    return await proxyJson('POST', '/api/gemini-live/read-aloud', body, { signal: req.signal });
  } catch (error) {
    // Nobody is left to read this answer: a stop is not a server error.
    if (req.signal.aborted) return new Response(null, { status: 499 });
    throw error;
  }
}
