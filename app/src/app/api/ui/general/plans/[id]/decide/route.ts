import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', `/api/general/plans/${encodeURIComponent(params.id)}/decide`, body);
}
