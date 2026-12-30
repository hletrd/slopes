#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy", "pillow", "requests"]
# ///
"""Bakes each resort's ground imagery and ambient occlusion for the 3D slope map, from maps/<id>.json and .png.

  maps/<id>-ortho.jpg  Sentinel-2 cloudless 2016 by EOX (CC BY 4.0), zoom 14: about 7.6 m a pixel in Korea, finer than
                       the 10 m source. It spans the grid's pixel centres, like the run overlay, so it fits the mesh.
  maps/<id>-ao.png     ambient occlusion on the elevation grid, one byte a pixel: 255 open sky, darker in valleys.
It also adds the imagery credit to the map's attribution. Run it after build_slope_maps.py:
  uv run .github/scripts/build_slope_imagery.py [ids...]
The 2016 layer is the one under CC BY; later years are non-commercial (CC BY-NC-SA).
"""
import argparse
import io
import json
import math
import pathlib
import sys
import time

import numpy as np
import requests
from PIL import Image, ImageFilter

ROOT = pathlib.Path(__file__).resolve().parents[2]
TILES = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg'
UA = {'User-Agent': 'slopes-map-builder (https://github.com/hletrd/slopes)'}
CREDIT = ('Sentinel-2 cloudless - https://s2maps.eu by EOX IT Services GmbH '
          '(Contains modified Copernicus Sentinel data 2016 & 2017)')
TILE = 256
ZOOM = 14
EXAGGERATION = 1.25      # As slope-map.mjs draws the terrain.
AO_DIRECTIONS = 16
AO_REACH_M = 1200
AO_SAMPLES = 24
SESSION = requests.Session()
SESSION.headers.update(UA)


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


def fetch_tile(z, x, y, cache):
    path = cache / f'{z}-{x}-{y}.jpg'
    if not path.exists():
        # The tile server resets connections that come too fast: a short pause between tiles, longer after a failure.
        for attempt in range(6):
            time.sleep(0.2)
            try:
                response = SESSION.get(TILES.format(z=z, x=x, y=y), timeout=60)
            except requests.ConnectionError:
                if attempt == 5:
                    raise
                time.sleep(5 * 2 ** attempt)
                continue
            if response.status_code == 404:
                return Image.new('RGB', (TILE, TILE), (90, 100, 90))
            if response.ok:
                path.write_bytes(response.content)
                break
            time.sleep(5 * 2 ** attempt)
        else:
            response.raise_for_status()
    return Image.open(io.BytesIO(path.read_bytes())).convert('RGB')


def crop_box(meta, zoom=ZOOM):
    """Global pixels at `zoom` from the first grid pixel's centre to the last one's."""
    scale = 2 ** (zoom - meta['zoom'])
    left, top = meta['origin']
    x0, y0 = int((left + 0.5) * scale), int((top + 0.5) * scale)
    return x0, y0, x0 + (meta['width'] - 1) * scale, y0 + (meta['height'] - 1) * scale


def imagery(meta, cache, zoom=ZOOM):
    x0, y0, x1, y1 = crop_box(meta, zoom)
    canvas = Image.new('RGB', (x1 - x0, y1 - y0))
    for ty in range(y0 // TILE, (y1 - 1) // TILE + 1):
        for tx in range(x0 // TILE, (x1 - 1) // TILE + 1):
            canvas.paste(fetch_tile(zoom, tx, ty, cache), (tx * TILE - x0, ty * TILE - y0))
    return canvas


def with_credit(attribution):
    parts = [part for part in attribution.split(' | ') if part]
    return ' | '.join(parts if CREDIT in parts else parts + [CREDIT])


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('ids', nargs='*', help='resort ids (default: every map)')
    parser.add_argument('--cache', default=str(ROOT / '.cache' / 's2cloudless'))
    args = parser.parse_args()
    cache = pathlib.Path(args.cache)
    cache.mkdir(parents=True, exist_ok=True)
    maps = ROOT / 'maps'
    index = json.loads((maps / 'index.json').read_text(encoding='utf-8'))
    for resort_id in args.ids or sorted(index):
        meta_path = maps / f'{resort_id}.json'
        meta = json.loads(meta_path.read_text(encoding='utf-8'))
        photo = imagery(meta, cache)
        photo.save(maps / f'{resort_id}-ortho.jpg', quality=84, optimize=True, progressive=True)
        ao = ambient_occlusion(heights(maps / f'{resort_id}.png'), meta['metersPerPixel'])
        ao_image(ao).save(maps / f'{resort_id}-ao.png', optimize=True)
        credit = with_credit(meta['attribution'])
        if credit != meta['attribution']:
            meta['attribution'] = credit
            meta_path.write_text(json.dumps(meta, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        print(f'{resort_id}: {photo.width}x{photo.height}, ao {ao.min():.2f}-{ao.max():.2f}', file=sys.stderr)


if __name__ == '__main__':
    main()
