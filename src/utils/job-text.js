'use strict';
// A job is shown only with its text (owner decision 2026-12-11: "our job board needs to have very
// high output taste"). A posting with no description cannot be read, enriched or matched, so it is
// kept out of search and the API until text arrives, and never stored when it never can.
//
// Text states of jobs.description:
//   NULL      not fetched yet. Platforms whose crawl lists postings without text (Oracle, Taleo,
//             Workday...) get it later from src/tasks/backfill-descriptions.js.
//   'N/A'     the backfill asked and the posting has no text (its fetcher returned SKIP).
//   ''        stored empty by an older path; same as NULL for display.
//   anything else: the text.

// Platforms whose text can arrive after the crawl: every fetcher in
// src/tasks/backfill-descriptions.js (ATS_CONFIG, NO_AUTOMATION_ATS and the opt-in simplify entry),
// whether or not this process has it switched on. test/job-text.test.js keeps the two lists equal.
// A posting from any other platform that reaches the crawl without text never gets any, so it is not
// stored (jobs.syncForCompany).
const LATER_TEXT_ATS = new Set([
  'ashby', 'breezy', 'greenhouse', 'workable', 'lever', 'recruitee', 'pinpoint', 'smartrecruiters',
  'bamboohr', 'jazzhr', 'personio', 'rippling', 'zoho', 'workday', 'comeet', 'paylocity',
  'eightfold', 'avature', 'careerplug', 'ukg', 'adp_workforcenow', 'silkroad', 'jobylon',
  'dover', 'deel', 'trinet', 'polymer', 'gohire', 'hiringthing', 'phenompeople', 'join', 'werecruit',
  'softgarden', 'csod', 'applicantpro', 'isolved', 'paycor', 'pageup', 'firststage', 'ripplehire',
  'gupy', 'factorial',
  'onlyfy', 'manatal',
  'applicantstack', 'apploi', 'geekhunter', 'gr8people', 'mindsight', 'talnet', 'workstream',
  'taleo', 'successfactors', 'oracle', 'oraclecloud', 'icims',
  'simplify',
]);

const NO_TEXT_MARK = 'N/A';
// removed_reason of a job retired because its posting has no text.
const NO_TEXT_REASON = 'no_description';

// Letters a description needs, markup and entities aside, to count as text. A closed Taleo posting
// renders its empty template, "( Job Number: &nbsp; )" or "- ( ) Description" (9 and 11 letters,
// 2026-12-11). Kept low so a terse real posting still counts: "Shift Lead. Pay $18 - $21 per hour.
// Full time." has 27.
const MIN_LETTERS = 20;

/** True when a description carries readable text: not null, not the N/A mark, not an empty template. */
function hasText(description) {
  if (description == null) return false;
  const s = String(description);
  if (s === NO_TEXT_MARK) return false;
  const plain = s.replace(/<[^>]*>/g, ' ').replace(/&(?:[a-z]+|#\d+|#x[0-9a-f]+);/gi, ' ');
  const letters = plain.match(/\p{L}/gu);
  return !!letters && letters.length >= MIN_LETTERS;
}

/** SQL: the row has text. Only length and equality checks, so a large TOASTed text is not read. */
function hasTextSql(alias = 'j') {
  const c = alias ? `${alias}.description` : 'description';
  return `(${c} IS NOT NULL AND ${c} NOT IN ('', '${NO_TEXT_MARK}'))`;
}

module.exports = { LATER_TEXT_ATS, NO_TEXT_MARK, NO_TEXT_REASON, MIN_LETTERS, hasText, hasTextSql };
