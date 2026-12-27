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
