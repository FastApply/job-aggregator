/**
 * Shared helpers for the human-in-the-loop company-logo review pipeline.
 *
 * State lives in data/logo/ (NOT /tmp) — an earlier run kept everything in the
 * session scratchpad and lost the whole processed-set + pending batch when the
 * scratchpad was wiped mid-review.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '../..');
const STATE_DIR = path.join(ROOT, 'data', 'logo');
fs.mkdirSync(STATE_DIR, { recursive: true });

// Overridable so a re-review pass (REDO=1, which revisits companies that already have a
// junk logo rather than none) keeps its own decided-set and can't retire ids from the
// main queue — or be blocked by them.
const PROCESSED = process.env.PROCESSED_FILE
  ? path.resolve(ROOT, process.env.PROCESSED_FILE)
  : path.join(STATE_DIR, 'processed.txt');
const BATCH_JSON = path.join(STATE_DIR, 'batch-companies.json');
const BATCH_CSV = path.join(STATE_DIR, 'batch-websites.csv');
const SCRAPED_CSV = path.join(STATE_DIR, 'batch-logos.csv');
const REVIEW_JSON = path.join(STATE_DIR, 'batch-review.json');
const PREVIEW_HTML = path.join(STATE_DIR, 'logo-preview.html');

// Production moved off Heroku to the VPS Postgres on 2026-09-25. The fallback used to ask
// `heroku config:get`, which now returns the retired Heroku database — saves would land
// there and never reach the board. Read the same cache file the crawler fleet uses instead:
// it points at the co.fastapply.db-tunnel LaunchAgent (127.0.0.1:15432 -> VPS).
const DB_URL_CACHE = path.join(os.homedir(), '.fastapply-database-url');

function databaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const cached = fs.existsSync(DB_URL_CACHE) ? fs.readFileSync(DB_URL_CACHE, 'utf8').trim() : '';
  if (cached.startsWith('postgres')) return cached;
  throw new Error(`No DATABASE_URL set and no usable URL in ${DB_URL_CACHE}`);
}

// The crawl fleet shares this database and churns connections, so this pipeline never
// opens more than one.
function makePool() {
  return new Pool({ connectionString: databaseUrl(), max: 1, ssl: { rejectUnauthorized: false } });
}

// Retry around the connection cap: "too many connections" is transient here — the
// crawlers churn connections constantly, so a short backoff usually gets a slot.
async function q(pool, sql, params = [], tries = 6) {
  for (let i = 0; i < tries; i++) {
    try {
      return await pool.query(sql, params);
    } catch (err) {
      const retryable = /too many connections|Connection terminated|read timeout|ECONNRESET/i.test(err.message);
      if (!retryable || i === tries - 1) throw err;
      await new Promise(r => setTimeout(r, 2000 * (i + 1)));
    }
  }
}

function readProcessed() {
  if (!fs.existsSync(PROCESSED)) return new Set();
  return new Set(fs.readFileSync(PROCESSED, 'utf8').split('\n').map(s => s.trim()).filter(Boolean));
}

function appendProcessed(ids) {
  fs.appendFileSync(PROCESSED, ids.map(String).join('\n') + '\n');
}

// Logos served by the ATS itself (or a generic favicon CDN) are never the company's
// own mark — every Lever board serves the same lever.co placeholder, etc.
const VENDOR_PATTERNS = [
  /lever\.co\/img/i,
  /paylocity\.com\/.*cdn/i,
  /careerpuck/i,
  // Favicon only. Workday serves each tenant's OWN uploaded mark at
  // <tenant>.wdN.myworkdayjobs.com/<Site>/assets/logo — 4,138 companies already use that
  // URL — so matching assets|logo here flagged real company logos as vendor art.
  /myworkdayjobs\.com\/.*\/favicon/i,
  /workdaycdn\.com/i,
  // Whole outage page, not just its logo: it also serves tools.svg, which three boards
  // (Petco, Walmart, otis) returned in one batch.
  /community\.workday\.com\/themes\/custom\/outage_page/i,
  /greenhouse\.io\/embed/i,
  /ashbyprd.*apple-touch/i,
  /gstatic\.com\/faviconV2/i,
  /bamboohr\.com\/media/i,
  /recruitee\.com\/assets/i,
  /icims\.com\/.*favicon/i,
  /teamtailor-cdn\.com\/.*default/i,
  /static\.zohocdn\.com/i,
  // A careers page behind SSO paints the identity provider's logo, not the company's.
  // Two of these reached a review page looking like ordinary marks; they sit below the
  // repeated-URL threshold because only a handful of boards per batch are login-walled.
  /aadcdn\.msftauth\.net/i,
  /login\.microsoftonline\.com/i,
  // Okta only, not Okta-hosted customer art: tenants upload their own mark for the login
  // page under /fs/bco/, and blanket-matching oktacdn flagged a real company logo as vendor.
  /okta(cdn)?\.com\/(?!fs\/bco\/)/i,
  // Same tenant-upload carve-out as Okta. OneLogin serves customer marks from two paths —
  // /images/brands/ and /images/account_branding/ — both under an opaque hashed filename.
  // Missing the second one flagged a real company logo (Global Prairie) as vendor art.
  /onelogin\.com\/(?!images\/(brands|account_branding)\/).*logo/i,
  /auth0\.com\/.*logo/i,
  // Domain marketplaces. A company whose site has lapsed serves the parking page's art,
  // which looks like an ordinary logo on a review card. The repeated-URL rule catches
  // these only when two land in the same batch — a lone one would sail through.
  /forsale\.godaddy\.com/i,
  /static\.hugedomains\.com/i,
  /img\.atom\.com/i,
  /forsale\.spaceship-cdn\.com/i,
  // Site-builder defaults. A company that never replaced the starter mark serves the
  // builder's own art, which looks like an ordinary logo on a card. Same shape as the
  // domain marketplaces: caught so far only when two landed in one batch.
  /assets\.squarespace\.com\/universal\//i,
  /static\.parastorage\.com\/.*pfavico/i,
];

function isVendor(url) {
  return VENDOR_PATTERNS.some(re => re.test(url || ''));
}

// A signed URL is correct in review and dead within days. Rippling serves its logos from
// CloudFront with roughly a 7-day TTL, and 2,203 companies already carry one that expired
// on 2026-08-05 and now 403s. Capturing these is worse than capturing nothing: the review
// page shows a real logo, and the site shows a broken image a week later.
const EXPIRING = /[?&](Expires|X-Amz-Expires|Signature|X-Amz-Signature|Key-Pair-Id)=/i;
function isExpiring(url) {
  return EXPIRING.test(String(url || ''));
}

// Types the scraper is confident about; favicon/og-image are guesses worth eyeballing.
const HIGH_CONFIDENCE = new Set(['img-logo', 'inline-svg']);

module.exports = {
  STATE_DIR, PROCESSED, BATCH_JSON, BATCH_CSV, SCRAPED_CSV, REVIEW_JSON, PREVIEW_HTML,
  databaseUrl, makePool, q, readProcessed, appendProcessed, isVendor, isExpiring, HIGH_CONFIDENCE,
};
