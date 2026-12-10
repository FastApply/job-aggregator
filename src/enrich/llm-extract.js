'use strict';
/**
 * One LLM call per job that reads the posting and returns every enrichment field at once:
 * salary, seniority, years of experience, visa, workplace and remote scope, employment type,
 * job function, occupation (ISCO-08) and key skills.
 *
 * One call, not one per field: the description is most of the cost, and paying for it once is
 * what makes a 6M-job backfill affordable. Adding a field later means paying for the backfill
 * again, so the schema here is meant to be complete.
 *
 * Trust rules, enforced in parseExtraction() rather than hoped for in the prompt:
 * - Every field is validated on its own; one bad field drops that field, not the whole answer.
 * - Salary and visa = "yes" must come with a quote, and the quote must really appear in the
 *   posting text we sent (after whitespace/case normalisation). A salary the model cannot point
 *   to is dropped. This is the main guard against invented numbers.
 * - Salary amounts must appear inside their own quote, and pass the same per-interval
 *   plausibility ceiling the rest of the pipeline uses (src/utils/salary.js).
 */
const { htmlToText } = require('../utils/html');
const { annualiseSalary } = require('../utils/salary');

const PROMPT_VERSION = 'extract-v1';

// The posting text is capped so one giant page cannot blow the budget. Pay and benefits usually
// sit near the end, so the cap keeps the head and the tail and drops the middle.
const MAX_CHARS = 12000;
const HEAD_CHARS = 8500;

const EXPERIENCE = ['internship', 'entry', 'mid', 'senior', 'lead', 'executive'];
const WORKPLACE = ['remote', 'hybrid', 'onsite'];
const EMPLOYMENT = ['full_time', 'part_time', 'contract', 'temporary', 'internship', 'volunteer'];
const INTERVALS = ['hourly', 'daily', 'weekly', 'monthly', 'yearly'];
const JOB_FUNCTIONS = [
  'Software Engineering', 'Data & AI', 'Product Management', 'Design', 'IT & Infrastructure', 'Security',
  'Sales', 'Marketing', 'Customer Service', 'Operations & Logistics', 'Finance & Accounting', 'HR & Recruiting',
  'Legal', 'Healthcare', 'Education', 'Engineering (non-software)', 'Manufacturing & Trades', 'Construction',
  'Retail & Hospitality', 'Transportation & Driving', 'Administrative', 'Science & Research',
  'Media & Communications', 'Consulting & Strategy', 'Executive Management', 'Other',
];

const SYSTEM = `You extract structured facts from one job posting. Reply with ONE JSON object and nothing else.
Use null whenever the posting does not say. Never guess salary or visa facts.

{
 "salary": null | {"min": number|null, "max": number|null, "currency": "ISO 4217 code", "interval": ${INTERVALS.map((v) => `"${v}"`).join('|')}, "quote": "exact text from the posting that states the pay"},
 "experience_level": ${EXPERIENCE.map((v) => `"${v}"`).join('|')}|null,
 "years_experience_min": integer|null,
 "visa_sponsorship": "yes"|"no"|null,
 "visa_quote": "exact text from the posting about visas or work authorization"|null,
 "workplace": ${WORKPLACE.map((v) => `"${v}"`).join('|')}|null,
 "remote_scope": "worldwide"|"restricted"|null,
 "remote_countries": ["ISO 3166-1 alpha-2 codes where remote work is allowed"],
 "employment_type": ${EMPLOYMENT.map((v) => `"${v}"`).join('|')}|null,
 "job_function": one of ${JSON.stringify(JOB_FUNCTIONS)},
 "occupation": {"title": "standard occupation name in English", "isco08": "4-digit ISCO-08 unit group code"},
 "key_skills": [{"name": "skill in English, short canonical form", "required": true|false, "years": integer|null}]
}

Rules:
- salary: only pay for THIS job stated in the posting. Numbers as plain numbers (85000, not "85k"). Ignore equity, bonus-only and benefits figures. The quote must be copied exactly, in the posting's language.
- experience_level: from the title and stated requirements. Senior/Staff = senior; Lead/Principal/Head/Manager of a team = lead; Director/VP/C-level = executive; Junior/Graduate/I = entry.
- visa_sponsorship: "yes" only if the posting says it sponsors or supports visas or work permits; "no" only if it says it does not, or requires existing authorization with no sponsorship. Otherwise null.
- workplace/remote_scope: "worldwide" only if remote from anywhere with no country or region limit.
- key_skills: 5 to 15 concrete skills, tools, technologies, certifications or domain knowledge the job needs. No soft traits like "team player". required=false for "nice to have"/"preferred".
- Write skills and occupation in English even when the posting is in another language.`;

const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// Already-clean text (e.g. from scripts/export-live-jobs.js) capped the same way.
function capText(text) {
  const t = String(text || '');
  if (t.length <= MAX_CHARS) return t;
  return `${t.slice(0, HEAD_CHARS)} […] ${t.slice(t.length - (MAX_CHARS - HEAD_CHARS))}`;
}

function postingText(job) {
  return capText(htmlToText(job.description));
}

function buildMessages(job, text = postingText(job)) {
  const head = [
    `Title: ${job.title || ''}`,
    (job.company_name || job.company) ? `Company: ${job.company_name || job.company}` : null, // eval rows | export rows
    job.location ? `Location: ${job.location}` : null,
  ].filter(Boolean).join('\n');
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `${head}\n\nPosting:\n${text}` },
  ];
}

// Quotes are compared on letters and digits only, so the model's small spacing, punctuation or
// currency-symbol slips do not fail a genuine quote, while an invented sentence still does.
const norm = (s) => String(s || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '');
const quoteFound = (quote, text) => {
  const q = norm(quote);
  return q.length >= 4 && norm(text).includes(q);
};
// "85,000", "85.000", "85 000" and "85k" in a quote all count as containing 85000.
function amountInQuote(n, quote) {
  const digits = String(quote).replace(/(\d)[\s,.'’](?=\d{3}\b)/g, '$1');
  const nums = (digits.match(/\d+(?:\.\d+)?\s*[kK]?/g) || [])
    .map((t) => (/[kK]$/.test(t.trim()) ? parseFloat(t) * 1000 : parseFloat(t)));
  return nums.some((x) => Math.abs(x - n) < 0.01 * Math.max(1, n));
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const oneOf = (v, list) => (list.includes(v) ? v : null);

function parseJson(content) {
  if (!content) return null;
  const cleaned = String(content).replace(/```(?:json)?/gi, '').trim();
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const m = cleaned.match(/\[[\s\S]*\]|\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

/**
 * Validate a model answer against the posting text that was sent.
 * Returns { fields, issues }: fields hold only values that passed; issues name what was dropped.
 */
function parseExtraction(content, text) {
  let o = parseJson(content);
  // Some models wrap the object in a one-element list.
  if (Array.isArray(o) && o.length === 1) o = o[0];
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { fields: null, issues: ['unparseable'] };
  const issues = [];
  const f = {};

  // Salary
  f.salary = null;
  if (o.salary && typeof o.salary === 'object') {
    const s = o.salary;
    const min = num(s.min), max = num(s.max);
    const interval = oneOf(String(s.interval || '').toLowerCase(), INTERVALS);
    const currency = /^[A-Z]{3}$/.test(String(s.currency || '').toUpperCase()) ? String(s.currency).toUpperCase() : null;
    const amounts = [min, max].filter((v) => v !== null);
    if (!amounts.length) { /* "competitive pay" with no figure: no salary, not an error */ }
    else if (amounts.some((v) => !Number.isFinite(v) || v <= 0)) issues.push('salary:amount');
    else if (min !== null && max !== null && min > max) issues.push('salary:min>max');
    else if (!interval) issues.push('salary:interval');
    else if (!currency) issues.push('salary:currency');
    else if (!quoteFound(s.quote, text)) issues.push('salary:quote-not-in-text');
    else if (!amounts.every((v) => amountInQuote(v, s.quote))) issues.push('salary:amount-not-in-quote');
    else if (amounts.some((v) => annualiseSalary(v, interval) === null)) issues.push('salary:implausible');
    else f.salary = { min, max, currency, interval, quote: squash(s.quote) };
  }

  f.experience_level = oneOf(o.experience_level, EXPERIENCE);
  const yrs = num(o.years_experience_min);
  f.years_experience_min = Number.isInteger(yrs) && yrs >= 0 && yrs <= 40 ? yrs : null;

  // Visa: "yes" needs proof; "no" is the safe direction and is kept without a quote.
  f.visa_sponsorship = oneOf(o.visa_sponsorship, ['yes', 'no']);
  if (f.visa_sponsorship === 'yes' && !quoteFound(o.visa_quote, text)) {
    issues.push('visa:quote-not-in-text');
    f.visa_sponsorship = null;
  }

  f.workplace = oneOf(o.workplace, WORKPLACE);
  f.remote_scope = f.workplace === 'remote' ? oneOf(o.remote_scope, ['worldwide', 'restricted']) : null;
  f.remote_countries = f.workplace === 'remote' && Array.isArray(o.remote_countries)
    ? [...new Set(o.remote_countries.map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)))]
    : [];
  f.employment_type = oneOf(o.employment_type, EMPLOYMENT);
  f.job_function = oneOf(o.job_function, JOB_FUNCTIONS);
  if (o.job_function && !f.job_function) issues.push('job_function:unknown');

  const occ = o.occupation && typeof o.occupation === 'object' ? o.occupation : {};
  const isco = String(occ.isco08 || '').trim();
  f.occupation = {
    title: squash(occ.title).slice(0, 120) || null,
    isco08: /^\d{4}$/.test(isco) ? isco : null,
  };
  if (occ.isco08 && !f.occupation.isco08) issues.push('occupation:isco');

  const seen = new Set();
  f.key_skills = (Array.isArray(o.key_skills) ? o.key_skills : [])
    .map((k) => (typeof k === 'string' ? { name: k } : k || {}))
    .map((k) => ({ name: squash(k.name).slice(0, 80), required: k.required !== false, years: Number.isInteger(num(k.years)) && num(k.years) <= 40 ? num(k.years) : null }))
    .filter((k) => k.name && !seen.has(k.name.toLowerCase()) && seen.add(k.name.toLowerCase()))
    .slice(0, 20);
  if (!f.key_skills.length) issues.push('skills:none');

  return { fields: f, issues };
}

/** Extract one job. Returns { fields, issues, usage, costUsd, model, promptVersion, raw }; raw is the model's text, for audit. */
async function extractJob(llm, job, { model, maxTokens = 900 } = {}) {
  const text = postingText(job);
  const { content, usage, costUsd } = await llm.chat({ model, messages: buildMessages(job, text), json: true, maxTokens });
  const { fields, issues } = parseExtraction(content, `${job.title || ''} ${job.location || ''} ${text}`);
  return { fields, issues, usage, costUsd, model, promptVersion: PROMPT_VERSION, raw: content };
}

module.exports = {
  extractJob, buildMessages, parseExtraction, postingText, capText, quoteFound, amountInQuote,
  PROMPT_VERSION, JOB_FUNCTIONS, EXPERIENCE, MAX_CHARS,
};
