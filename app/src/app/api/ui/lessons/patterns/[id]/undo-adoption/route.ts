import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The person takes back a wording the evaluator took over; the daemon answers only a signed-in person.
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  return proxyJson('POST', `/api/lessons/patterns/${encodeURIComponent(params.id)}/undo-adoption`, {});
}
