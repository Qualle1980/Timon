/** The state of Timon in the reader's words: the sign's answer, the list, the briefing lines. */
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HealthList } from '@/components/cockpit/board-health';
import { loadLocale, setLocale } from '@/lib/i18n';
import '@/lib/locale-server';
import { sectionCountText } from './briefing';
import { sectionLabel, sectionLines } from './briefing-lines';
import { briefingSpokenSummary } from './briefing-spoken';
import { healthReportOf, healthText, sortedChecks, type HealthCheck } from './health';

before(() => loadLocale('de'));

const check = (id: string, status: HealthCheck['status'], over: Partial<HealthCheck> = {}): HealthCheck => ({ id, status, text: `${id} in English`, ...over });
const disk = check('disk', 'red', {
  message: { code: 'health_disk_critical', params: { gb: 4.6 } },
  action: { text: 'Free some space.', message: { code: 'health_disk_do', params: {} } },
});

test('only a whole report is one; a check with an unknown colour is left out, not shown as fine', () => {
  assert.equal(healthReportOf({ report: null }), null);
  assert.equal(healthReportOf(null), null);
  assert.equal(healthReportOf({ report: { at: 1, worst: 'blue', checks: [] } }), null);
  assert.deepEqual(healthReportOf({ report: { at: 1, worst: 'red', checks: [disk, { id: 'x', status: 'blue', text: 'x' }, null] } })!.checks, [disk]);
});

test('sentences in German, with the number written the German way and the evening steps by name', () => {
  setLocale('de');
  try {
    assert.match(healthText(disk), /nur noch 4,6 GB frei/);
    const steps = healthText({ text: 'x', message: { code: 'health_workday_failed', params: { steps: 'news, backup-check, later-step' } } });
    assert.ok(!steps.includes('news') && !steps.includes('backup-check') && steps.includes('later-step'), steps);
    assert.equal(healthText({ text: 'from a newer daemon', message: { code: 'health_not_known_here', params: {} } }), 'from a newer daemon');
  } finally { setLocale('en'); }
});

test('the list shows the worst first, names each colour in words and says what to do', () => {
  setLocale('en');
  const checks = [check('stall', 'green'), check('memory', 'unknown'), disk, check('dot', 'off'), check('backup', 'yellow')];
  assert.deepEqual(sortedChecks(checks).map((c) => c.id), ['disk', 'backup', 'memory', 'stall', 'dot']);
  const html = renderToStaticMarkup(React.createElement(HealthList, { report: { at: 0, worst: 'red', checks } }));
  assert.match(html, /Disk space/);
  assert.match(html, /Free some space: empty the recycle bin/);
  assert.match(html, /aria-label="Needs a look now"/);
  assert.match(html, /data-board-health-check="memory" data-status="unknown"/);
});

test('the briefing: one line when all is well, no figure beside the title, details when something is wrong', () => {
  setLocale('de');
  try {
    const fine = { key: 'health', ok: true, count: 0, items: ['x'], structuredItems: [{ type: 'health_summary' as const, worst: 'green', measured: 8, wrong: 0, unknown: 0 }] };
    assert.equal(sectionLabel('health'), 'Zustand');
    assert.equal(sectionLines(fine).length, 1);
    assert.match(sectionLines(fine)[0]!.text, /^Alles in Ordnung \(8 Pr.fungen\)$/);
    assert.equal(sectionCountText(fine, '-'), '');
    assert.equal(sectionCountText({ ...fine, ok: false }, '-'), '-');
    assert.equal(sectionCountText({ key: 'news', ok: true, count: 0 }, '-'), '0');
    const wrong = {
      ...fine, count: 1,
      structuredItems: [
        { type: 'health_summary' as const, worst: 'red', measured: 8, wrong: 1, unknown: 0 },
        { type: 'health_check' as const, id: 'disk', status: 'red', text: disk.text, message: disk.message, action: disk.action, important: true },
      ],
    };
    const lines = sectionLines(wrong);
    assert.match(lines[0]!.text, /^1 Pr.fung ist auff.llig$/);
    assert.match(lines[1]!.text, /4,6 GB frei.*Schaffe Platz/);
    assert.equal(lines[1]!.important, true);
    assert.match(briefingSpokenSummary([wrong], []), /Eine Pr.fung ist auff.llig/);
    assert.doesNotMatch(briefingSpokenSummary([fine], []), /auff.llig/);
  } finally { setLocale('en'); }
});
