'use strict';
/**
 * How a title-mode request (`match=title`) is read, shared by the search index and the database
 * fallback so they ask for the same words.
 */

/** Joining words a title may leave out: "Head, Product" is a Head of Product. */
const JOINING_WORDS = new Set(['of', 'the', 'and', 'a', 'an', 'for']);

/** A repeated `match` parameter arrives as a list. */
const isTitleMode = (filters) => [].concat(filters.match || []).includes('title');

/** Phone and Mac keyboards type curly quotes. */
const straightQuotes = (text) => String(text || '').replace(/[“”]/g, '"');

/** The comma-separated roles of `q`; a comma inside quotes belongs to the phrase. */
function titleRoles(q) {
  return (straightQuotes(q).match(/(?:"[^"]*"|[^,"]|")+/g) || []).map((r) => r.trim()).filter(Boolean);
}

/** An unquoted role without its joining words; a quoted phrase stays as typed. */
function looseJoins(role) {
  if (role.includes('"')) return role;
  return role.split(/\s+/).filter((w) => !JOINING_WORDS.has(w.toLowerCase())).join(' ') || role;
}

module.exports = { isTitleMode, straightQuotes, titleRoles, looseJoins };
