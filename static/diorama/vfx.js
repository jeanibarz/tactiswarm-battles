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
import { buildVisibleNameplates, resolveNameplateLayout, resolveLabelTier, planQuietLabel } from '../broadcast/nameplates.js';
import { TILE_WALL, TILE_THIN_COVER, TILE_LOW_COVER, TILE_DOOR } from './env_bake.js?v=26';
import {
  agentBoreZ,
  computeBodyHitY,
  FLASH_BURST_Z,
  PRONE_MUZZLE_FLASH_Z,
  SIGHT_Z_STAND,
} from './vlos.js?v=27';

// ---------- Thrown canisters follow their real flight ----------
// The sim moves a thrown flashbang, smoke or HE canister on the floor plane only: frame.flashes
// carries x, y and the fuse ticks left (ttl), never a height. The recorded speeds say how each one
// flies. A smoke canister keeps ~12 m/s until it pops, so it is airborne the whole way and pops as
// it lands. A flashbang keeps ~14-18 m/s and pops in the air, where flashBurst() draws its flash
// (1.1 m). An HE grenade slows from 16 m/s to ~4 m/s, so it lands halfway, hops once and rolls.
// canisterHeight() turns the fuse time elapsed into that height; createCanisterTracker() keeps one
// canister's last two ticks so the view can glide between them and spin the can by the distance
// it covers. Both depend only on the recorded ticks and the tick fraction, never on wall time:
// a paused replay shows a canister frozen where the sim left it.
export const CANISTER_FUSE_TICKS = { smoke: 14, flash: 12, he: 22 };
export const CANISTER_REST_Y = 0.114; // crimp-ring radius: the axis height of a can lying on its side
export const CANISTER_RELEASE_Y = 1.35; // hand height at release
const CAN_FLASH_POP_Y = 1.05; // a flashbang ends its arc where flashBurst() draws the flash
const CAN_G = 9.81; // m/s^2
const CAN_TICK_S = 0.05; // one sim tick
const HE_LAND_TICKS = 11; // a low HE throw falls 1.24 m in ~0.55 s...
const HE_HOP_TICKS = 6; // ...bounces once for 0.3 s (an 11 cm hop), then rolls on the floor
const CAN_AIR_SPIN = 1.1; // radians per tick while airborne (about 3.5 turns a second)
const CAN_MAX_SPAN = 8; // ticks between two observations of one flight; more is a scrub

/** Last fuse tick drawn before the pop: the canister shows its final position at ttl 1. */
function canisterLastTick(fuse) {
  return Math.max(1, fuse - 1);
}

/** Ticks after release at which the canister first touches the floor (Infinity: it never does). */
export function canisterLandTick(kind, fuse) {
  if (kind === 'he') return Math.min(HE_LAND_TICKS, canisterLastTick(fuse));
  if (kind === 'smoke') return canisterLastTick(fuse);
  return Infinity;
}

/**
 * Height (m) of a thrown canister's centre, `elapsed` ticks (fractional) after its release.
 * kind: 'smoke' | 'flash' | 'he'; fuse: its full fuse in ticks.
 */
export function canisterHeight(kind, elapsed, fuse) {
  const e = Math.max(0, Number.isFinite(elapsed) ? elapsed : 0);
  const last = canisterLastTick(fuse > 0 ? fuse : (CANISTER_FUSE_TICKS[kind] || 14));
  // Ballistic arc from the hand that reaches height y1 after `ticks` ticks.
  const arc = (te, ticks, y1) => {
    const T = ticks * CAN_TICK_S;
    const t = Math.min(te, ticks) * CAN_TICK_S;
    const vy = (y1 - CANISTER_RELEASE_Y + 0.5 * CAN_G * T * T) / T;
    return CANISTER_RELEASE_Y + vy * t - 0.5 * CAN_G * t * t;
  };
  if (kind === 'he') {
    const land = Math.min(HE_LAND_TICKS, last);
    if (e < land) return arc(e, land, CANISTER_REST_Y);
    const t = (e - land) * CAN_TICK_S;
    const T = HE_HOP_TICKS * CAN_TICK_S;
    if (t < T) return CANISTER_REST_Y + 0.5 * CAN_G * t * (T - t);
    return CANISTER_REST_Y;
  }
  if (kind === 'flash') return arc(e, last, CAN_FLASH_POP_Y);
  return arc(e, last, CANISTER_REST_Y);
}

/**
 * Per-canister flight state across sim ticks. observe() is called once per new sim tick for
 * every canister still in flight; pose() is called every rendered frame with the fraction of the
 * tick interval elapsed since that tick (0..1, 1 when paused). The display trails the sim by up
 * to one tick, as the operators do, so it can glide from the previous tick to the current one.
 * A key reused for a new throw (another kind, or a ttl that does not match the ticks passed)
 * starts a fresh flight.
 */
export function createCanisterTracker() {
  const flights = new Map();
  const out = { x: 0, y: 0, z: 0, dirX: 1, dirZ: 0, spin: 0, elapsed: 0 };
  const ev = { landed: false, bounced: false, bx: 0, by: 0, bz: 0 };
  return {
    /**
     * Records tick `tick` of canister `key`. Returns this tick's events: landed, and bounced with
     * the turn point (bx, by, bz): the previous tick's position, where the canister met the wall.
     */
    observe(key, kind, x, z, ttl, tick) {
      let f = flights.get(key);
      // Same flight: same kind and the fuse ran down by exactly the ticks that passed. A slow
      // renderer (SwiftShader under load draws a few frames a second) sees several ticks at once;
      // a longer jump is a scrub, and anything else is a new throw in this slot.
      const span = f ? tick - f.tick : 0;
      const fresh = !f || f.kind !== kind || span < 1 || span > CAN_MAX_SPAN || f.ttl - ttl !== span;
      if (fresh) {
        const fuse = Math.max(CANISTER_FUSE_TICKS[kind] || ttl, ttl);
        f = { kind, fuse, ttl, tick, px: x, pz: z, cx: x, cz: z, dirX: f ? f.dirX : 1, dirZ: f ? f.dirZ : 0,
          span: 1, prevStepX: 0, prevStepZ: 0, groundPrev: 0, groundCur: 0, hasPrev: false };
        flights.set(key, f);
        ev.landed = false; ev.bounced = false;
        return ev;
      }
      const sx = x - f.cx;
      const sz = z - f.cz;
      const len = Math.hypot(sx, sz);
      let bounced = false;
      if (len > 1e-4) {
        const pl = Math.hypot(f.prevStepX, f.prevStepZ);
        // A wall bounce turns the canister: more than 35 degrees between two consecutive steps.
        if (pl > 0.05 && len > 0.05 && (sx * f.prevStepX + sz * f.prevStepZ) / (len * pl) < 0.82) bounced = true;
        f.dirX = sx / len;
        f.dirZ = sz / len;
      }
      const ePrev = f.fuse - f.ttl;
      const eCur = f.fuse - ttl;
      const land = canisterLandTick(kind, f.fuse);
      f.groundPrev = f.groundCur;
      if (eCur > land) f.groundCur += len * Math.min(1, (eCur - land) / Math.max(1e-6, eCur - ePrev));
      f.prevStepX = sx;
      f.prevStepZ = sz;
      f.px = f.cx; f.pz = f.cz;
      f.cx = x; f.cz = z;
      f.ttl = ttl;
      f.tick = tick;
      f.span = span;
      f.hasPrev = true;
      const hopEnd = land + HE_HOP_TICKS;
      ev.landed = (ePrev < land && eCur >= land) || (kind === 'he' && ePrev < hopEnd && eCur >= hopEnd);
      ev.bounced = bounced;
      ev.bx = f.px; ev.bz = f.pz;
      ev.by = canisterHeight(kind, ePrev, f.fuse);
      return ev;
    },
    /** Display pose of canister `key` at tick fraction `frac`, or null if it is not tracked. */
    pose(key, frac) {
      const f = flights.get(key);
      if (!f) return null;
      const k = f.hasPrev ? Math.min(1, Math.max(0, Number.isFinite(frac) ? frac : 1)) : 1;
      const elapsed = Math.max(0, f.fuse - f.ttl - (f.hasPrev ? (1 - k) * f.span : 0));
      const land = canisterLandTick(f.kind, f.fuse);
      out.x = f.px + (f.cx - f.px) * k;
      out.z = f.pz + (f.cz - f.pz) * k;
      out.y = canisterHeight(f.kind, elapsed, f.fuse);
      out.dirX = f.dirX;
      out.dirZ = f.dirZ;
      out.spin = CAN_AIR_SPIN * Math.min(elapsed, land)
        + (f.groundPrev + (f.groundCur - f.groundPrev) * k) / CANISTER_REST_Y;
      out.elapsed = elapsed;
      return out;
    },
    /** Forgets every canister not observed at `tick`. */
    prune(tick) {
      for (const [key, f] of flights) if (f.tick !== tick) flights.delete(key);
    },
    clear() { flights.clear(); },
    size() { return flights.size; },
  };
}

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

// ---------- Weapon ejection ports & synchronized reload mag-drop ----------
// Back offsets along -u from the drawn muzzle (derived from WEAPON_MUZZLE * 1.188) and slight
// starboard (+right) offset so casings and breech gas originate at the weapon receiver.
export const WEAPON_EJECT_SPEC = Object.freeze({
  0: Object.freeze({ back: 0.76, right: 0.06 }), // SG (synced to WEAPON_MUZZLE[0] = 0.726)
  1: Object.freeze({ back: 0.83, right: 0.05 }), // AR
  2: Object.freeze({ back: 1.27, right: 0.05 }), // DMR
  3: Object.freeze({ back: 0.16, right: 0.03 }), // Pistol (Glock 19 / Makarov PM scaled muzzle 0.235)
});

/**
 * Receiver ejection-port world coordinates derived from the muzzle position (mx, my, mz) and
 * horizontal firing unit vector (ux, uz). Falls back to AR spec for unknown weapon ids.
 * Writes into `out` when provided so hot paths allocate zero objects.
 */
export function computeEjectionPort(mx, my, mz, ux, uz, weapon, out = null) {
  const spec = WEAPON_EJECT_SPEC[weapon] || WEAPON_EJECT_SPEC[1];
  const safeUx = Number.isFinite(ux) ? ux : 1;
  const safeUz = Number.isFinite(uz) ? uz : 0;
  const safeMx = Number.isFinite(mx) ? mx : 0;
  const safeMz = Number.isFinite(mz) ? mz : 0;
  const safeMy = Number.isFinite(my) ? my : 0.22;
  const rx = -safeUz;
  const rz = safeUx;
  const target = out || { x: 0, y: 0, z: 0, back: 0, right: 0 };
  target.x = safeMx - safeUx * spec.back + rx * spec.right;
  target.y = Math.max(safeMy, 0.22);
  target.z = safeMz - safeUz * spec.back + rz * spec.right;
  target.back = spec.back;
  target.right = spec.right;
  return target;
}

/**
 * Pure state-machine decision for synchronized spent-magazine drops on reload.
 * Fires only inside the mag-out strip window (0.14 <= reloadProg < 0.30) when reload progress
 * is available — preventing late phantom drops after scrubbing into a mid-reload or when a hidden
 * reloader steps out of fog of war past the strip beat — falls back to reload-start edge on
 * legacy recordings without progress, excludes non-magazine weapons (SG, knife), and resets
 * cleanly on cancel or back-to-back reloads.
 */
export function shouldDropSpentMag(
  weapon,
  alive,
  visible,
  reloading,
  hasProg,
  reloadProg,
  prevReload,
  prevReloadProg,
  alreadyDropped,
) {
  const resetDropped = Boolean(!reloading || !alive || (hasProg && reloadProg < prevReloadProg - 0.1));
  const eligible = weapon === 1 || weapon === 2 || weapon === 3;
  const effDropped = resetDropped ? false : Boolean(alreadyDropped);
  const trigger = hasProg ? (reloadProg >= 0.28 && reloadProg < 0.44) : (prevReload === 0);
  const drop = Boolean(alive && visible && reloading && !effDropped && eligible && trigger);
  return { drop, resetDropped };
}

// ---------- Expressive Death Classification & Deterministic Helpers (V3D-4) ----------
function smooth01(t) {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

// Deterministic hash in [0, 1) (never consumes Math.random).
function bloodHash01(a, b, c) {
  let h = (Math.imul(Math.round(a * 37) | 0, 0x9e3779b1) ^ Math.imul(Math.round(b * 37) | 0, 0x85ebca6b) ^ Math.imul((c | 0) + 17, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

// Deterministic explosion dismemberment fallback (matches operators.js bitmask layout)
function fallbackDismemberMask(seed, dist, isBomb) {
  const s = seed >>> 0;
  if ((isBomb && dist < 4.5) || dist < 1.35) return 0x3f;
  if ((isBomb && dist < 9.5) || dist < 2.8) {
    let mask = 0;
    if ((s & 3) !== 0) mask |= 1;
    mask |= (s & 4) ? 2 : 4;
    if (s & 8) mask |= 6;
    mask |= (s & 16) ? 8 : 16;
    if (s & 32) mask |= 24;
    return mask;
  }
  let mask = ((s & 1) ? 2 : 4) | ((s & 2) ? 8 : 16);
  if ((s & 12) === 0) mask |= 1;
  else if (s & 4) mask |= ((mask & 6) ^ 6);
  else if (s & 8) mask |= ((mask & 24) ^ 24);
  return mask;
}

function eventHasDeathFlag(ev, flag) {
  if (!ev) return false;
  if (ev[flag] === true) return true;
  if (typeof ev.reason === 'string' && ev.reason.toLowerCase() === flag) return true;
  if (Array.isArray(ev.flags)) {
    for (let i = 0; i < ev.flags.length; i++) {
      if (typeof ev.flags[i] === 'string' && ev.flags[i].toLowerCase() === flag) return true;
    }
  } else if (typeof ev.flags === 'string') {
    if (ev.flags.toLowerCase().includes(flag)) return true;
  }
  return false;
}

function validWeaponId(w) {
  return (Number.isInteger(w) && w >= 0 && w <= 4) ? w : -1;
}

/**
 * Pure deterministic classifier for operator death choreography and equipment detach.
 * Precedence: 'he' > 'melee' > 'shotgun_close' > 'dmr_headshot' > 'rifle'.
 * Never calls Math.random().
 */
export function classifyDeathKill(
  ag,
  cInfo,
  fEvents,
  fTracers,
  heBlastXZ,
  tickHeBlastCount,
  prevHelmetFlag,
  prevWeaponVal,
) {
  const id = (ag && Number.isFinite(ag.id)) ? ag.id : 0;
  const ax = (ag && Number.isFinite(ag.x)) ? ag.x : 0;
  const ay = (ag && Number.isFinite(ag.y)) ? ag.y : 0;
  const aim = (ag && Number.isFinite(ag.aim)) ? ag.aim : 0;
  const haveInfo = Boolean(cInfo && cInfo.active);
  const seed = (haveInfo && Number.isFinite(cInfo.seed))
    ? (cInfo.seed >>> 0)
    : ((Math.imul((id + 1) | 0, 0x9e3779b1) ^ Math.imul(Math.round(ax * 4) | 0, 0x85ebca6b) ^ Math.imul(Math.round(ay * 4) | 0, 0xc2b2ae35)) >>> 0);

  // 1. Inspect kill events for this victim
  let heKill = false;
  let otherKill = false;
  let evMelee = false;
  let evBackstab = false;
  let evSg = false;
  let evDmr = false;
  let evHeadshot = false;
  let evDist = NaN;
  const events = Array.isArray(fEvents) ? fEvents : [];
  for (let k = 0; k < events.length; k++) {
    const ev = events[k];
    if (!ev || (ev.kind !== 'kill' && ev.kind !== 'team_kill') || (ev.victim !== id && ev.id !== id)) continue;
    const wStr = typeof ev.weapon === 'string' ? ev.weapon.toUpperCase() : '';
    if (wStr === 'HE') heKill = true;
    else if (wStr) otherKill = true;
    if (wStr === 'KNIFE' || wStr === 'BACKSTAB' || eventHasDeathFlag(ev, 'melee') || eventHasDeathFlag(ev, 'backstab')) {
      evMelee = true;
    }
    if (wStr === 'BACKSTAB' || eventHasDeathFlag(ev, 'backstab')) evBackstab = true;
    if (wStr === 'SG' || wStr === 'SHOTGUN') evSg = true;
    if (wStr === 'DMR') evDmr = true;
    if (eventHasDeathFlag(ev, 'headshot') || ev.hit_kind === 6) evHeadshot = true;
    const dVal = Number.isFinite(ev.dist) ? ev.dist : ev.distance;
    if (Number.isFinite(dVal)) evDist = dVal;
  }

  // 2. Find closest tracer ending on this victim (within 1.6 m)
  let matchedTr = null;
  let bestT2 = 1.6 * 1.6;
  const tracers = Array.isArray(fTracers) ? fTracers : [];
  for (let k = 0; k < tracers.length; k++) {
    const tr = tracers[k];
    if (!tr || !Number.isFinite(tr.x1) || !Number.isFinite(tr.y1)) continue;
    const d2 = (tr.x1 - ax) * (tr.x1 - ax) + (tr.y1 - ay) * (tr.y1 - ay);
    if (d2 < bestT2) {
      bestT2 = d2;
      matchedTr = tr;
    }
  }
  const trWeapon = matchedTr && Number.isInteger(matchedTr.weapon) ? matchedTr.weapon : -1;
  const trHitKind = matchedTr ? (matchedTr.hit_kind || 0) : 0;
  const trDist = (matchedTr && Number.isFinite(matchedTr.x0) && Number.isFinite(matchedTr.y0))
    ? Math.hypot(matchedTr.x1 - matchedTr.x0, matchedTr.y1 - matchedTr.y0)
    : NaN;
  const trAng = (matchedTr && Number.isFinite(matchedTr.x0) && Number.isFinite(matchedTr.y0) && trDist > 1e-4)
    ? Math.atan2(matchedTr.y1 - matchedTr.y0, matchedTr.x1 - matchedTr.x0)
    : NaN;

  // 3. Resolve HE blast state (trust cInfo when active; else preserve local HE fallback semantics)
  let isBlast = haveInfo && (cInfo.variant === 3 || cInfo.deathClass === 'he') && (cInfo.dismemberMask || 0) > 0;
  let bx = (isBlast && Number.isFinite(cInfo.blastX)) ? cInfo.blastX : ax;
  let bz = (isBlast && Number.isFinite(cInfo.blastZ)) ? cInfo.blastZ : ay;
  let bDist = (isBlast && Number.isFinite(cInfo.blastDist)) ? cInfo.blastDist : 99;
  let dMask = isBlast ? (cInfo.dismemberMask | 0) : 0;

  if (!haveInfo) {
    const nBlasts = Math.max(0, tickHeBlastCount | 0);
    if ((heKill || !otherKill) && heBlastXZ && nBlasts > 0) {
      let bestD2 = 6.8 * 6.8;
      for (let k = 0; k < nBlasts; k++) {
        const ex = heBlastXZ[k * 2];
        const ez = heBlastXZ[k * 2 + 1];
        if (!Number.isFinite(ex) || !Number.isFinite(ez)) continue;
        const d2 = (ax - ex) * (ax - ex) + (ay - ez) * (ay - ez);
        if (d2 < bestD2) {
          bestD2 = d2;
          isBlast = true;
          bx = ex;
          bz = ez;
          bDist = Math.sqrt(d2);
        }
      }
    }
    if (!isBlast && heKill) {
      isBlast = true;
      bx = ax - Math.cos(aim) * 1.4;
      bz = ay - Math.sin(aim) * 1.4;
      bDist = 1.4;
    }
    if (isBlast) dMask = fallbackDismemberMask(seed, bDist, false);
  }

  // 4. Resolve fall angle, shot distance, backstab/headshot flags
  let fallAng = aim + Math.PI;
  if (haveInfo && Number.isFinite(cInfo.fallAng)) {
    fallAng = cInfo.fallAng;
  } else if (isBlast) {
    const dx = ax - bx;
    const dz = ay - bz;
    if (Math.hypot(dx, dz) > 0.08) fallAng = Math.atan2(dz, dx);
  } else if (Number.isFinite(trAng)) {
    fallAng = trAng;
  }

  const shotDist = (haveInfo && Number.isFinite(cInfo.hitDist))
    ? cInfo.hitDist
    : (Number.isFinite(trDist) ? trDist : evDist);

  const isBackstab = Boolean(
    (haveInfo && cInfo.isBackstab) ||
    evBackstab ||
    trHitKind === 10
  );
  const helmetStrippedOnKill = Boolean(
    (prevHelmetFlag === 1 || prevHelmetFlag === true) &&
    !(ag && ag.has_helmet)
  );
  const isHeadshot = Boolean(
    (haveInfo && (cInfo.isHeadshot || cInfo.deathClass === 'headshot')) ||
    evHeadshot ||
    trHitKind === 6 ||
    helmetStrippedOnKill
  );

  // 5. Precedence: 'he' > 'melee' > 'shotgun_close' > 'dmr_headshot' > 'rifle'
  let killClass = 'rifle';
  if (isBlast && dMask > 0) {
    killClass = 'he';
  } else if (
    (haveInfo && (cInfo.deathClass === 'melee' || cInfo.killWeapon === 4)) ||
    evMelee ||
    trWeapon === 4 ||
    trHitKind === 9 ||
    trHitKind === 10
  ) {
    killClass = 'melee';
  } else if (
    (haveInfo && (cInfo.deathClass === 'sg' || cInfo.killWeapon === 0)) ||
    evSg ||
    trWeapon === 0
  ) {
    killClass = 'shotgun_close';
  } else if (
    (haveInfo && (cInfo.deathClass === 'dmr' || cInfo.deathClass === 'headshot' || cInfo.killWeapon === 2 || cInfo.isHeadshot)) ||
    evDmr ||
    evHeadshot ||
    trWeapon === 2 ||
    trHitKind === 6 ||
    helmetStrippedOnKill
  ) {
    killClass = 'dmr_headshot';
  }

  const sgPower = Number.isFinite(shotDist) ? clamp(1.28 - shotDist / 12.0, 0.55, 1.25) : 1.12;

  const heldWeapon = (haveInfo && validWeaponId(cInfo.victimWeapon) >= 0)
    ? cInfo.victimWeapon
    : (validWeaponId(ag && ag.weapon) >= 0 ? ag.weapon : validWeaponId(prevWeaponVal));

  const hadHelmet = Boolean(
    prevHelmetFlag === 1 ||
    prevHelmetFlag === true ||
    (ag && ag.has_helmet)
  );

  const popHelmet = (haveInfo && typeof cInfo.helmetPop === 'boolean')
    ? Boolean(cInfo.helmetPop && (dMask & 1) === 0)
    : Boolean(
        hadHelmet &&
        (dMask & 1) === 0 &&
        (
          isHeadshot ||
          killClass === 'dmr_headshot' ||
          (killClass === 'shotgun_close' && (!Number.isFinite(shotDist) || shotDist <= 5.5)) ||
          killClass === 'he'
        )
      );

  return {
    killClass,
    fallAng,
    shotDist,
    sgPower,
    isBackstab,
    isHeadshot,
    isBlast,
    bx,
    bz,
    bDist,
    dMask,
    heldWeapon,
    hadHelmet,
    popHelmet,
    seed,
  };
}

/**
 * Pure deterministic classifier for ballistic torso/flank hits (0 Math.random calls).
 * Returns:
 *   'legacy'      when vicAg is absent (preserves legacy weapon/VFX buffer identity byte-for-byte)
 *   'flank_flesh' when hitKind === 4
 *   'other'       when hitKind !== 3
 *   'armor'       when victim still has armor > 0.5 (Kevlar/SAPI plate soak)
 *   'armor_break' when prevArmorVal > 0.5 and current armor <= 0.5 (plate shattered on this hit)
 *   'flesh'       when victim is unarmored exposed flesh
 */
export function classifyBallisticHit(hitKind, vicAg, prevArmorVal) {
  if (!vicAg) return 'legacy';
  if (hitKind === 4) return 'flank_flesh';
  if (hitKind !== 3) return 'other';
  const curArmor = Number.isFinite(vicAg.armor) ? vicAg.armor : 0;
  const hadArmor = Number.isFinite(prevArmorVal) && prevArmorVal > 0.5;
  if (curArmor > 0.5) return 'armor';
  if (hadArmor && curArmor <= 0.5) return 'armor_break';
  return 'flesh';
}

/**
 * Pure deterministic ray-march behind a hit victim to locate a nearby solid wall for
 * ballistic wall blood back-spatter (0 Math.random calls, zero-alloc when `out` is supplied).
 * Marches d = 0.35..1.35 m in 0.12 m steps along (ux, uz).
 */
export function findBackSpatterWall(isSolidTile, x1, y1, ux, uz, out = null) {
  if (
    typeof isSolidTile !== 'function' ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1) ||
    !Number.isFinite(ux) ||
    !Number.isFinite(uz) ||
    (ux * ux + uz * uz) < 1e-9
  ) {
    return null;
  }
  for (let stepIdx = 0; ; stepIdx++) {
    const d = Math.min(1.35, 0.35 + stepIdx * 0.12);
    if (isSolidTile(x1 + ux * d, y1 + uz * d)) {
      const back = Math.max(0.18, d - 0.10);
      const res = out || { hit: true, wx: 0, wz: 0, dist: 0 };
      res.hit = true;
      res.wx = x1 + ux * back;
      res.wz = y1 + uz * back;
      res.dist = d;
      return res;
    }
    if (d >= 1.35 - 1e-6) break;
  }
  return null;
}

// ---------- Utility Canister Flight Trails, Smoke Vent Jet & Blind Daze Helpers (V3D-6) ----------
/**
 * Pure deterministic per-tick VFX plan for an active thrown utility canister
 * (0 Math.random calls, zero-alloc when `out` is supplied).
 */
export function computeUtilityVfxPlan(kind, elapsed, fuse, ttl, landed, bounced, tick, id, out = null) {
  const k = kind === 'smoke' || kind === 'he' ? kind : 'flash';
  const validInputs = Number.isFinite(elapsed) && elapsed >= 0 && Number.isFinite(ttl) && ttl > 0;
  const f = (Number.isFinite(fuse) && fuse > 0) ? fuse : (CANISTER_FUSE_TICKS[k] || 14);
  const e = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  const tLeft = Number.isFinite(ttl) ? Math.max(0, ttl) : 0;
  const tk = Number.isFinite(tick) ? (tick | 0) : 0;
  const cid = Number.isFinite(id) ? (id | 0) : 0;
  const landTick = canisterLandTick(k, f);
  const heGroundRoll = k === 'he' && validInputs && e >= landTick;
  const heUrgency = heGroundRoll
    ? clamp(1 - Math.max(0, tLeft - 1) / Math.max(1, f - landTick), 0, 1)
    : 0;
  const hePulsePeriod = heUrgency > 0.65 ? 2 : 4;
  const sum = tk + cid;
  const hePulse = heGroundRoll && (((sum % hePulsePeriod) + hePulsePeriod) % hePulsePeriod === 0);
  const emitTrail = validInputs;
  const emitSecondary = emitTrail && ((sum & 1) === 0);
  const res = out || {
    kind: 'flash',
    emitTrail: false,
    emitSecondary: false,
    heGroundRoll: false,
    heUrgency: 0,
    hePulse: false,
    bounceFx: false,
    landFx: false,
  };
  res.kind = k;
  res.emitTrail = emitTrail;
  res.emitSecondary = emitSecondary;
  res.heGroundRoll = heGroundRoll;
  res.heUrgency = heUrgency;
  res.hePulse = hePulse;
  res.bounceFx = Boolean(bounced);
  res.landFx = Boolean(landed);
  return res;
}

/**
 * Pure deterministic nozzle position, vent direction and throttled emission schedule for a
 * grounded M18 smoke canister (0 Math.random calls, zero-alloc when `out` is supplied).
 */
export function computeSmokeVentJet(smX, smY, ttl, tick, seed, out = null) {
  const res = out || {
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
  if (!Number.isFinite(smX) || !Number.isFinite(smY) || !Number.isFinite(ttl)) {
    res.active = false;
    res.env = 0;
    res.nozzleX = 0;
    res.nozzleY = 0;
    res.nozzleZ = 0;
    res.dirX = -1;
    res.dirZ = 0;
    res.emitPuff = false;
    res.emitIgnition = false;
    res.emitEmber = false;
    return res;
  }
  const sd = Number.isFinite(seed) ? seed : hash01(smX * 3.1 + smY * 7.7);
  const tk = Number.isFinite(tick) ? (tick | 0) : 0;
  const sc = clamp(ttl / 10, 0, 1);
  const ageSec = Math.max(0, (SMOKE_TTL_TICKS - ttl) / TICKS_PER_SEC);
  const baseYaw = sd * Math.PI * 2 + Math.exp(-ageSec * 2.4) * 1.8 * (sd > 0.5 ? 1 : -1);
  const offX = (sd - 0.5) * 0.65;
  const offZ = 0.52;
  const canScale = sc * 1.25;
  const dirX = -Math.cos(baseYaw);
  const dirZ = Math.sin(baseYaw);
  const nozzleX = smX + offX + dirX * 0.21 * canScale;
  const nozzleY = 0.125 * canScale;
  const nozzleZ = smY + offZ + dirZ * 0.21 * canScale;
  const env = clamp((ttl - 8) / 28, 0, 1);
  const active = env > 0.05 && sc > 0.001;
  const ageTicks = Math.max(0, SMOKE_TTL_TICKS - ttl);
  res.active = active;
  res.env = env;
  res.nozzleX = nozzleX;
  res.nozzleY = nozzleY;
  res.nozzleZ = nozzleZ;
  res.dirX = dirX;
  res.dirZ = dirZ;
  res.emitPuff = active && (((tk + Math.floor(sd * 17)) & 1) === 0);
  res.emitIgnition = active && ageTicks <= 8;
  res.emitEmber = active && ttl > 20 && (((tk + Math.floor(sd * 13)) & 3) === 0);
  return res;
}

/**
 * Pure deterministic blind/daze onset and orbiting stun-star schedule for a flashed operator
 * (0 Math.random calls, zero-alloc when `out` is supplied).
 */
export function computeBlindDazeState(prevBlind, blind, tick, id, out = null) {
  const b = (Number.isFinite(blind) && blind > 0) ? blind : 0;
  const pb = (Number.isFinite(prevBlind) && prevBlind > 0) ? prevBlind : 0;
  const tk = Number.isFinite(tick) ? (tick | 0) : 0;
  const cid = Number.isFinite(id) ? (id | 0) : 0;
  const onset = pb === 0 && b > 0;
  const sum = tk + cid;
  const ongoing = b > 0 && (((sum % 3) + 3) % 3 === 0);
  const intensity = b > 0 ? clamp(b / 40, 0.35, 1) : 0;
  const twoPi = Math.PI * 2;
  const rawAng = (tk * 0.95) + cid * 1.7;
  const orbitAngle = ((rawAng % twoPi) + twoPi) % twoPi;
  const res = out || { onset: false, ongoing: false, intensity: 0, orbitAngle: 0 };
  res.onset = onset;
  res.ongoing = ongoing;
  res.intensity = intensity;
  res.orbitAngle = orbitAngle;
  return res;
}

/**
 * Pure deterministic per-tick objective VFX plan for planting, arming lock-in, critical
 * countdown escalation, defuse wire-cut micro-arcs, and disarm completion burst
 * (0 Math.random calls, zero-alloc when `out` is supplied).
 */
export function computeObjectiveVfxPlan(
  prevArmed, armed, fuseRem, fuseTotal, siteAProg, siteBProg, defuseProg,
  done, prevDone, winReason, tick, smallStep, out = null,
) {
  const pa = Number.isFinite(prevArmed) ? (prevArmed | 0) : -1;
  const ar = Number.isFinite(armed) ? (armed | 0) : 0;
  const aProg = Number.isFinite(siteAProg) ? siteAProg : 0;
  const bProg = Number.isFinite(siteBProg) ? siteBProg : 0;
  const dProg = Number.isFinite(defuseProg) ? clamp(defuseProg, 0, 1) : 0;
  const isDone = Boolean(done);
  const wasDone = Boolean(prevDone);
  const wr = Number.isFinite(winReason) ? (winReason | 0) : 0;
  const tk = Number.isFinite(tick) ? (tick | 0) : 0;
  const ss = Boolean(smallStep);

  let plantSite = 0;
  if (ar === 0 && !isDone) {
    if (aProg > 0.01 && aProg >= bProg) plantSite = 1;
    else if (bProg > 0.01) plantSite = 2;
  }
  const plantProg = clamp(plantSite === 1 ? aProg : plantSite === 2 ? bProg : 0, 0, 1);
  const strobePeriod = plantProg >= 0.80 ? 2 : plantProg >= 0.45 ? 3 : 4;
  const plantStrobe = plantSite > 0 && ss && ((tk % strobePeriod) === 0);
  const sparkPeriod = plantProg >= 0.70 ? 2 : 3;
  const plantSpark = plantSite > 0 && plantProg > 0.08 && ss && ((tk % sparkPeriod) === 0);
  const plantRing = plantSite > 0 && ss && ((tk % 8) === 0);
  const armLockIn = pa === 0 && ar > 0 && !isDone && ss;
  const hasFuse = Number.isFinite(fuseRem) && Number.isFinite(fuseTotal);
  const urgency = (ar > 0 && !isDone && hasFuse)
    ? clamp(1 - clamp(fuseRem / Math.max(1, fuseTotal), 0, 1), 0, 1)
    : 0;
  const critical = ar > 0 && !isDone && urgency > 0.72;
  const wirePeriod = dProg > 0.65 ? 2 : 3;
  const defuseWireTick = ar > 0 && !isDone && dProg > 0 && ss && ((tk % wirePeriod) === 0);
  const disarmBurst = ss && pa > 0 && ((isDone && !wasDone && wr === 4) || (ar === 0 && !isDone));

  const o = out || {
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
  o.plantSite = plantSite;
  o.plantProg = plantProg;
  o.plantStrobe = plantStrobe;
  o.plantSpark = plantSpark;
  o.plantRing = plantRing;
  o.armLockIn = armLockIn;
  o.urgency = urgency;
  o.critical = critical;
  o.defuseWireTick = defuseWireTick;
  o.disarmBurst = disarmBurst;
  return o;
}

/**
 * Pure deterministic per-tick field-medic triage VFX plan for sim-paced bio-motes,
 * patient HP-uptake pulses, and triage completion relief bursts
 * (0 Math.random calls, zero-alloc when `out` is supplied).
 */
export function computeHealTriagePlan(
  healerId, targetId, active, prevTargetId, hp, prevRawHp, maxHp,
  tick, step, smallStep, newTick, out = null,
) {
  const hId = Number.isFinite(healerId) ? (healerId | 0) : 0;
  const tId = Number.isFinite(targetId) ? (targetId | 0) : -1;
  const act = Boolean(active);
  const ptId = Number.isFinite(prevTargetId) ? (prevTargetId | 0) : -1;
  const hasHp = Number.isFinite(hp);
  const hasPrevHp = Number.isFinite(prevRawHp);
  const hasMaxHp = Number.isFinite(maxHp) && maxHp > 0;
  const curHp = hasHp ? hp : 0;
  const pHp = hasPrevHp ? prevRawHp : -1;
  const mHp = hasMaxHp ? maxHp : 100;
  const tk = Number.isFinite(tick) ? (tick | 0) : 0;
  const st = Number.isFinite(step) ? step : 0;
  const ss = Boolean(smallStep);
  const nt = Boolean(newTick);

  const emitMotes = (act && nt && ss && st > 0 && (((tk + hId) & 1) === 0)) ? 1 : 0;
  const motePhase = bloodHash01(hId * 13 + tId, tk * 7 + 3, 19);
  const hpGainPulse = act && nt && ss && st > 0 && hasHp && hasPrevHp && pHp >= 0
    && curHp > pHp + 0.5 && ((((tk + tId) % 6) + 6) % 6 === 0);
  const completionBurst = !act && ptId >= 0 && nt && ss && st > 0 && hasHp && hasPrevHp && pHp >= 0
    && ((hasMaxHp && curHp >= mHp - 0.5) || curHp > pHp + 0.5);

  const o = out || {
    emitMotes: 0,
    motePhase: 0,
    hpGainPulse: false,
    completionBurst: false,
  };
  o.emitMotes = emitMotes;
  o.motePhase = motePhase;
  o.hpGainPulse = hpGainPulse;
  o.completionBurst = completionBurst;
  return o;
}

// ---- Particle kinds (per-instance float, branched on in the shader).
const K_GLOW = 0; // camera-facing soft disc
const K_SPARK = 1; // velocity-aligned streak, gravity + drag
const K_STAR = 2; // camera-facing spiked flash
const K_CHIP = 3; // tumbling rectangle that bounces once and settles on the floor
const K_RING = 4; // ground-flat expanding ring, clipped to the arena
const K_PUFF = 5; // camera-facing noise puff (dust, powder smoke), lit by the sun
const K_BEAM = 6; // tracer: a head that travels from A to B with a decaying tail
const K_POOL = 7; // ground-flat soft disc: fake light spilled on the floor
const K_CONE = 8; // world-aligned tapered flame (muzzle tongue)
const K_ARC = 9; // ground-parallel crescent revealed by a sweeping head (knife slash)

const STRIDE = 20; // floats per particle: 5 x vec4
const FLOOR_Y = 0.035;
const TRACER_Y = 0.95;
const SMOKE_TTL_TICKS = 160;
const TICKS_PER_SEC = 20;
const LEGACY_FUSE_TICKS = 240;

const MAX_SMOKES = 12;
const MAX_FLASH_CANISTERS = 8;
const MAX_MAGS = 16;
const MAX_HULLS = 24;
const MAX_PLANKS = 24;
const MAX_HEAL_TETHERS = 6;
const MAX_DROPS = 24;
const MAX_GHOSTS = 16;
const MAX_FRAME_RINGS = 20;
const MAX_SOUND_RINGS = 6;
const MAX_NAMEPLATES = 28;
const MAX_DECALS = 1536;
const MAX_GIB_HEAD = 8;
const MAX_GIB_ARM = 16;
const MAX_GIB_LEG = 16;
const MAX_GIB_TORSO = 8;
const MAX_GIB_FLESH = 48;
const RADIO_COS_PITCH = Math.cos((48 * Math.PI) / 180);
const RADIO_SIN_PITCH = Math.sin((48 * Math.PI) / 180);
const NAMEPLATE_CANVAS_W = 512;
const NAMEPLATE_CANVAS_H = 64;

const GLSL_NOISE = /* glsl */ `
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float a = 0.5;
  float s = 0.0;
  float n = 0.0;
  for (int i = 0; i < OCTAVES; i++) {
    s += a * vnoise(p);
    n += a;
    p = p * 2.03 + vec2(17.1, 9.2);
    a *= 0.5;
  }
  return s / n;
}
`;

const PARTICLE_VERT = /* glsl */ `
uniform float uTime;
uniform float uPx;
attribute vec4 iA; // xyz spawn position, w birth time
attribute vec4 iB; // xyz velocity (beam: vector to the end point; cone: direction; arc: the attacker's velocity), w life
attribute vec4 iC; // rgb linear colour (may exceed 1), a opacity
attribute vec4 iD; // size at birth, size at death, gravity (beam: travel time; arc: half span), drag (arc: handedness)
attribute vec4 iE; // kind, seed (arc: heading angle of the arc centre), spin (arc: tilt), aux (arc: tail fraction)
varying vec2 vUv;
varying vec4 vCol;
varying vec4 vK;
varying vec4 vB;
varying vec3 vW;

void main() {
  float age = uTime - iA.w;
  float life = iB.w;
  if (age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float t = age / life;
  int kind = int(iE.x + 0.5);
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec2 q = position.xy;
  vec2 quv = q;
  vec3 P = iA.xyz;
  vec3 V = iB.xyz;
  float grow = 1.0 - (1.0 - t) * (1.0 - t);
  float size = mix(iD.x, iD.y, grow);
  vec3 wp = P;
  vec3 depthAt = P;
  float flatDepth = 0.0;
  vB = vec4(0.0);

  if (kind == ${K_GLOW} || kind == ${K_STAR} || kind == ${K_PUFF}) {
    float k = iD.w;
    float f = k > 0.001 ? (1.0 - exp(-k * age)) / k : age;
    vec3 c = P + V * f;
    c.y -= 0.5 * iD.z * age * age;
    float ang = iE.y * 6.2831 + iE.z * age;
    float cs = cos(ang);
    float sn = sin(ang);
    vec2 r = vec2(q.x * cs - q.y * sn, q.x * sn + q.y * cs);
    wp = c + (camR * r.x + camU * r.y) * size * 2.0;
    depthAt = c + camF * min(size * 0.28, 0.35);
    flatDepth = 1.0;
  } else if (kind == ${K_SPARK}) {
    float k = iD.w;
    float f = k > 0.001 ? (1.0 - exp(-k * age)) / k : age;
    vec3 c = P + V * f;
    c.y -= 0.5 * iD.z * age * age;
    vec3 v = V * exp(-k * age);
    v.y -= iD.z * age;
    if (c.y < ${FLOOR_Y}) {
      c.y = ${FLOOR_Y} + (${FLOOR_Y} - c.y) * 0.3;
      v.y = abs(v.y) * 0.3;
    }
    vec2 d = vec2(dot(v, camR), dot(v, camU));
    float sp = length(d);
    d = sp > 1e-4 ? d / sp : vec2(1.0, 0.0);
    float w = max(size, 1.3 * uPx);
    float len = max(w, min(iE.w * sp, 2.5));
    wp = c + (camR * d.x + camU * d.y) * q.x * len + (camU * d.x - camR * d.y) * q.y * w;
  } else if (kind == ${K_CHIP}) {
    float g = max(iD.z, 0.1);
    float h0 = max(P.y - ${FLOOR_Y}, 0.0);
    float tL = (V.y + sqrt(V.y * V.y + 2.0 * g * h0)) / g;
    vec3 c;
    float spinT;
    float air;
    if (age < tL) {
      c = P + V * age;
      c.y -= 0.5 * g * age * age;
      spinT = age;
      air = 1.0;
    } else {
      vec3 land = P + V * tL;
      land.y = ${FLOOR_Y};
      float vy2 = 0.35 * abs(V.y - g * tL);
      float t2 = 2.0 * vy2 / g;
      float a2 = min(age - tL, t2);
      c = land + vec3(V.x, 0.0, V.z) * 0.4 * a2;
      c.y += vy2 * a2 - 0.5 * g * a2 * a2;
      spinT = tL + a2 * 0.5;
      air = a2 < t2 ? 0.35 : 0.0;
    }
    float ang = iE.y * 6.2831 + iE.z * spinT;
    float cs = cos(ang);
    float sn = sin(ang);
    bool isBlood = iC.r > max(iC.g, iC.b) * 3.0;
    float spNorm = 0.0;
    vec2 r;
    if (isBlood && air > 0.5) {
      vec3 vel = vec3(V.x, V.y - g * age, V.z);
      vec2 dv = vec2(dot(vel, camR), dot(vel, camU));
      float sp = length(dv);
      spNorm = clamp(sp / 8.0, 0.0, 1.0);
      vec2 vd = sp > 1e-3 ? dv / sp : vec2(cs, sn);
      vec2 rawD = mix(vec2(cs, sn), vd, smoothstep(0.35, 1.4, sp));
      float dLen = length(rawD);
      vec2 d = dLen > 1e-4 ? rawD / dLen : vec2(1.0, 0.0);
      vec2 qq = q * vec2(max(iE.w, mix(1.0, 2.25, spNorm)), 0.68);
      r = vec2(qq.x * d.x - qq.y * d.y, qq.x * d.y + qq.y * d.x);
    } else {
      vec2 qq = isBlood ? q * vec2(max(iE.w, 1.08), 0.78) : q * vec2(iE.w, 1.0);
      r = vec2(qq.x * cs - qq.y * sn, qq.x * sn + qq.y * cs);
    }
    float s = max(size, 0.75 * uPx);
    wp = c + (camR * r.x + camU * r.y) * s * 2.0;
    wp.y = max(wp.y, 0.02);
    vB = vec4(ang, air, spNorm, 0.0);
  } else if (kind == ${K_RING} || kind == ${K_POOL}) {
    wp = P + vec3(q.x, 0.0, q.y) * size * 2.0;
  } else if (kind == ${K_BEAM}) {
    float L = length(V);
    vec3 dir = L > 1e-4 ? V / L : vec3(1.0, 0.0, 0.0);
    float hv = age / max(iD.z, 1e-3) * L;
    float hEnd = min(hv, L);
    vec3 cr = cross(dir, camF);
    float crLen = length(cr);
    vec3 side = crLen > 1e-4 ? cr / crLen : camU;
    float w = max(iD.x, (iD.y > 0.0 ? 1.25 : 0.95) * uPx);
    float s = (q.x + 0.5) * hEnd;
    wp = P + dir * s + side * q.y * 2.0 * w;
    vB = vec4(hv, L, iE.w, iD.y);
    vW = vec3(s, 0.0, 0.0);
  } else if (kind == ${K_ARC}) {
    // Ground-parallel quad around the attacker; the fragment shader cuts the crescent out of it.
    // quv is in the attacker's frame: x forward along the arc centre, y toward the attacker's right.
    // The centre travels with the attacker (V), or the trail would be left behind on the body
    // of an operator who slashes while advancing.
    vec2 h = vec2(cos(iE.y), sin(iE.y));
    vec2 o = q * 2.0;
    float R = max(iD.x, 1e-3);
    vec2 l = vec2(dot(o, h), o.y * h.x - o.x * h.y);
    wp = P + vec3(V.x, 0.0, V.z) * age + vec3(o.x, 0.0, o.y) * R;
    wp.y += iE.z * l.y;
    quv = l * 0.5;
    // half span, handedness, band thickness and one pixel, the last two as fractions of the radius.
    // A flat band is foreshortened by the camera pitch, hence the 2.7 px floor.
    vB = vec4(iD.z, iD.w, clamp(max(iD.y, 2.7 * uPx) / R, 0.04, 0.55), clamp(uPx / R, 0.012, 0.06));
  } else {
    float vLen = length(V);
    vec3 dir = vLen > 1e-4 ? V / vLen : vec3(1.0, 0.0, 0.0);
    vec3 cr = cross(dir, camF);
    float crLen = length(cr);
    vec3 side = crLen > 1e-4 ? cr / crLen : camU;
    float pulse = 1.0 - t * 0.40;
    wp = P + dir * (q.x + 0.5) * iD.x * pulse + side * q.y * iD.y * pulse;
  }

  vUv = quv;
  vCol = iC;
  vK = vec4(iE.x, t, iE.y, iE.w);
  if (kind != ${K_BEAM}) vW = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  // Camera-facing discs take one depth, a little in front of their centre, so a big glow
  // is not sliced along the line where its tilted quad would cut through the floor.
  if (flatDepth > 0.5) {
    vec4 dp = projectionMatrix * viewMatrix * vec4(depthAt, 1.0);
    gl_Position.z = (dp.z / max(dp.w, 1e-4)) * gl_Position.w;
  }
}
`;

const PARTICLE_FRAG = /* glsl */ `
uniform vec2 uArena;
uniform vec3 uSun;
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
uniform float uTime;
varying vec2 vUv;
varying vec4 vCol;
varying vec4 vK;
varying vec4 vB;
varying vec3 vW;
${GLSL_NOISE}
float chipCut(vec2 p, float a, float off) {
  return dot(p, vec2(cos(a), sin(a))) - off;
}
void main() {
  int kind = int(vK.x + 0.5);
  float t = vK.y;
  float seed = vK.z;
  float aux = vK.w;
  vec2 uv = vUv;
  float r = length(uv) * 2.0;
  vec3 col = vCol.rgb;
  float a = 0.0;

  if (kind == ${K_GLOW}) {
    // Ultra-soft optical falloff with squared radial vignette + subtle organic breakup
    // so even high-gain HE blasts (HDR.fire * 0.9) never show a circular disc rim.
    float vig = smoothstep(1.0, 0.16, r);
    float vig2 = vig * vig;
    float wN = vnoise(uv * 3.8 + vec2(seed * 17.3, t * 1.4));
    float halo = exp(-r * r * 8.2) * vig2 * (0.86 + 0.28 * wN);
    float core = exp(-r * r * 28.0);
    float warmth = clamp((col.r - col.b) / max(max(col.r, col.b), 1e-3) * 2.4, 0.0, 1.0) * smoothstep(0.08, 0.20, col.g / max(col.r, 1e-3));
    float heat = clamp(exp(-r * r * 11.5) * (1.0 - t * 0.5) + (wN - 0.5) * 0.18, 0.0, 1.0);
    vec3 fireTint = mix(col * vec3(1.15, 0.22, 0.03), col * vec3(1.12, 0.88, 0.52), smoothstep(0.22, 0.88, heat));
    col = mix(col, fireTint, warmth * 0.90);
    a = (0.12 * halo + 0.68 * core) * vig * pow(max(1.0 - t, 1e-4), 1.65);
  } else if (kind == ${K_SPARK}) {
    float d = abs(uv.y) * 2.0;
    float al = uv.x + 0.5;
    a = (1.0 - d) * (1.0 - d) * smoothstep(0.0, 0.55, al) * smoothstep(1.0, 0.88, al);
    a *= 1.0 - t * t;
    col *= mix(0.55, 1.5, al);
  } else if (kind == ${K_STAR}) {
    // Warm combustion (muzzle/HE): non-periodic domain-warped boiling fireball crown
    // (zero periodic sin(ang*N) petals or sausage fingers).
    // Neutral/cool optical (flashbang/shield): blinding core + razor-thin anamorphic glint
    // + delicate diffraction needles (zero grey paint-splatter lobes).
    float warmth = clamp((col.r - col.b) / max(max(col.r, col.b), 1e-3) * 2.6, 0.0, 1.0) * smoothstep(0.08, 0.20, col.g / max(col.r, 1e-3));
    float cool = clamp((col.b - col.r) / max(max(col.r, col.b), 1e-3) * 2.6, 0.0, 1.0);
    float isFire = smoothstep(0.12, 0.42, warmth);
    // Domain-warped Cartesian fire turbulence (2 cheap vnoise taps, zero periodic lobes)
    vec2 wuv = uv * 2.8 + vec2(seed * 19.7, -seed * 11.3);
    float nw1 = vnoise(wuv + vec2(0.0, -t * 2.2));
    vec2 warp = vec2(nw1 - 0.5, vnoise(wuv.yx + vec2(4.3, 1.7 + t * 2.0)) - 0.5);
    float nw2 = vnoise(uv * 6.4 + warp * 2.2 + vec2(seed * 7.9, -t * 3.8));
    float nw3 = vnoise(uv * 11.5 - warp * 1.4 + vec2(-seed * 13.1, t * 2.6));
    float turb = nw1 * 0.42 + nw2 * 0.36 + nw3 * 0.22;
    float fireR = r + (turb - 0.50) * 0.68 - t * 0.16;
    float fireShell = smoothstep(0.76, 0.20, fireR) * smoothstep(0.18, 0.72, turb + (0.48 - r) * 0.9);
    float fireCore = exp(-r * r * 26.0) * (0.85 + 0.30 * nw2);
    float fireWisps = smoothstep(0.68, 0.30, fireR) * smoothstep(0.46, 0.80, nw2 * 0.6 + nw3 * 0.4) * 0.65;
    float fireA = (fireCore * 0.85 + fireShell * 0.72 + fireWisps) * smoothstep(0.96, 0.44, r);
    // Clean optical diffraction flare for flashbang & ballistic shield hits
    float ang = r > 1e-4 ? atan(uv.y, uv.x) : 0.0;
    float lFreq = max(aux, 4.0);
    float optVig = smoothstep(0.95, 0.28, r);
    float flareH = exp(-abs(uv.y) * 72.0) * exp(-abs(uv.x) * 4.4);
    float flareV = exp(-abs(uv.x) * 80.0) * exp(-abs(uv.y) * 8.0) * 0.45;
    float needleBase = abs(cos(ang * (lFreq * 0.5) + seed * 6.2831));
    float needles = pow(max(needleBase, 1e-4), 68.0) * exp(-r * 6.5);
    float optHalo = exp(-r * r * 12.0) * optVig * 0.22;
    float optCore = exp(-r * r * 26.0);
    float optA = (optCore * 0.90 + optHalo + 0.38 * flareH + flareV + 0.22 * needles) * optVig;
    // Rich thermal ramp for fire: smoky crimson rim -> vivid orange -> gold -> monotonic white-hot center
    float peakR = max(col.r, 0.8);
    float fHeat = clamp(1.0 - fireR * 1.45 + (nw2 - 0.5) * 0.38 - t * 0.35, 0.0, 1.0);
    vec3 fireCol = mix(col * vec3(0.42, 0.055, 0.012), col * vec3(1.12, 0.26, 0.03), smoothstep(0.0, 0.34, fHeat));
    fireCol = mix(fireCol, col * vec3(1.15, 0.76, 0.22), smoothstep(0.32, 0.68, fHeat));
    fireCol = mix(fireCol, vec3(1.18, 1.08, 0.90) * peakR, smoothstep(0.68, 0.98, fHeat));
    float peakB = max(col.b, 1.0);
    vec3 coolRamp = mix(col * vec3(0.42, 0.82, 1.25), vec3(1.0, 1.02, 1.05) * peakB, smoothstep(0.24, 0.0, r));
    vec3 optCol = mix(col, coolRamp, cool * 0.85);
    col = mix(optCol, fireCol, isFire);
    a = mix(optA, fireA, isFire) * pow(max(1.0 - t, 1e-4), mix(1.45, 1.95, isFire));
  } else if (kind == ${K_CHIP}) {
    // Material-aware gain-invariant SDF fragments (zero flat rectangles, zero fbm/atan).
    vec2 p = uv * 2.0;
    vec3 c = vCol.rgb;
    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
    float tumble = 0.76 + 0.30 * sin(vB.x * 2.0 + seed * 9.0);
    float air = vB.y;
    if (c.r > max(c.g, c.b) * 3.0) {
      // Wet glossy arterial blood teardrop (+x leading nose, tapered tail) -> compact bead when landed.
      float taper = air > 0.5 ? mix(0.20, 0.86, smoothstep(-0.88, 0.52, p.x)) : 0.74;
      vec2 q = vec2(p.x - (air > 0.5 ? 0.16 : 0.0), p.y / max(taper, 0.15));
      float sd = length(q) - 0.72;
      a = smoothstep(0.08, -0.07, sd);
      float rim = smoothstep(0.05, -0.18, sd);
      float specD = max(0.0, 1.0 - length(p - vec2(0.20, 0.16)) * 2.4);
      float spec = pow(max(specD, 1e-4), 3.0) * step(1e-4, specD);
      col = mix(col * 0.52, col * 1.30, rim) + vec3(0.55, 0.10, 0.10) * spec * mix(0.45, 1.0, air);
      #if defined( TONE_MAPPING )
      col = col * 1.65 + vec3(0.022, 0.002, 0.003);
      #endif
      a *= mix(0.76, 0.96, air) * smoothstep(1.0, air > 0.5 ? 0.52 : 0.28, t);
    } else if (c.b > c.r * 1.8 && c.b > c.g * 1.1) {
      // Frosted polycarbonate shield shard: razor 4-cut polygon + bevel + diagonal specular glint.
      float b = seed * 6.2832;
      float sd = max(max(chipCut(p, b, 0.56), chipCut(p, b + 1.55, 0.42)),
                     max(chipCut(p, b + 3.05, 0.58), chipCut(p, b + 4.75, 0.44)));
      a = smoothstep(0.06, -0.03, sd);
      float bevel = smoothstep(-0.18, -0.02, sd);
      float sheen = smoothstep(0.20, 0.0, abs(p.x * 0.75 + p.y * 0.65 - sin(vB.x + seed * 6.0) * 0.55));
      col = mix(col * 0.78, col * 1.30 + vec3(0.42, 0.70, 0.95), sheen * 0.52 + bevel * 0.28);
      a *= 0.66 * smoothstep(1.0, 0.36, t);
    } else if (c.r > c.g * 1.25 && c.g > c.b * 1.45) {
      // Wood splinter: tapered jagged sliver along x with longitudinal grain streak (contained inside [-1,1]).
      float sk = (hash21(vec2(seed * 13.7, 3.1)) - 0.5) * 0.22;
      float sd = abs(p.y + sk * p.x) * 1.45 + abs(p.x) * 0.88 - 0.78;
      a = smoothstep(0.08, -0.04, sd);
      col *= tumble * (0.85 + 0.28 * sin(p.y * 14.0 + seed * 19.0));
      a *= smoothstep(1.0, 0.40, t);
    } else if (lum < 0.035) {
      // Ceramic / Kevlar plate fragment: jagged matte dark shard with subtle mineral edge catchlight (all corners < 1).
      float b = seed * 6.2832;
      float sd = max(max(chipCut(p, b, 0.50), chipCut(p, b + 1.48, 0.54)),
                     max(chipCut(p, b + 3.02, 0.46), chipCut(p, b + 4.58, 0.52)));
      a = smoothstep(0.07, -0.03, sd);
      float edge = smoothstep(-0.18, -0.02, sd);
      col = col * tumble + vec3(0.042, 0.046, 0.052) * edge;
      a *= 0.92 * smoothstep(1.0, 0.38, t);
    } else {
      // Rough angular concrete / jersey / polymer chunk: 5-cut bevelled mineral fragment.
      float b = seed * 6.2832;
      float sd = max(max(chipCut(p, b, 0.62), chipCut(p, b + 1.28, 0.56)),
                     max(chipCut(p, b + 2.52, 0.62), max(chipCut(p, b + 3.85, 0.52), chipCut(p, b + 5.05, 0.58))));
      a = smoothstep(0.08, -0.04, sd);
      col *= tumble * mix(0.84, 1.14, smoothstep(0.5, -0.5, p.y));
      a *= smoothstep(1.0, 0.40, t);
    }
  } else if (kind == ${K_RING}) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
    float th = max(aux, 0.01);
    float band = clamp(1.0 - abs(r - (1.0 - th)) / th, 0.0, 1.0);
    a = band * band * pow(max(1.0 - t, 1e-4), 1.3);
  } else if (kind == ${K_PUFF}) {
    float n = fbm(uv * 3.2 + seed * 37.0 + vec2(0.0, -t * 0.7));
    float dens = (1.0 - r) + (n - 0.5) * 0.95 - t * 0.32;
    a = smoothstep(0.0, 0.42, dens) * smoothstep(1.0, 0.8, r) * smoothstep(0.0, 0.1, t) * (1.0 - t);
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    vec3 nv = normalize(vec3(uv * 2.0, sqrt(max(0.05, 1.0 - r * r))));
    vec3 nw = camR * nv.x + camU * nv.y + camF * nv.z;
    float ndl = clamp(dot(nw, uSun) * 0.6 + 0.45, 0.0, 1.0);
    col *= uKeyCol * ndl * 0.95 + uSkyCol * 0.3;
    col *= 0.8 + 0.4 * n;
    if (aux > 0.01) {
      float under = smoothstep(0.35, -0.85, nv.y) * pow(max(1.0 - t, 1e-4), 1.35) * (0.65 + 0.55 * n);
      col += vec3(1.55, 0.42, 0.06) * under * aux;
    }
  } else if (kind == ${K_BEAM}) {
    // Aerodynamic supersonic tracer needle: feathered leading nose, razor white-hot core,
    // clean tapering trailing wake (zero blunt square ends).
    float s = vW.x;
    float d = vB.x - s; // distance behind the (virtual) head
    float across = abs(uv.y) * 2.0;
    float nearShooter = smoothstep(0.0, min(0.45, max(vB.y, 1e-3) * 0.25), s);
    float endFade = smoothstep(max(vB.y, 1e-3), max(vB.y - 0.18, 0.0), s);
    if (vB.w > 0.0) {
      float u = clamp(d / max(vB.w, 1e-3), 0.0, 1.0);
      float nose = smoothstep(0.0, 0.18, u);
      float prof = mix(0.20, 0.68, smoothstep(0.0, 0.16, u)) * pow(max(1.0 - u, 1e-4), 0.9);
      float wNorm = across / max(prof, 0.04);
      float core = exp(-wNorm * wNorm * 10.5);
      float halo = exp(-across * across * 4.2) * (1.0 - u);
      float flying = 1.0 - step(vB.y + vB.w * 0.32, vB.x);
      float peak = max(max(col.r, col.g), max(col.b, 1.0));
      col = mix(col, vec3(1.12, 1.06, 0.92) * peak, core * 0.72 * (1.0 - u));
      a = (core + 0.24 * halo) * nose * (1.0 - u) * flying * nearShooter;
    } else {
      float tail = exp(-max(d, 0.0) / max(vB.z, 0.05) * 3.4);
      float headSoft = smoothstep(-0.02, 0.12, d);
      float linger = 0.06 * (1.0 - t) * (1.0 - t);
      float core = exp(-across * across * 16.0);
      float halo = exp(-across * across * 3.6);
      a = (tail * headSoft + linger) * (0.62 * core + 0.32 * halo) * nearShooter * endFade * (1.0 - t * t);
    }
  } else if (kind == ${K_POOL}) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
    #if defined( TONE_MAPPING )
    float poolGain = 0.78;
    #else
    float poolGain = 0.54;
    #endif
    a = max(exp(-r * r * 8.8) - 0.008, 0.0) * smoothstep(0.90, 0.34, r) * pow(max(1.0 - t, 1e-4), 2.0) * poolGain;
  } else if (kind == ${K_ARC}) {
    float th = vB.z;
    float aa = vB.w;
    if (r > 1.0 || r < 1.0 - th - 2.0 * aa) discard;
    float ang = r > 1e-4 ? atan(uv.y, uv.x) : 0.0;
    float s = (vB.x - vB.y * ang) / (2.0 * max(vB.x, 1e-3)); // 0 where the sweep starts, 1 where it ends
    if (s <= 0.0 || s >= 1.0) discard;
    // The head crosses the arc in the first 45% of the life, keeping pace with the rig's knife
    // hand, then keeps going so the tail peels away in the sweep direction instead of freezing.
    float p = t / 0.45;
    float head = p < 1.0 ? 1.0 - pow(max(1.0 - p, 1e-4), 1.3) : 1.0 + (p - 1.0) * 0.55;
    float trail = smoothstep(-0.04, 0.01, head - s) * exp(-max(head - s, 0.0) / max(aux, 0.05)) * pow(max(1.0 - t, 1e-4), 1.3);
    float endTaper = smoothstep(0.0, 0.14, s) * smoothstep(1.0, 0.76, s);
    // Crescent: thickest mid-arc, sharp bright outer edge, soft inner edge.
    float locTh = max(th * (0.22 + 0.78 * sin(s * 3.14159265)), aa * 1.2);
    float rOuter = 1.0 - aa;
    float rim = smoothstep(1.0, rOuter - 0.5 * aa, r);
    float u = clamp((rOuter - 0.5 * aa - r) / max(locTh - 0.5 * aa, aa), 0.0, 1.0);
    a = rim * (1.0 - u) * (1.0 - u) * smoothstep(1.0, 0.85, u) * endTaper * trail;
  } else {
    // Turbulent supersonic muzzle flame tongue with Mach shock-diamond taper & thermal ramp.
    // Tightened natural length (fades out cleanly by x ~ 0.76) so SG/AR plumes feel crisp
    // and explosive instead of flat razor-edged cream triangles.
    float x = clamp((uv.x + 0.5) / 0.76, 0.0, 1.0);
    if (x >= 1.0) discard;
    float n1 = vnoise(vec2(x * 4.2 - t * 3.8 + seed * 19.1, uv.y * 6.5 + seed * 7.3));
    float n2 = vnoise(vec2(x * 8.6 - t * 6.2 + seed * 11.4, uv.y * 12.0 - seed * 5.1));
    float env = pow(max(1.0 - x, 1e-4), 0.82) * (0.24 + 0.76 * smoothstep(0.0, 0.16, x));
    float mach = 1.0 + 0.16 * sin(x * 18.8495) * (1.0 - x);
    float w = max(env * mach * (0.58 + 0.50 * n1), 0.02);
    float d = abs(uv.y) * 2.0 / w;
    float erode = smoothstep(0.20 + 0.44 * x + 0.22 * t, 0.90, n1 * 0.62 + n2 * 0.38 + (1.0 - d) * 0.55);
    float throat = exp(-x * 7.8) * exp(-d * d * 2.8);
    float tipFade = smoothstep(1.0, 0.46, x) * smoothstep(0.0, 0.06, x);
    float heat = clamp((1.0 - x * 1.15) * (1.0 - d * 0.42) * (1.0 - t * 0.42) + (n2 - 0.5) * 0.26, 0.0, 1.0);
    vec3 therm = mix(col * vec3(0.42, 0.07, 0.018), col * vec3(0.95, 0.32, 0.05), smoothstep(0.0, 0.38, heat));
    therm = mix(therm, col * vec3(1.08, 0.72, 0.22), smoothstep(0.35, 0.72, heat));
    therm = mix(therm, vec3(1.18, 1.08, 0.90) * max(col.r, 0.65), smoothstep(0.70, 0.98, heat));
    float diamondWave = max(cos(x * 12.5663 - 0.4), 0.0);
    float diamond = pow(max(diamondWave, 1e-4), 6.0) * exp(-d * d * 6.5) * (1.0 - x);
    col = therm + vec3(0.95, 0.78, 0.45) * diamond * 0.45;
    a = (smoothstep(1.0, 0.14, d) * erode * 0.72 + throat * 0.82) * tipFade * pow(max(1.0 - t, 1e-4), 1.45);
  }

  a *= vCol.a;
  if (a < 0.004) discard;
#ifdef ADDITIVE
  vec3 pCol = col * a;
  #if defined( TONE_MAPPING )
  float pMax = max(pCol.r, max(pCol.g, pCol.b));
  if (pMax > 0.42) {
    float comp = (0.42 + (pMax - 0.42) / (1.0 + (pMax - 0.42) * 1.80)) / max(pMax, 1e-4);
    float pLuma = dot(pCol, vec3(0.2126, 0.7152, 0.0722));
    pCol = max(mix(vec3(pLuma), pCol, 1.35) * comp, vec3(0.0));
  }
  pCol *= 0.62;
  #endif
  gl_FragColor = vec4(pCol, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
#else
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
#endif
}
`;

const SMOKE_VERT = /* glsl */ `
attribute vec4 sP; // xyz centre, w radius
attribute vec4 sQ; // seed, opacity, erosion, shade
attribute vec4 sR; // mode (0 billboard puff, 1 ground haze, 2 ground shadow, 3 ground tactical ring), rotation,
// then puff: its offset from the cloud centre, in cloud radii (x, z); ring: ttlFrac, worldRadius
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vMode;
varying vec3 vW;
varying vec3 vDome;
void main() {
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec2 q = position.xy;
  float cs = cos(sR.y);
  float sn = sin(sR.y);
  vec2 r = vec2(q.x * cs - q.y * sn, q.x * sn + q.y * cs);
  vec3 wp;
  vDome = vec3(0.0, 1.0, 0.0);
  if (sR.x < 0.5) {
    vec3 across = camR * r.x + camU * r.y;
    wp = sP.xyz + across * sP.w * 2.0;
    // Outward direction of the whole cloud at this point: where the puff sits in the dome,
    // plus where this corner sits on the puff. Lighting it makes one mass out of the puffs.
    vDome = vec3(sR.z * 1.6, 0.25 + sP.y / 2.6, sR.w * 1.6) + across * 0.9;
  } else {
    wp = sP.xyz + vec3(r.x, 0.0, r.y) * sP.w * 2.0;
  }
  vUv = q;
  vQ = sQ;
  vMode = sR;
  vW = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const SMOKE_FRAG = /* glsl */ `
uniform float uTime;
uniform float uDensity;
uniform float uPx;
uniform vec2 uArena;
uniform vec3 uSun;
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
uniform vec3 uAlbedo;
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vMode;
varying vec3 vW;
varying vec3 vDome;
${GLSL_NOISE}
void main() {
  vec2 uv = vUv;
  float r = length(uv) * 2.0;
  if (r > 1.0) discard;
  float seed = vQ.x;
  float erosion = vQ.z;
  vec2 sv = vec2(seed * 13.7, seed * 7.3);
  float tt = uTime * 0.07;
  float a;
  vec3 col;
  if (vMode.x > 0.5 && (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y)) discard;
  if (vMode.x > 2.5) {
    // Ground-level tactical LOS occlusion perimeter ring: 24 crisp dashes + 4 cardinal micro-ticks.
    float worldR = max(vMode.w, 0.5);
    float px = clamp(uPx, 0.02, 0.22);
    float aa = clamp(px * 1.15, 0.03, 0.14) / worldR;
    float band = clamp(px * 2.5, 0.10, 0.24) / worldR;
    float haloPad = clamp(px * 1.5, 0.06, 0.15) / worldR;
    float rOuter = 1.0 - haloPad;
    float rInner = rOuter - band;
    float tickLen = clamp(0.42 / worldR, 0.07, 0.14);
    float tickHalf = band * 0.52;

    float ang = r > 1e-4 ? atan(uv.y, uv.x) : 0.0;
    float seg = fract((ang / 6.2831853 + 1.0) * 24.0);
    float segAa = clamp((px / worldR) * 3.82, 0.02, 0.10);
    float dash = smoothstep(0.18 - segAa, 0.18 + segAa, seg) * (1.0 - smoothstep(0.82 - segAa, 0.82 + segAa, seg));
    float ringBand = smoothstep(rInner - aa, rInner + aa * 0.5, r) * (1.0 - smoothstep(rOuter - aa * 0.5, rOuter + aa, r));

    vec2 p2 = uv * 2.0;
    float cardDist = min(abs(p2.x), abs(p2.y));
    float tickW = 1.0 - smoothstep(max(0.0, tickHalf - aa * 0.5), tickHalf + aa, cardDist);
    float tickR = smoothstep(rInner - tickLen - aa, rInner - tickLen + aa * 0.5, r) * (1.0 - smoothstep(rOuter - aa * 0.5, rOuter + aa, r));
    float ticks = tickW * tickR;

    float haloOuter = 1.0 - smoothstep(rOuter + haloPad * 0.1, 1.0, r);
    float haloRing = smoothstep(rInner - haloPad - aa, rInner - haloPad * 0.2, r) * haloOuter;
    float haloTick = (1.0 - smoothstep(tickHalf + haloPad * 0.2, tickHalf + haloPad + aa, cardDist))
      * smoothstep(rInner - tickLen - haloPad - aa, rInner - tickLen - haloPad * 0.2, r)
      * haloOuter;
    float halo = max(haloRing, haloTick);
    float fg = clamp(max(ringBand * dash, ticks), 0.0, 1.0);

    float ttlFrac = vMode.z;
    float lowPulse = ttlFrac < 0.22 ? (0.62 + 0.38 * sin(uTime * 11.0)) : 1.0;
    float ttlFade = mix(0.42, 1.0, clamp(ttlFrac / 0.22, 0.0, 1.0));
    float vis = vQ.y * ttlFade * lowPulse;
    float aBg = halo * 0.56 * vis;
    float aFg = fg * 0.90 * vis;
    a = aFg + aBg * (1.0 - aFg);
    vec3 bgCol = vec3(0.02, 0.03, 0.05);
    vec3 fgCol = vec3(0.58, 0.72, 0.88);
    col = a > 1e-4 ? (fgCol * aFg + bgCol * aBg * (1.0 - aFg)) / a : fgCol;
  } else if (vMode.x > 1.5) {
    // Contact shadow the cloud casts on the floor.
    float n = fbm(uv * 2.6 + sv + vec2(tt, 0.0));
    a = smoothstep(0.0, 0.7, (1.0 - r) + (n - 0.5) * 0.5 - erosion * 0.6) * smoothstep(1.0, 0.8, r) * vQ.y;
    col = vec3(0.0);
  } else {
    float n1 = fbm(uv * 2.3 + sv + vec2(tt, -tt * 1.6));
    float n2 = fbm(uv * 4.6 - sv * 1.3 + vec2(-tt * 1.3, -tt * 2.3) + n1 * 0.9);
    float n = mix(n1, n2, 0.55);
    float dens = (1.0 - r * r * 0.92) + (n - 0.5) * 0.95 - erosion;
    // Softer outer feather + dome-dominant lighting merges overlapping puffs into one mass.
    float edgeFade = smoothstep(-0.6, 0.0, vW.x) * smoothstep(uArena.x + 0.6, uArena.x, vW.x)
      * smoothstep(-0.6, 0.0, vW.z) * smoothstep(uArena.y + 0.6, uArena.y, vW.z);
    a = smoothstep(0.02, 0.58, dens) * smoothstep(1.0, 0.56, r) * (vMode.x > 0.5 ? 1.0 : edgeFade);
    vec3 nw;
    float lit = 1.0;
    if (vMode.x < 0.5) {
      vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
      vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
      vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
      vec2 bump = (vec2(n1, n2) - 0.5) * 0.55;
      vec3 nv = normalize(vec3(uv * 1.4 + bump, 0.75 + sqrt(max(0.0, 1.0 - r * r))));
      float domeLen = length(vDome);
      vec3 dome = domeLen > 1e-4 ? vDome / domeLen : vec3(0.0, 1.0, 0.0);
      vec3 nwRaw = (camR * nv.x + camU * nv.y + camF * nv.z) * 0.22 + dome * 1.1;
      float nwLen = length(nwRaw);
      nw = nwLen > 1e-4 ? nwRaw / nwLen : vec3(0.0, 1.0, 0.0);
      // the side of the cloud turned away from the sun sits in the cloud's own shade
      lit = mix(0.74, 1.0, smoothstep(-0.45, 0.45, dot(dome, uSun)));
      a *= smoothstep(0.0, 0.5, vW.y); // soft contact where the billboard meets the floor
    } else {
      nw = normalize(vec3((n1 - 0.5) * 0.5, 1.0, (n2 - 0.5) * 0.5));
      a *= 0.8;
    }
    float ndl = clamp(dot(nw, uSun) * 0.42 + 0.58, 0.0, 1.0);
    float cavity = 0.80 + 0.26 * n2;
    col = uAlbedo * (uKeyCol * ndl * 0.92 * lit + uSkyCol * (0.22 + 0.10 * nw.y)) * cavity * vQ.w;
    a *= vQ.y * uDensity;
  }
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

const DECAL_VERT = /* glsl */ `
uniform float uKeyMin;
uniform float uKeyMax;
attribute vec4 dP; // xyz, w radius
attribute vec4 dQ; // rotation, kind, tick key, seed
attribute vec4 dC; // rgb, opacity
attribute vec4 dN; // outward normal xyz, maxY (floor: 0,1,0,0)
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vCol;
varying vec3 vW;
varying vec4 vN;
void main() {
  if (dQ.z < uKeyMin || dQ.z > uKeyMax) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 q = position.xy;
  int kind = int(dQ.y + 0.5);
  // Elongate directional blood splatters (kind 4) and concrete drag smears (kind 6) along travel axis (+x)
  vec2 qs = q;
  if (kind == 4) qs = vec2(q.x * 1.48, q.y * 1.02);
  else if (kind == 6) qs = vec2(q.x * 1.92, q.y * 0.62);
  vec3 wp;
  if (kind == 0 || kind == 7) {
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    // Keep wall blood drips (kind 7) gravity-aligned (+Y up) regardless of horizontal shot angle.
    float wallAng = (kind == 7) ? clamp((dQ.w - 0.5) * 0.20, -0.10, 0.10) : dQ.x;
    float wc = cos(wallAng);
    float ws = sin(wallAng);
    vec2 wr = vec2(qs.x * wc - qs.y * ws, qs.x * ws + qs.y * wc);
    float nLen = length(dN.xz);
    vec3 n = nLen > 0.1 ? vec3(dN.x / nLen, 0.0, dN.z / nLen) : vec3(0.0, 0.0, 1.0);
    float fLen = length(camF);
    vec3 camFN = fLen > 1e-4 ? camF / fLen : vec3(0.0, 0.743, 0.669);
    // Align flush only when the wall face projects well to camera (S/N faces).
    // E/W faces are 0 px edge-on in north-up 0-yaw ortho: keep camera-facing so hits stay visible.
    if (dN.y <= 0.5 && nLen > 0.1 && abs(dot(n, camFN)) > 0.35) {
      vec3 up = vec3(0.0, 1.0, 0.0);
      vec3 right = vec3(n.z, 0.0, -n.x);
      wp = dP.xyz + (right * wr.x + up * wr.y) * dP.w * 2.0;
    } else {
      wp = dP.xyz + (camR * wr.x + camU * wr.y) * dP.w * 2.0;
    }
  } else {
    float cs = cos(dQ.x);
    float sn = sin(dQ.x);
    vec2 r = vec2(qs.x * cs - qs.y * sn, qs.x * sn + qs.y * cs);
    wp = dP.xyz + vec3(r.x, 0.0, r.y) * dP.w * 2.0;
  }
  vUv = q;
  vQ = dQ;
  vCol = dC;
  vW = wp;
  vN = dN;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

// Decal kinds: 0 wall pock (S/N flush, E/W camera-facing), 1 ground scorch, 2 ground debris specks, 3 ground pock,
// 4 directional arterial blood splatter fan, 5 irregular organic blood pool,
// 6 blood drag smear / skid trail, 7 wall blood splat (gravity-down drips).
const DECAL_FRAG = /* glsl */ `
uniform vec3 uSun;
uniform vec2 uArena;
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vCol;
varying vec3 vW;
varying vec4 vN;
${GLSL_NOISE}
void main() {
  vec2 uv = vUv;
  float r = length(uv) * 2.0;
  if (r > 1.0) discard;
  if (vN.y > 0.5) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
  } else if (length(vN.xz) > 0.1) {
    if (vW.y < 0.02 || (vN.w > 0.0 && vW.y > vN.w)) discard;
  }
  int kind = int(vQ.y + 0.5);
  float seed = vQ.w;
  vec3 col = vCol.rgb;
  float a;
  float sunCs = cos(vQ.x);
  float sunSn = sin(vQ.x);
  float sLen = length(uSun.xz);
  vec2 sunXZ = sLen > 1e-4 ? uSun.xz / sLen : vec2(-0.8, -0.6);
  if (kind == 1) {
    float n = fbm(uv * 4.5 + seed * 23.0);
    a = smoothstep(0.0, 0.65, (1.0 - r) + (n - 0.5) * 0.8);
    col *= 0.6 + 0.8 * n;
  } else if (kind == 2) {
    float n = vnoise(uv * 15.0 + seed * 31.0);
    float n2 = vnoise(uv * 5.0 + seed * 11.0);
    a = smoothstep(0.64, 0.74, n) * smoothstep(1.0, 0.25, r) + 0.22 * smoothstep(1.0, 0.0, r) * n2;
    col *= 0.6 + 0.8 * hash21(floor(uv * 15.0 + seed * 31.0));
  } else if (kind == 4) {
    // Directional arterial splatter fan: impact hub at -x, fanned spray & droplets along +x
    vec2 p = uv * 2.0;
    vec2 q = p + vec2(0.42, 0.0);
    float dist = length(q);
    float ang = dist > 1e-4 ? atan(q.y, q.x) : 0.0;
    float n1 = fbm(uv * 6.5 + seed * 29.0);
    float n2 = vnoise(vec2(ang * 8.0 + seed * 41.0, dist * 3.8 + seed * 17.0));
    float hub = 1.0 - smoothstep(0.16, 0.40, length(q * vec2(1.12, 1.48)) + (n1 - 0.5) * 0.42);
    float fanCone = smoothstep(0.95, 0.12, abs(ang)) * smoothstep(1.42, 0.24, dist);
    float streaks = smoothstep(0.42, 0.72, n2 * 0.7 + n1 * 0.3) * fanCone;
    vec2 dg = uv * 11.5 + seed * 37.0;
    float dh = hash21(floor(dg));
    float dd = length(fract(dg) - 0.5);
    float drops = smoothstep(0.34, 0.08, dd) * step(0.64, dh) * smoothstep(1.0, 0.18, r) * smoothstep(1.30, 0.15, abs(ang));
    a = clamp(max(hub * 0.96, max(streaks * 0.90, drops * 0.94)), 0.0, 1.0);
    float core = clamp(hub * 0.85 + streaks * 0.35, 0.0, 1.0);
    col = mix(col * 1.12, col * 0.42, core * 0.78);
    vec2 dirW = vec2(uv.x * sunCs - uv.y * sunSn, uv.x * sunSn + uv.y * sunCs);
    float dLen = length(dirW);
    float sd = clamp(dot(dLen > 1e-4 ? dirW / dLen : vec2(1.0, 0.0), sunXZ), 0.0, 1.0);
    float sheen = pow(max(sd, 1e-4), 4.0) * step(1e-4, sd);
    col += vec3(0.14, 0.022, 0.024) * sheen * hub * 0.6;
  } else if (kind == 5) {
    // Organic multi-lobed wet blood pool with coagulated center and perimeter droplets
    vec2 sd = vec2(seed * 23.1, seed * 41.7);
    vec2 warp = vec2(fbm(uv * 4.2 + sd), fbm(uv * 4.2 + sd + vec2(4.7, 2.3))) - 0.5;
    vec2 wp = uv * 2.0 + warp * 0.55;
    float nFine = vnoise(wp * 4.5 + sd * 1.7);
    float d = length(wp) - (0.64 + (nFine - 0.5) * 0.22);
    float pool = 1.0 - smoothstep(-0.06, 0.06, d);
    float core = smoothstep(0.04, -0.34, d);
    float meniscus = smoothstep(0.05, -0.02, d) * smoothstep(-0.18, -0.02, d);
    vec2 sg = uv * 9.5 + sd * 0.6;
    float sh = hash21(floor(sg));
    float sdist = length(fract(sg) - 0.5);
    float drops = smoothstep(0.26, 0.06, sdist) * step(0.80, sh) * smoothstep(1.0, 0.45, r);
    a = clamp(max(pool, drops * 0.86), 0.0, 1.0);
    col = mix(col * 1.12, col * 0.42, core * 0.78 + meniscus * 0.22);
    vec2 dirW = vec2(wp.x * sunCs - wp.y * sunSn, wp.x * sunSn + wp.y * sunCs);
    float dLen = length(dirW);
    float sdn = clamp(dot(dLen > 1e-4 ? dirW / dLen : vec2(1.0, 0.0), sunXZ), 0.0, 1.0);
    float sheen = pow(max(sdn, 1e-4), 5.0) * step(1e-4, sdn);
    col += vec3(0.18, 0.028, 0.032) * sheen * meniscus * 0.7;
  } else if (kind == 6) {
    // Concrete blood drag smear / limb skid trail: parallel brushed streaks tapering along x
    vec2 p = uv * 2.0;
    float taper = smoothstep(1.0, 0.22, abs(p.x));
    float halfW = mix(0.28, 0.66, smoothstep(-0.9, 0.5, p.x)) * taper;
    float across = smoothstep(halfW + 0.12, halfW * 0.18, abs(p.y));
    float st1 = vnoise(vec2(p.x * 2.4 + seed * 19.0, p.y * 10.5 + seed * 31.0));
    float st2 = vnoise(vec2(p.x * 5.8 + seed * 7.0, p.y * 19.0 + seed * 13.0));
    float fibers = smoothstep(0.22, 0.74, st1 * 0.68 + st2 * 0.32);
    a = clamp(across * fibers * taper * 0.94, 0.0, 1.0);
    col *= mix(0.55, 1.05, st1);
  } else if (kind == 7) {
    // High-velocity wall blood splat (camera-facing) with downward drip streaks
    vec2 p = uv * 2.0;
    float n = fbm(uv * 6.0 + seed * 33.0);
    float core = 1.0 - smoothstep(0.28, 0.62, r + (n - 0.5) * 0.45);
    float drip = smoothstep(0.35, -0.85, p.y) * smoothstep(0.42, 0.05, abs(p.x)) * smoothstep(0.44, 0.72, vnoise(vec2(p.x * 11.0 + seed * 29.0, p.y * 2.2)));
    a = clamp(max(core, drip * 0.85) * smoothstep(1.0, 0.78, r), 0.0, 1.0);
    col = mix(col * 1.1, col * 0.48, core * 0.65);
  } else {
    float n = vnoise(uv * 7.0 + seed * 19.0);
    float pit = smoothstep(0.52, 0.22, r + (n - 0.5) * 0.25);
    float rim = smoothstep(1.0, 0.7, r) * smoothstep(0.3, 0.55, r) * (0.35 + 0.65 * n);
    a = max(pit * 0.9, rim * 0.6);
    col = mix(col, vec3(0.012, 0.012, 0.014), pit);
  }
  // Lift dark venous blood cores on ACES low/no-float-rt tier (keeps AgX med/high untouched).
  #if defined( TONE_MAPPING )
  if (kind >= 4 && kind <= 7) col = col * 1.75 + vec3(0.028, 0.002, 0.003);
  #endif
  a *= vCol.a;
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

const GHOST_HOLO_VERT = /* glsl */ `
varying vec3 vViewNormal;
varying vec3 vViewDir;
varying float vLocalY;
void main() {
  vLocalY = position.y;
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  vec3 rawN = normalMatrix * normal;
  float nLen = length(rawN);
  vViewNormal = nLen > 1e-4 ? rawN / nLen : vec3(0.0, 1.0, 0.0);
  vec3 rawV = -mvPos.xyz;
  float vLen = length(rawV);
  vViewDir = (projectionMatrix[3][3] > 0.5) ? vec3(0.0, 0.0, 1.0) : (vLen > 1e-4 ? rawV / vLen : vec3(0.0, 0.0, 1.0));
  gl_Position = projectionMatrix * mvPos;
}
`;

const GHOST_HOLO_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vViewNormal;
varying vec3 vViewDir;
varying float vLocalY;
void main() {
  float nLen = length(vViewNormal);
  vec3 n = nLen > 1e-4 ? vViewNormal / nLen : vec3(0.0, 1.0, 0.0);
  if (!gl_FrontFacing) n = -n;
  float vLen = length(vViewDir);
  vec3 vd = vLen > 1e-4 ? vViewDir / vLen : vec3(0.0, 0.0, 1.0);
  float ndv = abs(dot(n, vd));
  // Tight grazing Fresnel rim so ortho side faces stay clean while silhouettes glow.
  float rim = smoothstep(0.42, 0.96, 1.0 - ndv);
  float scan = 0.74 + 0.26 * sin(vLocalY * 44.0 - uTime * 5.5);
  float fine = 0.88 + 0.12 * sin(vLocalY * 115.0 + uTime * 2.2);
  float baseFade = smoothstep(0.24, 0.40, vLocalY);
  float holo = (0.38 + 1.35 * rim) * scan * fine * baseFade;
  vec3 col = uColor * (0.95 + 0.85 * rim);
  float a = clamp(uOpacity * holo, 0.0, 0.92);
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const HEAL_TETHER_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewDir;
void main() {
  vUv = uv;
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  vec3 rawN = normalMatrix * normal;
  float nLen = length(rawN);
  vViewNormal = nLen > 1e-4 ? rawN / nLen : vec3(0.0, 1.0, 0.0);
  vec3 rawV = -mvPos.xyz;
  float vLen = length(rawV);
  vViewDir = (projectionMatrix[3][3] > 0.5) ? vec3(0.0, 0.0, 1.0) : (vLen > 1e-4 ? rawV / vLen : vec3(0.0, 0.0, 1.0));
  gl_Position = projectionMatrix * mvPos;
}
`;

const HEAL_TETHER_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewDir;
void main() {
  float endFade = smoothstep(0.0, 0.14, vUv.y) * smoothstep(1.0, 0.86, vUv.y);
  float nLen = length(vViewNormal);
  vec3 n = nLen > 1e-4 ? vViewNormal / nLen : vec3(0.0, 1.0, 0.0);
  float vLen = length(vViewDir);
  vec3 vd = vLen > 1e-4 ? vViewDir / vLen : vec3(0.0, 0.0, 1.0);
  float ndv = abs(dot(n, vd));
  float theta = vUv.x * 6.2831853;
  float helix = (vUv.y * 5.0 - uTime * 2.2) * 6.2831853;
  float strandA = pow(max(0.5 + 0.5 * cos(theta + helix), 1e-4), 5.0);
  float strandB = pow(max(0.5 + 0.5 * cos(-theta + helix + 3.1415926), 1e-4), 5.0);
  float braid = clamp(strandA + strandB, 0.0, 1.0);
  float flow = fract(vUv.y * 3.5 - uTime * 2.1);
  float packet = smoothstep(0.0, 0.14, flow) * smoothstep(0.42, 0.16, flow);
  float core = pow(max(ndv, 1e-4), 3.5) * 0.24;
  float a = clamp(endFade * (core + braid * (0.34 + 0.30 * packet)) * (0.55 + 0.45 * ndv), 0.0, 0.58);
  if (a < 0.004) discard;
  gl_FragColor = vec4(uColor * (0.65 + 0.35 * packet), a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _col = new THREE.Color();
const _bakeM4 = new THREE.Matrix4();
const _bakeQ = new THREE.Quaternion();
const _bakeE = new THREE.Euler();
const _bakeP = new THREE.Vector3();
const _bakeS = new THREE.Vector3();
const _bakeCol = new THREE.Color();
const _magDummy = new THREE.Object3D();
function lin(hex, gain = 1) {
  _col.setHex(hex);
  return [_col.r * gain, _col.g * gain, _col.b * gain];
}
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function rnd(lo, hi) {
  return lo + Math.random() * (hi - lo);
}
function hash01(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}
function soundVisualRadius(rawR) {
  const r = Math.max(0, Number(rawR) || 0);
  return clamp(1.6 + Math.log2(1 + r) * 1.15, 1.6, 5.6);
}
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
function hexCss(hex) {
  return `#${hex.toString(16).padStart(6, '0')}`;
}
function createUnitCircleLineGeometry(segments) {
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
function createCornerBracketGeometry(halfSize, legLen) {
  const r = halfSize;
  const l = legLen;
  const positions = new Float32Array([
    -r, 0, -r, -r + l, 0, -r, -r, 0, -r, -r, 0, -r + l,
    r, 0, -r, r - l, 0, -r, r, 0, -r, r, 0, -r + l,
    -r, 0, r, -r + l, 0, r, -r, 0, r, -r, 0, r - l,
    r, 0, r, r - l, 0, r, r, 0, r, r, 0, r - l,
  ]);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geom;
}

function mergePropParts(parts, withColorGlow) {
  let nVerts = 0;
  let nIdx = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    _bakeE.set(p.rx || 0, p.ry || 0, p.rz || 0);
    _bakeQ.setFromEuler(_bakeE);
    _bakeP.set(p.px || 0, p.py || 0, p.pz || 0);
    _bakeS.set(p.sx ?? 1, p.sy ?? 1, p.sz ?? 1);
    _bakeM4.compose(_bakeP, _bakeQ, _bakeS);
    p.g.applyMatrix4(_bakeM4);
    if (!p.g.attributes.normal) p.g.computeVertexNormals();
    nVerts += p.g.attributes.position.count;
    nIdx += p.g.index ? p.g.index.count : p.g.attributes.position.count;
  }
  const index = nVerts > 65535 ? new Uint32Array(nIdx) : new Uint16Array(nIdx);
  const pos = new Float32Array(nVerts * 3);
  const nor = new Float32Array(nVerts * 3);
  const col = withColorGlow ? new Float32Array(nVerts * 3) : null;
  const glow = withColorGlow ? new Float32Array(nVerts) : null;
  let vo = 0;
  let io = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const g = p.g;
    const pa = g.attributes.position;
    const na = g.attributes.normal;
    let cr = 0;
    let cg = 0;
    let cb = 0;
    const gl = p.glow || 0;
    if (withColorGlow) {
      _bakeCol.setHex(p.hex ?? 0x9aa4b2);
      // Keep non-emissive linear vertex colors strictly < 0.74 for low-tier & bloom parity.
      const cap = gl > 0 ? 1.0 : 0.73;
      cr = Math.min(_bakeCol.r, cap);
      cg = Math.min(_bakeCol.g, cap);
      cb = Math.min(_bakeCol.b, cap);
    }
    for (let v = 0; v < pa.count; v++) {
      const k = (vo + v) * 3;
      pos[k] = pa.getX(v);
      pos[k + 1] = pa.getY(v);
      pos[k + 2] = pa.getZ(v);
      nor[k] = na.getX(v);
      nor[k + 1] = na.getY(v);
      nor[k + 2] = na.getZ(v);
      if (withColorGlow) {
        col[k] = cr;
        col[k + 1] = cg;
        col[k + 2] = cb;
        glow[vo + v] = gl;
      }
    }
    const ia = g.index;
    const cnt = ia ? ia.count : pa.count;
    for (let j = 0; j < cnt; j++) index[io + j] = vo + (ia ? ia.getX(j) : j);
    io += cnt;
    vo += pa.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  if (withColorGlow) {
    out.setAttribute('color', new THREE.BufferAttribute(col, 3));
    out.setAttribute('glow', new THREE.BufferAttribute(glow, 1));
  }
  out.computeBoundingSphere();
  return out;
}

// Sculpting helpers for high-detail tactical props (disposed cleanly by mergePropParts).
function vfxChamferBox(w, h, d, bevel = 0.008, bevelSegs = 1) {
  const b = Math.min(bevel, w * 0.35, h * 0.35, d * 0.35);
  const iw = Math.max(0.001, w - b * 2);
  const ih = Math.max(0.001, h - b * 2);
  const id = Math.max(0.001, d - b * 2);
  const hw = iw * 0.5;
  const hh = ih * 0.5;
  const sh = new THREE.Shape();
  sh.moveTo(-hw, -hh); sh.lineTo(hw, -hh); sh.lineTo(hw, hh); sh.lineTo(-hw, hh); sh.closePath();
  const g = new THREE.ExtrudeGeometry(sh, { depth: id, bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: bevelSegs, curveSegments: 1 });
  g.translate(0, 0, -id * 0.5);
  return g;
}
function vfxExtrudeXY(pts, depth, bevel = 0.004, bevelSegs = 1) {
  const sh = new THREE.Shape();
  sh.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) sh.lineTo(pts[i][0], pts[i][1]);
  sh.closePath();
  const b = Math.min(bevel, depth * 0.35);
  const id = Math.max(0.001, depth - b * 2);
  const g = new THREE.ExtrudeGeometry(sh, { depth: id, bevelEnabled: b > 0, bevelThickness: b, bevelSize: b, bevelSegments: bevelSegs, curveSegments: 2 });
  g.translate(0, 0, -id * 0.5);
  return g;
}
function vfxLatheY(profile, segs = 14) {
  return new THREE.LatheGeometry(profile.map((p) => new THREE.Vector2(Math.max(0, p[0]), p[1])), segs);
}

// Differentiated M84 flashbang / M18 smoke / M67 HE tactical canisters (1 draw call, < 1999 verts).
function buildCanisterGeometry(kind) {
  const mode = kind === true ? 'smoke' : (kind === false ? 'flash' : kind);
  if (mode === 'he') {
    // M67 frag grenade: authentic matte olive-drab spherical body + crimped steel fuze neck + painted red ID band + curved spoon + pull-ring + spark crown.
    return mergePropParts([
      { g: new THREE.SphereGeometry(0.125, 14, 10), hex: 0x465232, glow: 0 },
      { g: new THREE.CylinderGeometry(0.116, 0.128, 0.038, 14, 1, true), hex: 0xc93838, glow: 0.42, py: 0.048 },
      { g: new THREE.TorusGeometry(0.124, 0.006, 4, 14), hex: 0x2a3038, glow: 0, rx: Math.PI / 2 },
      { g: new THREE.CylinderGeometry(0.050, 0.068, 0.066, 12), hex: 0x353b44, glow: 0, py: 0.148 },
      { g: new THREE.CylinderGeometry(0.056, 0.056, 0.014, 10), hex: 0x626c78, glow: 0, py: 0.132 },
      { g: vfxExtrudeXY([[0.0, 0.168], [0.095, 0.178], [0.142, 0.095], [0.156, -0.025], [0.132, -0.028], [0.118, 0.085], [0.078, 0.155], [0.0, 0.152]], 0.040, 0.004, 1), hex: 0x2b313a, glow: 0 },
      { g: new THREE.TorusGeometry(0.042, 0.009, 5, 12), hex: 0x8d97a6, glow: 0, px: -0.074, py: 0.166, ry: 0.28 },
      { g: new THREE.OctahedronGeometry(0.072, 0), hex: 0xffffff, glow: 1.0, py: 0.20 },
      { g: new THREE.OctahedronGeometry(0.060, 0), hex: 0xffffff, glow: 1.0, py: 0.20, rx: 0.785, ry: 0.785 },
    ], true);
  }
  if (mode === 'smoke') {
    // M18 smoke canister: rolled-seam matte steel cylinder + dual bead crimps + sage/emerald ID band + stamped vent cap + curved spoon + pull-ring.
    return mergePropParts([
      { g: vfxLatheY([[0.0, -0.172], [0.104, -0.172], [0.114, -0.154], [0.104, -0.138], [0.104, 0.138], [0.114, 0.154], [0.104, 0.172], [0.064, 0.208], [0.0, 0.208]], 14), hex: 0x4f5862, glow: 0 },
      { g: new THREE.CylinderGeometry(0.112, 0.112, 0.096, 14, 1, true), hex: 0x169c70, glow: 0.34 },
      { g: new THREE.CylinderGeometry(0.114, 0.114, 0.024, 14, 1, true), hex: 0x2d333c, glow: 0, py: 0.152 },
      { g: new THREE.CylinderGeometry(0.114, 0.114, 0.024, 14, 1, true), hex: 0x2d333c, glow: 0, py: -0.152 },
      { g: new THREE.CylinderGeometry(0.056, 0.062, 0.028, 12), hex: 0x353b44, glow: 0, py: 0.184 },
      { g: vfxExtrudeXY([[0.0, 0.212], [0.095, 0.214], [0.134, 0.132], [0.140, -0.056], [0.118, -0.056], [0.112, 0.125], [0.076, 0.194], [0.0, 0.194]], 0.040, 0.004, 1), hex: 0x2b313a, glow: 0 },
      { g: new THREE.TorusGeometry(0.042, 0.009, 5, 12), hex: 0x8d97a6, glow: 0, px: -0.074, py: 0.194, ry: 0.28 },
      { g: new THREE.OctahedronGeometry(0.060, 0), hex: 0xffffff, glow: 1.0, py: 0.20 },
      { g: new THREE.OctahedronGeometry(0.048, 0), hex: 0xffffff, glow: 1.0, py: 0.20, rx: 0.785, ry: 0.785 },
    ], true);
  }
  // M84 stun flashbang: matte parkerized steel cylinder + machined end-caps + knurled vent grooves + crisp cyan ID band + curved spoon + pull-ring.
  return mergePropParts([
    { g: new THREE.CylinderGeometry(0.098, 0.098, 0.30, 14), hex: 0x6f7a88, glow: 0 },
    { g: new THREE.CylinderGeometry(0.116, 0.116, 0.038, 12), hex: 0x2b313a, glow: 0, py: 0.130 },
    { g: new THREE.CylinderGeometry(0.116, 0.116, 0.038, 12), hex: 0x2b313a, glow: 0, py: -0.130 },
    { g: new THREE.CylinderGeometry(0.109, 0.109, 0.078, 14, 1, true), hex: 0x289ed6, glow: 0.40 },
    { g: new THREE.CylinderGeometry(0.105, 0.105, 0.020, 14, 1, true), hex: 0x62c2f0, glow: 0.40, py: 0.082 },
    { g: new THREE.CylinderGeometry(0.052, 0.068, 0.052, 12), hex: 0x353b44, glow: 0, py: 0.172 },
    { g: vfxExtrudeXY([[0.0, 0.198], [0.090, 0.200], [0.130, 0.120], [0.136, -0.048], [0.114, -0.048], [0.108, 0.112], [0.072, 0.180], [0.0, 0.180]], 0.038, 0.004, 1), hex: 0x2b313a, glow: 0 },
    { g: new THREE.TorusGeometry(0.040, 0.009, 5, 12), hex: 0x8d97a6, glow: 0, px: -0.072, py: 0.178, ry: 0.28 },
    { g: new THREE.OctahedronGeometry(0.065, 0), hex: 0xffffff, glow: 1.0, py: 0.20 },
    { g: new THREE.OctahedronGeometry(0.054, 0), hex: 0xffffff, glow: 1.0, py: 0.20, rx: 0.785, ry: 0.785 },
  ], true);
}

// Spent curved STANAG rifle magazine drop (glow = 0).
function buildSpentMagGeometry() {
  return mergePropParts([
    { g: vfxExtrudeXY([[-0.056, -0.090], [0.056, -0.090], [0.064, 0.005], [0.090, 0.088], [-0.024, 0.096], [-0.050, 0.005]], 0.054, 0.006, 1), hex: 0x2d333d, glow: 0, rx: Math.PI / 2 },
    { g: vfxChamferBox(0.100, 0.048, 0.026, 0.004), hex: 0x6a7482, glow: 0, px: -0.004, py: 0, pz: -0.094 },
    { g: vfxChamferBox(0.128, 0.062, 0.030, 0.005), hex: 0x1b1f26, glow: 0, px: 0.033, py: 0, pz: 0.088, ry: -0.24 },
  ], true);
}

// Spent 12-gauge shotgun hull (smooth 10-seg, glow = 0).
function buildShotgunHullGeometry() {
  return mergePropParts([
    { g: new THREE.CylinderGeometry(0.024, 0.024, 0.105, 10, 1, true), hex: 0xb5482f, glow: 0 },
    { g: new THREE.CylinderGeometry(0.026, 0.027, 0.036, 10), hex: 0xd4a437, glow: 0, py: -0.056 },
  ], true);
}

// Spent bottlenecked brass casing (5.56 / 7.62 / 9mm, smooth lathe, glow = 0, +Y axis).
function buildBrassCasingGeometry() {
  return mergePropParts([
    { g: vfxLatheY([[0.0, -0.065], [0.025, -0.065], [0.025, -0.048], [0.021, -0.046], [0.023, 0.030], [0.015, 0.052], [0.014, 0.068], [0.0, 0.068]], 10), hex: 0xecc14d, glow: 0 },
    { g: new THREE.CylinderGeometry(0.024, 0.025, 0.018, 10, 1, true), hex: 0xc68e28, glow: 0, py: -0.056 },
  ], true);
}

// Splintered timber door-breach plank with beveled edge & iron hinge strap (glow = 0).
function buildDoorPlankGeometry() {
  return mergePropParts([
    { g: vfxChamferBox(0.42, 0.044, 0.122, 0.008, 1), hex: 0x8c6642, glow: 0 },
    { g: vfxExtrudeXY([[0.18, -0.055], [0.30, -0.028], [0.27, 0.012], [0.32, 0.042], [0.18, 0.058]], 0.038, 0.005, 1), hex: 0x4d3826, glow: 0, rx: Math.PI / 2 },
    { g: vfxChamferBox(0.082, 0.050, 0.128, 0.006), hex: 0x363d47, glow: 0, px: -0.14 },
  ], true);
}

// ---- 3D Dismembered Body Parts (matching CT RAID navy-charcoal/azure vs T insurgent khaki-olive/crimson!) ----
function buildGibHeadGeometry(team) {
  const isBlue = team === 1;
  const helmetHex = isBlue ? 0x333e4c : 0x4b4340;
  const accentHex = isBlue ? 0x2d9be0 : 0xc23544;
  return mergePropParts([
    { g: new THREE.SphereGeometry(0.152, 14, 10), hex: isBlue ? 0xbc8c72 : 0xb58565, glow: 0, py: 0.02, sx: 1.02, sy: 1.06, sz: 0.96 },
    { g: new THREE.SphereGeometry(0.155, 14, 8, 0, Math.PI * 2, Math.PI * 0.56, Math.PI * 0.44), hex: 0x171a1f, glow: 0, py: 0.016, sx: 1.03, sy: 1.07, sz: 0.97 },
    { g: vfxLatheY([[0.194, 0.02], [0.190, 0.06], [0.178, 0.12], [0.148, 0.17], [0.095, 0.20], [0.0, 0.21]], 16), hex: helmetHex, glow: 0, py: 0.03, sx: 1.06, sz: 1.01 },
    { g: new THREE.TorusGeometry(0.190, 0.012, 6, 16), hex: 0x1d2126, glow: 0, py: 0.052, rx: Math.PI / 2, sx: 1.06, sz: 1.01 },
    { g: new THREE.CylinderGeometry(0.186, 0.192, 0.032, 16, 1, true, Math.PI * 0.5 + 0.75, Math.PI * 2 - 1.5), hex: accentHex, glow: 0, py: 0.088, sx: 1.06, sz: 1.01 },
    { g: vfxChamferBox(0.050, 0.054, 0.110, 0.008), hex: 0x1c2025, glow: 0, px: 0.175, py: 0.096 },
    { g: new THREE.CylinderGeometry(0.048, 0.048, 0.040, 12), hex: isBlue ? 0x5c6348 : 0x1d2126, glow: 0, px: -0.01, py: 0.008, pz: 0.155, rx: Math.PI / 2 },
    { g: new THREE.CylinderGeometry(0.048, 0.048, 0.040, 12), hex: isBlue ? 0x5c6348 : 0x1d2126, glow: 0, px: -0.01, py: 0.008, pz: -0.155, rx: Math.PI / 2 },
    { g: new THREE.CylinderGeometry(0.078, 0.090, 0.095, 12), hex: 0x58070d, glow: 0, py: -0.115 },
    { g: new THREE.CylinderGeometry(0.028, 0.032, 0.060, 10), hex: 0xd8cfc2, glow: 0, py: -0.152 },
  ], true);
}

// Severed arm (laid along +X so it settles naturally flat on concrete, CT navy-charcoal/azure vs T khaki-olive/crimson).
function buildGibArmGeometry(team) {
  const isBlue = team === 1;
  const fatigueHex = isBlue ? 0x283444 : 0x7c6f55;
  const bandHex = isBlue ? 0x2d9be0 : 0xc23544;
  const gloveHex = isBlue ? 0x1e2227 : 0x453729;
  return mergePropParts([
    { g: new THREE.CylinderGeometry(0.076, 0.065, 0.28, 12), hex: fatigueHex, glow: 0, px: -0.13, rz: Math.PI * 0.5 },
    { g: new THREE.CylinderGeometry(0.081, 0.077, 0.065, 12), hex: bandHex, glow: 0, px: -0.16, rz: Math.PI * 0.5 },
    { g: new THREE.SphereGeometry(0.062, 10, 8), hex: fatigueHex, glow: 0, px: 0.01 },
    { g: vfxChamferBox(0.088, 0.082, 0.088, 0.012, 1), hex: 0x1d2126, glow: 0, px: 0.01, pz: 0.022 },
    { g: new THREE.CylinderGeometry(0.063, 0.050, 0.26, 12), hex: fatigueHex, glow: 0, px: 0.14, pz: 0.035, ry: -0.22, rz: Math.PI * 0.5 },
    { g: vfxChamferBox(0.112, 0.066, 0.084, 0.013, 1), hex: gloveHex, glow: 0, px: 0.285, pz: 0.065, ry: -0.22 },
    { g: new THREE.SphereGeometry(0.078, 10, 8), hex: 0x5c080e, glow: 0, px: -0.275 },
    { g: new THREE.CylinderGeometry(0.022, 0.024, 0.078, 10), hex: 0xddd4c6, glow: 0, px: -0.325, rz: Math.PI * 0.5 },
  ], true);
}

// Severed leg & tactical boot (CT navy-charcoal/black boot vs T khaki-olive/brown suede boot).
function buildGibLegGeometry(team) {
  const isBlue = team === 1;
  const trouserHex = isBlue ? 0x202935 : 0x625540;
  const bootHex = isBlue ? 0x1a1d21 : 0x4a392b;
  return mergePropParts([
    { g: new THREE.CylinderGeometry(0.102, 0.082, 0.36, 12), hex: trouserHex, glow: 0, px: -0.19, rz: Math.PI * 0.5 },
    { g: new THREE.SphereGeometry(0.080, 10, 8), hex: trouserHex, glow: 0, px: -0.01 },
    { g: vfxChamferBox(0.112, 0.082, 0.118, 0.014, 1), hex: 0x1d2126, glow: 0, px: -0.01, py: 0.028 },
    { g: new THREE.CylinderGeometry(0.078, 0.064, 0.34, 12), hex: trouserHex, glow: 0, px: 0.16, pz: 0.028, ry: -0.14, rz: Math.PI * 0.5 },
    { g: new THREE.CylinderGeometry(0.068, 0.068, 0.12, 12), hex: bootHex, glow: 0, px: 0.34, pz: 0.052, ry: -0.14, rz: Math.PI * 0.5 },
    { g: vfxChamferBox(0.102, 0.212, 0.118, 0.015, 1), hex: bootHex, glow: 0, px: 0.405, py: 0.052, pz: 0.062, ry: -0.14 },
    { g: vfxChamferBox(0.028, 0.222, 0.122, 0.005), hex: 0x262b32, glow: 0, px: 0.445, py: 0.052, pz: 0.068, ry: -0.14 },
    { g: new THREE.SphereGeometry(0.098, 10, 8), hex: 0x5c080e, glow: 0, px: -0.375 },
    { g: new THREE.CylinderGeometry(0.028, 0.032, 0.092, 10), hex: 0xddd4c6, glow: 0, px: -0.435, rz: Math.PI * 0.5 },
  ], true);
}

// Torn plate-carrier / Chicom canvas torso chunk.
function buildGibTorsoGeometry(team) {
  const isBlue = team === 1;
  const vestHex = isBlue ? 0x1b2028 : 0x4b4032;
  const patchHex = isBlue ? 0x2d9be0 : 0xc23544;
  return mergePropParts([
    { g: vfxChamferBox(0.32, 0.088, 0.265, 0.014, 1), hex: vestHex, glow: 0, py: 0.025 },
    { g: vfxChamferBox(0.092, 0.028, 0.112, 0.005), hex: patchHex, glow: 0, px: 0.07, py: 0.074 },
    { g: vfxChamferBox(0.092, 0.056, 0.164, 0.010), hex: isBlue ? 0x232830 : 0x554938, glow: 0, px: -0.07, py: 0.066 },
    { g: vfxChamferBox(0.29, 0.064, 0.232, 0.012, 1), hex: 0x54070c, glow: 0, py: -0.032, ry: 0.16 },
    { g: new THREE.CylinderGeometry(0.014, 0.011, 0.11, 8), hex: 0xd8cfc2, glow: 0, px: 0.13, py: -0.042, pz: 0.06, ry: 0.35, rz: 1.18 },
    { g: new THREE.CylinderGeometry(0.012, 0.010, 0.10, 8), hex: 0xd8cfc2, glow: 0, px: -0.12, py: -0.042, pz: -0.07, ry: -0.4, rz: -1.18 },
  ], true);
}

// Organic irregular dark-crimson flesh / meat gore chunk.
function buildGibFleshGeometry() {
  return mergePropParts([
    { g: new THREE.IcosahedronGeometry(0.092, 1), hex: 0x5c090f, glow: 0, sx: 1.35, sy: 0.65, sz: 0.95 },
    { g: new THREE.IcosahedronGeometry(0.066, 1), hex: 0x7b121a, glow: 0, px: 0.06, py: 0.015, pz: 0.035, ry: 0.7 },
    { g: new THREE.CylinderGeometry(0.011, 0.013, 0.082, 8), hex: 0xd8cfc2, glow: 0, px: -0.07, py: 0.01, ry: 0.45, rz: Math.PI * 0.5 },
  ], true);
}

// Tactical weapon-drop floor cradle laid flat in XZ at y = 0 (104 tris: 4 outer arcs + 4 chevrons + inner pad ring).
function buildDropCradleGeometry() {
  const arcSegs = 5;
  const innerSegs = 24;
  const nVerts = 4 * (arcSegs + 1) * 2 + 4 * 6 + innerSegs * 2; // 48 + 24 + 48 = 120
  const nTris = 4 * arcSegs * 2 + 4 * 4 + innerSegs * 2; // 40 + 16 + 48 = 104
  const pos = new Float32Array(nVerts * 3);
  const idx = new Uint16Array(nTris * 3);
  let vo = 0;
  let io = 0;
  const pushV = (x, z) => {
    const k = vo * 3;
    pos[k] = x;
    pos[k + 1] = 0;
    pos[k + 2] = z;
    return vo++;
  };
  const pushQuad = (a, b, c, d) => {
    idx[io++] = a; idx[io++] = b; idx[io++] = c;
    idx[io++] = a; idx[io++] = c; idx[io++] = d;
  };

  // 1. 4 segmented outer tactical arc bands (r = 0.56..0.64) centered at 45/135/225/315 deg.
  const halfArc = (31 * Math.PI) / 180;
  for (let q = 0; q < 4; q++) {
    const baseV = vo;
    const centerA = (q + 0.5) * Math.PI * 0.5;
    for (let s = 0; s <= arcSegs; s++) {
      const a = centerA - halfArc + (s / arcSegs) * halfArc * 2;
      const cs = Math.cos(a);
      const sn = Math.sin(a);
      pushV(cs * 0.56, sn * 0.56);
      pushV(cs * 0.64, sn * 0.64);
    }
    for (let s = 0; s < arcSegs; s++) {
      const v0 = baseV + s * 2;
      pushQuad(v0, v0 + 1, v0 + 3, v0 + 2);
    }
  }

  // 2. 4 protruding cardinal tick chevrons at 0/90/180/270 deg.
  for (let q = 0; q < 4; q++) {
    const a = q * Math.PI * 0.5;
    const ux = Math.cos(a);
    const uz = Math.sin(a);
    const tx = -uz;
    const tz = ux;
    const iC = pushV(ux * 0.635, uz * 0.635);
    const oC = pushV(ux * 0.725, uz * 0.725);
    const iL = pushV(ux * 0.555 - tx * 0.105, uz * 0.555 - tz * 0.105);
    const oL = pushV(ux * 0.635 - tx * 0.105, uz * 0.635 - tz * 0.105);
    const iR = pushV(ux * 0.555 + tx * 0.105, uz * 0.555 + tz * 0.105);
    const oR = pushV(ux * 0.635 + tx * 0.105, uz * 0.635 + tz * 0.105);
    pushQuad(iC, oC, oL, iL);
    pushQuad(iC, iR, oR, oC);
  }

  // 3. Thin inner pad ring (r = 0.34..0.38).
  const ringBase = vo;
  for (let s = 0; s < innerSegs; s++) {
    const a = (s / innerSegs) * Math.PI * 2;
    const cs = Math.cos(a);
    const sn = Math.sin(a);
    pushV(cs * 0.34, sn * 0.34);
    pushV(cs * 0.38, sn * 0.38);
  }
  for (let s = 0; s < innerSegs; s++) {
    const n = (s + 1) % innerSegs;
    const v0 = ringBase + s * 2;
    const v2 = ringBase + n * 2;
    pushQuad(v0, v0 + 1, v2 + 1, v2);
  }

  const geom = new THREE.BufferGeometry();
  geom.setIndex(new THREE.BufferAttribute(idx, 1));
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.computeBoundingSphere();
  return geom;
}

// Sculpted upright 3D holographic tactical operator silhouette.
function buildGhostGeometry() {
  return mergePropParts([
    { g: vfxLatheY([[0.14, 0.30], [0.18, 0.48], [0.22, 0.78], [0.20, 0.96], [0.10, 1.01]], 16), py: 0, sx: 1.24, sz: 0.86 },
    { g: vfxChamferBox(0.36, 0.30, 0.30, 0.04, 2), py: 0.77 },
    { g: vfxChamferBox(0.14, 0.18, 0.18, 0.035, 2), px: -0.265, py: 0.89, rz: 0.26 },
    { g: vfxChamferBox(0.14, 0.18, 0.18, 0.035, 2), px: 0.265, py: 0.89, rz: -0.26 },
    { g: new THREE.CylinderGeometry(0.085, 0.115, 0.09, 14, 1, true), py: 1.02 },
    { g: new THREE.SphereGeometry(0.188, 16, 10), py: 1.24, sx: 0.98, sy: 1.04, sz: 1.02 },
    { g: new THREE.CylinderGeometry(0.196, 0.196, 0.056, 16, 1, true), py: 1.22 },
  ], false);
}
function createWeaponTagTexture(label) {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 64;
  const g = c.getContext('2d');
  traceRoundedRect(g, 10, 10, 108, 44, 8);
  g.fillStyle = 'rgba(9, 12, 18, 0.92)';
  g.fill();
  g.strokeStyle = 'rgba(226, 232, 240, 0.85)';
  g.lineWidth = 2.5;
  g.stroke();
  g.fillStyle = '#f8fafc';
  g.font = '900 30px ui-monospace, "JetBrains Mono", Menlo, monospace';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(label, 64, 33);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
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

  function emit(L, kind, x, y, z, vx, vy, vz, life, c, gain, alpha, s0, s1, grav, drag, seed, spin, aux, delay) {
    const i = L.cursor;
    const o = i * STRIDE;
    const d = L.data;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = now + (delay || 0);
    d[o + 4] = vx; d[o + 5] = vy; d[o + 6] = vz; d[o + 7] = life;
    d[o + 8] = c[0] * gain; d[o + 9] = c[1] * gain; d[o + 10] = c[2] * gain; d[o + 11] = alpha;
    d[o + 12] = s0; d[o + 13] = s1; d[o + 14] = grav; d[o + 15] = drag;
    d[o + 16] = kind; d[o + 17] = seed; d[o + 18] = spin; d[o + 19] = aux;
    if (L.dirtyLo < 0) { L.dirtyLo = i; L.dirtyHi = i; }
    else if (i < L.dirtyLo) L.wrapped = true;
    else L.dirtyHi = i;
    L.cursor = (i + 1) % L.capacity;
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
  decalGeom.instanceCount = MAX_DECALS;
  const uKeyMin = { value: 0 };
  const uKeyMax = { value: 0 };
  const decalMat = tm(new THREE.ShaderMaterial({
    uniforms: { uKeyMin, uKeyMax, uSun, uArena },
    defines: { OCTAVES: low ? 2 : 3 },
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
  decalMesh.renderOrder = 3;
  scene.add(decalMesh);
  let decalCursor = 0;
  let decalDirty = false;
  let decalHighKey = -1; // newest tick key that already left its marks (no duplicates on scrub-forward)
  let curKey = 0;
  let roundBase = 0;
  let decalsAllowed = false;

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
    const o = decalCursor * 4;
    decalData.p[o] = x; decalData.p[o + 1] = y; decalData.p[o + 2] = z; decalData.p[o + 3] = radius;
    decalData.q[o] = Math.random() * 6.2832; decalData.q[o + 1] = kind; decalData.q[o + 2] = curKey; decalData.q[o + 3] = Math.random();
    decalData.c[o] = c[0] * gain; decalData.c[o + 1] = c[1] * gain; decalData.c[o + 2] = c[2] * gain; decalData.c[o + 3] = alpha;
    decalData.n[o] = nx; decalData.n[o + 1] = ny; decalData.n[o + 2] = nz; decalData.n[o + 3] = maxY;
    decalCursor = (decalCursor + 1) % MAX_DECALS;
    decalDirty = true;
  }
  // Deterministic blood decal stamper (never consumes Math.random, supports oriented splatters/smears & runtime gib trails).
  function addBloodDecal(kind, x, y, z, radius, angle, seed, alpha, darkMix = 0, allowInTick = false, nx = 0, ny = 1, nz = 0, maxY = 0) {
    if (!decalsAllowed && !allowInTick) return;
    const o = decalCursor * 4;
    const cA = C.bloodWet;
    const cB = C.bloodDark;
    const dm = clamp(darkMix, 0, 1);
    decalData.p[o] = x; decalData.p[o + 1] = y; decalData.p[o + 2] = z; decalData.p[o + 3] = radius;
    decalData.q[o] = angle; decalData.q[o + 1] = kind; decalData.q[o + 2] = curKey; decalData.q[o + 3] = seed;
    decalData.c[o] = cA[0] + (cB[0] - cA[0]) * dm;
    decalData.c[o + 1] = cA[1] + (cB[1] - cA[1]) * dm;
    decalData.c[o + 2] = cA[2] + (cB[2] - cA[2]) * dm;
    decalData.c[o + 3] = alpha;
    decalData.n[o] = nx; decalData.n[o + 1] = ny; decalData.n[o + 2] = nz; decalData.n[o + 3] = maxY;
    decalCursor = (decalCursor + 1) % MAX_DECALS;
    decalDirty = true;
  }
  // Deterministic non-blood decal stamper (never consumes Math.random).
  function addDetDecal(kind, x, y, z, radius, c, gain, alpha, seed, nx = 0, ny = 1, nz = 0, maxY = 0) {
    if (!decalsAllowed) return;
    const o = decalCursor * 4;
    const h0 = bloodHash01(x, z, (seed | 0) + 17);
    const h1 = bloodHash01(z, x, (seed | 0) + 31);
    decalData.p[o] = x; decalData.p[o + 1] = y; decalData.p[o + 2] = z; decalData.p[o + 3] = radius;
    decalData.q[o] = h0 * 6.2832; decalData.q[o + 1] = kind; decalData.q[o + 2] = curKey; decalData.q[o + 3] = h1;
    decalData.c[o] = c[0] * gain; decalData.c[o + 1] = c[1] * gain; decalData.c[o + 2] = c[2] * gain; decalData.c[o + 3] = alpha;
    decalData.n[o] = nx; decalData.n[o + 1] = ny; decalData.n[o + 2] = nz; decalData.n[o + 3] = maxY;
    decalCursor = (decalCursor + 1) % MAX_DECALS;
    decalDirty = true;
  }
  function clearDecals() {
    for (let i = 0; i < MAX_DECALS; i++) {
      decalData.q[i * 4 + 2] = -1;
      decalData.n[i * 4] = 0; decalData.n[i * 4 + 1] = 1; decalData.n[i * 4 + 2] = 0; decalData.n[i * 4 + 3] = 0;
    }
    decalDirty = true;
    decalHighKey = -1;
  }

  // ---------- Smoke ----------
  const PUFFS = low ? 7 : 14;
  const SMOKE_INST = MAX_SMOKES * (PUFFS + 3);
  const smokeP = new Float32Array(SMOKE_INST * 4);
  const smokeQ = new Float32Array(SMOKE_INST * 4);
  const smokeR = new Float32Array(SMOKE_INST * 4);
  const smokeGeom = tg(new THREE.InstancedBufferGeometry());
  smokeGeom.setIndex(quadIndex);
  smokeGeom.setAttribute('position', quadPos);
  const smokeAttrP = new THREE.InstancedBufferAttribute(smokeP, 4).setUsage(THREE.DynamicDrawUsage);
  const smokeAttrQ = new THREE.InstancedBufferAttribute(smokeQ, 4).setUsage(THREE.DynamicDrawUsage);
  const smokeAttrR = new THREE.InstancedBufferAttribute(smokeR, 4).setUsage(THREE.DynamicDrawUsage);
  smokeGeom.setAttribute('sP', smokeAttrP);
  smokeGeom.setAttribute('sQ', smokeAttrQ);
  smokeGeom.setAttribute('sR', smokeAttrR);
  smokeGeom.instanceCount = 0;
  const uDensity = { value: 0.7 };
  const smokeMat = tm(new THREE.ShaderMaterial({
    uniforms: { uTime, uDensity, uPx, uArena, uSun, uKeyCol, uSkyCol, uAlbedo: { value: new THREE.Color(0x8e9bb0) } },
    defines: { OCTAVES: low ? 2 : 4 },
    vertexShader: SMOKE_VERT,
    fragmentShader: SMOKE_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    toneMapped: true,
    side: THREE.DoubleSide,
  }));
  const smokeMesh = new THREE.Mesh(smokeGeom, smokeMat);
  smokeMesh.frustumCulled = false;
  smokeMesh.visible = false;
  smokeMesh.renderOrder = 18;
  scene.add(smokeMesh);
  // Per-cloud smoothed state, keyed by position (frame smoke ids are list indices and get reused).
  const smokeSlots = [];
  for (let i = 0; i < MAX_SMOKES; i++) smokeSlots.push({ x: -999, y: -999, grow: 0, seen: -1 });
  const puffKey = new Float32Array(SMOKE_INST);
  const puffOrder = new Uint16Array(SMOKE_INST);
  const puffTmp = new Float32Array(MAX_SMOKES * 8); // per cloud: growth, erosion, fade-in, seed, radius
  const puffScratch = new Float32Array(SMOKE_INST * 10); // per puff: x y z radius seed opacity erosion shade domeX domeZ
  const _camF = new THREE.Vector3();

  function smokeSlotFor(x, y, ttl, frameNo) {
    let free = 0;
    let oldest = Infinity;
    for (let i = 0; i < MAX_SMOKES; i++) {
      const s = smokeSlots[i];
      if (Math.abs(s.x - x) < 0.01 && Math.abs(s.y - y) < 0.01 && s.seen >= frameNo - 2) return s;
      if (s.seen < oldest) { oldest = s.seen; free = i; }
    }
    const s = smokeSlots[free];
    s.x = x;
    s.y = y;
    // A cloud first seen with most of its life left is being thrown now: let it billow out.
    // Otherwise (scrubbed into the middle of its life) it starts at its current size.
    s.grow = ttl > SMOKE_TTL_TICKS - 6 ? 0 : clamp((SMOKE_TTL_TICKS - ttl) / TICKS_PER_SEC / 1.5, 0, 1);
    return s;
  }

  let frameNo = 0;
  function updateSmoke(frame, dt, honest) {
    const smokes = frame.smokes || [];
    const nSm = Math.min(smokes.length, MAX_SMOKES);
    smokeMesh.visible = nSm > 0;
    if (nSm === 0) {
      smokeGeom.instanceCount = 0;
      return;
    }
    uDensity.value = honest ? 0.97 : 0.74;
    camera.getWorldDirection(_camF).negate(); // toward the viewer
    let count = 0;
    let flat = 0;
    // Pass 1: ground shadows and ground haze (drawn first, they lie on the floor).
    for (let i = 0; i < nSm; i++) {
      const sm = smokes[i];
      const R = Math.max(1.2, sm.r || 3.4);
      const ttl = sm.ttl ?? 80;
      const slot = smokeSlotFor(sm.x, sm.y, ttl, frameNo);
      slot.seen = frameNo;
      const ageSec = (SMOKE_TTL_TICKS - ttl) / TICKS_PER_SEC;
      const targetGrow = clamp(ageSec / 1.5, 0, 1);
      slot.grow += (targetGrow - slot.grow) * (1 - Math.exp(-9 * dt));
      const g = 1 - (1 - slot.grow) * (1 - slot.grow);
      const endT = clamp(ttl / 26, 0, 1); // last 1.3 s: ragged dissolve
      const erosion = (1 - endT) * 1.25;
      const fadeIn = clamp(ageSec / 0.25, 0, 1);
      const seed = hash01(sm.x * 3.1 + sm.y * 7.7);
      const base = i * 8;
      puffTmp[base] = g; puffTmp[base + 1] = erosion; puffTmp[base + 2] = fadeIn; puffTmp[base + 3] = seed; puffTmp[base + 4] = R;
      puffTmp[base + 5] = clamp(ttl / SMOKE_TTL_TICKS, 0, 1); puffTmp[base + 6] = clamp(ttl / 10, 0, 1);

      // shadow, pushed away from the sun
      let o = (flat++) * 4;
      smokeP[o] = sm.x - SUN_DIR.x * 1.5 * g; smokeP[o + 1] = 0.05; smokeP[o + 2] = sm.y - SUN_DIR.z * 1.5 * g; smokeP[o + 3] = R * (0.3 + 0.82 * g);
      smokeQ[o] = seed; smokeQ[o + 1] = 0.5 * fadeIn * endT; smokeQ[o + 2] = erosion; smokeQ[o + 3] = 1;
      smokeR[o] = 2; smokeR[o + 1] = seed * 6.28; smokeR[o + 2] = 0; smokeR[o + 3] = 0;
      // haze
      o = (flat++) * 4;
      smokeP[o] = sm.x; smokeP[o + 1] = 0.09; smokeP[o + 2] = sm.y; smokeP[o + 3] = R * (0.25 + 0.8 * g);
      smokeQ[o] = seed + 0.37; smokeQ[o + 1] = 0.9 * fadeIn; smokeQ[o + 2] = erosion; smokeQ[o + 3] = 0.6;
      smokeR[o] = 1; smokeR[o + 1] = now * 0.03 + seed * 6.28; smokeR[o + 2] = 0; smokeR[o + 3] = 0;
    }
    count = flat;
    // Pass 2: billboard puffs, gathered then depth-sorted far to near.
    let np = 0;
    for (let i = 0; i < nSm; i++) {
      const sm = smokes[i];
      const base = i * 8;
      const g = puffTmp[base];
      const erosion = puffTmp[base + 1];
      const fadeIn = puffTmp[base + 2];
      const seed = puffTmp[base + 3];
      const R = puffTmp[base + 4];
      for (let k = 0; k < PUFFS; k++) {
        const h1 = hash01(seed * 91.7 + k * 13.13);
        const h2 = hash01(seed * 47.3 + k * 29.7);
        const h3 = hash01(seed * 17.9 + k * 71.1);
        let ringR; let height; let size; let ang;
        const drift = now * (0.05 + 0.05 * h3) * (k % 2 === 0 ? 1 : -1);
        if (k === 0) {
          ringR = 0.04; height = 1.25; size = 0.6; ang = 0;
        } else if (low ? k < 5 : k < 7) {
          const cnt = low ? 4 : 6;
          ang = ((k - 1) / cnt) * 6.2832 + seed * 6.28 + drift;
          ringR = 0.5 + 0.1 * h1; height = 0.75 + 0.6 * h2; size = 0.4 + 0.1 * h3;
        } else if (low ? true : k < 10) {
          const cnt = low ? 2 : 3;
          ang = ((k - 7) / cnt) * 6.2832 + seed * 3.1 - drift * 1.4;
          ringR = 0.22 + 0.1 * h1; height = 1.9 + 0.55 * h2; size = 0.36 + 0.08 * h3;
        } else {
          ang = ((k - 10) / 4) * 6.2832 + seed * 1.7 + drift * 0.6 + 0.6;
          ringR = 0.76 + 0.08 * h1; height = 0.55 + 0.3 * h2; size = 0.26 + 0.06 * h3;
        }
        const breathe = 1 + 0.045 * Math.sin(now * (0.5 + h1) + h2 * 6.28);
        const domeX = Math.cos(ang) * ringR * g;
        const domeZ = Math.sin(ang) * ringR * g;
        const px = sm.x + domeX * R;
        const pz = sm.y + domeZ * R;
        const py = height * (0.35 + 0.65 * g) + 0.06 * Math.sin(now * 0.6 + h3 * 6.28);
        const o = np * 10;
        puffKey[np] = px * _camF.x + py * _camF.y + pz * _camF.z;
        puffOrder[np] = np;
        puffScratch[o] = px; puffScratch[o + 1] = py; puffScratch[o + 2] = pz; puffScratch[o + 3] = size * R * (0.22 + 0.78 * g) * breathe;
        puffScratch[o + 4] = seed + k * 0.173; puffScratch[o + 5] = fadeIn * (0.82 + 0.18 * h2);
        puffScratch[o + 6] = erosion + (1 - g) * 0.25; puffScratch[o + 7] = 0.66 + 0.4 * clamp(py / 2.4, 0, 1);
        puffScratch[o + 8] = domeX; puffScratch[o + 9] = domeZ;
        np++;
      }
    }
    // insertion sort (nearly sorted frame to frame)
    for (let i = 1; i < np; i++) {
      const idx = puffOrder[i];
      const key = puffKey[idx];
      let j = i - 1;
      while (j >= 0 && puffKey[puffOrder[j]] > key) {
        puffOrder[j + 1] = puffOrder[j];
        j--;
      }
      puffOrder[j + 1] = idx;
    }
    for (let i = 0; i < np; i++) {
      const s = puffOrder[i] * 10;
      const o = (count++) * 4;
      smokeP[o] = puffScratch[s]; smokeP[o + 1] = puffScratch[s + 1]; smokeP[o + 2] = puffScratch[s + 2]; smokeP[o + 3] = puffScratch[s + 3];
      smokeQ[o] = puffScratch[s + 4]; smokeQ[o + 1] = puffScratch[s + 5]; smokeQ[o + 2] = puffScratch[s + 6]; smokeQ[o + 3] = puffScratch[s + 7];
      smokeR[o] = 0; smokeR[o + 1] = puffScratch[s + 4] * 6.28; smokeR[o + 2] = puffScratch[s + 8]; smokeR[o + 3] = puffScratch[s + 9];
    }
    // Pass 3: ground-level tactical LOS occlusion perimeter rings (mode 3, drawn after puffs so
    // clouds do not obscure the crisp perimeter while depthTest: true lets walls occlude it).
    for (let i = 0; i < nSm; i++) {
      const sm = smokes[i];
      const base = i * 8;
      const g = puffTmp[base];
      const fadeIn = puffTmp[base + 2];
      const seed = puffTmp[base + 3];
      const R = puffTmp[base + 4];
      const ttlFrac = puffTmp[base + 5];
      const ringEnd = puffTmp[base + 6];
      const ringR = R * (0.25 + 0.75 * g);
      const o = (count++) * 4;
      smokeP[o] = sm.x; smokeP[o + 1] = 0.10; smokeP[o + 2] = sm.y; smokeP[o + 3] = ringR;
      smokeQ[o] = seed; smokeQ[o + 1] = fadeIn * ringEnd; smokeQ[o + 2] = 0; smokeQ[o + 3] = 1;
      smokeR[o] = 3; smokeR[o + 1] = 0; smokeR[o + 2] = ttlFrac; smokeR[o + 3] = ringR;
    }
    smokeGeom.instanceCount = count;
    smokeAttrP.needsUpdate = true;
    smokeAttrQ.needsUpdate = true;
    smokeAttrR.needsUpdate = true;
  }

  // ---------- Dynamic pooled PointLights (zero shader recompiles: always visible = true) ----------
  const maxDynLights = Number.isFinite(deps.maxDynLights) ? Math.max(0, Math.min(4, deps.maxDynLights | 0)) : 0;
  const dynLights = [];
  for (let i = 0; i < maxDynLights; i++) {
    const light = new THREE.PointLight(0xffffff, 0, 6, 2);
    light.castShadow = false;
    light.visible = true;
    light.position.set(0, -100, 0);
    scene.add(light);
    dynLights.push({ light, t0: -1e9, life: 0, baseIntensity: 0, priority: 0, flicker: 0 });
  }
  function spawnDynLight(x, y, z, hex, intensity, distance, life, priority, delay = 0, flicker = 0) {
    if (dynLights.length === 0) return;
    let pick = -1;
    let worstPri = Infinity;
    let worstEnergy = Infinity;
    for (let i = 0; i < dynLights.length; i++) {
      const s = dynLights[i];
      if (now >= s.t0 + s.life) {
        pick = i;
        break;
      }
      const age = Math.max(0, now - s.t0);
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
    if (now < s.t0 + s.life && priority < s.priority) return;
    s.light.color.setHex(hex);
    s.light.distance = distance;
    s.light.position.set(x, Math.max(0.42, y), z);
    s.t0 = now + Math.max(0, delay);
    s.life = Math.max(0.02, life);
    s.baseIntensity = intensity;
    s.priority = priority;
    s.flicker = flicker;
  }
  function stepDynLights() {
    for (let i = 0; i < dynLights.length; i++) {
      const s = dynLights[i];
      const age = now - s.t0;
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
      s.light.intensity = 0;
      s.light.position.set(0, -100, 0);
    }
  }

  // ---------- Effect recipes ----------
  const recentMuzzles = new Float32Array(8 * 4); // x, y, tick, ownerIdOrNeg1: one flash per shooter per tick
  let recentMuzzleCursor = 0;
  for (let i = 0; i < 8; i++) { recentMuzzles[i * 4 + 2] = -1; recentMuzzles[i * 4 + 3] = -1; }

  const _ejectPort = { x: 0, y: 0, z: 0, back: 0, right: 0 };

  // (mx, my, mz) is the muzzle itself, so the flash follows the shooter's posture.
  function muzzleFlash(mx, my, mz, ux, uz, weapon) {
    if (!Number.isFinite(ux) || !Number.isFinite(uz)) return;
    const rx = -uz;
    const rz = ux;
    const px = mx - ux * 0.14;
    const pz = mz - uz * 0.14;
    const c68 = 0.375;
    const s68 = 0.927;
    const ep = computeEjectionPort(mx, my, mz, ux, uz, weapon, _ejectPort);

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
        const sprayR = (hitKind === 4 ? (0.58 + h1 * 0.32) : (0.36 + h1 * 0.22)) * (weapon === 0 ? 1.25 : heavy);
        addBloodDecal(4, x1 + ux * sprayDist, 0.044, y1 + uz * sprayDist, sprayR, hitAng + (h0 - 0.5) * 0.35, h1, hitKind === 4 ? 0.88 : 0.72, 0.15);
        if (hitKind === 4) {
          ring(x1, 0.08, y1, C.crimson, 1.6, 0.9, 0.25, 1.25, 0.32, 0.1, delay);
          sparks(x1, fy, y1, ux, uz, n(4), C.crimson, C.fireEdge, HDR.spark * 0.7, 4, delay);
          // Heavy lethal exit spatter: secondary far mist + trailing directional blood fan & arterial smear
          chips(x1, Math.max(0.12, fy - 0.03), y1, ux, uz, n(5), C.bloodWet, 0.85, 0.024, 0.044, 1.15, 4.2, 1.6, delay);
          addBloodDecal(4, x1 + ux * (1.05 + h1 * 0.55), 0.044, y1 + uz * (1.05 + h1 * 0.55), 0.44 + h0 * 0.28, hitAng + (h1 - 0.5) * 0.48, h0, 0.82, 0.25);
          addBloodDecal(6, x1 + ux * 0.35, 0.043, y1 + uz * 0.35, 0.48 + h0 * 0.22, hitAng, bloodHash01(x1, y1, curTick + 99), 0.78, 0.35);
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
          emit(layerAlpha, K_PUFF, x1, fy, y1, ux * 1.2, 0.25, uz * 1.2, 0.30, C.bloodMist, 0.5, 0.48, 0.09, 0.30, 0, 3.0, h1, 0, 0, delay);
          detChips(x1, dropY, y1, ux, uz, n(2), C.blood, 0.65, 0.02, 0.032, 1.0, 2.4, 1.0, delay, hitSeed + 109);
          addBloodDecal(4, x1 + ux * (0.30 + h0 * 0.24), 0.044, y1 + uz * (0.30 + h0 * 0.24), (0.28 + h1 * 0.16) * (weapon === 0 ? 1.2 : heavy), hitAng + (h0 - 0.5) * 0.30, h1, 0.66, 0.18);
        } else {
          // Exposed flesh or flank hit: arterial flash, crimson mist, droplets, floor blood fan, and wall back-spatter.
          const isFlank = hitMode === 'flank_flesh';
          const hitAng = Math.atan2(uz, ux);
          const h0 = bloodHash01(x1, y1, hitKind * 17 + weapon * 7 + curTick);
          const h1 = bloodHash01(y1, x1, hitKind * 31 + curTick * 3);
          const h2 = bloodHash01(x1 + y1, curTick, hitSeed + 7);
          emit(layerAdd, K_STAR, x1, fy, y1, 0, 0, 0, 0.08, isFlank ? C.crimson : C.white, isFlank ? HDR.spark * 0.95 : 1.9, 1, 0.12, isFlank ? 0.38 : 0.30, 0, 0, h2, 0, 4, delay);
          emit(layerAlpha, K_PUFF, x1, fy, y1, ux * 1.4, 0.3, uz * 1.4, 0.36, C.bloodMist, 0.5, 0.5, 0.1, 0.36, 0, 3.0, h0, 0, 0, delay);
          detChips(x1, dropY, y1, ux, uz, n(isFlank ? 4 : 2), C.blood, 0.6, 0.02, 0.032, 1.0, 2.6, 1.1, delay, hitSeed + 19);
          const sprayDist = isFlank ? (0.48 + h0 * 0.42) : (0.34 + h0 * 0.32);
          const sprayR = (isFlank ? (0.58 + h1 * 0.32) : (0.36 + h1 * 0.22)) * (weapon === 0 ? 1.25 : heavy);
          const fx = x1 + ux * sprayDist;
          const fz = y1 + uz * sprayDist;
          if (!isSolidTile(fx, fz)) {
            addBloodDecal(4, fx, 0.044, fz, sprayR, hitAng + (h0 - 0.5) * 0.35, h1, isFlank ? 0.88 : 0.72, 0.15);
          } else {
            const cws = snapWallDecalToFace(x1, y1, ux, uz, sprayDist + 0.4, x1, y1);
            addBloodDecal(4, cws.wx + cws.nx * 0.16, 0.044, cws.wz + cws.nz * 0.16, sprayR * 0.78, hitAng + (h0 - 0.5) * 0.35, h1, isFlank ? 0.88 : 0.72, 0.15);
          }
          if (isFlank) {
            ring(x1, 0.08, y1, C.crimson, 1.6, 0.9, 0.25, 1.25, 0.32, 0.1, delay);
            detSparks(x1, fy, y1, ux, uz, n(4), C.crimson, C.fireEdge, HDR.spark * 0.7, 4, delay, hitSeed + 43);
            detChips(x1, Math.max(0.12, fy - 0.03), y1, ux, uz, n(5), C.bloodWet, 0.85, 0.024, 0.044, 1.15, 4.2, 1.6, delay, hitSeed + 61);
            const dist2 = 1.05 + h1 * 0.55;
            const fx2 = x1 + ux * dist2;
            const fz2 = y1 + uz * dist2;
            if (!isSolidTile(fx2, fz2)) {
              addBloodDecal(4, fx2, 0.044, fz2, 0.44 + h0 * 0.28, hitAng + (h1 - 0.5) * 0.48, h0, 0.82, 0.25);
            } else {
              const cws2 = snapWallDecalToFace(x1, y1, ux, uz, dist2 + 0.4, x1, y1);
              addBloodDecal(4, cws2.wx + cws2.nx * 0.18, 0.044, cws2.wz + cws2.nz * 0.18, (0.44 + h0 * 0.28) * 0.72, hitAng + (h1 - 0.5) * 0.48, h0, 0.82, 0.25);
            }
            const sx2 = x1 + ux * 0.35;
            const sz2 = y1 + uz * 0.35;
            if (!isSolidTile(sx2, sz2)) {
              addBloodDecal(6, sx2, 0.043, sz2, 0.48 + h0 * 0.22, hitAng, bloodHash01(x1, y1, curTick + 99), 0.78, 0.35);
            } else {
              const sws = snapWallDecalToFace(x1, y1, ux, uz, 0.75, x1, y1);
              addBloodDecal(6, sws.wx + sws.nx * 0.14, 0.043, sws.wz + sws.nz * 0.14, (0.48 + h0 * 0.22) * 0.65, hitAng, bloodHash01(x1, y1, curTick + 99), 0.78, 0.35);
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
                (isFlank ? 0.46 : 0.34) * (weapon === 0 ? 1.2 : heavy),
                hitAng,
                h1,
                isFlank ? 0.90 : 0.78,
                0.16,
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
      ring(x1, 0.08, y1, C.silver, 1.3, 0.8, 0.2, 1.3, 0.28, 0.08, delay);
    } else if (hitKind === 7) {
      // Shield deflection: cyan-white sparks thrown back at the shooter and a cool flash on the floor.
      const syHit = Number.isFinite(hitY) ? hitY : 1.0;
      sparks(ix, syHit, iz, nx, nz, n(11), C.shield, C.fireCore, HDR.spark, 7.5, delay);
      emit(layerAdd, K_STAR, ix, syHit, iz, 0, 0, 0, 0.1, C.shield, HDR.spark, 1, 0.16, 0.55, 0, 0, Math.random(), 0, 6, delay);
      emit(layerAdd, K_POOL, ix, 0.045, iz, 0, 0, 0, 0.14, C.shield, 0.6, 1, 1.6, 2.0, 0, 0, 0, 0, 0, delay);
      spawnDynLight(ix, syHit, iz, PALETTE.teamBlue, 6, 3.2, 0.08, 0, delay);
      ring(ix, 0.08, iz, C.shield, 1.4, 0.85, 0.22, 1.5, 0.28, 0.08, delay);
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
  function spawnTracer(x0, y0, x1, y1, weapon, hitKind, team, agents, nAgents, owner) {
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

    // Resolve shooter (exact owner when present) & body-hit victim in one zero-alloc pass.
    const hitsBody = hitKind === 3 || hitKind === 4 || hitKind === 6 || hitKind === 7;
    let shooterAg = null;
    let vicAg = null;
    let vicId = -1;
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
          const dxv = ag.x - x1;
          const dyv = ag.y - y1;
          const d2 = dxv * dxv + dyv * dyv;
          if (d2 <= bestVicD2) { bestVicD2 = d2; vicAg = ag; vicId = (id >= 0 && id < 32) ? id : -1; }
        }
      }
    }
    const vicTarget = vicAg || SIGHT_Z_STAND;
    // Check shooter & impact visibility BEFORE computing posture-dependent heights so
    // unseen shooters and victims never leak hidden posture through the 2.5D beam slope.
    const shooterVisible = isVisibleInView(x0, y0, team, PRONE_MUZZLE_FLASH_Z);
    const vicVisible = isVisibleInView(x1, y1, hitsBody ? 1 - team : team, vicTarget);

    // The round leaves the shooter's real muzzle when a posed operator stands at the tracer
    // origin (prone and kneeling shooters fire from low down); otherwise from bore / chest height.
    const start = Math.min(0.9, len * 0.5);
    const shooterZ = (shooterAg && shooterVisible) ? agentBoreZ(shooterAg) : TRACER_Y;
    let sx = x0 + ux * start;
    let sy = shooterZ;
    let sz = y0 + uz * start;
    let fx = sx;
    let fy = sy;
    let fz = sz;
    const ownerValid = owner !== undefined && owner !== null && Number.isFinite(owner) && owner >= 0;
    const shooterId = ownerValid ? (owner | 0) : (shooterAg && Number.isFinite(shooterAg.id) ? (shooterAg.id | 0) : -1);
    let gotMuzzle = false;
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
        }
      }
    }
    // A round stopped by waist-high cover ends on the barrier's face, below its top (0.9 m),
    // not in the air short of it where the sim ends the segment.
    const stop = hitKind === 2 ? classifyCoverStop(tileAt, x1, y1, ux, uz) : null;
    let ey;
    let bodyHitY = NaN;
    if (stop) {
      ey = rnd(stop.surface === 'crate' ? 0.3 : 0.38, stop.surface === 'crate' ? 0.78 : 0.74);
    } else if (hitsBody && vicAg && vicVisible) {
      const ms = deps.getMapSize ? deps.getMapSize() : [64, 64];
      bodyHitY = computeBodyHitY(getMapTiles(), ms[0], ms[1], x0, y0, shooterZ, x1, y1, vicAg, hitKind, TRACER_Y);
      ey = bodyHitY;
    } else if (!hitsBody && (hitKind === 1 || hitKind === 2 || hitKind === 5) && shooterAg && shooterVisible) {
      ey = clamp(shooterZ, 0.28, hitKind === 2 ? 1.25 : 1.48);
    } else {
      ey = TRACER_Y;
    }
    if (vicId >= 0 && vicId < 32 && hitsBody) {
      const clampedTravel = Math.min(travel, 0.15);
      victimImpactDelay[vicId] = victimImpactDelay[vicId] < 0 ? clampedTravel : Math.min(victimImpactDelay[vicId], clampedTravel);
    }
    const bx = (stop ? stop.x + stop.nx * 0.02 : x1) - sx;
    const by = ey - sy;
    const bz = (stop ? stop.z + stop.nz * 0.02 : y1) - sz;

    // Head colour keeps the hit-kind semantics; the tail carries the shooter's team.
    const head = hitKind === 8 ? C.powder : hitKind === 7 ? C.shield : hitKind === 6 ? C.silver : hitKind === 4 ? C.crimson : weapon === 0 ? C.fireEdge : C.fireCore;
    const tail = team === 1 ? C.blue : C.red;
    const headLen = weapon === 2 ? 3.4 : weapon === 0 ? 1.5 : isPistol ? 1.2 : 2.4;
    const tailLen = weapon === 2 ? 15 : weapon === 0 ? 5 : isPistol ? 3.2 : 9;
    const width = weapon === 2 ? 0.085 : weapon === 0 ? 0.055 : isPistol ? 0.045 : 0.07;
    emit(layerAdd, K_BEAM, sx, sy, sz, bx, by, bz, travel + (isPistol ? 0.2 : 0.3), tail, weapon === 0 ? 1.0 : isPistol ? 0.85 : 1.5, 1, width * 1.25, 0, travel, 0, 0, 0, tailLen, 0);
    emit(layerAdd, K_BEAM, sx, sy, sz, bx, by, bz, travel + 0.03, head, isPistol ? HDR.tracer * 0.75 : HDR.tracer, 1, width, headLen, travel, 0, 0, 0, 0, 0);

    // Muzzle end and impact end are fog-tested separately: seeing a shooter must not
    // reveal what the round hit behind a wall, and vice versa.
    if (shooterVisible) {
      let dup = false;
      for (let i = 0; i < 8; i++) {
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
        recentMuzzleCursor = (recentMuzzleCursor + 1) % 8;
        muzzleFlash(fx, fy, fz, ux, uz, weapon);
      }
    }
    if (vicVisible) {
      if (stop) coverImpact(stop, ey, weapon, travel);
      else {
        const prevArmorVal = (vicId >= 0 && vicId < 32) ? prevArmor[vicId] : -1;
        const passHitY = hitsBody ? bodyHitY : (shooterAg && shooterVisible ? ey : NaN);
        impact(hitKind, x1, y1, ux, uz, weapon, travel, passHitY, vicAg, prevArmorVal, vicId);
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
      const delayEn = Math.min(travel, travel * fracEn);
      if (isVisibleInView(doorCross.ex + doorCross.enx * 0.06, doorCross.ez + doorCross.enz * 0.06, team, SIGHT_Z_STAND)) {
        chips(doorCross.ex + doorCross.enx * 0.03, yEn, doorCross.ez + doorCross.enz * 0.03, doorCross.enx, doorCross.enz, n(Math.round(3 * nScale)), C.woodLight, 0.6, 0.02, 0.038, 3.2, 3.0, 2.0, delayEn);
        dust(doorCross.ex + doorCross.enx * 0.04, yEn, doorCross.ez + doorCross.enz * 0.04, doorCross.enx, doorCross.enz, 1, C.woodDust, 0.45, 0.32, 0.12, 0.5, 0.55, delayEn);
      }
      if (doorCross.hasExit) {
        const fracEx = clamp(doorCross.exitT / Math.max(0.05, len), 0, 1);
        const yEx = clamp(sy + (ey - sy) * fracEx, 0.3, 1.5);
        const delayEx = Math.min(travel, travel * fracEx);
        if (isVisibleInView(doorCross.ox + doorCross.onx * 0.06, doorCross.oz + doorCross.onz * 0.06, -1, SIGHT_Z_STAND)) {
          chips(doorCross.ox + doorCross.onx * 0.03, yEx, doorCross.oz + doorCross.onz * 0.03, doorCross.onx, doorCross.onz, n(Math.round(5 * nScale)), C.woodLight, 0.65, 0.025, 0.046, 3.6, 4.2, 2.4, delayEx);
          dust(doorCross.ox + doorCross.onx * 0.05, yEx, doorCross.oz + doorCross.onz * 0.05, doorCross.onx, doorCross.onz, 1, C.woodDust, 0.52, 0.42, 0.16, 0.65, 0.65, delayEx);
        }
      }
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
        emit(layerAlpha, K_PUFF, x1, 1.05, y1, ux * 1.4, 0.3, uz * 1.4, 0.36, C.bloodMist, 0.5, 0.5, 0.1, 0.36, 0, 3.0, Math.random(), 0, 0, delay);
        chips(x1, 1.0, y1, ux, uz, n(3), C.blood, 0.6, 0.02, 0.032, 1.0, 2.6, 1.1, delay);
        ring(x1, 0.08, y1, C.crimson, 1.6, 0.9, 0.25, 1.25, 0.32, 0.1, delay);
        sparks(x1, 1.05, y1, ux, uz, n(4), C.crimson, C.fireEdge, HDR.spark * 0.7, 4, delay);
        const sAng = Math.atan2(uz, ux);
        const sh = bloodHash01(x1, y1, curTick * 7 + 10);
        addBloodDecal(4, x1 + ux * 0.55, 0.044, y1 + uz * 0.55, 0.68, sAng + 0.18, sh, 0.88, 0.18);
        addBloodDecal(6, x1 + ux * 0.25, 0.043, y1 + uz * 0.25, 0.52, sAng - 0.35, bloodHash01(y1, x1, curTick + 10), 0.76, 0.32);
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
            const d = Math.hypot(ag.x - x1, ag.y - y1);
            if (!(d <= 0.6)) continue;
            if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
            const id = ag.id ?? i;
            const hpNow = (ag.hp || 0) + (ag.armor || 0);
            const hasPrev = id >= 0 && id < 32 && prevHp[id] >= 0;
            if (hasPrev ? !(hpNow < prevHp[id] - 1e-3) : !(d <= 0.3 && ag.alive && !ag.downed)) continue;
            cut = true;
            break;
          }
        }
        if (cut) {
          emit(layerAdd, K_GLOW, x1, 1.05, y1, 0, 0, 0, 0.07, C.white, 2.0, 1, 0.12, 0.26, 0, 0, 0, 0, 0, delay);
          emit(layerAlpha, K_PUFF, x1, 1.05, y1, uz * 1.2, 0.25, -ux * 1.2, 0.30, C.bloodMist, 0.5, 0.45, 0.09, 0.30, 0, 3.0, Math.random(), 0, 0, delay);
          chips(x1, 1.0, y1, ux, uz, n(2), C.blood, 0.6, 0.02, 0.028, 1.0, 2.2, 0.9, delay);
          const slashAng = Math.atan2(-ux, uz);
          addBloodDecal(4, x1 + uz * 0.38, 0.044, y1 - ux * 0.38, 0.44, slashAng, bloodHash01(x1, y1, curTick * 5 + 9), 0.76, 0.22);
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

  function heExplosionBurst(x, z) {
    // Fiery amber-orange frag blast sphere + shockwave + ember shower + floor scorch + debris (distinct from white flashBurst).
    const heSeed = (Math.imul(curTick + 3, 0x9e3779b1) ^ Math.imul(Math.round(x * 8) | 0, 0x85ebca6b) ^ Math.imul(Math.round(z * 8) | 0, 0xc2b2ae35)) >>> 0;
    const hCore = bloodHash01(x, z, heSeed + 3);
    const hEdge = bloodHash01(z, x, heSeed + 7);
    emit(layerAdd, K_GLOW, x, 0.85, z, 0, 0, 0, 0.34, C.fireCore, HDR.fire * 0.9, 1, 1.1, 4.8, 0, 0, hCore, (hCore - 0.5) * 2.4, 0, 0);
    emit(layerAdd, K_GLOW, x, 0.85, z, 0, 0, 0, 0.62, C.fireEdge, HDR.fire * 0.55, 1, 1.0, 3.8, 0, 0, hEdge, (hEdge - 0.5) * 2.0, 0, 0);
    emit(layerAdd, K_STAR, x, 0.85, z, 0, 0, 0, 0.20, C.fireEdge, HDR.fire * 0.85, 1, 1.0, 4.2, 0, 0, Math.random(), 0.7, 8, 0);
    emit(layerAdd, K_POOL, x, 0.045, z, 0, 0, 0, 0.75, C.fireEdge, 0.42, 1, 2.8, 4.8, 0, 0, 0, 0, 0, 0);
    spawnDynLight(x, 1.15, z, 0xff8c2b, 65, 11.0, 0.58, 3, 0, 0.15);
    ring(x, 0.09, z, C.fireEdge, 1.4, 0.8, 0.55, 5.5, 0.48, 0.045, 0);
    for (let k = 0; k < n(12); k++) {
      const ang = Math.random() * 6.2832;
      const spd = rnd(1.4, 6.2);
      const bk = bloodHash01(x, z, heSeed + 41 + k * 19);
      emit(layerAdd, K_GLOW, x, rnd(0.35, 1.0), z, Math.cos(ang) * spd, rnd(1.2, 5.0), Math.sin(ang) * spd,
        rnd(0.30, 0.65), k % 3 === 0 ? C.fireCore : C.fireEdge, HDR.fire * rnd(0.28, 0.55), 1, rnd(0.35, 0.7), rnd(0.9, 1.7), -2, 2.4, bk, (bk - 0.5) * 3.2, 0, rnd(0, 0.05));
    }
    for (let k = 0; k < n(8); k++) {
      const ang = Math.random() * 6.2832;
      const spd = rnd(0.6, 3.4);
      emit(layerAlpha, K_PUFF, x + Math.cos(ang) * rnd(0, 0.8), rnd(0.4, 1.2), z + Math.sin(ang) * rnd(0, 0.8),
        Math.cos(ang) * spd, rnd(0.8, 2.4), Math.sin(ang) * spd,
        rnd(1.4, 2.6), C.soot, rnd(0.7, 1.3), 0.78, rnd(0.5, 0.9), rnd(1.4, 2.4), -0.4, 1.4, Math.random(), rnd(-0.4, 0.4), 0.85, rnd(0.04, 0.2));
    }
    sparks(x, 0.85, z, 0, 0, n(28), C.fireCore, C.fireEdge, HDR.spark, 14, 0);
    chips(x, 0.75, z, 0, 0, n(14), C.concrete, 0.45, 0.028, 0.065, 1.4, 9.5, 6, 0.01);
    addDecal(1, x, 0.041, z, 2.4, C.soot, 1, 0.72);
    addDetDecal(2, x, 0.040, z, 3.2, C.concreteDust, 0.42, 0.72, heSeed + 19);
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
    const c4Seed = (Math.imul(curTick + 11, 0x9e3779b1) ^ Math.imul(Math.round(x * 8) | 0, 0x85ebca6b) ^ Math.imul(Math.round(z * 8) | 0, 0xc2b2ae35)) >>> 0;
    const hCore = bloodHash01(x, z, c4Seed + 5);
    const hEdge = bloodHash01(z, x, c4Seed + 13);
    emit(layerAdd, K_GLOW, x, 1.2, z, 0, 0, 0, 0.5, C.fireCore, HDR.fire, 1, 1.6, 9, 0, 0, hCore, (hCore - 0.5) * 2.2, 0, 0);
    emit(layerAdd, K_GLOW, x, 1.2, z, 0, 0, 0, 0.95, C.fireEdge, HDR.fire * 0.55, 1, 1.5, 6.0, 0, 0, hEdge, (hEdge - 0.5) * 1.8, 0, 0);
    emit(layerAdd, K_STAR, x, 1.2, z, 0, 0, 0, 0.24, C.fireCore, HDR.fire, 1, 1.6, 6.5, 0, 0, Math.random(), 0.6, 10, 0);
    emit(layerAdd, K_POOL, x, 0.045, z, 0, 0, 0, 1.0, C.fireEdge, 0.48, 1, 4.2, 8.0, 0, 0, 0, 0, 0, 0);
    spawnDynLight(x, 1.65, z, 0xff9a38, 160, 18.0, 1.05, 4, 0, 0.18);
    ring(x, 0.1, z, C.fireCore, 1.6, 0.8, 1.0, 22, 0.75, 0.03, 0);
    ring(x, 0.1, z, C.fireEdge, 0.9, 0.6, 0.6, 12, 1.1, 0.08, 0.05);
    for (let k = 0; k < n(26); k++) {
      const ang = Math.random() * 6.2832;
      const spd = rnd(1.5, 9);
      const bk = bloodHash01(x, z, c4Seed + 53 + k * 23);
      emit(layerAdd, K_GLOW, x, rnd(0.6, 1.6), z, Math.cos(ang) * spd, rnd(1.5, 7.5), Math.sin(ang) * spd,
        rnd(0.45, 1.0), k % 3 === 0 ? C.fireCore : C.fireEdge, HDR.fire * rnd(0.3, 0.6), 1, rnd(0.5, 1.0), rnd(1.4, 2.6), -2, 2.4, bk, (bk - 0.5) * 3.2, 0, rnd(0, 0.08));
    }
    for (let k = 0; k < n(18); k++) {
      const ang = Math.random() * 6.2832;
      const spd = rnd(0.8, 5.5);
      emit(layerAlpha, K_PUFF, x + Math.cos(ang) * rnd(0, 1.5), rnd(0.6, 2.0), z + Math.sin(ang) * rnd(0, 1.5),
        Math.cos(ang) * spd, rnd(1.2, 3.8), Math.sin(ang) * spd,
        rnd(2.6, 4.6), C.soot, rnd(0.9, 1.7), 0.85, rnd(0.7, 1.2), rnd(2.2, 3.8), -0.5, 1.4, Math.random(), rnd(-0.4, 0.4), 1.0, rnd(0.08, 0.4));
    }
    sparks(x, 1.2, z, 0, 0, n(60), C.fireCore, C.fireEdge, HDR.spark, 22, 0);
    chips(x, 1.0, z, 0, 0, n(34), C.concrete, 0.5, 0.035, 0.085, 1.5, 13, 7, 0.02);
    addDecal(1, x, 0.041, z, 5.2, C.soot, 1, 0.82);
    addDecal(1, x + rnd(-1, 1), 0.042, z + rnd(-1, 1), 3.0, C.soot, 0.6, 0.7);
    addDecal(2, x, 0.040, z, 6.5, C.concreteDust, 0.4, 0.8);
  }

  // ---------- Flashbang, smoke & HE canisters (in flight, consolidated 1 DC per active type; 0 DC idle) ----------
  const flashCanGeom = tg(buildCanisterGeometry('flash'));
  const smokeCanGeom = tg(buildCanisterGeometry('smoke'));
  const heCanGeom = tg(buildCanisterGeometry('he'));
  function makeCanisterMaterial(sparkCol) {
    const uSparkCol = { value: sparkCol };
    const uSparkPulse = { value: 1.0 };
    const mat = tm(new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.42,
      metalness: 0.35,
    }));
    mat.userData.uSparkPulse = uSparkPulse;
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uSparkCol = uSparkCol;
      sh.uniforms.uSparkPulse = uSparkPulse;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uSparkPulse;\nattribute float glow;\nvarying float vGlow;')
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\nvGlow = glow;\nif (glow > 0.5) {\n  vec3 spC = vec3(0.0, 0.20, 0.0);\n  transformed = spC + (transformed - spC) * (0.65 + 0.40 * uSparkPulse);\n}'
        );
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uSparkCol;\nuniform float uSparkPulse;\nvarying float vGlow;')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += uSparkCol * vGlow * (vGlow > 0.5 ? uSparkPulse : 0.65);')
        .replace(
          '#include <lights_fragment_maps>',
          [
            '#include <lights_fragment_maps>',
            '#ifndef USE_ENVMAP',
            '  vec3 canRefl = reflect(-geometryViewDir, geometryNormal);',
            '  vec3 canSky = mix(vec3(0.08, 0.08, 0.10), vec3(0.38, 0.48, 0.64), smoothstep(-0.35, 0.85, canRefl.y));',
            '  canSky += vec3(0.72, 0.62, 0.48) * pow(max(saturate(dot(canRefl, normalize(vec3(-0.55, 0.72, 0.42)))), 1e-4), 10.0);',
            '  radiance += canSky * (1.0 - 0.55 * roughnessFactor);',
            '#endif',
          ].join('\n')
        );
    };
    mat.customProgramCacheKey = () => 'canisterPropV1';
    return mat;
  }
  const flashCanMat = makeCanisterMaterial(new THREE.Color(PALETTE.fireCore).multiplyScalar(HDR.spark));
  const smokeCanMat = makeCanisterMaterial(new THREE.Color(0x10b981).multiplyScalar(HDR.teamGlow));
  const heCanMat = makeCanisterMaterial(new THREE.Color(0xef4444).multiplyScalar(HDR.spark));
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
  function makeDebrisState(maxCount, defaultMaxAge) {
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
  function stepDebrisPool(state, maxCount, inst, dt, floorY, grav, bounceRest, restRz, fadeSec) {
    let activeCount = 0;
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
      inst.setMatrixAt(activeCount++, _magDummy.matrix);
    }
    inst.count = activeCount;
    inst.visible = activeCount > 0;
    if (activeCount > 0) inst.instanceMatrix.needsUpdate = true;
  }

  const spentMagGeom = tg(buildSpentMagGeometry());
  const spentMagInst = new THREE.InstancedMesh(spentMagGeom, flashCanMat, MAX_MAGS);
  spentMagInst.name = 'spentMagInst';
  spentMagInst.count = 0;
  spentMagInst.visible = false;
  spentMagInst.frustumCulled = false;
  spentMagInst.castShadow = false;
  spentMagInst.receiveShadow = !low;
  scene.add(spentMagInst);
  const magState = makeDebrisState(MAX_MAGS, 7.0);
  let magCursor = 0;

  function spawnSpentMag(x, z, aim, weapon = 1, crouched = false, prone = false) {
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

  function spawnShotgunHull(ep, ux, uz) {
    const h = hullState[hullCursor];
    hullCursor = (hullCursor + 1) % MAX_HULLS;
    const side = rnd(1.6, 2.8);
    h.active = true;
    h.bounced = false;
    h.settled = false;
    h.floorY = 0;
    h.x = ep.x;
    h.y = ep.y;
    h.z = ep.z;
    h.vx = -uz * side + ux * rnd(-0.45, 0.35);
    h.vy = rnd(2.0, 3.2);
    h.vz = ux * side + uz * rnd(-0.45, 0.35);
    h.rx = rnd(0, 6.2832);
    h.ry = rnd(0, 6.2832);
    h.rz = rnd(0, 6.2832);
    h.vrx = rnd(-18, 18);
    h.vry = rnd(-12, 12);
    h.vrz = rnd(-18, 18);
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

  function spawnBrassCasing(ep, ux, uz, weapon) {
    const c = brassCasingState[brassCasingCursor];
    brassCasingCursor = (brassCasingCursor + 1) % maxCasings;
    const rx = -uz;
    const rz = ux;
    let vSide;
    let vFwd;
    let vy;
    let vrMax;
    if (weapon === 2) {
      c.sx = 1.24; c.sy = 1.28; c.sz = 1.24; c.floorY = 0.031;
      vSide = rnd(2.2, 3.3); vFwd = rnd(-0.6, 0.2); vy = rnd(2.0, 2.8);
      vrMax = 20; c.maxAge = 4.2;
    } else if (weapon === 3) {
      c.sx = 1.05; c.sy = 0.58; c.sz = 1.05; c.floorY = 0.026;
      vSide = rnd(1.9, 3.0); vFwd = rnd(-0.8, -0.1); vy = rnd(2.3, 3.3);
      vrMax = 30; c.maxAge = 3.2;
    } else {
      c.sx = 1.04; c.sy = 1.04; c.sz = 1.04; c.floorY = 0.026;
      vSide = rnd(2.6, 4.0); vFwd = rnd(-0.9, -0.2); vy = rnd(2.2, 3.2);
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
    c.rx = rnd(0, 6.2832);
    c.ry = rnd(0, 6.2832);
    c.rz = rnd(0, 6.2832);
    c.vrx = rnd(-vrMax, vrMax);
    c.vry = rnd(-vrMax, vrMax);
    c.vrz = rnd(-vrMax, vrMax);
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
      makeGibPool(buildGibHeadGeometry(0), MAX_GIB_HEAD, 0.16, 0.40, 6.2, Math.PI * 0.46, 0.2, 0.22),
      makeGibPool(buildGibHeadGeometry(1), MAX_GIB_HEAD, 0.16, 0.40, 6.2, Math.PI * 0.46, 0.2, 0.22),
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
      makeGibPool(buildGibTorsoGeometry(0), MAX_GIB_TORSO, 0.095, 0.22, 10.5, 0, 0, 0.30),
      makeGibPool(buildGibTorsoGeometry(1), MAX_GIB_TORSO, 0.095, 0.22, 10.5, 0, 0, 0.30),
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
      if (allowTrails && wallSpd > 1.4 && g.bleedBudget > 0) {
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
    if (airborne && allowTrails && hSpd > 2.2 && g.bleedBudget > 0) {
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
        if (allowTrails && impactVy > 1.35 && g.bleedBudget > 0) {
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
          if (allowTrails && g.skidDist >= 0.30 && g.bleedBudget > 0) {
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
          if (allowTrails && g.bleedBudget > 0) {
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
    const ux = Math.cos(baseAng);
    const uz = Math.sin(baseAng);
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

    // 2. Floor explosive gore crater: dark pools + radial splatter fans + blast-drag smear trails
    const sh0 = bloodHash01(vx, vz, seed + 5);
    addBloodDecal(5, vx, 0.042, vz, 0.95 + power * 0.45, sh0 * 6.2832, sh0, 0.92, 0.35);
    addBloodDecal(5, vx + ux * 0.55, 0.044, vz + uz * 0.55, 0.72 + power * 0.35, baseAng, bloodHash01(vz, vx, seed + 9), 0.86, 0.22);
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
    addBloodDecal(6, vx + ux * 0.85, 0.043, vz + uz * 0.85, 0.85 + power * 0.4, baseAng, bloodHash01(vx, vz, seed + 61), 0.82, 0.3);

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
  function spawnDeathBloodSpill(vx, vz, fallAng, seed) {
    const ux = Math.cos(fallAng);
    const uz = Math.sin(fallAng);
    const h0 = bloodHash01(vx, vz, seed + 3);
    const h1 = bloodHash01(vz, vx, seed + 11);
    const h2 = bloodHash01(vx + vz, fallAng, seed + 19);
    // Arterial spray mist & bouncing droplets shooting out behind the falling body
    emit(layerAlpha, K_PUFF, vx, 0.92, vz, ux * 1.9, 0.35, uz * 1.9, 0.44, C.bloodMist, 0.55, 0.56, 0.14, 0.52, 0.4, 2.8, h0, 0, 0, 0);
    const nDrops = n(7);
    for (let k = 0; k < nDrops; k++) {
      const hk = bloodHash01(vx, vz, seed + k * 29 + 5);
      const a = fallAng + (hk - 0.5) * 1.15;
      const spd = 1.8 + bloodHash01(vz, vx, seed + k * 31) * 3.4;
      emit(layerAlpha, K_CHIP, vx + ux * 0.12, 0.82 + hk * 0.35, vz + uz * 0.12,
        Math.cos(a) * spd, 0.9 + hk * 2.2, Math.sin(a) * spd,
        1.1 + hk * 0.8, C.bloodWet, 0.88, 1, 0.022, 0.036, 16, 0, hk, (hk - 0.5) * 18, 1.15, 0);
    }
    // 1. Trailing blood drag smear behind/along the corpse collapse path
    addBloodDecal(6, vx + ux * 0.34, 0.044, vz + uz * 0.34, 0.62 + h0 * 0.28, fallAng, h0, 0.84, 0.32);
    // 2. Organic blood puddle pooling around the fallen torso & shoulders
    addBloodDecal(5, vx + ux * 0.72, 0.042, vz + uz * 0.72, 0.62 + h1 * 0.32, h1 * 6.2832, h1, 0.88, 0.28);
    // 3. Directional exit back-spatter fan behind/beyond the fallen head/body
    const fanX = vx + ux * (1.02 + h2 * 0.42);
    const fanZ = vz + uz * (1.02 + h2 * 0.42);
    if (!isSolidTile(fanX, fanZ)) {
      addBloodDecal(4, fanX, 0.044, fanZ, 0.66 + h2 * 0.36, fallAng + (h0 - 0.5) * 0.3, h2, 0.88, 0.16);
    } else {
      const ws = snapWallDecalToFace(vx, vz, ux, uz, 1.8, vx + ux * 0.65, vz + uz * 0.65);
      addBloodDecal(7, ws.wx, clamp(0.75 + h2 * 0.45, 0.28, ws.maxY > 0 ? Math.min(1.32, ws.maxY - 0.12) : 1.32), ws.wz, 0.48 + h2 * 0.24, fallAng, h2, 0.86, 0.16, false, ws.nx, 0, ws.nz, ws.maxY);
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
      const ang = h0 * 6.2832;
      const spd = speed * (0.35 + h1 * 0.65);
      emit(layerAdd, K_SPARK, x, y, z,
        nx * spd * 0.7 + Math.cos(ang) * spd * 0.75, 0.6 + h2 * 3.0, nz * spd * 0.7 + Math.sin(ang) * spd * 0.75,
        0.16 + h1 * 0.20, (k & 1) === 0 ? cA : cB, gain, 1, 0.028, 0.011, 13, 3.2, h0, 0, 0.034, delay || 0);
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
    ring(x, 0.09, z, C.shield, 1.45, 0.88, 0.22, 1.45, 0.30, 0.09, dly);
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
  function spawnDeathImpactVfx(ag, cls, cInfo, impactDelay = 0) {
    const vx = ag.x;
    const vz = ag.y;
    const team = ag.team === 1 ? 1 : 0;
    const teamCol = team === 1 ? C.blue : C.red;
    const fallAng = cls.fallAng;
    const ux = Math.cos(fallAng);
    const uz = Math.sin(fallAng);
    const seed = cls.seed;
    const dly = (cls.killClass === 'he' || cls.killClass === 'melee') ? 0 : Math.max(0, impactDelay);
    const haveInfo = Boolean(cInfo && cInfo.active);
    const isProne = Boolean(ag.prone || (haveInfo && (cInfo.laidDown || cInfo.deathClass === 'prone')));
    const headY = (haveInfo && Number.isFinite(cInfo.headY))
      ? cInfo.headY
      : (ag.prone ? 0.34 : ag.crouched ? 1.08 : 1.56);
    const h0 = bloodHash01(vx, vz, seed + 3);
    const h1 = bloodHash01(vz, vx, seed + 11);
    const h2 = bloodHash01(vx + vz, fallAng, seed + 19);

    if (cls.killClass === 'he') {
      ring(vx, 0.1, vz, teamCol, 1.5, 0.9, 0.35, 2.3, 0.45, 0.07, 0);
      detDust(vx, 0.3, vz, 0, 0, 2, C.concreteDust, 0.42, 0.4, 0.25, 0.9, 0.9, 0.05, seed + 461);
      spawnDismemberment(vx, vz, team, cls.bx, cls.bz, cls.bDist, false, cls.dMask, seed);
      return;
    }

    if (cls.killClass === 'shotgun_close') {
      const pwr = cls.sgPower;
      ring(vx, 0.1, vz, teamCol, 1.55, 0.9, 0.35, 2.45, 0.45, 0.075, dly);
      if (!isProne) {
        ring(vx + ux * 0.65, 0.08, vz + uz * 0.65, C.concreteDust, 0.72, 0.45, 0.25, 1.45, 0.36, 0.06, dly + 0.36);
      }
      const nMist = n(3);
      for (let k = 0; k < nMist; k++) {
        const frac = nMist > 1 ? ((k / (nMist - 1)) - 0.5) : 0;
        const a = fallAng + frac * 0.90;
        const hm = bloodHash01(vx, vz, seed + k * 37 + 17);
        const spd = (2.2 + hm * 1.6) * pwr;
        emit(layerAlpha, K_PUFF, vx + Math.cos(a) * 0.16, 0.88 + hm * 0.24, vz + Math.sin(a) * 0.16,
          Math.cos(a) * spd, 0.38 + hm * 0.35, Math.sin(a) * spd,
          0.46 + hm * 0.18, C.bloodMist, 0.58, 0.60, 0.18, 0.58 * pwr + hm * 0.16, 0.45, 2.6, hm, (hm - 0.5) * 1.2, 0, dly);
      }
      const nDrops = n(11);
      for (let k = 0; k < nDrops; k++) {
        const hk = bloodHash01(vx, vz, seed + k * 29 + 7);
        const hk2 = bloodHash01(vz, vx, seed + k * 31 + 13);
        const a = fallAng + (hk - 0.5) * 1.36;
        const spd = (2.4 + hk2 * 4.4) * pwr;
        emit(layerAlpha, K_CHIP, vx + ux * 0.14, 0.76 + hk * 0.42, vz + uz * 0.14,
          Math.cos(a) * spd, 0.85 + hk2 * 2.1 * pwr, Math.sin(a) * spd,
          0.95 + hk * 0.55, (k & 1) ? C.bloodWet : C.bloodDark, 0.72, 0.88,
          0.015 + hk * 0.008, 0.022 + hk2 * 0.010, 17.5, 0, hk, (hk2 - 0.5) * 16, 2.2, dly);
      }
      addBloodDecal(6, vx + ux * 0.38, 0.043, vz + uz * 0.38, (0.76 + h0 * 0.28) * pwr, fallAng, h0, 0.88, 0.34);
      addBloodDecal(5, vx + ux * 0.78, 0.042, vz + uz * 0.78, (0.74 + h1 * 0.32) * pwr, h1 * 6.2832, h1, 0.90, 0.32);
      for (let s = -1; s <= 1; s += 2) {
        const hs = bloodHash01(vx, vz, seed + (s > 0 ? 73 : 67));
        const fanAng = fallAng + s * 0.26 + (hs - 0.5) * 0.12;
        const dist = (1.06 + hs * 0.46) * pwr;
        const fx = vx + Math.cos(fanAng) * dist;
        const fz = vz + Math.sin(fanAng) * dist;
        if (!isSolidTile(fx, fz)) {
          addBloodDecal(4, fx, 0.044, fz, 0.68 + hs * 0.34, fanAng, hs, 0.88, 0.18);
        } else {
          const ws = snapWallDecalToFace(vx, vz, Math.cos(fanAng), Math.sin(fanAng), dist + 0.5, vx + Math.cos(fanAng) * 0.65, vz + Math.sin(fanAng) * 0.65);
          addBloodDecal(7, ws.wx, clamp(0.78 + hs * 0.42, 0.28, ws.maxY > 0 ? Math.min(1.32, ws.maxY - 0.12) : 1.32), ws.wz, 0.52 + hs * 0.26, fanAng, hs, 0.88, 0.16, false, ws.nx, 0, ws.nz, ws.maxY);
        }
      }
      detDust(vx + ux * 0.65, 0.22, vz + uz * 0.65, 0, 0, n(5), C.concreteDust, 0.48, 0.48, 0.28, 1.15, 0.95, dly + (isProne ? 0.08 : 0.36), seed + 401);
      if (cls.popHelmet) {
        emit(layerAdd, K_STAR, vx, headY, vz, 0, 0, 0, 0.09, C.silver, HDR.spark, 1, 0.12, 0.42, 0, 0, h0, 0, 4, dly);
        detSparks(vx, headY, vz, ux, uz, n(4), C.silver, C.objective, HDR.spark * 0.9, 5.6, dly, seed + 409);
      }
      return;
    }

    if (cls.killClass === 'dmr_headshot') {
      ring(vx, 0.1, vz, teamCol, 1.45, 0.9, 0.30, 2.05, 0.38, 0.065, dly);
      const nMist = n(2);
      for (let k = 0; k < nMist; k++) {
        const hm = bloodHash01(vx, vz, seed + k * 41 + 21);
        const a = fallAng + (hm - 0.5) * 0.28;
        const spd = 3.2 + hm * 1.4;
        emit(layerAlpha, K_PUFF, vx + ux * (0.10 + k * 0.14), headY, vz + uz * (0.10 + k * 0.14),
          Math.cos(a) * spd, 0.15 + hm * 0.22, Math.sin(a) * spd,
          0.34 + hm * 0.10, C.bloodMist, 0.56, 0.55, 0.10, 0.42, 0.3, 3.2, hm, (hm - 0.5) * 0.8, 0, dly);
      }
      const nDrops = n(7);
      for (let k = 0; k < nDrops; k++) {
        const hk = bloodHash01(vx, vz, seed + k * 29 + 23);
        const hk2 = bloodHash01(vz, vx, seed + k * 37 + 27);
        const a = fallAng + (hk - 0.5) * 0.52;
        const spd = 3.8 + hk2 * 3.4;
        emit(layerAlpha, K_CHIP, vx + ux * 0.10, headY, vz + uz * 0.10,
          Math.cos(a) * spd, 0.5 + hk2 * 1.4, Math.sin(a) * spd,
          0.85 + hk * 0.45, C.bloodWet, 0.70, 0.86, 0.012, 0.019, 17.5, 0, hk, (hk2 - 0.5) * 14, 2.6, dly);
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
      addBloodDecal(6, vx + ux * 0.32, 0.043, vz + uz * 0.32, 0.52 + h0 * 0.20, fallAng, h0, 0.82, 0.30);
      addBloodDecal(5, vx + ux * 0.62, 0.042, vz + uz * 0.62, 0.58 + h1 * 0.24, h1 * 6.2832, h1, 0.86, 0.28);
      const farD = 1.35 + h2 * 0.50;
      const fx = vx + ux * farD;
      const fz = vz + uz * farD;
      if (!isSolidTile(fx, fz)) {
        addBloodDecal(4, fx, 0.044, fz, 0.62 + h2 * 0.30, fallAng + (h0 - 0.5) * 0.18, h2, 0.88, 0.16);
      } else {
        const ws = snapWallDecalToFace(vx, vz, ux, uz, farD + 0.5, vx + ux * 0.72, vz + uz * 0.72);
        addBloodDecal(7, ws.wx, clamp(1.25, 0.28, ws.maxY > 0 ? Math.min(1.32, ws.maxY - 0.12) : 1.32), ws.wz, 0.50 + h2 * 0.22, fallAng, h2, 0.88, 0.16, false, ws.nx, 0, ws.nz, ws.maxY);
      }
      detDust(vx + ux * 0.25, 0.18, vz + uz * 0.25, 0, 0, n(2), C.concreteDust, 0.40, 0.38, 0.20, 0.75, 0.80, dly + (isProne ? 0.06 : 0.24), seed + 421);
      if (cls.popHelmet) {
        emit(layerAdd, K_STAR, vx, headY, vz, 0, 0, 0, 0.09, C.silver, HDR.spark, 1, 0.12, 0.44, 0, 0, h1, 0, 4, dly);
        detSparks(vx, headY, vz, ux, uz, n(5), C.silver, C.objective, HDR.spark, 6.2, dly, seed + 429);
      }
      return;
    }

    if (cls.killClass === 'melee') {
      ring(vx, 0.1, vz, cls.isBackstab ? C.crimson : teamCol, 0.95, 0.65, 0.22, 1.35, 0.34, 0.06, 0);
      const nMist = n(2);
      for (let k = 0; k < nMist; k++) {
        const hm = bloodHash01(vx, vz, seed + k * 37 + 41);
        const a = fallAng + (hm - 0.5) * 0.75;
        const spd = 1.2 + hm * 0.9;
        emit(layerAlpha, K_PUFF, vx + Math.cos(a) * 0.10, 0.88, vz + Math.sin(a) * 0.10,
          Math.cos(a) * spd, 0.22 + hm * 0.22, Math.sin(a) * spd,
          0.42 + hm * 0.12, C.bloodDark, 0.65, 0.58, 0.12, 0.44, 0.45, 2.8, hm, (hm - 0.5) * 1.0, 0, 0);
      }
      const nDrops = n(cls.isBackstab ? 10 : 8);
      for (let k = 0; k < nDrops; k++) {
        const hk = bloodHash01(vx, vz, seed + k * 29 + 43);
        const hk2 = bloodHash01(vz, vx, seed + k * 31 + 47);
        const a = fallAng + (hk - 0.5) * 1.25;
        const spd = 1.5 + hk2 * 1.9;
        emit(layerAlpha, K_CHIP, vx + ux * 0.08, 0.78 + hk * 0.28, vz + uz * 0.08,
          Math.cos(a) * spd, 0.55 + hk2 * 1.2, Math.sin(a) * spd,
          1.0 + hk * 0.65, (k & 1) ? C.bloodDark : C.bloodWet, 0.90, 1, 0.022, 0.034, 16, 0, hk, (hk2 - 0.5) * 18, 1.15, 0);
      }
      addBloodDecal(5, vx + ux * 0.35, 0.042, vz + uz * 0.35, 0.66 + h1 * 0.28, h1 * 6.2832, h1, 0.90, 0.44);
      const slashAng = fallAng + (cls.isBackstab ? 0.32 : 0.45);
      addBloodDecal(4, vx + Math.cos(slashAng) * 0.68, 0.044, vz + Math.sin(slashAng) * 0.68, 0.56 + h2 * 0.24, slashAng, h2, 0.86, 0.36);
      addBloodDecal(6, vx + ux * 0.28, 0.044, vz + uz * 0.28, 0.54 + h0 * 0.22, fallAng, h0, 0.84, 0.42);
      detDust(vx + ux * 0.35, 0.16, vz + uz * 0.35, 0, 0, n(3), C.concreteDust, 0.38, 0.36, 0.20, 0.78, 0.82, isProne ? 0.06 : 0.32, seed + 441);
      return;
    }

    // Default 'rifle' death choreography
    ring(vx, 0.1, vz, teamCol, 1.35, 0.9, 0.35, 2.1, 0.42, 0.07, dly);
    spawnDeathBloodSpill(vx, vz, fallAng, seed);
    detDust(vx + ux * 0.45, 0.20, vz + uz * 0.45, 0, 0, n(2), C.concreteDust, 0.40, 0.38, 0.22, 0.85, 0.85, dly + (isProne ? 0.06 : 0.30), seed + 481);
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
    g.scale(1.06, 1.0, 1.02);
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
  const dropCenterX = useDetailedDrops ? [-0.18, -0.22, -0.34] : [0, 0, 0];
  const dropScale = useDetailedDrops ? 0.95 : 1.0;
  const dropPool = [];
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
    tag.position.set(0, 1.05, 0);
    tag.scale.set(1.25, 0.625, 1);
    tag.renderOrder = 18;
    setOverlay(tag);
    root.add(tag);
    scene.add(root);
    dropPool.push({ root, wHolder, meshes, tag, tagMat });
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
    slot.landT = 0.42;
    slot.settleT = 0.64;
    slot.bounced = false;
    slot.startX = sx;
    slot.startY = Math.max(0.16, sy);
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
  const CLATTER_CENTER_X = [-0.18, -0.22, -0.34, -0.10, -0.10];
  const CLATTER_SCALE = [1.12, 1.12, 1.12, 1.22, 1.25];
  const CLATTER_FLOOR_Y = [0.080, 0.085, 0.105, 0.050, 0.040];
  const CLATTER_WALL_PAD = [0.36, 0.36, 0.44, 0.18, 0.18];
  const useDetailedClatter = Array.isArray(deps.clatterWeaponGeoms) && deps.clatterWeaponGeoms.length === 5;
  const useTeamClatter = useDetailedClatter && Array.isArray(deps.clatterWeaponGeomsByTeam) && deps.clatterWeaponGeomsByTeam.length === 2;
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
  const helmetGeoms = useDetailedHelmets
    ? deps.helmetPropGeoms
    : [tg(buildFallbackHelmetGeometry(0)), tg(buildFallbackHelmetGeometry(1))];
  const MAX_POPPED_HELMETS = low ? 4 : 6;
  const poppedHelmetPool = [];
  for (let i = 0; i < MAX_POPPED_HELMETS; i++) {
    const root = new THREE.Group();
    root.name = `poppedHelmet_${i}`;
    // Rotate pitch before yaw so overturned helmets keep uniform floor clearance at every yaw angle.
    root.rotation.order = 'YXZ';
    root.visible = false;
    const mesh = new THREE.Mesh(helmetGeoms[0], dropGunMat);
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
    slot.mesh.geometry = useTeamClatter ? deps.clatterWeaponGeomsByTeam[tIdx][w] : clatterGeoms[w];
    slot.mesh.position.set(detailedW ? CLATTER_CENTER_X[w] : 0, 0, 0);
    slot.mesh.scale.setScalar(CLATTER_SCALE[w]);

    slot.active = true;
    slot.settled = false;
    slot.weapon = w;
    slot.bounces = 0;
    slot.floorY = CLATTER_FLOOR_Y[w];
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
    slot.restRx = ((seed & 1) ? 1 : -1) * Math.PI * 0.5;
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

  function spawnPoppedHelmet(hx, hy, hz, fallbackX, fallbackZ, team, hitAng, mode, seed) {
    const slot = poppedHelmetPool[poppedHelmetCursor];
    poppedHelmetCursor = (poppedHelmetCursor + 1) % MAX_POPPED_HELMETS;
    const tIdx = team === 1 ? 1 : 0;
    const h0 = bloodHash01(hx, hz, seed + 809);
    const h1 = bloodHash01(hz, hx, seed + 811);
    const h2 = bloodHash01(hx + hz, hy, seed + 821);
    const safe = clampSpawnOutOfSolid(hx, hz, fallbackX, fallbackZ, 0.20);
    const overturned = (seed & 4) !== 0;
    const floorY = overturned ? (tIdx === 1 ? 0.220 : 0.245) : 0.025;
    const restRx = overturned ? 2.58 : 0.0;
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
    slot.mesh.geometry = helmetGeoms[tIdx];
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
    }
    dropArrivalCursor = 0;
    dropTeamByKey.clear();
    prevDropCount = 0;
    curDropCount = 0;
  }

  // ---------- Belief ghosts (sculpted 3D hologram, 1 wireframe + 1 core DC per ghost) ----------
  const ghostCoreGeom = tg(buildGhostGeometry());
  const ghostWireGeom = tg(new THREE.EdgesGeometry(ghostCoreGeom, 24));
  const ghostHexRingGeom = tg(new THREE.RingGeometry(0.54, 0.64, 6));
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
    const hexRingMat = tm(new THREE.MeshBasicMaterial({ color: PALETTE.teamBlue, transparent: true, opacity: 0.72, depthWrite: false, side: THREE.DoubleSide }));
    const hexRing = new THREE.Mesh(ghostHexRingGeom, hexRingMat);
    hexRing.rotation.x = -Math.PI / 2;
    hexRing.position.y = 0.08;
    hexRing.renderOrder = 20;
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
    tagSprite.position.set(0, 1.86, 0);
    tagSprite.scale.set(2.0, 1.0, 1);
    tagSprite.renderOrder = 21;
    setOverlay(tagSprite);
    root.add(core, wire, hexRing, bracket, tagSprite);
    scene.add(root);
    ghostPool.push({ root, core, coreMat, coreU, wire, edgeMat, hexRing, hexRingMat, bracket, bracketMat, tagCtx, tagTex, lastKey: '' });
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
    for (let i = 0; i < 8; i++) { recentMuzzles[i * 4 + 2] = -1; recentMuzzles[i * 4 + 3] = -1; }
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
      tickSpan = 0.05 * clamp(step, 1, 3);
      const fTracers = frame.tracers || [];
      for (let i = 0; i < fTracers.length; i++) {
        const tr = fTracers[i];
        const team = tr.team || 0;
        const weapon = tr.weapon ?? 1;
        const hitKind = tr.hit_kind || 0;
        if (weapon === 4 || hitKind === 9 || hitKind === 10) {
          spawnSlash(tr.x0, tr.y0, tr.x1, tr.y1, weapon, hitKind, team, agents, nAgents, tr.owner);
          continue;
        }
        if (!isVisibleInView(tr.x0, tr.y0, team, PRONE_MUZZLE_FLASH_Z) && !isVisibleInView(tr.x1, tr.y1, team, SIGHT_Z_STAND)) continue;
        spawnTracer(tr.x0, tr.y0, tr.x1, tr.y1, weapon, hitKind, team, agents, nAgents, tr.owner);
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
      ? 0.75 + (0.55 + 0.65 * maxHeUrgency) * Math.sin(ctx.nowSec * (32 + 36 * maxHeUrgency))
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
      _magDummy.position.set(sm.x + offX, 0.105 * canScale, sm.y + offZ);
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
      if (ctx.newTick && smallStep && step > 0) {
        // Wounded operator bleeding trail: badly injured operators (< 45% HP) drip blood as they move
        if (alive && visAg && Number.isFinite(prevX[id]) && Number.isFinite(prevY[id])) {
          const maxHp = ag.max_hp || 100;
          const hpFrac = (ag.hp || 0) / Math.max(1, maxHp);
          if (hpFrac > 0 && hpFrac < 0.45) {
            const moved = Math.hypot(ag.x - prevX[id], ag.y - prevY[id]);
            if (moved > 0.02 && moved < 2.2) {
              bleedAcc[id] += moved;
              if (bleedAcc[id] >= 0.72) {
                bleedAcc[id] = 0;
                const moveAng = Math.atan2(ag.y - prevY[id], ag.x - prevX[id]);
                const sh = bloodHash01(ag.x, ag.y, id * 29 + curTick);
                const severity = clamp((0.45 - hpFrac) / 0.35, 0.2, 1);
                addBloodDecal(sh > 0.45 ? 5 : 6, ag.x - Math.cos(moveAng) * 0.16, 0.042, ag.y - Math.sin(moveAng) * 0.16,
                  0.14 + severity * 0.14, moveAng, sh, 0.52 + severity * 0.26, 0.32);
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
          spawnPoppedHelmet(ag.x, dinkY, ag.y, ag.x, ag.y, ag.team || 0, hitAng, 'dink', dinkSeed);
        }
        // Armor shatter fallback (HE / melee / non-tracer armor break): deduplicated via armorBrokenThisTick.
        const curArmor = Number.isFinite(ag.armor) ? ag.armor : 0;
        if (alive && visAg && prevArmor[id] > 0.5 && curArmor <= 0.5 && !armorBrokenThisTick[id]) {
          armorBrokenThisTick[id] = 1;
          const aim = ag.aim || 0;
          const shY = ag.prone ? 0.28 : ag.crouched ? 0.72 : 1.08;
          const shSeed = (Math.imul(id + 1, 0x9e3779b1) ^ Math.imul(curTick + 19, 0x85ebca6b) ^ Math.imul(Math.round(ag.x * 4) | 0, 0xc2b2ae35)) >>> 0;
          spawnArmorShatter(ag.x, shY, ag.y, -Math.cos(aim), -Math.sin(aim), 1, 0, shSeed);
        }
        // Ballistic shield shatter (polycarbonate guard-break burst at shield front).
        const curShieldHp = Number.isFinite(ag.shield_hp) ? ag.shield_hp : 0;
        if (alive && visAg && prevShieldHp[id] > 0.5 && curShieldHp <= 0.5) {
          const aim = ag.aim || 0;
          const ca = Math.cos(aim);
          const sa = Math.sin(aim);
          const sx = ag.x + ca * 0.45;
          const sy = ag.prone ? 0.32 : ag.crouched ? 0.74 : 1.05;
          const sz = ag.y + sa * 0.45;
          const shSeed = (Math.imul(id + 3, 0x9e3779b1) ^ Math.imul(curTick + 31, 0x85ebca6b) ^ Math.imul(Math.round(ag.x * 4) | 0, 0xc2b2ae35)) >>> 0;
          emit(layerAdd, K_STAR, sx, sy, sz, 0, 0, 0, 0.13, C.shield, HDR.spark * 1.1, 1, 0.20, 0.72, 0, 0, bloodHash01(sx, sz, shSeed + 91), 0, 6, 0);
          ring(sx, 0.09, sz, C.shield, 1.6, 0.92, 0.25, 1.9, 0.34, 0.085, 0);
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
          spawnDeathImpactVfx(ag, cls, cInfo, victimImpactDelay[id] > 0 ? victimImpactDelay[id] : 0);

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
            spawnPoppedHelmet(hx, hy, hz, ag.x, ag.y, ag.team || 0, cls.fallAng, cls.killClass, cls.seed);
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
          spawnSpentMag(ag.x, ag.y, ag.aim || 0, ag.weapon, Boolean(ag.crouched), Boolean(ag.prone));
          magDropped[id] = 1;
        }
        if (alive && visAg) evadeFx(ag, id);
      }
      prevAlive[id] = alive;
      prevHp[id] = (ag.hp || 0) + (ag.armor || 0);
      prevArmor[id] = alive ? (visAg ? (Number.isFinite(ag.armor) ? ag.armor : 0) : -1) : 0;
      prevShieldHp[id] = alive ? (visAg ? (Number.isFinite(ag.shield_hp) ? ag.shield_hp : 0) : -1) : 0;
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
    stepDebrisPool(magState, MAX_MAGS, spentMagInst, simPhysStep, 0.04, 14, 0.32, 0, 0.8);
    stepDebrisPool(hullState, MAX_HULLS, shotgunHullInst, simPhysStep, 0.032, 15, 0.38, Math.PI * 0.5, 0.7);
    stepDebrisPool(brassCasingState, maxCasings, brassCasingInst, simPhysStep, 0.022, 16, 0.42, Math.PI * 0.5, 0.65);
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

    // ---- Smoke ----
    updateSmoke(frame, dt, honestTeam >= 0);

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
    for (let i = 0; i < drops.length && dropUsed < MAX_DROPS; i++) {
      const dr = drops[i];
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
      const arr = findDropArrival(drId, drQx, drQy, drW);
      if (useTeamDrops) {
        const storedT = dropTeamByKey.get(dropKeyOf(drId, drQx, drQy, drW));
        const tIdx = (storedT === 0 || storedT === 1) ? storedT : ((dr.team === 0 || dr.team === 1) ? dr.team : 1);
        const wantG = deps.dropWeaponGeomsByTeam[tIdx][wIdx];
        if (slot.meshes[wIdx].geometry !== wantG) slot.meshes[wIdx].geometry = wantG;
      }
      let cScale = 0.96 + 0.07 * pulse;
      if (arr && arr.age < arr.settleT) {
        const restY = CLATTER_FLOOR_Y[wIdx];
        const t0 = clamp(arr.age / arr.landT, 0, 1);
        if (arr.age <= arr.landT) {
          const hx = smooth01(t0);
          const wx = arr.startX + (arr.endX - arr.startX) * hx;
          const wz = arr.startZ + (arr.endZ - arr.startZ) * hx;
          slot.wHolder.position.x = wx - dr.x;
          slot.wHolder.position.z = wz - dr.y;
          if (t0 < 0.62) {
            const u = t0 / 0.62;
            const arcY = arr.startY + (restY - arr.startY) * (u * u) + 0.36 * u * (1 - u);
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
        cScale *= smooth01((arr.age - 0.28) / 0.24);
        slot.tagMat.opacity = smooth01((arr.age - 0.32) / 0.24);
      } else {
        if (arr) arr.active = false;
        slot.wHolder.position.set(0, hoverY, 0);
        slot.wHolder.rotation.set(hoverRx, hoverRy, hoverRz);
        slot.tagMat.opacity = 1;
      }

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
    }
    for (let i = dropUsed; i < MAX_DROPS; i++) dropPool[i].root.visible = false;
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

    // ---- Belief ghosts (with overlap suppression) ----
    const ghosts = frame.ghosts || [];
    let ghostUsed = 0;
    if (ctx.showGhosts) {
      for (let i = 0; i < ghosts.length && ghostUsed < MAX_GHOSTS; i++) {
        const gh = ghosts[i];
        if (viewMode === 'blue' && gh.observer_team === 0) continue;
        if (viewMode === 'red' && gh.observer_team === 1) continue;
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
              if (dx * dx + dy * dy <= threshSq) { suppress = true; break; }
            }
          }
        } else if (honestTeam >= 0) {
          if (gh.visible_to_observer) {
            suppress = true;
          } else {
            for (let j = 0; j < nAgents; j++) {
              const ag = agents[j];
              if (!ag.alive || ag.downed || ag.team === honestTeam) continue;
              const dx = gh.x - ag.x;
              const dy = gh.y - ag.y;
              if (dx * dx + dy * dy <= 1.6 * 1.6 && isVisibleInView(ag.x, ag.y, ag.team, ag)) { suppress = true; break; }
            }
          }
        }
        if (suppress) continue;

        const slot = ghostPool[ghostUsed++];
        const conf = clamp(gh.conf || 0.5, 0.1, 1.0);
        const isBlueTarget = gh.team === 1;
        slot.root.visible = true;
        slot.root.position.set(gh.x, 0, gh.y);
        if (isJepa) {
          const hex = isBlueTarget ? PALETTE.teamBlue : PALETTE.teamRed;
          const pulse = 0.88 + 0.12 * Math.sin(ctx.nowSec * 5 + i);
          const bob = 0.055 * Math.sin(ctx.nowSec * 3.5 + i);
          slot.edgeMat.color.setHex(hex);
          slot.edgeMat.opacity = (0.5 + 0.36 * conf) * pulse;
          slot.coreU.uColor.value.setHex(hex);
          slot.coreU.uOpacity.value = (0.28 + 0.22 * conf) * pulse;
          slot.wire.position.y = bob;
          slot.core.position.y = bob;
          slot.hexRing.visible = true;
          slot.bracket.visible = false;
          slot.hexRingMat.color.setHex(hex);
          slot.hexRingMat.opacity = 0.72 * conf;
          slot.hexRing.position.y = 0.08 + 0.02 * Math.sin(ctx.nowSec * 3.5 + i);
          slot.hexRing.rotation.z = -ctx.nowSec * 1.4;
        } else {
          const hex = isBlueTarget ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge;
          slot.edgeMat.color.setHex(hex);
          slot.edgeMat.opacity = 0.38 * conf;
          slot.coreU.uColor.value.setHex(hex);
          slot.coreU.uOpacity.value = 0.18 * conf;
          slot.wire.position.y = 0;
          slot.core.position.y = 0;
          slot.hexRing.visible = false;
          slot.bracket.visible = true;
          slot.bracketMat.color.setHex(hex);
          slot.bracketMat.opacity = 0.38 * conf;
        }
        const pct = Math.round(conf * 100);
        const srcTag = isJepa ? 'JEPA' : 'MEM';
        const key = `${srcTag}|${pct}|${isBlueTarget ? 0 : 1}`;
        if (key !== slot.lastKey) {
          slot.lastKey = key;
          const g = slot.tagCtx;
          const strong = hexCss(isBlueTarget ? PALETTE.teamBlue : PALETTE.teamRed);
          const soft = hexCss(isBlueTarget ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge);
          g.clearRect(0, 0, 128, 64);
          traceRoundedRect(g, 6, 14, 116, 36, 6);
          g.fillStyle = isJepa ? 'rgba(11, 12, 15, 0.90)' : 'rgba(11, 12, 15, 0.74)';
          g.fill();
          g.globalAlpha = isJepa ? 1 : 0.65;
          g.strokeStyle = isJepa ? strong : soft;
          g.lineWidth = 2.0;
          g.stroke();
          g.globalAlpha = 1;
          g.fillStyle = soft;
          g.font = '800 16px ui-monospace, Menlo, monospace';
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(`${srcTag} ${pct}%`, 64, 33);
          slot.tagTex.needsUpdate = true;
        }
      }
    }
    for (let i = ghostUsed; i < MAX_GHOSTS; i++) ghostPool[i].root.visible = false;

    // ---- Unified Operator Nameplates + Radio Status Tags (strictly Honest-View gated) ----
    const showNameplates = ctx.showNameplates !== false;
    const showRadio = ctx.showRadio !== false;
    const showDeathMarkers = ctx.showDeathMarkers !== false;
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

        // Keep-out obstacles for visible living operator bodies + Site A/B chips
        // so nudged plates never cover operators or bomb-site badges
        const obstacles = [];
        const opsList = ctx.agents || [];
        for (let i = 0; i < opsList.length; i++) {
          const ag = opsList[i];
          if (!ag || !ag.alive || ag.downed) continue;
          if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
          const bodySy = 0.88 * RADIO_COS_PITCH - ag.y * RADIO_SIN_PITCH;
          obstacles.push({
            x: ag.x,
            y: bodySy,
            halfW: Math.max(0.75, 11 * uPx.value),
            halfH: Math.max(0.78 * RADIO_COS_PITCH, 13 * uPx.value),
          });
        }
        const siteChips = [frame.site_a, frame.site_b];
        for (let i = 0; i < siteChips.length; i++) {
          const sc = siteChips[i];
          if (!Array.isArray(sc) || sc.length < 2) continue;
          obstacles.push({
            x: sc[0],
            y: 2.95 * RADIO_COS_PITCH - sc[1] * RADIO_SIN_PITCH,
            halfW: Math.max(1.25, 15 * uPx.value),
            halfH: Math.max(0.72, 11 * uPx.value),
          });
        }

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

        const hasBounds = Number.isFinite(ctx.camHalfW) && Number.isFinite(ctx.camHalfH) && ctx.camHalfW > 0 && ctx.camHalfH > 0;
        const padMargin = Math.max(0.4, 8 * uPx.value);
        const placed = resolveNameplateLayout(layoutInputs, {
          upDir: 1,
          padX: Math.max(0.28, 5 * uPx.value),
          padY: Math.max(0.20, 4 * uPx.value),
          minX: hasBounds ? (ctx.camTargetX - ctx.camHalfW + padMargin) : -Infinity,
          maxX: hasBounds ? (ctx.camTargetX + ctx.camHalfW - padMargin) : Infinity,
          minY: hasBounds ? (-ctx.camTargetZ * RADIO_SIN_PITCH - ctx.camHalfH + padMargin) : -Infinity,
          maxY: hasBounds ? (-ctx.camTargetZ * RADIO_SIN_PITCH + ctx.camHalfH - padMargin) : Infinity,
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
      decalAttrP.needsUpdate = true;
      decalAttrQ.needsUpdate = true;
      decalAttrC.needsUpdate = true;
      decalAttrN.needsUpdate = true;
      decalDirty = false;
    }
    stepDynLights();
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
    for (let i = 0; i < geoms.length; i++) geoms[i].dispose();
    for (let i = 0; i < mats.length; i++) mats[i].dispose();
    for (let i = 0; i < texs.length; i++) texs[i].dispose();
  }

  return { update, onEvent, requestClear, dispose, getNameplateCount: () => activeNameplateCount, getLabelTier: () => activeLabelTier };
}
