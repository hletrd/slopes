(() => {
  'use strict';
  const params = new URLSearchParams(location.search);
  const serial = params.get('serial');
  const channel = params.get('channel');
  const container = document.getElementById('player-container');
  const host = document.getElementById('vivaldi-player');
  const play = document.getElementById('play-button');
  const pause = document.getElementById('pause-button');
  if (!/^[A-Z0-9]+$/.test(serial || '') || !/^[1-9][0-9]?$/.test(channel || '')) {
    host.textContent = '웹캠 주소가 올바르지 않습니다.';
    return;
  }
  const image = document.createElement('img');
  image.className = 'img-responsive';
  image.alt = '비발디파크 실시간 웹캠';
  image.style.cssText = 'position:absolute;object-fit:contain';
  const canvas = document.createElement('canvas');
  canvas.className = 'img-responsive';
  canvas.style.cssText = 'position:absolute;object-fit:contain;display:none';
  const timestamp = document.createElement('span');
  timestamp.className = '__video-timestamp';
  timestamp.style.cssText = 'position:absolute;color:white;background:#0008;font-size:12px';
  host.append(image, canvas, timestamp);
  // VP9 needs about a third of the JPEG bandwidth; browsers without a WebCodecs VP9 decoder keep the JPEG stream.
  const VP9 = { codec: 'vp09.00.31.08', optimizeForLatency: true };
  const VIDEO_OFF = 'vivaldi-vp9-off';
  let videoSupport = null;
  let socket = null;
  let player = null;
  let active = false;
  let attempt = 0;
  let retry = null;
  let retryDelay = 1000;
  let frameUrl = null;

  function supportsVideo() {
    if (!videoSupport) videoSupport = (async () => {
      try { if (sessionStorage.getItem(VIDEO_OFF)) return false; } catch (_) {}
      try { return typeof VideoDecoder === 'function' && (await VideoDecoder.isConfigSupported(VP9)).supported === true; }
      catch (_) { return false; }
    })();
    return videoSupport;
  }

  // A decoder that fails once is not retried for the rest of the browser session.
  function disableVideo() {
    videoSupport = Promise.resolve(false);
    try { sessionStorage.setItem(VIDEO_OFF, '1'); } catch (_) {}
  }

  function showTime(time) {
    timestamp.textContent = new Date(time).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
  }

  function showJpeg(buffer, offset, time) {
    const next = URL.createObjectURL(new Blob([new Uint8Array(buffer, offset)], { type: 'image/jpeg' }));
    image.src = next;
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    frameUrl = next;
    image.style.display = '';
    canvas.style.display = 'none';
    showTime(time);
  }

  // VP9 messages are [type][timestamp][data]: type 0 is a delta frame, 1 a keyframe and 2 a JPEG shown until video starts.
  function createVideoPlayer(onFailure) {
    const context = canvas.getContext('2d');
    let keySeen = false;
    let outputs = 0;
    let failed = false;
    let watchdog = null;
    const fail = error => {
      if (failed) return;
      failed = true;
      // Browsers reclaim idle decoders; only real decoding failures switch to JPEG.
      if (error?.name !== 'QuotaExceededError') disableVideo();
      onFailure();
    };
    const decoder = new VideoDecoder({
      output: frame => {
        outputs++;
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        context.drawImage(frame, 0, 0);
        showTime(frame.timestamp / 1000);
        frame.close();
        canvas.style.display = '';
        image.style.display = 'none';
      },
      error: fail,
    });
    try { decoder.configure(VP9); } catch (error) { decoder.close(); throw error; }
    return {
      receive(buffer) {
        if (buffer.byteLength < 10) return;
        const view = new DataView(buffer);
        const type = view.getUint8(0);
        const time = view.getFloat64(1);
        if (type === 2) { showJpeg(buffer, 9, time); return; }
        if (type === 1 && !keySeen) {
          keySeen = true;
          // Some decoders report support but never produce frames.
          watchdog = setTimeout(() => { if (!outputs) fail(); }, 5000);
        }
        if (!keySeen || failed || decoder.state !== 'configured') return;
        try {
          decoder.decode(new EncodedVideoChunk({ type: type === 1 ? 'key' : 'delta', timestamp: Math.round(time * 1000),
            data: new Uint8Array(buffer, 9) }));
        } catch (error) { fail(error); }
      },
      close() {
        clearTimeout(watchdog);
        if (decoder.state !== 'closed') decoder.close();
      },
    };
  }

  async function connect() {
    if (!active) return;
    const current = ++attempt;
    timestamp.textContent = '연결 중…';
    const video = await supportsVideo();
    if (!active || current !== attempt) return;
    const base = location.hostname === 'hletrd.github.io' ? 'https://ski.atik.kr' : location.origin;
    const url = new URL(`/relay/vivaldi/${serial}/${channel}`, base);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws = null;
    let videoPlayer = null;
    if (video) {
      try { videoPlayer = createVideoPlayer(() => ws.close()); }
      catch (_) { disableVideo(); }
    }
    url.pathname += videoPlayer ? '/vp9' : '';
    player = videoPlayer;
    ws = new WebSocket(url);
    socket = ws;
    ws.binaryType = 'arraybuffer';
    ws.onmessage = event => {
      if (socket !== ws || !active || !(event.data instanceof ArrayBuffer)) return;
      retryDelay = 1000;
      if (videoPlayer) videoPlayer.receive(event.data);
      else if (event.data.byteLength >= 12) showJpeg(event.data, 8, new DataView(event.data).getFloat64(0));
    };
    ws.onclose = () => {
      if (socket !== ws || !active) return;
      socket = null;
      videoPlayer?.close();
      if (player === videoPlayer) player = null;
      retry = setTimeout(connect, retryDelay + Math.random() * 500);
      retryDelay = Math.min(retryDelay * 2, 30000);
    };
    ws.onerror = () => ws.close();
  }

  function start() {
    if (active) return;
    active = true;
    container.classList.add('playing');
    play.style.display = 'none';
    pause.style.display = '';
    connect();
  }

  function stop() {
    active = false;
    attempt++;
    clearTimeout(retry);
    if (socket) {
      socket.onclose = null;
      socket.close();
      socket = null;
    }
    player?.close();
    player = null;
    container.classList.remove('playing');
    play.style.display = 'flex';
    pause.style.display = 'none';
    if (frameUrl) { URL.revokeObjectURL(frameUrl); frameUrl = null; }
  }

  play.addEventListener('click', start);
  pause.addEventListener('click', stop);
  container.addEventListener('touchstart', () => {
    if (!active) return;
    pause.style.display = 'flex';
    pause.style.opacity = '1';
    pause.style.visibility = 'visible';
    setTimeout(() => { pause.style.opacity = ''; pause.style.visibility = ''; }, 3000);
  });
  window.addEventListener('message', event => {
    if (event.origin !== location.origin || event.source !== parent) return;
    if (event.data?.action === 'play') start();
    if (event.data?.action === 'pause') stop();
  });
  window.addEventListener('pagehide', stop);
  if (params.get('autoplay') === 'true') start();
})();
