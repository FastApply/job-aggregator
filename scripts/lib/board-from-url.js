/**
 * Employer ATS board from a job's apply/posting link: { ats, slug, careerUrl, domain } or null.
 *
 * Shared by the discovery scripts (discover-jobgether.js, discover-boards-from-urls.js). Slugs are
 * in the shape each adapter's fetchJobs() expects. demand-crawl's deriveCompany is the fallback for
 * the long tail; the parsers here cover what it has no branch for or gets wrong.
 */
const { deriveCompany } = require('../../src/tasks/demand-crawl');

// Oracle Cloud HCM: {tenant}.fa.{region}.oraclecloud.com/hcmUI/CandidateExperience/{lang}/sites/{site}/...
// deriveCompany slugs these "hcmUI"; the oracle adapter takes "{tenant}.{region}.{site}".
function oracleBoard(link) {
  const m = /^https?:\/\/([a-z0-9-]+)\.fa\.([a-z0-9]+)\.oraclecloud\.com\/hcmUI\/CandidateExperience\/[a-z-]+\/sites\/([A-Za-z0-9_]+)/i.exec(link);
  if (!m) return null;
  const [, tenant, region, site] = m;
  const host = `${tenant.toLowerCase()}.fa.${region.toLowerCase()}.oraclecloud.com`;
  return { ats: 'oracle', slug: `${tenant.toLowerCase()}.${region.toLowerCase()}.${site}`,
    careerUrl: `https://${host}/hcmUI/CandidateExperience/en/sites/${site}`, domain: host };
}

// {tenant}.jobs.personio.de|com/job/{id}: deriveCompany only keys these when the path is generic.
function personioBoard(link) {
  const m = /^https?:\/\/([a-z0-9-]+)\.jobs\.personio\.(de|com)\//i.exec(link);
  if (!m) return null;
  const slug = m[1].toLowerCase();
  return { ats: 'personio', slug, careerUrl: `https://${slug}.jobs.personio.com`, domain: `${slug}.jobs.personio.com` };
}

// Path tenants deriveCompany has no branch for: Rippling (ats.rippling.com/{slug}), Jobvite
// (jobs.jobvite.com/{slug}). Subdomain tenants: JazzHR, Pinpoint, Zoho.
function pathOrSubBoard(link) {
  let m = /^https?:\/\/ats\.rippling\.com\/([A-Za-z0-9_-]+)(?:\/|$)/i.exec(link);
  if (m && !/^(api|jobs)$/i.test(m[1])) return { ats: 'rippling', slug: m[1], careerUrl: `https://ats.rippling.com/${m[1]}/jobs`, domain: 'ats.rippling.com' };
  m = /^https?:\/\/jobs\.jobvite\.com\/([A-Za-z0-9_-]+)(?:\/|$)/i.exec(link);
  if (m && !/^(careers|job|jobs)$/i.test(m[1])) return { ats: 'jobvite', slug: m[1], careerUrl: `https://jobs.jobvite.com/${m[1]}`, domain: 'jobs.jobvite.com' };
  m = /^https?:\/\/([a-z0-9-]+)\.(applytojob\.com|pinpointhq\.com|zohorecruit\.(?:com|in|eu|com\.au|ca|jp))\//i.exec(link);
  if (m && !/^(www|app|api)$/i.test(m[1])) {
    const sub = m[1].toLowerCase(); const host = m[2].toLowerCase();
    const ats = host.startsWith('applytojob') ? 'jazzhr' : host.startsWith('pinpoint') ? 'pinpoint' : 'zoho';
    return { ats, slug: sub, careerUrl: `https://${sub}.${host}`, domain: `${sub}.${host}` };
  }
  return null;
}

// Nordic platforms (adapters on main since 2026-10-05):
//   Varbi     {org}.varbi.com/...                       -> slug org
//   ReachMee  {org}.attract.reachmee.com/...            -> slug org
//             web{N}.reachmee.com/ext/{I}/{C}/main|job?site=..&validator=..  -> slug = the MAIN list URL
//   Teamtailor {sub}.teamtailor.com / a custom careers domain (only when the caller knows it is Teamtailor)
function nordicBoard(link, hint = {}) {
  let m = /^https?:\/\/([a-z0-9-]+)\.varbi\.com\//i.exec(link);
  if (m && !/^(www|app|api|cdn)$/i.test(m[1])) { const s = m[1].toLowerCase(); return { ats: 'varbi', slug: s, careerUrl: `https://${s}.varbi.com`, domain: `${s}.varbi.com` }; }
  m = /^https?:\/\/([a-z0-9-]+)\.attract\.reachmee\.com\//i.exec(link);
  if (m) { const s = m[1].toLowerCase(); return { ats: 'reachmee', slug: s, careerUrl: `https://${s}.attract.reachmee.com`, domain: `${s}.attract.reachmee.com` }; }
  m = /^https?:\/\/(web\d+\.reachmee\.com)\/ext\/([A-Z0-9]+)\/(\d+)\/(?:main|job)\?([^#]*)/i.exec(link);
  if (m) {
    const p = new URLSearchParams(m[4]);
    const site = p.get('site'); const validator = p.get('validator'); const lang = p.get('lang') || 'SE';
    if (!site || !validator) return null;
    const slug = `https://${m[1].toLowerCase()}/ext/${m[2]}/${m[3]}/main?site=${site}&validator=${validator}&lang=${lang}`;
    return { ats: 'reachmee', slug, careerUrl: slug, domain: m[1].toLowerCase() };
  }
  const tt = hint.teamtailorHost ? String(hint.teamtailorHost).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '') : null;
  m = /^https?:\/\/([a-z0-9-]+(?:\.[a-z]{2,3})?)\.teamtailor\.com\//i.exec(link);
  const host = tt || (m ? `${m[1].toLowerCase()}.teamtailor.com` : null);
  if (host) {
    const slug = host.endsWith('.teamtailor.com') ? host.slice(0, -'.teamtailor.com'.length) : host;
    return { ats: 'teamtailor', slug, careerUrl: `https://${host}`, domain: host };
  }
  return null;
}

// Dayforce   jobs.dayforcehcm.com/[{locale}/]{namespace}/{board}/jobs/{id} -> slug namespace, or
//            namespace/board when the board is not CANDIDATEPORTAL
// Manatal    [www.]careers-page.com/{slug}/job/{hash}                     -> slug
//            {slug}.careers-page.com/jobs/{uuid}  (subdomain board)        -> slug
function dayforceManatalBoard(link) {
  let m = /^https?:\/\/jobs\.dayforcehcm\.com\/(?:[a-z]{2}-[A-Za-z]{2}\/)?([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)(?:\/|$|\?)/i.exec(link);
  if (m && !/^(api|_next|auth)$/i.test(m[1])) {
    const ns = m[1].toLowerCase(); const board = m[2].toUpperCase();
    const slug = board === 'CANDIDATEPORTAL' ? ns : `${ns}/${board.toLowerCase()}`;
    return { ats: 'dayforce', slug, careerUrl: `https://jobs.dayforcehcm.com/en-US/${ns}/${board}`, domain: 'jobs.dayforcehcm.com' };
  }
  m = /^https?:\/\/(?:www\.)?careers-page\.com\/([a-z0-9][a-z0-9_-]*)(?:\/|$|\?)/i.exec(link);
  if (m && !/^(api|static|media|assets|job|jobs)$/i.test(m[1])) {
    const s = m[1].toLowerCase();
    return { ats: 'manatal', slug: s, careerUrl: `https://www.careers-page.com/${s}`, domain: 'www.careers-page.com' };
  }
  m = /^https?:\/\/([a-z0-9][a-z0-9_-]*)\.careers-page\.com(?:\/|$|\?)/i.exec(link);
  if (m && !/^(www|api|static|media|assets|app)$/i.test(m[1])) {
    const s = m[1].toLowerCase();
    return { ats: 'manatal', slug: s, careerUrl: `https://${s}.careers-page.com`, domain: `${s}.careers-page.com` };
  }
  return null;
}

/** Paycom portal key, Eightfold tenant, Avature tenant + portal path, BrassRing partner + site. */
function enterpriseBoard(link) {
  let m = /^https?:\/\/(?:www\.)?paycomonline\.(?:net|com)\/v4\/ats\/web\.php\/portal\/([0-9a-f]{32})(?:\/|$|\?)/i.exec(link);
  if (m) {
    const k = m[1].toLowerCase();
    return { ats: 'paycom', slug: k, careerUrl: `https://www.paycomonline.net/v4/ats/web.php/portal/${k}/career-page`, domain: 'www.paycomonline.net' };
  }
  // The older job-detail link (.../jobs/ViewJobDetails?job=545638&clientkey=<key>) carries the same
  // 32-hex key as the portal path: 4,389 of 5,364 such keys in the boards matched a prod board, 2026-12-23.
  m = /^https?:\/\/(?:www\.)?paycomonline\.(?:net|com)\/v4\/ats\/.*[?&]clientkey=([0-9a-f]{32})(?:[&#]|$)/i.exec(link);
  if (m) {
    const k = m[1].toLowerCase();
    return { ats: 'paycom', slug: k, careerUrl: `https://www.paycomonline.net/v4/ats/web.php/portal/${k}/career-page`, domain: 'www.paycomonline.net' };
  }
  m = /^https?:\/\/([a-z0-9][a-z0-9-]*)\.eightfold\.ai(?:\/|$|\?)/i.exec(link);
  if (m && !/^(www|api|static|help|docs)$/i.test(m[1]) && !/sandbox|uat/i.test(m[1])) {
    const t = m[1].toLowerCase();
    // The shared "app" host tells employers apart by ?domain=.
    const dom = t === 'app' ? (/[?&]domain=([a-z0-9.-]+\.[a-z]{2,})/i.exec(link) || [])[1] : null;
    if (t === 'app' && !dom) return null;
    const slug = dom ? `app/${dom.toLowerCase()}` : t;
    return { ats: 'eightfold', slug, careerUrl: `https://${t}.eightfold.ai/careers${dom ? `?domain=${dom}` : ''}`, domain: `${t}.eightfold.ai` };
  }
  // The page word comes in either case (wilsonhcg.avature.net/ctscareers/jobdetail/181906); the locale
  // and portal keep theirs, which is why the pattern is not /i as a whole.
  m = /^https?:\/\/([a-z0-9][a-z0-9-]*)\.avature\.net\/((?:[a-z]{2}_[A-Z]{2}\/)?[A-Za-z0-9_-]+)\/([A-Za-z]+)\b/.exec(link);
  if (m && /^(?:jobdetail|searchjobs|applicationmethods)$/i.test(m[3])) {
    const t = m[1].toLowerCase();
    return { ats: 'avature', slug: `${t}/${m[2]}`, careerUrl: `https://${t}.avature.net/${m[2]}/SearchJobs`, domain: `${t}.avature.net` };
  }
  m = /^https?:\/\/sjobs\.brassring\.com\/TGnewUI\/Search\/Home\/Home(?:WithPreLoad)?\?(.*)$/i.exec(link);
  if (m) {
    const q = new URLSearchParams(m[1].toLowerCase());
    const p = q.get('partnerid'); const st = q.get('siteid');
    if (/^\d+$/.test(p || '') && /^\d+$/.test(st || '')) {
      return { ats: 'brassring', slug: `${p}/${st}`, careerUrl: `https://sjobs.brassring.com/TGnewUI/Search/Home/Home?partnerid=${p}&siteid=${st}`, domain: 'sjobs.brassring.com' };
    }
  }
  return null;
}

// UKG, ADP (myjobs + Workforce Now), SilkRoad, Gem, Kula — adapters on render-deploy since
// 2026-10-29. Slugs match the companies that session seeded into production (origin
// job_url_boards_2026_10_29): ukg "{host}/{tenant}/{boardGuid}", adp tenant, adp_workforcenow cid,
// silkroad "{company}/{board}", gem board, kula account — all lower-cased.
function newAtsBoard(link) {
  let m = /^https?:\/\/(recruiting2?\.ultipro\.(?:com|ca)|[a-z0-9-]+\.rec\.pro\.ukg\.net)\/([A-Za-z0-9]+)\/JobBoard\/([0-9a-f-]{36})/i.exec(link);
  if (m) {
    const [host, tenant, guid] = [m[1].toLowerCase(), m[2].toLowerCase(), m[3].toLowerCase()];
    return { ats: 'ukg', slug: `${host}/${tenant}/${guid}`, careerUrl: `https://${host}/${tenant}/JobBoard/${guid}/`, domain: host };
  }
  m = /^https?:\/\/workforcenow\.adp\.com\/.*[?&]cid=([0-9a-f-]{36})/i.exec(link);
  if (m) {
    const cid = m[1].toLowerCase();
    return { ats: 'adp_workforcenow', slug: cid, careerUrl: `https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=${cid}`, domain: 'workforcenow.adp.com' };
  }
  m = /^https?:\/\/myjobs\.adp\.com\/([A-Za-z0-9_-]+)\/cx\b/i.exec(link);
  if (m) {
    const t = m[1].toLowerCase();
    return { ats: 'adp', slug: t, careerUrl: `https://myjobs.adp.com/${t}/cx/job-listing`, domain: 'myjobs.adp.com' };
  }
  m = /^https?:\/\/jobs\.silkroad\.com\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)/i.exec(link);
  if (m) {
    const slug = `${m[1]}/${m[2]}`.toLowerCase();
    return { ats: 'silkroad', slug, careerUrl: `https://jobs.silkroad.com/${slug}`, domain: 'jobs.silkroad.com' };
  }
  m = /^https?:\/\/jobs\.gem\.com\/([A-Za-z0-9_-]+)/i.exec(link);
  if (m) {
    const b = m[1].toLowerCase();
    return { ats: 'gem', slug: b, careerUrl: `https://jobs.gem.com/${b}`, domain: 'jobs.gem.com' };
  }
  m = /^https?:\/\/careers\.kula\.ai\/([A-Za-z0-9_-]+)/i.exec(link);
  if (m && !/^(api|_next|static)$/i.test(m[1])) {
    const a = m[1].toLowerCase();
    return { ats: 'kula', slug: a, careerUrl: `https://careers.kula.ai/${a}`, domain: 'careers.kula.ai' };
  }
  return null;
}

function boardFromUrl(link, hint = {}) {
  if (!link || !/^https?:\/\//i.test(link)) return null;
  const d = newAtsBoard(link) || enterpriseBoard(link) || oracleBoard(link) || personioBoard(link) || pathOrSubBoard(link) || nordicBoard(link, hint) || dayforceManatalBoard(link)
    || deriveCompany(link, null, hint.company || null, 'discovery');
  return d && d.ats && d.slug && d.careerUrl && d.ats !== 'discovery' ? d : null;
}

// The platforms this parser names that map-aggregators-local.js's SQL rules (ATS_CASE, and
// src/utils/new-ats-urls.js) file under 'direct'. The mapper, the logo fill and the facts fill hand
// rows on these hosts to boardOnParsedPlatform(); 2026-12-23 that was ~2,200 boards prod did not have.
const PARSED_ATS = new Set(['paycom', 'brassring', 'reachmee', 'varbi', 'manatal', 'avature', 'eightfold', 'gem', 'kula', 'silkroad']);
// Matched against the bare host (lower case, "www." removed). Wider than PARSED_ATS on purpose: the
// parser still decides, and a host it cannot place stays 'direct'.
const PARSED_HOST_SQL_REGEX = '(^|\\.)(paycomonline\\.(net|com)|brassring\\.com|reachmee\\.com|varbi\\.com|careers-page\\.com'
  + '|avature\\.net|eightfold\\.ai|jobs\\.gem\\.com|careers\\.kula\\.ai|jobs\\.silkroad\\.com)$';

/** boardFromUrl, kept only when it names one of PARSED_ATS (never deriveCompany's long-tail guesses). */
function boardOnParsedPlatform(link, hint = {}) {
  let b = null;
  try { b = boardFromUrl(link, hint); } catch { return null; }
  return b && PARSED_ATS.has(b.ats) ? b : null;
}

module.exports = { boardFromUrl, boardOnParsedPlatform, PARSED_ATS, PARSED_HOST_SQL_REGEX, newAtsBoard, oracleBoard, personioBoard, pathOrSubBoard, nordicBoard, dayforceManatalBoard, enterpriseBoard };
