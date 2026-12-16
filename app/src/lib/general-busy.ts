/**
 * The General is still working in another chat: the daemon refused a message into an older chat
 * (or a new chat for a project) with 409 `general_busy_elsewhere` and changed nothing. The person
 * waits, or stops it there; their text goes back into the composer.
 */
export function isGeneralBusyRefusal(body: unknown): boolean {
  return !!body && typeof body === 'object' && (body as { code?: unknown }).code === 'general_busy_elsewhere';
}
