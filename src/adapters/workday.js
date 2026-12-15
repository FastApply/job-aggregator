const logger = require('../logger');
const { WORKDAY_SITES } = require('./workday-sites');
const { withCountry } = require('../utils/place-country');
const { workdayListingTooOld } = require('../utils/board-age');

// Common Workday instances first (covers ~80% of tenants), then the higher-numbered
// pods (wd10x/wd50x) seen across the company set. discoverConfig() tries these in
// order and stops at the first that resolves, so ordering keeps the common case fast.
//
// 107 was absent until 2026-08-10, which made tp (TP-ICAP) undiscoverable no matter what its
// robots.txt said — the pod was simply never probed.
const WD_NUMBERS = [1, 2, 3, 5, 10, 12, 102, 103, 105, 107, 108, 115, 501, 502, 503, 504];
const PAGE_SIZE = 20;
const DETAIL_BATCH_SIZE = 3;

/**
 * The Workday brake: shared by EVERY Workday request in the process (list pages, details, the
 * department facets and the discovery probes), with its pause kept per Workday host, i.e. per
 * tenant site (`dexus.wd3.myworkdayjobs.com`).
 *
 * WHY PER HOST. Workday throttles per tenant site, not per caller. Measured 2026-12-04 from one IP:
 * ten different tenants probed once each gave 6 x 200 and 4 x 429, and the same tenant flips
 * between 200 and 429 minute to minute (ryder 429 then 200; dexus 200 then 429). The brake used to
 * be process-wide: the first tenant's 429 paused every Workday request 60s, 120s, 240s, and every
 * crawl in the process hit the crawler's fetch timeout. One throttled tenant must not freeze the
 * others.
 *
 * WHY A BRAKE AT ALL. Each request used to ride out its own 429 with up to 5 retries (~60s), so a
 * throttled window had every crawl slot hammering Workday on its own schedule. On 2026-12-04 5,373
 * active Workday boards had been claimed within two days yet returned nothing; 1.85M of their live
 * jobs had gone unseen for a median 19 days.
 *
 * WHAT IT DOES.
 *  - A 429/503 pauses requests to THAT host only: for Retry-After when Workday sends one (at most
 *    15 min), otherwise for an escalating delay (15s, doubling per consecutive throttle of that
 *    host, at most 15 min). A non-throttled answer from the host resets its escalation. Answers to
 *    requests fired before the host's pause began neither escalate it again nor reset it.
 *  - Give up fast: a request whose host is paused for longer than WORKDAY_MAX_WAIT_MS is not fired
 *    and holds no in-flight slot; it throws "Workday throttled ...", so the crawler records
 *    `error:throttled` and backs that board off (30 min, 1 h, ...) instead of sitting out the
 *    pause until its own fetch timeout. Shorter pauses are waited out, without holding a slot.
 *  - At most WORKDAY_MAX_INFLIGHT Workday requests are in flight at once, across all hosts.
 *
 * ENV. WORKDAY_MAX_INFLIGHT (default 4): process-wide in-flight cap. WORKDAY_MAX_WAIT_MS (default
 * 20000): the longest host pause a request will wait out before giving up as throttled.
 *
 * Exported as _brake so tests can reset it and drive it with a fake clock.
 */
const WORKDAY_MAX_INFLIGHT = Math.max(1, parseInt(process.env.WORKDAY_MAX_INFLIGHT || '4', 10) || 4);
const WORKDAY_MAX_WAIT_MS = (() => {
  const n = parseInt(process.env.WORKDAY_MAX_WAIT_MS || '20000', 10);
  return Number.isFinite(n) && n >= 0 ? n : 20000;
})();
const BRAKE_BASE_MS = 15000;
const BRAKE_MAX_MS = 15 * 60000;
const BRAKE_HOSTS_PRUNE_AT = 5000; // host entries kept before stale ones are dropped
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry-After in ms: delta-seconds or an HTTP date. null when absent or not positive.
function retryAfterMs(header, now) {
  if (header == null || header === '') return null;
  const s = Number(header);
  if (Number.isFinite(s)) return s > 0 ? s * 1000 : null;
  const at = Date.parse(header);
  return Number.isFinite(at) && at > now ? at - now : null;
}

// The brake key: the URL's host (one Workday tenant site on one pod).
function hostOf(url) {
  try { return new URL(String(url)).host; } catch { return ''; }
}

const _brake = {
  now: () => Date.now(),
  sleep: realSleep,
  maxInflight: WORKDAY_MAX_INFLIGHT,
  maxWaitMs: WORKDAY_MAX_WAIT_MS,
  // host -> { pausedUntil, pausedAt (when the current pause began), throttles (escalation step) }
  hosts: new Map(),
  inflight: 0,
  peakInflight: 0,
  queue: [],

  reset({ now, sleep, maxInflight, maxWaitMs } = {}) {
    this.now = now || (() => Date.now());
    this.sleep = sleep || realSleep;
    this.maxInflight = maxInflight || WORKDAY_MAX_INFLIGHT;
    this.maxWaitMs = maxWaitMs != null ? maxWaitMs : WORKDAY_MAX_WAIT_MS;
    this.hosts = new Map();
    this.inflight = 0;
    this.peakInflight = 0;
    this.queue = [];
  },

  async acquire() {
    if (this.inflight < this.maxInflight) {
      this.inflight++;
      if (this.inflight > this.peakInflight) this.peakInflight = this.inflight;
      return;
    }
    await new Promise((r) => this.queue.push(r)); // the releasing request hands its slot over
  },

  release() {
    const next = this.queue.shift();
    if (next) next();
    else this.inflight--;
  },

  hostState(host) {
    let h = this.hosts.get(host);
    if (!h) {
      if (this.hosts.size >= BRAKE_HOSTS_PRUNE_AT) this.prune();
      h = { pausedUntil: 0, pausedAt: -Infinity, throttles: 0 };
      this.hosts.set(host, h);
    }
    return h;
  },

  // Drop hosts whose pause ended long enough ago that their escalation no longer matters.
  prune() {
    const cutoff = this.now() - BRAKE_MAX_MS;
    for (const [host, h] of this.hosts) if (h.pausedUntil < cutoff) this.hosts.delete(host);
  },

  // How long `host` is still paused, in ms (0 when it is not).
  pauseLeft(host) {
    const h = this.hosts.get(host);
    return h ? Math.max(0, h.pausedUntil - this.now()) : 0;
  },

  async waitClear(host) {
    for (let d = this.pauseLeft(host); d > 0; d = this.pauseLeft(host)) {
      await this.sleep(d);
    }
  },

  // A 429/503 came back from `host` for a request fired at `firedAt`. Returns how long the host's
  // pause now holds. A request fired at or before the moment the pause began cannot have waited
  // for it, so its answer is stale.
  onThrottle(res, host, firedAt = this.now()) {
    const h = this.hostState(host);
    const t = this.now();
    const ra = retryAfterMs(res && res.headers ? res.headers.get('retry-after') : null, t);
    // Fired before the host's current pause began, or answered while it holds with nothing new to
    // say: that throttle is already accounted for. A Retry-After may still lengthen the pause.
    if (firedAt <= h.pausedAt || (t < h.pausedUntil && ra == null)) {
      if (ra != null) h.pausedUntil = Math.max(h.pausedUntil, t + Math.min(ra, BRAKE_MAX_MS));
      return Math.max(0, h.pausedUntil - t);
    }
    const wait = Math.min(ra != null ? ra : BRAKE_BASE_MS * 2 ** h.throttles, BRAKE_MAX_MS);
    h.throttles++;
    if (t + wait > h.pausedUntil) {
      if (t >= h.pausedUntil) {
        logger.warn({ host, status: res && res.status, waitMs: wait, step: h.throttles }, 'Workday throttled: pausing this Workday host');
        h.pausedAt = t;
      }
      h.pausedUntil = t + wait;
    }
    return h.pausedUntil - t;
  },

  // A non-throttled answer from `host`: its escalation starts over, unless the request was fired
  // before the host's current pause began (it says nothing about the host since then).
  onAnswer(host, firedAt = this.now()) {
    const h = this.hosts.get(host);
    if (!h || firedAt <= h.pausedAt) return;
    h.throttles = 0;
    if (h.pausedUntil <= this.now()) this.hosts.delete(host);
  },
};

const isThrottle = (res) => res.status === 429 || res.status === 503;

function requestSignal(timeoutMs, signal) {
  const t = AbortSignal.timeout(timeoutMs);
  if (!signal) return t;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([t, signal]) : t;
}

function abortedError() {
  return new Error('Workday crawl aborted (crawler timeout)');
}

function hostPausedError(host, left, url) {
  return new Error(`Workday throttled (${host} paused ${Math.ceil(left / 1000)}s, over WORKDAY_MAX_WAIT_MS) ${String(url).slice(0, 80)}`);
}

/**
 * One Workday request through the brake: waits out a short pause on its host, takes an in-flight
 * slot, then fires. If the host is paused for longer than WORKDAY_MAX_WAIT_MS -- checked before
 * taking a slot and again once it has one -- it throws "Workday throttled ..." without firing and
 * without keeping the slot. A pause on the host never holds a slot, so it cannot slow other
 * hosts. The timeout starts when the request is actually sent, not while it queues. `signal` is
 * the crawl's own abort (the crawler gave up on it), checked before firing so an abandoned crawl
 * stops spending Workday's patience.
 */
async function wdRequest(url, init = {}, { timeoutMs = 15000, signal } = {}) {
  const host = hostOf(url);
  for (;;) {
    if (signal && signal.aborted) throw abortedError();
    let left = _brake.pauseLeft(host);
    if (left > _brake.maxWaitMs) throw hostPausedError(host, left, url);
    await _brake.waitClear(host);
    if (signal && signal.aborted) throw abortedError();
    await _brake.acquire();
    left = _brake.pauseLeft(host);
    if (left > 0) {
      // The host was paused while this request queued for a slot: hand the slot back, then wait
      // the pause out (or give up on it) like any other request to this host.
      _brake.release();
      if (left > _brake.maxWaitMs) throw hostPausedError(host, left, url);
      continue;
    }
    try {
      if (signal && signal.aborted) throw abortedError();
      const firedAt = _brake.now();
      const res = await fetch(url, { ...init, signal: requestSignal(timeoutMs, signal) });
      if (isThrottle(res)) _brake.onThrottle(res, host, firedAt);
      else _brake.onAnswer(host, firedAt);
      return res;
    } finally {
      _brake.release();
    }
  }
}

/**
 * fetch() that rides out Workday's rate limiting instead of failing the tenant on it.
 *
 * A large tenant costs thousands of requests -- ~250 list pages plus one detail fetch per
 * posting -- and Workday answers a burst of those with HTTP 429. Every fetch here used to treat
 * any non-2xx as fatal, so the FIRST 429 threw, the tenant was marked failed, and all the work
 * already done was thrown away. Measured 2026-09-15: the two local workday crawlers logged 1,149
 * x 429 against 16,515 successful syncs, and the 11 largest tenants in the corpus (cvshealth
 * 19,402 jobs, ccf 2,087, jll 2,000, ...) held ZERO rows while a plain curl to each returned its
 * full count -- we were being throttled by our own volume, then blaming the tenant.
 *
 * A 429/503 pauses the request's host (the brake above). If that pause is short (at most
 * WORKDAY_MAX_WAIT_MS) the request waits it out and retries, at most `retries` times (2; the brake
 * does the waiting, so more retries only add load). Out of retries, or facing a longer pause, it
 * throws "Workday throttled ..." at once so the crawler classes the crawl as throttled and backs
 * the board off instead of timing out. Anything else is returned to the caller untouched so a real
 * 404 still counts as a board miss. Detail fetches pass retries=1: one posting's body is not worth
 * a long wait, and the caller already tolerates a null.
 */
async function wdFetch(url, init, retries = 2, { timeoutMs = 15000, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await wdRequest(url, init, { timeoutMs, signal });
    if (!isThrottle(res)) return res;
    const host = hostOf(url);
    const left = _brake.pauseLeft(host);
    logger.debug({ url: url.slice(0, 80), status: res.status, attempt, pauseMs: left }, 'Workday backoff');
    if (attempt >= retries || left > _brake.maxWaitMs) {
      throw new Error(`Workday throttled (HTTP ${res.status} after ${attempt + 1} attempts, ${host} paused ${Math.ceil(left / 1000)}s) ${url.slice(0, 80)}`);
    }
  }
}

/**
 * Resolve the Workday pod number and career site slug(s) for a tenant.
 *
 * Known tenants come from workday-sites.js and cost no requests. Everything else falls back to
 * probing robots.txt across every pod, which is both slow (up to 16 requests) and unreliable:
 * a tenant serving no robots.txt, or one with no Sitemap line, is indistinguishable from a
 * tenant that does not exist, and gets written off as "could not discover config".
 *
 * Returns { wdNum, siteSlug, sites } — siteSlug is kept for callers that only handle one site
 * (backfill-descriptions.js), sites is the full list for fetchJobs to merge across.
 */
async function discoverConfig(slug, { retryDelays = [2000, 4000], signal } = {}) {
  const known = WORKDAY_SITES[String(slug || '').toLowerCase()];
  if (known && known.sites.length) {
    return { wdNum: known.wdNum, siteSlug: known.sites[0], sites: known.sites };
  }

  // A probe that ends in 429/503 or a timeout has not told us the tenant is absent from that pod,
  // only that Workday did not answer. These probes used plain fetch and moved on, so a burst of
  // throttling made every pod look empty and a healthy tenant was written off. Measured
  // 2026-09-26/27: 1,516 tenants failed in 24h at worker CONCURRENCY=20; re-crawled by hand, 4 of 5
  // sampled "failed" tenants were live (dssmith 217 jobs, blackberryfarm 54, pax8inc and
  // halifaxhealth 5,000 each).
  //
  // Every probe goes through the Workday brake (wdRequest): a throttled probe pauses that pod's host
  // (each pod is its own host), and a probe into a host paused for long gives up at once and counts
  // as inconclusive rather than as a miss.
  let inconclusive = false;
  for (const wd of WD_NUMBERS) {
    const url = `https://${slug}.wd${wd}.myworkdayjobs.com/robots.txt`;
    if (signal && signal.aborted) throw abortedError();
    try {
      let res;
      for (let attempt = 0; ; attempt++) {
        res = await wdRequest(url, {}, { timeoutMs: 5000, signal });
        if (!isThrottle(res) || attempt >= retryDelays.length) break;
        if (retryDelays[attempt]) await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      }
      if (res.status === 429 || res.status === 503) { inconclusive = true; continue; }
      if (!res.ok) continue;
      const text = await res.text();
      const match = text.match(/Sitemap:.*myworkdayjobs\.com\/([^/\s]+)/);
      if (match) {
        return { wdNum: wd, siteSlug: match[1], sites: [match[1]] };
      }
    } catch {
      inconclusive = true; // timeout or network error: this pod is unknown, not empty
    }
  }
  // Every pod answered and none had the tenant: a real miss. Otherwise say so, so the caller
  // retries later instead of counting it against the tenant.
  if (inconclusive) throw new Error(`Workday: discovery throttled for ${slug}, retry later`);
  return null;
}

// Pod and career-site slug from a stored careers URL, e.g.
//   https://halifaxhealth.wd12.myworkdayjobs.com/en-US/HalifaxHealth -> { wdNum: 12, site: HalifaxHealth }
// Many company rows carry exactly this, yet discovery ignored it and guessed.
const CAREER_URL_RE = /^https?:\/\/([a-z0-9-]+)\.wd(\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[a-z]{2}\/)?([^/?#]+)/i;
function configFromCareerUrl(slug, careerUrl) {
  const m = String(careerUrl || '').match(CAREER_URL_RE);
  if (!m || m[1].toLowerCase() !== String(slug || '').toLowerCase()) return null;
  const site = decodeURIComponent(m[3]);
  if (!site || /^(wday|login|job|details)$/i.test(site)) return null;
  return { wdNum: Number(m[2]), siteSlug: site, sites: [site] };
}

// A discovery miss is only permanent once it repeats. The crawler keeps the count in the
// company's error_message ("... (miss 2/5)") and retires the tenant on the last one.
const DISCOVERY_MISS_LIMIT = 5;
function discoveryMissOutcome(prevErrorMessage, errMessage) {
  const prev = /\(miss (\d+)\/\d+\)/.exec(prevErrorMessage || '');
  const misses = (prev ? Number(prev[1]) : 0) + 1;
  return {
    misses,
    retire: misses >= DISCOVERY_MISS_LIMIT,
    message: `${String(errMessage).slice(0, 170)} (miss ${misses}/${DISCOVERY_MISS_LIMIT})`,
  };
}

/**
 * Fetch job detail for a single posting.
 */
async function fetchJobDetail(baseUrl, externalPath, signal) {
  try {
    const res = await wdFetch(`${baseUrl}${externalPath}`, {}, 1, { timeoutMs: 10000, signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// The list page names a posting with several offices only by their number ("4 Locations"), and
// the detail call is what gives the place. When that call failed the count went into `location`:
// 8,285 rows seen in the last two days, 11,641 live in all (2026-10-31). They match no location
// search, and First Apply could not tell that Constellation Brands' IT Product Manager, whose
// offices are in the US, was out of reach of a Canadian citizen. Null keeps the stored place.
const PLACE_COUNT = /^\s*\d+\s+locations?\s*$/i;

// The posting's own id. bulletFields[0] is the requisition number on most tenants, and every
// stored id has always been built from it -- but it is whatever the tenant chose to show first in
// the job list. On Shriners it is the shift ("Day Shift (United States of America)" for 264 of
// 329 postings), on Otis the office address. Used as the id, every posting sharing that text
// collapsed into one row, each sync overwriting the last: Shriners kept 8 of 329, Otis 574 of
// 1,374, and 781 boards in prod held ids like "workday_Fixed Term (Fixed Term)" (2026-11-15).
//
// So the bullet is the id only when it looks like a requisition number: one token, letters,
// digits and _.- only, at least one digit, at most 40 characters. Every tenant whose bullet is a
// real requisition number keeps exactly the ids it has today. Otherwise the id is the suffix of
// the posting path (".../Physician-Assistant_JR101829" -> JR101829), which Workday makes unique
// per posting, and the whole path as a last resort.
const REQ_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,39}$/;
function isReqId(v) {
  return typeof v === 'string' && REQ_ID.test(v) && /\d/.test(v);
}

function jobIdOf(posting) {
  const bullet = posting?.bulletFields?.[0];
  if (isReqId(bullet)) return bullet;
  const m = String(posting?.externalPath || '').match(/_([A-Za-z0-9][A-Za-z0-9-]*)\/?$/);
  if (m) return m[1];
  return posting?.externalPath || null;
}

// The stored external_id of a list posting. Built from list data alone (jobIdOf reads only
// bulletFields and externalPath), so a posting whose detail is fetched and one only marked seen
// get the very same id: if they ever differed, a seen-only posting would match no stored row, go
// unrefreshed, and be retired by the absence counter while still live.
function externalIdOf(posting) {
  return `workday_${jobIdOf(posting) || posting?.externalPath}`;
}

function placeOf(detail, posting) {
  // The detail's own country field, when the place text names none ("PARIS", "Copenhagen"):
  // without it the posting was in no country search (place-country.js). The requisition's
  // alpha-2 code is used only when it is the same country the posting names.
  if (detail?.location) {
    const name = detail.country?.descriptor;
    const req = detail.jobRequisitionLocation?.country;
    const code = req?.alpha2Code && (!name || req.descriptor === name) ? req.alpha2Code : null;
    return withCountry(detail.location, { code, name });
  }
  const listed = posting?.locationsText;
  return listed && !PLACE_COUNT.test(listed) ? listed : null;
}

// The posting's own work model: Workday's detail `remoteType` ("On-Site", "Remote", "Hybrid").
// It was dropped, so every Workday row was tagged from its text alone (extract.js), and an
// on-site posting whose text mentioned remote work sat in remote-only searches. Null when absent
// or unrecognised ("Flexible"), which keeps the text reading and the stored tag.
//
// A remote type that says no is on-site, and part remote is hybrid. "Not Remote" (Brambles'
// Operations Supervisor in Wilmington, MA), "Remote work is not available" and "Partially Remote"
// were all stored remote, because the word "remote" is in them: they sat in remote-only searches
// and were refused there for the office they name (supply loop 2026-11-20: 8 of 27 sampled
// remote-stored Workday rows that carry a remoteType).
const REMOTE_TYPE_NO =
  /\b(?:not|non|no)\s?remote\b|\bremote\b.*\b(?:not|never)\s+(?:available|allowed|offered|permitted|possible|eligible|an\s+option)\b/;
const REMOTE_TYPE_PART = /\b(?:partial(?:ly)?|partly|part|semi)\s?remote\b|\bremote\s+partial(?:ly)?\b/;
function workModelOf(detail) {
  const t = String(detail?.remoteType || '').toLowerCase().replace(/[_\-\s]+/g, ' ').trim();
  if (REMOTE_TYPE_NO.test(t)) return 'onsite';
  if (/\bhybrid\b/.test(t)) return 'hybrid'; // before remote: "Remote/Hybrid" is hybrid
  if (REMOTE_TYPE_PART.test(t)) return 'hybrid';
  if (/\bremote\b|^virtual$/.test(t)) return 'remote';
  if (/\bon ?site\b|\bin office\b|\bin person\b|^(?:office|site|office based|site based)$/.test(t)) return 'onsite';
  return null;
}

/**
 * Extract salary from job description HTML if present.
 */
function extractSalary(description) {
  if (!description) return {};
  const match = description.match(
    /\$([\d,]+(?:\.\d{2})?)\s*[-–]\s*\$([\d,]+(?:\.\d{2})?)|(?:base[^.]*?)([\d,]+(?:\.\d{2})?)\s*(USD|CAD|GBP|EUR)\s*[-–]\s*([\d,]+(?:\.\d{2})?)\s*(USD|CAD|GBP|EUR)/i
  );
  if (match) {
    if (match[1] && match[2]) {
      const min = parseInt(match[1].replace(/,/g, ''), 10);
      const max = parseInt(match[2].replace(/,/g, ''), 10);
      if (min >= 10000 && max >= 10000 && max < 10000000) {
        return { salary_min: String(min), salary_max: String(max), salary_currency: 'USD' };
      }
    }
    if (match[3] && match[5]) {
      const min = parseInt(match[3].replace(/,/g, ''), 10);
      const max = parseInt(match[5].replace(/,/g, ''), 10);
      if (min >= 10000 && max >= 10000 && max < 10000000) {
        return { salary_min: String(min), salary_max: String(max), salary_currency: match[4] || match[6] || 'USD' };
      }
    }
  }
  return {};
}

/**
 * Build department map by querying each jobFamilyGroup facet.
 * Returns Map<externalPath, departmentName>.
 */
async function buildDeptMap(baseUrl, facets, signal) {
  const deptMap = new Map();
  const catFacet = (facets || []).find(f => f.facetParameter === 'jobFamilyGroup');
  if (!catFacet || !catFacet.values || catFacet.values.length === 0) return deptMap;

  for (const cat of catFacet.values) {
    let catOffset = 0;
    while (catOffset < cat.count + PAGE_SIZE) {
      try {
        // Through the brake, no retries: a throttled facet page only costs a department name.
        const res = await wdFetch(`${baseUrl}/jobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            appliedFacets: { jobFamilyGroup: [cat.id] },
            limit: PAGE_SIZE, offset: catOffset, searchText: '',
          }),
        }, 0, { timeoutMs: 10000, signal });
        if (!res.ok) break;
        const data = await res.json();
        const jobs = data.jobPostings || [];
        if (jobs.length === 0) break;
        for (const p of jobs) deptMap.set(p.externalPath, cat.descriptor);
        catOffset += PAGE_SIZE;
        if (jobs.length < PAGE_SIZE) break;
      } catch { break; }
    }
  }

  return deptMap;
}

/**
 * Fetch all jobs from a Workday tenant (every career site it runs).
 *
 * opts.describedIds: external_ids this company already holds live WITH a description (a Set or an
 *   array; crawl-companies-local passes it, see wantsStoredState). A listed posting in it gets no
 *   detail request: it comes back as a presence-only `{ external_id, seenOnly: true }`, which
 *   syncForCompany only marks seen. Every other posting is read in full, as before. Without it
 *   (the BullMQ sync worker, demand crawls) every posting is read in full, exactly as before.
 *
 * WHY. Every crawl fetched one detail page per posting, ~700k requests per pass over ~6,400
 * Workday boards, for postings whose text was already stored. Workday throttles per tenant site,
 * so those re-reads are what drove the 429s and crawler timeouts behind 1.85M Workday jobs going
 * unseen for ~19 days (2026-12-04). A pass now costs the list pages (plus department facet pages)
 * and one detail per NEW posting.
 */
async function fetchJobs(clientname, { careerUrl, signal, describedIds } = {}) {
  const described = describedIds
    ? (describedIds instanceof Set ? describedIds : new Set(describedIds))
    : null;
  // Coordinates already on the company row beat guessing. If they are stale (site renamed, pod
  // moved) the fetch fails and we fall through to discovery as before.
  if (!WORKDAY_SITES[String(clientname || '').toLowerCase()]) {
    const fromUrl = configFromCareerUrl(clientname, careerUrl);
    if (fromUrl) {
      try {
        return await fetchSiteJobs(clientname, fromUrl.wdNum, fromUrl.siteSlug, signal, described);
      } catch (err) {
        // Throttled or abandoned is not "stale coordinates": probing 16 pods into a throttled
        // Workday would only deepen the block.
        if (/^Workday (throttled|crawl aborted)/.test(err.message)) throw err;
        logger.warn({ slug: clientname, wdNum: fromUrl.wdNum, site: fromUrl.siteSlug, err: err.message },
          'Workday: career URL coordinates failed, falling back to discovery');
      }
    }
  }

  const config = await discoverConfig(clientname, { signal });
  if (!config) throw new Error(`Workday: could not discover config for ${clientname}`);

  const { wdNum } = config;
  const sites = config.sites && config.sites.length ? config.sites : [config.siteSlug];

  // A tenant can run several career sites — relx runs four (relx, LexisNexisLegal,
  // ReedExhibitions, ElsevierJobs) — and a posting normally lives on exactly one of them, so
  // fetching only the first would silently drop the rest of the company's jobs.
  //
  // One site failing must not lose the others: a dead or renamed site is common on multi-site
  // tenants. Collect what works and only throw if every site failed, so the company keeps the
  // jobs it does have rather than being marked failed wholesale.
  if (sites.length > 1) {
    const merged = new Map();
    let meta = null;
    let anyCapped = false;
    const failures = [];

    for (const site of sites) {
      try {
        const res = await fetchSiteJobs(clientname, wdNum, site, signal, described);
        for (const job of res.jobs) {
          if (!merged.has(job.external_id)) merged.set(job.external_id, job);
        }
        if (!meta) meta = res.meta;
        if (res.meta && res.meta.capped) anyCapped = true;
      } catch (err) {
        failures.push(`${site}: ${err.message}`);
      }
    }

    if (!merged.size && failures.length === sites.length) {
      throw new Error(`Workday: all ${sites.length} sites failed for ${clientname} — ${failures.join('; ')}`);
    }
    if (failures.length) {
      logger.warn({ slug: clientname, failures }, 'Workday: some sites failed, keeping the rest');
    }
    logger.info({ slug: clientname, wdNum, sites: sites.length, fetched: merged.size },
      'Workday multi-site fetch complete');
    // A failed or truncated site leaves part of the company out of `merged`; the absence counter
    // must not read those jobs as closed (see syncForCompany).
    return { jobs: [...merged.values()], meta: { ...(meta || {}), capped: anyCapped || failures.length > 0 } };
  }

  return fetchSiteJobs(clientname, wdNum, sites[0], signal, described);
}

/**
 * Fetch every job from ONE Workday career site. `described` (a Set of external_ids, or null): see
 * fetchJobs; with null every posting gets its detail request, as it always has.
 */
async function fetchSiteJobs(clientname, wdNum, siteSlug, signal, described = null) {
  const baseUrl = `https://${clientname}.wd${wdNum}.myworkdayjobs.com/wday/cxs/${clientname}/${siteSlug}`;

  // Step 1: First request — get postings + facets
  const firstRes = await wdFetch(`${baseUrl}/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appliedFacets: {}, limit: PAGE_SIZE, offset: 0, searchText: '' }),
  }, undefined, { timeoutMs: 15000, signal });
  if (!firstRes.ok) throw new Error(`Workday HTTP ${firstRes.status}`);
  const firstData = await firstRes.json();

  // Step 2: Build department map from facets
  const deptMap = await buildDeptMap(baseUrl, firstData.facets, signal);
  if (deptMap.size > 0) {
    logger.debug({ slug: clientname, mapped: deptMap.size }, 'Workday dept map built');
  }

  // Step 3: Collect all postings
  const postings = [...(firstData.jobPostings || [])];

  if (postings.length >= PAGE_SIZE) {
    let offset = PAGE_SIZE;
    while (offset < 5000) {
      const res = await wdFetch(`${baseUrl}/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appliedFacets: {}, limit: PAGE_SIZE, offset, searchText: '' }),
      }, undefined, { timeoutMs: 15000, signal });
      if (!res.ok) throw new Error(`Workday HTTP ${res.status}`);
      const data = await res.json();
      const page = data.jobPostings || [];
      if (page.length === 0) break;
      postings.push(...page);
      offset += PAGE_SIZE;
      if (page.length < PAGE_SIZE) break;
    }
  }

  // Step 4: Fetch details in batches -- only for postings not already stored with text. The rest
  // are presence-only records; the batches (and the pause between them) cover only the postings
  // read, so a board with nothing new costs no detail request and no sleep. Without `described`
  // every posting is read, in the same batches as before.
  const isKnown = (p) => !!described && described.has(externalIdOf(p));
  // Nor for a posting listed "Posted 30+ Days Ago": the board shows 30 days (utils/board-age.js), so
  // its text would never be shown. It comes back presence-only like a known one, which keeps a
  // stored row's last_seen_at true and stores nothing new.
  const toRead = postings.filter((p) => !isKnown(p) && !workdayListingTooOld(p.postedOn));
  const detailOf = new Map(); // posting -> detail JSON (or null when the call failed)
  for (let i = 0; i < toRead.length; i += DETAIL_BATCH_SIZE) {
    if (signal && signal.aborted) throw abortedError();
    const batch = toRead.slice(i, i + DETAIL_BATCH_SIZE);
    const details = await Promise.all(
      batch.map(p => fetchJobDetail(baseUrl, p.externalPath, signal))
    );
    batch.forEach((p, j) => detailOf.set(p, details[j]));

    if (i + DETAIL_BATCH_SIZE < toRead.length) {
      await new Promise(r => setTimeout(r, 300));
    }
  }

  // Jobs in listing order, as before (syncForCompany keeps the last of a duplicated id).
  const jobs = [];
  let companyName = null;
  let seenOnly = 0;
  for (const posting of postings) {
    if (!detailOf.has(posting)) {
      jobs.push({ external_id: externalIdOf(posting), seenOnly: true });
      seenOnly++;
      continue;
    }
    const raw = detailOf.get(posting);
    const detail = raw?.jobPostingInfo || null;
    const description = detail?.jobDescription || null;
    const salary = extractSalary(description);

    if (!companyName && raw?.hiringOrganization?.name) {
      companyName = raw.hiringOrganization.name;
    }

    jobs.push({
      external_id: externalIdOf(posting),
      title: posting.title,
      department: deptMap.get(posting.externalPath) || null,
      location: placeOf(detail, posting),
      workplace_type: workModelOf(detail),
      employment_type: detail?.timeType || null,
      salary_min: salary.salary_min || null,
      salary_max: salary.salary_max || null,
      salary_currency: salary.salary_currency || null,
      salary_interval: null,
      description,
      url: detail?.externalUrl || `https://${clientname}.wd${wdNum}.myworkdayjobs.com/${siteSlug}${posting.externalPath}`,
      posted_at: detail?.startDate || null,
      raw_data: posting,
    });
  }

  const tooOld = postings.filter((p) => !isKnown(p) && workdayListingTooOld(p.postedOn)).length;
  logger.info({ slug: clientname, wdNum, siteSlug, fetched: jobs.length - seenOnly, seenOnly, tooOld, depts: deptMap.size }, 'Workday fetch complete');

  const logoUrl = `https://${clientname}.wd${wdNum}.myworkdayjobs.com/${siteSlug}/assets/logo`;

  // Short of what Workday says the site holds — the 5,000 paging ceiling above, or a total that grew
  // mid-crawl. Flagged so the absence counter does not retire the jobs this crawl could not reach:
  // a completed crawl of oreillyauto (18,895 listed) would otherwise have counted 13,895 live jobs
  // missing on every sync and retired them after three.
  const listed = Number(firstData.total);
  const capped = Number.isFinite(listed) && listed > postings.length;
  if (capped) logger.info({ slug: clientname, siteSlug, listed, collected: postings.length }, 'Workday: site larger than one crawl collects — marked partial');

  return { jobs, meta: { companyName, logoUrl, capped } };
}

// crawl-companies-local passes opts.describedIds (see fetchJobs) for adapters that set this.
const wantsStoredState = true;

module.exports = { fetchJobs, wantsStoredState, externalIdOf, discoverConfig, wdFetch, wdRequest, _brake, WORKDAY_MAX_INFLIGHT, WORKDAY_MAX_WAIT_MS, BRAKE_BASE_MS, BRAKE_MAX_MS, configFromCareerUrl, discoveryMissOutcome, DISCOVERY_MISS_LIMIT, placeOf, workModelOf, PLACE_COUNT, jobIdOf, isReqId };
