#!/usr/bin/env bash
# Export the board list another machine needs to run its own crawl fleet.
#
# Send THIS, not a jobs dump. The companies list is ~12MB and lets the receiving fleet fetch
# every job itself, live, from the employers' own boards — a jobs export is ~450MB without
# descriptions (3-5GB with them) and starts going stale the moment it is written.
#
#   bash scripts/export-companies-seed.sh                 # -> ./companies-seed-YYYYMMDD.csv.gz
#   OUT=/tmp/seed.csv.gz bash scripts/export-companies-seed.sh
#
# Env: DATABASE_URL (default local jobs_local), OUT, ALL=1 to include retired boards too.
set -uo pipefail
for d in /opt/homebrew/bin /usr/local/bin; do
  [ -d "$d" ] && case ":$PATH:" in *":$d:"*) ;; *) PATH="$d:$PATH" ;; esac
done
export PATH
DB="${DATABASE_URL:-postgres://codev@localhost:5432/jobs_local}"
OUT="${OUT:-companies-seed-$(date +%Y%m%d).csv.gz}"

# Only boards a crawler can actually claim: an ats and a slug are what the adapters key on.
# Retired ones are excluded by default — they failed here and would only fail there too.
WHERE="ats IS NOT NULL AND ats_slug IS NOT NULL"
[ "${ALL:-0}" = "1" ] || WHERE="$WHERE AND status = 'active'"

psql "$DB" -X -q -c "SET statement_timeout=0;
COPY (
  SELECT company_name, ats, ats_slug, career_url, domain, status
    FROM companies
   WHERE $WHERE
   ORDER BY ats, ats_slug
) TO PROGRAM 'gzip -6 > \"$OUT\"' WITH (FORMAT csv, HEADER)" || exit 1

gzip -t "$OUT" || { echo "archive is corrupt: $OUT"; exit 1; }
echo "wrote $OUT ($(du -h "$OUT" | cut -f1), $(gzip -cd "$OUT" | wc -l | tr -d ' ') lines incl. header)"
echo "Receiving end: node scripts/seed-companies.js $OUT"
