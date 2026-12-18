import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

/** Mark the briefing seen so the morning card stays away that day. */
export async function POST(req: Request, ctx: Ctx): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const { id } = await ctx.params;
  return proxyJson('POST', `/api/briefing/archive/${encodeURIComponent(id)}/seen`, {});
}
