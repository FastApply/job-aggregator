# Ingestion on the server, keeping only what we need

Status: **proposed** (2026-12-04). Phase 0, last step. Needs sign-off on the open decisions at the end.

## Why

Pulls, mapping, discovery and promotion run from cron on one laptop:

- **Runs are skipped when the laptop sleeps.** Battery and closed-lid sleeps, plus tunnel drops, skipped runs on Nov 16, 19, 21–23, 25, 27 and 28. A skipped cycle looks like "nothing new" and gets blamed on a source.
- **Local staging is 188 GB.** `jobs` takes 107 GB of it and is mostly a copy of production. `agg_raw` takes 80 GB of source payloads.
- **Bus factor of one.** Until PR #151 the Nordic pipeline existed only on this disk.

The constraint, in the owner's words: *take only what we need or do not have yet*. That rule is why staging was kept local instead of pulling everything into production. It stays. What changes is where it runs, and that the rule is applied **when data arrives**, not by keeping a full local copy to compare against.

## What we actually need: measured

On 2026-12-04 I took a 40,000-row sample per source from `agg_raw`, parsed each posting URL with `scripts/lib/board-from-url.js`, and checked the board against production's active `companies`:

| source | rows held | board already crawled by prod | new board | no crawlable board (`direct`) |
|---|---:|---:|---:|---:|
| aiapply | 3.74M | 74.6% | 1.3% | 24.1% |
| sprout | 4.03M | 62.3% | 1.8% | 35.9% |
| wonsulting | 3.44M | 57.6% | 2.9% | 39.4% |
| liftmycv | 1.45M | 95.5% | 4.5% | 0% |
| jobloo | 1.26M | 74.2% | 22.6% | 3.2% |
| trueup | 0.39M | 58.3% | 1.8% | 39.9% |
| hirelayer | 0.04M | 78.1% | 2.6% | 19.2% |
| platsbanken | 0.14M | 18.5% | 4.7% | 76.8% |

For the large sources, **58–96% of every pull is already crawled by production from the employer's own board**. Storing those payloads gains nothing, because the crawler holds a fresher copy. What we need from a pull:

1. **New boards.** These are the discovery value. Production's crawler takes it from there.
2. **`direct` postings.** These have no board we can crawl. They are the only source of those jobs, and also the unverifiable rows that Phase 1 has to handle.
3. A tiny **seen** record for everything, for de-duplication and as a "how many sources list this job" signal.

Two parser gaps show up in the sample and must be closed before the gate below is used:

- **Workable:** `jobs.workable.com/view/...` links name no board, so 100% look like a new board.
- **Simplify:** links point to `simplify.jobs`. Today they map through `simplify_employer_platform`.

## Design

### The gate (applied at write time)

Every pulled posting goes through one function, `gate(source, posting)`:

```
board = boardFromUrl(posting.url)
if board and prodBoards.has(board.ats, board.slug):  -> seen only (no payload)
elif board:                                          -> keep payload, reason='new_board'
else:                                                -> keep payload, reason='direct'
```

- **`prodBoards`** is an in-memory set of production's `(ats, lower(slug))` for active boards, about 420k keys. It is refreshed hourly, so the gate costs no database round trip per posting.
- **One library** (`src/ingest/gate.js`), used by every puller. This replaces the per-source "have we got it" logic scattered across `agg_have` and the mappers.

### Storage: database `ingest` on the VPS Postgres

```sql
ingest_seen (source, ext_id, posting_key, board_key, payload_hash, first_seen_at, last_seen_at)  -- small, every posting
ingest_raw  (source, ext_id, reason, payload jsonb, first_fetched_at, mapped_at)              -- need-to-keep only
```

- **A separate database, not a schema inside production's.** It keeps production's backup (84 GB dump, already near its time limit) and its vacuum and cache pressure unaffected.
- **Payloads are deleted 14 days after `mapped_at`; the hash stays.** A posting that comes back unchanged is recognised by hash and not stored again.
- **Expected size:** roughly a quarter to a third of today's `agg_raw` volume, emptied on a rolling basis. A few GB, not 188.

### Mapping writes straight to production, with no local copy

- **`new_board` → a `companies` row in production** with `origin=<source>`, `status='active'` and `last_synced_at` NULL. The production crawler crawls it within the hour. This removes today's "crawl new boards locally, then promote" step.
- **`direct` → a `jobs` row** using the same rules `promote-missing-to-prod.js` applies today (URL dedupe, sandbox guard, freshness guard). See decision (a).
- **Logos and websites** (agg-logos, domain-logos) read `ingest_raw` and `ingest_seen` instead of the local `agg_raw`.

### Where it runs

- **A new Coolify app, `ingest`,** on branch `main`. Its entrypoint is a scheduler, like `render-worker.js`, holding the pull, map and Nordic loops. It is isolated from the worker, so a pull that blows its memory or gets blocked cannot stall search sync or crawling.
- **Credential-free sources move to the server:** Sprout (id walk), LiftMyCV, Platsbanken, NAV, Työmarkkinatori, TheHub, Truly Remote, AllSCM and Simplify (key).
- **Logged-in sources stay on the laptop for now:** aiapply, Wonsulting, TrueUp, Resumly and Jobloo, because their cookies are refreshed by hand. They write through the same gate to the server's `ingest` database over the existing tunnel, so the laptop holds no data and a missed run loses nothing that already landed.
- **IP:** pulls share the VPS's IP with the crawler. The sources are aggregators, not ATSs, and each keeps its own pacing. If one blocks the VPS, only that source fails. (Workable already blocks the VPS's IPv4 and is read over IPv6.)

## Rollout

Each step has an exit check before the next starts:

1. **Gate and `ingest` database.**
   - The gate library and its tests; the two parser gaps closed.
   - Migration for the `ingest` database.
   - Replay a day of local `agg_raw` through the gate.
   - *Exit:* the measured shares above are reproduced.
2. **Nordic cycle on the server.**
   - Run in parallel with the laptop for a week.
   - *Exit:* boards discovered per day within ±10% of the laptop's.
3. **Credential-free pulls on the server.**
   - *Exit:* a week without a missed run.
4. **Logged-in pulls write to the server.**
   - The laptop keeps nothing.
5. **Retire local staging.**
   - Stop `promote-cycle` and the local discovery crawl.
   - Archive `jobs_local` (dump to R2 for 30 days, then drop).
   - This frees 188 GB on the laptop.

## Decisions needed

- **(a) `direct` postings.** About 17% of live jobs are `direct`, and no crawler re-checks them. **Recommendation:** keep promoting them as today, but only once Phase 1's re-check exists (a link check within 7 days, removed if unverifiable). Until then, the server pipeline stores them in `ingest_raw` without promoting them. Today's laptop promotion continues meanwhile.
- **(b) A separate `ingest` database on the same Postgres** rather than a schema inside production's. **Recommended.** Open question: which databases Coolify's nightly backup includes, to confirm `ingest` can be excluded.
- **(c) A new Coolify app `ingest`** rather than scheduled tasks on the worker. **Recommended**, for isolation. It costs one more container with about 1–2 GB of memory on a 64 GB box.
