// Pins the public job object returned by GET /api/jobs and GET /api/jobs/:id.
//
// Three clients read it (the FastApply web app, scout, and the automation backend), and until
// this test nothing guarded it: the API and the worker ran from different branches, and a field
// rename on either would have shipped silently. Adding a field is fine (extend EXPECTED_KEYS);
// renaming, removing or retyping one is a breaking change for those clients and must be a
// deliberate, versioned decision, not a test update.
const test = require('node:test');
const assert = require('node:assert');
const { formatJob } = require('../src/api/routes/jobs');

// job_function .. credentials added in Phase 3 (additive: empty until a job is enriched).
const EXPECTED_KEYS = ['id', 'external_id', 'title', 'department', 'location', 'workplace_type',
  'employment_type', 'is_remote', 'remote_worldwide', 'visa_sponsorship', 'experience_level',
  'job_function', 'occupation', 'skills', 'years_experience_min', 'education_min', 'credentials', 'url',
  'posted_at', 'ats', 'salary', 'company'];
const EXPECTED_SALARY_KEYS = ['min', 'max', 'currency', 'interval', 'min_annual', 'max_annual'];
// employer_id added in Phase 2.5 (additive: the employer behind the board; id stays the board).
// Company facts added 2026-12-14 (additive; null when unknown): migrations/0029.
const EXPECTED_COMPANY_KEYS = ['id', 'employer_id', 'name', 'domain', 'ats_slug', 'logo_url',
  'size', 'headcount', 'industry', 'h1b_sponsor', 'funding_stage', 'funding_total_usd'];
const NO_FACTS = { size: null, headcount: null, industry: null, h1b_sponsor: null, funding_stage: null, funding_total_usd: null };

const row = {
  id: 42, external_id: 'gh-123', title: 'Senior Data Engineer', department: 'Data',
  location: 'New York, NY', workplace_type: 'hybrid', employment_type: 'Full-time',
  is_remote: false, remote_worldwide: false, visa_sponsorship: 'no', experience_level: 'senior',
  url: 'https://boards.greenhouse.io/acme/jobs/123', posted_at: '2026-12-01T00:00:00.000Z', ats: 'greenhouse',
  salary_min: 120000, salary_max: '160000', salary_currency: 'USD', salary_interval: 'year',
  salary_min_annual: '120000', salary_max_annual: 160000,
  company_id: 7, company_name: 'Acme', domain: 'acme.com', ats_slug: 'acme', logo_url: 'https://acme.com/logo.png',
  description: '<p>Build <b>pipelines</b>.</p>',
  // Columns the query returns that must NOT leak into the response.
  raw_data: '{"secret":1}', search_vector: "'data':1", index_dirty_at: null, career_url: 'https://x',
};

test('the job object has exactly the agreed fields, in a stable shape', () => {
  const job = formatJob(row);
  assert.deepEqual(Object.keys(job), EXPECTED_KEYS);
  assert.deepEqual(Object.keys(job.salary), EXPECTED_SALARY_KEYS);
  assert.deepEqual(Object.keys(job.company), EXPECTED_COMPANY_KEYS);
});

test('values map from the row as clients expect', () => {
  const job = formatJob(row);
  assert.equal(job.id, 42);
  assert.equal(job.company.id, 7);
  assert.equal(job.company.name, 'Acme', 'company.name comes from companies.company_name');
  assert.equal(job.company.logo_url, 'https://acme.com/logo.png');
  // salary.min/max are strings whichever engine served the row; the annual copies are numbers.
  assert.strictEqual(job.salary.min, '120000');
  assert.strictEqual(job.salary.max, '160000');
  assert.strictEqual(job.salary.min_annual, 120000);
  assert.strictEqual(job.salary.max_annual, 160000);
});

test('a hydrated row shows the employer: cleaned name, real website, board logo first', () => {
  const hydrated = { ...row, company_name: '0005a0af-b8ae-4a24-9ae3-458109fffbda', domain: 'recruiting.paylocity.com', logo_url: null,
    employer_id: 99, employer_name: 'Woodmans', employer_domain: 'woodmans-food.com', employer_logo_url: 'https://cdn/woodmans.png' };
  const job = formatJob(hydrated);
  assert.deepEqual(job.company, { id: 7, employer_id: 99, name: 'Woodmans', domain: 'woodmans-food.com', ats_slug: 'acme',
    logo_url: 'https://cdn/woodmans.png', ...NO_FACTS });
  assert.equal(formatJob({ ...hydrated, logo_url: 'https://board/own.png' }).company.logo_url, 'https://board/own.png',
    "the board's own logo wins: it is what that board shows");
  // Not hydrated (lookup failed, SQLite): the board's fields, as before 2.5.
  assert.deepEqual(formatJob(row).company, { id: 7, employer_id: null, name: 'Acme', domain: 'acme.com', ats_slug: 'acme',
    logo_url: 'https://acme.com/logo.png', ...NO_FACTS });
});

test('a hydrated row carries the employer\'s company facts', () => {
  const facts = { size_bucket: '1,001-5,000', headcount: 2400, industry: 'Software Development', h1b_sponsor: true,
    funding_stage: 'Series C', funding_total_usd: 120000000 };
  const job = formatJob({ ...row, employer_id: 99, employer_facts: facts });
  assert.deepEqual(
    { size: job.company.size, headcount: job.company.headcount, industry: job.company.industry, h1b_sponsor: job.company.h1b_sponsor,
      funding_stage: job.company.funding_stage, funding_total_usd: job.company.funding_total_usd },
    { size: '1,001-5,000', headcount: 2400, industry: 'Software Development', h1b_sponsor: true, funding_stage: 'Series C', funding_total_usd: 120000000 });
  assert.strictEqual(formatJob({ ...row, employer_facts: { h1b_sponsor: false } }).company.h1b_sponsor, false, 'false is an answer, not unknown');
});

test('missing values come back as the documented defaults, never undefined', () => {
  const job = formatJob({ id: 1, title: 't', url: 'u', ats: 'lever' });
  assert.strictEqual(job.is_remote, false);
  assert.strictEqual(job.remote_worldwide, false);
  assert.strictEqual(job.visa_sponsorship, null);
  assert.strictEqual(job.experience_level, null);
  for (const k of EXPECTED_SALARY_KEYS.filter((k) => k !== 'currency' && k !== 'interval')) {
    assert.strictEqual(job.salary[k], null, `salary.${k}`);
  }
});

test('the description is only included on request, and as plain text', () => {
  assert.equal('description' in formatJob(row), false);
  const withDesc = formatJob(row, true);
  assert.deepEqual(Object.keys(withDesc), [...EXPECTED_KEYS, 'description']);
  assert.ok(!/[<>]/.test(withDesc.description), 'HTML is stripped');
  assert.match(withDesc.description, /Build\s+pipelines/);
  assert.strictEqual(formatJob({ ...row, description: null }, true).description, null);
});

test('Phase 3 enrichment fields: empty values before enrichment, typed values after', () => {
  const empty = formatJob(row);
  assert.deepEqual([empty.job_function, empty.occupation, empty.skills, empty.years_experience_min, empty.education_min, empty.credentials],
    [null, null, [], null, null, []]);
  const job = formatJob({ ...row, job_function: 'Data & AI', occupation_id: 9, occupation_label: 'data engineer', occupation_isco08: '2511',
    skill_names: ['Python', 'SQL'], years_experience_min: 5, education_min: 'bachelor', credentials: ['AWS Certified'] });
  assert.equal(job.job_function, 'Data & AI');
  assert.deepEqual(job.occupation, { id: 9, label: 'data engineer', isco08: '2511' });
  assert.deepEqual(job.skills, ['Python', 'SQL']);
  assert.strictEqual(job.years_experience_min, 5);
  assert.equal(job.education_min, 'bachelor');
  assert.deepEqual(job.credentials, ['AWS Certified']);
});
