# Running the crawl fleet on your own machine

This sets up an independent copy: your own Postgres, your own crawlers, your own jobs. It talks to
no shared database and competes with nobody, so you can run it alongside the existing fleet.

**You do not need a copy of anyone's jobs table.** A jobs export is ~450MB without descriptions
(3-5GB with them) and starts going stale the moment it is written. What you need is the **board
list** — ~4MB — and your own crawlers fetch every one of those jobs live, from the employers' own
job boards, in a few hours.

Verified end to end on 2026-09-18: an empty database, seeded, produced 4,223 real jobs from 123
Greenhouse boards in 90 seconds.

---

## 1. What to ask for

| item | size | why |
|---|---|---|
| `companies-seed-YYYYMMDD.csv.gz` | ~4MB | the boards to crawl — see §3. Ask whoever runs the fleet to send it |

That is all. No credentials are needed for crawling: every board this fleet reads is public.

## 2. Prerequisites

```bash
node --version          # 20+
postgres --version      # 14+ (this fleet runs on 18)
git clone <repo> && cd job-aggregator && npm install
```

Create the database and the schema:

```bash
createdb jobs_local
cat > .env <<'EOF'
DATABASE_URL=postgres://YOURUSER@localhost:5432/jobs_local
NODE_ENV=development
PG_POOL_MAX=2
PG_STATEMENT_TIMEOUT=15000
SYNC_ABSENCE_REMOVAL=1
SYNC_ABSENT_LIMIT=3
EOF
npm run migrate          # CREATE TABLE/INDEX IF NOT EXISTS only — safe to re-run
```

Leave `MEILI_HOST`, `API_SECRET` and every proxy key **unset**. Search is not needed to crawl, and
an empty `API_SECRET` leaves the local API open, which is what you want on a laptop.

> **`PROXY_DISABLED=1` matters.** If `IPROYAL_PROXY_*` keys are ever present in `.env`, the crawler
> routes every request through that proxy — and that account is dead, so **every fetch fails with
> "fetch failed"** while the crawler reports errors with no explanation. Cost me 177 failed boards
> before I spotted it. `scripts/launch-clone-localdb.sh` sets the flag for you; add it by hand if
> you run `crawl-companies-local.js` directly.

## 3. Seed the boards

The fleet does not discover work on its own: `claimBatch()` selects from `companies`, so on an empty
database all 28 crawlers start, find nothing, and idle — looking exactly like they are working.

```bash
node scripts/seed-companies.js companies-seed-20260918.csv.gz
```

Re-running is safe (rows are keyed on `career_url`, which is UNIQUE). Seeded boards get
`last_synced_at = NULL`, and the claim query orders `NULLS FIRST`, so they are crawled first.

To produce that file from a machine that already has the data:

```bash
bash scripts/export-companies-seed.sh      # -> companies-seed-YYYYMMDD.csv.gz
```

## 4. Start the fleet

```bash
bash scripts/launch-clone-localdb.sh       # 28 crawlers, 2 pruners, the description backfills
pgrep -fl crawl-companies-local.js | wc -l # expect ~56 (a wrapper + a node process each)
```

Sizing note from the launcher: 28 workers x CONCURRENCY=3 is ~84 concurrent sockets and
28 x PG_POOL_MAX=2 = 56 Postgres connections against `max_connections=100`. On a smaller machine,
lower it: `CONC=1 bash scripts/launch-clone-localdb.sh`.

## 5. Check it is actually producing

```bash
tail -f /tmp/clone/crawl-greenhouse-1.log          # "+batch ... jobs added N | errors 0"
psql jobs_local -c "SELECT count(*) FROM jobs WHERE removed_at IS NULL;"
psql jobs_local -c "SELECT count(*) FROM companies WHERE last_synced_at > now() - interval '1 hour';"
```

Within an hour you should see tens of thousands of boards synced and jobs climbing steadily. If
`errors` climbs while `jobs added` stays at 0, it is almost always the proxy trap in §2.

## 6. Keep it alive

The fleet is a set of background processes. It stops when the machine sleeps, and nothing restarts
it if the OS kills it under memory pressure — that happened here on 2026-09-17 and went unnoticed
for 21 hours.

- **On reboot:** `ops/launchd/co.fastapply.crawl-fleet.plist` starts it at login on macOS. Copy it
  to `~/Library/LaunchAgents/`, fix the paths inside, then
  `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/co.fastapply.crawl-fleet.plist`.
- **While running:** re-run `scripts/launch-clone-localdb.sh` — it is idempotent and starts only
  what is missing. A cron entry every 15 minutes is enough.
- **Sleep:** `caffeinate -s` or disable sleep, or the fleet stops whenever the lid closes.

## What this gives you

Jobs, current, in your own Postgres — the same rows the shared fleet holds, fetched independently.
Not included: the search index (Meilisearch is a private service), the aggregator pulls (they need
per-platform credentials), and promotion to production (deliberately, that writes to the live
database).
