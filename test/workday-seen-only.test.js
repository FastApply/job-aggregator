'use strict';
/**
 * Workday crawls read a posting's detail page only when its text is not stored yet
 * (src/adapters/workday.js, opts.describedIds). Every crawl used to fetch one detail per posting,
 * ~700k requests per pass over ~6,400 boards, and Workday's per-tenant throttling turned that into
 * 429s and crawler timeouts: 1.85M Workday jobs went unseen for ~19 days (2026-12-04).
 *
 * A known posting comes back presence-only ({ external_id, seenOnly: true }); syncForCompany marks
 * it seen with one batched UPDATE instead of upserting it. Its external_id must be exactly the one
 * a full read would give, or the stored row would never be refreshed and the absence counter would
 * retire a live job.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

delete process.env.DATABASE_URL; // nothing here may reach a real database
const wd = require('../src/adapters/workday');

const CAREER_URL = 'https://acme.wd1.myworkdayjobs.com/en-US/Ext';

// One posting per jobIdOf case.
const POSTINGS = [
  { title: 'Analyst', bulletFields: ['R2000727'], externalPath: '/job/London/Analyst_R2000727' }, // req-id bullet
  { title: 'Physician Assistant', bulletFields: ['Day Shift (United States of America)'], // non-id bullet
    externalPath: '/job/Woodbury-MN/Physician-Assistant_JR101829' },
  { title: 'Nurse', bulletFields: [], externalPath: '/job/X/Nurse_R9' }, // no bullet: path suffix
  { title: 'Driver', externalPath: '/job/X/Driver_JR-5' }, // no bulletFields at all: path suffix
  { title: 'Clerk', bulletFields: ['Full-time'], externalPath: '/job/X/Clerk' }, // nothing: the whole path
];
const EXPECTED_IDS = ['workday_R2000727', 'workday_JR101829', 'workday_R9', 'workday_JR-5', 'workday_/job/X/Clerk'];

// fetch stub for one single-site tenant: the listing (one page), no department facets, and a
// detail for each posting. Records every detail request.
function stubWorkday(t, postings = POSTINGS, { facets = [] } = {}) {
  const details = [];
  const lists = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/jobs') && opts && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      lists.push(body);
      if (body.appliedFacets && Object.keys(body.appliedFacets).length) {
        return new Response(JSON.stringify({ jobPostings: postings.slice(0, 1) }));
      }
      const page = body.offset === 0 ? postings : [];
      return new Response(JSON.stringify({ total: postings.length, facets, jobPostings: page }));
    }
    details.push(u);
    const p = postings.find((x) => u.endsWith(x.externalPath));
    return new Response(JSON.stringify({
      hiringOrganization: { name: 'Acme Corp' },
      jobPostingInfo: {
        jobDescription: `<p>${p ? p.title : '?'} at Acme</p>`,
        location: 'London', timeType: 'Full time', startDate: '2026-11-30', remoteType: 'Hybrid',
        externalUrl: `https://acme.wd1.myworkdayjobs.com/en-US/Ext${p ? p.externalPath : ''}`,
      },
    }));
  });
  return { details, lists };
}

test('the adapter asks the crawler for the stored state', () => {
  assert.equal(wd.wantsStoredState, true);
});

test('external_id is the same whether the detail is fetched or not, for every jobIdOf case', async (t) => {
  let s = stubWorkday(t);
  const full = await wd.fetchJobs('acme', { careerUrl: CAREER_URL });
  assert.equal(s.details.length, POSTINGS.length);
  assert.deepEqual(full.jobs.map((j) => j.external_id), EXPECTED_IDS);
  assert.ok(full.jobs.every((j) => !j.seenOnly && j.description), 'all read in full');

  t.mock.restoreAll();
  s = stubWorkday(t);
  const seen = await wd.fetchJobs('acme', { careerUrl: CAREER_URL, describedIds: new Set(EXPECTED_IDS) });
  assert.equal(s.details.length, 0, 'no detail request for a stored posting');
  assert.deepEqual(seen.jobs.map((j) => j.external_id), EXPECTED_IDS);
  for (const j of seen.jobs) assert.deepEqual(j, { external_id: j.external_id, seenOnly: true });

  // And the id is the one built from list data alone.
  assert.deepEqual(POSTINGS.map(wd.externalIdOf), EXPECTED_IDS);
});

test('only postings not stored with text get a detail request; the rest are seen-only, in listing order', async (t) => {
  const s = stubWorkday(t);
  const stored = ['workday_R2000727', 'workday_R9', 'workday_/job/X/Clerk'];
  const r = await wd.fetchJobs('acme', { careerUrl: CAREER_URL, describedIds: stored }); // an array works too
  assert.deepEqual(s.details.map((u) => u.replace(/^.*\/Ext/, '')),
    ['/job/Woodbury-MN/Physician-Assistant_JR101829', '/job/X/Driver_JR-5']);
  assert.deepEqual(r.jobs.map((j) => [j.external_id, !!j.seenOnly]), [
    ['workday_R2000727', true], ['workday_JR101829', false], ['workday_R9', true],
    ['workday_JR-5', false], ['workday_/job/X/Clerk', true],
  ]);
  const pa = r.jobs[1];
  assert.equal(pa.title, 'Physician Assistant');
  assert.equal(pa.description, '<p>Physician Assistant at Acme</p>');
  assert.equal(pa.employment_type, 'Full time');
  assert.equal(pa.workplace_type, 'hybrid');
  assert.equal(pa.posted_at, '2026-11-30');
  assert.deepEqual(pa.raw_data, POSTINGS[1]);
  assert.equal(r.meta.companyName, 'Acme Corp');
  assert.equal(r.meta.capped, false);
});

test('with no stored set (or an empty one) every posting is read in full, as before', async (t) => {
  for (const opts of [{}, { describedIds: new Set() }, { describedIds: [] }]) {
    t.mock.restoreAll();
    const s = stubWorkday(t);
    const r = await wd.fetchJobs('acme', { careerUrl: CAREER_URL, ...opts });
    assert.equal(s.details.length, POSTINGS.length);
    assert.equal(r.jobs.length, POSTINGS.length);
    for (const [i, j] of r.jobs.entries()) {
      assert.equal(j.seenOnly, undefined);
      assert.equal(j.external_id, EXPECTED_IDS[i]);
      assert.equal(j.title, POSTINGS[i].title);
      assert.equal(j.location, 'London');
      assert.equal(j.url, `https://acme.wd1.myworkdayjobs.com/en-US/Ext${POSTINGS[i].externalPath}`);
    }
  }
});

test('department facets are still walked when every posting is known', async (t) => {
  const facets = [{ facetParameter: 'jobFamilyGroup', values: [{ id: 'f1', descriptor: 'Finance', count: 1 }] }];
  const s = stubWorkday(t, POSTINGS, { facets });
  const r = await wd.fetchJobs('acme', { careerUrl: CAREER_URL, describedIds: new Set(EXPECTED_IDS) });
  assert.ok(s.lists.some((b) => b.appliedFacets.jobFamilyGroup), 'facet page requested');
  assert.equal(s.details.length, 0);
  assert.equal(r.jobs.length, POSTINGS.length);
});

test('multi-site tenants: seen-only and full records merge by external_id across sites', async (t) => {
  // awg runs two sites (AW, PS) in workday-sites.js; R1 is listed on both.
  const bySite = {
    AW: [{ title: 'A', bulletFields: ['R1'], externalPath: '/job/a/A_R1' }, { title: 'B', bulletFields: ['R2'], externalPath: '/job/b/B_R2' }],
    PS: [{ title: 'A', bulletFields: ['R1'], externalPath: '/job/a/A_R1' }, { title: 'C', bulletFields: ['R3'], externalPath: '/job/c/C_R3' }],
  };
  const details = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const u = String(url);
    const site = /\/wday\/cxs\/awg\/([^/]+)\//.exec(u)[1];
    if (u.endsWith('/jobs') && opts && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      const page = body.offset === 0 ? bySite[site] : [];
      return new Response(JSON.stringify({ total: bySite[site].length, facets: [], jobPostings: page }));
    }
    details.push(u);
    return new Response(JSON.stringify({ jobPostingInfo: { jobDescription: 'x' } }));
  });
  const r = await wd.fetchJobs('awg', { describedIds: new Set(['workday_R1']) });
  assert.equal(details.length, 2, 'R2 and R3 only');
  assert.deepEqual(r.jobs.map((j) => [j.external_id, !!j.seenOnly]),
    [['workday_R1', true], ['workday_R2', false], ['workday_R3', false]]);
  assert.equal(r.meta.capped, false);
});

// ---- syncForCompany, against a fake connection.

function loadJobsRepo({ isPostgres, table }) {
  const calls = [];
  const exec = async (sql, params = []) => {
    calls.push({ sql, params });
    if (/^\s*SELECT id, external_id(, removed_at)?(,\s*CASE WHEN description[\s\S]*?)?\s+FROM jobs/.test(sql)) {
      return { rows: [...table.entries()].map(([external_id, id]) => ({ id, external_id })) };
    }
    if (/UPDATE jobs SET last_seen_at/.test(sql)) {
      const ids = isPostgres ? params[1] : params.slice(1);
      return { rows: [], rowCount: ids.filter((x) => table.has(x)).length };
    }
    return { rows: [], rowCount: 0 };
  };
  const conn = path.resolve(__dirname, '../src/db/connection.js');
  const repo = path.resolve(__dirname, '../src/db/repositories/jobs.js');
  const saved = [conn, repo].map((k) => require.cache[k]);
  require.cache[conn] = { id: conn, filename: conn, loaded: true, exports: {
    isPostgres, query: exec, transaction: async (fn) => fn({ query: exec }),
  } };
  delete require.cache[repo];
  const jobsRepo = require(repo);
  const restore = () => [conn, repo].forEach((k, i) => { if (saved[i]) require.cache[k] = saved[i]; else delete require.cache[k]; });
  return { jobsRepo, calls, restore };
}

const COMPANY = { ats_slug: 'acme', career_url: CAREER_URL };
const full = (id, title = 'Engineer') => ({
  external_id: id, title, location: 'London', description: '<p>x</p>',
  url: `https://acme.wd1.myworkdayjobs.com/en-US/Ext/job/${id}`, raw_data: { id },
});

test('syncForCompany: seen-only ids get the touch UPDATE, only full rows are upserted, absence counts both as present', async () => {
  const table = new Map([['workday_R1', 11], ['workday_R2', 12], ['workday_OLD', 13]]);
  const { jobsRepo, calls, restore } = loadJobsRepo({ isPostgres: true, table });
  try {
    const r = await jobsRepo.syncForCompany(7, 'workday', [
      { external_id: 'workday_R1', seenOnly: true },
      { external_id: 'workday_R2', seenOnly: true },
      { external_id: 'workday_GONE', seenOnly: true }, // deleted since the stored set was read
      full('workday_NEW'),
    ], { company: COMPANY });

    const inserts = calls.filter((c) => /INSERT INTO jobs/.test(c.sql));
    assert.equal(inserts.length, 1);
    assert.equal(inserts[0].params[0], 'workday_NEW');
    assert.equal(inserts[0].params.length, 24, 'one row in the upsert: the full one');
    for (const id of ['workday_R1', 'workday_R2', 'workday_GONE']) {
      assert.ok(!inserts[0].params.includes(id), `${id} is not upserted`);
    }

    const touch = calls.filter((c) => /UPDATE jobs SET last_seen_at/.test(c.sql));
    assert.equal(touch.length, 1, 'one batched UPDATE');
    assert.match(touch[0].sql, /SET last_seen_at = datetime\('now'\), absent_syncs = 0, removed_at = NULL\s+WHERE company_id = \? AND external_id = ANY\(\?::text\[\]\)/);
    assert.doesNotMatch(touch[0].sql, /raw_data|is_remote|role_category|description|title/);
    assert.deepEqual(touch[0].params, [7, ['workday_R1', 'workday_R2', 'workday_GONE']]);

    const absence = calls.find((c) => /absent_syncs = absent_syncs \+ 1/.test(c.sql));
    assert.ok(absence, 'the sync counts');
    assert.deepEqual(new Set(absence.params[1]),
      new Set(['workday_R1', 'workday_R2', 'workday_GONE', 'workday_NEW']), 'seen-only ids are present');
    assert.ok(calls.indexOf(touch[0]) < calls.indexOf(absence), 'touched before absence is counted');

    assert.deepEqual({ added: r.added, updated: r.updated, seen: r.seen }, { added: 1, updated: 0, seen: 2 });
  } finally { restore(); }
});

test('syncForCompany: an all-seen-only sync upserts nothing and still counts absence', async () => {
  const table = new Map([['workday_R1', 11], ['workday_OLD', 13]]);
  const { jobsRepo, calls, restore } = loadJobsRepo({ isPostgres: true, table });
  try {
    const r = await jobsRepo.syncForCompany(7, 'workday', [{ external_id: 'workday_R1', seenOnly: true }], { company: COMPANY });
    assert.equal(calls.filter((c) => /INSERT INTO jobs/.test(c.sql)).length, 0);
    assert.equal(calls.filter((c) => /UPDATE jobs SET last_seen_at/.test(c.sql)).length, 1);
    const absence = calls.find((c) => /absent_syncs = absent_syncs \+ 1/.test(c.sql));
    assert.deepEqual(absence.params, [7, ['workday_R1']], 'workday_OLD alone is counted absent');
    assert.equal(r.seen, 1);
  } finally { restore(); }
});

test('syncForCompany: a partial seen-only sync touches but does not count absence', async () => {
  const { jobsRepo, calls, restore } = loadJobsRepo({ isPostgres: true, table: new Map([['workday_R1', 11]]) });
  try {
    await jobsRepo.syncForCompany(7, 'workday', [{ external_id: 'workday_R1', seenOnly: true }], { company: COMPANY, partial: true });
    assert.equal(calls.filter((c) => /UPDATE jobs SET last_seen_at/.test(c.sql)).length, 1);
    assert.ok(!calls.some((c) => /absent_syncs = absent_syncs \+ 1/.test(c.sql)));
  } finally { restore(); }
});

test('syncForCompany: a full row beats a seen-only record for the same id', async () => {
  const { jobsRepo, calls, restore } = loadJobsRepo({ isPostgres: true, table: new Map([['workday_R1', 11]]) });
  try {
    const r = await jobsRepo.syncForCompany(7, 'workday', [
      { external_id: 'workday_R1', seenOnly: true }, full('workday_R1'),
    ], { company: COMPANY });
    assert.equal(calls.filter((c) => /INSERT INTO jobs/.test(c.sql)).length, 1);
    assert.equal(calls.filter((c) => /UPDATE jobs SET last_seen_at/.test(c.sql)).length, 0);
    assert.deepEqual({ updated: r.updated, seen: r.seen }, { updated: 1, seen: 0 });
  } finally { restore(); }
});

test('syncForCompany: with no seen-only record the statements are as before', async () => {
  const { jobsRepo, calls, restore } = loadJobsRepo({ isPostgres: true, table: new Map() });
  try {
    await jobsRepo.syncForCompany(7, 'workday', [full('workday_A'), full('workday_B')], { company: COMPANY });
    assert.ok(!calls.some((c) => /UPDATE jobs SET last_seen_at/.test(c.sql)));
    assert.equal(calls.find((c) => /INSERT INTO jobs/.test(c.sql)).params.length, 48); // 2 rows x 24 params
  } finally { restore(); }
});

test('syncForCompany on SQLite: the touch is an IN list, chunked', async () => {
  const ids = Array.from({ length: 1201 }, (_, i) => `workday_R${i}`);
  const table = new Map(ids.slice(0, 1000).map((id, i) => [id, i + 1]));
  const { jobsRepo, calls, restore } = loadJobsRepo({ isPostgres: false, table });
  try {
    const r = await jobsRepo.syncForCompany(7, 'workday', ids.map((external_id) => ({ external_id, seenOnly: true })), { company: COMPANY });
    const touch = calls.filter((c) => /UPDATE jobs SET last_seen_at/.test(c.sql));
    assert.equal(touch.length, 3);
    assert.match(touch[0].sql, /SET last_seen_at = datetime\('now'\), absent_syncs = 0, removed_at = NULL\s+WHERE company_id = \? AND external_id IN \(\?(, \?){499}\)/);
    assert.deepEqual(touch.flatMap((c) => c.params.slice(1)), ids);
    assert.ok(touch.every((c) => c.params[0] === 7));
    assert.equal(calls.filter((c) => /INSERT INTO jobs/.test(c.sql)).length, 0);
    assert.equal(r.seen, 1000);
  } finally { restore(); }
});

// ---- the crawler passes the stored set to Workday and reports fetched vs seen-only.

test('crawlCompany passes Workday the stored set and leaves seen-only records unenriched', async () => {
  const { crawlCompany } = require('../scripts/crawl-companies-local');
  const queries = [];
  let gotOpts = null;
  let synced = null;
  const adapter = {
    wantsStoredState: wd.wantsStoredState,
    fetchJobs: async (slug, opts) => {
      gotOpts = opts;
      return { jobs: [{ external_id: 'workday_R1', seenOnly: true }, full('workday_NEW', 'Remote Software Engineer')], meta: { capped: false } };
    },
  };
  const deps = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      return /^SELECT external_id FROM jobs/.test(sql) ? { rows: [{ external_id: 'workday_R1' }] } : { rows: [] };
    },
    getAdapter: () => adapter,
    jobsRepo: { syncForCompany: async (id, ats, jobs) => { synced = jobs; return { added: 1 }; } },
  };
  const r = await crawlCompany({ id: 9, ats: 'workday', ats_slug: 'acme', career_url: CAREER_URL, error_message: null }, deps);
  assert.match(queries[0].sql, /SELECT external_id FROM jobs WHERE company_id = \? AND removed_at IS NULL AND description IS NOT NULL/);
  assert.deepEqual(queries[0].params, [9]);
  assert.deepEqual([...gotOpts.describedIds], ['workday_R1']);
  assert.deepEqual(synced[0], { external_id: 'workday_R1', seenOnly: true }, 'nothing added to a seen-only record');
  assert.equal(typeof synced[1].is_remote, 'boolean', 'the full row is still classified');
  assert.deepEqual({ jobs: r.jobs, fetched: r.fetched, seenOnly: r.seenOnly, outcome: r.outcome },
    { jobs: 2, fetched: 1, seenOnly: 1, outcome: 'ok' });
});

test('a posting listed "Posted 30+ Days Ago" gets no detail request and comes back presence-only', async (t) => {
  const postings = [
    { ...POSTINGS[0], postedOn: 'Posted 3 Days Ago' },
    { ...POSTINGS[1], postedOn: 'Posted 30+ Days Ago' },
    { ...POSTINGS[2] }, // no label: read as before
  ];
  const s = stubWorkday(t, postings);
  const r = await wd.fetchJobs('acme', { careerUrl: CAREER_URL });
  assert.equal(s.details.length, 2, 'the 30+ day posting is not read');
  assert.ok(!s.details.some((u) => u.endsWith(POSTINGS[1].externalPath)));
  assert.deepEqual(r.jobs[1], { external_id: EXPECTED_IDS[1], seenOnly: true });
  assert.ok(r.jobs[0].description && r.jobs[2].description);
});
