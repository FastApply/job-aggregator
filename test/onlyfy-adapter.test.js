// Onlyfy adapter: parsing of saved pages (read 2026-12-15) and the URL rules. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const onlyfy = require('../src/adapters/onlyfy');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');

test('onlyfy: slugOf reads the subdomain of every Onlyfy host and refuses vendor hosts', () => {
  assert.equal(onlyfy.slugOf('ringana'), 'ringana');
  assert.equal(onlyfy.slugOf('https://Jungheinrich.onlyfy.jobs/en/job/w6rv3m9lfg9zbdwui6p9bfpq6t5scph'), 'jungheinrich');
  assert.equal(onlyfy.slugOf('https://ringana.prescreenapp.io/'), 'ringana');
  assert.equal(onlyfy.slugOf('https://ringana.onlyfy.io/job/abc'), 'ringana');
  for (const bad of ['www', 'https://static.onlyfy.jobs/x', 'forbidden', 'prescreen', 'bad slug', '']) {
    assert.throws(() => onlyfy.slugOf(bad), /HTTP 404 \(not found\)/, bad);
  }
  assert.equal(onlyfy.careerUrl('https://ringana.onlyfy.jobs/en'), 'https://ringana.onlyfy.jobs/');
});

test('onlyfy: the career page gives the company, logo, paging and every posting', () => {
  const b = onlyfy.parseList(fixture('onlyfy-board.html'));
  assert.equal(b.company.name, 'Ringana GmbH');
  assert.match(b.company.logo, /^https:\/\/content\.onlyfy\.net\/company\/logo\//);
  assert.deepEqual(b.meta, { total: 7, page: 1, pages: 1 });
  assert.equal(b.rows.length, 7);
  const r = b.rows[0];
  assert.equal(r.id, '2589795');
  assert.equal(r.handle, 's0lz1u54j66d6b4u09wqcrs3wsagqqg');
  assert.equal(r.title, 'Logistics & Warehouse Manager');
  assert.equal(r.city, 'Roanoke');
  assert.equal(r.positionType, 'Full-time employee');
  assert.equal(r.publishedAt, '2026-11-25T18:59:32+01:00');
  assert.equal(r.stopped, false);
  assert.equal(r.custom['Place/s of employment'], 'Roanoke, Virginia, USA');
  assert.equal(r.custom['Working model'], undefined, 'empty custom fields are dropped');
});

test('onlyfy: a later list page read as bare RSC text gives the same shape', () => {
  const p = onlyfy.parseList(fixture('onlyfy-list-page.rsc'));
  assert.equal(p.company.name, 'sea chefs Human Resources Services GmbH');
  assert.deepEqual(p.meta, { total: 137, page: 2, pages: 10 });
  assert.equal(p.rows.length, 15);
  assert.ok(p.rows.every((r) => /^\d+$/.test(r.id) && /^[a-z0-9]+$/.test(r.handle) && r.title));
  assert.equal(onlyfy.parseList('<html><body>nothing here</body></html>'), null);
});

test('onlyfy: the standard job ad keeps the text and drops scripts, comments, contact links and buttons', () => {
  const d = onlyfy.parseShow(fixture('onlyfy-show.html'));
  assert.ok(d);
  const text = d.replace(/<[^>]+>/g, ' ');
  assert.match(text, /Business Development Manager/);
  assert.match(text, /Gehalt/);
  assert.doesNotMatch(d, /<script|<style|<!--|onclick|Zurück zur Jobliste|\/candidate\/job\/print\//);
  assert.doesNotMatch(d, /\b(?:class|style)=/);
});

test('onlyfy: an employer-designed ad is read from <main>, without its hidden copy or social links', () => {
  const d = onlyfy.parseShow(fixture('onlyfy-show-custom.html'));
  assert.ok(d);
  assert.match(d, /Logistics &amp; Warehouse Manager/);
  assert.match(d, /Make a Difference/);
  assert.equal((d.match(/Logistics &amp; Warehouse Manager/g) || []).length, 1, 'the display:none copy is dropped');
  assert.doesNotMatch(d, /instagram\.com|<svg|Apply Now|<img/);
  assert.equal(onlyfy.parseShow('<html><body><div id="jobAdContainer"> </div></body></html>'), null);
});

test('onlyfy: the JSON-LD gives the country, and toJob writes it onto a bare city', () => {
  const ld = onlyfy.parseJsonLd(fixture('onlyfy-job-ld.html'));
  assert.equal(ld['@type'], 'JobPosting');
  const facts = onlyfy.ldFacts(ld);
  assert.deepEqual(facts, { country: 'CH', remote: false, employmentType: 'OTHER', datePosted: '2026-12-11' });
  const row = {
    id: '2590408', handle: 's0pcauomkl4rwuxttk4ej48fhqqdx2r', title: 'Ressortleitung Pflege', city: 'Dussnang',
    positionType: 'Teilzeit / Vollzeit', publishedAt: '2026-12-11T16:40:44+01:00', stopped: false, custom: {},
  };
  const j = onlyfy.toJob(row, 'vitrea-gesundheit', { description: '<p>Text</p>', facts });
  assert.equal(j.external_id, 'onlyfy_2590408');
  assert.equal(j.location, 'Dussnang, Switzerland');
  assert.equal(j.employment_type, null, '"Teilzeit / Vollzeit" says both and OTHER says nothing');
  assert.equal(j.workplace_type, null);
  assert.equal(j.url, 'https://vitrea-gesundheit.onlyfy.jobs/job/s0pcauomkl4rwuxttk4ej48fhqqdx2r');
  assert.equal(j.posted_at, '2026-12-11T16:40:44+01:00');
  assert.equal(j.raw_data.apply_url, 'https://vitrea-gesundheit.onlyfy.jobs/application/apply/s0pcauomkl4rwuxttk4ej48fhqqdx2r');
});

test('onlyfy: position types map to employment types, and TELECOMMUTE marks a remote job', () => {
  const row = (positionType) => ({ id: '1', handle: 'abc', title: 'T', city: 'Hamburg', positionType, publishedAt: null, stopped: false, custom: {} });
  assert.equal(onlyfy.toJob(row('Full-time employee'), 's').employment_type, 'Full-time');
  assert.equal(onlyfy.toJob(row('Teilzeit'), 's').employment_type, 'Part-time');
  assert.equal(onlyfy.toJob(row('Student intern'), 's').employment_type, 'Internship');
  assert.equal(onlyfy.toJob(row('Apprenticeship'), 's').employment_type, null);
  const remote = onlyfy.toJob(row('Apprenticeship'), 's', { facts: { country: 'DE', remote: true, employmentType: 'FULL_TIME' } });
  assert.equal(remote.workplace_type, 'remote');
  assert.equal(remote.employment_type, 'Full-time');
  assert.equal(remote.location, 'Hamburg, Germany');
  assert.equal(onlyfy.toJob(row('Intern'), 's').location, 'Hamburg', 'no country is guessed without one');
});
