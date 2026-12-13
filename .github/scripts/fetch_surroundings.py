#!/usr/bin/env python3
"""Collects the buildings, parking lots, roads and ponds around each resort's runs, for build_slope_maps.py.

Buildings come from Overture Maps, which adds the East Asian Buildings dataset (Shi et al., CC BY 4.0) to
OpenStreetMap; everything else comes from saved OSM extracts. Writes slope_maps/surroundings.json:
{resort: {buildings: [{points, height?, roof?, roofColor?, wallColor?, facing?}], parking: [...], roads: [...], water: [...]}}. Names shown on the map are
in slope_maps/places.json, written by hand, and the floors, roofs and colours of hotels and condos, with the buildings
both datasets miss, in slope_maps/building_details.json. There, roof "stand" with "facing", the compass bearing its seats
face, draws a grandstand. Hand outlines traced from imagery stand in for the footprints of OSM grandstands, which cover
seats, field and stairs alike. Parking lots neither dataset maps are traced by hand in slope_maps/parking.json, and are kept
however far they lie from the runs. Run by hand, like the map builder:
  uv run --with requests,pillow,shapely,duckdb .github/scripts/fetch_surroundings.py --osm DIR
"""
import argparse
import json
import math
import pathlib
import sys
import xml.etree.ElementTree as ElementTree

from shapely.geometry import LineString, MultiPoint, Point, Polygon, shape
from shapely.ops import linemerge, polygonize, unary_union, voronoi_diagram

import build_slope_maps as maps

OVERTURE = 's3://overturemaps-us-west-2/release/{release}/theme=buildings/type=building/*'
# How far from the runs and lifts each kind is kept. Lots and the hotels, condos and parking towers of a base area can
# stand farther off than the village houses a wider reach would bring in, so those go by size.
REACH_M = {'buildings': 320, 'parking': 500, 'roads': 450, 'water': 320}
LARGE_M2, LARGE_REACH_M = 1000, 600
ROADS = {'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'service', 'living_street'}
FLOOR_M = 3.3
LOW_FLOOR_M = 4.2               # Ski houses and lobbies have higher floors.
REBUILT = {'seoul'}               # An apartment complex covers the old runs today.


class Plane:
    """Metres east and north of a resort, so distances and areas are plain geometry."""
    def __init__(self, lat, lon):
        self.lat, self.lon, self.east = lat, lon, 111_320 * math.cos(math.radians(lat))

    def forward(self, coords):
        return [((lon - self.lon) * self.east, (lat - self.lat) * 111_320) for lat, lon in coords]

    def back(self, coords):
        return [[round(self.lat + y / 111_320, 6), round(self.lon + x / self.east, 6)] for x, y in coords]


def overture_buildings(boxes, release):
    import duckdb
    database = duckdb.connect()
    database.execute("install spatial; load spatial; install httpfs; load httpfs; set s3_region='us-west-2'")
    inside = ' or '.join(f'(bbox.xmin < {e} and bbox.xmax > {w} and bbox.ymin < {n} and bbox.ymax > {s})' for s, w, n, e in boxes.values())
    west, east = min(b[1] for b in boxes.values()), max(b[3] for b in boxes.values())
    south, north = min(b[0] for b in boxes.values()), max(b[2] for b in boxes.values())
    rows = database.execute(f"""
        select st_asgeojson(geometry), coalesce(height, num_floors * {FLOOR_M}), sources[1].dataset = 'OpenStreetMap'
        from read_parquet('{OVERTURE.format(release=release)}')
        where bbox.xmin > {west - 0.1} and bbox.xmax < {east + 0.1} and bbox.ymin > {south - 0.1} and bbox.ymax < {north + 0.1} and ({inside})
        order by id""").fetchall()
    return [(shape(json.loads(geometry)), height, mapped) for geometry, height, mapped in rows]


def osm_ways(path):
    """Tags and points of each way, and of each outer ring of a multipolygon: some lots and ponds are mapped as one."""
    root = ElementTree.parse(path).getroot()
    nodes = {node.get('id'): (float(node.get('lat')), float(node.get('lon'))) for node in root.iter('node')}
    ways = {}
    for way in root.iter('way'):
        coords = ways[way.get('id')] = [nodes[nd.get('ref')] for nd in way.iter('nd') if nd.get('ref') in nodes]
        if len(coords) > 1:
            yield {tag.get('k'): tag.get('v') for tag in way.iter('tag')}, coords
    for relation in root.iter('relation'):
        tags = {tag.get('k'): tag.get('v') for tag in relation.iter('tag')}
        if tags.pop('type', None) != 'multipolygon':
            continue
        outer = [ways[member.get('ref')] for member in relation.iter('member')
                 if member.get('type') == 'way' and member.get('role') in ('outer', '') and len(ways.get(member.get('ref')) or []) > 1]
        for ring in polygonize([LineString(coords) for coords in outer]):
            yield tags, list(ring.exterior.coords)


def kind_of(tags, closed):
    if closed and tags.get('amenity') == 'parking' and tags.get('parking') not in ('underground', 'street_side'):
        return 'parking'
    if closed and (tags.get('natural') == 'water' or tags.get('landuse') in ('reservoir', 'basin')):
        return 'water'
    if tags.get('highway') in ROADS and tags.get('service') not in ('parking_aisle', 'driveway') and tags.get('tunnel') != 'yes':
        return 'roads'
    return None


def wings(ring, details):
    """Splits a footprint between the details of its wings, each wing taking the ground nearest to its point."""
    if len(details) < 2:
        return [(ring, details[0][1] if details else None)]
    cells = voronoi_diagram(MultiPoint([point for point, _ in details]), envelope=ring.buffer(50))
    return [(part, detail) for point, detail in details for cell in cells.geoms if cell.contains(point)
            for piece in [ring.intersection(cell)] for part in getattr(piece, 'geoms', [piece]) if part.area > 20]


def surroundings(runs, lifts, outlines, details, buildings, ways, lots=()):
    """`lots` are the hand-traced parking lots near the resort, each with an `outline` of [lat, lon]."""
    plane = Plane(*runs[0]['coords'][0])
    lines = unary_union([LineString(plane.forward(feature['coords'])) for feature in runs + lifts])
    rings = [ring for run in runs for ring in run.get('outline') or outlines.get(str(run['id'])) or ([run['coords']] if run['area'] else [])]
    snow = unary_union([Polygon(plane.forward(ring)).buffer(0) for ring in rings if len(ring) > 3])
    drawn = unary_union([Polygon(plane.forward(ring)).buffer(0) for run in runs for ring in run.get('outline') or []])
    near = {kind: lines.buffer(reach) for kind, reach in REACH_M.items()}
    large = lines.buffer(LARGE_REACH_M)
    result = {kind: [] for kind in REACH_M}

    placed = [(Point(plane.forward([detail['point']])[0]), detail) for detail in details if 'point' in detail]
    footprints = [(Polygon(plane.forward(detail['outline'])), None, True, [(None, detail)]) for detail in details if 'outline' in detail]
    drawn_by_hand = unary_union([ring for ring, *_ in footprints])
    for geometry, height, mapped in buildings:
        for part in getattr(geometry, 'geoms', [geometry]):
            ring = Polygon(plane.forward([(lat, lon) for lon, lat in part.exterior.coords])).buffer(0)
            if ring.area < 40 or not ring.intersects(near['buildings'] if ring.area < LARGE_M2 else large):
                continue
            # Snow guns and netting on a run sometimes pass for a roof in the traced dataset, and OSM maps the in-runs
            # of the ski jumps as buildings.
            if ring.intersection(drawn if mapped else snow).area > 0.25 * ring.area:
                continue
            if ring.intersection(drawn_by_hand).area < 0.5 * ring.area:
                footprints += [(piece, height, mapped, []) for piece in getattr(ring.simplify(0.8), 'geoms', [ring.simplify(0.8)])]
    # A tower can be mapped inside the outline of its podium: the smaller footprint gets its details.
    for entry in placed:
        around = [footprint for footprint in footprints if footprint[0].contains(entry[0])]
        if around:
            min(around, key=lambda footprint: footprint[0].area)[3].append(entry)
    known = unary_union([ring for ring, *_, inside in footprints if inside])
    for ring, height, _, inside in footprints:
        # Both datasets can hold the same building; the one with details stands for both.
        if not inside and ring.intersection(known).area > 0.6 * ring.area:
            continue
        for part, detail in wings(ring, inside):
            detail = detail or {}
            floors = detail.get('floors')
            metres = detail.get('height') or (floors and floors * (FLOOR_M if floors > 3 else LOW_FLOOR_M)) or height
            result['buildings'].append({'points': plane.back(part.exterior.coords), **({'height': round(metres)} if metres else {}),
                                        **{key: detail[key] for key in ('roof', 'roofColor', 'wallColor', 'facing') if key in detail}})
    # Hand-traced lots go in whatever their reach, and stand for any OSM lot mapped over them. "traced" has the map
    # builder widen the map to show them.
    traced = [Polygon(plane.forward(lot['outline'])).buffer(0) for lot in lots]
    result['parking'] += [{'points': plane.back(ring.exterior.coords), 'traced': True} for ring in traced]
    traced = unary_union(traced)
    roads = {True: [], False: []}
    for tags, coords in ways:
        kind = kind_of(tags, coords[0] == coords[-1] and len(coords) > 3)
        if not kind:
            continue
        line = LineString(plane.forward(coords))
        if kind == 'roads':
            roads[tags['highway'] == 'service'].append(line)
            continue
        area = Polygon(line.coords).buffer(0)
        # Some lots become a beginner slope in winter.
        if kind == 'parking' and area.intersection(traced).area > 0.5 * area.area:
            continue
        if area.intersects(near[kind]) and area.intersection(snow).area < 0.4 * area.area:
            result[kind].append({'points': plane.back(line.simplify(1.5).coords)})
    # Joined first, since OSM splits a road at every bridge and crossing; what stays short leads nowhere on the map.
    for minor, lines in roads.items():
        clipped = unary_union(lines).intersection(near['roads'])
        merged = linemerge(clipped) if clipped.geom_type == 'MultiLineString' else clipped
        for part in getattr(merged, 'geoms', [merged]):
            if part.geom_type == 'LineString' and part.length > (60 if minor else 20):
                result['roads'].append({'points': plane.back(part.simplify(1.5).coords), **({'minor': True} if minor else {})})
    return {kind: items for kind, items in result.items() if items}


def hand_lots():
    """Every lot in slope_maps/parking.json, with the resort it is filed under."""
    path = maps.DATA / 'parking.json'
    entries = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
    return [(owner, lot) for owner, items in entries.items() if not owner.startswith('_') for lot in items]


def lots_within(lots, resort_id, box):
    """Like the building details, a resort's own lots wherever they lie, and its neighbours' inside its box."""
    south, west, north, east = box
    return [lot for owner, lot in lots for lat, lon in [lot['outline'][0]]
            if owner == resort_id or (south < lat < north and west < lon < east)]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--osm', required=True, help='directory of saved OSM extracts, as for build_slope_maps.py')
    parser.add_argument('--release', default='2026-11-18.0', help='Overture Maps release')
    args = parser.parse_args()
    sources = maps.load_sources()
    features = {}
    for resort_id in sources.resorts:
        if resort_id not in REBUILT and (pathlib.Path(args.osm) / f'{resort_id}.xml').exists():
            runs, lifts = maps.collect(resort_id, sources, args.osm)
            # Runs that never opened lie in the woods: what stands around them is no part of the resort.
            runs = [run for run in runs if not run.get('unopened')]
            if runs:
                features[resort_id] = runs, lifts
    boxes = {resort_id: maps.padded([c for feature in runs + lifts for c in feature['coords']], LARGE_REACH_M + 100, runs[0]['coords'][0][0])
             for resort_id, (runs, lifts) in features.items()}
    buildings = overture_buildings(boxes, args.release)
    # By place rather than by resort, since neighbours such as Alpensia and its ski jumps show each other's buildings. A
    # resort's own entries count wherever they stand: some hotels, such as Sono Felice at Vivaldi, are beyond the box.
    details = [(owner, detail) for owner, entries in json.loads((maps.DATA / 'building_details.json').read_text()).items() for detail in entries]
    lots = hand_lots()
    result = {}
    for resort_id, (runs, lifts) in features.items():
        south, west, north, east = boxes[resort_id]
        here = [item for item in buildings if west < item[0].centroid.x < east and south < item[0].centroid.y < north]
        nearby = [detail for owner, detail in details for lat, lon in [detail.get('point') or detail['outline'][0]]
                  if owner == resort_id or (south < lat < north and west < lon < east)]
        result[resort_id] = surroundings(runs, lifts, sources.outlines.get(resort_id) or {}, nearby, here,
                                         osm_ways(pathlib.Path(args.osm) / f'{resort_id}.xml'), lots_within(lots, resort_id, boxes[resort_id]))
        print(resort_id, {kind: len(items) for kind, items in result[resort_id].items()}, file=sys.stderr)
    (maps.DATA / 'surroundings.json').write_text(json.dumps(result, separators=(',', ':')) + '\n')


if __name__ == '__main__':
    main()
