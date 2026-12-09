#!/usr/bin/env bash
# Issue or renew the ski.atik.kr certificate with Cloudflare DNS-01, install it into the edge nginx and reload it.
# DNS-01 works before ski.atik.kr points at mac3. Runs weekly from the kr.atik.slopes-le-renew launch agent.
#   ops/mac3/letsencrypt.sh            # renew when due
#   FORCE=1 ops/mac3/letsencrypt.sh    # renew now
set -euo pipefail
export PATH=/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/bin:/bin
DOMAIN=ski.atik.kr
ACME="$HOME/flash-shared/slopes-relay/acme"     # cloudflare.ini (mode 600) and the certbot state
EDGE="$HOME/flash-shared/minecraft-ops"
force=()
[[ "${FORCE:-0}" == 1 ]] && force=(--force-renewal)
docker run --rm -v "$ACME/letsencrypt:/etc/letsencrypt" -v "$ACME/cloudflare.ini:/cloudflare.ini:ro" \
  certbot/dns-cloudflare:latest certonly --dns-cloudflare --dns-cloudflare-credentials /cloudflare.ini \
  --dns-cloudflare-propagation-seconds 30 -d "$DOMAIN" --register-unsafely-without-email --agree-tos \
  --non-interactive --keep-until-expiring ${force[@]+"${force[@]}"}
live="$ACME/letsencrypt/live/$DOMAIN"
install -m 644 "$live/fullchain.pem" "$EDGE/nginx/certs/$DOMAIN.crt"
install -m 600 "$live/privkey.pem" "$EDGE/nginx/certs/$DOMAIN.key"
openssl x509 -in "$EDGE/nginx/certs/$DOMAIN.crt" -noout -subject -enddate
if docker exec nginx nginx -t >/dev/null 2>&1; then docker exec nginx nginx -s reload; echo "nginx reloaded"; fi
