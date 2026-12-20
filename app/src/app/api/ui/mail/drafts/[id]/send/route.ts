import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Send a draft answer exactly as it was shown: the body names its version. Only the signed-in person's page gets through.
export async function POST(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', `/api/mail/drafts/${encodeURIComponent(params.id)}/send`, body);
}
