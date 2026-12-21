'use strict';
/**
 * Taleo staging copies and Taleo tenants whose apply forwards to the employer's own app.
 *
 * Read 2026-12-21 with plain GETs of public pages (FastApply backend Taleo failures loop):
 *   - stgsocgen, stgdaimler, stgkp, stgrossstores and stgtetratech are copies of a real employer's
 *     tenant: their postings are gone on the employer's own site, and four of them run Taleo's next
 *     build (2026PRD.1.7.13) while the live tenants run 2026PRD.1.6.9.
 *   - hyatt and burnsmcdonn: the theme script on every Taleo page sends job and apply pages to the
 *     employer's own application app (fixtures/taleo-forwarded, trimmed from the live scripts).
 * The URLs below are the postings First Apply tried on 2026-12-16..21.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  sandboxMatch, listedBoardRule, STAGING_COPY_BOARDS, APPLY_FORWARDED_BOARDS,
} = require('../src/utils/sandbox-board');
const { judgePosting, _resetReported } = require('../src/utils/sandbox-guard');
const { planRetirement, reasonFor, COMPANY_JOBS_SQL, URL_SCAN_SQL } = require('../src/tasks/sandbox-retire');
const { COMPANIES_SQL, JOB_COUNTS_SQL } = require('../src/tasks/sandbox-check');

const STAGING = [
  ['stgsocgen', 'https://stgsocgen.taleo.net/careersection/SGCAREERS/jobdetail.ftl?job=260004BM&lang=en'],
  ['stgdaimler', 'https://stgdaimler.taleo.net/careersection/ex/jobdetail.ftl?job=MER000379J&lang=en'],
  ['stgkp', 'https://stgkp.taleo.net/careersection/kp_externalcareers/jobdetail.ftl?job=1420048&lang=en'],
  ['stgrossstores', 'https://stgrossstores.taleo.net/careersection/2/jobdetail.ftl?job=VVten&lang=en'],
  ['stgtetratech', 'https://stgtetratech.taleo.net/careersection/2/jobdetail.ftl?job=10500004181&lang=en'],
];
const FORWARDED = [
  ['hyatt', 'https://hyatt.taleo.net/careersection/10880/jobdetail.ftl?job=JOD000060&lang=en'],
  ['burnsmcdonn', 'https://burnsmcdonn.taleo.net/careersection/External/jobdetail.ftl?job=266593&lang=en'],
];
// The live tenants the copies were compared with, and a tenant that merely starts with "stg".
const REAL = [
  ['socgen', 'https://socgen.taleo.net/careersection/SGCAREERS/jobdetail.ftl?job=260004BM&lang=en'],
  ['daimler', 'https://daimler.taleo.net/careersection/ex/jobdetail.ftl?job=MER0004BXY&lang=en'],
  ['kp', 'https://kp.taleo.net/careersection/kp_externalcareers/jobdetail.ftl?job=1420048&lang=en'],
  ['tetratech', 'https://tetratech.taleo.net/careersection/2/jobdetail.ftl?job=10500004181&lang=en'],
  ['uhg', 'https://uhg.taleo.net/careersection/10000/jobdetail.ftl?job=2287263&lang=en'],
  // Only CONTAINS "stg": not a staging copy (owner, 2026-12-21: the rule is the name's start).
  ['westgate', 'https://westgate.taleo.net/careersection/ex/jobdetail.ftl?job=1&lang=en'],
  ['hrstgroup', 'https://hrstgroup.taleo.net/careersection/2/jobdetail.ftl?job=1&lang=en'],
];

test('the five staging copies are refused by slug and by posting URL', () => {
  assert.equal(STAGING_COPY_BOARDS.size, STAGING.length);
  for (const [slug, url] of STAGING) {
    assert.deepEqual(sandboxMatch({ ats: 'taleo', slug, careerUrl: `https://${slug}.taleo.net` }),
      { ats: 'taleo', slug, via: 'slug', rule: 'known:staging-copy' }, slug);
    // A third-party feed files the posting under its own company: only the URL names the board.
    assert.deepEqual(sandboxMatch({ ats: 'simplify', slug: 'some-employer', url }),
      { ats: 'taleo', slug, via: 'url', rule: 'known:staging-copy' }, url);
  }
});

test('Hyatt and Burns & McDonnell are refused as apply-forwarded, their tas- alias too', () => {
  assert.equal(APPLY_FORWARDED_BOARDS.size, FORWARDED.length);
  for (const [slug, url] of FORWARDED) {
    assert.equal(sandboxMatch({ ats: 'taleo', slug }).rule, 'known:apply-forwarded', slug);
    assert.equal(sandboxMatch({ ats: 'simplify', slug: 'x', url }).rule, 'known:apply-forwarded', url);
  }
  assert.equal(listedBoardRule('taleo', 'TAS-Hyatt'), 'known:apply-forwarded');
  assert.equal(sandboxMatch({ url: 'https://tas-hyatt.taleo.net/careersection/10780/jobdetail.ftl?job=CHI015702' }).rule,
    'known:apply-forwarded');
});

test('the live tenants, and tenants whose name only contains "stg", stay on the board', () => {
  for (const [slug, url] of REAL) {
    assert.equal(sandboxMatch({ ats: 'taleo', slug, careerUrl: `https://${slug}.taleo.net`, url }), null, slug);
  }
  // Listed by (ats, tenant): the same name on another ATS is another board.
  assert.equal(listedBoardRule('greenhouse', 'hyatt'), null);
  assert.equal(listedBoardRule('workday', 'stgsocgen'), null);
});

test('any other Taleo tenant whose name starts with "stg" is staging by rule (owner, 2026-12-21)', () => {
  // stgmassanf is on the board (scripts/import-ats-companies.sql); stgeorges does not resolve.
  for (const slug of ['stgmassanf', 'stgeorges', 'STGNewTenant', 'tas-stgmassanf']) {
    assert.equal(listedBoardRule('taleo', slug), 'rule:taleo-staging', slug);
    assert.equal(sandboxMatch({ ats: 'taleo', slug }).rule, 'rule:taleo-staging', slug);
  }
  const url = 'https://stgmassanf.taleo.net/careersection/2/jobdetail.ftl?job=1&lang=en';
  assert.deepEqual(sandboxMatch({ ats: 'simplify', slug: 'x', url }),
    { ats: 'taleo', slug: 'stgmassanf', via: 'url', rule: 'rule:taleo-staging' });
  // Only Taleo: another ATS's board that starts with "stg" is not touched by this rule.
  assert.equal(listedBoardRule('greenhouse', 'stgpartners'), null);
  // The hand-read ones keep their own rule name: the list is the record.
  assert.equal(listedBoardRule('taleo', 'stgsocgen'), 'known:staging-copy');
});

test("each forwarded tenant's saved theme script sends job and apply pages off Taleo", () => {
  const dir = path.join(__dirname, 'fixtures', 'taleo-forwarded');
  const scripts = {
    hyatt: fs.readFileSync(path.join(dir, 'hyatt-taleo-redirect-ext.js.txt'), 'utf8'),
    burnsmcdonn: fs.readFileSync(path.join(dir, 'bm-prod-taleo-redirect.js.txt'), 'utf8'),
  };
  for (const [slug, text] of Object.entries(scripts)) {
    const base = text.match(/var redirectBaseUrl = '([^']+)'/);
    assert.ok(base, `${slug}: a redirect base`);
    assert.doesNotMatch(new URL(base[1].replace('@@@lang@@@', 'en-US')).hostname, /taleo\.net$/, slug);
    assert.match(text, /title: 'Job Apply',\s*regExPathname: \/\^\\\/\?careersection\\\/\.\*\\\/jobapply\.ftl\$\//, slug);
    assert.ok(APPLY_FORWARDED_BOARDS.has(`taleo:${slug}`), slug);
  }
});

test('the crawler and the ingest paths refuse them (guard in enforce mode)', () => {
  _resetReported();
  const logger = { warn() {} };
  const metrics = { increment() {} };
  for (const [slug] of [...STAGING, ...FORWARDED]) {
    const verdict = judgePosting({ ats: 'taleo', slug }, { env: {}, logger, metrics, source: 'test' });
    assert.equal(verdict.reject, true, slug);
  }
  assert.equal(judgePosting({ ats: 'taleo', slug: 'tetratech' }, { env: {}, logger, metrics }).reject, false);
});

// A fake database that answers the retire planner, with the URL pre-filter applied exactly as the
// SQL states it (Postgres ~* is a case-insensitive POSIX regex; these terms read the same in JS).
function fakeDb({ companies, jobs }) {
  const prefilter = new RegExp(URL_SCAN_SQL.match(/j\.url ~\* '([^']+)'/)[1].replace(/\\\\/g, '\\'), 'i');
  const byId = new Map(companies.map((c) => [c.id, c]));
  const query = async (sql, params) => {
    if (sql === COMPANIES_SQL) {
      const [after, limit] = params;
      return { rows: companies.filter((c) => c.id > after).slice(0, limit) };
    }
    if (sql === JOB_COUNTS_SQL) {
      return { rows: params[0].map((cid) => ({ company_id: cid, live: jobs.filter((j) => j.company_id === cid).length, retired: 0 })) };
    }
    if (sql === COMPANY_JOBS_SQL) {
      return { rows: jobs.filter((j) => j.company_id === Number(params[0])).map((j) => ({ id: j.id })) };
    }
    if (sql === URL_SCAN_SQL) {
      const [cursor, limit] = params;
      return {
        rows: jobs.filter((j) => j.id > cursor && prefilter.test(j.url)).slice(0, limit).map((j) => {
          const c = byId.get(j.company_id);
          return { id: j.id, url: j.url, company_id: c.id, company_ats: c.ats, ats_slug: c.ats_slug, career_url: c.career_url };
        }),
      };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  };
  return { query, prefilter };
}

test('the retire script finds their stored postings, by company and by feed URL', async () => {
  const companies = [
    { id: 1, ats: 'taleo', ats_slug: 'stgsocgen', career_url: 'https://stgsocgen.taleo.net', company_name: 'stgsocgen' },
    { id: 2, ats: 'taleo', ats_slug: 'hyatt', career_url: 'https://hyatt.taleo.net', company_name: 'hyatt' },
    { id: 3, ats: 'taleo', ats_slug: 'tetratech', career_url: 'https://tetratech.taleo.net', company_name: 'tetratech' },
    { id: 4, ats: 'simplify', ats_slug: 'some-employer', career_url: 'https://simplify.jobs/c/x', company_name: 'feed' },
  ];
  const jobs = [
    { id: 10, company_id: 1, url: STAGING[0][1] },
    { id: 11, company_id: 2, url: FORWARDED[0][1] },
    { id: 12, company_id: 3, url: REAL[3][1] },
    { id: 13, company_id: 4, url: STAGING[1][1] },   // a feed's copy of a stgdaimler posting
    { id: 14, company_id: 4, url: FORWARDED[1][1] }, // a feed's copy of a Burns & McDonnell posting
    { id: 15, company_id: 4, url: REAL[0][1] },
  ];
  const { query, prefilter } = fakeDb({ companies, jobs });
  for (const [, url] of [...STAGING, ...FORWARDED]) assert.match(url, prefilter);
  assert.match('https://tas-hyatt.taleo.net/careersection/10780/jobdetail.ftl?job=1', prefilter);
  assert.match('https://stgmassanf.taleo.net/careersection/2/jobdetail.ftl?job=1', prefilter);
  assert.doesNotMatch('https://westgate.taleo.net/careersection/2/jobdetail.ftl?job=1', prefilter);

  const plan = await planRetirement({ query });
  const byBoard = Object.fromEntries(plan.boards.map((b) => [b.slug, b.ids]));
  assert.deepEqual(byBoard, { stgsocgen: [10], hyatt: [11], stgdaimler: [13], burnsmcdonn: [14] });
  assert.equal(plan.total, 4);
  assert.equal(reasonFor(plan.boards.find((b) => b.slug === 'hyatt')),
    'sandbox board (FA-053): known:apply-forwarded taleo/hyatt');
});
