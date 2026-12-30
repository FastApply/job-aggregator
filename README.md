# job-aggregator

A job board backend: crawls applicant-tracking systems (ATS) directly, normalises what it finds
into one schema, and serves it through a search API. ~5.1M live jobs across ~88k companies as of
2026-08-29.

The corpus comes from **talking to ATS APIs directly** — Greenhouse, Workday, Lever, Ashby,
Jobvite and ~20 more — not from scraping search engines or paying a scraping service. That is why
it is large and costs nothing per job.

---

## Layout

```
src/
  adapters/       one module per ATS. Each exports fetchJobs(slug) -> { jobs, meta }
  api/            Express routes, auth middleware, the search endpoint
  db/             connection, schema/migrations, repositories
  tasks/          long-running work: description backfill, dead-job pruning, Meili sync
  utils/          shared helpers (location resolution, URL parsers, proxy, logging)
scripts/          operational tooling — see scripts/README.md
data/             seed company lists (input files, not runtime state)
docs/             design notes
```

**Taking this over?** Work through `HANDOVER.md` — a verification checklist with the expected
values, built around the fact that most failures here are silent.

**Start with `scripts/README.md`.** It documents what runs where, how to start it, and the
operational rules that are not obvious from the code.

---

## Where it runs

Production is a netcup VPS managed by Coolify (`https://coolify.fastapply.co`). Heroku and Render
are no longer used. The runbook is `deploy/coolify/README.md`.

| piece | where | branch |
|---|---|---|
| API (`node src/web.js`) | Coolify service *web*, `https://board.fastapply.co` | `main` |
| Worker (`node scripts/render-worker.js`) | Coolify service *worker* (crawl, index sync, pruning) | `main` |
| Crawler (one process per platform) | Coolify service *crawler* | `main` |
| Pulls, discovery, promote-to-prod | the maintainer's laptop (cron), against local staging `jobs_local` | `main` |
| Postgres 18, Meilisearch | Coolify, same VPS | — |

### One branch

**Everything deploys from `main`.** Until December 2026 the API and the worker ran from two
long-lived, hand-ported branches (`render-web`, `render-deploy`) that had drifted hundreds of
commits from `main`; both were merged into `main` and retired. Do not recreate per-service
branches: behaviour that must differ between services belongs in environment variables (see
`deploy/coolify/*.env.example`), not in a branch.

- Work on a feature branch and open a PR to `main`.
- **Before every deploy run `npm run preflight`**: a syntax check of every source file plus the
  full suite. GitHub Actions does not run for this org, so this local run is the gate
  (`.github/workflows/test.yml` runs the same steps if Actions is ever enabled).
- Deploys are manual, from Coolify. Auto deploy is off on worker and crawler. **Stop the worker
  before deploying it**: exactly one worker may drain the `index_dirty_at` outbox, and Coolify's
  rolling update would briefly run two.
- Schema changes are **versioned migrations** in `migrations/NNNN_name.sql`, applied before the
  deploy that needs them: `DATABASE_URL=... node scripts/db-migrate.js status | up --dry-run | up --yes`.
  Each runs with a 5s `lock_timeout` (fails fast instead of stalling `jobs`), is recorded with a
  checksum, and cannot be edited once applied. Indexes on `jobs`/`companies` must be
  `CREATE INDEX CONCURRENTLY` in a `-- migrate:no-transaction` file (`test/migrations.test.js`).
  `src/db/schema.js` is the frozen baseline: nothing new goes there (`test/schema-online.test.js`).
- **Data quality** is measured daily into `quality_daily` (worker, `QUALITY_REPORT_HOUR`; or
  `node scripts/quality-report.js`). Check it after any change to crawling or enrichment.

Two consequences worth knowing before you touch anything:

- **Pulls and promotion still run on a laptop.** When it sleeps, nothing new reaches production.
- **Meilisearch is reachable only on the VPS.** Index syncing cannot run locally.

---

## First run after cloning

The repo alone is not enough to operate this system — **credentials and two machine-local files
are not in git** and must be handed over separately.

### 1. What you need from the previous maintainer

| item | why |
|---|---|
| `.env` contents | Postgres URL, `API_SECRET`, Meili host/key, proxy keys. Nothing works without `DATABASE_URL`. |
| Coolify access (`https://coolify.fastapply.co`) | API, worker, crawler, Postgres and Meilisearch services |
| GitHub push access | this repo |

### 2. Get the API running

```bash
npm install
cp .env.example .env          # fill in DATABASE_URL and NODE_ENV=production
npm run migrate               # safe: CREATE TABLE/INDEX IF NOT EXISTS only
npm run start:web             # API on $PORT (default 3000)
```

Verify it reads real data:

```bash
curl "http://localhost:3000/health"
```

`NODE_ENV=production` is required against hosted Postgres — it enables TLS, which the VPS Postgres requires.

### 3. Take over ingestion (the part that is easy to miss)

The crawler fleet does **not** run on a server. It runs on a laptop, and it stops when that
laptop sleeps. To move it to yours:

```bash
# The launcher reads the DB URL from this cache, so the fleet does not depend on the heroku CLI.
heroku config:get DATABASE_URL -a fastapply-board > ~/.fastapply-database-url
chmod 600 ~/.fastapply-database-url

bash scripts/launch-local-crawlers.sh     # starts 11 crawlers, 2 pruners, the backfills
pgrep -fl crawl-companies-local.js        # confirm
```

**Stop the old machine's fleet before starting yours**, or both will crawl the same companies and
compete for the 40 Postgres connections.

Hourly monitoring is a cron entry, also not in git:

```bash
crontab -e
# 0 * * * * /path/to/job-aggregator/scripts/log-health.sh >/dev/null 2>&1
tail ~/job-board-health.log
```

To survive reboots the previous setup used a macOS LaunchAgent calling
`scripts/launch-local-crawlers.sh` at login; recreate that or start it by hand.

### 4. Check it is actually working

After an hour, `retired_1h` in the health log should be in the thousands and `fallbacks_1h`
should be `0`. If `retired_1h` is in the low hundreds, the fleet is not really running — the most
common cause is the machine sleeping.

### Reading data without a full setup

Everything needs `DATABASE_URL`. Most operational scripts take it inline:

```bash
DATABASE_URL="postgres://..." NODE_ENV=production node scripts/<script>.js
```

`NODE_ENV=production` matters — it enables TLS on the Postgres connection, which the VPS Postgres requires.

### Running the board against the local SQLite DB

The API does not need Postgres, Redis or Meilisearch. With `DATABASE_URL` unset it opens
`data/jobs.db`; with `API_SECRET` unset it skips auth; with `REDIS_URL` unset it skips the
(retired) queue. Meilisearch is optional — `jobsSearch.search()` returns null when the index is
unset and the query falls back to SQL, so `servedBy` in the response reads `postgres` even here.
It means "answered from the database, not the search index".

```bash
# populate data/jobs.db first — e.g. scripts/fetch-xeruit.js
env -u DATABASE_URL -u API_SECRET -u REDIS_URL PORT=3100 node src/web.js
curl 'http://localhost:3100/api/jobs?q=engineer&posted=7d&limit=5'
```

Port 3100 rather than the 3000 default, because the frontend dev server takes 3000. CORS already
allows `http://localhost:3000`, so a local frontend can point straight at it.

**Use Node 22** (`/opt/homebrew/opt/node@22/bin/node`). `better-sqlite3` 12.6.2 does not compile
against Node 26 — `npm rebuild` fails in node-gyp — so the SQLite path only works on a Node the
prebuilt binding supports. Postgres is unaffected, which is why this went unnoticed.

`/api/jobs` takes `q`, `location`, `ats` (comma list), `employment_type`, `experience_level`,
`work_mode`, `remote`, `remote_worldwide`, `visa`, `company_id`, `posted` (`Nh`/`Nd`/`Nw`/`Nm`),
`include=description`, and `limit`/`page`/`offset`. `match=title` searches job titles only and
never drops a word of a role (of, the, and, a, an, for are ignored unless quoted); with it, `must` lists up to three words or phrases the title has to hold. A request reads at most 24 roles, and ten words per role with the `must` words (six at most) counted in. A title search reads at most 1,000 matches per role (fewer past four roles), and `meta.total` counts what that read holds. Known limit: when the
search index cannot answer, the database fallback is rougher: it does not ignore accents
("developpeur" misses "Développeur"), does not join a title's words ("frontend" misses "Front End")
and, needing the words as typed for full-text search, can miss a joined spelling.
`meta.servedBy` says which answered. Counts stop at `SEARCH_COUNT_CAP` (10,000)
and say so via `meta.totalIsCapped`.

---

## How the pieces fit

**Ingestion.** `scripts/crawl-companies-local.js` claims companies that are due, calls the right
adapter, and hands the results to `jobsRepo.syncForCompany`. Adding a new ATS means writing one
adapter and registering it in `src/adapters/index.js` and `src/utils/supported-ats.js`.

**Job removal** happens two ways:
1. *At sync time* — a job missing from **3 consecutive successful syncs** is retired
   (`absent_syncs` counter, armed by `SYNC_ABSENCE_REMOVAL=1`). No HTTP, no cost.
2. *By the pruner* — `scripts/prune-dead-jobs-local.js` HTTP-checks jobs and retires the
   confirmed-dead. Workday and Oracle are checked against their JSON APIs because their pages
   return HTTP 200 for dead postings.

Removal is always **soft** (`removed_at` timestamp), never `DELETE`. The board and the search
index both read `WHERE removed_at IS NULL`.

**Freshness.** Which jobs are shown, hidden and removed: `docs/FRESHNESS.md`.

**Search.** `/api/jobs` queries Meilisearch and falls back to Postgres if the index is
unavailable. A Postgres fallback is much slower and is the failure mode that has taken the board
down before — watch `fallbacks_1h` in the health log.

**The search index** is kept current by a Postgres outbox: a trigger sets `index_dirty_at` on any
row whose indexed fields change, and `src/tasks/meili-sync.js` ships those rows every 60s.

---

## Monitoring

An hourly cron writes one line to `~/job-board-health.log` on the crawler machine:

```bash
tail ~/job-board-health.log
```

| field | what it means |
|---|---|
| `fallbacks_1h` | searches that gave up on Meilisearch and hit Postgres. **The alarm.** Sustained non-zero needs attention. |
| `absent3` | jobs about to be auto-retired. Should drift down; a steady climb means the absence signal has drifted. |
| `retired_1h` | jobs removed in the last hour. Healthy is thousands. |
| `meili[p50/p90]` | search latency. p90 in the tens of ms is normal. |

---

## Conventions worth following

**Anything that deletes rows runs in shadow mode first.** On 2026-08-25 a plausible retirement
rule looked like it would clear ~3,000,000 rows; HTTP-testing 60 of those candidates found **48
still alive**. Shipping it would have deleted ~2.5M live jobs.

**Never mass-restart the database clients.** Restarting all 11 crawlers at once pins the
40-connection Postgres limit and takes the live API down. One at a time.

**No `ORDER BY` on an unindexed column against `jobs`.** The table is ~28GB. That shape has blown
the statement timeout repeatedly — walk primary-key ranges instead.

**Comments explain *why*, especially where the obvious approach was tried and failed.** Much of
this codebase's value is in those notes; several of them exist because a plausible-looking change
caused an outage.

---

## Known issues

- `BRIGHT_DATA_API_KEY` returns HTTP 407 — `BRIGHT_DATA_API_KEY_STANDBY` works. Anything routed
  through the BrightData Web Unlocker fails silently until they are swapped.
- Workable descriptions have no working path: it IP-blocks, and the IPRoyal proxy account died
  2026-08-08.
- `taleo`, `oracle`, `oraclecloud`, `icims` and `successfactors` account for ~94% of the missing
  descriptions. They have working fetchers but no apply automation, so they are deliberately
  excluded from the backfill (`BACKFILL_NO_AUTOMATION_ATS=1` enables them).
