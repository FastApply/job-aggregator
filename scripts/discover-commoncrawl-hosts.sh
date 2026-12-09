#!/usr/bin/env bash
# Pull every hostname under the subdomain-style ATS zones out of a Common Crawl host-level web
# graph, as raw material for scripts/build-slugs-from-hosts.js.
#
# WHY. Each of these platforms gives every tenant its own subdomain ({slug}.breezy.hr,
# {slug}.recruitee.com, ...). Common Crawl's host graph lists every hostname its crawlers have
# seen — hundreds of millions — so one pass over its vertices file enumerates every tenant on
# every one of these platforms at once, for free, without a single request to the vendors.
# The graph is refreshed quarterly; hosts in it may be dead, so the boards are PROBED before
# anything is written (import-fleet-slugs.js PROBE=1).
#
# Vertices lines are "<id>\t<reversed host>", sorted, e.g. "hr.breezy.acme" for acme.breezy.hr.
#
#   bash scripts/discover-commoncrawl-hosts.sh [graph-id] [out-dir]
#   graph-id  default cc-main-2026-jul-aug-sep — see https://commoncrawl.org/web-graphs
#   out-dir   default ./out/cc-hosts ; writes hosts.txt (one reversed host per line)
#
# ~1.9 GB download, streamed; nothing is kept but the matches. PARALLEL (default 4) parts at once.
set -euo pipefail
GRAPH="${1:-cc-main-2026-jul-aug-sep}"
OUT="${2:-out/cc-hosts}"
PARALLEL="${PARALLEL:-4}"
BASE="https://data.commoncrawl.org"
mkdir -p "$OUT/parts"

# Reversed-zone prefixes. Keep in step with the ZONES table in build-slugs-from-hosts.js.
PATTERN='^[0-9]+\t(hr\.breezy\.|com\.bamboohr\.|com\.recruitee\.|com\.teamtailor\.|com\.pinpointhq\.|com\.applytojob\.|com\.personio\.jobs\.|de\.personio\.jobs\.|com\.myworkdayjobs\.|com\.icims\.|com\.zohorecruit\.|in\.zohorecruit\.|eu\.zohorecruit\.|au\.com\.zohorecruit\.|net\.taleo\.|com\.oraclecloud\.|io\.softgarden\.|com\.ashbyhq\.|io\.greenhouse\.|co\.lever\.|com\.workable\.|com\.smartrecruiters\.|com\.jobvite\.)'

curl -sf "$BASE/projects/hyperlinkgraph/$GRAPH/host/$GRAPH-host-vertices.paths.gz" | gunzip > "$OUT/paths.txt"
echo "$(wc -l < "$OUT/paths.txt") vertex parts for $GRAPH -> $OUT"

one() { # path
  local p="$1" name; name=$(basename "$p" .txt.gz)
  [ -s "$OUT/parts/$name.done" ] && return 0
  curl -sf --retry 3 "$BASE/$p" | gunzip | grep -E "$PATTERN" | cut -f2 > "$OUT/parts/$name.txt" || true
  echo "$(wc -l < "$OUT/parts/$name.txt")" > "$OUT/parts/$name.done"
  echo "  $name: $(cat "$OUT/parts/$name.done") hosts"
}
export -f one; export OUT BASE PATTERN
xargs -P "$PARALLEL" -I{} bash -c 'one "$@"' _ {} < "$OUT/paths.txt"

cat "$OUT"/parts/*.txt | sort -u > "$OUT/hosts.txt"
echo "total: $(wc -l < "$OUT/hosts.txt") hosts -> $OUT/hosts.txt"
echo "Next: node scripts/build-slugs-from-hosts.js $OUT/hosts.txt $OUT/slugs.json"
