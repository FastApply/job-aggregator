'use strict';
/**
 * Reading a Taleo posting page (careersection/<portal>/jobdetail.ftl): title, place, posting date.
 *
 * WHY (2026-12-16). Every First Apply search sends a location, and of the newest 200 live Taleo rows
 * 196 had no location and all 200 no posting date, so a Taleo job could only be found by a search
 * that named no place: about one Taleo application a day against 1,797 new postings. The adapter
 * read the place only when a value started with two capitals and a dash ("US-NY-..."), missed
 * "USA-PA-Carlisle" (UPMC wrote it into department instead), "Florida-Coconut Creek", "India-New
 * Delhi" and every labelled place that is not code-shaped, and never read the posting date. Titles
 * kept Taleo's URL encoding ("F%26B Team Leader"), and on Stony Brook's board the "title" was a
 * sentence of the description, because the title was taken as "the value before the job number".
 *
 * HOW THE PAGE CARRIES ITS FIELDS. The visible page is an empty template, filled by script from one
 * hidden input, initialHistory: values separated by "!|!", URL-encoded, with : | ! * $ escaped by a
 * backslash. From the fourth value on, the values belong to the template's elements in document
 * order, one per element whose id is under "requisitionDescriptionInterface." (separators and
 * layout panels take none). A field's label element (class subtitle) takes the field's value too,
 * which is why most values appear twice. Checked on 27 boards (Alberta Health, Kaiser, Hyatt, UPMC,
 * Stony Brook, WHO, Worley, BAE, Hartford HealthCare, UT Southwestern, ...): the job number lands on
 * reqContestNumberValue every time. A page where it does not is not read this way (readTaleoFields
 * returns null) and the older value scan is used instead.
 */
const { resolveCountry, NAME } = require('./location-countries');
const { ALPHA3 } = require('./location-subdivisions');
const { US_STATE_CODES } = require('./location-places');
const { isUsPlace, placeKey } = require('./us-places');
const { hasText } = require('./job-text');

const SEP = '!|!';
const LAYOUT = new Set(['separator', 'contentlinepanel', 'blockpanel', 'inline']);
const STATE_CODES = new Set(Object.values(US_STATE_CODES));

/**
 * Decode one value of a Taleo page's data (initialHistory): URL-encoded, with : | ! * $ escaped by
 * a backslash. A literal "%" is left unencoded ("100% coverage", "40% Discount", Word's
 * "line-height:115%"), which made decodeURIComponent throw, and the whole text was dropped: on
 * 2026-12-12 that was most of the Taleo backlog (UT Southwestern, Hyatt, Ross, Bath & Body Works).
 */
function decodeTaleoValue(raw) {
  const s = String(raw).replace(/%(?![0-9A-Fa-f]{2})/g, '%25');
  let out;
  try {
    out = decodeURIComponent(s);
  } catch {
    // A byte that is not UTF-8 (a Latin-1 "%E9"): decode each run that is, read the rest as Latin-1.
    out = s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try { return decodeURIComponent(run); } catch {
        return run.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      }
    });
  }
  return out.replace(/\\([:|!*$\\])/g, '$1');
}

/** The description in a Taleo page's data: its HTML values, each once, in order. */
function extractTaleoPipeDescription(html) {
  if (!html || !html.includes('!*!') || !html.includes(SEP)) return null;
  const pipeStart = html.indexOf(SEP);
  const pipeEnd = html.lastIndexOf(SEP) + SEP.length + 5000;
  const starParts = html.substring(pipeStart, Math.min(html.length, pipeEnd)).split('!*!');
  const segments = [];
  for (let i = 1; i < starParts.length; i++) {
    let raw = starParts[i];
    const pipeIdx = raw.indexOf(SEP);
    if (pipeIdx !== -1) raw = raw.substring(0, pipeIdx);
    if (raw.length < 30) continue;
    const decoded = decodeTaleoValue(raw);
    // Taleo repeats each value (the page and its history); keep one copy.
    if (decoded.length > 50 && /<(p|li|br|ul|ol|div|span|h[1-6]|table|tr|td|strong|em|b|i|font)\b/i.test(decoded)
        && !segments.includes(decoded)) segments.push(decoded);
  }
  const text = segments.join('\n');
  return hasText(text) ? text : null;
}

const unescapeAttr = (s) => s.replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');

/** The raw values of the page's initialHistory, up to its error list, or null. */
function historyTokens(html) {
  const m = /id="initialHistory"[^>]*?value="([^"]*)"/.exec(html || '');
  if (!m) return null;
  let v = unescapeAttr(m[1]);
  const end = v.indexOf('ftlerrors');
  if (end > -1) v = v.slice(0, end);
  return v.split(SEP);
}

/** The template's elements after the posting container, in document order: {id, cls, text}. */
function templateElements(html) {
  const start = (html || '').indexOf('requisitionDescriptionInterface.descRequisition"');
  if (start < 0) return null;
  const re = /<(\w+)\s+id="requisitionDescriptionInterface\.([^"]+)"([^>]*)>([^<]*)/g;
  re.lastIndex = start;
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    const cls = /class="([^"]*)"/.exec(m[3]);
    out.push({ id: m[2], cls: cls ? cls[1].trim() : '', text: unescapeAttr(m[4]).replace(/\s+/g, ' ').trim() });
  }
  return out;
}

const labelKey = (s) => String(s || '').toLowerCase().replace(/[:：]\s*$/, '').replace(/\s+/g, ' ').trim();
const sameJob = (a, b) => {
  const x = String(a || '').trim().toLowerCase();
  return !!x && x === String(b || '').trim().toLowerCase();
};

/**
 * The page's fields, aligned to the template: { named: {reqPostingDate: ...}, fields: [{label, value}] }.
 * `named` holds the elements Taleo names (reqTitleLinkAction, reqContestNumberValue, reqPostingDate,
 * reqUnpostingDate, reqSiteCity, ...); `fields` the values under a written label ("Primary Location").
 * null when the page has no data or the alignment does not put the job number where it belongs.
 */
function readTaleoFields(html, jobId) {
  const tokens = historyTokens(html);
  const els = templateElements(html);
  if (!tokens || !els || !els.length) return null;
  const named = {};
  const fields = [];
  let label = null;
  let k = 3;
  for (const e of els) {
    if (e.cls === 'contentlinepanel') { label = null; continue; }
    if (LAYOUT.has(e.cls)) continue;
    const raw = tokens[k++];
    if (raw === undefined) break;
    const value = decodeTaleoValue(raw).replace(/\s+/g, ' ').trim();
    if (/^req[A-Z]/.test(e.id) && !(e.id in named)) named[e.id] = value;
    if (e.cls === 'subtitle' || (e.cls === 'titlepage' && e.text)) {
      label = e.text ? labelKey(e.text) : null;
      continue;
    }
    if (label && value && !value.startsWith('!*!') && !/[<>]/.test(value)) fields.push({ label, value });
  }
  if (!named.reqContestNumberValue || !sameJob(named.reqContestNumberValue, jobId)) return null;
  return { named, fields };
}

// ── Titles ───────────────────────────────────────────────────────────────────────────────────────

/**
 * A title as stored, or null when the text is not a title: markup, still-encoded text, a value of
 * the page's data that is not text, or a sentence. Stony Brook's rows had "or hiring range) to be
 * offered for this position is noted below, it represents ..." as their title.
 */
function cleanTitle(raw) {
  if (raw == null) return null;
  let t = String(raw);
  if (/%[0-9A-Fa-f]{2}|\\[:|!*$]/.test(t)) t = decodeTaleoValue(t);
  t = unescapeAttr(t).replace(/\s+/g, ' ').trim();
  if (!t || t.startsWith('!*!') || /[<>]|%[0-9A-Fa-f]{2}/.test(t)) return null;
  if (/^(true|false|null|undefined)$/i.test(t) || /^[\d\s.,%-]+$/.test(t)) return null;
  const words = t.split(' ').length;
  if (t.length > 160 || words > 20) return null;
  const opens = (t.match(/\(/g) || []).length;
  const closes = (t.match(/\)/g) || []).length;
  // A sentence cut from the middle of a description: it starts in lower case, or leaves a bracket
  // open or closed, and runs on. A short lower-case title ("iOS Developer") stays.
  if (words > 6 && (/^[a-z]/.test(t) || opens !== closes)) return null;
  if (words > 8 && /[a-z]{3,}[.;!?] +[A-Za-z]/.test(t)) return null;
  return t;
}

/** The older reading: the value in front of the job number, checked. */
function titleBeforeJobNumber(tokens, jobId) {
  if (!tokens) return null;
  for (let i = 1; i < tokens.length; i++) {
    if (sameJob(tokens[i], jobId)) {
      const t = cleanTitle(tokens[i - 1]);
      if (t && !sameJob(t, jobId)) return t;
    }
  }
  return null;
}

/** "Submission for the position: Registered Nurse - (Job Number: ALB00596099)". */
function titleFromSubmission(tokens, jobId) {
  for (const raw of tokens || []) {
    if (!raw.startsWith('Submission for the position')) continue;
    const m = /^Submission for the position: (.+) - \(Job Number: (.+)\)$/.exec(decodeTaleoValue(raw).trim());
    if (m && sameJob(m[2], jobId)) return cleanTitle(m[1]);
  }
  return null;
}

// ── Dates ────────────────────────────────────────────────────────────────────────────────────────

// Month names in the languages Taleo and SuccessFactors pages write, folded (no accents, no dot).
const MONTHS = new Map(Object.entries({
  jan: 0, january: 0, ene: 0, enero: 0, janv: 0, janvier: 0, gen: 0, januar: 0, janeiro: 0, januari: 0,
  feb: 1, february: 1, febrero: 1, fev: 1, fevr: 1, fevrier: 1, februar: 1, fevereiro: 1, febbraio: 1, februari: 1,
  mar: 2, march: 2, marzo: 2, mars: 2, mrt: 2, marz: 2, maerz: 2, marco: 2, maart: 2,
  apr: 3, april: 3, abr: 3, abril: 3, avr: 3, avril: 3, aprile: 3,
  may: 4, mayo: 4, mai: 4, mei: 4, maio: 4, maggio: 4,
  jun: 5, june: 5, junio: 5, juin: 5, juni: 5, junho: 5, giu: 5, giugno: 5,
  jul: 6, july: 6, julio: 6, juil: 6, juillet: 6, juli: 6, julho: 6, lug: 6, luglio: 6,
  aug: 7, august: 7, ago: 7, agosto: 7, aout: 7, augustus: 7,
  sep: 8, sept: 8, september: 8, septiembre: 8, set: 8, setembro: 8, septembre: 8, settembre: 8,
  oct: 9, october: 9, octubre: 9, out: 9, outubro: 9, octobre: 9, okt: 9, oktober: 9, ott: 9, ottobre: 9,
  nov: 10, november: 10, noviembre: 10, novembre: 10, novembro: 10,
  dec: 11, december: 11, dic: 11, diciembre: 11, dez: 11, dezember: 11, dezembro: 11, decembre: 11, dicembre: 11,
}));
const fold = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\./g, '');
const monthOf = (word) => (MONTHS.has(fold(word)) ? MONTHS.get(fold(word)) : null);
const fullYear = (y) => (y.length === 2 ? 2000 + Number(y) : Number(y));

function isoDay(y, m, d, now) {
  if (!(m >= 0 && m <= 11) || !(d >= 1 && d <= 31) || !(y >= 2000)) return null;
  const t = Date.UTC(y, m, d);
  const back = new Date(t);
  if (back.getUTCMonth() !== m || back.getUTCDate() !== d) return null;
  // A posting date is not in the future (a day's slack for time zones) and not decades old.
  if (t > now + 2 * 86400000 || y < new Date(now).getUTCFullYear() - 15) return null;
  return back.toISOString();
}

/**
 * A posting date as an ISO timestamp (midnight UTC), or null.
 *   "Dec 16, 2026, 12:01:00 AM", "16-Dec-2026, 1:28:02 PM", "05/Jan/27", "15 dic 2026", "2026-12-16",
 *   "16.12.26" (dots: day first), "16/12/2026" (first part over 12: day first).
 * `order` ('dmy' | 'mdy') settles "05/06/2026"; without it such a date is read only when one of the
 * two readings is in the future, and otherwise left null rather than guessed.
 */
function parsePostingDate(raw, { order = null, now = Date.now() } = {}) {
  const s = String(raw || '').replace(/\\:/g, ':').trim();
  if (!s) return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return isoDay(Number(m[1]), Number(m[2]) - 1, Number(m[3]), now);
  m = /^([\p{L}]+)\.?\s+(\d{1,2}),?\s+(\d{2,4})\b/u.exec(s);
  if (m && monthOf(m[1]) !== null) return isoDay(fullYear(m[3]), monthOf(m[1]), Number(m[2]), now);
  m = /^(\d{1,2})\.?[\s/-]+(?:de\s+)?([\p{L}]+)\.?[\s/,-]+(?:de\s+)?(\d{2,4})\b/u.exec(s);
  if (m && monthOf(m[2]) !== null) return isoDay(fullYear(m[3]), monthOf(m[2]), Number(m[1]), now);
  m = /^(\d{1,2})([./-])(\d{1,2})\2(\d{2,4})\b/.exec(s);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[3]);
  const y = fullYear(m[4]);
  const dmy = isoDay(y, b - 1, a, now);
  const mdy = isoDay(y, a - 1, b, now);
  if (m[2] === '.') return dmy;
  if (a > 12 || order === 'dmy') return dmy;
  if (b > 12 || order === 'mdy') return mdy;
  if (dmy && !mdy) return dmy;
  if (mdy && !dmy) return mdy;
  return dmy === mdy ? dmy : null;
}

/** 'dmy' or 'mdy' when any numeric date among `values` shows its order, else null. */
function numericDateOrder(values) {
  for (const v of values) {
    const m = /^(\d{1,2})([/-])(\d{1,2})\2\d{2,4}\b/.exec(String(v || '').trim());
    if (!m) continue;
    if (Number(m[1]) > 12) return 'dmy';
    if (Number(m[3]) > 12) return 'mdy';
  }
  return null;
}

// ── Places ───────────────────────────────────────────────────────────────────────────────────────

/**
 * The parts of a Taleo location tree: split on a dash with no space beside it, so a spaced dash stays
 * inside its part ("Florida-Miami-Nicklaus Children's Hospital - Main Hospital Campus").
 */
const treeParts = (text) => String(text).split(/(?<=\S)-(?=\S)/).map((p) => p.trim()).filter(Boolean);

const GEORGIA_CITIES = /^(tbilisi|batumi|kutaisi|rustavi|zugdidi|gori)$/i;
const US = () => ({ code: 'us', name: NAME.get('us') });

/** The country a Taleo location's first part names, with the US state when it is one, or null. */
function headCountry(head, rest) {
  const key = placeKey(head);
  if (US_STATE_CODES[key]) {
    if (key === 'georgia' && rest.some((p) => GEORGIA_CITIES.test(p.trim()))) return { code: 'ge', name: NAME.get('ge') };
    return { ...US(), state: head };
  }
  if (/^[A-Za-z]{2}$/.test(head)) {
    const code = head.toLowerCase();
    if (code === 'uk') return { code: 'gb', name: NAME.get('gb') };
    const isState = STATE_CODES.has(code);
    if (!NAME.has(code)) return isState ? { ...US(), state: head } : null;
    if (!isState) return { code, name: NAME.get(code) };
    // A US state code that is also a country's: "CA-ON-Toronto", "IN-RJ-Jaipur" and "DE-BY-Munich"
    // head a country, region and city; "CA-San Diego" is a town of the state.
    if (rest.length >= 2 && /^[A-Za-z0-9]{1,3}$/.test(rest[0])) return { code, name: NAME.get(code) };
    // "AL-Selma-Vaughan Regional Medical Center" (Kindred): the town is any part, not only the last.
    if (rest.some((p) => isUsPlace(code, p))) return { ...US(), state: head };
    return null;
  }
  if (/^[A-Za-z]{3}$/.test(head) && ALPHA3[head.toLowerCase()]) {
    const code = ALPHA3[head.toLowerCase()];
    return { code, name: NAME.get(code) };
  }
  return resolveCountry(head);
}

/**
 * A Taleo location in the "City, Region, Country" form search reads, or the text as it was.
 *
 * Taleo writes its location tree country first, joined by dashes: "US-NY-Stony Brook",
 * "IN-RJ-Jaipur", "IND-AP-Hyderabad", "SA-04-Ad Damman-Dhahran", "Poland-Krakow-Krakow", or a US
 * state first: "Florida-Coconut Creek", "California-Modesto-Modesto Stoddard Behavioral Health".
 * Read as words, "IN-RJ-Jaipur", "JP-Hokkaido-Niseko", "Florida-Coconut Creek" and "TEXAS-SUGAR LAND"
 * named no country, and "Stony Brook" was not one place but two words. A text whose first part is
 * no country or state ("Hong Kong West Cluster-Grantham Hospital", "Doha") is returned unchanged, as
 * is one already in comma form.
 */
function normaliseTaleoLocation(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (/[,;|]/.test(text)) return text;
  const parts = treeParts(text);
  if (parts.length < 2) return text;
  const country = headCountry(parts[0], parts.slice(1));
  if (!country || !country.name) return text;
  // A numeric region code ("SA-04-...") says nothing a search reads; a repeated part is said once.
  const rest = [];
  for (const p of parts.slice(1)) {
    if (/^\d+$/.test(p)) continue;
    if (rest.length && placeKey(rest[rest.length - 1]) === placeKey(p)) continue;
    rest.push(p);
  }
  if (!rest.length) return country.state ? `${country.state}, ${country.name}` : country.name;
  const city = rest[rest.length - 1];
  const region = rest.slice(0, -1).join('-');
  return [city, region, country.state, country.name].filter(Boolean).join(', ');
}

/**
 * Whether an unlabelled value is a Taleo location tree. Stricter than the labelled reading, because a
 * department can look like one ("IT-Infrastructure", "HR-Payroll": IT and HR are country codes): a
 * two-letter head counts only as country-region-city ("US-NY-Stony Brook", "IN-RJ-Jaipur"); otherwise
 * the head is an upper-case alpha-3 code ("USA-PA-Carlisle", "IND-AP-Hyderabad") or a country or US
 * state name ("Florida-Coconut Creek", "India-New Delhi").
 */
function isTaleoLocationTree(value) {
  const v = String(value || '').trim();
  if (!v || /[,;|<>]/.test(v) || v.length > 120 || !/^[^-\s][^-]*-\S/.test(v)) return false;
  const parts = treeParts(v);
  if (parts.length < 2) return false;
  const head = parts[0];
  if (/^[A-Za-z]{2}$/.test(head)) {
    if (!/^[A-Z]{2}$/.test(head) || parts.length < 3 || !/^[A-Za-z0-9]{1,3}$/.test(parts[1])) return false;
  } else if (/^[A-Za-z]{3}$/.test(head)) {
    if (!/^[A-Z]{3}$/.test(head)) return false;
  } else if (head.length < 4) {
    return false;
  }
  return !!headCountry(head, parts.slice(1));
}

const PRIMARY_LINE = /Primary Location\s*:\s*(?:<\/?(?:b|strong|span)[^>]*>\s*)*([^<\n]{2,80}?)\s*(?:<|\n|$)/i;
const NOT_A_PLACE = /^(as per location|tbd|n\/a|various|multiple)$/i;

/** The value of a "Primary Location:" line anywhere in the page's data, or null. */
function primaryLocationLine(values) {
  for (const v of values) {
    if (!/Primary Location/i.test(v)) continue;
    const m = PRIMARY_LINE.exec(v);
    const place = m && m[1].replace(/\s+/g, ' ').trim();
    if (place && !NOT_A_PLACE.test(place)) return place;
  }
  return null;
}

const LOCATION_LABELS = ['primary location', 'location', 'job location', 'work location', 'locations', 'city'];
const POSTED_LABELS = ['job posting', 'posting date', 'post date', 'posting start date', 'date posted', 'posted', 'posted date', 'publication date'];
const DEPARTMENT_LABELS = ['department', 'organization', 'organisation', 'business unit', 'school/unit', 'job field', 'job category', 'job function', 'job'];
const SCHEDULE = /^(Full[- ]?time|Part[- ]?time|Contractor|Contract|Temporary|Intern|Casual|Per Diem|PRN|Seasonal)/i;

const fieldByLabels = (fields, labels) => {
  for (const want of labels) {
    const f = fields.find((x) => x.label === want);
    if (f) return f.value;
  }
  return null;
};

/** The JobPosting JSON-LD of a page, or null (Starbucks' Taleo board carries one). */
function jsonLdPosting(html) {
  const re = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html || '')) !== null) {
    try {
      const ld = JSON.parse(m[1]);
      for (const x of Array.isArray(ld) ? ld : [ld]) if (x && x['@type'] === 'JobPosting' && x.title) return x;
    } catch { /* not JSON */ }
  }
  return null;
}

/**
 * A Taleo posting page as the adapter's detail record:
 * { title, location, posted_at, department, employment_type, description, company }.
 * title is null when the page names none that is a title (the caller skips the job).
 */
function parseTaleoDetail(html, jobId, { now = Date.now() } = {}) {
  const ld = jsonLdPosting(html);
  const tokens = historyTokens(html);
  const page = readTaleoFields(html, jobId);
  const named = page ? page.named : {};
  const fields = page ? page.fields : [];
  const values = tokens ? tokens.map((t) => decodeTaleoValue(t).trim()) : [];

  const title = cleanTitle(named.reqTitleLinkAction) || (ld && cleanTitle(ld.title))
    || titleBeforeJobNumber(tokens, jobId) || titleFromSubmission(tokens, jobId);

  // The labelled place first; then a location tree anywhere in the data; then the work site's city.
  let place = fieldByLabels(fields, LOCATION_LABELS);
  // A field's value is written twice (its label element takes it too); a title is not.
  if (!place) place = values.find((v, i) => v === values[i + 1] && v !== title && isTaleoLocationTree(v)) || null;
  if (!place && named.reqSiteCity) place = named.reqSiteCity;
  // A place written into the description's list: "<li>Primary Location: </b>Royal Alexandra
  // Hospital</li>" (Alberta Health Services, Covenant Health, the Alberta care agencies).
  if (!place) place = primaryLocationLine(values);
  if (!place && ld && ld.jobLocation) {
    const a = (Array.isArray(ld.jobLocation) ? ld.jobLocation[0] : ld.jobLocation)?.address || {};
    const country = typeof a.addressCountry === 'object' ? a.addressCountry?.name : a.addressCountry;
    place = [a.addressLocality, a.addressRegion, country].filter(Boolean).join(', ') || null;
  }
  const location = place ? normaliseTaleoLocation(place) : null;

  const dateValues = [named.reqPostingDate, named.reqUnpostingDate, ...fields.map((f) => f.value)].filter(Boolean);
  const order = numericDateOrder(dateValues);
  const postedRaw = named.reqPostingDate || fieldByLabels(fields, POSTED_LABELS);
  const posted_at = (postedRaw && parsePostingDate(postedRaw, { order, now }))
    || (ld && ld.datePosted && !Number.isNaN(Date.parse(ld.datePosted)) ? new Date(ld.datePosted).toISOString() : null);

  const department = fieldByLabels(fields, DEPARTMENT_LABELS);
  const schedule = fields.map((f) => f.value).find((v) => SCHEDULE.test(v)) || (ld && ld.employmentType) || null;

  let description = (ld && ld.description) || extractTaleoPipeDescription(html);
  if (!description) {
    const og = /og:description[^>]*content="([^"]*)"/i.exec(html || '');
    if (og?.[1] && !og[1].includes('Click the link')) description = og[1];
  }

  return {
    title: title || null,
    location: location || null,
    posted_at: posted_at || null,
    department: department && department.length <= 120 ? department : null,
    employment_type: Array.isArray(schedule) ? schedule.join(', ') : schedule,
    description: description || null,
    company: (ld && ld.hiringOrganization && ld.hiringOrganization.name) || null,
  };
}

// ── Boards that moved off Taleo ──────────────────────────────────────────────────────────────────

/**
 * Taleo sends a board that moved to the employer's own career site there, keeping only the job
 * number: https://jobs.bswhealth.com?job=25021265, which lands on the site's home page. Phenom
 * sites (Baylor Scott & White, MU Health, 2026-12-12) serve the posting at /us/en/job/<number>.
 * Returns { url, host, job } for that redirect, or null.
 */
function taleoCareerSite(hops) {
  for (const h of hops || []) {
    let u;
    try { u = new URL(h); } catch { continue; }
    if (/(^|\.)taleo\.net$/i.test(u.hostname)) continue;
    const job = u.searchParams.get('job');
    if (job && /^[\w-]+$/.test(job) && (u.pathname === '/' || u.pathname === '')) {
      return { url: `${u.origin}/us/en/job/${encodeURIComponent(job)}`, host: u.hostname, job };
    }
    return null;
  }
  return null;
}

const stripTags = (s) => unescapeAttr(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/&#\d+;/g, ' ')
  .replace(/[\u{1F000}-\u{1FFFF}☀-➿-]/gu, ' ').replace(/\s+/g, ' ').trim();

/**
 * A SelectMinds posting page (where Taleo sends McLaren, MD Anderson, Arup and NSW Health):
 * { title, location } from its heading and primary-location line, or null when it is not one.
 * The location is as the site writes it ("United States, Texas, Houston", "Michigan, Mount Pleasant").
 */
function parseSelectMindsPage(html) {
  const loc = /<h4[^>]*class="primary_location"[^>]*>([\s\S]*?)<\/h4>/i.exec(html || '');
  const h1 = /<h1[^>]*class="title"[^>]*>([\s\S]*?)<\/h1>/i.exec(html || '');
  if (!loc || !h1) return null;
  const title = cleanTitle(stripTags(h1[1]));
  if (!title) return null;
  let location = stripTags(loc[1]) || null;
  // "Michigan, Mount Pleasant": the state before its town. Written town first, it reads as one place.
  const parts = location ? location.split(',').map((p) => p.trim()) : [];
  if (parts.length === 2 && US_STATE_CODES[placeKey(parts[0])] && !US_STATE_CODES[placeKey(parts[1])]) {
    location = `${parts[1]}, ${parts[0]}`;
  }
  return { title, location };
}

module.exports = {
  decodeTaleoValue,
  extractTaleoPipeDescription,
  historyTokens,
  readTaleoFields,
  cleanTitle,
  parsePostingDate,
  numericDateOrder,
  normaliseTaleoLocation,
  isTaleoLocationTree,
  parseTaleoDetail,
  taleoCareerSite,
  parseSelectMindsPage,
};
