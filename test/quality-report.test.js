const test = require('node:test');
const assert = require('node:assert');
const { computeMetrics, storeMetrics } = require('../src/tasks/quality-report');

// Answers each of computeMetrics' queries with fixed rows, recognised by a phrase in the SQL.
function fakeQ() {
  const calls = [];
  const q = async (sql, params) => {
    calls.push({ sql, params });
    if (/WITH live AS/.test(sql)) return { rows: [{ live_jobs: '1000', companies: '200', with_logo: '50', ats_domain: '80', on_dead_boards: '90', direct: '170', absent3: '4', unverified: '466' }] };
    if (/HAVING count\(\*\) > 1/.test(sql)) return { rows: [{ extra_rows: '14', boards: '10' }] };
    if (/TABLESAMPLE/.test(sql)) return { rows: [{ n: '200', description: '180', experience_level: '62', workplace_type: '84', salary: '24', role_category: '30', posted_at: '180' }] };
    if (/index_dirty_at IS NOT NULL/.test(sql)) return { rows: [{ s: 842 }] };
    if (/first_seen_at > now\(\) - interval '24 hours'/.test(sql)) return { rows: [{ added: '128', removed: '177' }] };
    return { rows: [] };
  };
  return { q, calls };
}

test('computes the baseline metrics with percentages to one decimal', async () => {
  const { q } = fakeQ();
  const m = await computeMetrics(q);
  assert.equal(m.live_jobs, 1000);
  assert.equal(m.companies_with_live_jobs, 200);
  assert.equal(m.logo_coverage_pct, 25);
  assert.equal(m.ats_host_domain_pct, 40);
  assert.equal(m.live_jobs_on_dead_boards, 90);
  assert.equal(m.live_direct_jobs, 170);
  assert.equal(m.unverified_7d_pct, 46.6);
  assert.equal(m.duplicate_board_rows, 14);
  assert.equal(m.fill_experience_level_pct, 31);
  assert.equal(m.fill_salary_pct, 12);
  assert.equal(m.index_lag_seconds, 842);
  assert.equal(m.removed_jobs_24h, 177);
  for (const [k, v] of Object.entries(m)) assert.ok(Number.isFinite(v), `${k} is a number`);
});

test('stores one row per metric for the day, upserting on re-run', async () => {
  const { q, calls } = fakeQ();
  await storeMetrics(q, { live_jobs: 1000, logo_coverage_pct: 25 }, '2026-12-04');
  const ins = calls.find((c) => /INSERT INTO quality_daily/.test(c.sql));
  assert.ok(/ON CONFLICT \(day, metric\) DO UPDATE/.test(ins.sql));
  assert.deepEqual(ins.params, ['2026-12-04', ['live_jobs', 'logo_coverage_pct'], [1000, 25]]);
});

test('Postgres: Phase 2 employer metrics read what the API shows, and compare against the first day',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const { Client } = require('pg');
    const { load, DIR } = require('../src/db/migrations');
    const { computeEmployerMetrics, compareMetrics } = require('../src/tasks/quality-report');
    const c = new Client({ connectionString: process.env.TEST_PG_URL });
    await c.connect();
    const schema = `quality_phase2_test_${process.pid}`;
    const q = (sql, p) => c.query(sql, p);
    try {
      await q(`CREATE SCHEMA ${schema}`);
      await q(`SET search_path = ${schema}`);
      await q(`CREATE TABLE companies (id int PRIMARY KEY, employer_id int, company_name text, domain text, ats_slug text,
                logo_url text, canonical_id int, last_crawl_jobs int)`);
      await q(`CREATE TABLE jobs (id int PRIMARY KEY, company_id int, removed_at timestamp, unverified_at timestamp,
                posting_key text, index_dirty_at timestamp)`);
      for (const v of ['0001', '0017', '0019', '0020', '0021']) for (const s of load(DIR).find((m) => m.version === v).statements) await q(s);
      await q(`INSERT INTO employers (id, key, name, display_name, domain, logo_url) VALUES
        (1, 'board:1', 'Acme Inc', 'Acme', 'acme.com', 'https://l/acme.png'),
        (2, 'board:2', '0005a0af-b8ae-4a24-9ae3-458109fffbda', NULL, 'login.microsoftonline.com', NULL),
        (3, 'board:3', 'beta', 'Beta', NULL, NULL)`);
      await q(`INSERT INTO companies (id, employer_id, company_name, logo_url, indexed_name) VALUES
        (1, 1, 'Acme Inc', NULL, 'Acme'), (2, 1, 'acme-eu', NULL, 'Acme'),
        (3, 2, '0005a0af-b8ae-4a24-9ae3-458109fffbda', 'https://l/b.png', NULL), (4, 3, 'beta', NULL, NULL)`);
      // Board 1: 3 visible jobs (two copies of one posting), 1 removed, 1 unverified; boards 2-4 one each.
      await q(`INSERT INTO jobs (id, company_id, removed_at, unverified_at, posting_key) VALUES
        (1, 1, NULL, NULL, 'p1'), (2, 1, NULL, NULL, 'p1'), (3, 1, NULL, NULL, 'p2'), (4, 1, now(), NULL, 'p3'), (5, 1, NULL, now(), 'p4'),
        (6, 2, NULL, NULL, 'p5'), (7, 3, NULL, NULL, 'p6'), (8, 4, NULL, NULL, 'p7')`);
      const m = await computeEmployerMetrics(q);
      assert.deepEqual(m, {
        visible_jobs: 6, boards_with_visible_jobs: 4, employers_with_visible_jobs: 3, multi_board_employers: 1,
        shown_logo_boards_pct: 75, shown_logo_jobs_pct: 83.3,          // board 4 has none
        employer_website_boards_pct: 50, employer_website_jobs_pct: 66.7, // a sign-in host is no website
        clean_name_boards_pct: 75, clean_name_jobs_pct: 83.3,          // the UUID board is not clean
        duplicate_posting_rows: 1,                                      // p1 twice = one extra row
        employer_names_index_behind: 1,                                 // Beta's board still indexed as 'beta'
      });
      await q(`INSERT INTO quality_daily (day, metric, value) VALUES ('2026-12-01', 'visible_jobs', 9),
        ('2026-12-02', 'visible_jobs', 8), ('2026-12-09', 'visible_jobs', 6), ('2026-12-09', 'shown_logo_jobs_pct', 83.3)`);
      assert.deepEqual(await compareMetrics(q, '2026-12-09'), [
        { metric: 'shown_logo_jobs_pct', first_day: '2026-12-09', first: 83.3, week_ago: null, today: 83.3 },
        { metric: 'visible_jobs', first_day: '2026-12-01', first: 9, week_ago: 8, today: 6 },
      ]);
    } finally {
      await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await c.end();
    }
  });

test('Postgres: Phase 3 enrichment metrics over visible jobs; empty before the migrations',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const { Client } = require('pg');
    const { load, DIR } = require('../src/db/migrations');
    const { computeEnrichmentMetrics } = require('../src/tasks/quality-report');
    const c = new Client({ connectionString: process.env.TEST_PG_URL });
    await c.connect();
    const schema = `quality_phase3_test_${process.pid}`;
    const q = (sql, p) => c.query(sql, p);
    try {
      await q(`CREATE SCHEMA ${schema}`);
      await q(`SET search_path = ${schema}`);
      await q(`CREATE TABLE jobs (id int PRIMARY KEY, removed_at timestamp, unverified_at timestamp, experience_level text,
                workplace_type text, salary_min_annual bigint, salary_max_annual bigint)`);
      assert.deepEqual(await computeEnrichmentMetrics(q), {}, 'nothing before 0022');
      for (const v of ['0022', '0024']) for (const s of load(DIR).find((m) => m.version === v).statements) await q(s);
      await q(`INSERT INTO jobs (id, experience_level, workplace_type, salary_min_annual, enriched_at, skill_ids, job_function, education_min) VALUES
        (1, 'senior', 'Remote', 100000, now(), '{1,2}', 'Data & AI', 'bachelor'),
        (2, '', NULL, NULL, NULL, NULL, NULL, NULL),
        (3, 'mid', 'Onsite', NULL, now(), '{}', 'Design', NULL),
        (4, 'lead', 'Onsite', 50000, now(), '{3}', NULL, NULL)`);
      await q("UPDATE jobs SET removed_at = now() WHERE id = 4");
      await q("INSERT INTO skills (name, name_key) VALUES ('Python', 'python')");
      const m = await computeEnrichmentMetrics(q);
      assert.deepEqual(
        [m.salary_jobs_pct, m.seniority_jobs_pct, m.workplace_jobs_pct, m.enriched_jobs_pct, m.skills_jobs_pct, m.job_function_jobs_pct, m.education_jobs_pct],
        [33.3, 66.7, 66.7, 66.7, 33.3, 66.7, 33.3], 'over the 3 visible jobs; an empty skill list does not count');
      assert.deepEqual([m.skill_vocabulary_size, m.enriched_texts], [1, 0]);
    } finally {
      await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await c.end();
    }
  });
