/**
 * A project opens its own chat: a failed lookup is not a blank chat, a late agent list still
 * binds the project unless the person already chose, and leaving mid-load opens no stream.
 *
 * `npm test -- src/app/chat/project-chat-open.test.ts`
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const chat = readFileSync(join(process.cwd(), 'src', 'app', 'chat', 'chat-client.tsx'), 'utf8');

test('a failed project lookup shows an error and does not start a blank chat; a confirmed empty one does', () => {
  assert.match(chat, /if \(latest === undefined\) \{\s*setProjectChatUnopened\(true\);[\s\S]*?freshStart\.current = false;/);
  assert.match(chat, /setProjectChatUnopened\(false\);\s*setMissionAgent\(null\);\s*freshStart\.current = true;/);
  assert.match(chat, /if \(projectChatUnopened && !activeMissionId\.current\)/);
  assert.match(chat, /i18n\('chatSurface\.projectChatUnopened'\)/);
  // "New project" still starts blank and does not wait for a project chat.
  assert.match(chat, /if \(initialFresh && !missionParam\) \{[\s\S]*?freshStart\.current = true;/);
});

test('the project chat is bound when it becomes known, unless the person already typed or picked', () => {
  assert.match(chat, /\}, \[hostAgentId, missionParam, bindProject, projectLookupRound\]\);/);
  assert.match(chat, /if \(bound && \(bindEngaged\.current \|\| !bindProject\)\) return leave;\s*dropBind\(\);/);
  assert.match(chat, /bindEngaged\.current = true;/);
});

test('leaving a card while its history loads opens no event stream afterwards', () => {
  assert.match(chat, /const dropBind = \(\) => \{\s*bindGeneration\.current \+= 1;\s*activeStream\.current\?\.close\(\)/);
  // A rerun that keeps the conversation on screen must not close its stream.
  assert.match(chat, /cancelled = true;\s*if \(!alive\.current\) dropBind\(\);/);
  assert.match(chat, /alive\.current = false/);
});

test('"try again" takes what was written along, before the project chat is bound', () => {
  assert.match(chat, /retryCarriesDraft\.current = true;/);
  assert.match(chat, /const carriesDraft = retryCarriesDraft\.current;\s*retryCarriesDraft\.current = false;/);
  assert.match(chat, /if \(carriesDraft\) \{[\s\S]*?moveDraft\(draftOwnerRef\.current, opened\);\s*movePendingAttachments\(draftOwnerRef\.current, opened\);\s*\}\s*await bindMission\(latest\.id\);/);
});

test('"try again" looks the project chat up once more, and the unmount flag is cleared before the bind cleanup runs', () => {
  assert.match(chat, /\[hostAgentId, missionParam, bindProject, projectLookupRound\]/);
  assert.match(chat, /onClick=\{retryProjectLookup\}/);
  assert.match(chat, /i18n\('chatSurface\.projectChatRetry'\)/);
  assert.ok(chat.indexOf('alive.current = false') < chat.indexOf('const dropBind'), 'the alive effect is declared before the bind effect');
  assert.match(chat, /if \(unknownOutcome\) toast\.warning\(i18n\('chatSurface\.sendOutcomeUnknown'\)\)/);
});
