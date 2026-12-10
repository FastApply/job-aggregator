'use strict';
/**
 * Phase 2.3: what an ATS board's own page says about its employer — the logo the employer
 * uploaded to the platform, and a link to the employer's own website.
 *
 * Each platform gets its own anchor, because the page also carries art that is not the logo
 * (vendor wordmarks, browser icons, cover banners, stock photos) and a generic "first image with
 * logo in it" rule picks those (scripts/logo-review/ats-logos.js learned this on Recruitee and
 * JazzHR). Anchors read off live pages on 2026-12-08:
 *
 *   careerplug       <img src=".../system/logos/<id>/original/...">; the og:image of a board with
 *                    no upload is CareerPlug's own cplook art, so og:image is never used
 *   smartrecruiters  <img src="c.smartrecruiters.com/sr-company-logo-prod/<id>/..."> (the footer
 *                    sr-logo wordmark is SmartRecruiters')
 *   teamtailor       <img src=".../teamtailor-production/logotype-v3/image_uploads/...">
 *   manatal          <img src="...manatal-backend-public-assets.../career_portal_logo_direct_upload/...">
 *   successfactors   <img class="logo" src="//rmkcdn.successfactors.com/...">
 *   dayforce         <img test-id="header-logo" srcSet="/_next/image?url=<the real URL>&...">
 *   paylocity        the og:image .../Recruiting/Jobs/GetLogoFile (the page renders in the browser)
 *   icims            no platform asset: the first <img> served from the employer website the
 *                    page links to (careers-joneshava.icims.com -> joneshava.com/...logo.png)
 *
 * Not here yet: Oracle (stored career URLs often 404 at /hcmUI; the logo needs the tenant's
 * CandidateExperience page) and Eightfold, UKG, ADP, Paycom, Taleo, Zoho (the page renders in the
 * browser; their APIs are a later step).
 *
 * The website is a link off the page to a host that is not a job platform, social network or CDN,
 * kept only with evidence it is this employer's: the link text names the host or says "website"
 * / "home page", or the host's registrable domain contains the board's name core.
 */
const { nameCore, isPlatformHost } = require('../utils/employer-key');

const NOT_EMPLOYER = /(?:^|\.)(?:facebook\.com|fb\.com|linkedin\.com|twitter\.com|x\.com|instagram\.com|youtube\.com|youtu\.be|tiktok\.com|pinterest\.\w+|glassdoor\.\w+|indeed\.\w+|google\.\w+|gstatic\.com|googleapis\.com|apple\.com|microsoft\.com|mozilla\.org|w3\.org|schema\.org|enable-javascript\.com|cloudfront\.net|amazonaws\.com|azureedge\.net|akamaihd\.net|cloudflare\.com|jsdelivr\.net|unpkg\.com|onetrust\.com|cookielaw\.org|hotjar\.com|doubleclick\.net|arcgis\.com|eeoc\.gov|dol\.gov|e-verify\.gov|uscis\.gov|adobe\.com|vimeo\.com|wikipedia\.org|vscdn\.net|recruiteecdn\.com|teamtailor-cdn\.com|bit\.ly|wa\.me|whatsapp\.com|t\.me|transparency-in-coverage\.[\w.]+|hr\.cloud\.sap|sapsf\.\w+|cvent\.com)$/;
// Sign-in, identity and utility hosts: a board's "Employee login" link or an SSO redirect, not the employer.
const SIGN_IN_OR_TOOL = /(?:^|\.)(?:microsoftonline\.com|live\.com|outlook\.com|office\.com|office365\.com|sharepoint\.com|okta\.com|oktapreview\.com|okta-emea\.com|onelogin\.com|jumpcloud\.com|auth0\.com|pingidentity\.com|pingone\.\w+|duosecurity\.com|docusign\.(?:com|net)|calendly\.com|linktr\.ee|wixsite\.com|typeform\.com|jotform\.com|surveymonkey\.com|forms\.gle|5centscdn\.net|dayforce\.com)$/;

/** Could this host be an employer's website? Not a job platform, social network, CDN or sign-in host. */
const isEmployerHost = (host) => !!host && !isPlatformHost(host) && !NOT_EMPLOYER.test(String(host).toLowerCase())
  && !SIGN_IN_OR_TOOL.test(String(host).toLowerCase());

const TWO_LEVEL = /\.(?:co|com|org|net|gov|ac|edu|ltd|plc|nhs|sch|govt|or|ne|go)\.[a-z]{2}$/;

/** example.co.uk from careers.example.co.uk; example.com from www.jobs.example.com. */
function registrable(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  const parts = h.split('.');
  if (parts.length < 2) return null;
  return parts.slice(TWO_LEVEL.test(h) ? -3 : -2).join('.');
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}

/** Absolute http(s) URL of src against the page, or null (data: URIs and junk are dropped). */
function absolute(src, base) {
  if (!src) return null;
  const s = String(src).trim().replace(/&amp;/g, '&');
  if (/^data:/i.test(s)) return null;
  try {
    const u = new URL(s, base);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch { return null; }
}

const imgTags = (html) => [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
const attr = (tag, name) => (tag.match(new RegExp(`\\s${name}=["']([^"']*)["']`, 'i')) || [])[1] || null;
// Lazy-loaded images carry a placeholder in src and the real file in data-src.
const srcOf = (tag) => { const s = attr(tag, 'src'); return (!s || /^data:/i.test(s)) ? (attr(tag, 'data-src') || attr(tag, 'data-lazy-src') || s) : s; };
const firstImg = (html, test) => imgTags(html).find(test) || null;
const srcMatching = (re) => (html) => { const t = firstImg(html, (x) => re.test(srcOf(x) || '')); return t && srcOf(t); };

// ats -> (html, base) -> logo src (relative or absolute) | null
// UKG Pro Recruiting boards (recruiting*.ultipro.com, *.rec.pro.ukg.net) are server-rendered and
// carry the employer's branding in an inline config: largeLogoSrc (the uploaded header logo, served
// by UKG) and logoHref (where the employer's logo links: its own website). Read 2026-12-10 on
// GameStop, Buckle, Snipes, Troon.
const ukgConfig = (html, key) => {
  const m = html.match(new RegExp(`${key}\\s*:\\s*(?:"([^"]*)"|'([^']*)')`));
  const v = m ? (m[1] ?? m[2]) : null;
  return v ? v.replace(/\\u0026/g, '&').replace(/\\\//g, '/') : null;
};

const LOGO_RULES = {
  careerplug: srcMatching(/\/system\/logos\/\d+\/original\//i),
  ukg: (html) => ukgConfig(html, 'largeLogoSrc') || ukgConfig(html, 'smallLogoSrc'),
  // Paycom's portal is a script app, but the shell preloads the client's uploaded logo at a stable
  // per-client URL (portal-customization/logo?clientkey=), also its og:image. A client with no
  // upload gets Paycom's default, which the apply step refuses as an image many boards share.
  paycom(html) {
    const m = html.match(/href=['"](\/v4\/ats\/web\.php\/portal-customization\/logo\?clientkey=[0-9a-f]+)['"]/i);
    return m ? m[1] : meta(html, 'og:image');
  },
  smartrecruiters: srcMatching(/\/\/c\.smartrecruiters\.com\/sr-company-logo-prod\//i),
  teamtailor: srcMatching(/teamtailor-production\/logotype-v3\/image_uploads\//i),
  manatal: srcMatching(/manatal-backend-public-assets[^"']*\/career_portal_logo_direct_upload\//i),
  successfactors(html) {
    const t = firstImg(html, (x) => /\sclass=["'][^"']*\blogo\b/i.test(x) && /rmkcdn\.successfactors\.com|\/sites\/|\.png|\.jpe?g|\.svg/i.test(attr(x, 'src') || ''));
    return t && attr(t, 'src');
  },
  dayforce(html) {
    const t = firstImg(html, (x) => /test-id=["']header-logo["']/i.test(x));
    const set = t && (attr(t, 'srcSet') || attr(t, 'srcset') || attr(t, 'src'));
    const m = set && set.match(/[?&]url=([^&\s"']+)/);
    return m ? decodeURIComponent(m[1]) : null;
  },
  // Paylocity renders in the browser; only the share image is in the HTML.
  paylocity(html) {
    const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']*\/Recruiting\/Jobs\/GetLogoFile[^"']*)/i)
      || html.match(/content=["']([^"']*\/Recruiting\/Jobs\/GetLogoFile[^"']*)["'][^>]+property=["']og:image/i);
    return m ? m[1] : null;
  },
  // iCIMS has no platform asset: see icimsLogo, which needs the website first.
  icims: () => null,
};

/** Outbound links: [{ url, host, text }] to hosts that could be an employer website. */
function outboundLinks(html) {
  return [...html.matchAll(/<a\b[^>]*\shref=["'](https?:\/\/[^"'#\s]+)["'][^>]*>([\s\S]{0,3000}?)<\/a>/gi)]
    .map((m) => ({ url: m[1].replace(/&amp;/g, '&'), host: hostOf(m[1].replace(/&amp;/g, '&')), text: m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() }))
    .filter((l) => isEmployerHost(l.host));
}

/**
 * The employer website a page links to, with the evidence for it, or null.
 * name: the board's company name; pageHost: the page's own host (links back to it are ignored).
 */
function websiteOf(html, { name, pageHost } = {}) {
  const own = registrable(pageHost);
  // A board served on the employer's own domain (careers.somerset.gov.uk) names the website itself.
  if (own && isEmployerHost(pageHost)) return { website: own, evidence: 'board on own domain' };
  const core = (nameCore(name) || '').replace(/\s+/g, '');
  const cores = [core, core.replace(/s$/, '')].filter((c) => c.length >= 4);   // "Melton's" -> meltons, melton
  const by = new Map();
  for (const l of outboundLinks(html)) {
    const reg = registrable(l.host);
    if (!reg || reg === own) continue;
    if (!by.has(reg)) by.set(reg, { reg, n: 0, texts: [] });
    const e = by.get(reg); e.n++; e.texts.push(l.text.toLowerCase());
  }
  let best = null;
  for (const e of by.values()) {
    const label = e.reg.split('.')[0].replace(/-/g, '');
    const named = e.texts.some((t) => t.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '') === e.reg
      || t.replace(/^www\./, '').startsWith(e.reg));
    const says = e.texts.some((t) => /\b(website|home ?page|homepage|visit us|our site|company site)\b/.test(t));
    const core4 = cores.some((c) => label.includes(c) || (label.length >= 4 && c.includes(label)));
    const evidence = named ? 'link names host' : says ? 'link says website' : core4 ? 'name in domain' : null;
    if (!evidence) continue;
    const rank = (named ? 4 : 0) + (says ? 2 : 0) + (core4 ? 1 : 0);
    if (!best || rank > best.rank || (rank === best.rank && e.n > best.n)) best = { ...e, rank, evidence };
  }
  return best ? { website: best.reg, evidence: best.evidence } : null;
}

/** iCIMS: the first <img> served from the employer's own website. */
function icimsLogo(html, website, base) {
  if (!website) return null;
  const t = firstImg(html, (x) => registrable(hostOf(absolute(srcOf(x), base))) === website);
  return t ? srcOf(t) : null;
}

// Phase 2.4: platforms read for the employer name only (no logo anchor yet). Their boards are often
// named by slug ('proslide', 'whitedogcyber'); the page names the employer.
const NAME_ONLY = ['bamboohr', 'jazzhr', 'personio', 'gem'];
// Read through their own data, not the board's HTML (src/enrich/adp-employer.js).
const API_ROUTED = ['adp_workforcenow'];

// Titles that name the platform or a page, not the employer.
const VENDOR_TITLE = /\b(?:icims|tellent|recruitee|teamtailor|bamboohr|jazzhr|personio|paylocity|workable|smartrecruiters|careerplug|manatal|successfactors|dayforce|gem\.com|applicant tracking|hiring software|page not found|not found|404)\b|^(?:current openings|job openings|open positions|careers?|jobs?|home|welcome|hvem er vi\??|about us|log ?in|sign ?in|page not found|404|error)$/i;

const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&#0?39;|&apos;|&#x27;/gi, "'").replace(/&quot;/g, '"')
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/\s+/g, ' ').trim();
const meta = (html, prop) => {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']*)`, 'i'))
    || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${prop}["']`, 'i'));
  return m ? decode(m[1]) : null;
};

/** 'Jobs bei Stegmann Systems GmbH', 'WhiteDog Cyber - Career Page', 'Woodmans Inc - Job Opportunities' -> the name. */
function cleanTitle(t) {
  let s = decode(t);
  s = s.replace(/^(?:jobs?|careers?|karriere|stellenangebote|work|working)\s+(?:at|bei|with|hos|i|på|chez|en)\s+/i, '')
    .replace(/^(?:join|welcome to)\s+(?:the\s+)?(?:team\s+(?:at\s+)?)?/i, '');
  s = s.replace(/\s*[-|–—:•]\s*(?:career page|careers?(?: site| portal| page)?|job opportunities|jobs?|current openings|open positions|karriere|stellenangebote|ledige stillinger|lediga jobb)\s*$/i, '')
    .replace(/\s+(?:careers|jobs)$/i, '');
  return s.trim();
}

/** The employer name the page states, or null: og:site_name first, else the cleaned title. */
function nameOf(html) {
  const cands = [meta(html, 'og:site_name'), cleanTitle((html.match(/<title[^>]*>([^<]{1,200})<\/title>/i) || [])[1]),
    cleanTitle(meta(html, 'og:title'))];
  for (const c of cands) {
    if (!c || c.length < 2 || c.length > 80 || VENDOR_TITLE.test(c)) continue;
    if (/[|]/.test(c) || c.split(' ').length > 8) continue;   // a slogan or a page path, not a name
    return c;
  }
  return null;
}

/** Everything the page says: { logo, website, evidence, name } (any may be null). */
function extract(ats, html, { url, name } = {}) {
  const pageHost = hostOf(url);
  let site = websiteOf(html, { name, pageHost });
  // UKG: only the employer's own logo link counts as its website. Other links on a UKG board can
  // name unrelated businesses (Rebounderz Adventure Parks' board linked craigscruisers.com).
  if (ats === 'ukg') {
    const h = hostOf(ukgConfig(html, 'logoHref'));
    const reg = h && isEmployerHost(h) ? registrable(h) : null;
    site = reg && reg !== registrable(pageHost) && !RECRUITING_SITE.test(reg.split('.')[0]) ? { website: reg, evidence: 'logo links to site' } : null;
  }
  const rule = LOGO_RULES[ats];
  let src = rule ? rule(html, url) : null;
  if (ats === 'icims') src = icimsLogo(html, site && site.website, url);
  return { logo: absolute(src, url), website: site ? site.website : null, evidence: site ? site.evidence : null, name: nameOf(html) };
}

// A careers-only domain (trooncareers.com) is not the company website.
const RECRUITING_SITE = /jobs|careers?|hiring|recruit|talent|workingat|joinus/;

const SUPPORTED = [...Object.keys(LOGO_RULES), ...NAME_ONLY, ...API_ROUTED];

module.exports = { extract, websiteOf, isEmployerHost, nameOf, cleanTitle, registrable, absolute, LOGO_RULES, SUPPORTED, NAME_ONLY };
