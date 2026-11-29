import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string; index: string }> };

async function path(ctx: Params): Promise<string> {
  const { id, index } = await ctx.params;
  return `/api/triggers/${encodeURIComponent(id)}/operator-scripts/${encodeURIComponent(index)}`;
}

// P16a F1: one run on the operator's account, the password typed again; the daemon checks it.
export async function POST(req: Request, ctx: Params): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', await path(ctx), body);
}

// Back to a fenced script.
export async function DELETE(_req: Request, ctx: Params): Promise<Response> {
  return proxyJson('DELETE', await path(ctx));
}
