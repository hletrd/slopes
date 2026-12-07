#!/usr/bin/env python3
"""Builds per-resort slope map data from OpenStreetMap and the AWS Terrain Tiles elevation model.

For each Korean resort with ski runs in OSM, it writes
  maps/<id>.json  runs and lifts in heightmap pixel coordinates, plus the grid's scale and elevation range
  maps/<id>.png   the Terrarium-encoded elevation crop under them (height = R*256 + G + B/256 - 32768 m)
and maps/index.json listing the resorts that have a map. The page draws the runs as SVG and drapes that
over the elevation mesh for the 3D view. OSM and the elevation model change rarely, so this runs by hand
and the output is committed.

Data: (c) OpenStreetMap contributors, ODbL. Elevation: AWS Terrain Tiles (Mapzen/Tilezen), SRTM in Korea.
"""
import argparse
import io
import json
import math
import pathlib
import sys
import time

import requests
from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parents[2]
# The main server first: mirrors can lag by days, and some runs (Oak Valley) were mapped only recently.
OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter',
            'https://overpass.private.coffee/api/interpreter']
TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
UA = {'User-Agent': 'slopes-map-builder (https://github.com/hletrd/slopes)'}
TILE = 256
MAX_GRID = 320          # Largest heightmap side; the source is ~30 m SRTM, so finer grids add nothing.
MARGIN_M = 350          # Terrain shown around the outermost run or lift.
SEARCH_M = 3500         # How far from a resort's points to look for runs.
LIFT_TYPES = {'cable_car', 'gondola', 'mixed_lift', 'chair_lift', 'drag_lift', 't-bar', 'j-bar', 'platter',
              'rope_tow', 'magic_carpet', 'zip_line'}
DIFFICULTIES = {'novice', 'easy', 'intermediate', 'advanced', 'expert', 'freeride', 'extreme'}
# Regions in links.json that hold several Japanese resorts have no single point to map.
SKIP = {'hokkaido', 'chubu', 'kanto', 'tohoku', 'kansai'}
# Maps made by hand because OSM has no ski runs tagged there; a full rebuild would find none and delete them.
HAND_MADE = {'skijump', 'kanggye'}
CREDIT = '© OpenStreetMap contributors | SRTM, GMTED2010: U.S. Geological Survey'
TRACED_CREDIT = 'Sentinel-2 cloudless by EOX (modified Copernicus Sentinel data 2016 & 2017)'


def mercator(lat, lon, zoom):
    scale = TILE * 2 ** zoom
    x = (lon + 180) / 360 * scale
    sin = math.sin(math.radians(lat))
    y = (0.5 - math.log((1 + sin) / (1 - sin)) / (4 * math.pi)) * scale
    return x, y


def distance_m(a, b):
    lat = math.radians((a[0] + b[0]) / 2)
    return math.hypot((a[0] - b[0]) * 111_320, (a[1] - b[1]) * 111_320 * math.cos(lat))


def overpass(query):
    last = None
    for attempt in range(4):
        url = OVERPASS[attempt % len(OVERPASS)]
        try:
            response = requests.post(url, data={'data': query}, headers=UA, timeout=45)
            if response.status_code in (429, 502, 503, 504) or 'json' not in response.headers.get('content-type', ''):
                raise requests.HTTPError(f'HTTP {response.status_code}')
            response.raise_for_status()
            body = response.json()
            # A timed-out query still answers 200 with whatever it collected, plus a remark.
            if 'error' in (body.get('remark') or '').lower():
                raise ValueError(body['remark'])
            print(f"OSM data as of {body.get('osm3s', {}).get('timestamp_osm_base')} from {url}", file=sys.stderr)
            return body
        except (requests.RequestException, ValueError) as error:
            last = error
            time.sleep(10 * (attempt + 1))
    raise RuntimeError(f'Overpass failed: {last}')


def features_near(points):
    """Runs and lifts within SEARCH_M of the points; small per-resort boxes keep each query light."""
    lats = [p[0] for p in points]
    lons = [p[1] for p in points]
    pad_lat = SEARCH_M / 111_320
    pad_lon = SEARCH_M / (111_320 * math.cos(math.radians(sum(lats) / len(lats))))
    bbox = f'{min(lats) - pad_lat},{min(lons) - pad_lon},{max(lats) + pad_lat},{max(lons) + pad_lon}'
    query = f"""[out:json][timeout:120];
(
  way["piste:type"="downhill"]({bbox});
  way["aerialway"]({bbox});
);
out tags geom;"""
    return overpass(query)['elements']


def traced_features(runs):
    """Runs of closed resorts missing from OSM, traced along clearings in maps/traced.json, shaped like Overpass ways."""
    return [{'id': run['id'], 'geometry': [{'lat': lat, 'lon': lon} for lat, lon in run['points']],
             'tags': {'piste:type': 'downhill', 'name': run['name'], 'name:en': run['name_en'],
                      'piste:difficulty': run.get('difficulty')}} for run in runs]


def nearest_resort(coords, resorts):
    """The resort whose catalog points are closest to any vertex, so neighbours (Yongpyong and Alpensia) split cleanly."""
    best, best_distance = None, math.inf
    for resort_id, points in resorts.items():
        for vertex in coords[:: max(1, len(coords) // 8)] + [coords[-1]]:
            for point in points:
                d = distance_m(vertex, point)
                if d < best_distance:
                    best, best_distance = resort_id, d
    return best, best_distance


def simplify(points, tolerance):
    """Douglas-Peucker in pixel units; closed rings split at the farthest vertex first."""
    if len(points) < 3:
        return points
    if points[0] == points[-1]:
        x1, y1 = points[0]
        split = max(range(1, len(points) - 1), key=lambda i: math.hypot(points[i][0] - x1, points[i][1] - y1))
        if math.hypot(points[split][0] - x1, points[split][1] - y1) <= tolerance:
            return [points[0], points[-1]]
        return simplify(points[: split + 1], tolerance)[:-1] + simplify(points[split:], tolerance)
    (x1, y1), (x2, y2) = points[0], points[-1]
    length = math.hypot(x2 - x1, y2 - y1) or 1e-9
    worst, index = 0.0, 0
    for i in range(1, len(points) - 1):
        x0, y0 = points[i]
        d = abs((y2 - y1) * x0 - (x2 - x1) * y0 + x2 * y1 - y2 * x1) / length
        if d > worst:
            worst, index = d, i
    if worst <= tolerance:
        return [points[0], points[-1]]
    return simplify(points[: index + 1], tolerance)[:-1] + simplify(points[index:], tolerance)


def fetch_tile(z, x, y, cache):
    path = cache / f'{z}-{x}-{y}.png'
    if not path.exists():
        response = requests.get(TERRARIUM.format(z=z, x=x, y=y), headers=UA, timeout=60)
        response.raise_for_status()
        path.write_bytes(response.content)
    return Image.open(path).convert('RGB')


def terrain(bounds, zoom, cache):
    """Stitches and crops Terrarium tiles to the bounds; returns the crop and its top-left global pixel."""
    south, west, north, east = bounds
    x0, y0 = mercator(north, west, zoom)
    x1, y1 = mercator(south, east, zoom)
    left, top, right, bottom = math.floor(x0), math.floor(y0), math.ceil(x1), math.ceil(y1)
    canvas = Image.new('RGB', (right - left, bottom - top))
    for ty in range(top // TILE, (bottom - 1) // TILE + 1):
        for tx in range(left // TILE, (right - 1) // TILE + 1):
            canvas.paste(fetch_tile(zoom, tx, ty, cache), (tx * TILE - left, ty * TILE - top))
    return canvas, (left, top)


def elevation_range(image):
    data = image.tobytes()
    heights = [data[i] * 256 + data[i + 1] + data[i + 2] / 256 - 32768 for i in range(0, len(data), 3)]
    return min(heights), max(heights)


def build(resort_id, name, resorts, elements, cache, way_overrides=None):
    own = resorts[resort_id]
    way_overrides = way_overrides or {}
    runs, lifts = [], []
    for element in elements:
        tags = element.get('tags', {})
        coords = [(node['lat'], node['lon']) for node in element.get('geometry', []) if node]
        if len(coords) < 2:
            continue
        owner, distance = nearest_resort(coords, resorts)
        if owner != resort_id or distance > SEARCH_M:
            continue
        override = way_overrides.get(str(element['id'])) or {}
        if tags.get('piste:type') == 'downhill':
            difficulty = override.get('difficulty') or tags.get('piste:difficulty')
            runs.append({'id': element['id'], 'coords': coords, 'name': override.get('name') or tags.get('name:ko') or tags.get('name'),
                         'name_en': override.get('name_en') or tags.get('name:en'), 'ref': tags.get('piste:ref') or tags.get('ref'),
                         'difficulty': difficulty if difficulty in DIFFICULTIES else None,
                         'area': tags.get('area') == 'yes' and coords[0] == coords[-1]})
        elif tags.get('aerialway') in LIFT_TYPES:
            lifts.append({'id': element['id'], 'coords': coords, 'name': override.get('name') or tags.get('name:ko') or tags.get('name'),
                          'name_en': override.get('name_en') or tags.get('name:en'), 'type': tags['aerialway']})
    if any(run['name'] for run in runs):
        # Drop unnamed snowfield outline polygons (area=yes without name/difficulty) that sit under named runs.
        runs = [run for run in runs if not (run['area'] and not run['name'] and not run['difficulty'])]
    if not runs:
        return None

    every = [c for feature in runs + lifts for c in feature['coords']] + own
    lat_mid = sum(c[0] for c in every) / len(every)
    pad_lat = MARGIN_M / 111_320
    pad_lon = MARGIN_M / (111_320 * math.cos(math.radians(lat_mid)))
    bounds = (min(c[0] for c in every) - pad_lat, min(c[1] for c in every) - pad_lon,
              max(c[0] for c in every) + pad_lat, max(c[1] for c in every) + pad_lon)
    zoom = 14
    while zoom > 11:
        (x0, y0), (x1, y1) = mercator(bounds[2], bounds[1], zoom), mercator(bounds[0], bounds[3], zoom)
        if max(x1 - x0, y1 - y0) <= MAX_GRID:
            break
        zoom -= 1
    image, (left, top) = terrain(bounds, zoom, cache)
    low, high = elevation_range(image)

    def project(coords):
        points = [(round(x - left, 2), round(y - top, 2)) for x, y in (mercator(lat, lon, zoom) for lat, lon in coords)]
        return [[round(x, 1), round(y, 1)] for x, y in simplify(points, 0.35)]

    def clean(feature, kind):
        out = {'id': feature['id'], 'points': project(feature['coords'])}
        for key in ('name', 'name_en', 'ref', 'difficulty', 'type'):
            if feature.get(key):
                out[key] = feature[key]
        if kind == 'run' and feature.get('area'):
            out['area'] = True
        return out

    runs.sort(key=lambda run: (run['area'] is False, run['id']))
    return image, {
        'id': resort_id, 'name': name, 'zoom': zoom, 'width': image.width, 'height': image.height,
        'origin': [left, top], 'bounds': [round(b, 6) for b in bounds],
        'metersPerPixel': round(40075016.686 * math.cos(math.radians(lat_mid)) / (TILE * 2 ** zoom), 4),
        'elevation': [round(low, 1), round(high, 1)],
        'runs': [clean(run, 'run') for run in runs],
        'lifts': [clean(lift, 'lift') for lift in sorted(lifts, key=lambda lift: lift['id'])],
        'attribution': CREDIT,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--only', nargs='*', help='resort ids to rebuild (default: every Korean resort except hand-made maps)')
    parser.add_argument('--out', default=str(ROOT / 'maps'))
    parser.add_argument('--cache', default=str(ROOT / '.cache' / 'terrarium'))
    args = parser.parse_args()
    out = pathlib.Path(args.out)
    cache = pathlib.Path(args.cache)
    out.mkdir(parents=True, exist_ok=True)
    cache.mkdir(parents=True, exist_ok=True)

    catalog = json.loads((ROOT / 'links.json').read_text(encoding='utf-8'))
    resorts = {r['id']: [(c['latitude'], c['longitude']) for c in r.get('coordinates') or []]
               for r in catalog if r['id'] not in SKIP and r.get('coordinates')}
    names = {r['id']: r['name'] for r in catalog}
    index_path = out / 'index.json'
    index = json.loads(index_path.read_text()) if index_path.exists() else {}
    wanted = args.only or [resort_id for resort_id in resorts if resort_id not in HAND_MADE]
    unknown = [resort_id for resort_id in wanted if resort_id not in resorts]
    if unknown:
        parser.error(f'unknown resort ids: {", ".join(unknown)}')
    aliases_path = out / 'aliases.json'
    aliases = json.loads(aliases_path.read_text(encoding='utf-8')) if aliases_path.exists() else {}
    traced = json.loads((ROOT / 'maps' / 'traced.json').read_text(encoding='utf-8'))
    for resort_id in wanted:
        try:
            way_overrides = (aliases.get(resort_id) or {}).get('_ways')
            result = build(resort_id, names[resort_id], resorts,
                           features_near(resorts[resort_id]) + traced_features(traced.get(resort_id, [])), cache, way_overrides)
            if result and resort_id in traced:
                result[1]['attribution'] = f'{CREDIT} | {TRACED_CREDIT}'
        except (requests.RequestException, OSError, RuntimeError) as error:
            print(f'{resort_id}: failed, kept the previous map: {error}', file=sys.stderr)
            continue
        finally:
            time.sleep(5)
        if result is None:
            print(f'{resort_id}: no ski runs in OSM, skipped', file=sys.stderr)
            index.pop(resort_id, None)
            for suffix in ('.json', '.png'):
                (out / f'{resort_id}{suffix}').unlink(missing_ok=True)
            continue
        image, data = result
        image.save(out / f'{resort_id}.png', optimize=True)
        (out / f'{resort_id}.json').write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        index[resort_id] = {'runs': len(data['runs']), 'lifts': len(data['lifts'])}
        print(f'{resort_id}: {len(data["runs"])} runs, {len(data["lifts"])} lifts, {data["width"]}x{data["height"]} at z{data["zoom"]}',
              file=sys.stderr)
    index_path.write_text(json.dumps(dict(sorted(index.items())), ensure_ascii=False, indent=1) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
