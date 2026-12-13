"""Fetch the KMA short-range forecast grid for the weather map.

Each run of the forecast (02, 05, ..., 23 KST) becomes one file per variable in OUT_DIR plus index.json:

  <var>-<YYYYMMDDHH>-<frames>.bin
                          zlib stream of nx * ny bytes per hourly frame. Frame 0 holds the codes, each later frame the
                          difference from the frame before it (mod 256), which compresses several times better.
                          Rows run south to north, as KMA sends them; 255 marks a cell without data (sea).
  index.json              run time, first frame time, frame count, grid projection and how codes map to values.

With --nowcast it fetches the latest 초단기예보 (ultra-short-range forecast) instead: the same grid, issued every hour
at half past for the six hours that follow, written as nowcast-<var>-<YYYYMMDDHHMM>.bin (frames as above) and
nowcast.json, laid out like index.json.

With --obs it fetches the latest 고해상도 격자 실황 (500 m objective analysis of station data) instead, averages it to
1 km on the part of the grid over South Korea, and writes obs-<var>-<YYYYMMDDHHMM>.bin (one frame, no deltas) and
obs.json. Its cells line up with the forecast grid: obs.json gives the forecast-grid position of the first cell.

The KMA gateway often hangs instead of answering, so every request has a short timeout and is retried. Frames that
arrived are kept in WORK_DIR, and the next cron run picks up where this one stopped.
"""

import argparse
import json
import os
import re
import sys
import threading
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path

import pytz
import requests

KST = pytz.timezone('Asia/Seoul')
NX, NY = 149, 253
CELLS = NX * NY
MISSING = 255
RUN_HOURS = (2, 5, 8, 11, 14, 17, 20, 23)
# KMA publishes a run about ten minutes after its base time.
PUBLISH_DELAY = timedelta(minutes=15)
# The grid is hourly for about 67 hours. Past that, requests are answered with frames that already came, in turns
# (68, 70 the same; 69, 71, 73 the same), so the fetch stops before the first lead that repeats one of the two before.
MAX_LEAD_HOURS = 80
GRID = {'nx': NX, 'ny': NY, 'km': 5.0, 'slat1': 30.0, 'slat2': 60.0, 'olon': 126.0, 'olat': 38.0, 'xo': 42.0, 'yo': 135.0}
URL = 'https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-dfs_shrt_grd'

# Codes 0-254 map to values piecewise linearly: each segment is [first code, value at that code, value per code].
VARIABLES = {
  'tmp': {'kma': 'TMP', 'unit': '°C', 'segments': [[0, -50.0, 0.5]]},
  'pcp': {'kma': 'PCP', 'unit': 'mm', 'segments': [[0, 0.0, 0.1], [100, 10.0, 0.5]]},
  'sno': {'kma': 'SNO', 'unit': 'cm', 'segments': [[0, 0.0, 0.05]]},
  'reh': {'kma': 'REH', 'unit': '%', 'segments': [[0, 0.0, 1.0]]},
  # Wind changes a lot from hour to hour, so coarser steps keep its files near half a megabyte each.
  'wsd': {'kma': 'WSD', 'unit': 'm/s', 'segments': [[0, 0.0, 0.5]]},
  'vec': {'kma': 'VEC', 'unit': '°', 'segments': [[0, 0.0, 7.5]]},
}

# 초단기예보: issued at HH:30 for HH+1 to HH+6 and out about 13 minutes later. KMA refreshes the grid every ten
# minutes as well, but the half-hour issue is the official one. Leads past the sixth come back as 0 on every land cell.
NOWCAST_URL = 'https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-dfs_vsrt_grd'
NOWCAST_DELAY = timedelta(minutes=15)
NOWCAST_LEADS = 6
# The same fields as the forecast, with other names for temperature and 1-hour rain (whole mm on the grid). SNO is
# 1-hour new snow in cm, as in the forecast.
NOWCAST_VARIABLES = {name: {**spec, 'kma': {'tmp': 'T1H', 'pcp': 'RN1'}.get(name, spec['kma'])}
                     for name, spec in VARIABLES.items()}

# What sets the two products apart when fetching and publishing.
FORECAST = {'url': URL, 'tmfc': '%Y%m%d%H', 'vars': VARIABLES, 'leads': MAX_LEAD_HOURS, 'prefix': '', 'index': 'index.json',
            'source': 'KMA short-range forecast grid'}
NOWCAST = {'url': NOWCAST_URL, 'tmfc': '%Y%m%d%H%M', 'vars': NOWCAST_VARIABLES, 'leads': NOWCAST_LEADS, 'prefix': 'nowcast-',
           'index': 'nowcast.json', 'source': 'KMA ultra-short-range forecast grid'}


def encode(value, segments):
  """Code for a value: the nearest code of the last segment that starts at or below it, clamped to 0-254."""
  if value is None:
    return MISSING
  start, base, step = segments[0]
  for segment in segments:
    if value >= segment[1]:
      start, base, step = segment
  return max(0, min(254, start + round((value - base) / step)))


def decode(code, segments):
  if code == MISSING:
    return None
  start, base, step = segments[0]
  for segment in segments:
    if code >= segment[0]:
      start, base, step = segment
  return base + (code - start) * step


def parse_grid(text):
  """The nx * ny values of a KMA grid response, None for missing cells. Raises ValueError for anything else."""
  tokens = [token for token in re.split(r'[,\s]+', text) if token]
  if len(tokens) != CELLS:
    raise ValueError(f'expected {CELLS} values, got {len(tokens)}')
  values = [float(token) for token in tokens]
  return [None if value <= -90 else value for value in values]


def encode_grid(values, name):
  segments = VARIABLES[name]['segments']
  if name == 'vec':
    # Directions wrap: 360° is 0°.
    return bytes(MISSING if value is None else round(value / 7.5) % 48 for value in values)
  return bytes(encode(value, segments) for value in values)


def pack_frames(frames):
  out = bytearray(frames[0])
  for previous, frame in zip(frames, frames[1:]):
    out += bytes((b - a) & 0xFF for a, b in zip(previous, frame))
  return zlib.compress(bytes(out), 9)


def unpack_frames(blob, count):
  raw = zlib.decompress(blob)
  frames = [bytearray(raw[:CELLS])]
  for index in range(1, count):
    delta = raw[index * CELLS:(index + 1) * CELLS]
    frames.append(bytearray((a + d) & 0xFF for a, d in zip(frames[-1], delta)))
  return [bytes(frame) for frame in frames]


def latest_runs(now):
  """The newest run that should be out by now, then the one before it."""
  ready = now - PUBLISH_DELAY
  run = ready.replace(minute=0, second=0, microsecond=0)
  while run.hour not in RUN_HOURS:
    run -= timedelta(hours=1)
  previous = run - timedelta(hours=1)
  while previous.hour not in RUN_HOURS:
    previous -= timedelta(hours=1)
  return [run, previous]


class RunCache:
  """Frames of one run on disk: <var>/<lead>.u8 for data, <var>/<lead>.none for a lead past the end of the run."""

  def __init__(self, work_dir, run):
    self.dir = Path(work_dir) / run.strftime('%Y%m%d%H')

  def path(self, name, lead, suffix):
    return self.dir / name / f'{lead:02d}.{suffix}'

  def get(self, name, lead):
    data = self.path(name, lead, 'u8')
    if data.exists():
      return data.read_bytes()
    return False if self.path(name, lead, 'none').exists() else None

  def put(self, name, lead, frame):
    target = self.path(name, lead, 'u8' if frame else 'none')
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_suffix('.tmp')
    temp.write_bytes(frame or b'')
    os.replace(temp, target)

  def last_lead(self, leads=MAX_LEAD_HOURS, repeats=True):
    """The last hourly lead, or None while the end of the run is not known yet. repeats: frames that come again mark
    the end too (the short-range forecast; the nowcast ends in zeros, which fetch_frame reports as no data)."""
    recent = []
    for lead in range(1, leads + 1):
      frame = self.get('tmp', lead)
      if frame is None:
        return None
      if frame is False:
        return lead - 1
      if repeats and frame in recent:
        return max(0, lead - 3)
      recent = [recent[-1], frame] if recent else [frame]
    return leads


def fetch_frame(run, lead, name, key, attempts=5, session=None, product=FORECAST):
  """Codes for one variable at one lead time, False if the run has no data that far, None if KMA did not answer."""
  # A nowcast issued at HH:30 has its first lead at HH+1, so the hour of run + lead is the valid hour for both.
  params = {'tmfc': run.strftime(product['tmfc']), 'tmef': (run + timedelta(hours=lead)).strftime('%Y%m%d%H'),
            'vars': product['vars'][name]['kma'], 'authKey': key}
  get = session.get if session else requests.get
  for _ in range(attempts):
    try:
      # Answers come within a second; a request that takes longer hangs until it times out, so give up early.
      response = get(product['url'], params=params, timeout=(2.5, 2.5))
      if response.status_code != 200:
        continue
      values = parse_grid(response.text)
    except (requests.RequestException, ValueError):
      continue
    if all(value is None for value in values):
      return False
    # Past its last lead the nowcast answers with 0 on every land cell; a real temperature field never is.
    if name == 'tmp' and not any(values):
      return False
    return encode_grid(values, name)
  return None


def fill_run(cache, run, key, deadline, workers=12, fetch=fetch_frame, product=FORECAST):
  """Fetch what the cache lacks for this run until the deadline. Returns the lead count once every frame is in."""
  local = threading.local()

  def task(name, lead):
    if time.monotonic() > deadline:
      return
    if not hasattr(local, 'session'):
      local.session = requests.Session()
    frame = fetch(run, lead, name, key, session=local.session, product=product)
    if frame is not None:
      cache.put(name, lead, frame)

  names, leads = product['vars'], product['leads']
  with ThreadPoolExecutor(workers) as pool:
    # Temperature first: its first lead without data marks the end of the run for every variable.
    list(pool.map(lambda lead: task('tmp', lead),
                  [lead for lead in range(1, leads + 1) if cache.get('tmp', lead) is None]))
    last = cache.last_lead(leads, product is FORECAST)
    if not last:
      return None
    jobs = [(name, lead) for name in names if name != 'tmp' for lead in range(1, last + 1)
            if cache.get(name, lead) is None]
    list(pool.map(lambda job: task(*job), jobs))
  missing = [(name, lead) for name in names for lead in range(1, last + 1) if not cache.get(name, lead)]
  return None if missing else last


def leading_frames(cache, last=None):
  """Leads from 1 up that every variable has, for publishing a run before all of it has arrived."""
  count = 0
  for lead in range(1, (last or MAX_LEAD_HOURS) + 1):
    if not all(cache.get(name, lead) for name in VARIABLES):
      break
    count = lead
  return count


def publish(out_dir, cache, run, count, complete, now, product=FORECAST):
  out = Path(out_dir)
  out.mkdir(parents=True, exist_ok=True)
  nowcast = product is NOWCAST
  previous = read_index(out_dir, product)
  variables = {}
  for name, spec in product['vars'].items():
    blob = pack_frames([cache.get(name, lead) for lead in range(1, count + 1)])
    # The frame count is in the name because a partial run is published again once complete, and nginx lets
    # browsers keep these files without asking again. Nowcasts are only published whole.
    file = f'nowcast-{name}-{run:%Y%m%d%H%M}.bin' if nowcast else f'{name}-{run:%Y%m%d%H}-{count}.bin'
    temp = out / f'.{file}.tmp'
    temp.write_bytes(blob)
    os.chmod(temp, 0o644)
    os.replace(temp, out / file)
    variables[name] = {'file': file, 'unit': spec['unit'], 'segments': spec['segments']}
  index = {'run': run.isoformat(), 'start': (run.replace(minute=0) + timedelta(hours=1)).isoformat(), 'step_hours': 1,
           'frames': count, 'complete': complete, 'generated': now.isoformat(timespec='seconds'), 'missing': MISSING,
           'grid': GRID, 'vars': variables, 'source': product['source']}
  temp = out / f'.{product["index"]}.tmp'
  temp.write_text(json.dumps(index, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
  os.chmod(temp, 0o644)
  os.replace(temp, out / product['index'])
  # Files of older runs go once the index no longer points at them; open pages may still be reading the last one.
  # Each product only clears its own files: <var>-<run>-<count>.bin or nowcast-<var>-<run>.bin.
  if nowcast:
    keep = {spec['file'] for each in (index, previous or {}) for spec in each.get('vars', {}).values()}
    for path in out.glob('nowcast-*.bin'):
      if path.name not in keep:
        path.unlink(missing_ok=True)
  else:
    stamps = {run.strftime('%Y%m%d%H'), (run - timedelta(hours=3)).strftime('%Y%m%d%H')}
    for path in out.glob('*-*-*.bin'):
      name, stamp = path.name.split('-')[:2]
      if name in VARIABLES and stamp not in stamps:
        path.unlink(missing_ok=True)


def prune_work(work_dir, runs):
  import shutil
  keep = {run.strftime('%Y%m%d%H') for run in runs}
  for path in Path(work_dir).glob('20*'):
    if path.is_dir() and path.name not in keep:
      shutil.rmtree(path, ignore_errors=True)


def read_index(out_dir, product=FORECAST):
  try:
    return json.loads((Path(out_dir) / product['index']).read_text(encoding='utf-8'))
  except (OSError, ValueError):
    return None


OBS_URL = 'https://apihub.kma.go.kr/api/typ01/url/sfc_grid_nc_down.php'
# The analysis lags about 35 minutes; snow depth comes every 30 minutes, everything else every 5.
OBS_DELAY = timedelta(minutes=40)
OBS_STEP_MINUTES = 30
# The 500 m grid: 2049 x 2049 cells, rows from the south, 126E 38N at column 880, row 1540 (from 0). Its land and
# coastal cells fall inside the crop below, which halves to 675 x 645 cells of 1 km.
OBS_ORIGIN = (880, 1540)
OBS_CROP = (600, 430, 1350, 1290)   # first column, first row, columns, rows (even, for 2 x 2 blocks)
OBS_VARIABLES = {
  'tmp': {'obs': 'ta', 'unit': '°C', 'segments': [[0, -50.0, 0.5]]},
  'reh': {'obs': 'hm', 'unit': '%', 'segments': [[0, 0.0, 1.0]]},
  'pcp': {'obs': 'rn_60m', 'unit': 'mm', 'segments': [[0, 0.0, 0.1], [100, 10.0, 0.5]]},
  'snd': {'obs': 'sd_tot', 'unit': 'cm', 'segments': [[0, 0.0, 0.5], [100, 50.0, 2.0]]},
  'wsd': {'obs': 'wind', 'unit': 'm/s', 'segments': [[0, 0.0, 0.2]]},
  'vec': {'obs': 'wind', 'unit': '°', 'segments': [[0, 0.0, 1.5]]},
}


def obs_grid():
  column, row, columns, rows = OBS_CROP
  # A 1 km cell's centre lies between its four 500 m cells; ten 500 m cells make one 5 km forecast cell.
  return {'nx': columns // 2, 'ny': rows // 2, 'step': 0.2,
          'x0': round(GRID['xo'] + (column + 0.5 - OBS_ORIGIN[0]) / 10, 4),
          'y0': round(GRID['yo'] + (row + 0.5 - OBS_ORIGIN[1]) / 10, 4)}


def obs_time(now):
  ready = now - OBS_DELAY
  return ready.replace(minute=ready.minute - ready.minute % OBS_STEP_MINUTES, second=0, microsecond=0)


def block_mean(array, valid):
  """2 x 2 means of the crop over valid cells; NaN where none of the four is valid."""
  import numpy as np
  column, row, columns, rows = OBS_CROP
  data = np.where(valid, array, 0.0)[row:row + rows, column:column + columns]
  count = valid[row:row + rows, column:column + columns].astype(np.float32)
  shape = (rows // 2, 2, columns // 2, 2)
  total, weight = data.reshape(shape).sum(axis=(1, 3)), count.reshape(shape).sum(axis=(1, 3))
  with np.errstate(invalid='ignore', divide='ignore'):
    return np.where(weight > 0, total / weight, np.nan)


def read_obs(blob, product):
  """1 km fields from one downloaded NetCDF file: {name: float array}, NaN for no data."""
  import io
  import h5py
  import numpy as np
  with h5py.File(io.BytesIO(blob), 'r') as file:
    def field(name):
      data = file[name][...].astype(np.float32)
      valid = data > -9000
      return data / float(file[name].attrs.get('data_scale', [10.0])[0]), valid
    if product == 'wind':
      speed, valid = field('ws')
      # Directions are averaged as vectors; VEC is where the wind comes from.
      u, _ = field('uu')
      v, _ = field('vv')
      mu, mv = block_mean(u, valid), block_mean(v, valid)
      return {'wsd': block_mean(speed, valid), 'vec': (np.degrees(np.arctan2(-mu, -mv)) + 360) % 360}
    value, valid = field('data')
    if product == 'sd_tot':
      value = np.maximum(value, 0)   # The analysis dips below zero next to snow; there is no negative depth.
    return {'value': block_mean(value, valid)}


def encode_array(values, name):
  import numpy as np
  segments = OBS_VARIABLES[name]['segments']
  out = np.full(values.shape, MISSING, dtype=np.uint8)
  valid = ~np.isnan(values)
  if name == 'vec':
    out[valid] = np.round(values[valid] / 1.5).astype(np.int64) % 240
    return out
  codes = np.zeros(values.shape)
  for start, base, step in segments:
    above = valid & (values >= base)
    codes[above] = start + np.round((values[above] - base) / step)
  out[valid] = np.clip(codes[valid], 0, 254)
  return out


def fetch_obs_file(product, when, key, attempts=5):
  params = {'obs': product, 'tm': when.strftime('%Y%m%d%H%M'), 'authKey': key}
  for _ in range(attempts):
    try:
      response = requests.get(OBS_URL, params=params, timeout=(2.5, 20))
    except requests.RequestException:
      continue
    if response.status_code == 200 and response.content[:4] == b'\x89HDF':
      return response.content
  return None


def update_obs(out_dir, key, now, fetch=fetch_obs_file):
  when = obs_time(now)
  out = Path(out_dir)
  try:
    current = json.loads((out / 'obs.json').read_text(encoding='utf-8'))
  except (OSError, ValueError):
    current = None
  if current and datetime.fromisoformat(current['time']) >= when:
    log(f'observations at {when:%H:%M} already published')
    return
  fields = {}
  for product in dict.fromkeys(spec['obs'] for spec in OBS_VARIABLES.values()):
    blob = fetch(product, when, key)
    if blob is None:
      log(f'observations at {when:%H:%M} not available yet ({product})')
      return
    read = read_obs(blob, product)
    for name, spec in OBS_VARIABLES.items():
      if spec['obs'] == product:
        fields[name] = read.get(name, read.get('value'))
  out.mkdir(parents=True, exist_ok=True)
  stamp = when.strftime('%Y%m%d%H%M')
  variables = {}
  for name, spec in OBS_VARIABLES.items():
    file = f'obs-{name}-{stamp}.bin'
    temp = out / f'.{file}.tmp'
    temp.write_bytes(zlib.compress(encode_array(fields[name], name).tobytes(), 9))
    os.chmod(temp, 0o644)
    os.replace(temp, out / file)
    variables[name] = {'file': file, 'unit': spec['unit'], 'segments': spec['segments']}
  index = {'time': when.isoformat(), 'generated': now.isoformat(timespec='seconds'), 'missing': MISSING,
           'grid': obs_grid(), 'vars': variables, 'source': 'KMA high-resolution surface analysis (500 m), 1 km means'}
  temp = out / '.obs.json.tmp'
  temp.write_text(json.dumps(index, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
  os.chmod(temp, 0o644)
  os.replace(temp, out / 'obs.json')
  keep = {stamp, current and datetime.fromisoformat(current['time']).strftime('%Y%m%d%H%M')}
  for path in out.glob('obs-*.bin'):
    if path.stem.split('-')[-1] not in keep:
      path.unlink(missing_ok=True)
  log(f'published observations at {when:%H:%M}')


def log(message):
  print(f'Weather map: {message}', flush=True)


def update(out_dir, work_dir, key, now, budget=240, fetch=fetch_frame):
  deadline = time.monotonic() + budget
  runs = latest_runs(now)
  prune_work(work_dir, runs)
  index = read_index(out_dir)
  published = datetime.fromisoformat(index['run']) if index else None
  for run in runs:
    if published and published >= run and index.get('complete'):
      log(f'run {run:%Y%m%d%H} already published')
      return
    cache = RunCache(work_dir, run)
    last = fill_run(cache, run, key, deadline, fetch=fetch)
    if last:
      publish(out_dir, cache, run, last, True, now)
      log(f'published run {run:%Y%m%d%H}, {last} frames')
      return
    count = leading_frames(cache, cache.last_lead())
    # A partial newer run beats a complete older one once it covers two days.
    if count >= 48 and (not published or published < run):
      publish(out_dir, cache, run, count, False, now)
      log(f'published {count} frames of run {run:%Y%m%d%H}, rest pending')
      return
    if count:
      log(f'run {run:%Y%m%d%H} has {count} frames so far')
      return
    log(f'run {run:%Y%m%d%H} has nothing to publish yet')


def latest_nowcasts(now):
  """The newest half-hour nowcast that should be out by now, then the one an hour before."""
  ready = now - NOWCAST_DELAY
  run = ready.replace(minute=30, second=0, microsecond=0)
  if ready.minute < 30:
    run -= timedelta(hours=1)
  return [run, run - timedelta(hours=1)]


def update_nowcast(out_dir, work_dir, key, now, budget=45, fetch=fetch_frame):
  deadline = time.monotonic() + budget
  runs = latest_nowcasts(now)
  work = Path(work_dir) / 'nowcast'
  prune_work(work, runs)
  index = read_index(out_dir, NOWCAST)
  published = datetime.fromisoformat(index['run']) if index else None
  for run in runs:
    if published and published >= run:
      log(f'nowcast {run:%Y%m%d%H%M} already published')
      return
    cache = RunCache(work, run)
    last = fill_run(cache, run, key, deadline, fetch=fetch, product=NOWCAST)
    if last:
      publish(out_dir, cache, run, last, True, now, NOWCAST)
      log(f'published nowcast {run:%Y%m%d%H%M}, {last} frames')
      return
    log(f'nowcast {run:%Y%m%d%H%M} not complete yet')


def main():
  parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
  parser.add_argument('--out', required=True, help='published directory, e.g. /var/www/ski/weather-map-data')
  parser.add_argument('--work', help='directory for frames between runs (forecasts only)')
  mode = parser.add_mutually_exclusive_group()
  mode.add_argument('--obs', action='store_true', help='publish the latest observations instead of the forecast')
  mode.add_argument('--nowcast', action='store_true', help='publish the latest 초단기예보 instead of the forecast')
  parser.add_argument('--budget', type=float, default=240, help='seconds to spend fetching')
  args = parser.parse_args()
  key = os.environ.get('KMA_API_KEY')
  if not key:
    sys.exit('KMA_API_KEY is not set')
  if args.obs:
    update_obs(args.out, key, datetime.now(KST))
  elif not args.work:
    parser.error('--work is required for the forecasts')
  elif args.nowcast:
    update_nowcast(args.out, args.work, key, datetime.now(KST), args.budget)
  else:
    update(args.out, args.work, key, datetime.now(KST), args.budget)


if __name__ == '__main__':
  main()
