#!/usr/bin/env bash
# Load a board CSV (company_name,ats,ats_slug,career_url,domain,status — what import-fleet-slugs.js
# OUT_CSV writes) into a database, skipping every board it already holds.
#
# WHY NOT seed-companies.js. That script only skips an exact career_url match and stamps
# origin=seed_import. Seeding 21,043 boards into the VPS on 2026-09-29 that way created 103 rows
# duplicating a board already held under another URL spelling; the crawler had fetched jobs for 95
# of them before they were found, and they had to be retired by hand. Here the dedupe is an
# anti-join on (ats, lower(ats_slug)) inside the database, in one transaction, before any insert.
#
#   DRY=1 bash scripts/load-boards-csv.sh boards.csv commoncrawl     # count only, rolls back
#   DATABASE_URL="$(cat ~/.fastapply-database-url)" bash scripts/load-boards-csv.sh boards.csv commoncrawl
#
# Args: CSV path, origin tag (stored on every row so one batch can be found or undone later).
set -euo pipefail
CSV="${1:?csv path}"; ORIGIN="${2:?origin tag}"
DB="${DATABASE_URL:-postgres://codev@localhost:5432/jobs_local}"
END=$([ "${DRY:-0}" = "1" ] && echo rollback || echo commit)
echo "target: $(echo "$DB" | sed -E "s#//[^@]*@#//…@#") | origin: $ORIGIN | $END"

psql "$DB" -X -v ON_ERROR_STOP=1 -v origin="$ORIGIN" <<SQL
begin;
create temp table incoming (company_name text, ats text, ats_slug text, career_url text, domain text, status text);
\copy incoming from '$CSV' csv header
create temp table held as
  select distinct ats, lower(ats_slug) s from companies where ats_slug is not null;
create temp table todo as
  select distinct on (i.ats, lower(i.ats_slug)) i.*
    from incoming i
    left join held h on h.ats = i.ats and h.s = lower(i.ats_slug)
   where h.ats is null and i.ats_slug <> ''
   order by i.ats, lower(i.ats_slug);
select (select count(*) from incoming) as in_csv,
       (select count(*) from incoming) - (select count(*) from todo) as already_held,
       (select count(*) from todo) as to_insert;
insert into companies (company_name, ats, ats_slug, career_url, domain, status, origin,
                       last_synced_at, created_at, updated_at)
select coalesce(nullif(company_name, ''), ats_slug), ats, ats_slug, career_url,
       coalesce(nullif(domain, ''), ats_slug), 'active', :'origin', null, now(), now()
  from todo
on conflict (career_url) do nothing;
$END;
SQL
