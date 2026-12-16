/**
 * The Evaluation tile shows the daemon's figures, one sentence when the
 * daemon cannot answer, when evaluation is off or when nothing was evaluated,
 * and a row's dimensions once it is opened.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import '@/lib/i18n-test-locales';
import { setLocale } from '@/lib/i18n';
import { EvaluationPanel, FeedbackSection, type EvaluationDetailState } from './evaluation-widget';
import { disagreeBody, parseEvaluationDetail, parseEvaluationSummary, type EvaluationFeedback, type EvaluationListItem, type EvaluationSummary } from './evaluation-view';

setLocale('en');

function item(over: Partial<EvaluationListItem> = {}): EvaluationListItem {
  return {
    subjectKind: 'chain',
    subjectId: 'root-1',
    revision: 1,
    role: 'builder',
    title: 'Add the export button',
    agentName: 'builder-1',
    project: 'demo',
    score: 72,
    word: 'medium',
    biggestDeduction: 'rework',
    deductionDetail: { rounds: 2 },
    createdAt: 1,
    ...over,
  };
}

function summary(over: Partial<EvaluationSummary> = {}): EvaluationSummary {
  return {
    enabled: true,
    trial: false,
    windowDays: 7,
    averageScore: 78,
    evaluated: 23,
    withoutRework: { count: 15, of: 23 },
    ciFirstGreen: { count: 9, of: 12 },
    personCorrections: 4,
    agreementRate: 0.82,
    recent: [item()],
    chainIntact: true,
    ...over,
  };
}

function html(props: Parameters<typeof EvaluationPanel>[0]): string {
  return renderToStaticMarkup(React.createElement(EvaluationPanel, props));
}

test('a daemon without the route is one sentence', () => {
  const text = html({ summary: null, failed: true });
  assert.match(text, /Evaluation not available/);
  assert.doesNotMatch(text, /points/);
});

test('switched off and nothing evaluated are one sentence each', () => {
  const off = html({ summary: summary({ enabled: false }), failed: false });
  assert.match(off, /Evaluation is switched off/);
  assert.doesNotMatch(off, /Without rework/);
  const empty = html({ summary: summary({ evaluated: 0, recent: [], averageScore: null }), failed: false });
  assert.match(empty, /Nothing evaluated yet/);
  assert.doesNotMatch(empty, /Without rework: 0/);
});

test('the head, the four lines, the rows and the record footer', () => {
  const text = html({ summary: summary(), failed: false });
  assert.match(text, /Ø 78 points \(7 days\)/);
  assert.match(text, /23 jobs evaluated/);
  assert.match(text, /Without rework: 15 of 23/);
  assert.match(text, /CI green the first time: 9 of 12/);
  assert.match(text, /Corrections from you: 4/);
  assert.match(text, /Evaluator hit rate: 82 %/);
  assert.match(text, /Add the export button/);
  assert.match(text, /72 points · medium/);
  assert.match(text, /Biggest deduction: 2 review rounds/);
  assert.match(text, /Record intact/);
  assert.doesNotMatch(text, />Trial</);
});

test('trial badge, no vote yet, an altered record and only the last five rows', () => {
  const recent = Array.from({ length: 7 }, (_, index) => item({ subjectId: `r${index}`, title: `Job ${index}` }));
  const text = html({ summary: summary({ trial: true, agreementRate: null, chainIntact: false, recent }), failed: false });
  assert.match(text, />Trial</);
  assert.match(text, /Evaluator hit rate: no vote yet/);
  assert.match(text, /Record was altered/);
  assert.match(text, /Job 4/);
  assert.doesNotMatch(text, /Job 5/);
});

test('an open row lists each dimension with points, weight and figures', () => {
  const detail: EvaluationDetailState = {
    status: 'ready',
    detail: {
      item: item(),
      judged: false,
      facts: {},
      dimensions: [
        { key: 'rework', weight: 25, score: 30, lost: 17.5, detail: { rounds: 3 } },
        { key: 'speed', weight: 10, score: 40, lost: 6, detail: { durationMs: 41 * 60_000, medianMs: 18 * 60_000 } },
        { key: 'cost', weight: 5, score: null, lost: 0, detail: {} },
      ],
    },
  };
  const text = html({ summary: summary(), failed: false, openId: 'root-1', detail, onToggle: () => {} });
  assert.match(text, /aria-expanded="true"/);
  assert.match(text, /Measured values only/);
  assert.match(text, /Rework/);
  assert.match(text, /30 points, weight 25/);
  assert.match(text, /Review rounds: 3/);
  assert.match(text, /Whole run: 41 min, usually 18 min/);
  assert.match(text, /Not scorable, weight 5/);
  assert.doesNotMatch(text, /Agree|Disagree/, 'a daemon without votes gets no buttons');
});

test('the General\'s plans have their own list, which opens without a vote; an older daemon sends none', () => {
  const plan = item({
    subjectKind: 'plan', subjectId: 'plan-1', role: 'general', title: 'Reading list', score: 67,
    biggestDeduction: 'context', deductionDetail: { peak: 140_207 },
  });
  const plans = { averageScore: 67, evaluated: 1, recent: [plan] };
  assert.doesNotMatch(html({ summary: summary(), failed: false }), /General/);
  const detail: EvaluationDetailState = {
    status: 'ready',
    detail: {
      item: plan, judged: false, facts: {},
      dimensions: [
        { key: 'steps', weight: 30, score: 100, lost: 0, detail: { stepsTotal: 2, stepsDone: 2, stepsStuck: 0, stepsDropped: 1 } },
        { key: 'planSpeed', weight: 15, score: 65, lost: 5, detail: { msToFirstWorker: 60_000, medianMsToFirstWorker: 60_000, msTotal: 47 * 60_000, medianMsTotal: 18 * 60_000, samplesTotal: 22 } },
        { key: 'context', weight: 15, score: 60, lost: 6, detail: { peak: 140_207 } },
      ],
    },
  };
  const text = html({
    summary: summary({ evaluated: 0, recent: [], plans }), failed: false,
    openId: 'plan-1', detail, onToggle: () => {}, onVote: async () => null,
  });
  assert.match(text, /1 plan evaluated · Ø 67 points/);
  assert.match(text, /Biggest deduction: context up to 140k tokens/);
  assert.match(text, /Packages done: 2 of 2/);
  assert.match(text, /Struck packages \(not counted\): 1/);
  assert.match(text, /Until the first worker: 1 min, usually 1 min/);
  assert.match(text, /Whole run: 47 min, usually 18 min/);
  assert.match(text, /Compared plans: 22/);
  assert.doesNotMatch(text, /Is this score right/);
  assert.ok(parseEvaluationDetail(detail.detail));
  assert.ok(parseEvaluationSummary(summary({ plans })));
  assert.ok(parseEvaluationSummary(summary()));
});

test('the General\'s helper runs have their own list; an older daemon sends none', () => {
  const run = item({
    subjectKind: 'run', subjectId: 'mission-1', role: 'general', title: 'Build a calculator', score: 82,
    biggestDeduction: 'helpers', deductionDetail: { failedHelpers: 1, helperCalls: 4 },
  });
  const runs = { averageScore: 82, evaluated: 1, recent: [run] };
  const detail: EvaluationDetailState = {
    status: 'ready',
    detail: {
      item: run, judged: false, facts: {},
      dimensions: [
        { key: 'helpers', weight: 30, score: 75, lost: 7.5, detail: { helperCalls: 4, failedHelpers: 1 } },
        { key: 'concurrency', weight: 20, score: 80, lost: 4, detail: { minutesIdle: 10, minutesOne: 30, minutesTwo: 5, minutesMany: 5 } },
        { key: 'toolErrors', weight: 15, score: 100, lost: 0, detail: { toolErrors: 0 } },
      ],
    },
  };
  const text = html({
    summary: summary({ evaluated: 0, recent: [], runs }), failed: false,
    openId: 'mission-1', detail, onToggle: () => {}, onVote: async () => null,
  });
  assert.match(text, /1 run evaluated · Ø 82 points/);
  assert.match(text, /Helper calls: 4/);
  assert.match(text, /Failed helpers: 1/);
  assert.match(text, /Minutes with helpers/);
  assert.doesNotMatch(text, /Is this score right/);
  assert.ok(parseEvaluationDetail(detail.detail));
  assert.ok(parseEvaluationSummary(summary({ runs })));
});

test('an unreadable detail is one sentence, a closed row shows none', () => {
  const failedDetail = html({ summary: summary(), failed: false, openId: 'root-1', detail: { status: 'failed' }, onToggle: () => {} });
  assert.match(failedDetail, /This evaluation could not be read/);
  const closed = html({ summary: summary(), failed: false, openId: null, detail: null, onToggle: () => {} });
  assert.match(closed, /aria-expanded="false"/);
  assert.doesNotMatch(closed, /Measured values only/);
});

test('the proxies forward to the daemon evaluation routes', () => {
  const dir = join(process.cwd(), 'src', 'app', 'api', 'ui', 'evaluations');
  assert.match(readFileSync(join(dir, 'summary', 'route.ts'), 'utf8'), /proxyJson\('GET', '\/api\/evaluations\/summary'\)/);
  assert.match(
    readFileSync(join(dir, 'chain', '[id]', 'route.ts'), 'utf8'),
    /proxyJson\('GET', `\/api\/evaluations\/chain\/\$\{encodeURIComponent\(params\.id\)\}`\)/,
  );
});

test('the plan proxy forwards to the daemon\'s plan evaluation', () => {
  const route = join(process.cwd(), 'src', 'app', 'api', 'ui', 'evaluations', 'plan', '[id]', 'route.ts');
  assert.match(readFileSync(route, 'utf8'), /\/api\/evaluations\/plan\/\$\{encodeURIComponent\(params\.id\)\}/);
});

test('the run proxy forwards to the daemon\'s run evaluation', () => {
  const route = join(process.cwd(), 'src', 'app', 'api', 'ui', 'evaluations', 'run', '[id]', 'route.ts');
  assert.match(readFileSync(route, 'utf8'), /\/api\/evaluations\/run\/\$\{encodeURIComponent\(params\.id\)\}/);
});

test('an open row takes a vote only when the daemon knows votes', () => {
  const ready = (feedback?: EvaluationFeedback | null): EvaluationDetailState => ({
    status: 'ready',
    detail: { item: item(), judged: false, facts: {}, dimensions: [], ...(feedback === undefined ? {} : { feedback }) },
  });
  const open = (detail: EvaluationDetailState) =>
    html({ summary: summary(), failed: false, openId: 'root-1', detail, onToggle: () => {}, onVote: async () => null });
  assert.doesNotMatch(open(ready()), /Is this score right/);
  const fresh = open(ready(null));
  assert.match(fresh, /Is this score right\?/);
  assert.match(fresh, />Right</);
  assert.match(fresh, />Not right</);
  assert.doesNotMatch(fresh, /Too slow/, 'the reasons wait for "Not right"');
  const voted = open(ready({ vote: 'disagree', reasonCode: 'too_slow', note: null, remembered: true, at: 1 }));
  assert.match(voted, /Your vote: not right \(Too slow\), kept as a rule/);
});

test('"not right" asks for a reason; nothing can be sent or kept as a rule before one is picked', () => {
  const text = renderToStaticMarkup(React.createElement(FeedbackSection, { feedback: null, onVote: async () => null, defaultOpen: true }));
  for (const reason of ['Wrong result', 'Too expensive', 'Score too low', 'Other']) assert.match(text, new RegExp(`>${reason}<`));
  assert.match(text, /disabled=""[^>]*>Send</);
  assert.match(text, /disabled=""[^>]*>Remember as a rule</);
});

test('the body of a disagreement leaves an empty note out, and remembers nothing without one', () => {
  assert.deepEqual(disagreeBody('other', '  ', true), { vote: 'disagree', reasonCode: 'other' });
  assert.deepEqual(disagreeBody('other', ' Ask first ', true), { vote: 'disagree', reasonCode: 'other', note: 'Ask first', remember: true });
  assert.deepEqual(disagreeBody('other', 'Ask first', false), { vote: 'disagree', reasonCode: 'other', note: 'Ask first' });
});

test('a detail with a vote this app does not know is unreadable, not guessed', () => {
  const body = { item: item(), judged: false, facts: {}, dimensions: [] };
  assert.ok(parseEvaluationDetail({ ...body, feedback: null }));
  assert.equal(parseEvaluationDetail({ ...body, feedback: { vote: 'maybe' } }), null);
});

test('a model judgement shows its reason, its criteria and the calls of the day; an older daemon shows none', () => {
  const detail: EvaluationDetailState = {
    status: 'ready',
    detail: {
      item: item({ biggestDeduction: 'judgement', deductionDetail: { judgement: 'failure' }, score: 59 }),
      judged: true, judgeReason: 'No command output shows the export.', facts: {},
      dimensions: [{ key: 'judgement', weight: 15, score: 0, lost: 41, detail: { judgement: 'failure', criteriaMet: 1, criteriaTotal: 3 } }],
    },
  };
  const judgements = { today: 2, cap: 5, allowed: true };
  const text = html({ summary: summary({ judgements, recent: [detail.detail.item] }), failed: false, openId: 'root-1', detail, onToggle: () => {} });
  assert.match(text, /With model judgement/);
  assert.match(text, /No command output shows the export\./);
  assert.match(text, /Acceptance criteria met: 1 of 3/);
  assert.match(text, /Biggest deduction: not done, says the model/);
  assert.match(text, /Judgements today: 2 of 5/);
  assert.doesNotMatch(html({ summary: summary({ judgements: { ...judgements, allowed: false } }), failed: false }), /Judgements today/);
  assert.doesNotMatch(html({ summary: summary(), failed: false }), /Judgements today/);
});

test('the judgement line says what the model does: judging now, jobs waiting, or off; an older daemon says nothing', () => {
  const base = { today: 2, cap: 5, allowed: true };
  const line = (judgements: NonNullable<EvaluationSummary['judgements']>): string => html({ summary: summary({ judgements }), failed: false });
  assert.match(line({ ...base, running: true, open: 3, model: 'Opus 5.5' }), /Opus 5\.5 is judging now, 3 still open/);
  assert.match(line({ ...base, running: true, open: 3, model: null }), /The model is judging now, 3 still open/);
  assert.match(line({ ...base, running: true, open: 0, model: 'Opus 5.5' }), /Opus 5\.5 is judging the last job/);
  assert.match(line({ ...base, running: false, open: 4 }), /4 jobs are waiting for a judgement/);
  assert.match(line({ ...base, running: false, open: 1 }), /1 job is waiting for a judgement/);
  assert.doesNotMatch(line({ ...base, running: false, open: 0 }), /waiting for a judgement|is judging/);
  assert.doesNotMatch(line(base), /waiting for a judgement|is judging|judgement is off/, 'an older daemon');
  assert.match(line({ ...base, allowed: false, running: false, open: 0 }), /Model judgement is off/);
  assert.ok(parseEvaluationSummary({ ...summary(), judgements: base }), 'the fields are optional');
  assert.ok(parseEvaluationSummary({ ...summary(), judgements: { ...base, running: false, open: 2, model: null } }));
  assert.equal(parseEvaluationSummary({ ...summary(), judgements: { ...base, open: 'many' } }), null);
});

test('the judgement line has its German wording, with the model named or not', () => {
  setLocale('de');
  try {
    const text = html({ summary: summary({ judgements: { today: 1, cap: 5, allowed: true, running: true, open: 2, model: null } }), failed: false });
    assert.match(text, /Das Modell prüft gerade, noch 2 offen/); // french-ok: the German wording under test
    assert.match(html({ summary: summary({ judgements: { today: 1, cap: 5, allowed: true, running: false, open: 3, model: 'Opus' } }), failed: false }), /3 Aufträge warten auf das Urteil/); // french-ok: the German wording under test
    assert.match(html({ summary: summary({ judgements: { today: 1, cap: 5, allowed: false } }), failed: false }), /Modell-Urteil ist aus/);
  } finally {
    setLocale('en');
  }
});

test('no judgement line, no empty list item, when there is nothing to say', () => {
  const text = html({ summary: summary({ judgements: { today: 1, cap: 5, allowed: true, running: false, open: 0, model: 'Opus' } }), failed: false });
  assert.doesNotMatch(text, /<li><\/li>/);
});
