import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Approves the exact text whose digest the person read; the daemon answers only a signed-in person.
export async function POST(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', `/api/lessons/skills/${encodeURIComponent(params.id)}/approve`, body);
}
