import { proxySse } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * `?after=<id>` resumes after an event id; anything but a plain integer is dropped.
 * `?person=<id>`: the person the page shows; the daemon refuses the stream once another one is signed in.
 */
export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const after = params.get('after');
  const person = params.get('person');
  const query = new URLSearchParams();
  if (after !== null && /^\d{1,15}$/.test(after)) query.set('after', after);
  if (person !== null && person !== '' && person.length <= 200) query.set('person', person);
  const qs = query.toString();
  return proxySse(`/api/general/stream${qs ? `?${qs}` : ''}`, request);
}
