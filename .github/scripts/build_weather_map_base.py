"""Build weather-map-base.json: coastlines and borders on the KMA 5 km forecast grid, for weather-map.mjs.

Input is Natural Earth 1:10m GeoJSON (public domain), from https://github.com/nvkelso/natural-earth-vector/tree/master/geojson:
ne_10m_coastline, ne_10m_land, ne_10m_minor_islands, ne_10m_admin_1_states_provinces_lines and
ne_10m_admin_0_boundary_lines_land.

  python3 .github/scripts/build_weather_map_base.py <directory with the three files>

Coordinates are grid units: x is the column and y the row counted from the south, both from 0, so a cell's centre
sits on whole numbers, as in the fetched grids.
"""

import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
# KMA's Lambert conformal conic grid (동네예보 격자): 5 km cells, standard parallels 30N and 60N, origin 126E 38N at
# column 42, row 135 when both count from 0.
RE, GRID, SLAT1, SLAT2, OLON, OLAT, XO, YO = 6371.00877, 5.0, 30.0, 60.0, 126.0, 38.0, 42.0, 135.0
BOX = (-160.0, -60.0, 330.0, 320.0)
TOLERANCE = 0.12


def projector():
  rad = math.pi / 180
  re = RE / GRID
  slat1, slat2, olon, olat = SLAT1 * rad, SLAT2 * rad, OLON * rad, OLAT * rad
  sn = math.log(math.cos(slat1) / math.cos(slat2)) / math.log(
    math.tan(math.pi / 4 + slat2 / 2) / math.tan(math.pi / 4 + slat1 / 2))
  sf = math.tan(math.pi / 4 + slat1 / 2) ** sn * math.cos(slat1) / sn
  ro = re * sf / math.tan(math.pi / 4 + olat / 2) ** sn

  def project(lon, lat):
    ra = re * sf / math.tan(math.pi / 4 + lat * rad / 2) ** sn
    theta = lon * rad - olon
    theta = (theta + math.pi) % (2 * math.pi) - math.pi
    theta *= sn
    return ra * math.sin(theta) + XO, ro - ra * math.cos(theta) + YO

  return project


def inside(point, margin=0.0):
  x, y = point
  return BOX[0] - margin <= x <= BOX[2] + margin and BOX[1] - margin <= y <= BOX[3] + margin


def clip(points):
  """Pieces of a line inside the box, each keeping one point beyond the edge so lines reach it."""
  pieces, current = [], []
  for index, point in enumerate(points):
    if inside(point):
      if not current and index:
        current.append(points[index - 1])
      current.append(point)
    elif current:
      current.append(point)
      pieces.append(current)
      current = []
  if current:
    pieces.append(current)
  return [piece for piece in pieces if len(piece) > 1]


def simplify(points, tolerance=TOLERANCE):
  """Douglas-Peucker."""
  if len(points) < 3:
    return points
  (x1, y1), (x2, y2) = points[0], points[-1]
  dx, dy = x2 - x1, y2 - y1
  length = math.hypot(dx, dy)
  best, split = -1.0, 0
  for index in range(1, len(points) - 1):
    px, py = points[index]
    distance = abs(dy * px - dx * py + x2 * y1 - y2 * x1) / length if length else math.hypot(px - x1, py - y1)
    if distance > best:
      best, split = distance, index
  if best <= tolerance:
    return [points[0], points[-1]]
  return simplify(points[:split + 1], tolerance)[:-1] + simplify(points[split:], tolerance)


def clip_polygon(points):
  """Sutherland-Hodgman against the box; the land polygons are drawn as a clip path, so edges along the box are fine."""
  edges = [(0, BOX[0], 1), (0, BOX[2], -1), (1, BOX[1], 1), (1, BOX[3], -1)]
  for axis, limit, side in edges:
    if not points:
      break
    keep = lambda p: (p[axis] - limit) * side >= 0
    out = []
    for index, point in enumerate(points):
      previous = points[index - 1]
      if keep(point) != keep(previous):
        t = (limit - previous[axis]) / (point[axis] - previous[axis])
        out.append(tuple(previous[k] + (point[k] - previous[k]) * t for k in range(2)))
      if keep(point):
        out.append(point)
    points = out
  return points


def rings(geometry):
  if geometry['type'] == 'Polygon':
    return geometry['coordinates']
  if geometry['type'] == 'MultiPolygon':
    return [ring for polygon in geometry['coordinates'] for ring in polygon]
  return []


def land(features, project):
  out = []
  for feature in features:
    for ring in rings(feature['geometry']):
      # Only rings near Korea; the rest of the world would project far outside the box (or, near a pole, nowhere).
      if not any(110 <= lon <= 146 and 26 <= lat <= 48 for lon, lat in ring):
        continue
      points = clip_polygon([project(lon, lat) for lon, lat in ring if lat > -60])
      if len(points) < 3:
        continue
      points = simplify(points + [points[0]])[:-1]
      if len(points) >= 3:
        out.append([coordinate for x, y in points for coordinate in (round(x, 2), round(y, 2))])
  return out


def lines(geometry):
  if geometry['type'] == 'LineString':
    return [geometry['coordinates']]
  if geometry['type'] == 'MultiLineString':
    return geometry['coordinates']
  return []


def layer(features, project):
  out = []
  for feature in features:
    for line in lines(feature['geometry']):
      for piece in clip([project(lon, lat) for lon, lat in line]):
        piece = simplify(piece)
        if len(piece) > 1:
          out.append([coordinate for x, y in piece for coordinate in (round(x, 2), round(y, 2))])
  return out


def main():
  source = Path(sys.argv[1])
  read = lambda name: json.loads((source / f'{name}.geojson').read_text(encoding='utf-8'))['features']
  project = projector()
  korea = {'KOR', 'PRK'}
  provinces = [f for f in read('ne_10m_admin_1_states_provinces_lines') if f['properties']['ADM0_A3'] in korea]
  borders = [f for f in read('ne_10m_admin_0_boundary_lines_land')
             if {f['properties']['ADM0_A3_L'], f['properties']['ADM0_A3_R']} & korea
             and f['properties']['FEATURECLA'] != 'Overlay limit']
  base = {
    'source': 'Natural Earth 1:10m (public domain)',
    'units': 'KMA 5 km grid cells; x east from column 0, y north from row 0; flat [x0, y0, x1, y1, ...] lines',
    # Closed rings, drawn with the even-odd rule so lakes and holes stay open.
    'land': land(read('ne_10m_land') + read('ne_10m_minor_islands'), project),
    'coast': layer(read('ne_10m_coastline'), project),
    'provinces': layer(provinces, project),
    'borders': layer(borders, project),
  }
  target = ROOT / 'weather-map-base.json'
  target.write_text(json.dumps(base, separators=(',', ':')) + '\n', encoding='utf-8')
  print(f'{target.name}: {sum(len(v) for k, v in base.items() if isinstance(v, list))} lines, '
        f'{target.stat().st_size // 1024} KiB')


if __name__ == '__main__':
  main()
