# ski.atik.kr on DGX Spark gb10-shared-0

Since 2026-12-27 everything behind `ski.atik.kr` except the GitHub Pages site runs on DGX Spark `gb10-shared-0`
(`ssh spark-0`, `172.26.1.10`) at the Seongsu office, in the Compose project `slopes` at `~/slopes`. It moved from
Mac mini #3 for the faster line, and because High1 blocks mac3's address.

| File | Deployed as |
|---|---|
| `compose.yaml` | `~/slopes/compose.yaml`: `slopes-nginx`, `slopes-relay`, `slopes-php`, `slopes-cron`, `slopes-runner` |
| `nginx/nginx.conf`, `nginx/ski.conf` | Config of `slopes-nginx`, which takes 80 and 443 directly; mounted as a folder so a deploy's renamed files are seen |
| `.github/scripts/refresh_site_cache.sh` | Last step of a site deploy: has nginx fetch every published file again. `X-Site-Cache` on a response says `HIT`, `STALE` (renewing behind it) or `MISS`; to empty the copies, recreate `slopes-nginx` |
| `../mac3/cron/` | Image for the scheduled jobs in `ops/cron/` (supercronic, `crontab`) |
| `../mac3/runner/` | Self-hosted GitHub Actions runner `mac3-slopes` for `static.yml` (the registration kept its name) |
| `letsencrypt.sh` | Certificate by Cloudflare DNS-01; weekly from the host crontab |
| `ddns.sh` | Keeps the `ski.atik.kr` A record on the office's DHCP WAN address; every five minutes from the host crontab |
| `deploy.sh` | Run from this repository: syncs the files above (never secrets or data), rebuilds, reloads nginx |

## Network

The office router GL-BE14000 (`172.26.1.1`, repo `router-ops`) forwards WAN TCP 80 and 443 to `172.26.1.10`
(`GL-gb10-shared-0-http`, `-https`). The WAN is a DHCP lease on the FTTH line, so `ddns.sh` follows it; the record is
DNS only, never proxied, so video leaves this line directly.

## Host crontab (`crontab -l` as `xylolabs`)

```
*/5 * * * * $HOME/slopes/ops/ddns.sh >> $HOME/slopes/cron-data/state/ddns.log 2>&1
41 4 * * 1 $HOME/slopes/ops/letsencrypt.sh >> $HOME/slopes/cron-data/state/letsencrypt.log 2>&1
```

## Data on the host only

`config.json` (relay allowlist, `node relay/make-config.mjs`), `secrets/` (API keys, timelapse S3 writer),
`acme/` (Cloudflare token and certbot state), `certs/`, `www/` (files the cron jobs write), `cron-data/`,
`runner-data/` (runner registration, owned by uid 1001, the runner image's user), `.env`.

## High1

High1's firewall blocked mac3 after the relay kept all 18 of its cameras downloading around the clock. Here High1 is
`warm: false` and `timelapse: false` in `links.json`: the relay fetches a High1 camera only while someone watches it,
once for all viewers, and stops when they leave. `ops/cron/high1-probe.sh` logs once a day whether this address can
still reach High1 (`cron-data/state/high1-probe.log`).

## Disk

The host's disk is shared and nearly full. Nothing here grows without bound: logs go to Docker's json-file driver
(30 MB per container), timelapse frames go to S3, and the relay caches in memory.
