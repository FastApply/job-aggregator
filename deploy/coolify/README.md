# Coolify VPS: the board API, search index and worker

Replaces the three Render services (~$250/mo) with one VPS running Coolify (~$59/mo).
Postgres stays on Heroku (`fastapply-board`, Standard-0, $50/mo). Moved on 2026-09-25.

| | |
|---|---|
| Server | netcup VPS 4000 G12.5: 12 vCore / 32 GB / 512 GB, **Manassas, VA** (next to Heroku us-east) |
| IP | `152.53.192.224`, Debian 13, SSH key-only |
| API | `https://board.fastapply.co` |
| Coolify dashboard | `https://coolify.fastapply.co` (ports 8000/6001/6002 are closed to the internet) |
| DNS | Cloudflare, A records `board` and `coolify` → the IP, DNS-only (grey cloud) |

## What runs on it (all Coolify resources)

| Resource | Source | Notes |
|---|---|---|
| Meilisearch | `meilisearch.compose.yml` | Internal only, no domain. Apps reach it as `http://meilisearch-<uuid>:7700` |
| Web | branch `main`, `node src/web.js`, port 10000, `/health` | Domain `https://board.fastapply.co`. Auto-deploy **off** |
| Worker | branch `main`, `node scripts/render-worker.js` | No domain, no health check. Auto-deploy **off**: the old container must stop before the new one starts (one-worker rule below) |
| Crawler | branch `main`, one process per platform (`CRAWL_LIST`) | No domain. Auto-deploy **off** |

Until December 2026 Web deployed from `render-web` and Worker/Crawler from `render-deploy`. Both
were merged into `main` (PR "one codebase") and are retired; do not deploy from them. Worker
behaviour that used to differ by branch is now set by env: in particular set
`PG_STATEMENT_TIMEOUT=60000` on Worker and Crawler (main's default is 15s, tuned for the API).

**Crawl outcomes and Workday pacing (Worker and Crawler).** Apply migration `0007_crawl_outcomes`
(`node scripts/db-migrate.js up --yes`) **before** deploying this code: the crawler's claim now
reads `crawl_fail_streak`, so without the column it claims nothing. Each crawl writes its real
result to `companies.last_crawl_at`, `last_crawl_ok_at`, `last_crawl_outcome` (`ok`, `partial`,
`empty`, `error:throttled|timeout|http_NNN|discovery_miss|board_miss|other`), `last_crawl_jobs` and
`crawl_fail_streak`; `last_synced_at` still only means "claimed". Throttled or timed-out boards back
off 30 min, 1 h, 2 h, 4 h, then every 6 h until a crawl returns jobs. Workday throttles per tenant
site, so the Workday brake pauses per host (`<tenant>.wdN.myworkdayjobs.com`): a 429/503 pauses
only that host (Retry-After, else 15 s doubling per consecutive throttle to 15 min; a normal answer
resets it), and other tenants keep crawling. A request whose host is paused longer than
`WORKDAY_MAX_WAIT_MS` (default 20000) is not sent: the crawl fails at once as `error:throttled` and
the board backs off, instead of waiting into the crawler's timeout. At most `WORKDAY_MAX_INFLIGHT`
(default 4) Workday requests are in flight at once across all hosts, whatever `CONCURRENCY` is.

**Job removal (Worker and Crawler).** Set `SYNC_ABSENCE_REMOVAL=1` and
`ABSENCE_REMOVAL_SKIP_ATS=workday` on both. Apply migration `0008_board_empty_since` **before**
deploying this code: every crawl outcome UPDATE now writes `companies.empty_since`, and without the
column those writes fail (logged, not fatal) and the outcome columns stop updating.

- *Rule A, absence (live once armed).* Every successful, non-partial, non-empty sync adds 1 to
  `absent_syncs` on each live job the board no longer lists (and resets it on the ones it does). A
  job at 3 (`SYNC_ABSENT_LIMIT`) is retired with `removed_reason = 'absent_3_syncs'`. Two guards:
  platforms in `ABSENCE_REMOVAL_SKIP_ATS` keep counting but never remove, and a sync that would
  retire more than half of a board with more than 20 live jobs removes nothing and logs
  `absence removal held` (a board that suddenly lists a fraction of itself is an adapter fault far
  more often than an employer closing everything; the count keeps climbing so it stays visible).
- *Why Workday is skipped.* A verification sample on 2026-12-04 found 3 of 3 reachable "missing"
  Workday postings still live, while non-Workday counts held up. Workday crawls are heavily
  throttled and older crawls dropped postings whose detail call failed, so a Workday posting can
  miss three "successful" syncs while still open. Take `workday` off the list only after a fresh
  sample of its `absent_syncs >= 3` jobs checks out.
- *Rule B, empty boards (clock only, no removal yet).* The absence counter never reads an empty
  answer, so a board that closed for good keeps its jobs. `empty_since` records when a board's run of
  `empty` outcomes began (cleared by `ok`/`partial`, untouched by errors); after 7 days of data the
  plan is to retire the jobs of boards empty for 7+ days.
- *Check before arming or changing either.* `DATABASE_URL=<prod> node scripts/removal-dry-run.js`
  (read-only) prints what rule A would remove now by platform, which companies the guard holds, and
  the rule B candidates with their live job counts.

**Job identity, Phase 1.5 (`jobs.posting_key`, URL lookup).** No code depends on these yet. Order:

1. `0009_jobs_url_hash_index`: `CREATE INDEX CONCURRENTLY ... USING hash (url)`. Does not block
   writes but reads the whole table and can take a long time (37 s on the idle 13.7M-row laptop
   copy; expect far longer under production load). Run it once the large removal cleanup has
   finished. A failed build leaves an INVALID index: `DROP INDEX CONCURRENTLY idx_jobs_url_hash`
   and rerun.
2. `0010_jobs_posting_key`: the nullable column plus a trigger that keys every new row (and a row
   whose company_id or external_id changes) as `<ats>:<lower(ats_slug)>:<external_id>`.
   Catalog-only, milliseconds; lock_timeout 5s.
3. `scripts/backfill-posting-key.js`: dry run first (counts), then `APPLY=1` for live rows, then
   optionally `APPLY=1 ALL=1` for removed ones. Primary-key ranges of `BATCH` (20000) rows,
   `FOR UPDATE SKIP LOCKED` (never waits on a crawl), `PAUSE_MS` (200) between batches, waits while
   the search outbox is at `MAX_OUTBOX`. posting_key is not an index-watched column, so nothing is
   queued for re-indexing. Safe to stop and rerun; it prints how many live rows it left.
   Each batch holds its rows' locks until it commits (about 15 s per 12k live rows on the laptop
   copy, ~800 rows/s, every update writing an entry in each jobs index), and a crawl upserting one
   of those rows waits that long: start with `BATCH=5000` in production and watch crawl latency.
   Expect a dead tuple per filled row; autovacuum cleans up behind it.
4. `0011_jobs_posting_key_index` ships in a follow-up PR, merged only after the backfill finishes:
   `CREATE INDEX CONCURRENTLY ... (posting_key) WHERE removed_at IS NULL`. Building it first would
   halve the backfill's speed (every update would also write that index). `db-migrate.js up`
   applies every pending file, which is why the index is not in the same PR.

The index is **not unique**: one board still exists as several company rows, so one posting can be
live under each. `node scripts/posting-key-duplicates.js` (read-only) counts them and lists the
company groups; merging those rows is Phase 2. Only when it reports zero does a UNIQUE index on
posting_key (CONCURRENTLY, then drop `idx_jobs_posting_key_live`) become the constraint.

Env templates: `web.env.example`, `worker.env.example`, `ingest.env.example`. The values live in Coolify only.

## The ingest app

`ingest` runs the aggregator pulls that need no login through the ingest gate
(`docs/design/ingest-on-server.md`): each posting's employer board is skipped when production has
it, added (`origin=ingest:<source>`) when it is new on a platform we crawl, set back to `active`
when production holds it only as `failed`, and otherwise left alone. No job data is stored; the
crawler takes the new boards' jobs. Stage 2 runs the Nordic sources: Platsbanken, NAV (Norway) and
Työmarkkinatori (Finland), once a day.

Create it once:

1. Apply the migrations it needs, from any app's terminal or the laptop:
   `DATABASE_URL=<prod> node scripts/db-migrate.js up --yes` (`0005_ingest_state`,
   `0006_board_link_cache`). Check with `status` first.
2. Coolify, **+ New resource**, this repository, branch **`main`**, build pack Nixpacks (as Worker).
   Start command `node scripts/ingest-worker.js`. **No domain**, no health check, no port.
   Auto-deploy **off**.
3. Env from `ingest.env.example` (`DATABASE_URL`, `NODE_ENV=production`, the Telegram pair).
4. Before the first scheduled run, try each source by hand from the app's terminal. A dry run
   classifies and writes nothing:
   `node scripts/ingest-worker.js --once tyomarkkinatori --dry-run`, then without `--dry-run`.

What to expect: one log line per source per day (`ingest nav: ok | seen … | added … revived …`).
`ingest_source` holds each source's state and last success, `ingest_cursor` where NAV's change log
was left. NAV's first run walks its whole log since 2023-06; later runs read only what changed. A
source in `needs_login` is skipped by the scheduler until a `--once` run of it succeeds.

**Parallel week.** The laptop's `scripts/nordic-cycle.sh` (cron 02:30 local) keeps running
unchanged for one week alongside the app, so the boards each adds per day can be compared (exit
check: within ±10%; count by `origin`: `ingest:<source>` here, `local_promote` from the laptop's
promoter). The overlap is harmless: both sides match boards on `(ats, lower(ats_slug))` before
inserting, and on `career_url` at insert. Stop the laptop cron only after the week passes the check.

## Unverified jobs leave search (Phase 1.6)

A live job no crawl has confirmed for `UNVERIFIED_AFTER_DAYS` (7) is marked `jobs.unverified_at` by the
worker (`src/tasks/mark-unverified.js`) and deleted from the index; the API's Postgres paths filter it
too. A crawl that sees it again clears the mark (trigger, migration 0013) and it is back within one
sync tick. Nothing is deleted.

Rollout order matters: the web and worker code read `unverified_at`, so the column must exist first.
1. `node scripts/db-migrate.js up --yes` (0013 column + trigger, seconds; 0014 partial index, online).
2. Deploy web and worker (stop the worker first).
3. Worker env: `UNVERIFIED_MARK=1`. Optional: `UNVERIFIED_EXEMPT_ATS` (default `workday`; set to empty
   once Workday crawls work), `UNVERIFIED_AFTER_DAYS` (7).

The first pass marks the backlog paced on the search outbox (40k), so expect a few hours. Count:
`SELECT ats, count(*) FROM jobs WHERE unverified_at IS NOT NULL AND removed_at IS NULL GROUP BY 1`.
Undo: unset `UNVERIFIED_MARK`, then `UPDATE jobs SET unverified_at = NULL, index_dirty_at = now() WHERE
unverified_at IS NOT NULL` in batches.

## The one rule: exactly one worker

Search stays current through one outbox column, `jobs.index_dirty_at`. The worker ships dirty rows
to Meilisearch and **clears the flag**. Two workers pointed at two indexes would each clear rows the
other never shipped, and both indexes would silently lose jobs. When moving or rebuilding, stop the
old worker **before** starting the new one.

## Rebuild the search index from scratch

The box holds no data that can't be rebuilt. Postgres is the source of truth. From the worker's
Coolify terminal:

```bash
node scripts/meili-init.js --probe                          # create index + settings
nohup node scripts/meili-backfill.js > /tmp/backfill.log 2>&1 &
tail -f /tmp/backfill.log
```

~9.5M jobs took about 4 hours, limited by Meilisearch indexing at ~45–50k docs/min. Progress is
checkpointed to `/tmp/meili-backfill.pos`. A redeploy wipes `/tmp`, so resume with
`FROM_ID=<last logged lastId>`. Re-sending documents is harmless: the index upserts.

## Verify search is served by the index

```bash
SEC="$(heroku config:get API_SECRET -a fastapply-board)" && T=$(SEC="$SEC" node -e \
  "console.log(require('jsonwebtoken').sign({sub:'check'},process.env.SEC,{expiresIn:'10m'}))") && \
curl -s -H "Authorization: Bearer $T" "https://board.fastapply.co/api/jobs?q=Software%20Engineer&limit=5" \
  | python3 -c "import json,sys; m=json.load(sys.stdin)['meta']; print(m['servedBy'], m['total'])"
```

`meili` is correct. `postgres` means the web app can't reach the index: check `MEILI_HOST`,
`MEILI_MASTER_KEY`, that `SEARCH_ENGINE` is unset, and that Meilisearch has "Connect to Predefined
Network" on.

## Gotchas hit during the move

- **Copying Render's env copies Render's `MEILI_HOST`** (`meilisearch-6fmu:10000`), which doesn't
  exist here. Search then falls back to Postgres without any error.
- **A worker with no `DATABASE_URL` doesn't fail.** It silently uses a local SQLite file
  (`src/db/connection.js`) and logs `claim failed: near "'60 minutes'": syntax error`.
- **Coolify domain changes need a redeploy.** Until then Traefik serves `TRAEFIK DEFAULT CERT`.
- **Docker-published ports bypass the host firewall.** `bootstrap-vps.sh BLOCK_PORTS=1` filters
  them in `DOCKER-USER` and survives reboots through `block-coolify-ports.service`.
- The Heroku role allows 200 connections (`rolconnlimit`), not the 40 older docs mention.

## Still to do at cutover

1. Point the board app and the extension at `https://board.fastapply.co`.
2. Watch it for a day: Telegram alerts, `index_dirty_at` backlog near 0, no 5xx.
3. Suspend Render web + Meilisearch. After a week, delete them **and the `meili-data` disk**. A
   suspended disk still bills.
4. Once the VPS crawl is confirmed, stop the Mac crawl fleet (`scripts/launch-local-crawlers.sh`).

**Before the first start, seed NAV's resume point** from the laptop's last walk, so the first run
reads only what changed instead of the whole log since 2023 (hours). The laptop keeps it in
`out/norway-nav.jsonl.state.json` (`next`):

```sql
INSERT INTO ingest_cursor (source, shard, cursor, done)
VALUES ('nav', 'main', jsonb_build_object('next', '<state.json next>')::text, false)
ON CONFLICT (source, shard) DO NOTHING;
```
