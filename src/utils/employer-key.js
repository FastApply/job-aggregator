'use strict';
/**
 * Phase 2.2: which boards are one employer.
 *
 * A board (companies row) is one ATS site; an employer can run several (Coherent's Oracle sites,
 * one board per site and locale). Boards join one employer when they share a TENANT host AND a
 * name core:
 *
 *   - the host is the board's domain with www./careers./jobs. dropped, and only a job-platform
 *     host counts (eaton.eightfold.ai, x.careerplug.com, hcwp.fa.us2.oraclecloud.com): the board
 *     lives there, so the identity is observed. An employer website in companies.domain is not
 *     used yet: for generic slugs it is often a guess of <slug>.com, and it joined unrelated
 *     boards (bamboohr:charter "Charter" with zoho:charter "Charter Australia Pty Ltd" via
 *     charter.com; pinnacle.com, victory.com, map.com). Phase 2.3 reads the real website off the
 *     board's own page and can join on it then.
 *   - a host whose boards carry many unrelated name cores is a shared platform (t.gohiring.com:
 *     1,549 boards, 1,549 names; jobs.workable.com; linkedin.com): its boards are never joined by
 *     it. SHARED_CORES is that threshold.
 *   - the name core is the first significant word of the board name ("Kohl's" / "KOHLS" /
 *     "Kohl's Stores" -> kohls; "Celebree School of Ashburn" -> celebree), so legal-entity and
 *     location variants of one employer agree, and two employers on one host do not.
 *
 * Every other board is an employer of its own (key board:<id>). Conservative on purpose: a missed
 * join leaves two employer rows that a later pass can merge; a wrong join puts one company's jobs
 * under another's name and logo.
 */

const HOST_PREFIX = /^(?:www\d*|careers?|jobs?|apply|work|join|talent|recruiting|karriere|emploi)\./;

/** Host of a domain or URL, lowercased, without the www./careers./jobs. prefix. */
function hostOf(value) {
  let s = String(value || '').trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/\.$/, '');
  for (let i = 0; i < 2 && HOST_PREFIX.test(s); i++) s = s.replace(HOST_PREFIX, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) || s === 'example.invalid') return null;
  return s;
}

// Job platforms and ATS: a host here is never the employer's own website (employers.domain), even
// when it is a tenant host that identifies the employer (key).
const PLATFORM_HOST = /(?:^|\.)(?:greenhouse\.io|grnh\.se|lever\.co|ashbyhq\.com|myworkdayjobs\.com|myworkdaysite\.com|workable\.com|bamboohr\.com|smartrecruiters\.com|icims\.com|rippling\.com|teamtailor\.com|jobvite\.com|paylocity\.com|oraclecloud\.com|breezy\.hr|recruitee\.com|personio\.(?:de|com)|applytojob\.com|zohorecruit\.\w+|dayforcehcm\.com|paycomonline\.net|paycom\.com|adp\.com|ultipro\.com|ukg\.net|taleo\.net|successfactors\.\w+|sapsf\.\w+|eightfold\.ai|avature\.net|pinpointhq\.com|jazzhr\.com|gem\.com|manatal\.com|careerplug\.com|varbi\.com|reachmee\.com|jobylon\.com|simplify\.jobs|linkedin\.com|appcast\.io|hireology\.com|careers-page\.com|softgarden\.(?:de|io)|governmentjobs\.com|applitrack\.com|apploi\.com|indeed\.com|glassdoor\.\w+|ziprecruiter\.com|saashr\.com|dover\.com|comeet\.(?:co|com)|trinethire\.com|gohiring\.com|wizehire\.com|clearcompany\.com|recruiterflow\.com|workstream\.us|crelate\.com|loxo\.co|arbeitsagentur\.de|usajobs\.gov)$/;

const isPlatformHost = (host) => !!host && PLATFORM_HOST.test(host);

// Words that say nothing about which employer it is.
const NOISE = new Set(['the', 'careers', 'career', 'jobs', 'job', 'join', 'work', 'at', 'with', 'us', 'team', 'hiring',
  'inc', 'incorporated', 'llc', 'llp', 'lp', 'ltd', 'limited', 'corp', 'corporation', 'co', 'company', 'gmbh', 'ag',
  'sa', 'sas', 'srl', 'spa', 'bv', 'nv', 'plc', 'se', 'pty', 'pte', 'ab', 'as', 'oy', 'aps', 'kg', 'group', 'holdings',
  'legal', 'entity', 'of', 'and', 'de', 'la', 'le', 'des', 'du', 'der', 'die', 'das', 'el', 'los', 'las']);
// A name made of these alone is not a name ("Careers", "Overview", "Company").
const GENERIC = new Set(['overview', 'home', 'company', 'careers', 'jobs', 'job', 'apply', 'external', 'internal',
  'search', 'openings', 'opportunities', 'employment', 'recruiting', 'recruitment', 'portal', 'site', 'en', 'us']);

/** First significant word of a board name, or null when the name says nothing. */
function nameCore(name) {
  const words = String(name || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
    .filter((w) => w && !/^\d+$/.test(w));
  if (!words.length || words.every((w) => GENERIC.has(w) || NOISE.has(w))) return null;
  const sig = words.filter((w) => !NOISE.has(w));
  const first = sig[0] || words[0];
  // A short first word ("ab", "one", "st") is not distinctive on its own: take the next too.
  return first.length >= 4 || sig.length < 2 ? first : `${first} ${sig[1]}`;
}

// A host with this many distinct name cores among its boards is a shared platform.
const SHARED_CORES = 5;

/**
 * Pure. boards: [{ id, company_name, domain, career_url }] (main boards only). Returns
 * Map(board id -> key): 'host:<host>|<core>' for boards that may share an employer, else
 * 'board:<id>'. Shared hosts are found from the boards themselves.
 */
function employerKeys(boards) {
  const byHost = new Map();
  const info = new Map();
  for (const b of boards) {
    const host = [hostOf(b.domain), hostOf(b.career_url)].find(isPlatformHost) || null;
    const core = nameCore(b.company_name);
    info.set(b.id, { host, core });
    if (!host || !core) continue;
    if (!byHost.has(host)) byHost.set(host, new Set());
    byHost.get(host).add(core);
  }
  const keys = new Map();
  for (const b of boards) {
    const { host, core } = info.get(b.id);
    const shared = host && byHost.has(host) && byHost.get(host).size >= SHARED_CORES;
    keys.set(b.id, host && core && !shared ? `host:${host}|${core}` : `board:${b.id}`);
  }
  return { keys, sharedHosts: new Set([...byHost].filter(([, c]) => c.size >= SHARED_CORES).map(([h]) => h)), info };
}

module.exports = { hostOf, nameCore, isPlatformHost, employerKeys, SHARED_CORES };
