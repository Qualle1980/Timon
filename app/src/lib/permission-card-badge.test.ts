import assert from 'node:assert/strict';
import { test } from 'node:test';
import { permissionCardBadgeKey } from './permission-card-badge';

test('ask_user and AskUserQuestion cards use the question label', () => {
  assert.equal(permissionCardBadgeKey('ask_user'), 'chatSurface.question');
  assert.equal(permissionCardBadgeKey('AskUserQuestion'), 'chatSurface.question');
});

test('other tools keep the permission label', () => {
  assert.equal(permissionCardBadgeKey('Bash'), 'chatSurface.permission');
  assert.equal(permissionCardBadgeKey('Edit'), 'chatSurface.permission');
});
