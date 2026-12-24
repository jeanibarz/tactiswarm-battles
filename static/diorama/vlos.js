/**
 * viewer/diorama/vlos.js — Shared vertical line-of-sight & honest-view fog-of-war math.
 *
 * Pure, DOM-free, Three.js-free, zero-allocation ES module shared by both the 2D radar
 * (`viewer/index.html`) and the 2.5D isometric diorama (`viewer/diorama3d.js`).
 *
 * Mirrors `ts_agent_sight_z`, `low_cover_occludes_dir`, `low_cover_occludes_z`, and
 * `ts_prone_muzzle_flash_visible` in `sim/tactiswarm_core.c` so viewer fog-of-war
 * (spectator team POV and Human Drop-In) matches the live C99/CUDA simulator over
 * waist-high `TILE_LOW_COVER` (0.90 m sandbags).
 */

export const TILE_WALL = 1;
export const TILE_THIN_COVER = 2;
export const TILE_LOW_COVER = 7;
export const TILE_DOOR = 8;
export const SMOKE_CQB_VIS_RANGE = 2.20;
export const SMOKE_INTERIOR_VIS_RANGE = 2.50;
const _SM_MAX = 16;
const _smIn = new Float64Array(_SM_MAX);
const _smOut = new Float64Array(_SM_MAX);
export const LOW_COVER_HEIGHT_M = 0.90;
export const SIGHT_Z_EPS = 1e-3;
export const LOW_COVER_H = LOW_COVER_HEIGHT_M - SIGHT_Z_EPS;

export const SIGHT_Z_STAND = 1.60;
export const SIGHT_Z_CROUCH = 1.15;
export const SIGHT_Z_PRONE = 0.35;
export const BORE_Z_OFFSET = 0.08;
export const BORE_Z_STAND = 1.52;
export const BORE_Z_CROUCH = 1.07;
export const BORE_Z_PRONE = 0.27;
export const CHEST_Z_STAND = 1.10;
export const CHEST_Z_CROUCH = 0.78;
export const CHEST_Z_PRONE = 0.24;
export const SIGHT_Z_OVERHEAD = 9.0;
export const LOW_COVER_SHOOTER_R = 1.50;
export const AIM_Z_MARGIN = 0.05;
export const COVER_EXPOSED_MIN_OCCLUDE = 0.10;
export const PRONE_MUZZLE_FLASH_Z = 1.05;
export const FLASH_BURST_Z = 1.00;
export const LEAN_OFFSET = 0.35;
export const PRONE_CONCEAL_RANGE_MULT = 0.45;
export const DEFAULT_VISION_RANGE = 200.0;
export const BLIND_VISION_RANGE = 3.0;
export const BLIND_RECOVER_TICKS = 12;
export const BLIND_RECOVER_MAX_VR = 26.0;

/**
 * Vision range (m) while flash-blinded, mirroring `ts_blind_vision_range` in
 * `sim/core_los_acoustics.inc`: clamped at 3.0 m under `legacyFlash` or `blindTicks >= 12`,
 * quadratic recovery back toward `min(baseVr, 26.0)` during the final 12 ticks.
 */
export function blindVisionRange(blindTicks, baseVr, legacyFlash = false) {
  if (!(blindTicks > 0) || baseVr <= BLIND_VISION_RANGE) return baseVr;
  if (legacyFlash || blindTicks >= BLIND_RECOVER_TICKS) return BLIND_VISION_RANGE;
  const capVr = Math.min(baseVr, BLIND_RECOVER_MAX_VR);
  if (capVr <= BLIND_VISION_RANGE) return capVr;
  const t = (BLIND_RECOVER_TICKS - blindTicks) / BLIND_RECOVER_TICKS;
  return BLIND_VISION_RANGE + (capVr - BLIND_VISION_RANGE) * (t * t);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapPi(a) {
  let r = ((a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (r < -Math.PI) r += Math.PI * 2;
  return r;
}

/**
 * Sight height (m) of an operator from its effective posture snapshot flags.
 * Matches `ts_agent_sight_z` in `sim/tactiswarm_core.c`:
 *   vaulting -> 1.60 m, prone -> 0.35 m, crouched -> 1.15 m, standing -> 1.60 m.
 * Note: during posture shifts, C99 keeps `prone=false, crouched=true` while dropping
 * prone (1.15 m) and `prone=true` while getting up (0.35 m), so `posture_shift` is
 * intentionally not consulted here.
 */
export function agentSightZ(ag) {
  if (!ag) return SIGHT_Z_STAND;
  if (ag.vaulting) return SIGHT_Z_STAND;
  if (ag.prone) return SIGHT_Z_PRONE;
  return ag.crouched ? SIGHT_Z_CROUCH : SIGHT_Z_STAND;
}

/**
 * Weapon bore (muzzle) height (m) for outgoing hitscan shots: `BORE_Z_OFFSET` (0.08 m)
 * below eye height, mirroring `ts_agent_bore_z` in `sim/tactiswarm_core.c`:
 *   vaulting -> 1.52 m, prone -> 0.27 m, crouched -> 1.07 m, standing -> 1.52 m.
 */
export function agentBoreZ(ag) {
  if (!ag) return BORE_Z_STAND;
  if (ag.vaulting) return BORE_Z_STAND;
  if (ag.prone) return BORE_Z_PRONE;
  return ag.crouched ? BORE_Z_CROUCH : BORE_Z_STAND;
}

/**
 * Center-of-mass chest aim height (m) for a posture (matches `operators.js` rigs,
 * strictly below `agentSightZ` so exposed-fraction hits rise over low cover naturally).
 */
export function agentChestZ(ag) {
  if (!ag) return CHEST_Z_STAND;
  if (ag.vaulting) return CHEST_Z_STAND;
  if (ag.prone) return CHEST_Z_PRONE;
  return ag.crouched ? CHEST_Z_CROUCH : CHEST_Z_STAND;
}

/**
 * Target sight height (m) for visibility queries against an enemy operator.
 * When a prone operator fired a firearm within the last 4 ticks (`prone_revealed`),
 * their muzzle-flash / dust plume rises to `PRONE_MUZZLE_FLASH_Z` (1.05 m), matching
 * `ts_prone_muzzle_flash_visible` in `sim/tactiswarm_core.c` (strictly one-way:
 * observer sight height stays `agentSightZ(observer)`).
 */
export function targetAgentSightZ(ag) {
  const z = agentSightZ(ag);
  if (ag && ag.prone_revealed && z < PRONE_MUZZLE_FLASH_Z) {
    return PRONE_MUZZLE_FLASH_Z;
  }
  return z;
}

/**
 * True when `target` is an enemy operator holding a stationary, non-firing prone
 * silhouette (`prone_concealed`, bit 6 of C99 `acrouched`). Friendly teammates
 * keep full IFF spotting range.
 */
export function isProneConcealedTarget(observer, target) {
  if (!target || typeof target !== 'object' || !target.prone_concealed) return false;
  if (observer && typeof observer.team === 'number' && typeof target.team === 'number') {
    if (observer.team === target.team) return false;
  }
  return true;
}

/**
 * Honest-view fog-of-war gate for displaying a `CONCEALED` (`prone_concealed`) badge.
 * `humanActive` always locks Honest View to Red (team 0), even when `viewMode === 'xray'`,
 * so a spotted Blue enemy never leaks its cooldown/speed state during Drop-In.
 */
export function canShowConcealTag(viewMode, team, humanActive = false) {
  if (humanActive) return team === 0;
  if (viewMode === 'blue') return team === 1;
  if (viewMode === 'red') return team === 0;
  return true;
}

/**
 * Effective spotting range (m) from `observer` to `target`, mirroring
 * `ts_target_spot_range` in `sim/tactiswarm_core.c` (`0.45x` against a stationary,
 * non-firing enemy prone silhouette).
 */
export function targetSpotRange(
  observer,
  target,
  visRange,
  legacyFlash = false,
  smokeCqbLos = false,
  tacticalRealism = true,
) {
  let effVr = visRange;
  const inSmoke = Boolean(tacticalRealism && observer && observer.in_smoke);
  if (inSmoke) {
    const smkCap = smokeCqbLos ? SMOKE_CQB_VIS_RANGE : SMOKE_INTERIOR_VIS_RANGE;
    if (smkCap < effVr) effVr = smkCap;
  }
  const blinded = Boolean(observer && observer.blind_ticks > 0);
  if (blinded) {
    const bVr = blindVisionRange(observer.blind_ticks, visRange, legacyFlash);
    if (bVr < effVr) effVr = bVr;
  }
  if (visRange >= DEFAULT_VISION_RANGE && !blinded && !inSmoke) {
    return effVr;
  }
  return isProneConcealedTarget(observer, target) ? effVr * PRONE_CONCEAL_RANGE_MULT : effVr;
}

/**
 * Directed 2D DDA checking whether the 3D segment (x0, y0, z0) -> (x1, y1, z1)
 * dips below `LOW_COVER_H` inside any `TILE_LOW_COVER` cell it crosses.
 * Mirrors `low_cover_occludes_dir` in `sim/tactiswarm_core.c`.
 */
export function lowCoverOccludesDir(tiles, mapW, mapH, x0, y0, z0, x1, y1, z1) {
  if (z0 >= LOW_COVER_H && z1 >= LOW_COVER_H) return false;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist2 = dx * dx + dy * dy;
  if (!(dist2 >= 1e-8)) return false;

  const dist = Math.sqrt(dist2);
  const invD = 1 / dist;
  const ux = dx * invD;
  const uy = dy * invD;
  const dzPerM = (z1 - z0) * invD;

  let mapX = Math.floor(x0);
  let mapY = Math.floor(y0);
  const deltaX = Math.abs(ux) > 1e-7 ? Math.abs(1 / ux) : 1e30;
  const deltaY = Math.abs(uy) > 1e-7 ? Math.abs(1 / uy) : 1e30;
  let stepX;
  let sideX;
  let stepY;
  let sideY;
  if (ux < 0) {
    stepX = -1;
    sideX = (x0 - mapX) * deltaX;
  } else {
    stepX = 1;
    sideX = (mapX + 1 - x0) * deltaX;
  }
  if (uy < 0) {
    stepY = -1;
    sideY = (y0 - mapY) * deltaY;
  } else {
    stepY = 1;
    sideY = (mapY + 1 - y0) * deltaY;
  }

  let tIn = 0;
  const maxIter = Math.max(140, mapW + mapH + 16);
  for (let iter = 0; iter < maxIter; iter++) {
    const tOut = Math.min(Math.min(sideX, sideY), dist);
    if (
      mapX >= 0 &&
      mapY >= 0 &&
      mapX < mapW &&
      mapY < mapH &&
      tiles[mapY * mapW + mapX] === TILE_LOW_COVER
    ) {
      const zIn = z0 + dzPerM * tIn;
      const zOut = z0 + dzPerM * tOut;
      if (Math.min(zIn, zOut) < LOW_COVER_H) return true;
    }
    if (tOut >= dist) break;
    tIn = tOut;
    if (sideX < sideY) {
      sideX += deltaX;
      mapX += stepX;
    } else {
      sideY += deltaY;
      mapY += stepY;
    }
  }
  return false;
}

/**
 * Symmetric vertical occlusion test over `TILE_LOW_COVER` (walked in both directions so
 * exact cell-corner rays are strictly reciprocal, matching `low_cover_occludes_z` in C99).
 */
export function lowCoverOccludesZ(tiles, mapW, mapH, x0, y0, z0, x1, y1, z1) {
  if (!tiles || mapW <= 0 || mapH <= 0) return false;
  if (z0 >= LOW_COVER_H && z1 >= LOW_COVER_H) return false;
  return (
    lowCoverOccludesDir(tiles, mapW, mapH, x0, y0, z0, x1, y1, z1) ||
    lowCoverOccludesDir(tiles, mapW, mapH, x1, y1, z1, x0, y0, z0)
  );
}

/**
 * Single-direction DDA pass for `lowCoverMinZ`, mirroring `ts_low_cover_min_z_dir`
 * in `sim/tactiswarm_core.c` (skips zero-chord corner grazes `<= 1e-4 m` and exempts
 * upright shooters `origZ0 >= 0.90 m` shooting over their own cover `< 1.50 m`).
 */
function lowCoverMinZDir(
  tiles,
  mapW,
  mapH,
  ax,
  ay,
  bx,
  by,
  origX0,
  origY0,
  origZ0,
  dist,
  isReverse,
  zMinInit,
) {
  const H = LOW_COVER_HEIGHT_M;
  const minShooterD2 = LOW_COVER_SHOOTER_R * LOW_COVER_SHOOTER_R;
  const invD = 1 / dist;
  const ux = (bx - ax) * invD;
  const uy = (by - ay) * invD;

  let mapX = Math.floor(ax);
  let mapY = Math.floor(ay);
  const deltaX = Math.abs(ux) > 1e-7 ? Math.abs(1 / ux) : 1e30;
  const deltaY = Math.abs(uy) > 1e-7 ? Math.abs(1 / uy) : 1e30;
  let stepX;
  let sideX;
  let stepY;
  let sideY;
  if (ux < 0) {
    stepX = -1;
    sideX = (ax - mapX) * deltaX;
  } else {
    stepX = 1;
    sideX = (mapX + 1 - ax) * deltaX;
  }
  if (uy < 0) {
    stepY = -1;
    sideY = (ay - mapY) * deltaY;
  } else {
    stepY = 1;
    sideY = (mapY + 1 - ay) * deltaY;
  }

  let zMin = zMinInit;
  let tIn = 0;
  const maxIter = Math.max(140, mapW + mapH + 16);
  for (let iter = 0; iter < maxIter; iter++) {
    const tOut = Math.min(Math.min(sideX, sideY), dist);
    if (
      mapX >= 0 &&
      mapY >= 0 &&
      mapX < mapW &&
      mapY < mapH &&
      tiles[mapY * mapW + mapX] === TILE_LOW_COVER
    ) {
      const tFwdIn = isReverse ? Math.max(0, dist - tOut) : tIn;
      const tFwdOut = isReverse ? Math.max(0, dist - tIn) : tOut;
      if (tFwdOut - tFwdIn > 1e-4) {
        let exempt = false;
        if (origZ0 >= H) {
          const dsx = mapX + 0.5 - origX0;
          const dsy = mapY + 0.5 - origY0;
          if (dsx * dsx + dsy * dsy < minShooterD2) {
            exempt = true;
          }
        }
        if (!exempt) {
          let zCell;
          if (origZ0 < H) {
            zCell = tFwdIn <= 1e-12 ? 1e9 : origZ0 + (H - origZ0) * (dist / tFwdIn);
          } else {
            zCell = tFwdOut <= 1e-12 ? 0 : origZ0 + (H - origZ0) * (dist / tFwdOut);
          }
          if (zCell > zMin) {
            zMin = zCell;
          }
        }
      }
    }
    if (tOut >= dist) break;
    tIn = tOut;
    if (sideX < sideY) {
      sideX += deltaX;
      mapX += stepX;
    } else {
      sideY += deltaY;
      mapY += stepY;
    }
  }
  return zMin;
}

/**
 * Two-pass symmetric DDA returning the lowest unoccluded height `z_min` (m) at `(x1, y1)`
 * seen from `(x0, y0, z0)` over `TILE_LOW_COVER`. Mirrors `ts_low_cover_min_z` in
 * `sim/tactiswarm_core.c` with zero heap allocations.
 */
export function lowCoverMinZ(tiles, mapW, mapH, x0, y0, z0, x1, y1) {
  if (!tiles || mapW <= 0 || mapH <= 0) return 0;
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(z0) || !Number.isFinite(x1) || !Number.isFinite(y1)) {
    return 0;
  }
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist2 = dx * dx + dy * dy;
  if (!(dist2 >= 1e-8)) return 0;
  const dist = Math.sqrt(dist2);
  let zMin = 0;
  zMin = lowCoverMinZDir(tiles, mapW, mapH, x0, y0, x1, y1, x0, y0, z0, dist, false, zMin);
  zMin = lowCoverMinZDir(tiles, mapW, mapH, x1, y1, x0, y0, x0, y0, z0, dist, true, zMin);
  return zMin;
}

/**
 * Visible aim height (m) on a target with chest height `zChest` and head height `zTop`
 * given low-cover shadow height `zMin`. Returns `-1` when fully occluded (`zMin > zTop`).
 * Mirrors `ts_visible_aim_z` in `sim/tactiswarm_core.c`.
 */
export function visibleAimZ(zMin, zChest, zTop) {
  if (zMin > zTop) return -1;
  return Math.min(Math.max(zMin + AIM_Z_MARGIN, zChest), zTop);
}

/**
 * Exposed vertical fraction `f in [0, 1]` above `LOW_COVER` shadow `zMin` for a target
 * of height `zTop`, ignoring `< 10%` shin/ankle slivers (`f > 0.90 -> 1.0`).
 * Mirrors `ts_cover_exposed_frac` in `sim/tactiswarm_core.c`.
 */
export function coverExposedFrac(zMin, zTop) {
  if (!(zTop > 1e-6)) return 0;
  const rawF = clamp((zTop - zMin) / zTop, 0, 1);
  return rawF > 1 - COVER_EXPOSED_MIN_OCCLUDE ? 1 : rawF;
}

/**
 * Compute 2.5D body-hit tracer/impact height (m) for a visible victim struck by a round
 * (`hitKind` 3 body, 4 kill, 6 helmet dink, 7 shield). Projects `zMin` over crossed
 * `LOW_COVER` tiles from `(x0, y0, shooterZ)` so shots over sandbags land on the exposed
 * upper torso/head (`max(z_min + 0.05, chest)`) and shots on prone operators strike low
 * instead of floating at chest height. Never returns a subterranean `< 0` height.
 */
export function computeBodyHitY(
  tiles,
  mapW,
  mapH,
  x0,
  y0,
  shooterZ,
  x1,
  y1,
  victim,
  hitKind,
  fallbackY = 0.95,
) {
  if (!victim || typeof victim !== 'object') return fallbackY;
  const top = agentSightZ(victim);
  const baseChest = agentChestZ(victim);
  const chest = hitKind === 6 ? Math.max(baseChest, top - 0.10) : baseChest;
  const sz = Number.isFinite(shooterZ) ? shooterZ : BORE_Z_STAND;
  const zMin = lowCoverMinZ(tiles, mapW, mapH, x0, y0, sz, x1, y1);
  const aim = visibleAimZ(zMin, chest, top);
  return aim >= 0 && Number.isFinite(aim) ? aim : top;
}

/**
 * Honest-view squad visibility check combining each observer's live 24-ray 2D vision fan
 * (walls, thin cover, closed doors, smoke, flash blindness) with vertical `LOW_COVER` LOS.
 *
 * Zero-allocation hot path:
 * - `targetOrZ` may be:
 *   - an agent snapshot object -> uses `targetAgentSightZ(targetOrZ)` (respects prone & 1.05 m muzzle-flash reveal)
 *   - a finite number -> uses that explicit target height in metres (e.g. `FLASH_BURST_Z = 1.00`)
 *   - `null` / `undefined` -> height-free point query (skips `LOW_COVER` occlusion, e.g. bomb sites / tall smoke)
 */
/**
 * Exact 2D Amanatides & Woo DDA checking whether WALL, THIN_COVER, or closed DOOR
 * blocks the sightline (x0, y0) -> (x1, y1), mirroring C99 `raycast_tiles_ex` in
 * `has_los_tiles_z` (280 steps covers a full 128x128 diagonal).
 */
export function solidTileBlocksLos(tiles, mapW, mapH, x0, y0, x1, y1) {
  if (!tiles || mapW <= 0 || mapH <= 0) return false;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  if (!(dist >= 1e-4)) return false;
  const invD = 1 / dist;
  const ux = dx * invD;
  const uy = dy * invD;

  let mapX = Math.floor(x0);
  let mapY = Math.floor(y0);
  const deltaX = Math.abs(ux) > 1e-7 ? Math.abs(1 / ux) : 1e30;
  const deltaY = Math.abs(uy) > 1e-7 ? Math.abs(1 / uy) : 1e30;
  let stepX;
  let sideX;
  let stepY;
  let sideY;
  if (ux < 0) {
    stepX = -1;
    sideX = (x0 - mapX) * deltaX;
  } else {
    stepX = 1;
    sideX = (mapX + 1 - x0) * deltaX;
  }
  if (uy < 0) {
    stepY = -1;
    sideY = (y0 - mapY) * deltaY;
  } else {
    stepY = 1;
    sideY = (mapY + 1 - y0) * deltaY;
  }

  const lim = dist - 1e-3;
  const maxIter = Math.max(280, (mapW + mapH) * 2 + 16);
  for (let iter = 0; iter < maxIter; iter++) {
    let t;
    if (sideX < sideY) {
      t = sideX;
      sideX += deltaX;
      mapX += stepX;
    } else {
      t = sideY;
      sideY += deltaY;
      mapY += stepY;
    }
    if (t >= lim) return false;
    if (mapX < 0 || mapX >= mapW || mapY < 0 || mapY >= mapH) return true;
    const tile = tiles[mapY * mapW + mapX];
    if (tile === TILE_WALL || tile === TILE_THIN_COVER || tile === TILE_DOOR) return true;
  }
  return false;
}

/**
 * Exact smoke occlusion check mirroring `has_los_tiles_z` / `ts_ray_smoke_cutoff_list`:
 * - When `smokeCqbLos` is true: merges overlapping smoke chords and blocks if total > 2.20 m.
 * - Otherwise: legacy binary circle check (blocks if ray passes within `r` of any active smoke).
 */
export function smokeBlocksLos(smokes, x0, y0, x1, y1, smokeCqbLos = false) {
  if (!smokes || smokes.length === 0) return false;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  if (!(dist >= 1e-4)) return false;
  const invD = 1 / dist;
  const ux = dx * invD;
  const uy = dy * invD;

  if (!smokeCqbLos) {
    for (let s = 0; s < smokes.length; s++) {
      const sm = smokes[s];
      if (!sm || sm.active === false || sm.active === 0) continue;
      const r = sm.r ?? sm.radius ?? 0;
      if (!(r > 0)) continue;
      const proj = clamp((sm.x - x0) * ux + (sm.y - y0) * uy, 0, dist);
      const ex = x0 + proj * ux - sm.x;
      const ey = y0 + proj * uy - sm.y;
      if (ex * ex + ey * ey <= r * r) return true;
    }
    return false;
  }

  let m = 0;
  for (let s = 0; s < smokes.length && m < _SM_MAX; s++) {
    const sm = smokes[s];
    if (!sm || sm.active === false || sm.active === 0) continue;
    const r = sm.r ?? sm.radius ?? 0;
    if (!(r > 0)) continue;
    const cx = sm.x - x0;
    const cy = sm.y - y0;
    const perp = cx * uy - cy * ux;
    const disc = r * r - perp * perp;
    if (disc <= 0) continue;
    const proj = cx * ux + cy * uy;
    const half = Math.sqrt(disc);
    const a = proj - half > 0 ? proj - half : 0;
    const b = proj + half < dist ? proj + half : dist;
    if (b > a) {
      _smIn[m] = a;
      _smOut[m] = b;
      m++;
    }
  }
  if (m === 0) return false;
  if (m === 1) return (_smOut[0] - _smIn[0]) > SMOKE_CQB_VIS_RANGE;

  for (let k = 1; k < m; k++) {
    const ke = _smIn[k];
    const kx = _smOut[k];
    let j = k - 1;
    while (j >= 0 && _smIn[j] > ke) {
      _smIn[j + 1] = _smIn[j];
      _smOut[j + 1] = _smOut[j];
      j--;
    }
    _smIn[j + 1] = ke;
    _smOut[j + 1] = kx;
  }

  let curEnd = 0;
  let accum = 0;
  for (let k = 0; k < m; k++) {
    const effT0 = _smIn[k] > curEnd ? _smIn[k] : curEnd;
    if (_smOut[k] <= effT0) continue;
    accum += _smOut[k] - effT0;
    if (accum > SMOKE_CQB_VIS_RANGE) return true;
    curEnd = _smOut[k];
  }
  return false;
}

export function isPointVisibleToSquad(
  px,
  py,
  observers,
  obsCount,
  baseFovDeg,
  visRange,
  tiles = null,
  mapW = 64,
  mapH = 64,
  targetOrZ = null,
  legacyFlash = false,
  smokes = null,
  smokeCqbLos = false,
  tacticalRealism = true,
) {
  let hasTargetZ = false;
  let targetZ = SIGHT_Z_STAND;
  let tx = px;
  let ty = py;
  if (typeof targetOrZ === 'number' && Number.isFinite(targetOrZ)) {
    hasTargetZ = true;
    targetZ = targetOrZ;
  } else if (targetOrZ && typeof targetOrZ === 'object') {
    hasTargetZ = true;
    targetZ = targetAgentSightZ(targetOrZ);
    // Match C99 lean target eye position for upright leaning targets
    const tLean = targetOrZ.lean | 0;
    if (tLean !== 0 && !targetOrZ.prone && !targetOrZ.vaulting) {
      const tAim = targetOrZ.aim || 0;
      tx = px + tLean * -Math.sin(tAim) * LEAN_OFFSET;
      ty = py + tLean * Math.cos(tAim) * LEAN_OFFSET;
    }
  }

  for (let i = 0; i < obsCount; i++) {
    const ag = observers[i];
    if (!ag || !ag.alive) continue;

    // Match C99 lean observer eye position (`ts_get_render_snapshot` casts `ag.rays` from `(lx, ly)`).
    let ox = ag.x;
    let oy = ag.y;
    const oLean = ag.lean | 0;
    if (oLean !== 0 && !ag.prone && !ag.vaulting) {
      const oAim = ag.aim || 0;
      ox += oLean * -Math.sin(oAim) * LEAN_OFFSET;
      oy += oLean * Math.cos(oAim) * LEAN_OFFSET;
    }

    const dx = tx - ox;
    const dy = ty - oy;
    const dist = Math.hypot(dx, dy);
    const targetObj = targetOrZ && typeof targetOrZ === 'object' ? targetOrZ : null;
    const concealedEnemy = isProneConcealedTarget(ag, targetObj);
    let maxVr = visRange;
    if (tacticalRealism && ag.in_smoke) {
      const smkCap = smokeCqbLos ? SMOKE_CQB_VIS_RANGE : SMOKE_INTERIOR_VIS_RANGE;
      if (smkCap < maxVr) maxVr = smkCap;
    }
    if (ag.blind_ticks > 0) {
      const bVr = blindVisionRange(ag.blind_ticks, visRange, legacyFlash);
      if (bVr < maxVr) maxVr = bVr;
    }
    const spotRange = concealedEnemy
      ? targetSpotRange(ag, targetObj, visRange, legacyFlash, smokeCqbLos, tacticalRealism)
      : maxVr;
    if (dist < 0.85) {
      if ((concealedEnemy || maxVr < visRange) && dist > spotRange) continue;
      if (!hasTargetZ || !lowCoverOccludesZ(tiles, mapW, mapH, ox, oy, agentSightZ(ag), tx, ty, targetZ)) {
        return true;
      }
      continue;
    }
    if (dist > spotRange + ((concealedEnemy || maxVr < visRange) ? 0 : 0.6)) continue;

    const fov = baseFovDeg + (ag.role === 2 ? 20 : 0);
    const half = (fov * Math.PI) / 360;
    const rel = wrapPi(Math.atan2(dy, dx) - ag.aim);
    if (Math.abs(rel) > half + 0.05) continue;

    if (tiles && mapW > 0 && mapH > 0) {
      // Exact tile DDA eliminates 24-ray angular gaps at long range (e.g. 2x2 crates at 30m+).
      if (solidTileBlocksLos(tiles, mapW, mapH, ox, oy, tx, ty)) continue;
    }
    if (smokes && smokes.length > 0 && smokeBlocksLos(smokes, ox, oy, tx, ty, smokeCqbLos)) {
      continue;
    }
    // Keep 24-ray fan distance as an extra AND gate so observer eff_vr caps (e.g. slew blur)
    // remain enforced without leaking behind narrow cover.
    const rays = ag.rays;
    if (rays && rays.length > 0) {
      const frac = ((rel + half) / Math.max(1e-5, 2 * half)) * (rays.length - 1);
      const i0 = clamp(Math.floor(frac), 0, rays.length - 1);
      const i1 = clamp(i0 + 1, 0, rays.length - 1);
      const al = clamp(frac - i0, 0, 1);
      const d0 = Math.hypot(rays[i0][0] - ox, rays[i0][1] - oy);
      const d1 = Math.hypot(rays[i1][0] - ox, rays[i1][1] - oy);
      const rDist = d0 * (1 - al) + d1 * al;
      if (dist > rDist + 0.95) continue;
    }

    if (hasTargetZ && lowCoverOccludesZ(tiles, mapW, mapH, ox, oy, agentSightZ(ag), tx, ty, targetZ)) {
      continue;
    }
    return true;
  }
  return false;
}
