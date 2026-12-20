import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal, foreignMutation, foreignMutationRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Change the text of a draft answer; the daemon answers only the signed-in person and checks the version that was shown.
export async function PATCH(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  return proxyJson('PATCH', `/api/mail/drafts/${encodeURIComponent(params.id)}`, body);
}

// Discard a draft answer.
export async function DELETE(req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  if (foreignMutation(req.headers)) return foreignMutationRefusal();
  const params = await props.params;
  return proxyJson('DELETE', `/api/mail/drafts/${encodeURIComponent(params.id)}`);
}
