'use strict';
/**
 * The identity of a job's description text: sha1 of its cleaned plain text (src/utils/html.js
 * htmlToText). One LLM enrichment is stored per hash (description_enrichments), so every writer
 * that records a hash — the crawl upsert, the job export, the apply step — must use this function,
 * or the same text would hash two ways and be enriched twice or never matched.
 */
const crypto = require('crypto');
const { htmlToText } = require('../utils/html');

function descriptionSha1(description) {
  const text = htmlToText(description);
  return text ? crypto.createHash('sha1').update(text).digest('hex') : null;
}

module.exports = { descriptionSha1 };
