import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// One job's evaluation with its dimensions; the daemon answers only a signed-in person.
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  return proxyJson('GET', `/api/evaluations/chain/${encodeURIComponent(params.id)}`);
}
