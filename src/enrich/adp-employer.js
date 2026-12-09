'use strict';
/**
 * Phase 2.4, ADP Workforce Now: the employer's website and name, which ADP does not publish.
 *
 * Probed 2026-12-09. The career page's own data (content-links/career-center?cid=) carries the
 * logo the employer uploaded and, on about a quarter of boards, the link behind that logo: the
 * employer's website. ADP's page reads a ClientName only from a session value set by whoever
 * built the link, so no public response names the employer. Its logo is served as data through a
 * document endpoint, not at a URL we could store, so it is not read here.
 *
 * Names come only from sources that confirm themselves (owner's call 2026-12-09: strict rules now,
 * a model-read pass later), each checked against the website's domain:
 *   1. the website's own home page (og:site_name or a title segment) naming the domain:
 *      thevascogroup.com -> "The Vasco Group", 4over.com -> "4over Trade Printer";
 *   2. the board's job descriptions stating a name ("GoSecure is recognized as...") that a link
 *      or email in those descriptions confirms (gosecure.net).
 * On an 80-board sample, loose description rules named 35% but were right only about 55% of the
 * time ("Our Medical Assistants", "Requirements We"); these two name about 20%, all correct.
 */
const { registrable } = require('./board-page');
const { isPlatformHost } = require('../utils/employer-key');

const CAREER_CENTER = 'https://workforcenow.adp.com/mascsr/default/careercenter/public/events/staffing/v1/content-links/career-center';
const careerCenterUrl = (cid) => `${CAREER_CENTER}?cid=${encodeURIComponent(cid)}&lang=en_US&locale=en_US`;

const NOT_SITE = /(?:^|\.)(?:adp\.com|facebook\.com|linkedin\.com|twitter\.com|x\.com|instagram\.com|youtube\.com|google\.\w+|indeed\.\w+|glassdoor\.\w+)$/i;

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };

/** content-links JSON -> the employer website's registrable domain, or null. */
function websiteFromCareerCenter(json) {
  const logo = (json && json.contentLinks || []).find((c) => c.linkTypeCode && c.linkTypeCode.codeValue === 'IMG_LOGO');
  const href = logo && logo.contentBody && logo.contentBody.links && logo.contentBody.links[0] && logo.contentBody.links[0].href;
  if (!href || !String(href).trim()) return null;
  const host = hostOf(/^https?:\/\//i.test(href) ? href : `https://${String(href).trim()}`);
  if (!host || !host.includes('.') || NOT_SITE.test(host) || isPlatformHost(host)) return null;
  return registrable(host);
}

const ENT = { nbsp: ' ', amp: '&', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', mdash: '-', ndash: '-', quot: '"', apos: "'", reg: '', trade: '', copy: '' };
/** HTML -> text with entities decoded and space collapsed. */
function clean(h) {
  return String(h || '').replace(/<[^>]+>/g, ' ').replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => {
    if (e[0] === '#') { const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : +e.slice(1); return n === 160 ? ' ' : String.fromCodePoint(n); }
    return ENT[e.toLowerCase()] ?? ' ';
  }).replace(/[ \s]+/g, ' ').trim();
}

const LEGAL = /,?\s+(?:inc|llc|l\.l\.c|ltd|corp|co|pc|p\.c|pllc|llp|plc|n\.a)\.?$/i;
const compact = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, 'and')
  .replace(LEGAL, '').replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');

/** Does a name state the domain's own label? 'The Vasco Group' ~ thevascogroup, '4over Trade Printer' ~ 4over. */
function namesDomain(name, domain) {
  const label = String(domain || '').split('.')[0].replace(/-/g, '');
  const k = compact(name);
  if (label.length < 3 || k.length < 3) return false;
  if (k.length > label.length + 14) return false;                 // a tagline that merely starts with the name
  return k === label || k.startsWith(label) || label.startsWith(k) || (k.length >= 5 && label.includes(k));
}

/** A website home page -> the employer name it states for that domain, or null. */
function homeName(html, domain) {
  const meta = (p) => (html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${p}["'][^>]+content=["']([^"']*)`, 'i'))
    || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${p}["']`, 'i')) || [])[1];
  const title = (html.match(/<title[^>]*>([^<]{1,200})<\/title>/i) || [])[1];
  const cands = [meta('og:site_name'), ...[title, meta('og:title')].flatMap((t) => clean(t).split(/\s+[|–—\-:•l]\s+|\s*[|•]\s*/))]
    .map(clean).filter((c) => c && c.length >= 2 && c.length <= 60 && !/^(home|homepage|welcome)$/i.test(c));
  return cands.find((c) => namesDomain(c, domain)) || null;
}

// "Name is seeking...", "Meet Name:", "Name, a leading...", "Name, Inc." mid-sentence.
const W = "(?:[A-Z][A-Za-z0-9&'’.\\-]*|[0-9]+[A-Za-z][A-Za-z0-9&'.\\-]*)";
const N = `(${W}(?:\\s+(?:${W}|of|and|&|the|de|for)){0,6}?(?:,?\\s+(?:Inc|LLC|L\\.L\\.C|Ltd|Corp|Co|PC|PLLC|LLP|PLC|N\\.A)\\.?)?)`;
const STATES = [
  new RegExp(`(?:^|[.!?:;]\\s+|\\s{2,})${N}\\s+(?:is|are|has been|has)\\s+(?:seeking|looking|hiring|currently|a|an|one of|the|proud|committed|dedicated|recruiting|now|growing|excited|recognized|accepting|searching|expanding|family|locally|nationally)\\b`, 'g'),
  new RegExp(`(?:^|\\s)(?:Meet|About|Who is|Welcome to|Working at|Careers at|Join)\\s+${N}\\s*[:!?\\-]`, 'g'),
  new RegExp(`(?:^|[.!?:;]\\s+|\\s{2,})${N}\\s*,\\s+(?:a|an|the)\\s+(?:leading|division|subsidiary|family|premier|well|growing|trusted|national|global|regional|non-?profit|privately|award|industry|innovative)`, 'g'),
  new RegExp(`(?:^|[\\s(])((?:${W}\\s+){0,4}${W}),?\\s+(?:Inc|LLC|L\\.L\\.C|Ltd|Corp|PLLC|LLP)\\b\\.?`, 'g'),
];
const HEAD = /^(?:about us|about|job description|job summary|summary|overview|at|join|who we are|why|meet|welcome to)\s+/i;
const IGNORE_LABEL = /^(?:adp|workforcenow|static|cdn|google|gmail|yahoo|outlook|hotmail|aol|icloud|eeoc|dol|indeed|linkedin|facebook|jsdelivr|sharepoint|safelinks|youtube|instagram|twitter|e-verify|uscis|federalregister|travel|tsa|wpengine)$/;

/** Domain labels a board's descriptions link or email to: gosecure from careers@gosecure.net. */
function descriptionDomains(texts) {
  const out = new Set();
  for (const t of texts) {
    for (const m of String(t || '').matchAll(/(?:https?:\/\/(?:www\.)?|www\.|@)([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})/gi)) {
      const reg = registrable(m[1].toLowerCase());
      if (reg && !IGNORE_LABEL.test(reg.split('.')[0]) && !isPlatformHost(reg)) out.add(reg);
    }
  }
  return out;
}

/**
 * jobs [{ description }] -> { name, domain } when a name the descriptions state is confirmed by a
 * domain they link or email to (or by `website`); the name most jobs state wins. Else null.
 */
function descriptionName(jobs, { website = null } = {}) {
  const texts = jobs.map((j) => j.description);
  const domains = descriptionDomains(texts);
  if (website) domains.add(website);
  if (!domains.size) return null;
  const counts = new Map();
  for (const t of texts) {
    const text = clean(t).slice(0, 4000);
    const seen = new Set();
    for (const re of STATES) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        let n = m[1].replace(/\s+/g, ' ').replace(/[,\-]+$/, '').trim();
        while (HEAD.test(n)) n = n.replace(HEAD, '');
        const dom = [...domains].find((d) => namesDomain(n, d));
        if (!dom || seen.has(compact(n))) continue;
        seen.add(compact(n));
        const e = counts.get(n) || { n: 0, domain: dom };
        e.n++; counts.set(n, e);
      }
    }
  }
  const best = [...counts.entries()].sort((a, b) => b[1].n - a[1].n || b[0].length - a[0].length)[0];
  return best ? { name: best[0], domain: best[1].domain } : null;
}

module.exports = { careerCenterUrl, websiteFromCareerCenter, homeName, descriptionName, descriptionDomains, namesDomain, clean };
