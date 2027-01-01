const fields = ['temperature', 'humidity', 'wind_speed', 'rainfall', 'snow_cover', 'snowfall_3hr'];

export function weatherValue(field, value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || [-99, -99.9, -999, -9999].includes(number)) return null;
  if (field === 'temperature') return number >= -90 && number <= 60 ? number : null;
  return number < 0 || field === 'humidity' && number > 100 ? null : number;
}

const saturationVapourPressure = temperature => 6.1094 * Math.exp(17.625 * temperature / (temperature + 243.04));

// Wet-bulb temperature (°C, one decimal) from air temperature (°C) and relative humidity (%), or null when either is
// missing. It solves the psychrometer equation e = ew(Tw) - 6.53e-4 (1 + 9.44e-4 Tw) p (T - Tw) (WMO-No. 8, annex 4.B)
// with the Magnus formula over water (Alduchov and Eskridge 1996) by bisection; Stull (2011) runs 0.5 to 0.7°C too cold
// around freezing, where snowmaking is decided. Sea-level pressure is the default because resorts give no elevation:
// at a base 1,000 m up the true value is 0.1 to 0.5°C lower, so the snowmaking mark errs on the cautious side.
export function wetBulbTemperature(temperature, humidity, pressure = 1013.25) {
  const t = weatherValue('temperature', temperature);
  const rh = weatherValue('humidity', humidity);
  if (t === null || rh === null) return null;
  const vapour = rh / 100 * saturationVapourPressure(t);
  let low = t - 60, high = t;
  for (let step = 0; step < 50; step++) {
    const middle = (low + high) / 2;
    const excess = saturationVapourPressure(middle) - 6.53e-4 * (1 + 9.44e-4 * middle) * pressure * (t - middle) - vapour;
    if (excess > 0) high = middle; else low = middle;
  }
  return Math.round((low + high) / 2 * 10) / 10 || 0;
}

// Snow guns need a wet-bulb temperature of about -2°C or lower.
export const SNOWMAKING_WET_BULB = -2;
export function canMakeSnow(wetBulb) {
  return typeof wetBulb === 'number' && wetBulb <= SNOWMAKING_WET_BULB;
}

export function latestWeather(location, now = Date.now()) {
  let latest = null;
  for (const row of location?.data || []) {
    const time = Date.parse(row.time);
    if (!Number.isFinite(time) || time > now) continue;
    const clean = { ...row, ...Object.fromEntries(fields.map(field => [field, weatherValue(field, row[field])])) };
    if (fields.every(field => clean[field] === null)) continue;
    if (!latest || time > Date.parse(latest.time)) latest = clean;
  }
  return latest;
}

export function isWeatherStale(point, now = Date.now()) {
  return now - Date.parse(point.time) > 2 * 60 * 60 * 1000;
}

// When most places have gone stale while others still update, the KMA source is down: returns the newest time among the
// stale ones, or null. Everything stale at once means this copy is old (offline, a sleeping tab), not that KMA failed.
export function weatherOutageSince(locations, now = Date.now()) {
  const points = (locations || []).map(location => latestWeather(location, now)).filter(Boolean);
  const stale = points.filter(point => isWeatherStale(point, now));
  if (stale.length === points.length || stale.length * 2 <= points.length) return null;
  return stale.reduce((newest, point) => Date.parse(point.time) > Date.parse(newest) ? point.time : newest, stale[0].time);
}

export function weatherTimeParts(time) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(time)).map(({ type, value }) => [type, value]));
  return { month: parts.month, day: parts.day, hours: parts.hour, minutes: parts.minute };
}

export function forecastLocations(grid, now = Date.now()) {
  if (!Array.isArray(grid?.weathers)) return [];
  return grid.weathers.flatMap(location => {
    const data = (location.forecasts || []).flatMap(row => {
      const time = typeof row.timestamp === 'number' ? row.timestamp * 1000 : Date.parse(row.timestamp);
      const temperature = weatherValue('temperature', row.temp);
      if (!Number.isFinite(time) || time <= now || time > now + 120 * 3600000 || temperature === null) return [];
      const humidity = weatherValue('humidity', row.humidity);
      return [{ time: new Date(time).toISOString(), temperature, humidity,
        wet_bulb: wetBulbTemperature(temperature, humidity),
        wind_speed: weatherValue('wind_speed', row.wind_speed),
        snowfall_3hr: weatherValue('snowfall_3hr', row.snow_3h ?? 0) }];
    }).sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    return data.length ? [{ resort: location.resort, name: location.name, data, update_time: grid.last_fetch_time }] : [];
  });
}
