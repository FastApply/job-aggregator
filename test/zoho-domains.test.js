const test = require('node:test');
const assert = require('node:assert/strict');
const zoho = require('../src/adapters/zoho');

test('a Zoho board on a .sa or .uk host is found', async (t) => {
  const page = `<input type="hidden" id="jobs" value="[{&#34;id&#34;:&#34;7&#34;,&#34;Posting_Title&#34;:&#34;Site Engineer&#34;,&#34;Job_Description&#34;:&#34;${'x'.repeat(700)}&#34;}]">`;
  for (const tld of ['sa', 'uk']) {
    const real = global.fetch;
    global.fetch = async (url) => (new URL(url).hostname === `acme.zohorecruit.${tld}`
      ? { ok: true, status: 200, text: async () => page } : { ok: false, status: 404, text: async () => '' });
    t.after(() => { global.fetch = real; });
    const { jobs } = await zoho.fetchJobs('acme');
    global.fetch = real;
    assert.deepEqual(jobs.map((j) => [j.external_id, j.title]), [['zoho_7', 'Site Engineer']]);
  }
});
