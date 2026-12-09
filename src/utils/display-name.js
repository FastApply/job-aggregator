'use strict';
/**
 * Phase 2.4: employer names as people should read them.
 *
 * The ATS gives us what the employer typed, or worse: 'ALL OUT PATIO SOLUTIONS LLC',
 * 'Accredo-External-Careers', 'careers-es-kiwa', 'dunder-mifflin', a Paylocity board UUID.
 * displayName() is the cleaned form shown by the API and search (employers.display_name); the raw
 * name stays in employers.name. Owner's call 2026-12-09: drop legal suffixes and "Careers" words,
 * Title Case shouting names (short acronyms stay), words for hyphenated slugs.
 *
 * isWeakName() says a name is not worth keeping when a better source (the board's own page) names
 * the employer; pageNameMatches() checks such a page name belongs to this board before it is used.
 */

const UUIDISH = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/i;

// Trailing legal forms, longest first. Matched as whole trailing words after the real name.
const LEGAL = [
  's\\.? de r\\.?l\\.? de c\\.?v\\.?', 's\\.?a\\.? de c\\.?v\\.?', 's\\.?a\\.?p\\.?i\\.? de c\\.?v\\.?', 'gmbh & co\\.? kg', 'sp\\.? z o\\.?o\\.?', 'pty\\.? ltd\\.?', 'pte\\.? ltd\\.?', 'pte', 'pvt\\.? ltd\\.?', 'private limited', 'co\\.?,? ltd\\.?',
  'l\\.l\\.c\\.?', 'llc\\.?', 'l\\.l\\.p\\.?', 'llp\\.?', 'inc\\.?', 'incorporated', 'ltd\\.?', 'limited', 'corp\\.?',
  'plc', 'ggmbh', 'gmbh', 'ag', 's\\.?a\\.?s\\.?', 's\\.?a\\.?r\\.?l\\.?', 's\\.?r\\.?l\\.?', 's\\.?l\\.?u?', 's\\.?a\\.?',
  'b\\.?v\\.?', 'n\\.?v\\.?', 'a/s', 'aps', 'ab', 'oy', 'oyj', 'as', 'asa', 'kg', 'pty', 'pbc', 'p\\.?c\\.?',
];
const LEGAL_TAIL = new RegExp(`[\\s,]+(?:${LEGAL.join('|')})\\s*$`, 'i');

// "Careers" words a board name carries that are not the employer's name.
const CAREERS_TAIL = /[\s\-_|:–—]+(?:external[\s\-_]+)?(?:careers(?:[\s\-_]+(?:site|page|portal|center|centre))?|career[\s\-_]+(?:site|page|portal|center|centre)|jobs?|(?:job|career|employment) opportunities|karriere|jobs? board|current openings)\s*$/i;
// A leading careers label is stripped before a separator ('careers-rockwood', 'Careers: Acme') or as
// 'Careers at Acme'; a plain space is part of a name ('Careers By Design' is a staffing firm).
// Page titles add the same around the name: 'Home - Akima', 'Career Opportunities at WuXi AppTec'.
const CAREERS_HEAD = new RegExp('^(?:(?:careers|career(?=[-_])|jobs?|karriere)[\\s]*[\\-_:|]+\\s*'
  + '|(?:careers?|jobs?|karriere)\\s+(?:at|bei|with|@)\\s+'
  + '|(?:home|homepage|welcome)\\s*[-|:\u2013\u2014]\\s*|welcome to\\s+'
  + '|(?:career|job|employment|current)s?(?:\\s+(?:and|&)\\s+jobs?)?\\s+opportunities\\s*(?:(?:at|with|bei)\\s+|[-:|\u2013\u2014]\\s*))', 'i');
// ... and after it: 'Beaumont Hospital - Contact Us', 'Acme | Home'.
const PAGE_TAIL = /\s*[-|:\u2013\u2014]\s*(?:home(?:\s?page)?|contact(?:\s+us)?|about(?:\s+us)?|welcome)\s*$/i;

// Three-letter words that are words, not acronyms, when a name shouts: 'ALL OUT PATIO' -> 'All Out Patio'.
const WORD3 = new Set(('all out day cap new one two six ten big top pro our red sun bay oak art car bar inn hub way key fit pet dog cat air '
  + 'sea sky ice hot old bed bee box bus cup eye fun gas gym job joy kid law lab man map mix net pay pie pub run sew spa tax tea '
  + 'toy van vet war web win wok zoo pit pin pan pot rib rig rod row sip tap tip tin tub tug yes now far fox fly hog hen elm ash '
  + 'co ace aid aim arc ark arm bow cab cub den dot dry dye eco ego elk end era fan fig fin fir gem gin hat hip ink ivy jam jet '
  + 'jog leg lid lip log lot low mat mud nut oil orb owl pad paw pen pig pop ram ray rim rose rug saw spy sub sum tag tan '
  + 'tie ton urn vat vow wax wig yam zen east west best care home life love pure true blue gold star wise kind fair').split(' '));
const SMALL = new Set(['and', 'or', 'of', 'the', 'for', 'in', 'on', 'at', 'to', 'by', 'a', 'an', 'de', 'la', 'le', 'du', 'des', 'et', 'und', 'y']);

function titleWord(w, i) {
  if (!/[A-Z]/.test(w)) return w;                                  // '&', '123', '-'
  const lower = w.toLowerCase();
  if (i > 0 && SMALL.has(lower)) return lower;
  const letters = w.replace(/[^A-Z]/g, '');
  if (letters.length <= 3 && !SMALL.has(lower) && !WORD3.has(lower)) return w;   // RV, USA, ABC, CPA
  return lower.replace(/(^|[-/'.(])([a-z])/g, (m, p, c) => (p === "'" ? m : p + c.toUpperCase()));   // SKI'S -> Ski's
}

/** 'ALL OUT PATIO SOLUTIONS' -> 'All Out Patio Solutions'; a lone shouting word stays (DEXIS, XSYS). */
function unshout(s) {
  const letters = s.replace(/[^A-Za-z]/g, '');
  if (letters.length < 4 || letters !== letters.toUpperCase()) return s;
  const words = s.split(/\s+/);
  if (words.filter((w) => /[A-Z]{2,}/.test(w)).length < 2) return s;
  return words.map(titleWord).join(' ');
}

/** 'dunder-mifflin' -> 'Dunder Mifflin'. A run-together slug (janatechnology) cannot be split safely. */
function unslug(s) {
  if (!/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(s)) return s;
  return s.split(/[-_]+/).map((w, i) => (i > 0 && SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
}

/** The name to show, or null when there is none worth showing. Pure. */
function displayName(raw) {
  let s = String(raw == null ? '' : raw).replace(/[®™©]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s || UUIDISH.test(s) || /^[\d\s_\-.#]+$/.test(s)) return null;
  // A "do not use" tag around a real name: 'DO NOT USE - Keolis Canada', 'BDO Norge (DEMO ... - DO NOT USE)'.
  s = s.replace(/^do\s*n[o']?t\s+use\s*[-\u2013\u2014:|]\s*/i, '').replace(/\s*\([^()]*\bdo\s*n[o']?t\s+use\b[^()]*\)\s*$/i, '')
    .replace(/\s*[-\u2013\u2014:|]\s*do\s*n[o']?t\s+use\s*$/i, '').trim();
  // "X dba Y": the business people know is Y ('4595 Food Market Corp dba Josephs Classic Market').
  const dba = s.match(/\s(?:dba|d\/b\/a|d\.b\.a\.?|doing business as)\s+(.{2,})$/i);
  if (dba && /[A-Za-z]{2}/.test(dba[1])) s = dba[1].trim();
  // A Workday/Oracle legal-entity code in front: '11105 Expedia, Inc.', '605 Marina Bay Sands Pte Ltd'.
  // Three digits are often the name itself ('360 Staffing', '801 Restaurant Group'), and so is a year.
  const code = s.match(/^(\d{4,5})[\s\-–]+(?=[A-Za-z])/);
  if (code && !/^(?:1[7-9]|20)\d\d$/.test(code[1]) && s.length - code[0].length >= 3) s = s.slice(code[0].length);
  // A careers-site label after the name: '606 Supply Co. Internal'.
  s = s.replace(/\s+[-–(]?\s*(?:internal|external)(?: (?:candidates|applicants|postings?|careers?|site))?\)?$/i, '').trim();
  // A slug ('strivion-gmbh', 'careers-es-kiwa') is read as its words, then capitalised at the end.
  const slug = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(s);
  let careersCut = false;
  for (let i = 0; i < 3; i++) {                                     // 'Acme Careers, Inc.' needs both
    const before = s;
    const noCareers = s.replace(PAGE_TAIL, '').replace(CAREERS_TAIL, '').replace(CAREERS_HEAD, '').trim();
    if (noCareers.length >= 2 && noCareers !== s) { s = noCareers; careersCut = true; }
    if (slug) s = s.replace(/[-_]+/g, ' ');
    // Keep a final '.' that ends an abbreviation ('Ing.'); drop a dangling comma or dash.
    const noLegal = s.replace(LEGAL_TAIL, '').replace(/[\s,\-–]+$/, '').trim();
    if (noLegal.length >= 2) s = noLegal;
    if (s === before) break;
  }
  s = slug ? unslug(s.replace(/\s+/g, '-')) : unshout(s);
  if (isPlaceholderName(s)) return null;                             // 'DO NOT USE', 'Default'
  if ((slug || careersCut) && /^[a-z][a-z0-9]{2,}$/.test(s)) s = s.charAt(0).toUpperCase() + s.slice(1);   // careers-rockwood
  return s.length >= 2 ? s : null;
}

/** A name a page name may replace: missing, an id, a lowercase slug, or a careers-site label. */
function isWeakName(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s) return true;
  if (UUIDISH.test(s) || /^[\d\s_\-.#]+$/.test(s) || isPlaceholderName(s) || displayName(s) == null) return true;
  if (/^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/.test(s)) return true;      // proslide, career-serviceone
  return CAREERS_HEAD.test(s) && displayName(s) !== s;
}

/**
 * A label an admin typed into the ATS instead of a name: 'DO NOT USE', 'All Jobs - DO NOT USE',
 * 'All', 'Default' (Paylocity board pages, 2026-12-09). Never taken as an employer name.
 */
function isPlaceholderName(name) {
  const s = String(name == null ? '' : name).trim();
  return /\bdo\s*n[o']?t\s+use\b/i.test(s)
    || /^(?:all|default|main|general|none|n\/?a|tbd|confidential|all (?:jobs|positions|openings|job postings)|test(?: company| account)?)$/i.test(s);
}

const compact = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/&/g, 'and').replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/ß/g, 'ss').replace(/[^a-z0-9]/g, '');

/**
 * Does a page name belong to the board named `current`? Always when current is empty or an id (no
 * evidence either way, and the page is the board's own); otherwise one must contain a 4+ letter run
 * of the other ('proslide' in 'Proslide Technology', 'serviceone' in 'career-serviceone').
 */
function pageNameMatches(pageName, current) {
  const p = compact(displayName(pageName));
  if (p.length < 2) return false;
  const cur = String(current == null ? '' : current).trim();
  if (!cur || UUIDISH.test(cur) || /^[\d\s_\-.#]+$/.test(cur) || isPlaceholderName(cur)) return true;
  // Teamtailor slugs can end in a creation stamp: iki-1732802603.
  const c = compact(cur.replace(/[-_]\d{8,}$/, '')).replace(/^(?:external)?(?:careers?|jobs?|karriere)/, '');
  if (c.length < 4 || p.length < 4) return c === p;
  let prefix = 0;
  while (prefix < c.length && c[prefix] === p[prefix]) prefix++;
  return c.includes(p) || p.includes(c) || c.includes(p.slice(0, Math.max(4, Math.floor(p.length * 0.6)))) || prefix >= 6;
}

module.exports = { displayName, isWeakName, pageNameMatches, isPlaceholderName };
