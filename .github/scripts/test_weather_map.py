import importlib.util
import json
import tempfile
import time
import unittest
import zlib
from datetime import datetime
from pathlib import Path

import pytz

spec = importlib.util.spec_from_file_location('weather_map', Path(__file__).with_name('fetch_weather_map.py'))
wm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wm)
KST = pytz.timezone('Asia/Seoul')


def grid_text(value=None, land=(10, 20)):
  """A KMA-style response: 20 values to a line, -99 except for a few land cells."""
  values = [-99.0] * wm.CELLS
  for cell in land:
    values[cell] = 1.5 if value is None else value
  lines = [', '.join(f'{v:7.2f}' for v in values[i:i + 20]) + ',' for i in range(0, len(values), 20)]
  return '\n'.join(lines)


class CodecTests(unittest.TestCase):
  def test_codes_round_trip_within_half_a_step(self):
    for name, value in [('tmp', -12.3), ('tmp', 31.0), ('pcp', 0.4), ('pcp', 27.0), ('sno', 1.2), ('reh', 87), ('wsd', 9.6)]:
      segments = wm.VARIABLES[name]['segments']
      code = wm.encode(value, segments)
      self.assertLess(code, wm.MISSING)
      step = [s for s in segments if code >= s[0]][-1][2]
      self.assertLessEqual(abs(wm.decode(code, segments) - value), step / 2 + 1e-9, (name, value))

  def test_codes_clamp_and_mark_missing(self):
    segments = wm.VARIABLES['tmp']['segments']
    self.assertEqual(wm.encode(-80, segments), 0)
    self.assertEqual(wm.encode(200, segments), 254)
    self.assertEqual(wm.encode(None, segments), wm.MISSING)
    self.assertIsNone(wm.decode(wm.MISSING, segments))

  def test_directions_wrap(self):
    codes = wm.encode_grid([None, 0.0, 359.0, 180.0] + [None] * (wm.CELLS - 4), 'vec')
    self.assertEqual(list(codes[:4]), [wm.MISSING, 0, 0, 24])

  def test_parse_grid_reads_wrapped_lines_and_rejects_short_answers(self):
    values = wm.parse_grid(grid_text())
    self.assertEqual(len(values), wm.CELLS)
    self.assertEqual(values[10], 1.5)
    self.assertIsNone(values[0])
    with self.assertRaises(ValueError):
      wm.parse_grid('<html>error</html>')

  def test_frames_pack_as_deltas_and_unpack(self):
    frames = [bytes([5, 255, 7] * 3) + bytes(wm.CELLS - 9), bytes([4, 255, 9] * 3) + bytes(wm.CELLS - 9)]
    blob = wm.pack_frames(frames)
    raw = zlib.decompress(blob)
    self.assertEqual(raw[wm.CELLS], 255)   # 4 - 5 mod 256
    self.assertEqual(wm.unpack_frames(blob, 2), frames)


class RunTests(unittest.TestCase):
  def test_latest_runs_wait_for_publication(self):
    runs = wm.latest_runs(KST.localize(datetime(2026, 12, 13, 5, 10)))
    self.assertEqual([r.hour for r in runs], [2, 23])
    runs = wm.latest_runs(KST.localize(datetime(2026, 12, 13, 5, 20)))
    self.assertEqual([r.hour for r in runs], [5, 2])

  def test_last_lead_stops_before_frames_repeat(self):
    with tempfile.TemporaryDirectory() as work:
      cache = wm.RunCache(work, datetime(2026, 12, 13, 5))
      frame = lambda n: bytes([n % 250]) * wm.CELLS
      for lead in range(1, 68):
        cache.put('tmp', lead, frame(lead))
      self.assertIsNone(cache.last_lead())
      # Past the hourly part KMA answers with earlier frames in turns.
      for lead, repeat in zip(range(68, wm.MAX_LEAD_HOURS + 1), [100, 101, 100, 101, 102, 101, 102] * 3):
        cache.put('tmp', lead, frame(repeat))
      self.assertEqual(cache.last_lead(), 67)

  def test_last_lead_ends_at_a_lead_without_data(self):
    with tempfile.TemporaryDirectory() as work:
      cache = wm.RunCache(work, datetime(2026, 12, 13, 5))
      for lead in range(1, 4):
        cache.put('tmp', lead, bytes([lead]) * wm.CELLS)
      cache.put('tmp', 4, False)
      self.assertEqual(cache.last_lead(), 3)

  def test_last_lead_is_zero_when_the_first_frames_repeat(self):
    with tempfile.TemporaryDirectory() as work:
      cache = wm.RunCache(work, datetime(2026, 12, 13, 5))
      for lead in range(1, wm.MAX_LEAD_HOURS + 1):
        cache.put('tmp', lead, bytes(wm.CELLS))
      self.assertEqual(cache.last_lead(), 0)

  def test_update_publishes_a_complete_run_and_skips_it_next_time(self):
    calls = []

    def fetch(run, lead, name, key, session=None):
      calls.append((name, lead))
      if lead > 3:
        return False
      return wm.encode_grid(wm.parse_grid(grid_text(value=lead)), name)

    now = KST.localize(datetime(2026, 12, 13, 5, 30))
    with tempfile.TemporaryDirectory() as out, tempfile.TemporaryDirectory() as work:
      wm.update(out, work, 'key', now, budget=30, fetch=fetch)
      index = json.loads((Path(out) / 'index.json').read_text())
      self.assertEqual(index['frames'], 3)
      self.assertTrue(index['complete'])
      self.assertEqual(index['vars']['tmp']['file'], 'tmp-2026121305-3.bin')
      self.assertEqual(index['start'], '2026-12-13T06:00:00+09:00')
      blob = (Path(out) / index['vars']['tmp']['file']).read_bytes()
      frames = wm.unpack_frames(blob, 3)
      self.assertEqual(wm.decode(frames[2][10], index['vars']['tmp']['segments']), 3.0)
      count = len(calls)
      wm.update(out, work, 'key', now, budget=30, fetch=fetch)
      self.assertEqual(len(calls), count)

  def test_update_keeps_fetching_where_it_stopped(self):
    answered = set()

    def fetch(run, lead, name, key, session=None):
      if lead > 50:
        return False
      # The first pass gets every other frame, as when the gateway hangs on half the requests.
      if (name, lead) not in answered and (lead + len(name)) % 2:
        answered.add((name, lead))
        return None
      return wm.encode_grid(wm.parse_grid(grid_text(value=lead / 2)), name)

    now = KST.localize(datetime(2026, 12, 13, 5, 30))
    with tempfile.TemporaryDirectory() as out, tempfile.TemporaryDirectory() as work:
      wm.update(out, work, 'key', now, budget=30, fetch=fetch)
      self.assertFalse((Path(out) / 'index.json').exists())
      wm.update(out, work, 'key', now, budget=30, fetch=fetch)
      self.assertEqual(json.loads((Path(out) / 'index.json').read_text())['frames'], 50)

  def test_deadline_stops_new_requests(self):
    with tempfile.TemporaryDirectory() as work:
      cache = wm.RunCache(work, datetime(2026, 12, 13, 5))
      calls = []
      wm.fill_run(cache, datetime(2026, 12, 13, 5), 'key', time.monotonic() - 1,
                  fetch=lambda *args, **kwargs: calls.append(args))
      self.assertEqual(calls, [])


class ObservationTests(unittest.TestCase):
  def test_obs_cells_line_up_with_the_forecast_grid(self):
    grid = wm.obs_grid()
    self.assertEqual((grid['nx'], grid['ny'], grid['step']), (675, 645, 0.2))
    # The 500 m origin cell (126E 38N) is forecast cell (42, 135); 1 km cell centres sit 0.05 cells past 500 m ones.
    column, row = wm.OBS_CROP[:2]
    self.assertAlmostEqual(grid['x0'] + (wm.OBS_ORIGIN[0] - column - 0.5) / 10, 42)
    self.assertAlmostEqual(grid['y0'] + (wm.OBS_ORIGIN[1] - row - 0.5) / 10, 135)

  def test_obs_time_steps_back_past_the_delay(self):
    self.assertEqual(wm.obs_time(KST.localize(datetime(2026, 12, 13, 5, 45))).strftime('%H:%M'), '05:00')
    self.assertEqual(wm.obs_time(KST.localize(datetime(2026, 12, 13, 6, 9))).strftime('%H:%M'), '05:00')
    self.assertEqual(wm.obs_time(KST.localize(datetime(2026, 12, 13, 6, 10))).strftime('%H:%M'), '05:30')


try:
  import numpy as np
except ImportError:   # The cron image has numpy; a bare checkout may not.
  np = None


@unittest.skipIf(np is None, 'numpy is not installed')
class ObservationArrayTests(unittest.TestCase):
  def test_block_mean_skips_missing_cells(self):
    shape = (2049, 2049)
    data = np.zeros(shape, dtype=np.float32)
    valid = np.zeros(shape, dtype=bool)
    column, row = wm.OBS_CROP[:2]
    data[row, column], valid[row, column] = 4.0, True
    data[row + 1, column + 1], valid[row + 1, column + 1] = 2.0, True
    mean = wm.block_mean(data, valid)
    self.assertEqual(mean.shape, (645, 675))
    self.assertAlmostEqual(float(mean[0, 0]), 3.0)
    self.assertTrue(np.isnan(mean[0, 1]))

  def test_encode_array_matches_scalar_codes(self):
    values = np.array([[np.nan, -3.2, 12.6, 0.0]])
    self.assertEqual(wm.encode_array(values, 'tmp').tolist(), [[255, 94, 125, 100]])
    depths = np.array([[30.0, 51.0, 400.0]])
    self.assertEqual(wm.encode_array(depths, 'snd').tolist(), [[60, 100, 254]])


if __name__ == '__main__':
  unittest.main()
