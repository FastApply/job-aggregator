#!/usr/bin/env node
/**
 * Find the ATS board behind employer websites: fetch each domain's home and careers pages and read
 * the job-board links and embeds off them.
 *
 * WHY. Every other discovery source starts from the ATS side and only sees tenants something
 * already linked to. An employer's own careers page links to (or embeds) its board directly, so a
 * list of employer domains — the fleet export's "dark" boards, a company list, an aggregator's
 * company URLs — turns into ATS slugs one site at a time, including tenants no crawl has indexed.
 *
 * Pages tried per domain, stopping at the first that yields a board: /, /careers, /jobs,
 * /karriere, /career, /join-us, /about/careers. Redirects are followed, since many careers pages
 * ARE a redirect to the board.
 *
 * Output: a schema-2 slugs.json (import-fleet-slugs.js). Unprobed — import with PROBE=1.
 *
 *   node scripts/detect-ats-from-domains.js domains.txt out/domains       # one domain per line
 *   CONCURRENCY=24 node scripts/detect-ats-from-domains.js ...
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const [IN, OUT = 'out/domains'] = process.argv.slice(2);
if (!IN && require.main === module) { console.error('Usage: node scripts/detect-ats-from-domains.js <domains.txt> [out-dir]'); process.exit(1); }
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '16', 10);
const PAGES = ['/', '/careers', '/jobs', '/karriere', '/career', '/join-us', '/about/careers'];
const UA = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml' };

const L = '([A-Za-z0-9][A-Za-z0-9_-]{0,99})';                    // one tenant label / path segment
const SKIP = new Set(['embed', 'api', 'www', 'app', 'j', 'jobs', 'v1', 'static', 'assets', 'careers', 'widget', 'cdn', 'js']);
// [key, regex, slug(match) -> slug in the shape import-fleet-slugs.js MAP expects]
const RULES = [
  ['greenhouse', /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/embed\/job_board(?:\/js)?\?for=([A-Za-z0-9_-]+)/g, (m) => m[1]],
  ['greenhouse', new RegExp(`(?:boards|job-boards)(?:\\.eu)?\\.greenhouse\\.io\\/${L}`, 'g'), (m) => m[1]],
  ['greenhouse', /boards-api\.greenhouse\.io\/v1\/boards\/([A-Za-z0-9_-]+)/g, (m) => m[1]],
  ['lever', new RegExp(`jobs(?:\\.eu)?\\.lever\\.co\\/${L}`, 'g'), (m) => m[1]],
  ['ashby', new RegExp(`jobs\\.ashbyhq\\.com\\/${L}`, 'g'), (m) => m[1]],
  ['workable', new RegExp(`apply\\.workable\\.com\\/${L}`, 'g'), (m) => m[1]],
  ['smartrecruiters', new RegExp(`(?:careers|jobs)\\.smartrecruiters\\.com\\/${L}`, 'g'), (m) => m[1]],
  ['jobvite', new RegExp(`jobs\\.jobvite\\.com\\/${L}`, 'g'), (m) => m[1]],
  ['rippling', new RegExp(`ats\\.rippling\\.com\\/${L}`, 'g'), (m) => m[1]],
  ['paylocity', /recruiting\.paylocity\.com\/recruiting\/jobs\/All\/([0-9a-f-]{36})/gi, (m) => m[1].toLowerCase()],
  ['breezy', new RegExp(`${L}\\.breezy\\.hr`, 'g'), (m) => m[1]],
  ['bamboohr', new RegExp(`${L}\\.bamboohr\\.com`, 'g'), (m) => m[1]],
  ['recruitee', new RegExp(`${L}\\.recruitee\\.com`, 'g'), (m) => m[1]],
  ['pinpoint', new RegExp(`${L}\\.pinpointhq\\.com`, 'g'), (m) => m[1]],
  ['jazzhr', new RegExp(`${L}\\.applytojob\\.com`, 'g'), (m) => m[1]],
  ['personio', new RegExp(`${L}\\.jobs\\.personio\\.(?:de|com)`, 'g'), (m) => m[1]],
  ['zoho', new RegExp(`${L}\\.zohorecruit\\.(?:com|in|eu|com\\.au|ca|jp)`, 'g'), (m) => m[1]],
  ['taleo', new RegExp(`${L}\\.taleo\\.net`, 'g'), (m) => (m[1] === 'tbe' ? null : m[1])],
  ['icims', new RegExp(`${L}\\.icims\\.com`, 'g'), (m) => m[1]],
  ['teamtailor', /([a-z0-9][a-z0-9-]{0,99}(?:\.[a-z]{2,3})?)\.teamtailor\.com/g, (m) => `${m[1]}.teamtailor.com`],
  ['workday', /([a-z0-9][a-z0-9_-]{0,99})\.(wd\d+)\.myworkdayjobs\.com/gi, (m) => `${m[1].toLowerCase()}.${m[2].toLowerCase()}.myworkdayjobs.com`],
  ['oraclecloud', /([a-z][a-z0-9-]{1,60})\.fa\.([a-z0-9]+)\.oraclecloud\.com/gi, (m) => `${m[1].toLowerCase()}.fa.${m[2].toLowerCase()}.oraclecloud.com`],
];
// the platforms' own subdomains that show up in footers and script tags, never tenants
const INFRA = /^(www|app|api|apps|cdn|static|assets|images|help|support|docs|blog|status|marketing|go|info|careers|jobs|login|secure|my|partners?|developers?|embed|widget|boards|job-boards|apply|ats|recruiting|m|mail|community)$/i;

function extract(html) {
  const out = [];
  for (const [key, re, fn] of RULES) {
    re.lastIndex = 0; let m;
    while ((m = re.exec(html))) {
      const s = fn(m);
      if (!s) continue;
      const head = s.split('.')[0];
      if (SKIP.has(head.toLowerCase()) || INFRA.test(head)) continue;
      out.push([key, s]);
    }
  }
  return out;
}

// A server that accepts the connection and then stops sending can outlive the fetch signal (seen
// 2026-09-29: 8 sockets held a 12k-domain run open for over an hour), so every page also races a
// hard deadline.
const deadline = (ms) => new Promise((r) => setTimeout(() => r(''), ms).unref());
async function page(url) {
  return Promise.race([pageInner(url), deadline(20000)]);
}
async function pageInner(url) {
  try {
    const res = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(12000) });
    const finalUrl = res.url || url;
    const text = res.ok && /html|text/i.test(res.headers.get('content-type') || '') ? (await res.text()).slice(0, 2_000_000) : '';
    return `${finalUrl}\n${text}`;                            // the landing URL counts: a redirect to the board is a hit
  } catch { return ''; }
}

module.exports = { extract, page };
if (require.main === module) (async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const domains = [];
  for await (const l of readline.createInterface({ input: fs.createReadStream(IN) })) {
    const d = l.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (d && d.includes('.')) domains.push(d);
  }
  const uniq = [...new Set(domains)];
  const found = {}; const hits = fs.createWriteStream(path.join(OUT, 'hits.jsonl'));
  let i = 0; let done = 0; let withBoard = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < uniq.length) {
      const d = uniq[i++]; let got = [];
      for (const p of PAGES) {
        got = extract(await page(`https://${d}${p}`));
        if (got.length) break;
      }
      if (got.length) {
        withBoard++;
        for (const [k, s] of got) (found[k] ||= new Map()).set(s.toLowerCase(), s);
        hits.write(JSON.stringify({ domain: d, boards: [...new Set(got.map((g) => g.join(':')))] }) + '\n');
      }
      if (++done % 250 === 0) process.stderr.write(`\r  ${done}/${uniq.length} domains, ${withBoard} with a board`);
    }
  }));
  hits.end();
  const ats = {}; const counts = {};
  for (const k of Object.keys(found).sort()) { ats[k] = [...found[k].values()].sort(); counts[k] = { live: ats[k].length, gone: 0 }; }
  fs.writeFileSync(path.join(OUT, 'slugs.json'), JSON.stringify({ schema: 2, generated_at: new Date().toISOString().slice(0, 10),
    source: `employer careers pages, ${IN} (${uniq.length} domains); unprobed — import with PROBE=1`, counts, ats, gone: {} }, null, 1));
  console.log(`\n${uniq.length} domains, ${withBoard} with a board`);
  for (const k of Object.keys(ats)) console.log(`${k.padEnd(16)} ${String(ats[k].length).padStart(6)}`);
})();
