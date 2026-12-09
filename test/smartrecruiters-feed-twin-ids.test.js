'use strict';
/**
 * FastApply pref-match audit 2026-12-04 12h: SmartRecruiters rows mapped from aggregator feeds
 * took the feed's own id, because the id pattern wanted the posting id at the END of the URL while
 * SmartRecruiters puts it before the title slug. Each such row became a twin of the crawled row,
 * carrying the feed's work mode: NielsenIQ's "Sales Director, UK Government and Public Sector -
 * Remote" as smartrecruiters_72126619 beside the crawled smartrecruiters_744000154045360 (remote),
 * and Cornerstone's "Customer Service Representative" as smartrecruiters_94103073 and
 * smartrecruiters_<sha> beside smartrecruiters_3743990016504586 (remote), both twins on-site.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EXTERNAL_ID_CASE,
  URL_KEY,
  smartRecruitersPostingId,
  smartRecruitersUrlKeyForm,
} = require('../scripts/map-aggregators-local');

test('the posting id before the title slug is read', () => {
  assert.equal(
    smartRecruitersPostingId('jobs.smartrecruiters.com/NielsenIQ/744000154045360-sales-director-uk-government-and-public-sector-remote'),
    '744000154045360'
  );
  assert.equal(
    smartRecruitersPostingId('jobs.smartrecruiters.com/cornerstonebuildingbrandscareers/3743990016504586'),
    '3743990016504586'
  );
});

test('the old trailing-id form still reads, and a URL with no id reads none', () => {
  assert.equal(smartRecruitersPostingId('jobs.smartrecruiters.com/Acme/sales-manager-743999123456789'), '743999123456789');
  assert.equal(smartRecruitersPostingId('jobs.smartrecruiters.com/Acme'), null);
  assert.equal(smartRecruitersPostingId('jobs.smartrecruiters.com/Acme/12345-short-number'), null);
});

test('the SQL uses the same patterns as the JS twin', () => {
  const line = EXTERNAL_ID_CASE.split('\n').find((l) => /'smartrecruiters'/.test(l));
  assert.match(line, /substring\(bare from '\/\(\[0-9\]\{6,\}\)\(\?:-\[\^\/\]\*\)\?\$'\)/);
  assert.match(line, /substring\(bare from '-\(\[0-9\]\{6,\}\)\$'\), ext_id\)/);
});

test('a SmartRecruiters URL with and without its title slug is one dedup key', () => {
  const crawled = 'https://jobs.smartrecruiters.com/CornerstoneBuildingBrandsCareers/3743990016504586-customer-service-representative';
  const feed = 'https://jobs.smartrecruiters.com/cornerstonebuildingbrandscareers/3743990016504586';
  assert.equal(smartRecruitersUrlKeyForm(crawled).toLowerCase(), smartRecruitersUrlKeyForm(feed).toLowerCase());
  assert.match(URL_KEY('url'), /\(smartrecruiters\\\.com\/\[\^\/\]\+\/\[0-9\]\{6,\}\)-\[\^\/\]\*\$/);
  // Other hosts keep their slugs.
  const other = 'https://jobs.example.com/acme/3743990016504586-customer-service-representative';
  assert.equal(smartRecruitersUrlKeyForm(other), other);
});

const { isAtsRow, findFeedTwins } = require('../src/utils/feed-twins');

// The rows as the live board holds them on 2026-12-04 (ids and URLs real).
const NIQ_ATS = { id: 548284891, ats: 'smartrecruiters', external_id: 'smartrecruiters_744000154045360', url: 'https://jobs.smartrecruiters.com/NielsenIQ/744000154045360-sales-director-uk-government-and-public-sector-remote' };
const NIQ_FEED = { id: 1260457286, ats: 'smartrecruiters', external_id: 'smartrecruiters_72126619', url: 'https://jobs.smartrecruiters.com/NielsenIQ/744000154045360-sales-director-uk-government-and-public-sector-remote' };
const CBB_ATS = { id: 962226145, ats: 'smartrecruiters', external_id: 'smartrecruiters_3743990016504586', url: 'https://jobs.smartrecruiters.com/CornerstoneBuildingBrandsCareers/3743990016504586-customer-service-representative' };
const CBB_FEED = { id: 1080824251, ats: 'smartrecruiters', external_id: 'smartrecruiters_94103073', url: 'https://jobs.smartrecruiters.com/cornerstonebuildingbrandscareers/3743990016504586' };

test('a feed row under the ATS prefix with another id is not the ATS row', () => {
  assert.equal(isAtsRow(NIQ_ATS), true);
  assert.equal(isAtsRow(CBB_ATS), true);
  assert.equal(isAtsRow(NIQ_FEED), false);
  assert.equal(isAtsRow(CBB_FEED), false);
  // A prefixed row whose URL names no posting keeps the old reading.
  assert.equal(isAtsRow({ ats: 'workable', external_id: 'workable_ABC123', url: 'https://jobs.workable.com/view/xyz/role' }), true);
  // Case alone does not split a row from its URL.
  assert.equal(isAtsRow({ ats: 'ashby', external_id: 'ashby_9c7e66db-75a8-4320-8a52-0b66977f03e9', url: 'https://jobs.ashbyhq.com/SKELAR/9C7E66DB-75A8-4320-8A52-0B66977F03E9' }), true);
});

test('those twins are found against the live crawled row', async () => {
  const query = async (sql, params) => ({ rows: [NIQ_ATS, CBB_ATS].filter((r) => params[0].includes(r.external_id)) });
  const twins = await findFeedTwins([NIQ_FEED, CBB_FEED, NIQ_ATS, CBB_ATS], query);
  assert.equal(twins.get(NIQ_FEED.id), NIQ_ATS.id);
  assert.equal(twins.get(CBB_FEED.id), CBB_ATS.id);
  assert.equal(twins.has(NIQ_ATS.id), false);
  assert.equal(twins.has(CBB_ATS.id), false);
});
