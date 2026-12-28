/**
 * Single source of truth for the ATS platforms we can actually crawl AND apply to.
 *
 * Import paths (demand-crawl, fetch-resumly*, fetch-wonsulting, import-resumly-file) ingest
 * whatever ATS a third-party source returns. Without this gate they re-fill the DB with jobs on
 * platforms we have no adapter for — jobs users can't apply to and the automation backend rejects.
 * This mirrors the adapter registry in src/adapters/index.js, plus:
 *   - oraclecloud            : Oracle Fusion (variant of oracle; kept per product decision)
 *
 * Alias labels are NOT members of this set. They used to be, on the grounds that they are
 * "applyable via the parent adapter" — but getAdapter() only knows real adapter names and
 * throws on an alias, so every row stored under one was uncrawlable for life: 175 rows
 * holding 1,522 live jobs had to be repaired by hand on 2026-08-04. They are now folded to
 * their parent by normalizeAts() *before* the gate, so the gate only ever sees a label some
 * adapter answers to.
 *
 * Keep this list in sync with src/adapters/index.js when adapters are added/removed.
 */
const SUPPORTED_ATS = new Set([
  // Adapters in src/adapters/index.js
  'greenhouse', 'ashby', 'lever', 'workable', 'recruitee', 'smartrecruiters', 'rippling',
  'personio', 'breezy', 'jazzhr', 'workday', 'zoho', 'icims', 'oracle', 'bamboohr', 'taleo',
  'pinpoint', 'successfactors', 'comeet', 'paylocity', 'teamtailor', 'jobvite',
  // Direct-employer boards. Each is ONE company with a bespoke backend rather than a
  // multi-tenant vendor, so ats_slug is a shard selector, not a tenant id.
  'amazon', 'netflix', 'google',
  // Oracle Fusion (kept)
  'oraclecloud',
  // Nordic platforms (2026-10-04 .. 10-22), kept for the Nordic enterprise customer.
  'varbi', 'reachmee', 'jobylon', 'visma', 'recman', 'hrmanager', 'talentadore',
  // Enterprise platforms (2026-10-23), in CRAWL_LIST.
  'dayforce', 'manatal', 'paycom', 'eightfold', 'avature', 'brassring',
  // 2026-10-29 (2714990). adp = myjobs.adp.com; adp_workforcenow = workforcenow.adp.com.
  'ukg', 'adp', 'adp_workforcenow', 'silkroad', 'gem', 'kula',
  // 2026-11-15. {slug}.careerplug.com, small-business and franchise boards.
  'careerplug',
  // 2026-12-08. Crawl adapters only: FastApply has no apply adapter for these yet.
  'trinet', 'hireology', 'hirehive', 'deel', 'join', 'werecruit', 'softgarden', 'firststage', 'gohire',
  'hiringthing', 'trakstar', 'freshteam', 'hirebridge', 'pageup', 'paradox', 'phenompeople', 'applicantpro',
  'isolved', 'hibob', 'paycor', 'dover', 'polymer', 'recooty', 'harri', 'talentreef', 'csod',
  // 2026-12-14. {tenant}.ripplehire.com career sites (Indian enterprises); crawl only, no apply adapter.
  'ripplehire',
  // 2026-12-15. {slug}.gupy.io (Brazil) and {slug}.factorial.com career pages; crawl only, no apply adapter.
  'gupy', 'factorial',
  // 2026-12-15. {slug}.onlyfy.jobs career pages (ex-Prescreen; DACH employers); crawl only, no apply adapter.
  'onlyfy',
  // 2026-12-28. Small career-page platforms from the Tsenta/HireLayer left-out file; crawl only, no apply adapter.
  'applicantstack', 'applitrack', 'apploi', 'geekhunter', 'gr8people', 'jobscore', 'mindsight', 'peopleadmin', 'talnet',
  'traffit', 'workstream',
]);

// Labels third-party feeds use for a platform we already have an adapter for. Deliberately
// absent: taleo_rss (in practice Taleo *Business Edition* — x.tbe.taleo.net/{portal}/ats/...,
// a different product our taleo adapter cannot read) and oraclepeoplesoft (no adapter at all).
// Those stay unsupported so the ingest gate drops them instead of minting dead rows.
const ATS_ALIAS = {
  grnhse: 'greenhouse',
  myworkdayjobs: 'workday',
  icims2: 'icims',
  zohorecruit: 'zoho',
  jworkable: 'workable',
  taleo_careersection: 'taleo',
  taleo_selectminds: 'taleo',
  // UKG Pro Recruiting was UltiPro; enrich-simplify-jobs.js labelled it 'ultipro' before 2026-10-29.
  ultipro: 'ukg',
};

function normalizeAts(ats) {
  const a = String(ats || '').toLowerCase().trim();
  return ATS_ALIAS[a] || a;
}

function isSupportedAts(ats) {
  return SUPPORTED_ATS.has(normalizeAts(ats));
}

module.exports = { SUPPORTED_ATS, ATS_ALIAS, normalizeAts, isSupportedAts };
