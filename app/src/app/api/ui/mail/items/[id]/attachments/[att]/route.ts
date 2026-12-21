import { proxyMedia } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// One file of one mail, as raw bytes: streamed with the daemon's own headers (download disposition, nosniff, sandbox),
// never read as text and never held whole here. Nothing of the file is stored on this side.
export async function GET(req: Request, props: { params: Promise<{ id: string; att: string }> }): Promise<Response> {
  const params = await props.params;
  return proxyMedia(`/api/mail/items/${encodeURIComponent(params.id)}/attachments/${encodeURIComponent(params.att)}`, req);
}
