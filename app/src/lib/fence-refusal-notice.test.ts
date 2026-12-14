/**
 * The notice of a path the mission fence refused names the fence, the path and
 * the setting, with the gesture that fits where the path is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fenceRefusalEndsTurn, fenceRefusalNotice, fenceSuspicionNotice } from './fence-refusal-notice';
import { setLocale } from './i18n';
import './i18n-test-locales';

const BASE = { path: '/home/u/.timon/provider-runs/p/m/config.toml', display: '~/.timon/provider-runs/p/m/config.toml', access: 'read', mechanism: 'landlock', backend: 'codex' };

test('a path of the Timon home: a defect of Timon, with the workaround', () => {
  setLocale('en');
  const notice = fenceRefusalNotice({ ...BASE, stage: 'launch', timonHome: true, grantable: false });
  assert.match(notice, /Mission not started/);
  assert.match(notice, /Landlock/);
  assert.match(notice, /read ~\/\.timon\/provider-runs\/p\/m\/config\.toml/);
  assert.match(notice, /defect of Timon/);
  assert.match(notice, /Settings → System → Security/);
  assert.doesNotMatch(notice, /chatPage\./, 'unresolved i18n key');
  assert.equal(fenceRefusalEndsTurn({ stage: 'launch' }), true);
});

test('a path of the Timon home met while running: kept on purpose, never a defect nor a reason to turn the fence off', () => {
  setLocale('en');
  const notice = fenceRefusalNotice({ ...BASE, display: '~/.timon/timon.config.json', mechanism: 'seatbelt', stage: 'run', timonHome: true, kept: true, grantable: false });
  assert.match(notice, /read ~\/\.timon\/timon\.config\.json/);
  assert.match(notice, /macOS sandbox/);
  assert.match(notice, /This is intended/);
  assert.doesNotMatch(notice, /defect of Timon|Off|Mission not started/);
  assert.doesNotMatch(notice, /chatPage\./, 'unresolved i18n key');
});

test('any other path of the Timon home met while running, or a kept one at launch: still a defect of Timon', () => {
  setLocale('en');
  const hole = fenceRefusalNotice({ ...BASE, display: '~/.timon/provider-runs/x/y', stage: 'run', timonHome: true, kept: false, grantable: false });
  assert.match(hole, /defect of Timon/);
  assert.match(hole, /Mission isolation to Off/);
  assert.doesNotMatch(fenceRefusalNotice({ ...BASE, stage: 'run', timonHome: true, grantable: false }), /This is intended/, 'a payload from before the field');
  const atLaunch = fenceRefusalNotice({ ...BASE, display: '~/.timon/secrets.env', stage: 'launch', timonHome: true, kept: true, grantable: false });
  assert.match(atLaunch, /Mission not started/);
  assert.match(atLaunch, /defect of Timon/);
});

test('a folder an exception may open: the exception, from the next mission', () => {
  setLocale('en');
  const notice = fenceRefusalNotice({ ...BASE, display: '~/.cache/tool', access: 'write', mechanism: 'seatbelt', stage: 'run', timonHome: false, grantable: true });
  assert.doesNotMatch(notice, /Mission not started/);
  assert.match(notice, /write to ~\/\.cache\/tool/);
  assert.match(notice, /macOS sandbox/);
  assert.match(notice, /writable exceptions/);
  assert.equal(fenceRefusalEndsTurn({ stage: 'run' }), false);
});

test('a credential folder or a damaged payload: a readable sentence, never "undefined"', () => {
  setLocale('en');
  const notice = fenceRefusalNotice({ display: '~/.ssh/id_ed25519', timonHome: false, grantable: false });
  assert.match(notice, /always keeps this folder from missions/);
  const damaged = fenceRefusalNotice({});
  assert.doesNotMatch(damaged, /undefined|chatPage\./);
});

test('a whole disk or home: no exception suggested, the agent works inside it', () => {
  setLocale('en');
  const notice = fenceRefusalNotice({ display: 'W:\\', access: 'read', mechanism: 'windows-account', backend: 'claude', stage: 'run', timonHome: false, tooWide: true, grantable: false });
  assert.match(notice, /read W:\\, which its claude CLI needs/);
  assert.match(notice, /never opened to a mission/);
  assert.doesNotMatch(notice, /exceptions|credentials/);
  setLocale('de');
  assert.match(fenceRefusalNotice({ display: 'W:\\', tooWide: true, grantable: false }), /es muss nichts ge\u00e4ndert werden/);
  setLocale('en');
});

test('the Windows worker account: its Windows permissions, never an exception (L13-10)', () => {
  setLocale('en');
  const payload = { display: '~\\Videos\\clip.mp4', access: 'read', mechanism: 'windows-account', backend: 'claude', stage: 'run', timonHome: false, accountRights: true, grantable: false };
  const notice = fenceRefusalNotice(payload);
  assert.match(notice, /the Windows worker account/);
  assert.match(notice, /its own Windows permissions/);
  assert.doesNotMatch(notice, /writable exceptions|credentials|undefined/);
  setLocale('de');
  assert.match(fenceRefusalNotice(payload), /eigenen Windows-Rechte/);
  setLocale('en');
});

test('a refusal naming no path: the words of the CLI, the fence as the likely cause, and where it is set', () => {
  setLocale('en');
  const notice = fenceSuspicionNotice({ said: 'Operation not permitted (os error 1)', mechanism: 'seatbelt', backend: 'codex' });
  assert.match(notice, /codex CLI stopped on “Operation not permitted \(os error 1\)” without naming a path/);
  assert.match(notice, /macOS sandbox/);
  assert.match(notice, /extra folders/);
  assert.match(notice, /Settings → System → Security/);
  assert.doesNotMatch(fenceSuspicionNotice({}), /undefined|chatPage\./);
  setLocale('fr');
  // french-ok: the French message is what this line checks
  assert.match(fenceSuspicionNotice({ said: 'EPERM', mechanism: 'landlock', backend: 'codex' }), /clôture des missions \(Landlock\)/);
  setLocale('en');
});

test('windows-account is named in the refusal and the suspicion, in en, de and fr', () => {
  const payload = {
    path: 'W:\\w1\\in', display: 'W:\\w1\\in', access: 'read', mechanism: 'windows-account',
    backend: 'codex', stage: 'run', timonHome: false, kept: true, workerSlot: true, grantable: false,
  };
  setLocale('en');
  assert.match(fenceRefusalNotice(payload), /Windows worker account/);
  assert.match(fenceRefusalNotice(payload), /This is intended/);
  assert.match(fenceRefusalNotice(payload), /broker/);
  assert.doesNotMatch(fenceRefusalNotice(payload), /Landlock|defect of Timon|Off|writable exceptions/);
  assert.match(fenceSuspicionNotice({ said: 'EPERM', mechanism: 'windows-account', backend: 'codex' }), /Windows worker account/);
  setLocale('de');
  assert.match(fenceRefusalNotice(payload), /Windows-Worker-Konto/);
  assert.match(fenceRefusalNotice(payload), /gewollt/);
  assert.doesNotMatch(fenceRefusalNotice(payload), /Landlock|Fehler von Timon|Ausnahmen/);
  assert.match(fenceSuspicionNotice({ said: 'EPERM', mechanism: 'windows-account', backend: 'codex' }), /Windows-Worker-Konto/);
  setLocale('fr');
  // french-ok: the French Windows-account wording is what these lines check
  assert.match(fenceRefusalNotice(payload), /compte worker Windows/);
  // french-ok: French "C'est voulu" confirms the kept worker-slot notice
  assert.match(fenceRefusalNotice(payload), /C’est voulu/);
  // french-ok: French "défaut de Timon" must stay out of the kept notice
  assert.doesNotMatch(fenceRefusalNotice(payload), /Landlock|défaut de Timon|exceptions/);
  // french-ok: French suspicion names the Windows worker account
  assert.match(fenceSuspicionNotice({ said: 'EPERM', mechanism: 'windows-account', backend: 'codex' }), /compte worker Windows/);
  setLocale('en');
});

test('an unknown mechanism falls back safely; a hole in the home stays a defect', () => {
  setLocale('en');
  assert.match(fenceRefusalNotice({ ...BASE, mechanism: 'not-a-fence', stage: 'run', timonHome: true, kept: false }), /Landlock/);
  assert.match(fenceRefusalNotice({ ...BASE, stage: 'run', timonHome: true, kept: false, grantable: false }), /defect of Timon/);
});
