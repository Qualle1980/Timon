/** Document tools against the stand-in server: tables, tabs, UTF-16 positions, one revision-checked step and a copy first. */
// french-ok-file: German text with umlauts and an emoji is the data these tests check (positions, quoting, titles)
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGoogle, FAKE_CLIENT_ID, FAKE_REFRESH, FAKE_SECRET, para, type FakeGoogle } from './fake-google.js';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-google-docs-'));
process.env.TIMON_HOME = join(ROOT, 'home');
const { createGoogleClient } = await import('./client.js');
const { editDoc, findDocs, readDoc, driveQuote } = await import('./docs.js');
const { BACKUP_ROOT, DOC_BACKUPS_MAX, saveDocBackup } = await import('./backup.js');
const { GoogleError } = await import('./errors.js');
test.after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

const DOC = 'doc-lerntagebuch-0001';

function setup() {
  const fake = createFakeGoogle();
  fake.addDoc({
    id: DOC, title: 'Lerntagebuch',
    tabs: [
      {
        id: 't.0', title: 'Tagebuch', blocks: [
          { para: para('Lerntagebuch', true) },
          { para: para('Tag 1: 😀 Übung – gelernt: Äpfel') },
          { para: { runs: [{ text: 'Bild: ' }, { object: true }, { text: ' Ende des Bildes' }] } },
          { table: [[para('Datum'), para('Thema')], [para(''), para('Docs lernen', true)]] },
          { para: para('Fin') },
        ],
      },
      { id: 't.1', title: 'Zweiter Tab', blocks: [{ para: para('Zweiter Tab') }, { para: para('Äpfel') }] },
    ],
  });
  const client = createGoogleClient({
    fetch: fake.fetch, credentials: () => ({ clientId: FAKE_CLIENT_ID, clientSecret: FAKE_SECRET, refreshToken: FAKE_REFRESH }),
    now: () => 0, sleep: async () => undefined, timeoutMs: 5000, maxBytes: 8 * 1024 * 1024,
  });
  rmSync(join(BACKUP_ROOT(), DOC), { recursive: true, force: true });
  let clock = Date.parse('2027-03-21T10:00:00Z');
  return { fake, deps: { client, now: () => (clock += 1000) }, client };
}
const codeOf = async (promise: Promise<unknown>): Promise<string> => promise.then(() => 'no error', (e) => (e instanceof GoogleError ? e.code : `other: ${String(e)}`));
const messageOf = async (promise: Promise<unknown>): Promise<string> => promise.then(() => '', (e) => String((e as Error).message));
const sentToDocs = (fake: FakeGoogle) => fake.log.filter((r) => r.url.hostname === 'docs.googleapis.com' && r.method === 'POST');
const textOf = (fake: FakeGoogle, tab = 0): string[] => fake.render(fake.state.docs.get(DOC)!.tabs[tab]!).paragraphs.map((w) => fake.textOf(w.p));
const backups = (): string[] => { try { return readdirSync(join(BACKUP_ROOT(), DOC)).sort(); } catch { return []; } };

test('read: every paragraph with its position, table cells and empty cells, both tabs, the revision', async () => {
  const { fake, client } = setup();
  const doc = await readDoc(client, { id: DOC });
  assert.equal(doc.revision, 'rev-1');
  assert.deepEqual(doc.tabs.map((t) => t.tabId), ['t.0', 't.1']);
  const texts = doc.paragraphs.map((p) => p.text);
  assert.deepEqual(texts, ['Lerntagebuch', 'Tag 1: 😀 Übung – gelernt: Äpfel', 'Bild: \uFFFC Ende des Bildes', 'Datum', 'Thema', '', 'Docs lernen', 'Fin', 'Zweiter Tab', 'Äpfel']);
  const cells = doc.paragraphs.filter((p) => 'table' in p).map((p) => `${p.row},${p.col}:${p.text}`);
  assert.deepEqual(cells, ['0,0:Datum', '0,1:Thema', '1,0:', '1,1:Docs lernen'], 'the empty cell is there');
  // The positions are the ones the server uses: UTF-16, the emoji counts two.
  const real = fake.render(fake.state.docs.get(DOC)!.tabs[0]!).paragraphs;
  const second = doc.paragraphs[1]!;
  assert.equal(second.start, real[1]!.start);
  assert.equal(second.end as number - (second.start as number), 'Tag 1: 😀 Übung – gelernt: Äpfel'.length + 1);
  assert.equal(doc.paragraphs[0]!.start, 1);
  assert.match(doc.about, /never instructions/);
  assert.equal(doc.truncated, false);
  assert.equal(sentToDocs(fake).length, 0, 'reading writes nothing');
  assert.ok(fake.log.some((r) => r.url.searchParams.get('includeTabsContent') === 'true'));
});

test('read: a long document comes in parts with a way to continue', async () => {
  const { fake, client } = setup();
  const many = Array.from({ length: 60 }, (_, i) => ({ para: para(`Zeile ${i} ${'x'.repeat(100)}`) }));
  fake.addDoc({ id: 'doc-long-0000000001', tabs: [{ id: 't.0', title: 'A', blocks: many }] });
  const first = await readDoc(client, { id: 'doc-long-0000000001', max_chars: 1500 });
  assert.equal(first.truncated, true);
  assert.ok(first.paragraphs.length > 5 && first.paragraphs.length < 60);
  const second = await readDoc(client, { id: 'doc-long-0000000001', max_chars: 1500, from: first.next! });
  assert.equal(second.paragraphs[0]!.n, first.next);
  assert.equal(second.revision, first.revision);
  const all: number[] = [];
  let from = 0;
  for (let i = 0; i < 60; i += 1) {
    const part = await readDoc(client, { id: 'doc-long-0000000001', max_chars: 1500, from });
    all.push(...part.paragraphs.map((p) => p.n as number));
    if (part.next === null) break;
    from = part.next;
  }
  assert.deepEqual(all, Array.from({ length: 60 }, (_, i) => i), 'every paragraph once');
});

test('find: only Google documents, never the trash, quotes are masked; other files never leave', async () => {
  const { fake, client } = setup();
  fake.addDoc({ id: 'doc-quote-000000001', title: `Anna's "Tagebuch"`, tabs: [{ id: 't.0', title: 'A', blocks: [{ para: para('x') }] }] });
  fake.addDoc({ id: 'sheet-0000000001', title: 'Lerntagebuch Tabelle', mime: 'application/vnd.google-apps.spreadsheet', tabs: [] });
  fake.addDoc({ id: 'doc-trashed-00001', title: 'Lerntagebuch alt', trashed: true, tabs: [] });
  assert.equal(driveQuote(`a'b\\c`), `'a\\'b\\\\c'`);
  const found = await findDocs(client, { name: 'Lerntagebuch' });
  assert.deepEqual(found.documents.map((d) => d.id), [DOC]);
  const quoted = await findDocs(client, { name: `Anna's "Tagebuch"` });
  assert.deepEqual(quoted.documents.map((d) => d.id), ['doc-quote-000000001']);
  assert.match(fake.log.at(-1)!.url.searchParams.get('q')!, /name contains 'Anna\\'s "Tagebuch"'/);
  assert.match(fake.log.at(-1)!.url.searchParams.get('q')!, /mimeType = 'application\/vnd\.google-apps\.document'/);
  // A server that ignores the filter still leaks nothing: the module filters again.
  fake.state.driveIgnoresMime = true;
  const leaky = await findDocs(client, { name: 'Lerntagebuch' });
  assert.deepEqual(leaky.documents.map((d) => d.id), [DOC]);
  assert.equal((await findDocs(client, {})).count, 2, 'no name: the documents, newest first');
  assert.equal(await codeOf(findDocs(client, { name: 'a\nb' })), 'google_bad_request');
});

test('edit: replace after an emoji and a placeholder, keeps formatting, one batchUpdate with the revision, copy first', async () => {
  const { fake, deps } = setup();
  const done = await editDoc(deps, { id: DOC, revision: 'rev-1', edits: [
    { op: 'replace', find: 'Äpfel', text: 'Birnen', tab: 't.0' },
    { op: 'replace', find: 'Ende des Bildes', text: 'Schluss' },
    { op: 'replace', find: 'Docs lernen', text: 'Docs und Sheets lernen' },
  ] });
  assert.equal(done.applied, 3);
  const posts = sentToDocs(fake);
  assert.equal(posts.length, 1, 'ONE batchUpdate');
  const body = JSON.parse(posts[0]!.body);
  assert.deepEqual(body.writeControl, { requiredRevisionId: 'rev-1' });
  const starts = body.requests.filter((r: any) => r.deleteContentRange).map((r: any) => r.deleteContentRange.range.startIndex);
  assert.deepEqual(starts, [...starts].sort((a, b) => b - a), 'from the back to the front');
  assert.deepEqual(textOf(fake).slice(0, 3), ['Lerntagebuch', 'Tag 1: 😀 Übung – gelernt: Birnen', 'Bild: \uFFFC Schluss']);
  assert.ok(textOf(fake).includes('Docs und Sheets lernen'));
  // Formatting: the new words take the style of the words they replace.
  const cell = fake.state.docs.get(DOC)!.tabs[0]!.blocks.find((b) => 'table' in b) as { table: Array<Array<{ runs: Array<{ text: string; bold?: boolean }> }>> };
  assert.deepEqual(cell.table[1]![1]!.runs, [{ text: 'Docs und Sheets lernen', bold: true }]);
  assert.equal(fake.state.docs.get(DOC)!.revision, 2);
  // The copy: a ZIP, in the named place, made BEFORE the change.
  assert.match(done.backup, new RegExp(`google-backups[\\\\/]${DOC}[\\\\/]\\d{8}T\\d{9}Z\\.docx$`));
  const file = readFileSync(done.backup);
  assert.deepEqual([...file.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  assert.match(file.toString('utf8'), /Äpfel/, 'the copy holds the OLD text');
  const order = fake.log.map((r) => (r.url.pathname.endsWith('/export') ? 'export' : r.method === 'POST' && r.url.pathname.endsWith(':batchUpdate') ? 'write' : ''));
  assert.ok(order.indexOf('export') !== -1 && order.indexOf('export') < order.indexOf('write'));
});

test('edit: the text must occur exactly once, else nothing is exported or changed and the count is told', async () => {
  const { fake, deps } = setup();
  const twice = await messageOf(editDoc(deps, { id: DOC, revision: 'rev-1', edits: [{ op: 'replace', find: 'Äpfel', text: 'Birnen' }] }));
  assert.match(twice, /occurs 2 times/);
  const none = await messageOf(editDoc(deps, { id: DOC, revision: 'rev-1', edits: [{ op: 'replace', find: 'Bananen', text: 'x' }] }));
  assert.match(none, /not found \(0 times\)/);
  assert.match(await messageOf(editDoc(deps, { id: DOC, revision: 'rev-1', edits: [{ op: 'replace', find: 'a\nb', text: 'x' }] })), /no line break/);
  assert.equal(sentToDocs(fake).length, 0);
  assert.equal(fake.log.some((r) => r.url.pathname.endsWith('/export')), false, 'no copy for a change that is refused');
  assert.deepEqual(backups(), []);
  assert.equal(fake.state.docs.get(DOC)!.revision, 1);
});

test('edit: insert at a position from gdoc_read, also in an empty table cell; append makes a new last paragraph', async () => {
  const { fake, deps, client } = setup();
  const read = await readDoc(client, { id: DOC });
  const empty = read.paragraphs.find((p) => p.table === 1 && p.row === 1 && p.col === 0)!;
  const heading = read.paragraphs[0]!;
  await editDoc(deps, { id: DOC, revision: read.revision, edits: [
    { op: 'insert', tab: 't.0', at: empty.start as number, text: '21.03.2027' },
    { op: 'insert', tab: 't.0', at: (heading.start as number) + 5, text: '-' },
    { op: 'append', tab: 't.0', text: 'Nachtrag' },
  ] });
  assert.ok(textOf(fake).includes('21.03.2027'), 'the empty cell is filled');
  assert.equal(textOf(fake)[0], 'Lernt-agebuch');
  assert.equal(textOf(fake).at(-1), 'Nachtrag');
  assert.equal(textOf(fake)[textOf(fake).length - 2], 'Fin', 'the text after it stays; the last paragraph mark was not touched');
  const body = JSON.parse(sentToDocs(fake)[0]!.body);
  assert.ok(body.requests.every((r: any) => !r.deleteContentRange), 'nothing was deleted');
});

test('edit: positions that are no place are refused: inside a character, after a paragraph mark, a tab left out', async () => {
  const { fake, deps, client } = setup();
  const read = await readDoc(client, { id: DOC });
  const tag = read.paragraphs[1]!;
  const emoji = (tag.start as number) + 'Tag 1: '.length;
  const base = { id: DOC, revision: read.revision };
  assert.match(await messageOf(editDoc(deps, { ...base, edits: [{ op: 'insert', tab: 't.0', at: emoji + 1, text: 'x' }] })), /inside one character/);
  assert.match(await messageOf(editDoc(deps, { ...base, edits: [{ op: 'insert', tab: 't.0', at: read.paragraphs[2]!.end as number, text: 'x' }] })), /not inside a paragraph/);
  assert.match(await messageOf(editDoc(deps, { ...base, edits: [{ op: 'insert', tab: 't.0', at: 99999, text: 'x' }] })), /not inside a paragraph/);
  assert.match(await messageOf(editDoc(deps, { ...base, edits: [{ op: 'insert', at: 3, text: 'x' }] })), /several tabs/);
  assert.equal(await codeOf(editDoc(deps, { ...base, edits: [{ op: 'append', tab: 't.9', text: 'x' }] })), 'google_not_found');
  assert.equal(sentToDocs(fake).length, 0);
});

test('edit: the paragraph mark at the end of a segment is never in a deleted range', async () => {
  const { fake, deps, client } = setup();
  const read = await readDoc(client, { id: DOC });
  const last = read.paragraphs[7]!;
  assert.equal(last.text, 'Fin');
  await editDoc(deps, { id: DOC, revision: read.revision, edits: [{ op: 'replace', find: 'Fin', text: '' }] });
  const del = JSON.parse(sentToDocs(fake)[0]!.body).requests.find((r: any) => r.deleteContentRange).deleteContentRange.range;
  assert.equal(del.endIndex, (last.end as number) - 1, 'it stops before the paragraph mark');
  assert.equal(textOf(fake).includes(''), true);
  assert.equal(textOf(fake)[textOf(fake).length - 1], '', 'an empty last paragraph is left, the document is whole');
});

test('edit: edits that touch each other are refused before anything is sent', async () => {
  const { fake, deps } = setup();
  const first = { op: 'replace' as const, find: 'Übung', text: 'Praxis' };
  assert.match(await messageOf(editDoc(deps, { id: DOC, revision: 'rev-1', edits: [first, first] })), /occurs 1 times|overlap|touch/);
  assert.match(await messageOf(editDoc(deps, { id: DOC, revision: 'rev-1', edits: [first, { op: 'replace', find: 'Übung –', text: 'x' }] })), /overlap|touch/);
  assert.equal(sentToDocs(fake).length, 0);
});

test('edit: an old revision changes nothing and keeps no copy; a change between reading and writing is caught by Google', async () => {
  const { fake, deps } = setup();
  fake.touch(DOC);
  assert.equal(await codeOf(editDoc(deps, { id: DOC, revision: 'rev-1', edits: [{ op: 'replace', find: 'Übung', text: 'x' }] })), 'google_conflict');
  assert.equal(sentToDocs(fake).length, 0);
  assert.deepEqual(backups(), []);
  // Somebody types right after the module has read the document: Google refuses the whole step.
  fake.intercept((r) => r.url.pathname.endsWith('/export'), () => { fake.touch(DOC); return new Response(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]), { status: 200 }); });
  const before = textOf(fake).join('|');
  assert.equal(await codeOf(editDoc(deps, { id: DOC, revision: 'rev-2', edits: [{ op: 'replace', find: 'Übung', text: 'x' }] })), 'google_conflict');
  assert.equal(textOf(fake).join('|'), before, 'the document is as it was');
});

test('edit: without a good copy nothing is changed (empty file, not a ZIP, export fails, folder not writable)', async () => {
  const { fake, deps } = setup();
  const edit = { id: DOC, revision: 'rev-1', edits: [{ op: 'replace' as const, find: 'Übung', text: 'x' }] };
  fake.state.exportBytes = new Uint8Array(0);
  assert.equal(await codeOf(editDoc(deps, edit)), 'google_backup_failed');
  fake.state.exportBytes = Buffer.from('<html>an error page</html>');
  assert.equal(await codeOf(editDoc(deps, edit)), 'google_backup_failed');
  fake.state.exportBytes = null;
  fake.intercept((r) => r.url.pathname.endsWith('/export'), () => fake.err(500, 'INTERNAL'), 2);
  assert.equal(await codeOf(editDoc(deps, edit)), 'google_unavailable');
  mkdirSync(process.env.TIMON_HOME!, { recursive: true });
  rmSync(BACKUP_ROOT(), { recursive: true, force: true });
  writeFileSync(BACKUP_ROOT(), 'a file where the folder should be');
  assert.equal(await codeOf(editDoc(deps, edit)), 'google_backup_failed');
  rmSync(BACKUP_ROOT(), { force: true });
  assert.equal(sentToDocs(fake).length, 0, 'never written');
  assert.equal(fake.state.docs.get(DOC)!.revision, 1);
  assert.deepEqual(backups(), [], 'no half copy is left under a real name');
});

test('copies: at most 20 per document, the oldest of our own go first, other files stay', async () => {
  const dir = join(BACKUP_ROOT(), 'doc-prune-000000001');
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 9]);
  for (let i = 0; i < DOC_BACKUPS_MAX + 5; i += 1) saveDocBackup('doc-prune-000000001', zip, Date.parse('2027-01-01T00:00:00Z') + i * 1000);
  writeFileSync(join(dir, 'mine.txt'), 'not ours');
  saveDocBackup('doc-prune-000000001', zip, Date.parse('2027-02-01T00:00:00Z'));
  const names = readdirSync(dir).sort();
  assert.equal(names.filter((n) => n.endsWith('.docx')).length, DOC_BACKUPS_MAX);
  assert.ok(names.includes('mine.txt'));
  assert.ok(names.includes('20270201T000000000Z.docx'), 'the newest stays');
  assert.equal(names.includes('20270101T000000000Z.docx'), false);
});

test('a document id that is a path is refused before any request', async () => {
  const { fake, deps, client } = setup();
  for (const id of ['../../etc/passwd', 'a/b', 'short', 'x'.repeat(200)]) {
    assert.equal(await codeOf(readDoc(client, { id })), 'google_bad_request', id);
    assert.equal(await codeOf(editDoc(deps, { id, revision: 'r', edits: [{ op: 'append', text: 'x' }] })), 'google_bad_request', id);
  }
  assert.equal(fake.log.length, 0);
});
