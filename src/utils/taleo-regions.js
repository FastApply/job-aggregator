'use strict';
/**
 * Where a Taleo posting is when its page names no place search can read, for employers whose
 * postings are ALL in one region: a provincial health authority, a state government, a city school
 * district. A fact about the employer, not a guess about the posting, so it is kept to employers
 * whose own pages show it (quoted below, read 2026-12-16). A multi-region employer never goes here:
 * a wrong place is worse than none.
 *
 * WHY. Alberta Health Services was 122 of the newest 200 live Taleo rows on 2026-12-16 and its pages
 * name only a facility ("Primary Location: Royal Alexandra Hospital"), so none of them matched a
 * search, all of which send a location. With the region they match "Canada" and "Alberta"; with the
 * facility's city (below) they match "Edmonton" too.
 *
 * Only a place that resolves no country is completed; a page that names one keeps it as written.
 */
const { countriesFromLocation } = require('./location-countries');

const ALBERTA = 'Alberta, Canada';

// tenant ({tenant}.taleo.net) -> the region every one of its postings is in.
const TENANT_REGIONS = {
  // Alberta Health Services and Covenant Health (Covenant_External_Career_Site). AHS is the provincial
  // health authority; its postings name Alberta's unions and college ("United Nurses of Alberta",
  // "College of Registered Nurses of Alberta"), and remote ones say "Eligible to work hybrid (on/off
  // site) within Alberta". Covenant's: "As one of Alberta's Top Employers", "travel between sites and
  // other locations throughout Alberta".
  albertahs: ALBERTA,
  // Acute Care Alberta, Primary Care Alberta and Recovery Alberta, the provincial agencies split out of
  // AHS. Taleo sends their career sections (ACA_, PCA_, RA_External_Career_Site) to sites titled
  // "Acute Care Alberta Careers", "Primary Care Alberta Careers", "Recovery Alberta Careers".
  aa340: ALBERTA,
  // NSW Health, the public health system of New South Wales: pages titled "... - NSW Health Careers".
  healthnswgov: 'New South Wales, Australia',
  // Canberra Health Services: "Location: Flexible work arrangements across Canberra Hospital, North
  // Canberra Hospital, Community-based sites".
  acthealth: 'Australian Capital Territory, Australia',
  // Dubai Careers, the Government of Dubai's recruitment portal.
  dsgae: 'Dubai, United Arab Emirates',
  // Hospital Authority, Hong Kong's public hospitals ("Mandatory Provident Fund by Hospital Authority").
  ha: 'Hong Kong',
  // Hong Kong Metropolitan University (both tenant names serve the same board): "Founded in 1989, Hong
  // Kong Metropolitan University (HKMU) ...".
  hkmu: 'Hong Kong',
  ouhk: 'Hong Kong',
  // Chicago Public Schools ("CPS Careers"; "the Chicago and CPS restorative justice community").
  cpsk12il: 'Chicago, Illinois, United States',
  // State of Montana agencies ("Montana Department of Natural Resources and Conservation's mission").
  mtstatejobs: 'Montana, United States',
  // A Texas public school district: "guidelines established by Texas Education Agency, Board of
  // Trustee policies".
  aa142: 'Texas, United States',
  // "Wichita Public School USD 259 Careers".
  aa308: 'Wichita, Kansas, United States',
  // "Clark County School District" (Las Vegas).
  ccsd: 'Nevada, United States',
};

const ALBERTA_TENANTS = new Set(['albertahs', 'aa340']);

// Alberta facility -> its town, as the employers' own career sites list them: each job there shows
// "<zone>, <town>, <facility>" beside its Taleo requisition number (careers.albertahealthservices.ca,
// careers.covenanthealth.ca and aa340.referrals.selectminds.com, their latest-jobs, hot-jobs and
// sitemap-seo landing pages, plain GETs on 2026-12-16; 54 jobs, 35 facilities, no facility under two
// towns). The facility is written exactly as the Taleo page's "Primary Location" line writes it.
// Rebuild or extend with scripts/build-alberta-facility-towns.js. A facility not listed keeps its
// name and gets the province only; no town is inferred.
const ALBERTA_FACILITY_TOWNS = {
  'Alberta Hospital Edmonton': 'Edmonton',
  'Athabasca Healthcare Centre': 'Athabasca',
  'Bow Island Health Centre': 'Bow Island',
  'Brooks Health Centre': 'Brooks',
  'Calgary Correctional Centre': 'Calgary',
  'East Edmonton Health Centre': 'Edmonton',
  'Edmonton Clinic': 'Edmonton',
  'Foothills Medical Centre': 'Calgary',
  'Fort McMurray N Lts HC/Mnt Hlt': 'Fort McMurray',
  'Glenrose Rehabilitation Hsp': 'Edmonton',
  'Grande Prairie Rgnl Hospital': 'Grande Prairie',
  'Grande Prairie Virene Building': 'Grande Prairie',
  'Grey Nuns Community Hospital': 'Edmonton',
  'High Prairie Health Complex': 'High Prairie',
  'Hinton Comm Hlth Ser/Mntl Hlth': 'Hinton',
  'Holy Cross Manor': 'Calgary',
  'Lamont Health Care Centre': 'Lamont',
  'Mayerthorpe Health Centre': 'Mayerthorpe',
  'Mazankowski Heart Institute': 'Edmonton',
  'Medicine Hat Regional Hospital': 'Medicine Hat',
  'Misericordia Community Hosp': 'Edmonton',
  'Olds Hospital and Care Centre': 'Olds',
  'Peter Lougheed Centre': 'Calgary',
  'Red Deer Johnstone Crossing': 'Red Deer',
  'Red Deer Regional Hospital': 'Red Deer',
  'Royal Alexandra Hospital': 'Edmonton',
  'Seventh Street Plaza': 'Edmonton',
  'Sheldon M Chumir Health Centre': 'Calgary',
  'Southport': 'Calgary',
  'Southport Tower': 'Calgary',
  "St. Michael's Health Centre": 'Lethbridge',
  "Stollery Children's Hospital": 'Edmonton',
  'Sturgeon Community Hospital': 'St. Albert',
  'U of A Hospital': 'Edmonton',
  'Wabasca/Desmarais Hlthcare Cnt': 'Wabasca',
};

// Not a place: "Location Negotiable" (NSW Health), "As Per Location", "Various", "Multiple".
const NO_PLACE = /^(location negotiable|negotiable|as per location|various|multiple( locations)?|tbd|n\/a)$/i;

/** The region every posting of this tenant is in, or null. */
function tenantRegion(tenant) {
  return TENANT_REGIONS[String(tenant || '').toLowerCase()] || null;
}

/**
 * The place as stored for a posting of `tenant`: unchanged when it already names a country or the
 * tenant has no region; otherwise the place (with an Alberta facility's town) and the region, or the
 * region alone when the page named no place.
 */
function placeWithRegion(place, tenant) {
  const region = tenantRegion(tenant);
  const text = place == null ? '' : String(place).replace(/\s+/g, ' ').trim();
  if (!region) return text || null;
  if (text && !NO_PLACE.test(text) && countriesFromLocation(text).length) return text;
  if (!text || NO_PLACE.test(text)) return region;
  const town = ALBERTA_TENANTS.has(String(tenant).toLowerCase()) ? ALBERTA_FACILITY_TOWNS[text] : null;
  return [text, town, region].filter(Boolean).join(', ');
}

/** "<zone>, <town>, <facility>" pairs on a SelectMinds list page: [{ requisition, town, facility }]. */
function selectMindsFacilityTowns(html) {
  const out = [];
  const re = /class="location"[^>]*>(?:<span[^>]*>[^<]*<\/span>)?([^<]+)<\/a>[\s\S]{0,1500}?class="field_value">([A-Z]{3}\d+)</g;
  let m;
  while ((m = re.exec(html || '')) !== null) {
    const parts = m[1].replace(/&amp;/g, '&').replace(/&#0?39;|&apos;/g, "'").split(',').map((p) => p.trim());
    if (parts.length >= 3) out.push({ requisition: m[2], town: parts[1], facility: parts.slice(2).join(', ') });
  }
  return out;
}

module.exports = { TENANT_REGIONS, ALBERTA_FACILITY_TOWNS, tenantRegion, placeWithRegion, selectMindsFacilityTowns };
