/** The child of the mail module gets a minimal environment: no Timon secret, no token. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { minimalEnv, startChild } from './child.js';

test('only what a program needs to run is passed on, plus what the caller names', () => {
  process.env.TIMON_SECRET_WITNESS = 'secret';
  process.env.DOT_MAIL_APP_PASSWORD = 'secret';
  process.env.TIMON_API_TOKEN = 'secret';
  const env = minimalEnv({ MS365_MCP_TENANT_ID: 'consumers' });
  assert.equal(env.MS365_MCP_TENANT_ID, 'consumers');
  assert.ok(!Object.keys(env).some((key) => /TIMON|SECRET|TOKEN|PASSWORD|DOT_MAIL/i.test(key)));
  assert.ok(Object.keys(env).some((key) => key.toUpperCase() === 'PATH'));
});

test('a letter split over two chunks arrives whole', async () => {
  // U+00E4 is two bytes in UTF-8; the pause makes the pipe deliver them as separate chunks.
  const program = 'process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa4])), 200);';
  const child = startChild(process.execPath, ['-e', program], { env: minimalEnv() });
  let out = '';
  child.proc.stdout.on('data', (chunk: string) => { out += chunk; });
  await new Promise((done) => { child.proc.on('close', done); });
  assert.equal(out, '\u00e4');
});
