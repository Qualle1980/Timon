/**
 * For the daemon alone: the texts of a briefing's read-aloud in the person's language, so it can
 * make the audio before anyone clicks. The words live in the app (i18n), so it is asked here
 * instead of being written a second time in the daemon.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { briefingSpeechPieces } from '@/lib/briefing-speech';
import { getLocale, loadLocale, setLocale } from '@/lib/i18n';
import '@/lib/locale-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Input = { locale: string; briefing: Parameters<typeof briefingSpeechPieces>[0] };

/** The app carries no schema library: the two fields and the shape the summary walks are checked by hand. */
function input(body: unknown): Input | null {
  const { locale, briefing } = (body ?? {}) as { locale?: unknown; briefing?: { sections?: unknown } };
  if (typeof locale !== 'string' || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale)) return null;
  const sections = briefing?.sections;
  const listed = (items: unknown) => items === undefined || (Array.isArray(items) && items.every((i) => typeof i === 'object' && i !== null));
  if (!Array.isArray(sections) || !sections.every((s) => typeof s === 'object' && s !== null && listed((s as { structuredItems?: unknown }).structuredItems))) return null;
  return { locale, briefing } as unknown as Input;
}

function isDaemon(req: Request): boolean {
  const token = (process.env.TIMON_DAEMON_TOKEN ?? '').trim();
  const sent = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '')?.[1] ?? '';
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return token !== '' && timingSafeEqual(digest(sent), digest(token));
}

export async function POST(req: Request): Promise<Response> {
  if (!isDaemon(req)) return Response.json({ error: 'daemon auth required' }, { status: 401 });
  const asked = input(await req.json().catch(() => null));
  if (!asked) return Response.json({ error: 'a briefing and a locale' }, { status: 400 });
  // Loading switches the language too. Put back afterwards, and set again right before the build
  // with no await in between: the language is one variable for the whole server.
  const before = getLocale();
  await loadLocale(asked.locale);
  setLocale(asked.locale);
  try {
    return Response.json({ pieces: briefingSpeechPieces(asked.briefing) });
  } finally {
    setLocale(before);
  }
}
