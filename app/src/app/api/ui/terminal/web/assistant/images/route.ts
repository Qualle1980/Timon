/**
 * `POST /api/ui/terminal/web/assistant/images` — a picture pasted or dropped on
 * the assistant's terminal, forwarded as raw bytes to the daemon, which checks
 * what they are and keeps them.
 *
 * Auth: the `timon_session` cookie only — never the daemon token.
 */
import { TERMINAL_IMAGE_MAX_BYTES } from '@/lib/terminal-input';
import { relay, sessionProxyHeaders } from '@/lib/ui/proxy';
import { htmlFailureAsJson } from '@/lib/ui/proxy-errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const refuse = (status: number, code: string): Response => Response.json({ error: code, code }, { status });

export async function POST(request: Request): Promise<Response> {
  // Only this type: it needs a preflight, so another site's page cannot send it.
  if (request.headers.get('content-type') !== 'application/octet-stream') return refuse(415, 'terminal_image_unsupported');
  // Checked first, so a body that would be refused is not read.
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > TERMINAL_IMAGE_MAX_BYTES) return refuse(413, 'terminal_image_too_large');
  const body = await request.arrayBuffer();
  if (body.byteLength > TERMINAL_IMAGE_MAX_BYTES) return refuse(413, 'terminal_image_too_large');
  const upstream = await relay('/api/terminal/web/assistant/images', {
    method: 'POST',
    headers: { ...(await sessionProxyHeaders()), 'content-type': 'application/octet-stream' },
    body,
    cache: 'no-store',
  });
  const text = await upstream.text();
  const failure = htmlFailureAsJson(upstream.status, upstream.headers.get('content-type'), upstream.ok);
  return new Response(failure ? failure.body : text, {
    status: upstream.status,
    headers: {
      'content-type': failure ? 'application/json' : upstream.headers.get('content-type') ?? 'application/json',
      'cache-control': 'no-store',
    },
  });
}
