// french-ok-file: German file names (umlauts) used as test samples; the name handling must keep them
/** Attachments: safe names, the picture sniffing, risky kinds, the IMAP reader and the Hotmail server stand-in. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTACHMENT_MAX, attachmentDisposition, fallbackName, isRiskyFile, rasterType, safeFileName } from './attachments.js';
import { startFakeImap } from './fake-imap.js';
import { fetchHotmailAttachment, listHotmailAttachments } from './hotmail-attachments.js';
import { fetchImapAttachment, listImapAttachments } from './imap.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('a file name is stripped of path, control and direction characters and reserved names', () => {
  assert.equal(safeFileName('..\\..\\evil\u202Egpj.exe', 'x'), 'evilgpj.exe');
  assert.equal(safeFileName('../../etc/passwd', 'x'), 'passwd');
  assert.equal(safeFileName('C:\\Windows\\win.ini', 'x'), 'win.ini');
  assert.equal(safeFileName('a\u0000b\u0007c.txt', 'x'), 'abc.txt');
  assert.equal(safeFileName('CON', 'x'), '_CON');
  assert.equal(safeFileName('nul.txt', 'x'), '_nul.txt');
  assert.equal(safeFileName('com1.tar.gz', 'x'), '_com1.tar.gz');
  assert.equal(safeFileName('report: final?.pdf', 'x'), 'report_ final_.pdf');
  assert.equal(safeFileName('  ... ', 'fallback.bin'), 'fallback.bin');
  assert.equal(safeFileName('.hidden', 'x'), 'hidden');
  assert.equal(safeFileName('name. ', 'x'), 'name');
  const long = safeFileName(`${'a'.repeat(400)}.pdf`, 'x');
  assert.ok(long.length <= 120 && long.endsWith('.pdf'));
  assert.equal(fallbackName('0', 'image/png'), 'attachment-1.png');
});

test('the download header is RFC 5987 and holds no quote or line break', () => {
  const header = attachmentDisposition("Rechnung (März) 'x'*.pdf");
  assert.match(header, /^attachment; filename="[A-Za-z0-9._ -]+"; filename\*=UTF-8''[A-Za-z0-9%._-]+$/);
  assert.ok(header.includes('M%C3%A4rz'));
  assert.ok(header.includes('%27') && header.includes('%28') && header.includes('%2A'));
  assert.doesNotMatch(attachmentDisposition('a"b\r\nc.txt'), /[\r\n]|filename="[^"]*"[^;]/);
});

test('only plain raster pictures are told by their first bytes', () => {
  assert.equal(rasterType(PNG), 'image/png');
  assert.equal(rasterType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0])), 'image/jpeg');
  assert.equal(rasterType(Buffer.from('GIF89a....')), 'image/gif');
  assert.equal(rasterType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(rasterType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(rasterType(Buffer.from('<html><script>alert(1)</script>')), null);
  assert.equal(rasterType(Buffer.from('%PDF-1.7')), null);
  assert.equal(rasterType(Buffer.alloc(0)), null);
});

test('programs, scripts, macro files and web pages are risky; the last ending decides', () => {
  for (const name of ['setup.exe', 'run.BAT', 'x.ps1', 'invoice.pdf.exe', 'sheet.xlsm', 'page.html', 'logo.svg', 'a.lnk', 'x.js', 'x.jar']) assert.equal(isRiskyFile(name, ''), true, name);
  for (const name of ['photo.png', 'letter.pdf', 'notes.txt', 'doc.docx', 'archive.zip', 'x.exe.txt']) assert.equal(isRiskyFile(name, 'application/octet-stream'), false, name);
  assert.equal(isRiskyFile('noname', 'application/x-msdownload'), true);
});

// ---------------------------------------------------------------- IMAP

const b64 = (data: Buffer): string => data.toString('base64').replace(/(.{76})/g, '$1\r\n');
const withFiles = [
  'From: bob@example.org', 'Subject: Files', 'Date: Mon, 14 Dec 2026 09:00:00 +0000', 'Content-Type: multipart/mixed; boundary=XX', '',
  '--XX', 'Content-Type: multipart/alternative; boundary=YY', '',
  '--YY', 'Content-Type: text/plain', '', 'See attached.', '--YY', 'Content-Type: text/html', '', '<p>See attached.</p>', '--YY--',
  '--XX', 'Content-Type: image/png; name="pixel.png"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="pixel.png"', '', b64(PNG),
  '--XX', 'Content-Type: application/octet-stream', 'Content-Transfer-Encoding: base64', "Content-Disposition: attachment; filename*=UTF-8''Rechnung%20M%C3%A4rz.exe", '', b64(Buffer.from('MZ\x90\x00')),
  '--XX', 'Content-Type: image/png', 'Content-Transfer-Encoding: base64', 'Content-ID: <logo@x>', 'Content-Disposition: inline', '', b64(PNG),
  '--XX', 'Content-Type: message/rfc822', 'Content-Disposition: attachment; filename="forwarded.eml"', '', 'From: a@example.org', 'Subject: inner', '', 'inner body', '',
  '--XX', 'Content-Type: text/plain; name="notes.txt"', 'Content-Disposition: attachment; filename="notes.txt"', '', 'some notes', '--XX--', '',
].join('\r\n');
const plainOnly = ['From: a@example.org', 'Subject: none', 'Content-Type: text/plain', '', 'no files', ''].join('\r\n');
const conn = (port: number) => ({ host: '127.0.0.1', port, user: 'me@example.org', password: 'pw', tls: false });

test('IMAP: lists the files with name, size, type and inline, nested messages included, and only examines', async () => {
  const server = await startFakeImap([withFiles, plainOnly]);
  try {
    const got = await listImapAttachments({ ...conn(server.port), extId: '77:1' }, { limitMs: 30_000 });
    assert.equal(got.ok, true);
    if (!got.ok) return;
    assert.deepEqual(got.attachments.map((a) => [a.id, a.name, a.type, a.inline, a.risky, a.downloadable]), [
      ['0', 'pixel.png', 'image/png', false, false, true],
      ['1', 'Rechnung März.exe', 'application/octet-stream', false, true, true],
      ['2', 'attachment-3.png', 'image/png', true, false, true],
      ['3', 'forwarded.eml', 'message/rfc822', false, false, true],
      ['4', 'notes.txt', 'text/plain', false, false, true],
    ]);
    assert.equal(got.attachments[0]!.size, PNG.length);
    const none = await listImapAttachments({ ...conn(server.port), extId: '77:2' }, { limitMs: 30_000 });
    assert.deepEqual(none, { ok: true, attachments: [] });
    const verbs = server.commands.map((c) => c.split(' ').slice(0, 2).join(' ').toUpperCase());
    assert.ok(verbs.includes('EXAMINE INBOX'));
    for (const forbidden of ['SELECT', 'STORE', 'COPY', 'MOVE', 'APPEND', 'EXPUNGE', 'DELETE']) assert.ok(!verbs.some((v) => v.startsWith(forbidden)), forbidden);
    assert.ok(server.commands.filter((c) => /FETCH/.test(c)).every((c) => c.includes('BODY.PEEK[]')));
  } finally { await server.close(); }
});

test('IMAP: fetches one file exactly, refuses a place that is not there and another mailbox generation', async () => {
  const server = await startFakeImap([withFiles], { validity: 77 });
  try {
    const one = await fetchImapAttachment({ ...conn(server.port), extId: '77:1', part: '0' }, { limitMs: 30_000 });
    assert.equal(one.ok, true);
    if (one.ok) { assert.ok(one.data.equals(PNG)); assert.equal(one.name, 'pixel.png'); }
    const nested = await fetchImapAttachment({ ...conn(server.port), extId: '77:1', part: '3' }, { limitMs: 30_000 });
    assert.equal(nested.ok && nested.data.toString().includes('inner body'), true);
    assert.deepEqual(await fetchImapAttachment({ ...conn(server.port), extId: '77:1', part: '9' }, { limitMs: 30_000 }), { ok: false, problem: 'not_found' });
    assert.deepEqual(await fetchImapAttachment({ ...conn(server.port), extId: '77:1', part: '../1' }, { limitMs: 30_000 }), { ok: false, problem: 'not_found' });
    assert.deepEqual(await fetchImapAttachment({ ...conn(server.port), extId: '5:1', part: '0' }, { limitMs: 30_000 }), { ok: false, problem: 'message_gone' });
  } finally { await server.close(); }
});

test('IMAP: a file over the limit is refused by its real length, whatever a header claims', async () => {
  const big = Buffer.alloc(ATTACHMENT_MAX + 1, 1);
  const message = [
    'From: a@example.org', 'Subject: big', 'Content-Type: multipart/mixed; boundary=XX', '',
    '--XX', 'Content-Type: text/plain', '', 'x', '--XX', 'Content-Type: application/octet-stream', 'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="big.bin"; size=5', '', b64(big), '--XX--', '',
  ].join('\r\n');
  const server = await startFakeImap([message]);
  try {
    const listed = await listImapAttachments({ ...conn(server.port), extId: '77:1' }, { limitMs: 60_000 });
    assert.equal(listed.ok && listed.attachments[0]!.size, ATTACHMENT_MAX + 1);
    assert.deepEqual(await fetchImapAttachment({ ...conn(server.port), extId: '77:1', part: '0' }, { limitMs: 60_000 }), { ok: false, problem: 'too_large' });
  } finally { await server.close(); }
});

test('IMAP: a file of exactly the limit comes through whole', async () => {
  const exact = Buffer.alloc(ATTACHMENT_MAX, 9);
  const message = [
    'From: a@example.org', 'Subject: edge', 'Content-Type: multipart/mixed; boundary=XX', '',
    '--XX', 'Content-Type: application/octet-stream', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="edge.bin"', '', b64(exact), '--XX--', '',
  ].join('\r\n');
  const server = await startFakeImap([message]);
  try {
    const got = await fetchImapAttachment({ ...conn(server.port), extId: '77:1', part: '0' }, { limitMs: 120_000 });
    assert.equal(got.ok && got.data.length, ATTACHMENT_MAX);
  } finally { await server.close(); }
});

// ---------------------------------------------------------------- Hotmail

const FAKE = resolve(import.meta.dirname, 'fake-ms365.mjs');
const dir = mkdtempSync(join(tmpdir(), 'timon-hotmail-att-'));
test.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* swept later */ } });
const options = (mode: string, log?: string) => ({ dir, id: 'AAA1', command: process.execPath, args: log ? [FAKE, mode, log] : [FAKE, mode] });

test('Hotmail: lists with the real server\'s argument names; a cloud link and an attached mail are listed but not offered', async () => {
  const log = join(dir, 'list.log');
  const got = await listHotmailAttachments(options('ok', log));
  assert.equal(got.ok, true);
  if (!got.ok) return;
  const byId = new Map(got.attachments.map((a) => [a.id, a]));
  assert.equal(byId.get('ATT1')!.downloadable, true);
  assert.equal(byId.get('ATT2')!.downloadable, false);
  assert.equal(byId.get('ATT3')!.downloadable, false);
  assert.equal(byId.get('ATT5')!.risky, true);
  assert.equal(byId.get('ATT7')!.inline, true);
  assert.equal(byId.get('ATT8')!.name, 'evilgpj.exe');
  assert.equal(byId.get('ATT9')!.type, '');
  assert.ok(!byId.has('undefined'), 'an entry without an id is left out and does not break the list');
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { name: string; arguments: Record<string, unknown> });
  const ask = calls.find((c) => c.name === 'list-mail-attachments')!;
  assert.equal(ask.arguments.messageId, 'AAA1');
  assert.deepEqual(ask.arguments.select, ['id', 'name', 'contentType', 'size', 'isInline']);
});

test('Hotmail: a download turns on blob output with our limit and returns the exact bytes', async () => {
  const log = join(dir, 'file.log');
  const got = await fetchHotmailAttachment({ ...options('ok', log), attachmentId: 'ATT1' });
  assert.equal(got.ok, true);
  if (got.ok) { assert.ok(got.data.equals(PNG)); assert.equal(got.name, 'pixel.png'); }
  const call = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { name: string; arguments: Record<string, unknown>; blob?: string; max?: string })
    .find((c) => c.name === 'get-mail-attachment-content')!;
  assert.deepEqual(call.arguments, { messageId: 'AAA1', attachmentId: 'ATT1' });
  assert.equal(call.blob, 'true');
  assert.equal(call.max, String(ATTACHMENT_MAX));
});

test('Hotmail: the other answer form (contentBytes in a text block) works too', async () => {
  const got = await fetchHotmailAttachment({ ...options('attach_json'), attachmentId: 'ATT1' });
  assert.equal(got.ok && got.data.equals(PNG), true);
});

test('Hotmail: no content, too big (declared or real), unknown id and bad id are refused clearly', async () => {
  assert.deepEqual(await fetchHotmailAttachment({ ...options('ok'), attachmentId: 'ATT2' }), { ok: false, problem: 'not_downloadable' });
  assert.deepEqual(await fetchHotmailAttachment({ ...options('ok'), attachmentId: 'ATT4' }), { ok: false, problem: 'too_large' });
  assert.deepEqual(await fetchHotmailAttachment({ ...options('attach_big_blob'), attachmentId: 'ATT6' }), { ok: false, problem: 'too_large' });
  assert.deepEqual(await fetchHotmailAttachment({ ...options('ok'), attachmentId: 'NOPE' }), { ok: false, problem: 'not_found' });
  assert.deepEqual(await fetchHotmailAttachment({ ...options('ok'), attachmentId: '../x' }), { ok: false, problem: 'not_found' });
  assert.deepEqual(await fetchHotmailAttachment({ ...options('attach_error'), attachmentId: 'ATT1' }), { ok: false, problem: 'protocol' });
});

test('Hotmail: a gone message, a signed-out account and a changed server are their own states', async () => {
  assert.deepEqual(await listHotmailAttachments({ ...options('ok'), id: 'GONE' }), { ok: false, problem: 'message_gone' });
  assert.deepEqual(await listHotmailAttachments(options('signed_out')), { ok: false, problem: 'not_signed_in' });
  assert.deepEqual(await listHotmailAttachments(options('old_schema')), { ok: false, problem: 'unexpected_server' });
});
