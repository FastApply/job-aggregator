'use strict';
/**
 * Apply stored LLM enrichments (description_enrichments, one per description text) to the live
 * jobs that carry that text (jobs.description_sha1). Re-runnable: a job is taken when it has no
 * enrichment yet or an older one than its text's.
 *
 * Field policy, one place (planJobUpdate), read from the 2026-12-10 measurements:
 * - experience_level, visa_sponsorship: the LLM's value wins when it has one. The stored values
 *   come from regex classifiers (seniority agreed with the reference model 33% of the time vs 85%).
 * - workplace_type, employment_type: filled only when empty. A value the board's own API gave is
 *   structured data and is kept; employment_type is never touched on feed rows whose type was read
 *   from their ATS (ats_facts_at).
 * - salary: filled only when the job has none. Structured pay (ATS fields, Greenhouse pay ranges)
 *   always beats a value read from text.
 * - job_function, years_experience_min, education_min, credentials, occupation_id, skill_ids: set
 *   from the enrichment. None is watched by the index trigger, so every written job is queued for
 *   re-index explicitly (index_dirty_at), within the same outbox pacing.
 *   occupation_id / skill_ids resolve through occupation_names / skill_names
 *   (scripts/build-skills.js); names not yet resolved are left out until the next run.
 * - is_remote / remote_worldwide are not touched: the remote classifiers own them.
 *
 * The crawl keeps these values while the text is unchanged (src/db/repositories/jobs.js, the
 * ENRICHED guard), and a changed text clears enriched_at so the job is enriched again.
 *
 * Search: experience_level, visa_sponsorship, workplace_type, employment_type and salary are
 * watched by the index trigger, so each write queues the job for re-index. Writes are paced on
 * the job outbox (maxOutbox), as in tasks/reindex-employer-names.js.
 */
const { normalizeEmploymentType, normalizeWorkplaceType } = require('../utils/extract');
const { annualiseSalary } = require('../utils/salary');
const { normalize } = require('../enrich/skill-map');

const blank = (v) => v === null || v === undefined || v === '';
// A text[] literal for one row of an unnest() (arrays of arrays must be rectangular, so each row's
// array travels as its literal text and is cast back per row).
const toPgArray = (arr) => `{${(arr || []).map((x) => `"${String(x).replace(/["\\]/g, '\\$&')}"`).join(',')}}`;

/** New column values for one job, given its stored values and its text's enrichment fields. */
function planJobUpdate(job, f, { skills = new Map(), occupations = new Map() } = {}) {
  const out = {
    experience_level: f.experience_level || (blank(job.experience_level) ? null : job.experience_level),
    visa_sponsorship: f.visa_sponsorship || (blank(job.visa_sponsorship) ? null : job.visa_sponsorship),
    workplace_type: !blank(job.workplace_type) ? job.workplace_type : (f.workplace ? normalizeWorkplaceType(f.workplace) : null),
    employment_type: job.ats_facts || !blank(job.employment_type) ? job.employment_type
      : (f.employment_type ? normalizeEmploymentType(f.employment_type) : null),
    salary_min: job.salary_min, salary_max: job.salary_max, salary_currency: job.salary_currency,
    salary_interval: job.salary_interval, salary_min_annual: job.salary_min_annual, salary_max_annual: job.salary_max_annual,
    job_function: f.job_function || null,
    years_experience_min: Number.isInteger(f.years_experience_min) ? f.years_experience_min : null,
    education_min: f.education_min || null,
    credentials: Array.isArray(f.credentials) ? f.credentials : [],
    occupation_id: f.occupation?.title ? occupations.get(normalize(f.occupation.title)) ?? null : null,
    skill_ids: [...new Set((f.key_skills || []).map((k) => skills.get(normalize(k.name))).filter((x) => x != null))],
  };
  if (blank(job.salary_min) && blank(job.salary_max) && f.salary) {
    const s = f.salary;
    out.salary_min = s.min != null ? String(s.min) : null;
    out.salary_max = s.max != null ? String(s.max) : null;
    out.salary_currency = s.currency || null;
    out.salary_interval = s.interval || null;
    out.salary_min_annual = annualiseSalary(s.min, s.interval);
    out.salary_max_annual = annualiseSalary(s.max, s.interval);
  }
  // The crawl stores '' for "no value" in these two; keep that spelling.
  if (out.experience_level === null) out.experience_level = job.experience_level ?? '';
  if (out.visa_sponsorship === null) out.visa_sponsorship = job.visa_sponsorship ?? '';
  return out;
}

const WATCHED = ['experience_level', 'visa_sponsorship', 'workplace_type', 'employment_type', 'salary_min', 'salary_max'];

async function loadNameMaps(q) {
  const skills = new Map((await q('SELECT name_key, skill_id FROM skill_names WHERE skill_id IS NOT NULL')).rows.map((r) => [r.name_key, r.skill_id]));
  const occupations = new Map((await q('SELECT name_key, occupation_id FROM occupation_names WHERE occupation_id IS NOT NULL')).rows.map((r) => [r.name_key, r.occupation_id]));
  return { skills, occupations };
}

/** Run fn again (up to `tries` times) when Postgres reports a deadlock (40P01); other errors throw. */
async function withDeadlockRetry(fn, { tries = 4, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); } catch (err) {
      if (err.code !== '40P01' || attempt >= tries) throw err;
      await sleep(500 * attempt);
    }
  }
}

async function applyEnrichments(q, { apply = false, batch = 1000, maxOutbox = 40000, pollMs = 20000, maxJobs = Infinity, shas = null,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, names } = {}) {
  const maps = names || await loadNameMaps(q);
  const totals = { texts: 0, jobs: 0, written: 0, reindexed: 0, changed: Object.fromEntries([...WATCHED, 'job_function', 'skills', 'occupation'].map((k) => [k, 0])) };
  let last = '';
  for (;;) {
    // shas: only these texts (the hourly run's new results); otherwise every stored result.
    const { rows: texts } = await q(`SELECT description_sha1, fields, enriched_at FROM description_enrichments
      WHERE description_sha1 > $1 ${shas ? 'AND description_sha1 = ANY($3::text[])' : ''}
      ORDER BY description_sha1 LIMIT $2`, shas ? [last, batch, shas] : [last, batch]);
    if (!texts.length || totals.jobs >= maxJobs) break;
    last = texts[texts.length - 1].description_sha1;
    totals.texts += texts.length;
    const bySha = new Map(texts.map((t) => [t.description_sha1, t]));
    const { rows: jobs } = await q(`SELECT id, description_sha1, experience_level, visa_sponsorship, workplace_type, employment_type,
        ats_facts_at IS NOT NULL AS ats_facts, salary_min, salary_max, salary_currency, salary_interval,
        salary_min_annual, salary_max_annual, enriched_at
        FROM jobs WHERE description_sha1 = ANY($1::text[]) AND removed_at IS NULL`, [[...bySha.keys()]]);
    const plans = [];
    for (const j of jobs) {
      const t = bySha.get(j.description_sha1);
      if (j.enriched_at && t.enriched_at && j.enriched_at >= t.enriched_at) continue;
      const p = planJobUpdate(j, t.fields, maps);
      const watchedChange = WATCHED.some((k) => String(p[k] ?? '') !== String(j[k] ?? ''));
      for (const k of WATCHED) if (String(p[k] ?? '') !== String(j[k] ?? '')) totals.changed[k]++;
      if (p.job_function) totals.changed.job_function++;
      if (p.skill_ids.length) totals.changed.skills++;
      if (p.occupation_id) totals.changed.occupation++;
      if (watchedChange) totals.reindexed++;
      plans.push({ id: j.id, sha: j.description_sha1, ...p });
    }
    totals.jobs += plans.length;
    if (!apply || !plans.length) continue;
    for (;;) {
      const { rows: [o] } = await q('SELECT count(*)::int AS n FROM jobs WHERE index_dirty_at IS NOT NULL');
      if (o.n < maxOutbox) break;
      log(`job outbox at ${o.n} (limit ${maxOutbox}), waiting`);
      await sleep(pollMs);
    }
    plans.sort((a, b) => Number(a.id) - Number(b.id));
    const col = (k) => plans.map((p) => p[k]);
    // The description_sha1 check makes a write for a text the crawl replaced since we read it a no-op.
    // Rows are locked in id order (the FOR UPDATE subquery), the order the other writers use, and a
    // deadlock that still happens is retried: the crawlers upsert these rows all day (2026-12-11:
    // an hourly run died on "deadlock detected" and left 6,881 jobs unwritten).
    const r = await withDeadlockRetry(() => q(`UPDATE jobs j SET experience_level = v.exp, visa_sponsorship = v.visa, workplace_type = v.wp,
        employment_type = v.emp, salary_min = v.smin, salary_max = v.smax, salary_currency = v.scur, salary_interval = v.sint,
        salary_min_annual = v.samin, salary_max_annual = v.samax, job_function = v.fn, years_experience_min = v.yrs,
        occupation_id = v.occ, skill_ids = v.skills::int[], education_min = v.edu, credentials = v.creds::text[],
        enriched_at = now(), index_dirty_at = COALESCE(j.index_dirty_at, now())
      FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[],
                  $11::bigint[], $12::bigint[], $13::text[], $14::smallint[], $15::int[], $16::text[], $17::text[], $18::text[])
        AS v(id, sha, exp, visa, wp, emp, smin, smax, scur, sint, samin, samax, fn, yrs, occ, skills, edu, creds)
      WHERE j.id = v.id AND j.description_sha1 = v.sha
        AND j.id IN (SELECT id FROM jobs WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE)`,
    [col('id'), col('sha'), col('experience_level'), col('visa_sponsorship'), col('workplace_type'), col('employment_type'),
      col('salary_min'), col('salary_max'), col('salary_currency'), col('salary_interval'), col('salary_min_annual'), col('salary_max_annual'),
      col('job_function'), col('years_experience_min'), col('occupation_id'), plans.map((p) => `{${p.skill_ids.join(',')}}`),
      col('education_min'), plans.map((p) => toPgArray(p.credentials))]), { sleep });
    totals.written += r.rowCount;
    log(`${totals.texts} texts, ${totals.written} jobs written`);
  }
  return totals;
}

/**
 * Record description_sha1 on jobs that do not carry one yet, from a job export
 * (scripts/export-live-jobs.js), for texts that have an enrichment. Jobs whose crawl never
 * re-sends the text (Workday list responses, seen-only syncs) only get a hash this way.
 * Not watched by the index trigger: no re-index load.
 */
async function seedHashes(q, rows, { known, apply = false, batch = 10000, log = () => {} } = {}) {
  const totals = { rows: 0, candidates: 0, written: 0 };
  let ids = [], shas = [];
  const flush = async () => {
    if (!ids.length) return;
    totals.candidates += ids.length;
    if (apply) {
      const r = await q(`UPDATE jobs j SET description_sha1 = v.sha FROM unnest($1::bigint[], $2::text[]) AS v(id, sha)
        WHERE j.id = v.id AND j.description_sha1 IS NULL`, [ids, shas]);
      totals.written += r.rowCount;
      log(`${totals.rows} export rows, ${totals.written} hashes written`);
    }
    ids = []; shas = [];
  };
  for await (const r of rows) {
    totals.rows++;
    if (r.description_sha1 && known.has(r.description_sha1)) { ids.push(r.id); shas.push(r.description_sha1); }
    if (ids.length >= batch) await flush();
  }
  await flush();
  return totals;
}

module.exports = { withDeadlockRetry, applyEnrichments, planJobUpdate, seedHashes, loadNameMaps, WATCHED };
