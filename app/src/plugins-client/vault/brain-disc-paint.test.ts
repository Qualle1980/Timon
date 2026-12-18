import assert from 'node:assert/strict';
import test from 'node:test';
import { repaintGraph, waitForGraphStyles } from './brain-disc-paint';

test('waitForGraphStyles waits until the palette token resolves', async () => {
  let reads = 0;
  const ok = await waitForGraphStyles({} as HTMLElement, {
    read: () => { reads += 1; return reads > 3 ? '#2a78d6' : ''; },
    sleep: async () => undefined,
  });
  assert.equal(ok, true);
  assert.equal(reads, 4);
});

test('waitForGraphStyles gives up after the timeout instead of blocking the page', async () => {
  let slept = 0;
  const ok = await waitForGraphStyles({} as HTMLElement, { read: () => '', sleep: async () => { slept += 1; }, timeoutMs: 100, stepMs: 25 });
  assert.equal(ok, false);
  assert.equal(slept, 5);
});

test('BUG 2026-12-18: a repaint rebuilds the group colours after re-reading the theme, keeping the saved map', () => {
  const calls: string[] = [];
  const map = { '60-projects': 'g4' };
  repaintGraph({
    readTheme: () => calls.push('readTheme'),
    setFolderColors: (m) => { calls.push(`setFolderColors:${JSON.stringify(m)}`); return m; },
    folderColors: map,
    renderer: { refresh: () => calls.push('refresh'), kill: () => undefined },
    placeLogo: () => calls.push('placeLogo'),
    heatBuild: () => calls.push('heatBuild'),
  });
  // The colours are rebuilt from the NEW theme before anything is redrawn.
  assert.deepEqual(calls, ['readTheme', `setFolderColors:${JSON.stringify(map)}`, 'refresh', 'placeLogo', 'heatBuild']);
  assert.doesNotThrow(() => repaintGraph(null));
});
