import { proxyJson } from '@/lib/ui/proxy';
import { foreignJsonWriteRefusal } from '@/lib/ui/same-origin-mutation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The person looked at a project's chat: `{ mission_id }` or `{ project }`. The daemon checks the person. */
export async function POST(req: Request): Promise<Response> {
  const refused = foreignJsonWriteRefusal(req);
  if (refused) return refused;
  const body = await req.json().catch(() => ({}));
  return proxyJson('POST', '/api/project-notices/seen', body);
}
