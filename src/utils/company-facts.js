'use strict';
/**
 * Company facts read from job boards' payloads (scripts/enrich-employers-from-boards.js), normalised
 * onto one scale per field before they are stored on employers (migrations/0029).
 *
 * Owner's decision 2026-12-14: besides name, website and logo, keep the four facts that 3-4 boards
 * carry: size, industry, H-1B sponsorship and funding. Sources, measured on samples that day:
 *   size      Resumly linkedin_org_size ("10,001+ employees") 96%, Simplify company_size ("51-200")
 *             88%, Sprout companySize 84% (a LinkedIn bucket's lower bound, 10001 = 10,001+, or a
 *             real headcount, 32634).
 *   industry  Resumly linkedin_org_industry 96%, aiapply company_industry 94%, Sprout industry 100%
 *             (LinkedIn's industry names: "Hospitals and Health Care", "Software Development").
 *   H-1B      Simplify sponsors_h1b (company level, 19%), Sprout h1b and HireLayer
 *             sponsorship_status (per posting).
 *   funding   Simplify funding_stage 57% / funding_total 52%, Resumly org_crunchbase_total_investment
 *             (0 there means unknown).
 */

// LinkedIn's employee-count buckets: every source uses these or numbers that fall into them.
const BUCKETS = [
  [1, 10, '1-10'], [11, 50, '11-50'], [51, 200, '51-200'], [201, 500, '201-500'], [501, 1000, '501-1,000'],
  [1001, 5000, '1,001-5,000'], [5001, 10000, '5,001-10,000'], [10001, Infinity, '10,001+'],
];
const SIZE_BUCKETS = BUCKETS.map((b) => b[2]);
// Sprout's companySize is either a bucket's lower bound or a headcount; these are the bounds.
const BUCKET_FLOORS = new Set([1, 2, 11, 51, 201, 501, 1001, 5001, 10001]);

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

function bucketOf(n) {
  if (!Number.isFinite(n) || n < 1) return null;
  const b = BUCKETS.find(([lo, hi]) => n >= lo && n <= hi);
  return b ? b[2] : null;
}

/** "10,001+ employees", "51-200", "2-10 employees", 10001, 32634 -> a LinkedIn bucket, or null. */
function sizeBucket(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return bucketOf(v);
  const s = String(v).toLowerCase().replace(/employees?|people|staff/g, '').replace(/\s+/g, '').replace(/–|—/g, '-');
  let m = s.match(/^(\d[\d,]*)-(\d[\d,]*)$/);
  if (m) return bucketOf(num(m[1]));
  m = s.match(/^(\d[\d,]*)\+$/);
  if (m) return bucketOf(num(m[1]));
  m = s.match(/^\d[\d,]*$/);
  if (m) return bucketOf(num(s));
  return null;
}

/** An exact headcount, or null when the value is only a bucket (or not a number). */
function headcount(v, { bucketFloorsAreNotCounts = false } = {}) {
  const n = num(v);
  if (n === null || !Number.isInteger(n) || n < 1 || n > 5000000) return null;
  if (bucketFloorsAreNotCounts && BUCKET_FLOORS.has(n)) return null;
  return n;
}

const JUNK_TEXT = /^(?:n\/?a|none|null|unknown|other|others|-|\.|undefined|not specified)$/i;
/**
 * A LinkedIn-style industry name, trimmed; null for placeholders. With `names` (the LinkedIn industry
 * names seen this run), a value outside them is dropped: Sprout's industry is a LinkedIn name only
 * about half the time, the rest are job categories ("Sales", "Customer Service & Support",
 * "Administrative"), which are not what the company does (2026-12-14 plan: 13k of 24.8k Sprout values).
 */
function industry(v, names = null) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s || s.length > 100 || JUNK_TEXT.test(s)) return null;
  if (names && !names.has(s)) return null;
  return s;
}

/** A funding stage as the source writes it ("Series B", "IPO", "Seed"); null for placeholders. */
function fundingStage(v) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s || s.length > 40 || JUNK_TEXT.test(s)) return null;
  return s;
}

// Tsenta's company.stage (snake case) in the words the other sources use. "bootstrapped" and
// "other_round" say nothing a reader can use, so they stay unknown, as does any value not listed.
const TSENTA_STAGES = {
  pre_seed: 'Pre-Seed', seed: 'Seed', series_a: 'Series A', series_b: 'Series B', series_c: 'Series C',
  series_d_plus: 'Series D+', public: 'IPO', private_equity: 'Private Equity', debt_financing: 'Debt',
  grant: 'Grant', corporate_round: 'Corporate Round', acquired: 'Acquisition',
};

/** A Tsenta company.stage as a funding stage ("series_b" -> "Series B"); null when it says nothing. */
function tsentaFundingStage(v) {
  return typeof v === 'string' ? TSENTA_STAGES[v.trim().toLowerCase()] || null : null;
}

/**
 * Total raised in USD as a whole number; 0 and absurd values are unknown. Above $100B is treated as
 * unknown too: the 2026-12-14 plan had four such totals (up to $330B), debt facilities counted as
 * funding, not money raised.
 */
function fundingTotal(v) {
  const n = num(v);
  if (n === null || n <= 0 || n > 1e11) return null;
  return Math.round(n);
}

/** A bare employer host from a URL or domain ("https://www.Acme.com/careers" -> "acme.com"). */
function websiteHost(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const s = v.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0];
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : null;
}

/**
 * Company-level H-1B answer from what a board's sources said.
 *  company: booleans stated about the company (Simplify sponsors_h1b, Tsenta h1bSponsor);
 *  postingsYes: how many postings said this job sponsors (Sprout h1b, HireLayer offered/h1b_likely).
 * A sponsoring posting makes the company a sponsor. "No" is taken only from a company-level answer:
 * one job that does not sponsor says nothing about the employer.
 */
function h1bSponsor({ company = [], postingsYes = 0 } = {}) {
  if (company.includes(true) || postingsYes > 0) return true;
  if (company.includes(false)) return false;
  return null;
}

// Which source wins, per field (first listed wins). A lower-ranked source fills only what the
// higher ones left empty.
const PRIORITY = {
  size_bucket: ['resumly', 'simplify', 'sprout', 'tsenta'],
  headcount: ['resumly', 'sprout'],
  industry: ['resumly', 'aiapply', 'sprout'],
  funding_stage: ['simplify', 'tsenta'],
  funding_total_usd: ['simplify', 'resumly'],
  domain: ['hirelayer', 'aiapply', 'tsenta', 'trueup'],
};

/**
 * Pick one value per field from candidates [{ source, value, n }] (n = postings that said it).
 * Highest-priority source first; within a source, the value most postings gave.
 */
function pick(field, candidates) {
  const order = PRIORITY[field];
  const usable = candidates.filter((c) => c.value !== null && c.value !== undefined && order.includes(c.source));
  if (!usable.length) return null;
  usable.sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source) || (b.n || 0) - (a.n || 0));
  return { value: usable[0].value, source: usable[0].source };
}

module.exports = {
  SIZE_BUCKETS, PRIORITY, sizeBucket, headcount, industry, fundingStage, tsentaFundingStage, fundingTotal, websiteHost, h1bSponsor, pick,
};
