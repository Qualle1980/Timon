// french-ok-file: German job adverts used as test samples (the reader must understand them)
/** The three job sources and the reading of an advert. No network: every answer is written here. */
import '../../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { arbeitsagentur } = await import('./sources/arbeitsagentur.js');
const { himalayas } = await import('./sources/himalayas.js');
const { arbeitnow } = await import('./sources/arbeitnow.js');
const { defaultProfile } = await import('./types.js');
const { duplicateKey, languageOf, plainText, remoteOf, textHas, titleHas } = await import('./text.js');
type Net = import('./sources/http.js').Net;

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
function net(answer: (url: string, init?: RequestInit) => Response, over: Partial<Net> = {}): Net & { urls: string[] } {
  const urls: string[] = [];
  const fake = (async (url: string, init?: RequestInit) => { urls.push(url); return answer(url, init); }) as unknown as typeof fetch;
  return { fetch: fake, pause: async () => undefined, stopped: () => false, now: () => 0, urls, ...over };
}
const profile = (over = {}) => ({ ...defaultProfile(), searchTerms: ['KI Automatisierung', 'n8n'], ...over });

const offer = {
  stellenangebotsTitel: 'KI-Entwickler (m/w/d)', firma: 'Muster GmbH', referenznummer: '123-A/b', homeofficemoeglich: true,
  arbeitszeitVollzeit: true, arbeitszeitTeilzeitVormittag: true, datumErsteVeroeffentlichung: '2026-12-01',
  stellenlokationen: [{ adresse: { ort: 'Musterstadt', land: 'DEUTSCHLAND' } }, { adresse: { ort: 'Musterstadt' } }],
};

test('arbeitsagentur: one request per term, the common shape, the text from the detail call', async () => {
  const n = net((url, init) => {
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers['X-API-Key'], 'jobboerse-jobsuche');
    assert.equal(headers['user-agent'], 'timon-job-search/1.0');
    if (url.includes('/v4/jobdetails/')) return json({ ...offer, stellenangebotsBeschreibung: 'Text\n\nmehr' });
    return json({ maxErgebnisse: 1, ergebnisliste: [offer, { broken: true }] });
  });
  const read = (await arbeitsagentur.search(profile(), n))!;
  assert.equal(n.urls.length, 2);
  assert.match(n.urls[0]!, /\/v6\/jobs\?was=KI\+Automatisierung&size=100&page=1&angebotsart=1&zeitarbeit=false/);
  assert.equal(read.listings.length, 1, 'the same advert of two terms once, a broken one left out');
  const l = read.listings[0]!;
  assert.deepEqual([l.location, l.workTime, l.remoteHint, l.text], ['Musterstadt', 'both', 'some', null]);
  assert.equal(l.url, 'https://www.arbeitsagentur.de/jobsuche/jobdetail/123-A%2Fb');
  assert.equal((await arbeitsagentur.detail!(l, n))!.text, 'Text\nmehr');
  assert.ok(n.urls[2]!.endsWith(encodeURIComponent(Buffer.from('123-A/b').toString('base64'))));
});

test('arbeitsagentur: 404 is a gone advert, another status is an error, another country is no search', async () => {
  const l = (await arbeitsagentur.search(profile(), net(() => json({ maxErgebnisse: 1, ergebnisliste: [offer] }))))!.listings[0]!;
  assert.equal(await arbeitsagentur.detail!(l, net(() => json({}, 404))), null);
  await assert.rejects(async () => arbeitsagentur.detail!(l, net(() => json({}, 403))), /HTTP 403/);
  assert.equal(await arbeitsagentur.gone(l, net(() => json({}, 404))), true);
  assert.equal(await arbeitsagentur.gone(l, net(() => json({}, 500))), false);
  assert.equal(await arbeitsagentur.search(profile({ countries: ['FR'] }), net(() => json({}))), null);
});

test('a source that refuses is asked twice, not for every term; a changed answer is an error, no empty list', async () => {
  const n = net(() => json({}, 403));
  const read = (await himalayas.search(profile({ searchTerms: ['a', 'b', 'c', 'd'] }), n))!;
  assert.deepEqual([n.urls.length, read.failures, read.listings.length], [2, ['HTTP 403', 'HTTP 403'], 0]);
  assert.equal((await arbeitnow.search(profile(), net(() => json({ rows: [] }))))!.failures[0], 'the answer has an unknown shape');
  assert.equal((await arbeitnow.search(profile(), net(() => json({ data: [{ x: 1 }] }))))!.failures[0], 'the adverts have an unknown shape');
  const down = (await arbeitnow.search(profile(), net(() => { throw new TypeError('fetch failed'); })))!;
  assert.equal(down.failures[0], 'not reachable');
});

test('a stopped run asks nothing more', async () => {
  const n = net(() => json({ data: [] }), { stopped: () => true });
  await arbeitnow.search(profile(), n);
  assert.equal(n.urls.length, 0);
});

test('himalayas: the link stays unchanged, seconds become milliseconds, only https is kept', async () => {
  const link = 'https://himalayas.app/companies/x/jobs/y?utm_source=api';
  const job = {
    title: 'AI Engineer', companyName: 'X', locationRestrictions: ['Germany', { name: 'Austria' }], pubDate: 100, expiryDate: 200,
    applicationLink: link, guid: 'g', description: '<p>One</p><p>Two &amp; three</p>', employmentType: 'Full Time',
  };
  const n = net(() => json({ jobs: [job, { ...job, guid: 'h', applicationLink: 'javascript:alert(1)' }] }));
  const read = (await himalayas.search(profile({ searchTerms: ['AI'], countries: ['DE', 'AT'] }), n))!;
  assert.deepEqual(n.urls, ['https://himalayas.app/jobs/api/search?q=AI&country=DE', 'https://himalayas.app/jobs/api/search?q=AI&country=AT']);
  assert.equal(read.listings.length, 1);
  const l = read.listings[0]!;
  assert.deepEqual([l.url, l.postedAt, l.expiresAt, l.countries, l.text, l.remoteHint], [link, 100_000, 200_000, ['Germany', 'Austria'], 'One\nTwo & three', 'all']);
});

test('arbeitnow: markup escaped twice becomes text', async () => {
  const job = {
    slug: 's', title: 'T', company_name: 'C', location: 'Ort', remote: true, created_at: 10, url: 'https://www.arbeitnow.com/x',
    description: '&lt;p&gt;F&amp;uuml;r dich&lt;/p&gt;', job_types: ['Full-time', 'Part-time'],
  };
  const read = (await arbeitnow.search(profile(), net(() => json({ data: [job] }))))!;
  assert.deepEqual([read.listings[0]!.text, read.listings[0]!.workTime], ['Für dich', 'both']);
});

test('how much is remote: only what the text clearly says', () => {
  const cases: Array<[string, string, boolean, string]> = [
    ['Entwickler', 'Du arbeitest 100% remote.', false, 'full'],
    ['Entwickler', '100 % Homeoffice möglich', false, 'full'],
    ['AI Engineer (Remote)', 'Great team.', false, 'full'],
    ['AI Engineer', 'This is a fully remote role.', false, 'full'],
    ['Entwickler', 'Komplett im Homeoffice, deutschlandweit', false, 'full'],
    ['AI Engineer', 'Fully remote. You build hybrid search over documents.', false, 'full'],
    ['Entwickler', '2 Tage Homeoffice pro Woche', false, 'partial'],
    ['Entwickler', 'bis zu 3 Tage pro Woche mobil arbeiten', false, 'partial'],
    ['Engineer', 'You are in the office 2-3 days a week', false, 'partial'],
    ['Entwickler', 'Hybrides Arbeiten', false, 'partial'],
    ['Entwickler (hybrid)', 'Gutes Team', false, 'partial'],
    ['Entwickler', 'bis zu 60 % Homeoffice', false, 'partial'],
    ['Entwickler', 'Homeoffice möglich', false, 'unknown'],
    ['Entwickler', '30 Tage Urlaub und Homeoffice', false, 'unknown'],
    ['Entwickler', '100% remote oder hybrid in Berlin', false, 'unknown'],
    ['Engineer', 'This role is not fully remote.', false, 'unknown'],
    ['Entwickler', 'Keine 100% Remote-Stelle, 2 Tage im Büro', false, 'partial'],
    ['Engineer', 'Great team.', true, 'full'],
    ['Engineer', 'Hybrid, 3 days on-site.', true, 'unknown'],
    ['Engineer', 'Great team.', false, 'unknown'],
  ];
  for (const [title, text, all, expected] of cases) assert.equal(remoteOf(title, text, all), expected, `${title}: ${text}`);
});

test('terms, language, plain text and the key of a duplicate', () => {
  assert.ok(titleHas('Entwickler für KI-Agenten (m/w/d)', 'KI-Agenten'));
  assert.ok(titleHas('Senior Engineer, AI Platform', 'AI Engineer'));
  assert.ok(!titleHas('Maintenance Engineer', 'AI Engineer'), '"ai" is a word, not a part of one');
  assert.ok(textHas('Du baust Agentic Workflows mit n8n.', 'n8n'));
  assert.ok(!textHas('AI in one place, an engineer in another', 'AI Engineer'));
  assert.equal(languageOf('Wir suchen dich für die Arbeit mit der KI und das Team, und du bist bei uns.'), 'de');
  assert.equal(languageOf('We are looking for you to join our team and work with the best of the best.'), 'en');
  assert.equal(languageOf('KI'), null);
  assert.equal(plainText('<style>x{}</style>a<br>b<script>alert(1)</script>'), 'a\nb');
  assert.equal(duplicateKey('Muster GmbH & Co. KG', 'KI-Entwickler (m/w/d)'), duplicateKey('Muster', 'KI Entwickler (all genders)'));
  assert.notEqual(duplicateKey('Muster', 'KI-Entwickler'), duplicateKey('Muster', 'Senior KI-Entwickler'));
});
