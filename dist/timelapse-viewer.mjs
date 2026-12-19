// Timelapse player for the camera cards of main.js and vinext. The relay stores one frame per camera every ten
// minutes under /timelapse/ on CloudFront (see relay/README.md); this plays them back as an image sequence.
import { cameraSlug } from './timelapse-slug.mjs';

const MANIFEST_TTL = 5 * 60 * 1000;
const PRELOAD = 4;               // Frames downloading at once.
const BASE_FPS = 6;              // 1x plays an hour of frames per second.
const SPEEDS = [1, 2, 4, 8];
const KST = 9 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

// The relay uploads frames to S3, and CloudFront serves them to every copy of the site (relay/README.md).
export const TIMELAPSE_BASE = 'https://d3186ur4dt774d.cloudfront.net';

export function timelapseBase() {
  return TIMELAPSE_BASE;
}

let manifest = null;
let manifestAt = 0;

// Frames are named after KST wall-clock time: "20261218/1430".
export function kstStem(ms) {
  const date = new Date(ms + KST);
  const pad = value => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}/${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}`;
}

export function frameLabel(stem) {
  return `${Number(stem.slice(4, 6))}/${Number(stem.slice(6, 8))} ${stem.slice(9, 11)}:${stem.slice(11, 13)}`;
}

// The frames of the last 24 hours, or of one KST day ("20261218").
export function selectFrames(frames, range, now = Date.now()) {
  if (range === 'last24h') {
    const since = kstStem(now - DAY);
    return frames.filter(stem => stem > since);
  }
  return frames.filter(stem => stem.startsWith(`${range}/`));
}

export function loadTimelapseManifest(base = '') {
  if (!manifest || Date.now() - manifestAt > MANIFEST_TTL) {
    manifestAt = Date.now();
    manifest = fetch(`${base}/timelapse/index.json`)
      .then(response => (response.ok ? response.json() : null))
      .catch(() => null);
  }
  return manifest;
}

// Whether the camera has stored frames, so cards without any show no button.
export async function hasTimelapse(resortId, name, base = '') {
  const data = await loadTimelapseManifest(base);
  return Boolean(data?.cameras?.[`${resortId}/${cameraSlug(resortId, name)}`]?.frames);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function iconButton(className, icon, label) {
  const button = element('button', className);
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.title = label;
  button.innerHTML = `<i class="bi ${icon}" aria-hidden="true"></i>`;
  return button;
}

// text: { title, play, pause, speed, close, last24h, loading, empty, error, hint, dayLabel(day) }
export function openTimelapse({ resortId, name, title = name, base = '', text }) {
  const root = `${base}/timelapse/${resortId}/${cameraSlug(resortId, name)}/`;
  const previousFocus = document.activeElement;
  const overlay = element('div', 'timelapse-overlay');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', `${text.title}: ${title}`);
  const dialog = element('div', 'timelapse-dialog');
  const header = element('div', 'timelapse-header');
  const heading = element('h3', 'timelapse-title', title);
  const rangeSelect = element('select', 'timelapse-range');
  rangeSelect.setAttribute('aria-label', text.title);
  const closeButton = iconButton('timelapse-close', 'bi-x-lg', text.close);
  header.append(heading, rangeSelect, closeButton);

  const stage = element('div', 'timelapse-stage');
  const image = element('img', 'timelapse-image');
  image.alt = title;
  const stamp = element('div', 'timelapse-stamp');
  const status = element('div', 'timelapse-status', text.loading);
  stage.append(image, stamp, status);

  const controls = element('div', 'timelapse-controls');
  const playButton = iconButton('timelapse-play', 'bi-play-fill', text.play);
  const scrubber = element('input', 'timelapse-scrubber');
  scrubber.type = 'range';
  scrubber.min = '0';
  scrubber.step = '1';
  scrubber.setAttribute('aria-label', text.title);
  const time = element('span', 'timelapse-time');
  const speedSelect = element('select', 'timelapse-speed');
  speedSelect.setAttribute('aria-label', text.speed);
  for (const speed of SPEEDS) speedSelect.append(new Option(`${speed}×`, String(speed)));
  controls.append(playButton, scrubber, time, speedSelect);
  const hint = element('p', 'timelapse-hint', text.hint || '');
  dialog.append(header, stage, controls, hint);
  overlay.append(dialog);

  let frames = [];
  let all = [];
  let index = 0;
  let playing = false;
  let timer = null;
  let generation = 0;
  let loaded = new Map();   // stem -> Image once downloaded
  const failed = new Set();  // Frames that could not be downloaded; playback skips them.
  let queue = [];
  let active = 0;

  const url = stem => `${root}${stem}.jpg`;
  const setPlaying = value => {
    playing = value && frames.length > 1;
    playButton.innerHTML = `<i class="bi ${playing ? 'bi-pause-fill' : 'bi-play-fill'}" aria-hidden="true"></i>`;
    playButton.setAttribute('aria-label', playing ? text.pause : text.play);
    playButton.title = playing ? text.pause : text.play;
    clearTimeout(timer);
    if (playing) timer = setTimeout(tick, 1000 / (BASE_FPS * Number(speedSelect.value)));
  };
  const progress = () => {
    const ready = frames.filter(stem => loaded.has(stem)).length;
    scrubber.style.setProperty('--loaded', `${frames.length ? (ready / frames.length) * 100 : 0}%`);
    status.textContent = `${text.loading} ${ready}/${frames.length}`;
    status.hidden = loaded.has(frames[index]);
  };
  const show = position => {
    if (!frames.length) return;
    index = Math.max(0, Math.min(frames.length - 1, position));
    scrubber.value = String(index);
    const label = frameLabel(frames[index]);
    stamp.textContent = label;
    time.textContent = label;
    if (loaded.has(frames[index])) image.src = url(frames[index]);
    else image.removeAttribute('src');
    progress();
  };
  // Downloads frames in order from where the viewer is, a few at a time, so playback can start at once.
  const pump = () => {
    const current = generation;
    while (active < PRELOAD && queue.length) {
      const stem = queue.shift();
      if (loaded.has(stem)) continue;
      active++;
      const picture = new Image();
      picture.decoding = 'async';
      const done = ok => {
        if (current !== generation) return;
        active--;
        if (ok) loaded.set(stem, picture); else failed.add(stem);
        if (ok && stem === frames[index]) show(index);
        else progress();
        pump();
      };
      picture.onload = () => done(true);
      picture.onerror = () => done(false);
      picture.src = url(stem);
    }
  };
  const tick = () => {
    if (!playing) return;
    const speed = Number(speedSelect.value);
    let next = index;
    do next = next + 1 < frames.length ? next + 1 : 0;
    while (failed.has(frames[next]) && next !== index);
    // Wait for the next frame to arrive instead of skipping it, and hold the last frame for a moment before repeating.
    if (loaded.has(frames[next])) show(next);
    timer = setTimeout(tick, index === frames.length - 1 ? 1000 : 1000 / (BASE_FPS * speed));
  };
  const choose = range => {
    generation++;
    active = 0;
    frames = selectFrames(all, range);
    scrubber.max = String(Math.max(0, frames.length - 1));
    scrubber.disabled = frames.length < 2;
    playButton.disabled = frames.length < 2;
    if (!frames.length) {
      image.removeAttribute('src');
      stamp.textContent = '';
      time.textContent = '';
      status.hidden = false;
      status.textContent = text.empty;
      setPlaying(false);
      return;
    }
    queue = [...frames];
    show(0);
    pump();
    setPlaying(true);
  };

  const close = () => {
    generation++;
    setPlaying(false);
    queue = [];
    loaded = new Map();
    document.removeEventListener('keydown', onKey);
    overlay.remove();
    previousFocus?.focus?.();
  };
  const onKey = event => {
    if (event.key === 'Escape') { close(); return; }
    if (event.target instanceof HTMLSelectElement) return;
    if (event.key === ' ' && event.target !== playButton) { event.preventDefault(); setPlaying(!playing); }
    else if (event.key === 'ArrowLeft' && event.target !== scrubber) { setPlaying(false); show(index - 1); }
    else if (event.key === 'ArrowRight' && event.target !== scrubber) { setPlaying(false); show(index + 1); }
  };

  closeButton.addEventListener('click', close);
  overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
  playButton.addEventListener('click', () => setPlaying(!playing));
  scrubber.addEventListener('input', () => {
    setPlaying(false);
    show(Number(scrubber.value));
    // Frames near the new position come first.
    queue = [...frames.slice(index), ...frames.slice(0, index)].filter(stem => !loaded.has(stem));
    pump();
  });
  rangeSelect.addEventListener('change', () => choose(rangeSelect.value));
  document.addEventListener('keydown', onKey);
  (document.fullscreenElement || document.body).append(overlay);
  closeButton.focus();

  fetch(`${root}index.json`)
    .then(response => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
    .then(data => {
      if (!overlay.isConnected) return;
      all = (data.frames || []).filter(stem => /^\d{8}\/\d{4}$/.test(stem)).sort();
      rangeSelect.append(new Option(text.last24h, 'last24h'));
      for (const day of [...new Set(all.map(stem => stem.slice(0, 8)))].reverse()) {
        rangeSelect.append(new Option(text.dayLabel(day), day));
      }
      // Overnight the last 24 hours may hold nothing new; the newest day is shown then.
      const range = selectFrames(all, 'last24h').length ? 'last24h' : all.at(-1)?.slice(0, 8) || 'last24h';
      rangeSelect.value = range;
      choose(range);
    })
    .catch(() => {
      status.hidden = false;
      status.textContent = text.error;
    });
  return { close };
}
