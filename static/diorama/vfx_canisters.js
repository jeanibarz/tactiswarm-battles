/**
 * Thrown canister flight physics, utility/smoke-vent/blind-daze/objective/heal
 * VFX planners and canister geometry/material builders.
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  mergePropParts, vfxLatheY, SMOKE_TTL_TICKS, TICKS_PER_SEC, bloodHash01, clamp, hash01, vfxExtrudeXY,
} from './vfx_ballistics.js?v=1';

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


export function buildCanisterGeometry(kind) {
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

export function makeCanisterMaterial(sparkCol, tm) {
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
          '#include <begin_vertex>\nvGlow = glow;\nif (glow > 0.5) {\n  vec3 spC = vec3(0.0, 0.20, 0.0);\n  transformed = spC + (transformed - spC) * (0.65 + 0.40 * max(uSparkPulse, 0.0));\n}'
        );
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uSparkCol;\nuniform float uSparkPulse;\nvarying float vGlow;')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += uSparkCol * vGlow * (vGlow > 0.5 ? max(uSparkPulse, 0.0) : 0.65);')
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

