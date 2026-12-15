'use strict';
// scale.jobs externalIds (real ones, 2026-12-14 sample) -> our boards. The URL is a hiringcafe.com
// redirect, so this is the only way to the employer's board.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scaleJobsBoard } = require('../src/utils/scalejobs-board');

test('labels whose board is fully named', () => {
  const cases = [
    ['ext:workday___caci-wd1-external___software-engineer_334143', 'workday', 'caci', 'https://caci.wd1.myworkdayjobs.com/external'],
    ['ext:workday___franciscanalliance-wd5-fa_external_career_site___R1', 'workday', 'franciscanalliance', 'https://franciscanalliance.wd5.myworkdayjobs.com/fa_external_career_site'],
    ['ext:grnhse___waymo___7012345', 'greenhouse', 'waymo', 'https://boards.greenhouse.io/waymo'],
    ['ext:ashby___sentradel___39d77527-f9a1-4f85-a868-5f957f42ddc5', 'ashby', 'sentradel', 'https://jobs.ashbyhq.com/sentradel'],
    ['ext:adp___6a1a2c4d-441c-486d-99df-c1e34adacdfa___9201', 'adp_workforcenow', '6a1a2c4d-441c-486d-99df-c1e34adacdfa', null],
    ['ext:paycom___C1F48747BACFA6CCED3D4FE073580696___123', 'paycom', 'c1f48747bacfa6cced3d4fe073580696', null],
    ['ext:paylocity___fa9b835a-8112-420d-9c09-631d7b67b31c___4531909', 'paylocity', 'fa9b835a-8112-420d-9c09-631d7b67b31c', null],
    ['ext:dayforce___schwarzpartners___north-star-sheets-careers___77', 'dayforce', 'schwarzpartners/north-star-sheets-careers', 'https://jobs.dayforcehcm.com/en-US/schwarzpartners/NORTH-STAR-SHEETS-CAREERS'],
    ['ext:dayforce___sonifi___candidateportal___12', 'dayforce', 'sonifi', 'https://jobs.dayforcehcm.com/en-US/sonifi/CANDIDATEPORTAL'],
    ['ext:teamtailor___polypeptideus.teamtailor.com___5', 'teamtailor', 'polypeptideus', 'https://polypeptideus.teamtailor.com'],
    ['ext:teamtailor___careers.highscale.ai___9', 'teamtailor', 'careers.highscale.ai', 'https://careers.highscale.ai'],
    ['ext:zohorecruit___alliedbuildings___3', 'zoho', 'alliedbuildings', 'https://alliedbuildings.zohorecruit.com'],
    ['ext:isolvedhire___nhclv___4', 'isolved', 'nhclv', null],
    ['ext:eightfold___lockheedmartin___6', 'eightfold', 'lockheedmartin', 'https://lockheedmartin.eightfold.ai/careers'],
    ['ext:applicantpro___galtaero___1', 'applicantpro', 'galtaero', 'https://galtaero.applicantpro.com/jobs/'],
    ['ext:gem___scuba___1', 'gem', 'scuba', 'https://jobs.gem.com/scuba'],
    ['ext:hibob___verderliquids___1', 'hibob', 'verderliquids', 'https://verderliquids.careers.hibob.com/'],
    ['ext:trakstar___missionproduce___1', 'trakstar', 'missionproduce', 'https://missionproduce.hire.trakstar.com/'],
    ['ext:hireology___agemarkmanagement___1', 'hireology', 'agemarkmanagement', 'https://careers.hireology.com/agemarkmanagement'],
    ['ext:softgarden___kyoceraavx-us.softgarden.io___1', 'softgarden', 'kyoceraavx-us', 'https://kyoceraavx-us.softgarden.io/'],
  ];
  for (const [id, ats, slug, url] of cases) {
    const b = scaleJobsBoard(id);
    assert.ok(b, id);
    assert.equal(b.ats, ats, id);
    assert.equal(b.slug, slug, id);
    if (url) assert.equal(b.careerUrl, url, id);
    assert.match(b.careerUrl, /^https:\/\//, id);
  }
});

test('labels whose key is not in the id, or that do not match our boards, are left out', () => {
  for (const id of [
    'ext:workable___city_wide_facility_solutions___1',   // company-name key, not the Workable account
    'ext:talentreef___19290___1',
    'ext:hiringthing___onerorx___1',                     // host not in the id (white-label domains)
    'ext:dover___bed41f8f-a670-4e0c-a9c9-c2f8ef50b80d___1', // a GUID; we key Dover by name
    'ext:csod___turnerconstruction___1', 'ext:pageup___994___1',   // the site is missing
    'ext:softgarden___careers.example.com___1',          // not a softgarden.io host
    'ext:icims2___herzog___3770',                        // careers-/jobs-/no prefix: not in the id
    'ext:utipro___nat1059nhth___02b4dc60-27be-428b-aa7b-4f7b89a29f7a___1',   // the UKG host is missing
    'ext:oraclecloud___edvy.fa.us2___1',                 // the site is missing
    'ext:successfactors___com___archdioces___1',
    'ext:adhoc___ongov___1', 'ext:gusto___preseen-5a9f___1',                 // platforms we do not crawl
    'ext:eightfold___jobs.connectingcolorado.gov___1',   // a custom host, not a tenant
    'ext:workday___nosite___1', 'ext:ashby___bad slug!___1', 'not-an-id', null,
  ]) assert.equal(scaleJobsBoard(id), null, String(id));
});

test('the mapper places scale.jobs rows by externalId and the cycle maps them', () => {
  const mapper = fs.readFileSync(path.resolve(__dirname, '../scripts/map-aggregators-local.js'), 'utf8');
  assert.match(mapper, /await mapScaleJobs\(\);/);
  assert.match(mapper, /scalejobs:\s+\{ url:/);
  assert.match(fs.readFileSync(path.resolve(__dirname, '../scripts/sprout-cycle.sh'), 'utf8'), /,scalejobs,/);
  const pull = fs.readFileSync(path.resolve(__dirname, '../scripts/pull-aggregators-local.js'), 'utf8');
  assert.match(pull, /jobhose-sj\.scale\.jobs\/api\/search-jobs/);
});
