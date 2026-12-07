#!/usr/bin/env python3
"""Draws the real outline of each ski run from winter Sentinel-2 scenes, for build_slope_maps.py.

Groomed runs stay white all winter while the forest around them is dark, so the median of a dozen clear
winter scenes shows every run at its true width. Each bright pixel goes to the nearest run line. Runs with a
"width" in traced.json, closed before Sentinel-2 flew, become a band of that official width instead.
Writes slope_maps/outlines.json: {resort: {run id: [ring of [lat, lon], ...]}}. Run by hand, like the map builder:
  uv run --with requests,pillow,numpy,scipy,rasterio,shapely .github/scripts/trace_slope_outlines.py --osm DIR

Contains modified Copernicus Sentinel data, read from the Earth Search catalog on AWS.
"""
import argparse
import concurrent.futures
import json
import math
import os
import pathlib
import sys

import numpy as np
import rasterio
import requests
from rasterio.enums import Resampling
from rasterio.features import rasterize, shapes
from rasterio.transform import from_bounds
from rasterio.vrt import WarpedVRT
from scipy import ndimage
from shapely.geometry import LineString, shape
from shapely.ops import unary_union

import build_slope_maps as maps

STAC = 'https://earth-search.aws.element84.com/v1/search'
WORLD = 6378137 * math.pi
PIXEL = 2 * WORLD / 256 / 2 ** 16   # Web Mercator zoom 16, about 1.9 m on the ground in Korea.
SCENES = 14
MAX_HALF_WIDTH_M = 95
MIN_HALF_WIDTH_M = 9
FALLBACK_HALF_WIDTH_M = 14          # For runs without snow in the scenes.
# First and last winter (by its December) to read; closed resorts need the years they still made snow.
WINTERS = {'starhill': (2016, 2020), 'pine': (2016, 2018), 'bearstown': (2016, 2021), 'alpine': (2016, 2017),
           'bukpotaesan': (2025, 2025)}   # Three runs were cut there in 2024.
DEFAULT_WINTERS = (2021, 2025)


def mercator_m(lat, lon):
    return lon / 180 * WORLD, math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) / math.pi * WORLD


def to_latlon(x, y):
    return round(math.degrees(2 * math.atan(math.exp(y / WORLD * math.pi)) - math.pi / 2), 6), round(x / WORLD * 180, 6)


def winter_composite(resort_id, bounds, size, cache):
    path = cache / f'{resort_id}.npy'
    if path.exists():
        saved = np.load(path)
        if saved.shape == (size[1], size[0]):
            return saved
    south_west, north_east = to_latlon(bounds[0], bounds[1]), to_latlon(bounds[2], bounds[3])
    scenes = []
    first, last = WINTERS.get(resort_id, DEFAULT_WINTERS)
    for year in range(first, last + 1):
        response = requests.post(STAC, timeout=60, json={
            'collections': ['sentinel-2-l2a'], 'bbox': [south_west[1], south_west[0], north_east[1], north_east[0]],
            'datetime': f'{year}-12-20T00:00:00Z/{year + 1}-03-05T00:00:00Z', 'limit': 100,
            'query': {'eo:cloud_cover': {'lt': 12}}})
        response.raise_for_status()
        # A few scenes exist only in a requester-pays bucket.
        scenes += [scene for scene in response.json()['features'] if scene['assets']['red']['href'].startswith('https://')]
    scenes.sort(key=lambda scene: scene['properties']['eo:cloud_cover'])
    images = []
    for scene in scenes:
        if len(images) == SCENES:
            break
        try:
            with rasterio.open(scene['assets']['red']['href']) as source, WarpedVRT(
                    source, crs='EPSG:3857', transform=from_bounds(*bounds, *size), width=size[0], height=size[1],
                    resampling=Resampling.cubic) as warped:
                image = warped.read(1).astype('f4')
        except rasterio.errors.RasterioError as error:
            print(f'{resort_id}: skipped {scene["id"]}: {error}', file=sys.stderr)
            continue
        if (image == 0).mean() < 0.02:
            images.append(image)
    if not images:
        raise RuntimeError(f'{resort_id}: no clear winter scene')
    composite = np.median(images, axis=0)
    np.save(path, composite)
    return composite


def outlines(resort_id, runs, cache):
    runs = [run for run in runs if not run['area'] and not run.get('outline')]
    lines = {run['id']: LineString([mercator_m(*c) for c in run['coords']]) for run in runs}
    if not lines:
        return {}
    metre = 1 / math.cos(math.radians(runs[0]['coords'][0][0]))   # Mercator units per ground metre.
    result = {}
    snowy = {}
    for run in runs:
        if run.get('width'):
            band = lines[run['id']].buffer(run['width'] / 2 * metre, cap_style='flat')
            for other in result.values():   # Where two runs share a trail, the first one listed keeps it.
                band = band.difference(other)
            result[run['id']] = band
        else:
            snowy[run['id']] = lines[run['id']]
    if snowy:
        west, south, east, north = unary_union(list(snowy.values())).buffer(350 * metre).bounds
        size = (round((east - west) / PIXEL), round((north - south) / PIXEL))
        transform = from_bounds(west, south, east, north, *size)
        snow = winter_composite(resort_id, (west, south, east, north), size, cache)
        ids = list(snowy)
        seeds = rasterize([(snowy[i], n + 1) for n, i in enumerate(ids)], (size[1], size[0]), transform=transform, all_touched=True)
        distance, nearest = ndimage.distance_transform_edt(seeds == 0, return_indices=True)
        owner = seeds[tuple(nearest)]
        near_m = distance * PIXEL / metre
        mask = np.zeros_like(owner)
        groomed = np.percentile(snow[seeds > 0], 85)
        for n, run_id in enumerate(ids):
            mine = owner == n + 1
            bright = np.percentile(snow[mine & (near_m <= 6)], 60)
            dark = np.percentile(snow[mine & (near_m <= 150)], 8)
            has_snow = bright > 0.55 * groomed and bright > 2 * max(dark, 250)
            band = near_m <= (MIN_HALF_WIDTH_M if has_snow else FALLBACK_HALF_WIDTH_M)
            if has_snow:
                band |= (near_m <= MAX_HALF_WIDTH_M) & (snow > dark + 0.5 * (bright - dark))
            mask[mine & band] = n + 1
        for n, run_id in enumerate(ids):
            mine = ndimage.binary_opening(mask == n + 1, iterations=2) | ((mask == n + 1) & (near_m <= MIN_HALF_WIDTH_M))
            labels, _ = ndimage.label(mine)
            touching = np.unique(labels[(seeds == n + 1) & mine])
            mine = ndimage.binary_fill_holes(np.isin(labels, touching[touching > 0])) & (owner == n + 1)
            parts = [shape(geometry) for geometry, _ in shapes(mine.astype('u1'), mask=mine, transform=transform)]
            result[run_id] = unary_union(parts).buffer(5 * metre).buffer(-5 * metre)
    rings = {}
    for run_id, polygon in result.items():
        polygon = polygon.simplify(2.2 * metre)
        polygons = [p for p in getattr(polygon, 'geoms', [polygon]) if p.area > 150 * metre ** 2]
        rings[str(run_id)] = [[to_latlon(*c) for c in ring.coords] for p in polygons
                              for ring in [p.exterior, *[hole for hole in p.interiors if LineString(hole).convex_hull.area > 700 * metre ** 2]]]
    return rings


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--only', nargs='*')
    parser.add_argument('--osm', help='directory of saved OSM extracts, as for build_slope_maps.py')
    parser.add_argument('--cache', default=str(maps.ROOT / '.cache' / 'sentinel'))
    args = parser.parse_args()
    os.environ.update(GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR', GDAL_HTTP_MAX_RETRY='3')
    cache = pathlib.Path(args.cache)
    cache.mkdir(parents=True, exist_ok=True)
    sources = maps.load_sources()
    wanted = args.only or list(sources.resorts)
    path = maps.DATA / 'outlines.json'
    saved = json.loads(path.read_text()) if path.exists() else {}

    def work(resort_id):
        runs, _ = maps.collect(resort_id, sources, args.osm)
        return outlines(resort_id, runs, cache) if runs else {}

    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        for resort_id, rings in zip(wanted, pool.map(work, wanted)):
            saved.pop(resort_id, None)
            if rings:
                saved[resort_id] = rings
            print(f'{resort_id}: {len(rings)} outlines', file=sys.stderr)
    path.write_text(json.dumps(dict(sorted(saved.items())), separators=(',', ':')) + '\n')


if __name__ == '__main__':
    main()
