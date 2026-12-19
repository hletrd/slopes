#!/bin/sh
# Once a day, one request to a High1 camera playlist from this address, to see whether High1's firewall still blocks it
# (since 2026-12-09). The relay sends High1 nothing while links.json marks it open_link; remove this job with the flag.
main() {
  set -eu
  base=${SLOPES_CRON_HOME:-/home/ubuntu/slopes-cron}
  web=${SLOPES_WEB_ROOT:-/var/www/ski}
  url=$(python3 -c '
import json, re, sys
resort = next(r for r in json.load(open(sys.argv[1])) if r.get("id") == "high1")
video = next(c["video"] for c in resort["links"] if ".m3u8" in c.get("video", ""))
print(re.sub(r"^/stream_proxy/(https?)/", r"\1://", video))' "$web/links.json")
  code=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 10 --max-time 20 "$url" 2>/dev/null) || true
  if [ "$code" = 200 ]; then state=open; else state=blocked; fi
  mkdir -p "$base/state"
  line="$(date '+%Y-%m-%dT%H:%M%z') $state ${code:-000} $url"
  echo "$line" >> "$base/state/high1-probe.log"
  echo "high1-probe: $line"
}
main "$@"
exit
