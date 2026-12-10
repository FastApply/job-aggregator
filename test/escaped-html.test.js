'use strict';
// Greenhouse's board API and Teamtailor's RSS feed deliver job HTML escaped ("&lt;p&gt;"). Stored
// as is, the API served visible tags in `description` and escaped markup in `description_html`.
const test = require('node:test');
const assert = require('node:assert/strict');
const { unescapeHtmlOnce, stripHtml } = require('../src/utils/html');
const greenhouse = require('../src/adapters/greenhouse');
const teamtailor = require('../src/adapters/teamtailor');
const { formatJob } = require('../src/api/routes/jobs');

const ESCAPED = '&lt;h2&gt;Who we are&lt;/h2&gt;\n&lt;p&gt;Pay: $140,000&amp;nbsp;&amp;mdash; R&amp;amp;D &amp;lt;5 people&lt;/p&gt;&lt;a href=&quot;https://x.co&quot;&gt;Apply&lt;/a&gt;';

test('one layer of escaping is undone; entities inside the HTML stay entities', () => {
  assert.equal(unescapeHtmlOnce(ESCAPED),
    '<h2>Who we are</h2>\n<p>Pay: $140,000&nbsp;&mdash; R&amp;D &lt;5 people</p><a href="https://x.co">Apply</a>');
});

test('real HTML, plain text and empty values are left alone', () => {
  const real = '<p>Teams of &lt;5 people &amp; more</p>';
  assert.equal(unescapeHtmlOnce(real), real);
  assert.equal(unescapeHtmlOnce('Salary &lt; 50k and R&amp;D'), 'Salary &lt; 50k and R&amp;D', 'no escaped tags: untouched');
  assert.equal(unescapeHtmlOnce(null), null);
  assert.equal(unescapeHtmlOnce(''), '');
});

test('greenhouse stores real HTML', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ jobs: [
    { id: 1, title: 'Engineer', content: ESCAPED, absolute_url: 'https://x/1', location: { name: 'Toronto' } },
    { id: 2, title: 'No content', absolute_url: 'https://x/2' },
  ] })));
  const { jobs } = await greenhouse.fetchJobs('stripe');
  assert.match(jobs[0].description, /^<h2>Who we are<\/h2>/);
  assert.equal(jobs[1].description, null);
});

test('teamtailor: an XML-escaped description is unescaped, a CDATA one is kept', async (t) => {
  const item = (desc, i) => `<item><title>Job ${i}</title><guid>g${i}</guid><link>https://acme.teamtailor.com/jobs/${i}</link><description>${desc}</description></item>`;
  t.mock.method(globalThis, 'fetch', async () => new Response(`<rss><channel>${item('&lt;p&gt;Hej &amp;amp; v&amp;auml;lkommen&lt;/p&gt;', 1)}${item('<![CDATA[<p>Real &amp; HTML</p>]]>', 2)}</channel></rss>`));
  const { jobs } = await teamtailor.fetchJobs('acme');
  assert.equal(jobs[0].description, '<p>Hej &amp; v&auml;lkommen</p>');
  assert.equal(jobs[1].description, '<p>Real &amp; HTML</p>');
});

test('the API serves clean text and real HTML for rows stored escaped', () => {
  const job = formatJob({ id: 1, title: 't', url: 'u', ats: 'greenhouse', description: ESCAPED }, true);
  assert.ok(!/<\/?[a-z]/i.test(job.description), `no tags in plain text: ${job.description}`);
  assert.match(job.description, /R&D <5 people/, 'escaped prose decodes to the characters it stands for');
  assert.match(job.description, /^Who we are/);
  assert.equal(job.description, stripHtml(unescapeHtmlOnce(ESCAPED)));
});
