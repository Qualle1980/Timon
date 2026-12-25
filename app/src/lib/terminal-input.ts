/**
 * What the built-in terminal sends and accepts: input cut to the size the
 * daemon takes, and the pictures a clipboard or a drop carries. Pure of React
 * and of xterm, like `terminal-keys.ts`.
 */

/**
 * The daemon drops an input message over 65,536 characters, and closes the
 * socket over 128 KiB. A character takes at most six bytes once in JSON
 * (`\u001b`), so this stays under both whatever is pasted.
 */
export const TERMINAL_INPUT_CHUNK_CHARS = 16_384;

/** The longest sequence that must not be cut: a bracketed paste marker, `ESC [ 201 ~`. */
const MARKER_CHARS = 6;

/**
 * `data` in order, in pieces of at most `size` characters. A surrogate pair is
 * never cut (each half would arrive as a broken character), nor is an escape
 * sequence such as a bracketed paste marker: a program reads a lone ESC at the
 * end of a piece as the Escape key. One paste stays one paste, since its
 * markers travel once, around the whole.
 */
export function splitTerminalInput(data: string, size: number = TERMINAL_INPUT_CHUNK_CHARS): string[] {
  if (data.length <= size) return [data];
  const out: string[] = [];
  let start = 0;
  while (start < data.length) {
    let end = Math.min(data.length, start + size);
    if (end < data.length) {
      const escape = data.lastIndexOf('\u001b', end - 1);
      if (escape > start && end - escape < MARKER_CHARS) end = escape;
      const last = data.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff && end - 1 > start) end -= 1;
    }
    out.push(data.slice(start, end));
    start = end;
  }
  return out;
}

/**
 * Whether `data` is the terminal talking by itself (focus, mouse, the answer
 * to a query) rather than something the user typed or pasted.
 */
export function isTerminalReport(data: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^\u001b(?:\[(?:[IO]|<[\d;]+[Mm]|M[\s\S]{3}|[?>][\d;]*c|\?[\d;]*\$y|\d+;\d+R|0n)|\][\s\S]*(?:\u0007|\u001b\\)|P[\s\S]*\u001b\\)$/.test(data);
}

/** The picture formats the daemon keeps. */
export const TERMINAL_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

export const TERMINAL_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** Why a picture is not sent at all; null when it may be. */
export function terminalImageProblem(image: { type: string; size: number }): 'unsupported' | 'tooLarge' | null {
  if (!TERMINAL_IMAGE_TYPES.includes(image.type)) return 'unsupported';
  return image.size > TERMINAL_IMAGE_MAX_BYTES ? 'tooLarge' : null;
}

type Transfer = {
  getData(format: string): string;
  files: ArrayLike<File>;
};

/**
 * The files of a paste, or none when it also holds text: text is what a
 * terminal expects, and an office program puts a picture of the text beside it.
 */
export function pastedFiles(data: Transfer | null): File[] {
  if (!data || data.getData('text/plain')) return [];
  return Array.from(data.files);
}

/** A path as the chat program reads it: one word, and apart from what follows. */
export function terminalPath(path: string): string {
  return /\s/.test(path) ? `"${path}" ` : `${path} `;
}

type ReadableClipboard = {
  read?: () => Promise<ReadonlyArray<{ types: readonly string[]; getType(type: string): Promise<Blob> }>>;
  readText?: () => Promise<string>;
};

export type ClipboardContent = { text: string } | { image: Blob } | null;

/**
 * What the menu's Paste finds: the text, else a picture. A browser without
 * `read` (or one refusing it) still gives the text.
 */
export async function readClipboard(clipboard: ReadableClipboard): Promise<ClipboardContent> {
  if (clipboard.read) {
    try {
      const items = await clipboard.read();
      for (const item of items) {
        if (!item.types.includes('text/plain')) continue;
        const text = await (await item.getType('text/plain')).text();
        if (text) return { text };
      }
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) return { image: await item.getType(type) };
      }
      return null;
    } catch (err) {
      if (!clipboard.readText) throw err;
    }
  }
  if (!clipboard.readText) return null;
  const text = await clipboard.readText();
  return text ? { text } : null;
}
