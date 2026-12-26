// french-ok-file: the German handoff the General writes is the sample under test
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handoffDirFor, handoffReminderPrompt, handoffRequestPrompt, isHandoffRequestText, nextHandoffState, verifyHandoffFile } from './general-handoff.js';
import type { HandoffMachine } from './general-handoff.js';

const root = mkdtempSync(join(tmpdir(), 'timon-handoff-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function freshDir(): string {
  const dir = join(root, `case-${++n}`, 'handoff');
  mkdirSync(dir, { recursive: true });
  return dir;
}

const filler = 'Mehr Kontext zu diesem Punkt, damit die Datei nicht als Stummel gilt. '.repeat(4);
function handoff(overrides: Partial<Record<'Auftrag' | 'Stand' | 'Offene Punkte' | 'Nächste Schritte' | 'Belege', string | null>> = {}): string {
  const sections: Record<string, string | null> = {
    Auftrag: `Die Person will die Übergabe vor der Grenze. ${filler}`,
    Stand: `- Erledigt + geprüft: Schritt 1 (Commit 3460e9fc)\n- In Arbeit: Schritt 4\n${filler}`,
    'Laufende Worker': 'keine',
    'Offene Punkte': `- PR noch nicht offen\n${filler}`,
    'Nächste Schritte': `1. Schritt 4 im Daemon bauen, Datei agent.ts\n2. Tests laufen lassen\n${filler}`,
    'Nicht wiederholen': '- Schritt 1 und 2 sind fertig',
    Belege: `- Commit 3460e9fc\n- Test general-context-window.test.ts 11/11\n${filler}`,
    ...overrides,
  };
  return Object.entries(sections)
    .filter(([, body]) => body !== null)
    .map(([name, body]) => `## ${name}\n${body}\n`)
    .join('\n');
}

function write(dir: string, name: string, text: string, mtimeMs?: number): string {
  const path = join(dir, name);
  writeFileSync(path, text, 'utf8');
  if (mtimeMs !== undefined) utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}

test('a handoff with the four required sections, written after the request, passes', () => {
  const dir = freshDir();
  const requestedAt = Date.now() - 1_000;
  const path = write(dir, '2026-12-05-2330.md', handoff());
  const check = verifyHandoffFile({ answer: `Fertig.\nHANDOFF: ${path}`, handoffDir: dir, requestedAt });
  assert.equal(check.ok, true, JSON.stringify(check));
  if (check.ok) {
    assert.equal(check.path, path);
    assert.ok(check.bytes >= 800);
  }
  // A relative name in the HANDOFF line is read inside the folder.
  assert.equal(verifyHandoffFile({ answer: 'HANDOFF: 2026-12-05-2330.md', handoffDir: dir, requestedAt }).ok, true);
  // The headings match whatever their depth and case, with or without their umlauts.
  const loose = handoff().replace(/^## Stand/m, '# STAND').replace(/^## Nächste Schritte/m, '### Naechste Schritte (nummeriert)');
  write(dir, 'loose.md', loose);
  assert.equal(verifyHandoffFile({ answer: 'HANDOFF: loose.md', handoffDir: dir, requestedAt }).ok, true);
});

test('a file older than the request is stale', () => {
  const dir = freshDir();
  const requestedAt = Date.now();
  const path = write(dir, 'old.md', handoff(), requestedAt - 60_000);
  assert.deepEqual(verifyHandoffFile({ answer: `HANDOFF: ${path}`, handoffDir: dir, requestedAt }), { ok: false, reason: 'stale' });
  // A second of clock difference between the disk and the daemon still counts.
  write(dir, 'close.md', handoff(), requestedAt - 1_000);
  assert.equal(verifyHandoffFile({ answer: 'HANDOFF: close.md', handoffDir: dir, requestedAt }).ok, true);
});

test('a path outside the handoff folder is refused', () => {
  const dir = freshDir();
  const requestedAt = Date.now() - 1_000;
  const outside = write(join(dir, '..'), 'elsewhere.md', handoff());
  assert.deepEqual(verifyHandoffFile({ answer: `HANDOFF: ${outside}`, handoffDir: dir, requestedAt }), { ok: false, reason: 'outside_dir' });
  assert.deepEqual(verifyHandoffFile({ answer: 'HANDOFF: ../elsewhere.md', handoffDir: dir, requestedAt }), { ok: false, reason: 'outside_dir' });
  write(dir, 'notes.txt', handoff());
  assert.deepEqual(verifyHandoffFile({ answer: 'HANDOFF: notes.txt', handoffDir: dir, requestedAt }), { ok: false, reason: 'outside_dir' });
  assert.deepEqual(verifyHandoffFile({ answer: 'HANDOFF: missing.md', handoffDir: dir, requestedAt }), { ok: false, reason: 'no_file' });
});

test('a stub under 800 bytes and a file over 60 KB are refused', () => {
  const dir = freshDir();
  const requestedAt = Date.now() - 1_000;
  write(dir, 'stub.md', '## Stand\nx\n## Offene Punkte\nx\n## Nächste Schritte\n- x\n## Belege\nx\n');
  assert.deepEqual(verifyHandoffFile({ answer: 'HANDOFF: stub.md', handoffDir: dir, requestedAt }), { ok: false, reason: 'too_small' });
  write(dir, 'huge.md', handoff({ Belege: `- viel\n${'x'.repeat(61 * 1024)}` }));
  assert.deepEqual(verifyHandoffFile({ answer: 'HANDOFF: huge.md', handoffDir: dir, requestedAt }), { ok: false, reason: 'too_large' });
});

test('a missing or empty required section is named in the reason', () => {
  const dir = freshDir();
  const requestedAt = Date.now() - 1_000;
  const check = (name: string, text: string) => {
    write(dir, name, text);
    return verifyHandoffFile({ answer: `HANDOFF: ${name}`, handoffDir: dir, requestedAt });
  };
  assert.deepEqual(check('a.md', handoff({ Belege: null, Auftrag: `${filler}${filler}` })), { ok: false, reason: 'missing_section:Belege' });
  assert.deepEqual(check('b.md', handoff({ 'Offene Punkte': '   \n' })), { ok: false, reason: 'empty_section:Offene Punkte' });
  // The next steps need at least one list item: prose alone gives the fresh session nothing to start from.
  assert.deepEqual(check('c.md', handoff({ 'Nächste Schritte': `Irgendwie weitermachen. ${filler}` })), { ok: false, reason: 'empty_section:Nächste Schritte' });
  // A subheading alone is no content.
  assert.deepEqual(check('d.md', handoff({ Stand: '### Erledigt' })), { ok: false, reason: 'empty_section:Stand' });
});

test('without a HANDOFF line the newest file written after the request is taken, never a precompact file', () => {
  const dir = freshDir();
  const requestedAt = Date.now() - 10_000;
  write(dir, 'before.md', handoff(), requestedAt - 60_000);
  write(dir, 'first.md', handoff(), requestedAt + 1_000);
  const newest = write(dir, 'second.md', handoff(), requestedAt + 2_000);
  write(dir, 'precompact-2026-12-05.md', handoff(), requestedAt + 5_000);
  const check = verifyHandoffFile({ answer: 'Fertig, Datei liegt im Ordner.', handoffDir: dir, requestedAt });
  assert.equal(check.ok, true, JSON.stringify(check));
  if (check.ok) assert.equal(check.path, newest);
  // Only files from before the request: nothing was written for it.
  const empty = freshDir();
  write(empty, 'before.md', handoff(), requestedAt - 60_000);
  write(empty, 'precompact-x.md', handoff(), requestedAt + 5_000);
  assert.deepEqual(verifyHandoffFile({ answer: null, handoffDir: empty, requestedAt }), { ok: false, reason: 'no_file' });
  assert.deepEqual(verifyHandoffFile({ answer: null, handoffDir: join(root, 'nowhere'), requestedAt }), { ok: false, reason: 'no_file' });
});

test('state machine: one reminder, then failed; a compaction boundary wins from any state', () => {
  const normal: HandoffMachine = { state: 'normal', reminders: 0 };
  const asked = nextHandoffState(normal, 'threshold');
  assert.deepEqual(asked, { state: 'handoff_requested', reminders: 0, action: 'request' });
  assert.deepEqual(nextHandoffState(asked, 'verified'), { state: 'handoff_verified', reminders: 0, action: 'fresh_session' });
  const reminded = nextHandoffState(asked, 'rejected');
  assert.deepEqual(reminded, { state: 'handoff_requested', reminders: 1, action: 'remind' });
  assert.deepEqual(nextHandoffState(asked, 'deadline'), { state: 'handoff_requested', reminders: 1, action: 'remind' });
  const failed = nextHandoffState(reminded, 'deadline');
  assert.deepEqual(failed, { state: 'handoff_failed', reminders: 1, action: 'fail' });
  assert.deepEqual(nextHandoffState(reminded, 'verified'), { state: 'handoff_verified', reminders: 1, action: 'fresh_session' });
  // Failed is final in this session: no new request.
  assert.equal(nextHandoffState(failed, 'threshold').action, null);
  assert.equal(nextHandoffState(normal, 'rejected').action, null);
  for (const from of [normal, asked, reminded, failed, { state: 'handoff_verified', reminders: 0 } as HandoffMachine]) {
    assert.deepEqual(nextHandoffState(from, 'compact_boundary'), { state: 'normal', reminders: 0, action: null });
  }
});

test('the handoff request names the file folder, the seven headings and the HANDOFF line', () => {
  const dir = join('W:', 'wg', 'handoff');
  const input = { requestId: 'req-42', used: 322_000, limit: 400_000, pct: 80.5, handoffDir: dir };
  const text = handoffRequestPrompt(input);
  assert.ok(text.startsWith('[TIMON-ÜBERGABE req-42] '), 'the marker opens the text');
  assert.ok(isHandoffRequestText(text, 'req-42'));
  assert.ok(!isHandoffRequestText(text, 'req-43'));
  assert.match(text, /322k von 400k Tokens \(81 %\)/);
  assert.ok(text.includes(join(dir, 'JJJJ-MM-TT-HHMM.md')), 'the folder the daemon checks');
  for (const heading of ['Auftrag', 'Stand', 'Laufende Worker', 'Offene Punkte', 'Nächste Schritte', 'Nicht wiederholen', 'Belege']) {
    assert.match(text, new RegExp(`^ *## ${heading} `, 'm'), heading);
  }
  assert.match(text, /^4\. .*Letzte Zeile genau: HANDOFF: <voller Pfad>$/m);
  // The reminder keeps the marker first and says what was wrong.
  const reminder = handoffReminderPrompt(input, 'missing_section:Belege');
  assert.ok(isHandoffRequestText(reminder, 'req-42'));
  assert.match(reminder.split('\n')[0]!, /Abschnitt „Belege“ fehlt/);
  assert.match(handoffReminderPrompt(input, 'no_file'), /Keine Übergabe-Datei gefunden/);
  assert.match(handoffReminderPrompt(input, 'empty_section:Nächste Schritte'), /keinen Listenpunkt/);
});

test('a new-project request says that a new project starts, not that the context is nearly full', () => {
  const input = { requestId: 'req-43', used: 180_000, limit: 400_000, pct: 45, handoffDir: join('W:', 'wg', 'handoff'), reason: 'new_project' as const };
  const first = handoffRequestPrompt(input).split('\n')[0]!;
  assert.ok(first.startsWith('[TIMON-ÜBERGABE req-43] '));
  assert.match(first, /neues Projekt/);
  assert.doesNotMatch(first, /Bevor er voll wird/);
  assert.match(first, /180k von 400k/);
  // The reminder repeats the same request, and so the same reason.
  assert.match(handoffReminderPrompt(input, 'no_file'), /neues Projekt/);
  assert.match(handoffRequestPrompt({ ...input, reason: 'handoff_threshold' }), /Bevor er voll wird/);
});

test('handoffDirFor: the folder the CLI reported wins over the configured one (the fence moves the General)', () => {
  const fenced = join(tmpdir(), 'fence-account');
  const configured = join(tmpdir(), 'agent-home');
  assert.equal(handoffDirFor({ cliCwd: fenced, missionCwd: null, configCwd: configured }), join(fenced, 'handoff'));
  assert.equal(handoffDirFor({ cliCwd: null, missionCwd: null, configCwd: configured }), join(configured, 'handoff'));
  assert.equal(handoffDirFor({ cliCwd: '  ', missionCwd: join(tmpdir(), 'task'), configCwd: configured }), join(tmpdir(), 'task', 'handoff'));
  assert.equal(handoffDirFor({}), null);
});
