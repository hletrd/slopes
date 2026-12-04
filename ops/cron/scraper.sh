#!/bin/sh
# Refreshes the webcam catalog on the web server. GitHub's scheduled runs fired only once or twice a day.
# The whole script is one function so that `git reset` replacing this file cannot change it mid-run.
main() {
  set -eu
  base=${SLOPES_CRON_HOME:-/home/ubuntu/slopes-cron}
  web=${SLOPES_WEB_ROOT:-/var/www/ski}
  cd "$base/repo"
  git fetch -q origin master
  git reset -q --hard origin/master
  "$base/venv/bin/python" .github/scripts/webcam_scraper.py
  python3 -c 'import json, sys; json.load(open(sys.argv[1]))' links.json
  for file in links.json sitemap.xml videos+ld.json; do
    install -m 644 "$file" "$web/.$file.tmp"
    mv "$web/.$file.tmp" "$web/$file"
  done
}
main "$@"
exit
