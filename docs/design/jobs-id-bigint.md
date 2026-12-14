# Moving `jobs.id` to 64-bit

**Status (2026-12-14):** option A is built and ready to run (migrations/0028, scripts/jobs-id-bigint.js, the remaining 32-bit job-id casts fixed). Nothing has been run on production yet.

**Headroom:** after #199 (2026-12-10) the 32-bit sequence draws ~120-170k ids/day. On 2026-12-14 it stood at 2,098,428,018, with about 49M left: roughly a year. The 6-9 Dec burst (~100M ids) came before #199.

**Option C is done:** on 2026-12-14 the owner had every removed job hard-deleted (the delete was still running when this was written) (scripts/delete-removed-jobs.js, scripts/delete-unsupported-companies.js), about 16.7M rows. The table now holds only the ~6.6M live jobs, which makes option A's backfill about 3.5x smaller.

## Runbook (option A, no downtime)
Run each step from the worker container (`docker exec` into e63sclwhs9skswynb1l1mpzt) or over the tunnel, with `<host>` = the database host the script prints:

| # | Command | Lock | Time (6.6M rows) | Undo |
|---|---|---|---|---|
| 1 | `npm run db:migrate` (applies 0028) | moments | seconds | drop trigger, function, column (in the file) |
| 2 | `node scripts/jobs-id-bigint.js backfill --confirm=<host>` | row locks per batch | ~30-60 min | none needed |
| 3 | `... indexes --confirm=<host>` | none (`CONCURRENTLY`) | ~5-15 min | `DROP INDEX CONCURRENTLY` |
| 4 | `... validate --confirm=<host>` | allows reads and writes | a few min | drop the check |
| 5 | `... swap --confirm=<host>` | ACCESS EXCLUSIVE, under a second (5s lock_timeout) | seconds | see below |
| 6 | `... cleanup --confirm=<host>` | moments | seconds | — |

- `status` (read only) shows where things stand at any point. Each step refuses to run before the one it needs.
- **After step 2,** run `VACUUM (ANALYZE) jobs`: the backfill leaves a dead version of each row.
- **Undoing the swap** before cleanup: in one transaction, run the same renames in reverse, putting `jobs_pkey` back on `id_int`.
- **Step 1 alone is harmless:** new rows simply get an extra copy of their id. The backfill can start any time after it.

**Outside this database:**
- FastApply stores job ids. Its column must hold values above 2,147,483,647 before our sequence passes that, in about a year. If it is `integer`, it needs the same change.
- Meilisearch ids are numbers and need nothing.

## Facts (prod, 2026-12-10)
| | |
|---|---|
| Postgres | 18.6 |
| `jobs` | 22.7M rows (6.5M live), heap 25 GB, total 105 GB, **31 indexes** (16 GB) |
| `jobs.id` | `integer`, `jobs_id_seq` `integer`, max 2,147,483,647, at 2,097,8xx,xxx |
| What references `jobs.id` | no foreign keys, no views; two indexes: `jobs_pkey (id)`, `idx_jobs_desc_backfill (ats, id) WHERE removed_at IS NULL AND description IS NULL` |
| Triggers | `trig_jobs_search` and `trig_jobs_index_dirty` run `BEFORE INSERT OR UPDATE` on **every** update. The other two are column-scoped. |
| Outside the database | the search index and FastApply store job ids. The values don't change, only the type. |

## The trap in the application: node-pg returns `int8` as a string
After the change, every `id` read through node-pg arrives as `"2097533124"` instead of `2097533124`, and the API would serve string ids. The fix is one global parser in `src/db/connection.js`, **deployed before the swap**:

```js
types.setTypeParser(20, (v) => { const n = Number(v); return Number.isSafeInteger(n) ? n : v; });
```

It also changes today's other `int8` results from strings to numbers:
- `count(*)` without a cast: `demand-crawl`, `quality-report`, `jobs.js`. These all do arithmetic or comparisons, so they work the same.
- `salary_*_annual`: the API already wraps these in `Number()`.

Ship this alone first and watch one day of logs and API responses.

## Options

### A. Online column swap (no downtime; recommended if downtime is not acceptable)
1. **Migration 0024 (prepare).** Each step is fast:
   - `ALTER SEQUENCE jobs_id_seq AS bigint`
   - add nullable `id_big bigint`
   - add a `BEFORE INSERT` trigger that sets `NEW.id_big := NEW.id`
2. **Backfill** `id_big = id` in id ranges (`scripts/jobs-id-bigint.js backfill`), paced and resumable.
   - **Cost:** every one of 22.7M rows gets a new version. With 31 indexes, most updates can't be HOT, so expect heavy WAL (tens of GB), index bloat and some hours of paced work. `trig_jobs_search` recomputes `search_vector` per row (CPU).
   - The index-dirty trigger does not fire, because no watched column changes. Search is unaffected.
3. **Build indexes with `CREATE … CONCURRENTLY`:**
   - `jobs_id_big_key UNIQUE (id_big)`
   - `(ats, id_big)` partial, to replace `idx_jobs_desc_backfill`
4. **Prove no nulls without a long lock:**
   - `ADD CONSTRAINT jobs_id_big_nn CHECK (id_big IS NOT NULL) NOT VALID`
   - then `VALIDATE CONSTRAINT`, which takes a lock that allows reads and writes
5. **Swap in one short transaction** (`scripts/jobs-id-bigint.js swap`, `lock_timeout` 5s; it refuses unless steps 2–4 are complete):
   - `SET NOT NULL` on `id_big`. This is instant, because of the validated check.
   - drop `jobs_pkey`
   - rename `id` → `id_int` and `id_big` → `id`
   - `ADD PRIMARY KEY USING INDEX jobs_id_big_key`
   - move the sequence default and `OWNED BY` to the new `id`
   - `id_int` `DROP NOT NULL`, so inserts still work
   - drop the sync trigger and the check
6. **Later:**
   - drop `id_int` (catalog only) and the old backfill index
   - `REINDEX CONCURRENTLY` the indexes bloated by step 2, one at a time

### B. One `ALTER TABLE jobs ALTER COLUMN id TYPE bigint` in a maintenance window
- Simplest, with no bloat: it rewrites the table and rebuilds all 31 indexes fresh.
- **Holds `ACCESS EXCLUSIVE` for the whole rewrite:** no reads, crawls or API job lookups. For 105 GB that's likely 30–90+ minutes. We can't measure it without a copy of the table.
- Search (Meilisearch) keeps answering. Job detail pages and every crawl wait.

### C. Shrink first (either option)
16.2M of the 22.7M rows are removed jobs kept as history, because of the "retire, not delete" rule. Archiving removed rows older than, say, 90 days to a `jobs_archive` table first would:
- cut A's backfill and B's downtime by about 70%
- make every index smaller

This changes the retention policy, so it's the owner's decision.

## Recommendation
1. Ship the `int8` parser now, on its own.
2. Decide on C (archive old removed rows).
3. Then run B in a scheduled low-traffic window if an hour of job-detail and crawl downtime is acceptable. Otherwise run A over a night or two, with pacing.

Either way, it should happen within the next ~6 months, well before the headroom gets tight.

## Code that must change with it
A 64-bit column alone does not help if queries still bind job ids as 32-bit. Once ids pass 2^31, `$1::int[]` raises "integer out of range". There are 37 `::int[]` casts in `src/` and `scripts/`. The ones that bind **job** ids (2026-12-10) are:
- `src/tasks/meili-sync.js:117`: `WHERE id = ANY($1::int[])`, the search sync. **Must change.**
- `src/tasks/apply-enrichments.js`: `unnest($1::int[], …)` (on the `feat/apply-enrichments` branch)
- one-off scripts: `requeue-*.js` (5) and `dedup-ats-duplicates.js`

Switch these to `::bigint[]` in the same PR as the parser. `bigint[]` accepts today's values, so this is safe to ship before the swap.

**Done 2026-12-14:** board-merge (4 statements), sandbox-check's cursor, and backfill-comeet-desc's start value. test/jobs-id-bigint.test.js pins them. The other casts bind company, employer or board ids, which are separate sequences that are nowhere near the limit.

## Afterwards
- Re-check `SELECT last_value FROM jobs_id_seq`.
- Grep for new `::int` casts on job ids in review from then on.
