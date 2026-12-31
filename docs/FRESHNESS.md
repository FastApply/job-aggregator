# Freshness rule: which jobs the board shows

The board shows **jobs posted in the last 30 days, that a crawl has confirmed open**.

"Posted" is the source's `posted_at`, else `first_seen_at` (when the source gives no date). A date
more than a day in the future is treated as no date.

This describes what production runs: the API (`src/web.js`) and `scripts/render-worker.js`.
`src/worker.js`, still named in the `Procfile`, is not it: that worker also deletes rows by posting
age (90 days), so do not deploy it.

**Why this was written (FA-367, 2026-12-30).** A user in Melbourne was shown months-old jobs. A live
search with no date window returned the same total as `posted=60d` (2,733), not `posted=30d`
(1,938): production's limit was wider than the 30 days intended.

## The rule

| case | what happens | where |
|---|---|---|
| A search that names no date window | 30 days (`BOARD_MAX_POSTED_DAYS`) | `src/utils/board-age.js` |
| A search that asks for a window | kept, up to 180 days (`BOARD_REQUEST_MAX_POSTED_DAYS`). The web "6 months" filter and First Apply ask for 180 | same |
| A posting first met when already older than 30 days | not stored | `postedTooOld` |
| Missing from 3 successful syncs in a row (`SYNC_ABSENT_LIMIT`) | removed (`removed_at`), with `SYNC_ABSENCE_REMOVAL=1`, except the platforms in `ABSENCE_REMOVAL_SKIP_ATS` (default `workday`, so Workday is not removed this way; set it empty to skip none) | `src/db/repositories/jobs.js` |
| Its page answers 404 or 410, or says it is closed | removed (`removed_at`) | `src/tasks/dead-job-check.js` |
| No crawl has confirmed it for 7 days (`UNVERIFIED_AFTER_DAYS`) | hidden from search until seen again, with `UNVERIFIED_MARK=1` | `src/tasks/mark-unverified.js` |
| Removed more than 90 days ago | row deleted | `scripts/render-worker.js` |

In production, age alone never removes a row: an old posting that is still open is only left out of searches that
did not ask for it. `GET /api/jobs/:id` has no age limit.

Order: with no search text, newest posted first. With search text, relevance comes first and the
newer posting wins between equally relevant ones.

When the search index is unavailable and the API falls back to Postgres, results are newest first
even with search text, and a future date on an old row is not caught.

## Settings

`BOARD_MAX_POSTED_DAYS` is read by the API, the worker and the crawler, so set it to the same value
on all three (the crawler has no example file), or leave it
unset for 30. `0` turns the limit off.

## Check the live value

The total of a search with no window must equal the total of the same search with `posted=30d`
(both move as crawls run, so compare them back to back):

```bash
curl -s 'https://fastapply.co/api/board-jobs?location=Melbourne&limit=1&include=' | grep -oE '"total(IsCapped)?":[a-z0-9]*'
```

```bash
curl -s 'https://fastapply.co/api/board-jobs?location=Melbourne&limit=1&include=&posted=30d' | grep -oE '"total(IsCapped)?":[a-z0-9]*'
```

A larger first total means the limit is set wider than 30 days. If the answer says
`"totalIsCapped":true`, the totals cannot be compared: narrow the search.
