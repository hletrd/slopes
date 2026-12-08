import { isDirectStream } from '../stream-routing.mjs';

const PREFIX = '/relay/hls/';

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
  constructor({ allowedHosts, fetchImpl = fetch, maxBytes = 128 * 1024 * 1024,
    maxObjectBytes = 16 * 1024 * 1024, maxEntries = 4096, maxPending = 12, maxQueued = 64,
    playlistTtl = 1000, masterTtl = 30000, segmentTtl = 300000, errorTtl = 3000, staleMs = 15000, tokens = null }) {
    Object.assign(this, { allowedHosts, fetchImpl, maxBytes, maxObjectBytes, maxEntries, maxPending, maxQueued,
      playlistTtl, masterTtl, segmentTtl, errorTtl, staleMs, tokens });
    this.entries = new Map();
    this.pending = new Map();
    this.bytes = 0;
    this.hits = 0;
    this.misses = 0;
    this.hosts = new Map();   // Download slots per host, so one slow resort cannot hold up the others.
  }

  async get(value) {
    const url = new URL(value);
    if (!this.allowedHosts.has(url.host) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Unlisted stream host');
    }
    // Signed sources share one cache entry whatever token the viewer sent.
    const key = this.tokens ? this.tokens.key(url) : url.href;
    const cached = this.entries.get(key);
    if (cached && cached.expires > Date.now()) {
      this.hits++;
      this.entries.delete(key);
      this.entries.set(key, cached);
      if (cached.error) throw cached.error;
      return cached;
    }
    if (cached) this.remove(key);
    if (this.pending.has(key)) {
      this.hits++;
      return this.pending.get(key);
    }
    if (this.lane(url.host).waiters.length >= this.maxQueued) throw new Error('Stream fetch capacity reached');
    this.misses++;
    const request = this.loadQueued(url);
    this.pending.set(key, request);
    try {
      const entry = await request;
      this.store(key, entry);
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

  get active() { return [...this.hosts.values()].reduce((sum, lane) => sum + lane.active, 0); }
  get queued() { return [...this.hosts.values()].reduce((sum, lane) => sum + lane.waiters.length, 0); }

  lane(host) {
    if (!this.hosts.has(host)) this.hosts.set(host, { active: 0, waiters: [] });
    return this.hosts.get(host);
  }

  async loadQueued(url) {
    const lane = this.lane(url.host);
    if (lane.active < this.maxPending) lane.active++;
    else await new Promise(resolve => lane.waiters.push(resolve));
    try { return await this.load(url); }
    finally {
      const next = lane.waiters.shift();
      if (next) next(); else lane.active--;
    }
  }

  store(key, entry) {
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

  async load(initialUrl) {
    let url = this.tokens ? await this.tokens.sign(initialUrl) : initialUrl;
    const signal = AbortSignal.timeout(15000);
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (!this.allowedHosts.has(url.host) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Unlisted redirect host');
      }
      if (isDirectStream(url)) return { redirect: url.href, body: Buffer.alloc(0), expires: Date.now() + this.masterTtl };
      const response = await this.fetchImpl(url, { signal, redirect: 'manual' });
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
      let ttl = media ? this.segmentTtl : this.playlistTtl;
      if (playlist) {
        const text = body.toString('utf8');
        if (!text.startsWith('#EXTM3U')) throw new Error('Invalid playlist');
        const target = /^#EXT-X-TARGETDURATION:(\d+)\s*$/m.exec(text);
        const master = /^#EXT-X-(?:STREAM-INF|I-FRAME-STREAM-INF|MEDIA):/m.test(text);
        ttl = master ? this.masterTtl : target ? Math.max(this.playlistTtl, Math.min(5000, Number(target[1]) * 500)) : this.playlistTtl;
        body = Buffer.from(rewritePlaylist(text, url, this.allowedHosts));
      }
      return { playlist, body, type: playlist ? 'application/vnd.apple.mpegurl' : type,
        maxAge: !playlist && media ? Math.floor(this.segmentTtl / 1000) : 0, expires: Date.now() + ttl };
    }
    throw new Error('Too many redirects');
  }
}
