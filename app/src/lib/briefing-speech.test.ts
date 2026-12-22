import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';

import type { Briefing } from './briefing';
import { briefingSpeechPieces } from './briefing-speech';
import { briefingSpokenSummary } from './briefing-spoken';
import { speechLabels } from './speech-labels';
import { createReadAloud, markdownToSpeech } from './read-aloud';

(globalThis as unknown as { AsyncLocalStorage: unknown }).AsyncLocalStorage = AsyncLocalStorage;

const briefing: Briefing = {
  day: '2026-12-22',
  createdAt: 1,
  since: 0,
  sections: [{
    key: 'workday', ok: true, count: 3, items: [],
    structuredItems: [
      { type: 'workday_step', id: 'cleanup', state: 'done', detail: '' },
      { type: 'workday_trashed', name: 'a.mp4' },
      { type: 'workday_unsaved', slug: 'salon', uncommitted: 4, noRemote: false },
    ],
  }],
};

test('the pieces made ahead are exactly the ones a click asks for', async () => {
  const asked: string[] = [];
  const reader = createReadAloud({
    fetchPiece: async (piece) => { asked.push(piece); return new ArrayBuffer(8); },
    play: async () => undefined,
    stopPlayback: () => undefined,
    speakBrowser: async () => undefined,
    cancelBrowser: () => undefined,
  });
  // What the card does on a click (use-briefing-speech).
  reader.start(markdownToSpeech(briefingSpokenSummary(briefing.sections, []), speechLabels()));
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 0));
  assert.ok(asked.length > 0);
  assert.deepEqual(briefingSpeechPieces(briefing), asked);
});

test('the daemon route refuses everyone but the daemon and answers in the asked language', async () => {
  process.env.TIMON_DAEMON_TOKEN = 'witness-token';
  const { POST } = await import('../app/api/briefing-speech/route');
  const post = (body: unknown, token?: string) => POST(new Request('http://127.0.0.1/api/briefing-speech', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }));
  assert.equal((await post({ briefing, locale: 'de' })).status, 401);
  assert.equal((await post({ briefing, locale: 'de' }, 'other')).status, 401);
  assert.equal((await post({ locale: 'de' }, 'witness-token')).status, 400);
  const german = await post({ briefing, locale: 'de' }, 'witness-token');
  assert.equal(german.status, 200);
  const greeting = (JSON.parse(readFileSync(new URL('../locales/de/cockpit.json', import.meta.url), 'utf8')) as { cockpit: { briefing: { spoken: { greeting: string } } } }).cockpit.briefing.spoken.greeting;
  assert.ok(((await german.json()) as { pieces: string[] }).pieces[0]!.startsWith(greeting));
  // The server's language is left as it was.
  assert.ok(briefingSpeechPieces(briefing)[0]!.startsWith('Good morning'));
});
