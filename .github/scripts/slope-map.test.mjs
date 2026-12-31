import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundingRectangle, standTops, wallBase } from '../../slope-map-buildings.mjs';
import { compassHeading, normalizeName, matchRuns, matchLifts, resolveDifficulty, featureMetrics, gridPoint, nearestFeature, buildSvg, runPreview, previewFrom, fallLine, previewPitch, inSight, minimapSvg, minimapPose, minimapPoint, smoothRing, gridNormals, DIFFICULTY_COLORS, RETIRED_COLOR } from '../../slope-map.mjs';

const meta = {
  width: 100, height: 80, metersPerPixel: 15,
  runs: [
    { id: 1, name: '레드', name_en: 'Red', difficulty: 'advanced', points: [[10, 10], [20, 40]] },
    { id: 2, name: '뉴레드', difficulty: 'advanced', points: [[30, 10], [35, 40]] },
    { id: 3, name: '뉴엘로우', difficulty: 'novice', points: [[50, 10], [55, 40]] },
    { id: 4, name: '제우스 3-1', difficulty: 'easy', points: [[60, 10], [65, 40]] },
    { id: 5, name: 'Red to Gold', difficulty: 'intermediate', points: [[70, 10], [75, 40]] },
    { id: 6, difficulty: 'easy', points: [[80, 10], [85, 40]] },
    { id: 7, name: '<script>', difficulty: 'easy', points: [[90, 10], [95, 40]] },
  ],
  lifts: [{ id: 9, name: '레드', type: 'chair_lift', points: [[5, 70], [25, 20]] }],
};

test('names normalize across spacing, brackets and roman numerals', () => {
  assert.equal(normalizeName('제우스 (Zeus) Ⅲ-1'), normalizeName('제우스 3-1'));
  assert.equal(normalizeName('Rainbow IV'), 'rainbow4');
  assert.equal(normalizeName('레인보우 파라다이스'), normalizeName('레인보우파라다이스'));
  assert.equal(normalizeName('도도(강습전용)'), '도도');
  assert.equal(normalizeName('곤돌라'), '곤돌라');
  assert.equal(normalizeName('마운틴 곤돌라'), '마운틴');
});

test('official slopes match runs exactly, by one-letter spelling slips, and by alias', () => {
  const status = { slopes: [
    { name: '레드', open: true }, { name: '뉴레드', open: false }, { name: '뉴옐로우', open: true },
    { name: '제우스 (Zeus) Ⅲ-1', open: true }, { name: '레드골드브릿지', open: false },
  ] };
  const matches = matchRuns(meta, status, { 레드골드브릿지: 'Red to Gold' });
  assert.deepEqual(matches.map(match => match?.name ?? null), ['레드', '뉴레드', '뉴옐로우', '제우스 (Zeus) Ⅲ-1', '레드골드브릿지', null, null]);
});

test('sections that share one run merge, open when any section is', () => {
  const matches = matchRuns(meta, { slopes: [{ name: '레드 상단', open: false }, { name: '레드 하단', open: true }] },
    { '레드 상단': '레드', '레드 하단': '레드' });
  assert.equal(matches[0].name, '레드 상단 / 레드 하단');
  assert.equal(matches[0].open, true);
  assert.equal(matches[0].label, '레드');
});

test('short names never match by spelling slip', () => {
  const matches = matchRuns(meta, { slopes: [{ name: '레드1', open: true }] });
  assert.equal(matches[0], null);
});

// 무주: OSM's 스피츠 상단 took the open 스피츠하단's status (2026-12-30).
test('a spelling slip never swaps a section or a number', () => {
  const runs = { ...meta, runs: [
    { id: 1, name: '스피츠 상단', difficulty: 'advanced', points: [[10, 10], [20, 40]] },
    { id: 2, name: '제우스 2', difficulty: 'easy', points: [[30, 10], [35, 40]] },
    { id: 3, name: '실버중단', difficulty: 'easy', points: [[50, 10], [55, 40]] },
  ] };
  const status = { slopes: [{ name: '스피츠하단', open: true }, { name: '제우스 3', open: true }, { name: '실버하단', open: true }] };
  assert.deepEqual(matchRuns(runs, status), [null, null, null]);
});

test('the SVG escapes run names and shows closed runs dashed', () => {
  const svg = buildSvg(meta, matchRuns(meta, { slopes: [{ name: '뉴레드', open: false }] }));
  assert.ok(svg.includes('&lt;script&gt;'));
  assert.ok(!svg.includes('<script>'));
  assert.equal((svg.match(/stroke-dasharray/g) || []).length, 1 + meta.lifts.length);
});

test('runs with an outline draw and pick as areas, cropped to the focus', () => {
  const ring = (x, y, size) => [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]];
  const outlined = {
    ...meta, focus: [10, 0, 60, 50], lifts: [],
    runs: [{ id: 1, name: '알파', points: [[30, 10], [30, 40]], outline: [ring(15, 5, 40), ring(40, 20, 8)] }],
  };
  const svg = buildSvg(outlined, [null]);
  assert.match(svg, /viewBox="10 0 50 50"/);
  assert.match(svg, /fill-rule="evenodd"/);
  assert.deepEqual(nearestFeature(outlined, 18, 8, 2), { kind: 'run', index: 0 });
  assert.equal(nearestFeature(outlined, 44, 24, 2), null);
});

test('a trail shared by a run and its sub-run keeps the shorter name', () => {
  const shared = { runs: [{ id: 1, name: '제우스3-1', points: [[0, 0], [1, 1]] }], lifts: [] };
  const status = { slopes: [{ name: '제우스 Ⅲ', open: true }, { name: '제우스 Ⅲ-1', open: false }] };
  const [match] = matchRuns(shared, status, { '제우스 Ⅲ': ['제우스3', '제우스3-1'] });
  assert.equal(match.label, '제우스 Ⅲ');
  assert.equal(match.open, true);
});

test('buildings, parking lots and places are drawn, and buildings can be left out for 3D', () => {
  const square = [[10, 10], [20, 10], [20, 20], [10, 20], [10, 10]];
  const around = {
    width: 60, height: 60, metersPerPixel: 10, lifts: [], runs: [{ id: 1, name: 'A', points: [[40, 5], [40, 55]] }],
    buildings: [{ points: square }], parking: [{ points: square.map(([x, y]) => [x, y + 30]) }], places: [{ name: '스키하우스', name_en: 'Ski House', points: [[15, 15]] }],
  };
  const svg = buildSvg(around, [null]);
  assert.ok(svg.includes('#b98d62') && svg.includes('>스키하우스<') && svg.includes('>P<'));
  assert.ok(buildSvg(around, [null], { language: 'en' }).includes('>Ski House<'));
  assert.ok(!buildSvg(around, [null], { buildings: false }).includes('#b98d62'));
});

test('retired runs and lifts draw in their own colour whatever the day\'s status says', () => {
  const retired = {
    width: 100, height: 80, metersPerPixel: 15,
    runs: [
      { id: 1, name: '레드', difficulty: 'advanced', retired: true, points: [[10, 10], [20, 40]] },
      { id: 2, name: '뉴레드', difficulty: 'advanced', points: [[30, 10], [35, 40]] },
      { id: 3, name: '레드', difficulty: 'easy', points: [[50, 10], [52, 20]] },
    ],
    lifts: [{ id: 9, name: '옛 리프트', type: 'chair_lift', retired: true, points: [[5, 70], [25, 20]] }],
  };
  const status = { slopes: [{ name: '레드', open: true }, { name: '뉴레드', open: false }], lifts: [{ name: '옛 리프트', open: true }] };
  const svg = buildSvg(retired, matchRuns(retired, status), { liftMatches: matchLifts(retired, status) });
  const strokes = colour => (svg.match(new RegExp(`stroke="${colour}"[^>]*`, 'g')) || []);
  // The retired run's line and the retired lift's cable, but no difficulty colour on the retired run.
  assert.equal(strokes(RETIRED_COLOR).length, 2);
  assert.ok(strokes(RETIRED_COLOR).every(attributes => !attributes.includes('stroke-opacity="0.45"')));
  assert.equal(strokes(RETIRED_COLOR).filter(attributes => attributes.includes('stroke-dasharray')).length, 1);
  // Retired runs draw first, under the rest; only the closed run (뉴레드) and the lift are dashed.
  assert.ok(svg.indexOf(RETIRED_COLOR) < svg.indexOf(DIFFICULTY_COLORS.advanced));
  assert.equal((svg.match(/stroke-dasharray/g) || []).length, 2);
  // The shared name goes on the run in use, even though the retired one is longer.
  assert.equal((svg.match(/>레드</g) || []).length, 1);
  assert.ok(!/fill="#5c4a3b"[^>]*>레드</.test(svg));
  assert.ok(/fill="#5c4a3b"[^>]*>옛 리프트</.test(svg));
});

test('runs that never opened draw grey-brown and dashed, and take no status even when a name matches', () => {
  const planned = {
    width: 100, height: 80, metersPerPixel: 15,
    runs: [
      { id: 1, name: '스톰 1', difficulty: 'expert', unopened: true, points: [[10, 10], [20, 40]],
        outline: [[[8, 10], [12, 10], [22, 40], [18, 40], [8, 10]]] },
      { id: 2, name: '스톰 2', difficulty: 'expert', unopened: true, points: [[40, 10], [45, 40]] },
      { id: 3, name: 'CNP 2', difficulty: 'advanced', points: [[60, 10], [65, 40]] },
    ],
    lifts: [],
  };
  const status = { slopes: [{ name: '스톰 1', open: true }, { name: '스톰 2', open: false }, { name: 'CNP 2', open: true }] };
  const matches = matchRuns(planned, status);
  assert.deepEqual(matches.map(match => match?.name ?? null), [null, null, 'CNP 2']);
  const svg = buildSvg(planned, matches);
  const strokes = (svg.match(new RegExp(`stroke="${RETIRED_COLOR}"[^>]*`, 'g')) || []);
  // The outline, the centre line and the bare line of the two planned runs, all dashed; no expert red anywhere.
  assert.equal(strokes.length, 3);
  assert.ok(strokes.every(attributes => attributes.includes('stroke-dasharray')));
  assert.ok(!svg.includes(DIFFICULTY_COLORS.expert));
  assert.ok(svg.indexOf(RETIRED_COLOR) < svg.indexOf(DIFFICULTY_COLORS.advanced));
  assert.ok(/fill="#5c4a3b"[^>]*>스톰 1</.test(svg));
  const minimap = minimapSvg({ ...planned, focus: [0, 0, 100, 80] }, matches);
  assert.ok(minimap.includes(`stroke="${RETIRED_COLOR}" stroke-opacity="0.5" stroke-width="1.2" stroke-dasharray`));
  assert.ok(!minimap.includes(DIFFICULTY_COLORS.expert));
});

test('resolveDifficulty falls back to official Korean difficulty level when OSM lacks difficulty', () => {
  assert.equal(resolveDifficulty({ difficulty: 'advanced' }, { level: '초급' }), 'advanced');
  assert.equal(resolveDifficulty({}, { level: '초급' }), 'easy');
  assert.equal(resolveDifficulty({}, { level: '중급' }), 'intermediate');
  assert.equal(resolveDifficulty({}, { level: '상급' }), 'advanced');
  assert.equal(resolveDifficulty({}, { level: '최상급' }), 'expert');
});

test('matchLifts matches official lifts and nearestFeature detects both runs, areas and lifts', () => {
  const lifts = matchLifts(meta, { lifts: [{ name: '레드 리프트', open: true }] });
  assert.equal(lifts[0]?.open, true);
  assert.deepEqual(nearestFeature(meta, 15, 25, 10), { kind: 'run', index: 0 });
  assert.deepEqual(nearestFeature(meta, 15, 45, 10), { kind: 'lift', index: 0 });
  const areaMeta = {
    width: 50, height: 50, metersPerPixel: 10,
    runs: [{ id: 1, name: 'D1', area: true, points: [[10, 10], [30, 10], [30, 30], [10, 30], [10, 10]] }],
    lifts: [],
  };
  assert.deepEqual(nearestFeature(areaMeta, 20, 20, 4), { kind: 'run', index: 0 });
  assert.ok(buildSvg(areaMeta, [{ name: 'D1', open: true, level: '초급' }]).includes('>D1<'));
  // Named runs take priority over unnamed connectors within hit range.
  const connMeta = {
    width: 50, height: 50, metersPerPixel: 10,
    runs: [
      { id: 1, points: [[10, 10], [10, 30]] },
      { id: 2, name: '레드', points: [[13, 10], [13, 30]] },
    ],
    lifts: [],
  };
  assert.deepEqual(nearestFeature(connMeta, 11, 20, 6), { kind: 'run', index: 1 });
  assert.deepEqual(nearestFeature(connMeta, 10, 20, 2), { kind: 'run', index: 0 });
});

test('featureMetrics computes length, elevation range, drop, and grade', () => {
  const heights = new Float32Array(20 * 20);
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 20; x++) heights[y * 20 + x] = 1000 - y * 10;
  }
  const metrics = featureMetrics({ meta: { width: 20, height: 20, metersPerPixel: 10 }, heights }, { points: [[5, 2], [5, 12]] });
  assert.equal(metrics.dropM, 100);
  assert.equal(metrics.gradePct, 100);
  assert.equal(metrics.gradeDeg, 45);
  assert.equal(metrics.lengthM, 141);
});

test('a building\'s roof follows its long side', () => {
  const turn = ([x, z]) => [x * 0.6 - z * 0.8, x * 0.8 + z * 0.6];
  const rectangle = boundingRectangle([[0, 0], [40, 0], [40, 12], [0, 12]].map(turn));
  assert.ok(Math.abs(rectangle.long - 20) < 1e-6 && Math.abs(rectangle.short - 6) < 1e-6);
  assert.ok(Math.abs(Math.abs(rectangle.direction[0]) - 0.6) < 1e-6);
});

test('a building\'s walls reach down to a dip between its corners', () => {
  // A gully runs north to south through x = 5: every corner stands at 100 m, the middle of the long sides at 90 m.
  const toWorld = (x, y) => ({ x, y: 100 - 10 * Math.max(0, 1 - Math.abs(x - 5) / 2), z: y });
  assert.equal(wallBase([[0, 0], [10, 0], [10, 4], [0, 4], [0, 0]], toWorld), 90);
});

test('a stand\'s seats rise away from the side they face', () => {
  // A 20 m deep stand facing south (180°) on flat ground: its south side is the front.
  const ring = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const tops = standTops(ring, [0, 0, 0, 0], 180, 9, 1).map(Math.round);
  assert.deepEqual(tops, [9, 9, 1, 1]);
  // Where a hillside rises behind it, the seats stay on the ground.
  assert.deepEqual(standTops(ring, [12, 12, 0, 0], 180, 9, 1).map(Math.round), [13, 13, 1, 1]);
});

test('a GPS position lands on the same grid pixel as the map data', () => {
  // Top-left corner of the Konjiam grid, from its bounds.
  const konjiam = JSON.parse(readFileSync(new URL('../../maps/konjiam.json', import.meta.url)));
  const [x, y] = gridPoint(konjiam, konjiam.bounds[2], konjiam.bounds[1]);
  assert.ok(x >= 0 && x < 1 && y >= 0 && y < 1);
  const [right, bottom] = gridPoint(konjiam, konjiam.bounds[0], konjiam.bounds[3]);
  assert.ok(Math.abs(right - konjiam.width) < 1.01 && Math.abs(bottom - konjiam.height) < 1.01);
});

test('the compass heading holds for a flat, an upright and a turned phone', () => {
  const near = (actual, expected) => assert.ok(Math.abs((actual - expected + 540) % 360 - 180) < 0.01, `${actual} is not ${expected}`);
  near(compassHeading(0, 0, 0), 0);
  near(compassHeading(270, 0, 0), 90);        // Flat, top edge east.
  near(compassHeading(270, 90, 0), 90);       // Upright, back camera east.
  near(compassHeading(270, 45, 0), 90);
  near(compassHeading(90, 0, 0, 90), 0);      // Flat, turned on its left side: the right edge points north.
});

test('a run preview stands at the top of the run and looks down it', () => {
  // A plain slope falling southwards, 10 m a pixel.
  const heights = new Float32Array(40 * 40);
  for (let y = 0; y < 40; y++) for (let x = 0; x < 40; x++) heights[y * 40 + x] = 1000 - y * 10;
  const data = { meta: { width: 40, height: 40, metersPerPixel: 10 }, heights };
  const near = (actual, expected) => assert.ok(Math.hypot(actual[0] - expected[0], actual[1] - expected[1]) < 1e-6, `${actual} is not ${expected}`);

  // Drawn uphill: the higher end is still the top, and the look reaches 110 m down.
  const long = runPreview(data, { points: [[20, 35], [20, 25], [20, 5]] });
  near(long.eye, [20, 5]);
  near(long.target, [20, 16]);
  assert.equal(long.lookM, 110);
  // A short run is looked down halfway.
  near(runPreview(data, { points: [[5, 10], [5, 16]] }).target, [5, 13]);
  // A sharp bend past 40 m ends the look there; a wiggle before 40 m does not.
  near(runPreview(data, { points: [[10, 2], [10, 10], [30, 10]] }).target, [10, 10]);
  const wiggle = runPreview(data, { points: [[10, 2], [12, 4], [10, 6], [10, 30]] });
  near(wiggle.target, [10, 6 + (110 - 40 * Math.SQRT2) / 10]);
  // An area is looked down from its highest corner to its lowest, a step inside its edge.
  const area = runPreview(data, { area: true, points: [[2, 2], [12, 2], [12, 12], [2, 12], [2, 2]] });
  const diagonal = metres => 2 + metres / 10 / Math.SQRT2;   // Down the square from the corner at [2, 2].
  near(area.eye, [diagonal(10), diagonal(10)]);
  near(area.target, [diagonal(10 + (100 * Math.SQRT2 - 10) / 2), diagonal(10 + (100 * Math.SQRT2 - 10) / 2)]);
  assert.equal(runPreview(data, { points: [[3, 3]] }), null);
});

// A 40 x 40 grid, 10 m a pixel, with heights from `height(x, y)`.
const terrain = height => {
  const heights = new Float32Array(40 * 40);
  for (let y = 0; y < 40; y++) for (let x = 0; x < 40; x++) heights[y * 40 + x] = height(x, y);
  return { meta: { width: 40, height: 40, metersPerPixel: 10 }, heights };
};
const nearPoint = (actual, expected, tolerance = 1e-6) => assert.ok(Math.hypot(actual[0] - expected[0], actual[1] - expected[1]) < tolerance, `${actual} is not ${expected}`);

test('a picked point on a run looks down the run from the nearest point of its centre line', () => {
  const slope = terrain((x, y) => 1000 - y * 10);
  const run = { points: [[20, 35], [20, 5]] };
  // 20 m beside the line: the eye stays where it was picked and looks 110 m down along the line.
  const beside = previewFrom(slope, [22, 10], run);
  nearPoint(beside.eye, [22, 10]);
  nearPoint(beside.target, [22, 21]);   // Parallel to the line, as far beside it as the pick.
  // Near the bottom too little run is left: the look follows the fall line to the grid's edge instead.
  nearPoint(previewFrom(slope, [20, 34], run).target, [20, 40]);
  // Where the run climbs back up over a bump first, the look follows the fall line too.
  nearPoint(previewFrom(slope, [20, 10], { points: [[20, 10], [20, 5], [20, 35]] }).target, [20, 21]);
  // Off the runs, and on an area run, the look follows the fall line.
  const off = previewFrom(slope, [5, 5], null);
  nearPoint(off.target, [5, 16]);
  assert.equal(off.lookM, 110);
  nearPoint(previewFrom(slope, [5, 5], { area: true, points: [[2, 2], [12, 2], [12, 12], [2, 2]] }).target, [5, 16]);
});

test('a run preview climbs a hump at the start and steps down a rollover until the run below shows', () => {
  // The line starts 30 m behind the crest at y = 5, then runs down an even slope.
  const slope = terrain((x, y) => 1000 - y * 10);
  const behind = runPreview(slope, { points: [[20, 8], [20, 5], [20, 35]] });
  nearPoint(behind.eye, [20, 5]);
  nearPoint(behind.target, [20, 16]);
  assert.ok(inSight(slope, behind.eye, behind.target));
  // A gentle shelf, then a steep drop easing into a valley: from the top the shelf hides the drop.
  const shelf = terrain((x, y) => (y <= 6 ? 1000 - y * 0.5 : y <= 10 ? 997 - (y - 6) * 20 : 917 - (y - 10) * 5));
  assert.ok(!inSight(shelf, [20, 2], [20, 13]));
  const edge = runPreview(shelf, { points: [[20, 2], [20, 38]] });
  assert.ok(edge.eye[1] > 5.5 && edge.eye[1] <= 7.5, `${edge.eye}`);
  assert.ok(inSight(shelf, edge.eye, edge.target));
});

test('the preview looks at the target on an even slope and just below a rollover that hides it', () => {
  const degrees = radians => radians * 180 / Math.PI;
  // Eye at 102 m over an even 20 % slope: straight at the target.
  const even = [5, 10, 50, 100].map(d => [d, 100 - d * 0.2]);
  assert.ok(Math.abs(previewPitch(102, even) - Math.atan2(102 - 80, 100)) < 1e-9);
  // Flat for 30 m, then a drop: 7 degrees below the edge, not down at the hidden target.
  const rollover = [[10, 100], [20, 100], [30, 100], [60, 70], [100, 30]];
  assert.ok(Math.abs(degrees(previewPitch(102, rollover)) - (degrees(Math.atan2(2, 30)) + 7)) < 1e-9);
  // Uphill ahead still looks a little down.
  assert.ok(Math.abs(previewPitch(102, [[50, 120], [100, 140]]) - Math.atan(0.05)) < 1e-9);
});

test('the fall line follows the steepest slope, keeps the heading on flat ground and stops at a valley floor', () => {
  nearPoint(fallLine(terrain(() => 500), [10, 10], [3, 0]).target, [21, 10]);
  const valley = fallLine(terrain(x => Math.abs(x - 20) * 10), [15, 10], [0, 1]);
  assert.ok(valley.target[0] >= 20 && valley.target[0] <= 21 && Math.abs(valley.target[1] - 10) < 1e-6, `${valley.target}`);
});

test('the minimap places the camera on the focus area and turns its cone the way it looks', () => {
  const meta = { width: 40, height: 40, metersPerPixel: 10 };
  const focus = [10, 10, 30, 30];
  const camera = { x: 0, z: 0 };
  const pose = minimapPose(meta, focus, camera, { x: 0, z: -100 });
  assert.deepEqual([pose.left, pose.top, pose.heading], [0.5, 0.5, 0]);   // The grid's centre, looking north.
  assert.equal(minimapPose(meta, focus, camera, { x: 100, z: 0 }).heading, 90);
  assert.equal(minimapPose(meta, focus, camera, { x: 0, z: 100 }).heading, 180);
  assert.equal(minimapPose(meta, focus, camera, { x: -100, z: 0 }).heading, 270);
  const corner = minimapPose(meta, focus, { x: -100, z: -100 }, { x: 0, z: 0 });
  assert.deepEqual([corner.left, corner.top, corner.heading], [0, 0, 135]);
  // A tap goes back to the grid point under it.
  assert.deepEqual(minimapPoint(focus, 0.25, 0.75), [15, 25]);
  assert.deepEqual(minimapPoint(focus, pose.left, pose.top), [20, 20]);
});

test('the minimap draws runs in their colours, retired ones grey-brown, with strokes of fixed screen width', () => {
  const svg = minimapSvg({
    width: 40, height: 40, metersPerPixel: 10, focus: [5, 5, 35, 35],
    runs: [{ difficulty: 'expert', points: [[10, 10], [10, 30]] }, { difficulty: 'easy', retired: true, points: [[20, 10], [20, 30]] }],
    lifts: [{ points: [[30, 10], [30, 30]] }],
  });
  assert.ok(svg.includes('viewBox="5 5 30 30"'));
  assert.ok(svg.includes(`stroke="${DIFFICULTY_COLORS.expert}"`));
  assert.ok(svg.includes(`stroke="${RETIRED_COLOR}"`));
  assert.ok(!svg.includes(`stroke="${DIFFICULTY_COLORS.easy}"`));
  assert.equal((svg.match(/<path /g) || []).length, (svg.match(/non-scaling-stroke/g) || []).length);
  // Retired runs draw first, under the ones in use.
  assert.ok(svg.indexOf(RETIRED_COLOR) < svg.indexOf(DIFFICULTY_COLORS.expert));
});

test('run outlines lose their pixel steps but keep their place, closure and narrow ends', () => {
  // At 10 m a pixel: a 200 x 60 m run whose long sides step by 10 m every 20 m, and a 30 m wide tongue whose
  // corners lie 100 m apart, as the traced outlines do.
  const steps = [];
  for (let x = 0; x <= 20; x += 2) steps.push([x, 0], [x + 1, 1]);
  const ring = [...steps.slice(0, -1), [20, 0], [20, 6], ...steps.slice(0, -1).map(([x, y]) => [20 - x, 6 - y]).slice(1), [0, 6], [0, 0]];
  const smooth = smoothRing(ring, 10);
  assert.deepEqual(smooth[0], smooth.at(-1));
  const top = smooth.filter(([x, y]) => x > 4 && x < 16 && y < 3).map(([, y]) => y);
  assert.ok(Math.max(...top) - Math.min(...top) < 0.15, `steps left: ${Math.max(...top) - Math.min(...top)}`);
  const cx = smooth.reduce((sum, [x]) => sum + x, 0) / smooth.length;
  assert.ok(Math.abs(cx - 10) < 0.5);

  const tongue = [[0, 0], [10, 0], [20, 1], [20, 4], [10, 3], [0, 3], [0, 0]];
  const end = smoothRing(tongue, 10);
  assert.ok(Math.max(...end.map(([x]) => x)) > 19.3, 'the end of the run stays within 7 m');
  const across = end.filter(([x]) => x > 18.5 && x < 19).map(([, y]) => y);
  assert.ok(Math.max(...across) - Math.min(...across) > 2.4, 'the end stays as wide as the run');
});

test('grid normals point up on flat ground and lean away from a slope', () => {
  // 4 x 3 points 10 m apart, rising 10 m a column to the east.
  const [width, height, cell] = [4, 3, 10];
  const grid = rise => Float32Array.from({ length: width * height }, (_, i) => i).reduce((all, i) => {
    all.set([(i % width) * cell, (i % width) * rise, Math.floor(i / width) * cell], i * 3);
    return all;
  }, new Float32Array(width * height * 3));
  for (const [rise, expected] of [[0, [0, 1, 0]], [10, [-Math.SQRT1_2, Math.SQRT1_2, 0]]]) {
    const positions = grid(rise), normals = new Float32Array(positions.length);
    gridNormals(positions, width, height, cell, normals);
    for (let i = 0; i < normals.length; i++) assert.ok(Math.abs(normals[i] - expected[i % 3]) < 1e-6, `rise ${rise}, ${i}: ${normals[i]}`);
  }
});
