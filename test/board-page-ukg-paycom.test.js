'use strict';
// UKG Pro Recruiting boards (src/enrich/board-page.js): logo and website from the inline branding
// config (largeLogoSrc, logoHref), shapes from live boards 2026-12-10.
const test = require('node:test');
const assert = require('node:assert/strict');
const { extract, SUPPORTED } = require('../src/enrich/board-page');

const page = (logoHref, extra = '') => `<html><script>var board = { brand: { logoHref: '${logoHref}',
  largeLogoSrc: "/gam1502gmsp/JobBoard/4a72/Styles/GetLargeHeaderLogo?brandId=b1\\u0026m=63", smallLogoSrc: "/s" } };</script>${extra}</html>`;
const URL_ = 'https://gamestop.rec.pro.ukg.net/gam1502gmsp/JobBoard/4a72/';

test('UKG: the uploaded header logo and the website the logo links to', () => {
  assert.ok(SUPPORTED.includes('ukg'));
  assert.deepEqual(extract('ukg', page('https://www.gamestop.com'), { url: URL_, name: 'GameStop' }), {
    logo: 'https://gamestop.rec.pro.ukg.net/gam1502gmsp/JobBoard/4a72/Styles/GetLargeHeaderLogo?brandId=b1&m=63',
    website: 'gamestop.com', evidence: 'logo links to site', name: null,
  });
});

test('UKG: only the logo link counts as the website; careers-only domains are not the company site', () => {
  const other = '<a href="https://www.craigscruisers.com">craigscruisers.com</a>';
  assert.equal(extract('ukg', page('', other), { url: URL_, name: 'Rebounderz Adventure Parks' }).website, null,
    'a link elsewhere on the board names another business');
  assert.equal(extract('ukg', page('https://www.trooncareers.com/careers/'), { url: URL_, name: 'Troon' }).website, null);
  assert.equal(extract('ukg', page('https://recruiting.ultipro.com/x'), { url: URL_, name: 'X' }).website, null, 'a platform host is not a website');
});

test('Paycom: the client logo the portal shell preloads', () => {
  const html = `<html><head><title>Wilson Lumber Company</title>
    <link rel='preload' fetchpriority='high' href='/v4/ats/web.php/portal-customization/logo?clientkey=2f2cdfa5ecea6b650c91863b72a76d1b' as='image'>
    <link rel='preload' href='/v4/ats/web.php/portal-customization/logo?type=2&clientkey=2f2cdfa5ecea6b650c91863b72a76d1b' as='image'></head></html>`;
  const r = extract('paycom', html, { url: 'https://www.paycomonline.net/v4/ats/web.php/portal/2f2cdfa5ecea6b650c91863b72a76d1b/career' });
  assert.equal(r.logo, 'https://www.paycomonline.net/v4/ats/web.php/portal-customization/logo?clientkey=2f2cdfa5ecea6b650c91863b72a76d1b');
  assert.equal(r.name, 'Wilson Lumber Company');
  assert.ok(SUPPORTED.includes('paycom'));
});
