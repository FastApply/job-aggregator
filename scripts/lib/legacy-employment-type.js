/**
 * The board's employment-type guess as it was until 2026-12-10, frozen for
 * scripts/backfill-employment-type-statements.js: a stored type that equals what this returns for
 * the row's own text was guessed, not sent by the ATS. Do not change it; it is a record.
 */
const CONTRACT_IN_TITLE =
  /[([]\s*(?:fixed[\s-]term\s+|temporary\s+|short[\s-]term\s+)?contract(?:or)?(?:[\s-]to[\s-]hire)?(?:\s*[-–,]\s*[^)\]]{0,30})?\s*[)\]]|[-–|,]\s*(?:fixed[\s-]term\s+)?contract(?:or)?\s*$|^\s*(?:contract|contractor)\s*[-–:|]|\bcontract[\s-]to[\s-](?:hire|perm(?:anent)?)\b|\bfreelance\b|\b1099\b/;
const CONTRACT_WORK =
  /\bcontract(?:or)?[\s-]+(?:role|position|job|basis|assignment|opportunit(?:y|ies)|engagement|employment|hire|term|length|duration|period|placement)\b|\b(?:on\s+an?|as\s+an?|this\s+is\s+an?|is\s+an?|fixed[\s-]term|short[\s-]term|long[\s-]term|temporary|freelance|independent|w-?2|1099|c2c|corp[\s-]to[\s-]corp|\d+\s*[-–]?\s*(?:month|week|year)s?|(?:three|six|nine|twelve)[\s-](?:month|week)s?)\s+contract(?:or)?\b|\bcontract[\s-]to[\s-](?:hire|perm(?:anent)?)\b|\b(?:employment|job|position|contract|engagement)\s+type\s*:?\s*contract(?:or)?\b|\bfreelance\b|\b1099\b/;

/**
 * Detect employment type from job fields.
 */
function legacyEmploymentType(title, description) {
  const text = [title, description].filter(Boolean).join(' ').toLowerCase();

  if (/\bfull[\s-]?time\b/.test(text)) return 'Full-time';
  if (/\bpart[\s-]?time\b/.test(text)) return 'Part-time';
  if (CONTRACT_IN_TITLE.test(String(title || '').toLowerCase()) || CONTRACT_WORK.test(text)) return 'Contract';
  if (/\binternship\b|\bintern\b/.test(text)) return 'Internship';
  if (/\btemporary\b|\btemp\b/.test(text)) return 'Temporary';

  return null;
}


module.exports = { legacyEmploymentType };
