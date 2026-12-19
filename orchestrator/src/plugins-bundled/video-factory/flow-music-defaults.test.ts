/**
 * The browser profile "Flow Music" of the song driver: who owns it, that it is created once, and that no agent or
 * worker mission can resolve or use it. Wrong variant caught: a profile with no grants (open to its whole scope).
 *
 * `npm test -- src/plugins-bundled/video-factory/flow-music-defaults.test.ts`
 */
import { createTestAccount } from '../../../tests/helpers/accounts.js';
import '../../test-home.js';
import '../../../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbApi } from '../../db.js';
import { browserProfileAllows, getBrowserProfile, listBrowserProfiles, resolveBrowserProfile } from '../../browser-profiles.js';
import { db } from '../../db.js';
import { defaultStudioDeps } from './studio-routes.js';
import { FLOW_PROFILE_NAME, flowMusicOwner, flowMusicProfile, defaultFlowDeps, tellGeneral } from './flow-music-defaults.js';

const admin = createTestAccount(dbApi, { email: 'flow-admin@example.com', name: 'Admin', passwordHash: 'unused', isSuperadmin: true });
const other = createTestAccount(dbApi, { email: 'flow-other@example.com', name: 'Other', passwordHash: 'unused', isSuperadmin: false });

test('the owner is the account of the General\'s latest conversation, else the first active superadmin', () => {
  assert.equal(flowMusicOwner('NoSuchGeneral'), admin.id, 'no conversation: the superadmin');
  dbApi.createMission(randomUUID(), 'FlowGeneral', 'hello', undefined, other.id);
  assert.equal(flowMusicOwner('FlowGeneral'), other.id, 'the seat\'s account');
  assert.equal(flowMusicOwner(null), admin.id);
});

test('the profile is found by name and owner, created once, custom scope, and owned by that account', () => {
  const first = flowMusicProfile(admin.id);
  assert.equal(first.name, FLOW_PROFILE_NAME);
  assert.equal(first.scope_kind, 'custom');
  assert.equal(first.owner_user_id, admin.id);
  assert.equal(flowMusicProfile(admin.id).id, first.id, 'found again, not created again');
  assert.equal(listBrowserProfiles().filter((p) => p.name === FLOW_PROFILE_NAME && p.owner_user_id === admin.id).length, 1);
  assert.notEqual(flowMusicProfile(other.id).id, first.id, 'another owner has its own');
  assert.ok(getBrowserProfile(first.id, { id: admin.id, isSuperadmin: false }), 'the owner sees it in the panel');
  assert.equal(getBrowserProfile(first.id, { id: other.id, isSuperadmin: false }), null, 'another account does not');
});

test('no agent, worker or workflow can resolve or use it: the empty allowlist admits nobody', () => {
  const profile = flowMusicProfile(admin.id);
  assert.deepEqual(profile.grants, { agent_names: [] });
  for (const agentName of ['Jarvis', 'p.coder', '_main', 'FlowGeneral']) {
    assert.equal(browserProfileAllows(profile, { ownerUserId: admin.id, agentName }), false, agentName);
    assert.throws(() => resolveBrowserProfile({ ownerUserId: admin.id, agentName, selection: profile.id }), /forbidden/, agentName);
  }
  assert.equal(browserProfileAllows(profile, { ownerUserId: admin.id, workflowSlug: 'publish' }), false);
  assert.equal(browserProfileAllows(profile, { ownerUserId: admin.id }), false, 'not even a context with no agent');
});

test('a notice to the General names its account, also after an earlier conversation that belonged to nobody', () => {
  dbApi.createMission(randomUUID(), 'NoticeGeneral', 'an old wake without an account');
  assert.equal(defaultFlowDeps(() => '').tell, tellGeneral);
  assert.equal(defaultStudioDeps().tell, tellGeneral, 'songs and studio jobs tell the same way');
  tellGeneral('NoticeGeneral', 'STUDIO-SONG x: finished', 'body', 'x');
  const rows = db.prepare('SELECT owner_user_id FROM agent_messages WHERE to_agent = ?').all('NoticeGeneral') as { owner_user_id: string | null }[];
  assert.deepEqual(rows.map((r) => r.owner_user_id), [admin.id]);
});
