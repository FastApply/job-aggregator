const logger = require('../logger');
const { WORKDAY_SITES } = require('./workday-sites');
const { withCountry } = require('../utils/place-country');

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
 * The Workday brake: one per process, shared by EVERY Workday request (list pages, details, the
 * department facets and the discovery probe).
 *
 * WHY. Workday throttles by caller, not by tenant. Each request used to ride out its own 429 with
 * up to 5 retries (~60s), so a throttled window had every crawl slot hammering Workday on its own
 * schedule, the crawl timed out, and the board was re-due in ten minutes to do it again. On
 * 2026-12-04 5,373 active Workday boards had been claimed within two days yet returned nothing;
 * 1.85M of their live jobs had gone unseen for a median 19 days.
 *
 * Now a 429/503 pauses every Workday request in the process: for Retry-After when Workday sends
 * one (at most 15 min), otherwise for an escalating delay (60s, doubling per consecutive throttle,
 * at most 15 min). A non-throttled answer resets the escalation. Answers to requests fired before
 * the pause began do not escalate it again. On top of that at most WORKDAY_MAX_INFLIGHT (default 4)
 * Workday requests are in flight at once.
 *
 * Exported as _brake so tests can reset it and drive it with a fake clock.
 */
const WORKDAY_MAX_INFLIGHT = Math.max(1, parseInt(process.env.WORKDAY_MAX_INFLIGHT || '4', 10) || 4);
const BRAKE_BASE_MS = 60000;
const BRAKE_MAX_MS = 15 * 60000;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry-After in ms: delta-seconds or an HTTP date. null when absent or not positive.
function retryAfterMs(header, now) {
  if (header == null || header === '') return null;
  const s = Number(header);
  if (Number.isFinite(s)) return s > 0 ? s * 1000 : null;
  const at = Date.parse(header);
  return Number.isFinite(at) && at > now ? at - now : null;
}

const _brake = {
  now: () => Date.now(),
  sleep: realSleep,
  maxInflight: WORKDAY_MAX_INFLIGHT,
  pausedUntil: 0,
  throttles: 0, // consecutive throttled answers: the escalation step
  inflight: 0,
  peakInflight: 0,
  queue: [],

  reset({ now, sleep, maxInflight } = {}) {
    this.now = now || (() => Date.now());
    this.sleep = sleep || realSleep;
    this.maxInflight = maxInflight || WORKDAY_MAX_INFLIGHT;
    this.pausedUntil = 0;
    this.throttles = 0;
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

  async waitClear() {
    for (let d = this.pausedUntil - this.now(); d > 0; d = this.pausedUntil - this.now()) {
      await this.sleep(d);
    }
  },

  // A 429/503 came back. Returns how long the brake now holds.
  onThrottle(res) {
    const t = this.now();
    const ra = retryAfterMs(res && res.headers ? res.headers.get('retry-after') : null, t);
    if (t < this.pausedUntil && ra == null) return this.pausedUntil - t; // already braking
    const wait = Math.min(ra != null ? ra : BRAKE_BASE_MS * 2 ** this.throttles, BRAKE_MAX_MS);
    this.throttles++;
    if (t + wait > this.pausedUntil) {
      if (t >= this.pausedUntil) logger.warn({ status: res && res.status, waitMs: wait, step: this.throttles }, 'Workday throttled: pausing every Workday request');
      this.pausedUntil = t + wait;
    }
    return this.pausedUntil - t;
  },

  onAnswer() { this.throttles = 0; },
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

/**
 * One Workday request through the brake: waits for a slot and for any pause, then fires. The
 * timeout starts when the request is actually sent, not while it queues. `signal` is the crawl's
 * own abort (the crawler gave up on it), checked before firing so an abandoned crawl stops
 * spending Workday's patience.
 */
async function wdRequest(url, init = {}, { timeoutMs = 15000, signal } = {}) {
  if (signal && signal.aborted) throw abortedError();
  await _brake.acquire();
  try {
    await _brake.waitClear();
    if (signal && signal.aborted) throw abortedError();
    const res = await fetch(url, { ...init, signal: requestSignal(timeoutMs, signal) });
    if (isThrottle(res)) _brake.onThrottle(res);
    else _brake.onAnswer();
    return res;
  } finally {
    _brake.release();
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
 * A 429/503 engages the process-wide brake above and the request retries once it lifts, at most
 * `retries` times (2; the brake does the waiting, so more retries only add load). Still throttled
 * after that, it throws "Workday throttled ..." so the crawler classes the crawl as throttled and
 * backs the board off. Anything else is returned to the caller untouched so a real 404 still
 * counts as a board miss. Detail fetches pass retries=1: one posting's body is not worth a long
 * wait, and the caller already tolerates a null.
 */
async function wdFetch(url, init, retries = 2, { timeoutMs = 15000, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await wdRequest(url, init, { timeoutMs, signal });
    if (!isThrottle(res)) return res;
    logger.debug({ url: url.slice(0, 80), status: res.status, attempt }, 'Workday backoff');
    if (attempt >= retries) {
      throw new Error(`Workday throttled (HTTP ${res.status} after ${attempt + 1} attempts) ${url.slice(0, 80)}`);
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
  // Every probe goes through the Workday brake (wdRequest), so a throttled probe pauses the whole
  // process's Workday traffic rather than only this tenant's next pod.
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
 * Fetch all jobs from a Workday career site with full details.
 */
async function fetchJobs(clientname, { careerUrl, signal } = {}) {
  // Coordinates already on the company row beat guessing. If they are stale (site renamed, pod
  // moved) the fetch fails and we fall through to discovery as before.
  if (!WORKDAY_SITES[String(clientname || '').toLowerCase()]) {
    const fromUrl = configFromCareerUrl(clientname, careerUrl);
    if (fromUrl) {
      try {
        return await fetchSiteJobs(clientname, fromUrl.wdNum, fromUrl.siteSlug, signal);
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
        const res = await fetchSiteJobs(clientname, wdNum, site, signal);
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

  return fetchSiteJobs(clientname, wdNum, sites[0], signal);
}

/** Fetch every job from ONE Workday career site. */
async function fetchSiteJobs(clientname, wdNum, siteSlug, signal) {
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

  // Step 4: Fetch details in batches
  const jobs = [];
  let companyName = null;

  for (let i = 0; i < postings.length; i += DETAIL_BATCH_SIZE) {
    if (signal && signal.aborted) throw abortedError();
    const batch = postings.slice(i, i + DETAIL_BATCH_SIZE);
    const details = await Promise.all(
      batch.map(p => fetchJobDetail(baseUrl, p.externalPath, signal))
    );

    if (i + DETAIL_BATCH_SIZE < postings.length) {
      await new Promise(r => setTimeout(r, 300));
    }

    for (let j = 0; j < batch.length; j++) {
      const posting = batch[j];
      const detail = details[j]?.jobPostingInfo || null;
      const jobReqId = jobIdOf(posting);
      const description = detail?.jobDescription || null;
      const salary = extractSalary(description);

      if (!companyName && details[j]?.hiringOrganization?.name) {
        companyName = details[j].hiringOrganization.name;
      }

      jobs.push({
        external_id: `workday_${jobReqId || posting.externalPath}`,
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
  }

  logger.info({ slug: clientname, wdNum, siteSlug, fetched: jobs.length, depts: deptMap.size }, 'Workday fetch complete');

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

module.exports = { fetchJobs, discoverConfig, wdFetch, wdRequest, _brake, WORKDAY_MAX_INFLIGHT, configFromCareerUrl, discoveryMissOutcome, DISCOVERY_MISS_LIMIT, placeOf, workModelOf, PLACE_COUNT, jobIdOf, isReqId };
