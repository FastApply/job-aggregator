'use strict';
/**
 * scripts/lib: the board parsers the laptop pull/map/promote pipeline shares (discovery, the Nordic
 * pulls, agg-logos). Offline only — the resolve* functions that fetch are checked for their
 * no-network paths (a link that already names its board, or a link on no known platform).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { boardFromUrl, nordicBoard, enterpriseBoard, newAtsBoard } = require('../scripts/lib/board-from-url');
const { recmanBoard, recmanAdId, resolveRecmanBoard } = require('../scripts/lib/recman-board');
const { hrmanagerBoard, resolveHrmanagerBoard } = require('../scripts/lib/hrmanager-board');
const { talentadoreBoard, talentadoreJobToken, resolveTalentadoreBoard } = require('../scripts/lib/talentadore-board');
const { resolveNordicBoards, resolveJobylonBoard, platformOf, cacheKey } = require('../scripts/lib/nordic-resolve');

test('boardFromUrl: common ATS links name their board', () => {
  const gh = boardFromUrl('https://boards.greenhouse.io/acme/jobs/1');
  assert.equal(gh.ats, 'greenhouse');
  assert.equal(gh.slug, 'acme');
  const oracle = boardFromUrl('https://ecqk.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/123');
  assert.deepEqual([oracle.ats, oracle.slug], ['oracle', 'ecqk.us2.CX_1']);
  const rippling = boardFromUrl('https://ats.rippling.com/acme-inc/jobs/abc');
  assert.deepEqual([rippling.ats, rippling.slug], ['rippling', 'acme-inc']);
});

test('boardFromUrl: Nordic, enterprise and newer platforms', () => {
  assert.deepEqual(nordicBoard('https://acme.varbi.com/se/what:job/jobID:1/').slug, 'acme');
  assert.equal(nordicBoard('https://career.example.se/jobs/1', { teamtailorHost: 'career.example.se' }).ats, 'teamtailor');
  const paycom = enterpriseBoard(`https://www.paycomonline.net/v4/ats/web.php/portal/${'a'.repeat(32)}/career-page`);
  assert.deepEqual([paycom.ats, paycom.slug], ['paycom', 'a'.repeat(32)]);
  assert.equal(enterpriseBoard('https://acme-sandbox.eightfold.ai/careers'), null, 'sandbox tenants are not boards');
  const gem = newAtsBoard('https://jobs.gem.com/Acme/123');
  assert.deepEqual([gem.ats, gem.slug], ['gem', 'acme']);
});

test('boardFromUrl: non-URLs give null', () => {
  assert.equal(boardFromUrl(''), null);
  assert.equal(boardFromUrl('not a url'), null);
  assert.equal(boardFromUrl(null), null);
});

test('recman: board label and ad id', async () => {
  assert.equal(recmanBoard('https://acme.recman.page/job/123'), 'acme');
  assert.equal(recmanBoard('https://apply.recman.page/job_post.php?id=5'), null, 'apply host names no board');
  assert.equal(recmanAdId('https://apply.recman.page/job_post.php?id=5'), '5');
  assert.equal(recmanAdId('https://acme.recman.page/job/77'), '77');
  assert.equal(await resolveRecmanBoard('https://acme.recman.io/jobs'), 'acme', 'no fetch when the URL names the board');
  assert.equal(await resolveRecmanBoard('https://example.com/'), null);
});

test('hrmanager: alias, media id and cid links', async () => {
  assert.deepEqual(hrmanagerBoard('https://candidate.hr-manager.net/vacancies/list.aspx?customer=acme'), { slug: 'acme' });
  assert.deepEqual(hrmanagerBoard('https://api.hr-manager.net/jobportal.svc/acme/positionlist/json/?mediaid=12'), { slug: 'acme:12' });
  assert.deepEqual(hrmanagerBoard('https://api.hr-manager.net/jobportal.svc/acme/positionlist/json/?mediaid=5'), { slug: 'acme' },
    'media 5 is the default homepage list');
  const cid = hrmanagerBoard('https://candidate.hr-manager.net/ApplicationInit.aspx?cid=99&ProjectId=1234&MediaId=7');
  assert.deepEqual(cid, { cid: '99', projectId: '1234', mediaId: '7', needsResolve: true });
  assert.equal(hrmanagerBoard('https://example.com/?customer=acme'), null);
  assert.deepEqual(await resolveHrmanagerBoard('https://candidate.hr-manager.net/x.aspx?customer=acme'), { slug: 'acme' });
});

test('talentadore: feed links name the board, apply links only the job', async () => {
  const b = talentadoreBoard('https://ats.talentadore.com/positions/AbC123/json');
  assert.deepEqual(b, { ats: 'talentadore', slug: 'AbC123', careerUrl: 'https://ats.talentadore.com/positions/AbC123/json', domain: 'ats.talentadore.com' });
  assert.equal(talentadoreBoard('https://staffpoint.talentadore.com/positions/Xy9/rss').slug, 'staffpoint/Xy9');
  assert.equal(talentadoreBoard('https://ats.talentadore.com/apply/some-title/Tok3n'), null);
  assert.equal(talentadoreJobToken('https://ats.talentadore.com/apply/some-title/Tok3n'), 'Tok3n');
  assert.deepEqual(await resolveTalentadoreBoard('https://ats.talentadore.com/positions/AbC123/json'), b);
  assert.equal(await resolveTalentadoreBoard('https://example.com/'), null);
});

test('nordic-resolve: platform detection and cache keys', () => {
  assert.equal(platformOf('https://recruit.visma.com/External/Assignment?guidAssignment=abc'), 'visma');
  assert.equal(platformOf('https://acme.recman.page/job/1'), 'recman');
  assert.equal(platformOf('https://candidate.hr-manager.net/ApplicationInit.aspx?cid=1'), 'hrmanager');
  assert.equal(platformOf('https://ats.talentadore.com/apply/x/Tok3n'), 'talentadore');
  assert.equal(platformOf('https://boards.greenhouse.io/acme'), null);
  assert.equal(cacheKey('https://acme.recman.page/job/1?utm_source=x&id=2'), 'https://acme.recman.page/job/1?id=2');
});

test('nordic-resolve: Visma boards come from the org number, without a fetch', async () => {
  const calls = [];
  const q = async (sql, params) => { calls.push(sql); return { rows: [] }; };
  const url = 'https://recruit.visma.com/External/Assignment?guidAssignment=abc';
  const bad = 'https://recruit.visma.com/External/Assignment?guidAssignment=def';
  const out = await resolveNordicBoards([{ url, org: '556677-8899' }, { url: bad, org: '12' }, { url: 'https://example.com/' }], q, { log: () => {} });
  assert.equal(out.get(url).ats, 'visma');
  assert.equal(out.get(url).slug, '5566778899');
  assert.equal(out.get(bad), null, 'not a 10-digit org number');
  assert.ok(!out.has('https://example.com/'), 'links on no Nordic platform are left out');
  assert.ok(calls.every((s) => /board_link_cache/.test(s)));
});

test('nordic-resolve: Jobylon job links resolve to the employer board only when asked', async () => {
  const jy = 'https://emp.jobylon.com/jobs/12345-backend-dev/?utm_source=platsbanken';
  assert.equal(platformOf(jy), null, 'off by default: discover-boards-from-urls.js resolves Jobylon itself');
  assert.equal(platformOf(jy, { jobylon: true }), 'jobylon');
  assert.equal(cacheKey(jy), 'https://emp.jobylon.com/jobs/12345/');
  assert.equal(cacheKey('https://emp.jobylon.com/applications/jobs/12345/'), 'https://emp.jobylon.com/jobs/12345/');

  const page = { ok: true, status: 200, text: async () => '<a href="/en/companies/678/">Acme</a>' };
  const b = await resolveJobylonBoard(jy, async (url) => { assert.equal(url, 'https://emp.jobylon.com/jobs/12345/'); return page; });
  assert.deepEqual(b, { ats: 'jobylon', slug: '678', careerUrl: 'https://emp.jobylon.com/companies/678/', domain: 'emp.jobylon.com' });
  assert.equal(await resolveJobylonBoard(jy, async () => ({ ok: false, status: 404, text: async () => '' })), null, 'a deleted ad');
  await assert.rejects(resolveJobylonBoard(jy, async () => ({ ok: false, status: 503, text: async () => '' })), /retry/, 'not cached as "no board"');
});

test('nordic-resolve: answers are cached, and readOnly writes nothing', async () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; return { ok: true, status: 200, text: async () => 'companies/42/' }; };
  try {
    for (const readOnly of [false, true]) {
      const writes = [];
      const q = async (sql, params) => {
        if (/^SELECT/.test(sql.trim())) return { rows: [{ url_key: 'https://emp.jobylon.com/jobs/1/', ats: 'jobylon', slug: '7', career_url: 'https://emp.jobylon.com/companies/7/', domain: 'emp.jobylon.com' }] };
        writes.push(params);
        return { rows: [] };
      };
      fetches = 0;
      const out = await resolveNordicBoards([{ url: 'https://emp.jobylon.com/jobs/1-a/' }, { url: 'https://emp.jobylon.com/jobs/2-b/' }], q,
        { log: () => {}, delayMs: 0, jobylon: true, readOnly });
      assert.equal(out.get('https://emp.jobylon.com/jobs/1-a/').slug, '7', 'from the cache');
      assert.equal(out.get('https://emp.jobylon.com/jobs/2-b/').slug, '42', 'fetched');
      assert.equal(fetches, 1);
      assert.equal(writes.length, readOnly ? 0 : 1);
    }
  } finally { globalThis.fetch = realFetch; }
});
