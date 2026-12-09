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
