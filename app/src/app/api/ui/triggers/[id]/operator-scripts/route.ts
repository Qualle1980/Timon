import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// P16a F1: the approvals of operator scripts are read with the session cookie only; the daemon refuses any token.
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }): Promise<Response> {
  const params = await props.params;
  return proxyJson('GET', `/api/triggers/${encodeURIComponent(params.id)}/operator-scripts`);
}
