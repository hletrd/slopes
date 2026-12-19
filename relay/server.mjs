import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { HlsCache } from './hls.mjs';
import { createUpstream } from './upstream.mjs';
import { sourceOf, Warmer } from './warm.mjs';
import { S3Bucket } from './s3.mjs';
import { parseQuiet, S3Backend, Timelapse, TimelapseStore } from './timelapse.mjs';
import { isDirectStream } from '../stream-routing.mjs';
import { MujuTokens } from './muju-token.mjs';
import { VideoDecoder } from './video-decoder.mjs';

const require = createRequire(import.meta.url);
// VP9 viewers may queue a join burst; beyond this backlog they skip to the next keyframe instead of falling behind.
const VIDEO_BACKLOG = 256 * 1024;
const MAX_GOP = 64;
const OFFLINE_AFTER = 5 * 60 * 1000;
const OFFLINE_TTL = 60 * 60 * 1000;
const IMAGE_TTL = 5000;
const THUMBNAIL_TTL = 60 * 1000;
const FRESH_SEGMENT = 2 * 60 * 1000;   // A warm camera's newest segment older than this is not a current picture.
const playlistUris = text => text.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#'));
const { WespConnection, decryptSiteInfo } = require('../vivaldi.js');

export class CameraPool {
  constructor({ createConnection, createDecoder = (codec, onFrame, onError, options) => new VideoDecoder(codec, onFrame, onError, options),
    idleMs = 15000, retryMs = 1000, staleMs = 30000 }) {
    Object.assign(this, { createConnection, createDecoder, idleMs, retryMs, staleMs });
    this.cameras = new Map();
    this.sent = { jpeg: 0, vp9: 0 };
    // Each camera's last frame and failure, kept after its viewers leave so the site can list dark channels.
    this.history = new Map();
  }

  remember(key) {
    let entry = this.history.get(key);
    if (!entry) {
      entry = { lastFrame: 0, failedAt: 0, error: null };
      this.history.set(key, entry);
    }
    return entry;
  }

  // A camera is offline when its latest attempt failed and it has sent nothing for OFFLINE_AFTER. Entries expire after
  // OFFLINE_TTL so a recovered camera returns to its place once someone watches it again.
  offline(now = Date.now()) {
    return [...this.history].filter(([, entry]) => entry.failedAt > entry.lastFrame
      && now - entry.lastFrame > OFFLINE_AFTER && now - entry.failedAt < OFFLINE_TTL).map(([key]) => key);
  }

  // JPEG viewers get [timestamp][JPEG]. VP9 viewers get [type][timestamp][data], where type 0 is a VP9 delta frame,
  // 1 a VP9 keyframe and 2 a JPEG shown until video is available.
  subscribe(key, client, format = 'jpeg') {
    let camera = this.cameras.get(key);
    if (!camera) {
      camera = { key, clients: new Map(), connection: null, idle: null, retry: null, watchdog: null,
        packet: null, bridge: null, gop: [], lastFrame: 0, lastVideo: 0, failures: 0, frames: 0, bytes: 0,
        videoFrames: 0, videoBytes: 0, dropped: 0, attempts: 0,
        decoder: null, codec: null, error: null, preferEncoded: false, passthroughJpeg: false };
      this.cameras.set(key, camera);
    }
    clearTimeout(camera.idle);
    camera.idle = null;
    const viewer = { video: format === 'vp9', needsKey: true };
    camera.clients.set(client, viewer);
    if (viewer.video && camera.gop.length) {
      // A new viewer needs the frames since the last keyframe to decode the current picture.
      for (const packet of camera.gop) this.deliver(client, packet, 'vp9');
      viewer.needsKey = false;
    } else if (camera.packet && Date.now() - camera.lastFrame < 5000) {
      this.send(camera, client, viewer.video ? camera.bridge : camera.packet, viewer.video ? 'vp9' : 'jpeg');
    }
    if (!camera.connection && !camera.retry) this.connect(camera);
    return () => {
      camera.clients.delete(client);
      if (!camera.clients.size && !camera.idle) {
        camera.idle = setTimeout(() => this.stop(camera), this.idleMs);
      }
    };
  }

  send(camera, client, packet, format = 'jpeg') {
    if (client.readyState !== WebSocket.OPEN) return false;
    if (client.bufferedAmount > 0) { camera.dropped++; return false; }
    return this.deliver(client, packet, format);
  }

  deliver(client, packet, format) {
    if (client.readyState !== WebSocket.OPEN) return false;
    this.sent[format] += packet.length;
    client.send(packet, { binary: true }, error => { if (error) client.terminate(); });
    return true;
  }

  sendVideo(camera, client, viewer, packet, key) {
    if (viewer.needsKey && !key) return;
    if (client.bufferedAmount > VIDEO_BACKLOG) { camera.dropped++; viewer.needsKey = true; return; }
    if (this.deliver(client, packet, 'vp9')) viewer.needsKey = false;
  }

  resetVideo(camera) {
    camera.gop = [];
    camera.lastVideo = 0;
    for (const viewer of camera.clients.values()) viewer.needsKey = true;
  }

  connect(camera) {
    if (!camera.clients.size) return;
    camera.attempts++;
    const connection = this.createConnection(camera.key, { preferEncoded: camera.preferEncoded });
    camera.connection = connection;
    let closed = false;
    const retry = error => {
      if (closed || camera.connection !== connection) return;
      closed = true;
      if (!camera.frames && connection.videoEncoding === 3 && connection.state === 'streaming') camera.preferEncoded = true;
      clearTimeout(camera.watchdog);
      connection.disconnect();
      camera.decoder?.close();
      camera.decoder = null;
      camera.error = String(error || 'source_stalled').slice(0, 300);
      Object.assign(this.remember(camera.key), { failedAt: Date.now(), error: camera.error });
      camera.connection = null;
      camera.packet = null;
      this.resetVideo(camera);
      if (camera.clients.size) {
        const delay = Math.min(this.retryMs * 2 ** Math.min(camera.failures++, 5), 30000);
        camera.retry = setTimeout(() => { camera.retry = null; this.connect(camera); }, delay);
      }
    };
    const armWatchdog = () => {
      clearTimeout(camera.watchdog);
      camera.watchdog = setTimeout(retry, this.staleMs);
    };
    connection.onReady = () => connection.startVideo();
    connection.onError = retry;
    const deliverFrame = (jpeg, timestamp) => {
      if (closed || camera.connection !== connection || jpeg.length > 4 * 1024 * 1024) return;
      const packet = Buffer.allocUnsafe(8 + jpeg.length);
      packet.writeDoubleBE(timestamp, 0);
      jpeg.copy(packet, 8);
      const bridge = Buffer.allocUnsafe(9 + jpeg.length);
      bridge[0] = 2;
      packet.copy(bridge, 1);
      camera.packet = packet;
      camera.bridge = bridge;
      camera.lastFrame = Date.now();
      this.remember(camera.key).lastFrame = camera.lastFrame;
      camera.failures = 0;
      camera.error = null;
      camera.frames++;
      camera.bytes += jpeg.length;
      armWatchdog();
      // VP9 viewers see JPEG while the camera has no video output or while they wait for a keyframe.
      const noVideo = !camera.lastVideo;
      for (const [client, viewer] of camera.clients) {
        if (!viewer.video) this.send(camera, client, packet);
        else if (noVideo || viewer.needsKey) this.send(camera, client, bridge, 'vp9');
      }
    };
    const deliverVideo = (frame, key, timestamp) => {
      if (closed || camera.connection !== connection) return;
      const packet = Buffer.allocUnsafe(9 + frame.length);
      packet[0] = key ? 1 : 0;
      packet.writeDoubleBE(timestamp, 1);
      frame.copy(packet, 9);
      if (key) camera.gop = [];
      if (camera.gop.length >= MAX_GOP) camera.gop = [];
      else if (key || camera.gop.length) camera.gop.push(packet);
      camera.lastVideo = Date.now();
      camera.videoFrames++;
      camera.videoBytes += frame.length;
      for (const [client, viewer] of camera.clients) if (viewer.video) this.sendVideo(camera, client, viewer, packet, key);
    };
    connection.onFrame = async (blob, timestamp) => deliverFrame(Buffer.from(await blob.arrayBuffer()), timestamp);
    connection.onEncodedFrame = (bytes, codec, timestamp) => {
      if (closed || camera.connection !== connection) return;
      if (codec !== camera.codec) { camera.decoder?.close(); camera.decoder = null; camera.codec = codec; this.resetVideo(camera); }
      if (codec === 3 && camera.passthroughJpeg) { deliverFrame(Buffer.from(bytes), timestamp); return; }
      // JPEG is recompressed to cut viewer bandwidth; if FFmpeg rejects it before producing a frame, later connections
      // pass it through unchanged. A decoder that worked and then died is simply restarted.
      const frames = camera.frames;
      const failed = error => { if (codec === 3 && camera.frames === frames) camera.passthroughJpeg = true; retry(error); };
      if (!camera.decoder) {
        camera.decoder = this.createDecoder(codec, deliverFrame, failed, { frameRate: connection.videoFrameRate, onVideo: deliverVideo });
      }
      return camera.decoder.write(bytes, timestamp);
    };
    armWatchdog();
    try { connection.connect(); } catch (_) { retry(); }
  }

  // The newest JPEG of a camera for the timelapse: the running stream's last frame, or else the first frame of a short
  // connection that ends like a viewer leaving (the upstream closes idleMs later).
  snapshot(key, { timeoutMs = 20000, maxAge = 60000 } = {}) {
    const running = this.cameras.get(key);
    if (running?.packet && Date.now() - running.lastFrame < maxAge) return Promise.resolve(Buffer.from(running.packet.subarray(8)));
    return new Promise((resolve, reject) => {
      let done = false;
      let unsubscribe = null;
      const finish = (error, jpeg) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        client.readyState = WebSocket.CLOSED;
        unsubscribe?.();
        if (error) reject(error); else resolve(jpeg);
      };
      const client = { readyState: WebSocket.OPEN, bufferedAmount: 0, terminate() {},
        send(packet, options, callback) { callback?.(); finish(null, Buffer.from(packet.subarray(8))); } };
      const timer = setTimeout(() => finish(new Error(this.cameras.get(key)?.error || 'No frame in time')), timeoutMs);
      unsubscribe = this.subscribe(key, client, 'jpeg');
      if (done) unsubscribe();
    });
  }

  stop(camera) {
    clearTimeout(camera.idle);
    clearTimeout(camera.retry);
    clearTimeout(camera.watchdog);
    camera.connection?.disconnect();
    camera.decoder?.close();
    camera.decoder = null;
    camera.connection = null;
    this.cameras.delete(camera.key);
  }

  close() {
    for (const camera of this.cameras.values()) this.stop(camera);
  }

  stats() {
    return [...this.cameras.values()].map(camera => ({ key: camera.key, viewers: camera.clients.size,
      videoViewers: [...camera.clients.values()].filter(viewer => viewer.video).length,
      upstream: camera.connection ? 1 : 0, attempts: camera.attempts, frames: camera.frames,
      bytes: camera.bytes, videoFrames: camera.videoFrames, videoBytes: camera.videoBytes, dropped: camera.dropped,
      lastFrame: camera.lastFrame, codec: camera.codec, error: camera.error }));
  }
}

export function createRelay({ cameras, allowedHosts, imageUrls = [], createConnection,
  allowedOrigins = ['http://ski.atik.kr', 'https://ski.atik.kr'], idleMs, retryMs, staleMs, maxClients = 2048, maxPerIp = 64,
  fetchImpl, tokens, via, splitHosts, upstream, cacheBytes, warmCatalog, timelapse: timelapseOptions }) {
  const pool = new CameraPool({ createConnection, idleMs, retryMs, staleMs });
  const hls = new HlsCache({ allowedHosts: new Set(allowedHosts), fetchImpl, tokens, via, splitHosts,
    ...(cacheBytes ? { maxBytes: cacheBytes } : {}) });
  // With a catalog, every relayed HLS camera downloads continuously (warm.mjs); viewers are served from the cache.
  const warmer = warmCatalog ? new Warmer({ hls, catalogPath: warmCatalog }) : null;
  warmer?.start();
  // Still cameras are small devices on plain HTTP; one fetch every IMAGE_TTL serves every viewer. Only the exact
  // picture URLs from the catalog are fetched, so viewers cannot reach other camera endpoints or bypass the cache.
  const imageAllowed = new Set(imageUrls);
  const images = new HlsCache({ allowedHosts: new Set(imageUrls.map(value => value.split('/')[0])), fetchImpl,
    playlistTtl: IMAGE_TTL, errorTtl: IMAGE_TTL, maxObjectBytes: 4 * 1024 * 1024, maxPending: 4, maxQueued: 16 });
  // Pages cannot read frames out of a YouTube player, so captures on phones use the stream's live thumbnail.
  const thumbnails = new HlsCache({ allowedHosts: new Set(['i.ytimg.com']), fetchImpl, playlistTtl: THUMBNAIL_TTL,
    maxObjectBytes: 2 * 1024 * 1024, maxBytes: 16 * 1024 * 1024, maxPending: 4, maxQueued: 16 });
  const timelapse = timelapseOptions ? createTimelapse() : null;
  timelapse?.start().catch(error => console.error(`timelapse: ${error.message}`));
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const perIp = new Map();
  const server = createServer(async (request, response) => {
    let url;
    try { url = new URL(request.url, 'http://localhost'); }
    catch (_) { response.writeHead(400).end(); return; }
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (allowedOrigins.includes(request.headers.origin)) {
      response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
      response.setHeader('Vary', 'Origin');
    }
    if (url.pathname === '/healthz') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ cameras: pool.stats(), clients: wsServer.clients.size, sent: pool.sent,
        history: [...pool.history].map(([key, entry]) => ({ key, ...entry })),
        hls: { entries: hls.entries.size, bytes: hls.bytes, pending: hls.pending.size,
          active: hls.active, queued: hls.queued, hits: hls.hits, misses: hls.misses, unavailable: hls.unavailable, backoff: hls.backoff,
          streams: hls.streams.size, connections: upstream?.connections }, warm: warmer?.stats ?? null,
        timelapse: timelapse?.stats ?? null }));
      return;
    }
    if (url.pathname === '/relay/vivaldi/status' && ['GET', 'HEAD'].includes(request.method)) {
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Cache-Control', 'public, max-age=60');
      response.setHeader('Vary', 'Origin');
      response.end(JSON.stringify({ offline: pool.offline() }));
      return;
    }
    const thumbnail = /^\/relay\/youtube\/([\w-]{11})\/((?:maxres|hq)default_live\.jpg)$/.exec(url.pathname);
    const still = /^\/relay\/image\/http\/([^/]+)(\/.*)$/.exec(url.pathname);
    if ((thumbnail || still) && ['GET', 'HEAD'].includes(request.method)) {
      if (still && !imageAllowed.has(`${still[1]}${still[2]}${url.search}`)) { response.writeHead(403).end(); return; }
      try {
        const entry = await (thumbnail ? thumbnails.get(`https://i.ytimg.com/vi/${thumbnail[1]}/${thumbnail[2]}`) : images.get(`http://${still[1]}${still[2]}${url.search}`));
        if (!/^image\/(?:jpeg|png|webp)$/i.test(entry.type)) throw new Error('Not an image');
        response.setHeader('Content-Type', entry.type);
        response.setHeader('Content-Length', entry.body.length);
        response.end(request.method === 'HEAD' ? undefined : entry.body);
      } catch (_) {
        if (!response.headersSent) response.writeHead(502).end();
      }
      return;
    }
    const match = /^\/relay\/hls\/(https?)\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!match || !['GET', 'HEAD'].includes(request.method)) { response.writeHead(404).end(); return; }
    if (!hls.allowedHosts.has(match[2])) { response.writeHead(403).end(); return; }
    try {
      const entry = await hls.get(`${match[1]}://${match[2]}${match[3]}${url.search}`);
      if (entry.redirect) { response.writeHead(307, { Location: entry.redirect }).end(); return; }
      response.setHeader('Content-Type', entry.type);
      response.setHeader('Accept-Ranges', 'bytes');
      let body = entry.body;
      if (request.headers.range) {
        const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
        const start = range && (range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2])));
        const end = range && (range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1);
        if (!range || (!range[1] && !range[2]) || start > end || start >= body.length) {
          response.writeHead(416, { 'Content-Range': `bytes */${body.length}` }).end(); return;
        }
        response.statusCode = 206;
        response.setHeader('Content-Range', `bytes ${start}-${end}/${body.length}`);
        body = body.subarray(start, end + 1);
      }
      if (entry.maxAge) response.setHeader('Cache-Control', `public, max-age=${entry.maxAge}, immutable`);
      response.setHeader('Content-Length', body.length);
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch (_) {
      response.writeHead(502).end('Stream temporarily unavailable');
    }
  });

  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {});
    let url;
    try { url = new URL(request.url, 'http://localhost'); }
    catch (_) { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return; }
    const match = /^\/relay\/vivaldi\/([A-Z0-9]+)\/([1-9][0-9]?)(\/vp9)?$/.exec(url.pathname);
    const key = match && `${match[1]}:${match[2]}`;
    const origin = request.headers.origin;
    const ip = request.headers['x-real-ip'] || request.socket.remoteAddress;
    const reject = status => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    if (!key || !cameras.has(key) || url.search) { reject('404 Not Found'); return; }
    if (!allowedOrigins.includes(origin)) { reject('403 Forbidden'); return; }
    if (wsServer.clients.size >= maxClients || (perIp.get(ip) || 0) >= maxPerIp) {
      reject('429 Too Many Requests'); return;
    }
    wsServer.handleUpgrade(request, socket, head, client => {
      perIp.set(ip, (perIp.get(ip) || 0) + 1);
      client.alive = true;
      client.on('pong', () => { client.alive = true; });
      client.on('error', () => {});
      client.on('message', () => client.close(1008, 'Read only'));
      const unsubscribe = pool.subscribe(key, client, match[3] ? 'vp9' : 'jpeg');
      client.once('close', () => {
        unsubscribe();
        const count = perIp.get(ip) - 1;
        if (count) perIp.set(ip, count); else perIp.delete(ip);
      });
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of wsServer.clients) {
      if (!client.alive) { client.terminate(); continue; }
      client.alive = false;
      client.ping();
    }
  }, 20000);
  heartbeat.unref();
  // Timelapse frames come from what the relay fetches anyway: a warm camera's newest cached segment, the YouTube
  // thumbnail and still picture caches, and a Vivaldi camera's running stream or a short connection to it. Sources that
  // viewers play directly get one playlist and one segment per capture through their own cache, with the same
  // per-camera connection, pacing and backoff rules. A source in backoff gives no frame.
  function createTimelapse() {
    const direct = new HlsCache({ allowedHosts: hls.allowedHosts, fetchImpl, via, followDirect: true,
      maxBytes: 32 * 1024 * 1024, maxPending: 4, maxQueued: 32 });
    const newestSegment = async (cache, master) => {
      let media = master;
      let text = (await cache.get(master)).body.toString('utf8');
      if (/^#EXT-X-STREAM-INF:/m.test(text)) {   // A master playlist: the first variant, as the warmer follows.
        media = sourceOf(playlistUris(text)[0], master);
        text = (await cache.get(media)).body.toString('utf8');
      }
      if (/^#EXT-X-MAP:/m.test(text)) throw new Error('Fragmented MP4 segments are not supported');
      const newest = playlistUris(text).at(-1);
      if (!newest) throw new Error('Empty playlist');
      return (await cache.get(sourceOf(newest, media))).body;
    };
    const capture = {
      hls: async camera => {
        const url = new URL(camera.source);
        if (!hls.allowedHosts.has(url.host)) throw new Error('Unlisted stream host');
        if (isDirectStream(url)) return { bytes: await newestSegment(direct, camera.source), format: 'mpegts' };
        if (!warmer) return { bytes: await newestSegment(hls, camera.source), format: 'mpegts' };
        const warm = warmer.cameras.get(camera.source);
        const cached = warm?.last && Date.now() - warm.lastSegment < FRESH_SEGMENT && hls.peek(warm.last);
        if (!cached) throw new Error(`No fresh segment${warm?.error ? `: ${warm.error}` : ''}`);
        return { bytes: cached.body, format: 'mpegts' };
      },
      youtube: async camera => {
        let failure = null;
        for (const name of ['maxresdefault_live.jpg', 'hqdefault_live.jpg']) {
          try {
            const entry = await thumbnails.get(`https://i.ytimg.com/vi/${camera.source}/${name}`);
            if (/^image\/jpeg$/i.test(entry.type)) return { bytes: entry.body, format: 'jpeg' };
            failure = new Error('Not a JPEG');
          } catch (error) { failure = error; }
        }
        throw failure;
      },
      image: async camera => {
        const url = new URL(camera.source);
        if (url.protocol !== 'http:' || !imageAllowed.has(`${url.host}${url.pathname}${url.search}`)) throw new Error('Unlisted picture');
        const entry = await images.get(url.href);
        if (!/^image\/jpeg$/i.test(entry.type)) throw new Error('Not a JPEG');
        return { bytes: entry.body, format: 'jpeg' };
      },
      vivaldi: async camera => {
        if (!cameras.has(camera.source)) throw new Error('Unlisted camera');
        return { bytes: await pool.snapshot(camera.source), format: 'jpeg' };
      },
    };
    const { dir, backend, catalogPath, quiet = '01:00-06:50', keepDays = 3, maxBytes = 4 * 1024 ** 3, now, readCatalog } = timelapseOptions;
    const quietHours = parseQuiet(quiet);
    const store = new TimelapseStore({ ...(backend ? { backend } : { dir }), keepDays, maxBytes, quiet: quietHours });
    return new Timelapse({ store, quiet: quietHours, capture,
      readCatalog: readCatalog || (() => readFile(catalogPath, 'utf8').then(JSON.parse)), ...(now ? { now } : {}) });
  }

  return { server, pool, hls, timelapse, close: async () => {
    clearInterval(heartbeat);
    for (const client of wsServer.clients) client.terminate();
    await new Promise(resolve => wsServer.close(resolve));
    pool.close();
    warmer?.stop();
    timelapse?.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(await readFile(process.env.RELAY_CONFIG || new URL('config.json', import.meta.url)));
  const params = await decryptSiteInfo(config.siteInfoText);
  const upstream = createUpstream();
  const relay = createRelay({ cameras: new Set(config.cameras), allowedHosts: config.allowedHosts, imageUrls: config.imageUrls,
    allowedOrigins: config.allowedOrigins, maxClients: config.maxClients, maxPerIp: config.maxPerIp, tokens: new MujuTokens(),
    via: JSON.parse(process.env.RELAY_VIA || '{}'),
    fetchImpl: upstream.fetch, upstream,
    cacheBytes: Number(process.env.RELAY_CACHE_MB || 0) * 1024 * 1024,
    warmCatalog: process.env.RELAY_WARM_CATALOG,
    // TIMELAPSE_S3_BUCKET (S3, with the AWS_* credentials) or TIMELAPSE_DIR (a directory) turns the timelapse on; the
    // catalog is the warmer's unless TIMELAPSE_CATALOG names another.
    timelapse: process.env.TIMELAPSE_S3_BUCKET || process.env.TIMELAPSE_DIR ? { dir: process.env.TIMELAPSE_DIR,
      backend: process.env.TIMELAPSE_S3_BUCKET ? new S3Backend(new S3Bucket({ bucket: process.env.TIMELAPSE_S3_BUCKET,
        region: process.env.TIMELAPSE_S3_REGION || 'ap-northeast-2' }), process.env.TIMELAPSE_S3_PREFIX ?? 'timelapse/') : null,
      catalogPath: process.env.TIMELAPSE_CATALOG || process.env.RELAY_WARM_CATALOG || new URL('../links.json', import.meta.url),
      quiet: process.env.TIMELAPSE_QUIET ?? '01:00-06:50', keepDays: Number(process.env.TIMELAPSE_DAYS || 3),
      maxBytes: Number(process.env.TIMELAPSE_MAX_MB || 4096) * 1024 * 1024 } : null,
    splitHosts: new Set((process.env.RELAY_SPLIT_HOSTS || '').split(',').filter(Boolean)),
    createConnection: (key, options) => {
      const [serial, channel] = key.split(':');
      return new WespConnection({ ...params, ...options, serial, channel: Number(channel), WebSocket,
        webSocketOptions: { maxPayload: 4 * 1024 * 1024, handshakeTimeout: 10000, perMessageDeflate: false,
          origin: 'https://mice.sonohotelsresorts.com' } });
    } });
  relay.server.listen(Number(process.env.PORT || 8790), process.env.HOST || '127.0.0.1', () => {
    console.log('Slopes relay listening');
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
    await relay.close();
    process.exit(0);
  });
}
