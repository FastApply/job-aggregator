'use strict';
/**
 * The eleven small career-page adapters added 2026-12-28: the offline parts. Fixtures are trimmed from
 * pages read that day: careers.jobscore.com (aceroengineeringinc), scalo.traffit.com, applitrack.com/cciu,
 * mlaworld.applicantstack.com, unc.peopleadmin.com, oportunidades.mindsight.com.br/grupoazzurra,
 * apply-jobs.apploi.com (thewillowsatgretna), workstream.us (A&W Canada), geekhunter.com/pt/comodo,
 * lek.tal.net and careers.teradata.com (gr8 People).
 */
for (const k of ['JOBSCORE', 'TRAFFIT', 'APPLITRACK', 'APPLICANTSTACK', 'PEOPLEADMIN', 'MINDSIGHT', 'APPLOI', 'WORKSTREAM', 'GEEKHUNTER', 'TALNET', 'GR8PEOPLE']) process.env[`${k}_GAP_MS`] = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const kit = require('../src/adapters/board-kit');
const A = (n) => require(`../src/adapters/${n}`);

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const res = (body, status = 200, url = undefined, headers = {}) => {
  const r = new Response(body, { status, headers });
  if (url) Object.defineProperty(r, 'url', { value: url });
  return r;
};
async function withFetch(fn, body) {
  const real = global.fetch;
  const seen = [];
  global.fetch = async (url, init) => { seen.push(String(url)); return fn(String(url), init || {}); };
  try { return { out: await body(), seen }; } finally { global.fetch = real; }
}

// ---- the shared readers -----------------------------------------------------------------------

test('board-kit: a JobPosting is found in a list or a @graph; its place, type and pay are read', () => {
  const page = (o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
  const jp = { '@type': 'JobPosting', title: 'Cook &amp; Server', datePosted: '2026-12-09', employmentType: ['FULL_TIME', 'PART_TIME'],
    jobLocation: [{ address: { addressLocality: 'Trail', addressRegion: 'BC', addressCountry: { name: 'CA' } } }, { address: 'Remote, Canada' }],
    baseSalary: { currency: 'cad', value: { minValue: '17.40', maxValue: 18.9, unitText: 'HOUR' } }, description: '&lt;p&gt;Twenty letters of text at least.&lt;/p&gt;' };
  assert.equal(kit.ldJobPosting(page([{ '@type': 'Organization' }, jp])).title, jp.title);
  assert.equal(kit.ldJobPosting(page({ '@graph': [jp] })).title, jp.title);
  assert.equal(kit.ldJobPosting('<script type="application/ld+json">{not json</script>'), null);
  const f = kit.ldFields(jp);
  assert.deepEqual([f.title, f.location, f.employment_type, f.posted_at], ['Cook & Server', 'Trail, BC, CA; Remote, Canada', 'Full-time, Part-time', '2026-12-09']);
  assert.deepEqual([f.salary_min, f.salary_max, f.salary_currency, f.salary_interval], [17.4, 18.9, 'CAD', 'hourly']);
  assert.equal(f.description, '<p>Twenty letters of text at least.</p>');
  assert.deepEqual(kit.ldFields(null), {});
  assert.deepEqual(['Zdalnie', 'Híbrido', 'Presencial', 'Warszawa'].map(kit.workplaceOf), ['remote', 'hybrid', 'onsite', null]);
});

// ---- JobScore ---------------------------------------------------------------------------------

test('jobscore: the feed is the whole board; pay is in cents and the remote answer is a sentence', async () => {
  const j = A('jobscore');
  assert.equal(j.slugOf('https://careers.jobscore.com/careers/AceroEngineeringInc/jobs/process-engineer-aGp'), 'aceroengineeringinc');
  assert.equal(j.careerUrl('aceroengineeringinc'), 'https://careers.jobscore.com/careers/aceroengineeringinc');
  for (const bad of ['https://careers.jobscore.com/apply_flow/applications/go?job_id=x', 'a b', '']) assert.throws(() => j.slugOf(bad), /HTTP 404/);
  assert.deepEqual(['No | Must be able to work onsite all of the time', 'Yes | Anywhere', 'Hybrid | 2 days', ''].map(j.workplace), ['onsite', 'remote', 'hybrid', null]);
  const { out, seen } = await withFetch(() => res(fixture('jobscore-feed.json')), () => j.fetchJobs('aceroengineeringinc'));
  assert.deepEqual(seen, ['https://careers.jobscore.com/jobs/aceroengineeringinc/feed.json']);
  assert.equal(out.meta.companyName, 'Acero Engineering Inc.');
  const job = out.jobs[0];
  assert.equal(job.external_id, 'jobscore_bDPWTCcTPcik-yoLioKjqW');
  assert.equal(job.url, 'https://careers.jobscore.com/careers/aceroengineeringinc/jobs/process-piping-designer-bDPWTCcTPcik-yoLioKjqW');
  assert.deepEqual([job.salary_min, job.salary_max, job.salary_currency, job.salary_interval], [55, 70, 'CAD', 'hourly']);
  assert.deepEqual([job.location, job.workplace_type, job.department, job.posted_at], ['Calgary, Alberta, Canada', 'onsite', 'Drafting and Design', '2026-12-16T17:27:58.510Z']);
  assert.match(job.description, /^<p /);
  await assert.rejects(withFetch(() => res('', 404), () => j.fetchJobs('nobody')), /HTTP 404 \(not found\)/);
  await assert.rejects(withFetch(() => res('<html>', 200), () => j.fetchJobs('nobody')), /unexpected page \(retry\)/);
});

// ---- Traffit ----------------------------------------------------------------------------------

test('traffit: pages are asked 100 at a time until the stated last one; the text is the advert fields', async () => {
  const t = A('traffit');
  assert.equal(t.slugOf('https://Scalo.traffit.com/public/an/2612'), 'scalo');
  assert.equal(t.careerUrl('scalo'), 'https://scalo.traffit.com/career/');
  for (const bad of ['https://www.traffit.com/', 'a b', '']) assert.throws(() => t.slugOf(bad), /HTTP 404/);
  const list = JSON.parse(fixture('traffit-published.json'));
  const calls = [];
  const { out } = await withFetch((url, init) => {
    const page = Number(init.headers['x-request-current-page']);
    calls.push([init.headers['x-request-page-size'], page]);
    return res(JSON.stringify(page === 1 ? [list[0]] : [list[1], list[0]]), 200, url, { 'x-result-total-pages': '2' });
  }, () => t.fetchJobs('scalo'));
  assert.deepEqual(calls, [['100', 1], ['100', 2]]);
  assert.equal(out.jobs.length, 2, 'a posting repeated across pages is kept once');
  const job = out.jobs[0];
  assert.equal(job.external_id, `traffit_scalo_${list[0].id}`);
  assert.equal(job.url, list[0].url.replace(/\?.*$/, ''));
  assert.equal(job.location, 'Poznań, Wielkopolskie, Polska');
  assert.equal(job.workplace_type, 'remote');
  assert.equal(job.posted_at, list[0].valid_start.slice(0, 10));
  assert.match(job.description, /W Scalo/);
  await assert.rejects(withFetch(() => res('', 404), () => t.fetchJobs('nobody')), /HTTP 404 \(not found\)/);
  await assert.rejects(withFetch(() => res('<html>TRAFFIT</html>', 503), () => t.fetchJobs('nobody')), /HTTP 503 .*\(retry\)/);
});

// ---- AppliTrack -------------------------------------------------------------------------------

test('applitrack: one answer holds every opening with its facts and text', async () => {
  const a = A('applitrack');
  assert.equal(a.slugOf('https://www.applitrack.com/CCIU/onlineapp/jobpostings/view.asp?AppliTrackJobId=4723'), 'cciu');
  assert.equal(a.slugOf(a.careerUrl('cciu')), 'cciu');
  for (const bad of ['https://www.applitrack.com/', 'a b', '']) assert.throws(() => a.slugOf(bad), /HTTP 404/);
  assert.equal(a.usDate('4/24/2026'), '2026-04-24');
  assert.equal(a.usDate('Until Filled'), null);
  const { out, seen } = await withFetch(() => res(fixture('applitrack-output.html')), () => a.fetchJobs('cciu'));
  assert.deepEqual(seen, ['https://www.applitrack.com/cciu/onlineapp/jobpostings/Output.asp?all=1']);
  assert.equal(out.meta.companyName, 'Chester County Intermediate Unit');
  assert.deepEqual(out.jobs.map((j) => j.external_id), ['applitrack_cciu_4304', 'applitrack_cciu_4280']);
  const job = out.jobs[0];
  assert.equal(job.title, 'Teacher - Special Education Certification Cohort 2026-2027');
  assert.deepEqual([job.location, job.posted_at, job.department], ['IU Countywide', '2026-04-24', 'Emergency Certification Pathways']);
  assert.equal(job.url, 'https://www.applitrack.com/cciu/onlineapp/jobpostings/view.asp?AppliTrackJobId=4304');
  assert.match(job.description, /Are you interested in becoming a Special Education teacher/);
  assert.doesNotMatch(job.description, /document\.write|addthis/);
  assert.equal(out.jobs[1].raw_data.closing, 'Until Filled');
  await assert.rejects(withFetch(() => res('', 404), () => a.fetchJobs('nobody')), /HTTP 404 \(not found\)/);
});

// ---- ApplicantStack ---------------------------------------------------------------------------

test('applicantstack: the openings table is read by its headers; each posting page adds text and date', async () => {
  const a = A('applicantstack');
  assert.equal(a.slugOf('https://MLAworld.applicantstack.com/x/detail/a2kctkisa9ea'), 'mlaworld');
  assert.equal(a.careerUrl('mlaworld'), 'https://mlaworld.applicantstack.com/x/openings');
  for (const bad of ['https://www.applicantstack.com/', 'a b', '']) assert.throws(() => a.slugOf(bad), /HTTP 404/);
  const { out, seen } = await withFetch((url) => {
    if (/\/x\/openings$/.test(url)) return res(fixture('applicantstack-openings.html'), 200, url);
    if (/a2kctkiit77l$/.test(url)) return res(fixture('applicantstack-detail.html'), 200, url);
    return res('', 404, url);
  }, () => a.fetchJobs('mlaworld', { describedIds: new Set(['applicantstack_a2kctkini7dv']) }));
  assert.equal(seen.length, 3, 'the board, then the two postings not yet described');
  assert.equal(out.meta.companyName, 'MLA');
  assert.match(out.meta.logoUrl, /^https:\/\/mlaworld\.applicantstack\.com\/userdata\//);
  assert.equal(out.meta.capped, false);
  assert.deepEqual(out.jobs.map((j) => j.external_id), ['applicantstack_a2kctkiit77l', 'applicantstack_a2kctkini7dv'], 'the posting that answered 404 is left out');
  assert.equal(out.jobs[1].seenOnly, true);
  const job = out.jobs[0];
  assert.deepEqual([job.title, job.department, job.location, job.employment_type], ['CANADA 2027 EFL Instructor - Summer TN', 'Faculty', 'Toronto, ON, Canada', 'Part-Time, Seasonal']);
  assert.equal(job.posted_at, '2026-12-21T08:16:04-05:00');
  assert.match(job.description, /Summer English Teacher/);
  await assert.rejects(withFetch((url) => res('<html>applicantstack</html>', 200, 'https://www.applicantstack.com/'), () => a.fetchJobs('nobody')), /HTTP 404 \(not found\)/);
  const text = await withFetch((url) => res(fixture('applicantstack-detail.html'), 200, url), () => a.fetchDescription('https://mlaworld.applicantstack.com/x/detail/a2kctkiit77l'));
  assert.match(text.out, /Summer English Teacher/);
  assert.equal(await a.fetchDescription('https://example.com/x'), 'SKIP');
});

test('applicantstack: a board past 100 openings is read page by page with the pager\'s own parameter', async () => {
  const a = A('applicantstack');
  const first = fixture('applicantstack-openings.html').replace('Showing 1 - 3 of 3', 'Showing 1 - 3 of 5');
  const second = fixture('applicantstack-openings.html').replace('Showing 1 - 3 of 3', 'Showing 4 - 5 of 5')
    .replace(/a2kctkie1pld/g, 'zzpage2aaaaa').replace(/a2kctkiit77l/g, 'zzpage2bbbbb');
  const { out, seen } = await withFetch((url) => {
    if (/\/x\/openings$/.test(url)) return res(first, 200, url);
    if (/\/x\/openings\?pge=2$/.test(url)) return res(second, 200, url);
    return res('', 500, url);
  }, () => a.fetchJobs('mlaworld', { listOnly: true }));
  assert.deepEqual(seen, ['https://mlaworld.applicantstack.com/x/openings', 'https://mlaworld.applicantstack.com/x/openings?pge=2'], 'listOnly reads no posting page');
  assert.equal(out.jobs.length, 5, 'the three of page one and the two new ones of page two');
  assert.equal(out.meta.capped, false);

  // Past the ninth page the site answers "Invalid page number": the rest is read from the other end.
  const far = fixture('applicantstack-openings.html').replace('Showing 1 - 3 of 3', 'Showing 1 - 3 of 9');
  const long = await withFetch((url) => {
    const page = Number((url.match(/pge=(\d+)/) || [])[1] || 1);
    const tag = `${/sortdir=d/.test(url) ? 'd' : 'a'}${page}`;
    if (page > 2) return res('<html>applicantstack Invalid page number</html>', 200, url);   // the real limit is 9
    return res(far.replace(/a2kctki/g, `x${tag}x`), 200, url);
  }, () => a.fetchJobs('mlaworld', { listOnly: true }));
  assert.deepEqual(long.seen.map((u) => u.split('/x/openings')[1]), ['', '?pge=2', '?pge=3', '?sort=0&sortdir=d&pge=1'], 'descending is tried only once ascending runs out');
  assert.equal(long.out.jobs.length, 9);
});

// ---- PeopleAdmin ------------------------------------------------------------------------------

test('peopleadmin: the feed carries the text; the posting page adds place, department and type', async () => {
  const p = A('peopleadmin');
  assert.equal(p.slugOf('https://UNC.peopleadmin.com/postings/330571'), 'unc');
  assert.equal(p.slugOf(p.careerUrl('unc')), 'unc');
  for (const bad of ['https://www.peopleadmin.com/', 'a b', '']) assert.throws(() => p.slugOf(bad), /HTTP 404/);
  const { out, seen } = await withFetch((url) => {
    if (/all_jobs\.atom$/.test(url)) return res(fixture('peopleadmin-all-jobs.atom'), 200, url);
    return /327099$/.test(url) ? res(fixture('peopleadmin-posting.html'), 200, url) : res('', 500, url);
  }, () => p.fetchJobs('unc'));
  assert.equal(seen[0], 'https://unc.peopleadmin.com/postings/all_jobs.atom');
  assert.equal(out.meta.companyName, 'University of North Carolina- Chapel Hill');
  const job = out.jobs[0];
  assert.equal(job.external_id, 'peopleadmin_unc_327099');
  assert.deepEqual([job.title, job.location, job.department, job.employment_type], ['Post-Doc Research Associate - Cameron/Arnold Lab', 'Chapel Hill, NC', 'Microbiology and Immunology - 422501', 'Postdoctoral Scholar']);
  assert.equal(job.posted_at, '2026-10-15T16:15:25-04:00');
  assert.match(job.description, /^<div>The Cameron-Arnold laboratory/);
  const other = out.jobs[1];
  assert.equal(other.external_id, 'peopleadmin_unc_330305', 'a posting whose page failed is kept with what the feed gave');
  assert.equal(other.location, null);
  assert.ok(other.description);
  await assert.rejects(withFetch(() => res('<html>', 200), () => p.fetchJobs('nobody')), /unexpected page \(retry\)/);
});

// ---- Mindsight --------------------------------------------------------------------------------

test('mindsight: the list is in the page data; a posting whose publication ran out is dropped', async () => {
  const m = A('mindsight');
  assert.equal(m.slugOf('https://oportunidades.mindsight.com.br/GrupoAzzurra/18'), 'grupoazzurra');
  assert.equal(m.careerUrl('grupoazzurra'), 'https://oportunidades.mindsight.com.br/grupoazzurra');
  for (const bad of ['https://oportunidades.mindsight.com.br/', '_next', 'a b', '']) assert.throws(() => m.slugOf(bad), /HTTP 404/);
  const expired = '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"jobPost":null,"expiredJobPostingPublication":true,"businessName":"Azzurra Veículos"}}}</script>';
  const { out } = await withFetch((url) => {
    if (/grupoazzurra$/.test(url)) return res(fixture('mindsight-board.html'));
    return /\/18$/.test(url) ? res(fixture('mindsight-job.html')) : res(expired);
  }, () => m.fetchJobs('grupoazzurra'));
  assert.equal(out.meta.companyName, 'Azzurra Veículos');
  assert.deepEqual(out.jobs.map((j) => j.external_id), ['mindsight_grupoazzurra_18']);
  const job = out.jobs[0];
  assert.deepEqual([job.title, job.location, job.workplace_type, job.employment_type], ['Analista Contábil', 'Rio de Janeiro, RJ, BR', 'onsite', 'Permanent']);
  assert.equal(job.url, 'https://oportunidades.mindsight.com.br/grupoazzurra/18');
  assert.equal(job.posted_at, '2026-12-23T03:00:00Z');
  assert.match(job.description, /Grupo Azzurra/);
  assert.equal(m.parseBoard('<html>no data</html>'), null);
  const text = await withFetch(() => res(expired), () => m.fetchDescription('https://oportunidades.mindsight.com.br/grupoazzurra/10'));
  assert.equal(text.out, 'SKIP');
});

// ---- Apploi -----------------------------------------------------------------------------------

test('apploi: brand pages are read until one adds nothing; the posting page gives text and date', async () => {
  const a = A('apploi');
  assert.equal(a.slugOf('https://apply-jobs.apploi.com/job/1269090/TheWillowsAtGretna/social-services-director?utm_source=x'), 'thewillowsatgretna');
  assert.equal(a.slugOf(a.careerUrl('thewillowsatgretna')), 'thewillowsatgretna');
  for (const bad of ['https://apply-jobs.apploi.com/job/1369893', 'a b', '']) assert.throws(() => a.slugOf(bad), /HTTP 404/);
  const { out, seen } = await withFetch((url) => {
    if (/\/jobs\/thewillowsatgretna/.test(url)) return res(fixture('apploi-brand.html'));
    return /1369893$/.test(url) ? res(fixture('apploi-job.html')) : res('', 410);
  }, () => a.fetchJobs('thewillowsatgretna'));
  assert.deepEqual(seen.slice(0, 2), ['https://apply-jobs.apploi.com/jobs/thewillowsatgretna', 'https://apply-jobs.apploi.com/jobs/thewillowsatgretna?page=2']);
  assert.deepEqual(out.jobs.map((j) => j.external_id), ['apploi_1369893'], 'a posting that answered 410 is left out');
  const job = out.jobs[0];
  assert.deepEqual([job.title, job.location, job.employment_type, job.posted_at], ['Human Resource Director', 'Gretna, Nebraska, US', 'Full Time', '2026-12-23']);
  assert.equal(job.url, 'https://apply-jobs.apploi.com/job/1369893');
  assert.match(job.description, /^<p>In keeping with/);
});

// ---- Workstream -------------------------------------------------------------------------------

test('workstream: positions carry address and pay; a Canadian address pays in CAD', async () => {
  const w = A('workstream');
  assert.equal(w.slugOf('https://www.workstream.us/j/738b4ca8/A-W-Canada/trail-99261/restaurant-manager-524be79b'), '738b4ca8/a-w-canada');
  assert.equal(w.careerUrl('738b4ca8/a-w-canada'), 'https://www.workstream.us/j/738b4ca8/a-w-canada');
  for (const bad of ['https://www.workstream.us/pricing', 'a-w-canada', '']) assert.throws(() => w.slugOf(bad), /HTTP 404/);
  assert.deepEqual(w.parsePay('$22.00 - 28.00 per hour'), { min: 22, max: 28, currency: 'USD', interval: 'hourly' });
  assert.equal(w.parsePay('$22.00 per hour', '1 Main St, Trail, BC V1R 1A1, Canada').currency, 'CAD');
  assert.equal(w.parsePay('Competitive').min, null);
  const { out, seen } = await withFetch((url) => {
    if (/\/positions$/.test(url)) return res(fixture('workstream-positions.html'));
    return /c5bea872$/.test(url) ? res(fixture('workstream-position.html')) : res('', 500);
  }, () => w.fetchJobs('738b4ca8/a-w-canada'));
  assert.equal(seen[0], 'https://www.workstream.us/j/738b4ca8/a-w-canada/positions');
  assert.equal(out.meta.companyName, 'A&W Canada');
  const job = out.jobs[0];
  assert.equal(job.external_id, 'workstream_c5bea872');
  assert.equal(job.url, 'https://www.workstream.us/j/738b4ca8/a-w-canada/castlegar-99260/assistant-manager-c5bea872');
  assert.deepEqual([job.title, job.location, job.employment_type, job.posted_at], ['Assistant Manager', 'Castlegar, BC, CA', 'Full-time, Part-time', '2026-12-27']);
  assert.deepEqual([job.salary_min, job.salary_max, job.salary_currency, job.salary_interval], [22, 28, 'CAD', 'hourly']);
  const cook = out.jobs[1];
  assert.deepEqual([cook.external_id, cook.description, cook.location, cook.salary_min, cook.salary_currency], ['workstream_80f1f746', null, 'Castlegar, BC, Canada', 17.4, 'CAD'], 'a page that failed leaves the card facts');
});

// ---- GeekHunter -------------------------------------------------------------------------------

test('geekhunter: posting links are read off the company page; share images are not postings', async () => {
  const g = A('geekhunter');
  assert.equal(g.slugOf('https://www.geekhunter.com/pt/Comodo/jobs/copia-de-sdr-1?company=true'), 'comodo');
  assert.equal(g.slugOf(g.careerUrl('comodo')), 'comodo');
  for (const bad of ['https://www.geekhunter.com/pt/vagas', 'https://www.geekhunter.com/', 'a b', '']) assert.throws(() => g.slugOf(bad), /HTTP 404/);
  assert.deepEqual(g.parseBoard(fixture('geekhunter-jobs.html'), 'comodo').rows, [{ id: 'copia-de-sdr---presencial-em-sao-paulo---sp-1' }]);
  const { out } = await withFetch((url) => (/\/jobs$/.test(url) ? res(fixture('geekhunter-jobs.html')) : res(fixture('geekhunter-job.html'))), () => g.fetchJobs('comodo'));
  assert.equal(out.meta.companyName, 'Cômodo');
  const job = out.jobs[0];
  assert.equal(job.external_id, 'geekhunter_comodo_copia-de-sdr---presencial-em-sao-paulo---sp-1');
  assert.deepEqual([job.title, job.location, job.employment_type, job.posted_at], ['SDR - Pleno| Presencial em São Paulo - SP', 'São Paulo, SP, BR', 'Contract', '2026-12-17T17:56:07.413Z']);
  assert.match(job.description, /Requisitos/);
  const gone = await withFetch((url) => (/\/jobs$/.test(url) ? res(fixture('geekhunter-jobs.html')) : res('<html>closed</html>')), () => g.fetchJobs('comodo'));
  assert.deepEqual(gone.out.jobs, [], 'a posting page without its JobPosting is a closed posting');
});

test('apploi and jobscore: a link that names no board is resolved from the page it leads to', async () => {
  const brand = await withFetch((url) => res('<a data-testid="breadcrumbs-link-0" href="/jobs/TheWillowsAtGretna">The Willows</a>', 200, url), () => A('apploi').brandOf('1269090'));
  assert.equal(brand.out, 'thewillowsatgretna');
  assert.deepEqual(brand.seen, ['https://apply-jobs.apploi.com/job/1269090']);
  assert.equal((await withFetch((url) => res('', 404, url), () => A('apploi').brandOf('1'))).out, null, 'a closed posting names nothing');
  assert.equal(await A('apploi').brandOf('not-a-number'), null);
  const code = await withFetch((url) => res('<a class="js-btn" href="/careers/aeroshieldmaterialsinc/jobs/controls-engineer-b">Back</a>', 200, url), () => A('jobscore').companyOf('bHDDJ-onvbXyfsWlDBuQhg'));
  assert.equal(code.out, 'aeroshieldmaterialsinc');
  assert.deepEqual(code.seen, ['https://careers.jobscore.com/apply_flow/applications/go?job_id=bHDDJ-onvbXyfsWlDBuQhg']);
  assert.equal(await A('jobscore').companyOf('../x'), null);
});

// ---- tal.net ----------------------------------------------------------------------------------

test('talnet: a slug is tenant and board; the feed lists the board and the posting form gives the text', async () => {
  const t = A('talnet');
  assert.equal(t.slugOf('https://bankcampuscareers.tal.net/vx/lang-en-GB/mobile-0/brand-4/candidate/jobboard/vacancy/2/adv/'), 'bankcampuscareers/2');
  assert.equal(t.slugOf('https://lek.tal.net/vx/lang-en-GB/mobile-0/appcentre-2/brand-2/candidate/jobboard/vacancy/3/adv/'), 'lek/appcentre-2/3');
  for (const slug of ['lek/1', 'lek/appcentre-2/3']) assert.equal(t.slugOf(t.careerUrl(slug)), slug);
  // /pl/N/ in a posting link is not the board number, so a posting link names no board.
  for (const bad of ['https://lek.tal.net/vx/appcentre-2/candidate/so/pm/1/pl/6/opp/4201', 'https://lek.tal.net/candidate', 'lek', 'www/1', 'lek/brand-2/3', '']) assert.throws(() => t.slugOf(bad), /HTTP 404/);
  const { out, seen } = await withFetch((url) => {
    if (/\/feed$/.test(url)) return res(fixture('talnet-feed.atom'), 200, url);
    return /opp\/4217-/.test(url) ? res(fixture('talnet-opp.html'), 200, url) : res('', 404, url);
  }, () => t.fetchJobs('lek/1'));
  assert.equal(seen[0], 'https://lek.tal.net/candidate/jobboard/vacancy/1/feed');
  assert.equal(out.meta.companyName, 'L.E.K. Consulting');
  assert.deepEqual(out.jobs.map((j) => j.external_id), ['talnet_lek_1_4217']);
  const job = out.jobs[0];
  assert.match(job.title, /^Strategy Associate Consultant/);
  assert.deepEqual([job.location, job.posted_at], ['London', '2026-12-22T15:00:00Z']);
  assert.match(job.url, /^https:\/\/lek\.tal\.net\/.*\/pl\/1\/opp\/4217-/);
  assert.match(job.description, /L\.E\.K\. Consulting is a premier global strategy consulting firm/);
  await assert.rejects(withFetch((url) => res('<html>home</html>', 200, 'https://lek.tal.net/vx/candidate'), () => t.fetchJobs('lek/99')), /HTTP 404 \(not found\)/);
});

test('talnet: a board under another portal is read there, and a portal lists its boards', async () => {
  const t = A('talnet');
  const home = '<a href="https://lek.tal.net/vx/lang-en-GB/mobile-0/appcentre-2/brand-2/candidate/jobboard/vacancy/3/adv/">Openings</a>'
    + '<a href="https://lek.tal.net/vx/lang-en-GB/mobile-0/appcentre-2/brand-3/candidate/jobboard/vacancy/4/adv/">Events</a>';
  const serve = (url) => {
    if (/\/vx\/appcentre-2\/candidate$/.test(url)) return res(home, 200, url);
    // Only board 3, and only under its portal, has a feed; everything else lands on the home page.
    if (/\/vx\/appcentre-2\/candidate\/jobboard\/vacancy\/3\/feed$/.test(url)) return res(fixture('talnet-feed.atom'), 200, url);
    if (/\/feed$/.test(url)) return res('<html>home</html>', 200, 'https://lek.tal.net/vx/lang-en-GB/mobile-0/appcentre-1/brand-2/candidate');
    return res('', 404, url);
  };
  const { out: boards } = await withFetch(serve, () => t.boardsOf('lek', 'appcentre-2'));
  assert.deepEqual(boards.map((b) => [b.slug, b.title]), [['lek/appcentre-2/3', 'Current Openings - Europe']], 'the board without a feed is left out');
  assert.ok(boards[0].ids.includes('4217'));
  const { out, seen } = await withFetch(serve, () => t.fetchJobs('lek/appcentre-2/3', { listOnly: true }));
  assert.deepEqual(seen, ['https://lek.tal.net/vx/appcentre-2/candidate/jobboard/vacancy/3/feed']);
  assert.ok(out.jobs.map((j) => j.external_id).includes('talnet_lek_3_4217'), 'the id carries tenant and board, not the portal');
  await assert.rejects(() => t.boardsOf('www'), /HTTP 404/);
});

// ---- gr8 People -------------------------------------------------------------------------------

test('gr8people: the visitor cookie opens the data endpoint; jobs come with text, place and pay', async () => {
  const g = A('gr8people');
  assert.equal(g.slugOf('https://CarrierNoam.workgr8.com/jobs/12363/sr-product-manager/apply'), 'carriernoam');
  assert.equal(g.slugOf('https://careers.teradata.com/jobs/221167/x/apply'), 'careers.teradata.com');
  assert.equal(g.slugOf('troweprice.gr8people.com'), 'troweprice.gr8people.com');
  assert.equal(g.careerUrl('carriernoam'), 'https://carriernoam.workgr8.com/jobs');
  assert.equal(g.careerUrl('careers.teradata.com'), 'https://careers.teradata.com/jobs');
  for (const slug of ['carriernoam', 'careers.teradata.com']) assert.equal(g.slugOf(g.careerUrl(slug)), slug);
  for (const bad of ['https://www.workgr8.com/', 'www.gr8people.com', 'gr8people.com', 'a b', '']) assert.throws(() => g.slugOf(bad), /HTTP 404/);

  const calls = [];
  const serve = (url, init) => {
    calls.push({ url, method: init.method || 'GET', cookie: init.headers.cookie || null, body: init.body ? JSON.parse(init.body) : null });
    if (/\/jobs$/.test(url)) return res('<html>__NEXT_DATA__</html>', 200, url, [['set-cookie', 'locale=en; Path=/'], ['set-cookie', 'token=abc123; Path=/; HttpOnly']]);
    if (/\/graphql$/.test(url)) return res(init.headers.cookie === 'token=abc123' ? fixture('gr8people-graphql.json') : '{"errors":[{"extensions":{"code":"UNAUTHENTICATED"}}],"data":{"searchJobs":null}}', 200, url);
    return res('', 404, url);
  };
  const { out } = await withFetch(serve, () => g.fetchJobs('careers.teradata.com'));
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [['GET', 'https://careers.teradata.com/jobs'], ['POST', 'https://careers.teradata.com/graphql']]);
  assert.deepEqual(calls[1].body.variables, { first: 100, start: 0 });
  assert.deepEqual(out.meta, { companyName: 'Teradata', capped: false });
  assert.deepEqual(out.jobs.map((j) => j.external_id), ['gr8people_careers.teradata.com_221091', 'gr8people_careers.teradata.com_221209']);
  const job = out.jobs[0];
  assert.deepEqual([job.title, job.department, job.location, job.workplace_type, job.employment_type],
    ['Staff Engineer, Agent Identity & Security', 'Engineering', 'Hyderabad, Telangana, India', 'hybrid', 'Full Time']);
  assert.equal(job.url, 'https://careers.teradata.com/jobs/221091/staff-engineer-agent-identity-and-security');
  assert.equal(job.posted_at, '2026-12-25T15:56:00.33Z');
  assert.match(job.description, /Our Company/);
  const paid = out.jobs[1];
  assert.deepEqual([paid.salary_min, paid.salary_max, paid.salary_currency, paid.salary_interval], [169400, 254100, 'USD', 'yearly']);
  assert.deepEqual((await withFetch(serve, () => g.boardInfo('careers.teradata.com'))).out, { slug: 'careers.teradata.com', company: 'Teradata', total: 2 });

  // No visitor cookie, or an endpoint that refuses it: retried, never taken for an empty board.
  await assert.rejects(withFetch((url) => res('<html></html>', 200, url), () => g.fetchJobs('carriernoam')), /unexpected page \(retry\)/);
  await assert.rejects(withFetch((url) => (/\/jobs$/.test(url) ? res('', 200, url, [['set-cookie', 'token=stale']]) : serve(url, { headers: { cookie: 'token=stale' } })), () => g.fetchJobs('carriernoam')), /unexpected page \(retry\)/);
  await assert.rejects(withFetch((url) => res('', 404, url), () => g.fetchJobs('nobody')), /HTTP 404 \(not found\)/);
});

test('gr8people: a long board is read 100 at a time until the stated count', async () => {
  const g = A('gr8people');
  const page = (start, n) => JSON.stringify({ data: { client: { name: 'Carrier' }, searchJobs: { results: { totalCount: 230,
    nodes: Array.from({ length: n }, (_, i) => ({ key: String(start + i + 1), title: `Job ${start + i + 1}`, descriptionHTML: '<p>Twenty letters of text at least.</p>' })) } } } });
  const starts = [];
  const { out } = await withFetch((url, init) => {
    if (/\/jobs$/.test(url)) return res('', 200, url, [['set-cookie', 'token=t']]);
    const start = JSON.parse(init.body).variables.start;
    starts.push(start);
    return res(page(start, Math.min(100, 230 - start)), 200, url);
  }, () => g.fetchJobs('carriernoam'));
  assert.deepEqual(starts, [0, 100, 200]);
  assert.equal(out.jobs.length, 230);
  assert.equal(out.meta.capped, false);
  assert.equal(out.jobs[229].url, 'https://carriernoam.workgr8.com/jobs/230/job-230');
});
