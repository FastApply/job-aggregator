const { withoutRemoteBoilerplate, NOT_WORKED_FROM_HOME } = require('./remote-boilerplate');
const { jobStatesHybrid } = require('./hybrid-work');

/**
 * Extraction utilities for enriching job data from descriptions.
 * Extracts salary, workplace type, and employment type from free text.
 */

// Money that is not the job's pay. The first figure in a posting used to be stored as its salary,
// whatever it was. Supply loop, 2026-10-31: Wisetack's "base salary ... is $100,000 plus deal
// issuance commission anticipated between $25,000 - $70,000" was stored as $25,000-$70,000 and
// refused against an $85,000 floor; Sentara's "Adoption, Fertility and Surrogacy Reimbursement up
// to $10,000" is the $10,000 "salary" on 3-29% of Sentara rows, a CFO's included; BT's "allowance
// of £5k per annum" went in as £5,000 a month. Same reading as boardPayIsOtherMoney in the backend.
// Verdict audit, 2026-11-20 11h: Ramp's "Fertility HRA (up to $10,000 per year)" and Lennar's "up to
// $30,000 in Adoption Assistance" were stored as $10,000 and $30,000 a year and refused against
// the candidates' salary floors. Same words as BENEFIT_NAMED in the backend.
// Verdict audit, 2026-12-06 02h: ARCO's "Scholarship for associates' children up to $28,000 per
// child" was stored as its Project Manager's "$28,000/yr" and refused against a $103,500 floor.
// Same word as NOT_THE_PAY in the backend.
const NOT_PAY = /\b(?:bonus(?:es)?|commissions?|sign(?:ing|[\s-]on)|stipend|allowance|tuition|reimburs\w*|relocation|referral|revenue|budget|funding|raised|valuation|quota|equity|401\(?k\)?|deposit|fees?|hra|hsa|fsa|lsa|fertility|adoption|surrogacy|family[\s-]forming|childcare|wellness|assistance|(?:life|disability|ad&d|accident)\s+insurance|insurance\s+coverage|scholarships?)\b/i;
// Money named for what it is just after the figure. Verdict audit, 2026-11-23 03h: HireBoost's Paid
// Media Manager ("campaigns ... averaging $30K–$50K/month in ad spend per client portfolio"; "Salary:
// $3,000–$3,500 USD/month") was stored as paying $30,000 - $50,000 a month and passed a $55,000
// floor. Same words as NOT_THE_PAY_AFTER in the backend.
const NOT_PAY_AFTER = /^[^.;•]{0,30}?\b(?:in|of)\s+(?:(?:ad|media|marketing|advertising|client|annual|monthly|total|paid)\s+)*(?:spend|budgets?|revenue|sales|funding|arr|pipeline|billings?|assets\s+under\s+management)\b/i;
const IS_PAY = /\b(?:salary|salaries|pay|compensation|wages?|earnings|ote|remuneration|hourly|base)\b/i;
// A figure given "towards" something is a contribution. FastApply supply loop, 2026-11-23 06h:
// Amoria Group's "Up to £500 per year towards your own personal development" was stored as a £500
// monthly salary on its Manchester "Recruitment Business Development Consultant". Same words as
// TOWARDS_AFTER in the backend.
const TOWARDS_AFTER = /^[^.;•$£€\d]{0,30}?\btowards?\b/i;
// The word right before a figure says what it is, even after the sentence named the pay: La Palette
// Rouge's "Competitive salary, bonus scheme, and company car or car allowance (up to £550 per month)"
// was stored as a £550 monthly salary (same run). Same reach as NEAR_BEFORE in the backend.
const NEAR_BEFORE = 30;
const STUDENT_DEBT = /\b(?:student\s+(?:debt|loans?)|debt)\b(?:\s+pay\s*down)?/gi;
// A benefit with the word "salary" in it, read like STUDENT_DEBT: an Australian "Salary packaging up
// to $15,900 tax free" is a capped tax benefit, not pay (verdict audit, 2026-12-06 02h).
const SALARY_BENEFIT = /\bsalary\s+(?:packaging|sacrific\w*)\b/gi;
const OTHER_MONEY_REACH = 200;
const SENTENCE_START = /(?:[.!?]\s+(?=[A-Z])|\n|•)/g;
const MONEY_FIGURE = /(?:[$£€]|[AC]\$)\s*\d[\d,]*(?:\.\d+)?\s*[kK]?/g;

/**
 * Whether a matched figure is other money. Only what stands between it and the money or sentence
 * before it counts, so "$120,000 - $150,000 + bonus" and "compensation, including sales
 * incentives, is $125,100" are pay, as is a pay word just after it ("... in total cash compensation").
 */
function isOtherMoney(text, match) {
  const at = text.slice(match.index).search(/[$£€\d]|[AC]\$/) + match.index;
  const head = text.slice(Math.max(0, at - OTHER_MONEY_REACH), at);
  let from = 0;
  for (const m of head.matchAll(SENTENCE_START)) from = m.index + m[0].length;
  for (const m of head.matchAll(MONEY_FIGURE)) from = Math.max(from, m.index + m[0].length);
  const raw = head.slice(from);
  const before = raw.replace(STUDENT_DEBT, ' ').replace(SALARY_BENEFIT, ' ');
  const tail = text.slice(match.index + match[0].length).split(/[.!?]\s|\n|•/, 1)[0].slice(0, 60);
  const near = before.slice(-NEAR_BEFORE);
  const namedNear = NOT_PAY.test(near) && !IS_PAY.test(near);
  if (IS_PAY.test(tail)) return false;
  if (!namedNear && IS_PAY.test(before)) return false;
  return before !== raw || namedNear || NOT_PAY.test(before) || NOT_PAY_AFTER.test(tail) || TOWARDS_AFTER.test(tail);
}

/**
 * Extract salary information from job description text.
 * Returns { min, max, currency, interval } or null.
 *
 * Handles:
 *  - Ranges: $120,000 - $180,000, £50k-£70k, 53,000 USD - 80,000 USD
 *  - Hourly: $22 - $28/hr, $18.50 - $24.00 per hour
 *  - Single values: Salary: $85,000, Base salary of $120,000
 *  - Oracle format: Minimum Salary: 53,000 USD Maximum Salary: 80,000 USD
 *  - K suffix: $75K - $95K
 */
function extractSalary(rawText) {
  if (!rawText) return null;
  // Greenhouse's pay block keeps its dash as an entity between spans:
  // "$110,000&mdash;$115,000 USD" after stripHtml. Read as no range, so the row had
  // no pay (2026-10-31: 7 of 9 applied rows with that block).
  const text = String(rawText)
    .replace(/&[mn]dash;/g, '-')
    .replace(/<\/?(?:li|p|br|div|ul|ol|h[1-6]|tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  const currencyMap = {
    '$': 'USD', '£': 'GBP', '€': 'EUR', 'A$': 'AUD', 'C$': 'CAD',
    'USD': 'USD', 'GBP': 'GBP', 'EUR': 'EUR', 'AUD': 'AUD', 'CAD': 'CAD',
    'CHF': 'CHF', 'SGD': 'SGD', 'HKD': 'HKD', 'NZD': 'NZD', 'INR': 'INR',
    'JPY': 'JPY', 'CNY': 'CNY', 'KRW': 'KRW', 'BRL': 'BRL', 'MXN': 'MXN',
    'ZAR': 'ZAR', 'PLN': 'PLN', 'SEK': 'SEK', 'NOK': 'NOK', 'DKK': 'DKK',
  };

  // Detect interval from surrounding context
  function detectInterval(text, matchStart, matchEnd) {
    const ctx = text.substring(Math.max(0, matchStart - 60), matchEnd + 80).toLowerCase();
    if (/per\s*hour|hourly|\/\s*h(?:ou)?r|an\s*hour/i.test(ctx)) return 'hourly';
    if (/per\s*month|monthly|\/\s*month|\/\s*mo\b/i.test(ctx)) return 'monthly';
    if (/per\s*week|weekly|\/\s*week/i.test(ctx)) return 'weekly';
    return 'yearly';
  }

  function parseNum(s) {
    return parseFloat(s.replace(/,/g, ''));
  }

  function applyK(val, raw) {
    if (/[kK]/.test(raw)) return val * 1000;
    return val;
  }

  // Minimum threshold per interval
  function isValidRange(min, max, interval) {
    if (min > max) return false;
    if (max > 50000000) return false;
    if (interval === 'hourly') return min >= 5 && max >= min;
    if (interval === 'monthly') return min >= 500 && max >= min;
    if (interval === 'weekly') return min >= 100 && max >= min;
    return min >= 10000 && max >= min; // yearly
  }

  // The first match that is pay, passing over money that is something else (isOtherMoney).
  // A bare "$" followed by the dollar it is: "a monthly pay of $670.00 AUD" (Elite Personal
  // Assistance, Zoho) was stored USD (supply loop 2026-11-23 12h). Symbol patterns only.
  const DOLLAR_CODE = /^\s*([kK])?\s*(AUD|CAD|NZD|SGD|HKD|MXN|USD)\b/;
  function dollarCurrency(symbol, m) {
    if (symbol !== '$') return null;
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 12);
    const code = after.match(DOLLAR_CODE) || m[0].match(/\b(AUD|CAD|NZD|SGD|HKD|MXN)\b/);
    return code ? code[2] || code[1] : null;
  }

  function firstPay(re) {
    for (const m of text.matchAll(new RegExp(re.source, `${re.flags}g`))) {
      if (!isOtherMoney(text, m)) return m;
    }
    return null;
  }

  // ── Pattern 1: Oracle Cloud format "Minimum Salary: 53,000 USD Maximum Salary: 80,000 USD" ──
  const oracleMatch = text.match(
    /[Mm]inim(?:um)?\s*[Ss]alary\s*[:=]?\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?)\s*(USD|GBP|EUR|[A-Z]{3})?\s*(?:[-–—]|[Mm]axim(?:um)?\s*[Ss]alary\s*[:=]?\s*)(\d{1,3}(?:,\d{3})*(?:\.\d+)?)\s*(USD|GBP|EUR|[A-Z]{3})?/
  );
  if (oracleMatch) {
    const min = parseNum(oracleMatch[1]);
    const max = parseNum(oracleMatch[3]);
    const currency = currencyMap[oracleMatch[2] || oracleMatch[4]] || 'USD';
    if (isValidRange(min, max, 'yearly')) {
      return { min: String(min), max: String(max), currency, interval: 'yearly' };
    }
  }

  // ── Pattern 2: Currency symbol ranges $120,000 - $180,000 ──
  const symbolRangeMatch = firstPay(
    /([$£€]|[AC]\$)\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?)\s*([kK])?\s*(?:USD|CAD|AUD|GBP|EUR)?\s*(?:[-–—]|to)\s*(?:[$£€]|[AC]\$)?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?)\s*([kK])?/
  );
  if (symbolRangeMatch) {
    const currency = dollarCurrency(symbolRangeMatch[1], symbolRangeMatch) || currencyMap[symbolRangeMatch[1]] || 'USD';
    let min = parseNum(symbolRangeMatch[2]);
    let max = parseNum(symbolRangeMatch[4]);
    if (symbolRangeMatch[3]) min *= 1000;
    if (symbolRangeMatch[5] || symbolRangeMatch[3]) max *= 1000; // If min has K, max likely does too
    const interval = detectInterval(text, symbolRangeMatch.index, symbolRangeMatch.index + symbolRangeMatch[0].length);
    if (isValidRange(min, max, interval)) {
      return { min: String(min), max: String(max), currency, interval };
    }
  }

  // ── Pattern 3: Code-prefixed ranges 120,000 USD - 180,000 USD ──
  const codeRangeMatch = firstPay(
    /(\d{1,3}(?:,\d{3})*(?:\.\d+)?)\s*([kK])?\s*(USD|GBP|EUR|AUD|CAD|CHF|SGD|INR|JPY|CNY|BRL|MXN|ZAR)\s*(?:[-–—]|to)\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?)\s*([kK])?\s*(?:USD|GBP|EUR|AUD|CAD|CHF|SGD|INR|JPY|CNY|BRL|MXN|ZAR)?/
  );
  if (codeRangeMatch) {
    const currency = currencyMap[codeRangeMatch[3]] || codeRangeMatch[3];
    let min = parseNum(codeRangeMatch[1]);
    let max = parseNum(codeRangeMatch[4]);
    if (codeRangeMatch[2]) min *= 1000;
    if (codeRangeMatch[5] || codeRangeMatch[2]) max *= 1000;
    const interval = detectInterval(text, codeRangeMatch.index, codeRangeMatch.index + codeRangeMatch[0].length);
    if (isValidRange(min, max, interval)) {
      return { min: String(min), max: String(max), currency, interval };
    }
  }

  // ── Pattern 4: Single salary with context "$85,000" or "salary of $120,000" ──
  const singleMatch = firstPay(
    /(?:salary|compensation|pay|base|total\s*comp|starting\s*at|up\s*to|earning)\s*(?:range\s*)?(?:of\s*|is\s*|:\s*|=\s*)?([$£€]|[AC]\$)\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?)\s*([kK])?/i
  );
  if (singleMatch) {
    const currency = dollarCurrency(singleMatch[1], singleMatch) || currencyMap[singleMatch[1]] || 'USD';
    let val = parseNum(singleMatch[2]);
    if (singleMatch[3]) val *= 1000;
    const interval = detectInterval(text, singleMatch.index, singleMatch.index + singleMatch[0].length);
    if (isValidRange(val, val, interval)) {
      return { min: String(val), max: String(val), currency, interval };
    }
  }

  // ── Pattern 5: Single amount with currency code "53,000 USD" near salary context ──
  const singleCodeMatch = firstPay(
    /(?:salary|compensation|pay|base|earn)\s*(?:range\s*)?(?:of\s*|is\s*|:\s*|=\s*)?(\d{1,3}(?:,\d{3})*(?:\.\d+)?)\s*([kK])?\s*(USD|GBP|EUR|AUD|CAD|CHF|SGD|INR)/i
  );
  if (singleCodeMatch) {
    const currency = currencyMap[singleCodeMatch[3]] || singleCodeMatch[3];
    let val = parseNum(singleCodeMatch[1]);
    if (singleCodeMatch[2]) val *= 1000;
    if (isValidRange(val, val, 'yearly')) {
      return { min: String(val), max: String(val), currency, interval: 'yearly' };
    }
  }

  // ── Pattern 6: Pay range label "Pay Range: $22 - $28" ──
  const payRangeMatch = firstPay(
    /(?:pay\s*range|hourly\s*rate|rate)\s*[:=]?\s*([$£€])\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?)\s*[-–—to]+\s*(?:[$£€])?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?)/i
  );
  if (payRangeMatch) {
    const currency = currencyMap[payRangeMatch[1]] || 'USD';
    const min = parseNum(payRangeMatch[2]);
    const max = parseNum(payRangeMatch[3]);
    const interval = detectInterval(text, payRangeMatch.index, payRangeMatch.index + payRangeMatch[0].length);
    if (isValidRange(min, max, interval)) {
      return { min: String(min), max: String(max), currency, interval };
    }
  }

  return null;
}

/**
 * Detect workplace type from job fields.
 */
// A location that is ONLY a global token -- "Global", "Worldwide", "Anywhere", "Remote - Global
// Anywhere" -- is the employer's own structured statement that the role has no place attached.
// Anchored to the whole string on purpose, because "global" is common inside real place and
// office names: "Bonifacio Global City, , Philippines" (a district of Manila), "NYC Global HQ",
// "Berlin | Global Team" must NOT be read as worldwide, and a substring test reads all three
// as global. Verified against the live corpus: this matches 972 jobs and excludes every one of
// those.
const LOCATION_IS_GLOBAL = /^\s*(remote\s*[-–—:]?\s*)?(global|worldwide|anywhere)(\s+(anywhere|global|remote))?\s*$/i;

// Non-English work-model wording. The English rules below read "remote" and "hybrid" and nothing
// else, so a German, Italian, French, Spanish or Dutch posting stayed untagged -- or, worse, a
// German "Remote-Arbeit und Präsenztage" (remote work AND office days) read as fully remote.
// Measured on "scrum master / agile coach" in Germany + Italy, 2026-09-28: 48 postings, every one
// hybrid or on-site by its own text ("flexible Arbeitszeiten im Homeoffice und Büro", "smart
// working – hybrid"), 5 untagged and 1 tagged on-site against its text.
//
// Fully remote, in so many words, in the other languages. Checked first: these are unambiguous.
// English "100% remote" is left to the English rules below, which also see "not able to offer a
// permanent 100% remote option" next to "hybrid arrangement" and correctly call it hybrid.
const FULL_REMOTE_INTL = new RegExp([
  '100\\s?%\\s?(?:homeoffice|home-office|mobil|télétravail|teletravail|teletrabajo|remoto|da remoto|thuiswerk)',
  '(?:vollständig|vollstaendig|komplett|ausschließlich|ausschliesslich|voll)\\s+(?:remote|im homeoffice|aus dem homeoffice)',
  '(?:completamente|totalmente|interamente)\\s+(?:da\\s+)?remoto',
  'remoto\\s+al\\s+100',
  'full\\s+télétravail|télétravail\\s+(?:complet|total|à\\s*100)',
  'teletrabajo\\s+(?:completo|total|100)',
  'volledig\\s+(?:remote|thuis)',
].join('|'), 'i');
// Explicitly hybrid: the word in any of these languages, office days named alongside home
// working, or remote days counted per week. The German and Dutch inflected forms count only next to
// a work word: "hybride Hotellerie" and "einem hybriden System" are about hotels and software. English wording is deliberately absent beyond the
// word "hybrid" itself -- measured on a 29k live sample, "home office" is as often a US company's
// headquarters ("our home office in Louisville"), a stipend or an insurance product, and "3 days
// per week" as often a shift pattern, as a work model. \b on both ends of "hybrid": Word-exported
// HTML carries "hybridMultilevel" in its list markup.
// The English word itself is read by hybrid-work.js (jobStatesHybrid): only as a work arrangement,
// never "hybrid crypto schemes" or "hybrid cloud".
const HYBRID_INTL = new RegExp([
  '\\bhybride[nrs]?\\s+(?:arbeit\\w*|modell\\w*|werken|work\\w*|model|arbeitsmodell|arbeitsweise)', '\\bwerkplek:?\\s*hybride\\b', '\\bibrid[oa]\\b', '\\bh[ií]brid[oa]\\b', '\\bsmart[\\s-]?working\\b',
  '\\blavoro agile\\b', '\\bdeels thuis\\b', // A few office days a quarter or a year is a remote job with meetups, not hybrid.
  'pr(?:ä|ae)senz(?:tag|zeit)(?:e|en)?\\b(?!\\s+(?:pro|im|per|je)\\s+(?:quartal|jahr|halbjahr))',
  '\\b(?:homeoffice|home-office|mobil(?:es|em)? arbeiten)\\b.{0,60}\\b(?:büro|buero|vor ort|standort)',
  '\\b(?:büro|buero|vor ort)\\b.{0,60}\\b(?:homeoffice|home-office|mobil(?:es|em)? arbeiten)\\b',
  '\\b[1-4]\\s*(?:tag|tage|giorn[oi]|jours?|d[ií]as?)\\s*(?:\\/|pro|in der|a|alla|par|por|a la)\\s*(?:woche|settimana|semaine|semana)\\b',
].join('|'), 'i');
// Home working offered without saying how much of it. Read as hybrid only when nothing else in the
// text says remote -- "Homeoffice" in a fully remote German posting must not demote it. The German
// one-word spelling only: the English "home office" is usually a headquarters (see above).
const HOME_WORK_INTL = /\bhomeoffice\b|\bhome-office\b(?=.{0,30}\b(?:möglich|tage?|anteil|regelung|option)\b)|\bmobil(?:es|em)?\s+arbeiten\b|\btélétravail\b|\bteletravail\b|\bteletrabajo\b|\bthuiswerk(?:en)?\b|\blavoro da remoto\b/i;

// A weekday, spelled out or short, or "F" as in "M-Th on site, F - WFH".
const WEEK_DAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri)(?:day)?|f';
// Named days in the office: part of the week, so hybrid whatever else the text says. Applied
// 2026-10-30 for candidates who work remotely only, each tagged remote on the word WFH: Ketryx's
// "Monday, Tuesday, Thursday, Friday in office, Wednesday WFH option" and Performix's "M-Th on
// site, F - WFH". Not Monday to Friday: that is the whole week.
const OFFICE_DAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri)(?:day)?\\.?';
const OFFICE_DAYS = new RegExp(
  `\\b(?:${OFFICE_DAY}(?:\\s*(?:,\\s*and|,|/|&|and)\\s*${OFFICE_DAY}){1,3}` +
  `|(?!mon(?:day)?\\.?\\s*(?:-|–|—|to|through|thru)\\s*fri)${OFFICE_DAY}\\s*(?:-|–|—|to|through|thru)\\s*${OFFICE_DAY}` +
  `|m\\s*\\\\?[-–—]\\s*th)\\s*[:(]?\\s*(?:(?:are|is)\\s+)?(?:in[\\s-]?(?:the\\s+|our\\s+)?office|on[\\s-]?site|in[\\s-]?person)\\b`, 'i');

// Home or remote work on named days of the week: the rest of the week is in the office, so the
// job is hybrid, never remote. Each of these was stored remote on the words "work from home" or
// "work remotely", so it sat in remote-only searches and out of hybrid and on-site ones (supply
// loop 2026-11-21 18h: 14 of 5,995 sampled US remote rows): CoStar's "in office Monday through
// Thursday and work from home on Friday", "onsite in the Brooklyn office Monday - Thursday and
// work remotely on Fridays", "In-office Monday through Thursday and work from home on Fridays",
// "in the office Monday through Wednesday and may work remotely the rest of the week", "Work from
// home Fridays". Not a half day ("½ day work from home Fridays" is a perk of an office job, read
// as nothing here), and not "Monday through Friday", the whole week.
const WEEK_DAYS = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri)(?:days?)?';
const PART_WEEK_REMOTE = new RegExp([
  `(?<!(?:½|half|1/2)[\\s-]?days?\\s)\\b(?:work(?:ing|s)?\\s+(?:from\\s+home|remotely|remote)|wfh|remote(?:ly)?)\\s+(?:on\\s+)?(?:the\\s+)?${WEEK_DAYS}\\b`,
  `\\bwork(?:ing)?\\s+remotely\\s+(?:for\\s+)?the\\s+rest\\s+of\\s+the\\s+week\\b`,
  `\\bwith\\s+${WEEK_DAYS}\\s+(?:remote|wfh|from\\s+home)\\b`,
  `\\b(?:in[\\s-]?(?:the\\s+|our\\s+)?office|on[\\s-]?site|in[\\s-]?person)\\s+(?:on\\s+)?(?!mon(?:day)?\\.?\\s*(?:-|–|—|to|through|thru)\\s*fri)${OFFICE_DAY}\\s*(?:-|–|—|to|through|thru)\\s*${OFFICE_DAY}(?=[^.]{0,80}\\b(?:remote(?:ly)?|from\\s+home|wfh)\\b)`,
].join('|'), 'i');
// Home or remote work on a condition ("whenever it suits", "if the work activity allows"): read by
// the remote statement below as no work model. Exported for scripts/retag-part-week-remote.js.
//
// Not a condition on where the employee lives: that is how a remote job names its area. "Candidates
// may work remotely, provided they reside in a state where Verano currently has business
// operations", "available to work remotely as long as you live in one of these states: AR, AZ, FL",
// "open to this person working remote as long as consistency with UK timezone" (retag of
// 2026-11-22: 21 of the 91 rows put back by hand).
const RESIDENCE_CONDITION =
  '(?=[^.;!?]{0,60}?\\b(?:live|lives|living|reside|resides|residing|residents?|located|based(?!\\s+on\\b)|time\\s*-?\\s*zones?)\\b)';
const ON_CONDITION = '\\s*,?\\s*(?:if|when(?:ever)?|where(?:ver)?|depending|subject\\s+to|as\\s+long\\s+as|provided)\\b';
const CONDITIONAL_HOME_WORK = new RegExp(`\\bwork(?:ing|s)?\\s+(?:from\\s+home|remotely|remote)${ON_CONDITION}(?!${RESIDENCE_CONDITION})`, 'i');

// Remote as the way THIS job is worked, read from a description. The bare word is no evidence:
// rows the ATS gives no work model for are tagged here, and a remote-only candidate's search is
// is_remote and nothing else, while the match verdict refuses only a mode the posting STATES, so
// a wrong tag is an application. pref-match audit, 2026-10-30, all applied for remote-only users:
// a Sentara hospital coordinator ("For positions that are available as remote work, Sentara
// employs associates in..."), ManTech's "remote sensing techniques", desktop support with "remote
// tech support", "remote job sites" (a field geologist), "building Remote Teams", "opportunity to
// do remote work as needed".
//
// Singular on purpose: "a remote position" is this one, "for fully remote positions, compensation
// will..." is an employer's boilerplate about others. A benefit line ("remote work options",
// "Remote Work Opportunities") is not read as a work model either; such a row stays untagged.
const REMOTE_STATEMENT = new RegExp([
  // fully remote / 100% remote, unless what follows shows it is about other jobs.
  '\\b(?:fully|100\\s?%|completely|entirely|permanently|exclusively|totally)[\\s-]+remote(?:ly)?\\b(?!\\s+(?:positions|roles|jobs|employees|workers|staff|status)\\b)',
  // "Candidates residing in the following states will be considered for remote employment" (Oracle).
  '\\bremote\\s+(?:working\\s+)?(?:position|role|job|opportunity|assignment|contract|employee|worker|based|employment)\\b(?!\\s+sites?\\b)',
  '\\bremote[\\s-](?:first|only)\\b',
  // Not the people: "overseeing ... all remote employees reporting to that office" (Vega, an
  // office manager in Newport Beach, CA, applied for a candidate in Indiana, 2026-11-02).
  '\\ball[\\s-]remote\\b(?!\\s+(?:employees?|workers?|staff|teams?|team\\s+members?|associates?|colleagues|locations?|sites?|offices?))',
  '#li-remote\\b', '\\bwork\\s+from\\s+anywhere\\b',
  // WFH on its own, not one day of the week ("Wednesday WFH option", "F - WFH").
  `(?<!(?:${WEEK_DAY})\\s*(?:[-–—:]\\s*)?)\\bwfh\\b(?!\\s+(?:option|day|days|flex\\w*|policy|allowance|stipend))`,
  // Nor a condition: "You can work from home, if the work activity allows" (OMV), "our flexible work
  // policy so you can work from home whenever it suits" (Emirates NBD, on every posting), "Able to
  // work remotely if required": a flexibility perk of an office job (supply loop 2026-11-21 18h:
  // 14 of 15,908 sampled remote rows, Dubai bank roles out of Dubai on-site searches).
  // "work remotely", "can work fully remote", "working from home". Not "work with remote teams",
  // a stipend for it, or a few days of it ("work remotely up to 2 days a week").
  // Nor a perk: "the option to work from home" (Frequentis, an office job in Vienna, 2026-10-31).
  `(?<!\\b(?:option|ability|possibility|opportunity|chance|flexibility)\\s+to\\s)\\bwork(?:ing|s)?\\s+(?:(?:fully|entirely|completely|primarily|mostly|100\\s?%)\\s+)?(?:remotely|remote(?!\\s+(?:teams?|sites?|locations?|areas?|staff|colleagues|stakeholders|clients|customers|employees|workers))|from\\s+home(?!\\s+(?:stipend|reimbursement|allowance|equipment|budget|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri)(?:days?)?\\b)))\\b(?!\\s+(?:\\d|up\\s+to|one|two|three|four|once|twice|on\\s+occasion|occasionally|as\\s+needed|part[\\s-]|some|\\w+\\s+days?\\b))(?!${ON_CONDITION}(?!${RESIDENCE_CONDITION}))`,
  // "Location: Remote", "Location : India, Remote", "Work Arrangement: Fully remote", "Position Type: Full-Time, Remote".
  '\\b(?:location|workplace|arrangement|set-?up|working\\s+conditions|work\\s+(?:mode|model|style|type|schedule)|position\\s+type|job\\s+type)\\s*(?:\\([^)]*\\))?\\s*[:;\\-–—]?\\s*(?:[\\w .,/&\\-]{0,30}[,:/|\\-–—]\\s*)?remote\\b(?!\\s+(?:sites?|locations?|areas?))',
  // Workday's field: "Remote Type - Remote"; "Remote Type: On-site" reads as on-site below.
  '\\bremote\\s+type\\s*[:\\-–—]?\\s*(?:fully\\s+)?remote\\b',
  '\\bis\\s+an?\\s+remote\\b', '\\bremote\\s+worldwide\\b', '\\blocation\\s*:?\\s*virtual\\b', '\\bhourly,\\s*remote\\b',
  '\\bremote\\s*[-–—]\\s*[a-z]+\\s+based\\b',
  // German postings borrow the word: "Remote-Arbeit innerhalb Deutschlands".
  '\\bremote[\\s-]arbeit(?:en)?\\b',
  // "REMOTE - US Residents Only", "Remote (US)", "Sales Manager – Remote".
  '\\bremote\\s*[(\\-–—:|]\\s*(?:us|u\\.s\\.|usa|united\\s+states|uk|united\\s+kingdom|canada|india|europe|emea|apac|latam|latin\\s+america|north\\s+america|anywhere|global|worldwide|nationwide)\\b',
  '\\bremote\\s*\\(\\s*[a-z]', '\\(\\s*remote\\s*\\)', '[–—]\\s*remote\\b(?!\\s+(?:sensing|monitoring|access|support))',
  '\\bremote\\s+work\\s*:', '\\bcomfort\\s+of\\s+your\\s+(?:own\\s+)?home\\b',
  // "This role will be remote", "may be filled remotely". Not "may be eligible for remote work up
  // to 2 days per week" (City of New York, an office job, 2026-11-02) or "...in select geographic
  // locations, subject to approval" (PNC): a chance of it is not how the job is worked.
  '\\b(?:position|role|job)\\s+(?!(?:may|might|could)\\s+be\\s+eligible\\b)(?:is|can\\s+be|will\\s+be|may\\s+be|could\\s+be|would\\s+be)\\s+(?:\\w+\\s+){0,2}?(?:remote|(?:performed|done|filled|based|worked)\\s+remotely)\\b',
].join('|'), 'i');

function statesRemote(title, description) {
  const text = withoutRemoteBoilerplate(String(description || '').replace(/\s+/g, ' '));
  if (!text || NOT_REMOTE_EN.test(text) || NOT_WORKED_FROM_HOME.test(text) || REMOTE_FIELD_NO.test(text) || OFFICE_DAYS.test(text) || PART_WEEK_REMOTE.test(text)) return false;
  if (REMOTE_STATEMENT.test(text)) return true;
  // "Ajaia is hiring a remote Product Manager": the word against the job's own title.
  const name = String(title || '').trim().toLowerCase();
  return name.length > 3 && text.toLowerCase().includes(`remote ${name}`);
}

// The posting says THIS job is hybrid: "This is a hybrid role", "the position will be hybrid", its
// own "#LI-Hybrid" tag, a field of its own ("Location: Hybrid", "Location Designation: Hybrid - 3
// days per quarter"). Not the employer's policy for hybrid roles ("If this role is Hybrid, ..."),
// which remote-boilerplate.js cuts before this is read, nor an offer of either ("Location: Hybrid
// or remote").
const THIS_JOB_HYBRID = new RegExp([
  '(?<!\\b(?:if|unless|whether|when|where)\\s+)\\b(?:this|the)\\s+(?:is\\s+an?\\s+hybrid|(?:role|position|job|opportunity)\\s+(?:is|will\\s+be)\\s+(?:an?\\s+)?hybrid)\\b',
  '#li-hybrid\\b',
  '\\b(?:location(?:\\s+designation)?|work(?:place)?\\s*(?:type|model|mode|arrangement|location))\\s*:\\s*hybrid\\b(?!\\s*(?:or|/|,)\\s*(?:fully\\s+)?remote)',
].join('|'), 'i');

/**
 * Whether a job whose LOCATION says remote stays remote although its description names hybrid work.
 * The location is the ATS's field for this job; the hybrid words in a body are mostly an offer of
 * either ("Hybrid or remote working setup across the Netherlands", "Fully Remote / Hybrid (2 days in
 * the office)", "Superhuman offers a dynamic hybrid model, and candidates in this role can be based
 * remotely") or a company perk ("Hybrid working (blend of home and office working)"). Those were
 * stored hybrid, out of remote-only searches (retag of 2026-11-22: 38 of the 91 rows put back by
 * hand). Hybrid still wins where the location or title names it, where the body sets office days
 * ("Tuesday through Thursday, with the option to work remotely on Mondays and Fridays"), or where it
 * says this job is hybrid.
 */
function remoteLocationOutranksHybrid(title, location, body) {
  const loc = String(location || '');
  if (!REMOTE_IN_HEAD.test(loc) || /\bhybrid\b/i.test(loc)) return false;
  if (HYBRID_INTL.test(`${title || ''} ${loc}`.toLowerCase()) || jobStatesHybrid(title, loc, '')) return false;
  const text = String(body || '').replace(/\s+/g, ' ');
  return !OFFICE_DAYS.test(text) && !PART_WEEK_REMOTE.test(text) && !THIS_JOB_HYBRID.test(text);
}

function extractWorkplaceType(title, location, description) {
  // Checked BEFORE the combined blob below, which is the bug this guards.
  //
  // That blob joins title + location + description and tests /\bhybrid\b/ across all of it, so a
  // single word in a long body overrode the location entirely. Measured on greenhouse/platacard
  // "Risk Data Governance Lead", location "Worldwide", whose 11,117-character description says
  // "Git-based, wiki, or hybrid" -- about DOCUMENTATION TOOLING. That set workplace_type
  // 'hybrid', and classifyRemote() short-circuits on that before it ever looks at the location,
  // so is_remote became false and remote_worldwide with it, dropping a confirmed
  // work-from-anywhere job off the global-remote board. 201 live jobs whose location is purely a
  // global token were stored Onsite or Hybrid this way.
  //
  // The location's own wording can still say hybrid/on-site ("USA and Global (Hybrid)"), which
  // fails the anchored match above and falls through to the normal rules.
  if (LOCATION_IS_GLOBAL.test(location || '')) return 'remote';

  // Policy sentences for every mode ("If this position is listed as onsite, ...") name none for
  // this job (remote-boilerplate.js), so no reader here sees them.
  const body = withoutRemoteBoilerplate(String(description || ''));
  const fields = [title, location, body].filter(Boolean).join(' ').toLowerCase();
  const hybrid = HYBRID_INTL.test(fields) || jobStatesHybrid(title, location, body);

  // Unless hybrid is named too: "hasta 20 días al año de trabajo 100% remoto" is a perk on a hybrid
  // job, and "ob voll remote oder in einem unserer Büros" offers a choice.
  if (FULL_REMOTE_INTL.test(fields) && !hybrid) return 'remote';
  // Remote only when the job is said to be worked that way, not on the word: see statesRemote.
  // Not against the posting's own on-site statement (onsiteStated): a description's remote words
  // there are the company's ("we are a remote-first company") or the work's ("support colleagues
  // working remotely"), and a title that says on-site outranks a location field named "Remote".
  const head = `${title || ''} ${location || ''}`;
  const onsite = onsiteStated(title, location, body);
  if ((REMOTE_IN_HEAD.test(head) && !onsite.head) || (!REMOTE_IN_HEAD.test(head) && !onsite.any && statesRemote(title, description))) {
    if (hybrid && !remoteLocationOutranksHybrid(title, location, body)) return 'hybrid';
    return 'remote';
  }
  // "This is an on-site position 4 days/week", "an in-person role ... with flexibility for some
  // remote work": on site with home days, so hybrid.
  if (onsite.any && !hybrid && !OFFICE_DAYS.test(fields) && !PART_WEEK_REMOTE.test(fields)) {
    return ONSITE_THEN_HOME.test(String(body || '').replace(/\s+/g, ' ')) ? 'hybrid' : 'onsite';
  }
  if (/\bflex\s*office\b|\bpartially remote\b/.test(fields) || hybrid || OFFICE_DAYS.test(fields) || PART_WEEK_REMOTE.test(fields)) return 'hybrid';
  if (HOME_WORK_INTL.test(fields)) return 'hybrid';
  if (/\bon-site\b|\bonsite\b|\bin-office\b|\bin office\b|\bon site\b/.test(fields)) return 'onsite';

  return null;
}

// A description saying fully remote in so many words. The crawl-time rule above calls a job remote
// on the bare word anywhere in its text, which on a 20k live sample of late-fetched descriptions was
// wrong about half the time: "not conducive of telecommuting or remote work", "remote access",
// "ocean remote sensing", "the remote and calming areas of Sandbridge", a nurse role whose
// employer notes that SOME positions are remote.
const STRONG_REMOTE_EN = new RegExp([
  '\\b(?:is|be|are|operating in an?)\\s+(?:100%|fully|completely|entirely|permanently)\\s+remote\\b',
  '\\b(?:fully|100%|completely|entirely|permanently)\\s+remote\\s+(?:position|role|job|opportunity|capacity|company|team)\\b',
  '\\b(?:is|as)\\s+(?:(?!not\\b)\\w+\\s+)?an?\\s+(?:(?!not\\b)\\w+\\s+)?remote\\s+(?:position|role|job|opportunity)\\b',
  '\\bremote[\\s-](?:first|only)\\b', '\\bwork\\s+from\\s+anywhere\\b', '#li-remote\\b',
].join('|'), 'i');
// ...and the ways postings say the opposite with the same words: "this is not a remote position"
// (Kimley-Horn, on every posting), "fully remote work is not available", "does not apply to fully
// remote roles", "exceptions will be granted for those in fully remote status".
const NOT_REMOTE_EN = /\bnot\s+(?:an?\s+)?(?:\w+\s+)?remote\b|\bnot\s+suitable\s+for\s+(?:fully\s+)?remote\b|\bwork\s+remotely\s*:?\s*no\b|\botherwise\s+indicated\s+as\s+(?:fully\s+)?remote\b|\bto\s+fully\s+remote\b|\boccasional\s+(?:wfh|remote|work\s+from\s+home)\b|\bnon[\s-]remote\b|\bno\s+remote\b|\bremote(?:\s+work)?\s+is\s+not\b|\bdoes\s+not\s+apply\s+to\s+(?:fully\s+)?remote\b|\bexceptions?\b.{0,80}\bremote\b/i;
// An ATS field answered no: Celestica's SuccessFactors postings carry "Remote Position: No" on
// every on-site role, and "Remote Position" alone read as remote (556 of its 645 remote-tagged rows,
// a production operator in Johor Bahru among them, supply loop 2026-11-11). "Remote: No",
// "Remote Work: No", "Remote Eligible? No" are the same field.
const REMOTE_FIELD_NO = /\bremote(?:\s+(?:position|role|job|work(?:ing)?|eligible|eligibility|option|status|opportunity))?\s*\??\s*:\s*no\b|\bremote\s+(?:position|role|job|work(?:ing)?|eligible|eligibility|option|status|opportunity)\s*\??\s*[-–—]\s*no\b/i;
// Remote as part of a thing, not a work model: "Senior Program Manager - Remote Sensing".
// Nor its negation: "MSP Tier 2 IT Support Technician -Not Remote" (CareerPlug), "Human Resources
// Generalist - Sausalito, CA (Not Remote)" (Breezy) were stored remote on the word (supply loop
// 2026-11-23 12h).
const REMOTE_IN_HEAD = /(?<!\bnot\s+|\bnon[\s-]?)\bremote\b(?!\s+(?:sensing|monitoring|access|patient|pilot|resolution|operations?\s+cent(?:er|re)))|\btelecommute\b|\bwork from home\b/i;

/**
 * The posting says THIS job is worked on site, in its title or in so many words. Supply loop
 * 2026-11-23 12h: office jobs stored remote sat in remote-only searches, where the verdict refused
 * them, and out of on-site searches for their own city. 77 of 3,605 remote rows served to 26
 * remote-only automations said on-site; among them Digital Eclipse "Location: On-Site - Emeryville,
 * CA" (its text: "colleagues working remotely across the United States"), NFI Vermont "This is an
 * onsite position" ("work remotely with colleagues"), Truepill's "This is an onsite role in El Paso,
 * TX" under "We are a remote-first company", Optum's "Senior Manager ... - MN On site", Kimley-Horn,
 * an Indeed-style "Work Remotely • No" field, and titles "(Onsite - Night Shift)", "(Onsite: Deer
 * Park, IL)", "Onsite Desktop Support Engineer - Plymouth" (location "Remote, ENG, GB").
 * Not an offer of both ("Remote/Onsite IT Support Specialist", "Both Onsite & Remotely", "Remote
 * (Eastern Time Zone preferred), or office-based in Hopewell, NJ"), nor a policy for other roles
 * ("some pharmacy operations roles require onsite clinic presence", "For office-based employees").
 * Returns { head, any }: head when the title or location says it.
 */
const ONSITE_WORD = '(?:on[\\s-]?site|in[\\s-]person|in[\\s-]office|office[\\s-]based)';
const ONSITE_IN_TITLE = new RegExp(
  `(?:^|[(\\[|,:–—-]\\s*)${ONSITE_WORD}(?=\\s*(?:$|[)\\]|,:–—-]|\\s(?:desktop|support|technician|engineer|role|position|only)\\b))|\\b${ONSITE_WORD}\\s*(?:$|[)\\]])|\\bnot\\s+remote\\b|\\bnon[\\s-]?remote\\b`, 'i');
const ONSITE_STATEMENT = new RegExp([
  `\\bthis\\s+(?:is|will\\s+be)\\s+an?\\s+(?:fully\\s+|100\\s?%\\s+)?${ONSITE_WORD}\\s+(?:position|role|job|opportunity)\\b`,
  `\\b(?:this|the)\\s+(?:position|role|job)\\s+is\\s+(?:an?\\s+)?(?:fully\\s+|100\\s?%\\s+)?${ONSITE_WORD}\\b(?!\\s*(?:,\\s*)?(?:or|and|\\/)\\s)`,
  `\\blocation\\s*:\\s*${ONSITE_WORD}\\b(?!\\s*(?:or|\\/|,)\\s*(?:fully\\s+)?remote)`,
  '\\bwork\\s+remotely\\s*[•·:\\-–—]\\s*no\\b',
].join('|'), 'i');
// "Job Location: Onsite at Juno Beach, FL is preferred, Remote candidates will be considered".
const BOTH_MODES = /\bremote\s+(?:candidates|applicants)\s+(?:will\s+(?:also\s+)?be\s+|are\s+(?:also\s+)?)?(?:considered|welcome)\b|\bremote\s*(?:\/|&|\$|and|or)\s*on[\s-]?site\b|\bon[\s-]?site\s*(?:\/|&|\$|and|or)\s*remote(?:ly)?\b|\bremote\b[^.;]{0,60}\bor\s+(?:office[\s-]based|on[\s-]?site|in[\s-]person)\b/i;

// Not "fully office based, with no work from home option".
const ONSITE_THEN_HOME = new RegExp(`${ONSITE_WORD}\\b[^.;!?]{0,80}?(?<!\\bno\\s+(?:work\\s+)?|\\bnot\\s+(?:work\\s+)?)(?:\\bremote(?:ly)?\\b|\\b(?:work\\s+)?from\\s+home\\b|\\bwfh\\b|\\b[1-4]\\s*days?\\s*(?:\\/|a|per|each)\\s*week\\b)`, 'i');

// The posting also says THIS job is remote: the employer contradicts itself (Lumen's "This is an
// onsite position at Lumen's Zuni St lab" over "#LI-Remote", Danaher's "(Onsite: Deer Park, IL)"
// over "This position is a remote role") or offers remote on a condition ("This is a Remote
// position Only if you currently reside in the state of Texas... Otherwise, this is an Onsite
// position"). The stored reading stays (owner, 2026-11-05: an employer's own contradiction is left).
const JOB_REMOTE = /\b(?:this|the)\s+(?:is|will\s+be)\s+an?\s+(?:fully\s+|100\s?%\s+)?remote\s+(?:position|role|job|opportunity)\b|\b(?:this|the)\s+(?:position|role|job)\s+is\s+(?:an?\s+)?(?:fully\s+|100\s?%\s+)?remote\b|#li-remote\b/i;

function onsiteStated(title, location, body) {
  const t = String(title || '');
  const text = String(body || '').replace(/\s+/g, ' ');
  if (BOTH_MODES.test(`${t} ${location || ''}`) || JOB_REMOTE.test(text)) return { head: false, any: false };
  const head = ONSITE_IN_TITLE.test(t) || /\bnot\s+remote\b|\bnon[\s-]?remote\b/i.test(String(location || ''));
  return { head, any: head || (ONSITE_STATEMENT.test(text) && !BOTH_MODES.test(text)) };
}

/**
 * extractWorkplaceType for a description fetched after the crawl, which is written onto a job the
 * crawl left untagged and so puts it in or out of remote searches on the text alone. Hybrid and
 * on-site read as the crawl reads them; remote needs the title or location to say so, or the text
 * to say it unambiguously. Anything weaker leaves the job untagged, as it was.
 */
function extractWorkplaceTypeFromDescription(title, location, description) {
  const wt = extractWorkplaceType(title, location, description);
  if (wt !== 'remote') return wt;
  const head = `${title || ''} ${location || ''}`;
  if (REMOTE_IN_HEAD.test(head) || LOCATION_IS_GLOBAL.test(location || '')) return 'remote';
  const text = String(description || '');
  if (NOT_REMOTE_EN.test(text) || NOT_WORKED_FROM_HOME.test(text) || REMOTE_FIELD_NO.test(text)) return null;
  if (FULL_REMOTE_INTL.test(text) || STRONG_REMOTE_EN.test(text)) return 'remote';
  return null;
}

/**
 * "Contract" as the way the job is held, not the word in a duty: Century Communities' Greenhouse
 * "Sales Consultant" (a salaried role with a closing bonus; "Own the customer journey from initial
 * inquiry through contract, construction updates, and closing") was stored as Contract, so the
 * backend passed it as contract work to a candidate who takes only part-time or contract roles
 * (pref-match loop, 2026-11-22 18h). Sales, legal and procurement postings say "contract" of the
 * deals they handle ("contract negotiation", "buyer contracts"); only an employment phrase counts.
 */
const CONTRACT_IN_TITLE =
  /[([]\s*(?:fixed[\s-]term\s+|temporary\s+|short[\s-]term\s+)?contract(?:or)?(?:[\s-]to[\s-]hire)?(?:\s*[-–,]\s*[^)\]]{0,30})?\s*[)\]]|[-–|,]\s*(?:fixed[\s-]term\s+)?contract(?:or)?\s*$|^\s*(?:contract|contractor)\s*[-–:|]|\bcontract[\s-]to[\s-](?:hire|perm(?:anent)?)\b|\bfreelance\b|\b1099\b/;
const CONTRACT_WORK =
  /\bcontract(?:or)?[\s-]+(?:role|position|job|basis|assignment|engagement|employment|hire|placement)\b|\b(?:a|an|this|exciting|great|new)\s+contract(?:or)?[\s-]+opportunit(?:y|ies)\b|\bcontract[\s-]+(?:term|length|duration|period)\s*[:\-–]?\s*(?:of\s+)?(?:\d|one|two|three|six|nine|twelve)\b|\b(?:on\s+an?|as\s+an?|this\s+is\s+an?|is\s+an?|fixed[\s-]term|short[\s-]term|long[\s-]term|temporary|freelance|independent|w-?2|1099|c2c|corp[\s-]to[\s-]corp|\d+\s*[-–]?\s*(?:month|week|year)s?|(?:three|six|nine|twelve)[\s-](?:month|week)s?)\s+contract(?:or)?\b|\bcontract[\s-]to[\s-](?:hire|perm(?:anent)?)\b|\b(?:employment|job|position|contract|engagement)\s+type\s*:?\s*contract(?:or)?\b|\bfreelance\b|\b1099\b/;

/**
 * The words for each type, as a title or a statement about the job writes them.
 *
 * 2026-12-10 (FastApply owner, from a feed card): the description was read for the WORD, not for
 * a statement about the job. ExxonMobil's benefits paragraph ("longer-term programs such as
 * leaves of absence and part-time work") made 65 of its 294 live postings Part-time; "previous
 * internship or professional experience" made a Payroll Advisor an Internship; "temporary
 * repairs" made a Mechanical Integrity Engineer Temporary; "freight contract opportunities" made
 * a Freight Trading Analyst Contract. A full-time job tagged Part-time leaves the searches of
 * everyone who wants full-time work. The title is read for the word; the description only for a
 * statement of how this job is held, and no type beats a wrong one.
 */
const TYPE_WORD = {
  'Full-time': String.raw`full[\s-]?time`,
  'Part-time': String.raw`part[\s-]?time`,
  Internship: String.raw`(?:internship|intern|co[\s-]?op)`,
  Temporary: String.raw`(?:temporary|temp|fixed[\s-]term|seasonal)`,
};

const TITLE_TYPE = {
  // Not "co-op" in a title: "Team Member - Co-op Food" is the UK retailer.
  Internship: /\b(?:internship|intern|stagiaire|praktikum)\b/i,
  'Part-time': /\bpart[\s-]?time\b/i,
  // Not "Temporary Works": a construction discipline, held like any other job.
  Temporary: /\b(?:temporary(?!\s+works\b)|temp|fixed[\s-]term|seasonal)\b/i,
  'Full-time': /\bfull[\s-]?time\b/i,
};

/** Words that may sit between the type and the job: "a full-time office-based position". */
const HELD_AS = String.raw`(?:permanent|regular|salaried|hourly|paid|office[\s-]based|in[\s-]office|on[\s-]?site|remote|hybrid)`;

/** How a page states the type of THIS job: a field, a sentence about the role, a line alone. */
function typeStatement(word) {
  return new RegExp(
    [
      // A field: "Employment type: Part-time", "Job Type Full-time", "Schedule - Full time".
      String.raw`\b(?:employment|job|position|work|contract|role|engagement|worker)\s*(?:type|status|schedule|category|basis)\s*[:\-–|]?\s*(?:${word})\b`,
      String.raw`\b(?:schedule|hours|shift)\s*[:\-–]\s*(?:${word})\b`,
      // A sentence about the job: "This is a part-time position", "The role is full-time".
      String.raw`\b(?:this|the)\s+(?:\w+\s+){0,2}?(?:position|role|job|opportunity|vacancy|post)\s+(?:is|will\s+be)\s+(?:an?\s+)?(?:${word})\b`,
      String.raw`\b(?:this|it)\s+is\s+an?\s+(?:\d+[\s-]?(?:month|week|year)s?\s+|paid\s+|summer\s+)?(?:${word})\b`,
      // "… and is a full-time office-based position" (ExxonMobil Bangalore).
      String.raw`\bis\s+an?\s+(?:${word})\s+(?:${HELD_AS}\s+)?(?:position|role|job|opportunity)\b`,
      // A condition of this job: "Ability to work full time (40 hours/week)".
      String.raw`\b(?:ability|able|willing(?:ness)?|available|availability|required|expected|must)\s+(?:to\s+)?(?:work\s+)?(?:a\s+)?(?:${word})\b`,
      // The type before the job: "a part-time role", "full-time position", "temporary assignment".
      String.raw`\b(?:${word})\s*,?\s*(?:${HELD_AS}\s+)?(?:role|position|job|opportunit(?:y|ies)|basis|employment|contract|assignment|vacancy|post|appointment|placement|hire|program(?:me)?)\b`,
      String.raw`\bon\s+an?\s+(?:regular\s+|permanent\s+)?(?:${word})\s+basis\b`,
      // A line that is only the type, as a job page prints it under the title ("Full-time",
      // "Full time · Remote").
      String.raw`(?:^|\n)[ \t•·*-]*(?:${word})(?:[ \t]*[,·|/–-][ \t]*[\w ]{1,20}){0,3}[ \t]*(?=\n|$)`,
    ].join('|'),
    'gi'
  );
}
const TYPE_STATEMENT = Object.fromEntries(Object.entries(TYPE_WORD).map(([type, word]) => [type, typeStatement(word)]));

/** A sentence that offers the type as a benefit or speaks of other employees, not this job. */
const OTHER_PEOPLES_TYPE_BEFORE = /\b(?:such as|including|includes|options?|arrangements?|programs?|benefits?|offers|offering|we\s+offer|flexib\w*|transition\w*|convert\w*|move\w* to)\b[^.\n]{0,60}$/i;
const OTHER_PEOPLES_TYPE_AFTER = /^[^.\n]{0,20}\b(?:employees?|staff|team members|associates)\b[^.\n]{0,40}\b(?:are|is|receive|get|enjoy|eligible|qualify)\b/i;

function statesType(type, text) {
  const re = TYPE_STATEMENT[type];
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const before = text.slice(Math.max(0, m.index - 80), m.index);
    const after = text.slice(m.index, m.index + m[0].length + 60);
    if (OTHER_PEOPLES_TYPE_BEFORE.test(before)) continue;
    if (OTHER_PEOPLES_TYPE_AFTER.test(after)) continue;
    return true;
  }
  return false;
}

/**
 * Detect employment type from job fields: the title's word first, then a statement in the
 * description of how this job is held, then a bare mention of full-time. Null otherwise.
 */
function extractEmploymentType(title, description) {
  const head = String(title || '');
  for (const [type, re] of Object.entries(TITLE_TYPE)) {
    if (type === 'Full-time') continue; // after contract: "Contract (Full-time)" is contract
    if (re.test(head)) return type;
  }
  // "(12-Month Contract)", "(Contract Role)": contract work in the title's own words.
  if (CONTRACT_IN_TITLE.test(head.toLowerCase()) || CONTRACT_WORK.test(head.toLowerCase())) return 'Contract';
  if (TITLE_TYPE['Full-time'].test(head)) return 'Full-time';

  const text = String(description || '');
  if (statesType('Full-time', text)) return 'Full-time';
  if (statesType('Part-time', text)) return 'Part-time';
  if (CONTRACT_WORK.test(text.toLowerCase())) return 'Contract';
  if (statesType('Internship', text)) return 'Internship';
  if (statesType('Temporary', text)) return 'Temporary';
  // Last, and for full-time only: a page that names full-time anywhere ("How GitLab Supports
  // Full-Time Employees") and states nothing else is almost always a full-time job, as the board
  // read it before. Part-time, internship and temporary need a statement: those tags take a job
  // out of the searches of people who want full-time work.
  if (/\bfull[\s-]?time\b/i.test(text)) return 'Full-time';
  return null;
}

// Canonical employment types. Every ATS spells these differently and we stored whatever they
// sent: 4,784 distinct values across 1.87M live jobs, of which "Full time", "Full-time",
// "Full-Time", "Full Time", "FULL_TIME", "FullTime", "full_time" and "fulltime_permanent" are
// all the same thing. That made the sidebar facet useless (thousands of "types") and the
// employment_type filter unreliable, since a user picking one spelling missed the rest.
const EMPLOYMENT_TYPES = ['Full-time', 'Part-time', 'Contract', 'Internship', 'Temporary', 'Volunteer'];

function normalizeEmploymentType(raw) {
  if (!raw) return null;
  // Strip HTML entities and separators so "Full &amp; Part-Time" / "full_time" both reduce.
  const t = String(raw).toLowerCase().replace(/&amp;/g, '&').replace(/[_/]+/g, ' ').trim();
  if (!t || t === 'other' || t === 'n/a' || t === 'unknown' || t === 'none') return null;

  // Order matters. Internship and temporary win over the full/part qualifier that usually
  // accompanies them ("Internship - Full Time" is an internship). Part-time is checked before
  // full-time because "Permanent - Part Time" contains both signals and part-time is the
  // specific one.
  // Non-English spellings are checked before the English "temp" rule on purpose: French
  // "temps plein" (full time) must not be read as "temporary".
  if (/\btemps plein\b/.test(t)) return 'Full-time';
  if (/\btemps partiel\b/.test(t)) return 'Part-time';

  if (/\bintern(ship)?\b|\bstagiaire\b|\bpracticante\b/.test(t)) return 'Internship';
  if (/\bvolunteer\b|\bvoluntario\b/.test(t)) return 'Volunteer';
  // PRN and per-diem are the healthcare boards' term for shift-by-shift work.
  if (/\btemp(orary)?\b|\bseasonal\b|\bfixed[\s-]?term\b|\binterim\b|\bcasual\b|\bprn\b|\bper[\s-]?diem\b/.test(t)) return 'Temporary';
  if (/\bcontract(or|ed)?\b|\bfreelance\b|\b1099\b|\bconsultant\b|\bb2b\b|\bcontrato\b/.test(t)) return 'Contract';
  if (/\bpart[\s-]?time\b|\bparttime\b|\bmoonlight(er)?\b|\bmedio tiempo\b|\btiempo parcial\b|\bteilzeit\b/.test(t)) return 'Part-time';
  if (/\bfull[\s-]?time\b|\bfulltime\b|\bpermanent\b|\bregular\b|\btiempo completo\b|\bvollzeit\b/.test(t)) return 'Full-time';
  return null; // unrecognised free text is dropped rather than shown as a filter option
}


// Canonical workplace types. Same disease as employment_type, smaller: the column holds 9
// distinct values that are really three concepts (onsite / on_site / OnSite / On-site), which
// forced the work_mode filter to use unindexable ILIKE matching.
const WORKPLACE_TYPES = ['Remote', 'Hybrid', 'Onsite'];

function normalizeWorkplaceType(raw) {
  if (!raw) return null;
  const t = String(raw).toLowerCase().replace(/[_\-\s]+/g, ' ').trim();
  if (!t || t === 'unspecified' || t === 'other' || t === 'n/a' || t === 'unknown') return null;
  if (/\bhybrid\b/.test(t)) return 'Hybrid';                 // before remote: "hybrid remote" is hybrid
  if (/\bremote\b|\bwork from home\b|\bwfh\b/.test(t)) return 'Remote';
  if (/\bon ?site\b|\bin office\b|\bin person\b|\boffice\b/.test(t)) return 'Onsite';
  return null;
}

module.exports = { PART_WEEK_REMOTE, CONDITIONAL_HOME_WORK, REMOTE_FIELD_NO, onsiteStated, isOtherMoney, extractSalary, extractWorkplaceType, extractWorkplaceTypeFromDescription, statesRemote, extractEmploymentType, normalizeEmploymentType, EMPLOYMENT_TYPES, normalizeWorkplaceType, WORKPLACE_TYPES };
