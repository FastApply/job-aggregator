'use strict';
/**
 * Reads one location element as a city inside a region: "Portland, Oregon", "London, ON",
 * "Tbilisi, Georgia", "Portland, Oregon, United States".
 *
 * Read as two places it means "Portland OR Oregon", which returns the whole state. Anything else
 * ("Lagos, Nigeria", "Georgia, United States", "California, Texas", "New York, NY") returns null
 * and is read as before.
 */
const {
  resolveCountry, norm, NAME, FOREIGN_BY_CITY_STATE,
} = require('./location-countries');
const { US_STATE_CODES } = require('./location-places');
const { NAME_TO_CODE } = require('./location-subdivisions');
const { regionCountries } = require('./location-regions');

// Every state and province, as [name, code, country]. Montana and Victoria are left out of the
// indexer's tables (their codes are also Malta's, and Victoria is also a city), not out of this.
const SUBDIVISIONS = [
  ['montana', 'mt', 'us'],
  ['victoria', 'vic', 'au'],
  ...Object.entries(US_STATE_CODES).map(([name, code]) => [name, code, 'us']),
  ...Object.entries(NAME_TO_CODE).map(([name, [code, country]]) => [name, code, country]),
];
const SUBDIVISION_TERMS = new Set(SUBDIVISIONS.flatMap(([name, code]) => [name, code]));

const NOT_A_CITY = new Set(['remote', 'hybrid', 'onsite', 'on site', 'on-site', 'anywhere', 'worldwide']);

const fold = (term) => norm(term).replace(/\./g, '').replace(/\s+/g, ' ').trim();

function isCity(term) {
  const t = fold(term);
  // Victoria is a state and the capital of British Columbia.
  return !!t && !NOT_A_CITY.has(t) && (t === 'victoria' || !SUBDIVISION_TERMS.has(t))
    && !resolveCountry(term) && !regionCountries(term);
}

/** What a region term can mean: state or province names and codes, and country codes. */
function regionReadings(term) {
  const t = fold(term);
  const matches = SUBDIVISIONS.filter(([name, code]) => name === t || code === t);
  const countries = new Set();
  // "Georgia" is a US state and a country. Other ambiguous country names are not regions:
  // "Fort Wayne, Angola" is two towns.
  if (t === 'georgia') countries.add(resolveCountry(t).code);
  // "CA" in "Toronto, CA" and "DE" in "Berlin, DE" are countries as well as states.
  if (t.length === 2 && matches.length && NAME.has(t)) countries.add(t);
  if (!matches.length && !countries.size) return null;

  const names = new Set(matches.map(([name]) => name));
  if (countries.size && t.length > 2) names.add(t);
  return {
    names: [...names],
    codes: matches.map(([, code, country]) => [code, country]),
    countries: [...countries],
  };
}

// "Washington, DC": the city is also a state's name, so only the district itself counts.
const DISTRICT = new Set(['dc', 'district of columbia']);
const DISTRICT_READING = {
  names: ['district of columbia', 'd c', 'd.c'], codes: [['dc', 'us']], countries: [], strict: true,
  repeated: [],
};
const WASHINGTON = new Set(['washington', 'washington dc', 'washington d c']);

// Names a search box takes that postings write another way.
const CITY_ALIASES = new Map([['nyc', 'new york'], ['new york city', 'new york']]);

/** The readings of a region for one city. */
function readingsFor(city, region) {
  const readings = regionReadings(region);
  if (!readings) return null;
  // "Chennai, TN" is in India: the same pairs the indexer reads as foreign.
  const foreign = FOREIGN_BY_CITY_STATE.get(`${fold(city)}|${fold(region)}`);
  const countries = foreign
    ? [...new Set([...readings.countries, foreign])] : readings.countries;
  // "Kansas City, Kansas": the name is already in the city, so it says nothing about the state.
  const words = new Set(fold(city).split(' '));
  return {
    ...readings,
    countries,
    names: readings.names.filter((n) => !words.has(n)),
    repeated: readings.names.filter((n) => words.has(n)),
  };
}

/**
 * { city, names, codes, countries, within, country, strict } or null.
 * `within` is every country the region can be in; `country` is the third part, when given.
 * `strict` means a posting naming only the city is not enough.
 */
function cityRegion(element) {
  const text = String(element);
  if (text.includes('|')) return null;
  const parts = text.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 3) return null;
  const district = WASHINGTON.has(fold(parts[0])) && DISTRICT.has(fold(parts[1]));
  const city = district ? 'washington' : CITY_ALIASES.get(fold(parts[0])) || parts[0];
  if (!district && city === parts[0] && !isCity(city)) return null;

  const readings = district ? DISTRICT_READING : readingsFor(city, parts[1]);
  if (!readings) return null;
  const within = [...new Set([...readings.codes.map(([, c]) => c), ...readings.countries])];

  let country = null;
  if (parts.length === 3) {
    const named = resolveCountry(parts[2]);
    if (!named || !within.includes(named.code)) return null;
    country = named.code;
  }
  return { city, ...readings, within, country };
}

/**
 * The state and province tokens that show a posting is somewhere else. The city's own words are
 * left out: "La Jolla" is not in Louisiana.
 */
function otherRegionTerms(city) {
  const folded = fold(city);
  const own = new Set([folded, ...folded.split(/[^a-z0-9']+/)]);
  // The city of Victoria is not in the state of that name, and "VIC" says nothing about it.
  if (folded === 'victoria') own.add('vic');
  return [...SUBDIVISION_TERMS].filter((t) => !own.has(t));
}

module.exports = { cityRegion, otherRegionTerms };
