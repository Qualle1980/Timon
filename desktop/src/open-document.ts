/**
 * A result file the page links to (the morning card's proposal, a PDF, a text).
 *
 * Such a link used to go to the system browser like any other new-window link.
 * The browser has no session of this app, so the user got nothing. The shell
 * fetches the file with the page's own session instead and opens the copy in
 * the program the computer uses for it.
 */
import { extname, join } from 'node:path';

/** Kinds that only show something. Whatever else arrives is selected in its folder, never started. */
const OPENABLE = new Set(['.pdf', '.txt', '.csv', '.png', '.jpg', '.jpeg', '.webp', '.docx', '.xlsx', '.pptx']);

const RESULT_FILE = /^\/api\/ui\/night-shift\/file\/[^/]+\/\d+$/;

const MAX_BYTES = 200 * 1024 * 1024;

/** Whether `target` is a result file of the app's own origin. */
export function isResultFile(target: string, origin: string): boolean {
  try {
    const parsed = new URL(target);
    return origin !== '' && parsed.origin === origin && RESULT_FILE.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** The name in a Content-Disposition header, or null. */
function headerName(header: string | null): string | null {
  if (!header) return null;
  const extended = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (extended) {
    try { return decodeURIComponent(extended.trim()); } catch { /* The plain name below. */ }
  }
  const plain = /filename=(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  return plain ? (plain[1]?.replace(/\\(.)/g, '$1') ?? plain[2]?.trim() ?? null) : null;
}

/** A plain file name for the copy: no folder, nothing Windows refuses. Markdown becomes text, which every computer opens. */
export function documentName(header: string | null): string {
  const last = (headerName(header) ?? '').split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = last.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^\.+|[. ]+$/g, '').slice(-120);
  const name = !clean || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(clean) ? `file-${clean || 'result'}` : clean;
  return name.replace(/\.(?:md|markdown)$/i, '.txt');
}

export type OpenDocumentDeps = {
  /** With the session of the page that holds the link. */
  fetch: (url: string) => Promise<Response>;
  /** A new, empty folder for this copy. */
  makeFolder: () => string;
  write: (path: string, bytes: Uint8Array) => void;
  /** Electron's `shell.openPath`: resolves with an error message, '' on success. */
  openPath: (path: string) => Promise<string>;
  showItemInFolder: (path: string) => void;
};

/** Opens a copy of the file. Throws when there is nothing to show. */
export async function openDocument(url: string, deps: OpenDocumentDeps): Promise<void> {
  const res = await deps.fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error('The file is too large.');
  const path = join(deps.makeFolder(), documentName(res.headers.get('content-disposition')));
  deps.write(path, new Uint8Array(await res.arrayBuffer()));
  // No program for this kind, or a kind that may run: the user still gets the file.
  if (OPENABLE.has(extname(path).toLowerCase()) && await deps.openPath(path) === '') return;
  deps.showItemInFolder(path);
}
