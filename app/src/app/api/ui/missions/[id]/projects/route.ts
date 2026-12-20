import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ id: string }> };

/** The projects a chat is filed under. */
export async function GET(_req: Request, props: Props): Promise<Response> {
  const { id } = await props.params;
  return proxyJson('GET', `/api/missions/${encodeURIComponent(id)}/projects`);
}

/** Files the chat under a project or takes it out: `{ project, linked }`. The daemon checks the person. */
export async function PUT(req: Request, props: Props): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const { id } = await props.params;
  const body = await req.json().catch(() => ({}));
  return proxyJson('PUT', `/api/missions/${encodeURIComponent(id)}/projects`, body);
}
