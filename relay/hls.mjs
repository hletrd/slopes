import { isDirectStream } from '../stream-routing.mjs';

const PREFIX = '/relay/hls/';
// High1 (Wowza) names segments after the viewer's session, so they are shared under one name and fetched ahead.
const SESSION_HOSTS = new Set(['59.30.12.195:1935']);
// From OCI, High1 sent each connection only about 70 KB/s, a fifth of what its video needs, so hosts listed in
// RELAY_SPLIT_HOSTS have their segments fetched in parts. Elsewhere each segment uses one connection.
const SPLIT_PARTS = 8;
const FIRST_PART = 480 * 1024;
const SPLIT_SEGMENTS = 4;       // Segments at a time, so at most 32 connections there. High1's server dropped every stream once while 128 were open.
const SPLIT_WAIT = 6000;        // A player gives up after 16 s, so a segment that waited longer would arrive too late.
const SPLIT_TTL = 60000;        // A camera that restarts counts its segments from 1 again.
const SPLIT_TIMEOUT = 30000;    // Late segments still serve the other viewers.
// A resort's firewall can block the relay that keeps connecting, so a host that stops answering is left alone for a while.
const DOWN_AFTER = 3;           // Failed connections in a row.
const DOWN_MIN = 30000;         // Doubles each time the host still does not answer, up to DOWN_MAX.
const DOWN_MAX = 300000;
// Through the home line (RELAY_VIA) one connection carries about 560 KB/s, so High1 segments arrive whole,
// every watched camera at once.
const VIA_PENDING = 32;
const splitSegment = url => SESSION_HOSTS.has(url.host) && url.pathname.endsWith('.ts');

const STREAM_MEMORY = 20000;      // Segment-to-camera entries remembered from playlists.

export function relayUrl(value, base) {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid stream URL');
  }
  return `${PREFIX}${url.protocol.slice(0, -1)}/${url.host}${url.pathname}${url.search}`;
}

export function rewritePlaylist(text, base, allowedHosts) {
  const rewrite = value => {
    const url = new URL(value, base);
    if (!allowedHosts.has(url.host)) throw new Error('Unlisted stream host');
    if (isDirectStream(url)) return url.href;
    return relayUrl(url);
  };
  return text.split(/\r?\n/).map(line => {
    if (!line.trim()) return line;
    if (line.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_, value) => `URI="${rewrite(value)}"`);
    }
    return rewrite(line.trim());
  }).join('\n');
}

export class HlsCache {
  constructor({ allowedHosts, fetchImpl = fetch, maxBytes = 384 * 1024 * 1024,
    maxObjectBytes = 16 * 1024 * 1024, maxEntries = 4096, maxPending = 48, maxQueued = 128,
    playlistTtl = 1000, masterTtl = 30000, segmentTtl = 300000, errorTtl = 3000, staleMs = 15000, tokens = null, via = {}, splitHosts = new Set() }) {
    Object.assign(this, { allowedHosts, fetchImpl, maxBytes, maxObjectBytes, maxEntries, maxPending, maxQueued,
      playlistTtl, masterTtl, segmentTtl, errorTtl, staleMs, tokens, via, splitHosts });
    this.entries = new Map();
    this.pending = new Map();
    this.bytes = 0;
    this.hits = 0;
    this.misses = 0;
    this.hosts = new Map();   // Download slots per host, so one slow resort cannot hold up the others.
    this.health = new Map();  // Failed connections per host.
    this.streams = new Map(); // Last request queued per camera, so each camera has one request, and connection, at a time.
    this.segments = new Map(); // Segment URL -> camera, learned from playlists whose cameras share a directory.
  }

  async get(value, ahead = false) {
    const url = new URL(value);
    if (!this.allowedHosts.has(url.host) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Unlisted stream host');
    }
    // Signed sources share one cache entry whatever token the viewer sent.
    // So do segments whose names differ only in the viewer's session number.
    const key = splitSegment(url) ? url.href.replace(/_w\d+(?=_\d+\.ts)/, '') : this.tokens ? this.tokens.key(url) : url.href;
    const cached = this.entries.get(key);
    if (cached && cached.expires > Date.now()) {
      this.hits++;
      this.entries.delete(key);
      this.entries.set(key, cached);
      if (cached.error) throw cached.error;
      return cached;
    }
    // A live playlist a few seconds old is still good to play from. It is served while the camera's one connection
    // is busy with a segment, and the refresh follows behind that download.
    const stale = cached?.playlist && !cached.error && Date.now() - cached.expires < this.staleMs ? cached : null;
    if (cached && !stale) this.remove(key);
    if (this.pending.has(key)) {
      this.hits++;
      return stale || this.pending.get(key);
    }
    if (this.down(url.host)) throw new Error('Upstream unavailable');
    if (!ahead && this.lane(url).waiters.length >= this.maxQueued) throw new Error('Stream fetch capacity reached');
    const busy = this.streams.has(this.streamOf(url));
    this.misses++;
    const request = this.loadQueued(url, ahead);
    this.pending.set(key, request);
    const done = this.settle(key, request, cached);
    if (stale && busy) {
      done.catch(() => {});
      return stale;
    }
    return done;
  }

  async settle(key, request, cached) {
    try {
      const entry = await request;
      this.store(key, entry);
      if (entry.next) this.get(entry.next, true).catch(() => {});
      return entry;
    } catch (error) {
      // A live playlist that is a few seconds old keeps players going; an error would stop them.
      if (cached?.playlist && Date.now() - cached.expires < this.staleMs) return cached;
      this.store(key, { error, body: Buffer.alloc(0), expires: Date.now() + this.errorTtl });
      throw error;
    } finally {
      this.pending.delete(key);
    }
  }

  get unavailable() { return [...this.health].filter(([host]) => this.down(host)).map(([host, { until }]) => ({ host, until })); }

  down(host) { return (this.health.get(host)?.until ?? 0) > Date.now(); }

  async fetchUpstream(url, options) {
    if (!this.health.has(url.host)) this.health.set(url.host, { failures: 0, wait: 0, until: 0 });
    const health = this.health.get(url.host);
    try {
      const response = await this.fetchImpl(this.route(url), options);
      Object.assign(health, { failures: 0, wait: 0, until: 0 });
      return response;
    } catch (error) {
      // Our own abort of the other parts of a segment says nothing about the host.
      if (error?.name !== 'AbortError' && ++health.failures >= DOWN_AFTER && !this.down(url.host)) {
        health.wait = Math.min(DOWN_MAX, health.wait * 2 || DOWN_MIN);
        health.until = Date.now() + health.wait;
      }
      throw error;
    }
  }

  get active() { return [...this.hosts.values()].reduce((sum, lane) => sum + lane.active, 0); }
  get queued() { return [...this.hosts.values()].reduce((sum, lane) => sum + lane.waiters.length, 0); }

  // Hosts listed in via are fetched through another network, for resorts that block or slow the relay's address.
  route(url) { return this.via[url.host] ? new URL(`${url.pathname}${url.search}`, this.via[url.host]) : url; }

  split(url) { return splitSegment(url) && this.splitHosts.has(url.host) && !this.via[url.host]; }

  lane(url) {
    const split = this.split(url);
    const name = split ? `${url.host} segments` : url.host;
    const limit = split ? SPLIT_SEGMENTS : this.via[url.host] ? VIA_PENDING : this.maxPending;
    if (!this.hosts.has(name)) this.hosts.set(name, { active: 0, waiters: [], limit });
    return this.hosts.get(name);
  }

  // Wowza servers (.stream/ directories) keep one camera per directory. Elsewhere a segment belongs to the playlist
  // that listed it, and anything else is its own stream.
  streamOf(url) {
    const dir = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1);
    if (dir.endsWith('.stream/')) return `${url.host}${dir}`;
    return this.segments.get(url.href) || `${url.host}${url.pathname.replace(/\.m3u8$/, '')}`;
  }

  rememberSegments(text, playlist) {
    const stream = this.streamOf(playlist);
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim() || line.startsWith('#')) continue;
      const href = new URL(line.trim(), playlist).href;
      this.segments.delete(href);
      this.segments.set(href, stream);
    }
    while (this.segments.size > STREAM_MEMORY) this.segments.delete(this.segments.keys().next().value);
  }

  async loadQueued(url, ahead) {
    // Requests for one camera run one after another; the next starts when the last ends, on the same connection.
    const stream = this.streamOf(url);
    const previous = this.streams.get(stream);
    let done;
    const turn = new Promise(resolve => { done = resolve; });
    this.streams.set(stream, turn);
    try {
      if (previous) await previous;
      return await this.loadInLane(url, ahead);
    } finally {
      done();
      if (this.streams.get(stream) === turn) this.streams.delete(stream);
    }
  }

  async loadInLane(url, ahead) {
    const lane = this.lane(url);
    if (lane.active < lane.limit) lane.active++;
    else {
      await new Promise((resolve, reject) => {
        const timer = this.split(url) && setTimeout(() => {
          lane.waiters.splice(lane.waiters.indexOf(start), 1);
          reject(new Error('Segment waited too long'));
        }, SPLIT_WAIT);
        const start = () => { clearTimeout(timer); resolve(); };
        if (ahead) lane.waiters.unshift(start); else lane.waiters.push(start);
      });
    }
    try {
      if (this.down(url.host)) throw new Error('Upstream unavailable');
      return await (this.split(url) ? this.loadInParts(url) : this.load(url));
    }
    finally {
      const next = lane.waiters.shift();
      if (next) next(); else lane.active--;
    }
  }

  store(key, entry) {
    if (this.entries.has(key)) this.remove(key);
    while ((this.bytes + entry.body.length > this.maxBytes || this.entries.size >= this.maxEntries) && this.entries.size) {
      this.remove(this.entries.keys().next().value);
    }
    if (entry.body.length <= this.maxBytes) {
      this.entries.set(key, entry);
      this.bytes += entry.body.length;
    }
  }

  remove(key) {
    this.bytes -= this.entries.get(key).body.length;
    this.entries.delete(key);
  }

  async loadInParts(url) {
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(SPLIT_TIMEOUT)]);
    const request = (start, end) => this.fetchUpstream(url, { signal, redirect: 'error', headers: { Range: `bytes=${start}-${end}` } });
    const part = async (response, start, end, total) => {
      if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${start}-${end}/${total}`) throw new Error('Unexpected segment part');
      const body = Buffer.from(await response.arrayBuffer());
      if (body.length !== end - start + 1) throw new Error('Incomplete segment part');
      return body;
    };
    try {
      const first = await request(0, FIRST_PART - 1);
      const total = Number(/^bytes 0-\d+\/(\d+)$/.exec(first.headers.get('content-range') || '')?.[1]);
      if (first.status !== 206 || !total) throw new Error(`Upstream status ${first.status}`);
      if (total > this.maxObjectBytes) throw new Error('Stream object too large');
      const parts = [part(first, 0, Math.min(FIRST_PART, total) - 1, total)];
      const size = Math.max(1, Math.ceil((total - FIRST_PART) / (SPLIT_PARTS - 1)));
      for (let start = FIRST_PART; start < total; start += size) {
        const end = Math.min(start + size, total) - 1;
        parts.push(request(start, end).then(response => part(response, start, end, total)));
      }
      const body = Buffer.concat(await Promise.all(parts), total);
      return { body, type: first.headers.get('content-type') || 'video/mp2t', maxAge: SPLIT_TTL / 1000, expires: Date.now() + SPLIT_TTL };
    } catch (error) {
      abort.abort();
      throw error;
    }
  }

  async load(initialUrl) {
    let url = this.tokens ? await this.tokens.sign(initialUrl) : initialUrl;
    const signal = AbortSignal.timeout(15000);
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (!this.allowedHosts.has(url.host) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Unlisted redirect host');
      }
      if (isDirectStream(url)) return { redirect: url.href, body: Buffer.alloc(0), expires: Date.now() + this.masterTtl };
      const response = await this.fetchUpstream(url, { signal, redirect: 'manual' });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        url = new URL(response.headers.get('location'), url);
        continue;
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error(`Upstream status ${response.status}`);
      }
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > this.maxObjectBytes) throw new Error('Stream object too large');
          chunks.push(value);
        }
      } catch (error) {
        await reader.cancel();
        throw error;
      }
      let body = Buffer.concat(chunks, size);
      const playlist = url.pathname.endsWith('.m3u8') || /mpegurl/i.test(response.headers.get('content-type') || '');
      const type = response.headers.get('content-type') || 'application/octet-stream';
      const media = /\.(?:ts|m4s|mp4|m4a|aac|mp3|vtt|webm)$/i.test(url.pathname) || /^(?:video|audio)\//i.test(type);
      let next = null;
      let ttl = media ? this.segmentTtl : this.playlistTtl;
      if (playlist) {
        const text = body.toString('utf8');
        if (!text.startsWith('#EXTM3U')) throw new Error('Invalid playlist');
        const target = /^#EXT-X-TARGETDURATION:(\d+)\s*$/m.exec(text);
        const master = /^#EXT-X-(?:STREAM-INF|I-FRAME-STREAM-INF|MEDIA):/m.test(text);
        ttl = master ? this.masterTtl : target ? Math.max(this.playlistTtl, Math.min(5000, Number(target[1]) * 500)) : this.playlistTtl;
        // The newest segment is fetched ahead and first in line, since it takes nearly as long to arrive as to play.
        const newest = text.split(/\r?\n/).findLast(line => line.trim() && !line.startsWith('#'));
        if (newest && splitSegment(new URL(newest, url))) next = new URL(newest, url).href;
        if (!master) this.rememberSegments(text, url);
        body = Buffer.from(rewritePlaylist(text, url, this.allowedHosts));
      }
      return { playlist, next, body, type: playlist ? 'application/vnd.apple.mpegurl' : type,
        maxAge: !playlist && media ? Math.floor(this.segmentTtl / 1000) : 0, expires: Date.now() + ttl };
    }
    throw new Error('Too many redirects');
  }
}
