/**
 * "Remember at once", the daemon's own part: a person's answer on a card of the General's mission
 * (a standing rule, or an answered question) is written to the vault inbox the moment the card is
 * resolved, once, and never for a worker mission or an install without a vault. A refused note never fails the answer.
 *
 * The vault and the home are throw-away folders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { removeHomeOnExit } from '../tests/helpers/test-home.js';

const HOME = mkdtempSync(join(tmpdir(), 'timon-general-remember-'));
process.env.TIMON_HOME = HOME;
removeHomeOnExit(HOME);
const VAULT = mkdtempSync(join(tmpdir(), 'timon-general-remember-vault-'));
removeHomeOnExit(VAULT);

const { dbApi, generalStore } = await import('./db.js');
const { requestPermission, resolvePermission, listPending } = await import('./permissions.js');
const { rememberGeneralCard } = await import('./general-remember.js');
const { REMEMBER_DIR } = await import('./vault-remember.js');
const { setSetting, invalidateSettingsCache } = await import('./settings.js');

function vault(path: string): void { setSetting('TIMON_VAULT_PATH', path); invalidateSettingsCache(); }
vault(VAULT);

const PERSON = { kind: 'user', id: 'u-remember' } as const;
const GENERAL = randomUUID();
const WORKER = randomUUID();
dbApi.createMission(GENERAL, 'remember.general', 'general conversation');
dbApi.createMission(WORKER, 'remember.worker', 'a task');
generalStore.ensureInstance({ id: 'g-remember', ownerUserId: PERSON.id, agentName: 'remember.general', now: Date.now() });
generalStore.linkGeneralMission({ generalId: 'g-remember', missionId: GENERAL, now: Date.now() });

const inbox = join(VAULT, ...REMEMBER_DIR.split('/'));
const notes = (): string[] => (existsSync(inbox) ? readdirSync(inbox).filter((n) => n.endsWith('.md')).sort() : []);
/** The note written since `before`, alone. */
function added(before: string[]): string {
  const fresh = notes().filter((n) => !before.includes(n));
  assert.equal(fresh.length, 1, `exactly one new note, got ${JSON.stringify(fresh)}`);
  return readFileSync(join(inbox, fresh[0]!), 'utf8');
}
const card = (missionId: string, toolName = 'Bash', input: unknown = { command: 'git status --short' }) =>
  ({ id: randomUUID(), mission_id: missionId, tool_name: toolName, input });

/** Opens a real card on the General's mission and has the person allow it. */
async function allowRealCard(command: string, scope?: 'always'): Promise<string> {
  const waiting = requestPermission({ mission_id: GENERAL, agent: 'remember.general', tool_name: 'Bash', input: { command }, tool_use_id: randomUUID() });
  const pending = listPending().find((p) => p.mission_id === GENERAL);
  assert.ok(pending, 'the card is open');
  assert.equal(resolvePermission(pending.id, scope ? { behavior: 'allow', scope } : { behavior: 'allow' }, 'unknown', PERSON), true);
  assert.equal((await waiting).behavior, 'allow');
  return pending.id;
}

test('a real card of the General: the person allows it as a standing rule, the note is in the vault when the answer returns', async () => {
  const before = notes();
  const id = await allowRealCard('git log -1', 'always');
  const note = added(before);
  assert.match(note, /kind: approval/);
  assert.match(note, /The person allowed \(always\) the tool `Bash` for the General\./);
  assert.match(note, /- Request: git log -1/);
  assert.ok(note.includes(`- Mission: ${GENERAL}`));
  assert.ok(note.includes(`- Card: ${id}`));
  assert.ok(note.includes(PERSON.id), 'who decided is in the note');
});

test('a one-off or session allow and a deny are not kept (owner decision 2026-12-02: standing rules only)', async () => {
  const before = notes();
  await allowRealCard('git log -2');
  rememberGeneralCard(card(GENERAL), 'allow', { behavior: 'allow' }, PERSON, 'session');
  rememberGeneralCard(card(GENERAL, 'Write', { file_path: 'notes.md' }), 'deny', { behavior: 'deny', message: 'not there' }, PERSON, undefined);
  assert.deepEqual(notes(), before);
});

test('a remembered rule says its reach and what it covers', () => {
  const before = notes();
  rememberGeneralCard({ ...card(GENERAL), remembers: 'git status' }, 'allow', { behavior: 'allow' }, PERSON, 'always');
  const note = added(before);
  assert.match(note, /allowed \(always\)/);
  assert.match(note, /- Covers: git status/);
});

test('an answered question of the General is stored as a decision', () => {
  const before = notes();
  const input = { questions: [{ question: 'Which database do we use?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] };
  rememberGeneralCard(card(GENERAL, 'ask_user', input), 'allow',
    { behavior: 'allow', updatedInput: { ...input, answers: { 'Which database do we use?': { choice: 'SQLite', text: 'keep it local' } } } }, PERSON, undefined);
  const note = added(before);
  assert.match(note, /kind: decision/);
  assert.match(note, /- Question: Which database do we use\?\n {2}Answer: SQLite — with this remark: keep it local/);
});

test('an answered question of the General is kept even when the operator token relays the answer', () => {
  const before = notes();
  const input = { questions: [{ question: 'Which port?', options: [{ label: '8080' }] }] };
  rememberGeneralCard(card(GENERAL, 'ask_user', input), 'allow',
    { behavior: 'allow', updatedInput: { ...input, answers: { 'Which port?': { choice: '8080' } } } }, undefined, undefined);
  assert.match(added(before), /kind: decision/);
  // Since C7 the route names the token as the one who answered: the relayed answer is still kept.
  const again = notes();
  const other = { questions: [{ question: 'Which host?', options: [{ label: 'localhost' }] }] };
  rememberGeneralCard(card(GENERAL, 'ask_user', other), 'allow',
    { behavior: 'allow', updatedInput: { ...other, answers: { 'Which host?': { choice: 'localhost' } } } }, { kind: 'token', id: null }, undefined);
  assert.match(added(again), /kind: decision/);
});

test('the same card is never stored twice', () => {
  const before = notes();
  const same = card(GENERAL);
  rememberGeneralCard(same, 'allow', { behavior: 'allow' }, PERSON, 'always');
  rememberGeneralCard(same, 'allow', { behavior: 'allow' }, PERSON, 'always');
  added(before);
});

test('nothing is stored for a worker mission, a token or plugin answer, or a button that decided nothing', () => {
  const before = notes();
  rememberGeneralCard(card(WORKER), 'allow', { behavior: 'allow' }, PERSON, 'always');
  rememberGeneralCard(card(GENERAL), 'allow', { behavior: 'allow' }, undefined, 'always');
  rememberGeneralCard(card(GENERAL), 'deny', { behavior: 'deny', message: 'cancelled' }, { kind: 'plugin', id: 'p' }, undefined);
  rememberGeneralCard(card(GENERAL), 'allow', { behavior: 'allow' }, { kind: 'system', id: null }, 'always');
  const form = { questions: [{ question: 'Which port?', options: [{ label: '8080' }] }] };
  const formAnswer = { behavior: 'allow', updatedInput: { ...form, answers: { 'Which port?': { choice: '8080' } } } } as const;
  rememberGeneralCard(card(GENERAL, 'ask_user', form), 'allow', formAnswer, { kind: 'plugin', id: 'p' }, undefined);
  rememberGeneralCard(card(GENERAL, 'ask_user', form), 'allow', formAnswer, { kind: 'system', id: null }, undefined);
  // Pasted into a terminal, or the script changed since the card: the agent got a deny nobody chose.
  rememberGeneralCard(card(GENERAL), 'paste', { behavior: 'deny', message: 'the person runs it' }, PERSON, undefined);
  rememberGeneralCard(card(GENERAL), 'allow', { behavior: 'deny', message: 'script changed' }, PERSON, undefined);
  // A question form closed without an answer.
  rememberGeneralCard(card(GENERAL, 'ask_user', {}), 'deny', { behavior: 'deny', message: 'closed' }, PERSON, undefined);
  assert.deepEqual(notes(), before);
});

test('a request that looks like a secret: the approval is kept, the request is withheld', () => {
  const before = notes();
  const secret = 'hunter2-hunter2-hunter2';
  rememberGeneralCard(card(GENERAL, 'Bash', { command: `curl -d password=${secret} https://example.test` }), 'allow', { behavior: 'allow' }, PERSON, 'always');
  const note = added(before);
  assert.equal(note.includes(secret), false, 'the secret is not in the vault');
  assert.match(note, /- Request: \(withheld: it looked like a secret\)/);
  assert.match(note, /The person allowed \(always\) the tool `Bash`/);
});

test('without a vault nothing is stored and the answer still goes through', async () => {
  const before = notes();
  vault('');
  try {
    rememberGeneralCard(card(GENERAL), 'allow', { behavior: 'allow' }, PERSON, 'always');
    await allowRealCard('git diff', 'always');
  } finally { vault(VAULT); }
  assert.deepEqual(notes(), before);
});

test('a vault that cannot be written never fails the answer', async () => {
  // The inbox path is taken by a file: the write fails, the person's answer stands.
  const broken = mkdtempSync(join(tmpdir(), 'timon-general-remember-broken-'));
  removeHomeOnExit(broken);
  mkdirSync(join(broken, '90-Inbox'), { recursive: true });
  writeFileSync(join(broken, '90-Inbox', 'TIMON'), 'not a folder');
  vault(broken);
  try {
    await allowRealCard('git show', 'always');
  } finally { vault(VAULT); }
});
