// The 3D slope map's buildings: walls with rows of windows, and flat, gable, hip or pyramid roofs.
const FLOOR_M = 3.3;
const BAY_M = 4;
const ROOF = '#c9a27a';
const WALL = '#f1e6d6';
const CURVED_M = 3.5;      // How far the sloping edge of a roof reaches in over an irregular footprint.

// One window in one wall bay, tiled across each facade. White, so each building's own colour tints it.
function facade(THREE, renderer) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, 64, 64);
  context.fillStyle = '#6f8196';
  context.fillRect(14, 16, 36, 30);
  context.fillStyle = '#d9d9d9';
  context.fillRect(0, 60, 64, 4);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return texture;
}

const signedArea = ring => ring.reduce((sum, [x, z], i) => {
  const [nextX, nextZ] = ring[(i + 1) % ring.length];
  return sum + x * nextZ - nextX * z;
}, 0) / 2;

// The smallest rectangle around a footprint: its centre, long and short half sizes and long direction.
export function boundingRectangle(ring) {
  let best = null;
  ring.forEach(([x, z], i) => {
    const [nextX, nextZ] = ring[(i + 1) % ring.length];
    const length = Math.hypot(nextX - x, nextZ - z);
    if (length < 0.1) return;
    const [ux, uz] = [(nextX - x) / length, (nextZ - z) / length];
    const along = ring.map(([px, pz]) => px * ux + pz * uz), across = ring.map(([px, pz]) => pz * ux - px * uz);
    const [a0, a1, b0, b1] = [Math.min(...along), Math.max(...along), Math.min(...across), Math.max(...across)];
    const area = (a1 - a0) * (b1 - b0);
    if (best && area >= best.area) return;
    const [a, b] = [(a0 + a1) / 2, (b0 + b1) / 2];
    best = { area, centre: [a * ux - b * uz, a * uz + b * ux], long: (a1 - a0) / 2, short: (b1 - b0) / 2, direction: [ux, uz] };
  });
  if (best.short > best.long) best = { ...best, long: best.short, short: best.long, direction: [-best.direction[1], best.direction[0]] };
  return best;
}

// Moves each side of a footprint inwards; null where the footprint is too narrow for it.
function inset(ring, distance) {
  const moved = ring.map(([x, z], i) => {
    const [px, pz] = ring[(i + ring.length - 1) % ring.length], [nx, nz] = ring[(i + 1) % ring.length];
    const a = Math.hypot(x - px, z - pz), b = Math.hypot(nx - x, nz - z);
    const first = [-(z - pz) / a, (x - px) / a], second = [-(nz - z) / b, (nx - x) / b];
    const scale = distance / Math.max(0.35, 1 + first[0] * second[0] + first[1] * second[1]);
    return [x + (first[0] + second[0]) * scale, z + (first[1] + second[1]) * scale];
  });
  const [before, after] = [signedArea(ring), signedArea(moved)];
  return after > 0.25 * before && after < before ? moved : null;
}

// `toWorld` maps a grid point to the terrain. Everything goes into two meshes, so a village costs two draw calls.
export function createBuildings(THREE, renderer, buildings, toWorld, exaggeration) {
  const walls = { position: [], color: [], uv: [] }, roofs = { position: [], color: [] };
  const triangle = (target, color, ...corners) => {
    for (const corner of corners) { target.position.push(...corner); target.color.push(color.r, color.g, color.b); }
  };
  for (const { points, height, roof, roofColor, wallColor } of buildings) {
    const corners = points.slice(0, -1).map(([x, y]) => toWorld(x, y)).filter((corner, i, all) => {
      const last = all[(i + all.length - 1) % all.length];
      return Math.hypot(corner.x - last.x, corner.z - last.z) > 0.3;
    });
    if (corners.length < 3) continue;
    const ground = corners.map(({ y }) => y);
    let ring = corners.map(({ x, z }) => [x, z]);
    if (signedArea(ring) < 0) ring = ring.reverse();
    const rectangle = boundingRectangle(ring);
    const metres = height || (signedArea(ring) > 250 ? 14 : 7);
    const base = Math.min(...ground);
    const middle = ground.reduce((sum, y) => sum + y, 0) / ground.length;
    const rise = roof ? Math.min(7, rectangle.short * 0.7, metres * 0.5) * exaggeration : 0;
    const top = Math.max(middle + metres * exaggeration, Math.max(...ground) + 3);
    const wall = new THREE.Color(wallColor || WALL), cover = new THREE.Color(roofColor || (wallColor && !roof ? '#8d8a86' : ROOF));

    // Windows count down from the eaves, so the cut-off row is the one in the ground. Sheds have none.
    const uv = (distance, y) => (metres < 8 ? [0.02, 0.5] : [distance, (y - top) / (FLOOR_M * exaggeration)]);
    ring.forEach(([x, z], i) => {
      const [nextX, nextZ] = ring[(i + 1) % ring.length];
      const bays = Math.max(1, Math.round(Math.hypot(nextX - x, nextZ - z) / BAY_M));
      triangle(walls, wall, [x, base, z], [x, top, z], [nextX, top, nextZ], [x, base, z], [nextX, top, nextZ], [nextX, base, nextZ]);
      walls.uv.push(...uv(0, base), ...uv(0, top), ...uv(bays, top), ...uv(0, base), ...uv(bays, top), ...uv(bays, base));
    });

    const flat = (outline, y) => {
      const contour = outline.map(([x, z]) => new THREE.Vector2(x, z));
      for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, [])) {
        triangle(roofs, cover, ...[a, c, b].map(index => [outline[index][0], y, outline[index][1]]));
      }
    };
    const boxy = signedArea(ring) > 0.8 * rectangle.area;
    if (rise && boxy) {
      const { centre, long, short, direction: [ux, uz] } = rectangle;
      const at = (a, b, y) => [centre[0] + a * ux - b * uz, y, centre[1] + a * uz + b * ux];
      const ridge = roof === 'gable' ? long : roof === 'pyramid' ? 0 : Math.max(0, long - short);
      const [p, q, r, s] = [at(-long, -short, top), at(long, -short, top), at(long, short, top), at(-long, short, top)];
      const [left, right] = [at(-ridge, 0, top + rise), at(ridge, 0, top + rise)];
      triangle(roofs, cover, p, left, right, p, right, q, r, right, left, r, left, s);
      const end = roof === 'gable' ? wall : cover;
      triangle(roofs, end, q, right, r, s, left, p);
    } else if (rise) {
      const inner = inset(ring, Math.min(CURVED_M, rectangle.short * 0.4));
      if (!inner) { flat(ring, top); continue; }
      const crown = top + Math.min(rise, 3.5 * exaggeration);
      ring.forEach(([x, z], i) => {
        const j = (i + 1) % ring.length;
        triangle(roofs, cover, [x, top, z], [inner[i][0], crown, inner[i][1]], [inner[j][0], crown, inner[j][1]],
          [x, top, z], [inner[j][0], crown, inner[j][1]], [ring[j][0], top, ring[j][1]]);
      });
      flat(inner, crown);
    } else flat(ring, top);
  }

  const group = new THREE.Group();
  const texture = facade(THREE, renderer);
  const add = (source, options) => {
    const geometry = new THREE.BufferGeometry();
    for (const [name, size] of [['position', 3], ['color', 3], ['uv', 2]]) {
      if (source[name]) geometry.setAttribute(name, new THREE.Float32BufferAttribute(source[name], size));
    }
    geometry.computeVertexNormals();
    group.add(new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ vertexColors: true, emissive: '#2a2a2a', side: THREE.DoubleSide, ...options })));
  };
  if (walls.position.length) { add(walls, { map: texture }); add(roofs, {}); }
  return {
    group,
    dispose() {
      texture.dispose();
      for (const { geometry, material } of group.children) { geometry.dispose(); material.dispose(); }
    },
  };
}
