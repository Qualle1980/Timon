/**
 * The General is still working in another chat: the daemon refused a message into an older chat
 * (or a new chat for a project) with 409 `general_busy_elsewhere` and changed nothing. The person
 * waits, or stops it there; their text goes back into the composer.
 */
export function isGeneralBusyRefusal(body: unknown): boolean {
  return !!body && typeof body === 'object' && (body as { code?: unknown }).code === 'general_busy_elsewhere';
}

/** Which chat the refusal names, null when it is another refusal or names none. */
export function busyElsewhereChat(body: unknown): { missionId: string; title: string | null } | null {
  if (!isGeneralBusyRefusal(body)) return null;
  const { mission_id: missionId, title } = body as { mission_id?: unknown; title?: unknown };
  if (typeof missionId !== 'string' || !missionId) return null;
  return { missionId, title: typeof title === 'string' && title.trim() ? title : null };
}

/** What the composer held when a send was refused: the words, the images, the files and the pasted blocks. */
export type SendDraft<I extends { mediaType: string; base64: string; previewUrl: string }, F> = {
  input: string;
  images: I[];
  files: F[];
};

/**
 * The composer after a `general_busy_elsewhere` refusal: everything the person had put in (text,
 * images, files, pasted text blocks) comes back, to be sent again when the General is free. The
 * thumbnails of the images are rebuilt from their bytes: the blob addresses of the first try were
 * released when the message left the box.
 */
export function draftAfterBusyRefusal<I extends { mediaType: string; base64: string; previewUrl: string }, F>(
  text: string,
  images: readonly I[],
  files: readonly F[],
): SendDraft<I, F> {
  return {
    input: text,
    images: images.map((image) => ({ ...image, previewUrl: `data:${image.mediaType};base64,${image.base64}` })),
    files: [...files],
  };
}

/**
 * The composer after a send that was not stored: the same draft as a busy refusal, plus the
 * answer target. The caller puts it back and does not send it again on its own.
 */
export function draftAfterUnstoredSend<I extends { mediaType: string; base64: string; previewUrl: string }, F, R>(
  text: string,
  images: readonly I[],
  files: readonly F[],
  reply: R | null,
): SendDraft<I, F> & { reply: R | null } {
  return { ...draftAfterBusyRefusal(text, images, files), reply };
}

/** What makes two sends the same message: the words and what is attached. */
export function sendKey(
  text: string,
  images: readonly { base64: string }[],
  files: readonly { id: string }[],
): string {
  return JSON.stringify([text, images.map((image) => [image.base64.length, image.base64.slice(-64)]), files.map((file) => file.id)]);
}

/** The text that comes back, then what the person typed while the send was on its way. */
export function textWithReturned(returned: string, typed: string): string {
  if (!typed.trim()) return returned;
  return returned ? `${returned}\n\n${typed}` : typed;
}

/**
 * A send that failed without an answer (a dropped connection: `fetch` rejects with a TypeError, or
 * is aborted). Whether the daemon stored the message is unknown, so the draft comes back with a
 * warning and is never sent again on its own. A refusal the daemon answered is not this.
 */
export function sendOutcomeUnknown(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}
