/**
 * Operators slice of the 2.5D diorama: operator miniatures, procedural animation,
 * corpses (downed pool), ground decals, see-through silhouettes, constant-pixel HUD
 * bars (OVERLAY_LAYER) and team vision cones.
 *
 * Design notes
 * - Each miniature is ONE skinned mesh (pelvis, chest, head, two-segment arms and legs,
 *   feet; 13 rigid bones) plus a weapon mesh, sharing one per-rig MeshStandardMaterial
 *   patched with a team fresnel rim, per-vertex PBR (`pbr` = glow, roughness, metalness)
 *   and a white hit flash. Uniform objects are created up front so updates never recompile.
 * - Bones are not a hierarchy. Every frame the pose is solved in the body frame (below) and
 *   each bone is placed directly: the torso from a few angles, the limbs by two-bone IK
 *   toward foot and hand targets. Feet are planted in world space and only move during a
 *   swing, so they never slide; both hands follow the weapon.
 * - Postures (stand, kneel, crouch-walk, prone, crawl, dive and get-up) are target sets
 *   blended by smoothed weights, so every transition is continuous.
 * - Team read: CT navy-charcoal/azure vs T khaki-olive/crimson uniforms, helmet bands,
 *   and exact PALETTE shoulder IFF flashes; CT round dome vs T crest (grayscale cue),
 *   solid vs dashed ground ring, subtle team rim light.
 * - Motion is derived renderer-side from displayed positions, keyed by agent id, and
 *   reset on any discontinuity (rewind, scrub jump, round start, teleport).
 * - Vision cones never stack: they are max-blended (MaxEquation) over the floor, so
 *   overlapping teammates read as one lit area (no stencil, works without post).
 *
 * Body frame: +X forward (aim), +Y up, +Z right. rotation.y = -aim maps +X to
 * (cos aim, 0, sin aim) in world, matching sim aim. "L" is the -Z side (support hand),
 * "R" the +Z side (trigger hand).
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, HDR, setOverlay } from './common.js?v=25';

const TAU = Math.PI * 2;
const HUD_TOP_PX = 9 + 13 * 0.5; // uOffset.y + uSize.y / 2: top of the bars above the anchor, css px
const BODY_SCALE = 1.1;
const WEAPON_MUZZLE = [0.726, 0.78, 1.17, 0.235, 0.35]; // grip-relative, before weapon scale
const WEAPON_BORE_Y = 0.05; // bore axis above the grip, before weapon scale
const WEAPON_SUPPORT = [0.27, 0.31, 0.38, 0.025, 0.0]; // support-hand position along the barrel, before weapon scale
const WEAPON_SCALE = 1.08;
const RECOIL_AMP = [1.0, 0.42, 0.78, 0.34, 0.0];
const RECOIL_DECAY = [12, 19, 14, 26, 16];
const RECOIL_PITCH = [0.17, 0.11, 0.15, 0.26, 0];
const RECOIL_KICK = [0.095, 0.065, 0.085, 0.055, 0];
const BURST_AMP = [0.12, 0.38, 0.28, 0.22, 0];
const BURST_CLIMB = [0.03, 0.065, 0.055, 0.045, 0];
const BURST_DECAY = [2.8, 4.2, 3.0, 5.5, 4.5];
const BURST_SPAN = [0.0, 0.19, 0.0, 0.32, 0]; // matches sim fire_cd (AR/AK 3t=0.15s auto, Pistol 5t=0.25s rapid; pump SG/DMR recover)
const ARM_IK_MAX = 0.550; // < UARM + FARM (0.560): prevents full-extension arm lock & floating grip
const DRAW_TICKS = [8, 8, 8, 5, 4];
const MELEE_TICKS = 6;
// Tunables that depend on the light rig / post owned by other slices.
const RIM_GAIN = 0.28; // subtle team rim (grazing shoulder/helmet silhouette only, zero neon outline)
const CONE_Y = 0.03;
const CONE_STRENGTH = 0.26; // near-field cone colour (x team colour), max-blended over the floor
const CONE_STRENGTH_XRAY = 0.18;

// Skeleton: bone indices and segment lengths (body units, before BODY_SCALE).
const B_PELVIS = 0;
const B_CHEST = 1;
const B_HEAD = 2;
const B_THIGH_L = 3;
const B_SHIN_L = 4;
const B_FOOT_L = 5;
const B_THIGH_R = 6;
const B_SHIN_R = 7;
const B_FOOT_R = 8;
const B_UARM_L = 9;
const B_FARM_L = 10;
const B_UARM_R = 11;
const B_FARM_R = 12;
const N_BONES = 13;
const THIGH = 0.4;
const SHIN = 0.4;
const ANKLE_H = 0.075; // ankle joint above the sole
const HIP_W = 0.105; // hip joint, half width
const SPINE = 0.19; // hip centre -> chest pivot (waist)
const SHOULDER_Y = 0.29; // chest pivot -> shoulder line
const SHOULDER_W = 0.225;
const NECK_Y = 0.365;
const HEAD_C = 0.15; // neck joint -> head centre
const HEAD_TOP = 0.35; // neck joint -> top of the helmet
const UARM = 0.28;
const FARM = 0.28; // elbow -> palm centre

// Postures (pelvis height above the ground, body units)
const H_STAND = 0.860;
const H_DUCK = 0.6; // crouch-walk
const H_KNEEL = 0.455; // one knee down
const H_PRONE = 0.145;
const PRONE_X = -0.3; // prone pelvis sits this far behind the simulated position (head just ahead of it)
const PRONE_DOWN_S = 0.4; // sim: 8 ticks to drop prone
const PRONE_UP_S = 0.5; // sim: 10 ticks to get back up
const STANCE_REACH = 0.72; // ground distance a planted foot covers under the hip (longer strides fly)
const TOE_PIVOT = 0.15; // ball-of-foot pivot ahead of the ankle on the sole (body units)
const LEG_REACH = (THIGH + SHIN) * 0.95; // target leg length before the pelvis yields
const ROLL_START = 0.16; // trailing distance behind the hip where heel rise begins
const ROLL_SPAN = 0.26; // trailing span over which heel rise reaches full pitch
const ROLL_MAX = 0.78; // max trailing-foot toe-pivot pitch (rad)
const PELVIS_DROP_MAX = 0.10; // max reach-driven pelvis drop (body units)

// Role-differentiated standing ready stances (0 = Breacher, 1 = Smoker, 2 = Scout) & calm idle
const IDLE_IN_TAU = 0.7; // slow calm-idle ease-in time constant (s)
const IDLE_OUT_TAU = 0.035; // fast ease-out time constant (s): <0.05 within ~0.11 s (<0.2 s w/ 20 Hz tick latency)
const ROLE_FOOT_HALF_W = [0.035, 0.0, -0.02]; // standing half-width delta (world units, added to 0.12)
const ROLE_FOOT_STAGGER = [-0.02, 0.0, 0.025]; // standing fore/aft stagger delta (world units)
const ROLE_BLADE_DELTA = [-0.14, 0.0, 0.14]; // standing torso blade angle delta (rad, added to 0.42)
const ROLE_HIP_SHIFT = [0.012, 0.026, 0.016]; // per-id lateral pelvis weight-shift amplitude (body units)
const ROLE_WEAP_X = [-0.012, 0.0, 0.015]; // standing ready weapon fore/aft offset (body units)
const ROLE_WEAP_Y = [-0.008, 0.0, 0.024]; // standing ready weapon vertical offset (body units)
const ROLE_WEAP_PITCH = [-0.045, 0.0, 0.028]; // standing ready weapon pitch offset (rad)
const ROLE_WEAP_ROLL = [0.035, 0.0, -0.025]; // standing ready weapon cant offset (rad)
const IDLE_SWAY_Z = [0.024, 0.032, 0.028]; // calm-idle pelvis lateral sway amplitude (body units)
const IDLE_HEAD_YAW = [0.28, 0.34, 0.4]; // calm-idle head-check yaw amplitude (rad, capped <= 0.45)
const IDLE_WEAP_PITCH_BASE = [-0.068, -0.055, -0.04]; // calm-idle low-ready weapon pitch centre (rad)
const IDLE_HEAD_YAW_CAP = 0.45;
const IDLE_WEAP_YAW_CAP = 0.16;
const IDLE_WEAP_PITCH_MIN = -0.16;
const IDLE_WEAP_PITCH_MAX = 0.06;

// Material ID classes for procedural PBR micro-detail DataTextures (1 fetch per pixel)
const MID_RIPSTOP = 0;   // CT/T combat shirt & trousers ripstop weave + cloth folds
const MID_CORDURA = 1;   // heavy 1000D nylon plate carrier / MOLLE pouches
const MID_KEVLAR = 2;    // matte pebbled ballistic composite helmet shell
const MID_TITANIUM = 3;  // hammered/scuffed Altyn titanium / improvised bolted steel
const MID_SKIN = 4;      // warm human skin with fine pore grain & subtle SSS
const MID_KNIT = 5;      // ribbed knit wool balaclava / watch cap
const MID_SHEMAGH = 6;   // woven diagonal keffiyeh / shemagh scarf
const MID_LEATHER = 7;   // pebbled leather boots & tactical hard-knuckle gloves
const MID_RUBBER = 8;    // vulcanized matte rubber soles / gaskets / pads / grips
const MID_GUNMETAL = 9;  // parkerized directional brushed firearm receiver
const MID_STEEL = 10;    // machined bare steel pivots, bolts, rails, blades
const MID_WOOD = 11;     // oiled walnut shotgun / AK / SVD furniture
const MID_POLYMER = 12;  // matte FDE / polymer stocks, grips, pouches
const MID_OPTIC = 13;    // dark glossy anti-reflective lens / subtle strobe
const MID_CANVAS = 14;   // weathered irregular slub canvas Chicom rig / burlap
const MID_PATCH = 15;    // fuzzy Velcro loop / crisp team IFF armband tape

const COL = {
  // Neutral / legacy-referenced handles
  fatigue: 0x3b4450,
  vest: 0x262b33,
  // CT (Blue / Defend): authentic RAID / GIGN deep navy-charcoal + crisp azure IFF accents
  ctFatigue: 0x344356,
  ctVest: 0x1b2028,
  ctTrousers: 0x2a3545,
  ctHelmet: 0x333e4c,
  ctAzure: 0x2583c4,
  ctAzureDark: 0x185684,
  ctHeadsetOd: 0x5c6348, // olive-drab Peltor ComTac active headset cups
  ctHeadsetPad: 0x1b1e22,
  // T (Red / Attack): gritty insurgent / paramilitary khaki-olive, crimson shemagh & armband
  tFatigue: 0x7c6f55,
  tVest: 0x4b4032,
  tTrousers: 0x625540,
  tAltyn: 0x4b4340,
  tCrimson: 0x7e1924,
  tCrimsonBright: 0x992230,
  tShemagh: 0x6f1a22,
  tShemaghDark: 0x380f14,
  // Shared tactical gear
  pouch: 0x232830,
  tPouch: 0x554938,
  trousers: 0x323b47,
  pad: 0x1d2126,
  boots: 0x1a1d21,
  gloves: 0x1e2227,
  head: 0xbc8c72,
  gun: 0x424a54,
  gunDark: 0x1c2025,
  gunPark: 0x3a424d,
  gunAnod: 0x586270,
  gunPoly: 0x30363f,
  gunRubber: 0x242830,
  wood: 0x6b4323,
  woodDark: 0x472a14,
  bakelite: 0x6e311a,
  fde: 0x827358,
  steel: 0x7f8996,
  shieldSteel: 0x333d49,
  canister: 0x525b66,
  shellRed: 0x8c281c,
  brass: 0x9c7b32,
  chemlight: 0x9c862a,
  carabinerBlue: 0x1f6ea3,
  opticCyan: 0x38bdf8,
  opticTint: 0x162938,
  ifakRed: 0xb82028,
  ifakWhite: 0xdcdcdc,
  tBoot: 0x4a392b,
  tGlove: 0x453729,
  brightSteel: 0xcad3dc,
  scoutDrab: 0x323834,
  tScoutBurlap: 0x5f5542,
  hair: 0x1d1814,
  skinBare: 0xc49173,
  skinShadow: 0x8f614c,
  eyeWhite: 0xd2c9bf,
  eyeDark: 0x1f1916,
  balaclava: 0x181b20,
  linerDark: 0x14171b,
};

// Per-vertex PBR pairs: [roughness, metalness]
const MAT_FATIGUE = [0.84, 0.00];
const MAT_SKIN = [0.62, 0.00];
const MAT_WOOD = [0.56, 0.02];
const MAT_RUBBER = [0.70, 0.02];
const MAT_LEATHER = [0.52, 0.04];
const MAT_FDE = [0.62, 0.04];
const MAT_ARMOR = [0.88, 0.02];
const MAT_ALTYN = [0.44, 0.32];
const MAT_KEVLAR = [0.48, 0.06];
const MAT_GUN = [0.34, 0.78];
const MAT_GUN_PARK = [0.38, 0.38];
const MAT_GUN_ANOD = [0.32, 0.55];
const MAT_GUN_POLY = [0.60, 0.04];
const MAT_STEEL = [0.22, 0.90];
const MAT_OPTIC = [0.10, 0.86];

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function lerp(a, b, t) {
  return a + (b - a) * t;
}
function smooth01(t) {
  t = clamp(t, 0, 1);
  return t * t * (3 - 2 * t);
}
function wrapPi(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}
function approachAngle(cur, target, k) {
  return cur + wrapPi(target - cur) * k;
}

export const FLINCH_NONE = 0;
export const FLINCH_ARMOR_GRAZE = 1;
export const FLINCH_ARMOR_BREAK = 2;
export const FLINCH_FLESH_HEAVY = 3;
export const FLINCH_SHIELD_SHATTER = 4;

// Pure impact classifier (writes into optional `out` scratch object for 0 hot-path allocations).
export function classifyRigImpact(hpDrop, arDrop, curArmor, prevArmor, prevShieldHp, curShieldHp, hitKind, out = null) {
  const hpd = hpDrop > 0 ? hpDrop : 0;
  const ard = arDrop > 0 ? arDrop : 0;
  const cAr = curArmor > 0 ? curArmor : 0;
  const pAr = prevArmor > 0 ? prevArmor : 0;
  const pSh = prevShieldHp > 0 ? prevShieldHp : 0;
  const cSh = curShieldHp > 0 ? curShieldHp : 0;
  const hk = hitKind | 0;
  let kind = FLINCH_NONE;
  let severity = 0;
  if (pSh > 0.5 && cSh <= 0.5) {
    kind = FLINCH_SHIELD_SHATTER;
    severity = 1.0;
  } else if (pAr > 0.5 && cAr <= 0.5 && ard > 0.5) {
    kind = FLINCH_ARMOR_BREAK;
    severity = clamp(0.75 + (hpd + ard) / 80, 0.75, 1.0);
  } else if (hpd >= 18 || hk === 4 || (hpd > 0.5 && cAr <= 0.5)) {
    kind = FLINCH_FLESH_HEAVY;
    severity = clamp(0.55 + hpd / 55, 0.55, 1.0);
  } else if (ard > 0.5 && cAr > 0.5) {
    kind = FLINCH_ARMOR_GRAZE;
    severity = clamp(0.4 + ard / 45, 0.4, 0.85);
  } else if (hpd > 0.5) {
    kind = FLINCH_FLESH_HEAVY;
    severity = clamp(0.45 + hpd / 60, 0.45, 0.85);
  }
  if (out) {
    out.kind = kind;
    out.severity = severity;
    return out;
  }
  return { kind, severity };
}

export const THROW_SMOKE = 0;
export const THROW_FLASH = 1;
export const THROW_HE = 2;
export const THROW_DUR = 0.56;

const BLIND_PH_WRAP = 100 * TAU;

export function classifyThrowKind(flKind) {
  if (flKind === 'he') return THROW_HE;
  if (flKind === 'flash') return THROW_FLASH;
  return THROW_SMOKE;
}

// Pure 4-beat biomechanical throw evaluator over THROW_DUR (writes into optional `out` for 0 hot-path allocations).
export function evalThrowPhase(throwT, throwKind, crouched, out = null) {
  const o = out || {
    u: 0, env: 0, p1: 0, p2: 0, p3: 0, p4: 0,
    pYaw: 0, pRoll: 0, px: 0, py: 0,
    cYaw: 0, cPitch: 0, cRoll: 0,
    underhand: 0, heGain: 1,
  };
  const active = throwT >= 0 && throwT < THROW_DUR;
  const u = active ? clamp(throwT / THROW_DUR, 0, 1) : (throwT >= THROW_DUR ? 1 : 0);
  const env = active ? smooth01(u / 0.12) * (1 - smooth01((u - 0.78) / 0.22)) : 0;
  const isHe = (throwKind | 0) === THROW_HE;
  const isSmoke = (throwKind | 0) === THROW_SMOKE;
  const c = crouched ? 1 : 0;
  const heGain = isHe ? 1.15 : 1.0;
  const underhand = isSmoke ? (c > 0.5 ? 1.0 : 0.45) : 0;

  const p1 = active ? smooth01(u / 0.14) * (1 - smooth01((u - 0.14) / 0.08)) : 0;
  const p2 = active ? smooth01((u - 0.14) / 0.16) * (1 - smooth01((u - 0.36) / 0.10)) : 0;
  const p3 = active ? smooth01((u - 0.36) / 0.14) * (1 - smooth01((u - 0.62) / 0.14)) : 0;
  const p4 = active ? smooth01((u - 0.58) / 0.14) * (1 - smooth01((u - 0.80) / 0.20)) : 0;

  o.u = u;
  o.env = env;
  o.p1 = p1;
  o.p2 = p2;
  o.p3 = p3;
  o.p4 = p4;
  o.underhand = underhand;
  o.heGain = heGain;

  if (env <= 0) {
    o.pYaw = 0; o.pRoll = 0; o.px = 0; o.py = 0;
    o.cYaw = 0; o.cPitch = 0; o.cRoll = 0;
    return o;
  }

  o.pYaw = (-0.05 * p1 + 0.24 * p2 - 0.18 * p3 - 0.10 * p4) * heGain * env;
  o.pRoll = (-0.02 * p1 + (0.08 + 0.04 * underhand) * p2 - 0.08 * p3 - 0.04 * p4) * heGain * env;
  o.px = (-0.015 * p1 - 0.045 * p2 + 0.055 * p3 + 0.030 * p4) * heGain * env;
  o.py = (-0.025 * p1 - (0.038 + 0.025 * underhand) * p2 - 0.048 * p3 - 0.025 * p4) * heGain * env;
  o.cYaw = (-0.10 * p1 + 0.56 * p2 - 0.46 * p3 - 0.24 * p4) * heGain * env;
  o.cPitch = (0.08 * p1 + (-0.14 + 0.18 * underhand) * p2 + 0.22 * p3 + 0.14 * p4) * heGain * env;
  o.cRoll = (-0.04 * p1 + (0.16 + 0.12 * underhand) * p2 - 0.15 * p3 - 0.07 * p4) * heGain * env;
  return o;
}

// Pure flash-blind onset, disorientation & recovery evaluator (writes into optional `out` for 0 hot-path allocations).
export function evalBlindReaction(blindOnsetT, blindRecT, blindK, blindPh, out = null) {
  const o = out || { onset: 0, rec: 0, shake: 0, browWipe: 0, sway: 0, tremor: 0 };
  const onset = (blindOnsetT >= 0 && blindOnsetT < 0.42) ? flEnv(blindOnsetT, 9.5, 0.30, 0.035) : 0;
  const rec = (blindRecT >= 0 && blindRecT < 0.55) ? smooth01(blindRecT / 0.08) * (1 - smooth01((blindRecT - 0.36) / 0.19)) : 0;
  const shake = rec > 0 ? Math.sin(blindRecT * 24.0) * rec : 0;
  const browWipe = (blindRecT >= 0 && blindRecT < 0.28) ? smooth01(blindRecT / 0.06) * (1 - smooth01((blindRecT - 0.12) / 0.16)) : 0;
  const bk = blindK > 0 ? blindK : 0;
  const sway = bk * (Math.sin(blindPh) * 0.72 + Math.sin(blindPh * 2.35) * 0.28);
  const tremor = bk * Math.sin(blindPh * 1.68 + 0.9);
  o.onset = onset;
  o.rec = rec;
  o.shake = shake;
  o.browWipe = browWipe;
  o.sway = sway;
  o.tremor = tremor;
  return o;
}

const _thPhase = {
  u: 0, env: 0, p1: 0, p2: 0, p3: 0, p4: 0,
  pYaw: 0, pRoll: 0, px: 0, py: 0,
  cYaw: 0, cPitch: 0, cRoll: 0,
  underhand: 0, heGain: 1,
};
const _blReact = { onset: 0, rec: 0, shake: 0, browWipe: 0, sway: 0, tremor: 0 };

export const WORK_NONE = 0;
export const WORK_PLANT = 1;
export const WORK_DEFUSE = 2;

// Pure objective work pose evaluator: differentiates planting (keypad + final arming press)
// vs defusing (tight urgent brace + probe-and-tug strokes). Writes into optional `out` (0 allocs).
export function evalObjectiveWorkPose(workKind, workPh, prog, fuseUrg, aid, out = null) {
  const o = out || {
    cPitch: 0, cYaw: 0, cRoll: 0,
    hPitch: 0, hYaw: 0, hRoll: 0,
    lx: 0.26, ly: 0.08, lz: -0.08,
    rx: 0.26, ry: 0.08, rz: 0.08,
    lPoleZ: -0.5, rPoleZ: 0.5, pressK: 0,
  };
  const wk = workKind | 0;
  const ph = Number.isFinite(workPh) ? workPh : 0;
  const a = Number.isFinite(aid) ? (aid | 0) : 0;
  if (wk === WORK_PLANT) {
    const p = Number.isFinite(prog) ? clamp(prog, 0, 1) : 0;
    const pressK = smooth01((p - 0.80) / 0.16);
    const tap = smooth01(Math.sin(ph) * 1.4);
    const g = smooth01((Math.sin(ph * 0.28 + a * 1.7) - 0.72) / 0.22) * (1 - 0.75 * pressK);
    const s = idHash(a, 9) > 0.5 ? 1 : -1;
    o.cPitch = clamp(0.30 + 0.06 * p + 0.06 * pressK, 0, 0.44);
    o.cYaw = -0.04 * Math.sin(ph * 0.5);
    o.cRoll = -0.03;
    o.hPitch = 0.34 - 0.18 * g + 0.05 * pressK;
    o.hYaw = clamp(s * 0.42 * g, -0.48, 0.48);
    o.hRoll = clamp(-s * 0.06 * g, -0.14, 0.14);
    o.lx = 0.25;
    o.ly = 0.075 + 0.010 * Math.sin(ph * 0.5) - 0.010 * pressK;
    o.lz = -0.095;
    o.rx = 0.28 + 0.022 * tap;
    o.ry = 0.095 + 0.032 * tap * (1 - 0.7 * pressK) - 0.025 * pressK;
    o.rz = 0.055 + 0.026 * Math.cos(ph * 0.7) * (1 - 0.6 * pressK);
    o.lPoleZ = -0.50;
    o.rPoleZ = 0.50;
    o.pressK = pressK;
    return o;
  }
  if (wk === WORK_DEFUSE) {
    const u = Number.isFinite(fuseUrg) ? clamp(fuseUrg, 0, 1) : 0;
    const sPh = Math.sin(ph);
    const tug = sPh > 0 ? sPh * sPh * sPh : 0;
    const g = smooth01((Math.sin(ph * 0.45 + a * 2.1) - 0.78) / 0.18) * (0.65 + 0.35 * u);
    o.cPitch = clamp(0.38 + 0.05 * u, 0, 0.44);
    o.cYaw = 0.035 * Math.sin(ph * 0.8);
    o.cRoll = 0.05 * Math.sin(ph * 0.6);
    o.hPitch = 0.40 - 0.26 * g;
    o.hYaw = clamp(0.24 * Math.sin(ph * 0.9) * g, -0.48, 0.48);
    o.hRoll = clamp(0.05 * Math.cos(ph * 0.9) * g, -0.14, 0.14);
    o.lx = 0.28;
    o.ly = 0.068 + 0.006 * Math.sin(ph * 0.9);
    o.lz = -0.075 + 0.008 * Math.sin(ph * 1.1);
    o.rx = 0.26 - 0.035 * tug;
    o.ry = 0.088 + 0.038 * tug + 0.005 * u * Math.sin(ph * 3.1);
    o.rz = 0.075 + 0.024 * Math.sin(ph * 1.5);
    o.lPoleZ = -0.58;
    o.rPoleZ = 0.58;
    o.pressK = 0;
    return o;
  }
  o.cPitch = 0; o.cYaw = 0; o.cRoll = 0;
  o.hPitch = 0; o.hYaw = 0; o.hRoll = 0;
  o.lx = 0.26; o.ly = 0.08; o.lz = -0.08;
  o.rx = 0.26; o.ry = 0.08; o.rz = 0.08;
  o.lPoleZ = -0.5; o.rPoleZ = 0.5; o.pressK = 0;
  return o;
}

// Pure field-medic triage pose evaluator (medic dressing strokes vs wounded patient relief).
// Writes into optional `out` (0 allocs).
export function evalMedicTriagePose(healPh, patientMode, aid, out = null) {
  const o = out || {
    cPitch: 0, cRoll: 0, hPitch: 0, hYaw: 0, hRoll: 0,
    dressX: 0, dressY: 0, dressZ: 0, braceY: 0, reliefK: 0,
  };
  const ph = Number.isFinite(healPh) ? healPh : 0;
  const a = Number.isFinite(aid) ? (aid | 0) : 0;
  if (patientMode) {
    const s06 = Math.sin(ph * 0.6);
    o.reliefK = 0.5 + 0.5 * s06;
    o.cPitch = 0.06 + 0.02 * s06;
    o.cRoll = 0.035 * s06;
    o.hPitch = 0.05 + 0.02 * s06;
    o.hYaw = 0;
    o.hRoll = 0.02 * s06;
    o.dressX = 0;
    o.dressY = 0;
    o.dressZ = 0;
    o.braceY = 0;
    return o;
  }
  const sPh = Math.sin(ph);
  const cPh = Math.cos(ph);
  const cHalf = Math.cos(ph * 0.5);
  o.cPitch = 0.24 + 0.03 * sPh;
  o.cRoll = -0.06 + 0.015 * cHalf;
  o.hPitch = 0.18 + 0.02 * sPh;
  o.hYaw = 0.05 * Math.sin(ph * 0.4 + a);
  o.hRoll = -0.03;
  o.dressX = 0.024 * cPh;
  o.dressY = 0.032 * sPh;
  o.dressZ = 0.018 * cHalf;
  o.braceY = -0.025 * (0.5 + 0.5 * sPh);
  o.reliefK = 0;
  return o;
}

const _workPose = {
  cPitch: 0, cYaw: 0, cRoll: 0,
  hPitch: 0, hYaw: 0, hRoll: 0,
  lx: 0.26, ly: 0.08, lz: -0.08,
  rx: 0.26, ry: 0.08, rz: 0.08,
  lPoleZ: -0.5, rPoleZ: 0.5, pressK: 0,
};
const _medicPose = {
  cPitch: 0, cRoll: 0, hPitch: 0, hYaw: 0, hRoll: 0,
  dressX: 0, dressY: 0, dressZ: 0, braceY: 0, reliefK: 0,
};
const _healerByPatient = new Int8Array(32).fill(-1);

function flEnv(t, decay, fadeStart, attack = 0.04) {
  return smooth01(t / attack) * Math.exp(-decay * Math.max(0, t - attack)) * (1 - smooth01((t - fadeStart) / 0.12));
}
// Pure deterministic integer hash -> [0, 1) for per-agent stance and calm-idle variation.
function idHash(aid, salt) {
  let h = (Math.imul((aid | 0) + 1, 0x9e3779b1) ^ Math.imul((salt | 0) + 1, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
// Pre-allocated scratch for calm-idle evaluation (pure function of nowSec, aid, role; zero per-frame allocs).
// Layout: [0] pz, [1] py, [2] pYaw, [3] pRoll, [4] cYaw, [5] cRoll,
//         [6] hYaw, [7] hPitch, [8] hRoll, [9] wYaw, [10] wPitch, [11] wRoll, [12] gy, [13] gz.
const _idle = new Float64Array(14);
function evalCalmIdle(tNow, aid, role, out) {
  const r = clamp(role | 0, 0, 2);
  // 1. Slow asymmetric weight shift (period 5.5..9.0 s)
  const swayT = 5.5 + idHash(aid, 10) * 3.5;
  const swayPh = idHash(aid, 11) * TAU;
  const swSign = idHash(aid, 12) < 0.5 ? -1 : 1;
  const swA = (TAU / swayT) * tNow + swayPh;
  const sw = (Math.sin(swA) + 0.28 * Math.sin(2 * swA + 0.7 * swSign)) / 1.28;

  // 2. Desynchronised head checks (period 4.0..7.0 s, smooth glance left/right, |yaw| <= 0.45 rad)
  const headT = 4.0 + idHash(aid, 20) * 3.0;
  const headPh = idHash(aid, 21) * TAU;
  const headModPh = idHash(aid, 22) * TAU;
  const headScale = 0.88 + 0.12 * idHash(aid, 23);
  const hA = (TAU / headT) * tNow + headPh;
  const hSin = Math.sin(hA);
  const hShape = hSin * (0.45 + 0.55 * Math.abs(hSin));
  const hMod = 0.82 + 0.18 * Math.sin(hA * 0.5 + headModPh);
  const hYaw = clamp(hShape * hMod * IDLE_HEAD_YAW[r] * headScale, -IDLE_HEAD_YAW_CAP, IDLE_HEAD_YAW_CAP);
  const hPitch = 0.025 * Math.abs(hShape) - 0.012 * Math.sin(swA * 0.7);
  const hRoll = hYaw * 0.18;

  // 3. Weapon low-ready drift (hard-capped: |yaw| <= 0.16 rad, pitch in [-0.16, +0.06] rad)
  const weapT = 4.8 + idHash(aid, 30) * 3.2;
  const weapPh = idHash(aid, 31) * TAU;
  const wA = (TAU / weapT) * tNow + weapPh;
  const wYaw = clamp(hYaw * 0.22 + 0.035 * Math.sin(wA * 0.85 + 1.1), -IDLE_WEAP_YAW_CAP, IDLE_WEAP_YAW_CAP);
  const wPitch = clamp(
    IDLE_WEAP_PITCH_BASE[r] + 0.02 * Math.sin(wA) + 0.008 * Math.cos(swA),
    IDLE_WEAP_PITCH_MIN,
    IDLE_WEAP_PITCH_MAX,
  );
  const wRoll = 0.045 * Math.sin(wA + 0.5) - 0.03 * sw;
  const gy = -0.016 * (0.55 + 0.45 * Math.sin(wA));
  const gz = 0.012 * sw;

  out[0] = sw * IDLE_SWAY_Z[r];
  out[1] = -0.006 * sw * sw;
  out[2] = sw * 0.035;
  out[3] = sw * 0.042;
  out[4] = -sw * 0.022;
  out[5] = -sw * 0.026;
  out[6] = hYaw;
  out[7] = hPitch;
  out[8] = hRoll;
  out[9] = wYaw;
  out[10] = wPitch;
  out[11] = wRoll;
  out[12] = gy;
  out[13] = gz;
}

// ---------------- Geometry baking (merged, vertex coloured, skinned, `pbr` attribute) ----------------
const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _yAxis = new THREE.Vector3(0, 1, 0);
// RFC #188 context-evade maneuvers (frame evade_kind): duration in sim ticks, used to read the phase off evade_ticks
const EV_RUSH = 1, EV_VAULT = 2, EV_PRONE_ROLL = 3, EV_SLIDE = 4, EV_CROUCH_ROLL = 5, EV_DIVE = 6;
const EV_DUR = [0, 11, 6, 6, 8, 7, 7];
const _qEv = new THREE.Quaternion();
const _qYaw = new THREE.Quaternion();
const _evAxis = new THREE.Vector3();
const _evAnchor = new Float64Array(3);
function bodyToWorld(rig, bx, by, bz, ax, az, out) {
  _p.set(bx * BODY_SCALE, by * BODY_SCALE, bz * BODY_SCALE).applyQuaternion(rig.body.quaternion);
  out[0] = ax + rig.body.position.x + _p.x;
  out[1] = rig.body.position.y + _p.y;
  out[2] = az + rig.body.position.z + _p.z;
}
const _evPiv = new THREE.Vector3();
const _tmpCol = new THREE.Color();
// Pivot-about-handle shield IK constants & scratch (zero per-frame allocations)
const SH_SCALE = 0.9;
const SH_HX = 0.50;
const SH_HY = 0.05;
const SH_HZ = -0.07; // left side of rear handle bar z in [-0.13, +0.13] for natural elbow flexion
const _shEul = new THREE.Euler(0, 0, 0, 'XYZ');
const _shOff = new THREE.Vector3();
const _vMag = new THREE.Vector3();
const _qMagInv = new THREE.Quaternion();

// Infers a sensible default material-ID class from a part's [roughness, metalness] when omitted
function inferMatId(rough, metal) {
  if (metal >= 0.85) return rough <= 0.15 ? MID_OPTIC : MID_STEEL;
  if (metal >= 0.55) return MID_GUNMETAL;
  if (metal >= 0.25) return MID_TITANIUM;
  if (rough >= 0.86) return MID_CORDURA;
  if (rough >= 0.80) return MID_RIPSTOP;
  if (rough >= 0.68) return MID_RUBBER;
  if (rough >= 0.60) return MID_SKIN;
  if (rough >= 0.54) return MID_LEATHER;
  return MID_KEVLAR;
}

// Adds `geom` to `list`, rigidly bound to `bone` (the part is authored in that bone's frame).
function part(list, bone, geom, hex, glow, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, rough = 0.68, metal = 0.04, matId = -1, ao = 1.0) {
  const g = geom; // temporary geometry baked and disposed inside bake()
  _e.set(rx, ry, rz);
  _q.setFromEuler(_e);
  _p.set(px, py, pz);
  _s.set(sx, sy, sz);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  const mid = matId >= 0 ? matId : inferMatId(rough, metal);
  list.push({ g, hex, glow, rough, metal, bone, matId: mid, ao });
}

// Tapered cylinder between two points (a -> b), radius ra at a and rb at b.
function limb(list, bone, ax, ay, az, bx, by, bz, ra, rb, hex, seg = 12, rough = 0.84, metal = 0.0, openEnded = true, matId = -1, ao = 1.0) {
  _a.set(ax, ay, az);
  _b.set(bx, by, bz);
  const len = _a.distanceTo(_b);
  const g = new THREE.CylinderGeometry(rb, ra, len, seg, 1, openEnded);
  _b.sub(_a).normalize();
  _q.setFromUnitVectors(_yAxis, _b);
  _p.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  _s.set(1, 1, 1);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  const mid = matId >= 0 ? matId : inferMatId(rough, metal);
  list.push({ g, hex, glow: 0, rough, metal, bone, matId: mid, ao });
}

// Anatomically sculpted lathe limb aligned from a -> b using [[t (0..1), rx, rz?], ...] profile
function limbLathe(list, bone, ax, ay, az, bx, by, bz, profile, segs, hex, mat, matId, ao = 1.0) {
  _a.set(ax, ay, az);
  _b.set(bx, by, bz);
  const len = _a.distanceTo(_b);
  // Build radial rings directly with smooth welded normals & elliptical cross-section (muscular tone!)
  const rings = profile.length;
  const cols = segs + 1;
  const pos = new Float32Array(rings * cols * 3);
  const idx = [];
  for (let r = 0; r < rings; r++) {
    const pt = profile[r];
    const y = (pt[0] - 0.5) * len;
    const rx = pt[1];
    const rz = pt.length > 2 ? pt[2] : rx;
    for (let c = 0; c <= segs; c++) {
      const th = (c / segs) * TAU;
      const k = (r * cols + c) * 3;
      pos[k] = Math.cos(th) * rx;
      pos[k + 1] = y;
      pos[k + 2] = Math.sin(th) * rz;
    }
  }
  for (let r = 0; r < rings - 1; r++) {
    for (let c = 0; c < segs; c++) {
      const a0 = r * cols + c;
      const b0 = a0 + 1;
      const a1 = a0 + cols;
      const b1 = a1 + 1;
      // Outward CCW winding around +Y (cos(th), sin(th) as y increases)
      idx.push(a0, a1, b0, b0, a1, b1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  _b.sub(_a).normalize();
  _q.setFromUnitVectors(_yAxis, _b);
  _p.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  _s.set(1, 1, 1);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  list.push({ g, hex, glow: 0, rough: mat[0], metal: mat[1], bone, matId, ao });
}

// Minimal 24-vertex, 44-triangle indexed chamfered box (welded outward normals, ~6.8x fewer tris than ExtrudeGeometry!)
function chamferBox(w, h, d, bevel = 0.008, _bevelSegs = 1) {
  const b = Math.min(bevel, w * 0.36, h * 0.36, d * 0.36);
  const ix = Math.max(0.0004, w * 0.5 - b);
  const iy = Math.max(0.0004, h * 0.5 - b);
  const iz = Math.max(0.0004, d * 0.5 - b);
  const pos = [];
  const idx = [];
  const vid = (sx, sy, sz, ax) => ((sx > 0 ? 4 : 0) + (sy > 0 ? 2 : 0) + (sz > 0 ? 1 : 0)) * 3 + ax;
  for (let c = 0; c < 8; c++) {
    const sx = (c & 4) ? 1 : -1;
    const sy = (c & 2) ? 1 : -1;
    const sz = (c & 1) ? 1 : -1;
    pos.push(sx * (ix + b), sy * iy, sz * iz);
    pos.push(sx * ix, sy * (iy + b), sz * iz);
    pos.push(sx * ix, sy * iy, sz * (iz + b));
  }
  const pushTri = (a, b1, c1, nx, ny, nz) => {
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const ux = pos[b1 * 3] - ax, uy = pos[b1 * 3 + 1] - ay, uz = pos[b1 * 3 + 2] - az;
    const vx = pos[c1 * 3] - ax, vy = pos[c1 * 3 + 1] - ay, vz = pos[c1 * 3 + 2] - az;
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (cx * nx + cy * ny + cz * nz >= 0) idx.push(a, b1, c1);
    else idx.push(a, c1, b1);
  };
  const quad = (a, b1, c1, d1, nx, ny, nz) => {
    pushTri(a, b1, c1, nx, ny, nz);
    pushTri(a, c1, d1, nx, ny, nz);
  };
  for (const s of [-1, 1]) {
    quad(vid(s, -1, -1, 0), vid(s, 1, -1, 0), vid(s, 1, 1, 0), vid(s, -1, 1, 0), s, 0, 0);
    quad(vid(-1, s, -1, 1), vid(1, s, -1, 1), vid(1, s, 1, 1), vid(-1, s, 1, 1), 0, s, 0);
    quad(vid(-1, -1, s, 2), vid(1, -1, s, 2), vid(1, 1, s, 2), vid(-1, 1, s, 2), 0, 0, s);
  }
  for (const s1 of [-1, 1]) {
    for (const s2 of [-1, 1]) {
      quad(vid(-1, s1, s2, 1), vid(1, s1, s2, 1), vid(1, s1, s2, 2), vid(-1, s1, s2, 2), 0, s1, s2);
      quad(vid(s1, -1, s2, 0), vid(s1, 1, s2, 0), vid(s1, 1, s2, 2), vid(s1, -1, s2, 2), s1, 0, s2);
      quad(vid(s1, s2, -1, 0), vid(s1, s2, 1, 0), vid(s1, s2, 1, 1), vid(s1, s2, -1, 1), s1, s2, 0);
    }
  }
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        pushTri(vid(sx, sy, sz, 0), vid(sx, sy, sz, 1), vid(sx, sy, sz, 2), sx, sy, sz);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Builds a smooth sculpted anatomical human head (brow ridge, deep orbital sockets, continuous nasal bridge & tip, cheekbones, jaw taper)
// Welds iu=0 and iu=segU so the center-front nose/forehead normal seam disappears completely.
function evalHeadEllipsoid(phi, th, ryScale, radOffset = 0) {
  const sp = Math.sin(phi);
  const cp = Math.cos(phi);
  const ct = Math.cos(th);
  const st = Math.sin(th);
  let rx = 0.146;
  let rz = 0.136;
  if (cp < 0) {
    const jawT = clamp(-cp, 0, 1);
    rz *= 1.0 - 0.18 * jawT * jawT;
    if (ct > 0) rx *= 1.0 + 0.05 * (1 - jawT) - 0.08 * jawT * jawT;
  }
  let bump = 0;
  if (ct > 0.2) {
    const faceMask = smooth01((ct - 0.2) / 0.55);
    const brow = Math.exp(-Math.pow((phi - 1.32) / 0.11, 2)) * Math.exp(-Math.pow(st / 0.56, 2));
    const eyeL = Math.exp(-Math.pow((phi - 1.50) / 0.11, 2) - Math.pow((st - 0.32) / 0.15, 2));
    const eyeR = Math.exp(-Math.pow((phi - 1.50) / 0.11, 2) - Math.pow((st + 0.32) / 0.15, 2));
    const noseLen = smooth01((phi - 1.34) / 0.18) * (1.0 - smooth01((phi - 1.72) / 0.14));
    const noseProfile = noseLen * (0.45 + 0.72 * Math.exp(-Math.pow((phi - 1.66) / 0.12, 2)));
    const nose = noseProfile * Math.exp(-Math.pow(st / 0.145, 2));
    const cheek = Math.exp(-Math.pow((phi - 1.72) / 0.16, 2)) * Math.exp(-Math.pow((Math.abs(st) - 0.44) / 0.20, 2));
    const chin = Math.exp(-Math.pow((phi - 2.18) / 0.22, 2)) * Math.exp(-Math.pow(st / 0.36, 2));
    bump = faceMask * (0.014 * brow - 0.016 * (eyeL + eyeR) + 0.019 * nose + 0.008 * cheek + 0.010 * chin);
  }
  return [
    (rx + bump + radOffset) * sp * ct,
    (0.146 * ryScale + radOffset) * cp,
    (rz + bump * 0.25 + radOffset) * sp * st,
  ];
}

function buildAnatomicalHeadGeometry(ryScale = 1.11) {
  const segU = 28;
  const segV = 20;
  const pos = new Float32Array((segV + 1) * segU * 3);
  const vcol = new Float32Array((segV + 1) * segU * 3);
  const idx = [];
  for (let iv = 0; iv <= segV; iv++) {
    const phi = (iv / segV) * Math.PI;
    for (let iu = 0; iu < segU; iu++) {
      const th = (iu / segU) * TAU;
      const ct = Math.cos(th);
      const st = Math.sin(th);
      const p = evalHeadEllipsoid(phi, th, ryScale, 0);
      const k = (iv * segU + iu) * 3;
      pos[k] = p[0]; pos[k + 1] = p[1]; pos[k + 2] = p[2];
      // Subtle linear facial AO/tone shading (orbital sockets, lid crease, brow shadow, nose bridge highlight, warm cheeks, jaw shadow)
      let mr = 1.0; let mg = 1.0; let mb = 1.0;
      if (ct > 0.15) {
        const faceMask = smooth01((ct - 0.15) / 0.55);
        const eyeL = Math.exp(-Math.pow((phi - 1.50) / 0.11, 2) - Math.pow((st - 0.32) / 0.155, 2));
        const eyeR = Math.exp(-Math.pow((phi - 1.50) / 0.11, 2) - Math.pow((st + 0.32) / 0.155, 2));
        const socket = Math.min(1, eyeL + eyeR);
        const lidL = Math.exp(-Math.pow((phi - 1.43) / 0.055, 2) - Math.pow((st - 0.32) / 0.16, 2));
        const lidR = Math.exp(-Math.pow((phi - 1.43) / 0.055, 2) - Math.pow((st + 0.32) / 0.16, 2));
        const lid = Math.min(1, lidL + lidR);
        const browL = Math.exp(-Math.pow((phi - 1.335) / 0.055, 2) - Math.pow((st - 0.31) / 0.18, 2));
        const browR = Math.exp(-Math.pow((phi - 1.335) / 0.055, 2) - Math.pow((st + 0.31) / 0.18, 2));
        const browSh = Math.min(1, browL + browR);
        const glabella = Math.exp(-Math.pow((phi - 1.42) / 0.10, 2) - Math.pow(st / 0.12, 2));
        const noseHi = Math.exp(-Math.pow((phi - 1.56) / 0.16, 2) - Math.pow(st / 0.085, 2));
        const noseSide = Math.exp(-Math.pow((phi - 1.55) / 0.15, 2)) * Math.exp(-Math.pow((Math.abs(st) - 0.155) / 0.065, 2));
        const cheek = Math.exp(-Math.pow((phi - 1.66) / 0.14, 2)) * Math.exp(-Math.pow((Math.abs(st) - 0.40) / 0.22, 2));
        const shade = 1.0 - faceMask * (0.62 * socket + 0.24 * lid + 0.44 * browSh + 0.30 * glabella + 0.14 * noseSide) + faceMask * 0.08 * noseHi;
        const warmth = faceMask * cheek;
        const jawSh = clamp((-Math.cos(phi) - 0.35) / 0.65, 0, 1) * 0.18;
        mr = clamp(shade * (1.0 + 0.06 * warmth) - jawSh, 0.28, 1.08);
        mg = clamp(shade * (1.0 - 0.05 * socket - 0.02 * warmth) - jawSh * 1.05, 0.24, 1.04);
        mb = clamp(shade * (1.0 - 0.07 * socket - 0.06 * warmth) - jawSh * 1.08, 0.22, 1.02);
      }
      vcol[k] = mr; vcol[k + 1] = mg; vcol[k + 2] = mb;
    }
  }
  for (let iv = 0; iv < segV; iv++) {
    for (let iu = 0; iu < segU; iu++) {
      const iu1 = (iu + 1) % segU;
      const a0 = iv * segU + iu;
      const b0 = iv * segU + iu1;
      const a1 = (iv + 1) * segU + iu;
      const b1 = (iv + 1) * segU + iu1;
      // Outward CCW winding around +Y with th=0 at +X, phi=0 at +Y
      idx.push(a0, b0, a1, b0, b1, a1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(vcol, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Single conformal welded shell matching evalHeadEllipsoid (+0.0045 radial offset).
// mode: 'balaclava' (superellipse eye slit), 'balaclava_lower' (unhelmeted lower/sides behind hair), 'hair' (crown + tapered sideburns + full occiput).
function buildBalaclavaShellGeometry(ryScale = 1.10, mode = 'balaclava') {
  const segU = 24;
  const segV = 14;
  const radOff = mode === 'hair' ? 0.0065 : 0.0072;
  const nVerts = (segV + 1) * segU;
  const pos = new Float32Array(nVerts * 3);
  const vPhi = new Float32Array(nVerts);
  const vTh = new Float32Array(nVerts);
  const vInKept = new Uint8Array(nVerts);
  const vInEye = new Uint8Array(nVerts);
  const idx = [];
  const eyeCy = 0.014;
  const eyeRx = 0.54;
  const eyeRy = 0.028;
  const evalEyeDist = (thW, yOff) => (
    Math.abs(thW) < Math.PI * 0.5
      ? Math.pow(Math.abs(thW) / eyeRx, 3.0) + Math.pow(Math.abs(yOff - eyeCy) / eyeRy, 3.0)
      : 99.0
  );
  for (let iv = 0; iv <= segV; iv++) {
    const phi = (iv / segV) * Math.PI;
    for (let iu = 0; iu < segU; iu++) {
      const th = (iu / segU) * TAU;
      const vi = iv * segU + iu;
      vPhi[vi] = phi;
      vTh[vi] = th;
    }
  }
  const isHairQuad = (thW, yOff) => {
    const ath = Math.abs(thW);
    if (ath >= 1.40) return yOff >= -0.060;
    if (ath >= 1.02) {
      const sbT = (ath - 1.02) / 0.38;
      return yOff >= lerp(0.050, -0.058, smooth01(sbT));
    }
    const frontT = ath / 1.02;
    return yOff >= 0.056 - 0.012 * frontT * frontT;
  };
  for (let iv = 0; iv < segV; iv++) {
    const phiMid = ((iv + 0.5) / segV) * Math.PI;
    const yOff = 0.146 * ryScale * Math.cos(phiMid);
    for (let iu = 0; iu < segU; iu++) {
      let thMid = ((iu + 0.5) / segU) * TAU;
      if (thMid > Math.PI) thMid -= TAU;
      const inEyeSlit = evalEyeDist(thMid, yOff) < 1.0;
      const iu1 = (iu + 1) % segU;
      const a0 = iv * segU + iu;
      const b0 = iv * segU + iu1;
      const a1 = (iv + 1) * segU + iu;
      const b1 = (iv + 1) * segU + iu1;
      let keep = true;
      if (mode === 'balaclava') {
        keep = !inEyeSlit;
      } else if (mode === 'hair') {
        keep = isHairQuad(thMid, yOff);
      } else if (mode === 'balaclava_lower') {
        keep = !inEyeSlit && !isHairQuad(thMid, yOff);
      }
      if (!keep) {
        if (inEyeSlit) {
          vInEye[a0] = 1; vInEye[b0] = 1; vInEye[a1] = 1; vInEye[b1] = 1;
        }
        continue;
      }
      vInKept[a0] = 1; vInKept[b0] = 1; vInKept[a1] = 1; vInKept[b1] = 1;
      idx.push(a0, b0, a1, b0, b1, a1);
    }
  }
  // Snap balaclava eye-slit boundary vertices onto the exact smooth almond contour (zero sawtooth!)
  const maxRy = 0.146 * ryScale;
  const vcol = mode !== 'hair' ? new Float32Array(nVerts * 3) : null;
  for (let vi = 0; vi < nVerts; vi++) {
    let phi = vPhi[vi];
    let th = vTh[vi];
    let hemSh = 1.0;
    if (mode !== 'hair' && vInKept[vi] && vInEye[vi]) {
      hemSh = 0.58;
      let thW = th > Math.PI ? th - TAU : th;
      const yOff = maxRy * Math.cos(phi);
      const q = evalEyeDist(thW, yOff);
      if (q > 1e-4 && q < 4.0) {
        const s = Math.pow(q, -1.0 / 3.0);
        thW = clamp(thW * s, -Math.PI * 0.45, Math.PI * 0.45);
        const yNew = clamp(eyeCy + (yOff - eyeCy) * s, -maxRy * 0.95, maxRy * 0.95);
        phi = Math.acos(clamp(yNew / maxRy, -1, 1));
        th = thW < 0 ? thW + TAU : thW;
      }
    }
    const p = evalHeadEllipsoid(phi, th, ryScale, radOff);
    const k = vi * 3;
    pos[k] = p[0]; pos[k + 1] = p[1]; pos[k + 2] = p[2];
    if (vcol) {
      vcol[k] = hemSh; vcol[k + 1] = hemSh; vcol[k + 2] = hemSh;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (vcol) g.setAttribute('color', new THREE.BufferAttribute(vcol, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Curved offset helmet shell band built from exact dome radial profile (zero z-fighting!)
function domeBand(profile, yLo, yHi, radOffset, phiStart, phiLen, segs = 24) {
  const sampleR = (y) => {
    for (let i = 0; i < profile.length - 1; i++) {
      const [r0, y0] = profile[i];
      const [r1, y1] = profile[i + 1];
      if (y >= y0 && y <= y1) {
        const t = (y - y0) / Math.max(1e-5, y1 - y0);
        return lerp(r0, r1, t);
      }
    }
    return profile[0][0];
  };
  const yMid = (yLo + yHi) * 0.5;
  return latheY([
    [sampleR(yLo) + radOffset, yLo],
    [sampleR(yMid) + radOffset, yMid],
    [sampleR(yHi) + radOffset, yHi],
  ], segs, phiStart, phiLen);
}

// Extruded 2D polygon in XY centered in Z, with clean edge bevels (for ergonomic stocks, blades, crests).
function extrudeXY(pts, depth, bevel = 0.005, bevelSegs = 1) {
  const sh = new THREE.Shape();
  sh.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) sh.lineTo(pts[i][0], pts[i][1]);
  sh.closePath();
  const b = Math.min(bevel, depth * 0.35);
  const id = Math.max(0.001, depth - b * 2);
  const g = new THREE.ExtrudeGeometry(sh, {
    depth: id,
    bevelEnabled: b > 0,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: bevelSegs,
    curveSegments: 2,
  });
  g.translate(0, 0, -id * 0.5);
  return g;
}

function extrudeXYHole(pts, holePts, depth, bevel = 0.005, bevelSegs = 1) {
  const sh = new THREE.Shape();
  sh.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) sh.lineTo(pts[i][0], pts[i][1]);
  sh.closePath();
  const hole = new THREE.Path();
  hole.moveTo(holePts[0][0], holePts[0][1]);
  for (let i = 1; i < holePts.length; i++) hole.lineTo(holePts[i][0], holePts[i][1]);
  hole.closePath();
  sh.holes.push(hole);
  const b = Math.min(bevel, depth * 0.35);
  const id = Math.max(0.001, depth - b * 2);
  const g = new THREE.ExtrudeGeometry(sh, {
    depth: id,
    bevelEnabled: b > 0,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: bevelSegs,
    curveSegments: 2,
  });
  g.translate(0, 0, -id * 0.5);
  return g;
}

// Smooth curved tube along 3D control points (hoses, slings, cables, arched straps).
function tubeArc(pts, r, tubSegs = 10, radSegs = 7, closed = false) {
  const vecs = pts.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
  const curve = new THREE.CatmullRomCurve3(vecs, closed);
  return new THREE.TubeGeometry(curve, tubSegs, r, radSegs, closed);
}

// Lathe profile around +Y axis from [[r, y], ...] points.
function latheY(profile, segs = 16, phiStart = 0, phiLength = TAU) {
  const vecs = profile.map((p) => new THREE.Vector2(Math.max(0, p[0]), p[1]));
  return new THREE.LatheGeometry(vecs, segs, phiStart, phiLength);
}

function uvScaleForMat(matId) {
  switch (matId) {
    case MID_RIPSTOP: return 2.4;
    case MID_CORDURA: return 5.2;
    case MID_KEVLAR: return 5.0;
    case MID_TITANIUM: return 3.8;
    case MID_SKIN: return 5.5;
    case MID_KNIT: return 5.4;
    case MID_SHEMAGH: return 5.0;
    case MID_LEATHER: return 4.8;
    case MID_RUBBER: return 5.5;
    case MID_GUNMETAL: return 3.4;
    case MID_STEEL: return 3.6;
    case MID_WOOD: return 3.2;
    case MID_POLYMER: return 5.2;
    case MID_CANVAS: return 4.8;
    case MID_PATCH: return 5.2;
    default: return 4.5;
  }
}

function bake(list, skinned) {
  let n = 0;
  let ni = 0;
  for (let i = 0; i < list.length; i++) {
    n += list[i].g.attributes.position.count;
    ni += list[i].g.index ? list[i].g.index.count : list[i].g.attributes.position.count;
  }
  const index = n > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  let io = 0;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const pbr = new Float32Array(n * 3);
  const texUv = new Float32Array(n * 2);
  const tan = new Float32Array(n * 3);
  const matIdAttr = new Float32Array(n);
  const skinIndex = skinned ? new Uint16Array(n * 4) : null;
  const skinWeight = skinned ? new Float32Array(n * 4) : null;
  let o = 0;
  for (let i = 0; i < list.length; i++) {
    const { g, hex, glow: gl, rough, metal, bone, matId = 0, ao = 1.0 } = list[i];
    const pa = g.attributes.position;
    const na = g.attributes.normal;
    const vca = g.attributes.color;
    const uvScale = uvScaleForMat(matId);
    _tmpCol.setHex(hex); // sRGB hex -> linear working space
    const aoLin = clamp(ao, 0.35, 1.0);
    const cr = _tmpCol.r * aoLin;
    const cg = _tmpCol.g * aoLin;
    const cb = _tmpCol.b * aoLin;
    for (let v = 0; v < pa.count; v++) {
      const px = pa.getX(v);
      const py = pa.getY(v);
      const pz = pa.getZ(v);
      const nx = na.getX(v);
      const ny = na.getY(v);
      const nz = na.getZ(v);
      const v3 = (o + v) * 3;
      const v2 = (o + v) * 2;
      pos[v3] = px; pos[v3 + 1] = py; pos[v3 + 2] = pz;
      nor[v3] = nx; nor[v3 + 1] = ny; nor[v3 + 2] = nz;
      if (vca) {
        col[v3] = cr * vca.getX(v); col[v3 + 1] = cg * vca.getY(v); col[v3 + 2] = cb * vca.getZ(v);
      } else {
        col[v3] = cr; col[v3 + 1] = cg; col[v3 + 2] = cb;
      }
      pbr[v3] = gl; pbr[v3 + 1] = rough; pbr[v3 + 2] = metal;
      // Box-projected bone-local UV & orthogonal tangent (zero dFdx, zero swimming!)
      const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
      let u, tv, tx, ty, tz;
      if (ay >= ax && ay >= az) {
        u = px * uvScale; tv = pz * uvScale;
        tx = 1; ty = 0; tz = 0;
      } else if (ax >= az) {
        u = pz * uvScale; tv = py * uvScale;
        tx = 0; ty = 0; tz = 1;
      } else {
        u = px * uvScale; tv = py * uvScale;
        tx = 1; ty = 0; tz = 0;
      }
      // Gram-Schmidt orthogonalize tangent to vertex normal
      const ndt = nx * tx + ny * ty + nz * tz;
      tx -= nx * ndt; ty -= ny * ndt; tz -= nz * ndt;
      const tl = Math.hypot(tx, ty, tz) || 1;
      texUv[v2] = u; texUv[v2 + 1] = tv;
      tan[v3] = tx / tl; tan[v3 + 1] = ty / tl; tan[v3 + 2] = tz / tl;
      matIdAttr[o + v] = matId;
      if (skinned) {
        skinIndex[(o + v) * 4] = bone;
        skinWeight[(o + v) * 4] = 1;
      }
    }
    const ia = g.index;
    const nIdx = ia ? ia.count : pa.count;
    for (let k = 0; k < nIdx; k++) index[io + k] = o + (ia ? ia.getX(k) : k);
    io += nIdx;
    o += pa.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('pbr', new THREE.BufferAttribute(pbr, 3));
  out.setAttribute('aTexUv', new THREE.BufferAttribute(texUv, 2));
  out.setAttribute('aTan', new THREE.BufferAttribute(tan, 3));
  out.setAttribute('aMatId', new THREE.BufferAttribute(matIdAttr, 1));
  if (skinned) {
    out.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4));
    out.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));
  }
  out.computeBoundingSphere();
  return out;
}

// Whole body, every part authored in the frame of the bone that carries it (joint at the
// origin, limbs hanging along -Y). team 0/1, role 0 Breacher / 1 Smoker / 2 Scout.
function buildBodyGeometry(team, role, helmet, backShield) {
  const L = [];
  // team 1 = Blue (Counter-Terrorist / Defend), team 0 = Red (Terrorist / Attack)
  const isBlue = team === 1;
  const teamHex = isBlue ? PALETTE.teamBlue : PALETTE.teamRed;
  const teamEdge = isBlue ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge;
  const teamDeep = isBlue ? PALETTE.teamBlueDeep : PALETTE.teamRedDeep;
  const colFatigue = isBlue ? COL.ctFatigue : COL.tFatigue;
  const colVest = isBlue ? COL.ctVest : COL.tVest;
  const colTrousers = isBlue ? COL.ctTrousers : COL.tTrousers;
  const colBoot = isBlue ? COL.boots : COL.tBoot;
  const colGlove = isBlue ? COL.gloves : COL.tGlove;
  const heavy = role === 0;
  const slim = role === 2;
  const bulk = heavy ? 1.09 : slim ? 0.94 : 1.0;
  const mp = (bone, geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, matId = -1, ao = 1) =>
    part(L, bone, geom, hex, glow, px, py, pz, rx, ry, rz, sx, sy, sz, mat[0], mat[1], matId, ao);

  // ---- pelvis (origin = hip centre) — natural athletic hips, trouser seat, belt, holster, dump pouch & IFAK
  const colPouch = isBlue ? COL.pouch : COL.tPouch;
  const colRig = isBlue ? COL.ctVest : COL.tVest;
  const rigMid = isBlue ? MID_CORDURA : MID_CANVAS;
  const teamAccent = isBlue ? COL.ctAzure : COL.tCrimsonBright;
  const teamAccentDeep = isBlue ? COL.ctAzureDark : COL.tCrimson;
  // Full athletic Crye G3 / Gorka hip & trouser seat volume (smooth transition into thighs)
  mp(B_PELVIS, latheY([
    [0.148, -0.084], [0.162, -0.036], [0.164, 0.034], [0.152, 0.105], [0.142, 0.175], [0.134, 0.228],
  ], 18), colTrousers, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 0.88, 1, 1.24 * bulk, MID_RIPSTOP, 0.88);
  // Gusseted combat trouser crotch bridging upper thighs cleanly (saves 124 tris vs sphere)
  mp(B_PELVIS, chamferBox(0.178, 0.128, 0.280 * bulk, 0.032, 1), colTrousers, 0, MAT_FATIGUE, 0, -0.024, 0, 0, 0, 0, 1, 1, 1, MID_RIPSTOP, 0.82);
  // Tactical belt (black rig belt for CT, worn leather/web belt for T)
  mp(B_PELVIS, latheY([
    [0.149, 0.046], [0.163, 0.060], [0.163, 0.108], [0.149, 0.122],
  ], 20), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0, 0, 0, 0, 0, 0, 0.90, 1, 1.26 * bulk, isBlue ? MID_CORDURA : MID_LEATHER, 0.90);
  // Belt buckle (AustriAlpin Cobra buckle CT vs brass prong frame buckle T)
  mp(B_PELVIS, chamferBox(0.036, 0.056, 0.080, 0.007), isBlue ? COL.gunDark : COL.brass, 0, isBlue ? MAT_GUN : MAT_STEEL, 0.145, 0.084, 0, 0, 0, 0, 1, 1, 1, isBlue ? MID_GUNMETAL : MID_STEEL);
  mp(B_PELVIS, chamferBox(0.018, 0.034, 0.038, 0.004), isBlue ? COL.steel : COL.gunDark, 0, MAT_STEEL, 0.158, 0.084, 0, 0, 0, 0, 1, 1, 1, MID_STEEL);
  // Hanging tactical clip / carabiner on left hip belt (anodized blue CT, brass/steel T)
  mp(B_PELVIS, chamferBox(0.022, 0.048, 0.024, 0.005), isBlue ? COL.carabinerBlue : COL.brass, 0, MAT_STEEL, 0.108, 0.062, -0.156 * bulk, 0, 0, 0.16, 1, 1, 1, MID_STEEL);
  // Folded dump pouch (left hip) + belt-loop anchor for drop-leg holster (right hip) + cross-draw knife sheath (left front belt)
  mp(B_PELVIS, chamferBox(0.114, 0.128, 0.066, 0.016, 1), colPouch, 0, MAT_ARMOR, -0.048, 0.030, -0.194 * bulk, 0, 0, 0, 1, 1, 1, rigMid, 0.88);
  mp(B_PELVIS, chamferBox(0.098, 0.032, 0.062, 0.008), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, -0.048, 0.088, -0.194 * bulk, 0, 0, 0, 1, 1, 1, isBlue ? MID_RUBBER : MID_LEATHER);
  mp(B_PELVIS, chamferBox(0.056, 0.062, 0.018, 0.004), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.032, 0.066, 0.194 * bulk, 0, 0, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_LEATHER, 0.86);
  // Empty belt knife sheath + retention keeper (sheathed handle is a pooled bone child hidden when dispW === 4)
  mp(B_PELVIS, chamferBox(0.042, 0.132, 0.022, 0.004), isBlue ? COL.gunDark : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.052, 0.052, -0.196 * bulk, 0, 0, -0.22, 1, 1, 1, isBlue ? MID_POLYMER : MID_LEATHER, 0.88);
  mp(B_PELVIS, new THREE.BoxGeometry(0.046, 0.018, 0.028), isBlue ? COL.pad : COL.tVest, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.052, 0.052, -0.196 * bulk, 0, 0, -0.22, 1, 1, 1, isBlue ? MID_RUBBER : MID_LEATHER, 0.86);
  // Lower-back trauma IFAK medical pouch + crisp cross
  mp(B_PELVIS, chamferBox(0.068, 0.098, 0.152 * bulk, 0.016, 1), colPouch, 0, MAT_ARMOR, -0.148, 0.056, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.88);
  mp(B_PELVIS, chamferBox(0.012, 0.054, 0.020, 0.002), COL.ifakRed, 0, MAT_FATIGUE, -0.180, 0.056, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
  mp(B_PELVIS, chamferBox(0.014, 0.020, 0.054, 0.002), COL.ifakWhite, 0, MAT_FATIGUE, -0.181, 0.056, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);

  // ---- chest (origin = waist pivot, shoulders at y = SHOULDER_Y)
  // Athletic tapered torso core sized strictly inside the plate carrier vest (zero side clip!)
  mp(B_CHEST, latheY([
    [0.128, -0.020], [0.144, 0.048], [0.156, 0.140], [0.164, 0.235],
    [0.148, 0.292], [0.124, 0.326], [0.090, 0.348],
  ], 20), colFatigue, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 0.86, 1, 1.18 * bulk, MID_RIPSTOP, 0.92);
  // Sculpted trapezius yoke connecting torso naturally to neck & shoulder caps
  mp(B_CHEST, new THREE.CapsuleGeometry(0.088 * bulk, 0.255 * bulk, 4, 12), colFatigue, 0, MAT_FATIGUE, -0.004, SHOULDER_Y - 0.005, 0, Math.PI / 2, 0, 0, 0.98, 1.0, 0.88, MID_RIPSTOP, 0.92);
  // Layered plate carrier (CT sleek black Cordura) / Chicom flak vest (T weathered olive-tan canvas)
  mp(B_CHEST, latheY([
    [0.158, 0.026], [0.170, 0.048], [0.178, 0.145], [0.178, 0.242], [0.166, 0.282], [0.142, 0.296],
  ], 20), colRig, 0, MAT_ARMOR, 0.004, 0, 0, 0, 0, 0, heavy ? 0.98 : 0.92, 1, 1.26 * bulk, rigMid, 0.94);
  // Beveled swimmer-cut SAPI ballistic plates (front & back)
  const sapiShape = [
    [-0.128 * bulk, -0.088], [0.128 * bulk, -0.088],
    [0.128 * bulk, 0.024], [0.088 * bulk, 0.098],
    [-0.088 * bulk, 0.098], [-0.128 * bulk, 0.024],
  ];
  mp(B_CHEST, extrudeXY(sapiShape, 0.048, 0.011, 1), colRig, 0, MAT_ARMOR, 0.152, 0.172, 0, 0, Math.PI / 2, 0, 1, 1, 1, rigMid, 0.94);
  mp(B_CHEST, extrudeXY(sapiShape, 0.048, 0.011, 1), colRig, 0, MAT_ARMOR, -0.148, 0.174, 0, 0, Math.PI / 2, 0, 1, 1, 1, rigMid, 0.92);
  // Horizontal MOLLE webbing strips (CT) / stitched canvas cross-straps (T), cleared of mag pouches
  for (let r = 1; r < 3; r++) {
    mp(B_CHEST, new THREE.BoxGeometry(0.010, 0.015, 0.232 * bulk), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, heavy ? 0.183 : 0.178, 0.102 + r * 0.044, 0, 0, 0, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_CANVAS, 0.80);
  }
  // Faction torso identity: CT sleek side cummerbund plates vs T draped crimson keffiyeh/shemagh scarf!
  if (isBlue) {
    for (const sz of [-1, 1]) {
      mp(B_CHEST, chamferBox(0.186, 0.114, 0.036, 0.010, 1), COL.ctVest, 0, MAT_ARMOR, 0.004, 0.116, sz * 0.214 * bulk, 0, 0, 0, 1, 1, 1, MID_CORDURA, 0.88);
      mp(B_CHEST, chamferBox(0.156, 0.022, 0.014, 0.004), COL.ctAzureDark, 0, MAT_FATIGUE, 0.004, 0.116, sz * (0.232 * bulk), 0, 0, 0, 1, 1, 1, MID_PATCH);
    }
  } else {
    // Rich woven crimson keffiyeh/shemagh neck wrap + draped asymmetric front tail!
    mp(B_CHEST, latheY([
      [0.132, NECK_Y - 0.104], [0.126, NECK_Y - 0.068], [0.112, NECK_Y - 0.032], [0.094, NECK_Y - 0.002],
    ], 18), COL.tShemagh, 0, MAT_FATIGUE, 0.006, 0, 0, 0, 0, 0, 1.06, 1.0, 1.16, MID_SHEMAGH, 0.96);
    mp(B_CHEST, new THREE.TorusGeometry(0.110, 0.028, 6, 14), COL.tShemagh, 0, MAT_FATIGUE, 0.008, NECK_Y - 0.056, 0, Math.PI / 2 + 0.14, 0, 0, 1, 1, 1, MID_SHEMAGH, 0.98);
    mp(B_CHEST, new THREE.TorusGeometry(0.118, 0.020, 5, 14), COL.tCrimson, 0, MAT_FATIGUE, 0.004, NECK_Y - 0.078, 0, Math.PI / 2 - 0.08, 0, 0, 1.05, 1.08, 1.0, MID_SHEMAGH, 0.90);
    // Loose draped triangular shemagh tail over chest plate
    mp(B_CHEST, extrudeXY([
      [-0.088, 0.020], [0.088, 0.020], [0.044, -0.078], [0.0, -0.095], [-0.048, -0.072],
    ], 0.018, 0.005, 1), COL.tShemagh, 0, MAT_FATIGUE, 0.174, 0.258, 0.024, 0, Math.PI / 2, 0.18, 1, 1, 1, MID_SHEMAGH, 0.94);
  }
  // Upper chest admin pouch + team IFF patch + anodized blue carabiner (CT) / amber chemlight (both) + 3 mag pouches w/ visible metal mags!
  mp(B_CHEST, chamferBox(0.044, 0.076, 0.156 * bulk, 0.012, 1), colPouch, 0, MAT_ARMOR, heavy ? 0.179 : 0.172, 0.228, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.92);
  mp(B_CHEST, chamferBox(0.014, 0.036, 0.094 * bulk, 0.003), teamAccent, 0, MAT_FATIGUE, heavy ? 0.201 : 0.194, 0.242, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
  // Iconic anodized blue climbing carabiner (CT, straight from reference photo!) vs taped crimson flare (T)
  if (isBlue) {
    mp(B_CHEST, new THREE.TorusGeometry(0.022, 0.006, 6, 12), COL.carabinerBlue, 0, MAT_STEEL, 0.200, 0.170, 0.118 * bulk, 0, Math.PI / 2, 0.15, 0.72, 1.18, 1.0, MID_STEEL);
    mp(B_CHEST, new THREE.CylinderGeometry(0.008, 0.008, 0.088, 8), COL.chemlight, 0, MAT_FDE, 0.182, 0.246, -0.118 * bulk, 0.25, 0, 0.15, 1, 1, 1, MID_POLYMER);
  } else {
    mp(B_CHEST, new THREE.CylinderGeometry(0.012, 0.012, 0.094, 10), COL.tCrimsonBright, 0, MAT_FDE, 0.190, 0.184, 0.120 * bulk, 0.18, 0, 0.22, 1, 1, 1, MID_POLYMER);
    mp(B_CHEST, new THREE.CylinderGeometry(0.013, 0.013, 0.018, 10), COL.gunDark, 0, MAT_RUBBER, 0.190, 0.214, 0.120 * bulk, 0.18, 0, 0.22, 1, 1, 1, MID_RUBBER);
  }
  // Double-stack magazine pouches with VISIBLE metallic / bakelite magazines protruding!
  for (let k = -1; k <= 1; k++) {
    const mx = (heavy ? 0.190 : 0.186) - (k !== 0 ? 0.012 : 0);
    const mry = -k * 0.20;
    const py = 0.080 + (k === 0 ? 0.012 : 0);
    const pz = k * 0.086 * bulk;
    mp(B_CHEST, chamferBox(0.062, 0.104, 0.072, 0.012, 1), colPouch, 0, MAT_ARMOR, mx, py, pz, 0, mry, 0, 1, 1, 1, rigMid, 0.88);
    // Protruding magazine top (matte gunmetal STANAG CT vs warm curved bakelite AK T!)
    mp(B_CHEST, chamferBox(0.040, 0.056, 0.050, 0.005), isBlue ? COL.gun : COL.bakelite, 0, isBlue ? MAT_GUN : MAT_FDE, mx + 0.002, py + 0.056, pz, 0, mry, isBlue ? 0 : -0.16, 1, 1, 1, isBlue ? MID_GUNMETAL : MID_POLYMER);
    mp(B_CHEST, new THREE.TorusGeometry(0.015, 0.0035, 5, 10), COL.pad, 0, MAT_RUBBER, mx + 0.006, py + 0.086, pz, 0, Math.PI / 2 + mry, 0, 1, 1, 1, MID_RUBBER);
  }
  // PRC-152 radio + whip antenna + shoulder PTT + coiled comms wire (CT) / field handset (T)
  mp(B_CHEST, chamferBox(0.050, 0.122, 0.058, 0.009), COL.gunDark, 0, MAT_GUN, 0.114, 0.145, -0.176 * bulk, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
  mp(B_CHEST, new THREE.CylinderGeometry(0.005, 0.007, 0.145, 8), COL.gunDark, 0, MAT_RUBBER, 0.114, 0.270, -0.184 * bulk, 0, 0, 0.08, 1, 1, 1, MID_RUBBER);
  mp(B_CHEST, chamferBox(0.040, 0.046, 0.040, 0.007), COL.gun, 0, MAT_GUN, 0.136, 0.264, -0.124 * bulk, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
  mp(B_CHEST, tubeArc([
    [0.114, 0.202, -0.176 * bulk],
    [0.124, 0.214, -0.184 * bulk],
    [0.138, 0.222, -0.172 * bulk],
    [0.132, 0.232, -0.150 * bulk],
    [0.136, 0.244, -0.124 * bulk],
  ], 0.005, 8, 4), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
  // Clean 2-point tactical sling (NO duplicate closing control point!)
  mp(B_CHEST, tubeArc([
    [0.01, 0.308, 0.108],
    [0.145, 0.265, 0.078],
    [0.205, 0.165, -0.02],
    [0.180, 0.088, -0.135 * bulk],
    [0.01, 0.072, -0.198 * bulk],
    [-0.172, 0.155, -0.08],
    [-0.145, 0.265, 0.06],
  ], 0.013, 24, 6, true), isBlue ? COL.pad : COL.tVest, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_CORDURA);
  mp(B_CHEST, chamferBox(0.026, 0.042, 0.044, 0.005), COL.steel, 0, MAT_STEEL, 0.202, 0.198, 0.022 * bulk, 0.65, 0, 0.12, 1, 1, 1, MID_STEEL);
  // Shoulder straps + crisp top-visible team IFF flashes (overhead 2.5D squint-test readability!)
  for (const sz of [-1, 1]) {
    mp(B_CHEST, chamferBox(0.214, 0.038, 0.072, 0.010, 1), colRig, 0, MAT_ARMOR, 0, 0.304, sz * 0.108, 0, 0, 0, 1, 1, 1, rigMid, 0.90);
    // Low-profile flush team IFF shoulder patch (exact PALETTE team color for 2.5D squint-test readability!)
    mp(B_CHEST, chamferBox(0.108, 0.010, 0.068, 0.004), teamHex, 0, MAT_FATIGUE, -0.022, 0.319, sz * 0.114, 0, 0, 0, 1, 1, 1, MID_PATCH);
  }
  // Upper-back horizontal team IFF morale/unit patch
  mp(B_CHEST, chamferBox(0.018, 0.048, 0.162 * bulk, 0.004), teamAccent, 0, MAT_FATIGUE, -0.175, 0.246, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
  // Smooth balaclava neck gaiter sealing cleanly up inside head shell (all variants wear a lower balaclava)
  const balaclavaHex = isBlue ? 0x171a1f : 0x191916;
  mp(B_CHEST, new THREE.CylinderGeometry(0.074, 0.090, 0.146, 12, 1, false), balaclavaHex, 0, MAT_FATIGUE, 0.006, NECK_Y - 0.018, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.80);

  // ---- head (origin = neck joint, centre at y = HEAD_C)
  // Parametric sculpted human head (brow ridge, recessed sockets, continuous nasal bridge & tip, cheekbones, jaw taper)
  const skinBase = isBlue ? COL.skinBare : 0xb58565;
  mp(B_HEAD, buildAnatomicalHeadGeometry(1.10), skinBase, 0, MAT_SKIN, 0.010, HEAD_C, 0, 0, 0, 0, 1, 1, 1, MID_SKIN, 0.96);
  // Stern realistic recessed almond eyes + skull-hugging focused eyebrows anchored directly to evalHeadEllipsoid
  for (const sz of [-1, 1]) {
    const ep = evalHeadEllipsoid(1.50, sz * 0.32, 1.10, 0);
    const ex = 0.010 + ep[0];
    const ey = HEAD_C + ep[1];
    const ez = ep[2];
    // Warm shaded matte sclera seated visibly inside concave socket floor (tucked behind balaclava shell!)
    mp(B_HEAD, new THREE.SphereGeometry(0.0110, 10, 8), 0x9c9084, 0, MAT_SKIN, ex + 0.0045, ey - 0.0022, ez, 0, -sz * 0.24, 0, 0.48, 0.42, 1.04, MID_SKIN, 0.78);
    // Focused dark-brown iris seated flush (soft cornea catchlight, zero protruding black bead!)
    mp(B_HEAD, new THREE.SphereGeometry(0.0068, 8, 6), 0x221a14, 0, [0.28, 0.08], ex + 0.0085, ey - 0.0022, ez, 0, -sz * 0.22, 0, 0.40, 0.78, 0.88, MID_SKIN, 0.80);
    // Subtle dark upper lashline crease hugging top edge of visible eye
    mp(B_HEAD, tubeArc([
      [ex + 0.0083, ey + 0.0012, ez - sz * 0.0115],
      [ex + 0.0106, ey + 0.0022, ez],
      [ex + 0.0075, ey + 0.0006, ez + sz * 0.0115],
    ], 0.0018, 4, 3), 0x1e1612, 0, MAT_SKIN, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_SKIN, 0.65);
    // Stern low flat-angled brow hugging evalHeadEllipsoid ridge (furrowed inward, never happy surprised arcs!)
    const b0 = evalHeadEllipsoid(1.440, sz * 0.16, 1.10, 0.0045);
    const b1 = evalHeadEllipsoid(1.422, sz * 0.31, 1.10, 0.0045);
    const b2 = evalHeadEllipsoid(1.426, sz * 0.47, 1.10, 0.0035);
    mp(B_HEAD, tubeArc([
      [0.010 + b0[0], HEAD_C + b0[1], b0[2]],
      [0.010 + b1[0], HEAD_C + b1[1], b1[2]],
      [0.010 + b2[0], HEAD_C + b2[1], b2[2]],
    ], 0.0046, 4, 4), COL.hair, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.78);
  }
  // Single conformal welded balaclava shell (superellipse eye slit, full occiput coverage, zero square temple cutouts!)
  if (isBlue && !helmet) {
    mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'balaclava_lower'), balaclavaHex, 0, MAT_FATIGUE, 0.010, HEAD_C, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.86);
    mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'hair'), COL.hair, 0, MAT_FATIGUE, 0.010, HEAD_C, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.88);
  } else {
    mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'balaclava'), balaclavaHex, 0, MAT_FATIGUE, 0.010, HEAD_C, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.86);
  }

  if (helmet) {
    if (isBlue) {
      // CT (Blue) RAID/GIGN matte slate-graphite ballistic helmet (dome-matched azure ID band offset +0.005: ZERO z-fighting!)
      const ctProf = [
        [0.196, 0.024], [0.192, 0.052], [0.180, 0.102], [0.156, 0.148],
        [0.118, 0.182], [0.068, 0.200], [0.0, 0.206],
      ];
      mp(B_HEAD, latheY(ctProf, 20), COL.ctHelmet, 0, MAT_KEVLAR, -0.004, HEAD_C + 0.012, 0, 0, 0, 0, 1.07, 1.0, 1.02, MID_KEVLAR, 0.98);
      // Rolled black rubber edge trim hugging shell rim
      mp(B_HEAD, new THREE.TorusGeometry(0.193, 0.012, 6, 18), COL.pad, 0, MAT_RUBBER, -0.004, HEAD_C + 0.033, 0, Math.PI / 2, 0, 0, 1.07, 1.02, 1.0, MID_RUBBER);
      // Dome-matched azure IFF side/rear band (+0.005 outward: zero z-fighting, instant 2.5D top-down read!)
      mp(B_HEAD, domeBand(ctProf, 0.048, 0.088, 0.005, Math.PI * 0.5 + 0.68, TAU - 1.36, 16), COL.ctAzure, 0, MAT_FATIGUE, -0.004, HEAD_C + 0.012, 0, 0, 0, 0, 1.07, 1.0, 1.02, MID_PATCH);
      // Crown Velcro loop panel + Hel-Star strobe with azure ID cap
      mp(B_HEAD, chamferBox(0.132, 0.018, 0.098, 0.006), COL.ctVest, 0, MAT_FATIGUE, -0.022, HEAD_C + 0.198, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      mp(B_HEAD, chamferBox(0.062, 0.024, 0.052, 0.006), COL.gunDark, 0, MAT_GUN, -0.032, HEAD_C + 0.206, 0, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_HEAD, chamferBox(0.044, 0.018, 0.036, 0.004), COL.ctAzure, 0.10, MAT_OPTIC, -0.032, HEAD_C + 0.218, 0, 0, 0, 0, 1, 1, 1, MID_OPTIC);
      // Rear counterweight battery pack + coiled power cable
      mp(B_HEAD, chamferBox(0.054, 0.070, 0.116, 0.011), COL.ctVest, 0, MAT_ARMOR, -0.188, HEAD_C + 0.072, 0, 0, 0, 0.20, 1, 1, 1, MID_CORDURA);
      mp(B_HEAD, tubeArc([
        [-0.184, HEAD_C + 0.094, 0.054], [-0.155, HEAD_C + 0.054, 0.142], [-0.06, HEAD_C + 0.025, 0.172],
      ], 0.007, 8, 5), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      // Role-authentic CT front hardware: Breacher = riot visor rain-seal gasket + machined steel side pivot brackets/ratchet knobs!
      // Smoker/Scout = Wilcox L4G24 NVG shroud + dual PVS-31 binoculars (or monocular thermal)!
      if (role === 0) {
        // Upper black rubber riot-visor rain-seal brow gasket & aluminum clamping rail
        mp(B_HEAD, new THREE.CylinderGeometry(0.216, 0.218, 0.024, 16, 1, true, Math.PI * 0.5 - 1.02, 2.04), COL.pad, 0, MAT_RUBBER, 0.006, HEAD_C + 0.088, 0, 0, 0, 0, 1.03, 1.0, 1.02, MID_RUBBER);
        mp(B_HEAD, new THREE.TorusGeometry(0.214, 0.007, 5, 16, 2.04), COL.steel, 0, MAT_STEEL, 0.006, HEAD_C + 0.098, 0, Math.PI / 2, 0, -1.02, 1.03, 1.02, 1.0, MID_STEEL);
        // Machined steel side pivot brackets, ratchet tension knobs & visor side arms
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.028, 0.028, 0.024, 10), COL.steel, 0, MAT_STEEL, 0.046, HEAD_C + 0.056, sz * 0.204, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
          mp(B_HEAD, new THREE.CylinderGeometry(0.015, 0.015, 0.032, 8), COL.gunDark, 0, MAT_GUN, 0.046, HEAD_C + 0.056, sz * 0.210, Math.PI / 2, 0, 0, 1, 1, 1, MID_GUNMETAL);
          mp(B_HEAD, chamferBox(0.098, 0.022, 0.014, 0.004), COL.steel, 0, MAT_STEEL, 0.086, HEAD_C + 0.056, sz * 0.204, 0, -sz * 0.22, 0, 1, 1, 1, MID_STEEL);
        }
      } else {
        // Wilcox L4G24 NVG shroud (flush with helmet front) + articulated dovetail arm + compact stowed PVS-31 binoculars
        mp(B_HEAD, chamferBox(0.032, 0.058, 0.064, 0.006), COL.gunDark, 0, MAT_GUN, 0.194, HEAD_C + 0.098, 0, 0, 0, -0.28, 1, 1, 1, MID_GUNMETAL);
        limb(L, B_HEAD, 0.198, HEAD_C + 0.106, 0, 0.214, HEAD_C + 0.140, 0, 0.012, 0.011, COL.steel, 6, MAT_STEEL[0], MAT_STEEL[1], true, MID_STEEL);
        mp(B_HEAD, chamferBox(0.028, 0.022, 0.078, 0.005), COL.steel, 0, MAT_STEEL, 0.214, HEAD_C + 0.142, 0, 0, 0, -0.34, 1, 1, 1, MID_STEEL);
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.016, 0.019, 0.068, 10), COL.gunDark, 0, MAT_GUN, 0.220, HEAD_C + 0.148, sz * 0.029, 0, 0, -0.94, 1, 1, 1, MID_GUNMETAL);
          mp(B_HEAD, new THREE.CylinderGeometry(0.018, 0.018, 0.012, 10), COL.steel, 0, MAT_STEEL, 0.244, HEAD_C + 0.166, sz * 0.029, 0, 0, -0.94, 1, 1, 1, MID_STEEL);
          mp(B_HEAD, new THREE.CylinderGeometry(0.013, 0.013, 0.008, 10), COL.opticTint, 0.14, MAT_OPTIC, 0.249, HEAD_C + 0.170, sz * 0.029, 0, 0, -0.94, 1, 1, 1, MID_OPTIC);
        }
        if (role === 1) {
          // Matte rubber lower respirator seal gasket moved out of transparent visor shader!
          mp(B_HEAD, new THREE.TorusGeometry(0.167, 0.0055, 5, 18, 1.64), COL.pad, 0, MAT_RUBBER, 0.012, HEAD_C - 0.038, 0, Math.PI / 2, 0, -0.82, 1, 1, 1, MID_RUBBER);
        } else if (role === 2) {
          // Matte polymer tactical dust-goggle frame + tangent-aligned side posts on CT Scout
          mp(B_HEAD, new THREE.TorusGeometry(0.166, 0.006, 5, 14, 1.48), COL.gunDark, 0, MAT_RUBBER, 0.014, HEAD_C + 0.041, 0, Math.PI / 2, 0, -0.74, 1, 1, 1, MID_RUBBER);
          mp(B_HEAD, new THREE.TorusGeometry(0.166, 0.006, 5, 14, 1.48), COL.gunDark, 0, MAT_RUBBER, 0.014, HEAD_C - 0.017, 0, Math.PI / 2, 0, -0.74, 1, 1, 1, MID_RUBBER);
          for (const sz of [-1, 1]) {
            mp(B_HEAD, chamferBox(0.015, 0.062, 0.013, 0.003), COL.gunDark, 0, MAT_RUBBER, 0.014 + 0.166 * Math.cos(0.74), HEAD_C + 0.012, sz * 0.166 * Math.sin(0.74), 0, -sz * 0.74, 0, 1, 1, 1, MID_RUBBER);
          }
        }
      }
      // Side ARC rails + slim oval OD-green Peltor ComTac active headset cups + swivel yokes + boom mic!
      for (const sz of [-1, 1]) {
        mp(B_HEAD, chamferBox(0.150, 0.024, 0.020, 0.004), COL.gunDark, 0, MAT_GUN, 0.014, HEAD_C + 0.052, sz * 0.184, 0, 0, 0, 1, 1, 1, MID_POLYMER);
        // Dual curved steel wire mounting hangers from ARC rail into swivel yoke clamp
        mp(B_HEAD, tubeArc([
          [-0.020, HEAD_C + 0.044, sz * 0.186], [-0.020, HEAD_C + 0.016, sz * 0.182], [-0.020, HEAD_C + 0.004, sz * 0.172],
        ], 0.0035, 5, 4), COL.steel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_STEEL);
        mp(B_HEAD, tubeArc([
          [0.012, HEAD_C + 0.044, sz * 0.186], [0.012, HEAD_C + 0.016, sz * 0.182], [0.012, HEAD_C + 0.004, sz * 0.172],
        ], 0.0035, 5, 4), COL.steel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_STEEL);
        // Contoured slim oval OD-green Peltor ComTac earcup tilted to hug skull + swivel yoke collar
        mp(B_HEAD, new THREE.CylinderGeometry(0.039, 0.043, 0.036, 12), COL.ctHeadsetOd, 0, MAT_FDE, -0.006, HEAD_C - 0.010, sz * 0.160, Math.PI / 2, 0, -sz * 0.10, 0.84, 0.82, 1.06, MID_POLYMER);
        mp(B_HEAD, new THREE.TorusGeometry(0.040, 0.009, 5, 12), COL.ctHeadsetPad, 0, MAT_RUBBER, -0.006, HEAD_C - 0.010, sz * 0.145, 0, sz * 0.10, 0, 0.84, 1.06, 1.0, MID_RUBBER);
        mp(B_HEAD, chamferBox(0.044, 0.014, 0.012, 0.003), COL.gunDark, 0, MAT_STEEL, -0.004, HEAD_C + 0.004, sz * 0.175, 0, 0, -sz * 0.10, 1, 1, 1, MID_STEEL);
      }
      // Boom mic routed cleanly OUTSIDE cheek + tucked low along jaw edge
      mp(B_HEAD, tubeArc([
        [-0.002, HEAD_C - 0.020, -0.172], [0.095, HEAD_C - 0.072, -0.168], [0.176, HEAD_C - 0.082, -0.068],
      ], 0.006, 8, 5), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      mp(B_HEAD, new THREE.CapsuleGeometry(0.010, 0.014, 3, 6), 0x101216, 0, MAT_FATIGUE, 0.180, HEAD_C - 0.082, -0.064, Math.PI / 2, 0, 0.35, 1, 1, 1, MID_KNIT);
      // Worn helmet chinstrap webbing + chin cup (tucked inside skirt to hug jawline flush!)
      for (const sz of [-1, 1]) {
        const x0 = 0.012, y0 = HEAD_C + 0.008, z0 = sz * 0.134;
        const x1 = 0.072, y1 = HEAD_C - 0.126, z1 = sz * 0.022;
        const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
        const len = Math.hypot(dx, dy, dz);
        _a.set(0, 1, 0);
        _b.set(dx, dy, dz).normalize();
        _q.setFromUnitVectors(_a, _b);
        _e.setFromQuaternion(_q);
        mp(B_HEAD, new THREE.BoxGeometry(0.014, len, 0.007), COL.ctVest, 0, MAT_ARMOR, 0.5 * (x0 + x1), 0.5 * (y0 + y1), 0.5 * (z0 + z1), _e.x, _e.y, _e.z, 1, 1, 1, MID_CORDURA);
      }
      mp(B_HEAD, new THREE.BoxGeometry(0.032, 0.012, 0.062), COL.ctVest, 0, MAT_ARMOR, 0.072, HEAD_C - 0.128, 0, 0, 0, 0.18, 1, 1, 1, MID_CORDURA);
    } else if (role === 0) {
      // T Breacher: Battered hammered dark-iron Altyn/Rys-T titanium assault helmet + bolted visor frame w/ armored slit!
      const tProf = [
        [0.194, -0.022], [0.198, 0.014], [0.195, 0.056], [0.184, 0.106],
        [0.160, 0.150], [0.120, 0.182], [0.068, 0.200], [0.0, 0.208],
      ];
      mp(B_HEAD, latheY(tProf, 20), COL.tAltyn, 0, MAT_ALTYN, -0.004, HEAD_C + 0.002, 0, 0, 0, 0, 1.08, 1.0, 1.04, MID_TITANIUM, 0.98);
      mp(B_HEAD, new THREE.TorusGeometry(0.196, 0.014, 6, 18), COL.pad, 0, MAT_RUBBER, -0.004, HEAD_C - 0.018, 0, Math.PI / 2, 0, 0, 1.08, 1.04, 1.0, MID_RUBBER);
      // Dome-matched weathered crimson ID tape arc on rear/sides (+0.005 outward: zero z-fighting!)
      mp(B_HEAD, domeBand(tProf, 0.052, 0.088, 0.005, Math.PI * 0.5 + 0.95, TAU - 1.90, 16), COL.tCrimson, 0, MAT_FATIGUE, -0.004, HEAD_C + 0.002, 0, 0, 0, 0, 1.08, 1.0, 1.04, MID_PATCH);
      // Iconic bolted lowered Altyn armored titanium face-shield frame with crisp slightly higher eye slit!
      mp(B_HEAD, new THREE.CylinderGeometry(0.214, 0.218, 0.044, 16, 1, true, Math.PI * 0.5 - 0.92, 1.84), COL.tAltyn, 0, MAT_ALTYN, 0.006, HEAD_C + 0.078, 0, 0, 0, 0, 1.04, 1.0, 1.02, MID_TITANIUM);
      mp(B_HEAD, new THREE.CylinderGeometry(0.216, 0.212, 0.068, 16, 1, true, Math.PI * 0.5 - 0.92, 1.84), COL.tAltyn, 0, MAT_ALTYN, 0.006, HEAD_C - 0.060, 0, 0, 0, 0, 1.04, 1.0, 1.02, MID_TITANIUM);
      for (const sz of [-1, 1]) {
        mp(B_HEAD, chamferBox(0.068, 0.062, 0.022, 0.005), COL.tAltyn, 0, MAT_ALTYN, 0.130, HEAD_C + 0.012, sz * 0.172, 0, -sz * 0.65, 0, 1, 1, 1, MID_TITANIUM);
        mp(B_HEAD, new THREE.CylinderGeometry(0.026, 0.026, 0.024, 10), COL.steel, 0, MAT_STEEL, 0.036, HEAD_C + 0.064, sz * 0.204, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
      }
      for (const ang of [-0.52, 0, 0.52]) {
        mp(B_HEAD, new THREE.CylinderGeometry(0.008, 0.008, 0.012, 6), COL.steel, 0, MAT_STEEL, 0.006 + Math.cos(ang) * 0.222, HEAD_C + 0.068, Math.sin(ang) * 0.218, 0, -ang, Math.PI / 2, 1, 1, 1, MID_STEEL);
        mp(B_HEAD, new THREE.CylinderGeometry(0.008, 0.008, 0.012, 6), COL.steel, 0, MAT_STEEL, 0.006 + Math.cos(ang) * 0.220, HEAD_C - 0.052, Math.sin(ang) * 0.216, 0, -ang, Math.PI / 2, 1, 1, 1, MID_STEEL);
      }
      // Low-profile hammered titanium dorsal rib + tiny side steel rivets + narrow muted crimson spine stripe
      mp(B_HEAD, extrudeXY([
        [-0.174, 0.128], [-0.132, 0.200], [0.088, 0.204], [0.154, 0.146], [0.122, 0.118], [-0.140, 0.112],
      ], 0.034, 0.005, 1), COL.tAltyn, 0, MAT_ALTYN, -0.005, HEAD_C + 0.012, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
      for (const rxOff of [-0.085, 0.0, 0.075]) {
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.004, 0.004, 0.008, 6), COL.steel, 0, MAT_STEEL, -0.005 + rxOff, HEAD_C + 0.186, sz * 0.019, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
        }
      }
      mp(B_HEAD, extrudeXY([
        [-0.120, 0.201], [0.082, 0.205], [0.086, 0.214], [-0.124, 0.210],
      ], 0.014, 0.003, 1), 0x7e1924, 0, MAT_FATIGUE, -0.005, HEAD_C + 0.012, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      // Rear ballistic nape curtain + short rubber whip antenna
      mp(B_HEAD, new THREE.CylinderGeometry(0.194, 0.208, 0.088, 12, 1, true, Math.PI * 0.5 + 1.05, TAU - 2.10), COL.tVest, 0, MAT_ARMOR, -0.010, HEAD_C - 0.028, 0, 0, 0, 0, 1, 1, 1, MID_CANVAS);
      mp(B_HEAD, new THREE.CylinderGeometry(0.005, 0.010, 0.175, 8), COL.pad, 0, MAT_RUBBER, -0.062, HEAD_C + 0.175, -0.158, 0.16, 0, 0.12, 1, 1, 1, MID_RUBBER);
    } else if (role === 1) {
      // T Smoker: weathered Soviet SSh-68 steel pot helmet (flared skirt, contoured dorsal ridge) + GP-5 rubber gas mask goggles
      const sProf = [
        [0.204, -0.018], [0.194, 0.008], [0.190, 0.034], [0.180, 0.084],
        [0.156, 0.136], [0.118, 0.176], [0.066, 0.196], [0.0, 0.204],
      ];
      mp(B_HEAD, latheY(sProf, 20), 0x45493b, 0, MAT_ALTYN, -0.004, HEAD_C + 0.028, 0, 0, 0, 0, 1.06, 1.0, 1.02, MID_TITANIUM, 0.96);
      mp(B_HEAD, domeBand(sProf, 0.046, 0.082, 0.005, Math.PI * 0.5 + 0.95, TAU - 1.90, 16), COL.tCrimson, 0, MAT_FATIGUE, -0.004, HEAD_C + 0.028, 0, 0, 0, 0, 1.06, 1.0, 1.02, MID_PATCH);
      // Dome-conforming riveted steel dorsal ridge comb + worn crimson center paint strip (authentic T silhouette, zero toy fin)
      mp(B_HEAD, extrudeXY([
        [-0.146, 0.148], [-0.114, 0.184], [-0.068, 0.204], [0.0, 0.210],
        [0.068, 0.204], [0.114, 0.184], [0.146, 0.148], [0.112, 0.132], [-0.112, 0.132],
      ], 0.026, 0.004, 1), 0x3b3e33, 0, MAT_ALTYN, -0.004, HEAD_C + 0.028, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
      mp(B_HEAD, extrudeXY([
        [-0.104, 0.192], [-0.064, 0.212], [0.0, 0.218], [0.064, 0.212],
        [0.104, 0.192], [0.064, 0.200], [0.0, 0.204], [-0.064, 0.200],
      ], 0.013, 0.002, 1), COL.tShemagh, 0, MAT_FATIGUE, -0.004, HEAD_C + 0.028, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      for (const [rxOff, ryOff] of [[-0.088, 0.190], [-0.030, 0.202], [0.030, 0.202], [0.088, 0.190]]) {
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.004, 0.004, 0.006, 6), COL.steel, 0, MAT_STEEL, -0.004 + rxOff, HEAD_C + 0.028 + ryOff, sz * 0.018, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
        }
      }
      // Matte aged-olive rubber GP-5 goggle block + thick lens barrels + darkened steel crimping rings + SSh-68 headstrap
      mp(B_HEAD, chamferBox(0.032, 0.074, 0.164, 0.009), 0x252822, 0, MAT_RUBBER, 0.150, HEAD_C + 0.008, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      mp(B_HEAD, new THREE.CylinderGeometry(0.194, 0.197, 0.020, 20, 1, true, Math.PI * 0.5 + 0.62, TAU - 1.24), 0x252822, 0, MAT_RUBBER, -0.004, HEAD_C + 0.052, 0, 0, 0, 0, 1.06, 1.0, 1.02, MID_RUBBER);
      for (const sz of [-1, 1]) {
        const x0 = 0.146, y0 = HEAD_C + 0.016, z0 = sz * 0.078;
        const x1 = 0.092, y1 = HEAD_C + 0.048, z1 = sz * 0.160;
        const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
        const len = Math.hypot(dx, dy, dz);
        _a.set(0, 1, 0);
        _b.set(dx, dy, dz).normalize();
        _q.setFromUnitVectors(_a, _b);
        _e.setFromQuaternion(_q);
        mp(B_HEAD, new THREE.BoxGeometry(0.012, len, 0.016), 0x252822, 0, MAT_RUBBER, 0.5 * (x0 + x1), 0.5 * (y0 + y1), 0.5 * (z0 + z1), _e.x, _e.y, _e.z, 1, 1, 1, MID_RUBBER);
      }
      for (const sz of [-1, 1]) {
        mp(B_HEAD, new THREE.CylinderGeometry(0.038, 0.041, 0.030, 12), 0x252822, 0, MAT_RUBBER, 0.156, HEAD_C + 0.010, sz * 0.049, 0, -sz * 0.24, Math.PI / 2, 1, 1, 1, MID_RUBBER);
        mp(B_HEAD, new THREE.TorusGeometry(0.036, 0.0065, 5, 12), 0x4d5358, 0, MAT_STEEL, 0.168, HEAD_C + 0.010, sz * 0.050, 0, Math.PI / 2 - sz * 0.24, 0, 1, 1, 1, MID_STEEL);
      }
    } else {
      // T Scout: Low-profile battered olive-charcoal steel ballistic dome wrapped with crimson keffiyeh band + riveted steel spine comb + wrap-around dust goggles!
      // Keeps insurgent/paramilitary look (zero NVGs/ARC rails/ComTacs) while clearly reading as helmeted (matches popped helmet + Red=crest cue).
      const scProf = [
        [0.180, 0.022], [0.178, 0.056], [0.168, 0.104], [0.146, 0.146],
        [0.112, 0.176], [0.064, 0.194], [0.0, 0.200],
      ];
      mp(B_HEAD, latheY(scProf, 16), 0x45483b, 0, MAT_ALTYN, 0.002, HEAD_C + 0.022, 0, 0, 0, 0, 1.04, 1.0, 1.01, MID_TITANIUM, 0.96);
      // Low-profile dome-conforming riveted steel spine comb + muted crimson scrim strip (preserves Red=crest cue, zero brick fin)
      mp(B_HEAD, extrudeXY([
        [-0.132, 0.152], [-0.098, 0.186], [-0.056, 0.204], [0.0, 0.210],
        [0.056, 0.204], [0.098, 0.186], [0.132, 0.152], [0.096, 0.136], [-0.096, 0.136],
      ], 0.024, 0.004, 1), 0x3b3e33, 0, MAT_ALTYN, 0.002, HEAD_C + 0.022, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
      mp(B_HEAD, extrudeXY([
        [-0.092, 0.194], [-0.052, 0.212], [0.0, 0.218], [0.052, 0.212],
        [0.092, 0.194], [0.052, 0.201], [0.0, 0.205], [-0.052, 0.201],
      ], 0.012, 0.002, 1), COL.tShemagh, 0, MAT_FATIGUE, 0.002, HEAD_C + 0.022, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      for (const [rxOff, ryOff] of [[-0.070, 0.193], [0.0, 0.202], [0.070, 0.193]]) {
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.004, 0.004, 0.006, 6), COL.steel, 0, MAT_STEEL, 0.002 + rxOff, HEAD_C + 0.022 + ryOff, sz * 0.017, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
        }
      }
      // Flatter wrapped crimson keffiyeh scrim band & distinct olive cloth tape above it (zero z-fighting!)
      mp(B_HEAD, domeBand(scProf, 0.048, 0.082, 0.006, 0, TAU, 16), COL.tShemagh, 0, MAT_FATIGUE, 0.002, HEAD_C + 0.022, 0, 0, 0, 0, 1.04, 1.0, 1.01, MID_SHEMAGH, 0.94);
      mp(B_HEAD, new THREE.TorusGeometry(0.168, 0.009, 5, 16), 0x3b352c, 0, MAT_FATIGUE, 0.002, HEAD_C + 0.118, 0, Math.PI / 2 + 0.02, 0, 0, 1.04, 1.0, 1.0, MID_KNIT, 0.92);
      // Contoured burlap scrim veil hugging helmet rim (softer MID_RIPSTOP weave kills vertical stripe noise!)
      mp(B_HEAD, latheY([
        [0.162, -0.066], [0.166, -0.036], [0.174, -0.004], [0.178, 0.028], [0.176, 0.042],
      ], 16, Math.PI * 0.5 + 0.66, TAU - 1.32), 0x544b3b, 0, MAT_FATIGUE, -0.006, HEAD_C - 0.002, 0, 0, 0, 0, 1.05, 1.0, 1.02, MID_RIPSTOP, 0.90);
      // Tangent-aligned dark-polymer dust-goggle frame hugging brow/cheeks + slim V-bridge + elastic strap
      mp(B_HEAD, new THREE.TorusGeometry(0.168, 0.0065, 5, 14, 1.40), COL.gunDark, 0, MAT_RUBBER, 0.010, HEAD_C + 0.038, 0, Math.PI / 2, 0, -0.70, 1.02, 1.0, 1.0, MID_RUBBER);
      mp(B_HEAD, new THREE.TorusGeometry(0.168, 0.0065, 5, 14, 1.40), COL.gunDark, 0, MAT_RUBBER, 0.010, HEAD_C - 0.010, 0, Math.PI / 2, 0, -0.70, 1.02, 1.0, 1.0, MID_RUBBER);
      mp(B_HEAD, chamferBox(0.010, 0.022, 0.009, 0.003), COL.gunDark, 0, MAT_RUBBER, 0.010 + 0.168 * 1.02, HEAD_C + 0.002, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      for (const sz of [-1, 1]) {
        const ga = 0.70;
        mp(B_HEAD, chamferBox(0.012, 0.042, 0.016, 0.004), COL.gunDark, 0, MAT_RUBBER, 0.010 + 0.168 * 1.02 * Math.cos(ga), HEAD_C + 0.014, sz * 0.168 * Math.sin(ga), 0, -sz * ga, 0, 1, 1, 1, MID_RUBBER);
      }
      mp(B_HEAD, new THREE.CylinderGeometry(0.168, 0.168, 0.032, 16, 1, true, Math.PI * 0.5 + 0.70, TAU - 1.40), COL.pad, 0, MAT_RUBBER, 0.008, HEAD_C + 0.014, 0, 0, 0, 0, 1.03, 1.0, 1.01, MID_RUBBER);
    }
    if (!isBlue) {
      // Worn T helmet chinstrap webbing + leather chin cup (tucked inside skirt to hug jawline flush!)
      const csZ = role === 2 ? 0.128 : 0.140;
      for (const sz of [-1, 1]) {
        const x0 = 0.012, y0 = HEAD_C + 0.008, z0 = sz * csZ;
        const x1 = 0.072, y1 = HEAD_C - 0.126, z1 = sz * 0.022;
        const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
        const len = Math.hypot(dx, dy, dz);
        _a.set(0, 1, 0);
        _b.set(dx, dy, dz).normalize();
        _q.setFromUnitVectors(_a, _b);
        _e.setFromQuaternion(_q);
        mp(B_HEAD, new THREE.BoxGeometry(0.014, len, 0.007), COL.tBoot, 0, MAT_LEATHER, 0.5 * (x0 + x1), 0.5 * (y0 + y1), 0.5 * (z0 + z1), _e.x, _e.y, _e.z, 1, 1, 1, MID_LEATHER);
      }
      mp(B_HEAD, new THREE.BoxGeometry(0.032, 0.012, 0.062), COL.tBoot, 0, MAT_LEATHER, 0.072, HEAD_C - 0.128, 0, 0, 0, 0.18, 1, 1, 1, MID_LEATHER);
    }
  } else {
    // Minimal matte-polymer shooting-glass brow frame + slim bridge + side temples on bare-head CT (clears eyes cleanly!)
    if (isBlue) {
      mp(B_HEAD, new THREE.TorusGeometry(0.162, 0.0034, 5, 14, 1.38), COL.gunDark, 0, MAT_RUBBER, 0.014, HEAD_C + 0.036, 0, Math.PI / 2, 0, -0.69, 1, 1, 1, MID_RUBBER);
      mp(B_HEAD, new THREE.BoxGeometry(0.008, 0.014, 0.009), COL.gunDark, 0, MAT_RUBBER, 0.174, HEAD_C + 0.030, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      for (const sz of [-1, 1]) {
        // Connect brow-frame outer corner flush back to temple/earcup (zero backward rotation gap!)
        const gx0 = 0.014 + 0.162 * Math.cos(0.69);
        const gz0 = sz * 0.162 * Math.sin(0.69);
        limb(L, B_HEAD, gx0, HEAD_C + 0.035, gz0, 0.004, HEAD_C + 0.029, sz * 0.150, 0.0032, 0.0032, COL.gunDark, 6, MAT_RUBBER[0], MAT_RUBBER[1], true, MID_RUBBER);
      }
    }
    // UNHELMETED BARE HEAD — unmistakable knit balaclava / bare hair + stern exposed eyes + headset (ZERO blindfold, ZERO helmet dup!)
    for (const sz of [-1, 1]) {
      mp(B_HEAD, new THREE.CylinderGeometry(0.044, 0.046, 0.038, 12), isBlue ? COL.ctHeadsetOd : COL.pad, 0, isBlue ? MAT_FDE : MAT_RUBBER, -0.006, HEAD_C - 0.008, sz * 0.148, Math.PI / 2, 0, 0, 1, 1, 1, isBlue ? MID_POLYMER : MID_RUBBER);
      mp(B_HEAD, new THREE.CylinderGeometry(0.028, 0.028, 0.010, 10), COL.gunDark, 0, MAT_STEEL, -0.006, HEAD_C - 0.008, sz * 0.167, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
    }
    mp(B_HEAD, new THREE.TorusGeometry(0.158, 0.011, 5, 16, Math.PI), COL.pad, 0, MAT_RUBBER, -0.006, HEAD_C + 0.014, 0, 0, Math.PI / 2, 0, 1, 1, 1, MID_RUBBER);
    mp(B_HEAD, tubeArc([
      [-0.002, HEAD_C - 0.020, -0.168], [0.092, HEAD_C - 0.070, -0.164], [0.174, HEAD_C - 0.080, -0.064],
    ], 0.006, 8, 5), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    mp(B_HEAD, new THREE.CapsuleGeometry(0.009, 0.012, 3, 6), 0x101216, 0, MAT_FATIGUE, 0.178, HEAD_C - 0.080, -0.060, Math.PI / 2, 0, 0.35, 1, 1, 1, MID_KNIT);
  }

  // ---- legs (muscular limbLathe thighs/calves, natural knee joint, laced combat boots!)
  for (const side of [0, 1]) {
    const th = side ? B_THIGH_R : B_THIGH_L;
    const sh = side ? B_SHIN_R : B_SHIN_L;
    const ft = side ? B_FOOT_R : B_FOOT_L;
    const sgn = side ? 1 : -1;
    // Muscular quad/hamstring thigh overlapping knee joint cleanly (zero V-kink gap)
    limbLathe(L, th, 0, 0.028, 0, 0, -THIGH - 0.024, 0, [
      [0.0, 0.112, 0.110], [0.22, 0.118, 0.114], [0.52, 0.108, 0.104],
      [0.80, 0.092, 0.088], [1.0, 0.074, 0.072],
    ], 16, colTrousers, MAT_FATIGUE, MID_RIPSTOP, 0.90);
    // Cargo pocket on outer thigh (both sides) + drop-leg rig strap (right thigh)
    mp(th, chamferBox(0.090, 0.142, 0.048, 0.012, 1), colTrousers, 0, MAT_FATIGUE, 0.014, -0.18, sgn * 0.096, 0, 0, 0, 1, 1, 1, MID_RIPSTOP, 0.88);
    if (side === 1) {
      mp(th, new THREE.CylinderGeometry(0.114, 0.106, 0.032, 14, 1, true), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.002, -0.17, 0.0, 0, 0, 0, 1.02, 1.0, 1.08, isBlue ? MID_CORDURA : MID_LEATHER);
      // Drop-leg Safariland/Kydex (CT) or leather (T) hanger strap bridging belt loop -> shroud flush across all role bulks
      const zStrapTop = 0.194 * bulk - HIP_W;
      const zStrapBot = 0.102;
      const dyS = 0.200;
      const dzS = zStrapTop - zStrapBot;
      const strapLen = Math.hypot(dyS, dzS);
      const strapRx = Math.atan2(dzS, dyS);
      mp(th, new THREE.BoxGeometry(0.048, strapLen, 0.012), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.022, -0.052, 0.5 * (zStrapTop + zStrapBot), strapRx, 0, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_LEATHER, 0.88);
      mp(th, chamferBox(0.084, 0.092, 0.014, 0.003), isBlue ? COL.gunDark : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.020, -0.156, 0.102, 0, 0, 0, 1, 1, 1, isBlue ? MID_POLYMER : MID_LEATHER, 0.88);
      mp(th, chamferBox(0.072, 0.142, 0.044, 0.011, 1), isBlue ? COL.gunDark : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.022, -0.142, 0.112, 0, 0, 0, 1, 1, 1, isBlue ? MID_POLYMER : MID_LEATHER, 0.90);
    }
    // Knee sphere + hard-shell Crye/tactical knee pad (CT both knees; T asymmetric single strapped pad!)
    mp(sh, new THREE.SphereGeometry(0.083, 12, 8), colTrousers, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1.06, 1.08, 1.0, MID_RIPSTOP, 0.88);
    if (isBlue || side === 1) {
      mp(sh, new THREE.CylinderGeometry(0.082, 0.078, 0.112, 14, 1, true, Math.PI * 0.5 - 0.80, 1.60), COL.pad, 0, MAT_RUBBER, 0.008, -0.016, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      mp(sh, chamferBox(0.032, 0.082, 0.086, 0.012, 1), isBlue ? COL.boots : COL.tBoot, 0, MAT_RUBBER, 0.076, -0.016, 0, 0, 0, 0, 1, 1, 1, MID_POLYMER);
    }
    // Gastrocnemius calf muscle tapering cleanly to ankle cuff
    limbLathe(L, sh, 0, 0.008, 0, 0, -SHIN + 0.09, 0, [
      [0.0, 0.078, 0.076], [0.30, 0.086, 0.080], [0.65, 0.076, 0.072], [1.0, 0.064, 0.062],
    ], 12, colTrousers, MAT_FATIGUE, MID_RIPSTOP, 0.90);
    // Bloused ankle cuff + boot shaft with leather sheen
    limbLathe(L, sh, 0, -SHIN + 0.125, 0, 0, -SHIN, 0, [
      [0.0, 0.074, 0.074], [0.35, 0.068, 0.068], [1.0, 0.066, 0.066],
    ], 12, colBoot, MAT_LEATHER, MID_LEATHER, 0.86);
    // Contoured tactical Salomon/Lowa combat boot (CT black / T weathered brown suede) with sculpted XZ sole, arch shank & toe rocker
    mp(ft, new THREE.SphereGeometry(0.066, 10, 6), colBoot, 0, MAT_LEATHER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_LEATHER, 0.86);
    mp(ft, chamferBox(0.194, 0.074, 0.104, 0.018, 1), colBoot, 0, MAT_LEATHER, 0.062, -ANKLE_H + 0.044, 0, 0, 0, 0, 1, 1, 1, MID_LEATHER);
    {
      const soleG = extrudeXY([
        [-0.044, -0.028], [-0.020, -0.046], [0.024, -0.042],
        [0.095, -0.050], [0.166, -0.045], [0.198, -0.020],
        [0.198,  0.020], [0.166,  0.045], [0.095,  0.050],
        [0.024,  0.042], [-0.020,  0.046], [-0.044,  0.028],
      ], 0.024, 0.003, 1);
      soleG.rotateX(Math.PI / 2);
      soleG.translate(0, -0.060, 0);
      const spAttr = soleG.attributes.position;
      for (let vi = 0; vi < spAttr.count; vi++) {
        const vx = spAttr.getX(vi);
        let vy = spAttr.getY(vi);
        if (vx > 0.012 && vx < 0.070 && vy < -0.064) {
          vy += 0.009 * Math.sin(((vx - 0.012) / 0.058) * Math.PI);
        }
        if (vx > 0.145) {
          const rt = (vx - 0.145) / 0.058;
          vy += 0.011 * rt * rt;
        }
        spAttr.setY(vi, vy);
      }
      soleG.computeVertexNormals();
      mp(ft, soleG, isBlue ? COL.pad : 0x241d18, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER, 0.74);
    }
    mp(ft, new THREE.SphereGeometry(0.058, 10, 6), colBoot, 0, MAT_LEATHER, 0.160, -ANKLE_H + 0.044, 0, 0, 0, 0, 1.16, 0.72, 0.95, MID_LEATHER);
    // Raised instep lacing tongue ridge
    mp(ft, chamferBox(0.112, 0.024, 0.046, 0.006), isBlue ? COL.pad : COL.tVest, 0, MAT_RUBBER, 0.088, -ANKLE_H + 0.078, 0, 0, 0, -0.34, 1, 1, 1, MID_CORDURA);
  }

  // ---- arms (muscular limbLathe upper/forearm, Velcro MOLLE sleeve panel / crimson armband, elastic cuff, sculpted glove + thumb!)
  for (const side of [0, 1]) {
    const ua = side ? B_UARM_R : B_UARM_L;
    const fa = side ? B_FARM_R : B_FARM_L;
    const sgn = side ? 1 : -1;
    // Deltoid shoulder cap blending into torso
    mp(ua, new THREE.SphereGeometry(0.084 * bulk, 12, 10), colFatigue, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1.0, 1.06, 0.96, MID_RIPSTOP, 0.92);
    limbLathe(L, ua, 0, -0.01, 0, 0, -UARM - 0.022, 0, [
      [0.0, 0.082 * bulk, 0.080 * bulk], [0.28, 0.078 * bulk, 0.076 * bulk],
      [0.58, 0.074 * bulk, 0.072 * bulk], [1.0, 0.060, 0.058],
    ], 16, colFatigue, MAT_FATIGUE, MID_RIPSTOP, 0.92);
    // CT: woven black MOLLE/Velcro upper-arm pocket + crisp azure IFF patch (straight from reference photo!)
    // T: wrapped crimson insurgent ID armband cloth tape!
    if (isBlue) {
      mp(ua, new THREE.CylinderGeometry(0.080 * bulk, 0.077 * bulk, 0.088, 16, 1, true), COL.ctVest, 0, MAT_ARMOR, 0, -0.125, 0, 0, 0, 0, 1, 1, 1, MID_CORDURA);
      mp(ua, chamferBox(0.068, 0.048, 0.016, 0.004), COL.ctAzure, 0, MAT_FATIGUE, 0.0, -0.122, sgn * 0.080 * bulk, 0, 0, 0, 1, 1, 1, MID_PATCH);
    } else {
      mp(ua, new THREE.CylinderGeometry(0.083 * bulk, 0.080 * bulk, 0.068, 16, 1, true), COL.tCrimsonBright, 0, MAT_FATIGUE, 0, -0.126, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      mp(ua, new THREE.TorusGeometry(0.082 * bulk, 0.005, 5, 16), COL.tCrimson, 0, MAT_FATIGUE, 0, -0.158, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_PATCH);
    }
    // Elbow crease & armored pad (CT both, T subtle cloth fold)
    mp(fa, new THREE.SphereGeometry(0.068, 12, 8), colFatigue, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1.06, 1.10, 1.0, MID_RIPSTOP, 0.86);
    if (isBlue) {
      mp(fa, chamferBox(0.040, 0.076, 0.080, 0.014, 1), COL.pad, 0, MAT_RUBBER, -0.028, -0.010, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    // Muscular forearm tapering to gathered elastic wrist cuff!
    limbLathe(L, fa, 0, 0.008, 0, 0, -FARM + 0.07, 0, [
      [0.0, 0.063, 0.060], [0.28, 0.065, 0.061], [0.72, 0.056, 0.054], [0.92, 0.058, 0.056], [1.0, 0.048, 0.046],
    ], 16, colFatigue, MAT_FATIGUE, MID_RIPSTOP, 0.90);
    // Elastic gathered wrist cuff ring + leather/Nomex glove gauntlet
    mp(fa, new THREE.TorusGeometry(0.051, 0.009, 6, 14), colFatigue, 0, MAT_FATIGUE, 0, -FARM + 0.082, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RIPSTOP, 0.78);
    limb(L, fa, 0, -FARM + 0.082, 0, 0, -FARM + 0.024, 0, 0.050, 0.050, colGlove, 14, MAT_LEATHER[0], MAT_LEATHER[1], true, MID_LEATHER, 0.88);
    if (side === 0 && isBlue) {
      // CT left-forearm Garmin Foretrex wrist GPS unit
      mp(fa, chamferBox(0.042, 0.054, 0.036, 0.007), COL.gunDark, 0, MAT_GUN, 0.018, -FARM + 0.095, -0.040, 0, 0, 0, 1, 1, 1, MID_POLYMER);
      mp(fa, chamferBox(0.026, 0.034, 0.008, 0.002), COL.opticTint, 0.25, MAT_OPTIC, 0.020, -FARM + 0.095, -0.057, 0, 0, 0, 1, 1, 1, MID_OPTIC);
    }
    // Sculpted hard-knuckle tactical glove (palm + knuckle ridge + curled finger mass + articulated thumb!)
    mp(fa, chamferBox(0.072, 0.082, 0.052, 0.016, 1), colGlove, 0, MAT_LEATHER, 0.004, -FARM - 0.006, 0, 0, 0, 0, 1, 1, 1, MID_LEATHER);
    mp(fa, chamferBox(0.038, 0.026, 0.056, 0.008, 1), COL.pad, 0, MAT_RUBBER, 0.024, -FARM + 0.014, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    mp(fa, chamferBox(0.044, 0.048, 0.028, 0.009, 1), colGlove, 0, MAT_LEATHER, 0.020, -FARM - 0.012, sgn * 0.034, 0, 0, -0.25, 1, 1, 1, MID_LEATHER);
  }

  // ---- role kit (carried by chest / upper arms / head — ZERO floating wing pauldrons! Clear in all stances!)
  if (role === 0) {
    // Breacher: low-profile curved ballistic neck collar (clears posed helmet in plant_ar_stand!), flush shoulder armor caps
    mp(B_CHEST, new THREE.CylinderGeometry(0.098, 0.116, 0.056, 18, 1, true), colRig, 0, MAT_ARMOR, 0.006, NECK_Y - 0.070, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.90);
    mp(B_CHEST, new THREE.TorusGeometry(0.098, 0.006, 6, 18), COL.pad, 0, MAT_RUBBER, 0.006, NECK_Y - 0.043, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RUBBER);
    if (backShield) {
      const rz = 0.24;
      const sx = -Math.sin(rz);
      const cy = Math.cos(rz);
      const bx = -0.242;
      const by = 0.176;
      // Place local shield-frame part (lx, ly, lz) rotated by rz around (bx, by, 0).
      // Apply local rx/ry/dr BEFORE the shield Z tilt so angled wings hinge in the shield plane!
      const bp = (geom, hex, mat, lx, ly, lz, rx = 0, ry = 0, dr = 0, mid = -1) => {
        if (rx !== 0) geom.rotateX(rx);
        if (ry !== 0) geom.rotateY(ry);
        if (dr !== 0) geom.rotateZ(dr);
        mp(B_CHEST, geom, hex, 0, mat, bx + cy * lx + sx * ly, by - sx * lx + cy * ly, lz, 0, 0, rz, 1, 1, 1, mid);
      };
      // Shared helper for oriented strap segment in chest space (BoxGeometry: 12 tris)
      const strap = (ax, ay, az, ex, ey, ez, thick, width, hex, mat, mid) => {
        const dx = ex - ax, dy = ey - ay, dz = ez - az;
        const len = Math.hypot(dx, dy, dz);
        _a.set(0, 1, 0);
        _b.set(dx, dy, dz).normalize();
        _q.setFromUnitVectors(_a, _b);
        _e.setFromQuaternion(_q);
        const g = new THREE.BoxGeometry(thick, len, width);
        mp(B_CHEST, g, hex, 0, mat, (ax + ex) * 0.5, (ay + ey) * 0.5, (az + ez) * 0.5, _e.x, _e.y, _e.z, 1, 1, 1, mid);
      };
      if (isBlue) {
        // CT curved stowed composite VANT/GIGN plate (watertight low-seg solidArc shells, recessed rear glazing)
        const rIn = 0.778, rOut = 0.810, aH = 0.28, aV = 0.135;
        const offX = -0.794; // shifts arc front face to lx ~ 0
        bp(solidArc(rIn, rOut, -0.24, 0.04, -aH, aH, 4).translate(offX, 0, 0), COL.shieldSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        bp(solidArc(rIn, rOut, 0.15, 0.24, -aH, aH, 4).translate(offX, 0, 0), COL.shieldSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        bp(solidArc(rIn, rOut, 0.04, 0.15, -aH, -aV, 1).translate(offX, 0, 0), COL.shieldSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        bp(solidArc(rIn, rOut, 0.04, 0.15, aV, aH, 1).translate(offX, 0, 0), COL.shieldSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        bp(new THREE.BoxGeometry(0.014, 0.114, 0.22), 0x2d3b46, MAT_OPTIC, -0.008, 0.095, 0, 0, 0, 0, MID_OPTIC);
        // Bright steel top lip (y >= 0.40, span_z >= 0.44 for top-down silhouette contract)
        bp(solidArc(rIn - 0.006, rOut + 0.008, 0.238, 0.268, -aH, aH, 4).translate(offX, 0, 0), COL.brightSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
        bp(solidArc(rIn - 0.004, rOut + 0.004, -0.260, -0.238, -aH, aH, 3).translate(offX, 0, 0), COL.pad, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
        bp(new THREE.BoxGeometry(0.012, 0.040, 0.30), 0x1f6aa0, MAT_FATIGUE, -0.022, 0.195, 0, 0, 0, 0, MID_PATCH);
      } else {
        // T stowed 3-panel welded steel plate (flat center + +/-22 deg wings swept toward -lx handle side, matching deployed T & stowed CT)
        const wingAng = 22 * Math.PI / 180;
        const wingLen = 0.106;
        const wLx = -(wingLen * 0.5) * Math.sin(wingAng) + 0.002;
        const wLz = 0.130 + (wingLen * 0.5) * Math.cos(wingAng);
        bp(new THREE.BoxGeometry(0.028, 0.28, 0.27), COL.tAltyn, MAT_ALTYN, 0, -0.10, 0, 0, 0, 0, MID_TITANIUM);
        bp(new THREE.BoxGeometry(0.028, 0.09, 0.27), COL.tAltyn, MAT_ALTYN, 0, 0.195, 0, 0, 0, 0, MID_TITANIUM);
        for (const sz of [-1, 1]) {
          bp(new THREE.BoxGeometry(0.028, 0.11, 0.042), COL.tAltyn, MAT_ALTYN, 0, 0.095, sz * 0.114, 0, 0, 0, MID_TITANIUM);
          bp(new THREE.BoxGeometry(0.026, 0.48, wingLen), COL.tAltyn, MAT_ALTYN, wLx, 0.0, sz * wLz, 0, -sz * wingAng, 0, MID_TITANIUM);
          bp(new THREE.BoxGeometry(0.038, 0.032, wingLen + 0.010), COL.brightSteel, MAT_STEEL, wLx, 0.252, sz * wLz, 0, -sz * wingAng, 0, MID_STEEL);
        }
        bp(new THREE.BoxGeometry(0.012, 0.112, 0.196), 0x2a333b, MAT_OPTIC, -0.004, 0.095, 0, 0, 0, 0, MID_OPTIC);
        bp(new THREE.CylinderGeometry(0.007, 0.007, 0.116, 6), COL.steel, MAT_STEEL, -0.016, 0.095, 0, 0, 0, 0, MID_STEEL);
        bp(new THREE.BoxGeometry(0.040, 0.032, 0.274), COL.brightSteel, MAT_STEEL, 0, 0.252, 0, 0, 0, 0, MID_STEEL);
        bp(new THREE.BoxGeometry(0.008, 0.036, 0.19), 0x7b2029, MAT_FATIGUE, -0.017, 0.195, -0.02, 0, 0, 0, MID_CANVAS);
      }
      // Shared rear carry handle + mounting brackets + foam pad (outward-facing -lx so readable behind back)
      bp(new THREE.CylinderGeometry(0.010, 0.010, 0.14, 6), COL.gloves, MAT_RUBBER, -0.056, 0.01, 0, Math.PI / 2, 0, 0, MID_RUBBER);
      for (const sz of [-1, 1]) {
        bp(new THREE.BoxGeometry(0.042, 0.018, 0.018), COL.gunDark, MAT_GUN, -0.036, 0.01, sz * 0.06, 0, 0, 0, MID_GUNMETAL);
      }
      bp(new THREE.BoxGeometry(0.024, 0.13, 0.11), COL.pad, MAT_RUBBER, -0.032, -0.14, 0, 0, 0, 0, MID_RUBBER);
      // Retention harness: twin over-shoulder straps (strictly below y=0.355 for head clearance), waist straps & steel buckles
      const sCol = isBlue ? COL.pad : COL.tBoot;
      const sMat = isBlue ? MAT_ARMOR : MAT_LEATHER;
      const sMid = isBlue ? MID_CORDURA : MID_CANVAS;
      // Molded padded carrier cradle locking stowed shield flush against rear SAPI plate
      mp(B_CHEST, chamferBox(0.056, 0.20, 0.20, 0.010), sCol, 0, sMat, -0.200, 0.170, 0, 0, 0, 0, 1, 1, 1, sMid, 0.86);
      for (const sz of [-1, 1]) {
        strap(-0.070, 0.308, sz * 0.108, bx + cy * 0.01 + sx * 0.15, by - sx * 0.01 + cy * 0.15, sz * 0.145, 0.014, 0.036, sCol, sMat, sMid);
        mp(B_CHEST, new THREE.BoxGeometry(0.022, 0.032, 0.042), COL.steel, 0, MAT_STEEL, -0.252, 0.312, sz * 0.145, 0, 0, 0.18, 1, 1, 1, MID_STEEL);
        strap(-0.055, 0.068, sz * 0.180 * bulk, bx + cy * 0.01 + sx * -0.10, by - sx * 0.01 + cy * -0.10, sz * 0.152, 0.014, 0.032, sCol, sMat, sMid);
        mp(B_CHEST, new THREE.BoxGeometry(0.024, 0.026, 0.038), COL.steel, 0, MAT_STEEL, -0.186, 0.058, sz * 0.164, 0, 0, 0, 1, 1, 1, MID_STEEL);
      }
      // Center chest tie-down webbing inside shield gap
      bp(new THREE.BoxGeometry(0.016, 0.028, 0.295), sCol, sMat, 0.024, 0.14, 0, 0, 0, 0, sMid);
    } else {
      // Compact stowed Halligan tucked behind rear plate (no T-bar spike above right shoulder when shield is drawn!)
      limb(L, B_CHEST, -0.186, 0.02, -0.105, -0.214, 0.24, 0.125, 0.013, 0.013, COL.steel, 10, MAT_STEEL[0], MAT_STEEL[1], true, MID_STEEL);
      limb(L, B_CHEST, -0.194, 0.09, -0.03, -0.208, 0.19, 0.06, 0.019, 0.019, COL.gunDark, 10, MAT_STEEL[0], MAT_STEEL[1], true, MID_GUNMETAL);
      mp(B_CHEST, chamferBox(0.038, 0.038, 0.096, 0.007), COL.steel, 0, MAT_STEEL, -0.216, 0.236, 0.125, 0.55, 0, 0, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, chamferBox(0.034, 0.064, 0.044, 0.006), COL.steel, 0, MAT_STEEL, -0.190, 0.02, -0.105, 0.55, 0, 0, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, chamferBox(0.074, 0.112, 0.152, 0.012), colPouch, 0, MAT_ARMOR, -0.198, 0.06, 0.075, 0, 0, 0, 1, 1, 1, rigMid);
      mp(B_CHEST, chamferBox(0.018, 0.034, 0.044, 0.004), COL.steel, 0, MAT_STEEL, -0.236, 0.075, 0.075, 0, 0, 0, 1, 1, 1, MID_STEEL);
    }
    // Chest 12ga shell placard (red shells + brass bases!)
    for (let k = -2; k <= 2; k++) {
      const z = k * 0.044;
      mp(B_CHEST, new THREE.CylinderGeometry(0.017, 0.017, 0.048, 12, 1, false), COL.shellRed, 0, MAT_FDE, 0.196, 0.198, z, 0, 0, 0, 1, 1, 1, MID_POLYMER);
      mp(B_CHEST, new THREE.CylinderGeometry(0.0185, 0.0185, 0.018, 12, 1, false), COL.brass, 0, MAT_STEEL, 0.196, 0.229, z, 0, 0, 0, 1, 1, 1, MID_STEEL);
    }
    // Curved ballistic shin greaves
    for (const side of [0, 1]) {
      const sh = side ? B_SHIN_R : B_SHIN_L;
      mp(sh, new THREE.CylinderGeometry(0.088, 0.076, 0.21, 14, 1, true, Math.PI * 0.5 - 0.95, 1.9), colRig, 0, MAT_ARMOR, 0.008, -0.195, 0, 0, 0, 0, 1, 1, 1, rigMid);
      mp(sh, chamferBox(0.022, 0.19, 0.024, 0.005), COL.gunDark, 0, MAT_GUN, 0.088, -0.195, 0, 0, 0, 0.04, 1, 1, 1, MID_GUNMETAL);
      mp(sh, new THREE.CylinderGeometry(0.078, 0.078, 0.024, 14, 1, true), COL.pad, 0, MAT_RUBBER, 0, -0.205, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    // Snug trapezius yoke on B_CHEST (preserves br > sm + 0.10 span) + arm-parented outer deltoid cap (zero shelf gap when aiming!)
    for (const sz of [-1, 1]) {
      mp(B_CHEST, new THREE.SphereGeometry(0.102, 12, 7, 0, TAU, 0, Math.PI * 0.54), colRig, 0, MAT_ARMOR, -0.006, SHOULDER_Y + 0.010, sz * 0.214, sz * 0.30, 0, 0, 1.12, 0.64, 1.08, rigMid, 0.96);
      mp(B_CHEST, chamferBox(0.086, 0.008, 0.068, 0.003), teamAccent, 0, MAT_FATIGUE, -0.006, SHOULDER_Y + 0.066, sz * 0.222, sz * 0.30, 0, 0, 1, 1, 1, MID_PATCH);
      // Arm-borne deltoid cap + lower curved brassard hugging sleeve flush across arm swings
      const ua = sz > 0 ? B_UARM_R : B_UARM_L;
      const startAng = sz > 0 ? -0.92 : Math.PI - 0.92;
      mp(ua, new THREE.SphereGeometry(0.094 * bulk, 12, 6, 0, TAU, 0, Math.PI * 0.55), colRig, 0, MAT_ARMOR, 0, 0.014, sz * 0.012, sz * 0.34, 0, 0, 1.08, 0.68, 1.05, rigMid, 0.95);
      mp(ua, new THREE.CylinderGeometry(0.093 * bulk, 0.088 * bulk, 0.130, 14, 1, true, startAng, 1.84), colRig, 0, MAT_ARMOR, 0, -0.056, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.96);
      mp(ua, new THREE.TorusGeometry(0.086 * bulk, 0.007, 6, 14), COL.pad, 0, MAT_RUBBER, 0, -0.118, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    // Lower-right breaching C4 charge + retention strap/buckle + amber det-cap
    mp(B_CHEST, chamferBox(0.070, 0.074, 0.096, 0.012), COL.fde, 0, MAT_FDE, 0.125, 0.065, 0.175 * bulk, 0, -0.35, 0, 1, 1, 1, MID_POLYMER);
    mp(B_CHEST, new THREE.BoxGeometry(0.074, 0.016, 0.106), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.122, 0.065, 0.172 * bulk, 0, -0.35, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_CANVAS, 0.84);
    mp(B_CHEST, new THREE.BoxGeometry(0.016, 0.024, 0.020), COL.steel, 0, MAT_STEEL, 0.156, 0.065, 0.186 * bulk, 0, -0.35, 0, 1, 1, 1, MID_STEEL);
    mp(B_CHEST, chamferBox(0.022, 0.022, 0.030, 0.005), PALETTE.objective, 0.25, MAT_OPTIC, 0.152, 0.095, 0.195 * bulk, 0, -0.35, 0, 1, 1, 1, MID_OPTIC);
    if (helmet) {
      const bz = isBlue ? 0.168 : 0.172;
      const by = HEAD_C + 0.124;
      const bRx = -0.48; // flush to dome slope (zero gap above ARC rail!)
      mp(B_HEAD, chamferBox(0.036, 0.024, 0.032, 0.005), COL.gunDark, 0, MAT_GUN, 0.045, by, bz, bRx, 0, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_HEAD, chamferBox(0.024, 0.018, 0.020, 0.004), PALETTE.objective, 0.35, MAT_OPTIC, 0.045, by + 0.007, bz + 0.014, bRx, 0, 0, 1, 1, 1, MID_OPTIC);
    }
  } else if (role === 1) {
    // Smoker: 3 chest M18 canisters seated in elastic retention loops w/ striker spoons & safety pull rings
    const m18Zs = [-0.105, -0.036, 0.033];
    for (let k = 0; k < 3; k++) {
      const z = m18Zs[k];
      mp(B_CHEST, new THREE.CylinderGeometry(0.028, 0.028, 0.098, 12), isBlue ? COL.canister : 0x464a3e, 0, MAT_GUN, 0.190, 0.205, z, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_CHEST, new THREE.CylinderGeometry(0.0305, 0.0305, 0.020, 12, 1, true), teamAccent, 0, MAT_FATIGUE, 0.190, 0.198, z, 0, 0, 0, 1, 1, 1, MID_PATCH);
      mp(B_CHEST, new THREE.CylinderGeometry(0.0315, 0.0315, 0.016, 12, 1, true), COL.gunDark, 0, MAT_GUN, 0.190, 0.244, z, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_CHEST, new THREE.BoxGeometry(0.044, 0.024, 0.064), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.184, 0.196, z, 0, 0, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_CANVAS, 0.85);
      mp(B_CHEST, new THREE.BoxGeometry(0.008, 0.066, 0.014), COL.steel, 0, MAT_STEEL, 0.219, 0.220, z + 0.010, 0, 0, 0.08, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, new THREE.TorusGeometry(0.010, 0.0022, 4, 8), COL.brass, 0, MAT_STEEL, 0.196, 0.258, z - 0.022, 0, Math.PI / 2, 0, 1, 1, 1, MID_STEEL);
    }
    const tankRz = 0.28;
    const tSx = -Math.sin(tankRz);
    const tCy = Math.cos(tankRz);
    const tx = -0.228;
    const ty = 0.242;
    const tz = 0.148;
    for (const sz of [-1, 1]) {
      mp(B_CHEST, new THREE.CapsuleGeometry(0.068, 0.22, 4, 12), isBlue ? 0x3c434d : 0x3e4437, 0, MAT_GUN, tx, ty, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_GUNMETAL);
      // Protective rubber neck skirt seated flush on tank dome shoulder + machined pewter valve collar embedded into dome apex
      mp(B_CHEST, new THREE.CylinderGeometry(0.056, 0.065, 0.022, 12, 1, true), COL.gunDark, 0, MAT_RUBBER, tx + tSx * 0.146, ty + tCy * 0.146, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_RUBBER);
      mp(B_CHEST, new THREE.CylinderGeometry(0.026, 0.036, 0.030, 12), 0x7c848c, 0, MAT_STEEL, tx + tSx * 0.180, ty + tCy * 0.180, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, new THREE.CylinderGeometry(0.073, 0.073, 0.056, 12, 1, true), teamAccent, 0, MAT_FATIGUE, tx + tSx * 0.06, ty + tCy * 0.06, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_PATCH);
      mp(B_CHEST, new THREE.CylinderGeometry(0.074, 0.074, 0.024, 12, 1, true), COL.gunDark, 0, MAT_RUBBER, tx - tSx * 0.08, ty - tCy * 0.08, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_RUBBER);
      mp(B_CHEST, new THREE.CylinderGeometry(0.018, 0.022, 0.026, 10), COL.brass, 0, MAT_STEEL, tx + tSx * 0.204, ty + tCy * 0.204, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_STEEL);
      // Curved feed hose looped tightly over outer shoulder ridge into chest plate / M18 rig manifold (preserves sm >= sc + 0.05 span!)
      mp(B_CHEST, tubeArc([
        [tx + tSx * 0.206, ty + tCy * 0.206, sz * tz],
        [-0.145, 0.348, sz * 0.236],
        [0.025, 0.308, sz * 0.230],
        [0.148, 0.252, sz * 0.128],
        [0.168, 0.212, sz * 0.068],
      ], 0.012, 12, 5), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    mp(B_CHEST, chamferBox(0.048, 0.038, 0.296, 0.008), COL.gunDark, 0, MAT_GUN, -0.224, 0.235, 0, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
    mp(B_CHEST, new THREE.CylinderGeometry(0.026, 0.026, 0.024, 10), COL.brass, 0, MAT_STEEL, -0.224, 0.262, 0, 0, 0, 0, 1, 1, 1, MID_STEEL);
    // CBRN gas mask respirator (CT Avon FM53 twin cheek canisters vs T Soviet GP-5 snout + side olive canister & corrugated hose!)
    mp(B_HEAD, chamferBox(0.072, 0.066, 0.090, 0.016), COL.pad, 0, MAT_RUBBER, 0.146, HEAD_C - 0.068, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    mp(B_HEAD, new THREE.CylinderGeometry(0.022, 0.022, 0.016, 12), isBlue ? COL.steel : COL.brass, 0, MAT_STEEL, 0.186, HEAD_C - 0.072, 0, 0, 0, Math.PI / 2, 1, 1, 1, MID_STEEL);
    if (isBlue) {
      for (const sz of [-1, 1]) {
        mp(B_HEAD, new THREE.CylinderGeometry(0.035, 0.037, 0.056, 14), COL.pad, 0, MAT_RUBBER, 0.125, HEAD_C - 0.075, sz * 0.082, 0, -sz * 0.55, -0.35, 1, 1, 1, MID_RUBBER);
        mp(B_HEAD, new THREE.CylinderGeometry(0.038, 0.039, 0.014, 14, 1, true), COL.ctAzure, 0, MAT_FATIGUE, 0.125, HEAD_C - 0.075, sz * 0.082, 0, -sz * 0.55, -0.35, 1, 1, 1, MID_PATCH);
      }
    } else {
      // Vintage Soviet olive filter canister tucked snugly under jawline + corrugated breathing hose
      mp(B_HEAD, new THREE.CylinderGeometry(0.037, 0.037, 0.072, 16), 0x4b533b, 0, MAT_ALTYN, 0.134, HEAD_C - 0.086, -0.068, 0.22, 0.42, -0.36, 1, 1, 1, MID_TITANIUM);
      mp(B_HEAD, new THREE.CylinderGeometry(0.039, 0.039, 0.014, 16, 1, true), COL.tCrimsonBright, 0, MAT_FATIGUE, 0.134, HEAD_C - 0.086, -0.068, 0.22, 0.42, -0.36, 1, 1, 1, MID_PATCH);
      mp(B_HEAD, tubeArc([
        [0.140, HEAD_C - 0.088, -0.024],
        [0.135, HEAD_C - 0.114, -0.046],
        [0.131, HEAD_C - 0.104, -0.066],
      ], 0.013, 10, 6), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    }
  } else {
    // Scout: draped hood-mantle (burlap/shemagh on T!), low-profile recon pack, curved hydration hose, VHF blade antenna
    const mantleCol = isBlue ? COL.scoutDrab : COL.tScoutBurlap;
    const mantleMid = isBlue ? MID_RIPSTOP : MID_CANVAS;
    mp(B_CHEST, new THREE.CylinderGeometry(0.114, 0.134, 0.074, 16, 1, true), mantleCol, 0, MAT_FATIGUE, -0.012, NECK_Y - 0.04, 0, 0, 0, 0, 1, 1, 1, mantleMid);
    mp(B_CHEST, new THREE.CylinderGeometry(0.136, 0.228, 0.138, 16, 1, true, Math.PI * 0.5 + 0.42, TAU - 0.84), mantleCol, 0, MAT_FATIGUE, -0.015, NECK_Y - 0.058, 0, 0, 0, 0, 0.92, 1, 1.16, mantleMid);
    mp(B_CHEST, new THREE.CylinderGeometry(0.136, 0.178, 0.088, 16, 1, true, Math.PI * 0.5 + 0.68, TAU - 1.36), mantleCol, 0, MAT_FATIGUE, -0.018, NECK_Y - 0.068, 0, 0, 0, 0, 0.90, 1, 0.98, mantleMid);
    for (const sz of [-1, 1]) {
      mp(B_CHEST, chamferBox(0.148, 0.028, 0.068, 0.010), mantleCol, 0, MAT_FATIGUE, -0.012, SHOULDER_Y + 0.044, sz * 0.168, sz * 0.34, 0, -0.06, 1, 1, 1, mantleMid);
      mp(B_CHEST, chamferBox(0.092, 0.010, 0.058, 0.003), teamHex, 0, MAT_FATIGUE, -0.015, SHOULDER_Y + 0.056, sz * 0.180, sz * 0.34, 0, -0.06, 1, 1, 1, MID_PATCH);
    }
    for (const side of [0, 1]) {
      const ua = side ? B_UARM_R : B_UARM_L;
      const sgn = side ? 1 : -1;
      mp(ua, new THREE.CylinderGeometry(0.084 * bulk, 0.088 * bulk, 0.048, 12, 1, true), mantleCol, 0, MAT_FATIGUE, 0, -0.065, 0, 0, 0, 0, 1, 1, 1, mantleMid);
      mp(ua, chamferBox(0.054, 0.074, 0.026, 0.006), colFatigue, 0, MAT_FATIGUE, -0.032, -0.095, sgn * 0.074, sgn * 0.25, 0, 0.2, 1, 1, 1, MID_RIPSTOP);
    }
    mp(B_CHEST, chamferBox(0.116, 0.248, 0.252, 0.018, 1), colRig, 0, MAT_ARMOR, -0.19, 0.165, 0, 0, 0, 0, 1, 1, 1, rigMid);
    mp(B_CHEST, chamferBox(0.048, 0.112, 0.194, 0.012), colPouch, 0, MAT_ARMOR, -0.255, 0.11, 0, 0, 0, 0, 1, 1, 1, rigMid);
    mp(B_CHEST, chamferBox(0.124, 0.050, 0.258, 0.010), teamAccent, 0, MAT_FATIGUE, -0.19, 0.256, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
    mp(B_CHEST, chamferBox(0.056, 0.054, 0.088, 0.010), COL.gunDark, 0, MAT_GUN, -0.228, 0.255, 0.085, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
    mp(B_CHEST, new THREE.CylinderGeometry(0.016, 0.016, 0.016, 12), teamAccent, 0.28, MAT_OPTIC, -0.258, 0.255, 0.085, 0, 0, Math.PI / 2, 1, 1, 1, MID_OPTIC);
    mp(B_CHEST, tubeArc([
      [-0.18, 0.28, 0.095], [-0.05, 0.34, 0.115], [0.06, 0.33, 0.115], [0.175, 0.22, 0.105],
    ], 0.012, 12, 6), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    mp(B_CHEST, new THREE.CylinderGeometry(0.046, 0.046, 0.26, 14, 1, false), mantleCol, 0, MAT_FATIGUE, -0.21, 0.025, 0, Math.PI / 2, 0, 0, 1, 1, 1, mantleMid);
    // Flexible bowed matte-black whip antenna + spring collar + machined steel loading-coil sleeve + micro IFF tip collar
    mp(B_CHEST, new THREE.CylinderGeometry(0.022, 0.028, 0.048, 10), COL.gunDark, 0, MAT_GUN, -0.236, 0.295, -0.118, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
    mp(B_CHEST, new THREE.CylinderGeometry(0.015, 0.019, 0.034, 8), COL.steel, 0, MAT_STEEL, -0.242, 0.328, -0.122, 0.08, 0, 0.18, 1, 1, 1, MID_STEEL);
    limb(L, B_CHEST, -0.244, 0.335, -0.123, -0.305, 0.525, -0.160, 0.012, 0.010, COL.gunDark, 10, MAT_RUBBER[0], MAT_RUBBER[1], true, MID_RUBBER);
    // Machined steel loading-coil sleeve (y=0.52..0.58, non-glowing linearLum=0.181 > 0.15 for top-down mast read!)
    limb(L, B_CHEST, -0.305, 0.520, -0.160, -0.326, 0.582, -0.172, 0.017, 0.017, 0x6e7782, 12, MAT_STEEL[0], MAT_STEEL[1], true, MID_STEEL);
    limb(L, B_CHEST, -0.326, 0.578, -0.172, -0.398, 0.870, -0.212, 0.0095, 0.006, COL.gunDark, 10, MAT_RUBBER[0], MAT_RUBBER[1], true, MID_RUBBER);
    const tipBeacon = isBlue ? 0x2b8ec9 : 0xd14a56;
    mp(B_CHEST, new THREE.CylinderGeometry(0.0065, 0.0085, 0.028, 8), tipBeacon, 0.22, MAT_OPTIC, -0.400, 0.876, -0.213, -0.14, 0, 0.24, 1, 1, 1, MID_OPTIC);
    mp(B_CHEST, new THREE.SphereGeometry(0.0075, 8, 6), COL.gunDark, 0, MAT_RUBBER, -0.404, 0.892, -0.215, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    if (helmet) {
      // Helmet-mounted tactical camera/lamp + rail bracket (tangent-flush on dome, never floats on bare skull!)
      const camX = isBlue ? 0.088 : 0.082;
      const camY = HEAD_C + (isBlue ? 0.082 : 0.086);
      const camZ = isBlue ? 0.166 : 0.156;
      const camYaw = -0.44;
      mp(B_HEAD, chamferBox(0.080, 0.044, 0.044, 0.008), COL.gunDark, 0, MAT_GUN, camX, camY, camZ, 0, camYaw, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_HEAD, new THREE.CylinderGeometry(0.015, 0.015, 0.018, 12), COL.opticTint, 0.22, MAT_OPTIC,
        camX + Math.cos(camYaw) * 0.042, camY, camZ - Math.sin(camYaw) * 0.042, 0, camYaw, -Math.PI / 2, 1, 1, 1, MID_OPTIC);
      mp(B_HEAD, new THREE.BoxGeometry(0.046, 0.024, 0.020), COL.gunDark, 0, MAT_GUN, camX - 0.010, camY - 0.012, camZ - 0.020, 0, camYaw, 0, 1, 1, 1, MID_GUNMETAL);
    }
    if (helmet && isBlue) {
      mp(B_HEAD, new THREE.CylinderGeometry(0.196, 0.184, 0.082, 14, 1, true, Math.PI * 0.5 + 0.78, TAU - 1.56), mantleCol, 0, MAT_FATIGUE, -0.006, HEAD_C + 0.004, 0, 0, 0, 0, 1.06, 1.0, 1.01, mantleMid);
    }
  }
  return bake(L, true);
}

// Weapons: grip at origin, barrel/blade along +X, butt at about x = -0.24 for rifles.
// Faction-authentic real-world silhouettes (zero extra draw calls!):
//   CT (team 1): Benelli M4, HK416/MCX, SR-25/HK417, Glock 19/P226, Tactical Tanto
//   T  (team 0): Walnut M870, AK-74M/AKS-74U, SVD Dragunov, Blued Makarov/CZ-75, Bowie Knife
//   team === -1 produces a neutral dropped-weapon variant.
function buildWeaponGeometry(w, team, includeMag = true, includeBolt = true, includeSlide = true) {
  const L = [];
  const isCT = team === 1;
  const isT = team === 0;
  const lensCol = isT ? 0x1e241d : COL.opticTint;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  if (w < 3) {
    // Ergonomic pistol grip + beveled trigger guard
    P(extrudeXY([[-0.030, 0.015], [0.020, 0.015], [0.002, -0.102], [-0.044, -0.095]], 0.042, 0.006, 1), isT ? COL.bakelite : COL.gunPoly, 0, isT ? MAT_WOOD : MAT_GUN_POLY, -0.004, 0, 0, 0, 0, 0, isT ? MID_WOOD : MID_RUBBER);
    P(chamferBox(0.066, 0.015, 0.030, 0.003), COL.gunPark, 0, MAT_GUN_PARK, 0.044, -0.038, 0, 0, 0, 0, MID_GUNMETAL);
  }
  if (w === 0) {
    // SG: CT Benelli M4 parkerized charcoal tactical vs T oiled-walnut classic M870/trench pump shotgun
    const stockCol = isCT ? COL.gunPoly : COL.wood;
    const stockMid = isCT ? MID_POLYMER : MID_WOOD;
    const stockMat = isCT ? MAT_GUN_POLY : MAT_WOOD;
    const pumpCol = isCT ? COL.gunRubber : COL.wood;
    const pumpDark = isCT ? COL.gunPark : COL.woodDark;
    const pumpMid = isCT ? MID_RUBBER : MID_WOOD;
    P(chamferBox(0.305, 0.112, 0.094, 0.010), COL.gunPark, 0, MAT_GUN_PARK, 0.070, 0.036, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.282, 0.026, 0.070, 0.005), COL.gunAnod, 0, MAT_GUN_ANOD, 0.070, 0.096, 0, 0, 0, 0, MID_GUNMETAL);
    // Brushed bolt carrier / ejection port
    P(chamferBox(0.088, 0.034, 0.016, 0.004), COL.steel, 0, MAT_STEEL, 0.090, 0.056, 0.050, 0, 0, 0, MID_STEEL);
    P(chamferBox(0.110, 0.014, 0.054, 0.003), COL.steel, 0, MAT_STEEL, 0.085, -0.020, 0, 0, 0, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.036, 0.038, 0.48, 14, 1, true), COL.steel, 0, MAT_STEEL, 0.44, 0.062, 0, 0, 0, -Math.PI / 2, MID_STEEL);
    // Heat shield: EXACT pinned 32-tri / 34-vert sleeve along barrel around y=0.062 (do not change segs/radius!)
    P(new THREE.CylinderGeometry(0.046, 0.046, 0.32, 16, 1, true, -Math.PI * 0.65, Math.PI * 1.3), COL.gunPark, 0, MAT_GUN_PARK, 0.385, 0.062, 0, -Math.PI / 2, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.043, 0.043, 0.054, 12, 1, true), COL.steel, 0, MAT_STEEL, 0.695, 0.062, 0, 0, 0, -Math.PI / 2, MID_STEEL);
    P(new THREE.TorusGeometry(0.037, 0.0065, 6, 14), COL.steel, 0, MAT_STEEL, 0.720, 0.062, 0, 0, Math.PI / 2, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.031, 0.031, 0.008, 12), COL.linerDark, 0, MAT_RUBBER, 0.713, 0.062, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
    P(new THREE.CylinderGeometry(0.028, 0.028, 0.40, 12, 1, true), COL.gunPark, 0, MAT_GUN_PARK, 0.40, -0.008, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.031, 0.029, 0.022, 12), COL.gunPark, 0, MAT_GUN_PARK, 0.604, -0.008, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(chamferBox(0.032, 0.098, 0.066, 0.006), COL.gunAnod, 0, MAT_GUN_ANOD, 0.56, 0.026, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.022, 0.022, 0.034, 0.004), COL.steel, 0, MAT_STEEL, 0.56, -0.032, 0, 0, 0, 0, MID_STEEL);
    P(chamferBox(0.38, 0.016, 0.036, 0.003), COL.steel, 0, MAT_STEEL, 0.42, 0.104, 0, 0, 0, 0, MID_STEEL);
    // Ribbed pump forend (matte charcoal polymer Benelli CT vs warm oiled-walnut M870 T!)
    if (includeMag) {
      P(new THREE.CylinderGeometry(0.049, 0.049, 0.180, 14), pumpCol, 0, stockMat, 0.340, -0.012, 0, 0, 0, -Math.PI / 2, pumpMid);
      for (let k = -2; k <= 2; k++) {
        P(new THREE.CylinderGeometry(0.054, 0.054, 0.015, 14), pumpDark, 0, stockMat, 0.340 + k * 0.029, -0.012, 0, 0, 0, -Math.PI / 2, pumpMid);
      }
    }
    // Weaponlight tucked flush into mag tube and barrel clamp (zero floating gap, 0 extra tris)
    P(new THREE.CylinderGeometry(0.018, 0.018, 0.092, 10, 1, false), COL.gunPark, 0, MAT_GUN_PARK, 0.53, -0.038, 0.030, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.014, 0.014, 0.010, 10), 0xd8d0c0, 0.15, MAT_OPTIC, 0.578, -0.038, 0.030, 0, 0, -Math.PI / 2, MID_OPTIC);
    // Buttstock (CT Benelli M4 collapsible w/ cheek comb vs T curved walnut stock)
    P(chamferBox(0.028, 0.112, 0.088, 0.006), COL.steel, 0, MAT_STEEL, -0.056, 0.026, 0, 0, 0, 0, MID_STEEL);
    if (isCT) {
      P(new THREE.CylinderGeometry(0.022, 0.022, 0.16, 10, 1, true), COL.gunAnod, 0, MAT_GUN_ANOD, -0.14, 0.042, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(chamferBox(0.112, 0.088, 0.068, 0.010), COL.gunPoly, 0, MAT_GUN_POLY, -0.20, 0.020, 0, 0, 0, 0, MID_POLYMER);
    } else {
      P(extrudeXY([
        [-0.064, 0.066], [-0.064, -0.020], [-0.236, -0.064], [-0.236, 0.052], [-0.125, 0.048],
      ], 0.072, 0.012, 1), stockCol, 0, stockMat, 0, 0, 0, 0, 0, 0, stockMid);
    }
    P(chamferBox(0.032, 0.124, 0.078, 0.008), COL.gunRubber, 0, MAT_RUBBER, -0.246, -0.006, 0, 0, 0, 0, MID_RUBBER);
    // Aimpoint micro-dot (CT only — zero Frankenstein walnut+Aimpoint!) w/ dark anti-reflective glass lens + 4 12ga side-saddle shells
    if (isCT) {
      P(chamferBox(0.056, 0.034, 0.042, 0.006), COL.gunPark, 0, MAT_GUN_PARK, 0.05, 0.125, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.012, 0.022, 0.028, 0.002), lensCol, 0.04, MAT_OPTIC, 0.078, 0.128, 0, 0, 0, 0, MID_OPTIC);
    }
    for (let k = 0; k < 4; k++) {
      const sx = -0.01 + k * 0.048;
      P(new THREE.CylinderGeometry(0.015, 0.015, 0.054, 10, 1, false), COL.shellRed, 0, MAT_FDE, sx, 0.038, 0.056, 0, 0, 0, MID_POLYMER);
      P(new THREE.CylinderGeometry(0.016, 0.016, 0.018, 10, 1, false), COL.brass, 0, MAT_STEEL, sx, 0.070, 0.056, 0, 0, 0, MID_STEEL);
    }
    P(new THREE.SphereGeometry(0.012, 8, 6), COL.brass, 0.08, MAT_STEEL, 0.65, 0.108, 0, 0, 0, 0, MID_STEEL);
  } else if (w === 1) {
    if (isT) {
      // T: Authentic AK-74M / AKS-74U insurgent carbine (ribbed stamped receiver, dust-cover ribs, side dovetail, molded bakelite mag ribs, folding stock)
      P(chamferBox(0.350, 0.086, 0.074, 0.009), COL.gunPark, 0, MAT_GUN_PARK, 0.082, 0.046, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.310, 0.034, 0.068, 0.007), COL.gunAnod, 0, MAT_GUN_ANOD, 0.074, 0.084, 0, 0, 0, 0, MID_GUNMETAL);
      // Stamped dust-cover top ribs & left-side optics dovetail mounting rail
      for (const rxOff of [-0.018, 0.056, 0.130]) {
        P(chamferBox(0.020, 0.010, 0.056, 0.002), COL.gunPark, 0, MAT_GUN_PARK, rxOff, 0.102, 0, 0, 0, 0, MID_GUNMETAL);
      }
      P(chamferBox(0.112, 0.026, 0.014, 0.002), COL.gunAnod, 0, MAT_STEEL, 0.052, 0.052, -0.040, 0, 0, 0, MID_STEEL);
      // Side charging handle (baked only on static/dropped/clatter AK; animated boltMesh on rigged AK)
      if (includeBolt) {
        P(chamferBox(0.036, 0.018, 0.034, 0.004), COL.steel, 0, MAT_STEEL, 0.145, 0.068, 0.048, 0, 0, 0, MID_STEEL);
        P(new THREE.BoxGeometry(0.072, 0.022, 0.008), COL.gunAnod, 0, MAT_STEEL, 0.125, 0.068, 0.037, 0, 0, 0, MID_STEEL);
      }
      // Trigger-guard front vertical strut + trigger shoe (seals floating bar into receiver)
      P(new THREE.BoxGeometry(0.012, 0.052, 0.024), COL.gunPark, 0, MAT_GUN_PARK, 0.076, -0.014, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.009, 0.028, 0.010), COL.steel, 0, MAT_STEEL, 0.046, -0.020, 0, 0, 0, -0.20, MID_STEEL);
      P(chamferBox(0.064, 0.030, 0.046, 0.005), COL.gunPark, 0, MAT_GUN_PARK, 0.236, 0.102, 0, 0, 0, 0, MID_GUNMETAL);
      // Oiled-walnut upper & lower ribbed AK handguard + sealed gas-tube seam, retainer cap & exposed gas tube
      P(chamferBox(0.244, 0.062, 0.070, 0.009), COL.wood, 0, MAT_WOOD, 0.375, 0.035, 0, 0, 0, 0, MID_WOOD);
      P(chamferBox(0.208, 0.042, 0.056, 0.007), COL.woodDark, 0, MAT_WOOD, 0.361, 0.081, 0, 0, 0, 0, MID_WOOD);
      P(chamferBox(0.218, 0.016, 0.060, 0.002), COL.gunPark, 0, MAT_GUN_PARK, 0.366, 0.063, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.018, 0.074, 0.064, 0.003), COL.gunPark, 0, MAT_GUN_PARK, 0.472, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.015, 0.015, 0.098, 8), COL.gunPark, 0, MAT_GUN_PARK, 0.514, 0.082, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      // Barrel + front gas block + hooded AK front sight ears + iconic slant brake!
      P(new THREE.CylinderGeometry(0.021, 0.022, 0.28, 12, 1, true), COL.steel, 0, MAT_STEEL, 0.610, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(chamferBox(0.042, 0.062, 0.036, 0.005), COL.gunPark, 0, MAT_GUN_PARK, 0.560, 0.072, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.034, 0.076, 0.028, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.695, 0.082, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.028, 0.026, 0.068, 12), COL.gunPark, 0, MAT_GUN_PARK, 0.755, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.017, 0.017, 0.006, 8), COL.linerDark, 0, MAT_RUBBER, 0.788, 0.052, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
      // Iconic curved ribbed 30rd bakelite AK magazine + 2 aligned molded rib strips
      if (includeMag) {
        P(extrudeXY([
          [0.125, -0.008], [0.198, -0.008], [0.220, -0.105], [0.268, -0.228],
          [0.194, -0.246], [0.146, -0.118],
        ], 0.052, 0.007, 1), COL.bakelite, 0, MAT_FDE, 0, 0, 0, 0, 0, 0, MID_POLYMER);
        for (const rzOff of [-0.015, 0.015]) {
          P(chamferBox(0.014, 0.195, 0.060, 0.002), 0x4e2111, 0, MAT_FDE, 0.192 + rzOff * 0.9, -0.124, 0, 0, 0, 0.295, MID_POLYMER);
        }
        P(chamferBox(0.066, 0.022, 0.050, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.230, -0.238, 0, 0, 0, 0.24, MID_GUNMETAL);
      }
      // Rear folding-stock hinge trunnion + stamped-steel open triangle frame
      P(chamferBox(0.028, 0.078, 0.048, 0.004), COL.gunPark, 0, MAT_GUN_PARK, -0.096, 0.042, 0, 0, 0, 0, MID_GUNMETAL);
      P(extrudeXYHole([
        [-0.098, 0.078], [-0.262, 0.072], [-0.262, -0.048], [-0.098, 0.012],
      ], [
        [-0.122, 0.058], [-0.240, 0.054], [-0.240, -0.020], [-0.122, 0.022],
      ], 0.024, 0.003, 1), COL.gunPark, 0, MAT_GUN_PARK, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.026, 0.132, 0.048, 0.006), COL.gunRubber, 0, MAT_RUBBER, -0.266, 0.010, 0, 0, 0, 0, MID_RUBBER);
      // Taped compact light tucked flush into side of handguard (0 extra tris)
      P(new THREE.CylinderGeometry(0.016, 0.016, 0.084, 10, 1, false), COL.gunPark, 0, MAT_GUN_PARK, 0.44, 0.030, 0.045, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.013, 0.013, 0.010, 10), 0x8a8272, 0.06, MAT_OPTIC, 0.484, 0.030, 0.045, 0, 0, -Math.PI / 2, MID_OPTIC);
    } else {
      // CT / Neutral: HK416 / Sig MCX anodized-charcoal carbine (Picatinny rail, M-LOK handguard, dark-glass EOTech + G33, PMAG, SOPMOD stock!)
      P(chamferBox(0.324, 0.068, 0.078, 0.008), COL.gunAnod, 0, MAT_GUN_ANOD, 0.090, 0.068, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.244, 0.058, 0.072, 0.007), COL.gunPark, 0, MAT_GUN_PARK, 0.075, 0.012, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.076, 0.022, 0.015, 0.003), COL.steel, 0, MAT_STEEL, 0.080, 0.072, 0.044, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.030, 0.024, 0.060, 0.004), COL.steel, 0, MAT_STEEL, -0.066, 0.096, 0, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.018, 0.044, 0.068, 0.004), COL.steel, 0, MAT_STEEL, -0.048, 0.044, 0, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.088, 0.044, 0.078, 0.006), COL.gunPark, 0, MAT_GUN_PARK, 0.140, -0.024, 0, 0, 0, 0, MID_GUNMETAL);
      // Trigger-guard front strut, lower bridge & trigger shoe (closes gap to magwell)
      P(new THREE.BoxGeometry(0.012, 0.050, 0.024), COL.gunPark, 0, MAT_GUN_PARK, 0.094, -0.018, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.028, 0.011, 0.026), COL.gunPark, 0, MAT_GUN_PARK, 0.084, -0.038, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.009, 0.028, 0.010), COL.steel, 0, MAT_STEEL, 0.046, -0.020, 0, 0, 0, -0.20, MID_STEEL);
      // Handguard-to-receiver barrel-nut lock collar
      P(chamferBox(0.036, 0.086, 0.088, 0.006), COL.gunAnod, 0, MAT_GUN_ANOD, 0.242, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.042, 0.042, 0.30, 14, 1, true), COL.gunPark, 0, MAT_GUN_PARK, 0.39, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.020, 0.020, 0.32, 10, 1, false), COL.gunAnod, 0, MAT_STEEL, 0.385, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(chamferBox(0.32, 0.018, 0.040, 0.003), COL.gunAnod, 0, MAT_GUN_ANOD, 0.38, 0.098, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.28, 0.018, 0.084, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.39, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
      // Foregrip + flush-mounted PEQ-15 w/ rail clamp saddle + Surefire light (dark glossy glass)
      P(extrudeXY([[0.32, 0.015], [0.46, 0.015], [0.415, -0.042], [0.355, -0.022]], 0.040, 0.006, 1), COL.gunRubber, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
      P(new THREE.BoxGeometry(0.068, 0.014, 0.046), COL.gunPark, 0, MAT_GUN_PARK, 0.448, 0.101, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.016, 0.010, 0.008), COL.gunAnod, 0, MAT_STEEL, 0.448, 0.101, -0.026, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.096, 0.036, 0.062, 0.006), COL.fde, 0, MAT_FDE, 0.448, 0.122, 0.006, 0, 0, 0, MID_POLYMER);
      P(new THREE.CylinderGeometry(0.008, 0.008, 0.012, 8), lensCol, 0.06, MAT_OPTIC, 0.498, 0.122, 0.022, 0, 0, -Math.PI / 2, MID_OPTIC);
      P(new THREE.CylinderGeometry(0.008, 0.008, 0.012, 8), COL.ifakRed, 0.08, MAT_OPTIC, 0.498, 0.122, -0.008, 0, 0, -Math.PI / 2, MID_OPTIC);
      P(new THREE.CylinderGeometry(0.017, 0.017, 0.088, 10, 1, false), COL.gunPark, 0, MAT_GUN_PARK, 0.44, 0.052, 0.056, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.013, 0.013, 0.010, 10), 0xd8d0c0, 0.14, MAT_OPTIC, 0.486, 0.052, 0.056, 0, 0, -Math.PI / 2, MID_OPTIC);
      // Curved charcoal PMAG w/ brass ammo strip + aligned rubber floorplate
      if (includeMag) {
        P(extrudeXY([
          [0.106, -0.038], [0.180, -0.038], [0.194, -0.118], [0.228, -0.222],
          [0.158, -0.238], [0.122, -0.125],
        ], 0.052, 0.007, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
        P(chamferBox(0.024, 0.060, 0.056, 0.003), COL.brass, 0, MAT_STEEL, 0.168, -0.145, 0, 0, 0, 0.28, MID_STEEL);
        P(chamferBox(0.064, 0.026, 0.050, 0.004), COL.gunRubber, 0, MAT_RUBBER, 0.194, -0.230, 0, 0, 0, 0.225, MID_RUBBER);
      }
      // Barrel + birdcage flash hider
      P(new THREE.CylinderGeometry(0.021, 0.021, 0.21, 12, 1, true), COL.steel, 0, MAT_STEEL, 0.635, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(latheY([
        [0.026, -0.04], [0.033, -0.03], [0.033, -0.01], [0.027, 0.0], [0.031, 0.015], [0.031, 0.04], [0.022, 0.04],
      ], 12), COL.steel, 0, MAT_STEEL, 0.755, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(new THREE.CylinderGeometry(0.017, 0.017, 0.006, 8), COL.linerDark, 0, MAT_RUBBER, 0.793, 0.052, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
      // Buffer tube + sleek charcoal polymer SOPMOD stock
      P(new THREE.CylinderGeometry(0.024, 0.024, 0.18, 10, 1, true), COL.gunAnod, 0, MAT_GUN_ANOD, -0.14, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(extrudeXY([
        [-0.105, 0.072], [-0.250, 0.072], [-0.250, -0.042], [-0.205, -0.042], [-0.115, 0.020],
      ], 0.064, 0.009, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      P(chamferBox(0.028, 0.122, 0.070, 0.007), COL.gunRubber, 0, MAT_RUBBER, -0.258, 0.014, 0, 0, 0, 0, MID_RUBBER);
      // G33 magnifier w/ front & rear dark-glass lenses + EOTech EXPS3 hood
      P(latheY([
        [0.024, -0.048], [0.029, -0.038], [0.027, 0.035], [0.031, 0.048],
      ], 12), COL.gunPark, 0, MAT_GUN_PARK, -0.006, 0.146, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.020, 0.020, 0.006, 10), lensCol, 0.05, MAT_OPTIC, -0.051, 0.146, 0, 0, 0, -Math.PI / 2, MID_OPTIC);
      P(new THREE.CylinderGeometry(0.026, 0.026, 0.006, 10), lensCol, 0.05, MAT_OPTIC, 0.039, 0.146, 0, 0, 0, -Math.PI / 2, MID_OPTIC);
      P(chamferBox(0.034, 0.034, 0.042, 0.005), COL.steel, 0, MAT_STEEL, -0.006, 0.114, 0, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.116, 0.024, 0.054, 0.005), COL.gunAnod, 0, MAT_GUN_ANOD, 0.100, 0.116, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.090, 0.015, 0.058, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.100, 0.168, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.090, 0.044, 0.012, 0.003), COL.gunPark, 0, MAT_GUN_PARK, 0.100, 0.145, 0.024, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.090, 0.044, 0.012, 0.003), COL.gunPark, 0, MAT_GUN_PARK, 0.100, 0.145, -0.024, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.010, 0.034, 0.036, 0.002), lensCol, 0.06, MAT_OPTIC, 0.142, 0.145, 0, 0, 0, 0, MID_OPTIC);
      P(chamferBox(0.020, 0.046, 0.020, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.515, 0.122, 0, 0, 0, 0, MID_GUNMETAL);
    }
  } else if (w === 2) {
    // DMR: CT Suppressed SR-25/HK417 vs T SVD Dragunov w/ oiled-walnut thumbhole stock & offset PSO-1 optic!
    const stockCol = isT ? COL.wood : COL.gunPoly;
    const stockMat = isT ? MAT_WOOD : MAT_GUN_POLY;
    const stockMid = isT ? MID_WOOD : MID_POLYMER;
    P(chamferBox(0.386, 0.066, 0.078, 0.009), COL.gunAnod, 0, MAT_GUN_ANOD, 0.090, 0.068, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.326, 0.056, 0.072, 0.008), COL.gunPark, 0, MAT_GUN_PARK, 0.080, 0.016, 0, 0, 0, 0, MID_GUNMETAL);
    if (isT) {
      // Classic SVD Dragunov left-side dovetail optic rail + flat AK-style bolt handle
      P(chamferBox(0.145, 0.024, 0.014, 0.002), COL.gunAnod, 0, MAT_STEEL, 0.040, 0.052, -0.042, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.026, 0.014, 0.030, 0.003), COL.steel, 0, MAT_STEEL, 0.115, 0.068, 0.048, 0, 0, 0, MID_STEEL);
    } else {
      P(chamferBox(0.022, 0.018, 0.064, 0.004), COL.steel, 0, MAT_STEEL, 0.04, 0.072, 0.062, 0, -0.32, 0, MID_STEEL);
      P(new THREE.SphereGeometry(0.018, 8, 6), COL.gunPark, 0, MAT_STEEL, 0.024, 0.068, 0.094, 0, 0, 0, MID_STEEL);
    }
    // Trigger-guard front strut + trigger shoe
    P(new THREE.BoxGeometry(0.012, 0.056, 0.024), COL.gunPark, 0, MAT_GUN_PARK, 0.082, -0.016, 0, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.BoxGeometry(0.009, 0.028, 0.010), COL.steel, 0, MAT_STEEL, 0.046, -0.020, 0, 0, 0, -0.20, MID_STEEL);
    // Buttstock (skeletonized walnut SVD thumbhole w/ angled leather cheek riser vs precision SR-25 charcoal stock)
    if (isT) {
      P(extrudeXYHole([
        [-0.065, 0.066], [-0.246, 0.058], [-0.246, -0.056], [-0.205, -0.056],
        [-0.148, -0.036], [-0.095, -0.024], [-0.065, -0.014], [-0.058, 0.022],
      ], [
        [-0.094, 0.036], [-0.206, 0.034], [-0.206, -0.024], [-0.145, -0.014], [-0.094, -0.002],
      ], 0.056, 0.006, 1), stockCol, 0, stockMat, 0, 0, 0, 0, 0, 0, stockMid);
      P(chamferBox(0.118, 0.026, 0.062, 0.007), COL.tBoot, 0, MAT_LEATHER, -0.152, 0.072, 0, 0, 0, 0.045, MID_LEATHER);
      P(new THREE.BoxGeometry(0.016, 0.040, 0.064), COL.gunPark, 0, MAT_GUN_PARK, -0.152, 0.058, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.026, 0.128, 0.064, 0.007), COL.gunRubber, 0, MAT_RUBBER, -0.256, 0.002, 0, 0, 0, 0, MID_RUBBER);
    } else {
      P(extrudeXY([
        [-0.065, 0.066], [-0.246, 0.058], [-0.246, -0.052], [-0.195, -0.052], [-0.105, -0.018], [-0.065, 0.002],
      ], 0.064, 0.009, 1), stockCol, 0, stockMat, 0, 0, 0, 0, 0, 0, stockMid);
      P(chamferBox(0.124, 0.040, 0.068, 0.010), COL.gunRubber, 0, MAT_RUBBER, -0.145, 0.076, 0, 0, 0, 0, MID_RUBBER);
      P(chamferBox(0.030, 0.128, 0.070, 0.007), COL.gunRubber, 0, MAT_RUBBER, -0.258, 0.008, 0, 0, 0, 0, MID_RUBBER);
    }
    // Handguard (faceted slotted walnut SVD + ferrules vs fluted M-LOK steel SR-25 + top Picatinny rail)
    if (isT) {
      P(chamferBox(0.41, 0.068, 0.058, 0.010), COL.wood, 0, MAT_WOOD, 0.48, 0.052, 0, 0, 0, 0, MID_WOOD);
      for (const sx of [0.36, 0.47, 0.58]) {
        P(new THREE.BoxGeometry(0.072, 0.012, 0.060), COL.linerDark, 0, MAT_RUBBER, sx, 0.062, 0, 0, 0, 0, MID_RUBBER);
      }
      P(new THREE.BoxGeometry(0.020, 0.076, 0.064), COL.gunPark, 0, MAT_GUN_PARK, 0.278, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.020, 0.076, 0.064), COL.gunPark, 0, MAT_GUN_PARK, 0.684, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
    } else {
      P(new THREE.CylinderGeometry(0.038, 0.038, 0.42, 14, 1, true), COL.gunPark, 0, MAT_GUN_PARK, 0.48, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(chamferBox(0.40, 0.016, 0.038, 0.003), COL.gunAnod, 0, MAT_GUN_ANOD, 0.47, 0.094, 0, 0, 0, 0, MID_GUNMETAL);
    }
    P(new THREE.CylinderGeometry(0.019, 0.019, 0.42, 8, 1, false), COL.gunAnod, 0, MAT_STEEL, 0.48, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
    P(chamferBox(0.046, 0.062, 0.044, 0.006), COL.steel, 0, MAT_STEEL, 0.72, 0.064, 0, 0, 0, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.020, 0.022, 0.28, 12, 1, true), COL.steel, 0, MAT_STEEL, 0.82, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
    // Suppressor w/ thermal wrap (burlap olive T vs FDE CT!)
    P(latheY([
      [0.034, -0.125], [0.045, -0.115], [0.045, 0.112], [0.040, 0.125], [0.0, 0.125],
    ], 16), COL.gunPark, 0, MAT_GUN_PARK, 1.05, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.020, 0.020, 0.006, 8), COL.linerDark, 0, MAT_RUBBER, 1.174, 0.052, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
    P(new THREE.CylinderGeometry(0.047, 0.047, 0.112, 14, 1, true), isT ? COL.tScoutBurlap : COL.fde, 0, MAT_FATIGUE, 1.03, 0.052, 0, 0, 0, -Math.PI / 2, isT ? MID_CANVAS : MID_CORDURA);
    for (const rxOff of [0.955, 1.115, 1.158]) {
      P(new THREE.CylinderGeometry(0.048, 0.048, 0.016, 14, 1, true), COL.gunPark, 0, MAT_GUN_PARK, rxOff, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    }
    // Optic: T left-offset olive-grey PSO-1 on dovetail side-mount + rubber eyepiece cup vs CT SR-25 LPVO + dual rings + canted RMR
    const scZ = isT ? -0.012 : 0.0;
    const bellR = isT ? 0.044 : 0.040;
    if (isT) {
      P(extrudeXY([
        [-0.010, 0.048], [0.110, 0.048], [0.092, 0.140], [0.024, 0.140],
      ], 0.020, 0.003, 1), 0x45493b, 0, MAT_GUN_PARK, 0, 0, -0.036, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.036, 0.031, 0.044, 12, 1, true), COL.gunRubber, 0, MAT_RUBBER, -0.042, 0.155, scZ, 0, 0, -Math.PI / 2, MID_RUBBER);
    } else {
      for (const rxOff of [0.02, 0.20]) {
        P(chamferBox(0.028, 0.066, 0.052, 0.006), COL.gunAnod, 0, MAT_GUN_ANOD, rxOff, 0.118, 0, 0, 0, 0, MID_GUNMETAL);
      }
      // Canted RMR tucked flush onto forward scope ring (0 extra tris, eliminates 6.1 mm air gap)
      P(chamferBox(0.044, 0.030, 0.032, 0.005), COL.gunPark, 0, MAT_GUN_PARK, 0.205, 0.126, 0.042, 0.72, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.012, 0.018, 0.022, 0.002), lensCol, 0.05, MAT_OPTIC, 0.228, 0.128, 0.044, 0.72, 0, 0, MID_OPTIC);
    }
    P(latheY([
      [0.040, -0.155], [0.038, -0.095], [0.030, -0.065], [0.030, 0.055],
      [0.036, 0.105], [bellR, 0.155], [bellR, 0.208],
    ], 16), isT ? 0x4b5140 : COL.gunPark, 0, MAT_GUN_PARK, 0.135, 0.155, scZ, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.017, 0.017, 0.040, 10), COL.gunAnod, 0, MAT_GUN_ANOD, 0.11, 0.198, scZ, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.016, 0.016, 0.036, 10), COL.gunAnod, 0, MAT_GUN_ANOD, 0.11, 0.155, scZ + 0.044, Math.PI / 2, 0, 0, MID_GUNMETAL);
    P(new THREE.TorusGeometry(bellR, 0.006, 6, 16), COL.gunAnod, 0, MAT_GUN_ANOD, 0.340, 0.155, scZ, 0, Math.PI / 2, 0, MID_GUNMETAL);
    // Dark glossy coated objective & rear ocular glass fitted cleanly inside slim anodized scope rims
    P(new THREE.CylinderGeometry(bellR - 0.006, bellR - 0.006, 0.012, 16), lensCol, 0.05, MAT_OPTIC, 0.338, 0.155, scZ, 0, 0, -Math.PI / 2, MID_OPTIC);
    P(new THREE.CylinderGeometry(0.032, 0.032, 0.008, 10), lensCol, 0.05, MAT_OPTIC, -0.021, 0.155, scZ, 0, 0, -Math.PI / 2, MID_OPTIC);
    // Magazine: curved 10rd stamped-steel SVD vs straight 20rd SR-25 box mag
    if (includeMag) {
      if (isT) {
        P(extrudeXY([
          [0.128, -0.008], [0.204, -0.008], [0.214, -0.098], [0.140, -0.106],
        ], 0.046, 0.005, 1), COL.gunPark, 0, MAT_GUN_PARK, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        P(new THREE.BoxGeometry(0.080, 0.016, 0.054), COL.gunRubber, 0, MAT_RUBBER, 0.177, -0.104, 0, 0, 0, -0.08, MID_RUBBER);
      } else {
        P(chamferBox(0.086, 0.128, 0.054, 0.007), COL.gunPark, 0, MAT_GUN_PARK, 0.16, -0.058, 0, 0, 0, 0, MID_GUNMETAL);
        P(new THREE.BoxGeometry(0.092, 0.018, 0.060), COL.gunRubber, 0, MAT_RUBBER, 0.16, -0.122, 0, 0, 0, 0, MID_RUBBER);
        P(new THREE.BoxGeometry(0.012, 0.105, 0.060), COL.gunAnod, 0, MAT_STEEL, 0.140, -0.056, 0, 0, 0, 0, MID_STEEL);
        P(new THREE.BoxGeometry(0.012, 0.105, 0.060), COL.gunAnod, 0, MAT_STEEL, 0.180, -0.056, 0, 0, 0, 0, MID_STEEL);
      }
    }
    // Folded bipod (CT SR-25 only — keeps classic sleek SVD silhouette and weapon_max_tris <= 1900!)
    if (!isT) {
      P(new THREE.BoxGeometry(0.068, 0.022, 0.046), COL.gunPark, 0, MAT_GUN_PARK, 0.505, 0.009, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.032, 0.026, 0.096), COL.gunPark, 0, MAT_GUN_PARK, 0.505, -0.004, 0, 0, 0, 0, MID_GUNMETAL);
      for (const sz of [-1, 1]) {
        P(new THREE.CylinderGeometry(0.011, 0.011, 0.22, 8), COL.steel, 0, MAT_STEEL, 0.60, -0.004, sz * 0.042, 0, 0, -Math.PI / 2, MID_STEEL);
        P(new THREE.CylinderGeometry(0.016, 0.014, 0.026, 8), COL.gunRubber, 0, MAT_RUBBER, 0.70, -0.004, sz * 0.042, 0, 0, -Math.PI / 2, MID_RUBBER);
      }
    }
  } else if (w === 3) {
    // Scaled-down realistic sidearms (grip anchored at origin): CT Glock 19 w/ compact X300U vs T Makarov PM w/ walnut scales
    if (!isT) {
      // Swept ergonomic polymer grip w/ beavertail & finger relief
      P(extrudeXY([
        [-0.044, 0.028], [0.020, 0.028], [0.022, 0.008], [0.006, -0.094],
        [-0.046, -0.088], [-0.032, 0.008], [-0.052, 0.024],
      ], 0.038, 0.006, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      if (includeMag) {
        P(chamferBox(0.056, 0.014, 0.042, 0.003), COL.gunPark, 0, MAT_GUN_PARK, -0.020, -0.098, 0, 0, 0, 0.16, MID_POLYMER);
      }
      // Contoured trigger guard loop + trigger shoe (no thin square wire gap)
      P(extrudeXY([
        [0.018, 0.006], [0.072, 0.006], [0.078, -0.022], [0.064, -0.034], [0.016, -0.034],
        [0.014, -0.024], [0.056, -0.024], [0.064, -0.014], [0.060, -0.004], [0.018, -0.004],
      ], 0.016, 0.002, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      P(chamferBox(0.007, 0.020, 0.007, 0.002), COL.gunPark, 0, MAT_GUN_PARK, 0.042, -0.014, 0, 0, 0, -0.22, MID_GUNMETAL);
      // Polymer dust cover / rail frame (overlaps slide base cleanly with zero light gap)
      P(chamferBox(0.246, 0.030, 0.040, 0.005), COL.gunPoly, 0, MAT_GUN_POLY, 0.098, 0.026, 0, 0, 0, 0, MID_POLYMER);
      // Tapered beveled steel slide + top deck + recessed right ejection port (split to buildPistolSlideGeometry when rigged)
      if (includeSlide) {
        P(chamferBox(0.258, 0.038, 0.042, 0.007), COL.gunAnod, 0, MAT_GUN_ANOD, 0.095, 0.051, 0, 0, 0, 0, MID_GUNMETAL);
        P(chamferBox(0.250, 0.012, 0.032, 0.004), COL.steel, 0, MAT_GUN_ANOD, 0.095, 0.071, 0, 0, 0, 0, MID_GUNMETAL);
        P(chamferBox(0.050, 0.018, 0.006, 0.001), COL.linerDark, 0, MAT_RUBBER, 0.098, 0.057, 0.020, 0, 0, 0, MID_RUBBER);
      }
      // Stationary exposed steel barrel hood (revealed when slide locks back / blows back)
      P(chamferBox(0.046, 0.014, 0.005, 0.001), COL.steel, 0, MAT_STEEL, 0.100, 0.057, 0.018, 0, 0, 0, MID_STEEL);
      if (includeSlide) {
        // Rear slide cocking serrations
        for (const sx of [-0.018, -0.008, 0.002, 0.012, 0.022]) {
          P(chamferBox(0.004, 0.028, 0.045, 0.001), COL.gunPark, 0, MAT_GUN_PARK, sx, 0.050, 0, 0, 0, 0, MID_GUNMETAL);
        }
      }
      // Barrel tip + dark bore face
      P(new THREE.CylinderGeometry(0.0115, 0.0115, 0.020, 10), COL.steel, 0, MAT_STEEL, 0.224, 0.051, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(new THREE.CylinderGeometry(0.007, 0.007, 0.004, 8), COL.linerDark, 0, MAT_RUBBER, 0.233, 0.051, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
      // Compact X300U weaponlight clamped flush against bottom of dust cover
      P(chamferBox(0.092, 0.028, 0.036, 0.005), COL.gunRubber, 0, MAT_RUBBER, 0.172, 0.005, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.013, 0.013, 0.026, 10), COL.gunAnod, 0, MAT_GUN_ANOD, 0.214, 0.005, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.010, 0.010, 0.004, 10), 0xd5d2c8, 0.08, MAT_OPTIC, 0.226, 0.005, 0, 0, 0, -Math.PI / 2, MID_OPTIC);
      if (includeSlide) {
        // Low-profile tritium night sights (subtle glow <= 0.08, no oversized glowing stud)
        P(chamferBox(0.012, 0.009, 0.009, 0.002), COL.gunPark, 0, MAT_GUN_PARK, 0.210, 0.080, 0, 0, 0, 0, MID_GUNMETAL);
        P(chamferBox(0.004, 0.004, 0.005, 0.001), 0x7fdba4, 0.08, MAT_OPTIC, 0.205, 0.081, 0, 0, 0, 0, MID_OPTIC);
        P(chamferBox(0.010, 0.009, 0.024, 0.002), COL.gunPark, 0, MAT_GUN_PARK, -0.020, 0.080, 0, 0, 0, 0, MID_GUNMETAL);
        for (const sz of [-1, 1]) {
          P(chamferBox(0.004, 0.004, 0.004, 0.001), 0x7fdba4, 0.06, MAT_OPTIC, -0.025, 0.081, sz * 0.008, 0, 0, 0, MID_OPTIC);
        }
      }
    } else {
      // T Makarov PM: metal backstrap + contoured oiled walnut grip panels + spur hammer + rounded blued slide
      P(extrudeXY([[-0.036, 0.028], [0.016, 0.028], [0.002, -0.088], [-0.044, -0.082]], 0.028, 0.004, 1), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(extrudeXY([[-0.028, 0.020], [0.012, 0.020], [0.000, -0.080], [-0.038, -0.076]], 0.038, 0.005, 1), COL.woodDark, 0, MAT_WOOD, 0, 0, 0, 0, 0, 0, MID_WOOD);
      if (includeMag) {
        P(chamferBox(0.046, 0.012, 0.034, 0.003), COL.gunDark, 0, MAT_STEEL, -0.020, -0.092, 0, 0, 0, 0.14, MID_STEEL);
      }
      // Rounded Makarov teardrop trigger guard + trigger shoe
      P(extrudeXY([
        [0.016, 0.006], [0.064, 0.006], [0.070, -0.018], [0.058, -0.030], [0.016, -0.030],
        [0.014, -0.021], [0.052, -0.021], [0.059, -0.011], [0.054, -0.003], [0.016, -0.003],
      ], 0.013, 0.002, 1), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.006, 0.018, 0.006, 0.002), COL.steel, 0, MAT_STEEL, 0.038, -0.012, 0, 0, 0, -0.20, MID_STEEL);
      // Dust cover + rounded blued-steel slide (bore face aligned w/ WEAPON_MUZZLE[3]=0.235) + top rib + spur hammer
      P(chamferBox(0.212, 0.030, 0.032, 0.005), COL.gunDark, 0, MAT_GUN, 0.091, 0.026, 0, 0, 0, 0, MID_GUNMETAL);
      if (includeSlide) {
        P(chamferBox(0.244, 0.036, 0.038, 0.010), 0x323942, 0, MAT_GUN, 0.092, 0.049, 0, 0, 0, 0, MID_GUNMETAL);
        P(chamferBox(0.238, 0.010, 0.026, 0.004), 0x3e4752, 0, MAT_STEEL, 0.092, 0.068, 0, 0, 0, 0, MID_STEEL);
      }
      P(chamferBox(0.022, 0.018, 0.014, 0.003), COL.steel, 0, MAT_STEEL, -0.032, 0.050, 0, 0, 0, 0.55, MID_STEEL);
      if (includeSlide) {
        P(chamferBox(0.044, 0.016, 0.005, 0.001), COL.linerDark, 0, MAT_RUBBER, 0.092, 0.055, 0.018, 0, 0, 0, MID_RUBBER);
      }
      P(chamferBox(0.040, 0.012, 0.004, 0.001), COL.steel, 0, MAT_STEEL, 0.094, 0.055, 0.016, 0, 0, 0, MID_STEEL);
      if (includeSlide) {
        for (const sx of [-0.016, -0.007, 0.002, 0.011]) {
          P(chamferBox(0.004, 0.026, 0.041, 0.001), COL.gunDark, 0, MAT_GUN, sx, 0.049, 0, 0, 0, 0, MID_GUNMETAL);
        }
      }
      // Barrel bushing + dark bore (face at x=0.235 matching shared WEAPON_MUZZLE[3]) + low-profile iron sights
      P(new THREE.CylinderGeometry(0.0105, 0.0105, 0.020, 10), COL.steel, 0, MAT_STEEL, 0.223, 0.049, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(new THREE.CylinderGeometry(0.0065, 0.0065, 0.004, 8), COL.linerDark, 0, MAT_RUBBER, 0.233, 0.049, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
      if (includeSlide) {
        P(chamferBox(0.010, 0.008, 0.008, 0.002), 0x9c7b32, 0.04, MAT_OPTIC, 0.204, 0.077, 0, 0, 0, 0, MID_OPTIC);
        P(chamferBox(0.010, 0.008, 0.020, 0.002), COL.gunDark, 0, MAT_GUN, -0.018, 0.076, 0, 0, 0, 0, MID_GUNMETAL);
      }
    }
  } else {
    // Combat knives: distinct CT single-edged angular Tanto vs T clipped-point Bowie (sleek ~8.5 mm spine, readable at 48 deg ortho!)
    if (!isT) {
      // Skull-crusher pommel welded 8 mm into grip (fixes floating 3-6 mm gap, 0 extra tris)
      P(extrudeXY([[-0.098, 0.0], [-0.058, 0.022], [-0.058, -0.022]], 0.026, 0.003, 1), COL.gunAnod, 0, MAT_GUN_ANOD, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.132, 0.044, 0.034, 0.008), COL.gunRubber, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
      P(chamferBox(0.016, 0.047, 0.038, 0.004), COL.gunPoly, 0, MAT_GUN_POLY, -0.030, 0, 0, 0, 0, 0, MID_RUBBER);
      P(chamferBox(0.016, 0.047, 0.038, 0.004), COL.gunPoly, 0, MAT_GUN_POLY, 0.026, 0, 0, 0, 0, 0, MID_RUBBER);
      P(chamferBox(0.018, 0.098, 0.044, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.068, -0.004, 0, 0, 0, 0, MID_GUNMETAL);
      // Angular chisel-tip Tanto spine + lower grind + visible steel edge bevels + spine jimping ramp
      P(extrudeXY([
        [0.076, 0.034], [0.292, 0.034], [0.354, 0.030], [0.308, -0.002], [0.076, -0.002],
      ], 0.0065, 0.001, 1), COL.gunAnod, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
      P(extrudeXY([
        [0.076, -0.002], [0.308, -0.002], [0.354, 0.030], [0.302, -0.034], [0.076, -0.036],
      ], 0.004, 0.0008, 1), COL.brightSteel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
      P(new THREE.BoxGeometry(0.224, 0.004, 0.0042), COL.brightSteel, 0, MAT_STEEL, 0.190, -0.0365, 0, 0, 0, 0, MID_STEEL);
      P(new THREE.BoxGeometry(0.0825, 0.004, 0.0042), COL.brightSteel, 0, MAT_STEEL, 0.328, -0.002, 0, 0, 0, 0.8885, MID_STEEL);
      P(new THREE.BoxGeometry(0.044, 0.006, 0.009), COL.gunPark, 0, MAT_GUN_PARK, 0.100, 0.036, 0, 0, 0, 0, MID_GUNMETAL);
    } else {
      P(chamferBox(0.024, 0.048, 0.040, 0.006), COL.brass, 0, MAT_STEEL, -0.076, 0, 0, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.128, 0.042, 0.034, 0.008), COL.woodDark, 0, MAT_WOOD, -0.004, 0, 0, 0, 0, 0, MID_WOOD);
      for (let k = 0; k < 4; k++) {
        P(chamferBox(0.016, 0.046, 0.039, 0.004), COL.tScoutBurlap, 0, MAT_FATIGUE, -0.046 + k * 0.028, 0, 0, 0, 0, 0, MID_CANVAS);
      }
      P(chamferBox(0.020, 0.126, 0.046, 0.005), COL.brass, 0, MAT_STEEL, 0.068, 0, 0, 0, 0, 0, MID_STEEL);
      // Classic concave clip-point Bowie spine + deep curved belly + flush fuller channel
      P(extrudeXY([
        [0.076, 0.032], [0.228, 0.032], [0.268, 0.020], [0.312, 0.010], [0.362, 0.014], [0.312, -0.006], [0.076, -0.006],
      ], 0.0065, 0.001, 1), COL.shieldSteel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
      P(extrudeXY([
        [0.076, -0.006], [0.312, -0.006], [0.362, 0.014], [0.318, -0.026], [0.258, -0.042], [0.168, -0.042], [0.076, -0.036],
      ], 0.004, 0.0008, 1), COL.brightSteel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
      P(new THREE.BoxGeometry(0.132, 0.010, 0.0072), COL.gunPark, 0, MAT_GUN_PARK, 0.168, 0.014, 0, 0, 0, 0, MID_GUNMETAL);
    }
  }
  return bake(L, false);
}

// Animated AK-74M right-side charging handle & carrier slide plate in weapon-local coordinates.
function buildAkBoltHandleGeometry() {
  const L = [];
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  P(chamferBox(0.036, 0.018, 0.034, 0.004), COL.steel, 0, MAT_STEEL, 0.145, 0.068, 0.048, 0, 0, 0, MID_STEEL);
  P(new THREE.BoxGeometry(0.072, 0.022, 0.008), COL.gunAnod, 0, MAT_STEEL, 0.125, 0.068, 0.037, 0, 0, 0, MID_STEEL);
  return bake(L, false);
}

// Animated Glock 19 (team=1) / Makarov PM (team=0) upper slide in weapon-local coordinates (reuses rig.boltMesh).
function buildPistolSlideGeometry(team) {
  const L = [];
  const isT = team === 0;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  if (!isT) {
    P(chamferBox(0.258, 0.038, 0.042, 0.007), COL.gunAnod, 0, MAT_GUN_ANOD, 0.095, 0.051, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.250, 0.012, 0.032, 0.004), COL.steel, 0, MAT_GUN_ANOD, 0.095, 0.071, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.050, 0.018, 0.006, 0.001), COL.linerDark, 0, MAT_RUBBER, 0.098, 0.057, 0.020, 0, 0, 0, MID_RUBBER);
    for (const sx of [-0.018, -0.008, 0.002, 0.012, 0.022]) {
      P(chamferBox(0.004, 0.028, 0.045, 0.001), COL.gunPark, 0, MAT_GUN_PARK, sx, 0.050, 0, 0, 0, 0, MID_GUNMETAL);
    }
    P(chamferBox(0.012, 0.009, 0.009, 0.002), COL.gunPark, 0, MAT_GUN_PARK, 0.210, 0.080, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.004, 0.004, 0.005, 0.001), 0x7fdba4, 0.08, MAT_OPTIC, 0.205, 0.081, 0, 0, 0, 0, MID_OPTIC);
    P(chamferBox(0.010, 0.009, 0.024, 0.002), COL.gunPark, 0, MAT_GUN_PARK, -0.020, 0.080, 0, 0, 0, 0, MID_GUNMETAL);
    for (const sz of [-1, 1]) {
      P(chamferBox(0.004, 0.004, 0.004, 0.001), 0x7fdba4, 0.06, MAT_OPTIC, -0.025, 0.081, sz * 0.008, 0, 0, 0, MID_OPTIC);
    }
  } else {
    P(chamferBox(0.244, 0.036, 0.038, 0.010), 0x3b4450, 0, MAT_GUN_PARK, 0.092, 0.049, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.238, 0.010, 0.026, 0.004), 0x4e5968, 0, MAT_STEEL, 0.092, 0.068, 0, 0, 0, 0, MID_STEEL);
    P(chamferBox(0.044, 0.016, 0.005, 0.001), COL.linerDark, 0, MAT_RUBBER, 0.092, 0.055, 0.018, 0, 0, 0, MID_RUBBER);
    for (const sx of [-0.016, -0.007, 0.002, 0.011]) {
      P(chamferBox(0.004, 0.026, 0.041, 0.001), COL.gunPark, 0, MAT_GUN_PARK, sx, 0.049, 0, 0, 0, 0, MID_GUNMETAL);
    }
    P(chamferBox(0.010, 0.008, 0.008, 0.002), 0x9c7b32, 0.04, MAT_OPTIC, 0.204, 0.077, 0, 0, 0, 0, MID_OPTIC);
    P(chamferBox(0.010, 0.008, 0.020, 0.002), COL.gunPark, 0, MAT_GUN_PARK, -0.018, 0.076, 0, 0, 0, 0, MID_GUNMETAL);
  }
  return bake(L, false);
}

// Holstered pistol grip & slide (mounted on B_THIGH_R holster, hidden when dispW === 3).
function buildHolsteredPistolGeometry(team) {
  const L = [];
  const isBlue = team === 1;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  P(chamferBox(0.038, 0.060, 0.028, 0.005), isBlue ? COL.gunDark : COL.woodDark, 0, isBlue ? MAT_RUBBER : MAT_WOOD, -0.018, 0.074, 0.010, 0, 0, 0.28, isBlue ? MID_RUBBER : MID_WOOD);
  P(chamferBox(0.072, 0.026, 0.028, 0.005), COL.gun, 0, MAT_GUN, 0.004, 0.090, 0.010, 0, 0, -0.18, MID_GUNMETAL);
  return bake(L, false);
}

// Sheathed knife handle & guard (mounted on B_PELVIS cross-draw sheath, hidden when dispW === 4).
function buildSheathedKnifeGeometry(team) {
  const L = [];
  const isBlue = team === 1;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  P(chamferBox(0.030, 0.074, 0.022, 0.005), isBlue ? COL.gloves : COL.woodDark, 0, isBlue ? MAT_RUBBER : MAT_WOOD, 0, 0.092, 0, 0, 0, 0, isBlue ? MID_RUBBER : MID_WOOD);
  P(new THREE.BoxGeometry(0.044, 0.014, 0.026), isBlue ? COL.gunDark : COL.brass, 0, isBlue ? MAT_GUN : MAT_STEEL, 0, 0.056, 0, 0, 0, 0, isBlue ? MID_GUNMETAL : MID_STEEL);
  return bake(L, false);
}

// Held throwable utility canisters (0 = M18 smoke, 1 = M84 flash, 2 = M67 HE), origin at palm grip.
function buildThrowCanisterGeometry(kind) {
  const L = [];
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  if (kind === THROW_FLASH) {
    P(new THREE.CylinderGeometry(0.026, 0.026, 0.112, 8), COL.gun, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.028, 0.028, 0.016, 8), COL.steel, 0, MAT_STEEL, 0, 0.050, 0, 0, 0, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.028, 0.028, 0.016, 8), COL.steel, 0, MAT_STEEL, 0, -0.050, 0, 0, 0, 0, MID_STEEL);
  } else if (kind === THROW_HE) {
    P(new THREE.SphereGeometry(0.040, 8, 6), 0x4c543e, 0, MAT_ALTYN, 0, 0, 0, 0, 0, 0, MID_TITANIUM);
    P(new THREE.CylinderGeometry(0.012, 0.014, 0.024, 8), COL.steel, 0, MAT_STEEL, 0, 0.042, 0, 0, 0, 0, MID_STEEL);
    P(new THREE.BoxGeometry(0.010, 0.052, 0.012), COL.gunDark, 0, MAT_GUN, 0.036, 0.006, 0, 0, 0, -0.30, MID_GUNMETAL);
  } else {
    P(new THREE.CylinderGeometry(0.032, 0.032, 0.118, 8), COL.canister, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.033, 0.033, 0.018, 8), COL.gunDark, 0, MAT_GUN, 0, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.0335, 0.0335, 0.024, 8, 1, true), 0xc8a93c, 0, MAT_FATIGUE, 0, 0.012, 0, 0, 0, 0, MID_PATCH);
  }
  return bake(L, false);
}

// Sliding shotgun pump forend geometry in weapon-local coordinates (seated offset = (0,0,0)).
// Reuses bake() so pbr/aTexUv/aTan/aMatId match dropWeaponMat with zero extra shader programs.
function buildPumpForendGeometry(team) {
  const L = [];
  const isCT = team === 1;
  const stockMat = isCT ? MAT_GUN_POLY : MAT_WOOD;
  const pumpCol = isCT ? COL.gunRubber : COL.wood;
  const pumpDark = isCT ? COL.gunPark : COL.woodDark;
  const pumpMid = isCT ? MID_RUBBER : MID_WOOD;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  P(new THREE.CylinderGeometry(0.049, 0.049, 0.180, 14), pumpCol, 0, stockMat, 0.340, -0.012, 0, 0, 0, -Math.PI / 2, pumpMid);
  for (let k = -2; k <= 2; k++) {
    P(new THREE.CylinderGeometry(0.054, 0.054, 0.015, 14), pumpDark, 0, stockMat, 0.340 + k * 0.029, -0.012, 0, 0, 0, -Math.PI / 2, pumpMid);
  }
  return bake(L, false);
}

// Detachable reload magazine geometry in weapon-local coordinates (seated offset = (0,0,0)).
// Reuses bake() so pbr/aTexUv/aTan/aMatId match dropWeaponMat with zero extra shader programs.
function buildMagGeometry(w, team) {
  const L = [];
  const isT = team === 0;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  if (w === 1) {
    if (isT) {
      P(extrudeXY([
        [0.125, -0.008], [0.198, -0.008], [0.220, -0.105], [0.268, -0.228],
        [0.194, -0.246], [0.146, -0.118],
      ], 0.052, 0.007, 1), COL.bakelite, 0, MAT_FDE, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      for (const rzOff of [-0.015, 0.015]) {
        P(chamferBox(0.014, 0.195, 0.060, 0.002), 0x4e2111, 0, MAT_FDE, 0.192 + rzOff * 0.9, -0.124, 0, 0, 0, 0.295, MID_POLYMER);
      }
      P(chamferBox(0.066, 0.022, 0.050, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.230, -0.238, 0, 0, 0, 0.24, MID_GUNMETAL);
    } else {
      P(extrudeXY([
        [0.106, -0.038], [0.180, -0.038], [0.194, -0.118], [0.228, -0.222],
        [0.158, -0.238], [0.122, -0.125],
      ], 0.052, 0.007, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      P(chamferBox(0.024, 0.060, 0.056, 0.003), COL.brass, 0, MAT_STEEL, 0.168, -0.145, 0, 0, 0, 0.28, MID_STEEL);
      P(chamferBox(0.064, 0.026, 0.050, 0.004), COL.gunRubber, 0, MAT_RUBBER, 0.194, -0.230, 0, 0, 0, 0.225, MID_RUBBER);
    }
  } else if (w === 2) {
    if (isT) {
      P(extrudeXY([
        [0.128, -0.008], [0.204, -0.008], [0.214, -0.098], [0.140, -0.106],
      ], 0.046, 0.005, 1), COL.gunPark, 0, MAT_GUN_PARK, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.080, 0.016, 0.054), COL.gunRubber, 0, MAT_RUBBER, 0.177, -0.104, 0, 0, 0, -0.08, MID_RUBBER);
    } else {
      P(chamferBox(0.086, 0.128, 0.054, 0.007), COL.gunPark, 0, MAT_GUN_PARK, 0.16, -0.058, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.092, 0.018, 0.060), COL.gunRubber, 0, MAT_RUBBER, 0.16, -0.122, 0, 0, 0, 0, MID_RUBBER);
      P(new THREE.BoxGeometry(0.012, 0.105, 0.060), COL.gunAnod, 0, MAT_STEEL, 0.140, -0.056, 0, 0, 0, 0, MID_STEEL);
      P(new THREE.BoxGeometry(0.012, 0.105, 0.060), COL.gunAnod, 0, MAT_STEEL, 0.180, -0.056, 0, 0, 0, 0, MID_STEEL);
    }
  } else if (w === 3) {
    if (!isT) {
      P(chamferBox(0.032, 0.090, 0.022, 0.002), COL.steel, 0, MAT_STEEL, -0.013, -0.052, 0, 0, 0, 0.156, MID_STEEL);
      P(chamferBox(0.056, 0.014, 0.042, 0.003), COL.gunPark, 0, MAT_GUN_PARK, -0.020, -0.098, 0, 0, 0, 0.16, MID_POLYMER);
    } else {
      P(chamferBox(0.026, 0.084, 0.018, 0.002), COL.steel, 0, MAT_STEEL, -0.014, -0.048, 0, 0, 0, 0.140, MID_STEEL);
      P(chamferBox(0.046, 0.012, 0.034, 0.003), COL.gunDark, 0, MAT_STEEL, -0.020, -0.092, 0, 0, 0, 0.14, MID_STEEL);
    }
  }
  return bake(L, false);
}

// Popped-off 3D helmet prop matching realistic matte slate-graphite CT RAID helmet & battered dark-iron T Altyn shell.
// Local origin at helmet base rim (y = 0), dome rises above y = 0.
function makeConcaveLinerLathe(profile, segs = 12) {
  const g = latheY(profile, segs);
  const ia = g.index;
  if (ia) {
    const arr = ia.array;
    for (let i = 0; i < arr.length; i += 3) {
      const tmp = arr[i + 1];
      arr[i + 1] = arr[i + 2];
      arr[i + 2] = tmp;
    }
    ia.needsUpdate = true;
  }
  g.computeVertexNormals();
  return g;
}

function buildPoppedHelmetGeometry(team) {
  const L = [];
  const isBlue = team === 1;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, sx, sy, sz, mat[0], mat[1], mid);
  // Shared concave interior suspension pads & crossed matte nylon chinstrap webbing
  const pushLinerAndStraps = (padCol, rimY, sx, sz) => {
    P(makeConcaveLinerLathe([
      [0.172, rimY + 0.016], [0.146, rimY + 0.095], [0.064, rimY + 0.156],
    ], 12), COL.linerDark, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, sx, 1.0, sz, MID_RUBBER);
    // Contoured crown foam ring
    P(new THREE.TorusGeometry(0.082, 0.015, 4, 10), padCol, 0, MAT_RUBBER, 0, 0.110, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RUBBER);
    // 5 tilted wall-hugging foam wedge pads
    for (let k = 0; k < 5; k++) {
      const a = (k / 5) * TAU;
      P(new THREE.BoxGeometry(0.044, 0.052, 0.052), padCol, 0, MAT_RUBBER, Math.cos(a) * 0.118, 0.068, Math.sin(a) * 0.114, 0, -a, -0.34, 1, 1, 1, MID_RUBBER);
    }
    // Crossed matte nylon chinstrap webbing + chin cup
    P(new THREE.BoxGeometry(0.024, 0.006, 0.304), COL.pad, 0, MAT_ARMOR, 0.018, 0.032, 0, 0, 0.18, 0, 1, 1, 1, MID_CORDURA);
    P(new THREE.BoxGeometry(0.024, 0.006, 0.304), COL.pad, 0, MAT_ARMOR, -0.018, 0.030, 0, 0, -0.18, 0, 1, 1, 1, MID_CORDURA);
    P(new THREE.BoxGeometry(0.054, 0.014, 0.058), COL.ctVest, 0, MAT_ARMOR, 0.0, 0.034, 0.0, 0, 0, 0, 1, 1, 1, MID_CORDURA);
  };
  if (isBlue) {
    // CT RAID high-cut matte slate-graphite ballistic shell + concave liner + foam pads + chinstrap webbing
    const ctProf = [
      [0.194, 0.002], [0.190, 0.036], [0.180, 0.088], [0.156, 0.138],
      [0.118, 0.174], [0.068, 0.194], [0.0, 0.200],
    ];
    P(latheY(ctProf, 14), COL.ctHelmet, 0, MAT_KEVLAR, 0, 0.0, 0, 0, 0, 0, 1.07, 1.0, 1.02, MID_KEVLAR);
    P(domeBand(ctProf, 0.042, 0.082, 0.005, Math.PI * 0.5 + 0.68, TAU - 1.36, 12), COL.ctAzure, 0, MAT_FATIGUE, 0, 0.0, 0, 0, 0, 0, 1.07, 1.0, 1.02, MID_PATCH);
    pushLinerAndStraps(0x353b45, 0.010, 1.04, 1.00);
    P(new THREE.TorusGeometry(0.190, 0.012, 4, 14), COL.pad, 0, MAT_RUBBER, 0, 0.016, 0, Math.PI / 2, 0, 0, 1.07, 1.02, 1.0, MID_RUBBER);
    P(new THREE.BoxGeometry(0.044, 0.062, 0.068), COL.gunDark, 0, MAT_GUN, 0.206, 0.086, 0, 0, 0, -0.25, 1, 1, 1, MID_GUNMETAL);
    P(new THREE.BoxGeometry(0.054, 0.068, 0.112), COL.ctVest, 0, MAT_ARMOR, -0.186, 0.070, 0, 0, 0, 0.22, 1, 1, 1, MID_CORDURA);
    for (const sz of [-1, 1]) {
      P(new THREE.BoxGeometry(0.146, 0.022, 0.020), COL.gunDark, 0, MAT_GUN, 0.012, 0.050, sz * 0.182, 0, 0, 0, 1, 1, 1, MID_POLYMER);
      P(new THREE.CylinderGeometry(0.022, 0.022, 0.018, 8), COL.steel, 0, MAT_STEEL, 0.046, 0.054, sz * 0.198, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
    }
    P(new THREE.BoxGeometry(0.118, 0.014, 0.086), COL.ctVest, 0, MAT_FATIGUE, -0.020, 0.194, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
    P(new THREE.BoxGeometry(0.042, 0.016, 0.032), COL.ctAzure, 0, MAT_OPTIC, -0.032, 0.205, 0, 0, 0, 0, 1, 1, 1, MID_OPTIC);
  } else {
    // T battered dark-iron Altyn titanium shell + lowered dorsal rib + concave liner + foam pads + chinstrap webbing
    const tProf = [
      [0.192, 0.002], [0.196, 0.038], [0.194, 0.080], [0.184, 0.130],
      [0.160, 0.172], [0.120, 0.204], [0.068, 0.222], [0.0, 0.228],
    ];
    P(latheY(tProf, 14), COL.tAltyn, 0, MAT_ALTYN, 0, 0.0, 0, 0, 0, 0, 1.08, 1.0, 1.04, MID_TITANIUM);
    P(domeBand(tProf, 0.050, 0.086, 0.005, Math.PI * 0.5 + 0.95, TAU - 1.90, 12), COL.tCrimson, 0, MAT_FATIGUE, 0, 0.0, 0, 0, 0, 0, 1.08, 1.0, 1.04, MID_PATCH);
    pushLinerAndStraps(0x3b342e, 0.014, 1.05, 1.01);
    P(new THREE.TorusGeometry(0.195, 0.014, 4, 14), COL.pad, 0, MAT_RUBBER, 0, 0.016, 0, Math.PI / 2, 0, 0, 1.08, 1.04, 1.0, MID_RUBBER);
    P(new THREE.CylinderGeometry(0.208, 0.214, 0.058, 10, 1, true, Math.PI * 0.5 - 0.90, 1.80), COL.tAltyn, 0, MAT_ALTYN, 0.004, 0.098, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
    // Match lowered hammered titanium dorsal rib + narrow muted crimson spine paint stripe
    P(extrudeXY([
      [-0.174, 0.145], [-0.132, 0.222], [0.088, 0.226], [0.154, 0.166], [0.122, 0.138], [-0.140, 0.132],
    ], 0.034, 0.005, 1), COL.tAltyn, 0, MAT_ALTYN, -0.004, 0, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
    P(new THREE.BoxGeometry(0.206, 0.012, 0.014), 0x7e1924, 0, MAT_FATIGUE, -0.024, 0.232, 0, 0, 0, 0.02, 1, 1, 1, MID_PATCH);
    P(new THREE.CylinderGeometry(0.192, 0.206, 0.080, 12, 1, true, Math.PI * 0.5 + 1.05, TAU - 2.10), COL.tVest, 0, MAT_ARMOR, -0.008, 0.036, 0, 0, 0, 0, 1, 1, 1, MID_CANVAS);
    for (const sz of [-1, 1]) {
      P(new THREE.CylinderGeometry(0.026, 0.026, 0.024, 8), COL.steel, 0, MAT_STEEL, 0.036, 0.096, sz * 0.202, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
    }
  }
  return bake(L, false);
}

// Watertight curved ballistic slab around +Y, centered on +X (a = 0), +a toward +Z.
// Outward normals duplicated per face group (outer, inner, top, bottom, aLo wall, aHi wall).
// Optional ySlope shifts y by ySlope * Math.abs(a) for flush curved shield chevrons.
function solidArc(rIn, rOut, yLo, yHi, aLo, aHi, segs = 12, ySlope = 0) {
  const pos = [];
  const nor = [];
  const idx = [];
  const pushQuad = (a, b, c, d, nx, ny, nz) => {
    const base = pos.length / 3;
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2]);
    for (let k = 0; k < 4; k++) nor.push(nx, ny, nz);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  const pt = (r, y, a) => [r * Math.cos(a), y + ySlope * Math.abs(a), r * Math.sin(a)];
  for (let i = 0; i < segs; i++) {
    const a0 = aLo + ((aHi - aLo) * i) / segs;
    const a1 = aLo + ((aHi - aLo) * (i + 1)) / segs;
    const o00 = pt(rOut, yLo, a0), o10 = pt(rOut, yHi, a0);
    const o01 = pt(rOut, yLo, a1), o11 = pt(rOut, yHi, a1);
    const i00 = pt(rIn, yLo, a0), i10 = pt(rIn, yHi, a0);
    const i01 = pt(rIn, yLo, a1), i11 = pt(rIn, yHi, a1);
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    const bOut = pos.length / 3;
    pos.push(...o00, ...o10, ...o11, ...o01);
    nor.push(c0, 0, s0, c0, 0, s0, c1, 0, s1, c1, 0, s1);
    idx.push(bOut, bOut + 1, bOut + 2, bOut, bOut + 2, bOut + 3);
    const bIn = pos.length / 3;
    pos.push(...i00, ...i11, ...i10, ...i01);
    nor.push(-c0, 0, -s0, -c1, 0, -s1, -c0, 0, -s0, -c1, 0, -s1);
    idx.push(bIn, bIn + 1, bIn + 2, bIn, bIn + 3, bIn + 1);
    const aMid = 0.5 * (a0 + a1);
    const tSgn = aMid < 0 ? -1 : 1;
    const rMid = 0.5 * (rIn + rOut);
    const snT = -ySlope * tSgn / rMid;
    const tnInv = 1 / Math.hypot(snT, 1);
    const tx = -Math.sin(aMid) * snT * tnInv;
    const ty = tnInv;
    const tz = Math.cos(aMid) * snT * tnInv;
    pushQuad(o10, i10, i11, o11, tx, ty, tz);
    pushQuad(o00, o01, i01, i00, -tx, -ty, -tz);
    if (i === 0) pushQuad(i00, i10, o10, o00, s0, 0, -c0);
    if (i === segs - 1) pushQuad(i01, o01, o11, i11, -s1, 0, c1);
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(idx);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return g;
}

// Consolidated ballistic shield chassis (+X forward), single baked mesh per team.
// CT: solid curved VANT/GIGN composite shield | T: 3-panel flanged welded steel plate w/ angled wings & twin rebar!
function buildShieldChassisGeometry(team) {
  const L = [];
  const isCT = team === 1;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  if (isCT) {
    const bodyCol = 0x1e252e;
    const rIn = 0.592, rOut = 0.626;
    const arcHalf = 0.90;
    const vpHalf = 0.43;
    // 4 watertight composite slabs forming closed thickness & all 4 viewport aperture walls
    P(solidArc(rIn, rOut, -0.52, 0.16, -arcHalf, arcHalf, 20), bodyCol, 0, MAT_KEVLAR, 0, 0, 0, 0, 0, 0, MID_KEVLAR);
    P(solidArc(rIn, rOut, 0.40, 0.54, -arcHalf, arcHalf, 20), bodyCol, 0, MAT_KEVLAR, 0, 0, 0, 0, 0, 0, MID_KEVLAR);
    P(solidArc(rIn, rOut, 0.158, 0.402, -arcHalf, -vpHalf, 6), bodyCol, 0, MAT_KEVLAR, 0, 0, 0, 0, 0, 0, MID_KEVLAR);
    P(solidArc(rIn, rOut, 0.158, 0.402, vpHalf, arcHalf, 6), bodyCol, 0, MAT_KEVLAR, 0, 0, 0, 0, 0, 0, MID_KEVLAR);
    // Wrapped rubber perimeter edge bumpers
    P(solidArc(0.584, 0.636, 0.522, 0.562, -0.918, 0.918, 20), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    P(solidArc(0.584, 0.636, -0.556, -0.506, -0.918, 0.918, 20), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    for (const sz of [-1, 1]) {
      const a0 = sz > 0 ? 0.886 : -0.918;
      const a1 = sz > 0 ? 0.918 : -0.886;
      P(solidArc(0.584, 0.636, -0.51, 0.525, a0, a1, 2), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    }
    // Recessed rubber aperture gasket lining the glazing cutout
    P(solidArc(0.594, 0.628, 0.392, 0.404, -0.434, 0.434, 12), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    P(solidArc(0.594, 0.628, 0.156, 0.168, -0.434, 0.434, 12), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    for (const sz of [-1, 1]) {
      const a0 = sz > 0 ? 0.422 : -0.434;
      const a1 = sz > 0 ? 0.434 : -0.422;
      P(solidArc(0.594, 0.628, 0.166, 0.394, a0, a1, 1), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    }
    // Flush bolted steel viewport bezel seated directly on rOut
    P(solidArc(0.622, 0.642, 0.392, 0.432, -0.468, 0.468, 14), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    P(solidArc(0.622, 0.642, 0.128, 0.168, -0.468, 0.468, 14), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    for (const sz of [-1, 1]) {
      const a0 = sz > 0 ? 0.426 : -0.468;
      const a1 = sz > 0 ? 0.468 : -0.426;
      P(solidArc(0.622, 0.642, 0.168, 0.392, a0, a1, 2), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    }
    for (let bi = -2; bi <= 2; bi++) {
      const ba = bi * 0.175;
      const bx = 0.644 * Math.cos(ba);
      const bz = 0.644 * Math.sin(ba);
      for (const by of [0.148, 0.412]) {
        P(new THREE.CylinderGeometry(0.011, 0.012, 0.016, 6), COL.steel, 0, MAT_STEEL, bx, by, bz, 0, -ba, Math.PI / 2, MID_STEEL);
      }
    }
    // Molded curved stiffener rib + refined RAID/GIGN stencil stripe & flush curved chevron wings
    P(solidArc(0.624, 0.634, -0.175, -0.140, -0.885, 0.885, 16), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    P(solidArc(0.625, 0.630, 0.452, 0.494, -0.58, 0.58, 14), 0x1f6aa0, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, MID_PATCH);
    P(solidArc(0.624, 0.630, -0.320, -0.295, -0.42, 0.0, 6, -0.095), 0x1f6aa0, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, MID_PATCH);
    P(solidArc(0.624, 0.630, -0.320, -0.295, 0.0, 0.42, 6, -0.095), 0x1f6aa0, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, MID_PATCH);
    // Shrouded dual LED floodlight bar w/ brow hood & recessed neutral optics (soft glow 0.18)
    P(chamferBox(0.046, 0.036, 0.29, 0.007), COL.gunDark, 0, MAT_GUN, 0.634, 0.102, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.056, 0.008, 0.28, 0.002), COL.pad, 0, MAT_RUBBER, 0.642, 0.120, 0, 0, 0, 0, MID_RUBBER);
    for (const sz of [-1, 1]) {
      P(new THREE.CylinderGeometry(0.017, 0.017, 0.012, 12), COL.steel, 0, MAT_STEEL, 0.654, 0.100, sz * 0.088, 0, 0, -Math.PI / 2, MID_STEEL);
      P(new THREE.CylinderGeometry(0.013, 0.013, 0.008, 12), 0xdbe6ef, 0.18, MAT_OPTIC, 0.657, 0.100, sz * 0.088, 0, 0, -Math.PI / 2, MID_OPTIC);
    }
  } else {
    // T improvised 3-panel bent welded steel plate (flat center + +/-32 deg wings, folded flanges, twin rebar!)
    const px0 = 0.585;
    const halfW = 0.285;
    const vpHalfW = 0.62 * Math.sin(0.38); // 0.230
    const cheekW = 0.058;
    const wingAng = 32 * Math.PI / 180;
    const wingLen = 0.318;
    const wingCx = px0 - (wingLen * 0.5) * Math.sin(wingAng);
    const wingCz = halfW + (wingLen * 0.5) * Math.cos(wingAng);
    P(chamferBox(0.026, 0.68, halfW * 2 + 0.008, 0.004), COL.tAltyn, 0, MAT_ALTYN, px0, -0.18, 0, 0, 0, 0, MID_TITANIUM);
    P(chamferBox(0.026, 0.14, halfW * 2 + 0.008, 0.004), COL.tAltyn, 0, MAT_ALTYN, px0, 0.47, 0, 0, 0, 0, MID_TITANIUM);
    // Top & bottom welded flange lips on center panel
    P(chamferBox(0.046, 0.018, halfW * 2 + 0.012, 0.003), COL.gunDark, 0, MAT_STEEL, px0 - 0.011, 0.538, 0, 0, 0, 0, MID_STEEL);
    P(chamferBox(0.046, 0.018, halfW * 2 + 0.012, 0.003), COL.gunDark, 0, MAT_STEEL, px0 - 0.011, -0.518, 0, 0, 0, 0, MID_STEEL);
    for (const sz of [-1, 1]) {
      P(chamferBox(0.026, 0.24, cheekW, 0.004), COL.tAltyn, 0, MAT_ALTYN, px0, 0.28, sz * (vpHalfW + cheekW * 0.5 - 0.001), 0, 0, 0, MID_TITANIUM);
      // Angled welded steel wings (+/-32 deg swept aft)
      P(chamferBox(0.024, 1.06, wingLen, 0.004), COL.tAltyn, 0, MAT_ALTYN, wingCx, 0.01, sz * wingCz, 0, -sz * wingAng, 0, MID_TITANIUM);
      // Mitered corner weld-seam channel + 5 subtle stitch beads
      P(chamferBox(0.036, 1.06, 0.036, 0.005), 0x322d2a, 0, MAT_ALTYN, px0 + 0.001, 0.01, sz * halfW, 0, -sz * (wingAng * 0.5), 0, MID_TITANIUM);
      for (const wy of [-0.42, -0.21, 0.0, 0.21, 0.42]) {
        P(chamferBox(0.040, 0.032, 0.016, 0.004), COL.steel, 0, MAT_STEEL, px0 + 0.003, wy, sz * halfW, 0, -sz * (wingAng * 0.5), 0, MID_STEEL);
      }
      // Outer folded return flange lip
      const ox = px0 - wingLen * Math.sin(wingAng);
      const oz = halfW + wingLen * Math.cos(wingAng);
      P(chamferBox(0.044, 1.06, 0.018, 0.003), COL.gunDark, 0, MAT_STEEL, ox, 0.01, sz * oz, 0, -sz * wingAng, 0, MID_STEEL);
      // Flush wing gusset straps
      for (const wy of [-0.26, 0.18]) {
        P(chamferBox(0.010, 0.036, wingLen * 0.92, 0.002), COL.steel, 0, MAT_STEEL, wingCx + 0.013 * Math.cos(wingAng), wy, sz * (wingCz + 0.013 * Math.sin(wingAng)), 0, -sz * wingAng, 0, MID_STEEL);
      }
      // Angle-iron vertical viewport rail
      P(chamferBox(0.038, 0.270, 0.022, 0.003), COL.gunDark, 0, MAT_GUN, px0 + 0.007, 0.28, sz * (vpHalfW + 0.002), 0, 0, 0, MID_GUNMETAL);
      // Twin welded rebar vertical bars inside slit
      P(new THREE.CylinderGeometry(0.0085, 0.0085, 0.256, 8), 0x5c534c, 0, MAT_ALTYN, px0 + 0.015, 0.28, sz * 0.088, 0, 0, 0, MID_STEEL);
    }
    // Angle-iron top/bottom viewport rails + 8 seated hex rivets
    for (const wy of [0.156, 0.404]) {
      P(chamferBox(0.038, 0.022, 0.486, 0.003), COL.gunDark, 0, MAT_GUN, px0 + 0.007, wy, 0, 0, 0, 0, MID_GUNMETAL);
      for (const bz of [-0.18, -0.06, 0.06, 0.18]) {
        P(new THREE.CylinderGeometry(0.0085, 0.009, 0.014, 6), COL.steel, 0, MAT_STEEL, px0 + 0.027, wy, bz, 0, 0, Math.PI / 2, MID_STEEL);
      }
    }
    // Horizontal cross-tie rebar welded across twin vertical bars
    P(new THREE.CylinderGeometry(0.007, 0.007, 0.464, 6), 0x4c4540, 0, MAT_ALTYN, px0 + 0.021, 0.28, 0, Math.PI / 2, 0, 0, MID_STEEL);
    // Slim flush front gusset straps + seated rivets
    for (const wy of [-0.40, -0.14]) {
      P(chamferBox(0.010, 0.036, halfW * 1.95, 0.002), COL.steel, 0, MAT_STEEL, px0 + 0.015, wy, 0, 0, 0, 0, MID_STEEL);
      for (const bz of [-0.21, -0.07, 0.07, 0.21]) {
        P(new THREE.CylinderGeometry(0.0085, 0.009, 0.014, 6), COL.brightSteel, 0, MAT_STEEL, px0 + 0.022, wy, bz, 0, 0, Math.PI / 2, MID_STEEL);
      }
    }
    // Tight C-clamped flank flashlight (soft warm lens glow 0.18)
    P(chamferBox(0.022, 0.042, 0.042, 0.004), COL.steel, 0, MAT_STEEL, 0.604, 0.112, 0.216, 0, 0, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.015, 0.015, 0.082, 10), COL.gunDark, 0, MAT_GUN, 0.620, 0.112, 0.216, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.011, 0.011, 0.008, 10), 0xd8c8a8, 0.18, MAT_OPTIC, 0.660, 0.112, 0.216, 0, 0, -Math.PI / 2, MID_OPTIC);
    // Subtle weathered crimson stencil slash + secondary dash on upper brow
    P(chamferBox(0.004, 0.044, 0.34, 0.001), 0x7b2029, 0, MAT_FATIGUE, px0 + 0.014, 0.472, -0.06, 0, 0, 0, MID_CANVAS);
    P(chamferBox(0.004, 0.044, 0.048, 0.001), 0x7b2029, 0, MAT_FATIGUE, px0 + 0.014, 0.472, 0.145, 0, 0, 0, MID_CANVAS);
    // Rear steel weldment mounting plate tying handle & forearm cradle to center panel
    P(chamferBox(0.010, 0.36, 0.22, 0.002), COL.gunDark, 0, MAT_STEEL, 0.568, -0.06, 0, 0, 0, 0, MID_STEEL);
  }
  // Shared ergonomic rear padded grip handle (z in [-0.13, +0.13] matches SH_HX/SH_HY/SH_HZ!) & contoured forearm cradle
  // Brackets sized strictly behind inner face so ZERO geometry pokes through T or CT front plates!
  const brLen = isCT ? 0.104 : 0.084;
  const brCx = isCT ? 0.548 : 0.538;
  const brPadX = isCT ? 0.592 : 0.568;
  P(new THREE.CylinderGeometry(0.019, 0.019, 0.26, 12), COL.gloves, 0, MAT_RUBBER, 0.50, 0.05, 0, Math.PI / 2, 0, 0, MID_RUBBER);
  for (const sz of [-1, 1]) {
    // TorusGeometry defaults to wrapping around +Z, matching the handle axis directly (no ry turn)
    P(new THREE.TorusGeometry(0.021, 0.004, 5, 10), COL.pad, 0, MAT_RUBBER, 0.50, 0.05, sz * 0.055, 0, 0, 0, MID_RUBBER);
    P(chamferBox(brLen, 0.032, 0.030, 0.006), COL.gunDark, 0, MAT_GUN, brCx, 0.05, sz * 0.11, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.014, 0.054, 0.046, 0.003), COL.gunDark, 0, MAT_GUN, brPadX, 0.05, sz * 0.11, 0, 0, 0, MID_GUNMETAL);
  }
  P(chamferBox(0.050, 0.25, 0.172, 0.014), COL.pad, 0, MAT_RUBBER, isCT ? 0.570 : 0.556, -0.175, 0, 0, 0, 0, MID_RUBBER);
  for (const sz of [-1, 1]) {
    P(chamferBox(0.038, 0.24, 0.036, 0.009), COL.pad, 0, MAT_RUBBER, 0.530, -0.175, sz * 0.088, 0, -sz * 0.24, 0, MID_RUBBER);
  }
  P(chamferBox(0.046, 0.030, 0.22, 0.006), COL.boots, 0, MAT_RUBBER, 0.514, -0.11, 0, 0, 0, 0.12, MID_RUBBER);
  P(chamferBox(0.046, 0.030, 0.22, 0.006), COL.boots, 0, MAT_RUBBER, 0.514, -0.24, 0, 0, 0, -0.12, MID_RUBBER);
  P(chamferBox(0.022, 0.040, 0.046, 0.004), COL.steel, 0, MAT_STEEL, 0.489, -0.175, 0, 0, 0, 0, MID_STEEL);
  return bake(L, false);
}

// ---------------- Pose solver (no allocation: module-level scratch) ----------------
const _vx = new THREE.Vector3();
const _vy = new THREE.Vector3();
const _vz = new THREE.Vector3();
const _hit = { ang: NaN, kind: 0, weapon: -1, dist: 6.0 };
const _killEv = {
  found: false,
  weapon: -1,
  isHe: false,
  isHeadshot: false,
  isFlank: false,
  isMelee: false,
  isBackstab: false,
  helmetBreak: false,
  killerId: -1,
};
const _corpsePalms = new Float64Array(6);
const _corpseToes = new Float64Array(6);
const _cLowX = new Float64Array(9);
const _cLowG = new Float64Array(9);
const _cUpX = new Float64Array(10);
const _cUpG = new Float64Array(10);
function pushContactPoint(xs, gs, i, cY, sY, cT, sT, pad, px, py, pz) {
  const rx = cY * px + sY * pz;
  xs[i] = BODY_SCALE * (cT * rx + sT * py);
  gs[i] = BODY_SCALE * (-sT * rx + cT * py) - pad;
  return i + 1;
}
const _agById = new Array(32).fill(null);
const FALL_WALL_OFFSETS = [0.52, -0.52, 1.04, -1.04, 1.56, -1.56, 2.08, -2.08, 2.60, -2.60, Math.PI];

// Expressive death choreography classes (V3D-4)
const DC_STD = 0;
const DC_SG = 1;
const DC_DMR = 2;
const DC_MELEE = 3;
const DC_HEADSHOT = 4;
const DC_HE = 5;
const DC_PRONE = 6;
const DC_FLANK = 7;
const DC_NAMES = ['std', 'sg', 'dmr', 'melee', 'headshot', 'he', 'prone', 'flank'];

function corpseSeed(agentId, x, y) {
  let h = (Math.imul((agentId | 0) + 1, 0x9e3779b1) ^ Math.imul(Math.round(x * 4) | 0, 0x85ebca6b) ^ Math.imul(Math.round(y * 4) | 0, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  return h >>> 0;
}

// Places `obj` at p with its +Y axis exactly along y and its +X axis as close to the hint as possible.
function setBoneYX(obj, px, py, pz, yx, yy, yz, hx, hy, hz) {
  _vy.set(yx, yy, yz).normalize();
  _vx.set(hx, hy, hz);
  _vz.crossVectors(_vx, _vy);
  if (_vz.lengthSq() < 1e-8) _vz.set(_vy.y, -_vy.x, 0.0001).cross(_vy);
  _vz.normalize();
  _vx.crossVectors(_vy, _vz);
  _m4.makeBasis(_vx, _vy, _vz);
  obj.quaternion.setFromRotationMatrix(_m4);
  obj.position.set(px, py, pz);
}

// Places `obj` at p with its +X axis exactly along x and its +Y axis as close to the hint as possible.
function setBoneXY(obj, px, py, pz, xx, xy, xz, hx, hy, hz) {
  _vx.set(xx, xy, xz).normalize();
  _vy.set(hx, hy, hz);
  _vz.crossVectors(_vx, _vy);
  if (_vz.lengthSq() < 1e-8) _vz.set(0, 0, 1);
  _vz.normalize();
  _vy.crossVectors(_vz, _vx);
  _m4.makeBasis(_vx, _vy, _vz);
  obj.quaternion.setFromRotationMatrix(_m4);
  obj.position.set(px, py, pz);
}

// Orthonormal frame from yaw (about +Y, turning +X toward +Z), forward pitch and roll to the right.
// Writes forward, up, right into `out` (9 numbers).
const _frPelvis = new Float64Array(9);
const _frChest = new Float64Array(9);
const _frHead = new Float64Array(9);
function frame(out, yaw, pitch, roll) {
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  // pitch about Z, then roll about the pitched forward axis
  const fx = cp, fy = -sp;
  const ux = sp * cr, uy = cp * cr, uz = sr;
  const rx = -sp * sr, ry = -cp * sr, rz = cr;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  out[0] = fx * cy; out[1] = fy; out[2] = fx * sy;
  out[3] = ux * cy - uz * sy; out[4] = uy; out[5] = ux * sy + uz * cy;
  out[6] = rx * cy - rz * sy; out[7] = ry; out[8] = rx * sy + rz * cy;
}

// Two-bone IK. Root a, target t, segment lengths l1 / l2, pole hint h (where the middle joint
// bends toward). Writes the middle joint into _ik[0..2] and the reachable end into _ik[3..5];
// _ik[6] is how far the target was out of reach.
const _ik = new Float64Array(7);
function ik2(ax, ay, az, tx, ty, tz, l1, l2, hx, hy, hz) {
  let dx = tx - ax;
  let dy = ty - ay;
  let dz = tz - az;
  let d = Math.hypot(dx, dy, dz);
  if (d < 1e-5) {
    dx = 0; dy = -1; dz = 0; d = 1e-5;
  } else {
    const inv = 1 / d;
    dx *= inv; dy *= inv; dz *= inv;
  }
  const dc = clamp(d, Math.abs(l1 - l2) + 0.03, (l1 + l2) * 0.998);
  const along = (l1 * l1 - l2 * l2 + dc * dc) / (2 * dc);
  const h = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  const dot = hx * dx + hy * dy + hz * dz;
  let px = hx - dot * dx;
  let py = hy - dot * dy;
  let pz = hz - dot * dz;
  let pl = Math.hypot(px, py, pz);
  if (pl < 1e-5) {
    px = dy; py = -dx; pz = 0; pl = Math.hypot(px, py) || 1;
  }
  const k = h / pl;
  _ik[0] = ax + dx * along + px * k;
  _ik[1] = ay + dy * along + py * k;
  _ik[2] = az + dz * along + pz * k;
  _ik[3] = ax + dx * dc;
  _ik[4] = ay + dy * dc;
  _ik[5] = az + dz * dc;
  _ik[6] = Math.max(0, d - dc);
}

/**
 * Pose inputs, all in the body frame. `applyPose` reads them and places the 13 bones.
 * Torso: pelvis position + yaw/pitch/roll, chest and head yaw/pitch/roll (absolute).
 * Limbs: ankle and palm targets, toe direction, knee and elbow poles.
 */
function makePose() {
  return {
    px: 0, py: H_STAND, pz: 0, pYaw: 0, pPitch: 0, pRoll: 0,
    cYaw: 0, cPitch: 0, cRoll: 0, hYaw: 0, hPitch: 0, hRoll: 0,
    // feet: [L, R] x (ankle xyz, toe dir xyz, knee pole xyz)
    foot: new Float64Array(18),
    // hands: [L, R] x (palm xyz, elbow pole xyz)
    hand: new Float64Array(12),
    // outputs of solveTorso
    hip: new Float64Array(6), shoulder: new Float64Array(6), chest: new Float64Array(3), neck: new Float64Array(3),
    headTop: 0,
  };
}

// Torso joints from the torso angles (needed before the hand targets can be chosen).
function solveTorso(P) {
  frame(_frPelvis, P.pYaw, P.pPitch, P.pRoll);
  frame(_frChest, P.cYaw, P.cPitch, P.cRoll);
  frame(_frHead, P.hYaw, P.hPitch, P.hRoll);
  const f = _frPelvis;
  for (let s = 0; s < 2; s++) {
    const w = s ? HIP_W : -HIP_W;
    P.hip[s * 3] = P.px + f[6] * w;
    P.hip[s * 3 + 1] = P.py + f[7] * w;
    P.hip[s * 3 + 2] = P.pz + f[8] * w;
  }
  const cx = P.px + f[3] * SPINE;
  const cy = P.py + f[4] * SPINE;
  const cz = P.pz + f[5] * SPINE;
  P.chest[0] = cx; P.chest[1] = cy; P.chest[2] = cz;
  const c = _frChest;
  for (let s = 0; s < 2; s++) {
    const w = s ? SHOULDER_W : -SHOULDER_W;
    P.shoulder[s * 3] = cx + c[3] * SHOULDER_Y + c[6] * w;
    P.shoulder[s * 3 + 1] = cy + c[4] * SHOULDER_Y + c[7] * w;
    P.shoulder[s * 3 + 2] = cz + c[5] * SHOULDER_Y + c[8] * w;
  }
  P.neck[0] = cx + c[3] * NECK_Y;
  P.neck[1] = cy + c[4] * NECK_Y;
  P.neck[2] = cz + c[5] * NECK_Y;
  P.headTop = P.neck[1] + _frHead[4] * HEAD_TOP;
}

// Optional per-frame weapon-aligned forearm/wrist roll hint (zero-alloc; default weight 0 leaves corpses unchanged)
const _farmHint = new Float64Array(8);

// Places every bone. Call after solveTorso and after the limb targets are set.
function applyPose(bones, P) {
  const f = _frPelvis;
  const c = _frChest;
  const h = _frHead;
  setBoneXY(bones[B_PELVIS], P.px, P.py, P.pz, f[0], f[1], f[2], f[3], f[4], f[5]);
  setBoneXY(bones[B_CHEST], P.chest[0], P.chest[1], P.chest[2], c[0], c[1], c[2], c[3], c[4], c[5]);
  setBoneXY(bones[B_HEAD], P.neck[0], P.neck[1], P.neck[2], h[0], h[1], h[2], h[3], h[4], h[5]);
  for (let s = 0; s < 2; s++) {
    const o = s * 9;
    const hx = P.hip[s * 3], hy = P.hip[s * 3 + 1], hz = P.hip[s * 3 + 2];
    const kx = P.foot[o + 6], ky = P.foot[o + 7], kz = P.foot[o + 8];
    ik2(hx, hy, hz, P.foot[o], P.foot[o + 1], P.foot[o + 2], THIGH, SHIN, kx, ky, kz);
    const jx = _ik[0], jy = _ik[1], jz = _ik[2];
    const ex = _ik[3], ey = _ik[4], ez = _ik[5];
    setBoneYX(bones[s ? B_THIGH_R : B_THIGH_L], hx, hy, hz, hx - jx, hy - jy, hz - jz, kx, ky, kz);
    setBoneYX(bones[s ? B_SHIN_R : B_SHIN_L], jx, jy, jz, jx - ex, jy - ey, jz - ez, kx, ky, kz);
    // foot: toe direction, sole away from the shin
    setBoneXY(bones[s ? B_FOOT_R : B_FOOT_L], ex, ey, ez, P.foot[o + 3], P.foot[o + 4], P.foot[o + 5], jx - ex, jy - ey, jz - ez);
  }
  for (let s = 0; s < 2; s++) {
    const o = s * 6;
    const sx = P.shoulder[s * 3], sy = P.shoulder[s * 3 + 1], sz = P.shoulder[s * 3 + 2];
    ik2(sx, sy, sz, P.hand[o], P.hand[o + 1], P.hand[o + 2], UARM, FARM, P.hand[o + 3], P.hand[o + 4], P.hand[o + 5]);
    const jx = _ik[0], jy = _ik[1], jz = _ik[2];
    setBoneYX(bones[s ? B_UARM_R : B_UARM_L], sx, sy, sz, sx - jx, sy - jy, sz - jz, c[0], c[1], c[2]);
    const ho = s * 4;
    const hw = _farmHint[ho + 3];
    const xh = hw > 0 ? lerp(c[0], _farmHint[ho], hw) : c[0];
    const yh = hw > 0 ? lerp(c[1], _farmHint[ho + 1], hw) : c[1];
    const zh = hw > 0 ? lerp(c[2], _farmHint[ho + 2], hw) : c[2];
    setBoneYX(bones[s ? B_FARM_R : B_FARM_L], jx, jy, jz, jx - _ik[3], jy - _ik[4], jz - _ik[5], xh, yh, zh);
  }
}

// ---------------- Materials ----------------
const OPS_ENV_FALLBACK_GLSL = [
  '#include <lights_fragment_maps>',
  '#ifndef USE_ENVMAP',
  '  vec3 opsRefl = reflect(-geometryViewDir, geometryNormal);',
  '  vec3 opsSky = mix(vec3(0.06, 0.065, 0.075), vec3(0.18, 0.20, 0.24), smoothstep(-0.55, 0.04, opsRefl.y));',
  '  opsSky = mix(opsSky, vec3(0.56, 0.62, 0.72), smoothstep(-0.02, 0.82, opsRefl.y));',
  '  opsSky += vec3(0.86, 0.80, 0.72) * pow(max(saturate(dot(opsRefl, normalize(vec3(-0.55, 0.72, 0.42)))), 1e-4), mix(64.0, 5.0, roughnessFactor));',
  '  opsSky += vec3(0.58, 0.68, 0.82) * pow(max(saturate(dot(opsRefl, normalize(vec3(0.55, 0.52, -0.65)))), 1e-4), mix(24.0, 4.0, roughnessFactor));',
  '  radiance += opsSky * mix(0.24, 1.38, metalnessFactor) * (1.0 - roughnessFactor) * (1.0 - 0.48 * roughnessFactor);',
  '#endif',
].join('\n');

// Shared procedural PBR micro-detail GLSL chunk (unconditional sampling prevents branch mip-derivative seams!)
const OPS_DETAIL_DECL_GLSL = [
  'uniform sampler2D tRipstop;',
  'uniform sampler2D tGear;',
  'uniform sampler2D tHard;',
  'uniform sampler2D tCloth;',
  'uniform float uDetail;',
  'varying vec2 vTexUv;',
  'varying vec3 vViewTan;',
  'varying float vMatId;',
].join('\n');

const OPS_DETAIL_SAMPLE_GLSL = [
  'float opsMid = floor(vMatId + 0.5);',
  'float sGearMul = (opsMid > 11.5 && opsMid < 12.5) ? 1.4 : ((opsMid > 1.5 && opsMid < 2.5) ? 1.8 : ((opsMid > 6.5 && opsMid < 8.5) ? 1.35 : 1.0));',
  'float sHardMul = (opsMid > 2.5 && opsMid < 3.5) ? 1.25 : 1.0;',
  'float sClothMul = (opsMid > 3.5 && opsMid < 4.5) ? 1.6 : 1.0;',
  'vec4 sRip = texture2D(tRipstop, vTexUv);',
  'vec4 sGear = texture2D(tGear, vTexUv * sGearMul);',
  'vec4 sHard = texture2D(tHard, vTexUv * sHardMul);',
  'vec4 sCloth = texture2D(tCloth, vTexUv * sClothMul);',
  'vec4 dSmp = vec4(0.5, 0.5, 0.5, 0.5);',
  'float nAmp = 0.0;',
  'float albAmp = 0.0;',
  'float rBias = 0.0;',
  'float opsMod = 1.0;',
  'if (opsMid < 0.5) {',
  '  dSmp = sRip; nAmp = 0.18; albAmp = 0.12; rBias = (dSmp.a - 0.5) * 0.10; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '} else if (opsMid < 1.5) {',
  '  dSmp = sGear; nAmp = 0.44; albAmp = 0.30; rBias = (dSmp.a - 0.5) * 0.24; opsMod = 1.0 + (sGear.b - 0.5) * albAmp;',
  '} else if (opsMid < 2.5) {',
  '  dSmp = sGear; nAmp = 0.22; albAmp = 0.14; rBias = (sGear.a - 0.5) * 0.26; opsMod = 1.0 + (sGear.a - 0.5) * albAmp;',
  '} else if (opsMid < 3.5) {',
  '  dSmp = sHard; nAmp = 0.26; albAmp = 0.16; rBias = (sHard.a - 0.5) * 0.30; opsMod = 1.0 + (sHard.a - 0.5) * albAmp;',
  '} else if (opsMid < 4.5) {',
  '  dSmp = vec4(sRip.rg, sCloth.b, sCloth.a); nAmp = 0.04; albAmp = 0.04; rBias = (sCloth.a - 0.5) * 0.12 - 0.04; opsMod = 1.0 + (sCloth.a - 0.5) * 0.08;',
  '} else if (opsMid < 5.5) {',
  '  dSmp = sCloth; nAmp = 0.34; albAmp = 0.0; rBias = 0.06 + (dSmp.a - 0.5) * 0.12; opsMod = 1.0 + (dSmp.a - 0.5) * 0.28;',
  '} else if (opsMid < 6.5) {',
  '  dSmp = vec4(sRip.rg, sCloth.b, sCloth.a); nAmp = 0.18; albAmp = 0.0; rBias = 0.08; opsMod = mix(0.28, 1.24, sCloth.b);',
  '} else if (opsMid < 7.5) {',
  '  dSmp = sGear; nAmp = 0.30; albAmp = 0.22; rBias = (dSmp.a - 0.5) * 0.26; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '} else if (opsMid < 8.5) {',
  '  dSmp = sGear; nAmp = 0.22; albAmp = 0.18; rBias = (dSmp.a - 0.5) * 0.20; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '} else if (opsMid < 9.5) {',
  '  dSmp = sHard; nAmp = 0.24; albAmp = 0.14; rBias = (sHard.a - 0.5) * 0.26; opsMod = 1.0 + (sHard.a - 0.5) * albAmp;',
  '} else if (opsMid < 10.5) {',
  '  dSmp = sHard; nAmp = 0.22; albAmp = 0.12; rBias = (sHard.a - 0.5) * 0.24; opsMod = 1.0 + (sHard.a - 0.5) * albAmp;',
  '} else if (opsMid < 11.5) {',
  '  dSmp = vec4(sRip.rg, sHard.b, sHard.a); nAmp = 0.12; albAmp = 0.0; rBias = (sHard.a - 0.5) * 0.22; opsMod = mix(0.56, 1.30, sHard.b);',
  '} else if (opsMid < 12.5) {',
  '  dSmp = sGear; nAmp = 0.20; albAmp = 0.18; rBias = (dSmp.a - 0.5) * 0.22; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '} else if (opsMid > 13.5 && opsMid < 14.5) {',
  '  dSmp = sGear; nAmp = 0.42; albAmp = 0.32; rBias = (dSmp.a - 0.5) * 0.24; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '} else if (opsMid > 14.5) {',
  '  dSmp = sGear; nAmp = 0.30; albAmp = 0.22; rBias = (dSmp.a - 0.5) * 0.18; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '}',
  'diffuseColor.rgb *= opsMod;',
  'float opsIsSkin = step(3.5, opsMid) * step(opsMid, 4.5);',
  'float opsIsKnit = step(4.5, opsMid) * step(opsMid, 6.5);',
  'float opsIsHelmet = step(1.5, opsMid) * step(opsMid, 3.5);',
  'float opsIsAltyn = step(2.5, opsMid) * step(opsMid, 3.5);',
  'float opsIsGun = step(8.5, opsMid) * step(opsMid, 9.5);',
  'float opsIsSteel = step(9.5, opsMid) * step(opsMid, 10.5);',
  'float opsIsMet = opsIsAltyn + opsIsGun + opsIsSteel;',
  'float metWear = smoothstep(0.68, 0.96, dSmp.a) * opsIsMet;',
  // Grounded oiled-gunmetal micro-sheen: keep black parkerized firearms dark & convey handling wear via roughness polish
  'diffuseColor.rgb *= 1.0 + metWear * (opsIsAltyn * 0.22 + opsIsSteel * 0.14 + opsIsGun * 0.08);',
  'diffuseColor.rgb += vec3(0.018, 0.019, 0.022) * metWear * (opsIsAltyn + opsIsSteel * 0.65);',
  'rBias -= metWear * (opsIsGun * 0.16 + opsIsAltyn * 0.14 + opsIsSteel * 0.12);',
].join('\n');

const OPS_NORM_PERTURB_GLSL = [
  '#include <normal_fragment_maps>',
  'if (uDetail > 0.01 && nAmp > 0.01) {',
  '  vec2 txy = (dSmp.rg * 2.0 - 1.0) * (nAmp * uDetail);',
  '  vec3 opsRefTan = abs(normal.x) > 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);',
  '  vec3 opsRawTan = vViewTan - normal * dot(vViewTan, normal);',
  '  vec3 vt = normalize(dot(opsRawTan, opsRawTan) > 1e-6 ? opsRawTan : (opsRefTan - normal * dot(opsRefTan, normal)));',
  '  vec3 vb = cross(normal, vt);',
  '  vec3 opsNPert = normal + vt * txy.x + vb * txy.y;',
  '  float opsNLen = length(opsNPert);',
  '  normal = opsNLen > 1e-4 ? opsNPert / opsNLen : normal;',
  '}',
].join('\n');

let _fallbackDataTex = null;
function getFallbackDataTex() {
  if (!_fallbackDataTex) {
    const d = new Uint8Array([128, 128, 128, 128]);
    _fallbackDataTex = new THREE.DataTexture(d, 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    _fallbackDataTex.colorSpace = THREE.NoColorSpace;
    _fallbackDataTex.needsUpdate = true;
  }
  return _fallbackDataTex;
}

function resolvePbrTex(pbrTextures) {
  const fb = getFallbackDataTex();
  return {
    tRipstop: (pbrTextures && pbrTextures.tRipstop) || fb,
    tGear: (pbrTextures && pbrTextures.tGear) || fb,
    tHard: (pbrTextures && pbrTextures.tHard) || fb,
    tCloth: (pbrTextures && pbrTextures.tCloth) || fb,
  };
}

function makeRigMaterial(rimHex, rimGain, dead, pbrTextures, sharedDetail) {
  const tex = resolvePbrTex(pbrTextures);
  const u = {
    uRim: { value: new THREE.Color(rimHex).multiplyScalar(rimGain) },
    uFlash: { value: 0 },
    uFlashCol: { value: new THREE.Color(1, 1, 1) },
    uWound: { value: 0 },
    uBlind: { value: 0 },
    uTime: { value: 0 },
    uDead: { value: dead ? 1 : 0 },
    uGlow: { value: HDR.teamGlow },
    uDetail: sharedDetail || { value: 1.0 },
    tRipstop: { value: tex.tRipstop },
    tGear: { value: tex.tGear },
    tHard: { value: tex.tHard },
    tCloth: { value: tex.tCloth },
  };
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1.0, metalness: 1.0 });
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uRim = u.uRim;
    sh.uniforms.uFlash = u.uFlash;
    sh.uniforms.uFlashCol = u.uFlashCol;
    sh.uniforms.uWound = u.uWound;
    sh.uniforms.uBlind = u.uBlind;
    sh.uniforms.uTime = u.uTime;
    sh.uniforms.uDead = u.uDead;
    sh.uniforms.uGlow = u.uGlow;
    sh.uniforms.uDetail = u.uDetail;
    sh.uniforms.tRipstop = u.tRipstop;
    sh.uniforms.tGear = u.tGear;
    sh.uniforms.tHard = u.tHard;
    sh.uniforms.tCloth = u.tCloth;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 pbr;\nattribute vec2 aTexUv;\nattribute vec3 aTan;\nattribute float aMatId;\nvarying vec3 vPbr;\nvarying vec3 vBodyPos;\nvarying float vIsHead;\nvarying vec2 vTexUv;\nvarying vec3 vViewTan;\nvarying float vMatId;')
      .replace('#include <begin_vertex>', [
        '#include <begin_vertex>',
        'vPbr = pbr;',
        'vBodyPos = position;',
        'vTexUv = aTexUv;',
        'vMatId = aMatId;',
        '#ifdef USE_SKINNING',
        'vIsHead = step(1.5, skinIndex.x) * step(skinIndex.x, 2.5);',
        '#else',
        'vIsHead = 0.0;',
        '#endif',
      ].join('\n'))
      // Every vertex follows exactly one bone (see bake): one bone-matrix fetch instead of
      // the stock four-influence blend. Transform normal AND tangent by opsBone -> normalMatrix!
      .replace('#include <skinbase_vertex>', '#ifdef USE_SKINNING\nmat4 opsBone = bindMatrixInverse * getBoneMatrix(skinIndex.x) * bindMatrix;\n#endif')
      .replace('#include <skinnormal_vertex>', [
        '#ifdef USE_SKINNING',
        'objectNormal = (opsBone * vec4(objectNormal, 0.0)).xyz;',
        'vec3 opsObjTan = (opsBone * vec4(aTan, 0.0)).xyz;',
        '#else',
        'vec3 opsObjTan = aTan;',
        '#endif',
        'vViewTan = normalMatrix * opsObjTan;',
      ].join('\n'))
      .replace('#include <skinning_vertex>', '#ifdef USE_SKINNING\ntransformed = (opsBone * vec4(transformed, 1.0)).xyz;\n#endif');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', [
        '#include <common>',
        'uniform vec3 uRim;',
        'uniform float uFlash;',
        'uniform vec3 uFlashCol;',
        'uniform float uWound;',
        'uniform float uBlind;',
        'uniform float uTime;',
        'uniform float uDead;',
        'uniform float uGlow;',
        'varying vec3 vPbr;',
        'varying vec3 vBodyPos;',
        'varying float vIsHead;',
        OPS_DETAIL_DECL_GLSL,
      ].join('\n'))
      .replace('#include <color_fragment>', [
        '#include <color_fragment>',
        OPS_DETAIL_SAMPLE_GLSL,
        // Stain only porous fabric/gear/leather/skin (excludes helmets 2/3, rubber 8, metal 9/10, wood 11, polymer 12, optic 13).
        'float opsStainable = clamp(step(opsMid, 1.5) + step(3.5, opsMid) * step(opsMid, 7.5) + step(13.5, opsMid), 0.0, 1.0);',
        'float opsWoundWeight = opsStainable * mix(1.0, 0.35, vIsHead * step(3.5, opsMid) * step(opsMid, 4.5));',
        'float opsLum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));',
        'float deadGrime = 0.0;',
        'if (uDead > 0.01) {',
        '  vec3 deadBase = mix(diffuseColor.rgb, vec3(opsLum), 0.58);',
        '  deadBase *= mix(0.56, 0.42, smoothstep(0.06, 0.35, opsLum)) * vec3(1.04, 0.94, 0.86);',
        '  vec3 dgP = vBodyPos + 0.045 * sin(vBodyPos.yzx * 13.7 + vec3(1.7, 2.9, 0.6));',
        '  float dgA = 0.5 + 0.5 * sin(dgP.x * 10.3 + dgP.y * 7.9 + 1.1) * cos(dgP.z * 11.4 - dgP.y * 8.6);',
        '  float dgB = 0.5 + 0.5 * sin(dgP.x * 21.7 - dgP.z * 17.3 + 2.3) * cos(dgP.y * 19.1 + dgP.x * 12.9);',
        '  float dgNoise = dgA * 0.60 + dgB * 0.40;',
        '  deadGrime = smoothstep(0.56, 0.84, dgNoise) * opsWoundWeight * (1.0 - step(0.5, vPbr.x));',
        '  deadBase = mix(deadBase, vec3(0.042, 0.004, 0.004), deadGrime * 0.78);',
        '  diffuseColor.rgb = mix(diffuseColor.rgb, deadBase, uDead);',
        '}',
        'float woundMask = 0.0;',
        'if (uWound > 0.001 && uDead < 0.5 && opsWoundWeight > 0.01 && vPbr.x < 0.5) {',
        '  float wA = 0.5 + 0.5 * sin(vBodyPos.x * 13.5 + vBodyPos.y * 9.0 + 0.7) * cos(vBodyPos.z * 14.0 - vBodyPos.y * 11.5);',
        '  float wB = 0.5 + 0.5 * sin(vBodyPos.x * 27.0 - vBodyPos.z * 21.0) * cos(vBodyPos.y * 23.0 + vBodyPos.x * 16.0);',
        '  float wNoise = wA * 0.65 + wB * 0.35;',
        '  float wThresh = mix(0.76, 0.24, uWound);',
        '  woundMask = smoothstep(wThresh, wThresh + 0.14, wNoise) * uWound * opsWoundWeight;',
        '  vec3 wCol = mix(vec3(0.28, 0.014, 0.016), vec3(0.065, 0.004, 0.005), smoothstep(wThresh + 0.10, wThresh + 0.34, wNoise));',
        '  diffuseColor.rgb = mix(diffuseColor.rgb, wCol, woundMask * 0.90);',
        '}',
        'vec3 opsBase = diffuseColor.rgb;',
        // Branchlessly decode semantic uFlashCol into grounded saturated core tint (0.08..0.20 max, never mannequin whiteout)
        'float flIsDink = step(0.85, uFlashCol.r) * step(0.75, uFlashCol.g) * (1.0 - step(0.72, uFlashCol.b));',
        'float flIsArmor = (1.0 - step(0.75, uFlashCol.r)) * step(0.82, uFlashCol.b);',
        'float flIsFlesh = step(0.85, uFlashCol.r) * (1.0 - step(0.68, uFlashCol.g));',
        'vec3 flCoreTint = mix(vec3(0.82, 0.86, 0.92), vec3(0.46, 0.045, 0.055), flIsFlesh);',
        'flCoreTint = mix(flCoreTint, vec3(0.14, 0.42, 0.68), flIsArmor);',
        'flCoreTint = mix(flCoreTint, vec3(0.78, 0.50, 0.10), flIsDink);',
        'float flCoreAmt = uFlash * mix(0.12, 0.20, clamp(flIsFlesh + flIsDink * 0.5, 0.0, 1.0)) * mix(1.0, 0.40 + 0.60 * vIsHead, flIsDink);',
        'diffuseColor.rgb = mix(diffuseColor.rgb, flCoreTint, clamp(flCoreAmt, 0.0, 0.20));',
      ].join('\n'))
      .replace('#include <normal_fragment_maps>', OPS_NORM_PERTURB_GLSL)
      .replace('#include <roughnessmap_fragment>', [
        '#include <roughnessmap_fragment>',
        'float toksvigLift = (1.0 - uDetail) * nAmp * 0.12;',
        'roughnessFactor = clamp(mix(vPbr.y + rBias + toksvigLift, 0.88, uDead * 0.75), 0.08, 1.0);',
        'roughnessFactor = mix(roughnessFactor, 0.38, deadGrime * uDead * 0.82);',
        'roughnessFactor = mix(roughnessFactor, 0.26, woundMask * 0.68);',
      ].join('\n'))
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = clamp(vPbr.z, 0.0, 1.0);')
      .replace('#include <emissivemap_fragment>', [
        '#include <emissivemap_fragment>',
        'totalEmissiveRadiance += opsBase * vPbr.x * uGlow * (1.0 - uDead * 0.9);',
        'float bStrobe = 0.68 + 0.32 * sin(uTime * 14.0);',
        'float bHead = uBlind * (1.0 - uDead) * vIsHead;',
        'float bGlow = bHead * bStrobe;',
        'if (bHead > 0.01) {',
        '  float frontGoggles = smoothstep(0.05, 0.16, vBodyPos.x);',
        '  float upperHelmet = smoothstep(0.10, 0.26, vBodyPos.y);',
        '  totalEmissiveRadiance += vec3(2.8, 2.7, 2.4) * (vPbr.x * 1.9 * bGlow);',
        '  totalEmissiveRadiance += vec3(2.1, 2.05, 1.9) * (frontGoggles * 0.42 + upperHelmet * 0.24) * bGlow;',
        '}',
      ].join('\n'))
      .replace('#include <lights_physical_fragment>', 'diffuseColor.rgb *= mix(0.84, 1.04, smoothstep(-0.7, 0.65, normal.y));\n#include <lights_physical_fragment>')
      .replace('#include <lights_fragment_begin>', [
        '#include <lights_fragment_begin>',
        'float opsNdv = saturate(dot(normal, geometryViewDir));',
        // Subtle grazing team rim masked OFF on skin and firearms/optics (zero neon robot outlines!)
        'float opsRim = smoothstep(0.66, 0.97, 1.0 - opsNdv);',
        'opsRim *= 0.22 + 0.78 * smoothstep(-0.15, 0.75, normal.y);',
        'opsRim *= (1.0 - opsIsSkin) * (1.0 - step(0.50, metalnessFactor));',
        'totalEmissiveRadiance += uRim * opsRim * (1.0 - uDead);',
        // Grazing kinetic shock-rim hit flash (replaces flat pastel washout)
        'if (uFlash > 0.001) {',
        '  float flFres = pow(max(1.0 - opsNdv, 1e-4), 2.8);',
        '  float flFresSharp = pow(max(1.0 - opsNdv, 1e-4), 4.2);',
        '  float flKeyAlign = pow(max(saturate(dot(normal, normalize(vec3(-0.55, 0.72, 0.42)))), 1e-4), 3.0);',
        '  vec3 flRimTint = mix(vec3(0.85, 0.88, 0.92), vec3(0.92, 0.045, 0.055), flIsFlesh);',
        '  flRimTint = mix(flRimTint, vec3(0.30, 0.78, 1.05), flIsArmor);',
        '  flRimTint = mix(flRimTint, vec3(1.20, 0.80, 0.16), flIsDink);',
        '  float flHeadMask = mix(1.0, 0.18 + 0.82 * vIsHead, flIsDink);',
        '  totalEmissiveRadiance += flRimTint * (uFlash * flHeadMask * (flFres * 0.58 + flFresSharp * 0.95 + flKeyAlign * 0.24));',
        '}',
        // Warm subtle subsurface wrap on human skin + wool/shemagh grazing fuzz + Kevlar dome rim
        'totalEmissiveRadiance += diffuseColor.rgb * vec3(0.32, 0.085, 0.045) * opsIsSkin * (1.0 - uDead) * (0.28 + 0.42 * smoothstep(-0.2, 0.6, -normal.y));',
        'totalEmissiveRadiance += diffuseColor.rgb * (0.22 * opsIsKnit * (1.0 - uDead) * pow(max(1.0 - opsNdv, 1e-4), 3.0));',
        'totalEmissiveRadiance += vec3(0.05, 0.06, 0.075) * opsIsHelmet * (1.0 - uDead) * pow(max(1.0 - opsNdv, 1e-4), 3.2);',
        'if (bHead > 0.01) {',
        '  float topRim = smoothstep(0.14, 0.28, vBodyPos.y);',
        '  totalEmissiveRadiance += vec3(2.35, 2.30, 2.10) * (opsRim * topRim * 1.35 * bGlow);',
        '}',
      ].join('\n'))
      .replace('#include <lights_fragment_maps>', OPS_ENV_FALLBACK_GLSL);
  };
  m.customProgramCacheKey = () => 'opsRigV3';
  return m;
}

// Single-bone B_HEAD transparent polycarbonate ballistic visor, CBRN lens & eye-pro builder!
function buildVisorGeometry(team, role, helmet) {
  const isBlue = team === 1;
  const parts = [];
  const pushV = (g, hex, rimEdge, alpha, px = 0, py = 0, pz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) => {
    _e.set(rx, ry, rz); _q.setFromEuler(_e); _p.set(px, py, pz); _s.set(sx, sy, sz);
    _m4.compose(_p, _q, _s); g.applyMatrix4(_m4);
    parts.push({ g, hex, rimEdge, alpha });
  };
  if (isBlue && helmet && role === 0) {
    // CT Breacher: sleek clear curved polycarbonate riot face-shield visor with subtle beveled edge (no thick white border!)
    pushV(new THREE.CylinderGeometry(0.214, 0.216, 0.214, 28, 2, true, Math.PI * 0.5 - 1.00, 2.00), 0xc4d8eb, 0.0, 0.10, 0.006, HEAD_C - 0.022, 0, 0, 0, 0, 1.03, 1.0, 1.02);
    // Subtle dark-tinted beveled bottom edge lip & slim side edge bevels
    pushV(new THREE.CylinderGeometry(0.215, 0.215, 0.007, 28, 1, true, Math.PI * 0.5 - 1.00, 2.00), 0x8ca0b2, 0.18, 0.28, 0.006, HEAD_C - 0.128, 0, 0, 0, 0, 1.03, 1.0, 1.02);
    for (const sz of [-1, 1]) {
      const a = sz * 1.00;
      pushV(new THREE.CylinderGeometry(0.0025, 0.0025, 0.214, 6), 0x687a8c, 0.14, 0.24, 0.006 + Math.cos(a) * 0.220, HEAD_C - 0.022, Math.sin(a) * 0.219);
    }
  } else if (isBlue && helmet && role === 1) {
    // CT Smoker: panoramic curved clear-smoke Avon FM53 respirator visor (matte gasket moved to body geometry)
    pushV(new THREE.CylinderGeometry(0.168, 0.166, 0.088, 22, 1, true, Math.PI * 0.5 - 0.82, 1.64), 0x8ea9bf, 0.12, 0.22, 0.012, HEAD_C + 0.006, 0);
  } else if (isBlue && helmet && role === 2) {
    // CT Scout: low-profile curved ballistic tactical goggles
    pushV(new THREE.CylinderGeometry(0.164, 0.164, 0.058, 20, 1, true, Math.PI * 0.5 - 0.74, 1.48), 0x92aec6, 0.10, 0.22, 0.014, HEAD_C + 0.012, 0);
  } else if (isBlue && !helmet) {
    // CT bare head: slim clear ballistic shooting glasses fitted tightly under matte-polymer brow frame
    pushV(new THREE.CylinderGeometry(0.160, 0.160, 0.034, 18, 1, true, Math.PI * 0.5 - 0.68, 1.36), 0x9cb8d0, 0.08, 0.14, 0.014, HEAD_C + 0.018, 0);
  } else if (!isBlue && helmet && role === 0) {
    // T Breacher: Altyn / Rys-T dark smoked armored slit polycarbonate glass
    pushV(new THREE.CylinderGeometry(0.208, 0.208, 0.048, 20, 1, true, Math.PI * 0.5 - 0.76, 1.52), 0x25282a, 0.20, 0.68, 0.008, HEAD_C + 0.012, 0, 0, 0, 0, 1.03, 1.0, 1.02);
  } else if (!isBlue && helmet && role === 1) {
    // T Smoker: darkened circular Soviet GP-5 / PMK glass eye lenses cleanly inside steel bezels
    for (const sz of [-1, 1]) {
      pushV(new THREE.CircleGeometry(0.034, 14), 0x232d27, 0.18, 0.72, 0.171, HEAD_C + 0.010, sz * 0.050, 0, Math.PI / 2 - sz * 0.24, 0);
    }
  } else if (!isBlue && helmet && role === 2) {
    // T Scout: dark amber wrap-around ballistic dust goggle lens locked strictly inside frame rings
    pushV(new THREE.CylinderGeometry(0.166, 0.165, 0.046, 18, 1, true, Math.PI * 0.5 - 0.68, 1.36), 0x3a2a1c, 0.14, 0.52, 0.010, HEAD_C + 0.014, 0, 0, 0, 0, 1.02, 1.0, 1.0);
  }
  if (parts.length === 0) return null;
  let n = 0; let ni = 0;
  for (const pt of parts) {
    n += pt.g.attributes.position.count;
    ni += pt.g.index ? pt.g.index.count : pt.g.attributes.position.count;
  }
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const pbr = new Float32Array(n * 3);
  const rim = new Float32Array(n * 2); // [rimEdge, baseAlpha]
  const sIdx = new Uint16Array(n * 4);
  const sWt = new Float32Array(n * 4);
  const idx = new Uint16Array(ni);
  let o = 0; let io = 0;
  for (const pt of parts) {
    const { g, hex, rimEdge, alpha } = pt;
    const pa = g.attributes.position;
    const na = g.attributes.normal;
    _tmpCol.setHex(hex);
    for (let v = 0; v < pa.count; v++) {
      const k = (o + v) * 3;
      pos[k] = pa.getX(v); pos[k + 1] = pa.getY(v); pos[k + 2] = pa.getZ(v);
      nor[k] = na.getX(v); nor[k + 1] = na.getY(v); nor[k + 2] = na.getZ(v);
      col[k] = _tmpCol.r; col[k + 1] = _tmpCol.g; col[k + 2] = _tmpCol.b;
      pbr[k] = 0.0; pbr[k + 1] = 0.08; pbr[k + 2] = 0.15;
      rim[(o + v) * 2] = rimEdge; rim[(o + v) * 2 + 1] = alpha;
      sIdx[(o + v) * 4] = B_HEAD; sWt[(o + v) * 4] = 1;
    }
    const ia = g.index;
    const nI = ia ? ia.count : pa.count;
    for (let k = 0; k < nI; k++) idx[io + k] = o + (ia ? ia.getX(k) : k);
    io += nI; o += pa.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('pbr', new THREE.BufferAttribute(pbr, 3));
  out.setAttribute('aVisor', new THREE.BufferAttribute(rim, 2));
  out.setAttribute('skinIndex', new THREE.BufferAttribute(sIdx, 4));
  out.setAttribute('skinWeight', new THREE.BufferAttribute(sWt, 4));
  out.computeBoundingSphere();
  return out;
}

function makeVisorMaterial() {
  const m = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.05,
    metalness: 0.15,
    transparent: true,
    opacity: 0.99,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aVisor;\nvarying vec2 vVisor;\nvarying vec3 vLocalV;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvVisor = aVisor;\nvLocalV = position;')
      .replace('#include <skinbase_vertex>', '#ifdef USE_SKINNING\nmat4 opsBone = bindMatrixInverse * getBoneMatrix(skinIndex.x) * bindMatrix;\n#endif')
      .replace('#include <skinnormal_vertex>', '#ifdef USE_SKINNING\nobjectNormal = (opsBone * vec4(objectNormal, 0.0)).xyz;\n#endif')
      .replace('#include <skinning_vertex>', '#ifdef USE_SKINNING\ntransformed = (opsBone * vec4(transformed, 1.0)).xyz;\n#endif');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vVisor;\nvarying vec3 vLocalV;')
      .replace('#include <lights_fragment_maps>', OPS_ENV_FALLBACK_GLSL)
      .replace('#include <opaque_fragment>', [
        'vec3 vDir = geometryViewDir;',
        'float vNdv = abs(dot(normal, vDir));',
        // View-dependent Schlick Fresnel (R0=0.045) + curved softbox key/fill specular lobes (no painted zebra stripes!)
        'float schlick = 0.045 + 0.955 * pow(max(1.0 - vNdv, 1e-4), 3.8);',
        'float isDarkTint = step(0.52, vVisor.y);',
        'vec3 vRefl = reflect(-vDir, normal);',
        'float keyLobe = pow(max(saturate(dot(vRefl, normalize(vec3(-0.55, 0.72, 0.42)))), 1e-4), mix(42.0, 64.0, isDarkTint));',
        'float fillLobe = pow(max(saturate(dot(vRefl, normalize(vec3(0.55, 0.46, -0.68)))), 1e-4), 22.0) * mix(0.45, 0.14, isDarkTint);',
        'float softbox = clamp(keyLobe + fillLobe, 0.0, 1.0);',
        'float rimHi = vVisor.x;',
        'vec3 skyGlint = mix(vec3(0.68, 0.78, 0.90), vec3(0.84, 0.90, 0.96), rimHi);',
        'skyGlint = mix(skyGlint, vec3(0.24, 0.27, 0.30), isDarkTint * 0.72);',
        'float glareAmt = clamp(schlick * mix(0.64, 0.32, isDarkTint) + softbox * mix(0.54, 0.24, isDarkTint) + rimHi * mix(0.16, 0.12, isDarkTint), 0.0, 0.88);',
        'outgoingLight = mix(outgoingLight * mix(1.0, 0.42, isDarkTint), skyGlint, glareAmt);',
        'float outAlpha = clamp(vVisor.y + schlick * mix(0.42, 0.20, isDarkTint) + softbox * mix(0.36, 0.14, isDarkTint) + rimHi * 0.08, 0.08, 0.86);',
        'gl_FragColor = vec4(outgoingLight, outAlpha);',
      ].join('\n'));
  };
  m.customProgramCacheKey = () => 'opsVisorV1';
  return m;
}

function makePropMaterial(doubleSide = false, pbrTextures = null, sharedDetail = null) {
  const tex = resolvePbrTex(pbrTextures);
  const u = {
    uGlow: { value: HDR.teamGlow },
    uDetail: sharedDetail || { value: 1.0 },
    tRipstop: { value: tex.tRipstop },
    tGear: { value: tex.tGear },
    tHard: { value: tex.tHard },
    tCloth: { value: tex.tCloth },
  };
  const m = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 1.0,
    metalness: 1.0,
    side: doubleSide ? THREE.DoubleSide : THREE.FrontSide,
  });
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uGlow = u.uGlow;
    sh.uniforms.uDetail = u.uDetail;
    sh.uniforms.tRipstop = u.tRipstop;
    sh.uniforms.tGear = u.tGear;
    sh.uniforms.tHard = u.tHard;
    sh.uniforms.tCloth = u.tCloth;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 pbr;\nattribute vec2 aTexUv;\nattribute vec3 aTan;\nattribute float aMatId;\nvarying vec3 vPbr;\nvarying vec2 vTexUv;\nvarying vec3 vViewTan;\nvarying float vMatId;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPbr = pbr;\nvTexUv = aTexUv;\nvMatId = aMatId;\nvViewTan = normalMatrix * aTan;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uGlow;\nvarying vec3 vPbr;\n' + OPS_DETAIL_DECL_GLSL)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + OPS_DETAIL_SAMPLE_GLSL)
      .replace('#include <normal_fragment_maps>', OPS_NORM_PERTURB_GLSL)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = clamp(vPbr.y + rBias + (1.0 - uDetail) * nAmp * 0.08, 0.08, 1.0);')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = clamp(vPbr.z, 0.0, 1.0);')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * vPbr.x * uGlow;')
      .replace('#include <lights_physical_fragment>', 'diffuseColor.rgb *= mix(0.84, 1.04, smoothstep(-0.7, 0.65, normal.y));\n#include <lights_physical_fragment>')
      .replace('#include <lights_fragment_maps>', OPS_ENV_FALLBACK_GLSL);
  };
  m.customProgramCacheKey = () => (doubleSide ? 'opsPropDSV3' : 'opsPropV3');
  return m;
}

const DECAL_VS = `
varying vec2 vQ;
void main() {
  vQ = vec2(position.x, -position.y); // world (dx, dz) offsets
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const DECAL_FS = `
uniform vec3 uTeam;
uniform float uDashed;
uniform float uRing;
uniform float uAim;
uniform float uNotch;
uniform vec3 uStatusCol;
uniform float uStatus;
uniform float uReload;
uniform float uSelect;
uniform vec3 uSelectCol;
uniform float uTime;
uniform float uShadowR;
uniform float uShadowA;
uniform float uShadowLen;
uniform float uShadowOff;
uniform float uDropShadow;
varying vec2 vQ;
vec4 over(vec4 acc, vec3 c, float a) {
  return vec4(c * a + acc.rgb * (1.0 - a), a + acc.a * (1.0 - a));
}
float band(float r, float aw, float r0, float r1) {
  return smoothstep(r0 - aw, r0 + aw, r) * (1.0 - smoothstep(r1 - aw, r1 + aw, r));
}
void main() {
  float r = length(vQ);
  float aw = max(fwidth(r), 1e-4) * 0.75;
  float ang = r > 1e-4 ? atan(vQ.y, vQ.x) : 0.0;
  vec4 acc = vec4(0.0);
  // 1. contact shadow blob: round under the feet, stretched back along the body when prone,
  //    plus directional drop shadow along -SUN_DIR on low-tier / SwiftShader (no shadow map)
  vec2 fwd = vec2(cos(uAim), sin(uAim));
  vec2 sq = vec2((dot(vQ, fwd) + uShadowOff) / uShadowLen, dot(vQ, vec2(-fwd.y, fwd.x)));
  float dSh = length(sq);
  float sh = uShadowA * clamp((1.0 - smoothstep(0.05, uShadowR * 0.58, dSh)) * 0.42
                            + (1.0 - smoothstep(0.12, uShadowR * 1.15, dSh)) * 0.58, 0.0, 1.0);
  if (uDropShadow > 0.01) {
    vec2 sDir = vec2(0.8, 0.6);
    float dropLen = mix(0.55, 0.22, clamp((uShadowLen - 1.0) / 0.8, 0.0, 1.0));
    vec2 dp = vec2((dot(vQ, sDir) - dropLen * 0.55) / (dropLen + 0.28), dot(vQ, vec2(-0.6, 0.8)) / 0.42);
    sh = max(sh, (1.0 - smoothstep(0.25, 1.0, length(dp))) * 0.36 * uDropShadow * (uShadowA / 0.72));
  }
  acc = over(acc, vec3(0.0), sh);
  // 2. team ring: solid (Blue) or dashed (Red), facing notch toward aim
  float ring = band(r, aw, 0.56, 0.665);
  float dashF = fract(ang / 6.2831853 * 14.0 + 0.25);
  float dash = smoothstep(0.0, 0.06, dashF) * (1.0 - smoothstep(0.5, 0.56, dashF));
  ring *= mix(1.0, dash, uDashed);
  float da = abs(mod(ang - uAim + 3.14159265, 6.2831853) - 3.14159265);
  float nt = clamp((r - 0.62) / 0.28, 0.0, 1.0);
  float notch = (1.0 - smoothstep(0.30 * (1.0 - nt) - 0.02, 0.30 * (1.0 - nt) + 0.02, da)) * band(r, aw, 0.6, 0.9) * uNotch;
  acc = over(acc, uTeam, clamp(ring * uRing + notch * 0.95, 0.0, 1.0));
  // 3. status ring (blind / suppressed / in cover)
  float st = band(r, aw, 0.95, 1.01) * uStatus;
  acc = over(acc, uStatusCol, st);
  // 4. reload arc: drains clockwise from north
  if (uReload >= 0.0) {
    float t = fract((r > 1e-4 ? atan(vQ.x, -vQ.y) : 0.0) / 6.2831853 + 1.0);
    float rb = band(r, aw, 1.06, 1.13);
    float on = 1.0 - smoothstep(uReload - 0.004, uReload + 0.004, t);
    acc = over(acc, vec3(0.0), rb * 0.55);
    acc = over(acc, vec3(0.92, 0.94, 0.97), rb * on * 0.95);
  }
  // 5. selection / follow reticle: four rotating brackets
  if (uSelect > 0.0) {
    float a2 = ang + uTime * 0.9;
    float seg = abs(fract(a2 / 6.2831853 * 4.0) - 0.5);
    float br = band(r, aw, 1.2, 1.28) * (1.0 - smoothstep(0.17, 0.2, seg));
    acc = over(acc, uSelectCol, br * uSelect);
  }
  gl_FragColor = acc;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const SIL_VS = `
#include <common>
#include <skinning_pars_vertex>
varying vec3 vN;
void main() {
  // one bone per vertex (see bake)
  mat4 opsBone = bindMatrixInverse * getBoneMatrix(skinIndex.x) * bindMatrix;
  vec3 objectNormal = (opsBone * vec4(normal, 0.0)).xyz;
  vec3 transformed = (opsBone * vec4(position, 1.0)).xyz;
  vec3 silN = normalMatrix * objectNormal;
  float silLen = length(silN);
  vN = silLen > 1e-4 ? silN / silLen : vec3(0.0, 1.0, 0.0);
  // Silhouettes are drawn before any operator body (see matSil), so only the environment can
  // hide them. The small pull toward the camera keeps a limb that rests on the floor from
  // counting as hidden by it.
  vec4 mv = modelViewMatrix * vec4(transformed, 1.0);
  mv.z += 0.14;
  gl_Position = projectionMatrix * mv;
}`;
const SIL_FS = `
uniform vec3 uColor;
varying vec3 vN;
void main() {
  float vNLen = length(vN);
  vec3 vNN = vNLen > 1e-4 ? vN / vNLen : vec3(0.0, 0.0, 1.0);
  float rim = 1.0 - abs(vNN.z);
  float a = 0.05 + 0.27 * rim * rim; // limbs overlap and add up
  gl_FragColor = vec4(uColor * a, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const HUD_VS = `
uniform vec2 uViewport;
uniform float uDpr;
uniform float uHudScale;
uniform vec2 uSize;
uniform vec2 uOffset;
varying vec2 vPx;
void main() {
  vec4 c = projectionMatrix * modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  vec2 ndc = c.xy / c.w;
  vec2 px = floor((ndc * 0.5 + 0.5) * uViewport + 0.5);
  vec2 local = (position.xy + 0.5) * uSize; // canonical css px, origin bottom-left
  px += (uOffset - uSize * 0.5 + local) * (uDpr * uHudScale);
  vPx = local;
  gl_Position = vec4(px / uViewport * 2.0 - 1.0, 0.0, 1.0);
}`;
const HUD_FS = `
uniform vec3 uTeam;
uniform float uHp;
uniform float uHpLag;
uniform float uArmor;
uniform float uArmorLag;
uniform float uHasArmor;
uniform float uRole;
uniform float uSmokes;
uniform float uHuman;
uniform float uLow;
varying vec2 vPx;
float box(vec2 p, vec2 a, vec2 b) {
  return step(a.x, p.x) * step(p.x, b.x) * step(a.y, p.y) * step(p.y, b.y);
}
void main() {
  vec2 p = vPx;
  vec4 col = vec4(0.0);
  // backing panel
  float back = box(p, vec2(6.0, 3.0), vec2(31.0, 11.0));
  col = mix(col, vec4(0.006, 0.008, 0.012, 0.86), back);
  // human: gold frame
  float frame = box(p, vec2(5.0, 2.0), vec2(32.0, 12.0)) * (1.0 - back);
  col = mix(col, vec4(0.98, 0.78, 0.05, 1.0), frame * uHuman);
  // HP row (3 px): team fill, white delayed-damage chunk, dark empty
  float bw = 23.0;
  float hpRow = box(p, vec2(7.0, 7.0), vec2(30.0, 10.0));
  float x = (p.x - 7.0) / bw;
  vec3 empty = vec3(0.045, 0.05, 0.06);
  vec3 hpC = x < uHp ? uTeam * (1.0 + 0.6 * uLow) : (x < uHpLag ? vec3(1.0) : empty);
  col = mix(col, vec4(hpC, 1.0), hpRow);
  // Armor row (2 px): steel
  float arRow = box(p, vec2(7.0, 4.0), vec2(30.0, 6.0)) * uHasArmor;
  vec3 arC = x < uArmor ? vec3(0.62, 0.66, 0.72) : (x < uArmorLag ? vec3(1.0) : empty);
  col = mix(col, vec4(arC, 1.0), arRow);
  // role glyph: Breacher square, Smoker circle, Scout diamond
  vec2 q = p - vec2(2.5, 7.0);
  float g;
  if (uRole < 0.5) g = step(max(abs(q.x), abs(q.y)), 2.3);
  else if (uRole < 1.5) g = step(length(q), 2.6);
  else g = step(abs(q.x) + abs(q.y), 3.0);
  float gOut;
  if (uRole < 0.5) gOut = step(max(abs(q.x), abs(q.y)), 3.3);
  else if (uRole < 1.5) gOut = step(length(q), 3.6);
  else gOut = step(abs(q.x) + abs(q.y), 4.2);
  col = mix(col, vec4(0.006, 0.008, 0.012, 0.9), gOut * (1.0 - g) * (1.0 - back));
  col = mix(col, vec4(uTeam, 1.0), g);
  // smoke pips under the bars
  for (int k = 0; k < 3; k++) {
    float on = step(float(k) + 0.5, uSmokes);
    float pip = box(p, vec2(7.0 + float(k) * 4.0, 0.0), vec2(9.0 + float(k) * 4.0, 2.0));
    col = mix(col, vec4(0.8, 0.83, 0.87, 1.0), pip * on);
  }
  if (col.a < 0.01) discard;
  gl_FragColor = vec4(col.rgb * col.a, col.a);
  #include <colorspace_fragment>
}`;

const CONE_VS = `
attribute vec2 aT;
varying float vT;
varying float vAng;
varying vec2 vXZ;
void main() {
  vT = aT.x;
  vAng = aT.y;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vXZ = wp.xz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const CONE_FS = `
uniform vec3 uColor;
uniform vec2 uOrigin;
uniform float uRange;
uniform float uStrength;
varying float vT;
varying float vAng;
varying vec2 vXZ;
void main() {
  float d = length(vXZ - uOrigin);
  float t = max(vT, 1e-3);
  float edgeDist = d * (1.0 / t - 1.0);
  float nearF = smoothstep(0.5, 2.2, d);
  float farF = 1.0 - smoothstep(uRange * 0.12, uRange * 1.0, d);
  float body = nearF * mix(0.18, 1.0, farF * farF);
  float aw = max(fwidth(edgeDist), 1e-4);
  float lat = abs(vAng / t);
  float sideFeather = 1.0 - smoothstep(0.74, 1.0, lat);
  float sideRim = smoothstep(0.84, 0.93, lat) * (1.0 - smoothstep(0.95, 1.0, lat)) * nearF * mix(0.22, 0.65, farF);
  float arcD = abs(fract(d / 6.0 + 0.5) - 0.5) * 6.0;
  float arc = (1.0 - smoothstep(0.0, 0.09 + max(fwidth(d), 1e-4) * 1.2, arcD)) * nearF * farF * 0.14;
  float scan = 0.94 + 0.06 * sin(d * 5.2);
  float edge = (1.0 - smoothstep(0.0, 0.14 + aw * 1.25, edgeDist)) * nearF * mix(0.38, 1.0, farF);
  float a = uStrength * max(max(body * 0.52 * scan + arc, edge * 0.68) * sideFeather, sideRim * 0.42);
  vec3 col = mix(uColor, vec3(0.88, 0.95, 1.0), edge * 0.28);
  // Max blending (see material): overlapping teammates never add up, the floor shows through
  gl_FragColor = vec4(col * a, 0.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const STAIN_FS = `
uniform float uA;
uniform vec3 uTeam;
uniform float uDashed;
uniform vec2 uDir;
uniform float uSeed;
uniform float uStyle;
uniform float uTrail;
varying vec2 vQ;

float sHash(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 43.17);
  return fract(p.x * p.y);
}
float sNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(sHash(i), sHash(i + vec2(1.0, 0.0)), u.x),
             mix(sHash(i + vec2(0.0, 1.0)), sHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float sFbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++) {
    v += a * sNoise(p);
    p = p * 2.07 + vec2(13.7, 7.9);
    a *= 0.5;
  }
  return v;
}

void main() {
  // Corpse-local coordinates (world metres): +fx = fall/exit/blast dir, -fx = trailing behind corpse, fz = lateral
  vec2 perp = vec2(-uDir.y, uDir.x);
  float fx = dot(vQ, uDir);
  float fz = dot(vQ, perp);
  float r = length(vQ);
  float aw = max(fwidth(r), 1e-4);
  float styleBlast = step(2.5, uStyle);
  float styleHead = step(0.5, uStyle) * (1.0 - step(1.5, uStyle));
  float styleFlank = step(1.5, uStyle) * (1.0 - step(2.5, uStyle));
  vec2 sd = vec2(uSeed * 19.3, uSeed * 37.7);

  // 1. Subtle grounding shadow under the body
  float shadowA = clamp(uA * 2.2, 0.0, 1.0) * (1.0 - smoothstep(0.18, 1.05, r)) * 0.34;

  // 2. Organic expanding arterial blood pool centered around the torso/shoulders
  float spread = mix(0.26, 1.0, pow(max(clamp(uA, 0.0, 1.0), 1e-4), 0.72));
  vec2 poolP = vec2(fx - 0.08, fz * mix(1.06, 0.92, styleBlast));
  vec2 warp = vec2(sFbm(poolP * 1.95 + sd), sFbm(poolP * 1.95 + sd + vec2(5.2, 1.3))) - 0.5;
  vec2 wp = poolP + warp * mix(0.38, 0.56, styleBlast);
  float poolBaseR = mix(0.74, 1.18, styleBlast) * spread;
  float nLobe = sFbm(wp * 2.3 + sd * 0.7);
  float nFine = sNoise(wp * 6.5 + sd * 1.9);
  float dPool = length(wp) - (poolBaseR + (nLobe - 0.48) * mix(0.46, 0.64, styleBlast) + (nFine - 0.5) * 0.18);
  float poolMask = 1.0 - smoothstep(-0.045, 0.045, dPool);

  // Secondary shoulder/head bleed lobe slightly forward along the body
  vec2 lobe2P = vec2(fx - 0.48, fz + (fract(uSeed * 7.1) - 0.5) * 0.30);
  float dLobe2 = length(lobe2P + warp * 0.28) - (mix(0.40, 0.72, styleHead + styleBlast * 0.8) * spread + (nFine - 0.5) * 0.16);
  float lobe2Mask = 1.0 - smoothstep(-0.04, 0.04, dLobe2);

  // 3. Trailing blood smear & drag streak behind the corpse (from impact point to resting torso)
  float trailLen = max(0.55, uTrail);
  float tAlong = clamp(-fx / trailLen, 0.0, 1.0);
  float trailReveal = smoothstep(0.0, 0.45, uA);
  float dragWidth = mix(0.30, 0.08, tAlong) * mix(1.0, 1.45, styleBlast);
  float streakN = sNoise(vec2(fx * 1.9 + uSeed * 11.0, fz * 11.0 + uSeed * 29.0));
  float streakN2 = sNoise(vec2(fx * 4.5 + uSeed * 5.0, fz * 18.0 + uSeed * 17.0));
  float inTrailX = smoothstep(0.18, -0.05, fx) * smoothstep(-trailLen - 0.18, -trailLen + 0.12, fx);
  float dragBody = smoothstep(dragWidth + 0.06, dragWidth * 0.25, abs(fz + (warp.y * 0.18)));
  float trailMask = inTrailX * dragBody * smoothstep(0.24, 0.72, streakN * 0.72 + streakN2 * 0.28) * trailReveal * 0.86;
  // Initial hit-point small puddle at the back of the trail
  vec2 origP = vec2(fx + trailLen * 0.82, fz * 1.15);
  float origD = length(origP + warp * 0.15) - (mix(0.22, 0.46, styleBlast) * trailReveal + (nFine - 0.5) * 0.08);
  float origMask = (1.0 - smoothstep(-0.035, 0.035, origD)) * 0.82;

  // 4. Directional arterial exit back-spatter fan (+fx side, beyond the fallen body / blast direction)
  float fanReveal = smoothstep(0.0, 0.32, uA);
  vec2 fanP = vec2(fx - 0.22, fz);
  float fanR = length(fanP);
  float fanAng = fanR > 1e-4 ? atan(fanP.y, fanP.x) : 0.0;
  float fanCone = mix(0.68, 1.35, styleFlank * 0.6 + styleBlast);
  float inFan = smoothstep(fanCone + 0.22, fanCone * 0.35, abs(fanAng)) * smoothstep(0.15, 0.36, fanR) * smoothstep(mix(1.45, 2.05, styleHead * 0.5 + styleBlast), 0.42, fanR);
  float rayN = sNoise(vec2(fanAng * 7.5 + uSeed * 41.0, fanR * 2.2 + uSeed * 13.0));
  float dropCell = sHash(floor(vec2(fanAng * 12.0 + uSeed * 19.0, fanR * 7.5 + uSeed * 23.0)));
  float dropLocal = length(fract(vec2(fanAng * 12.0 + uSeed * 19.0, fanR * 7.5 + uSeed * 23.0)) - 0.5);
  float fanDrops = smoothstep(0.32, 0.08, dropLocal) * step(mix(0.66, 0.46, styleHead * 0.4 + styleBlast * 0.6), dropCell);
  float fanStreaks = smoothstep(0.56, 0.78, rayN) * smoothstep(1.35, 0.35, fanR) * (0.65 + 0.35 * styleHead + 0.5 * styleBlast);
  float spatterMask = inFan * clamp(fanStreaks + fanDrops, 0.0, 1.0) * fanReveal;

  // Satellite micro-droplets scattered around the pool perimeter
  vec2 satGrid = vQ * 4.8 + sd * 0.5;
  float satH = sHash(floor(satGrid));
  float satD = length(fract(satGrid) - 0.5);
  float satMask = smoothstep(0.24, 0.06, satD) * step(mix(0.84, 0.70, styleBlast), satH) * smoothstep(1.85, 0.45, r) * fanReveal * 0.85;

  float blood = clamp(max(max(poolMask, lobe2Mask), max(max(trailMask, origMask), max(spatterMask, satMask))), 0.0, 1.0);
  // Meniscus thickening & depth shading: dark venous core, rich wet crimson body, glossy highlight toward NW sun
  float coreDepth = clamp(smoothstep(0.05, -0.35, min(dPool, dLobe2)), 0.0, 1.0);
  float meniscus = smoothstep(0.04, -0.02, min(dPool, dLobe2)) * smoothstep(-0.14, -0.02, min(dPool, dLobe2));
  vec2 sun2 = normalize(vec2(-0.6, -0.45));
  float wetSpec = pow(max(clamp(dot(normalize(poolP + warp * 0.3 + vec2(1e-4)), sun2), 0.0, 1.0), 1e-4), 5.0) * meniscus * (0.45 + 0.55 * (1.0 - clamp(uA * 0.35, 0.0, 0.35)));
  vec3 colVenous = vec3(0.020, 0.0012, 0.0018);
  vec3 colArterial = vec3(0.072, 0.0036, 0.0048);
  vec3 colSpec = vec3(0.18, 0.028, 0.032);
  vec3 bloodCol = mix(colArterial, colVenous, coreDepth * 0.72 + meniscus * 0.25);
  bloodCol = mix(bloodCol, colVenous * 0.85, clamp(trailMask * 0.45, 0.0, 0.45));
  bloodCol += colSpec * wetSpec * 0.42;
  float bloodA = blood * mix(0.86, 0.94, coreDepth);

  // 5. Muted tactical team perimeter ring for downed-IFF read (compensates sRGB lift under premultipliedAlpha)
  float ring = smoothstep(0.92 - aw, 0.92 + aw, r) * (1.0 - smoothstep(0.99 - aw, 0.99 + aw, r));
  float ang = r > 1e-4 ? atan(vQ.y, vQ.x) : 0.0;
  float dashF = fract(ang / 6.2831853 * 16.0);
  ring *= mix(1.0, step(dashF, 0.5), uDashed);
  vec3 ringC = mix(uTeam, vec3(dot(uTeam, vec3(0.299, 0.587, 0.114))), 0.35) * 0.22;
  float ra = ring * 0.20 * clamp(uA * 2.0, 0.0, 1.0);

  // Composite (premultiplied): shadow -> blood -> tactical ring
  vec4 acc = vec4(0.0, 0.0, 0.0, shadowA);
  acc = vec4(bloodCol * bloodA + acc.rgb * (1.0 - bloodA), bloodA + acc.a * (1.0 - bloodA));
  acc = vec4(ringC * ra + acc.rgb * (1.0 - ra), ra + acc.a * (1.0 - ra));
  if (acc.a < 0.004) discard;
  gl_FragColor = acc;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/**
 * @param {object} o
 * @param {THREE.Scene} o.scene
 * @param {THREE.WebGLRenderer} o.renderer
 * @param {Function} o.trackGeom
 * @param {Function} o.trackMat
 * @param {number} o.maxOperators
 * @param {number} o.maxDowned
 * @param {number} o.maxCones
 * @param {number} o.maxRays
 */
export function createOperators(o) {
  const { scene, renderer, camera, trackGeom, trackMat, pbrTextures = null } = o;
  const sharedDetail = { value: 1.0 };
  const isSolidTile = typeof o.isSolidTile === 'function' ? o.isSolidTile : () => false;
  const MAX_OPS = o.maxOperators;
  const MAX_DOWNED = o.maxDowned;
  const MAX_CONES = o.maxCones;
  const MAX_RAYS = o.maxRays;
  const castShadows = Boolean(renderer.shadowMap && renderer.shadowMap.enabled);

  // team index 0 = Red (Terrorist / Attack), team index 1 = Blue (Counter-Terrorist / Defend)
  const teamCol = [new THREE.Color(PALETTE.teamRed), new THREE.Color(PALETTE.teamBlue)];
  const teamEdgeCol = [new THREE.Color(PALETTE.teamRedEdge), new THREE.Color(PALETTE.teamBlueEdge)];
  const goldCol = new THREE.Color(0xfde047);
  const whiteCol = new THREE.Color(0xffffff);
  const fireCol = new THREE.Color(PALETTE.fireCore);
  const blindCol = new THREE.Color(0xffffff);

  // ---- shared geometries
  const bodyCache = new Map();
  function bodyGeom(team, role, helmet, backShield) {
    const key = `${team}|${role}|${helmet ? 1 : 0}|${backShield ? 1 : 0}`;
    let g = bodyCache.get(key);
    if (!g) {
      g = trackGeom(buildBodyGeometry(team, role, helmet, backShield));
      bodyCache.set(key, g);
    }
    return g;
  }
  const visorCache = new Map();
  function visorGeom(team, role, helmet) {
    const key = `${team}|${role}|${helmet ? 1 : 0}`;
    if (visorCache.has(key)) return visorCache.get(key);
    const g = buildVisorGeometry(team, role, helmet);
    if (g) trackGeom(g);
    visorCache.set(key, g);
    return g;
  }
  const matVisor = trackMat(makeVisorMaterial());
  const weaponGeoms = [0, 1].map((team) => [0, 1, 2, 3, 4].map((w) => trackGeom(buildWeaponGeometry(w, team, !(w === 0 || w === 1 || w === 2 || w === 3), !(w === 1 && team === 0), !(w === 3)))));
  const magGeoms = [0, 1].map((team) => [trackGeom(buildPumpForendGeometry(team)), ...[1, 2, 3].map((w) => trackGeom(buildMagGeometry(w, team))), null]);
  const akBoltGeom = trackGeom(buildAkBoltHandleGeometry());
  const pistolSlideGeoms = [0, 1].map((t) => trackGeom(buildPistolSlideGeometry(t)));
  const holsteredPistolGeoms = [0, 1].map((t) => trackGeom(buildHolsteredPistolGeometry(t)));
  const sheathedKnifeGeoms = [0, 1].map((t) => trackGeom(buildSheathedKnifeGeometry(t)));
  const throwCanisterGeoms = [0, 1, 2].map((k) => trackGeom(buildThrowCanisterGeometry(k)));
  const dropWeaponGeomsByTeam = [0, 1].map((t) => [0, 1, 2].map((w) => trackGeom(buildWeaponGeometry(w, t))));
  const clatterWeaponGeomsByTeam = [0, 1].map((t) => [
    dropWeaponGeomsByTeam[t][0],
    dropWeaponGeomsByTeam[t][1],
    dropWeaponGeomsByTeam[t][2],
    trackGeom(buildWeaponGeometry(3, t)),
    trackGeom(buildWeaponGeometry(4, t)),
  ]);
  const dropWeaponGeoms = dropWeaponGeomsByTeam[1];
  const clatterWeaponGeoms = clatterWeaponGeomsByTeam[1];
  const helmetPropGeoms = [0, 1].map((t) => trackGeom(buildPoppedHelmetGeometry(t)));
  const dropWeaponMat = trackMat(makePropMaterial(false, pbrTextures, sharedDetail));
  const decalGeom = trackGeom(new THREE.PlaneGeometry(2.8, 2.8));
  const hudGeom = trackGeom(new THREE.PlaneGeometry(1, 1));
  const stainGeom = trackGeom(new THREE.PlaneGeometry(4.4, 4.4));

  // Consolidated deployed ballistic shield: 2 meshes per active shield (baked chassis + smoked viewport pane)
  const shieldChassisGeoms = [0, 1].map((t) => trackGeom(buildShieldChassisGeometry(t)));
  const tShieldGlass = new THREE.PlaneGeometry(0.476, 0.252);
  tShieldGlass.rotateY(Math.PI / 2);
  tShieldGlass.translate(0.583, 0, 0);
  const shieldGlassGeoms = [
    trackGeom(tShieldGlass),
    trackGeom(new THREE.CylinderGeometry(0.608, 0.608, 0.248, 16, 1, true, Math.PI * 0.5 - 0.442, 0.884)),
  ];
  const matShieldChassis = trackMat(makePropMaterial(false, pbrTextures, sharedDetail));
  const matShieldGlass = trackMat(new THREE.MeshStandardMaterial({
    color: 0x263847,
    roughness: 0.06,
    metalness: 0.22,
    transparent: true,
    opacity: 0.99,
    side: THREE.DoubleSide,
    depthWrite: false,
  }));
  matShieldGlass.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <lights_fragment_maps>', OPS_ENV_FALLBACK_GLSL)
      .replace('#include <opaque_fragment>', [
        'vec3 vDir = geometryViewDir;',
        'float vNdv = clamp(abs(dot(normal, vDir)), 0.0, 1.0);',
        'float schlick = 0.08 + 0.92 * pow(max(1.0 - vNdv, 1e-4), 2.8);',
        'vec3 vRefl = reflect(-vDir, normal);',
        'float keyLobe = pow(clamp(dot(vRefl, normalize(vec3(-0.42, 0.72, 0.55))), 1e-4, 1.0), 28.0) * 0.85;',
        'float skyBand = pow(clamp(1.0 - abs(vRefl.y - 0.56 - vRefl.x * 0.22), 1e-4, 1.0), 10.0) * 0.34;',
        'float fillLobe = pow(clamp(dot(vRefl, normalize(vec3(0.55, 0.38, 0.74))), 1e-4, 1.0), 18.0) * 0.30;',
        'float softbox = clamp(keyLobe + skyBand + fillLobe, 0.0, 1.0);',
        'vec3 edgeTint = vec3(0.62, 0.80, 0.96);',
        'float glareAmt = clamp(schlick * 0.62 + softbox * 0.68, 0.0, 0.88);',
        'outgoingLight = mix(outgoingLight * 0.72, edgeTint, glareAmt);',
        'float outAlpha = clamp(0.26 + schlick * 0.50 + softbox * 0.36, 0.24, 0.86);',
        'gl_FragColor = vec4(outgoingLight, outAlpha);',
      ].join('\n'));
  };
  matShieldGlass.customProgramCacheKey = () => 'opsShieldGlassV1';

  // Corpse materials (desaturated, no rim) shared per team
  const matDead = [0, 1].map((t) => trackMat(makeRigMaterial(t === 1 ? PALETTE.teamBlue : PALETTE.teamRed, 0, true, pbrTextures, sharedDetail)));

  // See-through silhouettes (drawn only where something nearer hides the operator).
  // An articulated body hides parts of itself (a knee in front of the far ankle, the weapon
  // in front of the chest), which must not light up. So the silhouettes are queued with the
  // opaque objects (transparent: false, blended by hand) and ordered after the environment
  // but before every operator body: the depth buffer they test against holds walls and cover
  // only.
  const ORDER_SIL = 1;
  const ORDER_BODY = 2;
  const matSil = [0, 1].map((t) => trackMat(new THREE.ShaderMaterial({
    uniforms: { uColor: { value: teamCol[t].clone().multiplyScalar(1.15) } },
    vertexShader: SIL_VS,
    fragmentShader: SIL_FS,
    transparent: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, // premultiplied output
    blendDst: THREE.OneMinusSrcAlphaFactor,
    depthWrite: false,
    depthFunc: THREE.GreaterDepth,
  })));

  // Shared HUD viewport uniforms
  const hudViewport = { value: new THREE.Vector2(1, 1) };
  const hudDpr = { value: 1 };
  const uHudScale = { value: 1.0 };
  const _vp = new THREE.Vector2();

  // ---- per-agent-id motion state
  const motion = [];
  for (let i = 0; i < 32; i++) {
    motion.push({
      init: false, x: 0, y: 0, vx: 0, vz: 0, vxS: 0, vzS: 0, vxL: 0, vzL: 0, speed: 0,
      torsoYaw: 0, legYaw: 0, turnRate: 0, strideSign: 1, backW: 0,
      crouchK: 0, proneK: 0, proneDir: 0, moveK: 0, sprintK: 0, leanK: 0,
      brakeK: 0, brakeFwd: 1, brakeLat: 0, aFwdS: 0, aLatS: 0,
      tickX: 0, tickY: 0, tickLast: -1, tickAge: 0, tvx: 0, tvz: 0, tvxL: 0, tvzL: 0,
      vaultP: 0, reloadK: 0, shieldK: 0, blindK: 0,
      // gait: cycle phase, duty factor, crawl phase and the two feet (0 = left, 1 = right)
      gph: 0, gduty: 0.6, crawlPh: 0,
      ftx: new Float64Array(2), ftz: new Float64Array(2), fty: new Float64Array(2), // ankle ground point (world) + lift
      fsx: new Float64Array(2), fsz: new Float64Array(2), fs0: new Float64Array(2), // swing start
      fmode: new Uint8Array(2), // 0 planted, 1 gait swing, 2 settling step
      froll: new Float64Array(2), fsw: new Float64Array(2), fswW: new Float64Array(2), pelDrop: 0,
      recoilT: 9, recoilAmp: 0, recoilW: 1, burstN: 0, burstK: 0, flinchT: 9, fdx: 0, fdz: 0,
      flKind: 0, flSev: 0, flSpin: 1, blastT: 9, blastDx: 0, blastDz: 0, blastSev: 0,
      dinkT: 9, dinkDir: 1, helmetPrev: false,
      workK: 0, workKind: WORK_NONE, workProg: 0, workPh: 0,
      throwT: 9, throwKind: THROW_SMOKE, smokesPrev: -1, lastActPrev: 0,
      blindPrev: false, blindOnsetT: 9, blindRecT: 9, blindPeak: 0, blindFx: -1, blindFz: 0, blindSpin: 1, blindPh: 0,
      shieldHpPrev: -1, shieldHitT: 9, shDx: 1, shDz: 0,
      vaultPrev: 0, landT: 9,
      // context evade: kind, phase 0..1, duration (ticks), last evade_ticks seen, travel direction (world yaw)
      evKind: 0, evU: 0, evDur: 7, evPrevT: 0, evDir: 0,
      hurtK: 0, healK: 0, healPh: 0, healedK: 0, healDx: 1, healDy: -0.35, healDz: 0, suppK: 0, covK: 0, exhK: 0, idleK: 0, breathPh: 0,
      pistolK: 0, knifeK: 0, drawK: 0, slashK: 0, slashU: 0, slashTargetPrev: -1,
      prevDispW: -1, prevWIdx: -1, magOut: false, backShield: false,
      hpLag: 1, armorLag: 1, lagHold: 0, hpPrev: -1, armorPrev: -1, alivePrev: false,
      team: 0, role: 1, weapon: 1, helmet: false, aim: 0,
      // world muzzle, weapon grip and head centre of the last displayed pose
      mzx: 0, mzy: 1, mzz: 0, mzOk: false,
      gripX: 0, gripY: 1.05, gripZ: 0, gripOk: false,
      headX: 0, headY: 1.56, headZ: 0, headOk: false,
    });
  }
  let prevFlashMask = 0;
  let prevPoppedFlashMask = 0;
  const _flImpact = { kind: 0, severity: 0 };
  function resetMotion(m) {
    m.init = false;
    m.vxS = 0;
    m.vzS = 0;
    m.vxL = 0;
    m.vzL = 0;
    m.recoilT = 9;
    m.recoilW = 1;
    m.burstN = 0;
    m.burstK = 0;
    m.backW = 0;
    m.strideSign = 1;
    m.flinchT = 9;
    m.flKind = 0;
    m.flSev = 0;
    m.flSpin = 1;
    m.blastT = 9;
    m.blastDx = 0;
    m.blastDz = 0;
    m.blastSev = 0;
    m.dinkT = 9;
    m.dinkDir = 1;
    m.helmetPrev = false;
    m.workK = 0;
    m.workKind = WORK_NONE;
    m.workProg = 0;
    m.workPh = 0;
    m.throwT = 9;
    m.throwKind = THROW_SMOKE;
    m.smokesPrev = -1;
    m.lastActPrev = 0;
    m.blindPrev = false;
    m.blindOnsetT = 9;
    m.blindRecT = 9;
    m.blindPeak = 0;
    m.blindFx = -1;
    m.blindFz = 0;
    m.blindSpin = 1;
    m.blindPh = 0;
    m.shieldHpPrev = -1;
    m.shieldHitT = 9;
    m.shDx = 1;
    m.shDz = 0;
    m.vaultPrev = 0;
    m.landT = 9;
    m.evKind = 0;
    m.evU = 0;
    m.evPrevT = 0;
    m.hurtK = 0;
    m.healK = 0;
    m.healPh = 0;
    m.healedK = 0;
    m.healDx = 1;
    m.healDy = -0.35;
    m.healDz = 0;
    m.healKneelK = 0;
    m.healReach = 0.36;
    m.suppK = 0;
    m.covK = 0;
    m.exhK = 0;
    m.idleK = 0;
    m.breathPh = 0;
    m.pistolK = 0;
    m.knifeK = 0;
    m.drawK = 0;
    m.slashK = 0;
    m.slashU = 0;
    m.slashTargetPrev = -1;
    m.prevDispW = -1;
    m.prevWIdx = -1;
    m.magOut = false;
    m.backShield = false;
    m.hpPrev = -1;
    m.armorPrev = -1;
    m.mzOk = false;
    m.gripOk = false;
    m.headOk = false;
    m.froll[0] = 0;
    m.froll[1] = 0;
    m.fsw[0] = 0;
    m.fsw[1] = 0;
    m.fswW[0] = 0;
    m.fswW[1] = 0;
    m.pelDrop = 0;
    m.proneDir = 0;
    m.brakeK = 0;
    m.brakeFwd = 1;
    m.brakeLat = 0;
    m.aFwdS = 0;
    m.aLatS = 0;
    m.tickX = 0;
    m.tickY = 0;
    m.tickLast = -1;
    m.tickAge = 0;
    m.tvx = 0;
    m.tvz = 0;
    m.tvxL = 0;
    m.tvzL = 0;
  }
  function resetAllMotion() {
    prevFlashMask = 0;
    prevPoppedFlashMask = 0;
    for (let i = 0; i < 32; i++) resetMotion(motion[i]);
  }

  // ---- skeletons
  const identity = new THREE.Matrix4();
  const skeletons = []; // each owns a GPU bone texture once rendered: freed in dispose()
  function makeSkeleton(parent) {
    const bones = [];
    const inverses = [];
    for (let b = 0; b < N_BONES; b++) {
      const bone = new THREE.Bone();
      parent.add(bone);
      bones.push(bone);
      inverses.push(new THREE.Matrix4()); // parts are authored in bone space: bind pose = identity
    }
    const skeleton = new THREE.Skeleton(bones, inverses);
    skeletons.push(skeleton);
    return { bones, skeleton };
  }
  function makeSkinned(geometry, material, skeleton) {
    const mesh = new THREE.SkinnedMesh(geometry, material);
    mesh.bind(skeleton, identity);
    mesh.frustumCulled = false; // the bind-pose bounds say nothing about the posed body
    return mesh;
  }
  const pose = makePose();

  // ---- operator rigs
  const pool = [];
  for (let i = 0; i < MAX_OPS; i++) {
    const root = new THREE.Group();
    root.visible = false;

    const mat = trackMat(makeRigMaterial(PALETTE.teamBlue, 0.55, false, pbrTextures, sharedDetail));

    const decalU = {
      uTeam: { value: new THREE.Color() },
      uDashed: { value: 0 },
      uRing: { value: 0.8 },
      uAim: { value: 0 },
      uNotch: { value: 1 },
      uStatusCol: { value: new THREE.Color() },
      uStatus: { value: 0 },
      uReload: { value: -1 },
      uSelect: { value: 0 },
      uSelectCol: { value: new THREE.Color(0xffffff) },
      uTime: { value: 0 },
      uShadowR: { value: 0.62 },
      uShadowA: { value: 0.5 },
      uShadowLen: { value: 1 },
      uShadowOff: { value: 0 },
      uDropShadow: { value: castShadows ? 0.0 : 1.0 },
    };
    const decalMat = trackMat(new THREE.ShaderMaterial({
      uniforms: decalU,
      vertexShader: DECAL_VS,
      fragmentShader: DECAL_FS,
      transparent: true,
      depthWrite: false,
      premultipliedAlpha: true,
    }));
    const decal = new THREE.Mesh(decalGeom, decalMat);
    decal.rotation.x = -Math.PI / 2;
    decal.position.y = 0.06;
    decal.renderOrder = 3;
    root.add(decal);

    // Body frame: yawed to the aim, lifted during a vault. Bones, weapon and shield live in it.
    const body = new THREE.Group();
    body.scale.setScalar(BODY_SCALE);
    root.add(body);
    const { bones, skeleton } = makeSkeleton(body);
    const skin = makeSkinned(bodyGeom(0, 1, true, false), mat, skeleton);
    skin.renderOrder = ORDER_BODY;
    root.add(skin);
    const initVisor = visorGeom(0, 1, true);
    const skinGlass = makeSkinned(initVisor || visorGeom(1, 0, true), matVisor, skeleton);
    skinGlass.renderOrder = ORDER_BODY + 2;
    skinGlass.visible = Boolean(initVisor);
    skin.add(skinGlass);
    const sil = makeSkinned(skin.geometry, matSil[0], skeleton);
    sil.renderOrder = ORDER_SIL;
    root.add(sil);

    const weapon = new THREE.Mesh(weaponGeoms[0][1], dropWeaponMat);
    weapon.renderOrder = ORDER_BODY;
    weapon.scale.setScalar(WEAPON_SCALE);
    const magMesh = new THREE.Mesh(magGeoms[0][1], dropWeaponMat);
    magMesh.renderOrder = ORDER_BODY;
    magMesh.castShadow = false;
    weapon.add(magMesh);
    body.add(weapon);

    // Pre-allocated animated AK charging handle (attached ONLY when rigged T AK is equipped -> preserves ct_ar childCount === 1)
    const boltMesh = new THREE.Mesh(akBoltGeom, dropWeaponMat);
    boltMesh.renderOrder = ORDER_BODY;
    boltMesh.castShadow = false;
    boltMesh.visible = false;

    // Pooled gear children (zero recompiles, zero double-pistol/knife ghost, hidden on active draw)
    const holsterPistol = new THREE.Mesh(holsteredPistolGeoms[0], dropWeaponMat);
    holsterPistol.position.set(0.022, -0.142, 0.112);
    holsterPistol.renderOrder = ORDER_BODY;
    holsterPistol.castShadow = false;
    bones[B_THIGH_R].add(holsterPistol);

    const sheathKnife = new THREE.Mesh(sheathedKnifeGeoms[0], dropWeaponMat);
    sheathKnife.position.set(0.052, 0.052, -0.196);
    sheathKnife.rotation.set(0, 0, -0.22);
    sheathKnife.renderOrder = ORDER_BODY;
    sheathKnife.castShadow = false;
    bones[B_PELVIS].add(sheathKnife);

    const throwCanister = new THREE.Mesh(throwCanisterGeoms[0], dropWeaponMat);
    throwCanister.position.set(0.028, -FARM - 0.012, 0.006);
    throwCanister.rotation.set(0.15, 0, Math.PI / 2);
    throwCanister.renderOrder = ORDER_BODY;
    throwCanister.castShadow = false;
    throwCanister.visible = false;
    bones[B_FARM_R].add(throwCanister);

    const shieldGroup = new THREE.Group();
    shieldGroup.scale.setScalar(0.9);
    shieldGroup.visible = false;
    const shieldChassis = new THREE.Mesh(shieldChassisGeoms[0], matShieldChassis);
    shieldChassis.renderOrder = ORDER_BODY;
    const shieldPlate = new THREE.Mesh(shieldGlassGeoms[0], matShieldGlass);
    shieldPlate.position.y = 0.28;
    shieldPlate.renderOrder = 10;
    shieldGroup.add(shieldChassis, shieldPlate);
    body.add(shieldGroup);

    if (castShadows) {
      skin.castShadow = true;
      weapon.castShadow = true;
      shieldChassis.castShadow = true;
    }

    // Constant-pixel HUD bars (overlay layer, never post-processed)
    const hudU = {
      uViewport: hudViewport,
      uDpr: hudDpr,
      uHudScale: uHudScale,
      uSize: { value: new THREE.Vector2(33, 13) },
      uOffset: { value: new THREE.Vector2(-1, 9) },
      uTeam: { value: new THREE.Color() },
      uHp: { value: 1 },
      uHpLag: { value: 1 },
      uArmor: { value: 0 },
      uArmorLag: { value: 0 },
      uHasArmor: { value: 0 },
      uRole: { value: 0 },
      uSmokes: { value: 0 },
      uHuman: { value: 0 },
      uLow: { value: 0 },
    };
    const hudMat = trackMat(new THREE.ShaderMaterial({
      uniforms: hudU,
      vertexShader: HUD_VS,
      fragmentShader: HUD_FS,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      premultipliedAlpha: true,
      toneMapped: false,
    }));
    // World-height proxy just above the pixel-sized bars: radio bubbles (diorama3d.js 9b)
    // sit at hudSprite.position.y + 1.25, so they never cover the bars at any zoom.
    const hudTop = new THREE.Object3D();
    const hud = new THREE.Mesh(hudGeom, hudMat);
    hud.frustumCulled = false;
    hud.renderOrder = 30;
    hud.position.y = 2.0;
    setOverlay(hud);
    root.add(hud);

    scene.add(root);
    pool.push({
      root, mat, decal, decalU, body, bones, skin, skinGlass, sil,
      weapon, magMesh, boltMesh, holsterPistol, sheathKnife, throwCanister,
      shieldGroup, shieldChassis, shieldPlate,
      hud, hudU,
      // radio bubbles (diorama3d.js) read rig.hudSprite.position.y as a world height
      hudSprite: hudTop,
      aid: -1, geomKey: -1, team: -1, dispW: -1, throwKindShown: 0,
    });
  }

  // ---- batched barrel spread wedges (1 shared dynamic draw call for all operators)
  const wedgeBatchPos = new Float32Array(MAX_OPS * 9);
  const wedgeBatchCol = new Float32Array(MAX_OPS * 9);
  const wedgeBatchGeom = trackGeom(new THREE.BufferGeometry());
  const wedgePosAttr = new THREE.BufferAttribute(wedgeBatchPos, 3);
  wedgePosAttr.setUsage(THREE.DynamicDrawUsage);
  const wedgeColAttr = new THREE.BufferAttribute(wedgeBatchCol, 3);
  wedgeColAttr.setUsage(THREE.DynamicDrawUsage);
  wedgeBatchGeom.setAttribute('position', wedgePosAttr);
  wedgeBatchGeom.setAttribute('color', wedgeColAttr);
  wedgeBatchGeom.setDrawRange(0, 0);
  const wedgeBatchMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xfff3d6,
    vertexColors: true,
    transparent: true,
    opacity: 0.12,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  }));
  const wedgeBatchMesh = new THREE.Mesh(wedgeBatchGeom, wedgeBatchMat);
  wedgeBatchMesh.frustumCulled = false;
  wedgeBatchMesh.visible = false;
  scene.add(wedgeBatchMesh);

  // ---- corpses (round-persistent downed pool)
  const corpses = [];
  // Shared glossy wet-crimson stump cap geometry/material for blast-dismembered joints (zero body tri-budget impact)
  const stumpCapGeom = trackGeom(new THREE.SphereGeometry(0.068, 8, 6));
  const stumpCapMat = trackMat(new THREE.MeshStandardMaterial({ color: 0x3b0506, roughness: 0.24, metalness: 0.0 }));
  for (let i = 0; i < MAX_DOWNED; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const stainU = {
      uA: { value: 0 },
      uTeam: { value: new THREE.Color() },
      uDashed: { value: 0 },
      uDir: { value: new THREE.Vector2(1, 0) },
      uSeed: { value: 0 },
      uStyle: { value: 0 },
      uTrail: { value: 0.9 },
    };
    const stainMat = trackMat(new THREE.ShaderMaterial({
      uniforms: stainU,
      vertexShader: DECAL_VS,
      fragmentShader: STAIN_FS,
      transparent: true,
      depthWrite: false,
      premultipliedAlpha: true,
    }));
    const stain = new THREE.Mesh(stainGeom, stainMat);
    stain.rotation.x = -Math.PI / 2;
    stain.position.y = 0.048;
    stain.renderOrder = 2;
    group.add(stain);
    const yawGroup = new THREE.Group();
    group.add(yawGroup);
    const pivot = new THREE.Group();
    yawGroup.add(pivot);
    const body = new THREE.Group();
    body.rotation.order = 'ZYX';
    body.scale.setScalar(BODY_SCALE);
    pivot.add(body);
    const { bones, skeleton } = makeSkeleton(body);
    const stumpCaps = [0, 1, 2, 3, 4].map((ci) => {
      const cap = new THREE.Mesh(stumpCapGeom, stumpCapMat);
      cap.renderOrder = ORDER_BODY;
      cap.visible = false;
      if (ci === 0) cap.scale.set(1.14, 0.78, 1.14);
      else if (ci < 3) cap.scale.set(1.0, 0.90, 1.0);
      else cap.scale.set(1.08, 0.85, 1.08);
      bones[ci < 3 ? B_CHEST : B_PELVIS].add(cap);
      return cap;
    });
    const skin = makeSkinned(bodyGeom(0, 1, true, false), matDead[0], skeleton);
    skin.renderOrder = ORDER_BODY;
    group.add(skin);
    const skinGlass = makeSkinned(visorGeom(1, 0, true), matVisor, skeleton);
    skinGlass.renderOrder = ORDER_BODY + 2;
    skinGlass.visible = false;
    skin.add(skinGlass);
    if (castShadows) skin.castShadow = true;
    scene.add(group);
    corpses.push({
      active: false, agentId: -1, group, yawGroup, pivot, body, bones, skin, skinGlass, stumpCaps,
      stain, stainU, born: 0, simAge: 0, animate: false, laidDown: false, startCrouch: 0, pendingDir: false,
      fallAng: 0, aim: 0, done: false, variant: 0, dc: DC_STD, seed: 0, spinSign: 1, startTh: 0,
      dismemberMask: 0, launchDist: 0.12, launchH: 0, backOff: 0,
      blastX: 0, blastZ: 0, blastDist: 99, isBomb: false,
      killWeapon: -1, victimWeapon: 1, hitDist: 6.0, isBackstab: false, isHeadshot: false,
      helmetPop: false,
      handX: 0, handY: 1.05, handZ: 0,
      headX: 0, headY: 1.56, headZ: 0,
      velX: 0, velY: 0.85, velZ: 0,
      info: {
        active: false, agentId: -1, x: 0, y: 0, aim: 0, fallAng: 0,
        team: 0, role: 1, helmet: false, variant: 0, dismemberMask: 0,
        blastX: 0, blastZ: 0, blastDist: 99, isBomb: false, seed: 0, launchDist: 0.12,
        deathClass: 'std', killWeapon: -1, victimWeapon: 1, hitDist: 6.0,
        isBackstab: false, isHeadshot: false, laidDown: false, helmetPop: false,
        handX: 0, handY: 1.05, handZ: 0, headX: 0, headY: 1.56, headZ: 0,
        velX: 0, velY: 0.85, velZ: 0, spinSign: 1,
      },
    });
  }

  // Deterministic explosion dismemberment bitmask:
  // bit 0 = head, 1 = L arm, 2 = R arm, 3 = L leg, 4 = R leg, 5 = torso obliterated (ground zero)
  function computeDismemberMask(seed, dist, isBomb) {
    const s = seed >>> 0;
    if ((isBomb && dist < 4.5) || dist < 1.35) return 0x3f;
    if ((isBomb && dist < 9.5) || dist < 2.8) {
      let mask = 0;
      if ((s & 3) !== 0) mask |= 1; // head blown off 75% at close blast
      mask |= (s & 4) ? 2 : 4; // at least one arm
      if (s & 8) mask |= 6; // often both arms
      mask |= (s & 16) ? 8 : 16; // at least one leg
      if (s & 32) mask |= 24; // often both legs
      return mask;
    }
    // Mid-range blast (2.8..6.8m): 2-3 severed limbs + possible decapitation
    let mask = 0;
    const armBit = (s & 1) ? 2 : 4;
    const legBit = (s & 2) ? 8 : 16;
    mask |= armBit | legBit;
    if ((s & 12) === 0) mask |= 1; // 25% head/helmet blown off
    else if (s & 4) mask |= (armBit ^ 6); // or second arm
    else if (s & 8) mask |= (legBit ^ 24); // or second leg
    return mask;
  }

  function safeSlideDist(ox, oz, ang, targetDist, reach = 0.45) {
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const step = 0.22;
    let safe = 0;
    for (let d = step; d <= targetDist + 1e-4; d += step) {
      const dd = Math.min(d, targetDist);
      // Probe past the feet (and along the full fallen torso/head reach for non-HE corpses)
      if (isSolidTile(ox + ca * (dd + 0.45), oz + sa * (dd + 0.45))) break;
      if (reach > 0.45) {
        if (isSolidTile(ox + ca * (dd + 1.15), oz + sa * (dd + 1.15))) break;
        if (isSolidTile(ox + ca * (dd + reach), oz + sa * (dd + reach))) break;
      }
      safe = dd;
    }
    return safe;
  }

  function bodyFallClearance(ox, oz, ang) {
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    if (isSolidTile(ox + ca * 0.45, oz + sa * 0.45)) return 0.45;
    if (isSolidTile(ox + ca * 0.90, oz + sa * 0.90)) return 0.90;
    if (isSolidTile(ox + ca * 1.35, oz + sa * 1.35)) return 1.35;
    if (isSolidTile(ox + ca * 1.70, oz + sa * 1.70)) return 1.70;
    return 1.80;
  }

  function findClearFallAng(ox, oz, baseAng, spinSign) {
    let bestClear = bodyFallClearance(ox, oz, baseAng);
    if (bestClear >= 1.75) return baseAng;
    let bestAng = baseAng;
    const sgn = spinSign >= 0 ? 1 : -1;
    for (let i = 0; i < FALL_WALL_OFFSETS.length; i++) {
      const cand = baseAng + FALL_WALL_OFFSETS[i] * sgn;
      const cl = bodyFallClearance(ox, oz, cand);
      if (cl >= 1.75) return cand;
      if (cl > bestClear) {
        bestClear = cl;
        bestAng = cand;
      }
    }
    return bestAng;
  }

  // Zero-alloc recent event hint buffers populated by bufferKillEvent() so skipped ticks
  // between animation frames never drop weapon class / HE detonation / helmet break metadata.
  const MAX_KILL_HINTS = 16;
  const MAX_HE_HINTS = 8;
  const killHints = [];
  for (let i = 0; i < MAX_KILL_HINTS; i++) {
    killHints.push({
      used: false, hasKill: false, time: -999, victim: -1, weapon: -1, isHe: false,
      isHeadshot: false, isFlank: false, isMelee: false, isBackstab: false,
      helmetBreak: false, killerId: -1,
    });
  }
  let killHintCursor = 0;
  const heHints = [];
  for (let i = 0; i < MAX_HE_HINTS; i++) {
    heHints.push({ used: false, time: -999, x: 0, z: 0 });
  }
  let heHintCursor = 0;

  function clearEventHints() {
    for (let i = 0; i < MAX_KILL_HINTS; i++) killHints[i].used = false;
    for (let i = 0; i < MAX_HE_HINTS; i++) heHints[i].used = false;
  }

  function applyKillEventFields(out, e) {
    if (Number.isInteger(e.killer) && e.killer >= 0) out.killerId = e.killer;
    const w = e.weapon;
    if (w === 0 || w === 'SG') out.weapon = 0;
    else if (w === 1 || w === 'AR') out.weapon = 1;
    else if (w === 2 || w === 'DMR') out.weapon = 2;
    else if (w === 3 || w === 'PIS' || w === 'PISTOL') out.weapon = 3;
    else if (w === 4 || w === 'KNIFE' || w === 'MELEE') {
      out.weapon = 4;
      out.isMelee = true;
    } else if (w === 'BACKSTAB') {
      out.weapon = 4;
      out.isMelee = true;
      out.isBackstab = true;
    } else if (w === 'HE') {
      out.isHe = true;
    }
    const flags = e.flags;
    if (Array.isArray(flags)) {
      for (let k = 0; k < flags.length; k++) {
        const fl = flags[k];
        if (fl === 'he') out.isHe = true;
        else if (fl === 'headshot') out.isHeadshot = true;
        else if (fl === 'flank') out.isFlank = true;
        else if (fl === 'melee') out.isMelee = true;
        else if (fl === 'backstab') {
          out.isMelee = true;
          out.isBackstab = true;
        } else if (fl === 'pistol' && out.weapon < 0) {
          out.weapon = 3;
        }
      }
    }
  }

  function bufferKillEvent(ev) {
    if (!ev) return;
    const kind = ev.kind || ev.type;
    if (kind === 'he_detonate') {
      const ex = Number(ev.x);
      const ez = Number(ev.y);
      if (!Number.isFinite(ex) || !Number.isFinite(ez)) return;
      const slot = heHints[heHintCursor];
      heHintCursor = (heHintCursor + 1) % MAX_HE_HINTS;
      slot.used = true;
      slot.time = clockSec;
      slot.x = ex;
      slot.z = ez;
      return;
    }
    if (kind === 'helmet_break' || kind === 'kill' || kind === 'team_kill') {
      const vid = Number.isInteger(ev.victim) ? ev.victim : (Number.isInteger(ev.id) ? ev.id : -1);
      if (vid < 0) return;
      let slot = null;
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        const dtHint = clockSec - killHints[i].time;
        if (killHints[i].used && killHints[i].victim === vid && dtHint >= 0 && dtHint < 0.25) {
          slot = killHints[i];
          break;
        }
      }
      if (!slot) {
        slot = killHints[killHintCursor];
        killHintCursor = (killHintCursor + 1) % MAX_KILL_HINTS;
        slot.used = true;
        slot.hasKill = false;
        slot.victim = vid;
        slot.weapon = -1;
        slot.isHe = false;
        slot.isHeadshot = false;
        slot.isFlank = false;
        slot.isMelee = false;
        slot.isBackstab = false;
        slot.helmetBreak = false;
        slot.killerId = -1;
      }
      slot.time = clockSec;
      if (kind === 'helmet_break') {
        slot.helmetBreak = true;
      } else {
        slot.hasKill = true;
        applyKillEventFields(slot, ev);
      }
    }
  }

  const _blast = { found: false, bx: 0, bz: 0, dist: 99, isBomb: false };
  function detectExplosionKill(frame, agentId, x, y) {
    _blast.found = false;
    _blast.bx = x;
    _blast.bz = y;
    _blast.dist = 99;
    _blast.isBomb = false;
    if (!frame) return _blast;
    const evs = frame.events;
    let hasHeKillEvent = false;
    let hasOtherKillEvent = false;
    let bestD2 = 6.8 * 6.8;
    if (Array.isArray(evs)) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e) continue;
        if ((e.kind === 'kill' || e.kind === 'team_kill') && (e.victim === agentId || e.id === agentId)) {
          if (e.weapon === 'HE' || (Array.isArray(e.flags) && e.flags.includes('he'))) {
            hasHeKillEvent = true;
          } else if (e.weapon) {
            hasOtherKillEvent = true; // killed by a gun or knife on the tick a grenade went off nearby
          }
        }
        if (e.kind === 'he_detonate') {
          const ex = Number(e.x);
          const ez = Number(e.y);
          if (!Number.isFinite(ex) || !Number.isFinite(ez)) continue;
          const dx = x - ex;
          const dz = y - ez;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            _blast.found = true;
            _blast.bx = ex;
            _blast.bz = ez;
            _blast.dist = Math.sqrt(d2);
            _blast.isBomb = false;
          }
        }
      }
    }
    // Check recent buffered kill/HE hints if frame.events lacked them (skipped tick between renders)
    if (!hasHeKillEvent && !hasOtherKillEvent) {
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        const h = killHints[i];
        if (!h.used || h.victim !== agentId) continue;
        const dtHint = clockSec - h.time;
        if (dtHint < 0 || dtHint > 0.25) { h.used = false; continue; }
        if (!h.hasKill) continue;
        if (h.isHe) hasHeKillEvent = true;
        else if (h.weapon >= 0 || h.isMelee) hasOtherKillEvent = true;
      }
    }
    if (!_blast.found && !hasOtherKillEvent) {
      for (let i = 0; i < MAX_HE_HINTS; i++) {
        const h = heHints[i];
        if (!h.used) continue;
        const dtHint = clockSec - h.time;
        if (dtHint < 0 || dtHint > 0.18) { h.used = false; continue; }
        const dx = x - h.x;
        const dz = y - h.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          _blast.found = true;
          _blast.bx = h.x;
          _blast.bz = h.z;
          _blast.dist = Math.sqrt(d2);
          _blast.isBomb = false;
        }
      }
    }
    if (hasOtherKillEvent && !hasHeKillEvent) _blast.found = false;
    if (hasHeKillEvent && !_blast.found) {
      _blast.found = true;
      _blast.bx = x - Math.cos(0.7) * 1.4;
      _blast.bz = y - Math.sin(0.7) * 1.4;
      _blast.dist = 1.4;
      _blast.isBomb = false;
    }
    // The site bomb never kills anyone in the simulator (win_reason 3 is also set when both teams
    // are wiped out with the bomb armed), so only HE grenades dismember.
    return _blast;
  }

  let lastTick = -1;
  let lastCont = false;
  let clockSec = 0;
  let corpseBudget = 0;
  let corpseRate = 1;
  let corpseTickWall = -1;

  function syncCorpseInfo(slot, team, role, helmet) {
    const inf = slot.info;
    inf.active = slot.active;
    inf.agentId = slot.agentId;
    inf.x = slot.group.position.x;
    inf.y = slot.group.position.z;
    inf.aim = slot.aim;
    inf.fallAng = slot.fallAng;
    inf.team = team;
    inf.role = role;
    inf.helmet = helmet;
    inf.variant = slot.variant;
    inf.dismemberMask = slot.dismemberMask;
    inf.blastX = slot.blastX;
    inf.blastZ = slot.blastZ;
    inf.blastDist = slot.blastDist;
    inf.isBomb = slot.isBomb;
    inf.seed = slot.seed;
    inf.launchDist = slot.launchDist;
    inf.deathClass = DC_NAMES[slot.dc] || 'std';
    inf.killWeapon = slot.killWeapon;
    inf.victimWeapon = slot.victimWeapon;
    inf.hitDist = slot.hitDist;
    inf.isBackstab = slot.isBackstab;
    inf.isHeadshot = slot.isHeadshot;
    inf.laidDown = slot.laidDown;
    inf.helmetPop = slot.helmetPop;
    inf.handX = slot.handX;
    inf.handY = slot.handY;
    inf.handZ = slot.handZ;
    inf.headX = slot.headX;
    inf.headY = slot.headY;
    inf.headZ = slot.headZ;
    inf.velX = slot.velX;
    inf.velY = slot.velY;
    inf.velZ = slot.velZ;
    inf.spinSign = slot.spinSign;
  }

  function computeCorpseVel(slot, m) {
    let pvx = m.init ? m.vx : 0;
    let pvz = m.init ? m.vz : 0;
    const psp = Math.hypot(pvx, pvz);
    if (psp > 7.5) {
      const sc = 7.5 / psp;
      pvx *= sc;
      pvz *= sc;
    }
    const ca = Math.cos(slot.fallAng);
    const sa = Math.sin(slot.fallAng);
    let kickH = 1.05;
    let kickY = 0.52;
    if (slot.dc === DC_HE) {
      const pwr = clamp(1.3 - slot.blastDist / 6.5, 0.4, 1.25);
      kickH = 3.4 + 2.8 * pwr;
      kickY = 2.4 + 1.5 * pwr;
    } else if (slot.dc === DC_SG) {
      const sgP = clamp(1.35 - slot.hitDist / 10, 0.48, 1.25);
      kickH = 1.8 + 1.4 * sgP;
      kickY = 0.92 + 0.40 * sgP;
    } else if (slot.dc === DC_DMR) {
      kickH = 0.88;
      kickY = 0.62;
    } else if (slot.dc === DC_HEADSHOT) {
      kickH = 0.90;
      kickY = 0.58;
    } else if (slot.dc === DC_MELEE) {
      kickH = slot.isBackstab ? 1.15 : 0.75;
      kickY = 0.48;
    } else if (slot.dc === DC_FLANK) {
      kickH = 1.25;
      kickY = 0.60;
    } else if (slot.dc === DC_PRONE) {
      kickH = 0.38;
      kickY = 0.24;
    }
    slot.velX = 0.45 * pvx + ca * kickH;
    slot.velY = kickY;
    slot.velZ = 0.45 * pvz + sa * kickH;
  }

  function setupCorpse(slot, agentId, x, y, aim, team, animate) {
    const m = motion[agentId & 31];
    const t = team === 1 ? 1 : 0;
    const role = clamp(m.role | 0, 0, 2);
    const vw = (m.weapon === 0 || m.weapon === 1 || m.weapon === 2 || m.weapon === 3 || m.weapon === 4) ? m.weapon : -1;
    slot.active = true;
    slot.agentId = agentId;
    slot.group.visible = true;
    slot.group.position.set(x, 0, y);
    slot.aim = aim || 0;
    slot.fallAng = slot.aim + Math.PI; // default: fall backwards
    slot.animate = animate;
    slot.born = clockSec;
    slot.simAge = animate ? 0 : 4.0;
    slot.done = !animate;
    slot.seed = corpseSeed(agentId, x, y);
    slot.variant = 0;
    slot.dc = DC_STD;
    slot.spinSign = (slot.seed & 1) ? 1 : -1;
    slot.dismemberMask = 0;
    slot.launchDist = 0.18;
    slot.launchH = 0;
    slot.blastX = x;
    slot.blastZ = y;
    slot.blastDist = 99;
    slot.isBomb = false;
    slot.killWeapon = -1;
    slot.victimWeapon = vw;
    slot.hitDist = 6.0;
    slot.isBackstab = false;
    slot.isHeadshot = false;
    slot.helmetPop = false;
    slot.pendingDir = false;
    slot.skin.visible = true;
    // Killed while lying prone (and on screen): no fall. The body stays where it lay, face
    // down along its aim, and slumps smoothly. The corpse pivots at its feet, so those go to
    // where the prone body's feet were.
    slot.laidDown = Boolean(animate && m.init && m.proneK > 0.5);
    // Mid-dive / mid-pushup death continuity: seed collapse tilt from proneK instead of snapping upright to H_STAND
    slot.startTh = (!slot.laidDown && animate && m.init && m.proneK > 0.15 && m.proneK <= 0.5)
      ? lerp(0.18, Math.PI * 0.40, (m.proneK - 0.15) / 0.35)
      : 0;
    if (slot.startTh > 0) slot.fallAng = slot.aim;
    slot.startCrouch = (animate && m.init && !slot.laidDown && slot.startTh <= 0) ? clamp(m.crouchK, 0, 1) : 0;
    let back = 0;
    if (slot.laidDown) {
      back = (0.8 - PRONE_X) * BODY_SCALE;
      slot.fallAng = slot.aim;
      slot.dc = DC_PRONE;
      slot.launchDist = 0;
      slot.group.position.set(x - Math.cos(slot.aim) * back, 0, y - Math.sin(slot.aim) * back);
    }
    slot.backOff = back;
    const ca = Math.cos(slot.aim);
    const sa = Math.sin(slot.aim);
    if (m.init && m.gripOk) {
      slot.handX = m.gripX;
      slot.handY = m.gripY;
      slot.handZ = m.gripZ;
    } else {
      slot.handX = x + ca * 0.25;
      slot.handY = slot.laidDown ? 0.24 : 1.05;
      slot.handZ = y + sa * 0.25;
    }
    if (m.init && m.headOk) {
      slot.headX = m.headX;
      slot.headY = m.headY;
      slot.headZ = m.headZ;
    } else {
      slot.headX = x;
      slot.headY = slot.laidDown ? 0.28 : 1.56;
      slot.headZ = y;
    }
    computeCorpseVel(slot, m);
    slot.skin.geometry = bodyGeom(t, role, m.helmet, Boolean(m.backShield));
    if (slot.skinGlass) {
      const vg = visorGeom(t, role, m.helmet);
      if (vg) { slot.skinGlass.geometry = vg; slot.skinGlass.visible = true; } else { slot.skinGlass.visible = false; }
    }
    slot.skin.material = matDead[t];
    slot.stainU.uTeam.value.copy(teamCol[t]);
    slot.stainU.uDashed.value = 1 - t;
    slot.stainU.uSeed.value = (slot.seed & 0xffff) / 65536;
    slot.stainU.uStyle.value = 0;
    slot.stainU.uTrail.value = 0.92;
    syncCorpseInfo(slot, t, role, m.helmet);
    poseCorpse(slot);
  }

  // Zero-alloc helper for C-infinity floor clearance deficit evaluation
  function floorDeficit(curMax, minY, basePivY, uBx, uBy, uBz, bx, by, bz) {
    const d = minY - (basePivY + uBx * bx + uBy * by + uBz * bz);
    return d > curMax ? d : curMax;
  }

  // Expressive death choreography bone solver in body local space (zero allocations).
  // `k` is primary fall progress 0..1; `settleK` is post-impact secondary settle 0..1;
  // `faceUp` tells whether the body settles supine (+X up) or prone (-X up).
  function poseCorpseBones(slot, k, buckle = 0, whip = 0, flail = 0, clutch = 0, faceUp = true, settleK = 1) {
    const P = pose;
    const dc = slot.dc;
    const seed = slot.seed >>> 0;
    const s0 = ((seed & 0xff) / 127.5) - 1;
    const s1 = (((seed >>> 8) & 0xff) / 127.5) - 1;
    const s2 = (((seed >>> 16) & 0xff) / 127.5) - 1;
    const flip = (seed & 0x1000000) ? -1 : 1;
    const upX = faceUp ? 1 : -1;
    const sk = settleK;
    // Smooth continuity from crouched/kneeling posture (no vertical pop to H_STAND on death frame)
    const crouchW = (dc === DC_PRONE || dc === DC_HE) ? 0 : slot.startCrouch * (1 - smooth01(k * 1.45));
    const startH = lerp(H_STAND, H_KNEEL + 0.08, crouchW);
    const crouchPitch = 0.24 * crouchW;

    if (dc === DC_PRONE) {
      // Smooth cheek-flat slump from prone firing pose (k = 0 propped, sk = 1 slack)
      P.px = 0;
      P.py = lerp(H_STAND, 0.80, k);
      P.pz = 0;
      P.pYaw = (0.06 * flip + 0.03 * s0) * sk;
      P.pPitch = lerp(-0.04, -0.02, k);
      P.pRoll = (0.04 * flip) * sk;
      P.cYaw = (-0.10 * flip + 0.04 * s1) * sk;
      P.cPitch = lerp(-0.22, -0.03, k);
      P.cRoll = (0.08 * flip + 0.03 * s2) * sk;
      P.hYaw = (0.62 * flip + 0.12 * s2) * sk;
      P.hPitch = lerp(-0.34, 0.04, sk);
      P.hRoll = (0.28 * flip + 0.06 * s0) * sk;
    } else if (dc === DC_MELEE) {
      // Close-quarters fetal crumple: persistent C-spine curl with stronger side roll
      const c = Math.max(k, clutch);
      const cs = Math.max(sk, clutch);
      P.px = 0;
      P.py = lerp(startH, 0.72, c) - 0.19 * buckle;
      P.pz = 0;
      P.pYaw = (0.20 * flip + 0.04 * s0) * c;
      P.pPitch = 0.24 * c + 0.18 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.22 * flip) * c;
      P.cYaw = (0.34 * flip + 0.05 * s1) * c;
      P.cPitch = 0.42 * c + 0.24 * buckle + crouchPitch;
      P.cRoll = (0.30 * flip + 0.04 * s2) * c;
      P.hYaw = (0.40 * flip + 0.12 * s2) * cs;
      P.hPitch = 0.36 * cs + 0.16 * buckle;
      P.hRoll = (0.24 * flip + 0.08 * s0) * cs;
    } else if (dc === DC_DMR) {
      // High-velocity snap-fold: crisp early head/chest whip back, deep knee-fold into flat torso
      P.px = 0;
      P.py = lerp(startH, 0.76, k) - 0.27 * buckle;
      P.pz = 0;
      P.pYaw = (0.10 * flip + 0.03 * s0) * k;
      P.pPitch = -0.04 * k + 0.22 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.04 * flip) * k;
      P.cYaw = (-0.16 * flip + 0.05 * s1) * k;
      P.cPitch = -0.06 * k + 0.28 * buckle - 0.28 * whip + crouchPitch;
      P.cRoll = (0.09 * flip + 0.04 * s2) * k;
      P.hYaw = (0.52 * flip + 0.14 * s2) * sk + 0.24 * flip * whip;
      P.hPitch = (-0.08 + 0.05 * s1) * sk + 0.16 * buckle - 0.64 * whip;
      P.hRoll = (0.28 * flip + 0.10 * s0) * sk + 0.16 * flip * whip;
    } else if (dc === DC_SG) {
      // Heavy shotgun punch-back: violent chest snap, arched ribs, knee-buckled blowback & wide sprawl
      P.px = 0;
      P.py = lerp(startH, 0.82, k) - 0.17 * buckle;
      P.pz = 0;
      P.pYaw = (0.16 * flip + 0.05 * s0) * k;
      P.pPitch = -0.10 * k + 0.10 * buckle - 0.14 * whip + crouchPitch * 0.4;
      P.pRoll = (0.05 * s1) * k;
      P.cYaw = (-0.26 * flip + 0.07 * s1) * k;
      P.cPitch = -0.18 * k - 0.34 * whip + crouchPitch * 0.5;
      P.cRoll = (0.12 * flip + 0.05 * s2) * k;
      P.hYaw = (0.48 * flip + 0.18 * s2) * sk;
      P.hPitch = (-0.22 + 0.06 * s1) * sk - 0.50 * whip;
      P.hRoll = (0.26 * flip + 0.12 * s0) * sk;
    } else if (dc === DC_HE) {
      // Explosive blast: airborne flail arch settling into strongly counter-twisted wreck
      P.px = 0;
      P.py = lerp(H_STAND, 0.79, k) - 0.08 * flail;
      P.pz = 0;
      P.pYaw = (0.34 * flip + 0.08 * s0) * k + 0.20 * slot.spinSign * flail;
      P.pPitch = -0.08 * k - 0.18 * flail;
      P.pRoll = (0.10 * s1) * k + 0.14 * slot.spinSign * flail;
      P.cYaw = (-0.46 * flip + 0.10 * s1) * k - 0.25 * slot.spinSign * flail;
      P.cPitch = -0.14 * k - 0.32 * flail;
      P.cRoll = (0.16 * flip + 0.08 * s2) * k;
      P.hYaw = (0.60 * flip + 0.20 * s2) * sk;
      P.hPitch = (-0.18 + 0.08 * s1) * sk - 0.38 * flail;
      P.hRoll = (0.36 * flip + 0.12 * s0) * sk;
    } else if (dc === DC_HEADSHOT) {
      // Lights-out marionette drop: instant knee buckle, chin snapped sideways, slack flat torso
      P.px = 0;
      P.py = lerp(startH, 0.80, k) - 0.26 * buckle;
      P.pz = 0;
      P.pYaw = (0.04 * flip + 0.02 * s0) * k;
      P.pPitch = -0.02 * k + 0.16 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.02 * flip) * k;
      P.cYaw = (-0.06 * flip + 0.03 * s1) * k;
      P.cPitch = -0.04 * k + 0.18 * buckle - 0.18 * whip + crouchPitch;
      P.cRoll = (0.05 * flip + 0.02 * s2) * k;
      P.hYaw = (0.84 * flip + 0.10 * s2) * sk + 0.32 * flip * whip;
      P.hPitch = (-0.12 + 0.04 * s1) * sk + 0.14 * buckle - 0.58 * whip;
      P.hRoll = (0.40 * flip + 0.08 * s0) * sk;
    } else if (dc === DC_FLANK) {
      // Figure-4 mid-stride twist: strong dynamic counter-yaw across hips & shoulders
      const spinLead = 0.38 * slot.spinSign * Math.sin(Math.PI * k);
      P.px = 0;
      P.py = lerp(startH, 0.78, k) - 0.22 * buckle;
      P.pz = 0;
      P.pYaw = (0.28 * flip + 0.04 * s0) * k;
      P.pPitch = -0.04 * k + 0.18 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.14 * flip) * k;
      P.cYaw = (-0.32 * flip + 0.06 * s1) * k + spinLead;
      P.cPitch = -0.08 * k + 0.22 * buckle - 0.18 * whip + crouchPitch;
      P.cRoll = (-0.10 * flip + 0.04 * s2) * k;
      P.hYaw = (0.60 * flip + 0.16 * s2) * sk + 0.28 * flip * whip;
      P.hPitch = (-0.14 + 0.06 * s1) * sk + 0.18 * buckle - 0.50 * whip;
      P.hRoll = (0.32 * flip + 0.10 * s0) * sk;
    } else {
      // DC_STD: weighted asymmetric tactical collapse with clear knee buckle & hit-whip
      P.px = 0;
      P.py = lerp(startH, 0.79, k) - 0.24 * buckle;
      P.pz = 0;
      P.pYaw = (0.14 * flip + 0.04 * s0) * k;
      P.pPitch = -0.04 * k + 0.18 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.04 * flip) * k;
      P.cYaw = (-0.20 * flip + 0.06 * s1) * k;
      P.cPitch = -0.09 * k + 0.24 * buckle - 0.20 * whip + crouchPitch;
      P.cRoll = (0.11 * flip + 0.04 * s2) * k;
      P.hYaw = (0.58 * flip + 0.16 * s2) * sk + 0.30 * flip * whip;
      P.hPitch = (-0.14 + 0.06 * s1) * sk + 0.18 * buckle - 0.52 * whip;
      P.hRoll = (0.32 * flip + 0.10 * s0) * sk;
    }
    solveTorso(P);

    const F = P.foot;
    const S = P.shoulder;
    const C = P.chest;
    const H = P.hand;
    const bendR = flip > 0;
    // Natural limp ankle plantarflexion (toes droop along -Y & flop outward instead of sticking 90 deg up)
    const toeUpX = faceUp ? 0.12 : -0.18;
    const toeDropY = faceUp ? -0.62 : -0.56;
    // Dynamic mid-fall knee fold so legs bend naturally under dropping hips instead of rigid stilts
    const midKneeLift = (dc === DC_PRONE) ? 0 : (0.14 * buckle + 0.10 * crouchW);

    // ---- legs
    if (dc === DC_PRONE) {
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const bent = s ? bendR : !bendR;
        F[o] = 0;
        F[o + 1] = ANKLE_H + (bent ? 0.14 * sk : 0.02 * sk);
        F[o + 2] = sgn * (0.15 + (bent ? 0.11 : 0.05) * sk);
        F[o + 3] = lerp(1, -0.18, sk); F[o + 4] = -0.56 * sk; F[o + 5] = sgn * (0.78 + 0.08 * s0) * sk;
        F[o + 6] = -0.25; F[o + 7] = 0.1; F[o + 8] = sgn * (0.9 + 0.3 * sk);
      }
    } else if (dc === DC_SG) {
      // Blowback staggered kick -> wide splayed & naturally relaxed boots
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const bent = s ? bendR : !bendR;
        F[o] = 0.02 * upX * k + (bent ? 0.08 : -0.04) * buckle;
        F[o + 1] = ANKLE_H + (bent ? (0.18 + 0.04 * s0) * sk : 0.02 * sk) + midKneeLift * (bent ? 1.15 : 0.65);
        F[o + 2] = sgn * (0.14 + (bent ? 0.26 + 0.05 * s1 : 0.22 + 0.05 * s0) * sk);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * (0.86 + 0.10 * s0) * sk;
        F[o + 6] = faceUp ? (bent ? 0.55 : 0.42) : -0.15;
        F[o + 7] = 0.1;
        F[o + 8] = sgn * (1.1 + 0.25 * sk);
      }
    } else if (dc === DC_DMR) {
      // One leg flat straight, opposite leg sharply folded across
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const lead = s ? bendR : !bendR;
        const foldZ = flip * (lead ? 0.26 : 0.02) * sk;
        F[o] = (faceUp ? (lead ? 0.06 : 0.01) : -0.02) * k;
        F[o + 1] = ANKLE_H + (lead ? (0.40 + 0.04 * s0) * sk : 0.02 * sk) + midKneeLift * (lead ? 0.7 : 0.45);
        F[o + 2] = sgn * (lead ? 0.11 : 0.14) + foldZ;
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk;
        F[o + 5] = (lead ? flip * 0.85 : sgn * 0.62) * sk;
        F[o + 6] = faceUp ? 0.48 : -0.18;
        F[o + 7] = 0.15;
        F[o + 8] = flip * ((lead ? 1.15 : 0.42) * sk) + sgn * 0.25 * (1 - sk);
      }
    } else if (dc === DC_MELEE) {
      // Drawn-up fetal knees curled laterally toward flip side (avoids vertical tent-knees)
      const c = Math.max(k, clutch);
      const cs = Math.max(sk, clutch);
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const lead = s ? bendR : !bendR;
        F[o] = (faceUp ? -0.03 : 0.02) * c;
        F[o + 1] = ANKLE_H + (lead ? (0.26 + 0.04 * s0) : (0.14 + 0.03 * s1)) * cs + 0.06 * crouchW;
        F[o + 2] = sgn * 0.09 * (1 - 0.4 * c) + flip * (lead ? 0.34 : 0.18) * cs;
        F[o + 3] = lerp(1, toeUpX, cs); F[o + 4] = toeDropY * cs; F[o + 5] = flip * 0.80 * cs;
        F[o + 6] = lerp(faceUp ? 0.35 : -0.10, 0.04 * upX, cs);
        F[o + 7] = 0.12;
        F[o + 8] = flip * (1.35 * cs) + sgn * 0.25 * (1 - cs);
      }
    } else if (dc === DC_HE) {
      // Airborne flail settling into wide scissor-splayed legs
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const bent = s ? bendR : !bendR;
        F[o] = (0.04 * upX) * k + (s ? 0.14 : -0.10) * flail;
        F[o + 1] = ANKLE_H + (bent ? (0.28 + 0.06 * s0) : (0.08 + 0.04 * s1)) * sk + 0.16 * flail;
        F[o + 2] = sgn * (0.13 + (0.36 + 0.04 * (s ? s1 : s0)) * sk + 0.18 * flail);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * 0.88 * sk;
        F[o + 6] = faceUp ? 0.5 : -0.2;
        F[o + 7] = 0.12;
        F[o + 8] = sgn * (1.15 * sk + 0.4 * flail);
      }
    } else if (dc === DC_HEADSHOT) {
      // Lights-out marionette drop: knees fold briefly on collapse, then relax flat with drooping boots
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        F[o] = (faceUp ? 0.01 : -0.01) * k + (s ? 0.03 : -0.02) * buckle;
        F[o + 1] = ANKLE_H + 0.02 * sk + midKneeLift * (s ? 0.9 : 0.65);
        F[o + 2] = sgn * (0.12 + 0.05 * sk);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * (0.76 + 0.08 * s0) * sk;
        F[o + 6] = faceUp ? 0.42 : -0.15;
        F[o + 7] = 0.1;
        F[o + 8] = sgn * (0.78 * sk + 0.18 * buckle);
      }
    } else if (dc === DC_FLANK) {
      // Figure-4 mid-stride twist: one leg long behind, opposite knee hiked far out laterally
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const hiked = s ? bendR : !bendR;
        F[o] = (faceUp ? (hiked ? 0.05 : -0.02) : -0.02) * k;
        F[o + 1] = ANKLE_H + (hiked ? (0.36 + 0.04 * s0) * sk : 0.02 * sk) + midKneeLift * (hiked ? 0.6 : 0.5);
        F[o + 2] = sgn * (0.12 + (hiked ? 0.34 : 0.10) * sk);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * (hiked ? 0.92 : 0.66) * sk;
        F[o + 6] = faceUp ? (hiked ? 0.55 : 0.38) : -0.15;
        F[o + 7] = 0.12;
        F[o + 8] = sgn * (hiked ? 1.25 : 0.72) * sk;
      }
    } else {
      // DC_STD: knees buckle underneath on hit, settling into natural asymmetric tuck & limp boots
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const bent = s ? bendR : !bendR;
        F[o] = (faceUp ? 0.03 : -0.02) * k + (bent ? 0.04 : -0.02) * buckle;
        F[o + 1] = ANKLE_H + (bent ? (0.28 + 0.05 * s0) * sk : 0.02 * sk) + midKneeLift * (bent ? 0.85 : 0.55);
        F[o + 2] = sgn * (0.12 + (bent ? 0.13 + 0.04 * s1 : 0.16 + 0.04 * s0) * sk);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * (0.84 + 0.10 * s0) * sk;
        F[o + 6] = faceUp ? (bent ? 0.6 : 0.45) : -0.15;
        F[o + 7] = 0.1;
        F[o + 8] = sgn * (bent ? 1.15 : 0.85) * sk;
      }
    }

    // ---- arms (differentiated silhouettes per death class, landing-side aware, secondary post-impact settle)
    const tuckL = flip > 0;
    if (dc === DC_PRONE) {
      // Prone slump: hands relax from forward rifle hold to slack beside shoulders
      const lEndY = S[1] + (tuckL ? 0.06 : -0.20) + 0.05 * s1;
      const rEndY = S[4] + (tuckL ? -0.20 : 0.06) - 0.05 * s2;
      H[0] = lerp(S[0] + 0.05, S[0] - 0.02, sk);
      H[1] = lerp(S[1] + 0.24, lEndY, sk);
      H[2] = lerp(S[2] - 0.06, S[2] - (tuckL ? 0.26 : 0.34), sk);
      H[3] = -0.35; H[4] = -0.15; H[5] = -1;
      H[6] = lerp(S[3] + 0.05, S[3] - 0.02, sk);
      H[7] = lerp(S[4] + 0.24, rEndY, sk);
      H[8] = lerp(S[5] + 0.06, S[5] + (tuckL ? 0.34 : 0.26), sk);
      H[9] = -0.35; H[10] = -0.15; H[11] = 1;
    } else if (dc === DC_SG) {
      // Asymmetric shotgun blowback sprawl with mid-air balance-loss fling & naturally bent elbows
      const lHi = tuckL ? 0.26 : -0.24;
      const rHi = tuckL ? -0.22 : 0.24;
      const armX = faceUp ? 0.04 : -0.03;
      H[0] = S[0] + armX + 0.12 * upX * flail;
      H[1] = S[1] + lerp(-0.46, lHi + 0.07 * s1, sk) + 0.18 * whip + 0.14 * flail;
      H[2] = S[2] - 0.08 - (0.30 + 0.07 * Math.abs(s2)) * sk - 0.12 * whip - 0.10 * flail;
      H[3] = -0.35 * upX; H[4] = -0.45 * (1 - sk) - 0.28; H[5] = -1;
      H[6] = S[3] + armX + 0.10 * upX * flail;
      H[7] = S[4] + lerp(-0.46, rHi - 0.07 * s2, sk) + 0.18 * whip + 0.12 * flail;
      H[8] = S[5] + 0.08 + (0.35 + 0.06 * Math.abs(s1)) * sk + 0.12 * whip + 0.10 * flail;
      H[9] = -0.35 * upX; H[10] = -0.45 * (1 - sk) - 0.28; H[11] = 1;
    } else if (dc === DC_DMR) {
      // One arm flung overhead (arced smoothly outboard to prevent IK pop), opposite arm slack beside thigh
      const armX = faceUp ? 0.03 : -0.02;
      const armArc = 0.34 * Math.sin(Math.PI * sk);
      const fwdArc = 0.14 * upX * Math.sin(Math.PI * sk) + 0.08 * upX * flail;
      if (tuckL) {
        H[0] = lerp(S[0] + 0.04, S[0] + armX, sk) + fwdArc;
        H[1] = lerp(S[1] - 0.46, S[1] + 0.38 + 0.02 * s1, sk);
        H[2] = lerp(S[2] - 0.06, S[2] - 0.08 - 0.03 * Math.abs(s2), sk) - armArc;
        H[6] = lerp(S[3] + 0.04, P.px + armX, sk) + 0.06 * upX * flail;
        H[7] = lerp(S[4] - 0.46, P.py - 0.04 + 0.03 * s2, sk);
        H[8] = lerp(S[5] + 0.06, P.pz + 0.19 + 0.03 * Math.abs(s1), sk) + 0.08 * flail;
      } else {
        H[0] = lerp(S[0] + 0.04, P.px + armX, sk) + 0.06 * upX * flail;
        H[1] = lerp(S[1] - 0.46, P.py - 0.04 + 0.03 * s1, sk);
        H[2] = lerp(S[2] - 0.06, P.pz - 0.19 - 0.03 * Math.abs(s2), sk) - 0.08 * flail;
        H[6] = lerp(S[3] + 0.04, S[3] + armX, sk) + fwdArc;
        H[7] = lerp(S[4] - 0.46, S[4] + 0.38 + 0.02 * s2, sk);
        H[8] = lerp(S[5] + 0.06, S[5] + 0.08 + 0.03 * Math.abs(s1), sk) + armArc;
      }
      H[3] = 0.18 * upX; H[4] = -0.35; H[5] = -1;
      H[9] = 0.18 * upX; H[10] = -0.35; H[11] = 1;
    } else if (dc === DC_MELEE) {
      // Clutching hand drawn tight across chest/abdomen midline; other arm collapsed loosely near hip
      const c = Math.max(k, clutch);
      const cs = Math.max(sk, clutch);
      const clX = faceUp ? 0.22 : 0.14;
      const looseX = faceUp ? 0.05 : -0.04;
      if (tuckL) {
        H[0] = lerp(S[0] + 0.05, C[0] + clX, c);
        H[1] = lerp(S[1] - 0.42, C[1] + 0.12, c);
        H[2] = lerp(S[2] - 0.06, C[2] + 0.03, c);
        H[6] = lerp(S[3] + 0.04, P.px + looseX, cs);
        H[7] = lerp(S[4] - 0.44, P.py + 0.04 + 0.04 * s2, cs);
        H[8] = lerp(S[5] + 0.06, P.pz + 0.27 + 0.05 * Math.abs(s1), cs);
      } else {
        H[0] = lerp(S[0] + 0.04, P.px + looseX, cs);
        H[1] = lerp(S[1] - 0.44, P.py + 0.04 + 0.04 * s1, cs);
        H[2] = lerp(S[2] - 0.06, P.pz - 0.27 - 0.05 * Math.abs(s2), cs);
        H[6] = lerp(S[3] + 0.05, C[0] + clX, c);
        H[7] = lerp(S[4] - 0.42, C[1] + 0.12, c);
        H[8] = lerp(S[5] + 0.06, C[2] - 0.03, c);
      }
      H[3] = 0.32 * upX; H[4] = -0.30; H[5] = -1.15;
      H[9] = 0.32 * upX; H[10] = -0.30; H[11] = 1.15;
    } else if (dc === DC_HE) {
      // Airborne flail -> strongly asymmetric flung arms settling heavily after second bounce
      const armX = faceUp ? 0.03 : -0.03;
      const lHi = tuckL ? 0.34 : -0.26;
      const rHi = tuckL ? -0.24 : 0.34;
      H[0] = S[0] + armX + 0.14 * flail;
      H[1] = S[1] + lerp(-0.46, lHi + 0.10 * s1, sk) + 0.28 * flail;
      H[2] = S[2] - 0.08 - (0.42 + 0.10 * s2) * sk - 0.16 * flail;
      H[3] = -0.25 * upX; H[4] = -0.35; H[5] = -1;
      H[6] = S[3] + armX - 0.10 * flail;
      H[7] = S[4] + lerp(-0.46, rHi - 0.10 * s2, sk) + 0.24 * flail;
      H[8] = S[5] + 0.08 + (0.36 + 0.10 * s1) * sk + 0.16 * flail;
      H[9] = -0.25 * upX; H[10] = -0.35; H[11] = 1;
    } else if (dc === DC_HEADSHOT) {
      // Lights-out drop: hands lose weapon grip with brief outward slip, then fall slack beside hips
      const armX = faceUp ? 0.02 : -0.02;
      H[0] = S[0] + armX + 0.08 * upX * flail;
      H[1] = lerp(S[1] - 0.48, P.py - 0.02 + 0.03 * s1, sk) + 0.06 * flail;
      H[2] = lerp(S[2] - 0.06, P.pz - 0.21 - 0.03 * Math.abs(s2), sk) - 0.08 * flail;
      H[6] = S[3] + armX + 0.08 * upX * flail;
      H[7] = lerp(S[4] - 0.48, P.py - 0.02 + 0.03 * s2, sk) + 0.06 * flail;
      H[8] = lerp(S[5] + 0.06, P.pz + 0.21 + 0.03 * Math.abs(s1), sk) + 0.08 * flail;
      H[3] = 0.15 * upX; H[4] = -0.35; H[5] = -1;
      H[9] = 0.15 * upX; H[10] = -0.35; H[11] = 1;
    } else if (dc === DC_FLANK) {
      // Figure-4 mid-stride twist: leading arm overhead (arced outboard), trailing arm naturally bent beside waist
      const armX = faceUp ? 0.03 : -0.03;
      const armArc = 0.28 * Math.sin(Math.PI * sk);
      const fwdArc = 0.14 * upX * Math.sin(Math.PI * sk) + 0.08 * upX * flail;
      if (tuckL) {
        H[0] = lerp(S[0] + 0.04, S[0] + armX, sk) + fwdArc;
        H[1] = lerp(S[1] - 0.48, S[1] + 0.30 + 0.03 * s1, sk);
        H[2] = lerp(S[2] - 0.06, S[2] - 0.22 - 0.04 * Math.abs(s2), sk) - armArc;
        H[6] = lerp(S[3] + 0.04, P.px + armX, sk);
        H[7] = lerp(S[4] - 0.48, P.py - 0.02 + 0.04 * s2, sk);
        H[8] = lerp(S[5] + 0.06, P.pz + 0.24 + 0.04 * Math.abs(s1), sk) + 0.08 * flail;
      } else {
        H[0] = lerp(S[0] + 0.04, P.px + armX, sk);
        H[1] = lerp(S[1] - 0.48, P.py - 0.02 + 0.04 * s1, sk);
        H[2] = lerp(S[2] - 0.06, P.pz - 0.24 - 0.04 * Math.abs(s2), sk) - 0.08 * flail;
        H[6] = lerp(S[3] + 0.04, S[3] + armX, sk) + fwdArc;
        H[7] = lerp(S[4] - 0.48, S[4] + 0.30 + 0.03 * s2, sk);
        H[8] = lerp(S[5] + 0.06, S[5] + 0.22 + 0.04 * Math.abs(s1), sk) + armArc;
      }
      H[3] = 0.16 * upX; H[4] = -0.35; H[5] = -1;
      H[9] = 0.16 * upX; H[10] = -0.35; H[11] = 1;
    } else {
      // DC_STD: weighted asymmetric collapse with mid-fall balance-loss flail before settling slack
      const bentX = faceUp ? 0.19 : 0.02;
      const trailX = faceUp ? 0.02 : -0.03;
      if (tuckL) {
        H[0] = lerp(S[0] + 0.04, C[0] + bentX, sk) + 0.10 * upX * flail;
        H[1] = lerp(S[1] - 0.48, P.py + 0.14 + 0.04 * s1, sk) + 0.12 * flail;
        H[2] = lerp(S[2] - 0.06, P.pz - 0.16 + 0.04 * s2, sk) - 0.14 * flail;
        H[6] = S[3] + trailX + 0.10 * upX * flail;
        H[7] = S[4] + lerp(-0.48, -0.22 + 0.14 * s2, sk) + 0.16 * flail;
        H[8] = S[5] + 0.08 + (0.34 + 0.08 * s1) * sk + 0.14 * flail;
      } else {
        H[0] = S[0] + trailX + 0.10 * upX * flail;
        H[1] = S[1] + lerp(-0.48, -0.22 + 0.14 * s1, sk) + 0.16 * flail;
        H[2] = S[2] - 0.08 - (0.34 + 0.08 * s2) * sk - 0.14 * flail;
        H[6] = lerp(S[3] + 0.04, C[0] + bentX, sk) + 0.10 * upX * flail;
        H[7] = lerp(S[4] - 0.48, P.py + 0.14 + 0.04 * s2, sk) + 0.12 * flail;
        H[8] = lerp(S[5] + 0.06, P.pz + 0.16 + 0.04 * s1, sk) + 0.14 * flail;
      }
      H[3] = 0.2 * upX; H[4] = -0.45 * (1 - sk) - 0.15; H[5] = -1;
      H[9] = 0.2 * upX; H[10] = -0.45 * (1 - sk) - 0.15; H[11] = 1;
    }

    applyPose(slot.bones, P);
    // Record IK-reached palms and toe tips in body space for exact floor-clearance lift (zero alloc)
    for (let s = 0; s < 2; s++) {
      const fb = slot.bones[s ? B_FARM_R : B_FARM_L];
      _vx.set(0, -FARM, 0).applyQuaternion(fb.quaternion).add(fb.position);
      _corpsePalms[s * 3] = _vx.x;
      _corpsePalms[s * 3 + 1] = _vx.y;
      _corpsePalms[s * 3 + 2] = _vx.z;
      const ft = slot.bones[s ? B_FOOT_R : B_FOOT_L];
      _vx.set(0.18, -ANKLE_H, 0).applyQuaternion(ft.quaternion).add(ft.position);
      _corpseToes[s * 3] = _vx.x;
      _corpseToes[s * 3 + 1] = _vx.y;
      _corpseToes[s * 3 + 2] = _vx.z;
    }

    for (let b = 0; b < N_BONES; b++) slot.bones[b].scale.setScalar(1);
    const dm = slot.dismemberMask;
    const caps = slot.stumpCaps;
    if (caps) {
      for (let ci = 0; ci < 5; ci++) caps[ci].visible = false;
    }
    if (dm > 0) {
      const showCaps = Boolean(caps) && (dm & 32) === 0;
      if (dm & 1) {
        slot.bones[B_HEAD].position.set(P.neck[0], P.neck[1], P.neck[2]);
        slot.bones[B_HEAD].scale.setScalar(0);
        if (showCaps) { caps[0].position.set(0.006, NECK_Y + 0.040, 0); caps[0].visible = true; }
      }
      if (dm & 2) {
        slot.bones[B_UARM_L].position.set(S[0], S[1], S[2]);
        slot.bones[B_FARM_L].position.set(S[0], S[1], S[2]);
        slot.bones[B_UARM_L].scale.setScalar(0);
        slot.bones[B_FARM_L].scale.setScalar(0);
        if (showCaps) { caps[1].position.set(0, SHOULDER_Y - 0.015, -(SHOULDER_W + 0.033)); caps[1].visible = true; }
      }
      if (dm & 4) {
        slot.bones[B_UARM_R].position.set(S[3], S[4], S[5]);
        slot.bones[B_FARM_R].position.set(S[3], S[4], S[5]);
        slot.bones[B_UARM_R].scale.setScalar(0);
        slot.bones[B_FARM_R].scale.setScalar(0);
        if (showCaps) { caps[2].position.set(0, SHOULDER_Y - 0.015, SHOULDER_W + 0.033); caps[2].visible = true; }
      }
      if (dm & 8) {
        slot.bones[B_THIGH_L].position.set(P.hip[0], P.hip[1], P.hip[2]);
        slot.bones[B_SHIN_L].position.set(P.hip[0], P.hip[1], P.hip[2]);
        slot.bones[B_FOOT_L].position.set(P.hip[0], P.hip[1], P.hip[2]);
        slot.bones[B_THIGH_L].scale.setScalar(0);
        slot.bones[B_SHIN_L].scale.setScalar(0);
        slot.bones[B_FOOT_L].scale.setScalar(0);
        if (showCaps) { caps[3].position.set(0, -0.092, -HIP_W); caps[3].visible = true; }
      }
      if (dm & 16) {
        slot.bones[B_THIGH_R].position.set(P.hip[3], P.hip[4], P.hip[5]);
        slot.bones[B_SHIN_R].position.set(P.hip[3], P.hip[4], P.hip[5]);
        slot.bones[B_FOOT_R].position.set(P.hip[3], P.hip[4], P.hip[5]);
        slot.bones[B_THIGH_R].scale.setScalar(0);
        slot.bones[B_SHIN_R].scale.setScalar(0);
        slot.bones[B_FOOT_R].scale.setScalar(0);
        if (showCaps) { caps[4].position.set(0, -0.092, HIP_W); caps[4].visible = true; }
      }
    }
  }

  function poseCorpse(slot) {
    const dc = slot.dc;
    const seed = slot.seed >>> 0;
    const s1 = (((seed >>> 8) & 0xff) / 127.5) - 1;
    const flip = (seed & 0x1000000) ? -1 : 1;
    const elapsed = slot.animate ? Math.max(0, slot.simAge) : 4.0;
    const cScale = (dc === DC_HE || dc === DC_PRONE) ? 1.0 : (1.0 - 0.16 * slot.startCrouch);
    let th = Math.PI / 2;
    let pivRx = 0;
    let buckle = 0;
    let whip = 0;
    let flail = 0;
    let clutch = 0;
    let dip = 0;
    let slide = 0;
    let launchY = 0;
    let boneK = 1;
    let settleK = 1;

    if (!slot.animate) {
      th = Math.PI / 2;
      slide = slot.laidDown ? 0 : slot.launchDist;
      clutch = dc === DC_MELEE ? 1 : 0;
      boneK = 1;
      settleK = 1;
    } else if (dc === DC_PRONE || slot.laidDown) {
      // Smooth 0.42 s cheek-flat slump from prone firing posture with delayed head/limb relaxation
      th = Math.PI / 2;
      slide = 0;
      boneK = smooth01(elapsed / 0.42);
      settleK = smooth01(elapsed / 0.54);
    } else if (dc === DC_HE) {
      // HE blast (0.74 s): parabolic arc + real mid-air 3D barrel-roll + limb flail settling to pivRx = 0
      const T = clamp(elapsed / 0.74, 0, 1.4);
      if (T < 0.62) {
        const u = T / 0.62;
        th = (Math.PI / 2) * smooth01(u * 1.18);
        launchY = slot.launchH * Math.sin(Math.PI * u);
        slide = slot.launchDist * (0.76 * u);
        pivRx = slot.spinSign * (1.15 + 0.45 * Math.abs(s1)) * Math.sin(Math.PI * u);
        flail = Math.sin(Math.PI * u);
      } else if (T < 0.86) {
        const u = (T - 0.62) / 0.24;
        th = Math.PI / 2 - 0.14 * Math.sin(Math.PI * u);
        launchY = slot.launchH * 0.20 * Math.sin(Math.PI * u);
        slide = slot.launchDist * (0.76 + 0.17 * u);
        pivRx = -slot.spinSign * 0.16 * Math.sin(Math.PI * u);
        flail = 0.25 * Math.sin(Math.PI * u);
      } else if (T < 1.0) {
        const u = (T - 0.86) / 0.14;
        th = Math.PI / 2;
        slide = slot.launchDist * (0.93 + 0.07 * smooth01(u));
      } else {
        th = Math.PI / 2;
        slide = slot.launchDist;
      }
      boneK = smooth01(clamp(th / (Math.PI / 2), 0, 1));
      settleK = smooth01(elapsed / 0.90);
    } else if (dc === DC_SG) {
      // Close shotgun blowback (0.72 s): heavy punch-back stagger, knee-buckle hop & wall-clamped skid
      const dur = 0.72 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (T < 0.42) whip = Math.sin(Math.PI * smooth01(T / 0.42));
      if (T < 0.22) {
        const u = T / 0.22;
        th = 0.36 * smooth01(u);
        launchY = slot.launchH * Math.sin(Math.PI * u * 0.5);
        slide = slot.launchDist * (0.28 * smooth01(u));
        buckle = 0.46 * Math.sin(Math.PI * u * 0.65);
        flail = 0.42 * smooth01(u);
      } else if (T < 0.72) {
        const u = (T - 0.22) / 0.50;
        th = lerp(0.36, Math.PI / 2, u * u);
        launchY = slot.launchH * Math.cos(Math.PI * u * 0.5);
        slide = slot.launchDist * (0.28 + 0.58 * smooth01(u));
        buckle = 0.46 * Math.cos(Math.PI * u * 0.5);
        flail = 0.42 * Math.sin(Math.PI * (0.5 + 0.5 * u));
      } else if (T < 1.0) {
        const u = (T - 0.72) / 0.28;
        th = Math.PI / 2 - 0.13 * Math.sin(Math.PI * u);
        slide = slot.launchDist * (0.86 + 0.14 * smooth01(u));
      } else {
        th = Math.PI / 2;
        slide = slot.launchDist;
      }
      boneK = smooth01(clamp(th / (Math.PI / 2), 0, 1));
      settleK = smooth01(elapsed / (dur + 0.18));
    } else if (dc === DC_DMR) {
      // DMR snap-fold (0.48 s): crisp head/chest whip-back, immediate knee-fold collapse (zero upright freeze)
      const dur = 0.48 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (elapsed < 0.13) whip = Math.sin(Math.PI * clamp(elapsed / 0.13, 0, 1));
      if (T < 0.76) {
        const u = T / 0.76;
        th = (Math.PI / 2) * (0.14 * smooth01(u * 2.4) + 0.86 * u * u);
        buckle = Math.sin(Math.PI * Math.pow(u, 0.72)) * 0.96;
        flail = 0.32 * Math.sin(Math.PI * u);
      } else if (T < 1.0) {
        const u = (T - 0.76) / 0.24;
        th = Math.PI / 2 - 0.06 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      dip = 0.18 * buckle;
      const k0 = clamp(th / (Math.PI / 2), 0, 1);
      slide = slot.launchDist * smooth01(k0);
      boneK = smooth01(k0);
      settleK = smooth01(elapsed / (dur + 0.18));
    } else if (dc === DC_MELEE) {
      // Close-quarters melee fetal crumple (0.48 s)
      const dur = 0.48 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (T < 0.74) {
        const u = T / 0.74;
        th = (Math.PI / 2) * (0.20 * smooth01(u * 2.2) + 0.80 * u * u);
        buckle = Math.sin(Math.PI * Math.pow(u, 0.78)) * 0.88;
      } else if (T < 1.0) {
        const u = (T - 0.74) / 0.26;
        th = Math.PI / 2 - 0.05 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      dip = 0.15 * buckle;
      clutch = smooth01(clamp(T / 0.58, 0, 1));
      slide = slot.launchDist * smooth01(clamp(T / 0.80, 0, 1));
      boneK = smooth01(clamp(th / (Math.PI / 2), 0, 1));
      settleK = smooth01(elapsed / (dur + 0.18));
    } else if (dc === DC_HEADSHOT) {
      // Headshot instant marionette collapse (0.44 s): immediate knee-give & whip, no upright dead-zone
      const dur = 0.44 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (elapsed < 0.12) whip = Math.sin(Math.PI * clamp(elapsed / 0.12, 0, 1));
      if (T < 0.74) {
        const u = T / 0.74;
        th = (Math.PI / 2) * (0.18 * smooth01(u * 2.6) + 0.82 * u * u);
        buckle = Math.sin(Math.PI * Math.pow(u, 0.65)) * 0.94;
        flail = 0.22 * Math.sin(Math.PI * u);
      } else if (T < 1.0) {
        const u = (T - 0.74) / 0.26;
        th = Math.PI / 2 - 0.065 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      dip = 0.17 * buckle;
      const k0 = clamp(th / (Math.PI / 2), 0, 1);
      slide = slot.launchDist * smooth01(k0);
      boneK = smooth01(k0);
      settleK = smooth01(elapsed / (dur + 0.18));
    } else if (dc === DC_FLANK) {
      // Flank spin-fall (0.56 s): immediate twisted knee-buckle & torso spin into figure-4 settle
      const dur = 0.56 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (elapsed < 0.14) whip = 0.7 * Math.sin(Math.PI * clamp(elapsed / 0.14, 0, 1));
      if (T < 0.72) {
        const u = T / 0.72;
        th = (Math.PI / 2) * (0.15 * smooth01(u * 2.4) + 0.85 * u * u);
        buckle = 0.52 * Math.sin(Math.PI * Math.pow(u, 0.78));
        flail = 0.36 * Math.sin(Math.PI * u);
      } else if (T < 1.0) {
        const u = (T - 0.72) / 0.28;
        th = Math.PI / 2 - 0.09 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      const k0 = clamp(th / (Math.PI / 2), 0, 1);
      dip = 0.10 * buckle + 0.04 * Math.sin(Math.PI * k0);
      slide = slot.launchDist * smooth01(k0);
      boneK = smooth01(k0);
      settleK = smooth01(elapsed / (dur + 0.18));
    } else {
      // DC_STD (0.58 s): weighted asymmetric 2-beat tactical collapse with kinetic knee-buckle & arm flail
      const dur = 0.58 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (elapsed < 0.14) whip = 0.65 * Math.sin(Math.PI * clamp(elapsed / 0.14, 0, 1));
      if (T < 0.24) {
        const u = T / 0.24;
        th = 0.28 * smooth01(u);
        buckle = 0.62 * Math.sin(Math.PI * u * 0.65);
        flail = 0.38 * smooth01(u);
      } else if (T < 0.74) {
        const u = (T - 0.24) / 0.50;
        th = lerp(0.28, Math.PI / 2, u * u);
        buckle = 0.62 * Math.cos(Math.PI * u * 0.5);
        flail = 0.38 * Math.sin(Math.PI * (0.5 + 0.5 * u));
      } else if (T < 1.0) {
        const u = (T - 0.74) / 0.26;
        th = Math.PI / 2 - 0.095 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      const k0 = clamp(th / (Math.PI / 2), 0, 1);
      dip = 0.11 * buckle + 0.04 * Math.sin(Math.PI * k0);
      slide = slot.launchDist * smooth01(k0);
      boneK = smooth01(k0);
      settleK = smooth01(elapsed / (dur + 0.18));
    }

    if (slot.startTh > 0 && !slot.laidDown && dc !== DC_HE) {
      const midK = clamp(th / (Math.PI / 2), 0, 1);
      th = lerp(slot.startTh, Math.PI / 2, midK);
      // Fold knees smoothly on frame 0 so pelvis descends from mid-dive height instead of bouncing upward
      const midBuckle = 0.78 * (1 - smooth01(elapsed / 0.34));
      if (midBuckle > buckle) buckle = midBuckle;
      dip = Math.max(dip, 0.24 * buckle);
    }
    if (elapsed > 3.8 || !slot.animate) slot.done = true;
    const k = th / (Math.PI / 2);
    slot.yawGroup.rotation.y = -slot.fallAng;
    // Body twists as it falls toward a natural settled side (supine, prone, or 3/4 prone for backstab)
    const rel = wrapPi(slot.aim - slot.fallAng);
    const flat = (dc === DC_MELEE && slot.isBackstab)
      ? 0
      : (Math.abs(rel) > Math.PI / 2 ? Math.PI * Math.sign(rel || 1) : 0);
    const restCant = dc === DC_MELEE ? (slot.isBackstab ? 0.34 * flip : 0.22 * flip) : 0;
    const twistDelta = (dc === DC_FLANK || dc === DC_HE)
      ? wrapPi(flat - rel) + slot.spinSign * Math.PI
      : wrapPi(flat + restCant - rel);
    const bodyYawRest = -(rel + twistDelta);
    const bodyYaw = (dc === DC_PRONE || slot.laidDown)
      ? 0
      : -(rel + twistDelta * smooth01(k * 1.25));
    const faceUp = Math.cos(bodyYawRest) < 0 && dc !== DC_PRONE && !slot.laidDown;

    slot.body.rotation.set(0, bodyYaw, 0);
    slot.pivot.rotation.set(pivRx, 0, -th);
    slot.pivot.position.x = slide;
    const restDecay = 1 - smooth01((k - 0.60) / 0.40);
    const basePivY = (slot.startTh > 0 && !slot.laidDown && dc !== DC_HE)
      ? 0.21 * smooth01(elapsed / 0.42) * restDecay - dip
      : 0.21 * k * restDecay - dip + launchY;
    slot.skin.visible = (slot.dismemberMask & 32) === 0;
    poseCorpseBones(slot, boneK, buckle, whip, flail, clutch, faceUp, settleK);

    // Two-point contact-plane settle pitch (applied on body.rotation.z with 'ZYX' so pivot.rotation.z stays -th!)
    const dm = slot.dismemberMask;
    if ((dm & 32) === 0) {
      const cY = Math.cos(bodyYaw);
      const sY = Math.sin(bodyYaw);
      const cX = Math.cos(pivRx);
      const sX = Math.sin(pivRx);
      const P = pose;
      const b = slot.bones;
      let dTh = 0;
      const tiltW = smooth01((k - 0.82) / 0.18) * settleK * (dc === DC_HE ? smooth01((elapsed - 0.74) / 0.16) : 1);
      if (tiltW > 0.001 && Math.abs(pivRx) < 1e-4) {
        const cT0 = Math.cos(th);
        const sT0 = Math.sin(th);
        // Zero-alloc lower/upper body contact hulls (max 9 lower, 10 upper points)
        const lx = _cLowX, lg = _cLowG, ux = _cUpX, ug = _cUpG;
        let nl = 0, nu = 0;
        let tp = b[B_PELVIS].position;
        nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.145, tp.x, tp.y, tp.z);
        if ((dm & 8) === 0) {
          tp = b[B_THIGH_L].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.105, tp.x, tp.y, tp.z);
          tp = b[B_SHIN_L].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.085, tp.x, tp.y, tp.z);
          tp = b[B_FOOT_L].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.075, tp.x, tp.y, tp.z);
          nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.045, _corpseToes[0], _corpseToes[1], _corpseToes[2]);
        }
        if ((dm & 16) === 0) {
          tp = b[B_THIGH_R].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.105, tp.x, tp.y, tp.z);
          tp = b[B_SHIN_R].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.085, tp.x, tp.y, tp.z);
          tp = b[B_FOOT_R].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.075, tp.x, tp.y, tp.z);
          nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.045, _corpseToes[3], _corpseToes[4], _corpseToes[5]);
        }
        tp = b[B_CHEST].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.155, tp.x, tp.y, tp.z);
        if ((dm & 1) === 0) {
          tp = b[B_HEAD].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.110, tp.x, tp.y, tp.z);
          nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.165, P.neck[0] + _frHead[3] * HEAD_C, P.neck[1] + _frHead[4] * HEAD_C, P.neck[2] + _frHead[5] * HEAD_C);
          nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.095, P.neck[0] + _frHead[3] * HEAD_TOP, P.neck[1] + _frHead[4] * HEAD_TOP, P.neck[2] + _frHead[5] * HEAD_TOP);
        }
        if ((dm & 2) === 0) {
          tp = b[B_UARM_L].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.100, tp.x, tp.y, tp.z);
          tp = b[B_FARM_L].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.075, tp.x, tp.y, tp.z);
          nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.065, _corpsePalms[0], _corpsePalms[1], _corpsePalms[2]);
        }
        if ((dm & 4) === 0) {
          tp = b[B_UARM_R].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.100, tp.x, tp.y, tp.z);
          tp = b[B_FARM_R].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.075, tp.x, tp.y, tp.z);
          nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.065, _corpsePalms[3], _corpsePalms[4], _corpsePalms[5]);
        }
        if (nl > 0 && nu > 0) {
          let iL = 0;
          for (let i = 1; i < nl; i++) if (lg[i] < lg[iL]) iL = i;
          let slope = 0;
          let bestS = 1e9;
          for (let j = 0; j < nu; j++) {
            const dx = ux[j] - lx[iL];
            if (dx > 0.12) {
              const s = (ug[j] - lg[iL]) / dx;
              if (s < bestS) bestS = s;
            }
          }
          if (bestS < 1e8) {
            slope = bestS;
            let iL2 = 0;
            let bestG = lg[0] - slope * lx[0];
            for (let i = 1; i < nl; i++) {
              const gv = lg[i] - slope * lx[i];
              if (gv < bestG) { bestG = gv; iL2 = i; }
            }
            if (iL2 !== iL) {
              bestS = 1e9;
              for (let j = 0; j < nu; j++) {
                const dx = ux[j] - lx[iL2];
                if (dx > 0.12) {
                  const s = (ug[j] - lg[iL2]) / dx;
                  if (s < bestS) bestS = s;
                }
              }
              if (bestS < 1e8) slope = bestS;
            }
          }
          dTh = clamp(slope, -0.26, 0.26) * tiltW;
          slot.body.rotation.set(0, bodyYaw, -dTh);
        }
      }
      const cT = Math.cos(th + dTh);
      const sT = Math.sin(th + dTh);
      const uBx = BODY_SCALE * (-cY * sT * cX + sY * sX);
      const uBy = BODY_SCALE * (cT * cX);
      const uBz = BODY_SCALE * (-sY * sT * cX - cY * sX);
      let maxDef = -1e9;
      let bp = b[B_PELVIS].position;
      maxDef = floorDeficit(maxDef, 0.145, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
      bp = b[B_CHEST].position;
      maxDef = floorDeficit(maxDef, 0.155, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
      if ((dm & 1) === 0) {
        bp = b[B_HEAD].position;
        maxDef = floorDeficit(maxDef, 0.110, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(
          maxDef, 0.165, basePivY, uBx, uBy, uBz,
          P.neck[0] + _frHead[3] * HEAD_C, P.neck[1] + _frHead[4] * HEAD_C, P.neck[2] + _frHead[5] * HEAD_C,
        );
        maxDef = floorDeficit(
          maxDef, 0.095, basePivY, uBx, uBy, uBz,
          P.neck[0] + _frHead[3] * HEAD_TOP, P.neck[1] + _frHead[4] * HEAD_TOP, P.neck[2] + _frHead[5] * HEAD_TOP,
        );
      }
      if ((dm & 2) === 0) {
        bp = b[B_UARM_L].position;
        maxDef = floorDeficit(maxDef, 0.100, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_FARM_L].position;
        maxDef = floorDeficit(maxDef, 0.075, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(maxDef, 0.065, basePivY, uBx, uBy, uBz, _corpsePalms[0], _corpsePalms[1], _corpsePalms[2]);
      }
      if ((dm & 4) === 0) {
        bp = b[B_UARM_R].position;
        maxDef = floorDeficit(maxDef, 0.100, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_FARM_R].position;
        maxDef = floorDeficit(maxDef, 0.075, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(maxDef, 0.065, basePivY, uBx, uBy, uBz, _corpsePalms[3], _corpsePalms[4], _corpsePalms[5]);
      }
      if ((dm & 8) === 0) {
        bp = b[B_THIGH_L].position;
        maxDef = floorDeficit(maxDef, 0.105, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_SHIN_L].position;
        maxDef = floorDeficit(maxDef, 0.085, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_FOOT_L].position;
        maxDef = floorDeficit(maxDef, 0.075, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(maxDef, 0.045, basePivY, uBx, uBy, uBz, _corpseToes[0], _corpseToes[1], _corpseToes[2]);
      }
      if ((dm & 16) === 0) {
        bp = b[B_THIGH_R].position;
        maxDef = floorDeficit(maxDef, 0.105, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_SHIN_R].position;
        maxDef = floorDeficit(maxDef, 0.085, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_FOOT_R].position;
        maxDef = floorDeficit(maxDef, 0.075, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(maxDef, 0.045, basePivY, uBx, uBy, uBz, _corpseToes[3], _corpseToes[4], _corpseToes[5]);
      }
      const floorLift = 0.5 * (maxDef + Math.sqrt(maxDef * maxDef + 0.000064));
      slot.pivot.position.y = basePivY + floorLift;
    } else {
      slot.pivot.position.y = basePivY;
    }

    // Position the organic blood pool under the resting torso with its trail extending back behind the corpse
    const ca = Math.cos(slot.fallAng);
    const sa = Math.sin(slot.fallAng);
    const torsoOff = slot.laidDown ? slot.backOff : ((dm & 32) ? 0.18 : (slide + 0.78));
    slot.stain.position.set(ca * torsoOff, 0.048, sa * torsoOff);
    slot.stainU.uDir.value.set(ca, sa);
    slot.stainU.uStyle.value = slot.variant;
    slot.stainU.uTrail.value = slot.variant === 3
      ? clamp(0.85 + slide * 0.75, 0.85, 1.95)
      : (dc === DC_SG
        ? clamp(1.05 + slide * 0.95, 1.05, 2.0)
        : (slot.laidDown ? 0.55 : clamp(0.82 + slide * 0.9, 0.82, 1.35)));
    const seepStart = slot.variant === 3 ? 0.12 : 0.22;
    const seepSpan = slot.variant === 3 ? 2.4 : 3.2;
    slot.stainU.uA.value = slot.animate ? clamp((elapsed - seepStart) / seepSpan, 0, 1) : 1;
  }

  function findCorpse(agentId) {
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (corpses[i].active && corpses[i].agentId === agentId) return corpses[i];
    }
    return null;
  }

  function getCorpseInfo(agentId) {
    const slot = findCorpse(agentId);
    return slot ? slot.info : null;
  }

  function recordDowned(agentId, x, y, aim, team, animateOpt, frame) {
    if (agentId === undefined || agentId === null) return;
    if (findCorpse(agentId)) return;
    let slot = null;
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (!corpses[i].active) { slot = corpses[i]; break; }
    }
    if (!slot) slot = corpses[0];
    const m = motion[agentId & 31];
    const animate = animateOpt !== undefined ? animateOpt : (lastCont && m.alivePrev);
    setupCorpse(slot, agentId, x, y, aim, team, animate);
    if (frame) {
      resolveFallDir(slot, frame, x, y);
    } else {
      slot.pendingDir = true;
    }
  }

  // Hit direction: prefer lethal flesh/head/melee tracers closest to (x, y). Populates `_hit` and returns angle or NaN.
  function hitDirAt(frame, x, y) {
    _hit.ang = NaN;
    _hit.kind = 0;
    _hit.weapon = -1;
    _hit.dist = 6.0;
    const trs = frame && frame.tracers;
    if (!trs || !trs.length) return NaN;
    const maxD2 = 1.6 * 1.6;
    let bestScore = maxD2;
    for (let i = 0; i < trs.length; i++) {
      const tr = trs[i];
      if (!tr) continue;
      const dx = tr.x1 - x;
      const dy = tr.y1 - y;
      const d2 = dx * dx + dy * dy;
      if (d2 >= maxD2) continue;
      const hk = tr.hit_kind | 0;
      const isLethal = hk === 3 || hk === 4 || hk === 6 || hk === 9 || hk === 10;
      const score = d2 * (isLethal ? 0.25 : 1.0);
      if (score < bestScore) {
        bestScore = score;
        _hit.ang = Math.atan2(tr.y1 - tr.y0, tr.x1 - tr.x0);
        _hit.kind = hk;
        const tw = tr.weapon;
        _hit.weapon = (tw === 0 || tw === 1 || tw === 2 || tw === 3 || tw === 4) ? tw : -1;
        const d = Math.hypot(tr.x1 - tr.x0, tr.y1 - tr.y0);
        _hit.dist = Number.isFinite(d) && d > 1e-3 ? d : 6.0;
      }
    }
    return _hit.ang;
  }

  function findKillEvent(frame, agentId) {
    _killEv.found = false;
    _killEv.weapon = -1;
    _killEv.isHe = false;
    _killEv.isHeadshot = false;
    _killEv.isFlank = false;
    _killEv.isMelee = false;
    _killEv.isBackstab = false;
    _killEv.helmetBreak = false;
    _killEv.killerId = -1;
    const evs = frame && frame.events;
    if (Array.isArray(evs)) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e) continue;
        if (e.kind === 'helmet_break' && (e.victim === agentId || e.id === agentId)) {
          _killEv.helmetBreak = true;
          continue;
        }
        if ((e.kind === 'kill' || e.kind === 'team_kill') && (e.victim === agentId || e.id === agentId)) {
          _killEv.found = true;
          applyKillEventFields(_killEv, e);
        }
      }
    }
    if (!_killEv.found) {
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        const h = killHints[i];
        if (!h.used || h.victim !== agentId) continue;
        h.used = false;
        const dtHint = clockSec - h.time;
        if (dtHint < 0 || dtHint > 0.25) continue;
        if (h.hasKill) {
          _killEv.found = true;
          _killEv.weapon = h.weapon;
          _killEv.isHe = h.isHe;
          _killEv.isHeadshot = h.isHeadshot;
          _killEv.isFlank = h.isFlank;
          _killEv.isMelee = h.isMelee;
          _killEv.isBackstab = h.isBackstab;
          if (h.helmetBreak) _killEv.helmetBreak = true;
          _killEv.killerId = h.killerId;
          break;
        } else if (h.helmetBreak && dtHint <= 0.12) {
          _killEv.helmetBreak = true;
        }
      }
    } else {
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        if (killHints[i].used && killHints[i].victim === agentId) killHints[i].used = false;
      }
    }
    return _killEv;
  }

  function resolveFallDir(slot, frame, x, y) {
    slot.pendingDir = false;
    const m = motion[slot.agentId & 31];
    const t = slot.info.team === 1 ? 1 : 0;
    const role = clamp(slot.info.role | 0, 0, 2);
    // Only a death seen live (alive on the previous tick) can be a blast kill: a corpse re-recorded
    // after a replay scrub or rewind must not be torn apart by a grenade in the frame it lands on.
    const blast = slot.animate ? detectExplosionKill(frame, slot.agentId, x, y) : null;
    if (blast && blast.found) {
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        if (killHints[i].used && killHints[i].victim === slot.agentId) killHints[i].used = false;
      }
      const dx = x - blast.bx;
      const dz = y - blast.bz;
      const blastAng = Math.hypot(dx, dz) > 0.08
        ? Math.atan2(dz, dx)
        : (slot.aim + Math.PI + (((slot.seed & 0xff) / 255) - 0.5) * 0.9);
      slot.laidDown = false;
      slot.startTh = 0;
      slot.startCrouch = 0;
      slot.backOff = 0;
      slot.group.position.set(x, 0, y);
      slot.fallAng = blastAng;
      slot.dc = DC_HE;
      slot.variant = 3;
      slot.killWeapon = 5;
      slot.hitDist = blast.dist;
      slot.isHeadshot = false;
      slot.isBackstab = false;
      slot.blastX = blast.bx;
      slot.blastZ = blast.bz;
      slot.blastDist = blast.dist;
      slot.isBomb = blast.isBomb;
      slot.dismemberMask = computeDismemberMask(slot.seed, blast.dist, blast.isBomb);
      const power = blast.isBomb
        ? clamp(1.35 - blast.dist / 16.0, 0.5, 1.35)
        : clamp(1.3 - blast.dist / 6.5, 0.4, 1.25);
      slot.launchDist = (slot.dismemberMask & 32)
        ? 0
        : safeSlideDist(x, y, blastAng, 0.85 + power * 1.35);
      slot.launchH = (slot.dismemberMask & 32) ? 0 : (0.55 + power * 0.85);
      slot.helmetPop = Boolean(slot.animate && m.helmet && (slot.dismemberMask & 1) === 0);
      if (slot.helmetPop) {
        slot.skin.geometry = bodyGeom(t, role, false, Boolean(m.backShield));
        if (slot.skinGlass) {
          const vg = visorGeom(t, role, false);
          if (vg) { slot.skinGlass.geometry = vg; slot.skinGlass.visible = true; } else { slot.skinGlass.visible = false; }
        }
      }
      computeCorpseVel(slot, m);
      syncCorpseInfo(slot, t, role, slot.helmetPop ? false : slot.info.helmet);
      poseCorpse(slot);
      return;
    }

    findKillEvent(frame, slot.agentId);
    let a = hitDirAt(frame, x, y);
    let hitDist = _hit.dist;
    let agVictim = null;
    if (frame && Array.isArray(frame.agents)) {
      const ags = frame.agents;
      for (let i = 0; i < ags.length; i++) {
        const ag = ags[i];
        if (!ag) continue;
        const id = ag.id ?? i;
        if (id === slot.agentId) agVictim = ag;
        if (Number.isNaN(a) && _killEv.killerId >= 0 && id === _killEv.killerId) {
          const kdx = x - ag.x;
          const kdz = y - ag.y;
          const kd = Math.hypot(kdx, kdz);
          if (kd > 1e-3) {
            a = Math.atan2(kdz, kdx);
            hitDist = kd;
          }
        }
      }
    }
    if (!Number.isNaN(a) && !slot.laidDown && slot.startTh <= 0) slot.fallAng = a;
    slot.hitDist = Number.isFinite(hitDist) ? hitDist : 6.0;

    const lostHelmetOnKill = Boolean(
      slot.animate && m.helmet && ((agVictim && !agVictim.has_helmet) || _killEv.helmetBreak),
    );
    const resolvedWeapon = _killEv.weapon >= 0 ? _killEv.weapon : _hit.weapon;
    const isHeadshot = Boolean(_hit.kind === 6 || _killEv.isHeadshot || lostHelmetOnKill);
    const isMelee = Boolean(
      _killEv.isMelee || resolvedWeapon === 4 || (!_killEv.found && (_hit.kind === 9 || _hit.kind === 10)),
    );
    const isBackstab = Boolean(_killEv.isBackstab || (!_killEv.found && _hit.kind === 10) || (isMelee && _hit.kind === 10));
    const rel = wrapPi(slot.fallAng - slot.aim);
    const absRel = Math.abs(rel);
    if (absRel > 0.1) slot.spinSign = rel >= 0 ? 1 : -1;
    // If dying with a solid wall directly behind the fall line, deflect along the clearest corridor
    // so the fallen upper body and head do not clip into concrete.
    if (!slot.laidDown && slot.startTh <= 0) {
      slot.fallAng = findClearFallAng(x, y, slot.fallAng, slot.spinSign);
    }

    slot.isHeadshot = isHeadshot;
    slot.isBackstab = isBackstab;
    slot.killWeapon = _killEv.isHe
      ? 5
      : (resolvedWeapon >= 0 ? resolvedWeapon : (isMelee ? 4 : -1));
    slot.launchH = 0;

    // Full fallen body reach (~1.90 m from feet pivot to top of helmet + wall margin) for non-HE slides
    const BODY_WALL_REACH = 1.90;
    if (slot.laidDown) {
      slot.dc = DC_PRONE;
      slot.variant = isHeadshot ? 1 : 0;
      slot.launchDist = 0;
    } else if (isMelee) {
      slot.dc = DC_MELEE;
      slot.variant = 2;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, isBackstab ? 0.22 : 0.14, BODY_WALL_REACH);
    } else if (resolvedWeapon === 0) {
      slot.dc = DC_SG;
      slot.variant = 0;
      const sgPower = clamp(1.35 - slot.hitDist / 10, 0.48, 1.25);
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.42 + 0.58 * sgPower, BODY_WALL_REACH);
      slot.launchH = 0.08 + 0.10 * sgPower;
    } else if (resolvedWeapon === 2) {
      slot.dc = DC_DMR;
      slot.variant = 1;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.09 + 0.03 * ((slot.seed & 15) / 15), BODY_WALL_REACH);
    } else if (isHeadshot) {
      slot.dc = DC_HEADSHOT;
      slot.variant = 1;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.10, BODY_WALL_REACH);
    } else if (_hit.kind === 4 || _killEv.isFlank || (absRel > 0.85 && absRel < 2.3)) {
      slot.dc = DC_FLANK;
      slot.variant = 2;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.24, BODY_WALL_REACH);
    } else {
      slot.dc = DC_STD;
      slot.variant = 0;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.18, BODY_WALL_REACH);
    }

    slot.helmetPop = Boolean(
      slot.animate && m.helmet && (slot.dismemberMask & 1) === 0 && (
        slot.dc === DC_HEADSHOT || isHeadshot
        || (slot.dc === DC_DMR && (isHeadshot || (slot.seed & 1) === 0))
        || (slot.dc === DC_SG && slot.hitDist < 4.5 && (slot.seed & 3) !== 0)
        || slot.dc === DC_HE
      ),
    );
    if (slot.helmetPop) {
      slot.skin.geometry = bodyGeom(t, role, false, Boolean(m.backShield));
      if (slot.skinGlass) {
        const vg = visorGeom(t, role, false);
        if (vg) { slot.skinGlass.geometry = vg; slot.skinGlass.visible = true; } else { slot.skinGlass.visible = false; }
      }
    }
    computeCorpseVel(slot, m);
    syncCorpseInfo(slot, t, role, slot.helmetPop ? false : slot.info.helmet);
    poseCorpse(slot);
  }

  function clearDowned() {
    for (let i = 0; i < MAX_DOWNED; i++) {
      const slot = corpses[i];
      slot.active = false;
      slot.agentId = -1;
      slot.group.visible = false;
      slot.dismemberMask = 0;
      slot.dc = DC_STD;
      slot.variant = 0;
      slot.simAge = 0;
      slot.helmetPop = false;
      slot.laidDown = false;
      slot.startTh = 0;
      slot.startCrouch = 0;
      slot.pendingDir = false;
      slot.isBackstab = false;
      slot.isHeadshot = false;
      slot.killWeapon = -1;
      slot.pivot.rotation.set(0, 0, 0);
      slot.skin.visible = true;
      slot.info.active = false;
      slot.info.helmetPop = false;
      slot.info.dismemberMask = 0;
      slot.info.deathClass = 'std';
    }
    clearEventHints();
    corpseBudget = 0;
    corpseRate = 1;
    corpseTickWall = -1;
    resetAllMotion();
  }

  function reconcileDowned(agentByIdSlot) {
    for (let i = 0; i < MAX_DOWNED; i++) {
      const slot = corpses[i];
      if (!slot.active) continue;
      const ag = (slot.agentId >= 0 && slot.agentId < 32) ? agentByIdSlot[slot.agentId] : null;
      if (!ag || (Boolean(ag.alive) && !ag.downed)) {
        slot.active = false;
        slot.agentId = -1;
        slot.group.visible = false;
        slot.dismemberMask = 0;
        slot.dc = DC_STD;
        slot.variant = 0;
        slot.simAge = 0;
        slot.helmetPop = false;
        slot.laidDown = false;
        slot.startTh = 0;
        slot.startCrouch = 0;
        slot.pendingDir = false;
        slot.isBackstab = false;
        slot.isHeadshot = false;
        slot.killWeapon = -1;
        slot.pivot.rotation.set(0, 0, 0);
        slot.skin.visible = true;
        slot.info.active = false;
        slot.info.helmetPop = false;
        slot.info.dismemberMask = 0;
        slot.info.deathClass = 'std';
      }
    }
  }

  // Shots: prefer frame.events 'shot' (carry the shooter id), else match tracers to the nearest
  // same-team operator within ~1 tile of the tracer origin.
  const shotThisTick = new Uint8Array(32);
  const blindFlashThisTick = new Uint8Array(32);
  const blindFlashBestD2 = new Float64Array(32);
  function triggerRecoil(m, weapon) {
    const w = clamp(weapon | 0, 0, 4);
    if (w === 4) return;
    if (m.recoilW === w && m.recoilT < (BURST_SPAN[w] ?? 0.19)) m.burstN = Math.min(6, m.burstN + 1);
    else m.burstN = 0;
    m.burstK = clamp(m.burstN / 5, 0, 1);
    m.recoilT = 0;
    m.recoilW = w;
    m.recoilAmp = RECOIL_AMP[w] * (1 + BURST_AMP[w] * m.burstK);
  }
  function processTick(frame, agents, nAgents) {
    shotThisTick.fill(0);
    let usedEvents = false;
    const evs = frame.events;
    if (Array.isArray(evs)) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e || e.kind !== 'shot') continue;
        usedEvents = true;
        if ((e.weapon | 0) === 4) continue;
        const id = e.id;
        if (id >= 0 && id < 32 && !shotThisTick[id]) {
          shotThisTick[id] = 1;
          triggerRecoil(motion[id], e.weapon);
        }
      }
    }
    if (!usedEvents) {
      const trs = frame.tracers || [];
      for (let t = 0; t < trs.length; t++) {
        const tr = trs[t];
        if (!tr || tr.weapon === 4 || tr.hit_kind === 9 || tr.hit_kind === 10) continue;
        let best = 1.25 * 1.25;
        let bestId = -1;
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag.alive || ag.downed || (ag.team || 0) !== (tr.team || 0)) continue;
          const dx = ag.x - tr.x0;
          const dy = ag.y - tr.y0;
          const d2 = dx * dx + dy * dy;
          if (d2 < best) { best = d2; bestId = ag.id ?? i; }
        }
        if (bestId >= 0 && bestId < 32 && !shotThisTick[bestId]) {
          shotThisTick[bestId] = 1;
          triggerRecoil(motion[bestId], tr.weapon ?? 1);
        }
      }
    }
    // Hits: HP/armor drops, shield HP drops, and utility throws since the previous tick
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const m = motion[aid];
      const aliveNow = Boolean(ag.alive) && !ag.downed;
      let hitAng = NaN;
      let tookDmg = false;
      const hpDrop = m.hpPrev >= 0 ? Math.max(0, m.hpPrev - (ag.hp || 0)) : 0;
      const arDrop = m.armorPrev >= 0 ? Math.max(0, m.armorPrev - (ag.armor || 0)) : 0;
      const curShHp = ag.shield_hp ?? 0;
      const shieldShatter = m.shieldHpPrev > 0.5 && curShHp <= 0.5;
      if ((m.hpPrev >= 0 && (hpDrop > 0.5 || arDrop > 0.5)) || shieldShatter) {
        tookDmg = hpDrop > 0.5 || arDrop > 0.5;
        hitAng = hitDirAt(frame, ag.x, ag.y);
        const hitKind = Number.isNaN(hitAng) ? 0 : _hit.kind;
        classifyRigImpact(
          hpDrop,
          arDrop,
          ag.armor || 0,
          Math.max(0, m.armorPrev),
          m.shieldHpPrev,
          curShHp,
          hitKind,
          _flImpact,
        );
        if (_flImpact.kind !== FLINCH_NONE) {
          const ang = Number.isNaN(hitAng) ? (ag.aim || 0) + Math.PI : hitAng;
          m.flinchT = 0;
          m.flKind = _flImpact.kind;
          m.flSev = _flImpact.severity;
          m.fdx = Math.cos(ang);
          m.fdz = Math.sin(ang);
          m.flSpin = wrapPi(ang - (ag.aim || 0)) >= 0 ? 1 : -1;
        }
      }
      // Helmet-dink ballistic head-whip: surviving target takes headshot (_hit.kind === 6) or loses helmet
      const lostHelmet = m.helmetPrev && !Boolean(ag.has_helmet);
      if (aliveNow && (lostHelmet || (tookDmg && _hit.kind === 6))) {
        m.dinkT = 0;
        const da = Number.isNaN(hitAng) ? hitDirAt(frame, ag.x, ag.y) : hitAng;
        if (!Number.isNaN(da)) {
          const rel = wrapPi(da - (ag.aim || 0));
          m.dinkDir = rel >= 0 ? 1 : -1;
        } else {
          m.dinkDir = (aid & 1) ? 1 : -1;
        }
      }
      // Utility throw: smoke count drop or action fallback
      const curSm = ag.smoke_ammo ?? ag.smokes ?? -1;
      if (m.smokesPrev >= 0 && curSm >= 0 && curSm < m.smokesPrev) {
        m.throwT = 0;
        m.throwKind = THROW_SMOKE;
      }
      if (ag.last_act === 3 && m.lastActPrev !== 3 && m.throwT > 0.35) {
        m.throwT = 0;
        m.throwKind = THROW_SMOKE;
      }
      // Shield impact flinch: shield_hp drop
      if (m.shieldHpPrev > 0 && (m.shieldHpPrev - curShHp) > 0.5) {
        m.shieldHitT = 0;
        const a = Number.isNaN(hitAng) ? hitDirAt(frame, ag.x, ag.y) : hitAng;
        const ang = Number.isNaN(a) ? (ag.aim || 0) + Math.PI : a;
        m.shDx = Math.cos(ang);
        m.shDz = Math.sin(ang);
      }
    }
    // Blast shockwave brace: nearby HE detonations (<= 7.0 m)
    if (Array.isArray(evs)) {
      for (let eIdx = 0; eIdx < evs.length; eIdx++) {
        const e = evs[eIdx];
        if (!e || e.kind !== 'he_detonate') continue;
        const ex = Number(e.x);
        const ez = Number(e.y);
        if (!Number.isFinite(ex) || !Number.isFinite(ez)) continue;
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag || !ag.alive || ag.downed) continue;
          const aid = ag.id ?? i;
          if (aid < 0 || aid >= 32) continue;
          const dx = ag.x - ex;
          const dz = ag.y - ez;
          const d = Math.hypot(dx, dz);
          if (d <= 7.0) {
            const m = motion[aid];
            const sev = clamp(1 - d / 7.0, 0.3, 1.0);
            if (m.blastT > 0.05 || sev > m.blastSev) {
              m.blastT = 0;
              m.blastSev = sev;
              if (d > 1e-4) {
                m.blastDx = dx / d;
                m.blastDz = dz / d;
              } else {
                m.blastDx = -Math.cos(ag.aim || 0);
                m.blastDz = -Math.sin(ag.aim || 0);
              }
            }
          }
        }
      }
    }
    // Utility throw: newly spawned unpopped flash / smoke canisters, plus blast brace & flash away-vector on newly popped flashes
    const flashes = frame.flashes || [];
    let curMask = 0;
    let curPoppedMask = 0;
    blindFlashThisTick.fill(0);
    blindFlashBestD2.fill(196.0);
    for (let idx = 0; idx < flashes.length; idx++) {
      const fl = flashes[idx];
      if (!fl) continue;
      const bit = 1 << ((fl.id ?? idx) & 31);
      if (fl.popped) {
        curPoppedMask |= bit;
        if ((prevPoppedFlashMask & bit) === 0) {
          const fx = Number(fl.x);
          const fz = Number(fl.y);
          const isFlashBang = fl.kind !== 'smoke' && fl.kind !== 'he';
          if (Number.isFinite(fx) && Number.isFinite(fz)) {
            for (let i = 0; i < nAgents; i++) {
              const ag = agents[i];
              if (!ag || !ag.alive || ag.downed) continue;
              const aid = ag.id ?? i;
              if (aid < 0 || aid >= 32) continue;
              const dx = ag.x - fx;
              const dz = ag.y - fz;
              const d = Math.hypot(dx, dz);
              const m = motion[aid];
              if (d <= 5.5) {
                const sev = clamp(1 - d / 5.5, 0.3, 1.0);
                if (m.blastT > 0.05 || sev > m.blastSev) {
                  m.blastT = 0;
                  m.blastSev = sev;
                  if (d > 1e-4) {
                    m.blastDx = dx / d;
                    m.blastDz = dz / d;
                  } else {
                    m.blastDx = -Math.cos(ag.aim || 0);
                    m.blastDz = -Math.sin(ag.aim || 0);
                  }
                }
              }
              if (isFlashBang && d <= 14.0) {
                const d2 = d * d;
                if (!blindFlashThisTick[aid] || d2 < blindFlashBestD2[aid]) {
                  blindFlashThisTick[aid] = 1;
                  blindFlashBestD2[aid] = d2;
                  if (d > 1e-4) {
                    m.blindFx = dx / d;
                    m.blindFz = dz / d;
                  } else {
                    m.blindFx = -Math.cos(ag.aim || 0);
                    m.blindFz = -Math.sin(ag.aim || 0);
                  }
                  m.blindSpin = wrapPi(Math.atan2(fz - ag.y, fx - ag.x) - (ag.aim || 0)) >= 0 ? 1 : -1;
                }
              }
            }
          }
        }
        continue;
      }
      curMask |= bit;
      if ((prevFlashMask & bit) === 0) {
        let bestScore = 1.96;
        let bestId = -1;
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag.alive || ag.downed) continue;
          if (fl.team !== undefined && (ag.team || 0) !== (fl.team || 0)) continue;
          const dx = ag.x - fl.x;
          const dy = ag.y - fl.y;
          const d2 = dx * dx + dy * dy;
          if (d2 >= 1.96) continue;
          const score = d2 * (ag.last_act === 3 ? 0.35 : 1.0);
          if (score < bestScore) {
            bestScore = score;
            bestId = ag.id ?? i;
          }
        }
        if (bestId >= 0 && bestId < 32) {
          motion[bestId].throwT = 0;
          motion[bestId].throwKind = classifyThrowKind(fl.kind);
        }
      }
    }
    prevFlashMask = curMask;
    prevPoppedFlashMask = curPoppedMask;
    // Detect flash-blind onset & recovery transitions on alive operators
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      if (!ag || !ag.alive || ag.downed) continue;
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const m = motion[aid];
      const blindNow = (ag.blind_ticks || 0) > 0;
      const blindPeakNow = clamp((ag.blind_ticks || 0) / 40, 0, 1);
      if (!m.blindPrev && blindNow) {
        m.blindOnsetT = 0;
        m.blindPeak = blindPeakNow;
        if (!blindFlashThisTick[aid]) {
          const aim = ag.aim || 0;
          m.blindFx = -Math.cos(aim);
          m.blindFz = -Math.sin(aim);
          m.blindSpin = (aid & 1) ? 1 : -1;
        }
      } else if (blindNow) {
        if (blindPeakNow > m.blindPeak) m.blindPeak = blindPeakNow;
      } else if (m.blindPrev && !blindNow) {
        if (m.blindPeak >= 0.40) {
          m.blindRecT = 0;
        } else {
          m.blindRecT = 9;
          m.blindPeak = 0;
        }
      }
    }
    // Shield impact flinch (hit_kind === 7) and helmet-dink headshot tracer (hit_kind === 6)
    const trsAll = frame.tracers || [];
    for (let t = 0; t < trsAll.length; t++) {
      const tr = trsAll[t];
      if (!tr || (tr.hit_kind !== 7 && tr.hit_kind !== 6)) continue;
      const isShieldHit = tr.hit_kind === 7;
      let best = isShieldHit ? 1.96 : 2.56;
      let bestId = -1;
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        if (!ag.alive || ag.downed) continue;
        if (isShieldHit && !ag.shield_up) continue;
        const dx = ag.x - tr.x1;
        const dy = ag.y - tr.y1;
        const d2 = dx * dx + dy * dy;
        if (d2 < best) { best = d2; bestId = ag.id ?? i; }
      }
      if (bestId >= 0 && bestId < 32) {
        const m = motion[bestId];
        const ang = Math.atan2(tr.y1 - tr.y0, tr.x1 - tr.x0);
        if (isShieldHit) {
          m.shieldHitT = 0;
          m.shDx = Math.cos(ang);
          m.shDz = Math.sin(ang);
        } else {
          m.dinkT = 0;
          const rel = wrapPi(ang - (m.torsoYaw || 0));
          m.dinkDir = rel >= 0 ? 1 : -1;
        }
      }
    }
  }

  /**
   * Per-frame bookkeeping that must run before anything reads corpses: tick continuity,
   * shot/hit detection, corpse creation (falls animate only on a live alive->dead step).
   */
  function beginFrame(frame, agents, nAgents, tick, agentByIdSlot, doReconcile, nowSec, isReplay = false, isPaused = false) {
    clockSec = nowSec;
    const newTick = tick !== lastTick;
    const cont = lastTick >= 0 && tick >= lastTick && tick - lastTick <= 4;
    if (doReconcile) reconcileDowned(agentByIdSlot);
    if (newTick) {
      if (!cont) {
        const isForwardJump = lastTick >= 0 && tick > lastTick;
        const skipSec = isForwardJump ? (tick - lastTick) / 20 : 0;
        // Never orphan active in-flight corpses upright across tick jumps, high-speed skips, or rewinds:
        // advance by skipped sim time on forward jumps, or snap settled on rewind/seek.
        for (let i = 0; i < MAX_DOWNED; i++) {
          const s = corpses[i];
          if (!s.active || s.done) continue;
          if (isForwardJump) {
            s.simAge += skipSec;
          } else {
            s.animate = false;
            s.simAge = 4.0;
            s.done = true;
          }
          poseCorpse(s);
        }
        prevFlashMask = 0;
        corpseBudget = 0;
        corpseRate = 1;
        corpseTickWall = nowSec;
        if (!isForwardJump) clearEventHints();
        resetAllMotion();
        const flsInit = frame && frame.flashes;
        if (Array.isArray(flsInit)) {
          let initPop = 0;
          for (let i = 0; i < flsInit.length; i++) {
            if (flsInit[i] && flsInit[i].popped) initPop |= 1 << ((flsInit[i].id ?? i) & 31);
          }
          prevPoppedFlashMask = initPop;
        }
      } else {
        const step = tick - lastTick;
        if (step > 0) {
          const tickSpan = step / 20;
          if (corpseTickWall >= 0) {
            const wallGap = nowSec - corpseTickWall;
            corpseRate = (wallGap > 1e-3 && wallGap < 0.65)
              ? clamp(tickSpan / wallGap, 0.15, 4)
              : 1;
          } else {
            corpseRate = 1;
          }
          corpseTickWall = nowSec;
          corpseBudget = Math.min(0.25, corpseBudget + tickSpan);
        }
        processTick(frame, agents, nAgents);
      }
    }
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (corpses[i].active && corpses[i].pendingDir) {
        resolveFallDir(corpses[i], frame, corpses[i].group.position.x, corpses[i].group.position.z);
      }
    }
    const pausedScrub = Boolean(isReplay && isPaused);
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const m = motion[aid];
      const alive = Boolean(ag.alive) && !ag.downed;
      const agW = (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2 || ag.weapon === 3 || ag.weapon === 4) ? ag.weapon : -1;
      if (alive) {
        m.team = ag.team || 0;
        m.role = ag.role ?? 1;
        m.weapon = agW >= 0 ? agW : (ag.role ?? 1);
        m.helmet = Boolean(ag.has_helmet);
        const shDrawn = (m.init && m.shieldK > 0.05) || Boolean(ag.shield_up);
        m.backShield = Boolean(m.role === 0 && !shDrawn && (ag.shield_hp ?? 1) > 0);
      } else if (!findCorpse(aid)) {
        if (!m.alivePrev && m.hpPrev < 0) {
          m.team = ag.team || 0;
          m.role = ag.role ?? m.role;
          if (agW >= 0) m.weapon = agW;
          m.helmet = Boolean(ag.has_helmet);
          m.backShield = Boolean(m.role === 0 && !Boolean(ag.shield_up) && (ag.shield_hp ?? 1) > 0);
        }
        recordDowned(aid, ag.x, ag.y, ag.aim || 0, ag.team || 0, newTick && cont && m.alivePrev && !pausedScrub, frame);
      }
    }
    if (newTick) {
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        const aid = ag.id ?? i;
        if (aid < 0 || aid >= 32) continue;
        const m = motion[aid];
        const aliveNow = Boolean(ag.alive) && !ag.downed;
        m.alivePrev = aliveNow;
        m.blindPrev = aliveNow && (ag.blind_ticks || 0) > 0;
        m.hpPrev = ag.hp || 0;
        m.armorPrev = ag.armor || 0;
        m.smokesPrev = ag.smoke_ammo ?? ag.smokes ?? -1;
        m.lastActPrev = ag.last_act || 0;
        m.shieldHpPrev = ag.shield_hp ?? -1;
        m.helmetPrev = Boolean(ag.has_helmet);
      }
      lastTick = tick;
      lastCont = cont;
    }
  }

  // ---- vision cones
  const conePool = [];
  for (let i = 0; i < MAX_CONES; i++) {
    const positions = new Float32Array(MAX_RAYS * 9);
    const ts = new Float32Array(MAX_RAYS * 6);
    for (let r = 0; r < MAX_RAYS; r++) {
      ts[r * 6] = 0; ts[r * 6 + 1] = 0;
      ts[r * 6 + 2] = 1; ts[r * 6 + 3] = 0;
      ts[r * 6 + 4] = 1; ts[r * 6 + 5] = 0;
    }
    const geom = trackGeom(new THREE.BufferGeometry());
    const posAttr = new THREE.BufferAttribute(positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const tAttr = new THREE.BufferAttribute(ts, 2);
    tAttr.setUsage(THREE.DynamicDrawUsage);
    geom.setAttribute('position', posAttr);
    geom.setAttribute('aT', tAttr);
    geom.setDrawRange(0, 0);
    const u = {
      uColor: { value: new THREE.Color() },
      uOrigin: { value: new THREE.Vector2() },
      uRange: { value: 26 },
      uStrength: { value: 0.2 },
    };
    const mat = trackMat(new THREE.ShaderMaterial({
      uniforms: u,
      vertexShader: CONE_VS,
      fragmentShader: CONE_FS,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendEquationAlpha: THREE.MaxEquation,
      side: THREE.DoubleSide,
    }));
    const mesh = new THREE.Mesh(geom, mat);
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.position.y = CONE_Y;
    mesh.renderOrder = 1; // before contact shadows / corpse stains, so max blending never erases them
    scene.add(mesh);
    conePool.push({ mesh, geom, posAttr, positions, tAttr, ts, u });
  }

  function updateCone(slot, ag, fovDeg, visRange, isXray) {
    const rays = ag.rays;
    const ox = ag.x;
    const oz = ag.y;
    const pos = slot.positions;
    const ts = slot.ts;
    let tri = 0;
    let ptr = 0;
    let tptr = 0;
    if (rays && rays.length >= 2) {
      const count = Math.min(rays.length - 1, MAX_RAYS);
      const invCount = count > 0 ? 2 / count : 0;
      for (let r = 0; r < count; r++) {
        const r0 = rays[r];
        const r1 = rays[r + 1];
        pos[ptr++] = ox; pos[ptr++] = 0; pos[ptr++] = oz;
        pos[ptr++] = r0[0]; pos[ptr++] = 0; pos[ptr++] = r0[1];
        pos[ptr++] = r1[0]; pos[ptr++] = 0; pos[ptr++] = r1[1];
        ts[tptr++] = 0; ts[tptr++] = 0;
        ts[tptr++] = 1; ts[tptr++] = r * invCount - 1;
        ts[tptr++] = 1; ts[tptr++] = (r + 1) * invCount - 1;
      }
      tri = count;
    } else {
      const segs = 16;
      const invSegs = 2 / segs;
      const fov = (fovDeg || 100) + (ag.role === 2 ? 20 : 0);
      const half = (fov * Math.PI) / 360;
      const range = visRange || 26;
      for (let s = 0; s < segs; s++) {
        const a0 = ag.aim - half + (2 * half * s) / segs;
        const a1 = ag.aim - half + (2 * half * (s + 1)) / segs;
        pos[ptr++] = ox; pos[ptr++] = 0; pos[ptr++] = oz;
        pos[ptr++] = ox + Math.cos(a0) * range; pos[ptr++] = 0; pos[ptr++] = oz + Math.sin(a0) * range;
        pos[ptr++] = ox + Math.cos(a1) * range; pos[ptr++] = 0; pos[ptr++] = oz + Math.sin(a1) * range;
        ts[tptr++] = 0; ts[tptr++] = 0;
        ts[tptr++] = 1; ts[tptr++] = s * invSegs - 1;
        ts[tptr++] = 1; ts[tptr++] = (s + 1) * invSegs - 1;
      }
      tri = segs;
    }
    slot.posAttr.needsUpdate = true;
    slot.tAttr.needsUpdate = true;
    slot.geom.setDrawRange(0, tri * 3);
    const t = ag.team === 1 ? 1 : 0;
    slot.u.uColor.value.copy(teamCol[t]);
    slot.u.uOrigin.value.set(ox, oz);
    slot.u.uRange.value = visRange || 26;
    slot.u.uStrength.value = isXray ? CONE_STRENGTH_XRAY : CONE_STRENGTH;
    slot.mesh.visible = tri > 0;
  }

  // ---- gait: world-planted feet
  // A foot is either planted (fixed in the world, so it cannot slide) or in the air on its way
  // to where the body will need it. While moving, a cycle phase schedules the swings; the
  // faster the operator, the shorter the ground contact (a run has flight phases). Standing
  // still, a foot steps back under the hip only when it has drifted away from its rest spot.
  function footRest(m, s, kneel, wx, wz, out, absLat = 0, role = 1, aid = 0, leanW = 0, crouchW = 0, brakeW = 0) {
    const cl = Math.cos(m.legYaw);
    const sl = Math.sin(m.legYaw);
    // kneel: support (left) foot forward, trigger-side (right) knee down with the foot behind
    const still = 1 - clamp(m.speed / 0.6, 0, 1);
    const standStill = (1 - kneel) * still;
    const rIdx = clamp(role | 0, 0, 2);
    const roleHalfW = standStill > 0 ? (ROLE_FOOT_HALF_W[rIdx] + (idHash(aid, 1) - 0.5) * 0.01) * standStill : 0;
    const roleStag = standStill > 0 ? (ROLE_FOOT_STAGGER[rIdx] + (idHash(aid, 2) - 0.5) * 0.014) * standStill : 0;
    const lStand = leanW * standStill;
    const lKneel = leanW * kneel * still;
    const lMove = leanW * (1 - still);
    const brPlant = brakeW * (1 - kneel);
    const crouchMove = crouchW * (1 - kneel) * (1 - still);
    const fwd = kneel * (s ? -0.37 : 0.27) + standStill * (s ? -0.085 : 0.075) + (s ? -roleStag : roleStag)
      + 0.035 * (s ? 1 : -1) * lStand + 0.010 * Math.abs(lStand)
      + (s === 0 ? 0.03 * Math.abs(lKneel) : 0)
      + brPlant * (s ? -0.10 : 0.22);
    const side = (s ? 1 : -1) * (
      0.12 + roleHalfW - 0.025 * clamp(m.speed / 5, 0, 1)
      + 0.045 * Math.abs(lStand) + 0.055 * Math.abs(lKneel) + 0.035 * Math.abs(lMove)
      + 0.045 * absLat * (1 - kneel) + 0.045 * crouchMove + 0.055 * brPlant
    ) + lStand * 0.085 + lKneel * 0.095 + lMove * 0.055;
    out[0] = wx + cl * fwd - sl * side;
    out[1] = wz + sl * fwd + cl * side;
  }
  const _rest = new Float64Array(2);
  function plantFeet(m, kneel, wx, wz, absLat = 0, role = 1, aid = 0, leanW = 0, crouchW = 0, brakeW = 0) {
    for (let s = 0; s < 2; s++) {
      footRest(m, s, kneel, wx, wz, _rest, absLat, role, aid, leanW, crouchW, brakeW);
      m.ftx[s] = _rest[0];
      m.ftz[s] = _rest[1];
      m.fty[s] = 0;
      m.fmode[s] = 0;
      m.froll[s] = 0;
      m.fsw[s] = 0;
      m.fswW[s] = 0;
    }
    m.pelDrop = 0;
  }
  function stepGait(m, kneel, wx, wz, dt, kFast, absLat = 0, role = 1, aid = 0, leanW = 0, crouchW = 0, brakeW = 0) {
    const sp = m.speed;
    const moving = sp > 0.3;
    const cyc = Math.min(2.8, 0.60 + 0.40 * Math.min(sp, 9)) * lerp(1, 1.06, m.backW); // gait cycles per second
    const stride = sp / cyc;
    const duty = clamp((STANCE_REACH * BODY_SCALE) / Math.max(stride, 1e-3), 0.28, 0.62);
    m.gduty = duty;
    let vxn = 0;
    let vzn = 0;
    if (moving) {
      vxn = m.vx / sp;
      vzn = m.vz / sp;
      m.gph = (m.gph + cyc * dt) % 1;
    }
    for (let s = 0; s < 2; s++) {
      footRest(m, s, kneel, wx, wz, _rest, absLat, role, aid, leanW, crouchW, brakeW);
      let mode = m.fmode[s];
      if (moving) {
        const q = (m.gph + (s ? 0.5 : 0)) % 1;
        // A foot that has just left the ground holds its swing if the duty factor then creeps up past
        // its phase (the speed ripples when positions arrive 20 times a second): no second toe-off.
        // Only early in the swing, so a phase that wraps past the end of a swing still lands.
        const held = mode === 1 && q < duty && q >= duty - 0.1 && m.fsw[s] < 0.5;
        if (q >= duty || held) {
          // swing progress never runs backward within one swing, for the same reason
          const sw = mode === 1 ? Math.max(m.fsw[s], held ? 0 : (q - duty) / (1 - duty)) : (q - duty) / (1 - duty);
          m.fsw[s] = sw;
          if (mode !== 1) {
            mode = 1;
            m.fsx[s] = m.ftx[s];
            m.fsz[s] = m.ftz[s];
            m.fs0[s] = Math.min(sw, 0.8);
          }
          const u = clamp((sw - m.fs0[s]) / (1 - m.fs0[s]), 0, 1);
          // touch down a little ahead of the hip, where the body will be by then
          const tRem = ((1 - sw) * (1 - duty)) / cyc;
          const lead = ((sp * duty) / cyc) * 0.42;
          const e = smooth01(u);
          m.ftx[s] = lerp(m.fsx[s], _rest[0] + m.vx * tRem + vxn * lead, e);
          m.ftz[s] = lerp(m.fsz[s], _rest[1] + m.vz * tRem + vzn * lead, e);
          m.fty[s] = (0.06 + 0.038 * Math.min(sp, 7.5) + 0.028 * absLat) * (1 - 0.45 * crouchW) * Math.sin(Math.PI * sw) * smooth01(u * 4);
        } else {
          mode = 0;
          m.fsw[s] = 0;
          m.fty[s] += (0 - m.fty[s]) * kFast;
          if (m.fty[s] < 0.018) m.fty[s] = 0;
        }
      } else {
        if (mode === 1) {
          mode = 2;
          m.fsx[s] = m.ftx[s];
          m.fsz[s] = m.ftz[s];
          m.fs0[s] = 0;
        } else if (mode === 0) {
          // one foot at a time, unless this one is far off (a sharp turn on the spot: both pivot)
          const off = Math.hypot(m.ftx[s] - _rest[0], m.ftz[s] - _rest[1]);
          if (off > 0.13 && (m.fmode[1 - s] !== 2 || off > 0.3)) {
            mode = 2;
            m.fsx[s] = m.ftx[s];
            m.fsz[s] = m.ftz[s];
            m.fs0[s] = 0;
          }
        }
        if (mode === 2) {
          const u = Math.min(1, m.fs0[s] + dt / 0.17);
          m.fs0[s] = u;
          const e = smooth01(u);
          m.ftx[s] = lerp(m.fsx[s], _rest[0], e);
          m.ftz[s] = lerp(m.fsz[s], _rest[1], e);
          m.fty[s] = Math.max(m.fty[s] * (1 - kFast), 0.085 * Math.sin(Math.PI * u));
          if (u >= 1) mode = 0;
        } else {
          m.fty[s] += (0 - m.fty[s]) * kFast;
          if (m.fty[s] < 0.018) m.fty[s] = 0;
        }
      }
      m.fmode[s] = mode;
    }
  }

  /** World muzzle position of a displayed operator, for effects. Returns false if unknown. */
  function muzzleOf(agentId, out) {
    if (!(agentId >= 0 && agentId < 32)) return false;
    const m = motion[agentId];
    if (!m.init || !m.mzOk) return false;
    out[0] = m.mzx;
    out[1] = m.mzy;
    out[2] = m.mzz;
    return true;
  }

  // ---- per-frame operator update

  /**
   * @returns the human-controlled agent (or null)
   */
  function update(frame, c) {
    const { agents, nAgents, dt, nowSec, viewMode, isVisibleInView, rigByIdSlot } = c;
    clockSec = nowSec;
    renderer.getDrawingBufferSize(_vp);
    hudViewport.value.copy(_vp);
    hudDpr.value = renderer.getPixelRatio();
    uHudScale.value = clamp((_vp.x / Math.max(1, hudDpr.value)) / 900, 0.62, 1.0);
    // css px per world unit of HEIGHT (ortho, camera pitched 48 deg: vertical shrinks by cos)
    const cssH = _vp.y / Math.max(1e-3, hudDpr.value);
    const pxPerUnit = cssH * camera.zoom / Math.max(1e-3, camera.top - camera.bottom);
    const pxPerUnitY = pxPerUnit * Math.cos(48 * Math.PI / 180);
    // Fade micro-normal amplitude smoothly with pixels-per-meter to prevent 2.5D ortho shimmer
    sharedDetail.value = camera.isOrthographicCamera ? clamp((pxPerUnit - 14) / 22, 0, 1) : 1.0;
    // radio bubble: centre at +1.25 world, 1.35 world units tall (screen-facing sprite)
    const hudLiftWorld = Math.max(0, (HUD_TOP_PX * uHudScale.value + 2 + 0.6 * pxPerUnit) / Math.max(1e-3, pxPerUnitY) - 1.25);

    let humanAgent = null;
    let coneUsed = 0;
    let wedgeCount = 0;
    const kFast = 1 - Math.exp(-18 * dt);
    const kMed = 1 - Math.exp(-10 * dt);
    const kSlow = 1 - Math.exp(-7 * dt);
    const kRollUp = 1 - Math.exp(-50 * dt);
    const kDropDn = 1 - Math.exp(-42 * dt);
    const kSwingIn = 1 - Math.exp(-90 * dt);
    const kDraw = 1 - Math.exp(-24 * dt);
    const kSlash = 1 - Math.exp(-26 * dt);
    const kSlashU = 1 - Math.exp(-32 * dt);
    const kIdleIn = 1 - Math.exp(-dt / IDLE_IN_TAU);
    const kIdleOut = 1 - Math.exp(-dt / IDLE_OUT_TAU);
    const P = pose;
    // Sim-time step shared by flinch/blast choreography and corpses (freezes cleanly on pause, scales in slow-mo).
    // During an unpaused round-end hold (frame.done && !paused), sim ticks stop arriving for 1.6-2.2 s:
    // keep stepping in-flight falls and blood seep at the playback rate so winning-kill corpses never freeze upright.
    const dtClamped = clamp(dt || 0, 0, 0.1);
    const isPaused = c.paused === true || Boolean(frame && frame.paused);
    const roundDoneHold = Boolean(frame && frame.done) && !isPaused;
    let simStep = corpseBudget > 0 ? Math.min(corpseBudget, dtClamped * corpseRate) : 0;
    corpseBudget = Math.max(0, corpseBudget - simStep);
    if (roundDoneHold) {
      const settleStep = dtClamped * clamp(corpseRate, 0.35, 2.0);
      if (simStep < settleStep) simStep = settleStep;
    }
    const fxStep = (corpseTickWall < 0 || lastTick < 0) ? dt : simStep;
    // Gait/crawl keep wall-time speed parity across slow-mo/fast-forward (m.vx/vz are per wall sec) while freezing on pause
    const gaitDt = isPaused ? 0 : dt;
    const kGaitFast = 1 - Math.exp(-18 * gaitDt);
    _agById.fill(null);
    _healerByPatient.fill(-1);
    for (let i = 0; i < nAgents; i++) {
      const a = agents[i];
      const id = a && (a.id ?? i);
      if (id >= 0 && id < 32) _agById[id] = a;
    }
    for (let i = 0; i < nAgents; i++) {
      const a = agents[i];
      if (!a || !a.alive || a.downed) continue;
      const id = a.id ?? i;
      if (id < 0 || id >= 32) continue;
      const tId = a.healing_target ?? -1;
      if (tId >= 0 && tId < 32 && tId !== id && isVisibleInView(a.x, a.y, a.team, a)) {
        const tgt = _agById[tId];
        if (tgt && tgt.alive && !tgt.downed && (tgt.team === 1 ? 1 : 0) === (a.team === 1 ? 1 : 0)) {
          _healerByPatient[tId] = id;
        }
      }
    }

    for (let i = 0; i < MAX_OPS; i++) {
      const rig = pool[i];
      if (i >= nAgents) {
        rig.root.visible = false;
        continue;
      }
      const ag = agents[i];
      const alive = Boolean(ag.alive) && !ag.downed;
      if (!alive || !isVisibleInView(ag.x, ag.y, ag.team, ag)) {
        rig.root.visible = false;
        // positions are not tracked while hidden: restart motion state on reappearance
        const hid = ag.id ?? i;
        if (hid >= 0 && hid < 32) motion[hid].init = false;
        continue;
      }
      const aid = ag.id ?? i;
      const m = motion[aid & 31];
      const isHuman = c.humanActive && c.humanIdx >= 0 && (i === c.humanIdx || ag.id === c.humanIdx);
      if (isHuman) humanAgent = ag;
      if (aid >= 0 && aid < 32) rigByIdSlot[aid] = rig;

      const team = ag.team === 1 ? 1 : 0;
      const role = clamp((ag.role ?? 1) | 0, 0, 2);
      const wIdx = (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2 || ag.weapon === 3 || ag.weapon === 4) ? ag.weapon : role;
      const meleeAnim = (ag.melee_anim || 0) > 0 ? ag.melee_anim : 0;
      const drawCd = (ag.draw_cd || 0) > 0 ? ag.draw_cd : 0;
      const dispW = (meleeAnim > 0 || (m.init && Math.hypot(ag.x - m.x, ag.y - m.y) <= 2.5 && m.slashK > 0.25 && wIdx !== 4)) ? 4 : wIdx;
      const helmet = Boolean(ag.has_helmet);
      const shieldUp = Boolean(ag.shield_up);
      // Avoid double-shield frames during the lower transition: backShield reappears only once the deployed shield hides
      const shieldDrawn = (m.init && m.shieldK > 0.05) || shieldUp;
      const backShield = role === 0 && !shieldDrawn && (ag.shield_hp ?? 1) > 0;
      const aim = ag.aim || 0;
      // `prone` is the sim's effective state; during a posture shift the body is on its way to the other one
      const wantProne = Boolean(ag.prone) !== Boolean(ag.posture_shift);

      // Geometry/material variants: swapped only on change (no recompiles)
      const gk = team * 12 + role * 4 + (helmet ? 2 : 0) + (backShield ? 1 : 0);
      if (gk !== rig.geomKey) {
        rig.geomKey = gk;
        rig.skin.geometry = bodyGeom(team, role, helmet, backShield);
        rig.sil.geometry = rig.skin.geometry;
        rig.sheathKnife.position.z = -0.196 * (role === 0 ? 1.09 : role === 2 ? 0.94 : 1.0);
        if (rig.skinGlass) {
          const vg = visorGeom(team, role, helmet);
          if (vg) { rig.skinGlass.geometry = vg; rig.skinGlass.visible = true; } else { rig.skinGlass.visible = false; }
        }
      }
      if (rig.team !== team || rig.dispW !== dispW) {
        rig.weapon.geometry = weaponGeoms[team][dispW];
        const mg = magGeoms[team][dispW];
        if (mg) {
          rig.magMesh.geometry = mg;
          rig.magMesh.visible = true;
        } else {
          rig.magMesh.visible = false;
        }
        if (team === 0 && dispW === 1) {
          rig.boltMesh.geometry = akBoltGeom;
          rig.weapon.add(rig.boltMesh);
          rig.boltMesh.visible = true;
        } else if (dispW === 3) {
          rig.boltMesh.geometry = pistolSlideGeoms[team];
          rig.weapon.add(rig.boltMesh);
          rig.boltMesh.visible = true;
        } else {
          rig.weapon.remove(rig.boltMesh);
          rig.boltMesh.visible = false;
        }
        rig.boltMesh.position.set(0, 0, 0);
        rig.dispW = dispW;
      }
      if (rig.team !== team) {
        rig.team = team;
        rig.holsterPistol.geometry = holsteredPistolGeoms[team];
        rig.sheathKnife.geometry = sheathedKnifeGeoms[team];
        rig.mat.userData.u.uRim.value.copy(teamCol[team]).multiplyScalar(RIM_GAIN);
        rig.sil.material = matSil[team];
        rig.shieldChassis.geometry = shieldChassisGeoms[team];
        rig.shieldPlate.geometry = shieldGlassGeoms[team];
        rig.decalU.uTeam.value.copy(teamCol[team]).multiplyScalar(1.1);
        rig.decalU.uDashed.value = 1 - team;
        rig.hudU.uTeam.value.copy(teamCol[team]);
      }
      rig.holsterPistol.visible = dispW !== 3;
      rig.sheathKnife.visible = dispW !== 4;

      // ---- motion state (renderer-side, from displayed positions)
      if (rig.aid !== aid) {
        rig.aid = aid;
        m.init = false;
      }
      const drawRem = drawCd > 0 ? clamp(drawCd / DRAW_TICKS[wIdx], 0, 1) : 0;
      const slashTargetK = meleeAnim > 0 ? 1 : 0;
      const slashTargetU = meleeAnim > 0 ? clamp(1 - meleeAnim / MELEE_TICKS, 0, 1) : 1;
      const jump = m.init ? Math.hypot(ag.x - m.x, ag.y - m.y) : 0;
      const fresh = !m.init || jump > 2.5;
      if (fresh) {
        m.init = true;
        m.x = ag.x; m.y = ag.y; m.vx = 0; m.vz = 0; m.vxS = 0; m.vzS = 0; m.vxL = 0; m.vzL = 0; m.speed = 0;
        m.torsoYaw = aim; m.legYaw = aim; m.turnRate = 0;
        m.crouchK = ag.crouched ? 1 : 0;
        // Start from the posture the operator is in, not the one it is shifting to, so one first
        // seen mid-dive or mid-get-up (fog reveal, replay seek) still plays the rest of the move.
        m.proneK = ag.prone ? 1 : 0;
        m.proneDir = (wantProne && !ag.vaulting) ? 1 : (ag.prone ? -1 : 0);
        m.moveK = 0; m.sprintK = 0;
        m.leanK = clamp(ag.lean || 0, -1, 1);
        m.brakeK = 0; m.brakeFwd = 1; m.brakeLat = 0; m.aFwdS = 0; m.aLatS = 0;
        m.tickX = ag.x; m.tickY = ag.y; m.tickLast = (frame.tick | 0); m.tickAge = 0;
        m.tvx = 0; m.tvz = 0; m.tvxL = 0; m.tvzL = 0;
        m.vaultP = 0; m.reloadK = 0; m.shieldK = shieldUp ? 1 : 0; m.blindK = 0;
        m.workK = 0; m.workKind = WORK_NONE; m.workProg = 0; m.workPh = 0;
        m.throwT = 9; m.throwKind = THROW_SMOKE; m.shieldHitT = 9; m.shDx = 1; m.shDz = 0;
        m.blindPrev = (ag.blind_ticks || 0) > 0; m.blindOnsetT = 9; m.blindRecT = 9;
        m.blindPeak = clamp((ag.blind_ticks || 0) / 40, 0, 1);
        m.blindFx = -Math.cos(aim); m.blindFz = -Math.sin(aim); m.blindSpin = (aid & 1) ? 1 : -1;
        m.blindPh = (aid * 1.3) % TAU;
        m.flinchT = 9; m.flKind = 0; m.flSev = 0; m.flSpin = 1;
        m.blastT = 9; m.blastDx = 0; m.blastDz = 0; m.blastSev = 0;
        m.dinkT = 9; m.dinkDir = 1; m.helmetPrev = helmet;
        m.vaultPrev = 0; m.landT = 9;
        m.evKind = 0; m.evU = 0; m.evPrevT = 0;
        m.recoilW = wIdx; m.burstN = 0; m.burstK = 0; m.backW = 0; m.strideSign = 1; m.hurtK = 0; m.healK = 0; m.healPh = 0; m.healedK = 0; m.healDx = 1; m.healDy = -0.35; m.healDz = 0; m.suppK = 0; m.covK = 0; m.exhK = 0; m.idleK = 0;
        m.pistolK = wIdx === 3 ? 1 : 0;
        m.knifeK = wIdx === 4 ? 1 : 0;
        m.drawK = drawRem;
        m.prevDispW = dispW;
        m.prevWIdx = wIdx;
        const frProg = clamp(ag.reload_frac ?? ag.reload_prog ?? 0, 0, 1);
        m.magOut = (dispW === 1 || dispW === 2 || dispW === 3)
          && Boolean(ag.reloading || frProg > 0.005)
          && frProg >= 0.28 && frProg < 0.64;
        m.slashK = slashTargetK;
        m.slashU = meleeAnim > 0 ? slashTargetU : 0;
        m.slashTargetPrev = meleeAnim > 0 ? slashTargetU : -1;
        m.breathPh = (nowSec * 1.9 + aid * 1.7) % TAU;
        m.gph = (aid * 0.37) % 1; m.crawlPh = 0;
        m.froll[0] = 0; m.froll[1] = 0; m.fsw[0] = 0; m.fsw[1] = 0; m.fswW[0] = 0; m.fswW[1] = 0; m.pelDrop = 0;
        m.hpLag = clamp((ag.hp || 0) / Math.max(1, ag.max_hp || 100), 0, 1);
        m.armorLag = (ag.max_armor || 0) > 0 ? clamp((ag.armor || 0) / ag.max_armor, 0, 1) : 0;
        m.lagHold = 0;
      }
      const dxp = ag.x - m.x;
      const dzp = ag.y - m.y;
      m.x = ag.x;
      m.y = ag.y;
      if (!isPaused) {
        const kS = 1 - Math.exp(-dt / 0.13);
        const kL = 1 - Math.exp(-dt / 0.22);
        const invDt = dt > 1e-5 ? 1 / dt : 0;
        m.vxS += (dxp * invDt - m.vxS) * kS;
        m.vzS += (dzp * invDt - m.vzS) * kS;
        m.vxL += (m.vxS - m.vxL) * kL;
        m.vzL += (m.vzS - m.vzL) * kL;
        m.vx = m.vxS;
        m.vz = m.vzS;
        m.speed = Math.hypot(m.vx, m.vz);
      }
      const sp = m.speed;
      // Tick-boundary velocity estimator for braking: immune to 20 Hz stepped-replay sawtooth ripples
      const curTick = frame.tick | 0;
      if (curTick > m.tickLast) {
        const dTicks = curTick - m.tickLast;
        if (dTicks <= 4) {
          const dtT = dTicks * 0.05;
          const ivx = (ag.x - m.tickX) / dtT;
          const ivz = (ag.y - m.tickY) / dtT;
          const kTS = 1 - Math.exp(-dtT / 0.06);
          const kTL = 1 - Math.exp(-dtT / 0.24);
          m.tvx += (ivx - m.tvx) * kTS;
          m.tvz += (ivz - m.tvz) * kTS;
          m.tvxL += (m.tvx - m.tvxL) * kTL;
          m.tvzL += (m.tvz - m.tvzL) * kTL;
        } else {
          m.tvx = 0; m.tvz = 0; m.tvxL = 0; m.tvzL = 0;
        }
        m.tickX = ag.x;
        m.tickY = ag.y;
        m.tickLast = curTick;
        m.tickAge = 0;
      } else if (curTick < m.tickLast) {
        m.tickX = ag.x; m.tickY = ag.y; m.tickLast = curTick; m.tickAge = 0;
        m.tvx = 0; m.tvz = 0; m.tvxL = 0; m.tvzL = 0; m.brakeK = 0; m.aFwdS = 0; m.aLatS = 0;
      } else {
        m.tickAge += dt;
      }

      // Torso follows aim; legs follow movement (clamped relative to torso, backpedal aware)
      const prevTorso = m.torsoYaw;
      m.torsoYaw = approachAngle(m.torsoYaw, aim, kFast);
      const tr = wrapPi(m.torsoYaw - prevTorso) / dt;
      m.turnRate += (tr - m.turnRate) * kMed;
      let legTarget = m.torsoYaw;
      if (sp > 0.35) {
        const moveAng = Math.atan2(m.vz, m.vx);
        let rel = wrapPi(moveAng - m.torsoYaw);
        const absRel = Math.abs(rel);
        // Hysteresis prevents abrupt flip/pop when strafing near 112 deg
        if (m.strideSign >= 0 && absRel > 2.08) m.strideSign = -1;
        else if (m.strideSign < 0 && absRel < 1.82) m.strideSign = 1;
        if (m.strideSign < 0) rel = wrapPi(rel + Math.PI);
        legTarget = m.torsoYaw + clamp(rel, -1.15, 1.15);
      } else {
        m.strideSign = 1;
      }
      m.backW += ((m.strideSign < 0 ? 1 : 0) - m.backW) * kMed;
      if (m.backW < 1e-4 && m.strideSign >= 0) m.backW = 0;
      m.legYaw = approachAngle(m.legYaw, legTarget, kMed);

      // Pose blends (including B10 channeling kneel when calm & shield-down inside an active site;
      // #269: prone, posture-shifting, and diving operators never channel)
      let inSiteChan = false;
      let curWorkKind = WORK_NONE;
      let curWorkProg = 0;
      const armedSite = frame.armed_site === 1 ? 1 : frame.armed_site === 2 ? 2 : frame.site_a_armed ? 1 : frame.site_b_armed ? 2 : 0;
      const fuseTotal = (Number.isFinite(frame.plant_fuse_ticks) && frame.plant_fuse_ticks > 0) ? frame.plant_fuse_ticks : 240;
      const fuseUrg = armedSite > 0 ? clamp(1 - (frame.fuse_remaining || 0) / fuseTotal, 0, 1) : 0;
      const isDiving = (ag.evade_ticks | 0) > 0 && (ag.evade_kind | 0) === EV_DIVE;
      if (!ag.vaulting && !ag.prone && !ag.posture_shift && !isDiving && !shieldUp && ag.last_act !== 1 && ag.last_act !== 2 && sp <= 2.05) {
        const sa = frame.site_a;
        const sb = frame.site_b;
        const inA = sa && Math.hypot(ag.x - sa[0], ag.y - sa[1]) <= (sa[2] || 3.5);
        const inB = sb && Math.hypot(ag.x - sb[0], ag.y - sb[1]) <= (sb[2] || 3.5);
        if (armedSite === 0 && team === 0) {
          if (inA && (frame.site_a_prog || 0) > 0) {
            inSiteChan = true;
            curWorkKind = WORK_PLANT;
            curWorkProg = clamp(frame.site_a_prog || 0, 0, 1);
          } else if (inB && (frame.site_b_prog || 0) > 0) {
            inSiteChan = true;
            curWorkKind = WORK_PLANT;
            curWorkProg = clamp(frame.site_b_prog || 0, 0, 1);
          }
        } else if (armedSite === 1 && team === 1 && inA && (frame.defuse_prog || 0) > 0) {
          inSiteChan = true;
          curWorkKind = WORK_DEFUSE;
          curWorkProg = clamp(frame.defuse_prog || 0, 0, 1);
        } else if (armedSite === 2 && team === 1 && inB && (frame.defuse_prog || 0) > 0) {
          inSiteChan = true;
          curWorkKind = WORK_DEFUSE;
          curWorkProg = clamp(frame.defuse_prog || 0, 0, 1);
        }
      }
      const crouch = (Boolean(ag.crouched) || inSiteChan) && !ag.vaulting;
      m.crouchK += ((crouch ? 1 : 0) - m.crouchK) * kMed;
      if (fresh) {
        m.workK = inSiteChan ? 1 : 0;
        m.workKind = curWorkKind;
        m.workProg = curWorkProg;
      } else {
        const wStep = Math.min(dt, 0.05) / 0.48;
        if (inSiteChan) m.workK = Math.min(1, m.workK + wStep);
        else m.workK = Math.max(0, m.workK - wStep);
        if (curWorkKind !== WORK_NONE) {
          m.workKind = curWorkKind;
          m.workProg += (curWorkProg - m.workProg) * kMed;
        } else if (m.workK < 0.001) {
          m.workKind = WORK_NONE;
          m.workProg = 0;
        }
      }
      // the dive and the get-up last exactly as long as the sim's posture shift
      const prevProneK = m.proneK;
      if (wantProne && !ag.vaulting) m.proneK = Math.min(1, m.proneK + dt / PRONE_DOWN_S);
      else m.proneK = Math.max(0, m.proneK - dt / PRONE_UP_S);
      m.moveK += (clamp((sp - 0.25) / 0.8, 0, 1) - m.moveK) * kMed;
      m.sprintK += (((ag.last_act === 1 && sp > 3.2) ? 1 : 0) - m.sprintK) * kMed;
      const leanTarget = (!ag.vaulting && !ag.prone && !ag.posture_shift && !shieldUp) ? clamp(ag.lean || 0, -1, 1) : 0;
      m.leanK += (leanTarget - m.leanK) * kFast;
      if (ag.vaulting) m.vaultP = Math.min(1, m.vaultP + dt * 3.2);
      else m.vaultP = Math.max(0, m.vaultP - dt * 4.5);
      // RFC #188 context evade: the phase follows the sim's evade_ticks, so replays and scrubbing stay in step
      const evT = ag.evade_ticks | 0;
      const evK = ag.evade_kind | 0;
      if (evT > 0 && evK > 0 && evK < EV_DUR.length && (evK !== m.evKind || evT > m.evPrevT)) {
        m.evKind = evK;
        m.evDur = Math.max(EV_DUR[evK], evT);
        m.evU = clamp(1 - evT / m.evDur, 0, 1);
        m.evDir = sp > 0.5 ? Math.atan2(m.vz, m.vx) : aim;
      }
      // a move started from a standstill only gets its velocity a tick later: follow the actual travel line
      if (m.evKind > 0 && evT > 0 && sp > 0.8) m.evDir = Math.atan2(m.vz, m.vx);
      if (m.evKind > 0) {
        const evTarget = evT > 0 ? clamp(1 - (evT - 1) / m.evDur, 0, 1) : 1;
        m.evU += (Math.max(m.evU, evTarget) - m.evU) * Math.min(1, dt * 14);
        if (evT === 0 && m.evU > 0.97) { m.evKind = 0; m.evU = 0; }
        else if (m.evKind === EV_DIVE) m.proneK = Math.max(m.proneK, smooth01(m.evU)); // the dive is the drop to prone
        else if (m.evKind === EV_SLIDE || m.evKind === EV_CROUCH_ROLL) m.crouchK = Math.max(m.crouchK, smooth01(m.evU * 3));
      }
      // Track drop (+1) vs push-up (-1) direction smoothly after EV_DIVE clamp for C1 mid-shift reversals
      const dpk = m.proneK - prevProneK;
      const kProneDir = 1 - Math.exp(-dt / 0.11);
      if (dpk > 1e-6) {
        m.proneDir = prevProneK <= 1e-4 ? 1 : m.proneDir + (1 - m.proneDir) * kProneDir;
      } else if (dpk < -1e-6) {
        m.proneDir = prevProneK >= 1 - 1e-4 ? -1 : m.proneDir + (-1 - m.proneDir) * kProneDir;
      }
      if (m.proneK <= 0 || m.proneK >= 1) m.proneDir = 0;
      m.evPrevT = evT;
      if (m.vaultP > m.vaultPrev) m.vaultPrev = m.vaultP;
      else if (m.vaultP <= 0.05) {
        if (m.vaultPrev > 0.25) m.landT = 0;
        m.vaultPrev = 0;
      }
      const reloadProg = clamp(ag.reload_frac ?? ag.reload_prog ?? 0, 0, 1);
      const reloading = Boolean(ag.reloading) || reloadProg > 0.005;
      // Weapon-swap continuity: track prevWIdx / prevDispW separately from beginFrame's m.weapon
      if (!fresh) {
        if (m.prevWIdx !== wIdx) {
          m.recoilT = 9;
          m.recoilAmp = 0;
          m.burstN = 0;
          m.burstK = 0;
          m.magOut = false;
          m.prevWIdx = wIdx;
        }
        if (m.prevDispW !== dispW) {
          // Do not cut off a live gunshot kick when quick-melee recovery flips dispW 4 -> wIdx
          if (!(m.prevDispW === 4 && dispW === wIdx && m.recoilW === wIdx)) {
            m.recoilT = 9;
            m.recoilAmp = 0;
            m.burstN = 0;
            m.burstK = 0;
          }
          if (drawCd > 0 && dispW === wIdx) m.drawK = drawRem;
          m.prevDispW = dispW;
        }
      }
      if (reloading) {
        m.burstN = 0;
      }
      // Latch magOut so reload interrupts never teleport a dropped mag back into the magwell
      if (!reloading || reloadProg < 0.12 || reloadProg >= 0.64) {
        m.magOut = false;
      } else if ((dispW === 1 || dispW === 2 || dispW === 3) && reloadProg >= 0.28) {
        m.magOut = true;
      }
      m.reloadK += ((reloading ? 1 : 0) - m.reloadK) * kMed;
      m.shieldK += ((shieldUp ? 1 : 0) - m.shieldK) * kMed;
      const blindTicks = ag.blind_ticks || 0;
      const blind = blindTicks > 0;
      const blindSev = clamp(blindTicks / 12, 0, 1);
      const blindPeakSev = clamp(blindTicks / 40, 0, 1);
      if (blind) {
        if (blindPeakSev > m.blindPeak) m.blindPeak = blindPeakSev;
      } else if (m.blindRecT >= 0.60) {
        m.blindPeak = 0;
      }
      m.blindK += (blindSev - m.blindK) * kSlow;
      const maxHp = Math.max(1, ag.max_hp || 100);
      const hpF = clamp((ag.hp || 0) / maxHp, 0, 1);
      m.hurtK += (clamp((0.35 - hpF) / 0.35, 0, 1) - m.hurtK) * kSlow;
      const tId = ag.healing_target ?? -1;
      const isHealing = tId >= 0 && tId < 32 && tId !== aid && !ag.vaulting && !shieldUp && !inSiteChan;
      const hStep = Math.min(dt, 0.05) / 0.28;
      if (isHealing) m.healK = Math.min(1, m.healK + hStep);
      else m.healK = Math.max(0, m.healK - hStep);
      let kneelTgt = 0;
      if (isHealing) {
        kneelTgt = 0.35; // FOW-honest default (crouched-height fallback)
        const tgt = _agById[tId];
        if (tgt && tgt.alive && !tgt.downed && isVisibleInView(tgt.x, tgt.y, tgt.team, tgt)) {
          kneelTgt = tgt.prone ? 1.0 : (tgt.crouched ? 0.65 : 0.18);
        }
      }
      const hkStep = Math.min(dt, 0.05) / 0.48;
      if (isHealing && m.moveK < 0.5) m.healKneelK += clamp(kneelTgt - m.healKneelK, -hkStep, hkStep);
      else m.healKneelK = Math.max(0, m.healKneelK - hkStep);
      if (m.healK < 0.001 && !isHealing) {
        m.healDx = 1; m.healDy = -0.35; m.healDz = 0; m.healReach = 0.36;
      }
      const healerId = _healerByPatient[aid & 31];
      const isHealed = healerId >= 0 && !ag.vaulting && !shieldUp && !inSiteChan && !isHealing;
      m.healedK += ((isHealed ? 1 : 0) - m.healedK) * kMed;
      m.suppK += (clamp(((ag.suppression || 0) - 0.15) / 0.85, 0, 1) - m.suppK) * kMed;
      m.covK += (((ag.in_cover && sp < 1.2 && !ag.vaulting) ? 1 : 0) - m.covK) * kMed;
      m.exhK += (clamp((0.35 - (ag.stamina ?? 1)) / 0.35, 0, 1) - m.exhK) * kSlow;
      m.pistolK += ((wIdx === 3 ? 1 : 0) - m.pistolK) * kFast;
      m.knifeK += ((wIdx === 4 ? 1 : 0) - m.knifeK) * kFast;
      m.drawK += (drawRem - m.drawK) * kDraw;
      m.slashK += (slashTargetK - m.slashK) * kSlash;
      if (meleeAnim > 0) {
        if (m.slashTargetPrev < 0 || slashTargetU < m.slashTargetPrev - 1e-4) {
          m.slashU = slashTargetU;
        } else {
          m.slashU += (slashTargetU - m.slashU) * kSlashU;
        }
        m.slashTargetPrev = slashTargetU;
      } else {
        if (m.slashK > 1e-4) {
          m.slashU += (1 - m.slashU) * kSlashU;
        } else {
          m.slashK = 0;
          m.slashU = 0;
        }
        m.slashTargetPrev = -1;
      }
      m.recoilT += fxStep;
      if (m.burstK > 0) {
        m.burstK *= Math.exp(-fxStep * (BURST_DECAY[m.recoilW] ?? 4.5));
        if (m.burstK < 1e-4) { m.burstK = 0; m.burstN = 0; }
      }
      m.flinchT += fxStep;
      m.blastT += fxStep;
      m.throwT += fxStep;
      m.blindOnsetT += fxStep;
      m.blindRecT += fxStep;
      m.blindPh = (m.blindPh + fxStep * 3.1) % BLIND_PH_WRAP;
      if (m.workK > 0.001) {
        const workRate = m.workKind === WORK_DEFUSE
          ? (6.8 + 3.4 * m.workProg + 2.8 * fuseUrg)
          : (5.4 + 1.6 * m.workProg);
        m.workPh = (m.workPh + fxStep * workRate) % (100 * TAU);
      }
      if (m.healK > 0.001 || m.healedK > 0.001) {
        m.healPh = (m.healPh + fxStep * 5.2) % (100 * TAU);
      }
      m.shieldHitT += fxStep;
      m.landT += fxStep;
      m.dinkT += fxStep;
      const idleTarget = (
        !crouch && !wantProne && !ag.prone && !ag.vaulting
        && m.crouchK < 0.05 && m.proneK < 0.05 && m.vaultP < 0.05 && m.landT > 0.3
        && sp < 0.25 && Math.abs(m.turnRate) < 0.6 && m.recoilT > 1.0
        && !reloading && m.reloadK < 0.05
        && !blind && m.blindK < 0.05
        && !isHealing && m.healK < 0.05
        && !isHealed && m.healedK < 0.05
        && !inSiteChan && m.workK < 0.05
        && meleeAnim === 0 && drawCd === 0 && m.slashK < 0.05 && m.drawK < 0.05
        && m.throwT > 0.65 && m.blindRecT > 0.60 && m.flinchT > 0.7 && m.blastT > 0.6 && m.dinkT > 0.85 && m.shieldHitT > 0.5
        && (ag.suppression || 0) <= 0.15 && m.suppK < 0.05
        && !ag.in_cover && m.covK < 0.05
        && Math.abs(leanTarget) < 0.05 && Math.abs(m.leanK) < 0.05
      ) ? 1 : 0;
      m.idleK += (idleTarget - m.idleK) * (idleTarget > m.idleK ? kIdleIn : kIdleOut);

      const tNow = nowSec;
      const cK = m.crouchK;
      const pk = m.proneK;
      const pe = smooth01(pk); // prone weight
      const om = 1 - pk;
      const proneDownW = smooth01(0.5 * (m.proneDir + 1)); // +1 drop -> 1, -1 push-up -> 0
      const proneUpW = 1 - proneDownW;
      // Directional prone curves (C1 at pk=0 and pk=1): drop drops hips first & stays upright; push-up presses chest up first while hips trail
      const peHDown = smooth01(pk / 0.68);
      const peHUp = 1 - smooth01((0.78 - pk) / 0.78);
      const peH = peHUp * proneUpW + peHDown * proneDownW;
      const pePDown = smooth01((pk - 0.18) / 0.72);
      const pePUp = 1 - smooth01((0.86 - pk) / 0.64);
      const peP = pePUp * proneUpW + pePDown * proneDownW;
      const peCDown = smooth01((pk - 0.24) / 0.72);
      const peCUp = 1 - smooth01((0.95 - pk) / 0.48);
      const peC = peCUp * proneUpW + peCDown * proneDownW;
      const peXDown = smooth01((pk - 0.28) / 0.66);
      const peXUp = smooth01((pk - 0.12) / 0.68);
      const peX = peXUp * proneUpW + peXDown * proneDownW;
      const downBraceEnv = smooth01((pk - 0.14) / 0.28) * (1 - smooth01((pk - 0.62) / 0.32));
      const upBraceEnv = smooth01((0.99 - pk) / 0.26) * (1 - smooth01((0.46 - pk) / 0.30));
      const upPoleEnv = smooth01((0.99 - pk) / 0.24) * (1 - smooth01((0.44 - pk) / 0.30));
      const downDip = smooth01((pk - 0.06) / 0.18) * (1 - smooth01((pk - 0.30) / 0.26)) * proneDownW;
      const upDrive = smooth01((0.68 - pk) / 0.22) * (1 - smooth01((0.26 - pk) / 0.22)) * proneUpW;
      const upSettle = smooth01((0.26 - pk) / 0.14) * (1 - smooth01((0.08 - pk) / 0.08)) * proneUpW;
      const mvK = m.moveK;
      const run = clamp(sp / 4.5, 0, 1);
      const kneel = cK * (1 - mvK) * (1 - pe);
      const up = 1 - pe; // weight of everything that only makes sense on the feet
      const vs = Math.sin(m.vaultP * Math.PI);
      const lift = vs * 1.0;
      const vGate = 1 - clamp(m.vaultP * 2, 0, 1);
      const wSh = m.shieldK * up;
      const wk = smooth01(m.workK) * up * (1 - m.shieldK) * vGate;
      const slashW = m.slashK * vGate * (1 - wk);
      let tk = 0;
      let thGate = 0;
      if (m.throwT < THROW_DUR) {
        evalThrowPhase(m.throwT, m.throwKind, cK > 0.5, _thPhase);
        thGate = up * (1 - m.shieldK) * (1 - wk) * vGate;
        if (slashW > 0) thGate *= (1 - slashW);
        tk = _thPhase.env * thGate;
      }
      const hk = smooth01(m.healK) * up * (1 - m.shieldK) * (1 - wk) * (1 - tk) * vGate;
      const spW = m.suppK * up * (1 - wSh) * (1 - wk) * (1 - tk);
      const covW = m.covK * up * (1 - wSh) * (1 - wk) * (1 - tk) * (1 - m.blindK);
      evalBlindReaction(m.blindOnsetT, m.blindRecT, m.blindK, m.blindPh, _blReact);
      const blindGate = up * (1 - wSh) * (1 - wk) * (1 - tk) * (1 - slashW) * vGate;
      const bk = m.blindK * blindGate;
      const bSnap = _blReact.onset * blindGate;
      const bRecGate = (1 - 0.65 * pe) * (1 - wSh) * (1 - wk) * (1 - tk) * (1 - slashW) * vGate;
      const bRec = _blReact.rec * bRecGate;
      const bShake = _blReact.shake * bRecGate;
      const bWipe = _blReact.browWipe * blindGate;
      const shieldEyeW = clamp(bk + bSnap * 0.95 + bWipe * 0.55, 0, 1);
      let lk = 0;
      if (m.landT < 0.28) {
        const lu = m.landT / 0.28;
        lk = Math.sin(lu * Math.PI) * Math.exp(-m.landT * 5) * up;
      }

      const cy = Math.cos(m.torsoYaw);
      const sy = Math.sin(m.torsoYaw);
      // Zero-ripple tick-boundary sprint-to-stop braking detector (smooth attack/release; stays active through 0.25x slow-mo)
      const spTL = Math.hypot(m.tvxL, m.tvzL);
      const tickFresh = 1 - smooth01((m.tickAge - 0.25) / 0.15);
      let brakeTgt = 0;
      if (spTL > 1.4 && tickFresh > 0.001) {
        const spT = Math.hypot(m.tvx, m.tvz);
        const decel = -((m.tvx - m.tvxL) * m.tvxL + (m.tvz - m.tvzL) * m.tvzL) / (0.18 * spTL);
        const relDrop = (spTL - spT) / spTL;
        brakeTgt = clamp((decel - 2.0) / 8.0, 0, 1) * smooth01((relDrop - 0.15) / 0.22) * tickFresh * up * (1 - wk);
        if (brakeTgt > 0.05) {
          m.brakeFwd = (m.tvxL * cy + m.tvzL * sy) / spTL;
          m.brakeLat = (-m.tvxL * sy + m.tvzL * cy) / spTL;
        }
      }
      const kBrakeIn = 1 - Math.exp(-26 * dt);
      const kBrakeOut = 1 - Math.exp(-7.5 * dt);
      m.brakeK += (brakeTgt - m.brakeK) * (brakeTgt > m.brakeK ? kBrakeIn : kBrakeOut);
      if (m.brakeK < 1e-5 && brakeTgt === 0) m.brakeK = 0;
      const brake = m.brakeK * up * (1 - wk);
      const bFwd = m.brakeFwd;
      const bLat = m.brakeLat;
      const spr = m.sprintK * (1 - pe) * (1 - 0.85 * brake);

      const fwd = sp > 0.01 ? (m.vx * cy + m.vz * sy) / Math.max(sp, 1e-3) : 0;
      const lat = sp > 0.01 ? (-m.vx * sy + m.vz * cy) / Math.max(sp, 1e-3) : 0;
      const absLat = Math.abs(lat) * mvK;
      const strafe = lat * mvK * up * (1 - spr);
      const absStrafe = Math.abs(strafe);
      // Inertial acceleration lean & cut-turn banking (tick-boundary velocity smoothed over render time: pop-free at 1x, 0.25x slow-mo & pause)
      const tax = (m.tvx - m.tvxL) * 4.55 * tickFresh;
      const taz = (m.tvz - m.tvzL) * 4.55 * tickFresh;
      const aFwdTgt = clamp((tax * cy + taz * sy) / 8.5, -1, 1) * up;
      const aLatTgt = clamp((-tax * sy + taz * cy) / 8.5, -1, 1) * up;
      m.aFwdS += (aFwdTgt - m.aFwdS) * kFast;
      m.aLatS += (aLatTgt - m.aLatS) * kFast;
      if (Math.abs(m.aFwdS) < 1e-6 && aFwdTgt === 0) m.aFwdS = 0;
      if (Math.abs(m.aLatS) < 1e-6 && aLatTgt === 0) m.aLatS = 0;
      const aFwd = m.aFwdS;
      const aLat = m.aLatS;
      // Unified corner-peek gate (standing & crouched, cleanly off during shield/reload/work/throw/slash/sprint/prone)
      const leanGate = up * (1 - m.shieldK) * (1 - m.reloadK) * (1 - wk) * (1 - tk) * (1 - slashW) * (1 - spr);
      const le = m.leanK * leanGate;
      const absLe = Math.abs(le);
      const leSq = le * le;
      const lePos = Math.max(0, le);
      const leNeg = Math.max(0, -le);
      const crouchW = cK * up;
      const crouchSp = clamp((sp - 0.35) / 2.65, 0, 1);
      const sneak = cK * mvK * up * (1 - vs);

      if (fresh) plantFeet(m, kneel, ag.x, ag.y, absLat, role, aid, le, crouchW, brake);
      stepGait(m, kneel, ag.x, ag.y, gaitDt, kGaitFast, absLat, role, aid, le, crouchW, brake);
      if (pk > 0.5) m.crawlPh = (m.crawlPh + (sp * gaitDt) / 0.95) % 1;
      const gp = m.gph * TAU;
      const sg = Math.sin(gp);
      const crawl = clamp(sp / 0.5, 0, 1) * pe;
      const cph = m.crawlPh * TAU;
      const scr = Math.sin(cph) * crawl;
      const ccr = Math.cos(cph) * crawl;

      const relLeg = clamp(wrapPi(m.legYaw - m.torsoYaw), -1.2, 1.2);
      const blindWob = _blReact.sway * 0.38 + _blReact.tremor * 0.10;
      const blindLx = bSnap > 0 ? (m.blindFx * cy + m.blindFz * sy) : 0;
      const blindLz = bSnap > 0 ? (-m.blindFx * sy + m.blindFz * cy) : 0;
      m.breathPh = (m.breathPh + dt * (1.9 + 1.6 * m.hurtK + 1.8 * m.exhK)) % TAU;
      const breath = slashW > 0 ? Math.sin(m.breathPh) * (1 - slashW) : Math.sin(m.breathPh);
      const kick = m.recoilT < 0.6 ? m.recoilAmp * Math.exp(-m.recoilT * (RECOIL_DECAY[m.recoilW] ?? 16)) : 0;
      const burstClimb = m.burstK > 0 ? m.burstK * (BURST_CLIMB[m.recoilW] ?? 0.04) * (1 - m.reloadK) : 0;
      const prKick = kick * pe;
      const prIdle = pe * (1 - crawl);
      let pump = 0;
      if (wIdx === 0 && m.recoilW === 0 && m.recoilT >= 0.08 && m.recoilT <= 0.34) {
        pump = Math.sin(Math.PI * smooth01((m.recoilT - 0.08) / 0.26))
          * up * (1 - m.reloadK) * (1 - m.shieldK) * (1 - m.blindK) * (1 - wk) * (1 - tk);
      }
      let ds = 0;
      let prDs = 0;
      if (wIdx === 2 && m.recoilW === 2 && m.recoilT < 0.55) {
        const dsEnv = Math.exp(-5.2 * m.recoilT) * Math.sin(11.5 * m.recoilT)
          * (1 - smooth01((m.recoilT - 0.42) / 0.13)) * (1 - m.reloadK);
        ds = dsEnv * up;
        prDs = dsEnv * pe;
      }
      // Ballistic shield advancing cadence & shield-break peek-fire punch
      const shAdv = wSh * mvK;
      const shBobY = -0.028 * shAdv * Math.cos(2 * gp - m.gduty * Math.PI);
      const shSwayZ = 0.032 * shAdv * sg;
      const shPeek = (m.recoilT < 0.38 && m.shieldK > 0.05)
        ? smooth01(1 - m.recoilT / 0.38) * Math.min(1, m.shieldK * 1.6) * up : 0;
      // Helmet-dink ballistic head-whip & reflex temple-check
      let dWhip = 0;
      let dShake = 0;
      let dCheck = 0;
      if (m.dinkT < 0.85) {
        dWhip = Math.exp(-m.dinkT * 9.5) * (1 - smooth01((m.dinkT - 0.24) / 0.12));
        dShake = smooth01((m.dinkT - 0.12) / 0.08) * (1 - smooth01((m.dinkT - 0.52) / 0.18))
          * Math.sin((m.dinkT - 0.12) * 26.0);
        dCheck = smooth01((m.dinkT - 0.16) / 0.11) * (1 - smooth01((m.dinkT - 0.54) / 0.26))
          * up * (1 - wSh) * (1 - wk) * (1 - tk) * (1 - hk) * (1 - bk);
      }
      const dd = m.dinkDir;
      const limp = m.hurtK * mvK * up * (1 - spr);
      const fav = Math.max(0, sg);
      let flP = 0; // differentiated flinch: chest pitch/roll/yaw, pelvis offset, head, weapon & support hand
      let flR = 0;
      let flCY = 0;
      let flX = 0;
      let flY = 0;
      let flZ = 0;
      let flHY = 0;
      let flHP = 0;
      let flHR = 0;
      let flWP = 0;
      let flWR = 0;
      let flWX = 0;
      let flWY = 0;
      let flRibW = 0;
      let flFlingW = 0;
      if (m.flinchT < 0.7 && m.flKind !== FLINCH_NONE) {
        const ft = m.flinchT;
        const sev = clamp(m.flSev || 0.7, 0.35, 1.0);
        const fSpin = m.flSpin || 1;
        const lx = m.fdx * cy + m.fdz * sy;
        const lz = -m.fdx * sy + m.fdz * cy;
        if (m.flKind === FLINCH_ARMOR_GRAZE) {
          if (ft < 0.36) {
            const f = flEnv(ft, 12.0, 0.24) * sev;
            flP = lx * 0.19 * f;
            flR = lz * 0.22 * f;
            flX = lx * 0.04 * f;
            flZ = lz * 0.045 * f;
            flHY = clamp(lz, -1, 1) * 0.26 * f;
            flHP = lx * 0.16 * f;
            flHR = flR * 0.75;
            flWP = 0.07 * f;
            flWR = fSpin * 0.10 * f;
          }
        } else if (m.flKind === FLINCH_ARMOR_BREAK) {
          if (ft < 0.58) {
            const f = flEnv(ft, 6.5, 0.44, 0.080) * sev;
            const sway = 0.38 * Math.sin(11.0 * ft) * f;
            const beat = f + sway;
            flP = lx * 0.26 * beat;
            flR = (lz * 0.20 + fSpin * 0.22) * f + fSpin * 0.12 * sway;
            flCY = fSpin * 0.30 * f + fSpin * 0.14 * sway;
            flX = lx * 0.065 * f;
            flZ = lz * 0.065 * f + fSpin * 0.025 * sway;
            flY = 0.095 * f;
            flHY = clamp(lz, -1, 1) * 0.38 * f + fSpin * 0.16 * sway;
            flHP = lx * 0.22 * f;
            flHR = flR * 0.80;
            flWP = 0.20 * f;
            flWR = fSpin * 0.28 * f;
            flWX = -0.04 * f;
          }
        } else if (m.flKind === FLINCH_FLESH_HEAVY) {
          if (ft < 0.50) {
            const f = flEnv(ft, 7.5, 0.36, 0.055) * sev;
            flP = 0.24 * f + lx * 0.12 * f;
            flR = lz * 0.26 * f;
            flCY = -fSpin * 0.14 * f;
            flX = lx * 0.055 * f;
            flZ = lz * 0.055 * f;
            flY = 0.08 * f;
            flHY = clamp(lz, -1, 1) * 0.32 * f;
            flHP = 0.18 * f + lx * 0.10 * f;
            flHR = flR * 0.75;
            flWP = -0.14 * f;
            flWR = -fSpin * 0.12 * f;
            flWY = -0.045 * f;
            flRibW = f * up;
          }
        } else if (m.flKind === FLINCH_SHIELD_SHATTER) {
          if (ft < 0.66) {
            const f = flEnv(ft, 5.5, 0.52, 0.070) * sev;
            flP = -0.16 * f;
            flR = 0.18 * f;
            flCY = -0.34 * f;
            flX = -0.075 * f;
            flZ = lz * 0.05 * f;
            flY = 0.115 * f;
            flHY = -0.28 * f;
            flHP = -0.14 * f;
            flHR = 0.16 * f;
            flWP = 0.24 * f;
            flWR = 0.32 * f;
            flWX = -0.045 * f;
            flFlingW = f * up;
          }
        }
      }
      // Blast shockwave brace (nearby HE detonate or newly popped flash)
      let bf = 0;
      let blastX = 0;
      let blastZ = 0;
      let blastY = 0;
      if (m.blastT < 0.56) {
        bf = flEnv(m.blastT, 6.5, 0.42, 0.060) * clamp(m.blastSev || 0.7, 0.3, 1.0) * up;
        const blx = m.blastDx * cy + m.blastDz * sy;
        const blz = -m.blastDx * sy + m.blastDz * cy;
        blastX = blx * 0.045 * bf;
        blastZ = blz * 0.045 * bf;
        blastY = 0.11 * bf;
      }
      const blindDrop = 0.07 * bk + 0.085 * bSnap;
      const throwDrop = tk > 0.001 ? Math.max(0, -_thPhase.py) * thGate : 0;
      const reactiveDrop = Math.min(0.13, flY + blastY + blindDrop + throwDrop) * up * (1 - 0.55 * cK - 0.18 * kneel);
      // Shield impact flinch impulse
      let sf = 0;
      let slz = 0;
      if (m.shieldHitT < 0.35 && m.shieldK > 0.05) {
        const fade = 1 - smooth01((m.shieldHitT - 0.25) / 0.1);
        sf = Math.exp(-m.shieldHitT * 8.5) * Math.cos(m.shieldHitT * 11.0) * fade * smooth01(m.shieldK);
        slz = -m.shDx * sy + m.shDz * cy;
      }
      // Reload beat envelopes (computed before solveTorso so seat-tap and DMR bolt-rack couple into chest motion)
      let rk = m.reloadK * (1 - m.shieldK) * (1 - m.blindK) * (1 - wk) * (1 - tk) * (1 - hk);
      // C1 evade bell^2 (sin^2(pi*u)) for zero-slope entry/exit tuck and lift poses
      const evBell = m.evKind > 0 ? Math.sin(Math.PI * clamp(m.evU, 0, 1)) : 0;
      const evBell2 = evBell * evBell;
      const evCrollW = m.evKind === EV_CROUCH_ROLL ? evBell2 : 0;
      const evProllW = m.evKind === EV_PRONE_ROLL ? evBell2 : 0;
      const evSlideW = m.evKind === EV_SLIDE ? evBell2 : 0;
      if (wIdx === 4) rk = 0;
      else if (slashW > 0) rk *= (1 - slashW);
      dCheck *= (1 - rk);
      let rStrip = 0;
      let rTap = 0;
      let rRack = 0;
      if (rk > 0.001 && wIdx !== 0) {
        if (reloadProg >= 0.14 && reloadProg <= 0.24) {
          rStrip = Math.sin(((reloadProg - 0.14) / 0.10) * Math.PI);
        } else if (reloadProg >= 0.64 && reloadProg <= 0.72) {
          rTap = Math.sin(((reloadProg - 0.64) / 0.08) * Math.PI);
        } else if (reloadProg >= 0.72 && reloadProg <= 0.94) {
          rRack = Math.sin(((reloadProg - 0.72) / 0.22) * Math.PI);
        }
      }

      // Directional prone ground-hand brace weights (gated off during shield/reload/slash/throw/work/heal/blind/dink & mid-air dive)
      const diveAir = m.evKind === EV_DIVE ? Math.sin(Math.PI * clamp(m.evU, 0, 1)) : 0;
      const braceGate = (1 - m.shieldK) * (1 - rk) * (1 - slashW) * (1 - tk) * (1 - wk) * (1 - hk) * (1 - bk) * (1 - dCheck);
      const downBraceW = downBraceEnv * proneDownW * braceGate * (1 - diveAir);
      const upBraceW = upBraceEnv * proneUpW * braceGate;
      const braceW = downBraceW + upBraceW;
      const bracePoleW = clamp(downBraceW + upPoleEnv * proneUpW * braceGate, 0, 1);

      // ---- torso
      // Vertical bob: walks crest near mid-stance (inverted pendulum), runs dip near mid-stance (spring-mass)
      const bobSign = clamp((m.gduty - 0.42) / 0.12, -1, 1);
      const bob = bobSign * (0.012 + 0.008 * Math.min(sp, 7.2)) * mvK * up * (1 - vs) * (1 - 0.55 * sneak) * Math.cos(2 * gp - m.gduty * Math.PI);
      const hUp = H_STAND - 0.035 * run - 0.055 * spr + 0.004 * breath * (1 - mvK);
      const hLow = lerp(H_KNEEL, lerp(0.525, 0.565, crouchSp), mvK);
      const piv = (m.fmode[0] === 2 ? Math.sin(Math.PI * m.fs0[0]) : 0) - (m.fmode[1] === 2 ? Math.sin(Math.PI * m.fs0[1]) : 0);
      const aimErr = clamp(wrapPi(aim - m.torsoYaw), -0.8, 0.8);
      const scanW = covW * (1 - mvK) * (1 - Math.abs(m.leanK)) * (1 - m.suppK) * (1 - m.reloadK);
      const scS = Math.sin(tNow * 1.15 + aid * 2.3);
      const still = 1 - clamp(sp / 0.6, 0, 1);
      // a shot zeroes the role stance and the body/weapon idle on that very frame, so the muzzle is exactly where it was
      const fireGate = smooth01((m.recoilT - 0.3) / 0.6);
      const roleW = fireGate * still * up * (1 - cK) * (1 - m.shieldK) * (1 - spr) * (1 - wk) * (1 - tk) * (1 - hk) * (1 - m.blindK) * (1 - clamp(m.vaultP * 2, 0, 1));
      const idHipBias = roleW > 0 ? (idHash(aid, 4) - 0.5) * 2 : 0;
      const ik = m.idleK;
      // behind a raised shield only the head keeps checking: body sway and weapon drift would swing the shield
      const ikB = slashW > 0 ? ik * (1 - m.shieldK) * fireGate * (1 - slashW) : ik * (1 - m.shieldK) * fireGate;
      if (ik > 0) evalCalmIdle(tNow, aid, role, _idle);
      P.px = lerp(-0.03 * kneel + flX + blastX, PRONE_X, peX) + blindLx * 0.055 * bSnap - 0.03 * sf * up - 0.038 * prKick;
      P.py = lerp(lerp(hUp, hLow, cK) + bob, H_PRONE, peH) - 0.065 * wSh * (1 - cK) - 0.11 * lk - 0.045 * fav * limp
        - 0.055 * spW * (1 - 0.6 * cK) - 0.04 * covW * (1 - cK) - reactiveDrop - 0.060 * rk * up * (1 - cK)
        - 0.125 * brake * (1 - 0.55 * cK) - 0.048 * leSq * (1 - 0.45 * cK) - 0.028 * absStrafe * (1 - 0.5 * cK)
        + 0.008 * breath * prIdle + 0.012 * upSettle
        + (ikB > 0 ? _idle[1] * ikB : 0);
      P.pz = (lerp(0.19, 0.15, cK) * le - 0.022 * sg * mvK + flZ + blastZ + 0.035 * piv) * up - 0.016 * sg * sneak
        + _blReact.sway * 0.065 * blindGate + blindLz * 0.055 * bSnap + 0.045 * strafe
        + (roleW > 0 ? idHipBias * ROLE_HIP_SHIFT[role] * roleW : 0) + (ikB > 0 ? _idle[0] * ikB : 0);
      P.pYaw = (relLeg * 0.55 - 0.13 * sg * mvK) * up - 0.09 * sg * sneak - 0.1 * scr + 0.16 * strafe + (ikB > 0 ? _idle[2] * ikB : 0);
      P.pPitch = lerp(lerp(0.03 + 0.05 * run * fwd + 0.1 * spr, lerp(0.05, lerp(0.32, 0.38, crouchSp), mvK), cK) + 0.3 * vs, 1.47, peP)
        + 0.14 * lk + 0.11 * aFwd - 0.22 * bFwd * brake + 0.05 * m.backW * mvK * up * (1 - cK) + 0.08 * rk * up * (1 - cK);
      P.pRoll = (0.04 * sg * mvK + 0.055 * piv) * up + 0.035 * sg * sneak + 0.13 * le - 0.11 * fav * limp + 0.08 * aLat + 0.065 * strafe
        - 0.10 * bLat * brake - 0.06 * downBraceW - 0.08 * upBraceW
        + (roleW > 0 ? idHipBias * (role === 1 ? 0.045 : 0.025) * roleW : 0) + (ikB > 0 ? _idle[3] * ikB : 0);
      if (evCrollW > 0.001) P.py -= 0.08 * evCrollW;
      if (evSlideW > 0.001) P.py = lerp(P.py, 0.44, evSlideW);
      const medicDropW = m.healKneelK * hk * (1 - mvK) * up * (1 - cK);
      if (medicDropW > 0.001) P.py = lerp(P.py, H_KNEEL, medicDropW);
      const rollBase = clamp(m.turnRate * 0.045, -0.16, 0.16) + _blReact.tremor * 0.15 + 0.13 * aLat;
      const roll = rollBase + flR;
      // bladed firing stance: support shoulder forward (squared more when crouching for SCBA/kit clearance & during shield-break stumble; more bladed when prone for shoulder weld & DMR reach)
      let blade = (lerp(lerp(0.56, 0.42, cK), 0.65, pe) + (roleW > 0 ? (ROLE_BLADE_DELTA[role] + (idHash(aid, 3) - 0.5) * 0.06) * roleW : 0))
        * (1 - m.sprintK * (1 - 0.85 * brake)) * (1 - m.shieldK) * (1 - 0.65 * flFlingW);
      if (m.pistolK > 0.001) blade *= (1 - 0.55 * m.pistolK);
      if (m.knifeK > 0.001) blade += 0.16 * m.knifeK * (1 - m.sprintK * (1 - 0.85 * brake)) * (1 - m.shieldK) * (1 - 0.4 * pe);
      P.cYaw = blade + (0.11 + 0.14 * spr) * sg * mvK * up - 0.06 * sg * sneak + 0.07 * sneak * (1 - m.shieldK) + 0.09 * rk * up * (1 - m.shieldK)
        - 0.06 * lePos + 0.14 * leNeg + 0.16 * bFwd * brake * (1 - wSh) - 0.14 * downBraceW - 0.18 * upBraceW
        + 0.12 * scr + blindWob * 0.4 - 0.32 * m.blindSpin * bSnap - 0.06 * pump + flCY * (1 - 0.65 * pe)
        + 0.12 * covW + 0.14 * aimErr * up - 0.12 * strafe - 0.16 * shPeek + (ikB > 0 ? _idle[4] * ikB : 0);
      if (kick > 0) P.cYaw += 0.05 * kick * up;
      if (rRack > 0 && wIdx === 2) P.cYaw -= 0.06 * rRack * rk;
      P.cPitch = lerp(lerp(0.05 + 0.09 * run * fwd + 0.27 * spr + 0.012 * (1 + 1.8 * m.hurtK + 1.6 * m.exhK) * breath, lerp(0.2, 0.50, mvK), cK) + 0.3 * vs, 1.2, peC)
        + flP * (1 - 0.55 * pe) + 0.26 * bf - kick * 0.05 - burstClimb * 0.45 + 0.14 * wSh - 0.12 * sf + 0.16 * lk + (0.09 * m.hurtK + 0.10 * m.exhK) * up - 0.075 * ds
        + 0.22 * spW + 0.12 * covW + 0.24 * bk + 0.26 * bSnap + 0.14 * aFwd - 0.24 * bFwd * brake + 0.05 * absLe * (1 - 0.6 * cK) + 0.08 * rk * up * (1 - cK)
        - 0.04 * m.backW * mvK * up * (1 - cK)
        + 0.18 * upDrive - 0.05 * upSettle
        - 0.09 * prKick - 0.055 * prDs + 0.018 * breath * prIdle - 0.14 * dWhip;
      P.cRoll = roll * (1 - 0.7 * pe) + 0.34 * le - 0.045 * sg * sneak - 0.14 * bLat * brake - 0.16 * downBraceW - 0.14 * upBraceW
        - 0.075 * strafe + 0.045 * shAdv * sg + 0.08 * shPeek
        + 0.08 * prKick - 0.06 * ccr + 0.16 * dd * dWhip
        - (roleW > 0 ? idHipBias * (role === 1 ? 0.032 : 0.018) * roleW : 0) + (ikB > 0 ? _idle[5] * ikB : 0);
      if (rTap > 0) {
        P.cPitch -= 0.04 * rTap * rk;
        P.cRoll += 0.035 * rTap * rk;
      }
      if (evCrollW > 0.001) P.cPitch += 0.55 * evCrollW;
      if (evSlideW > 0.001) P.cPitch += 0.14 * evSlideW;
      P.hYaw = blindWob * 0.8 - 0.42 * m.blindSpin * bSnap + 0.34 * bShake + flHY + 0.28 * scS * Math.abs(scS) * scanW + 0.32 * aimErr * up * (1 - m.blindK)
        + 0.42 * dd * dWhip + 0.26 * dShake + (ik > 0 ? _idle[6] * ik : 0);
      const hPitchBase = lerp(0.07 + 0.08 * spr + 0.1 * cK, 0.14, pe) + 0.05 * sneak + 0.04 * absLe * (1 - 0.6 * cK) + 0.12 * bFwd * brake
        + 0.35 * m.blindK + 0.32 * bSnap + 0.10 * bRec + 0.055 * ds + 0.14 * spW
        - 0.045 * kick * up * (1 - m.shieldK) - 0.035 * burstClimb * up
        - 0.08 * prKick + 0.045 * prDs - 0.46 * dWhip + 0.12 * Math.abs(dShake) + (ik > 0 ? _idle[7] * ik : 0);
      P.hPitch = hPitchBase + Math.max(flHP, Math.min(0, -0.22 - hPitchBase)) + 0.22 * bf + 0.45 * evCrollW;
      P.hRoll = rollBase * 0.45 * up + 0.10 * le - 0.02 * sg * sneak + flHR + 0.15 * bShake + 0.035 * Math.sin(tNow * 24 + aid * 3.1) * spW
        - 0.07 * aLat * up + 0.38 * dd * dWhip + 0.14 * dShake + (ik > 0 ? _idle[8] * ik : 0);
      // Plant / defuse differentiated kneeling work torso & head choreography
      if (wk > 0.001) {
        evalObjectiveWorkPose(m.workKind, m.workPh, m.workProg, fuseUrg, aid, _workPose);
        P.cPitch += _workPose.cPitch * wk;
        P.cYaw = P.cYaw * (1 - 0.85 * wk) + _workPose.cYaw * wk;
        P.cRoll += _workPose.cRoll * wk;
        P.hPitch = Math.min(0.92, P.hPitch + _workPose.hPitch * wk);
        P.hYaw += _workPose.hYaw * wk;
        P.hRoll += _workPose.hRoll * wk;
      }
      // Field-medic triage (medic lean + focus vs wounded patient subtle relief & medic glance)
      let medicBraceY = 0;
      let medicDressX = 0;
      let medicDressY = 0;
      let medicDressZ = 0;
      if (hk > 0.001) {
        evalMedicTriagePose(m.healPh, false, aid, _medicPose);
        P.cPitch += _medicPose.cPitch * hk;
        P.cRoll += _medicPose.cRoll * hk;
        P.hPitch = Math.min(0.92, P.hPitch + _medicPose.hPitch * hk);
        P.hYaw += _medicPose.hYaw * hk;
        P.hRoll += _medicPose.hRoll * hk;
        medicBraceY = _medicPose.braceY;
        medicDressX = _medicPose.dressX;
        medicDressY = _medicPose.dressY;
        medicDressZ = _medicPose.dressZ;
      }
      const patientW = m.healedK * up * (1 - wSh) * (1 - wk) * (1 - hk) * (1 - tk) * (1 - slashW) * (1 - bk) * vGate;
      if (patientW > 0.001) {
        evalMedicTriagePose(m.healPh, true, aid, _medicPose);
        const pw = patientW * fireGate;
        P.cPitch += _medicPose.cPitch * pw;
        P.cRoll += _medicPose.cRoll * pw;
        P.hPitch = Math.min(0.92, P.hPitch + _medicPose.hPitch * pw);
        P.hRoll += _medicPose.hRoll * pw;
        if (fireGate > 0.5 && healerId >= 0) {
          const healer = _agById[healerId];
          if (healer && healer.alive && !healer.downed) {
            const hdx = healer.x - ag.x;
            const hdz = healer.y - ag.y;
            if (hdx * hdx + hdz * hdz > 1e-6) {
              const relAng = wrapPi(Math.atan2(hdz, hdx) - m.torsoYaw);
              const yawGate = smooth01((fireGate - 0.5) / 0.5);
              P.hYaw += clamp(relAng * 0.35, -0.26, 0.26) * patientW * yawGate;
            }
          }
        }
      }
      // 4-beat biomechanical grenade / flash / smoke throw pelvis & chest coil / whip / follow-through
      if (tk > 0.001) {
        P.px += _thPhase.px * thGate;
        P.pYaw += _thPhase.pYaw * thGate;
        P.pRoll += _thPhase.pRoll * thGate;
        P.cYaw += _thPhase.cYaw * thGate;
        P.cPitch += _thPhase.cPitch * thGate;
        P.cRoll += _thPhase.cRoll * thGate;
        P.hPitch += Math.max(0, _thPhase.cPitch) * 0.95 * thGate;
        P.hRoll += _thPhase.cRoll * 0.35 * thGate;
      }
      // Melee slash torso counter-twist & shoulder lift/drop (high-right chamber -> diagonal cleave -> recovery)
      if (slashW > 0.001) {
        const su = m.slashU;
        let sTwist;
        let sPitch;
        let sRoll;
        if (su < 0.16) {
          const u = smooth01(su / 0.16);
          sTwist = 0.42 * u;
          sPitch = -0.09 * u;
          sRoll = -0.10 * u;
        } else if (su < 0.66) {
          const u = smooth01((su - 0.16) / 0.50);
          sTwist = lerp(0.42, -0.58, u);
          sPitch = lerp(-0.09, 0.18, u);
          sRoll = lerp(-0.10, 0.14, u);
        } else {
          const u = smooth01((su - 0.66) / 0.34);
          sTwist = lerp(-0.58, 0, u);
          sPitch = lerp(0.18, 0, u);
          sRoll = lerp(0.14, 0, u);
        }
        P.cYaw += sTwist * slashW * (1 - 0.55 * pe);
        P.cPitch += sPitch * slashW * (1 - 0.65 * pe);
        P.cRoll += sRoll * slashW * (1 - 0.70 * pe);
      }
      solveTorso(P);

      // ---- feet
      const F = P.foot;
      // Only engage downward right-knee kneel pole once pelvis is near kneeling height (eliminates floor clip & 2-frame snap)
      const kneelLeg = kneel * (1 - smooth01(pk / 0.28)) * smooth01((P.py - 0.36) / 0.085);
      const dropKneeW = smooth01((pk - 0.06) / 0.22) * (1 - smooth01((pk - 0.58) / 0.30)) * proneDownW;
      const driveL = smooth01((0.84 - pk) / 0.24) * (1 - smooth01((0.30 - pk) / 0.28)) * proneUpW;
      const driveR = smooth01((0.78 - pk) / 0.24) * (1 - smooth01((0.22 - pk) / 0.22)) * proneUpW;
      const transBell = smooth01(pk / 0.14) * (1 - smooth01((pk - 0.84) / 0.16));
      const cr = Math.cos(relLeg);
      const sr = Math.sin(relLeg);
      const gaitW = mvK * up * (1 - vs);
      // Trailing-foot heel rise and reach-driven pelvis drop so grounded feet stay planted without locking the knee
      let reqDrop = 0;
      if (gaitW > 1e-5) {
        const reachSq = LEG_REACH * LEG_REACH;
        for (let s = 0; s < 2; s++) {
          const dxw = (m.ftx[s] - ag.x) / BODY_SCALE;
          const dzw = (m.ftz[s] - ag.y) / BODY_SCALE;
          const ax0 = dxw * cy + dzw * sy;
          const az0 = -dxw * sy + dzw * cy;
          const hx = P.hip[s * 3];
          const hy = P.hip[s * 3 + 1];
          const hz = P.hip[s * 3 + 2];
          const mvDirX = sp > 0.01 ? (m.vx * cy + m.vz * sy) / sp : cr;
          const mvDirZ = sp > 0.01 ? (-m.vx * sy + m.vz * cy) / sp : sr;
          const stAlign = absLat * (1 - m.backW) * clamp(fwd + 0.5, 0, 1);
          let trX = lerp(cr, mvDirX, stAlign);
          let trZ = lerp(sr, mvDirZ, stAlign);
          const trInv = 1 / (Math.hypot(trX, trZ) || 1);
          trX *= trInv;
          trZ *= trInv;
          const trail = -((ax0 - hx) * trX + (az0 - hz) * trZ);
          // late swing counts too, so a foot that lands behind the hip (back-pedalling) arrives on its toe
          const lateStart = lerp(0.72, 0.62, m.backW);
          const late = m.fmode[s] === 1 ? smooth01((m.fsw[s] - lateStart) / (1 - lateStart)) : 0;
          const rollTgt = (m.fmode[s] === 0 ? 1 : late) * smooth01((trail - ROLL_START) / ROLL_SPAN) * ROLL_MAX * gaitW * (1 - kneel) * lerp(1, 0.80, m.backW);
          m.froll[s] += (rollTgt - m.froll[s]) * (rollTgt > m.froll[s] ? kRollUp : kFast);
          const aRoll = m.froll[s] * up * (1 - vs);
          let ax = ax0;
          let ay = ANKLE_H + m.fty[s];
          let az = az0;
          if (aRoll > 1e-5) {
            const cA = Math.cos(aRoll);
            const sA = Math.sin(aRoll);
            const du = TOE_PIVOT * (1 - cA) + ANKLE_H * sA;
            ax += cr * du;
            az += sr * du;
            ay += TOE_PIVOT * sA - ANKLE_H * (1 - cA);
          }
          // Full weight in stance; pre-ramp in late swing so touchdown does not pop the pelvis
          const gW = gaitW * (m.fmode[s] === 0 ? 1 : late);
          if (gW > 1e-5) {
            const rhSq = (ax - hx) * (ax - hx) + (az - hz) * (az - hz);
            const maxDy = Math.sqrt(Math.max(0.04, reachSq - Math.min(rhSq, reachSq - 0.04)));
            const need = (hy - ay) - maxDy;
            if (need > 0) {
              const d = need * gW;
              if (d > reqDrop) reqDrop = d;
            }
          }
        }
        if (reqDrop > PELVIS_DROP_MAX) reqDrop = PELVIS_DROP_MAX;
      } else {
        m.froll[0] *= (1 - kFast);
        m.froll[1] *= (1 - kFast);
        if (m.froll[0] < 1e-7) m.froll[0] = 0;
        if (m.froll[1] < 1e-7) m.froll[1] = 0;
      }
      m.pelDrop += (reqDrop - m.pelDrop) * (reqDrop > m.pelDrop ? kDropDn : kMed);
      if (reqDrop === 0 && m.pelDrop < 1e-7) m.pelDrop = 0;
      if (gaitW > 0.5) {
        const hardReachSq = 0.786 * 0.786;
        let hardDrop = 0;
        for (let s = 0; s < 2; s++) {
          if (m.fmode[s] !== 0) continue;
          const dxw = (m.ftx[s] - ag.x) / BODY_SCALE;
          const dzw = (m.ftz[s] - ag.y) / BODY_SCALE;
          let ax = dxw * cy + dzw * sy;
          let ay = ANKLE_H + m.fty[s];
          let az = -dxw * sy + dzw * cy;
          const aRoll = m.froll[s] * up * (1 - vs);
          if (aRoll > 1e-5) {
            const cA = Math.cos(aRoll), sA = Math.sin(aRoll);
            const du = TOE_PIVOT * (1 - cA) + ANKLE_H * sA;
            ax += cr * du; az += sr * du;
            ay += TOE_PIVOT * sA - ANKLE_H * (1 - cA);
          }
          const hx = P.hip[s * 3], hy = P.hip[s * 3 + 1], hz = P.hip[s * 3 + 2];
          const rhSq = (ax - hx) * (ax - hx) + (az - hz) * (az - hz);
          if (rhSq < hardReachSq) {
            const need = (hy - ay) - Math.sqrt(hardReachSq - rhSq);
            if (need > hardDrop) hardDrop = need;
          }
        }
        if (hardDrop > m.pelDrop) m.pelDrop = Math.min(hardDrop, PELVIS_DROP_MAX);
      }
      const pelDrop = m.pelDrop * up * (1 - vs);
      if (pelDrop > 0) {
        // solveTorso is linear in P.py with unit Y slope, so shifting the solved joints avoids re-solving frames
        P.py -= pelDrop;
        P.hip[1] -= pelDrop; P.hip[4] -= pelDrop;
        P.chest[1] -= pelDrop;
        P.shoulder[1] -= pelDrop; P.shoulder[4] -= pelDrop;
        P.neck[1] -= pelDrop;
        P.headTop -= pelDrop;
      }
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const dxw = (m.ftx[s] - ag.x) / BODY_SCALE;
        const dzw = (m.ftz[s] - ag.y) / BODY_SCALE;
        let ax = dxw * cy + dzw * sy;
        let ay = ANKLE_H + m.fty[s];
        let az = -dxw * sy + dzw * cy;
        const aRoll = m.froll[s] * up * (1 - vs);
        if (aRoll > 1e-5) {
          const cA = Math.cos(aRoll);
          const sA = Math.sin(aRoll);
          const du = TOE_PIVOT * (1 - cA) + ANKLE_H * sA;
          ax += cr * du;
          az += sr * du;
          ay += TOE_PIVOT * sA - ANKLE_H * (1 - cA);
        }
        // Pull long swing targets radially toward the hip so the knee visibly folds in mid-swing
        m.fswW[s] += ((m.fmode[s] === 1 ? 1 : 0) - m.fswW[s]) * (m.fmode[s] === 1 ? kSwingIn : kFast); // eased both ways: no step at toe-off
        if (m.fswW[s] < 1e-7) m.fswW[s] = 0;
        const swW = m.fswW[s] * gaitW;
        if (swW > 1e-4) {
          const hx = P.hip[s * 3];
          const hy = P.hip[s * 3 + 1];
          const hz = P.hip[s * 3 + 2];
          const rx = ax - hx;
          const ry = ay - hy;
          const rz = az - hz;
          const d = Math.hypot(rx, ry, rz);
          const rSw = LEG_REACH - (0.07 + 0.05 * run) * Math.sin(Math.PI * m.fsw[s]);
          if (d > rSw && d > 1e-5) {
            const sc = lerp(1, rSw / d, swW);
            ax = hx + rx * sc;
            ay = hy + ry * sc;
            az = hz + rz * sc;
          }
        }
        // toes drop while the foot is in the air (heel kick); trailing stance rolls over the toe; pivot step rolls toe; kneeling foot rests on its toes
        let tp = Math.max(clamp(m.fty[s] * 3.2, 0, 1.0), aRoll) + 0.14 * m.backW * clamp(m.fty[s] * 4, 0, 1);
        if (m.fmode[s] === 2) tp = Math.max(tp, 0.35 * Math.sin(Math.PI * m.fs0[s]));
        if (s === 0 && brake > 0.15 && m.fmode[0] === 0 && kneel < 0.5) {
          const brDig = smooth01((brake - 0.15) / 0.45) * (1 - kneel) * Math.max(0, bFwd);
          tp = lerp(tp, -0.22, brDig);
        }
        let kx = cr;
        let ky = 0.3;
        let kz = sr;
        if (s === 1 && kneelLeg > 0.001) {
          const kn = kneelLeg * (m.fmode[1] === 0 ? 1 : 0.5);
          tp = Math.max(tp, 1.15 * kn);
          ay += 0.03 * kn;
          kx = lerp(kx, 0.55, kn);
          ky = lerp(ky, -1, kn);
          kz = lerp(kz, 0.1, kn);
        }
        if (vs > 0.001) {
          // hurdle: lead leg tucked forward, trail leg folded back
          ax = lerp(ax, s ? -0.28 : 0.3, vs);
          ay = lerp(ay, P.py - (s ? 0.36 : 0.5), vs);
          az = lerp(az, s ? 0.12 : -0.12, vs);
          tp = lerp(tp, s ? 0.9 : 0.2, vs);
        }
        const ctp = Math.cos(tp);
        let tx = cr * ctp;
        let ty = -Math.sin(tp);
        let tz = sr * ctp;
        const legWDown = s ? smooth01((pk - 0.16) / 0.68) : smooth01((pk - 0.24) / 0.68);
        const legWUp = s ? smooth01((pk - 0.10) / 0.62) : smooth01((pk - 0.24) / 0.60);
        const legW = legWUp * proneUpW + legWDown * proneDownW;
        const sgn = s ? 1 : -1;
        if (legW > 0) {
          // prone: legs trail flat behind, toes out; crawl adds asymmetric heel-kick & toe-dig
          const pull = Math.max(0, s ? -scr : scr);
          const push = Math.max(0, s ? scr : -scr);
          const liftCrawl = Math.max(0, s ? -ccr : ccr);
          ax = lerp(ax, P.px - 0.75 + 0.27 * pull, legW);
          ay = lerp(ay, 0.05 + 0.065 * liftCrawl + 0.025 * pull, legW);
          az = lerp(az, sgn * (0.17 + 0.17 * pull), legW);
          tx = lerp(tx, -0.8 + 0.18 * push, legW);
          ty = lerp(ty, -0.12 - 0.42 * push + 0.22 * liftCrawl, legW);
          tz = lerp(tz, sgn * (0.58 - 0.16 * push), legW);
          kx = lerp(kx, 0.3, legW);
          ky = lerp(ky, 0.08 + 0.06 * pull, legW);
          kz = lerp(kz, sgn, legW);
        }
        // Directional athletic knee/foot clearance during prone drop & push-up (strictly 0 at pk=0 and pk=1)
        // Slight outward ankle sweep keeps foot-to-hip non-collinear with knee pole (zero 180-deg IK flip)
        const legSweep = legW * (1 - legW) * 4;
        if (legSweep > 0.001) {
          az += sgn * 0.14 * legSweep;
          kx = lerp(kx, 0.55, 0.5 * legSweep);
          ky = Math.max(ky, 0.28 * legSweep);
          kz += sgn * 0.95 * legSweep;
        }
        if (dropKneeW > 0.001) {
          kx += 0.35 * dropKneeW;
          ky += 0.25 * dropKneeW;
          kz += sgn * 0.85 * dropKneeW;
          if (s === 1) ay += 0.03 * dropKneeW;
        }
        if (!s && driveL > 0.001) {
          ax += 0.14 * driveL;
          az -= 0.08 * driveL;
          ay += 0.035 * Math.sin(Math.PI * smooth01((0.80 - pk) / 0.42)) * driveL;
          kx += 0.45 * driveL;
          ky += 0.30 * driveL;
          kz -= 0.75 * driveL;
        }
        if (s && driveR > 0.001) {
          az += 0.08 * driveR;
          ay += 0.04 * driveR;
          kx += 0.35 * driveR;
          ky += 0.35 * driveR;
          kz += 0.95 * driveR;
        }
        if (transBell > 0.001 && cK > 0.001) {
          ky += 0.20 * transBell * cK;
          kz += sgn * 0.55 * transBell * cK;
        }
        if (evSlideW > 0.001) {
          if (s === 0) {
            // Athletic knee-slide: lead leg extended low forward
            ax = lerp(ax, 0.52, evSlideW);
            ay = lerp(ay, ANKLE_H, evSlideW);
            az = lerp(az, -0.10, evSlideW);
            tp = lerp(tp, -0.16, evSlideW);
          } else {
            // Trailing knee tucked tight beneath pelvis
            ax = lerp(ax, -0.18, evSlideW);
            ay = lerp(ay, 0.075, evSlideW);
            az = lerp(az, 0.17, evSlideW);
            tp = lerp(tp, 1.05, evSlideW);
            kx = lerp(kx, 0.20, evSlideW);
            ky = lerp(ky, -0.82, evSlideW);
            kz = lerp(kz, 0.25, evSlideW);
          }
        }
        if (evCrollW > 0.001) {
          // Tuck knees tight toward chest during forward combat roll
          ax = lerp(ax, s ? -0.06 : 0.06, evCrollW);
          ay = lerp(ay, 0.14, evCrollW);
          az = lerp(az, sgn * 0.14, evCrollW);
          tp = lerp(tp, 0.65, evCrollW);
        }
        F[o] = ax; F[o + 1] = ay; F[o + 2] = az;
        F[o + 3] = tx; F[o + 4] = ty; F[o + 5] = tz;
        F[o + 6] = kx; F[o + 7] = ky; F[o + 8] = kz;
      }

      // ---- pivot-about-handle shield transform (computed BEFORE weapon & hand IK so left hand locks at 0 m!)
      const sk = smooth01(m.shieldK);
      rig.shieldGroup.visible = m.shieldK > 0.05 || shieldUp;
      let shHx = 0;
      let shHy = 0;
      let shHz = 0;
      if (rig.shieldGroup.visible) {
        shHx = lerp(P.px + 0.22, P.px + 0.50, sk) - 0.05 * sf - 0.09 * shPeek;
        shHy = lerp(P.py + 0.18, P.py + 0.28, sk) + shBobY;
        shHz = lerp(P.pz - 0.34, P.pz - 0.063, sk) + shSwayZ - 0.14 * shPeek;
        _shEul.set(
          0.05 * shAdv * sg,
          Math.min(1.15, lerp(0.95, 0, sk) + 0.72 * shPeek) + clamp(slz, -1, 1) * 0.16 * sf,
          lerp(-0.18, 0, sk) + 0.10 * sf - 0.10 * shPeek + 0.03 * shAdv * Math.cos(2 * gp),
        );
        rig.shieldGroup.scale.setScalar(SH_SCALE);
        rig.shieldGroup.quaternion.setFromEuler(_shEul);
        _shOff.set(SH_HX, SH_HY, SH_HZ).multiplyScalar(SH_SCALE).applyQuaternion(rig.shieldGroup.quaternion);
        rig.shieldGroup.position.set(shHx - _shOff.x, shHy - _shOff.y, shHz - _shOff.z);
      }

      // ---- weapon: blend of the aimed, sprint (high port), shield (outboard-right), prone, sling, throw, draw & slash holds
      const S = P.shoulder;
      const C = P.chest;
      const wSpr = slashW > 0 ? spr * (1 - m.shieldK) * (1 - slashW) : spr * (1 - m.shieldK);
      const aimBob = 0.012 * (1 - 0.65 * cK) * mvK * Math.sin(2 * gp + 0.6) + 0.005 * breath;
      let gx = S[3] + 0.285;
      let gy = S[4] - 0.052 + aimBob - 0.045 * lk;
      let gz = S[5] - 0.050;
      let wYaw = 0.012 * Math.sin(tNow * 1.3 + aid * 2.1) * (1 - mvK);
      let wPitch = 0.01 * breath;
      let wRoll = 0;
      const roleWeapW = (m.pistolK > 0 || m.knifeK > 0 || slashW > 0)
        ? roleW * (1 - m.reloadK) * (1 - m.pistolK) * (1 - m.knifeK) * (1 - slashW)
        : roleW * (1 - m.reloadK);
      if (roleWeapW > 0.001) {
        gx += ROLE_WEAP_X[role] * roleWeapW;
        gy += (ROLE_WEAP_Y[role] + (idHash(aid, 5) - 0.5) * 0.012) * roleWeapW;
        wPitch += ROLE_WEAP_PITCH[role] * roleWeapW;
        wRoll += ROLE_WEAP_ROLL[role] * roleWeapW;
      }
      if (ikB > 0) {
        gy += _idle[12] * ikB;
        gz += _idle[13] * ikB;
        wYaw += _idle[9] * ikB;
        wPitch += _idle[10] * ikB;
        wRoll += _idle[11] * ikB;
      }
      const pistolW = m.pistolK * up * (1 - wSpr) * (1 - wSh);
      if (pistolW > 0.001) {
        gx += 0.095 * pistolW;
        gy += 0.022 * pistolW;
        gz = lerp(gz, C[2] + 0.030, pistolW);
      }
      if (wSpr > 0.001) {
        gx = lerp(gx, C[0] + 0.17 + 0.03 * sg, wSpr);
        gy = lerp(gy, C[1] + 0.1 + 0.03 * Math.sin(2 * gp), wSpr);
        gz = lerp(gz, C[2] + 0.13, wSpr);
        wYaw = lerp(wYaw, -0.95 + 0.08 * sg, wSpr);
        wPitch = lerp(wPitch, 0.4, wSpr);
      }
      const wShGun = wSh * (1 - 0.88 * shPeek);
      if (wShGun > 0.001) {
        const zSwayPad = Math.max(0, shSwayZ);
        if (wIdx === 3) {
          gx = lerp(gx, C[0] + 0.22, wShGun);
          gy = lerp(gy, C[1] + 0.14, wShGun);
          gz = lerp(gz, C[2] + 0.575 + zSwayPad, wShGun);
          wYaw = lerp(wYaw, 0.02, wShGun);
          wPitch = lerp(wPitch, -0.08, wShGun);
        } else {
          // Exact gy & wPitch preserve speed-0 _MAIN_STANDING_GAIT.shield muz_y while clearing CT/T shield wings outboard
          gx = lerp(gx, C[0] + 0.16, wShGun);
          gy = lerp(gy, C[1] + 0.03, wShGun);
          gz = lerp(gz, C[2] + 0.60 + zSwayPad, wShGun);
          wYaw = lerp(wYaw, 0.03, wShGun);
          wPitch = lerp(wPitch, -0.35, wShGun);
        }
      }
      if (shPeek > 0.001) {
        gx += 0.14 * shPeek;
        gy += 0.05 * shPeek;
        gz += 0.24 * shPeek;
        wYaw -= 0.05 * shPeek;
        wRoll -= 0.14 * shPeek;
      }
      const peWDown = smooth01((pk - 0.10) / 0.84);
      const peWUp = 1 - smooth01((0.92 - pk) / 0.72);
      const peW = peWUp * proneUpW + peWDown * proneDownW;
      if (peW > 0.001) {
        gx = lerp(gx, S[3] + 0.285 + 0.03 * scr - 0.035 * prKick, peW);
        gy = lerp(gy, S[4] - 0.052 + 0.003 * breath * prIdle + 0.014 * Math.abs(ccr) + 0.024 * prKick, peW);
        gz = lerp(gz, S[5] - 0.050 + 0.025 * ccr, peW);
        wYaw = lerp(wYaw, 0.06 * scr, peW);
        wPitch = lerp(wPitch, 0.055 * prKick + 0.07 * prDs + 0.03 * ccr, peW);
        wRoll = lerp(wRoll, -0.08 * ccr + 0.06 * prKick, peW);
      }
      if (downDip > 0.001) {
        gy -= 0.045 * downDip;
        wPitch -= 0.06 * downDip;
      }
      if (downBraceW > 0.001) {
        gy += 0.045 * downBraceW;
        gz += 0.055 * downBraceW;
        wPitch += 0.18 * downBraceW;
        wRoll += 0.28 * downBraceW;
      }
      if (upBraceW > 0.001) {
        gx -= 0.06 * upBraceW;
        gy += 0.055 * upBraceW;
        gz += 0.065 * upBraceW;
        wPitch += 0.22 * upBraceW;
        wRoll += 0.34 * upBraceW;
      }
      // Knife ready stance (low-forward right hand, blade flat facing up toward overhead camera)
      const knifeW = m.knifeK * (1 - wSh) * (1 - wk) * (1 - tk);
      if (knifeW > 0.001) {
        const kUp = knifeW * up;
        if (kUp > 0.001) {
          gx = lerp(gx, C[0] + lerp(0.24, 0.18 + 0.06 * sg, wSpr), kUp);
          gy = lerp(gy, C[1] + lerp(0.04, 0.02, wSpr), kUp);
          gz = lerp(gz, C[2] + lerp(0.21, 0.24, wSpr), kUp);
        }
        wYaw = lerp(wYaw, lerp(-0.22, -0.15, wSpr), knifeW);
        wPitch = lerp(wPitch, lerp(0.12, -0.10, wSpr), knifeW);
        wRoll = lerp(wRoll, 1.35, knifeW);
      }
      // Aim-sweep, acceleration/braking & lateral cut-turn weapon inertia
      const inertK = up * (1 - m.reloadK) * (1 - wk) * (1 - tk);
      if (inertK > 0.001) {
        const brInert = brake * inertK * (1 - wSh);
        wYaw -= clamp(m.turnRate * 0.028, -0.18, 0.18) * inertK + 0.06 * bFwd * brInert;
        wPitch -= 0.11 * bFwd * brInert;
        wRoll += (clamp(m.turnRate * 0.032, -0.2, 0.2) + 0.14 * aLat) * inertK + (0.09 * bFwd - 0.14 * bLat) * brInert;
        gx += -0.032 * aFwd * inertK + 0.058 * bFwd * brInert;
        gy -= 0.048 * brInert;
        gz -= (clamp(m.turnRate * 0.008, -0.04, 0.04) + 0.028 * aLat) * inertK;
      }
      // Multi-phase tactical reload weapon tilt (synced to spent-mag release, seat-tap & bolt/slide rack)
      if (rk > 0.001) {
        if (wIdx === 0) {
          const portK = rk * (1 - smooth01((reloadProg - 0.78) / 0.12));
          wRoll += 0.72 * portK + 0.22 * (rk - portK);
          wPitch += 0.52 * portK + 0.28 * (rk - portK);
          wYaw += 0.16 * rk;
          gx -= 0.05 * rk;
          gy -= 0.03 * rk;
        } else {
          const endFade = reloading ? (1 - smooth01((reloadProg - 0.92) / 0.08)) : 0;
          const baseRoll = wIdx === 3 ? 0.62 : 0.48;
          const rackRoll = wIdx === 2 ? 0.30 : (wIdx === 1 ? 0.24 : 0.18);
          const rackBack = wIdx === 2 ? 0.038 : 0.025;
          wPitch += (0.34 * endFade + 0.11 * rTap - 0.08 * rRack) * rk;
          wYaw += 0.22 * endFade * rk;
          wRoll += (baseRoll * endFade + 0.09 * rStrip - rackRoll * rRack) * rk;
          gx -= (0.06 * endFade + rackBack * rRack) * rk;
          gy += (-0.015 * endFade - 0.018 * rStrip + 0.042 * rTap) * rk;
        }
      }
      // blind: slack one-handed low-right rifle hang; recoil: kick back and up + burst climb + DMR cheek re-weld + SG pump cant; strafe counter-roll; helmet-dink jolt; suppression & cover rifle tuck
      wPitch += -0.62 * m.blindK - 0.20 * bSnap + 0.10 * _blReact.tremor * blindGate + kick * (RECOIL_PITCH[m.recoilW] ?? 0.11) + burstClimb + 0.085 * ds + 0.14 * dWhip;
      wYaw += 0.11 * dd * dWhip + 0.14 * _blReact.sway * blindGate;
      wRoll += -0.14 * pump - 0.11 * strafe * (1 - rk) * (1 - wk) * (1 - tk) + 0.22 * dd * dWhip;
      if (kick > 0) wRoll += (m.recoilW === 3 ? 0.09 : 0.05) * kick * (1 - pe);
      if (burstClimb > 0) wRoll += ((m.burstN & 1) ? 1 : -1) * 0.025 * m.burstK;
      if (dWhip > 0.001) {
        gx -= 0.03 * dWhip;
        gy += 0.025 * dWhip;
      }
      if (spW > 0.001) {
        gx -= 0.035 * spW;
        gy -= 0.02 * spW;
      }
      if (covW > 0.001) {
        gx -= 0.03 * covW;
        wRoll += 0.08 * covW;
      }
      if (bk > 0.001 || bSnap > 0.001) {
        wRoll += 0.34 * bk + 0.14 * bSnap + 0.08 * _blReact.tremor * blindGate;
        gz += 0.11 * bk + 0.05 * bSnap;
        gy -= 0.04 * bk + 0.03 * bSnap;
      }
      // Low-profile crouch-sneak CQB weapon tuck & counter-roll stabilization
      const sneakW = sneak * (1 - wSh) * (1 - wSpr) * (1 - rk) * (1 - wk) * (1 - tk);
      if (sneakW > 0.001) {
        gx -= 0.022 * sneakW;
        gy += 0.018 * sneakW;
        wPitch += 0.035 * sneakW;
        wRoll -= 0.055 * sneakW * sg;
      }
      // Expressive CQB corner-lean cant & cheek-weld shift (compensates S[4] height roll on left vs right)
      if (absLe > 0.001) {
        wRoll += 0.50 * lePos - 0.58 * leNeg;
        gz += 0.032 * lePos - 0.075 * leNeg;
        gx += 0.015 * lePos + 0.018 * leNeg;
        gy += 0.018 * lePos - 0.045 * leNeg;
        wYaw += 0.025 * le;
      }
      // Field-medic buddy-heal low-right rifle sling
      if (hk > 0.001) {
        gy += medicBraceY * hk;
        gz += 0.14 * hk;
        wPitch -= 0.40 * hk;
        wYaw += 0.25 * hk;
      }
      // Plant / defuse floor-safe weapon sling tucked snug against right flank/thigh (clears knee & floor)
      if (wk > 0.001) {
        const slingY = Math.max(0.28, P.py + 0.16);
        const maxDownPitch = -Math.asin(clamp((slingY - 0.09) / Math.max(0.25, WEAPON_MUZZLE[dispW] * WEAPON_SCALE), 0.18, 0.85));
        gx = lerp(gx, P.px + 0.04, wk);
        gy = lerp(gy, slingY, wk);
        gz = lerp(gz, P.pz + 0.16, wk);
        wYaw = lerp(wYaw, 0.32, wk);
        wPitch = lerp(wPitch, Math.max(-0.68, maxDownPitch * 0.88), wk);
        wRoll = lerp(wRoll, 0.18, wk);
      }
      if (evSlideW > 0.001) {
        const relSlide = wrapPi(m.evDir - m.torsoYaw);
        wPitch -= 0.38 * evSlideW * Math.cos(relSlide);
        wRoll += 0.38 * evSlideW * Math.sin(relSlide);
        gy -= 0.05 * evSlideW;
      }
      // Throw low-ready weapon hold cradled tightly across left chest (reachable by support arm for DMR too)
      if (tk > 0.001) {
        gx = lerp(gx, C[0] + 0.12, tk);
        gy = lerp(gy, C[1] + 0.01, tk);
        gz = lerp(gz, C[2] - 0.10, tk);
        wPitch = lerp(wPitch, -0.42, tk);
        wYaw = lerp(wYaw, -0.34, tk);
        wRoll = lerp(wRoll, -0.26, tk);
      }
      if (evProllW > 0.001 || evCrollW > 0.001) {
        const tuckW = Math.max(evProllW, evCrollW);
        gx = lerp(gx, C[0] + 0.14, tuckW * 0.65);
        gy = lerp(gy, C[1] + 0.02, tuckW * 0.65);
        gz = lerp(gz, C[2] + 0.02, tuckW * 0.80);
        // Tuck long barrel snugly across chest parallel to roll axis so operator rolls tightly on floor
        if (evCrollW > 0.001 && wIdx < 3) {
          wYaw = lerp(wYaw, 1.48, evCrollW * 0.92);
          wPitch = lerp(wPitch, 0.22, evCrollW * 0.70);
        }
      }
      // Per-weapon draw arcs: pistol right-hip holster pull, knife cross-chest sheath, rifle low-ready bring-up
      const drawW = m.drawK * (1 - wk) * (1 - tk) * (1 - slashW) * (1 - wSh);
      if (drawW > 0.001) {
        if (wIdx === 3) {
          gx -= 0.06 * drawW;
          gy -= lerp(0.24, 0.06, pe) * drawW;
          gz += 0.14 * drawW;
          wPitch -= 0.85 * drawW;
          wYaw += 0.30 * drawW;
        } else if (wIdx === 4) {
          gx -= 0.08 * drawW;
          gy -= lerp(0.14, 0.05, pe) * drawW;
          gz -= 0.10 * drawW;
          wPitch -= 0.55 * drawW;
          wYaw -= 0.65 * drawW;
          wRoll += 0.45 * drawW;
        } else {
          gy -= lerp(0.14, 0.06, pe) * drawW;
          wPitch -= 0.75 * drawW;
        }
      }
      // Differentiated combat flinch weapon disruption (knock off-axis on armor break / shield shatter, dip on heavy flesh)
      const wFlGate = (1 - wk) * (1 - tk) * (1 - slashW) * (1 - 0.65 * pe);
      if (wFlGate > 0.001 && (flWP !== 0 || flWR !== 0 || flWX !== 0 || flWY !== 0)) {
        wPitch += flWP * wFlGate;
        wRoll += flWR * wFlGate;
        gx += flWX * wFlGate;
        gy += flWY * wFlGate;
      }
      // Melee slash arc: 3/4 canted high-right chamber -> diagonal cleave to low-left -> recovery
      if (slashW > 0.001) {
        const su = m.slashU;
        let sfx;
        let sfy;
        let sfz;
        let sYaw;
        let sPitch;
        let sRoll;
        if (su < 0.16) {
          const u = smooth01(su / 0.16);
          sfx = lerp(0.18, 0.06, u);
          sfy = lerp(0.12, 0.34, u);
          sfz = lerp(0.22, 0.38, u);
          sYaw = lerp(0.24, 0.82, u);
          sPitch = lerp(0.10, 0.44, u);
          sRoll = lerp(0.76, 0.72, u);
        } else if (su < 0.66) {
          const u = smooth01((su - 0.16) / 0.50);
          const arc = Math.sin(u * Math.PI);
          sfx = lerp(0.06, 0.24, u) + 0.20 * arc;
          sfy = lerp(0.34, 0.04, u) + 0.03 * arc;
          sfz = lerp(0.38, -0.18, u);
          sYaw = lerp(0.82, -1.48, u);
          sPitch = lerp(0.44, -0.44, u);
          sRoll = lerp(0.72, 0.82, u) + 0.05 * arc;
        } else {
          const u = smooth01((su - 0.66) / 0.34);
          sfx = lerp(0.24, 0.22, u);
          sfy = lerp(0.04, 0.10, u);
          sfz = lerp(-0.18, 0.12, u);
          sYaw = lerp(-1.48, -0.22, u);
          sPitch = lerp(-0.44, 0.08, u);
          sRoll = lerp(0.82, 0.76, u);
        }
        const stx = pe > 0.001 ? lerp(C[0] + sfx, PRONE_X + 0.58 + sfx * 0.55, pe) : C[0] + sfx;
        const sty = pe > 0.001 ? lerp(C[1] + sfy, 0.22 + sfy * 0.28, pe) : C[1] + sfy;
        const stz = pe > 0.001 ? lerp(C[2] + sfz, sfz * 0.72, pe) : C[2] + sfz;
        const sPitchEff = pe > 0.001 ? sPitch * lerp(1, 0.45, pe) : sPitch;
        gx = lerp(gx, stx, slashW);
        gy = lerp(gy, sty, slashW);
        gz = lerp(gz, stz, slashW);
        wYaw = lerp(wYaw, sYaw, slashW);
        wPitch = lerp(wPitch, sPitchEff, slashW);
        wRoll = lerp(wRoll, sRoll, slashW);
      }
      wPitch = clamp(wPitch, -1.35, 1.35);
      const cwp = Math.cos(wPitch);
      const swp = Math.sin(wPitch);
      const cwy = Math.cos(wYaw);
      const swy = Math.sin(wYaw);
      const fx = cwp * cwy;
      const fy = swp;
      const fz = cwp * swy;
      // up = pitched up vector rolled about the barrel (roll > 0 cants the top to the right)
      const u0x = -swp * cwy;
      const u0y = cwp;
      const u0z = -swp * swy;
      const crw = Math.cos(wRoll);
      const srw = Math.sin(wRoll);
      const ux = u0x * crw + (fy * u0z - fz * u0y) * srw;
      const uy = u0y * crw + (fz * u0x - fx * u0z) * srw;
      const uz = u0z * crw + (fx * u0y - fy * u0x) * srw;
      const kickBack = kick * (RECOIL_KICK[m.recoilW] ?? 0.07);
      gx -= fx * kickBack;
      gy -= fy * kickBack;
      gz -= fz * kickBack;
      setBoneXY(rig.weapon, gx, gy, gz, fx, fy, fz, ux, uy, uz);

      // ---- hands follow the weapon / reload / shield / blind / throw / plant-defuse work
      const H = P.hand;
      const ws = WEAPON_SCALE;
      // trigger hand on the grip (or centered on handle for knife / slash)
      let rx = gx - ux * 0.05 * ws;
      let ry = gy - uy * 0.05 * ws;
      let rz = gz - uz * 0.05 * ws;
      if (m.knifeK > 0.001 || slashW > 0.001) {
        const nk = clamp(m.knifeK + slashW, 0, 1);
        rx = lerp(rx, gx, nk);
        ry = lerp(ry, gy, nk);
        rz = lerp(rz, gz, nk);
      }
      // support hand under the barrel (+ SG post-shot pump-action forend rack, or two-hand pistol wrap)
      const sup = WEAPON_SUPPORT[wIdx] * ws;
      let lx = gx + fx * sup - ux * 0.015 * ws;
      let ly = gy + fy * sup - uy * 0.015 * ws;
      let lz = gz + fz * sup - uz * 0.015 * ws;
      const rwx = fy * uz - fz * uy;
      const rwy = fz * ux - fx * uz;
      const rwz = fx * uy - fy * ux;
      if (m.pistolK > 0.001) {
        const plx = rx + fx * 0.025 * ws - rwx * 0.024 * ws;
        const ply = ry + fy * 0.025 * ws - rwy * 0.024 * ws;
        const plz = rz + fz * 0.025 * ws - rwz * 0.024 * ws;
        lx = lerp(lx, plx, m.pistolK);
        ly = lerp(ly, ply, m.pistolK);
        lz = lerp(lz, plz, m.pistolK);
      }
      // Sliding-along-barrel + soft-sphere left-hand IK reach clamp (applied BEFORE reload so exit/cancel is pop-free)
      if (wIdx < 4) {
        const wdx = lx - S[0];
        const wdy = ly - S[1];
        const wdz = lz - S[2];
        const d2 = wdx * wdx + wdy * wdy + wdz * wdz;
        if (d2 > ARM_IK_MAX * ARM_IK_MAX) {
          const b = wdx * fx + wdy * fy + wdz * fz;
          const disc = b * b - (d2 - ARM_IK_MAX * ARM_IK_MAX);
          const tHit = disc >= 0 ? b - Math.sqrt(disc) : b;
          const minSup = (wIdx === 3 ? -0.02 : wIdx === 0 ? 0.21 : 0.14) * ws;
          const curSup = (lx - gx) * fx + (ly - gy) * fy + (lz - gz) * fz;
          const tBack = Math.min(Math.max(tHit, 0), Math.max(0, curSup - minSup));
          lx -= fx * tBack;
          ly -= fy * tBack;
          lz -= fz * tBack;
          const rx2 = lx - S[0];
          const ry2 = ly - S[1];
          const rz2 = lz - S[2];
          const rd = Math.hypot(rx2, ry2, rz2);
          if (rd > ARM_IK_MAX) {
            const sc = ARM_IK_MAX / rd;
            lx = S[0] + rx2 * sc;
            ly = S[1] + ry2 * sc;
            lz = S[2] + rz2 * sc;
          }
        }
      }
      let sgRack = (wIdx === 0 && pump > 0.001) ? 0.027 * pump : 0;
      let magTx = 0;
      let magTy = 0;
      let magTz = 0;
      let magHasHand = false;
      if (rk > 0.001) {
        if (wIdx === 0) {
          // SG: 4 shell-loading shuttles (0..0.80) into underside gate, smooth blend to forend (0.80..0.86), then pump rack (0.86..0.97)
          if (reloadProg < 0.8) {
            const shU = (reloadProg / 0.8) * 4;
            const ph = shU - Math.floor(shU);
            const shK = smooth01(ph < 0.45 ? ph / 0.45 : 1 - (ph - 0.45) / 0.55);
            const gateX = gx + fx * 0.1 * ws - ux * 0.07 * ws;
            const gateY = gy + fy * 0.1 * ws - uy * 0.07 * ws;
            const gateZ = gz + fz * 0.1 * ws - uz * 0.07 * ws;
            const tx = lerp(gateX, C[0] + 0.2, shK);
            const ty = lerp(gateY, C[1] + 0.19, shK);
            const tz = lerp(gateZ, C[2], shK);
            const blend = rk * smooth01(reloadProg / 0.06);
            lx = lerp(lx, tx, blend);
            ly = lerp(ly, ty, blend);
            lz = lerp(lz, tz, blend);
          } else if (reloadProg < 0.86) {
            const gateX = gx + fx * 0.1 * ws - ux * 0.07 * ws;
            const gateY = gy + fy * 0.1 * ws - uy * 0.07 * ws;
            const gateZ = gz + fz * 0.1 * ws - uz * 0.07 * ws;
            const bOut = smooth01((reloadProg - 0.80) / 0.06);
            const blend = rk * (1 - bOut);
            lx = lerp(lx, gateX, blend);
            ly = lerp(ly, gateY, blend);
            lz = lerp(lz, gateZ, blend);
          } else if (reloadProg < 0.97) {
            const rlPump = Math.sin(((reloadProg - 0.86) / 0.11) * Math.PI);
            sgRack = Math.max(sgRack, 0.027 * rlPump * rk);
          }
        } else {
          // AR/DMR/Pistol: P1 strip mag (0..0.28), P2 hip pouch -> magwell + seat-tap (0.28..0.72), P3 rack handle/slide (0.72..0.94), return (0.94..1.0)
          const isAK = wIdx === 1 && team === 0;
          const isSVD = wIdx === 2 && team === 0;
          const magFwd = wIdx === 3 ? -0.02 : (isAK ? 0.222 : (isSVD ? 0.177 : (wIdx === 1 ? 0.194 : 0.160)));
          const magY = wIdx === 3 ? (team === 0 ? -0.092 : -0.098) : (isAK ? -0.220 : (isSVD ? -0.104 : (wIdx === 1 ? -0.212 : -0.122)));
          const mx = gx + fx * magFwd * ws + ux * magY * ws;
          const my = gy + fy * magFwd * ws + uy * magY * ws;
          const mz = gz + fz * magFwd * ws + uz * magY * ws;
          const stripBack = wIdx === 3 ? 0.028 : 0;
          const stripX = mx - fx * stripBack * ws - ux * 0.18 * ws;
          const stripY = my - fy * stripBack * ws - uy * 0.18 * ws;
          const stripZ = mz - fz * stripBack * ws - uz * 0.18 * ws;
          const hpx = P.px - 0.04;
          const hpy = P.py + 0.04;
          const hpz = P.pz - 0.21;
          let tx = lx;
          let ty = ly;
          let tz = lz;
          let blend = rk;
          if (reloadProg < 0.28) {
            const uIn = smooth01(reloadProg / 0.12);
            const uOut = smooth01((reloadProg - 0.12) / 0.16);
            tx = lerp(mx, stripX, uOut);
            ty = lerp(my, stripY, uOut);
            tz = lerp(mz, stripZ, uOut);
            blend = rk * uIn;
          } else if (reloadProg < 0.46) {
            const u = smooth01((reloadProg - 0.28) / 0.18);
            tx = lerp(stripX, hpx, u);
            ty = lerp(stripY, hpy, u);
            tz = lerp(stripZ, hpz, u);
          } else if (reloadProg < 0.64) {
            const u = smooth01((reloadProg - 0.46) / 0.18);
            const seatW = -0.04 * ws;
            tx = lerp(hpx, mx + ux * seatW, u);
            ty = lerp(hpy, my + uy * seatW, u);
            tz = lerp(hpz, mz + uz * seatW, u);
          } else if (reloadProg < 0.72) {
            const uTap = smooth01((reloadProg - 0.64) / 0.04);
            const tapW = -0.04 * (1 - uTap) * ws;
            tx = mx + ux * tapW;
            ty = my + uy * tapW;
            tz = mz + uz * tapW;
          } else if (reloadProg < 0.94) {
            const chFwd = isAK ? 0.145 : (isSVD ? 0.115 : (wIdx === 1 ? -0.066 : (wIdx === 3 ? 0.012 : 0.024)));
            const chUp = isAK ? 0.068 : (isSVD ? 0.068 : (wIdx === 1 ? 0.096 : (wIdx === 3 ? 0.056 : 0.068)));
            const chZ = isAK ? 0.054 : (isSVD ? 0.063 : (wIdx === 1 ? -0.036 : (wIdx === 3 ? -0.024 : 0.096)));
            const chStroke = isAK ? 0.095 : (wIdx === 2 ? 0.085 : (wIdx === 3 ? 0.068 : 0.085));
            const chX = gx + fx * chFwd * ws + ux * chUp * ws + rwx * chZ * ws;
            const chY = gy + fy * chFwd * ws + uy * chUp * ws + rwy * chZ * ws;
            const chZpos = gz + fz * chFwd * ws + uz * chUp * ws + rwz * chZ * ws;
            if (reloadProg < 0.79) {
              const u = smooth01((reloadProg - 0.72) / 0.07);
              tx = lerp(mx, chX, u);
              ty = lerp(my, chY, u);
              tz = lerp(mz, chZpos, u);
            } else {
              const rawU = (reloadProg - 0.79) / 0.15;
              const pull = wIdx === 3
                ? (rawU < 0.38 ? smooth01(rawU / 0.38) : (rawU < 0.78 ? 1.0 : 1 - smooth01((rawU - 0.78) / 0.22)))
                : Math.sin(rawU * Math.PI);
              tx = chX - fx * chStroke * ws * pull;
              ty = chY - fy * chStroke * ws * pull;
              tz = chZpos - fz * chStroke * ws * pull;
            }
          } else {
            const chFwd = isAK ? 0.145 : (isSVD ? 0.115 : (wIdx === 1 ? -0.066 : (wIdx === 3 ? 0.012 : 0.024)));
            const chUp = isAK ? 0.068 : (isSVD ? 0.068 : (wIdx === 1 ? 0.096 : (wIdx === 3 ? 0.056 : 0.068)));
            const chZ = isAK ? 0.054 : (isSVD ? 0.063 : (wIdx === 1 ? -0.036 : (wIdx === 3 ? -0.024 : 0.096)));
            const chX = gx + fx * chFwd * ws + ux * chUp * ws + rwx * chZ * ws;
            const chY = gy + fy * chFwd * ws + uy * chUp * ws + rwy * chZ * ws;
            const chZpos = gz + fz * chFwd * ws + uz * chUp * ws + rwz * chZ * ws;
            const u = smooth01((reloadProg - 0.94) / 0.06);
            tx = lerp(chX, lx, u);
            ty = lerp(chY, ly, u);
            tz = lerp(chZpos, lz, u);
          }
          magTx = tx;
          magTy = ty;
          magTz = tz;
          magHasHand = true;
          lx = lerp(lx, tx, blend);
          ly = lerp(ly, ty, blend);
          lz = lerp(lz, tz, blend);
        }
      }
      if (wIdx === 0 && sgRack > 0.0001) {
        lx -= fx * (sgRack * ws);
        ly -= fy * (sgRack * ws);
        lz -= fz * (sgRack * ws);
        const rdx = lx - S[0];
        const rdy = ly - S[1];
        const rdz = lz - S[2];
        const rd = Math.hypot(rdx, rdy, rdz);
        if (rd > ARM_IK_MAX) {
          const sc = ARM_IK_MAX / rd;
          lx = S[0] + rdx * sc;
          ly = S[1] + rdy * sc;
          lz = S[2] + rdz * sc;
        }
      }
      // Hoist shield-handle lock weight above magReloading so shield-lower disables ghost mag drops
      const wShHand = rig.shieldGroup.visible ? up * (1 - flFlingW) : 0;
      // Detached reload magazine & sliding SG pump forend choreography (zero double-mag, synced to spentMagInst drop)
      {
        const hasMag = dispW === 0 || dispW === 1 || dispW === 2 || dispW === 3;
        const magReloading = (dispW === 1 || dispW === 2 || dispW === 3) && dispW === wIdx && rk > 0.05 && !shieldUp && wShHand < 0.05 && meleeAnim === 0 && !ag.downed;
        if (!magReloading) {
          const magEmpty = m.magOut && (dispW === 1 || dispW === 2 || dispW === 3) && dispW === wIdx && !ag.downed;
          rig.magMesh.visible = hasMag && !magEmpty;
          rig.magMesh.position.set(dispW === 0 ? -sgRack : 0, 0, 0);
          rig.magMesh.quaternion.identity();
          rig.magMesh.rotation.set(0, 0, 0);
        } else if (reloadProg < 0.12) {
          rig.magMesh.visible = true;
          rig.magMesh.position.set(0, 0, 0);
          rig.magMesh.rotation.set(0, 0, 0);
        } else if (reloadProg < 0.28) {
          const uOut = smooth01((reloadProg - 0.12) / 0.16);
          const magRz = dispW === 1 && team === 0 ? 0.22 * uOut : 0;
          let ox = dispW === 3 ? -0.028 * uOut : 0;
          let oy = -0.18 * uOut;
          if (magRz !== 0) {
            const cs = Math.cos(magRz);
            const sn = Math.sin(magRz);
            ox += 0.222 - (0.222 * cs - (-0.220) * sn);
            oy += -0.220 - (0.222 * sn + (-0.220) * cs);
          }
          rig.magMesh.visible = true;
          rig.magMesh.position.set(ox, oy, 0);
          rig.magMesh.rotation.set(0, 0, magRz);
        } else if (reloadProg < 0.46) {
          rig.magMesh.visible = false;
          rig.magMesh.position.set(0, 0, 0);
          rig.magMesh.rotation.set(0, 0, 0);
        } else if (reloadProg < 0.64) {
          const u = smooth01((reloadProg - 0.46) / 0.18);
          const magLocX = dispW === 3 ? -0.020 : (dispW === 1 && team === 0 ? 0.222 : (dispW === 2 && team === 0 ? 0.177 : (dispW === 1 ? 0.194 : 0.160)));
          const magLocY = dispW === 3 ? (team === 0 ? -0.092 : -0.098) : (dispW === 1 && team === 0 ? -0.220 : (dispW === 2 && team === 0 ? -0.104 : (dispW === 1 ? -0.212 : -0.122)));
          const magRz = dispW === 1 && team === 0 ? 0.22 * (1 - smooth01((u - 0.35) / 0.65)) : 0;
          let pivDx = 0;
          let pivDy = 0;
          if (magRz !== 0) {
            const cs = Math.cos(magRz);
            const sn = Math.sin(magRz);
            pivDx = magLocX - (magLocX * cs - magLocY * sn);
            pivDy = magLocY - (magLocX * sn + magLocY * cs);
          }
          if (magHasHand) {
            _vMag.set(magTx - gx, magTy - gy, magTz - gz).applyQuaternion(_qMagInv.copy(rig.weapon.quaternion).invert()).multiplyScalar(1 / ws);
            rig.magMesh.position.set(
              (_vMag.x - magLocX) + pivDx,
              (_vMag.y - magLocY) + pivDy,
              _vMag.z,
            );
          } else {
            rig.magMesh.position.set(pivDx, -0.18 * (1 - u) - 0.04 * u + pivDy, 0);
          }
          rig.magMesh.rotation.set(0, 0, magRz);
          rig.magMesh.visible = true;
        } else if (reloadProg < 0.72) {
          const uTap = smooth01((reloadProg - 0.64) / 0.04);
          rig.magMesh.visible = true;
          rig.magMesh.position.set(0, -0.04 * (1 - uTap), 0);
          rig.magMesh.rotation.set(0, 0, 0);
        } else {
          rig.magMesh.visible = true;
          rig.magMesh.position.set(0, 0, 0);
          rig.magMesh.rotation.set(0, 0, 0);
        }
        // Synchronized AK-74M bolt/charging-handle (reload pull [0.79, 0.94) + firing blowback)
        // and Glock 19 / Makarov PM slide (lock-open [0.12, 0.79), slingshot [0.79, 0.94), firing blowback)
        if (rig.boltMesh.visible) {
          if (team === 0 && dispW === 1) {
            const akReload = (dispW === wIdx && rk > 0.05 && !shieldUp && wShHand < 0.05 && meleeAnim === 0 && !ag.downed && reloadProg >= 0.79 && reloadProg < 0.94)
              ? Math.sin(((reloadProg - 0.79) / 0.15) * Math.PI) * rk : 0;
            const akU = clamp(m.recoilT / 0.095, 0, 1);
            const akShot = (m.recoilW === 1 && m.recoilT >= 0 && m.recoilT < 0.095 && !ag.downed)
              ? (akU < 0.25 ? akU / 0.25 : 1 - smooth01((akU - 0.25) / 0.75)) * clamp(m.recoilAmp / 0.42, 0.4, 1.0) : 0;
            rig.boltMesh.position.set(-0.095 * Math.max(akReload, akShot), 0, 0);
          } else if (dispW === 3) {
            let slReload = 0;
            if (dispW === wIdx && rk > 0.05 && !shieldUp && wShHand < 0.05 && meleeAnim === 0 && !ag.downed) {
              if (reloadProg >= 0.12 && reloadProg < 0.79) {
                slReload = 0.048 * rk;
              } else if (reloadProg >= 0.79 && reloadProg < 0.94) {
                const rawU = (reloadProg - 0.79) / 0.15;
                const pull = rawU < 0.38 ? smooth01(rawU / 0.38) : (rawU < 0.78 ? 1.0 : 1 - smooth01((rawU - 0.78) / 0.22));
                slReload = (rawU < 0.38 ? lerp(0.048, 0.068, pull) : 0.068 * pull) * rk;
              }
            }
            const slU = clamp(m.recoilT / 0.085, 0, 1);
            const slShot = (m.recoilW === 3 && m.recoilT >= 0 && m.recoilT < 0.085 && !ag.downed)
              ? (slU < 0.24 ? slU / 0.24 : 1 - smooth01((slU - 0.24) / 0.76)) * clamp(m.recoilAmp / 0.34, 0.5, 1.0) * 0.056 : 0;
            rig.boltMesh.position.set(-Math.max(slReload, slShot), 0, 0);
          } else {
            rig.boltMesh.position.set(0, 0, 0);
          }
        }
      }
      // Held throw canister in right palm during P1-P3 windup/whip (hidden cleanly at release u=0.56)
      {
        const showCan = tk > 0.05 && _thPhase.u >= 0.06 && _thPhase.u < 0.56 && !ag.downed;
        rig.throwCanister.visible = showCan;
        if (showCan) {
          const tKind = m.throwKind === THROW_FLASH ? THROW_FLASH : (m.throwKind === THROW_HE ? THROW_HE : THROW_SMOKE);
          if (rig.throwKindShown !== tKind) {
            rig.throwCanister.geometry = throwCanisterGeoms[tKind];
            rig.throwKindShown = tKind;
          }
        }
      }
      // Left hand stays locked on the rear handle whenever the shield is visible (except shatter flingW)
      if (wShHand > 0.001) {
        lx = lerp(lx, shHx, wShHand);
        ly = lerp(ly, shHy, wShHand);
        lz = lerp(lz, shHz, wShHand);
      }
      // Pistol holster pull transitions 1H -> 2H as draw completes (never overrides shield-handle lock)
      if (wIdx === 3 && drawW > 0.01) {
        const pDraw1H = smooth01((drawW - 0.15) / 0.55) * (1 - wShHand);
        if (pDraw1H > 0.001) {
          lx = lerp(lx, C[0] + 0.16, pDraw1H);
          ly = lerp(ly, C[1] - 0.12, pDraw1H);
          lz = lerp(lz, C[2] - 0.22, pDraw1H);
        }
      }
      if (shieldEyeW > 0.001) {
        // shielding the eyes: raise support forearm across visor (always x >= neck.x + 0.20 for head clearance)
        lx = lerp(lx, P.neck[0] + 0.21, shieldEyeW);
        ly = lerp(ly, P.neck[1] + 0.19 + 0.03 * _blReact.tremor, shieldEyeW);
        lz = lerp(lz, P.neck[2] + 0.07 + 0.04 * _blReact.sway, shieldEyeW);
      }
      if (dCheck > 0.001) {
        // helmet-dink reflex temple-check: support hand briefly touches helmet rim
        lx = lerp(lx, P.neck[0] + 0.09, dCheck);
        ly = lerp(ly, P.neck[1] + HEAD_C + 0.04, dCheck);
        lz = lerp(lz, P.neck[2] - 0.17, dCheck);
      }
      if (tk > 0.001) {
        // 4-beat utility throw: P1 pin-pull -> P2 wind-up coil -> P3 whip release -> P4 follow-through
        const tu = _thPhase.u;
        const uh = _thPhase.underhand;
        const p1x = C[0] + 0.24;
        const p1y = C[1] + 0.08;
        const p1z = C[2] + 0.08;
        const p2x = lerp(S[3] - 0.20, S[3] - 0.16, uh);
        const p2y = lerp(S[4] + 0.24, S[4] - 0.04, uh);
        const p2z = lerp(S[5] + 0.22, S[5] + 0.24, uh);
        const p3x = S[3] + 0.40;
        const p3y = S[4] + lerp(0.10, -0.04, uh);
        const p3z = S[5] - 0.06;
        const p4x = S[3] + 0.22;
        const p4y = S[4] - 0.22;
        const p4z = S[5] - 0.18;
        let thx;
        let thy;
        let thz;
        if (tu < 0.18) {
          const q = smooth01(tu / 0.18);
          thx = lerp(rx, p1x, q);
          thy = lerp(ry, p1y, q);
          thz = lerp(rz, p1z, q);
        } else if (tu < 0.40) {
          const q = smooth01((tu - 0.18) / 0.22);
          const outArc = Math.sin(q * Math.PI);
          thx = lerp(p1x, p2x, q);
          thy = lerp(p1y, p2y, q);
          thz = lerp(p1z, p2z, q) + outArc * 0.22;
        } else if (tu < 0.64) {
          const q = smooth01((tu - 0.40) / 0.24);
          const arc = Math.sin(q * Math.PI);
          thx = lerp(p2x, p3x, q);
          thy = lerp(p2y, p3y, q) + arc * lerp(0.16, 0.02, uh);
          thz = lerp(p2z, p3z, q) + arc * 0.10 * uh;
        } else {
          const q = smooth01((tu - 0.64) / 0.36);
          thx = lerp(p3x, p4x, q);
          thy = lerp(p3y, p4y, q);
          thz = lerp(p3z, p4z, q);
        }
        rx = lerp(rx, thx, tk);
        ry = lerp(ry, thy, tk);
        rz = lerp(rz, thz, tk);
        // Left hand cradles long-gun forend (reachable) or stays free-guard for pistol/knife (never grips muzzle/blade)
        if (wIdx === 3) {
          lx = lerp(lx, C[0] + 0.18, tk);
          ly = lerp(ly, C[1] - 0.02, tk);
          lz = lerp(lz, C[2] - 0.16, tk);
        } else if (wIdx === 4) {
          lx = lerp(lx, C[0] + 0.20, tk);
          ly = lerp(ly, C[1] - 0.04, tk);
          lz = lerp(lz, C[2] - 0.18, tk);
        } else {
          const supL = WEAPON_SUPPORT[wIdx] * ws;
          let tlx = gx + fx * supL;
          let tly = gy + fy * supL;
          let tlz = gz + fz * supL;
          const tdx = tlx - S[0];
          const tdy = tly - S[1];
          const tdz = tlz - S[2];
          const td = Math.hypot(tdx, tdy, tdz);
          if (td > 0.50) {
            const sc = 0.50 / td;
            tlx = S[0] + tdx * sc;
            tly = S[1] + tdy * sc;
            tlz = S[2] + tdz * sc;
          }
          lx = lerp(lx, tlx, tk);
          ly = lerp(ly, tly, tk);
          lz = lerp(lz, tlz, tk);
        }
      }
      if (wk > 0.001) {
        // Differentiated plant (keypad + arming press) vs defuse (housing brace + probe/tug) hands
        let wlx = C[0] + _workPose.lx;
        let wly = Math.max(0.065, P.py + _workPose.ly);
        let wlz = C[2] + _workPose.lz;
        const ldx = wlx - S[0];
        const ldy = wly - S[1];
        const ldz = wlz - S[2];
        const ld = Math.hypot(ldx, ldy, ldz);
        if (ld > 0.50) {
          const sc = 0.50 / ld;
          wlx = S[0] + ldx * sc;
          wly = Math.max(0.065, S[1] + ldy * sc);
          wlz = S[2] + ldz * sc;
        }
        let wrx = C[0] + _workPose.rx;
        let wry = Math.max(0.065, P.py + _workPose.ry);
        let wrz = C[2] + _workPose.rz;
        const rdx = wrx - S[3];
        const rdy = wry - S[4];
        const rdz = wrz - S[5];
        const rd = Math.hypot(rdx, rdy, rdz);
        if (rd > 0.50) {
          const sc = 0.50 / rd;
          wrx = S[3] + rdx * sc;
          wry = Math.max(0.065, S[4] + rdy * sc);
          wrz = S[5] + rdz * sc;
        }
        lx = lerp(lx, wlx, wk);
        ly = lerp(ly, wly, wk);
        lz = lerp(lz, wlz, wk);
        rx = lerp(rx, wrx, wk);
        ry = lerp(ry, wry, wk);
        rz = lerp(rz, wrz, wk);
      }
      if (hk > 0.001) {
        // FOW-honest field-medic buddy-heal: reach toward target chest ONLY if visible, else crouched-chest forward along ag.aim;
        // retain last reach vector during blend-out when healing_target clears so exit is pop-free
        if (isHealing) {
          let dxb = Math.cos(aim - m.torsoYaw);
          let dzb = Math.sin(aim - m.torsoYaw);
          let tChestY = 0.72;
          let tDist = 0.46;
          if (tId >= 0 && tId < 32 && tId !== aid) {
            const target = _agById[tId];
            if (target && target.alive && !target.downed && isVisibleInView(target.x, target.y, target.team, target)) {
              const wdx = target.x - ag.x;
              const wdz = target.y - ag.y;
              const wlen = Math.hypot(wdx, wdz);
              if (wlen > 1e-4) {
                const inv = 1 / wlen;
                const wx = wdx * inv;
                const wz = wdz * inv;
                dxb = wx * cy + wz * sy;
                dzb = -wx * sy + wz * cy;
              }
              tChestY = target.prone ? 0.19 : (target.crouched ? 0.68 : 1.05);
              tDist = clamp(wlen / BODY_SCALE, 0.24, 0.50);
            }
          }
          const toX = dxb * tDist - S[0];
          const toY = tChestY - S[1];
          const toZ = dzb * tDist - S[2];
          const toLen = Math.hypot(toX, toY, toZ) || 1;
          m.healDx = toX / toLen;
          m.healDy = toY / toLen;
          m.healDz = toZ / toLen;
          m.healReach = Math.min(toLen, 0.50);
        }
        const reach = m.healReach || 0.44;
        let rxOff = m.healDx * reach + medicDressX;
        let ryOff = m.healDy * reach + medicDressY;
        let rzOff = m.healDz * reach + medicDressZ;
        const offLen = Math.hypot(rxOff, ryOff, rzOff);
        if (offLen > 0.50) {
          const sc = 0.50 / offLen;
          rxOff *= sc;
          ryOff *= sc;
          rzOff *= sc;
        }
        lx = lerp(lx, S[0] + rxOff, hk);
        ly = lerp(ly, Math.max(0.065, S[1] + ryOff), hk);
        lz = lerp(lz, S[2] + rzOff, hk);
      }
      const knifeGuardW = knifeW * up * (1 - m.blindK) * (1 - dCheck) * (1 - hk);
      if (knifeGuardW > 0.001) {
        lx = lerp(lx, C[0] + 0.33 - 0.04 * sg * wSpr, knifeGuardW);
        ly = lerp(ly, C[1] + 0.09 - 0.04 * wSpr, knifeGuardW);
        lz = lerp(lz, C[2] - 0.21, knifeGuardW);
      }
      const knifeProneW = knifeW * pe * (1 - m.blindK) * (1 - dCheck) * (1 - hk) * (1 - slashW);
      if (knifeProneW > 0.001) {
        lx = lerp(lx, PRONE_X + 0.56, knifeProneW);
        ly = lerp(ly, 0.08, knifeProneW);
        lz = lerp(lz, -0.26, knifeProneW);
      }
      if (slashW > 0.001) {
        const glx = pe > 0.001 ? lerp(C[0] + 0.24, PRONE_X + 0.62, pe) : C[0] + 0.24;
        const gly = pe > 0.001 ? lerp(C[1] + 0.22, 0.18, pe) : C[1] + 0.22;
        const glz = pe > 0.001 ? lerp(C[2] - 0.16, -0.22, pe) : C[2] - 0.16;
        lx = lerp(lx, glx, slashW);
        ly = lerp(ly, gly, slashW);
        lz = lerp(lz, glz, slashW);
      }
      if (braceW > 0.001) {
        // Support-hand floor brace ahead-left on drop-to-prone / palm push-off beside shoulder on push-up-to-stand
        let bx = S[0] + lerp(0.24, 0.30, proneDownW);
        let by = lerp(0.060, 0.068, proneDownW);
        let bz = S[2] + lerp(-0.04, -0.05, proneDownW);
        const ddx = bx - S[0];
        const ddy = by - S[1];
        const ddz = bz - S[2];
        const dd = Math.hypot(ddx, ddy, ddz);
        if (dd > 0.53) {
          const sc = 0.53 / dd;
          bx = S[0] + ddx * sc;
          by = Math.max(0.055, S[1] + ddy * sc);
          bz = S[2] + ddz * sc;
        }
        lx = lerp(lx, bx, braceW);
        ly = lerp(ly, by, braceW);
        lz = lerp(lz, bz, braceW);
      }
      // Differentiated combat flinch & blast shockwave support-hand responses
      const ribW = flRibW * (1 - rk) * (1 - wShHand) * (1 - slashW) * (1 - tk) * (1 - wk) * (1 - hk) * (1 - bk) * (1 - dCheck) * (1 - braceW);
      if (ribW > 0.001) {
        lx = lerp(lx, C[0] + 0.21, ribW * 0.85);
        ly = lerp(ly, C[1] + 0.04, ribW * 0.85);
        lz = lerp(lz, C[2] + 0.02, ribW * 0.85);
      }
      const flingW = flFlingW * (1 - rk) * (1 - slashW) * (1 - tk) * (1 - wk) * (1 - hk) * (1 - bk) * (1 - braceW);
      if (flingW > 0.001) {
        lx = lerp(lx, S[0] - 0.12, flingW);
        ly = lerp(ly, S[1] - 0.16, flingW);
        lz = lerp(lz, S[2] - 0.22, flingW);
      }
      const blastArmW = bf * (1 - wShHand) * (1 - rk) * (1 - slashW) * (1 - tk) * (1 - wk) * (1 - hk) * (1 - shieldEyeW) * (1 - dCheck) * (1 - braceW);
      if (blastArmW > 0.001) {
        lx = lerp(lx, P.neck[0] + 0.21, blastArmW);
        ly = lerp(ly, P.neck[1] + 0.23, blastArmW);
        lz = lerp(lz, P.neck[2] + 0.04, blastArmW);
      }
      H[0] = lx; H[1] = ly; H[2] = lz;
      H[3] = lerp(0.05, 0.28 + 0.16 * Math.max(0, ccr), pe);
      H[4] = lerp(lerp(lerp(lerp(-0.9, -0.10, pe), -0.15, shieldEyeW), -0.18, dCheck), -0.22, blastArmW);
      H[5] = lerp(lerp(-0.42, -1.0, pe) + 0.14 * spW - 0.24 * Math.max(0, ccr) * pe, -0.85, shieldEyeW);
      H[6] = rx; H[7] = ry; H[8] = rz;
      H[9] = lerp(-0.25, 0.1 + 0.16 * Math.max(0, -ccr), pe);
      H[10] = lerp(-0.75, -0.25, pe);
      H[11] = lerp(0.6, 1.0, pe) - 0.14 * spW + 0.24 * Math.max(0, -ccr) * pe;
      if (wk > 0.001) {
        H[5] = lerp(H[5], _workPose.lPoleZ, wk);
        H[11] = lerp(H[11], _workPose.rPoleZ, wk);
      }
      if (tk > 0.001) {
        const thPoleW = tk * clamp(_thPhase.p2 + _thPhase.p3, 0, 1);
        if (thPoleW > 0.001) {
          H[9] = lerp(H[9], -0.15, thPoleW);
          H[10] = lerp(H[10], lerp(-0.18, -0.55, _thPhase.underhand), thPoleW);
          H[11] = lerp(H[11], 0.98, thPoleW);
        }
      }
      if (bracePoleW > 0.001) {
        // Keep left elbow pole firmly outward (-Z) so it never crosses collinearity while tilting slightly up
        H[3] = lerp(H[3], lerp(-0.32, -0.24, proneDownW), bracePoleW);
        H[4] = lerp(H[4], lerp(0.18, 0.05, proneDownW), bracePoleW);
        H[5] = lerp(H[5], -1.15, bracePoleW);
        const rLift = upPoleEnv * proneUpW * braceGate;
        if (rLift > 0.001) {
          H[10] += 0.35 * rLift;
          H[11] += 0.45 * rLift;
        }
      }
      if (slashW > 0.001) {
        const su = m.slashU;
        let px;
        let py;
        let pz;
        if (su < 0.16) {
          const u = smooth01(su / 0.16);
          px = lerp(0.10, -0.04, u);
          py = lerp(0.15, 0.38, u);
          pz = 0.92;
        } else if (su < 0.66) {
          const u = smooth01((su - 0.16) / 0.50);
          px = lerp(-0.04, 0.22, u);
          py = lerp(0.38, -0.18, u);
          pz = 0.95;
        } else {
          const u = smooth01((su - 0.66) / 0.34);
          px = lerp(0.22, 0.10, u);
          py = lerp(-0.18, 0.12, u);
          pz = 0.95;
        }
        H[9] = lerp(H[9], px, slashW * up);
        H[10] = lerp(H[10], py, slashW * up);
        H[11] = lerp(H[11], pz, slashW * up);
      }
      const wArmR = (1 - wSpr) * (1 - tk) * (1 - wk) * (1 - slashW) * (1 - m.blindK);
      const wArmL = wArmR * (1 - rk) * (1 - wShHand) * (1 - hk) * (1 - dCheck) * (1 - braceW) * (1 - shieldEyeW) * (1 - m.knifeK);
      _farmHint[4] = fx; _farmHint[5] = fy; _farmHint[6] = fz; _farmHint[7] = 0.70 * wArmR;
      if (wIdx < 3) {
        _farmHint[0] = fx - 0.45 * ux; _farmHint[1] = fy - 0.45 * uy; _farmHint[2] = fz - 0.45 * uz;
      } else {
        _farmHint[0] = fx; _farmHint[1] = fy; _farmHint[2] = fz;
      }
      _farmHint[3] = 0.65 * wArmL;
      applyPose(rig.bones, P);
      _farmHint[3] = 0; _farmHint[7] = 0;

      // Hoist muzzle & head-crown body-local anchors so evade clearance & world anchors stay lockstep
      const mzl = WEAPON_MUZZLE[dispW] * ws;
      const mbx = gx + fx * mzl + ux * WEAPON_BORE_Y * ws;
      const mby = gy + fy * mzl + uy * WEAPON_BORE_Y * ws;
      const mbz = gz + fz * mzl + uz * WEAPON_BORE_Y * ws;
      // Context-evade overlay: the body group tumbles or leans about a pivot; the HUD and ground decals stay level
      let evAng = 0;
      let evPivY = 0;
      let evLift = 0;
      let evFwd = 0;
      let evRollAxis = false;
      if (m.evKind > 0) {
        const u = m.evU;
        if (m.evKind === EV_CROUCH_ROLL) {
          evAng = TAU * smooth01(u); evPivY = 0.42;
        } else if (m.evKind === EV_PRONE_ROLL) {
          const side = Math.sin(wrapPi(m.evDir - m.torsoYaw)) >= 0 ? 1 : -1;
          evAng = side * TAU * smooth01(u); evPivY = 0.14; evRollAxis = true;
        } else if (m.evKind === EV_DIVE) {
          evLift = 0.3 * evBell2; evAng = 0.35 * evBell2; evPivY = 0.5;
        } else if (m.evKind === EV_SLIDE) {
          evAng = -0.38 * evBell2; evPivY = 0.16; evLift = 0;
        } else if (m.evKind === EV_RUSH) {
          evAng = 0.26 * evBell2; evFwd = 0.16 * evBell2;
        }
      }
      if (evAng !== 0 || evLift !== 0 || evFwd !== 0) {
        const dx = Math.cos(m.evDir);
        const dz = Math.sin(m.evDir);
        // tumble toward the travel direction: axis = up x dir; a prone side roll turns about the body's long axis
        if (evRollAxis) _evAxis.set(Math.cos(m.torsoYaw), 0, Math.sin(m.torsoYaw));
        else _evAxis.set(dz, 0, -dx);
        _qYaw.setFromAxisAngle(_yAxis, -m.torsoYaw);
        _qEv.setFromAxisAngle(_evAxis, evAng);
        rig.body.quaternion.copy(_qEv).multiply(_qYaw);
        _evPiv.set(0, evPivY, 0).applyQuaternion(_qEv);
        let evPosY = lift + evLift + evPivY - _evPiv.y;
        // Exact BODY_SCALE-aware floor-clearance lift relative to unrolled rest shortfall (0 hover & 0 endpoint pop)
        if (m.evKind === EV_CROUCH_ROLL || m.evKind === EV_PRONE_ROLL || m.evKind === EV_SLIDE || m.evKind === EV_DIVE) {
          const qb = rig.body.quaternion;
          const restY = lift + evLift;
          const isRollEv = m.evKind === EV_CROUCH_ROLL || m.evKind === EV_PRONE_ROLL;
          let maxDef = 0;
          let baseDef = 0;
          const bones = rig.bones;
          for (let bi = 0; bi < N_BONES; bi++) {
            const bp = bones[bi].position;
            const pad = bi === B_PELVIS || bi === B_CHEST ? (isRollEv ? 0.11 : 0.08) : (bi === B_HEAD ? (isRollEv ? 0.12 : 0.09) : (isRollEv ? 0.075 : 0.055));
            const sx = bp.x * BODY_SCALE;
            const sy = bp.y * BODY_SCALE;
            const sz = bp.z * BODY_SCALE;
            _evPiv.set(sx, sy, sz).applyQuaternion(qb);
            const d = pad - (evPosY + _evPiv.y);
            if (d > maxDef) maxDef = d;
            if (isRollEv) {
              const db = pad - (restY + sy);
              if (db > baseDef) baseDef = db;
            }
          }
          // Head crown & centre (account for helmet dome radius during rolls so dome never kisses floor)
          const htx = (P.neck[0] + _frHead[3] * HEAD_TOP) * BODY_SCALE;
          const hty = (P.neck[1] + _frHead[4] * HEAD_TOP) * BODY_SCALE;
          const htz = (P.neck[2] + _frHead[5] * HEAD_TOP) * BODY_SCALE;
          const htPad = isRollEv ? 0.105 : 0.05;
          _evPiv.set(htx, hty, htz).applyQuaternion(qb);
          let dExt = htPad - (evPosY + _evPiv.y);
          if (dExt > maxDef) maxDef = dExt;
          if (isRollEv) {
            const db = htPad - (restY + hty);
            if (db > baseDef) baseDef = db;
          }
          const hcx = (P.neck[0] + _frHead[3] * HEAD_C) * BODY_SCALE;
          const hcy = (P.neck[1] + _frHead[4] * HEAD_C) * BODY_SCALE;
          const hcz = (P.neck[2] + _frHead[5] * HEAD_C) * BODY_SCALE;
          const hcPad = isRollEv ? 0.175 : 0.11;
          _evPiv.set(hcx, hcy, hcz).applyQuaternion(qb);
          dExt = hcPad - (evPosY + _evPiv.y);
          if (dExt > maxDef) maxDef = dExt;
          if (isRollEv) {
            const db = hcPad - (restY + hcy);
            if (db > baseDef) baseDef = db;
          }
          // Hands/palms
          for (let s = 0; s < 2; s++) {
            const hx = H[s * 6] * BODY_SCALE;
            const hy = H[s * 6 + 1] * BODY_SCALE;
            const hz = H[s * 6 + 2] * BODY_SCALE;
            _evPiv.set(hx, hy, hz).applyQuaternion(qb);
            dExt = 0.045 - (evPosY + _evPiv.y);
            if (dExt > maxDef) maxDef = dExt;
            if (isRollEv) {
              const db = 0.045 - (restY + hy);
              if (db > baseDef) baseDef = db;
            }
          }
          // Feet/ankles
          for (let s = 0; s < 2; s++) {
            const fo = s * 9;
            const fx0 = P.foot[fo] * BODY_SCALE;
            const fy0 = P.foot[fo + 1] * BODY_SCALE;
            const fz0 = P.foot[fo + 2] * BODY_SCALE;
            _evPiv.set(fx0, fy0, fz0).applyQuaternion(qb);
            dExt = 0.045 - (evPosY + _evPiv.y);
            if (dExt > maxDef) maxDef = dExt;
            if (isRollEv) {
              const db = 0.045 - (restY + fy0);
              if (db > baseDef) baseDef = db;
            }
          }
          // Weapon muzzle tip (prevents long-gun barrels stabbing underground during crouch rolls)
          const mxS = mbx * BODY_SCALE;
          const myS = mby * BODY_SCALE;
          const mzS = mbz * BODY_SCALE;
          _evPiv.set(mxS, myS, mzS).applyQuaternion(qb);
          dExt = 0.045 - (evPosY + _evPiv.y);
          if (dExt > maxDef) maxDef = dExt;
          if (isRollEv) {
            const db = 0.045 - (restY + myS);
            if (db > baseDef) baseDef = db;
          }
          const extraLift = maxDef - (isRollEv ? baseDef : 0);
          if (extraLift > 0) evPosY += extraLift;
        }
        _evPiv.set(0, evPivY, 0).applyQuaternion(_qEv);
        rig.body.position.set(dx * evFwd - _evPiv.x, evPosY, dz * evFwd - _evPiv.z);
      } else {
        rig.body.position.set(0, lift, 0);
        rig.body.rotation.set(0, -m.torsoYaw, 0);
      }
      const flFlash = m.flinchT < 0.3 ? 0.85 * Math.exp(-m.flinchT * 20) : 0;
      const shFlash = m.shieldHitT < 0.25 ? 0.78 * Math.exp(-m.shieldHitT * 20) : 0;
      const dkFlash = m.dinkT < 0.28 ? 0.88 * Math.exp(-m.dinkT * 18) : 0;
      const uMat = rig.mat.userData.u;
      uMat.uFlash.value = Math.max(flFlash, shFlash, dkFlash);
      if (m.dinkT < 0.28 && dkFlash >= flFlash * 0.9 && dkFlash >= shFlash) {
        uMat.uFlashCol.value.setRGB(1.0, 0.91, 0.54);
      } else if ((m.flinchT < 0.3 && (m.flKind === FLINCH_ARMOR_GRAZE || m.flKind === FLINCH_ARMOR_BREAK || m.flKind === FLINCH_SHIELD_SHATTER)) || (m.shieldHitT < 0.25 && shFlash >= flFlash)) {
        uMat.uFlashCol.value.setRGB(0.55, 0.89, 1.0);
      } else if (m.flinchT < 0.3 && m.flKind === FLINCH_FLESH_HEAVY) {
        uMat.uFlashCol.value.setRGB(1.0, 0.44, 0.49);
      } else {
        uMat.uFlashCol.value.setRGB(1, 1, 1);
      }
      uMat.uWound.value = hpF < 0.55
        ? clamp(((0.55 - hpF) / 0.55) * 0.55 + clamp((0.30 - hpF) / 0.30, 0, 1) * 0.45, 0, 1)
        : 0;
      uMat.uBlind.value = m.blindK;
      uMat.uTime.value = tNow;

      // muzzle, grip, and head-centre transformed through the full body evade matrix (matches rig.body.quaternion + position)
      bodyToWorld(rig, mbx, mby, mbz, ag.x, ag.y, _evAnchor);
      m.mzx = _evAnchor[0];
      m.mzy = _evAnchor[1];
      m.mzz = _evAnchor[2];
      m.mzOk = true;
      // last-alive world weapon-grip and head-centre anchors for death weapon clatter / helmet pop
      bodyToWorld(rig, gx, gy, gz, ag.x, ag.y, _evAnchor);
      m.gripX = _evAnchor[0];
      m.gripY = _evAnchor[1];
      m.gripZ = _evAnchor[2];
      m.gripOk = true;
      const hbx = P.neck[0] + _frHead[3] * HEAD_C;
      const hby = P.neck[1] + _frHead[4] * HEAD_C;
      const hbz = P.neck[2] + _frHead[5] * HEAD_C;
      bodyToWorld(rig, hbx, hby, hbz, ag.x, ag.y, _evAnchor);
      m.headX = _evAnchor[0];
      m.headY = _evAnchor[1];
      m.headZ = _evAnchor[2];
      m.headOk = true;

      // ---- ground decal
      const du = rig.decalU;
      du.uAim.value = Math.atan2(sy, cy);
      du.uTime.value = tNow;
      // contact shadow: a round blob under the feet, stretched/shifted dynamically for prone & evade maneuvers
      const relLift = Math.max(0, rig.body.position.y - lift);
      let shR = lerp(0.66, 0.54, pe) + lift * 0.25;
      let shA = (castShadows ? 0.56 : 0.72) / (1 + lift * 0.85);
      let shLen = 1 + 0.8 * pe;
      let shOff = 0.36 * pe;
      if (m.evKind === EV_SLIDE) {
        shR += 0.06 * evBell2;
        shLen += 0.55 * evBell2;
        shOff += 0.18 * evBell2;
      } else if (m.evKind === EV_RUSH) {
        shLen += 0.25 * evBell2;
        shOff -= 0.18 * evBell2;
      } else if (m.evKind === EV_CROUCH_ROLL || m.evKind === EV_PRONE_ROLL) {
        shR += 0.10 * evBell2;
        shLen = lerp(shLen, 1.15, evBell2);
        shOff *= (1 - 0.8 * evBell2);
      } else if (m.evKind === EV_DIVE) {
        shR += relLift * 0.30;
        shA /= (1 + relLift * 0.90);
      }
      du.uShadowR.value = shR;
      du.uShadowA.value = shA;
      du.uShadowLen.value = shLen;
      du.uShadowOff.value = shOff;
      if (isHuman) {
        du.uTeam.value.copy(goldCol);
        du.uRing.value = 0.75 + 0.25 * Math.sin(tNow * 8);
      } else {
        du.uTeam.value.copy(teamCol[team]).multiplyScalar(1.1);
        du.uRing.value = 0.82;
      }
      const suppression = ag.suppression || 0;
      if (blind) {
        du.uStatusCol.value.copy(blindCol).multiplyScalar(1.4);
        du.uStatus.value = 0.7 + 0.3 * Math.sin(tNow * 30);
      } else if (suppression > 0.15) {
        du.uStatusCol.value.copy(fireCol);
        du.uStatus.value = clamp(0.12 + suppression * 0.35, 0, 0.45) * (0.75 + 0.25 * Math.sin(tNow * 25 + i));
      } else if (ag.in_cover) {
        du.uStatusCol.value.copy(teamEdgeCol[team]);
        du.uStatus.value = 0.38;
      } else {
        du.uStatus.value = 0;
      }
      du.uReload.value = reloading ? 1 - reloadProg : -1;
      const followed = c.followAgentId !== null && c.followAgentId !== undefined && c.followAgentId === aid;
      du.uSelect.value = followed ? 1 : 0;
      du.uSelectCol.value.copy(whiteCol);

      // ---- barrel spread wedge (batched world space, from the muzzle, along the aim)
      if (dispW !== 4 && meleeAnim === 0 && slashW < 0.05 && drawCd === 0 && !reloading && m.shieldK < 0.5 && m.blindK < 0.5 && wSpr < 0.5 && wk <= 0.35 && tk <= 0.25 && hk <= 0.35) {
        const sprd = clamp(ag.spread_rad ?? 0.045, 0.006, 0.45);
        const wLen = dispW === 3 ? 2.2 : dispW === 2 ? 4.8 : dispW === 0 ? 2.8 : 3.6;
        const a = m.torsoYaw;
        const wx0 = m.mzx;
        const wy0 = m.mzy;
        const wz0 = m.mzz;
        const o9 = wedgeCount * 9;
        wedgeBatchPos[o9] = wx0;
        wedgeBatchPos[o9 + 1] = wy0;
        wedgeBatchPos[o9 + 2] = wz0;
        wedgeBatchPos[o9 + 3] = wx0 + Math.cos(a - sprd) * wLen;
        wedgeBatchPos[o9 + 4] = wy0;
        wedgeBatchPos[o9 + 5] = wz0 + Math.sin(a - sprd) * wLen;
        wedgeBatchPos[o9 + 6] = wx0 + Math.cos(a + sprd) * wLen;
        wedgeBatchPos[o9 + 7] = wy0;
        wedgeBatchPos[o9 + 8] = wz0 + Math.sin(a + sprd) * wLen;
        // Match exact legacy per-mesh opacity (0.12 tight / 0.07 wide) in sRGB additive output.
        let vGain = sprd < 0.0524 ? 1.0 : 0.31;
        // RFC #188 steady aim: the cone brightens as focus builds and fades while the weapon is locked
        // (both fields are 0 without TS_RULE_DYNAMIC_MOVEMENT, so the legacy look is unchanged)
        if ((ag.gun_ready_cd | 0) > 0 || (ag.evade_ticks | 0) > 0) vGain *= 0.3;
        else vGain = Math.min(1, vGain * (1 + 1.2 * clamp(ag.steady_focus || 0, 0, 1)));
        if (m.evKind === EV_CROUCH_ROLL) vGain *= (1 - evBell2);
        wedgeBatchCol[o9] = vGain; wedgeBatchCol[o9 + 1] = vGain; wedgeBatchCol[o9 + 2] = vGain;
        wedgeBatchCol[o9 + 3] = vGain; wedgeBatchCol[o9 + 4] = vGain; wedgeBatchCol[o9 + 5] = vGain;
        wedgeBatchCol[o9 + 6] = vGain; wedgeBatchCol[o9 + 7] = vGain; wedgeBatchCol[o9 + 8] = vGain;
        wedgeCount++;
      }

      // ---- HUD bars with delayed-damage chunk
      const maxAr = ag.max_armor || 0;
      const arF = maxAr > 0 ? clamp((ag.armor || 0) / maxAr, 0, 1) : 0;
      if (hpF < m.hpLag - 1e-4 || arF < m.armorLag - 1e-4) {
        if (m.lagHold <= 0) m.lagHold = 0.45;
      }
      if (m.lagHold > 0) {
        m.lagHold -= dt;
      } else {
        m.hpLag = Math.max(hpF, m.hpLag - dt * 0.9);
        m.armorLag = Math.max(arF, m.armorLag - dt * 0.9);
      }
      if (hpF > m.hpLag) m.hpLag = hpF;
      if (arF > m.armorLag) m.armorLag = arF;
      const hu = rig.hudU;
      hu.uHp.value = hpF;
      hu.uHpLag.value = m.hpLag;
      hu.uArmor.value = arF;
      hu.uArmorLag.value = m.armorLag;
      hu.uHasArmor.value = maxAr > 0 ? 1 : 0;
      hu.uRole.value = role;
      hu.uSmokes.value = Math.min(3, ag.smoke_ammo ?? ag.smokes ?? 0);
      hu.uHuman.value = isHuman ? 1 : 0;
      hu.uLow.value = hpF < 0.3 ? 0.5 + 0.5 * Math.sin(tNow * 9) : 0;
      // the bars ride just above the helmet, whatever the posture or evade lift (never dipping underground mid-roll)
      const htxHud = P.neck[0] + _frHead[3] * HEAD_TOP;
      const htyHud = P.neck[1] + _frHead[4] * HEAD_TOP;
      const htzHud = P.neck[2] + _frHead[5] * HEAD_TOP;
      bodyToWorld(rig, htxHud, htyHud, htzHud, ag.x, ag.y, _evAnchor);
      rig.hud.position.y = Math.max(P.headTop * BODY_SCALE + lift, _evAnchor[1]) + 0.16;
      rig.hudSprite.position.y = rig.hud.position.y + hudLiftWorld;

      rig.root.position.set(ag.x, 0, ag.y);
      rig.root.visible = true;

      // ---- vision cone
      const showCone = viewMode === 'xray' || (viewMode === 'blue' && ag.team === 1) || (viewMode === 'red' && ag.team === 0);
      if (showCone && coneUsed < MAX_CONES) {
        updateCone(conePool[coneUsed++], ag, c.fovDeg, c.visRange, viewMode === 'xray');
      }
    }
    for (let i = coneUsed; i < MAX_CONES; i++) conePool[i].mesh.visible = false;
    wedgeBatchGeom.setDrawRange(0, wedgeCount * 3);
    if (wedgeCount > 0) {
      wedgePosAttr.needsUpdate = true;
      wedgeColAttr.needsUpdate = true;
    }
    wedgeBatchMesh.visible = wedgeCount > 0;

    // corpses: advance falls in lockstep with sim-time (freezes cleanly on pause, scales smoothly in slow-mo)
    for (let i = 0; i < MAX_DOWNED; i++) {
      const s = corpses[i];
      if (!s.active || s.done) continue;
      if (simStep > 0) {
        s.simAge += simStep;
        poseCorpse(s);
      }
    }
    return humanAgent;
  }

  // Geometries and materials are tracked by the caller; the bone textures are ours.
  function dispose() {
    for (let i = 0; i < skeletons.length; i++) skeletons[i].dispose();
    if (_fallbackDataTex) { _fallbackDataTex.dispose(); _fallbackDataTex = null; }
  }

  return {
    beginFrame, update, recordDowned, bufferKillEvent, clearDowned, reconcileDowned, muzzleOf, getCorpseInfo, dispose,
    dropWeaponGeoms, dropWeaponGeomsByTeam, dropWeaponMat, clatterWeaponGeoms, clatterWeaponGeomsByTeam, helmetPropGeoms,
  };
}
