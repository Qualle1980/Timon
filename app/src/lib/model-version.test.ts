import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answeredModel, modelVersionName, reportedModelName } from './model-version.js';

test('the version is read from the reported slug, for any family', () => {
  assert.equal(modelVersionName('claude-opus-5-6'), 'Opus 5.6');
  assert.equal(modelVersionName('claude-haiku-5-5-20251001'), 'Haiku 5.5');
  assert.equal(modelVersionName('claude-opus-5-6[1m]'), 'Opus 5.6');
  assert.equal(modelVersionName('claude-sonnet-5'), 'Sonnet 5');
  assert.equal(modelVersionName('claude-newfamily-7-1'), 'Newfamily 7.1', 'no list of models');
  for (const unversioned of ['opus', 'claude-opus', 'gpt-5.5', '<synthetic>', '']) assert.equal(modelVersionName(unversioned), null, unversioned);
});

test('the chip shows the version only for what is selected; else the short name stays', () => {
  assert.equal(reportedModelName('opus', 'claude-opus-5-6'), 'Opus 5.6');
  assert.equal(reportedModelName('opus[1m]', 'claude-opus-5-6[1m]'), 'Opus 5.6');
  assert.equal(reportedModelName('claude-opus-5-6', 'claude-opus-5-6'), 'Opus 5.6');
  assert.equal(reportedModelName('opus', null), null, 'nothing reported yet');
  assert.equal(reportedModelName('sonnet', 'claude-opus-5-6'), null, 'a switch not yet answered keeps the new name');
  assert.equal(reportedModelName('claude-opus-5-5', 'claude-opus-5-6'), null);
});

test('an answer replaces the reported model only when it names another version', () => {
  assert.equal(answeredModel(null, 'claude-opus-5-6'), 'claude-opus-5-6');
  assert.equal(answeredModel('opus', 'claude-opus-5-6'), 'claude-opus-5-6');
  assert.equal(answeredModel('claude-opus-5-6[1m]', 'claude-opus-5-6'), 'claude-opus-5-6[1m]', 'the window suffix of the start report stays');
  assert.equal(answeredModel('claude-opus-5-6', 'claude-sonnet-5-6'), 'claude-sonnet-5-6', 'a fallback that really answered');
  assert.equal(answeredModel('claude-opus-5-6', '<synthetic>'), 'claude-opus-5-6');
});
