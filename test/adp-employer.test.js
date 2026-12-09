'use strict';
// Phase 2.4, ADP Workforce Now employer website and name (src/enrich/adp-employer.js). Cases from
// live boards and their job descriptions on 2026-12-09.
const test = require('node:test');
const assert = require('node:assert/strict');
const { websiteFromCareerCenter, homeName, descriptionName, namesDomain } = require('../src/enrich/adp-employer');
const { factsFor } = require('../src/tasks/board-page-facts');

const careerCenter = (href) => ({ contentLinks: [
  { itemID: '0', linkTypeCode: { codeValue: 'IMG_LOGO' }, contentBody: { contentTitle: 'CL_7c358c41', embeddedData: '/apps/wfn/x/', links: href === undefined ? [] : [{ href, method: 'GET' }] } },
  { itemID: '1', linkTypeCode: { codeValue: 'WELCOME-TXT', longName: '<p>Join the ADEC family today!</p>' } },
] });

test('the website is the link behind the logo on the career page data', () => {
  assert.equal(websiteFromCareerCenter(careerCenter('https://www.firstcarbonsolutions.com/')), 'firstcarbonsolutions.com');
  assert.equal(websiteFromCareerCenter(careerCenter('www.bni.com')), 'bni.com', 'no scheme');
  assert.equal(websiteFromCareerCenter(careerCenter(undefined)), null);
  assert.equal(websiteFromCareerCenter(careerCenter(null)), null);
  assert.equal(websiteFromCareerCenter(careerCenter('https://www.linkedin.com/company/x')), null);
  assert.equal(websiteFromCareerCenter(careerCenter('https://workforcenow.adp.com/x')), null);
  assert.equal(websiteFromCareerCenter({}), null);
});

test('a home page names the employer only when the name states its domain', () => {
  assert.equal(homeName('<title>The Vasco Group | Fleet Services</title>', 'thevascogroup.com'), 'The Vasco Group');
  assert.equal(homeName('<title>4over Trade Printer - Wholesale Printing</title>', '4over.com'), '4over Trade Printer');
  assert.equal(homeName('<meta property="og:site_name" content="Data Intensity"><title>Home</title>', 'dataintensity.com'), 'Data Intensity');
  assert.equal(homeName('<title>Johnson Memorial Health l Franklin, Indiana</title>', 'johnsonmemorial.org'), 'Johnson Memorial Health');
  assert.equal(homeName('<title>Home</title>', 'adrad.com'), null);
  assert.equal(homeName('<title>Welcome to Our Website | Quality Service Since 1950</title>', 'rm.edu'), null);
  assert.equal(namesDomain('Johnson Memorial Health Franklin Indiana Hospital Services', 'johnsonmemorial.org'), false, 'a tagline is no name');
});

test('a name the descriptions state counts only when a domain they link to confirms it', () => {
  const gosecure = [{ description: '<p>GoSecure is recognized as a leader and innovator in cybersecurity solutions.</p><p>Apply: careers@gosecure.net</p>' },
    { description: '<p>GoSecure is seeking a SOC analyst.</p>' }];
  assert.deepEqual(descriptionName(gosecure), { name: 'GoSecure', domain: 'gosecure.net' });
  // A role phrase or a heading never matches a domain.
  const nurses = [{ description: '<p>What We&rsquo;re Looking For: Our Medical Assistants are the heart of the clinic. See https://www.orthoclinic.com</p>' }];
  assert.equal(descriptionName(nurses), null);
  // No domain at all: nothing, however often the name appears.
  assert.equal(descriptionName([{ description: 'Style Crest is seeking a skilled welder.' }, { description: 'Style Crest is hiring.' }]), null);
  // The career page's website confirms a name the descriptions state.
  assert.deepEqual(descriptionName([{ description: '<p>At Kurtz Bros. Inc., we make the good earth better. Kurtz Bros, Inc. is a family owned company.</p>' }], { website: 'kurtz-bros.com' }),
    { name: 'Kurtz Bros, Inc.', domain: 'kurtz-bros.com' });
  // A headline is stripped: "About Us Widelity is ..." -> Widelity.
  assert.equal(descriptionName([{ description: 'About Us Widelity is a U.S-based ICT advisory firm. www.widelity.com' }]).name, 'Widelity');
});

test('ADP boards are read through the career page data, then the website, then the descriptions', async () => {
  const pages = {
    'workforcenow.adp.com': () => ({ ok: true, status: 200, json: async () => careerCenter('https://www.thevascogroup.com') }),
    'thevascogroup.com': () => ({ ok: true, status: 200, text: async () => '<title>The Vasco Group | Fleet Services</title>' }),
  };
  const fetchImpl = async (url) => pages[new URL(url).hostname.replace(/^www\./, '')]();
  const r = await factsFor({ id: 1, ats: 'adp_workforcenow', ats_slug: '81da19df-51f7-4d56-bf65-d3194d3ce70e' }, { fetchImpl });
  assert.deepEqual([r.website, r.website_evidence, r.name, r.logo_url], ['thevascogroup.com', 'adp career center link', 'The Vasco Group', null]);

  // No website on the career page: the descriptions name it and link to it.
  const noSite = async () => ({ ok: true, status: 200, json: async () => careerCenter(undefined) });
  const q = async () => ({ rows: [{ description: 'Gigstreem is a leading Internet Service Provider. Learn more at https://gigstreem.com' },
    { description: 'Gigstreem is hiring field technicians.' }] });
  const r2 = await factsFor({ id: 2, ats: 'adp_workforcenow', ats_slug: 'x' }, { fetchImpl: noSite, q });
  assert.deepEqual([r2.website, r2.website_evidence, r2.name], ['gigstreem.com', 'named in job descriptions', 'Gigstreem']);

  const down = async () => ({ ok: false, status: 500 });
  assert.equal((await factsFor({ id: 3, ats: 'adp_workforcenow', ats_slug: 'x' }, { fetchImpl: down })).error, 'http 500');
});
