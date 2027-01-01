import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latestWeather, weatherValue, weatherTimeParts, isWeatherStale, weatherOutageSince, forecastLocations, wetBulbTemperature, canMakeSnow } from '../../weather-data.mjs';

const now = Date.parse('2026-11-21T04:40:00+09:00');
test('legacy header and missing latest rows cannot replace real observations', () => {
  const point = latestWeather({ data: [
    { time: '2026-11-21T04:10:00+09:00', temperature: -3.5, humidity: 50, rainfall: 0, snowfall_3hr: -999 },
    { time: '2026-11-21T04:20:00+09:00', temperature: -999 },
    { time: 'TM--T::00+09:00', temperature: -999 },
  ] }, now);
  assert.equal(point.time, '2026-11-21T04:10:00+09:00');
  assert.equal(point.temperature, -3.5);
  assert.equal(point.rainfall, 0);
  assert.equal(point.snowfall_3hr, null);
});
test('selects newest valid time irrespective of input order and rejects future data', () => {
  const point = latestWeather({ data: [
    { time: '2026-11-21T05:00:00+09:00', temperature: 20 },
    { time: '2026-11-21T04:20:00+09:00', temperature: 0 },
    { time: '2026-11-21T04:10:00+09:00', temperature: -5 },
  ] }, now);
  assert.equal(point.temperature, 0);
  assert.equal(latestWeather(undefined, now), null);
});
test('missing and impossible metrics stay missing while real zero and frost are retained', () => {
  for (const value of [-999, -99, -99.9, -9999, '', null, undefined, true, NaN, Infinity]) {
    assert.equal(weatherValue('temperature', value), null);
  }
  assert.equal(weatherValue('temperature', -5), -5);
  assert.equal(weatherValue('humidity', 101), null);
  assert.equal(weatherValue('rainfall', -1), null);
  assert.equal(weatherValue('wind_speed', 0), 0);
});
test('observation labels use Korean time and flag older data', () => {
  assert.deepEqual(weatherTimeParts('2026-11-20T15:10:00Z'), { month: '11', day: '21', hours: '00', minutes: '10' });
  assert.equal(isWeatherStale({ time: '2026-11-21T04:10:00+09:00' }, now), false);
  assert.equal(isWeatherStale({ time: '2026-11-21T00:10:00+09:00' }, now), true);
});

test('forecast Unix seconds become future dates and zero temperatures remain valid', () => {
  const grid = { last_fetch_time: '2026-11-21T04:30:00+09:00', weathers: [{ resort: 'Resort', name: 'Base', forecasts: [
    { timestamp: (now + 3600000) / 1000, temp: 0, wind_speed: 0, snow_3h: 2.5 },
    { timestamp: (now + 7200000) / 1000, temp: -5, wind_speed: 1 },
  ] }] };
  const rows = forecastLocations(grid, now);
  assert.equal(rows[0].data[0].time, new Date(now + 3600000).toISOString());
  assert.equal(rows[0].data[0].temperature, 0);
  assert.equal(rows[0].data[0].snowfall_3hr, 2.5); // Provider units are mm, not cm.
  assert.equal(rows[0].data[1].snowfall_3hr, 0);
});
test('expired forecasts never render as current forecasts', () => {
  assert.deepEqual(forecastLocations({ weathers: [{ forecasts: [{ timestamp: 1746111600, temp: 12 }] }] }, now), []);
  assert.deepEqual(forecastLocations({}, now), []);
});

test('wet-bulb temperature matches psychrometric tables and stays at the air temperature when saturated', () => {
  // Psychrometric chart values at sea level: 20°C and 50% gives 13.8°C; 0°C and 50% gives -2.8 to -2.9°C.
  assert.ok(Math.abs(wetBulbTemperature(20, 50) - 13.8) <= 0.1);
  assert.ok(Math.abs(wetBulbTemperature(0, 50) + 2.85) <= 0.1);
  assert.equal(wetBulbTemperature(0, 100), 0);
  assert.equal(wetBulbTemperature(-5, 100), -5);
  assert.equal(wetBulbTemperature(-2, 80), -3);
  // Dry air allows snowmaking above freezing; humid air needs it colder.
  assert.ok(wetBulbTemperature(2, 30) <= -2);
  assert.ok(wetBulbTemperature(0, 70) > -2);
  // Thinner air at altitude evaporates more, so the wet bulb is lower.
  assert.ok(wetBulbTemperature(0, 50, 900) < wetBulbTemperature(0, 50));
  assert.equal(wetBulbTemperature('-3.5', '45'), wetBulbTemperature(-3.5, 45));
});
test('wet-bulb temperature is missing when temperature or humidity is', () => {
  for (const [t, rh] of [[null, 50], [0, null], [-999, 50], [0, -99], [0, 101], [undefined, undefined]]) {
    assert.equal(wetBulbTemperature(t, rh), null);
  }
});
test('snowmaking needs a wet bulb of -2°C or lower', () => {
  assert.equal(canMakeSnow(-2), true);
  assert.equal(canMakeSnow(-6.4), true);
  assert.equal(canMakeSnow(-1.9), false);
  assert.equal(canMakeSnow(null), false);
  assert.equal(canMakeSnow(undefined), false);
});
test('forecasts carry humidity and the wet-bulb temperature derived from it', () => {
  const grid = { weathers: [{ resort: 'Resort', name: 'Base', forecasts: [
    { timestamp: (now + 3600000) / 1000, temp: 0, humidity: 50 },
    { timestamp: (now + 7200000) / 1000, temp: -5 },
    { timestamp: (now + 10800000) / 1000, temp: 1, humidity: 140 },
  ] }] };
  const [first, second, third] = forecastLocations(grid, now)[0].data;
  assert.equal(first.humidity, 50);
  assert.equal(first.wet_bulb, wetBulbTemperature(0, 50));
  assert.equal(second.humidity, null);
  assert.equal(second.wet_bulb, null);
  assert.equal(third.humidity, null);
  assert.equal(third.wet_bulb, null);
});
test('an outage is most places stale while others still update', () => {
  const at = minutes => ({ data: [{ time: new Date(now - minutes * 60000).toISOString(), temperature: -3 }] });
  const time = minutes => new Date(now - minutes * 60000).toISOString();
  assert.equal(weatherOutageSince([at(10), at(200), at(180), at(240)], now), time(180));
  assert.equal(weatherOutageSince([at(10), at(20), at(180)], now), null);
  assert.equal(weatherOutageSince([at(10), at(180)], now), null);
  assert.equal(weatherOutageSince([at(180), at(200)], now), null);
  assert.equal(weatherOutageSince([], now), null);
  assert.equal(weatherOutageSince(null, now), null);
});
