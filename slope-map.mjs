// Slope map: a resort's OpenStreetMap runs and lifts drawn as SVG, shown flat over shaded relief (2D)
// or draped over the elevation model (3D). Built data comes from .github/scripts/build_slope_maps.py:
// maps/<id>.json holds geometry in heightmap pixels and maps/<id>.png the Terrarium-encoded elevation. `focus` is
// the part of the grid around the runs: 2D shows only that, 3D shows the mountains around it too.
// Three.js loads only when a 3D view opens; both builds below are the same jsDelivr module, so OrbitControls
// shares the one Three.js instance.
import { createBuildings } from './slope-map-buildings.mjs';
import { bitmapCanvas, buildingMaterials, createAtmosphere, createPonds, createPost, createSnowfall, groundCanvas, hazeMaterial, isPhone, loadGround, loadRenderAddons, terrainMaterial } from './slope-map-render.mjs';
import { BOOKMARKS_CHANGED, resortBookmarks, toggleResortBookmark } from './resort-bookmarks.mjs';
import { saveImage } from './save-image.mjs';
import { SLOPE_SESSIONS, currentOperatingPhase } from './slope-status.mjs';

const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.187.0/+esm';
const ORBIT_URL = 'https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/controls/OrbitControls.js/+esm';
const SVG_NS = 'http://www.w3.org/2000/svg';
const EXAGGERATION = 1.25;
const LIFT_CLEARANCE = 12;
const PARKING_LABEL_M2 = 1500;
const AT_RESORT_M = 400;   // How far outside the mapped area a visitor still counts as being at the resort.
const CAPTURE_SIDE = 2400;
const MAGNETIC_DECLINATION = -8.5;   // Degrees, about the same at every Korean resort.
const MOVING_MPS = 1.2;              // From this speed the GPS course beats the compass.
// GPS mode's camera, in metres from the visitor.
const GPS_VIEW = { behind: 230, above: 150, ahead: 90, clearance: 60 };
// The run preview's camera: eye height and how far down the run it looks, in metres; a bend sharper than `bend`
// degrees at least `minLook` metres down ends the look early. `glide` is the flight there, in milliseconds, and
// `belowRollover` how many degrees below a rollover the camera looks (see previewPitch). The eye stands on the highest
// point of a run's first `crest` metres, and steps up to as far again down a rollover to see over it.
const PREVIEW = { eye: 1.8, look: 110, minLook: 40, bend: 45, glide: 1800, belowRollover: 7, crest: 60 };
// Texture side in pixels; phones get less to stay within GPU memory.
const TEXTURE_MAX = () => (matchMedia('(max-width: 768px)').matches ? 2048 : 4096);

export const DIFFICULTY_COLORS = {
  novice: '#2e9d4f', easy: '#2e9d4f', intermediate: '#2f6fd6', advanced: '#1a1a1a',
  expert: '#c62f3a', freeride: '#d9822b', extreme: '#d9822b',
};
const UNKNOWN_COLOR = '#7c6fd6';
// Runs and lifts closed for good (`retired` in the map data): a muted grey-brown that is no difficulty's colour.
export const RETIRED_COLOR = '#8a7360';
const RETIRED_LABEL_COLOR = '#5c4a3b';
// Runs planned and cleared but never opened (`unopened`) take the same colour, dashed and fainter.
const RETIRED_CABLE = { dark: '#c2ab95', light: '#8a7360' };
// The run preview's snow (see snowCanvas): its colour on flat ground in the light and dark themes, how white the woods
// beyond turn, and how far in metres it lies around run lines, run outlines and lifts, thinning out over `blur`.
const SNOW_LIGHT = [246, 249, 253];
const SNOW_DARK = [224, 229, 238];
const SNOW_FROST = 0.45;
const SNOW_AROUND = { line: 45, outline: 25, lift: 12, blur: 30 };
// The 3D terrain's snow cover: the runs' traced outlines themselves, with this soft edge in metres.
const RUN_SNOW_EDGE = 8;

const LEVEL_TO_DIFFICULTY = [
  [/익스트림|파크|park/i, 'freeride'],
  [/최상/, 'expert'],
  [/중상|상급/, 'advanced'],
  [/중급/, 'intermediate'],
  [/초중|초\/중/, 'novice'],
  [/초/, 'easy'],
];

export function resolveDifficulty(run, match) {
  if (run?.difficulty && Object.hasOwn(DIFFICULTY_COLORS, run.difficulty)) return run.difficulty;
  // Some OSM names carry the level: "에코 E1 (최상급)".
  const level = match?.level || run?.name || '';
  return LEVEL_TO_DIFFICULTY.find(([pattern]) => pattern.test(level))?.[1] || null;
}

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

// Vertex normals of a grid of heights (xyz triples, `width` by `height` points `cell` apart), as Three.js's
// computeVertexNormals gives them for a PlaneGeometry, in a fraction of the time: each cell's two triangles add their
// normal to their corners.
export function gridNormals(positions, width, height, cell, normals) {
  normals.fill(0);
  for (let row = 0; row < height - 1; row++) {
    for (let column = 0; column < width - 1; column++) {
      const a = (row * width + column) * 3, b = a + width * 3, c = b + 3, d = a + 3;
      const ha = positions[a + 1], hb = positions[b + 1], hc = positions[c + 1], hd = positions[d + 1];
      const x1 = ha - hd, z1 = ha - hb, x2 = hb - hc, z2 = hd - hc;
      normals[a] += x1; normals[a + 1] += cell; normals[a + 2] += z1;
      normals[b] += x1 + x2; normals[b + 1] += 2 * cell; normals[b + 2] += z1 + z2;
      normals[c] += x2; normals[c + 1] += cell; normals[c + 2] += z2;
      normals[d] += x1 + x2; normals[d + 1] += 2 * cell; normals[d + 2] += z1 + z2;
    }
  }
  for (let i = 0; i < normals.length; i += 3) {
    const length = Math.sqrt(normals[i] ** 2 + normals[i + 1] ** 2 + normals[i + 2] ** 2) || 1;
    normals[i] /= length;
    normals[i + 1] /= length;
    normals[i + 2] /= length;
  }
}

// Geometry uses pixel-edge coordinates (0..width); elevation sample i sits at the centre of pixel i (i + 0.5).
export function heightAt({ meta, heights }, x, y) {
  const cx = Math.min(Math.max(x - 0.5, 0), meta.width - 1);
  const cy = Math.min(Math.max(y - 0.5, 0), meta.height - 1);
  const x0 = Math.floor(cx), y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, meta.width - 1), y1 = Math.min(y0 + 1, meta.height - 1);
  const fx = cx - x0, fy = cy - y0;
  const at = (px, py) => heights[py * meta.width + px];
  return at(x0, y0) * (1 - fx) * (1 - fy) + at(x1, y0) * fx * (1 - fy) + at(x0, y1) * (1 - fx) * fy + at(x1, y1) * fx * fy;
}

// Grid pixel of a place, the inverse of the projection in build_slope_maps.py.
export function gridPoint(meta, latitude, longitude) {
  const size = 256 * 2 ** meta.zoom;
  const sin = Math.sin(latitude * Math.PI / 180);
  return [(longitude + 180) / 360 * size - meta.origin[0], (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size - meta.origin[1]];
}

// --- matching official status to OSM runs and lifts -------------------------------------------------------

const ROMAN = { 'ⅰ': '1', 'ⅱ': '2', 'ⅲ': '3', 'ⅳ': '4', 'ⅴ': '5', 'ⅵ': '6', 'ⅶ': '7', 'ⅷ': '8', 'ⅸ': '9', 'ⅹ': '10' };

// Which way the visitor faces, in degrees clockwise from magnetic north, from a deviceorientation reading. It takes the
// direction between the screen's top edge and the phone's back, so it holds whether the phone lies flat or stands upright.
export function compassHeading(alpha, beta, gamma, screenAngle = 0) {
  const [a, b, g, s] = [alpha, beta, gamma, screenAngle].map(degrees => degrees * Math.PI / 180);
  const [sa, ca, sb, cb, sg, cg] = [Math.sin(a), Math.cos(a), Math.sin(b), Math.cos(b), Math.sin(g), Math.cos(g)];
  const east = Math.cos(s) * -sa * cb + Math.sin(s) * (ca * cg - sa * sb * sg) - (cg * sa * sb + ca * sg);
  const north = Math.cos(s) * ca * cb + Math.sin(s) * (cg * sa + ca * sb * sg) - (sa * sg - ca * cg * sb);
  return (Math.atan2(east, north) * 180 / Math.PI + 360) % 360;
}

export function normalizeName(value) {
  const base = String(value || '').toLowerCase()
    .replace(/[ⅰ-ⅹ]/g, c => ROMAN[c])
    .replace(/\b(i{1,3}|iv|v|vi{1,3})\b/g, m => ({ i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8 })[m])
    .replace(/\([^)]*\)/g, '')
    .trim();
  const stripped = base.replace(/\s*(슬로프|코스|리프트|곤돌라|케이블카|course|slope|run|lift|gondola)$/u, '');
  return (stripped || base).replace(/[\s\-_.·,'"]/g, '');
}

function nearlyEqual(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  // One substitution, insertion or deletion: OSM spellings such as 뉴엘로우 for 뉴옐로우. An edit to a digit or to
  // 상, 중 or 하 is another run, not a slip: 스피츠 상단 is not 스피츠하단, nor 제우스 2 제우스 3.
  const meaningful = character => /[\d상중하]/u.test(character || '');
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1 || meaningful(a[i]) || meaningful(b[j])) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  if (meaningful(a[i]) || meaningful(b[j])) return false;
  return edits + (a.length - i) + (b.length - j) <= 1;
}

function matchFeatures(features, officialItems, aliases = {}) {
  const entries = (officialItems || []).map(entry => {
    const keys = new Set([normalizeName(entry.name), normalizeName(`${entry.group || ''}${entry.name}`)]);
    for (const alias of [].concat(aliases[entry.name] || [])) keys.add(normalizeName(alias));
    keys.delete('');
    return { entry, keys: [...keys] };
  });
  return features.map(feature => {
    // A run that never opened has no status, even where an official list still carries its name.
    if (feature.unopened) return null;
    const names = [feature.name, feature.name_en, feature.ref].filter(Boolean).map(normalizeName).filter(Boolean);
    if (!names.length) return null;
    // Several official sections can share one OSM run (이스턴 상단/하단): it is open when any of them is.
    const exact = entries.filter(({ keys }) => keys.some(key => names.includes(key))).map(({ entry }) => entry);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
      let prefix = exact[0].name;
      for (const { name } of exact) while (!name.startsWith(prefix)) prefix = prefix.slice(0, -1);
      prefix = prefix.replace(/[\sⅠ-Ⅹ\d\-(/]+$/u, '');
      const sessions = {};
      for (const key of SLOPE_SESSIONS) {
        if (exact.some(item => item.sessions && key in item.sessions)) {
          sessions[key] = exact.some(item => item.sessions?.[key]);
        }
      }
      return {
        ...exact[0],
        name: exact.map(item => item.name).join(' / '),
        // "제우스 Ⅲ" and "제우스 Ⅲ-1" share a trail: the shorter name covers both.
        label: exact.find(({ name }) => exact.every(item => item.name.startsWith(name)))?.name || (prefix.length >= 2 ? prefix : ''),
        open: exact.some(item => item.open),
        grooming: exact.some(item => item.grooming),
        sessions,
        merged: true,
      };
    }
    const close = entries.filter(({ keys }) => keys.some(key => names.some(name => nearlyEqual(key, name))));
    return close.length === 1 ? close[0].entry : null;
  });
}

// Returns one entry per run: the matched official slope or null.
export function matchRuns(meta, status, aliases = {}) {
  if (aliases._match === false) return meta.runs.map(() => null);
  return matchFeatures(meta.runs, status?.slopes, aliases);
}

export function matchLifts(meta, status, aliases = {}) {
  if (aliases._match === false) return meta.lifts.map(() => null);
  return matchFeatures(meta.lifts, status?.lifts, aliases._lifts || aliases);
}

// --- geometry & metrics -----------------------------------------------------------------------------------

function pathData(points, closed) {
  return points.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join('') + (closed ? 'Z' : '');
}

// A run's outline rings (with holes), or the polygon of an area run; null for a bare line. `mpp` is the grid's metres
// per pixel, which sets how far the outline smoothing reaches.
function runRings(run, mpp) {
  if (run.outline?.length) {
    if (!smoothedOutlines.has(run.outline)) smoothedOutlines.set(run.outline, run.outline.map(ring => smoothRing(ring, mpp)));
    return smoothedOutlines.get(run.outline);
  }
  return run.area && run.points.length >= 3 ? [run.points] : null;
}

// The traced outlines follow the 10 m pixels of the scenes they came from, in steps of 5 to 20 m between straight
// stretches of 50 m and more. Each ring is laid out again in even steps of a metre or two and averaged with a Gaussian
// a few metres wide, measured along the edge, so the steps go and the shape, the narrow ends of the runs included,
// stays. (Averaging neighbouring vertices instead reaches across 100 m or more where they lie far apart, and rounds
// every end into a blob.)
const OUTLINE_SMOOTHING = { sigma: 9, step: 1.5, keep: 4, maxPoints: 6000 };
const smoothedOutlines = new WeakMap();
export function smoothRing(ring, mpp) {
  if (ring.length < 4 || !(mpp > 0)) return ring;
  const closed = ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1];
  const corners = closed ? ring.slice(0, -1) : ring.slice();
  const lengths = corners.map((point, i) => Math.hypot(corners[(i + 1) % corners.length][0] - point[0], corners[(i + 1) % corners.length][1] - point[1]));
  const perimeter = lengths.reduce((sum, length) => sum + length, 0);
  if (!perimeter) return ring;
  const count = Math.max(8, Math.min(OUTLINE_SMOOTHING.maxPoints, Math.round(perimeter * mpp / OUTLINE_SMOOTHING.step)));
  const step = perimeter / count;
  const samples = [];
  for (let i = 0, corner = 0, start = 0; i < count; i++) {
    const at = i * step;
    while (corner < corners.length - 1 && start + lengths[corner] < at) start += lengths[corner++];
    const t = lengths[corner] ? (at - start) / lengths[corner] : 0;
    const [a, b] = [corners[corner], corners[(corner + 1) % corners.length]];
    samples.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  const sigma = OUTLINE_SMOOTHING.sigma / mpp / step;
  const reach = Math.min(Math.floor(count / 2) - 1, Math.ceil(sigma * 3));
  if (reach < 1) return ring;
  const weights = Array.from({ length: reach * 2 + 1 }, (_, k) => Math.exp(-((k - reach) ** 2) / (2 * sigma * sigma)));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  // The smoothed edge keeps a point every few metres, which is plenty for a curve this even.
  const every = Math.max(1, Math.round(OUTLINE_SMOOTHING.keep / mpp / step));
  const points = samples.filter((_, i) => i % every === 0).map((_, j) => {
    const i = j * every;
    let x = 0, y = 0;
    weights.forEach((weight, k) => {
      const [px, py] = samples[(i + k - reach + count) % count];
      x += px * weight;
      y += py * weight;
    });
    return [x / total, y / total];
  });
  return closed ? [...points, points[0]] : points;
}

// Strokes and dots are sized for an ordinary resort and shrink on smaller ones, down to the ski jumps.
function drawingScale(meta) {
  const points = meta.runs.flatMap(run => run.points);
  const size = axis => Math.max(...points.map(p => p[axis])) - Math.min(...points.map(p => p[axis]));
  return Math.min(1, Math.max(size(0), size(1)) * meta.metersPerPixel / 1000);
}

const ringsPath = rings => rings.map(ring => pathData(ring, true)).join('');

function pointInRings(x, y, rings) {
  return rings.reduce((inside, ring) => inside !== pointInPolygon(x, y, ring), false);
}

function polylineLength(points) {
  let length = 0;
  for (let i = 1; i < points.length; i++) length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  return length;
}

function polygonCentroid(points) {
  let sx = 0, sy = 0;
  const count = points.length > 1 && points[0][0] === points[points.length - 1][0] && points[0][1] === points[points.length - 1][1]
    ? points.length - 1 : points.length;
  for (let i = 0; i < count; i++) { sx += points[i][0]; sy += points[i][1]; }
  return count ? [sx / count, sy / count] : points[0];
}

function polygonArea(points) {
  let sum = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    sum += (points[j][0] + points[i][0]) * (points[j][1] - points[i][1]);
  }
  return Math.abs(sum) / 2;
}

function pointInPolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i], [xj, yj] = points[j];
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-9) + xi)) inside = !inside;
  }
  return inside;
}

// The point `distance` pixels along a line, or its last point past the end.
function pointAtDistance(points, distance) {
  let walked = 0;
  for (let i = 1; i < points.length; i++) {
    const step = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    if (walked + step >= distance) {
      const t = step ? (distance - walked) / step : 0;
      return [points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t, points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t];
    }
    walked += step;
  }
  return points[points.length - 1];
}

// The rest of a line from `distance` pixels along it.
function lineFrom(points, distance) {
  if (distance <= 0) return points;
  let walked = 0;
  for (let i = 1; i < points.length; i++) {
    const step = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    if (walked + step > distance) return [pointAtDistance(points, distance), ...points.slice(i)];
    walked += step;
  }
  return [points[points.length - 1]];
}

const pointAlong = (points, fraction) => pointAtDistance(points, polylineLength(points) * fraction);

export function featureMetrics(data, feature) {
  const points = feature?.points || [];
  if (points.length < 2) return null;
  const mpp = data.meta.metersPerPixel;
  let minH = Infinity, maxH = -Infinity;
  let lowPt = points[0], highPt = points[0];
  for (const pt of points) {
    const h = heightAt(data, pt[0], pt[1]);
    if (h < minH) { minH = h; lowPt = pt; }
    if (h > maxH) { maxH = h; highPt = pt; }
  }
  const horizontalM = feature.area
    ? Math.hypot(highPt[0] - lowPt[0], highPt[1] - lowPt[1]) * mpp
    : polylineLength(points) * mpp;
  const dropM = Math.max(0, maxH - minH);
  const lengthM = Math.round(Math.hypot(horizontalM, dropM));
  const gradeDeg = horizontalM > 5 ? Math.atan2(dropM, horizontalM) * 180 / Math.PI : 0;
  const gradePct = horizontalM > 5 ? (dropM / horizontalM) * 100 : 0;
  return {
    lengthM,
    minM: Math.round(minH),
    maxM: Math.round(maxH),
    dropM: Math.round(dropM),
    gradeDeg: Math.round(gradeDeg * 10) / 10,
    gradePct: Math.round(gradePct),
  };
}

// The look down `line` from `eye`, in grid pixels: `target` lies PREVIEW.look metres along the line, half of a short line,
// or at the first sharp bend past PREVIEW.minLook. The line starts where the look starts, at or beside the eye.
function lookDown(line, eye, mpp) {
  let look = Math.min(PREVIEW.look, polylineLength(line) * mpp / 2);
  let walked = 0;
  for (let i = 1; i < line.length - 1; i++) {
    walked += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]) * mpp;
    if (walked >= look) break;
    if (walked < PREVIEW.minLook) continue;
    // The way from the eye to this vertex against the way on from it, so a jagged first segment does not count.
    const way = Math.atan2(line[i][1] - eye[1], line[i][0] - eye[0]);
    const next = Math.atan2(line[i + 1][1] - line[i][1], line[i + 1][0] - line[i][0]);
    if (Math.abs(Math.atan2(Math.sin(next - way), Math.cos(next - way))) > PREVIEW.bend * Math.PI / 180) {
      look = walked;
      break;
    }
  }
  return { eye, target: pointAtDistance(line, look / mpp), lookM: look };
}

// Whether the ground at `target` shows from eye height above `eye`, both grid points: the ground between, every 5 m,
// stays below the line of sight.
export function inSight(data, eye, target) {
  const mpp = data.meta.metersPerPixel;
  const from = heightAt(data, ...eye) + PREVIEW.eye, to = heightAt(data, ...target);
  const reachM = Math.hypot(target[0] - eye[0], target[1] - eye[1]) * mpp;
  for (let d = 5; d < reachM - 2.5; d += 5) {
    const t = d / reachM;
    if (heightAt(data, eye[0] + (target[0] - eye[0]) * t, eye[1] + (target[1] - eye[1]) * t) > from + (to - from) * t) return false;
  }
  return true;
}

// A run's centre line from its higher end to its lower one.
function downhillLine(data, points) {
  return heightAt(data, ...points[points.length - 1]) > heightAt(data, ...points[0]) ? [...points].reverse() : points;
}

// Where to stand to look straight down a run, in grid pixels: `eye` at its top and `target`, the point down the run to
// look at (see lookDown). A line is walked from its higher end, an area from its highest corner to its lowest.
export function runPreview(data, run) {
  const points = run?.points || [];
  if (points.length < 2) return null;
  const mpp = data.meta.metersPerPixel;
  if (!run.area) {
    const line = downhillLine(data, points);
    const lengthM = polylineLength(line) * mpp;
    if (lengthM < 2) return null;
    // A line often starts just behind the crest, at a lift's top station: the eye stands on the highest point of the
    // line's first stretch, so the hump does not hide the run.
    let crest = 0;
    for (let walked = 5; walked <= Math.min(PREVIEW.crest, lengthM * 0.3); walked += 5) {
      if (heightAt(data, ...pointAtDistance(line, walked / mpp)) > heightAt(data, ...pointAtDistance(line, crest / mpp))) crest = walked;
    }
    // Where the run rolls over, the eye steps down to the edge, until the look's target comes into sight.
    let first = null;
    for (let step = 0; step <= PREVIEW.crest; step += 5) {
      const rest = lineFrom(line, (crest + step) / mpp);
      if (polylineLength(rest) * mpp < 20) break;
      const plan = lookDown(rest, rest[0], mpp);
      first ||= plan;
      if (inSight(data, plan.eye, plan.target)) return plan;
    }
    return first || lookDown(line, line[0], mpp);
  }
  const height = ([x, y]) => heightAt(data, x, y);
  let high = points[0], low = points[0];
  for (const point of points) {
    if (height(point) > height(high)) high = point;
    if (height(point) < height(low)) low = point;
  }
  const lengthM = Math.hypot(low[0] - high[0], low[1] - high[1]) * mpp;
  if (lengthM < 2) return null;
  // The highest corner lies on the area's edge: a step inwards stands on the run.
  const eye = pointAtDistance([high, low], Math.min(10, lengthM * 0.1) / mpp);
  return lookDown([eye, low], eye, mpp);
}

// The way down the terrain from a grid point: steps of 10 m, each down the steepest slope where it stands, up to
// PREVIEW.look metres. `heading`, a grid direction, stands in where the ground is flat. Stops at a valley floor or the
// grid's edge.
export function fallLine(data, point, heading = [0, 1]) {
  const { meta } = data;
  const mpp = meta.metersPerPixel;
  const d = 20 / mpp, step = 10 / mpp;
  let direction = Math.hypot(...heading) ? heading.map(v => v / Math.hypot(...heading)) : [0, 1];
  const line = [point];
  for (let walked = 0; walked < PREVIEW.look; walked += 10) {
    const [x, y] = line[line.length - 1];
    const gx = heightAt(data, x - d, y) - heightAt(data, x + d, y);
    const gy = heightAt(data, x, y - d) - heightAt(data, x, y + d);
    const fall = Math.hypot(gx, gy);
    // Under 1 % (0.4 m over the 40 m between samples) the ground reads as flat; turning back means the valley floor.
    if (fall > 0.4) {
      const down = [gx / fall, gy / fall];
      if (line.length > 1 && down[0] * direction[0] + down[1] * direction[1] < 0) break;
      direction = down;
    }
    const next = [x + direction[0] * step, y + direction[1] * step];
    if (next[0] < 0 || next[1] < 0 || next[0] > meta.width || next[1] > meta.height) break;
    line.push(next);
  }
  if (line.length < 2) line.push([point[0] + direction[0] * step, point[1] + direction[1] * step]);
  const look = polylineLength(line) * mpp;
  return { eye: point, target: line[line.length - 1], lookM: look };
}

// The point of a line nearest `point`, its distance, and the index of the vertex that follows it.
export function nearestOnLine(line, point) {
  let best = { distance: Infinity, near: line[0], index: 1 };
  for (let i = 1; i < line.length; i++) {
    const [ax, ay] = line[i - 1], [bx, by] = line[i];
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((point[0] - ax) * dx + (point[1] - ay) * dy) / (dx * dx + dy * dy || 1)));
    const near = [ax + t * dx, ay + t * dy];
    const distance = Math.hypot(near[0] - point[0], near[1] - point[1]);
    if (distance < best.distance) best = { distance, near, index: i };
  }
  return best;
}

// Where to stand and look from a point the visitor picked, in grid pixels. On a run (`run`, a line) the look follows its
// centre line down from the point nearest the pick, kept beside it as far as the pick is; elsewhere, on an area run or
// near a run's bottom or where it climbs it follows the fall line. `heading` is the way the camera faces, for flat ground.
export function previewFrom(data, point, run, heading) {
  const mpp = data.meta.metersPerPixel;
  if (run && !run.area && run.points?.length >= 2) {
    const line = downhillLine(data, run.points);
    const { near, index } = nearestOnLine(line, point);
    const rest = [near, ...line.slice(index)].filter((p, i, all) => !i || p[0] !== all[i - 1][0] || p[1] !== all[i - 1][1]);
    if (polylineLength(rest) * mpp >= 20) {
      const { target, lookM } = lookDown(rest, near, mpp);
      // Where the run climbs over a bump, the look follows the fall line instead.
      if (heightAt(data, ...target) < heightAt(data, ...near) + 2) {
        return { eye: point, target: [target[0] + point[0] - near[0], target[1] + point[1] - near[1]], lookM };
      }
    }
  }
  return fallLine(data, point, heading);
}

// How far below the horizon the preview camera looks, in radians, from its eye height and the ground ahead as
// [distance, height] pairs out to the target, the last pair. On an even slope it looks at the target. Where the run rolls
// over and hides the target it looks just below the rollover, which then sits a third of the way down the view, so the
// view shows the run dropping away rather than the snow at the visitor's feet. Never less than about 3 degrees down.
export function previewPitch(eye, ground) {
  const down = ([distance, height]) => Math.atan2(eye - height, distance);
  const toTarget = down(ground[ground.length - 1]);
  const rollover = Math.min(...ground.map(down));
  return Math.max(Math.atan(0.05), Math.min(toTarget, rollover + PREVIEW.belowRollover * Math.PI / 180));
}

function pointToPolylineDistance(x, y, points) {
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1], [bx, by] = points[i];
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
    if (d < best) best = d;
  }
  return best;
}

export function nearestFeature(meta, x, y, maxRunDistance, maxLiftDistance = maxRunDistance * 0.65) {
  let bestNamed = null;
  let bestNamedDist = Infinity;
  let bestUnnamed = null;
  let bestUnnamedDist = Infinity;
  // Check line runs first; named runs take priority over unnamed short connectors within hit range.
  meta.runs.forEach((run, index) => {
    if (run.area) return;
    const d = pointToPolylineDistance(x, y, run.points);
    if (d >= maxRunDistance) return;
    if (run.name || run.name_en) {
      if (d < bestNamedDist) { bestNamedDist = d; bestNamed = { kind: 'run', index }; }
    } else if (d < bestUnnamedDist) {
      bestUnnamedDist = d;
      bestUnnamed = { kind: 'run', index };
    }
  });
  // Lifts win only when pointer is closer to the lift cable than to a named run (or no named run hit).
  meta.lifts.forEach((lift, index) => {
    const d = pointToPolylineDistance(x, y, lift.points);
    if (d < maxLiftDistance && d < bestNamedDist * 0.85) { bestNamedDist = d; bestNamed = { kind: 'lift', index }; }
  });
  // Inside an outline the run wins over a lift passing overhead, unless the pointer is right on the cable.
  const outlined = meta.runs.findIndex(run => run.outline && pointInRings(x, y, run.outline));
  if (outlined >= 0 && !(bestNamed?.kind === 'lift' && bestNamedDist < maxLiftDistance * 0.35)) return { kind: 'run', index: outlined };
  if (bestNamed) return bestNamed;
  // Area polygons: pick the smallest containing named polygon first, then fall back to unnamed connectors.
  let bestArea = Infinity;
  meta.runs.forEach((run, index) => {
    if (!run.area || run.points.length < 3 || !(run.name || run.name_en)) return;
    if (pointInPolygon(x, y, run.points)) {
      const area = polygonArea(run.points);
      if (area < bestArea) { bestArea = area; bestNamed = { kind: 'run', index }; }
    }
  });
  if (bestNamed) return bestNamed;
  if (bestUnnamed) return bestUnnamed;
  meta.runs.forEach((run, index) => {
    if (!run.area || run.points.length < 3) return;
    const d = pointToPolylineDistance(x, y, run.points);
    if (d < maxRunDistance && d < bestNamedDist) { bestNamedDist = d; bestNamed = { kind: 'run', index }; }
  });
  return bestNamed;
}

// --- SVG ------------------------------------------------------------------------------------------------

// The official name wins in Korean, since OSM often names Korean runs in English ("Alpha" for 알파).
function runLabel(run, language, match) {
  if (language === 'en') return run.name_en || (/[a-z]/i.test(run.name || '') ? run.name : '') || match?.name || run.name || run.ref || '';
  if (match?.merged) return match.label || run.name || match.name;
  return match?.name || run.name || run.name_en || (run.ref ? `${run.ref}번` : '');
}

function liftLabel(lift, language, match) {
  if (language === 'en') return lift.name_en || (/[a-z]/i.test(lift.name || '') ? lift.name : '') || match?.name || lift.name || '';
  return match?.name || lift.name || lift.name_en || '';
}

// Labels in order of importance: one per run name on its longest run, then the lifts, the ski houses and summits, and
// the larger parking lots. `spots` lists the places to try, best first, and `weight` is the feature's length in pixels.
function mapLabels(meta, matches, liftMatches, language, osmNames) {
  const longest = new Map();
  meta.runs.forEach((run, i) => {
    const label = osmNames ? runLabel(run, language, matches[i]) : matches[i]?.name;
    if (!label) return;
    const weight = run.area ? Math.sqrt(polygonArea(run.points)) : polylineLength(run.points);
    // A run that never opened is labelled like a retired one.
    const retired = Boolean(run.retired || run.unopened);
    // A name shared by a run in use and a retired one goes on the one in use.
    const kept = longest.get(label);
    if (kept && (kept.retired !== retired ? retired : kept.weight >= weight)) return;
    const spots = run.area ? [polygonCentroid(run.points)] : [0.5, 0.35, 0.65, 0.2, 0.8].map(t => pointAlong(run.points, t));
    longest.set(label, { kind: 'run', label, weight, spots, retired, closed: !retired && Boolean(matches[i] && !matches[i].open) });
  });
  const lifts = meta.lifts.map((lift, i) => ({
    kind: 'lift', label: liftLabel(lift, language, liftMatches[i]), weight: polylineLength(lift.points),
    spots: [0.5, 0.3, 0.7, 0.9, 0.1].map(t => pointAlong(lift.points, t)), retired: Boolean(lift.retired),
    closed: !lift.retired && Boolean(liftMatches[i] && !liftMatches[i].open),
  })).filter(({ label }) => label);
  // Retired runs and lifts get a spot only after the ones in use.
  const byWeight = (x, y) => x.retired - y.retired || y.weight - x.weight;
  const places = (meta.places || []).map(place => ({ kind: 'place', label: (language === 'en' && place.name_en) || place.name, spots: place.points }));
  const parking = (meta.parking || []).filter(({ points }) => polygonArea(points) * meta.metersPerPixel ** 2 > PARKING_LABEL_M2)
    .map(({ points }) => ({ kind: 'parking', label: 'P', spots: [polygonCentroid(points)] }));
  return [...[...longest.values()].sort(byWeight), ...lifts.sort(byWeight), ...places, ...parking];
}

const LABEL_COLORS = { lift: '#5b3a8c', place: '#7a4a1c', parking: '#1f5fbf' };

const overlaps = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];

// Builds the map as an SVG string in heightmap pixel units, cropped to meta.focus. `matches` comes from matchRuns.
// `size` sets the intrinsic pixel size, so the SVG rasterizes sharply when drawn into a large texture.
// Widths are in metres (divided by the grid's metres per pixel), so every zoom level draws runs alike.
// Open runs are bold; closed runs keep their difficulty colour but fade and dash. Retired runs and lifts, closed for good,
// draw in RETIRED_COLOR under the rest, whatever the day's status says; runs that never opened draw so too, but dashed and
// fainter. The 3D view leaves out the buildings, since they stand on the terrain there.
export function buildSvg(meta, matches, { language = 'ko', labels = true, size, osmNames = true, liftMatches = [], buildings = true, snow = 1, water = 1 } = {}) {
  const scale = drawingScale(meta);
  const m = metres => metres * scale / meta.metersPerPixel;
  const [left, top, right, bottom] = meta.focus || [0, 0, meta.width, meta.height];
  const [width, height] = size || [right - left, bottom - top];
  const parts = [`<svg xmlns="${SVG_NS}" viewBox="${left} ${top} ${right - left} ${bottom - top}" width="${width}" height="${height}">`];
  // `water` thins the ponds where the 3D view puts mirrors on them.
  for (const { points } of meta.water || []) parts.push(`<path d="${pathData(points, true)}" fill="#8fc1e3" fill-opacity="${water}"/>`);
  for (const { points } of meta.parking || []) parts.push(`<path d="${pathData(points, true)}" fill="#aab4c4" stroke="#7d8aa0" stroke-width="${m(2)}"/>`);
  for (const [colour, extra] of [['#8d949e', 4], ['#f7f7f5', 0]]) {
    for (const { points, minor } of meta.roads || []) parts.push(`<path d="${pathData(points)}" fill="none" stroke="${colour}" stroke-width="${m((minor ? 5 : 8) + extra)}" stroke-linecap="round" stroke-linejoin="round"/>`);
  }
  const runs = meta.runs.map((run, i) => {
    const difficulty = resolveDifficulty(run, matches[i]);
    if (run.unopened) return { run, rings: runRings(run, meta.metersPerPixel), color: RETIRED_COLOR, state: 'unopened' };
    if (run.retired) return { run, rings: runRings(run, meta.metersPerPixel), color: RETIRED_COLOR, state: 'retired' };
    return { run, rings: runRings(run, meta.metersPerPixel), color: difficulty ? DIFFICULTY_COLORS[difficulty] : UNKNOWN_COLOR, state: matches[i] ? (matches[i].open ? 'open' : 'closed') : 'unknown' };
  });
  // Retired and never opened, then closed runs first so open ones draw on top where they share a trail.
  const layer = { unopened: 0, retired: 0, closed: 1, unknown: 2, open: 2 };
  runs.sort((a, b) => layer[a.state] - layer[b.state]);

  for (const { run, rings, color, state } of runs) {
    if (!rings) continue;
    if (state === 'unopened') {
      parts.push(`<path d="${ringsPath(rings)}" fill="${color}" fill-rule="evenodd" fill-opacity="0.12" stroke="#fff" stroke-opacity="0.35" stroke-width="${m(8)}" stroke-linejoin="round"/>`);
      parts.push(`<path d="${ringsPath(rings)}" fill="none" stroke="${color}" stroke-opacity="0.85" stroke-width="${m(4)}" stroke-linejoin="round" stroke-dasharray="${m(18)} ${m(12)}"/>`);
      if (!run.area) parts.push(`<path d="${pathData(run.points)}" fill="none" stroke="${color}" stroke-opacity="0.6" stroke-width="${m(4)}" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="${m(24)} ${m(18)}"/>`);
      continue;
    }
    if (state === 'retired') {
      parts.push(`<path d="${ringsPath(rings)}" fill="${color}" fill-rule="evenodd" fill-opacity="0.22" stroke="#fff" stroke-opacity="0.45" stroke-width="${m(8)}" stroke-linejoin="round"/>`);
      parts.push(`<path d="${ringsPath(rings)}" fill="none" stroke="${color}" stroke-width="${m(4)}" stroke-linejoin="round"/>`);
      if (!run.area) parts.push(`<path d="${pathData(run.points)}" fill="none" stroke="${color}" stroke-opacity="0.8" stroke-width="${m(5)}" stroke-linecap="round" stroke-linejoin="round"/>`);
      continue;
    }
    const closed = state === 'closed';
    // `snow` thins the white of the run areas where the 3D terrain shader lays its own snow under them.
    if (snow > 0) parts.push(`<path d="${ringsPath(rings)}" fill="#fff" fill-rule="evenodd" fill-opacity="${(closed ? 0.6 : 1) * snow}" stroke="#fff" stroke-opacity="${(closed ? 0.6 : 1) * snow}" stroke-width="${m(9)}" stroke-linejoin="round"/>`);
    parts.push(`<path d="${ringsPath(rings)}" fill="${color}" fill-rule="evenodd" fill-opacity="${closed ? 0.06 : 0.16}" stroke="${color}" stroke-opacity="${closed ? 0.7 : 1}" stroke-width="${m(closed ? 4 : 6)}" stroke-linejoin="round"${closed ? ` stroke-dasharray="${m(24)} ${m(16)}"` : ''}/>`);
    if (!run.area) parts.push(`<path d="${pathData(run.points)}" fill="none" stroke="${color}" stroke-opacity="${closed ? 0.4 : 0.9}" stroke-width="${m(closed ? 5 : 7)}" stroke-linecap="round" stroke-linejoin="round"${closed ? ` stroke-dasharray="${m(32)} ${m(22)}"` : ''}/>`);
  }
  for (const { run, rings, color, state } of runs) {
    if (rings || run.area) continue;
    const strokeWidth = { open: 26, unknown: 20, closed: 14, retired: 16, unopened: 14 }[state];
    const dashed = state === 'closed' || state === 'unopened';
    parts.push(`<path d="${pathData(run.points)}" fill="none" stroke="#fff" stroke-opacity="${{ closed: 0.5, retired: 0.6, unopened: 0.45 }[state] ?? 0.9}" stroke-width="${m(strokeWidth + 14)}" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${pathData(run.points)}" fill="none" stroke="${color}" stroke-opacity="${{ closed: 0.55, unopened: 0.7 }[state] ?? 1}" stroke-width="${m(strokeWidth)}" stroke-linecap="round" stroke-linejoin="round"${dashed ? ` stroke-dasharray="${m(40)} ${m(28)}"` : ''}/>`);
  }
  if (buildings) {
    for (const { points } of meta.buildings || []) parts.push(`<path d="${pathData(points, true)}" fill="#b98d62" stroke="#75522f" stroke-width="${m(2)}" stroke-linejoin="round"/>`);
  }
  meta.lifts.forEach((lift, i) => {
    const closed = !lift.retired && liftMatches[i] && !liftMatches[i].open;
    const opacity = closed ? '0.45' : '1';
    const color = lift.retired ? RETIRED_COLOR : '#202124';
    parts.push(`<path d="${pathData(lift.points)}" fill="none" stroke="#fff" stroke-opacity="${closed ? 0.4 : 0.8}" stroke-width="${m(13)}"/>`);
    parts.push(`<path d="${pathData(lift.points)}" fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="${m(6)}" stroke-dasharray="${m(30)} ${m(14)}"/>`);
    for (const [x, y] of [lift.points[0], lift.points[lift.points.length - 1]]) {
      parts.push(`<circle cx="${x}" cy="${y}" r="${m(12)}" fill="${color}" fill-opacity="${opacity}" stroke="#fff" stroke-opacity="${opacity}" stroke-width="${m(5)}"/>`);
    }
  });
  if (labels) {
    // Text height scales with the resort so small ski areas do not drown in labels.
    const extent = Math.max(right - left, bottom - top) * meta.metersPerPixel;
    const runFont = Math.min(65, extent / 50) / meta.metersPerPixel;
    const placed = [];
    for (const { kind, label, spots, closed, retired } of mapLabels(meta, matches, liftMatches, language, osmNames)) {
      const font = kind === 'run' ? runFont : runFont * 0.8;
      const half = [...label].reduce((sum, c) => sum + (c.charCodeAt(0) > 0x2e80 ? 1 : 0.62), 0) * font / 2;
      const spot = spots.filter(([x, y]) => x > left && x < right && y > top && y < bottom).map(([x, y]) => [Math.min(Math.max(x, left + half), right - half), y])
        .find(([x, y]) => !placed.some(box => overlaps([x - half, y - font * 0.6, x + half, y + font * 0.6], box)));
      if (!spot) continue;
      const [x, y] = spot;
      placed.push([x - half, y - font * 0.6, x + half, y + font * 0.6]);
      const escaped = label.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
      const fill = retired ? RETIRED_LABEL_COLOR : LABEL_COLORS[kind] || (closed ? '#4b535e' : '#111');
      parts.push(`<text x="${x.toFixed(2)}" y="${(y + font * 0.35).toFixed(2)}" font-size="${font.toFixed(2)}" font-weight="700" text-anchor="middle" fill="${fill}" stroke="#fff" stroke-width="${(font * 0.24).toFixed(2)}" stroke-linejoin="round" paint-order="stroke" font-family="Pretendard Variable, Pretendard, Apple SD Gothic Neo, Noto Sans KR, sans-serif">${escaped}</text>`);
    }
  }
  parts.push('</svg>');
  return parts.join('');
}

// The run preview's minimap: runs and lifts over the focus area, in heightmap pixel units like buildSvg. Strokes keep
// their screen width however small the map is drawn.
export function minimapSvg(meta, matches = [], liftMatches = []) {
  const [left, top, right, bottom] = meta.focus || [0, 0, meta.width, meta.height];
  const thin = 'vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"';
  const parts = [`<svg xmlns="${SVG_NS}" viewBox="${left} ${top} ${right - left} ${bottom - top}" preserveAspectRatio="none" aria-hidden="true">`];
  const runs = meta.runs.map((run, i) => ({
    run, rings: runRings(run, meta.metersPerPixel), closed: !run.retired && Boolean(matches[i] && !matches[i].open), muted: Boolean(run.retired || run.unopened),
    color: run.retired || run.unopened ? RETIRED_COLOR : DIFFICULTY_COLORS[resolveDifficulty(run, matches[i])] || UNKNOWN_COLOR,
  }));
  // Retired and never opened runs first, so the ones in use draw over them.
  runs.sort((a, b) => b.muted - a.muted);
  const dash = run => (run.unopened ? ' stroke-dasharray="3 2"' : '');
  for (const { run, rings, color, closed } of runs) {
    if (rings) parts.push(`<path d="${ringsPath(rings)}" fill="#fff" fill-opacity="${closed || run.unopened ? 0.45 : 0.8}" fill-rule="evenodd" stroke="${color}" stroke-width="1"${dash(run)} ${thin}/>`);
  }
  for (const { run, rings, color, closed } of runs) {
    if (run.area) continue;
    if (!rings) parts.push(`<path d="${pathData(run.points)}" fill="none" stroke="#fff" stroke-opacity="0.85" stroke-width="3.5" ${thin}/>`);
    parts.push(`<path d="${pathData(run.points)}" fill="none" stroke="${color}" stroke-opacity="${closed || run.unopened ? 0.5 : 1}" stroke-width="${rings ? 1.2 : 2}"${dash(run)} ${thin}/>`);
  }
  meta.lifts.forEach((lift, i) => {
    const closed = !lift.retired && liftMatches[i] && !liftMatches[i].open;
    parts.push(`<path d="${pathData(lift.points)}" fill="none" stroke="${lift.retired ? RETIRED_COLOR : '#202124'}" stroke-opacity="${closed ? 0.45 : 0.9}" stroke-width="1" ${thin}/>`);
  });
  parts.push('</svg>');
  return parts.join('');
}

// Where a 3D camera stands on the minimap, as fractions of the focus area from its top left, and which way it looks, in
// degrees clockwise from the map's top (north). `camera` and `target` are world points: x east and z south, in metres
// from the grid's centre.
export function minimapPose(meta, focus, camera, target) {
  const mpp = meta.metersPerPixel;
  const [x, y] = [camera.x / mpp + meta.width / 2, camera.z / mpp + meta.height / 2];
  return {
    left: (x - focus[0]) / (focus[2] - focus[0]),
    top: (y - focus[1]) / (focus[3] - focus[1]),
    heading: (Math.atan2(target.x - camera.x, camera.z - target.z) * 180 / Math.PI + 360) % 360,
  };
}

// The grid point under a spot on the minimap, given as fractions of its width and height as in minimapPose.
export function minimapPoint(focus, left, top) {
  return [focus[0] + left * (focus[2] - focus[0]), focus[1] + top * (focus[3] - focus[1])];
}

// --- relief -----------------------------------------------------------------------------------------------

// Shaded relief in forest green, so the white runs stand out, lit from the north-west like printed trail maps. `fade` is the width in
// grid pixels of the rim that turns transparent, so the 3D terrain melts into the sky instead of ending in a cliff. `snow`
// shades it as snow instead: softer, with bluish shadows.
function reliefCanvas(data, scale, dark, [left, top, right, bottom] = [0, 0, data.meta.width, data.meta.height], fade = 0, snow = false) {
  const { meta } = data;
  const width = Math.round((right - left) * scale);
  const height = Math.round((bottom - top) * scale);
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
      const x = left + (px + 0.5) / scale, y = top + (py + 0.5) / scale;
      const step = 1 / scale;
      const dzdx = (heightAt(data, x + step, y) - heightAt(data, x - step, y)) / (2 * cell);
      const dzdy = (heightAt(data, x, y + step) - heightAt(data, x, y - step)) / (2 * cell);
      const nx = -dzdx * EXAGGERATION, ny = -dzdy * EXAGGERATION, nz = 1;
      const norm = Math.hypot(nx, ny, nz);
      const shade = Math.max(0, (nx * light[0] + ny * light[1] + nz * light[2]) / norm);
      const t = (heightAt(data, x, y) - low) / span;
      // A fine grain makes the green read as woods.
      const grain = Math.sin(px * 12.9898 + py * 78.233) * 43758.5453;
      const i = (py * width + px) * 4;
      if (snow) {
        const base = dark ? SNOW_DARK : SNOW_LIGHT;
        const k = (0.78 + 0.32 * shade) * (0.98 + 0.04 * (grain - Math.floor(grain)));
        image.data[i] = Math.min(255, base[0] * k);
        image.data[i + 1] = Math.min(255, base[1] * k);
        image.data[i + 2] = Math.min(255, base[2] * (k + 0.25 * Math.max(0, 1 - k)));
      } else {
        const base = dark ? [44 + 18 * t, 78 + 14 * t, 52 + 18 * t] : [92 + 26 * t, 140 + 14 * t, 78 + 26 * t];
        const k = (0.45 + 0.75 * shade) * (0.93 + 0.14 * (grain - Math.floor(grain)));
        image.data[i] = Math.min(255, base[0] * k);
        image.data[i + 1] = Math.min(255, base[1] * k);
        image.data[i + 2] = Math.min(255, base[2] * k);
      }
      image.data[i + 3] = fade ? 255 * Math.min(1, Math.max(0, Math.min(x - 1, y - 1, meta.width - x - 1, meta.height - y - 1) / fade)) : 255;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

// The run preview's ground, the size of reliefCanvas's: snow on the runs and lifts and some way around them, thinning out
// into woods frosted white, so standing on a run looks like a winter day on the slopes.
function snowCanvas(data, scale, dark, fade = 0) {
  const { meta } = data;
  const ground = reliefCanvas(data, scale, dark, undefined, fade);
  const snow = reliefCanvas(data, scale, dark, undefined, fade, true);
  const context = ground.getContext('2d');
  context.globalCompositeOperation = 'source-atop';
  context.globalAlpha = SNOW_FROST;
  context.drawImage(snow, 0, 0);
  // Drawn at one pixel a grid pixel and stretched, so the edge stays soft where the canvas has no blur filter.
  const shrink = Math.min(1, 1 / scale);
  const mask = snowMaskCanvas(meta, Math.ceil(ground.width * shrink), Math.ceil(ground.height * shrink), scale * shrink);
  const snowContext = snow.getContext('2d');
  snowContext.globalCompositeOperation = 'destination-in';
  snowContext.drawImage(mask, 0, 0, snow.width, snow.height);
  context.globalAlpha = 1;
  context.drawImage(snow, 0, 0);
  return ground;
}

// White on the runs in use, exactly within their traced outlines (runs without one get a band 25 m wide), at `scale`
// canvas pixels a grid pixel: the 3D terrain shader lays its snow there. Retired and never opened runs stay bare.
function runSnowCanvas(meta, width, height, scale) {
  const mask = document.createElement('canvas');
  mask.width = width;
  mask.height = height;
  const drawing = mask.getContext('2d');
  const m = metres => metres / meta.metersPerPixel;
  // The shader reads the red channel, so the canvas starts black: on a transparent one the blurred rim keeps full white
  // and only its alpha fades, which made every pixel the blur touched count as snow.
  drawing.fillStyle = '#000';
  drawing.fillRect(0, 0, width, height);
  drawing.filter = `blur(${m(RUN_SNOW_EDGE) * scale}px)`;
  drawing.setTransform(scale, 0, 0, scale, 0, 0);
  drawing.lineCap = drawing.lineJoin = 'round';
  drawing.fillStyle = drawing.strokeStyle = '#fff';
  for (const run of meta.runs) {
    if (run.retired || run.unopened) continue;
    const rings = runRings(run, meta.metersPerPixel);
    if (rings) drawing.fill(new Path2D(ringsPath(rings)), 'evenodd');
    else {
      drawing.lineWidth = m(25);
      drawing.stroke(new Path2D(pathData(run.points)));
    }
  }
  return mask;
}

// White where the run preview's snow lies (see SNOW_AROUND), on a canvas of the given size at `scale` canvas pixels a
// grid pixel; the 3D terrain shader reads it as its snow cover too.
function snowMaskCanvas(meta, width, height, scale) {
  const mask = document.createElement('canvas');
  mask.width = width;
  mask.height = height;
  const drawing = mask.getContext('2d');
  const m = metres => metres / meta.metersPerPixel;
  drawing.filter = `blur(${m(SNOW_AROUND.blur) * scale}px)`;
  drawing.setTransform(scale, 0, 0, scale, 0, 0);
  drawing.lineCap = drawing.lineJoin = 'round';
  drawing.fillStyle = drawing.strokeStyle = '#fff';
  for (const run of meta.runs) {
    const rings = runRings(run, meta.metersPerPixel);
    if (rings) {
      const outline = new Path2D(ringsPath(rings));
      drawing.fill(outline, 'evenodd');
      drawing.lineWidth = m(SNOW_AROUND.outline * 2);
      drawing.stroke(outline);
    }
    if (!run.area) {
      drawing.lineWidth = m(SNOW_AROUND.line * 2);
      drawing.stroke(new Path2D(pathData(run.points)));
    }
  }
  drawing.lineWidth = m(SNOW_AROUND.lift * 2);
  for (const lift of meta.lifts) drawing.stroke(new Path2D(pathData(lift.points)));
  return mask;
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
// What the 3D view needs besides the map data. Repeated calls share the modules and the images.
const loadScene = (id, base) => Promise.all([import(THREE_URL), import(ORBIT_URL), loadRenderAddons(), loadGround(id, base)]);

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

// Mounts the viewer in `container`, which it owns: destroy() empties it. Options: id, status (this resort's
// slope-status entry), aliases, title (the resort's name), language, dark, text (localized strings), base (URL prefix for maps/) and signal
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
  let version = 0;
  let selected = null;
  let previewButton = null;   // The info card's run preview, shown in 3D only.
  let hovered = null;
  let location = null;
  let stopLocating = null;
  let following = false;   // GPS mode: the 3D camera rides behind the visitor.
  let course = null;
  let compass = null;
  let onBookmarks = null;
  // Listeners on the document, such as the sources popover's, end with the viewer.
  const listeners = new AbortController();

  const teardown = () => {
    if (destroyed) return;
    destroyed = true;
    ticket++;
    stopLocating?.();
    setFollowing(false);
    removeEventListener(BOOKMARKS_CHANGED, onBookmarks);
    listeners.abort();
    view?.destroy();
    view = null;
    container.replaceChildren();
  };
  if (signal?.aborted) return null;
  signal?.addEventListener('abort', teardown, { once: true });

  // Three.js and the imagery start downloading along with the map data, not after it.
  if (webglAvailable()) loadScene(id, base).catch(() => {});
  const data = await loadMap(id, base);
  if (destroyed) return null;
  const { meta } = data;
  const focus = meta.focus || [0, 0, meta.width, meta.height];

  const viewport = document.createElement('div');
  viewport.className = 'slope-map-viewport';
  const stage = document.createElement('div');
  stage.className = 'slope-map-stage';
  const toolbar = document.createElement('div');
  toolbar.className = 'slope-map-toolbar';
  const tooltip = document.createElement('div');
  tooltip.className = 'slope-map-tooltip';
  tooltip.hidden = true;
  const infoCard = document.createElement('div');
  infoCard.className = 'slope-map-info';
  infoCard.hidden = true;
  const legend = document.createElement('div');
  legend.className = 'slope-map-legend';
  // Sources and licences open from an info button in the corner instead of covering the map.
  const creditButton = document.createElement('button');
  creditButton.type = 'button';
  creditButton.className = 'slope-map-credit-toggle';
  creditButton.setAttribute('aria-label', text.credits || '출처 및 라이선스');
  creditButton.setAttribute('aria-expanded', 'false');
  creditButton.innerHTML = '<i class="bi bi-info-circle" aria-hidden="true"></i>';
  const credit = document.createElement('div');
  credit.className = 'slope-map-credit';
  credit.id = `slope-map-credit-${id}`;
  credit.hidden = true;
  credit.setAttribute('role', 'dialog');
  credit.setAttribute('aria-label', text.credits || '출처 및 라이선스');
  creditButton.setAttribute('aria-controls', credit.id);
  const creditList = document.createElement('ul');
  for (const line of meta.attribution.split(' | ')) {
    const item = document.createElement('li');
    // Links stay links: EOX's licence asks for them in online use.
    for (const part of line.split(/(https?:\/\/[^\s)]+)/)) {
      if (!/^https?:\/\//.test(part)) { item.append(part); continue; }
      const link = document.createElement('a');
      link.href = part;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = part.replace(/^https?:\/\//, '');
      item.append(link);
    }
    creditList.append(item);
  }
  credit.append(creditList);
  const showCredit = open => {
    credit.hidden = !open;
    creditButton.setAttribute('aria-expanded', String(open));
  };
  creditButton.addEventListener('click', () => showCredit(credit.hidden));
  document.addEventListener('pointerdown', event => {
    if (!credit.hidden && !credit.contains(event.target) && !creditButton.contains(event.target)) showCredit(false);
  }, { signal: listeners.signal });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !credit.hidden) { showCredit(false); creditButton.focus(); }
  }, { signal: listeners.signal });
  const footer = document.createElement('div');
  footer.className = 'slope-map-footer';
  footer.append(legend, creditButton, credit);
  viewport.append(stage, toolbar, tooltip, infoCard, footer);
  container.replaceChildren(viewport);

  const can3d = webglAvailable();
  let mode = can3d ? '3d' : '2d';
  let matches = matchRuns(meta, status, aliases);
  let liftMatches = matchLifts(meta, status, aliases);

  const difficultyLabel = diff => ({
    novice: text.easy || '초급',
    easy: text.easy || '초급',
    intermediate: text.intermediate || '중급',
    advanced: text.advanced || '상급',
    expert: text.expert || '최상급',
    freeride: text.expert || '파크',
    extreme: text.expert || '최상급',
  })[diff] || '';

  function describeFeature(hit) {
    if (!hit) return null;
    const phase = currentOperatingPhase(status);
    const inGrooming = phase?.kind === 'grooming';
    if (hit.kind === 'lift') {
      const lift = meta.lifts[hit.index];
      const match = liftMatches[hit.index];
      const name = liftLabel(lift, language, match) || text.unnamedLift || '리프트';
      const liftType = text.liftTypes?.[lift.type] || lift.type || '';
      const stateKind = lift.retired ? 'retired' : match ? (match.open ? (inGrooming ? 'grooming' : 'open') : 'closed') : null;
      return { kind: 'lift', feature: lift, match, name, badge: liftType, color: lift.retired ? RETIRED_COLOR : '#202124', stateKind, metrics: featureMetrics(data, lift) };
    }
    const run = meta.runs[hit.index];
    const match = matches[hit.index];
    const name = (match?.merged ? match.name : osmNames ? runLabel(run, language, match) : match?.name) || text.unnamed || '연결 코스';
    const diff = resolveDifficulty(run, match);
    const badge = language === 'en' ? (difficultyLabel(diff) || match?.level || '') : (match?.level || difficultyLabel(diff));
    const color = run.retired || run.unopened ? RETIRED_COLOR : diff ? DIFFICULTY_COLORS[diff] : UNKNOWN_COLOR;
    const isGrooming = Boolean(match?.grooming || (inGrooming && match?.open));
    const stateKind = run.unopened ? 'unopened' : run.retired ? 'retired' : match ? (isGrooming ? 'grooming' : match.open ? 'open' : 'closed') : null;
    return { kind: 'run', feature: run, match, name, badge, color, stateKind, metrics: featureMetrics(data, run) };
  }

  function stateLabel(stateKind) {
    if (stateKind === 'grooming') return text.grooming || '정설 중';
    if (stateKind === 'open') return text.open || '운영 중';
    if (stateKind === 'closed') return text.closed || '미운영';
    if (stateKind === 'retired') return text.retired || '영구 폐쇄';
    if (stateKind === 'unopened') return text.unopened || '미개장';
    return '';
  }

  function formatSessionsText(match) {
    if (!match?.sessions) return '';
    const hours = status?.hours || {};
    const names = text.sessions || { dawn: '새벽', day: '주간', night: '야간', late: '심야' };
    return SLOPE_SESSIONS.filter(key => match.sessions[key]).map(key => {
      const label = names[key] || key;
      return hours[key] ? `${label} ${hours[key]}` : label;
    }).join(', ');
  }

  function renderLegend() {
    const item = (label, className, background) => {
      const node = document.createElement('span');
      const swatch = document.createElement('i');
      if (className) swatch.className = className;
      if (background) swatch.style.background = background;
      node.append(swatch, label);
      return node;
    };
    // At a resort closed for good every run is retired, so the difficulty colours have nothing to explain.
    const inUse = meta.runs.some(run => !run.retired && !run.unopened);
    const items = [['easy', text.easy || '초급'], ['intermediate', text.intermediate || '중급'], ['advanced', text.advanced || '상급'], ['expert', text.expert || '최상급']];
    legend.replaceChildren(...(inUse ? items.map(([key, label]) => item(label, '', DIFFICULTY_COLORS[key])) : []));
    if (matches.some((match, i) => match && !meta.runs[i].retired)) legend.append(item(text.closed || '미운영', 'is-closed'));
    if (meta.runs.some(run => run.retired) || meta.lifts.some(lift => lift.retired)) legend.append(item(text.retired || '영구 폐쇄', 'is-retired', RETIRED_COLOR));
    if (meta.runs.some(run => run.unopened)) legend.append(item(text.unopened || '미개장', 'is-unopened'));
  }

  function sameHit(a, b) {
    return a?.kind === b?.kind && a?.index === b?.index;
  }

  // Heading, opening hours and measurements of a run or lift, shared by the hover popover and the pinned card.
  function featureDetails(info) {
    const node = (tag, className, content) => {
      const el = document.createElement(tag);
      el.className = className;
      if (content) el.textContent = content;
      return el;
    };
    const head = node('div', 'slope-map-info-head');
    const titleWrap = node('div', 'slope-map-info-title-wrap');
    const swatch = node('span', 'slope-map-info-swatch');
    swatch.style.backgroundColor = info.color;
    titleWrap.append(swatch, node('strong', 'slope-map-info-name', info.name));
    if (info.badge) titleWrap.append(node('span', 'slope-map-info-badge', info.badge));
    if (info.stateKind) titleWrap.append(node('span', `slope-map-info-state is-${info.stateKind}`, stateLabel(info.stateKind)));
    head.append(titleWrap);

    const parts = [head];
    const { lengthM, minM, maxM, dropM, gradeDeg, gradePct } = info.metrics || {};
    // Official figures win over the ones measured on the map.
    const official = (info.kind === 'lift' ? info.feature.specs : info.feature.official) || {};
    const length = official.length || lengthM;
    const drop = official.vertical || dropM;
    const number = value => (typeof value === 'number' ? value.toLocaleString() : value);
    const stats = [];
    if (drop > 0) stats.push([text.drop || '표고차', `${number(drop)}m`]);
    if (dropM > 0) stats.push([text.elevation || '표고', `${number(minM)}~${number(maxM)}m`]);
    if (length > 0) stats.push([text.length || '길이', `${number(length)}m`]);
    if (info.kind === 'run') {
      if (official.width) stats.push([text.width || '폭', `${official.width}m`]);
      if (official.angle) stats.push([text.grade || '평균 경사', `${official.angle}°`]);
      else if (gradeDeg > 0) stats.push([text.grade || '평균 경사', `${gradeDeg}° (${gradePct}%)`]);
      if (official.maxAngle) stats.push([text.maxGrade || '최대 경사', `${official.maxAngle}°`]);
    } else {
      if (official.seats) stats.push([text.seats || '탑승 인원', (text.seatsValue || '{n}인승').replace('{n}', official.seats)]);
      if (official.speed) stats.push([text.speed || '속도', `${official.speed}m/s`]);
      if (official.capacity) stats.push([text.capacity || '수송 능력', (text.capacityValue || '시간당 {n}명').replace('{n}', number(official.capacity))]);
      if (typeof official.detachable === 'boolean') stats.push([text.grip || '방식', official.detachable ? text.detachable || '자동식' : text.fixedGrip || '고정식']);
      if (official.maker) stats.push([text.maker || '제조사', official.maker]);
      if (official.year) stats.push([text.year || '설치', String(official.year)]);
    }
    if (stats.length) {
      const list = node('dl', 'slope-map-info-stats');
      for (const [label, value] of stats) list.append(node('dt', '', label), node('dd', '', value));
      parts.push(list);
    }
    for (const line of [formatSessionsText(info.match), info.match?.note]) {
      if (line) parts.push(node('div', 'slope-map-info-line', line));
    }
    return parts;
  }

  function showHover(hit, clientX, clientY) {
    const changed = !sameHit(hovered, hit);
    hovered = hit;
    if (changed) view?.setHighlight?.(selected || hovered);
    if (!hit) { tooltip.hidden = true; return; }
    if (changed) tooltip.replaceChildren(...featureDetails(describeFeature(hit)));
    tooltip.hidden = false;
    // Beside the pointer so the run stays visible, flipped and clamped to stay inside the map.
    const box = viewport.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = tooltip;
    const x = clientX - box.left, y = clientY - box.top;
    const left = x + 16 + width + 8 <= box.width ? x + 16 : x - 16 - width;
    tooltip.style.left = `${Math.max(8, left)}px`;
    tooltip.style.top = `${Math.max(8, Math.min(y - height / 2, box.height - height - 8))}px`;
  }

  function showInfo(hit) {
    selected = hit;
    view?.setHighlight?.(selected || hovered);
    if (!hit) { infoCard.hidden = true; infoCard.replaceChildren(); return; }
    tooltip.hidden = true;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'slope-map-info-close';
    close.setAttribute('aria-label', 'Close');
    close.textContent = '×';
    close.addEventListener('click', () => showInfo(null));
    const [head, ...rows] = featureDetails(describeFeature(hit));
    head.append(close);
    previewButton = null;
    if (hit.kind === 'run' && runPreview(data, meta.runs[hit.index])) {
      previewButton = document.createElement('button');
      previewButton.type = 'button';
      previewButton.className = 'slope-map-info-preview';
      previewButton.innerHTML = '<i class="bi bi-person-standing" aria-hidden="true"></i>';
      previewButton.append(text.preview || '슬로프 미리보기');
      previewButton.hidden = mode !== '3d';
      previewButton.addEventListener('click', () => view?.preview?.(hit.index));
      rows.push(previewButton);
    }
    infoCard.replaceChildren(head, ...rows);
    infoCard.hidden = false;
  }

  // The runs and lifts, rasterized for the mesh over the focus area, whose vertices sit at pixel centres.
  async function overlayTexture(maxSide, snow = 1, water = 1) {
    const [width, height] = [focus[2] - focus[0], focus[3] - focus[1]];
    const scale = maxSide / Math.max(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round((width - 1) * scale);
    canvas.height = Math.round((height - 1) * scale);
    const overlay = await svgImage(buildSvg(meta, matches, { language, labels: false, buildings: false, size: [Math.round(width * scale), Math.round(height * scale)], osmNames, liftMatches, snow, water }));
    canvas.getContext('2d').drawImage(overlay, -0.5 * scale, -0.5 * scale, width * scale, height * scale);
    return canvas;
  }

  function show2d() {
    const [left, top, right, bottom] = focus;
    const [mapWidth, mapHeight] = [right - left, bottom - top];
    const relief = reliefCanvas(data, 4, dark, focus);
    relief.className = 'slope-map-relief';
    const wrapper = document.createElement('div');
    wrapper.className = 'slope-map-2d';
    wrapper.innerHTML = buildSvg(meta, matches, { language, osmNames, liftMatches });
    wrapper.prepend(relief);
    const svg = wrapper.querySelector('svg');
    svg.removeAttribute('width');
    svg.removeAttribute('height');

    const highlight = document.createElementNS(SVG_NS, 'path');
    highlight.setAttribute('class', 'slope-map-highlight');
    highlight.setAttribute('fill', 'none');
    highlight.setAttribute('stroke', '#ffd43b');
    highlight.setAttribute('stroke-linecap', 'round');
    highlight.setAttribute('stroke-linejoin', 'round');
    highlight.setAttribute('fill-rule', 'evenodd');
    highlight.style.display = 'none';
    svg.appendChild(highlight);

    const setHighlight = hit => {
      if (!hit) { highlight.style.display = 'none'; return; }
      const feat = hit.kind === 'lift' ? meta.lifts[hit.index] : meta.runs[hit.index];
      if (!feat?.points?.length) { highlight.style.display = 'none'; return; }
      const rings = hit.kind === 'run' && runRings(feat, meta.metersPerPixel);
      highlight.setAttribute('d', rings ? ringsPath(rings) : pathData(feat.points));
      highlight.setAttribute('fill', rings ? 'rgba(255, 212, 59, 0.28)' : 'none');
      highlight.setAttribute('stroke-width', String((rings ? 12 : 30) * drawingScale(meta) / meta.metersPerPixel));
      highlight.style.display = '';
    };

    const hitAt = event => {
      const box = svg.getBoundingClientRect();
      const x = left + (event.clientX - box.left) / box.width * mapWidth;
      const y = top + (event.clientY - box.top) / box.height * mapHeight;
      return nearestFeature(meta, x, y, 45 * drawingScale(meta) / meta.metersPerPixel);
    };

    wrapper.addEventListener('pointermove', event => {
      if (event.pointerType === 'touch') return;
      const hit = hitAt(event);
      wrapper.style.cursor = hit ? 'pointer' : '';
      showHover(hit, event.clientX, event.clientY);
    });
    wrapper.addEventListener('pointerleave', () => {
      wrapper.style.cursor = '';
      showHover(null, 0, 0);
    });
    wrapper.addEventListener('click', event => {
      const hit = hitAt(event);
      showInfo(sameHit(selected, hit) ? null : hit);
    });

    const marker = locationMarker();
    wrapper.append(marker);
    const setLocation = () => {
      const inside = location && location.x > left && location.x < right && location.y > top && location.y < bottom;
      marker.hidden = !inside;
      if (!inside) return;
      marker.style.left = `${(location.x - left) / mapWidth * 100}%`;
      marker.style.top = `${(location.y - top) / mapHeight * 100}%`;
    };
    setLocation();

    stage.replaceChildren(wrapper);
    stage.classList.add('is-2d');
    stage.style.aspectRatio = `${mapWidth} / ${mapHeight}`;
    const fit = () => {
      const scale = Math.min(stage.clientWidth / mapWidth, stage.clientHeight / mapHeight);
      wrapper.style.width = `${Math.floor(mapWidth * scale)}px`;
      wrapper.style.height = `${Math.floor(mapHeight * scale)}px`;
    };
    const observer = new ResizeObserver(fit);
    observer.observe(stage);
    fit();
    setHighlight(selected || hovered);
    let disposed = false;
    return {
      setHighlight,
      setLocation,
      async capture() {
        const scale = CAPTURE_SIDE / Math.max(mapWidth, mapHeight);
        const size = [Math.round(mapWidth * scale), Math.round(mapHeight * scale)];
        const canvas = document.createElement('canvas');
        [canvas.width, canvas.height] = size;
        const context = canvas.getContext('2d');
        context.drawImage(relief, 0, 0, ...size);
        context.drawImage(await svgImage(buildSvg(meta, matches, { language, size, osmNames, liftMatches })), 0, 0);
        return canvas;
      },
      async refresh() {
        if (disposed) return null;
        this.destroy();
        return show2d();
      },
      destroy() {
        disposed = true;
        observer.disconnect();
        stage.classList.remove('is-2d');
        stage.style.aspectRatio = '';
      },
    };
  }

  // Everything slow (module import, relief and SVG rasterizing) happens before any GPU object exists, so a view
  // abandoned mid-load leaves nothing to clean up. From the renderer on, setup is synchronous.
  async function show3d(isCurrent) {
    const [THREE, { OrbitControls }, addons, ground] = await loadScene(id, base);
    if (!isCurrent()) return null;

    let lowest = null, highest = null;
    for (const run of meta.runs) {
      for (const [x, y] of run.points) {
        const h = heightAt(data, x, y);
        if (!lowest || h < lowest.h) lowest = { x, y, h };
        if (!highest || h > highest.h) highest = { x, y, h };
      }
    }
    const textureSide = TEXTURE_MAX();
    // Over the photo the shader lays the snow, so the run areas keep only a trace of white.
    const overlaySnow = ground ? 0.15 : 1;
    // Desktops put mirrors on the ponds (createPonds), which show through a light tint.
    const overlayWater = isPhone() ? 1 : 0.3;
    const firstOverlay = await overlayTexture(textureSide, overlaySnow, overlayWater);
    if (!isCurrent()) return null;

    let renderer = null;
    try {
      const mpp = meta.metersPerPixel;
      const width = (meta.width - 1) * mpp;
      const depth = (meta.height - 1) * mpp;
      const scale = drawingScale(meta);
      const [low] = meta.elevation;
      renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.outputColorSpace = THREE.SRGBColorSpace;

      const phone = isPhone();
      const scene = new THREE.Scene();
      scene.fog = new THREE.Fog('#c3d6e6');
      // Sky, sun, shadows and haze (slope-map-render.mjs).
      const atmosphere = createAtmosphere(THREE, addons, renderer, scene, { dark, span: Math.max(width, depth), phone });

      const geometry = new THREE.PlaneGeometry(width, depth, meta.width - 1, meta.height - 1);
      geometry.rotateX(-Math.PI / 2);
      const position = geometry.attributes.position;
      for (let i = 0; i < position.count; i++) position.array[i * 3 + 1] = (data.heights[i] - low) * EXAGGERATION;
      gridNormals(position.array, meta.width, meta.height, mpp, geometry.attributes.normal.array);

      const makeTexture = canvas => {
        const map = new THREE.CanvasTexture(canvas);
        map.colorSpace = THREE.SRGBColorSpace;
        map.anisotropy = renderer.capabilities.getMaxAnisotropy();
        return map;
      };
      const rim = 0.45 * Math.min(focus[0], focus[1], meta.width - focus[2], meta.height - focus[3]);
      const terrainRelief = () => reliefCanvas(data, 2, dark, undefined, Math.max(0, rim));
      // The run preview lays snow over the ground (see setPreviewing); it is drawn the first time it is needed.
      // The baked photo where there is one, winterized in the shader; otherwise the drawn relief, which the run
      // preview swaps for snow.
      let reliefMap = ground ? null : makeTexture(terrainRelief());
      let snowMap = null;
      const groundMap = () => (previewing ? (snowMap ||= makeTexture(snowCanvas(data, 2, dark, Math.max(0, rim)))) : reliefMap);
      const photoMap = ground && makeTexture(groundCanvas(ground.photo, meta.width, meta.height, Math.max(0, rim)));
      const aoMap = ground && new THREE.CanvasTexture(bitmapCanvas(ground.ao));
      // About 2.5 m a texel, within the GPU's texture limit.
      const snowScale = Math.min(6, Math.floor(4096 / Math.max(meta.width, meta.height)));
      const snowMaskMap = ground && new THREE.CanvasTexture(runSnowCanvas(meta, meta.width * snowScale, meta.height * snowScale, snowScale));
      // Woods above about three quarters of the runs' height range get a light frosting.
      const snowLine = (lowest.h + 0.75 * (highest.h - lowest.h) - low) * EXAGGERATION;
      const material = ground
        ? terrainMaterial(THREE, { map: photoMap, aoMap, snowMask: snowMaskMap, snowLine, phone, uniforms: atmosphere.uniforms })
        : hazeMaterial(THREE, { map: reliefMap, transparent: true, roughness: 0.95 }, atmosphere.uniforms);
      const terrainMesh = new THREE.Mesh(geometry, material);
      terrainMesh.castShadow = terrainMesh.receiveShadow = true;
      scene.add(terrainMesh);

      // The runs lie on a second mesh that repeats the terrain's triangles under the focus area, so their texture
      // stays sharp however far the terrain reaches.
      const [columns, rows] = [focus[2] - focus[0], focus[3] - focus[1]];
      const overlayGeometry = new THREE.PlaneGeometry((columns - 1) * mpp, (rows - 1) * mpp, columns - 1, rows - 1);
      overlayGeometry.rotateX(-Math.PI / 2);
      for (const name of ['position', 'normal']) {
        const [from, to] = [geometry.attributes[name].array, overlayGeometry.attributes[name].array];
        for (let row = 0; row < rows; row++) {
          const start = ((focus[1] + row) * meta.width + focus[0]) * 3;
          to.set(from.subarray(start, start + columns * 3), row * columns * 3);
        }
      }
      const overlayMaterial = hazeMaterial(THREE, {
        map: makeTexture(firstOverlay), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
        roughness: 0.75,
      }, atmosphere.uniforms);
      const overlayMesh = new THREE.Mesh(overlayGeometry, overlayMaterial);
      overlayMesh.renderOrder = 1;
      overlayMesh.receiveShadow = true;
      scene.add(overlayMesh);

      const toWorld = (x, y, lift = 0) => new THREE.Vector3(
        (x - meta.width / 2) * mpp,
        (heightAt(data, x, y) - low) * EXAGGERATION + lift,
        (y - meta.height / 2) * mpp,
      );
      const runPoints = meta.runs.flatMap(({ points }) => points.map(([x, y]) => toWorld(x, y)));
      const cableMaterial = new THREE.LineBasicMaterial({ color: dark ? '#f1f3f4' : '#202124' });
      const retiredCableMaterial = new THREE.LineBasicMaterial({ color: dark ? RETIRED_CABLE.dark : RETIRED_CABLE.light });
      const lifts = new THREE.Group();
      for (const lift of meta.lifts) {
        const points = lift.points.map(([x, y]) => toWorld(x, y, LIFT_CLEARANCE * scale));
        lifts.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), lift.retired ? retiredCableMaterial : cableMaterial));
      }
      scene.add(lifts);

      const buildings = createBuildings(THREE, renderer, meta.buildings || [], toWorld, EXAGGERATION, buildingMaterials(THREE, atmosphere.uniforms));
      buildings.group.traverse(object => { if (object.isMesh) object.castShadow = object.receiveShadow = true; });
      scene.add(buildings.group);

      // Mirrors on the largest ponds (desktops only: each draws the scene again) and the run preview's snowfall.
      const pondArea = points => Math.abs(points.reduce((sum, [x, y], i) => {
        const [nextX, nextY] = points[(i + 1) % points.length];
        return sum + x * nextY - nextX * y;
      }, 0) / 2) * mpp * mpp;
      const ponds = phone ? null : createPonds(THREE, addons, (meta.water || [])
        .filter(({ points }) => points.length > 2 && pondArea(points) > 1500)
        .sort((a, b) => pondArea(b.points) - pondArea(a.points)).slice(0, 3)
        .map(({ points }) => ({
          ring: points.map(([x, y]) => [(x - meta.width / 2) * mpp, (y - meta.height / 2) * mpp]),
          height: (Math.min(...points.map(([x, y]) => heightAt(data, x, y))) - low) * EXAGGERATION + 0.4,
        })));
      if (ponds) scene.add(ponds.group);
      const snowfall = createSnowfall(THREE, { phone });
      scene.add(snowfall.points);

      const highlightMaterial = new THREE.LineBasicMaterial({ color: '#ffd43b' });
      let highlightLine = null;

      const defaultTarget = toWorld((focus[0] + focus[2]) / 2, (focus[1] + focus[3]) / 2);
      defaultTarget.y = ((lowest.h + highest.h) / 2 - low) * EXAGGERATION;
      const downhill = new THREE.Vector3(lowest.x - highest.x, 0, lowest.y - highest.y);
      if (downhill.lengthSq() < 1e-6) downhill.set(0, 0, 1);
      downhill.normalize();
      const reach = Math.max(columns, rows) * mpp;
      const span = Math.max(width, depth);
      const defaultPos = defaultTarget.clone().addScaledVector(downhill, reach * 0.8).add(new THREE.Vector3(0, reach * 0.6, 0));
      const camera = new THREE.PerspectiveCamera(42, 1, Math.min(10, reach * 0.01), span * 4);
      camera.position.copy(defaultPos);
      const post = createPost(THREE, addons, renderer, scene, camera, atmosphere, { phone });
      post.setTheme(dark);

      const controls = new OrbitControls(camera, renderer.domElement);
      controls.target.copy(defaultTarget);
      controls.enableDamping = true;
      controls.maxPolarAngle = Math.PI * 0.47;
      controls.screenSpacePanning = false;   // Panning follows the ground instead of sinking into it.
      controls.minDistance = Math.min(reach * 0.12, GPS_VIEW.behind);
      controls.maxDistance = span;
      controls.update();
      // A run preview loosens these so the camera can stand on the snow; the default view puts them back.
      const limits = { minDistance: controls.minDistance, maxPolarAngle: controls.maxPolarAngle };
      const baseNear = camera.near;
      const eyeLift = PREVIEW.eye * EXAGGERATION;
      const groundBelow = point => (heightAt(data, point.x / mpp + meta.width / 2, point.z / mpp + meta.height / 2) - low) * EXAGGERATION;

      let frame = 0;
      let visible = true;
      let disposed = false;

      // Labels are HTML over the canvas, so they face the viewer and stay sharp from every angle.
      const labelLayer = document.createElement('div');
      labelLayer.className = 'slope-map-labels';
      let labels = [];
      const marker = locationMarker();
      const placeMarker = () => {
        marker.hidden = !location;
        if (!location) return;
        marker.classList.toggle('is-following', following);
        projected.copy(following && ride ? ride.ground : toWorld(location.x, location.y, 2)).project(camera);
        marker.hidden = projected.z > 1;
        marker.style.left = `${(projected.x + 1) * 50}%`;
        marker.style.top = `${(1 - projected.y) * 50}%`;
      };
      const buildLabels = () => {
        labels = mapLabels(meta, matches, liftMatches, language, osmNames).map(({ kind, label, spots, closed, retired }) => {
          const node = document.createElement('span');
          node.className = `is-${kind}${closed ? ' is-closed' : ''}${retired ? ' is-retired' : ''}`;
          node.textContent = label;
          return { node, spots: spots.map(([x, y]) => toWorld(x, y, kind === 'place' ? 20 : (kind === 'lift' ? LIFT_CLEARANCE : 4) * scale)) };
        });
        labelLayer.replaceChildren(...labels.map(({ node }) => node), marker);
        for (const label of labels) label.size = [label.node.offsetWidth, label.node.offsetHeight];
      };
      const step = new THREE.Vector3();
      const hiddenByTerrain = point => {
        for (let t = 0.04; t < 0.7; t += 0.04) {
          step.lerpVectors(point, camera.position, t);
          const [x, y] = [step.x / mpp + meta.width / 2, step.z / mpp + meta.height / 2];
          if (x < 0 || y < 0 || x > meta.width || y > meta.height) return false;
          if ((heightAt(data, x, y) - low) * EXAGGERATION > step.y + 12) return true;
        }
        return false;
      };
      const projected = new THREE.Vector3();
      // The buttons and the legend sit over the canvas, so labels keep clear of them as of each other. Their boxes are
      // measured again only after a resize, so placing labels each frame forces no layout.
      let overlays = null;
      const overlayBoxes = () => {
        if (overlays) return [...overlays];
        const origin = stage.getBoundingClientRect();
        overlays = [...toolbar.children, ...footer.children].filter(node => !node.hidden && node.offsetWidth).map(node => {
          const box = node.getBoundingClientRect();
          return [box.left - origin.left, box.top - origin.top, box.right - origin.left, box.bottom - origin.top];
        });
        return [...overlays];
      };
      const placeLabels = () => {
        const { clientWidth, clientHeight } = stage;
        const placed = overlayBoxes();
        for (const { node, spots, size } of labels) {
          let box = null;
          for (const spot of spots) {
            projected.copy(spot).project(camera);
            if (projected.z > 1 || Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1) continue;
            const x = (projected.x + 1) / 2 * clientWidth, y = (1 - projected.y) / 2 * clientHeight;
            const candidate = [x - size[0] / 2, y - size[1] / 2, x + size[0] / 2, y + size[1] / 2];
            if (placed.some(other => overlaps(candidate, other)) || hiddenByTerrain(spot)) continue;
            box = candidate;
            break;
          }
          node.style.visibility = box ? 'visible' : 'hidden';
          if (!box) continue;
          placed.push(box);
          node.style.transform = `translate(${box[0].toFixed(1)}px, ${box[1].toFixed(1)}px)`;
        }
      };
      // GPS mode. `ride` glides between position fixes and turns, and flies in from wherever the camera was.
      let ride = null;
      const downhillAt = ({ x, y }) => {
        const d = 20 / mpp;
        return Math.atan2(heightAt(data, x - d, y) - heightAt(data, x + d, y), heightAt(data, x, y + d) - heightAt(data, x, y - d));
      };
      const rideCamera = () => {
        const now = performance.now();
        const ground = toWorld(location.x, location.y, 2);
        const facing = course ?? compass;
        const heading = facing === null ? downhillAt(location) : facing * Math.PI / 180;
        ride ||= { ground: ground.clone(), heading, time: now, started: now, position: camera.position.clone(), target: controls.target.clone() };
        const ease = 1 - Math.exp(-Math.min(0.1, (now - ride.time) / 1000) / 0.45);
        ride.time = now;
        const turn = Math.atan2(Math.sin(heading - ride.heading), Math.cos(heading - ride.heading));
        ride.heading += turn * ease;
        ride.ground.lerp(ground, ease);
        const forward = new THREE.Vector3(Math.sin(ride.heading), 0, -Math.cos(ride.heading));
        const position = ride.ground.clone().addScaledVector(forward, -GPS_VIEW.behind);
        const below = (heightAt(data, position.x / mpp + meta.width / 2, position.z / mpp + meta.height / 2) - low) * EXAGGERATION;
        position.y = Math.max(ride.ground.y + GPS_VIEW.above, below + GPS_VIEW.clearance);
        const target = ride.ground.clone().addScaledVector(forward, GPS_VIEW.ahead);
        const flight = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : Math.min(1, (now - ride.started) / 1500);
        const blend = flight * flight * (3 - 2 * flight);
        camera.position.lerpVectors(ride.position, position, blend);
        controls.target.lerpVectors(ride.target, target, blend);
        camera.lookAt(controls.target);
        camera.updateMatrixWorld();
        if (flight < 1 || Math.abs(turn) > 0.002 || ride.ground.distanceTo(ground) > 0.1) requestRender();
      };
      // The run preview's glide from wherever the camera was. It runs in a straight line, which is clear of the
      // mountains whenever the run's top was in sight, and is kept above the ground when it was not.
      let glide = null;
      // Preview mode: standing on the snow, from a run preview until the default view, GPS mode or a zoom far out. A
      // click then moves the visitor instead of picking a run, the minimap shows where they stand, and the ground turns
      // to snow.
      let previewing = false;
      const setPreviewing = next => {
        if (previewing === next) return;
        previewing = next;
        if (ground) material.userData.uniforms.uSnowBoost.value = next ? 1 : 0;
        else material.map = groundMap();
        snowfall.setActive(next);
        if (next && !minimapDrawn) drawMinimap();
        minimap.hidden = !next;
        viewport.classList.toggle('is-previewing', next);
      };
      const glideCamera = () => {
        const t = glide.duration ? Math.min(1, (performance.now() - glide.started) / glide.duration) : 1;
        const blend = t * t * (3 - 2 * t);
        camera.position.lerpVectors(glide.from, glide.position, blend);
        camera.position.y = Math.max(camera.position.y, groundBelow(camera.position) + eyeLift);
        controls.target.lerpVectors(glide.fromTarget, glide.target, blend);
        camera.lookAt(controls.target);
        camera.updateMatrixWorld();
        if (t < 1) requestRender();
        else { glide = null; controls.update(); }
      };
      // The loading note stays until the first frame, which waits for the shaders.
      let compiled = false;
      let waiting = true;
      const note = stage.querySelector('.slope-map-message');
      const requestRender = () => { if (!frame && !disposed) frame = requestAnimationFrame(render); };
      function render() {
        frame = 0;
        if (!visible || disposed || !compiled) return;
        if (following && location) { glide = null; rideCamera(); }
        else if (glide) glideCamera();
        else {
          ride = null;
          controls.update();
          // Orbiting low around a preview can swing the camera into a hillside.
          const floor = groundBelow(camera.position) + eyeLift;
          if (camera.position.y < floor) {
            camera.position.y = floor;
            camera.lookAt(controls.target);
          }
        }
        // Near the ground the near plane comes in, so the snow at the visitor's feet is not cut away, and the
        // highlight, drawn well above the run, would hang in the air before the eye.
        const clearance = camera.position.y - groundBelow(camera.position);
        const near = Math.min(baseNear, Math.max(0.2, clearance * 0.4));
        if (near !== camera.near) {
          camera.near = near;
          camera.updateProjectionMatrix();
        }
        if (highlightLine) highlightLine.visible = clearance > 40 * scale;
        if (previewing && !glide && (following || clearance > 300 || camera.position.distanceTo(controls.target) > Math.max(800, reach * 0.2))) {
          setPreviewing(false);
          controls.minDistance = limits.minDistance;
        }
        if (previewing) placeMinimapMarker();
        // The fog starts right behind the farthest run, so the mountains beyond stay out of the picture.
        const farthest = Math.max(...runPoints.map(point => point.distanceTo(camera.position)));
        scene.fog.near = farthest;
        scene.fog.far = farthest + reach * 0.3;
        if (snowfall.active) {
          snowfall.update(camera);
          requestRender();
        }
        post.render();
        placeLabels();
        placeMarker();
        if (waiting) {
          waiting = false;
          note?.remove();
          for (const layer of [renderer.domElement, labelLayer]) layer.classList.remove('is-waiting');
        }
      }
      controls.addEventListener('change', requestRender);

      const setHighlight = hit => {
        if (highlightLine) {
          scene.remove(highlightLine);
          highlightLine.geometry.dispose();
          highlightLine = null;
        }
        if (hit) {
          const feat = hit.kind === 'lift' ? meta.lifts[hit.index] : meta.runs[hit.index];
          if (feat?.points?.length >= 2) {
            const clearance = (hit.kind === 'lift' ? LIFT_CLEARANCE + 4 : 8) * scale;
            const rings = (hit.kind === 'run' && runRings(feat, meta.metersPerPixel)) || [feat.points];
            const pts = rings.flatMap(ring => ring.slice(1).flatMap((point, i) => [toWorld(...ring[i], clearance), toWorld(...point, clearance)]));
            highlightLine = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), highlightMaterial);
            scene.add(highlightLine);
          }
        }
        requestRender();
      };

      for (const layer of [renderer.domElement, labelLayer]) layer.classList.add('is-waiting');
      stage.replaceChildren(...(note ? [note] : []), renderer.domElement, labelLayer);
      buildLabels();

      // The minimap sits in the toolbar on a row of its own, so it stays below the buttons however they wrap.
      const minimap = document.createElement('div');
      minimap.className = 'slope-map-minimap';
      minimap.hidden = true;
      const minimapMap = document.createElement('div');
      minimapMap.className = 'slope-map-minimap-map';
      minimapMap.title = text.minimap || '누른 곳에 서서 슬로프 아래쪽을 봅니다';
      const minimapMarker = document.createElement('div');
      minimapMarker.className = 'slope-map-minimap-marker';
      minimapMarker.innerHTML = '<svg viewBox="-24 -24 48 48" aria-hidden="true"><path/><circle r="4.5"/></svg>';
      const cone = minimapMarker.querySelector('path');
      let coneHalf = null;
      let minimapDrawn = false;   // Only the run preview shows it, so it is drawn when that first opens.
      const drawMinimap = () => {
        minimapDrawn = true;
        const relief = reliefCanvas(data, Math.min(2, 360 / Math.max(columns, rows)), dark, focus);
        relief.className = 'slope-map-minimap-relief';
        minimapMap.innerHTML = minimapSvg(meta, matches, liftMatches);
        minimapMap.prepend(relief);
        minimapMap.append(minimapMarker);
      };
      minimap.append(minimapMap);
      toolbar.append(minimap);
      // The longer side spans 180 pixels, 112 on a phone.
      const sizeMinimap = () => {
        const side = matchMedia('(max-width: 768px)').matches ? 112 : 180;
        minimapMap.style.width = `${Math.round(side * Math.min(1, columns / rows))}px`;
        minimapMap.style.height = `${Math.round(side * Math.min(1, rows / columns))}px`;
      };
      sizeMinimap();
      const placeMinimapMarker = () => {
        const { left, top, heading } = minimapPose(meta, focus, camera.position, controls.target);
        minimapMarker.hidden = left < 0 || left > 1 || top < 0 || top > 1;
        minimapMarker.style.left = `${(left * 100).toFixed(2)}%`;
        minimapMarker.style.top = `${(top * 100).toFixed(2)}%`;
        minimapMarker.style.transform = `translate(-50%, -50%) rotate(${heading.toFixed(1)}deg)`;
        // The cone spans the camera's field of view across the screen.
        const half = Math.min(1.4, Math.atan(Math.tan(camera.fov * Math.PI / 360) * camera.aspect));
        if (half === coneHalf) return;
        coneHalf = half;
        const [x, y] = [20 * Math.sin(half), -20 * Math.cos(half)];
        cone.setAttribute('d', `M0 0L${(-x).toFixed(2)} ${y.toFixed(2)}A20 20 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)}Z`);
      };
      const resize = () => {
        overlays = null;
        const { clientWidth, clientHeight } = stage;
        if (!clientWidth || !clientHeight) return;
        renderer.setSize(clientWidth, clientHeight, false);
        post.setSize(clientWidth, clientHeight, renderer.getPixelRatio());
        sizeMinimap();
        camera.aspect = clientWidth / clientHeight;
        camera.updateProjectionMatrix();
        requestRender();
      };
      const resizeObserver = new ResizeObserver(resize);
      resizeObserver.observe(stage);
      resizeObserver.observe(footer);
      const visibility = new IntersectionObserver(entries => {
        visible = entries.some(entry => entry.isIntersecting);
        if (visible) requestRender();
      });
      visibility.observe(stage);
      resize();
      // Moves and zooms the default camera until the runs fill the screen, whatever the resort's or the screen's shape.
      // A lift that leads far away from the runs, such as High1's gondola to the casino, does not count.
      const nearRuns = point => runPoints.some(other => other.distanceTo(point) < reach * 0.25);
      const framed = [...runPoints, ...meta.lifts.map(({ points }) => points.map(([x, y]) => toWorld(x, y))).filter(points => points.every(nearRuns)).flat()];
      const frameView = () => {
        Object.assign(controls, limits);
        glide = null;
        setPreviewing(false);
        const target = defaultTarget.clone();
        camera.position.copy(defaultPos);
        for (let round = 0; round < 12; round++) {
          camera.lookAt(target);
          camera.updateMatrixWorld();
          const box = new THREE.Box3().setFromPoints(framed.map(point => point.clone().project(camera)));
          const distance = camera.position.distanceTo(target);
          const halfHeight = distance * Math.tan(camera.fov * Math.PI / 360);
          const shift = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).multiplyScalar((box.min.x + box.max.x) / 2 * halfHeight * camera.aspect)
            .addScaledVector(new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1), (box.min.y + box.max.y) / 2 * halfHeight);
          const zoom = Math.max((box.max.x - box.min.x) / 2 / 0.84, (box.max.y - box.min.y) / 2 / 0.8);
          const offset = camera.position.clone().sub(target).multiplyScalar(Math.min(1.6, Math.max(0.7, zoom)));
          target.add(shift);
          camera.position.copy(target).add(offset);
        }
        controls.target.copy(target);
      };
      frameView();
      controls.update();
      setHighlight(selected || hovered);

      const raycaster = new THREE.Raycaster();
      // The grid point of the terrain under a screen point, or null over the sky.
      const groundAt = (clientX, clientY) => {
        const box = renderer.domElement.getBoundingClientRect();
        raycaster.setFromCamera(new THREE.Vector2((clientX - box.left) / box.width * 2 - 1, -(clientY - box.top) / box.height * 2 + 1), camera);
        const hit = raycaster.intersectObject(terrainMesh)[0];
        return hit ? [hit.point.x / mpp + meta.width / 2, hit.point.z / mpp + meta.height / 2] : null;
      };
      const pickAt = (clientX, clientY) => {
        const spot = groundAt(clientX, clientY);
        return spot && nearestFeature(meta, ...spot, 42 * scale / mpp);
      };

      let down = null;
      let dragging = false;
      let hoverRaf = 0;
      let pendingHover = null;
      renderer.domElement.addEventListener('pointerdown', event => { down = [event.clientX, event.clientY]; dragging = true; });
      renderer.domElement.addEventListener('pointermove', event => {
        if (dragging || event.pointerType === 'touch') return;
        pendingHover = [event.clientX, event.clientY];
        if (hoverRaf) return;
        hoverRaf = requestAnimationFrame(() => {
          hoverRaf = 0;
          if (disposed || !pendingHover) return;
          const [cx, cy] = pendingHover;
          const hit = pickAt(cx, cy);
          renderer.domElement.style.cursor = hit ? 'pointer' : '';
          showHover(hit, cx, cy);
        });
      });
      renderer.domElement.addEventListener('pointerleave', () => {
        pendingHover = null;
        renderer.domElement.style.cursor = '';
        showHover(null, 0, 0);
      });
      renderer.domElement.addEventListener('pointerup', event => {
        dragging = false;
        if (!down || Math.hypot(event.clientX - down[0], event.clientY - down[1]) > 6) { down = null; return; }
        down = null;
        if (previewing) {
          const spot = groundAt(event.clientX, event.clientY);
          if (spot) standAt(spot, nearestFeature(meta, ...spot, 42 * scale / mpp));
          return;
        }
        const hit = pickAt(event.clientX, event.clientY);
        showInfo(sameHit(selected, hit) ? null : hit);
      });
      controls.addEventListener('start', () => { tooltip.hidden = true; glide = null; });
      // Dragging or zooming takes the camera back from GPS mode; a tap on a run does not.
      renderer.domElement.addEventListener('pointermove', event => {
        if (following && down && Math.hypot(event.clientX - down[0], event.clientY - down[1]) > 6) setFollowing(false);
      });
      renderer.domElement.addEventListener('wheel', () => setFollowing(false), { passive: true });

      // The terrain mesh's own height at a grid point, which can stand above the smooth heightAt between samples.
      const surfaceRay = new THREE.Raycaster();
      const surfaceAt = (x, y) => {
        const point = toWorld(x, y);
        surfaceRay.set(new THREE.Vector3(point.x, point.y + 1e4, point.z), new THREE.Vector3(0, -1, 0));
        const hit = surfaceRay.intersectObject(terrainMesh)[0];
        if (hit) point.y = Math.max(point.y, hit.point.y);
        return point;
      };

      // Glides to stand at a plan's eye, at eye height, looking at its target, and enters preview mode. The orbit then
      // turns around the point looked at, so dragging looks about and zooming out climbs back up.
      const glideTo = plan => {
        if (!plan || ![...plan.eye, ...plan.target].every(Number.isFinite)) return;
        setFollowing(false);
        ride = null;
        const position = surfaceAt(...plan.eye);
        position.y += eyeLift;
        const target = surfaceAt(...plan.target);
        // The ground ahead, every 5 m, sets how far down to look.
        const reachM = Math.hypot(position.x - target.x, position.z - target.z);
        const ground = [];
        for (let d = 5; d < reachM; d += 5) {
          ground.push([d, groundBelow(position.clone().lerp(target, d / reachM))]);
        }
        ground.push([reachM, target.y]);
        target.y = position.y - reachM * Math.tan(previewPitch(position.y, ground));
        const offset = position.clone().sub(target);
        controls.minDistance = Math.min(limits.minDistance, offset.length() * 0.5);
        controls.maxPolarAngle = Math.max(limits.maxPolarAngle, Math.acos(offset.y / offset.length()) + 0.02);
        // A long flight takes PREVIEW.glide, a step along the run less.
        const instant = matchMedia('(prefers-reduced-motion: reduce)').matches;
        const duration = instant ? 0 : Math.min(PREVIEW.glide, 600 + camera.position.distanceTo(position) * 0.6);
        glide = { from: camera.position.clone(), fromTarget: controls.target.clone(), position, target, started: performance.now(), duration };
        setPreviewing(true);
        tooltip.hidden = true;
        requestRender();
      };
      // Stands at a grid point and looks downhill: down the run there, if any, else down the fall line.
      const standAt = (spot, hit) => {
        if (hit?.kind === 'run' && !sameHit(selected, hit)) showInfo(hit);
        glideTo(previewFrom(data, spot, hit?.kind === 'run' ? meta.runs[hit.index] : null,
          [controls.target.x - camera.position.x, controls.target.z - camera.position.z]));
      };
      minimapMap.addEventListener('click', event => {
        const box = minimapMap.getBoundingClientRect();
        if (!box.width || !box.height) return;
        const spot = minimapPoint(focus, (event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height);
        // A tap on the small map reaches 10 screen pixels, and one beside a run stands on it.
        const hit = nearestFeature(meta, ...spot, 10 * columns / box.width);
        const run = hit?.kind === 'run' && meta.runs[hit.index];
        standAt(run && !run.area ? nearestOnLine(run.points, spot).near : spot, hit);
      });

      const start = () => { compiled = true; requestRender(); };
      post.compile().then(start, start);

      let refreshes = 0;
      let reliefDark = dark;
      return {
        setHighlight,
        setLocation: requestRender,
        // Stands at the top of a run at eye height and looks down it (see glideTo).
        preview(index) {
          glideTo(runPreview(data, meta.runs[index]));
        },
        async capture() {
          // Drawn and read in one go, since the browser clears the WebGL buffer after each frame.
          post.render();
          const canvas = document.createElement('canvas');
          [canvas.width, canvas.height] = [renderer.domElement.width, renderer.domElement.height];
          const context = canvas.getContext('2d');
          context.drawImage(renderer.domElement, 0, 0);
          const ratio = canvas.width / stage.clientWidth;
          const origin = stage.getBoundingClientRect();
          context.textAlign = 'center';
          context.textBaseline = 'middle';
          context.lineJoin = 'round';
          for (const { node } of labels) {
            if (node.style.visibility !== 'visible') continue;
            const box = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            const at = [((box.left + box.right) / 2 - origin.left) * ratio, ((box.top + box.bottom) / 2 - origin.top) * ratio];
            context.font = `700 ${parseFloat(style.fontSize) * ratio}px ${style.fontFamily}`;
            context.lineWidth = 3.5 * ratio;
            context.strokeStyle = '#fff';
            context.fillStyle = style.color;
            context.strokeText(node.textContent, ...at);
            context.fillText(node.textContent, ...at);
          }
          return canvas;
        },
        resetView() {
          setFollowing(false);
          frameView();
          controls.update();
          requestRender();
        },
        async refresh() {
          const mine = ++refreshes;
          const canvas = await overlayTexture(textureSide, overlaySnow, overlayWater);
          if (disposed || mine !== refreshes) return null;
          overlayMaterial.map.dispose();
          overlayMaterial.map = makeTexture(canvas);
          if (reliefDark !== dark) {
            reliefDark = dark;
            if (!ground) {
              reliefMap.dispose();
              snowMap?.dispose();
              reliefMap = makeTexture(terrainRelief());
              snowMap = null;
              material.map = groundMap();
            }
            atmosphere.setTheme(dark);
            post.setTheme(dark);
          }
          buildLabels();
          if (minimapDrawn) drawMinimap();
          cableMaterial.color.set(dark ? '#f1f3f4' : '#202124');
          retiredCableMaterial.color.set(dark ? RETIRED_CABLE.dark : RETIRED_CABLE.light);
          requestRender();
          return null;
        },
        destroy() {
          if (disposed) return;
          disposed = true;
          cancelAnimationFrame(frame);
          cancelAnimationFrame(hoverRaf);
          resizeObserver.disconnect();
          visibility.disconnect();
          controls.dispose();
          if (highlightLine) highlightLine.geometry.dispose();
          highlightMaterial.dispose();
          geometry.dispose();
          reliefMap?.dispose();
          snowMap?.dispose();
          photoMap?.dispose();
          aoMap?.dispose();
          snowMaskMap?.dispose();
          material.dispose();
          atmosphere.dispose();
          post.dispose();
          snowfall.dispose();
          ponds?.dispose();
          overlayGeometry.dispose();
          overlayMaterial.map.dispose();
          overlayMaterial.dispose();
          lifts.children.forEach(line => line.geometry.dispose());
          cableMaterial.dispose();
          retiredCableMaterial.dispose();
          buildings.dispose();
          renderer.dispose();
          renderer.forceContextLoss();
          renderer.domElement.remove();
          labelLayer.remove();
          minimap.remove();
          viewport.classList.remove('is-previewing');
        },
      };
    } catch (error) {
      renderer?.dispose();
      renderer?.forceContextLoss();
      throw error;
    }
  }

  function locationMarker() {
    const marker = document.createElement('div');
    marker.className = 'slope-map-location';
    marker.hidden = true;
    return marker;
  }

  let notice = null;
  function showNotice(content) {
    notice?.remove();
    const element = document.createElement('div');
    element.className = 'slope-map-notice';
    element.textContent = content;
    viewport.append(element);
    notice = element;
    setTimeout(() => element.remove(), 3500);
  }

  const onCompass = event => {
    const angle = screen.orientation?.angle ?? 0;
    let next;
    if (Number.isFinite(event.webkitCompassHeading)) next = event.webkitCompassHeading + angle;
    else if (event.absolute && event.alpha !== null) next = compassHeading(event.alpha, event.beta, event.gamma, angle);
    else return;
    next = (next + MAGNETIC_DECLINATION + 360) % 360;
    if (compass !== null && Math.abs((next - compass + 540) % 360 - 180) < 1.5) return;
    compass = next;
    if (course === null) view?.setLocation?.();
  };
  const compassEvent = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';

  let gpsButton = null;
  let wakeLock = null;
  const keepAwake = async () => {
    if (!following || document.hidden) return;
    try {
      const lock = await navigator.wakeLock?.request('screen');
      if (following) wakeLock = lock; else lock?.release();
    } catch (_) { /* Low battery can refuse it; the map still works. */ }
  };
  function setFollowing(next) {
    if (following === next) return;
    following = next;
    gpsButton?.setAttribute('aria-pressed', String(next));
    if (next) {
      // Safari asks for the compass, and only right after a tap. Without it the view turns once the visitor moves.
      Promise.resolve(window.DeviceOrientationEvent?.requestPermission?.() ?? 'granted')
        .then(state => { if (following && state === 'granted') addEventListener(compassEvent, onCompass); }).catch(() => {});
      document.addEventListener('visibilitychange', keepAwake);
      keepAwake();
    } else {
      removeEventListener(compassEvent, onCompass);
      document.removeEventListener('visibilitychange', keepAwake);
      wakeLock?.release().catch(() => {});
      wakeLock = null;
      compass = null;
    }
    view?.setLocation?.();
  }

  // Follows the visitor while they are at the resort. The position never leaves the device. `quiet` is the automatic
  // start, for visitors who already allowed it: it says nothing when they are elsewhere.
  function locate(button, quiet = false) {
    const stop = () => {
      navigator.geolocation.clearWatch(watch);
      stopLocating = null;
      location = null;
      course = null;
      setFollowing(false);
      button.setAttribute('aria-pressed', 'false');
      view?.setLocation?.();
    };
    const watch = navigator.geolocation.watchPosition(({ coords }) => {
      if (destroyed) return;
      const [x, y] = gridPoint(meta, coords.latitude, coords.longitude);
      const margin = AT_RESORT_M / meta.metersPerPixel;
      if (x < focus[0] - margin || y < focus[1] - margin || x > focus[2] + margin || y > focus[3] + margin) {
        stop();
        if (!quiet) showNotice(text.locationAway || '이 리조트 근처가 아닙니다.');
        return;
      }
      location = { x, y };
      course = coords.speed > MOVING_MPS && Number.isFinite(coords.heading) ? coords.heading : null;
      view?.setLocation?.();
    }, error => {
      if (error.code === error.TIMEOUT && location) return;
      stop();
      if (!quiet) showNotice(error.code === error.PERMISSION_DENIED ? text.locationDenied || '위치 권한을 허용해 주세요.' : text.locationFailed || '위치를 찾지 못했습니다.');
    }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
    stopLocating = stop;
    button.setAttribute('aria-pressed', 'true');
  }

  // Adds the resort's name and the map credit, which every copy of the map must carry.
  async function capture() {
    const canvas = await view.capture();
    const context = canvas.getContext('2d');
    const unit = Math.max(canvas.width, canvas.height) / 100;
    context.textBaseline = 'alphabetic';
    context.lineJoin = 'round';
    const write = (content, size, align, x, y) => {
      context.font = `700 ${size}px ${getComputedStyle(viewport).fontFamily}`;
      context.textAlign = align;
      context.lineWidth = size / 4;
      context.strokeStyle = 'rgba(0, 0, 0, 0.75)';
      context.fillStyle = '#fff';
      context.strokeText(content, x, y);
      context.fillText(content, x, y);
    };
    write(options.title || meta.name, unit * 3, 'left', unit * 1.6, unit * 4.2);
    const lines = [...meta.attribution.split(' | '), 'ski.atik.kr'];
    lines.forEach((line, i) => write(line, unit * 0.95, 'right', canvas.width - unit, canvas.height - unit * (1 + 1.3 * (lines.length - 1 - i))));
    return canvas;
  }

  let resetButton = null;
  function syncButtons() {
    for (const button of toolbar.querySelectorAll('button[data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    if (resetButton) resetButton.hidden = mode !== '3d';
    if (previewButton) previewButton.hidden = mode !== '3d';
    if (gpsButton) gpsButton.hidden = mode !== '3d';
  }

  async function setMode(next) {
    const mine = ++ticket;
    const isCurrent = () => !destroyed && mine === ticket;
    const builtFrom = version;
    mode = next;
    if (next !== '3d') setFollowing(false);
    syncButtons();
    view?.destroy();
    view = null;
    // Three.js, the imagery and the textures take a moment, longer on a phone: the stage says so instead of standing
    // empty, and the picture fades in over the note (see .slope-map-stage in main.css).
    if (next === '3d') {
      const note = document.createElement('div');
      note.className = 'slope-map-message';
      note.textContent = text.loading || '지도를 불러오는 중...';
      stage.replaceChildren(note);
    }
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
  resetButton = document.createElement('button');
  resetButton.type = 'button';
  resetButton.title = text.resetView || '시점 초기화';
  resetButton.setAttribute('aria-label', resetButton.title);
  resetButton.innerHTML = '<i class="bi bi-arrow-counterclockwise"></i>';
  resetButton.addEventListener('click', () => view?.resetView?.());
  toolbar.append(resetButton);

  const addButton = (icon, label, action) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = `<i class="bi bi-${icon}"></i>`;
    button.addEventListener('click', () => action(button));
    toolbar.append(button);
    return button;
  };
  if (navigator.geolocation) {
    const button = addButton('crosshair', text.locate || '내 위치', self => { if (stopLocating) stopLocating(); else locate(self); });
    button.setAttribute('aria-pressed', 'false');
    gpsButton = addButton('cursor-fill', text.gpsMode || 'GPS 모드', () => {
      if (following) { view?.resetView?.(); return; }
      // An automatic start may still be waiting quietly; the visitor now wants to hear why nothing happens.
      if (!location) stopLocating?.();
      if (!stopLocating) locate(button);
      setFollowing(true);
    });
    gpsButton.setAttribute('aria-pressed', 'false');
    navigator.permissions?.query({ name: 'geolocation' }).then(({ state }) => {
      if (state === 'granted' && !destroyed && !stopLocating) locate(button, true);
    }).catch(() => {});
  }
  addButton('camera', text.capture || '캡처', () => {
    if (!view?.capture) return;
    const date = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    saveImage(capture(), `${options.title || meta.name}_${date}.jpg`, { hint: text.captureHint, save: text.savePhoto, close: text.close })
      .catch(error => { console.warn('Capture failed:', error); showNotice(text.captureError || '캡처 중 오류가 발생했습니다.'); });
  });
  const bookmark = addButton('bookmark', text.bookmark || '리조트 북마크', () => toggleResortBookmark(id));
  onBookmarks = () => {
    const saved = resortBookmarks().includes(id);
    bookmark.setAttribute('aria-pressed', String(saved));
    bookmark.firstChild.className = `bi bi-bookmark${saved ? '-fill' : ''}`;
  };
  onBookmarks();
  addEventListener(BOOKMARKS_CHANGED, onBookmarks);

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

  if (options.standaloneUrl) {
    const link = document.createElement('a');
    link.href = options.standaloneUrl;
    link.title = text.standalone || '슬로프 맵만 열기';
    link.setAttribute('aria-label', link.title);
    link.innerHTML = '<i class="bi bi-house-add"></i>';
    toolbar.append(link);
  }

  renderLegend();
  await setMode(mode);
  if (destroyed) return null;

  return {
    async update(next) {
      if (destroyed) return;
      status = next;
      const updated = matchRuns(meta, status, aliases);
      const updatedLifts = matchLifts(meta, status, aliases);
      const runsUnchanged = updated.every((match, i) => match?.open === matches[i]?.open && match?.name === matches[i]?.name && match?.grooming === matches[i]?.grooming);
      const liftsUnchanged = updatedLifts.every((match, i) => match?.open === liftMatches[i]?.open && match?.name === liftMatches[i]?.name);
      if (runsUnchanged && liftsUnchanged) {
        if (selected) showInfo(selected);
        return;
      }
      matches = updated;
      liftMatches = updatedLifts;
      version++;
      renderLegend();
      if (selected) showInfo(selected);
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
