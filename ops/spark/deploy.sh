#!/usr/bin/env bash
# Deploy the ski.atik.kr stack from this repository to DGX Spark gb10-shared-0 (ssh spark-0).
#   ops/spark/deploy.sh            # sync files, rebuild changed images, restart changed containers, reload nginx
# Secrets and data stay on the host and are never synced: config.json, secrets/, acme/, certs/, www/, cron-data/,
# runner-data/.
set -euo pipefail
cd "$(dirname "$0")/../.."
HOST=${SLOPES_HOST:-spark-0}
DEST=slopes
rsync -a --delete --exclude node_modules --exclude __pycache__ --exclude config.json --exclude '*.test.mjs' --exclude fixtures \
  relay/ "$HOST:$DEST/relay/"
rsync -a vivaldi.js stream-routing.mjs timelapse-slug.mjs "$HOST:$DEST/"
rsync -a ops/spark/compose.yaml "$HOST:$DEST/compose.yaml"
rsync -a ops/spark/nginx/ "$HOST:$DEST/nginx/"
rsync -a ops/mac3/cron/ .github/scripts/requirements.txt "$HOST:$DEST/cron/"
rsync -a ops/mac3/runner/ "$HOST:$DEST/runner/"
rsync -a ops/spark/letsencrypt.sh ops/spark/ddns.sh "$HOST:$DEST/ops/"
ssh "$HOST" 'set -e
  cd ~/slopes && docker compose up -d --build --remove-orphans
  docker exec slopes-nginx nginx -t && docker exec slopes-nginx nginx -s reload
  docker compose ps --format "{{.Name}} {{.Status}}"'
