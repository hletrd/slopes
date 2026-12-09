#!/bin/sh
# The jobs run from a clone of the public repository; the scraper resets it to origin/master every hour.
set -eu
repo=/srv/slopes-cron/repo
# The directory is a bind mount, so the clone goes into it while it is still empty.
[ -d "$repo/.git" ] || git clone -q --depth 1 https://github.com/hletrd/slopes.git "$repo"
exec supercronic -passthrough-logs /etc/slopes-crontab
