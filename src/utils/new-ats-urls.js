/**
 * Name the board behind a posting URL for the platforms added on 2026-12-08.
 *
 * Each of those adapters already knows how to read a board or job URL (its slugOf) and how to
 * build the board's own URL (its careerUrl), so this only decides WHICH adapter a host belongs to
 * and hands the URL over. demand-crawl uses it; map-aggregators-local.js carries the same host
 * rules as SQL and test/new-ats-urls.test.js keeps the two in step.
 *
 * Left out on purpose:
 *   - phenompeople and paradox custom domains: every employer is on its own host, so no host rule
 *     can name them. Paradox's shared {tenant}.sites.paradox.ai host is covered.
 *   - hiringthing white-label hosts (prismhr-hire.com and ~20 others): seeded from the sitemap
 *     instead, so an unknown host can never be read as a HiringThing board.
 *   - recooty: parked by the owner on 2026-12-08 (it needs the Web Unlocker).
 */
const { getAdapter } = require('../adapters');

// [ats, host test, optional path test]. Order matters only where hosts overlap (none do today).
const RULES = [
  ['trinet', (h) => h === 'app.trinethire.com', (p) => /^\/companies\/[^/]+/.test(p)],
  ['hireology', (h) => h === 'careers.hireology.com', (p) => /^\/[^/]+/.test(p)],
  ['hirehive', (h) => /^[a-z0-9-]+\.hirehive\.com$/.test(h)],
  ['deel', (h) => h === 'jobs.deel.com', (p) => /^\/(?:job-boards\/)?[a-z0-9][a-z0-9._-]*/i.test(p)],
  ['join', (h) => h === 'join.com' || h === 'www.join.com', (p) => /\/companies\/[a-z0-9]/i.test(p)],
  ['werecruit', (h) => h === 'careers.werecruit.io'],
  ['softgarden', (h) => /^[a-z0-9-]+\.(?:softgarden\.io|career\.softgarden\.de)$/.test(h)],
  ['firststage', (h) => /^[a-z0-9-]+\.firststage\.co$/.test(h)],
  ['gohire', (h) => h === 'jobs.gohire.io', (p) => /^\/[^/]+/.test(p)],
  ['hiringthing', (h) => /^[a-z0-9-]+\.hiringthing\.com$/.test(h)],
  ['trakstar', (h) => /^[a-z0-9_-]+\.(?:hire\.trakstar\.com|recruiterbox\.com)$/.test(h)],
  ['freshteam', (h) => /^[a-z0-9-]+\.freshteam\.com$/.test(h)],
  ['hirebridge', (h) => /(^|\.)hirebridge\.com$/.test(h), (p, u) => /[?&]cid=\d+/i.test(u)],
  ['pageup', (h) => /\.pageuppeople\.com$/.test(h)],
  ['paradox', (h) => /^[a-z0-9-]+\.sites\.paradox\.ai$/.test(h)],
  ['applicantpro', (h) => /^[a-z0-9-]+\.applicantpro\.com$/.test(h)],
  ['isolved', (h) => /^[a-z0-9-]+\.isolvedhire\.com$/.test(h)],
  ['hibob', (h) => /^[a-z0-9-]+\.careers\.hibob\.com$/.test(h)],
  ['paycor', (h) => /(^|\.)(?:recruitingbypaycor\.com|newtonsoftware\.com)$/.test(h), (p, u) => /[?&]clientId=[0-9a-f]{32}/i.test(u)],
  ['dover', (h) => h === 'jobs.dover.com' || h === 'app.dover.com'],
  ['polymer', (h) => h === 'jobs.polymer.co', (p) => /^\/[^/]+/.test(p)],
  ['harri', (h) => h === 'harri.com' || h === 'www.harri.com', (p) => /^\/[^/]+/.test(p)],
  ['talentreef', (h) => h === 'apply.jobappnetwork.com', (p) => /^\/clients\/\d+/.test(p)],
  ['ripplehire', (h) => /^[a-z0-9-]+\.ripplehire\.com$/.test(h), (p, u) => /[?&]token=[A-Za-z0-9]{8,}/.test(u)],
  ['csod', (h) => /^[a-z0-9-]+\.csod\.com$/.test(h), (p, u) => /\/careersite\/\d+|[?&]site=\d+/i.test(u)],
  ['gupy', (h) => /^[a-z0-9-]+\.gupy\.io$/.test(h)],
  ['factorial', (h) => /^[a-z0-9-]+\.(?:factorialhr|factorial)\.com$/.test(h)],
  ['onlyfy', (h) => /^[a-z0-9-]+\.(?:onlyfy\.jobs|onlyfy\.io|prescreenapp\.io)$/.test(h)],
  // 2026-12-28. peopleadmin and applitrack links name the board; apploi and jobscore do only when the
  // link carries the brand/company, tal.net only when it is a board link (/jobboard/vacancy/N/; the
  // /pl/N/ of a posting link is not the board). gr8 People sites on an employer's own domain cannot be
  // told by host. scripts/resolve-embedded-boards.js finds the board for the links left over.
  ['applicantstack', (h) => /^[a-z0-9-]+\.applicantstack\.com$/.test(h)],
  ['applitrack', (h) => h === 'www.applitrack.com' || h === 'applitrack.com', (p) => /^\/[^/]+\/onlineapp/i.test(p)],
  ['apploi', (h) => h === 'apply-jobs.apploi.com', (p) => /^\/(?:jobs\/[^/]+|job\/\d+\/[^/]+\/)/.test(p)],
  ['geekhunter', (h) => h === 'www.geekhunter.com' || h === 'geekhunter.com', (p) => /^\/(?:pt|en|es)\/[^/]+\/jobs(?:\/|$)/.test(p)],
  ['gr8people', (h) => /^[a-z0-9-]+\.(?:workgr8|gr8people)\.com$/.test(h)],
  ['jobscore', (h) => h === 'careers.jobscore.com', (p) => /^\/(?:careers|jobs)\/[^/]+/.test(p)],
  ['mindsight', (h) => h === 'oportunidades.mindsight.com.br', (p) => /^\/[^/]+/.test(p)],
  ['peopleadmin', (h) => /^[a-z0-9-]+\.peopleadmin\.com$/.test(h)],
  ['talnet', (h) => /^[a-z0-9-]+\.tal\.net$/.test(h), (p) => /\/jobboard\/vacancy\/\d+/.test(p)],
  ['traffit', (h) => /^[a-z0-9-]+\.traffit\.com$/.test(h)],
  ['workstream', (h) => h === 'www.workstream.us' || h === 'workstream.us', (p) => /^\/j\/[0-9a-f]+\/[^/]+/.test(p)],
];

/**
 * @param {string} url a posting, apply or board URL
 * @returns {{ats: string, slug: string, careerUrl: string}|null} null when no new platform claims
 *   the host, or when the adapter refuses the URL (a vendor host, a malformed slug).
 */
function boardFromUrl(url) {
  let u;
  try { u = new URL(String(url || '').trim()); } catch { return null; }
  const host = u.hostname.toLowerCase();
  for (const [ats, hostOk, pathOk] of RULES) {
    if (!hostOk(host)) continue;
    if (pathOk && !pathOk(u.pathname, u.href)) return null;
    try {
      const adapter = getAdapter(ats);
      const slug = adapter.slugOf(u.href);
      if (!slug) return null;
      return { ats, slug, careerUrl: adapter.careerUrl(slug) };
    } catch {
      return null; // the adapter's slugOf throws "HTTP 404 (not found)" on a URL it does not own
    }
  }
  return null;
}

// One Postgres regex over the hostname that is true for every host RULES can claim, so a set-based
// caller (map-aggregators-local.js) only hands boardFromUrl the rows worth reading. It may be wider
// than RULES (boardFromUrl still decides), never narrower: test/new-ats-urls.test.js checks that.
const HOST_SQL_REGEX = '^(app\\.trinethire\\.com|careers\\.hireology\\.com|jobs\\.deel\\.com|join\\.com|careers\\.werecruit\\.io|jobs\\.gohire\\.io'
  + '|jobs\\.dover\\.com|app\\.dover\\.com|jobs\\.polymer\\.co|harri\\.com|apply\\.jobappnetwork\\.com)$'
  + '|\\.(hirehive\\.com|softgarden\\.io|career\\.softgarden\\.de|firststage\\.co|hiringthing\\.com|hire\\.trakstar\\.com|recruiterbox\\.com'
  + '|freshteam\\.com|pageuppeople\\.com|sites\\.paradox\\.ai|applicantpro\\.com|isolvedhire\\.com|careers\\.hibob\\.com|csod\\.com|ripplehire\\.com|gupy\\.io|factorialhr\\.com|factorial\\.com|onlyfy\\.jobs|onlyfy\\.io|prescreenapp\\.io'
  + '|applicantstack\\.com|workgr8\\.com|gr8people\\.com|peopleadmin\\.com|tal\\.net|traffit\\.com)$'
  + '|^(applitrack\\.com|apply-jobs\\.apploi\\.com|geekhunter\\.com|careers\\.jobscore\\.com|oportunidades\\.mindsight\\.com\\.br|workstream\\.us)$'
  + '|(^|\\.)(hirebridge\\.com|recruitingbypaycor\\.com|newtonsoftware\\.com)$';

module.exports = { boardFromUrl, RULES, HOST_SQL_REGEX };
