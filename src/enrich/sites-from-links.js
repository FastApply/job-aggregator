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

module.exports = { pickSite, fanout, unreverse };
