/**
 * TactiSwarm 2.5D Tactical Diorama Renderer (Three.js r170 ESM)
 *
 * Self-contained, 100% pooled WebGL diorama view matching the exact 1:1 North-Up
 * coordinate system, snapshot schema, and visual language of the 2D arena.
 *
 * Coordinate convention:
 *   Sim (x, y) in [0, 64] x [0, 64]  <->  Three.js (x, height, y)
 *   +X = East, +Z = South, -Z = North, +Y = Up.
 *   Operator weapon meshes point along +X, so rotation.y = -aim maps +X to
 *   (cos(aim), 0, sin(aim)) matching sim aim=0 (+X) and aim=+pi/2 (+Y / +Z).
 */
import * as THREE from './vendor/three.module.min.js';

// ================= TILE & RULE CONSTANTS =================
const MAP_DEFAULT_W = 64;
const MAP_DEFAULT_H = 64;
const POLICY_HZ = 20;

const TILE_EMPTY = 0;
const TILE_WALL = 1;
const TILE_THIN_COVER = 2;
const TILE_SITE_A = 3;
const TILE_SITE_B = 4;
const TILE_SPAWN_BLUE = 5;
const TILE_SPAWN_RED = 6;
const TILE_LOW_COVER = 7;
const TILE_DOOR = 8;

const RULE_PAPER_WALLS = 1 << 0;

const ROLE_GLYPH = ['B', 'S', 'R'];
const WEAPON_SHORT = ['SG', 'AR', 'DMR'];
const WEAPON_BARREL_M = [0.76, 0.96, 1.24];
const TIGHT_SPREAD_RAD = (3.0 * Math.PI) / 180.0;

// Camera geometry: North-Up 2.5D orthographic @ 48 deg pitch, 0 deg yaw
const PITCH_RAD = (48 * Math.PI) / 180;
const SIN_PITCH = Math.sin(PITCH_RAD);
const COS_PITCH = Math.cos(PITCH_RAD);
const CAM_DIST = 68;
const BASE_HALF_EXTENT = 30.2;

// Pool sizes (strictly pre-allocated, zero per-frame allocations)
const MAX_OPERATORS = 16;
const MAX_DOWNED = 16;
const MAX_TRACERS = 48;
const MAX_MUZZLE_LIGHTS = 4;
const MAX_SMOKES = 12;
const MAX_FLASH_CANISTERS = 8;
const MAX_FLASH_DOMES = 4;
const MAX_HEAL_TETHERS = 6;
const MAX_DROPS = 24;
const MAX_VISION_CONES = 16;
const MAX_VISION_RAYS = 48;
const MAX_GHOSTS = 16;
const MAX_SPLINTERS = 64;
const MAX_SPARKS = 48;
const MAX_PULSE_RINGS = 12;
const MAX_FRAME_RINGS = 20;
const MAX_SOUND_RINGS = 6;
const MAX_RADIO_BUBBLES = 6;

const RADIO_CAT_COLOR = {
  combat: '#fb7185',
  utility: '#f59e0b',
  medical: '#34d399',
  move: '#38bdf8',
  emergent: '#a78bfa',
};

function traceRoundedRect(g, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  g.beginPath();
  g.moveTo(x + rad, y);
  g.arcTo(x + w, y, x + w, y + h, rad);
  g.arcTo(x + w, y + h, x, y + h, rad);
  g.arcTo(x, y + h, x, y, rad);
  g.arcTo(x, y, x + w, y, rad);
  g.closePath();
}

// ================= MODULE-SCOPE SCRATCH OBJECTS =================
// Never allocate THREE.* objects inside render() or onEvent().
const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _xAxis = new THREE.Vector3(1, 0, 0);
const _yAxis = new THREE.Vector3(0, 1, 0);
const _q0 = new THREE.Quaternion();
const _m0 = new THREE.Matrix4();
const _dummy = new THREE.Object3D();
const _c0 = new THREE.Color();
const _raycaster = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _aimPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.85);
const _hitPt = new THREE.Vector3();
// Arena clipping planes keep sound/pulse rings strictly inside [0, curMapW] x [0, curMapH]
const arenaClipPlanes = [
  new THREE.Plane(new THREE.Vector3(1, 0, 0), 0),
  new THREE.Plane(new THREE.Vector3(-1, 0, 0), MAP_DEFAULT_W),
  new THREE.Plane(new THREE.Vector3(0, 0, 1), 0),
  new THREE.Plane(new THREE.Vector3(0, 0, -1), MAP_DEFAULT_H),
];

// ================= MATH HELPERS =================
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapPi(a) {
  let r = ((a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function isPointVisibleToSquad(px, py, observers, obsCount, baseFovDeg, visRange) {
  for (let i = 0; i < obsCount; i++) {
    const ag = observers[i];
    if (!ag || !ag.alive) continue;
    const dx = px - ag.x;
    const dy = py - ag.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.85) return true;
    if (dist > visRange + 0.6) continue;
    const fov = baseFovDeg + (ag.role === 2 ? 20 : 0);
    const half = (fov * Math.PI) / 360;
    const rel = wrapPi(Math.atan2(dy, dx) - ag.aim);
    if (Math.abs(rel) > half + 0.05) continue;
    const rays = ag.rays;
    if (!rays || rays.length === 0) return true;
    const frac = ((rel + half) / Math.max(1e-5, 2 * half)) * (rays.length - 1);
    const i0 = clamp(Math.floor(frac), 0, rays.length - 1);
    const i1 = clamp(i0 + 1, 0, rays.length - 1);
    const al = clamp(frac - i0, 0, 1);
    const d0 = Math.hypot(rays[i0][0] - ag.x, rays[i0][1] - ag.y);
    const d1 = Math.hypot(rays[i1][0] - ag.x, rays[i1][1] - ag.y);
    const rDist = d0 * (1 - al) + d1 * al;
    if (dist <= rDist + 0.95) return true;
  }
  return false;
}

function soundVisualRadius(rawR) {
  const r = Math.max(0, Number(rawR) || 0);
  return clamp(1.6 + Math.log2(1 + r) * 1.15, 1.6, 5.6);
}

function createUnitCircleLineGeometry(segments = 48) {
  const positions = new Float32Array(segments * 3);
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    positions[i * 3] = Math.cos(a);
    positions[i * 3 + 1] = 0;
    positions[i * 3 + 2] = Math.sin(a);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geom;
}

function createCornerBracketGeometry(halfSize = 0.62, arm = 0.24) {
  const r = halfSize;
  const positions = new Float32Array([
    // Top-left (-r, -r)
    -r, 0, -r + arm,  -r, 0, -r,
    -r, 0, -r,        -r + arm, 0, -r,
    // Top-right (+r, -r)
    r - arm, 0, -r,    r, 0, -r,
    r, 0, -r,          r, 0, -r + arm,
    // Bottom-left (-r, +r)
    -r, 0, r - arm,   -r, 0, r,
    -r, 0, r,         -r + arm, 0, r,
    // Bottom-right (+r, +r)
    r - arm, 0, r,     r, 0, r,
    r, 0, r,           r, 0, r - arm,
  ]);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geom;
}

// ================= PROCEDURAL TEXTURE GENERATORS =================
function createWallSideTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#24354e';
  g.fillRect(0, 0, 128, 128);
  // Subtle precast concrete panel variation & seams
  for (let i = 0; i < 160; i++) {
    const x = ((i * 73) % 128);
    const y = ((i * 41) % 128);
    g.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.03)' : 'rgba(4,8,16,0.07)';
    g.fillRect(x, y, 6 + (i % 8), 3 + (i % 5));
  }
  // Horizontal form-tie concrete seam lines
  g.fillStyle = 'rgba(6, 10, 18, 0.36)';
  g.fillRect(0, 42, 128, 2);
  g.fillRect(0, 86, 128, 2);
  // Crisp top bevel highlight
  g.fillStyle = 'rgba(186, 230, 253, 0.32)';
  g.fillRect(0, 0, 128, 5);
  // Bottom ambient occlusion darkening
  const ao = g.createLinearGradient(0, 96, 0, 128);
  ao.addColorStop(0, 'rgba(4, 7, 13, 0)');
  ao.addColorStop(1, 'rgba(4, 7, 13, 0.45)');
  g.fillStyle = ao;
  g.fillRect(0, 96, 128, 32);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

function createThinCoverTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d');
  // Slatted amber timber / industrial drywall base
  g.fillStyle = '#523315';
  g.fillRect(0, 0, 128, 128);
  // Horizontal timber slat bands
  for (let y = 0; y < 128; y += 16) {
    g.fillStyle = (y / 16) % 2 === 0 ? '#5d3a19' : '#4a2e12';
    g.fillRect(0, y, 128, 14);
    g.fillStyle = 'rgba(18, 10, 4, 0.6)';
    g.fillRect(0, y + 14, 128, 2);
  }
  // Crisp diagonal amber warning stripes (penetrable thin cover cue)
  g.save();
  g.strokeStyle = 'rgba(245, 158, 11, 0.85)';
  g.lineWidth = 10;
  g.beginPath();
  for (let k = -128; k < 256; k += 32) {
    g.moveTo(k, 128);
    g.lineTo(k + 128, 0);
  }
  g.stroke();
  g.restore();
  // Perimeter steel-amber frame trim
  g.strokeStyle = 'rgba(251, 191, 36, 0.65)';
  g.lineWidth = 4;
  g.strokeRect(2, 2, 124, 124);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createDoorTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d');
  // Warm oak door leaf
  g.fillStyle = '#92582c';
  g.fillRect(0, 0, 128, 128);
  // Vertical oak planks
  for (let x = 0; x < 128; x += 24) {
    g.fillStyle = (x / 24) % 2 === 0 ? '#9c6032' : '#854f25';
    g.fillRect(x, 0, 22, 128);
    g.fillStyle = 'rgba(34, 17, 7, 0.62)';
    g.fillRect(x + 22, 0, 2, 128);
  }
  // Recessed cross-braces
  g.fillStyle = '#6f401d';
  g.fillRect(6, 18, 116, 12);
  g.fillRect(6, 98, 116, 12);
  // Brass kickplate & handle hardware accent
  g.fillStyle = '#eab308';
  g.fillRect(94, 58, 18, 10);
  g.fillStyle = '#fef08a';
  g.fillRect(96, 60, 14, 4);
  // Oak frame border
  g.strokeStyle = '#5c3315';
  g.lineWidth = 6;
  g.strokeRect(3, 3, 122, 122);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createWeaponTagTexture(label) {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 40;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 96, 40);
  g.fillStyle = 'rgba(8, 14, 24, 0.88)';
  g.fillRect(10, 6, 76, 28);
  g.strokeStyle = 'rgba(251, 191, 36, 0.85)';
  g.lineWidth = 2;
  g.strokeRect(11, 7, 74, 26);
  g.fillStyle = '#fde68a';
  g.font = '900 18px ui-monospace, Menlo, monospace';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(label, 48, 21);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createTaperedJerseyGeometry() {
  // 0.90m tall tapered concrete Jersey barrier with wider base (0.94m) and narrow top ridge (0.48m).
  // Runs along X (width 0.96m), cross-section tapered along Z.
  const h = 0.90;
  const xHalf = 0.48;
  const zBase = 0.46;
  const zMid = 0.30;
  const zTop = 0.22;
  const yMid = 0.32;

  const shape = new THREE.Shape();
  shape.moveTo(-zBase, 0);
  shape.lineTo(zBase, 0);
  shape.lineTo(zBase, 0.14);
  shape.lineTo(zMid, yMid);
  shape.lineTo(zTop, h);
  shape.lineTo(-zTop, h);
  shape.lineTo(-zMid, yMid);
  shape.lineTo(-zBase, 0.14);
  shape.closePath();

  const extrude = new THREE.ExtrudeGeometry(shape, {
    depth: xHalf * 2,
    bevelEnabled: false,
    steps: 1,
  });
  // ExtrudeGeometry extrudes along +Z; rotate +90deg around Y so cross-section is YZ and length is along X.
  extrude.translate(0, 0, -xHalf);
  extrude.rotateY(Math.PI / 2);

  // Add subtle vertex colors: #5f6b52 olive-khaki body with #829072 top ridge
  const pos = extrude.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const cBase = new THREE.Color(0x4a5540);
  const cMid = new THREE.Color(0x5f6b52);
  const cTop = new THREE.Color(0x829072);
  const tmp = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const py = pos.getY(i);
    if (py > 0.72) {
      tmp.copy(cTop);
    } else if (py > 0.22) {
      tmp.copy(cMid);
    } else {
      tmp.copy(cBase);
    }
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  extrude.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  extrude.computeVertexNormals();
  return extrude;
}

function createArcBufferGeometry(segments, innerR, outerR) {
  // Pre-allocated dynamic radial progress ring lying in XZ plane at y = 0.
  // Sweeps clockwise from North (-Z) as drawRange increases.
  const vertCount = segments * 6;
  const positions = new Float32Array(vertCount * 3);
  const step = (Math.PI * 2) / segments;
  let ptr = 0;
  for (let i = 0; i < segments; i++) {
    const a0 = -Math.PI * 0.5 + i * step;
    const a1 = a0 + step;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    const ix0 = c0 * innerR, iz0 = s0 * innerR;
    const ox0 = c0 * outerR, oz0 = s0 * outerR;
    const ix1 = c1 * innerR, iz1 = s1 * innerR;
    const ox1 = c1 * outerR, oz1 = s1 * outerR;
    // Tri 1
    positions[ptr++] = ix0; positions[ptr++] = 0; positions[ptr++] = iz0;
    positions[ptr++] = ox0; positions[ptr++] = 0; positions[ptr++] = oz0;
    positions[ptr++] = ox1; positions[ptr++] = 0; positions[ptr++] = oz1;
    // Tri 2
    positions[ptr++] = ix0; positions[ptr++] = 0; positions[ptr++] = iz0;
    positions[ptr++] = ox1; positions[ptr++] = 0; positions[ptr++] = oz1;
    positions[ptr++] = ix1; positions[ptr++] = 0; positions[ptr++] = iz1;
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setDrawRange(0, 0);
  return geom;
}

function createFloorCanvasTexture(mapPayload, floorCanvas) {
  const mapW = mapPayload.w || MAP_DEFAULT_W;
  const mapH = mapPayload.h || MAP_DEFAULT_H;
  const tiles = mapPayload.tiles || [];
  const size = 1024;
  floorCanvas.width = size;
  floorCanvas.height = size;
  const g = floorCanvas.getContext('2d');
  const tilePx = size / mapW;

  // 1. Slate-blue tactical concrete floor base (#101929)
  g.fillStyle = '#101929';
  g.fillRect(0, 0, size, size);

  // Subtle deterministic architectural concrete grain & tile slabs
  let seed = ((mapPayload.map_version || 1) * 2654435761) >>> 0;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < 650; i++) {
    const rx = rand() * size;
    const ry = rand() * size;
    const rw = 4 + rand() * 22;
    const rh = 4 + rand() * 22;
    g.fillStyle = rand() > 0.5 ? 'rgba(255, 255, 255, 0.018)' : 'rgba(2, 5, 11, 0.08)';
    g.fillRect(rx, ry, rw, rh);
  }

  // 2. Crisp 1m & 8m tactical grid
  g.lineWidth = 1;
  g.strokeStyle = 'rgba(56, 189, 248, 0.055)';
  g.beginPath();
  for (let i = 1; i < mapW; i++) {
    const p = Math.round(i * tilePx) + 0.5;
    g.moveTo(p, 0); g.lineTo(p, size);
    g.moveTo(0, p); g.lineTo(size, p);
  }
  g.stroke();

  g.strokeStyle = 'rgba(56, 189, 248, 0.14)';
  g.lineWidth = 1.4;
  g.beginPath();
  for (let i = 8; i < mapW; i += 8) {
    const p = Math.round(i * tilePx) + 0.5;
    g.moveTo(p, 0); g.lineTo(p, size);
    g.moveTo(0, p); g.lineTo(size, p);
  }
  g.stroke();

  // Sector coordinate margins (A-H, 1-8)
  g.fillStyle = 'rgba(148, 168, 196, 0.34)';
  g.font = '700 13px ui-monospace, Menlo, monospace';
  g.textAlign = 'left';
  g.textBaseline = 'top';
  for (let s = 0; s < 8; s++) {
    g.fillText(String.fromCharCode(65 + s), (s * 8 + 3.6) * tilePx, 6);
    g.fillText(String(s + 1), 6, (s * 8 + 3.6) * tilePx);
  }

  // 3. Site A/B floor pads & Blue/Red spawn hatch zones
  let sumAx = 0, sumAy = 0, cntA = 0;
  let sumBx = 0, sumBy = 0, cntB = 0;
  for (let ty = 0; ty < mapH; ty++) {
    for (let tx = 0; tx < mapW; tx++) {
      const t = tiles[ty * mapW + tx] || 0;
      const px = tx * tilePx;
      const py = ty * tilePx;
      if (t === TILE_SPAWN_BLUE) {
        g.fillStyle = 'rgba(14, 165, 233, 0.15)';
        g.fillRect(px, py, tilePx + 0.5, tilePx + 0.5);
        g.strokeStyle = 'rgba(56, 189, 248, 0.24)';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(px, py + tilePx); g.lineTo(px + tilePx, py);
        g.stroke();
      } else if (t === TILE_SPAWN_RED) {
        g.fillStyle = 'rgba(244, 63, 94, 0.15)';
        g.fillRect(px, py, tilePx + 0.5, tilePx + 0.5);
        g.strokeStyle = 'rgba(251, 113, 133, 0.24)';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(px, py + tilePx); g.lineTo(px + tilePx, py);
        g.stroke();
      } else if (t === TILE_SITE_A || t === TILE_SITE_B) {
        g.fillStyle = 'rgba(245, 158, 11, 0.15)';
        g.fillRect(px, py, tilePx + 0.5, tilePx + 0.5);
        g.strokeStyle = 'rgba(251, 191, 36, 0.22)';
        g.lineWidth = 1;
        g.strokeRect(px + 0.5, py + 0.5, tilePx - 1, tilePx - 1);
        if (t === TILE_SITE_A) { sumAx += tx + 0.5; sumAy += ty + 0.5; cntA++; }
        else { sumBx += tx + 0.5; sumBy += ty + 0.5; cntB++; }
      }
    }
  }

  // Subtle radial site floor glow under A and B
  const sa = mapPayload.site_a || (cntA > 0 ? [sumAx / cntA, sumAy / cntA, 4.5] : [48, 16, 4.5]);
  const sb = mapPayload.site_b || (cntB > 0 ? [sumBx / cntB, sumBy / cntB, 4.5] : [48, 48, 4.5]);
  const drawSiteGlow = (site) => {
    const sx = site[0] * tilePx;
    const sy = site[1] * tilePx;
    const sr = Math.max(3.5, site[2] || 4.5) * tilePx * 1.3;
    const grad = g.createRadialGradient(sx, sy, sr * 0.1, sx, sy, sr);
    grad.addColorStop(0, 'rgba(245, 158, 11, 0.22)');
    grad.addColorStop(0.6, 'rgba(245, 158, 11, 0.08)');
    grad.addColorStop(1, 'rgba(245, 158, 11, 0)');
    g.fillStyle = grad;
    g.beginPath();
    g.arc(sx, sy, sr, 0, Math.PI * 2);
    g.fill();
  };
  drawSiteGlow(sa);
  drawSiteGlow(sb);

  // 3b. Baked architectural directional drop-shadows & 1-tile base AO halos (zero runtime cost)
  g.save();
  g.fillStyle = '#02050b';

  // Soft 1-tile outer perimeter AO halo for walls
  g.globalAlpha = 0.13;
  g.beginPath();
  for (let ty = 0; ty < mapH; ty++) {
    for (let tx = 0; tx < mapW; tx++) {
      if ((tiles[ty * mapW + tx] || 0) === TILE_WALL) {
        g.rect((tx - 0.35) * tilePx, (ty - 0.35) * tilePx, tilePx * 1.7, tilePx * 1.7);
      }
    }
  }
  g.fill();

  // Tighter base perimeter AO for walls, cover & doors
  g.globalAlpha = 0.18;
  g.beginPath();
  for (let ty = 0; ty < mapH; ty++) {
    for (let tx = 0; tx < mapW; tx++) {
      const t = tiles[ty * mapW + tx] || 0;
      if (t === TILE_WALL || t === TILE_THIN_COVER || t === TILE_LOW_COVER || t === TILE_DOOR) {
        const pad = t === TILE_WALL ? 0.16 : 0.12;
        g.rect((tx - pad) * tilePx, (ty - pad) * tilePx, tilePx * (1 + pad * 2), tilePx * (1 + pad * 2));
      }
    }
  }
  g.fill();

  // Directional drop-shadow for walls (+0.45, +0.45 tile @ alpha 0.48)
  g.globalAlpha = 0.48;
  g.beginPath();
  for (let ty = 0; ty < mapH; ty++) {
    for (let tx = 0; tx < mapW; tx++) {
      if ((tiles[ty * mapW + tx] || 0) === TILE_WALL) {
        g.rect((tx + 0.45) * tilePx, (ty + 0.45) * tilePx, tilePx, tilePx);
      }
    }
  }
  g.fill();

  // Directional drop-shadow for thin cover, low cover & doors (+0.25, +0.25 tile @ alpha 0.28)
  g.globalAlpha = 0.28;
  g.beginPath();
  for (let ty = 0; ty < mapH; ty++) {
    for (let tx = 0; tx < mapW; tx++) {
      const t = tiles[ty * mapW + tx] || 0;
      if (t === TILE_THIN_COVER || t === TILE_LOW_COVER || t === TILE_DOOR) {
        g.rect((tx + 0.25) * tilePx, (ty + 0.25) * tilePx, tilePx, tilePx);
      }
    }
  }
  g.fill();
  g.restore();

  // 4. Non-overlapping spiral-placed stenciled floor callouts
  const isBlockedTile = (tx, ty) => {
    if (tx < 2 || ty < 2 || tx >= mapW - 2 || ty >= mapH - 2) return true;
    const t = tiles[ty * mapW + tx] || 0;
    return t === TILE_WALL || t === TILE_THIN_COVER || t === TILE_LOW_COVER || t === TILE_DOOR;
  };

  const placedBoxes = [];
  const calloutSpecs = [
    { label: 'A-SITE', x: clamp(sa[0], 9, mapW - 9), y: clamp(sa[1] + (sa[1] < 32 ? 5.8 : -5.8), 6, mapH - 6) },
    { label: 'B-WAREHOUSE', x: clamp(sb[0], 11, mapW - 11), y: clamp(sb[1] + (sb[1] > 32 ? -5.8 : 5.8), 6, mapH - 6) },
    { label: 'MID-COURT', x: 32, y: 32 },
    { label: 'A-LONG', x: clamp((10 + sa[0]) * 0.48, 14, mapW - 14), y: clamp(sa[1] * 0.72, 7, 22) },
    { label: 'B-TUNNEL', x: clamp((10 + sb[0]) * 0.48, 14, mapW - 14), y: clamp(sb[1] + (mapH - sb[1]) * 0.22, 42, mapH - 7) },
    { label: 'CONNECTOR', x: clamp((32 + (sa[0] + sb[0]) * 0.5) * 0.52, 22, mapW - 12), y: 32 },
  ];

  const stampFontPx = Math.round(tilePx * 1.15);
  g.save();
  g.font = `800 ${stampFontPx}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';

  for (let i = 0; i < calloutSpecs.length; i++) {
    const co = calloutSpecs[i];
    const twPx = g.measureText(co.label).width;
    const halfW = (twPx / tilePx) * 0.5 + 0.9;
    const halfH = 1.15;

    let bestX = co.x;
    let bestY = co.y;
    let found = false;

    // Archimedean spiral search for clear open floor box without overlapping walls or other callouts
    const maxSteps = 90;
    for (let step = 0; step < maxSteps; step++) {
      const r = step === 0 ? 0 : 0.75 + step * 0.24;
      const ang = step * 0.85;
      const cx = clamp(co.x + Math.cos(ang) * r, halfW + 2, mapW - halfW - 2);
      const cy = clamp(co.y + Math.sin(ang) * r, halfH + 2, mapH - halfH - 2);

      // Overlap check against already-placed callouts
      let overlaps = false;
      for (let j = 0; j < placedBoxes.length; j++) {
        const b = placedBoxes[j];
        if (Math.abs(cx - b.x) < (halfW + b.hw + 0.6) && Math.abs(cy - b.y) < (halfH + b.hh + 0.6)) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;

      // Obstacle clearance check across footprint tiles
      let blocked = false;
      const x0 = Math.floor(cx - halfW);
      const x1 = Math.ceil(cx + halfW);
      const y0 = Math.floor(cy - halfH);
      const y1 = Math.ceil(cy + halfH);
      for (let ty = y0; ty <= y1 && !blocked; ty++) {
        for (let tx = x0; tx <= x1; tx++) {
          if (isBlockedTile(tx, ty)) {
            blocked = true;
            break;
          }
        }
      }
      if (!blocked) {
        bestX = cx;
        bestY = cy;
        found = true;
        break;
      }
    }

    // Fallback: avoid overlapping existing callouts even in ultra-dense maps
    if (!found) {
      for (let step = 0; step < 36; step++) {
        const r = step * 0.6;
        const ang = step * 1.1;
        const cx = clamp(co.x + Math.cos(ang) * r, halfW + 2, mapW - halfW - 2);
        const cy = clamp(co.y + Math.sin(ang) * r, halfH + 2, mapH - halfH - 2);
        let overlaps = false;
        for (let j = 0; j < placedBoxes.length; j++) {
          const b = placedBoxes[j];
          if (Math.abs(cx - b.x) < (halfW + b.hw + 0.5) && Math.abs(cy - b.y) < (halfH + b.hh + 0.5)) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) {
          bestX = cx;
          bestY = cy;
          break;
        }
      }
    }

    placedBoxes.push({ x: bestX, y: bestY, hw: halfW, hh: halfH });

    const px = bestX * tilePx;
    const py = bestY * tilePx;
    const padX = tilePx * 0.55;
    const padY = tilePx * 0.45;
    const bx0 = px - twPx * 0.5 - padX;
    const bx1 = px + twPx * 0.5 + padX;
    const by0 = py - stampFontPx * 0.5 - padY;
    const by1 = py + stampFontPx * 0.5 + padY;
    const br = Math.max(4, tilePx * 0.45);

    g.strokeStyle = 'rgba(148, 163, 184, 0.22)';
    g.lineWidth = 1.6;
    g.beginPath();
    g.moveTo(bx0, by0 + br); g.lineTo(bx0, by0); g.lineTo(bx0 + br, by0);
    g.moveTo(bx1 - br, by0); g.lineTo(bx1, by0); g.lineTo(bx1, by0 + br);
    g.moveTo(bx0, by1 - br); g.lineTo(bx0, by1); g.lineTo(bx0 + br, by1);
    g.moveTo(bx1 - br, by1); g.lineTo(bx1, by1); g.lineTo(bx1, by1 - br);
    g.stroke();

    g.fillStyle = 'rgba(148, 163, 184, 0.28)';
    g.fillText(co.label, px, py);
  }
  g.restore();

  const tex = new THREE.CanvasTexture(floorCanvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

// ================= MAIN FACTORY =================
export function createDiorama3D(canvas, opts = {}) {
  const testMode = Boolean(opts && opts.testMode);

  // 1. WebGLRenderer & SwiftShader detection
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: testMode,
  });

  const gl = renderer.getContext();
  let rendererStr = '';
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) rendererStr = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
  } catch (_) {}
  if (!rendererStr) {
    try { rendererStr = String(gl.getParameter(gl.RENDERER) || ''); } catch (_) {}
  }
  const isSwiftShader = /swiftshader|llvmpipe|software/i.test(rendererStr);

  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  renderer.localClippingEnabled = true;
  renderer.setClearColor(0x060a10, 1);

  if (!isSwiftShader) {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
  } else {
    renderer.shadowMap.enabled = false;
  }

  // 2. Scene & North-Up 2.5D Orthographic Camera
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x060a10);

  let viewWidth = Math.max(1, canvas.clientWidth || canvas.width || 640);
  let viewHeight = Math.max(1, canvas.clientHeight || canvas.height || 640);

  const camera = new THREE.OrthographicCamera(-34.5, 34.5, 34.5, -34.5, 1, 220);
  let camTargetX = 32;
  let camTargetZ = 32;
  let goalTargetX = 32;
  let goalTargetZ = 32;
  let camZoom = 1.0;
  let goalZoom = 1.0;
  let followAgentId = null;

  function updateCameraTransform(shakeX, shakeY) {
    const aspect = viewWidth / Math.max(1, viewHeight);
    let halfW, halfH;
    if (aspect >= 1) {
      halfH = BASE_HALF_EXTENT / camZoom;
      halfW = halfH * aspect;
    } else {
      halfW = BASE_HALF_EXTENT / camZoom;
      halfH = halfW / aspect;
    }
    camera.left = -halfW;
    camera.right = halfW;
    camera.top = halfH;
    camera.bottom = -halfH;
    camera.updateProjectionMatrix();

    const tx = camTargetX + (shakeX || 0);
    const tz = camTargetZ + (shakeY || 0);
    camera.position.set(tx, CAM_DIST * SIN_PITCH, tz + CAM_DIST * COS_PITCH);
    camera.up.set(0, 1, 0);
    camera.lookAt(tx, 0, tz);
    camera.updateMatrixWorld();
  }

  // 3. Tactical 3-Point Lighting Rig
  const hemiLight = new THREE.HemisphereLight(0x8bb8e8, 0x162033, isSwiftShader ? 1.18 : 0.85);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xfff4e0, isSwiftShader ? 1.55 : 1.85);
  keyLight.position.set(58, 52, 54);
  keyLight.target.position.set(32, 0, 32);
  scene.add(keyLight);
  scene.add(keyLight.target);
  if (!isSwiftShader) {
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.left = -46;
    keyLight.shadow.camera.right = 46;
    keyLight.shadow.camera.top = 46;
    keyLight.shadow.camera.bottom = -46;
    keyLight.shadow.camera.near = 5;
    keyLight.shadow.camera.far = 130;
    keyLight.shadow.bias = -0.0008;
    keyLight.shadow.normalBias = 0.04;
  }

  const rimLight = new THREE.DirectionalLight(0x38bdf8, isSwiftShader ? 0.68 : 0.56);
  rimLight.position.set(-2, 24, 4);
  rimLight.target.position.set(32, 0, 32);
  scene.add(rimLight);
  scene.add(rimLight.target);

  const warmFillLight = new THREE.DirectionalLight(0xfb7185, 0.22);
  warmFillLight.position.set(62, 16, 14);
  warmFillLight.target.position.set(32, 0, 32);
  scene.add(warmFillLight);
  scene.add(warmFillLight.target);

  // Track disposable shared resources for clean dispose()
  const disposableGeoms = [];
  const disposableMats = [];
  const disposableTexs = [];
  function trackGeom(g) { disposableGeoms.push(g); return g; }
  function trackMat(m) { disposableMats.push(m); return m; }
  function trackTex(t) { disposableTexs.push(t); return t; }

  // 4. Shared Architectural Textures, Geometries & Materials
  const wallTex = trackTex(createWallSideTexture());
  const thinCoverTex = trackTex(createThinCoverTexture());
  const doorTex = trackTex(createDoorTexture());
  const dropTagTex = [
    trackTex(createWeaponTagTexture('SG')),
    trackTex(createWeaponTagTexture('AR')),
    trackTex(createWeaponTagTexture('DMR')),
  ];

  const wallGeom = trackGeom(new THREE.BoxGeometry(1.0, 1.85, 1.0));
  const wallCapGeom = trackGeom(new THREE.BoxGeometry(0.94, 0.12, 0.94));
  const thinCoverGeom = trackGeom(new THREE.BoxGeometry(0.96, 1.45, 0.96));
  const lowCoverGeom = trackGeom(createTaperedJerseyGeometry());
  const doorLeafGeom = trackGeom(new THREE.BoxGeometry(0.96, 1.70, 0.22));
  const doorFrameGeom = trackGeom(new THREE.BoxGeometry(1.0, 1.74, 0.12));

  const wallMat = trackMat(new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: wallTex,
    roughness: 0.84,
    metalness: 0.12,
  }));
  const wallCapMat = trackMat(new THREE.MeshStandardMaterial({
    color: 0x3d587d,
    roughness: 0.68,
    metalness: 0.22,
  }));
  const thinCoverMat = trackMat(new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: thinCoverTex,
    roughness: 0.78,
    metalness: 0.08,
    emissive: new THREE.Color(0xf59e0b),
    emissiveIntensity: 0.04,
  }));
  const lowCoverMat = trackMat(new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.05,
  }));
  const doorMat = trackMat(new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: doorTex,
    roughness: 0.72,
    metalness: 0.10,
  }));
  const doorBrassMat = trackMat(new THREE.MeshStandardMaterial({
    color: 0xd4a017,
    roughness: 0.35,
    metalness: 0.75,
  }));

  // Static Map Container
  const mapGroup = new THREE.Group();
  scene.add(mapGroup);

  const floorCanvas = document.createElement('canvas');
  let floorMesh = null;
  let floorMat = null;
  let floorTex = null;
  let plinthMesh = null;
  let bezelLine = null;
  let wallInst = null;
  let wallCapInst = null;
  let thinCoverInst = null;
  let lowCoverInst = null;
  let doorInst = null;
  let doorFrameInst = null;

  let curMapW = MAP_DEFAULT_W;
  let curMapH = MAP_DEFAULT_H;
  let prevTiles = null;
  let doorRecords = []; // [{ tileIdx, tx, ty, instIdx, intact, doorMat4, frameMat4 }]

  // 5. Dynamic Site Markers (Site A & Site B)
  function createSiteVisual(label) {
    const group = new THREE.Group();
    const glowMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const glowDisc = new THREE.Mesh(trackGeom(new THREE.CircleGeometry(1, 32)), glowMat);
    glowDisc.rotation.x = -Math.PI / 2;
    glowDisc.position.y = 0.03;
    group.add(glowDisc);

    const perimMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const perimRing = new THREE.Mesh(trackGeom(new THREE.RingGeometry(0.95, 1.0, 36)), perimMat);
    perimRing.rotation.x = -Math.PI / 2;
    perimRing.position.y = 0.04;
    group.add(perimRing);

    const waveMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xef4444,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }));
    const waveRing = new THREE.Mesh(trackGeom(new THREE.RingGeometry(0.92, 1.0, 32)), waveMat);
    waveRing.rotation.x = -Math.PI / 2;
    waveRing.position.y = 0.05;
    waveRing.visible = false;
    group.add(waveRing);

    const armGeom = trackGeom(createArcBufferGeometry(36, 0.78, 0.88));
    const armMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const armArc = new THREE.Mesh(armGeom, armMat);
    armArc.position.y = 0.06;
    group.add(armArc);

    const defuseGeom = trackGeom(createArcBufferGeometry(36, 0.68, 0.77));
    const defuseMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x34d399,
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const defuseArc = new THREE.Mesh(defuseGeom, defuseMat);
    defuseArc.position.y = 0.065;
    group.add(defuseArc);

    // Site beacon label canvas (updated only when armed/fuse text changes)
    const labelCanvas = document.createElement('canvas');
    labelCanvas.width = 128;
    labelCanvas.height = 64;
    const labelCtx = labelCanvas.getContext('2d');
    const labelTex = trackTex(new THREE.CanvasTexture(labelCanvas));
    labelTex.colorSpace = THREE.SRGBColorSpace;
    const spriteMat = trackMat(new THREE.SpriteMaterial({
      map: labelTex,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    }));
    const sprite = new THREE.Sprite(spriteMat);
    sprite.position.set(0, 0.65, 0);
    sprite.scale.set(3.2, 1.6, 1);
    sprite.renderOrder = 10;
    group.add(sprite);

    group.visible = false;
    scene.add(group);
    return {
      label,
      group,
      glowMat,
      glowDisc,
      perimMat,
      perimRing,
      waveMat,
      waveRing,
      armGeom,
      armArc,
      defuseGeom,
      defuseArc,
      labelCanvas,
      labelCtx,
      labelTex,
      sprite,
      lastKey: '',
    };
  }

  const siteVisualA = createSiteVisual('A');
  const siteVisualB = createSiteVisual('B');

  function updateSiteVisual(sv, siteArr, prog, isArmed, defuseProg, fuseRem, now) {
    if (!siteArr || siteArr.length < 3) {
      sv.group.visible = false;
      return;
    }
    sv.group.visible = true;
    const r = Math.max(2.5, siteArr[2]);
    sv.group.position.set(siteArr[0], 0, siteArr[1]);
    sv.glowDisc.scale.set(r * 1.1, r * 1.1, 1);
    sv.perimRing.scale.set(r, r, 1);
    sv.armArc.scale.set(r, 1, r);
    sv.defuseArc.scale.set(r, 1, r);

    const urgent = isArmed && Math.sin(now * 0.014) > 0;
    if (isArmed) {
      sv.glowMat.color.setHex(0xef4444);
      sv.glowMat.opacity = urgent ? 0.30 : 0.18;
      sv.perimMat.color.setHex(urgent ? 0xef4444 : 0xf97316);
      sv.perimMat.opacity = 0.88;
      const wave = (now * 0.0014) % 1;
      const wr = r * (0.5 + wave * 0.9);
      sv.waveRing.visible = true;
      sv.waveRing.scale.set(wr, wr, 1);
      sv.waveMat.opacity = (1 - wave) * 0.72;
    } else {
      sv.glowMat.color.setHex(0xf59e0b);
      sv.glowMat.opacity = 0.14;
      sv.perimMat.color.setHex(0xf59e0b);
      sv.perimMat.opacity = 0.56;
      sv.waveRing.visible = false;
    }

    const armSegs = !isArmed && prog > 0.01 ? Math.round(clamp(prog, 0, 1) * 36) : 0;
    sv.armGeom.setDrawRange(0, armSegs * 6);
    const defSegs = isArmed && defuseProg > 0.01 ? Math.round(clamp(defuseProg, 0, 1) * 36) : 0;
    sv.defuseGeom.setDrawRange(0, defSegs * 6);

    const fuseTenths = isArmed ? Math.max(0, Math.round((fuseRem || 0) * 10 / POLICY_HZ)) : -1;
    const key = `${isArmed ? 1 : 0}_${fuseTenths}`;
    if (key !== sv.lastKey) {
      sv.lastKey = key;
      const g = sv.labelCtx;
      g.clearRect(0, 0, 128, 64);
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      if (isArmed) {
        g.font = '900 28px ui-monospace, Menlo, monospace';
        g.fillStyle = '#ef4444';
        g.fillText(`SITE ${sv.label}`, 64, 22);
        g.font = '900 20px ui-monospace, Menlo, monospace';
        g.fillStyle = '#fef2f2';
        g.fillText(`${(fuseTenths / 10).toFixed(1)}s`, 64, 48);
      } else {
        g.font = '900 34px ui-monospace, Menlo, monospace';
        g.fillStyle = 'rgba(245, 158, 11, 0.78)';
        g.fillText(sv.label, 64, 34);
      }
      sv.labelTex.needsUpdate = true;
    }
  }

  // 6. Pooled Operator Rigs (16 Alive + 16 Downed)
  const opLegGeom = trackGeom(new THREE.BoxGeometry(0.18, 0.44, 0.18));
  const opTorsoGeom = trackGeom(new THREE.BoxGeometry(0.56, 0.58, 0.44));
  const opVestGeom = trackGeom(new THREE.BoxGeometry(0.60, 0.44, 0.48));
  const opShoulderGeom = trackGeom(new THREE.BoxGeometry(0.18, 0.22, 0.22));
  const opHeadGeom = trackGeom(new THREE.SphereGeometry(0.22, 12, 10));
  const opHelmetGeom = trackGeom(new THREE.SphereGeometry(0.255, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.58));

  // Shared 3D Curved Polycarbonate Ballistic Shield geometries (+X forward at theta = PI/2)
  const shieldArcHalf = 0.92;
  const shieldPlateGeom = trackGeom(new THREE.CylinderGeometry(0.62, 0.62, 1.08, 12, 1, true, Math.PI * 0.5 - shieldArcHalf, shieldArcHalf * 2));
  const shieldRimGeom = trackGeom(new THREE.CylinderGeometry(0.635, 0.635, 0.08, 12, 1, true, Math.PI * 0.5 - 0.94, 1.88));
  const shieldStrutGeom = trackGeom(new THREE.BoxGeometry(0.06, 1.08, 0.06));
  const shieldVisorGeom = trackGeom(new THREE.CylinderGeometry(0.632, 0.632, 0.16, 8, 1, true, Math.PI * 0.5 - 0.42, 0.84));

  // Shared weapon sub-geometries (all oriented along +X)
  const sgBodyGeom = trackGeom(new THREE.BoxGeometry(0.62, 0.13, 0.13));
  const sgPumpGeom = trackGeom(new THREE.BoxGeometry(0.24, 0.15, 0.15));
  const sgTipGeom = trackGeom(new THREE.BoxGeometry(0.14, 0.10, 0.10));

  const arBodyGeom = trackGeom(new THREE.BoxGeometry(0.84, 0.11, 0.10));
  const arRecGeom = trackGeom(new THREE.BoxGeometry(0.32, 0.14, 0.12));
  const arTipGeom = trackGeom(new THREE.BoxGeometry(0.14, 0.08, 0.08));

  const dmrBodyGeom = trackGeom(new THREE.BoxGeometry(1.12, 0.09, 0.08));
  const dmrScopeGeom = trackGeom(new THREE.BoxGeometry(0.28, 0.09, 0.08));
  const dmrSuppGeom = trackGeom(new THREE.BoxGeometry(0.22, 0.095, 0.095));

  const matLegs = trackMat(new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.85, metalness: 0.1 }));
  const matBlueTorso = trackMat(new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.52, metalness: 0.18 }));
  const matBlueVest = trackMat(new THREE.MeshStandardMaterial({ color: 0x0369a1, roughness: 0.65, metalness: 0.14 }));
  const matRedTorso = trackMat(new THREE.MeshStandardMaterial({ color: 0xe11d48, roughness: 0.52, metalness: 0.18 }));
  const matRedVest = trackMat(new THREE.MeshStandardMaterial({ color: 0xbe123c, roughness: 0.65, metalness: 0.14 }));
  const matHead = trackMat(new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.72, metalness: 0.12 }));
  const matHelmet = trackMat(new THREE.MeshStandardMaterial({
    color: 0xe2e8f0,
    roughness: 0.22,
    metalness: 0.86,
    emissive: new THREE.Color(0x334155),
    emissiveIntensity: 0.18,
  }));
  const matGunLight = trackMat(new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.35, metalness: 0.65 }));
  const matGunDark = trackMat(new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.5, metalness: 0.5 }));
  const matPumpAmber = trackMat(new THREE.MeshStandardMaterial({ color: 0xb45309, roughness: 0.6, metalness: 0.15 }));
  const matScopeCyan = trackMat(new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: new THREE.Color(0x38bdf8),
    emissiveIntensity: 0.55,
    roughness: 0.2,
    metalness: 0.8,
  }));
  const matShieldGlass = trackMat(new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: new THREE.Color(0x0ea5e9),
    emissiveIntensity: 0.28,
    roughness: 0.15,
    metalness: 0.25,
    transparent: true,
    opacity: 0.46,
    side: THREE.DoubleSide,
    depthWrite: false,
  }));
  const matShieldFrame = trackMat(new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    roughness: 0.32,
    metalness: 0.85,
    side: THREE.DoubleSide,
  }));
  const matShieldVisor = trackMat(new THREE.MeshBasicMaterial({
    color: 0xe0f2fe,
    transparent: true,
    opacity: 0.78,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }));

  const floorRingGeom = trackGeom(new THREE.RingGeometry(0.58, 0.72, 24));
  const floorOuterRingGeom = trackGeom(new THREE.RingGeometry(0.76, 0.90, 24));
  const floorShadowGeom = trackGeom(new THREE.CircleGeometry(0.56, 16));
  const floorShadowMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0x020409,
    transparent: true,
    opacity: 0.52,
    depthWrite: false,
  }));

  const operatorPool = [];
  for (let i = 0; i < MAX_OPERATORS; i++) {
    const root = new THREE.Group();
    root.visible = false;

    // Ground contact shadow (always at y=0.025, stays on ground even while vaulting!)
    const shadowDisc = new THREE.Mesh(floorShadowGeom, floorShadowMat);
    shadowDisc.rotation.x = -Math.PI / 2;
    shadowDisc.position.y = 0.025;
    root.add(shadowDisc);

    // Team/Human base ring
    const baseRingMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const baseRing = new THREE.Mesh(floorRingGeom, baseRingMat);
    baseRing.rotation.x = -Math.PI / 2;
    baseRing.position.y = 0.045;
    root.add(baseRing);

    // Status floor ring (suppression / blind / cover)
    const statusRingMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }));
    const statusRing = new THREE.Mesh(floorOuterRingGeom, statusRingMat);
    statusRing.rotation.x = -Math.PI / 2;
    statusRing.position.y = 0.055;
    statusRing.visible = false;
    root.add(statusRing);

    // 360-degree Draining Amber Reload Ring
    const reloadGeom = trackGeom(createArcBufferGeometry(28, 0.72, 0.84));
    const reloadMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xfbbf24,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const reloadArc = new THREE.Mesh(reloadGeom, reloadMat);
    reloadArc.position.y = 0.065;
    root.add(reloadArc);

    // Animated body rig (rotates by -aim, compresses Y for crouch, lifts Y for vault)
    const bodyGroup = new THREE.Group();
    root.add(bodyGroup);

    const legL = new THREE.Mesh(opLegGeom, matLegs);
    legL.position.set(0, 0.22, -0.14);
    const legR = new THREE.Mesh(opLegGeom, matLegs);
    legR.position.set(0, 0.22, 0.14);
    bodyGroup.add(legL, legR);

    const torso = new THREE.Mesh(opTorsoGeom, matBlueTorso);
    torso.position.set(0, 0.72, 0);
    const vest = new THREE.Mesh(opVestGeom, matBlueVest);
    vest.position.set(0, 0.73, 0);
    const shL = new THREE.Mesh(opShoulderGeom, matBlueTorso);
    shL.position.set(0, 0.88, -0.32);
    const shR = new THREE.Mesh(opShoulderGeom, matBlueTorso);
    shR.position.set(0, 0.88, 0.32);
    const head = new THREE.Mesh(opHeadGeom, matHead);
    head.position.set(0.03, 1.18, 0);
    const helmet = new THREE.Mesh(opHelmetGeom, matHelmet);
    helmet.position.set(0.03, 1.21, 0);
    bodyGroup.add(torso, vest, shL, shR, head, helmet);

    if (!isSwiftShader) {
      torso.castShadow = true;
      head.castShadow = true;
      helmet.castShadow = true;
    }

    // 3 distinct 3D weapon sub-meshes (+X forward, mounted at barrel height ~0.85m)
    const wShotgun = new THREE.Group();
    const sgBody = new THREE.Mesh(sgBodyGeom, matGunLight);
    sgBody.position.set(0.45, 0.84, 0.18);
    const sgPump = new THREE.Mesh(sgPumpGeom, matPumpAmber);
    sgPump.position.set(0.58, 0.83, 0.18);
    const sgTip = new THREE.Mesh(sgTipGeom, matGunDark);
    sgTip.position.set(0.76, 0.84, 0.18);
    wShotgun.add(sgBody, sgPump, sgTip);

    const wCarbine = new THREE.Group();
    const arBody = new THREE.Mesh(arBodyGeom, matGunLight);
    arBody.position.set(0.55, 0.85, 0.18);
    const arRec = new THREE.Mesh(arRecGeom, matGunDark);
    arRec.position.set(0.42, 0.86, 0.18);
    const arTip = new THREE.Mesh(arTipGeom, matGunDark);
    arTip.position.set(0.98, 0.85, 0.18);
    wCarbine.add(arBody, arRec, arTip);

    const wDmr = new THREE.Group();
    const dmrBody = new THREE.Mesh(dmrBodyGeom, matGunLight);
    dmrBody.position.set(0.68, 0.86, 0.18);
    const dmrScope = new THREE.Mesh(dmrScopeGeom, matScopeCyan);
    dmrScope.position.set(0.48, 0.93, 0.18);
    const dmrSupp = new THREE.Mesh(dmrSuppGeom, matGunDark);
    dmrSupp.position.set(1.25, 0.86, 0.18);
    wDmr.add(dmrBody, dmrScope, dmrSupp);

    bodyGroup.add(wShotgun, wCarbine, wDmr);

    // Pooled 3D Curved Polycarbonate Ballistic Shield (visible = Boolean(ag.shield_up))
    const shieldGroup = new THREE.Group();
    shieldGroup.position.set(0, 0.74, 0);
    shieldGroup.visible = false;
    const shieldPlate = new THREE.Mesh(shieldPlateGeom, matShieldGlass);
    shieldPlate.renderOrder = 10;
    const shieldRimTop = new THREE.Mesh(shieldRimGeom, matShieldFrame);
    shieldRimTop.position.y = 0.52;
    const shieldRimBot = new THREE.Mesh(shieldRimGeom, matShieldFrame);
    shieldRimBot.position.y = -0.52;
    const shieldVisor = new THREE.Mesh(shieldVisorGeom, matShieldVisor);
    shieldVisor.position.y = 0.24;
    shieldVisor.renderOrder = 11;
    const edgeX = 0.62 * Math.cos(shieldArcHalf);
    const edgeZ = 0.62 * Math.sin(shieldArcHalf);
    const shieldStrutL = new THREE.Mesh(shieldStrutGeom, matShieldFrame);
    shieldStrutL.position.set(edgeX, 0, -edgeZ);
    const shieldStrutR = new THREE.Mesh(shieldStrutGeom, matShieldFrame);
    shieldStrutR.position.set(edgeX, 0, edgeZ);
    shieldGroup.add(shieldPlate, shieldRimTop, shieldRimBot, shieldVisor, shieldStrutL, shieldStrutR);
    bodyGroup.add(shieldGroup);

    // Diegetic Barrel Spread Wedge (3 vertices updated in-place in local bodyGroup space)
    const wedgePos = new Float32Array(9);
    const wedgeGeom = trackGeom(new THREE.BufferGeometry());
    wedgeGeom.setAttribute('position', new THREE.BufferAttribute(wedgePos, 3));
    const wedgeMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x34d399,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }));
    const wedgeMesh = new THREE.Mesh(wedgeGeom, wedgeMat);
    bodyGroup.add(wedgeMesh);

    // Pooled Billboard HUD Sprite (updated ONLY when HP/armor/tag/blind changes)
    const hudCanvas = document.createElement('canvas');
    hudCanvas.width = 128;
    hudCanvas.height = 64;
    const hudCtx = hudCanvas.getContext('2d');
    const hudTex = trackTex(new THREE.CanvasTexture(hudCanvas));
    hudTex.colorSpace = THREE.SRGBColorSpace;
    const hudMat = trackMat(new THREE.SpriteMaterial({
      map: hudTex,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    }));
    const hudSprite = new THREE.Sprite(hudMat);
    hudSprite.position.set(0, 2.25, 0);
    hudSprite.scale.set(2.35, 1.18, 1);
    hudSprite.renderOrder = 15;
    root.add(hudSprite);

    scene.add(root);
    operatorPool.push({
      root,
      shadowDisc,
      baseRing,
      baseRingMat,
      statusRing,
      statusRingMat,
      reloadGeom,
      bodyGroup,
      torso,
      vest,
      shL,
      shR,
      helmet,
      shieldGroup,
      weapons: [wShotgun, wCarbine, wDmr],
      wedgeGeom,
      wedgePos,
      wedgeMat,
      wedgeMesh,
      hudCanvas,
      hudCtx,
      hudTex,
      hudSprite,
      curScaleY: 1.0,
      vaultPhase: 0.0,
      lastTeam: -1,
      lastHudKey: '',
    });
  }

  function redrawOperatorHud(rig, ag, isHuman, reloadFrac) {
    const hp = Math.round(ag.hp || 0);
    const maxHp = Math.max(1, Math.round(ag.max_hp || 100));
    const armor = Math.round(ag.armor || 0);
    const maxArmor = Math.max(0, Math.round(ag.max_armor || 0));
    const shieldHp = Math.round(ag.shield_hp || 0);
    const maxShieldHp = Math.max(0, Math.round(ag.max_shield_hp || 0));
    const shieldUp = Boolean(ag.shield_up);
    const role = ag.role ?? 1;
    const smokes = ag.smoke_ammo ?? ag.smokes ?? 0;
    const isCrouched = Boolean(ag.crouched) && !ag.vaulting;
    const isReloading = Boolean(ag.reloading) || reloadFrac > 0.005;
    const isBlind = (ag.blind_ticks || 0) > 0;
    const inCover = Boolean(ag.in_cover);
    const key = `${ag.team}|${role}|${hp}/${maxHp}|${armor}/${maxArmor}|${shieldHp}/${maxShieldHp}|${shieldUp ? 1 : 0}|${smokes}|${isHuman ? 1 : 0}|${isCrouched ? 1 : 0}|${isReloading ? 1 : 0}|${isBlind ? 1 : 0}|${inCover ? 1 : 0}`;
    if (key === rig.lastHudKey) return;
    rig.lastHudKey = key;

    const g = rig.hudCtx;
    g.clearRect(0, 0, 128, 64);

    // Top badges (YOU / BLIND)
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    if (isHuman) {
      g.fillStyle = '#fde047';
      g.font = '900 13px ui-monospace, Menlo, monospace';
      g.fillText('YOU', 64, 10);
    } else if (isBlind) {
      g.fillStyle = '#ffffff';
      g.font = '900 12px ui-monospace, Menlo, monospace';
      g.fillText('BLIND', 64, 10);
    }

    // Role pill on left of HP bar
    const isBlue = ag.team === 0;
    g.fillStyle = isBlue ? '#0284c7' : '#e11d48';
    g.fillRect(14, 21, 18, 16);
    g.strokeStyle = isHuman ? '#fde047' : (isBlue ? '#7dd3fc' : '#fda4af');
    g.lineWidth = 1.5;
    g.strokeRect(14, 21, 18, 16);
    g.fillStyle = '#ffffff';
    g.font = '900 12px ui-monospace, Menlo, monospace';
    g.fillText(ROLE_GLYPH[role] || '?', 23, 30);

    // HP bar
    const bx = 35;
    const bw = 68;
    const hpFrac = clamp(hp / maxHp, 0, 1);
    const hpCol = hpFrac > 0.55 ? '#34d399' : hpFrac > 0.28 ? '#fbbf24' : '#ef4444';
    g.fillStyle = 'rgba(4, 7, 13, 0.88)';
    g.fillRect(bx - 1, 20, bw + 2, 10);
    g.fillStyle = hpCol;
    g.fillRect(bx, 21, bw * hpFrac, 8);

    // Armor bar right below HP
    if (maxArmor > 0) {
      const armFrac = clamp(armor / maxArmor, 0, 1);
      g.fillStyle = 'rgba(4, 7, 13, 0.85)';
      g.fillRect(bx - 1, 32, bw + 2, 6);
      g.fillStyle = '#3b82f6';
      g.fillRect(bx, 33, bw * armFrac, 4);
    }

    // Ballistic Shield durability micro-bar when Breacher carries shield
    if (maxShieldHp > 0 && shieldHp > 0) {
      const shFrac = clamp(shieldHp / maxShieldHp, 0, 1);
      const sy = maxArmor > 0 ? 39 : 32;
      g.fillStyle = 'rgba(4, 7, 13, 0.85)';
      g.fillRect(bx - 1, sy, bw + 2, 5);
      g.fillStyle = shieldUp ? '#38bdf8' : 'rgba(56, 189, 248, 0.50)';
      g.fillRect(bx, sy + 1, bw * shFrac, 3);
    }

    // Cover shield pip / smoke pips on right
    if (inCover) {
      g.fillStyle = '#38bdf8';
      g.fillRect(107, 21, 9, 10);
    }
    for (let s = 0; s < Math.min(3, smokes); s++) {
      g.fillStyle = '#cbd5e1';
      g.beginPath();
      g.arc(108 + s * 6, 36, 2.2, 0, Math.PI * 2);
      g.fill();
    }

    // Bottom status micro-tags (RLD / CRCH)
    let tagText = '';
    let tagCol = '#cbd5e1';
    if (isReloading) { tagText = 'RLD'; tagCol = '#fde047'; }
    else if (isCrouched) { tagText = 'CRCH'; tagCol = '#cbd5e1'; }
    if (tagText) {
      g.fillStyle = 'rgba(10, 16, 28, 0.9)';
      g.fillRect(42, 43, 44, 16);
      g.strokeStyle = tagCol;
      g.lineWidth = 1.2;
      g.strokeRect(42, 43, 44, 16);
      g.fillStyle = tagCol;
      g.font = '900 11px ui-monospace, Menlo, monospace';
      g.fillText(tagText, 64, 52);
    }

    rig.hudTex.needsUpdate = true;
  }

  // 16 Flattened Downed Operator Silhouettes (y = 0.08)
  const downedPool = [];
  const downedTorsoGeom = trackGeom(new THREE.BoxGeometry(0.92, 0.08, 0.44));
  const downedCrossGeom = trackGeom(new THREE.BoxGeometry(0.88, 0.03, 0.11));
  const downedBloodGeom = trackGeom(new THREE.CircleGeometry(0.75, 16));
  const downedBloodMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0x7f1d1d,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
  }));
  const downedBlueMat = trackMat(new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.36,
    roughness: 0.8,
  }));
  const downedRedMat = trackMat(new THREE.MeshStandardMaterial({
    color: 0xfb7185,
    transparent: true,
    opacity: 0.36,
    roughness: 0.8,
  }));
  const downedCrossBlueMat = trackMat(new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.58, depthWrite: false }));
  const downedCrossRedMat = trackMat(new THREE.MeshBasicMaterial({ color: 0xfb7185, transparent: true, opacity: 0.58, depthWrite: false }));

  for (let i = 0; i < MAX_DOWNED; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const blood = new THREE.Mesh(downedBloodGeom, downedBloodMat);
    blood.rotation.x = -Math.PI / 2;
    blood.position.y = 0.02;
    const body = new THREE.Mesh(downedTorsoGeom, downedBlueMat);
    body.position.y = 0.08;
    const x1 = new THREE.Mesh(downedCrossGeom, downedCrossBlueMat);
    x1.position.y = 0.125;
    x1.rotation.y = Math.PI / 4;
    const x2 = new THREE.Mesh(downedCrossGeom, downedCrossBlueMat);
    x2.position.y = 0.125;
    x2.rotation.y = -Math.PI / 4;
    group.add(blood, body, x1, x2);
    scene.add(group);
    downedPool.push({
      active: false,
      agentId: -1,
      group,
      body,
      x1,
      x2,
    });
  }

  function clearDownedPool() {
    for (let i = 0; i < MAX_DOWNED; i++) {
      downedPool[i].active = false;
      downedPool[i].agentId = -1;
      downedPool[i].group.visible = false;
    }
  }

  function recordDowned(agentId, x, y, aim, team) {
    let slot = null;
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (downedPool[i].active && downedPool[i].agentId === agentId) {
        slot = downedPool[i];
        break;
      }
      if (!downedPool[i].active && !slot) slot = downedPool[i];
    }
    if (!slot) slot = downedPool[0];
    slot.active = true;
    slot.agentId = agentId;
    slot.group.visible = true;
    slot.group.position.set(x, 0, y);
    slot.body.rotation.y = -(aim || 0) + 0.5;
    const isBlue = team === 0;
    slot.body.material = isBlue ? downedBlueMat : downedRedMat;
    slot.x1.material = isBlue ? downedCrossBlueMat : downedCrossRedMat;
    slot.x2.material = isBlue ? downedCrossBlueMat : downedCrossRedMat;
  }

  function reconcileDownedPool() {
    for (let i = 0; i < MAX_DOWNED; i++) {
      const slot = downedPool[i];
      if (!slot.active) continue;
      const ag = (slot.agentId >= 0 && slot.agentId < 32) ? agentByIdSlot[slot.agentId] : null;
      if (!ag || (Boolean(ag.alive) && !ag.downed)) {
        slot.active = false;
        slot.agentId = -1;
        slot.group.visible = false;
      }
    }
  }

  // 7. 48 Pooled 3D Tracer Beams + 4 Pooled Muzzle PointLights
  const tracerGeom = trackGeom(new THREE.BoxGeometry(1, 0.065, 0.065));
  const tracerPool = [];
  for (let i = 0; i < MAX_TRACERS; i++) {
    const mat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xfbbf24,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }));
    const mesh = new THREE.Mesh(tracerGeom, mat);
    mesh.visible = false;
    mesh.renderOrder = 12;
    scene.add(mesh);
    tracerPool.push({
      active: false,
      mesh,
      mat,
      born: 0,
      dur: 0.14,
      x0: 0, y0: 0, x1: 0, y1: 0,
      team: 0,
    });
  }
  let tracerCursor = 0;

  const muzzleLightPool = [];
  for (let i = 0; i < MAX_MUZZLE_LIGHTS; i++) {
    const light = new THREE.PointLight(0xfbbf24, 0, 8.5, 1.8);
    light.visible = false;
    scene.add(light);
    muzzleLightPool.push({ active: false, light, born: 0, dur: 0.065, maxInt: 4.5 });
  }
  let muzzleLightCursor = 0;

  function spawnTracer(x0, y0, x1, y1, weapon, hitKind, team, nowSec) {
    const slot = tracerPool[tracerCursor];
    tracerCursor = (tracerCursor + 1) % MAX_TRACERS;
    slot.active = true;
    slot.born = nowSec;
    slot.dur = weapon === 2 ? 0.16 : 0.135;
    slot.x0 = x0; slot.y0 = y0; slot.x1 = x1; slot.y1 = y1;
    slot.team = team || 0;

    // Color-code by hit kind & weapon
    if (hitKind === 7) {
      slot.mat.color.setHex(0x7dd3fc); // ballistic shield frontal deflection cyan-gold
    } else if (hitKind === 6) {
      slot.mat.color.setHex(0xf8fafc); // helmet dink silver-white
    } else if (hitKind === 4) {
      slot.mat.color.setHex(0xfb7185); // 2x flank crimson-gold
    } else if (weapon === 0) {
      slot.mat.color.setHex(0xf97316); // shotgun blazing orange
    } else if (weapon === 2) {
      slot.mat.color.setHex(0x38bdf8); // DMR electric cyan
    } else {
      slot.mat.color.setHex(0xfbbf24); // carbine warm gold
    }

    const dx = x1 - x0;
    const dz = y1 - y0;
    const len = Math.hypot(dx, dz);
    if (len < 0.05) {
      slot.active = false;
      slot.mesh.visible = false;
      return;
    }
    const thick = hitKind === 7 ? 1.3 : weapon === 2 ? 1.25 : weapon === 0 ? 0.95 : 1.05;
    slot.mesh.position.set((x0 + x1) * 0.5, 0.86, (y0 + y1) * 0.5);
    _v0.set(dx / len, 0, dz / len);
    _q0.setFromUnitVectors(_xAxis, _v0);
    slot.mesh.quaternion.copy(_q0);
    slot.mesh.scale.set(len, thick, thick);
    slot.mat.opacity = 0.95;
    slot.mesh.visible = true;

    // Flash a pooled muzzle point light at origin (skip on SwiftShader for perf)
    if (!isSwiftShader) {
      const ml = muzzleLightPool[muzzleLightCursor];
      muzzleLightCursor = (muzzleLightCursor + 1) % MAX_MUZZLE_LIGHTS;
      ml.active = true;
      ml.born = nowSec;
      ml.dur = weapon === 0 ? 0.08 : 0.06;
      ml.maxInt = weapon === 0 ? 6.0 : weapon === 2 ? 5.0 : 4.2;
      ml.light.color.setHex(weapon === 2 ? 0x7dd3fc : weapon === 0 ? 0xf97316 : 0xfbbf24);
      ml.light.position.set(x0, 1.05, y0);
      ml.light.intensity = ml.maxInt;
      ml.light.visible = true;
    }

    // Bright cyan-gold deflection glow + pooled sparks on Ballistic Shield hit_kind === 7
    if (hitKind === 7) {
      if (!isSwiftShader) {
        const dl = muzzleLightPool[muzzleLightCursor];
        muzzleLightCursor = (muzzleLightCursor + 1) % MAX_MUZZLE_LIGHTS;
        dl.active = true;
        dl.born = nowSec;
        dl.dur = 0.095;
        dl.maxInt = 6.2;
        dl.light.color.setHex(0x38bdf8);
        dl.light.position.set(x1, 0.96, y1);
        dl.light.intensity = dl.maxInt;
        dl.light.visible = true;
      }
      spawnSparkBurst(x1, 0.95, y1, 8, 0x38bdf8, 0xfde047);
    }
  }

  // 8. 12 Pooled Volumetric Smoke Clouds (5 overlapping translucent low-poly spheres each; 3 on SwiftShader)
  const smokeSphereGeom = trackGeom(new THREE.IcosahedronGeometry(1.0, 1));
  const smokeRingGeom = trackGeom(new THREE.RingGeometry(0.92, 0.98, 28));
  const smokePool = [];
  for (let i = 0; i < MAX_SMOKES; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const puffMat = trackMat(new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      emissive: new THREE.Color(0x1e293b),
      emissiveIntensity: 0.22,
      roughness: 0.95,
      metalness: 0.0,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
    }));
    const puffs = [];
    for (let k = 0; k < 5; k++) {
      const m = new THREE.Mesh(smokeSphereGeom, puffMat);
      m.renderOrder = 8;
      group.add(m);
      puffs.push(m);
    }
    const ringMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xe2e8f0,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const ring = new THREE.Mesh(smokeRingGeom, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.05;
    group.add(ring);

    scene.add(group);
    smokePool.push({ group, puffs, puffMat, ring, ringMat });
  }

  // 9. 8 Pooled Bouncing Flashbang Canisters + 4 Expanding Flashbang Whiteout Domes
  const flashCanGeom = trackGeom(new THREE.CylinderGeometry(0.11, 0.11, 0.34, 8));
  const flashBandGeom = trackGeom(new THREE.CylinderGeometry(0.118, 0.118, 0.10, 8));
  const flashSparkGeom = trackGeom(new THREE.SphereGeometry(0.08, 6, 6));
  const flashCanMat = trackMat(new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.3, metalness: 0.7 }));
  const flashBandMat = trackMat(new THREE.MeshBasicMaterial({ color: 0x38bdf8 }));
  const flashSparkMat = trackMat(new THREE.MeshBasicMaterial({ color: 0xfef08a, blending: THREE.AdditiveBlending }));

  const flashCanPool = [];
  for (let i = 0; i < MAX_FLASH_CANISTERS; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const body = new THREE.Mesh(flashCanGeom, flashCanMat);
    const band = new THREE.Mesh(flashBandGeom, flashBandMat);
    const spark = new THREE.Mesh(flashSparkGeom, flashSparkMat);
    spark.position.y = 0.21;
    group.add(body, band, spark);
    scene.add(group);
    flashCanPool.push({ group, spark });
  }

  const flashDomeGeom = trackGeom(new THREE.SphereGeometry(1.0, 20, 14, 0, Math.PI * 2, 0, Math.PI * 0.55));
  const flashDomePool = [];
  for (let i = 0; i < MAX_FLASH_DOMES; i++) {
    const mat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }));
    const mesh = new THREE.Mesh(flashDomeGeom, mat);
    mesh.visible = false;
    mesh.renderOrder = 18;
    scene.add(mesh);
    flashDomePool.push({ active: false, mesh, mat, born: 0, dur: 0.38 });
  }
  let flashDomeCursor = 0;

  function triggerFlashDome(x, y, nowSec) {
    const slot = flashDomePool[flashDomeCursor];
    flashDomeCursor = (flashDomeCursor + 1) % MAX_FLASH_DOMES;
    slot.active = true;
    slot.born = nowSec;
    slot.dur = 0.38;
    slot.mesh.position.set(x, 1.0, y);
    slot.mesh.scale.set(0.6, 0.6, 0.6);
    slot.mat.opacity = 0.92;
    slot.mesh.visible = true;
  }

  // 10. 6 Pooled Emerald Buddy-Heal Glowing Cylinder Tethers
  const tetherGeom = trackGeom(new THREE.CylinderGeometry(0.08, 0.08, 1.0, 8));
  tetherGeom.rotateZ(-Math.PI / 2); // align length along +X for setFromUnitVectors
  const healPool = [];
  for (let i = 0; i < MAX_HEAL_TETHERS; i++) {
    const mat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x34d399,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }));
    const beam = new THREE.Mesh(tetherGeom, mat);
    beam.visible = false;
    beam.renderOrder = 11;
    const ringMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x34d399,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }));
    const ring = new THREE.Mesh(floorOuterRingGeom, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.06;
    ring.visible = false;
    scene.add(beam, ring);
    healPool.push({ beam, mat, ring, ringMat });
  }

  // 11. 24 Pooled Glowing Bobbing Floor Weapon Pickups
  const dropPool = [];
  for (let i = 0; i < MAX_DROPS; i++) {
    const root = new THREE.Group();
    root.visible = false;

    const ringMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }));
    const ring = new THREE.Mesh(floorRingGeom, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.055;
    root.add(ring);

    const wHolder = new THREE.Group();
    const w0 = new THREE.Mesh(sgBodyGeom, matPumpAmber);
    const w1 = new THREE.Mesh(arBodyGeom, matGunLight);
    const w2 = new THREE.Mesh(dmrBodyGeom, matScopeCyan);
    wHolder.add(w0, w1, w2);
    root.add(wHolder);

    const tagMat = trackMat(new THREE.SpriteMaterial({
      map: dropTagTex[1],
      transparent: true,
      depthTest: false,
      depthWrite: false,
    }));
    const tag = new THREE.Sprite(tagMat);
    tag.position.set(0, 1.05, 0);
    tag.scale.set(1.25, 0.52, 1);
    tag.renderOrder = 14;
    root.add(tag);

    scene.add(root);
    dropPool.push({ root, ring, ringMat, wHolder, meshes: [w0, w1, w2], tagMat });
  }

  // 12. 16 Pooled Ground Vision Cone Decals (dynamic in-place vertex buffers)
  const visionConePool = [];
  for (let i = 0; i < MAX_VISION_CONES; i++) {
    const maxTris = MAX_VISION_RAYS;
    const positions = new Float32Array(maxTris * 3 * 3);
    const geom = trackGeom(new THREE.BufferGeometry());
    const posAttr = new THREE.BufferAttribute(positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    geom.setAttribute('position', posAttr);
    geom.setDrawRange(0, 0);

    const mat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.13,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }));
    const mesh = new THREE.Mesh(geom, mat);
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.renderOrder = 4;
    scene.add(mesh);
    visionConePool.push({ mesh, geom, posAttr, positions, mat });
  }

  function updateVisionCone(slot, ag, fovDeg, visRange, isXray) {
    const rays = ag.rays;
    const ox = ag.x;
    const oz = ag.y;
    const pos = slot.positions;
    const yH = 0.05;
    let triCount = 0;

    if (rays && rays.length >= 2) {
      const count = Math.min(rays.length - 1, MAX_VISION_RAYS);
      let ptr = 0;
      for (let r = 0; r < count; r++) {
        const r0 = rays[r];
        const r1 = rays[r + 1];
        pos[ptr++] = ox; pos[ptr++] = yH; pos[ptr++] = oz;
        pos[ptr++] = r0[0]; pos[ptr++] = yH; pos[ptr++] = r0[1];
        pos[ptr++] = r1[0]; pos[ptr++] = yH; pos[ptr++] = r1[1];
      }
      triCount = count;
    } else {
      const segs = 16;
      const fov = (fovDeg || 100) + (ag.role === 2 ? 20 : 0);
      const half = (fov * Math.PI) / 360;
      const range = visRange || 26;
      let ptr = 0;
      for (let s = 0; s < segs; s++) {
        const a0 = ag.aim - half + (2 * half * s) / segs;
        const a1 = ag.aim - half + (2 * half * (s + 1)) / segs;
        pos[ptr++] = ox; pos[ptr++] = yH; pos[ptr++] = oz;
        pos[ptr++] = ox + Math.cos(a0) * range; pos[ptr++] = yH; pos[ptr++] = oz + Math.sin(a0) * range;
        pos[ptr++] = ox + Math.cos(a1) * range; pos[ptr++] = yH; pos[ptr++] = oz + Math.sin(a1) * range;
      }
      triCount = segs;
    }

    slot.posAttr.needsUpdate = true;
    slot.geom.setDrawRange(0, triCount * 3);
    slot.mat.color.setHex(ag.team === 0 ? 0x38bdf8 : 0xfb7185);
    slot.mat.opacity = isXray ? 0.11 : 0.21;
    slot.mesh.visible = triCount > 0;
  }

  // 13. 16 Pooled Crisp Holographic 3D JEPA / MEM Belief Ghosts (supports 8v8)
  const _tmpGhostTorsoBox = new THREE.BoxGeometry(0.46, 0.62, 0.34);
  const ghostTorsoEdgesGeom = trackGeom(new THREE.EdgesGeometry(_tmpGhostTorsoBox, 25));
  _tmpGhostTorsoBox.dispose();
  const _tmpGhostHeadOct = new THREE.OctahedronGeometry(0.20, 0);
  const ghostHeadEdgesGeom = trackGeom(new THREE.EdgesGeometry(_tmpGhostHeadOct, 25));
  _tmpGhostHeadOct.dispose();
  const ghostCoreGeom = trackGeom(new THREE.BoxGeometry(0.42, 0.58, 0.30));
  const ghostHexRingGeom = trackGeom(new THREE.RingGeometry(0.54, 0.64, 6));
  const ghostBracketGeom = trackGeom(createCornerBracketGeometry(0.62, 0.24));

  const ghostPool = [];
  for (let i = 0; i < MAX_GHOSTS; i++) {
    const root = new THREE.Group();
    root.visible = false;

    const edgeMat = trackMat(new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.78,
      blending: THREE.NormalBlending,
      depthTest: true,
      depthWrite: false,
    }));
    const torso = new THREE.LineSegments(ghostTorsoEdgesGeom, edgeMat);
    torso.position.y = 0.65;
    torso.renderOrder = 20;
    const head = new THREE.LineSegments(ghostHeadEdgesGeom, edgeMat);
    head.position.y = 1.22;
    head.renderOrder = 20;

    const coreMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.14,
      blending: THREE.NormalBlending,
      depthTest: true,
      depthWrite: false,
    }));
    const core = new THREE.Mesh(ghostCoreGeom, coreMat);
    core.position.y = 0.65;
    core.renderOrder = 19;

    // JEPA floor marker: crisp hexagonal ring
    const hexRingMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.72,
      blending: THREE.NormalBlending,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    const hexRing = new THREE.Mesh(ghostHexRingGeom, hexRingMat);
    hexRing.rotation.x = -Math.PI / 2;
    hexRing.position.y = 0.08;
    hexRing.renderOrder = 20;

    // MEM floor marker: 4-corner tactical bracket
    const bracketMat = trackMat(new THREE.LineBasicMaterial({
      color: 0x67e8f9,
      transparent: true,
      opacity: 0.38,
      blending: THREE.NormalBlending,
      depthTest: true,
      depthWrite: false,
    }));
    const bracket = new THREE.LineSegments(ghostBracketGeom, bracketMat);
    bracket.position.y = 0.075;
    bracket.visible = false;
    bracket.renderOrder = 20;

    const tagCanvas = document.createElement('canvas');
    tagCanvas.width = 128;
    tagCanvas.height = 36;
    const tagCtx = tagCanvas.getContext('2d');
    const tagTex = trackTex(new THREE.CanvasTexture(tagCanvas));
    tagTex.colorSpace = THREE.SRGBColorSpace;
    const tagMat = trackMat(new THREE.SpriteMaterial({
      map: tagTex,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    }));
    const tagSprite = new THREE.Sprite(tagMat);
    tagSprite.position.set(0, 1.86, 0);
    tagSprite.scale.set(2.05, 0.56, 1);
    tagSprite.renderOrder = 21;

    root.add(core, torso, head, hexRing, bracket, tagSprite);
    scene.add(root);
    ghostPool.push({
      root,
      core,
      coreMat,
      torso,
      head,
      edgeMat,
      hexRing,
      hexRingMat,
      bracket,
      bracketMat,
      tagCanvas,
      tagCtx,
      tagTex,
      tagSprite,
      lastKey: '',
    });
  }

  // 13b. 6 Pooled Tactical Radio Callout Sprites (176x44 CanvasTexture, dirty-key cached)
  const radioBubblePool = [];
  for (let i = 0; i < MAX_RADIO_BUBBLES; i++) {
    const rCanvas = document.createElement('canvas');
    rCanvas.width = 176;
    rCanvas.height = 44;
    const rCtx = rCanvas.getContext('2d');
    const rTex = trackTex(new THREE.CanvasTexture(rCanvas));
    rTex.colorSpace = THREE.SRGBColorSpace;
    const rMat = trackMat(new THREE.SpriteMaterial({
      map: rTex,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    }));
    const sprite = new THREE.Sprite(rMat);
    sprite.visible = false;
    sprite.scale.set(5.4, 1.35, 1);
    sprite.renderOrder = 24;
    scene.add(sprite);
    radioBubblePool.push({
      canvas: rCanvas,
      ctx: rCtx,
      tex: rTex,
      mat: rMat,
      sprite,
      lastKey: '',
    });
  }

  function redrawRadioBubble(slot, team, label, category, emergent) {
    const key = `${team}|${label}|${category}|${emergent ? 1 : 0}`;
    if (key === slot.lastKey) return;
    slot.lastKey = key;

    const g = slot.ctx;
    const W = 176;
    const H = 44;
    g.clearRect(0, 0, W, H);

    const px = 6;
    const py = 4;
    const pw = W - 12;
    const ph = 30;
    const radius = 6;
    const isBlue = team === 0;
    const borderCol = emergent ? '#a78bfa' : (isBlue ? '#38bdf8' : '#fb7185');
    const accentCol = RADIO_CAT_COLOR[category] || (emergent ? '#a78bfa' : (isBlue ? '#38bdf8' : '#fb7185'));

    // Dark-glass pill fill + downward caret
    g.save();
    if (emergent) {
      g.shadowColor = 'rgba(167, 139, 250, 0.55)';
      g.shadowBlur = 5;
    }
    traceRoundedRect(g, px, py, pw, ph, radius);
    g.fillStyle = 'rgba(7, 12, 22, 0.90)';
    g.fill();

    // Downward pointer caret
    g.beginPath();
    g.moveTo(W * 0.5 - 6, py + ph - 0.5);
    g.lineTo(W * 0.5, py + ph + 6.5);
    g.lineTo(W * 0.5 + 6, py + ph - 0.5);
    g.closePath();
    g.fillStyle = 'rgba(7, 12, 22, 0.90)';
    g.fill();

    // Border stroke (violet dashed for emergent, solid team accent otherwise)
    traceRoundedRect(g, px, py, pw, ph, radius);
    if (emergent) {
      g.setLineDash([7, 4]);
    }
    g.strokeStyle = borderCol;
    g.lineWidth = 2;
    g.stroke();
    g.setLineDash([]);
    g.restore();

    // Crisp caret border V
    g.save();
    g.strokeStyle = borderCol;
    g.lineWidth = 1.6;
    g.beginPath();
    g.moveTo(W * 0.5 - 5.5, py + ph);
    g.lineTo(W * 0.5, py + ph + 6.2);
    g.lineTo(W * 0.5 + 5.5, py + ph);
    g.stroke();
    g.restore();

    // Left category accent bar
    g.fillStyle = accentCol;
    traceRoundedRect(g, px + 4, py + 4, 4.5, ph - 8, 2);
    g.fill();

    // Crisp bold monospace label (auto-fit width)
    const maxTextW = pw - 22;
    let fontSize = 17;
    g.font = `800 ${fontSize}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    let measured = g.measureText(label).width;
    if (measured > maxTextW && measured > 0) {
      fontSize = Math.max(11, Math.floor((fontSize * maxTextW) / measured));
      g.font = `800 ${fontSize}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    }
    g.fillStyle = emergent ? '#ede9fe' : '#f8fafc';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(label, px + 11 + (pw - 14) * 0.5, py + ph * 0.52);

    slot.tex.needsUpdate = true;
  }

  // 14. Human Aim Laser + Ground Dispersion Wedge + Target Reticle
  const humanGroup = new THREE.Group();
  humanGroup.visible = false;

  const laserGeom = trackGeom(new THREE.BoxGeometry(1, 0.045, 0.045));
  const laserMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.55,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }));
  const humanLaser = new THREE.Mesh(laserGeom, laserMat);
  humanLaser.renderOrder = 16;
  humanGroup.add(humanLaser);

  const humanWedgePos = new Float32Array(9);
  const humanWedgeGeom = trackGeom(new THREE.BufferGeometry());
  humanWedgeGeom.setAttribute('position', new THREE.BufferAttribute(humanWedgePos, 3));
  const humanWedgeMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0x34d399,
    transparent: true,
    opacity: 0.22,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  }));
  const humanWedge = new THREE.Mesh(humanWedgeGeom, humanWedgeMat);
  humanWedge.frustumCulled = false;
  humanWedge.renderOrder = 16;
  humanGroup.add(humanWedge);

  const reticleGroup = new THREE.Group();
  const retRingMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.92,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  }));
  const retRing = new THREE.Mesh(trackGeom(new THREE.RingGeometry(0.45, 0.56, 24)), retRingMat);
  retRing.rotation.x = -Math.PI / 2;
  retRing.renderOrder = 22;
  reticleGroup.add(retRing);

  const retTickGeom = trackGeom(new THREE.BoxGeometry(0.32, 0.02, 0.07));
  const tickOffsets = [
    [0.72, 0, 0],
    [-0.72, 0, 0],
    [0, 0.72, Math.PI / 2],
    [0, -0.72, Math.PI / 2],
  ];
  for (let i = 0; i < 4; i++) {
    const tk = new THREE.Mesh(retTickGeom, retRingMat);
    tk.position.set(tickOffsets[i][0], 0, tickOffsets[i][1]);
    tk.rotation.y = tickOffsets[i][2];
    tk.renderOrder = 22;
    reticleGroup.add(tk);
  }
  const retDotMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xfde047,
    depthTest: false,
    depthWrite: false,
  }));
  const retDot = new THREE.Mesh(trackGeom(new THREE.CircleGeometry(0.11, 12)), retDotMat);
  retDot.rotation.x = -Math.PI / 2;
  retDot.renderOrder = 23;
  reticleGroup.add(retDot);
  reticleGroup.position.y = 0.09;
  humanGroup.add(reticleGroup);
  scene.add(humanGroup);

  // 15. 64 Pooled Wood Splinters (InstancedMesh) + 48 Pooled Sparks (InstancedMesh) + 12 Event Pulse Rings + 20 Frame Rings
  const splinterGeom = trackGeom(new THREE.BoxGeometry(0.32, 0.065, 0.095));
  const splinterMat = trackMat(new THREE.MeshStandardMaterial({
    color: 0xa16232,
    roughness: 0.78,
    metalness: 0.06,
  }));
  const splinterMesh = new THREE.InstancedMesh(splinterGeom, splinterMat, MAX_SPLINTERS);
  splinterMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  splinterMesh.frustumCulled = false;
  scene.add(splinterMesh);

  const splinters = [];
  for (let i = 0; i < MAX_SPLINTERS; i++) {
    _dummy.position.set(0, -50, 0);
    _dummy.scale.set(0, 0, 0);
    _dummy.updateMatrix();
    splinterMesh.setMatrixAt(i, _dummy.matrix);
    splinters.push({
      active: false,
      x: 0, y: 0, z: 0,
      vx: 0, vy: 0, vz: 0,
      rx: 0, ry: 0, rz: 0,
      vrx: 0, vry: 0, vrz: 0,
      age: 0, dur: 1.0,
      sx: 1, sy: 1, sz: 1,
    });
  }
  splinterMesh.instanceMatrix.needsUpdate = true;
  let splinterCursor = 0;

  function spawnSplinterBurst(x, z, count = 10) {
    for (let k = 0; k < count; k++) {
      const s = splinters[splinterCursor];
      splinterCursor = (splinterCursor + 1) % MAX_SPLINTERS;
      const ang = (k / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
      const spd = 2.6 + Math.random() * 4.4;
      s.active = true;
      s.x = x + (Math.random() - 0.5) * 0.35;
      s.y = 1.1 + (Math.random() - 0.5) * 0.3;
      s.z = z + (Math.random() - 0.5) * 0.35;
      s.vx = Math.cos(ang) * spd;
      s.vy = 2.2 + Math.random() * 3.4;
      s.vz = Math.sin(ang) * spd;
      s.rx = Math.random() * Math.PI;
      s.ry = Math.random() * Math.PI;
      s.rz = Math.random() * Math.PI;
      s.vrx = (Math.random() - 0.5) * 14;
      s.vry = (Math.random() - 0.5) * 14;
      s.vrz = (Math.random() - 0.5) * 14;
      s.age = 0;
      s.dur = 0.85 + Math.random() * 0.45;
      s.sx = 0.8 + Math.random() * 0.7;
      s.sy = 0.8 + Math.random() * 0.5;
      s.sz = 0.8 + Math.random() * 0.6;
    }
  }

  const sparkGeom = trackGeom(new THREE.BoxGeometry(0.26, 0.045, 0.045));
  const sparkMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }));
  const sparkMesh = new THREE.InstancedMesh(sparkGeom, sparkMat, MAX_SPARKS);
  sparkMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  sparkMesh.frustumCulled = false;
  sparkMesh.renderOrder = 17;
  scene.add(sparkMesh);

  const sparks = [];
  for (let i = 0; i < MAX_SPARKS; i++) {
    _dummy.position.set(0, -50, 0);
    _dummy.scale.set(0, 0, 0);
    _dummy.updateMatrix();
    sparkMesh.setMatrixAt(i, _dummy.matrix);
    _c0.setHex(0xffffff);
    sparkMesh.setColorAt(i, _c0);
    sparks.push({
      active: false,
      x: 0, y: 0, z: 0,
      vx: 0, vy: 0, vz: 0,
      age: 0, dur: 0.35,
    });
  }
  sparkMesh.instanceMatrix.needsUpdate = true;
  if (sparkMesh.instanceColor) sparkMesh.instanceColor.needsUpdate = true;
  let sparkCursor = 0;

  function spawnSparkBurst(x, yHeight, z, count, hexA, hexB) {
    for (let k = 0; k < count; k++) {
      const idx = sparkCursor;
      sparkCursor = (sparkCursor + 1) % MAX_SPARKS;
      const s = sparks[idx];
      const ang = Math.random() * Math.PI * 2;
      const spd = 2.8 + Math.random() * 5.2;
      s.active = true;
      s.x = x;
      s.y = yHeight;
      s.z = z;
      s.vx = Math.cos(ang) * spd;
      s.vy = 1.6 + Math.random() * 3.8;
      s.vz = Math.sin(ang) * spd;
      s.age = 0;
      s.dur = 0.24 + Math.random() * 0.16;
      _c0.setHex(k % 2 === 0 ? hexA : hexB);
      sparkMesh.setColorAt(idx, _c0);
    }
    if (sparkMesh.instanceColor) sparkMesh.instanceColor.needsUpdate = true;
  }

  // 12 Pooled Event Expanding Rings (kill / sound / ping / door flash) - arena clipped
  const pulseRingGeom = trackGeom(new THREE.RingGeometry(0.93, 1.0, 40));
  const frameRingGeom = trackGeom(createUnitCircleLineGeometry(48));
  const pulseRingPool = [];
  for (let i = 0; i < MAX_PULSE_RINGS; i++) {
    const mat = trackMat(new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      clippingPlanes: arenaClipPlanes,
    }));
    const mesh = new THREE.Mesh(pulseRingGeom, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.visible = false;
    mesh.renderOrder = 13;
    scene.add(mesh);
    pulseRingPool.push({
      active: false,
      mesh,
      mat,
      born: 0,
      dur: 0.45,
      rStart: 0.4,
      rEnd: 3.5,
      maxOpacity: 0.9,
    });
  }
  let pulseRingCursor = 0;

  function spawnPulseRing(x, yHeight, z, hex, rStart, rEnd, dur, maxOpacity, nowSec) {
    const slot = pulseRingPool[pulseRingCursor];
    pulseRingCursor = (pulseRingCursor + 1) % MAX_PULSE_RINGS;
    slot.active = true;
    slot.born = nowSec;
    slot.dur = dur;
    slot.rStart = rStart;
    slot.rEnd = rEnd;
    slot.maxOpacity = maxOpacity;
    slot.mat.color.setHex(hex);
    slot.mat.opacity = maxOpacity;
    slot.mesh.position.set(x, yHeight, z);
    slot.mesh.scale.set(rStart, rStart, 1);
    slot.mesh.visible = true;
  }

  // 20 Pooled Frame-Driven Razor-Thin LineLoop Rings (snapshot frame.sounds & frame.pings) - arena clipped
  const frameRingPool = [];
  for (let i = 0; i < MAX_FRAME_RINGS; i++) {
    const mat = trackMat(new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0,
      blending: THREE.NormalBlending,
      depthWrite: false,
      clippingPlanes: arenaClipPlanes,
    }));
    const mesh = new THREE.LineLoop(frameRingGeom, mat);
    mesh.visible = false;
    mesh.renderOrder = 9;
    scene.add(mesh);
    frameRingPool.push({ mesh, mat });
  }

  // Reused scratch buffers for per-frame visibility & lookups (ZERO allocations)
  const agentByIdSlot = new Array(32);
  const rigByIdSlot = new Array(32);
  const honestObsBuf = new Array(16);
  const topSoundIdx = new Int32Array(MAX_SOUND_RINGS);
  const topSoundTtl = new Float32Array(MAX_SOUND_RINGS);
  let curHonestTeam = -1;
  let curObsCount = 0;
  let curFovDeg = 100;
  let curVisRange = 26;
  function isVisibleInView(x, y, team) {
    if (curHonestTeam < 0) return true;
    if (team === curHonestTeam) return true;
    return isPointVisibleToSquad(x, y, honestObsBuf, curObsCount, curFovDeg, curVisRange);
  }
  let lastClockSec = performance.now() * 0.001;
  let lastProcessedTick = -1;
  let wasReplay = false;
  let disposed = false;

  function clearTransientVfx() {
    for (let i = 0; i < MAX_TRACERS; i++) {
      tracerPool[i].active = false;
      tracerPool[i].mesh.visible = false;
    }
    for (let i = 0; i < MAX_MUZZLE_LIGHTS; i++) {
      muzzleLightPool[i].active = false;
      muzzleLightPool[i].light.visible = false;
    }
    for (let i = 0; i < MAX_FLASH_DOMES; i++) {
      flashDomePool[i].active = false;
      flashDomePool[i].mesh.visible = false;
    }
    for (let i = 0; i < MAX_PULSE_RINGS; i++) {
      pulseRingPool[i].active = false;
      pulseRingPool[i].mesh.visible = false;
    }
    for (let i = 0; i < MAX_SPLINTERS; i++) {
      splinters[i].active = false;
      _dummy.position.set(0, -50, 0);
      _dummy.scale.set(0, 0, 0);
      _dummy.updateMatrix();
      splinterMesh.setMatrixAt(i, _dummy.matrix);
    }
    splinterMesh.instanceMatrix.needsUpdate = true;
    for (let i = 0; i < MAX_SPARKS; i++) {
      sparks[i].active = false;
      _dummy.position.set(0, -50, 0);
      _dummy.scale.set(0, 0, 0);
      _dummy.updateMatrix();
      sparkMesh.setMatrixAt(i, _dummy.matrix);
    }
    sparkMesh.instanceMatrix.needsUpdate = true;
  }

  function clearStaticMapMeshes() {
    const oldMeshes = [floorMesh, plinthMesh, bezelLine, wallInst, wallCapInst, thinCoverInst, lowCoverInst, doorInst, doorFrameInst];
    for (let i = 0; i < oldMeshes.length; i++) {
      if (oldMeshes[i]) mapGroup.remove(oldMeshes[i]);
    }
    if (floorMesh && floorMesh.geometry) floorMesh.geometry.dispose();
    if (plinthMesh && plinthMesh.geometry) plinthMesh.geometry.dispose();
    if (plinthMesh && plinthMesh.material) plinthMesh.material.dispose();
    if (bezelLine && bezelLine.geometry) bezelLine.geometry.dispose();
    if (bezelLine && bezelLine.material) bezelLine.material.dispose();
    if (floorMat) floorMat.dispose();
    if (floorTex) floorTex.dispose();
    if (wallInst) wallInst.dispose();
    if (wallCapInst) wallCapInst.dispose();
    if (thinCoverInst) thinCoverInst.dispose();
    if (lowCoverInst) lowCoverInst.dispose();
    if (doorInst) doorInst.dispose();
    if (doorFrameInst) doorFrameInst.dispose();
    floorMesh = null;
    plinthMesh = null;
    bezelLine = null;
    floorMat = null;
    floorTex = null;
    wallInst = null;
    wallCapInst = null;
    thinCoverInst = null;
    lowCoverInst = null;
    doorInst = null;
    doorFrameInst = null;
    doorRecords = [];
  }

  // ================= PUBLIC API =================
  function resize(width, height) {
    if (disposed) return;
    const w = Math.max(1, Math.floor(width || 1));
    const h = Math.max(1, Math.floor(height || 1));
    viewWidth = w;
    viewHeight = h;
    const dpr = isSwiftShader ? 1 : Math.min(window.devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    updateCameraTransform(0, 0);
  }

  function setMap(mapPayload) {
    if (disposed || !mapPayload || !mapPayload.tiles) return;
    const mapW = mapPayload.w || MAP_DEFAULT_W;
    const mapH = mapPayload.h || MAP_DEFAULT_H;
    const tiles = mapPayload.tiles;

    // Fast incremental door_breach path: NEVER rebuild static walls or floor texture!
    if (
      mapPayload.reason === 'door_breach' &&
      floorMesh !== null &&
      mapW === curMapW &&
      mapH === curMapH
    ) {
      let changed = false;
      for (let i = 0; i < doorRecords.length; i++) {
        const rec = doorRecords[i];
        const tileNow = tiles[rec.tileIdx] || 0;
        if (rec.intact && tileNow !== TILE_DOOR) {
          rec.intact = false;
          _dummy.position.set(rec.tx + 0.5, -10, rec.ty + 0.5);
          _dummy.rotation.set(0, 0, 0);
          _dummy.scale.set(0, 0, 0);
          _dummy.updateMatrix();
          if (doorInst) doorInst.setMatrixAt(rec.instIdx, _dummy.matrix);
          if (doorFrameInst) doorFrameInst.setMatrixAt(rec.instIdx, _dummy.matrix);
          spawnSplinterBurst(rec.tx + 0.5, rec.ty + 0.5, 10);
          spawnPulseRing(rec.tx + 0.5, 0.08, rec.ty + 0.5, 0xf59e0b, 0.35, 2.4, 0.32, 0.72, lastClockSec);
          changed = true;
        } else if (!rec.intact && tileNow === TILE_DOOR) {
          rec.intact = true;
          if (doorInst) doorInst.setMatrixAt(rec.instIdx, rec.doorMat4);
          if (doorFrameInst) doorFrameInst.setMatrixAt(rec.instIdx, rec.frameMat4);
          changed = true;
        }
      }
      if (changed) {
        if (doorInst) doorInst.instanceMatrix.needsUpdate = true;
        if (doorFrameInst) doorFrameInst.instanceMatrix.needsUpdate = true;
      }
      if (prevTiles && prevTiles.length === tiles.length) {
        for (let i = 0; i < tiles.length; i++) prevTiles[i] = tiles[i];
      }
      return;
    }

    // Full static map rebuild
    clearStaticMapMeshes();
    clearDownedPool();
    clearTransientVfx();
    lastProcessedTick = -1;

    curMapW = mapW;
    curMapH = mapH;
    arenaClipPlanes[1].constant = curMapW;
    arenaClipPlanes[3].constant = curMapH;
    prevTiles = new Uint8Array(tiles.length);
    for (let i = 0; i < tiles.length; i++) prevTiles[i] = tiles[i];

    // Procedural 1024x1024 floor CanvasTexture
    floorTex = createFloorCanvasTexture(mapPayload, floorCanvas);
    floorMat = new THREE.MeshStandardMaterial({
      map: floorTex,
      roughness: 0.88,
      metalness: 0.06,
    });
    const floorGeom = new THREE.PlaneGeometry(mapW, mapH);
    floorMesh = new THREE.Mesh(floorGeom, floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.set(mapW * 0.5, 0, mapH * 0.5);
    floorMesh.receiveShadow = !isSwiftShader;
    mapGroup.add(floorMesh);

    // Wider dark bevel tabletop plinth slab under floor
    const plinthGeom = new THREE.BoxGeometry(mapW + 1.8, 0.8, mapH + 1.8);
    const plinthMat = new THREE.MeshStandardMaterial({ color: 0x0b1220, roughness: 0.9, metalness: 0.15 });
    plinthMesh = new THREE.Mesh(plinthGeom, plinthMat);
    plinthMesh.position.set(mapW * 0.5, -0.42, mapH * 0.5);
    mapGroup.add(plinthMesh);

    // Static luminous perimeter bezel frame around [0, curMapW] x [0, curMapH] at y = 0.04
    const bezelPositions = new Float32Array([
      0, 0.04, 0,
      mapW, 0.04, 0,
      mapW, 0.04, mapH,
      0, 0.04, mapH,
    ]);
    const bezelGeom = new THREE.BufferGeometry();
    bezelGeom.setAttribute('position', new THREE.BufferAttribute(bezelPositions, 3));
    const bezelMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.48,
      depthWrite: false,
    });
    bezelLine = new THREE.LineLoop(bezelGeom, bezelMat);
    bezelLine.renderOrder = 6;
    mapGroup.add(bezelLine);

    // Count instances per architectural category
    let nWall = 0, nThin = 0, nLow = 0, nDoor = 0;
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      if (t === TILE_WALL) nWall++;
      else if (t === TILE_THIN_COVER) nThin++;
      else if (t === TILE_LOW_COVER) nLow++;
      else if (t === TILE_DOOR) nDoor++;
    }

    if (nWall > 0) {
      wallInst = new THREE.InstancedMesh(wallGeom, wallMat, nWall);
      wallCapInst = new THREE.InstancedMesh(wallCapGeom, wallCapMat, nWall);
      wallInst.castShadow = !isSwiftShader;
      wallInst.receiveShadow = !isSwiftShader;
      wallCapInst.castShadow = !isSwiftShader;
      wallCapInst.receiveShadow = !isSwiftShader;
      mapGroup.add(wallInst, wallCapInst);
    }
    if (nThin > 0) {
      thinCoverInst = new THREE.InstancedMesh(thinCoverGeom, thinCoverMat, nThin);
      thinCoverInst.castShadow = !isSwiftShader;
      thinCoverInst.receiveShadow = !isSwiftShader;
      mapGroup.add(thinCoverInst);
    }
    if (nLow > 0) {
      lowCoverInst = new THREE.InstancedMesh(lowCoverGeom, lowCoverMat, nLow);
      lowCoverInst.castShadow = !isSwiftShader;
      lowCoverInst.receiveShadow = !isSwiftShader;
      mapGroup.add(lowCoverInst);
    }
    if (nDoor > 0) {
      doorInst = new THREE.InstancedMesh(doorLeafGeom, doorMat, nDoor);
      doorFrameInst = new THREE.InstancedMesh(doorFrameGeom, doorBrassMat, nDoor);
      doorInst.castShadow = !isSwiftShader;
      doorInst.receiveShadow = !isSwiftShader;
      mapGroup.add(doorInst, doorFrameInst);
    }

    let iWall = 0, iThin = 0, iLow = 0, iDoor = 0;
    for (let ty = 0; ty < mapH; ty++) {
      for (let tx = 0; tx < mapW; tx++) {
        const idx = ty * mapW + tx;
        const t = tiles[idx];
        const wx = tx + 0.5;
        const wz = ty + 0.5;
        if (t === TILE_WALL) {
          _dummy.position.set(wx, 0.925, wz);
          _dummy.rotation.set(0, 0, 0);
          _dummy.scale.set(1, 1, 1);
          _dummy.updateMatrix();
          wallInst.setMatrixAt(iWall, _dummy.matrix);

          _dummy.position.set(wx, 1.91, wz);
          _dummy.updateMatrix();
          wallCapInst.setMatrixAt(iWall, _dummy.matrix);
          iWall++;
        } else if (t === TILE_THIN_COVER) {
          _dummy.position.set(wx, 0.725, wz);
          _dummy.rotation.set(0, 0, 0);
          _dummy.scale.set(1, 1, 1);
          _dummy.updateMatrix();
          thinCoverInst.setMatrixAt(iThin++, _dummy.matrix);
        } else if (t === TILE_LOW_COVER) {
          const leftLow = tx > 0 && tiles[ty * mapW + (tx - 1)] === TILE_LOW_COVER;
          const rightLow = tx < mapW - 1 && tiles[ty * mapW + (tx + 1)] === TILE_LOW_COVER;
          const upLow = ty > 0 && tiles[(ty - 1) * mapW + tx] === TILE_LOW_COVER;
          const downLow = ty < mapH - 1 && tiles[(ty + 1) * mapW + tx] === TILE_LOW_COVER;
          const vertRun = (upLow || downLow) && !(leftLow || rightLow);
          _dummy.position.set(wx, 0, wz);
          _dummy.rotation.set(0, vertRun ? Math.PI / 2 : 0, 0);
          _dummy.scale.set(1, 1, 1);
          _dummy.updateMatrix();
          lowCoverInst.setMatrixAt(iLow++, _dummy.matrix);
        } else if (t === TILE_DOOR) {
          const leftSolid = tx > 0 && (tiles[ty * mapW + (tx - 1)] === TILE_WALL || tiles[ty * mapW + (tx - 1)] === TILE_DOOR);
          const rightSolid = tx < mapW - 1 && (tiles[ty * mapW + (tx + 1)] === TILE_WALL || tiles[ty * mapW + (tx + 1)] === TILE_DOOR);
          const upSolid = ty > 0 && (tiles[(ty - 1) * mapW + tx] === TILE_WALL || tiles[(ty - 1) * mapW + tx] === TILE_DOOR);
          const downSolid = ty < mapH - 1 && (tiles[(ty + 1) * mapW + tx] === TILE_WALL || tiles[(ty + 1) * mapW + tx] === TILE_DOOR);
          const horizDoor = (leftSolid || rightSolid) && !(upSolid && downSolid);
          const rotY = horizDoor ? 0 : Math.PI / 2;

          _dummy.position.set(wx, 0.85, wz);
          _dummy.rotation.set(0, rotY, 0);
          _dummy.scale.set(1, 1, 1);
          _dummy.updateMatrix();
          doorInst.setMatrixAt(iDoor, _dummy.matrix);
          const doorMat4 = new THREE.Matrix4().copy(_dummy.matrix);

          _dummy.position.set(wx, 0.87, wz);
          _dummy.scale.set(1, 1, 1);
          _dummy.updateMatrix();
          doorFrameInst.setMatrixAt(iDoor, _dummy.matrix);
          const frameMat4 = new THREE.Matrix4().copy(_dummy.matrix);

          doorRecords.push({ tileIdx: idx, tx, ty, instIdx: iDoor, intact: true, doorMat4, frameMat4 });
          iDoor++;
        }
      }
    }

    if (wallInst) wallInst.instanceMatrix.needsUpdate = true;
    if (wallCapInst) wallCapInst.instanceMatrix.needsUpdate = true;
    if (thinCoverInst) thinCoverInst.instanceMatrix.needsUpdate = true;
    if (lowCoverInst) lowCoverInst.instanceMatrix.needsUpdate = true;
    if (doorInst) doorInst.instanceMatrix.needsUpdate = true;
    if (doorFrameInst) doorFrameInst.instanceMatrix.needsUpdate = true;
  }

  function syncDoorTiles(tiles) {
    if (disposed || !tiles || !doorRecords.length) return;
    let changed = false;
    for (let i = 0; i < doorRecords.length; i++) {
      const rec = doorRecords[i];
      const shouldBeIntact = (tiles[rec.tileIdx] || 0) === TILE_DOOR;
      if (shouldBeIntact === rec.intact) continue;
      rec.intact = shouldBeIntact;
      if (shouldBeIntact) {
        if (doorInst) doorInst.setMatrixAt(rec.instIdx, rec.doorMat4);
        if (doorFrameInst) doorFrameInst.setMatrixAt(rec.instIdx, rec.frameMat4);
      } else {
        _dummy.position.set(rec.tx + 0.5, -10, rec.ty + 0.5);
        _dummy.rotation.set(0, 0, 0);
        _dummy.scale.set(0, 0, 0);
        _dummy.updateMatrix();
        if (doorInst) doorInst.setMatrixAt(rec.instIdx, _dummy.matrix);
        if (doorFrameInst) doorFrameInst.setMatrixAt(rec.instIdx, _dummy.matrix);
      }
      changed = true;
    }
    if (changed) {
      if (doorInst) doorInst.instanceMatrix.needsUpdate = true;
      if (doorFrameInst) doorFrameInst.instanceMatrix.needsUpdate = true;
    }
    if (prevTiles && prevTiles.length === tiles.length) {
      for (let i = 0; i < tiles.length; i++) prevTiles[i] = tiles[i];
    }
  }

  function onEvent(ev) {
    if (disposed || !ev) return;
    const type = ev.type || ev.kind;
    if (!type) return;
    const nowSec = lastClockSec;
    const ex = Number(ev.x) || 0;
    const ey = Number(ev.y) || 0;

    if (type === 'door_breach') {
      spawnSplinterBurst(ex, ey, 10);
      spawnPulseRing(ex, 0.08, ey, 0xf59e0b, 0.35, 2.5, 0.34, 0.78, nowSec);
    } else if (type === 'dink') {
      spawnSparkBurst(ex, 1.35, ey, 8, 0xffffff, 0x7dd3fc);
      spawnPulseRing(ex, 1.25, ey, 0xe2e8f0, 0.25, 1.4, 0.28, 0.88, nowSec);
    } else if (type === 'shield_clang') {
      spawnSparkBurst(ex, 0.95, ey, 10, 0x38bdf8, 0xfde047);
      spawnPulseRing(ex, 0.90, ey, 0x38bdf8, 0.25, 1.55, 0.28, 0.92, nowSec);
      if (!isSwiftShader) {
        const dl = muzzleLightPool[muzzleLightCursor];
        muzzleLightCursor = (muzzleLightCursor + 1) % MAX_MUZZLE_LIGHTS;
        dl.active = true;
        dl.born = nowSec;
        dl.dur = 0.095;
        dl.maxInt = 6.2;
        dl.light.color.setHex(0x38bdf8);
        dl.light.position.set(ex, 0.96, ey);
        dl.light.intensity = dl.maxInt;
        dl.light.visible = true;
      }
    } else if (type === 'flash_pop') {
      triggerFlashDome(ex, ey, nowSec);
      spawnSparkBurst(ex, 1.0, ey, 10, 0xffffff, 0xfef08a);
    } else if (type === 'kill') {
      const hex = ev.team === 0 ? 0x38bdf8 : 0xfb7185;
      spawnPulseRing(ex, 0.25, ey, hex, 0.35, 2.2, 0.42, 0.92, nowSec);
      if (ev.id !== undefined) {
        recordDowned(ev.id, ex, ey, ev.aim || 0, ev.team || 0);
      }
    } else if (type === 'sound' || type === 'ping') {
      let hex = 0x38bdf8;
      let maxR = soundVisualRadius(ev.r || 4.0);
      let maxOp = 0.44;
      if (type === 'ping') {
        hex = ev.team === 1 ? 0xfb7185 : 0x38bdf8;
        maxR = 3.2;
        maxOp = 0.78;
      } else if (ev.hit_kind === 1 || ev.sound_kind === 1) {
        hex = 0xf97316;
      } else if (ev.hit_kind === 4 || ev.sound_kind === 4) {
        hex = 0xd97706;
      } else if (ev.hit_kind === 5 || ev.sound_kind === 5) {
        hex = 0xf8fafc;
      }
      spawnPulseRing(ex, 0.07, ey, hex, 0.4, maxR, 0.55, maxOp, nowSec);
    }
  }

  function render(frame, state) {
    if (disposed) return;
    const st = state || {};
    const nowMs = typeof st.now === 'number' ? st.now : performance.now();
    const nowSec = nowMs * 0.001;
    const dt = clamp(typeof st.dt === 'number' ? st.dt : Math.max(0.001, nowSec - lastClockSec), 0.001, 0.1);
    lastClockSec = nowSec;

    // Optional declarative camera follow override from state
    if (st.followAgentId !== undefined) {
      const rawId = st.followAgentId === null ? null : Number(st.followAgentId);
      const nextFollow = (rawId === null || Number.isNaN(rawId)) ? null : rawId;
      if (nextFollow !== null && nextFollow !== followAgentId && goalZoom < 1.25) {
        goalZoom = 1.45;
      }
      followAgentId = nextFollow;
    }

    if (!frame) {
      const camAlpha = 1 - Math.exp(-14 * dt);
      camTargetX += (goalTargetX - camTargetX) * camAlpha;
      camTargetZ += (goalTargetZ - camTargetZ) * camAlpha;
      camZoom += (goalZoom - camZoom) * camAlpha;
      updateCameraTransform(st.shakeX || 0, st.shakeY || 0);
      renderer.render(scene, camera);
      window.__dioramaFrames = (window.__dioramaFrames || 0) + 1;
      return;
    }

    const viewMode = st.viewMode || 'xray';
    const showGhosts = st.showGhosts !== false;
    const showRadio = st.showRadio !== false;
    const humanActive = Boolean(st.humanActive);
    const isReplay = Boolean(st.isReplay);
    const ruleFlags = st.ruleFlags ?? frame.rule_flags ?? 0;
    const fovDeg = frame.fov_deg || 100;
    const visRange = frame.vision_range || 26;

    // Reset round-persistent downed markers on fresh round start & reconcile on replay/rewind
    const tick = frame.tick ?? 0;
    const tickRewound = tick < lastProcessedTick;
    if (tick <= 2 && lastProcessedTick > 2) {
      clearDownedPool();
      clearTransientVfx();
    } else if (tickRewound || (isReplay && (!wasReplay || tick !== lastProcessedTick))) {
      clearTransientVfx();
    }

    // 2. Index agents & build honest-view observer list without allocating arrays
    const agents = frame.agents || [];
    const nAgents = Math.min(agents.length, MAX_OPERATORS);
    for (let i = 0; i < 32; i++) {
      agentByIdSlot[i] = null;
      rigByIdSlot[i] = null;
    }
    curObsCount = 0;
    curHonestTeam = viewMode === 'blue' ? 0 : viewMode === 'red' ? 1 : -1;
    curFovDeg = fovDeg;
    curVisRange = visRange;

    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid >= 0 && aid < 32) agentByIdSlot[aid] = ag;
      if (curHonestTeam >= 0 && ag.team === curHonestTeam) {
        honestObsBuf[curObsCount++] = ag;
      }
    }

    if (isReplay || tickRewound) {
      reconcileDownedPool();
    }
    wasReplay = isReplay;

    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      if (!ag.alive || ag.downed) {
        recordDowned(ag.id ?? i, ag.x, ag.y, ag.aim || 0, ag.team || 0);
      }
    }

    // Camera follow steering & smooth pan/zoom interpolation (strictly respects honest-view FoW)
    if (followAgentId !== null && followAgentId >= 0 && followAgentId < 32) {
      const followed = agentByIdSlot[followAgentId];
      if (followed && followed.alive && !followed.downed && isVisibleInView(followed.x, followed.y, followed.team)) {
        const aim = followed.aim || 0;
        const desiredX = clamp(followed.x + Math.cos(aim) * 1.4, 6, curMapW - 6);
        const desiredZ = clamp(followed.y + Math.sin(aim) * 1.4, 6, curMapH - 6);
        const followAlpha = 1 - Math.exp(-10 * dt);
        goalTargetX += (desiredX - goalTargetX) * followAlpha;
        goalTargetZ += (desiredZ - goalTargetZ) * followAlpha;
      }
    }
    const camAlpha = 1 - Math.exp(-14 * dt);
    camTargetX += (goalTargetX - camTargetX) * camAlpha;
    camTargetZ += (goalTargetZ - camTargetZ) * camAlpha;
    camZoom += (goalZoom - camZoom) * camAlpha;
    updateCameraTransform(st.shakeX || 0, st.shakeY || 0);

    // Paper walls emissive pulse
    if (ruleFlags & RULE_PAPER_WALLS) {
      thinCoverMat.emissiveIntensity = 0.25 + 0.25 * Math.sin(nowMs * 0.008);
    } else {
      thinCoverMat.emissiveIntensity = 0.04;
    }

    // 1. Sites A & B
    const siteAArmed = Boolean(frame.site_a_armed) || frame.armed_site === 1;
    const siteBArmed = Boolean(frame.site_b_armed) || frame.armed_site === 2;
    updateSiteVisual(siteVisualA, frame.site_a, frame.site_a_prog || 0, siteAArmed, frame.defuse_prog || 0, frame.fuse_remaining || 0, nowMs);
    updateSiteVisual(siteVisualB, frame.site_b, frame.site_b_prog || 0, siteBArmed, frame.defuse_prog || 0, frame.fuse_remaining || 0, nowMs);

    // Determine human-controlled operator
    const humanIdx = typeof st.humanAgentIdx === 'number' ? st.humanAgentIdx : (frame.human_seat ?? -1);
    let humanAgent = null;

    // 3. Alive Operators & Vision Cones
    let coneUsed = 0;
    for (let i = 0; i < MAX_OPERATORS; i++) {
      const rig = operatorPool[i];
      if (i >= nAgents) {
        rig.root.visible = false;
        continue;
      }
      const ag = agents[i];
      const alive = Boolean(ag.alive) && !ag.downed;
      if (!alive || !isVisibleInView(ag.x, ag.y, ag.team)) {
        rig.root.visible = false;
        continue;
      }

      const isHuman = humanActive && humanIdx >= 0 && (i === humanIdx || ag.id === humanIdx);
      if (isHuman) humanAgent = ag;

      rig.root.visible = true;
      rig.root.position.set(ag.x, 0, ag.y);
      const rigAid = ag.id ?? i;
      if (rigAid >= 0 && rigAid < 32) rigByIdSlot[rigAid] = rig;

      // Update team materials only when team changes
      if (rig.lastTeam !== ag.team) {
        rig.lastTeam = ag.team;
        const isBlue = ag.team === 0;
        rig.torso.material = isBlue ? matBlueTorso : matRedTorso;
        rig.vest.material = isBlue ? matBlueVest : matRedVest;
        rig.shL.material = isBlue ? matBlueTorso : matRedTorso;
        rig.shR.material = isBlue ? matBlueTorso : matRedTorso;
      }

      // Orientation: rotation.y = -aim points +X weapon along (cos(aim), 0, sin(aim))
      rig.bodyGroup.rotation.y = -(ag.aim || 0);

      // Smooth crouch compression & parabolic vault jump lift
      const targetScaleY = (ag.crouched && !ag.vaulting) ? 0.68 : 1.0;
      rig.curScaleY += (targetScaleY - rig.curScaleY) * (1 - Math.exp(-16 * dt));
      if (ag.vaulting) {
        rig.vaultPhase = Math.min(1.0, rig.vaultPhase + dt * 3.4);
      } else {
        rig.vaultPhase = Math.max(0.0, rig.vaultPhase - dt * 5.0);
      }
      const vaultLift = Math.sin(rig.vaultPhase * Math.PI) * 1.15;
      rig.bodyGroup.scale.set(1, rig.curScaleY, 1);
      rig.bodyGroup.position.y = vaultLift;
      const shScale = 1 + vaultLift * 0.22;
      rig.shadowDisc.scale.set(shScale, shScale, 1);

      // Helmet, Ballistic Shield & active 3D weapon sub-mesh
      rig.helmet.visible = Boolean(ag.has_helmet);
      rig.shieldGroup.visible = Boolean(ag.shield_up);
      const wIdx = (ag.weapon === 0 || ag.weapon === 2) ? ag.weapon : (ag.weapon === 1 ? 1 : (ag.role ?? 1));
      rig.weapons[0].visible = wIdx === 0;
      rig.weapons[1].visible = wIdx === 1;
      rig.weapons[2].visible = wIdx === 2;

      // Base ring color (gold pulsing for Human, cyan/rose for teams)
      if (isHuman) {
        rig.baseRingMat.color.setHex(0xfde047);
        rig.baseRingMat.opacity = 0.65 + 0.35 * Math.sin(nowMs * 0.008);
        rig.baseRing.scale.set(1.22, 1.22, 1);
      } else {
        rig.baseRingMat.color.setHex(ag.team === 0 ? 0x38bdf8 : 0xfb7185);
        rig.baseRingMat.opacity = 0.56;
        rig.baseRing.scale.set(1, 1, 1);
      }

      // Status floor ring priority: blind > suppression > cover
      const blindTicks = ag.blind_ticks || 0;
      const suppression = ag.suppression || 0;
      if (blindTicks > 0) {
        rig.statusRing.visible = true;
        rig.statusRingMat.color.setHex(0xffffff);
        rig.statusRingMat.opacity = 0.72 + 0.28 * Math.sin(nowMs * 0.03);
        rig.statusRing.scale.set(1.18, 1.18, 1);
      } else if (suppression > 0.15) {
        rig.statusRing.visible = true;
        rig.statusRingMat.color.setHex(suppression > 0.55 ? 0xef4444 : 0xf59e0b);
        rig.statusRingMat.opacity = 0.55 + 0.4 * Math.sin(nowMs * 0.025 + i);
        const sScale = 1.05 + suppression * 0.35;
        rig.statusRing.scale.set(sScale, sScale, 1);
      } else if (ag.in_cover) {
        rig.statusRing.visible = true;
        rig.statusRingMat.color.setHex(0x38bdf8);
        rig.statusRingMat.opacity = 0.48;
        rig.statusRing.scale.set(1.06, 1.06, 1);
      } else {
        rig.statusRing.visible = false;
      }

      // Draining reload progress arc
      const reloadFrac = clamp(ag.reload_frac ?? ag.reload_prog ?? 0, 0, 1);
      const reloadSegs = (Boolean(ag.reloading) || reloadFrac > 0.005)
        ? Math.max(1, Math.round((1 - reloadFrac) * 28))
        : 0;
      rig.reloadGeom.setDrawRange(0, reloadSegs * 6);

      // Diegetic barrel spread wedge (in local bodyGroup space)
      if (reloadFrac <= 0.005) {
        const sp = clamp(ag.spread_rad ?? 0.045, 0.006, 0.45);
        const bm = WEAPON_BARREL_M[wIdx] || 0.96;
        const wLen = wIdx === 2 ? 4.8 : wIdx === 0 ? 2.8 : 3.6;
        const wp = rig.wedgePos;
        wp[0] = bm; wp[1] = 0.84; wp[2] = 0.18;
        wp[3] = bm + Math.cos(-sp) * wLen; wp[4] = 0.84; wp[5] = 0.18 + Math.sin(-sp) * wLen;
        wp[6] = bm + Math.cos(sp) * wLen; wp[7] = 0.84; wp[8] = 0.18 + Math.sin(sp) * wLen;
        rig.wedgeGeom.attributes.position.needsUpdate = true;
        const steady = sp < TIGHT_SPREAD_RAD;
        rig.wedgeMat.color.setHex(steady ? 0x34d399 : sp < 0.09 ? 0x38bdf8 : 0xf59e0b);
        rig.wedgeMat.opacity = steady ? 0.22 : 0.14;
        rig.wedgeMesh.visible = true;
      } else {
        rig.wedgeMesh.visible = false;
      }

      // Billboard HUD sprite (canvas updated only when state key changes)
      rig.hudSprite.position.y = 2.05 * rig.curScaleY + vaultLift + 0.25;
      redrawOperatorHud(rig, ag, isHuman, reloadFrac);

      // Ground vision cone decal
      const showCone = viewMode === 'xray' || (viewMode === 'blue' && ag.team === 0) || (viewMode === 'red' && ag.team === 1);
      if (showCone && coneUsed < MAX_VISION_CONES) {
        updateVisionCone(visionConePool[coneUsed++], ag, fovDeg, visRange, viewMode === 'xray');
      }
    }
    for (let i = coneUsed; i < MAX_VISION_CONES; i++) {
      visionConePool[i].mesh.visible = false;
    }

    // 4. Ingest new snapshot tracers once per sim tick
    if (tick !== lastProcessedTick) {
      lastProcessedTick = tick;
      const fTracers = frame.tracers || [];
      for (let i = 0; i < fTracers.length; i++) {
        const tr = fTracers[i];
        if (!isVisibleInView(tr.x0, tr.y0, tr.team) && !isVisibleInView(tr.x1, tr.y1, tr.team)) continue;
        spawnTracer(tr.x0, tr.y0, tr.x1, tr.y1, tr.weapon ?? 1, tr.hit_kind || 0, tr.team || 0, nowSec);
      }
    }

    // Animate active tracers
    for (let i = 0; i < MAX_TRACERS; i++) {
      const tr = tracerPool[i];
      if (!tr.active) continue;
      const p = (nowSec - tr.born) / tr.dur;
      if (p >= 1) {
        tr.active = false;
        tr.mesh.visible = false;
      } else {
        tr.mat.opacity = Math.pow(1 - p, 1.35) * 0.96;
      }
    }

    // Animate muzzle PointLights (skipped on SwiftShader)
    if (!isSwiftShader) {
      for (let i = 0; i < MAX_MUZZLE_LIGHTS; i++) {
        const ml = muzzleLightPool[i];
        if (!ml.active) continue;
        const p = (nowSec - ml.born) / ml.dur;
        if (p >= 1) {
          ml.active = false;
          ml.light.visible = false;
        } else {
          ml.light.intensity = ml.maxInt * (1 - p) * (1 - p);
        }
      }
    }

    // 5. 12 Volumetric Smoke Clouds (3 puffs on SwiftShader, 5 on hardware WebGL)
    const smokes = frame.smokes || [];
    const nSmokes = Math.min(smokes.length, MAX_SMOKES);
    const puffCount = isSwiftShader ? 3 : 5;
    for (let i = 0; i < MAX_SMOKES; i++) {
      const slot = smokePool[i];
      if (i >= nSmokes) {
        slot.group.visible = false;
        continue;
      }
      const sm = smokes[i];
      const rad = Math.max(1.2, sm.r || 3.4);
      const frac = clamp((sm.ttl ?? 80) / 160, 0, 1);
      const fade = frac < 0.16 ? frac / 0.16 : 1.0;
      const seedId = sm.id ?? i;
      slot.group.visible = true;
      slot.group.position.set(sm.x, 0, sm.y);
      slot.puffMat.opacity = 0.28 * fade;
      slot.ringMat.opacity = 0.55 * fade;
      slot.ring.scale.set(rad * 0.95, rad * 0.95, 1);

      for (let k = 0; k < 5; k++) {
        if (k >= puffCount) {
          slot.puffs[k].visible = false;
          continue;
        }
        slot.puffs[k].visible = true;
        const ang = (k * Math.PI * 2) / puffCount + nowSec * (k % 2 === 0 ? 0.35 : -0.28) + seedId;
        const off = k === 0 ? rad * 0.06 : rad * 0.38;
        const pr = (k === 0 ? (isSwiftShader ? rad * 0.72 : rad * 0.66) : (isSwiftShader ? rad * 0.56 : rad * 0.50)) * (0.88 + 0.12 * fade);
        const h = k === 0 ? 1.15 : 0.78 + (k % 2) * 0.25;
        slot.puffs[k].position.set(Math.cos(ang) * off, h, Math.sin(ang) * off);
        slot.puffs[k].scale.set(pr, pr * 0.62, pr);
      }
    }

    // 6. 8 Bouncing 3D Flashbang Canisters + 4 Expanding Flash Domes
    const flashes = frame.flashes || [];
    let flUsed = 0;
    for (let i = 0; i < flashes.length && flUsed < MAX_FLASH_CANISTERS; i++) {
      const fl = flashes[i];
      if (fl.popped) continue;
      if (!isVisibleInView(fl.x, fl.y, fl.team)) continue;
      const slot = flashCanPool[flUsed++];
      const phase = nowSec * 12 + (fl.id ?? i) * 2.1;
      const bounceY = 0.22 + Math.abs(Math.sin(phase * 0.65)) * 0.65;
      slot.group.visible = true;
      slot.group.position.set(fl.x, bounceY, fl.y);
      slot.group.rotation.set(phase, phase * 0.7, phase * 0.5);
      const spScale = 0.75 + 0.45 * Math.sin(nowSec * 45);
      slot.spark.scale.set(spScale, spScale, spScale);
    }
    for (let i = flUsed; i < MAX_FLASH_CANISTERS; i++) {
      flashCanPool[i].group.visible = false;
    }

    for (let i = 0; i < MAX_FLASH_DOMES; i++) {
      const fd = flashDomePool[i];
      if (!fd.active) continue;
      const p = (nowSec - fd.born) / fd.dur;
      if (p >= 1) {
        fd.active = false;
        fd.mesh.visible = false;
      } else {
        const ease = 1 - Math.pow(1 - p, 2.4);
        const r = 0.6 + (7.5 - 0.6) * ease;
        fd.mesh.scale.set(r, r * 0.55, r);
        fd.mat.opacity = Math.pow(1 - p, 1.4) * 0.88;
      }
    }

    // 7. 6 Emerald Buddy-Heal Tethers
    let healUsed = 0;
    for (let i = 0; i < nAgents && healUsed < MAX_HEAL_TETHERS; i++) {
      const healer = agents[i];
      const tId = healer.healing_target ?? -1;
      if (!healer.alive || tId < 0 || tId >= 32) continue;
      const target = agentByIdSlot[tId];
      if (!target || !target.alive) continue;
      if (!isVisibleInView(healer.x, healer.y, healer.team) && !isVisibleInView(target.x, target.y, target.team)) continue;
      const slot = healPool[healUsed++];
      const dx = target.x - healer.x;
      const dz = target.y - healer.y;
      const len = Math.hypot(dx, dz);
      if (len < 0.05) continue;
      const pulse = 0.65 + 0.35 * Math.sin(nowMs * 0.012);
      slot.beam.position.set((healer.x + target.x) * 0.5, 0.95, (healer.y + target.y) * 0.5);
      _v0.set(dx / len, 0, dz / len);
      _q0.setFromUnitVectors(_xAxis, _v0);
      slot.beam.quaternion.copy(_q0);
      slot.beam.scale.set(len, 0.85 + 0.35 * pulse, 0.85 + 0.35 * pulse);
      slot.mat.opacity = 0.72 * pulse;
      slot.beam.visible = true;

      slot.ring.position.set(target.x, 0.06, target.y);
      slot.ring.scale.set(1.0 + 0.14 * pulse, 1.0 + 0.14 * pulse, 1);
      slot.ringMat.opacity = 0.65 * pulse;
      slot.ring.visible = true;
    }
    for (let i = healUsed; i < MAX_HEAL_TETHERS; i++) {
      healPool[i].beam.visible = false;
      healPool[i].ring.visible = false;
    }

    // 8. 24 Glowing Bobbing Floor Weapon Pickups
    const drops = frame.drops || [];
    let dropUsed = 0;
    for (let i = 0; i < drops.length && dropUsed < MAX_DROPS; i++) {
      const dr = drops[i];
      if (curHonestTeam >= 0 && !isPointVisibleToSquad(dr.x, dr.y, honestObsBuf, curObsCount, curFovDeg, curVisRange)) continue;
      const slot = dropPool[dropUsed++];
      const wIdx = (dr.weapon === 0 || dr.weapon === 2) ? dr.weapon : 1;
      const pulse = 0.55 + 0.45 * Math.sin(nowSec * 5.0 + (dr.id ?? i) * 1.3);
      slot.root.visible = true;
      slot.root.position.set(dr.x, 0, dr.y);
      slot.ringMat.opacity = 0.42 + 0.38 * pulse;
      slot.ring.scale.set(0.95 + 0.12 * pulse, 0.95 + 0.12 * pulse, 1);
      slot.wHolder.position.y = 0.36 + 0.08 * Math.sin(nowSec * 3.8 + i);
      slot.wHolder.rotation.y = nowSec * 1.4 + i;
      slot.meshes[0].visible = wIdx === 0;
      slot.meshes[1].visible = wIdx === 1;
      slot.meshes[2].visible = wIdx === 2;
      slot.tagMat.map = dropTagTex[wIdx];
    }
    for (let i = dropUsed; i < MAX_DROPS; i++) {
      dropPool[i].root.visible = false;
    }

    // 9. 16 Crisp Holographic 3D JEPA / MEM Belief Ghosts (with smart overlap suppression)
    const ghosts = frame.ghosts || [];
    let ghostUsed = 0;
    if (showGhosts) {
      for (let i = 0; i < ghosts.length && ghostUsed < MAX_GHOSTS; i++) {
        const gh = ghosts[i];
        if (viewMode === 'blue' && gh.observer_team === 1) continue;
        if (viewMode === 'red' && gh.observer_team === 0) continue;

        const isJepa = gh.source === 'jepa';
        let suppress = false;
        if (viewMode === 'xray') {
          if (!isJepa && gh.overlap_body) {
            suppress = true;
          } else {
            const threshSq = isJepa ? (1.1 * 1.1) : (2.2 * 2.2);
            for (let j = 0; j < nAgents; j++) {
              const ag = agents[j];
              if (!ag.alive || ag.downed || ag.team !== gh.team) continue;
              const dx = gh.x - ag.x;
              const dy = gh.y - ag.y;
              if (dx * dx + dy * dy <= threshSq) {
                suppress = true;
                break;
              }
            }
          }
        } else if (curHonestTeam >= 0) {
          if (gh.visible_to_observer) {
            suppress = true;
          } else {
            const threshSq = 1.6 * 1.6;
            for (let j = 0; j < nAgents; j++) {
              const ag = agents[j];
              if (!ag.alive || ag.downed || ag.team === curHonestTeam) continue;
              const dx = gh.x - ag.x;
              const dy = gh.y - ag.y;
              if (dx * dx + dy * dy <= threshSq && isVisibleInView(ag.x, ag.y, ag.team)) {
                suppress = true;
                break;
              }
            }
          }
        }
        if (suppress) continue;

        const slot = ghostPool[ghostUsed++];
        const conf = clamp(gh.conf || 0.5, 0.1, 1.0);
        const isBlueTarget = gh.team === 0;
        slot.root.visible = true;
        slot.root.position.set(gh.x, 0, gh.y);

        if (isJepa) {
          const jepaHex = isBlueTarget ? 0x38bdf8 : 0xfb7185;
          const pulse = 0.88 + 0.12 * Math.sin(nowSec * 5 + i);
          const bob = 0.055 * Math.sin(nowSec * 3.5 + i);
          slot.edgeMat.color.setHex(jepaHex);
          slot.edgeMat.opacity = (0.50 + 0.36 * conf) * pulse;
          slot.coreMat.color.setHex(jepaHex);
          slot.coreMat.opacity = 0.14 * conf;
          slot.torso.position.y = 0.65 + bob;
          slot.core.position.y = 0.65 + bob;
          slot.head.position.y = 1.22 + bob;
          slot.hexRing.visible = true;
          slot.bracket.visible = false;
          slot.hexRingMat.color.setHex(jepaHex);
          slot.hexRingMat.opacity = 0.72 * conf;
          slot.hexRing.position.y = 0.08 + 0.02 * Math.sin(nowSec * 3.5 + i);
          slot.hexRing.rotation.z = -nowSec * 1.4;
        } else {
          const memHex = isBlueTarget ? 0x67e8f9 : 0xfda4af;
          slot.edgeMat.color.setHex(memHex);
          slot.edgeMat.opacity = 0.38 * conf;
          slot.coreMat.color.setHex(memHex);
          slot.coreMat.opacity = 0.08 * conf;
          slot.torso.position.y = 0.65;
          slot.core.position.y = 0.65;
          slot.head.position.y = 1.22;
          slot.hexRing.visible = false;
          slot.bracket.visible = true;
          slot.bracketMat.color.setHex(memHex);
          slot.bracketMat.opacity = 0.38 * conf;
        }

        const pct = Math.round(conf * 100);
        const srcTag = isJepa ? 'JEPA' : 'MEM';
        const key = `${srcTag}|${pct}|${isBlueTarget ? 0 : 1}`;
        if (key !== slot.lastKey) {
          slot.lastKey = key;
          const g = slot.tagCtx;
          g.clearRect(0, 0, 128, 36);
          g.fillStyle = isJepa ? 'rgba(6, 10, 18, 0.86)' : 'rgba(6, 10, 18, 0.72)';
          g.fillRect(8, 4, 112, 28);
          g.strokeStyle = isJepa
            ? (isBlueTarget ? '#38bdf8' : '#fb7185')
            : (isBlueTarget ? 'rgba(103, 232, 249, 0.65)' : 'rgba(253, 164, 175, 0.65)');
          g.lineWidth = 1.6;
          g.strokeRect(8, 4, 112, 28);
          g.fillStyle = isJepa
            ? (isBlueTarget ? '#7dd3fc' : '#fda4af')
            : (isBlueTarget ? '#a5f3fc' : '#fecdd3');
          g.font = '800 15px ui-monospace, Menlo, monospace';
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(`${srcTag} ${pct}%`, 64, 19);
          slot.tagTex.needsUpdate = true;
        }
      }
    }
    for (let i = ghostUsed; i < MAX_GHOSTS; i++) {
      ghostPool[i].root.visible = false;
    }

    // 9b. 6 Pooled Tactical Radio Callout Bubbles (Strict Team-Encrypted Honest-View Filter)
    let radioUsed = 0;
    const radioCallouts = frame.radio_callouts;
    if (showRadio && Array.isArray(radioCallouts) && radioCallouts.length > 0) {
      const radioAllowedTeam = (humanActive || viewMode === 'blue') ? 0 : (viewMode === 'red' ? 1 : -1);
      for (let i = 0; i < radioCallouts.length && radioUsed < MAX_RADIO_BUBBLES; i++) {
        const c = radioCallouts[i];
        if (!c || !(c.ttl > 0)) continue;
        if (radioAllowedTeam >= 0 && c.team !== radioAllowedTeam) continue;
        const aid = c.agent_id;
        const ag = (aid >= 0 && aid < 32) ? agentByIdSlot[aid] : null;
        if (!ag || !ag.alive || ag.downed) continue;
        if (!isVisibleInView(ag.x, ag.y, ag.team)) continue;

        const rig = rigByIdSlot[aid];
        const slot = radioBubblePool[radioUsed++];
        const label = (c.label !== undefined && c.label !== null && String(c.label).trim())
          ? String(c.label).trim()
          : (`C${c.code ?? 0}`);
        const emergent = Boolean(c.emergent);
        const category = c.category || (emergent ? 'emergent' : 'move');
        redrawRadioBubble(slot, c.team || 0, label, category, emergent);

        const yPos = (rig && rig.hudSprite) ? (rig.hudSprite.position.y + 1.25) : 3.0;
        slot.sprite.position.set(ag.x, yPos, ag.y);
        slot.mat.opacity = Math.max(0, Math.min(1, c.ttl / 8));
        slot.sprite.visible = true;
      }
    }
    for (let i = radioUsed; i < MAX_RADIO_BUBBLES; i++) {
      radioBubblePool[i].sprite.visible = false;
    }

    // 10. Human Aim Laser + Ground Dispersion Wedge + Reticle
    if (humanActive && typeof st.mouseWorldX === 'number' && typeof st.mouseWorldY === 'number') {
      humanGroup.visible = true;
      const mx = clamp(st.mouseWorldX, 0, curMapW);
      const mz = clamp(st.mouseWorldY, 0, curMapH);
      reticleGroup.position.set(mx, 0.09, mz);
      reticleGroup.rotation.y = nowSec * 0.9;

      if (humanAgent && humanAgent.alive) {
        const dx = mx - humanAgent.x;
        const dz = mz - humanAgent.y;
        const dist = Math.hypot(dx, dz);
        if (dist > 0.2) {
          humanLaser.visible = true;
          humanLaser.position.set((humanAgent.x + mx) * 0.5, 0.85, (humanAgent.y + mz) * 0.5);
          _v0.set(dx / dist, 0, dz / dist);
          _q0.setFromUnitVectors(_xAxis, _v0);
          humanLaser.quaternion.copy(_q0);
          humanLaser.scale.set(dist, 1, 1);

          const sp = clamp(humanAgent.spread_rad ?? 0.045, 0.008, 0.45);
          const aimAng = Math.atan2(dz, dx);
          const wLen = Math.min(dist, 8.0);
          humanWedgePos[0] = humanAgent.x; humanWedgePos[1] = 0.06; humanWedgePos[2] = humanAgent.y;
          humanWedgePos[3] = humanAgent.x + Math.cos(aimAng - sp) * wLen;
          humanWedgePos[4] = 0.06;
          humanWedgePos[5] = humanAgent.y + Math.sin(aimAng - sp) * wLen;
          humanWedgePos[6] = humanAgent.x + Math.cos(aimAng + sp) * wLen;
          humanWedgePos[7] = 0.06;
          humanWedgePos[8] = humanAgent.y + Math.sin(aimAng + sp) * wLen;
          humanWedgeGeom.attributes.position.needsUpdate = true;
          humanWedgeMat.color.setHex(sp < TIGHT_SPREAD_RAD ? 0x34d399 : sp < 0.09 ? 0x38bdf8 : 0xf59e0b);
          humanWedge.visible = true;
        } else {
          humanLaser.visible = false;
          humanWedge.visible = false;
        }
      } else {
        humanLaser.visible = false;
        humanWedge.visible = false;
      }
    } else {
      humanGroup.visible = false;
    }

    // 11. Animate 64 Pooled Wood Splinters (gravity + bounce + spin)
    let splinterDirty = false;
    for (let i = 0; i < MAX_SPLINTERS; i++) {
      const s = splinters[i];
      if (!s.active) continue;
      splinterDirty = true;
      s.age += dt;
      if (s.age >= s.dur) {
        s.active = false;
        _dummy.position.set(0, -50, 0);
        _dummy.scale.set(0, 0, 0);
        _dummy.updateMatrix();
        splinterMesh.setMatrixAt(i, _dummy.matrix);
        continue;
      }
      s.vy -= 18.0 * dt;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.z += s.vz * dt;
      if (s.y < 0.04) {
        s.y = 0.04;
        s.vy = -s.vy * 0.42;
        s.vx *= 0.72;
        s.vz *= 0.72;
        s.vrx *= 0.65;
        s.vry *= 0.65;
        s.vrz *= 0.65;
      }
      s.rx += s.vrx * dt;
      s.ry += s.vry * dt;
      s.rz += s.vrz * dt;
      const fade = s.age > s.dur * 0.7 ? (1 - s.age / s.dur) / 0.3 : 1.0;
      _dummy.position.set(s.x, s.y, s.z);
      _dummy.rotation.set(s.rx, s.ry, s.rz);
      _dummy.scale.set(s.sx * fade, s.sy * fade, s.sz * fade);
      _dummy.updateMatrix();
      splinterMesh.setMatrixAt(i, _dummy.matrix);
    }
    if (splinterDirty) splinterMesh.instanceMatrix.needsUpdate = true;

    // 12. Animate 48 Pooled Sparks
    let sparkDirty = false;
    for (let i = 0; i < MAX_SPARKS; i++) {
      const s = sparks[i];
      if (!s.active) continue;
      sparkDirty = true;
      s.age += dt;
      if (s.age >= s.dur) {
        s.active = false;
        _dummy.position.set(0, -50, 0);
        _dummy.scale.set(0, 0, 0);
        _dummy.updateMatrix();
        sparkMesh.setMatrixAt(i, _dummy.matrix);
        continue;
      }
      s.vy -= 14.0 * dt;
      s.x += s.vx * dt;
      s.y = Math.max(0.05, s.y + s.vy * dt);
      s.z += s.vz * dt;
      s.vx *= 0.94;
      s.vz *= 0.94;
      const fade = clamp(1 - s.age / s.dur, 0, 1);
      _dummy.position.set(s.x, s.y, s.z);
      _dummy.rotation.set(0, -Math.atan2(s.vz, s.vx), 0);
      _dummy.scale.set(fade * 1.2, fade, fade);
      _dummy.updateMatrix();
      sparkMesh.setMatrixAt(i, _dummy.matrix);
    }
    if (sparkDirty) sparkMesh.instanceMatrix.needsUpdate = true;

    // 13. Animate 12 Event Expanding Floor Pulse Rings
    for (let i = 0; i < MAX_PULSE_RINGS; i++) {
      const pr = pulseRingPool[i];
      if (!pr.active) continue;
      const p = (nowSec - pr.born) / pr.dur;
      if (p >= 1) {
        pr.active = false;
        pr.mesh.visible = false;
      } else {
        const ease = 1 - Math.pow(1 - p, 2);
        const r = pr.rStart + (pr.rEnd - pr.rStart) * ease;
        pr.mesh.scale.set(r, r, 1);
        pr.mat.opacity = (1 - p) * pr.maxOpacity;
      }
    }

    // 14. Render Live Snapshot Acoustic Sound Rings (capped to top 6 by ttl, clamped radius, arena-clipped) & Tactical Pings
    let fRingUsed = 0;
    const sounds = st.showSoundRings === false ? [] : (frame.sounds || []);
    let topSoundCount = 0;
    for (let i = 0; i < sounds.length; i++) {
      const ttl = sounds[i].ttl || 1;
      if (topSoundCount < MAX_SOUND_RINGS) {
        topSoundIdx[topSoundCount] = i;
        topSoundTtl[topSoundCount] = ttl;
        topSoundCount++;
      } else {
        let minSlot = 0;
        for (let k = 1; k < MAX_SOUND_RINGS; k++) {
          if (topSoundTtl[k] < topSoundTtl[minSlot]) minSlot = k;
        }
        if (ttl > topSoundTtl[minSlot]) {
          topSoundIdx[minSlot] = i;
          topSoundTtl[minSlot] = ttl;
        }
      }
    }
    for (let j = 0; j < topSoundCount && fRingUsed < MAX_FRAME_RINGS; j++) {
      const snd = sounds[topSoundIdx[j]];
      const slot = frameRingPool[fRingUsed++];
      const life = clamp((snd.ttl || 1) / 14, 0, 1);
      const visR = soundVisualRadius(snd.r || 4.0);
      const curR = visR * (0.28 + (1 - life) * 0.72);
      let hex = 0x38bdf8;
      if (snd.kind === 1) hex = 0xf97316;
      else if (snd.kind === 2) hex = 0xe2e8f0;
      else if (snd.kind === 3) hex = 0xfbbf24;
      else if (snd.kind === 4) hex = 0xd97706;
      else if (snd.kind === 5) hex = 0xf8fafc;
      slot.mat.color.setHex(hex);
      slot.mat.opacity = Math.pow(life, 1.4) * 0.44;
      slot.mesh.position.set(snd.x, 0.07, snd.y);
      slot.mesh.scale.set(curR, 1, curR);
      slot.mesh.visible = true;
    }
    const pings = frame.pings || [];
    for (let i = 0; i < pings.length && fRingUsed < MAX_FRAME_RINGS; i++) {
      const pg = pings[i];
      if (viewMode === 'blue' && pg.team !== 0) continue;
      if (viewMode === 'red' && pg.team !== 1) continue;
      const slot = frameRingPool[fRingUsed++];
      const pulse = (nowMs * 0.0025) % 1;
      const curR = 0.65 + pulse * 2.3;
      slot.mat.color.setHex(pg.team === 0 ? 0x38bdf8 : 0xfb7185);
      slot.mat.opacity = (1 - pulse) * 0.9;
      slot.mesh.position.set(pg.x, 0.075, pg.y);
      slot.mesh.scale.set(curR, 1, curR);
      slot.mesh.visible = true;
    }
    for (let i = fRingUsed; i < MAX_FRAME_RINGS; i++) {
      frameRingPool[i].mesh.visible = false;
    }

    // Final WebGL render pass + telemetry counter
    renderer.render(scene, camera);
    window.__dioramaFrames = (window.__dioramaFrames || 0) + 1;
  }

  function screenToWorld(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return { x: curMapW * 0.5, y: curMapH * 0.5 };
    }
    _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    _raycaster.setFromCamera(_ndc, camera);
    const hit = _raycaster.ray.intersectPlane(_aimPlane, _hitPt);
    if (!hit) {
      return { x: clamp(camTargetX, 0, curMapW), y: clamp(camTargetZ, 0, curMapH) };
    }
    return {
      x: clamp(_hitPt.x, 0, curMapW),
      y: clamp(_hitPt.z, 0, curMapH),
    };
  }

  function handleWheel(deltaY) {
    const clamped = clamp(Number(deltaY) || 0, -240, 240);
    const factor = Math.exp(-clamped * 0.0014);
    goalZoom = clamp(goalZoom * factor, 0.85, 2.5);
  }

  function panByScreenDelta(dx, dy) {
    followAgentId = null;
    const worldW = camera.right - camera.left;
    const worldH = camera.top - camera.bottom;
    const worldPerPxX = worldW / Math.max(1, viewWidth);
    const worldPerPxZ = (worldH / Math.max(1, viewHeight)) / SIN_PITCH;
    goalTargetX = clamp(goalTargetX - (Number(dx) || 0) * worldPerPxX, 10, curMapW - 10);
    goalTargetZ = clamp(goalTargetZ - (Number(dy) || 0) * worldPerPxZ, 10, curMapH - 10);
  }

  function resetCamera() {
    followAgentId = null;
    goalZoom = 1.0;
    goalTargetX = curMapW * 0.5;
    goalTargetZ = curMapH * 0.5;
  }

  function setFollowAgent(agentId, zoomOpt) {
    if (agentId === null || agentId === undefined) {
      followAgentId = null;
      return;
    }
    const numId = Number(agentId);
    if (Number.isNaN(numId)) {
      followAgentId = null;
      return;
    }
    followAgentId = numId;
    if (goalZoom < 1.25) {
      goalZoom = clamp(Number(zoomOpt) || 1.45, 1.0, 2.5);
    }
  }

  function getCameraState() {
    return {
      targetX: camTargetX,
      targetZ: camTargetZ,
      zoom: camZoom,
      goalZoom,
      followAgentId,
    };
  }

  function getCameraBounds() {
    const halfW = (camera.right - camera.left) * 0.5;
    const halfH = (camera.top - camera.bottom) * 0.5;
    const halfZ = halfH / SIN_PITCH;
    return {
      minX: clamp(camTargetX - halfW, 0, curMapW),
      maxX: clamp(camTargetX + halfW, 0, curMapW),
      minZ: clamp(camTargetZ - halfZ, 0, curMapH),
      maxZ: clamp(camTargetZ + halfZ, 0, curMapH),
      zoom: camZoom,
      followAgentId,
    };
  }

  function getStats() {
    return {
      isSwiftShader,
      drawCalls: renderer.info.render.calls,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearStaticMapMeshes();
    splinterMesh.dispose();
    sparkMesh.dispose();
    for (let i = 0; i < disposableGeoms.length; i++) {
      try { disposableGeoms[i].dispose(); } catch (_) {}
    }
    for (let i = 0; i < disposableMats.length; i++) {
      try { disposableMats[i].dispose(); } catch (_) {}
    }
    for (let i = 0; i < disposableTexs.length; i++) {
      try { disposableTexs[i].dispose(); } catch (_) {}
    }
    renderer.dispose();
  }

  // Initialize viewport size & camera matrix cleanly
  resize(viewWidth, viewHeight);

  return {
    resize,
    setMap,
    onEvent,
    render,
    screenToWorld,
    handleWheel,
    panByScreenDelta,
    resetCamera,
    setFollowAgent,
    getCameraState,
    getCameraBounds,
    syncDoorTiles,
    getStats,
    dispose,
  };
}
