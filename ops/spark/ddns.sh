#!/usr/bin/env bash
# Points ski.atik.kr at this office's public address. The router's WAN is a DHCP lease, so the address can change;
# runs every five minutes from the host crontab and touches Cloudflare only when the record differs.
# The router fails over to a second line whose address does not carry the port forwards, so a new address is
# used only after the site answers on it.
# Uses the DNS-01 token in acme/cloudflare.ini (Zone DNS edit on atik.kr). The record stays DNS only (grey cloud):
# video goes straight from this line to viewers.
set -euo pipefail
NAME=ski.atik.kr
ZONE=atik.kr
BASE="$HOME/slopes"
token=$(sed -n 's/^dns_cloudflare_api_token *= *//p' "$BASE/acme/cloudflare.ini")
api() { curl -fsS -m 20 --retry 2 --retry-delay 5 --retry-all-errors -H "Authorization: Bearer $token" -H 'Content-Type: application/json' "$@"; }
ip=$(curl -fsS -m 10 --retry 2 --retry-delay 5 --retry-all-errors https://api.ipify.org \
  || curl -fsS -m 10 https://ipv4.icanhazip.com)
ip=${ip//[$'\t\r\n ']/}
[[ $ip =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "ddns: no public address ($ip)" >&2; exit 1; }
zone=$(api "https://api.cloudflare.com/client/v4/zones?name=$ZONE" | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"][0]["id"])')
read -r id current < <(api "https://api.cloudflare.com/client/v4/zones/$zone/dns_records?type=A&name=$NAME" \
  | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print(r[0]["id"], r[0]["content"]) if r else print("- -")')
[[ $current == "$ip" ]] && exit 0
if ! curl -fsS -m 10 -o /dev/null --resolve "$NAME:443:$ip" "https://$NAME/links.json"; then
  echo "$(date '+%Y-%m-%dT%H:%M%z') ddns: $NAME does not answer on $ip, keeping $current"
  exit 0
fi
body=$(printf '{"type":"A","name":"%s","content":"%s","ttl":60,"proxied":false}' "$NAME" "$ip")
if [[ $id == - ]]; then
  api -X POST "https://api.cloudflare.com/client/v4/zones/$zone/dns_records" -d "$body" >/dev/null
else
  api -X PUT "https://api.cloudflare.com/client/v4/zones/$zone/dns_records/$id" -d "$body" >/dev/null
fi
echo "$(date '+%Y-%m-%dT%H:%M%z') ddns: $NAME $current -> $ip"
