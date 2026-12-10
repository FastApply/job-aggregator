#!/usr/bin/env bash
# Which hosts link to our job boards, from a Common Crawl host-level web graph.
#
# WHY. Workday, Oracle, iCIMS, Taleo, Zoho and BambooHR give every employer its own board host
# (acme.wd5.myworkdayjobs.com), and an employer's own website almost always links to it ("Careers").
# The host graph records those links for hundreds of millions of hosts, so one pass finds the
# employer website behind thousands of boards for free, without a request to the employers or the
# ATS vendors (Workday rate-limits us anyway). scripts/employer-sites-from-links.js picks the
# employer's own site among the linking hosts.
#
#   bash scripts/cc-board-links.sh TARGETS [graph-id] [out-dir]
#   TARGETS   reversed board hosts, one per line, sorted (com.myworkdayjobs.wd5.acme)
#   graph-id  default cc-main-2026-jul-aug-sep (https://commoncrawl.org/web-graphs)
#   out-dir   default out/cc-links; writes target-ids.tsv, edges.tsv (from_id, to_id), from-hosts.tsv
#
# Streams ~1.9 GB of vertices twice and ~11.5 GB of edges; keeps only matches. Needs curl, gzip and
# mawk (or awk). PARALLEL (default 8) files at once. Resumable: finished parts are skipped.
set -euo pipefail
TARGETS="$1"
GRAPH="${2:-cc-main-2026-jul-aug-sep}"
OUT="${3:-out/cc-links}"
PARALLEL="${PARALLEL:-8}"
BASE="https://data.commoncrawl.org"
AWK="$(command -v mawk || command -v awk)"
mkdir -p "$OUT/v1" "$OUT/e" "$OUT/v2"

fetch() { # path -> gunzipped stream on stdout, retried
  local i
  for i in 1 2 3 4 5; do
    if curl -sf --retry 3 "$BASE/$1" | gunzip; then return 0; fi
    sleep $((i * 15))
  done
  echo "failed: $1" >&2; return 1
}
# Run one part into its own file (parallel writers never share a file); skip parts already done.
part() { # kind key-file path
  local kind="$1" keys="$2" p="$3" name dest
  name=$(basename "$p" .txt.gz); dest="$OUT/$kind/$name.tsv"
  [ -f "$dest" ] && return 0
  case "$kind" in
    v1) fetch "$p" | "$AWK" -F'\t' 'NR==FNR { t[$1] = 1; next } ($2 in t) { print }' "$keys" - > "$dest.tmp" ;;
    e)  fetch "$p" | "$AWK" -F'\t' 'NR==FNR { t[$1] = 1; next } ($2 in t) { print }' "$keys" - > "$dest.tmp" ;;
    v2) fetch "$p" | "$AWK" -F'\t' 'NR==FNR { t[$1] = 1; next } ($1 in t) { print }' "$keys" - > "$dest.tmp" ;;
  esac
  mv "$dest.tmp" "$dest"
}
export -f fetch part; export BASE AWK OUT

paths() { curl -sf "$BASE/projects/hyperlinkgraph/$GRAPH/host/$GRAPH-host-$1.paths.gz" | gunzip; }

echo "$(date -u +%T) 1/3 target ids from vertices"
paths vertices | xargs -P "$PARALLEL" -I{} bash -c 'part v1 "$0" "$1"' "$TARGETS" {}
cat "$OUT"/v1/*.tsv > "$OUT/target-ids.tsv"
cut -f1 "$OUT/target-ids.tsv" > "$OUT/target-ids.keys"
echo "$(date -u +%T)   $(wc -l < "$OUT/target-ids.tsv") of $(wc -l < "$TARGETS") targets are in the graph"

echo "$(date -u +%T) 2/3 edges into the targets"
paths edges | xargs -P "$PARALLEL" -I{} bash -c 'part e "$0" "$1"' "$OUT/target-ids.keys" {}
cat "$OUT"/e/*.tsv > "$OUT/edges.tsv"
cut -f1 "$OUT/edges.tsv" | sort -u > "$OUT/from-ids.keys"
echo "$(date -u +%T)   $(wc -l < "$OUT/edges.tsv") links from $(wc -l < "$OUT/from-ids.keys") hosts"

echo "$(date -u +%T) 3/3 names of the linking hosts"
paths vertices | xargs -P "$PARALLEL" -I{} bash -c 'part v2 "$0" "$1"' "$OUT/from-ids.keys" {}
cat "$OUT"/v2/*.tsv > "$OUT/from-hosts.tsv"
echo "$(date -u +%T) DONE $(wc -l < "$OUT/from-hosts.tsv") linking hosts named -> $OUT"
