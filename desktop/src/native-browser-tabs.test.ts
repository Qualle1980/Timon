import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { isRestorable, leastRecentlyUsed, MAX_RESTORED_TABS, MAX_TABS, tabsToRestore } from './native-browser-tabs.js';

const page = (n: number): string => `https://site${n}.example/`;

test('a start brings back at most six pages, the one in front among them, in their order', () => {
  const twenty = Array.from({ length: 20 }, (_, n) => page(n));
  const restored = tabsToRestore(twenty, 3);
  assert.deepEqual(restored.urls, [3, 15, 16, 17, 18, 19].map(page));
  assert.equal(restored.urls.length, MAX_RESTORED_TABS);
  assert.equal(restored.urls[restored.activeIndex], page(3));
  assert.deepEqual(tabsToRestore([page(1), page(2)], 0), { urls: [page(1), page(2)], activeIndex: 0 }, 'a short list is left alone');
});

test('blank pages and test servers of this machine stay away', () => {
  for (const url of ['about:blank', '', 'nonsense', 'file:///etc/hosts', 'http://localhost:3000/', 'http://app.localhost/', 'http://127.0.0.1:8080/x', 'http://[::1]:5173/', 'http://0.0.0.0/']) {
    assert.equal(isRestorable(url), false, url);
  }
  assert.equal(isRestorable('https://localhost.example/'), true);
  assert.deepEqual(tabsToRestore(['about:blank', page(1), 'http://localhost:3000/', page(2)], 2), { urls: [page(1), page(2)], activeIndex: 1 }, 'the newest page is in front when the one that was is gone');
  assert.deepEqual(tabsToRestore(['http://127.0.0.1/', 7, null], 0), { urls: ['about:blank'], activeIndex: 0 });
});

test('the tab used longest ago gives way, never the one in front', () => {
  const tabs = [{ id: 'a', usedAt: 1 }, { id: 'b', usedAt: 5 }, { id: 'c', usedAt: 3 }];
  assert.equal(leastRecentlyUsed(tabs, new Set(['a']))?.id, 'c');
  assert.equal(leastRecentlyUsed(tabs, new Set(['a', 'b', 'c'])), undefined);
});

/** The engine itself with a stand-in Electron: only what opening and closing tabs touches. */
test('a full profile opens another tab: the oldest one closes', async () => {
  const nodeRequire = createRequire(import.meta.url);
  const source = (await readFile(new URL('./native-browser.ts', import.meta.url), 'utf8'))
    .replaceAll('import.meta.url', JSON.stringify(new URL('./native-browser.ts', import.meta.url).href));
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const closed: string[] = [];
  const exports: Record<string, any> = {};
  runInNewContext(compiled, {
    exports, console, Buffer, URL, setTimeout, clearTimeout, setInterval, clearInterval,
    require: (name: string) => name === 'electron' ? { ipcMain: new EventEmitter() }
      : name === './native-browser-annotation-overlay.js' ? {} : nodeRequire(name),
  });
  const engine = new exports.NativeBrowserEngine('/unused');
  try {
    const tabs = new Map<string, any>();
    const profile = { id: 'p', tabs, activeTabId: 't0', annotation: null };
    for (let n = 0; n < MAX_TABS; n++) {
      tabs.set(`t${n}`, { id: `t${n}`, usedAt: n + 1, view: { webContents: { close: () => { closed.push(`t${n}`); } } } });
    }
    engine.removeView = () => {};
    engine.recordStep = () => {};
    // Past the limit check `createTab` builds an Electron view, which is not here: it stops there.
    assert.throws(() => engine.createTab(profile), (error: Error) => !/at most/.test(error.message));
    assert.deepEqual(closed, ['t1'], 't0 is in front and stays');
    assert.equal(tabs.size, MAX_TABS - 1);
  } finally {
    engine.profiles.clear();
    await engine.close();
  }
});
