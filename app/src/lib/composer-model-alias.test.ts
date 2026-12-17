import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composerModelAlias } from './composer-model-alias';

test('hides the model until agent details are known', () => {
  assert.equal(
    composerModelAlias({
      missionModel: null,
      pendingOverride: null,
      agentModel: 'sonnet',
      detailsReady: false,
      catalogDefault: 'sonnet',
      hasMission: false,
    }),
    '',
  );
});

test('shows the agent model once details are ready', () => {
  assert.equal(
    composerModelAlias({
      missionModel: null,
      pendingOverride: null,
      agentModel: 'opus',
      detailsReady: true,
      catalogDefault: 'sonnet',
      hasMission: false,
    }),
    'opus',
  );
});

test('a pending or mission override wins over the agent', () => {
  assert.equal(
    composerModelAlias({
      missionModel: null,
      pendingOverride: 'haiku',
      agentModel: 'opus',
      detailsReady: false,
      catalogDefault: 'sonnet',
      hasMission: false,
    }),
    'haiku',
  );
  assert.equal(
    composerModelAlias({
      missionModel: 'opus',
      pendingOverride: 'haiku',
      agentModel: 'sonnet',
      detailsReady: true,
      catalogDefault: 'sonnet',
      hasMission: true,
    }),
    'opus',
  );
});
