// Slope map: a resort's OpenStreetMap runs and lifts drawn as SVG, shown flat over shaded relief (2D)
// or draped over the elevation model (3D). Built data comes from .github/scripts/build_slope_maps.py:
// maps/<id>.json holds geometry in heightmap pixels and maps/<id>.png the Terrarium-encoded elevation.
// Three.js loads only when a 3D view opens; both builds below are the same jsDelivr module, so OrbitControls
// shares the one Three.js instance.
const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.187.0/+esm';
const ORBIT_URL = 'https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/controls/OrbitControls.js/+esm';
const SVG_NS = 'http://www.w3.org/2000/svg';
const EXAGGERATION = 1.25;
const LIFT_CLEARANCE = 12;
// Texture side in pixels; phones get less to stay within GPU memory.
const TEXTURE_MAX = () => (matchMedia('(max-width: 768px)').matches ? 2048 : 4096);

export const DIFFICULTY_COLORS = {
  novice: '#2e9d4f', easy: '#2e9d4f', intermediate: '#2f6fd6', advanced: '#1a1a1a',
  expert: '#c62f3a', freeride: '#d9822b', extreme: '#d9822b',
};
const UNKNOWN_COLOR = '#7c6fd6';
const CLOSED_COLOR = '#8f98a3';

// --- data -------------------------------------------------------------------------------------------------

const cache = new Map();

export function loadMap(id, base = '') {
  if (!cache.has(id)) {
    cache.set(id, (async () => {
      const [meta, blob] = await Promise.all([
        fetch(`${base}maps/${id}.json`).then(response => { if (!response.ok) throw new Error(`map ${response.status}`); return response.json(); }),
        fetch(`${base}maps/${id}.png`).then(response => { if (!response.ok) throw new Error(`terrain ${response.status}`); return response.blob(); }),
      ]);
      // Heights are encoded in the colour channels, so the browser must not colour-manage them.
      const bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(bitmap, 0, 0);
      const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      const heights = new Float32Array(bitmap.width * bitmap.height);
      for (let i = 0; i < heights.length; i++) {
        heights[i] = pixels[i * 4] * 256 + pixels[i * 4 + 1] + pixels[i * 4 + 2] / 256 - 32768;
      }
      return { meta, heights };
    })());
    cache.get(id).catch(() => cache.delete(id));
  }
  return cache.get(id);
}

// Geometry uses pixel-edge coordinates (0..width); elevation sample i sits at the centre of pixel i (i + 0.5).
function heightAt({ meta, heights }, x, y) {
  const cx = Math.min(Math.max(x - 0.5, 0), meta.width - 1);
  const cy = Math.min(Math.max(y - 0.5, 0), meta.height - 1);
  const x0 = Math.floor(cx), y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, meta.width - 1), y1 = Math.min(y0 + 1, meta.height - 1);
  const fx = cx - x0, fy = cy - y0;
  const at = (px, py) => heights[py * meta.width + px];
  return at(x0, y0) * (1 - fx) * (1 - fy) + at(x1, y0) * fx * (1 - fy) + at(x0, y1) * (1 - fx) * fy + at(x1, y1) * fx * fy;
}

// --- matching official status to OSM runs -----------------------------------------------------------------

const ROMAN = { 'ⅰ': '1', 'ⅱ': '2', 'ⅲ': '3', 'ⅳ': '4', 'ⅴ': '5', 'ⅵ': '6', 'ⅶ': '7', 'ⅷ': '8', 'ⅸ': '9', 'ⅹ': '10' };

export function normalizeName(value) {
  return String(value || '').toLowerCase()
    .replace(/[ⅰ-ⅹ]/g, c => ROMAN[c])
    .replace(/\b(i{1,3}|iv|v|vi{1,3})\b/g, m => ({ i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8 })[m])
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/\s*(슬로프|코스|course|slope|run)$/u, '')
    .replace(/[\s\-_.·,'"]/g, '');
}

function nearlyEqual(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  // One substitution, insertion or deletion: OSM spellings such as 뉴엘로우 for 뉴옐로우.
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

// Returns one entry per run: the matched official slope or null.
export function matchRuns(meta, status, aliases = {}) {
  if (aliases._match === false) return meta.runs.map(() => null);
  const slopes = (status?.slopes || []).map(slope => {
    const keys = new Set([normalizeName(slope.name), normalizeName(`${slope.group || ''}${slope.name}`)]);
    for (const alias of [].concat(aliases[slope.name] || [])) keys.add(normalizeName(alias));
    keys.delete('');
    return { slope, keys: [...keys] };
  });
  return meta.runs.map(run => {
    const names = [run.name, run.name_en, run.ref].filter(Boolean).map(normalizeName).filter(Boolean);
    if (!names.length) return null;
    // Several official sections can share one OSM run (이스턴 상단/하단): it is open when any of them is.
    const exact = slopes.filter(({ keys }) => keys.some(key => names.includes(key))).map(({ slope }) => slope);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
      // The shared start of the section names labels the run: 테크노Ⅰ/테크노Ⅱ → 테크노, 이스턴 상단/하단 → 이스턴.
      let prefix = exact[0].name;
      for (const { name } of exact) while (!name.startsWith(prefix)) prefix = prefix.slice(0, -1);
      prefix = prefix.replace(/[\sⅠ-Ⅹ\d\-(/]+$/u, '');
      return { ...exact[0], name: exact.map(slope => slope.name).join(' / '), label: prefix.length >= 2 ? prefix : '', open: exact.some(slope => slope.open), merged: true };
    }
    const close = slopes.filter(({ keys }) => keys.some(key => names.some(name => nearlyEqual(key, name))));
    return close.length === 1 ? close[0].slope : null;
  });
}

// --- SVG ------------------------------------------------------------------------------------------------

function pathData(points, closed) {
  return points.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join('') + (closed ? 'Z' : '');
}

function polylineLength(points) {
  let length = 0;
  for (let i = 1; i < points.length; i++) length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  return length;
}

function midpoint(points) {
  const half = polylineLength(points) / 2;
  let walked = 0;
  for (let i = 1; i < points.length; i++) {
    const step = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    if (walked + step >= half) {
      const t = step ? (half - walked) / step : 0;
      return [points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t, points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t];
    }
    walked += step;
  }
  return points[0];
}

// The official name wins in Korean, since OSM often names Korean runs in English ("Alpha" for 알파).
function runLabel(run, language, match) {
  if (language === 'en') return run.name_en || (/[a-z]/i.test(run.name || '') ? run.name : '') || match?.name || run.name || '';
  if (match?.merged) return match.label || run.name || match.name;
  return match?.name || run.name || run.name_en || '';
}

// Builds the map as an SVG string in heightmap pixel units. `matches` comes from matchRuns.
// `size` sets the intrinsic pixel size, so the SVG rasterizes sharply when drawn into a large texture.
// Widths are in metres (divided by the grid's metres per pixel), so every zoom level draws runs alike.
// Open runs are bold; closed runs keep their difficulty colour but fade and dash.
// `labelAngle` (degrees, clockwise) turns labels to read upright from a camera that is not north-up.
export function buildSvg(meta, matches, { language = 'ko', labels = true, size = [meta.width, meta.height], labelAngle = 0, osmNames = true } = {}) {
  const m = metres => metres / meta.metersPerPixel;
  const parts = [`<svg xmlns="${SVG_NS}" viewBox="0 0 ${meta.width} ${meta.height}" width="${size[0]}" height="${size[1]}">`];
  const color = run => (Object.hasOwn(DIFFICULTY_COLORS, run.difficulty) ? DIFFICULTY_COLORS[run.difficulty] : UNKNOWN_COLOR);
  const state = match => (match ? (match.open ? 'open' : 'closed') : 'unknown');

  meta.runs.forEach((run, i) => {
    if (!run.area) return;
    const closed = state(matches[i]) === 'closed';
    parts.push(`<path d="${pathData(run.points, true)}" fill="${color(run)}" fill-opacity="${closed ? 0.1 : 0.25}" stroke="${color(run)}" stroke-opacity="${closed ? 0.35 : 0.7}" stroke-width="${m(6)}"/>`);
  });
  const lines = meta.runs.map((run, i) => ({ run, state: state(matches[i]) })).filter(({ run }) => !run.area);
  // Closed runs first so open ones draw on top where they share a trail.
  lines.sort((a, b) => (a.state === 'closed') - (b.state === 'closed')).reverse();
  for (const { run, state: s } of lines) {
    const width = { open: 26, unknown: 20, closed: 14 }[s];
    parts.push(`<path d="${pathData(run.points)}" fill="none" stroke="#fff" stroke-opacity="${s === 'closed' ? 0.5 : 0.9}" stroke-width="${m(width + 14)}" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${pathData(run.points)}" fill="none" stroke="${color(run)}" stroke-opacity="${s === 'closed' ? 0.55 : 1}" stroke-width="${m(width)}" stroke-linecap="round" stroke-linejoin="round"${s === 'closed' ? ` stroke-dasharray="${m(40)} ${m(28)}"` : ''}/>`);
  }
  for (const lift of meta.lifts) {
    parts.push(`<path d="${pathData(lift.points)}" fill="none" stroke="#fff" stroke-opacity="0.8" stroke-width="${m(16)}"/>`);
    parts.push(`<path d="${pathData(lift.points)}" fill="none" stroke="#202124" stroke-width="${m(7)}" stroke-dasharray="${m(30)} ${m(14)}"/>`);
    for (const [x, y] of [lift.points[0], lift.points[lift.points.length - 1]]) {
      parts.push(`<circle cx="${x}" cy="${y}" r="${m(14)}" fill="#202124" stroke="#fff" stroke-width="${m(5)}"/>`);
    }
  }
  if (labels) {
    // One label per name on its longest way; longer runs claim space first and overlapping labels are dropped.
    const longest = new Map();
    meta.runs.forEach((run, i) => {
      const label = osmNames ? runLabel(run, language, matches[i]) : matches[i]?.name;
      if (!label || run.area) return;
      const length = polylineLength(run.points);
      if (!longest.has(label) || longest.get(label).length < length) longest.set(label, { run, length, match: matches[i] });
    });
    // Text height scales with the resort so small ski areas do not drown in labels.
    const extent = Math.max(meta.width, meta.height) * meta.metersPerPixel;
    const font = m(Math.min(65, Math.max(30, extent / 55)));
    const placed = [];
    for (const [label, { run, match }] of [...longest].sort((a, b) => b[1].length - a[1].length)) {
      const [x, y] = midpoint(run.points);
      const width = [...label].reduce((sum, c) => sum + (c.charCodeAt(0) > 0x2e80 ? 1 : 0.62), 0) * font;
      const angle = labelAngle * Math.PI / 180;
      // Bounding box of the label rectangle after rotation about the run's midpoint.
      const corners = [[-width / 2, -font * 1.6], [width / 2, -font * 1.6], [width / 2, -font * 0.4], [-width / 2, -font * 0.4]]
        .map(([dx, dy]) => [x + dx * Math.cos(angle) - dy * Math.sin(angle), y + dx * Math.sin(angle) + dy * Math.cos(angle)]);
      const box = [Math.min(...corners.map(c => c[0])), Math.min(...corners.map(c => c[1])), Math.max(...corners.map(c => c[0])), Math.max(...corners.map(c => c[1]))];
      if (placed.some(b => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
      placed.push(box);
      const escaped = label.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
      parts.push(`<text x="${x.toFixed(1)}" y="${(y - font * 0.6).toFixed(1)}"${labelAngle ? ` transform="rotate(${labelAngle.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)})"` : ''} font-size="${font.toFixed(2)}" font-weight="700" text-anchor="middle" fill="${match && !match.open ? '#4b535e' : '#111'}" stroke="#fff" stroke-width="${(font * 0.24).toFixed(2)}" stroke-linejoin="round" paint-order="stroke" font-family="Pretendard Variable, Pretendard, Apple SD Gothic Neo, Noto Sans KR, sans-serif">${escaped}</text>`);
    }
  }
  parts.push('</svg>');
  return parts.join('');
}

// --- relief -----------------------------------------------------------------------------------------------

// Shaded relief with a light elevation tint, lit from the north-west like printed trail maps.
function reliefCanvas(data, scale, dark) {
  const { meta } = data;
  const width = Math.round(meta.width * scale);
  const height = Math.round(meta.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  const image = context.createImageData(width, height);
  const [low, high] = meta.elevation;
  const span = Math.max(1, high - low);
  const cell = meta.metersPerPixel / scale;
  const light = [-0.5, -0.5, 0.707];
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const x = (px + 0.5) / scale, y = (py + 0.5) / scale;
      const step = 1 / scale;
      const dzdx = (heightAt(data, x + step, y) - heightAt(data, x - step, y)) / (2 * cell);
      const dzdy = (heightAt(data, x, y + step) - heightAt(data, x, y - step)) / (2 * cell);
      const nx = -dzdx * EXAGGERATION, ny = -dzdy * EXAGGERATION, nz = 1;
      const norm = Math.hypot(nx, ny, nz);
      const shade = Math.max(0, (nx * light[0] + ny * light[1] + nz * light[2]) / norm);
      const t = (heightAt(data, x, y) - low) / span;
      // Low ground reads as pale grey-green, high ground as snow.
      const base = dark ? [120 + 60 * t, 128 + 55 * t, 135 + 50 * t] : [212 + 40 * t, 220 + 33 * t, 214 + 39 * t];
      const k = 0.55 + 0.6 * shade;
      const i = (py * width + px) * 4;
      image.data[i] = Math.min(255, base[0] * k);
      image.data[i + 1] = Math.min(255, base[1] * k);
      image.data[i + 2] = Math.min(255, base[2] * k);
      image.data[i + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

async function svgImage(svg) {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// --- view -------------------------------------------------------------------------------------------------

// Probed once; the probe releases its context at once, since browsers cap live WebGL contexts.
let webglSupport = null;
function webglAvailable() {
  if (webglSupport === null) {
    try {
      const context = document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl');
      webglSupport = Boolean(context);
      context?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch (_) {
      webglSupport = false;
    }
  }
  return webglSupport;
}

function nearestRun(meta, x, y, maxDistance) {
  let best = -1, bestDistance = maxDistance;
  meta.runs.forEach((run, index) => {
    const points = run.points;
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1], [bx, by] = points[i];
      const dx = bx - ax, dy = by - ay;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
      const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
      if (d < bestDistance) { bestDistance = d; best = index; }
    }
  });
  return best;
}

// Mounts the viewer in `container`, which it owns: destroy() empties it. Options: id, status (this resort's
// slope-status entry), aliases, language, dark, text (localized strings), base (URL prefix for maps/) and signal
// (an AbortSignal that tears the viewer down, even while it is still loading).
// Returns { update(status), setDark(dark), destroy() }, or null when aborted before it finished.
export async function mountSlopeMap(container, options) {
  const { id, aliases = {}, language = 'ko', text = {}, base = '', signal } = options;
  // Some resorts carry unreliable OSM run names; aliases.json can switch them off.
  const osmNames = aliases._labels !== false;
  let status = options.status;
  let dark = Boolean(options.dark);
  let destroyed = false;
  let view = null;
  let ticket = 0;
  // Bumped whenever status or theme changes, so a view that was built from older state refreshes once mounted.
  let version = 0;
  const teardown = () => {
    if (destroyed) return;
    destroyed = true;
    ticket++;
    view?.destroy();
    view = null;
    container.replaceChildren();
  };
  if (signal?.aborted) return null;
  signal?.addEventListener('abort', teardown, { once: true });

  const data = await loadMap(id, base);
  if (destroyed) return null;
  const { meta } = data;

  const stage = document.createElement('div');
  stage.className = 'slope-map-stage';
  const toolbar = document.createElement('div');
  toolbar.className = 'slope-map-toolbar';
  const tooltip = document.createElement('div');
  tooltip.className = 'slope-map-tooltip';
  tooltip.hidden = true;
  const legend = document.createElement('div');
  legend.className = 'slope-map-legend';
  const credit = document.createElement('div');
  credit.className = 'slope-map-credit';
  credit.textContent = meta.attribution;
  container.replaceChildren(stage, toolbar, tooltip, legend, credit);

  const can3d = webglAvailable();
  let mode = can3d ? '3d' : '2d';
  let matches = matchRuns(meta, status, aliases);

  function renderLegend() {
    const items = [['easy', text.easy || '초급'], ['intermediate', text.intermediate || '중급'], ['advanced', text.advanced || '상급'], ['expert', text.expert || '최상급']];
    legend.replaceChildren(...items.map(([key, label]) => {
      const item = document.createElement('span');
      const swatch = document.createElement('i');
      swatch.style.background = DIFFICULTY_COLORS[key];
      item.append(swatch, label);
      return item;
    }));
    if (matches.some(Boolean)) {
      const closed = document.createElement('span');
      const swatch = document.createElement('i');
      swatch.className = 'is-closed';
      closed.append(swatch, text.closed || '미운영');
      legend.append(closed);
    }
  }

  function showTooltip(index, clientX, clientY) {
    if (index < 0) { tooltip.hidden = true; return; }
    const run = meta.runs[index];
    const match = matches[index];
    const label = (match?.merged ? match.name : osmNames ? runLabel(run, language, match) : match?.name) || text.unnamed || '이름 없는 코스';
    const state = match ? (match.open ? text.open || '운영 중' : text.closed || '미운영') : '';
    tooltip.textContent = state ? `${label} · ${state}` : label;
    const box = container.getBoundingClientRect();
    tooltip.style.left = `${Math.min(Math.max(clientX - box.left, 60), box.width - 60)}px`;
    tooltip.style.top = `${Math.max(clientY - box.top - 36, 4)}px`;
    tooltip.hidden = false;
  }

  // The 3D texture spans the mesh, whose vertices sit at pixel centres (0.5 .. width - 0.5). Relief is computed
  // at twice the grid and smoothed up; the SVG is rasterized at the full texture size.
  async function texture(maxSide, labelAngle) {
    const scale = maxSide / Math.max(meta.width, meta.height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round((meta.width - 1) * scale);
    canvas.height = Math.round((meta.height - 1) * scale);
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    const [x, y, w, h] = [-0.5 * scale, -0.5 * scale, meta.width * scale, meta.height * scale];
    context.drawImage(reliefCanvas(data, 2, dark), x, y, w, h);
    const overlay = await svgImage(buildSvg(meta, matches, { language, size: [Math.round(w), Math.round(h)], labelAngle, osmNames }));
    context.drawImage(overlay, x, y, w, h);
    return canvas;
  }

  function show2d() {
    const relief = reliefCanvas(data, 2, dark);
    relief.className = 'slope-map-relief';
    const wrapper = document.createElement('div');
    wrapper.className = 'slope-map-2d';
    wrapper.innerHTML = buildSvg(meta, matches, { language, osmNames });
    wrapper.prepend(relief);
    const svg = wrapper.querySelector('svg');
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    wrapper.addEventListener('click', event => {
      const box = svg.getBoundingClientRect();
      const x = (event.clientX - box.left) / box.width * meta.width;
      const y = (event.clientY - box.top) / box.height * meta.height;
      showTooltip(nearestRun(meta, x, y, 45 / meta.metersPerPixel), event.clientX, event.clientY);
    });
    stage.replaceChildren(wrapper);
    // The stage takes the resort's shape (within its usual height), so wide resorts leave no empty band on phones.
    stage.style.height = 'auto';
    stage.style.aspectRatio = `${meta.width} / ${meta.height}`;
    stage.style.maxHeight = 'min(70vh, 640px)';
    // Fit the whole resort in the stage without stretching the relief.
    const fit = () => {
      const scale = Math.min(stage.clientWidth / meta.width, stage.clientHeight / meta.height);
      wrapper.style.width = `${Math.floor(meta.width * scale)}px`;
      wrapper.style.height = `${Math.floor(meta.height * scale)}px`;
    };
    const observer = new ResizeObserver(fit);
    observer.observe(stage);
    fit();
    let disposed = false;
    return {
      async refresh() {
        // A fresh 2D view replaces this one; the caller keeps the returned view.
        if (disposed) return null;
        this.destroy();
        return show2d();
      },
      destroy() {
        disposed = true;
        observer.disconnect();
        stage.style.height = stage.style.aspectRatio = stage.style.maxHeight = '';
      },
    };
  }

  // Everything slow (module import, relief and SVG rasterizing) happens before any GPU object exists, so a view
  // abandoned mid-load leaves nothing to clean up. From the renderer on, setup is synchronous.
  async function show3d(isCurrent) {
    const [THREE, { OrbitControls }] = await Promise.all([import(THREE_URL), import(ORBIT_URL)]);
    if (!isCurrent()) return null;

    // The default camera stands below the lowest run looking uphill; texture labels face that camera.
    let lowest = null, highest = null;
    for (const run of meta.runs) {
      for (const [x, y] of run.points) {
        const h = heightAt(data, x, y);
        if (!lowest || h < lowest.h) lowest = { x, y, h };
        if (!highest || h > highest.h) highest = { x, y, h };
      }
    }
    const uphill = [highest.x - lowest.x, highest.y - lowest.y];
    const labelAngle = Math.hypot(...uphill) > 1 ? Math.atan2(uphill[0], -uphill[1]) * 180 / Math.PI : 0;
    const textureSide = TEXTURE_MAX();
    const firstTexture = await texture(textureSide, labelAngle);
    if (!isCurrent()) return null;

    let renderer = null;
    try {
      const mpp = meta.metersPerPixel;
      const width = (meta.width - 1) * mpp;
      const depth = (meta.height - 1) * mpp;
      const [low, high] = meta.elevation;
      renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.outputColorSpace = THREE.SRGBColorSpace;

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(dark ? '#1b2230' : '#cfe3f3');
      scene.fog = new THREE.Fog(scene.background, Math.max(width, depth) * 1.6, Math.max(width, depth) * 4);

      // Row 0 of the heightmap is the northern edge; rotating the plane puts it at -z.
      const geometry = new THREE.PlaneGeometry(width, depth, meta.width - 1, meta.height - 1);
      geometry.rotateX(-Math.PI / 2);
      const position = geometry.attributes.position;
      for (let i = 0; i < position.count; i++) position.setY(i, (data.heights[i] - low) * EXAGGERATION);
      geometry.computeVertexNormals();

      const makeTexture = canvas => {
        const map = new THREE.CanvasTexture(canvas);
        map.colorSpace = THREE.SRGBColorSpace;
        map.anisotropy = renderer.capabilities.getMaxAnisotropy();
        return map;
      };
      const material = new THREE.MeshLambertMaterial({ map: makeTexture(firstTexture) });
      const terrainMesh = new THREE.Mesh(geometry, material);
      scene.add(terrainMesh);
      scene.add(new THREE.HemisphereLight('#ffffff', '#7d8a96', 1.6));
      const sun = new THREE.DirectionalLight('#ffffff', 1.3);
      sun.position.set(-width, Math.max(width, depth), -depth);
      scene.add(sun);

      // Lifts hang above the snow as straight cables between their stations.
      const toWorld = (x, y, lift = 0) => new THREE.Vector3(
        (x - meta.width / 2) * mpp,
        (heightAt(data, x, y) - low) * EXAGGERATION + lift,
        (y - meta.height / 2) * mpp,
      );
      const cableMaterial = new THREE.LineBasicMaterial({ color: dark ? '#f1f3f4' : '#202124' });
      const lifts = new THREE.Group();
      for (const lift of meta.lifts) {
        const points = lift.points.map(([x, y]) => toWorld(x, y, LIFT_CLEARANCE));
        lifts.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), cableMaterial));
      }
      scene.add(lifts);

      // Start below the lowest run, looking uphill across the resort.
      const target = new THREE.Vector3(0, (high - low) * EXAGGERATION * 0.45, 0);
      const downhill = new THREE.Vector3(lowest.x - highest.x, 0, lowest.y - highest.y);
      if (downhill.lengthSq() < 1e-6) downhill.set(0, 0, 1);
      downhill.normalize();
      const reach = Math.max(width, depth);
      const camera = new THREE.PerspectiveCamera(42, 1, 10, reach * 10);
      camera.position.copy(target).addScaledVector(downhill, reach * 0.8).add(new THREE.Vector3(0, reach * 0.5, 0));

      const controls = new OrbitControls(camera, renderer.domElement);
      controls.target.copy(target);
      controls.enableDamping = true;
      controls.maxPolarAngle = Math.PI * 0.47;
      controls.minDistance = reach * 0.12;
      controls.maxDistance = reach * 2.6;
      controls.update();

      // One frame is scheduled at a time. update() announces camera moves through 'change', which asks for the
      // next frame while damping continues, so the loop stops by itself once the camera settles.
      let frame = 0;
      let visible = true;
      let disposed = false;
      const requestRender = () => { if (!frame && !disposed) frame = requestAnimationFrame(render); };
      function render() {
        frame = 0;
        if (!visible || disposed) return;
        controls.update();
        renderer.render(scene, camera);
      }
      controls.addEventListener('change', requestRender);

      stage.replaceChildren(renderer.domElement);
      const resize = () => {
        const { clientWidth, clientHeight } = stage;
        if (!clientWidth || !clientHeight) return;
        renderer.setSize(clientWidth, clientHeight, false);
        camera.aspect = clientWidth / clientHeight;
        camera.updateProjectionMatrix();
        requestRender();
      };
      const resizeObserver = new ResizeObserver(resize);
      resizeObserver.observe(stage);
      const visibility = new IntersectionObserver(entries => {
        visible = entries.some(entry => entry.isIntersecting);
        if (visible) requestRender();
      });
      visibility.observe(stage);
      resize();

      // A tap (not a drag) names the run under the finger.
      const raycaster = new THREE.Raycaster();
      let down = null;
      renderer.domElement.addEventListener('pointerdown', event => { down = [event.clientX, event.clientY]; });
      renderer.domElement.addEventListener('pointerup', event => {
        if (!down || Math.hypot(event.clientX - down[0], event.clientY - down[1]) > 6) { down = null; return; }
        down = null;
        const box = renderer.domElement.getBoundingClientRect();
        raycaster.setFromCamera(new THREE.Vector2((event.clientX - box.left) / box.width * 2 - 1, -(event.clientY - box.top) / box.height * 2 + 1), camera);
        const hit = raycaster.intersectObject(terrainMesh)[0];
        if (!hit) { tooltip.hidden = true; return; }
        showTooltip(nearestRun(meta, hit.point.x / mpp + meta.width / 2, hit.point.z / mpp + meta.height / 2, 40 / mpp), event.clientX, event.clientY);
      });
      controls.addEventListener('start', () => { tooltip.hidden = true; });

      let refreshes = 0;
      return {
        async refresh() {
          // Overlapping refreshes (a quick theme toggle) keep only the newest texture.
          const mine = ++refreshes;
          const canvas = await texture(textureSide, labelAngle);
          if (disposed || mine !== refreshes) return null;
          material.map.dispose();
          material.map = makeTexture(canvas);
          material.needsUpdate = true;
          scene.background.set(dark ? '#1b2230' : '#cfe3f3');
          scene.fog.color.copy(scene.background);
          cableMaterial.color.set(dark ? '#f1f3f4' : '#202124');
          requestRender();
          return null;
        },
        destroy() {
          if (disposed) return;
          disposed = true;
          cancelAnimationFrame(frame);
          resizeObserver.disconnect();
          visibility.disconnect();
          controls.dispose();
          geometry.dispose();
          material.map.dispose();
          material.dispose();
          lifts.children.forEach(line => line.geometry.dispose());
          cableMaterial.dispose();
          renderer.dispose();
          renderer.forceContextLoss();
          renderer.domElement.remove();
        },
      };
    } catch (error) {
      renderer?.dispose();
      renderer?.forceContextLoss();
      throw error;
    }
  }

  function syncButtons() {
    for (const button of toolbar.querySelectorAll('button[data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }

  // Each switch takes a ticket; a view that finishes loading after a newer switch (or teardown) is discarded.
  async function setMode(next) {
    const mine = ++ticket;
    const isCurrent = () => !destroyed && mine === ticket;
    const builtFrom = version;
    mode = next;
    syncButtons();
    view?.destroy();
    view = null;
    let created = null;
    try {
      created = next === '3d' ? await show3d(isCurrent) : show2d();
    } catch (error) {
      console.warn('3D slope map failed, showing 2D:', error);
      if (next === '3d' && isCurrent()) return setMode('2d');
      return undefined;
    }
    if (!created) return undefined;
    if (!isCurrent()) { created.destroy(); return undefined; }
    view = created;
    if (version !== builtFrom) await refreshView();
    return undefined;
  }

  async function refreshView() {
    const current = view;
    const replaced = await current?.refresh();
    if (!replaced) return;
    if (view === current && !destroyed) view = replaced;
    else replaced.destroy();
  }

  for (const [key, label] of [['3d', '3D'], ['2d', '2D']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.mode = key;
    button.textContent = label;
    button.disabled = key === '3d' && !can3d;
    button.addEventListener('click', () => { if (mode !== key) setMode(key); });
    toolbar.append(button);
  }
  if (container.requestFullscreen) {
    const full = document.createElement('button');
    full.type = 'button';
    full.className = 'slope-map-fullscreen';
    full.title = text.fullscreen || '전체 화면';
    full.setAttribute('aria-label', full.title);
    full.innerHTML = '<i class="bi bi-arrows-fullscreen"></i>';
    full.addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else container.requestFullscreen().catch(() => {});
    });
    toolbar.append(full);
  }

  renderLegend();
  await setMode(mode);
  if (destroyed) return null;

  return {
    async update(next) {
      if (destroyed) return;
      status = next;
      const updated = matchRuns(meta, status, aliases);
      if (updated.every((match, i) => match?.open === matches[i]?.open && match?.name === matches[i]?.name)) return;
      matches = updated;
      version++;
      renderLegend();
      await refreshView();
    },
    async setDark(next) {
      if (destroyed || dark === Boolean(next)) return;
      dark = Boolean(next);
      version++;
      await refreshView();
    },
    destroy: teardown,
  };
}
