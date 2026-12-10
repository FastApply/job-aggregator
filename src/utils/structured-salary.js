'use strict';
/**
 * Pay a platform publishes as data (not prose): SmartRecruiters `compensation`, Workable
 * `salary_from/to/frequency`, schema.org baseSalary. One shape and one writer, so every source
 * stores the same columns, the annualised copies included: without salary_*_annual a salary is
 * shown but never matches a salary filter (the Paylocity JSON-LD capture wrote only the raw
 * columns until 2026-12-10).
 */
const { normalizeSalaryInterval, annualiseSalary } = require('./salary');
const { query } = require('../db/connection');

/** { min, max, currency, interval } -> job salary columns, or null when there is no amount. */
function salaryColumns({ min, max, currency, interval } = {}) {
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) || Number(v) <= 0 ? null : Number(v));
  const lo = num(min), hi = num(max);
  if (lo === null && hi === null) return null;
  const iv = normalizeSalaryInterval(interval);
  return {
    salary_min: String(lo ?? hi),
    salary_max: String(hi ?? lo),
    salary_currency: currency ? String(currency).toUpperCase() : null,
    salary_interval: iv,
    salary_min_annual: annualiseSalary(lo ?? hi, iv),
    salary_max_annual: annualiseSalary(hi ?? lo, iv),
  };
}

/** SmartRecruiters posting detail `compensation`: { min, max, currency, period: HOURLY|MONTHLY|YEARLY|... }. */
const smartRecruitersSalary = (comp) => (comp ? salaryColumns({ min: comp.min, max: comp.max, currency: comp.currency, interval: comp.period }) : null);

/** Workable v2 job detail: salary_from, salary_to, salary_currency_iso_code, salary_frequency (year|month|hour...). */
const workableSalary = (d) => (d ? salaryColumns({ min: d.salary_from, max: d.salary_to, currency: d.salary_currency_iso_code, interval: d.salary_frequency }) : null);

/**
 * Store structured pay on a job that has none. Never replaces a stored salary: the crawl's own
 * structured value, or one already captured, stays.
 */
async function storeSalaryIfMissing(jobId, cols, q = query) {
  if (!jobId || !cols) return 0;
  const r = await q(
    `UPDATE jobs SET salary_min = ?, salary_max = ?, salary_currency = ?, salary_interval = ?,
            salary_min_annual = ?, salary_max_annual = ?
      WHERE id = ? AND salary_min IS NULL AND salary_max IS NULL`,
    [cols.salary_min, cols.salary_max, cols.salary_currency, cols.salary_interval, cols.salary_min_annual, cols.salary_max_annual, jobId]);
  return r.rowCount || 0;
}

module.exports = { salaryColumns, smartRecruitersSalary, workableSalary, storeSalaryIfMissing };
