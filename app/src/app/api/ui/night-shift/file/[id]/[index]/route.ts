import { proxyMedia } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string; index: string }> };

/** One file of a night's result, streamed so a video can seek. */
export async function GET(req: Request, ctx: Ctx): Promise<Response> {
  const { id, index } = await ctx.params;
  return proxyMedia(`/api/night-shift/file/${encodeURIComponent(id)}/${encodeURIComponent(index)}`, req);
}
