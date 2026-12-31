// The 3D slope map's look: real imagery winterized in the terrain shader, a physical sky that also lights the scene,
// one sun with soft shadows, haze, light shafts, a colour grade, falling snow in the run preview and mirror ponds.
// slope-map.mjs keeps the map itself (mesh, runs, labels, camera); this module only dresses the scene it builds.
// Coordinates: x east, y up, z south, in metres; the terrain mesh is centred on the origin.

const ADDON = 'https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/';
const ADDONS = {
  Sky: 'objects/Sky.js', Reflector: 'objects/Reflector.js', EffectComposer: 'postprocessing/EffectComposer.js',
  RenderPass: 'postprocessing/RenderPass.js', ShaderPass: 'postprocessing/ShaderPass.js', OutputPass: 'postprocessing/OutputPass.js',
};
// South-south-east, as on a winter late morning in Korea (noon at the solstice is about 29 degrees up). Sentinel-2
// passes near 10:30 too, so the light comes from the side the photos' own shading does.
const SUN = { azimuth: 160, elevation: 28 };
const SUN_COLOR = '#fff1de';
const FOG = { light: '#c3d6e6', dark: '#1b2230' };
const SNOW_FLAKES = 3200;
const SNOW_BOX = 40;      // Metres around the eye that the flakes fill; the box stands mostly above it, clear of the slope.

export const isPhone = () => matchMedia('(max-width: 768px), (pointer: coarse)').matches;
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export async function loadRenderAddons() {
  const modules = await Promise.all(Object.values(ADDONS).map(path => import(`${ADDON}${path}/+esm`)));
  return Object.fromEntries(Object.keys(ADDONS).map((name, i) => [name, modules[i][name]]));
}

// The baked imagery and ambient occlusion (build_slope_imagery.py), or null when either is missing: the map then keeps
// its drawn relief.
const grounds = new Map();
export function loadGround(id, base = '') {
  if (!grounds.has(id)) {
    const image = name => fetch(`${base}maps/${id}-${name}`).then(response => {
      if (!response.ok) throw new Error(`${name} ${response.status}`);
      return response.blob();
    }).then(blob => createImageBitmap(blob));
    grounds.set(id, Promise.all([image('ortho.jpg'), image('ao.png')])
      .then(([photo, ao]) => ({ photo, ao }))
      .catch(error => { console.warn('Slope map imagery:', error); grounds.delete(id); return null; }));
  }
  return grounds.get(id);
}

// The photo on a canvas, its rim fading out over `fade` grid pixels like the drawn relief, so the terrain melts
// into the sky. The photo spans the grid's pixel centres, `width` and `height` being the grid's size.
export function groundCanvas(photo, width, height, fade) {
  const canvas = document.createElement('canvas');
  canvas.width = photo.width;
  canvas.height = photo.height;
  const context = canvas.getContext('2d');
  context.drawImage(photo, 0, 0);
  if (fade > 0) {
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = image.data;
    const sx = (width - 1) / canvas.width, sy = (height - 1) / canvas.height;
    // Distances from the grid's edge; only pixels nearer than `fade` change, so the inside of each row is skipped.
    const across = Float32Array.from({ length: canvas.width }, (_, px) => {
      const x = 0.5 + (px + 0.5) * sx;
      return Math.min(x - 1, width - x - 1);
    });
    const from = across.findIndex(edge => edge >= fade), to = across.findLastIndex(edge => edge >= fade);
    for (let py = 0; py < canvas.height; py++) {
      const y = 0.5 + (py + 0.5) * sy;
      const down = Math.min(y - 1, height - y - 1);
      for (let px = 0; px < across.length; px++) {
        if (px === from && down >= fade) px = to + 1;
        if (px >= across.length) break;
        pixels[(py * across.length + px) * 4 + 3] = 255 * Math.min(1, Math.max(0, Math.min(across[px], down) / fade));
      }
    }
    context.putImageData(image, 0, 0);
  }
  return canvas;
}

export function bitmapCanvas(bitmap) {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  return canvas;
}

export function sunDirection(THREE) {
  const azimuth = THREE.MathUtils.degToRad(SUN.azimuth), elevation = THREE.MathUtils.degToRad(SUN.elevation);
  return new THREE.Vector3(Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), -Math.cos(azimuth) * Math.cos(elevation));
}

// --- shaders ----------------------------------------------------------------------------------------------

const NOISE = /* glsl */ `
float slopeHash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float slopeNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
  return mix(mix(slopeHash(i), slopeHash(i + vec2(1, 0)), u.x), mix(slopeHash(i + vec2(0, 1)), slopeHash(i + vec2(1, 1)), u.x), u.y);
}
float slopeFbm(vec2 p) {
  float sum = 0.0, amplitude = 0.5;
  for (int i = 0; i < SLOPE_OCTAVES; i++) { sum += amplitude * slopeNoise(p); p = p * 2.03 + 17.1; amplitude *= 0.5; }
  return sum;
}`;

// Haze between the eye and the ground: bluish with distance (Rayleigh), brighter toward the sun (Mie), and the
// map's own fog, which hides the mountains beyond the runs.
const HAZE = /* glsl */ `
#ifdef USE_FOG
  vec3 slopeView = vSlopeWorld - cameraPosition;
  float slopeGlow = pow(max(dot(normalize(slopeView), uSunDir), 0.0), 8.0);
  float slopeHaze = (1.0 - exp(-length(slopeView) / uHazeDistance)) * uHaze;
  vec3 slopeHazeColor = mix(fogColor, uSunColor, slopeGlow * 0.55);
  gl_FragColor.rgb = mix(gl_FragColor.rgb, slopeHazeColor, max(smoothstep(fogNear, fogFar, vFogDepth), slopeHaze));
#endif`;

// Shared uniforms of the sun and the haze, updated by setTheme.
function atmosphereUniforms(THREE) {
  return {
    uSunDir: { value: sunDirection(THREE) },
    uSunColor: { value: new THREE.Color(SUN_COLOR) },
    uHaze: { value: 0.16 },
    uHazeDistance: { value: 14000 },
    uNight: { value: 0 },
  };
}

// Adds the world position and the haze to a built-in material.
function patchHaze(shader, uniforms) {
  Object.assign(shader.uniforms, uniforms);
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vSlopeWorld;\nvarying vec3 vSlopeNormal;')
    .replace('#include <fog_vertex>', '#include <fog_vertex>\nvSlopeWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvSlopeNormal = normalize(mat3(modelMatrix) * objectNormal);');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vSlopeWorld;\nvarying vec3 vSlopeNormal;\nuniform vec3 uSunDir;\nuniform vec3 uSunColor;\nuniform float uHaze;\nuniform float uHazeDistance;')
    .replace('#include <fog_fragment>', HAZE);
}

// The terrain: the summer photo turned to winter. Snow lies on the runs (snowMask, the runs and lifts with a soft
// margin) and, thinner, above `snowLine`; steep faces show rock; the woods lose their green. Fine noise adds detail
// and bumps below the photo's 10 m pixels, snow is smoother than woods and rock, and shaded snow keeps a blue glow
// (a stand-in for subsurface scattering). `boost` (0 to 1) whitens the ground for the run preview.
export function terrainMaterial(THREE, { map, aoMap, snowMask, snowLine, phone, uniforms }) {
  const own = {
    uSnowMask: { value: snowMask },
    uSnowLine: { value: snowLine },
    uSnowBoost: { value: 0 },
    uScatter: { value: 0.55 },
  };
  const material = new THREE.MeshStandardMaterial({ map, aoMap, aoMapIntensity: 1, roughness: 0.9, metalness: 0, transparent: true });
  material.onBeforeCompile = shader => {
    patchHaze(shader, uniforms);
    Object.assign(shader.uniforms, own);
    shader.defines = { ...shader.defines, SLOPE_OCTAVES: phone ? 3 : 4 };
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
uniform sampler2D uSnowMask;
uniform float uSnowLine;
uniform float uSnowBoost;
uniform float uScatter;
float slopeSnow = 0.0;
float slopeRock = 0.0;
float slopeCanopy = 0.5;
${NOISE}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
{
  vec2 ground = vSlopeWorld.xz;
  float coarse = slopeFbm(ground * 0.035);
  float fine = slopeFbm(ground * 0.4);
  // Tree crowns about 6 m across, with darker gaps between them.
  float crowns = slopeFbm(ground * 0.17 + 31.0);
  slopeCanopy = smoothstep(0.32, 0.68, crowns);
  float steep = 1.0 - clamp(vSlopeNormal.y, 0.0, 1.0);
  vec3 photo = diffuseColor.rgb;
  float luma = dot(photo, vec3(0.2126, 0.7152, 0.0722));
  vec3 woods = mix(vec3(luma) * vec3(1.12, 1.0, 0.84) * 1.1, photo, 0.6);
  slopeRock = smoothstep(0.42, 0.62, steep + (coarse - 0.5) * 0.25);
  vec3 rock = vec3(0.26, 0.25, 0.24) * (0.7 + 0.6 * fine);
  // Snow lies on the runs only, within their traced outlines; the woods above the snow line, and all of them while
  // standing on a run, are frosted instead, the crowns staying dark.
  float runs = texture2D(uSnowMask, vMapUv).r;
  // The edge wanders with the coarse noise, a few metres either way, and fades over the mask's soft rim.
  slopeSnow = smoothstep(0.2, 0.8, runs + (coarse - 0.5) * 0.3);
  float high = smoothstep(uSnowLine, uSnowLine + 300.0, vSlopeWorld.y + (coarse - 0.5) * 160.0);
  float frost = max(high * 0.35, uSnowBoost * 0.3) * (1.0 - slopeCanopy * 0.6) * (1.0 - smoothstep(0.55, 0.8, steep));
  vec3 white = vec3(0.84, 0.87, 0.92) * (0.96 + 0.05 * fine);
  vec3 bare = mix(woods * (0.62 + 0.6 * slopeCanopy), rock * (0.9 + 0.2 * fine), slopeRock * 0.85);
  bare = mix(bare, vec3(0.8, 0.83, 0.88), frost);
#ifdef USE_AOMAP
  bare *= mix(1.0, texture2D(aoMap, vAoMapUv).r, 0.45);
#endif
  diffuseColor.rgb = mix(bare, white, slopeSnow);
}`)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = mix(mix(0.95, 0.82, slopeRock), 0.48, slopeSnow);')
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
{
  // Crowns bump the woods, finer grain the snow and rock.
  float woodsShare = (1.0 - slopeSnow) * (1.0 - slopeRock);
  vec2 p = vSlopeWorld.xz * mix(0.4, 0.17, woodsShare) + woodsShare * 31.0;
  float e = 0.25;
  float dx = slopeFbm(p + vec2(e, 0.0)) - slopeFbm(p - vec2(e, 0.0));
  float dz = slopeFbm(p + vec2(0.0, e)) - slopeFbm(p - vec2(0.0, e));
  float strength = 0.35 * slopeSnow + 0.9 * slopeRock + 1.4 * woodsShare;
  normal = normalize(normal + (viewMatrix * vec4(-dx * strength, 0.0, -dz * strength, 0.0)).xyz);
}`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
{
  vec3 sunView = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
  float facing = dot(normal, sunView);
  float wrap = max(0.0, (facing + 0.6) / 1.6) - max(0.0, facing);
  reflectedLight.directDiffuse += slopeSnow * uScatter * wrap * uSunColor * vec3(0.5, 0.72, 1.0) * diffuseColor.rgb;
  reflectedLight.indirectDiffuse += slopeSnow * uScatter * 0.18 * vec3(0.55, 0.78, 1.0) * diffuseColor.rgb;
}`);
  };
  material.customProgramCacheKey = () => `slope-terrain-${phone ? 3 : 4}`;
  material.userData.uniforms = own;
  return material;
}

// The buildings (slope-map-buildings.mjs): walls tiled with one window a bay, whose glass is smooth enough to mirror the
// sky and whose rooms light up here and there in the dark theme; roofs under snow where they are flat enough to hold
// it. Both take vertex colours and sit in the same light and haze as the terrain.
export function buildingMaterials(THREE, uniforms) {
  const walls = map => {
    const material = new THREE.MeshStandardMaterial({ map, vertexColors: true, side: THREE.DoubleSide, roughness: 0.85, metalness: 0 });
    material.onBeforeCompile = shader => {
      patchHaze(shader, uniforms);
      shader.uniforms.uNight = uniforms.uNight;
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
uniform float uNight;
float slopeGlass = 0.0;
float slopeWindowHash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }`)
        // The facade texture is white wall around a blue-grey pane: the pane is glass.
        .replace('#include <map_fragment>', `vec4 slopeFacade = texture2D(map, vMapUv);
slopeGlass = 1.0 - smoothstep(0.62, 0.85, slopeFacade.r);
#include <map_fragment>
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.16, 0.2, 0.26), slopeGlass * 0.7);`)
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = mix(0.85, 0.08, slopeGlass);')
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
{
  // One in three rooms lit at night, warm and a little uneven.
  float room = slopeWindowHash(floor(vMapUv) + vec2(floor(vSlopeWorld.x * 0.05), floor(vSlopeWorld.z * 0.05)) * 7.0);
  totalEmissiveRadiance += uNight * slopeGlass * step(0.66, room) * mix(vec3(1.0, 0.72, 0.42), vec3(1.0, 0.86, 0.62), fract(room * 13.0)) * 1.4;
}`);
    };
    material.customProgramCacheKey = () => 'slope-walls';
    return material;
  };
  const roofs = () => {
    const material = new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.8, metalness: 0 });
    material.onBeforeCompile = shader => {
      patchHaze(shader, uniforms);
      shader.defines = { ...shader.defines, SLOPE_OCTAVES: 3 };
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
float slopeSnow = 0.0;
${NOISE}`)
        .replace('#include <color_fragment>', `#include <color_fragment>
{
  // Snow stays on roofs up to about 45 degrees, thinning toward the edges of that and in patches.
  float patches = slopeFbm(vSlopeWorld.xz * 0.6);
  slopeSnow = smoothstep(0.68, 0.86, abs(vSlopeNormal.y) + (patches - 0.5) * 0.25);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.86, 0.89, 0.94) * (0.95 + 0.08 * patches), slopeSnow);
}`)
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = mix(0.8, 0.5, slopeSnow);');
    };
    material.customProgramCacheKey = () => 'slope-roofs';
    return material;
  };
  return { walls, roofs };
}

// Any other standard material that should sit in the same haze.
export function hazeMaterial(THREE, options, uniforms) {
  const material = new THREE.MeshStandardMaterial(options);
  material.onBeforeCompile = shader => patchHaze(shader, uniforms);
  material.customProgramCacheKey = () => 'slope-haze';
  return material;
}

// --- sky, sun and shadows ----------------------------------------------------------------------------------

// `span` is the terrain's longest side in metres.
export function createAtmosphere(THREE, { Sky }, renderer, scene, { dark, span, phone }) {
  const uniforms = atmosphereUniforms(THREE);
  const direction = uniforms.uSunDir.value;
  const skyOptions = sky => {
    Object.assign(sky.material.uniforms, {});
    sky.material.uniforms.turbidity.value = 2.6;
    sky.material.uniforms.rayleigh.value = 1.3;
    sky.material.uniforms.mieCoefficient.value = 0.004;
    sky.material.uniforms.mieDirectionalG.value = 0.82;
    sky.material.uniforms.cloudCoverage.value = 0.22;
    sky.material.uniforms.sunPosition.value.copy(direction);
    return sky;
  };
  const sky = skyOptions(new Sky());
  scene.add(sky);

  // The sky lights the scene too (image-based lighting), through a prefiltered environment map made once.
  const pmrem = new THREE.PMREMGenerator(renderer);
  const skyScene = new THREE.Scene();
  const envSky = skyOptions(new Sky());
  envSky.scale.setScalar(1000);
  skyScene.add(envSky);
  const environment = pmrem.fromScene(skyScene, 0, 1, 2000);
  envSky.geometry.dispose();
  envSky.material.dispose();
  pmrem.dispose();
  scene.environment = environment.texture;

  // Lambert materials (buildings) ignore the environment, so a dim sky-and-snow fill remains.
  const fill = new THREE.HemisphereLight('#dfe9f5', '#8b95a0', 0.55);
  scene.add(fill);
  const sun = new THREE.DirectionalLight(SUN_COLOR, 2);
  sun.position.copy(direction).multiplyScalar(span * 1.2);
  sun.target.position.set(0, 0, 0);
  scene.add(sun, sun.target);
  sun.castShadow = true;
  const half = span * 0.62;
  Object.assign(sun.shadow.camera, { left: -half, right: half, top: half, bottom: -half, near: span * 0.1, far: span * 2.6 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.mapSize.setScalar(phone ? 2048 : 4096);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 2;
  sun.shadow.radius = phone ? 2 : 4;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // Nothing moves, so the shadows are drawn once.
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;

  const setTheme = next => {
    sky.visible = !next;
    scene.background = next ? new THREE.Color(FOG.dark) : null;
    scene.fog.color.set(next ? FOG.dark : FOG.light);
    scene.environmentIntensity = next ? 0.25 : 0.55;
    sun.intensity = next ? 0.9 : 2;
    fill.intensity = next ? 0.35 : 0.55;
    uniforms.uSunColor.value.set(next ? '#9aa6b8' : SUN_COLOR);
    uniforms.uHaze.value = next ? 0.08 : 0.16;
    uniforms.uNight.value = next ? 1 : 0;
  };
  setTheme(dark);
  return {
    uniforms,
    direction,
    sun,
    // The sky box follows the eye, so it always fills the view inside the far plane.
    follow(camera) {
      sky.position.copy(camera.position);
      sky.scale.setScalar(camera.far * 1.1);
    },
    setTheme,
    dispose() {
      sky.geometry.dispose();
      sky.material.dispose();
      environment.dispose();
      sun.shadow.map?.dispose();
    },
  };
}

// --- post-processing ---------------------------------------------------------------------------------------

// Light shafts: the sky, found by depth, smeared toward the sun's place on screen. Only noticeable when the sun is in
// or just above the view, looking south toward the horizon.
const RAYS = {
  uniforms: {
    tDiffuse: { value: null }, tDepth: { value: null }, uSun: { value: null }, uStrength: { value: 0 },
    uAspect: { value: 1 }, uTint: { value: null },
  },
  vertexShader: /* glsl */ `varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform vec2 uSun;
uniform float uStrength;
uniform float uAspect;
uniform vec3 uTint;
varying vec2 vUv;
void main() {
  vec4 base = texture2D(tDiffuse, vUv);
  if (uStrength <= 0.0) { gl_FragColor = base; return; }
  vec2 stride = (vUv - uSun) * (0.85 / float(RAY_SAMPLES));
  vec2 uv = vUv;
  float decay = 1.0;
  vec3 sum = vec3(0.0);
  for (int i = 0; i < RAY_SAMPLES; i++) {
    uv -= stride;
    float sky = step(0.99999, texture2D(tDepth, uv).x);
    sum += sky * min(texture2D(tDiffuse, uv).rgb, vec3(3.0)) * decay;
    decay *= 0.965;
  }
  float reach = 1.0 - smoothstep(0.0, 0.95, length((vUv - uSun) * vec2(uAspect, 1.0)));
  gl_FragColor = vec4(base.rgb + sum / float(RAY_SAMPLES) * uStrength * reach * uTint, base.a);
}`,
};

// A cool-shadow, warm-highlight grade with a little more contrast and colour and a faint vignette, after tone mapping.
const GRADE = {
  uniforms: { tDiffuse: { value: null }, uVignette: { value: 0.16 } },
  vertexShader: RAYS.vertexShader,
  fragmentShader: /* glsl */ `
uniform sampler2D tDiffuse;
uniform float uVignette;
varying vec2 vUv;
void main() {
  vec4 color = texture2D(tDiffuse, vUv);
  vec3 c = color.rgb;
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(luma), c, 1.1);
  c = (c - 0.5) * 1.06 + 0.5;
  c += vec3(-0.012, 0.0, 0.022) * (1.0 - luma) + vec3(0.022, 0.01, -0.014) * luma;
  c *= mix(1.0 - uVignette, 1.0, smoothstep(0.85, 0.3, length(vUv - 0.5)));
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), color.a);
}`,
};

export function createPost(THREE, { EffectComposer, RenderPass, ShaderPass, OutputPass }, renderer, scene, camera, atmosphere, { phone }) {
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 0.95;
  const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
  target.depthTexture = new THREE.DepthTexture(1, 1);
  const composer = new EffectComposer(renderer, target);
  for (const buffer of [composer.renderTarget1, composer.renderTarget2]) {
    if (!buffer.depthTexture || (buffer === composer.renderTarget2 && buffer.depthTexture === composer.renderTarget1.depthTexture)) {
      buffer.depthTexture = new THREE.DepthTexture(1, 1);
    }
  }
  composer.addPass(new RenderPass(scene, camera));
  const rays = phone ? null : new ShaderPass({ ...RAYS, defines: { RAY_SAMPLES: 48 } });
  if (rays) {
    rays.uniforms.uSun.value = new THREE.Vector2();
    rays.uniforms.uTint.value = new THREE.Color('#ffe7c4');
    composer.addPass(rays);
  }
  composer.addPass(new OutputPass());
  const grade = new ShaderPass(GRADE);
  composer.addPass(grade);

  const sunOnScreen = new THREE.Vector3();
  let raysOn = true;
  return {
    render() {
      atmosphere.follow(camera);
      if (rays) {
        sunOnScreen.copy(atmosphere.direction).multiplyScalar(camera.far * 0.5).add(camera.position).project(camera);
        // In front of the eye and not far off screen, fading out toward the edges.
        const off = Math.max(Math.abs(sunOnScreen.x), Math.abs(sunOnScreen.y));
        const strength = raysOn && sunOnScreen.z < 1 ? 0.38 * (1 - THREE.MathUtils.smoothstep(off, 1.1, 2.2)) : 0;
        rays.uniforms.uStrength.value = strength;
        rays.uniforms.uSun.value.set((sunOnScreen.x + 1) / 2, (sunOnScreen.y + 1) / 2);
        rays.uniforms.uAspect.value = camera.aspect;
        rays.uniforms.tDepth.value = composer.readBuffer.depthTexture;
      }
      composer.render();
    },
    // Builds the scene's shaders in the driver's own threads where the browser can, so the first frame does not hold
    // the page. They depend on the target drawn to, hence the composer's.
    compile() {
      atmosphere.follow(camera);
      const before = renderer.getRenderTarget();
      renderer.setRenderTarget(composer.readBuffer);
      try {
        return renderer.compileAsync(scene, camera);
      } finally {
        renderer.setRenderTarget(before);
      }
    },
    setSize(width, height, ratio) {
      composer.setPixelRatio(ratio);
      composer.setSize(width, height);
    },
    setTheme(dark) {
      raysOn = !dark;
      grade.uniforms.uVignette.value = dark ? 0.22 : 0.16;
      renderer.toneMappingExposure = dark ? 0.9 : 0.95;
    },
    dispose() {
      composer.renderTarget1.depthTexture?.dispose();
      composer.renderTarget2.depthTexture?.dispose();
      composer.dispose();
    },
  };
}

// --- snowfall ----------------------------------------------------------------------------------------------

// Flakes in a box around the eye, wrapped as they fall, so there are always some near. They move in the vertex
// shader; `update` only sets the time and the eye.
export function createSnowfall(THREE, { phone }) {
  const count = phone ? SNOW_FLAKES / 2 : SNOW_FLAKES;
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < positions.length; i++) positions[i] = Math.random() * SNOW_BOX;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const dot = document.createElement('canvas');
  dot.width = dot.height = 32;
  const context = dot.getContext('2d');
  const gradient = context.createRadialGradient(16, 16, 0, 16, 16, 16);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.45, 'rgba(255,255,255,0.75)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 32, 32);
  const map = new THREE.CanvasTexture(dot);
  const uniforms = { uTime: { value: 0 }, uEye: { value: new THREE.Vector3() }, uBox: { value: SNOW_BOX } };
  const material = new THREE.PointsMaterial({ size: 0.22, map, transparent: true, depthWrite: false, color: '#eef4ff', opacity: 0.95, fog: false });
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform vec3 uEye;\nuniform float uBox;')
      .replace('#include <begin_vertex>', `
vec3 drift = vec3(0.35 + 0.3 * sin(uTime * 0.21 + position.y), -0.9 - 0.25 * fract(position.x * 7.3), 0.2 * cos(uTime * 0.17 + position.x)) * uTime;
vec3 transformed = mod(position + drift - uEye, uBox) - vec3(0.5, 0.25, 0.5) * uBox + uEye;`);
  };
  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  // After the terrain and the run overlay, which are transparent too and would otherwise paint over the flakes.
  points.renderOrder = 2;
  points.visible = false;
  const started = performance.now();
  return {
    points,
    // Falling snow needs a frame each time; reduced motion keeps it off.
    get active() { return points.visible; },
    setActive(on) { points.visible = on && !reducedMotion(); },
    update(camera) {
      uniforms.uTime.value = (performance.now() - started) / 1000;
      uniforms.uEye.value.copy(camera.position);
    },
    dispose() {
      geometry.dispose();
      material.dispose();
      map.dispose();
    },
  };
}

// --- ponds ---------------------------------------------------------------------------------------------------

// Mirrors on the largest mapped ponds, a little frosted. Each one draws the scene again, so desktops only, and few.
export function createPonds(THREE, { Reflector }, ponds) {
  const group = new THREE.Group();
  for (const { ring, height } of ponds) {
    const shape = new THREE.Shape(ring.map(([x, z]) => new THREE.Vector2(x, -z)));
    const mirror = new Reflector(new THREE.ShapeGeometry(shape), {
      clipBias: 0.003, textureWidth: 512, textureHeight: 512, color: '#9fb0c0', multisample: 0,
    });
    mirror.rotateX(-Math.PI / 2);
    mirror.position.y = height;
    group.add(mirror);
  }
  return {
    group,
    dispose() {
      for (const mirror of group.children) {
        mirror.geometry.dispose();
        mirror.dispose();
      }
    },
  };
}
