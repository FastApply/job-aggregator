/**
 * Country resolution for job locations.
 *
 * Locations are free text from ~30 ATS platforms, so the same country arrives in every shape:
 * "London, England, GB, GB", "GB - London, United Kingdom", "Remote - United States",
 * "Navi Mumbai, Maharashtra, IN, IN". Postgres handles this with ILIKE plus a word-boundary
 * regex for short aliases (see location-aliases.js). Meilisearch has no word-boundary operator,
 * so `CONTAINS "us"` would return Houston and Austin.
 *
 * The fix is to resolve the country once, at index time, into a filterable code. An exact
 * filter on that code needs no substring matching and no fallback to Postgres.
 *
 * TWO-LETTER CODES ARE ONLY READ FROM THE LAST SEGMENT. "San Francisco, CA, US" must not be
 * tagged Canada, and "Indianapolis, IN, US" must not be tagged India — CA and IN are US state
 * codes as often as they are country codes. Country codes appear last in practice; state codes
 * do not. Spelled-out names are unambiguous and are matched anywhere in the string.
 */

// ISO 3166-1 alpha-2 -> primary name. Compact on purpose: this is data, not logic.
const TABLE = `
af:Afghanistan|al:Albania|dz:Algeria|ad:Andorra|ao:Angola|ag:Antigua and Barbuda|ar:Argentina|
am:Armenia|aw:Aruba|au:Australia|at:Austria|az:Azerbaijan|bs:Bahamas|bh:Bahrain|bd:Bangladesh|
bb:Barbados|by:Belarus|be:Belgium|bz:Belize|bj:Benin|bm:Bermuda|bt:Bhutan|bo:Bolivia|
ba:Bosnia and Herzegovina|bw:Botswana|br:Brazil|bn:Brunei|bg:Bulgaria|bf:Burkina Faso|bi:Burundi|
cv:Cabo Verde|kh:Cambodia|cm:Cameroon|ca:Canada|ky:Cayman Islands|cf:Central African Republic|
td:Chad|cl:Chile|cn:China|co:Colombia|km:Comoros|cg:Congo|cd:DR Congo|cr:Costa Rica|
ci:Cote d'Ivoire|hr:Croatia|cu:Cuba|cw:Curacao|cy:Cyprus|cz:Czechia|dk:Denmark|dj:Djibouti|
dm:Dominica|do:Dominican Republic|ec:Ecuador|eg:Egypt|sv:El Salvador|gq:Equatorial Guinea|
er:Eritrea|ee:Estonia|sz:Eswatini|et:Ethiopia|fo:Faroe Islands|fj:Fiji|fi:Finland|fr:France|
gf:French Guiana|pf:French Polynesia|ga:Gabon|gm:Gambia|ge:Georgia|de:Germany|gh:Ghana|
gi:Gibraltar|gr:Greece|gl:Greenland|gd:Grenada|gp:Guadeloupe|gu:Guam|gt:Guatemala|gg:Guernsey|
gn:Guinea|gw:Guinea-Bissau|gy:Guyana|ht:Haiti|hn:Honduras|hk:Hong Kong|hu:Hungary|is:Iceland|
in:India|id:Indonesia|ir:Iran|iq:Iraq|ie:Ireland|im:Isle of Man|il:Israel|it:Italy|jm:Jamaica|
jp:Japan|je:Jersey|jo:Jordan|kz:Kazakhstan|ke:Kenya|ki:Kiribati|kp:North Korea|kr:South Korea|
kw:Kuwait|kg:Kyrgyzstan|la:Laos|lv:Latvia|lb:Lebanon|ls:Lesotho|lr:Liberia|ly:Libya|
li:Liechtenstein|lt:Lithuania|lu:Luxembourg|mo:Macao|mg:Madagascar|mw:Malawi|my:Malaysia|
mv:Maldives|ml:Mali|mt:Malta|mh:Marshall Islands|mq:Martinique|mr:Mauritania|mu:Mauritius|
mx:Mexico|fm:Micronesia|md:Moldova|mc:Monaco|mn:Mongolia|me:Montenegro|ms:Montserrat|ma:Morocco|
mz:Mozambique|mm:Myanmar|na:Namibia|nr:Nauru|np:Nepal|nl:Netherlands|nc:New Caledonia|
nz:New Zealand|ni:Nicaragua|ne:Niger|ng:Nigeria|mk:North Macedonia|no:Norway|om:Oman|pk:Pakistan|
pw:Palau|ps:Palestine|pa:Panama|pg:Papua New Guinea|py:Paraguay|pe:Peru|ph:Philippines|pl:Poland|
pt:Portugal|pr:Puerto Rico|qa:Qatar|re:Reunion|ro:Romania|ru:Russia|rw:Rwanda|
kn:Saint Kitts and Nevis|lc:Saint Lucia|vc:Saint Vincent and the Grenadines|ws:Samoa|
sm:San Marino|st:Sao Tome and Principe|sa:Saudi Arabia|sn:Senegal|rs:Serbia|sc:Seychelles|
sl:Sierra Leone|sg:Singapore|sk:Slovakia|si:Slovenia|sb:Solomon Islands|so:Somalia|
za:South Africa|ss:South Sudan|es:Spain|lk:Sri Lanka|sd:Sudan|sr:Suriname|se:Sweden|
ch:Switzerland|sy:Syria|tw:Taiwan|tj:Tajikistan|tz:Tanzania|th:Thailand|tl:Timor-Leste|tg:Togo|
to:Tonga|tt:Trinidad and Tobago|tn:Tunisia|tr:Turkey|tm:Turkmenistan|tc:Turks and Caicos Islands|
tv:Tuvalu|ug:Uganda|ua:Ukraine|ae:United Arab Emirates|gb:United Kingdom|us:United States|
uy:Uruguay|uz:Uzbekistan|vu:Vanuatu|va:Vatican City|ve:Venezuela|vn:Vietnam|
vg:British Virgin Islands|vi:US Virgin Islands|eh:Western Sahara|ye:Yemen|zm:Zambia|zw:Zimbabwe
`;

// US state/territory abbreviations. Only used to veto a lone trailing two-letter code from being
// read as a country — see countriesFromLocation.
const US_STATES = new Set(['al','ak','az','ar','ca','co','ct','de','fl','ga','hi','id','il','in',
  'ia','ks','ky','la','me','md','ma','mi','mn','ms','mo','mt','ne','nv','nh','nj','nm','ny','nc',
  'nd','oh','ok','or','pa','ri','sc','sd','tn','tx','ut','vt','va','wa','wv','wi','wy','dc','pr','vi','gu']);

// Country names that collide with a real, findable city elsewhere, WHERE the country's own code
// would swallow the city if it closed a search the way an unambiguous country safely does.
// Checked individually, 2026-09-22 unless noted, against real search-demand data
// (search-demand-2026-09-13.csv) and a global city database (country-state-city, 148,038 cities):
//   - "georgia": checked programmatically against all 50 US state names — the only exact
//     collision.
//   - "angola": found live in search-demand data — "Fort Wayne, Angola, Lima" (626 searches)
//     paired Fort Wayne, Indiana with the country Angola, because Angola, Indiana is a real US
//     city with the same name.
//   - "macedonia": collides with Macedonia, Ohio and Macedônia, Brazil (country-state-city). No
//     legitimate use is lost by adding it — every real search-demand row pairing a city with the
//     country ("Skopje,North Macedonia", "Skopje, North Macedonia") spells out "North Macedonia",
//     which is the TABLE's own primary name and a completely separate LOOKUP key from the
//     "macedonia" alias, so it is untouched by this set either way.
//   - "liberia": collides with Liberia, Costa Rica (country-state-city) — a real town sharing
//     nothing with the country's own territory, same shape as Angola/Indiana. No search-demand
//     rows mention Liberia at all (0 hits), so there is no observed cost either way; added on the
//     strength of the collision alone, same bar Georgia and Angola were held to before any
//     search-demand evidence existed for them.
//
// NOT a general "any country name that is also a city name anywhere" list, and deliberately so —
// the same cross-reference turns up 76 such collisions, and almost all of them must NOT be added
// here. Most are the opposite of Georgia/Angola/Macedonia/Liberia: e.g. "Mexico" collides with
// Mexico, Maine, but Mexico the country is searched via its OWN cities constantly ("Cancun,
// Mexico") — adding it here would stop that closing normally and turn "Cancun, Mexico" into
// "anywhere in Mexico", destroying the one precise, extremely common reading to guard against a
// rare one.
//
// "palestine" was checked and REJECTED on exactly this ground: search-demand data has two real
// rows for "ramallah,palestine" / "ramallah, palestine" — Ramallah is Palestine's own
// administrative capital, so this is the same live "own city + own bare name" pairing that sinks
// Mexico, not the "unrelated town elsewhere" shape that clears Georgia/Angola/Liberia. Adding it
// would turn a confirmed real search into "anywhere in Palestine". Do not add it without new
// evidence that changes this.
//
// The test is per-name: does the country's own code overlap what a searcher pairing it with an
// adjacent place actually means? Only add a name here once that has been checked, the way every
// entry above was — resolving a technical collision is not sufficient on its own.
//
// resolveCountry() still resolves every one of these on its own (a bare ambiguous name stays the
// deliberately ambiguous answer the header note describes); this set is only for a caller that
// combines a resolved country with an ADJACENT term (buildFilter's location grouping) to opt out
// of doing that for a name this unreliable.
const AMBIGUOUS_COUNTRY_NAMES = new Set(['georgia', 'angola', 'macedonia', 'liberia']);

/** code -> primary name */
const NAME = new Map();
/** normalised name or alias -> code */
const LOOKUP = new Map();

// Folds diacritics — see location-norm.js for why that is load-bearing. Everything below that
// scrubs `[^a-z0-9' ]` relies on the letters having been folded to ASCII first, not deleted.
const { norm } = require('./location-norm');
const { cityAliasGroup } = require('./city-aliases');
const {
  alpha3Countries, subdivisionCountry, cityCodeCountry, provinceNameCountries,
} = require('./location-subdivisions');
const { isUsPlace, placeKey } = require('./us-places');

for (const entry of TABLE.split('|')) {
  const [code, name] = entry.split(':').map((x) => x && x.trim());
  if (!code || !name) continue;
  NAME.set(code, name);
  LOOKUP.set(code, code);
  LOOKUP.set(norm(name), code);
}

// Common variants people actually type or that ATS platforms actually emit. The UK constituent
// countries map to gb deliberately: "London, England, GB" is a United Kingdom job, and someone
// filtering by United Kingdom expects it.
//
// A list of pairs, not an object, so a country can appear more than once without a later entry
// silently replacing an earlier one.
//
// Local-language names (endonyms) and the names neighbouring languages use (exonyms) are in
// their FOLDED form, because norm() folds both the alias and the text before lookup:
// "Österreich" and "Oesterreich" arrive as "osterreich" / "oesterreich". They matter at INDEX
// time: a posting written "Madrid, España" carried no country code before they were here, so
// `location=Spain` — which resolves to es — never found it, even though the query side already
// mapped España to Spain. "Barcelona, Catalogne, Espagne" is a real SmartRecruiters location.
//
// Every entry names exactly one country when it appears in a location string. Multi-word
// entries use spaces, never hyphens: the n-gram scan sees scrubbed words. Deliberately absent
// because they are also place names elsewhere: "Island" (Ísland — inside thousands of US
// locations), "Franca" (a Brazilian city) for France, "Dania" (Dania Beach, FL) for Denmark.
// "Nederland" and "Holland" are in, with a veto for US towns of that name — see
// countriesFromLocation.
const ALIASES = [
  ['us', ['usa', 'u.s.', 'u.s.a.', 'america', 'united states of america',
    'etats unis', 'vereinigte staaten', 'estados unidos', 'stati uniti', 'verenigde staten',
    'stany zjednoczone']],
  ['gb', ['uk', 'u.k.', 'britain', 'great britain', 'england', 'scotland', 'wales',
    'northern ireland', 'royaume uni', 'grossbritannien', 'vereinigtes konigreich',
    'reino unido', 'regno unito', 'verenigd koninkrijk', 'wielka brytania']],
  ['ae', ['uae', 'emirates']],
  ['de', ['deutschland', 'allemagne', 'alemania', 'germania', 'duitsland', 'alemanha', 'niemcy']],
  ['fr', ['frankreich', 'francia', 'frankrijk', 'francja']],
  ['es', ['espana', 'espagne', 'spanien', 'spagna', 'spanje', 'espanha', 'hiszpania']],
  ['it', ['italia', 'italie', 'italien', 'wlochy']],
  ['nl', ['holland', 'the netherlands', 'nederland', 'pays bas', 'niederlande', 'paises bajos',
    'paesi bassi', 'holanda', 'paises baixos', 'holandia']],
  ['at', ['osterreich', 'oesterreich', 'autriche', 'oostenrijk']],
  ['ch', ['schweiz', 'suisse', 'svizzera', 'svizra', 'suiza', 'zwitserland', 'suica',
    'szwajcaria']],
  ['be', ['belgique', 'belgie', 'belgien', 'belgica', 'belgio']],
  ['lu', ['luxemburg', 'letzebuerg']],
  ['pt', ['portogallo']],
  ['pl', ['polska', 'pologne', 'polen', 'polonia']],
  ['cz', ['czech republic', 'cesko', 'ceska republika', 'tschechien', 'czechy']],
  ['hu', ['magyarorszag', 'hongrie', 'ungarn']],
  ['gr', ['ellada', 'hellas', 'grece', 'griechenland', 'grecia']],
  ['ie', ['eire', 'irlande', 'irland', 'irlanda', 'ierland', 'irlandia']],
  ['se', ['sverige', 'suede', 'schweden', 'suecia', 'svezia', 'zweden', 'szwecja']],
  ['no', ['norge', 'noreg', 'norvege', 'norwegen', 'noruega', 'norvegia', 'noorwegen',
    'norwegia']],
  ['dk', ['danmark', 'danemark', 'dinamarca', 'danimarca', 'denemarken']],
  ['fi', ['suomi', 'finlande', 'finnland', 'finlandia']],
  ['ro', ['roumanie', 'rumanien']],
  ['hr', ['hrvatska', 'kroatien']],
  ['sk', ['slovensko', 'slowakei']],
  ['si', ['slovenija', 'slowenien']],
  ['rs', ['srbija', 'serbien']],
  ['ua', ['ukraina']],
  ['lt', ['lietuva']],
  ['lv', ['latvija']],
  ['ee', ['eesti']],
  ['ru', ['russian federation', 'russie', 'russland', 'rusia']],
  ['tr', ['turkiye', 'turquie', 'turkei', 'turquia', 'turchia']],
  ['br', ['brasil', 'bresil', 'brasilien', 'brasile', 'brazilie']],
  ['mx', ['mexique', 'mexiko', 'messico']],
  ['ca', ['kanada']],
  ['do', ['republica dominicana']],
  ['nz', ['aotearoa']],
  ['ma', ['maroc']],
  ['dz', ['algerie']],
  ['tn', ['tunisie']],
  ['cn', ['chine', 'cina']],
  ['in', ['inde', 'indien']],
  ['jp', ['nippon', 'nihon', 'japon', 'japao', 'giappone']],
  ['kr', ['korea', 'republic of korea']],
  ['kp', ['dprk']],
  ['ci', ['ivory coast']],
  ['mm', ['burma']],
  ['cv', ['cape verde']],
  ['sz', ['swaziland']],
  ['mk', ['macedonia']],
  ['va', ['vatican', 'holy see']],
  ['tl', ['east timor']],
  ['cd', ['democratic republic of the congo', 'congo-kinshasa']],
  ['cg', ['republic of the congo', 'congo-brazzaville']],
  ['tw', ['republic of china']],
  ['vn', ['viet nam']],
  ['sy', ['syrian arab republic']],
  ['tz', ['united republic of tanzania']],
  ['bo', ['plurinational state of bolivia']],
  ['ve', ['bolivarian republic of venezuela']],
  ['ir', ['islamic republic of iran']],
  ['la', ["lao people's democratic republic"]],
  ['md', ['republic of moldova']],
  // Places whose names CONTAIN another country's name. The n-gram scan below keeps the longest
  // match, so naming the whole place here is what stops the shorter, wrong reading: "Sydney, New
  // South Wales, Australia" was tagged United Kingdom (via "wales") and 22 of 400 rows a
  // location=United Kingdom search returned on 2026-10-29 were Australian; "Port of Spain,
  // Trinidad and Tobago" answered location=Spain.
  // Index-only: these name a state and a city, never a country, so resolveCountry() ignores them
  // (PLACE_NOT_COUNTRY below). A location=New South Wales search must not widen to all of Australia.
  ['au', ['new south wales']],
  ['tt', ['port of spain']],
  // Hyphens are scrubbed to spaces before the scan, so the table's "Guinea-Bissau" never matched
  // and the job read as Guinea.
  ['gw', ['guinea bissau']],
  ['cn', ["people's republic of china", 'peoples republic of china']],
];
for (const [code, list] of ALIASES) {
  for (const a of list) LOOKUP.set(norm(a), code);
}

// Aliases that are also the names of US towns: Nederland, TX; Holland, MI. See the veto in
// countriesFromLocation.
const US_TOWN_ALIASES = new Set(['nederland', 'holland']);

// Full US state names, folded. See usStateReading.
const US_STATE_NAMES = new Set(['alabama', 'alaska', 'arizona', 'arkansas', 'california',
  'colorado', 'connecticut', 'delaware', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois',
  'indiana', 'iowa', 'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts',
  'michigan', 'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada',
  'new hampshire', 'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio',
  'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota',
  'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia', 'wisconsin',
  'wyoming', 'district of columbia', 'puerto rico']);

// "City, ST" where the city belongs to another country that uses the same two letters — as its
// ISO code (Montreal, CA; Bogota, CO) or as its own state abbreviation (Perth, WA is Western
// Australia; Chennai, TN is Tamil Nadu). Built from the cities that actually appear in the live
// corpus next to each code (2% sample, 2026-09-26): every code there is overwhelmingly the US
// state, and these are the exceptions it showed plus each country's other major cities.
const FOREIGN_CITY_STATE = [
  ['ca', 'ca', ['toronto', 'montreal', 'vancouver', 'ottawa', 'calgary', 'edmonton', 'winnipeg',
    'mississauga', 'brampton', 'markham', 'oakville', 'burnaby', 'surrey', 'laval', 'gatineau',
    'quebec', 'quebec city', 'halifax', 'victoria', 'saskatoon', 'regina', 'kitchener',
    'waterloo', 'london', 'vaughan', 'richmond hill']],
  ['in', 'in', ['bangalore', 'bengaluru', 'mumbai', 'navi mumbai', 'thane', 'pune', 'hyderabad',
    'chennai', 'delhi', 'new delhi', 'gurgaon', 'gurugram', 'noida', 'greater noida', 'ghaziabad',
    'faridabad', 'kolkata', 'ahmedabad', 'jaipur', 'kochi', 'cochin', 'coimbatore', 'trivandrum',
    'thiruvananthapuram', 'chandigarh', 'mohali', 'indore', 'nagpur', 'lucknow', 'bhubaneswar',
    'vadodara', 'surat', 'visakhapatnam', 'mysore', 'mysuru', 'mangalore', 'mangaluru',
    'vijayawada', 'madurai', 'nashik', 'bhopal', 'patna', 'ranchi', 'guwahati', 'dehradun']],
  ['tn', 'in', ['chennai', 'coimbatore', 'madurai', 'tiruchirappalli', 'trichy', 'hosur',
    'vellore', 'tirunelveli', 'tiruppur', 'erode']],
  ['tn', 'tn', ['tunis', 'sfax', 'sousse']],
  ['or', 'in', ['bhubaneswar', 'cuttack', 'rourkela']],
  ['wa', 'au', ['perth', 'fremantle', 'joondalup', 'bunbury', 'mandurah', 'kalgoorlie',
    'karratha', 'port hedland', 'broome', 'geraldton']],
  ['co', 'co', ['bogota', 'medellin', 'cali', 'barranquilla', 'cartagena', 'bucaramanga',
    'pereira']],
  ['ar', 'ar', ['buenos aires', 'tigre', 'cordoba', 'rosario', 'mendoza', 'la plata', 'caba']],
  ['id', 'id', ['jakarta', 'south jakarta', 'bandung', 'surabaya', 'bali', 'denpasar', 'medan',
    'yogyakarta', 'tangerang', 'bekasi', 'semarang', 'batam']],
  ['mt', 'mt', ['sliema', 'valletta', 'st julians', 'saint julians', 'msida', 'birkirkara',
    'gzira', 'san gwann', 'mosta', 'qormi', 'swieqi']],
  ['mt', 'br', ['sorriso', 'cuiaba', 'rondonopolis', 'sinop']],
  ['sc', 'br', ['florianopolis', 'joinville', 'blumenau', 'itajai', 'chapeco', 'criciuma']],
  ['pa', 'br', ['belem']],
  ['pa', 'pa', ['panama', 'panama city', 'ciudad de panama']],
  ['ma', 'ma', ['casablanca', 'rabat', 'marrakech', 'tangier', 'tanger', 'fes', 'agadir']],
  ['ma', 'br', ['sao luis']],
  ['ms', 'br', ['campo grande', 'dourados']],
  ['al', 'al', ['tirana', 'durres']],
  ['al', 'br', ['maceio']],
  ['il', 'il', ['tel aviv', 'tel aviv yafo', 'jerusalem', 'haifa', 'herzliya', 'petah tikva',
    'petach tikva', 'raanana', "ra'anana", 'netanya', 'beer sheva', 'rehovot', 'yokneam',
    'ramat gan', 'rosh haayin', 'hod hasharon']],
  ['ga', 'ga', ['libreville']],
  ['az', 'az', ['baku']],
  ['md', 'md', ['chisinau']],
  ['me', 'me', ['podgorica']],
  ['mn', 'mn', ['ulaanbaatar', 'ulan bator']],
  ['la', 'la', ['vientiane']],
  ['ky', 'ky', ['george town', 'grand cayman']],
  ['mo', 'mo', ['macau', 'macao']],
  ['nc', 'nc', ['noumea']],
  ['ne', 'ne', ['niamey']],
  ['sd', 'sd', ['khartoum']],
];
const FOREIGN_BY_CITY_STATE = new Map();
for (const [st, country, cities] of FOREIGN_CITY_STATE) {
  for (const city of cities) FOREIGN_BY_CITY_STATE.set(`${city}|${st}`, country);
}

// DE is the one code the corpus does NOT read as the state by default: about half the bare
// "City, DE" rows are German (Berlin, Hamburg, München, "Mehrere Standorte"). Delaware is small
// enough to list instead.
const DELAWARE_TOWNS = new Set(['wilmington', 'newark', 'dover', 'middletown', 'new castle',
  'lewes', 'georgetown', 'milford', 'smyrna', 'seaford', 'bear', 'rehoboth beach', 'claymont',
  'hockessin', 'harrington', 'laurel', 'selbyville', 'millsboro', 'delmar', 'camden', 'elsmere',
  'glasgow', 'townsend', 'felton', 'frankford', 'milton', 'ocean view', 'bethany beach',
  'greenwood', 'bridgeville', 'newport', 'clayton', 'delaware city', 'pike creek', 'christiana',
  'north wilmington']);

// "X, Georgia" is the US state unless X is one of the country's own cities.
const GEORGIA_COUNTRY_CITIES = new Set(['tbilisi', 'batumi', 'kutaisi', 'rustavi', 'zugdidi',
  'gori', 'telavi', 'poti']);

// US territories carry their own ISO code as well as being part of the US.
const US_TERRITORIES = new Set(['pr', 'vi', 'gu']);

/**
 * Resolve a user-supplied location term to a country.
 * Returns { code, name } for a country, or null for a city/region/anything else.
 *
 * A BARE two-letter term never resolves if it is also a US state code. LOOKUP carries every
 * ISO code as its own key (line ~74), which is right for a code read off the end of a full
 * address ("Toronto, ON, CA") but wrong for an atomic term with no surrounding context: 13 of
 * the 50 US state abbreviations collide with a real country — CA/Canada, AZ/Azerbaijan,
 * GA/Gabon, VA/Vatican City, MT/Malta, IN/India, LA/Laos, MA/Morocco, NC/New Caledonia,
 * DE/Germany, CO/Colombia, AR/Argentina, AL/Albania — found live 2026-09-21 in search-demand
 * data: "Oakland, CA, Berkeley, CA, San Francisco" resolved CA as Canada, which then filtered
 * OUT the real Oakland/Berkeley results it was AND'd against (see buildFilter). Same principle
 * as the trailing-code veto in countriesFromLocation below, simplified: that one has a
 * multi-segment string to look for repetition in ("GB, GB" is a country, a lone "GA" is not);
 * a single bare term has no such context, so — same as the header note's own rule for
 * ambiguous-and-unrepeated cases — it emits nothing rather than guess.
 */
// Places the n-gram scan reads as their country (so "Sydney, New South Wales" is not tagged Wales and
// "Port of Spain, Trinidad and Tobago" is not tagged Spain) but that a search names as a place: a
// country search for them would return every job in Australia or Trinidad and Tobago.
const PLACE_NOT_COUNTRY = new Set(['new south wales', 'port of spain']);

function resolveCountry(term) {
  const n = norm(term);
  if (n.length === 2 && US_STATES.has(n)) return null;
  const scrubbed = n.replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (PLACE_NOT_COUNTRY.has(n) || PLACE_NOT_COUNTRY.has(scrubbed)) return null;
  const code = LOOKUP.get(n) || LOOKUP.get(scrubbed);
  return code ? { code, name: NAME.get(code) } : null;
}

const isUsStateSegment = (segment) => US_STATES.has(segment) || US_STATE_NAMES.has(segment);

// "US-TX-Austin", "USA-VA-Herndon", "CA-ON-Toronto": country, state and city joined by dashes, as
// Workday and iCIMS tenants write them. Read as words, "US-WA-Seattle" named no country (23,403
// live rows in the local corpus on 2026-10-30, so location=United States missed them; 1,299 for
// CA-XX), and "US-CA-Ontario" was Canada by the province name. The city belongs to that address,
// so it is not read again. The state must be one of that country's: no Canadian province code is
// a US state, so "CA-ON-..." cannot be California.
const CA_PROVINCES = new Set(['ab', 'bc', 'mb', 'nb', 'nl', 'ns', 'nt', 'nu', 'on', 'pe', 'qc', 'sk', 'yt']);
const DASH_HEAD = /(^|[,;|/]\s*)(US|USA|CA|CAN)-([A-Za-z]{2})-[^,;|/]+/g;

/**
 * Extract country codes from a stored location string. Used at index time.
 *
 * Spelled-out names are matched in any segment. Two-letter codes are read ONLY from the final
 * segment — see the header note on CA/IN being US state codes.
 */
function countriesFromLocation(text) {
  const heads = new Set();
  const rest = String(text || '').replace(DASH_HEAD, (whole, lead, country, st) => {
    const code = country.toUpperCase().startsWith('US') ? 'us' : 'ca';
    if (!(code === 'us' ? US_STATES : CA_PROVINCES).has(st.toLowerCase())) return whole;
    heads.add(code);
    return lead;
  });
  if (!heads.size) return readCountries(text);
  return [...new Set([...heads, ...(/[a-z0-9]/i.test(rest) ? readCountries(rest) : [])])];
}

// "Latin America", "South America" and "Central America" are regions, not the United States: the
// "america" alias read them as us. A remote "Latin America" job sat in location=United States
// searches and never in Mexico or Brazil ones (supply loop 2026-11-21: "Latin America - Remote",
// "South America (Remote)" among 1,000 remote US software rows; remote-regions.js gives them their
// countries).
const AMERICAS_REGION = /\b(?:latin|south|central)\s+america\b/g;

function readCountries(text) {
  // Dots go first so "Remote - U.S." reads as "us" in both scans below.
  const s = norm(text).replace(/\./g, '').replace(AMERICAS_REGION, ' ').trim();
  if (!s) return [];

  const found = new Set();
  const alpha3 = alpha3Countries(text);
  let dutchOnlyByUsTown = false;

  // Word n-grams, not substrings. A plain `includes` tags "Indianapolis" as India and
  // "Nigeria" as Niger, because both country names are substrings of the city/country that
  // contains them. Names run to four words ("saint vincent and the grenadines" is longer, but
  // its distinctive head matches at four).
  const words = s.replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
  for (const [key, code] of namedMatches(words)) {
    if (code === 'nl') dutchOnlyByUsTown = US_TOWN_ALIASES.has(key) && !found.has('nl');
    found.add(code);
  }

  // Trailing two-letter code: "London, England, GB, GB" -> gb. Only here, never mid-string.
  //
  // AND never when it is a US state abbreviation that is not repeated. More than 20 US state
  // codes collide with ISO country codes, so "Wilmington, DE" was being tagged Germany,
  // "Richmond, VA" Vatican City and "Halethorpe, MD" Moldova — every US location written as
  // "City, ST" got a wrong country. Reading only the final segment (the earlier guard) does not
  // help here, because in "City, ST" the state IS the final segment.
  //
  // The tell is repetition: ATS platforms that emit a real country code double it —
  // "London, England, GB, GB", "Navi Mumbai, Maharashtra, IN, IN". A lone trailing state code
  // does not repeat. Where it is ambiguous and unrepeated ("Berlin, DE" could be Delaware or
  // Germany) emit nothing rather than guess: an unknown country is recoverable, a wrong one is
  // silently wrong in search results.
  const segments = s.split(/[,/]|\s+-\s+/).map((x) => x.trim()).filter(Boolean);
  const last = segments[segments.length - 1];
  const prev = segments[segments.length - 2];
  // A list of US places, one job posted in several cities: "Arcadia, FL, Auburn, AL, ..., Puyallup,
  // WA" or "TX - Dallas, NM - Albuquerque, ..., TN, NY". Read as a country, the trailing state code
  // tagged such jobs Albania ("AL") or Colombia ("CO"), or nothing, and a United States filter
  // dropped them (search canary, 2026-10-04 and -05). The tell, whatever the order: every two-letter
  // segment is a US state, they name at least two different states (or one that is no country code,
  // like TX), they make up a fair share of the segments, and no other country is named.
  // "Berlin, DE, Munich, DE" (one repeated code that is also a country) stays ambiguous.
  // "UK" is no ISO code, so neither the name scan (three letters and up) nor the trailing-code
  // read took it: "London, UK" had no country and "London, UK; Paris, France" read as France
  // alone. A UK standing on its own between separators is the United Kingdom.
  if (/(?:^|[,;/|]|\s-\s)\s*(?:remote\s+)?uk(?:\s+remote)?\s*(?=$|[,;/|]|\s-\s)/.test(s)) found.add('gb');
  const codes = segments.filter((seg) => /^[a-z]{2}$/.test(seg) && seg !== 'us');
  // Four parts at least: "Chennai, TN, IN" is Tamil Nadu, India, though both codes are US states.
  const usCityList = codes.length >= 2 && segments.length >= 4
    && codes.length * 3 >= segments.length
    && codes.every((seg) => US_STATES.has(seg))
    && (new Set(codes).size >= 2 || codes.some((seg) => !NAME.has(seg)))
    && [...found].every((c) => c === 'us');
  if (usCityList) found.add('us');
  else if (last && /^[a-z]{2}$/.test(last) && NAME.has(last)) {
    // The veto applies only to the bare "City, ST" shape, which is how US locations are written
    // and where the trailing code is certainly a state. With three or more segments the trailing
    // code is a country in practice ("Toronto, ON, CA", "London, England, GB, GB") — there the
    // state, if any, sits in the middle and the earlier mid-string guard already ignores it.
    // "HQ - San Diego, CA" is that shape too: a label, then the city and its state, one comma.
    // Read as three segments, its CA was Canada, so a Canada search returned San Diego (live,
    // 2026-10-30: Axos's UX Design Intern, applied to for a candidate in Germany/Canada/NL).
    // A street address before them ("4660 La Jolla Village Dr #100, San Diego, CA") is the same
    // shape: one place and its state. Read as three segments, CA was Canada and the home-city
    // search filter dropped a San Diego posting (supply loop, 2026-11-01).
    const bareCityState = (segments.length <= 2 || dashLedCityState(s) || streetFirst(segments))
      && US_STATES.has(last);
    // "Adelaide, SA", "Regina, SK", "St. John's, NL": a province or state code that is also an
    // ISO country code, beside one of that province's cities (location-subdivisions.js).
    const province = prev ? cityCodeCountry(prev, last) : null;
    if (province) found.add(province);
    else if (!bareCityState || last === prev) found.add(last);
  }

  // "Nederland, TX, US, 77627" and "Holland, MI" are US towns. When the Dutch reading rests on
  // one of those two words alone and the string also carries US evidence — a resolved us, or a
  // US state as a segment — the US reading wins.
  if (dutchOnlyByUsTown && (found.has('us') || segments.some((seg) => US_STATES.has(seg)))) {
    found.delete('nl');
  }

  const state = usStateReading(segments, text);
  if (state) {
    // The state and the place in front of it are one address, so a country named inside either
    // is a false reading ("New Mexico" -> Mexico, "Jersey City" -> Jersey, "Lebanon, Tennessee"
    // -> Lebanon). Countries named EARLIER in the string are separate places and stay:
    // "London, United Kingdom / Austin, Texas" and "Toronto, ON, Canada; Chicago, IL, USA" are
    // both. A US state name earlier on ("Georgia, North Carolina, Tennessee") is not a country.
    const earlier = namedCodes(state.earlierText);
    const provinces = provinceNameCountries(text, isUsStateSegment);
    return [...new Set([...[...found].filter((c) => earlier.has(c) || provinces.has(c)),
      ...state.codes, ...alpha3, ...provinces])];
  }

  // Countries written as alpha-3 ("Toronto, ON, CAN", "AUS - NSW - Sydney"), and an address
  // that ends in a state or province code with no country at all ("Ottawa, ON", "Newcastle,
  // NSW"). See location-subdivisions.js for the measurements and the collisions avoided.
  for (const code of alpha3) found.add(code);
  for (const code of provinceNameCountries(text, isUsStateSegment)) found.add(code);
  if (!found.size) {
    const province = subdivisionCountry(segments);
    if (province) found.add(province);
  }
  return [...found];
}

/** Country codes spelled out in `text` — the same word n-gram scan countriesFromLocation runs. */
function namedCodes(text) {
  const words = String(text).replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
  return new Set(namedMatches(words).map(([, code]) => code));
}

/**
 * Country names spelled out in a list of scrubbed words, as [key, code] pairs. Word n-grams, not
 * substrings: a plain `includes` tags "Indianapolis" as India and "Nigeria" as Niger.
 *
 * LONGEST MATCH WINS. Each word belongs to at most one name, and longer names are read first, so a
 * country named inside a longer place name is not read on its own: "Papua New Guinea" is pg, not
 * also Guinea; "Northern Ireland" is gb, not also Ireland; "South Sudan", "Equatorial Guinea",
 * "North Korea" and "New South Wales" likewise. Before 2026-10-29 every n-gram was read, and a
 * location=Guinea search returned 85 Papua New Guinea rows of 125, location=Ireland returned
 * Belfast, and location=United Kingdom returned Sydney. Names run to five words ("democratic
 * republic of the congo"). Two-letter keys never count here; see the final-segment rule.
 */
function namedMatches(words) {
  const taken = new Array(words.length).fill(false);
  const out = [];
  for (let n = Math.min(5, words.length); n >= 1; n--) {
    for (let i = 0; i + n <= words.length; i++) {
      if (taken.slice(i, i + n).some(Boolean)) continue;
      const key = words.slice(i, i + n).join(' ');
      if (key.length <= 2) continue;
      const code = LOOKUP.get(key);
      if (!code) continue;
      for (let k = i; k < i + n; k++) taken[k] = true;
      out.push([key, code]);
    }
  }
  return out;
}

/**
 * Does this location end in a US state? Returns { codes, cityIndex } or null.
 *
 * Without this, a US address that never spells out the country got NO country: "Austin, TX" and
 * "Buffalo, New York" were invisible to location=United States. Measured 2026-09-26 on a 2%
 * sample of live jobs, that was 38% of all US jobs (13% "City, ST", 9% "City, State"), and
 * "Niagara Falls, United States" returned 2 of one employer's 106 Niagara Falls jobs.
 *
 * A state counts only at the END of the address: the last segment, or followed by nothing but
 * US evidence ("United States", "USA", a ZIP). A state name in the middle ("Montana, Bulgaria",
 * "Florida, Uruguay") is a place in some other country.
 *
 * Full names are read on their own. A two-letter code is read in the bare "City, ST" shape, or
 * when a US country token follows it ("Jersey City, NJ, US"). It is NOT read mid-string
 * otherwise, because "Chennai, TN, IN" is Tamil Nadu, India. In the bare shape the city settles
 * the collisions: FOREIGN_BY_CITY_STATE for the known foreign cities, DELAWARE_TOWNS for DE.
 *
 * Case matters for the bare code, so it is read from the raw text: one source writes ISO country
 * codes in lowercase ("Berlin, de", "Pune, in", "Montreal, ca", "Paris, fr", "Chicago, us") and in
 * the live corpus every lowercase code that collides with a state was that country. A lowercase
 * ISO code is the country; only an uppercase one, or one that is no country ("tx"), is a state.
 * The case is only a signal when the rest of the text has capitals: an all-lowercase
 * "san francisco, ca" says nothing either way and falls through to the city rules.
 */
/** "<label> - City, ST": one comma, and the only dash comes before it. */
function dashLedCityState(text) {
  const parts = String(text).split(',');
  return parts.length === 2 && /\s-\s/.test(parts[0]) && parts[0].split(/\s+-\s+/).length === 2
    && !/[;|/]/.test(text);
}

/** "<number> <street>, City, ST": three parts, the first a street address. */
function streetFirst(segments) {
  return segments.length === 3 && /^\d+[a-z]?\s+\S/.test(segments[0]);
}

/**
 * "<label>, City, ST": a site, building, campus or neighbourhood, then a town of that US state.
 *
 * Greystar writes "Vida at Morgan Hill, Morgan Hill, CA", Atrium Health "Carolinas Medical Center
 * - 1000 Blythe Blvd, Charlotte, NC", Cinemark "00435 - Century 20 El Con and XD, Tucson, AZ",
 * others "Streeterville, Chicago, IL". With three or more parts the trailing code is read as a
 * country, because "Toronto, ON, CA" and "Tel Aviv-Yafo, Tel Aviv District, IL" are; so these
 * were Canada, New Caledonia, Azerbaijan and Israel. A Canada search returned California jobs, and
 * a United States search lost them (about 12,000 live rows, supply loop 2026-11-06).
 *
 * The part before the code decides: a town of that state (us-places.js, from the Census
 * Gazetteer, which holds only the states whose code is also a country's, and not DE) is the
 * state. It is not when the text names a province ("Brampton, Ontario, CA": Ontario is also a
 * California city), when that part is a country ("Lima, Peru, IN"), when any part is one of the
 * other country's own cities ("Toronto, San Francisco, CA" stays as it was read before), or when
 * the text is a list of places with their own codes.
 */
function labelCityState(segments, rawText) {
  if (segments.length < 3) return false;
  const st = segments[segments.length - 1];
  const city = placeKey(segments[segments.length - 2]);
  if (!isUsPlace(st, city) || LOOKUP.has(city)) return false;
  if (provinceNameCountries(rawText, isUsStateSegment).size) return false;
  return !segments.slice(0, -1).some((seg) => {
    const part = placeKey(seg);
    // Another code before it makes this a list of places ("Boulder, CO, ..., Toronto, ON,
    // Atlanta, GA"), not one address. The same state repeated ("Store 265 - Huntsville, AL -
    // Huntsville, AL") is still one.
    return FOREIGN_BY_CITY_STATE.has(`${part}|${st}`)
      || (/^[a-z]{2}$/.test(part) && part !== st && part !== 'us');
  });
}

function usStateReading(segments, rawText) {
  // Several addresses joined by ";" or "|" share one comma segment: "Toronto, ON, Canada;
  // Chicago, IL, USA". Only the last one belongs to the trailing state.
  const tail = (seg) => seg.split(/[;|]/).pop();
  // A ZIP after the state code ("Urbandale, IA 50322") belongs to the state.
  const clean = segments.map((seg) => tail(seg).replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^([a-z]{2}) \d{5}(?: ?\d{4})?$/, '$1'));
  let end = clean.length;
  let usTail = false;
  while (end > 0) {
    const seg = clean[end - 1];
    if (/^\d{5}(\s?\d{4})?$/.test(seg)) { end -= 1; continue; }
    if (LOOKUP.get(seg) === 'us' && !US_STATE_NAMES.has(seg)) { usTail = true; end -= 1; continue; }
    break;
  }
  if (end === 0) return null;

  const st = clean[end - 1];
  const city = end >= 2 ? clean[end - 2] : null;
  // Everything before the city: whole segments, plus any address the city's own segment carries
  // ahead of a ";" — minus segments that are themselves US states.
  const cityRaw = end >= 2 ? segments[end - 2] : '';
  const startsAddress = tail(cityRaw) !== cityRaw; // "London, UK; Austin, TX": Austin opens one
  const earlierParts = [
    ...segments.slice(0, Math.max(0, end - 2)),
    cityRaw.slice(0, cityRaw.length - tail(cityRaw).length),
  ].flatMap((seg) => seg.split(/[;|]/))
    .map((part) => part.replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const earlierText = earlierParts
    .filter((part, i) => !US_STATE_NAMES.has(part)
      || (part === 'georgia' && GEORGIA_COUNTRY_CITIES.has(earlierParts[i - 1])))
    .join(' ');
  const reading = (codes) => ({ codes, earlierText });

  if (US_STATE_NAMES.has(st)) {
    if (st === 'georgia') {
      if (city && GEORGIA_COUNTRY_CITIES.has(city)) return null;
      // A city written in a script that folds to nothing ("თბილისი, , Georgia") is Georgian.
      if (segments.slice(0, end - 1).some((seg) => /[^\u0000-\u024f]/.test(seg))) return null;
      // A lone "Georgia" names nothing else to decide by. Keep both readings.
      if (!city && !usTail) return reading(['us', 'ge']);
    }
    return reading(st === 'puerto rico' ? ['us', 'pr'] : ['us']);
  }

  if (!US_STATES.has(st) || city === st) return null;
  // The country written FIRST, as Workday and others do: "US - Austin, TX". It is as explicit as
  // a trailing "USA", but this rule only looked at the end, so the 3-segment shape fell through
  // and the job got no country at all — invisible to location=United States (the search canary
  // caught "US - Austin, TX" on 2026-10-04; ~16k live jobs have this shape).
  const usHead = end === 3 && LOOKUP.get(clean[0]) === 'us' && !US_STATE_NAMES.has(clean[0]);
  // A street address before the city ("Urbandale, Douglas Ave, Urbandale, IA") makes three or
  // more parts. The 3+ guard exists because there the trailing code is usually a country ("Toronto,
  // ON, CA"), but a state code that is no country code at all (IA, TX, OH, NY) cannot be one, and
  // the job got no country — the search canary lost it on 2026-10-10.
  const stateOnly = !NAME.has(st);
  if (!usTail && !usHead && end !== 2 && !dashLedCityState(norm(rawText)) && !startsAddress && !stateOnly
    && !(end === 3 && streetFirst(segments)) && !labelCityState(segments, rawText)) return null;
  if (usTail || usHead) return reading(US_TERRITORIES.has(st) ? ['us', st] : ['us']);

  const rawLast = String(rawText).split(/[,/]|\s+-\s+/).map((x) => x.trim()).filter(Boolean).pop() || '';
  if (/^[a-z]{2}$/.test(rawLast) && /[A-Z]/.test(String(rawText)) && NAME.has(st)) return reading([st]);
  // A district in brackets after the city ("Mumbai (Andheri East), IN") names the same city:
  // without this the IN read as Indiana (supply loop, 2026-11-01).
  const cityBase = end >= 2
    ? tail(segments[end - 2]).replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim()
    : null;
  const foreign = FOREIGN_BY_CITY_STATE.get(`${city}|${st}`) || FOREIGN_BY_CITY_STATE.get(`${cityBase}|${st}`);
  if (foreign) return reading([foreign]);
  if (st === 'de' && !DELAWARE_TOWNS.has(city)) return reading(['de']);
  return reading(US_TERRITORIES.has(st) ? ['us', st] : ['us']);
}

module.exports = { resolveCountry, countriesFromLocation, NAME, AMBIGUOUS_COUNTRY_NAMES };

/**
 * Split a stored location into filterable tokens, so the query side can use an exact filter
 * instead of a substring scan.
 *
 * "London, England, GB, GB" -> ["london", "england", "gb"]
 * "San Francisco, CA, US"   -> ["san francisco", "san", "francisco", "ca", "us"]
 *
 * Both the whole comma-separated segment AND its individual words are emitted: a user searching
 * "San Francisco" must match, and so must "Francisco". Multi-word segments are capped at four
 * words so a free-text location blob cannot explode the token list.
 */
function locationTokens(text) {
  const s = norm(text);
  if (!s) return [];
  const out = new Set();
  for (const seg of s.split(/[,/|]|\s+-\s+/).map((x) => x.trim()).filter(Boolean)) {
    const clean = seg.replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const words = clean.split(' ');
    if (words.length <= 4) out.add(clean);
    for (const w of words) if (w.length > 1) out.add(w);
    // A city with more than one spelling carries all of them, so "Munich" finds a posting
    // written "München" and vice versa. Segment first, then single words, because "München
    // Bayern" is one segment on some boards.
    for (const candidate of [clean, ...words]) {
      const group = cityAliasGroup(candidate);
      if (group) for (const a of group) out.add(a);
    }
  }
  for (const code of WORD_CODES) if (!writesCode(text, code)) out.delete(code);
  return [...out];
}

// State and country codes that are also everyday words in a location: "or", "on-site", "in US",
// "Plateau de Mont-Royal", "La Jolla".
const WORD_CODES = ['or', 'on', 'in', 'de', 'la'];
// Not a code before these: "On-site", "ON PREMISES", "IN-PERSON", "In - Office", "On-Campus".
const NOT_A_WORK_MODE = `(?!\\s*-?\\s*(?:${['site', 'prem', 'campus', 'person', 'office']
  .map((word) => [...word].map((c) => `[${c}${c.toUpperCase()}]`).join('')).join('|')}))`;

/**
 * Such a word is the code in capitals ("London, ON"), standing alone ("Portland, Or"), capitalised
 * before punctuation, a postcode or the end ("Salem Or (Hybrid)", "Toronto, On M5V 2T6"), before a
 * postcode in any case ("portland or 97201"), the last word ("toronto on") or after a country code
 * ("us-or-portland"). Otherwise it is the word, and "New York, NY or San Carlos, CA" must not be
 * found by an Oregon search.
 */
function writesCode(text, code) {
  const raw = String(text);
  const upper = code.toUpperCase();
  const capitalised = upper[0] + code.slice(1);
  const alone = new RegExp(`^\\s*${code}\\.?(\\s+\\d{5})?\\s*$`, 'i');
  return new RegExp(`\\b${upper}\\b${NOT_A_WORK_MODE}`).test(raw)
    || new RegExp(`\\b${capitalised}\\b${NOT_A_WORK_MODE}(?=\\s*([,;()|/]|$|-\\s))`).test(raw)
    // A US ZIP or a Canadian postcode (letter, digit, letter) follows.
    || new RegExp(`\\b${code}\\.?(?=\\s+(\\d{5}\\b|[a-z]\\d[a-z]\\b))`, 'i').test(raw)
    || new RegExp(`\\S ${code}$`, 'i').test(raw)
    || new RegExp(`^[a-z]{2,3}-${code}-`, 'i').test(raw)
    || raw.split(/[,/|]|\s+-\s+/).some((seg) => alone.test(seg));
}

module.exports.locationTokens = locationTokens;
module.exports.WORD_CODES = WORD_CODES;
module.exports.FOREIGN_BY_CITY_STATE = FOREIGN_BY_CITY_STATE;
module.exports.norm = norm;
// Whether the trailing-US-state rule decides this location's countries. Every tag the rule
// changed on 2026-09-26 went through it, so this is exactly the set of stored documents that
// scripts/requeue-index-recall.js has to re-send.
module.exports.endsInUsState = (text) => {
  const s = norm(text).replace(/\./g, '');
  return !!s && !!usStateReading(s.split(/[,/]|\s+-\s+/).map((x) => x.trim()).filter(Boolean), text);
};
// Whether this location is one "<label>, City, ST" address (labelCityState): the stored documents
// scripts/requeue-label-city-state.js re-sends.
module.exports.isLabelCityState = (text) => {
  const s = norm(text).replace(/\./g, '');
  return !!s && labelCityState(s.split(/[,/]|\s+-\s+/).map((x) => x.trim()).filter(Boolean), text);
};
