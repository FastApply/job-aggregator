'use strict';
/**
 * JSON Lines that survive any text. JSON allows U+2028 / U+2029 unescaped inside strings, and
 * JSON.stringify leaves them so, but Node's readline treats both as line breaks: a job whose text
 * held one was cut in two and its line failed to parse (18 lines in the 2026-12-10 export of
 * 6.5M jobs). Writers escape them; the reader splits on "\n" only, so files written before the
 * fix read correctly too.
 */
const fs = require('fs');
const zlib = require('zlib');

/** One JSON line: JSON.stringify with U+2028/U+2029 escaped (still valid JSON). */
const toJsonLine = (value) => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/** Parsed objects from a .jsonl or .jsonl.gz file, split on "\n" only. */
async function* readJsonl(file) {
  let input = fs.createReadStream(file);
  if (/\.gz$/.test(file)) input = input.pipe(zlib.createGunzip());
  input.setEncoding('utf8');
  let rest = '';
  for await (const chunk of input) {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    for (const p of parts) if (p.trim()) yield JSON.parse(p.endsWith('\r') ? p.slice(0, -1) : p);
  }
  if (rest.trim()) yield JSON.parse(rest);
}

module.exports = { toJsonLine, readJsonl };
