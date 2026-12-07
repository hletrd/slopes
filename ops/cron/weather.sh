#!/bin/sh
# Refreshes weather.json, weather.grid.json and preview.png every five minutes; GitHub's schedule ran about once a day.
# It works in its own directory so the hourly scraper's `git reset` in the clone cannot collide with it.
main() {
  set -eu
  base=${SLOPES_CRON_HOME:-/home/ubuntu/slopes-cron}
  web=${SLOPES_WEB_ROOT:-/var/www/ski}
  KMA_API_KEY=$(cat "$base/secrets/kma_api_key")
  OPENWEATHER_API_KEY=$(cat "$base/secrets/openweather_api_key")
  export KMA_API_KEY OPENWEATHER_API_KEY
  mkdir -p "$base/weather"
  cd "$base/weather"
  # The previous files cover temporary source outages, as in the workflow.
  cp "$web/links.json" links.json
  for file in weather.json weather.grid.json; do
    if [ -f "$web/$file" ]; then cp "$web/$file" "$file"; else rm -f "$file"; fi
  done
  "$base/venv/bin/python" "$base/repo/.github/scripts/fetch_weather_data.py"
  python3 -c 'import json, sys; json.load(open(sys.argv[1]))' weather.json
  if [ -f weather.grid.json ]; then
    python3 -c 'import json, sys; json.load(open(sys.argv[1]))' weather.grid.json
  fi
  for file in weather.json weather.grid.json preview.png; do
    [ -f "$file" ] || continue
    install -m 644 "$file" "$web/.$file.tmp"
    mv "$web/.$file.tmp" "$web/$file"
  done
}
main "$@"
exit
