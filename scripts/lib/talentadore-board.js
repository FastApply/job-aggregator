/**
 * Talentadore board from a link: { ats: 'talentadore', slug, careerUrl, domain } or null.
 *
 * - talentadoreBoard(url): sync, no network. Handles feed links (ats.talentadore.com/positions/{hash}/json|rss).
 *   Apply links (ats.talentadore.com/apply/{title-slug}/{jobToken}) carry only the JOB token, not the employer,
 *   so it returns null for them; use resolveTalentadoreBoard.
 * - resolveTalentadoreBoard(url): async. Fetches the apply page once and reads data-company_hash. Works for open
 *   ads and for closed "Not available" pages (HTTP 200); deleted ads are HTTP 404 -> null. jobOpen = the page has
 *   data-job_token (JSON-LD is missing on some open ads, so it is not a reliable open/closed marker).
 *   Note: on staffing/group tenants (Eezy, Cor Group) data-company_name is the hiring client, not the tenant;
 *   the tenant name is the feed's `company` field, so companyName here is only a hint.
 */
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const HOST_RE = /^https?:\/\/[a-z0-9-]+\.talentadore\.com\//i;

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;|&#34;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();

// White-label tenants (staffpoint., jobilla.) serve their feed only on their own subdomain: slug "{sub}/{hash}".
const board = (hash, sub = 'ats') => ({
  ats: 'talentadore',
  slug: sub === 'ats' ? hash : `${sub}/${hash}`,
  careerUrl: `https://${sub}.talentadore.com/positions/${hash}/json`,
  domain: `${sub}.talentadore.com`,
});
const subOf = (url) => (/^https?:\/\/([a-z0-9-]+)\.talentadore\.com\//i.exec(String(url || '')) || [])[1]?.toLowerCase() || 'ats';

// Job token of an apply link, or null. /apply/{anything}/{token}, including /apply/jobs/{token} and /apply/-/{token}.
function talentadoreJobToken(url) {
  const m = /^https?:\/\/[a-z0-9-]+\.talentadore\.com\/apply\/[^/?#]*\/([A-Za-z0-9]{4,12})(?:[/?#]|$)/i.exec(String(url || ''));
  return m ? m[1] : null;
}

function talentadoreBoard(url) {
  const s = String(url || '');
  if (!HOST_RE.test(s)) return null;
  const m = /^https?:\/\/[a-z0-9-]+\.talentadore\.com\/positions\/([A-Za-z0-9]{1,16})\/(?:json|rss)(?:[/?#]|$)/i.exec(s);
  return m ? board(m[1], subOf(s)) : null; // hash is case-sensitive: keep as-is
}

async function resolveTalentadoreBoard(url) {
  const direct = talentadoreBoard(url);
  if (direct) return direct;
  const token = talentadoreJobToken(url);
  if (!token) return null;
  // The title segment is cosmetic; /apply/jobs/{token} serves the same page.
  let res;
  try {
    res = await fetch(`https://${subOf(url)}.talentadore.com/apply/jobs/${token}`, {
      headers: { 'user-agent': UA, accept: 'text/html' },
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    throw new Error(`Talentadore network error (retry): ${e.message}`);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Talentadore HTTP ${res.status} (retry)`);
  const html = await res.text();
  const m = /data-company_(?:hash|id)="([A-Za-z0-9]{1,16})"/.exec(html);
  if (!m) return null;
  const name = /data-company_name="([^"]*)"/.exec(html) || /<title>[^<|]*\|\s*([^<]+?)\s*<\/title>/.exec(html);
  return { ...board(m[1], subOf(url)), companyName: name ? decode(name[1]) : null, jobToken: token, jobOpen: /data-job_token="[A-Za-z0-9]+"/.test(html) };
}

module.exports = { talentadoreBoard, resolveTalentadoreBoard, talentadoreJobToken };
