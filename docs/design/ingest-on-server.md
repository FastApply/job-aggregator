# Ingestion on the server: find boards we do not have, store nothing

Status: **agreed** (2026-12-04). Phase 0, last step.

## Why

Pulls, mapping, discovery and promotion run from cron on one laptop. That has three costs:

- **Runs are lost when it sleeps.** Battery or lid sleep and tunnel drops skipped runs on Nov 16, 19, 21–23, 25, 27 and 28.
- **It needs 188 GB of local staging.** That is `jobs` 107 GB, mostly a copy of production, plus `agg_raw` 80 GB.
- **It has a bus factor of one.** Until PR #151, the Nordic pipeline existed only on that disk.

## The rule

**Take only what we do not have, and only from platforms we crawl.** An aggregator is used to discover employer boards; the jobs themselves always come from our own crawler reading the board. For every pulled posting:

```
board = boardFromUrl(posting.url)
if board and board.ats is a platform we crawl:
    if production already has the board  -> skip
    else                                 -> add the board to production (companies row,
                                            origin=<source>, status active); the production
                                            crawler fetches its jobs within the hour
else                                     -> leave it (platform we do not crawl)
```

Nothing is stored apart from each source's resume cursor: where a pull stopped, a few MB. No payloads and no staging copy of `jobs`.

**Platforms we do not crawl** are left alone. Which ones to add crawlers for is decided by the owner, platform by platform. Their postings are not inserted as uncrawlable `ats='direct'` rows.

## What a pull yields

Measured 2026-12-04 on a 40,000-row sample per source, against production's active boards:

| source | board already crawled (skip) | new board on a crawled platform (add) | other (leave) |
|---|---:|---:|---:|
| aiapply | 74.6% | 1.3% | 24.1% |
| sprout | 62.3% | 1.8% | 35.9% |
| wonsulting | 57.6% | 2.9% | 39.4% |
| liftmycv | 95.5% | 4.5% | 0% |
| jobloo | 74.2% | 22.6% | 3.2% |
| trueup | 58.3% | 1.8% | 39.9% |
| hirelayer | 78.1% | 2.6% | 19.2% |
| platsbanken | 18.5% | 4.7% | 76.8% |

Two link formats need parsing before the gate is used:

- **Workable:** `jobs.workable.com/view/...` names no board.
- **Simplify:** links point to `simplify.jobs` and resolve through `simplify_employer_platform`.

## Design

- **`src/ingest/gate.js`** is one function, used by every puller.
  - It keeps an in-memory set of production's `(ats, lower(slug))`, about 420k keys, refreshed hourly. Checking a posting costs no database round trip.
  - It uses `src/utils/supported-ats.js` as the list of platforms we crawl.
  - It inserts new boards in batches with `ON CONFLICT (career_url) DO NOTHING`.
- **Pull cursors** go in a small production table (`ingest_cursor`: source, shard, cursor, updated_at). The table is added by migration.
- **Where the pulls run:**
  - The sources that need no login move to a new Coolify app, `ingest` (branch `main`, a scheduler entrypoint like `render-worker.js`). They are Sprout, LiftMyCV, Platsbanken, NAV, Työmarkkinatori, TheHub, Truly Remote, AllSCM and Simplify.
  - The logged-in sources (aiapply, Wonsulting, TrueUp, Resumly, Jobloo) run the same gate from the laptop for now, because their cookies are refreshed by hand. They write boards straight to production.
- **IP:** pulls share the VPS's IP with the crawler. The sources are aggregators, not ATSs, and each keeps its own pacing, so if one blocks us, only that source fails.

## Rollout

1. **The gate:** the gate itself, its tests, the Workable and Simplify link parsing, and a migration for `ingest_cursor`.
   - *Exit check:* replaying a sample of today's `agg_raw` through the gate reproduces the table above.
2. **Nordic cycle in the `ingest` app,** in parallel with the laptop for a week.
   - *Exit check:* boards added per day within ±10% of the laptop's.
3. **The other no-login pulls in the `ingest` app.**
   - *Exit check:* a week without a missed run.
4. **The logged-in pulls on the laptop switch to the gate.**
5. **Retire local staging:** stop `promote-cycle` and the local discovery crawl, then archive `jobs_local` (dump to R2 for 30 days, then drop). This frees 188 GB.
