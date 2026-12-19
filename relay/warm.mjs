// Keeps every relayed HLS camera downloading around the clock, so a viewer gets segments that are already in the cache
// instead of waiting while a slow resort server sends them (High1 needs about 6.5 s for a 10 s segment).
// Each camera follows its own playlist through HlsCache, so it still uses one request, and one connection, at a time.
import { readFile } from 'node:fs/promises';
import { isDirectStream } from '../stream-routing.mjs';

const CATALOG_REFRESH = 10 * 60 * 1000;   // The scraper rewrites links.json hourly.
const RETRY_MIN = 10000;
const RETRY_MAX = 60 * 1000;       // A camera that fails one segment should not go cold for minutes.
// Cameras that failed together retry apart, and none retries before its host's or its own pause in HlsCache ends.
const jitter = ms => Math.round(ms * (0.8 + 0.4 * Math.random()));
const RELAY_PATH = /^\/relay\/hls\/(https?)\/([^/]+)(\/.*)$/;
// The HTTP server keeps the process alive; these timers must not.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms).unref());

// HLS cameras in links.json that play through the relay (HTTP, or a certificate browsers reject). A resort marked
// "warm": false is left out: its cameras are fetched only while someone watches (High1 blocked the round-the-clock pull).
export function relayedStreams(catalog) {
  const streams = new Set();
  for (const resort of catalog) for (const camera of resort.warm === false ? [] : resort.links || []) {
    const video = camera.video || '';
    if (!/\.m3u8(?:\?|$)/.test(video)) continue;
    const url = new URL(video.replace(/^\/stream_proxy\/(https?)\//, '$1://'));
    if (!isDirectStream(url)) streams.add(url.href);
  }
  return [...streams];
}

// Playlists from the cache carry relay paths; the camera loop needs the source URL back.
export function sourceOf(line, base) {
  const match = RELAY_PATH.exec(line.trim());
  return match ? `${match[1]}://${match[2]}${match[3]}` : new URL(line.trim(), base).href;
}

const uris = text => text.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#'));

export class Warmer {
  constructor({ hls, catalogPath, readCatalog = () => readFile(catalogPath, 'utf8').then(JSON.parse) }) {
    Object.assign(this, { hls, readCatalog });
    this.cameras = new Map();   // master URL -> { stop, segments, failures, lastSegment, error }
    this.stopped = false;
  }

  async start() {
    while (!this.stopped) {
      try { this.update(relayedStreams(await this.readCatalog())); }
      catch (error) { this.catalogError = error.message; }
      await sleep(CATALOG_REFRESH);
    }
  }

  update(masters) {
    const wanted = new Set(masters);
    for (const [master, camera] of this.cameras) if (!wanted.has(master)) { camera.stop = true; this.cameras.delete(master); }
    for (const master of wanted) if (!this.cameras.has(master)) {
      const camera = { stop: false, segments: 0, failures: 0, lastSegment: 0, last: null, error: null };
      this.cameras.set(master, camera);
      this.follow(master, camera);
    }
  }

  async follow(master, camera) {
    let retry = RETRY_MIN;
    let last = null;
    while (!camera.stop && !this.stopped) {
      try {
        let media = master;
        let entry = await this.hls.get(master);
        let text = entry.body.toString('utf8');
        if (/^#EXT-X-STREAM-INF:/m.test(text)) {   // A master playlist: follow its first variant.
          media = sourceOf(uris(text)[0], master);
          entry = await this.hls.get(media);
          text = entry.body.toString('utf8');
        }
        const newest = uris(text).at(-1);
        if (newest) {
          const segment = sourceOf(newest, media);
          if (segment !== last) {
            await this.hls.get(segment, true);
            last = segment;
            camera.last = segment;   // The timelapse takes its frame from this segment while it is cached.
            camera.segments++;
            camera.lastSegment = Date.now();
          }
        }
        camera.error = null;
        camera.failures = 0;
        retry = RETRY_MIN;
        // Check again in half a target duration, as players do.
        const target = Number(/^#EXT-X-TARGETDURATION:(\d+)/m.exec(text)?.[1] ?? 4);
        await sleep(Math.max(50, target * 500));
      } catch (error) {
        camera.error = error.message;
        camera.failures++;
        await sleep(Math.max(jitter(retry), (this.hls.pausedFor?.(master) ?? 0) + Math.round(Math.random() * 5000)));
        retry = Math.min(RETRY_MAX, retry * 2);
      }
    }
  }

  stop() { this.stopped = true; for (const camera of this.cameras.values()) camera.stop = true; }

  get stats() {
    const cameras = [...this.cameras.values()];
    return { cameras: cameras.length, fresh: cameras.filter(camera => Date.now() - camera.lastSegment < 60000).length,
      failing: [...this.cameras].filter(([, camera]) => camera.error).map(([master, camera]) => ({ master, error: camera.error })),
      catalogError: this.catalogError || null };
  }
}
