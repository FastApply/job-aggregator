/**
 * The data-quality scoreboard: computes the numbers the data work is measured against and stores
 * one row per metric per day in quality_daily (migrations/0001_quality_daily.sql).
 *
 * The metrics are the 2026-12-04 baseline that started this work:
 *   live_jobs, companies_with_live_jobs
 *   logo_coverage_pct            companies with live jobs that have a logo
 *   ats_host_domain_pct          ... whose `domain` is an ATS host, not the employer's site
 *   live_jobs_on_dead_boards     live jobs on boards whose status is not 'active' (never re-crawled)
 *   live_direct_jobs             live ats='direct' rows (no board crawl behind them)
 *   live_jobs_absent_3plus       live jobs their own board's crawl has missed 3+ times in a row
 *   unverified_7d_pct            live jobs neither seen by a crawl nor link-checked in 7 days
 *   duplicate_board_rows         extra company rows on a board (ats, slug) that has live jobs
 *   fill_<field>_pct             field fill on a 1% sample of live jobs
 *   index_lag_seconds            age of the oldest job waiting for the search index
 *   new_jobs_24h, removed_jobs_24h
 *
 * `q(sql, params)` must run with no statement timeout: the per-company pass reads every live job.
 * Measured ~2-4 minutes on the production database; run it once a day, off-peak.
 */
const ATS_HOST = 'greenhouse|lever|ashbyhq|myworkdayjobs|workable|bamboohr|smartrecruiters|icims|rippling|teamtailor|jobvite|paylocity|oraclecloud|breezy|recruitee|personio|applytojob|zohorecruit|dayforcehcm|paycomonline|paycom|adp|ultipro|ukg|taleo|successfactors|eightfold|avature|pinpointhq|jazzhr|gem\\.com|manatal|careerplug|varbi|reachmee|jobylon|teamtailor';

const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : 0);

async function computeMetrics(q) {
  const m = {};

  const { rows: [co] } = await q(`
    WITH live AS (
      SELECT company_id,
             count(*) AS n,
             count(*) FILTER (WHERE ats = 'direct') AS direct,
             count(*) FILTER (WHERE absent_syncs >= 3) AS absent3,
             count(*) FILTER (WHERE greatest(coalesce(last_seen_at, 'epoch'), coalesce(last_checked_at, 'epoch')) < now() - interval '7 days') AS unverified
        FROM jobs WHERE removed_at IS NULL GROUP BY company_id)
    SELECT sum(l.n)::bigint AS live_jobs,
           count(*)::bigint AS companies,
           count(*) FILTER (WHERE c.logo_url IS NOT NULL AND c.logo_url <> '')::bigint AS with_logo,
           count(*) FILTER (WHERE c.domain ~* '(${ATS_HOST})')::bigint AS ats_domain,
           coalesce(sum(l.n) FILTER (WHERE c.status IS DISTINCT FROM 'active'), 0)::bigint AS on_dead_boards,
           sum(l.direct)::bigint AS direct,
           sum(l.absent3)::bigint AS absent3,
           sum(l.unverified)::bigint AS unverified
      FROM live l JOIN companies c ON c.id = l.company_id`);
  const live = Number(co.live_jobs);
  Object.assign(m, {
    live_jobs: live,
    companies_with_live_jobs: Number(co.companies),
    logo_coverage_pct: pct(Number(co.with_logo), Number(co.companies)),
    ats_host_domain_pct: pct(Number(co.ats_domain), Number(co.companies)),
    live_jobs_on_dead_boards: Number(co.on_dead_boards),
    live_direct_jobs: Number(co.direct),
    live_jobs_absent_3plus: Number(co.absent3),
    unverified_7d_pct: pct(Number(co.unverified), live),
  });

  const { rows: [dup] } = await q(`
    SELECT coalesce(sum(n - 1), 0)::bigint AS extra_rows, count(*)::bigint AS boards
      FROM (SELECT c.ats, lower(c.ats_slug) AS slug, count(*) AS n
              FROM companies c
             WHERE c.ats IS NOT NULL AND c.ats_slug IS NOT NULL
               AND EXISTS (SELECT 1 FROM jobs j WHERE j.company_id = c.id AND j.removed_at IS NULL)
             GROUP BY 1, 2 HAVING count(*) > 1) d`);
  m.duplicate_board_rows = Number(dup.extra_rows);
  m.duplicate_boards = Number(dup.boards);

  const { rows: [f] } = await q(`
    SELECT count(*)::bigint AS n,
           count(*) FILTER (WHERE description IS NOT NULL AND description <> '' AND description <> 'N/A')::bigint AS description,
           count(*) FILTER (WHERE experience_level IS NOT NULL AND experience_level <> '')::bigint AS experience_level,
           count(*) FILTER (WHERE workplace_type IS NOT NULL AND workplace_type <> '')::bigint AS workplace_type,
           count(*) FILTER (WHERE salary_min_annual IS NOT NULL)::bigint AS salary,
           count(*) FILTER (WHERE role_category IS NOT NULL AND role_category <> '')::bigint AS role_category,
           count(*) FILTER (WHERE posted_at IS NOT NULL)::bigint AS posted_at
      FROM jobs TABLESAMPLE SYSTEM (1) WHERE removed_at IS NULL`);
  for (const k of ['description', 'experience_level', 'workplace_type', 'salary', 'role_category', 'posted_at']) {
    m[`fill_${k}_pct`] = pct(Number(f[k]), Number(f.n));
  }

  const { rows: [lag] } = await q(`SELECT coalesce(extract(epoch FROM now() - min(index_dirty_at)), 0)::int AS s FROM jobs WHERE index_dirty_at IS NOT NULL`);
  m.index_lag_seconds = Number(lag.s);
  const { rows: [flow] } = await q(`
    SELECT (SELECT count(*) FROM jobs WHERE first_seen_at > now() - interval '24 hours')::bigint AS added,
           (SELECT count(*) FROM jobs WHERE removed_at > now() - interval '24 hours')::bigint AS removed`);
  m.new_jobs_24h = Number(flow.added);
  m.removed_jobs_24h = Number(flow.removed);
  return m;
}

async function storeMetrics(q, metrics, day = new Date().toISOString().slice(0, 10)) {
  const names = Object.keys(metrics);
  await q(`INSERT INTO quality_daily (day, metric, value)
           SELECT $1::date, unnest($2::text[]), unnest($3::numeric[])
           ON CONFLICT (day, metric) DO UPDATE SET value = EXCLUDED.value, created_at = now()`,
  [day, names, names.map((n) => metrics[n])]);
  return day;
}

async function hasRunToday(q) {
  const { rows } = await q(`SELECT 1 FROM quality_daily WHERE day = current_date LIMIT 1`);
  return rows.length > 0;
}

module.exports = { computeMetrics, storeMetrics, hasRunToday };
