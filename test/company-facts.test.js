'use strict';
// Company facts from job boards (src/utils/company-facts.js), values as the boards sent them on
// 2026-12-14 samples.
const test = require('node:test');
const assert = require('node:assert');
const f = require('../src/utils/company-facts');
const fs = require('fs');
const path = require('path');

test('size: every board lands on LinkedIn buckets', () => {
  assert.equal(f.sizeBucket('10,001+ employees'), '10,001+');          // Resumly
  assert.equal(f.sizeBucket('2-10 employees'), '1-10');
  assert.equal(f.sizeBucket('51-200'), '51-200');                       // Simplify
  assert.equal(f.sizeBucket('1,001-5,000'), '1,001-5,000');
  assert.equal(f.sizeBucket(10001), '10,001+');                         // Sprout: a bucket floor
  assert.equal(f.sizeBucket('501'), '501-1,000');
  assert.equal(f.sizeBucket('32634'), '10,001+');                       // Sprout: a headcount
  assert.equal(f.sizeBucket('10000'), '5,001-10,000');
  for (const junk of [null, '', 'n/a', 'big', 0, -5]) assert.equal(f.sizeBucket(junk), null, String(junk));
});

test('headcount: exact counts only, not Sprout bucket floors', () => {
  assert.equal(f.headcount('25,826'), 25826);
  assert.equal(f.headcount(32634, { bucketFloorsAreNotCounts: true }), 32634);
  assert.equal(f.headcount(10001, { bucketFloorsAreNotCounts: true }), null);
  assert.equal(f.headcount(51, { bucketFloorsAreNotCounts: true }), null);
  assert.equal(f.headcount('x'), null);
});

test('industry, funding, website', () => {
  assert.equal(f.industry('  Hospitals and Health Care '), 'Hospitals and Health Care');
  assert.equal(f.industry('N/A'), null);
  assert.equal(f.fundingStage('Series B'), 'Series B');
  assert.equal(f.fundingTotal('2918920000'), 2918920000);
  assert.equal(f.fundingTotal(0), null, "Resumly's 0 means unknown");
  assert.equal(f.fundingTotal(329668886740), null, 'over $100B is a debt facility, not money raised');
  const names = new Set(['Software Development', 'Retail']);
  assert.equal(f.industry('Retail', names), 'Retail');
  assert.equal(f.industry('Customer Service & Support', names), null, 'a job category is not an industry');
  assert.equal(f.websiteHost('https://www.Acme.com/careers?x=1'), 'acme.com');
  assert.equal(f.websiteHost('dollargeneral.com'), 'dollargeneral.com');
  assert.equal(f.websiteHost('not a url'), null);
});

test('H-1B: a sponsoring posting makes a sponsor; "no" only from the company', () => {
  assert.equal(f.h1bSponsor({ company: [true] }), true);
  assert.equal(f.h1bSponsor({ postingsYes: 1 }), true);
  assert.equal(f.h1bSponsor({ company: [false], postingsYes: 2 }), true);
  assert.equal(f.h1bSponsor({ company: [false] }), false);
  assert.equal(f.h1bSponsor({ postingsYes: 0 }), null, 'postings that do not sponsor say nothing about the company');
  assert.equal(f.h1bSponsor(), null);
});

test('pick: source priority first, then the value most postings gave', () => {
  const c = [{ source: 'sprout', value: '51-200', n: 90 }, { source: 'simplify', value: '201-500', n: 3 }, { source: 'simplify', value: '11-50', n: 7 }];
  assert.deepEqual(f.pick('size_bucket', c), { value: '11-50', source: 'simplify' });
  assert.deepEqual(f.pick('size_bucket', [{ source: 'resumly', value: '10,001+', n: 1 }, ...c]), { value: '10,001+', source: 'resumly' });
  assert.equal(f.pick('size_bucket', [{ source: 'aiapply', value: '1-10', n: 5 }]), null, 'a source not ranked for the field is ignored');
  assert.equal(f.pick('industry', []), null);
});

test('migration 0029 adds nullable columns only', () => {
  const sql = fs.readFileSync(path.resolve(__dirname, '../migrations/0029_employers_company_facts.sql'), 'utf8');
  for (const col of ['size_bucket', 'headcount', 'industry', 'h1b_sponsor', 'funding_stage', 'funding_total_usd', 'facts_at']) {
    assert.match(sql, new RegExp(`ADD COLUMN IF NOT EXISTS ${col} `), col);
  }
  assert.doesNotMatch(sql, /DEFAULT|NOT NULL/);
});

test('the enrichment joins board to board with the mapper\'s own rules', () => {
  const { boardSql } = require('../scripts/enrich-employers-from-boards');
  const { ATS_CASE, SLUG_CASE } = require('../scripts/map-aggregators-local');
  const sql = boardSql('resumly');
  assert.ok(sql.includes(ATS_CASE) && sql.includes(SLUG_CASE));
  assert.match(sql, /WHERE ats <> 'direct'/);
  assert.match(boardSql('resumly', { newPlatforms: true }), /GROUP BY url/);
  // A jsonb path expression is bracketed before the cast (hirelayer's company.domain failed without).
  assert.match(boardSql('hirelayer'), /\(payload#>>'\{company,domain\}'\)::text AS website/);
});

test('Tsenta company.stage: snake case to the shared words; vague stages stay unknown', () => {
  assert.equal(f.tsentaFundingStage('series_b'), 'Series B');
  assert.equal(f.tsentaFundingStage('public'), 'IPO');
  assert.equal(f.tsentaFundingStage('series_d_plus'), 'Series D+');
  assert.equal(f.tsentaFundingStage('bootstrapped'), null);
  assert.equal(f.tsentaFundingStage('other_round'), null);
  assert.equal(f.tsentaFundingStage(null), null);
  // Simplify's stage outranks Tsenta's; TrueUp only fills a domain the others left empty.
  assert.deepEqual(f.pick('funding_stage', [{ source: 'tsenta', value: 'Seed', n: 9 }, { source: 'simplify', value: 'Series A', n: 1 }]), { value: 'Series A', source: 'simplify' });
  assert.deepEqual(f.pick('domain', [{ source: 'trueup', value: 'acme.com', n: 5 }, { source: 'tsenta', value: 'acme.io', n: 1 }]), { value: 'acme.io', source: 'tsenta' });
});
