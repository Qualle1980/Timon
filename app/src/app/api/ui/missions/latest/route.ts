import { proxyJson } from '@/lib/ui/proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The mission a chat opened without `?mission=` binds (`GET /api/missions/latest`); `project` asks for the last chat of that project. */
export async function GET(req: Request): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const agent = params.get('agent') ?? '';
  const project = params.get('project');
  return proxyJson('GET', `/api/missions/latest?${new URLSearchParams(project ? { agent, project } : { agent })}`);
}
