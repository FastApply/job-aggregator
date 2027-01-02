'use strict';
/**
 * Demo / sandbox ATS boards (FA-053).
 *
 * Every ATS vendor runs demo tenants for its own sales and QA. Their postings look like any other
 * posting, carry fake employers, and accept a real candidate's name, contact details and resume.
 * Between 13 and 25 September 2026 ten apply attempts went into six of them (BambooHR
 * `ramonabrowndemo`, SmartRecruiters `RhaegalSandbox`, Greenhouse `builtinintegrationsandbox` and
 * `examplecorpsandbox`, JazzHR `weedmansandbox`, Lever `leverdemo-8`).
 *
 * The one rule that catches all six is about the board's NAME, so this module is that rule and
 * nothing else. It has no database or network access: the ingest paths, the check script
 * (scripts/check-sandbox-postings.js) and the test vectors all call the same functions.
 *
 * What counts as a marker, and why each shape is what it is:
 *   sandbox, demo  as a whole delimiter-separated word (`demo`, `acme-sandbox`, `acme_demo_2`) or
 *                  glued to the END of a word (`ramonabrowndemo`, `weedmansandbox`, `RhaegalSandbox`,
 *                  `leverdemo-8`). Case is ignored, and a camelCase boundary is NOT a word break:
 *                  `SandboxVR` and `DemoGraphics` are real names, not markers.
 *   test           as a whole delimiter-separated word only (`acme-test`). Never as a suffix:
 *                  `latest`, `contest`, `attest` and `TestGorilla` are real.
 *   NOT a prefix   `sandboxvr` is a real employer (Greenhouse board `sandboxvr`) and `democracynow`
 *                  is not a demo. A prefix is never enough.
 *
 * A name rule will have false positives, which cost a real employer its jobs. That is what
 * ALLOWED_BOARDS is for: run `check-sandbox-postings.js --list-matches` over the companies table,
 * read every line, and add the confirmed-real boards there with a note. A board that is only
 * "probably real" stays blocked.
 *
 * What a name rule cannot do is find a sandbox board whose name does not say so. Those need to be
 * added by hand once someone has looked at the board.
 */

const { SUPPORTED_ATS, normalizeAts } = require('./supported-ats');

// Markers that may be a whole word or the end of one, and markers that may only be a whole word.
const WHOLE_OR_SUFFIX = ['sandbox', 'demo'];
const WHOLE_DELIMITED_ONLY = ['test'];

/**
 * Boards confirmed to be real employers despite matching. Key = the slug lower-cased with every
 * non-alphanumeric removed, so `Acme-Demo`, `acme_demo` and `acmedemo` are one entry. Each entry
 * needs a comment saying who looked and when. Keep it in step with ALLOWED_BOARDS in
 * fastapply-backend/src/modules/automations/sandbox-job-board.util.ts.
 */
const ALLOWED_BOARDS = new Set([
  // workable/kleen-test-products: "Kleen Test Products", a real employer. Found 2026-10-20 (FA-053
  // review) by running the rule over the 3,964 employers in scripts/import-ats-companies.sql and
  // the other two import files: it was the only one flagged, by the whole-word `test` rule.
  'kleentestproducts',
]);

// A family of demo tenants a name rule cannot see: Rippling mints one per customer account, each
// `dunder-mifflin<uuid>`, with a body left at its template ("Describe the role and team the
// candidate will be joining"). 34 submissions by 18 candidates into ten such boards, read
// 2026-10-31. Keep it in step with KNOWN_SANDBOX_BOARD_FAMILIES in
// fastapply-backend/src/modules/automations/sandbox-job-board.util.ts.
// Teamtailor's `sandbox<name>-<epoch>`: "sandbox" is a prefix, which the name rule leaves alone for
// the real `sandboxinteractive`, and the number hides the end of the word. Page titles "Sandbox:
// Nytlaegejob" and "Sandbox: SaurTest JTMO", 19 live rows, read 2026-11-01.
const SANDBOX_FAMILIES = [
  [/^dunder-mifflin[0-9a-f]{8}-/i, 'family:rippling-demo'],
  [/^sandbox[a-z0-9]+-\d{9,}$/i, 'family:teamtailor-demo'],
  // Gem mints a customer's sandbox as `sandbox<domain>-<tld>`: "Sandbox Studios" at
  // jobs.gem.com/sandboxschonfeld-com, six live rows whose text is "***DEMO JOB POST***", read
  // 2026-11-21 (pref-match loop). Keep it in step with KNOWN_SANDBOX_BOARD_FAMILIES in
  // sandbox-job-board.util.ts.
  [/^sandbox[a-z0-9]+-(?:com|io|co|ai|net)$/i, 'family:gem-demo'],
];

// Demo tenants read by hand whose name the rule cannot see. Personio's "demorecruiting": page title
// "Jobs at Demo Recruiting", "Emotional Latency Engineer" among 29 accounting positions, read
// 2026-10-31. JazzHR's "cmsprep": 669 live rows titled "[TEST] foobukachoo", "[TEST] Nate's Test
// Job #2", read 2026-10-31. Jobvite's own "jobvite-midmarket": employer "Work at Acme.com", page
// title "AutoPlus Careers", postings "Testing AI Consent - Customer Success Manager" and "(Skip right
// to approvals) Customer Success Manager", an apply route answering HTTP 500; 60 First Apply browser
// sessions in 14 days, none submitted, read 2026-11-08. Keep it in step with KNOWN_SANDBOX_BOARDS in
// sandbox-job-board.util.ts.
// Gem's own test tenant "oats-testing" (employer "Gem (Oats)", one First Apply submission
// 2026-10-30), read 2026-11-21: "testing" is no whole-word "test".
// Paycor's own QA tenant "First Mid Bancshares", read 2026-12-18 (FA-288): 1,194 postings whose page
// says "This is not a real job post" and hides Submit. A Paycor board is its 32-hex clientId, so no
// name rule can see it. Keep it in step with KNOWN_SANDBOX_BOARDS in sandbox-job-board.util.ts.
// Gem's own demo account "gem-smb", read 2026-12-21: five postings from 2025, two with no text and
// one titled "Demo Job"; production showed three of them as live jobs under "Gem". (Gem's real
// board is "gem".)
// Manatal's internal test accounts, read 2026-12-21: "manatal-tech-team-account-prod" (company
// "Production"; 292 postings such as "100XXX Engineer", "AAAA", "Alpha Test" for invented clients)
// and "testaccountconfidential" (Manatal names it "Manatal Test account"); 144 of their postings
// were live in production. "testaccount..." is no whole-word "test".
const KNOWN_SANDBOX_SLUGS = new Set([
  'demorecruiting', 'cmsprep', 'jobvitemidmarket', 'oatstesting', '8a7883d07acff70f017ad01dafc00000',
  'gemsmb', 'manataltechteamaccountprod', 'testaccountconfidential',
]);

// Vendor test hosts whose tenant name says nothing. A Workday implementation tenant lives on an
// `impl-wdN` (or `wdN-impl`) data centre: the customer's copy for configuring and testing, not its
// live careers site. alignmenthealthcare5.impl-wd12.myworkdayjobs.com/ahc_external carried six
// postings the live alignmenthealthcare.wd12 site also has, read 2026-11-10. SAP's
// SuccessFactors QA tenants live on autoNN.jobs2web.com. Keep it in step with KNOWN_SANDBOX_HOSTS
// in sandbox-job-board.util.ts.
const SANDBOX_HOSTS = [
  [/\.(?:impl-wd\d+|wd\d+-impl)\.myworkday(?:jobs|site)\.com$/, 'workday', 'host:workday-impl'],
  [/^auto\d*\.jobs2web\.com$/, 'successfactors', 'host:jobs2web-qa'],
];

// Not demo tenants but not employers either: a job marketplace's lead funnels dressed as a
// company's careers site. Qureos runs Teamtailor tenants that repost other companies' postings word
// for word under a made-up employer, with a careers-site script that sends Submit to the
// marketplace (a link decrypted from the page opens in a new tab; the thank-you reads "Level One
// Complete"). Read 2026-12-05 (supply loop): Urban Ridge Supplies carried Google's "Senior Product
// Manager, AI Data and Systems Platform" verbatim; the three boards held about 2,100 live rows and
// took 20 First Apply submissions for 16 candidates since 2026-10-01. Each board is listed by its
// Teamtailor slug and by its custom domain, because postings are filed under either. Keep it in step
// with LEAD_FUNNEL_BOARDS / LEAD_FUNNEL_HOSTS in
// fastapply-backend/src/modules/automations/sandbox-job-board.util.ts.
const LEAD_FUNNEL_BOARDS = new Set([
  'teamtailor:urbanridgessupplies-1748849434',
  'teamtailor:abdulrauf1-1741255834',
  'teamtailor:qureosinc',
]);
const LEAD_FUNNEL_HOSTS = new Map([
  ['jobs.urbanridgesupplies.com', 'urbanridgessupplies-1748849434'],
  ['jobs.burjlinebuilders.com', 'abdulrauf1-1741255834'],
  ['jobs.qureos.com', 'qureosinc'],
]);
const isLeadFunnelBoard = (ats, slug) =>
  LEAD_FUNNEL_BOARDS.has(`${normalizeAts(ats)}:${String(slug || '').trim().toLowerCase()}`);

// Oracle Taleo staging copies of a real employer's tenant: `stg<tenant>.taleo.net`. Each holds a
// copy of the employer's postings taken some time ago, so an application there never reaches the
// employer. Read 2026-12-21 with plain GETs (FastApply backend #1176 and #1185, Taleo failures loop):
//   stgsocgen      its sign-in page codes the job PREMIUMSTAGING_260004BM; socgen says 260004BM.
//   stgdaimler     every open job (MER0003SJV, MER000379J, MER0003SKK, MER0003SKG, MER0003SKN,
//                  MER0003RUV, MER0003LQN) is "no longer available" under the same number on daimler.
//   stgkp          jobs 1420048 and 1390688, the same against kp.
//   stgrossstores  posts "IT Manager I" with the job number "VVten".
//   stgtetratech   its portal-2 sitemap lists 932 jobs, 389 of them not on tetratech's; 20 of 20
//                  sampled are gone on the employer's own site, 8 of 8 shared ones are open.
// stgsocgen, stgdaimler, stgrossstores and stgtetratech also run Taleo build 2026PRD.1.7.13 while
// the live tenants run 1.6.9 (Oracle's staged release). From 12-16 to 12-21 First Apply failed 197
// times on stgsocgen and 22 on stgdaimler, and filed 2 applications on stgdaimler and 1 on
// stgtetratech that no employer received. Since 2026-12-21 any stg* Taleo tenant is refused by rule
// (listedBoardRule); the list stays as the record of what was read. Keep it in step with KNOWN_SANDBOX_BOARDS in
// fastapply-backend/src/modules/automations/sandbox-job-board.util.ts.
const STAGING_COPY_BOARDS = new Set([
  'taleo:stgsocgen',
  'taleo:stgdaimler',
  'taleo:stgkp',
  'taleo:stgrossstores',
  'taleo:stgtetratech',
]);

// Taleo tenants whose own theme script forwards every page, the job page and the apply pages
// included, to the employer's own application app, so no Taleo apply can happen there. Not demo
// tenants: real employers, but their Taleo postings are not something this board can send anyone
// to apply through. Read 2026-12-21 with plain GETs:
//   hyatt        `hyatt-taleo-redirect-ext.js` sends jobdetail.ftl to
//                careers.hyatt.com/<lang>/careers/jobdetails/<section>/<job> and jobapply.ftl /
//                application.jss to its /apply. 61 First Apply failures 12-16..21 (backend #1176).
//   burnsmcdonn  `bm-prod-taleo-redirect.js` sends job pages to burnsmcd.jobs and every apply page to
//                apply.burnsmcd.com (backend #1187).
// The `tas-` alias of a tenant (tas-hyatt) is the same tenant (board-merge.js boardKey).
const APPLY_FORWARDED_BOARDS = new Set(['taleo:hyatt', 'taleo:burnsmcdonn']);

/** 'known:staging-copy', 'known:apply-forwarded' or 'rule:taleo-staging' for (ats, slug), else null. */
function listedBoardRule(ats, slug) {
  const kind = normalizeAts(ats);
  let name = String(slug || '').trim().toLowerCase();
  if (kind === 'taleo') name = name.replace(/^tas-/, '');
  const key = `${kind}:${name}`;
  if (STAGING_COPY_BOARDS.has(key)) return 'known:staging-copy';
  if (APPLY_FORWARDED_BOARDS.has(key)) return 'known:apply-forwarded';
  // Owner, 2026-12-21: every Taleo tenant whose name STARTS with "stg" is a staging copy, by rule.
  // Every one read so far was (the list above, and stgmassanf in scripts/import-ats-companies.sql).
  // A name that only contains "stg" (westgate) is not. Keep in step with isTaleoStagingTenant in
  // fastapply-backend/src/modules/automations/sandbox-job-board.util.ts.
  if (kind === 'taleo' && name.startsWith('stg')) return 'rule:taleo-staging';
  return null;
}

/** The vendor test host (or marketplace lead-funnel domain) a URL is on, or null. */
function sandboxHostMatch(rawUrl) {
  if (!rawUrl) return null;
  let url;
  try { url = new URL(String(rawUrl).trim()); } catch { return null; }
  const host = url.hostname.toLowerCase();
  for (const [re, ats, rule] of SANDBOX_HOSTS) {
    if (re.test(host)) return { ats, slug: host.split('.')[0], rule };
  }
  if (LEAD_FUNNEL_HOSTS.has(host)) {
    return { ats: 'teamtailor', slug: LEAD_FUNNEL_HOSTS.get(host), rule: 'known:lead-funnel' };
  }
  return null;
}

// Direct-employer adapters: ats_slug is a shard selector, not a tenant id, so the name says
// nothing about the board. Their URLs are checked, their slugs are not.
const SHARD_SLUG_ATS = new Set(['amazon', 'netflix', 'google']);

const compact = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const stripDigits = (t) => t.replace(/\d+$/, '');

/**
 * @returns {string|null} the rule that matched ('suffix:demo', 'word:sandbox', 'word:test'),
 *   or null when the name is clean or allow-listed.
 */
function sandboxSlugRule(slug, { allow = ALLOWED_BOARDS } = {}) {
  const raw = String(slug || '').trim();
  if (!raw) return null;
  if (allow.has(compact(raw))) return null;
  const family = SANDBOX_FAMILIES.find(([re]) => re.test(raw));
  if (family) return family[1];
  if (KNOWN_SANDBOX_SLUGS.has(compact(raw))) return 'known:demo';

  // Words are split on anything that is not a letter or digit and lower-cased, with a trailing
  // number dropped: `leverdemo-8` -> [leverdemo], `RhaegalSandbox` -> [rhaegalsandbox].
  const words = raw.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(stripDigits);

  for (const word of words) {
    for (const marker of WHOLE_OR_SUFFIX) {
      if (word === marker) return `word:${marker}`;
      if (word.endsWith(marker)) return `suffix:${marker}`;
    }
    for (const marker of WHOLE_DELIMITED_ONLY) {
      if (word === marker) return `word:${marker}`;
    }
  }
  return null;
}

const isSandboxSlug = (slug, opts) => sandboxSlugRule(slug, opts) !== null;

// First label of the host is the tenant on these (`ramonabrowndemo.bamboohr.com`).
const SUBDOMAIN_TENANT = [
  ['bamboohr', /(^|\.)bamboohr\.com$/],
  ['jazzhr', /(^|\.)applytojob\.com$/],
  ['recruitee', /(^|\.)recruitee\.com$/],
  ['breezy', /(^|\.)breezy\.hr$/],
  ['teamtailor', /(^|\.)teamtailor\.com$/],
  ['pinpoint', /(^|\.)pinpointhq\.com$/],
  ['zoho', /(^|\.)zohorecruit\.(com|eu|in|com\.au|ca|jp|sa|uk)$/],
  ['personio', /(^|\.)jobs\.personio\.(de|com)$/],
  ['workable', /(^|\.)workable\.com$/],
  ['workday', /(^|\.)myworkdayjobs\.com$/],
  ['icims', /(^|\.)icims\.com$/],
  ['taleo', /(^|\.)taleo\.net$/],
  ['careerplug', /(^|\.)careerplug\.com$/],
];
// Host labels that are the vendor's own, never a tenant.
const VENDOR_LABELS = new Set(['www', 'jobs', 'careers', 'apply', 'app', 'api', 'ats', 'boards', 'hire', 'recruiting']);

// First path segment is the tenant on these (`jobs.lever.co/leverdemo-8/<id>`).
const PATH_TENANT = [
  ['greenhouse', /(^|\.)greenhouse\.io$/],
  ['lever', /(^|\.)lever\.co$/],
  ['ashby', /^jobs\.ashbyhq\.com$/],
  ['smartrecruiters', /(^|\.)smartrecruiters\.com$/],
  ['workable', /^apply\.workable\.com$/],
  ['rippling', /^ats\.rippling\.com$/],
  ['jobvite', /^jobs\.jobvite\.com$/],
  // jobs.gem.com/<tenant>/<id>: "OneTrust LLC [Sandbox]" at jobs.gem.com/onetrust-llc-sandbox got a
  // First Apply submission on 2026-11-21 (pref-match loop); Gem was in no table, so its URL named
  // no board.
  ['gem', /^jobs\.gem\.com$/],
];
// Path words that are routes of the vendor's site, not a tenant.
const ROUTE_WORDS = new Set(['embed', 'api', 'j', 'o', 'v1', 'jobs', 'job', 'apply']);

/**
 * The ATS board a hosted posting/apply URL belongs to, or null when the URL is not on a vendor
 * host we can read a tenant from (an employer's own domain, a vendor with no tenant in the URL).
 * @returns {{ats: string, slug: string}|null}
 */
function boardFromUrl(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || '').trim()); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);

  for (const [ats, re] of SUBDOMAIN_TENANT) {
    if (!re.test(host)) continue;
    // `acme.jobs.personio.de` -> acme; `acme.bamboohr.com` -> acme. `apply.workable.com/<slug>`
    // is path-based and falls through to the next table.
    const label = host.split('.')[0];
    if (!VENDOR_LABELS.has(label)) return { ats, slug: label };
  }
  for (const [ats, re] of PATH_TENANT) {
    if (!re.test(host)) continue;
    // Greenhouse's embed form carries the board in the query: /embed/job_app?for=<slug>.
    if (ats === 'greenhouse' && parts[0] === 'embed') {
      const forBoard = url.searchParams.get('for');
      return forBoard ? { ats, slug: forBoard } : null;
    }
    if (parts[0] && !ROUTE_WORDS.has(parts[0].toLowerCase())) return { ats, slug: parts[0] };
  }
  // Comeet puts the tenant second: www.comeet.com/jobs/<slug>/<id>.
  if (/(^|\.)comeet\.(com|co)$/.test(host) && parts[0] === 'jobs' && parts[1]) return { ats: 'comeet', slug: parts[1] };
  return null;
}

/** The Paycor clientId (32 hex, lower-case) in a recruitingbypaycor.com / newtonsoftware.com URL, or null. */
function paycorClientId(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || '').trim()); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  if (!/^(?:www\.)?recruitingbypaycor\.com$|^newton\.newtonsoftware\.com$/.test(url.hostname.toLowerCase())) return null;
  // Any spelling of the parameter name: a feed or a redirect may lower-case it.
  for (const [name, value] of url.searchParams) {
    if (name.toLowerCase() === 'clientid' && /^[0-9a-f]{32}$/i.test(value)) return value.toLowerCase();
  }
  return null;
}

/**
 * Is this posting on a demo/sandbox board? Looks at every place the board's name can show up:
 * the company's own (ats, ats_slug), its career_url, and the posting URL. The URL matters because
 * third-party feeds (Simplify, Resumly, ...) file their jobs under the FEED's namespace
 * (`ats = 'simplify'`) with an arbitrary slug, and only the URL says which board it really is.
 *
 * @param {{ats?: string, slug?: string, careerUrl?: string, url?: string}} posting
 * @returns {{ats: string, slug: string, via: 'slug'|'career_url'|'url', rule: string}|null}
 */
function sandboxMatch({ ats, slug, careerUrl, url } = {}, opts) {
  const kind = normalizeAts(ats);
  // A real vendor's slug IS the board name. A feed's slug (`simplify`) or a direct employer's
  // shard is not, so a name rule on it would flag real employers.
  if (slug && SUPPORTED_ATS.has(kind) && !SHARD_SLUG_ATS.has(kind)) {
    if (isLeadFunnelBoard(kind, slug)) return { ats: kind, slug: String(slug), via: 'slug', rule: 'known:lead-funnel' };
    const listed = listedBoardRule(kind, slug);
    if (listed) return { ats: kind, slug: String(slug), via: 'slug', rule: listed };
    const rule = sandboxSlugRule(slug, opts);
    if (rule) return { ats: kind, slug: String(slug), via: 'slug', rule };
  }
  for (const [via, u] of [['career_url', careerUrl], ['url', url]]) {
    const host = sandboxHostMatch(u);
    if (host) return { ...host, via };
    // Paycor keeps the tenant in the query (?clientId=<32 hex>), so boardFromUrl cannot read it.
    const paycor = paycorClientId(u);
    if (paycor && KNOWN_SANDBOX_SLUGS.has(paycor)) return { ats: 'paycor', slug: paycor, via, rule: 'known:demo' };
    const board = boardFromUrl(u);
    if (!board) continue;
    if (isLeadFunnelBoard(board.ats, board.slug)) return { ats: board.ats, slug: board.slug, via, rule: 'known:lead-funnel' };
    const listed = listedBoardRule(board.ats, board.slug);
    if (listed) return { ats: board.ats, slug: board.slug, via, rule: listed };
    const rule = sandboxSlugRule(board.slug, opts);
    if (rule) return { ats: board.ats, slug: board.slug, via, rule };
  }
  return null;
}

const isSandboxPosting = (posting, opts) => sandboxMatch(posting, opts) !== null;

module.exports = {
  sandboxSlugRule, isSandboxSlug, boardFromUrl, sandboxMatch, isSandboxPosting, sandboxHostMatch,
  ALLOWED_BOARDS, WHOLE_OR_SUFFIX, WHOLE_DELIMITED_ONLY, LEAD_FUNNEL_BOARDS, LEAD_FUNNEL_HOSTS,
  STAGING_COPY_BOARDS, APPLY_FORWARDED_BOARDS, listedBoardRule,
};
