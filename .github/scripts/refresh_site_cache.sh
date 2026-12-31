#!/usr/bin/env bash
# After a deploy: has the site's nginx (ops/spark/nginx/ski.conf) fetch every published file again, so visitors get the
# new version at once and from memory. A file counts when it matches the build, since GitHub's edges can lag a little.
# The HTML and the service worker go last: a page never names files that are still old.
#   .github/scripts/refresh_site_cache.sh [dist] [https://ski.atik.kr]
set -uo pipefail
DIST=${1:-dist}
SITE=${2:-https://ski.atik.kr}
export DIST SITE

refresh() {
  local file=$1 attempt
  for attempt in 1 2 3 4 5 6; do
    curl -fsS --max-time 20 -H 'X-Slopes-Refresh: 1' "$SITE/$file" 2>/dev/null | cmp -s - "$DIST/$file" && return 0
    sleep 5
  done
  echo "still old: $file"
  return 1
}
export -f refresh

# Files nginx serves from the host's own data folder instead, and what browsers never ask for.
files() {
  (cd "$DIST" && find . -type f ! -name '*.map' ! -name '.*' | sed 's|^\./||' \
    | grep -Ev '^(links\.json|preview\.png|weather\.json|weather\.grid\.json|slope-status\.json|sitemap\.xml|videos\+ld\.json)$')
}
late='(\.html|service-worker\.js)$'
status=0
files | grep -Ev "$late" | xargs -P 8 -I{} bash -c 'refresh "$1"' _ {} || status=1
files | grep -E "$late" | xargs -P 4 -I{} bash -c 'refresh "$1"' _ {} || status=1
# The front page is asked for as "/", a name of its own in the cache.
for page in "" vinext/; do
  for attempt in 1 2 3 4 5 6; do
    curl -fsS --max-time 20 -H 'X-Slopes-Refresh: 1' "$SITE/$page" 2>/dev/null | cmp -s - "$DIST/${page}index.html" && continue 2
    sleep 5
  done
  echo "still old: /$page"
  status=1
done
exit $status
