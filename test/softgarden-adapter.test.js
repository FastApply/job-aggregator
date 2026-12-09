'use strict';
/** softgarden: the offline parts, fixtures trimmed from live pages 2026-12-08 (HOST GmbH, STF Gruppe, Halbzeit, Spielstation feed). */
process.env.SOFTGARDEN_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const softgarden = require('../src/adapters/softgarden');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const LIST = fixture('softgarden-list.html');
const LIST_CITIES = fixture('softgarden-list-cities.html');
const EMPTY = fixture('softgarden-empty.html');
const JOB = fixture('softgarden-job.html');
const FEED = JSON.parse(fixture('softgarden-feed.json'));

test('softgarden: the slug is the subdomain, from a bare name, a board or job URL, or the career-page host', () => {
  assert.equal(softgarden.slugOf('STF-Gruppe'), 'stf-gruppe');
  assert.equal(softgarden.slugOf('https://host.softgarden.io/job/59411043/Elektroplaner-m-w-d-?jobDbPVId=271702933&l=de'), 'host');
  assert.equal(softgarden.slugOf('host.softgarden.io/de/vacancies'), 'host');
  assert.equal(softgarden.slugOf('https://spielstation.career.softgarden.de/jobs/56963918/Servicekraft/'), 'spielstation');
  assert.equal(softgarden.careerUrl('host'), 'https://host.softgarden.io/');
  assert.equal(softgarden.feedUrl('spielstation'), 'https://spielstation.career.softgarden.de/jobs/jobs.feed.json');
  assert.throws(() => softgarden.slugOf('https://app.softgarden.io/assets/public'), /HTTP 404/);
  assert.throws(() => softgarden.slugOf('https://karriere.spielstation.de/jobs/'), /HTTP 404/);
  assert.throws(() => softgarden.slugOf('bad slug!'), /HTTP 404/);
});

test('softgarden: a vacancies page gives each posting once with whatever columns the board shows', () => {
  assert.deepEqual(softgarden.parseListPage(LIST), [
    { id: '59411043', title: 'Elektroplaner (m/w/d)', date: '2025-09-15', category: 'Ingenieure und technische Berufe', cities: [] },
    { id: '54799013', title: 'Meister (m/w/d) für das Maurer-, Betonbau-, Zimmermannsgewerk', date: '2025-03-25', category: 'Handwerk, Dienstleistung und Fertigung', cities: [] },
  ]);
  assert.deepEqual(softgarden.listIds(LIST), ['59411043', '54799013']);
  assert.deepEqual(softgarden.parseListPage(LIST_CITIES), [
    { id: '63941723', title: 'Fachplaner Aufzug / Fördertechnik (m/w/d)', date: null, category: null, cities: ['Dülmen'] },
    { id: '48113214', title: 'Initiativbewerbung (m/w/d) bei der STF Austria', date: null, category: null, cities: ['Wien'] },
    { id: '39171492', title: 'Initiativbewerber (m/w/d)', date: null, category: null, cities: ['Deutschland'] },
  ]);
  assert.deepEqual(softgarden.boardMeta(LIST), { companyName: 'HOST GmbH', logoUrl: null });
  assert.equal(softgarden.listDate('05.12.26'), '2026-12-05');
  assert.equal(softgarden.listDate('heute'), null);
});

test('softgarden: unsolicited-application pseudo-postings are recognised by title', () => {
  const kept = softgarden.parseListPage(LIST_CITIES).filter((r) => !softgarden.isUnsolicited(r.title));
  assert.deepEqual(kept.map((r) => r.id), ['63941723']);
  assert.equal(softgarden.isUnsolicited('Initiativbewerbungen für Werkstudenten (m/w/d)'), true);
  assert.equal(softgarden.isUnsolicited('Unsolicited Application'), true);
  assert.equal(softgarden.isUnsolicited('Projektleiter Initiativen (m/w/d)'), false);
});

test('softgarden: an empty board is a board page; an unknown page is not', () => {
  assert.equal(softgarden.isListPage(LIST), true);
  assert.equal(softgarden.isEmptyBoard(EMPTY), true);
  assert.equal(softgarden.isListPage(EMPTY), true);
  assert.deepEqual(softgarden.parseListPage(EMPTY), []);
  assert.equal(softgarden.listIds(EMPTY), null);
  assert.equal(softgarden.isListPage('<html><head><title>Error</title></head><body>Unknown subdomain.</body></html>'), false);
});

test('softgarden: a posting page JSON-LD becomes a job; an unset 0/0 salary is no salary', () => {
  const p = softgarden.parsePosting(JOB);
  const j = softgarden.toJob(softgarden.parseListPage(LIST)[0], 'host', p);
  assert.equal(j.external_id, 'softgarden_59411043');
  assert.equal(j.title, 'Elektroplaner (m/w/d)');
  assert.equal(j.department, 'Ingenieure und technische Berufe');
  assert.equal(j.location, 'Frankfurt am Main, Hessen, Deutschland');
  assert.equal(j.employment_type, 'Full-time');
  assert.deepEqual([j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [null, null, null, null]);
  assert.equal(j.posted_at, '2026-04-30T10:21:30.528+02:00'); // the JSON-LD date wins over the list's
  assert.equal(j.url, 'https://host.softgarden.io/job/59411043');
  assert.match(j.description, /^<p>In Ihrer&nbsp;<strong>Aufgabe:<\/strong><\/p>/);
  assert.equal(j.description.length, 2832);
  assert.deepEqual(j.raw_data, { id: '59411043', slug: 'host', hiring_company: 'HOST GmbH', industry: 'Electrical Engineering' });
  // A real range, and a multi-site row.
  const paid = softgarden.toJob({ id: '1', title: 'x', cities: ['Berlin', 'Hamburg'] }, 'host',
    { baseSalary: { currency: 'EUR', value: { minValue: 3000, maxValue: 3500, unitText: 'MONTH' } }, employmentType: ['PART_TIME', 'OTHER'], jobLocationType: 'TELECOMMUTE' });
  assert.deepEqual([paid.salary_min, paid.salary_max, paid.salary_currency, paid.salary_interval, paid.employment_type, paid.workplace_type, paid.location],
    [3000, 3500, 'EUR', 'month', 'Part-time', 'remote', 'Berlin / Hamburg']);
  // No posting page read: the list row stands on its own.
  const bare = softgarden.toJob(softgarden.parseListPage(LIST_CITIES)[0], 'stf-gruppe', null);
  assert.deepEqual([bare.title, bare.location, bare.description, bare.posted_at], ['Fachplaner Aufzug / Fördertechnik (m/w/d)', 'Dülmen', null, null]);
  assert.equal(softgarden.toJob(softgarden.parseListPage(LIST)[1], 'host', null).posted_at, '2025-03-25');
});

test('softgarden: the career-page feed gives every posting with its text; ids and URLs match the softgarden.io board', () => {
  const items = softgarden.parseFeed(FEED);
  assert.deepEqual(items.map((x) => x.id), ['56963918', '58453528', '11111111']);
  assert.equal(softgarden.isUnsolicited(items[2].posting.title), true);
  const j = softgarden.toJob({ id: items[1].id }, 'spielstation', items[1].posting);
  assert.equal(j.external_id, 'softgarden_58453528');
  assert.equal(j.title, 'Servicekraft (m/w/d) in Teil- oder Vollzeit');
  assert.equal(j.location, 'Edenkoben, Rheinland-Pfalz, Deutschland');
  assert.equal(j.employment_type, null); // the feed says OTHER
  assert.equal(j.url, 'https://spielstation.softgarden.io/job/58453528');
  assert.equal(j.posted_at, '2025-08-06T10:45:32.232+02:00');
  assert.equal(j.description.length, 3779);
  assert.equal(j.raw_data.hiring_company, 'Spielstation');
  assert.equal(softgarden.parseFeed({ success: false, errorMessage: 'No such client for domain host.career.softgarden.de' }), null);
  assert.equal(softgarden.parseFeed(null), null);
});
