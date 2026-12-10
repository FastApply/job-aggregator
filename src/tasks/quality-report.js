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
 * Phase 2 (employer entity), added 2026-12-09, over the jobs search shows (live, not unverified)
 * and the boards and employers behind them; "shown" is what the API returns (src/api/routes/jobs.js:
 * the employer's display name, website and logo, else the board's):
 *   visible_jobs, boards_with_visible_jobs, employers_with_visible_jobs, multi_board_employers
 *   shown_logo_boards_pct / shown_logo_jobs_pct          a logo (board's, else the employer's)
 *   employer_website_boards_pct / _jobs_pct              an employer website that is not an ATS,
 *                                                        social or sign-in host (isEmployerHost)
 *   clean_name_boards_pct / _jobs_pct                    a name that is not empty, an id, a slug
 *                                                        or a careers label (isWeakName)
 *   duplicate_posting_rows                               live rows beyond one per posting_key
 *   employer_names_index_behind                          boards whose search name is behind
 *                                                        their employer's (src/tasks/reindex-employer-names.js)
 * Their 2026-12-06 baseline (by hand, before quality_daily had them): 142,491 boards / 7.37M visible
 * jobs, 45% of boards without a logo, 65% of domains an ATS host, 1.16M duplicate posting rows,
 * ~16.7k boards with a legal-entity, generic or slug name.
 *
 * `q(sql, params)` must run with no statement timeout: the per-company pass reads every live job.
 * Measured ~2-4 minutes on the production database; run it once a day, off-peak.
 */
const ATS_HOST = 'greenhouse|lever|ashbyhq|myworkdayjobs|workable|bamboohr|smartrecruiters|icims|rippling|teamtailor|jobvite|paylocity|oraclecloud|breezy|recruitee|personio|applytojob|zohorecruit|dayforcehcm|paycomonline|paycom|adp|ultipro|ukg|taleo|successfactors|eightfold|avature|pinpointhq|jazzhr|gem\\.com|manatal|careerplug|varbi|reachmee|jobylon|teamtailor';

const { isEmployerHost } = require('../enrich/board-page');
const { isWeakName } = require('../utils/display-name');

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
  Object.assign(m, await computeEmployerMetrics(q));
  Object.assign(m, await computeEnrichmentMetrics(q));
  return m;
}

/** Phase 2 metrics (see the header). Empty until the employers table exists (migrations/0017-0021). */
async function computeEmployerMetrics(q) {
  const { rows: [t] } = await q(`SELECT to_regclass('employers') IS NOT NULL AS ok,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'companies' AND column_name = 'indexed_name') AS indexed`);
  if (!t || !t.ok) return {};
  const { rows } = await q(`
    SELECT c.id, c.employer_id, v.n, c.company_name, nullif(c.logo_url, '') AS board_logo,
           nullif(e.logo_url, '') AS employer_logo, e.domain, e.display_name
      FROM (SELECT company_id, count(*) AS n FROM jobs
             WHERE removed_at IS NULL AND unverified_at IS NULL GROUP BY company_id) v
      JOIN companies c ON c.id = v.company_id
      LEFT JOIN employers e ON e.id = c.employer_id`);
  let jobs = 0, logoB = 0, logoJ = 0, siteB = 0, siteJ = 0, nameB = 0, nameJ = 0;
  const boardsPerEmployer = new Map();
  for (const r of rows) {
    const n = Number(r.n);
    jobs += n;
    if (r.employer_id != null) boardsPerEmployer.set(r.employer_id, (boardsPerEmployer.get(r.employer_id) || 0) + 1);
    if (r.board_logo || r.employer_logo) { logoB++; logoJ += n; }
    if (r.domain && isEmployerHost(r.domain)) { siteB++; siteJ += n; }
    const name = r.display_name || r.company_name;
    if (name && !isWeakName(name)) { nameB++; nameJ += n; }
  }
  const m = {
    visible_jobs: jobs,
    boards_with_visible_jobs: rows.length,
    employers_with_visible_jobs: boardsPerEmployer.size,
    multi_board_employers: [...boardsPerEmployer.values()].filter((b) => b > 1).length,
    shown_logo_boards_pct: pct(logoB, rows.length), shown_logo_jobs_pct: pct(logoJ, jobs),
    employer_website_boards_pct: pct(siteB, rows.length), employer_website_jobs_pct: pct(siteJ, jobs),
    clean_name_boards_pct: pct(nameB, rows.length), clean_name_jobs_pct: pct(nameJ, jobs),
  };
  const { rows: [d] } = await q(`
    SELECT coalesce(sum(n - 1), 0)::bigint AS extra
      FROM (SELECT count(*) AS n FROM jobs WHERE removed_at IS NULL AND posting_key IS NOT NULL
             GROUP BY posting_key HAVING count(*) > 1) x`);
  m.duplicate_posting_rows = Number(d.extra);
  if (t.indexed) {
    const { BEHIND_SQL } = require('./reindex-employer-names');
    const { rows: [b] } = await q(`SELECT count(*)::bigint AS n FROM (${BEHIND_SQL}) x`, [10000000]);
    m.employer_names_index_behind = Number(b.n);
  }
  return m;
}

/**
 * Phase 3 scoreboard: how much of what searchers see is enriched, and how complete the matching
 * fields are, over visible jobs (live and verified). Empty before migration 0022/0024. One pass.
 * salary/seniority/workplace fill count any source (ATS, regex or LLM), so the backfill's lift
 * shows as these rising; enriched_jobs_pct is the LLM's own coverage.
 */
async function computeEnrichmentMetrics(q) {
  const { rows: [t] } = await q(`SELECT
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'jobs' AND column_name = 'enriched_at') AS e22,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'jobs' AND column_name = 'education_min') AS e24`);
  if (!t || !t.e22) return {};
  const { rows: [r] } = await q(`
    SELECT count(*) AS n,
           count(*) FILTER (WHERE salary_min_annual IS NOT NULL OR salary_max_annual IS NOT NULL) AS salary,
           count(*) FILTER (WHERE coalesce(experience_level, '') <> '') AS seniority,
           count(*) FILTER (WHERE workplace_type IS NOT NULL) AS workplace,
           count(*) FILTER (WHERE enriched_at IS NOT NULL) AS enriched,
           count(*) FILTER (WHERE cardinality(skill_ids) > 0) AS skills,
           count(*) FILTER (WHERE occupation_id IS NOT NULL) AS occupation,
           count(*) FILTER (WHERE job_function IS NOT NULL) AS job_function
           ${t.e24 ? ', count(*) FILTER (WHERE education_min IS NOT NULL) AS education' : ''}
      FROM jobs WHERE removed_at IS NULL AND unverified_at IS NULL`);
  const n = Number(r.n);
  const m = {
    salary_jobs_pct: pct(Number(r.salary), n),
    seniority_jobs_pct: pct(Number(r.seniority), n),
    workplace_jobs_pct: pct(Number(r.workplace), n),
    enriched_jobs_pct: pct(Number(r.enriched), n),
    skills_jobs_pct: pct(Number(r.skills), n),
    occupation_jobs_pct: pct(Number(r.occupation), n),
    job_function_jobs_pct: pct(Number(r.job_function), n),
  };
  if (t.e24) m.education_jobs_pct = pct(Number(r.education), n);
  const { rows: [v] } = await q(`SELECT (SELECT count(*) FROM skills) AS skills,
    (SELECT count(*) FROM description_enrichments) AS texts`);
  m.skill_vocabulary_size = Number(v.skills);
  m.enriched_texts = Number(v.texts);
  return m;
}

/**
 * Each metric today against the first day it was stored and against 7 days earlier:
 * [{ metric, first_day, first, week_ago, today }].
 */
async function compareMetrics(q, day = new Date().toISOString().slice(0, 10)) {
  const { rows } = await q(`
    SELECT t.metric, f.day::text AS first_day, f.value AS first, w.value AS week_ago, t.value AS today
      FROM quality_daily t
      JOIN LATERAL (SELECT day, value FROM quality_daily x WHERE x.metric = t.metric ORDER BY day LIMIT 1) f ON true
      LEFT JOIN quality_daily w ON w.metric = t.metric AND w.day = t.day - 7
     WHERE t.day = $1::date ORDER BY t.metric`, [day]);
  return rows.map((r) => ({ metric: r.metric, first_day: r.first_day, first: Number(r.first),
    week_ago: r.week_ago == null ? null : Number(r.week_ago), today: Number(r.today) }));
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

module.exports = { computeMetrics, computeEmployerMetrics, computeEnrichmentMetrics, compareMetrics, storeMetrics, hasRunToday };
