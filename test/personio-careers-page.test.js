'use strict';
process.env.PERSONIO_PAGE_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert');
const personio = require('../src/adapters/personio');

// A careers page as Personio serves it: the job list inside the Next.js flight payload.
function careersPage(jobs) {
  const payload = `4:["$","$L10",null,{"company":{"name":"Acme GmbH"},"jobs":${JSON.stringify(jobs)},"offices":[{"id":7,"name":"Berlin"}]}]\n`;
  return `<html><head><title>Jobs at Acme</title></head><body><ul></ul>`
    + `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script></body></html>`;
}
const JOBS = [
  { id: '111', name: 'Backend Engineer (m/w/d)', main_office: 'Berlin', schedule: 'Vollzeit', employment_type: 'Festanstellung', department: 'Tech', subcompany: 'Acme GmbH', created_at: '2026-12-01T09:00:00Z', published_at: '2026-12-02T09:00:00Z', offices: [{ id: 7, name: 'Berlin' }] },
  { id: '222', name: 'Office "Manager"', schedule: 'Teilzeit', created_at: '2026-11-20T09:00:00Z', offices: [{ id: 8, name: 'München' }] },
];
const JOB_PAGE = '<div class="page_jobDescription detail-content-block"><div class="jb-description-item">'
  + '<h2 class="page_title detail-block-title">Deine Aufgaben</h2><div class="rich-text-content detail-block-description"><ul><li>Build <div>things</div></li></ul></div>'
  + '</div><div class="jb-description-item"><h2 class="detail-block-title">Dein Profil</h2><div class="detail-block-description"><p>Node.js</p></div></div></div>';

function mockFetch(routes) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    for (const [re, r] of routes) {
      if (re.test(url)) {
        const { status = 200, body = '', finalUrl = url } = typeof r === 'function' ? r(url) : r;
        return { ok: status >= 200 && status < 300, status, url: finalUrl, text: async () => body };
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  fn.calls = calls;
  return fn;
}

async function withFetch(fake, fn) {
  const real = global.fetch;
  global.fetch = fake;
  try { return await fn(); } finally { global.fetch = real; }
}

test('the careers page payload gives each listed posting', () => {
  const jobs = personio.parseCareersPage(careersPage(JOBS));
  assert.deepStrictEqual(jobs.map((j) => j.id), ['111', '222']);
  assert.strictEqual(jobs[1].name, 'Office "Manager"');
});

test('a careers page with no openings is an empty list, a page with no list is unreadable', () => {
  assert.deepStrictEqual(personio.parseCareersPage(careersPage([])), []);
  assert.strictEqual(personio.parseCareersPage('<html><title>Login</title></html>'), null);
});

test('without a payload list the rendered job links still name each posting', () => {
  const html = '<a class="page_job__x job-box" href="/job/333?language=en"><div><h3 class="jb-title">Data &amp; AI Lead</h3></div></a>';
  assert.deepStrictEqual(personio.parseCareersPage(html), [{ id: '333', name: 'Data & AI Lead' }]);
});

test('a job page gives its sections as the feed does', () => {
  assert.strictEqual(personio.parseJobPage(JOB_PAGE),
    '<h3>Deine Aufgaben</h3><ul><li>Build <div>things</div></li></ul>\n<h3>Dein Profil</h3><p>Node.js</p>');
  assert.strictEqual(personio.parseJobPage('<html></html>'), null);
});

test('a page posting keeps the feed\'s id, url and fields', () => {
  const j = personio.pageJob('acme', JOBS[0]);
  assert.strictEqual(j.external_id, 'personio_111');
  assert.strictEqual(j.url, 'https://acme.jobs.personio.de/job/111?language=en');
  assert.strictEqual(j.location, 'Berlin');
  assert.strictEqual(j.employment_type, 'Vollzeit');
  assert.strictEqual(j.posted_at, '2026-12-02T09:00:00Z');
  assert.strictEqual(personio.pageJob('acme', JOBS[1]).location, 'München');
});

test('feed off: the jobs come from the careers page, with text only for postings not yet held with it', async () => {
  const fake = mockFetch([
    [/\/xml$/, { status: 404 }],
    [/\/job\/\d+/, { body: JOB_PAGE }],
    [/jobs\.personio\.com\/\?language=en$/, { body: careersPage(JOBS) }],
  ]);
  const r = await withFetch(fake, () => personio.fetchJobs('acme', { describedIds: new Set(['personio_222']) }));
  assert.strictEqual(r.jobs.length, 2);
  assert.strictEqual(r.meta.companyName, 'Acme GmbH');
  assert.match(r.jobs[0].description, /Deine Aufgaben/);
  assert.strictEqual(r.jobs[1].description, null);
  assert.deepStrictEqual(fake.calls.filter((u) => /\/job\//.test(u)), ['https://acme.jobs.personio.de/job/111?language=en']);
});

test('feed on: the careers page is never read', async () => {
  const xml = '<workzag-jobs><position><id>9</id><name>Dev</name><office>Köln</office><createdAt>2026-12-01</createdAt></position></workzag-jobs>';
  const fake = mockFetch([[/\/xml$/, { body: xml }]]);
  const r = await withFetch(fake, () => personio.fetchJobs('acme', {}));
  assert.deepStrictEqual(r.jobs.map((j) => [j.external_id, j.location]), [['personio_9', 'Köln']]);
  assert.strictEqual(fake.calls.length, 1);
});

test('feed and page both gone, or the page sends you off Personio: still a missing board', async () => {
  const gone = mockFetch([[/\/xml$/, { status: 404 }], [/personio\.com/, { status: 404 }]]);
  await assert.rejects(withFetch(gone, () => personio.fetchJobs('acme', {})), /^Error: Personio HTTP 404$/);
  const away = mockFetch([[/\/xml$/, { status: 404 }], [/personio\.com/, { finalUrl: 'https://acme.example/' }]]);
  await assert.rejects(withFetch(away, () => personio.fetchJobs('acme', {})), /^Error: Personio HTTP 404$/);
});

test('a throttled careers page is a retry, and a throttled job page leaves the rest for later', async () => {
  const slow = mockFetch([[/\/xml$/, { status: 404 }], [/personio\.com/, { status: 429 }]]);
  await assert.rejects(withFetch(slow, () => personio.fetchJobs('acme', {})), /429 \(retry\)/);
  const jobPage429 = mockFetch([
    [/\/xml$/, { status: 404 }],
    [/\/job\/\d+/, { status: 429 }],
    [/jobs\.personio\.com\/\?language=en$/, { body: careersPage(JOBS) }],
  ]);
  const r = await withFetch(jobPage429, () => personio.fetchJobs('acme', {}));
  assert.deepStrictEqual(r.jobs.map((j) => j.description), [null, null]);
  assert.strictEqual(jobPage429.calls.filter((u) => /\/job\//.test(u)).length, 1);
});
