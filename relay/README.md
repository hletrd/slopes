# Slopes video relay

Vivaldi viewers share one WESP connection per recorder/channel. The first viewer starts it; the last viewer leaving closes it after 15 seconds. Frames retain the source timestamp. Slow viewers skip frames, disconnected upstreams reconnect with backoff, and a 30-second frame watchdog recovers stalled streams. The relay remembers each camera's last frame and failure after its viewers leave. `/relay/vivaldi/status` lists cameras whose latest attempt failed and that have sent nothing for five minutes; entries expire after an hour, and the site moves those cameras to the end of the resort grid.

Some newer recorders advertise only H.264/H.265. The relay negotiates their continuous substream and decodes every camera once with FFmpeg. JPEG input is framed as multipart JPEG with `Content-Length`, and H.264/H.265 input gets an access unit delimiter after each frame, so each frame leaves immediately instead of waiting for the next one. Cameras misreport their frame rate, so FFmpeg stamps decoded frames with the wall clock and keeps one per 0.8 seconds or more; the margin absorbs network jitter on one-frame-per-second sources. Output is capped at 960 pixels wide without upscaling.

Each kept frame is encoded twice. `/relay/vivaldi/<recorder>/<channel>/vp9` carries VP9 (realtime mode, CRF 38, a keyframe every 15 frames) for browsers whose WebCodecs decoder accepts it. The original path carries JPEG at quality scale 11 for every other browser. A 60-second sample of nine cameras, compared at equal SSIMULACRA2 score, needed 36% of the JPEG bytes for VP9 and 44% for H.264, or 42% and 51% including the join burst of an average one-minute viewer. AVIF, HEIF and WebP did not beat JPEG on these noisy frames. New VP9 viewers receive the frames since the last keyframe so they can decode at once. A viewer more than 256 KiB behind skips to the next keyframe. VP9 viewers see JPEG frames while they wait for a keyframe or while the camera has produced no video for three seconds. A camera whose JPEG FFmpeg rejects falls back to passthrough on its next connection. If an advertised JPEG stream supplies no frames, the next connection tries the encoded substream. Encoded input uses WebSocket/TCP and child-pipe backpressure instead of capture-mode ACKs. The decoder stops with its camera connection.

The Docker image builds FFmpeg 9.0.2 (latest stable checked 2026-11-19) from the official release, pinned by SHA-256. The binary includes only H.264/HEVC/multipart-JPEG input, MJPEG and VP9 (Debian's libvpx) output and pipe I/O; network protocols and unrelated codecs are disabled. Compiler packages stay in a separate Bookworm stage to match the runtime ABI. The runtime remains unprivileged and read-only, with two CPUs, 1.5 GiB and a 512-PID limit, since FFmpeg runs separate demuxer, decoder, filter, encoder and muxer threads. Each decoder has one codec/filter thread per stage, an eight-megapixel input bound and a 64 MiB single-allocation bound. Local decoder development requires FFmpeg on PATH or `FFMPEG_BIN`.

HLS players use `/relay/hls/<scheme>/<host>/<path>`. The relay rewrites playlists, nested playlists, segments, encryption-key URLs and initialization-map URLs. Master playlists expire after 30 seconds. Live playlists cache for half the advertised target duration, bounded to one to five seconds. Media objects cache for five minutes on the server and in the browser; changing playlists and keys are not stored by the browser. Upstream failures cache for three seconds to suppress repeated retries. Muju's CDN tokens expire after about nine hours, more often than the catalog scraper runs, so the relay fetches each Muju camera's token from the official popup page, refreshes it ten minutes before expiry, ignores the token in the request and keys the cache without it; if the page fails, the request keeps the viewer's token. Concurrent requests share one upstream fetch. High1 sends each connection only about 70 KB/s, so its segments are fetched in eight parts, at most four segments at a time, shared across viewers' session numbers and cached for one minute; the newest segment of each watched camera is fetched ahead. A 384 MiB LRU cache, 4096-entry limit and 16 MiB object limit bound memory. Byte ranges use the shared full object. Service workers bypass relay responses so the browser's HTTP cache handles media without retaining live playlists.

`/relay/youtube/<id>/maxresdefault_live.jpg` (or `hqdefault_live.jpg`) serves a live stream's thumbnail for captures on phones, shared for a minute.

Still cameras (`video_type: "image"`) publish JPEG pictures over plain HTTP. `/relay/image/http/<host>/<path>` fetches only the exact picture URLs listed as `imageUrls` in `config.json` (generated from `links.json`), so viewers cannot reach other camera endpoints or bypass the cache with new query strings. It serves only JPEG, PNG or WebP responses and shares each picture among viewers for five seconds; players refresh every ten seconds while the page is visible.

HTTPS CDN and managed-service feeds play directly, including Yongpyong, Welli Hilli, Jisan, Oak Valley and Elysian. Elysian's eight cameras share one token, valid until 2027-10-30; its webcam API refuses non-browser clients, so the scraper skips Elysian. `stream-routing.mjs` shares this policy between both players and the relay. Old HTTPS CDN relay URLs redirect to the provider without downloading media through our server. HTTP-only feeds, including Konjiam and Muju where the provider certificate does not match the stream hostname, keep an HTTPS compatibility proxy. Resort-operated origins retain shared caching. RTSP.me and YouTube use their official embeds or external links.

Only hosts and camera pairs generated from `links.json` are accepted. WebSocket origins are restricted to the site and its GitHub Pages host. Viewer limits, heartbeat checks and NGINX limits bound connections. The relay accepts 2048 viewers in total and 64 per address by default; `maxClients` and `maxPerIp` in `config.json` override them. Each viewer holds two NGINX sockets, so NGINX needs `worker_connections 4096` and `worker_rlimit_nofile 16384` or more. Each HLS host has its own 12 download slots and a bounded queue of 64, so a resort whose server hangs cannot hold up the others. When three connections to a host fail in a row, the relay sends it nothing for 30 seconds and answers viewers with an error at once; the pause doubles, up to five minutes, while the host stays unreachable. High1's firewall blocked the relay's address on 2026-12-09 after heavy use, and retrying without a pause keeps such a block in place. `/healthz` lists paused hosts under `hls.unavailable`.

`RELAY_SPLIT_HOSTS` (comma-separated) lists hosts whose segments are fetched in eight parts; without it every segment uses one connection. OCI sets `RELAY_SPLIT_HOSTS=59.30.12.195:1935` in `.env` beside `compose.yaml`, because High1 sends OCI only about 70 KB/s per connection. `RELAY_VIA` maps a source host to a proxy that fetches it from another network, as JSON: `{"59.30.12.195:1935":"http://100.115.57.92:8791"}`. High1 gives a home line about 560 KB/s per connection, so segments routed this way arrive whole, up to 32 at once. `egress-proxy.mjs` is that proxy. It runs on Mac mini #3 as the launch agent `kr.atik.slopes-egress` (`~/Library/LaunchAgents/kr.atik.slopes-egress.plist`, script in `~/.local/share/slopes-egress/`), listens on its Tailscale address only, and serves only GET requests for High1 live playlists and segments. When a live playlist fails to refresh, viewers get the last one for up to 15 seconds. `/healthz` is internal only and reports viewers (and how many use VP9), upstreams, JPEG and VP9 frames and bytes, bytes sent per format, each camera's last frame and failure, active/queued fetches and cache hits/misses.

## Development

Use Node.js 26 LTS and run:

```sh
cd relay
npm ci
npm test
cd ..
node relay/make-config.mjs > relay/config.json
node relay/server.mjs
```

`config.json` is ignored by Git. It retains the existing encrypted Vivaldi site information and a fixed allowlist. Regenerate it when adding a source host or recorder/channel. The server decrypts the existing site information in memory; it never logs passwords.

The Vivaldi upstream omits its intermediate certificate. `certs/thawte-tls-rsa-ca-g1.pem` comes from `https://cacerts.digicert.com/ThawteTLSRSACAG1.crt` (DER converted to PEM), verified against the system root store. SHA-256: `4BCC5E234FE81EDE4EAF883AA19C31335B0B26E85E066B9945E4CB6153EB20C2`. The container supplies it through `NODE_EXTRA_CA_CERTS`; certificate and hostname verification stay enabled. For local upstream tests set `NODE_EXTRA_CA_CERTS=relay/certs/thawte-tls-rsa-ca-g1.pem` before starting Node from the repository root.

## Deployment

On `atik.kr`, source and generated configuration live in `/home/ubuntu/slopes-relay`. Copy `compose.yaml` from this directory to that deployment root, retain the `relay/` source subdirectory plus root `vivaldi.js` and `stream-routing.mjs`, and run:

```sh
docker compose up -d --build
curl -fsS http://127.0.0.1:8790/healthz
```

The container uses Node 26, runs as the unprivileged `node` user, publishes only `127.0.0.1:8790`, and has a read-only filesystem, dropped capabilities, 1.5 GiB memory and two CPU limits. NGINX includes `nginx-limits.conf` from its HTTP context and `nginx.conf` in both site blocks. `configure-nginx.py` moves application/data/PHP routes into the existing TLS server and redirects HTTP page navigation to HTTPS. Existing HTTP relay connections remain available for older players during migration. Existing certificate files and other sites are preserved.

Back up the existing NGINX configuration before applying these files. Validate with `nginx -t`, then reload NGINX. Verify two simultaneous viewers report one upstream, all viewers disconnect and the upstream disappears, and repeated HLS segment requests increment cache hits. The existing static deployment workflow publishes the updated players; no browser connects directly to Vivaldi after migration.

Rollback: restore the dated NGINX backup and reload; revert the player commit and deploy through the existing workflow. The relay container can remain idle while the players use their prior paths. Do not stop or delete production resources without the owner's authorization.
