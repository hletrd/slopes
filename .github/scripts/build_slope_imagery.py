#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy", "pillow", "rasterio", "requests"]
# ///
"""Bakes each resort's ground imagery and ambient occlusion for the 3D slope map, from maps/<id>.json and .png.

  maps/<id>-ortho.jpg  the median of up to a dozen Sentinel-2 scenes from early November, after the leaves fall and
                       before the snow, with each scene's cloud, cloud shadow and cirrus pixels left out (its scene
                       classification). Zoom 14: about 7.6 m a pixel in Korea, finer than the 10 m source. It spans the
                       grid's pixel centres, like the run overlay, so it fits the mesh.
  maps/<id>-ao.png     ambient occlusion on the elevation grid, one byte a pixel: 255 open sky, darker in valleys.
It also puts the Copernicus credit in the map's attribution. Run it after build_slope_maps.py:
  uv run .github/scripts/build_slope_imagery.py [ids...]
EOX's Sentinel-2 cloudless 2016 mosaic, used first, kept clouds over some resorts (Muju, Jisan) and showed summer
grass where the runs are; its later years are non-commercial.

Contains modified Copernicus Sentinel data, read from the Earth Search catalog on AWS.
"""
import argparse
import concurrent.futures
import json
import math
import pathlib
import sys

import numpy as np
import requests
import rasterio
from PIL import Image, ImageFilter
from rasterio.enums import Resampling
from rasterio.transform import from_bounds
from rasterio.vrt import WarpedVRT

ROOT = pathlib.Path(__file__).resolve().parents[2]
STAC = 'https://earth-search.aws.element84.com/v1/search'
UA = {'User-Agent': 'slopes-map-builder (https://github.com/hletrd/slopes)'}
CREDIT = 'Contains modified Copernicus Sentinel data'
OLD_CREDITS = ('Sentinel-2 cloudless - https://s2maps.eu by EOX IT Services GmbH '
               '(Contains modified Copernicus Sentinel data 2016 & 2017)',)
WORLD = 6378137 * math.pi
YEARS = range(2019, 2026)
SEASON = ('10-28', '11-22')    # Leaves down in the mountains, snow not yet; a few runs may already be made white.
SCENES = 12
CLOUDY = {0, 1, 3, 8, 9, 10}   # Scene classes left out: no data, saturated, cloud shadow, clouds, cirrus.
TILE = 256
ZOOM = 14
EXAGGERATION = 1.25      # As slope-map.mjs draws the terrain.
AO_DIRECTIONS = 16
AO_REACH_M = 1200
AO_SAMPLES = 24


def heights(path):
    """Metres from the Terrarium PNG: R*256 + G + B/256 - 32768."""
    rgb = np.asarray(Image.open(path).convert('RGB'), dtype=np.float64)
    return rgb[..., 0] * 256 + rgb[..., 1] + rgb[..., 2] / 256 - 32768


def ambient_occlusion(height, metres_per_pixel, exaggeration=EXAGGERATION, directions=AO_DIRECTIONS,
                      reach_m=AO_REACH_M, samples=AO_SAMPLES):
    """Share of the sky each grid point sees, from the highest horizon in each direction (0 to 1)."""
    h = height * exaggeration
    rows, cols = h.shape
    reach = max(2.0, reach_m / metres_per_pixel)
    # Steps grow geometrically: near ground shapes the shading, far ridges only darken a little.
    steps = np.unique(np.round(np.geomspace(1, reach, samples)).astype(int))
    ys, xs = np.mgrid[0:rows, 0:cols]
    visible = np.zeros_like(h)
    for k in range(directions):
        angle = 2 * math.pi * k / directions
        dx, dy = math.cos(angle), math.sin(angle)
        horizon = np.zeros_like(h)
        for step in steps:
            sx = np.clip(np.round(xs + dx * step).astype(int), 0, cols - 1)
            sy = np.clip(np.round(ys + dy * step).astype(int), 0, rows - 1)
            distance = step * metres_per_pixel
            horizon = np.maximum(horizon, (h[sy, sx] - h) / distance)
        visible += 1 - np.sin(np.arctan(horizon))
    return visible / directions


def ao_image(ao):
    """Eight bits, lightly smoothed and in 64 steps: the 30 m elevation's noise otherwise doubles the PNG."""
    image = Image.fromarray(np.round(ao * 255).astype(np.uint8), 'L').filter(ImageFilter.GaussianBlur(0.8))
    return Image.fromarray((np.asarray(image) // 4 * 4).astype(np.uint8), 'L')


def crop_box(meta, zoom=ZOOM):
    """Global pixels at `zoom` from the first grid pixel's centre to the last one's."""
    scale = 2 ** (zoom - meta['zoom'])
    left, top = meta['origin']
    x0, y0 = int((left + 0.5) * scale), int((top + 0.5) * scale)
    return x0, y0, x0 + (meta['width'] - 1) * scale, y0 + (meta['height'] - 1) * scale


def mercator_bounds(box, zoom=ZOOM):
    """Web Mercator metres (left, bottom, right, top) of a box of global pixels at `zoom`."""
    size = TILE * 2 ** zoom
    x = lambda px: px / size * 2 * WORLD - WORLD
    y = lambda py: WORLD - py / size * 2 * WORLD
    return x(box[0]), y(box[3]), x(box[2]), y(box[1])


def lonlat(x, y):
    return x / WORLD * 180, math.degrees(2 * math.atan(math.exp(y / WORLD * math.pi)) - math.pi / 2)


def scenes(bounds):
    west, south = lonlat(bounds[0], bounds[1])
    east, north = lonlat(bounds[2], bounds[3])
    found = []
    for year in YEARS:
        response = requests.post(STAC, timeout=60, headers=UA, json={
            'collections': ['sentinel-2-l2a'], 'bbox': [west, south, east, north],
            'datetime': f'{year}-{SEASON[0]}T00:00:00Z/{year}-{SEASON[1]}T23:59:59Z', 'limit': 100,
            'query': {'eo:cloud_cover': {'lt': 30}}})
        response.raise_for_status()
        # A few scenes exist only in a requester-pays bucket.
        found += [scene for scene in response.json()['features'] if scene['assets']['visual']['href'].startswith('https://')]
    return sorted(found, key=lambda scene: scene['properties']['eo:cloud_cover'])


def warp(href, bounds, size, resampling, bands):
    with rasterio.open(href) as source, WarpedVRT(source, crs='EPSG:3857', transform=from_bounds(*bounds, *size),
                                                  width=size[0], height=size[1], resampling=resampling) as warped:
        return warped.read(bands)


def ground_normals(height, metres_per_pixel, size):
    """Unit normals (east, north, up) of the elevation grid at the photo's pixels, which span the grid's pixel centres."""
    rows, cols = height.shape
    gy = np.linspace(0, rows - 1, size[1])
    gx = np.linspace(0, cols - 1, size[0])
    dz_east = np.gradient(height, axis=1) / metres_per_pixel
    dz_south = np.gradient(height, axis=0) / metres_per_pixel
    def sample(grid):
        y0 = np.clip(gy.astype(int), 0, rows - 2)[:, None]
        x0 = np.clip(gx.astype(int), 0, cols - 2)[None, :]
        fy, fx = gy[:, None] - y0, gx[None, :] - x0
        return (grid[y0, x0] * (1 - fx) * (1 - fy) + grid[y0, x0 + 1] * fx * (1 - fy)
                + grid[y0 + 1, x0] * (1 - fx) * fy + grid[y0 + 1, x0 + 1] * fx * fy)
    normal = np.stack([-sample(dz_east), sample(dz_south), np.ones(size[::-1])])
    return normal / np.linalg.norm(normal, axis=0)


def flatten_light(colour, normals, azimuth, elevation):
    """Takes the sun's shading out of a scene (C-correction): each band divided by how squarely its sun met the ground,
    softened by the band's own diffuse share, fitted on the scene's clear pixels."""
    az, el = math.radians(azimuth), math.radians(elevation)
    sun = np.array([math.sin(az) * math.cos(el), math.cos(az) * math.cos(el), math.sin(el)])
    incidence = np.tensordot(sun, normals, axes=1)
    clear = np.isfinite(colour[0])
    for band in colour:
        slope, intercept = np.polyfit(incidence[clear], band[clear], 1)
        c = min(max(intercept / slope, 0.05), 2.0) if slope > 0 else 2.0
        band *= (math.sin(el) + c) / np.maximum(incidence + c, 0.05)
    return colour


def clear_pixels(scene, bounds, size, normals):
    """The scene's true colour where its scene classification saw ground, NaN elsewhere, with the sun's shading taken
    out; None when unreadable."""
    try:
        colour = warp(scene['assets']['visual']['href'], bounds, size, Resampling.cubic, [1, 2, 3]).astype('f4')
        classes = warp(scene['assets']['scl']['href'], bounds, size, Resampling.nearest, 1)
    except rasterio.errors.RasterioError as error:
        print(f'skipped {scene["id"]}: {error}', file=sys.stderr)
        return None
    cloudy = np.isin(classes, list(CLOUDY)) | (colour.max(axis=0) == 0)
    colour[:, cloudy] = np.nan
    if np.isfinite(colour[0]).mean() < 0.05:
        return colour
    props = scene['properties']
    return flatten_light(colour, normals, props['view:sun_azimuth'], props['view:sun_elevation'])


def imagery(meta, height, zoom=ZOOM):
    box = crop_box(meta, zoom)
    size = (box[2] - box[0], box[3] - box[1])
    bounds = mercator_bounds(box, zoom)
    found = scenes(bounds)
    normals = ground_normals(height, meta['metersPerPixel'], size)
    images = []
    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        for image in pool.map(lambda scene: clear_pixels(scene, bounds, size, normals), found[:SCENES * 2]):
            # A scene at the edge of its tile may miss the resort; one that sees little ground adds nothing.
            if image is not None and np.isfinite(image[0]).mean() > 0.3:
                images.append(image)
            if len(images) == SCENES:
                break
    if not images:
        raise RuntimeError(f'{meta["id"]}: no clear scene')
    stack = np.stack(images)
    with np.errstate(all='ignore'):
        median = np.nanmedian(stack, axis=0)
    # Pixels clouded in every scene take the median of the other scenes' guesses, then of their neighbourhood.
    gaps = ~np.isfinite(median)
    if gaps.any():
        median[gaps] = 0
        filled = np.array(Image.fromarray(np.clip(median.transpose(1, 2, 0), 0, 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(9)))
        median[gaps] = filled.transpose(2, 0, 1)[gaps]
    print(f'{meta["id"]}: {len(images)} scenes, {gaps[0].mean():.1%} never clear', file=sys.stderr)
    return Image.fromarray(np.clip(median.transpose(1, 2, 0), 0, 255).astype(np.uint8), 'RGB')


def with_credit(attribution):
    parts = [part for part in attribution.split(' | ') if part and part not in OLD_CREDITS]
    return ' | '.join(parts if CREDIT in parts else parts + [CREDIT])


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('ids', nargs='*', help='resort ids (default: every map)')
    args = parser.parse_args()
    maps = ROOT / 'maps'
    index = json.loads((maps / 'index.json').read_text(encoding='utf-8'))
    for resort_id in args.ids or sorted(index):
        meta_path = maps / f'{resort_id}.json'
        meta = json.loads(meta_path.read_text(encoding='utf-8'))
        height = heights(maps / f'{resort_id}.png')
        photo = imagery(meta, height)
        photo.save(maps / f'{resort_id}-ortho.jpg', quality=84, optimize=True, progressive=True)
        ao = ambient_occlusion(height, meta['metersPerPixel'])
        ao_image(ao).save(maps / f'{resort_id}-ao.png', optimize=True)
        credit = with_credit(meta['attribution'])
        if credit != meta['attribution']:
            meta['attribution'] = credit
            meta_path.write_text(json.dumps(meta, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        print(f'{resort_id}: {photo.width}x{photo.height}, ao {ao.min():.2f}-{ao.max():.2f}', file=sys.stderr)


if __name__ == '__main__':
    main()
