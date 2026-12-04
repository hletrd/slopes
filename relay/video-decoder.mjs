import { spawn } from 'node:child_process';

const MAX_FRAME = 4 * 1024 * 1024;
// An access unit delimiter after each frame tells FFmpeg's parser the frame is complete without waiting for the next one.
const DELIMITERS = { 6: Buffer.from([0, 0, 0, 1, 9, 0xf0]), 7: Buffer.from([0, 0, 0, 1, 0x46, 1, 0x50]) };

export class JpegFrames {
  constructor(onFrame) { this.onFrame = onFrame; this.buffer = Buffer.alloc(0); }
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_FRAME) throw new Error('Decoded frame exceeds limit');
    while (this.buffer.length) {
      const start = this.buffer.indexOf(Buffer.from([255, 216]));
      if (start < 0) { this.buffer = this.buffer.subarray(-1); return; }
      if (start) this.buffer = this.buffer.subarray(start);
      const end = this.buffer.indexOf(Buffer.from([255, 217]), 2);
      if (end < 0) return;
      this.onFrame(this.buffer.subarray(0, end + 2));
      this.buffer = this.buffer.subarray(end + 2);
    }
  }
}

// IVF is a file header followed by frames, each prefixed with its size and timestamp.
export class IvfFrames {
  constructor(onFrame) { this.onFrame = onFrame; this.buffer = Buffer.alloc(0); this.header = false; }
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (!this.header) {
      if (this.buffer.length < 8) return;
      if (this.buffer.toString('latin1', 0, 4) !== 'DKIF') throw new Error('Invalid IVF header');
      const length = this.buffer.readUInt16LE(6);
      if (this.buffer.length < length) return;
      this.buffer = this.buffer.subarray(length);
      this.header = true;
    }
    while (this.buffer.length >= 12) {
      const size = this.buffer.readUInt32LE(0);
      if (size > MAX_FRAME) throw new Error('Encoded frame exceeds limit');
      if (this.buffer.length < 12 + size) return;
      this.onFrame(this.buffer.subarray(12, 12 + size));
      this.buffer = this.buffer.subarray(12 + size);
    }
  }
}

// A VP9 frame header starts with the frame marker, the profile bits, show_existing_frame and frame_type (0 = key).
export function isVp9Keyframe(frame) {
  if (!frame.length || frame[0] >> 6 !== 2) return false;
  const profile = (frame[0] >> 5 & 1) | (frame[0] >> 4 & 1) << 1;
  const shift = profile === 3 ? 2 : 3;
  return (frame[0] >> shift & 1) === 0 && (frame[0] >> shift - 1 & 1) === 0;
}

export class VideoDecoder {
  constructor(codec, onFrame, onError, { frameRate = 15, maxWidth = 960, quality = 11, interval = 0.8, onVideo = null,
    videoQuality = 38, keyInterval = 15 } = {}) {
    this.codec = codec;
    this.closed = false;
    this.timestamp = 0;
    this.stderr = '';
    this.writeTail = Promise.resolve();
    // JPEG input is framed as multipart with Content-Length so FFmpeg emits each frame without waiting for the next.
    const format = { 3: 'mpjpeg', 6: 'h264', 7: 'hevc' }[codec];
    if (!format) throw new Error('Unsupported camera encoding');
    this.multipart = codec === 3;
    // Frames are timed by when they leave the decoder because cameras misreport their frame rate; the gap tolerates network jitter.
    const select = `setpts='(time(0)-${Date.now() / 1000})/TB',select='isnan(prev_selected_t)+gte(t-prev_selected_t,${interval})'`;
    const scale = `scale=w='min(${maxWidth},iw)':h=-2`;
    const output = ['-fps_mode', 'passthrough', '-threads', '1', '-flush_packets', '1'];
    this.process = spawn(process.env.FFMPEG_BIN || 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-max_alloc', '67108864',
      '-threads', '1', '-filter_complex_threads', '1', '-fflags', '+genpts', '-flags', 'low_delay',
      '-probesize', '8192', '-analyzeduration', '100000', '-f', format,
      ...(this.multipart ? [] : ['-framerate', String(frameRate)]),
      '-max_pixels', '8294400', '-i', 'pipe:0',
      '-filter_complex', `[0:v]${select},${scale}${onVideo ? ',split=2[jpeg][video]' : '[jpeg]'}`,
      '-map', '[jpeg]', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-q:v', String(quality), ...output, '-f', 'image2pipe', 'pipe:1',
      // VP9 realtime mode encodes each frame as soon as it arrives; keyframes let new viewers start decoding.
      ...(onVideo ? ['-map', '[video]', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', '-deadline', 'realtime', '-cpu-used', '8',
        '-lag-in-frames', '0', '-row-mt', '0', '-crf', String(videoQuality), '-b:v', '0', '-g', String(keyInterval),
        ...output, '-f', 'ivf', 'pipe:3'] : []),
    ], { stdio: ['pipe', 'pipe', 'pipe', onVideo ? 'pipe' : 'ignore'] });
    const fail = error => { if (!this.closed) { this.close(); onError(error); } };
    const read = (stream, parser) => {
      stream.on('data', chunk => { try { parser.push(chunk); } catch (error) { fail(error); } });
      stream.on('error', fail);
    };
    read(this.process.stdout, new JpegFrames(jpeg => { if (!this.closed) onFrame(Buffer.from(jpeg), this.timestamp); }));
    if (onVideo) read(this.process.stdio[3], new IvfFrames(frame => {
      if (!this.closed) onVideo(Buffer.from(frame), isVp9Keyframe(frame), this.timestamp);
    }));
    this.process.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk.toString()).slice(-2000); });
    this.process.stdin.on('error', fail);
    this.process.on('error', fail);
    this.process.on('exit', code => fail(new Error(`Video decoder exited (${code}): ${this.stderr.slice(-500)}`)));
  }

  write(bytes, timestamp) {
    const result = this.writeTail.then(() => this.writeFrame(bytes, timestamp));
    this.writeTail = result.catch(() => {});
    return result;
  }

  writeFrame(bytes, timestamp) {
    if (this.closed) return Promise.reject(new Error('Video decoder is closed'));
    this.timestamp = timestamp;
    return new Promise((resolve, reject) => {
      const stream = this.process.stdin;
      const done = error => {
        stream.off('drain', drained);
        stream.off('error', failed);
        stream.off('close', closed);
        error ? reject(error) : resolve();
      };
      const drained = () => done();
      const failed = error => done(error);
      const closed = () => done(new Error('Decoder input closed'));
      stream.once('drain', drained);
      stream.once('error', failed);
      stream.once('close', closed);
      const data = this.multipart ? Buffer.concat([
        Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${bytes.length}\r\n\r\n`), bytes, Buffer.from('\r\n'),
      ]) : Buffer.concat([bytes, DELIMITERS[this.codec]]);
      if (stream.write(data)) done();
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.process.stdin.destroy();
    this.process.kill();
    const timer = setTimeout(() => { if (this.process.exitCode === null) this.process.kill('SIGKILL'); }, 1000);
    timer.unref();
  }
}
