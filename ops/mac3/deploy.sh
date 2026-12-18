#!/usr/bin/env bash
# Deploy the ski.atik.kr stack from this repository to Mac mini #3 and reload the edge nginx.
#   ops/mac3/deploy.sh            # sync files, rebuild changed images, restart changed containers
# Secrets and data stay on mac3 and are never synced: config.json, secrets/, acme/, www/, cron-data/.
set -euo pipefail
cd "$(dirname "$0")/../.."
HOST=${SLOPES_HOST:-mac3}
DEST=flash-shared/slopes-relay
rsync -a --delete --exclude node_modules --exclude __pycache__ --exclude config.json --exclude '*.test.mjs' --exclude fixtures \
  relay/ "$HOST:$DEST/relay/"
rsync -a vivaldi.js stream-routing.mjs timelapse-slug.mjs "$HOST:$DEST/"
rsync -a ops/mac3/compose.yaml "$HOST:$DEST/compose.yaml"
rsync -a ops/mac3/cron/ .github/scripts/requirements.txt "$HOST:$DEST/cron/"
rsync -a ops/mac3/runner/ "$HOST:$DEST/runner/"
rsync -a ops/mac3/letsencrypt.sh ops/mac3/kr.atik.slopes-le-renew.plist "$HOST:$DEST/ops/"
rsync -a ops/mac3/nginx/ski.conf "$HOST:flash-shared/minecraft-ops/nginx/conf.d/ski.conf"
ssh "$HOST" 'set -e; export PATH=/Applications/Docker.app/Contents/Resources/bin:$PATH
  cd ~/flash-shared/slopes-relay && mkdir -p www/timelapse && docker compose up -d --build --remove-orphans
  docker exec nginx nginx -t && docker exec nginx nginx -s reload
  docker compose ps --format "{{.Name}} {{.Status}}"'
