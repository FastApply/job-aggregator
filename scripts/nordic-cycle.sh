#!/bin/bash
# Daily Nordic loop: refresh the public job-ad feeds of Sweden, Norway and Finland, add the employer
# boards behind their apply links (Teamtailor, Varbi, ReachMee, Jobylon, Visma, Recman, HR-Manager,
# Talentadore and the rest), and crawl the NEW boards locally. promote-cycle.sh (every 6h) then
# ships every board with jobs to the VPS, whose crawler keeps those boards fresh from then on.
#
#   Platsbanken   pull-aggregators-local.js SOURCES=platsbanken (agg_raw)
#   NAV (Norway)  pull-nav-feed.js, incremental        -> out/norway-nav.jsonl
#   Työmarkkinatori (Finland) pull-tyomarkkinatori.js  -> out/finland-tyomarkkinatori.jsonl
#
# The crawler runs from the main worktree (CRAWLER_REPO), which carries the Nordic adapters.
#   cron: 30 2 * * * PATH=... /Users/codev/job-aggregator/scripts/nordic-cycle.sh
set -uo pipefail
for d in /opt/homebrew/bin /usr/local/bin; do
  [ -d "$d" ] && case ":$PATH:" in *":$d:"*) ;; *) PATH="$d:$PATH" ;; esac
done
export PATH
REPO="${REPO:-$(cd "$(dirname "$0")/.." && pwd)}"
CRAWLER_REPO="${CRAWLER_REPO:-/Users/codev/job-aggregator-main}"
LOCAL_URL="${LOCAL_URL:-postgres://codev@localhost:5432/jobs_local}"
LOG="${NORDIC_LOG:-$HOME/agg-logs/nordic-cycle.log}"
LOCK="/tmp/nordic-cycle.lock"
CRAWL_ATS="teamtailor,varbi,reachmee,jobylon,visma,recman,hrmanager,talentadore,workday,smartrecruiters,greenhouse,lever,ashby,icims,oracle,zoho,personio,workable,recruitee,jobvite,successfactors"

say() { echo "$(date -u '+%F %T')  $*" >>"$LOG"; }
# a directory lock, not pgrep: a pgrep -f pattern can match the very shell that runs it
mkdir "$LOCK" 2>/dev/null || { say "skipped — a cycle is already running"; exit 0; }
trap 'rmdir "$LOCK"' EXIT
cd "$REPO" || exit 1
say "=== nordic cycle start ==="

step() { # step <label> <command...>: run, log the output's tail, keep going on failure
  local label="$1"; shift
  local tmp; tmp=$(mktemp)
  "$@" >"$tmp" 2>&1
  local rc=$?
  say "--- $label (rc=$rc)"
  grep -v '"level"' "$tmp" | tr '\r' '\n' | grep -v '^[[:space:]]*$' | tail -30 | while IFS= read -r line; do say "  $line"; done
  rm -f "$tmp"
}

step "pull platsbanken" env REFRESH=1 SOURCES=platsbanken DATABASE_URL="$LOCAL_URL" node scripts/pull-aggregators-local.js
step "pull nav" node scripts/pull-nav-feed.js out/norway-nav.jsonl
step "pull tyomarkkinatori" node scripts/pull-tyomarkkinatori.js out/finland-tyomarkkinatori.jsonl

step "discover platsbanken" env SOURCE=platsbanken APPLY=1 node scripts/discover-boards-from-urls.js
step "discover nav" env FILE=out/norway-nav.jsonl TAG=nav_norway APPLY=1 node scripts/discover-boards-from-urls.js
step "discover tyomarkkinatori" env FILE=out/finland-tyomarkkinatori.jsonl TAG=tyomarkkinatori APPLY=1 node scripts/discover-boards-from-urls.js

# only boards never crawled (STALE_MIN a year): the VPS refreshes the rest once they are promoted
step "crawl new boards" bash -c "cd '$CRAWLER_REPO' && DATABASE_URL='$LOCAL_URL' ATS='$CRAWL_ATS' CLAIM_IDS_FROM=discovered_boards \
  ONCE=1 STALE_MIN=525600 CONCURRENCY=4 BATCH=20 node scripts/crawl-companies-local.js | grep -E 'drained|batch|FATAL'"

say "=== nordic cycle end ==="
