'use strict';
/**
 * Map free-text skill and occupation names (as the LLM writes them) onto the ESCO vocabulary.
 *
 * The LLM names skills in its own words ("Python", "Team leadership", "CDL Class A"); matching on
 * shared ESCO ids instead of strings is what lets a candidate's skills meet a job's. This module
 * does the deterministic part: exact matches on ESCO preferred and alternative labels after
 * normalisation. Names it cannot place are returned as unmapped, for review or a later
 * embedding-similarity pass; nothing is guessed here.
 *
 * Normalisation (applied to both sides): NFKC, lower case, "&" -> "and", punctuation other than
 * + # . / inside words dropped, plural "s" trimmed from the last word, and a trailing qualifier in
 * parentheses ("Python (computer programming)") indexed with and without it.
 *
 * A key claimed by more than one concept at the same strength is ambiguous and maps to nothing,
 * rather than to whichever concept was loaded first. Preferred labels beat alternative labels.
 */

const STRENGTH = { preferred: 3, alternative: 2, derived: 1 };

function normalize(name) {
  let s = String(name || '').normalize('NFKC').toLowerCase().trim();
  s = s.replace(/&/g, ' and ').replace(/[“”"'’`]/g, '');
  s = s.replace(/[^\p{L}\p{N}+#./ -]+/gu, ' ');      // keep c++, c#, .net, node.js, ci/cd
  s = s.replace(/(^|\s)[/-]+|(^|\s)\.+(?![\p{L}])|[./-]+(?=\s|$)/gu, ' '); // stray edge punctuation, but keep ".net"
  s = s.replace(/\s+/g, ' ').trim();
  // Plural on the last word only: "databases" -> "database", not "business", "analysis", "status".
  s = s.replace(/([a-z]{2,}[^siu])s$/, '$1');
  return s;
}

const withoutQualifier = (label) => {
  const m = String(label).match(/^(.*\S)\s*\([^()]+\)\s*$/);
  return m ? m[1] : null;
};

/**
 * Build an index from compact ESCO concepts ({uri, label, labels, alt}, scripts/fetch-esco.js).
 * langs: which label languages to index (the extraction prompt asks for English names).
 */
function buildIndex(concepts, { langs = ['en', 'en-us'] } = {}) {
  const best = new Map(); // key -> { uri, strength, ambiguous }
  const add = (text, uri, strength) => {
    const key = normalize(text);
    if (!key || key.length < 2) return;
    const cur = best.get(key);
    if (!cur || strength > cur.strength) best.set(key, { uri, strength, ambiguous: false });
    else if (strength === cur.strength && cur.uri !== uri) cur.ambiguous = true;
  };
  for (const c of concepts) {
    for (const lang of langs) {
      const pref = lang === 'en' ? (c.labels?.en || c.label) : c.labels?.[lang];
      if (pref) {
        add(pref, c.uri, STRENGTH.preferred);
        const bare = withoutQualifier(pref);
        if (bare) add(bare, c.uri, STRENGTH.derived);
      }
      for (const a of c.alt?.[lang] || []) {
        add(a, c.uri, STRENGTH.alternative);
        const bare = withoutQualifier(a);
        if (bare) add(bare, c.uri, STRENGTH.derived);
      }
    }
  }
  const index = new Map();
  let ambiguous = 0;
  for (const [key, v] of best) {
    if (v.ambiguous) ambiguous++;
    else index.set(key, v.uri);
  }
  return { index, ambiguous, size: index.size };
}

/** Map names to concept uris. Returns { mapped: [{ name, uri }], unmapped: [name] }, order kept. */
function mapNames(names, { index }) {
  const mapped = [], unmapped = [];
  const seen = new Set();
  for (const name of names || []) {
    const bare = withoutQualifier(name);
    const uri = index.get(normalize(name)) || (bare ? index.get(normalize(bare)) : undefined);
    if (uri) { if (!seen.has(uri)) { seen.add(uri); mapped.push({ name, uri }); } }
    else unmapped.push(name);
  }
  return { mapped, unmapped };
}

module.exports = { normalize, buildIndex, mapNames, withoutQualifier };
