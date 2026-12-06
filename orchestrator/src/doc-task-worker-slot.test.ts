/**
 * B7 (App-Test 8): a librarian that runs in a Windows worker slot reaches no vault folder. Its doc
 * task tells it to go through Timon's vault tools (read, then propose), never to write files; with
 * no vault configured, no doc task is made. Without the worker fence the file prompt is unchanged.
 * The fence is a made-up ready Windows worker fence on the test's host, so this runs on any OS.
 */
import './test-home.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { HostFence } from './host/types.js';
import { dbApi, type TaskRow } from './db.js';
import { writeRoles } from './projects.js';
import { agentDir } from './paths.js';
import { getHost } from './host/index.js';
import { invalidateSettingsCache, setSetting } from './settings.js';
import { maybeCreateDocTask } from './doc-task.js';
await import('../tests/helpers/claude-provider.js');

const PROJECT = 'acme';
const VAULT = mkdtempSync(join(tmpdir(), 'timon-doc-slot-vault-'));
writeRoles(PROJECT, { doc: { agent: 'acme.librarian', backend: 'claude', model: 'sonnet' } });
mkdirSync(agentDir('acme.librarian'), { recursive: true });
writeFileSync(join(agentDir('acme.librarian'), 'config.json'), JSON.stringify({ role: 'librarian', project: PROJECT }));
writeFileSync(join(agentDir('acme.librarian'), 'system-prompt.md'), 'librarian');

const workerFence: HostFence = {
  mechanism: 'windows-account',
  probe: () => ({ available: true, abi: 0 }),
  wrap: (_policy, cmd, args) => ({ cmd, args }),
  witness: async () => ({ ran: true, status: 0, stderr: '' }),
  release: () => {},
};
const savedFence = getHost().fence;

afterEach(() => {
  getHost().fence = savedFence;
  setSetting('TIMON_VAULT_PATH', null);
  invalidateSettingsCache();
});

async function docFor(): Promise<TaskRow | undefined> {
  const id = randomUUID();
  dbApi.createTask(id, 'code task', 'acme.worker', { type: 'code', project: PROJECT });
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'done' });
  await maybeCreateDocTask(dbApi.getTask(id)!);
  return dbApi.listTasks().find((t) => t.type === 'doc' && t.deps.includes(id));
}

test('in a worker slot with a vault, the doc task goes through the vault tools, never files', async () => {
  // Wrong (B7): the librarian is told its cwd is the vault root, writes into the slot, and the note is lost.
  getHost().fence = workerFence;
  setSetting('TIMON_VAULT_PATH', VAULT);
  invalidateSettingsCache();
  const doc = await docFor();
  assert.ok(doc, 'a doc task is made');
  assert.match(doc.description ?? '', /vault_propose/);
  assert.match(doc.description ?? '', /vault_map/);
  assert.doesNotMatch(doc.description ?? '', /cwd IS the vault root|your cwd is the repo root/);
});

test('in a worker slot without a vault, no doc task is made', async () => {
  // Wrong: a librarian mission spent on notes nothing can keep.
  getHost().fence = workerFence;
  assert.equal(await docFor(), undefined);
});

test('without the worker fence the file prompt is unchanged', async () => {
  // Wrong: every install's librarian loses direct writes to its own vault folder.
  getHost().fence = undefined;
  setSetting('TIMON_VAULT_PATH', VAULT);
  invalidateSettingsCache();
  const doc = await docFor();
  assert.ok(doc, 'a doc task is made');
  assert.doesNotMatch(doc.description ?? '', /vault_propose/);
  assert.match(doc.description ?? '', /Write into the vault/);
});
