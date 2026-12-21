/**
 * The attachments of ONE mail, on the person's request only. An attachment is foreign and may be hostile: it is read
 * from the mailbox for that one request (IMAP `EXAMINE` and `BODY.PEEK`, Hotmail through the read-only server), handed
 * to the signed-in person's browser as a download and kept nowhere. It never goes to a model, an agent or a mail tool.
 * Nothing here opens, runs or interprets a file: it only names it safely, sniffs a few picture types and says when a
 * kind of file is one that can do harm when it is opened.
 */
import type { ReadProblem } from './types.js';

/** The biggest file that is handed over. A bigger one is refused, whatever its header said. */
export const ATTACHMENT_MAX = 25 * 1024 * 1024;
/** Files named for one mail. */
export const ATTACHMENTS_LISTED_MAX = 100;
/** The longest file name shown or sent; the extension is kept when a name is cut. */
const NAME_MAX = 120;

/** One file of a mail as the person's page lists it. `id` is only valid for this mail. */
export type AttachmentInfo = {
  id: string;
  /** Safe to show and to save under: no path, no control or direction characters, no reserved Windows name. */
  name: string;
  /** Bytes, or null when the mailbox does not say. Only a hint: the real length is checked when it is fetched. */
  size: number | null;
  /** The type the mail claims. It is never trusted: it only decides whether a preview is tried. */
  type: string;
  /** Shown inside the mail itself (a logo, a picture in the text) rather than attached by the sender. */
  inline: boolean;
  /** False for what has no content to fetch (a linked cloud file, an attached mail without a body). */
  downloadable: boolean;
  /** A kind of file that does harm when it is opened (programs, scripts, macro files, web pages): the page warns first. */
  risky: boolean;
};

export type AttachmentFailure = ReadProblem | 'too_large' | 'not_found' | 'not_downloadable';
export type AttachmentListResult = { ok: true; attachments: AttachmentInfo[] } | { ok: false; problem: AttachmentFailure };
export type AttachmentFileResult = { ok: true; data: Buffer; name: string } | { ok: false; problem: AttachmentFailure };

/** An id from the page: a place in the list (IMAP) or the id Microsoft gave. Only characters of both are accepted. */
export const ATTACHMENT_ID = /^[A-Za-z0-9_=+.-]{1,600}$/;

// Control characters, line and paragraph separators, zero-width and direction marks (they turn "gpj.exe" into "exe.jpg").
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;
const RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/i;
/** Characters a Windows, macOS or Linux file name cannot or should not hold. */
const FORBIDDEN = /[<>:"/\\|?*]/g;

/** A name a person can save a file under on any system, whatever the mail called it. Never empty. */
export function safeFileName(raw: string, fallback: string): string {
  // Only the last part: a "../" or "C:\" in front is dropped, not obeyed.
  const last = raw.replace(UNSAFE_CHARS, '').split(/[\\/]/).pop() ?? '';
  let name = last.normalize('NFC').replace(FORBIDDEN, '_').replace(/\s+/g, ' ').trim();
  // No leading dots (hidden file, "..") and no trailing dots or spaces (Windows drops them silently).
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name) name = fallback;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot).slice(0, 17) : '';
  // "CON.txt" is the console on Windows, like "CON": the part before the first dot decides.
  const base = stem.split('.')[0] ?? stem;
  let kept = [...stem].slice(0, Math.max(1, NAME_MAX - ext.length)).join('');
  if (RESERVED.test(base.trim())) kept = `_${kept}`;
  return `${kept}${ext}`;
}

/** The name shown when a mail gives none: the place in the list and an ending that fits the type, without trusting it. */
export function fallbackName(index: string, type: string): string {
  const ending = ({
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf',
    'message/rfc822': '.eml', 'text/plain': '.txt', 'text/calendar': '.ics',
  } as Record<string, string>)[type.toLowerCase()] ?? '';
  return `attachment-${/^[0-9]{1,4}$/.test(index) ? Number(index) + 1 : 1}${ending}`;
}

/** The ASCII-only form of a name for the plain `filename=` parameter; the real one goes in `filename*`. */
function asciiName(name: string): string {
  return name.replace(/[^A-Za-z0-9._ -]/g, '_');
}

/** RFC 5987: everything outside the attribute characters is percent-encoded, including `'()*` that `encodeURIComponent` keeps. */
function rfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The header that makes a browser save the bytes and never show them. */
export function attachmentDisposition(name: string): string {
  return `attachment; filename="${asciiName(name)}"; filename*=UTF-8''${rfc5987(name)}`;
}

/** The picture types that may be shown inside the page, told from the first bytes and never from the name or the mail's claim. */
export function rasterType(data: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && /^GIF8[79]a$/.test(data.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Endings of files that run, or that carry something that runs, when they are opened: programs, scripts, installers,
 * shortcuts, disk images, macro-enabled Office files, and web pages (which can run script from a file). Only the LAST
 * ending counts, so "invoice.pdf.exe" is a program.
 */
const RISKY_ENDINGS = new Set([
  'exe', 'com', 'scr', 'pif', 'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'js', 'jse', 'mjs', 'wsf', 'wsh', 'wsc', 'msi', 'msp', 'mst', 'jar', 'hta',
  'lnk', 'url', 'scf', 'reg', 'cpl', 'dll', 'sys', 'drv', 'ocx', 'inf', 'gadget', 'sh', 'bash', 'zsh', 'command', 'app', 'dmg', 'pkg', 'apk', 'ipa', 'deb', 'rpm',
  'run', 'bin', 'elf', 'iso', 'img', 'vhd', 'vhdx', 'py', 'pyw', 'pl', 'rb', 'php', 'appx', 'msix', 'appref-ms', 'application', 'xll', 'chm', 'rtf',
  'docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'pptm', 'potm', 'ppam', 'ppsm', 'sldm', 'html', 'htm', 'xhtml', 'shtml', 'mht', 'mhtml', 'svg', 'svgz',
]);

export function isRiskyFile(name: string, type: string): boolean {
  const ending = name.toLowerCase().split('.').slice(1).pop() ?? '';
  if (ending && RISKY_ENDINGS.has(ending)) return true;
  const kind = type.toLowerCase();
  return /^(application\/(x-msdownload|x-msdos-program|x-sh|x-bat|x-msi|java-archive|x-apple-diskimage|vnd\.microsoft\.portable-executable|javascript|x-javascript|hta)|text\/(html|javascript)|image\/svg\+xml)/.test(kind)
    || /macroenabled/.test(kind);
}
