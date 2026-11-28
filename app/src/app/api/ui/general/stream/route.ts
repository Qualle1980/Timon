import { proxySse } from '@/lib/ui/proxy';
import { personQuery } from '@/lib/general-view';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `?after=<id>` resumes after an event id; anything but a plain integer is dropped.
 * `?person=<id>`: the person the page shows; the daemon refuses the stream once another one is signed in.
 */
export async function GET(request: Request): Promise<Response> {
  const after = new URL(request.url).searchParams.get('after');
  const person = personQuery(request.url).slice(1);
  const parts = [...(after !== null && /^\d{1,15}$/.test(after) ? [`after=${after}`] : []), ...(person ? [person] : [])];
  return proxySse(`/api/general/stream${parts.length ? `?${parts.join('&')}` : ''}`, request);
}
