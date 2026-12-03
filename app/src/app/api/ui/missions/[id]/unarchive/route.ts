import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Brings an archived mission back into the signed-in person's lists. Empty body. */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const params = await props.params;
  return proxyJson('POST', `/api/missions/${encodeURIComponent(params.id)}/unarchive`, {});
}
