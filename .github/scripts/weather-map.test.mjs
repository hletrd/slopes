import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LAYERS, PIN_LIMIT, addPin, buildTimeline, colorAt, decodeValue, frameSource, projector, readPins, sampleCode, undoDeltas,
} from '../../weather-map.mjs';

const GRID = { km: 5, slat1: 30, slat2: 60, olon: 126, olat: 38, xo: 42, yo: 135 };

test('codes decode piecewise and 255 means no data', () => {
  const pcp = [[0, 0, 0.1], [100, 10, 0.5]];
  assert.equal(decodeValue(0, pcp), 0);
  assert.ok(Math.abs(decodeValue(25, pcp) - 2.5) < 1e-9);
  assert.equal(decodeValue(120, pcp), 20);
  assert.equal(decodeValue(255, pcp), null);
  assert.equal(decodeValue(100, [[0, -50, 0.5]]), 0);
});

test('forecast frames are rebuilt from their differences', () => {
  const bytes = Uint8Array.from([5, 255, 7, /* next frame as deltas */ 255, 0, 2]);
  assert.deepEqual([...undoDeltas(bytes, 3)], [5, 255, 7, 4, 255, 9]);
});

test('the projection matches KMA grid cells', () => {
  const project = projector(GRID);
  // Seoul is KMA cell (60, 127), counted from 1.
  const [x, y] = project(37.5665, 126.978);
  assert.equal(Math.round(x) + 1, 60);
  assert.equal(Math.round(y) + 1, 127);
  const [ox, oy] = project(38, 126);
  assert.ok(Math.abs(ox - 42) < 1e-9 && Math.abs(oy - 135) < 1e-9);
});

test('sampling blends neighbours and drops cells without data', () => {
  const frame = Uint8Array.from([10, 20, 255, 40]);
  assert.equal(sampleCode(frame, 2, 2, 0.5, 0), 15);
  assert.equal(sampleCode(frame, 2, 2, 1, 1), 40);
  // Mostly sea: the one land cell nearby carries too little weight.
  assert.equal(sampleCode(Uint8Array.from([255, 255, 255, 40]), 2, 2, 0.1, 0.1), null);
});

test('colours: plain land below the first coloured stop, clamped at the ends', () => {
  const land = [1, 2, 3];
  assert.deepEqual(colorAt(LAYERS.pcp.stops, 0, land), land);
  assert.deepEqual(colorAt(LAYERS.pcp.stops, 0.05, land), land);
  assert.deepEqual(colorAt(LAYERS.pcp.stops, 0.1, land), [0xa9, 0xdc, 0xf7]);
  assert.deepEqual(colorAt(LAYERS.pcp.stops, 500, land), [0x8f, 0x2a, 0x9a]);
  assert.deepEqual(colorAt(LAYERS.tmp.stops, -60, land), [0x6b, 0x2f, 0x8f]);
  assert.equal(colorAt(LAYERS.tmp.stops, null, land), null);
});

test('the timeline starts at the observation and keeps only later forecast hours', () => {
  const forecast = { start: '2026-12-13T06:00:00+09:00', step_hours: 1, frames: 5 };
  const obs = { time: '2026-12-13T07:30:00+09:00' };
  const frames = buildTimeline({ forecast, obs });
  assert.deepEqual(frames.map(f => [f.source, f.index]), [['obs', 0], ['forecast', 2], ['forecast', 3], ['forecast', 4]]);
});

test('without an observation the timeline opens on the hour under way', () => {
  const forecast = { start: '2026-12-13T06:00:00+09:00', step_hours: 1, frames: 5 };
  const frames = buildTimeline({ forecast }, Date.parse('2026-12-13T07:40:00+09:00'));
  assert.deepEqual(frames.map(f => f.index), [1, 2, 3, 4]);
});

test('nowcast hours come between the observation and the short-range forecast', () => {
  const forecast = { run: '2026-12-13T05:00:00+09:00', start: '2026-12-13T06:00:00+09:00', step_hours: 1, frames: 12 };
  const nowcast = { run: '2026-12-13T07:30:00+09:00', start: '2026-12-13T08:00:00+09:00', step_hours: 1, frames: 6 };
  const obs = { time: '2026-12-13T08:30:00+09:00' };
  const frames = buildTimeline({ forecast, nowcast, obs });
  assert.deepEqual(frames.map(f => [f.source, f.index, f.fallback]), [
    ['obs', 0, undefined],
    ['nowcast', 1, 3], ['nowcast', 2, 4], ['nowcast', 3, 5], ['nowcast', 4, 6], ['nowcast', 5, 7],
    ['forecast', 8, undefined], ['forecast', 9, undefined], ['forecast', 10, undefined], ['forecast', 11, undefined],
  ]);
  assert.equal(frames[1].time, Date.parse('2026-12-13T09:00:00+09:00'));
  // A nowcast older than the forecast run is stale.
  const stale = buildTimeline({ forecast, nowcast: { ...nowcast, run: '2026-12-13T04:30:00+09:00' }, obs });
  assert.ok(stale.every(f => f.source !== 'nowcast'));
});

test('a nowcast hour borrows the forecast for fields it lacks', () => {
  const sources = { nowcast: { vars: { tmp: {}, wsd: {} } }, forecast: { vars: { tmp: {}, sno: {}, wsd: {}, vec: {} } } };
  const frame = { source: 'nowcast', index: 2, fallback: 5 };
  assert.deepEqual(frameSource(frame, ['tmp'], sources), { key: 'nowcast', index: 2 });
  assert.deepEqual(frameSource(frame, ['sno'], sources), { key: 'forecast', index: 5 });
  assert.deepEqual(frameSource(frame, ['wsd', 'vec'], sources), { key: 'forecast', index: 5 });
  assert.deepEqual(frameSource({ source: 'obs', index: 0 }, ['sno'], sources), { key: 'obs', index: 0 });
});

test('pins round, cap at the limit and survive bad storage', () => {
  let pins = [];
  for (let i = 0; i < PIN_LIMIT + 2; i++) pins = addPin(pins, i + 0.123456, 50.5);
  assert.equal(pins.length, PIN_LIMIT);
  assert.deepEqual(pins[0], { x: 2.12, y: 50.5 });
  const storage = value => ({ getItem: () => value });
  assert.deepEqual(readPins(storage(JSON.stringify(pins))), pins);
  assert.deepEqual(readPins(storage('not json')), []);
  assert.deepEqual(readPins(storage('[{"x":1},{"x":2,"y":3}]')), [{ x: 2, y: 3 }]);
  assert.deepEqual(readPins(null), []);
});
