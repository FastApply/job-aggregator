/**
 * Run one ingest source through the gate. See docs/design/ingest-on-server.md.
 *
 *   postings (src/ingest/sources/<name>.js)
 *     -> Nordic job links resolved to their board (scripts/lib/nordic-resolve.js, cached in
 *        board_link_cache), a batch at a time
 *     -> gate.see(): skip | add | revive | leave
 *     -> gate.flush() every `flushEvery` queued boards, before every cursor write, and at the end
 *
 * State it keeps on production: ingest_cursor (source, 'main') where the source asked to resume,
 * and ingest_source (state ok | needs_login | rate_limited | error, last_ok_at, last_error,
 * boards_added_total). On a transition into a bad state one Telegram alert goes out.
 *
 * dryRun: classifies everything, writes nothing (no boards, no revives, no board_link_cache rows,
 * no cursor, no state) and sends no alert. Reads still go to production.
 */
const { Gate } = require('./gate');
const { resolveNordicBoards, platformOf } = require('../../scripts/lib/nordic-resolve');
const SOURCES = require('./sources');

const SHARD = 'main';

/** ok | needs_login | rate_limited | error for a thrown error. */
function classifyError(err) {
  const status = err && err.status;
  const text = `${(err && err.message) || ''} ${(err && err.body) || ''}`;
  if ((status === 401 || status === 403)
    && /token|session|expired|unauthori[sz]ed|log ?in|credential|jwt|cookie/i.test(text)) return 'needs_login';
  if (status === 429) return 'rate_limited';
  return 'error';
}

function alertFor(name, state, err, src) {
  const msg = String((err && err.message) || err || '').slice(0, 300);
  if (state === 'needs_login') {
    return { title: `Ingest: ${name} needs a fresh login`, level: 'error',
      text: `${(src && src.loginHelp) || `Refresh ${name}'s credentials.`} The source is stopped and the scheduler skips it until \`node scripts/ingest-worker.js --once ${name}\` succeeds. (${msg})` };
  }
  if (state === 'rate_limited') {
    return { title: `Ingest: ${name} is rate limited`, level: 'warning',
      text: `HTTP 429 after retries. It runs again at the next daily slot; act only if this repeats. (${msg})` };
  }
  return { title: `Ingest: ${name} failed`, level: 'error', text: `${msg}. See the ingest app's log; it retries at the next daily slot.` };
}

async function readState(q, name) {
  const { rows } = await q('SELECT state, last_ok_at FROM ingest_source WHERE source = $1', [name]);
  return rows[0] || null;
}

async function recordState(q, name, state, { error = null, added = 0 } = {}) {
  await q(`INSERT INTO ingest_source (source, state, last_ok_at, last_error, state_since, boards_added_total, updated_at)
           VALUES ($1, $2::text, CASE WHEN $2::text = 'ok' THEN now() END, $3, now(), $4, now())
           ON CONFLICT (source) DO UPDATE SET
             state = EXCLUDED.state,
             last_ok_at = COALESCE(EXCLUDED.last_ok_at, ingest_source.last_ok_at),
             last_error = EXCLUDED.last_error,
             state_since = CASE WHEN ingest_source.state = EXCLUDED.state THEN ingest_source.state_since ELSE now() END,
             boards_added_total = ingest_source.boards_added_total + EXCLUDED.boards_added_total,
             updated_at = now()`, [name, state, error, added]);
}

function parseCursor(text) {
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return text; }
}

/**
 * @returns {Promise<{source, seen, skip, add, revive, leave, added, revived, unresolved, state, error, ms}>}
 *   state: ok | needs_login | rate_limited | error | stopped. Never throws for a source failure.
 */
async function runSource(name, {
  q, log = () => {}, dryRun = false, sources = SOURCES, alert, resolveBoards = resolveNordicBoards,
  batchSize = 500, flushEvery = 200, shouldStop = () => false, sourceOptions = {},
} = {}) {
  const src = sources[name];
  if (!src) throw new Error(`unknown ingest source: ${name}`);
  const sendAlert = alert || require('../utils/notify').sendAlert;
  const t0 = Date.now();
  const r = { source: name, seen: 0, skip: 0, add: 0, revive: 0, leave: 0, added: 0, revived: 0, unresolved: 0, state: null, error: null, dryRun };

  const prev = await readState(q, name);
  const { rows: [cur] } = await q('SELECT cursor FROM ingest_cursor WHERE source = $1 AND shard = $2', [name, SHARD]);
  const gate = new Gate(q, { source: name });

  let buffer = [];
  const quiet = () => {};
  const processBatch = async () => {
    if (!buffer.length) return;
    const batch = buffer; buffer = [];
    await gate.refresh(); // a no-op unless the loaded set is over an hour old
    const nordic = batch.filter((p) => !p.board && p.url && platformOf(p.url, { jobylon: true }));
    const resolved = nordic.length
      ? await resolveBoards(nordic.map((p) => ({ url: p.url, org: p.hint && p.hint.org })), q, { log: quiet, jobylon: true, readOnly: dryRun })
      : new Map();
    for (const p of batch) {
      if (p.board) await gate.see({ board: p.board, company: p.company });
      else if (resolved.has(p.url)) {
        const b = resolved.get(p.url);
        if (!b) r.unresolved++;
        await gate.see(b ? { board: b, company: p.company } : { url: null, company: p.company });
      } else await gate.see({ url: p.url, company: p.company, hint: p.hint });
    }
  };
  const flush = async () => { await processBatch(); await gate.flush({ dryRun }); };
  // The gate is flushed before the cursor moves, so a crash never skips postings it did not act on.
  const saveCursor = async (value, { done = false } = {}) => {
    await flush();
    if (dryRun) return;
    await q(`INSERT INTO ingest_cursor (source, shard, cursor, done, updated_at) VALUES ($1, $2, $3, $4, now())
             ON CONFLICT (source, shard) DO UPDATE SET cursor = EXCLUDED.cursor, done = EXCLUDED.done, updated_at = now()`,
      [name, SHARD, value == null ? null : JSON.stringify(value), done]);
  };

  let failure = null;
  try {
    await gate.refresh(true);
    for await (const p of src.postings({ cursor: parseCursor(cur && cur.cursor), saveCursor, log, ...sourceOptions })) {
      r.seen++;
      buffer.push(p);
      if (buffer.length >= batchSize) {
        await processBatch();
        if (gate.queued >= flushEvery) await gate.flush({ dryRun });
      }
      if (shouldStop()) { r.state = 'stopped'; break; }
    }
    await flush();
  } catch (err) {
    failure = err;
    // What was found before the failure is still good: keep it.
    try { await flush(); } catch (e) { log(`${name}: flush after failure failed too: ${e.message}`); }
  }

  Object.assign(r, { skip: gate.stats.skip, add: gate.stats.add, leave: gate.stats.leave, revive: gate.stats.revive || 0,
    added: gate.stats.added, revived: gate.stats.revived || 0, ms: Date.now() - t0 });
  if (r.state === 'stopped') return r; // a shutdown is not a verdict on the source
  r.state = failure ? classifyError(failure) : 'ok';
  r.error = failure ? String(failure.message || failure).slice(0, 500) : null;
  if (dryRun) return r;

  await recordState(q, name, r.state, { error: r.error, added: r.added });
  if (r.state !== 'ok' && r.state !== ((prev && prev.state) || 'ok')) {
    const a = alertFor(name, r.state, failure, src);
    try { await sendAlert(a.title, a.text, a.level); } catch (e) { log(`${name}: alert failed: ${e.message}`); }
  }
  return r;
}

module.exports = { runSource, classifyError, alertFor, recordState, readState, SHARD };
