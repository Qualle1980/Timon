import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: { id: string; index: string } };

function path({ params }: Params): string {
  return `/api/triggers/${encodeURIComponent(params.id)}/operator-scripts/${encodeURIComponent(params.index)}`;
}

// P16a F1: one run on the operator's account, the password typed again; the daemon checks it.
export async function POST(req: Request, ctx: Params): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', path(ctx), body);
}

// Back to a fenced script.
export async function DELETE(_req: Request, ctx: Params): Promise<Response> {
  return proxyJson('DELETE', path(ctx));
}
