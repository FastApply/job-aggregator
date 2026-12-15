/**
 * Meilisearch client.
 *
 * Optional by design, following the same shape as the Redis helpers in
 * src/api/middleware/cache.js and src/utils/metrics.js: if MEILI_HOST is unset every call is a
 * no-op and callers fall back to Postgres. Nothing here may throw on a missing service — the
 * board has to keep serving if the index is down.
 *
 * No meilisearch npm package: the REST API is small enough that a dependency buys nothing, and
 * the repo has no shared HTTP wrapper to hang it off anyway.
 */
const logger = require('../logger');
const { countriesFromLocation, locationTokens } = require('./location-countries');
const { remoteRegionCountries } = require('./remote-regions');
const { normalizeEmploymentType } = require('./extract');
const { withoutNordicIntern } = require('./nordic-intern');

const HOST = process.env.MEILI_HOST || '';
const KEY = process.env.MEILI_MASTER_KEY || '';
const INDEX = process.env.MEILI_INDEX || 'jobs';
// 25s ceiling. A city filter still uses `location CONTAINS`, an unindexed substring scan
// measured at 12.7s on the live service, until location_tokens is populated by the re-index.
// Below that ceiling the client aborts, search() catches it and returns null, and the request
// falls to Postgres — where countActive blows its own timeout and returns 500 to the user.
// Once location_tokens lands these queries are ~47ms and this ceiling is never approached.
const TIMEOUT_MS = parseInt(process.env.MEILI_TIMEOUT_MS || '25000', 10);

const enabled = !!HOST;

async function call(method, path, body, { timeoutMs = TIMEOUT_MS } = {}) {
  if (!enabled) return null;
  const headers = { 'Content-Type': 'application/json' };
  if (KEY) headers.Authorization = `Bearer ${KEY}`;
  const res = await fetch(`${HOST}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const err = new Error(`Meili ${method} ${path} -> ${res.status} ${(json && json.message) || text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

async function health() {
  if (!enabled) return { ok: false, reason: 'MEILI_HOST unset' };
  try {
    const r = await call('GET', '/health', undefined, { timeoutMs: 3000 });
    return { ok: r && r.status === 'available', raw: r };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/**
 * Create the index and apply settings. Safe to re-run: Meilisearch treats both as upserts.
 *
 * filterableAttributes is what makes facet counts free — they come back from the same request
 * as the search, instead of being separate GROUP BY scans over 2.8M rows (which is what made
 * /api/facets and /api/roles 40-60s on Postgres).
 *
 * Descriptions are deliberately NOT indexed: title/company/location metadata is ~573MB raw,
 * descriptions are an order of magnitude more, and they would change the plan we need.
 */
// Phase 3 enrichment filters. Adding filterable attributes makes Meilisearch re-index every
// document (~6.5M) and new document updates queue behind that task, so search freshness lags
// until it finishes. ensureIndex() runs on every worker boot, so the change is behind a flag the
// owner sets at a chosen time, not a side effect of a deploy. The fields ride in the documents
// either way (toDocument); only filtering on them waits for the flag.
const enrichmentFilters = process.env.MEILI_ENRICHMENT_FILTERS === '1';
const ENRICHMENT_FILTERABLE = ['job_function', 'skills', 'education_min', 'occupation', 'years_experience_min'];

async function ensureIndex() {
  if (!enabled) return null;
  await call('POST', '/indexes', { uid: INDEX, primaryKey: 'id' }).catch((err) => {
    if (err.status !== 409) throw err; // 409 = already exists
  });
  return call('PATCH', `/indexes/${INDEX}/settings`, {
    searchableAttributes: ['title', 'company_name', 'department', 'location'],
    filterableAttributes: [
      'ats', 'employment_type', 'workplace_type', 'experience_level',
      'visa_sponsorship', 'is_remote', 'remote_worldwide', 'role_category',
      'company_id', 'location', 'location_countries', 'location_tokens', 'posted_ts',
      // Salary filtering compares the annualised value, never the raw one — see toDocument().
      // salary_currency is filterable alongside it because no FX conversion happens, so an
      // amount without a currency would mix USD with INR.
      'salary_min_annual', 'salary_currency',
      ...(enrichmentFilters ? ENRICHMENT_FILTERABLE : []),
    ],
    sortableAttributes: ['posted_ts', 'first_seen_ts'],
    // Match the board's ordering: newest posted first (posted_ts: posted_at, else first_seen_at;
    // first_seen_ts ranked a newly added board's old postings as new, 2026-12-15). Meilisearch
    // still applies its relevance ranking above this, which is the point — Postgres could only
    // sort by date.
    rankingRules: ['words', 'typo', 'proximity', 'attribute', 'sort', 'exactness', 'posted_ts:desc'],
    pagination: { maxTotalHits: 10000 },
  });
}

/** Push a batch of documents. Meilisearch upserts on primaryKey and returns a task, not a result. */
async function addDocuments(docs) {
  if (!enabled || !docs.length) return null;
  return call('POST', `/indexes/${INDEX}/documents`, docs, { timeoutMs: 30000 });
}

async function deleteDocuments(ids) {
  if (!enabled || !ids.length) return null;
  return call('POST', `/indexes/${INDEX}/documents/delete-batch`, ids, { timeoutMs: 30000 });
}

async function search(params) {
  if (!enabled) return null;
  return call('POST', `/indexes/${INDEX}/search`, params);
}

/**
 * Run several searches against the index in ONE request.
 *
 * Exists because a Meilisearch query is a single bag of words with a single matching strategy,
 * so it cannot express "role A OR role B" — the board's comma-separated `q` needs one query per
 * role (see searchMultiRole in jobs-search.js). Issuing those as N sequential `search` calls
 * would multiply the request's latency by N; /multi-search runs them together and returns
 * `results` positionally, so a 3-role board search costs one round trip, not three.
 *
 * `queries` entries are ordinary search bodies; indexUid is filled in here so callers never
 * have to know it.
 */
async function multiSearch(queries) {
  if (!enabled || !queries || !queries.length) return null;
  const body = { queries: queries.map((qy) => ({ indexUid: INDEX, ...qy })) };
  const res = await call('POST', '/multi-search', body);
  return (res && res.results) || null;
}

async function stats() {
  if (!enabled) return null;
  return call('GET', `/indexes/${INDEX}/stats`);
}

/**
 * What a posting whose TITLE names it an internship is: an internship, whatever hours the ATS
 * states. Workday's only type field is the time type, so its "ASIC Intern" and "Firmware
 * Engineering Intern" postings arrive as "Full time", and employment_type=internship never
 * returned them. Measured live 2026-10-30 (supply loop) on a starved First Apply search for
 * firmware / embedded / hardware engineering interns in the US: of 176 intern-titled rows on
 * its first four pages, 74 were labeled Full-time, Part-time, Contract or Temporary and the
 * internship filter dropped them all. The same label put them in front of full-time searches,
 * where FastApply's verdict then refused them as internships (enforceInternshipType).
 *
 * Title only: the experience_level classifier also reads the description, and a description
 * that mentions "our intern program" does not make the job an internship. "Co-op" is left out
 * on purpose, it is also a retailer ("Co-op Store Manager"), and so is the staff that runs an
 * intern program ("Internship Program Coordinator", "Intern Recruiter"). Nor is a Nordic or Dutch
 * "intern", which means internal ("Intern revisor"): see nordic-intern.js.
 */
const INTERNSHIP_TITLE =
  /\bintern(?:ship)?s?\b(?!\s+(?:program(?:me)?s?|coordinator|recruit\w*|manager|lead|specialist|director|advisor|liaison)\b)|\bstagiaire\b|\bpracticante\b/i;

function indexEmploymentType(row) {
  if (INTERNSHIP_TITLE.test(withoutNordicIntern(row.title))) return 'Internship';
  return normalizeEmploymentType(row.employment_type) || row.employment_type || null;
}

/**
 * Map a jobs row to an index document.
 *
 * Dates become epoch seconds because Meilisearch can only filter and sort numerically —
 * a timestamp string would sort lexicographically and break "posted in the last 24h".
 * salary_min/max are TEXT in Postgres (schema.js), so they are coerced here or they would
 * arrive as strings and be unusable in a numeric filter.
 */
function toDocument(row) {
  const ts = (v) => (v ? Math.floor(new Date(v).getTime() / 1000) : null);
  const DAY_MS = 86400000;
  const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
  return {
    id: row.id,
    external_id: row.external_id,
    title: row.title,
    department: row.department || null,
    location: row.location || null,
    // Countries resolved once, here, so the query side needs no substring matching. Postgres
    // matches short aliases (us/uk/uae) with a word-boundary regex; Meilisearch has no such
    // operator, and CONTAINS "us" would return Houston. An exact filter on this sidesteps both.
    //
    // A REMOTE job open across a region ("Remote, EMEA", "Remote - Nordics") also counts in each of
    // its countries, so location=Sweden finds it — see remote-regions.js.
    location_countries: row.is_remote
      ? [...new Set([...countriesFromLocation(row.location), ...remoteRegionCountries(row.location)])]
      : countriesFromLocation(row.location),
    // The same trick for cities and regions. `location CONTAINS "london"` is an unindexed
    // substring scan — measured 8,589ms against 47ms for the indexed country equality, ~180x —
    // and it blew past the client's 5s timeout, so those searches silently fell back to a 6.5s
    // Postgres query. Tokenising here turns the query side into `location_tokens = "london"`,
    // an exact filter the index actually serves.
    location_tokens: locationTokens(row.location),
    workplace_type: row.workplace_type || null,
    // Canonical, because the search filters on the canonical value by exact match (jobs-search
    // buildFilter normalises the request the same way). The column is supposed to hold canonical
    // values already, but writers that bypass jobsRepo's upsert do not normalise: on 2026-09-26
    // the live corpus held "Full time", "full_time", "FullTime", "FULL_TIME" and dozens more, and
    // employment_type=full-time silently dropped 21% of full-time jobs (57% of temporary). One
    // employer's 175 full-time jobs returned 0. Anything the normaliser cannot place keeps its
    // raw text, so the value shown to users loses nothing.
    //
    // A title that says the job is an internship wins over the stated type (indexEmploymentType).
    employment_type: indexEmploymentType(row),
    experience_level: row.experience_level || null,
    visa_sponsorship: row.visa_sponsorship || null,
    role_category: row.role_category || null,
    is_remote: !!row.is_remote,
    remote_worldwide: !!row.remote_worldwide,
    ats: row.ats,
    url: row.url,
    salary_min: num(row.salary_min),
    salary_max: num(row.salary_max),
    // Annualised copies, which are the ONLY salary numbers a filter may compare. salary_min
    // above is the raw posted figure and its interval varies per row — hourly and yearly are
    // near-equally common in the corpus — so filtering on it would rank $50/hr and $50,000/yr
    // as the same salary. Null for rows whose interval is missing, unrecognised, or implausible
    // for the amount; those are simply not salary-filterable.
    salary_min_annual: num(row.salary_min_annual),
    salary_max_annual: num(row.salary_max_annual),
    salary_currency: row.salary_currency || null,
    salary_interval: row.salary_interval || null,
    posted_at: row.posted_at || null,
    // The board sorts and filters on "posted", which falls back to first_seen_at when the
    // source gave no date — same COALESCE the SQL path uses.
    // A date in the future (392 rows, 2026-12-15) would pin a job to the top of a newest-first
    // board, so it counts as unknown.
    posted_ts: ts((row.posted_at && new Date(row.posted_at).getTime() <= Date.now() + DAY_MS ? row.posted_at : null)
      || row.first_seen_at),
    first_seen_ts: ts(row.first_seen_at),
    company_id: row.company_id,
    company_name: row.company_name || null,
    company_domain: row.domain || null,
    company_ats_slug: row.ats_slug || null,
    company_logo_url: row.logo_url || null,
    // Phase 3 enrichment (INDEX_ENRICH_SELECT). Empty until a job is enriched.
    job_function: row.job_function || null,
    occupation: row.occupation_label || null,
    skills: row.skill_names || [],
    years_experience_min: row.years_experience_min ?? null,
    education_min: row.education_min || null,
    credentials: row.credentials || [],
  };
}

/**
 * The company columns every index writer selects (meili-sync's two paths, scripts/meili-backfill.js),
 * with INDEX_COMPANY_JOIN after the companies join. company_name is the employer's display name
 * when it has one (Phase 2.5b), so searching "Woodmans" finds the Paylocity board named by its
 * UUID; the API shows the same name (src/db/repositories/employers.js). Domain and logo stay the
 * board's: the API hydrates the employer's at read time.
 */
const INDEX_COMPANY_SELECT = "coalesce(nullif(e.display_name, ''), c.company_name) AS company_name, c.domain, c.ats_slug, c.logo_url";
const INDEX_COMPANY_JOIN = 'LEFT JOIN employers e ON e.id = c.employer_id';

/** The enrichment columns every index writer selects, with INDEX_ENRICH_JOIN after the jobs table. */
const INDEX_ENRICH_SELECT = `j.job_function, j.years_experience_min, j.education_min, j.credentials,
  eo.label AS occupation_label,
  (SELECT array_agg(s.name ORDER BY s.name) FROM skills s WHERE s.id = ANY(j.skill_ids)) AS skill_names`;
const INDEX_ENRICH_JOIN = 'LEFT JOIN esco_occupations eo ON eo.id = j.occupation_id';

module.exports = {
  enabled, INDEX, HOST, INDEX_COMPANY_SELECT, INDEX_COMPANY_JOIN, INDEX_ENRICH_SELECT, INDEX_ENRICH_JOIN,
  enrichmentFilters, ENRICHMENT_FILTERABLE,
  health, ensureIndex, addDocuments, deleteDocuments, search, multiSearch, stats, toDocument, call,
  indexEmploymentType, INTERNSHIP_TITLE,
};
