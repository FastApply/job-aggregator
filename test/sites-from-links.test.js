'use strict';
// Employer websites from web-graph links into our boards (src/enrich/sites-from-links.js). Cases
// from the 2026-12-10 dry run over the Common Crawl host graph.
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickSite, fanout } = require('../src/enrich/sites-from-links');

const BOARD = 'accenture.wd103.myworkdayjobs.com';
const links = (froms, to = BOARD) => froms.map((from) => ({ from, to }));

test('the global, exact-name site beats country and longer-named sites', () => {
  const froms = ['www.accenture.cn', 'm.accenture.cn', 'news.accenture.cn', 'www.accenture.com', 'accenturebrasil.com.br'];
  assert.deepEqual(pickSite(froms, 'Accenture Services S.R.L Company', fanout(links(froms))),
    { website: 'accenture.com', evidence: 'name in domain', linkingHosts: 1 });
  assert.equal(pickSite(['abbottbrasil.com.br', 'www.abbott.com'], 'Abbott Labs (Malaysia) Sdn. Bhd.', fanout(links(['abbottbrasil.com.br', 'www.abbott.com']))).website, 'abbott.com');
});

test('job sites and directories are excluded by fan-out; social and platform hosts never count', () => {
  const fan = fanout([
    ...links(['www.indeedish.com', 'acme.com']),
    ...['a', 'b', 'c', 'd'].map((x) => ({ from: 'www.jobsdirectory-acme.com', to: `${x}.wd1.myworkdayjobs.com` })),
  ]);
  assert.equal(pickSite(['www.jobsdirectory-acme.com', 'www.linkedin.com', 'acme.wd1.myworkdayjobs.com'], 'Acme', fan), null,
    'a domain linking to 4 boards is a directory, even with the name in it');
  assert.equal(pickSite(['acme.com'], 'Acme', fan).website, 'acme.com');
});

test('recruiting sites are not the company website; careers subdomains alone are not enough', () => {
  const froms = ['www.krogerfamilycareers.com'];
  assert.equal(pickSite(froms, 'Kroger', fanout(links(froms))), null);
  const td = ['careers.td.com'];
  assert.deepEqual(pickSite(td, 'The Toronto-Dominion Bank (Canada)', fanout(links(td))), { website: null, careersOnly: 'td.com' },
    'no name evidence: reported, not applied');
  const ok = ['careers.nokia.com', 'www.nokia.com'];
  assert.deepEqual(pickSite(ok, 'Nokia', fanout(links(ok))), { website: 'nokia.com', evidence: 'name in domain + careers subdomain links', linkingHosts: 2 });
});

test('the domain label must be made of the employer name, not merely contain part of it', () => {
  const { labelFitsName: f } = require('../src/enrich/sites-from-links');
  const keep = [['accenture', 'Accenture Services S.R.L Company'], ['williamssonomainc', 'Williams-Sonoma'], ['tenethealth', 'Tenet Healthcare Corporation'],
    ['sallybeautyholdings', 'Sally Beauty'], ['hitachi', 'Hitachi Energy'], ['walmart', 'Wal-Mart Stores East, LP'], ['mayoclinic', 'Mayo Clinic'],
    ['abbott', 'Abbott Labs (Malaysia) Sdn. Bhd.'], ['macys', "Macy's"], ['ohsu', 'Oregon Health & Science University'], ['jancoind', 'Janco Industries'],
    ['tmobile', 'Tmobile'], ['fmolhs', 'FMOLHS'], ['ebaptisthealthcare', 'Baptist Health Care'], ['texasagrilife', 'Texas A&M Agrilife Extension Service'], ['clarendaleatindianlake', 'Clarendale at Indian Lakes'],
    ['dcwater', 'DC Water'], ['uchealth', 'UC Health'], ['mygeorgiaplumber', 'My Georgia Plumber'], ['jmfamily', 'JM Family'], ['monarchnc', 'Monarch'], ['thurstoncountywa', 'Thurston County'], ['mymarinhealth', 'MarinHealth Medical Network'], ['globalcu', 'Global Credit Union'], ['horizonfc', 'Horizon Farm Credit']];
  const reject = [['oregonstate', 'Oregon Health & Science University'], ['xylemanalytics', 'Xylem'], ['krogerfamilycareers', 'Kroger'], ['omegahms', 'Omega US'],
    ['texasmuseums', 'Texas A&M Agrilife Extension Service'], ['blackboxed', 'Black Box'], ['thefeanimalhospital', '163087 Animal Medical Center San Rafael LP'], ['blackboxdigitallab', 'Black Box']];
  for (const [l, n] of keep) assert.equal(f(l, n), true, `${l} <- ${n}`);
  for (const [l, n] of reject) assert.equal(f(l, n), false, `${l} <- ${n}`);
});
