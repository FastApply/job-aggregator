const test = require('node:test');
const assert = require('node:assert/strict');
const { candidateOf } = require('../scripts/resolve-embedded-boards');

test('a custom careers host is the Teamtailor or Recruitee board; the platform host is the mapper\'s', () => {
  assert.deepEqual(candidateOf('teamtailor', 'https://jobs.wise.se/jobs/8822504-x/applications/new'), { key: 'jobs.wise.se' });
  assert.equal(candidateOf('teamtailor', 'https://acme.teamtailor.com/jobs/1'), null);
  assert.deepEqual(candidateOf('recruitee', 'https://werkenbijkabouterhuis.nl/o/business-controller/c/new'), { key: 'werkenbijkabouterhuis.nl' });
  assert.equal(candidateOf('recruitee', 'https://acme.recruitee.com/o/x'), null);
});

test('successfactors: a site is keyed by host, the older portal by host and company id', () => {
  assert.deepEqual(candidateOf('successfactors', 'https://careers.capgemini.com/job/Paris-Dev/123/'), { key: 'careers.capgemini.com' });
  assert.deepEqual(candidateOf('successfactors', 'https://career5.successfactors.eu/career?career_job_req_id=39497&career_ns=job_listing&company=BoehringerPRD'),
    { key: 'career5.successfactors.eu/BoehringerPRD' });
  assert.equal(candidateOf('successfactors', 'https://career5.successfactors.eu/sfcareer/jobreqcareer?jobId=1'), null);
});

test('greenhouse needs the job id from the link; paylocity the job number', () => {
  assert.deepEqual(candidateOf('greenhouse', 'https://10pearls.com/careers-dc-jobs/?gh_jid=4633367005'),
    { key: '10pearls.com', sample: { url: 'https://10pearls.com/careers-dc-jobs/?gh_jid=4633367005', id: '4633367005' } });
  assert.equal(candidateOf('greenhouse', 'https://10pearls.com/careers'), null);
  assert.equal(candidateOf('greenhouse', 'https://boards.greenhouse.io/acme/jobs/1?gh_jid=1'), null);
  assert.deepEqual(candidateOf('paylocity', 'https://recruiting.paylocity.com/Recruiting/Jobs/Details/4755543').sample.id, '4755543');
  assert.equal(candidateOf('paylocity', 'https://recruiting.paylocity.com/recruiting/jobs/All/4a9bb0cf-6dc2-41e5-b60a-1a5416da50d0'), null);
});

test('the small platforms: only links that name no board are candidates', () => {
  assert.equal(candidateOf('apploi', 'https://apply-jobs.apploi.com/job/1369893').sample.id, '1369893');
  assert.equal(candidateOf('apploi', 'https://apply-jobs.apploi.com/job/1269090/thewillowsatgretna/social-services-director'), null);
  assert.equal(candidateOf('jobscore', 'https://careers.jobscore.com/apply_flow/applications/go?job_id=cA30HHEwLhP5K-9mqJS_tM').sample.id, 'cA30HHEwLhP5K-9mqJS_tM');
  assert.equal(candidateOf('jobscore', 'https://careers.jobscore.com/careers/blossom/jobs/senior-ai-engineer-cXAt'), null);
  // tal.net: one candidate per tenant portal; the posting id picks the board among that portal's.
  assert.deepEqual(candidateOf('tal-net', 'https://lek.tal.net/vx/appcentre-2/candidate/so/pm/1/pl/6/opp/4201-Analyst/en-GB'),
    { key: 'lek/appcentre-2', sample: { url: 'https://lek.tal.net/vx/appcentre-2/candidate/so/pm/1/pl/6/opp/4201-Analyst/en-GB', id: '4201' } });
  assert.equal(candidateOf('tal-net', 'https://bankcampuscareers.tal.net/candidate/so/pm/1/pl/2/opp/77').key, 'bankcampuscareers/-');
  assert.equal(candidateOf('tal-net', 'https://lek.tal.net/candidate/jobboard/vacancy/1/adv/'), null);
  assert.deepEqual(candidateOf('gr8people', 'https://careers.teradata.com/jobs/221167/x/apply'), { key: 'careers.teradata.com' });
  assert.equal(candidateOf('gr8people', 'https://carriernoam.workgr8.com/jobs/1/x'), null);
  assert.equal(candidateOf('gr8people', 'https://troweprice.gr8people.com/jobs/1/x'), null);
});
