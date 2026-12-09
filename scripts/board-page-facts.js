#!/usr/bin/env node
/**
 * Phase 2.3: read employer logos and websites off boards' own ATS pages (src/tasks/board-page-facts.js).
 *
 *   SAMPLE=50 REVIEW=/tmp/review.html node scripts/board-page-facts.js   # random 50 per platform,
 *                                                                        # nothing stored: a review page
 *   ATS=careerplug LIMIT=2000 node scripts/board-page-facts.js           # read and store facts (needs 0019)
 *
 * Writing to employers / companies is a separate step: scripts/apply-board-page-facts.js.
 *   MEASURE=1 ATS=... node scripts/board-page-facts.js   # re-check stored logos for white-on-transparent
 * Env: ATS (comma list; default every supported platform), LIMIT (500), CONC (8), RETRY_DAYS (30),
 *      SAMPLE (per platform, implies dry), REVIEW (HTML path), DRY.
 */
const fs = require('fs');
const { Pool } = require('pg');
const { collectBoardPageFacts } = require('../src/tasks/board-page-facts');
const { SUPPORTED } = require('../src/enrich/board-page');

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function reviewPage(rows, names) {
  const by = {};
  for (const r of rows) (by[r.ats] = by[r.ats] || []).push(r);
  const sections = Object.keys(by).sort().map((ats) => {
    const list = by[ats];
    const cards = list.map((r) => `<div class="card${r.logo_sha1 && !r.logo_reject ? '' : ' none'}">
      <div class="img${r.logo_reject === 'light logo' ? ' dark' : ''}">${r.logo_sha1 ? `<img src="${esc(r.logo_url)}" loading="lazy">` : ''}${r.logo_reject || (!r.logo_sha1 && (r.error || 'no logo')) ? `<span>${esc(r.logo_reject || r.error || 'no logo')}</span>` : ''}</div>
      <div class="name">${esc(names.get(r.company_id))}</div>
      <div class="site">${r.website ? `${esc(r.website)} <i>${esc(r.website_evidence)}</i>` : '<i>no website</i>'}</div>
      <a href="${esc(r.page_url)}" target="_blank">board #${r.company_id}</a></div>`).join('');
    const logos = list.filter((r) => r.logo_sha1 && !r.logo_reject).length, sites = list.filter((r) => r.website).length;
    return `<h2>${esc(ats)} <small>${list.length} boards, ${logos} logos, ${sites} websites</small></h2><div class="grid">${cards}</div>`;
  }).join('');
  return `<!doctype html><meta charset="utf-8"><title>Board page review</title><style>
    :root{color-scheme:light dark}body{font:14px system-ui;margin:16px;background:Canvas;color:CanvasText}
    .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px}
    .card{border:1px solid #8884;border-radius:8px;padding:8px;overflow:hidden}.card.none{opacity:.55}
    .img{height:80px;display:flex;align-items:center;justify-content:center;background:#fff;border-radius:6px}
    .img img{max-height:76px;max-width:100%}.img.dark{background:#2a2a2a;flex-direction:column}.img span{color:#a00;font-size:12px}.name{font-weight:600;margin-top:6px}
    .site{font-size:12px;word-break:break-all}.site i{color:#888}a{font-size:12px}h2 small{font-weight:400;color:#888}
  </style><h1>Board page review</h1>${sections}`;
}

(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
  const local = /@(localhost|127\.0\.0\.1)(:5432)?\//.test(process.env.DATABASE_URL);
  // A pool: ADP boards read their job descriptions while other boards are in flight, and a
  // connection the tunnel drops is replaced on the next query instead of ending the run.
  const client = new Pool({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false },
    application_name: 'board-page-facts', max: 4, options: '-c statement_timeout=0' });
  client.on('error', (e) => console.error('idle connection dropped:', e.message));
  if (process.env.MEASURE === '1') {
    const { measureStoredLogos } = require('../src/tasks/board-page-facts');
    const r = await measureStoredLogos((sql, p) => client.query(sql, p), {
      ats: process.env.ATS ? process.env.ATS.split(',') : SUPPORTED, conc: parseInt(process.env.CONC || '8', 10),
      log: (m) => console.log(`  ${new Date().toISOString().slice(11, 19)} ${m}`) });
    console.log('measured', r);
    await client.end();
    return;
  }
  const sample = parseInt(process.env.SAMPLE || '0', 10);
  const dry = !!sample || process.env.DRY === '1';
  let stop = false;
  process.on('SIGINT', () => { console.log('stopping after the boards in flight'); stop = true; });
  const t0 = Date.now();
  const { totals, rows } = await collectBoardPageFacts((sql, p) => client.query(sql, p), {
    ats: process.env.ATS ? process.env.ATS.split(',') : SUPPORTED, limit: parseInt(process.env.LIMIT || '500', 10),
    conc: parseInt(process.env.CONC || '8', 10), retryDays: parseFloat(process.env.RETRY_DAYS || '30'),   // 0.5 = 12 hours; parseInt made it 0 (re-read everything)
    samplePerAts: sample, dry, log: (m) => console.log(`  ${new Date().toISOString().slice(11, 19)} ${m}`), shouldStop: () => stop,
  });
  console.log(`${dry ? 'dry run' : 'stored'} in ${Math.round((Date.now() - t0) / 1000)} s`, totals);
  if (process.env.REVIEW) {
    const { rows: n } = await client.query('SELECT id, company_name FROM companies WHERE id = ANY($1::int[])', [rows.map((r) => r.company_id)]);
    fs.writeFileSync(process.env.REVIEW, reviewPage(rows, new Map(n.map((x) => [x.id, x.company_name]))));
    console.log(`review page: ${process.env.REVIEW}`);
  }
  await client.end();
})().catch((e) => { console.error(e); process.exit(1); });
