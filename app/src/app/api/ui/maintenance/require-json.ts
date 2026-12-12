/**
 * Maintenance POSTs must declare JSON before the body is read: a forged
 * text/plain request must not reach the daemon with a parsed body.
 */

export function requireMaintenanceJson(req: Request): Response | null {
  const raw = req.headers.get('content-type') ?? '';
  const type = raw.split(';', 1)[0]!.trim().toLowerCase();
  if (type === 'application/json') return null;
  return Response.json(
    { error: 'Content-Type must be application/json', code: 'unsupported_media_type' },
    { status: 415 },
  );
}
