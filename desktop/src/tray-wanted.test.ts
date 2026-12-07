import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trayWanted } from './tray-wanted.js';

test('the tray is on by default and for any value other than off', () => {
  assert.equal(trayWanted({}), true);
  assert.equal(trayWanted({ TIMON_DESKTOP_TRAY: undefined }), true);
  assert.equal(trayWanted({ TIMON_DESKTOP_TRAY: '' }), true);
  assert.equal(trayWanted({ TIMON_DESKTOP_TRAY: '0' }), true);
  assert.equal(trayWanted({ TIMON_DESKTOP_TRAY: 'false' }), true);
  assert.equal(trayWanted({ TIMON_DESKTOP_TRAY: 'Off' }), true);
  assert.equal(trayWanted({ TIMON_DESKTOP_TRAY: 'on' }), true);
});

test('only TIMON_DESKTOP_TRAY=off skips the shell tray', () => {
  assert.equal(trayWanted({ TIMON_DESKTOP_TRAY: 'off' }), false);
});
