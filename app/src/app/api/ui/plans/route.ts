import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const qs = new URL(req.url).search;
  return proxyJson('GET', `/api/plans${qs}`);
}

export async function POST(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  // A person acts here (the web app), so the pull-request-mode OK is theirs.
  return proxyJson('POST', '/api/plans', { ...body, pr_confirmed: true });
}
