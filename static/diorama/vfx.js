/**
 * Diorama VFX: everything transient or atmospheric in the 2.5D view.
 *
 * One stateless GPU particle shader drives tracers, muzzle flashes, impacts, debris,
 * shockwaves and explosions: each particle is one instanced quad whose whole life
 * (ballistic flight, bounce, settle, fade) is computed in the vertex shader from its
 * spawn record, so the CPU only writes a record into a ring buffer when it spawns.
 * Two layers share that shader: additive (light: fire, sparks, tracers) and
 * alpha-blended (matter: chips, planks, casings, dust).
 *
 * Smoke clouds are frame-driven instanced noise billboards (same noise code), and
 * battle damage is a pooled instanced decal mesh keyed by sim tick so that scrubbing
 * back in time hides marks that have not happened yet.
 *
 * Fog-of-war rule: anything that could reveal hidden information goes through
 * deps.isVisibleInView before it spawns.
 *
 * Coordinates: sim (x, y) -> three (x, height, y).
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, SUN_DIR, HDR, setOverlay } from './common.js?v=25';
import { buildVisibleNameplates, resolveNameplateLayout, resolveLabelTier, planQuietLabel } from '../broadcast/nameplates.js?v=1';
import { TILE_WALL, TILE_THIN_COVER, TILE_LOW_COVER, TILE_DOOR } from './env_bake.js?v=29';
import {
  agentBoreZ,
  computeBodyHitY,
  FLASH_BURST_Z,
  PRONE_MUZZLE_FLASH_Z,
  SIGHT_Z_STAND,
} from './vlos.js?v=28';


import {
  CANISTER_FUSE_TICKS, CANISTER_REST_Y, CANISTER_RELEASE_Y,
  canisterLandTick, canisterHeight, createCanisterTracker,
  computeUtilityVfxPlan, computeSmokeVentJet, computeBlindDazeState,
  computeObjectiveVfxPlan, computeHealTriagePlan,
  buildCanisterGeometry, makeCanisterMaterial,
} from './vfx_canisters.js?v=2';
import {
  COVER_STOP_REACH, JERSEY_FACE_HALF, CRATE_FACE_HALF,
  classifyCoverStop, findDoorCrossing,
  buildDoorPlankGeometry, makeDebrisState, stepDebrisPool,
} from './vfx_cover_breach.js?v=5';
import {
  WEAPON_EJECT_SPEC, computeEjectionPort, shouldDropSpentMag, K_GLOW, K_SPARK, K_STAR, K_CHIP, K_RING, K_PUFF, K_BEAM, K_POOL, K_CONE, K_ARC, STRIDE, FLOOR_Y, TRACER_Y, SMOKE_TTL_TICKS, TICKS_PER_SEC, LEGACY_FUSE_TICKS, MAX_SMOKES, MAX_FLASH_CANISTERS, MAX_MAGS, MAX_HULLS, MAX_PLANKS, MAX_HEAL_TETHERS, MAX_DROPS, MAX_GHOSTS, MAX_FRAME_RINGS, MAX_SOUND_RINGS, MAX_NAMEPLATES, MAX_DECALS, MAX_GIB_HEAD, MAX_GIB_ARM, MAX_GIB_LEG, MAX_GIB_TORSO, MAX_GIB_FLESH, RADIO_COS_PITCH, RADIO_SIN_PITCH, NAMEPLATE_CANVAS_W, NAMEPLATE_CANVAS_H, PARTICLE_VERT, PARTICLE_FRAG, GHOST_HOLO_VERT, GHOST_HOLO_FRAG, HEAL_TETHER_VERT, HEAL_TETHER_FRAG, _col, _magDummy, lin, clamp, rnd, hash01, soundVisualRadius, traceRoundedRect, hexCss, createUnitCircleLineGeometry, createCornerBracketGeometry, mergePropParts, buildSpentMagGeometry, buildShotgunHullGeometry, buildBrassCasingGeometry, buildDropCradleGeometry, buildGhostGeometry, createWeaponTagTexture, _bakeCol, vfxLatheY,
} from './vfx_ballistics.js?v=4';
import {
  smooth01, bloodHash01, fallbackDismemberMask, eventHasDeathFlag, validWeaponId,
  classifyDeathKill, classifyBallisticHit, findBackSpatterWall,
  DECAL_VERT, DECAL_FRAG, DECAL_MUL_VERT, DECAL_MUL_FRAG,
  buildGibHeadGeometry, buildGibArmGeometry, buildGibLegGeometry, buildGibTorsoGeometry, buildGibFleshGeometry,
} from './vfx_blood_decals.js?v=8';
import { createSmokeSystem } from './vfx_smoke.js?v=5';
import { BLAST_KINDS, createBlastSystem } from './vfx_blast.js?v=3';
import { GUNFIRE_SPECS, createGunfireSystem, isDullCarbineShot } from './vfx_gunfire.js?v=2';

export {
  CANISTER_FUSE_TICKS, CANISTER_REST_Y, CANISTER_RELEASE_Y, canisterLandTick, canisterHeight, createCanisterTracker,
  COVER_STOP_REACH, JERSEY_FACE_HALF, CRATE_FACE_HALF, classifyCoverStop, findDoorCrossing,
  WEAPON_EJECT_SPEC, computeEjectionPort, shouldDropSpentMag,
  classifyDeathKill, classifyBallisticHit, findBackSpatterWall,
  computeUtilityVfxPlan, computeSmokeVentJet, computeBlindDazeState, computeObjectiveVfxPlan, computeHealTriagePlan,
};

// Era-6 physical-scale ballistic drag constants (/m) for spent-tracer visual fade.
export const TRACER_DRAG_K = Object.freeze([0.015, 0.0012, 0.00055, 0.0028]); // SG, AR, DMR, Pistol
export const TRACER_DRAG_FREE_DIST = 12.0; // CQB full-energy band (m); preserves V3D-2 <=12m golden tracers
export const TRACER_INTENSITY_FLOOR = 0.25;
export const TRACER_WIDTH_FLOOR = 0.55;
export const TRACER_CONT_MATCH_EPS = 0.05; // m: consecutive over-penetration segment endpoint tolerance

/**
 * Pure helper: compute visual beam attenuation for a firearm tracer at cumulative
 * distance `cumDist` (m) using Era-6 per-weapon drag constants with soft floors so
 * spent rounds stay readable at 100-180 m while reading visibly weaker than CQB.
 * Splits intensity via sqrt across `gainScale` and `alphaScale` so additive emission
 * (`col * a`) scales linearly with `intensity` while dimming both HDR gain and alpha.
 */
export function computeTracerDragFade(weapon, cumDist, out = null) {
  const k = (Number.isInteger(weapon) && weapon >= 0 && weapon < TRACER_DRAG_K.length)
    ? TRACER_DRAG_K[weapon]
    : TRACER_DRAG_K[1];
  const d = Number.isFinite(cumDist) ? Math.max(0, cumDist - TRACER_DRAG_FREE_DIST) : 0;
  const raw = Math.exp(-k * d);
  const intensity = TRACER_INTENSITY_FLOOR + (1 - TRACER_INTENSITY_FLOOR) * raw;
  const gainScale = Math.sqrt(intensity);
  const alphaScale = gainScale;
  const widthScale = TRACER_WIDTH_FLOOR + (1 - TRACER_WIDTH_FLOOR) * raw;
  if (out) {
    out.raw = raw;
    out.intensity = intensity;
    out.gainScale = gainScale;
    out.alphaScale = alphaScale;
    out.widthScale = widthScale;
    return out;
  }
  return { raw, intensity, gainScale, alphaScale, widthScale };
}

/**
 * Pure helper: true when tracer segment `tr` continues immediately from the
 * previous firearm segment emitted by the same owner/weapon/team on the same tick.
 * Excludes wall ricochets (`hitKind === 5`) so existing ricochet behavior stays
 * unchanged and is never double-delayed.
 */
export function isTracerContinuation(prev, owner, weapon, team, hitKind, x0, y0) {
  if (!prev || !prev.valid) return false;
  if (prev.hitKind === 5) return false;
  if (weapon === 4 || hitKind === 9 || hitKind === 10) return false;
  if (!Number.isInteger(owner) || owner < 0 || prev.owner !== owner) return false;
  if (prev.weapon !== weapon || prev.team !== team) return false;
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return false;
  const dx = x0 - prev.endX;
  const dy = y0 - prev.endY;
  const eps = TRACER_CONT_MATCH_EPS + 1e-9;
  return (dx * dx + dy * dy) <= eps * eps;
}

export const DROP_TAG_WORLD_Y = 1.05;
export const DROP_TAG_OCCLUDED_ALPHA = 0.28;
export const DROP_TAG_OCCLUDE_INNER_DIST = 0.85;
export const DROP_TAG_OCCLUDE_OUTER_DIST = 1.75;
export const DROP_TAG_FADE_RATE = 8.0;
// Match viewer/diorama/operators.js & ops_materials.js HUD quad constants (CSS px).
export const HUD_OFFSET_X_PX = -1.0;
export const HUD_OFFSET_Y_PX = 9.0;
export const HUD_WIDTH_PX = 33.0;
export const HUD_HEIGHT_PX = 13.0;
export const HUD_DEFAULT_WORLD_Y = 1.88;

/**
 * Pure helper: match `operators.js` `uHudScale` from viewport CSS height and camera aspect.
 */
export function computeHudScale(viewH, camera) {
  const safeH = Math.max(1, Number.isFinite(viewH) ? viewH : 1);
  const camW = camera && Number.isFinite(camera.right) && Number.isFinite(camera.left) ? (camera.right - camera.left) : 0;
  const camH = camera && Number.isFinite(camera.top) && Number.isFinite(camera.bottom) ? (camera.top - camera.bottom) : 0;
  const aspect = (camW > 0 && camH > 0)
    ? (camW / camH)
    : (camera && Number.isFinite(camera.aspect) && camera.aspect > 0 ? camera.aspect : 1);
  return clamp((safeH * aspect) / 900, 0.62, 1.0);
}

/**
 * Pure helper: project a visible living operator's overhead HP-bar, armor-bar,
 * role-glyph, and smoke-pip quad into an obstacle AABB in 2.5D orthographic
 * screen-Y space (`padPx` guards HUD_VS half-pixel snapping).
 */
export function projectOperatorHudObstacle(x, y, hudY, uPx, hudScale = 1, padPx = 0.5, out = null) {
  const ob = out || { x: 0, y: 0, halfW: 0, halfH: 0 };
  const safeHudY = Number.isFinite(hudY) ? hudY : HUD_DEFAULT_WORLD_Y;
  const safeScale = Number.isFinite(hudScale) ? hudScale : 1;
  const s = safeScale * uPx;
  const pad = Math.max(0, padPx) * uPx;
  const anchorSy = safeHudY * RADIO_COS_PITCH - y * RADIO_SIN_PITCH;
  ob.x = x + HUD_OFFSET_X_PX * s;
  ob.y = anchorSy + HUD_OFFSET_Y_PX * s;
  ob.halfW = HUD_WIDTH_PX * 0.5 * s + pad;
  ob.halfH = HUD_HEIGHT_PX * 0.5 * s + pad;
  return ob;
}

/**
 * Pure helper: project a visible dropped-weapon tag sprite into an obstacle AABB
 * for `resolveNameplateLayout` in 2.5D orthographic screen-Y space.
 */
export function projectDropTagObstacle(x, y, tagW, tagH, out = null) {
  const ob = out || { x: 0, y: 0, halfW: 0, halfH: 0 };
  ob.x = x;
  ob.y = DROP_TAG_WORLD_Y * RADIO_COS_PITCH - y * RADIO_SIN_PITCH;
  ob.halfW = tagW * 0.5;
  ob.halfH = tagH * 0.5;
  return ob;
}

/**
 * Pure helper: deterministically shift a dropped-weapon tag AABB (in 2.5D
 * orthographic screen-Y space) clear of living visible operator HUD/body boxes,
 * bomb-site chips, and previously placed drop tags. Returns the original center
 * unchanged when clear.
 */
export function resolveDropTagLayout(anchorX, anchorY, halfW, halfH, padX, padY, obstacles, bounds = null, out = null) {
  const res = out || { x: anchorX, y: anchorY, nudged: false };
  // Leave off-screen drops untouched at their anchor (never pin tags to the viewport border).
  if (bounds) {
    if (
      (Number.isFinite(bounds.minX) && anchorX + halfW < bounds.minX)
      || (Number.isFinite(bounds.maxX) && anchorX - halfW > bounds.maxX)
      || (Number.isFinite(bounds.minY) && anchorY + halfH < bounds.minY)
      || (Number.isFinite(bounds.maxY) && anchorY - halfH > bounds.maxY)
    ) {
      res.x = anchorX;
      res.y = anchorY;
      res.nudged = false;
      return res;
    }
  }
  const minX = bounds && Number.isFinite(bounds.minX) ? bounds.minX + halfW : -Infinity;
  const maxX = bounds && Number.isFinite(bounds.maxX) ? bounds.maxX - halfW : Infinity;
  const minY = bounds && Number.isFinite(bounds.minY) ? bounds.minY + halfH : -Infinity;
  const maxY = bounds && Number.isFinite(bounds.maxY) ? bounds.maxY - halfH : Infinity;
  const clampX = (x) => (minX > maxX ? (minX + maxX) * 0.5 : clamp(x, minX, maxX));
  const clampY = (y) => (minY > maxY ? (minY + maxY) * 0.5 : clamp(y, minY, maxY));

  const hitsAny = (cx, cy) => {
    if (!Array.isArray(obstacles)) return false;
    for (let i = 0; i < obstacles.length; i++) {
      const ob = obstacles[i];
      if (!ob) continue;
      if (Math.abs(cx - ob.x) < halfW + ob.halfW && Math.abs(cy - ob.y) < halfH + ob.halfH) {
        return true;
      }
    }
    return false;
  };
  if (!hitsAny(anchorX, anchorY)) {
    res.x = anchorX;
    res.y = anchorY;
    res.nudged = false;
    return res;
  }

  const bx = anchorX;
  const by = anchorY;
  let bestX = bx;
  let bestY = by;
  let bestCost = Infinity;
  const consider = (rx, ry) => {
    const cx = clampX(rx);
    const cy = clampY(ry);
    if (hitsAny(cx, cy)) return;
    const dx = cx - bx;
    const dy = cy - by;
    // Slight preference against pushing downward across operator silhouettes/rings.
    const cost = Math.hypot(dx, dy) + (dy < -1e-4 ? Math.abs(dy) * 0.35 : 0);
    if (cost < bestCost) {
      bestCost = cost;
      bestX = cx;
      bestY = cy;
    }
  };

  // 1. Tight edge-hug candidates around every colliding obstacle keep shifts minimal.
  for (let i = 0; i < obstacles.length; i++) {
    const ob = obstacles[i];
    if (!ob) continue;
    if (Math.abs(bx - ob.x) >= halfW + ob.halfW || Math.abs(by - ob.y) >= halfH + ob.halfH) continue;
    const leftX = ob.x - (ob.halfW + halfW + padX);
    const rightX = ob.x + (ob.halfW + halfW + padX);
    const upY = ob.y + (ob.halfH + halfH + padY);
    const downY = ob.y - (ob.halfH + halfH + padY);
    consider(bx, upY);
    consider(leftX, by);
    consider(rightX, by);
    consider(bx, downY);
    consider(leftX, upY);
    consider(rightX, upY);
    consider(leftX, downY);
    consider(rightX, downY);
  }

  // 2. Radial ring fallback when tightly sandwiched by multiple obstacles.
  if (!Number.isFinite(bestCost)) {
    const stepX = halfW + padX;
    const stepY = halfH + padY;
    for (let ring = 1; ring <= 6 && !Number.isFinite(bestCost); ring++) {
      for (let gx = -ring; gx <= ring; gx++) {
        for (let gy = -ring; gy <= ring; gy++) {
          if (Math.max(Math.abs(gx), Math.abs(gy)) !== ring) continue;
          consider(bx + gx * stepX, by + gy * stepY);
        }
      }
    }
  }

  res.x = bestX;
  res.y = bestY;
  res.nudged = Math.abs(bestX - anchorX) > 1e-4 || Math.abs(bestY - anchorY) > 1e-4;
  return res;
}

/**
 * Pure helper: compute target opacity for a dropped-weapon tag given nearby
 * living visible operators. Checks distance before `isVisibleInView` and never
 * lets hidden/fog-of-war enemies fade a visible tag.
 */
export function computeDropTagTargetAlpha(drX, drY, agents, isVisibleInView) {
  if (!Array.isArray(agents) || typeof isVisibleInView !== 'function') return 1;
  if (!Number.isFinite(drX) || !Number.isFinite(drY)) return 1;
  let target = 1;
  const outerSq = DROP_TAG_OCCLUDE_OUTER_DIST * DROP_TAG_OCCLUDE_OUTER_DIST;
  const span = DROP_TAG_OCCLUDE_OUTER_DIST - DROP_TAG_OCCLUDE_INNER_DIST;
  for (let i = 0; i < agents.length; i++) {
    const ag = agents[i];
    if (!ag || !ag.alive || ag.downed) continue;
    if (!Number.isFinite(ag.x) || !Number.isFinite(ag.y)) continue;
    const dx = ag.x - drX;
    const dy = ag.y - drY;
    const dSq = dx * dx + dy * dy;
    if (dSq >= outerSq) continue;
    if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
    const d = Math.sqrt(dSq);
    const t = smooth01((d - DROP_TAG_OCCLUDE_INNER_DIST) / span);
    const a = DROP_TAG_OCCLUDED_ALPHA + (1 - DROP_TAG_OCCLUDED_ALPHA) * t;
    if (a < target) target = a;
  }
  return target;
}

/**
 * @param {object} deps
 *   scene, camera, quality ('low'|'medium'|'high'),
 *   isVisibleInView(x, y, team) -> bool (fog-of-war test for the current view),
 *   getViewHeight() -> canvas CSS height in px, getMapSize() -> [w, h],
 *   getBubbleBaseY(agentId) -> height of that operator's HUD (for radio bubbles),
 *   clipPlanes: the renderer's arena clipping planes (used by line rings).
 */
export function createVfx(deps) {
  const { scene, camera, isVisibleInView } = deps;
  const isSolidTile = typeof deps.isSolidTile === 'function' ? deps.isSolidTile : () => false;
  const tileAt = typeof deps.tileAt === 'function' ? deps.tileAt : () => -1;
  const getMapTiles = typeof deps.getMapTiles === 'function' ? deps.getMapTiles : () => null;
  const getCorpseInfo = typeof deps.getCorpseInfo === 'function' ? deps.getCorpseInfo : null;
  const low = deps.quality === 'low';
  const amount = low ? 0.6 : 1.0; // particle count multiplier

  const geoms = [];
  const mats = [];
  const texs = [];
  const tg = (g) => { geoms.push(g); return g; };
  const tm = (m) => { mats.push(m); return m; };
  const tt = (t) => { texs.push(t); return t; };

  // ---------- Colours (linear working space) ----------
  const C = {
    fireCore: lin(PALETTE.fireCore),
    fireEdge: lin(PALETTE.fireEdge),
    white: lin(0xffffff),
    blue: lin(PALETTE.teamBlue),
    red: lin(PALETTE.teamRed),
    blueEdge: lin(PALETTE.teamBlueEdge),
    redEdge: lin(PALETTE.teamRedEdge),
    shield: lin(0x7dd3fc),
    silver: lin(0xf1f5f9),
    crimson: lin(0xf43f5e),
    objective: lin(PALETTE.objective),
    objectiveHot: lin(PALETTE.objectiveHot),
    heal: lin(PALETTE.heal),
    concrete: lin(PALETTE.wallCap),
    concreteDust: lin(0xa9afb8),
    wood: lin(PALETTE.coverWood),
    woodLight: lin(0xc49a6c),
    woodDust: lin(0xb39a7c),
    jersey: lin(PALETTE.coverConcrete),
    polymer: lin(0x4f564a), // crate stack body (env_walls.js createCrateStackGeometry)
    brass: lin(0xd9a441),
    blood: lin(0x7f1d2a),
    bloodDark: lin(0x460910),
    bloodWet: lin(0x6e0e16),
    bloodMist: lin(0x9f3a48),
    // Darker desaturated Beer-Lambert tones for non-legacy drops, mist and decals (legacy keeps C.blood* intact).
    bloodDrop: lin(0x520c0e),
    bloodDropDark: lin(0x2c0607),
    bloodDropWet: lin(0x4a0a0c),
    bloodDropMist: lin(0x5e1b1f),
    soot: lin(0x1b1c1f),
    powder: lin(0xb9bec6),
    neutral: lin(PALETTE.wallTrim),
  };

  // ---------- Shared uniforms ----------
  const uTime = { value: 0 };
  const uPx = { value: 0.07 };
  const uArena = { value: new THREE.Vector2(64, 64) };
  const uSun = { value: SUN_DIR.clone() };
  const uKeyCol = { value: new THREE.Color(PALETTE.keyLight) };
  const uSkyCol = { value: new THREE.Color(PALETTE.skyFill) };
  let timeBase = -1;
  let lastTickClock = 0;
  let tickGap = 0.05; // seconds between sim ticks (20 Hz at 1x)
  const canTracker = createCanisterTracker();
  const _canUp = new THREE.Vector3(0, 1, 0);
  const _canAxis = new THREE.Vector3();
  const _canQ = new THREE.Quaternion();
  const _canSpinQ = new THREE.Quaternion();
  const HOLD_SEC = (() => {
    const v = parseFloat(new URLSearchParams(window.location.search).get('vfx_hold'));
    return Number.isFinite(v) ? v : -1;
  })();
  let now = 0; // seconds since the first frame (shader clock)

  const quadPos = new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3);
  const quadIndex = new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1);

  // ---------- Particle layers ----------
  function makeLayer(capacity, additive, renderOrder) {
    const data = new Float32Array(capacity * STRIDE);
    for (let i = 0; i < capacity; i++) data[i * STRIDE + 3] = -1e9;
    const buf = new THREE.InstancedInterleavedBuffer(data, STRIDE, 1);
    buf.setUsage(THREE.DynamicDrawUsage);
    const geom = tg(new THREE.InstancedBufferGeometry());
    geom.setIndex(quadIndex);
    geom.setAttribute('position', quadPos);
    geom.setAttribute('iA', new THREE.InterleavedBufferAttribute(buf, 4, 0));
    geom.setAttribute('iB', new THREE.InterleavedBufferAttribute(buf, 4, 4));
    geom.setAttribute('iC', new THREE.InterleavedBufferAttribute(buf, 4, 8));
    geom.setAttribute('iD', new THREE.InterleavedBufferAttribute(buf, 4, 12));
    geom.setAttribute('iE', new THREE.InterleavedBufferAttribute(buf, 4, 16));
    geom.instanceCount = capacity;
    const defines = { OCTAVES: low ? 2 : 4 };
    if (additive) defines.ADDITIVE = 1;
    const mat = tm(new THREE.ShaderMaterial({
      uniforms: { uTime, uPx, uArena, uSun, uKeyCol, uSkyCol },
      defines,
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: additive ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
      toneMapped: true,
      side: THREE.DoubleSide, // beams, cones and ground-flat quads wind away from the camera
    }));
    const mesh = new THREE.Mesh(geom, mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    scene.add(mesh);
    return { data, buf, geom, mesh, capacity, cursor: 0, dirtyLo: -1, dirtyHi: -1, wrapped: false };
  }
  const layerAdd = makeLayer(low ? 1024 : 3072, true, 17);
  const layerAlpha = makeLayer(low ? 768 : 2048, false, 15);

  // Track particle slots emitted for owned gunfire so pause and slow-motion keep
  // body/armor/shield/ricochet/death effects locked to uGunTime (zero allocations).
  let simEmitDepth = 0;
  let prevSimWallNow = -1;
  const MAX_SIM_TRACK = 3072;
  function makeSimTrack(layer) {
    return {
      layer,
      slots: new Int32Array(MAX_SIM_TRACK),
      t0s: new Float32Array(MAX_SIM_TRACK),
      ends: new Float32Array(MAX_SIM_TRACK),
      born: new Int32Array(MAX_SIM_TRACK),
      count: 0,
      write: 0,
    };
  }
  const simTrackAdd = makeSimTrack(layerAdd);
  const simTrackAlpha = makeSimTrack(layerAlpha);
  const victimOwnedHit = new Uint8Array(32);

  function recordSimSlot(L, idx, t0, life) {
    const tr = L === layerAdd ? simTrackAdd : L === layerAlpha ? simTrackAlpha : null;
    if (!tr) return;
    let k;
    if (tr.count < MAX_SIM_TRACK) {
      k = tr.count++;
    } else {
      k = tr.write;
      tr.write = (tr.write + 1) % MAX_SIM_TRACK;
    }
    tr.slots[k] = idx;
    tr.t0s[k] = t0;
    tr.ends[k] = t0 + life;
    tr.born[k] = frameNo;
  }

  function shiftSimTrack(tr, shiftDt) {
    if (tr.count === 0) return;
    const L = tr.layer;
    const d = L.data;
    let out = 0;
    for (let k = 0; k < tr.count; k++) {
      const idx = tr.slots[k];
      const o = idx * STRIDE;
      const curT0 = d[o + 3];
      // Skip slots overwritten by unrelated particles.
      if (Math.abs(curT0 - tr.t0s[k]) > 1e-4) continue;
      let nextT0 = curT0;
      let nextEnd = tr.ends[k];
      if (tr.born[k] < frameNo && shiftDt !== 0) {
        nextT0 = curT0 + shiftDt;
        nextEnd += shiftDt;
        d[o + 3] = nextT0;
        if (L.dirtyLo < 0) { L.dirtyLo = idx; L.dirtyHi = idx; }
        else if (idx < L.dirtyLo) L.wrapped = true;
        else if (idx > L.dirtyHi) L.dirtyHi = idx;
      }
      if (now >= nextEnd) continue;
      tr.slots[out] = idx;
      tr.t0s[out] = nextT0;
      tr.ends[out] = nextEnd;
      tr.born[out] = tr.born[k];
      out++;
    }
    tr.count = out;
  }

  function emit(L, kind, x, y, z, vx, vy, vz, life, c, gain, alpha, s0, s1, grav, drag, seed, spin, aux, delay) {
    const i = L.cursor;
    const o = i * STRIDE;
    const d = L.data;
    const t0 = now + (delay || 0);
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = t0;
    d[o + 4] = vx; d[o + 5] = vy; d[o + 6] = vz; d[o + 7] = life;
    d[o + 8] = c[0] * gain; d[o + 9] = c[1] * gain; d[o + 10] = c[2] * gain; d[o + 11] = alpha;
    d[o + 12] = s0; d[o + 13] = s1; d[o + 14] = grav; d[o + 15] = drag;
    d[o + 16] = kind; d[o + 17] = seed; d[o + 18] = spin; d[o + 19] = aux;
    if (L.dirtyLo < 0) { L.dirtyLo = i; L.dirtyHi = i; }
    else if (i < L.dirtyLo) L.wrapped = true;
    else if (i > L.dirtyHi) L.dirtyHi = i;
    L.cursor = (i + 1) % L.capacity;
    if (simEmitDepth > 0) recordSimSlot(L, i, t0, life);
  }
  function flushLayer(L) {
    if (L.dirtyLo < 0) return;
    if (!L.wrapped) L.buf.addUpdateRange(L.dirtyLo * STRIDE, (L.dirtyHi - L.dirtyLo + 1) * STRIDE);
    else L.buf.clearUpdateRanges(); // wrapped this frame: upload everything
    L.buf.needsUpdate = true;
    L.dirtyLo = -1;
    L.dirtyHi = -1;
    L.wrapped = false;
  }
  function n(count) {
    return Math.max(1, Math.round(count * amount));
  }

  // ---------- Decals ----------
  const decalData = {
    p: new Float32Array(MAX_DECALS * 4),
    q: new Float32Array(MAX_DECALS * 4),
    c: new Float32Array(MAX_DECALS * 4),
    n: new Float32Array(MAX_DECALS * 4),
  };
  for (let i = 0; i < MAX_DECALS; i++) {
    decalData.q[i * 4 + 2] = -1;
    decalData.n[i * 4 + 1] = 1;
  }
  const decalGeom = tg(new THREE.InstancedBufferGeometry());
  decalGeom.setIndex(quadIndex);
  decalGeom.setAttribute('position', quadPos);
  const decalAttrP = new THREE.InstancedBufferAttribute(decalData.p, 4).setUsage(THREE.DynamicDrawUsage);
  const decalAttrQ = new THREE.InstancedBufferAttribute(decalData.q, 4).setUsage(THREE.DynamicDrawUsage);
  const decalAttrC = new THREE.InstancedBufferAttribute(decalData.c, 4).setUsage(THREE.DynamicDrawUsage);
  const decalAttrN = new THREE.InstancedBufferAttribute(decalData.n, 4).setUsage(THREE.DynamicDrawUsage);
  decalGeom.setAttribute('dP', decalAttrP);
  decalGeom.setAttribute('dQ', decalAttrQ);
  decalGeom.setAttribute('dC', decalAttrC);
  decalGeom.setAttribute('dN', decalAttrN);
  decalGeom.instanceCount = 0;
  const uKeyMin = { value: 0 };
  const uKeyMax = { value: 0 };
  const decalMat = tm(new THREE.ShaderMaterial({
    uniforms: { uKeyMin, uKeyMax, uSun, uKeyCol, uSkyCol, uArena },
    defines: { OCTAVES: low ? 2 : 3, DECAL_TOP_PASS: 1 },
    vertexShader: DECAL_VERT,
    fragmentShader: DECAL_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    toneMapped: true,
    side: THREE.DoubleSide,
  }));
  const decalMesh = new THREE.Mesh(decalGeom, decalMat);
  decalMesh.frustumCulled = false;
  decalMesh.renderOrder = 4;
  scene.add(decalMesh);
  // Pass 1 absorption multiply mesh for blood decals (kinds 4..7); shares decalGeom, draws before Pass 2.
  const decalMulMat = tm(new THREE.ShaderMaterial({
    uniforms: { uKeyMin, uKeyMax, uArena },
    defines: { OCTAVES: low ? 2 : 3 },
    vertexShader: DECAL_MUL_VERT,
    fragmentShader: DECAL_MUL_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.DstColorFactor,
    blendDst: THREE.ZeroFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    toneMapped: false,
    side: THREE.DoubleSide,
  }));
  const decalMulMesh = new THREE.Mesh(decalGeom, decalMulMat);
  decalMulMesh.name = 'decalMulMesh';
  decalMulMesh.frustumCulled = false;
  decalMulMesh.renderOrder = 3;
  scene.add(decalMulMesh);
  // Ground-base pass for scorch, debris, ground pocks and blast marks (kinds 1, 2, 3, 8);
  // draws below corpse/blood multiply passes so Beer-Lambert darkening affects older marks.
  // Added after decalMesh/decalMulMesh to preserve existing dMeshes[0]/dMeshes[1] order.
  const decalBaseMat = tm(new THREE.ShaderMaterial({
    uniforms: { uKeyMin, uKeyMax, uSun, uKeyCol, uSkyCol, uArena },
    defines: { OCTAVES: low ? 2 : 3, DECAL_GROUND_BASE: 1 },
    vertexShader: DECAL_VERT,
    fragmentShader: DECAL_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    toneMapped: true,
    side: THREE.DoubleSide,
  }));
  const decalBaseMesh = new THREE.Mesh(decalGeom, decalBaseMat);
  decalBaseMesh.name = 'decalBaseMesh';
  decalBaseMesh.frustumCulled = false;
  decalBaseMesh.renderOrder = 1.8;
  scene.add(decalBaseMesh);
  let decalCursor = 0;
  let decalDirty = false;
  let decalDirtyLo = -1;
  let decalDirtyHi = -1;
  let decalWrapped = false;
  let decalHighCount = 0;
  let decalHighKey = -1; // newest tick key that already left its marks (no duplicates on scrub-forward)
  let curKey = 0;
  let roundBase = 0;
  let decalsAllowed = false;

  function markDecalDirty(idx) {
    if (idx + 1 > decalHighCount) decalHighCount = idx + 1;
    if (decalDirtyLo < 0) { decalDirtyLo = idx; decalDirtyHi = idx; }
    else if (idx < decalDirtyLo) decalWrapped = true;
    else if (idx > decalDirtyHi) decalDirtyHi = idx;
    decalDirty = true;
  }

  const _snapWall = { wx: 0, wz: 0, nx: 0, nz: 1, maxY: 0 };
  // Zero-alloc ray-AABB wall face snap (preserves public findBackSpatterWall for unit tests).
  // Uses 0.085 m clearance on full walls to clear protruding pilasters (0.068 m) & visors (0.082 m).
  function snapWallDecalToFace(ox, oz, ux, uz, maxReach, fbX, fbZ, out = _snapWall) {
    const len = Math.hypot(ux, uz);
    const dx = len > 1e-5 ? ux / len : 1;
    const dz = len > 1e-5 ? uz / len : 0;
    let foundTx = -1;
    let foundTz = -1;
    for (let d = 0.02; d <= maxReach; d += 0.02) {
      const px = ox + dx * d;
      const pz = oz + dz * d;
      if (isSolidTile(px, pz)) {
        foundTx = Math.floor(px);
        foundTz = Math.floor(pz);
        break;
      }
    }
    if (foundTx < 0) {
      out.wx = fbX; out.wz = fbZ; out.nx = -dx; out.nz = -dz; out.maxY = 0;
      return out;
    }
    const t = tileAt(foundTx, foundTz);
    if (t < 0) {
      // Standalone test harness with only isSolidTile: keep fallback position & unbounded height.
      out.wx = fbX; out.wz = fbZ; out.nx = -dx; out.nz = -dz; out.maxY = 0;
      return out;
    }
    let minX = foundTx;
    let maxX = foundTx + 1;
    let minZ = foundTz;
    let maxZ = foundTz + 1;
    let clear = 0.085;
    let maxY = 1.83; // WALL_H - 0.02
    if (t === TILE_THIN_COVER) {
      minX += 0.06; maxX -= 0.06; minZ += 0.06; maxZ -= 0.06;
      clear = 0.04; maxY = 1.43; // THIN_H - 0.02
    } else if (t === TILE_LOW_COVER) {
      minX += 0.06; maxX -= 0.06; minZ += 0.06; maxZ -= 0.06;
      clear = 0.04; maxY = 0.88; // LOW_H - 0.02
    } else if (t === TILE_DOOR) {
      clear = 0.04; maxY = 1.59;
    }
    const invDx = Math.abs(dx) > 1e-6 ? 1 / dx : (dx >= 0 ? 1e9 : -1e9);
    const invDz = Math.abs(dz) > 1e-6 ? 1 / dz : (dz >= 0 ? 1e9 : -1e9);
    const tx1 = (minX - ox) * invDx;
    const tx2 = (maxX - ox) * invDx;
    const tz1 = (minZ - oz) * invDz;
    const tz2 = (maxZ - oz) * invDz;
    const tMinX = Math.min(tx1, tx2);
    const tMinZ = Math.min(tz1, tz2);
    const tHit = Math.max(tMinX, tMinZ);
    if (Number.isFinite(tHit) && tHit >= -0.25 && tHit <= maxReach + 0.5) {
      const hitX = tMinX >= tMinZ;
      const nx = hitX ? (dx > 0 ? -1 : 1) : 0;
      const nz = hitX ? 0 : (dz > 0 ? -1 : 1);
      const hitT = Math.max(0.0, tHit);
      out.wx = ox + dx * hitT + nx * clear;
      out.wz = oz + dz * hitT + nz * clear;
      out.nx = nx; out.nz = nz; out.maxY = maxY;
      return out;
    }
    out.wx = fbX; out.wz = fbZ; out.nx = -dx; out.nz = -dz; out.maxY = maxY;
    return out;
  }

  function addDecal(kind, x, y, z, radius, c, gain, alpha, nx = 0, ny = 1, nz = 0, maxY = 0) {
    if (!decalsAllowed) return;
    const idx = decalCursor;
    const o = idx * 4;
    decalData.p[o] = x; decalData.p[o + 1] = y; decalData.p[o + 2] = z; decalData.p[o + 3] = radius;
    decalData.q[o] = Math.random() * 6.2832; decalData.q[o + 1] = kind; decalData.q[o + 2] = curKey; decalData.q[o + 3] = Math.random();
    decalData.c[o] = c[0] * gain; decalData.c[o + 1] = c[1] * gain; decalData.c[o + 2] = c[2] * gain; decalData.c[o + 3] = alpha;
    decalData.n[o] = nx; decalData.n[o + 1] = ny; decalData.n[o + 2] = nz; decalData.n[o + 3] = maxY;
    decalCursor = (decalCursor + 1) % MAX_DECALS;
    markDecalDirty(idx);
  }
  // Deterministic blood decal stamper (never consumes Math.random, supports oriented splatters/smears & runtime gib trails).
  function addBloodDecal(kind, x, y, z, radius, angle, seed, alpha, darkMix = 0, allowInTick = false, nx = 0, ny = 1, nz = 0, maxY = 0) {
    if (!decalsAllowed && !allowInTick) return;
    const idx = decalCursor;
    const o = idx * 4;
    const cA = C.bloodDropWet;
    const cB = C.bloodDropDark;
    const dm = clamp(darkMix, 0, 1);
    decalData.p[o] = x; decalData.p[o + 1] = y; decalData.p[o + 2] = z; decalData.p[o + 3] = radius;
    decalData.q[o] = angle; decalData.q[o + 1] = kind; decalData.q[o + 2] = curKey; decalData.q[o + 3] = seed;
    decalData.c[o] = cA[0] + (cB[0] - cA[0]) * dm;
    decalData.c[o + 1] = cA[1] + (cB[1] - cA[1]) * dm;
    decalData.c[o + 2] = cA[2] + (cB[2] - cA[2]) * dm;
    decalData.c[o + 3] = alpha;
    decalData.n[o] = nx; decalData.n[o + 1] = ny; decalData.n[o + 2] = nz; decalData.n[o + 3] = maxY;
    decalCursor = (decalCursor + 1) % MAX_DECALS;
    markDecalDirty(idx);
  }
  // Deterministic non-blood decal stamper (never consumes Math.random).
  function addDetDecal(kind, x, y, z, radius, c, gain, alpha, seed, nx = 0, ny = 1, nz = 0, maxY = 0) {
    if (!decalsAllowed) return;
    const idx = decalCursor;
    const o = idx * 4;
    const h0 = bloodHash01(x, z, (seed | 0) + 17);
    const h1 = bloodHash01(z, x, (seed | 0) + 31);
    decalData.p[o] = x; decalData.p[o + 1] = y; decalData.p[o + 2] = z; decalData.p[o + 3] = radius;
    decalData.q[o] = h0 * 6.2832; decalData.q[o + 1] = kind; decalData.q[o + 2] = curKey; decalData.q[o + 3] = h1;
    decalData.c[o] = c[0] * gain; decalData.c[o + 1] = c[1] * gain; decalData.c[o + 2] = c[2] * gain; decalData.c[o + 3] = alpha;
    decalData.n[o] = nx; decalData.n[o + 1] = ny; decalData.n[o + 2] = nz; decalData.n[o + 3] = maxY;
    decalCursor = (decalCursor + 1) % MAX_DECALS;
    markDecalDirty(idx);
  }
  function clearDecals() {
    for (let i = 0; i < MAX_DECALS; i++) {
      decalData.q[i * 4 + 2] = -1;
      decalData.n[i * 4] = 0; decalData.n[i * 4 + 1] = 1; decalData.n[i * 4 + 2] = 0; decalData.n[i * 4 + 3] = 0;
    }
    decalCursor = 0;
    decalHighCount = 0;
    decalDirtyLo = 0;
    decalDirtyHi = MAX_DECALS - 1;
    decalWrapped = true;
    decalDirty = true;
    decalHighKey = -1;
  }


  // ---------- Smoke ----------
  let frameNo = 0;
  // Ring of recent HE detonations (x, z, tick) so reactive #525 smoke dispersal knows blast direction.
  const MAX_HE_BLASTS = 8;
  const recentHeBlasts = new Float32Array(MAX_HE_BLASTS * 3);
  for (let i = 0; i < MAX_HE_BLASTS; i++) recentHeBlasts[i * 3 + 2] = -999;
  let recentHeCursor = 0;
  function recordHeBlast(x, z) {
    const o = recentHeCursor * 3;
    recentHeBlasts[o] = x;
    recentHeBlasts[o + 1] = z;
    recentHeBlasts[o + 2] = curTick;
    recentHeCursor = (recentHeCursor + 1) % MAX_HE_BLASTS;
  }
  function getRecentHeBlast(sx, sz, out) {
    let bestD2 = 10.5 * 10.5;
    let found = false;
    for (let i = 0; i < MAX_HE_BLASTS; i++) {
      const o = i * 3;
      const bt = recentHeBlasts[o + 2];
      if (bt < curTick - 4 || bt > curTick + 1) continue;
      const dx = sx - recentHeBlasts[o];
      const dz = sz - recentHeBlasts[o + 1];
      const d2 = dx * dx + dz * dz;
      if (d2 <= bestD2) {
        bestD2 = d2;
        const d = Math.hypot(dx, dz);
        out.x = d > 0.05 ? dx / d : 1;
        out.z = d > 0.05 ? dz / d : 0;
        found = true;
      }
    }
    return found;
  }
  function onSmokeDisperse(sx, sz, dx, dz, R, str) {
    if (!isVisibleInView(sx, sz, -1)) return;
    const s = (Math.imul(Math.round(sx * 8) | 0, 0x9e3779b1) ^ Math.imul(Math.round(sz * 8) | 0, 0x85ebca6b) ^ Math.imul((curTick + 5) | 0, 0xc2b2ae35)) >>> 0;
    const px = -dz;
    const pz = dx;
    const nWisp = n(5);
    for (let k = 0; k < nWisp; k++) {
      const h0 = bloodHash01(sx, sz, s + k * 19 + 3);
      const h1 = bloodHash01(sz, sx, s + k * 23 + 7);
      const lat = (h0 - 0.5) * 1.45;
      const spd = (2.8 + h1 * 3.4) * str;
      emit(
        layerAlpha, K_PUFF,
        sx - dx * R * 0.25 + px * lat * R * 0.45, 0.55 + h1 * 1.05, sz - dz * R * 0.25 + pz * lat * R * 0.45,
        dx * spd + px * lat * 1.8, 0.65 + h0 * 1.15, dz * spd + pz * lat * 1.8,
        0.58 + h1 * 0.34, C.powder, 0.92, 0.62, 0.65, 1.35 + h0 * 0.55,
        -0.25, 2.2, h0, (h1 - 0.5) * 1.6, 0.72 * str, k * 0.025,
      );
    }
    ring(sx, 0.09, sz, C.powder, 0.95, 0.55, 0.35 * R, R * (1.15 + 0.35 * str), 0.34, 0.055, 0);
  }
  const { smokeMesh, updateSmoke } = createSmokeSystem({
    scene, camera, low, tg, tm, quadIndex, quadPos,
    uTime, uPx, uArena, uSun, uKeyCol, uSkyCol,
    getNow: () => now,
    getFrameNo: () => frameNo,
    getRecentHeBlast,
    onSmokeDisperse,
    warmDraws: deps.warmDraws,
  });


  // Clouds of the hand grenade and the bomb. 'low' (software rendering) uses plain dust puffs instead.
  const blasts = low ? null : createBlastSystem({
    scene, camera, isSolidTile, tg, tm, tt, quadIndex, quadPos,
    slices: deps.quality === 'medium' ? 26 : 40,
    uniforms: { uTime, uArena, uSun, uKeyCol, uSkyCol },
    warmDraws: deps.warmDraws,
  });

  // Gunfire system for owned tracers: flash cards, short streak, vapour thread, smoke wisps, impact jet/grit.
  const gunfire = createGunfireSystem({
    scene, low, tg, tm, quadIndex, quadPos,
    uniforms: { uPx, uArena, uKeyCol, uSkyCol },
    warmDraws: deps.warmDraws,
  });
  const gunShotSeq = new Uint8Array(32);
  const _gunShot = {
    sx: 0, sy: 0, sz: 0, ex: 0, ey: 0, ez: 0, fx: 0, fy: 0, fz: 0, ux: 1, uz: 0,
    weapon: 1, team: 0, hitKind: 0, owner: 0, tick: 0, segIdx: 0,
    visMask: 0, isCont: false, emitMuzzle: false, segDelay: 0, travel: 0.05,
    intensity: 1, widthScale: 1, teamR: 1, teamG: 1, teamB: 1,
  };
  const _gunImp = {
    x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0,
    weapon: 1, hitKind: 0, surface: 'concrete', owner: 0, tick: 0, segIdx: 0, delay: 0,
  };

  // ---------- Dynamic pooled PointLights (zero shader recompiles: always visible = true) ----------
  const maxDynLights = Number.isFinite(deps.maxDynLights) ? Math.max(0, Math.min(4, deps.maxDynLights | 0)) : 0;
  const dynLights = [];
  for (let i = 0; i < maxDynLights; i++) {
    const light = new THREE.PointLight(0xffffff, 0, 6, 2);
    light.castShadow = false;
    light.visible = true;
    light.position.set(0, -100, 0);
    scene.add(light);
    dynLights.push({ light, t0: -1e9, life: 0, baseIntensity: 0, priority: 0, flicker: 0, useSimClock: false, fresh: false });
  }
  function spawnDynLight(x, y, z, hex, intensity, distance, life, priority, delay = 0, flicker = 0, useSimClock = false) {
    if (dynLights.length === 0) return;
    let pick = -1;
    let worstPri = Infinity;
    let worstEnergy = Infinity;
    for (let i = 0; i < dynLights.length; i++) {
      const s = dynLights[i];
      const sNow = s.useSimClock ? gunfire.uGunTime.value : now;
      if (sNow >= s.t0 + s.life) {
        pick = i;
        break;
      }
      const age = Math.max(0, sNow - s.t0);
      const u = s.life > 1e-4 ? clamp(age / s.life, 0, 1) : 1;
      const energy = s.baseIntensity * Math.pow(1 - u, 1.9);
      if (s.priority < worstPri || (s.priority === worstPri && energy < worstEnergy)) {
        worstPri = s.priority;
        worstEnergy = energy;
        pick = i;
      }
    }
    if (pick < 0) return;
    const s = dynLights[pick];
    const sNow = s.useSimClock ? gunfire.uGunTime.value : now;
    if (sNow < s.t0 + s.life && priority < s.priority) return;
    s.light.color.setHex(hex);
    s.light.distance = distance;
    s.light.position.set(x, Math.max(0.42, y), z);
    s.t0 = (useSimClock ? gunfire.uGunTime.value : now) + Math.max(0, delay);
    s.life = Math.max(0.02, life);
    s.baseIntensity = intensity;
    s.priority = priority;
    s.flicker = flicker;
    s.useSimClock = useSimClock;
    s.fresh = useSimClock;
  }
  function stepDynLights(gunStepDt = 0) {
    const gunNow = gunfire.uGunTime.value;
    for (let i = 0; i < dynLights.length; i++) {
      const s = dynLights[i];
      if (s.useSimClock && s.fresh) {
        if (gunStepDt > 0) s.t0 += gunStepDt;
        s.fresh = false;
      }
      const age = (s.useSimClock ? gunNow : now) - s.t0;
      if (age < 0 || age >= s.life) {
        s.light.intensity = 0;
        continue;
      }
      const u = age / s.life;
      const env = Math.pow(Math.max(0, 1 - u), 1.9);
      const flk = s.flicker > 0 ? (1 + s.flicker * Math.sin(age * 52 + s.t0 * 17)) : 1;
      s.light.intensity = Math.max(0, s.baseIntensity * env * flk);
    }
  }
  function clearDynLights() {
    for (let i = 0; i < dynLights.length; i++) {
      const s = dynLights[i];
      s.t0 = -1e9;
      s.life = 0;
      s.baseIntensity = 0;
      s.priority = 0;
      s.useSimClock = false;
      s.fresh = false;
      s.light.intensity = 0;
      s.light.position.set(0, -100, 0);
    }
  }

  // ---------- Effect recipes ----------
  const MAX_RECENT_MUZZLES = 16;
  const recentMuzzles = new Float32Array(MAX_RECENT_MUZZLES * 4); // x, y, tick, ownerIdOrNeg1: one flash per shooter per tick
  let recentMuzzleCursor = 0;
  for (let i = 0; i < MAX_RECENT_MUZZLES; i++) { recentMuzzles[i * 4 + 2] = -1; recentMuzzles[i * 4 + 3] = -1; }

  const _ejectPort = { x: 0, y: 0, z: 0, back: 0, right: 0 };

  // (mx, my, mz) is the muzzle itself, so the flash follows the shooter's posture.
  function muzzleFlash(mx, my, mz, ux, uz, weapon, team = 1) {
    if (!Number.isFinite(ux) || !Number.isFinite(uz)) return;
    const rx = -uz;
    const rz = ux;
    const px = mx - ux * 0.14;
    const pz = mz - uz * 0.14;
    const c68 = 0.375;
    const s68 = 0.927;
    const ep = computeEjectionPort(mx, my, mz, ux, uz, weapon, _ejectPort, team);

    if (weapon === 0) {
      // W0 Shotgun (12-ga breacher): roaring wide flash, billowing powder cloud, unburnt embers, 3D hull.
      emit(layerAdd, K_STAR, mx, my, mz, 0, 0, 0, 0.095, C.fireCore, HDR.fire, 1, 0.42, 1.22, 0, 0, Math.random(), 0, 6, 0);
      emit(layerAdd, K_CONE, mx - ux * 0.1, my, mz - uz * 0.1, ux, 0, uz, 0.085, C.fireEdge, HDR.fire * 0.85, 1, 2.05, 0.92, 0, 0, Math.random(), 0, 0, 0);
      emit(layerAdd, K_GLOW, mx, my, mz, 0, 0, 0, 0.08, C.fireCore, HDR.fire, 1, 0.44, 0.68, 0, 0, 0, 0, 0, 0);
      emit(layerAdd, K_POOL, mx, 0.045, mz, 0, 0, 0, 0.14, C.fireEdge, 0.58, 1, 3.6, 4.3, 0, 0, 0, 0, 0, 0);
      spawnDynLight(mx, my + 0.12, mz, PALETTE.fireEdge, 18, 6.5, 0.095, 1);
      const nCloud = n(3);
      for (let k = 0; k < nCloud; k++) {
        const sp = rnd(-0.22, 0.22);
        emit(layerAlpha, K_PUFF, mx + ux * (0.08 + k * 0.06), my, mz + uz * (0.08 + k * 0.06),
          ux * rnd(1.4, 2.6) + rx * sp, rnd(0.35, 0.75), uz * rnd(1.4, 2.6) + rz * sp,
          rnd(0.75, 1.05), C.powder, 0.78, 0.34, 0.14, rnd(0.68, 0.95), -0.25, 2.4, Math.random(), rnd(-1.2, 1.2), 0, k * 0.035);
      }
      const baseAng = Math.atan2(uz, ux);
      const nEmbers = n(5);
      for (let k = 0; k < nEmbers; k++) {
        const ang = baseAng + rnd(-0.42, 0.42);
        const spd = rnd(3.5, 7.5);
        emit(layerAdd, K_SPARK, mx, my, mz,
          Math.cos(ang) * spd, rnd(0.2, 1.6), Math.sin(ang) * spd,
          rnd(0.18, 0.32), (k & 1) ? C.objective : C.fireEdge, HDR.spark * 0.75, 1,
          0.024, 0.01, 9, 4.5, Math.random(), 0, 0.028, 0.01);
      }
      spawnShotgunHull(ep, ux, uz);
    } else if (weapon === 2) {
      // W2 DMR (wrapped suppressor): NO K_STAR, NO K_POOL; muted dark-amber signature + baffled gas jet.
      emit(layerAdd, K_CONE, mx - ux * 0.04, my, mz - uz * 0.04, ux, 0, uz, 0.045, C.objective, 0.90, 0.85, 0.44, 0.16, 0, 0, Math.random(), 0, 0, 0);
      emit(layerAdd, K_GLOW, mx, my, mz, 0, 0, 0, 0.045, C.fireEdge, 1.15, 0.70, 0.10, 0.16, 0, 0, 0, 0, 0, 0);
      const nJet = n(2);
      for (let k = 0; k < nJet; k++) {
        const spd = 5.4 - 1.5 * k;
        emit(layerAlpha, K_PUFF, mx + ux * 0.06, my, mz + uz * 0.06,
          ux * spd, 0.12 + 0.08 * k, uz * spd,
          0.36 + 0.16 * k, C.powder, 0.72, 0.30 - 0.04 * k, 0.065, 0.22 + 0.11 * k, 0, 5.0 - 0.7 * k,
          Math.random(), rnd(-0.8, 0.8), 0, k * 0.022);
      }
      emit(layerAlpha, K_PUFF, mx + ux * 0.28, my, mz + uz * 0.28, ux * 1.15, 0.36, uz * 1.15, 0.96, C.powder, 0.70, 0.26, 0.11, 0.50, -0.15, 2.0, Math.random(), rnd(-0.6, 0.6), 0, 0.05);
      if (!low) {
        emit(layerAlpha, K_PUFF, ep.x, ep.y, ep.z, rx * 0.75, 0.40, rz * 0.75, 0.42, C.powder, 0.68, 0.13, 0.055, 0.22, 0, 3.0, Math.random(), rnd(-0.8, 0.8), 0, 0.03);
      }
      spawnBrassCasing(ep, ux, uz, 2);
    } else if (weapon === 3) {
      // W3 Pistol (sidearm): crisp snap flash (no K_POOL), light wisp, 9mm casing.
      emit(layerAdd, K_STAR, mx, my, mz, 0, 0, 0, 0.045, C.fireCore, HDR.fire * 0.75, 1, 0.16, 0.44, 0, 0, Math.random(), 0, 4, 0);
      emit(layerAdd, K_CONE, mx - ux * 0.06, my, mz - uz * 0.06, ux, 0, uz, 0.042, C.fireEdge, HDR.fire * 0.65, 1, 0.68, 0.26, 0, 0, Math.random(), 0, 0, 0);
      emit(layerAdd, K_GLOW, mx, my, mz, 0, 0, 0, 0.04, C.fireCore, HDR.fire * 0.7, 1, 0.15, 0.24, 0, 0, 0, 0, 0, 0);
      emit(layerAlpha, K_PUFF, mx, my, mz, ux * 1.1, 0.42, uz * 1.1, 0.30, C.powder, 0.78, 0.15, 0.06, 0.24, 0, 3.2, Math.random(), rnd(-1, 1), 0, 0.015);
      spawnBrassCasing(ep, ux, uz, 3);
    } else {
      // W1 AR (slotted compensator): forward flash + twin lateral compensator jets & wisps + breech puff.
      emit(layerAdd, K_STAR, mx, my, mz, 0, 0, 0, 0.065, C.fireCore, HDR.fire * 0.95, 1, 0.26, 0.72, 0, 0, Math.random(), 0, 4, 0);
      emit(layerAdd, K_CONE, mx - ux * 0.1, my, mz - uz * 0.1, ux, 0, uz, 0.058, C.fireEdge, HDR.fire * 0.75, 1, 1.25, 0.46, 0, 0, Math.random(), 0, 0, 0);
      emit(layerAdd, K_GLOW, mx, my, mz, 0, 0, 0, 0.055, C.fireCore, HDR.fire * 0.9, 1, 0.25, 0.38, 0, 0, 0, 0, 0, 0);
      emit(layerAdd, K_POOL, mx, 0.045, mz, 0, 0, 0, 0.10, C.fireEdge, 0.42, 1, 2.2, 2.6, 0, 0, 0, 0, 0, 0);
      spawnDynLight(mx, my + 0.12, mz, PALETTE.fireCore, 10, 5.2, 0.070, 1);
      for (let s = -1; s <= 1; s += 2) {
        const dx = ux * c68 + rx * s * s68;
        const dz = uz * c68 + rz * s * s68;
        emit(layerAdd, K_CONE, px, my, pz, dx, 0.04, dz, 0.052, C.fireEdge, HDR.fire * 0.68, 1, 0.68, 0.25, 0, 0, Math.random(), 0, 0, 0);
        emit(layerAlpha, K_PUFF, px, my, pz, dx * 2.0, 0.25, dz * 2.0, 0.36, C.powder, 0.78, 0.18, 0.07, 0.28, 0, 3.6, Math.random(), rnd(-1, 1), 0, 0.015);
      }
      if (!low) {
        emit(layerAlpha, K_PUFF, ep.x, ep.y, ep.z, rx * 0.85, 0.45, rz * 0.85, 0.38, C.powder, 0.72, 0.14, 0.06, 0.24, 0, 3.0, Math.random(), rnd(-0.8, 0.8), 0, 0.03);
      }
      spawnBrassCasing(ep, ux, uz, 1);
    }
  }

  function sparks(x, y, z, nx, nz, count, cA, cB, gain, speed, delay) {
    for (let k = 0; k < count; k++) {
      const ang = Math.random() * 6.2832;
      const spd = speed * rnd(0.35, 1.0);
      emit(layerAdd, K_SPARK, x, y, z,
        nx * spd * 0.7 + Math.cos(ang) * spd * 0.75, rnd(0.6, 3.6), nz * spd * 0.7 + Math.sin(ang) * spd * 0.75,
        rnd(0.16, 0.36), k % 2 === 0 ? cA : cB, gain, 1, 0.03, 0.012, 13, 3.2, Math.random(), 0, 0.035, delay);
    }
  }
  function chips(x, y, z, nx, nz, count, c, gain, sizeLo, sizeHi, aspect, speed, life, delay) {
    for (let k = 0; k < count; k++) {
      const ang = Math.random() * 6.2832;
      const spd = speed * rnd(0.3, 1.0);
      emit(layerAlpha, K_CHIP, x, y, z,
        nx * spd * 0.8 + Math.cos(ang) * spd * 0.6, rnd(0.8, 3.6), nz * spd * 0.8 + Math.sin(ang) * spd * 0.6,
        life * rnd(0.7, 1.0), c, gain * rnd(0.75, 1.1), 1, rnd(sizeLo, sizeHi), rnd(sizeLo, sizeHi), 16, 0, Math.random(), rnd(-22, 22), aspect, delay);
    }
  }
  function dust(x, y, z, nx, nz, count, c, gain, alpha, s0, s1, life, delay) {
    for (let k = 0; k < count; k++) {
      emit(layerAlpha, K_PUFF, x + rnd(-0.1, 0.1), y + rnd(-0.05, 0.1), z + rnd(-0.1, 0.1),
        nx * rnd(0.4, 1.6) + rnd(-0.4, 0.4), rnd(0.25, 0.8), nz * rnd(0.4, 1.6) + rnd(-0.4, 0.4),
        life * rnd(0.75, 1.1), c, gain, alpha, s0, s1 * rnd(0.8, 1.2), 0, 2.2, Math.random(), rnd(-0.8, 0.8), 0, delay);
    }
  }
  function ring(x, y, z, c, gain, alpha, r0, r1, life, thickness, delay) {
    emit(layerAdd, K_RING, x, y, z, 0, 0, 0, life, c, gain, alpha, r0, r1, 0, 0, 0, 0, thickness, delay || 0);
  }

  function impact(hitKind, x1, y1, ux, uz, weapon, delay, hitY, vicAg = null, prevArmorVal = -1, vicId = -1) {
    const nx = -ux;
    const nz = -uz;
    const ix = x1 + nx * 0.08;
    const iz = y1 + nz * 0.08;
    const heavy = weapon === 2 ? 1.3 : weapon === 3 ? 0.7 : 1.0;
    const iy = Number.isFinite(hitY) ? hitY : TRACER_Y;
    if (hitKind === 1 || hitKind === 5) {
      // Concrete: chips fly back, pale dust, a short spark; ricochets throw more sparks.
      const ws = snapWallDecalToFace(x1 + nx * 0.25, y1 + nz * 0.25, ux, uz, 0.75, ix, iz);
      chips(ix, iy, iz, nx, nz, n(hitKind === 5 ? 3 : 4), C.concrete, 0.55, 0.03, 0.06, 1.3, 3.4 * heavy, 2.6, delay);
      dust(ix, iy, iz, nx, nz, 1, C.concreteDust, 0.5, 0.5, 0.14, 0.62 * heavy, 0.75, delay);
      sparks(ix, iy, iz, nx, nz, n(hitKind === 5 ? 8 : 3), C.fireCore, C.fireEdge, HDR.spark, hitKind === 5 ? 7 : 4.5, delay);
      emit(layerAdd, K_GLOW, ix, iy, iz, 0, 0, 0, 0.07, C.fireCore, HDR.spark, 1, 0.16, 0.3, 0, 0, 0, 0, 0, delay);
      const wy = clamp(iy + rnd(-0.25, 0.3), 0.25, ws.maxY > 0 ? ws.maxY - 0.10 : 1.72);
      addDecal(0, ws.wx, wy, ws.wz, rnd(0.1, 0.15) * heavy, C.concreteDust, 0.5, 0.95, ws.nx, 0, ws.nz, ws.maxY);
      addDecal(2, ix + nx * 0.3, 0.041, iz + nz * 0.3, rnd(0.3, 0.45), C.concreteDust, 0.3, 0.55);
    } else if (hitKind === 2) {
      // Thin cover: wood splinters and tan dust.
      const ws = snapWallDecalToFace(x1 + nx * 0.25, y1 + nz * 0.25, ux, uz, 0.75, ix, iz);
      chips(ix, iy, iz, nx, nz, n(5), C.woodLight, 0.6, 0.022, 0.04, 3.4, 3.6, 2.6, delay);
      dust(ix, iy, iz, nx, nz, 1, C.woodDust, 0.5, 0.45, 0.14, 0.6, 0.7, delay);
      const wy = clamp(iy + rnd(-0.25, 0.25), 0.25, ws.maxY > 0 ? ws.maxY - 0.10 : 1.35);
      addDecal(0, ws.wx, wy, ws.wz, rnd(0.09, 0.13), C.woodLight, 0.6, 0.95, ws.nx, 0, ws.nz, ws.maxY);
      addDecal(2, ix + nx * 0.3, 0.041, iz + nz * 0.3, rnd(0.28, 0.4), C.woodLight, 0.36, 0.6);
    } else if (hitKind === 3 || hitKind === 4) {
      const hitMode = classifyBallisticHit(hitKind, vicAg, prevArmorVal);
      if (hitMode === 'legacy') {
        // Legacy agents: [] path — exact unchanged emission and RNG sequence.
        const fy = Number.isFinite(hitY) ? hitY : 1.05;
        const dropY = Math.max(0.12, fy - 0.05);
        emit(layerAdd, K_GLOW, x1, fy, y1, 0, 0, 0, 0.08, C.white, 2.2, 1, 0.14, 0.3, 0, 0, 0, 0, 0, delay);
        emit(layerAlpha, K_PUFF, x1, fy, y1, ux * 1.4, 0.3, uz * 1.4, 0.36, C.bloodMist, 0.5, 0.5, 0.1, 0.36, 0, 3.0, Math.random(), 0, 0, delay);
        chips(x1, dropY, y1, ux, uz, n(hitKind === 4 ? 4 : 2), C.blood, 0.6, 0.02, 0.032, 1.0, 2.6, 1.1, delay);
        const hitAng = Math.atan2(uz, ux);
        const h0 = bloodHash01(x1, y1, hitKind * 17 + weapon * 7 + curTick);
        const h1 = bloodHash01(y1, x1, hitKind * 31 + curTick * 3);
        const sprayDist = hitKind === 4 ? (0.48 + h0 * 0.42) : (0.34 + h0 * 0.32);
        const sprayR = (hitKind === 4 ? (0.34 + h1 * 0.18) : (0.22 + h1 * 0.13)) * (weapon === 0 ? 1.25 : heavy);
        addBloodDecal(4, x1 + ux * sprayDist, 0.044, y1 + uz * sprayDist, sprayR, hitAng + (h0 - 0.5) * 0.35, h1, hitKind === 4 ? 0.88 : 0.72, 0.15);
        if (hitKind === 4) {
          sparks(x1, fy, y1, ux, uz, n(4), C.crimson, C.fireEdge, HDR.spark * 0.7, 4, delay);
          // Heavy lethal exit spatter: secondary far mist + trailing directional blood fan & arterial smear
          chips(x1, Math.max(0.12, fy - 0.03), y1, ux, uz, n(5), C.bloodWet, 0.85, 0.024, 0.044, 1.15, 4.2, 1.6, delay);
          addBloodDecal(4, x1 + ux * (1.05 + h1 * 0.55), 0.044, y1 + uz * (1.05 + h1 * 0.55), 0.26 + h0 * 0.16, hitAng + (h1 - 0.5) * 0.48, h0, 0.82, 0.25);
        }
      } else {
        // Deterministic V3D-5 ballistic impact differentiation (0 Math.random calls, 0 K_GLOW).
        const fy = Number.isFinite(hitY) ? hitY : 1.05;
        const dropY = Math.max(0.12, fy - 0.05);
        const hitSeed = (
          Math.imul(Math.round(x1 * 16) | 0, 0x9e3779b1) ^
          Math.imul(Math.round(y1 * 16) | 0, 0x85ebca6b) ^
          Math.imul((curTick | 0) * 13 + (weapon | 0) * 7 + (hitKind | 0) * 3, 0xc2b2ae35)
        ) >>> 0;
        if (hitMode === 'armor') {
          // Kevlar / SAPI plate soak: cool silver-cyan ping, sparks, dark ceramic weave flakes, light dust; NO blood decals.
          emit(layerAdd, K_STAR, ix, fy, iz, 0, 0, 0, 0.075, C.shield, HDR.spark * 0.9, 1, 0.10, 0.34, 0, 0, bloodHash01(ix, iz, hitSeed + 3), 0, 4, delay);
          detSparks(ix, fy, iz, nx, nz, n(4), C.silver, C.fireCore, HDR.spark * 0.85, 5.2 * heavy, delay, hitSeed + 11);
          detChips(ix, fy, iz, nx, nz, n(3), C.soot, 0.85, 0.022, 0.044, 1.4, 3.6 * heavy, 1.8, delay, hitSeed + 23);
          detDust(ix, fy, iz, nx, nz, 1, C.concreteDust, 0.55, 0.45, 0.10, 0.40 * heavy, 0.48, delay, hitSeed + 37);
        } else if (hitMode === 'armor_break') {
          // Plate shattered on this hit: deduplicated shatter burst + compact penetrating arterial mist & small blood fan.
          if (vicId < 0 || !armorBrokenThisTick[vicId]) {
            if (vicId >= 0 && vicId < 32) armorBrokenThisTick[vicId] = 1;
            spawnArmorShatter(x1, fy, y1, nx, nz, weapon, delay, hitSeed);
          }
          const hitAng = Math.atan2(uz, ux);
          const h0 = bloodHash01(x1, y1, hitKind * 17 + weapon * 7 + curTick);
          const h1 = bloodHash01(y1, x1, hitKind * 31 + curTick * 3);
          emit(layerAdd, K_STAR, x1, fy, y1, 0, 0, 0, 0.07, C.crimson, HDR.spark * 0.75, 1, 0.10, 0.28, 0, 0, h0, 0, 4, delay);
          emit(layerAlpha, K_PUFF, x1, fy, y1, ux * 1.2, 0.25, uz * 1.2, 0.18, C.bloodDropMist, 0.45, 0.28, 0.06, 0.20, 0, 3.0, h1, 0, 0, delay);
          detChips(x1, dropY, y1, ux, uz, n(2), C.bloodDrop, 0.62, 0.010, 0.018, 1.0, 2.2, 0.72, delay, hitSeed + 109);
          addBloodDecal(4, x1 + ux * (0.22 + h0 * 0.20), 0.044, y1 + uz * (0.22 + h0 * 0.20), (0.10 + h1 * 0.05) * (weapon === 0 ? 1.15 : 1.0), hitAng + (h0 - 0.5) * 0.28, h1, 0.35, 0.22);
        } else {
          // Exposed flesh or flank hit: hit star, brief mist, fine droplets, tight blood fan, and wall back-spatter.
          const isFlank = hitMode === 'flank_flesh';
          const hitAng = Math.atan2(uz, ux);
          const h0 = bloodHash01(x1, y1, hitKind * 17 + weapon * 7 + curTick);
          const h1 = bloodHash01(y1, x1, hitKind * 31 + curTick * 3);
          const h2 = bloodHash01(x1 + y1, curTick, hitSeed + 7);
          emit(layerAdd, K_STAR, x1, fy, y1, 0, 0, 0, 0.08, isFlank ? C.crimson : C.white, isFlank ? HDR.spark * 0.95 : 1.9, 1, 0.12, isFlank ? 0.38 : 0.30, 0, 0, h2, 0, 4, delay);
          emit(layerAlpha, K_PUFF, x1, fy, y1, ux * 1.4, 0.3, uz * 1.4, 0.18, C.bloodDropMist, 0.45, 0.28, 0.06, 0.20, 0, 3.0, h0, 0, 0, delay);
          detChips(x1, dropY, y1, ux, uz, n(isFlank ? 4 : 2), C.bloodDrop, 0.58, 0.010, 0.018, 1.0, 2.4, 0.72, delay, hitSeed + 19);
          const sprayDist = isFlank ? (0.36 + h0 * 0.28) : (0.22 + h0 * 0.20);
          const sprayR = (isFlank ? (0.13 + h1 * 0.07) : (0.09 + h1 * 0.06)) * (weapon === 0 ? 1.15 : 1.0);
          const fx = x1 + ux * sprayDist;
          const fz = y1 + uz * sprayDist;
          if (!isSolidTile(fx, fz)) {
            addBloodDecal(4, fx, 0.044, fz, sprayR, hitAng + (h0 - 0.5) * 0.30, h1, isFlank ? 0.55 : 0.42, 0.20);
          } else {
            const cws = snapWallDecalToFace(x1, y1, ux, uz, sprayDist + 0.4, x1, y1);
            addBloodDecal(4, cws.wx + cws.nx * 0.16, 0.044, cws.wz + cws.nz * 0.16, sprayR * 0.78, hitAng + (h0 - 0.5) * 0.30, h1, isFlank ? 0.55 : 0.42, 0.20);
          }
          if (isFlank) {
            detSparks(x1, fy, y1, ux, uz, n(4), C.crimson, C.fireEdge, HDR.spark * 0.7, 4, delay, hitSeed + 43);
            detChips(x1, Math.max(0.12, fy - 0.03), y1, ux, uz, n(5), C.bloodDropWet, 0.76, 0.010, 0.018, 1.15, 3.6, 0.72, delay, hitSeed + 61);
            const dist2 = 0.68 + h1 * 0.35;
            const fx2 = x1 + ux * dist2;
            const fz2 = y1 + uz * dist2;
            if (!isSolidTile(fx2, fz2)) {
              addBloodDecal(4, fx2, 0.044, fz2, 0.10 + h0 * 0.06, hitAng + (h1 - 0.5) * 0.40, h0, 0.40, 0.28);
            } else {
              const cws2 = snapWallDecalToFace(x1, y1, ux, uz, dist2 + 0.4, x1, y1);
              addBloodDecal(4, cws2.wx + cws2.nx * 0.18, 0.044, cws2.wz + cws2.nz * 0.18, (0.10 + h0 * 0.06) * 0.72, hitAng + (h1 - 0.5) * 0.40, h0, 0.40, 0.28);
            }
          }
          if (decalsAllowed) {
            const wallHit = findBackSpatterWall(isSolidTile, x1, y1, ux, uz, _backWall);
            if (wallHit) {
              const ws = snapWallDecalToFace(x1, y1, ux, uz, 2.2, wallHit.wx, wallHit.wz);
              addBloodDecal(
                7,
                ws.wx,
                clamp(fy + 0.05, 0.28, ws.maxY > 0 ? Math.min(1.32, ws.maxY - 0.12) : 1.32),
                ws.wz,
                (isFlank ? 0.26 : 0.18) * (weapon === 0 ? 1.15 : heavy),
                hitAng,
                h1,
                isFlank ? 0.58 : 0.45,
                0.20,
                false,
                ws.nx, 0, ws.nz, ws.maxY,
              );
            }
          }
        }
      }
    } else if (hitKind === 6) {
      // Helmet dink: silver sparks and a white ping.
      if (vicId >= 0 && vicId < 32) helmetDinkedThisTick[vicId] = 1;
      const hy = Number.isFinite(hitY) ? hitY : 1.4;
      sparks(x1, hy, y1, nx, nz, n(9), C.silver, C.fireCore, HDR.spark, 6.5, delay);
      emit(layerAdd, K_STAR, x1, hy, y1, 0, 0, 0, 0.09, C.silver, HDR.spark, 1, 0.12, 0.42, 0, 0, Math.random(), 0, 4, delay);
    } else if (hitKind === 7) {
      // Shield deflection: cyan-white sparks thrown back at the shooter and a cool flash on the floor.
      const syHit = Number.isFinite(hitY) ? hitY : 1.0;
      sparks(ix, syHit, iz, nx, nz, n(11), C.shield, C.fireCore, HDR.spark, 7.5, delay);
      emit(layerAdd, K_STAR, ix, syHit, iz, 0, 0, 0, 0.1, C.shield, HDR.spark, 1, 0.16, 0.55, 0, 0, Math.random(), 0, 6, delay);
      emit(layerAdd, K_POOL, ix, 0.045, iz, 0, 0, 0, 0.14, C.shield, 0.6, 1, 1.6, 2.0, 0, 0, 0, 0, 0, delay);
      spawnDynLight(ix, syHit, iz, PALETTE.teamBlue, 6, 3.2, 0.08, 0, delay, 0, simEmitDepth > 0);
    } else if (hitKind === 8) {
      // Allied-body bullet block (M6): muted visual stop with no wall chips, sparks, or decals.
      emit(layerAlpha, K_PUFF, ix, TRACER_Y, iz, nx * 0.5, 0.25, nz * 0.5, 0.22, C.powder, 0.45, 0.35, 0.08, 0.24, 0, 2.5, Math.random(), 0, 0, delay);
    } else {
      // Miss: the round runs out of range and kicks dust off the floor.
      dust(x1, 0.12, y1, nx * 0.4, nz * 0.4, 1, C.concreteDust, 0.42, 0.42, 0.1, 0.5, 0.6, delay);
      chips(x1, 0.08, y1, nx * 0.3, nz * 0.3, n(2), C.concrete, 0.5, 0.022, 0.04, 1.2, 2.2, 1.6, delay);
      addDecal(3, x1, 0.041, y1, rnd(0.08, 0.12), C.concreteDust, 0.4, 0.85);
    }
  }

  // A round stopped by waist-high cover (see classifyCoverStop): the debris matches the drawn
  // barrier. Concrete Jersey: grey chips, pale dust and a short spark. Polymer crate: dark olive
  // shards and a small dull puff, no spark. Both leave a pock on the face and specks on the floor.
  function coverImpact(stop, y, weapon, delay) {
    const { nx, nz } = stop;
    const ix = stop.x + nx * 0.04;
    const iz = stop.z + nz * 0.04;
    const heavy = weapon === 2 ? 1.3 : weapon === 3 ? 0.7 : 1.0;
    // The struck face is often turned away from the north-up camera (rounds from the north), so
    // a puff also rises over the barrier's top edge: the hit reads from either side.
    if (stop.surface === 'jersey') {
      chips(ix, y, iz, nx, nz, n(5), C.jersey, 0.8, 0.025, 0.05, 1.4, 2.8 * heavy, 2.2, delay);
      dust(ix, y, iz, nx, nz, 1, C.concreteDust, 0.5, 0.5, 0.12, 0.55 * heavy, 0.75, delay);
      dust(ix, 0.92, iz, nx * 0.5, nz * 0.5, n(2), C.concreteDust, 0.7, 0.55, 0.14, 0.5 * heavy, 0.9, delay);
      sparks(ix, y, iz, nx, nz, n(2), C.fireCore, C.fireEdge, HDR.spark, 3.6, delay);
      addDecal(0, ix, y, iz, rnd(0.08, 0.12) * heavy, C.soot, 0.9, 0.85, nx, 0, nz, 0.88);
      addDecal(2, ix + nx * 0.32, 0.041, iz + nz * 0.32, rnd(0.25, 0.36), C.concreteDust, 0.3, 0.55);
    } else {
      chips(ix, y, iz, nx, nz, n(4), C.polymer, 0.85, 0.018, 0.036, 2.2, 2.4 * heavy, 2.0, delay);
      dust(ix, y, iz, nx, nz, 1, C.powder, 0.45, 0.35, 0.1, 0.42 * heavy, 0.6, delay);
      dust(ix, 0.92, iz, nx * 0.5, nz * 0.5, 1, C.powder, 0.55, 0.45, 0.12, 0.4 * heavy, 0.8, delay);
      addDecal(0, ix, y, iz, rnd(0.06, 0.09) * heavy, C.soot, 0.8, 0.9, nx, 0, nz, 0.88);
      addDecal(2, ix + nx * 0.28, 0.041, iz + nz * 0.28, rnd(0.18, 0.26), C.polymer, 0.6, 0.5);
    }
  }

  const _muzzle = new Float32Array(3);
  const _dragFade = { raw: 1, intensity: 1, gainScale: 1, alphaScale: 1, widthScale: 1 };
  const _prevTracer = {
    valid: false,
    owner: -1,
    weapon: -1,
    team: -1,
    hitKind: -1,
    endX: 0,
    endY: 0,
    ey: TRACER_Y,
    delay: 0,
    dist: 0,
    vicVisible: false,
  };
  function spawnTracer(
    x0, y0, x1, y1, weapon, hitKind, team, agents, nAgents, owner,
    isContinuation = false, baseDelay = 0, baseDist = 0, contStartY = TRACER_Y, prevOut = null, contStartVisible = true,
  ) {
    if (weapon === 4 || hitKind === 9 || hitKind === 10) return;
    const dx = x1 - x0;
    const dz = y1 - y0;
    const len = Math.hypot(dx, dz);
    if (len < 0.05) return;
    const ux = dx / len;
    const uz = dz / len;
    const isPistol = weapon === 3;
    const speed = weapon === 2 ? 260 : weapon === 0 ? 170 : isPistol ? 190 : 210;
    const travel = clamp(len / speed, 0.04, 0.32);
    const segDelay = isContinuation && Number.isFinite(baseDelay) && baseDelay > 0 ? baseDelay : 0;
    const cumDist = (isContinuation && Number.isFinite(baseDist) && baseDist > 0 ? baseDist : 0) + len;
    const fade = computeTracerDragFade(weapon, cumDist, _dragFade);

    // Resolve shooter (exact owner when present) & body-hit victim in one zero-alloc pass.
    // Match victim armor classification against frame.raw when present so live/instant-replay
    // blending cannot hide armor breaks or trigger false breaks on late alpha > 1 frames.
    const hitsBody = hitKind === 3 || hitKind === 4 || hitKind === 6 || hitKind === 7;
    let shooterAg = null;
    let vicAg = null;
    let clsVicAg = null;
    let vicId = -1;
    let rawMatchedVic = false;
    if (hitsBody && rawAgents && nRawAgents > 0) {
      let bestRawVicD2 = 0.75 * 0.75;
      for (let i = 0; i < nRawAgents; i++) {
        const ra = rawAgents[i];
        if (!ra || !Number.isFinite(ra.x) || !Number.isFinite(ra.y)) continue;
        if ((ra.team || 0) === team) continue;
        const dxv = ra.x - x1;
        const dyv = ra.y - y1;
        const d2 = dxv * dxv + dyv * dyv;
        if (d2 <= bestRawVicD2) {
          bestRawVicD2 = d2;
          clsVicAg = ra;
          const rid = ra.id ?? i;
          vicId = (rid >= 0 && rid < 32) ? rid : -1;
          rawMatchedVic = true;
        }
      }
    }
    if (agents && nAgents > 0) {
      const hasOwner = Number.isInteger(owner) && owner >= 0 && owner < 32;
      let bestAttD2 = 1.25 * 1.25;
      let bestVicD2 = 0.75 * 0.75;
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        if (!ag || !Number.isFinite(ag.x) || !Number.isFinite(ag.y)) continue;
        const id = ag.id ?? i;
        if ((ag.team || 0) === team && ag.alive && !ag.downed) {
          if (hasOwner && id === owner) {
            shooterAg = ag;
          } else if (!hasOwner) {
            const dxs = ag.x - x0;
            const dys = ag.y - y0;
            const d2 = dxs * dxs + dys * dys;
            if (d2 <= bestAttD2) { bestAttD2 = d2; shooterAg = ag; }
          }
        } else if (hitsBody && (ag.team || 0) !== team) {
          if (rawMatchedVic) {
            if (vicId >= 0 && id === vicId) vicAg = ag;
          } else {
            const dxv = ag.x - x1;
            const dyv = ag.y - y1;
            const d2 = dxv * dxv + dyv * dyv;
            if (d2 <= bestVicD2) { bestVicD2 = d2; vicAg = ag; vicId = (id >= 0 && id < 32) ? id : -1; }
          }
        }
      }
    }
    if (!rawMatchedVic) clsVicAg = (vicId >= 0 && rawById[vicId]) ? rawById[vicId] : vicAg;
    const vicTarget = vicAg || clsVicAg || SIGHT_Z_STAND;
    // Check shooter & impact visibility BEFORE computing posture-dependent heights so
    // unseen shooters and victims never leak hidden posture through the 2.5D beam slope.
    // Continuation segments inherit the prior impact's visibility rather than trusting the
    // shooter team at the hidden enemy's coordinates in an honest team view.
    const shooterVisible = isContinuation ? Boolean(contStartVisible) : isVisibleInView(x0, y0, team, PRONE_MUZZLE_FLASH_Z);
    const vicVisible = isVisibleInView(x1, y1, hitsBody ? 1 - team : team, vicTarget);

    // The round leaves the shooter's real muzzle when a posed operator stands at the tracer
    // origin (prone and kneeling shooters fire from low down); otherwise from bore / chest height.
    // Over-penetration continuation segments emerge directly from the prior impact point/height
    // without borrowing a nearby operator's muzzle or offsetting forward along the barrel.
    const shooterZ = (shooterAg && shooterVisible) ? agentBoreZ(shooterAg) : TRACER_Y;
    let originZ = shooterZ;
    let sx;
    let sy;
    let sz;
    let fx;
    let fy;
    let fz;
    const ownerValid = owner !== undefined && owner !== null && Number.isFinite(owner) && owner >= 0;
    const shooterId = ownerValid ? (owner | 0) : (shooterAg && Number.isFinite(shooterAg.id) ? (shooterAg.id | 0) : -1);
    let gotMuzzle = false;
    if (isContinuation) {
      originZ = Number.isFinite(contStartY) ? contStartY : TRACER_Y;
      sx = x0;
      sy = originZ;
      sz = y0;
      fx = sx;
      fy = sy;
      fz = sz;
    } else {
      const start = Math.min(0.9, len * 0.5);
      sx = x0 + ux * start;
      sy = shooterZ;
      sz = y0 + uz * start;
      fx = sx;
      fy = sy;
      fz = sz;
      if (shooterVisible) {
        if (ownerValid && typeof deps.muzzleOfOwner === 'function') {
          gotMuzzle = Boolean(deps.muzzleOfOwner(owner | 0, _muzzle));
        } else if (shooterId >= 0 && typeof deps.muzzleOfOwner === 'function') {
          gotMuzzle = Boolean(deps.muzzleOfOwner(shooterId, _muzzle));
        } else if (deps.muzzleNear) {
          gotMuzzle = Boolean(deps.muzzleNear(x0, y0, team, _muzzle));
        }
      }
      if (gotMuzzle) {
        const along = (_muzzle[0] - x0) * ux + (_muzzle[2] - y0) * uz;
        if (along > 0 && along < 2.2) {
          fx = _muzzle[0];
          fy = _muzzle[1];
          fz = _muzzle[2];
          if (along < Math.max(0.05, len - 0.05)) {
            sx = fx;
            sy = fy;
            sz = fz;
          } else {
            const clampAlong = Math.max(0.05, len - 0.05);
            sx = x0 + ux * clampAlong;
            sy = fy;
            sz = y0 + uz * clampAlong;
            // Point-blank clamp: keep muzzle flash in front of shooter & short of target too.
            fx = sx;
            fy = sy;
            fz = sz;
          }
        }
      }
    }
    // A round stopped by waist-high cover ends on the barrier's face, below its top (0.9 m),
    // not in the air short of it where the sim ends the segment.
    const stop = hitKind === 2 ? classifyCoverStop(tileAt, x1, y1, ux, uz) : null;
    const useGunfire = Number.isInteger(owner) && owner >= 0;
    const detEySeed = (Math.imul(curTick | 0, 0x9e3779b1) ^ Math.imul((owner | 0) + 1, 0x85ebca6b) ^ Math.imul((hitKind | 0) + 5, 0xc2b2ae35)) >>> 0;
    let ey;
    let bodyHitY = NaN;
    if (stop) {
      const hEy = useGunfire ? bloodHash01(x1, y1, detEySeed) : Math.random();
      const lo = stop.surface === 'crate' ? 0.3 : 0.38;
      const hi = stop.surface === 'crate' ? 0.78 : 0.74;
      ey = lo + hEy * (hi - lo);
    } else if (hitsBody && vicAg && vicVisible) {
      const ms = deps.getMapSize ? deps.getMapSize() : [64, 64];
      bodyHitY = computeBodyHitY(getMapTiles(), ms[0], ms[1], x0, y0, originZ, x1, y1, vicAg, hitKind, TRACER_Y);
      ey = bodyHitY;
    } else if (!hitsBody && (hitKind === 1 || hitKind === 2 || hitKind === 5) && (isContinuation || (shooterAg && shooterVisible))) {
      ey = clamp(originZ, 0.28, hitKind === 2 ? 1.25 : 1.48);
    } else {
      ey = TRACER_Y;
    }
    if (vicId >= 0 && vicId < 32 && hitsBody) {
      const clampedTravel = segDelay + Math.min(travel, 0.15);
      victimImpactDelay[vicId] = victimImpactDelay[vicId] < 0 ? clampedTravel : Math.min(victimImpactDelay[vicId], clampedTravel);
    }
    const endX = stop ? stop.x + stop.nx * 0.02 : x1;
    const endZ = stop ? stop.z + stop.nz * 0.02 : y1;
    const bx = endX - sx;
    const by = ey - sy;
    const bz = endZ - sz;

    // Head colour keeps the hit-kind semantics; the tail carries the shooter's team.
    const head = hitKind === 8 ? C.powder : hitKind === 7 ? C.shield : hitKind === 6 ? C.silver : hitKind === 4 ? C.crimson : weapon === 0 ? C.fireEdge : C.fireCore;
    const tail = team === 1 ? C.blue : C.red;

    // Muzzle dedup: one flash + smoke per shooter per tick (all shotgun pellets still get streaks & threads).
    let emitMuzzle = false;
    if (!isContinuation && shooterVisible) {
      let dup = false;
      for (let i = 0; i < MAX_RECENT_MUZZLES; i++) {
        const ro = i * 4;
        if (recentMuzzles[ro + 2] !== curTick) continue;
        const prevOwner = recentMuzzles[ro + 3];
        if (shooterId >= 0 && prevOwner >= 0) {
          if (prevOwner === shooterId) { dup = true; break; }
        } else if (Math.abs(recentMuzzles[ro] - x0) < 0.4 && Math.abs(recentMuzzles[ro + 1] - y0) < 0.4) {
          dup = true;
          break;
        }
      }
      if (!dup) {
        const o = recentMuzzleCursor * 4;
        recentMuzzles[o] = x0; recentMuzzles[o + 1] = y0; recentMuzzles[o + 2] = curTick; recentMuzzles[o + 3] = shooterId;
        recentMuzzleCursor = (recentMuzzleCursor + 1) % MAX_RECENT_MUZZLES;
        emitMuzzle = true;
      }
    }

    if (useGunfire) {
      const seqOwner = owner < 32 ? owner : -1;
      const segIdx = seqOwner >= 0 ? gunShotSeq[seqOwner]++ : 0;
      const visMask = (shooterVisible ? 1 : 0) | (vicVisible ? 2 : 0);
      _gunShot.sx = sx; _gunShot.sy = sy; _gunShot.sz = sz;
      _gunShot.ex = endX; _gunShot.ey = ey; _gunShot.ez = endZ;
      _gunShot.fx = fx; _gunShot.fy = fy; _gunShot.fz = fz;
      _gunShot.ux = ux; _gunShot.uz = uz;
      _gunShot.weapon = weapon; _gunShot.team = team; _gunShot.hitKind = hitKind;
      _gunShot.owner = owner; _gunShot.tick = curTick; _gunShot.segIdx = segIdx;
      _gunShot.visMask = visMask; _gunShot.isCont = isContinuation; _gunShot.emitMuzzle = emitMuzzle;
      _gunShot.segDelay = segDelay; _gunShot.travel = travel;
      _gunShot.intensity = fade.intensity; _gunShot.widthScale = fade.widthScale;
      _gunShot.teamR = tail[0]; _gunShot.teamG = tail[1]; _gunShot.teamB = tail[2];
      gunfire.spawnShot(_gunShot);

      if (emitMuzzle) {
        const ep = computeEjectionPort(fx, fy, fz, ux, uz, weapon, _ejectPort, team);
        const spec = GUNFIRE_SPECS[weapon] || GUNFIRE_SPECS[1];
        const mSeed = (detEySeed ^ Math.imul((weapon | 0) + 3, 0x27d4eb2f)) >>> 0;
        if (weapon === 0) {
          spawnDynLight(fx, fy + 0.10, fz, PALETTE.fireEdge, spec.lightIntensity, spec.lightDist, spec.lightLife, 0, 0, 0, true);
          spawnShotgunHull(ep, ux, uz, mSeed);
        } else if (weapon === 1) {
          const dull = isDullCarbineShot(1, curTick, owner);
          spawnDynLight(fx, fy + 0.10, fz, PALETTE.fireCore, dull ? 0.8 : spec.lightIntensity, spec.lightDist, spec.lightLife, 0, 0, 0, true);
          spawnBrassCasing(ep, ux, uz, 1, mSeed);
        } else if (weapon === 2) {
          spawnBrassCasing(ep, ux, uz, 2, mSeed);
        } else if (weapon === 3) {
          spawnBrassCasing(ep, ux, uz, 3, mSeed);
        }
      }

      if (vicId >= 0 && vicId < 32 && hitsBody) victimOwnedHit[vicId] = 1;
      if (vicVisible) {
        const arrDelay = segDelay + travel;
        const impSeed = (detEySeed ^ Math.imul(segIdx + 1, 0x9e3779b1) ^ Math.imul(Math.round(x1 * 16) | 0, 0x85ebca6b)) >>> 0;
        const h0 = bloodHash01(x1, y1, impSeed + 3);
        const h1 = bloodHash01(y1, x1, impSeed + 7);
        const heavy = weapon === 2 ? 1.3 : weapon === 3 ? 0.7 : 1.0;
        if (stop) {
          const ix = stop.x + stop.nx * 0.04;
          const iz = stop.z + stop.nz * 0.04;
          _gunImp.x = ix; _gunImp.y = ey; _gunImp.z = iz;
          _gunImp.nx = stop.nx; _gunImp.ny = 0; _gunImp.nz = stop.nz;
          _gunImp.weapon = weapon; _gunImp.hitKind = 2; _gunImp.surface = stop.surface;
          _gunImp.owner = owner; _gunImp.tick = curTick; _gunImp.segIdx = segIdx; _gunImp.delay = arrDelay;
          gunfire.spawnImpact(_gunImp);
          if (stop.surface === 'jersey') {
            addDetDecal(0, ix, ey, iz, (0.08 + 0.04 * h0) * heavy, C.soot, 0.9, 0.85, impSeed + 11, stop.nx, 0, stop.nz, 0.88);
            addDetDecal(2, ix + stop.nx * 0.32, 0.041, iz + stop.nz * 0.32, 0.25 + 0.11 * h1, C.concreteDust, 0.3, 0.55, impSeed + 17);
          } else {
            addDetDecal(0, ix, ey, iz, (0.06 + 0.03 * h0) * heavy, C.soot, 0.8, 0.9, impSeed + 11, stop.nx, 0, stop.nz, 0.88);
            addDetDecal(2, ix + stop.nx * 0.28, 0.041, iz + stop.nz * 0.28, 0.18 + 0.08 * h1, C.polymer, 0.6, 0.5, impSeed + 17);
          }
        } else if (hitKind === 0 || hitKind === 1 || hitKind === 2 || hitKind === 5) {
          const nx = -ux;
          const nz = -uz;
          const ix = hitKind === 0 ? x1 : x1 + nx * 0.08;
          const iz = hitKind === 0 ? y1 : y1 + nz * 0.08;
          const passHitY = (isContinuation || (shooterAg && shooterVisible)) ? ey : TRACER_Y;
          _gunImp.x = ix; _gunImp.y = hitKind === 0 ? 0.12 : passHitY; _gunImp.z = iz;
          _gunImp.nx = hitKind === 0 ? nx * 0.4 : nx; _gunImp.ny = hitKind === 0 ? 0.85 : 0; _gunImp.nz = hitKind === 0 ? nz * 0.4 : nz;
          _gunImp.weapon = weapon; _gunImp.hitKind = hitKind; _gunImp.surface = hitKind === 2 ? 'wood' : 'concrete';
          _gunImp.owner = owner; _gunImp.tick = curTick; _gunImp.segIdx = segIdx; _gunImp.delay = arrDelay;
          gunfire.spawnImpact(_gunImp);
          if (hitKind === 1 || hitKind === 5) {
            const ws = snapWallDecalToFace(x1 + nx * 0.25, y1 + nz * 0.25, ux, uz, 0.75, ix, iz);
            const wy = clamp(passHitY + (h0 - 0.5) * 0.55, 0.25, ws.maxY > 0 ? ws.maxY - 0.10 : 1.72);
            addDetDecal(0, ws.wx, wy, ws.wz, (0.10 + 0.05 * h1) * heavy, C.concreteDust, 0.5, 0.95, impSeed + 11, ws.nx, 0, ws.nz, ws.maxY);
            addDetDecal(2, ix + nx * 0.3, 0.041, iz + nz * 0.3, 0.30 + 0.15 * h0, C.concreteDust, 0.3, 0.55, impSeed + 17);
            if (hitKind === 5) {
              simEmitDepth++;
              try {
                detRicochetSparks(ix, passHitY, iz, nx, nz, n(low ? 2 : 4), C.fireCore, C.fireEdge, HDR.spark * 0.9, 10.5, arrDelay, impSeed + 29);
              } finally {
                simEmitDepth--;
              }
            }
          } else if (hitKind === 2) {
            const ws = snapWallDecalToFace(x1 + nx * 0.25, y1 + nz * 0.25, ux, uz, 0.75, ix, iz);
            const wy = clamp(passHitY + (h0 - 0.5) * 0.5, 0.25, ws.maxY > 0 ? ws.maxY - 0.10 : 1.35);
            addDetDecal(0, ws.wx, wy, ws.wz, 0.09 + 0.04 * h1, C.woodLight, 0.6, 0.95, impSeed + 11, ws.nx, 0, ws.nz, ws.maxY);
            addDetDecal(2, ix + nx * 0.3, 0.041, iz + nz * 0.3, 0.28 + 0.12 * h0, C.woodLight, 0.36, 0.6, impSeed + 17);
          } else {
            addDetDecal(3, x1, 0.041, y1, 0.08 + 0.04 * h0, C.concreteDust, 0.4, 0.85, impSeed + 11);
          }
        } else {
          const prevArmorVal = (vicId >= 0 && vicId < 32) ? prevArmor[vicId] : -1;
          const passHitY = hitsBody ? bodyHitY : ((isContinuation || (shooterAg && shooterVisible)) ? ey : NaN);
          simEmitDepth++;
          try {
            impact(hitKind, x1, y1, ux, uz, weapon, arrDelay, passHitY, clsVicAg, prevArmorVal, vicId);
          } finally {
            simEmitDepth--;
          }
        }
      }
    } else {
      const headLen = weapon === 2 ? 3.4 : weapon === 0 ? 1.5 : isPistol ? 1.2 : 2.4;
      const tailLen = weapon === 2 ? 15 : weapon === 0 ? 5 : isPistol ? 3.2 : 9;
      const width = (weapon === 2 ? 0.085 : weapon === 0 ? 0.055 : isPistol ? 0.045 : 0.07) * fade.widthScale;
      const tailGain = (weapon === 0 ? 1.0 : isPistol ? 0.85 : 1.5) * fade.gainScale;
      const headGain = (isPistol ? HDR.tracer * 0.75 : HDR.tracer) * fade.gainScale;
      const beamAlpha = fade.alphaScale;
      emit(layerAdd, K_BEAM, sx, sy, sz, bx, by, bz, travel + (isPistol ? 0.2 : 0.3), tail, tailGain, beamAlpha, width * 1.25, 0, travel, 0, 0, 0, tailLen, segDelay);
      emit(layerAdd, K_BEAM, sx, sy, sz, bx, by, bz, travel + 0.03, head, headGain, beamAlpha, width, headLen, travel, 0, 0, 0, 0, segDelay);

      // Muzzle end and impact end are fog-tested separately: seeing a shooter must not
      // reveal what the round hit behind a wall, and vice versa.
      if (emitMuzzle) muzzleFlash(fx, fy, fz, ux, uz, weapon, team);
      if (vicVisible) {
        if (stop) coverImpact(stop, ey, weapon, segDelay + travel);
        else {
          const prevArmorVal = (vicId >= 0 && vicId < 32) ? prevArmor[vicId] : -1;
          const passHitY = hitsBody ? bodyHitY : ((isContinuation || (shooterAg && shooterVisible)) ? ey : NaN);
          impact(hitKind, x1, y1, ux, uz, weapon, segDelay + travel, passHitY, clsVicAg, prevArmorVal, vicId);
        }
      }
    }
    // Door wallbang VFX: spawn entry/exit wood splinters & sawdust on the first intact TILE_DOOR
    // span crossed by this tracer. Each face is fog-tested independently (offset outward 6 cm)
    // so defenders never learn an unseen shooter's entry side and shooters never peek past doors.
    const doorCross = findDoorCrossing(tileAt, x0, y0, x1, y1);
    if (doorCross) {
      const nScale = Math.max(1, weapon === 0 ? 0.6 : 1);
      const fracEn = clamp(doorCross.entryT / Math.max(0.05, len), 0, 1);
      const yEn = clamp(sy + (ey - sy) * fracEn, 0.3, 1.5);
      const delayEn = segDelay + Math.min(travel, travel * fracEn);
      if (isVisibleInView(doorCross.ex + doorCross.enx * 0.06, doorCross.ez + doorCross.enz * 0.06, team, SIGHT_Z_STAND)) {
        chips(doorCross.ex + doorCross.enx * 0.03, yEn, doorCross.ez + doorCross.enz * 0.03, doorCross.enx, doorCross.enz, n(Math.round(3 * nScale)), C.woodLight, 0.6, 0.02, 0.038, 3.2, 3.0, 2.0, delayEn);
        dust(doorCross.ex + doorCross.enx * 0.04, yEn, doorCross.ez + doorCross.enz * 0.04, doorCross.enx, doorCross.enz, 1, C.woodDust, 0.45, 0.32, 0.12, 0.5, 0.55, delayEn);
      }
      if (doorCross.hasExit) {
        const fracEx = clamp(doorCross.exitT / Math.max(0.05, len), 0, 1);
        const yEx = clamp(sy + (ey - sy) * fracEx, 0.3, 1.5);
        const delayEx = segDelay + Math.min(travel, travel * fracEx);
        if (isVisibleInView(doorCross.ox + doorCross.onx * 0.06, doorCross.oz + doorCross.onz * 0.06, -1, SIGHT_Z_STAND)) {
          chips(doorCross.ox + doorCross.onx * 0.03, yEx, doorCross.oz + doorCross.onz * 0.03, doorCross.onx, doorCross.onz, n(Math.round(5 * nScale)), C.woodLight, 0.65, 0.025, 0.046, 3.6, 4.2, 2.4, delayEx);
          dust(doorCross.ox + doorCross.onx * 0.05, yEx, doorCross.oz + doorCross.onz * 0.05, doorCross.onx, doorCross.onz, 1, C.woodDust, 0.52, 0.42, 0.16, 0.65, 0.65, delayEx);
        }
      }
    }
    if (prevOut) {
      prevOut.valid = Number.isInteger(owner) && owner >= 0;
      prevOut.owner = prevOut.valid ? (owner | 0) : -1;
      prevOut.weapon = weapon;
      prevOut.team = team;
      prevOut.hitKind = hitKind;
      prevOut.endX = x1;
      prevOut.endY = y1;
      prevOut.ey = ey;
      prevOut.delay = segDelay + travel;
      prevOut.dist = cumDist;
      prevOut.vicVisible = vicVisible;
    }
  }

  function spawnSlash(x0, y0, x1, y1, weapon, hitKind, team, agents, nAgents, owner) {
    if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return;
    // Resolve attacker & victim agents so a prone Quick-Knife swing behind LOW_COVER
    // (which never triggers prone_reveal_ticks) stays hidden from upright observers.
    let attAg = null;
    let vicAg = null;
    if (agents && nAgents > 0) {
      const hasOwner = Number.isInteger(owner) && owner >= 0 && owner < 32;
      let bestAttD2 = 1.25 * 1.25;
      let bestVicD2 = 0.75 * 0.75;
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        if (!ag || !Number.isFinite(ag.x) || !Number.isFinite(ag.y)) continue;
        const id = ag.id ?? i;
        if ((ag.team || 0) === team && ag.alive && !ag.downed) {
          if (hasOwner && id === owner) {
            attAg = ag;
          } else if (!hasOwner) {
            const dx = ag.x - x0;
            const dy = ag.y - y0;
            const d2 = dx * dx + dy * dy;
            if (d2 <= bestAttD2) { bestAttD2 = d2; attAg = ag; }
          }
        } else if ((ag.team || 0) !== team) {
          const dx = ag.x - x1;
          const dy = ag.y - y1;
          const d2 = dx * dx + dy * dy;
          if (d2 <= bestVicD2) { bestVicD2 = d2; vicAg = ag; }
        }
      }
    }
    const visAtt = isVisibleInView(x0, y0, team, attAg || SIGHT_Z_STAND);
    const hasSlashVictim = hitKind === 9 || hitKind === 10 || (weapon === 4 && hitKind === 7);
    const visVic = hasSlashVictim && isVisibleInView(x1, y1, 1 - team, vicAg || attAg || SIGHT_Z_STAND);
    if (!visAtt && !visVic) return;

    const dx = x1 - x0;
    const dz = y1 - y0;
    const len = Math.hypot(dx, dz);
    let hasDir = false;
    let ux = 1;
    let uz = 0;
    if (len >= 0.05) {
      ux = dx / len;
      uz = dz / len;
      hasDir = true;
    } else if (agents && nAgents > 0) {
      let bestD2 = 1.25 * 1.25;
      let bestAim = 0;
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        if (!ag || ag.team !== team || !ag.alive || ag.downed) continue;
        const ax = ag.x - x0;
        const ay = ag.y - y0;
        const d2 = ax * ax + ay * ay;
        if (d2 <= bestD2 && (!hasDir || d2 < bestD2)) {
          bestD2 = d2;
          bestAim = ag.aim || 0;
          hasDir = true;
        }
      }
      if (hasDir) {
        ux = Math.cos(bestAim);
        uz = Math.sin(bestAim);
      }
    }

    if (visAtt && hasDir) {
      const slashOwnerOk = owner !== undefined && owner !== null && Number.isFinite(owner) && owner >= 0;
      const gotSlashMuz = (slashOwnerOk && typeof deps.muzzleOfOwner === 'function')
        ? Boolean(deps.muzzleOfOwner(owner | 0, _muzzle))
        : Boolean(deps.muzzleNear && deps.muzzleNear(x0, y0, team, _muzzle));
      const yArc = gotSlashMuz ? clamp(_muzzle[1] + 0.04, 0.30, 1.45) : 1.30;
      // The rig's knife tip travels at 0.78 to 0.85 from the attacker whatever the tracer length,
      // and the hand leaves its wind-up about 0.09 s after the tracer tick.
      const ARC_R = 0.82;
      const ARC_DELAY = 0.10;
      const ARC_MAX_SPEED = 8;
      const halfSpan = 1.1;
      const tilt = 0.09;
      const theta0 = Math.atan2(uz, ux);
      const thetaC = theta0 - 0.03;
      // Velocity of the slashing operator, from where it was seen on the previous sim update.
      // The operator is the tracer's owner, or without one (old recordings) the team-mate standing
      // on the tracer origin: a neighbour's run-up is never borrowed. It must be alive and shown
      // in this view (fog of war). Unknown, or a jump no operator can run, counts as standing.
      let velX = 0;
      let velZ = 0;
      if (agents && nAgents > 0) {
        const hasOwner = Number.isInteger(owner) && owner >= 0 && owner < 32;
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag || (ag.team || 0) !== team || !ag.alive || ag.downed) continue;
          const id = ag.id ?? i;
          if (!(id >= 0 && id < 32)) continue;
          if (hasOwner ? id !== owner : !(Math.hypot(ag.x - x0, ag.y - y0) <= 0.1)) continue;
          if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) break;
          const vx = (ag.x - prevX[id]) / tickSpan;
          const vz = (ag.y - prevY[id]) / tickSpan;
          if (Number.isFinite(vx) && Number.isFinite(vz) && Math.hypot(vx, vz) <= ARC_MAX_SPEED) {
            velX = vx;
            velZ = vz;
          }
          break;
        }
      }
      const cx = x0 + velX * ARC_DELAY;
      const cz = y0 + velZ * ARC_DELAY;
      const teamCol = team === 1 ? C.blue : C.red;
      emit(layerAdd, K_ARC, cx, yArc, cz, velX, 0, velZ, 0.34, teamCol, 0.9, 0.7, ARC_R, 0.36 * ARC_R, halfSpan, 1, thetaC, tilt, 0.58, ARC_DELAY);
      emit(layerAdd, K_ARC, cx, yArc, cz, velX, 0, velZ, 0.30, C.silver, 1.5, 0.95, ARC_R, 0.12 * ARC_R, halfSpan, 1, thetaC, tilt, 0.32, ARC_DELAY);
      const nGlints = n(3);
      for (let j = 0; j < nGlints; j++) {
        const gu = rnd(0.35, 0.8);
        const gPhi = thetaC + halfSpan - gu * (2 * halfSpan);
        const cs = Math.cos(gPhi);
        const sn = Math.sin(gPhi);
        const gDelay = ARC_DELAY + gu * 0.10 + j * 0.01;
        const gx = x0 + velX * gDelay + ARC_R * cs;
        const gy = yArc + tilt * Math.sin(gPhi - thetaC);
        const gz = y0 + velZ * gDelay + ARC_R * sn;
        const gSpd = rnd(3.2, 5.5);
        emit(layerAdd, K_SPARK, gx, gy, gz, sn * gSpd, rnd(0.2, 1.2), -cs * gSpd, rnd(0.10, 0.18), C.silver, HDR.spark * 0.75, 1, 0.025, 0.01, 6, 4, Math.random(), 0, 0.03, gDelay);
      }
    }

    if (visVic) {
      const delay = 0.07;
      if (hitKind === 10) {
        emit(layerAdd, K_GLOW, x1, 1.05, y1, 0, 0, 0, 0.08, C.white, 2.2, 1, 0.14, 0.32, 0, 0, 0, 0, 0, delay);
        emit(layerAlpha, K_PUFF, x1, 1.05, y1, ux * 1.4, 0.3, uz * 1.4, 0.18, C.bloodDropMist, 0.45, 0.28, 0.06, 0.20, 0, 3.0, Math.random(), 0, 0, delay);
        chips(x1, 1.0, y1, ux, uz, n(3), C.bloodDrop, 0.58, 0.010, 0.018, 1.0, 2.4, 0.68, delay);
        sparks(x1, 1.05, y1, ux, uz, n(4), C.crimson, C.fireEdge, HDR.spark * 0.7, 4, delay);
        const sAng = Math.atan2(uz, ux);
        const sh = bloodHash01(x1, y1, curTick * 7 + 10);
        if (isSolidTile(x1 + ux * 0.55, y1 + uz * 0.55)) {
          const ws = snapWallDecalToFace(x1, y1, ux, uz, 1.0, x1, y1);
          addBloodDecal(7, ws.wx, clamp(1.02, 0.25, ws.maxY > 0 ? ws.maxY - 0.12 : 1.35), ws.wz, 0.24, sAng, sh, 0.55, 0.22, false, ws.nx, 0, ws.nz, ws.maxY);
        } else {
          addBloodDecal(4, x1 + ux * 0.42, 0.044, y1 + uz * 0.42, 0.22, sAng + 0.18, sh, 0.55, 0.22);
        }
      } else if (weapon === 4 && hitKind === 7) {
        const ix = x1 - ux * 0.08;
        const iz = y1 - uz * 0.08;
        sparks(ix, 1.0, iz, -ux, -uz, n(6), C.shield, C.silver, HDR.spark * 0.85, 5.5, delay);
        emit(layerAdd, K_STAR, ix, 1.0, iz, 0, 0, 0, 0.08, C.shield, HDR.spark * 0.85, 1, 0.12, 0.36, 0, 0, Math.random(), 0, 4, delay);
      } else if (hitKind === 9) {
        let cut = false;
        if (agents && nAgents > 0) {
          for (let i = 0; i < nAgents; i++) {
            const ag = agents[i];
            if (!ag || ag.team === team) continue;
            if (!Number.isFinite(ag.x) || !Number.isFinite(ag.y)) continue;
            const id = ag.id ?? i;
            const rawAg = (id >= 0 && id < 32 && rawById[id]) ? rawById[id] : ag;
            const d = Math.hypot(rawAg.x - x1, rawAg.y - y1);
            if (!(d <= 0.6)) continue;
            if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
            if (rawAg !== ag && (!Number.isFinite(rawAg.x) || !Number.isFinite(rawAg.y) || !isVisibleInView(rawAg.x, rawAg.y, rawAg.team, rawAg))) continue;
            const hpNow = (rawAg.hp || 0) + (rawAg.armor || 0);
            const hasPrev = id >= 0 && id < 32 && prevHp[id] >= 0;
            if (hasPrev ? !(hpNow < prevHp[id] - 1e-3) : !(d <= 0.3 && ag.alive && !ag.downed)) continue;
            cut = true;
            break;
          }
        }
        if (cut) {
          emit(layerAdd, K_GLOW, x1, 1.05, y1, 0, 0, 0, 0.07, C.white, 2.0, 1, 0.12, 0.26, 0, 0, 0, 0, 0, delay);
          emit(layerAlpha, K_PUFF, x1, 1.05, y1, uz * 1.2, 0.25, -ux * 1.2, 0.18, C.bloodDropMist, 0.45, 0.26, 0.06, 0.19, 0, 3.0, Math.random(), 0, 0, delay);
          chips(x1, 1.0, y1, ux, uz, n(2), C.bloodDrop, 0.58, 0.010, 0.016, 1.0, 2.0, 0.65, delay);
          const slashAng = Math.atan2(-ux, uz);
          if (isSolidTile(x1 + uz * 0.38, y1 - ux * 0.38)) {
            const ws = snapWallDecalToFace(x1, y1, uz, -ux, 0.85, x1, y1);
            addBloodDecal(7, ws.wx, clamp(1.0, 0.25, ws.maxY > 0 ? ws.maxY - 0.12 : 1.35), ws.wz, 0.18, slashAng, bloodHash01(x1, y1, curTick * 5 + 9), 0.45, 0.24, false, ws.nx, 0, ws.nz, ws.maxY);
          } else {
            addBloodDecal(4, x1 + uz * 0.32, 0.044, y1 - ux * 0.32, 0.16, slashAng, bloodHash01(x1, y1, curTick * 5 + 9), 0.45, 0.24);
          }
        }
      }
    }
  }

  function flashBurst(x, z, seed = 0) {
    // Crisp high-contrast stun flash: tight white-hot core, cool cyan optical fringe,
    // dual counter-rotating anisotropic stars, floor concussion ring, restrained pool (0 Math.random()).
    const s = (
      (seed >>> 0) ^
      Math.imul(Math.round(x * 16) | 0, 0x9e3779b1) ^
      Math.imul(Math.round(z * 16) | 0, 0x85ebca6b)
    ) >>> 0;
    const h0 = bloodHash01(x, z, s + 3);
    const h1 = bloodHash01(z, x, s + 7);
    emit(layerAdd, K_GLOW, x, 1.1, z, 0, 0, 0, 0.15, C.white, HDR.fire * 1.4, 1, 0.35, 1.85, 0, 0, 0, 0, 0, 0);
    emit(layerAdd, K_GLOW, x, 1.1, z, 0, 0, 0, 0.22, C.shield, HDR.fire * 0.45, 0.92, 0.60, 3.1, 0, 0, 0, 0, 0, 0);
    emit(layerAdd, K_STAR, x, 1.1, z, 0, 0, 0, 0.15, C.white, HDR.fire, 1, 0.9, 3.8, 0, 0, h0, 1.2, 6, 0);
    emit(layerAdd, K_STAR, x, 1.1, z, 0, 0, 0, 0.22, C.shield, HDR.fire * 0.72, 0.95, 0.5, 2.7, 0, 0, h1, -1.6, 4, 0);
    ring(x, 0.09, z, C.white, 1.5, 0.88, 0.35, 4.6, 0.26, 0.04, 0);
    emit(layerAdd, K_POOL, x, 0.045, z, 0, 0, 0, 0.28, C.silver, 0.36, 1, 1.2, 2.8, 0, 0, 0, 0, 0, 0);
    spawnDynLight(x, 1.25, z, 0xdbf0ff, 70, 12.0, 0.24, 2);
    detSparks(x, 1.0, z, 0, 0, n(16), C.white, C.shield, HDR.spark, 9, 0, s + 11);
    detDust(x, 0.7, z, 0, 0, n(3), C.powder, 0.75, 0.4, 0.4, 1.4, 1.4, 0.05, s + 29);
    addDetDecal(1, x, 0.041, z, 0.75, C.soot, 1, 0.45, s + 41);
  }

  // What the hand grenade and the bomb share: flash, cloud, dirt, fragment strikes and the mark on the floor.
  function blastBurst(kind, x, z, seed) {
    const big = kind === 'bomb';
    const { size, reach } = BLAST_KINDS[kind];
    const h0 = bloodHash01(x, z, seed + 3);
    const h1 = bloodHash01(z, x, seed + 7);
    spawnDynLight(x, 0.9 * size, z, 0xffc27a, big ? 230 : 150, reach * 1.8, big ? 0.7 : 0.16, big ? 4 : 3, 0, big ? 0.2 : 0);
    if (blasts) blasts.spawn(kind, x, z, now, h0 * 7);
    else {
      const flash = big ? 0.16 : 0.085;
      // High and small enough that the floor does not cut the picture-facing squares in a straight line.
      emit(layerAdd, K_GLOW, x, 0.85 * size, z, 0, 0, 0, flash, C.fireCore, HDR.fire * 1.2, 1, 0.8 * size, 1.35 * size, 0, 0, h0, 0, 0, 0);
      emit(layerAdd, K_STAR, x, 0.85 * size, z, 0, 0, 0, flash * 0.8, C.fireCore, HDR.fire, 1, 0.7 * size, 1.7 * size, 0, 0, h1, 0, 9, 0);
      if (big) for (let k = 0; k < 7; k++) {
        const ang = k * 2.4;
        emit(layerAdd, K_GLOW, x + Math.cos(ang) * 0.32 * k, 1.9 + 0.3 * k, z + Math.sin(ang) * 0.32 * k, 0, 2.2, 0, 0.36 + 0.05 * k, C.fireEdge, 1.1, 1, 2.4, 3.6, 0, 0, h0, 0, 0, 0.06);
      }
      emit(layerAdd, K_POOL, x, 0.045, z, 0, 0, 0, flash * 1.8, C.fireCore, 0.5, 1, reach * 0.4, reach * 0.6, 0, 0, 0, 0, 0, 0);
      // Software rendering, no volume: grey puffs that rise in the middle and run outward along the floor, short of walls.
      detDust(x, 0.45 * size, z, 0, 0, big ? 9 : 6, C.concreteDust, 0.24, 0.5, 0.45 * size, 1.25 * size, big ? 2.4 : 1.2, 0.02, seed + 61);
      const rays = big ? 26 : 16;
      for (let k = 0; k < rays; k++) {
        const ang = ((k + bloodHash01(x, z, seed + 71 + k)) / rays) * 6.2832;
        const ux = Math.cos(ang);
        const uz = Math.sin(ang);
        let free = 0;
        while (free < reach * 0.8 && !isSolidTile(x + ux * (free + 0.5), z + uz * (free + 0.5))) free += 0.2;
        free *= 0.35 + 0.65 * bloodHash01(x + k, z, seed + 81); // some stay near the burst, so the dust is one sheet
        const drag = 4.5;
        emit(layerAlpha, K_PUFF, x, 0.3, z, ux * free * drag, 0.35, uz * free * drag, big ? 1.5 : 0.95,
          C.concreteDust, 0.46, 0.34, 0.45 * size, 1.25 * Math.sqrt(size), 0, drag, bloodHash01(z, x, seed + 91 + k), 0.4, 0, 0.02);
      }
    }
    // Hot fragments: thin, fast and short-lived.
    detSparks(x, 0.5 * size, z, 0, 0, n(big ? 54 : 26), C.fireCore, C.fireEdge, HDR.spark, big ? 24 : 17, 0, seed + 11);
    // Clods and broken paving thrown out of the cloud; they bounce once and stay for a while.
    detChips(x, 0.3, z, 0, 0, n(big ? 46 : 22), C.concrete, 0.34, 0.022, 0.075 * Math.sqrt(size), 1.35, big ? 12 : 8.5, 6, 0.02, seed + 211);
    detChips(x, 0.3, z, 0, 0, n(big ? 26 : 12), C.soot, 1.5, 0.02, 0.06 * Math.sqrt(size), 1.6, big ? 9 : 6, 6, 0.02, seed + 401);
    // Fragments strike the walls around the burst.
    const strikes = n(big ? 26 : 18);
    for (let k = 0; k < strikes; k++) {
      const ang = ((k + bloodHash01(x, z, seed + 503 + k)) / strikes) * 6.2832;
      const ux = Math.cos(ang);
      const uz = Math.sin(ang);
      const w = snapWallDecalToFace(x, z, ux, uz, reach, NaN, NaN);
      if (!Number.isFinite(w.wx)) continue;
      const top = w.maxY > 0 ? w.maxY - 0.1 : 1.5;
      const hy = 0.2 + bloodHash01(z, x, seed + 601 + k) * (top - 0.2);
      addDetDecal(0, w.wx, hy, w.wz, 0.05 + 0.05 * bloodHash01(x + k, z, seed + 7), C.concrete, 0.5, 0.95, seed + 701 + k, w.nx, 0, w.nz, w.maxY);
      detDust(w.wx, hy, w.wz, w.nx, w.nz, 1, C.concreteDust, 0.5, 0.5, 0.06, 0.34, 0.5, Math.hypot(w.wx - x, w.wz - z) / 90, seed + 801 + k);
    }
    addDetDecal(8, x, 0.041, z, big ? 9.6 : 2.9, C.soot, 0.8, 0.86, seed + 41);
  }

  function heExplosionBurst(x, z) {
    recordHeBlast(x, z);
    blastBurst('grenade', x, z, (Math.imul(curTick + 3, 0x9e3779b1) ^ Math.imul(Math.round(x * 8) | 0, 0x85ebca6b) ^ Math.imul(Math.round(z * 8) | 0, 0xc2b2ae35)) >>> 0);
  }

  function doorBreach(x, z) {
    // 3D tumbling timber planks plus fine wood splinters that bounce once and stay on the floor.
    spawnDoorPlanks(x, z);
    for (let k = 0; k < n(9); k++) {
      const ang = Math.random() * 6.2832;
      const spd = rnd(1.8, 6.0);
      emit(layerAlpha, K_CHIP, x + rnd(-0.3, 0.3), rnd(0.4, 1.5), z + rnd(-0.2, 0.2),
        Math.cos(ang) * spd, rnd(1.6, 5.2), Math.sin(ang) * spd,
        rnd(7, 10), k % 3 === 0 ? C.woodLight : C.wood, rnd(0.5, 0.75), 1, 0.06, 0.06, 17, 0, Math.random(), rnd(-14, 14), rnd(3.2, 5.0), 0);
    }
    chips(x, 1.0, z, 0, 0, n(10), C.woodLight, 0.6, 0.022, 0.045, 2.4, 6.0, 6.0, 0);
    dust(x, 0.7, z, 0, 0, n(4), C.woodDust, 0.5, 0.55, 0.45, 1.7, 1.4, 0);
    sparks(x, 1.0, z, 0, 0, n(6), C.fireEdge, C.fireCore, HDR.spark * 0.7, 6, 0);
    emit(layerAdd, K_GLOW, x, 1.0, z, 0, 0, 0, 0.1, C.fireEdge, HDR.spark, 1, 0.4, 1.1, 0, 0, 0, 0, 0, 0);
    ring(x, 0.08, z, C.neutral, 1.0, 0.7, 0.35, 2.6, 0.34, 0.07, 0);
    addDecal(2, x, 0.040, z, 1.25, C.woodLight, 0.5, 0.9);
    addDecal(1, x, 0.041, z, 0.85, C.soot, 1, 0.4);
  }

  function bombBeep(x, z, urgency, critical = false, seed = 0) {
    // Lives shrink with the beep period so late, fast beeps do not pile up into a solid disc.
    const life = 0.09 + 0.17 * (1 - urgency);
    emit(layerAdd, K_GLOW, x, 0.39, z, 0, 0, 0, life, C.objectiveHot, HDR.objective * (0.65 + 0.45 * urgency), 1, 0.2, 0.42 + 0.2 * urgency, 0, 0, 0, 0, 0, 0);
    emit(layerAdd, K_POOL, x, 0.045, z, 0, 0, 0, life * 1.2, C.objective, 0.16 + 0.12 * urgency, 1, 1.1, 1.6 + 0.6 * urgency, 0, 0, 0, 0, 0, 0);
    ring(x, 0.08, z, C.objective, 1.2, 0.7, 0.3, 2.4 + 1.6 * urgency, 0.14 + 0.36 * (1 - urgency), 0.045, 0);
    if (critical) {
      const crit = clamp((urgency - 0.72) / 0.28, 0, 1);
      emit(layerAdd, K_STAR, x, 0.42, z, 0, 0, 0, 0.09, C.fireCore, HDR.objective * (0.85 + 0.75 * crit), 1, 0.14, 0.40 + 0.28 * crit, 0, 0, bloodHash01(x, z, seed + 3), 1.8, 6, 0);
      ring(x, 0.08, z, C.crimson, 1.2, 0.75, 0.18, 1.5 + 1.1 * crit, 0.16, 0.04, 0);
      detSparks(x, 0.42, z, 0, 0, n(2), C.fireCore, C.crimson, HDR.spark * 0.75, 2.8 + 1.2 * crit, 0, seed + 13);
    }
  }

  function detonation(x, z) {
    blastBurst('bomb', x, z, (Math.imul(curTick + 11, 0x9e3779b1) ^ Math.imul(Math.round(x * 8) | 0, 0x85ebca6b) ^ Math.imul(Math.round(z * 8) | 0, 0xc2b2ae35)) >>> 0);
  }

  // ---------- Flashbang, smoke & HE canisters (in flight, consolidated 1 DC per active type; 0 DC idle) ----------
  const flashCanGeom = tg(buildCanisterGeometry('flash'));
  const smokeCanGeom = tg(buildCanisterGeometry('smoke'));
  const heCanGeom = tg(buildCanisterGeometry('he'));
  const flashCanMat = makeCanisterMaterial(new THREE.Color(PALETTE.fireCore).multiplyScalar(HDR.spark), tm);
  const smokeCanMat = makeCanisterMaterial(new THREE.Color(0x10b981).multiplyScalar(HDR.teamGlow), tm);
  const heCanMat = makeCanisterMaterial(new THREE.Color(0xef4444).multiplyScalar(HDR.spark), tm);
  const flashCanInst = new THREE.InstancedMesh(flashCanGeom, flashCanMat, MAX_FLASH_CANISTERS);
  flashCanInst.name = 'flashCanInst';
  flashCanInst.count = 0;
  flashCanInst.visible = false;
  flashCanInst.frustumCulled = false;
  flashCanInst.castShadow = false;
  flashCanInst.receiveShadow = !low;
  scene.add(flashCanInst);
  const smokeCanInst = new THREE.InstancedMesh(smokeCanGeom, smokeCanMat, MAX_SMOKES + MAX_FLASH_CANISTERS);
  smokeCanInst.name = 'smokeCanInst';
  smokeCanInst.count = 0;
  smokeCanInst.visible = false;
  smokeCanInst.frustumCulled = false;
  smokeCanInst.castShadow = false;
  smokeCanInst.receiveShadow = !low;
  scene.add(smokeCanInst);
  const heCanInst = new THREE.InstancedMesh(heCanGeom, heCanMat, MAX_FLASH_CANISTERS);
  heCanInst.name = 'heCanInst';
  heCanInst.count = 0;
  heCanInst.visible = false;
  heCanInst.frustumCulled = false;
  heCanInst.castShadow = false;
  heCanInst.receiveShadow = !low;
  scene.add(heCanInst);

  // ---------- Spent STANAG magazines, 12-ga shotgun hulls, brass casings & door-breach planks (0 DC idle, shared canisterPropV1) ----------

  const spentMagGeom = tg(buildSpentMagGeometry());
  const spentMagInst = new THREE.InstancedMesh(spentMagGeom, flashCanMat, MAX_MAGS);
  spentMagInst.name = 'spentMagInst';
  spentMagInst.count = 0;
  spentMagInst.visible = false;
  spentMagInst.frustumCulled = false;
  spentMagInst.castShadow = false;
  spentMagInst.receiveShadow = !low;
  const _magInitCol = new THREE.Color(0x2d333d);
  for (let i = 0; i < MAX_MAGS; i++) spentMagInst.setColorAt(i, _magInitCol);
  scene.add(spentMagInst);
  const magState = makeDebrisState(MAX_MAGS, 7.0);
  let magCursor = 0;

  function spentMagColor(weapon, team) {
    // Pre-compensated for mergePropParts()'s 0.73 linear cap so rendered albedo matches ops_guns.js finishes.
    if (weapon === 1) return team === 1 ? 0x998460 : 0x593020; // HK416 tan (0x857252) / AK-74 bakelite (0x4c281a)
    if (weapon === 2) return team === 1 ? 0x4e5257 : 0x5e6268; // SR-25 polymer (0x43474b) / SVD parkerized (0x50545a)
    return 0x4e5358; // pistols / fallback (DARK 0x43474c)
  }

  function spawnSpentMag(x, z, aim, weapon = 1, crouched = false, prone = false, team = 0) {
    const m = magState[magCursor];
    magCursor = (magCursor + 1) % MAX_MAGS;
    const fx = Math.cos(aim);
    const fz = Math.sin(aim);
    const lx = fz;
    const lz = -fx;
    const isPistol = weapon === 3;
    const isDmr = weapon === 2;
    const fwdOff = isPistol ? 0.20 : 0.32;
    const leftOff = isPistol ? 0.06 : 0.12;
    const fwdSpd = isPistol ? rnd(0.35, 0.7) : rnd(0.55, 1.15);
    const leftSpd = isPistol ? rnd(0.30, 0.65) : rnd(0.65, 1.35);
    m.active = true;
    m.bounced = false;
    m.settled = false;
    m.floorY = 0;
    m.color = spentMagColor(weapon, team);
    m.x = x + fx * fwdOff + lx * leftOff;
    m.y = prone ? 0.24 : crouched ? 0.62 : 0.96;
    m.z = z + fz * fwdOff + lz * leftOff;
    m.vx = fx * fwdSpd + lx * leftSpd;
    m.vy = isPistol ? rnd(0.1, 0.5) : rnd(0.6, 1.3);
    m.vz = fz * fwdSpd + lz * leftSpd;
    m.rx = rnd(-0.6, 0.6);
    m.ry = -aim + rnd(-0.4, 0.4);
    m.rz = rnd(-0.6, 0.6);
    m.vrx = rnd(-10, 10);
    m.vry = rnd(-6, 6);
    m.vrz = rnd(-10, 10);
    m.sx = isPistol ? 0.55 : isDmr ? 1.08 : 1.0;
    m.sy = isPistol ? 0.64 : 1.0;
    m.sz = isPistol ? 0.70 : isDmr ? 0.88 : 1.0;
    m.age = 0;
    m.maxAge = 7.0;
  }

  function clearSpentMags() {
    for (let i = 0; i < MAX_MAGS; i++) { magState[i].active = false; magState[i].settled = false; magState[i].floorY = 0; }
    magCursor = 0;
    spentMagInst.count = 0;
    spentMagInst.visible = false;
  }

  const shotgunHullGeom = tg(buildShotgunHullGeometry());
  const shotgunHullInst = new THREE.InstancedMesh(shotgunHullGeom, flashCanMat, MAX_HULLS);
  shotgunHullInst.name = 'shotgunHullInst';
  shotgunHullInst.count = 0;
  shotgunHullInst.visible = false;
  shotgunHullInst.frustumCulled = false;
  shotgunHullInst.castShadow = false;
  shotgunHullInst.receiveShadow = !low;
  scene.add(shotgunHullInst);
  const hullState = makeDebrisState(MAX_HULLS, 5.5);
  let hullCursor = 0;

  function spawnShotgunHull(ep, ux, uz, seed = -1) {
    const det = seed >= 0;
    let k = 0;
    const r = (lo, hi) => (det ? lo + bloodHash01(ep.x, ep.z, (seed + (k++) * 17) >>> 0) * (hi - lo) : rnd(lo, hi));
    const h = hullState[hullCursor];
    hullCursor = (hullCursor + 1) % MAX_HULLS;
    const side = r(1.6, 2.8);
    h.active = true;
    h.bounced = false;
    h.settled = false;
    h.floorY = 0;
    h.x = ep.x;
    h.y = ep.y;
    h.z = ep.z;
    h.vx = -uz * side + ux * r(-0.45, 0.35);
    h.vy = r(2.0, 3.2);
    h.vz = ux * side + uz * r(-0.45, 0.35);
    h.rx = r(0, 6.2832);
    h.ry = r(0, 6.2832);
    h.rz = r(0, 6.2832);
    h.vrx = r(-18, 18);
    h.vry = r(-12, 12);
    h.vrz = r(-18, 18);
    h.age = 0;
    h.maxAge = 5.5;
  }

  function clearShotgunHulls() {
    for (let i = 0; i < MAX_HULLS; i++) { hullState[i].active = false; hullState[i].settled = false; hullState[i].floorY = 0; }
    hullCursor = 0;
    shotgunHullInst.count = 0;
    shotgunHullInst.visible = false;
  }

  const maxCasings = low ? 48 : 80;
  const brassCasingGeom = tg(buildBrassCasingGeometry());
  const brassCasingInst = new THREE.InstancedMesh(brassCasingGeom, flashCanMat, maxCasings);
  brassCasingInst.name = 'brassCasingInst';
  brassCasingInst.count = 0;
  brassCasingInst.visible = false;
  brassCasingInst.frustumCulled = false;
  brassCasingInst.castShadow = false;
  brassCasingInst.receiveShadow = !low;
  scene.add(brassCasingInst);
  const brassCasingState = makeDebrisState(maxCasings, 3.6);
  let brassCasingCursor = 0;

  function spawnBrassCasing(ep, ux, uz, weapon, seed = -1) {
    const det = seed >= 0;
    let k = 0;
    const r = (lo, hi) => (det ? lo + bloodHash01(ep.x, ep.z, (seed + (k++) * 19) >>> 0) * (hi - lo) : rnd(lo, hi));
    const c = brassCasingState[brassCasingCursor];
    brassCasingCursor = (brassCasingCursor + 1) % maxCasings;
    const rx = -uz;
    const rz = ux;
    let vSide;
    let vFwd;
    let vy;
    let vrMax;
    if (weapon === 2) {
      c.sx = 1.24; c.sy = 1.28; c.sz = 1.24; c.floorY = 0.048;
      vSide = r(2.2, 3.3); vFwd = r(-0.6, 0.2); vy = r(2.0, 2.8);
      vrMax = 20; c.maxAge = 4.2;
    } else if (weapon === 3) {
      c.sx = 1.05; c.sy = 0.58; c.sz = 1.05; c.floorY = 0.046;
      vSide = r(1.9, 3.0); vFwd = r(-0.8, -0.1); vy = r(2.3, 3.3);
      vrMax = 30; c.maxAge = 3.2;
    } else {
      c.sx = 1.04; c.sy = 1.04; c.sz = 1.04; c.floorY = 0.046;
      vSide = r(2.6, 4.0); vFwd = r(-0.9, -0.2); vy = r(2.2, 3.2);
      vrMax = 26; c.maxAge = 3.6;
    }
    c.active = true;
    c.bounced = false;
    c.settled = false;
    c.x = ep.x;
    c.y = ep.y;
    c.z = ep.z;
    c.vx = rx * vSide + ux * vFwd;
    c.vy = vy;
    c.vz = rz * vSide + uz * vFwd;
    c.rx = r(0, 6.2832);
    c.ry = r(0, 6.2832);
    c.rz = r(0, 6.2832);
    c.vrx = r(-vrMax, vrMax);
    c.vry = r(-vrMax, vrMax);
    c.vrz = r(-vrMax, vrMax);
    c.age = 0;
  }

  function clearBrassCasings() {
    for (let i = 0; i < maxCasings; i++) brassCasingState[i].active = false;
    brassCasingCursor = 0;
    brassCasingInst.count = 0;
    brassCasingInst.visible = false;
  }

  const doorPlankGeom = tg(buildDoorPlankGeometry());
  const doorPlankInst = new THREE.InstancedMesh(doorPlankGeom, flashCanMat, MAX_PLANKS);
  doorPlankInst.count = 0;
  doorPlankInst.visible = false;
  doorPlankInst.frustumCulled = false;
  doorPlankInst.castShadow = false;
  doorPlankInst.receiveShadow = !low;
  scene.add(doorPlankInst);
  const plankState = makeDebrisState(MAX_PLANKS, 7.5);
  let plankCursor = 0;

  function spawnDoorPlanks(x, z) {
    for (let k = 0; k < 5; k++) {
      const p = plankState[plankCursor];
      plankCursor = (plankCursor + 1) % MAX_PLANKS;
      const ang = (k / 5) * Math.PI * 2 + rnd(-0.45, 0.45);
      const spd = rnd(2.2, 5.4);
      p.active = true;
      p.bounced = false;
      p.settled = false;
      p.floorY = 0;
      p.x = x + rnd(-0.32, 0.32);
      p.y = rnd(0.55, 1.55);
      p.z = z + rnd(-0.24, 0.24);
      p.vx = Math.cos(ang) * spd;
      p.vy = rnd(1.8, 4.6);
      p.vz = Math.sin(ang) * spd;
      p.rx = rnd(-1.2, 1.2);
      p.ry = rnd(0, Math.PI * 2);
      p.rz = rnd(-1.2, 1.2);
      p.vrx = rnd(-11, 11);
      p.vry = rnd(-8, 8);
      p.vrz = rnd(-11, 11);
      p.age = 0;
      p.maxAge = 7.5;
    }
  }

  function clearDoorPlanks() {
    for (let i = 0; i < MAX_PLANKS; i++) { plankState[i].active = false; plankState[i].settled = false; plankState[i].floorY = 0; }
    plankCursor = 0;
    doorPlankInst.count = 0;
    doorPlankInst.visible = false;
  }

  // ---------- 3D Dismembered Body Parts & Rigid-Body Physics (0 DC idle, shared flashCanMat) ----------
  const GIB_GRAVITY = 17.5;
  function makeGibPool(geom, maxCount, floorY, bounceRest, friction, restRx, restRz, wallPad = 0.22) {
    const inst = new THREE.InstancedMesh(tg(geom), flashCanMat, maxCount);
    inst.name = 'gibPool';
    inst.count = 0;
    inst.visible = false;
    inst.frustumCulled = false;
    inst.castShadow = !low;
    inst.receiveShadow = !low;
    scene.add(inst);
    const items = [];
    for (let i = 0; i < maxCount; i++) {
      items.push({
        active: false, settled: false, bounces: 0,
        x: 0, y: 0, z: 0,
        vx: 0, vy: 0, vz: 0,
        rx: 0, ry: 0, rz: 0,
        vrx: 0, vry: 0, vrz: 0,
        scale: 1, skidDist: 0, bleedBudget: 0, airDropAcc: 0, seed: 0,
      });
    }
    return { inst, items, maxCount, cursor: 0, floorY, bounceRest, friction, restRx, restRz, wallPad };
  }

  const gibPools = {
    head: [
      makeGibPool(buildGibHeadGeometry(0), MAX_GIB_HEAD, 0.115, 0.40, 6.2, Math.PI * 0.46, 0.2, 0.22),
      makeGibPool(buildGibHeadGeometry(1), MAX_GIB_HEAD, 0.115, 0.40, 6.2, Math.PI * 0.46, 0.2, 0.22),
    ],
    arm: [
      makeGibPool(buildGibArmGeometry(0), MAX_GIB_ARM, 0.068, 0.28, 8.8, 0, 0, 0.34),
      makeGibPool(buildGibArmGeometry(1), MAX_GIB_ARM, 0.068, 0.28, 8.8, 0, 0, 0.34),
    ],
    leg: [
      makeGibPool(buildGibLegGeometry(0), MAX_GIB_LEG, 0.088, 0.24, 9.6, 0, 0, 0.44),
      makeGibPool(buildGibLegGeometry(1), MAX_GIB_LEG, 0.088, 0.24, 9.6, 0, 0, 0.44),
    ],
    torso: [
      makeGibPool(buildGibTorsoGeometry(0), MAX_GIB_TORSO, 0.070, 0.22, 10.5, 0, 0, 0.30),
      makeGibPool(buildGibTorsoGeometry(1), MAX_GIB_TORSO, 0.070, 0.22, 10.5, 0, 0, 0.30),
    ],
    flesh: makeGibPool(buildGibFleshGeometry(), MAX_GIB_FLESH, 0.055, 0.26, 9.2, 0, 0, 0.16),
  };
  const allGibPools = [
    gibPools.head[0], gibPools.head[1],
    gibPools.arm[0], gibPools.arm[1],
    gibPools.leg[0], gibPools.leg[1],
    gibPools.torso[0], gibPools.torso[1],
    gibPools.flesh,
  ];

  function spawnGib(pool, x, y, z, vx, vy, vz, scale, bleedBudget, seed) {
    const g = pool.items[pool.cursor];
    pool.cursor = (pool.cursor + 1) % pool.maxCount;
    const h0 = bloodHash01(x, z, seed * 13 + 1);
    const h1 = bloodHash01(z, x, seed * 19 + 3);
    const h2 = bloodHash01(x + z, y, seed * 29 + 7);
    g.active = true;
    g.settled = false;
    g.bounces = 0;
    g.x = x;
    g.y = Math.max(pool.floorY + 0.08, y);
    g.z = z;
    g.vx = vx;
    g.vy = vy;
    g.vz = vz;
    g.rx = (h0 - 0.5) * Math.PI * 2;
    g.ry = Math.atan2(-vz, vx) + (h1 - 0.5) * 1.4;
    g.rz = (h2 - 0.5) * Math.PI * 2;
    g.vrx = (h0 - 0.5) * 22;
    g.vry = (h1 - 0.5) * 16;
    g.vrz = (h2 - 0.5) * 22;
    g.scale = scale;
    g.skidDist = 0;
    g.bleedBudget = bleedBudget;
    g.airDropAcc = 0;
    g.seed = seed;
  }

  function clearAllGibs() {
    gibBudget = 0;
    gibRate = 1;
    gibTickWall = -1;
    for (let p = 0; p < allGibPools.length; p++) {
      const pool = allGibPools[p];
      for (let i = 0; i < pool.maxCount; i++) pool.items[i].active = false;
      pool.cursor = 0;
      pool.inst.count = 0;
      pool.inst.visible = false;
    }
  }

  // One rigid-body integration step for a flying / skidding body part.
  function integrateGibStep(pool, g, dt, allowTrails) {
    const fY = pool.floorY;
    const airborne = g.y > fY + 0.005 || g.vy > 0.05;
    if (airborne) {
      const drag = Math.exp(-0.42 * dt);
      g.vx *= drag;
      g.vz *= drag;
      g.vy -= GIB_GRAVITY * dt;
    }
    const nx = g.x + g.vx * dt;
    const nz = g.z + g.vz * dt;
    const pad = pool.wallPad * g.scale;
    const sx = g.vx > 0 ? pad : (g.vx < 0 ? -pad : 0);
    const sz = g.vz > 0 ? pad : (g.vz < 0 ? -pad : 0);
    const hitX = isSolidTile(nx + sx, g.z) || isSolidTile(nx, g.z);
    const hitZ = isSolidTile(g.x, nz + sz) || isSolidTile(g.x, nz);
    if (hitX || hitZ) {
      const wallSpd = Math.hypot(g.vx, g.vz);
      if (allowTrails && wallSpd > 1.4 && g.bleedBudget > 0 && isVisibleInView(g.x, g.z, -1)) {
        const ang = Math.atan2(g.vz, g.vx);
        const sh = bloodHash01(g.x, g.z, g.seed + g.bounces * 17 + 5);
        const gNx = hitX ? (g.vx > 0 ? -1 : 1) : 0;
        const gNz = hitX ? 0 : (g.vz > 0 ? -1 : 1);
        const ws = snapWallDecalToFace(g.x - g.vx * 0.05, g.z - g.vz * 0.05, -gNx, -gNz, 1.0, g.x, g.z);
        addBloodDecal(7, ws.wx, clamp(g.y, 0.22, ws.maxY > 0 ? Math.min(1.35, ws.maxY - 0.12) : 1.35), ws.wz, 0.28 + Math.min(0.32, wallSpd * 0.035), ang, sh, 0.86, 0.18, true, ws.nx, 0, ws.nz, ws.maxY);
        addBloodDecal(4, g.x, 0.042, g.z, 0.34 + sh * 0.24, ang + Math.PI, bloodHash01(g.z, g.x, g.seed + 3), 0.78, 0.25, true);
        emit(layerAlpha, K_PUFF, g.x, Math.max(0.2, g.y), g.z, -g.vx * 0.12, 0.2, -g.vz * 0.12, 0.28, C.bloodMist, 0.45, 0.45, 0.08, 0.28, 0, 3.0, sh, 0, 0, 0);
        g.bleedBudget = Math.max(0, g.bleedBudget - 1);
      }
      if (hitX) {
        g.vx = -g.vx * 0.34;
        g.vz *= 0.68;
      } else {
        g.x = nx;
      }
      if (hitZ) {
        g.vz = -g.vz * 0.34;
        g.vx *= 0.68;
      } else {
        g.z = nz;
      }
      g.vrx = -g.vrx * 0.55 + (bloodHash01(g.x, g.z, g.seed + 71) - 0.5) * 6;
      g.vrz = -g.vrz * 0.55 + (bloodHash01(g.z, g.x, g.seed + 73) - 0.5) * 6;
    } else {
      g.x = nx;
      g.z = nz;
    }
    g.y += g.vy * dt;
    g.rx += g.vrx * dt;
    g.ry += g.vry * dt;
    g.rz += g.vrz * dt;

    // Airborne arterial blood droplets trailing fast-flying body parts
    const hSpd = Math.hypot(g.vx, g.vz);
    if (airborne && allowTrails && hSpd > 2.2 && g.bleedBudget > 0 && isVisibleInView(g.x, g.z, -1)) {
      g.airDropAcc += dt * 11;
      if (g.airDropAcc >= 1) {
        g.airDropAcc = 0;
        const sh = bloodHash01(g.x, g.y + g.z, g.seed + curTick);
        emit(layerAlpha, K_CHIP, g.x, g.y, g.z,
          g.vx * 0.28 + (sh - 0.5) * 1.1, Math.max(0.2, g.vy * 0.25), g.vz * 0.28 + (bloodHash01(g.z, g.x, g.seed) - 0.5) * 1.1,
          0.75, C.bloodWet, 0.85, 1, 0.022, 0.026, 16, 0, sh, 12, 1.1, 0);
      }
    }

    // Floor impact & multi-bounce + concrete floor skid/roll physics
    if (g.y <= fY) {
      g.y = fY;
      const impactVy = Math.abs(g.vy);
      if (impactVy > 0.75 && g.bounces < 4) {
        g.bounces++;
        if (allowTrails && impactVy > 1.35 && g.bleedBudget > 0 && isVisibleInView(g.x, g.z, -1)) {
          const bAng = hSpd > 0.15 ? Math.atan2(g.vz, g.vx) : (g.seed * 1.7);
          const sh = bloodHash01(g.x, g.z, g.seed + g.bounces * 23);
          const splatR = 0.28 + Math.min(0.42, impactVy * 0.048) * g.scale;
          addBloodDecal(4, g.x, 0.044, g.z, splatR, bAng, sh, 0.86, 0.2, true);
          if (g.bounces === 1) {
            emit(layerAlpha, K_CHIP, g.x, fY + 0.05, g.z, g.vx * 0.35 + (sh - 0.5) * 1.6, 1.4 + sh * 1.4, g.vz * 0.35 + (0.5 - sh) * 1.6,
              0.65, C.bloodWet, 0.85, 1, 0.024, 0.028, 16, 0, sh, -14, 1.1, 0);
          }
          g.bleedBudget = Math.max(0, g.bleedBudget - 1);
        }
        g.vy = impactVy * pool.bounceRest;
        g.vx *= 0.62;
        g.vz *= 0.62;
        g.vrx *= 0.52;
        g.vry *= 0.58;
        g.vrz *= 0.52;
      } else {
        // Sliding / rolling along concrete with Coulomb kinetic friction & blood smear trails
        g.vy = 0;
        if (hSpd > 0.16) {
          const decel = pool.friction * dt;
          const nextSpd = Math.max(0, hSpd - decel);
          const ratio = nextSpd / hSpd;
          const stepD = hSpd * dt;
          g.skidDist += stepD;
          if (allowTrails && g.skidDist >= 0.30 && g.bleedBudget > 0 && isVisibleInView(g.x, g.z, -1)) {
            g.skidDist = 0;
            const sAng = Math.atan2(g.vz, g.vx);
            const sh = bloodHash01(g.x, g.z, g.seed + Math.round(g.bleedBudget * 11));
            const smearAlpha = clamp(0.42 + g.bleedBudget * 0.075, 0.35, 0.82);
            addBloodDecal(6, g.x, 0.042, g.z, (0.26 + Math.min(0.28, hSpd * 0.05)) * g.scale, sAng, sh, smearAlpha, 0.32, true);
            g.bleedBudget = Math.max(0, g.bleedBudget - 1);
          }
          g.vx *= ratio;
          g.vz *= ratio;
          // Gently align toward resting plane using shortest-angle wrap while rolling out remaining spin
          const dGRx = Math.atan2(Math.sin(pool.restRx - g.rx), Math.cos(pool.restRx - g.rx));
          const dGRz = Math.atan2(Math.sin(pool.restRz - g.rz), Math.cos(pool.restRz - g.rz));
          g.rx += dGRx * Math.min(1, dt * 7);
          g.rz += dGRz * Math.min(1, dt * 7);
          g.vrx *= Math.exp(-8 * dt);
          g.vry *= Math.exp(-5 * dt);
          g.vrz *= Math.exp(-8 * dt);
        } else {
          // Came to full rest: settle flat on the floor and leave a small resting blood puddle
          g.vx = 0; g.vy = 0; g.vz = 0;
          g.vrx = 0; g.vry = 0; g.vrz = 0;
          g.rx = pool.restRx;
          g.rz = pool.restRz;
          g.settled = true;
          if (allowTrails && g.bleedBudget > 0 && isVisibleInView(g.x, g.z, -1)) {
            const sh = bloodHash01(g.x, g.z, g.seed + 131);
            addBloodDecal(5, g.x, 0.042, g.z, (0.24 + sh * 0.18) * g.scale, sh * 6.2832, sh, 0.78, 0.38, true);
            g.bleedBudget = 0;
          }
        }
      }
    }
  }

  function stepGibPool(pool, dt, allowTrails) {
    let activeCount = 0;
    const items = pool.items;
    for (let i = 0; i < pool.maxCount; i++) {
      const g = items[i];
      if (!g.active) continue;
      if (!g.settled && dt > 0) {
        // Sub-step fast parts so a 13 m/s limb never tunnels through a one-tile wall.
        const spd = Math.hypot(g.vx, g.vy, g.vz);
        const nSub = Math.min(8, Math.max(1, Math.ceil((spd * dt) / 0.25)));
        const sdt = dt / nSub;
        for (let sub = 0; sub < nSub && !g.settled; sub++) integrateGibStep(pool, g, sdt, allowTrails);
      }
      if (!isVisibleInView(g.x, g.z, -1)) continue;
      _magDummy.position.set(g.x, g.y, g.z);
      _magDummy.rotation.set(g.rx, g.ry, g.rz);
      _magDummy.scale.setScalar(g.scale);
      _magDummy.updateMatrix();
      pool.inst.setMatrixAt(activeCount++, _magDummy.matrix);
    }
    pool.inst.count = activeCount;
    pool.inst.visible = activeCount > 0;
    if (activeCount > 0) pool.inst.instanceMatrix.needsUpdate = true;
  }

  // Spawn 3D severed body parts & explosive bloodbath radiating away from a blast center
  function spawnDismemberment(vx, vz, team, bx, bz, dist, isBomb, dismemberMask, seed) {
    const t = team === 1 ? 1 : 0;
    const dx = vx - bx;
    const dz = vz - bz;
    const dLen = Math.hypot(dx, dz);
    const baseAng = dLen > 0.08 ? Math.atan2(dz, dx) : (bloodHash01(vx, vz, seed) * 6.2832);
    const power = isBomb
      ? clamp(1.45 - dist / 15.0, 0.55, 1.45)
      : clamp(1.38 - dist / 6.2, 0.45, 1.38);

    // 1. Massive radial gore mist & arterial droplet explosion
    const nMist = n(isBomb ? 6 : 4);
    for (let k = 0; k < nMist; k++) {
      const h = bloodHash01(vx, vz, seed + k * 31);
      const a = baseAng + (h - 0.5) * 2.2;
      const spd = (1.6 + h * 3.8) * power;
      emit(layerAlpha, K_PUFF, vx + Math.cos(a) * 0.25, 0.65 + h * 0.65, vz + Math.sin(a) * 0.25,
        Math.cos(a) * spd, 0.8 + h * 2.1, Math.sin(a) * spd,
        0.55 + h * 0.45, C.bloodMist, 0.62, 0.68, 0.24, 0.95 + h * 0.5, 0.8, 2.8, h, (h - 0.5) * 1.4, 0, 0);
    }
    const nDrops = n(isBomb ? 24 : 18);
    for (let k = 0; k < nDrops; k++) {
      const h0 = bloodHash01(vx, vz, seed + k * 17 + 7);
      const h1 = bloodHash01(vz, vx, seed + k * 23 + 11);
      const a = baseAng + (h0 - 0.5) * 2.6;
      const spd = (2.8 + h1 * 7.8) * power;
      emit(layerAlpha, K_CHIP, vx + Math.cos(a) * 0.18, 0.45 + h1 * 0.9, vz + Math.sin(a) * 0.18,
        Math.cos(a) * spd, 1.8 + h0 * 5.2 * power, Math.sin(a) * spd,
        1.4 + h1 * 1.2, (k & 1) ? C.bloodWet : C.bloodDark, 0.95, 1, 0.025 + h0 * 0.026, 0.03 + h1 * 0.03, 17, 0, h0, (h1 - 0.5) * 28, 1.25, 0);
    }

    // 2. Spatter thrown outwards over the floor
    const nFans = isBomb ? 7 : 5;
    for (let k = 0; k < nFans; k++) {
      const fk = bloodHash01(vx, vz, seed + k * 41 + 13);
      const fanAng = baseAng + ((k / (nFans - 1)) - 0.5) * 2.1 + (fk - 0.5) * 0.35;
      const fanDist = 0.65 + (0.45 + fk * 1.35) * power;
      const fx = vx + Math.cos(fanAng) * fanDist;
      const fz = vz + Math.sin(fanAng) * fanDist;
      if (!isSolidTile(fx, fz)) {
        addBloodDecal(4, fx, 0.044, fz, 0.52 + fk * 0.48, fanAng, fk, 0.86, 0.18);
      } else {
        // Blast victim next to a wall: spray arterial blood onto the concrete wall!
        const ws = snapWallDecalToFace(vx, vz, Math.cos(fanAng), Math.sin(fanAng), fanDist + 0.5, vx + Math.cos(fanAng) * 0.55, vz + Math.sin(fanAng) * 0.55);
        addBloodDecal(7, ws.wx, clamp(0.75 + fk * 0.55, 0.28, ws.maxY > 0 ? Math.min(1.32, ws.maxY - 0.12) : 1.32), ws.wz, 0.52 + fk * 0.28, fanAng, fk, 0.88, 0.15, false, ws.nx, 0, ws.nz, ws.maxY);
      }
    }

    // 3. Launch 3D physical severed body parts with realistic mass-scaled ballistic impulses
    const launchPart = (pool, startY, spreadRad, speedMin, speedMax, vyMin, vyMax, scale, bleed, partSalt) => {
      const r0 = bloodHash01(vx, vz, seed + partSalt * 37);
      const r1 = bloodHash01(vz, vx, seed + partSalt * 53);
      const r2 = bloodHash01(vx + vz, startY, seed + partSalt * 71);
      const ang = baseAng + (r0 - 0.5) * spreadRad;
      const spd = (speedMin + r1 * (speedMax - speedMin)) * power;
      const vy = (vyMin + r2 * (vyMax - vyMin)) * power;
      const px = vx + Math.cos(ang) * 0.22;
      const pz = vz + Math.sin(ang) * 0.22;
      spawnGib(pool, px, startY, pz, Math.cos(ang) * spd, vy, Math.sin(ang) * spd, scale, bleed, seed + partSalt * 97);
    };

    if (dismemberMask & 1) {
      // Severed helmeted head (medium mass, rolls & bounces)
      launchPart(gibPools.head[t], 1.48, 1.35, 3.8, 7.6, 3.4, 6.2, 1.1, 6, 1);
    }
    if (dismemberMask & 2) {
      // Severed left arm
      launchPart(gibPools.arm[t], 1.18, 1.9, 4.2, 8.6, 3.2, 6.6, 1.1, 7, 2);
    }
    if (dismemberMask & 4) {
      // Severed right arm
      launchPart(gibPools.arm[t], 1.18, 1.9, 4.2, 8.6, 3.2, 6.6, 1.1, 7, 3);
    }
    if (dismemberMask & 8) {
      // Severed left leg + boot (heavier, lower trajectory, longer ground skid)
      launchPart(gibPools.leg[t], 0.58, 1.5, 3.0, 6.4, 2.2, 4.8, 1.1, 8, 4);
    }
    if (dismemberMask & 16) {
      // Severed right leg + boot
      launchPart(gibPools.leg[t], 0.58, 1.5, 3.0, 6.4, 2.2, 4.8, 1.1, 8, 5);
    }
    if (dismemberMask & 32) {
      // Total ground-zero obliteration: 2 torn SAPI torso armor chunks hurled out
      launchPart(gibPools.torso[t], 0.98, 1.4, 2.8, 5.8, 2.6, 5.2, 1.1, 9, 6);
      launchPart(gibPools.torso[t], 0.88, 2.1, 2.4, 5.2, 2.2, 4.6, 0.92, 8, 7);
    }
    // Organic flesh / meat gore chunks scattering across the floor
    const nFlesh = (dismemberMask & 32) ? 7 : 4;
    for (let k = 0; k < nFlesh; k++) {
      const fScale = 0.75 + bloodHash01(vx, vz, seed + k * 19 + 200) * 0.65;
      launchPart(gibPools.flesh, 0.72 + (k % 3) * 0.25, 2.6, 3.4, 9.2, 2.8, 6.8, fScale, 5, 10 + k);
    }
  }

  // Realistic death blood spill + trailing smear behind a non-explosion fallen corpse
  function spawnDeathBloodSpill(vx, vz, fallAng, seed, bodyDrawn) {
    const ux = Math.cos(fallAng);
    const uz = Math.sin(fallAng);
    const h0 = bloodHash01(vx, vz, seed + 3);
    const h2 = bloodHash01(vx + vz, fallAng, seed + 19);
    // Brief mist & fine droplets shooting out behind the falling body
    emit(layerAlpha, K_PUFF, vx, 0.92, vz, ux * 1.7, 0.32, uz * 1.7, 0.22, C.bloodDropMist, 0.48, 0.28, 0.07, 0.24, 0.35, 3.0, h0, 0, 0, 0);
    const nDrops = n(7);
    for (let k = 0; k < nDrops; k++) {
      const hk = bloodHash01(vx, vz, seed + k * 29 + 5);
      const a = fallAng + (hk - 0.5) * 1.05;
      const spd = 1.6 + bloodHash01(vz, vx, seed + k * 31) * 2.8;
      emit(layerAlpha, K_CHIP, vx + ux * 0.12, 0.82 + hk * 0.35, vz + uz * 0.12,
        Math.cos(a) * spd, 0.8 + hk * 1.8, Math.sin(a) * spd,
        0.55 + hk * 0.30, C.bloodDropWet, 0.84, 0.90, 0.014, 0.024, 16, 0, hk, (hk - 0.5) * 16, 1.15, 0);
    }
    // The pool belongs to the corpse and starts once it lies there. Without a drawn body there is only this one.
    if (!bodyDrawn) {
      const h1 = bloodHash01(vz, vx, seed + 11);
      addBloodDecal(5, vx + ux * 0.42, 0.042, vz + uz * 0.42, 0.24 + h1 * 0.10, h1 * 6.2832, h1, 0.84, 0.30);
    }
    // Exit spatter where the drops come down
    const fanX = vx + ux * (0.78 + h2 * 0.34);
    const fanZ = vz + uz * (0.78 + h2 * 0.34);
    if (!isSolidTile(fanX, fanZ)) {
      addBloodDecal(4, fanX, 0.044, fanZ, 0.20 + h2 * 0.08, fallAng + (h0 - 0.5) * 0.28, h2, 0.76, 0.20);
    } else {
      const ws = snapWallDecalToFace(vx, vz, ux, uz, 1.8, vx + ux * 0.65, vz + uz * 0.65);
      addBloodDecal(7, ws.wx, clamp(0.75 + h2 * 0.45, 0.28, ws.maxY > 0 ? Math.min(1.32, ws.maxY - 0.12) : 1.32), ws.wz, 0.24 + h2 * 0.10, fallAng, h2, 0.76, 0.20, false, ws.nx, 0, ws.nz, ws.maxY);
    }
  }

  // Deterministic zero-Math.random() particle helpers for death choreography & clatter/helmet physics.
  function detDust(x, y, z, nx, nz, count, c, gain, alpha, s0, s1, life, delay, seed) {
    for (let k = 0; k < count; k++) {
      const h0 = bloodHash01(x, z, seed + k * 19 + 1);
      const h1 = bloodHash01(z, x, seed + k * 23 + 3);
      const h2 = bloodHash01(x + z, y, seed + k * 29 + 7);
      const h3 = bloodHash01(x - z, k, seed + k * 31 + 11);
      const sp = 0.4 + h1 * 1.2;
      emit(layerAlpha, K_PUFF,
        x + (h0 - 0.5) * 0.20, y + (h2 - 0.25) * 0.14, z + (h3 - 0.5) * 0.20,
        nx * sp + (h0 - 0.5) * 0.8, 0.25 + h2 * 0.55, nz * sp + (h3 - 0.5) * 0.8,
        life * (0.75 + h1 * 0.35), c, gain, alpha, s0, s1 * (0.8 + h2 * 0.4),
        0, 2.2, h0, (h3 - 0.5) * 1.6, 0, delay || 0);
    }
  }

  function detSparks(x, y, z, nx, nz, count, cA, cB, gain, speed, delay, seed) {
    for (let k = 0; k < count; k++) {
      const h0 = bloodHash01(x, z, seed + k * 17 + 5);
      const h1 = bloodHash01(z, x, seed + k * 23 + 9);
      const h2 = bloodHash01(x + z, y, seed + k * 31 + 13);
      const h3 = bloodHash01(x - z, k, seed + k * 37 + 17);
      // Slight 3-lobe angular clustering + jittered gaps breaks evenly spaced firework spokes.
      const ang = h0 * 6.2832 + Math.sin(h0 * 18.85 + seed * 0.37) * 0.34 + (h3 - 0.5) * 0.42;
      // Power-skewed speeds: dense slower embers trailing a few fast hot leaders.
      const spd = speed * (0.18 + Math.pow(h1, 1.9) * 0.96);
      const vy = 0.25 + Math.pow(h2, 1.35) * 4.4;
      const life = 0.11 + (1 - 0.35 * h1) * (0.10 + h3 * 0.24);
      const grav = 11 + h2 * 6;
      const drag = 2.1 + h3 * 2.8;
      emit(layerAdd, K_SPARK, x, y, z,
        nx * spd * 0.7 + Math.cos(ang) * spd * 0.75, vy, nz * spd * 0.7 + Math.sin(ang) * spd * 0.75,
        life, (k & 1) === 0 ? cA : cB, gain, 1, 0.020 + h2 * 0.016, 0.008 + h3 * 0.007, grav, drag, h0, 0, 0.026 + h1 * 0.018, delay || 0);
    }
  }

  function detRicochetSparks(x, y, z, nx, nz, count, cA, cB, gain, speed, delay, seed) {
    for (let k = 0; k < count; k++) {
      const h0 = bloodHash01(x, z, seed + k * 19 + 3);
      const h1 = bloodHash01(z, x, seed + k * 29 + 7);
      const h2 = bloodHash01(x + z, y, seed + k * 37 + 11);
      const spread = (h0 - 0.5) * 1.4;
      const cs = Math.cos(spread);
      const sn = Math.sin(spread);
      const spd = speed * (0.65 + h1 * 0.45);
      emit(layerAdd, K_SPARK, x, y, z,
        (nx * cs - nz * sn) * spd, 0.4 + h2 * 2.1, (nx * sn + nz * cs) * spd,
        0.09 + h1 * 0.07, (k & 1) === 0 ? cA : cB, gain, 1, 0.014, 0.006, 15, 2.6, h0, 0, 0.042, delay || 0);
    }
  }

  function detChips(x, y, z, nx, nz, count, c, gain, sizeLo, sizeHi, aspect, speed, life, delay, seed) {
    for (let k = 0; k < count; k++) {
      const h0 = bloodHash01(x, z, seed + k * 19 + 3);
      const h1 = bloodHash01(z, x, seed + k * 23 + 7);
      const h2 = bloodHash01(x + z, y, seed + k * 29 + 11);
      const h3 = bloodHash01(x - z, k, seed + k * 31 + 13);
      const ang = h0 * 6.2832;
      const spd = speed * (0.3 + h1 * 0.7);
      const sz0 = sizeLo + h2 * (sizeHi - sizeLo);
      const sz1 = sizeLo + h3 * (sizeHi - sizeLo);
      emit(layerAlpha, K_CHIP, x, y, z,
        nx * spd * 0.8 + Math.cos(ang) * spd * 0.6, 0.8 + h2 * 2.8, nz * spd * 0.8 + Math.sin(ang) * spd * 0.6,
        life * (0.7 + h1 * 0.3), c, gain * (0.75 + h3 * 0.35), 1, sz0, sz1,
        16, 0, h0, (h3 - 0.5) * 44, aspect, delay || 0);
    }
  }

  // Deterministic Kevlar / SAPI plate shatter burst (0 Math.random calls, 0 K_GLOW).
  function spawnArmorShatter(x, y, z, nx, nz, weapon, delay, seed) {
    const heavy = weapon === 2 ? 1.25 : weapon === 3 ? 0.8 : 1.0;
    const dly = delay || 0;
    const hStar = bloodHash01(x, z, seed + 41);
    emit(layerAdd, K_STAR, x, y, z, 0, 0, 0, 0.11, C.shield, HDR.spark, 1, 0.16, 0.56, 0, 0, hStar, 0, 6, dly);
    detChips(x, y, z, nx, nz, n(7), C.soot, 0.92, 0.028, 0.058, 1.6, 5.2 * heavy, 3.2, dly, seed + 53);
    detSparks(x, y, z, nx, nz, n(6), C.shield, C.fireCore, HDR.spark, 6.8 * heavy, dly, seed + 67);
    detDust(x, y, z, nx, nz, 1, C.concreteDust, 0.60, 0.52, 0.14, 0.58 * heavy, 0.65, dly, seed + 79);
    addDetDecal(2, x + nx * 0.22, 0.041, z + nz * 0.22, 0.42, C.concreteDust, 0.48, 0.65, seed + 97);
  }

  // Bounce VFX for clattering weapons (ZERO K_GLOW, ZERO Math.random, FOW-gated).
  function emitClatterBounceVfx(x, y, z, fiery, seed) {
    if (!isVisibleInView(x, z, -1)) return;
    const nSp = n(3);
    for (let k = 0; k < nSp; k++) {
      const h0 = bloodHash01(x, z, seed + k * 19 + 3);
      const h1 = bloodHash01(z, x, seed + k * 23 + 7);
      const h2 = bloodHash01(x + z, y, seed + k * 29 + 11);
      const ang = h0 * 6.2832;
      const spd = (fiery ? 2.6 : 1.8) + h1 * (fiery ? 2.8 : 2.0);
      const vy = (fiery ? 1.3 : 0.85) + h2 * 1.5;
      const col = fiery ? ((k & 1) ? C.fireEdge : C.fireCore) : ((k & 1) ? C.objective : C.silver);
      emit(layerAdd, K_SPARK, x, y, z,
        Math.cos(ang) * spd, vy, Math.sin(ang) * spd,
        0.14 + h1 * 0.09, col, HDR.spark * (fiery ? 0.88 : 0.72), 1,
        0.026, 0.01, 13, 3.2, h0, 0, 0.032, 0);
    }
    const hp = bloodHash01(x, z, seed + 89);
    const hp2 = bloodHash01(z, x, seed + 97);
    emit(layerAlpha, K_PUFF, x, y + 0.02, z,
      (hp - 0.5) * 0.5, 0.34 + hp * 0.24, (hp2 - 0.5) * 0.5,
      0.54, C.concreteDust, 0.42, 0.38, 0.14, 0.52, 0, 2.4, hp, (hp2 - 0.5) * 1.2, 0, 0);
  }

  // Bounce VFX for popped tactical helmets (ZERO K_GLOW, ZERO Math.random, FOW-gated).
  function emitHelmetBounceVfx(x, y, z, seed) {
    if (!isVisibleInView(x, z, -1)) return;
    detSparks(x, y, z, 0, 0, n(3), C.silver, C.objective, HDR.spark * 0.74, 3.0, 0, seed + 13);
    const hp = bloodHash01(x, z, seed + 53);
    const hp2 = bloodHash01(z, x, seed + 59);
    emit(layerAlpha, K_PUFF, x, y + 0.02, z,
      (hp - 0.5) * 0.45, 0.30 + hp * 0.22, (hp2 - 0.5) * 0.45,
      0.46, C.concreteDust, 0.40, 0.36, 0.12, 0.44, 0, 2.4, hp, (hp2 - 0.5) * 1.1, 0, 0);
  }

  // Weapon-class-differentiated death impact & blood choreography (ZERO K_GLOW, ZERO Math.random).
  // What leaves the body at the hit: mist, drops and a small spatter behind it. The pool on the floor belongs to the corpse
  // (ops_death.js) and starts once the body lies there.
  function spawnDeathImpactVfx(ag, cls, cInfo, impactDelay = 0) {
    const vx = ag.x;
    const vz = ag.y;
    const team = ag.team === 1 ? 1 : 0;
    const fallAng = cls.fallAng;
    const ux = Math.cos(fallAng);
    const uz = Math.sin(fallAng);
    const seed = cls.seed;
    const dly = (cls.killClass === 'he' || cls.killClass === 'melee') ? 0 : Math.max(0, impactDelay);
    const haveInfo = Boolean(cInfo && cInfo.active);
    const headY = (haveInfo && Number.isFinite(cInfo.headY))
      ? cInfo.headY
      : (ag.prone ? 0.34 : ag.crouched ? 1.08 : 1.56);
    const h0 = bloodHash01(vx, vz, seed + 3);
    const h1 = bloodHash01(vz, vx, seed + 11);
    const h2 = bloodHash01(vx + vz, fallAng, seed + 19);

    if (cls.killClass === 'he') {
      detDust(vx, 0.3, vz, 0, 0, 2, C.concreteDust, 0.42, 0.4, 0.25, 0.9, 0.9, 0.05, seed + 461);
      spawnDismemberment(vx, vz, team, cls.bx, cls.bz, cls.bDist, false, cls.dMask, seed);
      return;
    }

    if (cls.killClass === 'shotgun_close') {
      const pwr = cls.sgPower;
      const nMist = n(3);
      for (let k = 0; k < nMist; k++) {
        const frac = nMist > 1 ? ((k / (nMist - 1)) - 0.5) : 0;
        const a = fallAng + frac * 0.82;
        const hm = bloodHash01(vx, vz, seed + k * 37 + 17);
        const spd = (1.9 + hm * 1.3) * pwr;
        emit(layerAlpha, K_PUFF, vx + Math.cos(a) * 0.14, 0.88 + hm * 0.22, vz + Math.sin(a) * 0.14,
          Math.cos(a) * spd, 0.30 + hm * 0.28, Math.sin(a) * spd,
          0.20 + hm * 0.04, C.bloodDropMist, 0.48, 0.30, 0.08, 0.28 * pwr, 0.35, 3.0, hm, (hm - 0.5) * 1.0, 0, dly);
      }
      const nDrops = n(11);
      for (let k = 0; k < nDrops; k++) {
        const hk = bloodHash01(vx, vz, seed + k * 29 + 7);
        const hk2 = bloodHash01(vz, vx, seed + k * 31 + 13);
        const a = fallAng + (hk - 0.5) * 1.24;
        const spd = (2.1 + hk2 * 3.8) * pwr;
        emit(layerAlpha, K_CHIP, vx + ux * 0.14, 0.76 + hk * 0.42, vz + uz * 0.14,
          Math.cos(a) * spd, 0.75 + hk2 * 1.8 * pwr, Math.sin(a) * spd,
          0.48 + hk * 0.30, (k & 1) ? C.bloodDropWet : C.bloodDropDark, 0.78, 0.90,
          0.013 + hk * 0.005, 0.018 + hk2 * 0.007, 17.5, 0, hk, (hk2 - 0.5) * 14, 2.0, dly);
      }
      for (let s = -1; s <= 1; s += 2) {
        const hs = bloodHash01(vx, vz, seed + (s > 0 ? 73 : 67));
        const fanAng = fallAng + s * 0.24 + (hs - 0.5) * 0.12;
        const dist = (0.86 + hs * 0.38) * pwr;
        const fx = vx + Math.cos(fanAng) * dist;
        const fz = vz + Math.sin(fanAng) * dist;
        if (!isSolidTile(fx, fz)) {
          addBloodDecal(4, fx, 0.044, fz, 0.22 + hs * 0.10, fanAng, hs, 0.80, 0.20);
        } else {
          const ws = snapWallDecalToFace(vx, vz, Math.cos(fanAng), Math.sin(fanAng), dist + 0.5, vx + Math.cos(fanAng) * 0.65, vz + Math.sin(fanAng) * 0.65);
          addBloodDecal(7, ws.wx, clamp(0.78 + hs * 0.42, 0.28, ws.maxY > 0 ? Math.min(1.32, ws.maxY - 0.12) : 1.32), ws.wz, 0.28 + hs * 0.10, fanAng, hs, 0.80, 0.20, false, ws.nx, 0, ws.nz, ws.maxY);
        }
      }
      if (cls.popHelmet) {
        emit(layerAdd, K_STAR, vx, headY, vz, 0, 0, 0, 0.09, C.silver, HDR.spark, 1, 0.12, 0.42, 0, 0, h0, 0, 4, dly);
        detSparks(vx, headY, vz, ux, uz, n(4), C.silver, C.objective, HDR.spark * 0.9, 5.6, dly, seed + 409);
      }
      return;
    }

    if (cls.killClass === 'dmr_headshot') {
      const nMist = n(2);
      for (let k = 0; k < nMist; k++) {
        const hm = bloodHash01(vx, vz, seed + k * 41 + 21);
        const a = fallAng + (hm - 0.5) * 0.24;
        const spd = 2.6 + hm * 1.2;
        emit(layerAlpha, K_PUFF, vx + ux * (0.10 + k * 0.12), headY, vz + uz * (0.10 + k * 0.12),
          Math.cos(a) * spd, 0.14 + hm * 0.18, Math.sin(a) * spd,
          0.18, C.bloodDropMist, 0.46, 0.28, 0.06, 0.22, 0.25, 3.2, hm, (hm - 0.5) * 0.8, 0, dly);
      }
      const nDrops = n(7);
      for (let k = 0; k < nDrops; k++) {
        const hk = bloodHash01(vx, vz, seed + k * 29 + 23);
        const hk2 = bloodHash01(vz, vx, seed + k * 37 + 27);
        const a = fallAng + (hk - 0.5) * 0.48;
        const spd = 3.2 + hk2 * 2.8;
        emit(layerAlpha, K_CHIP, vx + ux * 0.10, headY, vz + uz * 0.10,
          Math.cos(a) * spd, 0.45 + hk2 * 1.2, Math.sin(a) * spd,
          0.48 + hk * 0.30, C.bloodDropWet, 0.78, 0.88, 0.013, 0.022, 17.5, 0, hk, (hk2 - 0.5) * 14, 2.2, dly);
      }
      const nMicro = n(4);
      for (let k = 0; k < nMicro; k++) {
        const hs = bloodHash01(vx, vz, seed + k * 43 + 31);
        const hs2 = bloodHash01(vz, vx, seed + k * 47 + 33);
        const a = fallAng + (hs - 0.5) * 0.44;
        const spd = 4.6 + hs2 * 3.0;
        emit(layerAdd, K_SPARK, vx, headY, vz,
          Math.cos(a) * spd, 0.3 + hs2 * 1.4, Math.sin(a) * spd,
          0.16 + hs * 0.08, (k & 1) === 0 ? C.crimson : C.silver, HDR.spark * 0.85, 1,
          0.024, 0.01, 11, 3.5, hs, 0, 0.034, dly);
      }
      const farD = 1.35 + h2 * 0.50;
      const fx = vx + ux * farD;
      const fz = vz + uz * farD;
      if (!isSolidTile(fx, fz)) {
        addBloodDecal(4, fx, 0.044, fz, 0.20 + h2 * 0.08, fallAng + (h0 - 0.5) * 0.18, h2, 0.78, 0.18);
      } else {
        const ws = snapWallDecalToFace(vx, vz, ux, uz, farD + 0.5, vx + ux * 0.72, vz + uz * 0.72);
        addBloodDecal(7, ws.wx, clamp(1.25, 0.28, ws.maxY > 0 ? Math.min(1.32, ws.maxY - 0.12) : 1.32), ws.wz, 0.26 + h2 * 0.10, fallAng, h2, 0.78, 0.18, false, ws.nx, 0, ws.nz, ws.maxY);
      }
      if (cls.popHelmet) {
        emit(layerAdd, K_STAR, vx, headY, vz, 0, 0, 0, 0.09, C.silver, HDR.spark, 1, 0.12, 0.44, 0, 0, h1, 0, 4, dly);
        detSparks(vx, headY, vz, ux, uz, n(5), C.silver, C.objective, HDR.spark, 6.2, dly, seed + 429);
      }
      return;
    }

    if (cls.killClass === 'melee') {
      const nMist = n(2);
      for (let k = 0; k < nMist; k++) {
        const hm = bloodHash01(vx, vz, seed + k * 37 + 41);
        const a = fallAng + (hm - 0.5) * 0.68;
        const spd = 1.0 + hm * 0.8;
        emit(layerAlpha, K_PUFF, vx + Math.cos(a) * 0.10, 0.88, vz + Math.sin(a) * 0.10,
          Math.cos(a) * spd, 0.20 + hm * 0.18, Math.sin(a) * spd,
          0.18, C.bloodDropDark, 0.52, 0.26, 0.06, 0.20, 0.35, 3.0, hm, (hm - 0.5) * 0.9, 0, 0);
      }
      const nDrops = n(cls.isBackstab ? 10 : 8);
      for (let k = 0; k < nDrops; k++) {
        const hk = bloodHash01(vx, vz, seed + k * 29 + 43);
        const hk2 = bloodHash01(vz, vx, seed + k * 31 + 47);
        const a = fallAng + (hk - 0.5) * 1.15;
        const spd = 1.4 + hk2 * 1.8;
        emit(layerAlpha, K_CHIP, vx + ux * 0.08, 0.78 + hk * 0.28, vz + uz * 0.08,
          Math.cos(a) * spd, 0.50 + hk2 * 1.1, Math.sin(a) * spd,
          0.55 + hk * 0.30, (k & 1) ? C.bloodDropDark : C.bloodDropWet, 0.76, 0.85, 0.008, 0.015, 16, 0, hk, (hk2 - 0.5) * 16, 1.15, 0);
      }
      const slashAng = fallAng + (cls.isBackstab ? 0.32 : 0.45);
      addBloodDecal(4, vx + Math.cos(slashAng) * 0.54, 0.044, vz + Math.sin(slashAng) * 0.54, 0.15 + h2 * 0.07, slashAng, h2, 0.60, 0.34);
      return;
    }

    // Default 'rifle' death choreography
    spawnDeathBloodSpill(vx, vz, fallAng, seed, haveInfo);
  }

  // ---------- Heal tethers ----------
  const tetherGeom = tg(new THREE.CylinderGeometry(0.055, 0.055, 1.0, 8, 1, true));
  tetherGeom.rotateZ(-Math.PI / 2);
  const healRingGeom = tg(new THREE.RingGeometry(0.76, 0.86, 32));
  const healColor = new THREE.Color(PALETTE.heal).multiplyScalar(HDR.teamGlow);
  const healPool = [];
  for (let i = 0; i < MAX_HEAL_TETHERS; i++) {
    const uColor = { value: healColor.clone() };
    const mat = tm(new THREE.ShaderMaterial({
      uniforms: { uTime, uColor },
      vertexShader: HEAL_TETHER_VERT,
      fragmentShader: HEAL_TETHER_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: true,
    }));
    const beam = new THREE.Mesh(tetherGeom, mat);
    beam.visible = false;
    beam.renderOrder = 11;
    const ringMat = tm(new THREE.MeshBasicMaterial({ color: healColor.clone(), transparent: true, opacity: 1, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }));
    const hring = new THREE.Mesh(healRingGeom, ringMat);
    hring.rotation.x = -Math.PI / 2;
    hring.position.y = 0.06;
    hring.visible = false;
    scene.add(beam, hring);
    healPool.push({ beam, mat, uColor, ring: hring, ringMat, acc: 0 });
  }

  // ---------- Weapon drops, zero-duplicate clatter weapons & popped helmets (V3D-4) ----------
  function stampFallbackPbr(geom, hex, roughness, metalness) {
    const nVerts = geom.attributes.position.count;
    const col = new Float32Array(nVerts * 3);
    const pbr = new Float32Array(nVerts * 3);
    _bakeCol.setHex(hex);
    const r = Math.min(_bakeCol.r, 0.72);
    const g = Math.min(_bakeCol.g, 0.72);
    const b = Math.min(_bakeCol.b, 0.72);
    for (let i = 0; i < nVerts; i++) {
      const o = i * 3;
      col[o] = r; col[o + 1] = g; col[o + 2] = b;
      pbr[o] = 0; pbr[o + 1] = roughness; pbr[o + 2] = metalness;
    }
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geom.setAttribute('pbr', new THREE.BufferAttribute(pbr, 3));
    return geom;
  }
  function buildFallbackHelmetGeometry(team) {
    const g = vfxLatheY([[0.190, 0.0], [0.186, 0.04], [0.172, 0.10], [0.142, 0.15], [0.088, 0.188], [0.0, 0.198]], 16);
    g.scale(0.76, 0.80, 0.63); // same size as buildPoppedHelmetGeometry
    return stampFallbackPbr(g, team === 1 ? 0x2c7fa8 : 0x993244, 0.40, 0.22);
  }

  const DROP_CLASS_HEX = [0xf59e0b, 0x38bdf8, 0x34d399];
  const dropTagTex = [tt(createWeaponTagTexture('SG')), tt(createWeaponTagTexture('AR')), tt(createWeaponTagTexture('DMR'))];
  const dropCradleGeom = tg(buildDropCradleGeometry());
  const dropCradleMat = tm(new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.62, depthWrite: false, side: THREE.DoubleSide }));
  const dropCradleInst = new THREE.InstancedMesh(dropCradleGeom, dropCradleMat, MAX_DROPS);
  dropCradleInst.count = 0;
  dropCradleInst.visible = false;
  dropCradleInst.frustumCulled = false;
  dropCradleInst.castShadow = false;
  dropCradleInst.receiveShadow = !low;
  _col.setHex(0xffffff);
  for (let i = 0; i < MAX_DROPS; i++) dropCradleInst.setColorAt(i, _col);
  dropCradleInst.instanceColor.needsUpdate = true;
  scene.add(dropCradleInst);
  const useDetailedDrops = Array.isArray(deps.dropWeaponGeoms) && deps.dropWeaponGeoms.length === 3 && Boolean(deps.dropWeaponMat);
  const useTeamDrops = useDetailedDrops && Array.isArray(deps.dropWeaponGeomsByTeam) && deps.dropWeaponGeomsByTeam.length === 2;
  const dropTeamByKey = new Map();
  function dropKeyOf(id, qx, qy, w) {
    return `${id}:${qx}:${qy}:${w}`;
  }
  const dropGeoms = useDetailedDrops
    ? deps.dropWeaponGeoms
    : [
      tg(stampFallbackPbr(new THREE.BoxGeometry(0.62, 0.13, 0.13), 0x4b5563, 0.42, 0.55)),
      tg(stampFallbackPbr(new THREE.BoxGeometry(0.84, 0.11, 0.1), 0x475569, 0.40, 0.58)),
      tg(stampFallbackPbr(new THREE.BoxGeometry(1.12, 0.09, 0.08), 0x3f4752, 0.38, 0.62)),
    ];
  const dropGunMat = deps.dropWeaponMat
    ? deps.dropWeaponMat
    : tm(new THREE.MeshStandardMaterial({ color: 0xaab2bd, roughness: 0.38, metalness: 0.6 }));
  const dropCenterX = useDetailedDrops ? [-0.16, -0.145, -0.25] : [0, 0, 0];
  const dropScale = useDetailedDrops ? 0.95 : 1.0;
  const dropPool = [];
  const dropTagObsPool = [];
  const dropTagOcc = [];
  const dropTagMeta = [];
  const dropTagSortIdx = [];
  const dropTagResTmp = { x: 0, y: 0, nudged: false };
  const dropTagBoundsTmp = { minX: -Infinity, maxX: Infinity, minY: -Infinity, maxY: Infinity };
  const opBodyObsPool = [];
  const opHudObsPool = [];
  const siteObsPool = [{ x: 0, y: 0, halfW: 0, halfH: 0 }, { x: 0, y: 0, halfW: 0, halfH: 0 }];
  const sharedObstacles = [];
  const cmpDropTagIdx = (ia, ib) => {
    const a = dropTagMeta[ia];
    const b = dropTagMeta[ib];
    if (Math.abs(a.ay - b.ay) > 1e-6) return a.ay - b.ay;
    if (Math.abs(a.ax - b.ax) > 1e-6) return a.ax - b.ax;
    if (a.id !== b.id) return a.id - b.id;
    if (a.qx !== b.qx) return a.qx - b.qx;
    if (a.qy !== b.qy) return a.qy - b.qy;
    return a.w - b.w;
  };
  for (let i = 0; i < MAX_DROPS; i++) {
    const root = new THREE.Group();
    root.visible = false;
    const wHolder = new THREE.Group();
    if (useDetailedDrops) wHolder.rotation.z = 0.20;
    const meshes = dropGeoms.map((g, w) => {
      const m = new THREE.Mesh(g, dropGunMat);
      m.position.x = dropCenterX[w];
      m.scale.setScalar(dropScale);
      return m;
    });
    wHolder.add(meshes[0], meshes[1], meshes[2]);
    root.add(wHolder);
    const tagMat = tm(new THREE.SpriteMaterial({ map: dropTagTex[1], transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    const tag = new THREE.Sprite(tagMat);
    tag.position.set(0, DROP_TAG_WORLD_Y, 0);
    tag.scale.set(1.25, 0.625, 1);
    tag.renderOrder = 18;
    setOverlay(tag);
    root.add(tag);
    scene.add(root);
    dropPool.push({ root, wHolder, meshes, tag, tagMat });
    dropTagObsPool.push({ x: 0, y: 0, halfW: 0, halfH: 0 });
    dropTagOcc.push({ active: false, dropId: -1, qx: 0, qy: 0, w: 0, alpha: 1, isNew: true, seen: false });
    dropTagMeta.push({ id: -1, qx: 0, qy: 0, w: 0, ax: 0, ay: 0 });
    dropTagSortIdx.push(i);
  }
  function getDropTagOccSlot(id, qx, qy, w) {
    for (let i = 0; i < MAX_DROPS; i++) {
      const s = dropTagOcc[i];
      if (s.active && !s.seen && s.dropId === id && s.qx === qx && s.qy === qy && s.w === w) {
        s.seen = true;
        return s;
      }
    }
    let free = null;
    for (let i = 0; i < MAX_DROPS; i++) {
      if (!dropTagOcc[i].active) { free = dropTagOcc[i]; break; }
    }
    if (!free) {
      for (let i = 0; i < MAX_DROPS; i++) {
        if (!dropTagOcc[i].seen) { free = dropTagOcc[i]; break; }
      }
    }
    if (!free) free = dropTagOcc[0];
    free.active = true;
    free.dropId = id;
    free.qx = qx;
    free.qy = qy;
    free.w = w;
    free.alpha = 1;
    free.isNew = true;
    free.seen = true;
    return free;
  }

  // Pickable primary drop clatter-in arrival table (fixed MAX_DROPS slots, 0 allocs).
  const dropArrivals = [];
  for (let i = 0; i < MAX_DROPS; i++) {
    dropArrivals.push({
      active: false, dropId: -1, qx: 0, qy: 0, weapon: 1,
      age: 0, landT: 0.42, settleT: 0.64, bounced: false,
      startX: 0, startY: 1.05, startZ: 0, endX: 0, endZ: 0,
      fallAng: 0, spinSign: 1, restSign: 1, fiery: false, seed: 0,
    });
  }
  let dropArrivalCursor = 0;
  const prevDropId = new Int32Array(MAX_DROPS);
  const prevDropQx = new Int32Array(MAX_DROPS);
  const prevDropQy = new Int32Array(MAX_DROPS);
  const prevDropW = new Int8Array(MAX_DROPS);
  let prevDropCount = 0;
  const curDropId = new Int32Array(MAX_DROPS);
  const curDropQx = new Int32Array(MAX_DROPS);
  const curDropQy = new Int32Array(MAX_DROPS);
  const curDropW = new Int8Array(MAX_DROPS);
  let curDropCount = 0;
  const claimedDrops = new Uint8Array(MAX_DROPS);
  function normDropId(dr) {
    return Number.isFinite(dr.id) ? (dr.id | 0) : -1;
  }
  function normDropQx(dr) {
    return Math.round((Number(dr.x) || 0) * 10);
  }
  function normDropQy(dr) {
    return Math.round((Number(dr.y) || 0) * 10);
  }
  function normDropW(dr) {
    return (dr.weapon === 0 || dr.weapon === 2) ? dr.weapon : (Number.isInteger(dr.weapon) ? dr.weapon : 1);
  }
  function hasPrevDrop(id, qx, qy, w) {
    for (let i = 0; i < prevDropCount; i++) {
      if (prevDropId[i] === id && prevDropQx[i] === qx && prevDropQy[i] === qy && prevDropW[i] === w) return true;
    }
    return false;
  }
  function hasCurDrop(id, qx, qy, w) {
    for (let i = 0; i < curDropCount; i++) {
      if (curDropId[i] === id && curDropQx[i] === qx && curDropQy[i] === qy && curDropW[i] === w) return true;
    }
    return false;
  }
  function findDropArrival(id, qx, qy, w) {
    for (let i = 0; i < MAX_DROPS; i++) {
      const a = dropArrivals[i];
      if (a.active && a.dropId === id && a.qx === qx && a.qy === qy && a.weapon === w) return a;
    }
    return null;
  }
  function registerDropArrival(dr, ag, cls, cInfo) {
    const id = normDropId(dr);
    const qx = normDropQx(dr);
    const qy = normDropQy(dr);
    const w = normDropW(dr);
    if (ag && (ag.team === 0 || ag.team === 1)) {
      dropTeamByKey.set(dropKeyOf(id, qx, qy, w), ag.team);
    }
    let slot = findDropArrival(id, qx, qy, w);
    if (!slot) {
      for (let i = 0; i < MAX_DROPS; i++) {
        if (!dropArrivals[i].active) { slot = dropArrivals[i]; break; }
      }
      if (!slot) {
        slot = dropArrivals[dropArrivalCursor];
        dropArrivalCursor = (dropArrivalCursor + 1) % MAX_DROPS;
      }
    }
    const haveInfo = Boolean(cInfo && cInfo.active);
    const aim = (ag && Number.isFinite(ag.aim)) ? ag.aim : 0;
    const sx = (haveInfo && Number.isFinite(cInfo.handX)) ? cInfo.handX : (ag.x + Math.cos(aim) * 0.22);
    const sy = (haveInfo && Number.isFinite(cInfo.handY)) ? cInfo.handY : (ag.prone ? 0.24 : ag.crouched ? 0.68 : 1.05);
    const sz = (haveInfo && Number.isFinite(cInfo.handZ)) ? cInfo.handZ : (ag.y + Math.sin(aim) * 0.22);
    slot.active = true;
    slot.dropId = id;
    slot.qx = qx;
    slot.qy = qy;
    slot.weapon = w;
    slot.age = 0;
    slot.bounced = false;
    slot.startX = sx;
    slot.startY = Math.max(0.16, sy);
    slot.landT = Math.max(0.28, Math.sqrt((2 * slot.startY) / 9.81) / 0.62); // touches the floor when a dropped thing would
    slot.settleT = slot.landT + 0.22;
    slot.startZ = sz;
    slot.endX = dr.x;
    slot.endZ = dr.y;
    slot.fallAng = cls.fallAng;
    slot.spinSign = (haveInfo && Number.isFinite(cInfo.spinSign) && cInfo.spinSign !== 0)
      ? Math.sign(cInfo.spinSign)
      : ((cls.seed & 2) ? 1 : -1);
    slot.restSign = (cls.seed & 1) ? 1 : -1;
    slot.fiery = cls.killClass === 'he';
    slot.seed = cls.seed;
  }

  // Non-drop clatter weapon pool: pooled REGULAR THREE.Mesh (NOT InstancedMesh -> 0 countActiveGibs interference, 0 DC idle).
  const CLATTER_CENTER_X = [-0.19, -0.17, -0.29, -0.052, -0.12]; // spin about the gun's middle
  const CLATTER_SCALE = [1.12, 1.12, 1.12, 1.22, 1.25];
  // Height of a gun lying on its side: its real half-width on the side it lands on, plus a hair of
  // clearance. `side` is the sign of its quarter turn about the barrel (+1 puts +Z down).
  function lyingFloorY(geom, side, scale) {
    if (!geom.boundingBox) geom.computeBoundingBox();
    const b = geom.boundingBox;
    return (side > 0 ? b.max.z : -b.min.z) * scale + 0.004;
  }
  const CLATTER_WALL_PAD = [0.36, 0.36, 0.44, 0.18, 0.18];
  const useDetailedClatter = Array.isArray(deps.clatterWeaponGeoms) && deps.clatterWeaponGeoms.length === 5;
  const useTeamClatter = useDetailedClatter && Array.isArray(deps.clatterWeaponGeomsByTeam) && deps.clatterWeaponGeomsByTeam.length === 2;
  const useFarDropGeoms = useTeamDrops && Array.isArray(deps.farDropWeaponGeomsByTeam) && deps.farDropWeaponGeomsByTeam.length === 2;
  const useFarClatterGeoms = useTeamClatter && Array.isArray(deps.farClatterWeaponGeomsByTeam) && deps.farClatterWeaponGeomsByTeam.length === 2;
  const isOverviewLod = () => typeof deps.isOverviewZoom === 'function' && Boolean(deps.isOverviewZoom());
  const clatterGeoms = useDetailedClatter
    ? deps.clatterWeaponGeoms
    : [
      dropGeoms[0],
      dropGeoms[1],
      dropGeoms[2],
      tg(stampFallbackPbr(new THREE.BoxGeometry(0.28, 0.14, 0.055), 0x4b5563, 0.42, 0.55)),
      tg(stampFallbackPbr(new THREE.BoxGeometry(0.26, 0.032, 0.048), 0x94a3b8, 0.26, 0.82)),
    ];
  const MAX_CLATTER_WEAPONS = low ? 6 : 8;
  const clatterWeaponPool = [];
  for (let i = 0; i < MAX_CLATTER_WEAPONS; i++) {
    const root = new THREE.Group();
    root.name = `clatterWeapon_${i}`;
    root.rotation.order = 'YXZ';
    root.visible = false;
    const mesh = new THREE.Mesh(clatterGeoms[1], dropGunMat);
    mesh.name = `clatterWeaponMesh_${i}`;
    mesh.castShadow = !low;
    mesh.receiveShadow = !low;
    root.add(mesh);
    scene.add(root);
    clatterWeaponPool.push({
      root, mesh,
      active: false, settled: false, weapon: 1, bounces: 0,
      x: 0, y: 0, z: 0,
      vx: 0, vy: 0, vz: 0,
      rx: 0, ry: 0, rz: 0,
      vrx: 0, vry: 0, vrz: 0,
      restRx: Math.PI * 0.5, floorY: 0.085, wallPad: 0.36,
      fiery: false, emberAcc: 0, seed: 0,
    });
  }
  let clatterWeaponCursor = 0;

  // Popped 3D tactical helmet pool: pooled REGULAR THREE.Mesh (NOT InstancedMesh -> 0 countActiveGibs interference, 0 DC idle).
  const useDetailedHelmets = Array.isArray(deps.helmetPropGeoms) && deps.helmetPropGeoms.length === 2;
  const helmetGeoms = (useDetailedHelmets && deps.helmetPropGeoms.byRole) // [team][role]
    || (useDetailedHelmets ? deps.helmetPropGeoms : [tg(buildFallbackHelmetGeometry(0)), tg(buildFallbackHelmetGeometry(1))]).map((g) => [g, g, g]);
  // Height of an overturned helmet's origin when its lowest point touches the floor.
  const OVERTURNED_RX = 2.58;
  const overturnedHeights = new Map(); // measured on first use: the shapes may still be empty here
  const overturnedY = (team, role) => {
    const g = helmetGeoms[team][role];
    if (overturnedHeights.has(g)) return overturnedHeights.get(g);
    const p = g.attributes.position;
    let drop = 0;
    for (let i = 0; i < p.count; i++) drop = Math.max(drop, p.getZ(i) * Math.sin(OVERTURNED_RX) - p.getY(i) * Math.cos(OVERTURNED_RX));
    overturnedHeights.set(g, drop + 0.001);
    return drop + 0.001;
  };
  const MAX_POPPED_HELMETS = low ? 4 : 6;
  const poppedHelmetPool = [];
  for (let i = 0; i < MAX_POPPED_HELMETS; i++) {
    const root = new THREE.Group();
    root.name = `poppedHelmet_${i}`;
    // Rotate pitch before yaw so overturned helmets keep uniform floor clearance at every yaw angle.
    root.rotation.order = 'YXZ';
    root.visible = false;
    const mesh = new THREE.Mesh(helmetGeoms[0][1], dropGunMat);
    mesh.name = `poppedHelmetMesh_${i}`;
    mesh.castShadow = !low;
    mesh.receiveShadow = !low;
    root.add(mesh);
    scene.add(root);
    poppedHelmetPool.push({
      root, mesh,
      active: false, settled: false, bounces: 0,
      x: 0, y: 0, z: 0,
      vx: 0, vy: 0, vz: 0,
      rx: 0, ry: 0, rz: 0,
      vrx: 0, vry: 0, vrz: 0,
      restRx: 0, floorY: 0.045, wallPad: 0.20,
      seed: 0,
    });
  }
  let poppedHelmetCursor = 0;

  const _clampXZ = [0, 0];
  function clampSpawnOutOfSolid(x, z, fallbackX, fallbackZ, pad) {
    const blocked = (px, pz) => (
      isSolidTile(px, pz) ||
      isSolidTile(px + pad, pz) || isSolidTile(px - pad, pz) ||
      isSolidTile(px, pz + pad) || isSolidTile(px, pz - pad)
    );
    if (!blocked(x, z)) {
      _clampXZ[0] = x;
      _clampXZ[1] = z;
      return _clampXZ;
    }
    for (let s = 1; s <= 4; s++) {
      const f = 1 - s * 0.25;
      const tx = fallbackX + (x - fallbackX) * f;
      const tz = fallbackZ + (z - fallbackZ) * f;
      if (!blocked(tx, tz)) {
        _clampXZ[0] = tx;
        _clampXZ[1] = tz;
        return _clampXZ;
      }
    }
    _clampXZ[0] = fallbackX;
    _clampXZ[1] = fallbackZ;
    return _clampXZ;
  }

  function spawnClatterWeapon(ag, cls, cInfo) {
    const w = cls.heldWeapon;
    if (w < 0 || w > 4) return;
    const slot = clatterWeaponPool[clatterWeaponCursor];
    clatterWeaponCursor = (clatterWeaponCursor + 1) % MAX_CLATTER_WEAPONS;
    const haveInfo = Boolean(cInfo && cInfo.active);
    const seed = cls.seed;
    const h0 = bloodHash01(ag.x, ag.y, seed + 601);
    const h1 = bloodHash01(ag.y, ag.x, seed + 607);
    const h2 = bloodHash01(ag.x + ag.y, w, seed + 613);
    const aim = Number.isFinite(ag.aim) ? ag.aim : 0;
    const rawX = (haveInfo && Number.isFinite(cInfo.handX)) ? cInfo.handX : (ag.x + Math.cos(aim) * 0.24);
    const rawY = (haveInfo && Number.isFinite(cInfo.handY)) ? cInfo.handY : (ag.prone ? 0.24 : ag.crouched ? 0.68 : 1.05);
    const rawZ = (haveInfo && Number.isFinite(cInfo.handZ)) ? cInfo.handZ : (ag.y + Math.sin(aim) * 0.24);
    const pad = CLATTER_WALL_PAD[w];
    const safe = clampSpawnOutOfSolid(rawX, rawZ, ag.x, ag.y, pad);

    let vx; let vy; let vz;
    if (haveInfo && Number.isFinite(cInfo.velX) && Number.isFinite(cInfo.velY) && Number.isFinite(cInfo.velZ)) {
      vx = cInfo.velX;
      vy = cInfo.velY;
      vz = cInfo.velZ;
      if (Math.hypot(vx, vz) < 0.25 && vy < 0.25) {
        const a = cls.fallAng + (h0 - 0.5) * 0.9;
        vx += Math.cos(a) * (1.2 + h1 * 1.0);
        vy += 1.0 + h2 * 0.8;
        vz += Math.sin(a) * (1.2 + h1 * 1.0);
      }
    } else {
      const ang = cls.fallAng + (h0 - 0.5) * (cls.killClass === 'he' ? 1.5 : 1.1);
      let spd;
      if (cls.killClass === 'he') {
        spd = 4.6 + h1 * 4.2;
        vy = 3.2 + h2 * 2.8;
      } else if (cls.killClass === 'shotgun_close') {
        spd = (2.8 + h1 * 2.2) * cls.sgPower;
        vy = 1.8 + h2 * 1.5;
      } else if (cls.killClass === 'dmr_headshot') {
        spd = 1.7 + h1 * 1.6;
        vy = 1.4 + h2 * 1.1;
      } else if (cls.killClass === 'melee') {
        spd = 1.1 + h1 * 1.2;
        vy = 0.9 + h2 * 0.9;
      } else {
        spd = 1.5 + h1 * 1.7;
        vy = 1.2 + h2 * 1.1;
      }
      vx = Math.cos(ang) * spd;
      vz = Math.sin(ang) * spd;
    }

    const spinSign = (haveInfo && Number.isFinite(cInfo.spinSign) && cInfo.spinSign !== 0)
      ? Math.sign(cInfo.spinSign)
      : ((seed & 2) ? 1 : -1);
    const detailedW = useDetailedClatter || (useDetailedDrops && w < 3);
    const tIdx = (ag && ag.team === 1) ? 1 : 0;
    const clatterBank = (useFarClatterGeoms && isOverviewLod()) ? deps.farClatterWeaponGeomsByTeam : deps.clatterWeaponGeomsByTeam;
    slot.mesh.geometry = useTeamClatter ? clatterBank[tIdx][w] : clatterGeoms[w];
    slot.team = tIdx;
    slot.mesh.position.set(detailedW ? CLATTER_CENTER_X[w] : 0, 0, 0);
    slot.mesh.scale.setScalar(CLATTER_SCALE[w]);

    slot.active = true;
    slot.settled = false;
    slot.weapon = w;
    slot.bounces = 0;
    slot.restRx = ((seed & 1) ? 1 : -1) * Math.PI * 0.5;
    slot.floorY = lyingFloorY(slot.mesh.geometry, slot.restRx, CLATTER_SCALE[w]);
    slot.wallPad = pad;
    slot.x = safe[0];
    slot.y = Math.max(slot.floorY + 0.06, rawY);
    slot.z = safe[1];
    slot.vx = vx;
    slot.vy = vy;
    slot.vz = vz;
    slot.rx = (h0 - 0.5) * 0.9;
    slot.ry = -aim + (h1 - 0.5) * 0.5;
    slot.rz = (h2 - 0.5) * 0.8;
    const spinBoost = cls.killClass === 'he' ? 1.55 : 1.0;
    slot.vrx = spinSign * (3.2 + h0 * 3.0) * spinBoost;
    slot.vry = spinSign * (2.4 + h1 * 2.4) * spinBoost;
    slot.vrz = (h2 - 0.5) * 3.5 * spinBoost;
    slot.fiery = cls.killClass === 'he';
    slot.emberAcc = 0;
    slot.seed = seed;

    slot.root.position.set(slot.x, slot.y, slot.z);
    slot.root.rotation.set(slot.rx, slot.ry, slot.rz);
    slot.root.visible = isVisibleInView(slot.x, slot.z, -1);
  }

  function stepClatterWeapons(dt) {
    for (let i = 0; i < MAX_CLATTER_WEAPONS; i++) {
      const p = clatterWeaponPool[i];
      if (!p.active) continue;
      if (!p.settled && dt > 0) {
        const spd = Math.hypot(p.vx, p.vy, p.vz);
        const nSub = Math.min(8, Math.max(1, Math.ceil((spd * dt) / 0.25)));
        const sdt = dt / nSub;
        for (let sub = 0; sub < nSub && !p.settled; sub++) {
          const fY = p.floorY;
          const airborne = p.y > fY + 0.004 || p.vy > 0.05;
          if (airborne) {
            const drag = Math.exp(-0.35 * sdt);
            p.vx *= drag;
            p.vz *= drag;
            p.vy -= GIB_GRAVITY * sdt;
            if (p.fiery && isVisibleInView(p.x, p.z, -1)) {
              p.emberAcc += sdt * 18;
              if (p.emberAcc >= 1) {
                p.emberAcc -= 1;
                const he = bloodHash01(p.x, p.z, p.seed + curTick * 13 + sub * 7);
                emit(layerAdd, K_SPARK, p.x, p.y, p.z,
                  -p.vx * 0.18 + (he - 0.5) * 1.4, 0.5 + he * 1.2, -p.vz * 0.18 + (0.5 - he) * 1.4,
                  0.16, (sub & 1) ? C.fireCore : C.fireEdge, HDR.spark * 0.85, 1,
                  0.024, 0.01, 10, 3.0, he, 0, 0.03, 0);
              }
            }
          }
          const nx = p.x + p.vx * sdt;
          const nz = p.z + p.vz * sdt;
          const pad = p.wallPad;
          const sx = p.vx > 0 ? pad : (p.vx < 0 ? -pad : 0);
          const sz = p.vz > 0 ? pad : (p.vz < 0 ? -pad : 0);
          const hitX = isSolidTile(nx + sx, p.z) || isSolidTile(nx, p.z);
          const hitZ = isSolidTile(p.x, nz + sz) || isSolidTile(p.x, nz);
          if (hitX || hitZ) {
            const wallSpd = Math.hypot(p.vx, p.vz);
            if (wallSpd > 1.2 && isVisibleInView(p.x, p.z, -1)) {
              detSparks(p.x, Math.max(fY + 0.06, p.y), p.z, -Math.sign(p.vx), -Math.sign(p.vz),
                n(2), p.fiery ? C.fireCore : C.silver, p.fiery ? C.fireEdge : C.objective,
                HDR.spark * 0.72, Math.min(4.2, wallSpd * 0.85), 0, p.seed + 733 + p.bounces * 17);
            }
            if (hitX) { p.vx = -p.vx * 0.36; p.vz *= 0.66; } else { p.x = nx; }
            if (hitZ) { p.vz = -p.vz * 0.36; p.vx *= 0.66; } else { p.z = nz; }
            p.vrx *= -0.5;
            p.vry *= 0.6;
            p.vrz *= -0.5;
          } else {
            p.x = nx;
            p.z = nz;
          }
          p.y += p.vy * sdt;
          p.rx += p.vrx * sdt;
          p.ry += p.vry * sdt;
          p.rz += p.vrz * sdt;

          if (p.y <= fY) {
            p.y = fY;
            const impactVy = Math.abs(p.vy);
            if (impactVy > 0.55 && p.bounces < 3) {
              p.bounces++;
              if (p.bounces === 1) {
                emitClatterBounceVfx(p.x, fY + 0.04, p.z, p.fiery, p.seed + 701);
              }
              p.vy = impactVy * 0.32;
              p.vx *= 0.58;
              p.vz *= 0.58;
              p.vrx *= 0.45;
              p.vry *= 0.55;
              p.vrz *= 0.45;
            } else {
              p.vy = 0;
              const hSpd = Math.hypot(p.vx, p.vz);
              if (hSpd > 0.12) {
                const nextSpd = Math.max(0, hSpd - 9.5 * sdt);
                const ratio = nextSpd / hSpd;
                p.vx *= ratio;
                p.vz *= ratio;
                const dWRx = Math.atan2(Math.sin(p.restRx - p.rx), Math.cos(p.restRx - p.rx));
                const dWRz = Math.atan2(Math.sin(-p.rz), Math.cos(-p.rz));
                p.rx += dWRx * Math.min(1, sdt * 10);
                p.rz += dWRz * Math.min(1, sdt * 10);
                p.vrx *= Math.exp(-9 * sdt);
                p.vry *= Math.exp(-6 * sdt);
                p.vrz *= Math.exp(-9 * sdt);
              } else {
                p.vx = 0; p.vy = 0; p.vz = 0;
                p.vrx = 0; p.vry = 0; p.vrz = 0;
                const dRx = Math.atan2(Math.sin(p.restRx - p.rx), Math.cos(p.restRx - p.rx));
                const dRz = Math.atan2(Math.sin(-p.rz), Math.cos(-p.rz));
                const aSet = Math.min(1, sdt * 16);
                p.rx = p.restRx - dRx * (1 - aSet);
                p.rz = -dRz * (1 - aSet);
                if (Math.abs(dRx * (1 - aSet)) < 0.02 && Math.abs(dRz * (1 - aSet)) < 0.02) {
                  p.rx = p.restRx;
                  p.rz = 0;
                  p.settled = true;
                }
              }
            }
          }
        }
      }
      p.root.position.set(p.x, p.y, p.z);
      p.root.rotation.set(p.rx, p.ry, p.rz);
      p.root.visible = isVisibleInView(p.x, p.z, -1);
    }
  }

  function spawnPoppedHelmet(hx, hy, hz, fallbackX, fallbackZ, team, role, hitAng, mode, seed) {
    const slot = poppedHelmetPool[poppedHelmetCursor];
    poppedHelmetCursor = (poppedHelmetCursor + 1) % MAX_POPPED_HELMETS;
    const tIdx = team === 1 ? 1 : 0;
    const rIdx = role === 0 || role === 2 ? role : 1;
    const h0 = bloodHash01(hx, hz, seed + 809);
    const h1 = bloodHash01(hz, hx, seed + 811);
    const h2 = bloodHash01(hx + hz, hy, seed + 821);
    const safe = clampSpawnOutOfSolid(hx, hz, fallbackX, fallbackZ, 0.20);
    const overturned = (seed & 4) !== 0;
    const floorY = overturned ? overturnedY(tIdx, rIdx) : 0.005;
    const restRx = overturned ? OVERTURNED_RX : 0.0;
    const ang = hitAng + (h0 - 0.5) * 0.85;
    let spd; let vy;
    if (mode === 'he') {
      spd = 3.2 + h1 * 2.4;
      vy = 2.8 + h2 * 1.8;
    } else if (mode === 'shotgun_close') {
      spd = 2.2 + h1 * 1.6;
      vy = 2.2 + h2 * 1.2;
    } else if (mode === 'dink') {
      spd = 1.9 + h1 * 1.3;
      vy = 2.0 + h2 * 1.0;
    } else {
      spd = 2.0 + h1 * 1.4;
      vy = 2.1 + h2 * 1.1;
    }
    const spinSign = (seed & 2) ? 1 : -1;
    slot.mesh.geometry = helmetGeoms[tIdx][rIdx];
    slot.active = true;
    slot.settled = false;
    slot.bounces = 0;
    slot.floorY = floorY;
    slot.restRx = restRx;
    slot.wallPad = 0.20;
    slot.x = safe[0];
    slot.y = Math.max(floorY + 0.06, hy);
    slot.z = safe[1];
    slot.vx = Math.cos(ang) * spd;
    slot.vy = vy;
    slot.vz = Math.sin(ang) * spd;
    slot.rx = (h0 - 0.5) * 0.9;
    slot.ry = -hitAng + (h1 - 0.5) * 1.0;
    slot.rz = (h2 - 0.5) * 0.8;
    slot.vrx = spinSign * (4.4 + h0 * 3.6);
    slot.vry = spinSign * (3.2 + h1 * 3.2);
    slot.vrz = (h2 - 0.5) * 5.0;
    slot.seed = seed;

    slot.root.position.set(slot.x, slot.y, slot.z);
    slot.root.rotation.set(slot.rx, slot.ry, slot.rz);
    slot.root.visible = isVisibleInView(slot.x, slot.z, -1);
  }

  function stepPoppedHelmets(dt) {
    for (let i = 0; i < MAX_POPPED_HELMETS; i++) {
      const p = poppedHelmetPool[i];
      if (!p.active) continue;
      if (!p.settled && dt > 0) {
        const spd = Math.hypot(p.vx, p.vy, p.vz);
        const nSub = Math.min(8, Math.max(1, Math.ceil((spd * dt) / 0.25)));
        const sdt = dt / nSub;
        for (let sub = 0; sub < nSub && !p.settled; sub++) {
          const fY = p.floorY;
          const airborne = p.y > fY + 0.004 || p.vy > 0.05;
          if (airborne) {
            const drag = Math.exp(-0.28 * sdt);
            p.vx *= drag;
            p.vz *= drag;
            p.vy -= GIB_GRAVITY * sdt;
          }
          const nx = p.x + p.vx * sdt;
          const nz = p.z + p.vz * sdt;
          const pad = p.wallPad;
          const sx = p.vx > 0 ? pad : (p.vx < 0 ? -pad : 0);
          const sz = p.vz > 0 ? pad : (p.vz < 0 ? -pad : 0);
          const hitX = isSolidTile(nx + sx, p.z) || isSolidTile(nx, p.z);
          const hitZ = isSolidTile(p.x, nz + sz) || isSolidTile(p.x, nz);
          if (hitX || hitZ) {
            const wallSpd = Math.hypot(p.vx, p.vz);
            if (wallSpd > 1.1 && isVisibleInView(p.x, p.z, -1)) {
              detSparks(p.x, Math.max(fY + 0.06, p.y), p.z, -Math.sign(p.vx), -Math.sign(p.vz),
                n(2), C.silver, C.objective, HDR.spark * 0.72, Math.min(3.8, wallSpd * 0.8), 0, p.seed + 853 + p.bounces * 19);
            }
            if (hitX) { p.vx = -p.vx * 0.42; p.vz *= 0.72; } else { p.x = nx; }
            if (hitZ) { p.vz = -p.vz * 0.42; p.vx *= 0.72; } else { p.z = nz; }
            p.vrx *= -0.55;
            p.vry *= 0.65;
            p.vrz *= -0.55;
          } else {
            p.x = nx;
            p.z = nz;
          }
          p.y += p.vy * sdt;
          p.rx += p.vrx * sdt;
          p.ry += p.vry * sdt;
          p.rz += p.vrz * sdt;

          if (p.y <= fY) {
            p.y = fY;
            const impactVy = Math.abs(p.vy);
            if (impactVy > 0.50 && p.bounces < 4) {
              p.bounces++;
              if (p.bounces === 1) {
                emitHelmetBounceVfx(p.x, fY + 0.04, p.z, p.seed + 877);
              }
              p.vy = impactVy * 0.44;
              p.vx *= 0.66;
              p.vz *= 0.66;
              p.vrx *= 0.52;
              p.vry *= 0.62;
              p.vrz *= 0.52;
            } else {
              p.vy = 0;
              const hSpd = Math.hypot(p.vx, p.vz);
              if (hSpd > 0.10) {
                const nextSpd = Math.max(0, hSpd - 5.4 * sdt);
                const ratio = nextSpd / hSpd;
                p.vx *= ratio;
                p.vz *= ratio;
                const dHRx = Math.atan2(Math.sin(p.restRx - p.rx), Math.cos(p.restRx - p.rx));
                const dHRz = Math.atan2(Math.sin(-p.rz), Math.cos(-p.rz));
                p.rx += dHRx * Math.min(1, sdt * 8);
                p.rz += dHRz * Math.min(1, sdt * 8);
                p.vrx *= Math.exp(-7 * sdt);
                p.vry *= Math.exp(-4.5 * sdt);
                p.vrz *= Math.exp(-7 * sdt);
              } else {
                p.vx = 0; p.vy = 0; p.vz = 0;
                p.vrx = 0; p.vry = 0; p.vrz = 0;
                const dRx = Math.atan2(Math.sin(p.restRx - p.rx), Math.cos(p.restRx - p.rx));
                const dRz = Math.atan2(Math.sin(-p.rz), Math.cos(-p.rz));
                const aSet = Math.min(1, sdt * 16);
                p.rx = p.restRx - dRx * (1 - aSet);
                p.rz = -dRz * (1 - aSet);
                if (Math.abs(dRx * (1 - aSet)) < 0.02 && Math.abs(dRz * (1 - aSet)) < 0.02) {
                  p.rx = p.restRx;
                  p.rz = 0;
                  p.settled = true;
                }
              }
            }
          }
        }
      }
      p.root.position.set(p.x, p.y, p.z);
      p.root.rotation.set(p.rx, p.ry, p.rz);
      p.root.visible = isVisibleInView(p.x, p.z, -1);
    }
  }

  function clearAllClatter() {
    for (let i = 0; i < MAX_CLATTER_WEAPONS; i++) {
      clatterWeaponPool[i].active = false;
      clatterWeaponPool[i].root.visible = false;
    }
    clatterWeaponCursor = 0;
    for (let i = 0; i < MAX_POPPED_HELMETS; i++) {
      poppedHelmetPool[i].active = false;
      poppedHelmetPool[i].root.visible = false;
    }
    poppedHelmetCursor = 0;
    for (let i = 0; i < MAX_DROPS; i++) {
      dropArrivals[i].active = false;
      dropTagOcc[i].active = false;
      dropTagOcc[i].alpha = 1;
      dropTagOcc[i].isNew = true;
      dropTagOcc[i].seen = false;
    }
    dropArrivalCursor = 0;
    dropTeamByKey.clear();
    prevDropCount = 0;
    curDropCount = 0;
  }

  // ---------- Belief ghosts (DataTexture floor heatmap + soft post-contact rings; distinct MEM brackets) ----------
  const beliefPlaneGeom = tg(new THREE.PlaneGeometry(1, 1));
  const beliefHeatmapPlanes = [];
  for (let t = 0; t <= 1; t++) {
    const bMat = tm(new THREE.MeshBasicMaterial({
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide,
    }));
    const bMesh = new THREE.Mesh(beliefPlaneGeom, bMat);
    bMesh.rotation.x = -Math.PI / 2;
    bMesh.position.y = 0.04;
    bMesh.visible = false;
    bMesh.renderOrder = 3;
    scene.add(bMesh);
    beliefHeatmapPlanes.push({ mesh: bMesh, mat: bMat, tex: null, rgba: null, cols: 0, rows: 0, lastKey: '' });
  }
  const ghostCoreGeom = tg(buildGhostGeometry());
  const ghostWireGeom = tg(new THREE.EdgesGeometry(ghostCoreGeom, 24));
  const ghostSoftRingGeom = tg(new THREE.RingGeometry(0.84, 1.0, 32));
  const ghostBracketGeom = tg(createCornerBracketGeometry(0.62, 0.24));
  const ghostPool = [];
  for (let i = 0; i < MAX_GHOSTS; i++) {
    const root = new THREE.Group();
    root.visible = false;
    const edgeMat = tm(new THREE.LineBasicMaterial({ color: PALETTE.teamBlue, transparent: true, opacity: 0.78, depthWrite: false }));
    const wire = new THREE.LineSegments(ghostWireGeom, edgeMat);
    wire.renderOrder = 20;
    const coreU = {
      uTime,
      uColor: { value: new THREE.Color(PALETTE.teamBlue) },
      uOpacity: { value: 0.28 },
    };
    const coreMat = tm(new THREE.ShaderMaterial({
      uniforms: coreU,
      vertexShader: GHOST_HOLO_VERT,
      fragmentShader: GHOST_HOLO_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: true,
    }));
    const core = new THREE.Mesh(ghostCoreGeom, coreMat);
    core.renderOrder = 19;
    const softRingMat = tm(new THREE.MeshBasicMaterial({ color: PALETTE.teamBlue, transparent: true, opacity: 0.42, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }));
    const softRing = new THREE.Mesh(ghostSoftRingGeom, softRingMat);
    softRing.rotation.x = -Math.PI / 2;
    softRing.position.y = 0.07;
    softRing.renderOrder = 20;
    const bracketMat = tm(new THREE.LineBasicMaterial({ color: PALETTE.teamBlueEdge, transparent: true, opacity: 0.38, depthWrite: false }));
    const bracket = new THREE.LineSegments(ghostBracketGeom, bracketMat);
    bracket.position.y = 0.075;
    bracket.visible = false;
    bracket.renderOrder = 20;
    const tagCanvas = document.createElement('canvas');
    tagCanvas.width = 128;
    tagCanvas.height = 64;
    const tagCtx = tagCanvas.getContext('2d');
    const tagTex = tt(new THREE.CanvasTexture(tagCanvas));
    tagTex.colorSpace = THREE.SRGBColorSpace;
    tagTex.generateMipmaps = true;
    tagTex.minFilter = THREE.LinearMipmapLinearFilter;
    tagTex.magFilter = THREE.LinearFilter;
    const tagMat = tm(new THREE.SpriteMaterial({ map: tagTex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    const tagSprite = new THREE.Sprite(tagMat);
    tagSprite.position.set(0, 2.15, 0);
    tagSprite.scale.set(3.8, 1.9, 1);
    tagSprite.frustumCulled = false;
    tagSprite.renderOrder = 35;
    setOverlay(tagSprite);
    root.add(core, wire, softRing, bracket, tagSprite);
    scene.add(root);
    ghostPool.push({ root, core, coreMat, coreU, wire, edgeMat, softRing, softRingMat, bracket, bracketMat, tagSprite, tagCtx, tagTex, lastKey: '' });
  }

  // ---------- Unified Operator Nameplates + Radio Status Tags (overlay) ----------
  const nameplatePool = [];
  for (let i = 0; i < MAX_NAMEPLATES; i++) {
    const pCanvas = document.createElement('canvas');
    pCanvas.width = NAMEPLATE_CANVAS_W;
    pCanvas.height = NAMEPLATE_CANVAS_H;
    const pCtx = pCanvas.getContext('2d');
    const pTex = tt(new THREE.CanvasTexture(pCanvas));
    pTex.colorSpace = THREE.SRGBColorSpace;
    pTex.generateMipmaps = true;
    pTex.minFilter = THREE.LinearMipmapLinearFilter;
    pTex.magFilter = THREE.LinearFilter;
    const pMat = tm(new THREE.SpriteMaterial({ map: pTex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    const sprite = new THREE.Sprite(pMat);
    sprite.visible = false;
    sprite.scale.set(8.0, 1.0, 1);
    sprite.renderOrder = 36;
    setOverlay(sprite);
    scene.add(sprite);
    nameplatePool.push({ ctx: pCtx, tex: pTex, mat: pMat, sprite, lastKey: '' });
  }

  // Pooled leader stems connecting nudged nameplates back to their operator anchor
  const leaderPosArr = new Float32Array(MAX_NAMEPLATES * 2 * 3);
  const leaderGeom = tg(new THREE.BufferGeometry());
  const leaderPosAttr = new THREE.BufferAttribute(leaderPosArr, 3);
  leaderPosAttr.setUsage(THREE.DynamicDrawUsage);
  leaderGeom.setAttribute('position', leaderPosAttr);
  leaderGeom.setDrawRange(0, 0);
  const leaderMat = tm(new THREE.LineBasicMaterial({
    color: 0xcbd5e1,
    transparent: true,
    opacity: 0.46,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  }));
  const leaderLines = new THREE.LineSegments(leaderGeom, leaderMat);
  leaderLines.visible = false;
  leaderLines.frustumCulled = false;
  leaderLines.renderOrder = 35;
  setOverlay(leaderLines);
  scene.add(leaderLines);

  let activeNameplateCount = 0;
  let activeLabelTier = '';

  const RADIO_CAT_CSS = {
    combat: '#fda4af',
    utility: '#fcd34d',
    medical: '#6ee7b7',
    move: '#bae6fd',
    emergent: '#ddd6fe',
  };

  // Quiet style: boxless outlined call-sign text whose idle detail follows zoom
  // (dot -> initials -> full name); events bring the full name forward.
  const QUIET_NAME_FONT = '700 26px Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
  const QUIET_INITIALS_FONT = '800 23px ui-monospace, "JetBrains Mono", Menlo, monospace';
  const QUIET_STATUS_FONT = '800 18px ui-monospace, "JetBrains Mono", Menlo, monospace';

  function quietFont(label, tier) {
    return label.emphasized || tier === 'full' ? QUIET_NAME_FONT : QUIET_INITIALS_FONT;
  }

  function measureNameplateWidthPx(g, label, tier) {
    const W = NAMEPLATE_CANVAS_W;
    g.font = quietFont(label, tier);
    const nameW = label.text ? g.measureText(label.text).width : 0;
    g.font = QUIET_STATUS_FONT;
    const statusW = label.statusText ? g.measureText(label.statusText).width : 0;
    return clamp(Math.ceil(Math.max(nameW, statusW) + 16), 24, W - 16);
  }

  function redrawNameplate(slot, plate, pulsed, label, tier) {
    const key = `${plate.kind}|${plate.team}|${label.text}|${label.statusText}|${tier}|${label.emphasized ? 1 : 0}|${plate.isHuman ? 1 : 0}|${plate.statusCategory}|${plate.statusEmergent ? 1 : 0}|${plate.concealState || ''}|${pulsed ? 1 : 0}`;
    if (key === slot.lastKey) return;
    slot.lastKey = key;

    const g = slot.ctx;
    const W = NAMEPLATE_CANVAS_W;
    const H = NAMEPLATE_CANVAS_H;
    g.clearRect(0, 0, W, H);

    const isBlue = plate.team === 'blue';
    const isHuman = Boolean(plate.isHuman);
    const nameCol = pulsed || isHuman ? '#fef08a' : (isBlue ? '#7dd3fc' : '#fda4af');
    const deadCol = isBlue ? '#bae6fd' : '#fecdd3';

    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.strokeStyle = 'rgba(6, 10, 16, 0.9)';
    const hasStatus = Boolean(label.statusText);
    const hasName = Boolean(label.text);
    const statusY = hasName ? H * 0.24 : H * 0.5;
    const nameY = hasStatus ? H * 0.68 : H * 0.5;

    if (hasStatus) {
      g.font = QUIET_STATUS_FONT;
      g.lineWidth = 5;
      g.strokeText(label.statusText, W * 0.5, statusY);
      if (plate.statusTag) {
        g.fillStyle = plate.statusEmergent ? '#ddd6fe' : (RADIO_CAT_CSS[plate.statusCategory] || '#c4b5fd');
      } else if (plate.concealState === 'revealed') {
        g.fillStyle = '#fbbf24';
      } else if (plate.concealState === 'concealed') {
        g.fillStyle = '#34d399';
      } else {
        g.fillStyle = '#c4b5fd';
      }
      g.fillText(label.statusText, W * 0.5, statusY);
    }
    if (hasName) {
      g.font = quietFont(label, tier);
      g.lineWidth = 6;
      if (pulsed) {
        g.shadowColor = 'rgba(250, 204, 21, 0.7)';
        g.shadowBlur = 10;
      }
      g.strokeText(label.text, W * 0.5, nameY);
      g.shadowBlur = 0;
      g.fillStyle = plate.kind === 'dead' && !pulsed ? deadCol : nameCol;
      g.fillText(label.text, W * 0.5, nameY);
    }
    slot.tex.needsUpdate = true;
  }

  // ---------- Sound / ping rings (frame-driven thin line loops) ----------
  const frameRingGeom = tg(createUnitCircleLineGeometry(48));
  const frameRingPool = [];
  for (let i = 0; i < MAX_FRAME_RINGS; i++) {
    const mat = tm(new THREE.LineBasicMaterial({ color: PALETTE.wallTrim, transparent: true, opacity: 0, depthWrite: false, clippingPlanes: deps.clipPlanes || null }));
    const mesh = new THREE.LineLoop(frameRingGeom, mat);
    mesh.visible = false;
    mesh.renderOrder = 9;
    scene.add(mesh);
    frameRingPool.push({ mesh, mat });
  }
  const topSoundIdx = new Int32Array(MAX_SOUND_RINGS);
  const topSoundTtl = new Float32Array(MAX_SOUND_RINGS);
  // Sound kinds: 0 footstep (neutral), 1 gunfire (warm), 2/5 sharp metallic (white), 3 objective, 4 door/wood, 6 radio callout (violet), 7 site_channel (emerald), 12 HE blast (amber).
  const SOUND_HEX = [
    PALETTE.wallTrim, PALETTE.fireEdge, 0xe5e9ee, PALETTE.objective,
    PALETTE.coverWood, 0xf8fafc, 0xa78bfa, 0x10b981,
    PALETTE.wallTrim, PALETTE.wallTrim, PALETTE.wallTrim, 0xef4444, 0xf59e0b,
  ];

  // ---------- Frame-driven state ----------
  const _rgb = [0, 0, 0];
  const _v0 = new THREE.Vector3();
  const _q0 = new THREE.Quaternion();
  const _xAxis = new THREE.Vector3(1, 0, 0);
  const prevAlive = new Int8Array(32).fill(-1);
  const prevHp = new Float32Array(32).fill(-1);
  const prevArmor = new Float32Array(32).fill(-1);
  const prevShieldHp = new Float32Array(32).fill(-1);
  const rawById = new Array(32).fill(null);
  let rawAgents = null;
  let nRawAgents = 0;
  const armorBrokenThisTick = new Uint8Array(32);
  const helmetDinkedThisTick = new Uint8Array(32);
  const victimImpactDelay = new Float32Array(32).fill(-1);
  const _backWall = { hit: false, wx: 0, wz: 0, dist: 0 };
  const _utilPlan = {
    kind: 'flash',
    emitTrail: false,
    emitSecondary: false,
    heGroundRoll: false,
    heUrgency: 0,
    hePulse: false,
    bounceFx: false,
    landFx: false,
  };
  const _smokeJet = {
    active: false,
    env: 0,
    nozzleX: 0,
    nozzleY: 0,
    nozzleZ: 0,
    dirX: -1,
    dirZ: 0,
    emitPuff: false,
    emitIgnition: false,
    emitEmber: false,
  };
  const _blindDaze = { onset: false, ongoing: false, intensity: 0, orbitAngle: 0 };
  const prevHelmet = new Int8Array(32).fill(-1);
  const prevWeapon = new Int8Array(32).fill(-1);
  const bleedAcc = new Float32Array(32);
  // Where each operator was last shown, on the previous sim update (NaN: dead, hidden by fog of
  // war, or unknown), and the sim time since: together they give the velocity a knife trail
  // travels with.
  const prevX = new Float64Array(32).fill(NaN);
  const prevY = new Float64Array(32).fill(NaN);
  let tickSpan = 0.05;
  let prevNow = 0;
  let gibBudget = 0;
  let gibRate = 1;
  let gibTickWall = -1;
  let tickHeBlastCount = 0;
  const prevBlind = new Int16Array(32);
  const prevReload = new Uint8Array(32);
  const magDropped = new Uint8Array(32);
  const prevReloadProg = new Float32Array(32);
  // RFC #188 context evade: last evade_ticks / kind seen, and the ticks the maneuver started with
  const prevEvT = new Uint8Array(32);
  const prevEvK = new Uint8Array(32);
  const evStartT = new Uint8Array(32);
  let curTick = -1;
  let prevTick = -1;
  let prevDone = false;
  let prevArmed = -1;
  const _objPlan = {
    plantSite: 0,
    plantProg: 0,
    plantStrobe: false,
    plantSpark: false,
    plantRing: false,
    armLockIn: false,
    urgency: 0,
    critical: false,
    defuseWireTick: false,
    disarmBurst: false,
  };
  const _healPlan = {
    emitMotes: 0,
    motePhase: 0,
    hpGainPulse: false,
    completionBurst: false,
  };
  const prevHealTarget = new Int8Array(32).fill(-1);
  const prevRawHp = new Float32Array(32).fill(-1);
  const activeHealNow = new Uint8Array(32);
  const curAgVis = new Uint8Array(32);
  let prevView = '';
  let prevRound = -1;
  let clearRequested = false;
  let bombPhase = 0;
  let bombSiteX = 0;
  let bombSiteZ = 0;
  let bombKnown = false;
  let defuseAcc = 0;
  let honestTeam = -1;
  const breachXZ = new Float32Array(8);
  const heBlastXZ = new Float32Array(16);

  // RFC #188 context-evade dust: a knee-slide sprays grit (frost sparks on ice, where the slide runs 12 ticks),
  // rolls and the dive kick up puffs, the dive lands with a thump and the shield rush kicks off with a scuff.
  function evadeFx(ag, id) {
    const evT = ag.evade_ticks | 0;
    const kind = evT > 0 ? (ag.evade_kind | 0) : prevEvK[id];
    const started = evT > 0 && (prevEvT[id] === 0 || evT > prevEvT[id] || (ag.evade_kind | 0) !== prevEvK[id]);
    if (started) evStartT[id] = evT;
    if (kind <= 0 || (evT === 0 && prevEvT[id] === 0)) return;
    const vx = Number.isFinite(prevX[id]) ? ag.x - prevX[id] : 0;
    const vz = Number.isFinite(prevY[id]) ? ag.y - prevY[id] : 0;
    const vl = Math.hypot(vx, vz);
    const bx = vl > 1e-3 ? -vx / vl : -Math.cos(ag.aim || 0); // backward, along the wake
    const bz = vl > 1e-3 ? -vz / vl : -Math.sin(ag.aim || 0);
    if (kind === 4 && evT > 0) {
      const ice = evStartT[id] > 8;
      if (ice) sparks(ag.x, 0.06, ag.y, bx, bz, n(5), C.white, C.blue, HDR.spark * 0.55, 3.2, 0);
      else dust(ag.x, 0.08, ag.y, bx, bz, n(2), C.concreteDust, 0.55, 0.55, 0.12, 0.55, 0.6, 0);
    } else if ((kind === 3 || kind === 5) && evT > 0 && (started || (evT & 1) === 0)) {
      dust(ag.x, 0.1, ag.y, bx, bz, 1, C.concreteDust, 0.45, 0.45, 0.12, 0.5, 0.55, 0);
    } else if (kind === 6 && evT === 0 && prevEvT[id] > 0) {
      dust(ag.x, 0.12, ag.y, 0, 0, n(3), C.concreteDust, 0.6, 0.6, 0.2, 0.85, 0.8, 0);
    } else if ((kind === 1 || kind === 6) && started) {
      dust(ag.x, 0.1, ag.y, bx, bz, n(2), C.concreteDust, 0.5, 0.5, 0.14, 0.6, 0.6, 0);
    }
  }

  function clearTransient() {
    // Kill every particle, including delayed impacts queued by tracers of an earlier tick.
    for (const L of [layerAdd, layerAlpha]) {
      for (let i = 0; i < L.capacity; i++) L.data[i * STRIDE + 3] = -1e9;
      L.dirtyLo = 0;
      L.wrapped = true; // full upload on the next flush
    }
    recentMuzzleCursor = 0;
    for (let i = 0; i < MAX_RECENT_MUZZLES; i++) { recentMuzzles[i * 4 + 2] = -1; recentMuzzles[i * 4 + 3] = -1; }
    if (blasts) blasts.clear();
    gunfire.clear();
    simTrackAdd.count = 0; simTrackAdd.write = 0;
    simTrackAlpha.count = 0; simTrackAlpha.write = 0;
    victimOwnedHit.fill(0);
    prevSimWallNow = now;
    clearDynLights();
    helmetDinkedThisTick.fill(0);
    victimImpactDelay.fill(-1);
    prevArmed = -1;
    prevHealTarget.fill(-1);
    prevRawHp.fill(-1);
  }

  /** Host asks for a wipe (round start, rewind, replay step). update() decides: a normal
   *  one-tick step of replay playback keeps effects alive so replays look like live play. */
  function requestClear() {
    clearRequested = true;
  }

  function onEvent(type, ev) {
    const ex = Number(ev.x) || 0;
    const ez = Number(ev.y) || 0;
    if (type === 'ping') {
      if (honestTeam >= 0 && ev.team !== honestTeam) return;
      ring(ex, 0.07, ez, ev.team === 1 ? C.blue : C.red, 1.4, 0.8, 0.4, 3.2, 0.55, 0.05, 0);
    } else if (type === 'sound') {
      const kind = ev.sound_kind ?? ev.hit_kind ?? 0;
      _col.setHex(SOUND_HEX[kind] ?? SOUND_HEX[0]);
      _rgb[0] = _col.r; _rgb[1] = _col.g; _rgb[2] = _col.b;
      ring(ex, 0.07, ez, _rgb, 1, 0.45, 0.4, soundVisualRadius(ev.r || 4.0), 0.55, 0.04, 0);
    }
  }

  /**
   * Per-frame update. ctx (reused by the caller, never retained):
   *   tick, newTick, nowSec, dt, viewMode, isReplay, humanActive, showGhosts, showRadio,
   *   showSoundRings, agents, nAgents, agentById (array[32])
   */
  function update(frame, ctx) {
    if (timeBase < 0) timeBase = ctx.nowSec;
    now = ctx.nowSec - timeBase;
    if (ctx.newTick) {
      // Interval between sim ticks, for the canisters' tick fraction (long gaps are pauses).
      const gap = now - lastTickClock;
      if (gap > 1e-3 && gap < 0.6) tickGap = gap;
      lastTickClock = now;
    }
    // Debug aid for screenshots (?vfx_hold=0.06): the effect clock stops that many seconds
    // after the last sim tick, so a paused sim shows tracers frozen in flight.
    if (HOLD_SEC >= 0) now = Math.min(now, lastTickClock + HOLD_SEC);
    uTime.value = now;
    const simWallDt = prevSimWallNow < 0 ? 0 : Math.max(0, now - prevSimWallNow);
    prevSimWallNow = now;
    const dt = ctx.dt;
    const gibDt = HOLD_SEC >= 0 ? Math.max(0, now - prevNow) : dt;
    prevNow = now;
    frameNo++;
    const tick = ctx.tick;
    const step = tick - prevTick;
    const smallStep = step >= 0 && step <= 3;
    const viewMode = ctx.viewMode;
    honestTeam = viewMode === 'blue' ? 1 : viewMode === 'red' ? 0 : -1;
    const agents = ctx.agents;
    const nAgents = ctx.nAgents;
    curTick = tick;
    rawById.fill(null);
    rawAgents = (frame && frame.raw && Array.isArray(frame.raw.agents)) ? frame.raw.agents : null;
    nRawAgents = rawAgents
      ? (Number.isFinite(frame.raw.n_agents) ? Math.min(frame.raw.n_agents, rawAgents.length) : rawAgents.length)
      : 0;
    for (let i = 0; i < nRawAgents; i++) {
      const ra = rawAgents[i];
      if (!ra) continue;
      const rid = ra.id ?? i;
      if (rid >= 0 && rid < 32) rawById[rid] = ra;
    }

    const mapSize = deps.getMapSize();
    uArena.value.set(mapSize[0], mapSize[1]);
    const viewH = Math.max(1, deps.getViewHeight());
    uPx.value = 2 / (camera.projectionMatrix.elements[5] * viewH);

    // ---- Wipe policy ----
    if (prevTick >= 0 && !smallStep) {
      clearTransient();
      clearSpentMags();
      clearShotgunHulls();
      clearBrassCasings();
      clearDoorPlanks();
      clearAllGibs();
      clearAllClatter();
      // canTracker keeps its flights: it tells a scrub from a slow frame by the fuse itself.
      prevReload.fill(0);
      magDropped.fill(0);
      prevReloadProg.fill(0);
      prevEvT.fill(0);
      prevEvK.fill(0);
      prevHp.fill(-1);
      prevArmor.fill(-1);
      prevShieldHp.fill(-1);
      armorBrokenThisTick.fill(0);
      helmetDinkedThisTick.fill(0);
      victimImpactDelay.fill(-1);
      prevHelmet.fill(-1);
      prevWeapon.fill(-1);
      prevBlind.fill(-1);
      prevX.fill(NaN);
      prevY.fill(NaN);
      bleedAcc.fill(0);
    } else if (clearRequested && step === 0 && ctx.isReplay) {
      clearTransient(); // entering replay
    }
    clearRequested = false;

    // ---- Decal clock: marks are keyed by round and tick ----
    const round = (frame.scoreboard && frame.scoreboard.round_num) || 0;
    const newRound = round !== prevRound || (step < 0 && tick <= 2); // next round, next battle, or rewind to the start
    if (newRound || viewMode !== prevView) {
      // New round, or the fog-of-war view changed: marks seen in one view must not leak into another.
      if (blasts) blasts.clear();
      gunfire.clear();
      clearDynLights();
      simTrackAdd.count = 0; simTrackAdd.write = 0;
      simTrackAlpha.count = 0; simTrackAlpha.write = 0;
      victimOwnedHit.fill(0);
      prevSimWallNow = now;
      clearDecals();
      clearSpentMags();
      clearShotgunHulls();
      clearBrassCasings();
      clearDoorPlanks();
      clearAllGibs();
      clearAllClatter();
      magDropped.fill(0);
      prevReloadProg.fill(0);
      prevArmor.fill(-1);
      prevShieldHp.fill(-1);
      armorBrokenThisTick.fill(0);
      helmetDinkedThisTick.fill(0);
      victimImpactDelay.fill(-1);
      prevHelmet.fill(-1);
      prevWeapon.fill(-1);
      prevBlind.fill(newRound ? 0 : -1);
      prevX.fill(NaN);
      prevY.fill(NaN);
      bleedAcc.fill(0);
      prevArmed = -1;
      prevHealTarget.fill(-1);
      prevRawHp.fill(-1);
      if (newRound) {
        prevReload.fill(0);
        prevHp.fill(-1);
        canTracker.clear(); // a canister of the next round never continues one of this round
        for (let i = 0; i < MAX_HE_BLASTS; i++) recentHeBlasts[i * 3 + 2] = -999;
      }
    }
    prevRound = round;
    prevView = viewMode;
    roundBase = (round % 512) * 4096;
    curKey = roundBase + Math.min(tick, 4095);
    uKeyMin.value = roundBase;
    uKeyMax.value = curKey;
    // Ticks that already left their marks are not stamped again when a replay runs over them.
    decalsAllowed = curKey > decalHighKey;

    // ---- Tracers: once per sim tick, fog-filtered ----
    if (ctx.newTick) {
      armorBrokenThisTick.fill(0);
      helmetDinkedThisTick.fill(0);
      victimImpactDelay.fill(-1);
      victimOwnedHit.fill(0);
      gunShotSeq.fill(0);
      tickSpan = 0.05 * clamp(step, 1, 3);
      const fTracers = frame.tracers || [];
      _prevTracer.valid = false;
      for (let i = 0; i < fTracers.length; i++) {
        const tr = fTracers[i];
        const team = tr.team || 0;
        const weapon = tr.weapon ?? 1;
        const hitKind = tr.hit_kind || 0;
        if (weapon === 4 || hitKind === 9 || hitKind === 10) {
          _prevTracer.valid = false;
          spawnSlash(tr.x0, tr.y0, tr.x1, tr.y1, weapon, hitKind, team, agents, nAgents, tr.owner);
          continue;
        }
        const isOwned = Number.isInteger(tr.owner) && tr.owner >= 0;
        const endTeam = (isOwned && (hitKind === 3 || hitKind === 4 || hitKind === 6 || hitKind === 7)) ? 1 - team : team;
        const isCont = isTracerContinuation(_prevTracer, tr.owner, weapon, team, hitKind, tr.x0, tr.y0);
        const contStartVisible = isCont ? _prevTracer.vicVisible : true;
        const startVis = isCont ? contStartVisible : isVisibleInView(tr.x0, tr.y0, team, PRONE_MUZZLE_FLASH_Z);
        if (!startVis && !isVisibleInView(tr.x1, tr.y1, endTeam, SIGHT_Z_STAND)) {
          _prevTracer.valid = false;
          continue;
        }
        const baseDelay = isCont ? _prevTracer.delay : 0;
        const baseDist = isCont ? _prevTracer.dist : 0;
        const contStartY = isCont ? _prevTracer.ey : TRACER_Y;
        _prevTracer.valid = false;
        spawnTracer(
          tr.x0, tr.y0, tr.x1, tr.y1, weapon, hitKind, team, agents, nAgents, tr.owner,
          isCont, baseDelay, baseDist, contStartY, _prevTracer, contStartVisible,
        );
      }
    }

    // ---- Door breaches & HE frag detonations: read from the frame's own event list (scrub
    // playback has no host events). A double door reports one event per tile: merge neighbours into one burst.
    tickHeBlastCount = 0;
    if (ctx.newTick && smallStep) {
      const fEvents = frame.events || [];
      let nBreach = 0;
      let nHeBlast = 0;
      for (let i = 0; i < fEvents.length; i++) {
        const ev = fEvents[i];
        if (ev.kind === 'door_breach' && nBreach < 4) {
          const bx = Number(ev.x) || 0;
          const bz = Number(ev.y) || 0;
          let merged = false;
          for (let k = 0; k < nBreach; k++) {
            if (Math.abs(breachXZ[k * 2] - bx) < 1.6 && Math.abs(breachXZ[k * 2 + 1] - bz) < 1.6) {
              breachXZ[k * 2] = (breachXZ[k * 2] + bx) * 0.5;
              breachXZ[k * 2 + 1] = (breachXZ[k * 2 + 1] + bz) * 0.5;
              merged = true;
              break;
            }
          }
          if (!merged) {
            breachXZ[nBreach * 2] = bx;
            breachXZ[nBreach * 2 + 1] = bz;
            nBreach++;
          }
        } else if (ev.kind === 'he_detonate' && nHeBlast < 8) {
          const hx = Number(ev.x) || 0;
          const hz = Number(ev.y) || 0;
          let dup = false;
          for (let k = 0; k < nHeBlast; k++) {
            if (Math.abs(heBlastXZ[k * 2] - hx) < 1.0 && Math.abs(heBlastXZ[k * 2 + 1] - hz) < 1.0) {
              dup = true;
              break;
            }
          }
          if (!dup) {
            heBlastXZ[nHeBlast * 2] = hx;
            heBlastXZ[nHeBlast * 2 + 1] = hz;
            nHeBlast++;
          }
        }
      }
      tickHeBlastCount = nHeBlast;
      for (let k = 0; k < nBreach; k++) {
        if (isVisibleInView(breachXZ[k * 2], breachXZ[k * 2 + 1], -1)) doorBreach(breachXZ[k * 2], breachXZ[k * 2 + 1]);
      }
      for (let k = 0; k < nHeBlast; k++) {
        if (isVisibleInView(heBlastXZ[k * 2], heBlastXZ[k * 2 + 1], -1)) heExplosionBurst(heBlastXZ[k * 2], heBlastXZ[k * 2 + 1]);
      }
    }

    // ---- Flashbang, M18 smoke & M67 HE canisters (airborne + grounded active smoke canisters, instanced) ----
    flashCanMat.userData.uSparkPulse.value = 0.75 + 0.55 * Math.sin(ctx.nowSec * 45);
    smokeCanMat.userData.uSparkPulse.value = 0.72 + 0.32 * Math.sin(ctx.nowSec * 14);
    const flashes = frame.flashes || [];
    let flUsed = 0;
    let smCanUsed = 0;
    let heUsed = 0;
    let maxHeUrgency = 0;
    const maxSmokeCans = MAX_SMOKES + MAX_FLASH_CANISTERS;
    if (ctx.newTick) {
      // Track every canister still in flight (fogged ones too, so they glide in when revealed).
      for (let i = 0; i < flashes.length; i++) {
        const fl = flashes[i];
        if (fl.popped) continue;
        const kind = fl.kind === 'smoke' || fl.kind === 'he' ? fl.kind : 'flash';
        const cid = fl.id ?? i;
        const ttl = fl.ttl ?? 0;
        const ev = canTracker.observe(cid, kind, fl.x, fl.y, ttl, tick);
        if (!smallStep || step <= 0) continue;
        if (!isVisibleInView(fl.x, fl.y, fl.team, FLASH_BURST_Z)) continue;
        const pose = canTracker.pose(cid, 1);
        if (!pose) continue;
        const fuse = pose.elapsed + ttl;
        const plan = computeUtilityVfxPlan(kind, pose.elapsed, fuse, ttl, ev.landed, ev.bounced, tick, cid, _utilPlan);
        const canSeed = (
          Math.imul((cid + 1) | 0, 0x9e3779b1) ^
          Math.imul((tick + 3) | 0, 0x85ebca6b) ^
          Math.imul(Math.round(pose.x * 8) | 0, 0xc2b2ae35)
        ) >>> 0;
        const h0 = bloodHash01(pose.x, pose.z, canSeed + 1);
        const h1 = bloodHash01(pose.z, pose.x, canSeed + 5);
        const h2 = bloodHash01(pose.x + pose.z, pose.y, canSeed + 11);

        if (plan.emitTrail) {
          if (kind === 'smoke') {
            emit(
              layerAlpha, K_PUFF,
              pose.x, pose.y, pose.z,
              -pose.dirX * 0.5, 0.28, -pose.dirZ * 0.5,
              0.40, C.powder, 0.62, 0.36, 0.10, 0.42, 0, 2.2, h0, (h1 - 0.5) * 1.4, 0, 0,
            );
            if (plan.emitSecondary) {
              emit(
                layerAdd, K_SPARK,
                pose.x, pose.y, pose.z,
                -pose.dirX * (1.0 + h1 * 1.2) + (h0 - 0.5) * 0.9, 0.7 + h2 * 1.1, -pose.dirZ * (1.0 + h1 * 1.2) + (0.5 - h0) * 0.9,
                0.14, C.heal, HDR.spark * 0.55, 1, 0.024, 0.01, 11, 3.2, h2, 0, 0.028, 0,
              );
            }
          } else if (kind === 'flash') {
            emit(
              layerAdd, K_SPARK,
              pose.x, pose.y, pose.z,
              -pose.dirX * (1.2 + h1 * 1.4) + (h0 - 0.5) * 1.1, 0.8 + h2 * 1.2, -pose.dirZ * (1.2 + h1 * 1.4) + (0.5 - h0) * 1.1,
              0.16, C.white, HDR.spark * 0.85, 1, 0.026, 0.01, 11, 3.2, h0, 0, 0.032, 0,
            );
            emit(
              layerAdd, K_GLOW,
              pose.x, pose.y, pose.z,
              0, 0, 0,
              0.13, C.shield, 0.55, 0.85, 0.07, 0.18, 0, 0, h1, 0, 0, 0,
            );
            if (plan.emitSecondary) {
              emit(
                layerAlpha, K_PUFF,
                pose.x, pose.y, pose.z,
                -pose.dirX * 0.4, 0.22, -pose.dirZ * 0.4,
                0.22, C.powder, 0.58, 0.22, 0.07, 0.22, 0, 2.4, h2, (h0 - 0.5) * 1.2, 0, 0,
              );
            }
          } else {
            emit(
              layerAdd, K_SPARK,
              pose.x, pose.y, pose.z,
              -pose.dirX * (1.4 + h1 * 1.6) + (h0 - 0.5) * 1.2, 0.9 + h2 * 1.4, -pose.dirZ * (1.4 + h1 * 1.6) + (0.5 - h0) * 1.2,
              0.18, C.fireCore, HDR.spark * 0.95, 1, 0.028, 0.011, 12, 3.2, h0, 0, 0.034, 0,
            );
            if (!low) {
              emit(
                layerAdd, K_SPARK,
                pose.x, pose.y, pose.z,
                -pose.dirX * (1.0 + h2 * 1.5) + (h1 - 0.5) * 1.4, 1.1 + h0 * 1.3, -pose.dirZ * (1.0 + h2 * 1.5) + (0.5 - h1) * 1.4,
                0.17, C.fireEdge, HDR.spark * 0.85, 1, 0.025, 0.01, 12, 3.2, h1, 0, 0.030, 0.015,
              );
            }
            emit(
              layerAlpha, K_PUFF,
              pose.x, pose.y, pose.z,
              -pose.dirX * 0.45, 0.30, -pose.dirZ * 0.45,
              0.30, C.soot, 0.65, 0.34, 0.08, 0.24, 0, 2.4, h2, (h1 - 0.5) * 1.4, 0, 0,
            );
          }
        }

        if (plan.bounceFx) {
          detDust(ev.bx, ev.by, ev.bz, 0, 0, n(2), C.concreteDust, 0.42, 0.34, 0.12, 0.48, 0.5, 0.02, canSeed + 19);
          detSparks(ev.bx, ev.by, ev.bz, 0, 0, n(4), C.silver, C.fireCore, HDR.spark * 0.85, 4.2, 0.01, canSeed + 29);
          emit(layerAdd, K_STAR, ev.bx, ev.by, ev.bz, 0, 0, 0, 0.09, C.silver, HDR.spark * 0.85, 1, 0.08, 0.26, 0, 0, h1, 0, 4, 0.01);
        }
        if (plan.landFx) {
          const landCol = kind === 'he' ? C.objectiveHot : kind === 'smoke' ? C.heal : C.shield;
          detDust(fl.x, CANISTER_REST_Y, fl.y, 0, 0, n(3), C.concreteDust, 0.44, 0.36, 0.16, 0.62, 0.6, 0.03, canSeed + 37);
          ring(fl.x, 0.07, fl.y, landCol, 1.1, 0.65, 0.12, 0.68, 0.22, 0.07, 0);
          if (kind === 'he') {
            detSparks(fl.x, CANISTER_REST_Y + 0.05, fl.y, 0, 0, n(5), C.fireCore, C.fireEdge, HDR.spark * 0.9, 4.8, 0, canSeed + 53);
          }
        }
        if (plan.heGroundRoll) {
          const u = plan.heUrgency;
          const nHeSp = low ? (1 + (u > 0.5 ? 1 : 0)) : (1 + Math.floor(u * 2));
          detSparks(fl.x, CANISTER_REST_Y + 0.06, fl.y, 0, 0, nHeSp, C.fireCore, C.fireEdge, HDR.spark * (0.8 + 0.55 * u), 3.2 + 2.2 * u, 0, canSeed + 71);
          if (plan.hePulse) {
            ring(fl.x, 0.08, fl.y, u > 0.6 ? C.crimson : C.objectiveHot, 1.3 + 0.5 * u, 0.72, 0.16, 0.85 + 0.95 * u, 0.24 - 0.08 * u, 0.06, 0);
            emit(layerAdd, K_GLOW, fl.x, CANISTER_REST_Y + 0.07, fl.y, 0, 0, 0, 0.14, C.fireCore, HDR.fire * (0.55 + 0.45 * u), 0.9, 0.14, 0.36 + 0.28 * u, 0, 0, h0, 0, 0, 0);
          }
        }
      }
      canTracker.prune(tick);
    }
    // Tick fraction since the last sim tick (1 once paused): the canisters glide between ticks.
    const tickFrac = clamp((now - lastTickClock) / tickGap, 0, 1);
    for (let i = 0; i < flashes.length; i++) {
      const fl = flashes[i];
      if (!isVisibleInView(fl.x, fl.y, fl.team, FLASH_BURST_Z)) continue;
      const isSmokeCan = fl.kind === 'smoke';
      const isHeCan = fl.kind === 'he';
      if (fl.popped) {
        if (ctx.newTick && (prevTick < 0 || (smallStep && step > 0)) && !isSmokeCan && !isHeCan) {
          const flSeed = (Math.imul(((fl.id ?? i) + 1) | 0, 0x9e3779b1) ^ Math.imul((curTick + 5) | 0, 0x85ebca6b)) >>> 0;
          flashBurst(fl.x, fl.y, flSeed);
        }
        continue;
      }
      const pose = canTracker.pose(fl.id ?? i, tickFrac);
      if (!pose) continue;
      if (isSmokeCan ? smCanUsed >= MAX_FLASH_CANISTERS : isHeCan ? heUsed >= MAX_FLASH_CANISTERS : flUsed >= MAX_FLASH_CANISTERS) continue;
      if (isHeCan) {
        const heTtl = fl.ttl ?? 0;
        const heFuse = Math.max(CANISTER_FUSE_TICKS.he, pose.elapsed + heTtl);
        const heLand = canisterLandTick('he', heFuse);
        if (pose.elapsed >= heLand) {
          const u = clamp(1 - Math.max(0, heTtl - 1) / Math.max(1, heFuse - heLand), 0, 1);
          if (u > maxHeUrgency) maxHeUrgency = u;
        }
      }
      // Long axis level and square to the travel direction, spun about itself: it spins in
      // the air and rolls on the floor.
      _canAxis.set(pose.dirZ, 0, -pose.dirX);
      _canQ.setFromUnitVectors(_canUp, _canAxis);
      _canSpinQ.setFromAxisAngle(_canAxis, pose.spin);
      _magDummy.quaternion.multiplyQuaternions(_canSpinQ, _canQ);
      _magDummy.position.set(pose.x, pose.y, pose.z);
      _magDummy.scale.setScalar(1);
      _magDummy.updateMatrix();
      if (isSmokeCan) smokeCanInst.setMatrixAt(smCanUsed++, _magDummy.matrix);
      else if (isHeCan) heCanInst.setMatrixAt(heUsed++, _magDummy.matrix);
      else flashCanInst.setMatrixAt(flUsed++, _magDummy.matrix);
    }
    heCanMat.userData.uSparkPulse.value = heUsed > 0
      ? 0.35 + (0.65 + 0.85 * maxHeUrgency) * (0.5 + 0.5 * Math.sin(ctx.nowSec * (32 + 36 * maxHeUrgency)))
      : 0.85;
    const activeSmokes = frame.smokes || [];
    const nSmCan = Math.min(activeSmokes.length, MAX_SMOKES);
    for (let i = 0; i < nSmCan && smCanUsed < maxSmokeCans; i++) {
      const sm = activeSmokes[i];
      if (!isVisibleInView(sm.x, sm.y, -1)) continue;
      const ttl = sm.ttl ?? 140;
      const sc = clamp(ttl / 10, 0, 1);
      if (sc <= 0.001) continue;
      const seed = hash01(sm.x * 3.1 + sm.y * 7.7);
      const ageSec = Math.max(0, (SMOKE_TTL_TICKS - ttl) / TICKS_PER_SEC);
      const baseYaw = seed * Math.PI * 2 + Math.exp(-ageSec * 2.4) * 1.8 * (seed > 0.5 ? 1 : -1);
      const rx = ttl > 20 ? Math.sin(now * 28 + seed * 19) * 0.045 : 0;
      const offX = (seed - 0.5) * 0.65;
      const offZ = 0.52;
      const canScale = sc * 1.25;
      _magDummy.position.set(sm.x + offX, 0.114 * canScale, sm.y + offZ);
      _magDummy.rotation.set(rx, baseYaw, Math.PI * 0.5);
      _magDummy.scale.setScalar(canScale);
      _magDummy.updateMatrix();
      smokeCanInst.setMatrixAt(smCanUsed++, _magDummy.matrix);

      if (ctx.newTick && smallStep && step > 0) {
        const jet = computeSmokeVentJet(sm.x, sm.y, ttl, curTick, seed, _smokeJet);
        if (jet.active) {
          const jetSeed = (
            Math.imul(Math.round(sm.x * 16) | 0, 0x9e3779b1) ^
            Math.imul(Math.round(sm.y * 16) | 0, 0x85ebca6b) ^
            Math.imul((curTick + i + 7) | 0, 0xc2b2ae35)
          ) >>> 0;
          if (jet.emitPuff) {
            const h0 = bloodHash01(jet.nozzleX, jet.nozzleZ, jetSeed + 3);
            const h1 = bloodHash01(jet.nozzleZ, jet.nozzleX, jetSeed + 7);
            const spd = 2.5 + h0 * 1.4;
            emit(
              layerAlpha, K_PUFF,
              jet.nozzleX, jet.nozzleY, jet.nozzleZ,
              jet.dirX * spd, 0.45 + h1 * 0.5, jet.dirZ * spd,
              0.46, C.powder, 0.72, 0.46 * jet.env,
              0.10, 0.56 * (0.6 + 0.4 * jet.env),
              0, 2.8, h0, (h1 - 0.5) * 1.6, 0, 0,
            );
          }
          if (jet.emitIgnition) {
            detSparks(
              jet.nozzleX, jet.nozzleY, jet.nozzleZ,
              jet.dirX, jet.dirZ,
              n(2), C.fireCore, C.heal, HDR.spark * 0.75, 3.6, 0, jetSeed + 19,
            );
            emit(
              layerAdd, K_GLOW,
              jet.nozzleX, jet.nozzleY, jet.nozzleZ,
              0, 0, 0, 0.10, C.heal, HDR.teamGlow * 0.9, 0.85,
              0.08, 0.20, 0, 0, bloodHash01(jet.nozzleX, jet.nozzleZ, jetSeed + 23), 0, 0, 0,
            );
          }
          if (jet.emitEmber) {
            const h0 = bloodHash01(jet.nozzleX, jet.nozzleZ, jetSeed + 31);
            const h1 = bloodHash01(jet.nozzleZ, jet.nozzleX, jetSeed + 37);
            const spd = 2.2 + h0 * 1.8;
            emit(
              layerAdd, K_SPARK,
              jet.nozzleX, jet.nozzleY, jet.nozzleZ,
              jet.dirX * spd + (h1 - 0.5) * 0.8, 0.8 + h0 * 1.1, jet.dirZ * spd + (0.5 - h1) * 0.8,
              0.16, C.fireEdge, HDR.spark * 0.65, 1,
              0.024, 0.01, 12, 3.2, h0, 0, 0.028, 0,
            );
          }
        }
      }
    }
    flashCanInst.count = flUsed;
    flashCanInst.visible = flUsed > 0;
    if (flUsed > 0) flashCanInst.instanceMatrix.needsUpdate = true;
    smokeCanInst.count = smCanUsed;
    smokeCanInst.visible = smCanUsed > 0;
    if (smCanUsed > 0) smokeCanInst.instanceMatrix.needsUpdate = true;
    heCanInst.count = heUsed;
    heCanInst.visible = heUsed > 0;
    if (heUsed > 0) heCanInst.instanceMatrix.needsUpdate = true;

    // Resolve armed bomb site coords before per-agent death check so detonation kills know blast origin
    const armed = frame.armed_site === 1 ? 1 : frame.armed_site === 2 ? 2 : frame.site_a_armed ? 1 : frame.site_b_armed ? 2 : 0;
    const done = Boolean(frame.done);
    if (armed) {
      const site = armed === 1 ? frame.site_a : frame.site_b;
      if (site) {
        bombSiteX = site[0];
        bombSiteZ = site[1];
        bombKnown = true;
      }
    }

    // ---- Per-agent transitions (frame data, so scrub playback gets them too) ----
    const fEventsPerAg = frame.events || [];
    const fTracersPerAg = frame.tracers || [];
    const fDropsPerAg = frame.drops || [];
    claimedDrops.fill(0);
    curAgVis.fill(0);
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const id = ag.id ?? i;
      if (id < 0 || id >= 32) continue;
      const alive = ag.alive && !ag.downed ? 1 : 0;
      const blind = ag.blind_ticks || 0;
      const rawProg = ag.reload_frac ?? ag.reload_prog;
      const hasProg = Number.isFinite(rawProg);
      const reloadProg = hasProg ? clamp(rawProg, 0, 1) : 0;
      const reloading = (Boolean(ag.reloading) || reloadProg > 0.01) ? 1 : 0;
      const visAg = isVisibleInView(ag.x, ag.y, ag.team, ag);
      curAgVis[id] = visAg ? 1 : 0;
      const rawAg = rawById[id] || ag;
      const rawVisAg = rawAg === ag
        ? visAg
        : (Number.isFinite(rawAg.x) && Number.isFinite(rawAg.y) && isVisibleInView(rawAg.x, rawAg.y, rawAg.team, rawAg));
      const bothVisAg = visAg && rawVisAg;
      const rawArmor = Number.isFinite(rawAg.armor) ? rawAg.armor : 0;
      const rawShieldHp = Number.isFinite(rawAg.shield_hp) ? rawAg.shield_hp : 0;
      if (ctx.newTick && smallStep && step > 0) {
        // Wounded operator bleeding trail: badly injured operators (< 38% HP) leave small passive drips
        if (alive && visAg && Number.isFinite(prevX[id]) && Number.isFinite(prevY[id])) {
          const maxHp = ag.max_hp || 100;
          const hpFrac = (ag.hp || 0) / Math.max(1, maxHp);
          if (hpFrac > 0 && hpFrac < 0.38) {
            const moved = Math.hypot(ag.x - prevX[id], ag.y - prevY[id]);
            if (moved > 0.02 && moved < 2.2) {
              bleedAcc[id] += moved;
              const severity = clamp((0.38 - hpFrac) / 0.28, 0.2, 1);
              if (bleedAcc[id] >= 1.65 - severity * 0.60) {
                bleedAcc[id] = 0;
                const moveAng = Math.atan2(ag.y - prevY[id], ag.x - prevX[id]);
                const sh = bloodHash01(ag.x, ag.y, id * 29 + curTick);
                addBloodDecal(sh > 0.45 ? 5 : 6, ag.x - Math.cos(moveAng) * 0.16, 0.042, ag.y - Math.sin(moveAng) * 0.16,
                  0.04 + severity * 0.05, moveAng, sh, 0.35 + severity * 0.28, 0.45);
              }
            }
          } else {
            bleedAcc[id] = 0;
          }
        }
        // Surviving helmet-dink strip: helmet pops off alive operator with silver rim sparks & star glint (no K_GLOW).
        if (prevHelmet[id] === 1 && !ag.has_helmet && alive === 1 && visAg) {
          let hitAng = (ag.aim || 0) + Math.PI;
          let bestD2 = 1.6 * 1.6;
          for (let k = 0; k < fTracersPerAg.length; k++) {
            const tr = fTracersPerAg[k];
            if (!tr || !Number.isFinite(tr.x1) || !Number.isFinite(tr.y1)) continue;
            const d2 = (tr.x1 - ag.x) * (tr.x1 - ag.x) + (tr.y1 - ag.y) * (tr.y1 - ag.y);
            if (d2 < bestD2) {
              bestD2 = d2;
              if (Number.isFinite(tr.x0) && Number.isFinite(tr.y0) && Math.hypot(tr.x1 - tr.x0, tr.y1 - tr.y0) > 1e-4) {
                hitAng = Math.atan2(tr.y1 - tr.y0, tr.x1 - tr.x0);
              }
            }
          }
          const dinkY = ag.prone ? 0.34 : ag.crouched ? 1.08 : 1.56;
          const dinkSeed = (Math.imul(id + 1, 0x9e3779b1) ^ Math.imul(curTick + 7, 0x85ebca6b) ^ Math.imul(Math.round(ag.x * 4) | 0, 0xc2b2ae35)) >>> 0;
          if (!helmetDinkedThisTick[id]) {
            emit(layerAdd, K_STAR, ag.x, dinkY, ag.y, 0, 0, 0, 0.09, C.silver, HDR.spark, 1, 0.12, 0.42, 0, 0, bloodHash01(ag.x, ag.y, dinkSeed), 0, 4, 0);
            detSparks(ag.x, dinkY, ag.y, Math.cos(hitAng), Math.sin(hitAng), n(5), C.silver, C.objective, HDR.spark, 6.0, 0, dinkSeed + 17);
          }
          spawnPoppedHelmet(ag.x, dinkY, ag.y, ag.x, ag.y, ag.team || 0, ag.role, hitAng, 'dink', dinkSeed);
        }
        // Armor shatter fallback (HE / melee / non-tracer armor break): deduplicated via armorBrokenThisTick.
        if (alive && bothVisAg && prevArmor[id] > 0.5 && rawArmor <= 0.5 && !armorBrokenThisTick[id]) {
          armorBrokenThisTick[id] = 1;
          const aim = ag.aim || 0;
          const shY = ag.prone ? 0.28 : ag.crouched ? 0.72 : 1.08;
          const shSeed = (Math.imul(id + 1, 0x9e3779b1) ^ Math.imul(curTick + 19, 0x85ebca6b) ^ Math.imul(Math.round(ag.x * 4) | 0, 0xc2b2ae35)) >>> 0;
          spawnArmorShatter(ag.x, shY, ag.y, -Math.cos(aim), -Math.sin(aim), 1, 0, shSeed);
        }
        // Ballistic shield shatter (polycarbonate guard-break burst at shield front).
        if (alive && bothVisAg && prevShieldHp[id] > 0.5 && rawShieldHp <= 0.5) {
          const aim = ag.aim || 0;
          const ca = Math.cos(aim);
          const sa = Math.sin(aim);
          const sx = ag.x + ca * 0.45;
          const sy = ag.prone ? 0.32 : ag.crouched ? 0.74 : 1.05;
          const sz = ag.y + sa * 0.45;
          const shSeed = (Math.imul(id + 3, 0x9e3779b1) ^ Math.imul(curTick + 31, 0x85ebca6b) ^ Math.imul(Math.round(ag.x * 4) | 0, 0xc2b2ae35)) >>> 0;
          emit(layerAdd, K_STAR, sx, sy, sz, 0, 0, 0, 0.13, C.shield, HDR.spark * 1.1, 1, 0.20, 0.72, 0, 0, bloodHash01(sx, sz, shSeed + 91), 0, 6, 0);
          detChips(sx, sy, sz, ca, sa, n(8), C.shield, 0.95, 0.032, 0.068, 1.8, 6.4, 3.8, 0, shSeed + 101);
          detChips(sx, sy, sz, ca, sa, n(4), C.soot, 0.85, 0.028, 0.055, 1.5, 5.0, 3.5, 0, shSeed + 113);
          detSparks(sx, sy, sz, ca, sa, n(8), C.shield, C.fireCore, HDR.spark, 8.0, 0, shSeed + 127);
          detDust(sx, sy, sz, ca, sa, n(2), C.concreteDust, 0.55, 0.45, 0.16, 0.65, 0.72, 0, shSeed + 139);
          addDetDecal(2, sx, 0.041, sz, 0.62, C.shield, 0.55, 0.72, shSeed + 149);
        }
        if (prevAlive[id] === 1 && alive === 0 && visAg) {
          // operators.js already decided how this corpse died (and only for a death seen live):
          // trust it. classifyDeathKill falls back cleanly when running standalone.
          const cInfo = getCorpseInfo ? getCorpseInfo(id) : null;
          const cls = classifyDeathKill(
            ag, cInfo, fEventsPerAg, fTracersPerAg,
            heBlastXZ, tickHeBlastCount, prevHelmet[id], prevWeapon[id],
          );
          if (victimOwnedHit[id]) {
            simEmitDepth++;
            try {
              spawnDeathImpactVfx(ag, cls, cInfo, victimImpactDelay[id] > 0 ? victimImpactDelay[id] : 0);
            } finally {
              simEmitDepth--;
            }
          } else {
            spawnDeathImpactVfx(ag, cls, cInfo, victimImpactDelay[id] > 0 ? victimImpactDelay[id] : 0);
          }

          // Zero-duplicate weapon-clatter detach: if a newly spawned pickable primary drop matches
          // this victim on this tile, animate dropPool clatter-in instead of spawning a second mesh.
          if (cls.heldWeapon >= 0 && cls.heldWeapon <= 4) {
            let matchIdx = -1;
            let bestDist = 0.55;
            const nDr = Math.min(fDropsPerAg.length, MAX_DROPS);
            for (let d = 0; d < nDr; d++) {
              if (claimedDrops[d]) continue;
              const dr = fDropsPerAg[d];
              if (!dr || !Number.isFinite(dr.x) || !Number.isFinite(dr.y)) continue;
              if (hasPrevDrop(normDropId(dr), normDropQx(dr), normDropQy(dr), normDropW(dr))) continue;
              const dist = Math.hypot(dr.x - ag.x, dr.y - ag.y);
              if (dist > bestDist) continue;
              if (dr.weapon === cls.heldWeapon) {
                bestDist = dist;
                matchIdx = d;
              }
            }
            if (matchIdx < 0 && cls.heldWeapon <= 2) {
              bestDist = 0.55;
              for (let d = 0; d < nDr; d++) {
                if (claimedDrops[d]) continue;
                const dr = fDropsPerAg[d];
                if (!dr || !Number.isFinite(dr.x) || !Number.isFinite(dr.y)) continue;
                if (hasPrevDrop(normDropId(dr), normDropQx(dr), normDropQy(dr), normDropW(dr))) continue;
                if (dr.weapon !== 0 && dr.weapon !== 1 && dr.weapon !== 2) continue;
                const dist = Math.hypot(dr.x - ag.x, dr.y - ag.y);
                if (dist <= bestDist) {
                  bestDist = dist;
                  matchIdx = d;
                }
              }
            }
            if (matchIdx >= 0) {
              claimedDrops[matchIdx] = 1;
              registerDropArrival(fDropsPerAg[matchIdx], ag, cls, cInfo);
            } else {
              spawnClatterWeapon(ag, cls, cInfo);
            }
          }

          // Lethal helmet pop (suppressed automatically on HE decapitation where dMask & 1 !== 0).
          if (cls.popHelmet) {
            const haveInfo = Boolean(cInfo && cInfo.active);
            const hx = (haveInfo && Number.isFinite(cInfo.headX)) ? cInfo.headX : ag.x;
            const hy = (haveInfo && Number.isFinite(cInfo.headY)) ? cInfo.headY : (ag.prone ? 0.34 : ag.crouched ? 1.08 : 1.56);
            const hz = (haveInfo && Number.isFinite(cInfo.headZ)) ? cInfo.headZ : ag.y;
            spawnPoppedHelmet(hx, hy, hz, ag.x, ag.y, ag.team || 0, ag.role, cls.fallAng, cls.killClass, cls.seed);
          }
        }
        if (alive && visAg) {
          const effPrevBlind = prevBlind[id] < 0 ? blind : prevBlind[id];
          const daze = computeBlindDazeState(effPrevBlind, blind, curTick, id, _blindDaze);
          if (daze.onset || daze.ongoing) {
            const headY = ag.prone ? 0.36 : ag.crouched ? 1.12 : 1.58;
            if (daze.onset) {
              const blindSeed = (
                Math.imul((id + 5) | 0, 0x9e3779b1) ^
                Math.imul((curTick + 11) | 0, 0x85ebca6b) ^
                Math.imul(Math.round(ag.x * 8) | 0, 0xc2b2ae35)
              ) >>> 0;
              emit(
                layerAdd, K_STAR,
                ag.x, headY, ag.y,
                0, 0, 0,
                0.26, C.white, HDR.spark * daze.intensity, 1, 0.16, 0.68, 0, 0,
                bloodHash01(ag.x, ag.y, blindSeed + 3), 2.0, 6, 0,
              );
              ring(ag.x, 0.09, ag.y, C.shield, 1.35 * daze.intensity, 0.82 * daze.intensity, 0.18, 1.05, 0.24, 0.075, 0);
              detSparks(ag.x, headY, ag.y, 0, 0, Math.max(1, Math.round(n(4) * daze.intensity)), C.white, C.shield, HDR.spark * 0.85 * daze.intensity, 4.2, 0, blindSeed + 7);
            } else {
              const ox = ag.x + Math.cos(daze.orbitAngle) * 0.24;
              const oz = ag.y + Math.sin(daze.orbitAngle) * 0.24;
              emit(
                layerAdd, K_STAR,
                ox, headY + 0.14, oz,
                0, 0, 0,
                0.22, (curTick & 1) ? C.white : C.shield, HDR.spark * 0.75 * daze.intensity, 1,
                0.08, 0.21, 0, 0,
                bloodHash01(ox, oz, (curTick | 0) * 13 + id * 7), 1.6, 4, 0,
              );
            }
          }
        }
        const magRes = shouldDropSpentMag(
          ag.weapon,
          alive === 1,
          visAg,
          reloading === 1,
          hasProg,
          reloadProg,
          prevReload[id],
          prevReloadProg[id],
          magDropped[id] === 1,
        );
        if (magRes.resetDropped) magDropped[id] = 0;
        if (magRes.drop) {
          spawnSpentMag(ag.x, ag.y, ag.aim || 0, ag.weapon, Boolean(ag.crouched), Boolean(ag.prone), ag.team === 1 ? 1 : 0);
          magDropped[id] = 1;
        }
        if (alive && visAg) evadeFx(ag, id);
      }
      prevAlive[id] = alive;
      prevHp[id] = (rawAg.hp || 0) + rawArmor;
      prevArmor[id] = alive ? (bothVisAg ? rawArmor : -1) : 0;
      prevShieldHp[id] = alive ? (bothVisAg ? rawShieldHp : -1) : 0;
      prevHelmet[id] = alive ? (ag.has_helmet ? 1 : 0) : 0;
      prevWeapon[id] = (alive && validWeaponId(ag.weapon) >= 0) ? ag.weapon : -1;
      const shown = alive && !ag.downed && visAg;
      prevX[id] = shown ? ag.x : NaN;
      prevY[id] = shown ? ag.y : NaN;
      prevBlind[id] = alive ? (visAg ? blind : -1) : 0;
      prevReload[id] = reloading;
      prevReloadProg[id] = reloading ? reloadProg : 0;
      prevEvT[id] = alive ? (ag.evade_ticks | 0) : 0;
      prevEvK[id] = alive ? (ag.evade_kind | 0) : 0;
    }

    // ---- Spent magazine, shotgun hull, brass casing, door-breach plank, gib & clatter/helmet physics ----
    // Debris and body parts run on simulator time: each sim tick adds its span to a budget spent at
    // the measured playback rate, so slow motion stays smooth and a paused match freezes them cleanly.
    // During an unpaused round-end hold (done && !paused), ticks stop arriving for 1.6-2.2 s: keep
    // stepping in-flight death props/gibs so clatter weapons and popped helmets settle cleanly.
    if (ctx.newTick && smallStep && step > 0) {
      if (gibTickWall < 0) {
        gibRate = 1;
      } else {
        const wallGap = now - gibTickWall;
        if (wallGap > 1e-3 && wallGap < 0.65) gibRate = clamp(tickSpan / wallGap, 0.15, 4);
        else gibRate = 1;
      }
      gibTickWall = now;
      gibBudget = Math.min(0.25, gibBudget + tickSpan);
    }
    const vfxPaused = ctx.paused === true || Boolean(frame && frame.paused);
    let simPhysStep = Math.min(gibBudget, gibDt * gibRate);
    gibBudget -= simPhysStep;
    if (done && !vfxPaused) {
      const settleStep = gibDt * clamp(gibRate, 0.35, 2.0);
      if (simPhysStep < settleStep) simPhysStep = settleStep;
    }
    stepDebrisPool(magState, MAX_MAGS, spentMagInst, simPhysStep, 0.048, 14, 0.32, 0, 0.8);
    stepDebrisPool(hullState, MAX_HULLS, shotgunHullInst, simPhysStep, 0.048, 15, 0.38, Math.PI * 0.5, 0.7);
    stepDebrisPool(brassCasingState, maxCasings, brassCasingInst, simPhysStep, 0.046, 16, 0.42, Math.PI * 0.5, 0.65);
    stepDebrisPool(plankState, MAX_PLANKS, doorPlankInst, simPhysStep, 0.032, 16, 0.34, 0, 0.9);
    const allowGibTrails = simPhysStep > 0 && curKey >= decalHighKey;
    for (let p = 0; p < allGibPools.length; p++) {
      stepGibPool(allGibPools[p], simPhysStep, allowGibTrails);
    }
    if (simPhysStep > 0) {
      for (let i = 0; i < MAX_DROPS; i++) {
        if (dropArrivals[i].active) dropArrivals[i].age += simPhysStep;
      }
    }
    stepClatterWeapons(simPhysStep);
    if (useFarClatterGeoms) {
      const clatterBank = isOverviewLod() ? deps.farClatterWeaponGeomsByTeam : deps.clatterWeaponGeomsByTeam;
      for (let i = 0; i < MAX_CLATTER_WEAPONS; i++) {
        const s = clatterWeaponPool[i];
        if (!s.active) continue;
        const wantG = clatterBank[s.team || 0][s.weapon];
        if (s.mesh.geometry !== wantG) s.mesh.geometry = wantG;
      }
    }
    stepPoppedHelmets(simPhysStep);

    // ---- Bomb & Objective drama ----
    // Absent plant_fuse_ticks indicates a pre-#115 recording (legacy 240t fuse);
    // all live and newly recorded frames carry plant_fuse_ticks explicitly.
    const fuseTotal = (Number.isFinite(frame.plant_fuse_ticks) && frame.plant_fuse_ticks > 0)
      ? frame.plant_fuse_ticks
      : LEGACY_FUSE_TICKS;
    computeObjectiveVfxPlan(
      prevArmed, armed, frame.fuse_remaining || 0, fuseTotal,
      frame.site_a_prog || 0, frame.site_b_prog || 0, frame.defuse_prog || 0,
      done, prevDone, frame.win_reason || 0, curTick, smallStep, _objPlan,
    );

    // Planting VFX: strict FOW (Blue honest view never sees Red plant unless site is visible;
    // when site_a_prog <= 0.01 && site_b_prog <= 0.01, plantSite === 0 so zero FOW queries run).
    if (ctx.newTick && step > 0 && _objPlan.plantSite > 0) {
      const pSite = _objPlan.plantSite === 1 ? frame.site_a : frame.site_b;
      if (pSite && pSite.length >= 2) {
        const sx = pSite[0];
        const sz = pSite[1];
        const sR = (Number.isFinite(pSite[2]) && pSite[2] > 0) ? pSite[2] : 5.0;
        const blueCanSee = honestTeam !== 1 || isVisibleInView(sx, sz, -1);
        if (blueCanSee) {
          let ax = sx;
          let ay = 0.44;
          let az = sz;
          let bestD2 = sR * sR;
          for (let i = 0; i < nAgents; i++) {
            const ag = agents[i];
            if (!ag || !ag.alive || ag.downed || ag.team !== 0) continue;
            const dx = ag.x - sx;
            const dz = ag.y - sz;
            const d2 = dx * dx + dz * dz;
            if (d2 > bestD2) continue;
            if (!isVisibleInView(ag.x, ag.y, 0, ag)) continue;
            bestD2 = d2;
            const aim = ag.aim || 0;
            ax = ag.x + Math.cos(aim) * 0.36;
            ay = 0.50;
            az = ag.y + Math.sin(aim) * 0.36;
          }
          const p = _objPlan.plantProg;
          const pSeed = (
            Math.imul((_objPlan.plantSite + 3) | 0, 0x9e3779b1) ^
            Math.imul((curTick + 7) | 0, 0x85ebca6b) ^
            Math.imul(Math.round(ax * 8) | 0, 0xc2b2ae35)
          ) >>> 0;
          if (_objPlan.plantStrobe) {
            emit(layerAdd, K_GLOW, ax, ay, az, 0, 0, 0, 0.11, C.objectiveHot, HDR.objective * (0.50 + 0.40 * p), 1, 0.08, 0.20, 0, 0, bloodHash01(ax, az, pSeed + 1), 0, 0, 0);
            emit(layerAdd, K_POOL, ax, 0.045, az, 0, 0, 0, 0.14, C.objective, 0.10 + 0.08 * p, 1, 0.55, 0.95, 0, 0, 0, 0, 0, 0);
          }
          if (_objPlan.plantSpark) {
            detSparks(ax, ay, az, 0, 0, n(2), C.objectiveHot, C.objective, HDR.spark * 0.60, 2.2, 0, pSeed + 11);
          }
          if (_objPlan.plantRing) {
            ring(ax, 0.07, az, C.objective, 0.95, 0.55, 0.20, 0.80 + 0.35 * p, 0.26, 0.045, 0);
          }
        }
      }
    }

    // Arming lock-in burst (global once bomb transitions 0 -> armed)
    if (ctx.newTick && step > 0 && _objPlan.armLockIn && bombKnown) {
      const armSeed = (
        Math.imul((armed + 11) | 0, 0x9e3779b1) ^
        Math.imul((curTick + 13) | 0, 0x85ebca6b) ^
        Math.imul(Math.round(bombSiteX * 8) | 0, 0xc2b2ae35)
      ) >>> 0;
      emit(layerAdd, K_STAR, bombSiteX, 0.46, bombSiteZ, 0, 0, 0, 0.22, C.objectiveHot, HDR.objective * 1.25, 1, 0.22, 0.78, 0, 0, bloodHash01(bombSiteX, bombSiteZ, armSeed + 3), 1.4, 6, 0);
      emit(layerAdd, K_GLOW, bombSiteX, 0.46, bombSiteZ, 0, 0, 0, 0.24, C.crimson, HDR.objective * 0.95, 1, 0.20, 0.72, 0, 0, bloodHash01(bombSiteZ, bombSiteX, armSeed + 7), 0, 0, 0);
      ring(bombSiteX, 0.08, bombSiteZ, C.crimson, 1.35, 0.82, 0.22, 2.4, 0.26, 0.055, 0);
      ring(bombSiteX, 0.08, bombSiteZ, C.objective, 1.10, 0.65, 0.32, 3.4, 0.38, 0.05, 0.045);
      detSparks(bombSiteX, 0.46, bombSiteZ, 0, 0, n(6), C.objectiveHot, C.crimson, HDR.spark * 0.85, 4.0, 0, armSeed + 19);
    }

    if (armed && !done && bombKnown) {
      const urgency = _objPlan.urgency;
      const fuse = 1 - urgency;
      // Beep period shrinks from 1 s to 0.11 s as the fuse burns down; sim-time paced (pause-frozen).
      const period = 0.11 + 0.9 * fuse * fuse;
      bombPhase += (ctx.newTick && smallStep && step > 0) ? (step / TICKS_PER_SEC) / period : 0;
      if (bombPhase >= 1) {
        bombPhase = 0;
        const beepSeed = (Math.imul((armed + 5) | 0, 0x9e3779b1) ^ Math.imul((curTick + 17) | 0, 0x85ebca6b)) >>> 0;
        bombBeep(bombSiteX, bombSiteZ, urgency, _objPlan.critical, beepSeed);
      }
      // Defuse sparks. The planters' honest view (team 0) must not learn of a defuse at a site
      // it cannot see: same rule and same query as the kit and progress arc in diorama3d.js.
      // The defenders always see their own defuse. (The armed beep above is global on purpose.)
      const defuse = frame.defuse_prog || 0;
      const defuseShown = defuse > 0 && !(honestTeam === 0 && !isVisibleInView(bombSiteX, bombSiteZ, -1));
      if (!defuseShown || !smallStep) {
        defuseAcc = 0; // hidden, stopped or a replay jump: nothing is owed when it shows again
      } else if (ctx.newTick && step > 0) {
        // Paced by simulator time, not the wall clock, so a paused match spawns nothing.
        const simDt = step / TICKS_PER_SEC;
        defuseAcc += simDt * (14 + 30 * defuse);
        // After a one-tick step the accumulator holds at most 3.2 (2.2 new, under 1 carried), so a
        // cap of 3 changes nothing at normal speed; a step of several ticks (fast playback) is cut there.
        let spawned = 0;
        while (defuseAcc >= 1 && spawned < 3) {
          defuseAcc -= 1;
          spawned++;
          sparks(bombSiteX + rnd(-0.15, 0.15), 0.5, bombSiteZ + rnd(-0.15, 0.15), 0, 0, 1, C.fireCore, C.shield, HDR.spark, 3.5, 0);
        }
        if (defuseAcc >= 1) defuseAcc = 0;
        if (Math.random() < simDt * 6) {
          emit(layerAdd, K_GLOW, bombSiteX, 0.5, bombSiteZ, 0, 0, 0, 0.08, C.shield, HDR.spark, 1, 0.12, 0.3, 0, 0, 0, 0, 0, 0);
        }
      }
      // Active-defuser wire-cut micro-arcs: only when a visible living Blue defuser is present at the site.
      if (defuseShown && _objPlan.defuseWireTick && ctx.newTick && step > 0 && nAgents > 0) {
        const armedSite = armed === 1 ? frame.site_a : frame.site_b;
        const armedR = (armedSite && Number.isFinite(armedSite[2]) && armedSite[2] > 0) ? armedSite[2] : 5.0;
        let defuser = null;
        let bestD2 = armedR * armedR;
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag || !ag.alive || ag.downed || ag.team !== 1) continue;
          const dx = ag.x - bombSiteX;
          const dz = ag.y - bombSiteZ;
          const d2 = dx * dx + dz * dz;
          if (d2 > bestD2) continue;
          if (!isVisibleInView(ag.x, ag.y, 1, ag)) continue;
          bestD2 = d2;
          defuser = ag;
        }
        if (defuser) {
          const aim = defuser.aim || 0;
          const hx = defuser.x + Math.cos(aim) * 0.36;
          const hz = defuser.y + Math.sin(aim) * 0.36;
          let bx = bombSiteX - hx;
          const by = 0.42 - 0.50;
          let bz = bombSiteZ - hz;
          let arcLen = Math.hypot(bx, by, bz);
          if (arcLen < 0.06) {
            bx = Math.cos(aim) * 0.25;
            bz = Math.sin(aim) * 0.25;
            arcLen = Math.hypot(bx, by, bz);
          }
          const wireSeed = (
            Math.imul(((defuser.id ?? 0) + 7) | 0, 0x9e3779b1) ^
            Math.imul((curTick + 23) | 0, 0x85ebca6b)
          ) >>> 0;
          emit(layerAdd, K_BEAM, hx, 0.50, hz, bx, by, bz, 0.09, C.shield, HDR.spark * 0.80, 1, 0.04, 0, 0.03, 0, 0, 0, Math.max(0.45, arcLen), 0);
          emit(layerAdd, K_GLOW, hx, 0.50, hz, 0, 0, 0, 0.08, C.white, HDR.spark * 0.85, 1, 0.08, 0.18, 0, 0, bloodHash01(hx, hz, wireSeed + 3), 0, 0, 0);
          detSparks(hx, 0.50, hz, 0, 0, n(2), C.white, C.shield, HDR.spark * 0.75, 2.4, 0, wireSeed + 11);
        }
      }
    } else {
      bombPhase = 0.999; // first beep fires on the frame the bomb is armed
      defuseAcc = 0;
    }
    if (done && !prevDone && smallStep && prevTick >= 0 && frame.win_reason === 3 && bombKnown) {
      detonation(bombSiteX, bombSiteZ);
    }
    // Disarm completion burst (global when bomb is defused, win_reason === 4, or disarmed mid-round)
    if (ctx.newTick && step > 0 && _objPlan.disarmBurst && bombKnown) {
      const disSeed = (
        Math.imul((prevArmed + 13) | 0, 0x9e3779b1) ^
        Math.imul((curTick + 29) | 0, 0x85ebca6b) ^
        Math.imul(Math.round(bombSiteX * 8) | 0, 0xc2b2ae35)
      ) >>> 0;
      emit(layerAdd, K_STAR, bombSiteX, 0.48, bombSiteZ, 0, 0, 0, 0.26, C.white, HDR.spark * 1.15, 1, 0.24, 1.05, 0, 0, bloodHash01(bombSiteX, bombSiteZ, disSeed + 3), 1.2, 6, 0);
      emit(layerAdd, K_GLOW, bombSiteX, 0.48, bombSiteZ, 0, 0, 0, 0.36, C.heal, HDR.teamGlow * 1.1, 1, 0.22, 0.85, 0, 0, bloodHash01(bombSiteZ, bombSiteX, disSeed + 7), 0, 0, 0);
      emit(layerAdd, K_POOL, bombSiteX, 0.045, bombSiteZ, 0, 0, 0, 0.42, C.shield, 0.30, 1, 1.2, 2.0, 0, 0, 0, 0, 0, 0);
      ring(bombSiteX, 0.08, bombSiteZ, C.shield, 1.35, 0.85, 0.24, 2.8, 0.36, 0.055, 0);
      ring(bombSiteX, 0.08, bombSiteZ, C.heal, 1.15, 0.70, 0.38, 4.0, 0.50, 0.05, 0.05);
      detDust(bombSiteX, 0.46, bombSiteZ, 0, 0, n(5), C.powder, 0.72, 0.38, 0.16, 0.65, 0.62, 0.02, disSeed + 17);
      detSparks(bombSiteX, 0.48, bombSiteZ, 0, 0, n(8), C.shield, C.heal, HDR.spark * 0.85, 4.2, 0, disSeed + 31);
    }
    if (!armed && !done) bombKnown = false;
    prevDone = done;
    if (ctx.newTick || !smallStep || prevArmed < 0) prevArmed = armed;

    if (blasts) blasts.step(now);
    const gunStepDt = (!vfxPaused && Number.isFinite(simPhysStep) && simPhysStep > 0) ? simPhysStep : 0;
    gunfire.step(gunStepDt);
    const simShiftDt = simWallDt - gunStepDt;
    shiftSimTrack(simTrackAdd, simShiftDt);
    shiftSimTrack(simTrackAlpha, simShiftDt);

    // ---- Smoke ----
    updateSmoke(
      frame, dt, honestTeam >= 0, vfxPaused,
      Boolean(ctx.newTick && smallStep && step > 0),
      smallStep, tickGap, ctx.newTick ? step : 0,
    );

    // ---- Heal tethers & field-medic triage ----
    if (!smallStep) {
      prevHealTarget.fill(-1);
      prevRawHp.fill(-1);
    }
    const emitHealCompletion = (hId, ptId) => {
      if (!smallStep || step <= 0 || ptId < 0 || ptId >= 32) return;
      const pt = ctx.agentById[ptId];
      if (!pt || !pt.alive || pt.downed) return;
      if (!isVisibleInView(pt.x, pt.y, pt.team, pt)) return;
      const ptHp = Number.isFinite(pt.hp) ? pt.hp : 0;
      const ptMaxHp = (Number.isFinite(pt.max_hp) && pt.max_hp > 0) ? pt.max_hp : 100;
      computeHealTriagePlan(
        hId, ptId, false, ptId, ptHp, prevRawHp[ptId], ptMaxHp,
        curTick, step, smallStep, ctx.newTick, _healPlan,
      );
      if (!_healPlan.completionBurst) return;
      const cSeed = (
        Math.imul((hId + 5) | 0, 0x9e3779b1) ^
        Math.imul((ptId + 11) | 0, 0x85ebca6b) ^
        Math.imul((curTick + 3) | 0, 0xc2b2ae35)
      ) >>> 0;
      ring(pt.x, 0.07, pt.y, C.heal, 1.15, 0.72, 0.32, 1.35, 0.34, 0.05, 0);
      emit(layerAdd, K_STAR, pt.x, 0.92, pt.y, 0, 0, 0, 0.18, C.white, HDR.teamGlow * 1.15, 1, 0.09, 0.30, 0, 0, bloodHash01(pt.x, pt.y, cSeed + 1), 1.4, 4, 0);
      const nMotes = n(3);
      for (let k = 0; k < nMotes; k++) {
        const h0 = bloodHash01(pt.x, pt.y, cSeed + k * 19 + 5);
        const h1 = bloodHash01(pt.y, pt.x, cSeed + k * 23 + 9);
        const ang = (k / Math.max(1, nMotes)) * 6.2832 + h0 * 1.1;
        const rad = 0.22 + h1 * 0.24;
        emit(
          layerAdd, K_GLOW,
          pt.x + Math.cos(ang) * rad, 0.72 + h0 * 0.20, pt.y + Math.sin(ang) * rad,
          Math.cos(ang) * 0.35, 0.85 + h1 * 0.45, Math.sin(ang) * 0.35,
          0.32, C.heal, HDR.teamGlow * 1.05, 1, 0.065, 0.025, 0, 1.2, h0, 0, 0, 0,
        );
      }
    };
    activeHealNow.fill(0);
    let healUsed = 0;
    for (let i = 0; i < nAgents && healUsed < MAX_HEAL_TETHERS; i++) {
      const healer = agents[i];
      const hId = healer.id ?? i;
      const tId = healer.healing_target ?? -1;
      if (!healer.alive || healer.downed || hId < 0 || hId >= 32 || tId < 0 || tId >= 32) continue;
      const target = ctx.agentById[tId];
      if (!target || !target.alive || target.downed) continue;
      const healerVis = isVisibleInView(healer.x, healer.y, healer.team, healer);
      const targetVis = isVisibleInView(target.x, target.y, target.team, target);
      if (!targetVis) continue;
      const dx = target.x - healer.x;
      const dz = target.y - healer.y;
      const len = Math.hypot(dx, dz);
      if (len < 0.05) continue;
      const slot = healPool[healUsed++];
      const pulse = 0.65 + 0.35 * Math.sin(ctx.nowSec * 12);
      if (healerVis && targetVis) {
        slot.beam.position.set((healer.x + target.x) * 0.5, 0.95, (healer.y + target.y) * 0.5);
        _v0.set(dx / len, 0, dz / len);
        _q0.setFromUnitVectors(_xAxis, _v0);
        slot.beam.quaternion.copy(_q0);
        slot.beam.scale.set(len, 0.44 + 0.12 * pulse, 0.44 + 0.12 * pulse);
        slot.uColor.value.copy(healColor).multiplyScalar(0.48 * pulse);
        slot.beam.visible = true;
      } else {
        slot.beam.visible = false;
      }
      slot.ring.position.set(target.x, 0.06, target.y);
      slot.ring.scale.set(1.0 + 0.10 * pulse, 1.0 + 0.10 * pulse, 1);
      slot.ringMat.opacity = 0.52;
      slot.ringMat.color.copy(healColor).multiplyScalar(0.38 * pulse);
      slot.ring.visible = true;
      activeHealNow[hId] = 1;
      const tHp = Number.isFinite(target.hp) ? target.hp : 0;
      const tMaxHp = (Number.isFinite(target.max_hp) && target.max_hp > 0) ? target.max_hp : 100;
      computeHealTriagePlan(
        hId, tId, true, prevHealTarget[hId], tHp, prevRawHp[tId], tMaxHp,
        curTick, step, smallStep, ctx.newTick, _healPlan,
      );
      if (_healPlan.emitMotes > 0 && healerVis && targetVis) {
        const travel = 0.40;
        const vy = 0.25 + (_healPlan.motePhase - 0.5) * 0.25;
        emit(
          layerAdd, K_GLOW,
          healer.x, 0.95, healer.y,
          dx / travel, vy, dz / travel,
          travel, C.heal, HDR.teamGlow * 1.15, 1, 0.075, 0.032, 0, 0, _healPlan.motePhase, 0, 0, 0,
        );
      }
      if (_healPlan.hpGainPulse && targetVis) {
        emit(
          layerAdd, K_GLOW,
          target.x, 0.85, target.y,
          0, 1.0, 0,
          0.26, C.heal, HDR.teamGlow * 1.0, 1, 0.06, 0.13, 0, 0, _healPlan.motePhase, 0, 0, 0,
        );
      }
      if (ctx.newTick) {
        if (prevHealTarget[hId] >= 0 && prevHealTarget[hId] !== tId) {
          emitHealCompletion(hId, prevHealTarget[hId]);
        }
        prevHealTarget[hId] = tId;
      }
    }
    for (let i = healUsed; i < MAX_HEAL_TETHERS; i++) {
      healPool[i].beam.visible = false;
      healPool[i].ring.visible = false;
    }
    if (ctx.newTick) {
      for (let hId = 0; hId < 32; hId++) {
        if (activeHealNow[hId]) continue;
        const ptId = prevHealTarget[hId];
        if (ptId < 0) continue;
        prevHealTarget[hId] = -1;
        emitHealCompletion(hId, ptId);
      }
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        const id = ag.id ?? i;
        if (id < 0 || id >= 32) continue;
        prevRawHp[id] = (ag.alive && !ag.downed && curAgVis[id])
          ? (Number.isFinite(ag.hp) ? ag.hp : 0)
          : -1;
      }
    }

    // ---- Weapon drops (with zero-duplicate clatter-in arrival handoff) ----
    const drops = frame.drops || [];
    let dropUsed = 0;
    const dropTagH = clamp(16 * uPx.value, 0.62, 1.25);
    const dropTagW = dropTagH * 2.0;
    curDropCount = 0;
    for (let i = 0; i < drops.length && curDropCount < MAX_DROPS; i++) {
      const dr = drops[i];
      if (dr && Number.isFinite(dr.x) && Number.isFinite(dr.y)) {
        curDropId[curDropCount] = normDropId(dr);
        curDropQx[curDropCount] = normDropQx(dr);
        curDropQy[curDropCount] = normDropQy(dr);
        curDropW[curDropCount] = normDropW(dr);
        curDropCount++;
      }
    }
    const fadeDt = vfxPaused ? 0 : clamp(Number.isFinite(gibDt) ? gibDt : 0, 0, 0.25);
    const fadeBlend = fadeDt > 0 ? (1 - Math.exp(-DROP_TAG_FADE_RATE * fadeDt)) : 0;
    for (let i = 0; i < MAX_DROPS; i++) dropTagOcc[i].seen = false;
    for (let i = 0; i < drops.length && dropUsed < MAX_DROPS; i++) {
      const dr = drops[i];
      if (!dr || !Number.isFinite(dr.x) || !Number.isFinite(dr.y)) continue;
      // team -1 never matches the honest team, so honest views only show drops in sight
      if (!isVisibleInView(dr.x, dr.y, -1)) continue;
      const dIdx = dropUsed++;
      const slot = dropPool[dIdx];
      const wIdx = (dr.weapon === 0 || dr.weapon === 2) ? dr.weapon : 1;
      const pulse = 0.55 + 0.45 * Math.sin(ctx.nowSec * 5.0 + (dr.id ?? i) * 1.3);
      slot.root.visible = true;
      slot.root.position.set(dr.x, 0, dr.y);
      const hoverY = 0.24 + 0.04 * Math.sin(ctx.nowSec * 3.2 + i);
      const hoverRy = ctx.nowSec * 0.85 + i;
      const hoverRx = 0.09 * Math.sin(ctx.nowSec * 2.1 + i);
      const hoverRz = useDetailedDrops ? 0.20 : 0;

      const drId = normDropId(dr);
      const drQx = normDropQx(dr);
      const drQy = normDropQy(dr);
      const drW = normDropW(dr);
      const occSlot = getDropTagOccSlot(drId, drQx, drQy, drW);
      const targetOcc = computeDropTagTargetAlpha(dr.x, dr.y, agents, isVisibleInView);
      if (occSlot.isNew) {
        occSlot.alpha = vfxPaused ? targetOcc : 1;
        occSlot.isNew = false;
      } else if (fadeBlend > 0) {
        occSlot.alpha += (targetOcc - occSlot.alpha) * fadeBlend;
        if (Math.abs(occSlot.alpha - targetOcc) < 0.005) occSlot.alpha = targetOcc;
      }
      const arr = findDropArrival(drId, drQx, drQy, drW);
      if (useTeamDrops) {
        const storedT = dropTeamByKey.get(dropKeyOf(drId, drQx, drQy, drW));
        const tIdx = (storedT === 0 || storedT === 1) ? storedT : ((dr.team === 0 || dr.team === 1) ? dr.team : 1);
        const dropBank = (useFarDropGeoms && isOverviewLod()) ? deps.farDropWeaponGeomsByTeam : deps.dropWeaponGeomsByTeam;
        const wantG = dropBank[tIdx][wIdx];
        if (slot.meshes[wIdx].geometry !== wantG) slot.meshes[wIdx].geometry = wantG;
      }
      let cScale = 0.96 + 0.07 * pulse;
      let arrivalAlpha = 1;
      if (arr && arr.age < arr.settleT) {
        const restY = lyingFloorY(slot.meshes[wIdx].geometry, arr.restSign, dropScale);
        const t0 = clamp(arr.age / arr.landT, 0, 1);
        if (arr.age <= arr.landT) {
          const hx = smooth01(t0);
          const wx = arr.startX + (arr.endX - arr.startX) * hx;
          const wz = arr.startZ + (arr.endZ - arr.startZ) * hx;
          slot.wHolder.position.x = wx - dr.x;
          slot.wHolder.position.z = wz - dr.y;
          if (t0 < 0.62) {
            const u = t0 / 0.62;
            const arcY = arr.startY + (restY - arr.startY) * (u * u);
            slot.wHolder.position.y = Math.max(restY, arcY);
            slot.wHolder.rotation.x = arr.restSign * (Math.PI * 0.5) * u + arr.spinSign * Math.sin(u * Math.PI) * 1.15;
            slot.wHolder.rotation.y = arr.fallAng + arr.spinSign * u * 3.2;
            slot.wHolder.rotation.z = arr.spinSign * Math.sin(u * Math.PI) * 0.65;
          } else {
            if (!arr.bounced && simPhysStep > 0) {
              arr.bounced = true;
              emitClatterBounceVfx(wx, restY + 0.04, wz, arr.fiery, arr.seed + 701);
            }
            const u = clamp((t0 - 0.62) / 0.38, 0, 1);
            slot.wHolder.position.y = restY + 0.14 * Math.sin(Math.PI * u);
            slot.wHolder.rotation.x = arr.restSign * Math.PI * 0.5 + (1 - u) * 0.22 * arr.spinSign;
            slot.wHolder.rotation.y = arr.fallAng + arr.spinSign * (3.2 + 0.55 * u);
            slot.wHolder.rotation.z = 0;
          }
        } else {
          if (!arr.bounced && simPhysStep > 0) {
            arr.bounced = true;
            emitClatterBounceVfx(arr.endX, restY + 0.04, arr.endZ, arr.fiery, arr.seed + 701);
          }
          const blend = smooth01((arr.age - arr.landT) / Math.max(1e-4, arr.settleT - arr.landT));
          const restYaw = arr.fallAng + arr.spinSign * 3.75;
          slot.wHolder.position.set(0, restY + (hoverY - restY) * blend, 0);
          slot.wHolder.rotation.x = arr.restSign * Math.PI * 0.5 * (1 - blend) + hoverRx * blend;
          slot.wHolder.rotation.y = restYaw + (hoverRy - restYaw) * blend;
          slot.wHolder.rotation.z = hoverRz * blend;
        }
        const down = arr.landT * 0.66; // the marker and the name come once the weapon has hit the floor
        cScale *= smooth01((arr.age - down) / 0.24);
        arrivalAlpha = smooth01((arr.age - down - 0.04) / 0.24);
      } else {
        if (arr) arr.active = false;
        slot.wHolder.position.set(0, hoverY, 0);
        slot.wHolder.rotation.set(hoverRx, hoverRy, hoverRz);
      }
      slot.tagMat.opacity = arrivalAlpha * occSlot.alpha;

      _magDummy.position.set(dr.x, 0.055, dr.y);
      _magDummy.rotation.set(0, -ctx.nowSec * 0.35 + i * 0.7, 0);
      _magDummy.scale.set(cScale, 1, cScale);
      _magDummy.updateMatrix();
      dropCradleInst.setMatrixAt(dIdx, _magDummy.matrix);
      _col.setHex(DROP_CLASS_HEX[wIdx]).multiplyScalar(0.76 + 0.32 * pulse);
      dropCradleInst.setColorAt(dIdx, _col);
      slot.meshes[0].visible = wIdx === 0;
      slot.meshes[1].visible = wIdx === 1;
      slot.meshes[2].visible = wIdx === 2;
      slot.tagMat.map = dropTagTex[wIdx];
      slot.tag.scale.set(dropTagW, dropTagH, 1);
      slot.tag.position.set(0, DROP_TAG_WORLD_Y, 0);
      const dm = dropTagMeta[dIdx];
      dm.id = drId;
      dm.qx = drQx;
      dm.qy = drQy;
      dm.w = drW;
      dm.ax = dr.x;
      dm.ay = DROP_TAG_WORLD_Y * RADIO_COS_PITCH - dr.y * RADIO_SIN_PITCH;
    }
    for (let i = 0; i < MAX_DROPS; i++) {
      if (!dropTagOcc[i].seen) {
        dropTagOcc[i].active = false;
        dropTagOcc[i].alpha = 1;
        dropTagOcc[i].isNew = true;
      }
    }
    for (let i = dropUsed; i < MAX_DROPS; i++) {
      dropPool[i].root.visible = false;
      dropPool[i].tag.position.set(0, DROP_TAG_WORLD_Y, 0);
    }
    dropCradleInst.count = dropUsed;
    dropCradleInst.visible = dropUsed > 0;
    if (dropUsed > 0) {
      dropCradleInst.instanceMatrix.needsUpdate = true;
      dropCradleInst.instanceColor.needsUpdate = true;
    }
    // Prune expired or scavenged drop arrivals and snapshot drop keys on new sim ticks.
    for (let i = 0; i < MAX_DROPS; i++) {
      const a = dropArrivals[i];
      if (!a.active) continue;
      if (a.age >= a.settleT || (ctx.newTick && !hasCurDrop(a.dropId, a.qx, a.qy, a.weapon))) a.active = false;
    }
    if (ctx.newTick) {
      prevDropCount = curDropCount;
      for (let i = 0; i < curDropCount; i++) {
        prevDropId[i] = curDropId[i];
        prevDropQx[i] = curDropQx[i];
        prevDropQy[i] = curDropQy[i];
        prevDropW[i] = curDropW[i];
      }
    }

    // ---- Belief heatmap decals & ghosts (strict allow-list + unified suppression) ----
    const effectiveHonestTeam = Number.isInteger(ctx.effectiveHonestTeam)
      ? ctx.effectiveHonestTeam
      : ((ctx.humanActive && !ctx.isReplay) ? 0 : (viewMode === 'blue' ? 1 : viewMode === 'red' ? 0 : -1));
    const ghostVisFn = typeof ctx.isGhostEnemyVisible === 'function' ? ctx.isGhostEnemyVisible : isVisibleInView;
    const bGrids = frame.belief_grids || null;
    const bMetas = frame.belief_meta || {};
    for (let obsTeam = 0; obsTeam <= 1; obsTeam++) {
      const hm = beliefHeatmapPlanes[obsTeam];
      const grid = bGrids && bGrids[String(obsTeam)];
      const allowed = ctx.showGhosts && (effectiveHonestTeam < 0 || obsTeam === effectiveHonestTeam);
      if (!allowed || !grid || !grid.data) {
        hm.mesh.visible = false;
        continue;
      }
      const cols = grid.cols | 0;
      const rows = grid.rows | 0;
      const cellM = Number(grid.cell_m);
      if (cols <= 0 || rows <= 0 || !(cellM > 0)) {
        hm.mesh.visible = false;
        continue;
      }
      const meta = bMetas[String(obsTeam)] || {};
      const key = `${meta.tick ?? ''}|${cols}|${rows}|${grid.data}`;
      if (!hm.tex || hm.cols !== cols || hm.rows !== rows) {
        if (hm.tex) hm.tex.dispose();
        hm.rgba = new Uint8Array(cols * rows * 4);
        hm.tex = new THREE.DataTexture(hm.rgba, cols, rows, THREE.RGBAFormat);
        hm.tex.colorSpace = THREE.SRGBColorSpace;
        hm.tex.minFilter = THREE.LinearFilter;
        hm.tex.magFilter = THREE.LinearFilter;
        hm.tex.generateMipmaps = false;
        hm.tex.flipY = true;
        hm.mat.map = hm.tex;
        hm.mat.needsUpdate = true;
        hm.cols = cols;
        hm.rows = rows;
        hm.lastKey = '';
      }
      if (key !== hm.lastKey) {
        let bin = null;
        try {
          bin = atob(grid.data);
        } catch (_) {
          hm.mesh.visible = false;
          hm.lastKey = '';
          continue;
        }
        hm.lastKey = key;
        const rgba = hm.rgba;
        // obsTeam 0 (displayed Red) predicts enemy team 1 (displayed Blue) and vice versa.
        const cr = obsTeam === 0 ? 56 : 251;
        const cg = obsTeam === 0 ? 189 : 113;
        const cb = obsTeam === 0 ? 248 : 133;
        const n = Math.min(bin.length, cols * rows);
        for (let idx = 0; idx < cols * rows; idx++) {
          const p = idx * 4;
          rgba[p] = cr;
          rgba[p + 1] = cg;
          rgba[p + 2] = cb;
          // Fixed sqrt(p) scale from u8_sqrt_b64 (never max-normalized), capped ~0.38.
          rgba[p + 3] = idx < n ? Math.round(bin.charCodeAt(idx) * 0.38) : 0;
        }
        hm.tex.needsUpdate = true;
      }
      const gW = cols * cellM;
      const gH = rows * cellM;
      hm.mesh.scale.set(gW, gH, 1);
      hm.mesh.position.set(gW * 0.5, 0.04, gH * 0.5);
      hm.mesh.visible = true;
    }

    const ghosts = frame.ghosts || [];
    let ghostUsed = 0;
    if (ctx.showGhosts) {
      for (let i = 0; i < ghosts.length && ghostUsed < MAX_GHOSTS; i++) {
        const gh = ghosts[i];
        if (effectiveHonestTeam >= 0 && (gh.observer_team !== effectiveHonestTeam || gh.team === effectiveHonestTeam)) continue;
        const isJepa = gh.source === 'jepa';
        if (isJepa && gh.belief_source === 'spatial_wm' && gh.post_contact === false) continue;
        let suppress = false;
        if (effectiveHonestTeam < 0) {
          if (!isJepa && gh.overlap_body) {
            suppress = true;
          } else {
            const threshSq = isJepa ? (1.1 * 1.1) : (2.2 * 2.2);
            for (let j = 0; j < nAgents; j++) {
              const ag = agents[j];
              if (!ag.alive || ag.downed || ag.team !== gh.team) continue;
              const dx = gh.x - ag.x;
              const dy = gh.y - ag.y;
              if (dx * dx + dy * dy <= threshSq) { suppress = true; break; }
            }
          }
        } else {
          if (gh.visible_to_observer) {
            suppress = true;
          } else {
            for (let j = 0; j < nAgents; j++) {
              const ag = agents[j];
              if (!ag.alive || ag.downed || ag.team === effectiveHonestTeam) continue;
              const dx = gh.x - ag.x;
              const dy = gh.y - ag.y;
              if (dx * dx + dy * dy <= 1.6 * 1.6 && ghostVisFn(ag.x, ag.y, ag.team, ag)) { suppress = true; break; }
            }
          }
        }
        if (suppress) continue;

        const slot = ghostPool[ghostUsed++];
        const conf = clamp(gh.belief_share ?? gh.conf ?? 0.5, 0, 1.0);
        const isBlueTarget = gh.team === 1;
        slot.root.visible = true;
        slot.root.position.set(gh.x, 0, gh.y);
        if (isJepa) {
          const hex = isBlueTarget ? PALETTE.teamBlue : PALETTE.teamRed;
          const spreadM = Math.max(1.5, Number(gh.spread_m) || 5.2);
          const pulse = 0.90 + 0.10 * Math.sin(ctx.nowSec * 3.0 + i);
          // Replace humanoid holo for JEPA with soft ground uncertainty ring (no fake % pill).
          slot.core.visible = false;
          slot.wire.visible = false;
          slot.bracket.visible = false;
          slot.tagSprite.visible = false;
          slot.softRing.visible = true;
          slot.softRing.scale.set(spreadM, spreadM, 1);
          slot.softRingMat.color.setHex(hex);
          slot.softRingMat.opacity = clamp(0.18 + 0.42 * Math.sqrt(conf), 0.14, 0.62) * pulse;
          slot.softRing.position.y = 0.07;
        } else {
          const hex = isBlueTarget ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge;
          const aMem = clamp(0.28 + 0.46 * conf, 0.22, 0.72);
          slot.core.visible = false;
          slot.wire.visible = false;
          slot.softRing.visible = false;
          slot.bracket.visible = true;
          slot.bracketMat.color.setHex(hex);
          slot.bracketMat.opacity = aMem;
          slot.tagSprite.visible = true;
          const ageTxt = Number.isFinite(gh.age_s) ? `${gh.age_s.toFixed(1)}s` : '';
          const label = ageTxt ? `MEM ${ageTxt}` : 'MEM';
          const key = `${label}|${isBlueTarget ? 0 : 1}`;
          if (key !== slot.lastKey) {
            slot.lastKey = key;
            const g = slot.tagCtx;
            const soft = hexCss(hex);
            g.clearRect(0, 0, 128, 64);
            traceRoundedRect(g, 6, 14, 116, 36, 6);
            g.fillStyle = 'rgba(8, 12, 20, 0.88)';
            g.fill();
            g.globalAlpha = 0.85;
            g.strokeStyle = soft;
            g.lineWidth = 2.5;
            g.stroke();
            g.globalAlpha = 1;
            g.fillStyle = soft;
            g.font = '800 22px ui-monospace, Menlo, monospace';
            g.textAlign = 'center';
            g.textBaseline = 'middle';
            g.fillText(label, 64, 33);
            slot.tagTex.needsUpdate = true;
          }
        }
      }
    }
    for (let i = ghostUsed; i < MAX_GHOSTS; i++) ghostPool[i].root.visible = false;

    // ---- Shared keep-out obstacles (strictly Honest-View gated) ----
    // Visible living operators contribute both their body silhouette and their
    // exact constant-pixel overhead HUD quad (HP bar, armor bar, role glyph,
    // smoke pips) so neither dropped-weapon tags nor nudged nameplates cover them.
    const showNameplates = ctx.showNameplates !== false;
    const showRadio = ctx.showRadio !== false;
    const showDeathMarkers = ctx.showDeathMarkers !== false;
    const hasBounds = Number.isFinite(ctx.camTargetX) && Number.isFinite(ctx.camTargetZ)
      && Number.isFinite(ctx.camHalfW) && Number.isFinite(ctx.camHalfH)
      && ctx.camHalfW > 0 && ctx.camHalfH > 0;
    const padMargin = Math.max(0.4, 8 * uPx.value);
    const minBX = hasBounds ? (ctx.camTargetX - ctx.camHalfW + padMargin) : -Infinity;
    const maxBX = hasBounds ? (ctx.camTargetX + ctx.camHalfW - padMargin) : Infinity;
    const minBY = hasBounds ? (-ctx.camTargetZ * RADIO_SIN_PITCH - ctx.camHalfH + padMargin) : -Infinity;
    const maxBY = hasBounds ? (-ctx.camTargetZ * RADIO_SIN_PITCH + ctx.camHalfH - padMargin) : Infinity;
    sharedObstacles.length = 0;
    if (dropUsed > 0 || showNameplates || showRadio) {
      const hudScale = computeHudScale(viewH, camera);
      const opsList = ctx.agents || [];
      let opObsUsed = 0;
      for (let i = 0; i < opsList.length; i++) {
        const ag = opsList[i];
        if (!ag || !ag.alive || ag.downed) continue;
        if (!Number.isFinite(ag.x) || !Number.isFinite(ag.y)) continue;
        if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
        if (opObsUsed >= opBodyObsPool.length) {
          opBodyObsPool.push({ x: 0, y: 0, halfW: 0, halfH: 0 });
          opHudObsPool.push({ x: 0, y: 0, halfW: 0, halfH: 0 });
        }
        const bodyOb = opBodyObsPool[opObsUsed];
        bodyOb.x = ag.x;
        bodyOb.y = 0.88 * RADIO_COS_PITCH - ag.y * RADIO_SIN_PITCH;
        bodyOb.halfW = Math.max(0.75, 11 * uPx.value);
        bodyOb.halfH = Math.max(0.78 * RADIO_COS_PITCH, 13 * uPx.value);
        sharedObstacles.push(bodyOb);

        const aid = Number.isInteger(ag.id) && ag.id >= 0 ? ag.id : i;
        const rawHudY = typeof deps.getBubbleBaseY === 'function' ? deps.getBubbleBaseY(aid) : HUD_DEFAULT_WORLD_Y;
        const hudOb = projectOperatorHudObstacle(ag.x, ag.y, rawHudY, uPx.value, hudScale, 0.5, opHudObsPool[opObsUsed]);
        sharedObstacles.push(hudOb);
        opObsUsed++;
      }
      for (let i = 0; i < 2; i++) {
        const sc = i === 0 ? frame.site_a : frame.site_b;
        if (!Array.isArray(sc) || sc.length < 2) continue;
        const sOb = siteObsPool[i];
        sOb.x = sc[0];
        sOb.y = 2.95 * RADIO_COS_PITCH - sc[1] * RADIO_SIN_PITCH;
        sOb.halfW = Math.max(1.25, 15 * uPx.value);
        sOb.halfH = Math.max(0.72, 11 * uPx.value);
        sharedObstacles.push(sOb);
      }
    }

    // De-collide active visible dropped-weapon tags against visible operator
    // bodies/HUD quads, site chips, and one another in deterministic order.
    if (dropUsed > 0) {
      const halfDropW = dropTagW * 0.5;
      const halfDropH = dropTagH * 0.5;
      const dropPadX = Math.max(0.12, 2 * uPx.value);
      const dropPadY = Math.max(0.10, 2 * uPx.value);
      dropTagBoundsTmp.minX = minBX;
      dropTagBoundsTmp.maxX = maxBX;
      dropTagBoundsTmp.minY = minBY;
      dropTagBoundsTmp.maxY = maxBY;
      dropTagSortIdx.length = dropUsed;
      for (let i = 0; i < dropUsed; i++) dropTagSortIdx[i] = i;
      dropTagSortIdx.sort(cmpDropTagIdx);
      for (let k = 0; k < dropUsed; k++) {
        const dIdx = dropTagSortIdx[k];
        const slot = dropPool[dIdx];
        const rootPos = slot.root.position;
        const dm = dropTagMeta[dIdx];
        const placed = resolveDropTagLayout(
          dm.ax, dm.ay, halfDropW, halfDropH, dropPadX, dropPadY,
          sharedObstacles, hasBounds ? dropTagBoundsTmp : null, dropTagResTmp,
        );
        const ob = dropTagObsPool[dIdx];
        ob.x = placed.x;
        ob.y = placed.y;
        ob.halfW = halfDropW;
        ob.halfH = halfDropH;
        const localY = (placed.y + rootPos.z * RADIO_SIN_PITCH) / RADIO_COS_PITCH;
        slot.tag.position.set(placed.x - rootPos.x, localY, 0);
        if (
          !hasBounds
          || (placed.x + halfDropW >= minBX && placed.x - halfDropW <= maxBX
            && placed.y + halfDropH >= minBY && placed.y - halfDropH <= maxBY)
        ) {
          sharedObstacles.push(ob);
        }
      }
    }

    // ---- Unified Operator Nameplates + Radio Status Tags (strictly Honest-View gated) ----
    let plateUsed = 0;
    let leaderSegs = 0;
    if (showNameplates || showRadio) {
      const plates = buildVisibleNameplates({
        agents: ctx.agents || [],
        radioCallouts: frame.radio_callouts || [],
        killEntries: ctx.killEntries || [],
        deadMarkers: ctx.deadMarkers || null,
        currentTick: tick,
        teamSize: frame.team_size,
        humanSeat: ctx.humanSeat ?? frame.human_seat ?? -1,
        humanAgentId: ctx.humanAgentId ?? -1,
        humanActive: Boolean(ctx.humanActive),
        viewMode,
        isVisibleInView,
        registry: ctx.callsignRegistry || null,
        showNameplates,
        showRadio,
        showDeathMarkers,
        pulsedAgents: ctx.pulsedAgents || null,
        includePostureTags: true,
      });

      const rawTier = resolveLabelTier(1 / Math.max(1e-4, uPx.value));
      const tier = ctx.compactNameplates && rawTier === "full" ? "initials" : rawTier;
      activeLabelTier = tier;
      const labelled = [];
      for (let i = 0; i < plates.length; i++) {
        const label = planQuietLabel(plates[i], tier);
        if (label.visible && label.alpha > 0.005) labelled.push({ plate: plates[i], label });
      }
      const nPlates = Math.min(labelled.length, MAX_NAMEPLATES);
      if (nPlates > 0) {
        // Screen-consistent zoom-damped world scale matching existing 2.5D overlays
        const zBoost = Math.pow(clamp(ctx.camZoom || 1, 0.85, 4.0), 0.12);
        const bh = clamp(24 * uPx.value * zBoost, 0.48, 2.25);
        const bw = bh * (NAMEPLATE_CANVAS_W / NAMEPLATE_CANVAS_H);
        const pillHWorld = bh * (46 / NAMEPLATE_CANVAS_H);
        const obstacles = sharedObstacles;

        const layoutInputs = new Array(nPlates);
        const anchorYWorlds = new Float32Array(nPlates);
        for (let i = 0; i < nPlates; i++) {
          const { plate, label } = labelled[i];
          const slot = nameplatePool[i];
          // Measure tight label width without painting so nudged plates never thrash texture uploads
          const contentFrac = measureNameplateWidthPx(slot.ctx, label, tier) / NAMEPLATE_CANVAS_W;
          const pillWWorld = bw * contentFrac;
          const isHumanCaller = Boolean(ctx.humanActive && plate.isHuman && plate.kind === 'living');
          let baseY;
          if (plate.kind === 'dead') {
            baseY = 0.72 + (12 * uPx.value + pillHWorld * 0.5) / RADIO_COS_PITCH;
          } else {
            baseY = deps.getBubbleBaseY(plate.agentId) + ((18 + (isHumanCaller ? 22 : 0)) * uPx.value + pillHWorld * 0.52) / RADIO_COS_PITCH;
          }
          anchorYWorlds[i] = baseY;
          const anchorSy = baseY * RADIO_COS_PITCH - plate.y * RADIO_SIN_PITCH;
          layoutInputs[i] = {
            id: `${plate.kind}:${plate.id}`,
            anchorX: plate.x,
            anchorY: anchorSy,
            width: pillWWorld,
            height: bh * ((label.text && label.statusText ? 54 : 30) / NAMEPLATE_CANVAS_H),
            priority: plate.priority,
          };
        }

        const placed = resolveNameplateLayout(layoutInputs, {
          upDir: 1,
          padX: Math.max(0.28, 5 * uPx.value),
          padY: Math.max(0.20, 4 * uPx.value),
          minX: minBX,
          maxX: maxBX,
          minY: minBY,
          maxY: maxBY,
          obstacles,
        });

        for (let i = 0; i < nPlates; i++) {
          const { plate, label } = labelled[i];
          const slot = nameplatePool[i];
          const pos = placed[i];
          const pulsed = plate.pulseStrength > 0.02;
          redrawNameplate(slot, plate, pulsed, label, tier);

          const pulseMul = pulsed
            ? (1.0 + 0.12 * plate.pulseStrength * (0.58 + 0.42 * Math.sin(ctx.nowSec * 14)))
            : 1.0;
          const worldY = (pos.y + plate.y * RADIO_SIN_PITCH) / RADIO_COS_PITCH;
          slot.sprite.scale.set(bw * pulseMul, bh * pulseMul, 1);
          slot.sprite.position.set(pos.x, worldY, plate.y);
          slot.mat.opacity = clamp(label.alpha, 0, 1);
          slot.sprite.renderOrder = pulsed ? 42 : (plate.kind === 'dead' ? 34 : 36);
          slot.sprite.visible = true;
          plateUsed++;

          if (pos.nudged) {
            const o6 = leaderSegs * 6;
            leaderPosArr[o6] = pos.x;
            leaderPosArr[o6 + 1] = worldY - (pillHWorld * 0.48) / RADIO_COS_PITCH;
            leaderPosArr[o6 + 2] = plate.y;
            leaderPosArr[o6 + 3] = plate.x;
            leaderPosArr[o6 + 4] = anchorYWorlds[i] - (pillHWorld * 0.48) / RADIO_COS_PITCH;
            leaderPosArr[o6 + 5] = plate.y;
            leaderSegs++;
          }
        }
      }
    }
    activeNameplateCount = plateUsed;
    for (let i = plateUsed; i < MAX_NAMEPLATES; i++) nameplatePool[i].sprite.visible = false;
    if (leaderSegs > 0) {
      leaderGeom.setDrawRange(0, leaderSegs * 2);
      leaderPosAttr.needsUpdate = true;
      leaderLines.visible = true;
    } else {
      leaderLines.visible = false;
    }

    // ---- Sound rings (top 6 by ttl) and tactical pings ----
    let fRingUsed = 0;
    const sounds = ctx.showSoundRings === false ? null : frame.sounds;
    let topCount = 0;
    if (sounds) {
      for (let i = 0; i < sounds.length; i++) {
        const ttl = sounds[i].ttl || 1;
        if (topCount < MAX_SOUND_RINGS) {
          topSoundIdx[topCount] = i;
          topSoundTtl[topCount] = ttl;
          topCount++;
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
    }
    for (let j = 0; j < topCount && fRingUsed < MAX_FRAME_RINGS; j++) {
      const snd = sounds[topSoundIdx[j]];
      const slot = frameRingPool[fRingUsed++];
      const lifeFrac = clamp((snd.ttl || 1) / (snd.kind === 12 ? 16 : 14), 0, 1);
      const curR = soundVisualRadius(snd.r || 4.0) * (0.28 + (1 - lifeFrac) * 0.72);
      slot.mat.color.setHex(SOUND_HEX[snd.kind] ?? SOUND_HEX[0]);
      slot.mat.opacity = Math.pow(lifeFrac, 1.4) * 0.4;
      slot.mesh.position.set(snd.x, 0.07, snd.y);
      slot.mesh.scale.set(curR, 1, curR);
      slot.mesh.visible = true;
    }
    const pings = frame.pings || [];
    for (let i = 0; i < pings.length && fRingUsed < MAX_FRAME_RINGS; i++) {
      const pg = pings[i];
      if (viewMode === 'blue' && pg.team !== 1) continue;
      if (viewMode === 'red' && pg.team !== 0) continue;
      const slot = frameRingPool[fRingUsed++];
      const pulse = (ctx.nowSec * 2.5) % 1;
      const curR = 0.65 + pulse * 2.3;
      slot.mat.color.setHex(pg.team === 1 ? PALETTE.teamBlue : PALETTE.teamRed);
      slot.mat.opacity = (1 - pulse) * 0.9;
      slot.mesh.position.set(pg.x, 0.075, pg.y);
      slot.mesh.scale.set(curR, 1, curR);
      slot.mesh.visible = true;
    }
    for (let i = fRingUsed; i < MAX_FRAME_RINGS; i++) frameRingPool[i].mesh.visible = false;

    // ---- Upload what was spawned this frame ----
    if (curKey > decalHighKey) decalHighKey = curKey;
    decalsAllowed = !ctx.isReplay; // host events (live play only) arrive between frames
    if (decalDirty) {
      if (!decalWrapped && decalDirtyLo >= 0) {
        const off = decalDirtyLo * 4;
        const cnt = (decalDirtyHi - decalDirtyLo + 1) * 4;
        decalAttrP.addUpdateRange(off, cnt);
        decalAttrQ.addUpdateRange(off, cnt);
        decalAttrC.addUpdateRange(off, cnt);
        decalAttrN.addUpdateRange(off, cnt);
      } else {
        decalAttrP.clearUpdateRanges();
        decalAttrQ.clearUpdateRanges();
        decalAttrC.clearUpdateRanges();
        decalAttrN.clearUpdateRanges();
        decalAttrP.addUpdateRange(0, MAX_DECALS * 4);
        decalAttrQ.addUpdateRange(0, MAX_DECALS * 4);
        decalAttrC.addUpdateRange(0, MAX_DECALS * 4);
        decalAttrN.addUpdateRange(0, MAX_DECALS * 4);
      }
      decalAttrP.needsUpdate = true;
      decalAttrQ.needsUpdate = true;
      decalAttrC.needsUpdate = true;
      decalAttrN.needsUpdate = true;
      decalGeom.instanceCount = decalHighCount;
      decalDirty = false;
      decalDirtyLo = -1;
      decalDirtyHi = -1;
      decalWrapped = false;
    }
    stepDynLights(gunStepDt);
    flushLayer(layerAdd);
    flushLayer(layerAlpha);
    prevTick = tick;
    window.__dioramaVfxTick = tick;
  }

  function dispose() {
    spentMagInst.dispose();
    shotgunHullInst.dispose();
    brassCasingInst.dispose();
    doorPlankInst.dispose();
    for (let p = 0; p < allGibPools.length; p++) allGibPools[p].inst.dispose();
    flashCanInst.dispose();
    smokeCanInst.dispose();
    heCanInst.dispose();
    dropCradleInst.dispose();
    for (let i = 0; i < dynLights.length; i++) {
      scene.remove(dynLights[i].light);
      if (typeof dynLights[i].light.dispose === 'function') dynLights[i].light.dispose();
    }
    dynLights.length = 0;
    gunfire.dispose();
    for (let t = 0; t < beliefHeatmapPlanes.length; t++) {
      if (beliefHeatmapPlanes[t].tex) beliefHeatmapPlanes[t].tex.dispose();
    }
    for (let i = 0; i < geoms.length; i++) geoms[i].dispose();
    for (let i = 0; i < mats.length; i++) mats[i].dispose();
    for (let i = 0; i < texs.length; i++) texs[i].dispose();
  }

  return { update, onEvent, requestClear, dispose, getNameplateCount: () => activeNameplateCount, getLabelTier: () => activeLabelTier };
}
