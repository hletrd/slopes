// Timelapse: one frame per camera every ten minutes, taken from what the relay already fetches, stored as JPEG under
// <dir>/<resortId>/<slug>/<YYYYMMDD>/<HHMM>.jpg (KST) with an index per camera and one manifest for the site.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { setPriority } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { cameraSlug } from '../timelapse-slug.mjs';
import { JpegFrames } from './video-decoder.mjs';

export const INTERVAL = 10 * 60 * 1000;
const KST = 9 * 60 * 60 * 1000;   // Korea has no daylight saving time.
const DAY = 24 * 60 * 60 * 1000;
const SETTLE = 5000;              // Start a little after the slot so the newest segments are in.
// A JPEG that is already small and narrow enough is stored as it is (Vivaldi frames come out of the relay's decoder at
// 960 px); anything else goes through FFmpeg.
const KEEP_AS_IS = 160 * 1024;
const RESORT_ID = /^[a-z0-9_-]+$/;
const SLUG = /^[0-9a-f]{8}$/;
const DAY_DIR = /^\d{8}$/;
const FRAME = /^(\d{4})\.jpg$/;
const pad = value => String(value).padStart(2, '0');

export function kst(ms) {
  const date = new Date(ms + KST);
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  return { day: `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`,
    hhmm: `${pad(hours)}${pad(minutes)}`, minutes: hours * 60 + minutes };
}

// KST is a whole number of hours ahead of UTC, so slots aligned in UTC fall on :00, :10, ... in KST too.
export const slotOf = ms => Math.floor(ms / INTERVAL) * INTERVAL;

// "01:00-06:50" skips the slots from 01:00 to 06:50 KST, both included; a range may wrap past midnight. "" or
// "none" captures around the clock.
export function parseQuiet(spec) {
  if (!spec || spec.trim() === 'none') return null;
  const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(spec.trim());
  if (!match || Number(match[1]) > 23 || Number(match[3]) > 23 || Number(match[2]) > 59 || Number(match[4]) > 59) {
    throw new Error(`Invalid timelapse quiet hours: ${spec}`);
  }
  return { start: Number(match[1]) * 60 + Number(match[2]), end: Number(match[3]) * 60 + Number(match[4]), spec: spec.trim() };
}

export function isQuiet(ms, quiet) {
  if (!quiet) return false;
  const { minutes } = kst(ms);
  return quiet.start <= quiet.end ? minutes >= quiet.start && minutes <= quiet.end : minutes >= quiet.start || minutes <= quiet.end;
}

export function nextSlot(now, quiet) {
  let slot = slotOf(now) + INTERVAL;
  for (let step = 0; step < DAY / INTERVAL && isQuiet(slot, quiet); step++) slot += INTERVAL;
  return slot;
}

export function youtubeId(url) {
  const match = /youtube\.com\/live\/([\w-]{11})/.exec(url) || /(?:youtu\.be\/|[?&]v=|\/embed\/)([\w-]{11})/.exec(url);
  return match ? match[1] : null;
}

// Cameras with a picture the relay can reach: HLS, YouTube live, Vivaldi and still images. Offline cameras, links and
// iframes are skipped, and so are resorts marked open_link, which the relay does not fetch from at all, and resorts
// marked timelapse: false, whose origin should see only viewers' requests (High1 blocked the relay once). Each camera is
// keyed by "<resortId>/<slug>".
export function timelapseCameras(catalog) {
  const cameras = new Map();
  for (const resort of catalog) {
    if (!RESORT_ID.test(resort.id || '') || resort.open_link || resort.timelapse === false) continue;
    for (const camera of resort.links || []) {
      if (camera.offline || !camera.name || !camera.video) continue;
      const type = camera.video_type;
      let kind = null;
      let source = null;
      if (type === 'vivaldi') {
        const [channel, serial] = camera.video.split(':');
        if (serial && channel) [kind, source] = ['vivaldi', `${serial}:${channel}`];
      } else if (type === 'youtube') {
        const id = youtubeId(camera.video);
        if (id) [kind, source] = ['youtube', id];
      } else if (type === 'image') {
        [kind, source] = ['image', camera.video];
      } else if (!type && /\.m3u8(?:\?|$)/.test(camera.video)) {
        [kind, source] = ['hls', new URL(camera.video.replace(/^\/stream_proxy\/(https?)\//, '$1://')).href];
      }
      if (!kind) continue;
      const slug = cameraSlug(resort.id, camera.name);
      const key = `${resort.id}/${slug}`;
      if (!cameras.has(key)) cameras.set(key, { key, resortId: resort.id, slug, name: camera.name, kind, source });
    }
  }
  return [...cameras.values()];
}

// The width and height in a JPEG's start-of-frame marker, or null.
export function jpegSize(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  for (let offset = 2; offset + 9 < bytes.length;) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { offset += 2; continue; }
    const length = bytes.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

// One JPEG out of a picture or an MPEG-TS segment: the first keyframe, scaled down to maxWidth (never up). FFmpeg
// reads the input from a pipe and runs at low priority beside the live decoders.
export function extractFrame(input, { format = 'mpegts', maxWidth = 960, quality = 7, timeoutMs = 20000, keyOnly = true,
  ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg' } = {}) {
  return new Promise((resolve, reject) => {
    const jpegInput = format === 'jpeg';
    // Single JPEGs use the multipart demuxer the live decoder already needs.
    const data = jpegInput ? Buffer.concat([
      Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${input.length}\r\n\r\n`), input, Buffer.from('\r\n'),
    ]) : input;
    const child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-max_alloc', '67108864', '-threads', '1',
      ...(keyOnly && !jpegInput ? ['-skip_frame', 'nokey'] : []),
      '-f', jpegInput ? 'mpjpeg' : format, '-max_pixels', '8294400', '-i', 'pipe:0',
      '-map', '0:v:0', '-an', '-frames:v', '1', '-vf', `scale=w='min(${maxWidth},iw)':h=-2`,
      '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-q:v', String(quality), '-f', 'image2pipe', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    try { setPriority(child.pid, 10); } catch (_) {}
    let jpeg = null;
    let stderr = '';
    const parser = new JpegFrames(frame => { jpeg ??= Buffer.from(frame); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', chunk => { try { parser.push(chunk); } catch (_) { child.kill('SIGKILL'); } });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-500); });
    child.stdin.on('error', () => {});   // FFmpeg stops reading once it has its frame.
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (jpeg) resolve(jpeg);
      else reject(new Error(`No frame (${code}): ${stderr.trim().split('\n').at(-1) || 'empty input'}`));
    });
    child.stdin.end(data);
  });
}

async function writeAtomic(path, data) {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  await writeFile(temp, data);
  await rename(temp, path);
}

const list = async path => { try { return await readdir(path, { withFileTypes: true }); } catch (_) { return []; } };
const FRAME_CACHE = 'public, max-age=604800, immutable';
const INDEX_CACHE = 'public, max-age=60, must-revalidate';
const FRAME_KEY = /^([a-z0-9_-]+)\/([0-9a-f]{8})\/(\d{8})\/(\d{4})\.jpg$/;

// Frames in a directory: <dir>/<resortId>/<slug>/<YYYYMMDD>/<HHMM>.jpg, written to a dot file and renamed.
export class FileBackend {
  constructor(dir) { this.dir = dir; }

  async *scan() {
    await mkdir(this.dir, { recursive: true });
    for (const resort of await list(this.dir)) {
      if (!resort.isDirectory() || !RESORT_ID.test(resort.name)) continue;
      for (const camera of await list(join(this.dir, resort.name))) {
        if (!camera.isDirectory() || !SLUG.test(camera.name)) continue;
        const key = `${resort.name}/${camera.name}`;
        yield { key };
        for (const day of await list(join(this.dir, key))) {
          if (!day.isDirectory() || !DAY_DIR.test(day.name)) continue;
          for (const file of await list(join(this.dir, key, day.name))) {
            const path = join(this.dir, key, day.name, file.name);
            if (file.name.startsWith('.') && file.name.endsWith('.tmp')) { await rm(path, { force: true }); continue; }
            const match = FRAME.exec(file.name);
            if (match && file.isFile()) yield { key, day: day.name, hhmm: match[1], size: (await stat(path)).size };
          }
        }
      }
    }
  }

  async put(path, data) {
    await mkdir(dirname(join(this.dir, path)), { recursive: true });
    await writeAtomic(join(this.dir, path), data);
  }

  removeDay(key, day) { return rm(join(this.dir, key, day), { recursive: true, force: true }); }
  removeFrame(key, day, hhmm) { return rm(join(this.dir, key, day, `${hhmm}.jpg`), { force: true }); }

  async removeCamera(key) {
    await rm(join(this.dir, key), { recursive: true, force: true });
    await rmdir(join(this.dir, key.split('/')[0])).catch(() => {});
  }
}

// The same layout as objects under prefix in an S3 bucket (s3.mjs), served by CloudFront. Frames are immutable and
// indexes short-lived in the Cache-Control each object carries.
export class S3Backend {
  constructor(bucket, prefix = 'timelapse/') { Object.assign(this, { bucket, prefix }); }

  async *scan() {
    const seen = new Set();
    for await (const object of this.bucket.list(this.prefix)) {
      const match = FRAME_KEY.exec(object.key.slice(this.prefix.length));
      if (!match) continue;
      const key = `${match[1]}/${match[2]}`;
      if (!seen.has(key)) { seen.add(key); yield { key }; }
      yield { key, day: match[3], hhmm: match[4], size: object.size };
    }
  }

  put(path, data) {
    const frame = path.endsWith('.jpg');
    return this.bucket.put(this.prefix + path, data, { contentType: frame ? 'image/jpeg' : 'application/json',
      cacheControl: frame ? FRAME_CACHE : INDEX_CACHE });
  }

  removeDay(key, day, hhmms) { return this.bucket.deleteMany(hhmms.map(hhmm => `${this.prefix}${key}/${day}/${hhmm}.jpg`)); }
  removeFrame(key, day, hhmm) { return this.bucket.deleteMany([`${this.prefix}${key}/${day}/${hhmm}.jpg`]); }
  removeCamera(key) { return this.bucket.deleteMany([`${this.prefix}${key}/index.json`]); }
}

// Runs tasks a few at a time.
async function pool(items, limit, task) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item; (item = queue.shift()) !== undefined;) await task(item);
  }));
}

// Frames in storage, kept in memory so indexes and the size cap need no listing after start. backend is a FileBackend
// or an S3Backend; dir alone means a FileBackend there.
export class TimelapseStore {
  constructor({ dir, backend = new FileBackend(dir), keepDays = 3, maxBytes = 4 * 1024 ** 3, interval = INTERVAL, quiet = null,
    writers = 8 }) {
    Object.assign(this, { backend, keepDays, maxBytes, interval, quiet, writers });
    this.cameras = new Map();   // "<resortId>/<slug>" -> Map(day -> Map(hhmm -> bytes))
    this.names = new Map();     // "<resortId>/<slug>" -> catalog name, for its index
    this.dirty = new Set();
    this.bytes = 0;
  }

  async load() {
    for await (const entry of this.backend.scan()) {
      if (entry.day) this.record(entry.key, entry.day, entry.hhmm, entry.size);
      else this.dirty.add(entry.key);
    }
  }

  record(key, day, hhmm, size) {
    if (!this.cameras.has(key)) this.cameras.set(key, new Map());
    const days = this.cameras.get(key);
    if (!days.has(day)) days.set(day, new Map());
    const frames = days.get(day);
    this.bytes += size - (frames.get(hhmm) || 0);
    frames.set(hhmm, size);
    this.dirty.add(key);
  }

  frames(key) {
    const days = this.cameras.get(key);
    if (!days) return [];
    return [...days].sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([day, frames]) => [...frames.keys()].sort().map(hhmm => `${day}/${hhmm}`));
  }

  get count() { let count = 0; for (const days of this.cameras.values()) for (const frames of days.values()) count += frames.size; return count; }

  async save(camera, slot, jpeg) {
    const { day, hhmm } = kst(slot);
    this.names.set(camera.key, camera.name);
    await this.backend.put(`${camera.key}/${day}/${hhmm}.jpg`, jpeg);
    this.record(camera.key, day, hhmm, jpeg.length);
  }

  async removeDay(key, day) {
    const days = this.cameras.get(key);
    const frames = days?.get(day);
    if (!frames) return;
    await this.backend.removeDay(key, day, [...frames.keys()]);
    for (const size of frames.values()) this.bytes -= size;
    days.delete(day);
    this.dirty.add(key);
  }

  async removeFrame(key, day, hhmm) {
    const frames = this.cameras.get(key)?.get(day);
    if (!frames?.has(hhmm)) return;
    if (frames.size === 1) return this.removeDay(key, day);
    await this.backend.removeFrame(key, day, hhmm);
    this.bytes -= frames.get(hhmm);
    frames.delete(hhmm);
    this.dirty.add(key);
  }

  // Keeps keepDays KST days (today and the days before it), then deletes the oldest days, for every camera at once,
  // while the total is over maxBytes. If today alone is over, its oldest frames go.
  async enforce(now = Date.now()) {
    const oldest = kst(now - (this.keepDays - 1) * DAY).day;
    for (const [key, days] of this.cameras) for (const day of [...days.keys()]) if (day < oldest) await this.removeDay(key, day);
    while (this.bytes > this.maxBytes) {
      const days = [...new Set([...this.cameras.values()].flatMap(map => [...map.keys()]))].sort();
      if (!days.length) break;
      if (days.length > 1) {
        for (const key of this.cameras.keys()) await this.removeDay(key, days[0]);
        continue;
      }
      const times = [...new Set([...this.cameras.values()].flatMap(map => [...(map.get(days[0])?.keys() || [])]))].sort();
      for (const key of [...this.cameras.keys()]) await this.removeFrame(key, days[0], times[0]);
    }
  }

  // Rewrites the index of each camera whose frames changed, removes cameras left without frames, and writes the
  // manifest the site reads to decide which cameras get a timelapse button.
  async publish(now = Date.now()) {
    const dirty = [...this.dirty];
    this.dirty.clear();
    const failed = [];
    await pool(dirty, this.writers, async key => {
      try {
        const frames = this.frames(key);
        if (!frames.length) {
          await this.backend.removeCamera(key);
          this.cameras.delete(key);
          return;
        }
        const index = { name: this.names.get(key) ?? null, interval: this.interval / 1000, frames };
        await this.backend.put(`${key}/index.json`, JSON.stringify(index));
      } catch (error) {
        failed.push(`${key}: ${error.message}`);
        this.dirty.add(key);   // Written again at the next publish.
      }
    });
    const cameras = {};
    for (const key of [...this.cameras.keys()].sort()) {
      const frames = this.frames(key);
      if (frames.length) cameras[key] = { frames: frames.length, first: frames[0], last: frames.at(-1) };
    }
    await this.backend.put('index.json', JSON.stringify({ updated: new Date(now).toISOString(),
      interval: this.interval / 1000, quiet: this.quiet?.spec ?? null, cameras }));
    if (failed.length) throw new Error(`${failed.length} index writes failed, first ${failed[0]}`);
  }
}

// Runs the captures. capture[kind](camera) returns { bytes, format } with format 'mpegts' or 'jpeg', or throws.
export class Timelapse {
  constructor({ store, readCatalog, capture, quiet = parseQuiet('01:00-06:50'), concurrency = 4, encoders = 2,
    deadline = 8 * 60 * 1000, maxWidth = 960, quality = 7, extract = extractFrame, now = Date.now, log = console }) {
    Object.assign(this, { store, readCatalog, capture, quiet, concurrency, deadline, maxWidth, quality, extract, now, log });
    this.encoders = { free: encoders, waiters: [] };
    this.hashes = new Map();   // Last picture per still or YouTube camera, so a frozen picture is not stored again.
    this.timer = null;
    this.running = null;
    this.stopped = false;
    this.loaded = false;
    this.last = null;
  }

  // A directory that cannot be read or written still gets its captures scheduled, so /healthz shows why they fail.
  async start() {
    try {
      await this.load();
      try { for (const camera of timelapseCameras(await this.readCatalog())) this.store.names.set(camera.key, camera.name); } catch (_) {}
      await this.store.publish(this.now());
    } catch (error) {
      this.log.error?.(`timelapse: ${error.message}`);
    }
    this.schedule();
  }

  // Until the stored frames are listed in full, nothing is captured or published: indexes written from a partial
  // listing would hide the frames it missed, and the cap and the expiry could not reach them.
  async load() {
    if (this.loaded) return;
    await this.store.load();
    this.loaded = true;
  }

  schedule() {
    if (this.stopped) return;
    const slot = nextSlot(this.now(), this.quiet);
    this.timer = setTimeout(() => this.run(slot).finally(() => this.schedule()), slot - this.now() + SETTLE);
    this.timer.unref?.();
  }

  stop() { this.stopped = true; clearTimeout(this.timer); }

  async encode(input) {
    if (this.encoders.free > 0) this.encoders.free--;
    else await new Promise(resolve => this.encoders.waiters.push(resolve));
    try {
      return await this.extract(input.bytes, { format: input.format, maxWidth: this.maxWidth, quality: this.quality });
    } finally {
      const next = this.encoders.waiters.shift();
      if (next) next(); else this.encoders.free++;
    }
  }

  async frame(camera) {
    const input = await this.capture[camera.kind](camera);
    if (input.format === 'jpeg') {
      const size = jpegSize(input.bytes);
      if (!size) throw new Error('Not a JPEG');
      if (camera.kind === 'youtube' || camera.kind === 'image') {
        const hash = createHash('sha1').update(input.bytes).digest('hex');
        if (this.hashes.get(camera.key) === hash) throw new Error('Picture unchanged');
        this.hashes.set(camera.key, hash);
      }
      if (size.width <= this.maxWidth && input.bytes.length <= KEEP_AS_IS) return input.bytes;
    }
    return this.encode(input);
  }

  // Captures every camera for one slot. Vivaldi cameras on one recorder go one after another; everything else runs
  // a few at a time. A camera that cannot deliver (paused source, no fresh segment) simply gets no frame.
  async run(slot) {
    if (this.running) { this.log.warn?.('timelapse: previous capture still running, skipping slot'); return; }
    const result = { slot: new Date(slot).toISOString(), started: this.now(), finished: 0, captured: 0, failed: {} };
    this.running = result;
    try {
      await this.load();
      const cameras = timelapseCameras(await this.readCatalog());
      for (const camera of cameras) this.store.names.set(camera.key, camera.name);
      const groups = new Map();
      for (const camera of cameras) {
        const group = camera.kind === 'vivaldi' ? `vivaldi:${camera.source.split(':')[0]}` : camera.key;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(camera);
      }
      const queue = [...groups.values()];
      const worker = async () => {
        for (let group; (group = queue.shift());) for (const camera of group) {
          try {
            if (this.now() > slot + this.deadline) throw new Error('Out of time');
            await this.store.save(camera, slot, await this.frame(camera));
            result.captured++;
          } catch (error) {
            result.failed[camera.key] = String(error?.message || error).slice(0, 200);
          }
        }
      };
      await Promise.all(Array.from({ length: this.concurrency }, worker));
      // Frames whose deletion fails stay listed, so the next slot tries again; publishing goes ahead regardless.
      try { await this.store.enforce(this.now()); } catch (error) {
        result.enforceError = String(error?.message || error);
        this.log.error?.(`timelapse: ${result.enforceError}`);
      }
      await this.store.publish(this.now());
    } catch (error) {
      result.error = String(error?.message || error);
      this.log.error?.(`timelapse: ${result.error}`);
    } finally {
      result.finished = this.now();
      this.last = result;
      this.running = null;
    }
  }

  get stats() {
    return { running: Boolean(this.running), quiet: this.quiet?.spec ?? null, frames: this.store.count, bytes: this.store.bytes,
      cameras: this.store.cameras.size, last: this.last };
  }
}
