// Teamtailor adapter — parses each company's public RSS feed at {slug}.teamtailor.com/jobs.rss, or
// at https://{domain}/jobs.rss when the slug is a custom careers domain (careers.shine.co).
// No auth, works direct. RSS is used over jobs.json because it carries MORE structured metadata:
// remoteStatus (work type) and tt:department, which the JSON feed's JSON-LD omits. Both feeds carry
// the FULL description, so teamtailor jobs need NO backfill.
//
// Field availability (what teamtailor actually publishes):
//   location    ✅ tt:city / tt:country          work type ✅ remoteStatus (none|hybrid|fully)
//   department  ✅ tt:department                  description ✅ full (CDATA)
//   employment_type ❌ not published              salary ❌ not published (only ~11% mention pay,
//                                                          as free text in the description — not parsed)
//
// NOTE: the feed caps at 100 jobs/company with no pagination; the rare tenant with >100 open roles
// is truncated to the 100 most recent.
const CAP_HINT = 100;
const { countriesFromLocation } = require('../utils/location-countries');
const { remoteRegionCountries } = require('../utils/remote-regions');
const { unescapeHtmlOnce } = require('../utils/html');

const stripCdata = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
const tag = (block, name) => {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? stripCdata(m[1]) : null;
};

// remoteStatus -> our workplace_type vocabulary
function workplaceType(rs) {
  const v = String(rs || '').toLowerCase();
  if (v === 'fully') return 'remote';
  if (v === 'hybrid') return 'hybrid';
  if (v === 'none') return 'onsite';
  return null;
}

// A fully remote job whose location is NAMED for another market than its address: Dechra's
// "Sales Representative" is "Remote - Sweden" on its page ("This role will operate within Sweden"),
// but the location's address is the company's Boston, United States one, so the board stored it as
// a US remote job, where US candidates were refused it and Swedish ones never saw it (supply loop
// 2026-11-21). Virtasant names its remote locations "Latin America", "Canada", "Brazil" over an
// Austin address the same way. The name is what candidates are shown, so it wins when it names a
// country or region the address does not; an office job keeps its address.
function namedElsewhere(name, country) {
  if (!name) return false;
  const named = [...countriesFromLocation(name), ...remoteRegionCountries(name)];
  if (!named.length) return false;
  const home = country ? countriesFromLocation(country) : [];
  return !named.some((code) => home.includes(code));
}

function locationOf(block, remote) {
  const city = tag(block, 'tt:city');
  const country = tag(block, 'tt:country');
  if (remote) {
    const loc = block.match(/<tt:location>([\s\S]*?)<\/tt:location>/i);
    const name = loc ? tag(loc[1], 'tt:name') : null;
    if (namedElsewhere(name, country)) return name;
  }
  const parts = [city, country].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

// Employers often serve Teamtailor on their own domain. Their RSS is at the same path there, and the
// teamtailor.com subdomain is usually not discoverable from the site, so such a company is stored with
// the domain itself as its slug — a dot can never appear in a teamtailor.com subdomain label. Verified
// 2026-10-04 on careers.shine.co (73 jobs), jobs.verda.com, careers.monta.com, careers.framna.com.
function feedUrl(clientname) {
  const slug = String(clientname || '').trim().toLowerCase();
  if (slug.includes('.')) return `https://${slug.replace(/^https?:\/\//, '').replace(/\/.*$/, '')}/jobs.rss`;
  return `https://${encodeURIComponent(slug)}.teamtailor.com/jobs.rss`;
}

async function fetchJobs(clientname) {
  const res = await fetch(feedUrl(clientname), {
    headers: { accept: 'application/rss+xml, application/xml', 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Teamtailor HTTP ${res.status}`);
  const xml = await res.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  const jobs = items.map((block) => {
    const guid = tag(block, 'guid');
    return {
      external_id: `teamtailor_${guid}`,
      title: tag(block, 'title'),
      department: tag(block, 'tt:department') || null,
      location: locationOf(block, workplaceType(tag(block, 'remoteStatus')) === 'remote'),
      workplace_type: workplaceType(tag(block, 'remoteStatus')),
      employment_type: null,        // not published by teamtailor
      salary_min: null,             // not published
      salary_max: null,
      salary_currency: null,
      salary_interval: null,
      // full — no backfill needed. Outside CDATA the feed XML-escapes the HTML; undo that layer.
      description: unescapeHtmlOnce(tag(block, 'description')) || null,
      url: tag(block, 'link'),
      posted_at: tag(block, 'pubDate') || null,
      raw_data: { guid },
    };
  }).filter((j) => j.url && j.external_id !== 'teamtailor_null');

  // `capped`, not only `truncated`: crawl-companies-local passes meta.capped to syncForCompany as
  // `partial`, and only that keeps the absence counter from reading the jobs beyond the feed's 100
  // as closed. With `truncated` alone, a tenant with 100+ open roles lost the overflow after three
  // syncs once absence removal was switched on (2026-09-28).
  const capped = items.length >= CAP_HINT;
  return { jobs, meta: { companyName: null, logoUrl: null, truncated: capped, capped } };
}

module.exports = { fetchJobs, feedUrl, locationOf };
