'use strict';
/**
 * How a title-mode request (`match=title`) is read, shared by the search index and the database
 * fallback so both ask for the same words within the same limits. On the index path every word of
 * a role is a whole word of the title, plural or not ("product" is not in "Production"). The
 * fallback is rougher: it keeps accents, does not join a title's neighbouring words, and on
 * SQLite matches substrings.
 */

/** Joining words a title may leave out: "Head, Product" is a Head of Product. */
const JOINING_WORDS = new Set(['of', 'the', 'and', 'a', 'an', 'for']);

/** This is a public endpoint and each word is a clause, so the request is bounded. */
const MAX_ROLES = 24;
const MAX_MUST_ENTRIES = 3;
const MAX_MUST_WORDS = 6;
/** The index reads only the first ten words of a query; `must` words and a role share them. */
const MAX_QUERY_WORDS = 10;

/** Scripts written without spaces, or with the article joined to the word: no word boundary. */
const UNSPACED = /[\p{Script=Arabic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** A repeated `match` parameter arrives as a list. */
const isTitleMode = (filters) => [].concat(filters.match || []).includes('title');

/** Phone and Mac keyboards type curly quotes. */
const straightQuotes = (text) => String(text || '').replace(/[\u201c\u201d]/g, '"');

/** The comma-separated roles of `q`; a comma inside quotes belongs to the phrase. */
function splitTitleRoles(q) {
  return (straightQuotes(q).match(/(?:"[^"]*"|[^,"]|")+/g) || []).map((r) => r.trim()).filter(Boolean);
}

/** The words of a text. "C++", "C#", "Node.js" and "A&R" are one word; lone punctuation is none. */
function wordsOf(text) {
  return String(text).split(/[^\p{L}\p{M}\p{N}+#.&]+/u)
    .map((w) => w.replace(/^&+|[.&]+$/g, ''))
    .filter((w) => /[\p{L}\p{N}]/u.test(w));
}

/** A role as its quoted phrases and the loose words around them, at most `budget` words. */
function roleParts(role, budget) {
  const parts = [];
  let left = budget;
  for (const segment of role.split(/("[^"]*")/)) {
    const quoted = /^"[^"]*"$/.test(segment);
    let words = wordsOf(segment);
    if (!quoted) {
      const loose = words.filter((w) => !JOINING_WORDS.has(w.toLowerCase()));
      // "of" alone is still what was asked for.
      words = loose.length || wordsOf(role).length > words.length ? loose : words;
    }
    const kept = words.slice(0, left);
    if (!kept.length) continue;
    left -= kept.length;
    // The index reads a phrase with its punctuation: "Head, Product" is not "Head Product" to it.
    const text = quoted && kept.length === words.length ? segment.slice(1, -1).trim() : kept.join(' ');
    parts.push({ quoted, words: kept, text });
  }
  return parts;
}

/** The request as words. `unreadable`: something was asked for that holds no word ("&"). */
function titleTerms(filters) {
  let mustLeft = MAX_MUST_WORDS;
  const must = [].concat(filters.must || []).join(',').split(',')
    .map(wordsOf)
    .filter((words) => words.length)
    .slice(0, MAX_MUST_ENTRIES)
    .map((words) => {
      const kept = words.slice(0, mustLeft);
      mustLeft -= kept.length;
      return kept;
    })
    .filter((words) => words.length);
  const budget = MAX_QUERY_WORDS - must.reduce((n, words) => n + words.length, 0);
  const roles = splitTitleRoles(filters.q)
    .map((role) => roleParts(role, budget))
    .filter((parts) => parts.length)
    .slice(0, MAX_ROLES);
  const asked = (value) => [].concat(value || []).join('').replace(/[,\s]/g, '') !== '';
  const unreadable = !roles.length && (asked(filters.q) || (asked(filters.must) && !must.length));
  return { unreadable, roles, must };
}

/** A role as an index query: quoted phrases stay quoted. */
const queryOf = (parts) => parts.map((p) => (p.quoted ? `"${p.text}"` : p.words.join(' '))).join(' ');

/**
 * What a title has to hold for a role. Each requirement lists its alternatives, and each
 * alternative is words in order. Two neighbouring loose words may also be written as one:
 * "front end" is in "Frontend Developer". That is any neighbours ("headproduct" too), which is
 * looser than needed and matches nothing real.
 */
function requirements(parts) {
  return parts.flatMap(({ quoted, words }) => {
    if (quoted) return [[words]];
    return words.map((word, i) => {
      const alternatives = [[word]];
      if (i > 0) alternatives.push([words[i - 1] + word]);
      if (i < words.length - 1) alternatives.push([word + words[i + 1]]);
      return alternatives;
    });
  });
}

const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What every form of a word starts with: the singular and the plural both contain it. */
function stemOf(word) {
  if (word.length > 4 && /[^aeiou](y|ies)$/i.test(word)) return word.replace(/(y|ies)$/i, '');
  if (/(ch|sh|ss|x)es$/i.test(word)) return word.slice(0, -2);
  if (word.length > 3 && /[^s]s$/i.test(word) && !/^news$/i.test(word)) return word.slice(0, -1);
  return word;
}

/** A word as a pattern that takes both its singular and its plural. */
function eitherNumber(word) {
  const ies = word.length > 4 && /[^aeiou](y|ies)$/i.test(word);
  return `${escape(stemOf(word))}${ies ? '(y|ies)' : '(e?s)?'}`;
}

/** The regular expression for words in order, given the engine's "not part of a word". */
function wordPattern(words, notWord) {
  const spaced = !UNSPACED.test(words.join(''));
  const literal = words
    .map((w) => (spaced ? eitherNumber(w) : escape(w)))
    .join(`${notWord}+`);
  return spaced ? `(^|${notWord})${literal}($|${notWord})` : literal;
}

/** A required word or phrase, and the same written as one: "full stack" is also "fullstack". */
const mustAlternatives = (words) => (words.length > 1 ? [words, [words.join('')]] : [words]);

/** Latin accents and Arabic vowel and hamza marks off, lower case, as the index reads them. */
const UNDECOMPOSED = { '\u0142': 'l', '\u00f8': 'o', '\u0111': 'd', '\u00df': 'ss' };
const fold = (text) => String(text || '').normalize('NFD')
  .replace(/[\u0300-\u036f\u064b-\u065f\u0670]/g, '')
  .normalize('NFC')
  .toLowerCase()
  .replace(/[\u0142\u00f8\u0111\u00df]/g, (c) => UNDECOMPOSED[c]);

/** A check for one title against the request. */
function titleMatcher({ roles, must }) {
  // A phrase is read in the title alone; a single word also in its neighbouring words joined.
  const test = (words) => {
    const re = new RegExp(wordPattern(words.map(fold), '[^\\p{L}\\p{M}\\p{N}]'), 'u');
    return ({ title, joined }) => re.test(words.length > 1 ? title : joined);
  };
  const needed = must.map((words) => mustAlternatives(words).map(test));
  const anyOf = roles.map((parts) => requirements(parts).map((alternatives) => alternatives.map(test)));
  return (title) => {
    const folded = fold(title);
    // Neighbouring words read as one too: "Front-End" and "Front End" hold "frontend".
    const words = wordsOf(folded);
    const text = { title: folded, joined: [folded, ...words.slice(1).map((w, i) => words[i] + w)].join(' | ') };
    const holds = (alternatives) => alternatives.some((t) => t(text));
    return needed.every(holds) && (!anyOf.length || anyOf.some((all) => all.every(holds)));
  };
}

module.exports = {
  isTitleMode, titleTerms, queryOf, requirements, mustAlternatives, stemOf, wordPattern, titleMatcher,
};
