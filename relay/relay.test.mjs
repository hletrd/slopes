import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { WebSocket } from 'ws';
import { createRelay, CameraPool } from './server.mjs';
import { HlsCache, rewritePlaylist } from './hls.mjs';
import { createEgressProxy } from './egress-proxy.mjs';
import { connectionPacer, createUpstream } from './upstream.mjs';
import { relayedStreams, sourceOf, Warmer } from './warm.mjs';
import { MujuTokens } from './muju-token.mjs';
import { relayVideoUrl } from '../stream-routing.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const flush = () => new Promise(resolve => setImmediate(resolve));
const { WespConnection } = createRequire(import.meta.url)('../vivaldi.js');
async function waitFor(check) {
  const until = Date.now() + 1000;
  while (!check()) {
    if (Date.now() > until) assert.fail('Condition timed out');
    await sleep(5);
  }
}

function fakeUpstreams() {
  const connections = [];
  return { connections, createConnection: key => {
    const connection = { key, stopped: false, starts: 0,
      connect() { this.onReady(); },
      startVideo() { this.starts++; },
      disconnect() { this.stopped = true; },
      frame(bytes = [255, 216, 255, 217], time = 123456789) { this.onFrame(new Blob([new Uint8Array(bytes)]), time); } };
    connections.push(connection);
    return connection;
  } };
}

test('multiple viewers share one upstream and receive identical JPEG frames', async t => {
  const upstreams = fakeUpstreams();
  const relay = createRelay({ cameras: new Set(['TEST:1']), allowedHosts: [], ...upstreams, idleMs: 20 });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.server.address().port}/relay/vivaldi/TEST/1`;
  const a = new WebSocket(url, { origin: 'http://ski.atik.kr' });
  const b = new WebSocket(url, { origin: 'http://ski.atik.kr' });
  await Promise.all([once(a, 'open'), once(b, 'open')]);
  assert.equal(upstreams.connections.length, 1);
  const frames = [once(a, 'message'), once(b, 'message')];
  upstreams.connections[0].frame();
  const [[first], [second]] = await Promise.all(frames);
  assert.deepEqual(first, second);
  assert.equal(first.readDoubleBE(0), 123456789);
  assert.deepEqual([...first.subarray(8)], [255, 216, 255, 217]);
  a.close();
  await once(a, 'close');
  await sleep(30);
  assert.equal(upstreams.connections[0].stopped, false);
  b.close();
  await once(b, 'close');
  await waitFor(() => relay.pool.cameras.size === 0);
  assert.equal(upstreams.connections[0].stopped, true);
});

test('resubscribe during idle grace reuses upstream and still cleans up later', async () => {
  const upstreams = fakeUpstreams();
  const pool = new CameraPool({ ...upstreams, idleMs: 25 });
  const client = { readyState: 1, bufferedAmount: 0, send() {} };
  pool.subscribe('TEST:1', client)();
  await sleep(5);
  const unsubscribe = pool.subscribe('TEST:1', client);
  await sleep(30);
  assert.equal(upstreams.connections.length, 1);
  assert.equal(upstreams.connections[0].stopped, false);
  unsubscribe();
  await waitFor(() => pool.cameras.size === 0);
});

test('slow viewers drop frames without blocking healthy viewers', async () => {
  const upstreams = fakeUpstreams();
  const pool = new CameraPool(upstreams);
  let received = 0;
  pool.subscribe('TEST:1', { readyState: 1, bufferedAmount: 100, send() { assert.fail('Slow viewer queued frame'); } });
  pool.subscribe('TEST:1', { readyState: 1, bufferedAmount: 0, send() { received++; } });
  upstreams.connections[0].frame();
  await waitFor(() => received === 1);
  assert.equal(pool.stats()[0].dropped, 1);
  pool.close();
});

test('upstream errors retry once for all viewers; stopping cancels retries', async () => {
  const upstreams = fakeUpstreams();
  const pool = new CameraPool({ ...upstreams, retryMs: 10, idleMs: 5 });
  const unsubscribe = pool.subscribe('TEST:1', { readyState: 1, bufferedAmount: 0, send() {} });
  upstreams.connections[0].onError('disconnected');
  upstreams.connections[0].onError('duplicate');
  await waitFor(() => upstreams.connections.length === 2);
  assert.equal(upstreams.connections[0].stopped, true);
  upstreams.connections[1].onError('disconnected');
  unsubscribe();
  await waitFor(() => pool.cameras.size === 0);
  await sleep(30);
  assert.equal(upstreams.connections.length, 2);
});

test('cameras that fail without frames are listed offline after their viewers leave', async t => {
  const upstreams = fakeUpstreams();
  const relay = createRelay({ cameras: new Set(['DEAD:1', 'LIVE:2']), allowedHosts: [], ...upstreams, retryMs: 5, idleMs: 5 });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.close());
  const viewer = { readyState: 1, bufferedAmount: 0, send() {} };
  const leaveDead = relay.pool.subscribe('DEAD:1', viewer);
  const leaveLive = relay.pool.subscribe('LIVE:2', viewer);
  upstreams.connections[0].onError('disconnected');
  upstreams.connections[1].onFrame(new Blob([new Uint8Array([255, 216, 255, 217])]), 1);
  await waitFor(() => relay.pool.history.get('LIVE:2')?.lastFrame);
  upstreams.connections[1].onError('source_stalled');
  leaveDead();
  leaveLive();
  await waitFor(() => relay.pool.cameras.size === 0);
  // A camera that sent frames recently is not offline after one failure; one that never did is, until the entry expires.
  assert.deepEqual(relay.pool.offline(), ['DEAD:1']);
  assert.deepEqual(relay.pool.offline(Date.now() + 6 * 60 * 1000), ['DEAD:1', 'LIVE:2']);
  assert.deepEqual(relay.pool.offline(Date.now() + 61 * 60 * 1000), []);
  const response = await fetch(`http://127.0.0.1:${relay.server.address().port}/relay/vivaldi/status`);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=60');
  assert.deepEqual(await response.json(), { offline: ['DEAD:1'] });
});

test('unknown cameras and foreign origins never start upstream connections', async t => {
  const upstreams = fakeUpstreams();
  const relay = createRelay({ cameras: new Set(['TEST:1']), allowedHosts: [], ...upstreams });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.close());
  for (const [path, origin, status] of [['TEST/2', 'http://ski.atik.kr', 404], ['TEST/1', 'https://other.test', 403]]) {
    const client = new WebSocket(`ws://127.0.0.1:${relay.server.address().port}/relay/vivaldi/${path}`, { origin });
    const code = await new Promise(resolve => {
      client.on('error', () => {});
      client.on('unexpected-response', (_, response) => { response.resume(); client.terminate(); resolve(response.statusCode); });
    });
    assert.equal(code, status);
  }
  assert.equal(upstreams.connections.length, 0);
});

test('HLS manifests rewrite nested lists, absolute segments, keys and initialization maps', () => {
  const text = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="../key.bin?token=x"\n#EXT-X-MAP:URI="init.mp4"\nchild/index.m3u8\nhttps://cdn.test/live/segment.ts\n';
  const result = rewritePlaylist(text, 'https://cdn.test/live/master.m3u8', new Set(['cdn.test']));
  assert.match(result, /URI="\/relay\/hls\/https\/cdn.test\/key.bin\?token=x"/);
  assert.match(result, /URI="\/relay\/hls\/https\/cdn.test\/live\/init.mp4"/);
  assert.match(result, /\/relay\/hls\/https\/cdn.test\/live\/child\/index.m3u8/);
  assert.match(result, /\/relay\/hls\/https\/cdn.test\/live\/segment.ts/);
});

test('HLS cache combines concurrent requests and reuses segment data', async () => {
  let requests = 0;
  const cache = new HlsCache({ allowedHosts: new Set(['cdn.test']), fetchImpl: async () => {
    requests++;
    await sleep(10);
    return new Response('video');
  } });
  const responses = await Promise.all(Array.from({ length: 20 }, () => cache.get('https://cdn.test/segment.ts')));
  assert.equal(requests, 1);
  for (const response of responses) assert.equal(response.body.toString(), 'video');
  await cache.get('https://cdn.test/segment.ts');
  assert.equal(requests, 1);
  assert.equal(cache.hits, 20);
});

test('HLS live manifests expire quickly while segments remain cached', async () => {
  let requests = 0;
  const cache = new HlsCache({ allowedHosts: new Set(['cdn.test']), playlistTtl: 10, fetchImpl: async url => {
    requests++;
    return new Response(url.pathname.endsWith('.m3u8') ? '#EXTM3U\nsegment.ts' : 'video');
  } });
  await cache.get('https://cdn.test/index.m3u8');
  await cache.get('https://cdn.test/segment.ts');
  await sleep(20);
  await cache.get('https://cdn.test/index.m3u8');
  await cache.get('https://cdn.test/segment.ts');
  assert.equal(requests, 3);
});

test('cache size, response size, redirects and unknown hosts are bounded', async () => {
  let requests = 0;
  const cache = new HlsCache({ allowedHosts: new Set(['cdn.test']), maxBytes: 8, maxObjectBytes: 6, fetchImpl: async url => {
    requests++;
    if (url.pathname === '/redirect') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } });
    return new Response(url.pathname === '/large' ? '1234567' : '12345');
  } });
  await assert.rejects(cache.get('http://127.0.0.1/private'));
  assert.equal(requests, 0);
  await assert.rejects(cache.get('https://cdn.test/redirect'));
  assert.equal(requests, 1);
  await assert.rejects(cache.get('https://cdn.test/large'));
  assert.equal(cache.bytes, 0);
  await cache.get('https://cdn.test/a');
  await cache.get('https://cdn.test/b');
  assert.equal(cache.entries.size, 1);
  assert.equal(cache.bytes, 5);
});

test('HTTP byte ranges reuse cached upstream data', async t => {
  let requests = 0;
  const relay = createRelay({ cameras: new Set(), allowedHosts: ['cdn.test'], createConnection() {},
    fetchImpl: async () => { requests++; return new Response('0123456789'); } });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.close());
  const url = `http://127.0.0.1:${relay.server.address().port}/relay/hls/https/cdn.test/segment.mp4`;
  const a = await fetch(url, { headers: { range: 'bytes=2-4' } });
  assert.equal(a.status, 206);
  assert.equal(a.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await a.text(), '234');
  const b = await fetch(url, { headers: { range: 'bytes=-3' } });
  assert.equal(await b.text(), '789');
  const c = await fetch(url, { headers: { range: 'bytes=90-99' } });
  assert.equal(c.status, 416);
  assert.equal(c.headers.get('cache-control'), 'no-store');
  assert.equal(requests, 1);
});

test('still camera pictures are shared for a few seconds and only listed hosts serve images', async t => {
  const requests = [];
  const relay = createRelay({ cameras: new Set(), allowedHosts: [], createConnection() {},
    imageUrls: ['cam.test:8088/-wvhttp-01-/image.cgi?v=jpg:1280x720', 'page.test/index.html'],
    fetchImpl: async url => {
      requests.push(String(url));
      return url.host === 'page.test' ? new Response('<html>', { headers: { 'content-type': 'text/html' } })
        : new Response(new Uint8Array([255, 216, 255, 217]), { headers: { 'content-type': 'image/jpeg' } });
    } });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.server.address().port}/relay/image/http`;
  const a = await fetch(`${base}/cam.test:8088/-wvhttp-01-/image.cgi?v=jpg:1280x720`);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual([...new Uint8Array(await a.arrayBuffer())], [255, 216, 255, 217]);
  await (await fetch(`${base}/cam.test:8088/-wvhttp-01-/image.cgi?v=jpg:1280x720`)).arrayBuffer();
  assert.deepEqual(requests, ['http://cam.test:8088/-wvhttp-01-/image.cgi?v=jpg:1280x720']);
  assert.equal((await fetch(`${base}/other.test/image.jpg`)).status, 403);
  // Other endpoints and query strings on a listed camera are refused before any upstream request.
  assert.equal((await fetch(`${base}/cam.test:8088/-wvhttp-01-/control.cgi`)).status, 403);
  assert.equal((await fetch(`${base}/cam.test:8088/-wvhttp-01-/image.cgi?v=jpg:1280x720&x=1`)).status, 403);
  assert.equal((await fetch(`${base}/page.test/index.html`)).status, 502);
  assert.equal(requests.length, 2);
  const youtube = base.replace('image/http', 'youtube');
  assert.equal((await fetch(`${youtube}/kE62d_yM-t8/maxresdefault_live.jpg`)).status, 200);
  assert.equal(requests.at(-1), 'https://i.ytimg.com/vi/kE62d_yM-t8/maxresdefault_live.jpg');
  assert.equal((await fetch(`${youtube}/kE62d_yM-t8/other.jpg`)).status, 404);
});

test('WESP stream updates do not repeat login initialization or restart live video', () => {
  const connection = new WespConnection({ host: 'unused', port: 1 });
  let metadataRequests = 0;
  let starts = 0;
  connection._sendContentInfoReq = () => metadataRequests++;
  connection.onReady = () => { starts++; connection.startVideo(); };
  connection._sendVideoStart = () => {};
  connection.state = 'handshaking';
  connection._handleStreamInfo({ transmit: 1 });
  connection._handleEventMap({ transmit: 1 });
  connection._handleStreamInfo({ transmit: 2 });
  connection._handleEventMap({ transmit: 1 });
  assert.equal(metadataRequests, 1);
  assert.equal(starts, 1);
  assert.equal(connection.state, 'streaming');
});

test('HLS master lists, live lists and media have distinct cache lifetimes', async () => {
  const cache = new HlsCache({ allowedHosts: new Set(['cdn.test']), fetchImpl: async url => {
    if (url.pathname === '/master.m3u8') return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nlive.m3u8');
    if (url.pathname === '/live.m3u8') return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nsegment.ts');
    if (url.pathname === '/short.m3u8') return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts');
    if (url.pathname === '/long.m3u8') return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:20\n#EXTINF:20,\nsegment.ts');
    return new Response('data');
  } });
  const now = Date.now();
  const master = await cache.get('https://cdn.test/master.m3u8');
  const live = await cache.get('https://cdn.test/live.m3u8');
  const short = await cache.get('https://cdn.test/short.m3u8');
  const long = await cache.get('https://cdn.test/long.m3u8');
  const media = await cache.get('https://cdn.test/segment.ts');
  const key = await cache.get('https://cdn.test/key.bin');
  for (const [entry, ttl] of [[master, 30000], [live, 3000], [short, 1000], [long, 5000], [media, 300000], [key, 1000]]) {
    assert.ok(entry.expires >= now + ttl && entry.expires < now + ttl + 1000);
  }
  assert.equal(media.maxAge, 300);
  assert.equal(live.maxAge, 0);
  assert.equal(key.maxAge, 0);
});

test('upstream failures are briefly shared across repeated requests', async () => {
  let requests = 0;
  const cache = new HlsCache({ allowedHosts: new Set(['cdn.test']), errorTtl: 15, fetchImpl: async () => {
    requests++;
    return new Response(null, { status: 503 });
  } });
  await assert.rejects(cache.get('https://cdn.test/live.m3u8'));
  await assert.rejects(cache.get('https://cdn.test/live.m3u8'));
  assert.equal(requests, 1);
  await sleep(25);
  await assert.rejects(cache.get('https://cdn.test/live.m3u8'));
  assert.equal(requests, 2);
});

test('HTTP clients cache media while live playlists remain fresh', async t => {
  const relay = createRelay({ cameras: new Set(), allowedHosts: ['cdn.test'], createConnection() {},
    fetchImpl: async url => new Response(url.pathname.endsWith('.m3u8') ? '#EXTM3U\nsegment.ts' : 'video') });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.server.address().port}/relay/hls/https/cdn.test`;
  const media = await fetch(`${base}/segment.ts`);
  const playlist = await fetch(`${base}/live.m3u8`);
  assert.equal(media.headers.get('cache-control'), 'public, max-age=300, immutable');
  assert.equal(playlist.headers.get('cache-control'), 'no-store');
  await Promise.all([media.arrayBuffer(), playlist.arrayBuffer()]);
});

test('HTTPS CDN streams bypass the relay, including saved proxy URLs', () => {
  const source = 'https://live.yongpyong.co.kr/cam01/index.m3u8';
  for (const value of [source, '/relay/hls/https/live.yongpyong.co.kr/cam01/index.m3u8',
    'https://ski.atik.kr/relay/hls/https/live.yongpyong.co.kr/cam01/index.m3u8']) {
    assert.equal(relayVideoUrl(value), source);
  }
  assert.equal(relayVideoUrl('http://konjiam.live.cdn.cloudn.co.kr/konjiam/cam01.stream/playlist.m3u8'),
    '/relay/hls/http/konjiam.live.cdn.cloudn.co.kr/konjiam/cam01.stream/playlist.m3u8');
  assert.equal(relayVideoUrl('/stream_proxy/http/118.46.149.144:8080/ramdisk/cam0.m3u8'),
    '/relay/hls/http/118.46.149.144:8080/ramdisk/cam0.m3u8');
  const phoenix = 'https://streaming.phoenixhnr.co.kr/hls/bc_02_01.m3u8';
  for (const value of [phoenix, '/relay/hls/https/streaming.phoenixhnr.co.kr/hls/bc_02_01.m3u8']) {
    assert.equal(relayVideoUrl(value), phoenix);
  }
  assert.equal(relayVideoUrl('8:TW0014A15451'), '8:TW0014A15451');
  assert.equal(relayVideoUrl('https://www.youtube.com/watch?v=example'), 'https://www.youtube.com/watch?v=example');
});

test('old CDN relay requests redirect without fetching through our server', async t => {
  const relay = createRelay({ cameras: new Set(), allowedHosts: ['live.yongpyong.co.kr'], createConnection() {},
    fetchImpl() { assert.fail('CDN data must not be downloaded by the relay'); } });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.close());
  const response = await fetch(`http://127.0.0.1:${relay.server.address().port}/relay/hls/https/live.yongpyong.co.kr/cam01/index.m3u8`, { redirect: 'manual' });
  assert.equal(response.status, 307);
  assert.equal(response.headers.get('location'), 'https://live.yongpyong.co.kr/cam01/index.m3u8');
  assert.equal(relay.hls.bytes, 0);
});

test('playlist rewrites retain direct HTTPS CDN references', () => {
  const result = rewritePlaylist('#EXTM3U\nhttps://live.yongpyong.co.kr/cam01/index.m3u8\n',
    'https://origin.test/index.m3u8', new Set(['origin.test', 'live.yongpyong.co.kr']));
  assert.equal(result, '#EXTM3U\nhttps://live.yongpyong.co.kr/cam01/index.m3u8\n');
});

test('simultaneous camera requests wait for capacity instead of failing', async () => {
  let active = 0;
  let peak = 0;
  const cache = new HlsCache({ allowedHosts: new Set(['origin.test']), maxPending: 2, maxQueued: 32,
    fetchImpl: async () => {
      peak = Math.max(peak, ++active);
      await sleep(5);
      active--;
      return new Response('frame');
    } });
  const entries = await Promise.all(Array.from({ length: 20 }, (_, i) => cache.get(`https://origin.test/camera-${i}.ts`)));
  assert.equal(entries.length, 20);
  assert.equal(peak, 2);
  assert.equal(cache.active, 0);
  assert.equal(cache.queued, 0);
});

test('a host that hangs does not hold up the others, and a failed refresh keeps the last playlist', async () => {
  let fail = false;
  const cache = new HlsCache({ allowedHosts: new Set(['dead.test', 'live.test']), maxPending: 1, maxQueued: 1, playlistTtl: 1,
    fetchImpl: async url => {
      if (url.host === 'dead.test') return new Promise(() => {});
      if (fail) throw new Error('reset');
      return new Response('#EXTM3U\n#EXTINF:10,\na.ts');
    } });
  cache.get('http://dead.test/1.m3u8').catch(() => {});
  cache.get('http://dead.test/2.m3u8').catch(() => {});
  await assert.rejects(cache.get('http://dead.test/3.m3u8'), /capacity/);
  const first = await cache.get('http://live.test/a.m3u8');
  fail = true;
  await sleep(5);
  assert.equal(await cache.get('http://live.test/a.m3u8'), first);
});

const MUJU = 'http://muju.cache.cdn.cloudn.co.kr/mujuresort/_definst_/cam07.stream';
function mujuTokenPage(e, h, pages) {
  return async url => {
    pages.push(String(url));
    return new Response(`<video src="${MUJU}/playlist.m3u8?e=${e}&amp;h=${h}"></video>`);
  };
}

test('Muju stream requests use a fresh official token and share one cache entry', async () => {
  const pages = [];
  const upstream = [];
  const e = String(Math.floor(Date.now() / 1000) + 9 * 3600);
  const h = 'a'.repeat(32);
  const cache = new HlsCache({ allowedHosts: new Set(['muju.cache.cdn.cloudn.co.kr']),
    tokens: new MujuTokens({ fetchImpl: mujuTokenPage(e, h, pages) }),
    fetchImpl: async url => { upstream.push(url.href); return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nmedia_1.ts'); } });
  await cache.get(`${MUJU}/chunklist.m3u8?e=1745964224&h=${'0'.repeat(32)}`);
  await cache.get(`${MUJU}/chunklist.m3u8?e=1745964999&h=${'1'.repeat(32)}`);
  assert.equal(pages.length, 1);
  assert.match(pages[0], /webcam_popup_jh\.asp\?cam_num=07$/);
  assert.deepEqual(upstream, [`${MUJU}/chunklist.m3u8?e=${e}&h=${h}`]);
});

test('Muju tokens fall back to the viewer token when the official page fails', async () => {
  let pages = 0;
  const tokens = new MujuTokens({ fetchImpl: async () => { pages++; return new Response('', { status: 503 }); } });
  const original = new URL(`${MUJU}/playlist.m3u8?e=1&h=${'2'.repeat(32)}`);
  assert.equal((await tokens.sign(original)).href, original.href);
  assert.equal((await tokens.sign(original)).href, original.href);
  assert.equal(pages, 1);
  const other = new URL('http://cdn.test/live/playlist.m3u8?token=x');
  assert.equal(await tokens.sign(other), other);
  assert.equal(tokens.key(other), other.href);
});

test('High1 segments arrive in parts, are shared across sessions and fetched ahead', async () => {
  const media = Buffer.from(Array.from({ length: 3_000_001 }, (_, i) => i % 251));
  const ranges = [];
  let broken = false;
  const fetchImpl = async (url, { headers } = {}) => {
    if (url.pathname.endsWith('.m3u8')) return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:11\n#EXTINF:10,\nmedia_w11_4.ts\n#EXTINF:10,\nmedia_w11_5.ts\n');
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range).map(Number);
    ranges.push(`${url.pathname.split('/').pop()} ${start}`);
    const last = Math.min(end, media.length - 1);
    if (broken && start) return new Response('', { status: 404 });
    return new Response(media.subarray(start, last + 1), { status: 206, headers: { 'Content-Type': 'video/mp2t', 'Content-Range': `bytes ${start}-${last}/${media.length}` } });
  };
  const cache = new HlsCache({ allowedHosts: new Set(['59.30.12.195:1935']), splitHosts: new Set(['59.30.12.195:1935']), fetchImpl });
  const base = 'http://59.30.12.195:1935/live/_definst_/ch1.stream/';
  await cache.get(`${base}chunklist_w11.m3u8`);
  const ahead = await cache.get(`${base}media_w22_5.ts`);
  assert.ok(ahead.body.equals(media));
  assert.equal(ranges.length, 8);
  assert.ok(ranges.every(range => range.startsWith('media_w11_5.ts')));
  broken = true;
  await assert.rejects(cache.get(`${base}media_w22_6.ts`));
  assert.equal(cache.active, 0);
});

test('High1 segments that wait too long for a slot fail instead of piling up', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = '59.30.12.195:1935';
  const cache = new HlsCache({ allowedHosts: new Set([host]), splitHosts: new Set([host]), fetchImpl: () => new Promise(() => {}) });
  for (let i = 0; i < 4; i++) cache.get(`http://${host}/ch${i}.stream/media_w1_1.ts`).catch(() => {});
  await Promise.resolve();
  const late = assert.rejects(cache.get(`http://${host}/ch9.stream/media_w1_1.ts`), /waited too long/);
  await Promise.resolve();
  assert.equal(cache.queued, 1);
  t.mock.timers.tick(6000);
  await late;
  assert.equal(cache.queued, 0);
  assert.equal(cache.active, 4);
});

test('a host that stops accepting connections is left alone for a while, longer each time', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0;
  let up = false;
  const cache = new HlsCache({ allowedHosts: new Set(['blocked.test', 'other.test']), errorTtl: 0, random: () => 0.5, fetchImpl: async url => {
    calls++;
    if (url.host === 'blocked.test' && !up) throw new TypeError('fetch failed');
    return new Response('frame');
  } });
  for (let i = 0; i < 3; i++) await assert.rejects(cache.get(`http://blocked.test/${i}.ts`), /fetch failed/);
  await assert.rejects(cache.get('http://blocked.test/3.ts'), /Upstream unavailable/);
  assert.equal(calls, 3);
  assert.deepEqual(cache.unavailable.map(({ host }) => host), ['blocked.test']);
  assert.equal(cache.pausedFor('http://blocked.test/x.ts'), 15000);
  await cache.get('http://other.test/a.ts');
  t.mock.timers.tick(15000);
  await assert.rejects(cache.get('http://blocked.test/4.ts'), /fetch failed/);
  t.mock.timers.tick(15000);
  await assert.rejects(cache.get('http://blocked.test/5.ts'), /Upstream unavailable/);
  const [host] = cache.backoff.hosts.filter(({ key }) => key === 'blocked.test');
  assert.deepEqual({ ...host, until: host.until - Date.now() }, { key: 'blocked.test', failures: 4, wait: 30000, until: 15000,
    probing: false, error: 'fetch failed', kbps: null });
  t.mock.timers.tick(15000);
  up = true;
  await cache.get('http://blocked.test/6.ts');
  assert.deepEqual(cache.unavailable, []);
  assert.deepEqual(cache.backoff.hosts.map(({ key, failures }) => [key, failures]), [['blocked.test', 0], ['other.test', 0]]);
});

test('backoff grows with jitter up to ten minutes', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  let random = 0;
  const cache = new HlsCache({ allowedHosts: new Set(['down.test']), errorTtl: 0, random: () => random,
    fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  for (let i = 0; i < 3; i++) await assert.rejects(cache.get(`http://down.test/${i}.ts`));
  const pauses = [cache.pausedFor('http://down.test/x.ts')];
  for (let i = 0; i < 8; i++) {
    random = i % 2;
    t.mock.timers.tick(pauses.at(-1));
    await assert.rejects(cache.get(`http://down.test/p${i}.ts`), /fetch failed/);
    pauses.push(cache.pausedFor('http://down.test/x.ts'));
  }
  // Each wait doubles from 15 s to the 600 s cap; the pause is 80% to 120% of it.
  assert.deepEqual(pauses, [12000, 24000, 72000, 96000, 288000, 384000, 720000, 480000, 720000]);
});

test('after a pause only one download tries the host; the others fail at once', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0;
  let release;
  let fail = true;
  const cache = new HlsCache({ allowedHosts: new Set(['flaky.test']), errorTtl: 0, random: () => 0.5, fetchImpl: async () => {
    calls++;
    if (fail) throw new TypeError('fetch failed');
    if (!release) await new Promise(resolve => { release = resolve; });
    return new Response('segment');
  } });
  for (let i = 0; i < 3; i++) await assert.rejects(cache.get(`http://flaky.test/live/ch${i}.stream/media_1.ts`));
  t.mock.timers.tick(15000);
  fail = false;
  const probe = cache.get('http://flaky.test/live/ch0.stream/media_2.ts');
  await waitFor(() => release);
  for (let i = 1; i < 18; i++) await assert.rejects(cache.get(`http://flaky.test/live/ch${i}.stream/media_2.ts`), /Upstream unavailable/);
  assert.equal(cache.backoff.hosts[0].probing, true);
  release();
  await probe;
  assert.equal(calls, 4);
  await cache.get('http://flaky.test/live/ch1.stream/media_2.ts');
  assert.equal(calls, 5);
});

// A response whose body arrives in pieces, one every gap milliseconds, then stops (or ends).
function dribble(pieces, gap, { end = true } = {}) {
  return new ReadableStream({
    async pull(controller) {
      if (!pieces) { if (end) controller.close(); return new Promise(() => {}); }
      await sleep(gap);
      pieces--;
      controller.enqueue(new Uint8Array(1000));
    },
  });
}

test('a slow segment that keeps arriving is not cut off, and one that stops is', async () => {
  let calls = 0;
  const cache = new HlsCache({ allowedHosts: new Set(['slow.test']), idleTimeout: 100, errorTtl: 0, fetchImpl: async url => {
    calls++;
    return new Response(dribble(url.pathname.includes('stall') ? 1 : 15, 30, { end: !url.pathname.includes('stall') }),
      { headers: { 'Content-Type': 'video/mp2t' } });
  } });
  // 450 ms in all, over four times the idle timeout, on one request.
  const entry = await cache.get('http://slow.test/live/ch1.stream/media_1.ts');
  assert.equal(entry.body.length, 15000);
  assert.equal(calls, 1);
  assert.ok(cache.backoff.hosts[0].kbps > 0);
  const started = Date.now();
  await assert.rejects(cache.get('http://slow.test/live/ch1.stream/stall_2.ts'), error => error.name === 'TimeoutError');
  assert.ok(Date.now() - started < 1000);
  assert.equal(cache.backoff.hosts[0].failures, 1);
});

test('segments that never finish are capped, and playlists keep their short limit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cache = new HlsCache({ allowedHosts: new Set(['trickle.test']), idleTimeout: 10 ** 9, errorTtl: 0, fetchImpl: async () =>
    new Response(new ReadableStream({ pull: () => new Promise(() => {}) })) });
  const segment = assert.rejects(cache.get('http://trickle.test/live/ch1.stream/media_1.ts'), /took too long/);
  const playlist = assert.rejects(cache.get('http://trickle.test/live/ch2.stream/chunklist.m3u8'), /took too long/);
  await flush();
  t.mock.timers.tick(15000);
  await playlist;
  t.mock.timers.tick(105000);
  await segment;
});

test('stalled segments pause a slow host even while its playlists still arrive', async t => {
  let segments = 0;
  const host = 'wowza.test';
  const cache = new HlsCache({ allowedHosts: new Set([host]), idleTimeout: 20, errorTtl: 0, playlistTtl: 1, random: () => 0.5,
    fetchImpl: async url => {
      if (url.pathname.endsWith('.m3u8')) return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nmedia_1.ts\n');
      segments++;
      return new Response(dribble(1, 1, { end: false }));
    } });
  for (let i = 1; i <= 3; i++) {
    await cache.get(`http://${host}/live/_definst_/ch${i}.stream/chunklist.m3u8`);
    await assert.rejects(cache.get(`http://${host}/live/_definst_/ch${i}.stream/media_1.ts`), /stopped sending/);
  }
  await assert.rejects(cache.get(`http://${host}/live/_definst_/ch4.stream/chunklist.m3u8`), /Upstream unavailable/);
  assert.equal(segments, 3);
  assert.ok(cache.pausedFor(`http://${host}/live/_definst_/ch9.stream/chunklist.m3u8`) > 14000);
});

test('one camera that keeps failing is paused without pausing its host', async () => {
  let requests = 0;
  const cache = new HlsCache({ allowedHosts: new Set(['multi.test']), idleTimeout: 20, errorTtl: 0, random: () => 0.5, fetchImpl: async url => {
    requests++;
    if (url.pathname.includes('/ch1.stream/')) return new Response(dribble(0, 0, { end: false }));
    return new Response('segment');
  } });
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(cache.get(`http://multi.test/live/ch1.stream/media_${i}.ts`), /stopped sending/);
    await cache.get(`http://multi.test/live/ch2.stream/media_${i}.ts`);
  }
  await assert.rejects(cache.get('http://multi.test/live/ch1.stream/media_4.ts'), /Upstream unavailable/);
  await cache.get('http://multi.test/live/ch2.stream/media_4.ts');
  assert.equal(requests, 7);
  assert.deepEqual(cache.unavailable, []);
  assert.deepEqual(cache.backoff.cameras.map(({ key, failures }) => [key, failures]), [['multi.test/live/ch1.stream/', 3]]);
});

test('a paused host still serves the last playlist for a few seconds', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  let down = false;
  const cache = new HlsCache({ allowedHosts: new Set(['gone.test']), playlistTtl: 1000, staleMs: 5000, errorTtl: 0, random: () => 0.5,
    fetchImpl: async url => {
      if (down) throw new TypeError('fetch failed');
      return new Response(url.pathname.endsWith('.m3u8') ? '#EXTM3U\n#EXTINF:4,\nmedia_1.ts\n' : 'segment');
    } });
  const list = 'http://gone.test/live/ch1.stream/chunklist.m3u8';
  const first = await cache.get(list);
  down = true;
  for (let i = 0; i < 3; i++) await assert.rejects(cache.get(`http://gone.test/live/ch${i + 2}.stream/media_1.ts`));
  t.mock.timers.tick(2000);
  assert.equal(await cache.get(list), first);
  t.mock.timers.tick(10000);
  await assert.rejects(cache.get(list), /Upstream unavailable/);
});

test('a warm camera waits out its host pause before trying again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let gets = 0;
  const hls = { get: async () => { gets++; throw new Error('Upstream unavailable'); }, pausedFor: () => 300000 };
  const warmer = new Warmer({ hls, readCatalog: async () => [] });
  warmer.update(['http://paused.test/live/ch1.stream/playlist.m3u8']);
  try {
    await flush();
    assert.equal(gets, 1);
    t.mock.timers.tick(200000);
    await flush();
    assert.equal(gets, 1);
    t.mock.timers.tick(160000);
    await flush();
    assert.equal(gets, 2);
  } finally { warmer.stop(); }
});

test('error responses and our own aborts do not mark a host unavailable', async () => {
  const cache = new HlsCache({ allowedHosts: new Set(['busy.test']), errorTtl: 0, fetchImpl: async url => {
    if (url.pathname === '/abort.ts') throw new DOMException('aborted', 'AbortError');
    return new Response('', { status: 404 });
  } });
  for (let i = 0; i < 5; i++) await assert.rejects(cache.get(`http://busy.test/${i}.ts`), /status 404/);
  for (let i = 0; i < 5; i++) await assert.rejects(cache.get('http://busy.test/abort.ts'), /aborted/);
  assert.deepEqual(cache.unavailable, []);
});

test('High1 through the home line fetches whole segments for every camera at once', async () => {
  const host = '59.30.12.195:1935';
  const requests = [];
  let active = 0;
  let peak = 0;
  const cache = new HlsCache({ allowedHosts: new Set([host]), via: { [host]: 'http://100.64.0.9:8791' }, fetchImpl: async (url, { headers } = {}) => {
    requests.push({ url: url.href, range: headers?.Range });
    peak = Math.max(peak, ++active);
    await sleep(5);
    active--;
    return new Response('segment', { headers: { 'Content-Type': 'video/mp2t' } });
  } });
  await Promise.all(Array.from({ length: 18 }, (_, i) => cache.get(`http://${host}/live/_definst_/ch${i}.stream/media_w1_7.ts`)));
  assert.equal(requests.length, 18);
  assert.equal(peak, 18);
  assert.ok(requests.every(({ url, range }) => url.startsWith('http://100.64.0.9:8791/live/_definst_/ch') && !range));
});

test('the egress proxy passes live playlists and segments and refuses anything else', async t => {
  const fetched = [];
  const proxy = createEgressProxy({ target: 'http://59.30.12.195:1935', fetchImpl: async url => {
    fetched.push(url.href);
    return new Response('#EXTM3U', { headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Set-Cookie': 'x=1' } });
  } });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const ok = await fetch(`${base}/live/_definst_/ch1.stream/chunklist_w12.m3u8`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '#EXTM3U');
  assert.equal(ok.headers.get('set-cookie'), null);
  for (const path of ['/live/_definst_/ch1.stream/../../admin', '/admin', '/live/_definst_/ch1.stream/a.ts?x=1']) {
    assert.equal((await fetch(`${base}${path}`)).status, 404);
  }
  assert.equal((await fetch(`${base}/live/_definst_/ch1.stream/a.ts`, { method: 'POST' })).status, 404);
  assert.deepEqual(fetched, ['http://59.30.12.195:1935/live/_definst_/ch1.stream/chunklist_w12.m3u8']);
});

test('High1 segments use one connection each unless the host is listed for splitting', async () => {
  const host = '59.30.12.195:1935';
  const requests = [];
  const cache = new HlsCache({ allowedHosts: new Set([host]), fetchImpl: async (url, { headers } = {}) => {
    requests.push(headers?.Range);
    return new Response('segment', { headers: { 'Content-Type': 'video/mp2t' } });
  } });
  await cache.get(`http://${host}/live/_definst_/ch1.stream/media_w5_9.ts`);
  await cache.get(`http://${host}/live/_definst_/ch1.stream/media_w6_9.ts`);
  assert.deepEqual(requests, [undefined]);
});

test('each camera has one upstream request at a time while cameras run side by side', async () => {
  const active = new Map();
  let peakPerCamera = 0;
  let peakTotal = 0;
  const camera = url => url.pathname.includes('.stream/') ? url.pathname.split('/')[3] : url.pathname.includes('cam23') ? 'cam23' : 'cam24';
  const cache = new HlsCache({ allowedHosts: new Set(['wowza.test', 'plain.test']), fetchImpl: async url => {
    const key = `${url.host} ${camera(url)}`;
    active.set(key, (active.get(key) || 0) + 1);
    peakPerCamera = Math.max(peakPerCamera, active.get(key));
    peakTotal = Math.max(peakTotal, [...active.values()].reduce((a, b) => a + b, 0));
    await sleep(5);
    active.set(key, active.get(key) - 1);
    if (url.pathname.endsWith('cam23.m3u8')) return new Response('#EXTM3U\n#EXTINF:4,\ncam2321210.ts\n#EXTINF:4,\ncam2321211.ts\n');
    if (url.pathname.endsWith('cam24.m3u8')) return new Response('#EXTM3U\n#EXTINF:4,\ncam2421210.ts\n');
    if (url.pathname.endsWith('.m3u8')) return new Response('#EXTM3U\n#EXTINF:4,\nmedia_1.ts\n');
    return new Response('segment', { headers: { 'Content-Type': 'video/mp2t' } });
  } });
  await cache.get('http://plain.test/ramdisk/cam23.m3u8');
  await cache.get('http://plain.test/ramdisk/cam24.m3u8');
  assert.equal(cache.streamOf(new URL('http://plain.test/ramdisk/cam2321211.ts')), cache.streamOf(new URL('http://plain.test/ramdisk/cam23.m3u8')));
  await Promise.all([
    ...['chunklist.m3u8', 'media_1.ts', 'media_2.ts', 'media_3.ts'].map(name => cache.get(`http://wowza.test/live/_definst_/ch1.stream/${name}`)),
    ...['media_1.ts', 'media_2.ts'].map(name => cache.get(`http://wowza.test/live/_definst_/ch2.stream/${name}`)),
    cache.get('http://plain.test/ramdisk/cam2321210.ts'), cache.get('http://plain.test/ramdisk/cam2321211.ts'),
    cache.get('http://plain.test/ramdisk/cam2421210.ts'),
  ]);
  assert.equal(peakPerCamera, 1);
  assert.ok(peakTotal >= 3);
  assert.equal(cache.streams.size, 0);
});

test('new connections to a host come in a small burst, then at a steady pace', () => {
  let time = 0;
  const pace = connectionPacer({ burst: 4, intervalMs: 250, now: () => time });
  assert.deepEqual(Array.from({ length: 6 }, () => pace('high1')), [0, 0, 0, 0, 250, 500]);
  assert.equal(pace('other'), 0);
  time = 10000;
  assert.equal(pace('high1'), 0);
});

test('kept-alive connections are reused and counted per host', async t => {
  const { createServer } = await import('node:http');
  let sockets = 0;
  const server = createServer((request, response) => response.end('ok'));
  server.on('connection', () => sockets++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const upstream = createUpstream();
  t.after(() => { server.close(); upstream.close(); });
  const url = `http://127.0.0.1:${server.address().port}/a.ts`;
  // A camera's requests come seconds apart; the pause lets the finished response free its connection.
  for (let i = 0; i < 3; i++) {
    assert.equal(await (await upstream.fetch(url)).text(), 'ok');
    await sleep(20);
  }
  assert.equal(sockets, 1);
  assert.deepEqual(upstream.connections, { [`127.0.0.1:${server.address().port}`]: 1 });
});

test('warm cameras are the relayed HLS ones, and relay paths map back to sources', () => {
  const catalog = [{ links: [
    { video: 'http://59.30.12.195:1935/live/_definst_/ch1.stream/playlist.m3u8' },
    { video: '/stream_proxy/http/118.46.149.144:8080/ramdisk/cam0.m3u8' },
    { video: 'https://live.yongpyong.co.kr/cam01/index.m3u8' },
    { video: 'TW0014A15451:1', video_type: 'vivaldi' },
    { video: 'https://www.youtube.com/embed/x' },
  ] }, { links: null }, { warm: false, links: [{ video: 'http://59.30.12.195:1935/live/_definst_/ch2.stream/playlist.m3u8' }] }];
  assert.deepEqual(relayedStreams(catalog), ['http://59.30.12.195:1935/live/_definst_/ch1.stream/playlist.m3u8',
    'http://118.46.149.144:8080/ramdisk/cam0.m3u8']);
  assert.equal(sourceOf('/relay/hls/http/59.30.12.195:1935/live/_definst_/ch1.stream/chunklist_w9.m3u8', 'http://x/'),
    'http://59.30.12.195:1935/live/_definst_/ch1.stream/chunklist_w9.m3u8');
  assert.equal(sourceOf('media_1.ts', 'http://a.test/live/x.m3u8'), 'http://a.test/live/media_1.ts');
});

test('a warm camera follows its playlist and caches each new segment once', async () => {
  let sequence = 1;
  const fetched = [];
  const host = 'origin.test';
  const cache = new HlsCache({ allowedHosts: new Set([host]), playlistTtl: 1, fetchImpl: async url => {
    fetched.push(url.pathname);
    if (url.pathname.endsWith('playlist.m3u8')) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nchunklist.m3u8\n');
    if (url.pathname.endsWith('chunklist.m3u8')) return new Response(`#EXTM3U\n#EXT-X-TARGETDURATION:0\n#EXTINF:1,\nmedia_${sequence}.ts\n`);
    return new Response('segment', { headers: { 'Content-Type': 'video/mp2t' } });
  } });
  const warmer = new Warmer({ hls: cache, readCatalog: async () => [] });
  warmer.update([`http://${host}/live/_definst_/cam.stream/playlist.m3u8`]);
  try {
    await waitFor(() => fetched.includes('/live/_definst_/cam.stream/media_1.ts'));
    sequence = 2;
    await waitFor(() => fetched.includes('/live/_definst_/cam.stream/media_2.ts'));
  } finally { warmer.stop(); }
  assert.equal(fetched.filter(path => path.endsWith('media_1.ts')).length, 1);
  assert.equal(warmer.stats.cameras, 1);
  assert.equal(warmer.stats.fresh, 1);
  assert.ok((await cache.get(`http://${host}/live/_definst_/cam.stream/media_2.ts`)).body.equals(Buffer.from('segment')));
});

test('viewers get the last playlist while the camera is busy with a segment', async () => {
  let release;
  let version = 1;
  const host = 'slow.test';
  const cache = new HlsCache({ allowedHosts: new Set([host]), playlistTtl: 1, staleMs: 10000, fetchImpl: async url => {
    if (url.pathname.endsWith('.ts')) { await new Promise(resolve => { release = resolve; }); return new Response('segment'); }
    return new Response(`#EXTM3U\n#EXTINF:4,\nmedia_${version}.ts\n`);
  } });
  const list = `http://${host}/live/_definst_/cam.stream/chunklist.m3u8`;
  const first = await cache.get(list);
  const segment = cache.get(`http://${host}/live/_definst_/cam.stream/media_1.ts`);
  await sleep(5);
  version = 2;
  assert.equal(await cache.get(list), first);
  release();
  await segment;
  await waitFor(() => cache.entries.get(list)?.body.toString().includes('media_2'));
});

test('a slow segment keeps the camera on its last playlist past the usual limit', async () => {
  let release;
  let version = 1;
  const host = 'slow.test';
  const cache = new HlsCache({ allowedHosts: new Set([host]), playlistTtl: 1, staleMs: 10, fetchImpl: async url => {
    if (url.pathname.endsWith('.ts')) { await new Promise(resolve => { release = resolve; }); return new Response('segment'); }
    return new Response(`#EXTM3U\n#EXTINF:4,\nmedia_${version}.ts\n`);
  } });
  const list = `http://${host}/live/_definst_/cam.stream/chunklist.m3u8`;
  const first = await cache.get(list);
  const segment = cache.get(`http://${host}/live/_definst_/cam.stream/media_1.ts`);
  version = 2;
  await sleep(50);
  assert.equal(await cache.get(list), first);
  release();
  await segment;
  await sleep(5);
  await waitFor(() => cache.entries.get(list)?.body.toString().includes('media_2'));
});
