import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { IvfFrames, JpegFrames, VideoDecoder, isVp9Keyframe } from './video-decoder.mjs';
import { CameraPool } from './server.mjs';
const { WespConnection } = createRequire(import.meta.url)('../vivaldi.js');

test('JPEG output parser handles split markers and multiple frames', () => {
  const frames = [];
  const parser = new JpegFrames(frame => frames.push(Buffer.from(frame)));
  parser.push(Buffer.from([0, 9, 255]));
  parser.push(Buffer.from([216, 1, 2, 255]));
  parser.push(Buffer.from([217, 255, 216, 3, 255, 217]));
  assert.deepEqual(frames.map(frame => [...frame]), [[255, 216, 1, 2, 255, 217], [255, 216, 3, 255, 217]]);
});

test('IVF output parser skips the file header and splits frames across chunks', () => {
  const frames = [];
  const parser = new IvfFrames(frame => frames.push([...frame]));
  const header = Buffer.alloc(32);
  header.write('DKIF', 0);
  header.writeUInt16LE(32, 6);
  const frame = (bytes, pts) => {
    const head = Buffer.alloc(12);
    head.writeUInt32LE(bytes.length, 0);
    head.writeBigUInt64LE(BigInt(pts), 4);
    return Buffer.concat([head, Buffer.from(bytes)]);
  };
  const stream = Buffer.concat([header, frame([0x82, 1, 2], 0), frame([0x86], 1000)]);
  let start = 0;
  for (const end of [5, 33, 47, 50, stream.length]) { parser.push(stream.subarray(start, end)); start = end; }
  assert.deepEqual(frames, [[0x82, 1, 2], [0x86]]);
  assert.equal(isVp9Keyframe(Buffer.from([0x82])), true);
  assert.equal(isVp9Keyframe(Buffer.from([0x86])), false);
  assert.throws(() => new IvfFrames(() => {}).push(Buffer.from('RIFF0000')), /IVF/);
});

test('decoder output buffering is bounded', () => {
  const parser = new JpegFrames(() => {});
  assert.throws(() => parser.push(Buffer.alloc(4 * 1024 * 1024 + 1)), /limit/);
});

function videoPacket(codec) {
  const payload = Uint8Array.from([0, 0, 0, 1, 64, 1, 12, 1]);
  const packet = new Uint8Array(12 + 47 + 20 + payload.length);
  const view = new DataView(packet.buffer, 12);
  view.setUint8(1, 7);
  view.setUint16(2, 1);
  view.setUint8(4, 4);
  view.setUint8(27, codec);
  view.setUint32(30, 1760000000);
  view.setUint16(34, 123);
  view.setUint32(39, 20 + payload.length);
  packet.set(payload, 12 + 47 + 20);
  return { packet, payload };
}

test('H.265 frames reach the decoder and source ACK waits for input capacity', async () => {
  const connection = new WespConnection({ host: 'unused', port: 1 });
  let acknowledgements = 0;
  let release;
  const drained = new Promise(resolve => { release = resolve; });
  const { packet, payload } = videoPacket(7);
  connection._sendVideoAck = () => acknowledgements++;
  connection.onEncodedFrame = (bytes, codec, timestamp) => {
    assert.deepEqual(bytes, payload);
    assert.equal(codec, 7);
    assert.equal(timestamp, 1760000000123);
    return drained;
  };
  connection._handleVideoFrame(packet.buffer, packet.length - 12);
  assert.equal(acknowledgements, 0);
  release();
  await drained;
  await Promise.resolve();
  assert.equal(acknowledgements, 1);
});

test('two viewers share one decoder and idle cleanup closes it', async () => {
  let connection;
  let decoder;
  let decoderCount = 0;
  const packets = [];
  const pool = new CameraPool({ idleMs: 5,
    createConnection: () => connection = { connect() { this.onReady(); }, startVideo() {}, disconnect() {} },
    createDecoder: (codec, output) => {
      decoderCount++;
      return decoder = { write() { output(Buffer.from([255, 216, 255, 217]), 1760000000123); }, close() { this.closed = true; } };
    } });
  const client = () => ({ readyState: 1, bufferedAmount: 0, send: packet => packets.push(packet) });
  const leaveA = pool.subscribe('TEST:1', client());
  const leaveB = pool.subscribe('TEST:1', client());
  connection.onEncodedFrame(new Uint8Array([0, 0, 1]), 7, 1760000000123);
  assert.equal(decoderCount, 1);
  assert.equal(packets.length, 2);
  assert.equal(pool.stats()[0].codec, 7);
  leaveA();
  leaveB();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(decoder.closed, true);
  assert.equal(pool.cameras.size, 0);
});

test('encoded-only cameras select a continuous substream for decoding', () => {
  const connection = new WespConnection({ host: 'unused', port: 1 });
  connection.state = 'handshaking';
  connection.onEncodedFrame = () => {};
  connection._sendContentInfoReq = () => {};
  const data = new Uint8Array(12 + 4 + 40);
  const view = new DataView(data.buffer, 12);
  view.setUint8(1, 2);
  for (const [offset, number, codec, resolution] of [[4, 1, 7, 11], [24, 2, 7, 4]]) {
    view.setUint8(offset, number);
    view.setUint8(offset + 1, codec);
    view.setUint32(offset + 2, 15 << 24);
    view.setUint8(offset + 6, resolution);
  }
  connection._handleStreamInfo({ transmit: 1, bodysize: 44 }, data.buffer);
  assert.equal(connection.videoEncoding, 7);
  assert.equal(connection.videoResolution, 4);
  assert.equal(connection.videoFrameRate, 15);
  assert.equal(connection.videoRequestMode, 0);
  let packet;
  connection._send = value => { packet = new DataView(value.buffer); };
  connection._sendVideoStart();
  assert.equal(packet.getUint8(17), 7);
  assert.equal(packet.getUint8(34), 4);
  assert.equal(packet.getUint32(30), 15 << 24);
  assert.equal(packet.getUint8(18), 0);
});

test('a camera advertising JPEG can fall back after delivering no JPEG frames', async () => {
  const requests = [];
  let connection;
  const pool = new CameraPool({ retryMs: 1, idleMs: 1, createConnection: (key, options) => {
    requests.push(options);
    return connection = { videoEncoding: 3, state: 'streaming', connect() {}, disconnect() {} };
  } });
  const leave = pool.subscribe('TEST:1', { readyState: 1, bufferedAmount: 0, send() {} });
  connection.onError('source_stalled');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].preferEncoded, false);
  assert.equal(requests[1].preferEncoded, true);
  leave();
  pool.close();
});

test('continuous video uses transport backpressure without capture ACKs', async () => {
  const connection = new WespConnection({ host: 'unused', port: 1 });
  connection.videoRequestMode = 0;
  let acknowledgements = 0;
  let pauses = 0;
  let resumes = 0;
  connection.ws = { pause() { pauses++; }, resume() { resumes++; } };
  connection._sendVideoAck = () => acknowledgements++;
  connection.onEncodedFrame = async () => {};
  const { packet } = videoPacket(7);
  connection._handleVideoFrame(packet.buffer, packet.length - 12);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(acknowledgements, 0);
  assert.equal(pauses, 1);
  assert.equal(resumes, 1);
});

const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
const sample = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90', '-frames:v', '1',
  '-q:v', '2', '-f', 'image2pipe', 'pipe:1'], { maxBuffer: 1024 * 1024 });

test('JPEG frames are recompressed without waiting for the next frame', { skip: sample.status !== 0 && 'FFmpeg with lavfi is unavailable' }, async t => {
  const outputs = [];
  const decoder = new VideoDecoder(3, (jpeg, timestamp) => outputs.push({ jpeg, timestamp }), error => assert.fail(error));
  t.after(() => decoder.close());
  await decoder.write(sample.stdout, 1760000000123);
  const until = Date.now() + 2000;
  while (!outputs.length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].timestamp, 1760000000123);
  assert.deepEqual([...outputs[0].jpeg.subarray(0, 2)], [255, 216]);
  assert.ok(outputs[0].jpeg.length < sample.stdout.length);
});

const vp9 = spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout?.toString().includes('libvpx-vp9');

test('JPEG frames produce a JPEG and a VP9 keyframe without waiting for the next frame', { skip: (sample.status !== 0 || !vp9) && 'FFmpeg with lavfi and libvpx-vp9 is unavailable' }, async t => {
  const jpegs = [];
  const videos = [];
  const decoder = new VideoDecoder(3, (jpeg, timestamp) => jpegs.push(timestamp), error => assert.fail(error),
    { onVideo: (frame, key, timestamp) => videos.push({ frame, key, timestamp }) });
  t.after(() => decoder.close());
  await decoder.write(sample.stdout, 1760000000123);
  const until = Date.now() + 3000;
  while ((!jpegs.length || !videos.length) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(jpegs, [1760000000123]);
  assert.equal(videos.length, 1);
  assert.equal(videos[0].key, true);
  assert.equal(videos[0].timestamp, 1760000000123);
  assert.equal(videos[0].frame[0] >> 6, 2);
});

function videoPool() {
  let connection;
  const pool = new CameraPool({ retryMs: 1, idleMs: 1,
    createConnection: () => connection = { connect() { this.onReady(); }, startVideo() {}, disconnect() {} },
    createDecoder: (codec, output, failed, { onVideo }) => ({ write(bytes, timestamp) {
      if (bytes[0] === 255) output(Buffer.from([255, 216, bytes[1], 255, 217]), timestamp);
      else onVideo(Buffer.from([bytes[1]]), bytes[0] === 1, timestamp);
    }, close() {} }) });
  const viewer = (bufferedAmount = 0) => {
    const client = { readyState: 1, bufferedAmount, packets: [], send(packet) { this.packets.push(packet); } };
    client.types = () => client.packets.map(packet => `${packet[0]}:${packet.at(-1) === 217 ? packet.at(-3) : packet.at(-1)}`);
    return client;
  };
  // Test frames: [255, n] is a JPEG output, [1, n] a VP9 keyframe and [0, n] a VP9 delta frame.
  const frame = bytes => connection.onEncodedFrame(new Uint8Array(bytes), 3, 1760000000000 + bytes[1]);
  return { pool, viewer, frame };
}

test('VP9 viewers joining mid-stream receive the frames since the last keyframe', () => {
  const { pool, viewer, frame } = videoPool();
  const first = viewer();
  const jpeg = viewer();
  pool.subscribe('TEST:1', first, 'vp9');
  pool.subscribe('TEST:1', jpeg);
  for (const bytes of [[0, 1], [255, 2], [1, 3], [0, 4], [255, 5], [0, 6]]) frame(bytes);
  assert.deepEqual(first.types(), ['2:2', '1:3', '0:4', '0:6']);
  assert.deepEqual(jpeg.packets.map(packet => packet.at(-3)), [2, 5]);
  assert.equal(jpeg.packets[0].readDoubleBE(0), 1760000000002);
  const late = viewer();
  pool.subscribe('TEST:1', late, 'vp9');
  assert.deepEqual(late.types(), ['1:3', '0:4', '0:6']);
  assert.equal(late.packets[0].readDoubleBE(1), 1760000000003);
  assert.equal(pool.stats()[0].videoViewers, 2);
  assert.ok(pool.sent.vp9 > 0 && pool.sent.jpeg > 0);
  pool.close();
});

test('VP9 viewers that fall behind skip to the next keyframe and see JPEG meanwhile', () => {
  const { pool, viewer, frame } = videoPool();
  const client = viewer();
  pool.subscribe('TEST:1', client, 'vp9');
  frame([1, 1]);
  client.bufferedAmount = 300 * 1024;
  frame([0, 2]);
  client.bufferedAmount = 0;
  for (const bytes of [[0, 3], [255, 4], [1, 5], [255, 6], [0, 7]]) frame(bytes);
  assert.deepEqual(client.types(), ['1:1', '2:4', '1:5', '0:7']);
  assert.equal(pool.stats()[0].dropped, 1);
  pool.close();
});

test('JPEG cameras use the recompressing decoder and fall back to passthrough when it fails', async () => {
  let connection;
  const decoders = [];
  const packets = [];
  let produce = true;
  const pool = new CameraPool({ retryMs: 1, idleMs: 1,
    createConnection: () => connection = { connect() { this.onReady(); }, startVideo() {}, disconnect() {} },
    createDecoder: (codec, output, failed) => {
      const decoder = { codec, write() { if (produce) output(Buffer.from([255, 216, 1, 255, 217]), 1760000000123); }, fail: failed, close() {} };
      decoders.push(decoder);
      return decoder;
    } });
  const leave = pool.subscribe('TEST:1', { readyState: 1, bufferedAmount: 0, send: packet => packets.push(packet) });
  connection.onEncodedFrame(new Uint8Array([255, 216, 9, 255, 217]), 3, 1760000000123);
  assert.equal(decoders.length, 1);
  assert.equal(decoders[0].codec, 3);
  assert.deepEqual([...packets[0].subarray(8)], [255, 216, 1, 255, 217]);
  // A decoder that produced frames before dying is restarted rather than abandoned.
  decoders[0].fail(new Error('Killed'));
  await new Promise(resolve => setTimeout(resolve, 10));
  decoders.length = 0;
  produce = false;
  connection.onEncodedFrame(new Uint8Array([255, 216, 9, 255, 217]), 3, 1760000000234);
  assert.equal(decoders.length, 1);
  decoders[0].fail(new Error('Invalid JPEG'));
  await new Promise(resolve => setTimeout(resolve, 10));
  connection.onEncodedFrame(new Uint8Array([255, 216, 9, 255, 217]), 3, 1760000000456);
  assert.equal(decoders.length, 1);
  assert.deepEqual([...packets.at(-1).subarray(8)], [255, 216, 9, 255, 217]);
  leave();
  pool.close();
});
