import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Person-only unlock of a fenced worker slot (`POST /api/maintenance/slots/:slot/unlock`). */
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ slot: string }> },
): Promise<Response> {
  const { slot } = await params;
  return proxyJson('POST', `/api/maintenance/slots/${encodeURIComponent(slot)}/unlock`, {});
}
