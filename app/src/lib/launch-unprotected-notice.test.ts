import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setLocale } from './i18n';
import { launchUnprotectedNotice } from './launch-unprotected-notice';

test('an unprotected launch says UNGESCHUETZT and the daemon reason in the thread', () => {
  setLocale('en');
  assert.equal(
    launchUnprotectedNotice({ label: 'UNGESCHUETZT', reason: 'UNGESCHUETZT: this unattended run has no fence.' }),
    'Unprotected (UNGESCHUETZT): this unattended run started without a fence. — this unattended run has no fence.',
  );
});

test('without a readable reason the frame alone is said, never an empty line', () => {
  setLocale('en');
  assert.equal(launchUnprotectedNotice({}), 'Unprotected (UNGESCHUETZT): this unattended run started without a fence.');
  assert.equal(launchUnprotectedNotice({ reason: 42 }), 'Unprotected (UNGESCHUETZT): this unattended run started without a fence.');
});
