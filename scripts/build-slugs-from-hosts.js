#!/usr/bin/env node
/**
 * Turn a Common Crawl host list (scripts/discover-commoncrawl-hosts.sh -> hosts.txt, one REVERSED
 * hostname per line) into a schema-2 slugs.json that scripts/import-fleet-slugs.js reads.
 *
 * Each platform's tenant is one label under its zone: acme.breezy.hr, acme.recruitee.com,
 * acme.jobs.personio.de, acme.wd5.myworkdayjobs.com, acme.fa.us2.oraclecloud.com. Anything else
 * under the zone is infrastructure (www, api, cdn, app, assets, mail, ...) or a deeper host we do
 * not know how to crawl, and is dropped. Slugs are emitted in the SAME shape the fleet export used
 * per platform (bare slug, or full host for workday / oraclecloud / teamtailor) so the importer's
 * MAP needs no second format.
 *
 * Nothing here is checked live — the graph holds every host Common Crawl ever resolved, dead or
 * alive. Import with PROBE=1.
 *
 *   node scripts/build-slugs-from-hosts.js out/cc-hosts/hosts.txt out/cc-hosts/slugs.json
 */
const fs = require('fs');
const readline = require('readline');

const [IN, OUT] = process.argv.slice(2);
if (!IN || !OUT) { console.error('Usage: node scripts/build-slugs-from-hosts.js <hosts.txt> <slugs.json>'); process.exit(1); }

// Labels that are never a tenant on any platform.
const RESERVED = new Set(('www api apis app apps cdn static assets images img media files mail smtp mx webmail ' +
  'ftp help support docs blog status admin dev staging stage test demo sandbox login auth secure m ' +
  'careers career jobs job ns1 ns2 autodiscover cpanel email go my portal partner partners developer ' +
  'developers marketing shop store community events press news legal privacy trust security recruit ' +
  'accounts account signup signin id sso hire hiring widget widgets embed integrations integration ' +
  'preview beta alpha edge origin proxy s3 uploads upload download downloads share link links pay').split(/\s+/));
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const okLabel = (l) => LABEL.test(l) && !RESERVED.has(l) && !l.includes('--');

// zone (forward, as suffix) -> { key, slug(labels-before-zone[]) -> slug string or null }
const one = (labels) => (labels.length === 1 && okLabel(labels[0]) ? labels[0] : null);
const ZONES = [
  { zone: 'breezy.hr',           key: 'breezy',     slug: one },
  { zone: 'bamboohr.com',        key: 'bamboohr',   slug: one },
  { zone: 'recruitee.com',       key: 'recruitee',  slug: one },
  { zone: 'pinpointhq.com',      key: 'pinpoint',   slug: one },
  { zone: 'applytojob.com',      key: 'jazzhr',     slug: one },
  { zone: 'jobs.personio.com',   key: 'personio',   slug: one },
  { zone: 'jobs.personio.de',    key: 'personio',   slug: one },
  { zone: 'zohorecruit.com',     key: 'zoho',       slug: one },
  { zone: 'zohorecruit.in',      key: 'zoho',       slug: one },
  { zone: 'zohorecruit.eu',      key: 'zoho',       slug: one },
  { zone: 'zohorecruit.com.au',  key: 'zoho',       slug: one },
  { zone: 'softgarden.io',       key: 'softgarden', slug: one },                      // no adapter yet; kept for the record
  // legacy tenant hosts: acme.workable.com redirects to apply.workable.com/acme
  { zone: 'workable.com',        key: 'workable',   slug: one },
  // "tbe" is Taleo Business Edition — a different product the adapter cannot read.
  { zone: 'taleo.net',           key: 'taleo',      slug: (l) => (l.length === 1 && l[0] !== 'tbe' ? one(l) : null) },
  // careers-acme.icims.com, acme.icims.com — one label, dashes allowed, kept as the label.
  { zone: 'icims.com',           key: 'icims',      slug: one },
  // teamtailor is stored as the full host in the fleet format; regional tenants are acme.na.teamtailor.com
  { zone: 'teamtailor.com',      key: 'teamtailor',
    slug: (l) => ((l.length === 1 && okLabel(l[0])) || (l.length === 2 && /^[a-z]{2,3}$/.test(l[1]) && okLabel(l[0])) ? `${l.join('.')}.teamtailor.com` : null) },
  // acme.wd5.myworkdayjobs.com ; wd5-impl.* are implementation tenants, not live boards
  { zone: 'myworkdayjobs.com',   key: 'workday',
    slug: (l) => (l.length === 2 && /^wd\d+$/.test(l[1]) && okLabel(l[0]) ? `${l[0]}.${l[1]}.myworkdayjobs.com` : null) },
  // acme.fa.us2.oraclecloud.com — minus the non-production pods Oracle customers also expose
  // (hckz-dev4, ecwj-test, login-etbx-saasfaprod1, fa-enmh-uat1-...): they answer, but hold no jobs.
  { zone: 'oraclecloud.com',     key: 'oraclecloud',
    slug: (l) => (l.length === 3 && l[1] === 'fa' && /^[a-z0-9]+$/.test(l[2]) && /^[a-z][a-z0-9-]*$/.test(l[0])
      && !/^login-|-(dev|test|tst|uat|stg|stage|pre|trn|train|impl|sandbox|sbx|ptch|patch|pilot|poc|demo|qa)\d*(-|$)/.test(l[0])
      ? `${l[0]}.fa.${l[2]}.oraclecloud.com` : null) },
];
// longest zone first so jobs.personio.de wins over a hypothetical personio.de rule
ZONES.sort((a, b) => b.zone.length - a.zone.length);

(async () => {
  const out = {}; const dropped = {}; let lines = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(IN), crlfDelay: Infinity });
  for await (const raw of rl) {
    const rev = raw.trim().toLowerCase(); if (!rev) continue; lines++;
    const host = rev.split('.').reverse().join('.');
    const z = ZONES.find((z) => host === z.zone || host.endsWith('.' + z.zone));
    if (!z) continue;
    const before = host === z.zone ? [] : host.slice(0, -(z.zone.length + 1)).split('.');
    const slug = z.slug(before);
    if (!slug) { dropped[z.key] = (dropped[z.key] || 0) + 1; continue; }
    (out[z.key] ||= new Set()).add(slug);
  }
  const ats = {}; const counts = {};
  for (const k of Object.keys(out).sort()) { ats[k] = [...out[k]].sort(); counts[k] = { live: ats[k].length, gone: 0 }; }
  const doc = { schema: 2, generated_at: new Date().toISOString().slice(0, 10),
    source: `Common Crawl host graph, ${IN} (${lines} matching hosts); unprobed — import with PROBE=1`,
    counts, ats, gone: {} };
  fs.writeFileSync(OUT, JSON.stringify(doc, null, 1));
  console.log('platform          slugs  dropped');
  for (const k of Object.keys(ats)) console.log(`${k.padEnd(16)} ${String(ats[k].length).padStart(6)} ${String(dropped[k] || 0).padStart(8)}`);
  console.log(`\n${lines} hosts -> ${OUT}`);
})();
