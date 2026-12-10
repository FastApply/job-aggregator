/**
 * Strip HTML tags and decode common entities to plain text.
 */
function stripHtml(html) {
  if (!html) return null;
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<\/h[1-6]>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Undo ONE layer of HTML escaping on markup that was stored escaped: "&lt;p&gt;Hi&lt;/p&gt;"
 * becomes "<p>Hi</p>". Greenhouse's board API returns job content this way, and Teamtailor's RSS
 * feed carries it XML-escaped; stored as is, the API served it as visible tags (2026-12-10:
 * ~223k Greenhouse and ~87k Teamtailor live jobs).
 *
 * Acts only when the text holds escaped tags and no real ones, so ordinary HTML whose prose
 * mentions "&lt;" is left alone. &amp; is decoded last, so "&amp;nbsp;" becomes "&nbsp;" (still an
 * entity, as it should be in HTML) rather than a bare space.
 */
const ESCAPED_TAG = /&lt;\/?[a-z][a-z0-9]*(?:\s|&gt;|\/)/i;
const REAL_TAG = /<\/?[a-z][a-z0-9]*[\s>/]/i;
function unescapeHtmlOnce(s) {
  if (!s || !ESCAPED_TAG.test(s) || REAL_TAG.test(s)) return s;
  return s
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;|&#0*34;|&#x0*22;/gi, '"').replace(/&apos;|&#0*39;|&#x0*27;/gi, "'")
    .replace(/&amp;/gi, '&');
}

// Named entities seen in stored descriptions; anything else is left as written.
const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', pound: '£', euro: '€',
  yen: '¥', cent: '¢', copy: '©', reg: '®', trade: '™', laquo: '«', raquo: '»', deg: '°', times: '×',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', aring: 'å', Aring: 'Å', aelig: 'æ',
  oslash: 'ø', AElig: 'Æ', Oslash: 'Ø', eacute: 'é', egrave: 'è', szlig: 'ß', ntilde: 'ñ', ccedil: 'ç',
};
function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d{1,7});/g, (m, d) => { const n = Number(d); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; })
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => { const n = parseInt(h, 16); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; })
    .replace(/&([a-z]{2,8});/gi, (m, name) => (name in NAMED ? NAMED[name] : m));
}

/**
 * Plain text from a stored description, whatever shape it was stored in. Some sources (Greenhouse,
 * Teamtailor) store HTML that was entity-escaped once or twice ("&amp;nbsp;&lt;strong&gt;"), which
 * stripHtml() alone leaves as visible markup. Each round strips real tags, then decodes one layer
 * of entities; up to 3 rounds peel double escaping. Only letter-led tags are stripped, so decoded
 * text such as "<5 years" survives.
 */
const stripTags = (t) => t
  .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<br\s*\/?>|<\/(?:p|li|h[1-6]|div|tr)>/gi, '\n')
  .replace(/<li\b[^>]*>/gi, '\n• ')
  .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi, ' ');

function htmlToText(raw) {
  if (!raw) return '';
  let t = String(raw);
  for (let i = 0; i < 3; i++) {
    const next = decodeEntities(stripTags(t));
    if (next === t) break;
    t = next;
  }
  return stripTags(t).replace(/[\u00a0\u200b]/g, ' ').replace(/[ \t]*\n[\s]*/g, '\n').replace(/[ \t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

module.exports = { stripHtml, unescapeHtmlOnce, decodeEntities, htmlToText };
