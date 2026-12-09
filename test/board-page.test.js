'use strict';
/**
 * Phase 2.3 board pages: per-platform logo anchors and the website rule (src/enrich/board-page.js),
 * image sniffing, and the apply step (src/tasks/board-page-facts.js) against a real Postgres when
 * TEST_PG_URL is set. HTML fragments are cut from live pages (2026-12-08).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { extract, websiteOf, registrable, isEmployerHost } = require('../src/enrich/board-page');
const { sniff, applyBoardPageFacts, sharedByOneBrand, retractNonEmployerDomains } = require('../src/tasks/board-page-facts');
const { load, DIR } = require('../src/db/migrations');

test('careerplug: the uploaded logo, never the og:image art; the website link that names its host', () => {
  const html = `<meta property="og:image" content="https://djwmpmz818tx4.cloudfront.net/assets/cplook/careerplug-og.png">
    <img alt="Handyman Connection of Mason, OH" src="https://d2zpdrfrohaf9r.cloudfront.net/system/logos/8768/thumb/H.png?1">
    <img border="0" alt="Handyman Connection of Mason, OH" src="https://d2zpdrfrohaf9r.cloudfront.net/system/logos/8768/original/H.png?1" />
    <a href="http://www.handymanconnection.com/mason">www.handymanconnection.com</a>
    <a href="https://www.facebook.com/careerplug">Facebook</a>`;
  assert.deepEqual(extract('careerplug', html, { url: 'https://handymanbutl-career-com.careerplug.com/account', name: 'Handyman Connection of Mason, OH' }),
    { logo: 'https://d2zpdrfrohaf9r.cloudfront.net/system/logos/8768/original/H.png?1', website: 'handymanconnection.com', evidence: 'link names host', name: null });
  assert.equal(extract('careerplug', '<meta property="og:image" content="https://x/cplook/a.png">', { url: 'https://a.careerplug.com/' }).logo, null);
});

test('smartrecruiters: the company logo, not the footer wordmark; "Home Page" is the website', () => {
  const html = `<img src="https://av-www.smartrecruiters.com/sr-logo/1.0.21/sr-sap/wordmark.svg" alt="" class="footer-logo">
    <img src="https://c.smartrecruiters.com/sr-company-logo-prod/580a382fe4b0c1dd234d12b6/150px?r=s3" alt="Career Guidant">
    <a href="http://www.careerguidant.com/about-us.html">Home Page</a>`;
  const r = extract('smartrecruiters', html, { url: 'https://careers.smartrecruiters.com/careerguidant', name: 'Career Guidant' });
  assert.equal(r.logo, 'https://c.smartrecruiters.com/sr-company-logo-prod/580a382fe4b0c1dd234d12b6/150px?r=s3');
  assert.deepEqual([r.website, r.evidence], ['careerguidant.com', 'link says website']);
});

test('dayforce: the real logo URL inside the _next/image srcSet; successfactors: img.logo, protocol-relative', () => {
  const day = '<img alt="" test-id="header-logo" srcSet="/_next/image?url=https%3A%2F%2Fus261.dayforcehcm.com%2FCandidatePortal%2Fen-US%2Ftempus%2FGo%3Fitem%3D226&amp;w=640&amp;q=75 1x">';
  assert.equal(extract('dayforce', day, { url: 'https://jobs.dayforcehcm.com/en-US/tempus/CANDIDATEPORTAL' }).logo,
    'https://us261.dayforcehcm.com/CandidatePortal/en-US/tempus/Go?item=226');
  const sf = '<img class="logo" src="//rmkcdn.successfactors.com/837ec6c9/9a0bcdb6-c.png" alt="" />';
  assert.equal(extract('successfactors', sf, { url: 'https://careers.somerset.gov.uk/' }).logo, 'https://rmkcdn.successfactors.com/837ec6c9/9a0bcdb6-c.png');
});

test('icims: only an image served from the website the page links to; lazy data-src is read', () => {
  const html = `<img src="data:image/gif;base64,R0lGOD" data-src="https://meltonheating.com/wp-content/uploads/logo.png">
    <img src="https://cdn.icims.com/vendor.png"><a href="https://meltonheating.com/">Visit our website</a>`;
  const r = extract('icims', html, { url: 'https://careers-meltonheating.icims.com/', name: "Melton's Heating" });
  assert.deepEqual([r.logo, r.website], ['https://meltonheating.com/wp-content/uploads/logo.png', 'meltonheating.com']);
});

test('website: a board on the employer domain names it; unrelated links without evidence never count', () => {
  assert.deepEqual(websiteOf('<a href="https://www.somerset.gov.uk/jobs">Working with us</a>', { name: 'Somerset Council', pageHost: 'careers.somerset.gov.uk' }),
    { website: 'somerset.gov.uk', evidence: 'board on own domain' });
  assert.equal(websiteOf('<a href="https://www.randompartner.com/">Partner</a>', { name: 'Acme', pageHost: 'acme.teamtailor.com' }), null);
  assert.equal(websiteOf('<a href="https://www.linkedin.com/company/acme">acme website</a>', { name: 'Acme', pageHost: 'a.teamtailor.com' }), null);
  // An "Employee login" link or an SSO redirect is no employer website (40 boards linked microsoftonline.com).
  assert.equal(websiteOf('<a href="https://login.microsoftonline.com/x">Acme website login</a>', { name: 'Acme', pageHost: 'a.teamtailor.com' }), null);
  assert.equal(websiteOf('', { name: 'Acme', pageHost: 'acme.okta.com' }), null);
  for (const h of ['login.microsoftonline.com', 'acme.okta.com', 'eur01.safelinks.protection.outlook.com', 'form.jotform.com', 'linktr.ee', 'dayforce.com', 'x.wixsite.com'])
    assert.equal(isEmployerHost(h), false, h);
  for (const h of ['officepride.com', 'live.solique.ch', 'acme.com']) assert.equal(isEmployerHost(h), true, h);
  assert.equal(registrable('careers.example.co.uk'), 'example.co.uk');
  assert.equal(registrable('www.jobs.example.com'), 'example.com');
});

test('image format comes from the bytes, not the label', () => {
  assert.equal(sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/png');
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(sniff(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml');
  assert.equal(sniff(Buffer.from([0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0])), 'image/x-icon');
  assert.equal(sniff(Buffer.from('<!doctype html><html><body>login</body></html>')), null);
});

test('Postgres: apply fills empty logos and guessed websites, refuses shared bytes, keeps better values',
  { skip: !process.env.TEST_PG_URL }, async () => {
    const { Client } = require('pg');
    const c = new Client({ connectionString: process.env.TEST_PG_URL });
    await c.connect();
    const schema = `board_page_test_${process.pid}`;
    const q = (sql, p) => c.query(sql, p);
    try {
      await q(`CREATE SCHEMA ${schema}`);
      await q(`SET search_path = ${schema}`);
      await q('CREATE TABLE companies (id int PRIMARY KEY, employer_id int, company_name text, logo_url text, index_dirty_at timestamp, last_crawl_jobs int)');
      for (const v of ['0017', '0019', '0020']) for (const s of load(DIR).find((m) => m.version === v).statements) await q(s);
      await q(`INSERT INTO employers (id, key, logo_url, logo_source, domain, domain_source) VALUES
        (1, 'board:1', NULL, NULL, 'acme.com', 'board'),          -- guessed site: replaced
        (2, 'board:2', 'https://kept/logo.png', 'board', 'beta.io', 'board_page'),
        (3, 'board:3', NULL, NULL, NULL, NULL), (4, 'board:4', NULL, NULL, NULL, NULL),
        (5, 'board:5', NULL, NULL, NULL, NULL), (6, 'board:6', NULL, NULL, NULL, NULL)`);
      await q(`INSERT INTO companies (id, employer_id, company_name) VALUES (1,1,'Acme'),(2,2,'Beta'),
        (3,3,'Fish Window Cleaning'),(4,4,'Holmstrom Wealth'),(5,5,'Haydo LLC'),(6,6,'Orion Dental')`);   // one image, unrelated names: a default
      await q(`INSERT INTO board_page_facts (company_id, ats, logo_url, logo_sha1, website, website_evidence) VALUES
        (1, 'teamtailor', 'https://cdn/acme.png', 'a1', 'acmecorp.com', 'link names host'),
        (2, 'teamtailor', 'https://cdn/beta.png', 'b1', 'other.io', 'link names host'),
        (3, 'careerplug', 'https://cdn/default.png', 'zz', NULL, NULL), (4, 'careerplug', 'https://cdn/default.png', 'zz', NULL, NULL),
        (5, 'careerplug', 'https://cdn/default.png', 'zz', NULL, NULL), (6, 'careerplug', 'https://cdn/default.png', 'zz', NULL, NULL)`);
      const dry = await applyBoardPageFacts(q, {});
      assert.deepEqual([dry.logos, dry.sharedRefused, dry.websites], [1, 4, 1]);
      assert.equal((await q("SELECT count(*)::int n FROM employers WHERE logo_source = 'board_page'")).rows[0].n, 0, 'dry run writes nothing');
      const t = await applyBoardPageFacts(q, { apply: true, sleep: async () => {} });
      // Board 2 takes its own page logo although its employer kept a logo from elsewhere.
      assert.deepEqual(t.written, { employerLogos: 1, employerWebsites: 1, employerNames: 0, boardLogos: 2 });
      // A rerun after the employer write landed still fills a board logo the first run did not reach.
      await q('UPDATE companies SET logo_url = NULL WHERE id = 1');
      const again = await applyBoardPageFacts(q, { apply: true, sleep: async () => {} });
      assert.deepEqual(again.written, { employerLogos: 0, employerWebsites: 0, employerNames: 0, boardLogos: 1 });

      // Phase 2.4 names: a weak board-sourced name takes the page name when it matches the board;
      // a good name, a name another source set, and a page name for some other business are kept.
      await q(`INSERT INTO employers (id, key, name, name_source) VALUES (7, 'board:7', '0005a0af-b8ae-4a24-9ae3-458109fffbda', 'board'),
        (8, 'board:8', 'proslide', 'board'), (9, 'board:9', 'foodlabs', 'board'), (10, 'board:10', 'Acme Corp', 'board'),
        (11, 'board:11', 'leepforward', 'clean'), (16, 'board:16', '91aae1cb-6d4a-40ea-addd-35d25d9b22a2', 'board')`);
      await q(`INSERT INTO companies (id, employer_id, company_name) VALUES (7,7,'0005a0af-b8ae-4a24-9ae3-458109fffbda'),
        (8,8,'proslide'),(9,9,'foodlabs'),(10,10,'Acme Corp'),(11,11,'leepforward'),(16,16,'91aae1cb-6d4a-40ea-addd-35d25d9b22a2')`);
      await q(`INSERT INTO board_page_facts (company_id, ats, name) VALUES (7, 'paylocity', 'Woodmans Inc'),
        (8, 'bamboohr', 'Proslide Technology'), (9, 'teamtailor', 'Atlantic.vc'), (10, 'teamtailor', 'Acme Corporation'),
        (11, 'bamboohr', 'LEEP Forward'), (16, 'paylocity', 'DO NOT USE')`);
      const n = await applyBoardPageFacts(q, { apply: true, sleep: async () => {} });
      assert.equal(n.written.employerNames, 2);
      assert.equal(n.namesUnmatched, 1);
      assert.equal(n.namesPlaceholder, 1, "a board whose page says 'DO NOT USE' keeps its name");
      assert.deepEqual((await q('SELECT id, name, display_name, name_source FROM employers WHERE id >= 7 ORDER BY id')).rows, [
        { id: 7, name: 'Woodmans Inc', display_name: 'Woodmans', name_source: 'board_page' },
        { id: 8, name: 'Proslide Technology', display_name: 'Proslide Technology', name_source: 'board_page' },
        { id: 9, name: 'foodlabs', display_name: null, name_source: 'board' },
        { id: 10, name: 'Acme Corp', display_name: null, name_source: 'board' },
        { id: 11, name: 'leepforward', display_name: null, name_source: 'clean' },
        { id: 16, name: '91aae1cb-6d4a-40ea-addd-35d25d9b22a2', display_name: null, name_source: 'board' },
      ]);
      const e = (await q('SELECT id, logo_url, logo_source, domain, domain_source FROM employers WHERE id IN (1,2) ORDER BY id')).rows;
      assert.deepEqual(e[0], { id: 1, logo_url: 'https://cdn/acme.png', logo_source: 'board_page', domain: 'acmecorp.com', domain_source: 'board_page' });
      assert.deepEqual(e[1], { id: 2, logo_url: 'https://kept/logo.png', logo_source: 'board', domain: 'beta.io', domain_source: 'board_page' });
      assert.equal((await q('SELECT logo_url FROM companies WHERE id = 1')).rows[0].logo_url, 'https://cdn/acme.png');

      // A sign-in host is never written as a website, and one written before the rule is retracted;
      // a website from another source is left alone.
      await q(`INSERT INTO employers (id, key, domain, domain_source) VALUES (12, 'board:12', NULL, NULL),
        (13, 'board:13', 'okta.com', 'board'), (14, 'board:14', 'outlook.com', 'board_page'), (15, 'board:15', 'live.com', 'clean')`);
      await q("INSERT INTO companies (id, employer_id, company_name) VALUES (12, 12, 'Gamma')");
      await q("INSERT INTO board_page_facts (company_id, ats, website, website_evidence) VALUES (12, 'teamtailor', 'microsoftonline.com', 'link says website')");
      assert.equal((await applyBoardPageFacts(q, {})).websites, 0);
      assert.equal((await retractNonEmployerDomains(q, {})).retract, 2, 'a dry run counts');
      assert.equal((await retractNonEmployerDomains(q, { apply: true })).retracted, 2);
      assert.deepEqual((await q('SELECT id, domain FROM employers WHERE id IN (13, 14, 15) ORDER BY id')).rows,
        [{ id: 13, domain: null }, { id: 14, domain: null }, { id: 15, domain: 'live.com' }]);
    } finally {
      await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await c.end();
    }
  });

test('light logos: white on transparent is light; a coloured mark, an opaque logo or dark SVG is not', () => {
  const { measureRgba, measureSvg, measureLogo } = require('../src/enrich/logo-light');
  const img = (w, h, px) => { const d = new Uint8Array(w * h * 4); for (let i = 0; i < w * h; i++) d.set(px(i), i * 4); return d; };
  const W = 100, H = 40;
  // 70% transparent, the rest white: Itero / O'Learys.
  assert.equal(measureRgba(img(W, H, (i) => (i % 10 < 7 ? [0, 0, 0, 0] : [255, 255, 255, 255])), W, H).light, true);
  // Same, but a fifth of the visible pixels are blue: Enerlis' dots stay visible on white.
  assert.equal(measureRgba(img(W, H, (i) => (i % 10 < 7 ? [0, 0, 0, 0] : i % 10 === 9 ? [20, 90, 220, 255] : [255, 255, 255, 255])), W, H).light, false);
  // Opaque white background with dark text: fine on white.
  assert.equal(measureRgba(img(W, H, (i) => (i % 10 === 0 ? [10, 10, 10, 255] : [255, 255, 255, 255])), W, H).light, false);
  assert.equal(measureSvg('<svg><style>.st0{fill:#FFFFFF;}</style><polygon class="st0"/></svg>').light, true);
  assert.equal(measureSvg('<svg><path fill="#fff"/><path fill="#E4002B"/></svg>').light, false);
  assert.equal(measureSvg('<svg><path d="M0"/></svg>'), null, 'no colour named: unknown');
  assert.equal(measureLogo(Buffer.from('GIF89a......'), 'image/gif'), null, 'undecoded format: unknown, not skipped');
  // A real PNG through pngjs.
  const { PNG } = require('pngjs');
  const png = new PNG({ width: W, height: H });
  png.data.set(img(W, H, (i) => (i % 10 < 7 ? [0, 0, 0, 0] : [250, 250, 250, 255])));
  assert.equal(measureLogo(PNG.sync.write(png), 'image/png').light, true);
});

test('a shared image is a brand logo when its employers share a name, a default when they do not', () => {
  assert.equal(sharedByOneBrand(['Adam Herndon - State Farm Agent', 'Adam Hopkins - State Farm', 'Beth Lo State Farm Insurance', 'Carl Ng']), true);
  assert.equal(sharedByOneBrand(['keyruscolombia', 'keyrusbrazil', 'keyrusbelgium', 'Keyrus Canada']), true);
  assert.equal(sharedByOneBrand(['The NOW Fort Worth', 'The NOW Midtown', 'The NOW Wake Forest', 'The NOW Pasadena']), true);
  assert.equal(sharedByOneBrand(['OEC', 'OEC', 'OEC', 'OEC']), true);
  assert.equal(sharedByOneBrand(['Blo Homewood', 'Blo Blow Dry Bar', 'Blo Scottsdale', 'Blo Lakeshore']), true);
  assert.equal(sharedByOneBrand(['Fish Window Cleaning', 'Holmstrom Wealth', 'Haydo LLC', "Baehr's Professional"]), false);
  assert.equal(sharedByOneBrand([null, '', null, '  ']), false, 'empty names are no brand');
});
