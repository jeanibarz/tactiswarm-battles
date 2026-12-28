/**
 * Waist-high cover stop & door crossing classifiers, door-breach plank
 * geometry and shared rigid-body debris pool stepper.
 */
import { TILE_WALL, TILE_THIN_COVER, TILE_LOW_COVER, TILE_DOOR } from './env_bake.js?v=29';
import {
  _col, _magDummy, clamp, vfxChamferBox, mergePropParts, vfxExtrudeXY,
} from './vfx_ballistics.js?v=4';

// ---------- Rounds stopped by waist-high cover ----------
// The sim reports three different stops as hit kind 2 ("thin cover"): a penetrable wall, a door,
// and a round that grazes a target crouched behind LOW_COVER. That last one ends the tracer up to
// 0.35 m short of the barrier (cov_hit_t - 0.35 in sim/tactiswarm_core.c), in mid-air.
// classifyCoverStop() finds the barrier the round really struck, so the view can put the impact
// on its face, below its top, with debris of the material that is drawn there.
export const COVER_STOP_REACH = 0.6; // metres searched past the tracer end to find the blocking tile
const COVER_STOP_STEP = 0.02;
const COVER_STOP_INSIDE = 1.0; // metres searched inside the tile for the drawn barrier's footprint
// Footprints of the meshes environment.js draws on a LOW_COVER tile (env_walls.js geometry):
// a run of tiles is a concrete Jersey barrier, about 0.21 m either side of its axis at mid
// height; a lone tile is an olive polymer crate stack, about 0.44 m either side of its centre.
export const JERSEY_FACE_HALF = 0.21;
export const CRATE_FACE_HALF = 0.42;

/**
 * Where a hit kind 2 tracer ending at (x1, y1) and travelling along the unit vector (ux, uz)
 * struck waist-high cover, or null when the first blocking tile ahead is not LOW_COVER (thin
 * cover, a door or a wall keep their own effect) or none lies within COVER_STOP_REACH.
 *
 * tileAt(tx, ty) returns the tile id at integer tile coordinates, or -1 off the map.
 * Returns { surface: 'jersey' | 'crate', x, z, nx, nz }: the strike point on the drawn barrier's
 * face (its tile entry point when the line misses the footprint) and the outward face normal.
 */
export function classifyCoverStop(tileAt, x1, y1, ux, uz) {
  if (![x1, y1, ux, uz].every(Number.isFinite) || Math.abs(ux) + Math.abs(uz) < 1e-6) return null;
  const nSteps = Math.round(COVER_STOP_REACH / COVER_STOP_STEP);
  // Start one step past the end: a stop on a tile boundary would otherwise read the tile the
  // round has just crossed (for -x / -y travel) and call a thin-cover or door hit a cover strike.
  for (let i = 1; i <= nSteps; i++) {
    const d = i * COVER_STOP_STEP;
    const tx = Math.floor(x1 + ux * d);
    const ty = Math.floor(y1 + uz * d);
    const t = tileAt(tx, ty);
    if (t === TILE_LOW_COVER) return coverFace(tileAt, tx, ty, x1, y1, ux, uz, d);
    if (t < 0 || t === TILE_WALL || t === TILE_THIN_COVER || t === TILE_DOOR) return null;
  }
  return null;
}

function coverFace(tileAt, tx, ty, x1, y1, ux, uz, dEntry) {
  const low = (x, y) => tileAt(x, y) === TILE_LOW_COVER;
  const l = low(tx - 1, ty), r = low(tx + 1, ty), u = low(tx, ty - 1), dn = low(tx, ty + 1);
  const run = l || r || u || dn;
  // Same orientation rule as environment.js: a run lies along z only without x neighbours.
  const alongZ = run && (u || dn) && !(l || r);
  const hx = run ? (alongZ ? JERSEY_FACE_HALF : 0.5) : CRATE_FACE_HALF;
  const hz = run ? (alongZ ? 0.5 : JERSEY_FACE_HALF) : CRATE_FACE_HALF;
  const cx = tx + 0.5;
  const cz = ty + 0.5;
  const surface = run ? 'jersey' : 'crate';
  const nIn = Math.round(COVER_STOP_INSIDE / COVER_STOP_STEP);
  for (let i = 0; i <= nIn; i++) {
    const d = dEntry + i * COVER_STOP_STEP;
    const x = x1 + ux * d;
    const z = y1 + uz * d;
    const ox = x - cx;
    const oz = z - cz;
    if (Math.abs(ox) <= hx && Math.abs(oz) <= hz) {
      // Outward normal of the face the line crossed: the axis it is deepest along, relative to size.
      const crossedXFace = hx - Math.abs(ox) < hz - Math.abs(oz);
      return crossedXFace
        ? { surface, x, z, nx: ux > 0 ? -1 : 1, nz: 0 }
        : { surface, x, z, nx: 0, nz: uz > 0 ? -1 : 1 };
    }
  }
  const x = x1 + ux * dEntry;
  const z = y1 + uz * dEntry;
  return { surface, x, z, nx: -ux, nz: -uz };
}

/**
 * First contiguous wooden DOOR (TILE_DOOR) span crossed by tracer segment (x0, y0) -> (x1, y1),
 * or null when the segment crosses no door tile. Used to spawn entry/exit timber splinters on
 * wallbang tracers without modifying TSRenderSnapshot (no door_hp on the wire).
 *
 * Returns { ex, ez, enx, enz, hasExit, ox, oz, onx, onz } where (ex, ez) / (enx, enz) is the
 * entry face with outward normal back toward the shooter, and (ox, oz) / (onx, onz) is the
 * exit face with outward normal into the room beyond the door.
 */
export function findDoorCrossing(tileAt, x0, y0, x1, y1) {
  if (typeof tileAt !== 'function' || ![x0, y0, x1, y1].every(Number.isFinite)) return null;
  const dx = x1 - x0;
  const dz = y1 - y0;
  const dist = Math.hypot(dx, dz);
  if (dist < 1e-4) return null;
  const ux = dx / dist;
  const uz = dz / dist;
  let mx = Math.floor(x0);
  let mz = Math.floor(y0);
  const stepX = ux > 0 ? 1 : (ux < 0 ? -1 : 0);
  const stepZ = uz > 0 ? 1 : (uz < 0 ? -1 : 0);
  const deltaX = stepX !== 0 ? Math.abs(1 / ux) : 1e30;
  const deltaZ = stepZ !== 0 ? Math.abs(1 / uz) : 1e30;
  let sideX = stepX > 0 ? (mx + 1 - x0) * deltaX : (stepX < 0 ? (x0 - mx) * deltaX : 1e30);
  let sideZ = stepZ > 0 ? (mz + 1 - y0) * deltaZ : (stepZ < 0 ? (y0 - mz) * deltaZ : 1e30);

  let inDoor = false;
  let entryT = 0;
  let ex = 0, ez = 0, enx = -ux, enz = -uz;
  let lastT = 0;
  let lastNx = -ux, lastNz = -uz;

  for (let iter = 0; iter < 128; iter++) {
    const tTile = tileAt(mx, mz);
    const isDoor = tTile === TILE_DOOR;
    if (iter > 0 && isDoor && !inDoor) {
      inDoor = true;
      entryT = lastT;
      ex = x0 + ux * lastT;
      ez = y0 + uz * lastT;
      enx = lastNx;
      enz = lastNz;
    } else if (inDoor && !isDoor) {
      return {
        entryT,
        exitT: lastT,
        ex,
        ez,
        enx,
        enz,
        hasExit: true,
        ox: x0 + ux * lastT,
        oz: y0 + uz * lastT,
        onx: -lastNx,
        onz: -lastNz,
      };
    }
    const nextT = Math.min(sideX, sideZ);
    if (nextT >= dist - 1e-4) break;
    lastT = nextT;
    if (sideX < sideZ) {
      sideX += deltaX;
      mx += stepX;
      lastNx = -stepX;
      lastNz = 0;
    } else {
      sideZ += deltaZ;
      mz += stepZ;
      lastNx = 0;
      lastNz = -stepZ;
    }
  }
  if (inDoor) {
    return {
      entryT,
      exitT: dist,
      ex,
      ez,
      enx,
      enz,
      hasExit: false,
      ox: x1,
      oz: y1,
      onx: ux,
      onz: uz,
    };
  }
  return null;
}


export function buildDoorPlankGeometry() {
  return mergePropParts([
    { g: vfxChamferBox(0.42, 0.044, 0.122, 0.008, 1), hex: 0x8c6642, glow: 0 },
    { g: vfxExtrudeXY([[0.18, -0.055], [0.30, -0.028], [0.27, 0.012], [0.32, 0.042], [0.18, 0.058]], 0.038, 0.005, 1), hex: 0x4d3826, glow: 0, rx: Math.PI / 2 },
    { g: vfxChamferBox(0.082, 0.050, 0.128, 0.006), hex: 0x363d47, glow: 0, px: -0.14 },
  ], true);
}


export function makeDebrisState(maxCount, defaultMaxAge) {
  const arr = [];
  for (let i = 0; i < maxCount; i++) {
    arr.push({
      active: false, bounced: false, settled: false, floorY: 0,
      x: 0, y: 0, z: 0,
      vx: 0, vy: 0, vz: 0,
      rx: 0, ry: 0, rz: 0,
      vrx: 0, vry: 0, vrz: 0,
      sx: 1, sy: 1, sz: 1,
      age: 0, maxAge: defaultMaxAge,
    });
  }
  return arr;
}
export function stepDebrisPool(state, maxCount, inst, dt, floorY, grav, bounceRest, restRz, fadeSec) {
  let activeCount = 0;
  let wroteColor = false;
  for (let i = 0; i < maxCount; i++) {
    const m = state[i];
    if (!m.active) continue;
    m.age += dt;
    if (m.age >= m.maxAge) {
      m.active = false;
      continue;
    }
    const itemFloor = m.floorY > 0 ? m.floorY : floorY;
    if (dt > 0 && !m.settled && (m.y > itemFloor || m.vy > 0)) {
      m.vy -= grav * dt;
      m.x += m.vx * dt;
      m.y += m.vy * dt;
      m.z += m.vz * dt;
      m.rx += m.vrx * dt;
      m.ry += m.vry * dt;
      m.rz += m.vrz * dt;
      if (m.y <= itemFloor) {
        m.y = itemFloor;
        if (!m.bounced) {
          m.bounced = true;
          m.vy = Math.abs(m.vy) * bounceRest;
          m.vx *= 0.42;
          m.vz *= 0.42;
          m.vrx *= 0.4;
          m.vry *= 0.45;
          m.vrz *= 0.4;
          if (m.vy < 0.2) {
            m.vx = 0; m.vy = 0; m.vz = 0;
            m.vrx = 0; m.vry = 0; m.vrz = 0;
          }
        } else {
          m.vx = 0; m.vy = 0; m.vz = 0;
          m.vrx = 0; m.vry = 0; m.vrz = 0;
        }
      }
    } else if (dt > 0 && !m.settled && m.bounced) {
      const dRx = Math.atan2(Math.sin(-m.rx), Math.cos(-m.rx));
      const dRz = Math.atan2(Math.sin(restRz - m.rz), Math.cos(restRz - m.rz));
      const aSet = Math.min(1, dt * 16);
      m.rx += dRx * aSet;
      m.rz += dRz * aSet;
      if (Math.abs(dRx) < 0.02 && Math.abs(dRz) < 0.02) {
        m.rx = 0; m.rz = restRz; m.settled = true;
      }
    }
    const rem = m.maxAge - m.age;
    const sc = rem < fadeSec ? clamp(rem / fadeSec, 0, 1) : 1.0;
    _magDummy.position.set(m.x, m.y, m.z);
    _magDummy.rotation.set(m.rx, m.ry, m.rz);
    _magDummy.scale.set(m.sx * sc, m.sy * sc, m.sz * sc);
    _magDummy.updateMatrix();
    const slotIdx = activeCount++;
    inst.setMatrixAt(slotIdx, _magDummy.matrix);
    if (m.color >= 0 && typeof inst.setColorAt === 'function') {
      inst.setColorAt(slotIdx, _col.setHex(m.color));
      wroteColor = true;
    }
  }
  inst.count = activeCount;
  inst.visible = activeCount > 0;
  if (activeCount > 0) inst.instanceMatrix.needsUpdate = true;
  if (wroteColor && inst.instanceColor) inst.instanceColor.needsUpdate = true;
}

