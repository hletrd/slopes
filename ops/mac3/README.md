# ski.atik.kr on Mac mini #3 (retired)

Since 2026-12-27 the stack runs on DGX Spark gb10-shared-0: see `ops/spark/README.md`. mac3's `nginx/ski.conf` now only forwards viewers whose DNS still points at mac3 to the Spark. `cron/` and `runner/` here are still the images the Spark builds.

Since 2026-12-09 everything behind `ski.atik.kr` except the GitHub Pages site runs on Mac mini #3 (`ssh mac3`), in the Compose project `slopes` at `~/flash-shared/slopes-relay`. Operations, secrets, troubleshooting and rebuild steps are in nas-ops: `docs/knowledge-graph/services/slopes.md`.

| File | Deployed as |
|---|---|
| `compose.yaml` | `~/flash-shared/slopes-relay/compose.yaml`: `slopes-relay`, `slopes-php`, `slopes-cron`, `slopes-runner` |
| `cron/` | Image for the scheduled jobs in `ops/cron/` (supercronic, `crontab`) |
| `runner/` | Self-hosted GitHub Actions runner `mac3-slopes` for `static.yml` |
| `nginx/ski.conf` | `~/flash-shared/minecraft-ops/nginx/conf.d/ski.conf` on the shared edge nginx |
| `letsencrypt.sh`, `kr.atik.slopes-le-renew.plist` | Certificate by Cloudflare DNS-01 and its weekly renewal |
| `deploy.sh` | Run from this repository: syncs the files above (never secrets or data), rebuilds, reloads nginx |

Viewers reach nginx through mac3's native HAProxy (repo `minecraft-ops`), which routes `ski.atik.kr` by SNI with PROXY protocol v2 so the relay's per-address limits see real viewers.
