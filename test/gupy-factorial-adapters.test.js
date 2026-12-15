'use strict';
/**
 * Gupy and Factorial: the offline parts. Fixtures trimmed from pages read 2026-12-15:
 * renner.gupy.io (board + /jobs/12851053), gobik.factorial.com (board + one posting) and
 * careers.factorial.com (a posting with pay and a JobPosting JSON-LD).
 */
process.env.GUPY_GAP_MS = '0';
process.env.FACTORIAL_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const gupy = require('../src/adapters/gupy');
const factorial = require('../src/adapters/factorial');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const html = (b, status = 200, headers = {}) => new Response(b, { status, headers: { 'content-type': 'text/html', ...headers } });
async function withFetch(fn, body) {
  const real = global.fetch;
  global.fetch = fn;
  try { return await body(); } finally { global.fetch = real; }
}

// ---- Gupy -------------------------------------------------------------------------------------

test('gupy: the slug is the subdomain; vendor hosts are not boards', () => {
  assert.equal(gupy.slugOf('https://Renner.gupy.io/jobs/12851053?jobBoardSource=gupy_public_page'), 'renner');
  assert.equal(gupy.slugOf('renner'), 'renner');
  assert.equal(gupy.careerUrl('renner'), 'https://renner.gupy.io/');
  for (const bad of ['https://portal.gupy.io/', 'www', 'a b', '']) assert.throws(() => gupy.slugOf(bad), /HTTP 404/);
});

test('gupy: the board lists its jobs with place and workplace; talent pools are dropped', () => {
  const b = gupy.parseBoard(fixture('gupy-board.html'));
  assert.equal(b.company.name, 'Lojas Renner S.A.');
  assert.match(b.company.logo, /^https:\/\/attachments\.gupy\.io\//);
  assert.deepEqual(b.rows.map((r) => r.id), ['12851053', '12908438', '13022766']);
  const r = b.rows[0];
  assert.equal(r.title, 'Analista de Abastecimento I');
  assert.equal(r.location, 'Porto Alegre, Rio Grande do Sul, Brazil');
  assert.equal(r.workplace, 'hybrid');
  assert.equal(b.rows[2].workplace, 'onsite');
  assert.equal(gupy.parseBoard('<html>no data</html>'), null);
});

test('gupy: the posting page gives the whole text under its headings, and the date', () => {
  const row = gupy.parseBoard(fixture('gupy-board.html')).rows[0];
  const job = gupy.parseJob(fixture('gupy-job.html'));
  assert.equal(job.status, 'published');
  const j = gupy.toJob(row, 'renner', job);
  assert.equal(j.external_id, 'gupy_12851053');
  assert.equal(j.url, 'https://renner.gupy.io/jobs/12851053');
  assert.equal(j.posted_at, '2026-11-06T21:01:39.872Z');
  assert.equal(j.employment_type, 'Permanent');
  assert.match(j.description, /^<p>Quer contribuir/);
  assert.match(j.description, /<h3>Responsabilidades e atribuições<\/h3>/);
  assert.match(j.description, /<h3>Requisitos e qualificações<\/h3>/);
  assert.match(j.description, /<h3>Informações adicionais<\/h3>/);
  assert.equal(gupy.toJob(row, 'renner', null).description, null);
});

test('gupy: fetchJobs reads the board then each posting; a gone posting is left out', async () => {
  const seen = [];
  const out = await withFetch(async (url) => {
    seen.push(String(url));
    if (/\/jobs\/12851053$/.test(url)) return html(fixture('gupy-job.html'));
    if (/\/jobs\/\d+$/.test(url)) return html('', 307, { location: '/candidates/signin' });
    return html(fixture('gupy-board.html'));
  }, () => gupy.fetchJobs('renner', { describedIds: new Set(['gupy_13022766']) }));
  assert.equal(seen[0], 'https://renner.gupy.io/');
  assert.deepEqual(out.jobs.map((j) => j.external_id), ['gupy_12851053', 'gupy_13022766']);
  assert.equal(out.jobs[1].seenOnly, true);
  assert.equal(out.meta.companyName, 'Lojas Renner S.A.');
  assert.equal(out.meta.capped, false);
});

test('gupy: an unknown board is a permanent 404; a gone posting is SKIP', async () => {
  await withFetch(async () => html('nope', 404), async () => {
    await assert.rejects(gupy.fetchJobs('zzqxnotreal'), /HTTP 404 \(not found\)/);
  });
  await withFetch(async () => html('', 307, { location: '/candidates/signin' }), async () => {
    assert.equal(await gupy.fetchDescription('https://renner.gupy.io/jobs/1000001'), 'SKIP');
  });
  await withFetch(async () => html(fixture('gupy-job.html')), async () => {
    assert.match(await gupy.fetchDescription('https://renner.gupy.io/jobs/12851053'), /Responsabilidades/);
  });
});

// ---- Factorial --------------------------------------------------------------------------------

test('factorial: the slug is the subdomain on either domain; vendor hosts are not boards', () => {
  assert.equal(factorial.slugOf('https://gobik.factorialhr.com/job_posting/x-338681'), 'gobik');
  assert.equal(factorial.slugOf('https://GOBIK.factorial.com/'), 'gobik');
  assert.equal(factorial.careerUrl('gobik'), 'https://gobik.factorial.com/');
  for (const bad of ['https://help.factorialhr.com/x', 'https://app.factorialhr.com/', 'api', '']) assert.throws(() => factorial.slugOf(bad), /HTTP 404/);
});

test('factorial: the board gives the company, and each job with its office, team and workplace', () => {
  const b = factorial.parseBoard(fixture('factorial-board.html'));
  assert.equal(b.company.name, 'Gobik Sport Wear, SL');
  assert.match(b.company.logo, /^https:\/\/api\.factorialhr\.com\/rails\/active_storage\//);
  assert.equal(b.rows.length, 10);
  const r = b.rows.find((x) => x.id === '338681');
  assert.equal(r.title, 'PERSONA TECNICA DE SOPORTE IT (N1/N2)');
  assert.equal(r.path, '/job_posting/persona-tecnica-de-soporte-it-n1-n2-338681');
  assert.equal(r.office, 'Yecla');
  assert.equal(r.team, 'Studio | Information Technology department');
  assert.equal(r.workplace, 'onsite');
  assert.equal(r.contract, 'indefinite');
  assert.equal(b.rows.filter((x) => x.workplace === 'remote').length, 1);
  assert.equal(factorial.parseBoard('<html><body>maintenance</body></html>'), null);
});

test('factorial: the posting gives HTML text, place and schedule; pay and date when the page has them', () => {
  const row = factorial.parseBoard(fixture('factorial-board.html')).rows.find((x) => x.id === '338681');
  const j = factorial.toJob(row, 'gobik', factorial.parseJob(fixture('factorial-job.html')));
  assert.equal(j.external_id, 'factorial_338681');
  assert.equal(j.url, 'https://gobik.factorial.com/job_posting/persona-tecnica-de-soporte-it-n1-n2-338681');
  assert.equal(j.location, 'Yecla, Murcia, España');
  assert.equal(j.employment_type, 'Permanent, Full-time');
  assert.match(j.description, /^<p>Buscamos/);
  assert.equal(j.posted_at, null); // no JSON-LD on this board
  assert.equal(j.salary_min, null);

  const ld = factorial.parseJob(fixture('factorial-job-ld.html'));
  assert.equal(ld.postedAt, '2026-04-27');
  assert.equal(ld.location, 'Barcelona, CT, Spain');
  assert.ok(ld.pay, 'pay fact read');
  const p = factorial.parsePay(ld.pay);
  assert.equal(p.currency, 'EUR');
  assert.equal(p.interval, 'year');
  assert.ok(p.min > 0 && p.max >= p.min);
});

test('factorial: pay strings in the shapes boards use', () => {
  assert.deepEqual(factorial.parsePay('€27,500 - €37,375 Annual'), { min: 27500, max: 37375, currency: 'EUR', interval: 'year' });
  assert.deepEqual(factorial.parsePay('30.000 € - 40.000 € Anual'), { min: 30000, max: 40000, currency: 'EUR', interval: 'year' });
  assert.deepEqual(factorial.parsePay('£2,000 Monthly'), { min: 2000, max: 2000, currency: 'GBP', interval: 'month' });
  assert.equal(factorial.parsePay('').min, null);
});

test('factorial: an unknown board is a permanent 404; a removed posting is SKIP', async () => {
  await withFetch(async () => html('nope', 404), async () => {
    await assert.rejects(factorial.fetchJobs('zzqxnotreal'), /HTTP 404 \(not found\)/);
    assert.equal(await factorial.fetchDescription('https://gobik.factorial.com/job_posting/nope-1'), 'SKIP');
  });
  await withFetch(async () => html(fixture('factorial-job.html')), async () => {
    assert.match(await factorial.fetchDescription('https://gobik.factorialhr.com/job_posting/persona-tecnica-de-soporte-it-n1-n2-338681'), /Buscamos/);
  });
});
