#!/usr/bin/env node
/**
 * Turn the pulled aggregator records (agg_raw) into EMPLOYERS in staging: one company row per job
 * board we crawl. No jobs.
 *
 * The pull stores each aggregator's answer verbatim. This step reads each posting's URL, names the
 * employer's own job board from it (greenhouse/acme, acme.wd5.myworkdayjobs.com, ...), and creates
 * that board as a company if we do not have it. Our own crawler then fetches the board's jobs, as it
 * does for every other company: the aggregator's copy of a job is never stored.
 *
 * Product rule (2026-12-14): boards are a source of employers, not of jobs, and no company we do
 * not automate enters the database. So a posting is used only when its board is on a platform we
 * crawl (src/utils/supported-ats.js). Everything else is skipped: employers' own sites ('direct'),
 * Simplify's internal pages, and platforms with no adapter. The employer's name is set here; its
 * logo comes from scripts/logo-review/agg-logos.js, and its size, industry, H-1B sponsorship and
 * funding from scripts/enrich-employers-from-boards.js (owner's decision 2026-12-14, which replaced
 * the earlier rule of keeping only facts our own crawl finds). Both join board to board with the
 * ATS_CASE and SLUG_CASE rules below.
 *
 * Runs repeatedly (sprout-cycle.sh, SINCE = the previous run): a board not created now is created
 * by a later run that sees it. promote-missing-to-prod.js SOURCE=boards then ships the new boards
 * to production, where the worker crawls them at once (last_synced_at is NULL).
 *
 * Set-based on purpose: millions of raw rows through a per-row JS loop is hours of round trips; the
 * same work as a few SQL statements is minutes.
 *
 *   node scripts/map-aggregators-local.js                 # shadow: counts only
 *   APPLY=1 node scripts/map-aggregators-local.js         # write staging companies
 *   SOURCES=jobloo,trueup APPLY=1 node ...                # one source at a time
 *
 * Env: APPLY, SOURCES, SINCE, STALE_MONTHS, RESUME, DB (staging only).
 */
const { Pool } = require('pg');
const { realCompanyNameSql } = require('../src/utils/aggregator-fields');
const { SUPPORTED_ATS } = require('../src/utils/supported-ats');
const { boardFromUrl, HOST_SQL_REGEX } = require('../src/utils/new-ats-urls');
const { scaleJobsBoard } = require('../src/utils/scalejobs-board');
const { boardOnParsedPlatform, PARSED_HOST_SQL_REGEX } = require('./lib/board-from-url');

const DB = process.env.DB || 'postgres://codev@localhost:5432/jobs_local';
{
  const h = (() => { try { return new URL(DB).hostname; } catch { return ''; } })();
  if (!['localhost', '127.0.0.1', '::1'].includes(h)) { console.error('Refusing: staging only.'); process.exit(1); }
}
const APPLY = process.env.APPLY === '1';
const STALE_MONTHS = parseInt(process.env.STALE_MONTHS || '0', 10);   // 0 = keep every posting
const RESUME = process.env.RESUME === '1';   // reuse agg_mapped from a previous run
// Only look at records pulled since this moment. The pulls keep running for days, so a sweep that
// re-reads all 4.7M raw rows to find the last hour's arrivals spends ~15 minutes scanning to find
// a few new boards. SINCE keeps a repeat pass proportional to what actually arrived.
const SINCE = process.env.SINCE || '';
const SOURCES = (process.env.SOURCES || '').split(',').map((s) => s.trim()).filter(Boolean);
const pool = new Pool({ connectionString: DB, max: 3, statement_timeout: 0 });
const q = (sql, params) => pool.query(sql, params);
const n = (v) => Number(v).toLocaleString();

/**
 * Read a posting date whatever shape the source sends: jobloo gives epoch milliseconds
 * (1784851200000), trueup epoch seconds, liftmycv fractional seconds, the rest ISO strings. An
 * unguarded ::timestamptz on the millisecond form aborts the whole statement, so anything that
 * does not match a known shape becomes NULL rather than an error.
 */
const TS = (expr) => `CASE
    WHEN (${expr}) ~ '^[0-9]{13}$'            THEN to_timestamp((${expr})::bigint / 1000.0)
    WHEN (${expr}) ~ '^[0-9]{9,10}(\\.[0-9]+)?$' THEN to_timestamp((${expr})::double precision)
    WHEN (${expr}) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN (${expr})::timestamptz
    ELSE NULL END`;

// Per-source field names. Every aggregator calls the same thing something different; this is the
// only place that knows which.
const FIELDS = {
  liftmycv:   { url: "payload->>'jobUrl'", title: "payload->>'role'", company: "payload->>'company'", location: "payload->>'location'", desc: "coalesce(payload->>'description', payload->>'formattedDescription')", posted: TS("payload->>'jobCreatedAt'"), workplace: "lower(payload->>'workplaceType')", etype: 'NULL', smin: 'NULL', smax: 'NULL', scur: 'NULL' },
  wonsulting: { url: "payload->>'apply_url'", title: "payload->>'job_title'", company: "payload->>'company'", location: "payload->>'location'", desc: "payload->>'description'", posted: TS("payload->>'posted_at'"), workplace: "lower(payload->>'work_setting')", etype: "payload->>'job_type'", smin: "payload->>'min_salary'", smax: "payload->>'max_salary'", scur: "'USD'" },
  jobhose:    { url: "payload->>'url'", title: "payload->>'title'", company: "payload->>'organization'", location: "coalesce(payload#>>'{jobLocations,0,city}', payload#>>'{locationsAltRaw,0}')", desc: "coalesce(payload->>'descriptionHtml', payload->>'descriptionText')", posted: TS("payload->>'datePosted'"), workplace: "lower(payload->>'aiWorkArrangement')", etype: "payload->>'employmentType'", smin: "payload->>'aiSalaryAnnualMin'", smax: "payload->>'aiSalaryAnnualMax'", scur: "payload->>'aiSalaryCurrency'" },
  // scale.jobs (Jobhose's 2026-12 host): the URL is a hiringcafe.com redirect, so the board comes from
  // the externalId (agg_raw.ext_id) in mapScaleJobs below, not from the URL rules.
  scalejobs:  { url: "payload->>'url'", title: "payload->>'title'", company: "payload->>'organization'", location: "coalesce(payload#>>'{jobLocations,0,city}', payload#>>'{locationsAltRaw,0}')", desc: "coalesce(payload->>'descriptionHtml', payload->>'descriptionText')", posted: TS("payload->>'datePosted'"), workplace: "lower(payload->>'aiWorkArrangement')", etype: "payload->>'employmentType'", smin: "payload->>'aiSalaryAnnualMin'", smax: "payload->>'aiSalaryAnnualMax'", scur: "payload->>'aiSalaryCurrency'" },
  jobloo:     { url: "coalesce(payload->>'applyUrl', payload->>'hostedUrl')", title: "payload->>'title'", company: "payload->>'company'", location: "payload->>'location'", desc: "coalesce(payload->>'description', payload->>'descriptionBody')", posted: TS("payload->>'createdAt'"), workplace: "lower(payload->>'workplaceType')", etype: "payload->>'commitmentType'", smin: 'NULL', smax: 'NULL', scur: 'NULL' },
  resumly:    { url: "payload->>'url'", title: "payload->>'title'", company: "payload->>'organization'", location: "payload#>>'{locations_derived,0}'", desc: "payload->>'description'", posted: TS("payload->>'date_posted'"), workplace: "lower(payload->>'ai_work_arrangement')", etype: "payload->>'employment_type'", smin: 'NULL', smax: 'NULL', scur: 'NULL' },
  trueup:     { url: "payload->>'url'", title: "payload->>'title'", company: "payload->>'company_name'", location: "payload->>'location'", desc: "payload->>'business_description_short'", posted: TS("payload->>'updated_at_timestamp'"), workplace: 'NULL', etype: 'NULL', smin: "payload->>'salary_range_min'", smax: "payload->>'salary_range_max'", scur: "'USD'" },
  simplify:   { url: "'https://simplify.jobs/p/' || (payload->>'posting_id')", title: "payload->>'title'", company: "payload->>'company_name'", location: "payload#>>'{locations,0}'", desc: 'NULL', posted: TS("payload->>'start_date'"), workplace: 'NULL', etype: "payload->>'type'", smin: 'NULL', smax: 'NULL', scur: "payload->>'currency_type'", ats: "'simplify'", slug: "payload->>'company_id'" },
  // Job-page boards (pull-aggregators-local.js): applyUrl is the employer's application page. A
  // Teamtailor custom domain (careers.shine.co) carries teamtailorHost, which no host rule could infer.
  trulyremotework: { url: "payload->>'applyUrl'", title: "payload->>'title'", company: "payload->>'company'", location: "payload->>'location'", desc: "payload->>'description'", posted: TS("payload->>'datePosted'"), workplace: "CASE WHEN payload->>'remote' = 'TELECOMMUTE' THEN 'remote' END", etype: 'NULL', smin: 'NULL', smax: 'NULL', scur: 'NULL', ats: "CASE WHEN payload->>'teamtailorHost' IS NOT NULL THEN 'teamtailor' END", slug: "lower(payload->>'teamtailorHost')" },
  thehub:     { url: "payload->>'applyUrl'", title: "payload->>'title'", company: "payload->>'company'", location: "payload->>'location'", desc: "payload->>'description'", posted: TS("payload->>'datePosted'"), workplace: 'NULL', etype: "payload->>'employmentType'", smin: 'NULL', smax: 'NULL', scur: 'NULL', ats: "CASE WHEN payload->>'teamtailorHost' IS NOT NULL THEN 'teamtailor' END", slug: "lower(payload->>'teamtailorHost')" },
  // sprout: the open job-detail payload. Its description is Sprout's own AI summary (the raw text is
  // not in that payload), and its ids never match a crawler's (sprout_<id> vs workday_<id>, and its
  // Workday links carry /en-US/), so a Sprout job on a board we crawl became a DUPLICATE of the
  // crawled one rather than being replaced by it (2026-11-10: 65% of Sprout Workday rows on crawled
  // boards had a same-title crawled twin). Since 2026-12-14 no source's jobs are stored (every
  // source is employer-only); employerOnly and descKind are kept as a record of why.
  // Every location is kept ("City, State, Country; City, ..."), not just the first.
  // Only ACTIVE postings: the band also holds jobs Sprout has marked expired.
  sprout:     { url: "payload->>'postingUrl'", title: "payload->>'title'", company: "payload->>'company'", location: "(SELECT string_agg(DISTINCT concat_ws(', ', nullif(l->>'city',''), nullif(l->>'state',''), nullif(l->>'country','')), '; ') FROM jsonb_array_elements(CASE jsonb_typeof(payload->'locations') WHEN 'array' THEN payload->'locations' ELSE '[]'::jsonb END) l)", desc: "payload->>'summary'", descKind: 'aggregator_summary', employerOnly: true, posted: TS("payload->>'postedAt'"), workplace: "replace(lower(payload->>'workLocation'), '_', '')", etype: "payload#>>'{jobTypes,0}'", smin: "nullif(payload->>'salaryMin','0')", smax: "nullif(payload->>'salaryMax','0')", scur: "payload->>'currency'", where: "coalesce(payload->>'status','ACTIVE') = 'ACTIVE'" },
  // aiapply: /api/jobs hits (pull-aggregators-local.js). `url` is the employer's own posting and
  // `description` the employer's text (Fantastic.jobs / Workable XML); aiapply's own AI fields
  // (description_short, core_responsibilities, requirements_summary) are left out. Its ids never
  // match a crawler's, so like Sprout it was employerOnly before every source became employer-only
  // (2026-12-14): it creates the company and the crawl brings the jobs.
  aiapply:    { url: "payload->>'url'", title: "payload->>'title'", company: "payload->>'company_name'", location: "coalesce(nullif((SELECT string_agg(DISTINCT x, '; ') FROM jsonb_array_elements_text(CASE jsonb_typeof(payload->'full_locations') WHEN 'array' THEN payload->'full_locations' ELSE '[]'::jsonb END) x), ''), payload->>'full_location')", desc: "payload->>'description'", employerOnly: true, posted: TS("payload->>'posted_at'"), workplace: "lower(payload->>'work_arrangement')", etype: "payload#>>'{hours,0}'", smin: "nullif(nullif(payload->>'minimum_salary',''),'0')", smax: "nullif(nullif(payload->>'salary',''),'0')", scur: "nullif(payload->>'minimum_salary_currency','')", ats: "CASE WHEN payload->>'ats' = 'SuccessFactors' AND payload->>'url' ~* '^https?://[^/]+/([^/]+/)?job/[^/]+/[0-9]{6,}/?(\\?|$)' THEN 'successfactors' END", slug: "CASE WHEN payload->>'ats' = 'SuccessFactors' AND payload->>'url' ~* '^https?://[^/]+/([^/]+/)?job/[^/]+/[0-9]{6,}/?(\\?|$)' THEN lower(split_part(regexp_replace(payload->>'url','^https?://',''),'/',1)) END" },
  // hirelayer: its catalog of job hits; `url` is the employer's own posting (Workday, Greenhouse, ...).
  hirelayer:  { url: "payload->>'url'", title: "payload->>'title'", company: "coalesce(payload->>'organization_name', payload#>>'{company,name}')", location: "concat_ws(', ', payload#>>'{cities,0}', payload#>>'{countries,0}')", desc: 'NULL', posted: TS("payload->>'date_posted'"), workplace: "lower(payload->>'work_arrangement')", etype: "payload#>>'{employment_type,0}'", smin: "nullif(payload->>'salary_min','')", smax: "nullif(payload->>'salary_max','')", scur: "payload->>'salary_currency'" },
  // tsenta: /api/v1/jobs/recommendations hits; `url` is the employer's own posting.
  tsenta:     { url: "payload->>'url'", title: "payload->>'title'", company: "coalesce(payload->>'companyName', payload#>>'{company,name}')", location: "(SELECT string_agg(x, '; ') FROM jsonb_array_elements_text(CASE jsonb_typeof(payload->'locations') WHEN 'array' THEN payload->'locations' ELSE '[]'::jsonb END) x)", desc: 'NULL', posted: TS("payload->>'datePosted'"), workplace: "lower(payload->>'workplaceType')", etype: "payload->>'jobType'", smin: "payload->>'salaryMin'", smax: "payload->>'salaryMax'", scur: "payload->>'salaryCurrency'" },
  allscm:     { url: "payload->>'application_link'", title: "payload->>'title'", company: "payload->>'company_name'", location: "payload->>'location'", desc: "payload->>'description'", posted: TS("payload->>'published_at'"), workplace: "lower(payload->>'location_type')", etype: "payload->>'arrangement'", smin: 'NULL', smax: 'NULL', scur: "payload->>'salary_currency'" },
};

// host/path -> (ats, slug, career_url). Same rules as scripts/promote-missing-to-prod.js and
// src/tasks/demand-crawl.js, kept in SQL so the whole pass stays set-based.
const ATS_CASE = `
  CASE
    WHEN host ~ '\\.myworkdayjobs\\.com$' THEN 'workday'
    WHEN host ~ '^wd[0-9]+\\.myworkdaysite\\.com$' AND lower(split_part(bare,'/',2))='recruiting' THEN 'workday'
    WHEN host ~ '(^|\\.)greenhouse\\.io$' THEN 'greenhouse'
    WHEN host = 'jobs.lever.co' THEN 'lever'
    WHEN host = 'jobs.ashbyhq.com' THEN 'ashby'
    WHEN host = 'apply.workable.com' THEN 'workable'
    WHEN host ~ 'smartrecruiters\\.com$' THEN 'smartrecruiters'
    WHEN host ~ '\\.icims\\.com$' THEN 'icims'
    WHEN host ~ '\\.fa\\.[a-z0-9]+\\.oraclecloud\\.com$' AND bare ~ '/sites/[^/?#]+' THEN 'oracle'
    WHEN host ~ '\\.taleo\\.net$' AND host !~ '\\.tbe\\.taleo\\.net$' THEN 'taleo'
    WHEN host ~ '\\.applytojob\\.com$' THEN 'jazzhr'
    WHEN host ~ '\\.bamboohr\\.com$' THEN 'bamboohr'
    WHEN host ~ '\\.breezy\\.hr$' THEN 'breezy'
    WHEN host ~ '\\.recruitee\\.com$' THEN 'recruitee'
    WHEN host ~ '\\.pinpointhq\\.com$' THEN 'pinpoint'
    WHEN host ~ '\\.teamtailor\\.com$' AND split_part(host,'.',1) <> 'teamtailor' THEN 'teamtailor'
    WHEN host = 'ats.rippling.com' THEN 'rippling'
    WHEN host ~ '\\.jobs\\.personio\\.(de|com)$' THEN 'personio'
    WHEN host ~ '\\.zohorecruit\\.' THEN 'zoho'
    WHEN host = 'jobs.jobvite.com' THEN 'jobvite'
    WHEN host ~ 'paylocity\\.com$' AND url ~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' THEN 'paylocity'
    -- Platforms the worker has adapters for (render-deploy src/adapters), added 2026-11-15. Until
    -- then these all fell to 'direct', so their boards were never created or crawled.
    WHEN host = 'jobs.dayforcehcm.com' AND bare ~ '^jobs\\.dayforcehcm\\.com/[A-Za-z]{2}-[A-Za-z]{2}/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+' THEN 'dayforce'
    WHEN (host ~ '^recruiting[0-9]*\\.ultipro\\.(com|ca)$' OR host ~ '\\.rec\\.pro\\.ukg\\.net$') AND bare ~* '/[^/]+/JobBoard/[0-9a-f-]{36}' THEN 'ukg'
    WHEN host = 'careers-page.com' AND split_part(bare,'/',2) <> '' THEN 'manatal'
    WHEN host ~ '^[a-z0-9-]+\\.careerplug\\.com$' AND split_part(host,'.',1) NOT IN ('www','app','api') THEN 'careerplug'
    WHEN host = 'myjobs.adp.com' AND split_part(bare,'/',2) <> '' THEN 'adp'
    WHEN host = 'workforcenow.adp.com' AND url ~* 'cid=[0-9a-f-]{36}' THEN 'adp_workforcenow'
    WHEN host ~ '\\.jobs\\.hr\\.cloud\\.sap$' THEN 'successfactors'
    -- Everything else still belongs in staging. It lands under 'direct', which no adapter claims,
    -- so the row is stored and searchable without any crawler trying to sync a board we cannot read.
    WHEN host IS NOT NULL AND host <> '' THEN 'direct'
    ELSE NULL END`;
const SLUG_CASE = `
  CASE
    WHEN host ~ '\\.myworkdayjobs\\.com$' THEN split_part(host,'.',1)
    WHEN host ~ '^wd[0-9]+\\.myworkdaysite\\.com$' THEN lower(split_part(bare,'/',3))
    WHEN host ~ '(^|\\.)greenhouse\\.io$' THEN lower(CASE WHEN split_part(bare,'/',2)='embed' THEN substring(url from 'for=([^&#]+)') ELSE split_part(bare,'/',2) END)
    WHEN host IN ('jobs.lever.co','jobs.ashbyhq.com','apply.workable.com','ats.rippling.com','jobs.jobvite.com') OR host ~ 'smartrecruiters\\.com$' THEN lower(split_part(bare,'/',2))
    WHEN host ~ '\\.fa\\.[a-z0-9]+\\.oraclecloud\\.com$' THEN lower(split_part(host,'.fa.',1) || '.' || split_part(split_part(host,'.fa.',2),'.',1) || '.' || substring(bare from '/sites/([^/?#]+)'))
    WHEN host ~ 'paylocity\\.com$' THEN lower(substring(url from '(?i)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'))
    -- Same shapes the adapters parse and prod already stores: dayforce "tenant" (board
    -- CANDIDATEPORTAL) or "tenant/board"; ukg "host/tenant/uuid"; adp_workforcenow the cid.
    WHEN ats = 'dayforce' THEN lower(split_part(bare,'/',3)) || CASE WHEN upper(split_part(bare,'/',4)) = 'CANDIDATEPORTAL' THEN '' ELSE '/' || lower(split_part(bare,'/',4)) END
    WHEN ats = 'ukg' THEN host || '/' || lower(split_part(bare,'/',2)) || '/' || lower(substring(bare from '(?i)/JobBoard/([0-9a-f-]{36})'))
    WHEN ats IN ('manatal','adp') THEN lower(split_part(bare,'/',2))
    WHEN ats = 'adp_workforcenow' THEN lower(substring(url from '(?i)cid=([0-9a-f-]{36})'))
    WHEN ats = 'successfactors' THEN host
    -- 'direct': one row per EMPLOYER, not per host. Keying on the host alone would pile every
    -- employer on a shared host (jobs.workable.com/view/..., brassring, eightfold) onto a single
    -- company row -- the collapse demand-crawl documents, where 978 postings from 625 employers
    -- ended up under one name. The company name the source gave keeps them apart.
    WHEN ats = 'direct' THEN left(coalesce(nullif(regexp_replace(lower(company_name), '[^a-z0-9]+', '-', 'g'), '-'), host) || '@' || host, 180)
    ELSE lower(split_part(host,'.',1)) END`;
const CAREER_CASE = `
  CASE ats
    WHEN 'workday' THEN 'https://' || slug || '.myworkdayjobs.com'
    WHEN 'greenhouse' THEN 'https://boards.greenhouse.io/' || slug
    WHEN 'lever' THEN 'https://jobs.lever.co/' || slug
    WHEN 'ashby' THEN 'https://jobs.ashbyhq.com/' || slug
    WHEN 'workable' THEN 'https://apply.workable.com/' || slug
    WHEN 'smartrecruiters' THEN 'https://careers.smartrecruiters.com/' || slug
    WHEN 'icims' THEN 'https://' || slug || '.icims.com'
    WHEN 'oracle' THEN 'https://' || split_part(slug,'.',1) || '.fa.' || split_part(slug,'.',2) || '.oraclecloud.com/hcmUI/CandidateExperience/en/sites/' || split_part(slug,'.',3)
    WHEN 'taleo' THEN 'https://' || slug || '.taleo.net'
    WHEN 'jazzhr' THEN 'https://' || slug || '.applytojob.com'
    WHEN 'bamboohr' THEN 'https://' || slug || '.bamboohr.com/careers'
    WHEN 'breezy' THEN 'https://' || slug || '.breezy.hr'
    WHEN 'recruitee' THEN 'https://' || slug || '.recruitee.com'
    WHEN 'pinpoint' THEN 'https://' || slug || '.pinpointhq.com'
    -- A slug with a dot is a Teamtailor custom domain (careers.shine.co): the board lives there.
    WHEN 'teamtailor' THEN CASE WHEN slug LIKE '%.%' THEN 'https://' || slug ELSE 'https://' || slug || '.teamtailor.com' END
    WHEN 'rippling' THEN 'https://ats.rippling.com/' || slug || '/jobs'
    WHEN 'personio' THEN 'https://' || slug || '.jobs.personio.com'
    WHEN 'zoho' THEN 'https://' || slug || '.zohorecruit.com'
    WHEN 'jobvite' THEN 'https://jobs.jobvite.com/' || slug
    WHEN 'paylocity' THEN 'https://recruiting.paylocity.com/recruiting/jobs/All/' || slug
    WHEN 'dayforce' THEN 'https://jobs.dayforcehcm.com/en-US/' || split_part(slug,'/',1) || '/' || CASE WHEN slug LIKE '%/%' THEN upper(split_part(slug,'/',2)) ELSE 'CANDIDATEPORTAL' END
    WHEN 'ukg' THEN 'https://' || split_part(slug,'/',1) || '/' || split_part(slug,'/',2) || '/JobBoard/' || split_part(slug,'/',3) || '/'
    WHEN 'manatal' THEN 'https://www.careers-page.com/' || slug
    WHEN 'careerplug' THEN 'https://' || slug || '.careerplug.com'
    WHEN 'adp' THEN 'https://myjobs.adp.com/' || slug || '/cx/job-listing'
    WHEN 'adp_workforcenow' THEN 'https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=' || slug
    WHEN 'successfactors' THEN 'https://' || slug
    WHEN 'simplify' THEN 'https://simplify.jobs/c/' || slug
    WHEN 'direct' THEN 'https://' || split_part(slug, '@', 2) || '/#' || split_part(slug, '@', 1)
    ELSE NULL END`;

// SmartRecruiters' posting id leads the last path segment, before the title slug:
// "jobs.smartrecruiters.com/NielsenIQ/744000154045360-sales-director-uk-government-and-public-sector-remote".
// The old pattern wanted the id at the END ("-<id>$"), so no SmartRecruiters URL matched and every
// mapped row took the feed's own id ("smartrecruiters_72126619", "smartrecruiters_<sha>"): a twin
// beside the crawled row (smartrecruiters_744000154045360), with the feed's work mode. FastApply's
// pref-match audit (2026-12-04 12h) read Cornerstone's and NielsenIQ's twins as on-site while the
// crawled rows, and SmartRecruiters itself, say remote.
const SR_POSTING_ID = '/([0-9]{6,})(?:-[^/]*)?$';
const SR_POSTING_ID_LEGACY = '-([0-9]{6,})$';
/** The posting id a SmartRecruiters URL carries, or null: the JS twin of the SQL below. */
function smartRecruitersPostingId(bare) {
  const s = String(bare || '');
  const m = new RegExp(SR_POSTING_ID).exec(s) || new RegExp(SR_POSTING_ID_LEGACY).exec(s);
  return m ? m[1] : null;
}
// The same posting with and without its title slug is one URL: the crawl stores
// ".../3743990016504586-customer-service-representative" and a feed ".../3743990016504586".
const SR_SLUG = '(smartrecruiters\\.com/[^/]+/[0-9]{6,})-[^/]*$';
/** The dedup form of a SmartRecruiters URL (lowercased by URL_KEY): the JS twin of the SQL below. */
function smartRecruitersUrlKeyForm(url) {
  return String(url || '').replace(new RegExp(SR_SLUG, 'i'), '$1');
}

// The ATS's own job id where the URL carries one, so a mapped row and a crawled row of the same
// posting collide on UNIQUE(external_id, company_id) instead of both existing.
const EXTERNAL_ID_CASE = `
  CASE ats
    WHEN 'greenhouse' THEN 'greenhouse_' || coalesce(substring(bare from '/jobs/([0-9]+)'), substring(url from 'gh_jid=([0-9]+)'), ext_id)
    WHEN 'lever' THEN 'lever_' || coalesce(substring(bare from '/[^/]+/([0-9a-f-]{16,})'), ext_id)
    WHEN 'ashby' THEN 'ashby_' || coalesce(substring(bare from '/[^/]+/([0-9a-f-]{16,})'), ext_id)
    WHEN 'workable' THEN 'workable_' || coalesce(substring(bare from '/j/([A-Za-z0-9]+)'), ext_id)
    WHEN 'breezy' THEN 'breezy_' || coalesce(substring(bare from '/p/([0-9a-f]+)'), ext_id)
    WHEN 'smartrecruiters' THEN 'smartrecruiters_' || coalesce(substring(bare from '${SR_POSTING_ID}'), substring(bare from '${SR_POSTING_ID_LEGACY}'), ext_id)
    WHEN 'careerplug' THEN 'careerplug_' || coalesce(substring(bare from '/jobs/([0-9]+)'), ext_id)
    WHEN 'dayforce' THEN 'dayforce_' || coalesce(substring(bare from '/jobs/([0-9]+)'), ext_id)
    ELSE source || '_' || ext_id END`;

// Dedup key for a posting URL: no query, fragment or trailing slash, and on Workday no locale
// segment, since Sprout links carry /en-US/ where the crawler's do not.
const URL_KEY = (col) => `substr(md5(lower(regexp_replace(regexp_replace(regexp_replace(split_part(split_part(${col},'?',1),'#',1),'/+$',''), '(myworkdayjobs\\.com)/[a-z]{2}-[a-z]{2}/', '\\1/', 'i'), '${SR_SLUG}', '\\1', 'i'))),1,12)`;
/**
 * The platforms added 2026-12-08 (src/utils/new-ats-urls.js). Their URL shapes are too varied for the
 * CASE blocks above, and each adapter already parses its own URLs, so the rows the CASE left as
 * 'direct' on one of their hosts are read in JS, one distinct URL at a time, and re-pointed at the
 * board. agg_newats keeps each board's career URL for the company insert.
 */
async function mapNewPlatforms() {
  await q('DROP TABLE IF EXISTS agg_newats');
  await q('CREATE UNLOGGED TABLE agg_newats (url text PRIMARY KEY, ats text, slug text, career_url text, board_slug text)');
  const { rows } = await q(`SELECT DISTINCT url FROM agg_mapped WHERE ats = 'direct' AND ats_override IS NULL AND host ~ $1`, [HOST_SQL_REGEX]);
  const hits = [];
  for (const { url } of rows) {
    const b = boardFromUrl(url);
    if (!b) continue;
    // Board rows are matched on lower(ats_slug) below, so the match key is lower case. Deel alone reads
    // its slug case-sensitively: its board keeps the slug and URL as written (board_slug).
    const slug = b.slug.toLowerCase();
    let careerUrl = b.careerUrl;
    if (b.ats !== 'deel') try { careerUrl = require('../src/adapters').getAdapter(b.ats).careerUrl(slug); } catch { /* keep the adapter's first answer */ }
    hits.push([url, b.ats, slug, careerUrl, b.ats === 'deel' ? b.slug : slug]);
  }
  for (let i = 0; i < hits.length; i += 5000) {
    const part = hits.slice(i, i + 5000);
    await q(`INSERT INTO agg_newats (url, ats, slug, career_url, board_slug)
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) ON CONFLICT (url) DO NOTHING`,
      [part.map((h) => h[0]), part.map((h) => h[1]), part.map((h) => h[2]), part.map((h) => h[3]), part.map((h) => h[4])]);
  }
  const up = await q(`UPDATE agg_mapped m SET ats = x.ats, slug = x.slug FROM agg_newats x WHERE m.url = x.url AND m.ats = 'direct'`);
  console.log(`  new platforms: ${n(rows.length)} candidate URLs, ${n(up.rowCount)} rows re-pointed to ${n(new Set(hits.map((h) => h[1] + '/' + h[2])).size)} boards`);
}

/**
 * Rows on the platforms scripts/lib/board-from-url.js names but the rules above file under 'direct':
 * Paycom, BrassRing, ReachMee, Varbi, Manatal subdomain boards, Avature, Eightfold, Gem, Kula,
 * SilkRoad (2026-12-23: ~2,200 boards prod did not have, BrassRing alone 71k postings). The parser
 * is the one discovery used to create those platforms' existing companies, so slugs line up with
 * prod. A ReachMee legacy slug is the board's list URL and stays as written (its validator and path
 * are read case-sensitively); promote-missing-to-prod.js matches it on customer + site.
 */
async function mapParsedPlatforms() {
  const { rows } = await q(`SELECT url, max(company_name) AS company_name FROM agg_mapped
                             WHERE ats = 'direct' AND ats_override IS NULL AND host ~ $1 GROUP BY url`, [PARSED_HOST_SQL_REGEX]);
  const hits = [];
  for (const { url, company_name: company } of rows) {
    const b = boardOnParsedPlatform(url, { company });
    if (!b) continue;
    const slug = b.slug.toLowerCase();
    hits.push([url, b.ats, slug, b.careerUrl, b.ats === 'reachmee' ? b.slug : slug]);
  }
  for (let i = 0; i < hits.length; i += 5000) {
    const part = hits.slice(i, i + 5000);
    await q(`INSERT INTO agg_newats (url, ats, slug, career_url, board_slug)
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) ON CONFLICT (url) DO NOTHING`,
      [part.map((h) => h[0]), part.map((h) => h[1]), part.map((h) => h[2]), part.map((h) => h[3]), part.map((h) => h[4])]);
  }
  const up = await q(`UPDATE agg_mapped m SET ats = x.ats, slug = x.slug FROM agg_newats x WHERE m.url = x.url AND m.ats = 'direct'`);
  console.log(`  parsed platforms: ${n(rows.length)} candidate URLs, ${n(up.rowCount)} rows re-pointed to ${n(new Set(hits.map((h) => h[1] + '/' + h[2])).size)} boards`);
}

/**
 * scale.jobs rows: each externalId names its board ("ext:ashby___sentradel___<job id>"), while the
 * URL is a hiringcafe.com redirect the rules above file under 'direct'. Translated once per board
 * (src/utils/scalejobs-board.js); a row it cannot place stays 'direct' and the gate drops it. The
 * board's career URL goes into agg_newats for the platforms CAREER_CASE does not know (paycom, ...).
 */
async function mapScaleJobs() {
  // The board part: everything before the last "___" (the job id).
  const PREFIX = "left(ext_id, length(ext_id) - length(reverse(split_part(reverse(ext_id), '___', 1))) - 3)";
  const { rows } = await q(`SELECT DISTINCT ${PREFIX} AS prefix FROM agg_mapped WHERE source = 'scalejobs' AND ext_id LIKE 'ext:%\\_\\_\\_%'`);
  if (!rows.length) return;
  const hits = [];
  for (const { prefix } of rows) {
    const b = scaleJobsBoard(`${prefix}___x`);
    if (b) hits.push([prefix, b.ats, b.slug, b.careerUrl]);
  }
  await q('DROP TABLE IF EXISTS agg_scalejobs');
  await q('CREATE UNLOGGED TABLE agg_scalejobs (prefix text PRIMARY KEY, ats text, slug text, career_url text)');
  for (let i = 0; i < hits.length; i += 5000) {
    const part = hits.slice(i, i + 5000);
    await q(`INSERT INTO agg_scalejobs SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) ON CONFLICT DO NOTHING`,
      [part.map((h) => h[0]), part.map((h) => h[1]), part.map((h) => h[2]), part.map((h) => h[3])]);
    await q(`INSERT INTO agg_newats (url, ats, slug, career_url, board_slug)
             SELECT 'scalejobs:' || a || '|' || s, a, s, c, s FROM unnest($1::text[], $2::text[], $3::text[]) AS v(a, s, c)
             ON CONFLICT (url) DO NOTHING`, [part.map((h) => h[1]), part.map((h) => h[2]), part.map((h) => h[3])]);
  }
  const up = await q(`UPDATE agg_mapped m SET ats = x.ats, slug = x.slug FROM agg_scalejobs x
                       WHERE m.source = 'scalejobs' AND ${PREFIX.replace(/ext_id/g, 'm.ext_id')} = x.prefix`);
  console.log(`  scale.jobs: ${n(rows.length)} board ids, ${n(hits.length)} on platforms we can name, ${n(up.rowCount)} rows placed`);
}

async function main() {
  const sources = Object.keys(FIELDS).filter((s) => !SOURCES.length || SOURCES.includes(s));
  console.log(`${APPLY ? 'APPLY' : 'SHADOW'} | sources: ${sources.join(', ')} |${SINCE ? ` pulled since ${SINCE} |` : ''} ${STALE_MONTHS ? `skipping postings older than ${STALE_MONTHS} months` : 'keeping every posting'}\n`);

  // 1. One flat table: every raw row with the board it belongs to.
  if (!RESUME) {
  await q('DROP TABLE IF EXISTS agg_mapped');
  const parts = sources.map((s) => {
    const f = FIELDS[s];
    return `SELECT '${s}'::text AS source, ext_id, ${f.url} AS url, ${f.title} AS title, ${f.company} AS company_name,
                   ${f.ats || 'NULL'}::text AS ats_override, ${f.slug || 'NULL'}::text AS slug_override, ${f.posted} AS posted_at
              FROM agg_raw WHERE source = '${s}'${f.where ? ` AND (${f.where})` : ''}${SINCE ? ` AND last_fetched_at > '${SINCE.replace(/'/g, '')}'::timestamptz` : ''}`;
  });
  await q(`CREATE UNLOGGED TABLE agg_mapped AS
    WITH r AS (${parts.join(' UNION ALL ')}),
    b AS (
      SELECT r.*, lower(split_part(regexp_replace(url,'^https?://(www\\.)?','','i'),'/',1)) AS host,
             regexp_replace(split_part(split_part(url,'?',1),'#',1),'^https?://(www\\.)?','','i') AS bare
        FROM r WHERE url IS NOT NULL AND url <> '' AND title IS NOT NULL AND title <> '')
    SELECT b.*, coalesce(ats_override, ${ATS_CASE}) AS ats, NULL::text AS slug FROM b`);
  await q(`UPDATE agg_mapped SET slug = coalesce(slug_override, ${SLUG_CASE}) WHERE ats IS NOT NULL`);
  await mapNewPlatforms();
  await mapParsedPlatforms();
  await mapScaleJobs();
  if (STALE_MONTHS > 0) {
    await q(`DELETE FROM agg_mapped WHERE posted_at IS NOT NULL AND posted_at < now() - interval '${STALE_MONTHS} months'`);
  }
  // 2. Only boards we crawl. 'direct' (an employer's own site), 'simplify' and any platform with no
  // adapter are left out here, so no company we cannot keep current is ever created.
  const { rows: off } = await q(`SELECT coalesce(ats, '(no board in URL)') AS ats, count(*) AS n FROM agg_mapped
     WHERE ats IS NULL OR NOT (ats = ANY($1::text[])) GROUP BY 1 ORDER BY 2 DESC`, [[...SUPPORTED_ATS]]);
  if (off.length) {
    console.log(`  skipped, not a platform we crawl: ${n(off.reduce((t, r) => t + Number(r.n), 0))} postings (${off.slice(0, 8).map((r) => `${r.ats} ${n(r.n)}`).join(', ')}${off.length > 8 ? ', ...' : ''})`);
  }
  await q('DELETE FROM agg_mapped WHERE ats IS NULL OR NOT (ats = ANY($1::text[]))', [[...SUPPORTED_ATS]]);
  // A generic path word is not an employer id.
  await q(`DELETE FROM agg_mapped WHERE slug IS NULL OR slug = ''
             OR slug IN ('jobs','careers','search','apply','job','embed','en-us','recruiting','www')`);
  await q('CREATE INDEX ON agg_mapped (ats, slug)');
  }
  const { rows: [m] } = await q('SELECT count(*) rows, count(DISTINCT (ats, slug)) boards FROM agg_mapped');
  console.log(`  postings on platforms we crawl: ${n(m.rows)}, on ${n(m.boards)} boards`);

  const { rows: nb } = await q(`SELECT ats, count(*) AS n FROM (SELECT DISTINCT ats, slug FROM agg_mapped) b
     WHERE NOT EXISTS (SELECT 1 FROM companies c WHERE c.ats = b.ats AND lower(c.ats_slug) = b.slug)
     GROUP BY ats ORDER BY 2 DESC`);
  const toCreate = nb.reduce((t, r) => t + Number(r.n), 0);
  console.log(`  boards to create: ${n(toCreate)}${nb.length ? ` (${nb.slice(0, 10).map((r) => `${r.ats} ${n(r.n)}`).join(', ')}${nb.length > 10 ? ', ...' : ''})` : ''}`);

  if (!APPLY) { console.log('\nSHADOW — nothing written. Re-run with APPLY=1.'); return; }

  // 3. The companies. The longest REAL name the feeds gave: a scraped heading ("Description This")
  // is never the employer's. No jobs: the crawler fetches them from the board itself.
  const ins = await q(`
    WITH b AS (
      SELECT ats, slug, (array_agg(company_name ORDER BY length(coalesce(company_name,'')) DESC)
                           FILTER (WHERE ${realCompanyNameSql('company_name')}))[1] AS name
        FROM agg_mapped GROUP BY ats, slug),
    -- Manatal: the URL parser's career URL first, since a subdomain board lives at
    -- {slug}.careers-page.com, not CAREER_CASE's www.careers-page.com/{slug}. Elsewhere CAREER_CASE wins.
    n AS (SELECT b.*, CASE WHEN ats = 'manatal'
                           THEN coalesce((SELECT x.career_url FROM agg_newats x WHERE x.ats = b.ats AND x.slug = b.slug LIMIT 1), ${CAREER_CASE})
                           ELSE coalesce(${CAREER_CASE}, (SELECT x.career_url FROM agg_newats x WHERE x.ats = b.ats AND x.slug = b.slug LIMIT 1)) END AS career_url FROM b
           WHERE NOT EXISTS (SELECT 1 FROM companies c WHERE c.ats = b.ats AND lower(c.ats_slug) = b.slug))
    INSERT INTO companies (company_name, domain, ats, ats_slug, career_url, status, origin, last_synced_at, created_at, updated_at)
    SELECT coalesce(name, slug), split_part(regexp_replace(career_url,'^https?://',''),'/',1), ats,
           -- A slug whose case matters (Deel) is stored as its URL writes it.
           coalesce((SELECT x.board_slug FROM agg_newats x WHERE x.ats = n.ats AND x.slug = n.slug LIMIT 1), slug), career_url,
           'active', 'aggregator_pull', NULL, NOW(), NOW()
      FROM n WHERE career_url IS NOT NULL
    ON CONFLICT (career_url) DO NOTHING`);
  console.log(`  companies created: ${n(ins.rowCount)}`);
}

if (require.main === module) {
  main().then(() => pool.end()).catch(async (e) => { console.error('FATAL', e.message); await pool.end(); process.exit(1); });
}

module.exports = { FIELDS, ATS_CASE, SLUG_CASE, EXTERNAL_ID_CASE, URL_KEY, smartRecruitersPostingId, smartRecruitersUrlKeyForm };
