import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The person's vote on a job's evaluation; the daemon answers only a signed-in person.
export async function POST(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', `/api/evaluations/chain/${encodeURIComponent(params.id)}/feedback`, body);
}
