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
import { PALETTE, SUN_DIR, makeRng } from './common.js?v=7';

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

export function cssHex(hex, alpha = 1) {
  const r = (hex >> 16) & 255;
  const g = (hex >> 8) & 255;
  const b = hex & 255;
  return `rgba(${r},${g},${b},${alpha})`;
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
  return { dx: Math.cos(az), dz: Math.sin(az), slope: Math.tan(SUN_ELEV + de) };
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
    const maxT = (maxH - y0) / ray.slope;
    if (maxT <= 0) return false;
    let tx = Math.floor(x);
    let tz = Math.floor(z);
    const stepX = ray.dx > 0 ? 1 : -1;
    const stepZ = ray.dz > 0 ? 1 : -1;
    const invX = ray.dx !== 0 ? 1 / Math.abs(ray.dx) : Infinity;
    const invZ = ray.dz !== 0 ? 1 / Math.abs(ray.dz) : Infinity;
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
      if (occH[tz * w + tx] > y0 + t * ray.slope + 0.02) return true;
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

/** Periodic (tileable) multi-octave value noise as a greyscale canvas. */
export function valueNoiseCanvas(size, cells, rng, octaves = 3, lo = 0, hi = 255) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext('2d');
  const img = g.createImageData(size, size);
  const acc = new Float32Array(size * size);
  let amp = 1;
  let total = 0;
  let n = cells;
  for (let o = 0; o < octaves; o++) {
    const grid = new Float32Array(n * n);
    for (let i = 0; i < grid.length; i++) grid[i] = rng();
    const scale = n / size;
    for (let y = 0; y < size; y++) {
      const fy = y * scale;
      const y0 = Math.floor(fy);
      let wy = fy - y0;
      wy = wy * wy * (3 - 2 * wy);
      const r0 = (y0 % n) * n;
      const r1 = ((y0 + 1) % n) * n;
      for (let x = 0; x < size; x++) {
        const fx = x * scale;
        const x0 = Math.floor(fx);
        let wx = fx - x0;
        wx = wx * wx * (3 - 2 * wx);
        const c0 = x0 % n;
        const c1 = (x0 + 1) % n;
        const a = grid[r0 + c0] + (grid[r0 + c1] - grid[r0 + c0]) * wx;
        const b = grid[r1 + c0] + (grid[r1 + c1] - grid[r1 + c0]) * wx;
        acc[y * size + x] += (a + (b - a) * wy) * amp;
      }
    }
    total += amp;
    amp *= 0.5;
    n *= 2;
  }
  for (let i = 0; i < acc.length; i++) {
    const v = lo + (hi - lo) * (acc[i] / total);
    img.data[i * 4] = v;
    img.data[i * 4 + 1] = v;
    img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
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
function bakeLightCanvas(field, sunVis, res) {
  const { w, h, occH, tiles } = field;
  const perTile = res / w;
  const n = res * res;
  const vis = new Float32Array(n).fill(1);
  const occ = new Float32Array(n);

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
    img.data[i * 4] = 255 * ao * (SHADOW_TINT[0] + (1 - SHADOW_TINT[0]) * v);
    img.data[i * 4 + 1] = 255 * ao * (SHADOW_TINT[1] + (1 - SHADOW_TINT[1]) * v);
    img.data[i * 4 + 2] = 255 * ao * (SHADOW_TINT[2] + (1 - SHADOW_TINT[2]) * v);
    img.data[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c;
}

// ---- Callout placement (open floor, no overlap with walls or each other) -----
function placeCallouts(field, specs, measure) {
  const { w: mapW, h: mapH, tiles } = field;
  const isBlockedTile = (tx, ty) => {
    if (tx < 2 || ty < 2 || tx >= mapW - 2 || ty >= mapH - 2) return true;
    const t = tiles[ty * mapW + tx] || 0;
    if (t === TILE_WALL || t === TILE_THIN_COVER || t === TILE_LOW_COVER || t === TILE_DOOR ||
      t === TILE_SITE_A || t === TILE_SITE_B) return true;
    // The camera looks from the south: a wall hides the two floor tiles north of it.
    for (let k = 1; k <= 2; k++) {
      const s = tiles[(ty + k) * mapW + tx] || 0;
      if (s === TILE_WALL || s === TILE_DOOR || s === TILE_THIN_COVER) return true;
    }
    return false;
  };
  const placed = [];
  for (let i = 0; i < specs.length; i++) {
    const co = specs[i];
    const halfW = measure(co.label) * 0.5 + 0.6;
    const halfH = 1.0;
    let bestX = co.x;
    let bestY = co.y;
    let found = false;
    for (let step = 0; step < 140 && !found; step++) {
      const r = step === 0 ? 0 : 0.75 + step * 0.22;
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
        bestX = cx;
        bestY = cy;
        found = true;
      }
    }
    if (!found) continue; // a stencil that would run under a wall is worse than none
    placed.push({ x: bestX, y: bestY, hw: halfW, hh: halfH, label: co.label });
  }
  return placed;
}

/**
 * Floor bake v2. Draws the complete floor albedo (concrete, zoning, paint, baked
 * sun shadows and AO) into `canvas` and returns it.
 *
 * opts: { size: 2048 | 1024, lightRes: 1024 | 512 }
 */
export function bakeFloor(canvas, mapPayload, field, sunVis, opts) {
  const { w: mapW, h: mapH, tiles, indoor } = field;
  const size = opts.size;
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  const tp = size / mapW;
  const rng = makeRng(((mapPayload.map_version || 1) * 2654435761) >>> 0);

  // 1. Outdoor slab concrete (with subtle per-map architectural wash if themed).
  g.fillStyle = cssHex(PALETTE.floorOutdoor);
  g.fillRect(0, 0, size, size);
  const mapTheme = mapPayload.theme || {};
  if (mapTheme.accent) {
    g.save();
    g.globalAlpha = 0.045;
    g.fillStyle = mapTheme.accent;
    g.fillRect(0, 0, size, size);
    g.restore();
  }
  const SLAB = 4;
  for (let sy = 0; sy < mapH; sy += SLAB) {
    for (let sx = 0; sx < mapW; sx += SLAB) {
      const r = rng();
      g.fillStyle = r > 0.5 ? `rgba(255,255,255,${(r - 0.5) * 0.05})` : `rgba(0,0,0,${(0.5 - r) * 0.13})`;
      g.fillRect(sx * tp, sy * tp, SLAB * tp, SLAB * tp);
    }
  }

  // 2. Indoor screed: warmer, a touch lighter, smaller 2 m panels.
  for (let ty = 0; ty < mapH; ty++) {
    for (let tx = 0; tx < mapW; tx++) {
      const i = ty * mapW + tx;
      if (indoor[i]) {
        g.fillStyle = cssHex(PALETTE.floorIndoor);
        g.fillRect(tx * tp, ty * tp, tp + 0.5, tp + 0.5);
      } else if (tiles[i] === TILE_DOOR) {
        g.fillStyle = '#1b1d21'; // steel threshold plate
        g.fillRect(tx * tp, ty * tp, tp + 0.5, tp + 0.5);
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

  // 3. Mottling (large soft tone variation) and fine speckle.
  g.save();
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.globalCompositeOperation = 'overlay';
  g.globalAlpha = 0.5;
  g.drawImage(valueNoiseCanvas(256, 5, rng, 4, 70, 186), 0, 0, size, size);
  g.globalAlpha = 0.3;
  g.drawImage(valueNoiseCanvas(512, 40, rng, 3, 60, 196), 0, 0, size, size);
  const speck = speckleCanvas(256, rng, 80);
  g.globalAlpha = 0.34;
  g.fillStyle = g.createPattern(speck, 'repeat');
  g.fillRect(0, 0, size, size);
  g.restore();

  // 4. Stains: a few soft dark patches and tyre-rubbed lighter ones.
  for (let k = 0; k < 46; k++) {
    const cx = rng() * size;
    const cy = rng() * size;
    const rad = (0.8 + rng() * 2.6) * tp;
    const dark = rng() > 0.3;
    const grad = g.createRadialGradient(cx, cy, rad * 0.1, cx, cy, rad);
    grad.addColorStop(0, dark ? 'rgba(0,0,0,0.20)' : 'rgba(255,255,255,0.035)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
  }

  // 5. Slab joints: 4 m expansion joints outside, 2 m panel joints inside. Only
  //    the joint lines are drawn, so no 1 m grid appears anywhere.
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
  drawJoints(SLAB, false, 0.42);
  drawJoints(2, true, 0.3);

  // Hairline cracks.
  g.strokeStyle = 'rgba(0,0,0,0.28)';
  g.lineWidth = Math.max(0.8, tp * 0.025);
  for (let k = 0; k < 16; k++) {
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
  const sa = mapPayload.site_a || (cntA > 0 ? [sumAx / cntA, sumAy / cntA, 4.5] : [48, 16, 4.5]);
  const sb = mapPayload.site_b || (cntB > 0 ? [sumBx / cntB, sumBy / cntB, 4.5] : [48, 48, 4.5]);
  const amber = PALETTE.objective;
  const drawSite = (site, letter) => {
    const cx = site[0] * tp;
    const cy = site[1] * tp;
    const r = Math.max(2.5, site[2] || 4.5) * tp;
    // Pad: slightly lighter, smoother pour with a dark perimeter joint.
    g.save();
    g.beginPath();
    g.arc(cx, cy, r + 0.38 * tp, 0, Math.PI * 2);
    g.fillStyle = 'rgba(255,244,225,0.075)';
    g.fill();
    g.lineWidth = jointW * 1.4;
    g.strokeStyle = 'rgba(0,0,0,0.5)';
    g.stroke();
    g.restore();
    // Ring.
    p.strokeStyle = cssHex(amber, 0.92);
    p.lineWidth = tp * 0.2;
    p.beginPath();
    p.arc(cx, cy, r, 0, Math.PI * 2);
    p.stroke();
    p.strokeStyle = cssHex(amber, 0.5);
    p.lineWidth = tp * 0.07;
    p.beginPath();
    p.arc(cx, cy, r - 0.42 * tp, 0, Math.PI * 2);
    p.stroke();
    // Hazard ticks pointing inward.
    p.strokeStyle = cssHex(amber, 0.8);
    p.lineWidth = tp * 0.16;
    p.beginPath();
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      const len = k % 6 === 0 ? 0.95 : 0.42;
      p.moveTo(cx + Math.cos(a) * (r - 0.1 * tp), cy + Math.sin(a) * (r - 0.1 * tp));
      p.lineTo(cx + Math.cos(a) * (r - len * tp), cy + Math.sin(a) * (r - len * tp));
    }
    p.stroke();
    // Letter, stencil style.
    p.fillStyle = cssHex(amber, 0.74);
    p.font = `900 ${Math.round(tp * 3.4)}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    p.textAlign = 'center';
    p.textBaseline = 'middle';
    p.fillText(letter, cx, cy + tp * 0.12);
  };
  drawSite(sa, 'A');
  drawSite(sb, 'B');

  // 6b. Spawn zones: team paint (border, corner blocks, diagonal hatching).
  const drawSpawn = (tileType, hex) => {
    let any = false;
    p.save();
    p.beginPath();
    for (let ty = 0; ty < mapH; ty++) {
      for (let tx = 0; tx < mapW; tx++) {
        if ((tiles[ty * mapW + tx] || 0) === tileType) {
          p.rect(tx * tp, ty * tp, tp, tp);
          any = true;
        }
      }
    }
    if (!any) {
      p.restore();
      return;
    }
    p.clip();
    p.fillStyle = cssHex(hex, 0.1);
    p.fillRect(0, 0, size, size);
    p.strokeStyle = cssHex(hex, 0.3);
    p.lineWidth = tp * 0.16;
    p.beginPath();
    for (let k = -size; k < size * 2; k += tp * 1.5) {
      p.moveTo(k, size);
      p.lineTo(k + size, 0);
    }
    p.stroke();
    p.restore();
    // Border on the outer edges of the zone.
    const bw = tp * 0.17;
    p.fillStyle = cssHex(hex, 0.85);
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
  };
  // Engine tile 5 = Attacker (Terrorist/Red) spawn; tile 6 = Defender (Counter-Terrorist/Blue) spawn.
  drawSpawn(TILE_SPAWN_BLUE, PALETTE.teamRed);
  drawSpawn(TILE_SPAWN_RED, PALETTE.teamBlue);

  // 6c. Callout stencils (white road paint).
  const fontPx = Math.round(tp * 1.05);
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
        { label: 'A LONG', x: clamp((10 + sa[0]) * 0.48, 14, mapW - 14), y: clamp(sa[1] * 0.72, 7, 22) },
        { label: 'B TUNNEL', x: clamp((10 + sb[0]) * 0.48, 14, mapW - 14), y: clamp(sb[1] + (mapH - sb[1]) * 0.22, 42, mapH - 7) },
        { label: 'CONNECTOR', x: clamp((32 + (sa[0] + sb[0]) * 0.5) * 0.52, 22, mapW - 12), y: mapH / 2 },
      ];
  const placed = placeCallouts(field, specs, (label) => p.measureText(label).width / tp);
  for (let i = 0; i < placed.length; i++) {
    const c = placed[i];
    const px = c.x * tp;
    const py = c.y * tp;
    p.fillStyle = 'rgba(214,220,228,0.40)';
    p.fillText(c.label, px, py);
    // Stencil rule under the text.
    const tw = p.measureText(c.label).width;
    p.fillRect(px - tw * 0.5, py + fontPx * 0.62, tw, Math.max(1.5, tp * 0.09));
  }

  // 6d. Wear: scuff the paint with blotchy noise so it reads as paint, not UI.
  p.save();
  p.globalCompositeOperation = 'destination-out';
  p.globalAlpha = 0.55;
  const wear = valueNoiseCanvas(256, 24, rng, 3, 0, 255);
  const wctx = wear.getContext('2d');
  const wimg = wctx.getImageData(0, 0, 256, 256);
  for (let i = 0; i < 256 * 256; i++) {
    const v = wimg.data[i * 4];
    // Alpha only where the noise is high: isolated worn patches.
    wimg.data[i * 4 + 3] = clamp((v - 138) * 5, 0, 255);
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
  const light = bakeLightCanvas(field, sunVis, opts.lightRes);
  g.save();
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.globalCompositeOperation = 'multiply';
  g.drawImage(light, 0, 0, size, size);
  g.restore();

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
  const hc = valueNoiseCanvas(size, 48, rng, 4, 0, 255);
  const hd = hc.getContext('2d').getImageData(0, 0, size, size).data;
  const height = (x, y) => hd[(((y + size) % size) * size + ((x + size) % size)) * 4] / 255;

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
