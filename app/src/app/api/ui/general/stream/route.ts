import { proxySse } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** `?after=<id>` resumes after an event id; anything but a plain integer is dropped. */
export async function GET(request: Request): Promise<Response> {
  const after = new URL(request.url).searchParams.get('after');
  const query = after !== null && /^\d{1,15}$/.test(after) ? `?after=${after}` : '';
  return proxySse(`/api/general/stream${query}`, request);
}
