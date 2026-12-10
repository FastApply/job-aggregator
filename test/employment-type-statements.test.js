const test = require('node:test');
const assert = require('node:assert/strict');
const { extractEmploymentType } = require('../src/utils/extract');

// FastApply owner, 2026-12-10, from a feed card: the description was read for the word, not for a
// statement about the job. Texts below are ExxonMobil's live feed, 2026-12-10.
test("a benefit, a duty or a requirement is not the job's type", () => {
  const exxonBenefits =
    'Flexibility around when and where you work, as well as longer-term programs such as leaves of absence and part-time work. Comprehensive medical, dental, and vision plans.';
  assert.equal(extractEmploymentType('Senior Advisor, State Government Relations (Channahon, IL, US, 60410)', exxonBenefits), null);
  assert.equal(
    extractEmploymentType('Payroll Advisor - Associate (Buenos Aires, Capital Federal, AR, C1107CBE)', 'Preference experience internship or professional experience in payroll, HR operations.'),
    null
  );
  assert.equal(extractEmploymentType('Mechanical Integrity Engineer', 'Conduct basic integrity assessments (e.g., FFS, rerates, temporary repairs).'), null);
  assert.equal(
    extractEmploymentType('Freight Trading Analyst, Asset Book', 'Analyze time charter, voyage charter, and other freight contract opportunities to support portfolio management.'),
    null
  );
  assert.equal(extractEmploymentType('Procurement Contract Management Specialist - Associate', 'Negotiate contract term and pricing with suppliers.'), null);
  assert.equal(extractEmploymentType('Nurse', 'We offer flexible arrangements, including part-time positions for those who want them.'), null);
});

test("a title's word and a statement about the job still count", () => {
  assert.equal(extractEmploymentType('Part-Time Cashier', ''), 'Part-time');
  assert.equal(extractEmploymentType('2027 Research Lab Technician Internship', ''), 'Internship');
  assert.equal(extractEmploymentType('Summer Intern, Finance', ''), 'Internship');
  assert.equal(extractEmploymentType('Data Analyst (Contract)', ''), 'Contract');
  assert.equal(extractEmploymentType('Recruiter, Commercial (12-Month Contract)', ''), 'Contract');
  assert.equal(extractEmploymentType('Senior Zip System Specialist(Contract Role)', ''), 'Contract');
  assert.equal(extractEmploymentType('Analyst', 'This is a part-time position, 20 hours a week.'), 'Part-time');
  assert.equal(extractEmploymentType('Analyst', 'Employment Type: Full-time'), 'Full-time');
  assert.equal(extractEmploymentType('Analyst', 'Job Type\nFull-time'), 'Full-time');
  assert.equal(extractEmploymentType('Analyst', 'London\nFull time · Hybrid\n\nAbout us'), 'Full-time');
  assert.equal(extractEmploymentType('Analyst', 'The role is full-time and based in Leeds.'), 'Full-time');
  assert.equal(extractEmploymentType('Analyst', 'Hired on a temporary basis to cover parental leave.'), 'Temporary');
  assert.equal(extractEmploymentType('Analyst', 'This is a paid internship for students.'), 'Internship');
  assert.equal(extractEmploymentType('Buyer', 'Contract length: 6 months.'), 'Contract');
  // ExxonMobil's own wording, 2026-12-10.
  assert.equal(extractEmploymentType('Tax Analyst', 'The role will be based in Bangalore and is a full-time office-based position.'), 'Full-time');
  assert.equal(extractEmploymentType('Accounting Analyst', '• Ability to work full time (40 hours/week)'), 'Full-time');
  assert.equal(
    extractEmploymentType('Electrician', 'All applicants who receive an offer of employment must be eligible to work in Canada on a regular full-time basis.'),
    'Full-time'
  );
  assert.equal(extractEmploymentType('Buyer', 'An exciting contract opportunity with a global brand.'), 'Contract');
});

test('a page that names full-time and states nothing else is full-time, as before', () => {
  // GitLab's benefits heading, 2026-12-10.
  assert.equal(extractEmploymentType('Backend Engineer', 'How GitLab Supports Full-Time Employees\n• Benefits to support your health'), 'Full-time');
  // A statement about this job wins over another employee's type.
  assert.equal(extractEmploymentType('Barista', 'This is a part-time role. Full-time employees are eligible for our bonus plan.'), 'Part-time');
  assert.equal(extractEmploymentType('Store Manager', 'Join us. Part-time employees are eligible for our bonus plan.'), null);
});

test('words in a title that are not a type', () => {
  assert.equal(extractEmploymentType('Internal Auditor', ''), null);
  assert.equal(extractEmploymentType('Customer Team Member - Co-op Food', ''), null);
  assert.equal(extractEmploymentType('Temporary Works Engineer', ''), null);
});

// The stored rows: a guessed type is re-read once; a type the ATS sent stays.
test('the repair re-reads a guessed type and leaves an ATS type alone', () => {
  const { reread } = require('../scripts/backfill-employment-type-statements');
  const exxon = '<p>Longer-term programs such as leaves of absence and part-time work.</p>';
  assert.equal(reread({ title: 'Facilities Engineer', employment_type: 'Part-time', description: exxon }), '');
  // The ATS said Full-time; the old guess would have said Part-time: not a guess, stays.
  assert.equal(reread({ title: 'Facilities Engineer', employment_type: 'Full-time', description: exxon }), null);
  // Set from the ATS by the feed: never read.
  assert.equal(reread({ title: 'Facilities Engineer', employment_type: 'Part-time', ats_facts_at: new Date(), description: exxon }), null);
  // Still right: unchanged.
  assert.equal(reread({ title: 'Part-Time Cashier', employment_type: 'Part-time', description: '<p>Join us.</p>' }), null);
  assert.equal(reread({ title: 'Software Engineer Intern', employment_type: 'Full-time', description: '<p>A full-time summer role.</p>' }), 'Internship');
});
