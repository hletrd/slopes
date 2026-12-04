#!/bin/sh
# Daily camera audit: checks every camera in the published catalog and reports failures in a GitHub issue.
# The clone is refreshed hourly by scraper.sh, so this script does not reset it.
main() {
  set -eu
  base=${SLOPES_CRON_HOME:-/home/ubuntu/slopes-cron}
  export PATH="$base/node/bin:$base/venv/bin:$PATH"
  mkdir -p "$base/state"
  cd "$base/repo"
  node .github/scripts/audit_webcams.mjs --origin https://ski.atik.kr --vivaldi-relay https://ski.atik.kr \
    --output "$base/state/audit.json"
  node ops/cron/audit-issue.mjs --report "$base/state/audit.json" --secrets "${SLOPES_SECRETS:-/var/www/ski/secrets.json}"
}
main "$@"
exit
