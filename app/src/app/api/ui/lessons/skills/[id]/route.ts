import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Rewrites the text of a learned skill draft; the daemon answers only a signed-in person.
export async function PUT(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  return proxyJson('PUT', `/api/lessons/skills/${encodeURIComponent(params.id)}`, body);
}
