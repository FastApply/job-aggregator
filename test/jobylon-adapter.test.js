'use strict';
/** Jobylon adapter against real pages saved 2026-10-05: Epassi Deutschland's widget, an Epassi job. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const jobylon = require('../src/adapters/jobylon');
const { countriesFromLocation } = require('../src/utils/location-countries');
const fx = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');

test('jobylon: the widget lists every job with title, town, function and link', () => {
  const jobs = jobylon.parseList(fx('jobylon-widget.html'));
  assert.equal(jobs.length, 7);
  const j = jobs.find((x) => x.id === '299344');
  assert.match(j.title, /^Sales Manager \(f\/m\/d\)/);
  assert.equal(j.town, 'Bremen');
  assert.equal(j.department, 'Verkauf');
  assert.match(j.url, /^https:\/\/emp\.jobylon\.com\/jobs\/299344-/);
});

test('jobylon: the job page gives the full description, date and a location with its country', () => {
  const d = jobylon.parseDetail(fx('jobylon-job.html'));
  assert.ok(d.description.length > 3000);
  assert.equal(d.posted_at, '2026-09-17T10:18:30+00:00');
  assert.equal(d.location, 'Milan, Metropolitan City of Milan, Italy');
  assert.deepEqual(countriesFromLocation(d.location), ['it']);
  assert.equal(d.company, 'Epassi');
});

test('job pages without JSON-LD keep their text: the Job Description section through Skills & Requirements', () => {
  const { parseDetail, sectionDescription } = require('../src/adapters/jobylon');
  const page = (ld) => `<html><head>${ld || ''}</head><body>
    <div class="canvas-description"><div class="container pal"><div class="row"><div class="span10 offset1">
      <h2><span class="placeholder hidden">Job Description</span></h2>
      <p>As Account Manager you will grow our customer network across the Swedish market.</p>
    </div></div></div></div>
    <div class="canvas-skills"><div class="container pal"><div class="row"><div class="span10 offset1">
      <h2>Skills &amp; Requirements</h2><ul><li>Swedish, native</li><li>Driving licence</li></ul>
    </div></div></div></div>
    <div class="canvas-company"><h2>About Julbo</h2><p>Company boilerplate.</p></div>
  </body></html>`;
  const section = sectionDescription(page());
  assert.match(section, /grow our customer network/);
  assert.match(section, /Driving licence/, 'requirements are part of the ad');
  assert.doesNotMatch(section, /boilerplate|<\/?div/, 'stops at the company section; no layout divs');

  assert.equal(parseDetail(page()).description, section, 'no JSON-LD: the section');
  const ldNoText = '<script type="application/ld+json">{"@type":"JobPosting","datePosted":"2026-12-01","jobLocation":[]}</script>';
  assert.deepEqual([parseDetail(page(ldNoText)).description, parseDetail(page(ldNoText)).posted_at], [section, '2026-12-01'], 'JSON-LD without text: section fills it');
  const ldText = '<script type="application/ld+json">{"@type":"JobPosting","description":"<p>From JSON-LD</p>"}</script>';
  assert.equal(parseDetail(page(ldText)).description, '<p>From JSON-LD</p>', 'JSON-LD text wins');
  assert.equal(parseDetail('<html><body>Jobylon</body></html>'), null);
});
