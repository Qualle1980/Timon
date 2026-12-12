import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: Request,
  props: { params: Promise<{ id: string; todoId: string }> },
): Promise<Response> {
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  // A person acts here (the web app), so the pull-request-mode OK is theirs.
  return proxyJson(
    'POST',
    `/api/plans/${encodeURIComponent(params.id)}/items/${encodeURIComponent(params.todoId)}/start`,
    { ...body, pr_confirmed: true },
  );
}
