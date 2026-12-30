#!/usr/bin/env python3
"""Builds per-resort slope map data from OpenStreetMap and the AWS Terrain Tiles elevation model.

For each Korean resort with ski runs in OSM, it writes
  maps/<id>.json  runs and lifts in heightmap pixel coordinates, plus the grid's scale and elevation range
  maps/<id>.webmanifest  the home screen app of that resort's map, with the icon from slope_maps/icon.html
  maps/<id>.png   the Terrarium-encoded elevation crop under them (height = R*256 + G + B/256 - 32768 m)
and maps/index.json listing the resorts that have a map. The page draws the runs as SVG and drapes that
over the elevation mesh for the 3D view. OSM and the elevation model change rarely, so this runs by hand
and the output is committed. Next to this script, slope_maps/ holds what OSM lacks:
  traced.json    runs and lifts missing from OSM, and OSM ways to drop; "only" ignores the resort's OSM ways
  outlines.json  the real shape of each run, from trace_slope_outlines.py
  specs.json     official lift data (seats, speed, length, maker, ...) by lift id
  english.json   the English names the resorts use, by run or lift id, where OSM has none or another
  surroundings.json  buildings, parking lots, roads and ponds, from fetch_surroundings.py, which adds the lots traced
                 by hand in parking.json ("traced": the map widens to show them)
  places.json    names of ski houses, hotels and summits
  retired.json   runs and lifts closed for good ("retired"), with the source of each, and ways still in use
                 that would otherwise count as retired ("active")
Runs and lifts are retired by retired.json, which needs a source for each closure, and all of them at a resort
closed in links.json. A disused or abandoned tag in OSM alone retires nothing: a run without a known closure counts
as in use (owner's rule, 2026-12-09). The page draws them apart from the runs that are only closed today.
Runs a resort planned and cleared but never opened are traced runs with "unopened" and a "source": the page draws them
like retired ones but dashed, matches no official status to them, and maps/index.json does not count them.

Data: (c) OpenStreetMap contributors, ODbL. Elevation: AWS Terrain Tiles (Mapzen/Tilezen), SRTM in Korea.
"""
import argparse
import collections
import json
import math
import pathlib
import re
import sys
import time
import xml.etree.ElementTree as ElementTree

import requests
from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parents[2]
DATA = pathlib.Path(__file__).resolve().parent / 'slope_maps'
# The main server first: mirrors can lag by days, and some runs (Oak Valley) were mapped only recently.
OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter',
            'https://overpass.private.coffee/api/interpreter']
TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
UA = {'User-Agent': 'slopes-map-builder (https://github.com/hletrd/slopes)'}
TILE = 256
MAX_ZOOM = 13           # About 15 m a pixel in Korea; the source is ~30 m SRTM, so finer grids add nothing.
MAX_GRID = 680          # Largest heightmap side.
FOCUS_SHARE = 0.2       # Around the outermost run or lift, as a share of the resort's size and up to FOCUS_M:
FOCUS_M = 220           # the 2D map and the detailed 3D texture. It grows by up to BASE_M for buildings and parking
BASE_M = 150            # lots beside the runs.
MARGIN_M = 2000         # Terrain shown around them in 3D, plus MARGIN_SHARE of the resort's size.
MARGIN_SHARE = 0.3
HEIGHT_STEP = 16        # Heights are rounded to 16/256 m, which halves the PNG size.
SEARCH_M = 3500         # How far from a resort's points to look for runs.
LIFT_TYPES = {'cable_car', 'gondola', 'mixed_lift', 'chair_lift', 'drag_lift', 't-bar', 'j-bar', 'platter',
              'rope_tow', 'magic_carpet', 'zip_line'}
LEVELS = {'초급': 'easy', '초중급': 'easy', '중급': 'intermediate', '상급': 'advanced', '최상급': 'expert'}
DIFFICULTIES = {'novice', 'easy', 'intermediate', 'advanced', 'expert', 'freeride', 'extreme'}
# Under a home screen icon, where long names are cut off.
SHORT_NAMES = {
    'seoul': '서울리조트', 'starhill': '스타힐', 'konjiam': '곤지암', 'bearstown': '베어스타운', 'pine': '양지파인', 'jisan': '지산',
    'elysian': '엘리시안', 'vivaldi': '비발디파크', 'oakvalley': '오크밸리', 'wellihilli': '웰리힐리', 'phoenix': '휘닉스파크',
    'eaglevalley': '이글밸리', 'alpensia': '알펜시아', 'mona': '용평', 'high1': '하이원', 'o2resort': '오투', 'alps': '알프스',
    'muju': '무주', 'edenvalley': '에덴밸리', 'skijump': '스키점프', 'alpine': '정선알파인', 'masikryong': '마식령', 'yangdok': '양덕',
    'begaebong': '베개봉', 'bukpotaesan': '북포태산', 'samjiyon': '삼지연', 'kanggye': '강계',
}
# Regions in links.json that hold several Japanese resorts have no single point to map.
SKIP = {'hokkaido', 'chubu', 'kanto', 'tohoku', 'kansai'}
CREDIT = '© OpenStreetMap contributors | SRTM, GMTED2010: U.S. Geological Survey'
SNOW_CREDIT = 'Contains modified Copernicus Sentinel data'
LANDSAT_CREDIT = 'Landsat: U.S. Geological Survey'
BUILDING_CREDIT = 'Overture Maps Foundation, Shi et al. (CC BY 4.0)'
IMAGERY_CREDIT = ('Sentinel-2 cloudless - https://s2maps.eu by EOX IT Services GmbH '
                  '(Contains modified Copernicus Sentinel data 2016 & 2017)')
# OSM lifecycle prefixes and tags of a run or lift that is out of use for good.
LIFECYCLE = ('disused', 'abandoned')
Sources = collections.namedtuple('Sources', 'resorts names aliases traced outlines specs surroundings places english closed retired',
                                 defaults=(frozenset(), {}))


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
  way["disused:piste:type"="downhill"]({bbox});
  way["abandoned:piste:type"="downhill"]({bbox});
  way["disused:aerialway"]({bbox});
  way["abandoned:aerialway"]({bbox});
);
out tags geom;"""
    return overpass(query)['elements']


def saved_features(path):
    """Ways of an extract saved from the OSM API (/api/0.6/map?bbox=...), shaped like Overpass ways."""
    root = ElementTree.parse(path).getroot()
    nodes = {node.get('id'): {'lat': float(node.get('lat')), 'lon': float(node.get('lon'))} for node in root.iter('node')}
    elements = []
    for way in root.iter('way'):
        tags = {tag.get('k'): tag.get('v') for tag in way.iter('tag')}
        if piste_type(tags) == 'downhill' or aerialway(tags):
            elements.append({'id': int(way.get('id')), 'tags': tags, 'geometry': [nodes[nd.get('ref')] for nd in way.iter('nd') if nd.get('ref') in nodes]})
    return elements


def piste_type(tags):
    return tags.get('piste:type') or next((tags[f'{prefix}:piste:type'] for prefix in LIFECYCLE if f'{prefix}:piste:type' in tags), None)


def aerialway(tags):
    return tags.get('aerialway') or next((tags[f'{prefix}:aerialway'] for prefix in LIFECYCLE if f'{prefix}:aerialway' in tags), None)


def load_sources():
    def read(path):
        return json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
    catalog = read(ROOT / 'links.json')
    return Sources(
        {r['id']: [(c['latitude'], c['longitude']) for c in r.get('coordinates') or []]
         for r in catalog if r['id'] not in SKIP and r.get('coordinates')},
        {r['id']: r['name'] for r in catalog}, read(ROOT / 'maps' / 'aliases.json'),
        read(DATA / 'traced.json'), read(DATA / 'outlines.json'), read(DATA / 'specs.json'),
        read(DATA / 'surroundings.json'), read(DATA / 'places.json'), read(DATA / 'english.json'),
        frozenset(r['id'] for r in catalog if r.get('closed')), read(DATA / 'retired.json'))


def collect(resort_id, sources, osm_dir=None):
    """A resort's runs and lifts: its OSM ways with the corrections in aliases.json, plus the traced ones."""
    traced = sources.traced.get(resort_id) or {}
    elements = []
    if not traced.get('only'):
        saved = osm_dir and pathlib.Path(osm_dir) / f'{resort_id}.xml'
        elements = saved_features(saved) if saved else features_near(sources.resorts[resort_id])
    dropped = set(traced.get('drop') or [])
    way_overrides = (sources.aliases.get(resort_id) or {}).get('_ways') or {}
    runs, lifts = [], []
    for element in elements:
        tags = element.get('tags', {})
        coords = [(node['lat'], node['lon']) for node in element.get('geometry', []) if node]
        if len(coords) < 2 or element['id'] in dropped:
            continue
        owner, distance = nearest_resort(coords, sources.resorts)
        if owner != resort_id or distance > SEARCH_M:
            continue
        override = way_overrides.get(str(element['id'])) or {}
        feature = {'id': element['id'], 'coords': coords,
                   'name': override.get('name') or tags.get('name:ko') or tags.get('name'),
                   'name_en': override.get('name_en') or tags.get('name:en'), 'official': override.get('official')}
        # Wellihilli names carry the level: "에코 E1 (최상급)".
        level = re.search(r'\s*\((초급|초중급|중급|상급|최상급)\)$', feature['name'] or '')
        if level:
            feature['name'] = feature['name'][:level.start()]
        if piste_type(tags) == 'downhill':
            difficulty = override.get('difficulty') or tags.get('piste:difficulty') or (level and LEVELS[level[1]])
            runs.append({**feature, 'ref': tags.get('piste:ref') or tags.get('ref'),
                         'difficulty': difficulty if difficulty in DIFFICULTIES else None,
                         'area': tags.get('area') == 'yes' and coords[0] == coords[-1]})
        elif aerialway(tags) in LIFT_TYPES:
            lifts.append({**feature, 'type': override.get('type') or aerialway(tags)})
    if any(run['name'] for run in runs):
        # Drop unnamed snowfield outline polygons (area=yes without name/difficulty) that sit under named runs.
        runs = [run for run in runs if not (run['area'] and not run['name'] and not run['difficulty'])]
    runs += [{'area': False, **run, 'coords': [tuple(p) for p in run['points']]} for run in traced.get('runs', [])]
    lifts += [{'type': 'chair_lift', **lift, 'coords': [tuple(p) for p in lift['points']]} for lift in traced.get('lifts', [])]
    hand = sources.retired.get(resort_id) or {}
    for feature in runs + lifts:
        key = str(feature['id'])
        # A run that never opened cannot have closed.
        feature['retired'] = not feature.get('unopened') and key not in (hand.get('active') or {}) and bool(
            resort_id in sources.closed or key in (hand.get('retired') or {}))
    return runs, lifts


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


def round_heights(image):
    """Rounds the sub-metre channel so the PNG compresses; returns the image and its lowest and highest metres."""
    image = image.copy()
    red, green, blue = image.split()
    image = Image.merge('RGB', (red, green, blue.point(lambda value: value // HEIGHT_STEP * HEIGHT_STEP)))
    data = image.tobytes()
    heights = [data[i] * 256 + data[i + 1] + data[i + 2] / 256 - 32768 for i in range(0, len(data), 3)]
    return image, min(heights), max(heights)


def padded(coords, metres, lat_mid):
    pad_lat = metres / 111_320
    pad_lon = metres / (111_320 * math.cos(math.radians(lat_mid)))
    return (min(c[0] for c in coords) - pad_lat, min(c[1] for c in coords) - pad_lon,
            max(c[0] for c in coords) + pad_lat, max(c[1] for c in coords) + pad_lon)


def build(resort_id, sources, cache, osm_dir=None):
    runs, lifts = collect(resort_id, sources, osm_dir)
    if not runs:
        return None
    every = [c for feature in runs + lifts for c in feature['coords']]
    lat_mid = sum(c[0] for c in every) / len(every)
    lats, lons = zip(*every)
    extent = max(distance_m((min(lats), lons[0]), (max(lats), lons[0])), distance_m((lats[0], min(lons)), (lats[0], max(lons))))
    bounds = padded(every, MARGIN_M + MARGIN_SHARE * extent, lat_mid)
    zoom = MAX_ZOOM
    while zoom > 11:
        (x0, y0), (x1, y1) = mercator(bounds[2], bounds[1], zoom), mercator(bounds[0], bounds[3], zoom)
        if max(x1 - x0, y1 - y0) <= MAX_GRID:
            break
        zoom -= 1
    image, (left, top) = terrain(bounds, zoom, cache)
    image, low, high = round_heights(image)

    def project(coords, tolerance):
        points = [(x - left, y - top) for x, y in (mercator(lat, lon, zoom) for lat, lon in coords)]
        return [[round(x, 2), round(y, 2)] for x, y in simplify(points, tolerance)]

    outlines = sources.outlines.get(resort_id) or {}
    specs = sources.specs.get(resort_id) or {}
    english = sources.english.get(resort_id) or {}

    def clean(feature):
        out = {'id': feature['id'], 'points': project(feature['coords'], 0.12)}
        for key in ('name', 'name_en', 'ref', 'difficulty', 'type', 'area', 'official', 'retired', 'unopened'):
            if feature.get(key):
                out[key] = feature[key]
        if str(feature['id']) in english:
            out['name_en'] = english[str(feature['id'])]
        rings = feature.get('outline') or outlines.get(str(feature['id']))
        if rings:
            out['outline'] = [project(ring, 0) for ring in rings]
        if specs.get(str(feature['id'])):
            out['specs'] = specs[str(feature['id'])]
        return out

    around = sources.surroundings.get(resort_id) or {}
    focus = padded(every, min(FOCUS_M, FOCUS_SHARE * extent), lat_mid)
    limit = padded(every, min(FOCUS_M, FOCUS_SHARE * extent) + BASE_M, lat_mid)
    # A lot traced by hand ("traced") was added for the map to show, so it widens the map however far off it lies.
    base = [c for kind in ('buildings', 'parking') for item in around.get(kind, []) for c in item['points']
            if item.get('traced') or limit[0] <= c[0] <= limit[2] and limit[1] <= c[1] <= limit[3]]
    if base:
        edge = padded(base, 15, lat_mid)
        focus = (*map(min, focus[:2], edge[:2]), *map(max, focus[2:], edge[2:]))
    (x0, y0), (x1, y1) = mercator(focus[2], focus[1], zoom), mercator(focus[0], focus[3], zoom)
    runs.sort(key=lambda run: (run['area'] is False, run['id']))
    credit = [CREDIT]
    if any('width' not in run and str(run['id']) in outlines for run in runs):
        credit.append(SNOW_CREDIT)
    if (sources.traced.get(resort_id) or {}).get('landsat'):
        credit.append(LANDSAT_CREDIT)
    if around.get('buildings'):
        credit.append(BUILDING_CREDIT)
    # build_slope_imagery.py drapes EOX's Sentinel-2 mosaic over every map; keep its credit when rebuilding.
    credit.append(IMAGERY_CREDIT)
    return image, {
        'id': resort_id, 'name': sources.names[resort_id], 'zoom': zoom, 'width': image.width, 'height': image.height,
        'origin': [left, top], 'bounds': [round(b, 6) for b in bounds],
        'focus': [math.floor(x0 - left), math.floor(y0 - top), math.ceil(x1 - left), math.ceil(y1 - top)],
        'metersPerPixel': round(40075016.686 * math.cos(math.radians(lat_mid)) / (TILE * 2 ** zoom), 4),
        'elevation': [round(low, 1), round(high, 1)],
        'runs': [clean(run) for run in runs],
        'lifts': [clean(lift) for lift in sorted(lifts, key=lambda lift: lift['id'])],
        **{kind: [{**{key: value for key, value in item.items() if key != 'traced'}, 'points': project(item['points'], 0.03)}
                  for item in items] for kind, items in around.items()},
        'places': [{**{key: value for key, value in place.items() if key != 'point'}, 'points': project([place['point']], 0)}
                   for place in sources.places.get(resort_id, [])],
        'attribution': ' | '.join(credit),
    }


def manifest(resort_id, name):
    icon = {'src': f'{resort_id}-icon.png', 'sizes': '512x512', 'type': 'image/png'}
    start = f'/slope-map.html?resort={resort_id}'
    return {'id': start, 'name': f'{name} 슬로프 맵', 'short_name': SHORT_NAMES.get(resort_id, name), 'start_url': start,
            'scope': '/slope-map.html', 'display': 'standalone', 'background_color': '#1b2230', 'theme_color': '#1b2230', 'lang': 'ko-KR',
            'icons': [{**icon, 'purpose': 'any'}, {**icon, 'purpose': 'maskable'}]}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--only', nargs='*', help='resort ids to rebuild (default: every Korean resort)')
    parser.add_argument('--osm', help='directory of <resort id>.xml extracts saved from the OSM API, read instead of Overpass')
    parser.add_argument('--out', default=str(ROOT / 'maps'))
    parser.add_argument('--cache', default=str(ROOT / '.cache' / 'terrarium'))
    args = parser.parse_args()
    out = pathlib.Path(args.out)
    cache = pathlib.Path(args.cache)
    out.mkdir(parents=True, exist_ok=True)
    cache.mkdir(parents=True, exist_ok=True)

    sources = load_sources()
    index_path = out / 'index.json'
    index = json.loads(index_path.read_text()) if index_path.exists() else {}
    wanted = args.only or list(sources.resorts)
    unknown = [resort_id for resort_id in wanted if resort_id not in sources.resorts]
    if unknown:
        parser.error(f'unknown resort ids: {", ".join(unknown)}')
    for resort_id in wanted:
        try:
            result = build(resort_id, sources, cache, args.osm)
        except (requests.RequestException, OSError, RuntimeError) as error:
            print(f'{resort_id}: failed, kept the previous map: {error}', file=sys.stderr)
            continue
        finally:
            if not args.osm:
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
        index[resort_id] = {'runs': sum(not run.get('unopened') for run in data['runs']), 'lifts': len(data['lifts'])}
        print(f'{resort_id}: {len(data["runs"])} runs, {len(data["lifts"])} lifts, {data["width"]}x{data["height"]} at z{data["zoom"]}',
              file=sys.stderr)
    for resort_id, entry in index.items():
        entry['short'] = SHORT_NAMES.get(resort_id, sources.names[resort_id])
        (out / f'{resort_id}.webmanifest').write_text(json.dumps(manifest(resort_id, sources.names[resort_id]), ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    index_path.write_text(json.dumps(dict(sorted(index.items())), ensure_ascii=False, indent=1) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
