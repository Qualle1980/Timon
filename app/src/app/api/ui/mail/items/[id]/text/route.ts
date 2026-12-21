import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The whole text of one mail, read from the mailbox now; the daemon answers only the signed-in person and keeps nothing.
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  return proxyJson('GET', `/api/mail/items/${encodeURIComponent(params.id)}/text`);
}
