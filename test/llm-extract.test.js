'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseExtraction, postingText, buildMessages, amountInQuote, quoteFound, extractJob, MAX_CHARS } = require('../src/enrich/llm-extract');

const TEXT = 'Senior Backend Engineer. We build payments. Requirements: 5+ years of Python and PostgreSQL. '
  + 'Nice to have: Kubernetes. The base salary range for this role is $150,000 - $180,000 per year. '
  + 'We are unable to sponsor visas. Remote within the US.';

const answer = (over = {}) => JSON.stringify({
  salary: { min: 150000, max: 180000, currency: 'USD', interval: 'yearly', quote: 'The base salary range for this role is $150,000 - $180,000 per year' },
  experience_level: 'senior', years_experience_min: 5, visa_sponsorship: 'no', visa_quote: 'We are unable to sponsor visas',
  workplace: 'remote', remote_scope: 'restricted', remote_countries: ['us'], employment_type: 'full_time',
  job_function: 'Software Engineering', occupation: { title: 'Software developer', isco08: '2512' },
  key_skills: [{ name: 'Python', required: true, years: 5 }, { name: 'PostgreSQL', required: true }, { name: 'Kubernetes', required: false }, { name: 'python' }],
  ...over,
});

test('a good answer passes every field', () => {
  const { fields: f, issues } = parseExtraction(answer(), TEXT);
  assert.deepEqual(issues, []);
  assert.deepEqual([f.salary.min, f.salary.max, f.salary.currency, f.salary.interval], [150000, 180000, 'USD', 'yearly']);
  assert.equal(f.experience_level, 'senior');
  assert.equal(f.years_experience_min, 5);
  assert.equal(f.visa_sponsorship, 'no');
  assert.deepEqual(f.remote_countries, ['US']);
  assert.deepEqual(f.occupation, { title: 'Software developer' }, 'v1 answers still read; the ISCO code is not kept');
  assert.deepEqual(f.key_skills.map((k) => [k.name, k.required]), [['Python', true], ['PostgreSQL', true], ['Kubernetes', false]], 'case-insensitive duplicate dropped');
});

test('an invented salary is dropped: quote not in the posting', () => {
  const { fields, issues } = parseExtraction(answer({ salary: { min: 200000, max: 250000, currency: 'USD', interval: 'yearly', quote: 'Pay is $200,000 to $250,000' } }), TEXT);
  assert.equal(fields.salary, null);
  assert.deepEqual(issues, ['salary:quote-not-in-text']);
  assert.equal(fields.experience_level, 'senior', 'other fields survive');
});

test('a real quote with a wrong amount is dropped', () => {
  const { fields, issues } = parseExtraction(answer({ salary: { min: 160000, max: 180000, currency: 'USD', interval: 'yearly', quote: 'The base salary range for this role is $150,000 - $180,000 per year' } }), TEXT);
  assert.equal(fields.salary, null);
  assert.deepEqual(issues, ['salary:amount-not-in-quote']);
});

test('salary sanity: min > max, bad interval, implausible hourly amount', () => {
  const q = 'The base salary range for this role is $150,000 - $180,000 per year';
  assert.deepEqual(parseExtraction(answer({ salary: { min: 180000, max: 150000, currency: 'USD', interval: 'yearly', quote: q } }), TEXT).issues, ['salary:min>max']);
  assert.deepEqual(parseExtraction(answer({ salary: { min: 150000, max: 180000, currency: 'USD', interval: 'per sprint', quote: q } }), TEXT).issues, ['salary:interval']);
  assert.deepEqual(parseExtraction(answer({ salary: { min: 150000, max: 180000, currency: 'USD', interval: 'hourly', quote: q } }), TEXT).issues, ['salary:implausible']);
});

test('visa yes needs a quote from the posting; visa no does not', () => {
  const r = parseExtraction(answer({ visa_sponsorship: 'yes', visa_quote: 'We sponsor H-1B visas' }), TEXT);
  assert.equal(r.fields.visa_sponsorship, null);
  assert.ok(r.issues.includes('visa:quote-not-in-text'));
  assert.equal(parseExtraction(answer({ visa_quote: null }), TEXT).fields.visa_sponsorship, 'no');
});

test('enums outside the allowed lists become null; remote fields only for remote jobs', () => {
  const { fields: f, issues } = parseExtraction(answer({ experience_level: 'ninja', job_function: 'Wizardry', workplace: 'onsite', occupation: { title: 'Dev', isco08: '25' } }), TEXT);
  assert.equal(f.experience_level, null);
  assert.equal(f.job_function, null);
  assert.equal(f.remote_scope, null);
  assert.deepEqual(f.remote_countries, []);
  assert.ok(issues.includes('job_function:unknown'));
});

test('fenced or chatty JSON is still read; garbage is reported', () => {
  assert.equal(parseExtraction('```json\n' + answer() + '\n```', TEXT).fields.experience_level, 'senior');
  assert.equal(parseExtraction('Here you go: ' + answer(), TEXT).fields.experience_level, 'senior');
  assert.deepEqual(parseExtraction('not json', TEXT), { fields: null, issues: ['unparseable'] });
});

test('amounts are found in quotes across thousands separators and k suffixes', () => {
  assert.ok(amountInQuote(85000, '€85.000 – €95.000 per year'));
  assert.ok(amountInQuote(85000, 'SEK 85 000 per month'));
  assert.ok(amountInQuote(85000, '$85k-$95k'));
  assert.ok(amountInQuote(1250000, '¥1,250,000'));
  assert.ok(amountInQuote(42.5, '$42.50/hr'));
  assert.ok(!amountInQuote(90000, '$85,000'));
  assert.ok(quoteFound('base  salary RANGE for this role', TEXT));
  assert.ok(!quoteFound('$1', TEXT), 'too short to count');
});

test('long postings keep the head and the tail; HTML is stripped', () => {
  const long = '<p>' + 'a'.repeat(20000) + '</p><p>Salary: $99,000</p>';
  const t = postingText({ description: long });
  assert.ok(t.length <= MAX_CHARS + 10);
  assert.ok(t.endsWith('Salary: $99,000'));
  assert.ok(!t.includes('<p>'));
  const msgs = buildMessages({ title: 'Nurse', company_name: 'Acme', location: 'Oslo', description: 'Hello' });
  assert.match(msgs[1].content, /Title: Nurse\nCompany: Acme\nLocation: Oslo/);
});

test('extractJob wires the client to the parser', async () => {
  const llm = { chat: async ({ model, json }) => ({ content: answer(), usage: { prompt_tokens: 10, completion_tokens: 5 }, costUsd: 0.001, model, json }) };
  const r = await extractJob(llm, { title: 'Senior Backend Engineer', description: TEXT }, { model: 'qwen-flash' });
  assert.equal(r.fields.salary.max, 180000);
  assert.equal(r.model, 'qwen-flash');
  assert.equal(r.promptVersion, 'extract-v2');
});

test('escaped and double-escaped HTML becomes plain text, so real quotes are found', () => {
  const { htmlToText } = require('../src/utils/html');
  const stored = 'This is in line with a&amp;nbsp;&lt;strong&gt;£40,000 base salary&lt;/strong&gt;&amp;nbsp;plus bonus. Pay: $18&#8211;$23/hour &amp;mdash; Göteborg';
  const t = htmlToText(stored);
  assert.equal(t, 'This is in line with a £40,000 base salary plus bonus. Pay: $18–$23/hour — Göteborg');
  assert.ok(quoteFound('This is in line with a £40,000 base salary', postingText({ description: stored })));
  assert.equal(htmlToText('<p>Plain &lt;5 years&gt;</p>'), 'Plain <5 years>');
});

test('a one-element list answer is unwrapped; a no-figure salary is simply null', () => {
  assert.equal(parseExtraction(`[${answer()}]`, TEXT).fields.experience_level, 'senior');
  const r = parseExtraction(answer({ salary: { min: null, max: null, currency: 'USD', interval: 'hourly', quote: 'Competitive hourly rate' } }), TEXT);
  assert.equal(r.fields.salary, null);
  assert.deepEqual(r.issues, []);
});

test('v2 answers: two skill lists, credentials, education, occupation as a title', () => {
  const v2 = JSON.stringify({
    salary: null, experience_level: 'lead', years_experience_min: 2, education_min: 'high_school',
    credentials: ['CDL Class A', 'cdl class a', 'Forklift certification'], visa_sponsorship: null, visa_quote: null,
    workplace: 'onsite', remote_scope: null, remote_countries: [], employment_type: 'full_time',
    job_function: 'Transportation & Driving', occupation: 'Heavy truck driver',
    skills_required: ['Route planning', 'Vehicle inspection', 'route planning'], skills_preferred: ['Hazmat handling'],
  });
  const { fields: f, issues } = parseExtraction(v2, TEXT);
  assert.deepEqual(issues, []);
  assert.equal(f.education_min, 'high_school');
  assert.deepEqual(f.credentials, ['CDL Class A', 'Forklift certification'], 'duplicates dropped case-insensitively');
  assert.deepEqual(f.occupation, { title: 'Heavy truck driver' });
  assert.deepEqual(f.key_skills, [
    { name: 'Route planning', required: true }, { name: 'Vehicle inspection', required: true }, { name: 'Hazmat handling', required: false }]);
  assert.equal(parseExtraction(JSON.stringify({ ...JSON.parse(v2), education_min: 'phd' }), TEXT).fields.education_min, null);
});
