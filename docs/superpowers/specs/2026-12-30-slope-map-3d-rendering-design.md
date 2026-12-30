# 3D slope map: real imagery and rendering effects

## Intent

The owner wants the 3D slope map to look like a real place: a map texture draped over the terrain (as on
winter.astn.kr's slope view) and modern rendering on top of it. They listed effects twice and asked for the ones that
apply and make sense: procedural noise, normal maps, roughness map, ambient occlusion, HDRI sky, soft shadows, planar
reflection, subsurface scattering, particles, volumetric light, colour grade, then geometry clipmaps, texture
splatting, Rayleigh scattering, interior mapping, image-based lighting and crepuscular rays.

## Goals

- Every resort's 3D ground shows real imagery instead of the procedural green relief, North Korean resorts included.
- The scene is lit like a sunny winter day: sky, sun, soft shadows, ambient light from the sky, haze in the distance.
- Phones stay smooth; the heavy parts scale down or switch off there.
- The 2D map, run lines, lifts, labels, GPS mode, the run preview and capture keep working as now.

## Non-goals and anti-goals

- No runtime tile service, no API key, no third-party request while viewing: the imagery ships with the site.
- No new framework or bundler; Three.js 0.187 from jsDelivr as now.
- Anti-goal: a scene so heavy that phones stutter or drain while the map sits still. Rendering stays on demand, except
  while snow particles fall.
- Anti-goal: effects that fight the imagery (light from one side, photo shadows from the other).

## Approaches

1. Bake Sentinel-2 cloudless 2016 (EOX, CC BY 4.0, 10 m) per resort at build time. **Picked** by the owner ("go on"
   after this was recommended): covers all 27 resorts, no keys, redistributable, works offline.
2. VWorld aerial tiles at runtime: much sharper, but South Korea only, a key, display-only terms and a tiled LOD
   terrain. Left for later.
3. 1 plus VWorld near the runs: best looking, most work. Later, if 1 looks too soft.

## Effects: what applies

| Effect | Decision | How |
|---|---|---|
| Real imagery | yes | `maps/<id>-ortho.jpg`, zoom 14 (about 7.6 m a pixel, finer than the 10 m source) |
| Ambient occlusion | yes | baked from the elevation grid at build time (horizon scan, 16 directions, 1.2 km), `maps/<id>-ao.png`, used as `aoMap` |
| Texture splatting | yes | in the terrain shader: snow by elevation and flatness, rock on steep faces, forest from dark imagery; blended into the photo, which is summer |
| Procedural noise | yes | world-space fBm in the same shader, breaking up the 10 m pixels at close range |
| Normal maps | yes, procedural | detail normals from the noise derivatives per splat layer; the mesh already carries the 30 m elevation, so a DEM normal map adds nothing |
| Roughness map | yes, procedural | per splat layer: snow smoother (sun glints), forest and rock rough |
| Subsurface scattering | approximated | wrapped diffuse with a blue tint on snow, so shaded snow glows instead of going grey |
| HDRI sky / IBL | yes, procedural | Three.js `Sky` (Preetham: Rayleigh and Mie) as the background and, through PMREM, `scene.environment`. A downloaded HDRI would cost megabytes and show the wrong place |
| Rayleigh scattering | yes | the `Sky` above, plus aerial perspective: the fog colour takes the sky's tint and brightens toward the sun |
| Soft shadows | yes | one directional sun, `PCFShadowMap` with `radius` (r187 removed `PCFSoftShadowMap`), drawn once since nothing moves; 4096 desktop, 2048 phone |
| Volumetric light / crepuscular rays | yes, screen space | a post pass blurs the sky radially toward the sun's screen position, masked by depth; only visible when the sun is on screen (low previews), off on phones |
| Colour grade | yes | AgX tone mapping and a grade pass (contrast, saturation, cool shadows, warm highlights, slight vignette) |
| Particles | yes, in the run preview | falling snow around the eye while standing on a run; off with reduced motion |
| Planar reflection | ponds only, desktop | `Reflector` on the mapped ponds (up to 3), frozen-ice tint; they are small at this scale |
| Geometry clipmaps | no | the grid is at most 680 × 680 from 30 m SRTM; clipmaps pay off only with finer elevation, which we do not have |
| Interior mapping | no | buildings are seen from hundreds of metres; windows are a few pixels |

The sun is fixed south-south-east and 28 degrees up, a winter late morning (solstice noon is about 29 degrees): the
Sentinel-2 passes are near 10:30 local time, so the light comes from the side of the shading already in the photo.
At 42 degrees, the first choice, the orbit camera could never bring the sun near the screen and the shafts never
showed. The dark theme keeps its dark sky, dims the scene and drops the
sun glow and rays.

## Build

`.github/scripts/build_slope_imagery.py` (PEP 723 header, `uv run`), separate from `build_slope_maps.py` so imagery
can be rebuilt without OSM. For each `maps/<id>.json` it fetches the EOX `s2cloudless_3857` tiles covering the grid,
crops them to the grid's pixel centres (as the run overlay is), writes the JPEG, computes AO and writes the PNG, and
adds the EOX credit to the map's `attribution`. `build_slope_maps.py` keeps the credit in its attribution text. Tiles
are cached under `.cache/s2cloudless`.

Credit: "Sentinel-2 cloudless - https://s2maps.eu by EOX IT Services GmbH (Contains modified Copernicus Sentinel data
2016 & 2017)".

## Runtime

A new module, `slope-map-render.mjs`, holds the scene dressing (sky, IBL, sun and shadows, terrain material, post
passes, particles, reflections) so `slope-map.mjs` keeps the map logic. `show3d` loads the imagery and AO with the
other data; if either fails it falls back to the relief and renders as before. Previewing still swaps in the snow
ground. Capture renders through the composer.

## Left to the builder

Shader constants, splat thresholds, exact grade values, how the rays fade, and phone limits, judged on screenshots of
several resorts in both themes.

## As built (2026-12-30)

- The traced run outlines take in woods between runs, so inside them snow lies only where the photo is bright (a
  clearing: linear luma 0.03 to 0.055; woods sit near 0.025, runs near 0.06 at High1).
- Over the photo the run overlay keeps 15 % of its white run areas and 30 % of its pond fill (desktops, which mirror
  the ponds), so the shader's snow and the mirrors show through.
- Woods get tree crowns about 6 m across (colour and bumps); snow and rock a finer grain.
- Snow flakes fill a 40 m box standing mostly above the eye and draw after the transparent terrain.
- `prepare.js` now copies `maps/*.jpg` to the site; it copied only PNGs before.

## Revision (2026-12-30, after the owner's look: "눈밭이 엄청 넓고 이상해")

- Snow was laid with the run preview's mask (outlines plus 25 m, line runs 45 m each side, 30 m blur), gated by the
  photo's brightness. It now lies exactly within the traced run outlines (6 m soft edge), without a photo gate;
  retired and never-opened runs stay bare. The woods above three quarters of the runs' height range get a light
  frost (35 %, crowns dark) instead of snow; the run preview frosts all woods a little.
- EOX's 2016 mosaic kept clouds over several resorts (Muju, Jisan, Kanggye) and showed runs as summer grass. The
  imagery is now built from Sentinel-2 L2A (Earth Search): up to 12 scenes from 28 October to 22 November,
  2019-2025, cloud, shadow and cirrus pixels removed by each scene's classification, the sun's shading taken out per
  scene (C-correction with the scene's sun angles and the elevation grid), then the median. Leaf-off woods read as
  winter, and the credit is Copernicus alone. Shading finer than the 30 m elevation stays, from the same SSE side as
  the scene's sun.

## Revision 2 (snow edges in steps; buildings)

- The snow mask was white on a transparent canvas, and the shader reads its red channel: the blurred rim kept full
  white and only its alpha faded, so every pixel the blur touched was snow and the edge fell on texel steps. The
  canvas now starts black; the mask is about 2.5 m a texel with an 8 m soft rim, and the edge wanders with coarse
  noise. That bug, not only the margins, was why the first snow reached so far past the runs.
- Traced outlines follow the scenes' 10 m pixels. `smoothRing` (two 1-2-1 averages and one Chaikin pass) evens them
  for the 2D map, the run overlay and the snow alike.
- Buildings take `buildingMaterials`: standard materials in the scene's light and haze; facade panes are glass
  (roughness 0.08, mirroring the sky through the IBL), and in the dark theme about one room in three is lit; roofs
  hold snow up to about 45 degrees. Interior mapping is still left out: windows are a few pixels except up close.
