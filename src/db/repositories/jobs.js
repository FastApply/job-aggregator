const { query, transaction, isPostgres } = require('../connection');
const logger = require('../../logger');
const { aliasGroup, isShortAlias } = require('../../utils/location-aliases');
const { resolveCountry, norm, NAME, AMBIGUOUS_COUNTRY_NAMES } = require('../../utils/location-countries');
const { cityRegion } = require('../../utils/location-city-region');
const { normalizeEmploymentType, normalizeWorkplaceType } = require('../../utils/extract');
const { classifyRoleCategory } = require('../../utils/classify');
const { annualiseSalary } = require('../../utils/salary');
const { descriptionSha1 } = require('../../enrich/description-hash');
const { parsePostedWindow } = require('../../utils/posted-window');
const { postedTooOld, postedInFuture } = require('../../utils/board-age');
const sandboxGuard = require('../../utils/sandbox-guard');
const { NORDIC_INTERN_SQL } = require('../../utils/nordic-intern');
const { LATER_TEXT_ATS, NO_TEXT_MARK, hasText, hasTextSql } = require('../../utils/job-text');
const { isTitleMode, titleTerms, requirements, mustAlternatives, stemOf, wordPattern } = require('./title-terms');

// Upper bound on result counts — see countActive. Env-tunable.
const COUNT_CAP = parseInt(process.env.SEARCH_COUNT_CAP, 10) || 10000;
// Consecutive successful syncs a job must be missing from before it is retired.
// 3 is chosen so a single flaky response, a rate limit, or one truncated page cannot
// retire anything, while a genuinely closed job still clears within roughly a day at
// current sync cadence rather than waiting on a 5,000/cycle HTTP scan of 5M rows.
const ABSENT_LIMIT = parseInt(process.env.SYNC_ABSENT_LIMIT || '3', 10);
// What a removal by the absence counter writes to removed_reason.
const ABSENT_REASON = `absent_${ABSENT_LIMIT}_syncs`;
// Mass-removal guard: a sync that would retire more than this share of a company's live jobs,
// on a company with more than MASS_REMOVAL_MIN_LIVE of them, removes nothing.
const MASS_REMOVAL_SHARE = 0.5;
const MASS_REMOVAL_MIN_LIVE = 20;

/**
 * Platforms whose absence counts are not trusted to remove jobs: ABSENCE_REMOVAL_SKIP_ATS, a comma
 * list, default 'workday'. Read per call so an env change needs no code path of its own; set it to
 * the empty string to skip nothing.
 *
 * Workday is the default because its counts were shown wrong on 2026-12-04: 3 of 3 reachable
 * "missing" Workday postings were live. Workday crawls are heavily throttled, and older crawls
 * dropped postings whose detail call failed, so a posting can be absent from three "successful"
 * syncs while still open. Counting continues for these platforms (it is harmless and keeps the
 * numbers observable); only removal is skipped.
 */
function absenceRemovalSkipAts(env = process.env) {
  const raw = env.ABSENCE_REMOVAL_SKIP_ATS === undefined ? 'workday' : env.ABSENCE_REMOVAL_SKIP_ATS;
  return new Set(String(raw).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/**
 * The mass-removal guard. True when removing `doomed` of `live` live jobs looks like an adapter
 * fault (a board that suddenly lists a fraction of itself) rather than an employer closing roles.
 */
function massRemovalHeld(doomed, live) {
  return live > MASS_REMOVAL_MIN_LIVE && doomed > live * MASS_REMOVAL_SHARE;
}

/**
 * True when a crawled posting is not stored because it can never be shown (utils/job-text.js):
 * it arrives without text, nothing stored for it has text, and either its platform has no later
 * text fetcher or the backfill already found the posting empty ('N/A'). It stays in the sync's
 * incoming set, so the absence counter treats it as present: a retired one stays retired (this
 * upsert would otherwise clear removed_at) and a live one is retired by the cleanup, not by absence.
 * A posting whose employer later adds text arrives with it and is stored as usual.
 * @param {object} job       the crawled posting
 * @param {string} ats       the board's platform
 * @param {string} [stored]  the stored row's text state: 'text' | 'empty' | 'none', undefined if new
 */
function noTextSkip(job, ats, stored) {
  if (hasText(job.description)) return false;
  if (stored === 'text') return false; // the stored text is kept by the upsert's COALESCE
  if (stored === 'empty') return true;
  return !LATER_TEXT_ATS.has(String(ats || '').toLowerCase());
}

/**
 * Build WHERE clauses from filters.
 * Returns { clauses: string[], params: any[], needsJoin: boolean }
 */
// What search shows: live, confirmed by a crawl within the window (migration 0013,
// src/tasks/mark-unverified.js), and with its text (utils/job-text.js: a posting with no
// description is not shown, 2026-12-11). SQLite (local dev) has no unverified_at column.
const SEARCHABLE = (isPostgres ? 'j.removed_at IS NULL AND j.unverified_at IS NULL' : 'j.removed_at IS NULL')
  + ` AND ${hasTextSql('j')}`;

function buildFilters(filters = {}) {
  const clauses = [SEARCHABLE];
  const params = [];
  let needsJoin = false;

  // Salary. Filters on the annualised numeric copies, never the raw TEXT columns.
  //
  // A salary filter EXCLUDES unpriced jobs by design: asking for "jobs paying over 100k" and
  // being shown jobs with no stated salary is not a useful answer. `salary_min_annual IS NOT
  // NULL` is implied by the comparison anyway (NULL comparisons are never true), but it is
  // written out so the intent is not mistaken for an oversight.
  //
  // Currency is a separate, required-in-practice filter: the corpus holds 56 of them and we do
  // no FX conversion, so comparing a number across currencies would silently mix USD with INR.
  // Callers that omit it get the amount filter applied within whatever currency each row uses,
  // which is why the API layer defaults it.
  if (filters.salaryMin) {
    const n = parseInt(filters.salaryMin, 10);
    if (Number.isFinite(n)) {
      clauses.push('j.salary_min_annual IS NOT NULL AND j.salary_min_annual >= ?');
      params.push(n);
    }
  }
  if (filters.salaryMax) {
    const n = parseInt(filters.salaryMax, 10);
    if (Number.isFinite(n)) {
      // Bounded by the LOW end of the posted range: a job advertised 80k-250k satisfies
      // "up to 120k" for a candidate whose ceiling is 120k.
      clauses.push('j.salary_min_annual IS NOT NULL AND j.salary_min_annual <= ?');
      params.push(n);
    }
  }
  if (filters.salaryCurrency) {
    clauses.push('j.salary_currency = ?');
    params.push(String(filters.salaryCurrency).toUpperCase());
  }

  // Role / Keywords — use full-text search on Postgres, ILIKE fallback on SQLite.
  // SQLite in title mode is answered by the title clause below alone.
  // Title mode searches the same bounded words here as in the clause further down.
  const titleReq = isTitleMode(filters) ? titleTerms(filters) : null;
  const searchText = titleReq
    ? titleReq.roles.map((parts) => parts.flatMap((p) => p.words).join(' ')).join(',')
    : filters.q;
  if (searchText && (isPostgres || !titleReq)) {
    // Support comma-separated role queries: "Senior Developer, technical writer"
    // Each comma-separated term is a separate role query, OR'd together
    const roles = searchText.split(',').map(r => r.trim()).filter(Boolean);

    if (isPostgres) {
      // ONE tsquery, not one per role. Words within a role are AND'd, roles are OR'd:
      //   "data analyst, product manager" -> (data & analyst) | (product & manager)
      //
      // This used to emit a separate `search_vector @@ to_tsquery(...)` per role, OR'd in
      // SQL. The automation sends up to 22 roles in a single request, which meant 22 GIN
      // index lookups instead of one. Measured on 2.8M live jobs, 10 roles + a location
      // filter: 16,405ms as separate clauses vs 1,738ms combined — 9.4x.
      //
      // Terms are stripped of tsquery syntax characters (& | ! : * ( ) ') because they are
      // interpolated into the query string, not passed as data. An unsanitised apostrophe or
      // ampersand in a job title would otherwise be a syntax error that fails the whole
      // search — and the single combined query means one bad term would take out every role.
      const clean = (word) => word.replace(/[^\p{L}\p{N}_-]+/gu, '');
      const groups = roles
        .map((role) => role.split(/\s+/).map(clean).filter(Boolean).join(' & '))
        .filter(Boolean)
        .map((g) => `(${g})`);
      if (groups.length) {
        clauses.push("j.search_vector @@ to_tsquery('english', ?)");
        params.push(groups.join(' | '));
      }
    } else {
      if (roles.length === 1) {
        const terms = roles[0].split(/\s+/).filter(Boolean);
        for (const term of terms) {
          clauses.push('(j.title ILIKE ? OR j.department ILIKE ? OR c.company_name ILIKE ?)');
          const pattern = `%${term}%`;
          params.push(pattern, pattern, pattern);
          needsJoin = true;
        }
      } else {
        const roleClauses = roles.map(role => {
          const terms = role.split(/\s+/).filter(Boolean);
          const termClauses = terms.map(term => {
            const pattern = `%${term}%`;
            params.push(pattern, pattern, pattern);
            return '(j.title ILIKE ? OR j.department ILIKE ? OR c.company_name ILIKE ?)';
          });
          return '(' + termClauses.join(' AND ') + ')';
        });
        clauses.push('(' + roleClauses.join(' OR ') + ')');
        needsJoin = true;
      }
    }
  }

  // Title mode (see jobs-search.js): the fallback must not answer from the description. The
  // words, their limits and the whole-word rule are title-terms.js, as on the index path.
  if (titleReq) {
    if (titleReq.unreadable) clauses.push('1 = 0');
    const inTitle = (words) => {
      if (isPostgres) {
        // The plain check first: Postgres keeps only 32 compiled patterns and a wide request
        // has hundreds, so unguarded it recompiled them on every row (13s against 1s on 1.5M
        // rows). CASE, unlike AND, fixes the order.
        for (const w of words) params.push(`%${stemOf(w).replace(/[\\%_]/g, '\\$&')}%`);
        params.push(wordPattern(words, '[^[:alnum:]]'));
        return `CASE WHEN ${words.map(() => 'j.title ILIKE ?').join(' AND ')} THEN j.title ~* ? ELSE false END`;
      }
      params.push(`%${words.join(' ').replace(/[\\%_]/g, '\\$&')}%`);
      return "j.title LIKE ? ESCAPE '\\'";
    };
    const anyOf = (alternatives) => `(${alternatives.map(inTitle).join(' OR ')})`;
    const roles = titleReq.roles.map((parts) => `(${requirements(parts).map(anyOf).join(' AND ')})`);
    if (roles.length) clauses.push(`(${roles.join(' OR ')})`);
    for (const words of titleReq.must) clauses.push(anyOf(mustAlternatives(words)));
  }

  // Helper: normalize a filter that may be string | array | comma-separated string
  // into a deduped array of trimmed non-empty values, lowercased for
  // case-insensitive callers. Returns [] if nothing usable.
  const toList = (v) => {
    if (v == null) return [];
    const arr = Array.isArray(v) ? v : String(v).split(',');
    const out = [];
    const seen = new Set();
    for (const item of arr) {
      const s = String(item).trim();
      if (!s) continue;
      const k = s.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(s);
    }
    return out;
  };

  // Keep postings that state no work mode / employment type (FastApply's apply paths send it).
  const wantsUnlabeled = String(filters.includeUnlabeled || '').toLowerCase() === 'true';

  // Work mode: remote, hybrid, onsite — multi-value (OR semantics)
  // Each mode adds its own OR-block; the whole work_mode group is then OR'd
  // together so e.g. work_mode=remote,hybrid returns ANY remote OR hybrid job.
  {
    const modes = toList(filters.workMode).map((m) => m.toLowerCase()).filter((m) => m !== 'any');
    if (modes.length > 0) {
      // Exact matches, not ILIKE. workplace_type holds 9 distinct values that are really
      // three concepts (onsite / on_site / OnSite / On-site), so listing the variants lets
      // idx_jobs_workplace_active serve the filter; a leading-wildcard ILIKE cannot use it.
      // Remote uses the indexed is_remote boolean, which is also what the separate
      // `remote=true` filter uses — previously the two disagreed, and requests sending both
      // paid for an unindexable scan on top of an indexed one.
      //
      // Measured on 2.8M live jobs: the old three-way ILIKE for remote took 41,296ms vs
      // 6,347ms for the boolean. Note the boolean matches slightly MORE rows (353,862 vs
      // 342,965) because classifyJob also infers remoteness from the description.
      // Canonical values first, then the legacy spellings still present in older rows. Listing
      // both means the filter keeps working across the normalisation backfill in either
      // direction — no window where onsite silently matches nothing.
      const WORKPLACE_VARIANTS = {
        hybrid: ['Hybrid', 'hybrid'],
        onsite: ['Onsite', 'onsite', 'on_site', 'OnSite', 'On-site', 'on-site'],
      };
      const groups = [];
      for (const m of modes) {
        if (m === 'remote') {
          groups.push('j.is_remote = true');
        } else if (m === 'hybrid') {
          groups.push(`j.workplace_type IN (${WORKPLACE_VARIANTS.hybrid.map(() => '?').join(', ')})`);
          params.push(...WORKPLACE_VARIANTS.hybrid);
        } else if (m === 'onsite' || m === 'on-site' || m === 'on_site') {
          groups.push(`j.workplace_type IN (${WORKPLACE_VARIANTS.onsite.map(() => '?').join(', ')})`);
          params.push(...WORKPLACE_VARIANTS.onsite);
        }
      }
      // include_unlabeled: the same rule the Meilisearch path applies (jobs-search.js buildFilter),
      // so a request that falls back here is not stricter than one the index served.
      if (groups.length > 0 && wantsUnlabeled && modes.some((m) => m !== 'remote')) {
        groups.push('(j.workplace_type IS NULL AND j.is_remote IS NOT TRUE)');
      }
      if (groups.length > 0) clauses.push('(' + groups.join(' OR ') + ')');
    }
  }

  // Employment type: full-time, part-time, contract, internship — multi-value
  {
    const types = toList(filters.employmentType).filter((t) => t.toLowerCase() !== 'any');
    if (types.length > 0) {
      // Exact match on the canonical value, normalising the caller's input through the same
      // function that normalises writes ("full-time" -> "Full-time").
      //
      // This used to be `employment_type ILIKE '%x%' OR title ILIKE '%x%'`. The title
      // fallback existed because employment_type held 4,784 free-text spellings of about six
      // real values, so matching the column alone missed jobs. That column is now normalised,
      // making the fallback both unnecessary and expensive: an unindexable substring scan of
      // title on every filtered search. Measured on 2.8M live jobs — 27,829ms with the
      // fallback vs 6,068ms without, for a 0.1% difference in rows matched (1,402,461 ->
      // 1,401,111).
      const canon = [...new Set(types.map(normalizeEmploymentType).filter(Boolean))];
      if (canon.length) {
        // include_unlabeled also keeps postings with no employment type. The index stores '' as
        // null (meili.js toDocument), so '' counts as unlabeled here too.
        const unlabeled = wantsUnlabeled ? " OR j.employment_type IS NULL OR j.employment_type = ''" : '';
        // The index files a title that says "Intern" under Internship whatever the ATS stated
        // (meili.js indexEmploymentType). Mirrored only for an internship request, so the title
        // scan the comment above removed does not come back for every filtered search. A Nordic
        // "intern" before its noun means internal (nordic-intern.js) and is left out.
        const internTitle = canon.includes('Internship')
          ? " OR (j.title ~* '\\m(intern|interns|internship|internships|stagiaire|practicante)\\M'"
            + ` AND j.title !~* '${NORDIC_INTERN_SQL}')` : '';
        clauses.push(`(j.employment_type IN (${canon.map(() => '?').join(', ')})${unlabeled}${internTitle})`);
        params.push(...canon);
      }
    }
  }

  // Location — multi-value free-text match, with country-alias expansion so e.g. "UAE" also
  // matches jobs stored as "United Arab Emirates" (and USA/US<->United States, UK<->United
  // Kingdom, ...). Long unambiguous aliases use a substring match; short ones (us/uk/usa/uae)
  // use a word-boundary regex so "us" doesn't match "Houston".
  //
  // TWO LEVELS of grouping — see buildFilter in jobs-search.js for the full rationale, this
  // mirrors it exactly. TOP LEVEL: each element the caller actually sent (an array entry from
  // repeated ?location= keys, or the single string given) is independent and never merges with
  // another — this is what keeps a genuine multi-select (the AI Job Matcher's automation.cities,
  // which documents two separate entries as meaning EITHER) meaning OR. WITHIN one element: a
  // comma-separated string reads left to right as PLACE terms followed by the COUNTRY that
  // closes them, so "Lagos, Nigeria, California" is "(Lagos AND Nigeria) OR California", not
  // "(Lagos OR California) AND Nigeria" (which is what a flat two-bucket version of this fix
  // produced — reproduced and fixed 2026-09-19, then reproduced again and fixed properly
  // 2026-09-21 once a query had more than one place term).
  //
  // Classification uses resolveCountry, which has full ISO coverage, rather than aliasGroup
  // below, which only expands the 5 hand-curated ambiguous-abbreviation groups (US/UK/UAE/
  // Netherlands/Germany) — aliasGroup still decides what the generated clause looks like, this
  // only decides which bucket it lands in. Without it "Nigeria" (no alias group of its own)
  // would never be read as a country here.
  //
  // A term can also arrive as "place|country" (pipe) — see jobs-search.js buildFilter for why:
  // the auto-apply launcher sends a chosen City/Province and Country this way specifically so
  // this code never has to guess which half is the country from content alone (it can't:
  // "Georgia" resolves as a country in its own right, so a flattened "Georgia, United States"
  // would otherwise read as two alternative countries instead of one state within one country).
  // A pipe pair is always its own closed group, never merged with a place term accumulated
  // earlier in the same element.
  {
    const clausesForTerm = (term) => {
      const raw = String(term).trim().toLowerCase();
      const group = aliasGroup(term);
      // Match the term itself plus every alias in its country group (deduped).
      const variants = group ? Array.from(new Set([raw, ...group])) : [term];
      return variants.map((v) => (
        // Word-boundary only for KNOWN short aliases (us/uk/usa/uae) so they match as whole
        // words; everything else (incl. arbitrary short input like "NY") stays substring.
        isPostgres && isShortAlias(v) && aliasGroup(v)
          ? { sql: "j.location ~* ('\\y' || ? || '\\y')", param: String(v).toLowerCase() }
          : { sql: 'j.location ILIKE ?', param: `%${v}%` }
      ));
    };

    // One closed group -> its SQL piece plus the param entries it needs, kept together so the
    // final param list can never drift out of step with the `?` placeholders in the SQL text.
    const groupSql = (places, countryEntries) => {
      const placeEntries = places.flatMap(clausesForTerm);
      const hasPlace = placeEntries.length > 0;
      const hasCountry = !!(countryEntries && countryEntries.length);
      if (hasPlace && hasCountry) {
        return {
          sql: `((${placeEntries.map((e) => e.sql).join(' OR ')}) AND (${countryEntries.map((e) => e.sql).join(' OR ')}))`,
          entries: [...placeEntries, ...countryEntries],
        };
      }
      if (hasPlace) return { sql: `(${placeEntries.map((e) => e.sql).join(' OR ')})`, entries: placeEntries };
      return { sql: `(${countryEntries.map((e) => e.sql).join(' OR ')})`, entries: countryEntries };
    };

    // "Portland, Oregon": the city AND the region, or a posting naming only the city. The same
    // reading as cityRegionGroup in jobs-search.js, but narrower: this path has no country column,
    // so "only the city" is the city alone or followed by the region's country.
    const cityRegionSql = (place) => {
      // "%" and "_" are ILIKE wildcards, and no city is written with them: match nothing.
      if (/[%_\\]/.test(place.city)) {
        return { sql: '(j.location IS NULL AND j.location IS NOT NULL)', entries: [] };
      }
      const like = (pattern) => ({ sql: 'j.location ILIKE ?', param: pattern });
      const countryNames = (codes) => codes.map((code) => NAME.get(code)).filter(Boolean);
      const any = (entries) => `(${entries.map((e) => e.sql).join(' OR ')})`;

      const city = clausesForTerm(place.city);
      const named = (name) => (name === 'virginia'
        ? {
          sql: '(j.location ILIKE ? AND NOT j.location ILIKE ?)',
          params: ['%virginia%', '%west virginia%'],
        }
        : like(`%${name}%`));
      const region = [
        // "d c" as a substring also matches "and Chicago".
        ...place.names.filter((name) => name !== 'd c').map(named),
        // "Oklahoma City, Oklahoma": the state's name is also in the city's.
        ...place.repeated.map((name) => like(`${place.city}, ${name}%`)),
        // Capitals only on Postgres, so Oregon's "OR" is not the word "or". The trade-off: this
        // path misses a code typed in lower case ("portland, or"), which the search index finds.
        ...place.codes.flatMap(([code]) => (isPostgres
          ? [{ sql: "j.location ~ ('\\y' || ? || '\\y')", param: code.toUpperCase() }]
          : [like(`%, ${code}`), like(`%, ${code},%`), like(`%, ${code} %`)])),
        ...countryNames(place.countries).map((name) => like(`%${name}%`)),
        ...(place.strict ? [] : [
          like(place.city),
          ...countryNames(place.within).map((name) => like(`${place.city}, ${name}`)),
          ...(place.within.includes('us') ? ['US', 'USA'].map((n) => like(`${place.city}, ${n}`)) : []),
          // The city and a work mode, which names no other state.
          ...['remote', 'hybrid', 'on'].flatMap(
            (mode) => [like(`${place.city} (${mode}%`), like(`${place.city} - ${mode}%`)]),
        ]),
      ];
      return { sql: `(${any(city)} AND ${any(region)})`, entries: [...city, ...region] };
    };

    // Read one caller-supplied element into its closed groups. A country can close a run of
    // places from EITHER side, not just the trailing one — see the matching comment in
    // jobs-search.js buildFilter for the full rationale and the "United States, Nashville, New
    // Orleans" real-world case (32,498 search-demand searches, 2026-09-13) this handles. A
    // country seen with nothing accumulated yet is held as `pendingCountry` rather than closed
    // immediately, in case places follow it; it stands alone once something proves it isn't
    // qualifying anything (another country arriving first, or the element ending on it).
    const groupsForElement = (raw) => {
      const groups = [];
      let openPlaces = [];
      let openAmbiguous = []; // entries for e.g. "Georgia" while its run is still undecided
      let pendingCountry = null; // { entries, isUS }
      const flushPending = () => {
        if (pendingCountry) { groups.push(groupSql([], pendingCountry.entries)); pendingCountry = null; }
      };
      // Closes the current run. `country` is null for an unresolved (trailing) close. An
      // ambiguous term's own country reading is only dropped when the run closes on United
      // States specifically — see the matching comment in jobs-search.js buildFilter for why
      // any other closing country keeps both readings instead of silently discarding one.
      const closeRun = (country) => {
        if (!country || !country.isUS) for (const amb of openAmbiguous) groups.push(groupSql([], amb));
        if (openPlaces.length || country) groups.push(groupSql(openPlaces, country ? country.entries : null));
        openPlaces = [];
        openAmbiguous = [];
      };

      for (const part of String(raw).split(',').map((s) => s.trim()).filter(Boolean)) {
        const pipeParts = part.includes('|') ? part.split('|').map((s) => s.trim()).filter(Boolean) : null;
        if (pipeParts && pipeParts.length >= 2 && resolveCountry(pipeParts[pipeParts.length - 1])) {
          // A pipe pair is always its own group — flush whatever came before (unresolved)
          // instead of merging into or being merged with it.
          flushPending();
          closeRun(null);
          groups.push(groupSql(pipeParts.slice(0, -1), clausesForTerm(pipeParts[pipeParts.length - 1])));
          continue;
        }
        // If it had a pipe but the trailing segment isn't a recognised country, fall through
        // and resolve the original text as one ordinary term instead of silently dropping half.
        const country = resolveCountry(part);
        if (country && AMBIGUOUS_COUNTRY_NAMES.has(norm(part))) {
          // Hold both readings open rather than committing: "georgia" is carried as an ordinary
          // place term for whatever run it sits in, and its own country reading waits in
          // `openAmbiguous` until closeRun() decides whether United States settled it.
          openAmbiguous.push(clausesForTerm(part));
          openPlaces.push(part);
        } else if (country) {
          const entry = { entries: clausesForTerm(part), isUS: country.code === 'us' };
          if (openPlaces.length || openAmbiguous.length) {
            // Closes with the NEAREST country, not an older pending one. A pending country this
            // run passed without using stands alone instead of vanishing.
            flushPending();
            closeRun(entry);
          } else {
            // Nothing accumulated yet — hold it in case it qualifies what comes next. An
            // earlier still-pending country stands alone now: two countries back to back are
            // alternatives, neither qualifies the other.
            flushPending();
            pendingCountry = entry;
          }
        } else {
          openPlaces.push(part);
        }
      }
      if (openPlaces.length || openAmbiguous.length) closeRun(pendingCountry);
      else flushPending();
      return groups;
    };

    const rawLocations = filters.location == null ? []
      : Array.isArray(filters.location) ? filters.location : [filters.location];
    const groups = rawLocations.flatMap((raw) => {
      if (!String(raw).trim()) return [];
      const inRegion = cityRegion(raw);
      return inRegion ? [cityRegionSql(inRegion)] : groupsForElement(raw);
    });
    if (groups.length > 0) {
      clauses.push(`(${groups.map((g) => g.sql).join(' OR ')})`);
      for (const g of groups) for (const e of g.entries) params.push(...(e.params || [e.param]));
    }
  }

  // Posted — time window. Accepts Nh / Nd / Nw / Nm (e.g. 2h, 6h, 24h, 7d, 30d, 90d, 3m).
  // (Old code only knew 24h/7d/30d/90d and silently ignored anything else — so "2h" and
  // the documented "3m" did nothing at all.)
  if (filters.posted) {
    // Shared parser (utils/posted-window.js) so this and the index path cannot disagree about
    // what "7days" means. The regex that used to live here accepted "7d" but not "7days", and
    // an unparsed value added NO clause at all — the filter silently did nothing and the query
    // degraded to the expensive unfiltered one.
    const parsed = parsePostedWindow(filters.posted);
    if (parsed) {
      const { n, unit } = parsed; // n is an integer — safe to interpolate
      {
        // Filter on the date the UI shows as "Posted": posted_at when the source provides it,
        // else first_seen_at (which equals created_at — the UI's own fallback). Filtering on
        // first_seen_at alone surfaced freshly-crawled but long-posted listings (a newly
        // onboarded company's back-catalog) under "last 24h" — 94% of results weren't actually
        // posted in-window. Per-row single value => still monotonic across windows.
        //
        // This used to be spelled as an OR to keep planner estimates accurate, because no
        // posted_at index existed. One does now, so the COALESCE form is both equivalent and
        // indexable — see below.
        if (isPostgres) {
          const t = `NOW() - INTERVAL '${n} ${unit}'`;
          // COALESCE, not the OR form, so it can use idx_jobs_active_posted_ats — an
          // expression index on (COALESCE(posted_at, first_seen_at), ats). The OR form is
          // logically identical but unindexable, and countActive over it took 60s for a
          // 24h+ats filter; via the index the same count is 1.6s.
          clauses.push(`COALESCE(j.posted_at, j.first_seen_at) >= ${t}`);
        } else {
          // SQLite has no 'weeks' modifier — express weeks as days.
          const sUnit = unit === 'weeks' ? 'days' : unit;
          const sN = unit === 'weeks' ? n * 7 : n;
          const t = `datetime('now', '-${sN} ${sUnit}')`;
          clauses.push(`(j.posted_at >= ${t} OR (j.posted_at IS NULL AND j.first_seen_at >= ${t}))`);
        }
      }
    }
  }

  // Remote filter (uses indexed boolean column)
  if (filters.remote === 'true') {
    clauses.push('j.is_remote = true');
  }

  // Remote worldwide filter
  if (filters.remoteWorldwide === 'true') {
    clauses.push('j.remote_worldwide = true');
  }

  // Visa sponsorship filter
  if (filters.visa) {
    clauses.push('j.visa_sponsorship = ?');
    params.push(filters.visa);
  }

  // Experience level filter — multi-value (SQL IN)
  {
    const levels = toList(filters.experienceLevel);
    if (levels.length > 0) {
      clauses.push(`j.experience_level IN (${levels.map(() => '?').join(', ')})`);
      params.push(...levels);
    }
  }

  // Phase 3 enrichment filters, the same semantics as the search path (jobs-search buildFilter).
  if (filters.skills) {
    const ids = filters.skillIds || [];
    if (ids.length && isPostgres) { clauses.push('j.skill_ids && ?::int[]'); params.push(ids); }
    else clauses.push('1 = 0');
  }
  for (const [key, col] of [['jobFunction', 'job_function'], ['education', 'education_min']]) {
    const vals = toList(filters[key]);
    if (vals.length) { clauses.push(`j.${col} IN (${vals.map(() => '?').join(', ')})`); params.push(...vals); }
  }

  // Exact filters
  if (filters.companyId) {
    clauses.push('j.company_id = ?');
    params.push(filters.companyId);
  }
  {
    // ATS filter now uses toList so callers may pass either an array OR a
    // comma-separated string (the route handler historically split on commas,
    // but with toList we accept both forms transparently).
    const atsList = toList(filters.ats);
    if (atsList.length > 0) {
      clauses.push(`j.ats IN (${atsList.map(() => '?').join(', ')})`);
      params.push(...atsList);
    }
  }

  return { clauses, params, needsJoin };
}

const jobsRepo = {
  async findActive(filters = {}) {
    const { clauses, params, needsJoin } = buildFilters(filters);

    // Always join companies for company data in response
    // Optionally include description (excluded by default for performance)
    const descCol = filters.includeDescription ? ', j.description' : '';
    const cols = `SELECT j.id, j.external_id, j.company_id, j.ats, j.title, j.department,
        j.location, j.workplace_type, j.employment_type, j.salary_min, j.salary_max,
        j.salary_currency, j.salary_interval, j.salary_min_annual, j.salary_max_annual,
        j.url, j.posted_at, j.first_seen_at,
        j.is_remote, j.remote_worldwide, j.visa_sponsorship, j.experience_level,
        c.domain, c.ats_slug, c.company_name, c.logo_url${descCol}`;

    // Newest posted first, like the index path (posted_ts). With ORDER BY <date> DESC + LIMIT the
    // planner walks a date index (now idx_jobs_active_posted_ats, which leads with the same
    // COALESCE) in date order and filters each row, ignoring the GIN index, because it assumes it will hit
    // the LIMIT quickly. Add a location/ats filter and it must walk far deeper — that is the
    // shape that ran 100-240s on 2026-08-05 and exhausted the pool.
    //
    // Materialising the filter first drops the ORDER BY that makes the date index look
    // attractive, so the GIN index is used and the sort covers only matching rows. Applied
    // ONLY when the search is narrowed, because measured on 2.8M live jobs:
    //   bare common term ("software")     order-then-filter   379ms | CTE 10,653ms
    //   bare rare term                                        264ms | CTE    236ms
    //   term + location + ats                               1,305ms | CTE    537ms
    // A bare keyword matches plenty of recent jobs, so the date walk fills the LIMIT almost
    // immediately and materialising every match instead is 28x worse.
    const narrowed = !!(filters.location || filters.ats || filters.companyId
      || filters.employmentType || filters.experienceLevel
      || filters.skills || filters.jobFunction || filters.education);

    let sql;
    if (isPostgres && filters.q && narrowed) {
      sql = `WITH matched AS MATERIALIZED (
          SELECT j.id, COALESCE(j.posted_at, j.first_seen_at) AS posted, j.random_rank
            FROM jobs j JOIN companies c ON j.company_id = c.id
           WHERE ${clauses.join(' AND ')}
        )
        ${cols}
          FROM matched m
          JOIN jobs j ON j.id = m.id
          JOIN companies c ON j.company_id = c.id
         ORDER BY m.posted DESC, m.random_rank`;
    } else {
      sql = `${cols}
      FROM jobs j JOIN companies c ON j.company_id = c.id
      WHERE ${clauses.join(' AND ')}
      ORDER BY COALESCE(j.posted_at, j.first_seen_at) DESC, j.random_rank`;
    }

    if (filters.limit) {
      sql += ' LIMIT ?';
      params.push(filters.limit);
      if (filters.offset) {
        sql += ' OFFSET ?';
        params.push(filters.offset);
      }
    }

    const { rows } = await query(sql, params);
    return rows;
  },

  async countActive(filters = {}) {
    const { clauses, params, needsJoin } = buildFilters(filters);

    // For unfiltered counts on Postgres, use fast estimated count
    const isUnfiltered = clauses.length === 1 && clauses[0] === SEARCHABLE;
    if (isUnfiltered && isPostgres) {
      const { rows } = await query(
        "SELECT reltuples::bigint AS count FROM pg_class WHERE relname = 'jobs'"
      );
      const estimate = parseInt(rows[0]?.count, 10);
      // Use estimate if reasonable (> 0), otherwise fall back to exact
      if (estimate > 0) return estimate;
    }

    // Counting is capped. An exact count has to visit every matching row, so it scales with
    // how popular the filter is rather than with what the user sees: a filter matching 1.4M
    // jobs was costing 40-60s under load while the 20 rows actually rendered took ~300ms.
    // Stopping at COUNT_CAP+1 makes the cost bounded no matter how broad the search.
    //
    // The cap is deliberately far beyond real paging (10,000 = 200 pages at 50/page). Callers
    // can tell a capped count from an exact one because it comes back as exactly COUNT_CAP+1.
    const inner = needsJoin
      ? `SELECT 1 FROM jobs j JOIN companies c ON j.company_id = c.id WHERE ${clauses.join(' AND ')} LIMIT ${COUNT_CAP + 1}`
      : `SELECT 1 FROM jobs j WHERE ${clauses.join(' AND ')} LIMIT ${COUNT_CAP + 1}`;

    const { rows } = await query(`SELECT COUNT(*) as count FROM (${inner}) t`, params);
    return parseInt(rows[0].count, 10);
  },

  async findById(id) {
    const { rows } = await query(
      `SELECT j.*, c.domain, c.ats_slug, c.company_name, c.logo_url FROM jobs j
       JOIN companies c ON j.company_id = c.id WHERE j.id = ?`,
      [id]
    );
    return rows[0] || null;
  },

  async syncForCompany(companyId, ats, incomingJobs, { partial = false, company = null } = {}) {
    let added = 0;
    let updated = 0;
    let seen = 0;

    // ATS demo/sandbox boards are not employers (FA-053): real candidates' applications went into
    // six of them. This is the one function every crawler, feed loader and import funnels through,
    // so it is where a sandbox posting is stopped. The company is judged by its slug and
    // career_url, each posting by its own URL (a third-party feed files jobs under its own
    // namespace, so only the URL names the real board). What is dropped here is simply never
    // stored; a board dropped in full leaves incomingJobs empty, which the absence counter below
    // treats as "the adapter returned nothing" and so never retires the board's existing rows —
    // that is the retire script's job, run by a person.
    // `company` ({ ats_slug, career_url }) is optional: the crawlers already hold both from the query
    // that claimed the company, so they hand them in and this costs no extra round trip (against a
    // remote database that is one per company sync). Without it, one lookup by id. The lookup must
    // not be able to fail a sync, so a failed read just means a URL-only check. SANDBOX_REJECT=off
    // skips all of it.
    let rejected = 0;
    let noText = 0; // postings left out because they can never show text (noTextSkip)
    let tooOld = 0; // new postings left out because their own date is past the board's cap
    if (sandboxGuard.sandboxMode() !== 'off') {
      let board = company;
      if (!board) {
        board = (await query('SELECT ats_slug, career_url FROM companies WHERE id = ?', [companyId])
          .catch(() => ({ rows: [] }))).rows[0];
      }
      const guarded = sandboxGuard.filterPostings(
        incomingJobs,
        { ats, slug: board && board.ats_slug, careerUrl: board && board.career_url },
        { source: 'syncForCompany' }
      );
      incomingJobs = guarded.kept;
      rejected = guarded.rejected.length;
    }

    // Phase 2.1 (migrations/0015): a board merged into a main board files its postings under the
    // main board. The insert trigger redirects every write; the reads and the absence step here
    // must look at the same row, so they use `owner`. `sources` counts the crawled rows of the
    // board: when more than one site is crawled (a Workday tenant's sites), no single crawl sees the
    // whole board, so absence is not counted from it (held 'multi_source'); the 7-day unverified
    // pass (src/tasks/mark-unverified.js) scans such boards instead. The lookup must not fail a
    // sync: on an error, or before the column exists, the board is its own owner, as before.
    let owner = companyId;
    let sources = 1;
    if (isPostgres) {
      const r = await query(
        `SELECT coalesce(c.canonical_id, c.id) AS owner,
                (SELECT count(*) FROM companies s
                  WHERE (s.id = coalesce(c.canonical_id, c.id) OR s.canonical_id = coalesce(c.canonical_id, c.id))
                    AND s.status = 'active') AS sources
           FROM companies c WHERE c.id = ?`,
        [companyId]
      ).catch(() => ({ rows: [] }));
      if (r.rows && r.rows[0] && r.rows[0].owner != null) {
        owner = Number(r.rows[0].owner);
        sources = Number(r.rows[0].sources) || 1;
      }
    }

    // NOTE: posting age is mostly a query-time concern (the board shows 30 days, utils/board-age.js).
    // We used to drop >30-day-old postings from the incoming set before upserting, which meant any
    // company whose live inventory skewed old never got those rows' last_seen_at refreshed. So a
    // posting already STORED is always upserted. Only a posting met for the first time when its own
    // date is already past the cap is left out (tooOld, 2026-12-15): it would never be shown.
    //
    // Removal no longer happens here at all. It used to be list-diff based (mark
    // removed_at on any stored external_id missing from this sync's incoming set),
    // guarded by a >50%-missing skip heuristic meant to protect against partial API
    // responses. In production that guard caused more harm than it prevented: it
    // conflated "adapter had a bad response" with "this company's inventory
    // genuinely shrank," freezing real closures forever (confirmed via ashby's
    // jerry.ai: 350 stored -> 48 actually open, frozen because 97% were "missing").
    // Worse, list-diffing itself is unreliable — external_id churn (a job reposted
    // under a new id while still live at the same URL) showed up independently on
    // both Greenhouse (bayada: 603 "missing" jobs, 15/15 HTTP-verified still alive)
    // and Workday (stout, same pattern at 23-job scale) — see
    // docs/DATA-QUALITY-PLAN.md and the project_greenhouse_external_id_churn memory.
    // A blind list-diff would have deleted hundreds of live jobs.
    //
    // UPDATE 2026-09-28: HTTP-verifying every missing job could not keep up. On the VPS, where this
    // branch runs, 2.6M live jobs on successfully-crawled companies had not been seen for 3+ days.
    // Removal is back, as main's consecutive-absence counter (end of this function): a job must be
    // missing from ABSENT_LIMIT successful syncs IN A ROW, so one flaky response retires nothing,
    // and an id that churned while the posting stayed live leaves only its stale duplicate behind.
    //
    // pruneDeadJobs() in src/tasks/dead-job-check.js still runs alongside it: it only marks a job
    // removed on an HTTP-confirmed 404/410 or an explicit "no longer available" page — never on
    // a diff heuristic. Its eligibility query is extended to prioritize jobs whose
    // company just completed a sync that didn't touch them (see there), so the
    // "missing from latest sync" population gets verified promptly instead of
    // waiting out the general 30-day-old rotation.

    // Presence-only records (`{ external_id, seenOnly: true }`): postings the adapter listed but did
    // not re-read because their text is already stored (the Workday crawl, opts.describedIds).
    // They must NOT go through the upsert below: with no title, place or description it would
    // overwrite raw_data and recompute is_remote / remote_worldwide / role_category from nothing.
    // They are only marked seen (one batched UPDATE in the transaction), and they stay in
    // incomingJobs, so the absence counter below counts them as present. A full row for the same
    // id wins over a presence-only one.
    const fullJobs = [];
    const seenOnlyIds = new Set();
    for (const j of incomingJobs) {
      if (j && j.seenOnly) seenOnlyIds.add(j.external_id);
      else fullJobs.push(j);
    }
    for (const j of fullJobs) seenOnlyIds.delete(j.external_id);

    await transaction(async (tx) => {
      // Every stored row of this board, removed ones included: their ids are passed to the
      // upsert below so it never draws a new id for a row that already exists.
      // text_state is read with length/equality checks only, so no stored text is fetched.
      const { rows: storedJobs } = await tx.query(
        `SELECT id, external_id, removed_at,
                CASE WHEN description IS NULL OR description = '' THEN 'none'
                     WHEN description = '${NO_TEXT_MARK}' THEN 'empty' ELSE 'text' END AS text_state
           FROM jobs WHERE company_id = ?`,
        [owner]
      );
      const existingMap = new Map(storedJobs.filter(j => j.removed_at == null).map(j => [j.external_id, j.id]));
      const storedIds = new Map(storedJobs.map(j => [j.external_id, j.id]));
      const storedText = new Map(storedJobs.map(j => [j.external_id, j.text_state]));

      // Deduplicate by external_id before batching. A multi-row INSERT ... ON CONFLICT
      // errors outright ("cannot affect row a second time") if one statement carries the
      // same conflict key twice, and adapters do occasionally emit a duplicate posting.
      // Last occurrence wins, which is what the old row-at-a-time loop ended up with.
      // Postings that can never show text are then left out (noTextSkip).
      // A description that is not text (an empty template, 'N/A') is stored as none, so the
      // backfill fetches the posting's text and search does not show the stub (utils/job-text.js).
      const deduped = [...new Map(fullJobs.map(j => [j.external_id, j])).values()]
        .filter((j) => !noTextSkip(j, ats, storedText.get(j.external_id)) || (noText++, false))
        .filter((j) => storedIds.has(j.external_id) || !postedTooOld(j.posted_at) || (tooOld++, false))
        // A "posted" date more than a day in the future is not a date (9999-01-16 from Avature,
        // 2028 from Zoho; 2026-12-15): stored as unknown, so first_seen_at stands in for it.
        .map((j) => (postedInFuture(j.posted_at) ? { ...j, posted_at: null } : j))
        .map((j) => (j.description && !hasText(j.description) ? { ...j, description: null } : j));

      for (const job of deduped) {
        if (existingMap.has(job.external_id)) updated++;
        else added++;
      }

      // Insert in chunks rather than one statement per job. The whole loop runs inside a
      // single transaction, so a round-trip per job meant a big tenant held its connection
      // (as "idle in transaction") for minutes — with ~11 crawlers doing that concurrently
      // the essential-2 40-connection cap was permanently near exhaustion. Batching cuts
      // round-trips ~200x and the hold time from minutes to seconds.
      //
      // CHUNK is bounded by Postgres's 65535 bind-parameter ceiling: 24 params/row, so
      // 200 rows = 4800 params, comfortably clear.
      const CHUNK = 200;
      for (let i = 0; i < deduped.length; i += CHUNK) {
        const slice = deduped.slice(i, i + CHUNK);
        // The row's stored id when it has one. INSERT ... ON CONFLICT evaluates the id default
        // (nextval) BEFORE it finds the conflict, so an upsert of an existing row used to burn
        // one sequence value per row per sync: ~20-29M ids a day against ~107k new jobs, and
        // jobs.id is a 32-bit integer (2,097,533,124 of 2,147,483,647 used on 2026-12-10).
        // Naming the id skips the default; the conflict on (external_id, company_id) still
        // routes the row to the UPDATE, so nothing else changes. New rows still take DEFAULT
        // (Postgres) or NULL (SQLite's INTEGER PRIMARY KEY assigns one).
        const rowTail = `?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`;
        const rowSqls = [];
        const params = [];
        for (const job of slice) {
          const knownId = storedIds.get(job.external_id);
          if (knownId != null) { rowSqls.push(`(?, ${rowTail}`); params.push(knownId); }
          else if (isPostgres) rowSqls.push(`(DEFAULT, ${rowTail}`);
          else { rowSqls.push(`(?, ${rowTail}`); params.push(null); }
          params.push(
            job.external_id, owner, ats,
            job.title, job.department || null, job.location,
            // Normalised here rather than at each caller: every sync path (worker queue,
            // local crawler, demand crawl) funnels through this insert, and each ATS spells
            // the same type differently. Storing raw gave 4,784 distinct values.
            normalizeWorkplaceType(job.workplace_type), normalizeEmploymentType(job.employment_type),
            job.salary_min || null, job.salary_max || null,
            job.salary_currency || null, job.salary_interval || null,
            job.description || null, job.url, job.posted_at || null,
            JSON.stringify(job.raw_data || null),
            job.visa_sponsorship || '',
            job.experience_level || '',
            job.is_remote || false,
            job.remote_worldwide || false,
            // Derived once here rather than by a ~25-branch CASE over every live job at query
            // time — that made /api/roles a 40s scan the router killed at 30s.
            classifyRoleCategory(job.title),
            // Derived here, not at query time: salary_min/max are TEXT and their interval
            // varies per posting, so this is the only comparable number a filter can use.
            annualiseSalary(job.salary_min, job.salary_interval),
            annualiseSalary(job.salary_max, job.salary_interval),
            // The text's identity (src/enrich/description-hash.js). NULL when the crawl carried
            // no description, which keeps the stored hash below.
            job.description ? descriptionSha1(job.description) : null
          );
        }

        await tx.query(
          `INSERT INTO jobs (
            id, external_id, company_id, ats, title, department, location,
            workplace_type, employment_type,
            salary_min, salary_max, salary_currency, salary_interval,
            description, url, posted_at, raw_data,
            visa_sponsorship, experience_level, is_remote, remote_worldwide,
            role_category, salary_min_annual, salary_max_annual, description_sha1,
            first_seen_at, last_seen_at
          )
          VALUES ${rowSqls.join(', ')}
          ON CONFLICT(external_id, company_id) DO UPDATE SET
            title = EXCLUDED.title,
            department = EXCLUDED.department,
            location = COALESCE(EXCLUDED.location, jobs.location),
            -- COALESCE for the same reason as salary below: Workday, Personio and SmartRecruiters
            -- list responses carry no description, so their crawl sends NULL here every sync and
            -- would erase the tag backfill-descriptions read from the description afterwards.
            -- ENRICHED: the row carries LLM-enriched values (tasks/apply-enrichments.js) and this
            -- crawl's text is the one they were read from. The crawl's own values come from the
            -- regex classifiers, which agreed with the reference model on seniority 33% of the time
            -- against the LLM's 85% (2026-12-10), so they must not overwrite enriched values on
            -- every sync. A changed text voids the enrichment (enriched_at below) and the crawl's
            -- values apply again until it is re-enriched.
            workplace_type = CASE WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND jobs.workplace_type IS NOT NULL THEN jobs.workplace_type
                                  ELSE COALESCE(EXCLUDED.workplace_type, jobs.workplace_type) END,
            -- A feed row whose type and date were read from its ATS (ats_facts_at) keeps them:
            -- the feed re-sends its own values every sync (tasks/feed-ats-facts.js). Rows the
            -- board crawls itself never carry the mark, so this changes nothing for them.
            -- And a sync that carries no type keeps the stored one, as location and salary do. A
            -- Workday detail call that fails (a 429 in a burst, a timeout) sends NULL type and date
            -- but keeps the description, so the row reached FastApply's matcher with no type and
            -- no date until the next good sync: 15-21% of Workday rows on 2026-11-16..18 (after
            -- #99 widened the detail calls), against 0-5% before. A "Full time" role went to a
            -- candidate who takes contract work only, and a 237-day posting passed the 180-day
            -- rule (FastApply pref-match 2026-11-18).
            employment_type = CASE WHEN jobs.ats_facts_at IS NOT NULL THEN jobs.employment_type
                                   WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND jobs.employment_type IS NOT NULL THEN jobs.employment_type
                                   ELSE COALESCE(EXCLUDED.employment_type, jobs.employment_type) END,
            -- Derived from title, so it must follow the title on re-sync; a repost with a
            -- changed title would otherwise keep the old category forever.
            role_category = EXCLUDED.role_category,
            -- COALESCE, not a plain overwrite. Several ATS (paylocity, workable, ...) carry
            -- no salary in the list response, so the adapter passes NULL every sync — an
            -- unconditional assignment therefore ERASED anything the description/salary
            -- backfill had recovered. Measured: of 29,710 salaries a one-time paylocity
            -- sweep recovered over 18.5h, only ~2.6k survived, and jobs not re-synced in
            -- the last 3h still held salary at 9.8% vs 2.0% for those that were.
            -- Trade-off is the same one description already makes: a salary an employer
            -- genuinely removes stays until the row is replaced.
            salary_min = CASE WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND (jobs.salary_min IS NOT NULL OR jobs.salary_max IS NOT NULL) THEN jobs.salary_min ELSE COALESCE(EXCLUDED.salary_min, jobs.salary_min) END,
            salary_max = CASE WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND (jobs.salary_min IS NOT NULL OR jobs.salary_max IS NOT NULL) THEN jobs.salary_max ELSE COALESCE(EXCLUDED.salary_max, jobs.salary_max) END,
            salary_currency = CASE WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND (jobs.salary_min IS NOT NULL OR jobs.salary_max IS NOT NULL) THEN jobs.salary_currency ELSE COALESCE(EXCLUDED.salary_currency, jobs.salary_currency) END,
            salary_interval = CASE WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND (jobs.salary_min IS NOT NULL OR jobs.salary_max IS NOT NULL) THEN jobs.salary_interval ELSE COALESCE(EXCLUDED.salary_interval, jobs.salary_interval) END,
            -- Must follow the same COALESCE as the columns they are derived from, or a sync
            -- that carries no salary would blank the annualised copy while the raw values
            -- survive, and the two would disagree.
            salary_min_annual = CASE WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND (jobs.salary_min IS NOT NULL OR jobs.salary_max IS NOT NULL) THEN jobs.salary_min_annual ELSE COALESCE(EXCLUDED.salary_min_annual, jobs.salary_min_annual) END,
            salary_max_annual = CASE WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND (jobs.salary_min IS NOT NULL OR jobs.salary_max IS NOT NULL) THEN jobs.salary_max_annual ELSE COALESCE(EXCLUDED.salary_max_annual, jobs.salary_max_annual) END,
            -- description and raw_data are the two large (TOASTed) columns, and nearly every
            -- sync re-sends them unchanged. Assigning EXCLUDED.* writes a fresh TOAST copy even
            -- when it is byte-identical; handing back jobs.* keeps the stored pointer, so nothing
            -- is rewritten. Measured on the prod schema and settings (isolated instance, 2,000
            -- realistic jobs, unchanged re-sync): WAL 27.3 MB -> 3.6 MB steady state, 43.9 MB ->
            -- 4.2 MB right after a checkpoint. The rewrites had the VPS writing ~29 GB of WAL an
            -- hour and queueing commits on WALWrite (2026-09-26).
            description = CASE WHEN EXCLUDED.description IS NOT NULL
                                AND EXCLUDED.description IS DISTINCT FROM jobs.description
                               THEN EXCLUDED.description ELSE jobs.description END,
            url = EXCLUDED.url,
            posted_at = CASE WHEN jobs.ats_facts_at IS NOT NULL THEN jobs.posted_at
                             ELSE COALESCE(EXCLUDED.posted_at, jobs.posted_at) END,
            raw_data = CASE WHEN EXCLUDED.raw_data IS DISTINCT FROM jobs.raw_data
                            THEN EXCLUDED.raw_data ELSE jobs.raw_data END,
            visa_sponsorship = CASE WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND jobs.visa_sponsorship != '' THEN jobs.visa_sponsorship
                                    WHEN EXCLUDED.visa_sponsorship != '' THEN EXCLUDED.visa_sponsorship ELSE jobs.visa_sponsorship END,
            experience_level = CASE WHEN (jobs.enriched_at IS NOT NULL AND (EXCLUDED.description_sha1 IS NULL OR EXCLUDED.description_sha1 = jobs.description_sha1)) AND jobs.experience_level != '' THEN jobs.experience_level
                                    WHEN EXCLUDED.experience_level != '' THEN EXCLUDED.experience_level ELSE jobs.experience_level END,
            -- The hash follows the text; a crawl without text keeps it. A different text voids the
            -- enrichment, so the row is picked up for re-enrichment (enriched_at IS NULL).
            description_sha1 = COALESCE(EXCLUDED.description_sha1, jobs.description_sha1),
            enriched_at = CASE WHEN EXCLUDED.description_sha1 IS NOT NULL AND jobs.description_sha1 IS NOT NULL
                                AND EXCLUDED.description_sha1 != jobs.description_sha1 THEN NULL
                               ELSE jobs.enriched_at END,
            -- Derived from workplace_type, so they are kept together with it: a crawl that could
            -- not tag the job must not reset the flags read from its description.
            is_remote = CASE WHEN EXCLUDED.workplace_type IS NULL AND jobs.workplace_type IS NOT NULL
                             THEN jobs.is_remote ELSE EXCLUDED.is_remote END,
            remote_worldwide = CASE WHEN EXCLUDED.workplace_type IS NULL AND jobs.workplace_type IS NOT NULL
                                    THEN jobs.remote_worldwide ELSE EXCLUDED.remote_worldwide END,
            last_seen_at = datetime('now'),
            -- Seen again, so any accumulated absence is void. This is what makes the counter
            -- safe: a job that flickers out of one response and back into the next never
            -- approaches the threshold, so a flaky adapter cannot retire anything.
            absent_syncs = 0,
            removed_at = NULL`,
          params
        );
      }

      // Mark the presence-only postings seen: the same three columns the upsert's conflict branch
      // sets, nothing else, so nothing the search index stores changes and the index trigger does
      // not re-queue them (it ignores last_seen_at and absent_syncs) -- unless removed_at flips
      // back to NULL, which re-indexes a job that is live again, as the upsert does. An id with no
      // row (deleted since the crawler read the stored set) updates nothing; the next crawl, not
      // finding it stored, reads it in full.
      if (seenOnlyIds.size) {
        const ids = [...seenOnlyIds];
        if (isPostgres) {
          const r = await tx.query(
            `UPDATE jobs SET last_seen_at = datetime('now'), absent_syncs = 0, removed_at = NULL
              WHERE company_id = ? AND external_id = ANY(?::text[])`,
            [owner, ids]
          );
          seen += r.rowCount || 0;
        } else {
          // SQLite has no arrays: an IN list, chunked under its bind-parameter limit.
          for (let i = 0; i < ids.length; i += 500) {
            const part = ids.slice(i, i + 500);
            const r = await tx.query(
              `UPDATE jobs SET last_seen_at = datetime('now'), absent_syncs = 0, removed_at = NULL
                WHERE company_id = ? AND external_id IN (${part.map(() => '?').join(', ')})`,
              [owner, ...part]
            );
            seen += r.rowCount || 0;
          }
        }
      }
    });

    // ---- Absence counting. The replacement for the list-diff removal that was ripped out.
    //
    // Everything the adapter returned has just had absent_syncs reset to 0 by the upsert above
    // (or, for a presence-only record, by the seen UPDATE).
    // So anything still live for this company with an external_id OUTSIDE the incoming set was
    // missing from this sync — increment it. When a job has been missing from ABSENT_LIMIT
    // consecutive successful syncs, retire it.
    //
    // THREE THINGS MUST BE TRUE BEFORE A SYNC IS ALLOWED TO COUNT, because the failure mode here
    // is deleting live jobs in bulk and that is exactly what killed the previous design:
    //
    //   1. the adapter returned SOMETHING. An empty set is an adapter failure, never evidence
    //      that an employer closed every job at once.
    //   2. the caller did not flag the set as partial. Adapters that page against a hard ceiling
    //      (amazon's 10,000-offset cap, google's bounded sweep) report meta.capped, and a
    //      knowingly-short set must not be read as absence.
    //   3. removal is opt-in via SYNC_ABSENCE_REMOVAL=1. Counting starts immediately and is
    //      harmless, so the counter can be observed accumulating for days before anything is
    //      wired to act on it. That ordering is deliberate — the numbers get checked first.
    let removed = 0;
    let held = null; // why removal was skipped this sync, if it was: 'skip_ats' | 'mass_removal' | 'multi_source'
    // Postgres only: absent_syncs is added under the isPostgres branch in schema.js, so on
    // SQLite (the local dev database) the column does not exist and these statements would
    // throw on every sync.
    const countable = isPostgres && !partial && incomingJobs.length > 0 && sources <= 1;
    if (isPostgres && sources > 1) held = 'multi_source';
    if (countable) {
      // Presence-only records included: a posting listed but not re-read is present.
      const incomingIds = [...new Set(incomingJobs.map((j) => j.external_id))];
      try {
        // `?` throughout — connection.js rewrites them to $1, $2 ... in order. Hand-writing a
        // literal $2 alongside a ? works today but silently mis-binds the moment a placeholder
        // is added above it.
        await query(
          `UPDATE jobs SET absent_syncs = absent_syncs + 1
            WHERE company_id = ? AND removed_at IS NULL
              AND external_id <> ALL(?::text[])`,
          [owner, incomingIds]
        );
        if (process.env.SYNC_ABSENCE_REMOVAL === '1') {
          // Rule A guards (2026-12-04), in order:
          //   a. platforms in ABSENCE_REMOVAL_SKIP_ATS (default workday) never remove here; their
          //      counts were shown wrong (see absenceRemovalSkipAts).
          //   b. nothing is due -> stop. Served by idx_jobs_absent_syncs (partial on
          //      absent_syncs > 0), so the common case costs one small index read.
          //   c. the mass-removal guard: more than half of a 20+ job board going at once is held
          //      and logged. The counter keeps climbing, so a real mass closure is still visible in
          //      absent3 and the dry run (scripts/removal-dry-run.js) for a person to act on.
          if (absenceRemovalSkipAts().has(String(ats || '').toLowerCase())) {
            held = 'skip_ats';
          } else {
            const { rows: due } = await query(
              `SELECT count(*) AS n FROM jobs
                WHERE company_id = ? AND removed_at IS NULL AND absent_syncs >= ?`,
              [owner, ABSENT_LIMIT]
            );
            const doomed = Number(due[0] && due[0].n) || 0;
            if (doomed > 0) {
              const { rows: lv } = await query(
                'SELECT count(*) AS n FROM jobs WHERE company_id = ? AND removed_at IS NULL',
                [owner]
              );
              const live = Number(lv[0] && lv[0].n) || 0;
              if (massRemovalHeld(doomed, live)) {
                held = 'mass_removal';
                logger.warn({ companyId, ats, doomed, live },
                  'absence removal held: would retire more than half of the board (likely an adapter fault)');
              } else {
                const { rows } = await query(
                  `UPDATE jobs SET removed_at = datetime('now'), removed_reason = ?
                    WHERE company_id = ? AND removed_at IS NULL AND absent_syncs >= ?
                    RETURNING id`,
                  [ABSENT_REASON, owner, ABSENT_LIMIT]
                );
                removed = rows.length;
              }
            }
          }
        }
      } catch (err) {
        // Absence accounting must never fail a sync — the jobs themselves are already committed.
        logger.warn({ companyId, err: err.message }, 'absence counting failed (sync itself succeeded)');
      }
    }

    logger.info({ companyId, owner: owner === companyId ? undefined : owner, added, updated, seen, seenOnly: seenOnlyIds.size, removed, rejected, noText, tooOld, countable, held }, 'Job sync diff complete');
    return { added, updated, seen, removed, rejected, noText, tooOld, held };
  },
};

module.exports = jobsRepo;
module.exports.COUNT_CAP = COUNT_CAP;
module.exports._buildFilters = buildFilters; // exported for tests
module.exports.ABSENT_LIMIT = ABSENT_LIMIT;
module.exports.ABSENT_REASON = ABSENT_REASON;
module.exports.absenceRemovalSkipAts = absenceRemovalSkipAts;
module.exports.massRemovalHeld = massRemovalHeld;
module.exports.SEARCHABLE = SEARCHABLE;
module.exports.noTextSkip = noTextSkip;
