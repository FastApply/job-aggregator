'use strict';
/** We Recruit: the offline parts, fixtures trimmed from live pages 2026-12-08 (Japan Experience, Or en Cash, OCF). */
process.env.WERECRUIT_GAP_MS = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const werecruit = require('../src/adapters/werecruit');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const BOARD = fixture('werecruit-board.html');
const NO_BLOCK = fixture('werecruit-home-no-block.html');
const EMPTY = fixture('werecruit-empty.html');
const JOB = fixture('werecruit-job.html');

test('werecruit: the slug is the path segment after the language, from a bare name, a board URL or an offer URL', () => {
  assert.equal(werecruit.slugOf('Japan-Experience'), 'japan-experience');
  assert.equal(werecruit.slugOf('https://careers.werecruit.io/en/japan-experience'), 'japan-experience');
  assert.equal(werecruit.slugOf('https://careers.werecruit.io/fr/or-en-cash/offres/gerante-dagence-en-cogerance-hf-540e48'), 'or-en-cash');
  assert.equal(werecruit.slugOf('careers.werecruit.io/en-gb/idiap?x=1'), 'idiap');
  assert.equal(werecruit.slugOf('https://careers.werecruit.io/idiap'), 'idiap');
  assert.equal(werecruit.careerUrl('idiap'), 'https://careers.werecruit.io/en/idiap');
  assert.throws(() => werecruit.slugOf('https://careers.werecruit.io/fr'), /HTTP 404/);
  assert.throws(() => werecruit.slugOf('bad slug!'), /HTTP 404/);
  assert.throws(() => werecruit.slugOf(''), /HTTP 404/);
});

test('werecruit: the board page carries every offer as window.allOffers; the spontaneous-application link is not one of them', () => {
  const offers = werecruit.parseOffers(BOARD);
  assert.deepEqual(offers.map((o) => o.Slug), ['9522e3', 'd27b51', '9522e3']);
  assert.match(BOARD, /spontaneous-application-94d20a/);
  assert.equal(offers.some((o) => werecruit.isSpontaneous(o)), false);
  assert.equal(werecruit.isSpontaneous({ Url: 'https://careers.werecruit.io/fr/ocf/offres/candidature-spontanee-8bf8c0' }), true);
  assert.equal(werecruit.isSpontaneous({ TitleTranslated: 'Spontaneous application' }), true);
  assert.deepEqual(werecruit.boardMeta(BOARD), { companyName: 'Japan Experience', logoUrl: 'https://wio.blob.core.windows.net/werecruit/7e368261-98bb-4c62-8f4d-a7a478ce0d7c.png' });
});

test('werecruit: an empty board is an empty list; a page without the offers block is not, and points at the offers sub-page', () => {
  assert.deepEqual(werecruit.parseOffers(EMPTY), []);
  assert.equal(werecruit.parseOffers(NO_BLOCK), null);
  assert.equal(werecruit.parseOffers('<html><body>Down for maintenance</body></html>'), null);
  assert.equal(werecruit.parseOffers('<script>\n    window.allOffers = [{"Id": broken;\n</script>'), null);
  // The home page links the French sub-page; it is asked in English like everything else.
  assert.equal(werecruit.offersPageUrl(NO_BLOCK, 'or-en-cash'), 'https://careers.werecruit.io/en/or-en-cash/offres');
  assert.equal(werecruit.offersPageUrl(BOARD, 'japan-experience'), null);
});

test('werecruit: an offer becomes a job with the whole page text, not only the JSON-LD section', () => {
  const [o] = werecruit.parseOffers(BOARD);
  const posting = werecruit.parsePosting(JOB); // script type is written application/ld&#x2B;json
  assert.equal(posting.title, 'Conseiller voyage Japon F/H');
  const d = werecruit.pageDescription(JOB);
  assert.deepEqual(d.match(/<h2>[^<]*<\/h2>/g), ['<h2>L&#x27;entreprise</h2>', '<h2>Description du poste</h2>', '<h2>Profil recherch&#xE9;</h2>']);
  assert.match(d, /^<div><h2>L&#x27;entreprise<\/h2><p>Fond&eacute; en 1981/);
  assert.doesNotMatch(d, /9522e3d9-fc59/); // the "Réf: {GUID}" line
  assert.doesNotMatch(d, /style=|class="h4/);
  assert.ok(d.length > posting.description.length * 2);
  const j = werecruit.toJob(o, 'japan-experience', d, posting);
  assert.equal(j.external_id, 'werecruit_9522e3d9-fc59-4b90-a902-6c6b5afbceb4');
  assert.equal(j.title, 'Conseiller voyage Japon'); // the offer's own title, without the site's " F/H"
  assert.equal(j.location, 'Paris, Île-de-France, FR');
  assert.equal(j.employment_type, 'Permanent contract, Full-time');
  assert.equal(j.url, 'https://careers.werecruit.io/en/japan-experience/offers/conseiller-voyage-japon-9522e3');
  assert.equal(j.posted_at, '2026-12-03T17:34:34.378574+00:00');
  assert.equal(j.description, d);
  assert.deepEqual([j.department, j.workplace_type, j.salary_min, j.salary_max, j.salary_currency, j.salary_interval], [null, null, null, null, null, null]);
  assert.deepEqual(j.raw_data, { id: '9522e3d9-fc59-4b90-a902-6c6b5afbceb4', short_id: '9522e3', slug: 'japan-experience', hiring_company: 'Japan Experience', holding: 'IRASSHAI', language: 'fr-fr', postal_code: '75001' });
});

test('werecruit: an offer whose page was not read keeps its list fields; the JSON-LD text is the fallback', () => {
  const o = werecruit.parseOffers(BOARD)[1];
  const bare = werecruit.toJob(o, 'japan-experience');
  assert.deepEqual([bare.title, bare.location, bare.employment_type, bare.description],
    ['German Speaking Tour Guide', 'Toshima City, Tokyo, JP', 'Freelance, Part-time', null]);
  assert.equal(bare.url, 'https://careers.werecruit.io/en/japan-experience/offers/german-speaking-tour-guide-d27b51');
  const posting = werecruit.parsePosting(JOB);
  assert.equal(werecruit.toJob(o, 'japan-experience', null, posting).description, posting.description);
  assert.equal(werecruit.pageDescription('<html><body>nothing</body></html>'), null);
  assert.equal(werecruit.parsePosting('<html><body>nothing</body></html>'), null);
});

test('werecruit: a board whose only link is the spontaneous application is empty; one linking a real offer without the block is not', async () => {
  const OFFERLESS = fixture('werecruit-no-offers.html');
  assert.equal(werecruit.isOfferlessBoard(OFFERLESS, 'naver-france-paris'), true);
  // The link must be this board's own: another board's spontaneous link proves nothing here.
  assert.equal(werecruit.isOfferlessBoard(OFFERLESS, 'groupe-norac'), false);
  assert.equal(werecruit.isOfferlessBoard('<html><body>Down for maintenance</body></html>', 'naver-france-paris'), false);
  const withOffer = OFFERLESS.replace('</ul>', '<li><a href="https://careers.werecruit.io/en/naver-france-paris/offers/data-engineer-1a2b3c">x</a></li></ul>');
  assert.equal(werecruit.isOfferlessBoard(withOffer, 'naver-france-paris'), false);
  // alprofer: the spontaneous application linked by its short form under a "Candidature spontanée" button.
  const SHORT = '<a class="button font2  cta-primary button-style" href="/fr/alprofer/f9eebe">\n        Candidature spontan&#xE9;e\n    </a>';
  assert.equal(werecruit.isOfferlessBoard(SHORT, 'alprofer'), true);
  // The same short form under any other text could be a real offer.
  assert.equal(werecruit.isOfferlessBoard(SHORT.replace('Candidature spontan&#xE9;e', 'Comptable H/F'), 'alprofer'), false);
  // naver-france-paris: a "Submit" button on the short form, sharing the long link's hex.
  const BOTH = OFFERLESS.replace('</ul>', '</ul><a class="button" href="/en/naver-france-paris/978438">Apply now</a>');
  assert.equal(werecruit.isOfferlessBoard(BOTH, 'naver-france-paris'), true);
  assert.equal(werecruit.isOfferlessBoard(BOTH.replace('/978438"', '/1a2b3c"'), 'naver-france-paris'), false);
  // groupe-defontaine: no offer link at all, on this board's own page (its Organization JSON-LD).
  const BARE = '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Groupe DEFONTAINE","url":"https://careers.werecruit.io/fr/groupe-defontaine"}</script>';
  assert.equal(werecruit.isOfferlessBoard(BARE, 'groupe-defontaine'), true);
  assert.equal(werecruit.isOfferlessBoard(BARE, 'groupe-norac'), false);

  const real = global.fetch;
  const page = (b) => async () => new Response(b, { status: 200, headers: { "content-type": "text/html" } });
  try {
    global.fetch = page(OFFERLESS);
    const r = await werecruit.fetchJobs('naver-france-paris');
    assert.deepEqual(r.jobs, []);
    assert.equal(r.meta.companyName, 'NAVER FRANCE Paris');
    global.fetch = page(withOffer);
    await assert.rejects(werecruit.fetchJobs('naver-france-paris'), /unexpected page: no offers block \(retry\)/);
  } finally { global.fetch = real; }
});
