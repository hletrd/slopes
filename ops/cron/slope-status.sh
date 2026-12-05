#!/bin/sh
# Refreshes slope-status.json from the resorts' official pages every ten minutes.
# Starting from the published file lets a resort whose site is down keep its last good data, marked as failed.
main() {
  set -eu
  base=${SLOPES_CRON_HOME:-/home/ubuntu/slopes-cron}
  web=${SLOPES_WEB_ROOT:-/var/www/ski}
  mkdir -p "$base/status"
  cd "$base/status"
  if [ -f "$web/slope-status.json" ]; then cp "$web/slope-status.json" slope-status.json; fi
  "$base/venv/bin/python" "$base/repo/.github/scripts/slope_status.py" --output slope-status.json
  python3 -c 'import json, sys; json.load(open(sys.argv[1]))' slope-status.json
  install -m 644 slope-status.json "$web/.slope-status.json.tmp"
  mv "$web/.slope-status.json.tmp" "$web/slope-status.json"
}
main "$@"
exit
