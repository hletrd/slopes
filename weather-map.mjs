// Weather map: KMA grids drawn as colour fields under coastlines, borders and resort markers. The timeline starts with
// the latest 고해상도 격자 실황 (1 km, obs.json), goes on with the 5 km 초단기예보 (nowcast.json) for the next hours
// and ends with the 5 km short-range forecast (index.json), all from fetch_weather_map.py. weather-map.html mounts it
// full screen, where pins can be added; the home page mounts a compact copy that shows the pins and opens the page.

const MISSING = 255;
// x0, y0, x1, y1 in forecast grid cells (columns east, rows north, from 0).
export const VIEWS = { south: [14, 24, 148, 156] };

// Colour stops by value; null is plain land (no rain or snow). The legend spaces stops evenly. For 실황 the snow tab
// shows snow depth, which the forecast does not have.
const SNOW_DEPTH = [[0, null], [1, '#e4f0ff'], [5, '#b4d2fa'], [10, '#7eaaf2'], [20, '#5a74e0'], [30, '#7a50cc'],
  [50, '#b83cb4'], [100, '#e05a9a']];
export const LAYERS = {
  tmp: { field: 'tmp', digits: 1, stops: [[-25, '#6b2f8f'], [-15, '#3b4fbf'], [-8, '#3384d4'], [-3, '#56b4e0'], [0, '#9adcec'],
    [3, '#6ccaa0'], [8, '#7cc65a'], [13, '#c4d24a'], [18, '#ecc843'], [23, '#f19a3a'], [28, '#e2583a'], [33, '#b8253c']] },
  pcp: { field: 'pcp', digits: 1, stops: [[0, null], [0.1, '#a9dcf7'], [0.5, '#6cb8ec'], [1, '#3f8fe0'], [3, '#2f62c8'],
    [5, '#2aa85a'], [10, '#e8d23a'], [20, '#f08a2a'], [30, '#d8302a'], [50, '#8f2a9a']] },
  sno: { field: 'sno', obsField: 'snd', obsStops: SNOW_DEPTH, digits: 1, stops: [[0, null], [0.1, '#e4f0ff'],
    [0.5, '#b4d2fa'], [1, '#7eaaf2'], [2, '#5a74e0'], [3, '#7a50cc'], [5, '#b83cb4']] },
  reh: { field: 'reh', digits: 0, stops: [[0, '#9a5a24'], [20, '#c4823a'], [40, '#d8bc5a'], [60, '#8cc47a'], [75, '#48a8a8'],
    [90, '#3a78c8'], [100, '#2c48a8']] },
  wind: { field: 'wsd', digits: 1, arrows: true, stops: [[0, '#2c3f78'], [2, '#2f6aae'], [4, '#34a0b6'], [6, '#48bc7c'],
    [9, '#c4cc3e'], [12, '#efa030'], [16, '#df4f30'], [22, '#a8285a'], [30, '#6c1f6c']] },
};
const THEMES = {
  dark: { sea: '#101826', ground: '#1d2635', land: [72, 80, 92], coast: 'rgba(235,241,250,0.75)', province: 'rgba(235,241,250,0.28)',
    border: 'rgba(235,241,250,0.6)', text: '#f1f5f9', halo: 'rgba(8,12,20,0.85)', dot: '#ffffff' },
  light: { sea: '#dbe6f1', ground: '#eef1f5', land: [196, 202, 210], coast: 'rgba(30,41,59,0.75)', province: 'rgba(30,41,59,0.3)',
    border: 'rgba(30,41,59,0.6)', text: '#0f172a', halo: 'rgba(255,255,255,0.9)', dot: '#0f172a' },
};

export function decodeValue(code, segments) {
  if (code === MISSING) return null;
  let [start, base, step] = segments[0];
  for (const segment of segments) if (code >= segment[0]) [start, base, step] = segment;
  return base + (code - start) * step;
}

// Forecast frames arrive as one zlib stream: frame 0, then each frame's difference from the one before (mod 256).
export function undoDeltas(bytes, cells) {
  for (let i = cells; i < bytes.length; i++) bytes[i] = (bytes[i] + bytes[i - cells]) & 0xff;
  return bytes;
}

async function inflate(buffer) {
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// KMA's Lambert conformal conic grid, from latitude and longitude to forecast grid cells.
export function projector(grid) {
  const rad = Math.PI / 180;
  const re = 6371.00877 / grid.km;
  const slat1 = grid.slat1 * rad, slat2 = grid.slat2 * rad, olon = grid.olon * rad, olat = grid.olat * rad;
  const sn = Math.log(Math.cos(slat1) / Math.cos(slat2)) / Math.log(Math.tan(Math.PI / 4 + slat2 / 2) / Math.tan(Math.PI / 4 + slat1 / 2));
  const sf = Math.tan(Math.PI / 4 + slat1 / 2) ** sn * Math.cos(slat1) / sn;
  const ro = re * sf / Math.tan(Math.PI / 4 + olat / 2) ** sn;
  return (lat, lon) => {
    const ra = re * sf / Math.tan(Math.PI / 4 + lat * rad / 2) ** sn;
    let theta = lon * rad - olon;
    if (theta > Math.PI) theta -= 2 * Math.PI;
    if (theta < -Math.PI) theta += 2 * Math.PI;
    theta *= sn;
    return [ra * Math.sin(theta) + grid.xo, ro - ra * Math.cos(theta) + grid.yo];
  };
}

const hex = color => [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));

export function colorAt(stops, value, land) {
  if (value === null || Number.isNaN(value)) return null;
  if (value <= stops[0][0]) return stops[0][1] ? hex(stops[0][1]) : land;
  for (let i = 1; i < stops.length; i++) {
    const [v1, c1] = stops[i];
    if (value > v1 && i < stops.length - 1) continue;
    if (value > v1) return hex(c1);
    const [v0, c0] = stops[i - 1];
    // Below the first coloured stop the value counts as none.
    if (!c0) return value < v1 ? land : hex(c1);
    const f = (value - v0) / (v1 - v0), a = hex(c0), b = hex(c1);
    return a.map((x, k) => Math.round(x + (b[k] - x) * f));
  }
  return hex(stops.at(-1)[1]);
}

// Colour for every code of a variable, so drawing a frame is a table lookup.
function lookupTable(stops, segments, land) {
  const table = new Uint8ClampedArray(256 * 4);
  for (let code = 0; code < 255; code++) table.set([...colorAt(stops, decodeValue(code, segments), land), 255], code * 4);
  return table;
}

// The code at a point between cell centres (in the frame's own cells), weighting the four nearest cells and leaving
// out cells without data. Past the last land cell it gives null about half a cell out, roughly where the coast runs.
export function sampleCode(frame, nx, ny, gx, gy) {
  const i0 = Math.floor(gx), j0 = Math.floor(gy), fx = gx - i0, fy = gy - j0;
  let sum = 0, weight = 0;
  for (let dj = 0; dj < 2; dj++) {
    const j = j0 + dj;
    if (j < 0 || j >= ny) continue;
    for (let di = 0; di < 2; di++) {
      const i = i0 + di;
      if (i < 0 || i >= nx) continue;
      const code = frame[j * nx + i];
      if (code === MISSING) continue;
      const w = (di ? fx : 1 - fx) * (dj ? fy : 1 - fy);
      sum += code * w;
      weight += w;
    }
  }
  return weight >= 0.3 ? sum / weight : null;
}

function nearestCode(frame, nx, ny, gx, gy) {
  const i = Math.round(gx), j = Math.round(gy);
  return i < 0 || j < 0 || i >= nx || j >= ny ? MISSING : frame[j * nx + i];
}

const frameTimes = data => {
  const start = Date.parse(data.start), step = data.step_hours * 3600e3;
  return Array.from({ length: data.frames }, (_, index) => start + index * step);
};

/**
 * Timeline: the observation, then the nowcast's hours after it, then the short-range forecast's hours after those.
 * Without an observation the hour already under way stays, so the map opens on the present. A nowcast older than the
 * forecast run is left out. Nowcast frames carry `fallback`, the forecast frame for the same hour, for fields the
 * nowcast lacks.
 */
export function buildTimeline({ forecast = null, nowcast = null, obs = null }, now = Date.now()) {
  const frames = [];
  const obsTime = obs ? Date.parse(obs.time) : null;
  if (obs) frames.push({ source: 'obs', index: 0, time: obsTime });
  let after = obs ? obsTime : now - 3600e3;
  const forecastTimes = forecast ? frameTimes(forecast) : [];
  if (nowcast && !(forecast && Date.parse(nowcast.run) < Date.parse(forecast.run))) {
    frameTimes(nowcast).forEach((time, index) => {
      if (time <= after) return;
      const fallback = forecastTimes.indexOf(time);
      frames.push({ source: 'nowcast', index, time, ...(fallback >= 0 && { fallback }) });
    });
    if (frames.at(-1)?.source === 'nowcast') after = frames.at(-1).time;
  }
  forecastTimes.forEach((time, index) => { if (time > after) frames.push({ source: 'forecast', index, time }); });
  return frames;
}

/** The grids a frame is drawn from: its own, or for a nowcast hour without these fields the forecast's. */
export function frameSource(frame, names, sources) {
  const has = data => !!data && names.every(name => data.vars[name]);
  if (frame.source === 'nowcast' && !has(sources.nowcast) && frame.fallback !== undefined && has(sources.forecast)) {
    return { key: 'forecast', index: frame.fallback };
  }
  return { key: frame.source, index: frame.index };
}

// Pins: points the user marked, as forecast grid cells, kept in localStorage and shared by every map on the site.
export const PIN_LIMIT = 10;
const PIN_KEY = 'weatherMapPins';

export function readPins(storage) {
  try {
    const pins = JSON.parse(storage?.getItem(PIN_KEY) || '[]');
    return Array.isArray(pins) ? pins.filter(pin => Number.isFinite(pin?.x) && Number.isFinite(pin?.y)).slice(-PIN_LIMIT) : [];
  } catch {
    return [];
  }
}

/** Pins with one more; past the limit the oldest goes. */
export function addPin(pins, x, y) {
  return [...pins, { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 }].slice(-PIN_LIMIT);
}

function writePins(storage, pins) {
  try { storage?.setItem(PIN_KEY, JSON.stringify(pins)); } catch { /* Private mode: pins last for this page only. */ }
}

function formatTime(time, lang) {
  return new Intl.DateTimeFormat(lang === 'ko' ? 'ko-KR' : 'en-GB', {
    timeZone: 'Asia/Seoul', month: lang === 'ko' ? 'long' : 'short', day: 'numeric', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(time));
}

const element = (tag, className, properties = {}) => Object.assign(document.createElement(tag), { className }, properties);

async function getJson(url) {
  const response = await fetch(`${url}?v=${Date.now()}`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

/**
 * Mounts the map into root. options: t and lang (i18n), resorts (links.json), resortName(resort), layer (initial key),
 * onLayer(key), compact (no panning; a click calls onOpen(layer)), dataUrl and baseUrl (defaults next to the page).
 */
export function mountWeatherMap(root, options) {
  const { t, lang = 'ko', compact = false, onOpen, resortName = resort => resort.name } = options;
  const dataUrl = options.dataUrl ?? 'weather-map-data/';
  const storage = (() => { try { return window.localStorage; } catch { return null; } })();
  const state = { layer: LAYERS[options.layer] ? options.layer : 'tmp', frame: 0, sources: {}, timeline: [],
    fields: new Map(), base: null, view: null, fit: 1, size: [0, 0], playing: null, grid: null,
    pins: readPins(storage), pinMode: false, openPin: null };

  root.classList.add('weather-map', compact ? 'weather-map-compact' : 'weather-map-full');
  const tabs = element('div', 'weather-map-tabs', { role: 'tablist' });
  for (const key of Object.keys(LAYERS)) {
    const button = element('button', 'weather-map-tab', { type: 'button', textContent: t(`weatherMap.layers.${key}`) });
    button.dataset.layer = key;
    button.setAttribute('role', 'tab');
    button.addEventListener('click', event => { event.stopPropagation(); setLayer(key); });
    tabs.append(button);
  }
  const stage = element('div', 'weather-map-stage');
  const canvas = element('canvas', 'weather-map-canvas', { role: 'img' });
  const tip = element('div', 'weather-map-tip', { hidden: true });
  const status = element('div', 'weather-map-status', { textContent: t('weatherMap.loading') });
  stage.append(canvas, tip, status);
  // Pins: a button to place one (long-press and right-click work too) and a panel for the one chosen.
  const pinButton = element('button', 'weather-map-pin-add', { type: 'button', hidden: compact, title: t('weatherMap.pins.hint') });
  const panel = element('div', 'weather-map-pin-panel', { hidden: true });
  if (!compact) stage.append(pinButton, panel);
  const controls = element('div', 'weather-map-controls');
  const play = element('button', 'weather-map-play', { type: 'button' });
  const slider = element('input', 'weather-map-slider', { type: 'range', min: 0, max: 0, value: 0, step: 1 });
  slider.setAttribute('aria-label', t('weatherMap.time'));
  const time = element('div', 'weather-map-time');
  controls.append(play, slider, time);
  const legend = element('div', 'weather-map-legend');
  const source = element('div', 'weather-map-source');
  root.append(tabs, stage, controls, legend, source);

  const context = canvas.getContext('2d');
  const light = () => document.body.classList.contains('light-mode');
  const theme = () => THEMES[light() ? 'light' : 'dark'];
  let project = null;
  let markers = [];
  let field = null;   // what the canvas shows: the frame's codes, its geometry and an image of it at grid size

  // --- data ---------------------------------------------------------------------------------------------------
  function loadBytes(sourceKey, name) {
    const data = state.sources[sourceKey];
    const spec = data.vars[name];
    const key = `${sourceKey}:${spec.file}`;
    if (!state.fields.has(key)) {
      const promise = (async () => {
        const response = await fetch(dataUrl + spec.file);
        if (!response.ok) throw new Error(`${spec.file}: HTTP ${response.status}`);
        const bytes = await inflate(await response.arrayBuffer());
        const cells = data.geometry.nx * data.geometry.ny;
        if (bytes.length < cells * (data.frames || 1)) throw new Error(`${spec.file}: short`);
        return sourceKey === 'obs' ? bytes : undoDeltas(bytes, cells);
      })();
      promise.catch(() => state.fields.delete(key));
      state.fields.set(key, promise);
    }
    return state.fields.get(key);
  }

  async function refresh(first) {
    const [forecast, nowcast, obs] = await Promise.all(['index.json', 'nowcast.json', 'obs.json']
      .map(file => getJson(dataUrl + file).catch(() => null)));
    if (!forecast && !nowcast && !obs) {
      if (first) { status.textContent = t('weatherMap.loadFailed'); status.hidden = false; }
      return;
    }
    const before = state.timeline[state.frame];
    const sameData = !first && forecast?.run === state.sources.forecast?.run && obs?.time === state.sources.obs?.time
      && forecast?.frames === state.sources.forecast?.frames && nowcast?.run === state.sources.nowcast?.run;
    if (sameData) return;
    const gridded = forecast || nowcast;
    state.grid = gridded ? gridded.grid : { km: 5, slat1: 30, slat2: 60, olon: 126, olat: 38, xo: 42, yo: 135 };
    state.sources = {};
    for (const [key, data] of [['forecast', forecast], ['nowcast', nowcast]]) {
      if (data) state.sources[key] = { ...data, geometry: { nx: data.grid.nx, ny: data.grid.ny, x0: 0, y0: 0, step: 1 } };
    }
    if (obs) state.sources.obs = { ...obs, geometry: obs.grid };
    state.fields.clear();
    panelKey = null;
    state.timeline = buildTimeline({ forecast, nowcast, obs });
    project = projector(state.grid);
    markers = (options.resorts || []).filter(resort => !resort.closed && resort.coordinates?.length).map(resort => {
      const { latitude, longitude } = resort.coordinates[0];
      return { label: resortName(resort), at: project(latitude, longitude) };
    });
    // A refresh keeps the time on screen; the first load opens on the present.
    const keep = before && !first ? state.timeline.findIndex(frame => frame.time >= before.time) : 0;
    state.frame = Math.max(0, keep);
    slider.max = Math.max(0, state.timeline.length - 1);
    slider.value = state.frame;
    await render();
    status.hidden = true;
  }

  // --- drawing ------------------------------------------------------------------------------------------------
  // Which grids show a timeline frame for a layer: source key, frame index within it, variable name and colours.
  function resolve(frame, layerKey = state.layer) {
    const layer = LAYERS[layerKey];
    const { key, index } = frameSource(frame, layer.arrows ? [layer.field, 'vec'] : [layer.field], state.sources);
    const obs = key === 'obs';
    const name = (obs && layer.obsField) || layer.field;
    const data = state.sources[key];
    return { frame, key, index, data, layer, name, spec: data?.vars[name],
      stops: (obs && layer.obsStops) || layer.stops, depth: obs && !!layer.obsField };
  }
  const current = () => resolve(state.timeline[state.frame]);

  function fieldKey() {
    const { key, index, spec } = current();
    return `${key}:${spec?.file}:${index}:${state.layer}:${light()}`;
  }

  async function prepareField() {
    const { key: sourceKey, index, data, layer, name, spec, stops } = current();
    const key = fieldKey();
    if (field?.key === key) return field;
    if (!spec) return null;
    const names = layer.arrows ? [name, 'vec'] : [name];
    const geometry = data.geometry;
    const cells = geometry.nx * geometry.ny;
    const frames = (await Promise.all(names.map(each => loadBytes(sourceKey, each))))
      .map(bytes => bytes.subarray(index * cells, (index + 1) * cells));
    // Another tab or time may have been chosen while the files loaded; panning must not bring this one back.
    if (fieldKey() !== key) return null;
    // Coarse grids are drawn at three pixels a cell so the blend between cell centres is smooth.
    const scale = geometry.step >= 1 ? (compact ? 2 : 3) : 1;
    const width = geometry.nx * scale, height = geometry.ny * scale;
    const image = new ImageData(width, height);
    const table = lookupTable(stops, spec.segments, theme().land);
    const values = frames[0];
    for (let py = 0; py < height; py++) {
      const gy = geometry.ny - 0.5 - (py + 0.5) / scale;
      for (let px = 0; px < width; px++) {
        const code = scale === 1 ? (values[(geometry.ny - 1 - py) * geometry.nx + px] === MISSING ? null : values[(geometry.ny - 1 - py) * geometry.nx + px])
          : sampleCode(values, geometry.nx, geometry.ny, (px + 0.5) / scale - 0.5, gy);
        if (code === null) continue;
        const offset = (py * width + px) * 4, entry = Math.round(code) * 4;
        image.data[offset] = table[entry];
        image.data[offset + 1] = table[entry + 1];
        image.data[offset + 2] = table[entry + 2];
        image.data[offset + 3] = 235;
      }
    }
    const offscreen = Object.assign(document.createElement('canvas'), { width, height });
    offscreen.getContext('2d').putImageData(image, 0, 0);
    field = { key, canvas: offscreen, frames, geometry, data, name, source: sourceKey };
    return field;
  }

  function fitView() {
    const [w, h] = state.size;
    const [x0, y0, x1, y1] = VIEWS.south;
    state.fit = Math.min(w / (x1 - x0), h / (y1 - y0));
    state.view = { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, scale: state.fit };
  }

  const toScreen = (gx, gy) => [state.size[0] / 2 + (gx - state.view.cx) * state.view.scale, state.size[1] / 2 - (gy - state.view.cy) * state.view.scale];
  const toGrid = (sx, sy) => [state.view.cx + (sx - state.size[0] / 2) / state.view.scale, state.view.cy - (sy - state.size[1] / 2) / state.view.scale];
  // From forecast grid cells to a frame's own cells.
  const toCells = (geometry, gx, gy) => [(gx - geometry.x0) / geometry.step, (gy - geometry.y0) / geometry.step];

  function resize() {
    const box = stage.getBoundingClientRect();
    const w = Math.max(1, Math.round(box.width)), h = Math.max(1, Math.round(box.height));
    if (w === state.size[0] && h === state.size[1]) return false;
    const ratio = Math.min(devicePixelRatio || 1, 3);
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    const old = state.view, oldFit = state.fit;
    state.size = [w, h];
    fitView();
    if (old) state.view = { ...old, scale: old.scale / oldFit * state.fit };
    return true;
  }

  function strokeLines(lines, style, width, dash = []) {
    context.beginPath();
    for (const line of lines) {
      for (let i = 0; i < line.length; i += 2) {
        const [x, y] = toScreen(line[i], line[i + 1]);
        if (i) context.lineTo(x, y); else context.moveTo(x, y);
      }
    }
    context.strokeStyle = style;
    context.lineWidth = width;
    context.setLineDash(dash);
    context.stroke();
    context.setLineDash([]);
  }

  function drawArrows(colors) {
    const { geometry, data, frames, name } = field;
    const spacing = compact ? 30 : 38;
    const [w, h] = state.size;
    context.strokeStyle = colors.dot;
    context.fillStyle = colors.dot;
    context.lineWidth = 1.3;
    context.globalAlpha = 0.8;
    for (let sy = spacing / 2; sy < h; sy += spacing) {
      for (let sx = spacing / 2; sx < w; sx += spacing) {
        const [cx, cy] = toCells(geometry, ...toGrid(sx, sy));
        const speed = decodeValue(nearestCode(frames[0], geometry.nx, geometry.ny, cx, cy), data.vars[name].segments);
        const from = decodeValue(nearestCode(frames[1], geometry.nx, geometry.ny, cx, cy), data.vars.vec.segments);
        if (speed === null || from === null || speed < 0.5) continue;
        // VEC is where the wind comes from; the arrow points where it goes. Screen y grows downward.
        const angle = (from + 180) * Math.PI / 180;
        const length = Math.min(spacing * 0.8, 7 + speed * 1.4);
        const dx = Math.sin(angle) * length / 2, dy = -Math.cos(angle) * length / 2;
        context.beginPath();
        context.moveTo(sx - dx, sy - dy);
        context.lineTo(sx + dx, sy + dy);
        context.stroke();
        const back = Math.atan2(dy, dx);
        context.beginPath();
        context.moveTo(sx + dx, sy + dy);
        context.lineTo(sx + dx - 4 * Math.cos(back - 0.5), sy + dy - 4 * Math.sin(back - 0.5));
        context.lineTo(sx + dx - 4 * Math.cos(back + 0.5), sy + dy - 4 * Math.sin(back + 0.5));
        context.closePath();
        context.fill();
      }
    }
    context.globalAlpha = 1;
  }

  function drawMarkers(colors) {
    const placed = [];
    const labels = !compact && state.view.scale >= state.fit * 1.6;
    context.font = '600 12px Pretendard, system-ui, sans-serif';
    context.textBaseline = 'middle';
    for (const marker of markers) {
      const [x, y] = toScreen(...marker.at);
      context.beginPath();
      context.arc(x, y, compact ? 2.5 : 3.5, 0, Math.PI * 2);
      context.fillStyle = colors.dot;
      context.strokeStyle = colors.halo;
      context.lineWidth = 1.5;
      context.fill();
      context.stroke();
      if (!labels) continue;
      const width = context.measureText(marker.label).width;
      const box = [x + 6, y - 8, x + 10 + width, y + 8];
      if (placed.some(other => box[0] < other[2] && box[2] > other[0] && box[1] < other[3] && box[3] > other[1])) continue;
      placed.push(box);
      context.lineWidth = 3;
      context.strokeStyle = colors.halo;
      context.strokeText(marker.label, x + 7, y);
      context.fillStyle = colors.text;
      context.fillText(marker.label, x + 7, y);
    }
  }

  // The value of the field on screen at a grid point, as text with its unit ('-' where there is no data).
  function valueText(gx, gy, withUnit = true) {
    const { geometry, data, frames, name } = field;
    const [cx, cy] = toCells(geometry, gx, gy);
    const code = sampleCode(frames[0], geometry.nx, geometry.ny, cx, cy);
    const value = code === null ? null : decodeValue(Math.round(code), data.vars[name].segments);
    if (value === null) return '-';
    return `${value.toFixed(LAYERS[state.layer].digits)}${withUnit ? ` ${data.vars[name].unit}` : ''}`;
  }

  let pinBoxes = [];   // where each pin sits on screen, for taps: [x0, y0, x1, y1]
  function drawPins(colors) {
    pinBoxes = [];
    const accent = light() ? '#1b6abf' : '#6ea8fe';
    context.font = `700 ${compact ? 11 : 13}px Pretendard, system-ui, sans-serif`;
    context.textBaseline = 'middle';
    state.pins.forEach((pin, i) => {
      const [x, y] = toScreen(pin.x, pin.y);
      const open = state.openPin === i;
      const r = compact ? 4.5 : 6, head = y - r * 2.2;
      // A drop shape: round head over the point it marks.
      context.beginPath();
      context.moveTo(x, y);
      context.arc(x, head, r, Math.PI * 0.75, Math.PI * 2.25);
      context.closePath();
      context.fillStyle = open ? colors.text : accent;
      context.strokeStyle = colors.halo;
      context.lineWidth = 2;
      context.fill();
      context.stroke();
      const text = valueText(pin.x, pin.y, false);
      const width = context.measureText(text).width;
      const box = [x + r + 3, head - 9, x + r + 11 + width, head + 9];
      context.fillStyle = colors.halo;
      context.beginPath();
      context.roundRect(box[0], box[1], box[2] - box[0], box[3] - box[1], 5);
      context.fill();
      context.fillStyle = colors.text;
      context.fillText(text, box[0] + 4, head + 0.5);
      pinBoxes.push([x - r - 4, head - r - 4, box[2], y + 4]);
    });
  }

  function draw() {
    if (!state.view || !field) return;
    const colors = theme();
    const [w, h] = state.size;
    context.fillStyle = colors.sea;
    context.fillRect(0, 0, w, h);
    const { geometry } = field;
    const [left, top] = toScreen(geometry.x0 - geometry.step / 2, geometry.y0 + (geometry.ny - 0.5) * geometry.step);
    context.save();
    // The grids have blocky cells over the sea along the coast; the land outline trims them. Forecast wind covers the
    // sea as well, so it stays whole.
    const whole = LAYERS[state.layer].arrows && field.source === 'forecast';
    if (state.base?.land) {
      context.beginPath();
      for (const ring of state.base.land) {
        for (let i = 0; i < ring.length; i += 2) {
          const [x, y] = toScreen(ring[i], ring[i + 1]);
          if (i) context.lineTo(x, y); else context.moveTo(x, y);
        }
        context.closePath();
      }
      context.fillStyle = colors.ground;
      context.fill();
      if (!whole) context.clip();
    }
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    const size = geometry.step * state.view.scale;
    context.drawImage(field.canvas, left, top, geometry.nx * size, geometry.ny * size);
    context.restore();
    if (state.base) {
      strokeLines(state.base.provinces, colors.province, 0.8);
      strokeLines(state.base.borders, colors.border, 1.1, [4, 3]);
      strokeLines(state.base.coast, colors.coast, 1);
    }
    if (LAYERS[state.layer].arrows) drawArrows(colors);
    drawMarkers(colors);
    drawPins(colors);
    canvas.setAttribute('aria-label', `${legend.firstChild?.textContent || ''}, ${time.textContent}`);
  }

  async function render() {
    if (!state.timeline.length) return;
    resize();
    for (const button of tabs.children) {
      const active = button.dataset.layer === state.layer;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    }
    const { frame, key, data } = current();
    const when = formatTime(frame.time, lang);
    time.textContent = frame.source === 'obs' ? t('weatherMap.observed', { time: when }) : when;
    time.classList.toggle('is-observed', frame.source === 'obs');
    // The source line names the product on screen, which for a nowcast hour may be the forecast (fields it lacks).
    const sourceText = { obs: 'sourceObs', nowcast: 'sourceNowcast', forecast: 'sourceForecast' }[key];
    source.textContent = data ? t(`weatherMap.${sourceText}`, { time: formatTime(data.run || data.time, lang) }) : '';
    drawLegend();
    updatePanel();
    const wanted = `${state.layer}:${state.frame}`;
    try {
      await prepareField();
    } catch (error) {
      console.warn('Weather map:', error);
      return;
    }
    if (wanted === `${state.layer}:${state.frame}`) draw();
  }

  function drawLegend() {
    const { spec, stops, depth } = current();
    const colored = stops.filter(([, color]) => color);
    const gradient = colored.map(([, color], i) => `${color} ${(i / (colored.length - 1) * 100).toFixed(1)}%`).join(', ');
    const title = element('div', 'weather-map-legend-title', {
      textContent: `${t(`weatherMap.legend.${depth ? 'snowDepth' : state.layer}`)}${spec ? ` (${spec.unit})` : ''}`,
    });
    const bar = element('div', 'weather-map-legend-bar');
    bar.style.background = `linear-gradient(to right, ${gradient})`;
    const ticks = element('div', 'weather-map-legend-ticks');
    colored.forEach(([value], i) => {
      if (colored.length > 8 && i % 2 && i !== colored.length - 1) return;
      const tick = element('span', '', { textContent: String(value) });
      tick.style.left = `${(i / (colored.length - 1) * 100).toFixed(1)}%`;
      ticks.append(tick);
    });
    legend.replaceChildren(title, bar, ticks);
  }

  // --- pins -------------------------------------------------------------------------------------------------------
  let panelKey = null;     // what the panel's values were built for
  let panelFrame = null;   // the frame the panel last scrolled to
  let lastPin = 0;
  const clock = (time, parts) => new Intl.DateTimeFormat(lang === 'ko' ? 'ko-KR' : 'en-GB', { timeZone: 'Asia/Seoul', ...parts })
    .format(new Date(time));

  function savePins(pins) {
    state.pins = pins;
    writePins(storage, pins);
    draw();
  }

  function setPinMode(on) {
    state.pinMode = on;
    pinButton.classList.toggle('active', on);
    pinButton.setAttribute('aria-pressed', String(on));
    pinButton.replaceChildren(element('i', `bi bi-geo-alt${on ? '-fill' : ''}`),
      element('span', '', { textContent: t(on ? 'weatherMap.pins.placing' : 'weatherMap.pins.add') }));
    canvas.style.cursor = on ? 'crosshair' : '';
  }

  function placePin(sx, sy) {
    // A long press can also bring a context menu; one pin for both.
    if (Date.now() - lastPin < 800) return;
    lastPin = Date.now();
    setPinMode(false);
    savePins(addPin(state.pins, ...toGrid(sx, sy)));
    openPanel(state.pins.length - 1);
  }

  const pinAt = (sx, sy) => pinBoxes.findLastIndex(([x0, y0, x1, y1]) => sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1);

  function openPanel(index) {
    state.openPin = index;
    panelKey = null;
    tip.hidden = true;
    updatePanel();
    draw();
  }

  function closePanel() {
    state.openPin = null;
    panel.hidden = true;
    draw();
  }

  function removePin(index) {
    state.openPin = null;
    panel.hidden = true;
    savePins(state.pins.filter((_, i) => i !== index));
  }

  // The open pin's values for the layer on screen, one cell per timeline frame; a cell picks its frame.
  function updatePanel() {
    const pin = state.pins[state.openPin];
    if (compact || !pin || !state.timeline.length) { panel.hidden = true; return; }
    const sources = state.sources;
    const key = [state.openPin, pin.x, pin.y, state.layer, sources.forecast?.run, sources.forecast?.frames,
      sources.nowcast?.run, sources.obs?.time].join(':');
    if (key !== panelKey) {
      panelKey = key;
      panelFrame = null;
      buildPanel(pin, key);
    }
    let active = null;
    for (const cell of panel.querySelectorAll('.weather-map-pin-value')) {
      const on = Number(cell.dataset.frame) === state.frame;
      cell.classList.toggle('active', on);
      cell.setAttribute('aria-pressed', String(on));
      if (on) active = cell;
    }
    if (active && panelFrame !== state.frame) {
      panelFrame = state.frame;
      const row = active.parentElement;
      row.scrollTo({ left: active.offsetLeft - (row.clientWidth - active.offsetWidth) / 2, behavior: 'smooth' });
    }
  }

  function buildPanel(pin, key) {
    const layer = LAYERS[state.layer];
    const cells = [];
    let unit = '', day = null;
    const row = element('div', 'weather-map-pin-values');
    state.timeline.forEach((frame, index) => {
      const shown = resolve(frame);
      // 실황 snow is depth on the ground, not new snow; it does not belong in a row of hourly amounts.
      if (!shown.spec || shown.depth) return;
      unit ||= shown.spec.unit;
      const date = clock(frame.time, { day: 'numeric', weekday: 'short' });
      const cell = element('button', `weather-map-pin-value${frame.source === 'obs' ? ' is-observed' : ''}`, { type: 'button' });
      cell.dataset.frame = index;
      const value = element('b', '', { textContent: '...' });
      cell.append(element('span', 'weather-map-pin-day', { textContent: date === day ? '' : date }),
        element('span', '', { textContent: clock(frame.time, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) }), value);
      day = date;
      cell.addEventListener('click', () => { stop(); setFrame(index); });
      row.append(cell);
      cells.push([shown, value]);
    });
    const remove = element('button', 'weather-map-pin-remove', { type: 'button', textContent: t('weatherMap.pins.remove') });
    const index = state.openPin;
    remove.addEventListener('click', () => removePin(index));
    const close = element('button', 'weather-map-pin-close', { type: 'button' });
    close.setAttribute('aria-label', t('weatherMap.pins.close'));
    close.append(element('i', 'bi bi-x-lg'));
    close.addEventListener('click', closePanel);
    const head = element('div', 'weather-map-pin-head');
    head.append(element('strong', '', { textContent: t('weatherMap.pins.name', { n: index + 1 }) }),
      element('span', 'weather-map-pin-what', { textContent: `${t(`weatherMap.legend.${state.layer}`)}${unit ? ` (${unit})` : ''}` }),
      remove, close);
    panel.replaceChildren(head, row);
    panel.hidden = false;
    for (const [shown, value] of cells) {
      loadBytes(shown.key, shown.name).then(bytes => {
        if (panelKey !== key) return;
        const { nx, ny } = shown.data.geometry;
        const frame = bytes.subarray(shown.index * nx * ny, (shown.index + 1) * nx * ny);
        const code = sampleCode(frame, nx, ny, ...toCells(shown.data.geometry, pin.x, pin.y));
        const number = code === null ? null : decodeValue(Math.round(code), shown.spec.segments);
        value.textContent = number === null ? '-' : number.toFixed(layer.digits);
      }).catch(() => { value.textContent = '-'; });
    }
  }

  if (!compact) {
    setPinMode(false);
    pinButton.addEventListener('click', event => { event.stopPropagation(); setPinMode(!state.pinMode); });
    canvas.addEventListener('contextmenu', event => { event.preventDefault(); placePin(...local(event)); });
  }
  const onStorage = event => {
    if (event.key !== PIN_KEY) return;
    state.pins = readPins(storage);
    if (state.openPin !== null && state.openPin >= state.pins.length) state.openPin = null;
    panelKey = null;
    updatePanel();
    draw();
  };
  window.addEventListener('storage', onStorage);

  // --- interaction ----------------------------------------------------------------------------------------------
  function setLayer(key) {
    if (state.layer === key || !LAYERS[key]) return;
    state.layer = key;
    options.onLayer?.(key);
    render();
  }

  function setFrame(frame) {
    state.frame = Math.max(0, Math.min(state.timeline.length - 1, frame));
    slider.value = state.frame;
    render();
  }

  function showPlay(playing) {
    play.innerHTML = `<i class="bi bi-${playing ? 'pause' : 'play'}-fill"></i>`;
    play.setAttribute('aria-label', t(playing ? 'weatherMap.pause' : 'weatherMap.play'));
  }
  function stop() {
    clearInterval(state.playing);
    state.playing = null;
    showPlay(false);
  }
  showPlay(false);
  slider.addEventListener('input', () => { stop(); setFrame(Number(slider.value)); });
  for (const control of [slider, controls]) control.addEventListener('click', event => event.stopPropagation());
  play.addEventListener('click', event => {
    event.stopPropagation();
    if (!state.timeline.length) return;
    if (state.playing) { stop(); return; }
    if (state.frame >= state.timeline.length - 1) setFrame(0);
    showPlay(true);
    state.playing = setInterval(() => {
      if (state.frame >= state.timeline.length - 1) stop();
      else setFrame(state.frame + 1);
    }, 600);
  });

  function readout(sx, sy) {
    if (!field) { tip.hidden = true; return; }
    const { geometry, data, frames, name } = field;
    const layer = LAYERS[state.layer];
    let near = null;
    for (const marker of markers) {
      const [mx, my] = toScreen(...marker.at);
      const distance = Math.hypot(mx - sx, my - sy);
      if (distance < 14 && (!near || distance < near.distance)) near = { marker, distance };
    }
    const [cx, cy] = toCells(geometry, ...(near ? near.marker.at : toGrid(sx, sy)));
    const code = sampleCode(frames[0], geometry.nx, geometry.ny, cx, cy);
    if (code === null && !near) { tip.hidden = true; return; }
    const value = code === null ? null : decodeValue(Math.round(code), data.vars[name].segments);
    let text = value === null ? '-' : `${value.toFixed(layer.digits)} ${data.vars[name].unit}`;
    if (layer.arrows && value !== null) {
      const from = decodeValue(nearestCode(frames[1], geometry.nx, geometry.ny, cx, cy), data.vars.vec.segments);
      if (from !== null) text += `, ${t(`weatherMap.directions.${Math.round(from / 45) % 8}`)}`;
    }
    tip.textContent = near ? `${near.marker.label} ${text}` : text;
    tip.hidden = false;
    tip.style.left = `${Math.max(4, Math.min(sx + 12, state.size[0] - tip.offsetWidth - 4))}px`;
    tip.style.top = `${Math.max(4, sy - 32)}px`;
  }

  const pointers = new Map();
  let gesture = null;
  const local = event => { const rect = canvas.getBoundingClientRect(); return [event.clientX - rect.left, event.clientY - rect.top]; };
  canvas.addEventListener('pointermove', event => {
    if (!compact && pointers.has(event.pointerId)) {
      pointers.set(event.pointerId, local(event));
      moveGesture();
    } else if (event.pointerType === 'mouse') readout(...local(event));
  });
  // A finger lifting also leaves the canvas, which must not hide the value the tap just showed.
  canvas.addEventListener('pointerleave', event => { if (!pointers.size && event.pointerType === 'mouse') tip.hidden = true; });
  canvas.addEventListener('pointerdown', event => {
    if (compact) return;
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, local(event));
    clearTimeout(gesture?.hold);
    gesture = { view: { ...state.view }, points: new Map(pointers), moved: gesture?.moved && pointers.size > 1 };
    // Holding a finger still drops a pin.
    if (event.pointerType !== 'mouse' && pointers.size === 1) {
      const held = gesture, at = local(event);
      held.hold = setTimeout(() => {
        if (gesture !== held || held.moved || pointers.size !== 1) return;
        held.pinned = true;
        placePin(...at);
      }, 550);
    }
  });
  // A tap places a pin in pin mode, opens the pin under it, or shows the value there.
  function tap(sx, sy) {
    if (state.pinMode) { placePin(sx, sy); return; }
    const pin = pinAt(sx, sy);
    if (pin < 0) readout(sx, sy);
    else if (pin === state.openPin) closePanel();
    else openPanel(pin);
  }
  const endPointer = event => {
    if (compact || !pointers.has(event.pointerId)) return;
    clearTimeout(gesture?.hold);
    if (gesture && !gesture.moved && !gesture.pinned && pointers.size === 1 && event.type === 'pointerup') tap(...local(event));
    pointers.delete(event.pointerId);
    gesture = pointers.size ? { view: { ...state.view }, points: new Map(pointers), moved: true } : null;
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  const clampScale = scale => Math.max(state.fit * 0.8, Math.min(state.fit * 12, scale));
  function moveGesture() {
    if (!gesture) return;
    const start = [...gesture.points.values()], now = [...pointers.values()];
    const centre = points => points.reduce((a, p) => [a[0] + p[0] / points.length, a[1] + p[1] / points.length], [0, 0]);
    const c0 = centre(start), c1 = centre(now);
    const factor = start.length > 1 && now.length > 1
      ? Math.hypot(now[0][0] - now[1][0], now[0][1] - now[1][1]) / Math.max(1, Math.hypot(start[0][0] - start[1][0], start[0][1] - start[1][1]))
      : 1;
    if (Math.hypot(c1[0] - c0[0], c1[1] - c0[1]) > 4 || factor !== 1) gesture.moved = true;
    if (!gesture.moved) return;
    clearTimeout(gesture.hold);
    const view = gesture.view;
    const scale = clampScale(view.scale * factor);
    // The grid point under the gesture's first centre stays under its current centre.
    const gx = view.cx + (c0[0] - state.size[0] / 2) / view.scale, gy = view.cy - (c0[1] - state.size[1] / 2) / view.scale;
    state.view = { scale, cx: gx - (c1[0] - state.size[0] / 2) / scale, cy: gy + (c1[1] - state.size[1] / 2) / scale };
    tip.hidden = true;
    draw();
  }

  canvas.addEventListener('wheel', event => {
    if (compact) return;
    event.preventDefault();
    const [sx, sy] = local(event);
    const [gx, gy] = toGrid(sx, sy);
    const scale = clampScale(state.view.scale * Math.exp(-event.deltaY * 0.0015));
    state.view = { scale, cx: gx - (sx - state.size[0] / 2) / scale, cy: gy + (sy - state.size[1] / 2) / scale };
    draw();
  }, { passive: false });
  canvas.addEventListener('dblclick', () => { if (!compact) { fitView(); draw(); } });
  if (compact) {
    stage.tabIndex = 0;
    stage.setAttribute('role', 'link');
    stage.setAttribute('aria-label', t('weatherMap.open'));
    stage.addEventListener('click', () => onOpen?.(state.layer));
    stage.addEventListener('keydown', event => { if (event.key === 'Enter') onOpen?.(state.layer); });
  }

  const resizeObserver = new ResizeObserver(() => { if (state.timeline.length && resize()) draw(); });
  resizeObserver.observe(stage);
  const themeObserver = new MutationObserver(() => { if (state.timeline.length) render(); });
  themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  const timer = setInterval(() => { if (!document.hidden) refresh(false).catch(() => {}); }, 5 * 60 * 1000);

  fetch(options.baseUrl ?? 'weather-map-base.json')
    .then(response => (response.ok ? response.json() : null))
    .then(base => { state.base = base; draw(); })
    .catch(() => {});
  refresh(true).catch(error => {
    console.warn('Weather map:', error);
    status.textContent = t('weatherMap.loadFailed');
    status.hidden = false;
  });

  return {
    setLayer,
    destroy() {
      stop();
      clearInterval(timer);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      window.removeEventListener('storage', onStorage);
      root.replaceChildren();
    },
  };
}
