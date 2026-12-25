import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { test } from 'node:test';
import { documentName, isResultFile, openDocument } from './open-document.js';

const ORIGIN = 'http://127.0.0.1:3101';
const LINK = `${ORIGIN}/api/ui/night-shift/file/abc/1`;

function run(name: string, options: { status?: number; openError?: string } = {}) {
  const calls: string[] = [];
  const done = openDocument(LINK, {
    fetch: async () => new Response('bytes', {
      status: options.status ?? 200,
      headers: { 'content-disposition': `inline; filename="${name}"` },
    }),
    makeFolder: () => '/copies/1',
    write: (path, bytes) => { calls.push(`write ${basename(path)} ${bytes.length}`); },
    openPath: async (path) => { calls.push(`open ${basename(path)}`); return options.openError ?? ''; },
    showItemInFolder: (path) => { calls.push(`show ${basename(path)}`); },
  });
  return { calls, done };
}

test('only a result file of the app itself is opened by the shell', () => {
  assert.equal(isResultFile(LINK, ORIGIN), true);
  assert.equal(isResultFile(LINK, 'http://127.0.0.1:9999'), false);
  assert.equal(isResultFile(LINK, ''), false);
  assert.equal(isResultFile(`${ORIGIN}/api/ui/night-shift/decide`, ORIGIN), false);
  assert.equal(isResultFile('https://example.com/api/ui/night-shift/file/abc/1', ORIGIN), false);
  assert.equal(isResultFile('not a url', ORIGIN), false);
});

test('a PDF opens in its program', async () => {
  const { calls, done } = run('offer.pdf');
  await done;
  assert.deepEqual(calls, ['write offer.pdf 5', 'open offer.pdf']);
});

test('markdown opens as text', async () => {
  const { calls, done } = run('PLAN.md');
  await done;
  assert.deepEqual(calls, ['write PLAN.txt 5', 'open PLAN.txt']);
});

test('a file that could run is shown in its folder, never started', async () => {
  for (const name of ['setup.exe', 'run.bat', 'link.lnk', 'page.html', 'old.docm']) {
    const { calls, done } = run(name);
    await done;
    assert.deepEqual(calls, [`write ${name} 5`, `show ${name}`]);
  }
});

test('without a program for it the file is shown in its folder', async () => {
  const { calls, done } = run('offer.pdf', { openError: 'No application' });
  await done;
  assert.equal(calls.at(-1), 'show offer.pdf');
});

test('a refused file is an error, not a copy', async () => {
  const { calls, done } = run('offer.pdf', { status: 404 });
  await assert.rejects(done, /HTTP 404/);
  assert.deepEqual(calls, []);
});

test('the name stays a plain file name', () => {
  assert.equal(documentName("inline; filename=\"Stra_e.pdf\"; filename*=UTF-8''Stra%C3%9Fe.pdf"), 'Straße.pdf');
  assert.equal(documentName('inline; filename="..\\\\..\\\\evil.pdf"'), 'evil.pdf');
  assert.equal(documentName('inline; filename="a:b?.pdf"'), 'a_b_.pdf');
  assert.equal(documentName('inline; filename="con.txt"'), 'file-con.txt');
  assert.equal(documentName(null), 'file-result');
});
