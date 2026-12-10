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

module.exports = { stripHtml, unescapeHtmlOnce };
