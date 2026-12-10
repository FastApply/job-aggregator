'use strict';
/**
 * The employer website behind a job board, from the hosts that link to the board in a web graph
 * (scripts/cc-board-links.sh). Pure: no I/O.
 *
 * An employer's site links to its own board ("Careers" -> acme.wd5.myworkdayjobs.com), but so do job
 * sites, directories, staffing firms and news. A candidate is kept only with this evidence:
 *   - exclusivity: its registrable domain links to at most maxFanout distinct boards (an employer
 *     links to its own one or two; a job site links to thousands);
 *   - the employer's name core is in the domain label ("Acme Foods" -> acmefoods.com), as in
 *     src/enrich/board-page.js websiteOf. A link from careers.X / jobs.X adds weight but is not
 *     enough on its own (reported as `careersOnly`, not applied by default).
 */
const { registrable, isEmployerHost } = require('./board-page');
const { nameCore } = require('../utils/employer-key');

const unreverse = (rev) => String(rev).split('.').reverse().join('.');
const CAREERS_SUB = /^(?:careers?|jobs?|work|join|talent|recruiting|employment|apply)\./;
const RECRUITING_LABEL = /jobs|careers?|hiring|recruit|talent|workingat|workat|joinus|employment/;
const GENERIC_TLD = /\.(?:com|org|net|edu|gov|int|io|co|ai)$/;

// Words a company domain adds to its name without naming another organisation.
const FILLER = ['inc', 'llc', 'ltd', 'corp', 'co', 'at', 'of', 'group', 'holdings', 'global', 'usa', 'us', 'uk', 'hq', 'online',
  'company', 'companies', 'intl', 'international', 'the', 'and', 'na', 'america', 'americas', 'worldwide', 'plc', 'ag', 'gmbh', 'sa',
  // What the business is, which a domain often spells out ("pacificsmilesdental", "latticesemi",
  // "vanderbilthealth", "dallascityhall"); never enough alone, the name must still be there.
  'health', 'healthcare', 'care', 'dental', 'clinic', 'clinics', 'medical', 'hospital', 'hospitals', 'app', 'semi', 'foods', 'food',
  'services', 'service', 'systems', 'tech', 'technology', 'technologies', 'solutions', 'bank', 'energy', 'cityhall', 'city',
  'university', 'college', 'schools', 'church', 'law', 'insurance', 'consulting', 'pharma', 'bio', 'therapeutics', 'homes',
  'construction', 'hotels', 'resorts', 'restaurants', 'motors', 'auto', 'logistics', 'transport', 'industries', 'ind'];

// Two letters a domain may add at its start or end: US state codes, common country codes, my/go.
const EDGE_CODES = new Set(['al', 'ak', 'az', 'ar', 'ca', 'co', 'ct', 'de', 'dc', 'fl', 'ga', 'hi', 'id', 'il', 'in', 'ia', 'ks',
  'ky', 'la', 'me', 'md', 'ma', 'mi', 'mn', 'ms', 'mo', 'mt', 'ne', 'nv', 'nh', 'nj', 'nm', 'ny', 'nc', 'nd', 'oh', 'ok', 'or', 'pa',
  'ri', 'sc', 'sd', 'tn', 'tx', 'ut', 'vt', 'va', 'wa', 'wv', 'wi', 'wy', 'pr', 'uk', 'us', 'au', 'nz', 'ie', 'fr', 'es', 'it', 'nl',
  'my', 'go']);
const INITIALS_SKIP = new Set(['the', 'and', 'of', 'at', 'a', 'for', 'inc', 'llc', 'ltd', 'corp', 'co', 'plc', 'ag', 'gmbh', 'sa', 'lp']);

/**
 * Is a domain label made only of the employer's name? Name words (and their prefixes, as
 * "health" in "healthcare"), the name's initials and filler words are removed from the label;
 * at most 1 unexplained character may remain.
 */
function labelFitsName(label, name) {
  const words = String(name || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/['’`]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return false;
  // Initials skip legal suffixes and small words only ("Oregon Health & Science University" -> ohsu).
  const initials = words.filter((w) => !INITIALS_SKIP.has(w)).map((w) => w[0]).join('');
  const lab = String(label).toLowerCase().replace(/[^a-z0-9]/g, '');
  // Everything a label may be made of, removed longest first: name words of 3+ letters and their
  // leading parts ("health" of "healthcare", "coop" of "cooperative"), filler and business words,
  // the initials. Short words never match inside a word: "A" and "M" of "Texas A&M" explained
  // away letters of "museums" (texasmuseums.org passed for Texas A&M AgriLife).
  const parts = new Set([...words.filter((w) => w.length >= 3), ...FILLER, ...(initials.length >= 2 ? [initials] : [])]);
  for (const w of words) for (let k = w.length - 1; k >= (w.length >= 6 ? 3 : 4); k--) parts.add(w.slice(0, k));
  const list = [...parts].sort((a, b) => b.length - a.length);
  let rest = lab;
  for (let hit = true; hit && rest;) {
    hit = false;
    for (const p of list) if (rest.includes(p)) { rest = rest.replace(p, ''); hit = true; break; }
  }
  const twoLetter = new Set(words.filter((w) => w.length === 2));
  // One stray letter at most (ebaptisthealthcare). Two only as a place code or "my"/"go" at the very
  // start or end (monarchnc, thurstoncountywa, mymarinhealth): two letters anywhere else already
  // make another word (blackboxed.org for Black Box, thefeanimalhospital.com for an animal clinic).
  if (rest.length <= 1) return true;
  if (twoLetter.has(rest)) return true; // the name's own short word: bitsinglass, smarterhrsolutions
  // ...or the initials of two consecutive name words: globalcu (Global Credit Union), horizonfc.
  const sig = words.filter((w) => !INITIALS_SKIP.has(w));
  const pairs = new Set(sig.slice(1).map((w, i) => sig[i][0] + w[0]));
  return rest.length === 2 && (EDGE_CODES.has(rest) || pairs.has(rest)) && (lab.startsWith(rest) || lab.endsWith(rest));
}

/** registrable domain -> number of distinct target boards it links to. */
function fanout(links) {
  const by = new Map();
  for (const { from, to } of links) {
    const reg = registrable(from);
    if (!reg) continue;
    if (!by.has(reg)) by.set(reg, new Set());
    by.get(reg).add(to);
  }
  return new Map([...by].map(([reg, set]) => [reg, set.size]));
}

/**
 * Pick the employer website for one board.
 * fromHosts: hosts linking to the board; name: the employer's name; fan: fanout() over all links.
 * Returns { website, evidence, linkingHosts } or { website: null, careersOnly?: reg } or null.
 */
function pickSite(fromHosts, name, fan, { maxFanout = 3 } = {}) {
  const core = (nameCore(name) || '').replace(/\s+/g, '');
  const cores = [core, core.replace(/s$/, '')].filter((c) => c.length >= 4);
  const by = new Map();
  for (const host of fromHosts) {
    const h = String(host).toLowerCase().replace(/^www\./, '');
    const reg = registrable(h);
    if (!reg || !isEmployerHost(h) || !isEmployerHost(reg)) continue;
    if ((fan.get(reg) || 0) > maxFanout) continue;
    const e = by.get(reg) || { reg, hosts: new Set(), careers: false };
    e.hosts.add(h);
    if (CAREERS_SUB.test(h)) e.careers = true;
    by.set(reg, e);
  }
  // Rank among named candidates (2026-12-10 dry run: a raw "most linking hosts" tie-break picked
  // country and recruiting sites for the biggest employers: accenture.cn, walmart.ca,
  // abbottbrasil.com.br, krogerfamilycareers.com):
  //   the label IS the name core > starts with it > merely contains it;
  //   a recruiting-site label (jobs, careers, hiring...) is the careers site, not the company's;
  //   a generic TLD (.com, .org...) is the global site, a country TLD a local one.
  let best = null, careersOnly = null;
  for (const e of by.values()) {
    const label = e.reg.split('.')[0].replace(/-/g, '');
    const named = cores.some((c) => label.includes(c) || (label.length >= 4 && c.includes(label)));
    if (!named) { if (e.careers && !careersOnly) careersOnly = e.reg; continue; }
    // The label must be made of the name, not merely contain part of it: "oregonstate" holds
    // "oregon" but "state" is not in "Oregon Health & Science University" (another employer).
    if (!labelFitsName(label, name)) continue;
    const exact = cores.some((c) => label === c);
    const prefix = cores.some((c) => label.startsWith(c));
    // A recruiting site (krogerfamilycareers.com, chilisjobs.com) is never the company website.
    if (RECRUITING_LABEL.test(label) && !cores.some((c) => RECRUITING_LABEL.test(c))) continue;
    const generic = GENERIC_TLD.test(e.reg);
    const rank = (exact ? 8 : prefix ? 4 : 2) + (generic ? 2 : 0) + (e.careers ? 1 : 0);
    if (!best || rank > best.rank || (rank === best.rank && e.hosts.size > best.hosts.size)) best = { ...e, rank };
  }
  if (best) return { website: best.reg, evidence: best.careers ? 'name in domain + careers subdomain links' : 'name in domain', linkingHosts: best.hosts.size };
  return careersOnly ? { website: null, careersOnly } : null;
}

module.exports = { pickSite, fanout, unreverse, labelFitsName };
