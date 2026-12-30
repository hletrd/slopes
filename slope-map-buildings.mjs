// The 3D slope map's buildings: walls with rows of windows, and flat, gable, hip or pyramid roofs; stands are seats rising
// away from the side they face.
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

// The ground under a footprint's walls: the terrain can dip between two corners, so this samples along each side too.
export function wallBase(points, toWorld) {
  return Math.min(...points.slice(0, -1).flatMap(([x, y], i) => {
    const [nextX, nextY] = points[i + 1];
    return [0, 0.25, 0.5, 0.75].map(t => toWorld(x + (nextX - x) * t, y + (nextY - y) * t).y);
  }));
}

// The height of a stand's seats at each corner. They rise from 1 m at the front, the side the seats face (a compass
// bearing), to `metres` at the back, and stay above the ground where a hillside rises under them.
export function standTops(ring, ground, facing, metres, exaggeration) {
  const angle = (facing || 0) * Math.PI / 180, [fx, fz] = [Math.sin(angle), -Math.cos(angle)];
  const along = ring.map(([x, z]) => x * fx + z * fz), [front, back] = [Math.max(...along), Math.min(...along)];
  const low = Math.min(...ground.filter((_, i) => front - along[i] <= 0.25 * (front - back)));
  return ring.map((_, i) => Math.max(ground[i] + exaggeration,
    low + (1 + (metres - 1) * (front - along[i]) / (front - back || 1)) * exaggeration));
}

// `toWorld` maps a grid point to the terrain. Everything goes into two meshes, so a village costs two draw calls.
// `materials` ({ walls(map), roofs() }) dresses them in the scene's own materials; without it they are plain Lambert.
export function createBuildings(THREE, renderer, buildings, toWorld, exaggeration, materials = null) {
  const walls = { position: [], color: [], uv: [] }, roofs = { position: [], color: [] };
  const triangle = (target, color, ...corners) => {
    for (const corner of corners) { target.position.push(...corner); target.color.push(color.r, color.g, color.b); }
  };
  for (const { points, height, roof, roofColor, wallColor, facing } of buildings) {
    let corners = points.slice(0, -1).map(([x, y]) => toWorld(x, y)).filter((corner, i, all) => {
      const last = all[(i + all.length - 1) % all.length];
      return Math.hypot(corner.x - last.x, corner.z - last.z) > 0.3;
    });
    if (corners.length < 3) continue;
    if (signedArea(corners.map(({ x, z }) => [x, z])) < 0) corners = corners.reverse();
    const ground = corners.map(({ y }) => y);
    const ring = corners.map(({ x, z }) => [x, z]);
    const rectangle = boundingRectangle(ring);
    const area = signedArea(ring), metres = height || (area > 1000 ? 14 : area > 250 ? 10 : 7);
    const base = wallBase(points, toWorld);
    const middle = ground.reduce((sum, y) => sum + y, 0) / ground.length;
    const rise = roof && roof !== 'stand' ? Math.min(7, rectangle.short * 0.7, metres * 0.5) * exaggeration : 0;
    const top = Math.max(middle + metres * exaggeration, Math.max(...ground) + 3);
    const wall = new THREE.Color(wallColor || WALL), cover = new THREE.Color(roofColor || (wallColor && !roof ? '#8d8a86' : ROOF));
    const plinth = wall.clone().multiplyScalar(0.78);

    if (roof === 'stand') {
      const tops = standTops(ring, ground, facing, metres, exaggeration);
      ring.forEach(([x, z], i) => {
        const j = (i + 1) % ring.length;
        triangle(walls, plinth, [x, base, z], [x, tops[i], z], [ring[j][0], tops[j], ring[j][1]], [x, base, z], [ring[j][0], tops[j], ring[j][1]], [ring[j][0], base, ring[j][1]]);
        walls.uv.push(...Array(6).fill([0.02, 0.5]).flat());
      });
      const contour = ring.map(([x, z]) => new THREE.Vector2(x, z));
      for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, [])) {
        triangle(roofs, cover, ...[a, c, b].map(index => [ring[index][0], tops[index], ring[index][1]]));
      }
      continue;
    }

    // Windows count down from the eaves over the building's own floors. Below them, where it stands on a slope, is a
    // plain plinth. Sheds have none.
    const floor = Math.max(base, top - metres * exaggeration);
    const uv = (distance, y) => (metres < 8 ? [0.02, 0.5] : [distance, (y - top) / (FLOOR_M * exaggeration)]);
    ring.forEach(([x, z], i) => {
      const [nextX, nextZ] = ring[(i + 1) % ring.length];
      const bays = Math.max(1, Math.round(Math.hypot(nextX - x, nextZ - z) / BAY_M));
      if (floor - base > 0.5) {
        triangle(walls, plinth, [x, base, z], [x, floor, z], [nextX, floor, nextZ], [x, base, z], [nextX, floor, nextZ], [nextX, base, nextZ]);
        walls.uv.push(...Array(6).fill([0.02, 0.5]).flat());
      }
      triangle(walls, wall, [x, floor, z], [x, top, z], [nextX, top, nextZ], [x, floor, z], [nextX, top, nextZ], [nextX, floor, nextZ]);
      walls.uv.push(...uv(0, floor), ...uv(0, top), ...uv(bays, top), ...uv(0, floor), ...uv(bays, top), ...uv(bays, floor));
    });

    const flat = (outline, y) => {
      const contour = outline.map(([x, z]) => new THREE.Vector2(x, z));
      for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, [])) {
        triangle(roofs, cover, ...[a, c, b].map(index => [outline[index][0], y, outline[index][1]]));
      }
    };
    const boxy = area > 0.8 * rectangle.area;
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
  const add = (source, material) => {
    const geometry = new THREE.BufferGeometry();
    for (const [name, size] of [['position', 3], ['color', 3], ['uv', 2]]) {
      if (source[name]) geometry.setAttribute(name, new THREE.Float32BufferAttribute(source[name], size));
    }
    geometry.computeVertexNormals();
    group.add(new THREE.Mesh(geometry, material));
  };
  const plain = options => new THREE.MeshLambertMaterial({ vertexColors: true, emissive: '#2a2a2a', side: THREE.DoubleSide, ...options });
  if (walls.position.length) {
    add(walls, materials ? materials.walls(texture) : plain({ map: texture }));
    add(roofs, materials ? materials.roofs() : plain({}));
  }
  return {
    group,
    dispose() {
      texture.dispose();
      for (const { geometry, material } of group.children) { geometry.dispose(); material.dispose(); }
    },
  };
}
