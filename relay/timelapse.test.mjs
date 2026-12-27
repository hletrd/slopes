import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cameraSlug, timelapsePath } from '../timelapse-slug.mjs';
import { extractFrame, isQuiet, jpegSize, kst, nextSlot, parseQuiet, slotOf, Timelapse, timelapseCameras, TimelapseStore,
  youtubeId } from './timelapse.mjs';
import { createRelay, CameraPool } from './server.mjs';
import { HlsCache } from './hls.mjs';

const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version']).status === 0;
const fixture = name => readFile(new URL(`fixtures/${name}`, import.meta.url));
const at = text => Date.parse(`${text}+09:00`);   // KST wall clock
const temp = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'timelapse-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const quietLog = { warn() {}, error() {} };

// A tiny baseline JPEG header with the given size; enough for jpegSize and the store.
function fakeJpeg(width, height, fill = 0) {
  const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.alloc(16, fill), Buffer.from([0xff, 0xd9])]);
}

test('slots fall on every tenth minute of KST and carry the KST day and time', () => {
  assert.equal(slotOf(at('2026-12-18T14:37:59')), at('2026-12-18T14:30:00'));
  assert.deepEqual(kst(at('2026-12-18T00:50:00')), { day: '20261218', hhmm: '0050', minutes: 50 });
  assert.deepEqual(kst(at('2026-12-31T23:59:00')), { day: '20261231', hhmm: '2359', minutes: 1439 });
  assert.equal(nextSlot(at('2026-12-18T14:30:00')), at('2026-12-18T14:40:00'));
  assert.equal(nextSlot(at('2026-12-18T14:39:59.999')), at('2026-12-18T14:40:00'));
});

test('the quiet window skips 01:00 to 06:50 KST by default and can be changed or turned off', () => {
  const quiet = parseQuiet('01:00-06:50');
  assert.equal(isQuiet(at('2026-12-18T00:50:00'), quiet), false);
  assert.equal(isQuiet(at('2026-12-18T01:00:00'), quiet), true);
  assert.equal(isQuiet(at('2026-12-18T06:50:00'), quiet), true);
  assert.equal(isQuiet(at('2026-12-18T07:00:00'), quiet), false);
  assert.equal(nextSlot(at('2026-12-18T00:52:00'), quiet), at('2026-12-18T07:00:00'));
  const wrapped = parseQuiet('23:00-05:00');
  assert.equal(isQuiet(at('2026-12-18T23:30:00'), wrapped), true);
  assert.equal(isQuiet(at('2026-12-18T04:00:00'), wrapped), true);
  assert.equal(isQuiet(at('2026-12-18T12:00:00'), wrapped), false);
  assert.equal(parseQuiet('none'), null);
  assert.equal(parseQuiet(''), null);
  assert.equal(nextSlot(at('2026-12-18T03:05:00'), null), at('2026-12-18T03:10:00'));
  assert.throws(() => parseQuiet('1-6'), /quiet/);
  assert.throws(() => parseQuiet('25:00-06:00'), /quiet/);
  // A window that covers the whole day does not loop forever.
  assert.ok(nextSlot(at('2026-12-18T03:05:00'), parseQuiet('00:00-23:50')) > 0);
});

test('camera slugs come from the resort id and name, not the catalog position', async () => {
  assert.match(cameraSlug('konjiam', '정상 휴게소'), /^[0-9a-f]{8}$/);
  assert.equal(cameraSlug('konjiam', '정상 휴게소'), cameraSlug('konjiam', '  정상   휴게소 '));
  assert.equal(cameraSlug('konjiam', '정상 휴게소'), cameraSlug('konjiam', '정상 휴게소'.normalize('NFD')));
  assert.notEqual(cameraSlug('konjiam', '정상 휴게소'), cameraSlug('jisan', '정상 휴게소'));
  // FNV-1a of "a/b" is fixed, so the browser and the relay agree.
  assert.equal(cameraSlug('a', 'b'), '3a8e75c1');
  assert.equal(timelapsePath('a', 'b'), '/timelapse/a/3a8e75c1/');
  const catalog = [{ id: 'r', links: [{ name: 'A', video: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', video_type: 'youtube' },
    { name: 'B', video: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', video_type: 'youtube' }] }];
  const reordered = [{ id: 'r', links: [...catalog[0].links].reverse() }];
  const keys = list => Object.fromEntries(timelapseCameras(list).map(camera => [camera.name, camera.key]));
  assert.deepEqual(keys(catalog), keys(reordered));
  // Every camera in the current catalog gets its own slug.
  const links = JSON.parse(await readFile(new URL('../links.json', import.meta.url), 'utf8'));
  const all = links.flatMap(resort => (resort.links || []).map(camera => `${resort.id}/${cameraSlug(resort.id, camera.name)}`));
  assert.equal(new Set(all).size, all.length);
});

test('the catalog yields HLS, YouTube, Vivaldi and still cameras, without offline cameras, links, open_link or timelapse: false resorts', () => {
  const cameras = timelapseCameras([
    { id: 'high1', open_link: true, links: [{ name: 'H', video: 'http://59.30.12.195:1935/live/_definst_/ch1.stream/playlist.m3u8' }] },
    { id: 'mona', timelapse: false, links: [{ name: 'M', video: 'https://live.yongpyong.co.kr/cam01/index.m3u8' }] },
    { id: 'o2resort', links: [{ name: 'O', video: '/stream_proxy/http/118.46.149.144:8080/ramdisk/cam0.m3u8' }] },
    { id: 'chubu', links: [
      { name: 'Y', video: 'https://www.youtube.com/live/n4G4iQTme1g', video_type: 'youtube' },
      { name: 'S', video: 'http://219.111.32.218:8088/-wvhttp-01-/image.cgi?v=jpg:1280x720', video_type: 'image' },
      { name: 'L', video: 'https://example.com/', video_type: 'link' },
      { name: 'F', video: 'https://example.com/frame', video_type: 'iframe' }] },
    { id: 'vivaldi', links: [{ name: 'V', video: '11:TD0314A17496', video_type: 'vivaldi' },
      { name: 'X', video: '8:TW0014A15451', video_type: 'vivaldi', offline: true }] },
    { id: 'Bad Id', links: [{ name: 'Z', video: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', video_type: 'youtube' }] },
  ]);
  assert.deepEqual(cameras.map(({ resortId, name, kind, source }) => [resortId, name, kind, source]), [
    ['o2resort', 'O', 'hls', 'http://118.46.149.144:8080/ramdisk/cam0.m3u8'],
    ['chubu', 'Y', 'youtube', 'n4G4iQTme1g'],
    ['chubu', 'S', 'image', 'http://219.111.32.218:8088/-wvhttp-01-/image.cgi?v=jpg:1280x720'],
    ['vivaldi', 'V', 'vivaldi', 'TD0314A17496:11'],
  ]);
  assert.equal(youtubeId('https://www.youtube.com/watch?v=9ej1bDX8Kd8&t=1'), '9ej1bDX8Kd8');
  assert.equal(youtubeId('https://www.youtube.com/channel/UC9rA3oJa94_m45Km0OJpO5w'), null);
});

test('JPEG sizes are read from the frame header', () => {
  assert.deepEqual(jpegSize(fakeJpeg(1280, 720)), { width: 1280, height: 720 });
  assert.equal(jpegSize(Buffer.from('not a jpeg')), null);
});

test('an MPEG-TS segment becomes one JPEG at most 960 pixels wide', { skip: !hasFfmpeg && 'FFmpeg is unavailable' }, async () => {
  const h264 = await extractFrame(await fixture('h264-720p.ts'));
  assert.deepEqual(jpegSize(h264), { width: 960, height: 540 });
  assert.ok(h264.length > 1000 && h264.length < 200 * 1024);
  const hevc = await extractFrame(await fixture('hevc-1080p.ts'));
  assert.deepEqual(jpegSize(hevc), { width: 960, height: 540 });
  // Smaller pictures are not enlarged.
  const small = await extractFrame(h264, { format: 'jpeg', maxWidth: 1280 });
  assert.deepEqual(jpegSize(small), { width: 960, height: 540 });
  const scaled = await extractFrame(await extractFrame(await fixture('h264-720p.ts'), { maxWidth: 1920 }), { format: 'jpeg' });
  assert.deepEqual(jpegSize(scaled), { width: 960, height: 540 });
  await assert.rejects(extractFrame(Buffer.from('garbage')), /No frame/);
});

test('frames are written atomically, found again after a restart, and indexed per camera', async t => {
  const dir = await temp(t);
  const camera = { key: 'konjiam/0123abcd', name: '정상 휴게소' };
  const store = new TimelapseStore({ dir, quiet: parseQuiet('01:00-06:50') });
  await store.load();
  await store.save(camera, at('2026-12-18T07:00:00'), fakeJpeg(960, 540, 1));
  await store.save(camera, at('2026-12-18T07:10:00'), fakeJpeg(960, 540, 2));
  await store.publish(at('2026-12-18T07:10:05'));
  assert.deepEqual((await readdir(join(dir, 'konjiam/0123abcd/20261218'))).sort(), ['0700.jpg', '0710.jpg']);
  const index = JSON.parse(await readFile(join(dir, 'konjiam/0123abcd/index.json'), 'utf8'));
  assert.deepEqual(index, { name: '정상 휴게소', interval: 600, frames: ['20261218/0700', '20261218/0710'] });
  const manifest = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
  assert.deepEqual(manifest.cameras, { 'konjiam/0123abcd': { frames: 2, first: '20261218/0700', last: '20261218/0710' } });
  assert.equal(manifest.quiet, '01:00-06:50');
  // A temporary file left by a crash is removed, and the frames are counted again.
  await writeFile(join(dir, 'konjiam/0123abcd/20261218/.0720.jpg.1.tmp'), 'partial');
  const again = new TimelapseStore({ dir });
  await again.load();
  assert.equal(again.bytes, store.bytes);
  assert.deepEqual(again.frames(camera.key), ['20261218/0700', '20261218/0710']);
  assert.deepEqual((await readdir(join(dir, 'konjiam/0123abcd/20261218'))).sort(), ['0700.jpg', '0710.jpg']);
});

test('frames older than three KST days are deleted, then oldest days first while over the cap', async t => {
  const dir = await temp(t);
  const store = new TimelapseStore({ dir, keepDays: 3, maxBytes: 10 * 1024 });
  await store.load();
  const cameras = [{ key: 'a/00000001', name: 'A' }, { key: 'b/00000002', name: 'B' }];
  const frame = Buffer.concat([fakeJpeg(960, 540), Buffer.alloc(1000)]);   // About 1 KiB.
  for (const day of ['15', '16', '17', '18']) for (const time of ['07:00', '07:10']) {
    for (const camera of cameras) await store.save(camera, at(`2026-12-${day}T${time}:00`), frame);
  }
  await store.enforce(at('2026-12-18T12:00:00'));
  // The 15th is outside three days; 3 days x 2 frames x 2 cameras is about 12 KiB, over the 10 KiB cap, so the 16th goes.
  assert.deepEqual(store.frames('a/00000001'), ['20261217/0700', '20261217/0710', '20261218/0700', '20261218/0710']);
  assert.deepEqual((await readdir(join(dir, 'b/00000002'))).sort(), ['20261217', '20261218']);
  assert.ok(store.bytes <= 10 * 1024);
  // If today alone is over the cap, its oldest frames go.
  store.maxBytes = 3 * frame.length;
  await store.enforce(at('2026-12-18T12:00:00'));
  assert.deepEqual(store.frames('a/00000001'), ['20261218/0710']);
  assert.deepEqual(store.frames('b/00000002'), ['20261218/0710']);
  // A camera without frames disappears from disk and from the manifest.
  store.maxBytes = 0;
  await store.enforce(at('2026-12-18T12:00:00'));
  await store.publish(at('2026-12-18T12:00:00'));
  assert.deepEqual(await readdir(dir), ['index.json']);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).cameras, {});
});

test('a capture run stores what each source gives, records failures and skips frozen pictures', async t => {
  const dir = await temp(t);
  const ts = await fixture('h264-720p.ts');
  const thumbnail = fakeJpeg(1280, 720);
  const vivaldiOrder = [];
  let vivaldiActive = 0;
  const catalog = [
    { id: 'konjiam', links: [{ name: 'Cam', video: 'http://konjiam.live.cdn.cloudn.co.kr/konjiam/cam01.stream/playlist.m3u8' }] },
    { id: 'high1', links: [{ name: 'Top', video: 'http://59.30.12.195:1935/live/_definst_/ch1.stream/playlist.m3u8' }] },
    { id: 'chubu', links: [{ name: 'Yt', video: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', video_type: 'youtube' }] },
    { id: 'vivaldi', links: [1, 2, 3].map(channel => ({ name: `V${channel}`, video: `${channel}:REC`, video_type: 'vivaldi' })) },
  ];
  const encoded = [];
  let clock = at('2026-12-18T14:30:05');
  const timelapse = new Timelapse({
    store: new TimelapseStore({ dir }), readCatalog: async () => catalog, log: quietLog, now: () => clock,
    extract: async (bytes, options) => { encoded.push(options.format); return fakeJpeg(960, 540); },
    capture: {
      hls: async camera => {
        if (camera.source.includes('59.30.12.195')) throw new Error('No fresh segment: Upstream unavailable');
        return { bytes: ts, format: 'mpegts' };
      },
      youtube: async () => ({ bytes: thumbnail, format: 'jpeg' }),
      vivaldi: async camera => {
        assert.equal(vivaldiActive++, 0, 'one recorder connection at a time');
        await sleep(5);
        vivaldiOrder.push(camera.name);
        vivaldiActive--;
        return { bytes: fakeJpeg(960, 540), format: 'jpeg' };
      },
    },
  });
  await timelapse.run(at('2026-12-18T14:30:00'));
  assert.equal(timelapse.last.captured, 5);
  assert.deepEqual(Object.values(timelapse.last.failed), ['No fresh segment: Upstream unavailable']);
  assert.deepEqual(vivaldiOrder, ['V1', 'V2', 'V3']);
  // The segment and the 1280-pixel thumbnail go through FFmpeg; Vivaldi's 960-pixel JPEGs are kept as they are.
  assert.deepEqual(encoded.sort(), ['jpeg', 'mpegts']);
  const manifest = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
  assert.equal(Object.keys(manifest.cameras).length, 5);
  assert.ok(manifest.cameras[`konjiam/${cameraSlug('konjiam', 'Cam')}`]);
  // The same thumbnail ten minutes later is not a new frame.
  clock = at('2026-12-18T14:40:05');
  await timelapse.run(at('2026-12-18T14:40:00'));
  assert.equal(timelapse.last.failed[`chubu/${cameraSlug('chubu', 'Yt')}`], 'Picture unchanged');
  assert.equal(timelapse.stats.frames, 9);
});

test('a capture that runs past its deadline leaves the remaining cameras for the next slot', async t => {
  const dir = await temp(t);
  let clock = at('2026-12-18T14:30:05');
  const catalog = [{ id: 'r', links: ['A', 'B'].map(name => ({ name, video: `${name}:REC`, video_type: 'vivaldi' })) }];
  const timelapse = new Timelapse({ store: new TimelapseStore({ dir }), readCatalog: async () => catalog, now: () => clock,
    log: quietLog, capture: { vivaldi: async () => { clock += 9 * 60 * 1000; return { bytes: fakeJpeg(960, 540), format: 'jpeg' }; } } });
  await timelapse.run(at('2026-12-18T14:30:00'));
  assert.equal(timelapse.last.captured, 1);
  assert.deepEqual(Object.values(timelapse.last.failed), ['Out of time']);
});

test('a Vivaldi snapshot uses the running stream, or connects briefly and leaves', async () => {
  const connections = [];
  const pool = new CameraPool({ idleMs: 20, createConnection: key => {
    const connection = { key, stopped: false, connect() { this.onReady(); }, startVideo() {}, disconnect() { this.stopped = true; },
      frame(bytes) { this.onFrame(new Blob([new Uint8Array(bytes)]), 1); } };
    connections.push(connection);
    return connection;
  } });
  const pending = pool.snapshot('REC:1', { timeoutMs: 1000 });
  await sleep(5);
  connections[0].frame([255, 216, 7, 255, 217]);
  assert.deepEqual([...await pending], [255, 216, 7, 255, 217]);
  // The camera has no viewers left, so it closes after the idle delay.
  await sleep(40);
  assert.equal(connections[0].stopped, true);
  assert.equal(pool.cameras.size, 0);
  // A camera that is being watched gives its last frame without a new connection.
  const viewer = { readyState: 1, bufferedAmount: 0, send() {}, terminate() {} };
  const leave = pool.subscribe('REC:2', viewer);
  await sleep(5);
  connections[1].frame([255, 216, 9, 255, 217]);
  await sleep(5);
  assert.deepEqual([...await pool.snapshot('REC:2')], [255, 216, 9, 255, 217]);
  assert.equal(connections.length, 2);
  leave();
  // A camera that sends nothing times out.
  await assert.rejects(pool.snapshot('REC:3', { timeoutMs: 20 }), /No frame/);
  pool.close();
});

test('the HLS cache can be read without fetching, and a capture cache fetches direct sources', async () => {
  const fetches = [];
  const fetchImpl = async url => {
    fetches.push(String(url));
    return new Response('segment', { status: 200, headers: { 'content-type': 'video/mp2t' } });
  };
  const viewers = new HlsCache({ allowedHosts: new Set(['live.yongpyong.co.kr', 'cam.example']), fetchImpl });
  assert.equal(viewers.peek('http://cam.example/a.ts'), null);
  await viewers.get('http://cam.example/a.ts');
  assert.equal(viewers.peek('http://cam.example/a.ts').body.toString(), 'segment');
  assert.equal(fetches.length, 1);
  assert.ok((await viewers.get('https://live.yongpyong.co.kr/cam01/1.ts')).redirect);
  const capture = new HlsCache({ allowedHosts: viewers.allowedHosts, fetchImpl, followDirect: true });
  assert.equal((await capture.get('https://live.yongpyong.co.kr/cam01/1.ts')).body.toString(), 'segment');
  assert.deepEqual(fetches, ['http://cam.example/a.ts', 'https://live.yongpyong.co.kr/cam01/1.ts']);
});

test('the relay captures warm cameras from cache and direct cameras with one playlist and segment', { skip: !hasFfmpeg && 'FFmpeg is unavailable' }, async t => {
  const dir = await temp(t);
  const ts = await fixture('h264-720p.ts');
  const fetches = [];
  const media = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n1.ts\n#EXTINF:2,\n2.ts\n';
  const fetchImpl = async url => {
    const href = String(url);
    fetches.push(href);
    if (href.includes('down.example')) throw new TypeError('fetch failed');
    if (href.endsWith('.m3u8')) return new Response(media, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    return new Response(ts, { status: 200, headers: { 'content-type': 'video/mp2t' } });
  };
  const catalog = [
    { id: 'warm', links: [{ name: 'W', video: 'http://warm.example/cam/playlist.m3u8' }] },
    { id: 'mona', links: [{ name: 'D', video: 'https://live.yongpyong.co.kr/cam01/index.m3u8' }] },
    { id: 'down', links: [{ name: 'X', video: 'http://down.example/cam/playlist.m3u8' }] },
  ];
  const catalogPath = join(dir, 'links.json');
  await writeFile(catalogPath, JSON.stringify(catalog));
  const relay = createRelay({ cameras: new Set(), allowedHosts: ['warm.example', 'live.yongpyong.co.kr', 'down.example'], fetchImpl,
    warmCatalog: catalogPath, timelapse: { dir: join(dir, 'timelapse'), catalogPath } });
  t.after(() => relay.close());
  const until = Date.now() + 5000;
  while (!fetches.includes('http://warm.example/cam/2.ts') && Date.now() < until) await sleep(5);
  const warmFetches = fetches.filter(href => href.includes('warm.example')).length;
  relay.timelapse.deadline = Infinity;   // The current slot may be more than eight minutes old.
  await relay.timelapse.run(slotOf(Date.now()));
  const { last } = relay.timelapse;
  assert.equal(last.captured, 2, JSON.stringify(last));
  // The warm camera's frame came from the cache: no extra request reached its source.
  assert.equal(fetches.filter(href => href.includes('warm.example')).length, warmFetches);
  assert.deepEqual(fetches.filter(href => href.includes('yongpyong')), ['https://live.yongpyong.co.kr/cam01/index.m3u8',
    'https://live.yongpyong.co.kr/cam01/2.ts']);
  assert.match(last.failed[`down/${cameraSlug('down', 'X')}`], /No fresh segment/);
  const { day, hhmm } = kst(slotOf(Date.now()));
  const saved = await readFile(join(dir, 'timelapse', 'warm', cameraSlug('warm', 'W'), day, `${hhmm}.jpg`));
  assert.deepEqual(jpegSize(saved), { width: 960, height: 540 });
  const health = await new Promise((resolve, reject) => {
    relay.server.listen(0, '127.0.0.1', () => {
      fetch(`http://127.0.0.1:${relay.server.address().port}/healthz`).then(response => response.json()).then(resolve, reject);
    });
  });
  assert.equal(health.timelapse.frames, 2);
});

// A backend in memory whose calls can be made to fail.
function memoryBackend() {
  const objects = new Map();
  const fail = { scan: 0, put: null, remove: false };
  return {
    objects, fail,
    async *scan() {
      if (fail.scan > 0) { fail.scan--; throw new Error('list failed'); }
      for (const [path, data] of objects) {
        const match = /^([a-z0-9_-]+\/[0-9a-f]{8})\/(\d{8})\/(\d{4})\.jpg$/.exec(path);
        if (match) yield { key: match[1], day: match[2], hhmm: match[3], size: data.length };
      }
    },
    async put(path, data) { if (fail.put?.(path)) throw new Error(`put ${path} failed`); objects.set(path, data); },
    async removeDay(key, day) { if (fail.remove) throw new Error('delete failed'); for (const path of [...objects.keys()]) if (path.startsWith(`${key}/${day}/`)) objects.delete(path); },
    async removeFrame(key, day, hhmm) { if (fail.remove) throw new Error('delete failed'); objects.delete(`${key}/${day}/${hhmm}.jpg`); },
    async removeCamera(key) { objects.delete(`${key}/index.json`); },
  };
}

const vivaldiCatalog = names => [{ id: 'r', links: names.map(name => ({ name, video: `${name}:REC`, video_type: 'vivaldi' })) }];
const vivaldiTimelapse = (backend, catalog, clock, options = {}) => new Timelapse({
  store: new TimelapseStore({ backend, ...options }), readCatalog: async () => catalog, log: quietLog, now: () => clock.now,
  capture: { vivaldi: async () => ({ bytes: fakeJpeg(960, 540), format: 'jpeg' }) } });

test('a failed index write keeps the camera for the next publish and still writes the manifest', async () => {
  const backend = memoryBackend();
  const clock = { now: at('2026-12-18T14:30:05') };
  const timelapse = vivaldiTimelapse(backend, vivaldiCatalog(['A', 'B', 'C']), clock);
  const keyA = `r/${cameraSlug('r', 'A')}`;
  backend.fail.put = path => path === `${keyA}/index.json`;
  await timelapse.run(at('2026-12-18T14:30:00'));
  assert.match(timelapse.last.error, /1 index writes failed/);
  assert.equal(Object.keys(JSON.parse(backend.objects.get('index.json')).cameras).length, 3);
  assert.ok(!backend.objects.has(`${keyA}/index.json`));
  assert.ok(timelapse.store.dirty.has(keyA));
  backend.fail.put = null;
  await timelapse.store.publish(clock.now);
  assert.deepEqual(JSON.parse(backend.objects.get(`${keyA}/index.json`)).frames, ['20261218/1430']);
});

test('a failed listing at start holds captures until the listing succeeds', async () => {
  const backend = memoryBackend();
  const keyA = `r/${cameraSlug('r', 'A')}`;
  backend.objects.set(`${keyA}/20261218/1400.jpg`, Buffer.alloc(10));
  backend.fail.scan = 2;
  const clock = { now: at('2026-12-18T14:30:05') };
  const timelapse = vivaldiTimelapse(backend, vivaldiCatalog(['A']), clock);
  timelapse.schedule = () => {};
  await timelapse.start();
  assert.ok(!backend.objects.has('index.json'));
  await timelapse.run(at('2026-12-18T14:30:00'));
  assert.match(timelapse.last.error, /list failed/);
  assert.equal(timelapse.last.captured, 0);
  clock.now = at('2026-12-18T14:40:05');
  await timelapse.run(at('2026-12-18T14:40:00'));
  assert.deepEqual(JSON.parse(backend.objects.get(`${keyA}/index.json`)).frames, ['20261218/1400', '20261218/1440']);
});

test('a failed deletion does not stop the slot from being published', async () => {
  const backend = memoryBackend();
  const keyA = `r/${cameraSlug('r', 'A')}`;
  backend.objects.set(`${keyA}/20261210/1200.jpg`, Buffer.alloc(10));
  backend.fail.remove = true;
  const clock = { now: at('2026-12-18T14:30:05') };
  const timelapse = vivaldiTimelapse(backend, vivaldiCatalog(['A']), clock, { keepDays: 3 });
  await timelapse.run(at('2026-12-18T14:30:00'));
  assert.match(timelapse.last.enforceError, /delete failed/);
  assert.equal(timelapse.last.error, undefined);
  assert.deepEqual(JSON.parse(backend.objects.get(`${keyA}/index.json`)).frames, ['20261210/1200', '20261218/1430']);
  backend.fail.remove = false;
  clock.now = at('2026-12-18T14:40:05');
  await timelapse.run(at('2026-12-18T14:40:00'));
  assert.ok(!backend.objects.has(`${keyA}/20261210/1200.jpg`));
  assert.deepEqual(JSON.parse(backend.objects.get(`${keyA}/index.json`)).frames, ['20261218/1430', '20261218/1440']);
});
