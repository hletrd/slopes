## 1. Prerequisites

Video relay setup and deployment: [relay/README.md](relay/README.md). The current players use the shared Vivaldi relay and HLS cache behind NGINX at `/relay/`.

- Nginx
- PHP-FPM (for `report.php`)

## 2. Directory Structure
Since 2026-12-09 ski.atik.kr runs on Mac mini #3 (`ops/mac3/`); the data root there is `~/flash-shared/slopes-relay/www`, mounted at `/var/www/ski` in the nginx and cron containers, so the paths below still apply inside them. The NGINX block below is the earlier OCI configuration. Ensure the code is deployed to `/var/www/ski`.
```bash
/var/www/ski/
├── index.html
├── links.json
├── preview.png
├── vivaldi.js
├── sitemap.xml
├── videos+ld.json
├── weather.grid.json
├── weather.json
├── report.php
├── secrets.json
├── slope-status.json
```

## 3. Nginx Configuration


```nginx
server {
  listen 80;
  listen [::]:80;

  server_name ski.atik.kr;

  root /var/www/ski;

  gzip on;
  gzip_comp_level 9;
  gzip_min_length 256;
  gzip_proxied any;
  gzip_vary on;

  gzip_types
  text/plain
  text/css
  text/xml
  text/javascript
  application/javascript
  application/x-javascript
  application/json
  application/xml
  application/xhtml+xml
  application/rss+xml
  application/atom_xml
  application/font-woff
  application/font-woff2
  application/vnd.ms-fontobject
  font/ttf
  font/otf
  image/svg+xml;

  location ~ /\. {
    deny all;
  }
  location ~ \.pem$ {
    deny all;
  }
  location ~ ^/(secrets\.json|secrets\.example\.json)$ {
    deny all;
  }

  location = /vivaldi.js {
    try_files $uri =404;
  }

  location ~ ^/(links\.json|preview\.png|weather\.json|videos\+ld\.json|sitemap\.xml|weather\.grid\.json|slope-status\.json)$ {
    try_files $uri =404;
  }

  location ~ ^/(links\.json|preview\.png|weather\.json|videos\+ld\.json|sitemap\.xml|weather\.grid\.json|slope-status\.json)\?(.*)$ {
    try_files $uri =404;
  }

  location ~ ^/stream_proxy/(?P<prot>https?)\/(?P<allowed_host>[^/]+)(?P<uri_proxy>/.*)$ {
    if ($allowed_host !~* ^(konjiam\.live\.cdn\.cloudn\.co\.kr|59\.30\.12\.195:1935|118\.46\.149\.144:8080|sn\.rtsp\.me)$) {
      return 403;
    }

    set $target_url "$prot://$allowed_host$uri_proxy";

    proxy_set_header Host $allowed_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

    proxy_pass $target_url;

    proxy_buffering on;
    proxy_cache stream_cache;
    proxy_cache_valid 200 302 1s;
    proxy_cache_valid 404 1m;
  }

  location = /report.php {
    include snippets/fastcgi-php.conf;
    fastcgi_pass unix:/run/php/php8.3-fpm.sock;
    fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
    include fastcgi_params;
  }

  location / {
    proxy_pass https://hletrd.github.io/slopes/;
    proxy_ssl_server_name on;
    proxy_set_header Host hletrd.github.io;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    add_header Access-Control-Allow-Origin * always;
    add_header Access-Control-Allow-Methods 'GET, POST, OPTIONS, PUT, DELETE, PATCH' always;
    add_header Access-Control-Allow-Headers '*' always;
    add_header Access-Control-Allow-Credentials true always;

    add_header Cross-Origin-Resource-Policy cross-origin always;
    add_header Cross-Origin-Embedder-Policy require-corp always;
    add_header Cross-Origin-Opener-Policy same-origin always;
  }
}
```

## 4. Scheduled jobs

GitHub's scheduled workflows fired only once or twice a day, so the catalog refresh runs from cron on the web server. `ops/cron/scraper.sh` resets a dedicated clone to `origin/master`, runs the scraper with a virtual environment, validates `links.json` and replaces `links.json`, `sitemap.xml` and `videos+ld.json` in `/var/www/ski` atomically. The jobs run in the `slopes-cron` container on Mac mini #3 (`ops/mac3/`); the weather API keys are files in its `secrets/` directory there. The manual GitHub workflows that deployed to the OCI server were removed on 2026-12-09.

```bash
base=/home/ubuntu/slopes-cron
git clone https://github.com/hletrd/slopes.git $base/repo
python3 -m venv $base/venv
$base/venv/bin/pip install -r $base/repo/.github/scripts/requirements.txt
mkdir -p $base/logs
crontab -e
# 23 * * * * flock -n /tmp/slopes-scraper.lock sh -c 'mv -f /home/ubuntu/slopes-cron/logs/scraper.log /home/ubuntu/slopes-cron/logs/scraper.log.1 2>/dev/null; /home/ubuntu/slopes-cron/repo/ops/cron/scraper.sh > /home/ubuntu/slopes-cron/logs/scraper.log 2>&1'
```

`ops/cron/audit.sh` runs `.github/scripts/audit_webcams.mjs` against the published catalog every morning. HLS feeds must deliver an advancing playlist, Vivaldi cameras two frames through the relay within 15 seconds, and YouTube streams a live status; YouTube answers the server with bot checks, so those count as unverified rather than failed. Cameras marked `offline` in the committed `links.json` are still checked: failures count as `offline_known` and stay out of the issue, and the issue names any that work again. The scraper's own marks (`offline_auto`) still count as failures. `ops/cron/audit-issue.mjs` keeps one GitHub issue listing the failures through the site's GitHub App, comments when the set changes and closes the issue when every camera passes. It uses Node from `$base/node` and `yt-dlp` from the virtual environment.

```bash
# 17 10 * * * flock -n /tmp/slopes-audit.lock sh -c '/home/ubuntu/slopes-cron/repo/ops/cron/audit.sh > /home/ubuntu/slopes-cron/logs/audit.log 2>&1'
```

`ops/cron/weather.sh` refreshes `weather.json`, `weather.grid.json` and `preview.png` every five minutes in its own directory, starting from the published files so temporary source outages keep the previous data. Forecasts refresh every three hours; in between, only locations without one are fetched. It reads the weather API keys from `$base/secrets/`, which the manual `날씨 API 키 서버 저장` workflow writes from the repository secrets (run it again after rotating a key). The `날씨 업데이트` workflow remains for manual runs.

```bash
# */5 * * * * flock -n /tmp/slopes-weather.lock sh -c '/home/ubuntu/slopes-cron/repo/ops/cron/weather.sh > /home/ubuntu/slopes-cron/logs/weather.log 2>&1'
```

`ops/cron/slope-status.sh` refreshes `slope-status.json` every ten minutes with `.github/scripts/slope_status.py`, which reads slope and lift status from each resort's official page or API (12 Korean resorts; Eden Valley publishes none). A resort whose site fails keeps its previous entry with `ok: false`, and the page shows it as stale. Pages hide any status older than three hours. Alpensia publishes only season date ranges, so its entry is marked `scheduled`. The parsers are tested against trimmed captures in `.github/scripts/fixtures/slope_status/`; when a resort redesigns its page, update the parser and replace its fixture. nginx serves the file from `/var/www/ski` like `weather.json`, so `slope-status\.json` must be in the data-file `location` pattern.

```bash
# */10 * * * * flock -n /tmp/slopes-status.lock sh -c '/home/ubuntu/slopes-cron/repo/ops/cron/slope-status.sh > /home/ubuntu/slopes-cron/logs/slope-status.log 2>&1'
```

### Slope maps

Each resort page can open a slope map: OpenStreetMap runs and lifts drawn as SVG over shaded relief (2D) or draped on the elevation model (3D, Three.js loaded only when the map opens). `.github/scripts/build_slope_maps.py` builds the data by hand and the output in `maps/` is committed: `<id>.json` holds runs and lifts in heightmap pixels, `<id>.png` the Terrarium-encoded elevation crop from AWS Terrain Tiles (SRTM, about 30 m in Korea), and `index.json` lists the resorts with a map. Rebuild after OSM edits, and use `--only <id>` for one resort; tiles are cached in `.cache/terrarium/`.

```bash
uv run --no-project --with requests --with pillow python .github/scripts/build_slope_maps.py
```

`maps/traced.json` holds runs of closed resorts that OSM lacks (Star Hill, Yangji Pine, Eagle Valley, Alps, Jeongseon, Seoul). They follow clearings visible in Sentinel-2 cloudless imagery (EOX, 2016 & 2017) and gaps between OSM woods, and the script adds them to the OSM runs. Their names describe positions, not official slope names. The ski jump and Kanggye maps were made by hand, so a full rebuild skips them (`HAND_MADE`).

`slope-map.html` shows the map alone and installs as its own app through `manifest-slope-map.json`; `?resort=<id>` picks the resort, otherwise the last one opens. Its scope lies inside the main app's, so Chrome on Android may not offer the install while the main app is installed.

Runs are coloured by the live status when an official slope name matches an OSM run name (spacing, brackets and roman numerals are ignored, and names of four or more characters may differ by one letter). `maps/aliases.json` maps official names to OSM names for the rest, for example `{"mona": {"골드밸리": "골드계곡"}}`. Attribution: © OpenStreetMap contributors (ODbL); SRTM and GMTED2010 terrain data courtesy of the U.S. Geological Survey.
