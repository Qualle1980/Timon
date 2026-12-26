/**
 * In-memory preview links for the Jobs panel: a worker (or the General)
 * announces the localhost URL of an app under test, and the maintainer opens it from
 * the panel. No DB table — a restart starts empty; entries older than 12 h
 * are dropped on read and write. Last write per project wins.
 */

import { z } from 'zod';

export const PREVIEW_TTL_MS = 12 * 60 * 60 * 1000;
export const PREVIEW_LABEL_MAX = 120;

export type PreviewLink = {
  readonly project: string;
  readonly url: string;
  readonly label: string | null;
  readonly missionId: string;
  readonly updatedAt: number;
};

const byProject = new Map<string, PreviewLink>();

export const PreviewAnnounceSchema = z.object({
  project: z.string().trim().min(1).max(100),
  url: z.string().trim().min(1).max(2000),
  label: z.string().trim().max(PREVIEW_LABEL_MAX).optional(),
});

export type PreviewAnnounceInput = z.infer<typeof PreviewAnnounceSchema>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Accepts only http(s) loopback URLs with an explicit port and no credentials.
 * Returns the normalised href, or throws with a clear English message.
 */
export function parsePreviewUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PreviewUrlError('the preview URL is not a valid address');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PreviewUrlError('the preview URL must use http:// or https://');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new PreviewUrlError('the preview URL must not carry a username or password');
  }
  // WHATWG hostname for IPv6 is `::1`; some Node builds keep the brackets.
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new PreviewUrlError(
      'the preview URL host must be localhost, 127.0.0.1 or [::1]',
    );
  }
  const port = explicitPort(raw, parsed);
  if (!port) {
    throw new PreviewUrlError('the preview URL must include an explicit port');
  }
  // Rebuild so a default port (`:80` / `:443`) stays in the stored URL —
  // `URL.href` would drop it.
  const host = parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
    ? `[${parsed.hostname}]`
    : parsed.hostname;
  return `${parsed.protocol}//${host}:${port}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * `URL.port` is empty for the scheme's default (80 / 443) even when the input
 * wrote `:80` or `:443`. Those still count as an explicit port for this rule.
 */
function explicitPort(raw: string, parsed: URL): string | null {
  if (parsed.port) return parsed.port;
  const authority = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0] ?? '';
  const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const match = hostPort.startsWith('[')
    ? hostPort.match(/\]:(\d+)$/)
    : hostPort.match(/:(\d+)$/);
  return match?.[1] ?? null;
}

export class PreviewUrlError extends Error {
  readonly code = 'invalid_url';
  constructor(message: string) {
    super(message);
    this.name = 'PreviewUrlError';
  }
}

function dropExpired(now: number): void {
  for (const [project, entry] of byProject) {
    if (now - entry.updatedAt > PREVIEW_TTL_MS) byProject.delete(project);
  }
}

/** Record or replace the preview for a project. Returns the stored entry. */
export function announcePreview(
  input: { project: string; url: string; label?: string | null; missionId: string },
  now = Date.now(),
): PreviewLink {
  dropExpired(now);
  const url = parsePreviewUrl(input.url);
  const label = input.label?.trim() ? input.label.trim().slice(0, PREVIEW_LABEL_MAX) : null;
  const entry: PreviewLink = {
    project: input.project,
    url,
    label,
    missionId: input.missionId,
    updatedAt: now,
  };
  byProject.set(input.project, entry);
  return entry;
}

/** Current previews, oldest announcement first; expired ones are dropped. */
export function listPreviews(now = Date.now()): PreviewLink[] {
  dropExpired(now);
  return [...byProject.values()].sort(
    (a, b) => a.updatedAt - b.updatedAt || a.project.localeCompare(b.project),
  );
}

/** Forget every preview (tests / daemon restart). */
export function clearAllPreviews(): void {
  byProject.clear();
}
