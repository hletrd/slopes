#!/usr/bin/env bash
# Issue or renew the ski.atik.kr certificate with Cloudflare DNS-01, install it for slopes-nginx and reload it.
# Runs weekly from the host crontab (ops/spark/README.md).
#   ~/slopes/ops/letsencrypt.sh            # renew when due
#   FORCE=1 ~/slopes/ops/letsencrypt.sh    # renew now
set -euo pipefail
DOMAIN=ski.atik.kr
BASE="$HOME/slopes"
ACME="$BASE/acme"     # cloudflare.ini (mode 600) and the certbot state
force=()
[[ "${FORCE:-0}" == 1 ]] && force=(--force-renewal)
docker run --rm -v "$ACME/letsencrypt:/etc/letsencrypt" -v "$ACME/cloudflare.ini:/cloudflare.ini:ro" \
  certbot/dns-cloudflare:latest certonly --dns-cloudflare --dns-cloudflare-credentials /cloudflare.ini \
  --dns-cloudflare-propagation-seconds 30 -d "$DOMAIN" --register-unsafely-without-email --agree-tos \
  --non-interactive --keep-until-expiring ${force[@]+"${force[@]}"}
live="$ACME/letsencrypt/live/$DOMAIN"
mkdir -p "$BASE/certs"
# The nginx master reads the key as root before dropping privileges, so 600 is enough.
sudo install -m 644 "$live/fullchain.pem" "$BASE/certs/$DOMAIN.crt"
sudo install -m 600 "$live/privkey.pem" "$BASE/certs/$DOMAIN.key"
openssl x509 -in "$BASE/certs/$DOMAIN.crt" -noout -subject -enddate
if docker exec slopes-nginx nginx -t >/dev/null 2>&1; then docker exec slopes-nginx nginx -s reload; echo "nginx reloaded"; fi
