/** The child of the mail module gets a minimal environment: no Timon secret, no token. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { minimalEnv } from './child.js';

test('only what a program needs to run is passed on, plus what the caller names', () => {
  process.env.TIMON_SECRET_WITNESS = 'secret';
  process.env.DOT_MAIL_APP_PASSWORD = 'secret';
  process.env.TIMON_API_TOKEN = 'secret';
  const env = minimalEnv({ MS365_MCP_TENANT_ID: 'consumers' });
  assert.equal(env.MS365_MCP_TENANT_ID, 'consumers');
  assert.ok(!Object.keys(env).some((key) => /TIMON|SECRET|TOKEN|PASSWORD|DOT_MAIL/i.test(key)));
  assert.ok(Object.keys(env).some((key) => key.toUpperCase() === 'PATH'));
});
