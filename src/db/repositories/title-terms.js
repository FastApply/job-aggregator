'use strict';
/**
 * How a title-mode request (`match=title`) is read, shared by the search index and the database
 * fallback so both ask for the same words, within the same limits, by the same rule: every word
 * of a role is a whole word of the title, or its plural. "product" is not in "Production".
 */

/** Joining words a title may leave out: "Head, Product" is a Head of Product. */
const JOINING_WORDS = new Set(['of', 'the', 'and', 'a', 'an', 'for']);

/** This is a public endpoint and each word is a clause, so the request is bounded. */
const MAX_ROLES = 24;
const MAX_MUST_WORDS = 3;
/** The index reads only the first ten words of a query; `must` words and a role share them. */
const MAX_QUERY_WORDS = 10;

/** A letter outside the Latin alphabet: written without spaces, or with a joined article. */
const OTHER_SCRIPT = /(?!\p{Script=Latin})\p{L}/u;

/** A repeated `match` parameter arrives as a list. */
const isTitleMode = (filters) => [].concat(filters.match || []).includes('title');

/** Phone and Mac keyboards type curly quotes. */
const straightQuotes = (text) => String(text || '').replace(/[“”]/g, '"');

/** The comma-separated roles of `q`; a comma inside quotes belongs to the phrase. */
function titleRoles(q) {
  return (straightQuotes(q).match(/(?:"[^"]*"|[^,"]|")+/g) || []).map((r) => r.trim()).filter(Boolean);
}

/** The words of a role; punctuation ("&", "Sr.", a dash) is not part of one. */
function wordsOf(text) {
  return String(text).split(/[^\p{L}\p{M}\p{N}+#.]+/u).map((w) => w.replace(/\.+$/, '')).filter(Boolean);
}

/**
 * The request as words. A quoted role is a phrase and keeps every word; otherwise joining words
 * are left out. `must` words are read one by one.
 */
function titleTerms(filters) {
  const must = wordsOf([].concat(filters.must || []).join(' ')).slice(0, MAX_MUST_WORDS);
  const roles = titleRoles(filters.q).slice(0, MAX_ROLES).map((role) => {
    const quoted = /^".*"$/.test(role);
    let words = wordsOf(role);
    if (!quoted) {
      const loose = words.filter((w) => !JOINING_WORDS.has(w.toLowerCase()));
      if (loose.length) words = loose;
    }
    const kept = words.slice(0, MAX_QUERY_WORDS - must.length);
    // The index reads a phrase with its punctuation: "Head, Product" is not "Head Product" to it.
    const phrase = quoted && kept.length === words.length ? role.replace(/"/g, '').trim() : kept.join(' ');
    return { quoted, words: kept, phrase };
  }).filter((r) => r.words.length);
  return { roles, must };
}

/** What a title has to hold: each entry is one word, or the words of one phrase in order. */
function requirements(role) {
  return role.quoted ? [role.words] : role.words.map((w) => [w]);
}

/** The regular expression for one requirement, given the engine's "not a letter or digit". */
function wordPattern(words, notWord) {
  const literal = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(`${notWord}+`);
  if (OTHER_SCRIPT.test(words.join(''))) return literal;
  return `(^|${notWord})${literal}s?($|${notWord})`;
}

/** Accents off and lower case, as the index folds them. */
const fold = (text) => String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC').toLowerCase();

/** A check for one title against the request. */
function titleMatcher({ roles, must }) {
  const test = (words) => {
    const re = new RegExp(wordPattern(words.map(fold), '[^\\p{L}\\p{N}]'), 'u');
    return (title) => re.test(title);
  };
  const needed = must.map((w) => test([w]));
  const anyOf = roles.map((role) => requirements(role).map(test));
  return (title) => {
    const folded = fold(title);
    return needed.every((t) => t(folded)) && (!anyOf.length || anyOf.some((all) => all.every((t) => t(folded))));
  };
}

module.exports = {
  isTitleMode, titleRoles, titleTerms, requirements, wordPattern, titleMatcher,
};
