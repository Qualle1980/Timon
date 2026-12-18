import { test } from 'node:test';
import assert from 'node:assert/strict';

type FakeUtterance = { text: string; lang: string; onend: (() => void) | null; onerror: (() => void) | null };

/** A fake browser speech: records what is spoken and cancelled. */
function fakeSpeech() {
  const spoken: FakeUtterance[] = [];
  let cancels = 0;
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, Utter: g.SpeechSynthesisUtterance };
  g.window = { speechSynthesis: { cancel: () => { cancels += 1; }, speak: (u: FakeUtterance) => { spoken.push(u); } } };
  g.SpeechSynthesisUtterance = class { lang = ''; onend = null; onerror = null; constructor(public text: string) {} };
  return {
    spoken,
    cancels: () => cancels,
    restore: () => { Object.assign(g, { window: saved.window, SpeechSynthesisUtterance: saved.Utter }); },
  };
}

test('BUG 2026-12-18: the whole briefing goes to the voice in one utterance, greeting and all', async () => {
  const { speakBriefing } = await import('./briefing-speech');
  const fake = fakeSpeech();
  try {
    const text = 'Guten Morgen, Boss.  Gestern Abend ist alles erledigt.\nEs gibt 5 Neuigkeiten. Sonst ist nichts offen.';
    const handle = speakBriefing(text, 'de-DE');
    assert.equal(fake.spoken.length, 1);
    assert.equal(fake.spoken[0]!.text, 'Guten Morgen, Boss. Gestern Abend ist alles erledigt. Es gibt 5 Neuigkeiten. Sonst ist nichts offen.');
    assert.equal(fake.spoken[0]!.lang, 'de-DE');
    assert.equal(handle.speaking, true);
    // The end of the utterance, not the end of the first sentence, ends the reading.
    fake.spoken[0]!.onend?.();
    assert.equal(handle.speaking, false);
  } finally {
    fake.restore();
  }
});

test('stop cancels the reading; a stale handle does not cancel a newer one', async () => {
  const { speakBriefing } = await import('./briefing-speech');
  const fake = fakeSpeech();
  try {
    const first = speakBriefing('Erster Text.');
    const second = speakBriefing('Zweiter Text.');
    const before = fake.cancels();
    first.stop();
    assert.equal(fake.cancels(), before, 'the old handle leaves the new reading alone');
    assert.equal(second.speaking, true);
    second.stop();
    assert.equal(fake.cancels(), before + 1);
    assert.equal(second.speaking, false);
  } finally {
    fake.restore();
  }
});

test('blank text speaks nothing', async () => {
  const { speakBriefing } = await import('./briefing-speech');
  const fake = fakeSpeech();
  try {
    const handle = speakBriefing('  \n ');
    assert.equal(fake.spoken.length, 0);
    assert.equal(handle.speaking, false);
  } finally {
    fake.restore();
  }
});
