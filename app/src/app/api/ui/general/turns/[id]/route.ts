import { proxyJson } from '@/lib/ui/proxy';
import { personQuery } from '@/lib/general-view';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// `?person=`: the person the page shows; the daemon answers 409 once another one is signed in.
export async function GET(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  return proxyJson('GET', `/api/general/turns/${encodeURIComponent(params.id)}${personQuery(req.url)}`);
}
