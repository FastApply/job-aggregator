'use strict';
/**
 * An embed(texts) function that reads and writes embedding_cache (migrations/0026), so a text is
 * sent to the embedding model once per (model, dimensions). Order of the output matches the input.
 */
const crypto = require('crypto');

const sha1 = (t) => crypto.createHash('sha1').update(String(t)).digest('hex');

function cachedEmbed(q, llm, { model = 'qwen3-embedding-8b', dimensions = 512, batch = 128 } = {}) {
  return async function embed(texts) {
    const keys = texts.map(sha1);
    const have = new Map();
    for (let i = 0; i < keys.length; i += 5000) {
      const { rows } = await q('SELECT text_sha1, vector FROM embedding_cache WHERE model = $1 AND dims = $2 AND text_sha1 = ANY($3::text[])',
        [model, dimensions, keys.slice(i, i + 5000)]);
      for (const r of rows) have.set(r.text_sha1, r.vector);
    }
    const missing = [...new Set(keys.map((k, i) => (have.has(k) ? null : i)).filter((i) => i !== null).map((i) => texts[i]))];
    for (let i = 0; i < missing.length; i += batch) {
      const part = missing.slice(i, i + batch);
      const { vectors } = await llm.embed({ model, input: part, dimensions });
      const ks = part.map(sha1);
      await q(`INSERT INTO embedding_cache (model, text_sha1, dims, vector)
               SELECT $1, k, $2, ARRAY(SELECT jsonb_array_elements_text(v)::real) FROM unnest($3::text[], $4::jsonb[]) AS t(k, v)
               ON CONFLICT DO NOTHING`, [model, dimensions, ks, vectors.map((v) => JSON.stringify(v))]);
      ks.forEach((k, j) => have.set(k, vectors[j]));
    }
    return keys.map((k) => have.get(k));
  };
}

module.exports = { cachedEmbed };
