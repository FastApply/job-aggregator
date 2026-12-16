const logger = require('../logger');
const { parseTaleoDetail, cleanTitle, taleoCareerSite, parseSelectMindsPage } = require('../utils/taleo-page');
const { parseDdo, rowLocation } = require('./phenompeople');
const { placeWithRegion } = require('../utils/taleo-regions');

// Detail fetches are the whole cost of a Taleo sync: the sitemap yields job IDs only, so
// every job needs its own page for a title. At 3-wide with a 300ms sleep between batches a
// large board could not finish inside any sane timeout — and because Taleo only gets 2
// concurrent slots (it rate-limits), the biggest boards took both slots, never completed,
// never set last_synced_at, and so stayed "due" and were retried forever. 109 boards sat at
// zero syncs because two of them were livelocking the platform.
//
// Measured against one host: 24 details at concurrency 3 = 198ms/job, at 8 = 91ms/job, at
// 12 = 58ms/job, zero failures at any level. The 3-wide + sleep was costing ~10x for nothing.
// (Note the throttling that produced false "dead board" results is per-client across MANY
// hosts at once, not depth on a single host — so keep this per-board, and leave the
// platform-wide cap in ATS_MAX_CONCURRENT to bound total parallelism.)
const DETAIL_CONCURRENCY = parseInt(process.env.TALEO_DETAIL_CONCURRENCY || '10', 10);
// Hard ceiling on one board's detail phase. Whatever is fetched by the deadline is returned;
// the rest are skipped for this cycle rather than hanging the slot. A board too big to finish
// still makes progress every cycle because the start offset rotates (see fetchJobs).
const DETAIL_DEADLINE_MS = parseInt(process.env.TALEO_DETAIL_DEADLINE_MS || '120000', 10);
const MAX_PORTALS = parseInt(process.env.TALEO_MAX_PORTALS || '3', 10);

async function discoverPortals(company) {
  try {
    const res = await fetch(
      `https://${company}.taleo.net/careersection/sitemap.jss`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (!res.ok) return [];
    const xml = await res.text();
    const portals = [];
    const regex = /portalCode=([^&"'\s<]+)/g;
    let match;
    while ((match = regex.exec(xml)) !== null) {
      const code = decodeURIComponent(match[1]);
      if (!portals.includes(code)) portals.push(code);
    }
    return portals;
  } catch {
    return [];
  }
}

async function fetchJobsFromSitemap(company, portal) {
  try {
    const res = await fetch(
      `https://${company}.taleo.net/careersection/sitemap.jss?portalCode=${encodeURIComponent(portal)}&lang=en`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (!res.ok) return [];
    const xml = await res.text();
    const jobIds = [];
    const regex = /job=([^&"'\s<]+)/g;
    let match;
    while ((match = regex.exec(xml)) !== null) {
      if (!jobIds.includes(match[1])) jobIds.push(match[1]);
    }
    return jobIds;
  } catch {
    return [];
  }
}

// A Taleo page names its fields only through the page's own template; src/utils/taleo-page.js reads
// them (title, place, posting date) and explains how.
const MAX_HOPS = 5;

/**
 * GET a job page, following redirects by hand so the hops are known. Stops before a redirect to an
 * employer site's home page (taleoCareerSite): that page is not the posting.
 * Returns { ok, status, html, url, hops }.
 */
async function getPage(url) {
  const hops = [url];
  let current = url;
  // An unread body is cancelled: some Taleo hosts send a redirect with a body that claims gzip and
  // is not, which errors when the stream is left to finish.
  const drop = (res) => { try { res.body?.cancel().catch(() => {}); } catch { /* already closed */ } };
  for (let i = 0; i <= MAX_HOPS; i++) {
    const res = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!loc) {
      if (!res.ok) { drop(res); return { ok: false, status: res.status, html: '', url: current, hops }; }
      return { ok: true, status: res.status, html: await res.text(), url: current, hops };
    }
    drop(res);
    const next = new URL(loc, current);
    // Taleo sends some boards to an http:// address (SelectMinds: Arup, MD Anderson) that is
    // served over https too.
    if (next.protocol === 'http:') { next.protocol = 'https:'; if (next.port === '80') next.port = ''; }
    if (next.protocol !== 'https:') return { ok: false, status: res.status, html: '', url: current, hops };
    current = next.toString();
    hops.push(current);
    if (taleoCareerSite([current])) return { ok: false, status: res.status, html: '', url: current, hops };
  }
  return { ok: false, status: 0, html: '', url: current, hops };
}

const onTaleo = (u) => { try { return /(^|\.)taleo\.net$/i.test(new URL(u).hostname); } catch { return false; } };

/**
 * A posting whose board moved off Taleo. Baylor Scott & White (and other Phenom sites) are sent to
 * the site's home page with ?job=<number>; reading that page stored "Careers at Baylor Scott &amp;
 * White Health" as every posting's title. The posting is at /us/en/job/<number>. McLaren, MD
 * Anderson, Arup and NSW Health are sent to their SelectMinds page. Anything else that is not a
 * posting is skipped (null) rather than stored under the site's title.
 */
async function fetchMovedPosting(page) {
  const career = taleoCareerSite(page.hops);
  if (career) {
    const site = await getPage(career.url);
    if (!site.ok) return null;
    const d = parseDdo(site.html);
    const job = d && d.jobDetail && d.jobDetail.data && d.jobDetail.data.job;
    if (!job || typeof job !== 'object' || !job.title) return null;
    const posted = Date.parse(String(job.postedDate || '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    return {
      title: cleanTitle(job.title),
      description: typeof job.description === 'string' && job.description.trim() ? job.description : null,
      location: rowLocation(job),
      department: typeof job.category === 'string' && job.category.trim() ? job.category.trim() : null,
      posted_at: Number.isNaN(posted) ? null : new Date(posted).toISOString(),
      employment_type: typeof job.type === 'string' ? job.type : null,
      company: typeof job.companyName === 'string' ? job.companyName : null,
    };
  }
  if (!page.ok) return null;
  const sm = parseSelectMindsPage(page.html);
  if (sm) {
    return { title: sm.title, description: null, location: sm.location, department: null, posted_at: null, employment_type: null, company: null };
  }
  // An employer page that carries the posting as JobPosting JSON-LD is read as before.
  if (/"@type"\s*:\s*"JobPosting"/.test(page.html)) {
    const d = parseTaleoDetail(page.html, null);
    return d.title ? d : null;
  }
  return null;
}

async function fetchJobDetail(company, portal, jobId) {
  try {
    const url = `https://${company}.taleo.net/careersection/${encodeURIComponent(portal)}/jobdetail.ftl?job=${jobId}&lang=en`;
    const page = await getPage(url);
    let detail = null;
    if (!onTaleo(page.url)) detail = await fetchMovedPosting(page);
    else if (page.ok) detail = parseTaleoDetail(page.html, jobId);
    // An employer whose postings are all in one region (Alberta Health Services, NSW Health, ...)
    // completes a place that names no country: src/utils/taleo-regions.js.
    if (detail && detail.title) detail.location = placeWithRegion(detail.location, company);
    return detail;
  } catch {
    return null;
  }
}

async function fetchJobs(clientname) {
  const portals = await discoverPortals(clientname);
  if (portals.length === 0) throw new Error(`Taleo: no portals found for ${clientname}`);

  // Previously only portals[0] was crawled, so any tenant whose jobs live on a later portal
  // looked empty. Collect across portals and de-dupe — the same requisition can be published
  // to several of them.
  const seen = new Set();
  const targets = [];
  for (const portal of portals.slice(0, MAX_PORTALS)) {
    const ids = await fetchJobsFromSitemap(clientname, portal);
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      targets.push({ id, portal });
    }
  }
  if (targets.length === 0) return { jobs: [], meta: { companyName: null } };

  // Rotate where the detail phase starts. If a board is too large to finish inside the
  // deadline, a fixed start would re-fetch the same head every cycle and the tail would never
  // be seen at all; rotating means successive syncs walk through the whole board.
  const offset = targets.length ? Math.floor(Date.now() / 60000) % targets.length : 0;
  const ordered = targets.slice(offset).concat(targets.slice(0, offset));

  const jobs = [];
  let companyName = null;
  let truncated = false;
  const deadline = Date.now() + DETAIL_DEADLINE_MS;

  for (let i = 0; i < ordered.length; i += DETAIL_CONCURRENCY) {
    if (Date.now() > deadline) { truncated = true; break; }
    const batch = ordered.slice(i, i + DETAIL_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map(t => fetchJobDetail(clientname, t.portal, t.id))
    );
    const details = settled.map(r => (r.status === 'fulfilled' ? r.value : null));

    for (let j = 0; j < batch.length; j++) {
      const { id: jobId, portal } = batch[j];
      const detail = details[j];
      if (!companyName && detail?.company) companyName = detail.company;
      // No title means the detail page failed. Storing "Job 01024458" would put a row in the
      // board that no one can search for, so skip it and let the next cycle retry.
      if (!detail?.title) continue;

      jobs.push({
        external_id: `taleo_${jobId}`,
        title: detail.title,
        department: detail.department || null,
        location: detail.location || null,
        workplace_type: null,
        employment_type: detail.employment_type || null,
        salary_min: null,
        salary_max: null,
        salary_currency: null,
        salary_interval: null,
        description: detail.description || null,
        url: `https://${clientname}.taleo.net/careersection/${encodeURIComponent(portal)}/jobdetail.ftl?job=${jobId}&lang=en`,
        posted_at: detail.posted_at || null,
        raw_data: { jobId, portal },
      });
    }
  }

  logger.info(
    { slug: clientname, portals: portals.length, listed: targets.length, fetched: jobs.length, truncated },
    'Taleo fetch complete'
  );
  return { jobs, meta: { companyName } };
}

module.exports = { fetchJobs, discoverPortals, fetchJobDetail };
