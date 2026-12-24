/**
 * Environment bake: the tile height field, the single-sun shadow sampler and the
 * floor texture ("floor bake v2") of the 2.5D diorama.
 *
 * Everything here runs once per map (never per frame) and is deterministic: the
 * only randomness is makeRng(map_version). The height field built here is shared
 * with the wall mesher (env_walls.js) so that the geometry on screen and the
 * shadows baked into the floor can never disagree.
 *
 * Canvas convention: canvas x = sim x (east), canvas y = sim y (south), so the top
 * of the canvas is north. Baked shadows fall toward +x/+y (south-east), away from
 * SUN_DIR, exactly like the real-time key light.
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, SUN_DIR, makeRng } from './common.js?v=25';

export const TILE_WALL = 1;
export const TILE_THIN_COVER = 2;
export const TILE_SITE_A = 3;
export const TILE_SITE_B = 4;
export const TILE_SPAWN_BLUE = 5;
export const TILE_SPAWN_RED = 6;
export const TILE_LOW_COVER = 7;
export const TILE_DOOR = 8;

// Heights in metres (1 tile = 1 m).
export const WALL_H = 1.85;
export const BLOCK_H = 2.2; // solid wall blocks (2x2 or larger) read as small buildings
export const KERB_H = 0.5; // south perimeter row: cut down so it cannot hide play
export const THIN_H = 1.45;
export const LOW_H = 0.9;

// Baked shadow tint: what the cool sky fill leaves of the floor albedo where the
// sun is fully blocked.
const SHADOW_TINT = [0.36, 0.43, 0.56];

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function parseHexInt(val, fallbackInt) {
  if (typeof val === 'number' && Number.isFinite(val)) return val & 0xffffff;
  if (typeof val === 'string') {
    const m = val.trim().match(/^#([0-9a-f]{6})$/i);
    if (m) return parseInt(m[1], 16);
  }
  return fallbackInt;
}

export function resolveShadowTint(raw) {
  if (Array.isArray(raw) && raw.length >= 3) {
    const r = Number(raw[0]);
    const g = Number(raw[1]);
    const b = Number(raw[2]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [clamp(r, 0.12, 0.95), clamp(g, 0.12, 0.95), clamp(b, 0.12, 0.95)];
    }
  }
  return SHADOW_TINT;
}

function rgbOfHex(hex) {
  return [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];
}

function scaledRgba(rgb, mult, alpha = 1) {
  const r = clamp(Math.round(rgb[0] * mult), 0, 255);
  const g = clamp(Math.round(rgb[1] * mult), 0, 255);
  const b = clamp(Math.round(rgb[2] * mult), 0, 255);
  return `rgba(${r},${g},${b},${alpha})`;
}

export function cssHex(hex, alpha = 1) {
  const r = (hex >> 16) & 255;
  const g = (hex >> 8) & 255;
  const b = hex & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

/** Door leaf orientation: true when the wall runs east-west (leaf spans x). */
export function doorIsHorizontal(tiles, w, h, tx, ty) {
  const solid = (x, y) => x >= 0 && y >= 0 && x < w && y < h && (tiles[y * w + x] === TILE_WALL || tiles[y * w + x] === TILE_DOOR);
  const lr = solid(tx - 1, ty) || solid(tx + 1, ty);
  const ud = solid(tx, ty - 1) && solid(tx, ty + 1);
  return lr && !ud;
}

/**
 * Canonical row-major greedy pairing of adjacent same-orientation TILE_DOOR tiles.
 * Returns `{ bays, byTile }`:
 *   - `bays`: array of `{ paired, horiz, ax, ay, bx, by }` (`bx = by = -1` for lone doors)
 *   - `byTile`: Map from `ty * w + tx` -> `{ bay, slot }` (`slot` 0 for A, 1 for B)
 */
export function findDoorPairs(tiles, w, h) {
  const bays = [];
  const byTile = new Map();
  const claimed = new Uint8Array(w * h);
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      const idxA = ty * w + tx;
      if (tiles[idxA] !== TILE_DOOR || claimed[idxA]) continue;
      const horiz = doorIsHorizontal(tiles, w, h, tx, ty);
      if (
        horiz &&
        tx + 1 < w &&
        tiles[ty * w + (tx + 1)] === TILE_DOOR &&
        !claimed[ty * w + (tx + 1)] &&
        doorIsHorizontal(tiles, w, h, tx + 1, ty)
      ) {
        const idxB = ty * w + (tx + 1);
        const bay = { paired: true, horiz: true, ax: tx, ay: ty, bx: tx + 1, by: ty };
        claimed[idxA] = 1;
        claimed[idxB] = 1;
        bays.push(bay);
        byTile.set(idxA, { bay, slot: 0 });
        byTile.set(idxB, { bay, slot: 1 });
      } else if (
        !horiz &&
        ty + 1 < h &&
        tiles[(ty + 1) * w + tx] === TILE_DOOR &&
        !claimed[(ty + 1) * w + tx] &&
        !doorIsHorizontal(tiles, w, h, tx, ty + 1)
      ) {
        const idxB = (ty + 1) * w + tx;
        const bay = { paired: true, horiz: false, ax: tx, ay: ty, bx: tx, by: ty + 1 };
        claimed[idxA] = 1;
        claimed[idxB] = 1;
        bays.push(bay);
        byTile.set(idxA, { bay, slot: 0 });
        byTile.set(idxB, { bay, slot: 1 });
      } else {
        const bay = { paired: false, horiz, ax: tx, ay: ty, bx: -1, by: -1 };
        claimed[idxA] = 1;
        bays.push(bay);
        byTile.set(idxA, { bay, slot: 0 });
      }
    }
  }
  return { bays, byTile };
}

/**
 * Per-tile description of the static map shared by the mesher and the bake.
 *   wallH[i]  height of the wall on tile i (0 when the tile is not a wall)
 *   occH[i]   height of whatever blocks the sun on tile i (walls and cover; doors
 *             are 0 so that a breached door never leaves a ghost shadow)
 *   block[i]  1 when the wall tile belongs to a solid 2x2+ block (gets a roof)
 *   indoor[i] 1 when the floor tile is enclosed by walls and doors (a room)
 */
export function buildTileField(tiles, w, h) {
  const n = w * h;
  const wallH = new Float32Array(n);
  const occH = new Float32Array(n);
  const block = new Uint8Array(n);
  const indoor = new Uint8Array(n);
  const isWall = (x, y) => x >= 0 && y >= 0 && x < w && y < h && tiles[y * w + x] === TILE_WALL;

  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w; x++) {
      if (!isWall(x, y)) continue;
      // Member of any all-wall 2x2 square (the kerb row never counts).
      for (let oy = -1; oy <= 0 && !block[y * w + x]; oy++) {
        for (let ox = -1; ox <= 0; ox++) {
          const x0 = x + ox;
          const y0 = y + oy;
          if (y0 + 1 >= h - 1) continue;
          if (isWall(x0, y0) && isWall(x0 + 1, y0) && isWall(x0, y0 + 1) && isWall(x0 + 1, y0 + 1)) {
            block[y * w + x] = 1;
            break;
          }
        }
      }
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const t = tiles[i] || 0;
      if (t === TILE_WALL) {
        wallH[i] = y === h - 1 ? KERB_H : block[i] ? BLOCK_H : WALL_H;
        occH[i] = wallH[i];
      } else if (t === TILE_THIN_COVER) {
        occH[i] = THIN_H;
      } else if (t === TILE_LOW_COVER) {
        occH[i] = LOW_H;
      }
    }
  }

  // Indoor / outdoor: flood fill the walkable tiles; walls and doors separate
  // regions. The largest region is "outside", every other one is a room.
  const label = new Int32Array(n).fill(-1);
  const sizes = [];
  const stack = [];
  for (let s = 0; s < n; s++) {
    const ts = tiles[s] || 0;
    if (label[s] !== -1 || ts === TILE_WALL || ts === TILE_DOOR) continue;
    const id = sizes.length;
    let count = 0;
    label[s] = id;
    stack.push(s);
    while (stack.length) {
      const c = stack.pop();
      count++;
      const cx = c % w;
      const cy = (c / w) | 0;
      for (let d = 0; d < 4; d++) {
        const nx = cx + (d === 0 ? 1 : d === 1 ? -1 : 0);
        const ny = cy + (d === 2 ? 1 : d === 3 ? -1 : 0);
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny * w + nx;
        const tn = tiles[ni] || 0;
        if (label[ni] !== -1 || tn === TILE_WALL || tn === TILE_DOOR) continue;
        label[ni] = id;
        stack.push(ni);
      }
    }
    sizes.push(count);
  }
  let outside = 0;
  for (let i = 1; i < sizes.length; i++) if (sizes[i] > sizes[outside]) outside = i;
  for (let i = 0; i < n; i++) indoor[i] = label[i] >= 0 && label[i] !== outside ? 1 : 0;

  return { w, h, tiles, wallH, occH, block, indoor };
}

// ---- One sun. Horizontal unit vector toward the sun and height gained per metre.
const SUN_HLEN = Math.hypot(SUN_DIR.x, SUN_DIR.z);
const SUN_AZ = Math.atan2(SUN_DIR.z, SUN_DIR.x);
const SUN_ELEV = Math.atan2(SUN_DIR.y, SUN_HLEN);
// Area-light samples (azimuth offset, elevation offset) in radians: gives a
// penumbra that is tight at the foot of a wall and widens with distance.
const SUN_SAMPLES = [
  [0, 0], [0.075, 0], [-0.075, 0], [0, 0.06], [0, -0.06],
  [0.05, 0.045], [-0.05, 0.045], [0.05, -0.045], [-0.05, -0.045],
];
const SUN_RAYS = SUN_SAMPLES.map(([da, de]) => {
  const az = SUN_AZ + da;
  const dx = Math.cos(az);
  const dz = Math.sin(az);
  return {
    dx,
    dz,
    slope: Math.tan(SUN_ELEV + de),
    stepX: dx > 0 ? 1 : -1,
    stepZ: dz > 0 ? 1 : -1,
    invX: dx !== 0 ? 1 / Math.abs(dx) : Infinity,
    invZ: dz !== 0 ? 1 / Math.abs(dz) : Infinity,
  };
});

/**
 * Returns sunVis(x, z, y): fraction of the sun disc visible from a world point,
 * found by walking the tile grid toward the sun (exact DDA on the height field).
 * The tile containing the point never shadows itself.
 */
export function makeSunSampler(field) {
  const { w, h, occH } = field;
  let maxH = 0;
  for (let i = 0; i < occH.length; i++) if (occH[i] > maxH) maxH = occH[i];

  function blocked(x, z, y0, ray) {
    const slope = ray.slope;
    const maxT = (maxH - y0) / slope;
    if (maxT <= 0) return false;
    let tx = Math.floor(x);
    let tz = Math.floor(z);
    const stepX = ray.stepX;
    const stepZ = ray.stepZ;
    const invX = ray.invX;
    const invZ = ray.invZ;
    let tMaxX = (ray.dx > 0 ? tx + 1 - x : x - tx) * invX;
    let tMaxZ = (ray.dz > 0 ? tz + 1 - z : z - tz) * invZ;
    for (let guard = 0; guard < 16; guard++) {
      let t;
      if (tMaxX < tMaxZ) {
        t = tMaxX;
        tMaxX += invX;
        tx += stepX;
      } else {
        t = tMaxZ;
        tMaxZ += invZ;
        tz += stepZ;
      }
      if (t > maxT || tx < 0 || tz < 0 || tx >= w || tz >= h) return false;
      if (occH[tz * w + tx] > y0 + t * slope + 0.02) return true;
    }
    return false;
  }

  return function sunVis(x, z, y) {
    let hit = 0;
    for (let i = 0; i < SUN_RAYS.length; i++) if (blocked(x, z, y, SUN_RAYS[i])) hit++;
    return 1 - hit / SUN_RAYS.length;
  };
}

/** Linear-space multiplier for a prop whose top sees `vis` of the sun. */
export function shadowTintFor(vis, out) {
  out.setRGB(
    SHADOW_TINT[0] + (1 - SHADOW_TINT[0]) * vis,
    SHADOW_TINT[1] + (1 - SHADOW_TINT[1]) * vis,
    SHADOW_TINT[2] + (1 - SHADOW_TINT[2]) * vis,
  );
  return out;
}

// ---- Small image helpers ----------------------------------------------------

/** Periodic (tileable) multi-octave value noise normalized to [0, 1]. */
export function valueNoiseData(size, cells, rng, octaves = 3) {
  const acc = new Float32Array(size * size);
  const idx0 = new Int32Array(size);
  const idx1 = new Int32Array(size);
  const wArr = new Float32Array(size);
  let amp = 1;
  let total = 0;
  let n = cells;
  for (let o = 0; o < octaves; o++) {
    const grid = new Float32Array(n * n);
    for (let i = 0; i < grid.length; i++) grid[i] = rng();
    const scale = n / size;
    for (let k = 0; k < size; k++) {
      const f = k * scale;
      const k0 = Math.floor(f);
      const t = f - k0;
      idx0[k] = k0 % n;
      idx1[k] = (k0 + 1) % n;
      wArr[k] = t * t * (3 - 2 * t);
    }
    for (let y = 0, rowOut = 0; y < size; y++, rowOut += size) {
      const wy = wArr[y];
      const r0 = idx0[y] * n;
      const r1 = idx1[y] * n;
      for (let x = 0; x < size; x++) {
        const c0 = idx0[x];
        const c1 = idx1[x];
        const wx = wArr[x];
        const g00 = grid[r0 + c0];
        const g10 = grid[r1 + c0];
        const a = g00 + (grid[r0 + c1] - g00) * wx;
        const b = g10 + (grid[r1 + c1] - g10) * wx;
        acc[rowOut + x] += (a + (b - a) * wy) * amp;
      }
    }
    total += amp;
    amp *= 0.5;
    n *= 2;
  }
  const invTotal = 1 / total;
  for (let i = 0; i < acc.length; i++) acc[i] *= invTotal;
  return acc;
}

/** Periodic (tileable) multi-octave value noise as a greyscale canvas. */
export function valueNoiseCanvas(size, cells, rng, octaves = 3, lo = 0, hi = 255) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext('2d');
  const img = g.createImageData(size, size);
  const acc = valueNoiseData(size, cells, rng, octaves);
  const d = img.data;
  const span = hi - lo;
  for (let i = 0; i < acc.length; i++) {
    const v = lo + span * acc[i];
    const o = i * 4;
    d[o] = v;
    d[o + 1] = v;
    d[o + 2] = v;
    d[o + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c;
}

/** White-noise speckle canvas (greyscale around mid grey, for 'overlay'). */
export function speckleCanvas(size, rng, spread = 70) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext('2d');
  const img = g.createImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    const r = rng();
    // Mostly quiet, with a few darker pits and lighter aggregate grains.
    let v = 128 + (rng() - 0.5) * spread * 0.5;
    if (r > 0.965) v = 128 + spread;
    else if (r < 0.05) v = 128 - spread;
    img.data[i * 4] = v;
    img.data[i * 4 + 1] = v;
    img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c;
}

function boxBlur(src, w, h, radius, passes) {
  let a = src;
  let b = new Float32Array(src.length);
  const r = Math.max(1, Math.round(radius));
  const norm = 1 / (2 * r + 1);
  for (let p = 0; p < passes; p++) {
    // Horizontal (edges clamp).
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += a[row + clamp(k, 0, w - 1)];
      for (let x = 0; x < w; x++) {
        b[row + x] = sum * norm;
        sum += a[row + Math.min(w - 1, x + r + 1)] - a[row + Math.max(0, x - r)];
      }
    }
    // Vertical.
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += b[clamp(k, 0, h - 1) * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = sum * norm;
        sum += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x];
      }
    }
  }
  return a;
}

/**
 * Light map (sun shadow x ambient occlusion) as a canvas of `res` texels per side.
 * It is multiplied onto the albedo, upscaled with smoothing.
 */
function bakeLightCanvas(field, sunVis, res, shadowTint = SHADOW_TINT) {
  const { w, h, occH, tiles } = field;
  const perTile = res / w;
  const n = res * res;
  const vis = new Float32Array(n).fill(1);
  const occ = new Float32Array(n);
  const st = resolveShadowTint(shadowTint);

  // Tiles that can possibly be in shadow: an occluder within reach toward the sun.
  const reach = 4;
  const maybe = new Uint8Array(w * h);
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      let any = false;
      for (let oy = -reach; oy <= 1 && !any; oy++) {
        for (let ox = -reach; ox <= 1; ox++) {
          const x = tx + ox;
          const y = ty + oy;
          if (x >= 0 && y >= 0 && x < w && y < h && occH[y * w + x] > 0) {
            any = true;
            break;
          }
        }
      }
      maybe[ty * w + tx] = any ? 1 : 0;
    }
  }

  const resH = Math.round(h * perTile);
  for (let py = 0; py < resH; py++) {
    const z = (py + 0.5) / perTile;
    const ty = Math.min(h - 1, Math.floor(z));
    for (let px = 0; px < res; px++) {
      const x = (px + 0.5) / perTile;
      const tx = Math.min(w - 1, Math.floor(x));
      const ti = ty * w + tx;
      const i = py * res + px;
      const oh = occH[ti];
      if (oh > 0) {
        occ[i] = oh >= THIN_H ? 1 : 0.8;
        vis[i] = oh >= KERB_H + 0.01 && oh < THIN_H ? 0.45 : 0.2;
        continue;
      }
      if (tiles[ti] === TILE_DOOR) occ[i] = 0.4; // jambs + threshold: contact AO only
      if (maybe[ti]) vis[i] = sunVis(x, z, 0);
    }
  }

  const contact = boxBlur(Float32Array.from(occ), res, res, perTile * 0.2, 2);
  const wide = boxBlur(occ, res, res, perTile * 1.15, 2);

  const c = document.createElement('canvas');
  c.width = res;
  c.height = res;
  const g = c.getContext('2d');
  const img = g.createImageData(res, res);
  for (let i = 0; i < n; i++) {
    const ao = (1 - 0.62 * Math.min(1, contact[i] * 1.25)) * (1 - 0.42 * wide[i]);
    const v = vis[i];
    img.data[i * 4] = 255 * ao * (st[0] + (1 - st[0]) * v);
    img.data[i * 4 + 1] = 255 * ao * (st[1] + (1 - st[1]) * v);
    img.data[i * 4 + 2] = 255 * ao * (st[2] + (1 - st[2]) * v);
    img.data[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c;
}

// ---- Callout placement (open floor, no overlap with walls or each other) -----
function placeCallouts(field, specs, measure, sunVis, maxRadius = Infinity) {
  const { w: mapW, h: mapH, tiles } = field;
  const isBlockedTile = (tx, ty) => {
    if (tx < 2 || ty < 2 || tx >= mapW - 2 || ty >= mapH - 2) return true;
    const t = tiles[ty * mapW + tx] || 0;
    if (t === TILE_WALL || t === TILE_THIN_COVER || t === TILE_LOW_COVER || t === TILE_DOOR ||
      t === TILE_SITE_A || t === TILE_SITE_B || t === TILE_SPAWN_BLUE || t === TILE_SPAWN_RED) return true;
    // The camera looks from the south: a wall hides the two floor tiles north of it.
    for (let k = 1; k <= 2; k++) {
      const s = tiles[(ty + k) * mapW + tx] || 0;
      if (s === TILE_WALL || s === TILE_DOOR || s === TILE_THIN_COVER) return true;
    }
    return false;
  };
  const hasSun = typeof sunVis === 'function';
  const placed = [];
  for (let i = 0; i < specs.length; i++) {
    const co = specs[i];
    const halfW = measure(co.label) * 0.5 + 0.6;
    const halfH = 1.0;
    const sampleSpan = halfW * 0.6;
    let bestX = co.x;
    let bestY = co.y;
    let bestScore = -Infinity;
    let found = false;
    let validCount = 0;
    for (let step = 0; step < 120 && validCount < 16; step++) {
      const r = step === 0 ? 0 : 0.55 + step * 0.12;
      if (r > maxRadius) break;
      const ang = step * 0.85;
      const cx = clamp(co.x + Math.cos(ang) * r, halfW + 2, mapW - halfW - 2);
      const cy = clamp(co.y + Math.sin(ang) * r, halfH + 2, mapH - halfH - 2);
      let bad = false;
      for (let j = 0; j < placed.length && !bad; j++) {
        const b = placed[j];
        bad = Math.abs(cx - b.x) < halfW + b.hw + 1.5 && Math.abs(cy - b.y) < halfH + b.hh + 2.4;
      }
      for (let ty = Math.floor(cy - halfH); ty <= Math.ceil(cy + halfH) && !bad; ty++) {
        for (let tx = Math.floor(cx - halfW); tx <= Math.ceil(cx + halfW); tx++) {
          if (isBlockedTile(tx, ty)) {
            bad = true;
            break;
          }
        }
      }
      if (!bad) {
        const sunScore = hasSun
          ? (sunVis(cx - sampleSpan, cy, 0.05) + sunVis(cx, cy, 0.05) + sunVis(cx + sampleSpan, cy, 0.05)) / 3
          : 1;
        const dist = Math.hypot(cx - co.x, cy - co.y);
        const score = sunScore * 2.2 - dist * 1.4;
        validCount++;
        if (score > bestScore) {
          bestScore = score;
          bestX = cx;
          bestY = cy;
          found = true;
        }
      }
    }
    if (!found) continue; // a stencil that would run under a wall is worse than none
    placed.push({ x: bestX, y: bestY, hw: halfW, hh: halfH, label: co.label });
  }
  return placed;
}

function roundedRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawOutdoorStylePattern(g, style, size, mapW, mapH, tp, outRgb, rng, accentHex) {
  // Base fill
  g.fillStyle = scaledRgba(outRgb, 1.0, 1);
  g.fillRect(0, 0, size, size);

  if (style === 'cobble') {
    // Interlocking staggered cobblestone pavers with mortar beds and warm/cool variation
    const tileC = document.createElement('canvas');
    const P = Math.max(64, Math.min(128, Math.round(tp * 2)));
    tileC.width = P;
    tileC.height = P;
    const tg = tileC.getContext('2d');
    // Recessed mortar bed
    tg.fillStyle = scaledRgba(outRgb, 0.56, 1);
    tg.fillRect(0, 0, P, P);
    const rows = 4;
    const cols = 4;
    const rw = P / cols;
    const rh = P / rows;
    const gap = Math.max(1.2, P * 0.032);
    for (let ry = 0; ry < rows; ry++) {
      const off = (ry & 1) ? rw * 0.5 : 0;
      for (let rx = -1; rx <= cols; rx++) {
        const px = rx * rw + off + gap * 0.5;
        const py = ry * rh + gap * 0.5;
        const sw = rw - gap;
        const sh = rh - gap;
        const tone = 0.86 + rng() * 0.28;
        const warmShift = (rng() - 0.5) * 14;
        const r = clamp(Math.round(outRgb[0] * tone + warmShift), 0, 255);
        const gr = clamp(Math.round(outRgb[1] * tone + warmShift * 0.4), 0, 255);
        const b = clamp(Math.round(outRgb[2] * tone - warmShift * 0.6), 0, 255);
        const rad = Math.min(sw, sh) * 0.24;
        tg.fillStyle = `rgb(${r},${gr},${b})`;
        roundedRectPath(tg, px, py, sw, sh, rad);
        tg.fill();
        // Top-left bevel catchlight
        tg.strokeStyle = 'rgba(255,248,236,0.11)';
        tg.lineWidth = Math.max(0.8, gap * 0.55);
        roundedRectPath(tg, px + 0.5, py + 0.5, sw - 1, sh - 1, rad);
        tg.stroke();
      }
    }
    const pat = g.createPattern(tileC, 'repeat');
    if (pat) {
      g.fillStyle = pat;
      g.fillRect(0, 0, size, size);
    }
    return;
  }

  if (style === 'sandstone') {
    // Dressed desert sandstone flagstones with windblown sand drift streaks
    const SLAB = 2;
    for (let sy = 0; sy < mapH; sy += SLAB) {
      for (let sx = 0; sx < mapW; sx += SLAB) {
        const shift = (sy & 2) ? 0.5 : 0;
        const x0 = (sx + shift) * tp;
        const y0 = sy * tp;
        const r = rng();
        const mult = 0.90 + r * 0.20;
        g.fillStyle = scaledRgba(outRgb, mult, 1);
        g.fillRect(x0 - (shift ? tp : 0), y0, (SLAB + (shift ? 1 : 0)) * tp, SLAB * tp);
      }
    }
    // Subtle bevelled sandstone slab seams
    g.strokeStyle = scaledRgba(outRgb, 0.58, 0.52);
    g.lineWidth = Math.max(1, tp * 0.045);
    g.beginPath();
    for (let sy = 0; sy <= mapH; sy += 2) {
      const y = sy * tp;
      g.moveTo(0, y); g.lineTo(size, y);
    }
    for (let sy = 0; sy < mapH; sy += 2) {
      const off = (sy & 2) ? tp : 0;
      for (let sx = 0; sx <= mapW; sx += 2) {
        const x = sx * tp + off;
        g.moveTo(x, sy * tp); g.lineTo(x, (sy + 2) * tp);
      }
    }
    g.stroke();
    // Windblown sand drift streaks oriented NW->SE (matching sun/wind feel)
    const nDrifts = Math.min(72, Math.round(28 * (mapW * mapH) / 4096));
    for (let k = 0; k < nDrifts; k++) {
      const cx = rng() * size;
      const cy = rng() * size;
      const len = (3 + rng() * 9) * tp;
      const wid = (0.7 + rng() * 2.2) * tp;
      g.save();
      g.translate(cx, cy);
      g.rotate(0.28 + (rng() - 0.5) * 0.22);
      const sg = g.createRadialGradient(0, 0, wid * 0.05, 0, 0, len * 0.5);
      sg.addColorStop(0, 'rgba(232, 204, 152, 0.10)');
      sg.addColorStop(1, 'rgba(232, 204, 152, 0)');
      g.scale(1, wid / len);
      g.fillStyle = sg;
      g.beginPath();
      g.arc(0, 0, len * 0.5, 0, Math.PI * 2);
      g.fill();
      g.restore();
    }
    return;
  }

  if (style === 'office') {
    // Crisp polished travertine / architectural hall tile grid outdoors/corridors
    const tileC = document.createElement('canvas');
    const P = Math.max(64, Math.min(128, Math.round(tp * 2)));
    tileC.width = P;
    tileC.height = P;
    const tg = tileC.getContext('2d');
    const half = P * 0.5;
    tg.fillStyle = scaledRgba(outRgb, 1.0, 1);
    tg.fillRect(0, 0, P, P);
    // Subtle checkerboard value shift
    tg.fillStyle = scaledRgba(outRgb, 1.09, 1);
    tg.fillRect(0, 0, half, half);
    tg.fillRect(half, half, half, half);
    tg.fillStyle = scaledRgba(outRgb, 0.94, 1);
    tg.fillRect(half, 0, half, half);
    tg.fillRect(0, half, half, half);
    // Faint mineral sheen lines
    tg.strokeStyle = 'rgba(255,255,255,0.035)';
    tg.lineWidth = 1;
    for (let k = 0; k < 8; k++) {
      const y = (k / 8) * P;
      tg.beginPath(); tg.moveTo(0, y); tg.lineTo(P, y + 6); tg.stroke();
    }
    // Crisp grout seams
    tg.strokeStyle = scaledRgba(outRgb, 0.55, 0.58);
    tg.lineWidth = Math.max(1, P * 0.018);
    tg.strokeRect(0.5, 0.5, half - 1, half - 1);
    tg.strokeRect(half + 0.5, 0.5, half - 1, half - 1);
    tg.strokeRect(0.5, half + 0.5, half - 1, half - 1);
    tg.strokeRect(half + 0.5, half + 0.5, half - 1, half - 1);
    const pat = g.createPattern(tileC, 'repeat');
    if (pat) {
      g.fillStyle = pat;
      g.fillRect(0, 0, size, size);
    }
    return;
  }

  if (style === 'marble') {
    // Large dark-slate/charcoal veined marble slabs with champagne/brass hairline inlays
    const SLAB = 4;
    for (let sy = 0; sy < mapH; sy += SLAB) {
      for (let sx = 0; sx < mapW; sx += SLAB) {
        const mult = 0.90 + rng() * 0.18;
        g.fillStyle = scaledRgba(outRgb, mult, 1);
        g.fillRect(sx * tp, sy * tp, SLAB * tp, SLAB * tp);
      }
    }
    // Subtle diagonal mineral veins
    const nVeins = Math.min(110, Math.round(42 * (mapW * mapH) / 4096));
    g.save();
    for (let k = 0; k < nVeins; k++) {
      let cx = rng() * size;
      let cy = rng() * size;
      let ang = 0.65 + (rng() - 0.5) * 0.7;
      g.strokeStyle = rng() > 0.35 ? 'rgba(226, 224, 218, 0.065)' : 'rgba(202, 176, 128, 0.05)';
      g.lineWidth = Math.max(0.8, tp * (0.025 + rng() * 0.06));
      g.beginPath();
      g.moveTo(cx, cy);
      const segs = 4 + Math.floor(rng() * 5);
      for (let s = 0; s < segs; s++) {
        ang += (rng() - 0.5) * 0.6;
        cx += Math.cos(ang) * tp * (0.7 + rng() * 1.4);
        cy += Math.sin(ang) * tp * (0.7 + rng() * 1.4);
        g.lineTo(cx, cy);
      }
      g.stroke();
    }
    g.restore();
    // Hairline brass / champagne slab inlays
    g.strokeStyle = 'rgba(204, 176, 118, 0.22)';
    g.lineWidth = Math.max(1, tp * 0.032);
    g.beginPath();
    for (let sy = 0; sy <= mapH; sy += SLAB) {
      const y = sy * tp + 0.5;
      g.moveTo(0, y); g.lineTo(size, y);
    }
    for (let sx = 0; sx <= mapW; sx += SLAB) {
      const x = sx * tp + 0.5;
      g.moveTo(x, 0); g.lineTo(x, size);
    }
    g.stroke();
    return;
  }

  if (style === 'steel') {
    // Modular industrial steel deck plates with rivets and subtle grating cross-hatch
    const tileC = document.createElement('canvas');
    const P = Math.max(64, Math.min(128, Math.round(tp * 2)));
    tileC.width = P;
    tileC.height = P;
    const tg = tileC.getContext('2d');
    tg.fillStyle = scaledRgba(outRgb, 1.0, 1);
    tg.fillRect(0, 0, P, P);
    // Faint diamond-plate / grating ticks
    tg.fillStyle = 'rgba(220,232,246,0.06)';
    const step = P / 8;
    for (let ry = 0; ry < 8; ry++) {
      for (let rx = 0; rx < 8; rx++) {
        const cx = (rx + 0.5) * step;
        const cy = (ry + 0.5) * step;
        tg.save();
        tg.translate(cx, cy);
        tg.rotate(((rx + ry) & 1) ? 0.785 : -0.785);
        tg.fillRect(-step * 0.24, -Math.max(0.8, step * 0.08), step * 0.48, Math.max(1.2, step * 0.16));
        tg.restore();
      }
    }
    // Plate seam & bevel
    tg.strokeStyle = 'rgba(0,0,0,0.48)';
    tg.lineWidth = Math.max(1.2, P * 0.025);
    tg.strokeRect(0.5, 0.5, P - 1, P - 1);
    tg.strokeStyle = 'rgba(210,224,240,0.12)';
    tg.lineWidth = 1;
    tg.strokeRect(2.5, 2.5, P - 5, P - 5);
    // Corner rivets
    const rivOff = P * 0.09;
    const rivR = Math.max(1.0, P * 0.022);
    tg.fillStyle = 'rgba(218,228,242,0.28)';
    for (const [rx, ry] of [[rivOff, rivOff], [P - rivOff, rivOff], [rivOff, P - rivOff], [P - rivOff, P - rivOff]]) {
      tg.beginPath(); tg.arc(rx, ry, rivR, 0, Math.PI * 2); tg.fill();
    }
    const pat = g.createPattern(tileC, 'repeat');
    if (pat) {
      g.fillStyle = pat;
      g.fillRect(0, 0, size, size);
    }
    // Subtle painted safety accent stripe border along 8m bays
    if (accentHex !== undefined) {
      g.strokeStyle = cssHex(accentHex, 0.08);
      g.lineWidth = Math.max(1, tp * 0.06);
      g.beginPath();
      for (let sx = 8; sx < mapW; sx += 8) {
        const x = sx * tp;
        g.moveTo(x, 0); g.lineTo(x, size);
      }
      g.stroke();
    }
    return;
  }

  if (style === 'moss') {
    // Ancient weathered limestone blocks with soft mossy mortar veins & lichen patches
    const tileC = document.createElement('canvas');
    const P = Math.max(64, Math.min(128, Math.round(tp * 2)));
    tileC.width = P;
    tileC.height = P;
    const tg = tileC.getContext('2d');
    // Mossy mortar base
    tg.fillStyle = 'rgba(38, 56, 36, 1)';
    tg.fillRect(0, 0, P, P);
    const gap = Math.max(1.6, P * 0.042);
    const blocks = [
      [0, 0, 0.56, 0.48], [0.56, 0, 0.44, 0.48],
      [0, 0.48, 0.38, 0.52], [0.38, 0.48, 0.62, 0.52],
    ];
    for (const [bx, by, bw, bh] of blocks) {
      const tone = 0.88 + rng() * 0.24;
      tg.fillStyle = scaledRgba(outRgb, tone, 1);
      roundedRectPath(tg, bx * P + gap * 0.5, by * P + gap * 0.5, bw * P - gap, bh * P - gap, gap * 0.9);
      tg.fill();
      // Subtle top edge lichen tint
      tg.strokeStyle = 'rgba(130, 168, 118, 0.14)';
      tg.lineWidth = Math.max(1, gap * 0.45);
      tg.stroke();
    }
    const pat = g.createPattern(tileC, 'repeat');
    if (pat) {
      g.fillStyle = pat;
      g.fillRect(0, 0, size, size);
    }
    // Organic moss/lichen patches across the yard
    const nMoss = Math.min(90, Math.round(34 * (mapW * mapH) / 4096));
    for (let k = 0; k < nMoss; k++) {
      const cx = rng() * size;
      const cy = rng() * size;
      const rad = (0.7 + rng() * 2.1) * tp;
      const mg = g.createRadialGradient(cx, cy, rad * 0.1, cx, cy, rad);
      mg.addColorStop(0, 'rgba(54, 88, 52, 0.22)');
      mg.addColorStop(1, 'rgba(54, 88, 52, 0)');
      g.fillStyle = mg;
      g.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
    }
    return;
  }

  // Default: 'asphalt' — classic poured concrete slab variation
  const SLAB = 4;
  for (let sy = 0; sy < mapH; sy += SLAB) {
    for (let sx = 0; sx < mapW; sx += SLAB) {
      const r = rng();
      g.fillStyle = r > 0.5 ? `rgba(255,255,255,${(r - 0.5) * 0.05})` : `rgba(0,0,0,${(0.5 - r) * 0.13})`;
      g.fillRect(sx * tp, sy * tp, SLAB * tp, SLAB * tp);
    }
  }
}

function createIndoorPattern(style, tp, inRgb) {
  if (style === 'asphalt' || style === 'steel') return null;
  const P = Math.max(48, Math.min(96, Math.round(tp * 2)));
  const c = document.createElement('canvas');
  c.width = P;
  c.height = P;
  const tg = c.getContext('2d');
  tg.fillStyle = scaledRgba(inRgb, 1.0, 1);
  tg.fillRect(0, 0, P, P);

  if (style === 'cobble') {
    // Warm terracotta / herringbone flagstone tiles
    const half = P * 0.5;
    tg.fillStyle = scaledRgba(inRgb, 1.08, 1);
    tg.fillRect(0, 0, half, half * 0.5);
    tg.fillRect(half, half * 0.5, half, half * 0.5);
    tg.fillStyle = scaledRgba(inRgb, 0.90, 1);
    tg.fillRect(0, half, half * 0.5, half);
    tg.fillRect(half, half, half * 0.5, half);
    tg.strokeStyle = scaledRgba(inRgb, 0.50, 0.55);
    tg.lineWidth = Math.max(1, P * 0.024);
    tg.beginPath();
    tg.moveTo(0, half); tg.lineTo(P, half);
    tg.moveTo(half, 0); tg.lineTo(half, P);
    tg.moveTo(0, half * 0.5); tg.lineTo(half, half * 0.5);
    tg.moveTo(half, half * 1.5); tg.lineTo(P, half * 1.5);
    tg.stroke();
    return c;
  }
  if (style === 'sandstone') {
    // Warm lime-plaster courtyard tiles
    const half = P * 0.5;
    tg.strokeStyle = scaledRgba(inRgb, 0.62, 0.45);
    tg.lineWidth = Math.max(1, P * 0.022);
    tg.strokeRect(1, 1, half - 2, half - 2);
    tg.strokeRect(half + 1, 1, half - 2, half - 2);
    tg.strokeRect(1, half + 1, half - 2, half - 2);
    tg.strokeRect(half + 1, half + 1, half - 2, half - 2);
    return c;
  }
  if (style === 'office') {
    // Crisp woven carpet-tile checkerboard
    const half = P * 0.5;
    tg.fillStyle = scaledRgba(inRgb, 1.12, 1);
    tg.fillRect(0, 0, half, half);
    tg.fillRect(half, half, half, half);
    tg.fillStyle = scaledRgba(inRgb, 0.92, 1);
    tg.fillRect(half, 0, half, half);
    tg.fillRect(0, half, half, half);
    // Alternating weave lines
    tg.fillStyle = 'rgba(255,255,255,0.04)';
    for (let k = 2; k < half; k += 4) {
      tg.fillRect(0, k, half, 1);
      tg.fillRect(half + k, 0, 1, half);
      tg.fillRect(k, half, 1, half);
      tg.fillRect(half, half + k, half, 1);
    }
    tg.strokeStyle = 'rgba(0,0,0,0.22)';
    tg.lineWidth = 1;
    tg.beginPath();
    tg.moveTo(0, half); tg.lineTo(P, half);
    tg.moveTo(half, 0); tg.lineTo(half, P);
    tg.stroke();
    return c;
  }
  if (style === 'marble') {
    // High-contrast dark inlaid gallery marble with subtle brass corner diamond
    const half = P * 0.5;
    tg.strokeStyle = 'rgba(204, 176, 118, 0.28)';
    tg.lineWidth = 1.2;
    tg.strokeRect(0.5, 0.5, P - 1, P - 1);
    tg.fillStyle = 'rgba(204, 176, 118, 0.28)';
    tg.beginPath();
    tg.moveTo(half, half - 4); tg.lineTo(half + 4, half);
    tg.lineTo(half, half + 4); tg.lineTo(half - 4, half);
    tg.closePath();
    tg.fill();
    return c;
  }
  if (style === 'moss') {
    // Aged interior flagstone with subtle damp grout
    const half = P * 0.5;
    tg.strokeStyle = 'rgba(42, 62, 40, 0.45)';
    tg.lineWidth = Math.max(1.2, P * 0.025);
    tg.strokeRect(1, 1, P - 2, half - 2);
    tg.strokeRect(1, half + 1, half - 2, half - 2);
    tg.strokeRect(half + 1, half + 1, half - 2, half - 2);
    return c;
  }
  return null;
}

/**
 * Floor bake v2. Draws the complete floor albedo (themed procedural surface, zoning,
 * paint, baked sun shadows and AO) into `canvas` and returns it.
 *
 * opts: { size: texels per side, lightRes: 1024 | 512, paintYard }
 * paintYard(g, { field, tp, outRgb, seed }), when given, paints the whole outdoor ground instead of the
 * style's tile pattern (env_floor.js); rooms and markings stay the same.
 */
export function bakeFloor(canvas, mapPayload, field, sunVis, opts) {
  const { w: mapW, h: mapH, tiles, indoor } = field;
  const size = opts.size;
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  const tp = size / mapW;
  const areaScale = clamp((mapW * mapH) / (64 * 64), 1, 4);
  const rng = makeRng(((mapPayload.map_version || 1) * 2654435761) >>> 0);

  const mapTheme = mapPayload.theme || {};
  const style = typeof mapTheme.style === 'string' ? mapTheme.style : 'asphalt';
  const outdoorHex = parseHexInt(mapTheme.floor, PALETTE.floorOutdoor);
  const indoorHex = parseHexInt(mapTheme.floorIndoor, PALETTE.floorIndoor);
  const accentHex = mapTheme.accent ? parseHexInt(mapTheme.accent, undefined) : undefined;
  const shadowTint = resolveShadowTint(mapTheme.shadowTint);
  const outRgb = rgbOfHex(outdoorHex);
  const inRgb = rgbOfHex(indoorHex);

  // 1. Outdoor floor base + per-style procedural architectural surface.
  if (opts.paintYard) {
    opts.paintYard(g, { field, tp, outRgb, seed: mapPayload.map_id ?? 1 });
  } else {
    drawOutdoorStylePattern(g, style, size, mapW, mapH, tp, outRgb, rng, accentHex);
  }
  const SLAB = 4;

  const isWall = (tx, ty) => tx >= 0 && ty >= 0 && tx < mapW && ty < mapH && tiles[ty * mapW + tx] === TILE_WALL;
  const doorPairs = findDoorPairs(tiles, mapW, mapH);

  // 2. Indoor finish: themed surface pattern when available, warm epoxy screed for default.
  const indoorPatCanvas = createIndoorPattern(style, tp, inRgb);
  const indoorPat = indoorPatCanvas ? g.createPattern(indoorPatCanvas, 'repeat') : null;
  if (indoorPat) {
    g.save();
    g.beginPath();
    for (let ty = 0; ty < mapH; ty++) {
      for (let tx = 0; tx < mapW; tx++) {
        if (indoor[ty * mapW + tx]) {
          g.rect(tx * tp, ty * tp, tp + 0.5, tp + 0.5);
        }
      }
    }
    g.fillStyle = indoorPat;
    g.fill();
    g.restore();
  } else {
    for (let ty = 0; ty < mapH; ty++) {
      for (let tx = 0; tx < mapW; tx++) {
        const i = ty * mapW + tx;
        if (indoor[i]) {
          g.fillStyle = cssHex(indoorHex);
          g.fillRect(tx * tp, ty * tp, tp + 0.5, tp + 0.5);
          // Subtle warm epoxy sheen tint so interior rooms read cleanly from above.
          g.fillStyle = 'rgba(248, 224, 196, 0.032)';
          g.fillRect(tx * tp, ty * tp, tp + 0.5, tp + 0.5);
        }
      }
    }
  }
  // Brushed steel door threshold plates (lone 1-tile bays + continuous 2-tile paired breach bays).
  const drawRivet = (cx, cy, rivR) => {
    g.fillStyle = 'rgba(8, 10, 14, 0.55)';
    g.beginPath();
    g.arc(cx + 0.4, cy + 0.4, rivR * 1.15, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = 'rgba(215, 226, 240, 0.38)';
    g.beginPath();
    g.arc(cx, cy, rivR, 0, Math.PI * 2);
    g.fill();
  };
  for (let bi = 0; bi < doorPairs.bays.length; bi++) {
    const bay = doorPairs.bays[bi];
    const x0 = bay.ax * tp;
    const y0 = bay.ay * tp;
    const horiz = bay.horiz;
    const barW = Math.max(1, tp * 0.045);
    const grooveW = Math.max(0.75, tp * 0.028);
    const rivR = Math.max(0.75, tp * 0.032);
    if (!bay.paired) {
      g.fillStyle = '#232830'; // brushed steel threshold plate
      g.fillRect(x0, y0, tp + 0.5, tp + 0.5);
      g.strokeStyle = 'rgba(210, 222, 236, 0.22)';
      g.lineWidth = Math.max(1, tp * 0.06);
      g.strokeRect(x0 + tp * 0.1, y0 + tp * 0.1, tp * 0.8, tp * 0.8);
      // 4 fine ribbed steel tread bars running perpendicular to foot traffic.
      const span0 = tp * 0.20;
      const spanLen = tp * 0.60;
      for (let k = 0; k < 4; k++) {
        const frac = 0.26 + k * 0.16;
        if (horiz) {
          const ry = y0 + tp * frac - barW * 0.5;
          g.fillStyle = 'rgba(205, 218, 234, 0.24)';
          g.fillRect(x0 + span0, ry, spanLen, barW);
          g.fillStyle = 'rgba(8, 10, 14, 0.48)';
          g.fillRect(x0 + span0, ry + barW, spanLen, grooveW);
        } else {
          const rx = x0 + tp * frac - barW * 0.5;
          g.fillStyle = 'rgba(205, 218, 234, 0.24)';
          g.fillRect(rx, y0 + span0, barW, spanLen);
          g.fillStyle = 'rgba(8, 10, 14, 0.48)';
          g.fillRect(rx + barW, y0 + span0, grooveW, spanLen);
        }
      }
      // 4 tiny corner rivets on the steel threshold plate.
      for (const [rxF, ryF] of [[0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]]) {
        drawRivet(x0 + tp * rxF, y0 + tp * ryF, rivR);
      }
    } else {
      const pw = horiz ? tp * 2 : tp;
      const ph = horiz ? tp : tp * 2;
      g.fillStyle = '#232830'; // continuous 2-tile brushed steel threshold plate
      g.fillRect(x0, y0, pw + 0.5, ph + 0.5);
      g.strokeStyle = 'rgba(210, 222, 236, 0.22)';
      g.lineWidth = Math.max(1, tp * 0.06);
      g.strokeRect(x0 + tp * 0.1, y0 + tp * 0.1, pw - tp * 0.2, ph - tp * 0.2);
      // 4 continuous ribbed steel tread bars running the full 1.60*tp span across the seam.
      const span0 = tp * 0.20;
      const spanLen = tp * 1.60;
      for (let k = 0; k < 4; k++) {
        const frac = 0.26 + k * 0.16;
        if (horiz) {
          const ry = y0 + tp * frac - barW * 0.5;
          g.fillStyle = 'rgba(205, 218, 234, 0.24)';
          g.fillRect(x0 + span0, ry, spanLen, barW);
          g.fillStyle = 'rgba(8, 10, 14, 0.48)';
          g.fillRect(x0 + span0, ry + barW, spanLen, grooveW);
        } else {
          const rx = x0 + tp * frac - barW * 0.5;
          g.fillStyle = 'rgba(205, 218, 234, 0.24)';
          g.fillRect(rx, y0 + span0, barW, spanLen);
          g.fillStyle = 'rgba(8, 10, 14, 0.48)';
          g.fillRect(rx + barW, y0 + span0, grooveW, spanLen);
        }
      }
      // Crisp subtle center expansion seam hairline across the 2-tile plate.
      const seamW = Math.max(1, tp * 0.032);
      const hiW = Math.max(0.75, seamW * 0.6);
      if (horiz) {
        g.fillStyle = 'rgba(8, 10, 14, 0.48)';
        g.fillRect(x0 + tp - seamW * 0.5, y0 + tp * 0.13, seamW, tp * 0.74);
        g.fillStyle = 'rgba(205, 218, 234, 0.16)';
        g.fillRect(x0 + tp + seamW * 0.5, y0 + tp * 0.13, hiW, tp * 0.74);
      } else {
        g.fillStyle = 'rgba(8, 10, 14, 0.48)';
        g.fillRect(x0 + tp * 0.13, y0 + tp - seamW * 0.5, tp * 0.74, seamW);
        g.fillStyle = 'rgba(205, 218, 234, 0.16)';
        g.fillRect(x0 + tp * 0.13, y0 + tp + seamW * 0.5, tp * 0.74, hiW);
      }
      // 6 rivets: outer 4 corners + 2 seam-edge rivets.
      const rivetCoords = horiz
        ? [[0.15, 0.15], [1.0, 0.15], [1.85, 0.15], [0.15, 0.85], [1.0, 0.85], [1.85, 0.85]]
        : [[0.15, 0.15], [0.85, 0.15], [0.15, 1.0], [0.85, 1.0], [0.15, 1.85], [0.85, 1.85]];
      for (const [rxF, ryF] of rivetCoords) {
        drawRivet(x0 + tp * rxF, y0 + tp * ryF, rivR);
      }
    }
  }
  for (let sy = 0; sy < mapH; sy += 2) {
    for (let sx = 0; sx < mapW; sx += 2) {
      const r = rng();
      let any = false;
      for (let k = 0; k < 4 && !any; k++) {
        const tx = sx + (k & 1);
        const ty = sy + (k >> 1);
        any = tx < mapW && ty < mapH && indoor[ty * mapW + tx] === 1;
      }
      if (!any) continue;
      g.fillStyle = r > 0.5 ? `rgba(255,236,210,${(r - 0.5) * 0.06})` : `rgba(0,0,0,${(0.5 - r) * 0.16})`;
      for (let k = 0; k < 4; k++) {
        const tx = sx + (k & 1);
        const ty = sy + (k >> 1);
        if (tx < mapW && ty < mapH && indoor[ty * mapW + tx]) g.fillRect(tx * tp, ty * tp, tp, tp);
      }
    }
  }

  // With a painted yard, sections 3 to 5 only age the rooms.
  if (opts.paintYard) {
    g.save();
    g.beginPath();
    for (let ty = 0; ty < mapH; ty++) {
      for (let tx = 0; tx < mapW; tx++) if (indoor[ty * mapW + tx]) g.rect(tx * tp, ty * tp, tp, tp);
    }
    g.clip();
  }

  // 3. Mottling (large soft tone variation) and fine speckle (subtle on marble/office).
  const isCleanStyle = style === 'marble' || style === 'office';
  g.save();
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.globalCompositeOperation = 'overlay';
  g.globalAlpha = isCleanStyle ? 0.24 : 0.46;
  g.drawImage(valueNoiseCanvas(256, 5, rng, 4, 70, 186), 0, 0, size, size);
  g.globalAlpha = isCleanStyle ? 0.14 : 0.28;
  g.drawImage(valueNoiseCanvas(512, 40, rng, 3, 60, 196), 0, 0, size, size);
  const speck = speckleCanvas(256, rng, 80);
  g.globalAlpha = isCleanStyle ? 0.12 : 0.30;
  g.fillStyle = g.createPattern(speck, 'repeat');
  // A finer yard canvas must not shrink the grain of the rooms until it averages out.
  const grain = opts.paintYard ? Math.max(1, tp / 32) : 1;
  g.scale(grain, grain);
  g.fillRect(0, 0, size / grain, size / grain);
  g.restore();

  // 4. Stains: soft dark patches and rubbed lighter ones (scaled by map area).
  const nStains = isCleanStyle ? Math.min(48, Math.round(16 * areaScale)) : Math.min(180, Math.round(46 * areaScale));
  for (let k = 0; k < nStains; k++) {
    const cx = rng() * size;
    const cy = rng() * size;
    const rad = (0.8 + rng() * 2.6) * tp;
    const dark = rng() > 0.3;
    const grad = g.createRadialGradient(cx, cy, rad * 0.1, cx, cy, rad);
    grad.addColorStop(0, dark ? (isCleanStyle ? 'rgba(0,0,0,0.09)' : 'rgba(0,0,0,0.20)') : 'rgba(255,255,255,0.035)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
  }

  // 5. Slab joints: full expansion joints on concrete/asphalt, subtle on patterned styles.
  const jointW = Math.max(1, tp * 0.05);
  const drawJoints = (period, wantIndoor, alpha) => {
    g.fillStyle = `rgba(0,0,0,${alpha})`;
    for (let ty = 0; ty < mapH; ty++) {
      for (let tx = 0; tx < mapW; tx++) {
        const i = ty * mapW + tx;
        const t = tiles[i] || 0;
        if (t === TILE_WALL || t === TILE_DOOR || (indoor[i] === 1) !== wantIndoor) continue;
        if (tx % period === 0) g.fillRect(tx * tp - jointW * 0.5, ty * tp, jointW, tp);
        if (ty % period === 0) g.fillRect(tx * tp, ty * tp - jointW * 0.5, tp, jointW);
      }
    }
    g.fillStyle = `rgba(255,255,255,${alpha * 0.1})`;
    for (let ty = 0; ty < mapH; ty++) {
      for (let tx = 0; tx < mapW; tx++) {
        const i = ty * mapW + tx;
        const t = tiles[i] || 0;
        if (t === TILE_WALL || t === TILE_DOOR || (indoor[i] === 1) !== wantIndoor) continue;
        if (tx % period === 0) g.fillRect(tx * tp + jointW * 0.5, ty * tp, 1, tp);
        if (ty % period === 0) g.fillRect(tx * tp, ty * tp + jointW * 0.5, tp, 1);
      }
    }
  };
  if (style === 'asphalt') {
    if (!opts.paintYard) drawJoints(SLAB, false, 0.42);
    drawJoints(2, true, 0.3);
  } else if (style === 'steel') {
    drawJoints(SLAB, false, 0.28);
    drawJoints(2, true, 0.22);
  }

  // Hairline cracks (scaled by map area; skipped on crisp office/marble).
  const nCracks = isCleanStyle ? 0 : Math.min(64, Math.round(16 * areaScale));
  if (nCracks > 0) {
    g.strokeStyle = 'rgba(0,0,0,0.26)';
    g.lineWidth = Math.max(0.8, tp * 0.025);
    for (let k = 0; k < nCracks; k++) {
      let cx = rng() * size;
      let cy = rng() * size;
      let ang = rng() * Math.PI * 2;
      g.beginPath();
      g.moveTo(cx, cy);
      const segs = 5 + Math.floor(rng() * 7);
      for (let s = 0; s < segs; s++) {
        ang += (rng() - 0.5) * 1.1;
        cx += Math.cos(ang) * tp * (0.25 + rng() * 0.5);
        cy += Math.sin(ang) * tp * (0.25 + rng() * 0.5);
        g.lineTo(cx, cy);
      }
      g.stroke();
    }
  }

  if (opts.paintYard) g.restore();

  // 5b. Interior room floor details: rubberized wall baseboards & recessed iron drain grates.
  const bbW = tp * 0.12;
  const drainCandidates = [];
  for (let ty = 0; ty < mapH; ty++) {
    for (let tx = 0; tx < mapW; tx++) {
      const i = ty * mapW + tx;
      if (indoor[i] !== 1) continue;
      const x0 = tx * tp;
      const y0 = ty * tp;
      const wN = isWall(tx, ty - 1);
      const wS = isWall(tx, ty + 1);
      const wW = isWall(tx - 1, ty);
      const wE = isWall(tx + 1, ty);
      if (wN || wS || wW || wE) {
        g.fillStyle = 'rgba(14, 17, 23, 0.36)';
        if (wN) g.fillRect(x0, y0, tp, bbW);
        if (wS) g.fillRect(x0, y0 + tp - bbW, tp, bbW);
        if (wW) g.fillRect(x0, y0, bbW, tp);
        if (wE) g.fillRect(x0 + tp - bbW, y0, bbW, tp);
        g.fillStyle = 'rgba(210, 218, 230, 0.08)';
        if (wN) {
          const lx = x0 + (wW ? bbW : 0);
          const lw = tp - (wW ? bbW : 0) - (wE ? bbW : 0);
          if (lw > 0) g.fillRect(lx, y0 + bbW, lw, 1);
        }
        if (wS) {
          const lx = x0 + (wW ? bbW : 0);
          const lw = tp - (wW ? bbW : 0) - (wE ? bbW : 0);
          if (lw > 0) g.fillRect(lx, y0 + tp - bbW - 1, lw, 1);
        }
        if (wW) {
          const ly = y0 + (wN ? bbW : 0);
          const lh = tp - (wN ? bbW : 0) - (wS ? bbW : 0);
          if (lh > 0) g.fillRect(x0 + bbW, ly, 1, lh);
        }
        if (wE) {
          const ly = y0 + (wN ? bbW : 0);
          const lh = tp - (wN ? bbW : 0) - (wS ? bbW : 0);
          if (lh > 0) g.fillRect(x0 + tp - bbW - 1, ly, 1, lh);
        }
      }
      if ((tiles[i] || 0) === 0) {
        drainCandidates.push([tx, ty]);
      }
    }
  }
  // Deterministically pick up to 8 interior-only drain grates spaced >= 4 tiles apart.
  for (let i = drainCandidates.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = drainCandidates[i];
    drainCandidates[i] = drainCandidates[j];
    drainCandidates[j] = tmp;
  }
  const drains = [];
  const maxDrains = Math.min(24, Math.round(8 * areaScale));
  for (let i = 0; i < drainCandidates.length && drains.length < maxDrains; i++) {
    const [tx, ty] = drainCandidates[i];
    let ok = true;
    for (let j = 0; j < drains.length; j++) {
      if (Math.hypot(tx - drains[j][0], ty - drains[j][1]) < 4) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    drains.push([tx, ty]);
    const cx = (tx + 0.5) * tp;
    const cy = (ty + 0.5) * tp;
    // Faint 0.75*tp damp concrete ring.
    const dampR = tp * 0.375;
    const dg = g.createRadialGradient(cx, cy, tp * 0.14, cx, cy, dampR);
    dg.addColorStop(0, 'rgba(10, 14, 18, 0.22)');
    dg.addColorStop(0.68, 'rgba(10, 14, 18, 0.10)');
    dg.addColorStop(1, 'rgba(0, 0, 0, 0)');
    g.fillStyle = dg;
    g.fillRect(cx - dampR, cy - dampR, dampR * 2, dampR * 2);
    // 0.38*tp recessed square iron grate with dark outer frame and 4 metallic slots.
    const gs = tp * 0.38;
    const gx = cx - gs * 0.5;
    const gy = cy - gs * 0.5;
    g.fillStyle = 'rgba(14, 17, 22, 0.86)';
    g.fillRect(gx, gy, gs, gs);
    const pad = gs * 0.15;
    const inner = gs - pad * 2;
    g.fillStyle = 'rgba(72, 80, 92, 0.72)';
    g.fillRect(gx + pad, gy + pad, inner, inner);
    const slotH = Math.max(0.75, inner * 0.13);
    const hiH = Math.max(0.5, slotH * 0.45);
    for (let s = 0; s < 4; s++) {
      const sy = gy + pad + (s + 0.5) * (inner / 4) - slotH * 0.5;
      g.fillStyle = 'rgba(6, 8, 12, 0.92)';
      g.fillRect(gx + pad, sy, inner, slotH);
      g.fillStyle = 'rgba(190, 202, 218, 0.22)';
      g.fillRect(gx + pad, sy + slotH, inner, hiH);
    }
    g.strokeStyle = 'rgba(155, 168, 184, 0.28)';
    g.lineWidth = Math.max(1, tp * 0.035);
    g.strokeRect(gx + 0.5, gy + 0.5, gs - 1, gs - 1);
  }

  // 6. Painted markings on their own layer so they can be worn as one.
  const paint = document.createElement('canvas');
  paint.width = size;
  paint.height = size;
  const p = paint.getContext('2d');

  // 6a. Site pads: a poured pad, a painted ring with hazard ticks and the letter.
  let sumAx = 0, sumAy = 0, cntA = 0, sumBx = 0, sumBy = 0, cntB = 0;
  for (let ty = 0; ty < mapH; ty++) {
    for (let tx = 0; tx < mapW; tx++) {
      const t = tiles[ty * mapW + tx] || 0;
      if (t === TILE_SITE_A) { sumAx += tx + 0.5; sumAy += ty + 0.5; cntA++; }
      else if (t === TILE_SITE_B) { sumBx += tx + 0.5; sumBy += ty + 0.5; cntB++; }
    }
  }
  const sa = mapPayload.site_a || (cntA > 0 ? [sumAx / cntA, sumAy / cntA, 4.5] : [mapW * 0.75, mapH * 0.25, 4.5]);
  const sb = mapPayload.site_b || (cntB > 0 ? [sumBx / cntB, sumBy / cntB, 4.5] : [mapW * 0.75, mapH * 0.75, 4.5]);
  const amber = PALETTE.objective;
  const drawSite = (site, letter) => {
    const cx = site[0] * tp;
    const cy = site[1] * tp;
    const r = Math.max(2.5, site[2] || 4.5) * tp;
    // Pad: slightly lighter, smoother pour with a dark perimeter joint + warm amber glow.
    g.save();
    g.beginPath();
    g.arc(cx, cy, r + 0.38 * tp, 0, Math.PI * 2);
    g.fillStyle = 'rgba(255,244,225,0.085)';
    g.fill();
    const padGrad = g.createRadialGradient(cx, cy, r * 0.1, cx, cy, r);
    padGrad.addColorStop(0, cssHex(amber, 0.14));
    padGrad.addColorStop(0.75, cssHex(amber, 0.04));
    padGrad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = padGrad;
    g.fill();
    g.lineWidth = jointW * 1.4;
    g.strokeStyle = 'rgba(0,0,0,0.55)';
    g.stroke();
    // Crisp outer concrete curb highlight just inside the dark perimeter seam.
    g.beginPath();
    g.arc(cx, cy, r + 0.38 * tp - jointW * 1.1, 0, Math.PI * 2);
    g.lineWidth = Math.max(1, jointW * 0.75);
    g.strokeStyle = 'rgba(255, 244, 225, 0.11)';
    g.stroke();
    // 4 orthogonal radial concrete apron expansion joint lines (0.54*r to r + 0.38*tp).
    const rJointIn = r * 0.54;
    const rJointOut = r + 0.38 * tp;
    g.lineWidth = Math.max(1, jointW * 0.9);
    g.strokeStyle = 'rgba(0, 0, 0, 0.42)';
    g.beginPath();
    for (let k = 0; k < 4; k++) {
      const a = k * Math.PI * 0.5;
      const ca = Math.cos(a), sa2 = Math.sin(a);
      g.moveTo(cx + ca * rJointIn, cy + sa2 * rJointIn);
      g.lineTo(cx + ca * rJointOut, cy + sa2 * rJointOut);
    }
    g.stroke();
    g.lineWidth = 1;
    g.strokeStyle = 'rgba(255, 244, 225, 0.07)';
    g.beginPath();
    for (let k = 0; k < 4; k++) {
      const a = k * Math.PI * 0.5;
      const ca = Math.cos(a), sa2 = Math.sin(a);
      const ox = -sa2 * jointW * 0.65;
      const oy = ca * jointW * 0.65;
      g.moveTo(cx + ca * rJointIn + ox, cy + sa2 * rJointIn + oy);
      g.lineTo(cx + ca * rJointOut + ox, cy + sa2 * rJointOut + oy);
    }
    g.stroke();
    g.restore();
    // Ring.
    p.strokeStyle = cssHex(amber, 0.94);
    p.lineWidth = tp * 0.21;
    p.beginPath();
    p.arc(cx, cy, r, 0, Math.PI * 2);
    p.stroke();
    p.strokeStyle = cssHex(amber, 0.54);
    p.lineWidth = tp * 0.075;
    p.beginPath();
    p.arc(cx, cy, r - 0.44 * tp, 0, Math.PI * 2);
    p.stroke();
    // 4 diagonal tactical corner brackets at +/-45 deg / +/-135 deg outside the site ring.
    const rBr = r + 0.25 * tp;
    const rBrIn = r + 0.15 * tp;
    const brHalf = 0.13;
    p.strokeStyle = cssHex(amber, 0.78);
    p.lineWidth = Math.max(1.2, tp * 0.09);
    for (let k = 0; k < 4; k++) {
      const a = (k * 0.5 + 0.25) * Math.PI;
      const a0 = a - brHalf;
      const a1 = a + brHalf;
      p.beginPath();
      p.moveTo(cx + Math.cos(a0) * rBrIn, cy + Math.sin(a0) * rBrIn);
      p.lineTo(cx + Math.cos(a0) * rBr, cy + Math.sin(a0) * rBr);
      p.arc(cx, cy, rBr, a0, a1);
      p.lineTo(cx + Math.cos(a1) * rBrIn, cy + Math.sin(a1) * rBrIn);
      p.stroke();
    }
    // Subtle tactical inner crosshair ring.
    p.strokeStyle = cssHex(amber, 0.26);
    p.lineWidth = tp * 0.06;
    p.beginPath();
    p.arc(cx, cy, r * 0.52, 0, Math.PI * 2);
    p.stroke();
    // Hazard ticks pointing inward.
    p.strokeStyle = cssHex(amber, 0.85);
    p.lineWidth = tp * 0.16;
    p.beginPath();
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      const len = k % 6 === 0 ? 1.05 : 0.44;
      p.moveTo(cx + Math.cos(a) * (r - 0.1 * tp), cy + Math.sin(a) * (r - 0.1 * tp));
      p.lineTo(cx + Math.cos(a) * (r - len * tp), cy + Math.sin(a) * (r - len * tp));
    }
    p.stroke();
    // Letter, stencil style.
    p.fillStyle = cssHex(amber, 0.82);
    p.font = `900 ${Math.round(tp * 3.4)}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    p.textAlign = 'center';
    p.textBaseline = 'middle';
    p.fillText(letter, cx, cy + tp * 0.12);
    // Crisp micro-stencil SITE A / SITE B below center letter.
    p.fillStyle = cssHex(amber, 0.56);
    p.font = `900 ${Math.max(5, Math.round(tp * 0.34))}px ui-monospace, Menlo, monospace`;
    p.fillText(`SITE ${letter}`, cx, cy + r * 0.66);
  };
  drawSite(sa, 'A');
  drawSite(sb, 'B');

  // 6b. Spawn zones: refined tactical deployment pads (subtle hatch, crisp corner brackets & stencil).
  const drawSpawn = (tileType, hex, tag) => {
    let any = false;
    let minX = mapW, maxX = -1, minY = mapH, maxY = -1;
    p.save();
    p.beginPath();
    for (let ty = 0; ty < mapH; ty++) {
      for (let tx = 0; tx < mapW; tx++) {
        if ((tiles[ty * mapW + tx] || 0) === tileType) {
          p.rect(tx * tp, ty * tp, tp, tp);
          if (tx < minX) minX = tx;
          if (tx > maxX) maxX = tx;
          if (ty < minY) minY = ty;
          if (ty > maxY) maxY = ty;
          any = true;
        }
      }
    }
    if (!any) {
      p.restore();
      return;
    }
    p.clip();
    p.fillStyle = cssHex(hex, 0.085);
    p.fillRect(0, 0, size, size);
    p.strokeStyle = cssHex(hex, 0.16);
    p.lineWidth = tp * 0.11;
    p.beginPath();
    for (let k = -size; k < size * 2; k += tp * 1.9) {
      p.moveTo(k, size);
      p.lineTo(k + size, 0);
    }
    p.stroke();
    p.restore();
    // Crisp slim perimeter border on outer edges of the deployment pad.
    const bw = tp * 0.12;
    p.fillStyle = cssHex(hex, 0.65);
    const same = (tx, ty) => tx >= 0 && ty >= 0 && tx < mapW && ty < mapH && (tiles[ty * mapW + tx] || 0) === tileType;
    for (let ty = 0; ty < mapH; ty++) {
      for (let tx = 0; tx < mapW; tx++) {
        if (!same(tx, ty)) continue;
        if (!same(tx, ty - 1)) p.fillRect(tx * tp, ty * tp, tp, bw);
        if (!same(tx, ty + 1)) p.fillRect(tx * tp, (ty + 1) * tp - bw, tp, bw);
        if (!same(tx - 1, ty)) p.fillRect(tx * tp, ty * tp, bw, tp);
        if (!same(tx + 1, ty)) p.fillRect((tx + 1) * tp - bw, ty * tp, bw, tp);
      }
    }
    // Bold tactical corner L-brackets + subtle deployment pad stencil.
    const x0 = minX * tp, y0 = minY * tp;
    const x1 = (maxX + 1) * tp, y1 = (maxY + 1) * tp;
    const arm = Math.min(tp * 1.5, (x1 - x0) * 0.25, (y1 - y0) * 0.25);
    p.strokeStyle = cssHex(hex, 0.92);
    p.lineWidth = tp * 0.22;
    p.beginPath();
    p.moveTo(x0, y0 + arm); p.lineTo(x0, y0); p.lineTo(x0 + arm, y0);
    p.moveTo(x1 - arm, y0); p.lineTo(x1, y0); p.lineTo(x1, y0 + arm);
    p.moveTo(x0, y1 - arm); p.lineTo(x0, y1); p.lineTo(x0 + arm, y1);
    p.moveTo(x1 - arm, y1); p.lineTo(x1, y1); p.lineTo(x1, y1 - arm);
    p.stroke();
    if (tag && (x1 - x0) >= tp * 3 && (y1 - y0) >= tp * 3) {
      p.save();
      p.fillStyle = cssHex(hex, 0.56);
      p.font = `900 ${Math.round(tp * 0.85)}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
      p.textAlign = 'center';
      p.textBaseline = 'middle';
      p.fillText(tag, (x0 + x1) * 0.5, (y0 + y1) * 0.5);
      p.restore();
    }
  };
  // Engine tile 5 = Attacker (Terrorist/Red) spawn; tile 6 = Defender (Counter-Terrorist/Blue) spawn.
  drawSpawn(TILE_SPAWN_BLUE, PALETTE.teamRed, 'T · INSERT');
  drawSpawn(TILE_SPAWN_RED, PALETTE.teamBlue, 'CT · DEPLOY');

  // 6c. Callout stencils (white road paint).
  // Rounded up on yards, so letters keep the same width in metres at every bake size and labels stay put.
  const fontPx = opts.paintYard ? Math.ceil(tp * 1.05) : Math.round(tp * 1.05);
  p.font = `900 ${fontPx}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
  p.textAlign = 'center';
  p.textBaseline = 'middle';
  const specs = (Array.isArray(mapPayload.callouts) && mapPayload.callouts.length > 0)
    ? mapPayload.callouts.map((c) => ({
        label: String(c.label || '').toUpperCase().replace(/-/g, ' '),
        x: clamp(Number(c.x) || mapW / 2, 6, mapW - 6),
        y: clamp(Number(c.y) || mapH / 2, 6, mapH - 6),
      }))
    : [
        { label: 'A SITE', x: clamp(sa[0], 9, mapW - 9), y: clamp(sa[1] + (sa[1] < mapH / 2 ? 1 : -1) * ((sa[2] || 4.5) + 2.2), 6, mapH - 6) },
        { label: 'B WAREHOUSE', x: clamp(sb[0], 11, mapW - 11), y: clamp(sb[1] + (sb[1] > mapH / 2 ? -1 : 1) * ((sb[2] || 4.5) + 2.2), 6, mapH - 6) },
        { label: 'MID COURT', x: mapW / 2, y: mapH / 2 },
        { label: 'A LONG', x: clamp((mapW * 0.156 + sa[0]) * 0.48, 14, mapW - 14), y: clamp(sa[1] * 0.72, 7, mapH * 0.34) },
        { label: 'B TUNNEL', x: clamp((mapW * 0.156 + sb[0]) * 0.48, 14, mapW - 14), y: clamp(sb[1] + (mapH - sb[1]) * 0.22, mapH * 0.66, mapH - 7) },
        { label: 'CONNECTOR', x: clamp((mapW * 0.5 + (sa[0] + sb[0]) * 0.5) * 0.52, mapW * 0.34, mapW - 12), y: mapH / 2 },
      ];
  const calloutMaxR = Number(mapPayload.map_id) >= 20 ? 5.5 : Infinity;
  const placed = placeCallouts(field, specs, (label) => p.measureText(label).width / tp, sunVis, calloutMaxR);
  const calloutRuleH = Math.max(1.5, tp * 0.09);
  for (let i = 0; i < placed.length; i++) {
    const c = placed[i];
    const px = c.x * tp;
    const py = c.y * tp;
    p.fillStyle = 'rgba(214,220,228,0.56)';
    p.fillText(c.label, px, py);
    // Stencil rule under the text.
    const tw = p.measureText(c.label).width;
    p.fillRect(px - tw * 0.5, py + fontPx * 0.62, tw, calloutRuleH);
  }

  // 6c2. Permanent doorway approach caution bands (on paint, weathered in 6d) & boot-scuff (on g).
  const scuffed = new Uint8Array(mapW * mapH);
  const drawHazardBand = (bx, by, bw, bh) => {
    p.save();
    p.beginPath();
    p.rect(bx, by, bw, bh);
    p.clip();
    const pitch = Math.max(3.5, tp * 0.26);
    const stripeW = pitch * 0.355;
    const span = bh + 4;
    p.lineWidth = stripeW;
    p.strokeStyle = 'rgba(218, 165, 58, 0.36)';
    p.beginPath();
    for (let d = -bh - pitch; d < bw + bh + pitch; d += pitch) {
      p.moveTo(bx + d, by + bh + 2);
      p.lineTo(bx + d + span, by - 2);
    }
    p.stroke();
    p.strokeStyle = 'rgba(20, 24, 32, 0.38)';
    p.beginPath();
    for (let d = -bh - pitch * 0.5; d < bw + bh + pitch; d += pitch) {
      p.moveTo(bx + d, by + bh + 2);
      p.lineTo(bx + d + span, by - 2);
    }
    p.stroke();
    p.restore();
    p.strokeStyle = 'rgba(14, 18, 24, 0.52)';
    p.lineWidth = Math.max(1, tp * 0.04);
    p.strokeRect(bx, by, bw, bh);
  };
  const isFlankClear = (fx, fy) => {
    if (fx < 0 || fy < 0 || fx >= mapW || fy >= mapH) return false;
    const ft = tiles[fy * mapW + fx] || 0;
    return ft !== TILE_WALL && ft !== TILE_DOOR;
  };
  const drawSingleFlankBand = (tx, ty, horiz, side) => {
    if (horiz) {
      const bw = tp * 0.86;
      const bh = tp * 0.34;
      const bx = (tx + 0.07) * tp;
      const by = side < 0 ? ty * tp - bh : (ty + 1) * tp;
      drawHazardBand(bx, by, bw, bh);
    } else {
      const bw = tp * 0.34;
      const bh = tp * 0.86;
      const bx = side < 0 ? tx * tp - bw : (tx + 1) * tp;
      const by = (ty + 0.07) * tp;
      drawHazardBand(bx, by, bw, bh);
    }
  };
  const addBootScuff = (fx, fy, horiz) => {
    const fi = fy * mapW + fx;
    if (scuffed[fi]) return;
    scuffed[fi] = 1;
    g.save();
    g.translate((fx + 0.5) * tp, (fy + 0.5) * tp);
    g.scale(horiz ? 1.15 : 0.85, horiz ? 0.85 : 1.15);
    const scuffR = tp * 0.42;
    const sg = g.createRadialGradient(0, 0, scuffR * 0.1, 0, 0, scuffR);
    sg.addColorStop(0, 'rgba(0,0,0,0.16)');
    sg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = sg;
    g.beginPath();
    g.arc(0, 0, scuffR, 0, Math.PI * 2);
    g.fill();
    g.restore();
  };
  for (let bi = 0; bi < doorPairs.bays.length; bi++) {
    const bay = doorPairs.bays[bi];
    const { horiz, ax, ay, bx, by, paired } = bay;
    for (const side of [-1, 1]) {
      if (!paired) {
        const fx = horiz ? ax : ax + side;
        const fy = horiz ? ay + side : ay;
        if (!isFlankClear(fx, fy)) continue;
        drawSingleFlankBand(ax, ay, horiz, side);
        addBootScuff(fx, fy, horiz);
      } else {
        const fxA = horiz ? ax : ax + side;
        const fyA = horiz ? ay + side : ay;
        const fxB = horiz ? bx : bx + side;
        const fyB = horiz ? by + side : by;
        const clearA = isFlankClear(fxA, fyA);
        const clearB = isFlankClear(fxB, fyB);
        if (clearA && clearB) {
          if (horiz) {
            const bw = tp * 1.86;
            const bh = tp * 0.34;
            const bandX = (ax + 0.07) * tp;
            const bandY = side < 0 ? ay * tp - bh : (ay + 1) * tp;
            drawHazardBand(bandX, bandY, bw, bh);
          } else {
            const bw = tp * 0.34;
            const bh = tp * 1.86;
            const bandX = side < 0 ? ax * tp - bw : (ax + 1) * tp;
            const bandY = (ay + 0.07) * tp;
            drawHazardBand(bandX, bandY, bw, bh);
          }
        } else if (clearA) {
          drawSingleFlankBand(ax, ay, horiz, side);
        } else if (clearB) {
          drawSingleFlankBand(bx, by, horiz, side);
        }
        if (clearA) addBootScuff(fxA, fyA, horiz);
        if (clearB) addBootScuff(fxB, fyB, horiz);
      }
    }
  }

  // 6d. Wear: scuff the paint with blotchy noise so it reads as paint, not UI.
  p.save();
  p.globalCompositeOperation = 'destination-out';
  p.globalAlpha = 0.55;
  const wear = document.createElement('canvas');
  wear.width = 256;
  wear.height = 256;
  const wctx = wear.getContext('2d');
  const wimg = wctx.createImageData(256, 256);
  const wdata = valueNoiseData(256, 24, rng, 3);
  const wd = wimg.data;
  for (let i = 0; i < 256 * 256; i++) {
    const v = Math.round(wdata[i] * 255);
    const o = i * 4;
    wd[o] = v;
    wd[o + 1] = v;
    wd[o + 2] = v;
    // Alpha only where the noise is high: isolated worn patches.
    wd[o + 3] = clamp((v - 138) * 5, 0, 255);
  }
  wctx.putImageData(wimg, 0, 0);
  p.imageSmoothingEnabled = true;
  p.drawImage(wear, 0, 0, size, size);
  p.globalAlpha = 0.3;
  p.fillStyle = p.createPattern(speckleAlphaCanvas(128, rng), 'repeat');
  p.fillRect(0, 0, size, size);
  p.restore();
  g.drawImage(paint, 0, 0);

  // 7. Baked light: one sun (soft shadows) x soft AO, multiplied over everything.
  const light = bakeLightCanvas(field, sunVis, opts.lightRes, shadowTint);
  g.save();
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.globalCompositeOperation = 'multiply';
  g.drawImage(light, 0, 0, size, size);
  g.restore();

  // 7b. Post-multiply callout rebound pass: keeps floor stencils legible near wall shadows
  //     while still reading as painted concrete markings (no extra shadow or glow).
  if (placed.length > 0) {
    g.save();
    g.font = `900 ${fontPx}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = 'rgba(214,220,228,0.24)';
    for (let i = 0; i < placed.length; i++) {
      const c = placed[i];
      const px = c.x * tp;
      const py = c.y * tp;
      g.fillText(c.label, px, py);
      const tw = g.measureText(c.label).width;
      g.fillRect(px - tw * 0.5, py + fontPx * 0.62, tw, calloutRuleH);
    }
    g.restore();
  }

  return { canvas, siteA: sa, siteB: sb };
}

function speckleAlphaCanvas(size, rng) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext('2d');
  const img = g.createImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    img.data[i * 4 + 3] = rng() > 0.72 ? 255 : 0;
  }
  g.putImageData(img, 0, 0);
  return c;
}

/**
 * Optional detail maps for the 'high' tier: a tileable concrete normal map and a
 * roughness map (both repeat every `periodM` metres across the floor).
 */
export function createFloorDetailMaps(rng) {
  const size = 512;
  const hd = valueNoiseData(size, 48, rng, 4);
  const mask = size - 1;
  const height = (x, y) => hd[(y & mask) * size + (x & mask)];

  const nc = document.createElement('canvas');
  nc.width = size;
  nc.height = size;
  const ng = nc.getContext('2d');
  const nimg = ng.createImageData(size, size);
  const rc = document.createElement('canvas');
  rc.width = size;
  rc.height = size;
  const rg = rc.getContext('2d');
  const rimg = rg.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (height(x + 1, y) - height(x - 1, y)) * 1.6;
      const dy = (height(x, y + 1) - height(x, y - 1)) * 1.6;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const i = (y * size + x) * 4;
      nimg.data[i] = (-dx * inv * 0.5 + 0.5) * 255;
      nimg.data[i + 1] = (dy * inv * 0.5 + 0.5) * 255;
      nimg.data[i + 2] = (inv * 0.5 + 0.5) * 255;
      nimg.data[i + 3] = 255;
      // Roughness lives in G (three.js convention); smoother in the low spots.
      const rough = 0.74 + 0.24 * height(x, y);
      rimg.data[i] = 0;
      rimg.data[i + 1] = rough * 255;
      rimg.data[i + 2] = 0;
      rimg.data[i + 3] = 255;
    }
  }
  ng.putImageData(nimg, 0, 0);
  rg.putImageData(rimg, 0, 0);
  const mk = (c) => {
    const t = new THREE.CanvasTexture(c);
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    return t;
  };
  return { normalMap: mk(nc), roughnessMap: mk(rc) };
}
