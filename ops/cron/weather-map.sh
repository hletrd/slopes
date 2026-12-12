#!/bin/sh
# Refreshes the weather map grids in $web/weather-map-data every five minutes: the latest observation analysis, then
# the short-range forecast, which only does work when KMA has published a new run (every three hours).
# The whole script is one function so that `git reset` replacing this file cannot change it mid-run.
main() {
  set -eu
  base=${SLOPES_CRON_HOME:-/home/ubuntu/slopes-cron}
  web=${SLOPES_WEB_ROOT:-/var/www/ski}
  KMA_API_KEY=$(cat "$base/secrets/kma_api_key")
  export KMA_API_KEY
  script="$base/repo/.github/scripts/fetch_weather_map.py"
  # One failing half must not hold back the other.
  "$base/venv/bin/python" "$script" --obs --out "$web/weather-map-data" || echo "weather map observations failed" >&2
  "$base/venv/bin/python" "$script" --out "$web/weather-map-data" --work "$base/weather/map-frames" --budget 200
}
main "$@"
exit
