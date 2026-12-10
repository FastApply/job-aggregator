const { unescapeHtmlOnce } = require('../utils/html');

/**
 * Salary from Greenhouse's pay-transparency ranges (pay_input_ranges, returned only when the
 * request asks with pay_transparency=true). Employers using the feature show these on the job page
 * OUTSIDE the description text, so text extraction never sees them. On 14 large boards checked
 * 2026-12-10, 2,082 of 3,433 jobs carried one.
 *
 * Several ranges (pay zones, countries) are common; like the Ashby adapter, the first is taken.
 * Amounts are in cents. The interval comes from the range title ("Hourly Rate:", "Annual Base
 * Salary Range") and otherwise from the amount; a range that fits neither is skipped rather than
 * guessed.
 */
function payRange(ranges) {
  const r = Array.isArray(ranges) ? ranges.find((x) => Number(x?.min_cents) > 0 || Number(x?.max_cents) > 0) : null;
  if (!r) return null;
  const min = Number(r.min_cents) > 0 ? Number(r.min_cents) / 100 : null;
  const max = Number(r.max_cents) > 0 ? Number(r.max_cents) / 100 : null;
  const title = String(r.title || '').toLowerCase();
  const top = Math.max(min || 0, max || 0);
  let interval = null;
  if (/\bhour(ly)?\b|per hour|\/\s*hr\b/.test(title)) interval = 'hourly';
  else if (/\bmonth(ly)?\b/.test(title)) interval = 'monthly';
  else if (/\bweek(ly)?\b/.test(title)) interval = 'weekly';
  else if (/\bannual|\byear|\bsalary|\bbase\b|\bote\b|on target|\bzone\b|\brange\b/.test(title) && top >= 1000) interval = 'yearly';
  else if (top >= 10000) interval = 'yearly';
  else if (top > 0 && top <= 500) interval = 'hourly';
  if (!interval) return null;
  return { min: min ?? max, max: max ?? min, currency: r.currency_type || null, interval };
}

async function fetchJobs(clientname) {
  const res = await fetch(`https://api.greenhouse.io/v1/boards/${encodeURIComponent(clientname)}/jobs?content=true&pay_transparency=true`);
  if (!res.ok) throw new Error(`Greenhouse HTTP ${res.status}`);
  const data = await res.json();
  const jobs = (data.jobs || []).map(job => { const pay = payRange(job.pay_input_ranges); return {
    external_id: `greenhouse_${job.id}`,
    title: job.title,
    department: job.departments?.[0]?.name || null,
    location: job.location?.name || 'Remote',
    workplace_type: null,
    employment_type: null,
    salary_min: pay ? String(pay.min) : null,
    salary_max: pay ? String(pay.max) : null,
    salary_currency: pay?.currency || null,
    salary_interval: pay?.interval || null,
    description: unescapeHtmlOnce(job.content) || null, // the board API returns content HTML-escaped
    url: job.absolute_url,
    posted_at: job.first_published || job.updated_at || null, // first_published = true post date; updated_at is last-edit
    raw_data: job,
  }; });

  return { jobs, meta: {} };
}

async function fetchCompanyMeta(clientname) {
  // Try the board page SSR data which has the logo in __remixContext
  try {
    const pageRes = await fetch(`https://job-boards.greenhouse.io/${encodeURIComponent(clientname)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (pageRes.ok) {
      const html = await pageRes.text();
      // Extract logo from __remixContext boardConfiguration
      const remixMatch = html.match(/"logo"\s*:\s*\{\s*"href"\s*:\s*"([^"]+)"/);
      if (remixMatch) return { companyName: null, logoUrl: remixMatch[1] };

      // Fallback: look for S3 CDN logo pattern
      const cdnMatch = html.match(/https:\/\/s\d+-recruiting\.cdn\.greenhouse\.io\/external_greenhouse_job_boards\/logos\/[^"'\s]+/);
      if (cdnMatch) return { companyName: null, logoUrl: cdnMatch[0] };

      // Fallback: recruiting.cdn pattern without s{N} prefix
      const cdnMatch2 = html.match(/https:\/\/recruiting\.cdn\.greenhouse\.io\/external_greenhouse_job_boards\/logos\/[^"'\s]+/);
      if (cdnMatch2) return { companyName: null, logoUrl: cdnMatch2[0] };
    }
  } catch { /* fall through to API */ }

  // Fallback to boards API
  try {
    const res = await fetch(`https://api.greenhouse.io/v1/boards/${encodeURIComponent(clientname)}`);
    if (res.ok) {
      const data = await res.json();
      return { companyName: data.name || null, logoUrl: data.logo || null };
    }
  } catch {}

  return null;
}

module.exports = { fetchJobs, fetchCompanyMeta, payRange };
